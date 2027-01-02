import {
  EGRESS_USD_PER_GB_APAC_GCP,
  EGRESS_USD_PER_GB_AWS_US_EAST,
  estimateEgressSavings,
} from './format';
import type { GasEpochsResponse } from '../types';

/** 只需要 /api/v1/stats 的三列累计口径，保持纯逻辑层零 UI/Query 依赖。 */
export type PublicStatsSnapshot = {
  requests: number;
  gas_spend_nanos: number;
  token_spend_nanos: number;
};

/**
 * 「自建也打不赢」实证基准与交互式 TCO 计算的纯逻辑层。
 *
 * 所有云厂商单价均取公开挂牌价，Norm 侧优先直接读取线上 `/api/v1/stats` 与
 * `/api/v1/gas/epochs` 的实时 24h 实测值；仅在接口尚未返回或 24h 零流量时回退到
 * 有界默认值。纯函数收口在此，页面只负责渲染，所有数学口径由单测锁死。
 */

const NANOS_PER_USD = 1_000_000_000;
const BYTES_PER_MB = 1_000_000;
const BYTES_PER_GB = 1_000_000_000;

/** 公开挂牌参考单价（USD / 月）。 */
export const BENCHMARK_RATES = {
  /** AWS EC2 最小单机：t4g.small ($12.2) + 20GB gp3 EBS ($1.6) + 公网 EIP ($3.6)，无高可用。 */
  awsEc2MinMonthlyUsd: 17.4,
  /** 生产高可用自建代理（双机 + 托管 PostgreSQL + Redis + LB，如 LiteLLM / One-API 起步配置）。 */
  prodHaMonthlyUsd: 80.0,
  /** 廉价单机房 VPS（如 Hetzner CX22 €4.35 ≈ $4.8/月，含 20TB 流量，但单点无边缘/高可用）。 */
  budgetVpsMonthlyUsd: 4.8,
  /** AWS us-east-1 公网出站首档单价（USD / GB）。 */
  awsUsEastEgressUsdPerGb: EGRESS_USD_PER_GB_AWS_US_EAST,
  /** AWS 亚太 / GCP Premium 公网出站单价（USD / GB）。 */
  awsApacEgressUsdPerGb: EGRESS_USD_PER_GB_APAC_GCP,
  /** 中心化聚合平台典型抽成率（5%）。 */
  aggregatorMarkupRate: 0.05,
  /** 默认工程师运维时薪（USD / 小时）。 */
  defaultOpsHourlyUsd: 50,
} as const;

/** 线上尚未返回 24h 遥测时的保守回退值（贴近实测稳态，绝不虚标偏低）。 */
export const LIVE_FALLBACK = {
  gasPerCallNanos: 5_880,
  egressMbPerCall: 2.2,
  avgCpuMsPerCall: 79,
  tokenUsdPer1kCalls: 54.5,
} as const;

export type Live24hBenchmark = {
  inferences: number;
  streamInferences: number;
  outputTokens: number;
  totalTrafficBytes: number;
  egressBytes: number;
  egressMbPerCall: number;
  avgCpuMsPerCall: number;
  gasPerCallNanos: number;
  gasPerMillionUsd: number;
  billedGas24hUsd: number;
  actualCfCost24hUsd: number;
  awsUsEastEgress24hUsd: number;
  awsApacEgress24hUsd: number;
  awsUsEastMultiple: number;
  awsApacMultiple: number;
};

export type LiveBenchmark = {
  /** 是否已接入线上真实 24h 遥测（false 表示页面仍在加载或处于回退口径）。 */
  hasLive24h: boolean;
  lifetimeRequests: number | null;
  lifetimeTokenUsd: number | null;
  lifetimeGasUsd: number | null;
  /** 全站累计实收 Gas 占 Token 成交额的百分比（例如 0.012 表示 0.012%）。 */
  gasShareOfTokenPct: number | null;
  /** 相比 5% 抽成平台低多少倍（例如 410 表示低 410×）。 */
  vsFivePercentMultiple: number | null;
  /** 当前口径下单笔推理 Gas（纳美元）。 */
  effectiveGasPerCallNanos: number;
  /** 当前口径下每百万次推理总 Gas（USD）。 */
  effectiveGasPerMillionUsd: number;
  /** 当前口径下单笔等效公网出站（MB）。 */
  effectiveEgressMbPerCall: number;
  /** 当前口径下单笔真实 CPU（ms）。 */
  effectiveCpuMsPerCall: number;
  /** 当前口径下每 1,000 次请求对应的平均 Token 消费额（USD）。 */
  effectiveTokenUsdPer1kCalls: number;
  /** 1 小时默认运维人力（$50）折合 Norm 推理次数。 */
  oneHourOpsCalls: number;
  /** 廉价单点 VPS（$4.8/月）仅账面保底费折合 Norm 月推理次数。 */
  budgetVpsBreakevenCalls: number;
  live24h: Live24hBenchmark | null;
};

export function deriveLiveBenchmark(
  stats: PublicStatsSnapshot | undefined,
  gasEpochs: GasEpochsResponse | undefined,
): LiveBenchmark {
  const lifetimeRequests = stats && stats.requests > 0 ? stats.requests : null;
  const lifetimeTokenUsd =
    stats && stats.token_spend_nanos > 0 ? stats.token_spend_nanos / NANOS_PER_USD : null;
  const lifetimeGasUsd =
    stats && stats.gas_spend_nanos > 0 ? stats.gas_spend_nanos / NANOS_PER_USD : null;

  const gasShareOfTokenPct =
    lifetimeTokenUsd !== null && lifetimeGasUsd !== null && lifetimeTokenUsd > 0
      ? (lifetimeGasUsd / lifetimeTokenUsd) * 100
      : null;

  const vsFivePercentMultiple =
    gasShareOfTokenPct !== null && gasShareOfTokenPct > 0
      ? (BENCHMARK_RATES.aggregatorMarkupRate * 100) / gasShareOfTokenPct
      : null;

  const effectiveTokenUsdPer1kCalls =
    lifetimeTokenUsd !== null && lifetimeRequests !== null && lifetimeRequests > 0
      ? (lifetimeTokenUsd / lifetimeRequests) * 1000
      : LIVE_FALLBACK.tokenUsdPer1kCalls;

  const raw24h = gasEpochs?.live_24h;
  let live24h: Live24hBenchmark | null = null;

  if (raw24h && raw24h.billed_inferences > 0) {
    const inferences = raw24h.billed_inferences;
    const billedGasNanos =
      raw24h.billed_gas_total_nanos > 0
        ? raw24h.billed_gas_total_nanos
        : raw24h.gas_fee_total_nanos;
    const gasPerCallNanos =
      billedGasNanos > 0 ? billedGasNanos / inferences : LIVE_FALLBACK.gasPerCallNanos;
    const gasPerMillionUsd = (gasPerCallNanos * 1_000_000) / NANOS_PER_USD;
    const avgCpuMsPerCall =
      raw24h.cf_cpu_us > 0 ? raw24h.cf_cpu_us / 1000 / inferences : LIVE_FALLBACK.avgCpuMsPerCall;

    const totalTrafficBytes =
      typeof raw24h.traffic_bytes === 'number' && raw24h.traffic_bytes > 0
        ? raw24h.traffic_bytes
        : 0;
    const trafficCount =
      typeof raw24h.traffic_measured_inferences === 'number' &&
      raw24h.traffic_measured_inferences > 0
        ? raw24h.traffic_measured_inferences
        : inferences;
    const egress = estimateEgressSavings(totalTrafficBytes);
    const egressMbPerCall =
      egress.egressBytes > 0
        ? egress.egressBytes / trafficCount / BYTES_PER_MB
        : LIVE_FALLBACK.egressMbPerCall;

    const billedGas24hUsd = billedGasNanos / NANOS_PER_USD;
    const actualCfCost24hUsd =
      raw24h.actual_total_nanos > 0 ? raw24h.actual_total_nanos / NANOS_PER_USD : billedGas24hUsd;
    const awsUsEastEgress24hUsd = egress.usEastNanos / NANOS_PER_USD;
    const awsApacEgress24hUsd = egress.apacGcpNanos / NANOS_PER_USD;
    const awsUsEastMultiple =
      billedGas24hUsd > 0 && awsUsEastEgress24hUsd > 0 ? awsUsEastEgress24hUsd / billedGas24hUsd : 0;
    const awsApacMultiple =
      billedGas24hUsd > 0 && awsApacEgress24hUsd > 0 ? awsApacEgress24hUsd / billedGas24hUsd : 0;

    live24h = {
      inferences,
      streamInferences: raw24h.stream_inferences,
      outputTokens: raw24h.billed_output_tokens,
      totalTrafficBytes,
      egressBytes: egress.egressBytes,
      egressMbPerCall,
      avgCpuMsPerCall,
      gasPerCallNanos,
      gasPerMillionUsd,
      billedGas24hUsd,
      actualCfCost24hUsd,
      awsUsEastEgress24hUsd,
      awsApacEgress24hUsd,
      awsUsEastMultiple,
      awsApacMultiple,
    };
  }

  const effectiveGasPerCallNanos = live24h
    ? live24h.gasPerCallNanos
    : lifetimeGasUsd !== null && lifetimeRequests !== null
      ? (lifetimeGasUsd * NANOS_PER_USD) / lifetimeRequests
      : LIVE_FALLBACK.gasPerCallNanos;

  const effectiveGasPerMillionUsd = (effectiveGasPerCallNanos * 1_000_000) / NANOS_PER_USD;
  const effectiveEgressMbPerCall = live24h
    ? live24h.egressMbPerCall
    : LIVE_FALLBACK.egressMbPerCall;
  const effectiveCpuMsPerCall = live24h ? live24h.avgCpuMsPerCall : LIVE_FALLBACK.avgCpuMsPerCall;

  const oneHourOpsCalls = Math.round(
    (BENCHMARK_RATES.defaultOpsHourlyUsd * NANOS_PER_USD) / effectiveGasPerCallNanos,
  );
  const budgetVpsBreakevenCalls = Math.round(
    (BENCHMARK_RATES.budgetVpsMonthlyUsd * NANOS_PER_USD) / effectiveGasPerCallNanos,
  );

  return {
    hasLive24h: live24h !== null,
    lifetimeRequests,
    lifetimeTokenUsd,
    lifetimeGasUsd,
    gasShareOfTokenPct,
    vsFivePercentMultiple,
    effectiveGasPerCallNanos,
    effectiveGasPerMillionUsd,
    effectiveEgressMbPerCall,
    effectiveCpuMsPerCall,
    effectiveTokenUsdPer1kCalls,
    oneHourOpsCalls,
    budgetVpsBreakevenCalls,
    live24h,
  };
}

export type ComparePresetId = 'solo' | 'heavy_agent' | 'team' | 'scale';

export type ComparePreset = {
  id: ComparePresetId;
  monthlyCalls: number;
  egressMbPerCall: number;
  opsHoursPerMonth: number;
};

export const COMPARE_PRESETS: readonly ComparePreset[] = [
  { id: 'solo', monthlyCalls: 5_000, egressMbPerCall: 1.5, opsHoursPerMonth: 0.5 },
  { id: 'heavy_agent', monthlyCalls: 50_000, egressMbPerCall: 2.2, opsHoursPerMonth: 1 },
  { id: 'team', monthlyCalls: 200_000, egressMbPerCall: 2.2, opsHoursPerMonth: 2 },
  { id: 'scale', monthlyCalls: 1_000_000, egressMbPerCall: 2.2, opsHoursPerMonth: 4 },
];

export type TcoInput = {
  monthlyCalls: number;
  egressMbPerCall: number;
  opsHoursPerMonth: number;
  opsHourlyUsd: number;
  includeOps: boolean;
};

export type TcoOptionId = 'norm' | 'budget_vps' | 'aws_min' | 'aws_apac' | 'prod_ha';

export type TcoOptionResult = {
  id: TcoOptionId;
  computeMonthlyUsd: number;
  egressMonthlyUsd: number;
  opsMonthlyUsd: number;
  totalMonthlyUsd: number;
  /** 相对 Norm 的倍数；Norm 自身恒为 1。 */
  ratioVsNorm: number;
};

export type TcoComparison = {
  monthlyEgressGb: number;
  options: readonly TcoOptionResult[];
  /** 同等月请求下按线上均价估算的 5% 抽成平台额外抽成（仅作相对参考）。 */
  estimatedAggregatorFeeMonthlyUsd: number;
  /** 仅纯云账单（不含人力）时，廉价 VPS 是否比 Norm 便宜。 */
  budgetVpsCheaperOnPureInfra: boolean;
};

function clampFinite(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function computeTcoComparison(input: TcoInput, live: LiveBenchmark): TcoComparison {
  const monthlyCalls = clampFinite(input.monthlyCalls, 100, 100_000_000, 50_000);
  const egressMbPerCall = clampFinite(
    input.egressMbPerCall,
    0.01,
    100,
    live.effectiveEgressMbPerCall,
  );
  const opsHoursPerMonth = clampFinite(input.opsHoursPerMonth, 0, 200, 1);
  const opsHourlyUsd = clampFinite(
    input.opsHourlyUsd,
    0,
    1_000,
    BENCHMARK_RATES.defaultOpsHourlyUsd,
  );

  const monthlyEgressGb = (monthlyCalls * egressMbPerCall * BYTES_PER_MB) / BYTES_PER_GB;
  const opsMonthlyUsd = input.includeOps ? opsHoursPerMonth * opsHourlyUsd : 0;

  const normTotalUsd = (monthlyCalls * live.effectiveGasPerCallNanos) / NANOS_PER_USD;
  const awsUsEastEgressUsd = monthlyEgressGb * BENCHMARK_RATES.awsUsEastEgressUsdPerGb;
  const awsApacEgressUsd = monthlyEgressGb * BENCHMARK_RATES.awsApacEgressUsdPerGb;

  const rawOptions: Array<Omit<TcoOptionResult, 'ratioVsNorm'>> = [
    {
      id: 'norm',
      computeMonthlyUsd: normTotalUsd,
      egressMonthlyUsd: 0,
      opsMonthlyUsd: 0,
      totalMonthlyUsd: normTotalUsd,
    },
    {
      id: 'budget_vps',
      computeMonthlyUsd: BENCHMARK_RATES.budgetVpsMonthlyUsd,
      egressMonthlyUsd: 0,
      opsMonthlyUsd,
      totalMonthlyUsd: BENCHMARK_RATES.budgetVpsMonthlyUsd + opsMonthlyUsd,
    },
    {
      id: 'aws_min',
      computeMonthlyUsd: BENCHMARK_RATES.awsEc2MinMonthlyUsd,
      egressMonthlyUsd: awsUsEastEgressUsd,
      opsMonthlyUsd,
      totalMonthlyUsd: BENCHMARK_RATES.awsEc2MinMonthlyUsd + awsUsEastEgressUsd + opsMonthlyUsd,
    },
    {
      id: 'aws_apac',
      computeMonthlyUsd: BENCHMARK_RATES.awsEc2MinMonthlyUsd,
      egressMonthlyUsd: awsApacEgressUsd,
      opsMonthlyUsd,
      totalMonthlyUsd: BENCHMARK_RATES.awsEc2MinMonthlyUsd + awsApacEgressUsd + opsMonthlyUsd,
    },
    {
      id: 'prod_ha',
      computeMonthlyUsd: BENCHMARK_RATES.prodHaMonthlyUsd,
      egressMonthlyUsd: awsUsEastEgressUsd,
      opsMonthlyUsd,
      totalMonthlyUsd: BENCHMARK_RATES.prodHaMonthlyUsd + awsUsEastEgressUsd + opsMonthlyUsd,
    },
  ];

  const denom = Math.max(normTotalUsd, 1e-6);
  const options: TcoOptionResult[] = rawOptions.map((item) => ({
    ...item,
    ratioVsNorm: item.id === 'norm' ? 1 : item.totalMonthlyUsd / denom,
  }));

  const estimatedMonthlyTokenUsd = (monthlyCalls / 1000) * live.effectiveTokenUsdPer1kCalls;
  const estimatedAggregatorFeeMonthlyUsd =
    estimatedMonthlyTokenUsd * BENCHMARK_RATES.aggregatorMarkupRate;

  return {
    monthlyEgressGb,
    options,
    estimatedAggregatorFeeMonthlyUsd,
    budgetVpsCheaperOnPureInfra: BENCHMARK_RATES.budgetVpsMonthlyUsd < normTotalUsd,
  };
}

/** 面向对比页大号数字卡的紧凑美元格式：小金额保留足够有效位，大金额干脆利落。 */
export function formatCompareUsd(usdValue: number): string {
  if (!Number.isFinite(usdValue) || usdValue < 0) return '—';
  if (usdValue === 0) return '$0';
  if (usdValue < 0.01) return `$${usdValue.toFixed(4)}`;
  if (usdValue < 1) return `$${usdValue.toFixed(3)}`;
  if (usdValue < 10) return `$${usdValue.toFixed(2)}`;
  if (usdValue < 1000) return `$${usdValue.toFixed(1)}`;
  return `$${Math.round(usdValue).toLocaleString('en-US')}`;
}

/** 格式化相对倍数（如 33.7×、410×）。 */
export function formatMultiple(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '—';
  if (ratio < 10) return `${ratio.toFixed(1)}×`;
  if (ratio < 100) return `${ratio.toFixed(1)}×`;
  return `${Math.round(ratio).toLocaleString('en-US')}×`;
}
