/**
 * 厂商：从模型名的命名习惯读出来的一列，不是上游声明的事实。
 *
 * 没有任何一家的模型清单带「厂商」字段——`owned_by` 有，但它写的是转卖者（聚合上游会
 * 写成自己），不是模型出自谁。所以这一列只有一个来源：**名字**。`gpt-` 归 OpenAI，
 * `claude-` 归 Anthropic。它的用途也很窄：让几百行模型能按厂商分组扫一眼，不必逐行
 * 读名字。读不出来就是 `unknown`，界面上写「未知」并排在最末——不按协议、不按上游、
 * 不按价格猜。
 *
 * 匹配的是「去掉命名空间之后的模型名」：聚合型上游写成 `openai/gpt-4o-mini`、
 * `openai:gpt-4o-mini`，那一段前缀是转发者的名字。前缀表里同一个厂商的前缀彼此不
 * 重叠，唯一的次序要求是「更长的先」——`gpt-4.1-mini` 与 `gpt-4.1` 都归 OpenAI，
 * 而 `o1` 这种短前缀不会误伤别的厂商（见 `tests/vendors.test.ts`）。
 */
export const VENDOR_UNKNOWN = 'unknown';

/** 厂商 → 归它的模型名前缀（小写）。 */
const VENDOR_PREFIXES: ReadonlyArray<readonly [string, readonly string[]]> = [
  [
    'openai',
    [
      'gpt-',
      'chatgpt-',
      'dall-e',
      'whisper',
      'tts-',
      'sora',
      'text-embedding-3',
      'text-embedding-ada',
      'omni-moderation',
      'codex',
      'o1',
      'o3',
      'o4',
    ],
  ],
  ['anthropic', ['claude-']],
  ['google', ['gemini-', 'gemma-', 'learnlm-', 'imagen-', 'veo-', 'text-bison', 'text-embedding-004']],
  ['deepseek', ['deepseek-']],
  ['alibaba', ['qwen', 'qwq', 'cosyvoice', 'text-embedding-v']],
  ['zhipu', ['glm-', 'chatglm', 'cogview', 'cogvideo']],
  ['moonshot', ['kimi-', 'moonshot-']],
  ['bytedance', ['doubao-', 'seedream', 'seedance', 'seed-']],
  ['baidu', ['ernie-']],
  // 混元新一批型号省掉了 hunyuan 前缀，直接叫 hy3 / hy4；线上没有别的 hy* 型号。
  ['tencent', ['hunyuan-', 'hy']],
  ['minimax', ['minimax-', 'abab']],
  ['meta', ['llama-', 'llama2', 'llama3', 'meta-llama', 'muse']],
  ['mistral', ['mistral-', 'mixtral-', 'codestral', 'devstral', 'pixtral']],
  ['xai', ['grok-']],
  ['perplexity', ['sonar']],
  ['xiaomi', ['mimo']],
  ['stepfun', ['step-']],
  ['meituan', ['longcat']],
  // ElevenLabs 的型号叫 `eleven_v4` / `eleven_flash_v2_5`，转写那批叫 `scribe_v3`。
  ['elevenlabs', ['eleven_', 'scribe_']],
  // 爱诗科技 PixVerse 视频生成型号（pixverse / pixverse-v7 / pixverse-v6）。
  ['pixverse', ['pixverse']],
  // Sand.AI 视频生成型号（magi-2 / magi-2-5）。
  ['sandai', ['magi-']],
  // Microsoft Edge 在线神经语音（edge-tts）与 Microsoft Decision 决策模型。
  ['microsoft', ['edge-tts', 'microsoft-decision']],
  // TypeSafe AI System One 决策模型（jev-1.13 / jev-1.14 / jev-1.16）。
  ['typesafe', ['jev-']],
  // Cloudflare Workers AI 决策模型（clef / clef-flash / clef-omni / clef-2）。
  ['cloudflare', ['clef']],
  // 蚂蚁百灵 Ant Ling（ling / ling-3.2-flash / ring-* / llada）。
  ['ant', ['ling', 'ring-', 'llada']],
  // NaiveAI 自研基座模型（naive-n0.5-flash / naive-n0.5-lite）。
  ['naive', ['naive-']],
];

/**
 * 命名空间之后的那一段，小写：`openai/gpt-4o-mini` → `gpt-4o-mini`。
 *
 * 取最后一个 `/` 或 `:`，因为名字里可能有多层（`accounts/x/models/y`）。
 */
function modelKey(id: string): string {
  const name = id.trim().toLowerCase();
  const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf(':'));
  return cut === -1 ? name : name.slice(cut + 1);
}

/** 模型名归哪家厂商；名字里读不出来就是 `unknown`，不猜。 */
export function vendorOf(id: string): string {
  const key = modelKey(id);
  for (const [vendor, prefixes] of VENDOR_PREFIXES) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) return vendor;
  }
  return VENDOR_UNKNOWN;
}
