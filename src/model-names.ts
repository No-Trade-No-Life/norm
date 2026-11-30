/**
 * 模型名：一条上游「承认哪些名字」的唯一清单在 `provider_models` 里。
 *
 * 上游自己的 `GET /models` 只在人按下「拉取」时问一次，答案整份替换这张表；人也可以在
 * 模型弹窗里逐条增删。没有第二份名单，也就没有并集、没有去重、没有「同名以谁为准」。
 *
 * 这个文件只管「一个名字是不是能存」：非空、不带控制字符、字节数在上限内。范围问题
 * （这条上游到底有哪些型号）由表本身回答，不在这里猜。
 */

/** 单个名字的字节上限。模型名是上游自己的叫法，UTF-8 到 128 字节已经很宽。 */
export const MAX_MODEL_NAME_BYTES = 128;

/** 控制字符会把名字变成另一个东西（换行拼进日志、NUL 截断），一律不收。 */
const CONTROL_CHARACTERS = /\p{Cc}/u;

const encoder = new TextEncoder();

export type ModelNameParse = { ok: true; name: string } | { ok: false; message: string };

/**
 * 请求体里的一个模型名 → 能落库的名字。
 *
 * 首尾空白直接修掉（多敲一个空格不算错误），其余原样保留：名字是上游自己的叫法，Norm
 * 转发时一个字符都不改。
 */
export function normalizeModelName(input: unknown): ModelNameParse {
  if (typeof input !== 'string') return { ok: false, message: 'model 必须是字符串' };
  const name = input.trim();
  if (name === '') return { ok: false, message: 'model 不能为空' };
  if (CONTROL_CHARACTERS.test(name)) {
    return { ok: false, message: `模型名里不能有控制字符：${JSON.stringify(name)}` };
  }
  if (encoder.encode(name).byteLength > MAX_MODEL_NAME_BYTES) {
    return { ok: false, message: `模型名不能超过 ${MAX_MODEL_NAME_BYTES} 字节：${name.slice(0, 32)}…` };
  }
  return { ok: true, name };
}
