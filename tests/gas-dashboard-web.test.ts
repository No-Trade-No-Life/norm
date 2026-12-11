import { describe, expect, it } from 'vitest';

import {
  buildCompositionBars,
  buildEpochChartSeries,
  buildRateCompareRows,
  clampTrackPct,
  extractActiveRates,
  extractBaselineRates,
  formatSignedNanosCompact,
  nextDailyUtcCron,
  typicalRequestGas,
} from '../web/src/lib/gas-dashboard';
import type { GasEpoch, GasEpochsResponse } from '../web/src/types';

function makeEpoch(overrides: Partial<GasEpoch> = {}): GasEpoch {
  return {
    epoch_id: 1,
    effective_at: 1_797_033_600, // 2026-12-12 00:00 UTC
    window_start: 1_796_947_200,
    window_end: 1_797_033_600,
    cf_invocations: 2_600,
    cf_cpu_us: 120_000_000,
    cf_d1_rows_read: 50_000,
    cf_d1_rows_written: 4_200,
    billed_inferences: 2_000,
    billed_output_tokens: 900_000,
    billed_cpu_nanos: 2_100_000,
    billed_read_subsidy_nanos: 0,
    actual_cpu_nanos: 2_400_000,
    actual_read_cost_nanos: 180_000,
    accountable_read_cost_nanos: 180_000,
    read_ratio_bps: 3_000,
    read_anomaly_clamped: 0,
    cpu_ff_bps: 10_400,
    cpu_pool_nanos: -300_000,
    read_ff_nanos: 18,
    read_pool_nanos: -180_000,
    cpu_multiplier_bps: 10_650,
    cpu_base_nanos: 594,
    cpu_per_kb_nanos: 477,
    cpu_bridge_nanos: 107,
    cpu_stream_nanos: 64,
    read_subsidy_nanos: 35,
    trigger_source: 'cron',
    skipped_reason: null,
    created_at: 1_797_033_600,
    ...overrides,
  };
}

describe('gas-dashboard 前端纯计算逻辑', () => {
  it('正确提取静态基准与动态生效费率并计算差额与典型请求总 Gas', () => {
    const resp: GasEpochsResponse = {
      params: {
        algorithm: 'dual_channel_reservoir_pi_v1',
        window_seconds: 86_400,
        cpu: {
          base_cpu_base: 558,
          base_cpu_per_kb: 448,
          base_cpu_bridge: 100,
          base_cpu_stream: 60,
          min_multiplier_bps: 3_500,
          max_multiplier_bps: 25_000,
        },
        read_subsidy: {
          min_nanos: 0,
          max_nanos: 500,
          max_accountable_read_ratio_bps: 30_000,
        },
      },
      active: {
        epoch_id: 1,
        effective_at: 1_797_033_600,
        cpu_multiplier_bps: 10_650,
        cpu_base: 594,
        cpu_per_kb: 477,
        cpu_bridge: 107,
        cpu_stream: 64,
        read_subsidy: 35,
      },
      epochs: [makeEpoch()],
    };

    const baseline = extractBaselineRates(resp);
    const active = extractActiveRates(resp);
    expect(baseline).toEqual({ cpu_base: 558, cpu_per_kb: 448, cpu_bridge: 100, cpu_stream: 60, read_subsidy: 0 });
    expect(typicalRequestGas(baseline).direct).toBe(315 + 2_250 + 558);
    expect(typicalRequestGas(active).direct).toBe(315 + 2_250 + 594 + 35);

    const rows = buildRateCompareRows(baseline, active);
    expect(rows).toHaveLength(8);
    expect(rows.find((r) => r.id === 'cpu_base')?.delta).toBe(36);
    expect(rows.find((r) => r.id === 'read_subsidy')?.delta).toBe(35);
    expect(rows.find((r) => r.id === 'read_subsidy')?.deltaPct).toBeNull();
    expect(rows.find((r) => r.id === 'typical_direct')?.delta).toBe(71);

    const bars = buildCompositionBars(baseline, active);
    expect(bars).toHaveLength(6);
    expect(bars.find((b) => b.id === 'direct_now')?.total).toBe(typicalRequestGas(active).direct);
  });

  it('将倒序 epoch 转为时间正序图表序列并准确换算单位', () => {
    const ep2 = makeEpoch({ epoch_id: 2, effective_at: 1_797_120_000, cpu_multiplier_bps: 11_200, read_anomaly_clamped: 1 });
    const ep1 = makeEpoch({ epoch_id: 1, effective_at: 1_797_033_600, cpu_multiplier_bps: 10_650 });
    const series = buildEpochChartSeries([ep2, ep1]);
    expect(series.map((s) => s.epochId)).toEqual([1, 2]);
    expect(series[0].cpuMultPct).toBe(106.5);
    expect(series[0].actualCpuK).toBe(2400);
    expect(series[0].cpuPoolK).toBe(-300);
    expect(series[1].clamped).toBe(true);
  });

  it('护栏轨比例、倒计时与符号缩写格式正确', () => {
    expect(clampTrackPct(100, 35, 250)).toBeCloseTo((65 / 215) * 100, 3);
    expect(clampTrackPct(0, 0, 500)).toBe(0);
    expect(clampTrackPct(900, 0, 500)).toBe(100);
    expect(formatSignedNanosCompact(1_250_000)).toBe('+1.25M');
    expect(formatSignedNanosCompact(-35_400)).toBe('-35.4k');
    expect(formatSignedNanosCompact(0)).toBe('0');

    const cron = nextDailyUtcCron(Date.UTC(2026, 11, 11, 20, 30, 0));
    expect(cron.nextUtcLabel).toBe('2026-12-12 00:00');
    expect(cron.countdown).toBe('3h 30m');
  });
});
