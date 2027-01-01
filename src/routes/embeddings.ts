import { Hono, type Context } from 'hono';
import type { Principal } from '../auth';
import { ESTIMATED_NORM_META_BYTES, TrafficMeter, readMeasuredResponse } from '../analytics';
import { hostOf } from '../base-urls';
import { assertConsumerModel, assertConsumerUsable, needsConsumerTouch, touchConsumer } from '../consumers';
import { isPermanentCredentialError, providerCredential } from '../credentials';
import { embeddingCodecFor, readEmbeddingAsk } from '../embeddings';
import { minBalanceNanos, type Env } from '../env';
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
import { isModelNotServed } from '../models';
import { listingAnchor, quote, ZERO_AUDIO_USAGE } from '../pricing';
import { protocolFor } from '../protocols';
import { allowGasFronting } from '../rate-limit';
import { affinityHash, affinityKeyOf, pinnedProviderIdOf } from '../routing';
import { sessionIdFor } from '../sessions';
import { classifyUpstreamFailure, tripCredentialDecision, tripTransportDecision } from '../circuit';
import { dropProviderModel, forgetAffinity, recordProviderProxyStatus, resolveProvider, tripProviderCooldown, type ProviderChoice } from '../store';
import { sendUpstream } from '../tunnel';
import {
  failureHeaders,
  receiptHeaders,
  recordClientError,
  recordFailure,
  settleBill,
  upstreamOf,
  type Accounting,
} from './billing';

/**
 * 向量嵌入转发面：`POST /v1/embeddings`。
 *
 * 与聊天 / 图像 / 音频 / 搜索共用同一把消费者密钥、同一套选址、同一份 Gas 与 Token 账本：
 *   - 入口统一说 OpenAI Embeddings 形状（`{ model, input, dimensions?, encoding_format?, user? }`）；
 *   - 上游按协议自动分流：OpenAI 兼容协议直通 `{base}/embeddings`（百炼 / OpenCode Go 走各自
 *     兼容路径），Google Gemini 自动桥接到 `:embedContent` / `:batchEmbedContents`；
 *   - 计价按输入 token（`output = 0`），命中 `catalog/models.json` 官方指导价 × 挂牌倍率，
 *     自有上游自转自，跨账户走真实价值转移；
 *   - 已鉴权后的客户端 400 坏请求统一按全站口径结算 Gas，绝不污染上游主机统计。
 */
export const embeddingRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

type EmbeddingContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

embeddingRoutes.post('/embeddings', async (c: EmbeddingContext) => {
  const principal = c.get('principal');
  const address = principal.address;

  // 策略守卫（暂停 / 过期 / 预算耗尽）：入口第一件事，0 次 D1 读、0 次写库、0 次上游。
  assertConsumerUsable(c.env, principal);

  const requestId = uuidv7();
  const startedAt = Date.now();
  let model = '';
  let gas: GasMeter | undefined;
  let providerId: string | null = null;
  let providerUser: string | null = null;
  const traffic = new TrafficMeter();

  try {
    const rawBody = await c.req.text();
    traffic.addText(rawBody);
    const ask = readEmbeddingAsk(rawBody);
    model = ask.model;

    const affinity = affinityKeyOf(c.req.raw.headers);
    const pinnedProviderId = pinnedProviderIdOf(c.req.raw.headers);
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

    // 型号白名单：models_mode = 'all' 时 0 查询。
    await assertConsumerModel(c.env, principal, ask.model, gas);

    const trackConsumerBudget = principal.budgetNanos !== null;
    const pendingBudget = trackConsumerBudget ? GAS_CONSUMER_BUDGET_NANOS : 0;

    let consumerTouched = !needsConsumerTouch(principal.consumerLastUsedAt, Math.floor(startedAt / 1000));
    const pendingTouch = consumerTouched ? 0 : GAS_CONSUMER_TOUCH_NANOS;

    const MAX_ATTEMPTS = pinnedProviderId !== null ? 1 : 3;
    const excluded: string[] = [];
    type Refused =
      | { kind: 'upstream'; status: number; contentType: string; text: string; accounting: Accounting }
      | { kind: 'network'; errorCode: 'provider_proxy_unreachable' | 'provider_unreachable'; responseMessage: string; proxyStage?: string; accounting: Accounting }
      | { kind: 'credential'; message: string };
    let refused: Refused | null = null;
    const returnRefused = async (item: Refused): Promise<Response> => {
      if (item.kind === 'upstream') {
        traffic.addText(item.text);
        if (item.accounting.telemetry) item.accounting.telemetry.trafficBytes = traffic.total();
        const settled = await recordFailure(item.accounting, 'provider_error', item.status);
        return new Response(item.text, {
          status: item.status,
          headers: { 'Content-Type': item.contentType, ...failureHeaders(requestId, settled, upstreamOf(item.accounting)) },
        });
      }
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
          headers: { 'Content-Type': 'application/json; charset=UTF-8', ...failureHeaders(requestId, settled, upstreamOf(item.accounting)) },
        });
      }
      return c.json({ error: 'provider_credential_unavailable', message: item.message }, 502);
    };
    let choice: ProviderChoice;
    let attempt = 0;

    while (attempt < MAX_ATTEMPTS) {
      attempt += 1;
      try {
        choice = await resolveProvider(c.env, address, affinity, {
          model: ask.model,
          origin: new URL(c.req.url).origin,
          embedding: true,
          exclude: excluded,
          gas,
          pendingRequiredNanos: gas.forwardBaseNanos + pendingTouch + GAS_SETTLE_NANOS + pendingBudget,
          abortOnInsufficientBalance: attempt === 1,
          ownedOnly: gas.requiresOwnedRoute(),
          allowOwnProviders: principal.allowOwnProviders,
          allowMarket: principal.allowMarket,
          consumerMaxRateBps: principal.maxRateBps,
          providerId: pinnedProviderId,
        });
      } catch (error) {
        if (attempt > 1 && refused && error instanceof HttpError) return returnRefused(refused);
        throw error;
      }
      const provider = choice.provider;
      providerId = provider.id;
      providerUser = provider.address;

      if (choice.listingRateBps !== null && listingAnchor(ask.model, choice.listingRateBps) === null) {
        fail(409, 'model_not_priced', `型号 ${ask.model} 没有精确匹配的官方价，不能按公开挂牌倍率结算`);
      }

      // 闸门 A′：归属确定后复核入口阈值，确保余额不足绝不溢出到他人/公共池上游。
      if (!gas.canStart()) {
        if (attempt > 1 && refused) return returnRefused(refused);
        fail(
          402,
          'insufficient_balance',
          `余额不足：至少需要 ${gas.minBalanceNanos} 纳美元安全余额，当前 ${principal.balanceNanos}`,
        );
      }

      const profile = protocolFor(provider.protocol);
      if (profile.embedding === undefined) {
        fail(404, 'embedding_not_served', `${provider.protocol} 不支持向量嵌入`);
      }
      const codec = embeddingCodecFor(profile.embedding);
      const bridged = profile.embedding !== 'openai-embeddings';

      // 闸门 B：发往上游前校验余额能覆盖本次转发与结算写库。
      const pendingTransfer = choice.via !== 'owned' ? GAS_TOKEN_TRANSFER_NANOS : 0;
      const needed =
        (attempt === 1 ? gas.forwardBaseNanos : 0) +
        (consumerTouched ? 0 : GAS_CONSUMER_TOUCH_NANOS) +
        pendingTransfer +
        GAS_SETTLE_NANOS +
        pendingBudget;
      if (!gas.canAfford(needed)) {
        fail(
          402,
          'insufficient_balance',
          `余额不足：本次请求预计需要 ${gas.projectedTotal(needed)} 纳美元 Gas，当前 ${principal.balanceNanos}`,
        );
      }
      if (attempt === 1) gas.charge(gas.forwardBaseNanos);
      if (!consumerTouched) {
        await touchConsumer(c.env, principal.consumerId);
        gas.chargeD1Writes(D1_ROW_WRITES.consumer_touch);
        consumerTouched = true;
      }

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
        const decision = tripCredentialDecision(message, undefined, {
          permanent: isPermanentCredentialError(error),
        });
        const tripped = await tripProviderCooldown(c.env, provider.id, decision.cooldownUntil, decision.reason);
        if (tripped > 0) gas.chargeD1Writes(tripped);
        refused = { kind: 'credential', message };
        excluded.push(provider.id);
        if (attempt < MAX_ATTEMPTS) {
          if (affinity !== null) {
            const forgot = await forgetAffinity(c.env, address, affinityHash(address, affinity.value));
            if (forgot > 0) gas.chargeD1Writes(forgot);
          }
          continue;
        }
        return returnRefused(refused);
      }

      const extraHeaders: Record<string, string> = {};
      if (profile.session_header) {
        extraHeaders[profile.session_header] = sessionIdFor({
          address,
          headers: c.req.raw.headers,
          affinity,
          body: { input: ask.inputs },
          model: ask.model,
        });
      }

      const call = codec.encode(ask, profile.embeddingsPath());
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
        rate: null,
        listingRateBps: choice.listingRateBps,
        trackConsumerBudget,
        telemetry: {
          kind: 'embedding',
          dialect: profile.embedding,
          protocol: provider.protocol,
          via: choice.via,
          stream: false,
          bridged,
          sticky: choice.sticky,
          attempts: attempt,
        },
      };

      traffic.addText(call.body);
      let reply: Response;
      try {
        reply = await sendUpstream({
          env: c.env,
          address: provider.address,
          provider,
          url: `${profile.normalizeBaseUrl(provider.base_url)}${call.path}`,
          init: {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...profile.headers(providerKey),
              ...extraHeaders,
            },
            body: call.body,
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
        refused = {
          kind: 'network',
          errorCode: transport.errorCode,
          responseMessage: transport.responseMessage,
          ...(transport.proxyStage ? { proxyStage: transport.proxyStage } : {}),
          accounting,
        };
        excluded.push(provider.id);
        if (attempt < MAX_ATTEMPTS) {
          if (affinity !== null) {
            const forgot = await forgetAffinity(c.env, address, affinityHash(address, affinity.value));
            if (forgot > 0) gas.chargeD1Writes(forgot);
          }
          continue;
        }
        return returnRefused(refused);
      }

      if (provider.sealed_proxy !== '' && provider.proxy_status === 'error') {
        await recordProviderProxyStatus(c.env, provider.id, 'ok', null, nowSeconds());
      }

      if (!reply.ok) {
        const text = await reply.text();
        traffic.addText(text);
        const contentType = reply.headers.get('Content-Type') ?? 'application/json';
        refused = { kind: 'upstream', status: reply.status, contentType, text, accounting };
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
        const modelMissing = attempt === 1 && isModelNotServed(reply.status, text, ask.model);
        if (modelMissing) {
          const dropped = await dropProviderModel(c.env, provider.id, ask.model);
          if (dropped > 0) gas.chargeD1Writes(dropped);
        }
        if (attempt < MAX_ATTEMPTS && (circuit.trip || modelMissing)) {
          if (affinity !== null) {
            const forgot = await forgetAffinity(c.env, address, affinityHash(address, affinity.value));
            if (forgot > 0) gas.chargeD1Writes(forgot);
          }
          excluded.push(provider.id);
          continue;
        }
        return returnRefused(refused);
      }

      let answer;
      let upstreamInBytes = 0;
      try {
        const beforeIn = traffic.total();
        const measured = await readMeasuredResponse(reply, traffic);
        upstreamInBytes = traffic.total() - beforeIn;
        answer = await codec.read(measured, ask);
      } catch (error) {
        const readFailure = error instanceof HttpError ? error : null;
        if (readFailure === null) {
          logError('embedding_read_error', error, {
            request_id: requestId,
            provider_id: provider.id,
            host: accounting.host,
          });
        }
        const errBody = JSON.stringify({
          error: readFailure?.code ?? 'embedding_data_missing',
          message: readFailure?.message ?? '向量嵌入响应解析失败',
        });
        traffic.addText(errBody);
        if (accounting.telemetry) accounting.telemetry.trafficBytes = traffic.total();
        const settled = await recordFailure(accounting, readFailure?.code ?? 'embedding_data_missing', 502);
        return new Response(errBody, {
          status: 502,
          headers: { 'Content-Type': 'application/json; charset=UTF-8', ...failureHeaders(requestId, settled, upstreamOf(accounting)) },
        });
      }

      const anchor = choice.listingRateBps === null ? null : listingAnchor(ask.model, choice.listingRateBps);
      if (choice.listingRateBps !== null && anchor === null) {
        throw new Error(`公开挂牌型号 ${ask.model} 缺少精确匹配的官方价`);
      }
      // client_out 流量只需量级估算，直接复用上游响应体积 + norm 回执常数（O(1)，严禁重序列化高维向量数组）。
      traffic.add(upstreamInBytes + ESTIMATED_NORM_META_BYTES);
      if (accounting.telemetry) accounting.telemetry.trafficBytes = traffic.total();
      const tokenQuote = quote(ask.model, answer.usage, anchor);
      const meta = await settleBill(accounting, {
        status: 'ok',
        statusCode: reply.status,
        tokenNanos: tokenQuote.total_nanos,
        usage: answer.usage,
        audio: ZERO_AUDIO_USAGE,
      });

      return c.json(
        {
          object: 'list',
          data: answer.data.map((item) => ({
            object: 'embedding',
            index: item.index,
            embedding: item.embedding,
          })),
          model: answer.model,
          usage: {
            prompt_tokens: answer.usage.input,
            total_tokens: answer.usage.input,
          },
          cost_usd_nanos: meta.fee_nanos,
          norm: meta,
        },
        200,
        receiptHeaders(meta),
      );
    }
    if (refused) return returnRefused(refused);
    fail(502, 'provider_candidates_exhausted', '试过的上游都没跑通这次向量嵌入调用');
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) {
      return recordClientError({
        env: c.env,
        principal,
        requestId,
        startedAt,
        gas,
        kind: 'embedding',
        dialect: 'openai-embeddings',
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
