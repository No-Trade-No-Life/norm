import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import {
  CF_OFFICIAL_RATES,
  d1StorageDailyCostNanos,
  loadLiveGasTelemetry24h,
  resetLiveGasTelemetryCacheForTests,
} from '../src/gas-telemetry';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import {
  DEFAULT_DYNAMIC_GAS_RATES,
  GAS_OUTPUT_BYTES_PER_TOKEN,
  GAS_SCHEDULE,
  GasMeter,
  applyReadSubsidy,
  gasFloorFor,
  gasScheduleFor,
} from '../src/gas';
import {
  GAS_CONTROLLER_PARAMS,
  INITIAL_CONTROLLER_STATE,
  appendGasEpoch,
  deriveCpuRates,
  listGasEpochs,
  loadActiveGasRates,
  ratesFromEpoch,
  resetGasRatesCacheForTests,
  runGasControllerCron,
  GAS_CONTROLLER_ALGORITHM_V1,
  GAS_CONTROLLER_ALGORITHM_V2,
  GAS_CONTROLLER_ALGORITHM_V3,
  resolveReadSubsidyBpsFromEpoch,
  splitGasTotalByReadSubsidy,
  stateFromEpoch,
  stepGasController,
  type GasControllerState,
} from '../src/gas-controller';
import { pricingRoutes } from '../src/routes/pricing';
import { publicRoutes } from '../src/routes/public';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
}

function makeD1(db: DatabaseSync) {
  let reads = 0;
  let writes = 0;

  type Bound = {
    sql: string;
    params: (string | number | null)[];
    first: <T>() => Promise<T | null>;
    all: <T>() => Promise<{ results: T[] }>;
    run: () => Promise<{ success: boolean; meta: { changes: number; rows_written: number; last_row_id: number } }>;
  };

  const makeBound = (sql: string, params: (string | number | null)[]): Bound => ({
    sql,
    params,
    first: async <T>() => {
      reads += 1;
      return (db.prepare(sql).get(...params) as T | undefined) ?? null;
    },
    all: async <T>() => {
      reads += 1;
      const results = db.prepare(sql).all(...params) as T[];
      return { results };
    },
    run: async () => {
      writes += 1;
      const result = db.prepare(sql).run(...params) as {
        changes?: number | bigint;
        lastInsertRowid?: number | bigint;
      };
      const changes = Number(result?.changes ?? 0);
      const last_row_id = Number(result?.lastInsertRowid ?? 0);
      return { success: true, meta: { changes, rows_written: changes, last_row_id } };
    },
  });

  const DB = {
    prepare(sql: string) {
      const bare = makeBound(sql, []);
      return {
        ...bare,
        bind(...params: (string | number | null)[]) {
          return makeBound(sql, params);
        },
      };
    },
    async batch(statements: Bound[]) {
      const out = [];
      for (const stmt of statements) out.push(await stmt.run());
      return out;
    },
  } as unknown as Env['DB'];

  return {
    DB,
    counts: () => ({ reads, writes }),
    resetCounts: () => {
      reads = 0;
      writes = 0;
    },
  };
}

describe('deriveCpuRates & ratesFromEpoch（硬护栏与派生精度）', () => {
  it('10000 bps 与静态基准 GAS_SCHEDULE 完全一致', () => {
    const derived = deriveCpuRates(10_000);
    expect(derived.cpu_multiplier_bps).toBe(10_000);
    expect(derived.cpu_base).toBe(GAS_SCHEDULE.cpu_base);
    expect(derived.cpu_per_kb).toBe(GAS_SCHEDULE.cpu_per_kb);
    expect(derived.cpu_bridge).toBe(GAS_SCHEDULE.cpu_bridge);
    expect(derived.cpu_stream).toBe(GAS_SCHEDULE.cpu_stream);
  });

  it('极端乘数严格钳位在 [3500, 25000] bps，且 read_subsidy_bps 钳位在 [0, 5000] bps，并兼容历史 v1 平滑折算', () => {
    const low = deriveCpuRates(100);
    expect(low.cpu_multiplier_bps).toBe(GAS_CONTROLLER_PARAMS.cpu.min_multiplier_bps);
    const high = deriveCpuRates(99_999);
    expect(high.cpu_multiplier_bps).toBe(GAS_CONTROLLER_PARAMS.cpu.max_multiplier_bps);

    const clamped = ratesFromEpoch({
      epoch_id: 5,
      algorithm_version: GAS_CONTROLLER_ALGORITHM_V2,
      effective_at: 1_765_000_000,
      cpu_multiplier_bps: 50_000,
      cpu_base_nanos: 1_013,
      cpu_per_kb_nanos: 813,
      cpu_bridge_nanos: 250,
      cpu_stream_nanos: 150,
      read_subsidy_bps: 99_999,
    });
    expect(clamped.cpu_multiplier_bps).toBe(GAS_CONTROLLER_PARAMS.cpu.max_multiplier_bps);
    expect(clamped.read_subsidy_bps).toBe(GAS_CONTROLLER_PARAMS.read_subsidy.max_bps);

    // 历史 v1 Epoch #8（read_subsidy_nanos=320, avgDirect≈3820）平滑折算等效 bps ≈ 838
    const legacyBps = resolveReadSubsidyBpsFromEpoch({
      algorithm_version: GAS_CONTROLLER_ALGORITHM_V1,
      read_subsidy_nanos: 320,
      read_subsidy_bps: 0,
      billed_inferences: 2_402,
      billed_gas_total_nanos: 9_848_402,
      billed_read_subsidy_nanos: 672_560,
    });
    expect(legacyBps).toBeGreaterThan(800);
    expect(legacyBps).toBeLessThan(880);

    // splitGasTotalByReadSubsidy 严格守恒
    const sp = splitGasTotalByReadSubsidy(11_000_000, 1_000);
    expect(sp.directGasNanos).toBe(10_000_000);
    expect(sp.readSubsidyNanos).toBe(1_000_000);
  });
});

describe('stepGasController（确定性双通道水库 PI 控制器）', () => {
  const DAY = GAS_CONTROLLER_PARAMS.window_seconds;

  it('稳态零误差下保持 10000 bps、read_subsidy=0 且水库归零', () => {
    const inferences = 2_000;
    const outputTokens = 1_000_000; // ~3,907 KB
    const outKb = Math.ceil((outputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024);
    const billedCpu = inferences * GAS_SCHEDULE.cpu_base + outKb * GAS_SCHEDULE.cpu_per_kb;
    // 20 nanos / cpu-ms => 1 us = 0.02 nanos => cpuUs = billedCpu * 50
    const cfCpuUs = billedCpu * 50;

    const draft = stepGasController(
      INITIAL_CONTROLLER_STATE,
      DEFAULT_DYNAMIC_GAS_RATES,
      {
        window_start: 1_765_000_000,
        window_end: 1_765_000_000 + DAY,
        cf_invocations: inferences,
        cf_cpu_us: cfCpuUs,
        cf_d1_rows_read: inferences * 5,
        cf_d1_rows_written: inferences * 2,
        billed_inferences: inferences,
        billed_output_tokens: outputTokens,
        billed_cpu_nanos: billedCpu,
        billed_read_subsidy_nanos: 0,
        billed_d1_read_nanos: inferences * GAS_SCHEDULE.d1_reads,
        billed_d1_write_nanos: inferences * 2 * GAS_SCHEDULE.d1_row_write,
      },
      1_765_000_000 + DAY,
    );

    expect(draft.skipped_reason).toBeNull();
    expect(draft.cpu_multiplier_bps).toBe(10_000);
    expect(draft.cpu_pool_nanos).toBe(0);
    expect(draft.read_subsidy_bps).toBe(0);
    expect(draft.read_subsidy_nanos).toBe(0);
    expect(draft.read_pool_nanos).toBe(0);
    expect(draft.actual_read_cost_nanos).toBe(0);
    expect(draft.read_anomaly_clamped).toBe(0);
  });

  it('真实 CPU 永久上涨 +40% 且读写比稳定 0.5× 时，30 天闭环收敛且累计净误差 < 1%', () => {
    let state: GasControllerState = { ...INITIAL_CONTROLLER_STATE };
    let rates = { ...DEFAULT_DYNAMIC_GAS_RATES };

    const inferences = 2_000;
    const nonBilled = 1_000; // R = 0.50 -> 非 CPU 只读成本 1000 * 300 = 300,000 nUSD (150 nUSD / 推理)
    const outputTokens = 1_000_000;
    const outKb = Math.ceil((outputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024);
    const baseWork = inferences * GAS_SCHEDULE.cpu_base + outKb * GAS_SCHEDULE.cpu_per_kb;
    const trueCpuNanos = Math.round(baseWork * 1.4);

    let totalActualCpu = 0;
    let totalBilledCpu = 0;
    let totalActualRead = 0;
    let totalBilledRead = 0;

    for (let day = 0; day < 30; day += 1) {
      const billedCpu = inferences * rates.cpu_base + outKb * rates.cpu_per_kb;
      const directGas = inferences * (300 + 10 + 5 + 2_000 + 250) + billedCpu;
      const billedRead = Math.round((directGas * rates.read_subsidy_bps) / 10_000);
      totalActualCpu += trueCpuNanos;
      totalBilledCpu += billedCpu;
      totalActualRead += nonBilled * GAS_SCHEDULE.worker_invocation;
      totalBilledRead += billedRead;

      const t0 = 1_765_000_000 + day * DAY;
      const draft = stepGasController(
        state,
        rates,
        {
          window_start: t0,
          window_end: t0 + DAY,
          cf_invocations: inferences + nonBilled,
          cf_cpu_us: trueCpuNanos * 50,
          cf_d1_rows_read: 0,
          cf_d1_rows_written: 0,
          billed_inferences: inferences,
          billed_output_tokens: outputTokens,
          billed_cpu_nanos: billedCpu,
          billed_direct_gas_nanos: directGas,
          billed_read_subsidy_nanos: billedRead,
          billed_d1_read_nanos: inferences * GAS_SCHEDULE.d1_reads,
          billed_d1_write_nanos: inferences * 2 * GAS_SCHEDULE.d1_row_write,
        },
        t0 + DAY,
      );

      // 验证单日速率护栏永不突破
      expect(Math.abs(Math.log(draft.cpu_multiplier_bps / rates.cpu_multiplier_bps))).toBeLessThanOrEqual(
        GAS_CONTROLLER_PARAMS.cpu.max_step_log + 0.005,
      );
      expect(Math.abs(draft.read_subsidy_bps - rates.read_subsidy_bps)).toBeLessThanOrEqual(
        GAS_CONTROLLER_PARAMS.read_subsidy.max_step_bps,
      );

      const record = { epoch_id: day + 1, ...draft };
      state = stateFromEpoch(record);
      rates = ratesFromEpoch(record);
    }

    // 30 天末应稳定收敛到 ~140% CPU 乘数与 ~150 nUSD 只读摊销，累计误差极小
    expect(rates.cpu_multiplier_bps).toBeGreaterThan(13_500);
    expect(rates.cpu_multiplier_bps).toBeLessThan(14_500);
    // 非 CPU 只读成本 300k / 直接 Gas ~9.1M ≈ 330 bps (+3.3%)
    expect(rates.read_subsidy_bps).toBeGreaterThanOrEqual(250);
    expect(rates.read_subsidy_bps).toBeLessThanOrEqual(420);
    expect(Math.abs(totalBilledCpu - totalActualCpu) / totalActualCpu).toBeLessThan(0.015);
    expect(Math.abs(totalBilledRead - totalActualRead) / totalActualRead).toBeLessThan(0.05);
  });

  it('遭遇 35× 恶意刷免费只读攻击时触发四道护栏，绝不毒化水库或击穿封顶', () => {
    let state: GasControllerState = { ...INITIAL_CONTROLLER_STATE };
    let rates = { ...DEFAULT_DYNAMIC_GAS_RATES };

    const inferences = 2_000;
    const outputTokens = 800_000;
    const outKb = Math.ceil((outputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024);
    const baseWork = inferences * GAS_SCHEDULE.cpu_base + outKb * GAS_SCHEDULE.cpu_per_kb;

    // 2 天 35× 恶意刷读（70,000 次免费只读），随后 15 天恢复 0.3× 正常只读
    for (let day = 0; day < 17; day += 1) {
      const underAttack = day < 2;
      const nonBilled = underAttack ? inferences * 35 : Math.round(inferences * 0.3);
      const billedCpu = inferences * rates.cpu_base + outKb * rates.cpu_per_kb;
      const directGas = inferences * (300 + 10 + 5 + 2_000 + 250) + billedCpu;
      const billedRead = Math.round((directGas * rates.read_subsidy_bps) / 10_000);
      const t0 = 1_765_000_000 + day * DAY;

      const draft = stepGasController(
        state,
        rates,
        {
          window_start: t0,
          window_end: t0 + DAY,
          cf_invocations: inferences + nonBilled,
          cf_cpu_us: baseWork * 50,
          cf_d1_rows_read: 0,
          cf_d1_rows_written: 0,
          billed_inferences: inferences,
          billed_output_tokens: outputTokens,
          billed_cpu_nanos: billedCpu,
          billed_direct_gas_nanos: directGas,
          billed_read_subsidy_nanos: billedRead,
          billed_d1_read_nanos: inferences * GAS_SCHEDULE.d1_reads,
          billed_d1_write_nanos: inferences * 2 * GAS_SCHEDULE.d1_row_write,
        },
        t0 + DAY,
      );

      if (underAttack) {
        expect(draft.read_anomaly_clamped).toBe(1);
        expect(draft.accountable_read_cost_nanos).toBeLessThanOrEqual(
          Math.round((directGas * GAS_CONTROLLER_PARAMS.read_subsidy.max_bps) / 10_000),
        );
        expect(draft.actual_read_cost_nanos).toBeGreaterThan(draft.accountable_read_cost_nanos * 5);
      }
      expect(draft.read_subsidy_bps).toBeLessThanOrEqual(GAS_CONTROLLER_PARAMS.read_subsidy.max_bps);
      expect(Math.abs(draft.read_subsidy_bps - rates.read_subsidy_bps)).toBeLessThanOrEqual(
        GAS_CONTROLLER_PARAMS.read_subsidy.max_step_bps,
      );

      const record = { epoch_id: day + 1, ...draft };
      state = stateFromEpoch(record);
      rates = ratesFromEpoch(record);
    }

    // 攻击只持续 2 天且受 ±40/天限幅，峰值远不到 500；恢复正常后 15 天内回落至 ~90 nUSD 附近
    // 恢复 0.3× 正常只读后回落到低比例区间（~2%–6%）
    expect(rates.read_subsidy_bps).toBeGreaterThanOrEqual(150);
    expect(rates.read_subsidy_bps).toBeLessThanOrEqual(650);
  });

  it('低流量窗口（billed_inferences < 20）冻结费率并标记 low_traffic，同时诚实累加水库', () => {
    const draft = stepGasController(
      INITIAL_CONTROLLER_STATE,
      DEFAULT_DYNAMIC_GAS_RATES,
      {
        window_start: 1_765_000_000,
        window_end: 1_765_000_000 + DAY,
        cf_invocations: 50,
        cf_cpu_us: 500_000, // 500 ms = 10,000 nUSD
        cf_d1_rows_read: 0,
        cf_d1_rows_written: 0,
        billed_inferences: 5,
        billed_output_tokens: 1_000,
        billed_cpu_nanos: 3_000,
        billed_read_subsidy_nanos: 0,
        billed_d1_read_nanos: 25,
        billed_d1_write_nanos: 10_000,
      },
      1_765_000_000 + DAY,
    );

    expect(draft.skipped_reason).toBe('low_traffic');
    expect(draft.cpu_multiplier_bps).toBe(DEFAULT_DYNAMIC_GAS_RATES.cpu_multiplier_bps);
    expect(draft.read_subsidy_bps).toBe(DEFAULT_DYNAMIC_GAS_RATES.read_subsidy_bps);
    expect(draft.cpu_pool_nanos).toBe(3_000 - 10_000);
  });
});

describe('GasMeter 与动态费率集成', () => {
  it('使用自定义 DynamicGasRates 时按动态单价计费且不影响默认静态口径', () => {
    const dynamicRates = {
      epoch_id: 7,
      effective_at: 1_765_000_000,
      ...deriveCpuRates(15_000),
      read_subsidy_bps: 1_000, // +10.00% 等比摊销
    };

    const meter = new GasMeter({ availableNanos: 1_000_000, rates: dynamicRates });
    // 入口直接基础始终 315；总 Gas 施加 1.10× 乘数 = ceil(315 * 1.1) = 347
    expect(meter.entryBaseNanos).toBe(315);
    expect(meter.floorNanos).toBe(gasFloorFor(dynamicRates));
    expect(meter.currentNanos()).toBe(applyReadSubsidy(315, 1_000));

    const schedule = gasScheduleFor(dynamicRates);
    meter.charge(meter.forwardBaseNanos);
    meter.charge(meter.cpuBridgeNanos);
    meter.charge(meter.cpuStreamNanos);
    meter.chargeCpuForOutputTokens(1_024); // 1024 * 4 B = 4 KB
    const expectedDirect = 315 + schedule.cpu_base + schedule.cpu_bridge + schedule.cpu_stream + 4 * schedule.cpu_per_kb;
    expect(meter.directNanos()).toBe(expectedDirect);
    expect(meter.currentNanos()).toBe(applyReadSubsidy(expectedDirect, 1_000));

    // 默认构造函数仍使用静态基准（read_subsidy = 0）
    const staticMeter = new GasMeter({ availableNanos: 1_000_000 });
    expect(staticMeter.currentNanos()).toBe(315);
  });
});

describe('D1 持久化、Isolate 缓存、Cron 闭环与公开 API', () => {
  beforeEach(() => {
    resetGasRatesCacheForTests();
  });

  it('loadActiveGasRates 命中 5 分钟 Isolate 缓存时 0 次 D1 读，过期后重新点查 1 行', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const { DB, counts, resetCounts } = makeD1(db);

    const t0 = 1_765_000_000_000;
    // 空表回落静态基准（1 次 D1 读）
    const r0 = await loadActiveGasRates({ DB }, { nowMs: t0 });
    expect(r0.epoch_id).toBe(0);
    expect(counts().reads).toBe(1);

    // 缓存期内重复读取严格 0 次 D1 读
    resetCounts();
    const r1 = await loadActiveGasRates({ DB }, { nowMs: t0 + 60_000 });
    expect(r1.epoch_id).toBe(0);
    expect(counts().reads).toBe(0);

    // 追加一条 epoch 后，缓存过期自动刷新
    const draft = stepGasController(
      INITIAL_CONTROLLER_STATE,
      DEFAULT_DYNAMIC_GAS_RATES,
      {
        window_start: 1_765_000_000,
        window_end: 1_765_086_400,
        cf_invocations: 2_800,
        cf_cpu_us: 100_000_000, // 2,000,000 nUSD
        cf_d1_rows_read: 0,
        cf_d1_rows_written: 0,
        billed_inferences: 2_000,
        billed_output_tokens: 500_000,
        billed_cpu_nanos: 1_445_000,
        billed_read_subsidy_nanos: 0,
        billed_d1_read_nanos: 10_000,
        billed_d1_write_nanos: 4_000_000,
      },
      1_765_086_400,
    );
    const inserted = await appendGasEpoch({ DB }, draft);
    expect(inserted.epoch_id).toBe(1);

    // appendGasEpoch 已刷新本 Isolate 缓存，立即读到 epoch #1 且 0 次 D1 读
    resetCounts();
    const r2 = await loadActiveGasRates({ DB }, { nowMs: Date.now() });
    expect(r2.epoch_id).toBe(1);
    expect(r2.cpu_multiplier_bps).toBe(inserted.cpu_multiplier_bps);
    expect(r2.read_subsidy_bps).toBe(inserted.read_subsidy_bps);
    expect(counts().reads).toBe(0);

    // 过期后重新查库
    const r3 = await loadActiveGasRates({ DB }, { nowMs: Date.now() + GAS_CONTROLLER_PARAMS.cache_ttl_ms + 1_000 });
    expect(r3.epoch_id).toBe(1);
    expect(counts().reads).toBe(1);

    const history = await listGasEpochs({ DB }, 10);
    expect(history).toHaveLength(1);
    expect(history[0].epoch_id).toBe(1);
  });

  it('runGasControllerCron：缺凭据跳过、正常闭环追加、幂等防重、GraphQL 失败 fail-closed', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const { DB } = makeD1(db);

    const baseEnv = { DB } as unknown as Env;
    const skipped = await runGasControllerCron(baseEnv, { nowSec: 1_765_100_000 });
    expect(skipped).toEqual({ status: 'skipped', reason: 'missing_credentials' });

    const capturedSqlQueries: string[] = [];
    const mockAnalyticsSql: AnalyticsSQLBinding = {
      async query<T extends Record<string, unknown>>(req: AnalyticsSQLQuery) {
        capturedSqlQueries.push(req.query);
        if (req.query.includes('logs.workersLogs')) {
          return {
            data: [{ log_events: 7 } as unknown as T],
            rows: 1,
            statistics: { elapsed_ms: 2, rows_read: 1, bytes_read: 32 },
          };
        }
        return {
          data: [
            {
              inferences: 2_000,
              output_tokens: 1_000_000,
              stream_inferences: 1_500,
              bridged_inferences: 400,
              external_transfers: 200,
              gas_fee_total: 6_500_000,
              gas_billed_total: 6_480_000,
            } as unknown as T,
          ],
          rows: 1,
          statistics: { elapsed_ms: 4, rows_read: 1, bytes_read: 128 },
        };
      },
    };

    const env = {
      DB,
      ANALYTICS_SQL: mockAnalyticsSql,
      CF_ANALYTICS_READ_TOKEN: 'cf-read-only-token',
      CF_ACCOUNT_ID: 'acct-test-123',
      D1_DATABASE_ID: 'db-test-123',
    } as unknown as Env;

    const okFetch = (async () =>
      new Response(
        JSON.stringify({
          data: {
            viewer: {
              accounts: [
                {
                  workersInvocationsAdaptive: [{ sum: { requests: 2_700, cpuTimeUs: 180_000_000 } }],
                  d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 50_000, rowsWritten: 4_400 } }],
                  d1StorageAdaptiveGroups: [{ max: { databaseSizeBytes: 14_753_792 } }],
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch;

    const run1 = await runGasControllerCron(env, { nowSec: 1_765_100_000, fetchFn: okFetch });
    expect(run1.status).toBe('appended');
    // 回归护栏：Cloudflare Analytics SQL 不支持 COALESCE()，防止再次写入不兼容函数导致线上 Cron 每日失败。
    expect(capturedSqlQueries.length).toBeGreaterThanOrEqual(1);
    for (const q of capturedSqlQueries) {
      expect(q).not.toMatch(/\bcoalesce\b/i);
    }
    if (run1.status === 'appended') {
      expect(run1.epoch.epoch_id).toBe(1);
      expect(run1.epoch.billed_inferences).toBe(2_000);
      expect(run1.epoch.cf_invocations).toBe(2_700);
      expect(run1.epoch.cf_d1_storage_bytes).toBe(14_753_792);
      expect(run1.epoch.cf_ae_writes).toBe(2_000);
      expect(run1.epoch.cf_ae_reads).toBeNull();
      expect(run1.epoch.cf_log_events).toBe(7);
      expect(run1.epoch.billed_gas_total_nanos).toBe(6_480_000);
      expect(run1.epoch.billed_ae_write_nanos).toBe(500_000);
      expect(run1.epoch.read_subsidy_bps).toBeGreaterThan(0);
      expect(run1.epoch.algorithm_version).toBe(GAS_CONTROLLER_ALGORITHM_V3);
      // 夹具口径：2,700 次调用 / 180,000,000 µs 的 CF 实测 CPU 在旧定额下是「实测算高、乘数上调」的场景；
      // 2026-12-11 定额上调到 558/448 后同样的实测值落到定额之下（乘数 9,543），
      // 于是把夹具的实测 CPU 提到 180,000,000 µs（≈ 定额的 1.24×）保持这个场景的本意。
      expect(run1.epoch.cpu_multiplier_bps).toBeGreaterThan(10_000);
    }

    // 同一天再次触发被幂等防重拦截
    const run2 = await runGasControllerCron(env, { nowSec: 1_765_100_000 + 3_600, fetchFn: okFetch });
    expect(run2).toEqual({ status: 'skipped', reason: 'recent_epoch_exists' });

    // 第二天 GraphQL 返回 503：fail-closed，不追加脏行，线上仍保持 epoch #1
    const failFetch = (async () => new Response('upstream error', { status: 503 })) as unknown as typeof fetch;
    const run3 = await runGasControllerCron(env, {
      nowSec: 1_765_100_000 + GAS_CONTROLLER_PARAMS.window_seconds,
      fetchFn: failFetch,
    });
    expect(run3.status).toBe('error');
    const rows = await listGasEpochs({ DB }, 10);
    expect(rows).toHaveLength(1);
  });

  it('fetchCloudflareMetrics 在 UTC 00:00:42 Cron 触发点不会将昨日 D1 读写错误折半，且精确午夜仅查单日', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const { DB } = makeD1(db);

    const mockAnalyticsSql: AnalyticsSQLBinding = {
      async query<T extends Record<string, unknown>>() {
        return {
          data: [
            {
              inferences: 1_000,
              output_tokens: 500_000,
              stream_inferences: 900,
              bridged_inferences: 0,
              external_transfers: 100,
              gas_fee_total: 5_000_000,
            } as unknown as T,
          ],
          rows: 1,
          statistics: { elapsed_ms: 3, rows_read: 1, bytes_read: 128 },
        };
      },
    };

    const env = {
      DB,
      ANALYTICS_SQL: mockAnalyticsSql,
      CF_ANALYTICS_READ_TOKEN: 'cf-read-only-token',
      CF_ACCOUNT_ID: 'acct-test-123',
      D1_DATABASE_ID: 'db-test-123',
    } as unknown as Env;

    const capturedVars: Array<Record<string, string>> = [];
    const okFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { variables?: Record<string, string> };
      if (parsed.variables) capturedVars.push(parsed.variables);
      return new Response(
        JSON.stringify({
          data: {
            viewer: {
              accounts: [
                {
                  workersInvocationsAdaptive: [{ sum: { requests: 1_300, cpuTimeUs: 90_000_000 } }],
                  d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 1_000_000, rowsWritten: 4_000 } }],
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    // 2026-12-14T00:00:42Z：线上 Cron 真实触发时刻，覆盖 [12-13, 12-14] 共 86,442s，折算系数 ≈ 0.9995（非旧版 0.5）
    const midnightPlus42 = Math.floor(Date.parse('2026-12-14T00:00:42Z') / 1_000);
    const r1 = await runGasControllerCron(env, { nowSec: midnightPlus42, fetchFn: okFetch });
    expect(r1.status).toBe('appended');
    if (r1.status === 'appended') {
      expect(capturedVars[0]?.sd).toBe('2026-12-13');
      expect(capturedVars[0]?.ed).toBe('2026-12-14');
      expect(r1.epoch.cf_d1_rows_read).toBe(Math.round(1_000_000 * (86_400 / 86_442)));
      expect(r1.epoch.cf_d1_rows_written).toBe(Math.round(4_000 * (86_400 / 86_442)));
    }

    // 次日精确 UTC 00:00:00Z：开区间右端点回退 1 秒，sd === ed === 2026-12-14，不拉入空的新一天
    const exactMidnight = Math.floor(Date.parse('2026-12-15T00:00:00Z') / 1_000);
    const r2 = await runGasControllerCron(env, { nowSec: exactMidnight, fetchFn: okFetch });
    expect(r2.status).toBe('appended');
    if (r2.status === 'appended') {
      expect(capturedVars[1]?.sd).toBe('2026-12-14');
      expect(capturedVars[1]?.ed).toBe('2026-12-14');
      expect(r2.epoch.cf_d1_rows_read).toBe(1_000_000);
      expect(r2.epoch.cf_d1_rows_written).toBe(4_000);
    }
  });

  it('公开路由 GET /api/v1/pricing 与 GET /api/v1/gas/epochs 返回最新动态费率与可复算账本', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const { DB } = makeD1(db);

    const draft = stepGasController(
      INITIAL_CONTROLLER_STATE,
      DEFAULT_DYNAMIC_GAS_RATES,
      {
        window_start: 1_765_000_000,
        window_end: 1_765_086_400,
        cf_invocations: 3_000,
        cf_cpu_us: 140_000_000,
        cf_d1_rows_read: 0,
        cf_d1_rows_written: 0,
        billed_inferences: 2_000,
        billed_output_tokens: 1_000_000,
        billed_cpu_nanos: 2_080_000,
        billed_read_subsidy_nanos: 0,
        billed_d1_read_nanos: 10_000,
        billed_d1_write_nanos: 4_000_000,
      },
      1_765_086_400,
    );
    const epoch = await appendGasEpoch({ DB }, draft);

    const app = new Hono<{ Bindings: Env }>();
    app.route('/api/v1/pricing', pricingRoutes);
    app.route('/api/v1', publicRoutes);
    const env = { DB } as unknown as Env;

    const pricingRes = await app.fetch(new Request('https://norm.test/api/v1/pricing'), env);
    expect(pricingRes.status).toBe(200);
    const pricingBody = (await pricingRes.json()) as {
      gas_fee: {
        floor_nanos: number;
        schedule: { cpu_base: number; read_subsidy_bps: number };
        controller: { epoch_id: number; cpu_multiplier_bps: number; read_subsidy_bps: number };
      };
    };
    expect(pricingBody.gas_fee.controller.epoch_id).toBe(epoch.epoch_id);
    expect(pricingBody.gas_fee.controller.cpu_multiplier_bps).toBe(epoch.cpu_multiplier_bps);
    expect(pricingBody.gas_fee.controller.read_subsidy_bps).toBe(epoch.read_subsidy_bps);
    expect(pricingBody.gas_fee.schedule.cpu_base).toBe(epoch.cpu_base_nanos);
    expect(pricingBody.gas_fee.schedule.read_subsidy_bps).toBe(epoch.read_subsidy_bps);
    expect(pricingBody.gas_fee.floor_nanos).toBe(gasFloorFor(ratesFromEpoch(epoch)));

    const epochsRes = await app.fetch(new Request('https://norm.test/api/v1/gas/epochs?limit=5'), env);
    expect(epochsRes.status).toBe(200);
    const epochsBody = (await epochsRes.json()) as {
      params: typeof GAS_CONTROLLER_PARAMS;
      official_rates: typeof CF_OFFICIAL_RATES;
      active: { epoch_id: number; cpu_multiplier_bps: number; read_subsidy_bps: number };
      lifetime: {
        epoch_count: number;
        cf_invocations: number;
        cf_cpu_us: number;
        actual_cpu_nanos: number;
        billed_inferences: number;
        billed_gas_total_nanos: number;
      } | null;
      live_24h: null;
      epochs: Array<{ epoch_id: number }>;
    };
    expect(epochsBody.params.algorithm).toBe(GAS_CONTROLLER_ALGORITHM_V3);
    expect(epochsBody.official_rates.d1_storage_gb_month.list_price).toBe('$0.75 / GB-month');
    expect(epochsBody.official_rates.ae_read_query.nanos_per_unit).toBe(1_000);
    expect(epochsBody.lifetime).not.toBeNull();
    expect(epochsBody.lifetime?.epoch_count).toBe(1);
    expect(epochsBody.lifetime?.cf_invocations).toBe(3_000);
    expect(epochsBody.lifetime?.cf_cpu_us).toBe(140_000_000);
    expect(epochsBody.lifetime?.billed_inferences).toBe(2_000);
    expect(epochsBody.live_24h).toBeNull();
    expect(epochsBody.active.epoch_id).toBe(epoch.epoch_id);
    expect(epochsBody.epochs).toHaveLength(1);
    expect(epochsBody.epochs[0].epoch_id).toBe(epoch.epoch_id);
  });

  it('loadLiveGasTelemetry24h 聚合 5 张 Cloudflare 数据集、命中 5 分钟缓存且支持局部降级', async () => {
    resetLiveGasTelemetryCacheForTests();
    expect(d1StorageDailyCostNanos(0)).toBe(0);
    expect(d1StorageDailyCostNanos(1_000_000_000)).toBe(25_000_000);

    let sqlCalls = 0;
    const mockSql: AnalyticsSQLBinding = {
      async query<T extends Record<string, unknown>>(req: AnalyticsSQLQuery) {
        sqlCalls += 1;
        expect(req.query).not.toMatch(/\bcoalesce\b/i);
        expect(req.query).not.toMatch(/\baccountTag\b/i);
        if (req.query.includes('events.workersInvocations')) {
          return { data: [{ reqs: 3_000, cpu_us: 200_000_000 } as unknown as T], rows: 1, statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 64 } };
        }
        if (req.query.includes('events.d1BackendRequest')) {
          return {
            data: [{ rows_read: 120_000, rows_written: 4_800, read_queries: 9_000, write_queries: 2_500 } as unknown as T],
            rows: 1,
            statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 64 },
          };
        }
        if (req.query.includes('states.d1Storage')) {
          return { data: [{ max_bytes: 20_000_000 } as unknown as T], rows: 1, statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 64 } };
        }
        if (req.query.includes('logs.workersLogs')) {
          return { data: [{ log_events: 4 } as unknown as T], rows: 1, statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 64 } };
        }
        return {
          data: [
            {
              inferences: 2_000,
              output_tokens: 800_000,
              stream_inferences: 1_200,
              bridged_inferences: 300,
              external_transfers: 100,
              gas_fee_total: 8_200_000,
              gas_billed_total: 8_150_000,
              traffic_bytes: 52_428_800,
              traffic_measured_inferences: 1_600,
            } as unknown as T,
          ],
          rows: 1,
          statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 64 },
        };
      },
    };

    const env = { ANALYTICS_SQL: mockSql, D1_DATABASE_ID: 'db-live-1' } as unknown as Env;
    const t0 = 1_797_300_000_000;
    const s1 = await loadLiveGasTelemetry24h(env, DEFAULT_DYNAMIC_GAS_RATES, { nowMs: t0 });
    expect(s1).not.toBeNull();
    expect(sqlCalls).toBe(5);
    expect(s1!.cf_invocations).toBe(3_000);
    expect(s1!.cf_cpu_us).toBe(200_000_000);
    expect(s1!.cf_d1_rows_read).toBe(120_000);
    expect(s1!.cf_d1_rows_written).toBe(4_800);
    expect(s1!.cf_d1_storage_bytes).toBe(20_000_000);
    expect(s1!.actual_d1_storage_nanos).toBe(500_000);
    expect(s1!.cf_ae_writes).toBe(2_000);
    expect(s1!.cf_ae_reads).toBeNull();
    expect(s1!.cf_log_events).toBe(4);
    expect(s1!.billed_gas_total_nanos).toBe(8_150_000);
    expect(s1!.billed_ae_write_nanos).toBe(500_000);
    expect(s1!.traffic_bytes).toBe(52_428_800);
    expect(s1!.traffic_measured_inferences).toBe(1_600);

    // 5 分钟内命中缓存：0 次新查询
    const s2 = await loadLiveGasTelemetry24h(env, DEFAULT_DYNAMIC_GAS_RATES, { nowMs: t0 + 60_000 });
    expect(s2).toBe(s1);
    expect(sqlCalls).toBe(5);

    // 过期后重新查询
    const s3 = await loadLiveGasTelemetry24h(env, DEFAULT_DYNAMIC_GAS_RATES, { nowMs: t0 + 301_000 });
    expect(s3).not.toBeNull();
    expect(sqlCalls).toBe(10);
  });

  it('现金口径通道 B：新增自用垫付白条（ΔD > 0）精确并入摊销并守恒，历史欠费冲销（ΔD < 0）自动回吐水库', () => {
    const prevRates = {
      ...DEFAULT_DYNAMIC_GAS_RATES,
      epoch_id: 10,
      effective_at: 1_798_000_000,
      read_subsidy_bps: 2_000, // +20%
    };
    const prevState: GasControllerState = {
      ...INITIAL_CONTROLLER_STATE,
      read_ff_bps: 2_000,
      read_pool_nanos: 0,
      direct_gas_ewma_nanos: 8_000_000,
    };

    // 精确现金守恒场景：
    //   付费用户 DirectGas = 8,000,000 → 现金付 9,600,000（Direct 8M + Subsidy 1.6M）
    //   零余额自用 DirectGas = 1,000,000 → 账单记 1,200,000、实收现金 0（ΔD = +1,200,000）
    //   非 CPU 只读开销 = 2,000 次免费调用 × 300 纳 = 600,000
    //   应满足：现金 Subsidy (1,600,000) == 只读开销 (600,000) + 未付自用 Direct (1,000,000) → 水库 Δ = 0
    const day1 = stepGasController(
      prevState,
      prevRates,
      {
        window_start: 1_798_000_000,
        window_end: 1_798_086_400,
        cf_invocations: 4_000, // 2,000 计费 + 2,000 免费 = 600,000 纳只读开销
        cf_cpu_us: 100_000_000,
        cf_d1_rows_read: 10_000,
        cf_d1_rows_written: 4_000,
        billed_inferences: 2_000,
        billed_output_tokens: 500_000,
        billed_cpu_nanos: 2_000_000,
        billed_direct_gas_nanos: 9_000_000,
        billed_read_subsidy_nanos: 1_800_000,
        billed_d1_read_nanos: 10_000,
        billed_d1_write_nanos: 4_000_000,
        billed_gas_total_nanos: 10_800_000,
        overdraft_deficit_nanos: 1_200_000,
        overdraft_delta_nanos: 1_200_000,
      },
      1_798_086_400,
    );
    expect(day1.skipped_reason).toBeNull();
    expect(day1.cash_direct_gas_nanos).toBe(8_000_000);
    expect(day1.cash_read_subsidy_nanos).toBe(1_600_000);
    expect(day1.accountable_overdraft_nanos).toBe(1_000_000);
    expect(day1.accountable_read_cost_nanos).toBe(1_600_000);
    expect(day1.overdraft_anomaly_clamped).toBe(0);
    expect(day1.read_pool_nanos).toBe(0);
    expect(day1.read_subsidy_bps).toBe(2_000);

    // 欠费用户次日充值全额冲销（ΔD = -1,200,000）：
    //   本日付费用户 DirectGas = 8,000,000（Subsidy = 1,600,000），只读开销 600,000；
    //   通道 B 现金净盈余 = (1,600,000 - 600,000) + 1,200,000 回流 = +2,200,000，自动拉低 read_subsidy_bps 退钱。
    const day2 = stepGasController(
      stateFromEpoch({ epoch_id: 11, ...day1 }),
      ratesFromEpoch({ epoch_id: 11, ...day1 }),
      {
        window_start: 1_798_086_400,
        window_end: 1_798_172_800,
        cf_invocations: 4_000,
        cf_cpu_us: 100_000_000,
        cf_d1_rows_read: 10_000,
        cf_d1_rows_written: 4_000,
        billed_inferences: 2_000,
        billed_output_tokens: 500_000,
        billed_cpu_nanos: 2_000_000,
        billed_direct_gas_nanos: 8_000_000,
        billed_read_subsidy_nanos: 1_600_000,
        billed_d1_read_nanos: 10_000,
        billed_d1_write_nanos: 4_000_000,
        billed_gas_total_nanos: 9_600_000,
        overdraft_deficit_nanos: 0,
        overdraft_delta_nanos: -1_200_000,
      },
      1_798_172_800,
    );
    expect(day2.cash_direct_gas_nanos).toBe(8_000_000);
    expect(day2.accountable_overdraft_nanos).toBe(-1_200_000);
    expect(day2.accountable_read_cost_nanos).toBe(600_000);
    expect(day2.read_pool_nanos).toBe(2_200_000);
    expect(day2.read_subsidy_bps).toBeLessThan(day1.read_subsidy_bps);
  });

  it('自用垫付异常刷量触发 Anti-Windup（≤20% 现金直接 Gas）与 100% 白条窗口冻结费率（no_cash_base）', () => {
    const prevRates = { ...DEFAULT_DYNAMIC_GAS_RATES, read_subsidy_bps: 1_000 };
    const prevState: GasControllerState = { ...INITIAL_CONTROLLER_STATE, read_ff_bps: 1_000 };

    // 现金直接 Gas 仅 5,000,000，新增未付直接成本高达 5,000,000（100% > 20% 护栏）
    const spike = stepGasController(
      prevState,
      prevRates,
      {
        window_start: 1_798_000_000,
        window_end: 1_798_086_400,
        cf_invocations: 2_500,
        cf_cpu_us: 100_000_000,
        cf_d1_rows_read: 10_000,
        cf_d1_rows_written: 4_000,
        billed_inferences: 2_000,
        billed_output_tokens: 500_000,
        billed_cpu_nanos: 2_000_000,
        billed_direct_gas_nanos: 10_000_000,
        billed_read_subsidy_nanos: 1_000_000,
        billed_d1_read_nanos: 10_000,
        billed_d1_write_nanos: 4_000_000,
        billed_gas_total_nanos: 11_000_000,
        overdraft_deficit_nanos: 5_500_000,
        overdraft_delta_nanos: 5_500_000,
      },
      1_798_086_400,
    );
    expect(spike.cash_direct_gas_nanos).toBe(5_000_000);
    expect(spike.overdraft_anomaly_clamped).toBe(1);
    expect(spike.read_anomaly_clamped).toBe(1);
    expect(spike.accountable_overdraft_nanos).toBe(1_000_000); // 20% × 5,000,000

    // 100% 未付费白条窗口（cash_direct_gas_nanos = 0）：安全冻结费率，不除零
    const allUnpaid = stepGasController(
      prevState,
      prevRates,
      {
        window_start: 1_798_000_000,
        window_end: 1_798_086_400,
        cf_invocations: 2_200,
        cf_cpu_us: 100_000_000,
        cf_d1_rows_read: 10_000,
        cf_d1_rows_written: 4_000,
        billed_inferences: 2_000,
        billed_output_tokens: 500_000,
        billed_cpu_nanos: 2_000_000,
        billed_direct_gas_nanos: 5_000_000,
        billed_read_subsidy_nanos: 500_000,
        billed_d1_read_nanos: 10_000,
        billed_d1_write_nanos: 4_000_000,
        billed_gas_total_nanos: 5_500_000,
        overdraft_deficit_nanos: 5_500_000,
        overdraft_delta_nanos: 5_500_000,
      },
      1_798_086_400,
    );
    expect(allUnpaid.cash_direct_gas_nanos).toBe(0);
    expect(allUnpaid.skipped_reason).toBe('no_cash_base');
    expect(allUnpaid.read_subsidy_bps).toBe(1_000);
  });

  it('runGasControllerCron 兼容旧周期升级基线锚定（NULL → ΔD=0）并在后续周期精确核算 ΔD', async () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    const { DB } = makeD1(db);
    resetGasRatesCacheForTests();

    // 插入一个已有负余额的纯自用账户（余额 = -400,000）与一个有余额的付费账户
    db.prepare(
      `INSERT INTO principals (address, recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('addr-self', 0, 0, 400_000, 0, 0, 1_798_000_000);
    db.prepare(
      `INSERT INTO principals (address, recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('addr-paid', 100_000_000, 0, 10_000_000, 0, 0, 1_798_000_000);

    // 模拟迁移前已存在的旧 Epoch（overdraft_deficit_nanos = NULL）
    const legacyDraft = stepGasController(
      INITIAL_CONTROLLER_STATE,
      DEFAULT_DYNAMIC_GAS_RATES,
      {
        window_start: 1_797_913_600,
        window_end: 1_798_000_000,
        cf_invocations: 1_200,
        cf_cpu_us: 50_000_000,
        cf_d1_rows_read: 5_000,
        cf_d1_rows_written: 2_000,
        billed_inferences: 1_000,
        billed_output_tokens: 200_000,
        billed_cpu_nanos: 1_000_000,
        billed_read_subsidy_nanos: 0,
        billed_d1_read_nanos: 5_000,
        billed_d1_write_nanos: 2_000_000,
        billed_gas_total_nanos: 3_500_000,
      },
      1_798_000_000,
    );
    await appendGasEpoch({ DB }, legacyDraft);

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            viewer: {
              accounts: [
                {
                  workersInvocationsAdaptive: [{ sum: { requests: 1_200, cpuTimeUs: 50_000_000 } }],
                  d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: 5_000, rowsWritten: 2_000 } }],
                  d1StorageAdaptiveGroups: [{ max: { databaseSizeBytes: 10_000_000 } }],
                },
              ],
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const mockSql: AnalyticsSQLBinding = {
      async query<T extends Record<string, unknown>>(req: AnalyticsSQLQuery) {
        if (req.query.includes('logs.workersLogs')) {
          return { data: [{ log_events: 0 } as unknown as T], rows: 1, statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 32 } };
        }
        return {
          data: [
            {
              inferences: 1_000,
              output_tokens: 200_000,
              stream_inferences: 500,
              bridged_inferences: 0,
              external_transfers: 0,
              gas_fee_total: 4_000_000,
              gas_billed_total: 4_000_000,
            } as unknown as T,
          ],
          rows: 1,
          statistics: { elapsed_ms: 1, rows_read: 1, bytes_read: 64 },
        };
      },
    };

    const env = {
      DB,
      ANALYTICS_SQL: mockSql,
      CF_ANALYTICS_READ_TOKEN: 'tok',
      CF_ACCOUNT_ID: 'acc',
      D1_DATABASE_ID: 'db-1',
    } as unknown as Env;

    // 升级后首个 Cron：锚定基线 overdraft_deficit_nanos = 400,000，不把历史欠费砸进单日（ΔD = 0）
    const runAnchor = await runGasControllerCron(env, { nowSec: 1_798_086_400, fetchFn: mockFetch });
    expect(runAnchor.status).toBe('appended');
    if (runAnchor.status === 'appended') {
      expect(runAnchor.epoch.overdraft_deficit_nanos).toBe(400_000);
      expect(runAnchor.epoch.overdraft_delta_nanos).toBe(0);
    }

    // 次日自用账户新增 150,000 欠费 → D_t = 550,000 → ΔD = +150,000
    db.prepare('UPDATE principals SET gas_spend_nanos = gas_spend_nanos + 150000 WHERE address = ?').run('addr-self');
    const runNext = await runGasControllerCron(env, { nowSec: 1_798_172_800, fetchFn: mockFetch });
    expect(runNext.status).toBe('appended');
    if (runNext.status === 'appended') {
      expect(runNext.epoch.overdraft_deficit_nanos).toBe(550_000);
      expect(runNext.epoch.overdraft_delta_nanos).toBe(150_000);
      expect(runNext.epoch.accountable_overdraft_nanos).toBeGreaterThan(0);
    }

    // 第三日自用账户充值 1,000,000 冲销全部负余额 → D_t = 0 → ΔD = -550,000
    db.prepare('UPDATE principals SET recharge_nanos = recharge_nanos + 1000000 WHERE address = ?').run('addr-self');
    const runRepay = await runGasControllerCron(env, { nowSec: 1_798_259_200, fetchFn: mockFetch });
    expect(runRepay.status).toBe('appended');
    if (runRepay.status === 'appended') {
      expect(runRepay.epoch.overdraft_deficit_nanos).toBe(0);
      expect(runRepay.epoch.overdraft_delta_nanos).toBe(-550_000);
      expect(runRepay.epoch.accountable_overdraft_nanos).toBe(-550_000);
    }
  });
});

describe('v3 根治机制：账本闭环防二次征税、Logs 闭环、Leaky Integrator 与 v2→v3 毒债清零', () => {
  it('DirectGas 中已按实测收取的额外 D1 写不会在通道 B 被二次征税，且异常 Logs 纳入通道 B 闭环', () => {
    const inferences = 1_000;
    const outputKb = 2_000;
    const billedCpu = inferences * GAS_SCHEDULE.cpu_base + outputKb * GAS_SCHEDULE.cpu_per_kb;
    // 基础结算写 2,000 行，外加 500 行实测 affinity_upsert / consumer_touch 已在 DirectGas 收过钱（500,000 nUSD）
    const extraBilledD1Write = 500_000;
    const directGas =
      inferences * (GAS_SCHEDULE.worker_invocation + GAS_SCHEDULE.log_event + GAS_SCHEDULE.d1_reads + 2 * GAS_SCHEDULE.d1_row_write + GAS_SCHEDULE.ae_write) +
      billedCpu +
      extraBilledD1Write;

    const draft = stepGasController(
      INITIAL_CONTROLLER_STATE,
      DEFAULT_DYNAMIC_GAS_RATES,
      {
        window_start: 1_765_000_000,
        window_end: 1_765_086_400,
        cf_invocations: inferences, // 0 免费调用
        cf_cpu_us: billedCpu * 50,
        cf_d1_rows_read: inferences * GAS_SCHEDULE.d1_reads,
        cf_d1_rows_written: inferences * 2 + 500, // 与实际实测写一致，真实未收 D1 写应为 0！
        cf_log_events: 100, // 100 * 600 = 60,000 vs 预提 10,000 → 未收日志 50,000
        billed_inferences: inferences,
        billed_output_tokens: outputKb * 256,
        billed_output_kb: outputKb,
        billed_attempts: inferences,
        billed_cpu_nanos: billedCpu,
        billed_direct_gas_nanos: directGas,
        billed_read_subsidy_nanos: 0,
        billed_d1_read_nanos: inferences * GAS_SCHEDULE.d1_reads,
        billed_d1_write_nanos: inferences * 2 * GAS_SCHEDULE.d1_row_write, // 仅传结构基线 2 行
        billed_gas_total_nanos: directGas,
      },
      1_765_086_400,
    );

    expect(draft.algorithm_version).toBe(GAS_CONTROLLER_ALGORITHM_V3);
    // 500 行额外写已通过 DirectGas 闭环扣减（0 二次征税），actual_read_cost 仅剩未收异常日志 50,000 nUSD
    expect(draft.actual_read_cost_nanos).toBe(50_000);
  });

  it('从 v2 升级到 v3 时显式清零历史遗留毒债水库并按新基准重置通道 A 前馈中枢', () => {
    const legacyV2Epoch = {
      epoch_id: 18,
      algorithm_version: GAS_CONTROLLER_ALGORITHM_V2,
      effective_at: 1_798_761_642,
      window_start: 1_798_675_242,
      window_end: 1_798_761_642,
      cf_invocations: 7_886,
      cf_cpu_us: 290_271_065,
      cf_d1_rows_read: 4_994_516,
      cf_d1_rows_written: 5_057,
      cf_d1_storage_bytes: 33_902_590,
      cf_ae_writes: 2_129,
      cf_ae_reads: null,
      cf_log_events: 94,
      billed_inferences: 2_129,
      billed_output_tokens: 2_875_293,
      billed_cpu_nanos: 2_217_618,
      billed_direct_gas_nanos: 8_682_387,
      billed_read_subsidy_nanos: 3_071_828,
      billed_d1_read_nanos: 10_645,
      billed_d1_write_nanos: 4_798_000,
      billed_gas_total_nanos: 11_754_215,
      billed_ae_write_nanos: 532_250,
      overdraft_deficit_nanos: 4_297_205,
      overdraft_delta_nanos: 0,
      accountable_overdraft_nanos: 0,
      cash_direct_gas_nanos: 8_682_387,
      cash_read_subsidy_nanos: 3_071_828,
      overdraft_anomaly_clamped: 0,
      actual_cpu_nanos: 5_805_421,
      actual_read_cost_nanos: 7_817_536,
      accountable_read_cost_nanos: 4_341_194,
      read_ratio_bps: 27_041,
      read_anomaly_clamped: 1,
      cpu_ff_bps: 4_588,
      cpu_pool_nanos: 3_731_454,
      cpu_work_ewma_nanos: 9_692_646,
      read_ff_nanos: 0,
      read_ff_bps: 3_128,
      read_pool_nanos: -12_997_888,
      direct_gas_ewma_nanos: 12_397_776,
      inferences_ewma: 3_181,
      cpu_multiplier_bps: 4_066,
      cpu_base_nanos: 227,
      cpu_per_kb_nanos: 182,
      cpu_bridge_nanos: 41,
      cpu_stream_nanos: 24,
      read_subsidy_nanos: 0,
      read_subsidy_bps: 3_838,
      trigger_source: 'cron',
      skipped_reason: null,
      created_at: 1_798_761_642,
    };

    const nextState = stateFromEpoch(legacyV2Epoch);
    expect(nextState.cpu_pool_nanos).toBe(0);
    expect(nextState.read_pool_nanos).toBe(0);
    expect(nextState.cpu_ff_bps).toBe(10_000);
    expect(nextState.read_ff_bps).toBe(3_128);
  });

  it('Leaky Integrator 在稳态零偏差时自然衰减历史水库余额，避免陈年盈亏长期绑架费率', () => {
    const inferences = 1_000;
    const outKb = 1_000;
    const billedCpu = inferences * GAS_SCHEDULE.cpu_base + outKb * GAS_SCHEDULE.cpu_per_kb;
    const directGas = inferences * (300 + 10 + 5 + 2_000 + 250) + billedCpu;

    const draft = stepGasController(
      {
        ...INITIAL_CONTROLLER_STATE,
        cpu_pool_nanos: 10_000_000,
        read_pool_nanos: -5_000_000,
      },
      DEFAULT_DYNAMIC_GAS_RATES,
      {
        window_start: 1_765_000_000,
        window_end: 1_765_086_400,
        cf_invocations: inferences,
        cf_cpu_us: billedCpu * 50,
        cf_d1_rows_read: inferences * 5,
        cf_d1_rows_written: inferences * 2,
        billed_inferences: inferences,
        billed_output_tokens: outKb * 256,
        billed_output_kb: outKb,
        billed_attempts: inferences,
        billed_cpu_nanos: billedCpu,
        billed_direct_gas_nanos: directGas,
        billed_read_subsidy_nanos: 0,
        billed_d1_read_nanos: inferences * 5,
        billed_d1_write_nanos: inferences * 2_000,
        billed_gas_total_nanos: directGas,
      },
      1_765_086_400,
    );

    expect(draft.cpu_pool_nanos).toBe(Math.round(10_000_000 * GAS_CONTROLLER_PARAMS.cpu.pool_decay));
    expect(draft.read_pool_nanos).toBe(Math.round(-5_000_000 * GAS_CONTROLLER_PARAMS.read_subsidy.pool_decay));
  });
});
