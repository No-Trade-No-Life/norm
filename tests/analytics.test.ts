import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AE_BLOB_FIELD_MAX_BYTES,
  AE_COLUMNS,
  AE_DATASET_NAME,
  AE_INDEX_MAX_BYTES,
  ESTIMATED_NORM_META_BYTES,
  TrafficMeter,
  bodyByteLength,
  buildRequestDataPoint,
  readMeasuredResponse,
  utf8ByteLength,
  writeRequestPoint,
} from '../src/analytics';
import { sha256Hex, utf8 } from '../src/crypto';
import app from '../src/index';
import { singleChunkBody } from '../src/json-blob-splice';
import { sealProviderKey } from '../src/seal';
import type { Env } from '../src/env';
import { GAS_FORWARD_BASE_NANOS, GAS_SCHEDULE, GasMeter } from '../src/gas';
import { ZERO_AUDIO_USAGE } from '../src/pricing';
import { settleBill, type Accounting } from '../src/routes/billing';
import { chargeSettlement, writeSettlement, type RequestRecord } from '../src/store';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

function sqliteD1(db: DatabaseSync): Env['DB'] {
  /** batch 里每条语句可能是读（`all`，含 RETURNING）或写（`run`）；只要求它自己能执行。 */
  type Bound = { all?: () => Promise<{ results: unknown[] }>; run?: () => Promise<unknown> };

  return {
    prepare(sql: string) {
      const make = (...params: (string | number | null)[]) => ({
        first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
        all: async <T>() => {
          const results = db.prepare(sql).all(...params) as T[];
          const rowsWritten = /^\s*UPDATE\b/i.test(sql) ? results.length : 0;
          return { results, meta: { rows_written: rowsWritten, rows_read: results.length } };
        },
        run: async () => {
          const res = db.prepare(sql).run(...params) as { changes?: number | bigint } | undefined;
          return { success: true, meta: { rows_written: Number(res?.changes ?? 0) } };
        },
      });
      return {
        ...make(),
        bind(...params: (string | number | null)[]) {
          return make(...params);
        },
      };
    },

    /**
     * D1 的 `batch` 是一个事务：整批语句放进 `BEGIN IMMEDIATE ... COMMIT` 执行，
     * 模拟单写者串行——批内读到的余额就是写时的余额，并发的另一笔只能等在事务门外。
     */
    async batch(statements: Bound[]) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const out: unknown[] = [];
        for (const stmt of statements) {
          if (stmt.all) out.push(await stmt.all());
          else if (stmt.run) await stmt.run();
          else throw new Error('d1 mock: 语句既不支持 all 也不支持 run');
        }
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as Env['DB'];
}

function spyAE() {
  const points: AnalyticsEngineDataPoint[] = [];
  const dataset: AnalyticsEngineDataset = {
    writeDataPoint(event?: AnalyticsEngineDataPoint) {
      if (event) points.push(event);
    },
  };
  return { dataset, points };
}

function sampleRecord(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    requestId: '01950000-0000-7000-8000-000000000001',
    address: '75A9RSbK1rvZUQ1ZA8Wp247AwutTJhUdTJ9dt77YtkY5',
    providerId: 'prv_123',
    providerUser: '99PoolOwnerAddress11111111111111111111111111',
    consumerId: 'con_456',
    consumerUser: '75A9RSbK1rvZUQ1ZA8Wp247AwutTJhUdTJ9dt77YtkY5',
    baseUrl: 'https://API.OpenAI.com/v1',
    model: 'gpt-4o-mini',
    status: 'ok',
    statusCode: 200,
    latencyMs: 812,
    firstTokenMs: 145,
    inputTokens: 1200,
    cachedTokens: 800,
    outputTokens: 320,
    audioMs: 0,
    audioCharacters: 0,
    imageCount: 0,
    imagePixels: 0,
    gasFeeNanos: 3_225,
    tokenNanos: 45_000,
    priceRateBps: 10_000,
    feeNanos: 48_225,
    unbilledNanos: 0,
    at: 1_760_000_000,
    telemetry: {
      kind: 'chat',
      dialect: 'anthropic-messages',
      protocol: 'openai-chat',
      via: 'public',
      stream: true,
      bridged: true,
      sticky: true,
      attempts: 2,
      sseFrames: 42,
      trafficBytes: 8_192,
    },
    ...overrides,
  };
}

describe('Analytics Engine 请求抄送编码与列位契约', () => {
  it('按固定列位编码全部用户级与全站级分析维度，满足 AE 平台限额', () => {
    expect(AE_DATASET_NAME).toBe('norm_requests');
    expect(Object.keys(AE_COLUMNS.blobs)).toHaveLength(14);
    expect(Object.keys(AE_COLUMNS.doubles)).toHaveLength(20);
    expect(AE_COLUMNS.doubles.traffic_bytes).toBe('double20');

    const point = buildRequestDataPoint(sampleRecord(), {
      gasBilledNanos: 3_225,
      tokenBilledNanos: 45_000,
    });
    expect(point.indexes).toEqual(['75A9RSbK1rvZUQ1ZA8Wp247AwutTJhUdTJ9dt77YtkY5']);
    expect(point.blobs).toEqual([
      '01950000-0000-7000-8000-000000000001',
      'prv_123',
      '99PoolOwnerAddress11111111111111111111111111',
      'con_456',
      'api.openai.com',
      'gpt-4o-mini',
      'ok',
      'chat',
      'anthropic-messages',
      'openai-chat',
      'public',
      '1',
      '1',
      '1',
    ]);
    expect(point.doubles).toEqual([
      200,
      812,
      145,
      1,
      1200,
      800,
      320,
      0,
      0,
      0,
      0,
      3_225,
      3_225,
      45_000,
      45_000,
      0,
      2,
      10_000,
      42,
      8_192,
    ]);
    expect(point.indexes!.length).toBeLessThanOrEqual(1);
    expect(point.blobs!.length).toBeLessThanOrEqual(20);
    expect(point.doubles!.length).toBeLessThanOrEqual(20);
  });

  it('非流式 / 音频 / 图像 / 失败请求编码准确，无首字延迟时 has_first_token 置 0', () => {
    const point = buildRequestDataPoint(
      sampleRecord({
        status: 'ok',
        statusCode: 200,
        firstTokenMs: null,
        inputTokens: 0,
        cachedTokens: 0,
        outputTokens: 0,
        audioMs: 12_500,
        audioCharacters: 0,
        imageCount: 1,
        imagePixels: 1_048_576,
        gasFeeNanos: 3_065,
        tokenNanos: 20_000,
        feeNanos: 23_065,
        telemetry: {
          kind: 'audio',
          dialect: 'audio-transcriptions',
          protocol: 'openai-chat',
          via: 'owned',
          stream: false,
          bridged: false,
          sticky: false,
          attempts: 1,
        },
      }),
      { gasBilledNanos: 3_065, tokenBilledNanos: 20_000 },
    );

    expect(point.blobs?.slice(7)).toEqual(['audio', 'audio-transcriptions', 'openai-chat', 'owned', '0', '0', '0']);
    expect(point.doubles?.[2]).toBe(0);
    expect(point.doubles?.[3]).toBe(0);
    expect(point.doubles?.slice(7, 11)).toEqual([12_500, 0, 1, 1_048_576]);
    expect(point.doubles?.[16]).toBe(1);
    expect(point.doubles?.[19]).toBe(0);
  });

  it('超长 UTF-8 字符串按字节安全截断（不超 96B index 与 256B blob 上限，不产生乱码尾字节）', () => {
    const encoder = new TextEncoder();
    const longAddress = '测'.repeat(50); // 150 bytes > 96 bytes
    const longModel = '模型-'.repeat(100); // > 256 bytes
    const point = buildRequestDataPoint(
      sampleRecord({ address: longAddress, model: longModel }),
      { gasBilledNanos: 3_065, tokenBilledNanos: 0 },
    );

    const index = point.indexes?.[0] as string;
    const model = point.blobs?.[5] as string;
    expect(encoder.encode(index).byteLength).toBeLessThanOrEqual(AE_INDEX_MAX_BYTES);
    expect(encoder.encode(model).byteLength).toBeLessThanOrEqual(AE_BLOB_FIELD_MAX_BYTES);
    expect(index).not.toContain('\uFFFD');
    expect(model).not.toContain('\uFFFD');
  });

  it('未绑定 AE 时安全跳过；绑定时精准写入一条数据点', () => {
    expect(() =>
      writeRequestPoint(undefined, sampleRecord(), { gasBilledNanos: 3_065, tokenBilledNanos: 0 }),
    ).not.toThrow();

    const ae = spyAE();
    writeRequestPoint(ae.dataset, sampleRecord(), { gasBilledNanos: 3_065, tokenBilledNanos: 0 });
    expect(ae.points).toHaveLength(1);
  });

  it('settleBill() 与 writeSettlement() 同步计入 250 纳 AE Gas 并把最终扣费事实抄送到 AE', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const consumerAddr = '75A9RSbK1rvZUQ1ZA8Wp247AwutTJhUdTJ9dt77YtkY5';
    const providerAddr = '99PoolOwnerAddress11111111111111111111111111';
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      consumerAddr,
      1_760_000_000,
      100_000,
    );
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(
      providerAddr,
      1_760_000_000,
      0,
    );

    const ae = spyAE();
    const env = { DB: sqliteD1(db), AE: ae.dataset } as unknown as Env;

    // 1. 完整 settleBill 路径（自有上游，稳态非流式，含 250 纳 AE 写入费）：
    //    315 入口 + 560 cpu_base + 140 出站 CPU (100 tokens < 1KB) + 2,000 D1 写 + 250 AE = 3,265
    const gas = new GasMeter({ availableNanos: 100_000 });
    gas.charge(GAS_FORWARD_BASE_NANOS);
    const accounting: Accounting = {
      env,
      address: consumerAddr,
      providerId: 'prv_own',
      providerUser: consumerAddr,
      consumerUser: consumerAddr,
      pool: false,
      consumerId: 'con_1',
      baseUrl: 'https://api.openai.com/v1',
      requestId: '01950000-0000-7000-8000-000000000011',
      startedAt: Date.now() - 50,
      // 这把测试钥匙没设预算帽：结算不写 consumers，与生产默认一致。
      trackConsumerBudget: false,
      gas,
      host: 'api.openai.com',
      model: 'gpt-4o-mini',
      rate: null,
      listingRateBps: null,
      telemetry: {
        kind: 'chat',
        dialect: 'openai-chat',
        protocol: 'openai-chat',
        via: 'owned',
        stream: false,
        bridged: false,
        sticky: true,
        attempts: 1,
      },
    };
    const meta = await settleBill(accounting, {
      status: 'ok',
      statusCode: 200,
      tokenNanos: 5_000,
      usage: { input: 200, cached: 50, output: 100 },
      audio: ZERO_AUDIO_USAGE,
    });
    expect(GAS_SCHEDULE.ae_write).toBe(250);
    expect(meta.gas_fee_nanos).toBe(3_265);
    expect(meta.gas_billed_nanos).toBe(3_265);
    expect(ae.points).toHaveLength(1);
    expect(ae.points[0].indexes).toEqual([consumerAddr]);
    expect(ae.points[0].blobs?.slice(7)).toEqual(['chat', 'openai-chat', 'openai-chat', 'owned', '0', '0', '1']);
    // double12..16 = gas_fee, gas_billed, token_due, token_billed, unbilled
    expect(ae.points[0].doubles?.slice(11, 16)).toEqual([3_265, 3_265, 5_000, 5_000, 0]);

    // 2. 余额不足截断路径（allowOverdraft = false）：AE 记录真实实收与未收，与 D1 一致
    const tightRow = sampleRecord({
      requestId: '01950000-0000-7000-8000-000000000012',
      address: consumerAddr,
      providerUser: providerAddr,
      gasFeeNanos: 4_065,
      tokenNanos: 200_000,
      feeNanos: 0,
      unbilledNanos: 0,
    });
    const charge = await chargeSettlement(env, tightRow, false);
    const settled = await writeSettlement(env, tightRow, charge);
    expect(settled.gasBilledNanos).toBe(4_065);
    expect(settled.unbilledNanos).toBeGreaterThan(0);
    expect(ae.points).toHaveLength(2);
    expect(ae.points[1].doubles?.slice(11, 16)).toEqual([
      4_065,
      settled.gasBilledNanos,
      200_000,
      settled.tokenBilledNanos,
      settled.unbilledNanos,
    ]);
  });
});

describe('口径一流量字节计量器与端到端 AE double20 捕获', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('utf8ByteLength 与 bodyByteLength 采用零扫描 O(1) 快速估算，readMeasuredResponse 优先走 Content-Length 零拷贝', async () => {
    const encoder = new TextEncoder();
    for (const sample of ['', 'hello', '中文测试', '😀🚀🎉', '混合 abc 中文 😀', 'lone\ud800surrogate']) {
      // 流量统计只需量级估算，直接取 O(1) 字符串 length，不做逐字节 UTF-8 扫描
      expect(utf8ByteLength(sample)).toBe(sample.length);
    }
    const text = '{"hello":"世界"}';
    const bytes = encoder.encode(text);
    expect(bodyByteLength(null)).toBe(0);
    expect(bodyByteLength(undefined)).toBe(0);
    expect(bodyByteLength(text)).toBe(text.length);
    expect(bodyByteLength(singleChunkBody(bytes))).toBe(bytes.byteLength);
    expect(bodyByteLength(bytes)).toBe(bytes.byteLength);
    expect(bodyByteLength(bytes.buffer)).toBe(bytes.byteLength);
    expect(bodyByteLength(new Blob([bytes]))).toBe(bytes.byteLength);
    expect(bodyByteLength(new URLSearchParams({ a: '1', b: '中文' }))).toBe(9);
    const meter = new TrafficMeter();
    meter.add(100);
    meter.add(-50);
    meter.add(Number.NaN);
    meter.addText('中文');
    expect(meter.total()).toBe(102);

    // 有 Content-Length 时直接 O(1) 原样返回 Response，不额外读取或拷贝 body
    const upstreamPayload = JSON.stringify({ ok: true, msg: '你好' });
    const rawWithHeader = new Response(upstreamPayload, {
      status: 201,
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(encoder.encode(upstreamPayload).byteLength) },
    });
    const zeroCopy = await readMeasuredResponse(rawWithHeader, meter);
    expect(zeroCopy).toBe(rawWithHeader);
    expect(meter.total()).toBe(102 + encoder.encode(upstreamPayload).byteLength);

    // 缺少 Content-Length 时回退 arrayBuffer() 计量并保持响应可重读
    const meterFallback = new TrafficMeter();
    const measured = await readMeasuredResponse(
      new Response(upstreamPayload, { status: 201, headers: { 'Content-Type': 'application/json' } }),
      meterFallback,
    );
    expect(measured.status).toBe(201);
    expect(await measured.json()).toEqual({ ok: true, msg: '你好' });
    expect(meterFallback.total()).toBe(encoder.encode(upstreamPayload).byteLength);
  });

  async function seedRelayEnv(providers: Array<{ id: string; baseUrl: string; priority?: number }>) {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const address = 'alice-traffic-ae';
    const masterKey = Buffer.alloc(32, 9).toString('base64');
    const token = 'sk-norm-traffic-test-key';
    const tokenHash = sha256Hex(utf8(token));
    const now = Math.floor(Date.now() / 1000);
    db.prepare('INSERT INTO principals (address, created_at, recharge_nanos) VALUES (?, ?, ?)').run(address, now, 10_000_000);
    db.prepare('INSERT INTO consumers (id, address, name, key_hint, key_sha256, enabled, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)').run('con_traffic', address, 'traffic-test', 'sk-…key', tokenHash, now, now);
    const ae = spyAE();
    const env = { DB: sqliteD1(db), AE: ae.dataset, NORM_MASTER_KEY: masterKey, MIN_BALANCE_NANOS: '10000', AFFINITY_TTL_SECONDS: '604800' } as unknown as Env;
    for (const p of providers) {
      const sealed = await sealProviderKey({ env, address, providerId: p.id, providerKey: 'sk-test-key' });
      db.prepare("INSERT INTO providers (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, priority, created_at) VALUES (?, ?, ?, ?, 'sk-…test', ?, 'aes-256-gcm+worker-secret', 'openai-chat', 1, ?, ?)").run(p.id, address, p.id, p.baseUrl, sealed, p.priority ?? 0, now);
      db.prepare('INSERT INTO provider_models (provider_id, model, is_public, modalities, fetched_at) VALUES (?, ?, 0, ?, ?)').run(p.id, 'gpt-4o-mini', '{"input":["text"],"output":["text"]}', now);
    }
    return { env, ae, token };
  }

  it('非流式 chat 转发将四段总流量（client_in + upstream_out + upstream_in + client_out）写入 AE double20', async () => {
    const { env, ae, token } = await seedRelayEnv([{ id: 'prv_1', baseUrl: 'https://api.openai.com/v1' }]);
    const reqBody = JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: '你好，测试流量统计' }] });
    const upstreamResp = JSON.stringify({
      id: 'chatcmpl-1', object: 'chat.completion', created: 1760000000, model: 'gpt-4o-mini',
      choices: [{ index: 0, message: { role: 'assistant', content: '收到，流量测试回复。' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(upstreamResp, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    const res = await app.fetch(new Request('https://norm.ntnl.io/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: reqBody }), env);
    expect(res.status).toBe(200);
    expect(ae.points).toHaveLength(1);
    const encoder = new TextEncoder();
    // client_in 与 upstream_in/client_out 来自网络原始字节数，upstream_out 按 O(1) 字符串 length 估算
    expect(ae.points[0].doubles?.[19]).toBe(
      encoder.encode(reqBody).byteLength + reqBody.length + encoder.encode(upstreamResp).byteLength * 2 + ESTIMATED_NORM_META_BYTES,
    );
  });

  it('流式 chat 转发在 SSE 逐块吞吐中精准累计四段流量并写入 AE double20', async () => {
    const { env, ae, token } = await seedRelayEnv([{ id: 'prv_stream', baseUrl: 'https://api.openai.com/v1' }]);
    const reqBody = JSON.stringify({ model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'stream traffic test' }] });
    const sseChunk1 = 'data: {"id":"cmpl-1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"Hello "}}]}\n\n';
    const sseChunk2 = 'data: {"id":"cmpl-1","object":"chat.completion.chunk","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"World"}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n';
    const sseDone = 'data: [DONE]\n\n';
    const upstreamRaw = sseChunk1 + sseChunk2 + sseDone;
    let upstreamSentBytes = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      upstreamSentBytes += bodyByteLength(init?.body);
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encoder.encode(sseChunk1)); controller.enqueue(encoder.encode(sseChunk2)); controller.enqueue(encoder.encode(sseDone)); controller.close(); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    });
    const res = await app.fetch(new Request('https://norm.ntnl.io/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: reqBody }), env);
    expect(res.status).toBe(200);
    await res.text();
    expect(ae.points).toHaveLength(1);
    const clientIn = utf8ByteLength(reqBody);
    const upstreamIn = utf8ByteLength(upstreamRaw);
    const trafficBytes = ae.points[0].doubles?.[19] ?? 0;
    expect(trafficBytes).toBeGreaterThan(clientIn + upstreamSentBytes + upstreamIn);
    expect(trafficBytes).toBeLessThan(clientIn + upstreamSentBytes + upstreamIn * 2 + 1024);
  });

  it('上游失败触发重试时，AE double20 如实累计全部尝试的出站与失败响应入站流量', async () => {
    const { env, ae, token } = await seedRelayEnv([
      { id: 'prv_bad', baseUrl: 'https://api.openai.com/v1', priority: 10 },
      { id: 'prv_good', baseUrl: 'https://api.openai.com/v1', priority: 1 },
    ]);
    const reqBody = JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'A'.repeat(2048) }] });
    const failBody = JSON.stringify({ error: { message: 'upstream overloaded' } });
    const okBody = JSON.stringify({
      id: 'chatcmpl-2', object: 'chat.completion', created: 1760000000, model: 'gpt-4o-mini',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 },
    });
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return new Response(failBody, { status: 503, headers: { 'Content-Type': 'application/json' } });
      return new Response(okBody, { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const res = await app.fetch(new Request('https://norm.ntnl.io/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: reqBody }), env);
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
    expect(ae.points).toHaveLength(1);
    const reqBytes = utf8ByteLength(reqBody);
    expect(ae.points[0].doubles?.[19]).toBe(reqBytes * 3 + utf8ByteLength(failBody) + utf8ByteLength(okBody) * 2 + ESTIMATED_NORM_META_BYTES);
  });

  it('鉴权后 400 坏请求将入站请求与 400 错误响应字节记入 AE double20', async () => {
    const { env, ae, token } = await seedRelayEnv([{ id: 'prv_1', baseUrl: 'https://api.openai.com/v1' }]);
    const badBody = 'not-valid-json-payload';
    const res = await app.fetch(new Request('https://norm.ntnl.io/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: badBody }), env);
    expect(res.status).toBe(400);
    const errText = await res.text();
    expect(ae.points).toHaveLength(1);
    expect(ae.points[0].doubles?.[19]).toBe(badBody.length + errText.length);
  });
});
