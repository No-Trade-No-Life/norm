import { describe, expect, it } from 'vitest';

import {
  BENCHMARK_RATES,
  COMPARE_PRESETS,
  LIVE_FALLBACK,
  computeTcoComparison,
  deriveLiveBenchmark,
  formatCompareUsd,
  formatMultiple,
} from '../web/src/lib/compare-benchmark';
import type { PublicStatsSnapshot } from '../web/src/lib/compare-benchmark';
import type { GasEpochsResponse } from '../web/src/types';

function makeSampleStats(): PublicStatsSnapshot {
  return {
    requests: 90_222,
    gas_spend_nanos: 597_744_579,
    token_spend_nanos: 4_919_863_133_342,
  };
}

function makeSampleGasEpochs(): GasEpochsResponse {
  return {
    params: {
      algorithm: 'dual_channel_reservoir_pi_v3',
      window_seconds: 86_400,
      cpu: { min_multiplier_bps: 3500, max_multiplier_bps: 25_000 },
      read_subsidy: {
        min_bps: 0,
        max_bps: 5000,
        max_accountable_read_ratio_bps: 20_000,
      },
    },
    active: {
      epoch_id: 19,
      effective_at: 1_798_848_042,
      cpu_multiplier_bps: 10_202,
      cpu_base: 571,
      cpu_per_kb: 143,
      cpu_bridge: 82,
      cpu_stream: 41,
      read_subsidy_bps: 3762,
    },
    live_24h: {
      window_start: 1_798_762_238,
      window_end: 1_798_848_638,
      fetched_at: 1_798_848_638,
      source: 'analytics_sql',
      cf_invocations: 10_271,
      cf_cpu_us: 386_250_336,
      cf_log_events: 111,
      cf_d1_rows_read: 6_805_257,
      cf_d1_rows_written: 11_188,
      cf_d1_read_queries: 34_619,
      cf_d1_write_queries: 10_884,
      cf_d1_storage_bytes: 35_934_210,
      cf_ae_writes: 4_884,
      cf_ae_reads: null,
      billed_inferences: 4_884,
      billed_output_tokens: 7_668_230,
      stream_inferences: 4_334,
      bridged_inferences: 379,
      external_transfers: 353,
      traffic_bytes: 21_522_237_594,
      traffic_measured_inferences: 4_884,
      gas_fee_total_nanos: 28_735_991,
      billed_gas_total_nanos: 28_735_991,
      billed_worker_invocation_nanos: 1_465_200,
      billed_log_event_nanos: 48_840,
      billed_cpu_nanos: 7_634_561,
      billed_direct_gas_nanos: 20_880_679,
      billed_read_subsidy_nanos: 7_855_312,
      billed_d1_read_nanos: 24_420,
      billed_d1_write_nanos: 10_486_658,
      billed_ae_write_nanos: 1_221_000,
      actual_worker_invocation_nanos: 3_081_300,
      actual_cpu_nanos: 7_725_007,
      actual_log_event_nanos: 66_600,
      actual_d1_read_nanos: 6_805_257,
      actual_d1_write_nanos: 11_188_000,
      actual_d1_storage_nanos: 898_355,
      actual_ae_write_nanos: 1_221_000,
      actual_total_nanos: 30_985_519,
      datasets: { workers: true, d1: true, d1_storage: true, ae_writes: true, logs: true },
    },
    epochs: [],
  };
}

describe('deriveLiveBenchmark', () => {
  it('使用线上真实 stats 与 live_24h 精确派生所有实测对比指标', () => {
    const live = deriveLiveBenchmark(makeSampleStats(), makeSampleGasEpochs());
    expect(live.hasLive24h).toBe(true);
    expect(live.lifetimeRequests).toBe(90_222);
    expect(live.lifetimeTokenUsd).toBeCloseTo(4919.863, 2);
    expect(live.lifetimeGasUsd).toBeCloseTo(0.5977, 3);
    expect(live.gasShareOfTokenPct).toBeCloseTo(0.01215, 4);
    expect(live.vsFivePercentMultiple).toBeGreaterThan(400);

    expect(live.live24h).not.toBeNull();
    expect(live.live24h!.gasPerMillionUsd).toBeCloseTo(5.884, 2);
    expect(live.live24h!.avgCpuMsPerCall).toBeCloseTo(79.08, 1);
    expect(live.live24h!.egressMbPerCall).toBeCloseTo(2.203, 2);
    // 10.761 GB * $0.09 = $0.9685 vs $0.02874 -> ~33.7x
    expect(live.live24h!.awsUsEastMultiple).toBeCloseTo(33.7, 1);
    // 10.761 GB * $0.12 = $1.2913 vs $0.02874 -> ~44.9x
    expect(live.live24h!.awsApacMultiple).toBeCloseTo(44.9, 1);
    // $50 / ($5.884 / 1M) ≈ 8.5M calls
    expect(live.oneHourOpsCalls).toBeGreaterThan(8_000_000);
    // $4.8 / ($5.884 / 1M) ≈ 816k calls
    expect(live.budgetVpsBreakevenCalls).toBeGreaterThan(800_000);
  });

  it('无数据时安全回退至保守默认值，不出现 NaN 或 Infinity', () => {
    const live = deriveLiveBenchmark(undefined, undefined);
    expect(live.hasLive24h).toBe(false);
    expect(live.live24h).toBeNull();
    expect(live.effectiveGasPerCallNanos).toBe(LIVE_FALLBACK.gasPerCallNanos);
    expect(live.effectiveEgressMbPerCall).toBe(LIVE_FALLBACK.egressMbPerCall);
    expect(live.effectiveCpuMsPerCall).toBe(LIVE_FALLBACK.avgCpuMsPerCall);
    expect(Number.isFinite(live.oneHourOpsCalls)).toBe(true);
    expect(Number.isFinite(live.budgetVpsBreakevenCalls)).toBe(true);
  });
});

describe('computeTcoComparison', () => {
  it('在重度 Agent 档位（50k 次/月）下正确拆分常驻机费、出站流量费与运维人力', () => {
    const live = deriveLiveBenchmark(makeSampleStats(), makeSampleGasEpochs());
    const preset = COMPARE_PRESETS.find((p) => p.id === 'heavy_agent')!;
    const result = computeTcoComparison(
      {
        monthlyCalls: preset.monthlyCalls,
        egressMbPerCall: preset.egressMbPerCall,
        opsHoursPerMonth: preset.opsHoursPerMonth,
        opsHourlyUsd: BENCHMARK_RATES.defaultOpsHourlyUsd,
        includeOps: true,
      },
      live,
    );

    expect(result.monthlyEgressGb).toBeCloseTo(110, 4);
    const byId = new Map(result.options.map((o) => [o.id, o]));
    const norm = byId.get('norm')!;
    const awsMin = byId.get('aws_min')!;
    const budgetVps = byId.get('budget_vps')!;

    expect(norm.totalMonthlyUsd).toBeCloseTo(0.294, 2);
    expect(norm.egressMonthlyUsd).toBe(0);
    expect(norm.opsMonthlyUsd).toBe(0);
    expect(norm.ratioVsNorm).toBe(1);

    // AWS EC2 min = $17.4 + 110 * $0.09 ($9.9) + $50 = $77.3
    expect(awsMin.egressMonthlyUsd).toBeCloseTo(9.9, 2);
    expect(awsMin.totalMonthlyUsd).toBeCloseTo(77.3, 2);
    expect(awsMin.ratioVsNorm).toBeGreaterThan(200);

    // Budget VPS = $4.8 + $50 = $54.8
    expect(budgetVps.totalMonthlyUsd).toBeCloseTo(54.8, 2);
    expect(result.budgetVpsCheaperOnPureInfra).toBe(false);
  });

  it('在 1M 次/月且关闭运维人力时，坦诚标出廉价单点 VPS 纯云账面低于 Norm', () => {
    const live = deriveLiveBenchmark(makeSampleStats(), makeSampleGasEpochs());
    const result = computeTcoComparison(
      {
        monthlyCalls: 1_000_000,
        egressMbPerCall: 2.2,
        opsHoursPerMonth: 0,
        opsHourlyUsd: 50,
        includeOps: false,
      },
      live,
    );

    expect(result.budgetVpsCheaperOnPureInfra).toBe(true);
    const byId = new Map(result.options.map((o) => [o.id, o]));
    // 1M * 2.2MB = 2200 GB -> AWS 美东仅出站就 $198 + $17.4 = $215.4
    expect(byId.get('aws_min')!.egressMonthlyUsd).toBeCloseTo(198, 1);
    expect(byId.get('norm')!.totalMonthlyUsd).toBeCloseTo(5.88, 1);
  });

  it('格式化函数对小额、大额和非法值均输出干净字符串', () => {
    expect(formatCompareUsd(0)).toBe('$0');
    expect(formatCompareUsd(0.0059)).toBe('$0.0059');
    expect(formatCompareUsd(0.0287)).toBe('$0.029');
    expect(formatCompareUsd(5.884)).toBe('$5.88');
    expect(formatCompareUsd(77.3)).toBe('$77.3');
    expect(formatCompareUsd(1250)).toBe('$1,250');
    expect(formatCompareUsd(Number.NaN)).toBe('—');
    expect(formatMultiple(33.72)).toBe('33.7×');
    expect(formatMultiple(411.6)).toBe('412×');
    expect(formatMultiple(0)).toBe('—');
  });
});
