/**
 * 代理这条路的「传输」那半：连代理、开 CONNECT 隧道、在隧道里握手，然后把一次请求发出去。
 *
 * 传输骨架委托给 `workers-fetch-proxy`：
 *   - `Worker → 代理`：明文 `http://` 代理走裸 socket，`https://` 代理走 Cloudflare Workers 原生
 *     C++ TLS（`secureTransport: 'on'`），不再把外层代理也放进纯 JS TLS；
 *   - `代理隧道 → 目标站`：Workers 运行时的 `startTls()` 既不支持嵌套在 HTTPS 代理的 TLS 里，
 *     在部分边缘节点也会忽略 `expectedServerHostname`，因此通过 `workers-fetch-proxy` 的官方
 *     `tls` 钩子 + `userspaceTlsSocket` 接入带 16 KiB 写背压的 `subtls`，并把 `CA_ROOTS` 的
 *     根证书库解析结果在 Isolate 级缓存一次（避免每笔请求重 parse 200 KB PEM）。
 */
import {
  ProxyError,
  createHTTPProxy,
  createHTTPSProxy,
  userspaceTlsSocket,
  type Credentials,
  type TlsSession,
  type TlsUpgrade,
} from 'workers-fetch-proxy';
import { LazyReadFunctionReadQueue, TrustedCert, startTls, type RootCertsDatabase } from 'subtls';
import { CA_ROOTS } from './ca-roots';
import type { Env } from './env';
import { unsealProviderKey } from './seal';
import { connectTargetOf, parseProxyUrl, readResponse, type ProxyTarget } from './proxy';
import { isChunkedBody, toFetchInit, type ChunkedBody } from './json-blob-splice';

const encoder = new TextEncoder();

/**
 * 分块把一段字节交给一个异步写函数：一条 TLS record 的量级（16 KiB）为一块。
 *
 * 为什么必须切：一次把整个请求体交给 `subtls`，它会同步摊成若干条 record，而每条 record
 * 写进 socket 的 promise 在回调里只能吞掉错误。几百 KB 一起塞进去时 socket 的写队列会爆，
 * 失败被吞掉，上游收到的是一份半截请求——于是它不回响应直接断开，Norm 这一侧只能报
 * 「Provider 不可达：连接在响应读完之前就断了」，调用方连 4xx 都看不到。
 *
 * 块间 `await` 一次，让上一块真正进了 socket 再写下一块。
 */
const WRITE_CHUNK_BYTES = 16 * 1024;

/** 逐跳头：HTTP/1.1 响应体经由我们或 `workers-fetch-proxy` 重新分帧后，这些头必须剥离。 */
const HOP_BY_HOP_HEADERS = ['transfer-encoding', 'connection', 'content-length', 'keep-alive'] as const;

/**
 * Isolate 级根证书库缓存：`TrustedCert.databaseFromPEM(CA_ROOTS)` 每次解析 140 张根证书
 * （~200 KB PEM）会在边缘节点消耗数十毫秒纯 CPU；根证书快照随代码打包是只读常量，
 * 每个 Isolate 只需解析一次。
 */
let cachedRootCerts: Promise<RootCertsDatabase> | null = null;

function defaultRootCerts(): Promise<RootCertsDatabase> {
  return (cachedRootCerts ??= TrustedCert.databaseFromPEM(CA_ROOTS));
}

export async function writeInChunks(
  write: (chunk: Uint8Array) => Promise<void>,
  data: Uint8Array,
): Promise<void> {
  for (let offset = 0; offset < data.length; offset += WRITE_CHUNK_BYTES) {
    await write(data.subarray(offset, offset + WRITE_CHUNK_BYTES));
  }
}

/**
 * 隧道写请求体时的背压适配器。
 *
 * 两件事必须同时成立：字节先过 TLS（`tls.write` 把明文交给协议层，密文由同步回调交给 socket），
 * 以及块间等 socket 真的收下。`workers-fetch-proxy/subtls` 默认实现是 fire-and-forget 的
 * `writer.write(data).catch(() => {})`，在请求体 >= 64 KiB 时会把 Workers socket 写队列挤爆；
 * 这里用一条串行 promise 链把 socket 写串起来，对外按 16 KiB 交给 TLS、块间等那条链落盘，
 * 并把首个底层写错误及时抛回调用方。
 */
export function createChainedSink(sink: { write: (data: Uint8Array) => Promise<unknown> }) {
  let pending: Promise<unknown> = Promise.resolve();
  let writeError: unknown = null;
  return {
    enqueue: (data: Uint8Array) => {
      pending = pending
        .then(() => sink.write(data))
        .catch((error) => {
          writeError ??= error;
        });
    },
    settled: () => pending,
    writeThrough: async (tls: { write: (data: Uint8Array) => unknown }, data: Uint8Array) => {
      for (let offset = 0; offset < data.length; offset += WRITE_CHUNK_BYTES) {
        if (writeError !== null) throw writeError;
        tls.write(data.subarray(offset, offset + WRITE_CHUNK_BYTES));
        await pending;
        if (writeError !== null) throw writeError;
      }
    },
  };
}

/**
 * 带 16 KiB 写背压与 Isolate 级根证书缓存的 `workers-fetch-proxy` TLS 升级钩子。
 */
export function createBackpressuredSubtls(
  roots: Promise<RootCertsDatabase> = defaultRootCerts(),
): TlsUpgrade {
  return (socket, serverName) =>
    userspaceTlsSocket(socket, negotiateBackpressuredTls(socket, serverName, roots));
}

async function negotiateBackpressuredTls(
  socket: Socket,
  serverName: string,
  roots: Promise<RootCertsDatabase>,
): Promise<TlsSession> {
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  const queue = new LazyReadFunctionReadQueue(async () => {
    const { value, done } = await reader.read();
    return done ? undefined : value;
  });
  const sink = createChainedSink({ write: (bytes) => writer.write(bytes) });
  const tls = await startTls(serverName, await roots, queue.read.bind(queue), (data) => sink.enqueue(data));
  return {
    read: () => tls.read(),
    write: (data) => sink.writeThrough(tls, data),
  };
}

/**
 * 把 Norm 内部统一的 `ProxyTarget` 转成 `workers-fetch-proxy` 的 `Credentials`。
 * 保持 `parseProxyUrl` 返回形状不变，仅在这里按需从 Basic 头还原用户名与密码。
 */
export function proxyCredentialsFrom(proxy: ProxyTarget): Credentials {
  if (!proxy.authorization.startsWith('Basic ')) {
    return { host: proxy.host, port: proxy.port };
  }
  const decoded = atob(proxy.authorization.slice(6));
  const colon = decoded.indexOf(':');
  const username = colon >= 0 ? decoded.slice(0, colon) : decoded;
  const password = colon >= 0 ? decoded.slice(colon + 1) : '';
  return { host: proxy.host, port: proxy.port, username, password };
}

/**
 * 将 `workers-fetch-proxy` 的 `ProxyError` 翻译为面向排障的中文诊断语：
 * 401 与 407 分开说明，避免把「密码错/订阅过期」与「没带凭据」混为一谈。
 */
export function translateProxyError(error: unknown): unknown {
  if (!(error instanceof ProxyError)) return error;
  const match = /:\s*(\d{3})(?:\s+(.*))?$/.exec(error.message);
  if (match) {
    const code = Number(match[1]);
    const statusText = match[2] ? `${match[1]} ${match[2]}` : match[1];
    if (code === 401) {
      return new Error(`代理拒绝了凭据（HTTP/1.1 ${statusText}）：proxy_url 里的用户名或密码不对，或代理那边的订阅已过期`);
    }
    if (code === 407) {
      return new Error(`代理要求认证（HTTP/1.1 ${statusText}）：proxy_url 里没有带用户名与密码`);
    }
    return new Error(`代理拒绝隧道：HTTP/1.1 ${statusText}`);
  }
  return new Error(`代理拒绝隧道：${error.message}`);
}

/** 补齐 `Accept-Encoding: identity`，避免代理返回 gzip 压缩流导致 SSE 无法解析。 */
function headersWithIdentity(headers: Record<string, string>): Record<string, string> {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'accept-encoding') return headers;
  }
  return { ...headers, 'Accept-Encoding': 'identity' };
}

/** 清理逐跳响应头，防止重新分帧后的流与原响应的 `Transfer-Encoding`/`Content-Length` 打架。 */
export function stripHopByHopHeaders(response: Response): Response {
  const hasHopHeader = HOP_BY_HOP_HEADERS.some((name) => response.headers.has(name));
  if (!hasHopHeader) return response;
  const headers = new Headers(response.headers);
  for (const name of HOP_BY_HOP_HEADERS) headers.delete(name);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function withCleanup(stream: ReadableStream<Uint8Array>, cleanup: () => void): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await reader.read();
      } catch (error) {
        cleanup();
        throw error;
      }
      if (result.done) {
        cleanup();
        controller.close();
      } else {
        controller.enqueue(result.value);
      }
    },
    cancel(reason) {
      cleanup();
      return reader.cancel(reason);
    },
  });
}

/**
 * 分段请求体（`ChunkedBody`，如 20+ MiB 多图会话）不能走 `proxyFetcher.fetch()`：
 * `workers-fetch-proxy` 的 `exchange()` 会先 `await request.arrayBuffer()` 把整包合并拷贝一次，
 * 在 128 MiB isolate 堆上容易触发内存倍增。改走 `proxyFetcher.connect()` 拿到带原生外层 TLS
 * 与背压内层 `subtls` 的 socket，逐块流式直写。
 */
async function sendChunkedViaProxy({
  fetcher,
  target,
  connectTarget,
  method,
  headers,
  body,
}: {
  fetcher: Fetcher;
  target: URL;
  connectTarget: { host: string; port: number };
  method: string;
  headers: Record<string, string>;
  body: ChunkedBody;
}): Promise<Response> {
  const socket = fetcher.connect(
    { hostname: connectTarget.host, port: connectTarget.port },
    {
      secureTransport: target.protocol === 'https:' ? 'on' : 'off',
      allowHalfOpen: false,
    },
  );
  const close = () => {
    socket.close().catch(() => {});
  };
  try {
    const lines = [
      `${method} ${target.pathname}${target.search} HTTP/1.1`,
      `Host: ${target.host}`,
      'Connection: close',
    ];
    for (const [name, value] of Object.entries(headersWithIdentity(headers))) {
      lines.push(`${name}: ${value}`);
    }
    lines.push(`Content-Length: ${body.byteLength}`);

    const writer = socket.writable.getWriter();
    try {
      await writer.write(encoder.encode(`${lines.join('\r\n')}\r\n\r\n`));
      for (const part of body.chunks) {
        if (part.byteLength > 0) {
          await writeInChunks((chunk) => writer.write(chunk), part);
        }
      }
    } finally {
      writer.releaseLock();
    }

    const reader = socket.readable.getReader();
    const response = await readResponse({
      read: async () => {
        const { value, done } = await reader.read();
        return done ? undefined : value;
      },
      write: async () => {
        throw new Error('响应读取阶段不应继续写入隧道');
      },
    });
    if (response.body === null) {
      close();
      return response;
    }
    return new Response(withCleanup(response.body, close), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * 一次走上游代理的请求。
 *
 * 请求侧固定带 `Accept-Encoding: identity`：压缩过的响应体到不了 SSE 解析器手里，
 * 而省下的那点带宽在这里没有意义。
 *
 * ASSUMPTION: 这条路上不接 `AbortSignal`——隧道里的读没有可取消的原语，硬取消只会把半个响应
 * 留在 socket 里。挂在隧道上的请求由 Worker 自己的执行时限结束。
 */
export type UpstreamBody = BodyInit | ChunkedBody;

export async function fetchViaProxy({
  proxy,
  url,
  init,
}: {
  proxy: ProxyTarget;
  url: string;
  init: { method: string; headers: Record<string, string>; body?: UpstreamBody };
}): Promise<Response> {
  const target = new URL(url);
  const connectTarget = connectTargetOf(target);
  // INVARIANT: `url` 是 `protocolUrlFor` 从 base_url 拼出来的；读不出目标说明库里的地址已经坏了。
  if (connectTarget === null) throw new Error(`隧道目标读不出来：${url}`);

  const credentials = proxyCredentialsFrom(proxy);
  const tls = createBackpressuredSubtls();
  const fetcher =
    proxy.tls === true ? createHTTPSProxy(credentials, { tls }) : createHTTPProxy(credentials, { tls });

  try {
    if (isChunkedBody(init.body)) {
      return await sendChunkedViaProxy({
        fetcher,
        target,
        connectTarget,
        method: init.method,
        headers: init.headers,
        body: init.body,
      });
    }
    const headers = headersWithIdentity(init.headers);
    const response = await fetcher.fetch(url, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    return stripHopByHopHeaders(response);
  } catch (error) {
    throw translateProxyError(error);
  }
}

/**
 * 把一次上游请求发出去：这条上游配了代理就进隧道，没配就是普通 `fetch`。
 *
 * 两条路都交回一个 `Response`，调用方不必知道走的是哪条——记账、桥接、直通都照旧。
 */
export async function sendUpstream({
  env,
  address,
  provider,
  url,
  init,
}: {
  env: Env;
  /** 上游主人的地址（公共池那条属于站点），与解密钥用的是同一个。 */
  address: string;
  provider: { id: string; sealed_proxy: string };
  url: string;
  init: { method?: string; headers: Record<string, string>; body?: UpstreamBody };
}): Promise<Response> {
  if (provider.sealed_proxy === '') {
    if (isChunkedBody(init.body)) {
      return fetch(url, toFetchInit(init.headers, init.body, init.method ?? 'POST'));
    }
    return fetch(url, init as RequestInit);
  }
  const raw = await unsealProviderKey({ env, address, providerId: provider.id, sealed: provider.sealed_proxy });
  const proxy = parseProxyUrl(raw);
  // INVARIANT: 写入前已用同一个解析器校验过；解析不出来说明库被绕过路由改过。
  if (proxy === null) throw new Error('这条上游的代理地址读不出来');
  return fetchViaProxy({ proxy, url, init: { method: init.method ?? 'GET', headers: init.headers, body: init.body } });
}
