/**
 * PixVerse（爱诗科技，platform.pixverse.ai）的厂商事实与 API 契约。
 *
 * PixVerse 只有异步视频生成接口，没有聊天端点，也没有 `/models` 清单端点：
 *   - 生产基址固定为 `https://app-api.pixverse.ai`；
 *   - 鉴权头为 `API-KEY: <key>`，且每次请求必须携带新的 UUID `Ai-trace-id`；
 *   - 所有接口即便在 HTTP 200 下也可能返回非零 `ErrCode`，必须先检查 `ErrCode === 0`；
 *   - 余额查询 `GET /openapi/v2/account/balance` 只读不扣费，既用于余额探针也用于密钥可用性探活；
 *   - 生成流程为异步提交 → 返回整数 `Resp.video_id` → 轮询 `GET /openapi/v2/video/result/{video_id}`：
 *       status = 1 完成（`Resp.url` 可访问）
 *       status = 5 生成中
 *       status = 7 审核未通过
 *       status = 8 生成失败
 *   - V7 支持文生视频（`/text/generate`）、图生视频（`/img/generate`，支持直传 `img_url`）与
 *     多参考融合 Fusion（`/fusion/generate`，最多 30 图 + 5 视频 + 5 音频，需先用
 *     `/image/upload`、`/media/upload` 换取 `img_id` / `media_id`）；
 *   - V6 额外支持经典首尾帧插值（`/transition/generate`，需先上传首尾两帧换取 `img_id`）。
 */
import type { ModelInfo } from './codecs';
import { uuidv4 } from './ids';

/** PixVerse 生产基址（协议钉死，用户只需填 API-KEY）。 */
export const PIXVERSE_BASE_URL = 'https://app-api.pixverse.ai';

/** 只读账户 Credits 余额接口（也作为密钥探活端点）。 */
export const PIXVERSE_BALANCE_PATH = '/openapi/v2/account/balance';

/** 图片上传接口（支持 multipart 传入 `image_url` 或文件，返回 `Resp.img_id`）。 */
export const PIXVERSE_IMAGE_UPLOAD_PATH = '/openapi/v2/image/upload';

/** 视频 / 音频上传接口（支持 multipart 传入 `file_url` 或文件，返回 `Resp.media_id` 及视频实际 `Resp.duration`）。 */
export const PIXVERSE_MEDIA_UPLOAD_PATH = '/openapi/v2/media/upload';

/** 四条视频任务创建端点。 */
export const PIXVERSE_TEXT_GENERATE_PATH = '/openapi/v2/video/text/generate';
export const PIXVERSE_IMG_GENERATE_PATH = '/openapi/v2/video/img/generate';
export const PIXVERSE_TRANSITION_GENERATE_PATH = '/openapi/v2/video/transition/generate';
export const PIXVERSE_FUSION_GENERATE_PATH = '/openapi/v2/video/fusion/generate';

/** 任务结果查询端点模板。 */
export const pixverseResultPath = (videoId: string): string =>
  `/openapi/v2/video/result/${encodeURIComponent(videoId)}`;

/** PixVerse 官方计价换算：225 Credits = $1 USD。 */
export const PIXVERSE_CREDITS_PER_USD = 225;

/** 每次请求 PixVerse 的必带头：API-KEY + 唯一 UUID Ai-trace-id。 */
export function pixverseHeaders(apiKey: string, traceId: string = uuidv4()): Record<string, string> {
  return {
    'API-KEY': apiKey,
    'Ai-trace-id': traceId,
  };
}

export type PixVerseModelSpec = {
  /** Norm 侧模型名（与 catalog/models.json 一致）。 */
  id: string;
  /** PixVerse API 请求体中的 `model` 字段值（小写精确值）。 */
  upstreamModel: 'v7' | 'v6';
  /** 允许的输出时长范围（秒）。 */
  minDuration: number;
  maxDuration: number;
  /** 允许的输出分辨率档位（小写）。 */
  resolutions: readonly ('480p' | '720p' | '1080p' | '2k')[];
  /** 默认是否生成同步音频。 */
  defaultAudio: boolean;
  /** 支持的输入模态。 */
  input: Array<'text' | 'image' | 'audio' | 'video'>;
  /** 支持的输出模态。 */
  output: Array<'video' | 'audio'>;
};

/**
 * Norm 声明支持的 PixVerse 视频型号表。
 * 与 `catalog/models.json` 和 `src/pricing.ts` 中的 `VIDEO_RATES` 保持同一份口径。
 */
export const PIXVERSE_VIDEO_MODELS: readonly PixVerseModelSpec[] = [
  {
    id: 'pixverse-v7',
    upstreamModel: 'v7',
    minDuration: 3,
    maxDuration: 60,
    resolutions: ['480p', '720p', '1080p', '2k'],
    defaultAudio: true,
    input: ['text', 'image', 'audio', 'video'],
    output: ['video', 'audio'],
  },
  {
    id: 'pixverse-v6',
    upstreamModel: 'v6',
    minDuration: 1,
    maxDuration: 15,
    resolutions: ['480p', '720p', '1080p'],
    defaultAudio: false,
    input: ['text', 'image', 'video'],
    output: ['video', 'audio'],
  },
];

/** 剥离可能存在的 `pixverse/` 命名空间前缀后，按精确型号匹配。 */
export function pixverseModelSpecOf(model: string): PixVerseModelSpec | null {
  const name = model.trim().toLowerCase();
  const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf(':'));
  const bare = cut === -1 ? name : name.slice(cut + 1);
  return PIXVERSE_VIDEO_MODELS.find((spec) => spec.id === bare) ?? null;
}

/** 供模型清单探针与 `declaredModelsFor('pixverse')` 导出的标准 `ModelInfo[]`。 */
export function pixverseCatalogModels(): ModelInfo[] {
  return PIXVERSE_VIDEO_MODELS.map((spec) => ({
    id: spec.id,
    owned_by: 'pixverse',
    modalities: {
      input: [...spec.input],
      output: [...spec.output],
    },
  }));
}

/** PixVerse 通用响应信封。 */
export type PixVerseEnvelope<T = Record<string, unknown>> = {
  ErrCode: number;
  ErrMsg?: string;
  Resp?: T | null;
  Error?: { Type?: string; Message?: string } | null;
};

/** 校验并解包 PixVerse JSON 响应；HTTP 200 但 `ErrCode !== 0` 也视为上游业务报错。 */
export function unwrapPixVerseEnvelope<T = Record<string, unknown>>(
  json: unknown,
): { ok: true; resp: T } | { ok: false; errCode: number | null; message: string } {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return { ok: false, errCode: null, message: 'PixVerse 响应不是 JSON 对象' };
  }
  const obj = json as Record<string, unknown>;
  const errCode = typeof obj.ErrCode === 'number' && Number.isFinite(obj.ErrCode) ? obj.ErrCode : null;
  if (errCode !== 0) {
    const errObj =
      obj.Error !== null && typeof obj.Error === 'object' && !Array.isArray(obj.Error)
        ? (obj.Error as Record<string, unknown>)
        : null;
    const detail =
      (typeof errObj?.Message === 'string' && errObj.Message.trim()) ||
      (typeof obj.ErrMsg === 'string' && obj.ErrMsg.trim()) ||
      `ErrCode=${errCode ?? 'unknown'}`;
    return { ok: false, errCode, message: detail };
  }
  const resp = obj.Resp;
  if (resp === null || resp === undefined || typeof resp !== 'object' || Array.isArray(resp)) {
    return { ok: false, errCode: 0, message: 'PixVerse 响应缺少 Resp 对象' };
  }
  return { ok: true, resp: resp as T };
}

/** 判断 PixVerse 余额探针返回是否证明该 API-KEY 有效。 */
export function isPixVerseBalanceOk(json: unknown): boolean {
  return unwrapPixVerseEnvelope(json).ok;
}
