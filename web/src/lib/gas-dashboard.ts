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
  read_subsidy: number;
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
    | 'read_subsidy'
    | 'typical_direct'
    | 'typical_stream'
    | 'typical_bridge';
  baseline: number;
  active: number;
  delta: number;
  deltaPct: number | null;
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
  readSubsidy: number;
  readFf: number;
  cpuPoolK: number;
  readPoolK: number;
  clamped: boolean;
  lowTraffic: boolean;
};

export function extractBaselineRates(data: GasEpochsResponse | undefined): BaselineRates {
  return {
    cpu_base: data?.params.cpu.base_cpu_base ?? 558,
    cpu_per_kb: data?.params.cpu.base_cpu_per_kb ?? 448,
    cpu_bridge: data?.params.cpu.base_cpu_bridge ?? 100,
    cpu_stream: data?.params.cpu.base_cpu_stream ?? 60,
    read_subsidy: 0,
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
    read_subsidy: data.active.read_subsidy,
  };
}

export function typicalRequestGas(rates: BaselineRates) {
  const fixed = STATIC_NON_CONTROLLED_GAS.entry_fixed + STATIC_NON_CONTROLLED_GAS.settle_fixed;
  const direct = fixed + rates.read_subsidy + rates.cpu_base;
  const stream1kb = direct + rates.cpu_stream + rates.cpu_per_kb;
  const bridgeStream1kb = stream1kb + rates.cpu_bridge;
  return { direct, stream1kb, bridgeStream1kb };
}

export function buildRateCompareRows(baseline: BaselineRates, active: BaselineRates): RateCompareRow[] {
  const makeRow = (id: RateCompareRow['id'], b: number, a: number, isSummary = false): RateCompareRow => ({
    id,
    baseline: b,
    active: a,
    delta: a - b,
    deltaPct: b > 0 ? ((a - b) / b) * 100 : null,
    isSummary,
  });
  const baseTyp = typicalRequestGas(baseline);
  const actTyp = typicalRequestGas(active);
  return [
    makeRow('cpu_base', baseline.cpu_base, active.cpu_base),
    makeRow('cpu_per_kb', baseline.cpu_per_kb, active.cpu_per_kb),
    makeRow('cpu_bridge', baseline.cpu_bridge, active.cpu_bridge),
    makeRow('cpu_stream', baseline.cpu_stream, active.cpu_stream),
    makeRow('read_subsidy', baseline.read_subsidy, active.read_subsidy),
    makeRow('typical_direct', baseTyp.direct, actTyp.direct, true),
    makeRow('typical_stream', baseTyp.stream1kb, actTyp.stream1kb, true),
    makeRow('typical_bridge', baseTyp.bridgeStream1kb, actTyp.bridgeStream1kb, true),
  ];
}

export function buildCompositionBars(baseline: BaselineRates, active: BaselineRates): CompositionBarRow[] {
  const entry = STATIC_NON_CONTROLLED_GAS.entry_fixed;
  const settle = STATIC_NON_CONTROLLED_GAS.settle_fixed;
  const mk = (id: CompositionBarRow['id'], cpu: number, readSubsidy: number): CompositionBarRow => ({
    id,
    entry,
    cpu,
    readSubsidy,
    settle,
    total: entry + cpu + readSubsidy + settle,
  });
  return [
    mk('direct_base', baseline.cpu_base, baseline.read_subsidy),
    mk('direct_now', active.cpu_base, active.read_subsidy),
    mk('stream_base', baseline.cpu_base + baseline.cpu_stream + baseline.cpu_per_kb, baseline.read_subsidy),
    mk('stream_now', active.cpu_base + active.cpu_stream + active.cpu_per_kb, active.read_subsidy),
    mk('bridge_base', baseline.cpu_base + baseline.cpu_stream + baseline.cpu_per_kb + baseline.cpu_bridge, baseline.read_subsidy),
    mk('bridge_now', active.cpu_base + active.cpu_stream + active.cpu_per_kb + active.cpu_bridge, active.read_subsidy),
  ];
}

export function buildEpochChartSeries(epochs: GasEpoch[]): EpochChartPoint[] {
  return [...epochs]
    .sort((a, b) => a.epoch_id - b.epoch_id)
    .map((ep) => {
      const iso = ep.effective_at ? new Date(ep.effective_at * 1_000).toISOString() : '';
      const shortDate = iso ? iso.slice(5, 10) : `#${ep.epoch_id}`;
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
        readSubsidy: ep.read_subsidy_nanos,
        readFf: ep.read_ff_nanos,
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
