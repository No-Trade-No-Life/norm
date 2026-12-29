import { describe, expect, it } from 'vitest';

import { carriesOutput, readAnswer, parseInbound, renderInbound, streamEmitter } from '../src/dialects';
import { dialectCodecFor } from '../src/codecs';
import type { NormMeta } from '../src/dialects';

/**
 * 推理（思考）的透传契约。
 *
 * 桥接最容易被丢掉的就是这一层：`reasoning` 不是回答，客户端却正是为了它才把档位调高的。
 * 所以这里钉三件事——档位进得去上游、思考出得来、出来时挂在**自己的条目**上
 * （Responses 的增量事件必须有 item 可挂，否则下游按协议整段丢掉）。
 */

const norm: NormMeta = {
  request_id: 'req_1',
  fee_nanos: 0,
  gas_fee_nanos: 0,
  gas_billed_nanos: 0,
  token_nanos: 0,
  token_billed_nanos: 0,
  token_self_nanos: 0,
  input_tokens: 10,
  cached_tokens: 0,
  output_tokens: 5,
  audio_ms: 0,
  audio_characters: 0,
  image_count: 0,
  image_pixels: 0,
  unbilled_nanos: 0,
  balance_nanos: null,
  latency_ms: 1,
  host: 'norm.test',
  pool: false,
};

const frames = (chunks: string[]) => chunks.map((chunk) => chunk.split('\n').find((line) => line.startsWith('data: '))!.slice(6));

describe('推理档位', () => {
  it('Responses 的 reasoning.effort 落到 Chat 上游的 reasoning_effort 上', () => {
    const body = parseInbound(
      'openai-responses',
      { model: 'deepseek-v4.1-flash', input: [{ role: 'user', content: '你好' }], reasoning: { effort: 'max', summary: 'auto' } },
      'deepseek-v4.1-flash',
      true,
    );
    expect(body.reasoning_effort).toBe('max');
    const wire = dialectCodecFor('openai-chat').encodeRequest(body, 'deepseek-v4.1-flash') as Record<string, unknown>;
    expect(wire.reasoning_effort).toBe('max');
  });

  it('Chat 的 reasoning_effort 落到 Responses 上游的 reasoning.effort 上', () => {
    const body = parseInbound(
      'openai-chat',
      { model: 'm', messages: [{ role: 'user', content: '你好' }], reasoning_effort: 'high' },
      'm',
      true,
    );
    const wire = dialectCodecFor('openai-responses').encodeRequest(body, 'm') as Record<string, unknown>;
    expect(wire.reasoning).toEqual({ effort: 'high' });
  });

  it('没说档位就不往上游加字段', () => {
    const body = parseInbound('openai-responses', { model: 'm', input: [] }, 'm', false);
    expect(body.reasoning_effort).toBeUndefined();
    const wire = dialectCodecFor('openai-chat').encodeRequest(body, 'm') as Record<string, unknown>;
    expect('reasoning_effort' in wire).toBe(false);
  });
});

describe('思考的读出与再渲染', () => {
  it('Chat 上游的 reasoning_content 在非流式 Responses 里是自己的条目', () => {
    const answer = readAnswer('openai-chat', {
      choices: [{ message: { role: 'assistant', content: '答案', reasoning_content: '我想了想' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    });
    expect(answer.reasoning).toBe('我想了想');
    expect(answer.text).toBe('答案');

    const rendered = renderInbound('openai-responses', answer, norm) as { output: Record<string, unknown>[] };
    expect(rendered.output[0].type).toBe('reasoning');
    expect(rendered.output[0].summary).toEqual([{ type: 'summary_text', text: '我想了想' }]);
    expect(rendered.output[1].type).toBe('message');
  });

  it('Responses 上游的 reasoning 条目两种写法都读得出来', () => {
    const fromSummary = readAnswer('openai-responses', {
      output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: '摘要' }] }, { type: 'message', content: [{ type: 'output_text', text: '答' }] }],
    });
    expect(fromSummary.reasoning).toBe('摘要');
    expect(fromSummary.text).toBe('答');

    const fromContent = readAnswer('openai-responses', {
      output: [{ type: 'reasoning', content: [{ type: 'text', text: '原文' }] }],
    });
    expect(fromContent.reasoning).toBe('原文');
    expect(fromContent.text).toBe('');
  });

  it('Chat 上游的思考增量先声明条目，再挂着它吐增量', () => {
    const emitter = streamEmitter('openai-responses', 'req_1', 'deepseek-v4.1-flash');
    const events = [
      ...emitter.head(),
      ...emitter.reasoning('先想'),
      ...emitter.delta('再说'),
      ...emitter.tail({
        text: '再说',
        reasoning: '先想',
        toolCalls: [],
        model: 'deepseek-v4.1-flash',
        usage: { input: 1, cached: 0, output: 2 },
        createdAt: 0,
      }, norm),
    ].map((chunk) => JSON.parse(chunk.split('\n').find((line) => line.startsWith('data: '))!.slice(6)));

    const added = events.filter((event) => event.type === 'response.output_item.added');
    expect(added.map((event) => event.item.type)).toEqual(['reasoning', 'message']);
    // 序号是一条条排下去的：思考 0，消息 1。
    expect(added.map((event) => event.output_index)).toEqual([0, 1]);

    const deltas = events.filter((event) => event.type === 'response.reasoning_summary_text.delta');
    expect(deltas.map((event) => event.delta)).toEqual(['先想']);
    expect(deltas[0].item_id).toBe(added[0].item.id);

    const completed = events.at(-1)!;
    expect(completed.response.output.map((item: Record<string, unknown>) => item.type)).toEqual(['reasoning', 'message']);
  });

  it('没有思考的上游连 reasoning 条目都不出现', () => {
    const emitter = streamEmitter('openai-responses', 'req_1', 'm');
    const events = [
      ...emitter.head(),
      ...emitter.delta('只说这个'),
      ...emitter.tail({ text: '只说这个', reasoning: '', toolCalls: [], model: 'm', usage: { input: 1, cached: 0, output: 2 }, createdAt: 0 }, norm),
    ].map((chunk) => JSON.parse(chunk.split('\n').find((line) => line.startsWith('data: '))!.slice(6)));

    expect(events.some((event) => event.type?.toString().startsWith('response.reasoning'))).toBe(false);
    expect(events.at(-1)!.response.output.map((item: Record<string, unknown>) => item.type)).toEqual(['message']);
  });
});

describe('Responses reasoning 隔离与跨方言渲染', () => {
  it('reasoning.content[] 与 message.output_text 并存时绝不将思考泄漏进 AnswerCore.text', () => {
    const answer = readAnswer('openai-responses', {
      model: 'deepseek-v4-pro',
      output: [
        {
          id: 'rs_1',
          type: 'reasoning',
          summary: [],
          content: [{ type: 'reasoning_text', text: '让我一步步推导' }],
        },
        {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: '最终结论是 42。' }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 20 },
    });

    expect(answer.reasoning).toBe('让我一步步推导');
    expect(answer.text).toBe('最终结论是 42。');

    const chat = renderInbound('openai-chat', answer, norm) as {
      choices: Array<{ message: { content: string | null; reasoning_content?: string } }>;
    };
    expect(chat.choices[0].message.content).toBe('最终结论是 42。');
    expect(chat.choices[0].message.reasoning_content).toBe('让我一步步推导');

    const anthropic = renderInbound('anthropic-messages', answer, norm) as {
      content: Array<{ type: string; thinking?: string; text?: string }>;
    };
    expect(anthropic.content).toEqual([
      { type: 'thinking', thinking: '让我一步步推导' },
      { type: 'text', text: '最终结论是 42。' },
    ]);

    const gemini = renderInbound('google-gemini', answer, norm) as {
      candidates: Array<{ content: { parts: Array<{ text?: string; thought?: boolean }> } }>;
    };
    expect(gemini.candidates[0].content.parts).toEqual([
      { text: '让我一步步推导', thought: true },
      { text: '最终结论是 42。' },
    ]);
  });

  it('仅返回 reasoning 条目（如 max_output_tokens 耗尽在思考阶段）时正文为空串、思考保留在 reasoning', () => {
    const answer = readAnswer('openai-responses', {
      model: 'deepseek-v4-pro',
      status: 'incomplete',
      output: [
        {
          id: 'rs_only',
          type: 'reasoning',
          summary: [],
          content: [{ type: 'reasoning_text', text: '还没想完就撞到上限了' }],
        },
      ],
      usage: { input_tokens: 10, output_tokens: 16 },
    });

    expect(answer.text).toBe('');
    expect(answer.reasoning).toBe('还没想完就撞到上限了');

    const chat = renderInbound('openai-chat', answer, norm) as {
      choices: Array<{ message: { content: string | null; reasoning_content?: string } }>;
    };
    expect(chat.choices[0].message.content).toBe('');
    expect(chat.choices[0].message.reasoning_content).toBe('还没想完就撞到上限了');

    const anthropic = renderInbound('anthropic-messages', answer, norm) as {
      content: Array<{ type: string; thinking?: string; text?: string }>;
    };
    expect(anthropic.content).toEqual([
      { type: 'thinking', thinking: '还没想完就撞到上限了' },
      { type: 'text', text: '' },
    ]);

    const gemini = renderInbound('google-gemini', answer, norm) as {
      candidates: Array<{ content: { parts: Array<{ text?: string; thought?: boolean }> } }>;
    };
    expect(gemini.candidates[0].content.parts).toEqual([
      { text: '还没想完就撞到上限了', thought: true },
      { text: '' },
    ]);
  });

  it('Responses 流式桥接正确分离 reasoning_text / reasoning_summary_text / output_text 且不因 done 帧重复泄漏', () => {
    const codec = dialectCodecFor('openai-responses');

    const rawReasoningDelta = JSON.stringify({
      type: 'response.reasoning_text.delta',
      output_index: 0,
      delta: '先推导',
    });
    expect(codec.decodeStreamEvents(rawReasoningDelta)).toEqual([{ kind: 'reasoning', text: '先推导' }]);
    expect(carriesOutput('openai-responses', rawReasoningDelta)).toBe(true);

    const summaryDelta = JSON.stringify({
      type: 'response.reasoning_summary_text.delta',
      output_index: 0,
      delta: '摘要片段',
    });
    expect(codec.decodeStreamEvents(summaryDelta)).toEqual([{ kind: 'reasoning', text: '摘要片段' }]);
    expect(carriesOutput('openai-responses', summaryDelta)).toBe(true);

    const outputDelta = JSON.stringify({
      type: 'response.output_text.delta',
      output_index: 1,
      delta: '正文回答',
    });
    expect(codec.decodeStreamEvents(outputDelta)).toEqual([{ kind: 'text', text: '正文回答' }]);
    expect(carriesOutput('openai-responses', outputDelta)).toBe(true);

    const reasoningItemDone = JSON.stringify({
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        id: 'rs_1',
        type: 'reasoning',
        content: [{ type: 'reasoning_text', text: '先推导' }],
      },
    });
    expect(codec.decodeStreamEvents(reasoningItemDone)).toEqual([]);
    expect(carriesOutput('openai-responses', reasoningItemDone)).toBe(false);
  });

  it('Anthropic 非流式 thinking 块即便误带 text 字段也不会泄漏进 AnswerCore.text', () => {
    const answer = readAnswer('anthropic-messages', {
      model: 'claude-sonnet-4-5',
      content: [
        { type: 'thinking', thinking: '内部思考', text: '不应泄漏' },
        { type: 'text', text: '正式回答' },
      ],
      usage: { input_tokens: 5, output_tokens: 10 },
    });
    expect(answer.reasoning).toBe('内部思考');
    expect(answer.text).toBe('正式回答');
  });

  it('Chat 的 max_tokens 与 max_completion_tokens 正确映射到 Responses 的 max_output_tokens', () => {
    const bodyFromMax = parseInbound(
      'openai-chat',
      { model: 'deepseek-v4-pro', messages: [{ role: 'user', content: 'hi' }], max_tokens: 128 },
      'deepseek-v4-pro',
      false,
    );
    const wireFromMax = dialectCodecFor('openai-responses').encodeRequest(bodyFromMax, 'deepseek-v4-pro') as Record<string, unknown>;
    expect(wireFromMax.max_output_tokens).toBe(128);

    const bodyFromCompletion = parseInbound(
      'openai-chat',
      { model: 'deepseek-v4-pro', messages: [{ role: 'user', content: 'hi' }], max_tokens: 128, max_completion_tokens: 256 },
      'deepseek-v4-pro',
      false,
    );
    const wireFromCompletion = dialectCodecFor('openai-responses').encodeRequest(bodyFromCompletion, 'deepseek-v4-pro') as Record<string, unknown>;
    expect(wireFromCompletion.max_output_tokens).toBe(256);
  });
});
