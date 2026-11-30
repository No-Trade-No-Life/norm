/**
 * 自定义模型名：一条上游「还承认哪些名字」的手写清单。
 *
 * 上游自己的 `GET /models` 是清单的主要来源（`provider_models` 那张快照），可它不总是
 * 可用：中转站常常 404、聚合型上游会列出跑不了的型号、有些名字只有这条上游认得。于是
 * 每条上游可以再写一份名单，与上游清单**取并集**（见 `models.ts` 的 `mergeCustomModels`）。
 *
 * 这个文件只管「一段输入是不是一串能存的名字」：范围、长度、去重，以及库里那一列的
 * 形状（JSON 文本）。「并进清单」在 `models.ts`，「参与选址」在 `store.ts` 的
 * `modelCoverage`，两边都从这里的 `parseModelNames` 读同一份数组。
 */

/** 一份名单最多几个名字：够覆盖一家聚合上游的常用型号，又不至于把页面与库行撑爆。 */
export const MAX_CUSTOM_MODELS = 64;

/** 单个名字的字节上限。模型名是上游自己的叫法，UTF-8 到 128 字节已经很宽。 */
export const MAX_MODEL_NAME_BYTES = 128;

/** 控制字符会把名字变成另一个东西（换行拼进日志、NUL 截断），一律不收。 */
const CONTROL_CHARACTERS = /\p{Cc}/u;

const encoder = new TextEncoder();

export type ModelNamesParse = { ok: true; names: string[] } | { ok: false; message: string };

/**
 * 库里那一列 → 名字数组。
 *
 * 坏掉的值当空名单：一条读不出来的配置不该把整页打成 500，也不该拦住这条上游继续参与
 * 选址（空名单 = 没写，规则与从没配置过一样）。
 */
export function parseModelNames(raw: string | null | undefined): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value !== '');
}

/** 名字数组 → 库里那一列的文本。写入口只把 `normalizeModelNames` 的结果交给它。 */
export function modelNamesText(names: readonly string[]): string {
  return JSON.stringify(names);
}

/**
 * 请求体里的名单 → 能落库的名单。
 *
 * 空白条目直接丢掉（多敲一行不算错误），其余按第一次出现的顺序去重；只有「不是字符串
 * 数组」「带控制字符」「超长」「超量」才拒——每一条拒绝都说得清是哪一条。
 */
export function normalizeModelNames(input: unknown): ModelNamesParse {
  if (!Array.isArray(input)) return { ok: false, message: 'models 必须是字符串数组' };
  const names: string[] = [];
  const seen = new Set<string>();
  for (const value of input) {
    if (typeof value !== 'string') return { ok: false, message: 'models 必须是字符串数组' };
    const name = value.trim();
    if (name === '') continue;
    if (CONTROL_CHARACTERS.test(name)) {
      return { ok: false, message: `模型名里不能有控制字符：${JSON.stringify(name)}` };
    }
    if (encoder.encode(name).byteLength > MAX_MODEL_NAME_BYTES) {
      return { ok: false, message: `模型名不能超过 ${MAX_MODEL_NAME_BYTES} 字节：${name.slice(0, 32)}…` };
    }
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  if (names.length > MAX_CUSTOM_MODELS) {
    return { ok: false, message: `一份名单最多 ${MAX_CUSTOM_MODELS} 个模型名` };
  }
  return { ok: true, names };
}
