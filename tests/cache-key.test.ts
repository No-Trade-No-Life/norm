import { describe, expect, it } from 'vitest';

import { PROTOCOLS, protocolFor } from '../src/protocols';
import { sessionIdFor, withPromptCacheKey } from '../src/sessions';

/**
 * 池化上游（GitHub Copilot）靠请求体里一个稳定的字符串把同一段对话钉在同一台后端引擎上。
 * 缺了它，同一个账户的相邻请求会在副本之间随机落点，每换一台就把整个前缀重算一遍：实测
 * 10–15 万 token 的线程在 4% 与 99% 之间跳，前后只差 30 秒（`cached_tokens` 恰好落回
 * 公共静态前缀的 6,185）。所以这里钉两件事：谁声明了它、补出去的形状对不对。
 */
describe('prompt_cache_key 亲和键', () => {
  it('只有 github-copilot 声明它，其余协议一个字节都不多发', () => {
    expect(PROTOCOLS.filter((protocol) => protocolFor(protocol).prompt_cache_key === true)).toEqual(['github-copilot']);
  });

  it('只有 github-copilot 用请求头亲和键，头名是 CAPI 认的 X-Interaction-Id', () => {
    const declared = PROTOCOLS.filter((protocol) => protocolFor(protocol).prompt_cache_header !== undefined);
    expect(declared).toEqual(['github-copilot']);
    expect(protocolFor('github-copilot').prompt_cache_header).toBe('X-Interaction-Id');
  });

  it('补在请求体上，原有字段一个不动', () => {
    const out = JSON.parse(withPromptCacheKey(JSON.stringify({ model: 'gemini-4-neon', stream: true }), 'ses_abc'));
    expect(out).toEqual({ model: 'gemini-4-neon', stream: true, prompt_cache_key: 'ses_abc' });
  });

  it('同一个会话反复调用结果一致，不同会话不同——否则钉不住也分不开', () => {
    const same = withPromptCacheKey('{"model":"m"}', 'ses_a');
    expect(same).toBe(withPromptCacheKey('{"model":"m"}', 'ses_a'));
    expect(same).not.toBe(withPromptCacheKey('{"model":"m"}', 'ses_b'));
  });

  it('调用方自报的明文值一律被覆盖：上行的只能是哈希后的会话 id', () => {
    const out = JSON.parse(withPromptCacheKey('{"prompt_cache_key":"raw-thread-id"}', 'ses_abc'));
    expect(out.prompt_cache_key).toBe('ses_abc');
    expect(JSON.stringify(out)).not.toContain('raw-thread-id');
  });

  it('不是 JSON 对象就原样发出去，不为了补一个字段把请求搞坏', () => {
    expect(withPromptCacheKey('not json', 'ses_a')).toBe('not json');
    expect(withPromptCacheKey('[1,2]', 'ses_a')).toBe('[1,2]');
    expect(withPromptCacheKey('null', 'ses_a')).toBe('null');
  });
});

/**
 * Responses 方言的 `input` 是整段对话的条目流：每轮都会在尾部追加。会话种子只能取
 * **第一条用户消息**——取全量等于让会话 id 每轮都变，亲和键一次也命不中（线上实测：
 * 加上键之后线程仍在 99% 与 2% 之间按 50/50 跳）。
 */
describe('Responses 方言的会话种子只认第一轮', () => {
  const first = { type: 'message', role: 'user', content: [{ type: 'input_text', text: '开题：评估 Norm 赞助者身份' }] };
  const later = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好，我先看账本。' }] };
  const again = { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续' }] };
  const seedOf = (input: unknown[]) =>
    sessionIdFor({
      address: '7Xq2cJmVbYyfzJ4yTn5wXoPVcUJ1kKZ9dGm4bQ3rS6hL',
      headers: { get: () => null },
      affinity: null,
      body: { input },
      model: 'gemini-4-neon',
    });

  it('同一段对话追加新条目后仍是同一个会话', () => {
    expect(seedOf([first])).toBe(seedOf([first, later]));
    expect(seedOf([first, later])).toBe(seedOf([first, later, again]));
  });

  it('换了第一轮就是另一个会话', () => {
    const other = { ...first, content: [{ type: 'input_text', text: '另一条线程的开题' }] };
    expect(seedOf([first])).not.toBe(seedOf([other, later]));
  });
});
