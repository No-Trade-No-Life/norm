import { Hono, type Context } from 'hono';
import type { Principal } from '../auth';
import { ESTIMATED_NORM_META_BYTES, TrafficMeter, utf8ByteLength, type RequestTelemetry } from '../analytics';
import { hostOf } from '../base-urls';
import { classifyUpstreamFailure, summarizeProxyError, tripNetworkDecision, tripProxyDecision } from '../circuit';
import { assertConsumerModel, assertConsumerUsable, needsConsumerTouch, touchConsumer } from '../consumers';
import { providerCredential } from '../credentials';
import { minBalanceNanos, type Env } from '../env';
import {
  ALLOW_OVERDRAFT,
  D1_ROW_WRITES,
  GAS_CONSUMER_BUDGET_NANOS,
  GAS_CONSUMER_TOUCH_NANOS,
  GAS_SETTLE_NANOS,
  GAS_TOKEN_TRANSFER_NANOS,
  GAS_VIDEO_JOB_WRITE_NANOS,
  GasMeter,
  gasFloorFor,
} from '../gas';
import { loadActiveGasRates } from '../gas-controller';
import { HttpError, fail } from '../http';
import { nowSeconds, uuidv7 } from '../ids';
import { logError } from '../log';
import { MAX_PRICE_RATE_BPS, ZERO_AUDIO_USAGE, quoteVideo } from '../pricing';
import { protocolFor } from '../protocols';
import { allowGasFronting } from '../rate-limit';
import { affinityKeyOf, pinnedProviderIdOf } from '../routing';
import {
  claimVideoJobSettlement,
  createVideoJob,
  findProviderById,
  findVideoJob,
  recordProviderProxyStatus,
  resolveProvider,
  tripProviderCooldown,
  updateVideoJobStatus,
} from '../store';
import { pixverseModelSpecOf } from '../pixverse';
import { readVideoAsk, videoCodecFor } from '../videos';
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
 * 异步视频转发面：`POST /v1/videos`（提交任务）与 `GET /v1/videos/:id`（轮询状态与终态结算）。
 *
 * 与聊天 / 音频 / 图像共用同一把消费者 Token、同一份余额与同一本账，差异集中在三点：
 *   1. 异步两段式生命周期：提交阶段只收本次请求的 Gas 并写入最小路由句柄（`video_jobs`），
 *      真正生成费用在轮询首次见到 `completed` 时通过 CAS 原子抢占（`WHERE settled = 0`）结清一次；
 *   2. 严格 ZDR：`video_jobs` 仅保留归属地址、上游绑定与计费秒数，绝不存 prompt、素材 URL 或输出视频 URL；
 *      对已完成的任务再次轮询仍直接向上游拿最新签名链接，但因 `settled = 1` 永不重复扣视频费；
 *   3. 审核未通过或生成失败不收视频费（仅收轮询 Gas），避免调用方为无效结果买单。
 */
export const videoRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

type VideoContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

const ZERO_TOKEN_USAGE = { input: 0, cached: 0, output: 0 };

videoRoutes.post('/videos', async (c: VideoContext) => {
  const principal = c.get('principal');
  const address = principal.address;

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
    const ask = readVideoAsk(rawBody);
    model = ask.model;

    // 视频没有兜底价：未收录型号或不支持的分辨率直接 400（外层结算 Gas），绝不打上游。
    const resolvedAudio = ask.generate_audio ?? pixverseModelSpecOf(ask.model)?.defaultAudio ?? false;
    const baseQuote = quoteVideo(ask.model, { resolution: ask.resolution, durationSeconds: ask.duration, generateAudio: resolvedAudio });
    if (baseQuote === null) {
      fail(
        400,
        'video_model_unpriced',
        `视频价目表里没有 ${ask.model}（${ask.resolution}）：视频生成必须先确认对应档位的每秒官方指导价`,
      );
    }

    const affinity = affinityKeyOf(c.req.raw.headers);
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
    if (!gas.canStart()) {
      fail(
        402,
        'insufficient_balance',
        gas.selfFrontingAllowed
          ? `余额不足：至少需要 ${gas.minBalanceNanos} 纳美元安全余额，当前 ${principal.balanceNanos}`
          : `余额不足且当前全站免费 Gas 垫付已达速率上限：至少需要 ${gas.minBalanceNanos} 纳美元余额（当前 ${principal.balanceNanos}），充值后可无限制调用`,
      );
    }

    await assertConsumerModel(c.env, principal, ask.model, gas);

    const trackConsumerBudget = principal.budgetNanos !== null;
    const pendingBudget = trackConsumerBudget ? GAS_CONSUMER_BUDGET_NANOS : 0;

    let consumerTouched = !needsConsumerTouch(principal.consumerLastUsedAt, Math.floor(startedAt / 1000));
    const pendingTouch = consumerTouched ? 0 : GAS_CONSUMER_TOUCH_NANOS;

    const choice = await resolveProvider(c.env, address, affinity, {
      model: ask.model,
      origin: new URL(c.req.url).origin,
      video: ask,
      gas,
      pendingRequiredNanos: pendingTouch + GAS_VIDEO_JOB_WRITE_NANOS + GAS_SETTLE_NANOS + pendingBudget,
      abortOnInsufficientBalance: true,
      ownedOnly: gas.requiresOwnedRoute(),
      allowOwnProviders: principal.allowOwnProviders,
      allowMarket: principal.allowMarket,
      consumerMaxRateBps: principal.maxRateBps,
      providerId: pinnedProviderIdOf(c.req.raw.headers),
    });
    const provider = choice.provider;
    providerId = provider.id;
    providerUser = provider.address;

    if (!gas.canStart()) {
      fail(
        402,
        'insufficient_balance',
        `余额不足：至少需要 ${gas.minBalanceNanos} 纳美元安全余额，当前 ${principal.balanceNanos}`,
      );
    }

    const profile = protocolFor(provider.protocol);
    if (profile.video === undefined) fail(404, 'video_not_served', `${provider.protocol} 没有视频生成能力`);
    const codec = videoCodecFor(profile.video);

    const submitGasNeed =
      gas.forwardBaseNanos + pendingTouch + GAS_VIDEO_JOB_WRITE_NANOS + GAS_SETTLE_NANOS + pendingBudget;
    if (!gas.canAfford(submitGasNeed)) {
      fail(
        402,
        'insufficient_balance',
        `余额不足：本次提交预计需要 ${gas.projectedTotal(submitGasNeed)} 纳美元 Gas，当前 ${principal.balanceNanos}`,
      );
    }

    // 保护市场卖方：走他人/公共池上游时，要求余额至少覆盖本次视频输出的基础预估费 + Gas，
    // 防止低余额账户在外部上游提交高额长视频后无力支付终态结算。
    if (!ALLOW_OVERDRAFT && choice.via !== 'owned') {
      const rateBps = choice.listingRateBps ?? MAX_PRICE_RATE_BPS;
      const estimatedQuote = quoteVideo(ask.model, { resolution: ask.resolution, durationSeconds: ask.duration, generateAudio: resolvedAudio }, rateBps);
      const minExternalNeeded = gas.projectedTotal(submitGasNeed) + (estimatedQuote?.nanos ?? 0);
      if (principal.balanceNanos < minExternalNeeded) {
        fail(
          402,
          'insufficient_balance',
          `余额不足：本次外部视频任务预估至少需要 ${minExternalNeeded} 纳美元（含输出视频基础费用与 Gas），当前 ${principal.balanceNanos}`,
        );
      }
    }

    gas.charge(gas.forwardBaseNanos);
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
      return c.json({ error: 'provider_credential_unavailable', message: (error as Error).message }, 502);
    }

    const telemetry: RequestTelemetry = {
      kind: 'video',
      dialect: 'videos-create',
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
      model: ask.model,
      rate: null,
      listingRateBps: choice.listingRateBps,
      trackConsumerBudget,
      telemetry,
    };

    const outcome = await codec.submit({
      env: c.env,
      address: provider.address,
      provider,
      apiKey: providerKey,
      ask,
      onTrafficBytes: (bytes) => traffic.add(bytes),
    });

    if (!outcome.ok) {
      if (outcome.kind === 'network') {
        const nowSec = nowSeconds();
        const decision = outcome.proxy ? tripProxyDecision(outcome.message, nowSec) : tripNetworkDecision(outcome.message, nowSec);
        const tripped = await tripProviderCooldown(
          c.env,
          provider.id,
          decision.cooldownUntil,
          decision.reason,
          outcome.proxy ? { error: summarizeProxyError(outcome.message), checkedAt: nowSec } : undefined,
        );
        if (tripped > 0) gas.chargeD1Writes(tripped);
      } else {
        if (provider.sealed_proxy !== '' && provider.proxy_status === 'error') {
          await recordProviderProxyStatus(c.env, provider.id, 'ok', null, nowSeconds());
        }
        const circuit = classifyUpstreamFailure({
          status: outcome.status,
          body: outcome.message,
          headers: new Headers(),
          protocol: provider.protocol,
        });
        if (circuit.trip) {
          const tripped = await tripProviderCooldown(c.env, provider.id, circuit.cooldownUntil, circuit.reason);
          if (tripped > 0) gas.chargeD1Writes(tripped);
        }
      }
      const errBody = JSON.stringify({
        error: outcome.code,
        ...(outcome.proxyStage ? { proxy_stage: outcome.proxyStage } : {}),
        message: outcome.message,
      });
      traffic.addText(errBody);
      telemetry.trafficBytes = traffic.total();
      const settled = await recordFailure(
        accounting,
        outcome.kind === 'network' ? 'network_error' : 'provider_error',
        outcome.status,
      );
      return new Response(errBody, {
        status: outcome.status,
        headers: { 'Content-Type': 'application/json; charset=UTF-8', ...failureHeaders(requestId, settled, upstreamOf(accounting)) },
      });
    }

    const now = nowSeconds();
    if (provider.sealed_proxy !== '' && provider.proxy_status === 'error') {
      await recordProviderProxyStatus(c.env, provider.id, 'ok', null, now);
    }
    const jobId = `vid_${uuidv7()}`;
    const billableSeconds = ask.duration + outcome.inputVideoSeconds;

    await createVideoJob(
      c.env,
      {
        address,
        job_id: jobId,
        consumer_id: principal.consumerId,
        provider_id: provider.id,
        provider_user: provider.address,
        protocol: provider.protocol,
        via: choice.via,
        listing_rate_bps: choice.listingRateBps,
        model: ask.model,
        upstream_job_id: outcome.upstreamJobId,
        resolution: ask.resolution,
        aspect_ratio: ask.aspect_ratio,
        duration_seconds: ask.duration,
        input_video_seconds: outcome.inputVideoSeconds,
        billable_seconds: billableSeconds,
        generate_audio: resolvedAudio ? 1 : 0,
        status: 'pending',
        created_at: now,
        updated_at: now,
      },
      gas,
    );

    traffic.add(utf8ByteLength(JSON.stringify({ id: jobId, object: 'video', model: ask.model, status: 'pending', created_at: now, updated_at: now, duration: ask.duration, resolution: ask.resolution, aspect_ratio: ask.aspect_ratio, input_video_seconds: outcome.inputVideoSeconds, billable_seconds: billableSeconds, polling_url: `/v1/videos/${jobId}`, urls: [], error: null, settled: false })) + ESTIMATED_NORM_META_BYTES);
    telemetry.trafficBytes = traffic.total();
    const meta = await settleBill(accounting, {
      status: 'ok',
      statusCode: 202,
      tokenNanos: 0,
      usage: ZERO_TOKEN_USAGE,
      audio: ZERO_AUDIO_USAGE,
    });

    return c.json(
      {
        id: jobId,
        object: 'video',
        model: ask.model,
        status: 'pending',
        created_at: now,
        updated_at: now,
        duration: ask.duration,
        resolution: ask.resolution,
        aspect_ratio: ask.aspect_ratio,
        input_video_seconds: outcome.inputVideoSeconds,
        billable_seconds: billableSeconds,
        polling_url: `/v1/videos/${jobId}`,
        urls: [],
        error: null,
        settled: false,
        cost_usd_nanos: meta.fee_nanos,
        norm: meta,
      },
      202,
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
        kind: 'video',
        dialect: 'videos-create',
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

videoRoutes.get('/videos/:id', async (c: VideoContext) => {
  const principal = c.get('principal');
  const address = principal.address;

  assertConsumerUsable(c.env, principal);

  const jobId = (c.req.param('id') ?? '').trim();
  if (jobId === '') fail(400, 'video_job_id_invalid', '任务 ID 不能为空');

  const requestId = uuidv7();
  const startedAt = Date.now();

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

  const job = await findVideoJob(c.env, address, jobId, gas);
  if (job === null) {
    fail(404, 'video_job_not_found', `未找到视频任务：${jobId}`);
  }

  gas.pinSelfHosted(job.provider_user === address);
  if (!gas.canStart()) {
    fail(
      402,
      'insufficient_balance',
      `余额不足：至少需要 ${gas.minBalanceNanos} 纳美元安全余额，当前 ${principal.balanceNanos}`,
    );
  }

  const trackConsumerBudget = principal.budgetNanos !== null;
  const pendingBudget = trackConsumerBudget ? GAS_CONSUMER_BUDGET_NANOS : 0;
  let consumerTouched = !needsConsumerTouch(principal.consumerLastUsedAt, Math.floor(startedAt / 1000));
  const pendingTouch = consumerTouched ? 0 : GAS_CONSUMER_TOUCH_NANOS;
  const pendingTransfer = job.via !== 'owned' && job.settled === 0 ? GAS_TOKEN_TRANSFER_NANOS : 0;
  const pendingJobWrite = job.settled === 0 ? GAS_VIDEO_JOB_WRITE_NANOS : 0;

  const pollGasNeed =
    gas.forwardBaseNanos + pendingTouch + pendingJobWrite + pendingTransfer + GAS_SETTLE_NANOS + pendingBudget;
  if (!gas.canAfford(pollGasNeed)) {
    fail(
      402,
      'insufficient_balance',
      `余额不足：本次轮询预计需要 ${gas.projectedTotal(pollGasNeed)} 纳美元 Gas，当前 ${principal.balanceNanos}`,
    );
  }

  // 非完成终态（failed / cancelled / expired）直接返回终态快照，不再消耗上游配额。
  if (job.status === 'failed' || job.status === 'cancelled' || job.status === 'expired') {
    if (!consumerTouched) {
      await touchConsumer(c.env, principal.consumerId);
      gas.chargeD1Writes(D1_ROW_WRITES.consumer_touch);
      consumerTouched = true;
    }
    const accounting: Accounting = {
      env: c.env,
      address,
      providerId: job.provider_id,
      providerUser: job.provider_user,
      consumerUser: principal.consumerId ? address : null,
      pool: job.via !== 'owned',
      consumerId: principal.consumerId,
      baseUrl: '',
      requestId,
      startedAt,
      gas,
      host: '',
      model: job.model,
      rate: null,
      listingRateBps: job.listing_rate_bps,
      trackConsumerBudget,
      telemetry: {
        kind: 'video',
        dialect: 'videos-poll',
        protocol: job.protocol,
        via: job.via,
        stream: false,
        bridged: false,
        sticky: true,
        attempts: 0,
        trafficBytes: utf8ByteLength(JSON.stringify({ id: job.job_id, object: 'video', model: job.model, status: job.status, created_at: job.created_at, updated_at: job.updated_at, duration: job.duration_seconds, resolution: job.resolution, aspect_ratio: job.aspect_ratio, input_video_seconds: job.input_video_seconds, billable_seconds: job.billable_seconds, urls: [], error: { code: `video_${job.status}`, message: `视频任务已终止（${job.status}）` }, settled: job.settled === 1 })) + ESTIMATED_NORM_META_BYTES,
      },
    };
    const meta = await settleBill(accounting, {
      status: 'ok',
      statusCode: 200,
      tokenNanos: 0,
      usage: ZERO_TOKEN_USAGE,
      audio: ZERO_AUDIO_USAGE,
    });
    return c.json(
      {
        id: job.job_id,
        object: 'video',
        model: job.model,
        status: job.status,
        created_at: job.created_at,
        updated_at: job.updated_at,
        duration: job.duration_seconds,
        resolution: job.resolution,
        aspect_ratio: job.aspect_ratio,
        input_video_seconds: job.input_video_seconds,
        billable_seconds: job.billable_seconds,
        urls: [],
        error: { code: `video_${job.status}`, message: `视频任务已终止（${job.status}）` },
        settled: job.settled === 1,
        cost_usd_nanos: meta.fee_nanos,
        norm: meta,
      },
      200,
      receiptHeaders(meta),
    );
  }

  const provider = await findProviderById(c.env, job.provider_id, gas);
  if (provider === null) {
    fail(410, 'provider_revoked', '提交该视频任务的上游提供商已被撤销，无法继续轮询');
  }
  const profile = protocolFor(provider.protocol);
  if (profile.video === undefined) fail(404, 'video_not_served', `${provider.protocol} 没有视频生成能力`);
  const codec = videoCodecFor(profile.video);

  gas.charge(gas.forwardBaseNanos);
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
    return c.json({ error: 'provider_credential_unavailable', message: (error as Error).message }, 502);
  }

  const accounting: Accounting = {
    env: c.env,
    address,
    providerId: provider.id,
    providerUser: provider.address,
    consumerUser: principal.consumerId ? address : null,
    pool: job.via !== 'owned',
    consumerId: principal.consumerId,
    baseUrl: provider.base_url,
    requestId,
    startedAt,
    gas,
    host: hostOf(provider.base_url),
    model: job.model,
    rate: null,
    listingRateBps: job.listing_rate_bps,
    trackConsumerBudget,
    telemetry: {
      kind: 'video',
      dialect: 'videos-poll',
      protocol: provider.protocol,
      via: job.via,
      stream: false,
      bridged: false,
      sticky: true,
      attempts: 1,
    },
  };

  const pollTraffic = new TrafficMeter();
  const poll = await codec.poll({
    env: c.env,
    address: provider.address,
    provider,
    apiKey: providerKey,
    upstreamJobId: job.upstream_job_id,
    onTrafficBytes: (bytes) => pollTraffic.add(bytes),
  });

  if (!poll.ok) {
    const errBody = JSON.stringify({ error: poll.code, message: poll.message });
    pollTraffic.addText(errBody);
    if (accounting.telemetry) accounting.telemetry.trafficBytes = pollTraffic.total();
    const settled = await recordFailure(
      accounting,
      poll.kind === 'network' ? 'network_error' : 'provider_error',
      poll.status,
    );
    return new Response(errBody, {
      status: poll.status,
      headers: { 'Content-Type': 'application/json; charset=UTF-8', ...failureHeaders(requestId, settled, upstreamOf(accounting)) },
    });
  }

  const now = nowSeconds();
  let tokenNanos = 0;
  let settledNow = job.settled === 1;

  if (poll.status === 'completed') {
    if (job.settled === 0) {
      const won = await claimVideoJobSettlement(c.env, address, job.job_id, now, gas);
      settledNow = true;
      if (won) {
        const rateBps = job.listing_rate_bps ?? MAX_PRICE_RATE_BPS;
        const videoQuote = quoteVideo(
          job.model,
          {
            resolution: job.resolution,
            durationSeconds: job.duration_seconds,
            inputVideoSeconds: job.input_video_seconds,
            generateAudio: job.generate_audio === 1,
          },
          rateBps,
        );
        tokenNanos = videoQuote?.nanos ?? 0;
      }
    }
  } else if (job.settled === 0 && poll.status !== job.status) {
    await updateVideoJobStatus(c.env, address, job.job_id, poll.status, now, gas);
  }

  pollTraffic.add(utf8ByteLength(JSON.stringify({ id: job.job_id, object: 'video', model: job.model, status: poll.status, created_at: job.created_at, updated_at: now, duration: job.duration_seconds, resolution: job.resolution, aspect_ratio: job.aspect_ratio, input_video_seconds: job.input_video_seconds, billable_seconds: job.billable_seconds, urls: poll.urls, error: poll.error, settled: settledNow })) + ESTIMATED_NORM_META_BYTES);
  if (accounting.telemetry) accounting.telemetry.trafficBytes = pollTraffic.total();
  const meta = await settleBill(accounting, {
    status: 'ok',
    statusCode: 200,
    tokenNanos,
    usage: ZERO_TOKEN_USAGE,
    audio: ZERO_AUDIO_USAGE,
  });

  return c.json(
    {
      id: job.job_id,
      object: 'video',
      model: job.model,
      status: poll.status,
      created_at: job.created_at,
      updated_at: now,
      duration: job.duration_seconds,
      resolution: job.resolution,
      aspect_ratio: job.aspect_ratio,
      input_video_seconds: job.input_video_seconds,
      billable_seconds: job.billable_seconds,
      urls: poll.urls,
      error: poll.error,
      settled: settledNow,
      cost_usd_nanos: meta.fee_nanos,
      norm: meta,
    },
    200,
    receiptHeaders(meta),
  );
});
