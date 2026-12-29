import { Hono, type Context } from 'hono';
import type { Principal } from '../auth';
import { hostOf } from '../base-urls';
import { isDecisionModel } from '../decisions';
import { isEmbeddingModel } from '../embeddings';
import type { Env } from '../env';
import {
  FINGERPRINT_SUITE_VERSION,
  SYS_PROBE_PROMPT,
  classifyHiddenSystemPrompt,
  computeOverallStatus,
  evaluateIntegerVerdict,
  excerpt,
  generateCodeProbe,
  generateCountProbe,
  listPublicFingerprints,
  parseChatProbeJson,
  parseChatProbeSse,
  upsertPublicFingerprint,
  type CntProbeResult,
  type CodeProbeResult,
  type FingerprintRecord,
  type FingerprintSummary,
  type ParsedChatProbe,
  type SysProbeResult,
} from '../fingerprints';
import { fail } from '../http';
import { nowSeconds } from '../ids';
import { protocolFor, type Protocol } from '../protocols';
import { isSearchModel } from '../search';
import { isVideoModel } from '../videos';
import { relayChatForFingerprint } from './relay';

type RelayContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

/**
 * 公开只读接口：`GET /api/v1/fingerprints`（匿名可读，可选 `?model=<id>`）。
 * 仅返回当前仍在公开市场活跃上架的卖单缓存。
 */
export const fingerprintPublicRoutes = new Hono<{ Bindings: Env }>();

fingerprintPublicRoutes.get('/', async (c) => {
  const model = c.req.query('model');
  const items = await listPublicFingerprints(c.env, model);
  return c.json(
    {
      suite_version: FINGERPRINT_SUITE_VERSION,
      items,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

/**
 * 转发面探针触发接口：`POST /v1/fingerprints/run`（消费者密钥鉴权，费用实扣发起者）。
 */
export const fingerprintRelayRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

type TargetProviderRow = {
  id: string;
  address: string;
  base_url: string;
  protocol: Protocol;
  is_public: number | null;
  price_rate_bps: number | null;
};

async function runSingleChatProbe(
  c: RelayContext,
  providerId: string,
  payload: Record<string, unknown>,
  streamOnly: boolean,
): Promise<{ status: number; latencyMs: number; parsed: ParsedChatProbe | null; errorText?: string; costNanos: number }> {
  const started = Date.now();
  const body = streamOnly ? { ...payload, stream: true } : { ...payload, stream: false };
  const res = await relayChatForFingerprint(c, {
    bodyText: JSON.stringify(body),
    providerId,
    skipTrustedHostCheck: true,
  });
  const latencyMs = Math.max(0, Date.now() - started);
  const feeHeader = Number(res.headers.get('X-Norm-Fee-Nanos') ?? 0);
  const fallbackCost = Number.isFinite(feeHeader) && feeHeader > 0 ? Math.trunc(feeHeader) : 0;

  if (!res.ok) {
    const rawErr = await res.text().catch(() => '');
    return {
      status: res.status,
      latencyMs,
      parsed: null,
      errorText: excerpt(rawErr || `HTTP ${res.status}`, 160),
      costNanos: fallbackCost,
    };
  }

  const contentType = res.headers.get('Content-Type') ?? '';
  if (streamOnly || contentType.includes('text/event-stream')) {
    const sse = await res.text();
    const parsed = parseChatProbeSse(sse, res.headers);
    return { status: res.status, latencyMs, parsed, costNanos: parsed.costNanos };
  }

  const json = (await res.json()) as Record<string, unknown>;
  const parsed = parseChatProbeJson(json, res.headers);
  return { status: res.status, latencyMs, parsed, costNanos: parsed.costNanos };
}

fingerprintRelayRoutes.post('/fingerprints/run', async (c) => {
  const principal = c.get('principal');

  let body: Record<string, unknown>;
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail(400, 'body_invalid', '请求体必须是 JSON 对象');
    }
    body = parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && error.name === 'HttpError') throw error;
    fail(400, 'body_invalid', '请求体必须是合法 JSON');
  }

  const model = typeof body.model === 'string' ? body.model.trim() : '';
  const providerId = typeof body.provider_id === 'string' ? body.provider_id.trim() : '';
  if (!model) fail(400, 'model_required', '请提供要探测的模型名称（model）');
  if (!providerId) fail(400, 'provider_id_required', '请提供要探测的上游 ID（provider_id）');

  if (isSearchModel(model)) fail(400, 'model_is_search', `${model} 是搜索模型，不支持聊天指纹探针`);
  if (isDecisionModel(model)) fail(400, 'model_is_decision', `${model} 是决策模型，不支持聊天指纹探针`);
  if (isEmbeddingModel(model)) fail(400, 'model_is_embedding', `${model} 是向量嵌入模型，不支持聊天指纹探针`);
  if (isVideoModel(model)) fail(400, 'model_is_video', `${model} 是视频模型，不支持聊天指纹探针`);

  // 确认目标上游对当前发起者可见（公开上架卖单或自有上游），并获取归属与公开标志。
  const target = await c.env.DB.prepare(
    `SELECT p.id, p.address, p.base_url, p.protocol,
            m.is_public, m.price_rate_bps
       FROM providers p
       LEFT JOIN provider_models m ON m.provider_id = p.id AND m.model = ?
      WHERE p.id = ?
        AND p.revoked_at IS NULL
        AND p.enabled = 1
        AND (p.address = ? OR m.is_public = 1)`,
  )
    .bind(model, providerId, principal.address)
    .first<TargetProviderRow>();

  if (!target) {
    fail(404, 'provider_not_found', `指定的上游 ${providerId} 不存在、未启用，或未对当前请求公开提供型号 ${model}`);
  }

  const streamOnly = protocolFor(target.protocol).stream_only === true;
  const cntSpec = generateCountProbe();
  const codeSpec = generateCodeProbe();

  // 3 道合成探针并行执行，压缩单次探测延迟到 3–6 秒，避免 Worker 超时。
  const [sysProbe, cntProbe, codeProbe] = await Promise.all([
    // 1. sys_probe：优先带 logprobs: true, top_logprobs: 5；上游 400 自动回退不带 logprobs
    (async (): Promise<SysProbeResult> => {
      const basePayload = {
        model,
        temperature: 0,
        max_tokens: 128,
        messages: [{ role: 'user', content: SYS_PROBE_PROMPT }],
      };
      let first = await runSingleChatProbe(
        c,
        providerId,
        { ...basePayload, logprobs: true, top_logprobs: 5 },
        streamOnly,
      );
      let totalCost = first.costNanos;
      let totalLatency = first.latencyMs;

      if (first.status === 400) {
        const retry = await runSingleChatProbe(c, providerId, basePayload, streamOnly);
        totalCost += retry.costNanos;
        totalLatency = retry.latencyMs;
        first = retry;
      }

      if (first.status !== 200 || !first.parsed) {
        return {
          status_code: first.status,
          latency_ms: totalLatency,
          cost_nanos: totalCost,
          prompt_tokens: null,
          completion_tokens: null,
          hidden_system_prompt: 'other',
          answer_excerpt: '',
          logprobs_supported: false,
          logprobs_top: [],
          has_reasoning: false,
          error: first.errorText ?? `HTTP ${first.status}`,
        };
      }

      return {
        status_code: first.status,
        latency_ms: totalLatency,
        cost_nanos: totalCost,
        prompt_tokens: first.parsed.promptTokens,
        completion_tokens: first.parsed.completionTokens,
        hidden_system_prompt: classifyHiddenSystemPrompt(first.parsed.text),
        answer_excerpt: excerpt(first.parsed.text),
        logprobs_supported: first.parsed.logprobsTop.length > 0,
        logprobs_top: first.parsed.logprobsTop,
        has_reasoning: first.parsed.hasReasoning,
      };
    })(),

    // 2. cnt_probe：动态随机变异词字符计数
    (async (): Promise<CntProbeResult> => {
      const res = await runSingleChatProbe(
        c,
        providerId,
        {
          model,
          temperature: 0,
          max_tokens: 256,
          messages: [{ role: 'user', content: cntSpec.prompt }],
        },
        streamOnly,
      );
      if (res.status !== 200 || !res.parsed) {
        return {
          status_code: res.status,
          latency_ms: res.latencyMs,
          cost_nanos: res.costNanos,
          prompt_tokens: null,
          completion_tokens: null,
          word: cntSpec.word,
          target_char: cntSpec.targetChar,
          expected: cntSpec.expected,
          parsed: null,
          verdict: 'error',
          answer_excerpt: '',
          has_reasoning: false,
          error: res.errorText ?? `HTTP ${res.status}`,
        };
      }
      const { verdict, parsed } = evaluateIntegerVerdict(res.status, res.parsed.text, cntSpec.expected);
      return {
        status_code: res.status,
        latency_ms: res.latencyMs,
        cost_nanos: res.costNanos,
        prompt_tokens: res.parsed.promptTokens,
        completion_tokens: res.parsed.completionTokens,
        word: cntSpec.word,
        target_char: cntSpec.targetChar,
        expected: cntSpec.expected,
        parsed,
        verdict,
        answer_excerpt: excerpt(res.parsed.text),
        has_reasoning: res.parsed.hasReasoning,
      };
    })(),

    // 3. code_probe：动态随机 Python 推导式求值
    (async (): Promise<CodeProbeResult> => {
      const res = await runSingleChatProbe(
        c,
        providerId,
        {
          model,
          temperature: 0,
          max_tokens: 256,
          messages: [{ role: 'user', content: codeSpec.prompt }],
        },
        streamOnly,
      );
      if (res.status !== 200 || !res.parsed) {
        return {
          status_code: res.status,
          latency_ms: res.latencyMs,
          cost_nanos: res.costNanos,
          prompt_tokens: null,
          completion_tokens: null,
          expression: codeSpec.expression,
          expected: codeSpec.expected,
          parsed: null,
          verdict: 'error',
          answer_excerpt: '',
          has_reasoning: false,
          error: res.errorText ?? `HTTP ${res.status}`,
        };
      }
      const { verdict, parsed } = evaluateIntegerVerdict(res.status, res.parsed.text, codeSpec.expected);
      return {
        status_code: res.status,
        latency_ms: res.latencyMs,
        cost_nanos: res.costNanos,
        prompt_tokens: res.parsed.promptTokens,
        completion_tokens: res.parsed.completionTokens,
        expression: codeSpec.expression,
        expected: codeSpec.expected,
        parsed,
        verdict,
        answer_excerpt: excerpt(res.parsed.text),
        has_reasoning: res.parsed.hasReasoning,
      };
    })(),
  ]);

  const summary: FingerprintSummary = {
    suite_version: FINGERPRINT_SUITE_VERSION,
    sys_probe: sysProbe,
    cnt_probe: cntProbe,
    code_probe: codeProbe,
  };

  const status = computeOverallStatus(summary);
  const costNanos = sysProbe.cost_nanos + cntProbe.cost_nanos + codeProbe.cost_nanos;
  const latencyMs = Math.round((sysProbe.latency_ms + cntProbe.latency_ms + codeProbe.latency_ms) / 3);
  const probedAt = nowSeconds();
  const host = hostOf(target.base_url);
  const isPublicListing = target.is_public === 1;

  const record: FingerprintRecord = {
    model,
    provider_id: providerId,
    host,
    protocol: target.protocol,
    suite_version: FINGERPRINT_SUITE_VERSION,
    probed_at: probedAt,
    probed_by: principal.address,
    status,
    cost_nanos: costNanos,
    latency_ms: latencyMs,
    summary,
    price_rate_bps: isPublicListing ? (target.price_rate_bps ?? 10_000) : null,
  };

  // 公开上架卖单结果写入/覆盖全站共享缓存；私有未上架上游绝不写入公开缓存表。
  if (isPublicListing) {
    await upsertPublicFingerprint(c.env, record);
  }

  return c.json(
    {
      cached: isPublicListing,
      scope: isPublicListing ? 'public' : 'private',
      item: record,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});
