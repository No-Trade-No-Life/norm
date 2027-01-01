import { Hono, type Context } from 'hono';
import { readSpeechAsk, readTranscriptionAsk, audioCodecFor, type AudioAsk, type AudioVoice, type AudioWire } from '../audio';
import type { Principal } from '../auth';
import { ESTIMATED_NORM_META_BYTES, TrafficMeter, bodyByteLength, readMeasuredResponse, utf8ByteLength } from '../analytics';
import { hostOf } from '../base-urls';
import { assertConsumerModel, assertConsumerUsable, needsConsumerTouch, touchConsumer } from '../consumers';
import { isPermanentCredentialError, providerCredential } from '../credentials';
import { isProxyTunnelError, sendUpstream } from '../tunnel';
import { openUpstreamWebSocket } from '../ws-tunnel';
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
import { HttpError, fail } from '../http';
import { nowSeconds, uuidv7 } from '../ids';
import { logError } from '../log';
import { MAX_PRICE_RATE_BPS, audioRateFor, quoteAudio } from '../pricing';
import { protocolFor } from '../protocols';
import { affinityKeyOf, narrowToServingModel, pinnedProviderIdOf } from '../routing';
import { classifyUpstreamFailure, tripCredentialDecision, summarizeProxyError, tripTransportDecision } from '../circuit';
import { catalogProviders, modelCoverage, recordProviderProxyStatus, resolveProvider, tripProviderCooldown } from '../store';
import { failureHeaders, receiptHeaders, recordClientError, recordFailure, settleBill, upstreamOf, type Accounting } from './billing';

/**
 * 音频转发面：`POST /v1/audio/transcriptions` 与 `POST /v1/audio/speech`。
 *
 * 与文本那条路（`relay.ts`）共用同一件事：一个消费者 Token、一次选址、一笔 Gas、一笔
 * 转给上游提供方的费用。不同的只有两处——入口不是一个 JSON 而是一段 multipart 或音频字节，
 * 用量不是 token 而是秒/字符，所以这条流程单独写一遍、保持一条直线：解析 → 拒掉没价目的
 * 型号 → 选址（只挑做得了这次调用的上游）→ 转发 → 归一化 → 结算。
 *
 * 不做重试：文本那条「换一条候选再试一次」是为了纠正清单里错的一行（`isModelNotServed`），
 * 而音频的型号表是代码里钉死的（Qwen）或上游自己列的（直通的音频上游），没有那种误差可纠。
 */
export const audioRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

type AudioContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

type AudioBillingState = {
  requestId: string;
  startedAt: number;
  model: string;
  inboundBytes: number;
  gas?: GasMeter;
  providerId: string | null;
  providerUser: string | null;
};

async function handleAudio(
  c: AudioContext,
  dialect: 'audio-transcriptions' | 'audio-speech',
  parse: () => Promise<{ ask: AudioAsk; wire: AudioWire }>,
): Promise<Response> {
  const principal = c.get('principal');
  // 策略守卫（暂停 / 过期 / 预算耗尽）：入口第一件事，0 次 D1 读、0 次写库、0 次上游。
  assertConsumerUsable(c.env, principal);

  const state: AudioBillingState = {
    requestId: uuidv7(),
    startedAt: Date.now(),
    model: '',
    inboundBytes: 0,
    providerId: null,
    providerUser: null,
  };
  try {
    const { ask, wire } = await parse();
    state.model = ask.model;
    state.inboundBytes = bodyByteLength(wire.body);
    return await proxyAudio(c, ask, wire, state);
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) {
      return recordClientError({
        env: c.env,
        principal,
        requestId: state.requestId,
        startedAt: state.startedAt,
        gas: state.gas,
        kind: 'audio',
        dialect,
        model: state.model,
        providerId: state.providerId,
        providerUser: state.providerUser,
        inboundBytes: state.inboundBytes || Number(c.req.header('content-length') ?? 0) || 0,
        error,
      });
    }
    throw error;
  }
}

audioRoutes.post('/audio/transcriptions', (c: AudioContext) =>
  handleAudio(c, 'audio-transcriptions', () => readTranscriptionAsk(c.req.raw)),
);

audioRoutes.post('/audio/speech', (c: AudioContext) =>
  handleAudio(c, 'audio-speech', async () =>
    readSpeechAsk({
      rawBody: await c.req.text(),
      contentType: c.req.header('Content-Type') ?? '',
    }),
  ),
);

/**
 * 音色清单：`GET /v1/audio/voices?model=…`。
 *
 * 语音合成页先选好合成型号，第二个选择器要列的是这个型号可用的音色——Qwen 与 OpenAI 的
 * 音色表在方言里写死，ElevenLabs 得拿着这条上游的密钥问它一次 `GET /v1/voices`（而且
 * 账号档位不同，能用的音色也不同：免费档用不了的 library voice 根本不会出现在清单里）。
 * 所以这一问不是纯查表：它按与转发面同一条选址规则找出能跑这个型号的上游，再问那一条。
 *
 * 纯读：0 次写库、0 Gas、不更新 `last_used_at`——列一次音色不该花掉一分钱，也不该在账本
 * 上多出一行。找不到能做这个型号的上游时回 `404 model_not_served`，与其余入口同一个含义。
 */
audioRoutes.get('/audio/voices', async (c: AudioContext) => {
  const principal = c.get('principal');
  assertConsumerUsable(c.env, principal);
  const model = (c.req.query('model') ?? '').trim();
  if (model === '') fail(400, 'model_required', '缺少要问音色的 model 参数：GET /v1/audio/voices?model=…');
  await assertConsumerModel(c.env, principal, model);

  const providers = await catalogProviders(c.env, principal.address, {
    allowOwnProviders: principal.allowOwnProviders,
    allowMarket: principal.allowMarket,
  });
  const ask: AudioAsk = { kind: 'speech', model, input: '', voice: '' };
  const speechful = providers.filter((provider) => {
    const profile = protocolFor(provider.protocol);
    if (profile.audio === undefined) return false;
    const codec = audioCodecFor(profile.audio);
    return codec.kinds.includes('speech') && codec.serves(ask);
  });
  const coverage = await modelCoverage(c.env, speechful.map((row) => row.id), model);
  const serving = narrowToServingModel(speechful, coverage).filter(
    (row) => row.address === principal.address || coverage.publicRateBps.has(row.id),
  );
  const pinnedProviderId = pinnedProviderIdOf(c.req.raw.headers);
  const candidates = pinnedProviderId ? serving.filter((row) => row.id === pinnedProviderId) : serving;
  if (candidates.length === 0) {
    if (pinnedProviderId) {
      fail(404, 'provider_not_found', `指定的上游 ${pinnedProviderId} 不存在、未启用，或未提供合成型号 ${model}`);
    }
    fail(404, 'model_not_served', `没有上游提供合成型号 ${model}：到「上游提供商」页看哪条上游有它`);
  }
  // 多条都能跑时取能报音色的那一条（自有的按创建顺序在前面）：音色是上游级的事实，一条就够。
  const provider =
    candidates.find((row) => {
      const profile = protocolFor(row.protocol);
      if (profile.audio === undefined) return false;
      const codec = audioCodecFor(profile.audio);
      return (codec.voicesFor?.(model) ?? codec.voices) !== undefined;
    }) ?? candidates[0];
  const profile = protocolFor(provider.protocol);
  const codec = profile.audio === undefined ? undefined : audioCodecFor(profile.audio);
  const catalog = codec === undefined ? undefined : (codec.voicesFor?.(model) ?? codec.voices);
  if (catalog === undefined) {
    fail(404, 'audio_voices_unavailable', `${provider.protocol} 列不出音色：这个方言没有对应的清单，请直接手填 voice`);
  }

  let voices: readonly AudioVoice[];
  if (catalog.kind === 'static') {
    voices = catalog.voices;
  } else {
    let key: string;
    try {
      // 解封用的是持有者地址：公共池上游的密文由它自己的主人封。
      key = await providerCredential({ env: c.env, address: provider.address, provider });
    } catch (error) {
      return c.json({ error: 'provider_credential_unavailable', message: (error as Error).message }, 502);
    }
    let reply: Response;
    try {
      const voicesPath = typeof catalog.path === 'function' ? catalog.path() : catalog.path;
      const voicesHeaders = (catalog.headers ?? profile.headers)(key);
      reply = await sendUpstream({
        env: c.env,
        address: provider.address,
        provider,
        url: `${provider.base_url.replace(/\/+$/, '')}${voicesPath}`,
        init: { method: 'GET', headers: { Accept: 'application/json', ...voicesHeaders } },
      });
    } catch (error) {
      if (isProxyTunnelError(error)) {
        await recordProviderProxyStatus(c.env, provider.id, 'error', summarizeProxyError(error.message), nowSeconds());
        fail(502, 'provider_proxy_unreachable', `上游代理不可达：${error.message}`);
      }
      fail(502, 'upstream_unreachable', `上游列音色不可达：${(error as Error).message}`);
    }
    if (provider.sealed_proxy !== '' && provider.proxy_status === 'error') {
      await recordProviderProxyStatus(c.env, provider.id, 'ok', null, nowSeconds());
    }
    if (!reply.ok) {
      const text = (await reply.text()).slice(0, 200);
      fail(502, 'upstream_voices_failed', `上游列音色回 ${reply.status}：${text}`);
    }
    let json: unknown;
    try {
      json = await reply.json();
    } catch {
      json = {};
    }
    voices = catalog.decode(json);
  }

  return c.json({ object: 'list', model, protocol: provider.protocol, data: voices });
});

async function proxyAudio(
  c: AudioContext,
  ask: AudioAsk,
  wire: AudioWire,
  state: AudioBillingState,
): Promise<Response> {
  const principal = c.get('principal');
  const address = principal.address;

  // 音频没有兜底价：认不出的型号直接 400（由外层结算 Gas），不打上游。
  if (audioRateFor(ask.model) === null) {
    fail(
      400,
      'audio_model_unpriced',
      `音频价目表里没有 ${ask.model}：一次音频调用必须先知道按秒、按字符还是按 token 算钱`,
    );
  }

  const affinity = affinityKeyOf(c.req.raw.headers);
  const { requestId, startedAt } = state;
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
  const gas = new GasMeter({
    availableNanos: principal.balanceNanos,
    minBalanceNanos: minBalance,
    allowSelfFronting,
    rates: gasRates,
  });
  state.gas = gas;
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

  // 型号白名单：models_mode = 'all' 时 0 查询。
  await assertConsumerModel(c.env, principal, ask.model, gas);

  // 只有设了预算帽的钥匙才在结算时多写一行 consumers.spent_nanos。
  const trackConsumerBudget = principal.budgetNanos !== null;
  const pendingBudget = trackConsumerBudget ? GAS_CONSUMER_BUDGET_NANOS : 0;

  /** 本日 consumers.last_used_at 是否已经记过：按 UTC 自然日节流，每天最多写 1 行。 */
  let consumerTouched = !needsConsumerTouch(principal.consumerLastUsedAt, Math.floor(startedAt / 1000));
  const pendingTouch = consumerTouched ? 0 : GAS_CONSUMER_TOUCH_NANOS;

  // 走哪条上游仍是 Norm 自己的决定：做得了这次音频调用是前提，自己的上游优先、公共池兜底。
  const choice = await resolveProvider(c.env, address, affinity, {
    model: ask.model,
    origin: new URL(c.req.url).origin,
    audio: ask,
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
  state.providerId = provider.id;
  state.providerUser = provider.address;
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
  // 选址已经按音频能力筛过，走到了这里说明它确实有音频方言。
  if (profile.audio === undefined) fail(404, 'audio_not_served', `${provider.protocol} 没有音频能力`);
  const codec = audioCodecFor(profile.audio);

  // 闸门 B（发往上游前预算检查）：余额要够覆盖「记一笔消费者 + 跨用户转账 + 结算」这几次写库。
  const pendingTransfer = choice.via !== 'owned' ? GAS_TOKEN_TRANSFER_NANOS : 0;
  // 这次请求确定要发往上游了：基础 CPU 定额从这一刻起算（不做工作的请求不付它）。
  if (
    !gas.canAfford(gas.forwardBaseNanos + pendingTouch + pendingTransfer + GAS_SETTLE_NANOS + pendingBudget)
  ) {
    fail(
      402,
      'insufficient_balance',
      `余额不足：本次请求预计需要 ${gas.projectedTotal(gas.forwardBaseNanos + pendingTouch + pendingTransfer + GAS_SETTLE_NANOS + pendingBudget)} 纳美元 Gas，当前 ${principal.balanceNanos}`,
    );
  }
  gas.charge(gas.forwardBaseNanos);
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
    model: ask.model,
    // 音频价目不分时：档位是文本协议的事（DeepSeek 的高峰 / 低谷）。
    rate: null,
    // 公开上架的音频型号同样按倍率成交：单位是秒 / 字符，公式与文本侧同一个
    // `倍率 × 官方价 / 10000`。没上架（自有上游、公共池）时是 null，按 10000 算。
    listingRateBps: choice.listingRateBps,
    trackConsumerBudget,
    telemetry: {
      kind: 'audio',
      dialect: `audio-${ask.kind}`,
      protocol: provider.protocol,
      via: choice.via,
      stream: false,
      bridged: false,
      sticky: choice.sticky,
      attempts: 1,
    },
  };

  const traffic = new TrafficMeter();
  traffic.addBody(wire.body);
  let answer: Awaited<ReturnType<typeof codec.read>>;
  let statusCode: number;

  if (codec.execute !== undefined) {
    traffic.addText(ask.kind === 'speech' ? ask.input : '');
    let executed;
    try {
      executed = await codec.execute({
        ask,
        wire,
        baseUrl: provider.base_url,
        providerKey,
        openWebSocket: (url, headers) =>
          openUpstreamWebSocket({ env: c.env, address: provider.address, provider, url, headers }),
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
      if (accounting.telemetry) accounting.telemetry.trafficBytes = traffic.total();
      const settled = await recordFailure(accounting, 'network_error', 502);
      return new Response(errBody, {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=UTF-8', ...failureHeaders(requestId, settled, upstreamOf(accounting)) },
      });
    }
    if (provider.sealed_proxy !== '' && provider.proxy_status === 'error') {
      await recordProviderProxyStatus(c.env, provider.id, 'ok', null, nowSeconds());
    }
    if (!executed.ok) {
      const circuit = classifyUpstreamFailure({
        status: executed.status,
        body: executed.body,
        headers: executed.headers ?? new Headers(),
        protocol: provider.protocol,
      });
      if (circuit.trip) {
        const tripped = await tripProviderCooldown(c.env, provider.id, circuit.cooldownUntil, circuit.reason);
        if (tripped > 0) gas.chargeD1Writes(tripped);
      }
      traffic.addText(executed.body);
      traffic.addText(executed.body);
      if (accounting.telemetry) accounting.telemetry.trafficBytes = traffic.total();
      const settled = await recordFailure(accounting, 'provider_error', executed.status);
      return new Response(executed.body, {
        status: executed.status,
        headers: {
          'Content-Type': executed.contentType ?? 'application/json',
          ...failureHeaders(requestId, settled, upstreamOf(accounting)),
        },
      });
    }
    answer = executed.answer;
    statusCode = executed.status;
    traffic.add(answer.kind === 'speech' ? answer.audio.byteLength : utf8ByteLength(answer.text));
  } else {
    // 地址由方言给：直通与原生方言是 `{base}/audio/*` 与 `{base}/api/v1/*`，ChatGPT 的转写
    // 端点在文本基址旁边（`{base 去掉 /codex}/transcribe`）。谁家的路长什么样，只有它自己知道。
    const call = codec.encode(ask, wire, provider.base_url);
    traffic.addBody(call.wire.body);
    let reply: Response;
    try {
      // 音频与文本走同一条出口：配了代理就进隧道（见 `src/tunnel.ts`）。
      reply = await sendUpstream({
        env: c.env,
        address: provider.address,
        provider,
        url: call.url,
        init: {
          method: 'POST',
          // 头默认属于协议；「同一个上游、另一套身份」的端点（ChatGPT 的桌面转写）由方言自己带一份。
          headers: { 'Content-Type': call.wire.contentType, ...(codec.headers ?? profile.headers)(providerKey) },
          body: call.wire.body,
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
      if (accounting.telemetry) accounting.telemetry.trafficBytes = traffic.total();
      const settled = await recordFailure(accounting, 'network_error', 502);
      return new Response(errBody, {
        status: 502,
        headers: { 'Content-Type': 'application/json; charset=UTF-8', ...failureHeaders(requestId, settled, upstreamOf(accounting)) },
      });
    }

    if (provider.sealed_proxy !== '' && provider.proxy_status === 'error') {
      await recordProviderProxyStatus(c.env, provider.id, 'ok', null, nowSeconds());
    }

    if (!reply.ok) {
      const text = await reply.text();
      const circuit = classifyUpstreamFailure({
        status: reply.status,
        body: text,
        headers: reply.headers,
        protocol: provider.protocol,
      });
      if (circuit.trip) {
        const tripped = await tripProviderCooldown(c.env, provider.id, circuit.cooldownUntil, circuit.reason);
        if (tripped > 0) gas.chargeD1Writes(tripped);
      }
      // Gas 照收，token 不收：这次调用已经真的打出去了；上游的原话原样交回，它比一句概括有用。
      traffic.addText(text);
      traffic.addText(text);
      if (accounting.telemetry) accounting.telemetry.trafficBytes = traffic.total();
      const settled = await recordFailure(accounting, 'provider_error', reply.status);
      return new Response(text, {
        status: reply.status,
        headers: {
          'Content-Type': reply.headers.get('Content-Type') ?? 'application/json',
          ...failureHeaders(requestId, settled, upstreamOf(accounting)),
        },
      });
    }

    const measured = await readMeasuredResponse(reply, traffic);
    answer = await codec.read(ask, measured);
    statusCode = reply.status;
  }

  if (answer.kind === 'transcriptions') {
    // client_out 流量只需量级估算，直接按文本长度 + 信封常数 O(1) 估算（严禁额外 JSON.stringify）。
    traffic.add(answer.text.length + 16 + ESTIMATED_NORM_META_BYTES);
  } else {
    traffic.add(answer.audio.byteLength);
  }
  if (accounting.telemetry) accounting.telemetry.trafficBytes = traffic.total();

  // 自有上游也照真价记账（自转自，余额只减 Gas）：0 会让账本说不出实际花了多少钱。
  const quote = quoteAudio(ask.model, answer.usage, accounting.listingRateBps ?? MAX_PRICE_RATE_BPS);
  const meta = await settleBill(accounting, {
    status: 'ok',
    statusCode,
    tokenNanos: quote?.nanos ?? 0,
    usage: { input: answer.usage.input, cached: 0, output: answer.usage.output },
    audio: answer.usage,
  });

  if (answer.kind === 'transcriptions') {
    // 钱就写在这次响应里：上层网关（NormAI）结算读的是 `cost_usd_nanos`，而它和
    // `norm.fee_nanos` 是同一个数——一个请求一次往返，没有「先转出去、后回捞」。
    return c.json({ text: answer.text, cost_usd_nanos: meta.fee_nanos, norm: meta });
  }

  // 合成回的是音频字节，账目没法塞进响应体，只能挂在头上。
  return new Response(answer.audio, {
    status: 200,
    headers: {
      'Content-Type': answer.contentType,
      'Content-Length': String(answer.audio.byteLength),
      ...receiptHeaders(meta),
    },
  });
}
