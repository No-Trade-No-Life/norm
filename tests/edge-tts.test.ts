import { afterEach, describe, expect, it, vi } from 'vitest';

import { audioCodecFor, readSpeechAsk } from '../src/audio';
import {
  EDGE_TTS_BASE_URL,
  EDGE_TTS_CONTENT_TYPE,
  EDGE_TTS_MODEL,
  EDGE_TTS_SEC_MS_GEC_VERSION,
  buildEdgeSpeechConfigMessage,
  buildEdgeSsmlMessage,
  decodeEdgeVoices,
  edgeSynthesizePath,
  edgeTtsModelOf,
  edgeVoicesPath,
  escapeXml,
  formatEdgeRate,
  generateEdgeSecMsGec,
  langFromEdgeVoice,
  parseEdgeBinaryFrame,
  splitEdgeSpeechText,
  synthesizeEdgeSpeech,
  type EdgeWsOpenResult,
} from '../src/edge-tts';
import { declaredModelsFor, matchesModelKind, probeProviderModels } from '../src/models';
import { audioRateFor, quoteAudio } from '../src/pricing';
import { vendorOf } from '../src/vendors';
import { encodeWsClientFrame, wrapCloudflareWebSocket } from '../src/ws-tunnel';
import type { Env } from '../src/env';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Edge TTS DRM（Sec-MS-GEC v2）与协议原语', () => {
  it('generateEdgeSecMsGec 精确匹配 v2 向量并按 300s 窗口对齐', () => {
    const token = generateEdgeSecMsGec(1_791_888_000);
    expect(token).toMatch(/^[0-9A-F]{16}-[0-9A-F]{64}$/);
    // 同一 5 分钟时间窗内（1791888000..1791888299）必须产出相同令牌，跨窗后变化。
    expect(generateEdgeSecMsGec(1_791_888_299)).toBe(token);
    expect(generateEdgeSecMsGec(1_791_888_300)).not.toBe(token);
    expect(edgeVoicesPath(1_791_888_000)).toContain(`Sec-MS-GEC=${token}`);
    expect(edgeVoicesPath(1_791_888_000)).toContain(`Sec-MS-GEC-Version=${EDGE_TTS_SEC_MS_GEC_VERSION}`);
    expect(edgeSynthesizePath(1_791_888_000, 'conn123')).toContain('ConnectionId=conn123');
  });

  it('decodeEdgeVoices 优先排序中文与常用英文音色，并清洗展示名', () => {
    const voices = decodeEdgeVoices([
      {
        ShortName: 'fr-FR-DeniseNeural',
        FriendlyName: 'Microsoft Denise Online (Natural) - French (France)',
        Locale: 'fr-FR',
        Gender: 'Female',
      },
      {
        ShortName: 'en-US-JennyNeural',
        FriendlyName: 'Microsoft Jenny Online (Natural) - English (United States)',
        Locale: 'en-US',
        Gender: 'Female',
      },
      {
        ShortName: 'zh-CN-XiaoxiaoNeural',
        FriendlyName: 'Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)',
        Locale: 'zh-CN',
        Gender: 'Female',
      },
      { ShortName: '' },
      null,
    ]);
    expect(voices).toEqual([
      { id: 'zh-CN-XiaoxiaoNeural', name: 'Xiaoxiao - Chinese (Mainland)', note: 'zh-CN · Female' },
      { id: 'en-US-JennyNeural', name: 'Jenny - English (United States)', note: 'en-US · Female' },
      { id: 'fr-FR-DeniseNeural', name: 'Denise - French (France)', note: 'fr-FR · Female' },
    ]);
  });

  it('SSML 转义、语速映射、语言推导与长文本分段', () => {
    expect(escapeXml('a < b & c > "d" \'e\'\u0007')).toBe('a &lt; b &amp; c &gt; &quot;d&quot; &apos;e&apos; ');
    expect(formatEdgeRate(undefined)).toBe('+0%');
    expect(formatEdgeRate(1.0)).toBe('+0%');
    expect(formatEdgeRate(1.25)).toBe('+25%');
    expect(formatEdgeRate(0.75)).toBe('-25%');
    expect(formatEdgeRate(5.0)).toBe('+100%');
    expect(formatEdgeRate(0.1)).toBe('-50%');
    expect(langFromEdgeVoice('zh-CN-XiaoxiaoNeural')).toBe('zh-CN');
    expect(langFromEdgeVoice('unknown')).toBe('en-US');

    const chunks = splitEdgeSpeechText('第一句话。第二句话！第三句话？第四句话。', 12);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe('第一句话。第二句话！第三句话？第四句话。');

    const cfg = buildEdgeSpeechConfigMessage('Sat, 19 Dec 2026 22:00:00 GMT');
    expect(cfg).toContain('Path:speech.config');
    expect(cfg).toContain('audio-24khz-48kbitrate-mono-mp3');

    const ssml = buildEdgeSsmlMessage({
      requestId: 'req1',
      timestamp: 'Sat, 19 Dec 2026 22:00:00 GMT',
      voice: 'zh-CN-XiaoxiaoNeural',
      text: '你好 & 世界',
      speed: 1.2,
    });
    expect(ssml).toContain('Path:ssml');
    expect(ssml).toContain('xml:lang="zh-CN"');
    expect(ssml).toContain('rate="+20%"');
    expect(ssml).toContain('你好 &amp; 世界');
  });

  it('parseEdgeBinaryFrame 只提取 Path:audio 二进制负载，encodeWsClientFrame 生成合法掩码帧', () => {
    const header = new TextEncoder().encode('X-RequestId:abc\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n');
    const audio = new Uint8Array([0xff, 0xf3, 0x64, 0xc4]);
    const frame = new Uint8Array(2 + header.byteLength + audio.byteLength);
    frame[0] = (header.byteLength >>> 8) & 0xff;
    frame[1] = header.byteLength & 0xff;
    frame.set(header, 2);
    frame.set(audio, 2 + header.byteLength);
    expect(parseEdgeBinaryFrame(frame)).toEqual(audio);

    const otherHeader = new TextEncoder().encode('Path:turn.start\r\n');
    const otherFrame = new Uint8Array(2 + otherHeader.byteLength + 2);
    otherFrame[0] = 0;
    otherFrame[1] = otherHeader.byteLength;
    otherFrame.set(otherHeader, 2);
    expect(parseEdgeBinaryFrame(otherFrame)).toBeNull();

    const wsFrame = encodeWsClientFrame(1, new TextEncoder().encode('hello'));
    expect(wsFrame[0]).toBe(0x81);
    expect(wsFrame[1]).toBe(0x80 | 5);
    expect(wsFrame.byteLength).toBe(6 + 5);
  });

  it('readSpeechAsk 保留可选 speed，模型匹配/定价/厂商/分类均准确对齐', () => {
    const parsed = readSpeechAsk({
      rawBody: JSON.stringify({ model: 'edge-tts', input: '你好', voice: 'zh-CN-XiaoxiaoNeural', speed: 1.15 }),
      contentType: 'application/json',
    });
    expect(parsed.ask).toEqual({
      kind: 'speech',
      model: 'edge-tts',
      input: '你好',
      voice: 'zh-CN-XiaoxiaoNeural',
      speed: 1.15,
    });
    expect(edgeTtsModelOf('edge-tts')).toBe(true);
    expect(edgeTtsModelOf('microsoft/edge-tts')).toBe(true);
    expect(edgeTtsModelOf('tts-1')).toBe(false);
    expect(vendorOf('edge-tts')).toBe('microsoft');
    expect(audioRateFor('edge-tts')).toEqual({ match: 'edge-tts', unit: 'character', nanos: 0 });
    expect(quoteAudio('edge-tts', { milliseconds: 0, characters: 1000, input: 0, output: 0 })).toEqual({
      match: 'edge-tts',
      unit: 'character',
      nanos: 0,
    });
    const declared = declaredModelsFor('edge-tts');
    expect(declared).toEqual([
      { id: EDGE_TTS_MODEL, owned_by: 'microsoft', modalities: { input: ['text'], output: ['audio'] } },
    ]);
    expect(matchesModelKind(declared[0], 'tts')).toBe(true);
    expect(matchesModelKind(declared[0], 'stt')).toBe(false);
    expect(audioCodecFor('edge-tts-native').serves(parsed.ask)).toBe(true);
  });

  it('synthesizeEdgeSpeech 完整拼装 MP3 帧并在 403 带 Date 头时自动校正时钟重试', async () => {
    const sent: string[] = [];
    let openCalls = 0;

    const makeAudioFrame = (payload: Uint8Array) => {
      const header = new TextEncoder().encode('Path:audio\r\n');
      const out = new Uint8Array(2 + header.byteLength + payload.byteLength);
      out[0] = (header.byteLength >>> 8) & 0xff;
      out[1] = header.byteLength & 0xff;
      out.set(header, 2);
      out.set(payload, 2 + header.byteLength);
      return out;
    };

    const openSocket = async (): Promise<EdgeWsOpenResult> => {
      openCalls += 1;
      if (openCalls === 1) {
        return {
          ok: false,
          status: 403,
          body: 'clock skew',
          headers: new Headers({ Date: new Date(Date.now() + 600_000).toUTCString() }),
        };
      }
      let onMsg: ((data: string | Uint8Array) => void) | null = null;
      return {
        ok: true,
        session: {
          sendText: (text) => {
            sent.push(text);
            if (text.includes('Path:ssml')) {
              queueMicrotask(() => {
                onMsg?.(makeAudioFrame(new Uint8Array([0xff, 0xf3])));
                onMsg?.(makeAudioFrame(new Uint8Array([0x64, 0xc4])));
                onMsg?.('X-RequestId:r\r\nPath:turn.end\r\n\r\n{}');
              });
            }
          },
          onMessage: (handler) => {
            onMsg = handler;
          },
          onClose: () => {},
          onError: () => {},
          close: () => {},
        },
      };
    };

    const result = await synthesizeEdgeSpeech({
      baseUrl: EDGE_TTS_BASE_URL,
      voice: 'zh-CN-XiaoxiaoNeural',
      input: '测试语音',
      speed: 1.1,
      openSocket,
    });
    expect(openCalls).toBe(2);
    expect(sent.some((m) => m.includes('Path:speech.config'))).toBe(true);
    expect(sent.some((m) => m.includes('rate="+10%"'))).toBe(true);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.contentType).toBe(EDGE_TTS_CONTENT_TYPE);
      expect(result.audio).toEqual(new Uint8Array([0xff, 0xf3, 0x64, 0xc4]));
      expect(result.characters).toBe(4);
    }
  });

  it('probeProviderModels 对 edge-tts 通过 voices/list 探活并返回声明模型', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify([{ ShortName: 'zh-CN-XiaoxiaoNeural', Locale: 'zh-CN', Gender: 'Female' }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const probe = await probeProviderModels({
      env: {} as Env,
      address: '0x0000000000000000000000000000000000000001',
      provider: {
        id: 'prv_edge',
        base_url: EDGE_TTS_BASE_URL,
        protocol: 'edge-tts',
        sealed_key: '',
        sealed_proxy: '',
      },
    });
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.items.map((item) => item.id)).toEqual(['edge-tts']);
    }
  });
});

import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import app from '../src/index';
import { sha256Hex, utf8 } from '../src/crypto';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const MASTER_KEY = Buffer.alloc(32, 17).toString('base64');

function makeDbAndEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  const exec = (sql: string, params: (string | number | null)[]) => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => {
      const results = db.prepare(sql).all(...params) as T[];
      return { results, meta: { rows_read: 1, rows_written: /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql) ? results.length : 0 } };
    },
    run: async () => {
      const info = db.prepare(sql).run(...params);
      const changes = Number(info.changes);
      return { meta: { changes, rows_written: changes } };
    },
  });
  const env = {
    DB: {
      prepare(sql: string) {
        return {
          ...exec(sql, []),
          bind(...params: (string | number | null)[]) {
            return exec(sql, params);
          },
        };
      },
      async batch(statements: Array<{ all?: () => Promise<unknown>; run?: () => Promise<unknown> }>) {
        db.exec('BEGIN IMMEDIATE');
        try {
          const out: unknown[] = [];
          for (const stmt of statements) {
            if (stmt.all) out.push(await stmt.all());
            else if (stmt.run) out.push(await stmt.run());
          }
          db.exec('COMMIT');
          return out;
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      },
    },
    AE: { writeDataPoint() {} },
    NORM_MASTER_KEY: MASTER_KEY,
    MIN_BALANCE_NANOS: '10000',
    AFFINITY_TTL_SECONDS: '604800',
  } as unknown as Env;
  return { db, env };
}

describe('Edge TTS 路由端到端（/v1/models?kind=tts、/v1/audio/voices、/v1/audio/speech）', () => {
  it('免密钥上游可列出 edge-tts 型号、查询微软音色并合成 MP3（模型费 0 纳美元）', async () => {
    const { db, env } = makeDbAndEnv();
    const addr = 'edge-tts-user';
    db.prepare('INSERT INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)').run(addr, 10_000_000);
    const rawToken = 'sk-norm-edge-tts-e2e';
    db.prepare(
      'INSERT INTO consumers (id, address, name, key_sha256, key_hint, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, 1700000000)',
    ).run('con_edge', addr, 'edge-key', sha256Hex(utf8(rawToken)), '...e2e');
    db.prepare(
      `INSERT INTO providers
         (id, address, label, base_url, sealed_key, kdf, key_hint, protocol, scope, enabled, created_at, models_fetched_at)
       VALUES (?, ?, 'Edge TTS', ?, '', 'aes-256-gcm+worker-secret', '—', 'edge-tts', 'private', 1, 1700000000, 1700000000)`,
    ).run('prv_edge', addr, EDGE_TTS_BASE_URL);
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, fetched_at, modalities) VALUES (?, ?, 1700000000, ?)',
    ).run('prv_edge', 'edge-tts', JSON.stringify({ input: ['text'], output: ['audio'] }));

    // 1. GET /v1/models?kind=tts
    const modelsRes = await app.fetch(
      new Request('https://norm.test/v1/models?kind=tts', { headers: { Authorization: `Bearer ${rawToken}` } }),
      env,
    );
    expect(modelsRes.status).toBe(200);
    const modelsBody = (await modelsRes.json()) as { data: Array<{ id: string }> };
    expect(modelsBody.data.map((m) => m.id)).toContain('edge-tts');

    // 2. GET /v1/audio/voices?model=edge-tts
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            ShortName: 'zh-CN-XiaoxiaoNeural',
            FriendlyName: 'Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)',
            Locale: 'zh-CN',
            Gender: 'Female',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const voicesRes = await app.fetch(
      new Request('https://norm.test/v1/audio/voices?model=edge-tts', {
        headers: { Authorization: `Bearer ${rawToken}` },
      }),
      env,
    );
    expect(voicesRes.status).toBe(200);
    const voicesBody = (await voicesRes.json()) as { protocol: string; data: Array<{ id: string }> };
    expect(voicesBody.protocol).toBe('edge-tts');
    expect(voicesBody.data[0].id).toBe('zh-CN-XiaoxiaoNeural');

    // 3. POST /v1/audio/speech (模拟 Cloudflare Workers 101 Upgrade + webSocket)
    const headerBytes = new TextEncoder().encode('Path:audio\r\n');
    const mp3Bytes = new Uint8Array([0xff, 0xf3, 0x64, 0xc4, 0x00, 0x11]);
    const binFrame = new Uint8Array(2 + headerBytes.byteLength + mp3Bytes.byteLength);
    binFrame[0] = (headerBytes.byteLength >>> 8) & 0xff;
    binFrame[1] = headerBytes.byteLength & 0xff;
    binFrame.set(headerBytes, 2);
    binFrame.set(mp3Bytes, 2 + headerBytes.byteLength);

    const listeners: Record<string, Array<(ev: unknown) => void>> = {};
    const fakeWs = {
      accept: vi.fn(),
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        (listeners[type] ??= []).push(fn);
      },
      send: (text: string) => {
        if (text.includes('Path:ssml')) {
          queueMicrotask(() => {
            for (const fn of listeners.message ?? []) fn({ data: binFrame.buffer });
            for (const fn of listeners.message ?? []) fn({ data: 'Path:turn.end\r\n\r\n{}' });
          });
        }
      },
      close: vi.fn(),
    };
    const fakeUpgrade = {
      status: 101,
      headers: new Headers(),
      webSocket: fakeWs,
      text: async () => '',
    } as unknown as Response;
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(fakeUpgrade);

    const speechRes = await app.fetch(
      new Request('https://norm.test/v1/audio/speech', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${rawToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ model: 'edge-tts', voice: 'zh-CN-XiaoxiaoNeural', input: '你好，欢迎使用语音总控台。' }),
      }),
      env,
    );
    expect(speechRes.status).toBe(200);
    expect(speechRes.headers.get('Content-Type')).toBe('audio/mpeg');
    expect(speechRes.headers.get('X-Norm-Token-Billed-Nanos')).toBe('0');
    expect(speechRes.headers.get('X-Norm-Token-Self-Nanos')).toBe('0');
    expect(new Uint8Array(await speechRes.arrayBuffer())).toEqual(mp3Bytes);
    expect(fakeWs.accept).toHaveBeenCalledTimes(1);
  });

  it('wrapCloudflareWebSocket 串行解码 Cloudflare Workers 的 Blob 二进制帧且不被同步 turn.end/close 抢跑', async () => {
    const listeners: Record<string, Array<(ev: unknown) => void>> = {};
    const acceptOrder: string[] = [];
    const fakeWs = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        acceptOrder.push(`listen:${type}`);
        (listeners[type] ??= []).push(fn);
      },
      accept: () => {
        acceptOrder.push('accept');
      },
      send: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;

    const session = wrapCloudflareWebSocket(fakeWs);
    // 必须先挂监听器再 accept()
    expect(acceptOrder.indexOf('accept')).toBeGreaterThan(acceptOrder.indexOf('listen:message'));

    const events: string[] = [];
    const done = new Promise<void>((resolve) => {
      session.onMessage((data) => {
        if (typeof data === 'string') events.push(`text:${data}`);
        else events.push(`bin:${Array.from(data).join(',')}`);
      });
      session.onClose(() => {
        events.push('close');
        resolve();
      });
    });

    // 模拟 Cloudflare Workers：第 1 帧 Blob 解码慢于第 2 帧 Blob，且同步紧跟 turn.end 与 close
    const slowBlob = {
      arrayBuffer: () => new Promise<ArrayBuffer>((r) => setTimeout(() => r(new Uint8Array([1, 2]).buffer), 20)),
    };
    const fastBlob = new Blob([new Uint8Array([3, 4])]);

    for (const fn of listeners.message ?? []) fn({ data: slowBlob });
    for (const fn of listeners.message ?? []) fn({ data: fastBlob });
    for (const fn of listeners.message ?? []) fn({ data: 'Path:turn.end\r\n\r\n{}' });
    for (const fn of listeners.close ?? []) fn({});

    await done;
    expect(events).toEqual([
      'bin:1,2',
      'bin:3,4',
      'text:Path:turn.end\r\n\r\n{}',
      'close',
    ]);
  });
});
