/**
 * 代理这条路的「语义」那半：地址怎么解析、隧道里的字节怎么切成 HTTP 消息。
 *
 * 另一半在 `src/tunnel.ts`——真的去连代理、在隧道里握手。切在这里是因为这一半不碰 socket、
 * 也不碰 TLS，能在普通 Node 环境里被测试。
 *
 * 为什么需要代理：Worker 的 `fetch` 出站由 Cloudflare 自己发起，会给请求盖上 `cf-*` 那几枚
 * 保留头（`cf-worker` / `cf-connecting-ip`），用户代码删不掉也盖不住。有的上游见到它们就
 * 直接 403（ChatGPT 的 responses 端点），于是「能连通」和「能被接受」是两件事。隧道里的字节
 * 由代理重新发出，这些头自然不存在——它绕开的是**身份**判定，不是可达性。
 */

const decoder = new TextDecoder('latin1');

/** 解析好的代理坐标。`authorization` 为空串表示代理不要求认证。 */
export type ProxyTarget = {
  host: string;
  port: number;
  authorization: string;
  /**
   * true = 到代理这一跳本身是 TLS（`https://` 代理）。缺省表示明文 `http://`，
   * 只有 `https` 才会带上这个字段——明文是绝大多数代理的形态，让它保持默认形状。
   */
  tls?: true;
};

/**
 * `http://host:port` 或 `http://user:pass@host:port`，其余一律不认。
 *
 * 返回 null 而不是抛错：调用方只有「能不能用」这一个决定要做，具体哪里不对由它自己说。
 */
export function parseProxyUrl(raw: string): ProxyTarget | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  // 两种代理都收：`http://` 是明文，`https://` 是到代理这一段也做 TLS（`tunnel.ts` 多握一次手）。
  // 别的 scheme（socks5:// 之类）不在支持之列——隧道只实现了 CONNECT 这一种语义。
  const secure = url.protocol === 'https:';
  if ((!secure && url.protocol !== 'http:') || url.hostname === '') return null;
  // 带路径的地址一定把「代理」和「转发器」搞混了：代理只认一个主机加一个端口。
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  const authorization =
    url.username === '' ? '' : `Basic ${btoa(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`)}`;
  return {
    host: url.hostname,
    port: url.port === '' ? (secure ? 443 : 80) : Number(url.port),
    authorization,
    ...(secure ? { tls: true as const } : {}),
  };
}

/** 展示用提示：密码位置换成 `***`。代理在哪不是秘密，凭据是。 */
export function proxyHintOf(raw: string): string {
  const target = parseProxyUrl(raw);
  if (target === null) return '';
  const scheme = target.tls === true ? 'https' : 'http';
  return target.authorization === ''
    ? `${scheme}://${target.host}:${target.port}`
    : `${scheme}://***@${target.host}:${target.port}`;
}

/**
 * 隧道的 CONNECT 目标：**URL 里写着的端口**优先，没写才按协议取默认（https 443 / http 80）。
 *
 * 只交主机名是不行的：`:41443` 这种非默认端口会被隧道悄悄连到 443，握手到的是同一台机器上
 * 的另一套服务。现场表现还不是「端口没对上」，而是 subtls 在隧道里拿到一张链不到公共根的
 * 证书（那台机器 443 上挂的是 CloudFlare Origin CA 的证书），报一句
 * 「Ran out of certificates without reaching a trusted root」——一句和端口毫无关系的错。
 */
export function connectTargetOf(url: string | URL): { host: string; port: number } | null {
  let target: URL;
  try {
    target = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return null;
  }
  if (target.hostname === '') return null;
  if (target.port !== '') return { host: target.hostname, port: Number(target.port) };
  if (target.protocol === 'https:' || target.protocol === 'wss:') return { host: target.hostname, port: 443 };
  if (target.protocol === 'http:' || target.protocol === 'ws:') return { host: target.hostname, port: 80 };
  return null;
}

/** 隧道那一层的读写：只有这两个动词，够 HTTP/1.1 用了。 */
export type Tunnel = {
  read: () => Promise<Uint8Array | undefined>;
  write: (data: Uint8Array) => Promise<void>;
};

/** 能按「一行」和「若干字节」取数的字节源：HTTP/1.1 的切分只需要这两个动作。 */
type ByteSource = {
  line: () => Promise<string>;
  take: (limit: number) => Promise<Uint8Array>;
};

export function createByteSource(read: () => Promise<Uint8Array | undefined>): ByteSource {
  let buffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  let ended = false;

  const line = async (): Promise<string> => {
    for (;;) {
      const end = indexOfCrlf(buffer);
      if (end >= 0) {
        const text = decoder.decode(buffer.slice(0, end));
        buffer = buffer.subarray(end + 2);
        return text;
      }
      if (ended) throw new Error('连接在响应读完之前就断了');
      const value = await read();
      if (value === undefined) {
        ended = true;
        continue;
      }
      const merged = new Uint8Array(buffer.length + value.length);
      merged.set(buffer);
      merged.set(value, buffer.length);
      buffer = merged;
    }
  };

  const take = async (limit: number): Promise<Uint8Array> => {
    while (buffer.length === 0 && !ended) {
      const value = await read();
      if (value === undefined) ended = true;
      else buffer = value;
    }
    const size = Math.min(limit, buffer.length);
    // 复制到自己的 ArrayBuffer 上：往流里塞视图会把上一块的缓冲一起带过去。
    const out = new Uint8Array(buffer.subarray(0, size));
    buffer = buffer.subarray(size);
    return out;
  };

  return { line, take };
}

/** 分块传输解码成一条纯数据流。 */
export function chunkedBody(source: ByteSource): ReadableStream<Uint8Array> {
  let remaining = 0;
  return new ReadableStream({
    async pull(controller) {
      if (remaining === 0) {
        const size = Number.parseInt((await source.line()).split(';')[0], 16);
        if (!Number.isFinite(size)) throw new Error('分块长度读不出来');
        if (size === 0) {
          // trailer 读干净，socket 才不会吊在半路。
          while ((await source.line()) !== '') {}
          controller.close();
          return;
        }
        remaining = size;
      }
      const chunk = await source.take(remaining);
      remaining -= chunk.byteLength;
      if (remaining === 0) await source.line();
      if (chunk.byteLength === 0) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

/** 已知 Content-Length 时按精确字节数读取，不依赖对端主动断开连接。 */
export function fixedLengthBody(source: ByteSource, length: number): ReadableStream<Uint8Array> {
  let remaining = length;
  return new ReadableStream({
    async pull(controller) {
      if (remaining === 0) {
        controller.close();
        return;
      }
      const chunk = await source.take(Math.min(remaining, 64 * 1024));
      if (chunk.byteLength === 0) {
        throw new Error('连接在响应体读完之前就断了');
      }
      remaining -= chunk.byteLength;
      controller.enqueue(chunk);
      if (remaining === 0) controller.close();
    },
  });
}

/** 没有分块也没有长度时，一直读到对端收尾为止。 */
export function untilEnd(source: ByteSource): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async pull(controller) {
      const chunk = await source.take(64 * 1024);
      if (chunk.byteLength === 0) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

const MAX_INFORMATIONAL_HEADS = 10;

/** 把隧道里出来的字节读成一条 `Response`：状态行、头、然后按它的框架把 body 交出去。 */
export async function readResponse(tunnel: Tunnel, options?: { method?: string }): Promise<Response> {
  const source = createByteSource(tunnel.read);
  let status = 0;
  let statusText = '';
  let headers = new Headers();

  for (let i = 0; i < MAX_INFORMATIONAL_HEADS; i += 1) {
    const statusLine = await source.line();
    const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine);
    if (!match) throw new Error(`上游的响应行读不出来：${statusLine}`);
    status = Number(match[1]);
    statusText = match[2] ?? '';
    headers = new Headers();
    for (;;) {
      const line = await source.line();
      if (line === '') break;
      const colon = line.indexOf(':');
      if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    }
    if (status >= 200) break;
    if (i === MAX_INFORMATIONAL_HEADS - 1) throw new Error('上游返回了过多的 1xx 中间响应');
  }

  const chunked = (headers.get('transfer-encoding') ?? '').toLowerCase().includes('chunked');
  const rawLength = headers.get('content-length');
  let contentLength: number | null = null;
  if (!chunked && rawLength !== null) {
    const parsed = Number(rawLength.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) contentLength = parsed;
  }
  // 逐跳头在这里就该退场：body 已经由我们自己重新分帧，再交给 Response 只会打架。
  for (const name of ['transfer-encoding', 'connection', 'content-length', 'keep-alive']) headers.delete(name);

  if (options?.method?.toUpperCase() === 'HEAD' || status === 204 || status === 304) {
    return new Response(null, { status, statusText, headers });
  }
  const stream = chunked
    ? chunkedBody(source)
    : contentLength !== null
      ? fixedLengthBody(source, contentLength)
      : untilEnd(source);
  return new Response(stream, { status, statusText, headers });
}

function indexOfCrlf(bytes: Uint8Array): number {
  for (let i = 0; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10) return i;
  }
  return -1;
}

/** 代理响应头（以及隧道建立后第一段数据）的分界。 */
export function indexOfHeadEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}
