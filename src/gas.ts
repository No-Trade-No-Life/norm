/**
 * 动态 Gas 计费：从 300 纳美元（Worker 调用）起步，按请求实际经过的付费点逐项累加直接资源成本，
 * 再统一乘以通道 B 公共只读摊销系数（按 DirectGas 等比分摊，谁用的多谁承担多）。
 *
 * 四条硬约束：
 *   1. 不允许在计费（结算）发生后再事后获取计费信息：`finalizeForSettlement()` 冻结计量器，
 *      之后任何 `charge()` 直接抛错；
 *   2. 不允许少收漏收：Worker 调用、Workers Logs、CPU 保守估算、D1 读上界、每一次实际发生的
 *      D1 行写（表行 + 所有受影响二级索引）全部按 Cloudflare 列表价入账；
 *   3. 余额不足提前中止：持有鉴权时顺手读出的可用余额快照，在入口（安全阈值）、写亲和前、
 *      发往上游前与重试前提前拦截，省掉多余的 D1 写与上游调用；
 *   4. 零计费 Overhead：纯内存整数累加，不发起任何额外的网络或 D1 调用。
 *
 * 与 `src/pricing.ts` 一样写在代码里（进入 `source_sha256` 构建哈希），改价 = 改代码 = 一次
 * 可被审查的合并，并在 `GET /api/v1/pricing` 完整公开。
 */

/** D1 行读单价：$0.001 / 1M 行 = 1 纳/行（$1 = 1e9 纳）。 */
export const D1_ROW_READ_NANOS = 1;
/**
 * 入口预付的固定行读（单位：行）。
 *
 * 只覆盖拿不到 `meta` 的点查：鉴权 2 行（`consumers JOIN principals`）+
 * 结算 `UPDATE principals` 2 行 + 会话亲和点查 1 行。选举址全表扫与型号覆盖
 * 这两条 `.all()` 读到多少行，由 `chargeD1Reads(meta.rows_read)` 按实测累加。
 */
export const D1_READ_RESERVED_ROWS = 5;

/** Cloudflare 列表价换算后的单价（整数纳美元；比例项单位为基点 bps，10,000 = 100%）。 */
export const GAS_SCHEDULE = {
  /** Workers Paid：$0.30 / 1M 次调用。 */
  worker_invocation: 300,
  /**
   * Workers Logs：wrangler.jsonc 已设 `invocation_logs: false`，正常请求不产生 invocation log，
   * 仅保留 `console.error` 等异常应用日志；每笔留 10 纳作偶发错误日志摊销（绝不漏收）。
   */
  log_event: 10,
  /**
   * 基础 CPU 定额（≈ 27.9 CPU-ms × $0.02 / 1M CPU-ms = 558 纳），每开始一次转发计一次。
   *
   * 定额只跟着 Cloudflare 实测 CPU 走（`workersInvocationsAdaptive.sum.cpuTimeUs`，
   * 口径见 `scripts/cpu-drift.mjs`）。11-28 一天里这条定额在 700 / 1,400 / 1,041 / 500
   * 之间来回摆，最后定位到两件事：**Worker 的 CPU 由出站体积决定，跟入站体积没关系**
   * （入站 token 的回归系数是负的，换成输出 token 后 R²=0.993）；以及每输出 token 的
   * 单价本身会随上游分帧（一次 SSE 事件塞几个 token）在 33–100 µs 之间变。
   * 这个单价会随上游分帧在 55–135 µs/输出 token 之间变（一次 SSE 事件塞几个 token
   * 决定 Worker 的逐帧开销），定额只能按最近 24 小时窗口的实测均值标定：87.5 µs/token。
   * 与出站体积成正比的另一半在 `cpu_per_kb`，由 `chargeCpuForOutputTokens()` 累加。
   */
  cpu_base: 558,
  /**
   * 与**出站**体积成正比的 CPU（纳 / KB，按 output_tokens × 4 B 折算）：448 纳/KB
   * ≈ 1.75 纳/输出 token ≈ 87.5 µs/输出 token。
   * 入站体积不再计 CPU：它不解释 CPU（解析与转发都不随入站 token 走）。
   */
  cpu_per_kb: 448,
  /** 跨方言协议与工具调用桥接的额外 CPU（≈ +5 CPU-ms）。同方言直通不收。 */
  cpu_bridge: 100,
  /** 流式 SSE 逐帧拆包与用量嗅探的额外 CPU（≈ +3 CPU-ms）。非流式不收。 */
  cpu_stream: 60,
  /** D1 行读单价：$0.001 / 1M 行 = 1 纳/行。公开在 /api/v1/pricing 的 schedule 里。 */
  d1_row_read: D1_ROW_READ_NANOS,
  /**
   * 入口预付的行读（5 行 × 1 纳/行）：只覆盖拿不到 `meta` 的点查，
   * 其余按 `report()` 实测累加——单价正确，就不需要再靠「向上取整碰运气」。
   */
  d1_reads: D1_READ_RESERVED_ROWS * D1_ROW_READ_NANOS,
  /** D1 行写：$1.00 / 1M 行写（表行与每一条二级索引各计 1 行）。 */
  d1_row_write: 1_000,
  /**
   * Workers Analytics Engine 写入：$0.25 / 1M data points = 250 纳/次。
   * 结算时同步抄送一条请求级分析记录（`norm_requests`），供用户级与全站级聚合分析；
   * 费用由下游用户承担（未来可允许用户配置开关）。
   */
  ae_write: 250,
  /**
   * 免费只读与公共设施维护的等比摊销比例（基点 bps，10,000 = +100%）：
   * 读操作不计费、不写库（忌讳「读导致写」），其非 CPU 公共开销（非推理调用、未落账 D1 读写与存储）
   * 不再按次收固定人头税，而是按本次请求的直接资源 Gas（DirectGas）等比乘以 `(1 + read_subsidy_bps / 10000)`
   * 均摊：谁消耗的直接 Gas 更多，谁承担更多的公共维护费，所有人体感完全一致。冷启动初始 0 bps（1.00×）。
   */
  read_subsidy_bps: 0,
} as const;

/**
 * 结算那两条语句各写多少行——**结构事实**，不是经验值。
 *
 *   - `UPDATE principals`（消费方扣款）：按 `address` 主键命中 1 行。线上 `principals`
 *     只有主键自动索引，扣款改的列（gas_spend / token_spend / earn / request_count）都不在二级索引里 → 1 行。
 *     乐观锁冲突时未命中 = 0 行，那一次不收费、直接重来。
 *   - `INSERT requests`：`requests` 是 WITHOUT ROWID 聚簇表（主键 (address, id)），
 *     线上 `sqlite_master` 里 0 条二级索引 → 1 行。
 *
 * 为什么这两条只能按结构算：请求行里写的那个 Gas 数字**包含写这一行本身的成本**——
 * 先有价才能写、先写才有价，环在这里闭合。除了这两条，转发面上每一次 D1 写都按语句
 * 返回的 `meta.rows_written` 实测收费（见 `GasMeter.chargeD1Writes`），写 0 行就收 0。
 */
export const D1_SETTLE_WRITES = {
  /** UPDATE principals：扣消费方的 Gas 与 Token。 */
  debit: 1,
  /** INSERT requests：这一次调用的账本行。 */
  request: 1,
} as const;

/**
 * 转发路径上每个 D1 写操作的**预估**行写数（表行 + 受影响二级索引）。
 *
 * 这些数只用在两处拿不到 `meta` 的地方：余额闸门（写之前先判断付不付得起）与
 * `GET /api/v1/pricing` 的公开价目表。**收费不读这张表**：能拿到 `meta` 的写一律
 * 按 `chargeD1Writes(meta.rows_written)` 实测收；只有上面那两条「价格写在它自己那一行里」
 * 的结算语句按结构算，并在写完之后用 `meta.rows_written` 核对（漂了就报错）。
 * 每增删一条索引，都必须同步更新这里与单测。
 */
export const D1_ROW_WRITES = {
  /** UPDATE consumers SET last_used_at = ?（非索引列，按 UTC 自然日节流，每天最多 1 行）。 */
  consumer_touch: 1,
  /** UPSERT affinities（WITHOUT ROWID 聚簇表，PRIMARY KEY (address, affinity_hash)，0 二级索引）：1 行。 */
  affinity_upsert: 1,
  /** DELETE affinities 每删 1 行（WITHOUT ROWID，0 二级索引）：1 行。 */
  affinity_delete: 1,
  /** DELETE provider_models 每删 1 行：表 1 + PK 1 + provider_models_model 1 = 3 行。 */
  provider_model_delete: 3,
  /** UPDATE providers SET cooldown_until = ?, cooldown_reason = ?（非索引列，按主键 1 行写）。 */
  provider_cooldown: 1,
  /** 结算两段：扣款 1 行 + 请求行 1 行，见 `D1_SETTLE_WRITES`。 */
  settle: D1_SETTLE_WRITES.debit + D1_SETTLE_WRITES.request,
  /**
   * 跨用户 Token 价值转移结算：调用他人/公共池上游且产生 Token 费时，
   * 额外 UPDATE principals（上游提供方 earn_nanos / external_earn_count 非索引，1 行）；调用自有上游时为 0 行。
   */
  token_transfer: 1,
  /**
   * 消费者预算累计：钥匙设了 budget_nanos 时，结算额外
   * `UPDATE consumers SET spent_nanos = spent_nanos + ? WHERE id = ?`。
   * 按主键命中、`spent_nanos` 不在任何二级索引里 → 严格 1 行写。
   * 没设预算的钥匙（默认）完全不执行这条 UPDATE，稳态 0 行写、0 Gas。
   */
  consumer_budget: 1,
  /** INSERT / UPDATE video_jobs（WITHOUT ROWID 聚簇表，PRIMARY KEY (address, job_id)，0 二级索引）：1 行。 */
  video_job_write: 1,
} as const;

/**
 * 是否允许欠费（余额可以为负）。当前为 `false`：正式计费。
 *
 * **部署级别的常量，不是运维开关**：改它 = 改代码 = 一次可审查的合并 + 一次部署，和改价
 * 走同一条路。为 `true` 时，入口的余额闸门（`canStart` / `canAfford`）与结算时的「扣不满就
 * 少扣」都不生效——账户可以透支使用上游（测试期策略，新账户余额从 0 开始）。为 `false` 时，
 * 余额低于安全阈值在入口直接 402，推理余额永不为负，结算差额记入 `unbilled_nanos`。
 */
export const ALLOW_OVERDRAFT = false;

/**
 * 自有上游（自转自）的 Gas 由站点垫付，**不设额度**。
 *
 * 自转自的 Token 费在同一个账户里自收自付、净额恒为 0——站点为这一单真实付出的只有 Gas。
 * 所以「余额够不够」只对「花别人的 Token」有意义：调用自己名下的上游时，余额耗尽（甚至
 * 已经是负数）照样放行，Gas 照实记账、余额可以一直为负；他人 / 公共池上游一分不垫。
 *
 * 为什么不做「每账户额度」：账户是免费的，额度挡不住任何人，只会让真正在用的人去换号，
 * 而换号对站点毫无意义——被垫付的 Gas 本来就是站点真实付给 Cloudflare 的那几分钱，且
 * 每一单都要调用方自己掏上游的 Token 钱。所以这里宁可没有阈值。
 */

/**
 * 毛利率（基点，10,000 bps = 100%）。
 * 目前定为 0（即 1.0× 纯成本价，维持不亏本）；未来调整只需改这一行。
 */
export const GAS_MARGIN_BPS = 0;

/** 向上取整施加毛利倍数，绝不向下截断导致少收。 */
export function applyGasMargin(rawNanos: number, marginBps: number = GAS_MARGIN_BPS): number {
  if (marginBps <= 0) return rawNanos;
  return Math.ceil((rawNanos * (10_000 + marginBps)) / 10_000);
}

/**
 * 向上取整施加通道 B 公共只读摊销系数（按 DirectGas 等比分摊，绝不向下截断导致少收）。
 * 例如 `readSubsidyBps = 1_500` 表示乘以 `1.1500×`（+15.00%）。
 */
export function applyReadSubsidy(
  directNanos: number,
  readSubsidyBps: number = GAS_SCHEDULE.read_subsidy_bps,
): number {
  if (readSubsidyBps <= 0 || directNanos <= 0) return directNanos;
  return Math.ceil((directNanos * (10_000 + readSubsidyBps)) / 10_000);
}

/**
 * 请求刚进入 Worker 就已经发生的固有直接基础成本（300 + 10 + 5 = 315 纳）。
 *
 * **CPU 定额与通道 B 公共摊销不在这里**：
 *   - CPU 定额只对真正发往上游的那一次转发计（`GAS_FORWARD_BASE_NANOS`）；
 *   - 通道 B 公共只读摊销按整笔请求的直接资源总成本（`DirectGas`）等比乘以 `(1 + read_subsidy_bps / 10000)`，
 *     不再作为按次人头税塞进入口常量。
 */
export const GAS_ENTRY_BASE_NANOS =
  GAS_SCHEDULE.worker_invocation +
  GAS_SCHEDULE.log_event +
  GAS_SCHEDULE.d1_reads;

/**
 * 一次**真正开始的转发**要计的基础 CPU（`cpu_base`，纳/次）。
 *
 * 与 `cpu_per_kb` 一起构成推理路径的 CPU 定额：只有走到了发往上游这一步才计，
 * 二次重试再计一次（同一次请求确实又跑了一遍执行路径）；按体积的那一半在结算前
 * 按**出站** token 数累加（`chargeCpuForOutputTokens`）。
 */
export const GAS_FORWARD_BASE_NANOS = GAS_SCHEDULE.cpu_base;

/** 出站 token 折算成字节用的密度（JSON/SSE 文本的粗略值，与 drift 脚本同一口径）。 */
export const GAS_OUTPUT_BYTES_PER_TOKEN = 4;

/** 刷新消费者密钥最近使用时间的写入成本（1,000 纳，按 UTC 自然日节流）。 */
export const GAS_CONSUMER_TOUCH_NANOS = D1_ROW_WRITES.consumer_touch * GAS_SCHEDULE.d1_row_write;

/** 累计消费者预算的写入成本（1,000 纳：consumers.spent_nanos 按主键 1 行写）；未设预算时为 0。 */
export const GAS_CONSUMER_BUDGET_NANOS = D1_ROW_WRITES.consumer_budget * GAS_SCHEDULE.d1_row_write;

/** 结算落库成本（2,250 纳：消费方 principals 1 行 + requests WITHOUT ROWID 1 行 + AE 分析抄送 1 点 250）。 */
export const GAS_SETTLE_NANOS =
  D1_ROW_WRITES.settle * GAS_SCHEDULE.d1_row_write + GAS_SCHEDULE.ae_write;

/** 跨用户 Token 价值转移的额外落库成本（1,000 纳：上游提供方 principals.earn_nanos 1 行）。 */
export const GAS_TOKEN_TRANSFER_NANOS = D1_ROW_WRITES.token_transfer * GAS_SCHEDULE.d1_row_write;

/** 写一次会话亲和的成本（1,000 纳：affinities WITHOUT ROWID 1 行）。 */
export const GAS_AFFINITY_UPSERT_NANOS = D1_ROW_WRITES.affinity_upsert * GAS_SCHEDULE.d1_row_write;

/** 写入或更新一条异步视频任务句柄的成本（1,000 纳：video_jobs WITHOUT ROWID 1 行）。 */
export const GAS_VIDEO_JOB_WRITE_NANOS = D1_ROW_WRITES.video_job_write * GAS_SCHEDULE.d1_row_write;

/** 一次完整结算的最低 Gas 底线（不含转发 CPU：入口 315 + 结算 2,250 = 2,565 纳）。 */
export const GAS_FLOOR_NANOS = applyGasMargin(
  applyReadSubsidy(GAS_ENTRY_BASE_NANOS + GAS_SETTLE_NANOS, GAS_SCHEDULE.read_subsidy_bps),
);

/**
 * 动态 Gas 费率快照（由双通道水库 PI 控制器按 24h 整周期产出，见 `src/gas-controller.ts`）。
 *
 * 一次推理请求在入口读取并钉死一份 `DynamicGasRates`，直到结算冻结全程不变，
 * 严格满足硬约束 1（不允许结算后再事后补数或中途改价）。
 */
export type DynamicGasRates = {
  /** 当前生效的 epoch 编号；0 表示尚未产出自动 epoch、使用静态基准值。 */
  epoch_id: number;
  /** 本 epoch 生效时间戳（UTC 秒）；静态基准为 0。 */
  effective_at: number;
  /** 通道 A：CPU 乘数（基点，10,000 = 1.0000× 静态基准）。 */
  cpu_multiplier_bps: number;
  cpu_base: number;
  cpu_per_kb: number;
  cpu_bridge: number;
  cpu_stream: number;
  /** 通道 B：免费只读与公共开销的等比摊销比例（基点 bps，10,000 = +100%，乘于 DirectGas）。 */
  read_subsidy_bps: number;
};

/** 静态基准动态费率快照（冷启动 / 单测 / 未配置 CF 只读凭据时的 fail-closed 默认值）。 */
export const DEFAULT_DYNAMIC_GAS_RATES: DynamicGasRates = {
  epoch_id: 0,
  effective_at: 0,
  cpu_multiplier_bps: 10_000,
  cpu_base: GAS_SCHEDULE.cpu_base,
  cpu_per_kb: GAS_SCHEDULE.cpu_per_kb,
  cpu_bridge: GAS_SCHEDULE.cpu_bridge,
  cpu_stream: GAS_SCHEDULE.cpu_stream,
  read_subsidy_bps: GAS_SCHEDULE.read_subsidy_bps,
};

/** 将动态费率快照与静态资源单价表合并为当前生效的完整价目表。 */
export function gasScheduleFor(rates: DynamicGasRates = DEFAULT_DYNAMIC_GAS_RATES) {
  return {
    ...GAS_SCHEDULE,
    cpu_base: rates.cpu_base,
    cpu_per_kb: rates.cpu_per_kb,
    cpu_bridge: rates.cpu_bridge,
    cpu_stream: rates.cpu_stream,
    read_subsidy_bps: rates.read_subsidy_bps,
  };
}

/** 计算入口直接基础 Gas（Worker 调用 + 日志摊销 + D1 预留读 = 315 纳；通道 B 改为乘数作用于总 DirectGas）。 */
export function gasEntryBaseFor(_rates: DynamicGasRates = DEFAULT_DYNAMIC_GAS_RATES): number {
  return GAS_ENTRY_BASE_NANOS;
}

/** 根据当前动态费率计算单次完整结算的最低 Gas 底线（不含转发 CPU，含通道 B 等比摊销与毛利）。 */
export function gasFloorFor(
  rates: DynamicGasRates = DEFAULT_DYNAMIC_GAS_RATES,
  marginBps: number = GAS_MARGIN_BPS,
): number {
  const directFloor = gasEntryBaseFor(rates) + GAS_SETTLE_NANOS;
  return applyGasMargin(applyReadSubsidy(directFloor, rates.read_subsidy_bps), marginBps);
}

/**
 * 默认余额安全阈值（10,000 纳 = $0.00001）：
 * 余裕覆盖「跨方言 + 流式 + 当日首次 touch + 写亲和」（5,283 纳，即使叠加 50% 通道 B 封顶也仅 7,925 纳）；
 * 更贵的纠偏重试路径由发往上游前的预算熔断兜底，不会欠费。
 * 余额低于该阈值时在入口直接 402 拒绝，0 次 D1 写、0 次上游调用。
 */
export const DEFAULT_MIN_BALANCE_NANOS = 10_000;

export type GasMeterOptions = {
  /** 入口鉴权时读到的可用余额快照（纳美元）。 */
  availableNanos: number;
  /** 入口安全余额阈值；绝不会低于一次最低执行 Gas（GAS_FLOOR_NANOS）。 */
  minBalanceNanos?: number;
  /** 毛利率（基点），默认取 GAS_MARGIN_BPS。 */
  marginBps?: number;
  /**
   * 是否允许欠费，默认取部署常量 `ALLOW_OVERDRAFT`。
   *
   * 生产路径永不传它；只有单测会显式传值，分别验证闸门在两种取值下的行为。
   */
  allowOverdraft?: boolean;
  /**
   * 这一单还允不允许动用「站点免费垫付 Gas」，默认 `true`（兼容全部现有单测）。
   *
   * 生产路径按全站垫付限速（`GAS_FRONT_LIMITER`）逐单判定：零余额账户被限速后传
   * `false`，`GasMeter` 就退回「余额必须覆盖 Gas」的普通规则，闸门 A 直接 402。
   */
  allowSelfFronting?: boolean;
  /**
   * 本次请求钉死的动态 Gas 费率快照（来自 `loadActiveGasRates` 5 分钟 Isolate 缓存）。
   * 省略时使用静态基准 `DEFAULT_DYNAMIC_GAS_RATES`（兼容全部存量单测）。
   */
  rates?: DynamicGasRates;
};

/**
 * 请求级动态 Gas 计量器。
 *
 * 生命周期：new GasMeter() → 沿执行路径多次 charge() 累计纯净 DirectGas → settle 前 finalizeForSettlement() 冻结。
 * 冻结时（以及所有 currentNanos / projectedTotal 估算点）统一施加通道 B 公共摊销乘数与毛利倍数，
 * 从类型与运行时两层杜绝「计费后再事后补数」。
 */
export class GasMeter {
  readonly availableNanos: number;
  readonly minBalanceNanos: number;
  /** 这一单是否还允许动用站点免费垫付的 Gas（供错误提示区分「普通余额不足」与「垫付达速率上限」）。 */
  readonly selfFrontingAllowed: boolean;
  /** 本次请求在入口钉死的动态费率快照，全程只读不可变。 */
  readonly rates: DynamicGasRates;
  readonly entryBaseNanos: number;
  readonly forwardBaseNanos: number;
  readonly cpuBridgeNanos: number;
  readonly cpuStreamNanos: number;
  readonly floorNanos: number;
  private readonly marginBps: number;
  private readonly overdraft: boolean;
  /** 免费垫付闸门：零余额账户被全站垫付限速后为 false，自有上游也要先有余额。 */
  private readonly allowSelfFronting: boolean;
  /** 这一单的归属是否已经钉住：选上游之前不知道，钉住之后才谈得上垫付。 */
  private routePinned = false;
  /** 这一单是不是自转自（调用自己名下的上游）。 */
  private selfHosted = false;
  /** 纯净的直接资源成本累计（DirectGas，不含通道 B 公共摊销与毛利）。 */
  private rawNanos: number;
  private finalized = false;
  private frozenTotal = 0;

  constructor(options: GasMeterOptions) {
    this.availableNanos = options.availableNanos;
    this.marginBps = options.marginBps ?? GAS_MARGIN_BPS;
    this.overdraft = options.allowOverdraft ?? ALLOW_OVERDRAFT;
    this.allowSelfFronting = options.allowSelfFronting ?? true;
    this.selfFrontingAllowed = this.allowSelfFronting;
    this.rates = options.rates ?? DEFAULT_DYNAMIC_GAS_RATES;
    this.entryBaseNanos = gasEntryBaseFor(this.rates);
    this.forwardBaseNanos = this.rates.cpu_base;
    this.cpuBridgeNanos = this.rates.cpu_bridge;
    this.cpuStreamNanos = this.rates.cpu_stream;
    this.floorNanos = gasFloorFor(this.rates, this.marginBps);
    this.rawNanos = this.entryBaseNanos;
    this.minBalanceNanos = Math.max(options.minBalanceNanos ?? DEFAULT_MIN_BALANCE_NANOS, this.floorNanos);
  }

  /** 将纯净直接资源成本换算为最终结算总 Gas（施加通道 B 公共摊销乘数与毛利倍数）。 */
  private totalForDirect(directNanos: number): number {
    return applyGasMargin(applyReadSubsidy(directNanos, this.rates.read_subsidy_bps), this.marginBps);
  }

  /** 是否已冻结（已进入结算）。 */
  get isFinalized(): boolean {
    return this.finalized;
  }

  /**
   * 钉住这一单的归属：自有上游（自转自）的 Gas 由站点垫付、免余额条件；他人/公共池一律按真实余额。
   *
   * 由选址在「候选已定、写亲和之前」调用——只有到那一刻才知道这次走的是不是自己的上游，
   * 而闸门必须在花掉任何一次写库之前就按真实归属判定。重复钉住以最后一次为准：换候选
   * 换到了别人的上游，免余额的条件就必须退回去。
   */
  pinSelfHosted(owned: boolean): void {
    this.routePinned = true;
    this.selfHosted = owned;
  }

  /**
   * 这一单还能不能碰别人的上游：余额低于安全阈值时只能走自己名下的上游。
   *
   * 自转自的 Gas 由站点垫付、Token 自收自付；公共池 / 别人的上游那是别人的钱，一分都不替
   * 用户垫。所以选址要把候选收窄到自有上游，收窄后一个都没有就直接 402——那才是「余额不足」。
   */
  requiresOwnedRoute(): boolean {
    return !this.overdraft && this.allowSelfFronting && this.availableNanos < this.minBalanceNanos;
  }

  /**
   * 入口安全阈值检查：不达标即提前拒绝，避免发生任何 D1 写入与上游调用。
   *
   * 归属还没钉住时（选址之前）不能断言「这一单不垫付」：先放行让选址去问这一单走谁的上游；
   * 钉住之后（`pinSelfHosted`）的判定才是权威的，路由必须在选址后再判一次。
   */
  canStart(): boolean {
    // 允许欠费时闸门不设余额条件。
    if (this.overdraft) return true;
    // 仍允许免费垫付时，自有上游（或尚未选址、无法断言垫付与否）先放行：
    // 真正的判定等 `pinSelfHosted` 之后再做。
    if (this.allowSelfFronting && (this.selfHosted || !this.routePinned)) return true;
    // 正式计费：余额低于安全阈值即在此拒绝（垫付达到全站速率上限后，自有上游也一样）。
    return this.availableNanos >= this.minBalanceNanos;
  }

  /** 累加一项真实发生的直接资源成本（纳美元整数）。冻结后调用直接抛错。 */
  charge(amountNanos: number): void {
    if (this.finalized) {
      throw new Error('GasMeter 已冻结：不允许在计费发生后再追加计费');
    }
    if (!Number.isInteger(amountNanos) || amountNanos < 0) {
      throw new Error(`非法的 Gas 增量：${amountNanos}`);
    }
    this.rawNanos += amountNanos;
  }

  /**
   * 按**出站**体积累加 CPU（每 KB `cpu_per_kb` 纳）：Worker 真正花 CPU 的地方是把上游的
   * 流逐帧读进来、再吐给客户端，长度由输出 token 决定。入站体积不在这里——它不解释 CPU。
   * 只在结算前调用（输出长度要等上游说完才知道），冻结后调用会抛错。
   */
  chargeCpuForOutputTokens(tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.charge(Math.ceil((tokens * GAS_OUTPUT_BYTES_PER_TOKEN) / 1024) * this.rates.cpu_per_kb);
  }

  /** 按真实 D1 行读数累加（每行 1 纳）。`meta.rows_read` 拿到多少就收多少。 */
  chargeD1Reads(rows: number): void {
    if (!Number.isInteger(rows) || rows < 0) {
      throw new Error(`非法的 D1 行读数：${rows}`);
    }
    if (rows === 0) return;
    this.charge(rows * D1_ROW_READ_NANOS);
  }

  /**
   * 把一次 D1 返回的 `meta` 计入 Gas：读按 1 纳/行，写按 1,000 纳/行。
   * 直接吃 `D1Result['meta']`，调用点不需要自己拆字段。
   */
  report(meta: { rows_read?: number; rows_written?: number } | undefined): void {
    if (!meta) return;
    this.chargeD1Reads(meta.rows_read ?? 0);
    this.chargeD1Writes(meta.rows_written ?? 0);
  }

  /**
   * 按真实 D1 行写数累加（每行 1,000 纳）：`meta.rows_written` 拿到多少就收多少
   * （Cloudflare 的计量口径——表行与每条受影响的二级索引各算一行，`meta` 用的是同一个计数器）。
   */
  chargeD1Writes(rows: number): void {
    if (!Number.isInteger(rows) || rows < 0) {
      throw new Error(`非法的 D1 行写数：${rows}`);
    }
    if (rows === 0) return;
    this.charge(rows * GAS_SCHEDULE.d1_row_write);
  }

  /** 当前已累加的直接资源成本（不含通道 B 摊销与毛利）。 */
  directNanos(): number {
    return this.rawNanos;
  }

  /** 当前已累加总金额（含通道 B 公共摊销乘数与毛利倍数）。 */
  currentNanos(): number {
    return this.finalized ? this.frozenTotal : this.totalForDirect(this.rawNanos);
  }

  /** 预估「当前已累加 + 接下来必经/计划发生的直接成本」的总 Gas（含通道 B 公共摊销乘数与毛利倍数）。 */
  projectedTotal(additionalRawNanos = 0): number {
    if (this.finalized) return this.frozenTotal;
    return this.totalForDirect(this.rawNanos + additionalRawNanos);
  }

  /** 判断余额快照是否足以覆盖当前已累计 + 后续必经/待执行成本（用于中途中止省费）。 */
  canAfford(additionalRawNanos = 0): boolean {
    // 自有上游的 Gas 由站点垫付，所以自转自这条路上不设余额条件——但仅限垫付闸门还开着时。
    return (
      this.overdraft ||
      (this.selfHosted && this.allowSelfFronting) ||
      this.availableNanos >= this.projectedTotal(additionalRawNanos)
    );
  }

  /**
   * 结算前调用一次：冻结计量器并返回最终 Gas。重复调用直接抛错，确保一笔请求只结算一次。
   *
   * 这里**不再**自己加一个「结算固定 2 行」的常数：结算要写的那两行由调用方按实测
   * （扣款，`meta.rows_written`）与结构（请求行，1 行）分别 `chargeD1Writes` 进来，
   * 一行都不会漏，也不会为一笔没发生的转账白收 1,000 纳。
   */
  finalizeForSettlement(): number {
    if (this.finalized) {
      throw new Error('GasMeter 已冻结：不能重复结算');
    }
    this.frozenTotal = this.totalForDirect(this.rawNanos);
    this.finalized = true;
    return this.frozenTotal;
  }

  /** 读取冻结后的最终 Gas（未冻结前调用抛错，防止误用半成品数字写账）。 */
  finalTotal(): number {
    if (!this.finalized) {
      throw new Error('GasMeter 尚未冻结：请先调用 finalizeForSettlement()');
    }
    return this.frozenTotal;
  }
}
