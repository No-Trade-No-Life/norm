/**
 * 自动 Gas 双通道水库 PI 控制器（路径 A：Worker 内生 Cron + 只追加 `gas_epochs` + 公开验算）。
 *
 * 为什么是「前馈 EWMA + 累计盈亏水库 PI」，而不是教科书经典 PID：
 *   1. 6h 窗口的实测 CPU 噪声高达 ±40%（上游 SSE 分帧粒度变化），原始微分项 D 只会放大抖动；
 *   2. 真正需要守恒的财务目标是「累计净盈亏水库 B_cum → 0」，而非单窗口比率恰好为 1.0；
 *   3. 采用 24h 整周期观测窗口避免 6h 调价与昼夜流量/分帧周期反相共振；
 *   4. 双通道按 Cloudflare 物理账单严格正交拆分，彻底杜绝重复计费：
 *        - 通道 A（CPU 乘数）：对账全站 `workersInvocationsAdaptive.sum.cpuTimeUs`（自然已涵盖
 *          推理与只读的全部 CPU）；
 *        - 通道 B（`read_subsidy`）：只对账**非 CPU** 的未落账公共基础设施成本（未收费调用
 *          300 纳/次 + 未计费 D1 行读/行写），并配齐硬封顶、速率限幅与异常读写比截断
 *          （Anti-Windup），防止恶意刷免费只读接口将攻击成本转嫁给正常推理用户。
 *
 * 所有算法超参数与安全护栏均固化在本文件常量 `GAS_CONTROLLER_PARAMS` 中（进入 `source_sha256`），
 * 不存在任何手动改价管理接口。
 */
import type { Env } from './env';
import {
  GAS_OUTPUT_BYTES_PER_TOKEN,
  GAS_SCHEDULE,
  type DynamicGasRates,
  DEFAULT_DYNAMIC_GAS_RATES,
} from './gas';
import { nowSeconds } from './ids';
import { logError } from './log';

/** 控制器所有算法常量与安全护栏：随代码进入 `source_sha256` 并在 `/api/v1/gas/epochs` 公开。 */
export const GAS_CONTROLLER_PARAMS = {
  algorithm: 'dual_channel_reservoir_pi_v1',
  /** 观测与结算窗口：24 小时整周期（避开昼夜不对称反相共振）。 */
  window_seconds: 86_400,
  /** 幂等防重最小间隔：同一 20 小时内不重复追加 epoch。 */
  min_epoch_gap_seconds: 72_000,
  /** 样本量门槛：窗口内落账推理少于此值时不调整费率（仍真实累加水库，记 low_traffic）。 */
  min_inferences_for_step: 20,
  /** 样本量权重饱和点（24h 400 次推理起全权更新前馈，低流量自动降权防噪声）。 */
  sample_weight_ref_inferences: 400,
  /** Isolate 内存缓存 TTL（毫秒）：热路径 0 次 D1 读，每 Isolate 每 5 分钟最多 1 次主键 1 行点查。 */
  cache_ttl_ms: 300_000,
  /** Cloudflare CPU 单价：$0.02 / 1M CPU-ms = 20 纳/ms。 */
  nanos_per_cpu_ms: 20,

  /** 通道 A：CPU 乘数（10,000 bps = 1.0000× 静态基准）。 */
  cpu: {
    base_cpu_base: GAS_SCHEDULE.cpu_base,
    base_cpu_per_kb: GAS_SCHEDULE.cpu_per_kb,
    base_cpu_bridge: GAS_SCHEDULE.cpu_bridge,
    base_cpu_stream: GAS_SCHEDULE.cpu_stream,
    min_multiplier_bps: 3_500,
    max_multiplier_bps: 25_000,
    /** 单期（24h）最大乘数步幅：|ln(next/prev)| <= 0.15（约 ±16%）。 */
    max_step_log: 0.15,
    /** 单窗实测倍率 Huber 截断范围（相对当前前馈值），防单日离群尖峰拉偏前馈。 */
    obs_ratio_min: 0.5,
    obs_ratio_max: 2.0,
    /** 前馈 EWMA 学习率（对数空间）。 */
    alpha_ff: 0.25,
    /** 水库比例反馈增益。 */
    k_pool: 0.65,
    /** 期望在未来 H 个窗口（5 天）内平缓消化累计盈亏水库。 */
    horizon_windows: 5,
    /** 水库单期最大纠偏幅度（对数空间，约 ±28%）。 */
    pool_corr_max_log: 0.25,
    /** 水库余额反饱和硬边界倍数（相对 horizon_windows × 基准工作量）。 */
    pool_anti_windup_windows: 10,
    /** 工作量 EWMA 衰减系数。 */
    work_ewma_alpha: 0.15,
    /** 冷启动默认日基准 CPU 账单量（纳美元，约 2,000 次推理/日）。 */
    initial_work_ewma_nanos: 5_000_000,
  },

  /** 通道 B：免费只读与公共开销分摊（`read_subsidy`，严格不含 CPU）。 */
  read_subsidy: {
    min_nanos: 0,
    /** 单次推理硬封顶（纳美元）：稳态总 Gas ~3,000 纳的 ~17%，绝不反客为主。 */
    max_nanos: 500,
    /** 单期（24h）最大变化步幅（纳美元）。 */
    max_step_nanos: 40,
    /** 异常读写比截断阈值（bps，30,000 = 3.00×）：防恶意刷只读接口毒化水库。 */
    max_accountable_read_ratio_bps: 30_000,
    /** 前馈 EWMA 学习率。 */
    alpha_ff: 0.20,
    /** 水库比例反馈增益。 */
    k_pool: 0.60,
    /** 期望在未来 H 个窗口（5 天）内平缓消化只读盈亏水库。 */
    horizon_windows: 5,
    pool_corr_min_nanos: -150,
    pool_corr_max_nanos: 200,
    pool_anti_windup_windows: 6,
    inferences_ewma_alpha: 0.15,
    initial_inferences_ewma: 1_500,
  },
} as const;

export type GasControllerState = {
  cpu_ff_bps: number;
  cpu_pool_nanos: number;
  cpu_work_ewma_nanos: number;
  read_ff_nanos: number;
  read_pool_nanos: number;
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
  /** 窗口内实际收取的 CPU Gas 总额（纳美元）；若外部仅提供推理数与输出 token，可由估算函数得出。 */
  billed_cpu_nanos: number;
  /** 窗口内实际收取的 read_subsidy 总额（纳美元）。 */
  billed_read_subsidy_nanos: number;
  /** 窗口内推理侧已计费的 D1 行读成本（纳美元），用于与全库 D1 读做正交差。 */
  billed_d1_read_nanos: number;
  /** 窗口内推理侧已计费的 D1 行写成本（纳美元），用于与全库 D1 写做正交差。 */
  billed_d1_write_nanos: number;
  /** D1 主库存储字节峰值（d1StorageAdaptiveGroups.max.databaseSizeBytes）。 */
  cf_d1_storage_bytes?: number;
  /** Workers Analytics Engine 写入数据点数（norm_requests 窗口内写入数）。 */
  cf_ae_writes?: number;
  /** Workers Analytics Engine 读取查询次数（null = Cloudflare 项目级 API 暂未公开）。 */
  cf_ae_reads?: number | null;
  /** Workers Logs 异常/自定义日志事件条数（scriptName='norm'）。 */
  cf_log_events?: number;
  /** 窗口内 Norm 账单实收 Gas 总额（纳美元，SUM(gas_billed_nanos)）。 */
  billed_gas_total_nanos?: number;
  /** 窗口内推理账单已收 AE 写入费（纳美元，billed_inferences × 250）。 */
  billed_ae_write_nanos?: number;
};

export type GasEpochRecord = {
  epoch_id: number;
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
  billed_read_subsidy_nanos: number;
  billed_d1_read_nanos: number;
  billed_d1_write_nanos: number;
  billed_gas_total_nanos: number;
  billed_ae_write_nanos: number;
  actual_cpu_nanos: number;
  actual_read_cost_nanos: number;
  accountable_read_cost_nanos: number;
  read_ratio_bps: number;
  read_anomaly_clamped: number;
  cpu_ff_bps: number;
  cpu_pool_nanos: number;
  cpu_work_ewma_nanos: number;
  read_ff_nanos: number;
  read_pool_nanos: number;
  inferences_ewma: number;
  cpu_multiplier_bps: number;
  cpu_base_nanos: number;
  cpu_per_kb_nanos: number;
  cpu_bridge_nanos: number;
  cpu_stream_nanos: number;
  read_subsidy_nanos: number;
  trigger_source: string;
  skipped_reason: string | null;
  created_at: number;
};

export type GasEpochDraft = Omit<GasEpochRecord, 'epoch_id'>;

export const INITIAL_CONTROLLER_STATE: GasControllerState = {
  cpu_ff_bps: 10_000,
  cpu_pool_nanos: 0,
  cpu_work_ewma_nanos: GAS_CONTROLLER_PARAMS.cpu.initial_work_ewma_nanos,
  read_ff_nanos: GAS_SCHEDULE.read_subsidy,
  read_pool_nanos: 0,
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

/** 根据 CPU 乘数（bps）派生四项 CPU 单价（纳美元整数，至少为 1 避免零除或免费）。 */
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

/** 把 `gas_epochs` 表的一行投影为请求热路径使用的 `DynamicGasRates`。 */
export function ratesFromEpoch(row: Pick<
  GasEpochRecord,
  | 'epoch_id'
  | 'effective_at'
  | 'cpu_multiplier_bps'
  | 'cpu_base_nanos'
  | 'cpu_per_kb_nanos'
  | 'cpu_bridge_nanos'
  | 'cpu_stream_nanos'
  | 'read_subsidy_nanos'
>): DynamicGasRates {
  const Pcpu = GAS_CONTROLLER_PARAMS.cpu;
  const Pread = GAS_CONTROLLER_PARAMS.read_subsidy;
  const mult = Math.round(clamp(row.cpu_multiplier_bps, Pcpu.min_multiplier_bps, Pcpu.max_multiplier_bps));
  return {
    epoch_id: Math.max(0, Math.round(row.epoch_id)),
    effective_at: nonNegInt(row.effective_at),
    cpu_multiplier_bps: mult,
    cpu_base: Math.max(1, Math.round(row.cpu_base_nanos)),
    cpu_per_kb: Math.max(1, Math.round(row.cpu_per_kb_nanos)),
    cpu_bridge: Math.max(1, Math.round(row.cpu_bridge_nanos)),
    cpu_stream: Math.max(1, Math.round(row.cpu_stream_nanos)),
    read_subsidy: Math.round(clamp(row.read_subsidy_nanos, Pread.min_nanos, Pread.max_nanos)),
  };
}

/** 提取某一行 epoch 的内部控制状态，作为下一周期的输入。 */
export function stateFromEpoch(row: GasEpochRecord): GasControllerState {
  return {
    cpu_ff_bps: row.cpu_ff_bps,
    cpu_pool_nanos: row.cpu_pool_nanos,
    cpu_work_ewma_nanos: row.cpu_work_ewma_nanos,
    read_ff_nanos: row.read_ff_nanos,
    read_pool_nanos: row.read_pool_nanos,
    inferences_ewma: row.inferences_ewma,
  };
}

/**
 * 确定性双通道水库 PI 步进函数（纯函数，无 I/O）。
 *
 * 任何外部审计者把 `prevState`、`prevRates` 与 `/api/v1/gas/epochs` 公开的观测快照代入本函数，
 * 都能逐纳美元复算出下一行的全部内部状态与生效费率。
 */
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
  const billedReadSubsidyNanos = nonNegInt(obs.billed_read_subsidy_nanos);
  const billedD1ReadNanos = nonNegInt(obs.billed_d1_read_nanos);
  const billedD1WriteNanos = nonNegInt(obs.billed_d1_write_nanos);
  const billedGasTotalNanos = nonNegInt(obs.billed_gas_total_nanos ?? 0);
  const billedAeWriteNanos = nonNegInt(obs.billed_ae_write_nanos ?? billedInferences * GAS_SCHEDULE.ae_write);

  // ── 1. 正交物理成本核算 ──────────────────────────────────────────────────────
  // 通道 A：全站实测 CPU 成本（已天然涵盖推理 + 只读 + 管理面 + 拒单的 CPU）。
  const actualCpuNanos = Math.round((cfCpuUs / 1_000) * P.nanos_per_cpu_ms);

  // 通道 B：仅核算**非 CPU** 的未落账公共基础设施成本，与通道 A 严格正交（绝不双收 CPU）。
  const nonBilledInvocations = Math.max(0, cfInvocations - billedInferences);
  const unbilledInvocationCost = nonBilledInvocations * GAS_SCHEDULE.worker_invocation;
  // 若 GraphQL 返回了全库 D1 读写行数，则把超出推理已计费部分的管理面/只读 D1 成本也一并纳入。
  const unbilledD1ReadCost = Math.max(0, cfD1Read * GAS_SCHEDULE.d1_row_read - billedD1ReadNanos);
  const unbilledD1WriteCost = Math.max(0, cfD1Write * GAS_SCHEDULE.d1_row_write - billedD1WriteNanos);
  const actualReadCostNanos = unbilledInvocationCost + unbilledD1ReadCost + unbilledD1WriteCost;

  // 读写比（bps，10000 = 1.00×）；零推理时若存在非推理调用则记为上限标记。
  const rawReadRatioBps =
    billedInferences > 0
      ? Math.round((nonBilledInvocations / billedInferences) * 10_000)
      : nonBilledInvocations > 0
        ? Pread.max_accountable_read_ratio_bps
        : 0;

  // 反刷只读护栏（Anti-Windup）：单窗超出硬封顶或异常读写比的超额部分不计入水库，
  // 绝不让恶意狂刷免费只读接口毒化水库、事后持续惩罚正常推理用户。
  const maxAccountableByCap = billedInferences * Pread.max_nanos;
  const ratioAnomaly = billedInferences > 0 && rawReadRatioBps > Pread.max_accountable_read_ratio_bps;
  const maxAccountableByRatio =
    billedInferences > 0
      ? Math.round(
          billedInferences * (Pread.max_accountable_read_ratio_bps / 10_000) * GAS_SCHEDULE.worker_invocation +
            unbilledD1ReadCost +
            unbilledD1WriteCost,
        )
      : 0;
  const accountableCap = Math.min(maxAccountableByCap, maxAccountableByRatio);
  const accountableReadCostNanos = billedInferences > 0 ? Math.min(actualReadCostNanos, accountableCap) : 0;
  const readAnomalyClamped =
    billedInferences > 0 && (ratioAnomaly || actualReadCostNanos > accountableCap) ? 1 : 0;

  // ── 2. 低流量保护：样本不足时冻结费率，但仍诚实累加水库余额 ──────────────────
  const prevCpuMult = clamp(prevRates.cpu_multiplier_bps, Pcpu.min_multiplier_bps, Pcpu.max_multiplier_bps) / 10_000;
  const prevCpuFf = clamp(prevState.cpu_ff_bps, Pcpu.min_multiplier_bps, Pcpu.max_multiplier_bps) / 10_000;
  const prevWorkEwma = Math.max(100_000, prevState.cpu_work_ewma_nanos);
  const prevInfEwma = Math.max(100, prevState.inferences_ewma);

  const maxCpuPool = Math.round(Pcpu.pool_anti_windup_windows * prevWorkEwma * prevCpuFf);
  const nextCpuPool = Math.round(clamp(prevState.cpu_pool_nanos + (billedCpuNanos - actualCpuNanos), -maxCpuPool, maxCpuPool));

  const maxReadPool = Math.round(Pread.pool_anti_windup_windows * Pread.max_nanos * prevInfEwma);
  const nextReadPool = Math.round(
    clamp(prevState.read_pool_nanos + (billedReadSubsidyNanos - accountableReadCostNanos), -maxReadPool, maxReadPool),
  );

  if (billedInferences < P.min_inferences_for_step) {
    const derived = deriveCpuRates(prevRates.cpu_multiplier_bps);
    return {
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
      billed_read_subsidy_nanos: billedReadSubsidyNanos,
      billed_d1_read_nanos: billedD1ReadNanos,
      billed_d1_write_nanos: billedD1WriteNanos,
      billed_gas_total_nanos: billedGasTotalNanos,
      billed_ae_write_nanos: billedAeWriteNanos,
      actual_cpu_nanos: actualCpuNanos,
      actual_read_cost_nanos: actualReadCostNanos,
      accountable_read_cost_nanos: accountableReadCostNanos,
      read_ratio_bps: rawReadRatioBps,
      read_anomaly_clamped: readAnomalyClamped,
      cpu_ff_bps: prevState.cpu_ff_bps,
      cpu_pool_nanos: nextCpuPool,
      cpu_work_ewma_nanos: prevState.cpu_work_ewma_nanos,
      read_ff_nanos: prevState.read_ff_nanos,
      read_pool_nanos: nextReadPool,
      inferences_ewma: prevState.inferences_ewma,
      cpu_multiplier_bps: derived.cpu_multiplier_bps,
      cpu_base_nanos: derived.cpu_base,
      cpu_per_kb_nanos: derived.cpu_per_kb,
      cpu_bridge_nanos: derived.cpu_bridge,
      cpu_stream_nanos: derived.cpu_stream,
      read_subsidy_nanos: Math.round(clamp(prevRates.read_subsidy, Pread.min_nanos, Pread.max_nanos)),
      trigger_source: triggerSource,
      skipped_reason: 'low_traffic',
      created_at: nowSec,
    };
  }

  // ── 3. 通道 A：CPU 乘数（对数域流量加权前馈 EWMA + 账本水库比例反馈 + 速率限幅） ──
  const sampleWeight = Math.min(1, billedInferences / P.sample_weight_ref_inferences);
  // 基准 1.00× 工作量（纳美元）：优先由本期实收 CPU / 上期乘数反推，兜底按推理数 + 出站 KB 估算。
  const fallbackRefWork =
    billedInferences * Pcpu.base_cpu_base +
    Math.ceil((billedOutputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024) * Pcpu.base_cpu_per_kb;
  const refWorkNanos = billedCpuNanos > 0 ? billedCpuNanos / prevCpuMult : Math.max(1, fallbackRefWork);
  const nextWorkEwma = Math.max(
    100_000,
    Math.round((1 - Pcpu.work_ewma_alpha) * prevWorkEwma + Pcpu.work_ewma_alpha * refWorkNanos),
  );

  // 观测倍率（带 Huber 截断屏蔽单窗离群尖峰）
  const obsCpuMult = actualCpuNanos > 0 ? actualCpuNanos / Math.max(1, refWorkNanos) : prevCpuFf;
  const ratioObs = clamp(obsCpuMult / prevCpuFf, Pcpu.obs_ratio_min, Pcpu.obs_ratio_max);
  const nextCpuFf = clamp(
    prevCpuFf * Math.pow(ratioObs, Pcpu.alpha_ff * sampleWeight),
    Pcpu.min_multiplier_bps / 10_000,
    Pcpu.max_multiplier_bps / 10_000,
  );

  // 累计水库比例纠偏：在未来 horizon_windows 天内平缓收回亏损或退还盈余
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

  // ── 4. 通道 B：只读公共摊销 `read_subsidy`（EWMA 前馈 + 账本水库反馈 + 速率限幅 + 硬封顶） ──
  const nextInfEwma = Math.max(
    100,
    Math.round((1 - Pread.inferences_ewma_alpha) * prevInfEwma + Pread.inferences_ewma_alpha * billedInferences),
  );
  const obsReadPerInf = clamp(accountableReadCostNanos / billedInferences, Pread.min_nanos, Pread.max_nanos);
  const alphaReadEff = Pread.alpha_ff * sampleWeight;
  const nextReadFf = clamp(
    (1 - alphaReadEff) * prevState.read_ff_nanos + alphaReadEff * obsReadPerInf,
    Pread.min_nanos,
    Pread.max_nanos,
  );
  const readHorizonDenom = Math.max(500, Pread.horizon_windows * nextInfEwma);
  const readPoolCorr = clamp(
    Pread.k_pool * (-nextReadPool / readHorizonDenom),
    Pread.pool_corr_min_nanos,
    Pread.pool_corr_max_nanos,
  );
  const targetRead = clamp(nextReadFf + readPoolCorr, Pread.min_nanos, Pread.max_nanos);
  const prevRead = clamp(prevRates.read_subsidy, Pread.min_nanos, Pread.max_nanos);
  const readStep = clamp(targetRead - prevRead, -Pread.max_step_nanos, Pread.max_step_nanos);
  const nextReadSubsidy = Math.round(clamp(prevRead + readStep, Pread.min_nanos, Pread.max_nanos));

  return {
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
    billed_read_subsidy_nanos: billedReadSubsidyNanos,
    billed_d1_read_nanos: billedD1ReadNanos,
    billed_d1_write_nanos: billedD1WriteNanos,
    billed_gas_total_nanos: billedGasTotalNanos,
    billed_ae_write_nanos: billedAeWriteNanos,
    actual_cpu_nanos: actualCpuNanos,
    actual_read_cost_nanos: actualReadCostNanos,
    accountable_read_cost_nanos: accountableReadCostNanos,
    read_ratio_bps: rawReadRatioBps,
    read_anomaly_clamped: readAnomalyClamped,
    cpu_ff_bps: Math.round(nextCpuFf * 10_000),
    cpu_pool_nanos: nextCpuPool,
    cpu_work_ewma_nanos: nextWorkEwma,
    read_ff_nanos: Math.round(nextReadFf),
    read_pool_nanos: nextReadPool,
    inferences_ewma: nextInfEwma,
    cpu_multiplier_bps: derivedCpu.cpu_multiplier_bps,
    cpu_base_nanos: derivedCpu.cpu_base,
    cpu_per_kb_nanos: derivedCpu.cpu_per_kb,
    cpu_bridge_nanos: derivedCpu.cpu_bridge,
    cpu_stream_nanos: derivedCpu.cpu_stream,
    read_subsidy_nanos: nextReadSubsidy,
    trigger_source: triggerSource,
    skipped_reason: null,
    created_at: nowSec,
  };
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
      `SELECT epoch_id, effective_at, cpu_multiplier_bps,
              cpu_base_nanos, cpu_per_kb_nanos, cpu_bridge_nanos, cpu_stream_nanos,
              read_subsidy_nanos
       FROM gas_epochs
       ORDER BY epoch_id DESC
       LIMIT 1`,
    ).first<
      Pick<
        GasEpochRecord,
        | 'epoch_id'
        | 'effective_at'
        | 'cpu_multiplier_bps'
        | 'cpu_base_nanos'
        | 'cpu_per_kb_nanos'
        | 'cpu_bridge_nanos'
        | 'cpu_stream_nanos'
        | 'read_subsidy_nanos'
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
       effective_at, window_start, window_end,
       cf_invocations, cf_cpu_us, cf_d1_rows_read, cf_d1_rows_written,
       cf_d1_storage_bytes, cf_ae_writes, cf_ae_reads, cf_log_events,
       billed_inferences, billed_output_tokens, billed_cpu_nanos, billed_read_subsidy_nanos,
       billed_d1_read_nanos, billed_d1_write_nanos, billed_gas_total_nanos, billed_ae_write_nanos,
       actual_cpu_nanos, actual_read_cost_nanos, accountable_read_cost_nanos,
       read_ratio_bps, read_anomaly_clamped,
       cpu_ff_bps, cpu_pool_nanos, cpu_work_ewma_nanos,
       read_ff_nanos, read_pool_nanos, inferences_ewma,
       cpu_multiplier_bps, cpu_base_nanos, cpu_per_kb_nanos, cpu_bridge_nanos, cpu_stream_nanos,
       read_subsidy_nanos, trigger_source, skipped_reason, created_at
     ) VALUES (
       ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?,
       ?, ?,
       ?, ?, ?,
       ?, ?, ?,
       ?, ?, ?, ?, ?,
       ?, ?, ?, ?
     )`,
  )
    .bind(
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
      draft.billed_read_subsidy_nanos,
      draft.billed_d1_read_nanos,
      draft.billed_d1_write_nanos,
      draft.billed_gas_total_nanos,
      draft.billed_ae_write_nanos,
      draft.actual_cpu_nanos,
      draft.actual_read_cost_nanos,
      draft.accountable_read_cost_nanos,
      draft.read_ratio_bps,
      draft.read_anomaly_clamped,
      draft.cpu_ff_bps,
      draft.cpu_pool_nanos,
      draft.cpu_work_ewma_nanos,
      draft.read_ff_nanos,
      draft.read_pool_nanos,
      draft.inferences_ewma,
      draft.cpu_multiplier_bps,
      draft.cpu_base_nanos,
      draft.cpu_per_kb_nanos,
      draft.cpu_bridge_nanos,
      draft.cpu_stream_nanos,
      draft.read_subsidy_nanos,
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
    return {
      inferences,
      outputTokens: nonNegInt(Number(row.output_tokens ?? 0)),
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
  return {
    inferences,
    outputTokens: nonNegInt(row?.output_tokens ?? 0),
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

    // 对齐窗口：若有上一个 epoch 且不超过 48h，则紧接其 window_end；否则取过去整 24h。
    const windowEnd = nowSec;
    const windowStart = windowEnd - GAS_CONTROLLER_PARAMS.window_seconds;

    const [cf, billed] = await Promise.all([
      fetchCloudflareMetrics(env, windowStart, windowEnd, options?.fetchFn),
      fetchBilledWindowMetrics(env, windowStart, windowEnd),
    ]);

    // 按上期生效费率精确分解本周期已收的 CPU、read_subsidy 与 D1 读写 Gas：
    const billedCpuNanos =
      billed.inferences * prevRates.cpu_base +
      Math.ceil((billed.outputTokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024) * prevRates.cpu_per_kb +
      billed.streamInferences * prevRates.cpu_stream +
      billed.bridgedInferences * prevRates.cpu_bridge;
    const billedReadSubsidyNanos = billed.inferences * prevRates.read_subsidy;
    const billedD1ReadNanos = billed.inferences * GAS_SCHEDULE.d1_reads;
    // 每笔推理结算至少写 2 行（debit + request），跨用户转账再 +1 行。
    const billedD1WriteNanos = (billed.inferences * 2 + billed.externalTransfers) * GAS_SCHEDULE.d1_row_write;

    const draft = stepGasController(
      prevState,
      prevRates,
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
        billed_cpu_nanos: billedCpuNanos,
        billed_read_subsidy_nanos: billedReadSubsidyNanos,
        billed_d1_read_nanos: billedD1ReadNanos,
        billed_d1_write_nanos: billedD1WriteNanos,
        billed_gas_total_nanos: billed.gasBilledTotalNanos,
        billed_ae_write_nanos: billed.inferences * GAS_SCHEDULE.ae_write,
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
