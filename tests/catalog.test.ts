import { describe, expect, it } from 'vitest';

import {
  CATALOG,
  CATALOG_NANOS,
  CATALOG_UNIT_NANOS,
  CatalogError,
  catalogFor,
  isTokenPrice,
  isUnitPrice,
  parseCatalog,
  toNanos,
  unitPriceNanos,
} from '../src/catalog';
import { listingAnchor, ratesFor } from '../src/pricing';

/** 一条最小合规卡片；每个反例只破坏一处，断言它真的被拦住。 */
const base = () => ({
  version: 1,
  updated_at: '2026-11-30',
  models: [
    {
      match: 'demo-model',
      kind: 'chat',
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
      const price = entry.price;
      if (price === undefined) continue;
      if (isUnitPrice(price)) {
        expect(toNanos(price.amount)).toBeGreaterThan(0);
        expect(Number.isSafeInteger(unitPriceNanos(price))).toBe(true);
        continue;
      }
      expect(toNanos(price.input)).toBeGreaterThan(0);
      expect(toNanos(price.cached)).toBeLessThanOrEqual(toNanos(price.input));
      expect(Number.isSafeInteger(toNanos(price.output))).toBe(true);
    }
    const priced = CATALOG.models.filter((entry) => entry.price !== undefined);
    expect(CATALOG_NANOS.length).toBe(priced.filter((entry) => isTokenPrice(entry.price!)).length);
    expect(CATALOG_NANOS.length + CATALOG_UNIT_NANOS.length).toBe(priced.length);
  });

  it('条目必须按 match 严格升序，重复与乱序都拒绝', () => {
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

  it('计费方式必须认识，价目必须与计费方式对得上', () => {
    expect(
      broken((value) => {
        (value.models[0] as Record<string, unknown>).billing = 'per-smile';
      }),
    ).toThrow(/计费方式/);
    // 按 token 的价挂在按时长计费的条目上：单位不对，拒绝。
    expect(
      broken((value) => {
        (value.models[0] as { billing: string }).billing = 'duration';
      }),
    ).toThrow(/按 token 的价/);
    // 按秒的价挂在按 token 计费的条目上：同样拒绝。
    expect(
      broken((value) => {
        (value.models[0] as Record<string, unknown>).price = { unit: 'second', amount: '0.00003' };
      }),
    ).toThrow(/按秒的价/);
    // 单位必须是认识的词，单价必须大于 0。
    expect(
      broken((value) => {
        (value.models[0] as Record<string, unknown>).price = { unit: 'hour', amount: '0.1' };
      }),
    ).toThrow(/单位/);
    expect(
      broken((value) => {
        // 计费方式先对上，才轮得到单价本身：0 价的「官方指导价」不是价。
        (value.models[0] as Record<string, unknown>).billing = 'duration';
        (value.models[0] as Record<string, unknown>).price = { unit: 'second', amount: '0.000000' };
      }),
    ).toThrow(/单价/);
    // 按时长 / 其他计费的条目也可以没有价：只收模态与计费方式。
    expect(
      parseCatalog({
        ...base(),
        models: [{ ...base().models[0], billing: 'duration', price: undefined }],
      }).models[0].billing,
    ).toBe('duration');
    // 按秒的价挂在按时长计费的条目上：转写的正常形态，收下。
    const asr = parseCatalog({
      ...base(),
      models: [
        {
          ...base().models[0],
          billing: 'duration',
          input: ['audio'],
          output: ['text'],
          price: { unit: 'second', amount: '0.00003' },
        },
      ],
    }).models[0];
    expect(asr.billing).toBe('duration');
    expect(isUnitPrice(asr.price!) ? unitPriceNanos(asr.price) : null).toBe(30_000);
  });

  it('转写型号的按秒官方价就写在资料里：它也能上架', () => {
    const asr = catalogFor('qwen-audio-3.0-asr-flash');
    expect(asr?.match).toBe('qwen-audio-3.0-asr-flash');
    expect(asr?.billing).toBe('duration');
    expect(asr?.input).toEqual(['audio']);
    expect(asr?.output).toEqual(['text']);
    expect(asr === null || asr.price === undefined || !isUnitPrice(asr.price) ? null : unitPriceNanos(asr.price)).toBe(30_000);
    // 未精确收录的型号不回退到更短的 `qwen-audio`。
    expect(catalogFor('qwen-audio-3.0-asr-unlisted')).toBeNull();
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
  it('精确型号匹配，带厂商命名空间的写法也认，不做前缀回退', () => {
    expect(catalogFor('openai/gpt-5.4-mini')?.match).toBe('gpt-5.4-mini');
    expect(catalogFor('gpt-5.4-mini-2026-03-17')).toBeNull();
    expect(catalogFor('gpt-5.4')?.match).toBe('gpt-5.4');
    expect(catalogFor('某种没收录的名字')).toBeNull();
    // 支持带上游路由后缀（含冒号）与保留命名空间的精确收录，依然不做前缀近似。
    expect(catalogFor('deepseek/deepseek-v4.1-flash:deepseek')?.match).toBe('deepseek-v4.1-flash:deepseek');
    expect(catalogFor('deepseek/deepseek-v4.1-flash:tencent-cloud')?.price).toEqual({
      input: '0.30',
      cached: '0.006',
      output: '1.20',
    });
    expect(catalogFor('pixverse/v6')?.match).toBe('pixverse/v6');
    expect(catalogFor('v6')).toBeNull();
  });

  it('非 token 计费的型号只收模态与计费方式，不会被塞进账本', () => {
    const image = catalogFor('gpt-image');
    expect(image?.billing).toBe('other');
    expect(image?.price).toBeUndefined();
    const asr = catalogFor('qwen3-asr');
    expect(asr?.billing).toBe('duration');
    expect(ratesFor('qwen3-asr').match).not.toBe('qwen3-asr');
  });

  it('gpt-6.3-astra 收录文本/图像/音频输入模态与官方标准档价，通配 gpt-6.3 不挂价', () => {
    const astra = catalogFor('gpt-6.3-astra');
    expect(astra?.match).toBe('gpt-6.3-astra');
    expect(astra?.kind).toBe('chat');
    expect(astra?.billing).toBe('token');
    expect(astra?.input).toEqual(['text', 'image', 'audio']);
    expect(astra?.output).toEqual(['text']);
    expect(ratesFor('gpt-6.3-astra')).toEqual({
      match: 'gpt-6.3-astra',
      rates: { input: 8_000_000_000, cached: 400_000_000, output: 40_000_000_000 },
    });
    expect(catalogFor('gpt-6.3-unlisted')).toBeNull();
  });

  it('DeepSeek Flash 与退役旧名都带官方价，可以公开上架', () => {
    for (const model of ['deepseek-flash', 'deepseek-v4-flash']) {
      const entry = catalogFor(model);
      expect(entry?.price).toEqual({ input: '0.30', cached: '0.006', output: '1.20' });
      expect(listingAnchor(model, 10_000)?.rates).toEqual({
        input: 300_000_000,
        cached: 6_000_000,
        output: 1_200_000_000,
      });
    }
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

  it('向量嵌入模型使用一等 kind = embedding、output 为空数组且允许 output 价格为 0', () => {
    const emb = catalogFor('text-embedding-3-small');
    expect(emb?.kind).toBe('embedding');
    expect(emb?.input).toEqual(['text']);
    expect(emb?.output).toEqual([]);
    const geminiEmb = catalogFor('gemini-embedding-2');
    expect(geminiEmb?.kind).toBe('embedding');
    expect(geminiEmb?.output).toEqual([]);
    expect(ratesFor('gemini-embedding-2').rates).toEqual({
      input: 200_000_000,
      cached: 200_000_000,
      output: 0,
    });
    expect(
      broken((value) => {
        (value.models[0] as Record<string, unknown>).kind = 'embedding';
        value.models[0].output = ['text'];
      }),
    ).toThrow(/输出模态必须为空数组/);
    expect(
      broken((value) => {
        (value.models[0] as Record<string, unknown>).kind = 'magic';
      }),
    ).toThrow(/模型类型必须是/);
  });

  it('补录 Step 5 / Meta Muse / MiniMax M4 / Kimi K3.1 / GLM-5.4 / Qwen4 / HY4 / MiMo / LongCat 官方价', () => {
    const step5 = catalogFor('step-5-preview');
    expect(step5?.match).toBe('step-5-preview');
    expect(step5?.input).toEqual(['text', 'image', 'video']);
    expect(ratesFor('step-5').rates).toEqual({
      input: 1_000_000_000,
      cached: 100_000_000,
      output: 2_700_000_000,
    });

    const museFree = catalogFor('muse-ember-1.1-free');
    expect(museFree?.match).toBe('muse-ember-1.1-free');
    expect(museFree?.input).toEqual(['text', 'image', 'audio', 'video', 'file']);
    expect(ratesFor('muse-ember-1.1-free').rates).toEqual({
      input: 70_000_000,
      cached: 2_000_000,
      output: 350_000_000,
    });
    // Contributor 档与标准档是两个精确型号，必须各按各的价。
    expect(ratesFor('muse-spark-1.2-contributor')).toEqual({
      match: 'muse-spark-1.2-contributor',
      rates: { input: 100_000_000, cached: 2_000_000, output: 200_000_000 },
    });
    expect(ratesFor('muse-spark-1.2').rates).toEqual({
      input: 1_250_000_000,
      cached: 150_000_000,
      output: 4_250_000_000,
    });

    // Claude 连字符写法不再落回通配或旧版价目。
    expect(ratesFor('claude-haiku-5-5')).toEqual({
      match: 'claude-haiku-5-5',
      rates: { input: 100_000_000, cached: 10_000_000, output: 500_000_000 },
    });
    expect(ratesFor('claude-opus-5-5')).toEqual({
      match: 'claude-opus-5-5',
      rates: { input: 4_000_000_000, cached: 200_000_000, output: 20_000_000_000 },
    });

    expect(ratesFor('minimax-m4').rates).toEqual({
      input: 800_000_000,
      cached: 50_000_000,
      output: 3_100_000_000,
    });
    expect(ratesFor('kimi-k3.1-pro').rates).toEqual({
      input: 2_000_000_000,
      cached: 200_000_000,
      output: 10_000_000_000,
    });
    expect(ratesFor('glm-5.4').rates).toEqual({
      input: 1_400_000_000,
      cached: 260_000_000,
      output: 4_400_000_000,
    });
    expect(ratesFor('qwen4-max').rates).toEqual({
      input: 1_500_000_000,
      cached: 75_000_000,
      output: 4_500_000_000,
    });
    expect(ratesFor('hy4-flash-free')).toEqual({
      match: 'hy4-flash-free',
      rates: { input: 70_000_000, cached: 3_000_000, output: 281_000_000 },
    });
    expect(ratesFor('mimo-v2.6-pro').rates).toEqual({
      input: 435_000_000,
      cached: 3_600_000,
      output: 870_000_000,
    });
    expect(ratesFor('longcat-2.5').rates).toEqual({
      input: 300_000_000,
      cached: 6_000_000,
      output: 1_200_000_000,
    });

    const qwenEmb = catalogFor('qwen3-embedding-8b');
    expect(qwenEmb?.kind).toBe('embedding');
    expect(qwenEmb?.output).toEqual([]);
    expect(ratesFor('qwen3-embedding-8b').rates).toEqual({
      input: 100_000_000,
      cached: 100_000_000,
      output: 0,
    });
  });
});
