/**
 * Cloudflare 项目级物理观测真值与官方列表价单一真源。
 *
 * 解决的问题：
 *   1. 将 Cloudflare Workers Paid 官方超额列表价固化为代码常量（进 `source_sha256`），
 *      与 `/api/v1/gas/epochs` 一并公开，便于用户逐项核对「用量 × 官方单价 = 物理成本」；
 *   2. 在线提供带 5 分钟 Isolate 内存缓存的滚动近 24h 项目级物理观测快照（`live_24h`），
 *      直接复用 Worker 内建 `env.ANALYTICS_SQL` 绑定（零 D1 读、零 D1 写、无需额外 API Token），
 *      覆盖 Workers 调用与 CPU、Workers Logs、D1 行读/行写/存储字节、Analytics Engine 写入点数
 *      与读取口径，并按当前生效动态费率拆解 Norm 账单已收金额，让全链路对账一目了然。
 */
import type { Env } from './env';
import { GAS_OUTPUT_BYTES_PER_TOKEN, GAS_SCHEDULE, type DynamicGasRates } from './gas';
import { nowSeconds } from './ids';

/** Cloudflare Workers Paid 官方列表价（超额边际单价，折合整数纳美元；$1 = 1e9 纳）。 */
export const CF_OFFICIAL_RATES = {
  worker_invocation: {
    list_price: '$0.30 / 1M requests',
    included_monthly: '10M / mo',
    nanos_per_unit: GAS_SCHEDULE.worker_invocation, // 300 nUSD / req
    unit: 'request',
  },
  worker_cpu_ms: {
    list_price: '$0.02 / 1M CPU-ms',
    included_monthly: '30M CPU-ms / mo',
    nanos_per_unit: 20, // 20 nUSD / CPU-ms
    unit: 'cpu_ms',
  },
  worker_log_event: {
    list_price: '$0.60 / 1M events',
    included_monthly: '20M / mo',
    nanos_per_unit: 600, // 600 nUSD / log event
    unit: 'event',
  },
  d1_row_read: {
    list_price: '$0.001 / 1M rows',
    included_monthly: '25B / mo',
    nanos_per_unit: GAS_SCHEDULE.d1_row_read, // 1 nUSD / row
    unit: 'row',
  },
  d1_row_write: {
    list_price: '$1.00 / 1M rows',
    included_monthly: '50M / mo',
    nanos_per_unit: GAS_SCHEDULE.d1_row_write, // 1,000 nUSD / row
    unit: 'row',
  },
  d1_storage_gb_month: {
    list_price: '$0.75 / GB-month',
    included_monthly: '5 GB',
    /** 按 30 天/月折算的日均单价：25,000,000 nUSD / GB-day（0.025 nUSD / B-day）。 */
    nanos_per_gb_day: 25_000_000,
    unit: 'gb_month',
  },
  ae_write: {
    list_price: '$0.25 / 1M data points',
    included_monthly: '10M / mo',
    nanos_per_unit: GAS_SCHEDULE.ae_write, // 250 nUSD / write
    unit: 'data_point',
  },
  ae_read_query: {
    list_price: '$1.00 / 1M queries',
    included_monthly: '1M / mo',
    nanos_per_unit: 1_000, // 1,000 nUSD / query
    unit: 'query',
  },
} as const;

export type CfOfficialRates = typeof CF_OFFICIAL_RATES;

/** 将 D1 存储字节峰值按官方 $0.75 / GB-month（30 天/月）折算为 24h 日均成本（纳美元）。 */
export function d1StorageDailyCostNanos(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.round((bytes / 1_000_000_000) * CF_OFFICIAL_RATES.d1_storage_gb_month.nanos_per_gb_day);
}

export type LiveGasTelemetry24h = {
  window_start: number;
  window_end: number;
  fetched_at: number;
  source: 'analytics_sql';
  /** Cloudflare 项目级物理观测真值（null 表示该表未返回或 Cloudflare 项目级 API 未暴露）。 */
  cf_invocations: number;
  cf_cpu_us: number;
  cf_log_events: number;
  cf_d1_rows_read: number;
  cf_d1_rows_written: number;
  cf_d1_read_queries: number;
  cf_d1_write_queries: number;
  cf_d1_storage_bytes: number;
  cf_ae_writes: number;
  /** Cloudflare 项目级 GraphQL/Analytics SQL 暂未公开 AE SQL 读取次数，诚实返回 null。 */
  cf_ae_reads: number | null;
  /** 窗口内 Norm 推理账单汇总。 */
  billed_inferences: number;
  billed_output_tokens: number;
  stream_inferences: number;
  bridged_inferences: number;
  external_transfers: number;
  /** 近 24h 全站经 Norm 节点的四段实测总流量字节数（AE double20 汇总）。 */
  traffic_bytes: number;
  /** 近 24h 已计量流量请求数（double20 > 0，用于单请求均值计算，避免历史 0 值稀释）。 */
  traffic_measured_inferences: number;
  gas_fee_total_nanos: number;
  billed_gas_total_nanos: number;
  /** 按当前生效动态费率分解的 Norm 账单各付费项已收金额（纳美元）。 */
  billed_worker_invocation_nanos: number;
  billed_log_event_nanos: number;
  billed_cpu_nanos: number;
  billed_direct_gas_nanos: number;
  billed_read_subsidy_nanos: number;
  billed_d1_read_nanos: number;
  billed_d1_write_nanos: number;
  billed_ae_write_nanos: number;
  /** 按官方列表价换算的 Cloudflare 物理成本（纳美元）。 */
  actual_worker_invocation_nanos: number;
  actual_cpu_nanos: number;
  actual_log_event_nanos: number;
  actual_d1_read_nanos: number;
  actual_d1_write_nanos: number;
  actual_d1_storage_nanos: number;
  actual_ae_write_nanos: number;
  actual_total_nanos: number;
  /** 全站当前负余额亏空总额快照 D_t（纳美元；未传 DB 时为 null）。 */
  overdraft_deficit_nanos: number | null;
  /** 相对上一期已落库 Epoch 的负余额净增量 ΔD（纳美元；上期无基线时为 null）。 */
  overdraft_delta_nanos: number | null;
  /** 各子数据集是否查询成功（便于前端诚实标注可用性）。 */
  datasets: {
    workers: boolean;
    d1: boolean;
    d1_storage: boolean;
    ae_writes: boolean;
    logs: boolean;
  };
};

const LIVE_TELEMETRY_TTL_MS = 300_000;

type CachedLiveTelemetry = {
  sql: AnalyticsSQLBinding;
  data: LiveGasTelemetry24h;
  loadedAtMs: number;
};

let cachedLiveTelemetry: CachedLiveTelemetry | null = null;

/** 单测复位实时真值内存缓存。 */
export function resetLiveGasTelemetryCacheForTests(): void {
  cachedLiveTelemetry = null;
}

function nonNegInt(value: unknown): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/**
 * 通过 Worker 内建 `env.ANALYTICS_SQL` 拉取过去 24h 的 Norm 项目级 Cloudflare 物理真值快照。
 *
 * - 命中 5 分钟 Isolate 内存缓存时 0 次外部查询、0 次 D1 读；
 * - 未绑定 `ANALYTICS_SQL`（单测或自部署）时静默返回 `null`；
 * - 5 张数据集并行查询，单表失败不影响其他表，永不拖垮 `/api/v1/gas/epochs`。
 */
export async function loadLiveGasTelemetry24h(
  env: Pick<Env, 'ANALYTICS_SQL' | 'D1_DATABASE_ID'> & Partial<Pick<Env, 'DB'>>,
  activeRates: DynamicGasRates,
  options?: { forceRefresh?: boolean; nowMs?: number; prevEpochOverdraftDeficitNanos?: number | null },
): Promise<LiveGasTelemetry24h | null> {
  const sql = env.ANALYTICS_SQL;
  if (!sql) return null;

  const nowMs = options?.nowMs ?? Date.now();
  if (
    !options?.forceRefresh &&
    cachedLiveTelemetry &&
    cachedLiveTelemetry.sql === sql &&
    nowMs - cachedLiveTelemetry.loadedAtMs < LIVE_TELEMETRY_TTL_MS
  ) {
    return cachedLiveTelemetry.data;
  }

  const windowEnd = Math.floor(nowMs / 1_000) || nowSeconds();
  const windowStart = windowEnd - 86_400;
  const startIso = new Date(windowStart * 1_000).toISOString();
  const endIso = new Date(windowEnd * 1_000).toISOString();
  const dbId = env.D1_DATABASE_ID?.trim() ?? '';

  const [workersRes, d1Res, d1StorageRes, aeRes, logsRes, overdraftRes] = await Promise.allSettled([
    sql.query<{ reqs?: number; cpu_us?: number }>({
      query: `
        SELECT COUNT(*) AS reqs, SUM(cpuTimeUs) AS cpu_us
        FROM events.workersInvocations
        WHERE scriptName = 'norm' AND timestamp >= $start AND timestamp < $end
      `,
      params: { start: startIso, end: endIso },
    }),
    dbId
      ? sql.query<{ rows_read?: number; rows_written?: number; read_queries?: number; write_queries?: number }>({
          query: `
            SELECT
              SUM(rowsRead) AS rows_read,
              SUM(rowsWritten) AS rows_written,
              SUM(readQueries) AS read_queries,
              SUM(writeQueries) AS write_queries
            FROM events.d1BackendRequest
            WHERE databaseId = $db AND timestamp >= $start AND timestamp < $end
          `,
          params: { db: dbId, start: startIso, end: endIso },
        })
      : Promise.resolve({ data: [] as Array<Record<string, number>> }),
    dbId
      ? sql.query<{ max_bytes?: number }>({
          query: `
            SELECT MAX(databaseSizeBytes) AS max_bytes
            FROM states.d1Storage
            WHERE databaseId = $db AND timestamp >= $start
          `,
          params: { db: dbId, start: startIso },
        })
      : Promise.resolve({ data: [] as Array<Record<string, number>> }),
    sql.query<{
      inferences?: number;
      output_tokens?: number;
      output_kb_billed?: number;
      total_attempts?: number;
      stream_inferences?: number;
      bridged_inferences?: number;
      external_transfers?: number;
      gas_fee_total?: number;
      gas_billed_total?: number;
      traffic_bytes?: number;
      traffic_measured_inferences?: number;
    }>({
      query: `
        SELECT
          COUNT(*) AS inferences,
          SUM(double7) AS output_tokens,
          SUM(ceil(double7 * 4.0 / 1024.0)) AS output_kb_billed,
          SUM(double17) AS total_attempts,
          countIf(blob12 = '1') AS stream_inferences,
          countIf(blob13 = '1') AS bridged_inferences,
          countIf(blob11 != 'owned' AND blob11 != '' AND double15 > 0) AS external_transfers,
          SUM(double12) AS gas_fee_total,
          SUM(double13) AS gas_billed_total,
          SUM(double20) AS traffic_bytes,
          countIf(double20 > 0) AS traffic_measured_inferences
        FROM events.analyticsEngine."norm_requests"
        WHERE timestamp >= $start AND timestamp < $end
      `,
      params: { start: startIso, end: endIso },
    }),
    sql.query<{ log_events?: number }>({
      query: `
        SELECT COUNT(*) AS log_events
        FROM logs.workersLogs
        WHERE scriptName = 'norm' AND timestamp >= $start AND timestamp < $end
      `,
      params: { start: startIso, end: endIso },
    }),
    env.DB
      ? env.DB.prepare(
          `SELECT COALESCE(SUM(CASE
             WHEN (recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos) < 0
             THEN -(recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos)
             ELSE 0
           END), 0) AS overdraft_deficit_nanos
           FROM principals`,
        ).first<{ overdraft_deficit_nanos: number }>()
      : Promise.resolve(null),
  ]);

  const workersRow = workersRes.status === 'fulfilled' ? workersRes.value.data?.[0] : undefined;
  const d1Row = d1Res.status === 'fulfilled' ? d1Res.value.data?.[0] : undefined;
  const d1StorageRow = d1StorageRes.status === 'fulfilled' ? d1StorageRes.value.data?.[0] : undefined;
  const aeRow = aeRes.status === 'fulfilled' ? aeRes.value.data?.[0] : undefined;
  const logsRow = logsRes.status === 'fulfilled' ? logsRes.value.data?.[0] : undefined;
  const overdraftDeficitNanos =
    env.DB && overdraftRes.status === 'fulfilled' && overdraftRes.value !== null
      ? nonNegInt(overdraftRes.value.overdraft_deficit_nanos)
      : null;
  const prevOverdraft = options?.prevEpochOverdraftDeficitNanos;
  const overdraftDeltaNanos =
    overdraftDeficitNanos !== null && prevOverdraft !== undefined && prevOverdraft !== null
      ? overdraftDeficitNanos - nonNegInt(prevOverdraft)
      : null;

  const datasets = {
    workers: workersRes.status === 'fulfilled',
    d1: Boolean(dbId) && d1Res.status === 'fulfilled',
    d1_storage: Boolean(dbId) && d1StorageRes.status === 'fulfilled',
    ae_writes: aeRes.status === 'fulfilled',
    logs: logsRes.status === 'fulfilled',
  };

  // 若全部子查询都失败，不缓存空壳，直接返回 null 交由前端回落到历史 Epoch。
  if (!datasets.workers && !datasets.d1 && !datasets.ae_writes) {
    return null;
  }

  const cfInvocations = nonNegInt(workersRow?.reqs);
  const cfCpuUs = nonNegInt(workersRow?.cpu_us);
  const cfLogEvents = nonNegInt(logsRow?.log_events);
  const cfD1RowsRead = nonNegInt(d1Row?.rows_read);
  const cfD1RowsWritten = nonNegInt(d1Row?.rows_written);
  const cfD1ReadQueries = nonNegInt(d1Row?.read_queries);
  const cfD1WriteQueries = nonNegInt(d1Row?.write_queries);
  const cfD1StorageBytes = nonNegInt(d1StorageRow?.max_bytes);
  const billedInferences = nonNegInt(aeRow?.inferences);
  const cfAeWrites = billedInferences;
  const billedOutputTokens = nonNegInt(aeRow?.output_tokens);
  const rawOutputKb = nonNegInt(aeRow?.output_kb_billed);
  const outputKbBilled = rawOutputKb > 0 ? rawOutputKb : Math.ceil((billedOutputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024);
  const rawAttempts = nonNegInt(aeRow?.total_attempts);
  const totalAttempts = rawAttempts > 0 ? rawAttempts : billedInferences;
  const streamInferences = nonNegInt(aeRow?.stream_inferences);
  const bridgedInferences = nonNegInt(aeRow?.bridged_inferences);
  const externalTransfers = nonNegInt(aeRow?.external_transfers);
  const trafficBytes = nonNegInt(aeRow?.traffic_bytes);
  const trafficMeasuredInferences = nonNegInt(aeRow?.traffic_measured_inferences);
  const gasFeeTotalNanos = nonNegInt(aeRow?.gas_fee_total);
  const billedGasTotalNanos = nonNegInt(aeRow?.gas_billed_total);

  const billedWorkerInvocationNanos = billedInferences * GAS_SCHEDULE.worker_invocation;
  const billedLogEventNanos = billedInferences * GAS_SCHEDULE.log_event;
  const billedCpuNanos =
    totalAttempts * activeRates.cpu_base +
    outputKbBilled * activeRates.cpu_per_kb +
    streamInferences * activeRates.cpu_stream +
    bridgedInferences * activeRates.cpu_bridge;
  const billedD1ReadNanos = billedInferences * GAS_SCHEDULE.d1_reads;
  const baseBilledD1WriteNanos = (billedInferences * 2 + externalTransfers) * GAS_SCHEDULE.d1_row_write;
  const billedAeWriteNanos = billedInferences * GAS_SCHEDULE.ae_write;
  const componentDirectGasNanos =
    billedWorkerInvocationNanos +
    billedLogEventNanos +
    billedCpuNanos +
    billedD1ReadNanos +
    baseBilledD1WriteNanos +
    billedAeWriteNanos;
  const safeReadBps = Math.max(0, Math.round(activeRates.read_subsidy_bps));
  const billedDirectGasNanos =
    billedGasTotalNanos > 0
      ? Math.round((billedGasTotalNanos * 10_000) / (10_000 + safeReadBps))
      : componentDirectGasNanos;
  const billedReadSubsidyNanos =
    billedGasTotalNanos > 0
      ? Math.max(0, billedGasTotalNanos - billedDirectGasNanos)
      : Math.round((componentDirectGasNanos * safeReadBps) / 10_000);
  // 将 DirectGas 中已按实测收取的额外 D1 写（consumer_touch / affinity_upsert / consumer_budget 等）归入已收写费，避免对账虚报未收。
  const extraBilledDirect = Math.max(0, billedDirectGasNanos - componentDirectGasNanos);
  const billedD1WriteNanos = baseBilledD1WriteNanos + extraBilledDirect;

  const actualWorkerInvocationNanos = cfInvocations * CF_OFFICIAL_RATES.worker_invocation.nanos_per_unit;
  const actualCpuNanos = Math.round((cfCpuUs / 1_000) * CF_OFFICIAL_RATES.worker_cpu_ms.nanos_per_unit);
  const actualLogEventNanos = cfLogEvents * CF_OFFICIAL_RATES.worker_log_event.nanos_per_unit;
  const actualD1ReadNanos = cfD1RowsRead * CF_OFFICIAL_RATES.d1_row_read.nanos_per_unit;
  const actualD1WriteNanos = cfD1RowsWritten * CF_OFFICIAL_RATES.d1_row_write.nanos_per_unit;
  const actualD1StorageNanos = d1StorageDailyCostNanos(cfD1StorageBytes);
  const actualAeWriteNanos = cfAeWrites * CF_OFFICIAL_RATES.ae_write.nanos_per_unit;
  const actualTotalNanos =
    actualWorkerInvocationNanos +
    actualCpuNanos +
    actualLogEventNanos +
    actualD1ReadNanos +
    actualD1WriteNanos +
    actualD1StorageNanos +
    actualAeWriteNanos;

  const snapshot: LiveGasTelemetry24h = {
    window_start: windowStart,
    window_end: windowEnd,
    fetched_at: windowEnd,
    source: 'analytics_sql',
    cf_invocations: cfInvocations,
    cf_cpu_us: cfCpuUs,
    cf_log_events: cfLogEvents,
    cf_d1_rows_read: cfD1RowsRead,
    cf_d1_rows_written: cfD1RowsWritten,
    cf_d1_read_queries: cfD1ReadQueries,
    cf_d1_write_queries: cfD1WriteQueries,
    cf_d1_storage_bytes: cfD1StorageBytes,
    cf_ae_writes: cfAeWrites,
    cf_ae_reads: null,
    billed_inferences: billedInferences,
    billed_output_tokens: billedOutputTokens,
    stream_inferences: streamInferences,
    bridged_inferences: bridgedInferences,
    external_transfers: externalTransfers,
    traffic_bytes: trafficBytes,
    traffic_measured_inferences: trafficMeasuredInferences,
    gas_fee_total_nanos: gasFeeTotalNanos,
    billed_gas_total_nanos: billedGasTotalNanos,
    billed_worker_invocation_nanos: billedWorkerInvocationNanos,
    billed_log_event_nanos: billedLogEventNanos,
    billed_cpu_nanos: billedCpuNanos,
    billed_direct_gas_nanos: billedDirectGasNanos,
    billed_read_subsidy_nanos: billedReadSubsidyNanos,
    billed_d1_read_nanos: billedD1ReadNanos,
    billed_d1_write_nanos: billedD1WriteNanos,
    billed_ae_write_nanos: billedAeWriteNanos,
    actual_worker_invocation_nanos: actualWorkerInvocationNanos,
    actual_cpu_nanos: actualCpuNanos,
    actual_log_event_nanos: actualLogEventNanos,
    actual_d1_read_nanos: actualD1ReadNanos,
    actual_d1_write_nanos: actualD1WriteNanos,
    actual_d1_storage_nanos: actualD1StorageNanos,
    actual_ae_write_nanos: actualAeWriteNanos,
    actual_total_nanos: actualTotalNanos,
    overdraft_deficit_nanos: overdraftDeficitNanos,
    overdraft_delta_nanos: overdraftDeltaNanos,
    datasets,
  };

  cachedLiveTelemetry = { sql, data: snapshot, loadedAtMs: nowMs };
  return snapshot;
}
