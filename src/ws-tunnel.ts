/**
 * 上游 WebSocket 连接器（直连 + HTTP/HTTPS CONNECT 代理隧道双通道）。
 *
 * - 未配 `proxy_url` 时走 Cloudflare Workers 原生 `fetch(httpsUrl, { headers: { Upgrade: 'websocket', ... } })`；
 * - 配置了 `proxy_url` 时复用 `src/tunnel.ts` 的代理隧道工厂（外层原生 TLS + 内层背压 `subtls`）
 *   并在裸流上执行精简 RFC 6455 客户端握手与帧收发。
 *
 * 两条路径向上层暴露同一套最小会话接口 `EdgeWsSession`，令 Edge TTS 等 WebSocket 协议在边缘节点
 * 被限流或封 IP 时可无缝通过 `proxy_url` 切换出口。
 */
import type { EdgeWsOpenResult, EdgeWsSession } from './edge-tts';
import type { Env } from './env';
import { connectTargetOf, parseProxyUrl, type ProxyTarget } from './proxy';
import { unsealProviderKey } from './seal';
import {
  ProxyTunnelError,
  createBackpressuredSubtls,
  openProxyConnectTunnel,
  prependSocketReadable,
  translateProxyError,
} from './tunnel';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function randomBase64Key(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

/** 构造 RFC 6455 客户端掩码帧（opcode: 1=text, 2=binary, 8=close, 10=pong）。 */
export function encodeWsClientFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const mask = new Uint8Array(4);
  crypto.getRandomValues(mask);
  const len = payload.byteLength;
  let headerLen = 6;
  if (len >= 65536) headerLen = 14;
  else if (len >= 126) headerLen = 8;

  const frame = new Uint8Array(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
    frame.set(mask, 2);
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame[2] = (len >>> 8) & 0xff;
    frame[3] = len & 0xff;
    frame.set(mask, 4);
  } else {
    frame[1] = 0x80 | 127;
    const dv = new DataView(frame.buffer);
    dv.setBigUint64(2, BigInt(len), false);
    frame.set(mask, 10);
  }
  for (let i = 0; i < len; i += 1) {
    frame[headerLen + i] = payload[i] ^ mask[i & 3];
  }
  return frame;
}

function concatUint8(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

function findHeaderEnd(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.byteLength; i += 1) {
    if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

function parseHttpHead(raw: string): { status: number; headers: Headers } {
  const lines = raw.split('\r\n');
  const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(lines[0] ?? '');
  const status = statusMatch ? Number(statusMatch[1]) : 502;
  const headers = new Headers();
  for (let i = 1; i < lines.length; i += 1) {
    const colon = lines[i].indexOf(':');
    if (colon <= 0) continue;
    headers.append(lines[i].slice(0, colon).trim(), lines[i].slice(colon + 1).trim());
  }
  return { status, headers };
}

function isBlobLike(value: unknown): value is { arrayBuffer: () => Promise<ArrayBuffer> } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'arrayBuffer' in value &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function'
  );
}

/**
 * 包装 Cloudflare Workers 出站 `response.webSocket` 为 `EdgeWsSession`。
 *
 * Workers 运行时通过 `Blob` 投递二进制帧（需异步 `arrayBuffer()`），而文本结束帧（如 `Path:turn.end`）
 * 与 `close` 事件同步到达；若不串行排队，结束帧会抢跑在未解码完的音频 `Blob` 之前导致空音频流或帧乱序。
 * 因此所有入站消息与关闭事件均经同一条 Promise 链按接收顺序严格串行投递。
 */
export function wrapCloudflareWebSocket(ws: WebSocket): EdgeWsSession {
  let messageHandler: ((data: string | Uint8Array) => void) | null = null;
  let closeHandler: (() => void) | null = null;
  let errorHandler: ((error: Error) => void) | null = null;
  let chain: Promise<void> = Promise.resolve();

  const enqueue = (task: () => void | Promise<void>) => {
    chain = chain.then(task).catch((error) => {
      errorHandler?.(error instanceof Error ? error : new Error(String(error)));
    });
  };

  ws.addEventListener('message', (event) => {
    const raw = (event as MessageEvent).data;
    if (typeof raw === 'string') {
      enqueue(() => {
        messageHandler?.(raw);
      });
      return;
    }
    if (raw instanceof ArrayBuffer) {
      const bytes = new Uint8Array(raw);
      enqueue(() => {
        messageHandler?.(bytes);
      });
      return;
    }
    if (ArrayBuffer.isView(raw)) {
      const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      enqueue(() => {
        messageHandler?.(bytes);
      });
      return;
    }
    if (isBlobLike(raw)) {
      enqueue(async () => {
        const buf = await raw.arrayBuffer();
        messageHandler?.(new Uint8Array(buf));
      });
    }
  });

  ws.addEventListener('close', () => {
    enqueue(() => {
      closeHandler?.();
    });
  });

  ws.addEventListener('error', (event) => {
    const msg =
      typeof event === 'object' && event !== null && 'message' in event && typeof event.message === 'string'
        ? event.message
        : 'WebSocket 传输异常';
    errorHandler?.(new Error(msg));
  });

  // 先挂好全部事件监听器，再 accept() 启动 Cloudflare Workers WebSocket 派发。
  if (typeof (ws as WebSocket & { accept?: () => void }).accept === 'function') {
    (ws as WebSocket & { accept: () => void }).accept();
  }

  return {
    sendText: (text) => ws.send(text),
    onMessage: (handler) => {
      messageHandler = handler;
    },
    onClose: (handler) => {
      closeHandler = handler;
    },
    onError: (handler) => {
      errorHandler = handler;
    },
    close: () => {
      try {
        ws.close(1000, 'done');
      } catch {
        // 忽略已关闭连接
      }
    },
  };
}

/** 经 HTTP/HTTPS CONNECT 代理隧道建立 RFC 6455 WebSocket 客户端会话。 */
async function openWebSocketViaProxy({
  proxy,
  url,
  headers,
}: {
  proxy: ProxyTarget;
  url: string;
  headers: Record<string, string>;
}): Promise<EdgeWsOpenResult> {
  const target = new URL(url);
  const connectTarget = connectTargetOf(target);
  if (connectTarget === null) throw new Error(`隧道目标读不出来：${url}`);

  const tunnel = await openProxyConnectTunnel({ proxy, target: connectTarget });
  const rawTunnelSocket = prependSocketReadable(tunnel.socket, tunnel.leftover);
  const socket: Socket =
    target.protocol === 'https:' || target.protocol === 'wss:'
      ? createBackpressuredSubtls()(rawTunnelSocket, connectTarget.host)
      : rawTunnelSocket;

  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const closeSocket = () => {
    try {
      writer.releaseLock();
    } catch {
      // ignore
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
    socket.close().catch(() => {});
  };

  try {
    const reqLines = [
      `GET ${target.pathname}${target.search} HTTP/1.1`,
      `Host: ${target.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBase64Key()}`,
      'Sec-WebSocket-Version: 13',
    ];
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'upgrade' || lower === 'connection' || lower === 'sec-websocket-key' || lower === 'sec-websocket-version') {
        continue;
      }
      reqLines.push(`${k}: ${v}`);
    }
    await writer.write(encoder.encode(`${reqLines.join('\r\n')}\r\n\r\n`));

    let buf: Uint8Array = new Uint8Array(0);
    let headEnd = -1;
    while (headEnd === -1) {
      const { value, done } = await reader.read();
      if (done) {
        closeSocket();
        return { ok: false, status: 502, body: '代理 WebSocket 握手前连接已关闭' };
      }
      buf = concatUint8(buf, value);
      headEnd = findHeaderEnd(buf);
      if (buf.byteLength > 32 * 1024 && headEnd === -1) {
        closeSocket();
        return { ok: false, status: 502, body: '上游 WebSocket 握手响应头过大' };
      }
    }

    const headText = decoder.decode(buf.subarray(0, headEnd));
    const parsed = parseHttpHead(headText);
    buf = buf.subarray(headEnd + 4);

    if (parsed.status !== 101) {
      const snippet = decoder.decode(buf).slice(0, 500);
      closeSocket();
      return {
        ok: false,
        status: parsed.status,
        body: snippet || `HTTP ${parsed.status}`,
        headers: parsed.headers,
        contentType: parsed.headers.get('Content-Type') ?? 'text/plain',
      };
    }

    let messageHandler: ((data: string | Uint8Array) => void) | null = null;
    let closeHandler: (() => void) | null = null;
    let errorHandler: ((error: Error) => void) | null = null;
    let closed = false;
    let writeQueue: Promise<void> = Promise.resolve();

    const enqueueWrite = (frame: Uint8Array): Promise<void> => {
      writeQueue = writeQueue.then(async () => {
        if (!closed) await writer.write(frame);
      });
      return writeQueue;
    };

    const closeAll = () => {
      if (closed) return;
      closed = true;
      closeSocket();
    };

    let fragOpcode = 0;
    let fragParts: Uint8Array[] = [];

    const drainFrames = () => {
      while (buf.byteLength >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buf.byteLength < 4) return;
          payloadLen = (buf[2] << 8) | buf[3];
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.byteLength < 10) return;
          const dv = new DataView(buf.buffer, buf.byteOffset + 2, 8);
          payloadLen = Number(dv.getBigUint64(0, false));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.byteLength < offset + maskLen + payloadLen) return;
        let payload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const maskBytes = buf.subarray(offset, offset + 4);
          const unmasked = new Uint8Array(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) unmasked[i] = payload[i] ^ maskBytes[i & 3];
          payload = unmasked;
        }
        buf = buf.subarray(offset + maskLen + payloadLen);

        if (opcode === 8) {
          closeAll();
          closeHandler?.();
          return;
        }
        if (opcode === 9) {
          enqueueWrite(encodeWsClientFrame(10, payload)).catch(() => {});
          continue;
        }
        if (opcode === 10) continue;

        let effectiveOpcode = opcode;
        if (opcode === 0) {
          fragParts.push(payload);
          if (!fin) continue;
          effectiveOpcode = fragOpcode;
          let total = 0;
          for (const part of fragParts) total += part.byteLength;
          const joined = new Uint8Array(total);
          let at = 0;
          for (const part of fragParts) {
            joined.set(part, at);
            at += part.byteLength;
          }
          payload = joined;
          fragParts = [];
          fragOpcode = 0;
        } else if (!fin) {
          fragOpcode = opcode;
          fragParts = [payload];
          continue;
        }

        if (effectiveOpcode === 1) {
          messageHandler?.(decoder.decode(payload));
        } else if (effectiveOpcode === 2) {
          messageHandler?.(payload);
        }
      }
    };

    const startPump = () => {
      void (async () => {
        try {
          drainFrames();
          while (!closed) {
            const { value, done } = await reader.read();
            if (done) break;
            buf = concatUint8(buf, value);
            drainFrames();
          }
        } catch (error) {
          if (!closed) {
            errorHandler?.(error instanceof Error ? error : new Error(String(error)));
          }
        } finally {
          const wasOpen = !closed;
          closeAll();
          if (wasOpen) closeHandler?.();
        }
      })();
    };

    // 延迟一个微任务启动读循环，确保调用方已挂载 onMessage / onClose 回调。
    queueMicrotask(startPump);

    const session: EdgeWsSession = {
      sendText: (text) => enqueueWrite(encodeWsClientFrame(1, encoder.encode(text))),
      onMessage: (handler) => {
        messageHandler = handler;
      },
      onClose: (handler) => {
        closeHandler = handler;
      },
      onError: (handler) => {
        errorHandler = handler;
      },
      close: () => {
        if (!closed) {
          enqueueWrite(encodeWsClientFrame(8, new Uint8Array(0))).catch(() => {});
          closeAll();
        }
      },
    };
    return { ok: true, session };
  } catch (error) {
    closeSocket();
    throw translateProxyError(error);
  }
}

/**
 * 打开到上游的 WebSocket 会话：未配代理走 Cloudflare Workers 原生 `fetch` Upgrade，
 * 配了代理则经 `proxy_url` 的 CONNECT + TLS 隧道执行 RFC 6455 握手。
 */
export async function openUpstreamWebSocket({
  env,
  address,
  provider,
  url,
  headers,
}: {
  env: Env;
  address: string;
  provider: { id: string; proxy_id?: string | null; sealed_proxy: string };
  url: string;
  headers: Record<string, string>;
}): Promise<EdgeWsOpenResult> {
  if (provider.sealed_proxy === '') {
    const upgradeUrl = url.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://');
    const response = await fetch(upgradeUrl, {
      method: 'GET',
      headers: {
        Upgrade: 'websocket',
        ...headers,
      },
    });
    const ws = (response as Response & { webSocket?: WebSocket | null }).webSocket ?? null;
    if (response.status !== 101 || ws === null) {
      return {
        ok: false,
        status: response.status,
        body: (await response.text()).slice(0, 500),
        headers: response.headers,
        contentType: response.headers.get('Content-Type') ?? 'text/plain',
      };
    }
    return { ok: true, session: wrapCloudflareWebSocket(ws) };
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
    throw new ProxyTunnelError('config', `这条上游的代理密文解不开：${(error as Error).message}`);
  }
  const proxy = parseProxyUrl(raw);
  if (proxy === null) throw new ProxyTunnelError('config', '这条上游的代理地址读不出来');
  return openWebSocketViaProxy({ proxy, url, headers });
}
