import { describe, expect, it } from 'vitest';

import { dialectCodecFor } from '../src/codecs';
import {
  copilotChatJsonToResponses,
  copilotChatStreamToResponses,
  encodeCopilotChatRequest,
  sendCopilotResponses,
} from '../src/copilot-responses';
import {
  carriesFinalUsage,
  carriesOutput,
  readAnswer,
  stampStreamCost,
  streamError,
  usageSniffer,
  type NormMeta,
} from '../src/dialects';

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

type SseFrame = { event: string; data: Record<string, unknown>; rawData: string };

function parseSse(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of text.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = '';
    let rawData = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) rawData = line.slice(5).trim();
    }
    if (!rawData) continue;
    frames.push({ event, data: JSON.parse(rawData) as Record<string, unknown>, rawData });
  }
  return frames;
}

const dummyMeta: NormMeta = {
  request_id: 'req_test',
  fee_nanos: 123_456,
  gas_fee_nanos: 300,
  gas_billed_nanos: 300,
  token_nanos: 123_156,
  token_billed_nanos: 123_156,
  token_self_nanos: 0,
  input_tokens: 1000,
  cached_tokens: 900,
  output_tokens: 50,
  audio_ms: 0,
  audio_characters: 0,
  image_count: 0,
  image_pixels: 0,
  unbilled_nanos: 0,
  balance_nanos: 999_000,
  latency_ms: 420,
  host: 'api.githubcopilot.com',
  pool: false,
};

describe('encodeCopilotChatRequest（Responses → Copilot /chat/completions）', () => {
  it('默认 leading-only：顶层 instructions 与开头连续 system/developer 进首条 system，后段原地降级成 <system-note>', () => {
    const body = JSON.stringify({
      model: 'gemini-4-neon',
      instructions: 'base policy',
      stream: true,
      prompt_cache_key: 'ses_abc',
      reasoning: { effort: 'high' },
      max_output_tokens: 8192,
      temperature: 0.2,
      top_p: 0.9,
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'dev policy' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '[spend] 1 turn' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] },
      ],
    });

    const out = JSON.parse(encodeCopilotChatRequest(body, 'gemini-4-neon'));
    expect(out.model).toBe('gemini-4-neon');
    expect(out.stream).toBe(true);
    expect(out.stream_options).toEqual({ include_usage: true });
    expect(out.prompt_cache_key).toBe('ses_abc');
    expect(out.reasoning_effort).toBe('high');
    expect(out.max_tokens).toBe(8192);
    expect(out.temperature).toBe(0.2);
    expect(out.top_p).toBe(0.9);
    expect(out.messages).toEqual([
      { role: 'system', content: 'base policy\n\ndev policy' },
      { role: 'user', content: 'hello' },
      { role: 'user', content: '<system-note>\n[spend] 1 turn' },
      { role: 'user', content: 'continue' },
    ]);
  });

  it('hoist-all：把后段 system/developer 折回首条 system', () => {
    const body = JSON.stringify({
      model: 'gemini-4-neon',
      instructions: 'base policy',
      input: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'message', role: 'developer', content: '[spend] 1 turn' },
      ],
    });

    const out = JSON.parse(encodeCopilotChatRequest(body, 'gemini-4-neon', { systemSlot: 'hoist-all' }));
    expect(out.messages).toEqual([
      { role: 'system', content: 'base policy\n\n[spend] 1 turn' },
      { role: 'user', content: 'hello' },
    ]);
  });

  it('已签名 reasoning（summary + encrypted_content）完整回放为 reasoning_text + reasoning_opaque 并挂到对应 assistant 轮', () => {
    const body = JSON.stringify({
      model: 'gemini-4-neon',
      stream: true,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'check repo' }] },
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [{ type: 'summary_text', text: 'Need to list files' }],
          encrypted_content: 'opaque_sig_1',
        },
        { type: 'function_call', call_id: 'call_1', name: 'bash', arguments: '{"cmd":"ls"}' },
        { type: 'function_call', call_id: 'call_2', name: 'read', arguments: '{"path":"README.md"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'src\nREADME.md' },
        { type: 'function_call_output', call_id: 'call_2', output: '# Norm' },
        {
          type: 'reasoning',
          id: 'rs_2',
          summary: [{ type: 'summary_text', text: 'Ready to answer' }],
          encrypted_content: 'opaque_sig_2',
        },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Repo looks clean.' }] },
      ],
    });

    const out = JSON.parse(encodeCopilotChatRequest(body, 'gemini-4-neon'));
    expect(out.messages).toEqual([
      { role: 'user', content: 'check repo' },
      {
        role: 'assistant',
        content: null,
        reasoning_opaque: 'opaque_sig_1',
        reasoning_text: 'Need to list files',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"cmd":"ls"}' } },
          { id: 'call_2', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'src\nREADME.md' },
      { role: 'tool', tool_call_id: 'call_2', content: '# Norm' },
      {
        role: 'assistant',
        content: 'Repo looks clean.',
        reasoning_opaque: 'opaque_sig_2',
        reasoning_text: 'Ready to answer',
      },
    ]);
  });

  it('无签名的 reasoning（缺 encrypted_content）绝不单发 reasoning_text，但仍断开 assistant 轮次边界', () => {
    const body = JSON.stringify({
      model: 'gemini-4-neon',
      input: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'previous reply' }] },
        { type: 'reasoning', id: 'rs_unsigned', summary: [{ type: 'summary_text', text: 'from another model' }] },
        { type: 'function_call', call_id: 'call_9', name: 'ping', arguments: '{}' },
      ],
    });

    const out = JSON.parse(encodeCopilotChatRequest(body, 'gemini-4-neon'));
    expect(out.messages).toEqual([
      { role: 'assistant', content: 'previous reply' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'ping', arguments: '{}' } }],
      },
    ]);
    expect(out.messages[1].reasoning_text).toBeUndefined();
    expect(out.messages[1].reasoning_opaque).toBeUndefined();
  });

  it('仅含 encrypted_content（summary 为空）的 reasoning 只写 reasoning_opaque、不写空 reasoning_text', () => {
    const body = JSON.stringify({
      model: 'gemini-4-neon',
      input: [
        { type: 'reasoning', id: 'rs_opaque', summary: [], encrypted_content: 'sig_only' },
        { type: 'function_call', call_id: 'call_1', name: 'ls', arguments: '{}' },
      ],
    });

    const out = JSON.parse(encodeCopilotChatRequest(body, 'gemini-4-neon'));
    expect(out.messages).toEqual([
      {
        role: 'assistant',
        content: null,
        reasoning_opaque: 'sig_only',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
      },
    ]);
    expect('reasoning_text' in out.messages[0]).toBe(false);
  });

  it('多模态用户消息把 input_image 翻成 image_url，tools 过滤非函数内置工具并转换 tool_choice', () => {
    const body = JSON.stringify({
      model: 'gemini-4-neon',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'what is this?' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAA', detail: 'high' },
          ],
        },
      ],
      tools: [
        { type: 'web_search' },
        { type: 'function', name: 'inspect', description: 'inspect image', parameters: { type: 'object' }, strict: true },
      ],
      tool_choice: { type: 'function', name: 'inspect' },
      parallel_tool_calls: false,
      text: { format: { type: 'json_object' } },
    });

    const out = JSON.parse(encodeCopilotChatRequest(body, 'gemini-4-neon'));
    expect(out.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA', detail: 'high' } },
        ],
      },
    ]);
    expect(out.tools).toEqual([
      {
        type: 'function',
        function: { name: 'inspect', description: 'inspect image', parameters: { type: 'object' }, strict: true },
      },
    ]);
    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'inspect' } });
    expect(out.parallel_tool_calls).toBe(false);
    expect(out.response_format).toEqual({ type: 'json_object' });
    expect('stream_options' in out).toBe(false);
  });

  it('多轮工具调用保持严格追加式前缀不变（缓存前缀零重排）', () => {
    const turn1Items = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run step 1 and 2' }] },
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'step 1' }], encrypted_content: 'sig_1' },
      { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{"cmd":"echo 1"}' },
      { type: 'function_call_output', call_id: 'c1', output: '1' },
    ];
    const turn2Items = [
      ...turn1Items,
      { type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: 'step 2' }], encrypted_content: 'sig_2' },
      { type: 'function_call', call_id: 'c2', name: 'bash', arguments: '{"cmd":"echo 2"}' },
      { type: 'function_call_output', call_id: 'c2', output: '2' },
    ];

    const out1 = JSON.parse(encodeCopilotChatRequest(JSON.stringify({ instructions: 'sys', input: turn1Items }), 'gemini-4-neon'));
    const out2 = JSON.parse(encodeCopilotChatRequest(JSON.stringify({ instructions: 'sys', input: turn2Items }), 'gemini-4-neon'));

    expect(out2.messages.slice(0, out1.messages.length)).toEqual(out1.messages);
    expect(out2.messages.length).toBe(out1.messages.length + 2);
  });
});

describe('copilotChatStreamToResponses（Copilot SSE → OpenAI Responses SSE）', () => {
  it('Gemini 思考 + 同帧 reasoning_opaque + 工具调用 + 用量：output_item.done 一次性带齐 encrypted_content，且兼容 Norm 账本/跨方言组件', async () => {
    const sseChunks = [
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        created: 1_775_000_000,
        model: 'gemini-4-neon',
        choices: [{ index: 0, delta: { role: 'assistant', reasoning_text: 'Checking ' }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        created: 1_775_000_000,
        model: 'gemini-4-neon',
        choices: [{ index: 0, delta: { reasoning_text: 'files.' }, finish_reason: null }],
      })}\n\n`,
      // Copilot 常见时序：reasoning_opaque 与首帧 tool_calls 同帧到达
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        created: 1_775_000_000,
        model: 'gemini-4-neon',
        choices: [
          {
            index: 0,
            delta: {
              reasoning_opaque: 'enc_thought_sig_v1',
              tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'read', arguments: '{"path":' } }],
            },
            finish_reason: null,
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        created: 1_775_000_000,
        model: 'gemini-4-neon',
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        created: 1_775_000_000,
        model: 'gemini-4-neon',
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: 'chatcmpl-1',
        created: 1_775_000_000,
        model: 'gemini-4-neon',
        choices: [],
        usage: {
          prompt_tokens: 120_000,
          completion_tokens: 340,
          total_tokens: 120_340,
          prompt_tokens_details: { cached_tokens: 112_000 },
          completion_tokens_details: { reasoning_tokens: 260 },
        },
      })}\n\n`,
      'data: [DONE]\n\n',
    ];

    const outText = await readStreamText(copilotChatStreamToResponses(streamFromChunks(sseChunks), 'req_1', 'gemini-4-neon'));
    const frames = parseSse(outText);

    expect(frames[0].event).toBe('response.created');

    const doneItems = frames
      .filter((f) => f.event === 'response.output_item.done')
      .map((f) => f.data.item as Record<string, unknown>);
    expect(doneItems).toEqual([
      {
        id: 'rs_req_1',
        type: 'reasoning',
        status: 'completed',
        summary: [{ type: 'summary_text', text: 'Checking files.' }],
        encrypted_content: 'enc_thought_sig_v1',
      },
      {
        id: 'fc_req_1_1',
        type: 'function_call',
        status: 'completed',
        call_id: 'call_abc',
        name: 'read',
        arguments: '{"path":"a.ts"}',
      },
    ]);

    const completedFrame = frames[frames.length - 1];
    expect(completedFrame.event).toBe('response.completed');
    expect(carriesFinalUsage('openai-responses', completedFrame.rawData)).toBe(true);
    const stamped = JSON.parse(stampStreamCost('openai-responses', completedFrame.rawData, dummyMeta)!);
    expect(stamped.response.usage).toEqual({
      input_tokens: 120_000,
      input_tokens_details: { cached_tokens: 112_000 },
      output_tokens: 340,
      output_tokens_details: { reasoning_tokens: 260 },
      total_tokens: 120_340,
      cost_usd_nanos: 123_456,
    });
    expect(stamped.response.output).toEqual(doneItems);

    // 验证 Norm 自身的 usageSniffer / carriesOutput / 跨方言 decodeStreamEvents 完全认得这组帧
    const sniffer = usageSniffer('openai-responses');
    const codec = dialectCodecFor('openai-responses');
    const bridgeEvents = [];
    let sawOutput = false;
    for (const f of frames) {
      sniffer.push(f.rawData);
      if (carriesOutput('openai-responses', f.rawData)) sawOutput = true;
      bridgeEvents.push(...codec.decodeStreamEvents(f.rawData));
    }
    expect(sawOutput).toBe(true);
    expect(sniffer.usage()).toEqual({ input: 120_000, cached: 112_000, output: 340 });
    expect(bridgeEvents).toEqual([
      { kind: 'reasoning', text: 'Checking ' },
      { kind: 'reasoning', text: 'files.' },
      { kind: 'tool_start', index: 1, id: 'call_abc', name: 'read' },
      { kind: 'tool_args', index: 1, args: '{"path":' },
      { kind: 'tool_args', index: 1, args: '"a.ts"}' },
    ]);
  });

  it('无明文 reasoning_text、只有 reasoning_opaque 时也落出带 encrypted_content 的 reasoning 条目', async () => {
    const sseChunks = [
      `data: ${JSON.stringify({
        model: 'gemini-4-neon',
        choices: [{ index: 0, delta: { reasoning_opaque: 'opaque_only_sig', content: 'Hello!' }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        model: 'gemini-4-neon',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })}\n\n`,
      'data: [DONE]\n\n',
    ];

    const frames = parseSse(
      await readStreamText(copilotChatStreamToResponses(streamFromChunks(sseChunks), 'req_2', 'gemini-4-neon')),
    );
    const doneItems = frames
      .filter((f) => f.event === 'response.output_item.done')
      .map((f) => f.data.item as Record<string, unknown>);
    expect(doneItems).toEqual([
      {
        id: 'rs_req_2',
        type: 'reasoning',
        status: 'completed',
        summary: [],
        encrypted_content: 'opaque_only_sig',
      },
      {
        id: 'msg_req_2',
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Hello!' }],
      },
    ]);
  });

  it('晚到 reasoning_opaque（在 tool_calls 之后到达）单独落条目且下一轮回放自动折回该 assistant 轮', async () => {
    const sseChunks = [
      `data: ${JSON.stringify({
        model: 'gemini-4-neon',
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'call_late', function: { name: 'pwd', arguments: '' } }] },
            finish_reason: null,
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        model: 'gemini-4-neon',
        choices: [{ index: 0, delta: { reasoning_opaque: 'late_sig_xyz' }, finish_reason: 'tool_calls' }],
      })}\n\n`,
      'data: [DONE]\n\n',
    ];

    const frames = parseSse(
      await readStreamText(copilotChatStreamToResponses(streamFromChunks(sseChunks), 'req_3', 'gemini-4-neon')),
    );
    const completed = frames[frames.length - 1].data.response as { output: Array<Record<string, unknown>> };
    expect(completed.output).toEqual([
      {
        id: 'fc_req_3_1',
        type: 'function_call',
        status: 'completed',
        call_id: 'call_late',
        name: 'pwd',
        arguments: '{}',
      },
      {
        id: 'rs_req_3',
        type: 'reasoning',
        status: 'completed',
        summary: [],
        encrypted_content: 'late_sig_xyz',
      },
    ]);

    // 下一轮把这段 output + tool 结果回放给 encodeCopilotChatRequest，晚到签名折回同一条 assistant 消息
    const nextReq = JSON.parse(
      encodeCopilotChatRequest(
        JSON.stringify({
          input: [
            { type: 'message', role: 'user', content: 'where am i?' },
            ...completed.output,
            { type: 'function_call_output', call_id: 'call_late', output: '/work' },
          ],
        }),
        'gemini-4-neon',
      ),
    );
    expect(nextReq.messages).toEqual([
      { role: 'user', content: 'where am i?' },
      {
        role: 'assistant',
        content: null,
        reasoning_opaque: 'late_sig_xyz',
        tool_calls: [{ id: 'call_late', type: 'function', function: { name: 'pwd', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_late', content: '/work' },
    ]);
  });

  it('TCP 任意分片（跨行切块、CRLF、末尾缺换行）仍能完整转译', async () => {
    const full =
      `data: ${JSON.stringify({ model: 'gemini-4-neon', choices: [{ index: 0, delta: { content: 'split ok' } }] })}\r\n\r\n` +
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } })}`;
    const chunks = [full.slice(0, 17), full.slice(17, 63), full.slice(63)];

    const frames = parseSse(
      await readStreamText(copilotChatStreamToResponses(streamFromChunks(chunks), 'req_4', 'gemini-4-neon')),
    );
    const completed = frames[frames.length - 1].data.response as {
      output: Array<Record<string, unknown>>;
      usage: Record<string, unknown>;
    };
    expect(completed.output).toEqual([
      {
        id: 'msg_req_4',
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'split ok' }],
      },
    ]);
    expect(completed.usage).toEqual({
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 2,
      total_tokens: 12,
    });
  });

  it('上游 SSE 报错帧转成 response.failed 并可被 streamError 识别，不伪造 response.completed', async () => {
    const sseChunks = [
      `data: ${JSON.stringify({ error: { message: 'rate limit exceeded', code: 'rate_limit' } })}\n\n`,
    ];

    const frames = parseSse(
      await readStreamText(copilotChatStreamToResponses(streamFromChunks(sseChunks), 'req_5', 'gemini-4-neon')),
    );
    expect(frames).toHaveLength(1);
    expect(frames[0].event).toBe('response.failed');
    expect(streamError('openai-responses', frames[0].rawData)).toBe('rate limit exceeded');
  });
});

describe('copilotChatJsonToResponses 与 sendCopilotResponses', () => {
  it('非流式 JSON 保留 reasoning_text / reasoning_opaque / content / tool_calls / usage，且被 readAnswer 正确读取', () => {
    const responsesJson = copilotChatJsonToResponses(
      {
        id: 'chatcmpl-nonstream',
        created: 1_775_000_001,
        model: 'gemini-4-neon',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              reasoning_text: 'Thinking...',
              reasoning_opaque: 'sig_nonstream',
              content: 'Final answer.',
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'noop', arguments: '' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: {
          prompt_tokens: 500,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 450 },
        },
      },
      'req_json',
      'gemini-4-neon',
    );

    expect(responsesJson.output).toEqual([
      {
        id: 'rs_req_json',
        type: 'reasoning',
        status: 'completed',
        summary: [{ type: 'summary_text', text: 'Thinking...' }],
        encrypted_content: 'sig_nonstream',
      },
      {
        id: 'msg_req_json',
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Final answer.' }],
      },
      {
        id: 'fc_req_json_1',
        type: 'function_call',
        status: 'completed',
        call_id: 'call_1',
        name: 'noop',
        arguments: '{}',
      },
    ]);

    const core = readAnswer('openai-responses', responsesJson);
    expect(core.text).toBe('Final answer.');
    expect(core.reasoning).toBe('Thinking...');
    expect(core.toolCalls).toEqual([{ id: 'call_1', name: 'noop', arguments: '{}' }]);
    expect(core.usage).toEqual({ input: 500, cached: 450, output: 40 });
  });

  it('sendCopilotResponses：非 2xx 响应原样透传；200 非流式自动转为 Responses JSON', async () => {
    const errRes = await sendCopilotResponses({
      send: async () => new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400 }),
      body: JSON.stringify({ model: 'gemini-4-neon', input: 'hi' }),
      model: 'gemini-4-neon',
      stream: false,
      requestId: 'req_err',
    });
    expect(errRes.status).toBe(400);
    expect(await errRes.json()).toEqual({ error: { message: 'bad request' } });

    let sentBody = '';
    const okRes = await sendCopilotResponses({
      send: async (copilotBody) => {
        sentBody = copilotBody;
        return new Response(
          JSON.stringify({
            model: 'gemini-4-neon',
            choices: [{ index: 0, message: { role: 'assistant', reasoning_opaque: 'sig_ok', content: 'pong' } }],
            usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 8 } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
      body: JSON.stringify({ model: 'gemini-4-neon', input: 'ping', prompt_cache_key: 'ses_1' }),
      model: 'gemini-4-neon',
      stream: false,
      requestId: 'req_ok',
    });

    expect(JSON.parse(sentBody)).toEqual({
      model: 'gemini-4-neon',
      messages: [{ role: 'user', content: 'ping' }],
      stream: false,
      prompt_cache_key: 'ses_1',
    });
    expect(okRes.status).toBe(200);
    const body = await okRes.json<{ object: string; output: Array<Record<string, unknown>> }>();
    expect(body.object).toBe('response');
    expect(body.output[0]).toMatchObject({ type: 'reasoning', encrypted_content: 'sig_ok' });
    expect(body.output[1]).toMatchObject({ type: 'message', content: [{ type: 'output_text', text: 'pong' }] });
  });

  it("encodeCopilotChatRequest：直接传已解析对象与 JSON 字符串输出字节完全一致", () => {
    const payload = {
      model: "gemini-4-neon",
      instructions: "Be concise.",
      prompt_cache_key: "ses_obj",
      input: [
        { role: "user", content: [{ type: "input_text", text: "Hello" }] },
        {
          type: "function_call",
          call_id: "call_1",
          name: "view_image",
          arguments: JSON.stringify({ path: "/tmp/a.png" }),
        },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [
            { type: "input_text", text: "Image attached" },
            { type: "input_image", image_url: "data:image/png;base64,AAA", detail: "high" },
          ],
        },
      ],
    };

    const fromString = encodeCopilotChatRequest(JSON.stringify(payload), "gemini-4-neon", { stream: true });
    const fromObject = encodeCopilotChatRequest(payload, "gemini-4-neon", { stream: true });
    expect(fromObject).toBe(fromString);
  });

  it("function_call_output 含 input_image：单图与并行多图工具结果紧随 tool 批汇总为单条 user 消息，且跨轮前缀稳定", () => {
    const turn1 = {
      model: "gemini-4-neon",
      input: [
        { role: "user", content: "对比这两张图" },
        { type: "function_call", call_id: "call_1", name: "view_image", arguments: '{"path":"a.png"}' },
        { type: "function_call", call_id: "call_2", name: "view_image", arguments: '{"path":"b.png"}' },
        {
          type: "function_call_output",
          call_id: "call_1",
          output: [{ type: "input_image", image_url: "data:image/png;base64,IMG1" }],
        },
        {
          type: "function_call_output",
          call_id: "call_2",
          output: [
            { type: "input_text", text: "截图 b 说明" },
            { type: "input_image", image_url: "data:image/png;base64,IMG2", detail: "auto" },
          ],
        },
      ],
    };

    const req1 = JSON.parse(encodeCopilotChatRequest(turn1, "gemini-4-neon", { stream: false }));
    expect(req1.messages).toEqual([
      { role: "user", content: "对比这两张图" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "view_image", arguments: '{"path":"a.png"}' } },
          { id: "call_2", type: "function", function: { name: "view_image", arguments: '{"path":"b.png"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "[image attached in following user message]" },
      { role: "tool", tool_call_id: "call_2", content: "截图 b 说明" },
      {
        role: "user",
        content: [
          { type: "text", text: "Images returned by tool call(s):" },
          { type: "image_url", image_url: { url: "data:image/png;base64,IMG1" } },
          { type: "image_url", image_url: { url: "data:image/png;base64,IMG2", detail: "auto" } },
        ],
      },
    ]);

    // 下一轮追加 assistant 回复与新用户提问后，前 5 条消息应保持字节级一致以命中 prompt cache
    const turn2 = {
      model: "gemini-4-neon",
      input: [
        ...turn1.input,
        { role: "assistant", content: [{ type: "output_text", text: "图 A 是红色，图 B 是蓝色。" }] },
        { role: "user", content: "谢谢" },
      ],
    };
    const req2 = JSON.parse(encodeCopilotChatRequest(turn2, "gemini-4-neon", { stream: false }));
    expect(req2.messages.slice(0, 5)).toEqual(req1.messages);
    expect(req2.messages.slice(5)).toEqual([
      { role: "assistant", content: "图 A 是红色，图 B 是蓝色。" },
      { role: "user", content: "谢谢" },
    ]);
  });

  it("sendCopilotResponses：接受对象入参并完整透传工具图片", async () => {
    let sentBody = "";
    const res = await sendCopilotResponses({
      send: async (copilotBody) => {
        sentBody = copilotBody;
        return new Response(
          JSON.stringify({
            model: "gemini-4-neon",
            choices: [{ index: 0, message: { role: "assistant", content: "这是一只粉红小猪。" } }],
            usage: { prompt_tokens: 1200, completion_tokens: 10 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      body: {
        model: "gemini-4-neon",
        prompt_cache_key: "ses_img",
        input: [
          { role: "user", content: "看图" },
          { type: "function_call", call_id: "c1", name: "view_image", arguments: "{}" },
          {
            type: "function_call_output",
            call_id: "c1",
            output: [{ type: "input_image", image_url: "data:image/png;base64,PIG" }],
          },
        ],
      },
      model: "gemini-4-neon",
      stream: false,
      requestId: "req_img",
    });

    expect(res.status).toBe(200);
    const forwarded = JSON.parse(sentBody);
    expect(forwarded.prompt_cache_key).toBe("ses_img");
    expect(forwarded.messages.at(-1)).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Images returned by tool call(s):" },
        { type: "image_url", image_url: { url: "data:image/png;base64,PIG" } },
      ],
    });
  });
});
