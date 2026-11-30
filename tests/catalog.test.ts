import { describe, expect, it } from 'vitest';

import { CATALOG, CATALOG_NANOS, CatalogError, catalogFor, parseCatalog, toNanos } from '../src/catalog';
import { ratesFor } from '../src/pricing';

/** 一条最小合规卡片；每个反例只破坏一处，断言它真的被拦住。 */
const base = () => ({
  version: 1,
  updated_at: '2026-11-30',
  models: [
    {
      match: 'demo-model',
      billing: 'token',
      input: ['text'],
      output: ['text'],
      price: { input: '1.00', cached: '0.10', output: '2.00' },
      source: 'https://example.com/pricing',
      checked_at: '2026-11-30',
    },
  ],
});

const broken = (mutate: (value: ReturnType<typeof base>) => void) => {
  const value = base();
  mutate(value);
  return () => parseCatalog(value);
};

describe('catalog/models.json', () => {
  it('随代码发布的那一份必须合规且非空', () => {
    expect(() => parseCatalog(CATALOG)).not.toThrow();
    expect(CATALOG.models.length).toBeGreaterThan(50);
  });

  it('所有价格都能精确换成纳美元，且缓存不高于输入', () => {
    for (const entry of CATALOG.models) {
      if (entry.price === undefined) continue;
      expect(toNanos(entry.price.input)).toBeGreaterThan(0);
      expect(toNanos(entry.price.cached)).toBeLessThanOrEqual(toNanos(entry.price.input));
      expect(Number.isSafeInteger(toNanos(entry.price.output))).toBe(true);
    }
    expect(CATALOG_NANOS.length).toBe(CATALOG.models.filter((entry) => entry.price !== undefined).length);
  });

  it('条目必须按前缀严格升序，重复与乱序都拒绝', () => {
    expect(
      broken((value) => {
        value.models.push({ ...value.models[0], match: 'aaa-model' });
      }),
    ).toThrow(CatalogError);
    expect(
      broken((value) => {
        value.models.push({ ...value.models[0] });
      }),
    ).toThrow(CatalogError);
  });

  it('不认识的字段、模态词、来源协议都拒绝', () => {
    expect(
      broken((value) => {
        (value.models[0] as Record<string, unknown>).extra = 'x';
      }),
    ).toThrow(/不认识的字段/);
    expect(
      broken((value) => {
        value.models[0].input = ['text', 'smell'];
      }),
    ).toThrow(/不认识的模态词/);
    expect(
      broken((value) => {
        value.models[0].source = 'http://example.com/pricing';
      }),
    ).toThrow(/https/);
  });

  it('计费方式必须认识，价格只能挂在按 token 计费的条目上', () => {
    expect(
      broken((value) => {
        (value.models[0] as Record<string, unknown>).billing = 'per-smile';
      }),
    ).toThrow(/计费方式/);
    expect(
      broken((value) => {
        (value.models[0] as { billing: string }).billing = 'duration';
      }),
    ).toThrow(/价格/);
    // 按时长 / 其他计费的条目必须没有价格：有价就必须是 token 价，单位不能混。
    expect(
      parseCatalog({
        ...base(),
        models: [{ ...base().models[0], billing: 'duration', price: undefined }],
      }).models[0].billing,
    ).toBe('duration');
  });

  it('价格写法与「缓存比输入贵」都拒绝', () => {
    expect(
      broken((value) => {
        value.models[0].price.input = '0.0000001';
      }),
    ).toThrow(/价格/);
    expect(
      broken((value) => {
        value.models[0].price.cached = '9.00';
      }),
    ).toThrow(/缓存价/);
  });
});

describe('catalogFor / 账本同源', () => {
  it('最长前缀赢，带厂商前缀的写法也认', () => {
    expect(catalogFor('openai/gpt-5.4-mini')?.match).toBe('gpt-5.4-mini');
    expect(catalogFor('gpt-5.4-mini-2026-03-17')?.match).toBe('gpt-5.4-mini');
    expect(catalogFor('gpt-5.4')?.match).toBe('gpt-5.4');
    expect(catalogFor('某种没收录的名字')).toBeNull();
  });

  it('非 token 计费的型号只收模态与计费方式，不会被塞进账本', () => {
    const image = catalogFor('gpt-image');
    expect(image?.billing).toBe('other');
    expect(image?.price).toBeUndefined();
    const asr = catalogFor('qwen3-asr');
    expect(asr?.billing).toBe('duration');
    expect(ratesFor('qwen3-asr').match).not.toBe('qwen3-asr');
  });

  it('账本读的就是这份资料的价，不存在第二张表', () => {
    expect(ratesFor('gpt-5.4-mini')).toEqual({
      match: 'gpt-5.4-mini',
      rates: { input: 750_000_000, cached: 75_000_000, output: 4_500_000_000 },
    });
    expect(ratesFor('claude-opus-5.5').rates).toEqual({
      input: 4_000_000_000,
      cached: 200_000_000,
      output: 20_000_000_000,
    });
  });
});
