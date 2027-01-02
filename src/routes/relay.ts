import { Hono, type Context } from 'hono';
import type { Env } from '../env';
import { minBalanceNanos } from '../env';
import { allowGasFronting } from '../rate-limit';
import { ESTIMATED_NORM_META_BYTES, TrafficMeter, utf8ByteLength } from '../analytics';
import type { Principal } from '../auth';
import { hostOf } from '../base-urls';
import { assertConsumerModel, assertConsumerUsable, needsConsumerTouch, touchConsumer } from '../consumers';
import { dialectCodecFor } from '../codecs';
import {
  carriesFinalUsage,
  carriesOutput,
  closingCostFrame,
  parseInbound,
  readAnswer,
  renderInbound,
  stampStreamCost,
  streamEmitter,
  streamError,
  usageSniffer,
  type AnswerCore,
  type Dialect,
  type NormMeta,
} from '../dialects';
import { ALLOW_OVERDRAFT,
  D1_ROW_WRITES,
  GAS_CONSUMER_BUDGET_NANOS,
  GAS_CONSUMER_TOUCH_NANOS,
  GAS_SCHEDULE,
  GAS_SETTLE_NANOS,
  GAS_TOKEN_TRANSFER_NANOS,
  GasMeter,
  gasFloorFor,
} from '../gas';
import { loadActiveGasRates } from '../gas-controller';
import { HttpError, fail } from '../http';
import { nowSeconds, uuidv7 } from '../ids';
import { logError } from '../log';
import { isModelNotServed } from '../models';
import { isDecisionModel } from '../decisions';
import { isEmbeddingModel } from '../embeddings';
import { isSearchModel } from '../search';
import { isVideoModel } from '../videos';
import { quote, ZERO_AUDIO_USAGE, listingAnchor } from '../pricing';
import {
  isPermanentCredentialError,
  isRefreshableProtocol,
  providerCredential,
  refreshProviderCredentialOn401,
} from '../credentials';
import {
  classifyStreamError,
  classifyUpstreamFailure,
  tripCredentialDecision,
  tripPermanentAuthDecision,
  tripTransportDecision,
} from '../circuit';
import { forgetAffinity, recordProviderProxyStatus, resolveProvider, tripProviderCooldown, type ProviderChoice } from '../store';
import { sendCopilotResponses } from '../copilot-responses';
import { sendUpstream } from '../tunnel';
import {
  extractJsonBlobs,
  singleChunkBody,
  spliceJsonBlobs,
  type ChunkedBody,
  type JsonBlobContext,
} from '../json-blob-splice';
import {
  failureHeaders,
  normMeta,
  receiptHeaders,
  recordClientError,
  recordFailure,
  settleBill,
  upstreamHeaders,
  upstreamOf,
  type Accounting,
} from './billing';
import { affinityHash, affinityKeyOf, pinnedProviderIdOf } from '../routing';
import { safetyIdentifierFor, sessionIdFor } from '../sessions';
import { protocolFor, protocolUrlFor, rateAt } from '../protocols';

type RelayContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

/**
 * 转发面：四条入口方言 + 可复用的上游协议契约。
 *
 * 直通判定只比较线缆方言（`entry.dialect === profile.dialect`）：
 *   - 同方言直通：请求体按原始字节发出去，响应体原样回来（只多一个 `norm` 字段）；
 *   - 跨方言桥接：入口 → 规范中间态（`ChatBody`）→ 上游方言编解码（`src/codecs.ts`）→ 回来时渲染成入口方言。
 *
 * 翻译层只按 4 种方言分发（复杂度 4 + 4），上游厂商协议（`deepseek` / `opencode-go` 等）只声明复用的方言与传输/计价契约。
 *
 * 两件事只在本请求的作用域里成立，不落库：上游提供商明文密钥（BYOK）、请求与响应内容（ZDR）。
 */
export const relayRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

/* ── 四条入口 ──────────────────────────────────────────────────────
 * Gemini 的模型在路径上、流式也在路径上（`:streamGenerateContent`），所以它多一个
 * 从路径取参数的入口；另外三条都从 body 里读。
 */
relayRoutes.post('/chat/completions', (c: RelayContext) => proxy(c, { dialect: 'openai-chat' }));
relayRoutes.post('/responses', (c: RelayContext) => proxy(c, { dialect: 'openai-responses' }));
relayRoutes.post('/messages', (c: RelayContext) => proxy(c, { dialect: 'anthropic-messages' }));
relayRoutes.post('/models/:target', (c: RelayContext) => {
  // `gemini-2.0-flash:streamGenerateContent` —— 模型名与动作被一个冒号拼在同一段里。
  const [model = '', action = ''] = (c.req.param('target') ?? '').split(':');
  if (action !== 'generateContent' && action !== 'streamGenerateContent') {
    fail(404, 'not_found', `不认识这个 Gemini 方法：${action || '(缺少 :action)'}`);
  }
  return proxy(c, { dialect: 'google-gemini', model, stream: action === 'streamGenerateContent' });
});

type Entry = { dialect: Dialect; model?: string; stream?: boolean };
type ProxyOverrides = {
  /** 服务端内部调用（如指纹探针）直接传入序列化 JSON，不重复消费 c.req.arrayBuffer()。 */
  bodyText?: string;
  /** 显式锁定上游 ID（覆盖请求头 X-Norm-Provider-Id）。 */
  pinnedProviderId?: string;
  /** 仅允许服务端内部零隐私合成指纹探针跳过陌生主机的 trusted_hosts 拦截。 */
  skipTrustedHostCheck?: boolean;
};

/**
 * 供服务端内部合成指纹探针复用完整聊天转发与实时结算管线（Gas + Token 费全部记在发起者账上）。
 */
export function relayChatForFingerprint(
  c: RelayContext,
  options: { bodyText: string; providerId: string; skipTrustedHostCheck?: boolean },
): Promise<Response> {
  return proxy(c, { dialect: "openai-chat" }, {
    bodyText: options.bodyText,
    pinnedProviderId: options.providerId,
    skipTrustedHostCheck: options.skipTrustedHostCheck === true,
  });
}

const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/**
 * 这条 SSE 帧是不是「只有用量、没有内容」的那一条。
 *
 * OpenAI 兼容的流在 `stream_options.include_usage` 时会在结尾补一条
 * `{"choices":[],"usage":{…}}`——没有文本增量，客户端拿它只为对账。
 * 我们自己要来的那一条不该突然出现在没要求的客户端面前。
 */
function usageOnlyFrame(payload: string): boolean {
  if (!payload.includes('usage')) return false;
  try {
    const json = JSON.parse(payload) as Record<string, unknown>;
    const choices = json.choices;
    return json.usage !== undefined && json.usage !== null && (!Array.isArray(choices) || choices.length === 0);
  } catch {
    return false;
  }
}

/**
 * 超过此阈值的入站请求体在 `JSON.parse` 完成后立刻丢弃原始 `rawBody` 字符串引用，
 * 避免在 Cloudflare Workers 128 MiB isolate 堆内同时保留大号原始字符串与已解析对象两份拷贝
 * （20+ MiB 多图会话反复 parse/stringify 会跨过 128 MiB 软限，约 30s 后被平台强杀断流）。
 */
const LARGE_BODY_DROP_RAW_BYTES = 512 * 1024;
const bodyDecoder = new TextDecoder();

/** 一次请求最多试三条上游：既能覆盖多条上游连环熔断后切到 backup，又不会变成全表扫荡。 */
const MAX_ATTEMPTS = 3;

/** 上游的原话：状态码 + 响应体。改写它只会让「为什么失败」更难查。 */
type UpstreamFailure = { status: number; contentType: string; text: string };

/** 判断并原地折叠 `openai-oauth` 请求对象中的 `instructions`（见 `foldInstructions` 注释）。 */
function foldInstructionsInPlace(protocol: string, payload: Record<string, unknown>): boolean {
  if (protocol !== 'openai-oauth') return false;
  const instructions = payload.instructions;
  if (typeof instructions !== 'string' || instructions.trim() === '') return false;
  const input = payload.input;
  // 只折数组形状的 input：字符串 input 是另一种说法，不在这里改它。
  if (!Array.isArray(input)) return false;
  delete payload.instructions;
  payload.input = [{ role: 'developer', content: [{ type: 'input_text', text: instructions }] }, ...input];
  return true;
}

/**
 * ChatGPT 的 codex 端点把 `instructions` **原样回显**进响应：写 48KB 进去，响应里就多出
 * 约 190KB（实测 48KB → 197KB；同样的文字改成 developer 消息 → 7KB）。而 Norm 的隧道读
 * 大响应时会断（现场：响应过 ~190KB 就「连接在响应读完之前就断了」）。
 *
 * 同一条指令换个位置——折成 `input` 里第一条 developer 消息——模型看到的是一样的，响应里
 * 却不再回显。只对 `openai-oauth` 生效：别的上游回不回显都不影响链路，不改它们的语义。
 */
export function foldInstructions(protocol: string, body: string): string {
  if (protocol !== 'openai-oauth') return body;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return body;
  }
  if (!foldInstructionsInPlace(protocol, parsed)) return body;
  return JSON.stringify(parsed);
}



async function proxy(c: RelayContext, entry: Entry, overrides?: ProxyOverrides): Promise<Response> {
  const principal = c.get('principal');
  const address = principal.address;

  // 策略守卫（暂停 / 过期 / 预算耗尽）：入口第一件事，0 次 D1 读、0 次写库、0 次上游。
  // 放在读请求体之前，被挡下的请求连一次解析都不做。
  assertConsumerUsable(c.env, principal);

  // UUID v7：字典序即时间序，账本按时间翻页就是按主键翻页。
  const requestId = uuidv7();
  const startedAt = Date.now();
  let model = entry.model ?? '';
  let stream = entry.stream === true;
  let gas: GasMeter | undefined;
  let providerId: string | null = null;
  let providerUser: string | null = null;
  const traffic = new TrafficMeter();

  try {
  // 按原始字节读取入站请求体：
  //   - 命中大字面量剥离（如多图 base64 或大段工具输出）：仅对几十 KB 骨架做 JSON.parse/stringify，
  //     原始 Uint8Array 保留唯一一份，出站通过 ChunkedBody / FixedLengthStream 零拷贝回填；
  //   - 普通小请求或无大字面量请求：解码后单次 JSON.parse，超 512 KiB 立刻释放 rawBody。
  let rawBytes: Uint8Array | null =
    overrides?.bodyText !== undefined
      ? new TextEncoder().encode(overrides.bodyText)
      : new Uint8Array(await c.req.arrayBuffer());
  // 口径一第一段（client_in）：客户端发进 Norm 的原始请求体字节数。
  traffic.add(rawBytes.byteLength);
  // 入站体积：CPU 里与体量成正比的那一半（JSON 解析、跨方言重建、序列化）按它计。
  const inboundBytes =
    overrides?.bodyText !== undefined
      ? rawBytes.byteLength
      : Number(c.req.header('content-length') ?? 0) || rawBytes.byteLength;
  let blobCtx: JsonBlobContext | null = extractJsonBlobs(rawBytes);
  let rawBody: string | null = null;
  let parseSource: string | null;
  if (blobCtx !== null) {
    parseSource = blobCtx.skeleton;
    blobCtx.skeleton = '';
  } else {
    rawBody = bodyDecoder.decode(rawBytes);
    rawBytes = null;
    parseSource = rawBody;
  }
  let raw: Record<string, unknown> | null;
  try {
    const parsed = JSON.parse(parseSource);
    raw = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    fail(400, 'body_invalid', '请求体必须是 JSON');
  } finally {
    parseSource = null;
  }
  if (raw === null) {
    fail(400, 'body_invalid', '请求体必须是 JSON 对象');
  }
  if (rawBody !== null && rawBody.length > LARGE_BODY_DROP_RAW_BYTES) rawBody = null;

  model = entry.model ?? (typeof raw.model === 'string' ? raw.model : '');
  // 搜索是一种型号，但不在这条路上：它有自己的一次调用（`POST /v1/web-search`）。
  // 按聊天调它只会把 `deepseek-search` 当一个聊天型号发给上游，换来一句不相关的 400。
  if (isSearchModel(model)) {
    fail(400, 'model_is_search', `${model} 是搜索型号：走 POST /v1/web-search，别按聊天调它`);
  }
  if (isDecisionModel(model)) {
    fail(400, 'model_is_decision', `${model} 是决策模型：走 POST /v1/decisions，别按聊天调它`);
  }
  if (isEmbeddingModel(model)) {
    fail(400, 'model_is_embedding', `${model} 是向量嵌入模型：走 POST /v1/embeddings，别按聊天调它`);
  }
  if (isVideoModel(model)) {
    fail(400, 'model_is_video', `${model} 是视频生成模型：走 POST /v1/videos，别按聊天调它`);
  }
  stream = entry.stream ?? raw.stream === true;
  // 客户端有没有要求用量：OpenAI 兼容的流默认**不**回 usage，要它得显式 include_usage。
  const wantsUsage = obj(raw.stream_options).include_usage === true;

  // 亲和键只取一次：选址用它，要会话 id 的协议（OpenCode Go）也用它。
  const affinity = overrides?.pinnedProviderId ? null : affinityKeyOf(c.req.raw.headers);
  const pinnedProviderId = overrides?.pinnedProviderId ?? pinnedProviderIdOf(c.req.raw.headers);
  const maxAttempts = pinnedProviderId !== null ? 1 : MAX_ATTEMPTS;

  // 动态 Gas 计量器：从 300 纳（Worker 调用）起累加所有实际经过的付费点，
  // 余额快照来自鉴权阶段 consumers JOIN principals（零额外 D1 读）。
  // 免费垫付闸门：只有真的需要动用垫付（余额低于安全阈值）才消耗 GAS_FRONT_LIMITER，
  // 有余额的账户一次都不经过这个桶。策略守卫生效、请求体解析完成之后才判，坏请求不白耗桶。
  const preMinBalance = minBalanceNanos(c.env);
  const allowSelfFronting = await allowGasFronting(c.env, principal.balanceNanos, preMinBalance);
  if (!ALLOW_OVERDRAFT && !allowSelfFronting && principal.balanceNanos < preMinBalance) {
    fail(
      402,
      'insufficient_balance',
      `余额不足且当前全站免费 Gas 垫付已达速率上限：至少需要 ${preMinBalance} 纳美元余额（当前 ${principal.balanceNanos}），充值后可无限制调用`,
    );
  }
  const gasRates = await loadActiveGasRates(c.env);
  const minBalance = minBalanceNanos(c.env, gasFloorFor(gasRates));
  gas = new GasMeter({
    availableNanos: principal.balanceNanos,
    minBalanceNanos: minBalance,
    allowSelfFronting,
    rates: gasRates,
  });
  // 入口不计 CPU：按次的定额等真正发往上游时随 attemptCpu 计（GAS_FORWARD_BASE_NANOS），
  // 按体积的那一半等结算前知道输出长度了再按**出站** token 计——入站体积不解释 Worker 的 CPU。
  // 闸门 A（入口安全阈值）：低于安全阈值直接 402 拒绝，0 次 D1 写、0 次上游请求。
  if (!gas.canStart()) {
    fail(
      402,
      'insufficient_balance',
      gas.selfFrontingAllowed
        ? `余额不足：至少需要 ${gas.minBalanceNanos} 纳美元安全余额，当前 ${principal.balanceNanos}`
        : `余额不足且当前全站免费 Gas 垫付已达速率上限：至少需要 ${gas.minBalanceNanos} 纳美元余额（当前 ${principal.balanceNanos}），充值后可无限制调用`,
    );
  }

  // 型号白名单：解析出 model 之后、选址之前点查一次（models_mode = 'all' 时 0 查询）。
  await assertConsumerModel(c.env, principal, model, gas);

  // 只有设了预算帽的钥匙才在结算时多写一行 consumers.spent_nanos：没设预算时这笔 Gas 恒为 0。
  const trackConsumerBudget = principal.budgetNanos !== null;
  const pendingBudget = trackConsumerBudget ? GAS_CONSUMER_BUDGET_NANOS : 0;

  /** 是否已满足本日 consumers.last_used_at 记录：按 UTC 自然日节流，每天最多写 1 行，同日后续 0 写、+0 Gas。 */
  let consumerTouched = !needsConsumerTouch(principal.consumerLastUsedAt, Math.floor(startedAt / 1000));
  /** 这次请求试过的上游：重挑时传给选址，保证换的是另一条。 */
  const tried: string[] = [];
  /** 上一条候选的真实报错：换候选换到没得换时，交回去的应该是它，不是一句「没有候选」。 */
  type Refused =
    | { kind: 'upstream'; failure: UpstreamFailure; accounting: Accounting }
    | { kind: 'network'; errorCode: 'provider_proxy_unreachable' | 'provider_unreachable'; responseMessage: string; proxyStage?: string; accounting: Accounting }
    | { kind: 'credential'; message: string };
  let refused: Refused | null = null;
  const returnRefused = async (item: Refused): Promise<Response> => {
    if (item.kind === 'upstream') return upstreamFailure(c, item.accounting, item.failure, traffic);
    if (item.kind === 'network') {
      const errBody = JSON.stringify({
        error: item.errorCode,
        ...(item.proxyStage ? { proxy_stage: item.proxyStage } : {}),
        message: item.responseMessage,
      });
      traffic.addText(errBody);
      if (item.accounting.telemetry) item.accounting.telemetry.trafficBytes = traffic.total();
      const settled = await recordFailure(item.accounting, 'network_error', 502);
      return new Response(errBody, {
        status: 502,
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          ...failureHeaders(requestId, settled, upstreamOf(item.accounting)),
        },
      });
    }
    return c.json({ error: 'provider_credential_unavailable', message: item.message }, 502);
  };

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const pendingTouch = consumerTouched ? 0 : GAS_CONSUMER_TOUCH_NANOS;
    // 走哪条上游是 Norm 自己的决定，调用方一个头都不用带：模型跑得了是前提，自己的上游
    // 优先、公共池兜底，同一个 thread-id / session-id 粘在同一条上（见 store.resolveProvider）。
    let choice: ProviderChoice;
    try {
      choice = await resolveProvider(c.env, address, affinity, {
        model,
        preferredDialect: entry.dialect,
        origin: new URL(c.req.url).origin,
        exclude: tried,
        gas,
        pendingRequiredNanos: pendingTouch + GAS_SETTLE_NANOS + pendingBudget,
        abortOnInsufficientBalance: attempt === 0,
        // 余额低于安全阈值：只许走自己名下的上游（Gas 由站点垫付）。重试换候选时也守住
        // 这一条，免得换到别人的上游之后被闸门拦住，把真正的上游报错换掉。
        ownedOnly: gas.requiresOwnedRoute(),
        // 这把钥匙的上游范围与倍率上限：自有/市场两个开关 + 公开市场倍率硬顶。
        allowOwnProviders: principal.allowOwnProviders,
        allowMarket: principal.allowMarket,
        consumerMaxRateBps: principal.maxRateBps,
        providerId: pinnedProviderId,
        skipTrustedHostCheck: overrides?.skipTrustedHostCheck === true,
      });
    } catch (error) {
      // 换候选时发现没有下一条了：这不是新错误，把上一条上游的原话交回去。
      // 只吞可预期的 HttpError（如 provider_exhausted / model_not_served），内部异常必须继续抛出并记日志。
      if (attempt > 0 && refused && error instanceof HttpError) {
        return returnRefused(refused);
      }
      throw error;
    }
    const provider = choice.provider;
    providerId = provider.id;
    providerUser = provider.address;
    tried.push(provider.id);

    // 公开挂牌必须是精确命中的官方价；缺锚点就拒绝，绝不回退到别的型号或通用价。
    if (choice.listingRateBps !== null && listingAnchor(model, choice.listingRateBps) === null) {
      if (attempt > 0 && refused) return returnRefused(refused);
      fail(409, 'model_not_priced', `型号 ${model} 没有精确匹配的官方价，不能按公开挂牌倍率结算`);
    }

    // 闸门 A′（选址之后复核）：归属已钉住，按真实归属再判一次入口阈值——自有上游（自转自）
    // 可动用 Gas 垫付额度，他人/公共池一律按真实余额。换候选换到了别人的上游，这一道会把
    // 已经靠垫付进来的请求按住。
    if (!gas.canStart()) {
      if (attempt > 0 && refused) return returnRefused(refused);
      fail(
        402,
        'insufficient_balance',
        `余额不足：至少需要 ${gas.minBalanceNanos} 纳美元安全余额，当前 ${principal.balanceNanos}`,
      );
    }

    const profile = protocolFor(provider.protocol);
    const upstreamDialect = profile.dialectFor(model);
    const codec = dialectCodecFor(upstreamDialect);
    // 「同格式直通」比的是**线缆上的方言**，不是协议值的字面：`deepseek` 说 Responses，
    // `derouter` 按模型在 Anthropic Messages 与 OpenAI Responses 间分流——命中同方言时一个字节都不动。
    const sameShape = entry.dialect === upstreamDialect;

    // 这一轮转发实际会产生的 CPU 成本：基础 CPU 每轮都算（入口不再预收），二次重试再多一次，
    // 跨方言多桥接 CPU，流式多拆帧 CPU。
    const attemptCpu =
      gas.forwardBaseNanos +
      (attempt > 0 ? gas.forwardBaseNanos : 0) +
      (sameShape ? 0 : gas.cpuBridgeNanos) +
      (stream ? gas.cpuStreamNanos : 0);

    // 闸门 B（发往上游前预算检查）：如果写亲和或高成本路径后余额已不够覆盖本次执行与结算，
    // 在首次尝试阶段直接 402 中止——省掉 consumer_touch、上游 fetch 与 settle 写库。
    // 调用他人上游（公共池或 P2P 公开上架）时预留 1 行跨用户转账写库 Gas（失败时不会实际发生）。
    // `via === 'owned'` 是自转自（Token 价值在自己名下打转），其余两种都会真的转账。
    const pendingTransfer = choice.via !== 'owned' ? GAS_TOKEN_TRANSFER_NANOS : 0;
    const gateBNeeded = attemptCpu + pendingTouch + pendingTransfer + GAS_SETTLE_NANOS + pendingBudget;
    if (attempt === 0 && !gas.canAfford(gateBNeeded)) {
      fail(
        402,
        'insufficient_balance',
        `余额不足：本次请求预计需要 ${gas.projectedTotal(gateBNeeded)} 纳美元 Gas，当前 ${principal.balanceNanos}`,
      );
    }

    if (attemptCpu > 0) gas.charge(attemptCpu);
    if (!consumerTouched) {
      await touchConsumer(c.env, principal.consumerId);
      gas.chargeD1Writes(D1_ROW_WRITES.consumer_touch);
      consumerTouched = true;
    }

    // 明文密钥在库里是密文，用 Worker secret 里那把高熵对称密钥现解现用，只在本次请求的
    // 作用域里存在：不写日志、不进响应、不返回给客户端。
    //
    // 解封用的是**持有者**的地址，不是调用方的：公共池里那条属于站点，调用方只是借用。
    // OAuth 协议的凭据会过期，换新也在这一步里（见 `credentials.ts`）。
    let providerKey: string;
    try {
      providerKey = await providerCredential({ env: c.env, address: provider.address, provider });
    } catch (error) {
      // 这把钥匙用不了（换新被上游拒了、密文解不开）：熔断这条上游并尝试切向 backup；
      // 若没有健康 backup，保持不记账并把真实诊断原因交回给调用方。
      logError('provider_credential_error', error, {
        request_id: requestId,
        provider_id: provider.id,
        protocol: provider.protocol,
      });
      const message = (error as Error).message;
      const decision = tripCredentialDecision(message, undefined, {
        permanent: isPermanentCredentialError(error),
      });
      const tripped = await tripProviderCooldown(c.env, provider.id, decision.cooldownUntil, decision.reason);
      if (tripped > 0) gas.chargeD1Writes(tripped);
      refused = { kind: 'credential', message };
      if (attempt + 1 < maxAttempts) {
        const retryEstimate =
          (affinity ? D1_ROW_WRITES.affinity_delete : 0) * GAS_SCHEDULE.d1_row_write +
          gas.forwardBaseNanos +
          GAS_SETTLE_NANOS +
          pendingBudget;
        if (gas.canAfford(retryEstimate)) {
          if (affinity) {
            const forgotten = await forgetAffinity(c.env, address, affinityHash(address, affinity.value));
            if (forgotten > 0) gas.chargeD1Writes(forgotten * D1_ROW_WRITES.affinity_delete);
          }
          continue;
        }
      }
      return returnRefused(refused);
    }

    // 只认流式的上游（ChatGPT 的 responses 端点）在这里把注定失败的请求挡住：
    // 放过去，代价是一次上游 400 加一笔 Gas，换来的还是一句「stream must be true」。
    if (profile.stream_only === true && !stream) {
      if (attempt > 0 && refused) return returnRefused(refused);
      fail(400, 'stream_required', `${provider.protocol} 协议的上游只接受流式请求：请带 "stream": true`);
    }

    /**
     * 会话头：有的上游（OpenCode Go）缺了它连路由都不做，直接 400 `MissingSessionID`。
     * 值由 `sessions.ts` 从这次请求派生，调用方自报的原值永远不上行——它只影响
     * 提示词缓存命中，不该成为一条能把两段对话对齐起来的明文线索。
     */
    /**
     * 会话 id：一条请求只派生一次，两处共用——上游要求的会话头（OpenCode Go 缺它直接 400）
     * 与池化上游的缓存亲和键（GitHub Copilot）。
     */
    const upstreamSessionId =
      profile.session_header === undefined &&
      profile.prompt_cache_key !== true &&
      profile.prompt_cache_header === undefined
        ? null
        : sessionIdFor({ address, headers: c.req.raw.headers, affinity, body: raw, model }, profile.session_id_format);
    const sessionHeaders =
      upstreamSessionId === null
        ? {}
        : {
            ...(profile.session_header === undefined ? {} : { [profile.session_header]: upstreamSessionId }),
            ...(profile.prompt_cache_header === undefined
              ? {}
              : { [profile.prompt_cache_header]: upstreamSessionId }),
          };

    /**
     * 发往上游的请求体。
     *
     * 同格式直通按原始字节发出去——唯一的例外是流式请求打向 openai-chat 上游时：那种上游
     * 默认不回 token 用量，而账本就靠它算钱。跨方言则整份重说一遍。
     */
    const askForUsage = stream && upstreamDialect === 'openai-chat';
    /**
     * 系统槽的位置策略：默认只把开头连续那一段 system/developer 送进单槽上游的系统槽，
     * 后段留在原处降级成 `<system-note>` 的 user 轮（见 `codecs.ts` 的 `systemSplit`）。
     * 调用方确实需要「这一段压过之后所有内容」时，带 `x-norm-system-slot: hoist-all`
     * 自报，代价是后段一变整条前缀就重排。
     */
    const encodeOptions = {
      systemSlot: c.req.header('x-norm-system-slot') === 'hoist-all' ? ('hoist-all' as const) : ('leading-only' as const),
    };
    // 所有协议级字段改写均在浅拷贝对象上一次性完成，整条转发链至多 1 次 JSON.parse（入口）
    // 与 1 次 JSON.stringify（出口），杜绝大请求体经多段字符串管线反复解析放大堆内存：
    //   1. 流式 openai-chat 补 `stream_options.include_usage: true`；
    //   2. 池化上游补 `prompt_cache_key`；
    //   3. 要求终端用户安全标识的上游（`opencode-go`）补 `safety_identifier`；
    //   4. 剥掉不认的 `service_tier`（`naive`）；
    //   5. 钉死 `store: false`（`openai-oauth`）；
    //   6. `openai-oauth` 将 `instructions` 折入 `input` 首条 developer 消息。
    const wantsPromptCacheKey = profile.prompt_cache_key === true && upstreamSessionId !== null;
    const wantsSafetyIdentifier = profile.safety_identifier === true;
    const wantsDropServiceTier = profile.drop_service_tier === true && 'service_tier' in raw;
    const wantsStoreFalse = profile.store_false === true;
    const wantsFoldInstructions =
      provider.protocol === 'openai-oauth' &&
      typeof raw.instructions === 'string' &&
      raw.instructions.trim() !== '' &&
      Array.isArray(raw.input);
    const needsMutation =
      askForUsage ||
      wantsPromptCacheKey ||
      wantsSafetyIdentifier ||
      wantsDropServiceTier ||
      wantsStoreFalse ||
      wantsFoldInstructions;

    let upstreamPayload: Record<string, unknown> | null = null;
    let upstreamBody: string | ChunkedBody | null = null;
    if (sameShape && !needsMutation && !profile.copilot) {
      if (blobCtx !== null) {
        upstreamBody = singleChunkBody(blobCtx.rawBytes);
      } else if (rawBody !== null) {
        upstreamBody = rawBody;
      }
    }
    if (upstreamBody === null) {
      const payload: Record<string, unknown> = sameShape
        ? { ...raw }
        : (codec.encodeRequest(parseInbound(entry.dialect, raw, model, stream), model, encodeOptions) as Record<
            string,
            unknown
          >);
      if (askForUsage) {
        payload.stream_options = { ...obj(payload.stream_options), include_usage: true };
      }
      if (wantsPromptCacheKey) payload.prompt_cache_key = upstreamSessionId;
      if (wantsSafetyIdentifier) payload.safety_identifier = safetyIdentifierFor({ address, body: raw });
      if (profile.drop_service_tier === true) delete payload.service_tier;
      if (wantsStoreFalse) payload.store = false;
      foldInstructionsInPlace(provider.protocol, payload);

      if (profile.copilot === true) {
        upstreamPayload = payload;
      } else {
        const serialized = JSON.stringify(payload);
        upstreamBody = blobCtx !== null ? spliceJsonBlobs(serialized, blobCtx) : serialized;
      }
    }

    // 分时价（DeepSeek 高峰 / 低谷）的档位在请求开始的这一刻定下，之后算账都用它：
    // 跨过档位边界的请求按起点算，不按收尾算（与 DeepSeek LB 同一口径）。
    const rate = rateAt(provider.protocol, model, Math.floor(startedAt / 1000));
    // 唯一关于上游提供商的事实：它落在哪台主机上。是否"可信"由清单决定，记账不需要知道。
    const host = hostOf(provider.base_url);
    const accounting: Accounting = {
      env: c.env,
      address,
      providerId: provider.id,
      providerUser: provider.address,
      consumerUser: principal.consumerId ? address : null,
      /** 这一单是不是落到了公开市场（他人上游）上：账单里要说，否则「为什么打到别人的主机」无从解释。 */
      pool: choice.via !== 'owned',
      // 谁花的：消费者密钥的 id；签名直连时为空（那是人，不是一把程序凭据）。
      consumerId: principal.consumerId,
      baseUrl: provider.base_url,
      requestId,
      startedAt,
      gas,
      host,
      model,
      rate,
      listingRateBps: choice.listingRateBps,
      trackConsumerBudget,
      telemetry: {
        kind: 'chat',
        dialect: entry.dialect,
        protocol: provider.protocol,
        via: choice.via,
        stream,
        bridged: !sameShape,
        sticky: choice.sticky,
        attempts: attempt + 1,
      },
    };

    const url = protocolUrlFor(provider.protocol, provider.base_url, model, stream);
    let copilotPayload: Record<string, unknown> | null = upstreamPayload ?? raw;
    let serializedBody = upstreamBody;
    upstreamPayload = null;
    upstreamBody = null;
    const sendWithKey = (key: string): Promise<Response> => {
      // 配了代理就进隧道（见 `src/proxy.ts`）：这条路绕开的不是可达性，而是目标站对
      // 「这请求是 Cloudflare 发的」的判定。
      const headers = { 'Content-Type': 'application/json', ...profile.headers(key, model), ...sessionHeaders };
      const dispatch = (body: string | ChunkedBody) => {
        const resolvedBody = typeof body === 'string' && blobCtx !== null ? spliceJsonBlobs(body, blobCtx) : body;
        // 口径一第二段（upstream_out）：每次发往上游的实际请求体字节（重试会如实累计）。
        traffic.addBody(resolvedBody);
        return sendUpstream({
          env: c.env,
          address: provider.address,
          provider,
          url,
          init: {
            method: 'POST',
            headers,
            body: resolvedBody,
          },
        });
      };
      // GitHub Copilot 内部把 `/chat/completions` 方言（含 reasoning_text / reasoning_opaque）
      // 等价适配成 OpenAI Responses，再进入下方统一的同形直通 / 跨方言翻译层。
      return profile.copilot === true
        ? sendCopilotResponses({
            send: dispatch,
            body: copilotPayload ?? {},
            model,
            stream,
            requestId,
            systemSlot: encodeOptions.systemSlot,
          })
        : dispatch(serializedBody ?? '');
    };

    let reply: Response;
    let confirmedPermanentAuth = false;
    let permanentAuthReason: string | null = null;
    let preReadFailure: UpstreamFailure | null = null;
    try {
      reply = await sendWithKey(providerKey);
      // OAuth / Copilot 收到上游 401 时，不直接把「仅 access_token 提前失效」和「refresh_token 已吊销」
      // 混为一谈：先回读 D1 去重并强制刷新一次再重试上游 1 次。
      //   - 换新后重试 2xx → 自动自愈，不熔断；
      //   - 授权端点明确拒刷（400/401/403）或刚换新令牌立刻重试仍 401 → 确证死号，持续熔断；
      //   - 授权端点 5xx / 网络抖动 → 仍按短冷却处理，不误杀健康上游。
      if (reply.status === 401 && isRefreshableProtocol(provider.protocol)) {
        const first401Text = await reply.text();
        traffic.addText(first401Text);
        const first401ContentType = reply.headers.get('Content-Type') ?? 'application/json';
        try {
          const refreshed = await refreshProviderCredentialOn401({
            env: c.env,
            address: provider.address,
            provider,
          });
          if (refreshed.wroteDb) gas.chargeD1Writes(1);
          providerKey = refreshed.key;
          reply = await sendWithKey(providerKey);
          if (reply.status === 401) {
            confirmedPermanentAuth = true;
          }
        } catch (refreshError) {
          logError('provider_credential_401_refresh_error', refreshError, {
            request_id: requestId,
            provider_id: provider.id,
            protocol: provider.protocol,
          });
          preReadFailure = {
            status: 401,
            contentType: first401ContentType,
            text: first401Text,
          };
          if (isPermanentCredentialError(refreshError)) {
            confirmedPermanentAuth = true;
            permanentAuthReason = (refreshError as Error).message;
          }
        }
      }
    } catch (error) {
      logError('upstream_network_error', error, {
        request_id: requestId,
        provider_id: provider.id,
        protocol: provider.protocol,
        host,
      });
      const transport = tripTransportDecision(error);
      const tripped = await tripProviderCooldown(
        c.env,
        provider.id,
        transport.decision.cooldownUntil,
        transport.decision.reason,
        transport.proxyFailure,
      );
      if (tripped > 0) gas.chargeD1Writes(tripped);
      refused = {
        kind: 'network',
        errorCode: transport.errorCode,
        responseMessage: transport.responseMessage,
        ...(transport.proxyStage ? { proxyStage: transport.proxyStage } : {}),
        accounting,
      };
      if (attempt + 1 < maxAttempts) {
        const retryEstimate =
          (affinity ? D1_ROW_WRITES.affinity_delete : 0) * GAS_SCHEDULE.d1_row_write +
          gas.forwardBaseNanos +
          GAS_SETTLE_NANOS +
          pendingBudget;
        if (gas.canAfford(retryEstimate)) {
          if (affinity) {
            const forgotten = await forgetAffinity(c.env, address, affinityHash(address, affinity.value));
            if (forgotten > 0) gas.chargeD1Writes(forgotten * D1_ROW_WRITES.affinity_delete);
          }
          continue;
        }
      }
      return returnRefused(refused);
    }

    if (provider.sealed_proxy !== '' && provider.proxy_status === 'error') {
      await recordProviderProxyStatus(c.env, provider.id, 'ok', null, nowSeconds());
    }

    copilotPayload = null;
    serializedBody = null;
    if (preReadFailure === null && reply.ok) {
      // 上游已返回 2xx，不会再重试；显式断开入站大对象与原始字节缓冲引用，防止流式输出期间滞留堆内存。
      rawBody = null;
      rawBytes = null;
      blobCtx = null;
      raw = null;
      if (stream) {
        return sameShape
          ? passThroughStream({ ...accounting, reply, dialect: entry.dialect, wantsUsage, traffic })
          : bridgeStream({ ...accounting, reply, entry: entry.dialect, upstream: upstreamDialect, wantsUsage, traffic });
      }

      const replyBytes = new Uint8Array(await reply.arrayBuffer());
      // 口径一第三段（upstream_in）：上游返回的非流式响应体字节。
      traffic.add(replyBytes.byteLength);
      const json = JSON.parse(bodyDecoder.decode(replyBytes)) as Record<string, unknown>;
      const core = readAnswer(upstreamDialect, json);
      // 口径一第四段（client_out）：流量字节只需量级估算，严禁为了统计再做一遍 renderInbound + JSON.stringify；
      // 同形与跨方言统一按上游响应体体积 + norm 回执常数做 O(1) 估算。
      traffic.add(replyBytes.byteLength + ESTIMATED_NORM_META_BYTES);
      if (accounting.telemetry) accounting.telemetry.trafficBytes = traffic.total();
      const billed = await bill(accounting, core, reply.status);
      // 同格式：响应体一个字段都不动，只把 `norm` 作为附加字段挂上去。
      // 跨方言：整个响应由 renderInbound 说出入口方言。
      // 同形直通：`cost_usd_nanos` 与 `norm` 一起挂上去，上层网关读顶层字段就能记账；
      // 跨方言则由 `renderInbound` 说入口方言（账目仍在这四个回执头上，与音频同一套）。
      const body = sameShape
        ? { ...json, cost_usd_nanos: billed.fee_nanos, norm: billed }
        : renderInbound(entry.dialect, core, billed);
      return c.json(body as Record<string, unknown>, 200, receiptHeaders(billed));
    }

    // Gas 照收，token 不收：这次调用已经真的打出去了（Worker 与 D1 的成本都发生过），
    // 上游回什么也改不了这一点；没有答案，就没有可计价的 token。
    let failure: UpstreamFailure;
    if (preReadFailure !== null) {
      failure = preReadFailure;
    } else {
      const failureText = await reply.text();
      // 口径一第三段（upstream_in）：上游失败响应体字节同样累计（含重试）。
      traffic.addText(failureText);
      failure = {
        status: reply.status,
        contentType: reply.headers.get('Content-Type') ?? 'application/json',
        text: failureText,
      };
    }
    refused = { kind: 'upstream', failure, accounting };

    // 上游熔断判定：429（含 OpenCode Go 5h / 周 / 月限额）、402 欠费、401/403 凭据/权限失效、
    // 5xx 故障与配额型 400 均触发熔断冷却（写入 cooldown_until），忘掉旧会话粘性并自动切换 backup。
    // 对经 401 刷新验真确认为不可自愈的死号，直接升格为持续熔断（不按 5 分钟短冷却反复放回公共池）。
    const circuit = confirmedPermanentAuth
      ? tripPermanentAuthDecision(permanentAuthReason ? `${failure.text} (${permanentAuthReason})` : failure.text)
      : classifyUpstreamFailure({
          status: failure.status,
          body: failure.text,
          headers: reply.headers,
          protocol: provider.protocol,
        });
    if (circuit.trip) {
      const tripped = await tripProviderCooldown(c.env, provider.id, circuit.cooldownUntil, circuit.reason);
      if (tripped > 0) gas.chargeD1Writes(tripped);
    }

    const shouldFailover = circuit.trip || isModelNotServed(failure.status, failure.text, model);
    if (attempt + 1 < maxAttempts && shouldFailover) {
      // 闸门 C（重试前预算熔断）：余额不够覆盖「清理粘性 + 下一次执行 + 结算」时放弃重试，
      // 直接结算本次失败并返回上游原话，替双方省掉清理 D1 写与下一次上游调用。
      const retryEstimate =
        (affinity ? D1_ROW_WRITES.affinity_delete : 0) * GAS_SCHEDULE.d1_row_write +
        gas.forwardBaseNanos +
        GAS_SETTLE_NANOS +
        pendingBudget;
      if (!gas.canAfford(retryEstimate)) {
        return upstreamFailure(c, accounting, failure, traffic);
      }

      if (affinity) {
        const forgotten = await forgetAffinity(c.env, address, affinityHash(address, affinity.value));
        if (forgotten > 0) gas.chargeD1Writes(forgotten * D1_ROW_WRITES.affinity_delete);
      }
      continue;
    }

    return upstreamFailure(c, accounting, failure, traffic);
  }

  // 循环正常走完说明每一条候选都试过了（最后一条的失败本该在上面返回）。
  fail(502, 'provider_candidates_exhausted', '试过的上游都没跑通这次调用');
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) {
      return recordClientError({
        env: c.env,
        principal,
        requestId,
        startedAt,
        gas,
        kind: 'chat',
        dialect: entry.dialect,
        model,
        providerId,
        providerUser,
        stream,
        inboundBytes: traffic.total(),
        error,
      });
    }
    throw error;
  }
}

/** 失败响应：上游的原话原样回（它不是记账数据），这一笔扣了多少挂在响应头上。 */
async function upstreamFailure(
  c: RelayContext,
  accounting: Accounting,
  failure: UpstreamFailure,
  traffic: TrafficMeter,
): Promise<Response> {
  traffic.addText(failure.text);
  if (accounting.telemetry) accounting.telemetry.trafficBytes = traffic.total();
  const settled = await recordFailure(accounting, 'provider_error', failure.status);
  return new Response(failure.text, {
    status: failure.status,
    headers: { 'Content-Type': failure.contentType, ...failureHeaders(accounting.requestId, settled, upstreamOf(accounting)) },
  });
}

/* ── 记账 ─────────────────────────────────────────────────────────── */

/**
 * 文本调用的账单：用量按 token 价目折成钱，剩下的（扣 Gas、扣 Token、写请求行）
 * 交给 `billing.ts`——音频那条路用的是同一份，两条路不该各算一次钱。
 */
async function bill(accounting: Accounting, answer: AnswerCore, statusCode: number): Promise<NormMeta> {
  // 公开上架的型号按「倍率 × 精确匹配的官方价 / 10000」算，其余按原来的分时价 / 通用价目表。
  // 挂牌模型缺精确锚点时绝不回退到其他型号的价格。
  const anchor =
    accounting.listingRateBps === null
      ? accounting.rate
      : listingAnchor(accounting.model, accounting.listingRateBps);
  if (accounting.listingRateBps !== null && anchor === null) {
    throw new Error(`公开挂牌型号 ${accounting.model} 缺少精确匹配的官方价`);
  }
  // 自有上游也照真价记账：那是「自己转给了自己」，不是免费。
  const tokenNanos = quote(accounting.model, answer.usage, anchor).total_nanos;
  return settleBill(accounting, {
    status: 'ok',
    statusCode,
    tokenNanos,
    usage: answer.usage,
    audio: ZERO_AUDIO_USAGE,
  });
}

/* ── 流式：同格式直通 ─────────────────────────────────────────────── */

/**
 * 同格式直通：上游提供商的 SSE 原样往下走，我们只在末尾记账。
 *
 * 用量在流里只出现一两次（见 dialects.ts 的 usageSniffer），所以这里一边转发一边嗅，
 * 到收尾时才计价——流式的 token 数只有末帧才知道。
 *
 * 唯一例外是 openai-chat：Norm 自己的「多轮对话」是这条路的客户端，它靠流末那条
 * `{"norm":…}` 显示本次调用的费用与余额。另外三条路的客户端是第三方 SDK，
 * 它们的解析器我们管不着，所以一个事件都不插——request_id 走 `X-Norm-Request-Id`。
 */
function passThroughStream(
  accounting: Accounting & { reply: Response; dialect: Dialect; wantsUsage: boolean; traffic: TrafficMeter },
): Response {
  const { reply, dialect, wantsUsage, traffic } = accounting;
  const source = reply.body;
  if (!source) return new Response('上游提供商没有返回流', { status: 502 });
  const reader = source.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const injectNorm = dialect === 'openai-chat';
  const sniffer = usageSniffer(dialect);
  /**
   * 每读到一帧就做两件事：喂用量嗅探器，并把「第一个字」的时刻记下来。
   * 首字按真正的文本增量算，不按第一帧算——第一帧往往只有一个空的 delta.role。
   */
  /** 上游在流里报的错：拿到它、又一个字都没生成，这一单就不是「成功」。 */
  let upstreamError: string | null = null;
  let sseFrames = 0;
  const noteFrame = (payload: string) => {
    sseFrames += 1;
    sniffer.push(payload);
    if (accounting.firstTokenMs === undefined && carriesOutput(dialect, payload)) {
      accounting.firstTokenMs = Date.now() - accounting.startedAt;
    }
    // 上游也可能在 200 的流里说「我失败了」。仅在首字尚未吐出前需要检测（已有输出即按正常计费）。
    if (upstreamError === null && accounting.firstTokenMs === undefined) upstreamError = streamError(dialect, payload);
  };
  const requestId = accounting.requestId;
  let buffer = '';
  let finished = false;

  const finish = async (): Promise<NormMeta> => {
    if (accounting.telemetry) {
      accounting.telemetry.sseFrames = sseFrames;
      const pendingHeldBytes = held !== null ? utf8ByteLength(held) + 7 : 0;
      accounting.telemetry.trafficBytes = traffic.total() + pendingHeldBytes + ESTIMATED_NORM_META_BYTES;
    }
    const usage = sniffer.usage();
    // 一个字节都没生成、上游却报了错：这不是「成功但零 token」。照失败收 Gas、不收
    // token——若错误属于限额/限流/过载，同时熔断该上游保护后续请求。
    if (upstreamError !== null && accounting.firstTokenMs === undefined) {
      const proto = accounting.telemetry?.protocol;
      const circuit = classifyStreamError(upstreamError, proto ? proto : undefined);
      if (circuit.trip && accounting.providerId) {
        const tripped = await tripProviderCooldown(accounting.env, accounting.providerId, circuit.cooldownUntil, circuit.reason);
        if (tripped > 0) accounting.gas.chargeD1Writes(tripped);
      }
      return normMeta(
        accounting,
        { status: 'ok', statusCode: 200, tokenNanos: 0, usage, audio: ZERO_AUDIO_USAGE },
        await recordFailure(accounting, 'provider_error', 200),
      );
    }
    return bill(accounting, { text: '', reasoning: '', toolCalls: [], model: accounting.model, usage, createdAt: 0 }, 200);
  };

  /**
   * 直通流里那条收尾帧要扣在手里：费用得等它把用量报齐了才算得出来，而客户端
   * 读的正是同一帧。扣住的那一帧在下一行或流尾放行，顺序不变。
   */
  let held: string | null = null;
  let settled: Promise<NormMeta> | null = null;
  /** 结账只做一次：扣住的那一帧与流尾读的是同一份回执。 */
  const settle = (): Promise<NormMeta> => (settled ??= finish());

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      // Cloudflare workerd 的 ReadableStream 要求每次 pull 至少 enqueue 一块或关闭流；
      // 若单个 TCP 分片里没有换行、或只含被跳过的 `data: [DONE]` / 额外用量帧而直接 return，
      // workerd 会提前结束响应流，导致内容截断且 finish()/settle() 永远不被执行。
      let enqueued = false;
      const push = (bytes: Uint8Array) => {
        enqueued = true;
        traffic.add(bytes.byteLength);
        controller.enqueue(bytes);
      };
      /** 把扣住的收尾帧补上费用放行。 */
      const releaseHeld = async (): Promise<void> => {
        if (held === null) return;
        const stamped = stampStreamCost(dialect, held, await settle());
        push(encoder.encode(`data: ${stamped ?? held}\n`));
        held = null;
      };
      /**
       * 非 Chat 的一条 SSE 行：原样往下走，只有收尾帧被扣住——它的用量到这一刻
       * 才齐，费用也才能写上去。别的行（event: / id: / 注释）照旧。
       */
      const relayLine = async (line: string): Promise<void> => {
        const payload = line.startsWith('data:') ? line.slice(5).trim() : '';
        const data = payload.length > 0 && payload !== '[DONE]' ? payload : '';
        if (data.length > 0) noteFrame(data);
        await releaseHeld();
        if (data.length > 0 && carriesFinalUsage(dialect, data)) {
          held = data;
          return;
        }
        push(encoder.encode(`${line}\n`));
      };

      try {
        while (!enqueued) {
          const { value, done } = await reader.read();

          if (value) {
            traffic.add(value.byteLength);
            if (!injectNorm) {
              // 内容一个字节都不改（这几条路的客户端是第三方 SDK），只有收尾帧
              // 在放行前补一个费用字段；顺带把用量读出来，不读，这几条路的
              // 流式调用在账本上就是 0 / 0 / 0。
              // 热路径完全同步：整块攒完一次性 encode/enqueue，仅在扣住收尾帧时触发异步放行。
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\n');
              buffer = lines.pop() ?? '';
              const out: string[] = [];
              for (const line of lines) {
                const payload = line.startsWith('data:') ? line.slice(5).trim() : '';
                const data = payload.length > 0 && payload !== '[DONE]' ? payload : '';
                if (data.length > 0) noteFrame(data);
                if (held !== null) {
                  if (out.length > 0) {
                    push(encoder.encode(out.join('')));
                    out.length = 0;
                  }
                  await releaseHeld();
                }
                if (data.length > 0 && carriesFinalUsage(dialect, data)) {
                  held = data;
                  continue;
                }
                out.push(`${line}\n`);
              }
              if (out.length > 0) push(encoder.encode(out.join('')));
            } else {
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split('\n');
              buffer = lines.pop() ?? '';
              const out: string[] = [];
              for (const line of lines) {
                // 上游提供商的 `[DONE]` 由我们自己发：这样 norm 一定排在它前面。
                if (line.trim() === 'data: [DONE]') continue;
                if (line.startsWith('data:')) {
                  const payload = line.slice(5).trim();
                  noteFrame(payload);
                  // 我们自己要来记账的那条用量帧：客户端没要就不转发。
                  if (!wantsUsage && usageOnlyFrame(payload)) continue;
                }
                out.push(`${line}\n`);
              }
              if (out.length > 0) push(encoder.encode(out.join('')));
            }
          }

          if (!done) continue;
          finished = true;
          buffer += decoder.decode();

          if (injectNorm) {
            if (buffer.length > 0 && buffer.trim() !== 'data: [DONE]') {
              if (buffer.startsWith('data:')) {
                const payload = buffer.slice(5).trim();
                noteFrame(payload);
                if (wantsUsage || !usageOnlyFrame(payload)) push(encoder.encode(buffer));
              } else {
                push(encoder.encode(buffer));
              }
            }
            const meta = await finish();
            // 入口是 chat 且客户端要了用量：上游那一家可能把用量放在别的帧里，
            // 这里统一补一条 chat 形状的用量帧（choices 为空），OpenAI SDK 认这个形状。
            if (wantsUsage) {
              const usageChunk = {
                object: 'chat.completion.chunk',
                model: accounting.model,
                choices: [],
                usage: {
                  prompt_tokens: meta.input_tokens,
                  completion_tokens: meta.output_tokens,
                  total_tokens: meta.input_tokens + meta.output_tokens,
                  prompt_tokens_details: { cached_tokens: meta.cached_tokens },
                },
              };
              push(encoder.encode(`data: ${JSON.stringify(usageChunk)}\n\n`));
            }
            push(encoder.encode(`data: ${JSON.stringify({ cost_usd_nanos: meta.fee_nanos, norm: meta })}\n\ndata: [DONE]\n\n`));
          } else {
            // 上游有时不补换行，最后一段留在 buffer 里——它可能就是那条 response.completed。
            if (buffer.length > 0) await relayLine(buffer);
            await releaseHeld();
            const meta = await settle();
            const closing = closingCostFrame(dialect, accounting.model, sniffer.usage(), meta);
            if (closing.length > 0) push(encoder.encode(closing));
          }
          controller.close();
          return;
        }
      } catch (error) {
        logError('stream_error', error, {
          request_id: requestId,
          provider_id: accounting.providerId,
          host: accounting.host,
          model: accounting.model,
          mode: 'passthrough',
        });
        if (!finished) {
          finished = true;
          if (!accounting.gas.isFinalized) {
            if (accounting.telemetry) {
              accounting.telemetry.sseFrames = sseFrames;
              accounting.telemetry.trafficBytes = traffic.total();
            }
            await recordFailure(accounting, 'network_error', 502).catch((settleError) => {
              logError('stream_record_failure_error', settleError, { request_id: requestId });
            });
          }
        }
        controller.error(error);
      }
    },
    cancel() {
      void reader.cancel();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': reply.headers.get('Content-Type') ?? 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Norm-Request-Id': requestId,
      ...upstreamHeaders(upstreamOf(accounting)),
    },
  });
}

/* ── 流式：跨方言 ─────────────────────────────────────────────────── */

/**
 * 跨方言流：上游方言 SSE → 规范事件（`src/codecs.ts` 负责）→ 入口方言的帧（`src/dialects.ts` 负责）。
 *
 * 注意入参只收 `upstream: Dialect`、不收 `Protocol`：流式翻译永远只按线缆方言分发，与厂商协议无关。
 *
 * 用量同样一边嗅一边转发。这里比直通多一件事：入口若是 Gemini / Anthropic / Responses，
 * 收尾帧必须带上最终 token 数——那正是我们记账用的那一份，于是「账」与「回给客户端的
 * 用量」永远一致，不会出现「扣了钱但报 0 token」。
 */
function bridgeStream(
  accounting: Accounting & { reply: Response; entry: Dialect; upstream: Dialect; wantsUsage: boolean; traffic: TrafficMeter },
): Response {
  const { reply, entry, upstream, wantsUsage, traffic } = accounting;
  const source = reply.body;
  if (!source) return new Response('上游提供商没有返回流', { status: 502 });

  const codec = dialectCodecFor(upstream);
  const emitter = streamEmitter(entry, accounting.requestId, accounting.model);
  const reader = source.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const emit = (chunks: string[]) => chunks.map((chunk) => encoder.encode(chunk));
  const toChat = entry === 'openai-chat';
  const sniffer = usageSniffer(upstream);
  /** 上游在流里报的错：拿到它、又一个字都没生成，这一单就不是「成功」。 */
  let upstreamError: string | null = null;
  let sseFrames = 0;
  const noteFrame = (payload: string) => {
    sseFrames += 1;
    sniffer.push(payload);
    if (accounting.firstTokenMs === undefined && carriesOutput(upstream, payload)) {
      accounting.firstTokenMs = Date.now() - accounting.startedAt;
    }
    // 跨方言这条路上，认不出的帧会被编解码器丢掉——错误帧也在其中。这一丢，客户端就只剩
    // 「200 + 空白」，所以这里单独认一次，收尾时把原话说回去。
    if (upstreamError === null) upstreamError = streamError(upstream, payload);
  };
  /**
   * 这次回答里的工具调用，按上游给的序号攒着：参数是增量的，收尾时要用完整的那一份，
   * 而 emitter 各家的编号与拼装方式都不同，不能反过来从它那儿读。
   *
   * `forwarded` 是已经发给客户端的参数长度：有的上游把 id 与名字分两帧发，名字到齐之前
   * 参数就已经在路上了，那一段要等 tool_start 开出去之后再补发，不能丢。
   */
  const calls = new Map<number, { id: string; name: string; arguments: string; started: boolean; forwarded: number }>();
  let buffer = '';
  let done = false;

  const finish = async (): Promise<NormMeta> => {
    if (accounting.telemetry) {
      accounting.telemetry.sseFrames = sseFrames;
      accounting.telemetry.trafficBytes = traffic.total() + ESTIMATED_NORM_META_BYTES;
    }
    const usage = sniffer.usage();
    // 同上：空白 + 上游报错 = 一次失败，不是一次「成功但零 token」；限额/限流/过载同步熔断。
    if (upstreamError !== null && accounting.firstTokenMs === undefined) {
      const proto = accounting.telemetry?.protocol;
      const circuit = classifyStreamError(upstreamError, proto ? proto : undefined);
      if (circuit.trip && accounting.providerId) {
        const tripped = await tripProviderCooldown(accounting.env, accounting.providerId, circuit.cooldownUntil, circuit.reason);
        if (tripped > 0) accounting.gas.chargeD1Writes(tripped);
      }
      return normMeta(
        accounting,
        { status: 'ok', statusCode: 200, tokenNanos: 0, usage, audio: ZERO_AUDIO_USAGE },
        await recordFailure(accounting, 'provider_error', 200),
      );
    }
    return bill(accounting, { text: '', reasoning: '', toolCalls: [], model: accounting.model, usage, createdAt: 0 }, 200);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // 跨方言开场帧（Anthropic 的 message_start / content_block_start，
      // Responses 的 response.created / output_item.added / content_part.added）：
      // 官方 SDK 的流式状态机依赖开场事件初始化消息对象，缺了会在 delta 处报错或丢字。
      emit(emitter.head()).forEach((bytes) => {
        traffic.add(bytes.byteLength);
        controller.enqueue(bytes);
      });
    },
    async pull(controller) {
      if (done) return;
      // 同 passThroughStream：持续读取直到至少产出 1 块输出或上游 EOF，
      // 防止部分 TCP 分片、空 role 帧或独立 `[DONE]` 帧触发 0-enqueue pull 导致 workerd 提前断流。
      let enqueued = false;
      const push = (bytes: Uint8Array) => {
        enqueued = true;
        traffic.add(bytes.byteLength);
        controller.enqueue(bytes);
      };
      const processLine = (line: string) => {
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (data.length === 0 || data === '[DONE]') return;
        noteFrame(data);
        for (const event of codec.decodeStreamEvents(data, calls.size)) {
          if (event.kind === 'text') {
            emit(emitter.delta(event.text)).forEach(push);
            continue;
          }
          if (event.kind === 'reasoning') {
            emit(emitter.reasoning(event.text)).forEach(push);
            continue;
          }
          if (event.kind === 'tool_start') {
            const call = calls.get(event.index) ?? { id: '', name: '', arguments: '', started: false, forwarded: 0 };
            call.id = event.id || call.id;
            call.name = event.name || call.name;
            calls.set(event.index, call);
            if (!call.started && call.name.length > 0) {
              call.started = true;
              emit(emitter.toolStart(event.index, { id: call.id, name: call.name })).forEach(push);
              const pending = call.arguments.slice(call.forwarded);
              if (pending.length > 0) {
                call.forwarded = call.arguments.length;
                emit(emitter.toolArgs(event.index, pending)).forEach(push);
              }
            }
            continue;
          }
          const call = calls.get(event.index);
          if (!call) continue;
          call.arguments += event.args;
          if (call.started) {
            call.forwarded = call.arguments.length;
            emit(emitter.toolArgs(event.index, event.args)).forEach(push);
          }
        }
      };

      try {
        while (!enqueued) {
          const { value, done: finished } = await reader.read();

          if (value) {
            traffic.add(value.byteLength);
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) processLine(line);
          }

          if (!finished) continue;
          done = true;
          buffer += decoder.decode();
          if (buffer.length > 0) processLine(buffer);

          const meta = await finish();
          const core: AnswerCore = {
            text: '',
            // 流里的思考由 emitter 直接说了；这一份是给记账与收尾用的，思考不进账。
            reasoning: '',
            toolCalls: [...calls.values()].map((call) => ({
              id: call.id,
              name: call.name,
              arguments: call.arguments.length > 0 ? call.arguments : '{}',
            })),
            model: accounting.model,
            usage: { input: meta.input_tokens, cached: meta.cached_tokens, output: meta.output_tokens },
            createdAt: Math.floor(Date.now() / 1000),
          };

          if (toChat) {
            // 一句话都没生成时，把上游的原话交出去：空白的 200 是最难查的一种失败。
            if (upstreamError !== null && accounting.firstTokenMs === undefined) {
              push(encoder.encode(`data: ${JSON.stringify({ error: { message: upstreamError } })}\n\n`));
            } else {
              // 无参工具调用在 Chat 流里补 `{}`，避免严格客户端 JSON.parse("") 崩溃。
              for (const [index, call] of calls.entries()) {
                if (call.started && call.arguments.length === 0) {
                  emit(emitter.toolArgs(index, '{}')).forEach(push);
                }
              }
              // 补发 finish_reason（stop / tool_calls）：OpenAI SDK 与 Agent 框架靠它收尾或触发工具执行。
              emit(emitter.tail(core, meta)).forEach(push);
              if (wantsUsage) {
                const usageChunk = {
                  object: 'chat.completion.chunk',
                  model: accounting.model,
                  choices: [],
                  usage: {
                    prompt_tokens: meta.input_tokens,
                    completion_tokens: meta.output_tokens,
                    total_tokens: meta.input_tokens + meta.output_tokens,
                    prompt_tokens_details: { cached_tokens: meta.cached_tokens },
                  },
                };
                push(encoder.encode(`data: ${JSON.stringify(usageChunk)}\n\n`));
              }
            }
            push(encoder.encode(`data: ${JSON.stringify({ cost_usd_nanos: meta.fee_nanos, norm: meta })}\n\ndata: [DONE]\n\n`));
          } else {
            emit(emitter.tail(core, meta)).forEach(push);
          }
          controller.close();
          return;
        }
      } catch (error) {
        logError('stream_error', error, {
          request_id: accounting.requestId,
          provider_id: accounting.providerId,
          host: accounting.host,
          model: accounting.model,
          mode: 'bridge',
        });
        if (!done) {
          done = true;
          if (!accounting.gas.isFinalized) {
            if (accounting.telemetry) {
              accounting.telemetry.sseFrames = sseFrames;
              accounting.telemetry.trafficBytes = traffic.total();
            }
            await recordFailure(accounting, 'network_error', 502).catch((settleError) => {
              logError('stream_record_failure_error', settleError, { request_id: accounting.requestId });
            });
          }
        }
        controller.error(error);
      }
    },
    cancel() {
      void reader.cancel();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Norm-Request-Id': accounting.requestId,
      ...upstreamHeaders(upstreamOf(accounting)),
    },
  });
}
