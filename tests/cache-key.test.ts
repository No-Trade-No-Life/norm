import { describe, expect, it } from 'vitest';

import { PROTOCOLS, protocolFor } from '../src/protocols';
import { withPromptCacheKey } from '../src/sessions';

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
