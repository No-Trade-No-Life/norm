import type { CfOfficialRates, GasEpoch, GasLifetimeSummary, LiveGasTelemetry24h } from '../types';

/** 与 src/gas-telemetry.ts 同源的 Cloudflare Workers Paid 官方超额列表价（兜底缺省）。 */
export const DEFAULT_CF_OFFICIAL_RATES: CfOfficialRates = {
  worker_invocation: { list_price: '$0.30 / 1M requests', included_monthly: '10M / mo', nanos_per_unit: 300, unit: 'request' },
  worker_cpu_ms: { list_price: '$0.02 / 1M CPU-ms', included_monthly: '30M CPU-ms / mo', nanos_per_unit: 20, unit: 'cpu_ms' },
  worker_log_event: { list_price: '$0.60 / 1M events', included_monthly: '20M / mo', nanos_per_unit: 600, unit: 'event' },
  d1_row_read: { list_price: '$0.001 / 1M rows', included_monthly: '25B / mo', nanos_per_unit: 1, unit: 'row' },
  d1_row_write: { list_price: '$1.00 / 1M rows', included_monthly: '50M / mo', nanos_per_unit: 1_000, unit: 'row' },
  d1_storage_gb_month: {
    list_price: '$0.75 / GB-month',
    included_monthly: '5 GB',
    nanos_per_gb_day: 25_000_000,
    unit: 'gb_month',
  },
  ae_write: { list_price: '$0.25 / 1M data points', included_monthly: '10M / mo', nanos_per_unit: 250, unit: 'data_point' },
  ae_read_query: { list_price: '$1.00 / 1M queries', included_monthly: '1M / mo', nanos_per_unit: 1_000, unit: 'query' },
};

export type ReconciliationResourceId =
  | 'worker_invocation'
  | 'worker_cpu'
  | 'worker_logs'
  | 'd1_read'
  | 'd1_write'
  | 'd1_storage'
  | 'ae_write'
  | 'ae_read';

export type ReconciliationChannel = 'channel_a' | 'channel_b' | 'direct' | 'observed';

export type ReconciliationRow = {
  id: ReconciliationResourceId;
  /** 原始物理用量数值（null = 该源未暴露或旧周期未采集）。 */
  rawValue: number | null;
  /** 可读物理真值文本（不含语言相关词，单位用国际缩写）。 */
  usageText: string;
  /** 附加原始细节（如 D1 查询次数、非推理调用数）。 */
  usageSub?: string;
  /** 官方美元列表价文本。 */
  listPriceText: string;
  /** 官方单价（纳美元说明）。 */
  unitNanosText: string;
  /** 月度免费包含额度。 */
  includedMonthly: string;
  /** 按官方列表价折算的 Cloudflare 物理成本（纳美元；null 表示无法核算）。 */
  cfCostNanos: number | null;
  /** Norm 账单在同窗口内对应已收金额（纳美元；null 表示未单列收费）。 */
  normBilledNanos: number | null;
  /** 账单净差额：Norm 已收 - CF 物理成本（正=盈余，负=欠收，null=不适用）。 */
  deltaNanos: number | null;
  /** 成本归属通道。 */
  channel: ReconciliationChannel;
  /** 该行是否来自 Cloudflare 实测（false = 未暴露或旧 epoch 缺失）。 */
  observed: boolean;
};

export type ReconciliationView = {
  mode: 'live_24h' | 'epoch';
  epochId: number | null;
  windowStart: number;
  windowEnd: number;
  billedInferences: number;
  billedOutputTokens: number;
  trafficBytes: number | null;
  trafficMeasuredInferences: number | null;
  nonBilledInvocations: number;
  readRatio: number;
  rows: ReconciliationRow[];
  cfTotalNanos: number;
  /** 账单实收 Gas 总额（若历史行无 billed_gas_total_nanos，则由各分项实收之和估算）。 */
  normTotalBilledNanos: number;
  normTotalIsExact: boolean;
  /** 窗口净差额 = normTotalBilledNanos - cfTotalNanos。 */
  netDeltaNanos: number;
  /** 覆盖率（%）：normTotalBilledNanos / cfTotalNanos * 100。 */
  coveragePct: number | null;
  /** 现金口径自用垫付透支摘要（全站负余额快照 D_t 与窗口净增量 ΔD_t）。 */
  overdraft: {
    deficitNanos: number | null;
    deltaNanos: number | null;
    accountableNanos: number | null;
    clamped: boolean;
    cashGasTotalNanos: number;
  };
  /** 通道 A / B 摘要（用于 4 步推演卡片）。 */
  channelA: {
    actualCpuNanos: number;
    billedCpuNanos: number;
    deltaNanos: number;
    poolAfterNanos: number | null;
    nextMultBps: number | null;
  };
  channelB: {
    actualReadCostNanos: number;
    accountableReadCostNanos: number | null;
    billedReadSubsidyNanos: number;
    clamped: boolean;
    poolAfterNanos: number | null;
    nextReadSubsidyNanos: number | null;
    nextReadSubsidyBps: number | null;
  };
};

export function d1StorageDailyNanos(bytes: number, rates: CfOfficialRates = DEFAULT_CF_OFFICIAL_RATES): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  const perGbDay = rates.d1_storage_gb_month.nanos_per_gb_day ?? 25_000_000;
  return Math.round((bytes / 1_000_000_000) * perGbDay);
}

export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(2)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatCpuMsFromUs(us: number): string {
  const ms = us / 1_000;
  if (ms >= 1_000_000) return `${(ms / 1_000_000).toFixed(2)}M ms`;
  if (ms >= 1_000) return `${Math.round(ms).toLocaleString('en-US')} ms`;
  return `${ms.toFixed(1)} ms`;
}

export function formatUsdFromNanos(nanos: number): string {
  const sign = nanos < 0 ? '-' : '';
  const usd = Math.abs(nanos) / 1_000_000_000;
  if (usd === 0) return '$0';
  if (usd >= 0.01) return `${sign}$${usd.toFixed(4)}`;
  if (usd >= 0.0001) return `${sign}$${usd.toFixed(6)}`;
  return `${sign}$${usd.toFixed(8)}`;
}

export function formatNanosInt(nanos: number): string {
  return `${Math.round(nanos).toLocaleString('en-US')} nUSD`;
}

export function buildReconciliationFromLive(
  live: LiveGasTelemetry24h,
  officialRates?: CfOfficialRates,
): ReconciliationView {
  const R = officialRates ?? DEFAULT_CF_OFFICIAL_RATES;
  const nonBilled = Math.max(0, live.cf_invocations - live.billed_inferences);
  const readRatio = live.billed_inferences > 0 ? nonBilled / live.billed_inferences : 0;

  const rows: ReconciliationRow[] = [
    {
      id: 'worker_invocation',
      rawValue: live.datasets.workers ? live.cf_invocations : null,
      usageText: live.datasets.workers ? `${live.cf_invocations.toLocaleString('en-US')} req` : '—',
      usageSub: live.datasets.workers
        ? `${live.billed_inferences.toLocaleString('en-US')} billed + ${nonBilled.toLocaleString('en-US')} free`
        : undefined,
      listPriceText: R.worker_invocation.list_price,
      unitNanosText: `${R.worker_invocation.nanos_per_unit ?? 300} nUSD / req`,
      includedMonthly: R.worker_invocation.included_monthly,
      cfCostNanos: live.datasets.workers ? live.actual_worker_invocation_nanos : null,
      normBilledNanos: live.billed_worker_invocation_nanos,
      deltaNanos: live.datasets.workers ? live.billed_worker_invocation_nanos - live.actual_worker_invocation_nanos : null,
      channel: 'channel_b',
      observed: live.datasets.workers,
    },
    {
      id: 'worker_cpu',
      rawValue: live.datasets.workers ? live.cf_cpu_us : null,
      usageText: live.datasets.workers ? formatCpuMsFromUs(live.cf_cpu_us) : '—',
      usageSub: live.datasets.workers ? `${(live.cf_cpu_us / 1_000_000).toFixed(2)} CPU-s` : undefined,
      listPriceText: R.worker_cpu_ms.list_price,
      unitNanosText: `${R.worker_cpu_ms.nanos_per_unit ?? 20} nUSD / ms`,
      includedMonthly: R.worker_cpu_ms.included_monthly,
      cfCostNanos: live.datasets.workers ? live.actual_cpu_nanos : null,
      normBilledNanos: live.billed_cpu_nanos,
      deltaNanos: live.datasets.workers ? live.billed_cpu_nanos - live.actual_cpu_nanos : null,
      channel: 'channel_a',
      observed: live.datasets.workers,
    },
    {
      id: 'worker_logs',
      rawValue: live.datasets.logs ? live.cf_log_events : null,
      usageText: live.datasets.logs ? `${live.cf_log_events.toLocaleString('en-US')} events` : '—',
      usageSub: 'invocation_logs: false',
      listPriceText: R.worker_log_event.list_price,
      unitNanosText: `${R.worker_log_event.nanos_per_unit ?? 600} nUSD / event`,
      includedMonthly: R.worker_log_event.included_monthly,
      cfCostNanos: live.datasets.logs ? live.actual_log_event_nanos : null,
      normBilledNanos: live.billed_log_event_nanos,
      deltaNanos: live.datasets.logs ? live.billed_log_event_nanos - live.actual_log_event_nanos : null,
      channel: 'channel_b',
      observed: live.datasets.logs,
    },
    {
      id: 'd1_read',
      rawValue: live.datasets.d1 ? live.cf_d1_rows_read : null,
      usageText: live.datasets.d1 ? `${live.cf_d1_rows_read.toLocaleString('en-US')} rows` : '—',
      usageSub:
        live.datasets.d1 && live.cf_d1_read_queries > 0
          ? `${live.cf_d1_read_queries.toLocaleString('en-US')} SQL reads`
          : undefined,
      listPriceText: R.d1_row_read.list_price,
      unitNanosText: `${R.d1_row_read.nanos_per_unit ?? 1} nUSD / row`,
      includedMonthly: R.d1_row_read.included_monthly,
      cfCostNanos: live.datasets.d1 ? live.actual_d1_read_nanos : null,
      normBilledNanos: live.billed_d1_read_nanos,
      deltaNanos: live.datasets.d1 ? live.billed_d1_read_nanos - live.actual_d1_read_nanos : null,
      channel: 'channel_b',
      observed: live.datasets.d1,
    },
    {
      id: 'd1_write',
      rawValue: live.datasets.d1 ? live.cf_d1_rows_written : null,
      usageText: live.datasets.d1 ? `${live.cf_d1_rows_written.toLocaleString('en-US')} rows` : '—',
      usageSub:
        live.datasets.d1 && live.cf_d1_write_queries > 0
          ? `${live.cf_d1_write_queries.toLocaleString('en-US')} SQL writes`
          : undefined,
      listPriceText: R.d1_row_write.list_price,
      unitNanosText: `${(R.d1_row_write.nanos_per_unit ?? 1_000).toLocaleString('en-US')} nUSD / row`,
      includedMonthly: R.d1_row_write.included_monthly,
      cfCostNanos: live.datasets.d1 ? live.actual_d1_write_nanos : null,
      normBilledNanos: live.billed_d1_write_nanos,
      deltaNanos: live.datasets.d1 ? live.billed_d1_write_nanos - live.actual_d1_write_nanos : null,
      channel: 'channel_b',
      observed: live.datasets.d1,
    },
    {
      id: 'd1_storage',
      rawValue: live.datasets.d1_storage ? live.cf_d1_storage_bytes : null,
      usageText: live.datasets.d1_storage ? formatBytesCompact(live.cf_d1_storage_bytes) : '—',
      usageSub: live.datasets.d1_storage ? `${live.cf_d1_storage_bytes.toLocaleString('en-US')} B` : undefined,
      listPriceText: R.d1_storage_gb_month.list_price,
      unitNanosText: '25M nUSD / GB·day',
      includedMonthly: R.d1_storage_gb_month.included_monthly,
      cfCostNanos: live.datasets.d1_storage ? live.actual_d1_storage_nanos : null,
      normBilledNanos: null,
      deltaNanos: null,
      channel: 'channel_b',
      observed: live.datasets.d1_storage,
    },
    {
      id: 'ae_write',
      rawValue: live.datasets.ae_writes ? live.cf_ae_writes : null,
      usageText: live.datasets.ae_writes ? `${live.cf_ae_writes.toLocaleString('en-US')} pts` : '—',
      usageSub: 'dataset: norm_requests',
      listPriceText: R.ae_write.list_price,
      unitNanosText: `${R.ae_write.nanos_per_unit ?? 250} nUSD / pt`,
      includedMonthly: R.ae_write.included_monthly,
      cfCostNanos: live.datasets.ae_writes ? live.actual_ae_write_nanos : null,
      normBilledNanos: live.billed_ae_write_nanos,
      deltaNanos: live.datasets.ae_writes ? live.billed_ae_write_nanos - live.actual_ae_write_nanos : null,
      channel: 'direct',
      observed: live.datasets.ae_writes,
    },
    {
      id: 'ae_read',
      rawValue: live.cf_ae_reads,
      usageText: live.cf_ae_reads !== null ? `${live.cf_ae_reads.toLocaleString('en-US')} queries` : 'N/A',
      listPriceText: R.ae_read_query.list_price,
      unitNanosText: `${(R.ae_read_query.nanos_per_unit ?? 1_000).toLocaleString('en-US')} nUSD / query`,
      includedMonthly: R.ae_read_query.included_monthly,
      cfCostNanos:
        live.cf_ae_reads !== null ? live.cf_ae_reads * (R.ae_read_query.nanos_per_unit ?? 1_000) : null,
      normBilledNanos: null,
      deltaNanos: null,
      channel: 'observed',
      observed: live.cf_ae_reads !== null,
    },
  ];

  const sumItemBilled =
    live.billed_worker_invocation_nanos +
    live.billed_log_event_nanos +
    live.billed_cpu_nanos +
    live.billed_read_subsidy_nanos +
    live.billed_d1_read_nanos +
    live.billed_d1_write_nanos +
    live.billed_ae_write_nanos;
  const normTotal = live.billed_gas_total_nanos > 0 ? live.billed_gas_total_nanos : sumItemBilled;
  const cfTotal = live.actual_total_nanos;
  const actualReadCost =
    nonBilled * (R.worker_invocation.nanos_per_unit ?? 300) +
    Math.max(0, live.actual_d1_read_nanos - live.billed_d1_read_nanos) +
    Math.max(0, live.actual_d1_write_nanos - live.billed_d1_write_nanos) +
    live.actual_d1_storage_nanos +
    Math.max(0, live.actual_log_event_nanos - live.billed_log_event_nanos);

  const liveOverdraftDeficit = live.overdraft_deficit_nanos ?? null;
  const liveOverdraftDelta = live.overdraft_delta_nanos ?? null;
  const liveCashGasTotal = liveOverdraftDelta !== null ? Math.max(0, normTotal - liveOverdraftDelta) : normTotal;

  return {
    mode: 'live_24h',
    epochId: null,
    windowStart: live.window_start,
    windowEnd: live.window_end,
    billedInferences: live.billed_inferences,
    billedOutputTokens: live.billed_output_tokens,
    trafficBytes: live.datasets.ae_writes && typeof live.traffic_bytes === 'number' ? live.traffic_bytes : null,
    trafficMeasuredInferences:
      live.datasets.ae_writes && typeof live.traffic_measured_inferences === 'number'
        ? live.traffic_measured_inferences
        : null,
    nonBilledInvocations: nonBilled,
    readRatio,
    rows,
    cfTotalNanos: cfTotal,
    normTotalBilledNanos: normTotal,
    normTotalIsExact: live.billed_gas_total_nanos > 0,
    netDeltaNanos: normTotal - cfTotal,
    coveragePct: cfTotal > 0 ? (liveCashGasTotal / cfTotal) * 100 : null,
    overdraft: {
      deficitNanos: liveOverdraftDeficit,
      deltaNanos: liveOverdraftDelta,
      accountableNanos: null,
      clamped: false,
      cashGasTotalNanos: liveCashGasTotal,
    },
    channelA: {
      actualCpuNanos: live.actual_cpu_nanos,
      billedCpuNanos: live.billed_cpu_nanos,
      deltaNanos: live.billed_cpu_nanos - live.actual_cpu_nanos,
      poolAfterNanos: null,
      nextMultBps: null,
    },
    channelB: {
      actualReadCostNanos: actualReadCost,
      accountableReadCostNanos: null,
      billedReadSubsidyNanos: live.billed_read_subsidy_nanos,
      clamped: false,
      poolAfterNanos: null,
      nextReadSubsidyNanos: null,
      nextReadSubsidyBps: null,
    },
  };
}

export function buildReconciliationFromEpoch(
  ep: GasEpoch,
  officialRates?: CfOfficialRates,
): ReconciliationView {
  const R = officialRates ?? DEFAULT_CF_OFFICIAL_RATES;
  const nonBilled = Math.max(0, ep.cf_invocations - ep.billed_inferences);
  const readRatio = ep.read_ratio_bps / 10_000;

  const actualInvNanos = ep.cf_invocations * (R.worker_invocation.nanos_per_unit ?? 300);
  const billedInvNanos = ep.billed_inferences * (R.worker_invocation.nanos_per_unit ?? 300);
  const billedLogNanos = ep.billed_inferences * 10;
  const hasLogs = typeof ep.cf_log_events === 'number' && ep.cf_log_events > 0;
  const actualLogNanos = hasLogs ? ep.cf_log_events! * (R.worker_log_event.nanos_per_unit ?? 600) : null;

  const actualD1ReadNanos = ep.cf_d1_rows_read * (R.d1_row_read.nanos_per_unit ?? 1);
  const billedD1ReadNanos = ep.billed_d1_read_nanos ?? ep.billed_inferences * 5;
  const actualD1WriteNanos = ep.cf_d1_rows_written * (R.d1_row_write.nanos_per_unit ?? 1_000);
  const billedD1WriteNanos = ep.billed_d1_write_nanos ?? ep.billed_inferences * 2_000;

  const storageBytes = ep.cf_d1_storage_bytes ?? 0;
  const hasStorage = storageBytes > 0;
  const actualD1StorageNanos = hasStorage ? d1StorageDailyNanos(storageBytes, R) : null;

  const aeWrites = ep.cf_ae_writes && ep.cf_ae_writes > 0 ? ep.cf_ae_writes : ep.billed_inferences;
  const aeWritesObserved = Boolean(ep.cf_ae_writes && ep.cf_ae_writes > 0);
  const actualAeWriteNanos = aeWrites * (R.ae_write.nanos_per_unit ?? 250);
  const billedAeWriteNanos = ep.billed_ae_write_nanos ?? ep.billed_inferences * (R.ae_write.nanos_per_unit ?? 250);
  const aeReads = ep.cf_ae_reads ?? null;

  const rows: ReconciliationRow[] = [
    {
      id: 'worker_invocation',
      rawValue: ep.cf_invocations,
      usageText: `${ep.cf_invocations.toLocaleString('en-US')} req`,
      usageSub: `${ep.billed_inferences.toLocaleString('en-US')} billed + ${nonBilled.toLocaleString('en-US')} free`,
      listPriceText: R.worker_invocation.list_price,
      unitNanosText: `${R.worker_invocation.nanos_per_unit ?? 300} nUSD / req`,
      includedMonthly: R.worker_invocation.included_monthly,
      cfCostNanos: actualInvNanos,
      normBilledNanos: billedInvNanos,
      deltaNanos: billedInvNanos - actualInvNanos,
      channel: 'channel_b',
      observed: true,
    },
    {
      id: 'worker_cpu',
      rawValue: ep.cf_cpu_us,
      usageText: formatCpuMsFromUs(ep.cf_cpu_us),
      usageSub: `${(ep.cf_cpu_us / 1_000_000).toFixed(2)} CPU-s`,
      listPriceText: R.worker_cpu_ms.list_price,
      unitNanosText: `${R.worker_cpu_ms.nanos_per_unit ?? 20} nUSD / ms`,
      includedMonthly: R.worker_cpu_ms.included_monthly,
      cfCostNanos: ep.actual_cpu_nanos,
      normBilledNanos: ep.billed_cpu_nanos,
      deltaNanos: ep.billed_cpu_nanos - ep.actual_cpu_nanos,
      channel: 'channel_a',
      observed: true,
    },
    {
      id: 'worker_logs',
      rawValue: hasLogs ? ep.cf_log_events! : null,
      usageText: hasLogs ? `${ep.cf_log_events!.toLocaleString('en-US')} events` : '—',
      usageSub: 'invocation_logs: false',
      listPriceText: R.worker_log_event.list_price,
      unitNanosText: `${R.worker_log_event.nanos_per_unit ?? 600} nUSD / event`,
      includedMonthly: R.worker_log_event.included_monthly,
      cfCostNanos: actualLogNanos,
      normBilledNanos: billedLogNanos,
      deltaNanos: actualLogNanos !== null ? billedLogNanos - actualLogNanos : null,
      channel: 'direct',
      observed: hasLogs,
    },
    {
      id: 'd1_read',
      rawValue: ep.cf_d1_rows_read,
      usageText: `${ep.cf_d1_rows_read.toLocaleString('en-US')} rows`,
      listPriceText: R.d1_row_read.list_price,
      unitNanosText: `${R.d1_row_read.nanos_per_unit ?? 1} nUSD / row`,
      includedMonthly: R.d1_row_read.included_monthly,
      cfCostNanos: actualD1ReadNanos,
      normBilledNanos: billedD1ReadNanos,
      deltaNanos: billedD1ReadNanos - actualD1ReadNanos,
      channel: 'channel_b',
      observed: true,
    },
    {
      id: 'd1_write',
      rawValue: ep.cf_d1_rows_written,
      usageText: `${ep.cf_d1_rows_written.toLocaleString('en-US')} rows`,
      listPriceText: R.d1_row_write.list_price,
      unitNanosText: `${(R.d1_row_write.nanos_per_unit ?? 1_000).toLocaleString('en-US')} nUSD / row`,
      includedMonthly: R.d1_row_write.included_monthly,
      cfCostNanos: actualD1WriteNanos,
      normBilledNanos: billedD1WriteNanos,
      deltaNanos: billedD1WriteNanos - actualD1WriteNanos,
      channel: 'channel_b',
      observed: true,
    },
    {
      id: 'd1_storage',
      rawValue: hasStorage ? storageBytes : null,
      usageText: hasStorage ? formatBytesCompact(storageBytes) : '—',
      usageSub: hasStorage ? `${storageBytes.toLocaleString('en-US')} B` : undefined,
      listPriceText: R.d1_storage_gb_month.list_price,
      unitNanosText: '25M nUSD / GB·day',
      includedMonthly: R.d1_storage_gb_month.included_monthly,
      cfCostNanos: actualD1StorageNanos,
      normBilledNanos: null,
      deltaNanos: null,
      channel: 'channel_b',
      observed: hasStorage,
    },
    {
      id: 'ae_write',
      rawValue: aeWrites,
      usageText: `${aeWrites.toLocaleString('en-US')} pts`,
      usageSub: aeWritesObserved ? 'dataset: norm_requests' : '1 pt / billed req',
      listPriceText: R.ae_write.list_price,
      unitNanosText: `${R.ae_write.nanos_per_unit ?? 250} nUSD / pt`,
      includedMonthly: R.ae_write.included_monthly,
      cfCostNanos: actualAeWriteNanos,
      normBilledNanos: billedAeWriteNanos,
      deltaNanos: billedAeWriteNanos - actualAeWriteNanos,
      channel: 'direct',
      observed: aeWritesObserved,
    },
    {
      id: 'ae_read',
      rawValue: aeReads,
      usageText: aeReads !== null ? `${aeReads.toLocaleString('en-US')} queries` : 'N/A',
      listPriceText: R.ae_read_query.list_price,
      unitNanosText: `${(R.ae_read_query.nanos_per_unit ?? 1_000).toLocaleString('en-US')} nUSD / query`,
      includedMonthly: R.ae_read_query.included_monthly,
      cfCostNanos: aeReads !== null ? aeReads * (R.ae_read_query.nanos_per_unit ?? 1_000) : null,
      normBilledNanos: null,
      deltaNanos: null,
      channel: 'observed',
      observed: aeReads !== null,
    },
  ];

  const cfTotal =
    actualInvNanos +
    ep.actual_cpu_nanos +
    (actualLogNanos ?? 0) +
    actualD1ReadNanos +
    actualD1WriteNanos +
    (actualD1StorageNanos ?? 0) +
    actualAeWriteNanos;

  const sumItemBilled =
    billedInvNanos +
    billedLogNanos +
    ep.billed_cpu_nanos +
    ep.billed_read_subsidy_nanos +
    billedD1ReadNanos +
    billedD1WriteNanos +
    billedAeWriteNanos;
  const hasExactTotal = Boolean(ep.billed_gas_total_nanos && ep.billed_gas_total_nanos > 0);
  const normTotal = hasExactTotal ? ep.billed_gas_total_nanos! : sumItemBilled;

  const epOverdraftDeficit = ep.overdraft_deficit_nanos ?? null;
  const epOverdraftDelta = epOverdraftDeficit !== null ? (ep.overdraft_delta_nanos ?? 0) : null;
  const epCashGasTotal = epOverdraftDelta !== null ? Math.max(0, normTotal - epOverdraftDelta) : normTotal;

  return {
    mode: 'epoch',
    epochId: ep.epoch_id,
    windowStart: ep.window_start,
    windowEnd: ep.window_end,
    billedInferences: ep.billed_inferences,
    billedOutputTokens: ep.billed_output_tokens,
    trafficBytes: null,
    trafficMeasuredInferences: null,
    nonBilledInvocations: nonBilled,
    readRatio,
    rows,
    cfTotalNanos: cfTotal,
    normTotalBilledNanos: normTotal,
    normTotalIsExact: hasExactTotal,
    netDeltaNanos: normTotal - cfTotal,
    coveragePct: cfTotal > 0 ? (epCashGasTotal / cfTotal) * 100 : null,
    overdraft: {
      deficitNanos: epOverdraftDeficit,
      deltaNanos: epOverdraftDelta,
      accountableNanos: epOverdraftDeficit !== null ? (ep.accountable_overdraft_nanos ?? 0) : null,
      clamped: ep.overdraft_anomaly_clamped === 1,
      cashGasTotalNanos: epCashGasTotal,
    },
    channelA: {
      actualCpuNanos: ep.actual_cpu_nanos,
      billedCpuNanos: ep.billed_cpu_nanos,
      deltaNanos: ep.billed_cpu_nanos - ep.actual_cpu_nanos,
      poolAfterNanos: ep.cpu_pool_nanos,
      nextMultBps: ep.cpu_multiplier_bps,
    },
    channelB: {
      actualReadCostNanos: ep.actual_read_cost_nanos,
      accountableReadCostNanos: ep.accountable_read_cost_nanos,
      billedReadSubsidyNanos: ep.billed_read_subsidy_nanos,
      clamped: ep.read_anomaly_clamped === 1,
      poolAfterNanos: ep.read_pool_nanos,
      nextReadSubsidyNanos: ep.read_subsidy_nanos,
      nextReadSubsidyBps: ep.algorithm_version === 'dual_channel_reservoir_pi_v2' || ep.algorithm_version === 'dual_channel_reservoir_pi_v3' ? (ep.read_subsidy_bps ?? 0) : null,
    },
  };
}

export type SiteCostResourceId =
  | 'worker_cpu'
  | 'd1_read'
  | 'd1_write'
  | 'worker_invocation'
  | 'ae_write'
  | 'd1_storage'
  | 'worker_logs';

export type SiteCostItem = {
  id: SiteCostResourceId;
  /** 该资源按 Cloudflare 官方超额单价核算的绝对费用（纳美元，不扣套餐免费额度）。 */
  costNanos: number;
  /** 占总支出的百分比（0-100）。 */
  sharePct: number;
  /** 原始物理用量紧凑文案（如 5.80M ms / 50.6M rows）。 */
  usageText: string;
  /** 官方超额单价紧凑文案（如 $0.02/1M ms）。 */
  unitPriceShort: string;
  /** 是否拿到该项的物理观测真值（false 表示老周期未采集或当前未观测到）。 */
  observed: boolean;
};

export type SiteCostOverview = {
  scope: 'lifetime' | 'live_24h';
  /** 统计窗口包含的周期数（live_24h 固定为 1）。 */
  epochCount: number;
  /** 统计覆盖天数（最小 1 天，用于计算日均支出）。 */
  days: number;
  windowStart: number;
  windowEnd: number;
  billedInferences: number;
  /** 按 Cloudflare 官方超额单价逐项相加得到的站长真实总支出（纳美元，恒等于 items.costNanos 之和）。 */
  totalCostNanos: number;
  /** 日均站长真实总支出（纳美元）。 */
  avgDailyCostNanos: number;
  /** 同期账面实收 Gas 总收入（纳美元）。 */
  gasRevenueNanos: number;
  /** 当前累计未补齐的自用垫付余额（仅在有观测值且 >0 时展示现金实收拆解）。 */
  overdraftDeficitNanos: number | null;
  /** 站长实际落袋现金 Gas 收入（lifetime 扣除当前未还自用垫付余额；live_24h 扣除窗口净增垫付）。 */
  cashRevenueNanos: number;
  /** 账面净差额 = gasRevenueNanos - totalCostNanos（负=尚欠回收，正=略有盈余）。 */
  netDeltaNanos: number;
  /** 覆盖率（%）：gasRevenueNanos / totalCostNanos * 100。 */
  coveragePct: number | null;
  /** 现金口径覆盖率（%）：cashRevenueNanos / totalCostNanos * 100。 */
  cashCoveragePct: number | null;
  /** 按费用降序排列的 7 项物理资源构成，严格满足 sum(items.costNanos) === totalCostNanos。 */
  items: SiteCostItem[];
};

export function formatCountCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}K`;
  return Math.round(n).toLocaleString('en-US');
}

function assembleSiteCostItems(
  input: {
    cfInvocations: number;
    cfCpuUs: number;
    actualCpuNanos: number;
    cfD1RowsRead: number;
    cfD1RowsWritten: number;
    cfD1StorageByteDays: number;
    cfD1StorageObserved: boolean;
    cfAeWrites: number;
    cfLogEvents: number;
    cfLogsObserved: boolean;
    days: number;
  },
  rates: CfOfficialRates,
): { items: SiteCostItem[]; totalCostNanos: number } {
  const invCost = Math.round(input.cfInvocations * (rates.worker_invocation.nanos_per_unit ?? 300));
  const cpuCost = Math.round(input.actualCpuNanos);
  const d1ReadCost = Math.round(input.cfD1RowsRead * (rates.d1_row_read.nanos_per_unit ?? 1));
  const d1WriteCost = Math.round(input.cfD1RowsWritten * (rates.d1_row_write.nanos_per_unit ?? 1_000));
  const d1StorageCost = input.cfD1StorageObserved ? d1StorageDailyNanos(input.cfD1StorageByteDays, rates) : 0;
  const aeWriteCost = Math.round(input.cfAeWrites * (rates.ae_write.nanos_per_unit ?? 250));
  const logCost = input.cfLogsObserved ? Math.round(input.cfLogEvents * (rates.worker_log_event.nanos_per_unit ?? 600)) : 0;

  const avgStorageBytes = input.days > 0 ? input.cfD1StorageByteDays / input.days : input.cfD1StorageByteDays;

  const rawItems: Array<Omit<SiteCostItem, 'sharePct'>> = [
    {
      id: 'worker_cpu',
      costNanos: cpuCost,
      usageText: formatCpuMsFromUs(input.cfCpuUs),
      unitPriceShort: '$0.02/1M ms',
      observed: true,
    },
    {
      id: 'd1_read',
      costNanos: d1ReadCost,
      usageText: `${formatCountCompact(input.cfD1RowsRead)} rows`,
      unitPriceShort: '$0.001/1M rows',
      observed: true,
    },
    {
      id: 'd1_write',
      costNanos: d1WriteCost,
      usageText: `${formatCountCompact(input.cfD1RowsWritten)} rows`,
      unitPriceShort: '$1.00/1M rows',
      observed: true,
    },
    {
      id: 'worker_invocation',
      costNanos: invCost,
      usageText: `${formatCountCompact(input.cfInvocations)} req`,
      unitPriceShort: '$0.30/1M req',
      observed: true,
    },
    {
      id: 'ae_write',
      costNanos: aeWriteCost,
      usageText: `${formatCountCompact(input.cfAeWrites)} pts`,
      unitPriceShort: '$0.25/1M pts',
      observed: true,
    },
    {
      id: 'd1_storage',
      costNanos: d1StorageCost,
      usageText: input.cfD1StorageObserved ? formatBytesCompact(avgStorageBytes) : '—',
      unitPriceShort: '$0.75/GB·mo',
      observed: input.cfD1StorageObserved,
    },
    {
      id: 'worker_logs',
      costNanos: logCost,
      usageText: input.cfLogsObserved ? `${formatCountCompact(input.cfLogEvents)} evt` : '—',
      unitPriceShort: '$0.60/1M evt',
      observed: input.cfLogsObserved,
    },
  ];

  const totalCostNanos = rawItems.reduce((sum, item) => sum + item.costNanos, 0);
  const items: SiteCostItem[] = rawItems
    .map((item) => ({
      ...item,
      sharePct: totalCostNanos > 0 ? (item.costNanos / totalCostNanos) * 100 : 0,
    }))
    .sort((a, b) => b.costNanos - a.costNanos);

  return { items, totalCostNanos };
}

/** 基于后端全历史聚合 `lifetime` 构建「建站至今累计」站长真实支出总览（按官方单价逐项加总，不扣套餐免费额度）。 */
export function buildSiteCostOverviewFromLifetime(
  lifetime: GasLifetimeSummary,
  officialRates?: CfOfficialRates,
): SiteCostOverview {
  const R = officialRates ?? DEFAULT_CF_OFFICIAL_RATES;
  const spanDays =
    lifetime.window_end > lifetime.window_start
      ? Math.max(1, (lifetime.window_end - lifetime.window_start) / 86_400)
      : Math.max(1, lifetime.epoch_count);
  const days = Math.max(1, Math.round(spanDays * 10) / 10);

  const { items, totalCostNanos } = assembleSiteCostItems(
    {
      cfInvocations: lifetime.cf_invocations,
      cfCpuUs: lifetime.cf_cpu_us,
      actualCpuNanos: lifetime.actual_cpu_nanos,
      cfD1RowsRead: lifetime.cf_d1_rows_read,
      cfD1RowsWritten: lifetime.cf_d1_rows_written,
      cfD1StorageByteDays: lifetime.cf_d1_storage_byte_days,
      cfD1StorageObserved: lifetime.cf_d1_storage_byte_days > 0,
      cfAeWrites: lifetime.cf_ae_writes,
      cfLogEvents: lifetime.cf_log_events,
      cfLogsObserved: lifetime.cf_log_events > 0,
      days: Math.max(1, lifetime.epoch_count),
    },
    R,
  );

  const gasRevenueNanos = Math.round(lifetime.billed_gas_total_nanos);
  const overdraftDeficitNanos =
    lifetime.latest_overdraft_deficit_nanos !== null && lifetime.latest_overdraft_deficit_nanos >= 0
      ? Math.round(lifetime.latest_overdraft_deficit_nanos)
      : null;
  const cashRevenueNanos =
    overdraftDeficitNanos !== null ? Math.max(0, gasRevenueNanos - overdraftDeficitNanos) : gasRevenueNanos;

  return {
    scope: 'lifetime',
    epochCount: lifetime.epoch_count,
    days,
    windowStart: lifetime.window_start,
    windowEnd: lifetime.window_end,
    billedInferences: lifetime.billed_inferences,
    totalCostNanos,
    avgDailyCostNanos: Math.round(totalCostNanos / Math.max(1, lifetime.epoch_count)),
    gasRevenueNanos,
    overdraftDeficitNanos,
    cashRevenueNanos,
    netDeltaNanos: gasRevenueNanos - totalCostNanos,
    coveragePct: totalCostNanos > 0 ? (gasRevenueNanos / totalCostNanos) * 100 : null,
    cashCoveragePct: totalCostNanos > 0 ? (cashRevenueNanos / totalCostNanos) * 100 : null,
    items,
  };
}

/** 兼容兜底：当响应不含 `lifetime` 字段时，从已返回的 `epochs` 列表等价聚合全周期支出。 */
export function buildSiteCostOverviewFromEpochs(
  epochs: GasEpoch[],
  officialRates?: CfOfficialRates,
): SiteCostOverview | null {
  if (epochs.length === 0) return null;
  const R = officialRates ?? DEFAULT_CF_OFFICIAL_RATES;
  let windowStart = Number.POSITIVE_INFINITY;
  let windowEnd = 0;
  let cfInvocations = 0;
  let cfCpuUs = 0;
  let actualCpuNanos = 0;
  let cfD1RowsRead = 0;
  let cfD1RowsWritten = 0;
  let cfD1StorageByteDays = 0;
  let cfAeWrites = 0;
  let cfLogEvents = 0;
  let billedInferences = 0;
  let billedGasTotalNanos = 0;
  let exactCount = 0;

  for (const ep of epochs) {
    if (ep.window_start > 0 && ep.window_start < windowStart) windowStart = ep.window_start;
    if (ep.window_end > windowEnd) windowEnd = ep.window_end;
    cfInvocations += ep.cf_invocations;
    cfCpuUs += ep.cf_cpu_us;
    actualCpuNanos += ep.actual_cpu_nanos;
    cfD1RowsRead += ep.cf_d1_rows_read;
    cfD1RowsWritten += ep.cf_d1_rows_written;
    cfD1StorageByteDays += ep.cf_d1_storage_bytes ?? 0;
    cfAeWrites += ep.cf_ae_writes && ep.cf_ae_writes > 0 ? ep.cf_ae_writes : ep.billed_inferences;
    cfLogEvents += ep.cf_log_events ?? 0;
    billedInferences += ep.billed_inferences;
    if (ep.billed_gas_total_nanos && ep.billed_gas_total_nanos > 0) {
      billedGasTotalNanos += ep.billed_gas_total_nanos;
      exactCount += 1;
    } else {
      const rec = buildReconciliationFromEpoch(ep, R);
      billedGasTotalNanos += rec.normTotalBilledNanos;
    }
  }

  const latest = epochs.reduce((best, cur) => (cur.epoch_id > best.epoch_id ? cur : best), epochs[0]);
  return buildSiteCostOverviewFromLifetime(
    {
      epoch_count: epochs.length,
      window_start: Number.isFinite(windowStart) ? windowStart : 0,
      window_end: windowEnd,
      cf_invocations: cfInvocations,
      cf_cpu_us: cfCpuUs,
      cf_d1_rows_read: cfD1RowsRead,
      cf_d1_rows_written: cfD1RowsWritten,
      cf_d1_storage_byte_days: cfD1StorageByteDays,
      cf_ae_writes: cfAeWrites,
      cf_log_events: cfLogEvents,
      actual_cpu_nanos: actualCpuNanos,
      billed_inferences: billedInferences,
      billed_gas_total_nanos: billedGasTotalNanos,
      billed_gas_exact_epochs: exactCount,
      latest_overdraft_deficit_nanos: latest.overdraft_deficit_nanos ?? null,
    },
    R,
  );
}

/** 基于 `live_24h` 构建「近 24 小时实时」站长真实支出总览（与建站累计 100% 同口径）。 */
export function buildSiteCostOverviewFromLive(
  live: LiveGasTelemetry24h,
  officialRates?: CfOfficialRates,
): SiteCostOverview {
  const R = officialRates ?? DEFAULT_CF_OFFICIAL_RATES;
  const { items, totalCostNanos } = assembleSiteCostItems(
    {
      cfInvocations: live.cf_invocations,
      cfCpuUs: live.cf_cpu_us,
      actualCpuNanos: live.actual_cpu_nanos,
      cfD1RowsRead: live.cf_d1_rows_read,
      cfD1RowsWritten: live.cf_d1_rows_written,
      cfD1StorageByteDays: live.datasets.d1_storage ? live.cf_d1_storage_bytes : 0,
      cfD1StorageObserved: live.datasets.d1_storage && live.cf_d1_storage_bytes > 0,
      cfAeWrites: live.cf_ae_writes,
      cfLogEvents: live.datasets.logs ? live.cf_log_events : 0,
      cfLogsObserved: live.datasets.logs,
      days: 1,
    },
    R,
  );

  const gasRevenueNanos = Math.round(live.billed_gas_total_nanos);
  const overdraftDelta = live.overdraft_delta_nanos ?? 0;
  const cashRevenueNanos = Math.max(0, gasRevenueNanos - overdraftDelta);

  return {
    scope: 'live_24h',
    epochCount: 1,
    days: 1,
    windowStart: live.window_start,
    windowEnd: live.window_end,
    billedInferences: live.billed_inferences,
    totalCostNanos,
    avgDailyCostNanos: totalCostNanos,
    gasRevenueNanos,
    overdraftDeficitNanos: live.overdraft_deficit_nanos ?? null,
    cashRevenueNanos,
    netDeltaNanos: gasRevenueNanos - totalCostNanos,
    coveragePct: totalCostNanos > 0 ? (gasRevenueNanos / totalCostNanos) * 100 : null,
    cashCoveragePct: totalCostNanos > 0 ? (cashRevenueNanos / totalCostNanos) * 100 : null,
    items,
  };
}
