/**
 * 异步视频生成转发方言层（`/v1/videos` 与 `/v1/videos/:id`）。
 *
 * 对外采用 2026 行业最大公约数形状（对齐 OpenRouter Videos API）：
 *   - `POST /v1/videos`：单入口覆盖文生视频（T2V）、图生视频（I2V）、首尾帧（FLF）与
 *     多模态参考融合（Fusion / Omni），立即返回 `202 Accepted` 与任务句柄；
 *   - `GET /v1/videos/:id`：按任务 ID 轮询原上游，终态完成时返回 `urls` 并幂等结算费用。
 *
 * 对内按 `VideoDialect` 分派厂商编解码，与 `audio.ts` / `images.ts` / `embeddings.ts` 保持同一纪律：
 * 协议表只声明方言名（`ProtocolProfile.video`），所有翻译逻辑只活在这一份文件里。
 */
import type { ModelInfo } from './codecs';
import { bodyByteLength, utf8ByteLength } from './analytics';
import type { Env } from './env';
import { catalogFor } from './catalog';
import { fail } from './http';
import {
  PIXVERSE_FUSION_GENERATE_PATH,
  PIXVERSE_IMAGE_UPLOAD_PATH,
  PIXVERSE_IMG_GENERATE_PATH,
  PIXVERSE_MEDIA_UPLOAD_PATH,
  PIXVERSE_TEXT_GENERATE_PATH,
  PIXVERSE_TRANSITION_GENERATE_PATH,
  pixverseCatalogModels,
  pixverseHeaders,
  pixverseModelSpecOf,
  pixverseResultPath,
  unwrapPixVerseEnvelope,
} from './pixverse';
import { videoRateFor } from './pricing';
import {
  SAND_AI_ARK_TASKS_PATH,
  SAND_AI_ASPECT_RATIOS,
  extractSandAiError,
  sandAiArkTaskPath,
  sandAiCatalogModels,
  sandAiModelSpecOf,
  type SandAiRegion,
} from './sand-ai';
import { isProxyTunnelError, sendUpstream, type ProxyFailureStage } from './tunnel';

/** 支持的视频上游方言名。 */
export type VideoDialect = 'pixverse-native' | 'sand-ai-ark' | 'sand-ai-cn-ark';

/** 统一输出分辨率档位（小写）。 */
export const VIDEO_RESOLUTIONS = ['480p', '720p', '1080p', '2k'] as const;
export type VideoResolution = (typeof VIDEO_RESOLUTIONS)[number];

/** 统一输出宽高比枚举。 */
export const VIDEO_ASPECT_RATIOS = ['auto', '16:9', '9:16', '4:3', '3:4', '1:1', '2:3', '3:2', '21:9'] as const;
export type VideoAspectRatio = (typeof VIDEO_ASPECT_RATIOS)[number];

/** 统一异步任务生命周期状态（前 2 个非终态，后 4 个终态）。 */
export type VideoJobStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'expired';

export const TERMINAL_VIDEO_STATUSES: ReadonlySet<VideoJobStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
  'expired',
]);

export type VideoFrameImage = {
  frame_type: 'first_frame' | 'last_frame';
  url: string;
};

export type VideoInputReference = {
  type: 'image' | 'video' | 'audio';
  url: string;
  /** 提示词里用 `@name` 绑定的引用名（不含 `@`）。 */
  name: string;
};

/** 规范化后的下游视频生成请求。 */
export type VideoAsk = {
  model: string;
  prompt: string;
  duration: number;
  resolution: VideoResolution;
  aspect_ratio: VideoAspectRatio | null;
  generate_audio: boolean | null;
  seed: number | null;
  frame_images: VideoFrameImage[];
  input_references: VideoInputReference[];
};

export type VideoUpstreamTarget = {
  id: string;
  proxy_id?: string | null;
  base_url: string;
  sealed_proxy: string;
};

export type VideoSubmitContext = {
  env: Env;
  address: string;
  provider: VideoUpstreamTarget;
  apiKey: string;
  ask: VideoAsk;
  onTrafficBytes?: (bytes: number) => void;
};

export type VideoSubmitOutcome =
  | {
      ok: true;
      upstreamJobId: string;
      /** 参考视频计费秒数（PixVerse V7 规则：所有参考视频实际时长之和向上取整一次）。 */
      inputVideoSeconds: number;
      /** 上游创建响应预估的 Credits（仅供核对日志，不作最终账本替代）。 */
      upstreamCredits: number | null;
    }
  | {
      ok: false;
      kind: 'upstream' | 'network';
      status: number;
      code: string;
      message: string;
      retryable: boolean;
      proxy?: boolean;
      proxyStage?: ProxyFailureStage;
    };

export type VideoPollContext = {
  env: Env;
  address: string;
  provider: VideoUpstreamTarget;
  apiKey: string;
  upstreamJobId: string;
  onTrafficBytes?: (bytes: number) => void;
};

export type VideoPollOutcome =
  | {
      ok: true;
      status: VideoJobStatus;
      urls: string[];
      error: { code: string; message: string } | null;
      /** 上游终态回传的实际计费用量（如 Sand.AI 的 output_video_duration / input_video_duration）。 */
      usage?: {
        outputVideoSeconds?: number;
        inputVideoSeconds?: number;
      };
    }
  | {
      ok: false;
      kind: 'upstream' | 'network';
      status: number;
      code: string;
      message: string;
    };

export type VideoCodec = {
  dialect: VideoDialect;
  serves: (ask: VideoAsk) => boolean;
  catalog: () => ModelInfo[];
  submit: (ctx: VideoSubmitContext) => Promise<VideoSubmitOutcome>;
  poll: (ctx: VideoPollContext) => Promise<VideoPollOutcome>;
};

/** 根据模型资料目录判断型号是否为视频模型（用于聊天入口守门）。 */
export function isVideoModel(model: string): boolean {
  const entry = catalogFor(model);
  return entry?.kind === 'video';
}

/** 型号的默认同步音频开关（供请求省略 `generate_audio` 时统一解析）。 */
export function defaultVideoAudio(model: string): boolean {
  return pixverseModelSpecOf(model)?.defaultAudio ?? sandAiModelSpecOf(model)?.defaultAudio ?? false;
}

/** 型号在调用方省略 `resolution` 时的默认档位：优先 `720p`，不支持时取该型号支持的最高常规档（如 MAGI-2 为 `1080p`）。 */
export function defaultVideoResolution(model: string): VideoResolution {
  const rate = videoRateFor(model);
  if (rate === null || rate.nanos['720p'] !== undefined) return '720p';
  for (const candidate of ['1080p', '720p', '480p', '2k'] as const) {
    if (rate.nanos[candidate] !== undefined) return candidate;
  }
  return '720p';
}

const SIZE_TO_RES_RATIO: Record<string, { resolution: VideoResolution; aspect_ratio: VideoAspectRatio }> = {
  '854x480': { resolution: '480p', aspect_ratio: '16:9' },
  '480x854': { resolution: '480p', aspect_ratio: '9:16' },
  '480x480': { resolution: '480p', aspect_ratio: '1:1' },
  '1280x720': { resolution: '720p', aspect_ratio: '16:9' },
  '720x1280': { resolution: '720p', aspect_ratio: '9:16' },
  '720x720': { resolution: '720p', aspect_ratio: '1:1' },
  '1920x1080': { resolution: '1080p', aspect_ratio: '16:9' },
  '1080x1920': { resolution: '1080p', aspect_ratio: '9:16' },
  '1080x1080': { resolution: '1080p', aspect_ratio: '1:1' },
  '1792x1024': { resolution: '1080p', aspect_ratio: '16:9' },
  '1024x1792': { resolution: '1080p', aspect_ratio: '9:16' },
  '2560x1440': { resolution: '2k', aspect_ratio: '16:9' },
  '1440x2560': { resolution: '2k', aspect_ratio: '9:16' },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readHttpUrl(where: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(400, 'video_asset_url_invalid', `${where} 必须是非空的 HTTP(S) URL`);
  }
  const url = value.trim();
  if (url.length > 2048) {
    fail(400, 'video_asset_url_invalid', `${where} 长度不能超过 2048 字符`);
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail(400, 'video_asset_url_invalid', `${where} 不是合法 URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(400, 'video_asset_url_invalid', `${where} 只支持 http:// 或 https:// 公网 URL`);
  }
  return url;
}

function parseResolution(raw: unknown): VideoResolution | null {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  return (VIDEO_RESOLUTIONS as readonly string[]).includes(lower) ? (lower as VideoResolution) : null;
}

function parseAspectRatio(raw: unknown): VideoAspectRatio | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return (VIDEO_ASPECT_RATIOS as readonly string[]).includes(trimmed) ? (trimmed as VideoAspectRatio) : null;
}

function parseFrameImages(body: Record<string, unknown>): VideoFrameImage[] {
  const frames: VideoFrameImage[] = [];
  if (body.frame_images !== undefined) {
    if (!Array.isArray(body.frame_images)) {
      fail(400, 'frame_images_invalid', 'frame_images 必须是数组');
    }
    for (let i = 0; i < body.frame_images.length; i++) {
      const item = body.frame_images[i];
      if (!isRecord(item)) fail(400, 'frame_images_invalid', `frame_images[${i}] 必须是对象`);
      const frameType = typeof item.frame_type === 'string' ? item.frame_type.trim() : 'first_frame';
      if (frameType !== 'first_frame' && frameType !== 'last_frame') {
        fail(400, 'frame_images_invalid', `frame_images[${i}].frame_type 只能是 first_frame 或 last_frame`);
      }
      const nestedUrl = isRecord(item.image_url) ? item.image_url.url : item.image_url;
      const url = readHttpUrl(`frame_images[${i}].url`, item.url ?? nestedUrl);
      frames.push({ frame_type: frameType, url });
    }
  } else if (body.image_url !== undefined || body.input_reference !== undefined) {
    // 兼容单图简写：`image_url: "https://..."` 或 OpenAI 兼容的 `input_reference: { image_url }`
    const rawRef = body.image_url ?? body.input_reference;
    const rawUrl = isRecord(rawRef) ? (rawRef.image_url ?? rawRef.url) : rawRef;
    if (rawUrl !== undefined && rawUrl !== null && rawUrl !== '') {
      frames.push({ frame_type: 'first_frame', url: readHttpUrl('image_url', rawUrl) });
    }
  }

  const firstCount = frames.filter((f) => f.frame_type === 'first_frame').length;
  const lastCount = frames.filter((f) => f.frame_type === 'last_frame').length;
  if (firstCount > 1 || lastCount > 1) {
    fail(400, 'frame_images_invalid', 'first_frame 与 last_frame 各最多提供 1 张');
  }
  if (lastCount === 1 && firstCount === 0) {
    fail(400, 'frame_images_invalid', '提供 last_frame 时必须同时提供 first_frame');
  }
  return frames;
}

function parseInputReferences(body: Record<string, unknown>): VideoInputReference[] {
  if (body.input_references === undefined) return [];
  if (!Array.isArray(body.input_references)) {
    fail(400, 'input_references_invalid', 'input_references 必须是数组');
  }
  const refs: VideoInputReference[] = [];
  const counters = { image: 0, video: 0, audio: 0 };
  const usedNames = new Set<string>();

  for (let i = 0; i < body.input_references.length; i++) {
    const item = body.input_references[i];
    if (!isRecord(item)) fail(400, 'input_references_invalid', `input_references[${i}] 必须是对象`);
    const rawType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
    let kind: 'image' | 'video' | 'audio';
    if (rawType === 'image' || rawType === 'image_url') kind = 'image';
    else if (rawType === 'video' || rawType === 'video_url') kind = 'video';
    else if (rawType === 'audio' || rawType === 'audio_url') kind = 'audio';
    else {
      fail(400, 'input_references_invalid', `input_references[${i}].type 只能是 image / video / audio`);
    }

    const nested =
      (kind === 'image' && isRecord(item.image_url) ? item.image_url.url : undefined) ??
      (kind === 'video' && isRecord(item.video_url) ? item.video_url.url : undefined) ??
      (kind === 'audio' && isRecord(item.audio_url) ? item.audio_url.url : undefined);
    const url = readHttpUrl(`input_references[${i}].url`, item.url ?? nested);

    counters[kind] += 1;
    const rawName = typeof item.name === 'string' ? item.name.trim().replace(/^@+/, '') : '';
    const name = rawName || `${kind}${counters[kind]}`;
    if (usedNames.has(name)) {
      fail(400, 'input_references_invalid', `input_references 引用名 ${name} 重复：同一请求内必须唯一`);
    }
    usedNames.add(name);
    refs.push({ type: kind, url, name });
  }
  return refs;
}

/** 解析并校验 `POST /v1/videos` 请求体。 */
export function readVideoAsk(raw: string): VideoAsk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail(400, 'body_invalid', '视频生成请求必须是合法的 JSON 对象');
  }
  if (!isRecord(parsed)) fail(400, 'body_invalid', '视频生成请求必须是 JSON 对象');

  const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
  if (model === '') fail(400, 'model_required', '视频生成请求缺少 model');

  const prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : '';

  // 时长：优先 `duration`，兼容 `seconds`（数字或数字字符串），默认 5 秒。
  const rawDuration = parsed.duration ?? parsed.seconds;
  let duration = 5;
  if (rawDuration !== undefined && rawDuration !== null && rawDuration !== '') {
    const num = typeof rawDuration === 'number' ? rawDuration : Number(String(rawDuration).trim());
    if (!Number.isInteger(num) || num < 1 || num > 60) {
      fail(400, 'duration_invalid', 'duration 必须是 1–60 之间的整数（秒）');
    }
    duration = num;
  }

  // 分辨率与宽高比：优先 `resolution` / `quality` + `aspect_ratio`，兼容像素串 `size`。
  let resolution: VideoResolution | null = null;
  let aspectRatio: VideoAspectRatio | null = null;

  if (typeof parsed.size === 'string' && parsed.size.trim() !== '') {
    const mapped = SIZE_TO_RES_RATIO[parsed.size.trim().toLowerCase()];
    if (!mapped) {
      fail(
        400,
        'size_invalid',
        `不认识的像素尺寸 ${parsed.size}：推荐使用 resolution（480p / 720p / 1080p / 2k）+ aspect_ratio`,
      );
    }
    resolution = mapped.resolution;
    aspectRatio = mapped.aspect_ratio;
  }

  const rawRes = parsed.resolution ?? parsed.quality;
  if (rawRes !== undefined && rawRes !== null && rawRes !== '') {
    const parsedRes = parseResolution(rawRes);
    if (parsedRes === null) {
      fail(400, 'resolution_invalid', `resolution 只能是 ${VIDEO_RESOLUTIONS.join(' / ')}`);
    }
    resolution = parsedRes;
  }

  if (parsed.aspect_ratio !== undefined && parsed.aspect_ratio !== null && parsed.aspect_ratio !== '') {
    const parsedRatio = parseAspectRatio(parsed.aspect_ratio);
    if (parsedRatio === null) {
      fail(400, 'aspect_ratio_invalid', `aspect_ratio 只能是 ${VIDEO_ASPECT_RATIOS.join(' / ')}`);
    }
    aspectRatio = parsedRatio;
  }

  // 同步音频开关：兼容 `generate_audio` 与 `generate_audio_switch`。
  const rawAudio = parsed.generate_audio ?? parsed.generate_audio_switch;
  let generateAudio: boolean | null = null;
  if (rawAudio !== undefined && rawAudio !== null) {
    if (typeof rawAudio !== 'boolean') {
      fail(400, 'generate_audio_invalid', 'generate_audio 必须是布尔值');
    }
    generateAudio = rawAudio;
  }

  // 可选随机种子。
  let seed: number | null = null;
  if (parsed.seed !== undefined && parsed.seed !== null) {
    if (typeof parsed.seed !== 'number' || !Number.isInteger(parsed.seed) || parsed.seed < 0 || parsed.seed > 2_147_483_647) {
      fail(400, 'seed_invalid', 'seed 必须是 0–2147483647 之间的整数');
    }
    seed = parsed.seed;
  }

  const frameImages = parseFrameImages(parsed);
  const inputReferences = parseInputReferences(parsed);

  if (frameImages.length > 0 && inputReferences.length > 0) {
    fail(400, 'video_inputs_conflict', 'frame_images（首尾帧）与 input_references（多参考融合）不能同时传入');
  }

  // 文生视频必须给 prompt；多参考融合在含视觉参考时同样必须给 prompt。
  const hasVisualRef = inputReferences.some((r) => r.type === 'image' || r.type === 'video');
  if (frameImages.length === 0 && inputReferences.length === 0 && prompt === '') {
    fail(400, 'prompt_required', '文生视频请求缺少非空 prompt');
  }
  if (hasVisualRef && prompt === '') {
    fail(400, 'prompt_required', '带参考图或参考视频的多参考融合请求缺少非空 prompt');
  }

  return {
    model,
    prompt,
    duration,
    resolution: resolution ?? defaultVideoResolution(model),
    aspect_ratio: aspectRatio,
    generate_audio: generateAudio,
    seed,
    frame_images: frameImages,
    input_references: inputReferences,
  };
}

// ─────────────────────────── pixverse-native ───────────────────────────

async function pixverseJsonRequest({
  env,
  address,
  provider,
  path,
  method,
  apiKey,
  body,
  onTrafficBytes,
}: {
  env: Env;
  address: string;
  provider: VideoUpstreamTarget;
  path: string;
  method: 'GET' | 'POST';
  apiKey: string;
  body?: unknown;
  onTrafficBytes?: (bytes: number) => void;
}): Promise<
  | { ok: true; resp: Record<string, unknown> }
  | { ok: false; kind: 'upstream' | 'network'; status: number; code: string; message: string; retryable: boolean; proxy?: boolean; proxyStage?: ProxyFailureStage }
> {
  const url = `${provider.base_url.replace(/\/+$/, '')}${path}`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...pixverseHeaders(apiKey),
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
  };

  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  if (serializedBody !== undefined) onTrafficBytes?.(utf8ByteLength(serializedBody));
  let reply: Response;
  try {
    reply = await sendUpstream({
      env,
      address,
      provider,
      url,
      init: {
        method,
        headers,
        ...(serializedBody === undefined ? {} : { body: serializedBody }),
      },
    });
  } catch (error) {
    if (isProxyTunnelError(error)) {
      return {
        ok: false,
        kind: 'network',
        status: 502,
        code: 'provider_proxy_unreachable',
        message: `上游代理不可达：${error.message}`,
        retryable: true,
        proxy: true,
        proxyStage: error.stage,
      };
    }
    return {
      ok: false,
      kind: 'network',
      status: 502,
      code: 'provider_unreachable',
      message: (error as Error).message,
      retryable: true,
    };
  }

  const text = await reply.text();
  onTrafficBytes?.(utf8ByteLength(text));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      kind: 'upstream',
      status: reply.status >= 400 ? reply.status : 502,
      code: 'upstream_invalid_json',
      message: text.trim().slice(0, 240) || `PixVerse 返回非 JSON（HTTP ${reply.status}）`,
      retryable: reply.status >= 500 || reply.status === 429,
    };
  }

  const unwrapped = unwrapPixVerseEnvelope<Record<string, unknown>>(parsed);
  if (!unwrapped.ok) {
    const httpStatus = reply.status >= 400 ? reply.status : 400;
    return {
      ok: false,
      kind: 'upstream',
      status: httpStatus,
      code: unwrapped.errCode !== null ? `pixverse_${unwrapped.errCode}` : 'upstream_error',
      message: unwrapped.message,
      retryable: reply.status >= 500 || reply.status === 429,
    };
  }
  return { ok: true, resp: unwrapped.resp };
}

async function pixverseUploadAsset({
  env,
  address,
  provider,
  path,
  fieldName,
  assetUrl,
  apiKey,
  onTrafficBytes,
}: {
  env: Env;
  address: string;
  provider: VideoUpstreamTarget;
  path: string;
  fieldName: 'image_url' | 'file_url';
  assetUrl: string;
  apiKey: string;
  onTrafficBytes?: (bytes: number) => void;
}): Promise<
  | { ok: true; resp: Record<string, unknown> }
  | { ok: false; kind: 'upstream' | 'network'; status: number; code: string; message: string; retryable: boolean; proxy?: boolean; proxyStage?: ProxyFailureStage }
> {
  const form = new FormData();
  form.append(fieldName, assetUrl);
  onTrafficBytes?.(bodyByteLength(form));
  const url = `${provider.base_url.replace(/\/+$/, '')}${path}`;

  let reply: Response;
  try {
    reply = await sendUpstream({
      env,
      address,
      provider,
      url,
      init: {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          ...pixverseHeaders(apiKey),
        },
        body: form,
      },
    });
  } catch (error) {
    if (isProxyTunnelError(error)) {
      return {
        ok: false,
        kind: 'network',
        status: 502,
        code: 'provider_proxy_unreachable',
        message: `上游代理不可达：${error.message}`,
        retryable: true,
        proxy: true,
        proxyStage: error.stage,
      };
    }
    return {
      ok: false,
      kind: 'network',
      status: 502,
      code: 'provider_unreachable',
      message: (error as Error).message,
      retryable: true,
    };
  }

  const text = await reply.text();
  onTrafficBytes?.(utf8ByteLength(text));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      kind: 'upstream',
      status: reply.status >= 400 ? reply.status : 502,
      code: 'upstream_invalid_json',
      message: text.trim().slice(0, 240) || `PixVerse 素材上传返回非 JSON（HTTP ${reply.status}）`,
      retryable: reply.status >= 500 || reply.status === 429,
    };
  }

  const unwrapped = unwrapPixVerseEnvelope<Record<string, unknown>>(parsed);
  if (!unwrapped.ok) {
    return {
      ok: false,
      kind: 'upstream',
      status: reply.status >= 400 ? reply.status : 400,
      code: unwrapped.errCode !== null ? `pixverse_${unwrapped.errCode}` : 'upstream_upload_error',
      message: `素材上传失败：${unwrapped.message}`,
      retryable: reply.status >= 500 || reply.status === 429,
    };
  }
  return { ok: true, resp: unwrapped.resp };
}

function validatePixVerseAsk(ask: VideoAsk) {
  const spec = pixverseModelSpecOf(ask.model);
  if (spec === null) {
    fail(400, 'video_model_unsupported', `PixVerse 不支持视频型号 ${ask.model}`);
  }
  if (ask.duration < spec.minDuration || ask.duration > spec.maxDuration) {
    fail(
      400,
      'duration_out_of_range',
      `${spec.id} 时长必须在 ${spec.minDuration}–${spec.maxDuration} 秒之间（收到 ${ask.duration}）`,
    );
  }
  if (!spec.resolutions.includes(ask.resolution)) {
    fail(
      400,
      'resolution_unsupported',
      `${spec.id} 支持的分辨率为 ${spec.resolutions.join(' / ')}（收到 ${ask.resolution}）`,
    );
  }
  const images = ask.input_references.filter((r) => r.type === 'image');
  const videos = ask.input_references.filter((r) => r.type === 'video');
  const audios = ask.input_references.filter((r) => r.type === 'audio');
  if (spec.upstreamModel === 'v7') {
    if (images.length > 30) fail(400, 'input_references_limit', 'PixVerse V7 最多支持 30 张参考图片');
    if (videos.length > 5) fail(400, 'input_references_limit', 'PixVerse V7 最多支持 5 段参考视频');
    if (audios.length > 5) fail(400, 'input_references_limit', 'PixVerse V7 最多支持 5 段参考音频');
  } else {
    if (images.length > 10) fail(400, 'input_references_limit', `${spec.id} 最多支持 10 张参考图片`);
    if (audios.length > 0) fail(400, 'input_references_unsupported', `${spec.id} 不支持参考音频输入（请改用 pixverse-v7）`);
  }
  return spec;
}

const PIXVERSE_NATIVE_CODEC: VideoCodec = {
  dialect: 'pixverse-native',
  serves: (ask) => pixverseModelSpecOf(ask.model) !== null,
  catalog: pixverseCatalogModels,
  async submit({ env, address, provider, apiKey, ask, onTrafficBytes }) {
    const spec = validatePixVerseAsk(ask);
    const generateAudio = ask.generate_audio ?? spec.defaultAudio;

    const firstFrame = ask.frame_images.find((f) => f.frame_type === 'first_frame');
    const lastFrame = ask.frame_images.find((f) => f.frame_type === 'last_frame');

    let endpoint = PIXVERSE_TEXT_GENERATE_PATH;
    let payload: Record<string, unknown>;
    let inputVideoSeconds = 0;

    if (ask.input_references.length > 0) {
      // 模式 D：多参考融合（Fusion）— 并发上传参考图 / 参考视频 / 参考音频
      endpoint = PIXVERSE_FUSION_GENERATE_PATH;
      const uploaded = await Promise.all(
        ask.input_references.map(async (ref) => {
          if (ref.type === 'image') {
            const res = await pixverseUploadAsset({
              env,
              address,
              provider,
              path: PIXVERSE_IMAGE_UPLOAD_PATH,
              fieldName: 'image_url',
              assetUrl: ref.url,
              apiKey,
              onTrafficBytes,
            });
            return { ref, res };
          }
          const res = await pixverseUploadAsset({
            env,
            address,
            provider,
            path: PIXVERSE_MEDIA_UPLOAD_PATH,
            fieldName: 'file_url',
            assetUrl: ref.url,
            apiKey,
            onTrafficBytes,
          });
          return { ref, res };
        }),
      );

      for (const item of uploaded) {
        if (!item.res.ok) return item.res;
      }

      const imageReferences: Array<Record<string, unknown>> = [];
      const videoReferences: Array<Record<string, unknown>> = [];
      const audioReferences: Array<Record<string, unknown>> = [];
      let rawVideoDurationSum = 0;

      for (const item of uploaded) {
        if (!item.res.ok) return item.res;
        const resp = item.res.resp;
        if (item.ref.type === 'image') {
          const imgId = Number(resp.img_id);
          if (!Number.isFinite(imgId) || imgId <= 0) {
            return {
              ok: false,
              kind: 'upstream',
              status: 502,
              code: 'upstream_upload_missing_id',
              message: 'PixVerse 图片上传响应缺少有效的 img_id',
              retryable: false,
            };
          }
          imageReferences.push({
            img_id: imgId,
            ref_name: item.ref.name,
            ...(spec.upstreamModel === 'v7' ? {} : { type: 'subject' }),
          });
        } else if (item.ref.type === 'video') {
          const mediaId = Number(resp.media_id);
          if (!Number.isFinite(mediaId) || mediaId <= 0) {
            return {
              ok: false,
              kind: 'upstream',
              status: 502,
              code: 'upstream_upload_missing_id',
              message: 'PixVerse 视频上传响应缺少有效的 media_id',
              retryable: false,
            };
          }
          const clipDuration = typeof resp.duration === 'number' && Number.isFinite(resp.duration) && resp.duration > 0 ? resp.duration : 0;
          rawVideoDurationSum += clipDuration;
          videoReferences.push({ video_media_id: mediaId, ref_name: item.ref.name });
        } else {
          const mediaId = Number(resp.media_id);
          if (!Number.isFinite(mediaId) || mediaId <= 0) {
            return {
              ok: false,
              kind: 'upstream',
              status: 502,
              code: 'upstream_upload_missing_id',
              message: 'PixVerse 音频上传响应缺少有效的 media_id',
              retryable: false,
            };
          }
          audioReferences.push({ audio_media_id: mediaId, ref_name: item.ref.name });
        }
      }

      // V7 计费规则：所有参考视频实际时长之和向上取整一次（不是逐段向上取整）。
      if (rawVideoDurationSum > 0) {
        inputVideoSeconds = Math.ceil(rawVideoDurationSum);
      }

      const hasVisual = imageReferences.length > 0 || videoReferences.length > 0;
      const ratio = ask.aspect_ratio ?? (hasVisual ? 'auto' : '16:9');
      const finalRatio = !hasVisual && ratio === 'auto' ? '16:9' : ratio;

      payload = {
        model: spec.upstreamModel,
        prompt: ask.prompt,
        duration: ask.duration,
        quality: ask.resolution,
        aspect_ratio: finalRatio,
        generate_audio_switch: generateAudio,
        ...(ask.seed === null ? {} : { seed: ask.seed }),
        ...(imageReferences.length > 0 ? { image_references: imageReferences } : {}),
        ...(videoReferences.length > 0 ? { video_references: videoReferences } : {}),
        ...(audioReferences.length > 0 ? { audio_references: audioReferences } : {}),
      };
    } else if (firstFrame && lastFrame) {
      // 模式 C：首尾帧插值（Transition）— 并发上传首尾两帧换取 img_id
      endpoint = PIXVERSE_TRANSITION_GENERATE_PATH;
      const [firstRes, lastRes] = await Promise.all([
        pixverseUploadAsset({
          env,
          address,
          provider,
          path: PIXVERSE_IMAGE_UPLOAD_PATH,
          fieldName: 'image_url',
          assetUrl: firstFrame.url,
          apiKey,
          onTrafficBytes,
        }),
        pixverseUploadAsset({
          env,
          address,
          provider,
          path: PIXVERSE_IMAGE_UPLOAD_PATH,
          fieldName: 'image_url',
          assetUrl: lastFrame.url,
          apiKey,
          onTrafficBytes,
        }),
      ]);
      if (!firstRes.ok) return firstRes;
      if (!lastRes.ok) return lastRes;
      const firstImgId = Number(firstRes.resp.img_id);
      const lastImgId = Number(lastRes.resp.img_id);
      if (!Number.isFinite(firstImgId) || firstImgId <= 0 || !Number.isFinite(lastImgId) || lastImgId <= 0) {
        return {
          ok: false,
          kind: 'upstream',
          status: 502,
          code: 'upstream_upload_missing_id',
          message: 'PixVerse 首尾帧上传响应缺少有效的 img_id',
          retryable: false,
        };
      }
      payload = {
        model: spec.upstreamModel,
        prompt: ask.prompt,
        duration: ask.duration,
        quality: ask.resolution,
        first_frame_img: firstImgId,
        last_frame_img: lastImgId,
        generate_audio_switch: generateAudio,
        ...(ask.seed === null ? {} : { seed: ask.seed }),
      };
    } else if (firstFrame) {
      // 模式 B：单图生视频（I2V）— 直接使用 img_url 跳过上传步骤，不发 aspect_ratio
      endpoint = PIXVERSE_IMG_GENERATE_PATH;
      payload = {
        model: spec.upstreamModel,
        img_url: firstFrame.url,
        ...(ask.prompt === '' ? {} : { prompt: ask.prompt }),
        duration: ask.duration,
        quality: ask.resolution,
        generate_audio_switch: generateAudio,
        ...(ask.seed === null ? {} : { seed: ask.seed }),
      };
    } else {
      // 模式 A：文生视频（T2V）
      endpoint = PIXVERSE_TEXT_GENERATE_PATH;
      const ratio = ask.aspect_ratio && ask.aspect_ratio !== 'auto' ? ask.aspect_ratio : '16:9';
      payload = {
        model: spec.upstreamModel,
        prompt: ask.prompt,
        duration: ask.duration,
        quality: ask.resolution,
        aspect_ratio: ratio,
        generate_audio_switch: generateAudio,
        ...(ask.seed === null ? {} : { seed: ask.seed }),
      };
    }

    const res = await pixverseJsonRequest({
      env,
      address,
      provider,
      path: endpoint,
      method: 'POST',
      apiKey,
      body: payload,
      onTrafficBytes,
    });
    if (!res.ok) return res;

    const rawVideoId = res.resp.video_id;
    const upstreamJobId =
      typeof rawVideoId === 'number' || typeof rawVideoId === 'string' ? String(rawVideoId).trim() : '';
    if (upstreamJobId === '' || upstreamJobId === '0') {
      return {
        ok: false,
        kind: 'upstream',
        status: 502,
        code: 'upstream_missing_job_id',
        message: 'PixVerse 创建任务成功但未返回有效的 video_id',
        retryable: false,
      };
    }

    const rawCredits = res.resp.credits;
    const upstreamCredits = typeof rawCredits === 'number' && Number.isFinite(rawCredits) ? rawCredits : null;

    return {
      ok: true,
      upstreamJobId,
      inputVideoSeconds,
      upstreamCredits,
    };
  },

  async poll({ env, address, provider, apiKey, upstreamJobId, onTrafficBytes }) {
    const res = await pixverseJsonRequest({
      env,
      address,
      provider,
      path: pixverseResultPath(upstreamJobId),
      method: 'GET',
      apiKey,
      onTrafficBytes,
    });
    if (!res.ok) {
      return {
        ok: false,
        kind: res.kind,
        status: res.status,
        code: res.code,
        message: res.message,
      };
    }

    const rawStatus = Number(res.resp.status);
    const rawUrl = typeof res.resp.url === 'string' ? res.resp.url.trim() : '';

    if (rawStatus === 1) {
      if (rawUrl !== '') {
        return { ok: true, status: 'completed', urls: [rawUrl], error: null };
      }
      // 官方文档：仅在 status=1 且 Resp.url 可用时才视为完成。
      return { ok: true, status: 'in_progress', urls: [], error: null };
    }
    if (rawStatus === 7) {
      return {
        ok: true,
        status: 'failed',
        urls: [],
        error: { code: 'content_moderation_failed', message: '视频任务内容审核未通过（PixVerse status=7）' },
      };
    }
    if (rawStatus === 8) {
      return {
        ok: true,
        status: 'failed',
        urls: [],
        error: { code: 'generation_failed', message: '视频生成失败（PixVerse status=8）' },
      };
    }
    return { ok: true, status: 'in_progress', urls: [], error: null };
  },
};

// ─────────────────────────── sand-ai-ark ───────────────────────────

async function sandAiJsonRequest({
  env,
  address,
  provider,
  path,
  method,
  apiKey,
  body,
  onTrafficBytes,
}: {
  env: Env;
  address: string;
  provider: VideoUpstreamTarget;
  path: string;
  method: 'GET' | 'POST';
  apiKey: string;
  body?: unknown;
  onTrafficBytes?: (bytes: number) => void;
}): Promise<
  | { ok: true; data: Record<string, unknown> }
  | {
      ok: false;
      kind: 'upstream' | 'network';
      status: number;
      code: string;
      message: string;
      retryable: boolean;
      proxy?: boolean;
      proxyStage?: ProxyFailureStage;
    }
> {
  const url = `${provider.base_url.replace(/\/+$/, '')}${path}`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${apiKey}`,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
  };

  const serializedBody = body === undefined ? undefined : JSON.stringify(body);
  if (serializedBody !== undefined) onTrafficBytes?.(utf8ByteLength(serializedBody));
  let reply: Response;
  try {
    reply = await sendUpstream({
      env,
      address,
      provider,
      url,
      init: {
        method,
        headers,
        ...(serializedBody === undefined ? {} : { body: serializedBody }),
      },
    });
  } catch (error) {
    if (isProxyTunnelError(error)) {
      return {
        ok: false,
        kind: 'network',
        status: 502,
        code: 'provider_proxy_unreachable',
        message: `上游代理不可达：${error.message}`,
        retryable: true,
        proxy: true,
        proxyStage: error.stage,
      };
    }
    return {
      ok: false,
      kind: 'network',
      status: 502,
      code: 'provider_unreachable',
      message: (error as Error).message,
      retryable: true,
    };
  }

  const text = await reply.text();
  onTrafficBytes?.(utf8ByteLength(text));
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (!reply.ok) {
      return {
        ok: false,
        kind: 'upstream',
        status: reply.status,
        code: `sand_ai_${reply.status}`,
        message: text.trim().slice(0, 240) || `Sand.AI 返回错误（HTTP ${reply.status}）`,
        retryable: reply.status >= 500 || reply.status === 429,
      };
    }
    return {
      ok: false,
      kind: 'upstream',
      status: 502,
      code: 'upstream_invalid_json',
      message: text.trim().slice(0, 240) || `Sand.AI 返回非 JSON（HTTP ${reply.status}）`,
      retryable: false,
    };
  }

  if (!reply.ok) {
    const err = extractSandAiError(parsed, reply.status, text);
    return {
      ok: false,
      kind: 'upstream',
      status: reply.status,
      code: err.code,
      message: err.message,
      retryable: reply.status >= 500 || reply.status === 429,
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      kind: 'upstream',
      status: 502,
      code: 'upstream_invalid_json',
      message: 'Sand.AI 响应不是 JSON 对象',
      retryable: false,
    };
  }
  return { ok: true, data: parsed };
}

function validateSandAiAsk(ask: VideoAsk) {
  const spec = sandAiModelSpecOf(ask.model);
  if (spec === null) {
    fail(400, 'video_model_unsupported', `Sand.AI 不支持视频型号 ${ask.model}`);
  }
  if (ask.duration < spec.minDuration || ask.duration > spec.maxDuration) {
    fail(
      400,
      'duration_out_of_range',
      `${spec.id} 时长必须在 ${spec.minDuration}–${spec.maxDuration} 秒之间（收到 ${ask.duration}）`,
    );
  }
  if (!(spec.resolutions as readonly string[]).includes(ask.resolution)) {
    fail(
      400,
      'resolution_unsupported',
      `${spec.id} 支持的分辨率为 ${spec.resolutions.join(' / ')}（收到 ${ask.resolution}）`,
    );
  }
  if (
    ask.aspect_ratio !== null &&
    ask.aspect_ratio !== 'auto' &&
    !(SAND_AI_ASPECT_RATIOS as readonly string[]).includes(ask.aspect_ratio)
  ) {
    fail(
      400,
      'aspect_ratio_unsupported',
      `${spec.id} 支持的宽高比为 ${SAND_AI_ASPECT_RATIOS.join(' / ')} 或 auto（收到 ${ask.aspect_ratio}）`,
    );
  }
  const images = ask.input_references.filter((r) => r.type === 'image');
  const videos = ask.input_references.filter((r) => r.type === 'video');
  const audios = ask.input_references.filter((r) => r.type === 'audio');
  if (images.length > spec.maxImages) {
    fail(400, 'input_references_limit', `${spec.id} 最多支持 ${spec.maxImages} 张参考图片`);
  }
  if (videos.length > spec.maxVideos) {
    fail(400, 'input_references_limit', `${spec.id} 最多支持 ${spec.maxVideos} 段参考视频`);
  }
  if (audios.length > spec.maxAudios) {
    fail(400, 'input_references_limit', `${spec.id} 最多支持 ${spec.maxAudios} 段参考音频`);
  }
  if (ask.input_references.length > spec.maxReferences) {
    fail(400, 'input_references_limit', `${spec.id} 合计最多支持 ${spec.maxReferences} 个参考素材`);
  }
  return spec;
}

function createSandAiArkCodec(dialect: 'sand-ai-ark' | 'sand-ai-cn-ark', region: SandAiRegion): VideoCodec {
  return {
    dialect,
    serves: (ask) => sandAiModelSpecOf(ask.model) !== null,
    catalog: () => sandAiCatalogModels(region),
    async submit({ env, address, provider, apiKey, ask, onTrafficBytes }) {
      const spec = validateSandAiAsk(ask);
      const generateAudio = ask.generate_audio ?? spec.defaultAudio;
      const content: Array<Record<string, unknown>> = [];

      if (ask.prompt !== '') {
        content.push({ type: 'text', text: ask.prompt });
      }

      const firstFrame = ask.frame_images.find((f) => f.frame_type === 'first_frame');
      const lastFrame = ask.frame_images.find((f) => f.frame_type === 'last_frame');

      if (ask.input_references.length > 0) {
        for (const ref of ask.input_references) {
          if (ref.type === 'image') {
            content.push({ type: 'image_url', role: 'reference_image', image_url: { url: ref.url } });
          } else if (ref.type === 'video') {
            content.push({ type: 'video_url', role: 'reference_video', video_url: { url: ref.url } });
          } else {
            content.push({ type: 'audio_url', role: 'reference_audio', audio_url: { url: ref.url } });
          }
        }
      } else if (firstFrame) {
        content.push({ type: 'image_url', role: 'first_frame', image_url: { url: firstFrame.url } });
        if (lastFrame) {
          content.push({ type: 'image_url', role: 'last_frame', image_url: { url: lastFrame.url } });
        }
      }

      const hasMedia = ask.frame_images.length > 0 || ask.input_references.length > 0;
      const ratio =
        ask.aspect_ratio === 'auto'
          ? 'adaptive'
          : ask.aspect_ratio !== null
            ? ask.aspect_ratio
            : hasMedia
              ? 'adaptive'
              : '16:9';

      const payload: Record<string, unknown> = {
        model: spec.upstreamModel,
        content,
        duration: ask.duration,
        ratio,
        resolution: ask.resolution,
        generate_audio: generateAudio,
        ...(ask.seed === null ? {} : { seed: ask.seed }),
      };

      const res = await sandAiJsonRequest({
        env,
        address,
        provider,
        path: SAND_AI_ARK_TASKS_PATH,
        method: 'POST',
        apiKey,
        body: payload,
        onTrafficBytes,
      });
      if (!res.ok) return res;

      const rawId = res.data.id;
      const upstreamJobId = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId).trim() : '';
      if (upstreamJobId === '' || upstreamJobId === '0') {
        return {
          ok: false,
          kind: 'upstream',
          status: 502,
          code: 'upstream_missing_job_id',
          message: 'Sand.AI 创建任务成功但未返回有效的任务 ID',
          retryable: false,
        };
      }

      return {
        ok: true,
        upstreamJobId,
        inputVideoSeconds: 0,
        upstreamCredits: null,
      };
    },

    async poll({ env, address, provider, apiKey, upstreamJobId, onTrafficBytes }) {
      const res = await sandAiJsonRequest({
        env,
        address,
        provider,
        path: sandAiArkTaskPath(upstreamJobId),
        method: 'GET',
        apiKey,
        onTrafficBytes,
      });
      if (!res.ok) {
        return {
          ok: false,
          kind: res.kind,
          status: res.status,
          code: res.code,
          message: res.message,
        };
      }

      const rawStatus = typeof res.data.status === 'string' ? res.data.status.trim().toLowerCase() : '';
      if (rawStatus === 'succeeded') {
        const content = isRecord(res.data.content) ? res.data.content : null;
        const videoUrl = typeof content?.video_url === 'string' ? content.video_url.trim() : '';
        if (videoUrl === '') {
          return { ok: true, status: 'in_progress', urls: [], error: null };
        }
        const usageObj = isRecord(res.data.usage) ? res.data.usage : null;
        const details = isRecord(usageObj?.details) ? usageObj.details : null;
        const outSec =
          typeof details?.output_video_duration === 'number' &&
          Number.isFinite(details.output_video_duration) &&
          details.output_video_duration > 0
            ? details.output_video_duration
            : undefined;
        const inSec =
          typeof details?.input_video_duration === 'number' &&
          Number.isFinite(details.input_video_duration) &&
          details.input_video_duration >= 0
            ? details.input_video_duration
            : undefined;
        const usage =
          outSec !== undefined || inSec !== undefined
            ? {
                ...(outSec === undefined ? {} : { outputVideoSeconds: outSec }),
                ...(inSec === undefined ? {} : { inputVideoSeconds: inSec }),
              }
            : undefined;
        return { ok: true, status: 'completed', urls: [videoUrl], error: null, ...(usage ? { usage } : {}) };
      }
      if (rawStatus === 'failed') {
        const err = isRecord(res.data.error) ? res.data.error : null;
        const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : 'generation_failed';
        const message =
          typeof err?.message === 'string' && err.message.trim()
            ? err.message.trim()
            : '视频生成失败（Sand.AI failed）';
        return { ok: true, status: 'failed', urls: [], error: { code, message } };
      }
      if (rawStatus === 'cancelled' || rawStatus === 'canceled') {
        const err = isRecord(res.data.error) ? res.data.error : null;
        const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : 'video_cancelled';
        const message =
          typeof err?.message === 'string' && err.message.trim()
            ? err.message.trim()
            : '视频任务已取消（Sand.AI cancelled）';
        return { ok: true, status: 'cancelled', urls: [], error: { code, message } };
      }
      if (rawStatus === 'expired') {
        const err = isRecord(res.data.error) ? res.data.error : null;
        const code = typeof err?.code === 'string' && err.code.trim() ? err.code.trim() : 'video_expired';
        const message =
          typeof err?.message === 'string' && err.message.trim()
            ? err.message.trim()
            : '视频任务已过期（Sand.AI expired）';
        return { ok: true, status: 'expired', urls: [], error: { code, message } };
      }
      if (rawStatus === 'queued') {
        return { ok: true, status: 'pending', urls: [], error: null };
      }
      return { ok: true, status: 'in_progress', urls: [], error: null };
    },
  };
}

const SAND_AI_ARK_CODEC = createSandAiArkCodec('sand-ai-ark', 'intl');
const SAND_AI_CN_ARK_CODEC = createSandAiArkCodec('sand-ai-cn-ark', 'cn');

const VIDEO_CODECS: Record<VideoDialect, VideoCodec> = {
  'pixverse-native': PIXVERSE_NATIVE_CODEC,
  'sand-ai-ark': SAND_AI_ARK_CODEC,
  'sand-ai-cn-ark': SAND_AI_CN_ARK_CODEC,
};

export function videoCodecFor(dialect: VideoDialect): VideoCodec {
  return VIDEO_CODECS[dialect];
}
