import { describe, expect, it } from 'vitest';

import { parseModelNames, modelNamesText, normalizeModelNames, MAX_CUSTOM_MODELS, MAX_MODEL_NAME_BYTES } from '../src/model-names';
import { mergeCustomModels } from '../src/models';

/**
 * 自定义模型名是「人替上游说的话」：写入口收口（范围、长度、去重）与读出口宽容
 * （坏值当空名单）是两条相反的规矩，各自钉在这里。
 */
describe('normalizeModelNames', () => {
  it('去掉首尾空白与空条目，按第一次出现的顺序去重', () => {
    expect(normalizeModelNames([' gpt-4o-mini ', '', 'gpt-4o-mini', 'claude-3'])).toEqual({
      ok: true,
      names: ['gpt-4o-mini', 'claude-3'],
    });
  });

  it('空数组是合法的：清空名单就该能保存', () => {
    expect(normalizeModelNames([])).toEqual({ ok: true, names: [] });
  });

  it('不是字符串数组就拒', () => {
    expect(normalizeModelNames(undefined).ok).toBe(false);
    expect(normalizeModelNames('gpt-4o').ok).toBe(false);
    expect(normalizeModelNames(['gpt-4o', 42]).ok).toBe(false);
  });

  it('控制字符会改写语义，拒掉', () => {
    expect(normalizeModelNames(['gpt-4o\nmini']).ok).toBe(false);
    expect(normalizeModelNames(['gpt\u0000-4o']).ok).toBe(false);
  });

  it('单个名字按 UTF-8 字节数限长', () => {
    expect(normalizeModelNames(['a'.repeat(MAX_MODEL_NAME_BYTES)])).toEqual({
      ok: true,
      names: ['a'.repeat(MAX_MODEL_NAME_BYTES)],
    });
    expect(normalizeModelNames(['名'.repeat(43)]).ok).toBe(false);
  });

  it('一份名单有条数上限', () => {
    const names = Array.from({ length: MAX_CUSTOM_MODELS }, (_, index) => `m-${index}`);
    expect(normalizeModelNames(names)).toEqual({ ok: true, names });
    expect(normalizeModelNames([...names, 'one-more']).ok).toBe(false);
  });
});

describe('parseModelNames', () => {
  it('读得回来：入库文本与读出数组是同一份', () => {
    const names = ['gpt-4o-mini', 'claude-3'];
    expect(parseModelNames(modelNamesText(names))).toEqual(names);
  });

  it('坏值当空名单，不把页面打成 500', () => {
    expect(parseModelNames('')).toEqual([]);
    expect(parseModelNames('not json')).toEqual([]);
    expect(parseModelNames('{"a":1}')).toEqual([]);
    expect(parseModelNames(null)).toEqual([]);
  });

  it('历史脏数据逐条放过：非字符串丢掉，空白条目丢掉，其余照读', () => {
    expect(parseModelNames('[" a ","", 7, "b"]')).toEqual(['a', 'b']);
  });
});

describe('mergeCustomModels', () => {
  it('补上清单里没有的名字，同名不重复', () => {
    const merged = mergeCustomModels([{ id: 'a', owned_by: 'vendor' }], ['a', 'b']);
    expect(merged).toEqual([{ id: 'a', owned_by: 'vendor' }, { id: 'b' }]);
  });

  it('上游清单里的那一份优先：created / owned_by / 模态不被自定义覆盖', () => {
    const probe = [{ id: 'a', created: 100, owned_by: 'v', modalities: { input: ['text'], output: ['text'] } }];
    expect(mergeCustomModels(probe, ['a'])[0]).toBe(probe[0]);
  });

  it('空名单返回原清单的副本', () => {
    const probe = [{ id: 'a' }];
    const merged = mergeCustomModels(probe, []);
    expect(merged).toEqual(probe);
    expect(merged).not.toBe(probe);
  });
});
