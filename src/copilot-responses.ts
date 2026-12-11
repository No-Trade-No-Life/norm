/**
 * GitHub Copilot 内部协议适配器：把 Copilot 的 `/chat/completions` 方言等价映射成
 * 标准 OpenAI Responses，再交给 Norm 的统一转发与跨方言翻译层。
 *
 * 为什么不能直接复用 `openai-chat`：
 *   - Copilot CAPI 对 Gemini 等模型只开放 `/chat/completions`，但在其上扩展了
 *     `reasoning_text`（思考摘要）与 `reasoning_opaque`（加密思考签名 / thought_signature）；
 *   - 标准 `openai-chat` 无法等价表达 Responses 的 `reasoning`（`summary` + `encrypted_content`）
 *     条目：走通用 Chat 桥会把这两项丢掉，客户端存不到 `reasoning` 条目，多轮工具调用时前缀被重排、
 *     提示词缓存命中率从 >90% 跌到个位数；
 *   - 把「Copilot Chat 方言 ↔ OpenAI Responses」收在 Copilot 协议内部后，对外暴露的方言就是
 *     标准的 `openai-responses`：Responses 入口零损耗直通（保留思考签名与轮次边界），其余三条
 *     入口（Chat / Anthropic / Gemini）继续走统一的 `4 + 4` 翻译层，无需侵入 `codecs.ts` / `dialects.ts`。
 */

import type { SystemSlotPolicy } from './codecs';

const SYSTEM_NOTE_MARKER = '<system-note>';

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const stringOf = (value: unknown): string => (typeof value === 'string' ? value : '');

const numOf = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

const namedEvent = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Responses 文本内容展平：字符串原样，内容块数组拼接所有文本字段。 */
function flattenText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        const item = recordOf(part);
        return stringOf(item.text) || stringOf(item.output_text) || stringOf(item.input_text);
      })
      .filter((text) => text.length > 0)
      .join('\n');
  }
  return JSON.stringify(content);
}

/** 把 Responses 的 `input_image` 或 Chat 的 `image_url` 块转成 Copilot `/chat/completions` 的 `image_url` 块。 */
function encodeImagePart(item: Record<string, unknown>): Record<string, unknown> | null {
  const type = stringOf(item.type);
  if (type === 'input_image') {
    const rawUrl = item.image_url;
    if (typeof rawUrl === 'string' && rawUrl.length > 0) {
      const detail = stringOf(item.detail);
      return {
        type: 'image_url',
        image_url: { url: rawUrl, ...(detail ? { detail } : {}) },
      };
    }
    if (rawUrl && typeof rawUrl === 'object') {
      return { type: 'image_url', image_url: rawUrl };
    }
    return null;
  }
  if (type === 'image_url' && item.image_url !== undefined) {
    return { type: 'image_url', image_url: item.image_url };
  }
  return null;
}

/**
 * 把 Responses 用户消息内容转换成 Chat `content`：
 *   - 纯文本折成字符串，保持前缀字节紧凑稳定；
 *   - 含 `input_image` / `image_url` 时保留多模态数组，并把 `input_image` 翻成 Chat 的 `image_url`。
 */
function encodeUserContent(content: unknown): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return flattenText(content);

  let hasImage = false;
  const parts: Array<Record<string, unknown>> = [];
  for (const entry of content) {
    if (typeof entry === 'string') {
      if (entry.length > 0) parts.push({ type: 'text', text: entry });
      continue;
    }
    const item = recordOf(entry);
    const img = encodeImagePart(item);
    if (img) {
      hasImage = true;
      parts.push(img);
      continue;
    }
    const text = stringOf(item.text) || stringOf(item.input_text);
    if (text.length > 0) parts.push({ type: 'text', text });
  }

  if (!hasImage) {
    return parts.map((part) => stringOf(part.text)).join('\n');
  }
  return parts;
}

/**
 * 拆解 `function_call_output.output` 中的文本与图片块：
 * Copilot `/chat/completions` 的 `role: "tool"` 仅可靠承载文本，图片需延迟汇总到整批
 * 连续 `role: "tool"` 之后的独立 `role: "user"` 消息里，既保证并行工具调用协议合法，
 * 也保持跨轮前缀字节稳定（不破坏提示词缓存）。
 */
function extractToolOutput(output: unknown): { text: string; images: Array<Record<string, unknown>> } {
  if (typeof output === 'string') return { text: output, images: [] };
  if (output === undefined || output === null) return { text: '', images: [] };
  if (!Array.isArray(output)) return { text: JSON.stringify(output), images: [] };

  const texts: string[] = [];
  const images: Array<Record<string, unknown>> = [];
  for (const part of output) {
    if (typeof part === 'string') {
      if (part.length > 0) texts.push(part);
      continue;
    }
    const item = recordOf(part);
    const img = encodeImagePart(item);
    if (img) {
      images.push(img);
      continue;
    }
    const text = stringOf(item.text) || stringOf(item.output_text) || stringOf(item.input_text);
    if (text.length > 0) texts.push(text);
  }
  return { text: texts.join('\n'), images };
}

/** 从 Responses `reasoning` 条目里取出摘要文本与加密签名。 */
function readReasoningItem(item: Record<string, unknown>): { text: string; opaque: string } {
  const summaryText = listOf(item.summary)
    .map((part) => stringOf(recordOf(part).text))
    .filter((text) => text.length > 0)
    .join('');
  const contentText = listOf(item.content)
    .map((part) => stringOf(recordOf(part).text))
    .filter((text) => text.length > 0)
    .join('');
  return {
    text: summaryText || contentText,
    opaque: stringOf(item.encrypted_content),
  };
}

function encodeTools(rawTools: unknown): Array<Record<string, unknown>> {
  return listOf(rawTools).flatMap((entry) => {
    const tool = recordOf(entry);
    const type = stringOf(tool.type);
    // 非函数型 Responses 内置工具（如 web_search）没有函数名，Copilot /chat/completions 不认。
    if (type && type !== 'function') return [];
    const fn = tool.function && typeof tool.function === 'object' ? recordOf(tool.function) : tool;
    const name = stringOf(fn.name);
    if (!name) return [];
    const description = stringOf(fn.description);
    const parameters = fn.parameters;
    const strict = typeof fn.strict === 'boolean' ? fn.strict : typeof tool.strict === 'boolean' ? tool.strict : undefined;
    return [
      {
        type: 'function',
        function: {
          name,
          ...(description ? { description } : {}),
          ...(parameters !== undefined ? { parameters } : {}),
          ...(strict === undefined ? {} : { strict }),
        },
      },
    ];
  });
}

function encodeToolChoice(rawChoice: unknown): unknown {
  if (typeof rawChoice === 'string') {
    return rawChoice === 'auto' || rawChoice === 'none' || rawChoice === 'required' ? rawChoice : undefined;
  }
  const choice = recordOf(rawChoice);
  if (stringOf(choice.type) === 'function') {
    const name = stringOf(choice.name) || stringOf(recordOf(choice.function).name);
    if (name) return { type: 'function', function: { name } };
  }
  return undefined;
}

function encodeResponseFormat(rawText: unknown): Record<string, unknown> | undefined {
  const format = recordOf(recordOf(rawText).format);
  const type = stringOf(format.type);
  if (type === 'json_object') return { type: 'json_object' };
  if (type === 'json_schema' && format.schema !== undefined) {
    const name = stringOf(format.name) || 'response';
    const description = stringOf(format.description);
    return {
      type: 'json_schema',
      json_schema: {
        name,
        schema: format.schema,
        ...(description ? { description } : {}),
        ...(typeof format.strict === 'boolean' ? { strict: format.strict } : {}),
      },
    };
  }
  return undefined;
}

type PendingReasoning = { text: string; opaque: string };
type ChatMsg = Record<string, unknown>;

/** 把已签名的思考挂到一条 assistant 消息上；缺签名时绝不单发裸 `reasoning_text`。 */
function applySignedReasoning(message: ChatMsg, pending: PendingReasoning): void {
  if (!pending.opaque) return;
  message.reasoning_opaque = pending.opaque;
  if (pending.text.length > 0) message.reasoning_text = pending.text;
}

/**
 * OpenAI Responses 请求体 → Copilot `/chat/completions` 请求体。
 *
 * 关键不变量：
 *   1. 系统槽遵循 `systemSlot`（默认 `leading-only`）：仅顶层 `instructions` 与开头连续
 *      `system`/`developer` 进 `messages[0]`；后段系统消息原地降级为 `<system-note>` 的 user 轮；
 *   2. `reasoning` 条目总是开启新一轮 assistant（不把后续 `function_call` 错并到上一轮），
 *      且仅当存在 `encrypted_content` 时写出 `reasoning_opaque` 与 `reasoning_text`；
 *   3. 流式请求一律附加 `stream_options: { include_usage: true }`，确保 Copilot 在流尾回报用量与缓存命中。
 */
export function encodeCopilotChatRequest(
  rawBody: string | Record<string, unknown>,
  model: string,
  options?: { systemSlot?: SystemSlotPolicy; stream?: boolean },
): string {
  const raw = typeof rawBody === 'string' ? recordOf(JSON.parse(rawBody)) : recordOf(rawBody);
  const policy: SystemSlotPolicy = options?.systemSlot ?? 'leading-only';

  const leadingSystem: string[] = [];
  const instructions = stringOf(raw.instructions);
  if (instructions.length > 0) leadingSystem.push(instructions);

  const items = Array.isArray(raw.input)
    ? raw.input
    : raw.input !== undefined && raw.input !== null
      ? [{ type: 'message', role: 'user', content: raw.input }]
      : [];

  const messages: ChatMsg[] = [];
  let seenNonSystem = false;
  let pendingReasoning: PendingReasoning | null = null;
  const pendingToolImages: Array<Record<string, unknown>> = [];

  const flushPendingToolImages = () => {
    if (pendingToolImages.length === 0) return;
    messages.push({
      role: 'user',
      content: [{ type: 'text', text: 'Images returned by tool call(s):' }, ...pendingToolImages.splice(0)],
    });
  };

  /**
   * 遇到非 assistant 条目或输入结束时结算挂起的 `reasoning`：
   *   - 若紧挨着的前一条就是缺签名的 assistant（对应流式末段晚到 `reasoning_opaque` 拆出的尾条目），
   *     把签名折回那一条；
   *   - 否则若带有效签名，独立落成一条 assistant 消息以免签名丢失；
   *   - 无签名的孤立 reasoning 直接丢弃。
   */
  const flushOrphanReasoning = () => {
    if (!pendingReasoning) return;
    const pending = pendingReasoning;
    pendingReasoning = null;
    if (!pending.opaque) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === 'assistant' && !stringOf(prev.reasoning_opaque)) {
      prev.reasoning_opaque = pending.opaque;
      if (pending.text.length > 0 && !stringOf(prev.reasoning_text)) prev.reasoning_text = pending.text;
      return;
    }
    const msg: ChatMsg = { role: 'assistant', content: null };
    applySignedReasoning(msg, pending);
    messages.push(msg);
  };

  for (const entry of items) {
    const item = recordOf(entry);
    const type = stringOf(item.type);

    if (type === 'reasoning') {
      seenNonSystem = true;
      flushPendingToolImages();
      const next = readReasoningItem(item);
      if (pendingReasoning) {
        pendingReasoning = {
          text: pendingReasoning.text && next.text ? `${pendingReasoning.text}\n${next.text}` : pendingReasoning.text || next.text,
          opaque: next.opaque || pendingReasoning.opaque,
        };
      } else {
        pendingReasoning = next;
      }
      continue;
    }

    if (type === 'function_call') {
      seenNonSystem = true;
      flushPendingToolImages();
      const callId = stringOf(item.call_id) || stringOf(item.id) || `call_${stringOf(item.name)}`;
      const args =
        typeof item.arguments === 'string'
          ? item.arguments
          : item.arguments !== undefined
            ? JSON.stringify(item.arguments)
            : '{}';
      const toolCall = {
        id: callId,
        type: 'function',
        function: { name: stringOf(item.name), arguments: args || '{}' },
      };

      if (pendingReasoning) {
        const msg: ChatMsg = { role: 'assistant', content: null, tool_calls: [toolCall] };
        applySignedReasoning(msg, pendingReasoning);
        pendingReasoning = null;
        messages.push(msg);
      } else {
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant') {
          prev.tool_calls = [...listOf(prev.tool_calls), toolCall];
        } else {
          messages.push({ role: 'assistant', content: null, tool_calls: [toolCall] });
        }
      }
      continue;
    }

    if (type === 'function_call_output') {
      seenNonSystem = true;
      flushOrphanReasoning();
      const { text, images } = extractToolOutput(item.output);
      if (images.length > 0) pendingToolImages.push(...images);
      messages.push({
        role: 'tool',
        tool_call_id: stringOf(item.call_id),
        content: text.length > 0 ? text : images.length > 0 ? '[image attached in following user message]' : '',
      });
      continue;
    }

    if (type === 'message' || item.role !== undefined) {
      const role = stringOf(item.role) || 'user';
      if (role === 'system' || role === 'developer') {
        const text = flattenText(item.content);
        if (!seenNonSystem || policy === 'hoist-all') {
          if (text.length > 0) leadingSystem.push(text);
        } else {
          flushOrphanReasoning();
          flushPendingToolImages();
          messages.push({ role: 'user', content: `${SYSTEM_NOTE_MARKER}\n${text}` });
        }
        continue;
      }

      seenNonSystem = true;
      flushPendingToolImages();
      if (role === 'assistant') {
        const msg: ChatMsg = { role: 'assistant', content: flattenText(item.content) };
        if (pendingReasoning) {
          applySignedReasoning(msg, pendingReasoning);
          pendingReasoning = null;
        }
        messages.push(msg);
        continue;
      }

      flushOrphanReasoning();
      messages.push({ role: 'user', content: encodeUserContent(item.content) });
    }
  }

  flushOrphanReasoning();
  flushPendingToolImages();

  const finalMessages: ChatMsg[] =
    leadingSystem.length > 0 ? [{ role: 'system', content: leadingSystem.join('\n\n') }, ...messages] : messages;

  const stream = options?.stream ?? raw.stream === true;
  const tools = encodeTools(raw.tools);
  const toolChoice = tools.length > 0 ? encodeToolChoice(raw.tool_choice) : undefined;
  const reasoningEffort = stringOf(recordOf(raw.reasoning).effort);
  const cacheKey = stringOf(raw.prompt_cache_key);
  const responseFormat = encodeResponseFormat(raw.text);

  const out: Record<string, unknown> = {
    model,
    messages: finalMessages,
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(typeof raw.max_output_tokens === 'number' && Number.isFinite(raw.max_output_tokens)
      ? { max_tokens: raw.max_output_tokens }
      : {}),
    ...(typeof raw.temperature === 'number' && Number.isFinite(raw.temperature) ? { temperature: raw.temperature } : {}),
    ...(typeof raw.top_p === 'number' && Number.isFinite(raw.top_p) ? { top_p: raw.top_p } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(typeof raw.parallel_tool_calls === 'boolean' ? { parallel_tool_calls: raw.parallel_tool_calls } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
  };

  return JSON.stringify(out);
}

type TokenUsage = {
  input: number;
  cached: number;
  output: number;
  reasoning: number;
};

function readChatUsage(rawUsage: unknown): TokenUsage {
  const u = recordOf(rawUsage);
  const promptDetails = recordOf(u.prompt_tokens_details);
  const completionDetails = recordOf(u.completion_tokens_details);
  return {
    input: numOf(u.prompt_tokens),
    cached: numOf(promptDetails.cached_tokens) || numOf(u.prompt_cache_hit_tokens) || numOf(u.cached_tokens),
    output: numOf(u.completion_tokens),
    reasoning: numOf(completionDetails.reasoning_tokens),
  };
}

function buildResponsesUsage(usage: TokenUsage): Record<string, unknown> {
  return {
    input_tokens: usage.input,
    input_tokens_details: { cached_tokens: usage.cached },
    output_tokens: usage.output,
    ...(usage.reasoning > 0 ? { output_tokens_details: { reasoning_tokens: usage.reasoning } } : {}),
    total_tokens: usage.input + usage.output,
  };
}

/** 非流式 Copilot `/chat/completions` JSON → OpenAI Responses JSON。 */
export function copilotChatJsonToResponses(
  json: Record<string, unknown>,
  requestId: string,
  fallbackModel: string,
): Record<string, unknown> {
  const choices = listOf(json.choices);
  const message = recordOf(recordOf(choices[0]).message);
  const model = stringOf(json.model) || fallbackModel;
  const createdAt = numOf(json.created) || Math.floor(Date.now() / 1000);

  const reasoningText =
    stringOf(message.reasoning_text) || stringOf(message.reasoning_content) || stringOf(message.reasoning);
  const reasoningOpaque = stringOf(message.reasoning_opaque);
  const contentText = flattenText(message.content);
  const toolCalls = listOf(message.tool_calls);

  const output: Array<Record<string, unknown>> = [];

  if (reasoningText.length > 0 || reasoningOpaque.length > 0) {
    output.push({
      id: `rs_${requestId}`,
      type: 'reasoning',
      status: 'completed',
      summary: reasoningText.length > 0 ? [{ type: 'summary_text', text: reasoningText }] : [],
      ...(reasoningOpaque.length > 0 ? { encrypted_content: reasoningOpaque } : {}),
    });
  }

  if (contentText.length > 0) {
    output.push({
      id: `msg_${requestId}`,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: contentText }],
    });
  }

  toolCalls.forEach((entry, index) => {
    const call = recordOf(entry);
    const fn = recordOf(call.function);
    const name = stringOf(fn.name);
    if (!name) return;
    const rawArgs =
      typeof fn.arguments === 'string'
        ? fn.arguments
        : fn.arguments !== undefined
          ? JSON.stringify(fn.arguments)
          : '';
    output.push({
      id: `fc_${requestId}_${index + 1}`,
      type: 'function_call',
      status: 'completed',
      call_id: stringOf(call.id) || `call_${index + 1}`,
      name,
      arguments: rawArgs.length > 0 ? rawArgs : '{}',
    });
  });

  return {
    id: `resp_${requestId}`,
    object: 'response',
    created_at: createdAt,
    status: 'completed',
    model,
    output,
    usage: buildResponsesUsage(readChatUsage(json.usage)),
  };
}

/**
 * 流式 Copilot `/chat/completions` SSE → OpenAI Responses SSE。
 *
 * 关键时序约束：
 *   1. `delta.reasoning_opaque` 必须先于「关闭当前 reasoning 条目」读取：Copilot 常把签名附在
 *      最后一个思考块或首个内容/工具块上，提前读进 `encrypted_content` 才能让客户端在
 *      `response.output_item.done` 时就一次性持久化完整签名；
 *   2. 若 `reasoning_opaque` 在正文/工具调用已经开始后才晚到，记入待补队列，在流尾、
 *      `response.completed` 之前落成独立的 `reasoning` 条目；
 *   3. 严格遵守 Cloudflare workerd `ReadableStream` 约束：每次 `pull()` 必须循环直到至少
 *      enqueue 一块或关闭流。
 */
export function copilotChatStreamToResponses(
  source: ReadableStream<Uint8Array>,
  requestId: string,
  fallbackModel: string,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const responseId = `resp_${requestId}`;
  let model = fallbackModel;
  let createdAt = Math.floor(Date.now() / 1000);
  let createdSent = false;
  let failed = false;
  let finalized = false;

  let nextOutputIndex = 0;
  let reasoningSeq = 0;
  let callSeq = 0;

  const completedOutput: Array<Record<string, unknown>> = [];
  const usage: TokenUsage = { input: 0, cached: 0, output: 0, reasoning: 0 };

  type OpenReasoning = {
    id: string;
    outputIndex: number;
    hasSummaryPart: boolean;
    summaryText: string;
    encryptedContent: string;
  };
  let openReasoning: OpenReasoning | null = null;
  const lateOpaques: string[] = [];

  type OpenMessage = {
    id: string;
    outputIndex: number;
    text: string;
  };
  let openMessage: OpenMessage | null = null;

  type CallEntry = {
    outputIndex: number;
    itemId: string;
    callId: string;
    explicitId: boolean;
    name: string;
    args: string;
    added: boolean;
  };
  const calls = new Map<number, CallEntry>();
  const callOrder: CallEntry[] = [];

  const nextReasoningId = (): string => {
    reasoningSeq += 1;
    return reasoningSeq === 1 ? `rs_${requestId}` : `rs_${requestId}_${reasoningSeq}`;
  };

  const ensureCreated = (out: string[]) => {
    if (createdSent) return;
    createdSent = true;
    out.push(
      namedEvent('response.created', {
        type: 'response.created',
        response: {
          id: responseId,
          object: 'response',
          created_at: createdAt,
          status: 'in_progress',
          model,
          output: [],
        },
      }),
    );
  };

  const ensureReasoningOpen = (out: string[], withSummaryPart: boolean): OpenReasoning => {
    ensureCreated(out);
    if (!openReasoning) {
      openReasoning = {
        id: nextReasoningId(),
        outputIndex: nextOutputIndex++,
        hasSummaryPart: false,
        summaryText: '',
        encryptedContent: '',
      };
      out.push(
        namedEvent('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: openReasoning.outputIndex,
          item: { id: openReasoning.id, type: 'reasoning', status: 'in_progress', summary: [] },
        }),
      );
    }
    if (withSummaryPart && !openReasoning.hasSummaryPart) {
      openReasoning.hasSummaryPart = true;
      out.push(
        namedEvent('response.reasoning_summary_part.added', {
          type: 'response.reasoning_summary_part.added',
          item_id: openReasoning.id,
          output_index: openReasoning.outputIndex,
          summary_index: 0,
          part: { type: 'summary_text', text: '' },
        }),
      );
    }
    return openReasoning;
  };

  const closeReasoning = (out: string[]) => {
    if (!openReasoning) return;
    const item = openReasoning;
    openReasoning = null;
    if (item.hasSummaryPart) {
      out.push(
        namedEvent('response.reasoning_summary_text.done', {
          type: 'response.reasoning_summary_text.done',
          item_id: item.id,
          output_index: item.outputIndex,
          summary_index: 0,
          text: item.summaryText,
        }),
        namedEvent('response.reasoning_summary_part.done', {
          type: 'response.reasoning_summary_part.done',
          item_id: item.id,
          output_index: item.outputIndex,
          summary_index: 0,
          part: { type: 'summary_text', text: item.summaryText },
        }),
      );
    }
    const completed: Record<string, unknown> = {
      id: item.id,
      type: 'reasoning',
      status: 'completed',
      summary: item.summaryText.length > 0 ? [{ type: 'summary_text', text: item.summaryText }] : [],
      ...(item.encryptedContent.length > 0 ? { encrypted_content: item.encryptedContent } : {}),
    };
    completedOutput.push(completed);
    out.push(
      namedEvent('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: item.outputIndex,
        item: completed,
      }),
    );
  };

  const ensureMessageOpen = (out: string[]): OpenMessage => {
    ensureCreated(out);
    if (!openMessage) {
      openMessage = {
        id: `msg_${requestId}`,
        outputIndex: nextOutputIndex++,
        text: '',
      };
      out.push(
        namedEvent('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: openMessage.outputIndex,
          item: { id: openMessage.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
        }),
        namedEvent('response.content_part.added', {
          type: 'response.content_part.added',
          item_id: openMessage.id,
          output_index: openMessage.outputIndex,
          content_index: 0,
          part: { type: 'output_text', text: '' },
        }),
      );
    }
    return openMessage;
  };

  const closeMessage = (out: string[]) => {
    if (!openMessage) return;
    const msg = openMessage;
    openMessage = null;
    const completed: Record<string, unknown> = {
      id: msg.id,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: msg.text }],
    };
    completedOutput.push(completed);
    out.push(
      namedEvent('response.output_text.done', {
        type: 'response.output_text.done',
        item_id: msg.id,
        output_index: msg.outputIndex,
        content_index: 0,
        text: msg.text,
      }),
      namedEvent('response.content_part.done', {
        type: 'response.content_part.done',
        item_id: msg.id,
        output_index: msg.outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: msg.text },
      }),
      namedEvent('response.output_item.done', {
        type: 'response.output_item.done',
        output_index: msg.outputIndex,
        item: completed,
      }),
    );
  };

  const finalize = (out: string[]) => {
    if (finalized || failed) return;
    finalized = true;
    ensureCreated(out);
    closeReasoning(out);
    closeMessage(out);

    for (const entry of callOrder) {
      if (!entry.name) continue;
      if (!entry.added) {
        entry.added = true;
        out.push(
          namedEvent('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: entry.outputIndex,
            item: {
              id: entry.itemId,
              type: 'function_call',
              status: 'in_progress',
              call_id: entry.callId,
              name: entry.name,
              arguments: '',
            },
          }),
        );
        if (entry.args.length > 0) {
          out.push(
            namedEvent('response.function_call_arguments.delta', {
              type: 'response.function_call_arguments.delta',
              item_id: entry.itemId,
              output_index: entry.outputIndex,
              delta: entry.args,
            }),
          );
        }
      }
      const finalArgs = entry.args.length > 0 ? entry.args : '{}';
      const completed: Record<string, unknown> = {
        id: entry.itemId,
        type: 'function_call',
        status: 'completed',
        call_id: entry.callId,
        name: entry.name,
        arguments: finalArgs,
      };
      completedOutput.push(completed);
      out.push(
        namedEvent('response.function_call_arguments.done', {
          type: 'response.function_call_arguments.done',
          item_id: entry.itemId,
          output_index: entry.outputIndex,
          arguments: finalArgs,
        }),
        namedEvent('response.output_item.done', {
          type: 'response.output_item.done',
          output_index: entry.outputIndex,
          item: completed,
        }),
      );
    }

    for (const opaque of lateOpaques) {
      const id = nextReasoningId();
      const outputIndex = nextOutputIndex++;
      const completed: Record<string, unknown> = {
        id,
        type: 'reasoning',
        status: 'completed',
        summary: [],
        encrypted_content: opaque,
      };
      completedOutput.push(completed);
      out.push(
        namedEvent('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: outputIndex,
          item: { id, type: 'reasoning', status: 'in_progress', summary: [] },
        }),
        namedEvent('response.output_item.done', {
          type: 'response.output_item.done',
          output_index: outputIndex,
          item: completed,
        }),
      );
    }

    out.push(
      namedEvent('response.completed', {
        type: 'response.completed',
        response: {
          id: responseId,
          object: 'response',
          created_at: createdAt,
          status: 'completed',
          model,
          output: completedOutput,
          usage: buildResponsesUsage(usage),
        },
      }),
    );
  };

  const processLine = (rawLine: string, out: string[]) => {
    const line = rawLine.replace(/\r$/, '');
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload.length === 0) return;
    if (payload === '[DONE]') {
      finalize(out);
      return;
    }

    let chunk: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(payload);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      chunk = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (chunk.error !== undefined) {
      failed = true;
      const errObj = recordOf(chunk.error);
      const errorBody =
        typeof chunk.error === 'string'
          ? { code: 'upstream_error', message: chunk.error }
          : {
              code: stringOf(errObj.code) || stringOf(errObj.type) || 'upstream_error',
              message: stringOf(errObj.message) || JSON.stringify(chunk.error),
            };
      out.push(
        namedEvent('response.failed', {
          type: 'response.failed',
          response: {
            id: responseId,
            object: 'response',
            created_at: createdAt,
            status: 'failed',
            model,
            error: errorBody,
            output: completedOutput,
          },
        }),
      );
      return;
    }

    const chunkModel = stringOf(chunk.model);
    if (chunkModel) model = chunkModel;
    const chunkCreated = numOf(chunk.created);
    if (!createdSent && chunkCreated > 0) createdAt = chunkCreated;

    if (chunk.usage !== undefined && chunk.usage !== null) {
      const u = readChatUsage(chunk.usage);
      usage.input = Math.max(usage.input, u.input);
      usage.cached = Math.max(usage.cached, u.cached);
      usage.output = Math.max(usage.output, u.output);
      usage.reasoning = Math.max(usage.reasoning, u.reasoning);
    }

    const choice = recordOf(listOf(chunk.choices)[0]);
    const delta = recordOf(choice.delta);

    const reasoningText =
      stringOf(delta.reasoning_text) || stringOf(delta.reasoning_content) || stringOf(delta.reasoning);
    const reasoningOpaque = stringOf(delta.reasoning_opaque);
    const contentText = stringOf(delta.content);
    const toolCalls = listOf(delta.tool_calls);

    if (reasoningText.length > 0) {
      const item = ensureReasoningOpen(out, true);
      item.summaryText += reasoningText;
      out.push(
        namedEvent('response.reasoning_summary_text.delta', {
          type: 'response.reasoning_summary_text.delta',
          item_id: item.id,
          output_index: item.outputIndex,
          summary_index: 0,
          delta: reasoningText,
        }),
      );
    }

    // 签名必须在关闭 reasoning 之前读入：Copilot 常在同一帧同时下发 reasoning_opaque 与 content/tool_calls。
    if (reasoningOpaque.length > 0) {
      if (openReasoning) {
        openReasoning.encryptedContent = reasoningOpaque;
      } else if (!openMessage && callOrder.length === 0) {
        const item = ensureReasoningOpen(out, false);
        item.encryptedContent = reasoningOpaque;
      } else {
        lateOpaques.push(reasoningOpaque);
      }
    }

    if (contentText.length > 0) {
      closeReasoning(out);
      const msg = ensureMessageOpen(out);
      msg.text += contentText;
      out.push(
        namedEvent('response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: msg.id,
          output_index: msg.outputIndex,
          content_index: 0,
          delta: contentText,
        }),
      );
    }

    if (toolCalls.length > 0) {
      closeReasoning(out);
      closeMessage(out);
      ensureCreated(out);
      for (const tcRaw of toolCalls) {
        const tc = recordOf(tcRaw);
        const chatIndex = typeof tc.index === 'number' ? tc.index : 0;
        const fn = recordOf(tc.function);
        const callId = stringOf(tc.id);
        const name = stringOf(fn.name);
        const argsDelta = stringOf(fn.arguments);

        let entry = calls.get(chatIndex);
        if (!entry || (callId.length > 0 && entry.explicitId && entry.callId !== callId)) {
          callSeq += 1;
          entry = {
            outputIndex: nextOutputIndex++,
            itemId: `fc_${requestId}_${callSeq}`,
            callId: callId || `call_${callSeq}`,
            explicitId: callId.length > 0,
            name,
            args: '',
            added: false,
          };
          calls.set(chatIndex, entry);
          callOrder.push(entry);
        } else {
          if (callId.length > 0 && !entry.explicitId) {
            entry.callId = callId;
            entry.explicitId = true;
          }
          if (name.length > 0 && !entry.name) entry.name = name;
        }

        if (!entry.added && entry.name.length > 0) {
          entry.added = true;
          out.push(
            namedEvent('response.output_item.added', {
              type: 'response.output_item.added',
              output_index: entry.outputIndex,
              item: {
                id: entry.itemId,
                type: 'function_call',
                status: 'in_progress',
                call_id: entry.callId,
                name: entry.name,
                arguments: '',
              },
            }),
          );
          if (entry.args.length > 0) {
            out.push(
              namedEvent('response.function_call_arguments.delta', {
                type: 'response.function_call_arguments.delta',
                item_id: entry.itemId,
                output_index: entry.outputIndex,
                delta: entry.args,
              }),
            );
          }
        }

        if (argsDelta.length > 0) {
          entry.args += argsDelta;
          if (entry.added) {
            out.push(
              namedEvent('response.function_call_arguments.delta', {
                type: 'response.function_call_arguments.delta',
                item_id: entry.itemId,
                output_index: entry.outputIndex,
                delta: argsDelta,
              }),
            );
          }
        }
      }
    }
  };

  let buffer = '';
  let closed = false;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed) return;
      let enqueued = false;
      const emit = (frames: string[]) => {
        for (const frame of frames) {
          enqueued = true;
          controller.enqueue(encoder.encode(frame));
        }
      };

      try {
        while (!enqueued) {
          const { value, done } = await reader.read();
          const out: string[] = [];

          if (value) {
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            for (const line of lines) processLine(line, out);
          }

          if (!done) {
            emit(out);
            continue;
          }

          closed = true;
          buffer += decoder.decode();
          if (buffer.length > 0) {
            for (const line of buffer.split('\n')) processLine(line, out);
            buffer = '';
          }
          finalize(out);
          emit(out);
          controller.close();
          return;
        }
      } catch (error) {
        closed = true;
        controller.error(error);
      }
    },
    cancel() {
      void reader.cancel();
    },
  });
}

export type CopilotResponsesDispatch = {
  /** 把转译后的 Copilot `/chat/completions` 请求体发给上游。 */
  send: (copilotChatBody: string) => Promise<Response>;
  /** 已经过路由/会话/策略处理后的标准 OpenAI Responses 请求体（传已解析对象可避免大请求体二次 JSON.parse）。 */
  body: string | Record<string, unknown>;
  model: string;
  stream: boolean;
  requestId: string;
  systemSlot?: SystemSlotPolicy;
};

/**
 * 以标准 OpenAI Responses 契约调用 GitHub Copilot 的 `/chat/completions` 端点：
 *   - 请求侧：Responses JSON → Copilot Chat JSON（保留思考签名、系统槽位置、缓存键与用量开关）；
 *   - 响应侧：非 2xx 原样放行；200 流式转为 Responses SSE，200 非流式转为 Responses JSON。
 */
export async function sendCopilotResponses(input: CopilotResponsesDispatch): Promise<Response> {
  const reply = await input.send(
    encodeCopilotChatRequest(input.body, input.model, {
      systemSlot: input.systemSlot,
      stream: input.stream,
    }),
  );
  if (!reply.ok) return reply;

  if (input.stream) {
    if (!reply.body) return reply;
    const headers = new Headers(reply.headers);
    headers.set('Content-Type', 'text/event-stream; charset=utf-8');
    headers.delete('Content-Length');
    return new Response(copilotChatStreamToResponses(reply.body, input.requestId, input.model), {
      status: reply.status,
      headers,
    });
  }

  const json = await reply.json<Record<string, unknown>>();
  const translated = copilotChatJsonToResponses(json, input.requestId, input.model);
  const headers = new Headers(reply.headers);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.delete('Content-Length');
  return new Response(JSON.stringify(translated), {
    status: reply.status,
    headers,
  });
}
