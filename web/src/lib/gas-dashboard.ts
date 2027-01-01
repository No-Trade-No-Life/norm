import type { GasEpoch, GasEpochsResponse } from '../types';

/** 固定基础设施起步与结算单价（与 src/gas.ts 保持同源，不随自动调价变化）。 */
export const STATIC_NON_CONTROLLED_GAS = {
  worker_invocation: 300,
  log_event: 10,
  d1_reads: 5,
  entry_fixed: 315,
  d1_settle_writes: 2_000,
  ae_write: 250,
  settle_fixed: 2_250,
} as const;

export type BaselineRates = {
  cpu_base: number;
  cpu_per_kb: number;
  cpu_bridge: number;
  cpu_stream: number;
  /** 通道 B 等比公共摊销比例（基点 bps，10,000 = +100%）。 */
  read_subsidy_bps: number;
};

export type ActiveRatesView = BaselineRates & {
  epoch_id: number;
  effective_at: number;
  cpu_multiplier_bps: number;
};

export type RateCompareRow = {
  id:
    | 'cpu_base'
    | 'cpu_per_kb'
    | 'cpu_bridge'
    | 'cpu_stream'
    | 'read_subsidy_bps'
    | 'typical_direct'
    | 'typical_stream'
    | 'typical_bridge';
  baseline: number;
  active: number;
  delta: number;
  deltaPct: number | null;
  unit?: 'nUSD' | 'bps';
  isSummary?: boolean;
};

export type CompositionBarRow = {
  id: 'direct_base' | 'direct_now' | 'stream_base' | 'stream_now' | 'bridge_base' | 'bridge_now';
  entry: number;
  cpu: number;
  readSubsidy: number;
  settle: number;
  total: number;
};

export type EpochChartPoint = {
  epochId: number;
  label: string;
  utcTime: string;
  inferences: number;
  actualCpuK: number;
  billedCpuK: number;
  cpuMultPct: number;
  cpuFfPct: number;
  readRatio: number;
  /** 通道 B 公共摊销比例（%，历史 v1 行按该期平均直接 Gas 折算等效 %）。 */
  readSubsidyPct: number;
  /** 通道 B 前馈 EWMA（%）。 */
  readFfPct: number;
  /** 该行是否为旧版 v1（按次定额）折算值。 */
  legacyV1: boolean;
  cpuPoolK: number;
  readPoolK: number;
  clamped: boolean;
  lowTraffic: boolean;
};

/** 向上取整施加通道 B 等比公共摊销（与 src/gas.ts::applyReadSubsidy 完全同构）。 */
export function applyReadSubsidyBps(directNanos: number, readSubsidyBps: number): number {
  if (readSubsidyBps <= 0 || directNanos <= 0) return directNanos;
  return Math.ceil((directNanos * (10_000 + readSubsidyBps)) / 10_000);
}

/** 将基点 bps 格式化为百分比字符串（如 838 → "+8.38%"）。 */
export function formatBpsAsPct(bps: number, withPlus = true): string {
  const pct = (bps / 100).toFixed(2);
  if (withPlus && bps >= 0) return `+${pct}%`;
  return `${pct}%`;
}

/** 将基点 bps 格式化为乘数字符串（如 838 → "1.0838×"）。 */
export function formatBpsAsMult(bps: number): string {
  return `${((10_000 + bps) / 10_000).toFixed(4)}×`;
}

/** 提取某期 Epoch 的等效通道 B 基点（v2 直接读取；历史 v1 按该期平均直接 Gas 折算）。 */
export function epochEffectiveReadSubsidyBps(ep: GasEpoch): { bps: number; ffBps: number; legacyV1: boolean } {
  const isV2 = ep.algorithm_version === 'dual_channel_reservoir_pi_v2' || ep.algorithm_version === 'dual_channel_reservoir_pi_v3';
  if (isV2) {
    return { bps: ep.read_subsidy_bps ?? 0, ffBps: ep.read_ff_bps ?? 0, legacyV1: false };
  }
  const avgDirect =
    ep.billed_inferences > 0 && (ep.billed_gas_total_nanos ?? 0) > ep.billed_read_subsidy_nanos
      ? Math.max(1_000, Math.round(((ep.billed_gas_total_nanos ?? 0) - ep.billed_read_subsidy_nanos) / ep.billed_inferences))
      : 3_500;
  return {
    bps: Math.round((ep.read_subsidy_nanos / avgDirect) * 10_000),
    ffBps: Math.round((ep.read_ff_nanos / avgDirect) * 10_000),
    legacyV1: true,
  };
}

export function extractBaselineRates(data: GasEpochsResponse | undefined): BaselineRates {
  return {
    cpu_base: data?.params.cpu.base_cpu_base ?? 560,
    cpu_per_kb: data?.params.cpu.base_cpu_per_kb ?? 140,
    cpu_bridge: data?.params.cpu.base_cpu_bridge ?? 80,
    cpu_stream: data?.params.cpu.base_cpu_stream ?? 40,
    read_subsidy_bps: 0,
  };
}

export function extractActiveRates(data: GasEpochsResponse | undefined): ActiveRatesView {
  const base = extractBaselineRates(data);
  if (!data?.active) {
    return { epoch_id: 0, effective_at: 0, cpu_multiplier_bps: 10_000, ...base };
  }
  return {
    epoch_id: data.active.epoch_id,
    effective_at: data.active.effective_at,
    cpu_multiplier_bps: data.active.cpu_multiplier_bps,
    cpu_base: data.active.cpu_base,
    cpu_per_kb: data.active.cpu_per_kb,
    cpu_bridge: data.active.cpu_bridge,
    cpu_stream: data.active.cpu_stream,
    read_subsidy_bps: data.active.read_subsidy_bps,
  };
}

export function typicalRequestGas(rates: BaselineRates) {
  const fixed = STATIC_NON_CONTROLLED_GAS.entry_fixed + STATIC_NON_CONTROLLED_GAS.settle_fixed;
  const direct = applyReadSubsidyBps(fixed + rates.cpu_base, rates.read_subsidy_bps);
  const stream1kb = applyReadSubsidyBps(fixed + rates.cpu_base + rates.cpu_stream + rates.cpu_per_kb, rates.read_subsidy_bps);
  const bridgeStream1kb = applyReadSubsidyBps(
    fixed + rates.cpu_base + rates.cpu_stream + rates.cpu_per_kb + rates.cpu_bridge,
    rates.read_subsidy_bps,
  );
  return { direct, stream1kb, bridgeStream1kb };
}

export function buildRateCompareRows(baseline: BaselineRates, active: BaselineRates): RateCompareRow[] {
  const makeRow = (
    id: RateCompareRow['id'],
    b: number,
    a: number,
    opts?: { isSummary?: boolean; unit?: 'nUSD' | 'bps' },
  ): RateCompareRow => ({
    id,
    baseline: b,
    active: a,
    delta: a - b,
    deltaPct: opts?.unit === 'bps' ? null : b > 0 ? ((a - b) / b) * 100 : null,
    unit: opts?.unit ?? 'nUSD',
    isSummary: opts?.isSummary ?? false,
  });
  const baseTyp = typicalRequestGas(baseline);
  const actTyp = typicalRequestGas(active);
  return [
    makeRow('cpu_base', baseline.cpu_base, active.cpu_base),
    makeRow('cpu_per_kb', baseline.cpu_per_kb, active.cpu_per_kb),
    makeRow('cpu_bridge', baseline.cpu_bridge, active.cpu_bridge),
    makeRow('cpu_stream', baseline.cpu_stream, active.cpu_stream),
    makeRow('read_subsidy_bps', baseline.read_subsidy_bps, active.read_subsidy_bps, { unit: 'bps' }),
    makeRow('typical_direct', baseTyp.direct, actTyp.direct, { isSummary: true }),
    makeRow('typical_stream', baseTyp.stream1kb, actTyp.stream1kb, { isSummary: true }),
    makeRow('typical_bridge', baseTyp.bridgeStream1kb, actTyp.bridgeStream1kb, { isSummary: true }),
  ];
}

export function buildCompositionBars(baseline: BaselineRates, active: BaselineRates): CompositionBarRow[] {
  const entry = STATIC_NON_CONTROLLED_GAS.entry_fixed;
  const settle = STATIC_NON_CONTROLLED_GAS.settle_fixed;
  const mk = (id: CompositionBarRow['id'], cpu: number, readSubsidyBps: number): CompositionBarRow => {
    const direct = entry + cpu + settle;
    const total = applyReadSubsidyBps(direct, readSubsidyBps);
    return {
      id,
      entry,
      cpu,
      readSubsidy: total - direct,
      settle,
      total,
    };
  };
  return [
    mk('direct_base', baseline.cpu_base, baseline.read_subsidy_bps),
    mk('direct_now', active.cpu_base, active.read_subsidy_bps),
    mk('stream_base', baseline.cpu_base + baseline.cpu_stream + baseline.cpu_per_kb, baseline.read_subsidy_bps),
    mk('stream_now', active.cpu_base + active.cpu_stream + active.cpu_per_kb, active.read_subsidy_bps),
    mk('bridge_base', baseline.cpu_base + baseline.cpu_stream + baseline.cpu_per_kb + baseline.cpu_bridge, baseline.read_subsidy_bps),
    mk('bridge_now', active.cpu_base + active.cpu_stream + active.cpu_per_kb + active.cpu_bridge, active.read_subsidy_bps),
  ];
}

export function buildEpochChartSeries(epochs: GasEpoch[]): EpochChartPoint[] {
  return [...epochs]
    .sort((a, b) => a.epoch_id - b.epoch_id)
    .map((ep) => {
      const iso = ep.effective_at ? new Date(ep.effective_at * 1_000).toISOString() : '';
      const shortDate = iso ? iso.slice(5, 10) : `#${ep.epoch_id}`;
      const eff = epochEffectiveReadSubsidyBps(ep);
      return {
        epochId: ep.epoch_id,
        label: `#${ep.epoch_id} ${shortDate}`,
        utcTime: iso ? iso.replace('T', ' ').slice(0, 16) : '—',
        inferences: ep.billed_inferences,
        actualCpuK: Number((ep.actual_cpu_nanos / 1_000).toFixed(1)),
        billedCpuK: Number((ep.billed_cpu_nanos / 1_000).toFixed(1)),
        cpuMultPct: Number((ep.cpu_multiplier_bps / 100).toFixed(2)),
        cpuFfPct: Number((ep.cpu_ff_bps / 100).toFixed(2)),
        readRatio: Number((ep.read_ratio_bps / 10_000).toFixed(2)),
        readSubsidyPct: Number((eff.bps / 100).toFixed(2)),
        readFfPct: Number((eff.ffBps / 100).toFixed(2)),
        legacyV1: eff.legacyV1,
        cpuPoolK: Number((ep.cpu_pool_nanos / 1_000).toFixed(1)),
        readPoolK: Number((ep.read_pool_nanos / 1_000).toFixed(1)),
        clamped: ep.read_anomaly_clamped === 1,
        lowTraffic: Boolean(ep.skipped_reason),
      };
    });
}

export function clampTrackPct(value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || max <= min) return 0;
  return Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
}

export function nextDailyUtcCron(nowMs: number = Date.now()): { nextUtcLabel: string; countdown: string } {
  const now = new Date(nowMs);
  const nextMidnightMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
  const diffMin = Math.max(1, Math.round((nextMidnightMs - nowMs) / 60_000));
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  const countdown = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
  const nextUtcLabel = new Date(nextMidnightMs).toISOString().replace('T', ' ').slice(0, 16);
  return { nextUtcLabel, countdown };
}

export function formatUtcShort(sec: number): string {
  if (!sec) return '—';
  return new Date(sec * 1_000).toISOString().replace('T', ' ').slice(0, 16);
}

export function formatSignedNanosCompact(nanos: number): string {
  const sign = nanos > 0 ? '+' : nanos < 0 ? '-' : '';
  const abs = Math.abs(nanos);
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return `${sign}${Math.round(abs)}`;
}

export type InferenceGasEstimateInput = {
  outputTokens: number;
  stream: boolean;
  bridged: boolean;
  publicPool: boolean;
  extraD1ReadRows?: number;
};

export type InferenceGasEstimate = {
  outputKb: number;
  d1ReadRows: number;
  d1WriteRows: number;
  fixedWorkerInvocation: number;
  fixedLogEvent: number;
  fixedD1Reads: number;
  fixedD1Writes: number;
  fixedAeWrite: number;
  fixedTotal: number;
  cpuBase: number;
  cpuOutput: number;
  cpuBridge: number;
  cpuStream: number;
  cpuTotal: number;
  baselineCpuTotal: number;
  cpuDeltaVsBaseline: number;
  directGasTotal: number;
  readSubsidyBps: number;
  readSubsidy: number;
  baselineReadSubsidy: number;
  autoTunedTotal: number;
  totalNanos: number;
  baselineTotalNanos: number;
  deltaVsBaseline: number;
  fixedSharePct: number;
  autoSharePct: number;
};

export const OUTPUT_TOKEN_PRESETS = [0, 256, 1_024, 4_096] as const;

/**
 * 与 src/gas.ts::GasMeter 同构的单次推理 Gas 精确公式拆解（方案 A）：
 *   DirectGas = 固定单价项 + 旋钮 ① 通道 A（cpu_multiplier_bps 联动缩放 4 项 CPU）
 *   Gas       = ⌈DirectGas × (1 + read_subsidy_bps / 10,000)⌉
 */
export function estimateInferenceGas(
  baseline: BaselineRates,
  active: BaselineRates,
  input: InferenceGasEstimateInput,
): InferenceGasEstimate {
  const safeTokens = Number.isFinite(input.outputTokens) && input.outputTokens > 0 ? input.outputTokens : 0;
  const outputKb = safeTokens > 0 ? Math.ceil((safeTokens * 4) / 1024) : 0;
  const extraReads =
    input.extraD1ReadRows !== undefined && Number.isFinite(input.extraD1ReadRows) && input.extraD1ReadRows > 0
      ? Math.floor(input.extraD1ReadRows)
      : 0;
  const d1ReadRows = STATIC_NON_CONTROLLED_GAS.d1_reads + extraReads;
  const d1WriteRows = 2 + (input.publicPool ? 1 : 0);

  const fixedWorkerInvocation = STATIC_NON_CONTROLLED_GAS.worker_invocation;
  const fixedLogEvent = STATIC_NON_CONTROLLED_GAS.log_event;
  const fixedD1Reads = d1ReadRows * 1;
  const fixedD1Writes = d1WriteRows * 1_000;
  const fixedAeWrite = STATIC_NON_CONTROLLED_GAS.ae_write;
  const fixedTotal = fixedWorkerInvocation + fixedLogEvent + fixedD1Reads + fixedD1Writes + fixedAeWrite;

  const cpuBase = active.cpu_base;
  const cpuOutput = outputKb * active.cpu_per_kb;
  const cpuBridge = input.bridged ? active.cpu_bridge : 0;
  const cpuStream = input.stream ? active.cpu_stream : 0;
  const cpuTotal = cpuBase + cpuOutput + cpuBridge + cpuStream;

  const baselineCpuTotal =
    baseline.cpu_base +
    outputKb * baseline.cpu_per_kb +
    (input.bridged ? baseline.cpu_bridge : 0) +
    (input.stream ? baseline.cpu_stream : 0);

  const directGasTotal = fixedTotal + cpuTotal;
  const totalNanos = applyReadSubsidyBps(directGasTotal, active.read_subsidy_bps);
  const readSubsidy = totalNanos - directGasTotal;

  const baselineDirectTotal = fixedTotal + baselineCpuTotal;
  const baselineTotalNanos = applyReadSubsidyBps(baselineDirectTotal, baseline.read_subsidy_bps);
  const baselineReadSubsidy = baselineTotalNanos - baselineDirectTotal;

  const autoTunedTotal = cpuTotal + readSubsidy;
  const fixedSharePct = totalNanos > 0 ? (fixedTotal / totalNanos) * 100 : 0;
  const autoSharePct = totalNanos > 0 ? (autoTunedTotal / totalNanos) * 100 : 0;

  return {
    outputKb,
    d1ReadRows,
    d1WriteRows,
    fixedWorkerInvocation,
    fixedLogEvent,
    fixedD1Reads,
    fixedD1Writes,
    fixedAeWrite,
    fixedTotal,
    cpuBase,
    cpuOutput,
    cpuBridge,
    cpuStream,
    cpuTotal,
    baselineCpuTotal,
    cpuDeltaVsBaseline: cpuTotal - baselineCpuTotal,
    directGasTotal,
    readSubsidyBps: active.read_subsidy_bps,
    readSubsidy,
    baselineReadSubsidy,
    autoTunedTotal,
    totalNanos,
    baselineTotalNanos,
    deltaVsBaseline: totalNanos - baselineTotalNanos,
    fixedSharePct,
    autoSharePct,
  };
}
