/**
 * 代理这条路的「传输」与「探活」：分阶段建连代理、执行 CONNECT 握手、在隧道里升级内层 TLS，
 * 然后把一次 HTTP/1.1 请求发出去。
 *
 * 为什么要把「连代理 / 外层 TLS / CONNECT 握手」与「隧道内目标站 TLS / 上游 HTTP」严格分阶段：
 *   - 此前委托给外部代理 fetcher 时，只有非 2xx CONNECT 状态码才抛 `ProxyError`，而代理 TCP 拒连、
 *     DNS 失败、外层 HTTPS 代理 TLS 失败、非 HTTP 端口响应、中途 EOF 甚至明文 HTTP 代理返回 407
 *     都会变成普通 `Error`，上层只能报「Provider 不可达：unexpected EOF」，让人摸不着头脑；
 *   - 分阶段后，代理自身这一跳的任何失败都会被显式包装为 `ProxyTunnelError`（带 `stage` 与
 *     `statusCode`），同时 `probeProxyTarget` / `probeProviderProxy` 与转发面共用同一段建连与
 *     CONNECT 握手代码，保证探针与真实转发 100% 同构。
 *
 * 传输细节：
 *   - `Worker → 代理`：明文 `http://` 代理走裸 socket，`https://` 代理走 Cloudflare Workers 原生
 *     C++ TLS（`secureTransport: 'on'`）；
 *   - `代理隧道 → 目标站`：通过 `userspaceTlsSocket` 接入带 16 KiB 写背压的 `subtls`，并把
 *     `CA_ROOTS` 根证书库解析结果在 Isolate 级缓存一次（避免每笔请求重 parse 200 KB PEM）。
 */
import { connect } from 'cloudflare:sockets';
import {
  ProxyError,
  userspaceTlsSocket,
  type Credentials,
  type TlsSession,
  type TlsUpgrade,
} from 'workers-fetch-proxy';
import { LazyReadFunctionReadQueue, TrustedCert, startTls, type RootCertsDatabase } from 'subtls';
import { CA_ROOTS } from './ca-roots';
import type { Env } from './env';
import { unsealProviderKey } from './seal';
import { connectTargetOf, indexOfHeadEnd, parseProxyUrl, readResponse, type ProxyTarget } from './proxy';
import { inspectProxyExit, type ProxyExitIntel } from './proxy-intel';
import { isChunkedBody, toFetchInit, type ChunkedBody } from './json-blob-splice';

const encoder = new TextEncoder();
const latin1 = new TextDecoder('latin1');

/** 一条 TLS record 的量级（16 KiB）：块间等待底层 socket 写落盘，防止大请求体挤爆写队列。 */
const WRITE_CHUNK_BYTES = 16 * 1024;
/** 代理 CONNECT 响应头上限（16 KiB）：防止误填非 HTTP 端口时被垃圾字节撑爆内存。 */
const MAX_CONNECT_HEAD_BYTES = 16 * 1024;
/** 独立代理健康检查超时（毫秒）。 */
export const PROXY_PROBE_TIMEOUT_MS = 8_000;
/** 探针（拉模型 / 查额度）遇到模糊网络错误时顺手复核代理状态的短超时（毫秒）。 */
export const PROXY_DIAG_TIMEOUT_MS = 4_000;

/** 逐跳头：HTTP/1.1 响应体经由我们重新分帧后，这些头必须剥离。 */
const HOP_BY_HOP_HEADERS = ['transfer-encoding', 'connection', 'content-length', 'keep-alive'] as const;

/** 请求序列化时由我们自己管理的头，避免与外部传入值重复或冲突。 */
const MANAGED_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'keep-alive',
  'proxy-connection',
  'te',
  'upgrade',
  'trailer',
]);

/** 代理故障阶段，供 API、熔断原因与前端直接定位问题来源。 */
export type ProxyFailureStage = 'config' | 'connect' | 'auth' | 'handshake' | 'refused' | 'timeout';

/**
 * 显式代理故障错误：凡是发生在「配置解析 / 连代理 / 外层 TLS / 代理认证 / CONNECT 握手」阶段的失败
 * 一律抛出此类型，绝不与目标上游的网络错误或业务状态码混淆。
 */
export class ProxyTunnelError extends Error {
  readonly stage: ProxyFailureStage;
  readonly statusCode: number | null;

  constructor(stage: ProxyFailureStage, message: string, statusCode: number | null = null) {
    super(message);
    this.name = 'ProxyTunnelError';
    this.stage = stage;
    this.statusCode = statusCode;
  }
}

export function isProxyTunnelError(error: unknown): error is ProxyTunnelError {
  return error instanceof ProxyTunnelError;
}

/** 拨号函数签名（默认使用 `cloudflare:sockets` 的 `connect`；测试可注入桩验证全部分支）。 */
export type ProxyDialer = (address: SocketAddress, options?: SocketOptions) => Socket;

/** 一次代理健康检查的结构化结果。 */
export type ProxyProbeResult =
  | {
      ok: true;
      stage: 'ok';
      status_code: number | null;
      latency_ms: number;
      target: string;
      error: null;
      exit: ProxyExitIntel | null;
    }
  | {
      ok: false;
      stage: ProxyFailureStage;
      status_code: number | null;
      latency_ms: number;
      target: string;
      error: string;
      exit: null;
    };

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
 * 隧道写请求体时的背压适配器：按 16 KiB 交给 TLS、块间等 socket 落盘并及时传播首个写错误。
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

/** 带 16 KiB 写背压与 Isolate 级根证书缓存的内层 TLS 升级钩子。 */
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

/** 从 `ProxyTarget` 还原 `workers-fetch-proxy` 风格的 `Credentials`（保留向后兼容导出）。 */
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

/** 将代理 CONNECT 非 2xx 状态码翻译为面向排障的 `ProxyTunnelError`。 */
export function proxyStatusError(
  status: number,
  statusText: string,
  hasAuthorization: boolean,
): ProxyTunnelError {
  const label = statusText ? `${status} ${statusText}` : String(status);
  if (status === 401) {
    return new ProxyTunnelError(
      'auth',
      `代理拒绝了凭据（HTTP/1.1 ${label}）：proxy_url 里的用户名或密码不对，或代理那边的订阅已过期`,
      status,
    );
  }
  if (status === 407) {
    return new ProxyTunnelError(
      'auth',
      hasAuthorization
        ? `代理认证失败（HTTP/1.1 ${label}）：proxy_url 里的用户名或密码不对，或代理那边的订阅已过期`
        : `代理要求认证（HTTP/1.1 ${label}）：proxy_url 里没有带用户名与密码`,
      status,
    );
  }
  if (status === 403) {
    return new ProxyTunnelError(
      'refused',
      `代理拒绝隧道：HTTP/1.1 ${label}（代理访问规则禁止连接该目标主机或端口）`,
      status,
    );
  }
  if (status === 502 || status === 503 || status === 504) {
    return new ProxyTunnelError(
      'refused',
      `代理拒绝隧道：HTTP/1.1 ${label}（代理无法连通目标上游或代理自身过载）`,
      status,
    );
  }
  return new ProxyTunnelError('refused', `代理拒绝隧道：HTTP/1.1 ${label}`, status);
}

/** 兼容翻译 `workers-fetch-proxy` 的 `ProxyError` 为 `ProxyTunnelError`。 */
export function translateProxyError(error: unknown, hasAuthorization = false): unknown {
  if (isProxyTunnelError(error)) return error;
  if (!(error instanceof ProxyError)) return error;
  const match = /:\s*(\d{3})(?:\s+(.*))?$/.exec(error.message);
  if (match) {
    return proxyStatusError(Number(match[1]), match[2] ?? '', hasAuthorization);
  }
  return new ProxyTunnelError('refused', `代理拒绝隧道：${error.message}`);
}

function formatAuthority(host: string, port: number): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message.trim();
  const text = String(error ?? '').trim();
  return text === '' ? '未知连接错误' : text;
}

async function withTimeout<T>(
  promise: Promise<T>,
  deadlineAt: number | null,
  onTimeout: () => Error,
): Promise<T> {
  if (deadlineAt === null) return promise;
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw onTimeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * 阶段 1 + 阶段 2：拨通代理服务器并完成 HTTP CONNECT 握手。
 *
 * 凡是代理自身不可达、外层 TLS 失败、超时、认证失败（401/407）、非 HTTP 协议端口或拒绝建隧道，
 * 都在这里立刻关闭底层 socket 并抛出显式的 `ProxyTunnelError`。
 */
export async function openProxyConnectTunnel({
  proxy,
  target,
  timeoutMs,
  dial = connect,
}: {
  proxy: ProxyTarget;
  target: { host: string; port: number };
  timeoutMs?: number;
  dial?: ProxyDialer;
}): Promise<{ socket: Socket; leftover: Uint8Array; statusCode: number; latencyMs: number }> {
  const startedAt = Date.now();
  const deadlineAt = timeoutMs !== undefined && timeoutMs > 0 ? startedAt + timeoutMs : null;
  const timeoutLabel = timeoutMs !== undefined ? `${Math.max(1, Math.round(timeoutMs / 1000))} 秒` : '限定时间';

  let socket: Socket;
  try {
    socket = dial(
      { hostname: proxy.host, port: proxy.port },
      { secureTransport: proxy.tls === true ? 'on' : 'off', allowHalfOpen: false },
    );
  } catch (error) {
    throw new ProxyTunnelError(
      'connect',
      proxy.tls === true
        ? `无法连接 HTTPS 代理（${proxy.host}:${proxy.port}）：${errorMessageOf(error)}`
        : `无法连接代理（${proxy.host}:${proxy.port}）：${errorMessageOf(error)}`,
    );
  }

  const closeQuietly = () => {
    socket.close().catch(() => {});
  };

  // 阶段 1：等待到代理本身的 TCP（以及 https:// 代理的外层 TLS）建立完成。
  try {
    await withTimeout(
      socket.opened,
      deadlineAt,
      () => new ProxyTunnelError('timeout', `连接代理超时（${timeoutLabel}内未响应）：请检查代理地址、端口与网络可达性`),
    );
  } catch (error) {
    closeQuietly();
    if (isProxyTunnelError(error)) throw error;
    throw new ProxyTunnelError(
      'connect',
      proxy.tls === true
        ? `无法连接 HTTPS 代理（TCP/TLS 握手失败）：${errorMessageOf(error)}`
        : `无法连接到代理服务器：${errorMessageOf(error)}`,
    );
  }

  // 阶段 2：向代理发送 CONNECT 并读取代理响应头。
  const authority = formatAuthority(target.host, target.port);
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  if (proxy.authorization !== '') lines.push(`Proxy-Authorization: ${proxy.authorization}`);
  const payload = encoder.encode(`${lines.join('\r\n')}\r\n\r\n`);

  const writer = socket.writable.getWriter();
  try {
    await withTimeout(
      writer.write(payload),
      deadlineAt,
      () => new ProxyTunnelError('timeout', `向代理发送 CONNECT 请求超时（${timeoutLabel}内未完成）`),
    );
  } catch (error) {
    try {
      writer.releaseLock();
    } catch {
      // ignore
    }
    closeQuietly();
    if (isProxyTunnelError(error)) throw error;
    throw new ProxyTunnelError('connect', `向代理发送握手请求失败：${errorMessageOf(error)}`);
  }
  writer.releaseLock();

  const reader = socket.readable.getReader();
  let buf: Uint8Array = new Uint8Array(0);
  let headEnd = -1;
  try {
    while (headEnd === -1) {
      const { value, done } = await withTimeout(
        reader.read(),
        deadlineAt,
        () => new ProxyTunnelError('timeout', `代理 CONNECT 握手超时（${timeoutLabel}内未返回响应）`),
      );
      if (done || !value) {
        throw new ProxyTunnelError(
          'handshake',
          '代理在 CONNECT 握手阶段断开了连接：请确认代理服务正常运行且支持 HTTP CONNECT',
        );
      }
      buf = concatBytes(buf, value);
      headEnd = indexOfHeadEnd(buf);
      if (headEnd === -1 && buf.byteLength > MAX_CONNECT_HEAD_BYTES) {
        throw new ProxyTunnelError(
          'handshake',
          '代理返回的握手响应过大，请确认填写的是 HTTP/HTTPS 代理端口',
        );
      }
    }
  } catch (error) {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    closeQuietly();
    if (isProxyTunnelError(error)) throw error;
    throw new ProxyTunnelError('handshake', `读取代理 CONNECT 响应失败：${errorMessageOf(error)}`);
  }
  reader.releaseLock();

  const headText = latin1.decode(buf.subarray(0, headEnd));
  const statusLine = headText.split('\r\n', 1)[0] ?? '';
  const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine);
  if (!match) {
    closeQuietly();
    throw new ProxyTunnelError(
      'handshake',
      '代理返回的不是合法 HTTP 响应：请确认填写的是 HTTP/HTTPS 代理端口（不支持 SOCKS5 或非代理端口）',
    );
  }
  const statusCode = Number(match[1]);
  const statusText = (match[2] ?? '').trim();
  if (statusCode < 200 || statusCode >= 300) {
    closeQuietly();
    throw proxyStatusError(statusCode, statusText, proxy.authorization !== '');
  }

  return {
    socket,
    leftover: buf.subarray(headEnd + 4),
    statusCode,
    latencyMs: Math.max(0, Date.now() - startedAt),
  };
}

/** 把 CONNECT 握手时多读到的字节无损前置到 `socket.readable`，零字节时直接透传原 socket。 */
export function prependSocketReadable(socket: Socket, leftover: Uint8Array): Socket {
  if (leftover.byteLength === 0) return socket;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let prefixSent = false;
  const readable = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!prefixSent) {
        prefixSent = true;
        controller.enqueue(leftover);
        return;
      }
      reader ??= socket.readable.getReader();
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return (reader ?? socket.readable.getReader()).cancel(reason);
    },
  });
  return {
    readable,
    writable: socket.writable,
    opened: socket.opened,
    closed: socket.closed,
    upgraded: socket.upgraded,
    secureTransport: socket.secureTransport,
    close: () => socket.close(),
    startTls: (options?: TlsOptions) => socket.startTls(options),
  };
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

/** 在已建立的（明文或内层 TLS）socket 上发送一次 HTTP/1.1 请求并读回 `Response`。 */
async function sendHttp1OnSocket({
  socket,
  target,
  method,
  headers,
  body,
  absoluteForm = false,
  proxyAuthorization = '',
}: {
  socket: Socket;
  target: URL;
  method: string;
  headers: Record<string, string>;
  body?: UpstreamBody;
  absoluteForm?: boolean;
  proxyAuthorization?: string;
}): Promise<Response> {
  const close = () => {
    socket.close().catch(() => {});
  };
  try {
    const requestTarget = absoluteForm ? target.href : `${target.pathname}${target.search}`;
    const normalizedHeaders = headersWithIdentity(headers);

    let chunkedPayload: ChunkedBody | null = null;
    let bodyBytes: Uint8Array | null = null;
    let finalHeaders: Array<[string, string]> = [];

    if (isChunkedBody(body)) {
      chunkedPayload = body;
      for (const [name, value] of Object.entries(normalizedHeaders)) {
        if (!MANAGED_REQUEST_HEADERS.has(name.toLowerCase())) {
          finalHeaders.push([name, value]);
        }
      }
    } else {
      // 借助標準 Request 规范化 FormData / Blob / string / Uint8Array 及 multipart boundary 头。
      const req = new Request(target.href, {
        method,
        headers: normalizedHeaders,
        ...(body !== undefined ? { body } : {}),
      });
      bodyBytes = req.body ? new Uint8Array(await req.arrayBuffer()) : null;
      req.headers.forEach((value, name) => {
        if (!MANAGED_REQUEST_HEADERS.has(name.toLowerCase())) {
          finalHeaders.push([name, value]);
        }
      });
    }

    const lines = [`${method} ${requestTarget} HTTP/1.1`, `Host: ${target.host}`, 'Connection: close'];
    for (const [name, value] of finalHeaders) lines.push(`${name}: ${value}`);
    if (absoluteForm && proxyAuthorization !== '') {
      lines.push(`Proxy-Authorization: ${proxyAuthorization}`);
    }
    const contentLength = chunkedPayload ? chunkedPayload.byteLength : bodyBytes?.byteLength;
    if (contentLength !== undefined) lines.push(`Content-Length: ${contentLength}`);

    const writer = socket.writable.getWriter();
    try {
      await writer.write(encoder.encode(`${lines.join('\r\n')}\r\n\r\n`));
      if (chunkedPayload) {
        for (const part of chunkedPayload.chunks) {
          if (part.byteLength > 0) {
            await writeInChunks((chunk) => writer.write(chunk), part);
          }
        }
      } else if (bodyBytes && bodyBytes.byteLength > 0) {
        await writeInChunks((chunk) => writer.write(chunk), bodyBytes);
      }
    } finally {
      writer.releaseLock();
    }

    const reader = socket.readable.getReader();
    const response = await readResponse(
      {
        read: async () => {
          const { value, done } = await reader.read();
          return done ? undefined : value;
        },
        write: async () => {
          throw new Error('响应读取阶段不应继续写入隧道');
        },
      },
      { method },
    );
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

export type UpstreamBody = BodyInit | ChunkedBody;

/**
 * 一次走上游代理的请求：
 *   - HTTPS 上游与 ChunkedBody：显式两阶段建代理隧道（`openProxyConnectTunnel`）→ 内层背压 `subtls` → HTTP/1.1；
 *   - 明文 HTTP 上游（非 ChunkedBody）：直连代理发 absolute-form 请求，同样显式捕获代理建连失败与 407 认证失败。
 */
export async function fetchViaProxy({
  proxy,
  url,
  init,
  dial = connect,
}: {
  proxy: ProxyTarget;
  url: string;
  init: { method: string; headers: Record<string, string>; body?: UpstreamBody };
  dial?: ProxyDialer;
}): Promise<Response> {
  const target = new URL(url);
  const connectTarget = connectTargetOf(target);
  if (connectTarget === null) throw new Error(`隧道目标读不出来：${url}`);

  if (target.protocol === 'http:' && !isChunkedBody(init.body)) {
    let rawSocket: Socket;
    try {
      rawSocket = dial(
        { hostname: proxy.host, port: proxy.port },
        { secureTransport: proxy.tls === true ? 'on' : 'off', allowHalfOpen: false },
      );
      await rawSocket.opened;
    } catch (error) {
      throw new ProxyTunnelError(
        'connect',
        proxy.tls === true
          ? `无法连接 HTTPS 代理（TCP/TLS 握手失败）：${errorMessageOf(error)}`
          : `无法连接到代理服务器：${errorMessageOf(error)}`,
      );
    }
    const response = await sendHttp1OnSocket({
      socket: rawSocket,
      target,
      method: init.method,
      headers: init.headers,
      body: init.body,
      absoluteForm: true,
      proxyAuthorization: proxy.authorization,
    });
    if (response.status === 407) {
      await response.body?.cancel().catch(() => {});
      throw proxyStatusError(407, response.statusText || 'Proxy Authentication Required', proxy.authorization !== '');
    }
    return stripHopByHopHeaders(response);
  }

  const tunnel = await openProxyConnectTunnel({ proxy, target: connectTarget, dial });
  const rawTunnelSocket = prependSocketReadable(tunnel.socket, tunnel.leftover);
  const transportSocket =
    target.protocol === 'https:'
      ? createBackpressuredSubtls()(rawTunnelSocket, connectTarget.host)
      : rawTunnelSocket;

  const response = await sendHttp1OnSocket({
    socket: transportSocket,
    target,
    method: init.method,
    headers: init.headers,
    body: init.body,
  });
  return stripHopByHopHeaders(response);
}

/**
 * 独立代理状态检查：测试「连接代理（含外层 TLS）→ 认证 → CONNECT 到目标上游主机端口」。
 * 成功后立即关闭隧道，不向上游发任何 API 请求、不消耗上游配额。
 */
export type ProxyExitInspector = (proxy: ProxyTarget) => Promise<ProxyExitIntel | null>;

export async function probeProxyTarget({
  proxy,
  target,
  timeoutMs = PROXY_PROBE_TIMEOUT_MS,
  dial = connect,
  inspectExit = false,
  inspectExitFn,
}: {
  proxy: ProxyTarget;
  target: { host: string; port: number };
  timeoutMs?: number;
  dial?: ProxyDialer;
  /** 仅管理面显式检测时传 true，额外经代理探测出口 IP 与多维度纯净度画像；失败不影响连通性结论。 */
  inspectExit?: boolean;
  inspectExitFn?: ProxyExitInspector;
}): Promise<ProxyProbeResult> {
  const startedAt = Date.now();
  const targetText = formatAuthority(target.host, target.port);
  try {
    const tunnel = await openProxyConnectTunnel({ proxy, target, timeoutMs, dial });
    tunnel.socket.close().catch(() => {});
    let exit: ProxyExitIntel | null = null;
    if (inspectExit) {
      const runInspect: ProxyExitInspector =
        inspectExitFn ??
        ((p) =>
          inspectProxyExit({
            proxy: p,
            fetchViaProxyFn: ({ proxy: px, url, init }) => fetchViaProxy({ proxy: px, url, init, dial }),
          }));
      try {
        exit = await runInspect(proxy);
      } catch {
        // 出口 IP / 画像源异常不反噬连通性判定
        exit = null;
      }
    }
    return {
      ok: true,
      stage: 'ok',
      status_code: tunnel.statusCode,
      latency_ms: tunnel.latencyMs,
      target: targetText,
      error: null,
      exit,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (isProxyTunnelError(error)) {
      return {
        ok: false,
        stage: error.stage,
        status_code: error.statusCode,
        latency_ms: latencyMs,
        target: targetText,
        error: error.message,
        exit: null,
      };
    }
    return {
      ok: false,
      stage: 'connect',
      status_code: null,
      latency_ms: latencyMs,
      target: targetText,
      error: `代理探测异常：${errorMessageOf(error)}`,
      exit: null,
    };
  }
}

/** 检查一条已保存上游代理节点的连通性（按节点 id 作为 AAD 解封密文，测到目标主机的 CONNECT 隧道）。 */
export async function probeSavedProxy({
  env,
  address,
  proxyId,
  sealedUrl,
  targetUrl,
  timeoutMs = PROXY_PROBE_TIMEOUT_MS,
  dial = connect,
  inspectExit = false,
  inspectExitFn,
}: {
  env: Env;
  address: string;
  proxyId: string;
  sealedUrl: string;
  targetUrl: string;
  timeoutMs?: number;
  dial?: ProxyDialer;
  inspectExit?: boolean;
  inspectExitFn?: ProxyExitInspector;
}): Promise<ProxyProbeResult> {
  const connectTarget = connectTargetOf(targetUrl);
  const targetText = connectTarget ? formatAuthority(connectTarget.host, connectTarget.port) : targetUrl;
  let raw: string;
  try {
    raw = await unsealProviderKey({ env, address, providerId: proxyId, sealed: sealedUrl });
  } catch (error) {
    return {
      ok: false,
      stage: 'config',
      status_code: null,
      latency_ms: 0,
      target: targetText,
      error: `这条代理节点的密文解不开：${errorMessageOf(error)}`,
      exit: null,
    };
  }
  const proxy = parseProxyUrl(raw);
  if (proxy === null) {
    return {
      ok: false,
      stage: 'config',
      status_code: null,
      latency_ms: 0,
      target: targetText,
      error: '这条代理节点的地址格式无效',
      exit: null,
    };
  }
  if (connectTarget === null) {
    return {
      ok: false,
      stage: 'config',
      status_code: null,
      latency_ms: 0,
      target: targetText,
      error: `无法解析目标地址：${targetUrl}`,
      exit: null,
    };
  }
  return probeProxyTarget({ proxy, target: connectTarget, timeoutMs, dial, inspectExit, inspectExitFn });
}

/** 检查一条已保存上游提供商所链接代理节点的连通性。 */
export async function probeProviderProxy({
  env,
  address,
  provider,
  timeoutMs = PROXY_PROBE_TIMEOUT_MS,
  dial = connect,
  inspectExit = false,
  inspectExitFn,
}: {
  env: Env;
  address: string;
  provider: { id: string; proxy_id?: string | null; base_url: string; sealed_proxy: string };
  timeoutMs?: number;
  dial?: ProxyDialer;
  inspectExit?: boolean;
  inspectExitFn?: ProxyExitInspector;
}): Promise<ProxyProbeResult & { configured: boolean }> {
  const connectTarget = connectTargetOf(provider.base_url);
  const targetText = connectTarget ? formatAuthority(connectTarget.host, connectTarget.port) : provider.base_url;
  if (provider.sealed_proxy === '') {
    return {
      configured: false,
      ok: false,
      stage: 'config',
      status_code: null,
      latency_ms: 0,
      target: targetText,
      error: '这条上游未配置代理',
      exit: null,
    };
  }
  let raw: string;
  try {
    raw = await unsealProviderKey({
      env,
      address,
      providerId: provider.proxy_id ?? provider.id,
      sealed: provider.sealed_proxy,
    });
  } catch (error) {
    return {
      configured: true,
      ok: false,
      stage: 'config',
      status_code: null,
      latency_ms: 0,
      target: targetText,
      error: `这条上游的代理密文解不开：${errorMessageOf(error)}`,
      exit: null,
    };
  }
  const proxy = parseProxyUrl(raw);
  if (proxy === null) {
    return {
      configured: true,
      ok: false,
      stage: 'config',
      status_code: null,
      latency_ms: 0,
      target: targetText,
      error: '这条上游的代理地址格式无效',
      exit: null,
    };
  }
  if (connectTarget === null) {
    return {
      configured: true,
      ok: false,
      stage: 'config',
      status_code: null,
      latency_ms: 0,
      target: targetText,
      error: `无法解析上游目标地址：${provider.base_url}`,
      exit: null,
    };
  }
  const probe = await probeProxyTarget({ proxy, target: connectTarget, timeoutMs, dial, inspectExit, inspectExitFn });
  return { configured: true, ...probe };
}

/**
 * 把一次上游请求发出去：这条上游配了代理就进隧道，没配就是普通 `fetch`。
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
  provider: { id: string; proxy_id?: string | null; sealed_proxy: string };
  url: string;
  init: { method?: string; headers: Record<string, string>; body?: UpstreamBody };
}): Promise<Response> {
  if (provider.sealed_proxy === '') {
    if (isChunkedBody(init.body)) {
      return fetch(url, toFetchInit(init.headers, init.body, init.method ?? 'POST'));
    }
    return fetch(url, init as RequestInit);
  }
  let raw: string;
  try {
    raw = await unsealProviderKey({
      env,
      address,
      providerId: provider.proxy_id ?? provider.id,
      sealed: provider.sealed_proxy,
    });
  } catch (error) {
    throw new ProxyTunnelError('config', `这条上游的代理密文解不开：${errorMessageOf(error)}`);
  }
  const proxy = parseProxyUrl(raw);
  if (proxy === null) throw new ProxyTunnelError('config', '这条上游的代理地址读不出来');
  return fetchViaProxy({ proxy, url, init: { method: init.method ?? 'GET', headers: init.headers, body: init.body } });
}
