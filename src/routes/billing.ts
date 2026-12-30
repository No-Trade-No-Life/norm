/**
 * 记账：一次调用的钱怎么记下来。文本与音频共用这一份。
 *
 * 两条路（聊天与音频）花的钱同源：Gas 付给 Norm（这次执行真的发生过），Token 费是上游
 * 提供方那边的 Token 价值——调用自有上游时也不记 0，而是同账户自转自（余额净额不变，
 * 但账本留下了这次调用真实花了多少钱）。差别只在「用量怎么折成钱」——文本按三项 token，音频
 * 按秒、字符或 token——所以折算留在各自的路由里，记账的三个动作（写出请求行、结算余额、
 * 说出这次扣了多少）留在这里，一处只有一份。
 */
import { utf8ByteLength, type RequestKind, type RequestTelemetry } from '../analytics';
import type { Principal } from '../auth';
import type { NormMeta } from '../dialects';
import { minBalanceNanos, type Env } from '../env';
import { D1_ROW_WRITES, D1_SETTLE_WRITES, GAS_SCHEDULE, GasMeter, gasFloorFor } from '../gas';
import { loadActiveGasRates } from '../gas-controller';
import type { HttpError } from '../http';
import { nowSeconds } from '../ids';
import {
  ZERO_AUDIO_USAGE,
  ZERO_IMAGE_USAGE,
  type AudioUsage,
  type ImageUsage,
  type PriceAnchor,
  type Usage,
} from '../pricing';
import { chargeSettlement, writeSettlement, type RequestRecord, type Settled } from '../store';

/** 一次调用在记账时需要知道的一切，与它最终成功还是失败无关。 */
export type Accounting = {
  env: Env;
  address: string;
  providerId: string | null;
  /** 收钱的那一方的地址：公共池时是站点的地址，不是调用方的；未选址的本地 400 为 null。 */
  providerUser: string | null;
  /** 花钱的那一方的地址：消费者密钥属于谁；签名直连时为空。 */
  consumerUser: string | null;
  /** true = 公共池兜底，false = 自己名下的上游。 */
  pool: boolean;
  consumerId: string;
  /** 打到的上游提供商地址：账本要能回答「这一笔打给哪台机器」。 */
  baseUrl: string;
  requestId: string;
  startedAt: number;
  /** 请求级动态 Gas 计量器：结算前冻结，之后只读不改。 */
  gas: GasMeter;
  host: string;
  model: string;
  /**
   * 这一次按哪一档计价：协议自带分时价时由请求开始的时刻定下（`rateAt`），
   * null = 用通用价目表（音频调用恒为 null：音频价目不分时）。
   */
  rate: PriceAnchor | null;
  /**
   * 公开上架的成交倍率（基点）；null = 不是公开上架的型号，按 `rate` / 通用价目表算。
   * 非 null 时正式 Token 费 = 倍率 × 官方价 / 10000（见 `listingAnchor`）。
   */
  listingRateBps: number | null;
  /** 首字延迟：流式里第一个文本增量到达的时刻；非流式没有这个事件，留空。 */
  firstTokenMs?: number | null;
  /** 仅用于 AE 分析抄送的路由与执行维度。 */
  telemetry?: RequestTelemetry;
  /**
   * 这把消费者密钥有没有预算帽（`principal.budgetNanos !== null`）。
   *
   * true 时结算会多写一行 `UPDATE consumers SET spent_nanos = spent_nanos + billed`，
   * 闸门 B 与结算预留都要把这 1,000 纳算进去；false（默认）时**完全不碰 consumers**，
   * 稳态 Gas 0 增长。
   */
  trackConsumerBudget: boolean;
};

/**
 * 一笔账要的用量：token 三项 + 音频三项 + 图像两项。三条路各用一部分，其余留零——
 * 「这次调用消耗了什么」是三个互不相干的量，硬折成一个只会让账本说不清。
 */
export type Receipt = {
  status: string;
  statusCode: number | null;
  /** 应付给上游提供方的 Token 费（自有上游按真价记，由调用方算好）。 */
  tokenNanos: number;
  usage: Usage;
  audio: AudioUsage;
  /** 图像用量（张数与像素）；非图像调用留空，与音频同一个写法。 */
  image?: ImageUsage;
};

/**
 * 账单结论：Gas（付给 Norm）与 Token（上游提供方那边的 Token 价值）分开记，外加三项 token 与差额。
 *
 * `fee_nanos` 是这次调用的真实价值，恒等于 `gas_billed_nanos + token_billed_nanos`
 * 以及 `gas_fee_nanos + token_nanos - unbilled_nanos`；分开回，谁都能自己核对。
 *
 * 自有上游时 `token_self_nanos` 是其中「自己转给自己」的那一部分：它计进价值、计进账本，
 * 但**不动余额**——余额只减 Gas。要算余额变化就用 `fee_nanos - token_self_nanos`。
 */
export function normMeta(accounting: Accounting, receipt: Receipt, billed: Settled): NormMeta {
  return {
    request_id: accounting.requestId,
    fee_nanos: billed.billedNanos,
    gas_fee_nanos: accounting.gas.finalTotal(),
    gas_billed_nanos: billed.gasBilledNanos,
    token_nanos: receipt.tokenNanos,
    token_billed_nanos: billed.tokenBilledNanos,
    token_self_nanos: accounting.providerUser !== null && accounting.providerUser === accounting.address ? billed.tokenBilledNanos : 0,
    input_tokens: receipt.usage.input,
    cached_tokens: receipt.usage.cached,
    output_tokens: receipt.usage.output,
    audio_ms: receipt.audio.milliseconds,
    audio_characters: receipt.audio.characters,
    image_count: (receipt.image ?? ZERO_IMAGE_USAGE).count,
    image_pixels: (receipt.image ?? ZERO_IMAGE_USAGE).pixels,
    unbilled_nanos: billed.unbilledNanos,
    balance_nanos: billed.balanceNanos,
    latency_ms: Date.now() - accounting.startedAt,
    provider_id: accounting.providerId,
    host: accounting.host,
    protocol: accounting.telemetry?.protocol ?? '',
    pool: accounting.pool,
  };
}

/**
 * 把一次成功的调用折成钱、记下来，返回给客户端看的账单结论。
 *
 * Gas 与 Token 分开处理：
 *   - 调用自有上游（providerUser === address）：Token 费按真价记成「自转自」——同一账户的
 *     token_spend 与 earn 同增，余额只减 Gas；这笔转账和扣款同一条 UPDATE，不额外写库；
 *   - 调用他人/公共池上游（providerUser !== address）：按价目表计算 Token 费并转给上游提供方，
 *     那一行转账写库的成本按实际发生与否**实测**计入 Gas（没扣到 Token 费就不发生，也就不收）。
 */
export async function settleBill(accounting: Accounting, receipt: Receipt): Promise<NormMeta> {
  // 出站 CPU 在这里补：上游说完了、输出长度才知道，而计量器要到 settleAndRecord 里才冻结。
  accounting.gas.chargeCpuForOutputTokens(receipt.usage.output);
  const settled = await settleAndRecord(accounting, requestRecord(accounting, receipt));
  return normMeta(accounting, receipt, settled);
}

/**
 * 失败也收 Gas，只免 token：能被记成失败的调用都已经真的打出去了（一次 Worker 调用、
 * 几次 D1 读写），那笔成本与上游回不回得出答案无关；没有答案，就没有可计价的量。
 * 记录仍然是完整的——打了哪台机器、用哪把钥匙、跑了多久，一个都不少。
 */
export async function recordFailure(accounting: Accounting, status: string, statusCode: number): Promise<Settled> {
  return settleAndRecord(
    accounting,
    requestRecord(accounting, {
      status,
      statusCode,
      tokenNanos: 0,
      usage: { input: 0, cached: 0, output: 0 },
      audio: ZERO_AUDIO_USAGE,
    }),
  );
}

/**
 * 结算：先扣钱、再写请求行，Gas 按这条路上**真实写下的行数**收。
 *
 * 结算只写两处：`UPDATE principals` 扣款、`INSERT requests` 记下这一次调用。请求行里写的
 * 那个 Gas 数字包含了写这一行本身的成本（先有价才能写、先写才有价），所以这两条语句只能
 * 按结构算行数：扣款按地址主键命中 1 行、请求行是 WITHOUT ROWID 聚簇表且 0 条二级索引 = 1 行；
 * 跨用户转账再 1 行，且只在真扣到 Token 费时才发生。
 *
 * 除此之外，这条路上每一行都按语句返回的 `meta.rows_written` 实测收：扣款命中几行收几行
 * （乐观锁冲突 0 行就不收），转账没发生就不收，转发面上的亲和 UPSERT / consumers touch /
 * 清单行删除同理。
 */
async function settleAndRecord(accounting: Accounting, row: RequestRecord): Promise<Settled> {
  const gas = accounting.gas;
  const external = Boolean(row.providerUser && row.providerUser !== row.address);
  // 扣款前要先把结算这两条语句的价钱算进去（它们就写在这个数字里），跨用户转账按「会发生」
  // 预留——余额不足以扣出 Token 费时 gasBilled 会被 available 截断，那笔转账也就不会发生。
  const reserve =
    (D1_SETTLE_WRITES.debit +
      D1_SETTLE_WRITES.request +
      (external && row.tokenNanos > 0 ? D1_ROW_WRITES.token_transfer : 0) +
      (accounting.trackConsumerBudget ? D1_ROW_WRITES.consumer_budget : 0)) *
      GAS_SCHEDULE.d1_row_write +
    GAS_SCHEDULE.ae_write;
  const charge = await chargeSettlement(
    accounting.env,
    { ...row, gasFeeNanos: gas.projectedTotal(reserve) },
    undefined,
    accounting.trackConsumerBudget,
  );
  // 实测：扣款这一段写了几行就收几行（重试里没命中的那几次写 0 行，不收）。
  gas.chargeD1Writes(charge.rowsWritten);
  // 请求行自己那一行：结构 1 行，写完由 writeSettlement 拿 meta 核对。
  gas.chargeD1Writes(D1_SETTLE_WRITES.request);
  // AE 分析抄送：1 点 250 纳，落库后由 writeSettlement 同步写入。
  gas.charge(GAS_SCHEDULE.ae_write);
  const gasFeeNanos = gas.finalizeForSettlement();
  return writeSettlement(accounting.env, { ...row, gasFeeNanos }, charge);
}

/**
 * 回执头：这次调用收了多少钱、记在哪个请求 ID 上。
 *
 * 文本与音频、成功与失败都挂同一套头，字节响应（合成）尤其靠它——音频里塞不进账目。
 * 名字与音频那侧原本就在用的四个保持一致，别让同一件事有两种头名。
 */
export type UpstreamIdentity = {
  providerId?: string | null;
  host?: string | null;
  protocol?: string | null;
};

/** 从记账上下文提取命中的上游身份（用于响应头观测与模型指纹归因）。 */
export function upstreamOf(
  accounting: Pick<Accounting, 'providerId' | 'host' | 'telemetry'>,
): UpstreamIdentity {
  return {
    providerId: accounting.providerId,
    host: accounting.host,
    protocol: accounting.telemetry?.protocol ?? null,
  };
}

/** 命中的上游身份头：不发往上游，只随响应交回下游，让每次调用都能精确归因到上游与主机。 */
export function upstreamHeaders(upstream?: UpstreamIdentity): Record<string, string> {
  if (!upstream) return {};
  const headers: Record<string, string> = {};
  if (upstream.providerId) headers['X-Norm-Provider-Id'] = upstream.providerId;
  if (upstream.host) headers['X-Norm-Host'] = upstream.host;
  if (upstream.protocol) headers['X-Norm-Protocol'] = upstream.protocol;
  return headers;
}

export function receiptHeaders(meta: NormMeta): Record<string, string> {
  return {
    'X-Norm-Request-Id': meta.request_id,
    'X-Norm-Fee-Nanos': String(meta.fee_nanos),
    'X-Norm-Gas-Billed-Nanos': String(meta.gas_billed_nanos),
    'X-Norm-Token-Billed-Nanos': String(meta.token_billed_nanos),
    'X-Norm-Token-Self-Nanos': String(meta.token_self_nanos),
    ...upstreamHeaders({
      providerId: meta.provider_id,
      host: meta.host,
      protocol: meta.protocol,
    }),
  };
}

/** 失败响应是上游的原话，账单与命中的上游身份只能挂在头上。 */
export function failureHeaders(
  requestId: string,
  settled: Settled,
  upstream?: UpstreamIdentity,
): Record<string, string> {
  return {
    'X-Norm-Request-Id': requestId,
    'X-Norm-Gas-Fee-Nanos': String(settled.gasBilledNanos),
    ...upstreamHeaders(upstream),
  };
}

/** 把这次调用写成 requests 那一行。 */
function requestRecord(accounting: Accounting, parts: Receipt): RequestRecord {
  return {
    requestId: accounting.requestId,
    address: accounting.address,
    providerId: accounting.providerId,
    providerUser: accounting.providerUser,
    consumerId: accounting.consumerId,
    consumerUser: accounting.consumerUser,
    baseUrl: accounting.baseUrl,
    model: accounting.model,
    status: parts.status,
    statusCode: parts.statusCode,
    latencyMs: Date.now() - accounting.startedAt,
    firstTokenMs: accounting.firstTokenMs ?? null,
    inputTokens: parts.usage.input,
    cachedTokens: parts.usage.cached,
    outputTokens: parts.usage.output,
    audioMs: parts.audio.milliseconds,
    audioCharacters: parts.audio.characters,
    imageCount: (parts.image ?? ZERO_IMAGE_USAGE).count,
    imagePixels: (parts.image ?? ZERO_IMAGE_USAGE).pixels,
    // 由 settleAndRecord 按这次结算真正写下的行数定价后填进来。
    gasFeeNanos: 0,
    tokenNanos: parts.tokenNanos,
    // 公开上架才记挂牌倍率；自有上游与没上架的池子行恒为 10000（1.00×）。
    priceRateBps: accounting.listingRateBps ?? 10_000,
    // 由 settle 覆盖成「真正扣掉的」：成功是 Gas + token，失败只有 Gas。
    feeNanos: 0,
    unbilledNanos: 0,
    at: nowSeconds(),
    telemetry: accounting.telemetry,
  };
}

/**
 * 转发面已鉴权后的客户端 400 错误统一结算 Gas。
 *
 * 请求一旦进入 Worker 并通过鉴权，就已经消耗了 Worker 调用与 D1 鉴权读成本；
 * 由犯错方承担这次执行与记账的 Gas，不让站点或公共摊销池为坏请求买单。
 *
 * 唯一保护：当账户余额为 0 且未进入自有上游垫付（`!selfHosted`）时，实扣必为 0，
 * 若仍写 D1/AE 只会放大站点成本（2,250 纳/次），此时直接返回 400 不写库。
 *
 * `baseUrl` / `host` / `protocol` / `via` 一律留空：请求从未发往上游，不能污染
 * 全站公开的上游主机成功率与协议流向统计，但会完整写入 D1 `requests` 与个人分析。
 */
export async function recordClientError({
  env,
  principal,
  requestId,
  startedAt,
  gas,
  kind,
  dialect,
  model = '',
  providerId = null,
  providerUser = null,
  stream = false,
  inboundBytes = 0,
  error,
}: {
  env: Env;
  principal: Principal;
  requestId: string;
  startedAt: number;
  gas?: GasMeter;
  kind: RequestKind;
  dialect: string;
  model?: string;
  providerId?: string | null;
  providerUser?: string | null;
  stream?: boolean;
  inboundBytes?: number;
  error: HttpError;
}): Promise<Response> {
  const errBody = JSON.stringify({ error: error.code, message: error.message });
  const selfHosted = providerUser !== null && providerUser === principal.address;
  if (principal.balanceNanos <= 0 && !selfHosted) {
    return new Response(errBody, {
      status: error.status,
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    });
  }
  const fallbackRates = gas ? undefined : await loadActiveGasRates(env);
  const meter =
    gas ??
    new GasMeter({
      availableNanos: principal.balanceNanos,
      minBalanceNanos: minBalanceNanos(env, gasFloorFor(fallbackRates)),
      allowSelfFronting: false,
      rates: fallbackRates,
    });
  const accounting: Accounting = {
    env,
    address: principal.address,
    providerId,
    providerUser,
    consumerUser: principal.consumerId ? principal.address : null,
    pool: false,
    consumerId: principal.consumerId,
    baseUrl: '',
    requestId,
    startedAt,
    gas: meter,
    host: '',
    model,
    rate: null,
    listingRateBps: null,
    trackConsumerBudget: principal.budgetNanos !== null,
    telemetry: {
      kind,
      dialect,
      protocol: '',
      via: '',
      stream,
      bridged: false,
      sticky: false,
      attempts: 0,
      trafficBytes: (Number.isFinite(inboundBytes) && inboundBytes > 0 ? Math.round(inboundBytes) : 0) + utf8ByteLength(errBody),
    },
  };
  const settled = await recordFailure(accounting, error.code, error.status);
  return new Response(errBody, {
    status: error.status,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      ...failureHeaders(requestId, settled),
    },
  });
}
