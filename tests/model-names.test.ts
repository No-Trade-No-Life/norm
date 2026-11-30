import { describe, expect, it } from 'vitest';

import { normalizeModelName, MAX_MODEL_NAME_BYTES } from '../src/model-names';
import { parseModalitiesText } from '../src/models';

/**
 * 模型名只剩一个写入口：加一行。范围问题（这条上游有哪些型号）由 `provider_models`
 * 自己回答，这里只钉「一个名字能不能存」。
 */
describe('normalizeModelName', () => {
  it('修掉首尾空白，其余一个字符都不改', () => {
    expect(normalizeModelName(' gpt-4o-mini ')).toEqual({ ok: true, name: 'gpt-4o-mini' });
    expect(normalizeModelName('meta-llama/Llama-3')).toEqual({ ok: true, name: 'meta-llama/Llama-3' });
  });

  it('空名字与不是字符串的输入都拒', () => {
    expect(normalizeModelName('').ok).toBe(false);
    expect(normalizeModelName('   ').ok).toBe(false);
    expect(normalizeModelName(undefined).ok).toBe(false);
    expect(normalizeModelName(42).ok).toBe(false);
  });

  it('控制字符会改写语义，拒掉', () => {
    expect(normalizeModelName('gpt-4o\nmini').ok).toBe(false);
    expect(normalizeModelName('gpt\u0000-4o').ok).toBe(false);
  });

  it('按 UTF-8 字节数限长', () => {
    expect(normalizeModelName('a'.repeat(MAX_MODEL_NAME_BYTES))).toEqual({
      ok: true,
      name: 'a'.repeat(MAX_MODEL_NAME_BYTES),
    });
    expect(normalizeModelName('名'.repeat(43)).ok).toBe(false);
  });
});

describe('parseModalitiesText', () => {
  it('读得回来', () => {
    expect(parseModalitiesText('{"input":["text","image"],"output":["text"]}')).toEqual({
      input: ['text', 'image'],
      output: ['text'],
    });
  });

  it('NULL / 坏值 / 空数组都是「没说」', () => {
    expect(parseModalitiesText(null)).toBeUndefined();
    expect(parseModalitiesText('not json')).toBeUndefined();
    expect(parseModalitiesText('{"input":[],"output":[]}')).toBeUndefined();
    expect(parseModalitiesText('{"input":[],"output":[]}')).toBeUndefined();
  });

  it('非字符串的 token 丢掉，不把整行打成坏值', () => {
    expect(parseModalitiesText('{"input":["text",7],"output":["text"]}')).toEqual({
      input: ['text'],
      output: ['text'],
    });
  });
});
