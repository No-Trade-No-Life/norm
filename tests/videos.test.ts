import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import app from '../src/index';
import type { Env } from '../src/env';
import { sha256Hex, utf8 } from '../src/crypto';
import { declaredModelsFor, probeProviderModels } from '../src/models';
import { PIXVERSE_BASE_URL } from '../src/pixverse';
import { SAND_AI_BASE_URL, SAND_AI_CN_BASE_URL } from '../src/sand-ai';
import { quoteVideo, videoRateFor, videoRatesAtBps } from '../src/pricing';
import { sealProviderKey } from '../src/seal';
import { isVideoModel, readVideoAsk } from '../src/videos';
import { buildVideoRequestBody } from '../web/src/lib/videos';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const ALICE = 'alice-video-test';
const BOB = 'bob-video-test';
const MASTER_KEY = Buffer.alloc(32, 7).toString('base64');

function migrate(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  return db;
}

type AePoint = { indexes?: string[]; blobs?: string[]; doubles?: number[] };

function makeEnv(db: DatabaseSync) {
  const aePoints: AePoint[] = [];
  type Bound = {
    all?: () => Promise<{ results: unknown[]; meta?: { rows_written?: number } }>;
    run?: () => Promise<unknown>;
  };

  const exec = (sql: string, params: (string | number | null)[]) => ({
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => {
      const results = db.prepare(sql).all(...params) as T[];
      const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
      return { results, meta: { rows_read: 1, rows_written: isWrite ? results.length : 0 } };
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
      async batch(statements: Bound[]) {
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
    AE: {
      writeDataPoint(point: AePoint) {
        aePoints.push(point);
      },
    },
    NORM_MASTER_KEY: MASTER_KEY,
    MIN_BALANCE_NANOS: '10000',
    AFFINITY_TTL_SECONDS: '604800',
  } as unknown as Env;

  return { env, aePoints };
}

async function seedVideoUser(db: DatabaseSync, env: Env, address: string, rawToken: string, withProvider = true) {
  db.prepare(
    'INSERT OR REPLACE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)',
  ).run(address, 5_000_000_000);
  const tokenHash = sha256Hex(utf8(rawToken));
  db.prepare(
    'INSERT INTO consumers (id, address, name, key_sha256, key_hint, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, 1700000000)',
  ).run(`con_${address}`, address, 'video-key', tokenHash, '...vid');
  if (!withProvider) return;
  const providerId = `prv_${address}`;
  const sealed = await sealProviderKey({ env, address, providerId, providerKey: 'pv-secret-key' });
  db.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, sealed_key, kdf, key_hint, protocol, enabled, created_at, models_fetched_at)
     VALUES (?, ?, 'pixverse-own', ?, ?, 'aes-256-gcm+worker-secret', 'pv-s...key', 'pixverse', 1, 1700000000, 1700000000)`,
  ).run(providerId, address, PIXVERSE_BASE_URL, sealed);
  for (const model of ['pixverse-v7', 'pixverse-v6']) {
    db.prepare(
      'INSERT INTO provider_models (provider_id, model, fetched_at, modalities) VALUES (?, ?, 1700000000, NULL)',
    ).run(providerId, model);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readVideoAsk 与视频定价', () => {
  it('解析 T2V / I2V / 首尾帧 / Fusion 与 OpenAI 兼容别名', () => {
    const t2v = readVideoAsk(
      JSON.stringify({ model: 'pixverse-v7', prompt: 'cyberpunk rain', seconds: '8', size: '1920x1080' }),
    );
    expect(t2v).toMatchObject({
      model: 'pixverse-v7',
      prompt: 'cyberpunk rain',
      duration: 8,
      resolution: '1080p',
      aspect_ratio: '16:9',
      frame_images: [],
      input_references: [],
    });

    const i2v = readVideoAsk(
      JSON.stringify({ model: 'pixverse-v7', image_url: 'https://cdn.example.com/a.png', duration: 5 }),
    );
    expect(i2v.frame_images).toEqual([{ frame_type: 'first_frame', url: 'https://cdn.example.com/a.png' }]);

    const fusion = readVideoAsk(
      JSON.stringify({
        model: 'pixverse-v7',
        prompt: '@hero walking into @bg with @bgm',
        input_references: [
          { type: 'image', url: 'https://cdn.example.com/hero.png', name: '@hero' },
          { type: 'video', url: 'https://cdn.example.com/bg.mp4', name: 'bg' },
          { type: 'audio', url: 'https://cdn.example.com/bgm.mp3', name: 'bgm' },
        ],
      }),
    );
    expect(fusion.input_references).toEqual([
      { type: 'image', url: 'https://cdn.example.com/hero.png', name: 'hero' },
      { type: 'video', url: 'https://cdn.example.com/bg.mp4', name: 'bg' },
      { type: 'audio', url: 'https://cdn.example.com/bgm.mp3', name: 'bgm' },
    ]);
  });

  it('校验非法入参：首尾帧与多参考冲突、仅尾帧无首帧、非 HTTP URL', () => {
    expect(() =>
      readVideoAsk(
        JSON.stringify({
          model: 'pixverse-v7',
          prompt: 'x',
          frame_images: [{ frame_type: 'first_frame', url: 'https://a.com/1.png' }],
          input_references: [{ type: 'image', url: 'https://a.com/2.png' }],
        }),
      ),
    ).toThrow(/不能同时传入/);
    expect(() =>
      readVideoAsk(
        JSON.stringify({
          model: 'pixverse-v6',
          prompt: 'x',
          frame_images: [{ frame_type: 'last_frame', url: 'https://a.com/2.png' }],
        }),
      ),
    ).toThrow(/first_frame/);
    expect(() =>
      readVideoAsk(
        JSON.stringify({
          model: 'pixverse-v7',
          prompt: 'x',
          frame_images: [{ frame_type: 'first_frame', url: 'file:///etc/passwd' }],
        }),
      ),
    ).toThrow(/http/);
  });

  it('按 225 Credits = $1 准确计价（含 V7 参考视频秒数累加、V6 有声/无声分档与挂牌倍率）', () => {
    expect(videoRateFor('pixverse-v7')?.match).toBe('pixverse-v7');
    expect(isVideoModel('pixverse-v7')).toBe(true);
    expect(isVideoModel('gpt-5.4')).toBe(false);

    // V7 720p: 16 Credits/s = 71,111,111 nUSD/s；输出 5s + 参考视频 4s = 9s
    const q7 = quoteVideo('pixverse-v7', { resolution: '720p', durationSeconds: 5, inputVideoSeconds: 4 });
    expect(q7).toEqual({
      match: 'pixverse-v7',
      unit: 'second',
      per_second_nanos: 71_111_111,
      billable_seconds: 9,
      nanos: 71_111_111 * 9,
    });

    // V6 720p 无声 40,000,000 nUSD/s vs 有声 53,333,333 nUSD/s
    const q6Silent = quoteVideo('pixverse-v6', { resolution: '720p', durationSeconds: 5, generateAudio: false });
    const q6Audio = quoteVideo('pixverse-v6', { resolution: '720p', durationSeconds: 5, generateAudio: true });
    expect(q6Silent?.nanos).toBe(200_000_000);
    expect(q6Audio?.nanos).toBe(53_333_333 * 5);

    // V6 不支持 2k，未收录模型返回 null
    expect(quoteVideo('pixverse-v6', { resolution: '2k', durationSeconds: 5 })).toBeNull();
    expect(quoteVideo('unknown-video-99', { resolution: '720p', durationSeconds: 5 })).toBeNull();

    // 50% 挂牌倍率
    const half = videoRatesAtBps('pixverse-v7', 5000);
    expect(half?.['720p']).toBe(Math.ceil((71_111_111 * 5000) / 10000));
  });

  it('declaredModelsFor 与前端 buildVideoRequestBody 输出一致', () => {
    expect(declaredModelsFor('pixverse').map((m) => m.id)).toEqual(['pixverse-v7', 'pixverse-v6']);
    const body = buildVideoRequestBody({
      mode: 'fusion',
      model: 'pixverse-v7',
      prompt: '@a meets @b',
      duration: 6,
      resolution: '1080p',
      aspectRatio: 'auto',
      audioMode: 'on',
      seed: 42,
      firstFrameUrl: '',
      lastFrameUrl: '',
      references: [
        { id: '1', type: 'image', name: '@a', url: 'https://cdn.example.com/a.png' },
        { id: '2', type: 'video', name: 'b', url: 'https://cdn.example.com/b.mp4' },
      ],
    });
    expect(body).toEqual({
      model: 'pixverse-v7',
      prompt: '@a meets @b',
      duration: 6,
      resolution: '1080p',
      aspect_ratio: 'auto',
      generate_audio: true,
      seed: 42,
      input_references: [
        { type: 'image', url: 'https://cdn.example.com/a.png', name: 'a' },
        { type: 'video', url: 'https://cdn.example.com/b.mp4', name: 'b' },
      ],
    });
  });
});

describe('异步视频转发面端到端：POST /v1/videos & GET /v1/videos/:id', () => {
  it('T2V 完整生命周期：202 提交仅收 Gas → 轮询进行中 → 首次 completed 扣一次视频费 → 重复轮询不重复扣费', async () => {
    const db = migrate();
    const { env, aePoints } = makeEnv(db);
    await seedVideoUser(db, env, ALICE, 'sk-norm-alice-video');

    let pollCount = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      expect(headers.get('API-KEY')).toBe('pv-secret-key');
      expect(headers.get('Ai-trace-id')).toMatch(/^[0-9a-f-]{36}$/);

      if (url.endsWith('/openapi/v2/video/text/generate')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(body).toMatchObject({
          model: 'v7',
          prompt: 'ocean waves at sunset',
          duration: 5,
          quality: '720p',
          aspect_ratio: '16:9',
          generate_audio_switch: true,
        });
        return new Response(JSON.stringify({ ErrCode: 0, ErrMsg: 'success', Resp: { video_id: 987654321, credits: 80 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.endsWith('/openapi/v2/video/result/987654321')) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ ErrCode: 0, Resp: { id: 987654321, status: 5, url: '' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            ErrCode: 0,
            Resp: { id: 987654321, status: 1, url: 'https://media.pixverse.ai/out/987654321.mp4' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    // 1. 提交任务
    const createRes = await app.request(
      'https://norm.ntnl.io/v1/videos',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-norm-alice-video',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'pixverse-v7',
          prompt: 'ocean waves at sunset',
          duration: 5,
          resolution: '720p',
        }),
      },
      env,
    );
    expect(createRes.status).toBe(202);
    const created = (await createRes.json()) as {
      id: string;
      status: string;
      billable_seconds: number;
      settled: boolean;
      norm: { token_nanos: number; gas_fee_nanos: number };
    };
    expect(created.id).toMatch(/^vid_/);
    expect(created.status).toBe('pending');
    expect(created.billable_seconds).toBe(5);
    expect(created.settled).toBe(false);
    expect(created.norm.token_nanos).toBe(0);
    expect(created.norm.gas_fee_nanos).toBeGreaterThan(0);

    // 2. 首次轮询：in_progress，不扣视频费
    const poll1 = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-video' } },
      env,
    );
    expect(poll1.status).toBe(200);
    const p1 = (await poll1.json()) as { status: string; urls: string[]; settled: boolean; norm: { token_nanos: number } };
    expect(p1.status).toBe('in_progress');
    expect(p1.urls).toEqual([]);
    expect(p1.settled).toBe(false);
    expect(p1.norm.token_nanos).toBe(0);

    // 3. 第二次轮询：首次 completed，按 5s × 71,111,111 结算一次视频费
    const poll2 = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-video' } },
      env,
    );
    expect(poll2.status).toBe(200);
    const p2 = (await poll2.json()) as { status: string; urls: string[]; settled: boolean; norm: { token_nanos: number } };
    expect(p2.status).toBe('completed');
    expect(p2.urls).toEqual(['https://media.pixverse.ai/out/987654321.mp4']);
    expect(p2.settled).toBe(true);
    expect(p2.norm.token_nanos).toBe(71_111_111 * 5);

    // 4. 第三次轮询：仍返最新视频链接（ZDR 不落库 URL），但视频费为 0（幂等绝不重复扣）
    const poll3 = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-video' } },
      env,
    );
    expect(poll3.status).toBe(200);
    const p3 = (await poll3.json()) as { status: string; urls: string[]; settled: boolean; norm: { token_nanos: number } };
    expect(p3.status).toBe('completed');
    expect(p3.urls).toEqual(['https://media.pixverse.ai/out/987654321.mp4']);
    expect(p3.settled).toBe(true);
    expect(p3.norm.token_nanos).toBe(0);

    // AE 抄送均标记 kind='video'
    expect(aePoints.length).toBe(4);
    expect(aePoints.every((pt) => pt.blobs?.[7] === 'video')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('Fusion 多参考融合：先上传图/视频/音频，参考视频实际时长之和向上取整一次并入 billable_seconds', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    await seedVideoUser(db, env, ALICE, 'sk-norm-alice-fusion');

    let mediaUploads = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/openapi/v2/image/upload')) {
        return new Response(JSON.stringify({ ErrCode: 0, Resp: { img_id: 101 } }), { status: 200 });
      }
      if (url.endsWith('/openapi/v2/media/upload')) {
        mediaUploads += 1;
        // 两段参考视频实际时长 2.2s + 1.3s = 3.5s → ceil = 4s；第三段是音频
        const duration = mediaUploads === 1 ? 2.2 : mediaUploads === 2 ? 1.3 : 8.0;
        return new Response(JSON.stringify({ ErrCode: 0, Resp: { media_id: 200 + mediaUploads, duration } }), {
          status: 200,
        });
      }
      if (url.endsWith('/openapi/v2/video/fusion/generate')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(body.image_references).toEqual([{ img_id: 101, ref_name: 'hero' }]);
        expect(body.video_references).toHaveLength(2);
        expect(body.audio_references).toHaveLength(1);
        return new Response(JSON.stringify({ ErrCode: 0, Resp: { video_id: 555666 } }), { status: 200 });
      }
      if (url.endsWith('/openapi/v2/video/result/555666')) {
        return new Response(
          JSON.stringify({ ErrCode: 0, Resp: { id: 555666, status: 1, url: 'https://media.pixverse.ai/f.mp4' } }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const createRes = await app.request(
      'https://norm.ntnl.io/v1/videos',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-norm-alice-fusion',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'pixverse-v7',
          prompt: '@hero dancing like @v1 and @v2 with @bgm',
          duration: 5,
          resolution: '1080p',
          input_references: [
            { type: 'image', url: 'https://cdn.example.com/hero.png', name: 'hero' },
            { type: 'video', url: 'https://cdn.example.com/v1.mp4', name: 'v1' },
            { type: 'video', url: 'https://cdn.example.com/v2.mp4', name: 'v2' },
            { type: 'audio', url: 'https://cdn.example.com/bgm.mp3', name: 'bgm' },
          ],
        }),
      },
      env,
    );
    expect(createRes.status).toBe(202);
    const created = (await createRes.json()) as { id: string; input_video_seconds: number; billable_seconds: number };
    expect(created.input_video_seconds).toBe(4);
    expect(created.billable_seconds).toBe(9);

    const pollRes = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-fusion' } },
      env,
    );
    expect(pollRes.status).toBe(200);
    const done = (await pollRes.json()) as { status: string; norm: { token_nanos: number } };
    expect(done.status).toBe('completed');
    // 1080p: 142,222,222 nUSD/s × (5 + 4)s
    expect(done.norm.token_nanos).toBe(142_222_222 * 9);
  });

  it('首尾帧 Transition 与内容审核失败（status=7）不收视频费，且跨账户轮询返回 404', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    await seedVideoUser(db, env, ALICE, 'sk-norm-alice-flf');
    await seedVideoUser(db, env, BOB, 'sk-norm-bob-flf', false);

    let imgSeq = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/openapi/v2/image/upload')) {
        imgSeq += 1;
        return new Response(JSON.stringify({ ErrCode: 0, Resp: { img_id: 300 + imgSeq } }), { status: 200 });
      }
      if (url.endsWith('/openapi/v2/video/transition/generate')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(body.model).toBe('v6');
        expect(body.first_frame_img).toBe(301);
        expect(body.last_frame_img).toBe(302);
        return new Response(JSON.stringify({ ErrCode: 0, Resp: { video_id: 777888 } }), { status: 200 });
      }
      if (url.endsWith('/openapi/v2/video/result/777888')) {
        return new Response(JSON.stringify({ ErrCode: 0, Resp: { id: 777888, status: 7, url: '' } }), {
          status: 200,
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const createRes = await app.request(
      'https://norm.ntnl.io/v1/videos',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-norm-alice-flf',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'pixverse-v6',
          prompt: 'smooth morph',
          duration: 5,
          resolution: '720p',
          frame_images: [
            { frame_type: 'first_frame', url: 'https://cdn.example.com/start.png' },
            { frame_type: 'last_frame', url: 'https://cdn.example.com/end.png' },
          ],
        }),
      },
      env,
    );
    expect(createRes.status).toBe(202);
    const created = (await createRes.json()) as { id: string };

    // Bob 不能越权轮询 Alice 的任务
    const bobRes = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-bob-flf' } },
      env,
    );
    expect(bobRes.status).toBe(404);

    // Alice 轮询收到审核失败 status=7，不扣视频费
    const poll1 = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-flf' } },
      env,
    );
    expect(poll1.status).toBe(200);
    const p1 = (await poll1.json()) as { status: string; error: { code: string } | null; norm: { token_nanos: number } };
    expect(p1.status).toBe('failed');
    expect(p1.error?.code).toBe('content_moderation_failed');
    expect(p1.norm.token_nanos).toBe(0);

    const callsBeforeRepeat = fetchMock.mock.calls.length;
    // 终态 failed 再次轮询直接返回本地终态，不再打上游
    const poll2 = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-flf' } },
      env,
    );
    expect(poll2.status).toBe(200);
    expect(fetchMock.mock.calls.length).toBe(callsBeforeRepeat);
  });

  it('聊天入口拦截视频模型返回 400 model_is_video，且 pixverse 清单探针走余额探活', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    await seedVideoUser(db, env, ALICE, 'sk-norm-alice-guard');

    const chatRes = await app.request(
      'https://norm.ntnl.io/v1/chat/completions',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-norm-alice-guard',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'pixverse-v7',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      },
      env,
    );
    expect(chatRes.status).toBe(400);
    const errBody = (await chatRes.json()) as { error: string };
    expect(errBody.error).toBe('model_is_video');

    // probeProviderModels 对 pixverse 用余额接口 ErrCode === 0 探活并返回声明模型
    const sealed = await sealProviderKey({
      env,
      address: ALICE,
      providerId: 'prv_probe',
      providerKey: 'pv-probe-key',
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ErrCode: 0, Resp: { account_id: 1, credit_monthly: 100, credit_package: 0 } }), {
        status: 200,
      }),
    );
    const probeOk = await probeProviderModels({
      env,
      address: ALICE,
      provider: {
        id: 'prv_probe',
        base_url: PIXVERSE_BASE_URL,
        protocol: 'pixverse',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(probeOk.ok).toBe(true);
    if (probeOk.ok) {
      expect(probeOk.items.map((m) => m.id)).toEqual(['pixverse-v7', 'pixverse-v6']);
    }
  });
});

describe('Sand.AI（sand-ai 国际站 / sand-ai-cn 中国站）异步视频生成与计费', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function seedSandAiUser(
    db: DatabaseSync,
    env: Env,
    address: string,
    token: string,
    protocol: 'sand-ai' | 'sand-ai-cn',
    balanceNanos = 50_000_000_000,
  ) {
    db.prepare(
      `INSERT OR REPLACE INTO principals (address, recharge_nanos, created_at) VALUES (?, ?, 1700000000)`,
    ).run(address, balanceNanos);
    const tokenHash = sha256Hex(utf8(token));
    db.prepare(
      `INSERT INTO consumers (id, address, name, key_sha256, key_hint, enabled, created_at)
       VALUES (?, ?, 'sand-key', ?, '...sand', 1, 1700000000)`,
    ).run(`con_${tokenHash.slice(0, 8)}`, address, tokenHash);
    const providerId = `prv_${protocol}_${address}`;
    const baseUrl = protocol === 'sand-ai-cn' ? SAND_AI_CN_BASE_URL : SAND_AI_BASE_URL;
    const sealed = await sealProviderKey({
      env,
      address,
      providerId,
      providerKey: `sand-secret-${protocol}`,
    });
    db.prepare(
      `INSERT INTO providers
         (id, address, label, base_url, sealed_key, kdf, key_hint, protocol, enabled, created_at, models_fetched_at)
       VALUES (?, ?, ?, ?, ?, 'aes-256-gcm+worker-secret', 'sand...key', ?, 1, 1700000000, 1700000000)`,
    ).run(providerId, address, `${protocol}-own`, baseUrl, sealed, protocol);
    const models = declaredModelsFor(protocol).map((m) => m.id);
    for (const model of models) {
      db.prepare(
        `INSERT INTO provider_models (provider_id, model, fetched_at, modalities)
         VALUES (?, ?, 1700000000, '{"input":["text","image","audio","video"],"output":["video","audio"]}')`,
      ).run(providerId, model);
    }
    return { providerId, models };
  }

  it('magi-2 / magi-2-5 省略分辨率默认落到 1080p，且定价正确区分输入参考视频费用', () => {
    const ask2 = readVideoAsk(JSON.stringify({ model: 'magi-2', prompt: 'ocean waves at dawn' }));
    expect(ask2.resolution).toBe('1080p');
    expect(ask2.duration).toBe(5);

    const ask25 = readVideoAsk(JSON.stringify({ model: 'magi-2-5', prompt: 'ocean waves at dawn', duration: 8 }));
    expect(ask25.resolution).toBe('1080p');

    expect(isVideoModel('magi-2')).toBe(true);
    expect(isVideoModel('magi-2-5')).toBe(true);
    expect(videoRateFor('magi-2')?.match).toBe('magi-2');
    expect(videoRateFor('magi-2-5')?.match).toBe('magi-2-5');

    // magi-2：输出 $0.08/s，输入参考视频不计费
    const q2 = quoteVideo('magi-2', { resolution: '1080p', durationSeconds: 5, inputVideoSeconds: 10 });
    expect(q2).toEqual({
      match: 'magi-2',
      unit: 'second',
      per_second_nanos: 80_000_000,
      billable_seconds: 5,
      nanos: 400_000_000,
    });

    // magi-2-5：输出 $0.08/s + 输入参考视频 $0.048/s（5s 输出 + 10s 参考 = $0.88）
    const q25 = quoteVideo('magi-2-5', { resolution: '1080p', durationSeconds: 5, inputVideoSeconds: 10 });
    expect(q25).toEqual({
      match: 'magi-2-5',
      unit: 'second',
      per_second_nanos: 80_000_000,
      billable_seconds: 15,
      nanos: 880_000_000,
    });

    // 不支持 720p
    expect(quoteVideo('magi-2', { resolution: '720p', durationSeconds: 5 })).toBeNull();
    expect(declaredModelsFor('sand-ai').map((m) => m.id)).toEqual(['magi-2']);
    expect(declaredModelsFor('sand-ai-cn').map((m) => m.id)).toEqual(['magi-2', 'magi-2-5']);
  });

  it('sand-ai 国际站完整异步闭环：T2V 提交方舟兼容端点、轮询成功按 $0.08/s 幂等结算且省略 watermark', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    await seedSandAiUser(db, env, ALICE, 'sk-norm-alice-sand-intl', 'sand-ai');

    const sentBodies: Array<Record<string, unknown>> = [];
    let pollStep = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer sand-secret-sand-ai');
      if (url === `${SAND_AI_BASE_URL}/compatible/ark/api/v3/contents/generations/tasks` && init?.method === 'POST') {
        sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: '900100200' }), { status: 200 });
      }
      if (url === `${SAND_AI_BASE_URL}/compatible/ark/api/v3/contents/generations/tasks/900100200`) {
        pollStep += 1;
        if (pollStep === 1) {
          return new Response(JSON.stringify({ id: '900100200', status: 'running' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            id: '900100200',
            model: 'magi-2',
            status: 'succeeded',
            content: { video_url: 'https://files.sand.ai/out/900100200.mp4?sig=abc' },
            usage: { details: { input_image_count: 0, input_video_count: 0, output_video_duration: 6 } },
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const createRes = await app.request(
      'https://norm.ntnl.io/v1/videos',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-norm-alice-sand-intl',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'magi-2',
          prompt: 'waves breaking on rocks at dawn',
          duration: 6,
          aspect_ratio: '16:9',
        }),
      },
      env,
    );
    expect(createRes.status).toBe(202);
    const created = (await createRes.json()) as { id: string; resolution: string; status: string };
    expect(created.resolution).toBe('1080p');
    expect(created.status).toBe('pending');
    expect(sentBodies).toEqual([
      {
        model: 'magi-2',
        content: [{ type: 'text', text: 'waves breaking on rocks at dawn' }],
        duration: 6,
        ratio: '16:9',
        resolution: '1080p',
        generate_audio: true,
      },
    ]);
    // 严禁向国际站发送 watermark 字段
    expect('watermark' in sentBodies[0]).toBe(false);

    const poll1 = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-sand-intl' } },
      env,
    );
    expect(poll1.status).toBe(200);
    const p1 = (await poll1.json()) as { status: string; settled: boolean; norm: { token_nanos: number } };
    expect(p1.status).toBe('in_progress');
    expect(p1.settled).toBe(false);
    expect(p1.norm.token_nanos).toBe(0);

    const poll2 = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-sand-intl' } },
      env,
    );
    expect(poll2.status).toBe(200);
    const p2 = (await poll2.json()) as {
      status: string;
      settled: boolean;
      urls: string[];
      norm: { token_nanos: number };
    };
    expect(p2.status).toBe('completed');
    expect(p2.settled).toBe(true);
    expect(p2.urls).toEqual(['https://files.sand.ai/out/900100200.mp4?sig=abc']);
    // 6s × $0.08/s = 480,000,000 nUSD
    expect(p2.norm.token_nanos).toBe(480_000_000);

    // 重复轮询已完成任务返回最新签名链接但永不重复扣费
    const poll3 = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-sand-intl' } },
      env,
    );
    expect(poll3.status).toBe(200);
    const p3 = (await poll3.json()) as { settled: boolean; norm: { token_nanos: number } };
    expect(p3.settled).toBe(true);
    expect(p3.norm.token_nanos).toBe(0);
  });

  it('sand-ai-cn 中国站 magi-2-5 多参考融合：按上游回传的 output_video_duration + input_video_duration 精确结算', async () => {
    const db = migrate();
    const { env } = makeEnv(db);
    await seedSandAiUser(db, env, ALICE, 'sk-norm-alice-sand-cn', 'sand-ai-cn');

    const sentBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${SAND_AI_CN_BASE_URL}/compatible/ark/api/v3/contents/generations/tasks` && init?.method === 'POST') {
        sentBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: '888777666' }), { status: 200 });
      }
      if (url === `${SAND_AI_CN_BASE_URL}/compatible/ark/api/v3/contents/generations/tasks/888777666`) {
        return new Response(
          JSON.stringify({
            id: '888777666',
            model: 'magi-2-5',
            status: 'succeeded',
            content: { video_url: 'https://files.sandai.cn/out/888777666.mp4' },
            usage: {
              details: {
                input_image_count: 1,
                input_video_count: 1,
                input_video_duration: 10,
                output_video_duration: 5,
              },
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected url: ${url}`);
    });

    const createRes = await app.request(
      'https://norm.ntnl.io/v1/videos',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer sk-norm-alice-sand-cn',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'magi-2-5',
          prompt: 'follow @image1 character with @video1 motion and @audio1 ambient',
          duration: 5,
          aspect_ratio: 'auto',
          input_references: [
            { type: 'image', url: 'https://cdn.example.com/hero.png', name: 'image1' },
            { type: 'video', url: 'https://cdn.example.com/motion.mp4', name: 'video1' },
            { type: 'audio', url: 'https://cdn.example.com/amb.mp3', name: 'audio1' },
          ],
        }),
      },
      env,
    );
    expect(createRes.status).toBe(202);
    const created = (await createRes.json()) as { id: string };
    expect(sentBodies[0]).toEqual({
      model: 'magi-2-5',
      content: [
        { type: 'text', text: 'follow @image1 character with @video1 motion and @audio1 ambient' },
        { type: 'image_url', role: 'reference_image', image_url: { url: 'https://cdn.example.com/hero.png' } },
        { type: 'video_url', role: 'reference_video', video_url: { url: 'https://cdn.example.com/motion.mp4' } },
        { type: 'audio_url', role: 'reference_audio', audio_url: { url: 'https://cdn.example.com/amb.mp3' } },
      ],
      duration: 5,
      ratio: 'adaptive',
      resolution: '1080p',
      generate_audio: true,
    });

    const pollRes = await app.request(
      `https://norm.ntnl.io/v1/videos/${created.id}`,
      { headers: { Authorization: 'Bearer sk-norm-alice-sand-cn' } },
      env,
    );
    expect(pollRes.status).toBe(200);
    const polled = (await pollRes.json()) as {
      status: string;
      input_video_seconds: number;
      billable_seconds: number;
      norm: { token_nanos: number };
    };
    expect(polled.status).toBe('completed');
    expect(polled.input_video_seconds).toBe(10);
    expect(polled.billable_seconds).toBe(15);
    // 5s × $0.08/s + 10s × $0.048/s = 880,000,000 nUSD
    expect(polled.norm.token_nanos).toBe(880_000_000);
  });

  it('probeProviderModels 对 sand-ai 与 sand-ai-cn 走 /v1/balance 探活并返回各自声明型号', async () => {
    const db = migrate();
    const { env } = makeEnv(db);

    const sealedIntl = await sealProviderKey({
      env,
      address: ALICE,
      providerId: 'prv_sand_probe_intl',
      providerKey: 'sand-intl-probe-key',
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ availableBalance: '0.00', currency: 'USD', asOf: '2027-01-02T12:00:00.000Z' }), {
        status: 200,
      }),
    );
    const probeIntl = await probeProviderModels({
      env,
      address: ALICE,
      provider: {
        id: 'prv_sand_probe_intl',
        base_url: SAND_AI_BASE_URL,
        protocol: 'sand-ai',
        sealed_key: sealedIntl,
        sealed_proxy: '',
      },
    });
    expect(probeIntl.ok).toBe(true);
    if (probeIntl.ok) {
      expect(probeIntl.items.map((m) => m.id)).toEqual(['magi-2']);
    }

    const sealedCn = await sealProviderKey({
      env,
      address: ALICE,
      providerId: 'prv_sand_probe_cn',
      providerKey: 'sand-cn-probe-key',
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ availableBalance: '0.00', currency: 'CNY', asOf: '2027-01-02T12:00:00.000Z' }), {
        status: 200,
      }),
    );
    const probeCn = await probeProviderModels({
      env,
      address: ALICE,
      provider: {
        id: 'prv_sand_probe_cn',
        base_url: SAND_AI_CN_BASE_URL,
        protocol: 'sand-ai-cn',
        sealed_key: sealedCn,
        sealed_proxy: '',
      },
    });
    expect(probeCn.ok).toBe(true);
    if (probeCn.ok) {
      expect(probeCn.items.map((m) => m.id)).toEqual(['magi-2', 'magi-2-5']);
    }
  });
});
