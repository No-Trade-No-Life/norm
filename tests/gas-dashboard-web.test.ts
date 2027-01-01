import { describe, expect, it } from 'vitest';

import {
  buildCompositionBars,
  buildEpochChartSeries,
  buildRateCompareRows,
  estimateInferenceGas,
  clampTrackPct,
  extractActiveRates,
  extractBaselineRates,
  formatSignedNanosCompact,
  nextDailyUtcCron,
  typicalRequestGas,
} from '../web/src/lib/gas-dashboard';
import {
  buildReconciliationFromEpoch,
  buildReconciliationFromLive,
  buildSiteCostOverviewFromEpochs,
  buildSiteCostOverviewFromLifetime,
  buildSiteCostOverviewFromLive,
  DEFAULT_CF_OFFICIAL_RATES,
  formatBytesCompact,
  formatUsdFromNanos,
} from '../web/src/lib/gas-reconciliation';
import { bytes, bytesExact, EGRESS_USD_PER_GB_APAC_GCP, EGRESS_USD_PER_GB_AWS_US_EAST, estimateEgressSavings, usd } from '../web/src/lib/format';
import type { GasEpoch, GasEpochsResponse, LiveGasTelemetry24h } from '../web/src/types';

function makeEpoch(overrides: Partial<GasEpoch> = {}): GasEpoch {
  return {
    epoch_id: 1,
    algorithm_version: 'dual_channel_reservoir_pi_v2',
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
    read_ff_nanos: 0,
    read_ff_bps: 450,
    read_pool_nanos: -180_000,
    direct_gas_ewma_nanos: 8_000_000,
    cpu_multiplier_bps: 10_650,
    cpu_base_nanos: 594,
    cpu_per_kb_nanos: 477,
    cpu_bridge_nanos: 107,
    cpu_stream_nanos: 64,
    read_subsidy_nanos: 0,
    read_subsidy_bps: 500,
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
        algorithm: 'dual_channel_reservoir_pi_v2',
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
          min_bps: 0,
          max_bps: 5_000,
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
        read_subsidy_bps: 500,
      },
      epochs: [makeEpoch()],
    };

    const baseline = extractBaselineRates(resp);
    const active = extractActiveRates(resp);
    expect(baseline).toEqual({ cpu_base: 558, cpu_per_kb: 448, cpu_bridge: 100, cpu_stream: 60, read_subsidy_bps: 0 });
    expect(typicalRequestGas(baseline).direct).toBe(315 + 2_250 + 558);
    const expectedActiveDirect = Math.ceil(((315 + 2_250 + 594) * 10_500) / 10_000);
    expect(typicalRequestGas(active).direct).toBe(expectedActiveDirect);

    const rows = buildRateCompareRows(baseline, active);
    expect(rows).toHaveLength(8);
    expect(rows.find((r) => r.id === 'cpu_base')?.delta).toBe(36);
    expect(rows.find((r) => r.id === 'read_subsidy_bps')?.delta).toBe(500);
    expect(rows.find((r) => r.id === 'read_subsidy_bps')?.deltaPct).toBeNull();
    expect(rows.find((r) => r.id === 'typical_direct')?.delta).toBe(expectedActiveDirect - (315 + 2_250 + 558));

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

  it('将实时 24h 与历史 Epoch 物理真值逐项映射为 8 行官方价与账单对账明细', () => {
    const live: LiveGasTelemetry24h = {
      window_start: 1_797_206_400,
      window_end: 1_797_292_800,
      fetched_at: 1_797_292_800,
      source: 'analytics_sql',
      cf_invocations: 3_000,
      cf_cpu_us: 200_000_000,
      cf_log_events: 6,
      cf_d1_rows_read: 2_000_000,
      cf_d1_rows_written: 4_500,
      cf_d1_read_queries: 12_000,
      cf_d1_write_queries: 2_500,
      cf_d1_storage_bytes: 15_000_000,
      cf_ae_writes: 2_000,
      cf_ae_reads: null,
      billed_inferences: 2_000,
      billed_output_tokens: 1_000_000,
      stream_inferences: 1_500,
      bridged_inferences: 200,
      external_transfers: 100,
      gas_fee_total_nanos: 10_500_000,
      billed_gas_total_nanos: 10_400_000,
      billed_worker_invocation_nanos: 600_000,
      billed_log_event_nanos: 20_000,
      billed_cpu_nanos: 4_200_000,
      billed_read_subsidy_nanos: 80_000,
      billed_d1_read_nanos: 10_000,
      billed_d1_write_nanos: 4_100_000,
      billed_ae_write_nanos: 500_000,
      actual_worker_invocation_nanos: 900_000,
      actual_cpu_nanos: 4_000_000,
      actual_log_event_nanos: 3_600,
      actual_d1_read_nanos: 2_000_000,
      actual_d1_write_nanos: 4_500_000,
      actual_d1_storage_nanos: 375_000,
      actual_ae_write_nanos: 500_000,
      actual_total_nanos: 12_278_600,
      datasets: { workers: true, d1: true, d1_storage: true, ae_writes: true, logs: true },
    };

    const liveView = buildReconciliationFromLive(live, DEFAULT_CF_OFFICIAL_RATES);
    expect(liveView.rows).toHaveLength(8);
    expect(liveView.rows.find((r) => r.id === 'd1_storage')?.usageText).toBe('15.00 MB');
    expect(liveView.rows.find((r) => r.id === 'd1_storage')?.cfCostNanos).toBe(375_000);
    expect(liveView.rows.find((r) => r.id === 'ae_write')?.deltaNanos).toBe(0);
    expect(liveView.rows.find((r) => r.id === 'ae_read')?.observed).toBe(false);
    expect(liveView.rows.find((r) => r.id === 'ae_read')?.listPriceText).toBe('$1.00 / 1M queries');
    expect(liveView.normTotalIsExact).toBe(true);
    expect(liveView.coveragePct).toBeCloseTo((10_400_000 / 12_278_600) * 100, 2);

    const epView = buildReconciliationFromEpoch(
      makeEpoch({ cf_d1_storage_bytes: 14_753_792, cf_ae_writes: 2_000, cf_log_events: 5, billed_gas_total_nanos: 7_500_000 }),
      DEFAULT_CF_OFFICIAL_RATES,
    );
    expect(epView.mode).toBe('epoch');
    expect(epView.rows).toHaveLength(8);
    expect(epView.channelA.nextMultBps).toBe(10_650);
    expect(epView.channelB.nextReadSubsidyBps).toBe(500);
    expect(formatBytesCompact(14_753_792)).toBe('14.75 MB');
    expect(formatUsdFromNanos(11_670_840)).toBe('$0.0117');
  });

  it('estimateInferenceGas separates fixed constants from the 2 auto-tuned knobs accurately', () => {
    const baseline = {
      cpu_base: 558,
      cpu_per_kb: 448,
      cpu_bridge: 100,
      cpu_stream: 60,
      read_subsidy_bps: 0,
    };
    const active = {
      cpu_base: 540,
      cpu_per_kb: 433,
      cpu_bridge: 97,
      cpu_stream: 58,
      read_subsidy_bps: 1_000, // +10.00%
    };

    // 256 tokens -> 1 KB, stream=true, own upstream (2 D1 writes)
    const s1 = estimateInferenceGas(baseline, active, {
      outputTokens: 256,
      stream: true,
      bridged: false,
      publicPool: false,
    });
    expect(s1.outputKb).toBe(1);
    expect(s1.fixedTotal).toBe(2_565);
    expect(s1.cpuTotal).toBe(540 + 433 + 58);
    expect(s1.baselineCpuTotal).toBe(558 + 448 + 60);
    expect(s1.cpuDeltaVsBaseline).toBe(-35);
    expect(s1.directGasTotal).toBe(2_565 + 1_031);
    expect(s1.totalNanos).toBe(Math.ceil((3_596 * 11_000) / 10_000));
    expect(s1.readSubsidy).toBe(s1.totalNanos - s1.directGasTotal);
    expect(s1.fixedSharePct + s1.autoSharePct).toBeCloseTo(100, 6);

    // Public pool adds +1 D1 write (+1,000 fixed), bridged adds cpu_bridge, 1025 tokens -> 5 KB
    // 按 DirectGas 等比分摊：重请求承担的通道 B 绝对额严格大于轻请求
    const s2 = estimateInferenceGas(baseline, active, {
      outputTokens: 1_025,
      stream: false,
      bridged: true,
      publicPool: true,
      extraD1ReadRows: 8,
    });
    expect(s2.outputKb).toBe(5);
    expect(s2.d1ReadRows).toBe(13);
    expect(s2.d1WriteRows).toBe(3);
    expect(s2.fixedTotal).toBe(300 + 10 + 13 + 3_000 + 250);
    expect(s2.cpuTotal).toBe(540 + 5 * 433 + 97);
    expect(s2.directGasTotal).toBe(s2.fixedTotal + s2.cpuTotal);
    expect(s2.totalNanos).toBe(Math.ceil((s2.directGasTotal * 11_000) / 10_000));
    expect(s2.readSubsidy).toBeGreaterThan(s1.readSubsidy);

    // 0 tokens -> 0 KB
    const s0 = estimateInferenceGas(baseline, active, {
      outputTokens: 0,
      stream: false,
      bridged: false,
      publicPool: false,
    });
    expect(s0.outputKb).toBe(0);
    expect(s0.cpuTotal).toBe(540);
    expect(s0.fixedTotal).toBe(2_565);
  });

  it('buildReconciliationFromEpoch 按现金口径扣除新增自用透支 ΔD 并计算现金覆盖率', () => {
    const epView = buildReconciliationFromEpoch(
      makeEpoch({
        cf_d1_storage_bytes: 10_000_000,
        cf_ae_writes: 2_000,
        billed_gas_total_nanos: 10_000_000,
        overdraft_deficit_nanos: 1_500_000,
        overdraft_delta_nanos: 1_000_000,
        accountable_overdraft_nanos: 952_381,
        overdraft_anomaly_clamped: 0,
      }),
      DEFAULT_CF_OFFICIAL_RATES,
    );
    expect(epView.overdraft.deficitNanos).toBe(1_500_000);
    expect(epView.overdraft.deltaNanos).toBe(1_000_000);
    expect(epView.overdraft.cashGasTotalNanos).toBe(9_000_000);
    expect(epView.overdraft.clamped).toBe(false);
    expect(epView.coveragePct).toBeCloseTo((9_000_000 / epView.cfTotalNanos) * 100, 2);
  });
});

describe('流量字节格式化与 live_24h 流量透传', () => {
  it('bytes 与 bytesExact 正确按十进制 SI 单位输出并处理边界值', () => {
    expect(bytes(null)).toBe('—');
    expect(bytes(0)).toBe('0 B');
    expect(bytes(512)).toBe('512 B');
    expect(bytes(1_500)).toBe('1.5 KB');
    expect(bytes(12_400)).toBe('12.4 KB');
    expect(bytes(2_560_000)).toBe('2.56 MB');
    expect(bytes(1_500_000_000)).toBe('1.5 GB');
    expect(bytesExact(184_320)).toBe('184,320 B');
    expect(bytesExact(undefined)).toBe('—');
  });

  it('buildReconciliationFromLive 透传 24h 全站流量与已计量请求数，旧 Epoch 返回 null', () => {
    const live: LiveGasTelemetry24h = {
      window_start: 1_797_000_000,
      window_end: 1_797_086_400,
      fetched_at: 1_797_086_400,
      source: 'analytics_sql',
      cf_invocations: 3_000,
      cf_cpu_us: 120_000_000,
      cf_log_events: 10,
      cf_d1_rows_read: 50_000,
      cf_d1_rows_written: 4_000,
      cf_d1_read_queries: 2_000,
      cf_d1_write_queries: 1_000,
      cf_d1_storage_bytes: 10_000_000,
      cf_ae_writes: 2_000,
      cf_ae_reads: null,
      billed_inferences: 2_000,
      billed_output_tokens: 900_000,
      stream_inferences: 1_000,
      bridged_inferences: 200,
      external_transfers: 50,
      traffic_bytes: 84_000_000,
      traffic_measured_inferences: 1_500,
      gas_fee_total_nanos: 8_000_000,
      billed_gas_total_nanos: 8_000_000,
      billed_worker_invocation_nanos: 600_000,
      billed_log_event_nanos: 20_000,
      billed_cpu_nanos: 2_000_000,
      billed_read_subsidy_nanos: 200_000,
      billed_d1_read_nanos: 10_000,
      billed_d1_write_nanos: 4_050_000,
      billed_ae_write_nanos: 500_000,
      actual_worker_invocation_nanos: 900_000,
      actual_cpu_nanos: 2_400_000,
      actual_log_event_nanos: 6_000,
      actual_d1_read_nanos: 50_000,
      actual_d1_write_nanos: 4_000_000,
      actual_d1_storage_nanos: 250_000,
      actual_ae_write_nanos: 500_000,
      actual_total_nanos: 8_106_000,
      datasets: { workers: true, d1: true, d1_storage: true, ae_writes: true, logs: true },
    };
    const liveView = buildReconciliationFromLive(live, DEFAULT_CF_OFFICIAL_RATES);
    expect(liveView.trafficBytes).toBe(84_000_000);
    expect(liveView.trafficMeasuredInferences).toBe(1_500);

    const epochView = buildReconciliationFromEpoch(makeEpoch(), DEFAULT_CF_OFFICIAL_RATES);
    expect(epochView.trafficBytes).toBeNull();
    expect(epochView.trafficMeasuredInferences).toBeNull();
  });

  it('estimateEgressSavings 按出站折半口径计算 AWS 美东 $0.09/GB 与亚太/GCP $0.12/GB 等效省下的流量费', () => {
    expect(EGRESS_USD_PER_GB_AWS_US_EAST).toBe(0.09);
    expect(EGRESS_USD_PER_GB_APAC_GCP).toBe(0.12);

    // 边界：0 / 负数 / 缺值 / 非有限数均归零
    for (const bad of [0, -100, null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(estimateEgressSavings(bad)).toEqual({ egressBytes: 0, usEastNanos: 0, apacGcpNanos: 0 });
    }

    // 2 GB 四段中转流量 → 1 GB 折半出站 → $0.09（AWS 美东） / $0.12（亚太/GCP）
    const twoGb = estimateEgressSavings(2_000_000_000);
    expect(twoGb.egressBytes).toBe(1_000_000_000);
    expect(twoGb.usEastNanos).toBe(90_000_000);
    expect(twoGb.apacGcpNanos).toBe(120_000_000);
    expect(usd(twoGb.usEastNanos)).toBe('$0.09');
    expect(usd(twoGb.apacGcpNanos)).toBe('$0.12');

    // 实测样本：420.1 MB → 210.05 MB 出站 → $0.0189 / $0.0252
    const sample = estimateEgressSavings(420_100_000);
    expect(sample.egressBytes).toBe(210_050_000);
    expect(sample.usEastNanos).toBe(18_904_500);
    expect(sample.apacGcpNanos).toBe(25_206_000);
    expect(usd(sample.usEastNanos)).toBe('$0.0189');
    expect(usd(sample.apacGcpNanos)).toBe('$0.0252');

    // 大量级：2 TB → 1 TB 出站 → $90.00 / $120.00
    const twoTb = estimateEgressSavings(2_000_000_000_000);
    expect(twoTb.egressBytes).toBe(1_000_000_000_000);
    expect(usd(twoTb.usEastNanos)).toBe('$90.00');
    expect(usd(twoTb.apacGcpNanos)).toBe('$120.00');
  });

  it('buildSiteCostOverview 按官方超额单价逐项加总（不扣套餐免费额度），7 项之和严格等于总支出且全周期/近24h同口径', () => {
    const ep1 = makeEpoch({
      epoch_id: 1,
      window_start: 1_796_947_200,
      window_end: 1_797_033_600,
      cf_invocations: 5_000,
      cf_cpu_us: 200_000_000,
      actual_cpu_nanos: 4_000_000,
      cf_d1_rows_read: 3_000_000,
      cf_d1_rows_written: 5_000,
      cf_d1_storage_bytes: 20_000_000, // 0.02 GB -> 500,000 nUSD
      cf_ae_writes: 2_000,
      cf_log_events: 50,
      billed_inferences: 2_000,
      billed_gas_total_nanos: 12_000_000,
      overdraft_deficit_nanos: null,
    });
    const ep2 = makeEpoch({
      epoch_id: 2,
      window_start: 1_797_033_600,
      window_end: 1_797_120_000,
      cf_invocations: 6_000,
      cf_cpu_us: 250_000_000,
      actual_cpu_nanos: 5_000_000,
      cf_d1_rows_read: 4_000_000,
      cf_d1_rows_written: 6_000,
      cf_d1_storage_bytes: 40_000_000, // 0.04 GB -> 1,000,000 nUSD
      cf_ae_writes: 2_500,
      cf_log_events: 100,
      billed_inferences: 2_500,
      billed_gas_total_nanos: 15_000_000,
      overdraft_deficit_nanos: 2_000_000,
    });

    const fromEpochs = buildSiteCostOverviewFromEpochs([ep2, ep1], DEFAULT_CF_OFFICIAL_RATES)!;
    const fromLifetime = buildSiteCostOverviewFromLifetime(
      {
        epoch_count: 2,
        window_start: ep1.window_start,
        window_end: ep2.window_end,
        cf_invocations: 11_000,
        cf_cpu_us: 450_000_000,
        cf_d1_rows_read: 7_000_000,
        cf_d1_rows_written: 11_000,
        cf_d1_storage_byte_days: 60_000_000,
        cf_ae_writes: 4_500,
        cf_log_events: 150,
        actual_cpu_nanos: 9_000_000,
        billed_inferences: 4_500,
        billed_gas_total_nanos: 27_000_000,
        billed_gas_exact_epochs: 2,
        latest_overdraft_deficit_nanos: 2_000_000,
      },
      DEFAULT_CF_OFFICIAL_RATES,
    );

    // 7 项精确核验：
    // inv: 11000*300 = 3,300,000
    // cpu: 9,000,000
    // d1_read: 7,000,000
    // d1_write: 11,000*1000 = 11,000,000
    // d1_storage: 0.06*25,000,000 = 1,500,000
    // ae_write: 4,500*250 = 1,125,000
    // logs: 150*600 = 90,000
    const expectedTotal = 3_300_000 + 9_000_000 + 7_000_000 + 11_000_000 + 1_500_000 + 1_125_000 + 90_000;
    expect(fromLifetime.totalCostNanos).toBe(expectedTotal);
    expect(fromEpochs.totalCostNanos).toBe(expectedTotal);
    expect(fromLifetime.items.reduce((s, item) => s + item.costNanos, 0)).toBe(fromLifetime.totalCostNanos);
    expect(fromLifetime.items[0].id).toBe('d1_write');
    expect(fromLifetime.items[1].id).toBe('worker_cpu');
    expect(fromLifetime.gasRevenueNanos).toBe(27_000_000);
    expect(fromLifetime.cashRevenueNanos).toBe(25_000_000);
    expect(fromLifetime.netDeltaNanos).toBe(27_000_000 - expectedTotal);
    expect(fromLifetime.coveragePct).toBeCloseTo((27_000_000 / expectedTotal) * 100, 5);

    const live: LiveGasTelemetry24h = {
      window_start: 1_797_120_000,
      window_end: 1_797_206_400,
      fetched_at: 1_797_206_400,
      source: 'analytics_sql',
      cf_invocations: 4_000,
      cf_cpu_us: 150_000_000,
      cf_log_events: 80,
      cf_d1_rows_read: 2_000_000,
      cf_d1_rows_written: 4_000,
      cf_d1_read_queries: 10_000,
      cf_d1_write_queries: 3_500,
      cf_d1_storage_bytes: 30_000_000,
      cf_ae_writes: 1_600,
      cf_ae_reads: null,
      billed_inferences: 1_600,
      billed_output_tokens: 800_000,
      stream_inferences: 1_400,
      bridged_inferences: 200,
      external_transfers: 300,
      gas_fee_total_nanos: 10_500_000,
      billed_gas_total_nanos: 10_500_000,
      billed_worker_invocation_nanos: 480_000,
      billed_log_event_nanos: 16_000,
      billed_cpu_nanos: 2_800_000,
      billed_direct_gas_nanos: 8_000_000,
      billed_read_subsidy_nanos: 2_500_000,
      billed_d1_read_nanos: 8_000,
      billed_d1_write_nanos: 4_296_000,
      billed_ae_write_nanos: 400_000,
      actual_worker_invocation_nanos: 1_200_000,
      actual_cpu_nanos: 3_000_000,
      actual_log_event_nanos: 48_000,
      actual_d1_read_nanos: 2_000_000,
      actual_d1_write_nanos: 4_000_000,
      actual_d1_storage_nanos: 750_000,
      actual_ae_write_nanos: 400_000,
      actual_total_nanos: 11_398_000,
      overdraft_deficit_nanos: 1_500_000,
      overdraft_delta_nanos: 200_000,
      datasets: { workers: true, d1: true, d1_storage: true, ae_writes: true, logs: true },
    };
    const fromLive = buildSiteCostOverviewFromLive(live, DEFAULT_CF_OFFICIAL_RATES);
    expect(fromLive.totalCostNanos).toBe(11_398_000);
    expect(fromLive.items.reduce((s, item) => s + item.costNanos, 0)).toBe(fromLive.totalCostNanos);
    expect(fromLive.cashRevenueNanos).toBe(10_300_000);
    expect(fromLive.netDeltaNanos).toBe(10_500_000 - 11_398_000);
  });
});
