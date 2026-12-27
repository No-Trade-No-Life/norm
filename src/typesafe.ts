/**
 * TypeSafe AI（`api.typesafe.ai`）System One 决策模型原生协议的厂商事实。
 *
 * 与 `src/elevenlabs.ts`、`src/pixverse.ts`、`src/derouter.ts` 遵守同一条职责边界：
 * 只沉淀 TypeSafe 官方端点常量、模型清单解码与受支持的固定版本型号表，不碰翻译与路由。
 *
 * 官方契约（核对自 `https://api.typesafe.ai/openapi.json` 与 `https://docs.typesafe.ai/models`）：
 *   1. 推理面基址固定为 `https://api.typesafe.ai`，鉴权头为标准 `Authorization: Bearer <API_KEY>`；
 *   2. 决策推理走 `POST /v1/systemone`，接收 `{ model, state, questions }`（严格拒绝多余顶层字段如 `user`）；
 *   3. 清单端点 `GET /v1/models` 校验 API Key 并返回 `{ models: [{ name, description, release_date }] }`，
 *      官方当前仅在其中列出别名（`jev-latest` / `jev-preview`），而生产推荐锁定的固定版本型号
 *      （`jev-1.16.0` / `jev-1.14.0` / `jev-1.13.0`）同样被 `POST /v1/systemone` 直接接受，故在协议声明表中补齐。
 */
import type { ModelInfo } from './codecs';

export const TYPESAFE_BASE_URL = 'https://api.typesafe.ai';
export const TYPESAFE_MODELS_PATH = '/v1/models';
export const TYPESAFE_DECISIONS_PATH = '/v1/systemone';

const TYPESAFE_MODALITIES = { input: ['text', 'image'], output: [] as string[] };

/**
 * TypeSafe 官方接受但 `GET /v1/models` 当前未直接列出的固定版本 Jev 决策模型。
 *
 * 合并进 `declaredModelsFor('typesafe')` 后：
 *   - 「拉取」探针会与 `GET /v1/models` 返回的实时别名（`jev-latest` / `jev-preview`）合并去重；
 *   - 转发面 `GET /v1/models?kind=decision` 与控制台 `/decisions` 页立即可见固定版本 ID。
 */
const TYPESAFE_VERSIONED_MODELS: ReadonlyArray<{ id: string; created: number }> = [
  { id: 'jev-1.16.0', created: 1_765_843_200 },
  { id: 'jev-1.14.0', created: 1_760_400_000 },
  { id: 'jev-1.13.0', created: 1_757_894_400 },
];

/** 供决策方言、`declaredModelsFor('typesafe')` 与清单探针复用的固定版本型号表。 */
export function typeSafeCatalogModels(): ModelInfo[] {
  return TYPESAFE_VERSIONED_MODELS.map((entry) => ({
    id: entry.id,
    created: entry.created,
    owned_by: 'typesafe',
    modalities: { input: [...TYPESAFE_MODALITIES.input], output: [] },
  }));
}

/** 剥离可能存在的 `typesafe/` 命名空间前缀，保留 TypeSafe 原生模型名或别名。 */
export function bareTypeSafeModel(model: string): string {
  const trimmed = model.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('typesafe/')) return trimmed.slice('typesafe/'.length);
  if (lower.startsWith('typesafe:')) return trimmed.slice('typesafe:'.length);
  return trimmed;
}

/**
 * 解码 TypeSafe `GET /v1/models` 的响应体（`{ models: [{ name, description, release_date }] }`）。
 *
 * 形状不合法时返回空数组，不猜不编；`release_date` 若为合法 ISO 日期时间则换算为 unix 秒。
 */
export function decodeTypeSafeModels(raw: unknown): ModelInfo[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const list = (raw as { models?: unknown }).models;
  if (!Array.isArray(list)) return [];

  const seen = new Set<string>();
  const items: ModelInfo[] = [];
  for (const row of list) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const record = row as { name?: unknown; release_date?: unknown };
    if (typeof record.name !== 'string') continue;
    const id = record.name.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);

    let created: number | undefined;
    if (typeof record.release_date === 'string' && record.release_date.trim().length > 0) {
      const ms = Date.parse(record.release_date);
      if (Number.isFinite(ms) && ms > 0) created = Math.floor(ms / 1000);
    }

    items.push({
      id,
      ...(created === undefined ? {} : { created }),
      owned_by: 'typesafe',
      modalities: { input: [...TYPESAFE_MODALITIES.input], output: [] },
    });
  }
  return items;
}
