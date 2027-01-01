/**
 * 自动 Gas 双通道水库 PI 控制器（v2：通道 A 独立校准 CPU + 通道 B 按直接 Gas 等比乘数摊销公共开销）。
 *
 *   - 通道 A（cpu_multiplier_bps）：对账全站实测 CPU，按统一乘数缩放四项 CPU 单价，守住「谁用谁付」；
 *   - 通道 B（read_subsidy_bps）：仅对账非 CPU 的未落账公共基础设施成本（未收费调用 + 未计费 D1 行读/行写
 *     + D1 存储日成本），作为乘数 (1 + read_subsidy_bps / 10000) 作用于每笔请求的直接 Gas（DirectGas），
 *     让本身消耗 Gas 更多的人按相同比例承担公共维护成本、所有人体感一致；配齐硬封顶、速率限幅与异常读写比截断。
 */
import type { Env } from './env';
import {
  GAS_OUTPUT_BYTES_PER_TOKEN,
  GAS_SCHEDULE,
  type DynamicGasRates,
  DEFAULT_DYNAMIC_GAS_RATES,
} from './gas';
import { CF_OFFICIAL_RATES, d1StorageDailyCostNanos } from './gas-telemetry';
import { nowSeconds } from './ids';
import { logError } from './log';

export const GAS_CONTROLLER_ALGORITHM_V1 = 'dual_channel_reservoir_pi_v1' as const;
export const GAS_CONTROLLER_ALGORITHM_V2 = 'dual_channel_reservoir_pi_v2' as const;
export const GAS_CONTROLLER_ALGORITHM_V3 = 'dual_channel_reservoir_pi_v3' as const;

export function isProportionalReadAlgorithm(version: string | null | undefined): boolean {
  return version === GAS_CONTROLLER_ALGORITHM_V2 || version === GAS_CONTROLLER_ALGORITHM_V3;
}

export const GAS_CONTROLLER_PARAMS = {
  algorithm: GAS_CONTROLLER_ALGORITHM_V3,
  window_seconds: 86_400,
  min_epoch_gap_seconds: 72_000,
  min_inferences_for_step: 20,
  sample_weight_ref_inferences: 400,
  cache_ttl_ms: 300_000,
  nanos_per_cpu_ms: 20,
  cpu: {
    base_cpu_base: GAS_SCHEDULE.cpu_base,
    base_cpu_per_kb: GAS_SCHEDULE.cpu_per_kb,
    base_cpu_bridge: GAS_SCHEDULE.cpu_bridge,
    base_cpu_stream: GAS_SCHEDULE.cpu_stream,
    min_multiplier_bps: 3_500,
    max_multiplier_bps: 25_000,
    max_step_log: 0.22,
    obs_ratio_min: 0.5,
    obs_ratio_max: 2.0,
    alpha_ff: 0.35,
    k_pool: 0.65,
    horizon_windows: 5,
    pool_corr_max_log: 0.25,
    /** Leaky Integrator 遗忘因子（每周期保留 85%，半衰期 ≈ 4.3 天），防止历史盈亏长期绑架当下费率。 */
    pool_decay: 0.94,
    pool_anti_windup_windows: 3,
    work_ewma_alpha: 0.15,
    initial_work_ewma_nanos: 5_000_000,
  },
  read_subsidy: {
    min_bps: 0,
    max_bps: 5_000,
    max_step_bps: 400,
    max_accountable_read_ratio_bps: 30_000,
    /** 单窗新增自用垫付坏账进入通道 B 的 Anti-Windup 硬上限（基点，2,000 bps = 20% 现金直接 Gas）。 */
    max_accountable_overdraft_bps: 2_000,
    alpha_ff: 0.30,
    k_pool: 0.60,
    horizon_windows: 5,
    pool_corr_min_bps: -1_000,
    pool_corr_max_bps: 1_500,
    /** Leaky Integrator 遗忘因子（每周期保留 85%），防止旧账或一次性异常在清零前持续超额征税。 */
    pool_decay: 0.94,
    pool_anti_windup_windows: 3,
    direct_gas_ewma_alpha: 0.15,
    initial_direct_gas_ewma_nanos: 8_000_000,
    inferences_ewma_alpha: 0.15,
    initial_inferences_ewma: 1_500,
  },
} as const;

export type GasControllerState = {
  cpu_ff_bps: number;
  cpu_pool_nanos: number;
  cpu_work_ewma_nanos: number;
  read_ff_bps: number;
  read_pool_nanos: number;
  direct_gas_ewma_nanos: number;
  inferences_ewma: number;
};

export type GasEpochObservation = {
  window_start: number;
  window_end: number;
  cf_invocations: number;
  cf_cpu_us: number;
  cf_d1_rows_read: number;
  cf_d1_rows_written: number;
  billed_inferences: number;
  billed_output_tokens: number;
  /** 逐笔向上取整后的真实出站 KB 汇总（AE `SUM(ceil(double7 * 4.0 / 1024.0))`），缺省时回落总额取整。 */
  billed_output_kb?: number;
  /** 真实发往上游的总尝试次数（AE `SUM(double17)`：本地 400 为 0，重试 ≥ 2 如实累加），缺省时回落 billed_inferences。 */
  billed_attempts?: number;
  billed_stream_inferences?: number;
  billed_bridged_inferences?: number;
  billed_cpu_nanos: number;
  billed_direct_gas_nanos?: number;
  billed_read_subsidy_nanos: number;
  billed_d1_read_nanos: number;
  billed_d1_write_nanos: number;
  cf_d1_storage_bytes?: number;
  cf_ae_writes?: number;
  cf_ae_reads?: number | null;
  cf_log_events?: number;
  billed_gas_total_nanos?: number;
  billed_ae_write_nanos?: number;
  /** 窗口结束时刻全站负余额亏空总额快照 D_t（纳美元；null 表示未观测/旧周期）。 */
  overdraft_deficit_nanos?: number | null;
  /** 窗口内全站负余额亏空净增量 ΔD_t = D_t − D_{t-1}（有符号纳美元：正=新增垫付白条，负=欠费冲销回流）。 */
  overdraft_delta_nanos?: number;
};

export type GasEpochRecord = {
  epoch_id: number;
  algorithm_version: string;
  effective_at: number;
  window_start: number;
  window_end: number;
  cf_invocations: number;
  cf_cpu_us: number;
  cf_d1_rows_read: number;
  cf_d1_rows_written: number;
  cf_d1_storage_bytes: number;
  cf_ae_writes: number;
  cf_ae_reads: number | null;
  cf_log_events: number;
  billed_inferences: number;
  billed_output_tokens: number;
  billed_cpu_nanos: number;
  billed_direct_gas_nanos: number;
  billed_read_subsidy_nanos: number;
  billed_d1_read_nanos: number;
  billed_d1_write_nanos: number;
  billed_gas_total_nanos: number;
  billed_ae_write_nanos: number;
  overdraft_deficit_nanos: number | null;
  overdraft_delta_nanos: number;
  accountable_overdraft_nanos: number;
  cash_direct_gas_nanos: number;
  cash_read_subsidy_nanos: number;
  overdraft_anomaly_clamped: number;
  actual_cpu_nanos: number;
  actual_read_cost_nanos: number;
  accountable_read_cost_nanos: number;
  read_ratio_bps: number;
  read_anomaly_clamped: number;
  cpu_ff_bps: number;
  cpu_pool_nanos: number;
  cpu_work_ewma_nanos: number;
  read_ff_nanos: number;
  read_ff_bps: number;
  read_pool_nanos: number;
  direct_gas_ewma_nanos: number;
  inferences_ewma: number;
  cpu_multiplier_bps: number;
  cpu_base_nanos: number;
  cpu_per_kb_nanos: number;
  cpu_bridge_nanos: number;
  cpu_stream_nanos: number;
  read_subsidy_nanos: number;
  read_subsidy_bps: number;
  trigger_source: string;
  skipped_reason: string | null;
  created_at: number;
};

export type GasEpochDraft = Omit<GasEpochRecord, 'epoch_id'>;

export const INITIAL_CONTROLLER_STATE: GasControllerState = {
  cpu_ff_bps: 10_000,
  cpu_pool_nanos: 0,
  cpu_work_ewma_nanos: GAS_CONTROLLER_PARAMS.cpu.initial_work_ewma_nanos,
  read_ff_bps: GAS_SCHEDULE.read_subsidy_bps,
  read_pool_nanos: 0,
  direct_gas_ewma_nanos: GAS_CONTROLLER_PARAMS.read_subsidy.initial_direct_gas_ewma_nanos,
  inferences_ewma: GAS_CONTROLLER_PARAMS.read_subsidy.initial_inferences_ewma,
};

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function nonNegInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function signedInt(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  return Math.round(value);
}

export function splitGasTotalByReadSubsidy(
  totalGasNanos: number,
  readSubsidyBps: number,
): { directGasNanos: number; readSubsidyNanos: number } {
  const safeTotal = nonNegInt(totalGasNanos);
  const safeBps = Math.max(0, Math.round(readSubsidyBps));
  if (safeTotal === 0 || safeBps === 0) {
    return { directGasNanos: safeTotal, readSubsidyNanos: 0 };
  }
  const directGasNanos = Math.round((safeTotal * 10_000) / (10_000 + safeBps));
  return {
    directGasNanos,
    readSubsidyNanos: Math.max(0, safeTotal - directGasNanos),
  };
}

export function deriveCpuRates(multiplierBps: number): {
  cpu_multiplier_bps: number;
  cpu_base: number;
  cpu_per_kb: number;
  cpu_bridge: number;
  cpu_stream: number;
} {
  const P = GAS_CONTROLLER_PARAMS.cpu;
  const clampedBps = Math.round(clamp(multiplierBps, P.min_multiplier_bps, P.max_multiplier_bps));
  const scale = clampedBps / 10_000;
  return {
    cpu_multiplier_bps: clampedBps,
    cpu_base: Math.max(1, Math.round(P.base_cpu_base * scale)),
    cpu_per_kb: Math.max(1, Math.round(P.base_cpu_per_kb * scale)),
    cpu_bridge: Math.max(1, Math.round(P.base_cpu_bridge * scale)),
    cpu_stream: Math.max(1, Math.round(P.base_cpu_stream * scale)),
  };
}

function legacyAvgDirectGasPerInference(row: {
  billed_inferences?: number;
  billed_gas_total_nanos?: number;
  billed_read_subsidy_nanos?: number;
}): number {
  const inf = nonNegInt(row.billed_inferences ?? 0);
  const total = nonNegInt(row.billed_gas_total_nanos ?? 0);
  const readBilled = nonNegInt(row.billed_read_subsidy_nanos ?? 0);
  if (inf > 0 && total > readBilled) {
    return Math.max(1_000, Math.round((total - readBilled) / inf));
  }
  return 3_500;
}

export function resolveReadSubsidyBpsFromEpoch(row: {
  algorithm_version?: string | null;
  read_subsidy_bps?: number | null;
  read_subsidy_nanos?: number | null;
  billed_inferences?: number;
  billed_gas_total_nanos?: number;
  billed_read_subsidy_nanos?: number;
}): number {
  const Pread = GAS_CONTROLLER_PARAMS.read_subsidy;
  if (isProportionalReadAlgorithm(row.algorithm_version)) {
    return Math.round(clamp(row.read_subsidy_bps ?? 0, Pread.min_bps, Pread.max_bps));
  }
  if ((row.read_subsidy_bps ?? 0) > 0) {
    return Math.round(clamp(row.read_subsidy_bps ?? 0, Pread.min_bps, Pread.max_bps));
  }
  const legacyNanos = nonNegInt(row.read_subsidy_nanos ?? 0);
  if (legacyNanos <= 0) return 0;
  const avgDirect = legacyAvgDirectGasPerInference(row);
  return Math.round(clamp((legacyNanos / avgDirect) * 10_000, Pread.min_bps, Pread.max_bps));
}

export function ratesFromEpoch(row: Pick<
  GasEpochRecord,
  | 'epoch_id'
  | 'effective_at'
  | 'cpu_multiplier_bps'
  | 'cpu_base_nanos'
  | 'cpu_per_kb_nanos'
  | 'cpu_bridge_nanos'
  | 'cpu_stream_nanos'
> & {
  algorithm_version?: string | null;
  read_subsidy_bps?: number | null;
  read_subsidy_nanos?: number | null;
  billed_inferences?: number;
  billed_gas_total_nanos?: number;
  billed_read_subsidy_nanos?: number;
}): DynamicGasRates {
  const Pcpu = GAS_CONTROLLER_PARAMS.cpu;
  const mult = Math.round(clamp(row.cpu_multiplier_bps, Pcpu.min_multiplier_bps, Pcpu.max_multiplier_bps));
  return {
    epoch_id: Math.max(0, Math.round(row.epoch_id)),
    effective_at: nonNegInt(row.effective_at),
    cpu_multiplier_bps: mult,
    cpu_base: Math.max(1, Math.round(row.cpu_base_nanos)),
    cpu_per_kb: Math.max(1, Math.round(row.cpu_per_kb_nanos)),
    cpu_bridge: Math.max(1, Math.round(row.cpu_bridge_nanos)),
    cpu_stream: Math.max(1, Math.round(row.cpu_stream_nanos)),
    read_subsidy_bps: resolveReadSubsidyBpsFromEpoch(row),
  };
}

export function stateFromEpoch(row: GasEpochRecord): GasControllerState {
  const Pread = GAS_CONTROLLER_PARAMS.read_subsidy;
  const isProp = isProportionalReadAlgorithm(row.algorithm_version);
  const isV3 = row.algorithm_version === GAS_CONTROLLER_ALGORITHM_V3;
  const avgDirect = legacyAvgDirectGasPerInference(row);
  const readFfBps = isProp
    ? Math.round(clamp(row.read_ff_bps ?? 0, Pread.min_bps, Pread.max_bps))
    : Math.round(clamp((nonNegInt(row.read_ff_nanos ?? 0) / avgDirect) * 10_000, Pread.min_bps, Pread.max_bps));
  const directGasEwma =
    isProp && (row.direct_gas_ewma_nanos ?? 0) > 0
      ? Math.max(500_000, Math.round(row.direct_gas_ewma_nanos))
      : Math.max(
          500_000,
          Math.round(Math.max(100, row.inferences_ewma || Pread.initial_inferences_ewma) * avgDirect),
        );
  // 从旧版本（v1/v2）升级到 v3 时：
  //   1. 重标定了 CPU 基准比例（558:448 → 560:140），通道 A 前馈中枢复位为新基准 10,000 bps；
  //   2. 显式清零旧算法攒下的历史盈亏水库（cpu_pool / read_pool），避免旧口径/历史 Bug 长期绑架新费率。
  return {
    cpu_ff_bps: isV3 ? row.cpu_ff_bps : 10_000,
    cpu_pool_nanos: isV3 ? row.cpu_pool_nanos : 0,
    cpu_work_ewma_nanos: row.cpu_work_ewma_nanos,
    read_ff_bps: readFfBps,
    read_pool_nanos: isV3 ? row.read_pool_nanos : 0,
    direct_gas_ewma_nanos: directGasEwma,
    inferences_ewma: Math.max(100, row.inferences_ewma || Pread.initial_inferences_ewma),
  };
}

export function stepGasController(
  prevState: GasControllerState,
  prevRates: DynamicGasRates,
  obs: GasEpochObservation,
  nowSec: number,
  triggerSource: string = 'cron',
): GasEpochDraft {
  const P = GAS_CONTROLLER_PARAMS;
  const Pcpu = P.cpu;
  const Pread = P.read_subsidy;

  const cfInvocations = nonNegInt(obs.cf_invocations);
  const cfCpuUs = nonNegInt(obs.cf_cpu_us);
  const cfD1Read = nonNegInt(obs.cf_d1_rows_read);
  const cfD1Write = nonNegInt(obs.cf_d1_rows_written);
  const cfD1StorageBytes = nonNegInt(obs.cf_d1_storage_bytes ?? 0);
  const cfAeWrites = nonNegInt(obs.cf_ae_writes ?? 0);
  const cfAeReads = obs.cf_ae_reads === undefined || obs.cf_ae_reads === null ? null : nonNegInt(obs.cf_ae_reads);
  const cfLogEvents = nonNegInt(obs.cf_log_events ?? 0);
  const billedInferences = nonNegInt(obs.billed_inferences);
  const billedOutputTokens = nonNegInt(obs.billed_output_tokens);
  const billedCpuNanos = nonNegInt(obs.billed_cpu_nanos);
  const billedD1ReadNanos = nonNegInt(obs.billed_d1_read_nanos);
  const billedD1WriteNanos = nonNegInt(obs.billed_d1_write_nanos);
  const billedGasTotalNanos = nonNegInt(obs.billed_gas_total_nanos ?? 0);
  const billedAeWriteNanos = nonNegInt(obs.billed_ae_write_nanos ?? billedInferences * GAS_SCHEDULE.ae_write);
  const overdraftDeficitNanos =
    obs.overdraft_deficit_nanos === undefined || obs.overdraft_deficit_nanos === null
      ? null
      : nonNegInt(obs.overdraft_deficit_nanos);
  const overdraftDeltaNanos = signedInt(obs.overdraft_delta_nanos ?? 0);

  const prevReadBps = Math.round(clamp(prevRates.read_subsidy_bps, Pread.min_bps, Pread.max_bps));

  const componentDirectSum =
    billedInferences * (GAS_SCHEDULE.worker_invocation + GAS_SCHEDULE.log_event) +
    billedD1ReadNanos +
    billedD1WriteNanos +
    billedAeWriteNanos +
    billedCpuNanos;
  const splitFromTotal =
    billedGasTotalNanos > 0 ? splitGasTotalByReadSubsidy(billedGasTotalNanos, prevReadBps) : null;
  const billedDirectGasNanos =
    obs.billed_direct_gas_nanos !== undefined
      ? nonNegInt(obs.billed_direct_gas_nanos)
      : splitFromTotal
        ? splitFromTotal.directGasNanos
        : componentDirectSum;
  const billedReadSubsidyNanos = nonNegInt(obs.billed_read_subsidy_nanos);

  // ── 1. 正交物理成本核算 ──────────────────────────────────────────────────────
  const actualCpuNanos = Math.round((cfCpuUs / 1_000) * P.nanos_per_cpu_ms);

  const nonBilledInvocations = Math.max(0, cfInvocations - billedInferences);
  const unbilledInvocationCost = nonBilledInvocations * GAS_SCHEDULE.worker_invocation;
  const unbilledD1ReadCost = Math.max(0, cfD1Read * GAS_SCHEDULE.d1_row_read - billedD1ReadNanos);
  const unbilledD1WriteCost = Math.max(0, cfD1Write * GAS_SCHEDULE.d1_row_write - billedD1WriteNanos);
  // 账本闭环反推 DirectGas 中实际已收到的全部 D1 读写费（覆盖 consumer_touch / affinity_upsert /
  // provider_cooldown / consumer_budget / coverage.rowsRead 等实测付费项），杜绝通道 B 对已收费项二次征税。
  const billedNonD1Direct =
    billedInferences * (GAS_SCHEDULE.worker_invocation + GAS_SCHEDULE.log_event) +
    billedAeWriteNanos +
    billedCpuNanos;
  const inferredBilledD1Total =
    billedGasTotalNanos > 0
      ? Math.max(billedD1ReadNanos + billedD1WriteNanos, Math.max(0, billedDirectGasNanos - billedNonD1Direct))
      : billedD1ReadNanos + billedD1WriteNanos;
  const unbilledD1Cost =
    billedGasTotalNanos > 0
      ? Math.max(0, cfD1Read * GAS_SCHEDULE.d1_row_read + cfD1Write * GAS_SCHEDULE.d1_row_write - inferredBilledD1Total)
      : unbilledD1ReadCost + unbilledD1WriteCost;
  const unbilledLogCost = Math.max(
    0,
    cfLogEvents * CF_OFFICIAL_RATES.worker_log_event.nanos_per_unit - billedInferences * GAS_SCHEDULE.log_event,
  );
  const d1StorageCost = d1StorageDailyCostNanos(cfD1StorageBytes);
  const actualReadCostNanos = unbilledInvocationCost + unbilledD1Cost + d1StorageCost + unbilledLogCost;

  // 现金口径拆分：
  //   - ΔD > 0（新增自用垫付白条）：按上期 read_subsidy_bps 拆出未付现金的 DirectGas 与 Subsidy，
  //     从付费分母剥离未付 DirectGas，把未付 DirectGas 并入通道 B 待摊成本（未付 Subsidy 精确抵消）；
  //   - ΔD < 0（历史欠费充值/卖单冲销）：全额现金回流补入通道 B 水库，后续 5 天自动压低费率退还全站。
  let unpaidDirectNanos = 0;
  let unpaidSubsidyNanos = 0;
  if (overdraftDeltaNanos > 0) {
    const unpaidSplit = splitGasTotalByReadSubsidy(overdraftDeltaNanos, prevReadBps);
    unpaidDirectNanos = unpaidSplit.directGasNanos;
    unpaidSubsidyNanos = unpaidSplit.readSubsidyNanos;
  }
  const cashDirectGasNanos = Math.max(0, billedDirectGasNanos - unpaidDirectNanos);
  const cashReadSubsidyNanos = Math.max(0, billedReadSubsidyNanos - unpaidSubsidyNanos);
  const overdraftRecoveryNanos = overdraftDeltaNanos < 0 ? -overdraftDeltaNanos : 0;

  const rawReadRatioBps =
    billedInferences > 0
      ? Math.round((nonBilledInvocations / billedInferences) * 10_000)
      : nonBilledInvocations > 0
        ? Pread.max_accountable_read_ratio_bps
        : 0;

  // 反刷只读与反恶意白条护栏（Anti-Windup）：
  //   1. 非推理/推理比超限（> 3.0×）截断未计费调用成本；
  //   2. 本期新增自用垫付直接成本按现金直接 Gas × max_accountable_overdraft_bps（20%）封顶；
  //   3. 通道 B 合计可问责成本（只读公共开销 + 自用坏账）严格受现金直接 Gas × max_bps（50%）硬封顶。
  const maxAccountableByCap = Math.round((cashDirectGasNanos * Pread.max_bps) / 10_000);
  const ratioAnomaly = billedInferences > 0 && rawReadRatioBps > Pread.max_accountable_read_ratio_bps;
  const maxAccountableByRatio =
    billedInferences > 0
      ? Math.round(
          billedInferences * (Pread.max_accountable_read_ratio_bps / 10_000) * GAS_SCHEDULE.worker_invocation +
            unbilledD1Cost +
            d1StorageCost +
            unbilledLogCost,
        )
      : 0;
  const ratioCappedReadCost =
    billedInferences > 0 && cashDirectGasNanos > 0 ? Math.min(actualReadCostNanos, maxAccountableByRatio) : 0;

  const maxAccountableOverdraft = Math.round((cashDirectGasNanos * Pread.max_accountable_overdraft_bps) / 10_000);
  const accountableOverdraftDirect =
    overdraftDeltaNanos > 0 && billedInferences > 0 && cashDirectGasNanos > 0
      ? Math.min(unpaidDirectNanos, maxAccountableOverdraft)
      : 0;
  const overdraftAnomalyClamped =
    overdraftDeltaNanos > 0 &&
    billedInferences > 0 &&
    (cashDirectGasNanos <= 0 || unpaidDirectNanos > maxAccountableOverdraft)
      ? 1
      : 0;
  const accountableOverdraftNanos =
    overdraftDeltaNanos < 0 ? overdraftDeltaNanos : accountableOverdraftDirect;

  const combinedPreCapCost = ratioCappedReadCost + accountableOverdraftDirect;
  const accountableReadCostNanos =
    billedInferences > 0 && cashDirectGasNanos > 0 ? Math.min(combinedPreCapCost, maxAccountableByCap) : 0;
  const readAnomalyClamped =
    billedInferences > 0 &&
    (ratioAnomaly ||
      overdraftAnomalyClamped === 1 ||
      actualReadCostNanos + unpaidDirectNanos > accountableReadCostNanos)
      ? 1
      : 0;

  // ── 2. 低流量 / 无现金付费基数保护：冻结费率，但仍诚实累加水库余额 ──────────────
  const prevCpuMult = clamp(prevRates.cpu_multiplier_bps, Pcpu.min_multiplier_bps, Pcpu.max_multiplier_bps) / 10_000;
  const prevCpuFf = clamp(prevState.cpu_ff_bps, Pcpu.min_multiplier_bps, Pcpu.max_multiplier_bps) / 10_000;
  const prevWorkEwma = Math.max(100_000, prevState.cpu_work_ewma_nanos);
  const prevDirectEwma = Math.max(500_000, prevState.direct_gas_ewma_nanos);
  const prevInfEwma = Math.max(100, prevState.inferences_ewma);

  const maxCpuPool = Math.round(Pcpu.pool_anti_windup_windows * prevWorkEwma * prevCpuFf);
  const nextCpuPool = Math.round(
    clamp(prevState.cpu_pool_nanos * Pcpu.pool_decay + (billedCpuNanos - actualCpuNanos), -maxCpuPool, maxCpuPool),
  );

  const maxReadPool = Math.round(Pread.pool_anti_windup_windows * (Pread.max_bps / 10_000) * prevDirectEwma);
  const nextReadPool = Math.round(
    clamp(
      prevState.read_pool_nanos * Pread.pool_decay +
        (cashReadSubsidyNanos - accountableReadCostNanos + overdraftRecoveryNanos),
      -maxReadPool,
      maxReadPool,
    ),
  );

  if (billedInferences < P.min_inferences_for_step || billedDirectGasNanos <= 0 || cashDirectGasNanos <= 0) {
    const derived = deriveCpuRates(prevRates.cpu_multiplier_bps);
    const skippedReason =
      billedInferences < P.min_inferences_for_step || billedDirectGasNanos <= 0 ? 'low_traffic' : 'no_cash_base';
    return {
      algorithm_version: GAS_CONTROLLER_ALGORITHM_V3,
      effective_at: nowSec,
      window_start: obs.window_start,
      window_end: obs.window_end,
      cf_invocations: cfInvocations,
      cf_cpu_us: cfCpuUs,
      cf_d1_rows_read: cfD1Read,
      cf_d1_rows_written: cfD1Write,
      cf_d1_storage_bytes: cfD1StorageBytes,
      cf_ae_writes: cfAeWrites,
      cf_ae_reads: cfAeReads,
      cf_log_events: cfLogEvents,
      billed_inferences: billedInferences,
      billed_output_tokens: billedOutputTokens,
      billed_cpu_nanos: billedCpuNanos,
      billed_direct_gas_nanos: billedDirectGasNanos,
      billed_read_subsidy_nanos: billedReadSubsidyNanos,
      billed_d1_read_nanos: billedD1ReadNanos,
      billed_d1_write_nanos: billedD1WriteNanos,
      billed_gas_total_nanos: billedGasTotalNanos,
      billed_ae_write_nanos: billedAeWriteNanos,
      overdraft_deficit_nanos: overdraftDeficitNanos,
      overdraft_delta_nanos: overdraftDeltaNanos,
      accountable_overdraft_nanos: accountableOverdraftNanos,
      cash_direct_gas_nanos: cashDirectGasNanos,
      cash_read_subsidy_nanos: cashReadSubsidyNanos,
      overdraft_anomaly_clamped: overdraftAnomalyClamped,
      actual_cpu_nanos: actualCpuNanos,
      actual_read_cost_nanos: actualReadCostNanos,
      accountable_read_cost_nanos: accountableReadCostNanos,
      read_ratio_bps: rawReadRatioBps,
      read_anomaly_clamped: readAnomalyClamped,
      cpu_ff_bps: prevState.cpu_ff_bps,
      cpu_pool_nanos: nextCpuPool,
      cpu_work_ewma_nanos: prevState.cpu_work_ewma_nanos,
      read_ff_nanos: 0,
      read_ff_bps: prevState.read_ff_bps,
      read_pool_nanos: nextReadPool,
      direct_gas_ewma_nanos: prevState.direct_gas_ewma_nanos,
      inferences_ewma: prevState.inferences_ewma,
      cpu_multiplier_bps: derived.cpu_multiplier_bps,
      cpu_base_nanos: derived.cpu_base,
      cpu_per_kb_nanos: derived.cpu_per_kb,
      cpu_bridge_nanos: derived.cpu_bridge,
      cpu_stream_nanos: derived.cpu_stream,
      read_subsidy_nanos: 0,
      read_subsidy_bps: prevReadBps,
      trigger_source: triggerSource,
      skipped_reason: skippedReason,
      created_at: nowSec,
    };
  }

  // ── 3. 通道 A：CPU 乘数 ──────────────────────────────────────────────────────
  const sampleWeight = Math.min(1, billedInferences / P.sample_weight_ref_inferences);
  const hasDirectWorkObs =
    obs.billed_output_kb !== undefined ||
    obs.billed_attempts !== undefined ||
    obs.billed_stream_inferences !== undefined ||
    obs.billed_bridged_inferences !== undefined;
  const exactBaselineWork =
    (obs.billed_attempts !== undefined ? nonNegInt(obs.billed_attempts) : billedInferences) * Pcpu.base_cpu_base +
    (obs.billed_output_kb !== undefined
      ? nonNegInt(obs.billed_output_kb)
      : Math.ceil((billedOutputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024)) *
      Pcpu.base_cpu_per_kb +
    nonNegInt(obs.billed_stream_inferences ?? 0) * Pcpu.base_cpu_stream +
    nonNegInt(obs.billed_bridged_inferences ?? 0) * Pcpu.base_cpu_bridge;
  const fallbackRefWork =
    billedInferences * Pcpu.base_cpu_base +
    Math.ceil((billedOutputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024) * Pcpu.base_cpu_per_kb;
  const refWorkNanos = hasDirectWorkObs
    ? Math.max(1, exactBaselineWork)
    : billedCpuNanos > 0
      ? billedCpuNanos / prevCpuMult
      : Math.max(1, fallbackRefWork);
  const nextWorkEwma = Math.max(
    100_000,
    Math.round((1 - Pcpu.work_ewma_alpha) * prevWorkEwma + Pcpu.work_ewma_alpha * refWorkNanos),
  );

  const obsCpuMult = actualCpuNanos > 0 ? actualCpuNanos / Math.max(1, refWorkNanos) : prevCpuFf;
  const ratioObs = clamp(obsCpuMult / prevCpuFf, Pcpu.obs_ratio_min, Pcpu.obs_ratio_max);
  const nextCpuFf = clamp(
    prevCpuFf * Math.pow(ratioObs, Pcpu.alpha_ff * sampleWeight),
    Pcpu.min_multiplier_bps / 10_000,
    Pcpu.max_multiplier_bps / 10_000,
  );

  const cpuHorizonDenom = Math.max(500_000, Pcpu.horizon_windows * nextWorkEwma * nextCpuFf);
  const cpuPoolCorr = clamp(
    Pcpu.k_pool * (-nextCpuPool / cpuHorizonDenom),
    -Pcpu.pool_corr_max_log,
    Pcpu.pool_corr_max_log,
  );
  const targetCpuMult = clamp(
    nextCpuFf * Math.exp(cpuPoolCorr),
    Pcpu.min_multiplier_bps / 10_000,
    Pcpu.max_multiplier_bps / 10_000,
  );
  const cpuStepLog = clamp(Math.log(targetCpuMult / prevCpuMult), -Pcpu.max_step_log, Pcpu.max_step_log);
  const nextCpuMultBps = Math.round(
    clamp(prevCpuMult * Math.exp(cpuStepLog) * 10_000, Pcpu.min_multiplier_bps, Pcpu.max_multiplier_bps),
  );
  const derivedCpu = deriveCpuRates(nextCpuMultBps);

  // ── 4. 通道 B：只读公共 + 自用坏账现金口径等比摊销 read_subsidy_bps ───────────
  const nextDirectEwma = Math.max(
    500_000,
    Math.round((1 - Pread.direct_gas_ewma_alpha) * prevDirectEwma + Pread.direct_gas_ewma_alpha * cashDirectGasNanos),
  );
  const nextInfEwma = Math.max(
    100,
    Math.round((1 - Pread.inferences_ewma_alpha) * prevInfEwma + Pread.inferences_ewma_alpha * billedInferences),
  );
  const obsReadBps = clamp((accountableReadCostNanos / cashDirectGasNanos) * 10_000, Pread.min_bps, Pread.max_bps);
  const alphaReadEff = Pread.alpha_ff * sampleWeight;
  const nextReadFfBps = clamp(
    (1 - alphaReadEff) * prevState.read_ff_bps + alphaReadEff * obsReadBps,
    Pread.min_bps,
    Pread.max_bps,
  );
  const readHorizonDenom = Math.max(500_000, Pread.horizon_windows * nextDirectEwma);
  const readPoolCorrBps = clamp(
    Pread.k_pool * (-nextReadPool / readHorizonDenom) * 10_000,
    Pread.pool_corr_min_bps,
    Pread.pool_corr_max_bps,
  );
  const targetReadBps = clamp(nextReadFfBps + readPoolCorrBps, Pread.min_bps, Pread.max_bps);
  const readStepBps = clamp(targetReadBps - prevReadBps, -Pread.max_step_bps, Pread.max_step_bps);
  const nextReadSubsidyBps = Math.round(clamp(prevReadBps + readStepBps, Pread.min_bps, Pread.max_bps));

  return {
    algorithm_version: GAS_CONTROLLER_ALGORITHM_V3,
    effective_at: nowSec,
    window_start: obs.window_start,
    window_end: obs.window_end,
    cf_invocations: cfInvocations,
    cf_cpu_us: cfCpuUs,
    cf_d1_rows_read: cfD1Read,
    cf_d1_rows_written: cfD1Write,
    cf_d1_storage_bytes: cfD1StorageBytes,
    cf_ae_writes: cfAeWrites,
    cf_ae_reads: cfAeReads,
    cf_log_events: cfLogEvents,
    billed_inferences: billedInferences,
    billed_output_tokens: billedOutputTokens,
    billed_cpu_nanos: billedCpuNanos,
    billed_direct_gas_nanos: billedDirectGasNanos,
    billed_read_subsidy_nanos: billedReadSubsidyNanos,
    billed_d1_read_nanos: billedD1ReadNanos,
    billed_d1_write_nanos: billedD1WriteNanos,
    billed_gas_total_nanos: billedGasTotalNanos,
    billed_ae_write_nanos: billedAeWriteNanos,
    overdraft_deficit_nanos: overdraftDeficitNanos,
    overdraft_delta_nanos: overdraftDeltaNanos,
    accountable_overdraft_nanos: accountableOverdraftNanos,
    cash_direct_gas_nanos: cashDirectGasNanos,
    cash_read_subsidy_nanos: cashReadSubsidyNanos,
    overdraft_anomaly_clamped: overdraftAnomalyClamped,
    actual_cpu_nanos: actualCpuNanos,
    actual_read_cost_nanos: actualReadCostNanos,
    accountable_read_cost_nanos: accountableReadCostNanos,
    read_ratio_bps: rawReadRatioBps,
    read_anomaly_clamped: readAnomalyClamped,
    cpu_ff_bps: Math.round(nextCpuFf * 10_000),
    cpu_pool_nanos: nextCpuPool,
    cpu_work_ewma_nanos: nextWorkEwma,
    read_ff_nanos: 0,
    read_ff_bps: Math.round(nextReadFfBps),
    read_pool_nanos: nextReadPool,
    direct_gas_ewma_nanos: nextDirectEwma,
    inferences_ewma: nextInfEwma,
    cpu_multiplier_bps: derivedCpu.cpu_multiplier_bps,
    cpu_base_nanos: derivedCpu.cpu_base,
    cpu_per_kb_nanos: derivedCpu.cpu_per_kb,
    cpu_bridge_nanos: derivedCpu.cpu_bridge,
    cpu_stream_nanos: derivedCpu.cpu_stream,
    read_subsidy_nanos: 0,
    read_subsidy_bps: nextReadSubsidyBps,
    trigger_source: triggerSource,
    skipped_reason: null,
    created_at: nowSec,
  };
}

/** 查询当前全站负余额亏空总额 D_t（纳美元）：与 vault.ts::getReserveSnapshot 口径完全同源，仅读 principals 小表。 */
export async function queryCurrentOverdraftDeficitNanos(env: Pick<Env, 'DB'>): Promise<number> {
  try {
    const row = await env.DB.prepare(
      `SELECT COALESCE(SUM(CASE
         WHEN (recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos) < 0
         THEN -(recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos)
         ELSE 0
       END), 0) AS overdraft_deficit_nanos
       FROM principals`,
    ).first<{ overdraft_deficit_nanos: number }>();
    return nonNegInt(row?.overdraft_deficit_nanos ?? 0);
  } catch {
    return 0;
  }
}

// ── Isolate 级 5 分钟内存缓存（热路径零 D1 开销） ──────────────────────────────

type CachedRates = {
  db: D1Database;
  rates: DynamicGasRates;
  loadedAtMs: number;
};

let cachedRates: CachedRates | null = null;

/** 单测复位 Isolate 内存缓存。 */
export function resetGasRatesCacheForTests(): void {
  cachedRates = null;
}

/**
 * 读取当前生效的动态 Gas 费率：
 *   - 命中本 Isolate 5 分钟内存缓存时 **0 次 D1 读、0 延迟**；
 *   - 缓存失效或冷启动时按主键逆序点查 `gas_epochs` 最新 1 行（1 行读 = 1 纳）；
 *   - 空表、未迁移测试库或任何读取异常时自动 fail-closed 回落静态基准 `DEFAULT_DYNAMIC_GAS_RATES`。
 */
export async function loadActiveGasRates(
  env: Pick<Env, 'DB'>,
  options?: { forceRefresh?: boolean; nowMs?: number },
): Promise<DynamicGasRates> {
  const nowMs = options?.nowMs ?? Date.now();
  if (
    !options?.forceRefresh &&
    cachedRates &&
    cachedRates.db === env.DB &&
    nowMs - cachedRates.loadedAtMs < GAS_CONTROLLER_PARAMS.cache_ttl_ms
  ) {
    return cachedRates.rates;
  }

  let rates: DynamicGasRates = DEFAULT_DYNAMIC_GAS_RATES;
  try {
    const row = await env.DB.prepare(
      `SELECT epoch_id, algorithm_version, effective_at, cpu_multiplier_bps,
              cpu_base_nanos, cpu_per_kb_nanos, cpu_bridge_nanos, cpu_stream_nanos,
              read_subsidy_bps, read_subsidy_nanos,
              billed_inferences, billed_gas_total_nanos, billed_read_subsidy_nanos
       FROM gas_epochs
       ORDER BY epoch_id DESC
       LIMIT 1`,
    ).first<
      Pick<
        GasEpochRecord,
        | 'epoch_id'
        | 'algorithm_version'
        | 'effective_at'
        | 'cpu_multiplier_bps'
        | 'cpu_base_nanos'
        | 'cpu_per_kb_nanos'
        | 'cpu_bridge_nanos'
        | 'cpu_stream_nanos'
        | 'read_subsidy_bps'
        | 'read_subsidy_nanos'
        | 'billed_inferences'
        | 'billed_gas_total_nanos'
        | 'billed_read_subsidy_nanos'
      >
    >();
    if (row) {
      rates = ratesFromEpoch(row);
    }
  } catch {
    // 缺表（早期迁移测试库）或瞬时 D1 抖动：fail-closed 回落静态基准，绝不阻断推理请求。
    rates = DEFAULT_DYNAMIC_GAS_RATES;
  }

  cachedRates = { db: env.DB, rates, loadedAtMs: nowMs };
  return rates;
}

/** 读取最新一条完整 epoch 记录（供 Cron 状态转移使用）。 */
export async function loadLatestGasEpoch(env: Pick<Env, 'DB'>): Promise<GasEpochRecord | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT * FROM gas_epochs ORDER BY epoch_id DESC LIMIT 1`,
    ).first<GasEpochRecord>();
    return row ?? null;
  } catch {
    return null;
  }
}

/** 全站建站以来全部已落库 `gas_epochs` 的累计物理用量与实收 Gas 汇总（不被分页 limit 截断）。 */
export type GasLifetimeSummary = {
  epoch_count: number;
  window_start: number;
  window_end: number;
  cf_invocations: number;
  cf_cpu_us: number;
  cf_d1_rows_read: number;
  cf_d1_rows_written: number;
  cf_d1_storage_byte_days: number;
  cf_ae_writes: number;
  cf_log_events: number;
  actual_cpu_nanos: number;
  billed_inferences: number;
  billed_gas_total_nanos: number;
  billed_gas_exact_epochs: number;
  latest_overdraft_deficit_nanos: number | null;
};

/** 汇总全量 `gas_epochs` 历史周期，供 `/gas` 顶部站长真实支出 vs Gas 收入 Hero 展示（表规模约 365 行/年，O(1) 级聚合）。 */
export async function loadGasLifetimeSummary(env: Pick<Env, 'DB'>): Promise<GasLifetimeSummary | null> {
  try {
    const row = await env.DB.prepare(
      `SELECT
         COUNT(*) AS epoch_count,
         MIN(window_start) AS window_start,
         MAX(window_end) AS window_end,
         COALESCE(SUM(cf_invocations), 0) AS cf_invocations,
         COALESCE(SUM(cf_cpu_us), 0) AS cf_cpu_us,
         COALESCE(SUM(cf_d1_rows_read), 0) AS cf_d1_rows_read,
         COALESCE(SUM(cf_d1_rows_written), 0) AS cf_d1_rows_written,
         COALESCE(SUM(COALESCE(cf_d1_storage_bytes, 0)), 0) AS cf_d1_storage_byte_days,
         COALESCE(SUM(CASE WHEN COALESCE(cf_ae_writes, 0) > 0 THEN cf_ae_writes ELSE billed_inferences END), 0) AS cf_ae_writes,
         COALESCE(SUM(COALESCE(cf_log_events, 0)), 0) AS cf_log_events,
         COALESCE(SUM(actual_cpu_nanos), 0) AS actual_cpu_nanos,
         COALESCE(SUM(billed_inferences), 0) AS billed_inferences,
         COALESCE(SUM(
           CASE
             WHEN COALESCE(billed_gas_total_nanos, 0) > 0 THEN billed_gas_total_nanos
             ELSE billed_inferences * 310
               + billed_cpu_nanos
               + billed_read_subsidy_nanos
               + COALESCE(NULLIF(billed_d1_read_nanos, 0), billed_inferences * 5)
               + COALESCE(NULLIF(billed_d1_write_nanos, 0), billed_inferences * 2000)
               + COALESCE(NULLIF(billed_ae_write_nanos, 0), billed_inferences * 250)
           END
         ), 0) AS billed_gas_total_nanos,
         COALESCE(SUM(CASE WHEN COALESCE(billed_gas_total_nanos, 0) > 0 THEN 1 ELSE 0 END), 0) AS billed_gas_exact_epochs,
         (SELECT overdraft_deficit_nanos FROM gas_epochs ORDER BY epoch_id DESC LIMIT 1) AS latest_overdraft_deficit_nanos
       FROM gas_epochs`,
    ).first<{
      epoch_count: number;
      window_start: number | null;
      window_end: number | null;
      cf_invocations: number;
      cf_cpu_us: number;
      cf_d1_rows_read: number;
      cf_d1_rows_written: number;
      cf_d1_storage_byte_days: number;
      cf_ae_writes: number;
      cf_log_events: number;
      actual_cpu_nanos: number;
      billed_inferences: number;
      billed_gas_total_nanos: number;
      billed_gas_exact_epochs: number;
      latest_overdraft_deficit_nanos: number | null;
    }>();
    if (!row || !row.epoch_count || row.epoch_count <= 0) return null;
    return {
      epoch_count: Number(row.epoch_count) || 0,
      window_start: Number(row.window_start) || 0,
      window_end: Number(row.window_end) || 0,
      cf_invocations: Number(row.cf_invocations) || 0,
      cf_cpu_us: Number(row.cf_cpu_us) || 0,
      cf_d1_rows_read: Number(row.cf_d1_rows_read) || 0,
      cf_d1_rows_written: Number(row.cf_d1_rows_written) || 0,
      cf_d1_storage_byte_days: Number(row.cf_d1_storage_byte_days) || 0,
      cf_ae_writes: Number(row.cf_ae_writes) || 0,
      cf_log_events: Number(row.cf_log_events) || 0,
      actual_cpu_nanos: Number(row.actual_cpu_nanos) || 0,
      billed_inferences: Number(row.billed_inferences) || 0,
      billed_gas_total_nanos: Number(row.billed_gas_total_nanos) || 0,
      billed_gas_exact_epochs: Number(row.billed_gas_exact_epochs) || 0,
      latest_overdraft_deficit_nanos:
        row.latest_overdraft_deficit_nanos === null || row.latest_overdraft_deficit_nanos === undefined
          ? null
          : Number(row.latest_overdraft_deficit_nanos),
    };
  } catch {
    return null;
  }
}

/** 公开查询最近 N 条 `gas_epochs`（按时间倒序，供 `/api/v1/gas/epochs` 公开验算）。 */
export async function listGasEpochs(env: Pick<Env, 'DB'>, limit = 30): Promise<GasEpochRecord[]> {
  const safeLimit = Math.max(1, Math.min(90, Math.floor(limit)));
  try {
    const { results } = await env.DB.prepare(
      `SELECT * FROM gas_epochs ORDER BY epoch_id DESC LIMIT ?`,
    )
      .bind(safeLimit)
      .all<GasEpochRecord>();
    return results ?? [];
  } catch {
    return [];
  }
}

/** 纯追加写入一条新的 epoch，返回自增后的完整记录并刷新本 Isolate 缓存。 */
export async function appendGasEpoch(env: Pick<Env, 'DB'>, draft: GasEpochDraft): Promise<GasEpochRecord> {
  const result = await env.DB.prepare(
    `INSERT INTO gas_epochs (
       algorithm_version, effective_at, window_start, window_end,
       cf_invocations, cf_cpu_us, cf_d1_rows_read, cf_d1_rows_written,
       cf_d1_storage_bytes, cf_ae_writes, cf_ae_reads, cf_log_events,
       billed_inferences, billed_output_tokens, billed_cpu_nanos,
       billed_direct_gas_nanos, billed_read_subsidy_nanos,
       billed_d1_read_nanos, billed_d1_write_nanos, billed_gas_total_nanos, billed_ae_write_nanos,
       overdraft_deficit_nanos, overdraft_delta_nanos, accountable_overdraft_nanos,
       cash_direct_gas_nanos, cash_read_subsidy_nanos, overdraft_anomaly_clamped,
       actual_cpu_nanos, actual_read_cost_nanos, accountable_read_cost_nanos,
       read_ratio_bps, read_anomaly_clamped,
       cpu_ff_bps, cpu_pool_nanos, cpu_work_ewma_nanos,
       read_ff_nanos, read_ff_bps, read_pool_nanos, direct_gas_ewma_nanos, inferences_ewma,
       cpu_multiplier_bps, cpu_base_nanos, cpu_per_kb_nanos, cpu_bridge_nanos, cpu_stream_nanos,
       read_subsidy_nanos, read_subsidy_bps, trigger_source, skipped_reason, created_at
     ) VALUES (
       ?, ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?,
       ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?,
       ?, ?, ?,
       ?, ?, ?,
       ?, ?,
       ?, ?, ?,
       ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?
     )`,
  )
    .bind(
      draft.algorithm_version,
      draft.effective_at,
      draft.window_start,
      draft.window_end,
      draft.cf_invocations,
      draft.cf_cpu_us,
      draft.cf_d1_rows_read,
      draft.cf_d1_rows_written,
      draft.cf_d1_storage_bytes,
      draft.cf_ae_writes,
      draft.cf_ae_reads,
      draft.cf_log_events,
      draft.billed_inferences,
      draft.billed_output_tokens,
      draft.billed_cpu_nanos,
      draft.billed_direct_gas_nanos,
      draft.billed_read_subsidy_nanos,
      draft.billed_d1_read_nanos,
      draft.billed_d1_write_nanos,
      draft.billed_gas_total_nanos,
      draft.billed_ae_write_nanos,
      draft.overdraft_deficit_nanos,
      draft.overdraft_delta_nanos,
      draft.accountable_overdraft_nanos,
      draft.cash_direct_gas_nanos,
      draft.cash_read_subsidy_nanos,
      draft.overdraft_anomaly_clamped,
      draft.actual_cpu_nanos,
      draft.actual_read_cost_nanos,
      draft.accountable_read_cost_nanos,
      draft.read_ratio_bps,
      draft.read_anomaly_clamped,
      draft.cpu_ff_bps,
      draft.cpu_pool_nanos,
      draft.cpu_work_ewma_nanos,
      draft.read_ff_nanos,
      draft.read_ff_bps,
      draft.read_pool_nanos,
      draft.direct_gas_ewma_nanos,
      draft.inferences_ewma,
      draft.cpu_multiplier_bps,
      draft.cpu_base_nanos,
      draft.cpu_per_kb_nanos,
      draft.cpu_bridge_nanos,
      draft.cpu_stream_nanos,
      draft.read_subsidy_nanos,
      draft.read_subsidy_bps,
      draft.trigger_source,
      draft.skipped_reason,
      draft.created_at,
    )
    .run();

  const epochId = Number(result.meta?.last_row_id ?? 0);
  const record: GasEpochRecord = { epoch_id: epochId, ...draft };
  cachedRates = { db: env.DB, rates: ratesFromEpoch(record), loadedAtMs: Date.now() };
  return record;
}

// ── Cron Trigger 采集与自动闭环 ────────────────────────────────────────────────

type CfMetricsSnapshot = {
  invocations: number;
  cpuUs: number;
  d1RowsRead: number;
  d1RowsWritten: number;
  d1StorageBytes: number;
};

type BilledWindowSnapshot = {
  inferences: number;
  outputTokens: number;
  outputKbBilled: number;
  totalAttempts: number;
  streamInferences: number;
  bridgedInferences: number;
  externalTransfers: number;
  gasFeeTotalNanos: number;
  gasBilledTotalNanos: number;
  aeWrites: number;
  logEvents: number;
};

/** 通过最小权限只读 Token 从 Cloudflare GraphQL 拉取过去 24h 的 Workers 与 D1 权威计量。 */
async function fetchCloudflareMetrics(
  env: Env,
  windowStartSec: number,
  windowEndSec: number,
  fetchFn: typeof fetch = fetch,
): Promise<CfMetricsSnapshot> {
  const token = env.CF_ANALYTICS_READ_TOKEN?.trim();
  const accountId = env.CF_ACCOUNT_ID?.trim();
  if (!token || !accountId) {
    throw new Error('missing_cf_analytics_credentials');
  }

  const startIso = new Date(windowStartSec * 1_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const endIso = new Date(windowEndSec * 1_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const startDate = startIso.slice(0, 10);
  // 窗口右边界为开区间 [windowStart, windowEnd)，若恰好落在 UTC 00:00:00 不把空的新一天拉进来。
  const endDate = new Date(Math.max(windowStartSec, windowEndSec - 1) * 1_000).toISOString().slice(0, 10);
  const dbId = env.D1_DATABASE_ID?.trim() ?? '';

  // 合并查询 Workers CPU/调用量；若配置了 D1_DATABASE_ID 则同一次 GraphQL 请求拉取 D1 读写行数与存储字节峰值。
  const d1Fragment = dbId
    ? `d1AnalyticsAdaptiveGroups(
         limit: 100,
         filter: { date_geq: $sd, date_leq: $ed, databaseId: $db }
       ) { sum { rowsRead rowsWritten } }
       d1StorageAdaptiveGroups(
         limit: 100,
         filter: { date_geq: $sd, date_leq: $ed, databaseId: $db }
       ) { max { databaseSizeBytes } }`
    : '';

  const query = `query($acc: String!, $s: Time!, $e: Time!${dbId ? ', $sd: Date!, $ed: Date!, $db: String!' : ''}) {
    viewer {
      accounts(filter: { accountTag: $acc }) {
        workersInvocationsAdaptive(
          limit: 10000,
          filter: { datetime_geq: $s, datetime_leq: $e, scriptName: "norm" }
        ) {
          sum { requests cpuTimeUs }
        }
        ${d1Fragment}
      }
    }
  }`;

  const variables: Record<string, string> = { acc: accountId, s: startIso, e: endIso };
  if (dbId) {
    variables.sd = startDate;
    variables.ed = endDate;
    variables.db = dbId;
  }

  const res = await fetchFn('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    throw new Error(`cf_graphql_http_${res.status}`);
  }
  const body = (await res.json()) as {
    errors?: Array<{ message?: string }>;
    data?: {
      viewer?: {
        accounts?: Array<{
          workersInvocationsAdaptive?: Array<{ sum?: { requests?: number; cpuTimeUs?: number } }>;
          d1AnalyticsAdaptiveGroups?: Array<{ sum?: { rowsRead?: number; rowsWritten?: number } }>;
          d1StorageAdaptiveGroups?: Array<{ max?: { databaseSizeBytes?: number } }>;
        }>;
      };
    };
  };
  if (body.errors?.length || !body.data?.viewer?.accounts?.[0]) {
    throw new Error(`cf_graphql_error:${body.errors?.[0]?.message ?? 'empty_account'}`);
  }

  const acc = body.data.viewer.accounts[0];
  const workerBuckets = acc.workersInvocationsAdaptive ?? [];
  const invocations = workerBuckets.reduce((sum, b) => sum + Number(b.sum?.requests ?? 0), 0);
  const cpuUs = workerBuckets.reduce((sum, b) => sum + Number(b.sum?.cpuTimeUs ?? 0), 0);

  // D1 GraphQL 仅按自然日聚合（date）：
  //   - 起止在同一自然日（含精确落到 UTC 00:00:00）时精确对应当日，直接按 1.0 取值；
  //   - 跨自然日时（例如 Cron 在 00:00:42Z 触发，[昨日, 今日] 已流逝 86,442s 而非 48h），
  //     按窗口长度占「从 startDate 00:00Z 至 windowEnd 的实际已流逝时长」折算，
  //     避免在每日 UTC 00:00 触发点把昨日整天 D1 读写拦腰折半。
  const d1Buckets = acc.d1AnalyticsAdaptiveGroups ?? [];
  const startDaySec = Math.floor(windowStartSec / 86_400) * 86_400;
  const windowSpanSec = Math.max(1, windowEndSec - windowStartSec);
  const coveredSpanSec = Math.max(windowSpanSec, windowEndSec - startDaySec);
  const d1Scale = startDate === endDate ? 1 : windowSpanSec / coveredSpanSec;
  const d1RowsRead = Math.round(d1Buckets.reduce((sum, b) => sum + Number(b.sum?.rowsRead ?? 0), 0) * d1Scale);
  const d1RowsWritten = Math.round(d1Buckets.reduce((sum, b) => sum + Number(b.sum?.rowsWritten ?? 0), 0) * d1Scale);
  const d1StorageBuckets = acc.d1StorageAdaptiveGroups ?? [];
  const d1StorageBytes = d1StorageBuckets.reduce(
    (max, b) => Math.max(max, nonNegInt(Number(b.max?.databaseSizeBytes ?? 0))),
    0,
  );

  return { invocations, cpuUs, d1RowsRead, d1RowsWritten, d1StorageBytes };
}

/**
 * 统计窗口内已落账推理汇总：
 *   - 优先走 `env.ANALYTICS_SQL` 查询 `events.analyticsEngine."norm_requests"`（零 D1 全表扫描！）；
 *   - 仅当 `ANALYTICS_SQL` 未绑定（单测或未开启 AE 的自部署）时回落到 D1 范围查询。
 */
async function fetchBilledWindowMetrics(
  env: Env,
  windowStartSec: number,
  windowEndSec: number,
): Promise<BilledWindowSnapshot> {
  if (env.ANALYTICS_SQL) {
    const startIso = new Date(windowStartSec * 1_000).toISOString();
    const endIso = new Date(windowEndSec * 1_000).toISOString();
    // Cloudflare Analytics SQL 不支持 COALESCE()，直接 SUM() 并在下方由 nonNegInt(Number(... ?? 0)) 兜底空窗。
    const res = await env.ANALYTICS_SQL.query({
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
          SUM(double13) AS gas_billed_total
        FROM events.analyticsEngine."norm_requests"
        WHERE timestamp >= $start AND timestamp < $end
      `,
      params: { start: startIso, end: endIso },
    });
    let logEvents = 0;
    try {
      const logRes = await env.ANALYTICS_SQL.query({
        query: `
          SELECT COUNT(*) AS log_events
          FROM logs.workersLogs
          WHERE scriptName = 'norm' AND timestamp >= $start AND timestamp < $end
        `,
        params: { start: startIso, end: endIso },
      });
      logEvents = nonNegInt(Number((logRes.data?.[0] as Record<string, unknown> | undefined)?.log_events ?? 0));
    } catch {
      logEvents = 0;
    }
    const row = (res.data?.[0] ?? {}) as Record<string, unknown>;
    const inferences = nonNegInt(Number(row.inferences ?? 0));
    const outputTokens = nonNegInt(Number(row.output_tokens ?? 0));
    const rawKb = nonNegInt(Number(row.output_kb_billed ?? 0));
    const rawAttempts = nonNegInt(Number(row.total_attempts ?? 0));
    return {
      inferences,
      outputTokens,
      outputKbBilled: rawKb > 0 ? rawKb : Math.ceil((outputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024),
      totalAttempts: rawAttempts > 0 ? rawAttempts : inferences,
      streamInferences: nonNegInt(Number(row.stream_inferences ?? 0)),
      bridgedInferences: nonNegInt(Number(row.bridged_inferences ?? 0)),
      externalTransfers: nonNegInt(Number(row.external_transfers ?? 0)),
      gasFeeTotalNanos: nonNegInt(Number(row.gas_fee_total ?? 0)),
      gasBilledTotalNanos: nonNegInt(Number(row.gas_billed_total ?? row.gas_fee_total ?? 0)),
      aeWrites: inferences,
      logEvents,
    };
  }

  const row = await env.DB.prepare(
    `SELECT
       COUNT(*) AS inferences,
       COALESCE(SUM(output_tokens), 0) AS output_tokens,
       COALESCE(SUM(gas_fee_nanos), 0) AS gas_fee_total,
       COALESCE(SUM(gas_billed_nanos), 0) AS gas_billed_total,
       COALESCE(SUM(CASE WHEN provider_user IS NOT NULL AND provider_user != address AND token_billed_nanos > 0 THEN 1 ELSE 0 END), 0) AS external_transfers
     FROM requests
     WHERE created_at >= ? AND created_at < ?`,
  )
    .bind(windowStartSec, windowEndSec)
    .first<{
      inferences: number;
      output_tokens: number;
      gas_fee_total: number;
      gas_billed_total: number;
      external_transfers: number;
    }>();

  const inferences = nonNegInt(row?.inferences ?? 0);
  const outputTokens = nonNegInt(row?.output_tokens ?? 0);
  return {
    inferences,
    outputTokens,
    outputKbBilled: Math.ceil((outputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024),
    totalAttempts: inferences,
    streamInferences: 0,
    bridgedInferences: 0,
    externalTransfers: nonNegInt(row?.external_transfers ?? 0),
    gasFeeTotalNanos: nonNegInt(row?.gas_fee_total ?? 0),
    gasBilledTotalNanos: nonNegInt(row?.gas_billed_total ?? row?.gas_fee_total ?? 0),
    aeWrites: inferences,
    logEvents: 0,
  };
}

export type GasCronResult =
  | { status: 'appended'; epoch: GasEpochRecord }
  | { status: 'skipped'; reason: 'missing_credentials' | 'recent_epoch_exists' }
  | { status: 'error'; message: string };

/**
 * Cron Trigger 入口：每日 UTC 00:00 自动执行一次双通道水库 PI 校准。
 *
 * 严格 fail-closed：
 *   - 未配置 `CF_ANALYTICS_READ_TOKEN` / `CF_ACCOUNT_ID` 时安静跳过，维持当前费率；
 *   - 外部 GraphQL 或 AE SQL 查询失败时记录异常日志并保持上一合法 epoch 不变，绝不写入脏数据。
 */
export async function runGasControllerCron(
  env: Env,
  options?: { nowSec?: number; fetchFn?: typeof fetch },
): Promise<GasCronResult> {
  if (!env.CF_ANALYTICS_READ_TOKEN?.trim() || !env.CF_ACCOUNT_ID?.trim()) {
    return { status: 'skipped', reason: 'missing_credentials' };
  }

  const nowSec = options?.nowSec ?? nowSeconds();
  try {
    const latest = await loadLatestGasEpoch(env);
    if (latest && nowSec - latest.window_end < GAS_CONTROLLER_PARAMS.min_epoch_gap_seconds) {
      return { status: 'skipped', reason: 'recent_epoch_exists' };
    }

    const prevState = latest ? stateFromEpoch(latest) : INITIAL_CONTROLLER_STATE;
    const prevRates = latest ? ratesFromEpoch(latest) : DEFAULT_DYNAMIC_GAS_RATES;

    // 对齐窗口：若有上一个 epoch 且间隔不超过 48h，则紧接其 window_end（无缝不重叠）；否则取过去整 24h。
    const windowEnd = nowSec;
    const windowStart =
      latest && windowEnd > latest.window_end && windowEnd - latest.window_end <= GAS_CONTROLLER_PARAMS.window_seconds * 2
        ? latest.window_end
        : windowEnd - GAS_CONTROLLER_PARAMS.window_seconds;

    const [cf, billed, currentOverdraftDeficit] = await Promise.all([
      fetchCloudflareMetrics(env, windowStart, windowEnd, options?.fetchFn),
      fetchBilledWindowMetrics(env, windowStart, windowEnd),
      queryCurrentOverdraftDeficitNanos(env),
    ]);

    // 首次从旧版迁移升级（latest 存在但尚未记录 overdraft_deficit_nanos）时，
    // 以本期快照锚定现金口径基线（ΔD = 0），避免把历史累计欠费一次性砸进单日窗口；
    // 全新空库或上一期已落库快照时，按 D_t - D_{t-1} 精确核算净增量。
    const prevOverdraftDeficit =
      latest === null
        ? 0
        : latest.overdraft_deficit_nanos === null || latest.overdraft_deficit_nanos === undefined
          ? currentOverdraftDeficit
          : nonNegInt(latest.overdraft_deficit_nanos);
    const overdraftDeltaNanos = currentOverdraftDeficit - prevOverdraftDeficit;

    // 按上期生效费率精确分解本周期已收的 CPU、read_subsidy 与 D1 读写 Gas（使用逐笔取整 KB 与真实尝试数）：
    const billedCpuNanos =
      billed.totalAttempts * prevRates.cpu_base +
      billed.outputKbBilled * prevRates.cpu_per_kb +
      billed.streamInferences * prevRates.cpu_stream +
      billed.bridgedInferences * prevRates.cpu_bridge;
    const billedD1ReadNanos = billed.inferences * GAS_SCHEDULE.d1_reads;
    // 每笔推理结算至少写 2 行（debit + request），跨用户转账再 +1 行。
    const billedD1WriteNanos = (billed.inferences * 2 + billed.externalTransfers) * GAS_SCHEDULE.d1_row_write;
    const billedAeWriteNanos = billed.inferences * GAS_SCHEDULE.ae_write;
    const componentDirect =
      billed.inferences * (GAS_SCHEDULE.worker_invocation + GAS_SCHEDULE.log_event) +
      billedD1ReadNanos +
      billedD1WriteNanos +
      billedAeWriteNanos +
      billedCpuNanos;
    const split =
      billed.gasBilledTotalNanos > 0
        ? splitGasTotalByReadSubsidy(billed.gasBilledTotalNanos, prevRates.read_subsidy_bps)
        : {
            directGasNanos: componentDirect,
            readSubsidyNanos: Math.round((componentDirect * prevRates.read_subsidy_bps) / 10_000),
          };

    // 跨版本升级（v1/v2 → v3 重标定 CPU 基准）首个过渡窗：将上期实际费率折算为新基准等效乘数，
    // 防止用旧基准下的 0.40× 乘数直接限幅新基准而人为压扁单价。
    const Pcpu = GAS_CONTROLLER_PARAMS.cpu;
    const v3BaselineWork =
      billed.totalAttempts * Pcpu.base_cpu_base +
      billed.outputKbBilled * Pcpu.base_cpu_per_kb +
      billed.streamInferences * Pcpu.base_cpu_stream +
      billed.bridgedInferences * Pcpu.base_cpu_bridge;
    const stepPrevRates: DynamicGasRates =
      latest && latest.algorithm_version !== GAS_CONTROLLER_ALGORITHM_V3 && v3BaselineWork > 0 && billedCpuNanos > 0
        ? {
            ...prevRates,
            cpu_multiplier_bps: Math.round(
              clamp((billedCpuNanos / v3BaselineWork) * 10_000, Pcpu.min_multiplier_bps, Pcpu.max_multiplier_bps),
            ),
          }
        : prevRates;

    const draft = stepGasController(
      prevState,
      stepPrevRates,
      {
        window_start: windowStart,
        window_end: windowEnd,
        cf_invocations: cf.invocations,
        cf_cpu_us: cf.cpuUs,
        cf_d1_rows_read: cf.d1RowsRead,
        cf_d1_rows_written: cf.d1RowsWritten,
        cf_d1_storage_bytes: cf.d1StorageBytes,
        cf_ae_writes: billed.aeWrites,
        cf_ae_reads: null,
        cf_log_events: billed.logEvents,
        billed_inferences: billed.inferences,
        billed_output_tokens: billed.outputTokens,
        billed_output_kb: billed.outputKbBilled,
        billed_attempts: billed.totalAttempts,
        billed_stream_inferences: billed.streamInferences,
        billed_bridged_inferences: billed.bridgedInferences,
        billed_cpu_nanos: billedCpuNanos,
        billed_direct_gas_nanos: split.directGasNanos,
        billed_read_subsidy_nanos: split.readSubsidyNanos,
        billed_d1_read_nanos: billedD1ReadNanos,
        billed_d1_write_nanos: billedD1WriteNanos,
        billed_gas_total_nanos: billed.gasBilledTotalNanos,
        billed_ae_write_nanos: billedAeWriteNanos,
        overdraft_deficit_nanos: currentOverdraftDeficit,
        overdraft_delta_nanos: overdraftDeltaNanos,
      },
      nowSec,
      'cron',
    );

    const epoch = await appendGasEpoch(env, draft);
    return { status: 'appended', epoch };
  } catch (error) {
    logError('gas_controller_cron_error', error, { now_sec: nowSec });
    return { status: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}
