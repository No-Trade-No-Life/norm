/**
 * 代理这条路的「传输」那半：连代理、开 CONNECT 隧道、在隧道里握手，然后把一次请求发出去。
 *
 * 为什么 TLS 必须自己做：运行时 `startTls()` 的 SNI 钉死在 `connect()` 的主机上，隧道里再
 * 握手就等于拿着代理的证书去验目标站。所以隧道内层换成 subtls 在用户态握手，代价是信任锚
 * 要自带一份（见 `src/ca-roots.ts`）——那是打包时的一份根证书快照。
 */
import { connect } from 'cloudflare:sockets';
import { LazyReadFunctionReadQueue, startTls } from 'subtls';
import { CA_ROOTS } from './ca-roots';
import type { Env } from './env';
import { unsealProviderKey } from './seal';
import { connectTargetOf, indexOfHeadEnd, parseProxyUrl, readResponse, type ProxyTarget, type Tunnel } from './proxy';
import { isChunkedBody, toFetchInit, type ChunkedBody } from './json-blob-splice';

const encoder = new TextEncoder();
const decoder = new TextDecoder('latin1');

/**
 * 连代理、开隧道、在隧道里握手。
 *
 * INVARIANT: 代理回的那一行必须是 2xx。407 说明凭据不对，别的说明它不肯转——两种都要把原话
 * 交出去，不能让调用方以为「上游坏了」。
 */
/**
 * 到代理这一跳的字节流：明文就是 socket 本身，加密就是套在 socket 上的那层 TLS。
 *
 * 加密代理多握一次手，换来的是「Worker → 代理」这一段不再明文——Basic 凭据、CONNECT 的
 * 目标主机名、以及之后所有字节都在 TLS 里。目标站那一层 TLS 由 `openTunnel` 再叠一次，
 * 两层各证各的身份（代理出示代理的证书，上游出示上游的证书）。
 */
async function proxyTransport(proxy: ProxyTarget): Promise<Tunnel> {
  const socket = connect({ hostname: proxy.host, port: proxy.port });
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  if (proxy.tls !== true) {
    return {
      read: async () => {
        const { value, done } = await reader.read();
        return done ? undefined : value;
      },
      write: async (data) => {
        await writer.write(data);
      },
    };
  }
  // subtls 的写回调是同步的，错误没法抛回去；写失败时连接已经断了，下一次读会如实报错。
  const queue = new LazyReadFunctionReadQueue(async () => {
    const { value, done } = await reader.read();
    return done ? undefined : value;
  });
  const sink = chainedSink({ write: (bytes) => writer.write(bytes) });
  const outer = await startTls(proxy.host, CA_ROOTS, queue.read.bind(queue), (data) => sink.enqueue(data));
  return { read: () => outer.read(), write: (data) => sink.writeThrough(outer, data) };
}

/**
 * 隧道写请求体时的背压。
 *
 * 两件事必须同时成立：字节先过 TLS（`tls.write` 把明文交给协议层，密文由回调交给 socket），
 * 以及块间等 socket 真的收下。只做前者（fire-and-forget）会在请求体变大时把 socket 的写队列
 * 挤爆——现场边界：50KB 通、64KB 起必断，与响应大小无关；只做后者等于把明文直接写进 socket。
 *
 * 所以回调用一条 promise 链把 socket 写串起来（它是同步签名，等不了），对外按 16KiB 交给
 * TLS、块间等那条链。等的是 `write()` 的 promise，不是 `writer.ready`：后者在 Workers 的
 * socket writer 上不可依赖。
 */
function chainedSink(sink: { write: (data: Uint8Array) => Promise<unknown> }) {
  let pending: Promise<unknown> = Promise.resolve();
  return {
    enqueue: (data: Uint8Array) => {
      pending = pending.then(() => sink.write(data)).catch(() => undefined);
    },
    settled: () => pending,
    writeThrough: async (tls: { write: (data: Uint8Array) => unknown }, data: Uint8Array) => {
      for (let offset = 0; offset < data.length; offset += WRITE_CHUNK_BYTES) {
        tls.write(data.subarray(offset, offset + WRITE_CHUNK_BYTES));
        await pending;
      }
    },
  };
}

async function openTunnel(proxy: ProxyTarget, target: { host: string; port: number }): Promise<Tunnel> {
  const transport = await proxyTransport(proxy);
  await transport.write(
    encoder.encode(
      [
        `CONNECT ${target.host}:${target.port} HTTP/1.1`,
        `Host: ${target.host}:${target.port}`,
        ...(proxy.authorization === '' ? [] : [`Proxy-Authorization: ${proxy.authorization}`]),
        '',
        '',
      ].join('\r\n'),
    ),
  );

  let pending = new Uint8Array(0);
  let status = '';
  // 读到响应头为止。头之后的字节已经在隧道里了（可能正是服务端的 ServerHello），不能丢。
  while (status === '') {
    const value = await transport.read();
    if (value === undefined) throw new Error('代理在隧道建立之前就断开了');
    const merged = new Uint8Array(pending.length + value.length);
    merged.set(pending);
    merged.set(value, pending.length);
    const end = indexOfHeadEnd(merged);
    if (end < 0) {
      pending = merged;
      continue;
    }
    status = decoder.decode(merged.slice(0, end)).split('\r\n')[0];
    pending = merged.slice(end + 4);
  }
  if (!/^HTTP\/1\.[01] 2\d\d/.test(status)) {
    // 代理回的是它自己的话，不是上游的。401 与 407 要分开说：一个是「带了凭据但被拒」，
    // 一个是「压根没带凭据」。把这两句原话交出去，比「代理拒绝隧道：HTTP/1.1 401」有用得多——
    // 前者要人去改 proxy_url 里的密码，后者要人补上用户名与密码，两件事不该长得一样。
    const code = Number(status.split(' ')[1] ?? 0);
    if (code === 401) throw new Error(`代理拒绝了凭据（${status}）：proxy_url 里的用户名或密码不对，或代理那边的订阅已过期`);
    if (code === 407) throw new Error(`代理要求认证（${status}）：proxy_url 里没有带用户名与密码`);
    throw new Error(`代理拒绝隧道：${status}`);
  }

  const queue = new LazyReadFunctionReadQueue(async () => {
    if (pending.length > 0) {
      const out = pending;
      pending = new Uint8Array(0);
      return out;
    }
    return transport.read();
  });
  const sink = chainedSink({ write: (bytes) => transport.write(bytes) });
  const tls = await startTls(target.host, CA_ROOTS, queue.read.bind(queue), (data) => sink.enqueue(data));
  return { read: () => tls.read(), write: (data) => sink.writeThrough(tls, data) };
}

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

export async function writeInChunks(
  write: (chunk: Uint8Array) => Promise<void>,
  data: Uint8Array,
): Promise<void> {
  for (let offset = 0; offset < data.length; offset += WRITE_CHUNK_BYTES) {
    await write(data.subarray(offset, offset + WRITE_CHUNK_BYTES));
  }
}

/**
 * 请求体归一成字节：转发面递进来的可能是字符串（JSON），也可能是二进制（音频上传）。
 * 流与表单不在支持之列——这条路上我们得自己算 Content-Length。
 */
async function bodyBytes(body: BodyInit | undefined): Promise<Uint8Array | undefined> {
  if (body === undefined) return undefined;
  if (typeof body === 'string') return encoder.encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  throw new Error('代理这条路上只支持字符串或二进制请求体');
}

/**
 * 一次走上游代理的请求。
 *
 * 请求侧固定发 HTTP/1.1 + `Accept-Encoding: identity`：压缩过的响应体到不了 SSE 解析器手里，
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
  const tunnel = await openTunnel(proxy, connectTarget);

  const chunked = isChunkedBody(init.body) ? init.body : null;
  const body = chunked !== null ? null : ((await bodyBytes(init.body as BodyInit | undefined)) ?? null);
  const contentLength = chunked !== null ? chunked.byteLength : body !== null ? body.byteLength : null;
  const lines = [
    `${init.method} ${target.pathname}${target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    'Connection: close',
    'Accept-Encoding: identity',
  ];
  for (const [name, value] of Object.entries(init.headers)) lines.push(`${name}: ${value}`);
  if (contentLength !== null) lines.push(`Content-Length: ${contentLength}`);
  await tunnel.write(encoder.encode(`${lines.join('\r\n')}\r\n\r\n`));
  if (chunked !== null) {
    for (const part of chunked.chunks) {
      if (part.byteLength > 0) await writeInChunks((chunk) => tunnel.write(chunk), part);
    }
  } else if (body !== null) {
    await writeInChunks((chunk) => tunnel.write(chunk), body);
  }

  return readResponse(tunnel);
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
