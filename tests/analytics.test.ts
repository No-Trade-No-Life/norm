import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AE_BLOB_FIELD_MAX_BYTES,
  AE_COLUMNS,
  AE_DATASET_NAME,
  AE_INDEX_MAX_BYTES,
  buildRequestDataPoint,
  writeRequestPoint,
} from '../src/analytics';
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
      return {
        bind(...params: (string | number | null)[]) {
          return {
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
          };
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
    },
    ...overrides,
  };
}

describe('Analytics Engine 请求抄送编码与列位契约', () => {
  it('按固定列位编码全部用户级与全站级分析维度，满足 AE 平台限额', () => {
    expect(AE_DATASET_NAME).toBe('norm_requests');
    expect(Object.keys(AE_COLUMNS.blobs)).toHaveLength(14);
    expect(Object.keys(AE_COLUMNS.doubles)).toHaveLength(19);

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
    //    315 入口 + 558 cpu_base + 448 出站 CPU (100 tokens < 1KB) + 2,000 D1 写 + 250 AE = 3,571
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
    expect(meta.gas_fee_nanos).toBe(3_571);
    expect(meta.gas_billed_nanos).toBe(3_571);
    expect(ae.points).toHaveLength(1);
    expect(ae.points[0].indexes).toEqual([consumerAddr]);
    expect(ae.points[0].blobs?.slice(7)).toEqual(['chat', 'openai-chat', 'openai-chat', 'owned', '0', '0', '1']);
    // double12..16 = gas_fee, gas_billed, token_due, token_billed, unbilled
    expect(ae.points[0].doubles?.slice(11, 16)).toEqual([3_571, 3_571, 5_000, 5_000, 0]);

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
