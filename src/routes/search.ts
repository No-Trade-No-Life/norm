import { Hono, type Context } from 'hono';
import type { Principal } from '../auth';
import { ESTIMATED_NORM_META_BYTES, TrafficMeter, readMeasuredResponse, type RequestTelemetry } from '../analytics';
import { hostOf } from '../base-urls';
import { assertConsumerModel, assertConsumerUsable, needsConsumerTouch, touchConsumer } from '../consumers';
import { isPermanentCredentialError, providerCredential } from '../credentials';
import { sendUpstream } from '../tunnel';
import { minBalanceNanos, type Env } from '../env';
import { allowGasFronting } from '../rate-limit';
import { ALLOW_OVERDRAFT,
  D1_ROW_WRITES,
  GAS_CONSUMER_BUDGET_NANOS,
  GAS_CONSUMER_TOUCH_NANOS,
  GAS_SETTLE_NANOS,
  GAS_TOKEN_TRANSFER_NANOS,
  GasMeter,
  gasFloorFor,
} from '../gas';
import { loadActiveGasRates } from '../gas-controller';
import { MAX_HOST_ATTEMPTS } from '../hosts';
import { HttpError, fail } from '../http';
import { nowSeconds, uuidv7 } from '../ids';
import { logError } from '../log';
import { isModelNotServed } from '../models';
import { applyBps, ZERO_AUDIO_USAGE } from '../pricing';
import { protocolFor } from '../protocols';
import { affinityKeyOf, pinnedProviderIdOf } from '../routing';
import { readSearchAsk, searchCodecForProtocol, searchDialectForModel, validateSearchAsk, type SearchAnswer } from '../search';
import { classifyUpstreamFailure, tripCredentialDecision, tripTransportDecision } from '../circuit';
import { recordProviderProxyStatus, resolveProvider, tripProviderCooldown } from '../store';
import { failureHeaders, receiptHeaders, recordClientError, recordFailure, settleBill, upstreamOf, type Accounting } from './billing';

/**
 * 联网搜索转发面：`POST /v1/web-search`。
 *
 * 这是一条**独立端点**，不是 `/v1/responses` 上的一件 `tools`。理由不是审美：搜索本身已经
 * 是一次确定的 API 调用（`/v1/tools/search`，见 `src/search.ts`），把它包进一次对话里，
 * 就得先让一个宿主模型读懂问题、决定搜什么、再写一段散文把结果复述回来——多一次推理、多
 * 一份不确定性，而且同一次搜索还要按 token 再收一遍钱。这里不做那件事：请求进、结果出，
 * 中间只有一次上游调用。
 *
 * 与文本、音频同一条骨架：一个消费者 Token、一次选址、一笔 Gas、一笔转给上游提供方的钱。
 * 不同的只有两处——**没有模型**（搜索不跑模型，选址只看「这条上游会不会搜索」），以及
 * 计价不由调用方挑的型号决定：直连 Search API 按**成功的调用**（一次 750,000 纳美元），
 * 把宿主模型包成搜索的那条按上游报的 **token**。失败、超时与无结果不收 Token 费。
 *
 * 唯一像例外的是订阅上游（`openai-oauth`）：它只有 `/responses`，`web_search` 在那里是
 * 一个工具，于是 Norm 替它包**一次只调这个工具的**请求。那是上游的形状，不是把搜索变成
 * 对话：`tool_choice` 钉死，宿主模型不替调用方做决定，回来的仍是 `sources[]`（见
 * `src/search.ts` 的 `openai-oauth` 那一条）。
 */
export const searchRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

type SearchContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

searchRoutes.post('/web-search', async (c: SearchContext) => {
  const principal = c.get('principal');
  const address = principal.address;

  // 策略守卫（暂停 / 过期 / 预算耗尽）：入口第一件事，0 次 D1 读、0 次写库、0 次上游。
  assertConsumerUsable(c.env, principal);

  const requestId = uuidv7();
  const startedAt = Date.now();
  let model = '';
  let dialectName = 'web-search';
  let gas: GasMeter | undefined;
  let providerId: string | null = null;
  let providerUser: string | null = null;
  const traffic = new TrafficMeter();

  try {
  const rawBody = await c.req.text();
  traffic.addText(rawBody);
  const ask = readSearchAsk(rawBody);
  model = ask.model;
  // 下游选的是**型号**（`deepseek-search` / `openai-search`）：搜索在 Norm 里就是一种型号，
  // 与聊天型号同一张清单、同一道选址、同一条上架。型号决定「要哪条方言」；具体跟谁说、
  // 怎么说，要等选出上游之后按**协议**取编解码（`openai-search` 这条方言有两条上游：
  // 做好信封的服务，与 Norm 自己包工具的订阅）。
  const dialect = searchDialectForModel(ask.model);
  dialectName = dialect;

  // 在选址、touchConsumer 与解封上游密钥之前先校验不依赖上游的方言参数（如 query ≤ 128 字符），
  // 坏请求直接落到外层 400 结算 Gas，不打上游、也不污染上游主机健康度。
  validateSearchAsk(ask);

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
  // 闸门 A：低于安全阈值直接 402，0 次 D1 写、0 次上游请求。
  if (!gas.canStart()) {
    fail(
      402,
      'insufficient_balance',
      gas.selfFrontingAllowed
        ? `余额不足：至少需要 ${gas.minBalanceNanos} 纳美元安全余额，当前 ${principal.balanceNanos}`
        : `余额不足且当前全站免费 Gas 垫付已达速率上限：至少需要 ${gas.minBalanceNanos} 纳美元余额（当前 ${principal.balanceNanos}），充值后可无限制调用`,
    );
  }

  // 型号白名单：搜索型号也是一种型号，models_mode = 'all' 时 0 查询。
  await assertConsumerModel(c.env, principal, ask.model, gas);

  // 只有设了预算帽的钥匙才在结算时多写一行 consumers.spent_nanos。
  const trackConsumerBudget = principal.budgetNanos !== null;
  const pendingBudget = trackConsumerBudget ? GAS_CONSUMER_BUDGET_NANOS : 0;

  /** 本日 consumers.last_used_at 是否已经记过：按 UTC 自然日节流，每天最多写 1 行。 */
  let consumerTouched = !needsConsumerTouch(principal.consumerLastUsedAt, Math.floor(startedAt / 1000));
  const pendingTouch = consumerTouched ? 0 : GAS_CONSUMER_TOUCH_NANOS;

  // 走哪条上游是 Norm 自己的决定：会搜索是前提，自己的上游优先、公共池兜底。
  const choice = await resolveProvider(c.env, address, affinityKeyOf(c.req.raw.headers), {
    origin: new URL(c.req.url).origin,
    // 型号进选址：别人的上游要接这一单，它的这一行必须标了公开——与聊天型号同一条门。
    model: ask.model,
    search: dialect,
    gas,
    pendingRequiredNanos: pendingTouch + GAS_SETTLE_NANOS + pendingBudget,
    abortOnInsufficientBalance: true,
    // 余额低于安全阈值：只许走自己名下的上游（Gas 由站点垫付），别溢出到别人的上游。
    ownedOnly: gas.requiresOwnedRoute(),
    // 这把钥匙的上游范围与公开市场倍率硬顶。
    allowOwnProviders: principal.allowOwnProviders,
    allowMarket: principal.allowMarket,
    consumerMaxRateBps: principal.maxRateBps,
    providerId: pinnedProviderIdOf(c.req.raw.headers),
  });
  const provider = choice.provider;
  providerId = provider.id;
  providerUser = provider.address;
  // 闸门 A′（选址之后复核）：归属已钉住，按真实归属再判一次入口阈值——自有上游（自转自）
  // 可动用 Gas 垫付额度，他人/公共池一律按真实余额；闸门 B 比闸门 A 松，少了这一道就会
  // 把「余额低于安全阈值」的请求放进他人上游。
  if (!gas.canStart()) {
    fail(
      402,
      'insufficient_balance',
      `余额不足：至少需要 ${gas.minBalanceNanos} 纳美元安全余额，当前 ${principal.balanceNanos}`,
    );
  }

  const profile = protocolFor(provider.protocol);
  const codec = searchCodecForProtocol(provider.protocol);
  // 选址按方言筛过，这里再按协议取编解码：取不到、或它说的不是同一条方言，就是一份与
  // 选址规则不一致的协议声明——当场说清，别拿着别的方言的请求体打出去。
  if (codec === null || codec.dialect !== dialect) {
    fail(404, 'search_not_served', `${provider.protocol} 不做 ${ask.model} 这个搜索型号`);
  }

  // 闸门 B（发往上游前预算检查）：余额要够覆盖「记一笔消费者 + 跨用户转账 + 结算」这几次写库。
  const pendingTransfer = choice.via !== 'owned' ? GAS_TOKEN_TRANSFER_NANOS : 0;
  if (!gas.canAfford(pendingTouch + pendingTransfer + GAS_SETTLE_NANOS + pendingBudget)) {
    fail(
      402,
      'insufficient_balance',
      `余额不足：本次请求预计需要 ${gas.projectedTotal(pendingTouch + pendingTransfer + GAS_SETTLE_NANOS + pendingBudget)} 纳美元 Gas，当前 ${principal.balanceNanos}`,
    );
  }
  if (!consumerTouched) {
    await touchConsumer(c.env, principal.consumerId);
    gas.chargeD1Writes(D1_ROW_WRITES.consumer_touch);
    consumerTouched = true;
  }

  // 明文密钥现解现用，只在本次请求的作用域里存在；解封用的是**持有者**的地址。
  let providerKey: string;
  try {
    providerKey = await providerCredential({ env: c.env, address: provider.address, provider });
  } catch (error) {
    logError('provider_credential_error', error, {
      request_id: requestId,
      provider_id: provider.id,
      protocol: provider.protocol,
    });
    const message = (error as Error).message;
    if (isPermanentCredentialError(error)) {
      const decision = tripCredentialDecision(message, undefined, { permanent: true });
      await tripProviderCooldown(c.env, provider.id, decision.cooldownUntil, decision.reason);
    }
    return c.json({ error: 'provider_credential_unavailable', message }, 502);
  }

  const telemetry: RequestTelemetry = {
    kind: 'search',
    dialect,
    protocol: provider.protocol,
    via: choice.via,
    stream: false,
    bridged: false,
    sticky: choice.sticky,
    attempts: 1,
  };
  const accounting: Accounting = {
    env: c.env,
    address,
    providerId: provider.id,
    providerUser: provider.address,
    consumerUser: principal.consumerId ? address : null,
    pool: choice.via !== 'owned',
    consumerId: principal.consumerId,
    baseUrl: provider.base_url,
    requestId,
    startedAt,
    gas,
    host: hostOf(provider.base_url),
    // 搜索型号也是一种型号：这一列记的是它，于是「这个型号花了多少钱」在账本里有真答案。
    model: ask.model,
    // 搜索按次计价，不分时：档位是文本协议的事（DeepSeek 的高峰 / 低谷）。
    rate: null,
    // 搜索按次或按上游报的 token 计价；上架了那一行，成交价就按挂牌倍率折一次（见下方结算）。
    listingRateBps: choice.listingRateBps,
    trackConsumerBudget,
    telemetry,
  };

  // 宿主模型逐个试：同一个订阅里可达的文本模型不同（有的回 `model_not_found`，有的能用），
  // 而宿主是谁与调用方无关。只在这一种错上换候选——内容被拒、额度用光，换宿主也没用。
  const hosts: Array<string | undefined> =
    codec.hostModels === undefined ? [undefined] : codec.hostModels.slice(0, MAX_HOST_ATTEMPTS);

  let answer: SearchAnswer | null = null;
  let failure: { status: number; contentType: string; text: string } | null = null;
  let upstreamStatus = 200;
  let upstreamInBytes = 0;

  for (let index = 0; index < hosts.length; index += 1) {
    telemetry.attempts = index + 1;
    const host = hosts[index];
    // 编码/参数校验必须在 sendUpstream 的 try/catch 之外：400 参数错绝不能被误捕为 502 网络错。
    const body = codec.encode(ask, host);
    traffic.addText(body);
    let reply: Response;
    try {
      reply = await sendUpstream({
        env: c.env,
        address: provider.address,
        provider,
        url: `${provider.base_url.replace(/\/+$/, '')}${codec.path}`,
        init: {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...profile.headers(providerKey) },
          body,
        },
      });
    } catch (error) {
      logError('upstream_network_error', error, {
        request_id: requestId,
        provider_id: provider.id,
        protocol: provider.protocol,
        host: accounting.host,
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
      const errBody = JSON.stringify({
        error: transport.errorCode,
        ...(transport.proxyStage ? { proxy_stage: transport.proxyStage } : {}),
        message: transport.responseMessage,
      });
      traffic.addText(errBody);
      telemetry.trafficBytes = traffic.total();
      const settled = await recordFailure(accounting, 'network_error', 502);
      return new Response(errBody, {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=UTF-8', ...failureHeaders(requestId, settled, upstreamOf(accounting)) },
      });
    }

    if (provider.sealed_proxy !== '' && provider.proxy_status === 'error') {
      await recordProviderProxyStatus(c.env, provider.id, 'ok', null, nowSeconds());
    }

    if (reply.ok) {
      upstreamStatus = reply.status;
      try {
        const beforeIn = traffic.total();
        const measured = await readMeasuredResponse(reply, traffic);
        upstreamInBytes = traffic.total() - beforeIn;
        answer = await codec.read(measured);
      } catch (error) {
        // 上游回了 200，却没有一页结果（或回的不是搜索信封）：这次搜索不算成功，Token 费
        // 不收，但那次上游请求真的发生过，Gas 照收——与文本、音频的失败同一口径。
        const readFailure = error instanceof HttpError ? error : null;
        if (readFailure === null) {
          logError('search_read_error', error, {
            request_id: requestId,
            provider_id: provider.id,
            host: accounting.host,
          });
        }
        const errBody = JSON.stringify({
          error: readFailure?.code ?? 'search_data_missing',
          message: readFailure?.message ?? '联网搜索失败',
        });
        traffic.addText(errBody);
        telemetry.trafficBytes = traffic.total();
        const settled = await recordFailure(accounting, readFailure?.code ?? 'search_data_missing', 502);
        return new Response(errBody, {
          status: 502,
          headers: { 'Content-Type': 'application/json; charset=UTF-8', ...failureHeaders(requestId, settled, upstreamOf(accounting)) },
        });
      }
      break;
    }

    // Gas 照收，Token 不收：这次调用已经真的打出去了；上游的原话原样交回，它比一句概括有用。
    const text = await reply.text();
    traffic.addText(text);
    failure = {
      status: reply.status,
      contentType: reply.headers.get('Content-Type') ?? 'application/json',
      text,
    };
    const circuit = classifyUpstreamFailure({
      status: reply.status,
      body: text,
      headers: reply.headers,
      protocol: provider.protocol,
    });
    if (circuit.trip) {
      const tripped = await tripProviderCooldown(c.env, provider.id, circuit.cooldownUntil, circuit.reason);
      if (tripped > 0) gas.chargeD1Writes(tripped);
      break;
    }
    if (host !== undefined && index + 1 < hosts.length && isModelNotServed(reply.status, text, host)) {
      continue;
    }
    break;
  }

  if (answer === null) {
    traffic.addText(failure?.text ?? '');
    telemetry.trafficBytes = traffic.total();
    const settled = await recordFailure(accounting, 'provider_error', failure?.status ?? 502);
    return new Response(failure?.text ?? '', {
      status: failure?.status ?? 502,
      headers: {
        'Content-Type': failure?.contentType ?? 'application/json',
        ...failureHeaders(requestId, settled, upstreamOf(accounting)),
      },
    });
  }

  // 自有上游也按真价记（自转自，余额只减 Gas）：报价由方言自己算——直连搜索按次
  // （一次 750,000 纳美元），宿主模型那条按上游报的 token。折成 0 会让账本说不出这次
  // 搜索实际值多少钱（`billing.ts` 与 `store.settle` 的同一句话）。
  // 挂牌倍率作用在这一笔报价上：按次（750,000 纳美元）或按上游报的 token 算出来的那个数，
  // 与聊天型号「倍率 × 官方价」是同一条规矩——卖家只能打折，不能加价。
  // client_out 流量只需量级估算，直接复用上游响应体积 + norm 回执常数（O(1)，严禁额外 JSON.stringify）。
  traffic.add(upstreamInBytes + ESTIMATED_NORM_META_BYTES);
  telemetry.trafficBytes = traffic.total();
  const quoted = codec.quote(answer);
  const meta = await settleBill(accounting, {
    status: 'ok',
    statusCode: upstreamStatus,
    tokenNanos: choice.listingRateBps === null ? quoted : applyBps(quoted, choice.listingRateBps),
    usage: answer.usage,
    audio: ZERO_AUDIO_USAGE,
  });

  // 钱就写在这次响应里：上层网关（NormAI）结算读的是 `cost_usd_nanos`，而它和
  // `norm.fee_nanos` 是同一个数——一个请求一次往返，没有「先转出去、后回捞」。
  return c.json(
    {
      created: Math.floor(startedAt / 1000),
      // `model` 是正写法，`source` 留着：调用方早先按协议说话，两者一对一无损映射。
      model: ask.model,
      source: ask.protocol,
      sources: answer.sources,
      cost_usd_nanos: meta.fee_nanos,
      norm: meta,
    },
    200,
    receiptHeaders(meta),
  );
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) {
      return recordClientError({
        env: c.env,
        principal,
        requestId,
        startedAt,
        gas,
        kind: 'search',
        dialect: dialectName,
        model,
        providerId,
        providerUser,
        inboundBytes: traffic.total(),
        error,
      });
    }
    throw error;
  }
});
