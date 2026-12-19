/**
 * Microsoft Edge 在线神经语音（Read Aloud / Edge TTS）协议实现。
 *
 * 与标准 HTTP 音频上游不同，Edge TTS 由两段公开接口组成、无需 API Key：
 *   1. 音色清单：`GET https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/voices/list`
 *      返回约 300+ 个微软神经语音（含中文晓晓、云希、云扬等）；
 *   2. 语音合成：`wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1`
 *      握手必须携带 5 分钟时间窗的 `Sec-MS-GEC` v2 令牌，随后发送 `Path:speech.config` 与 `Path:ssml`，
 *      收集 `Path:audio` 二进制 MP3 帧直至收到 `Path:turn.end`。
 *
 * 费用严格为 0 美元（按字符单价 0 纳美元），调用只产生 Norm 正常转发 Gas。
 */
import type { AudioVoice } from './audio';
import {
  EDGE_TTS_CHROMIUM_FULL,
  EDGE_TTS_CHROMIUM_MAJOR,
  EDGE_TTS_SEC_MS_GEC_VERSION,
  EDGE_TTS_TRUSTED_CLIENT_TOKEN,
  generateEdgeMuid,
  generateEdgeSecMsGec,
} from './edge-tts-drm';
import { uuidv4 } from './ids';

export {
  EDGE_TTS_CHROMIUM_FULL,
  EDGE_TTS_CHROMIUM_MAJOR,
  EDGE_TTS_SEC_MS_GEC_VERSION,
  EDGE_TTS_TRUSTED_CLIENT_TOKEN,
  generateEdgeMuid,
  generateEdgeSecMsGec,
};

export const EDGE_TTS_BASE_URL = 'https://speech.platform.bing.com';
export const EDGE_TTS_MODEL = 'edge-tts';
export const EDGE_TTS_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
export const EDGE_TTS_CONTENT_TYPE = 'audio/mpeg';
export const EDGE_TTS_DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';

const EDGE_ORIGIN = 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold';
const EDGE_USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
  `Chrome/${EDGE_TTS_CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${EDGE_TTS_CHROMIUM_MAJOR}.0.0.0`;
const EDGE_WS_TIMEOUT_MS = 30_000;
const EDGE_MAX_CHUNK_CHARS = 2000;
const decoder = new TextDecoder();

/** 音色清单路径（同时用于模型探活）。 */
export function edgeVoicesPath(unixSeconds?: number): string {
  const gec = generateEdgeSecMsGec(unixSeconds);
  return (
    `/consumer/speech/synthesize/readaloud/voices/list` +
    `?trustedclienttoken=${EDGE_TTS_TRUSTED_CLIENT_TOKEN}` +
    `&Sec-MS-GEC=${gec}` +
    `&Sec-MS-GEC-Version=${EDGE_TTS_SEC_MS_GEC_VERSION}`
  );
}

/** WebSocket 合成路径。 */
export function edgeSynthesizePath(
  unixSeconds?: number,
  connectionId: string = uuidv4().replace(/-/g, ''),
): string {
  const gec = generateEdgeSecMsGec(unixSeconds);
  return (
    `/consumer/speech/synthesize/readaloud/edge/v1` +
    `?TrustedClientToken=${EDGE_TTS_TRUSTED_CLIENT_TOKEN}` +
    `&Sec-MS-GEC=${gec}` +
    `&Sec-MS-GEC-Version=${EDGE_TTS_SEC_MS_GEC_VERSION}` +
    `&ConnectionId=${connectionId}`
  );
}

/** 音色清单 HTTP 请求头。 */
export function edgeHttpHeaders(muid: string = generateEdgeMuid()): Record<string, string> {
  return {
    'User-Agent': EDGE_USER_AGENT,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Cookie: `muid=${muid};`,
  };
}

/** WebSocket 握手请求头（不含 Upgrade/Connection，由传输层统一附带）。 */
export function edgeWebSocketHeaders(muid: string = generateEdgeMuid()): Record<string, string> {
  return {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Origin: EDGE_ORIGIN,
    'User-Agent': EDGE_USER_AGENT,
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Cookie: `muid=${muid};`,
  };
}

/** 剥离可能存在的 `microsoft/` 命名空间前缀后判断是否命中 `edge-tts`。 */
export function edgeTtsModelOf(model: string): boolean {
  const name = model.trim().toLowerCase();
  const bare = name.slice(name.lastIndexOf('/') + 1);
  return name === EDGE_TTS_MODEL || bare === EDGE_TTS_MODEL;
}

const PRIORITY_LOCALES = ['zh-CN', 'zh-TW', 'zh-HK', 'en-US', 'en-GB'] as const;

function localeRank(locale: string): number {
  const idx = (PRIORITY_LOCALES as readonly string[]).indexOf(locale);
  return idx === -1 ? PRIORITY_LOCALES.length : idx;
}

/**
 * 解析微软 `voices/list` 原始 JSON 为 Norm 统一音色清单。
 *
 * 中文（zh-CN / zh-TW / zh-HK）与常用英文（en-US / en-GB）排在前面，其余按 ShortName 升序，
 * 便于语音台与合成页快速定位常用神经音色。
 */
export function decodeEdgeVoices(json: unknown): AudioVoice[] {
  if (!Array.isArray(json)) return [];
  type Row = { voice: AudioVoice; rank: number };
  const rows: Row[] = [];
  for (const item of json) {
    if (item === null || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const id = typeof raw.ShortName === 'string' ? raw.ShortName.trim() : '';
    if (id === '') continue;
    const locale = typeof raw.Locale === 'string' ? raw.Locale.trim() : '';
    const gender = typeof raw.Gender === 'string' ? raw.Gender.trim() : '';
    const friendly = typeof raw.FriendlyName === 'string' ? raw.FriendlyName.trim() : '';
    const cleaned = friendly
      .replace(/^Microsoft\s+/i, '')
      .replace(/\s+Online\s*\(Natural\)\s*/i, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const noteParts = [locale, gender].filter((part) => part !== '');
    rows.push({
      rank: localeRank(locale),
      voice: {
        id,
        name: cleaned === '' ? id : cleaned,
        note: noteParts.length === 0 ? null : noteParts.join(' · '),
      },
    });
  }
  rows.sort((a, b) => a.rank - b.rank || a.voice.id.localeCompare(b.voice.id));
  return rows.map((row) => row.voice);
}

/** 清理不合法的 XML 1.0 控制字符。 */
function stripXmlControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 0x00 && code <= 0x08) || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f)) {
      out += ' ';
    } else {
      out += text[i];
    }
  }
  return out;
}

/** XML 文本转义，防止用户文本中的 `<`、`&` 等符号破坏 SSML。 */
export function escapeXml(text: string): string {
  return stripXmlControlChars(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * 将长文本平滑切分为若干段，每段不超过 `maxChars` 个字符（优先在句末标点或换行处断开）。
 */
export function splitEdgeSpeechText(input: string, maxChars: number = EDGE_MAX_CHUNK_CHARS): string[] {
  const cleaned = stripXmlControlChars(input).trim();
  if (cleaned === '') return [];
  const chars = [...cleaned];
  if (chars.length <= maxChars) return [cleaned];

  const chunks: string[] = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(start + maxChars, chars.length);
    if (end < chars.length) {
      let cut = -1;
      for (let i = end - 1; i > start + Math.floor(maxChars * 0.5); i -= 1) {
        if ('。！？!?\n；;'.includes(chars[i])) {
          cut = i + 1;
          break;
        }
      }
      if (cut === -1) {
        for (let i = end - 1; i > start + Math.floor(maxChars * 0.5); i -= 1) {
          if ('，,、 \t'.includes(chars[i])) {
            cut = i + 1;
            break;
          }
        }
      }
      if (cut !== -1) end = cut;
    }
    const piece = chars.slice(start, end).join('').trim();
    if (piece !== '') chunks.push(piece);
    start = end;
  }
  return chunks;
}

/** 将 OpenAI `speed`（默认 1.0，范围 0.25–4.0）映射为 Edge SSML 的 `rate` 百分比字符串。 */
export function formatEdgeRate(speed?: number): string {
  if (speed === undefined || !Number.isFinite(speed) || speed <= 0) return '+0%';
  const pct = Math.max(-50, Math.min(100, Math.round((speed - 1) * 100)));
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

/** 从音色名（如 `zh-CN-XiaoxiaoNeural`）推导 SSML 的 `xml:lang`，默认 `en-US`。 */
export function langFromEdgeVoice(voice: string): string {
  const parts = voice.trim().split('-');
  if (parts.length >= 2 && /^[a-z]{2,3}$/i.test(parts[0]) && /^[a-z0-9]{2,4}$/i.test(parts[1])) {
    return `${parts[0]}-${parts[1]}`;
  }
  return 'en-US';
}

export function buildEdgeSpeechConfigMessage(timestamp: string): string {
  const body = JSON.stringify({
    context: {
      synthesis: {
        audio: {
          metadataoptions: {
            sentenceBoundaryEnabled: 'false',
            wordBoundaryEnabled: 'false',
          },
          outputFormat: EDGE_TTS_OUTPUT_FORMAT,
        },
      },
    },
  });
  return `X-Timestamp:${timestamp}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n${body}`;
}

export function buildEdgeSsmlMessage({
  requestId,
  timestamp,
  voice,
  text,
  speed,
}: {
  requestId: string;
  timestamp: string;
  voice: string;
  text: string;
  speed?: number;
}): string {
  const safeVoice = escapeXml(voice.trim() || EDGE_TTS_DEFAULT_VOICE);
  const lang = escapeXml(langFromEdgeVoice(voice));
  const rate = formatEdgeRate(speed);
  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}">` +
    `<voice name="${safeVoice}">` +
    `<prosody pitch="+0Hz" rate="${rate}" volume="+0%">${escapeXml(text)}</prosody>` +
    `</voice></speak>`;
  return `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestamp}Z\r\nPath:ssml\r\n\r\n${ssml}`;
}

/**
 * 解析 Edge TTS 二进制 WebSocket 帧：前 2 字节大端无符号整数为文本头长度，
 * 头部含 `Path:audio` 时返回随后的 MP3 音频负载，否则返回 `null`。
 */
export function parseEdgeBinaryFrame(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < 2) return null;
  const headerLen = (bytes[0] << 8) | bytes[1];
  if (bytes.byteLength <= 2 + headerLen) return null;
  const header = decoder.decode(bytes.subarray(2, 2 + headerLen));
  if (!header.includes('Path:audio')) return null;
  return bytes.subarray(2 + headerLen);
}

/** 屏蔽直连 Workers WebSocket 与代理隧道 RFC 6455 客户端差异的最小客户端会话接口。 */
export type EdgeWsSession = {
  sendText: (text: string) => void | Promise<void>;
  onMessage: (handler: (data: string | Uint8Array) => void) => void;
  onClose: (handler: () => void) => void;
  onError: (handler: (error: Error) => void) => void;
  close: () => void;
};

export type EdgeWsOpenResult =
  | { ok: true; session: EdgeWsSession }
  | { ok: false; status: number; body: string; headers?: Headers; contentType?: string };

export type EdgeWsOpener = (url: string, headers: Record<string, string>) => Promise<EdgeWsOpenResult>;

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function synthesizeOneChunk({
  baseUrl,
  voice,
  text,
  speed,
  openSocket,
  clockSkewSeconds,
}: {
  baseUrl: string;
  voice: string;
  text: string;
  speed?: number;
  openSocket: EdgeWsOpener;
  clockSkewSeconds: number;
}): Promise<
  | { ok: true; audio: Uint8Array; clockSkewSeconds: number }
  | { ok: false; status: number; body: string; headers?: Headers; contentType?: string }
> {
  const base = baseUrl.replace(/\/+$/, '');
  let skew = clockSkewSeconds;
  let opened: EdgeWsOpenResult | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const url = `${base}${edgeSynthesizePath(Date.now() / 1000 + skew)}`;
    const result = await openSocket(url, edgeWebSocketHeaders());
    if (result.ok) {
      opened = result;
      break;
    }
    // 微软返回 403 且附带 Date 响应头时，按服务端时钟校正偏移后重试一次。
    if (attempt === 0 && result.status === 403) {
      const serverDate = result.headers?.get('Date');
      const parsedMs = serverDate ? Date.parse(serverDate) : Number.NaN;
      if (!Number.isNaN(parsedMs)) {
        skew = parsedMs / 1000 - Date.now() / 1000;
        continue;
      }
    }
    return result;
  }

  if (opened === null || !opened.ok) {
    return { ok: false, status: 502, body: 'Edge TTS WebSocket 握手失败' };
  }

  const session = opened.session;
  const audioChunks: Uint8Array[] = [];

  const audio = await new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        session.close();
      } catch {
        // 忽略重复关闭异常
      }
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new Error('Edge TTS 合成超时（30 秒内未收到 turn.end）')));
    }, EDGE_WS_TIMEOUT_MS);

    session.onMessage((data) => {
      if (typeof data === 'string') {
        if (data.includes('Path:turn.end')) {
          finish(() => resolve(concatBytes(audioChunks)));
        }
        return;
      }
      const frame = parseEdgeBinaryFrame(data);
      if (frame !== null && frame.byteLength > 0) audioChunks.push(frame);
    });

    session.onError((error) => {
      finish(() => reject(error));
    });

    session.onClose(() => {
      if (audioChunks.length > 0) {
        finish(() => resolve(concatBytes(audioChunks)));
      } else {
        finish(() => reject(new Error('Edge TTS 连接在返回音频前关闭')));
      }
    });

    const timestamp = new Date().toUTCString();
    const requestId = uuidv4().replace(/-/g, '');
    Promise.resolve()
      .then(() => session.sendText(buildEdgeSpeechConfigMessage(timestamp)))
      .then(() =>
        session.sendText(
          buildEdgeSsmlMessage({
            requestId,
            timestamp,
            voice,
            text,
            speed,
          }),
        ),
      )
      .catch((error) => {
        finish(() => reject(error instanceof Error ? error : new Error(String(error))));
      });
  });

  if (audio.byteLength === 0) {
    return { ok: false, status: 502, body: 'Edge TTS 返回了空音频流' };
  }
  return { ok: true, audio, clockSkewSeconds: skew };
}

/**
 * 执行一次完整的 Edge TTS 语音合成（自动长文本分段 + 时钟校正重试 + MP3 拼接）。
 */
export async function synthesizeEdgeSpeech({
  baseUrl,
  voice,
  input,
  speed,
  openSocket,
}: {
  baseUrl: string;
  voice: string;
  input: string;
  speed?: number;
  openSocket: EdgeWsOpener;
}): Promise<
  | { ok: true; audio: Uint8Array; contentType: string; characters: number }
  | { ok: false; status: number; body: string; headers?: Headers; contentType?: string }
> {
  const chunks = splitEdgeSpeechText(input);
  if (chunks.length === 0) {
    return { ok: false, status: 400, body: '合成文本经过过滤后为空' };
  }
  const buffers: Uint8Array[] = [];
  let skew = 0;
  for (const piece of chunks) {
    const res = await synthesizeOneChunk({
      baseUrl,
      voice,
      text: piece,
      speed,
      openSocket,
      clockSkewSeconds: skew,
    });
    if (!res.ok) return res;
    skew = res.clockSkewSeconds;
    buffers.push(res.audio);
  }
  return {
    ok: true,
    audio: concatBytes(buffers),
    contentType: EDGE_TTS_CONTENT_TYPE,
    characters: [...input].length,
  };
}
