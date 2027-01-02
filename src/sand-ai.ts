/**
 * Sand.AI（MAGI-2 / MAGI-2.5，platform.sand.ai 与 platform.sandai.cn）的厂商事实与 API 契约。
 *
 * Sand.AI 只有异步视频生成、素材上传与只读余额查询接口，没有聊天端点，也没有 `/models` 清单端点：
 *   - 国际站生产基址固定为 `https://api.sand.ai`（USD 结算），国内站生产基址固定为 `https://api.sandai.cn`（CNY 结算）；
 *   - 鉴权头为标准 `Authorization: Bearer <API_KEY>`；
 *   - 只读余额查询 `GET /v1/balance` 返回 `{ availableBalance, currency, asOf }`，既用于余额探针也用于密钥可用性探活；
 *   - 转发统一走火山方舟兼容端点 `POST /compatible/ark/api/v3/contents/generations/tasks` 与
 *     `GET /compatible/ark/api/v3/contents/generations/tasks/{id}`：
 *       1. 单条契约覆盖全部四种模式：文生视频（T2V）、单图首帧（I2V）、首尾帧插值（FLF）与多模态参考融合（Fusion / Omni）；
 *       2. 直接支持公网 HTTPS 直链（无需预先上传素材）；
 *       3. 终态 `succeeded` 时回传 `content.video_url`（1 小时签名直链，重新查询可刷新）与 `usage.details`
 *          （含 `output_video_duration` 及 `input_video_duration`）；
 *   - 型号与规格：
 *       * `magi-2`：1080p、25 FPS、4–30 整秒、默认原生同步音频，最多 10 图 / 5 视频 / 5 音频（合计 ≤ 20）；
 *         官方实时价 $0.08/s（国际站）/ ¥0.50/s（国内站），参考视频不额外计费；
 *       * `magi-2-5`：1080p、25 FPS、4–30 整秒、默认原生同步音频，最多 50 图 / 10 视频 / 10 音频（合计 ≤ 70）；
 *         输出视频 $0.08/s（¥0.50/s），输入参考视频 $0.048/s（¥0.30/s，3/5 输出单价，合计时长 ≤ 30s）。
 *   - 国际站严禁发送 `watermark` 字段（发任意布尔都会 400）；国内站省略时默认 `false`，故两站均省略该字段。
 */
import type { ModelInfo } from './codecs';

/** Sand.AI 国际站生产基址（协议钉死，用户只需填 API Key）。 */
export const SAND_AI_BASE_URL = 'https://api.sand.ai';

/** Sand.AI 中国站生产基址（协议钉死，用户只需填国内站 API Key）。 */
export const SAND_AI_CN_BASE_URL = 'https://api.sandai.cn';

/** 只读组织余额接口（也作为密钥探活端点，返回 `{ availableBalance, currency, asOf }`）。 */
export const SAND_AI_BALANCE_PATH = '/v1/balance';

/** 火山方舟兼容任务创建端点（唯一同时支持 T2V / I2V / 首尾帧 / 多参考与 HTTPS 直链的端点）。 */
export const SAND_AI_ARK_TASKS_PATH = '/compatible/ark/api/v3/contents/generations/tasks';

/** 火山方舟兼容任务查询端点模板。 */
export const sandAiArkTaskPath = (taskId: string): string =>
  `${SAND_AI_ARK_TASKS_PATH}/${encodeURIComponent(taskId)}`;

/** Sand.AI 支持的显式画幅枚举（`auto` 映射为上游 `adaptive`）。 */
export const SAND_AI_ASPECT_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'] as const;
export type SandAiAspectRatio = (typeof SAND_AI_ASPECT_RATIOS)[number];

export type SandAiRegion = 'intl' | 'cn';

export type SandAiModelSpec = {
  /** Norm 侧模型名（与 catalog/models.json 及 Sand.AI 官方 model ID 一致）。 */
  id: string;
  /** Sand.AI API 请求体中的 `model` 字段精确值。 */
  upstreamModel: 'magi-2' | 'magi-2-5';
  /** 允许的输出时长范围（整秒）。 */
  minDuration: number;
  maxDuration: number;
  /** 允许的输出分辨率档位（小写）。 */
  resolutions: readonly ('1080p')[];
  /** 默认是否生成同步音频。 */
  defaultAudio: boolean;
  /** 多参考模式下的单类与合计素材上限。 */
  maxImages: number;
  maxVideos: number;
  maxAudios: number;
  maxReferences: number;
  /** 该型号公开默认声明的站点地区。 */
  regions: readonly SandAiRegion[];
  /** 支持的输入模态。 */
  input: Array<'text' | 'image' | 'audio' | 'video'>;
  /** 支持的输出模态。 */
  output: Array<'video' | 'audio'>;
};

/**
 * Norm 声明支持的 Sand.AI 视频型号表。
 * 与 `catalog/models.json` 和 `src/pricing.ts` 中的 `VIDEO_RATES` 保持同一份口径。
 */
export const SAND_AI_VIDEO_MODELS: readonly SandAiModelSpec[] = [
  {
    id: 'magi-2',
    upstreamModel: 'magi-2',
    minDuration: 4,
    maxDuration: 30,
    resolutions: ['1080p'],
    defaultAudio: true,
    maxImages: 10,
    maxVideos: 5,
    maxAudios: 5,
    maxReferences: 20,
    regions: ['intl', 'cn'],
    input: ['text', 'image', 'audio', 'video'],
    output: ['video', 'audio'],
  },
  {
    id: 'magi-2-5',
    upstreamModel: 'magi-2-5',
    minDuration: 4,
    maxDuration: 30,
    resolutions: ['1080p'],
    defaultAudio: true,
    maxImages: 50,
    maxVideos: 10,
    maxAudios: 10,
    maxReferences: 70,
    regions: ['cn'],
    input: ['text', 'image', 'audio', 'video'],
    output: ['video', 'audio'],
  },
];

/** 剥离可能存在的 `sandai/` 或 `sand-ai/` 命名空间前缀后，按精确型号匹配。 */
export function sandAiModelSpecOf(model: string): SandAiModelSpec | null {
  const name = model.trim().toLowerCase();
  const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf(':'));
  const bare = cut === -1 ? name : name.slice(cut + 1);
  return SAND_AI_VIDEO_MODELS.find((spec) => spec.id === bare) ?? null;
}

/** 供模型清单探针与 `declaredModelsFor('sand-ai' | 'sand-ai-cn')` 导出的标准 `ModelInfo[]`。 */
export function sandAiCatalogModels(region: SandAiRegion): ModelInfo[] {
  return SAND_AI_VIDEO_MODELS.filter((spec) => spec.regions.includes(region)).map((spec) => ({
    id: spec.id,
    owned_by: 'sandai',
    modalities: {
      input: [...spec.input],
      output: [...spec.output],
    },
  }));
}

/**
 * 判断 Sand.AI `GET /v1/balance` 响应体是否有效（证明 API Key 有效且响应符合契约）。
 * 正常形状：`{ availableBalance: "0.00", currency: "USD" | "CNY", asOf: "..." }`。
 */
export function isSandAiBalanceOk(json: unknown): boolean {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return false;
  const obj = json as Record<string, unknown>;
  if (typeof obj.availableBalance !== 'string' || obj.availableBalance.trim() === '') return false;
  const parsed = Number(obj.availableBalance.trim());
  if (!Number.isFinite(parsed)) return false;
  if (typeof obj.currency !== 'string' || obj.currency.trim() === '') return false;
  return true;
}

/** 提取 Sand.AI（Ark 兼容 `{ error: { code, message } }` 或原生 `{ code, message }`）的错误码与说明。 */
export function extractSandAiError(
  json: unknown,
  fallbackStatus: number,
  fallbackText: string,
): { code: string; message: string } {
  if (json !== null && typeof json === 'object' && !Array.isArray(json)) {
    const obj = json as Record<string, unknown>;
    if (obj.error !== null && typeof obj.error === 'object' && !Array.isArray(obj.error)) {
      const err = obj.error as Record<string, unknown>;
      const code = typeof err.code === 'string' && err.code.trim() ? err.code.trim() : `sand_ai_${fallbackStatus}`;
      const message =
        (typeof err.message === 'string' && err.message.trim()) ||
        (typeof err.type === 'string' && err.type.trim()) ||
        fallbackText ||
        `Sand.AI 返回错误（HTTP ${fallbackStatus}）`;
      return { code, message };
    }
    if (typeof obj.code === 'string' && obj.code.trim()) {
      const message =
        (typeof obj.message === 'string' && obj.message.trim()) ||
        fallbackText ||
        `Sand.AI 返回错误（HTTP ${fallbackStatus}）`;
      return { code: obj.code.trim(), message };
    }
  }
  return {
    code: `sand_ai_${fallbackStatus}`,
    message: fallbackText.trim().slice(0, 240) || `Sand.AI 返回错误（HTTP ${fallbackStatus}）`,
  };
}
