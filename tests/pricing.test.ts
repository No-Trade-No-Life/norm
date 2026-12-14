import { describe, expect, it } from 'vitest';

import { OPENAI_IMAGE_MODELS } from '../src/images';
import {
  DEFAULT_RATES,
  MAX_PRICE_RATE_BPS,
  imageRatesAtBps,
  listingAnchor,
  quote,
  quoteImage,
  rateBps,
  ratesFor,
} from '../src/pricing';

/**
 * 通用价目表只有平档价：一个型号一个价。DeepSeek 的高峰 / 低谷属于那条协议自己的
 * 定价模式（见 `tests/deepseek.test.ts`），表里只留它的高峰价当上界。
 */
describe('ratesFor（通用价目表）', () => {
  it('v4-pro 走自己那一档，不是 generic 的 flash 价', () => {
    const got = ratesFor('deepseek-v4-pro');
    expect(got.match).toBe('deepseek-v4-pro');
    expect(got.rates).toEqual({ input: 1_320_000_000, cached: 44_000_000, output: 3_960_000_000 });
  });

  it('DeepSeek 在通用表里是高峰价，没有 off_peak 这一说', () => {
    const got = ratesFor('deepseek-flash');
    expect(got.match).toBe('deepseek-flash');
    expect(got.rates).toEqual({ input: 300_000_000, cached: 6_000_000, output: 1_200_000_000 });
    expect(got).not.toHaveProperty('off_peak');
  });

  it('带提供者前缀的名字也锚得上', () => {
    expect(ratesFor('deepseek/deepseek-v4-pro').match).toBe('deepseek-v4-pro');
  });

  it('退役的旧型号落到 generic deepseek，不再按旧价表算', () => {
    const got = ratesFor('deepseek-chat');
    expect(got.match).toBe('deepseek');
    expect(got.rates.input).toBe(300_000_000);
  });

  it('没收录的型号回兜底价，match 是 null', () => {
    expect(ratesFor('acme-secret-model')).toEqual({ rates: DEFAULT_RATES, match: null });
  });
});

describe('quote', () => {
  it('不传档位就按通用表算', () => {
    expect(quote('deepseek-flash', { input: 1_000_000, cached: 0, output: 0 }).total_nanos).toBe(300_000_000);
  });

  // 档位由协议在请求开始时选好传进来：低谷时段的 100 万输入 token 是 $0.15，不是 $0.30。
  it('传了档位就按那一档算', () => {
    const got = quote(
      'deepseek-flash',
      { input: 1_000_000, cached: 0, output: 0 },
      { match: 'deepseek-flash', rates: { input: 150_000_000, cached: 3_000_000, output: 600_000_000 } },
    );
    expect(got.match).toBe('deepseek-flash');
    expect(got.total_nanos).toBe(150_000_000);
  });

  it('传 null 与不传一样：退回通用表', () => {
    expect(quote('deepseek-flash', { input: 0, cached: 0, output: 1_000_000 }, null).total_nanos).toBe(1_200_000_000);
  });
});

/**
 * 公开上架的正式 Token 费：`price_rate_bps × official_price / 10000`。
 *
 * 官方价只从模型资料 JSON 里取；资料没收录、或者那一条不是按 token 计费的，就没有
 * 可核对的锚点，返回 null（调用方会拒绝上架，计费侧也回落到原价目，绝不记成免费）。
 */
describe('listingAnchor（公开上架倍率）', () => {
  it('80% × 官方价：三项各自按基点折算，四舍五入到整数纳美元', () => {
    const anchor = listingAnchor('claude-3-5-haiku-2026', 8_000);
    expect(anchor).not.toBeNull();
    expect(anchor!.match).toBe('claude-3-5-haiku@8000bps');
    expect(anchor!.rates).toEqual({
      input: 640_000_000,
      cached: 64_000_000,
      output: 3_200_000_000,
    });
  });

  it('10000 bps = 官方价原价；1 bps = 百分之一', () => {
    expect(listingAnchor('claude-3-5-haiku', MAX_PRICE_RATE_BPS)!.rates).toEqual({
      input: 800_000_000,
      cached: 80_000_000,
      output: 4_000_000_000,
    });
    expect(listingAnchor('claude-3-5-haiku', 1)!.rates).toEqual({
      input: 80_000,
      cached: 8_000,
      output: 400_000,
    });
  });

  it('资料没收录、或不是按 token 计费：没有锚点，返回 null', () => {
    expect(listingAnchor('no-such-model-anywhere', 10_000)).toBeNull();
    // gpt-image 在资料里是 billing=other（按张），没有每百万 token 的价。
    expect(listingAnchor('gpt-image-1', 10_000)).toBeNull();
  });

  it('rateBps 是按 10000 的整数倍率，不是百分比字符串', () => {
    expect(rateBps({ input: 1_000, cached: 100, output: 2_000 }, 5_000)).toEqual({
      input: 500,
      cached: 50,
      output: 1_000,
    });
  });
});

/**
 * 「能上架」在两条路上是同一个问题：有没有一个对得上厂商账单的官方价。
 *
 * 2026-12-05 线上那次「ChatGPT 订阅里图片和一些型号不能上架」，就是这两处各缺一半：
 * gpt-6 家族的价目没进资料（`listingAnchor` 回 null），图像型号的按张价目没被当成锚点。
 */
describe('gpt-6 家族的官方价（每个型号各挂各的）', () => {
  it('Astra / Sol / Terra / Luna 各按自己的标准价，不会被通配条目吃成同一个数', () => {
    expect(listingAnchor('gpt-6.3-astra', MAX_PRICE_RATE_BPS)!.rates).toEqual({
      input: 8_000_000_000,
      cached: 400_000_000,
      output: 40_000_000_000,
    });
    expect(listingAnchor('openai/gpt-6.3-astra', MAX_PRICE_RATE_BPS)!.match).toBe('gpt-6.3-astra@10000bps');
    expect(listingAnchor('gpt-6.3-astra-2026-12-11', 8_000)).toEqual({
      match: 'gpt-6.3-astra@8000bps',
      rates: {
        input: 6_400_000_000,
        cached: 320_000_000,
        output: 32_000_000_000,
      },
    });
    expect(listingAnchor('gpt-6.3-unknown', MAX_PRICE_RATE_BPS)).toBeNull();
    expect(listingAnchor('gpt-6.2-astra', MAX_PRICE_RATE_BPS)!.rates).toEqual({
      input: 8_000_000_000,
      cached: 400_000_000,
      output: 40_000_000_000,
    });
    expect(listingAnchor('gpt-6.2-sol', MAX_PRICE_RATE_BPS)!.rates).toEqual({
      input: 2_000_000_000,
      cached: 100_000_000,
      output: 10_000_000_000,
    });
    expect(listingAnchor('gpt-6.1-sol', MAX_PRICE_RATE_BPS)!.rates).toEqual({
      input: 2_000_000_000,
      cached: 100_000_000,
      output: 10_000_000_000,
    });
    expect(listingAnchor('gpt-6.1-terra', MAX_PRICE_RATE_BPS)!.rates).toEqual({
      input: 1_000_000_000,
      cached: 50_000_000,
      output: 5_000_000_000,
    });
    expect(listingAnchor('gpt-6-sol', MAX_PRICE_RATE_BPS)!.rates).toEqual({
      input: 2_000_000_000,
      cached: 200_000_000,
      output: 10_000_000_000,
    });
    expect(listingAnchor('gpt-6-luna', MAX_PRICE_RATE_BPS)!.rates).toEqual({
      input: 100_000_000,
      cached: 10_000_000,
      output: 500_000_000,
    });
  });

  it('官方价目页没有的型号仍然没有锚点，不编一个价', () => {
    // codex-auto-review 是内部 slug，第三方报价彼此差几十倍。
    expect(listingAnchor('codex-auto-review', MAX_PRICE_RATE_BPS)).toBeNull();
  });
});

describe('图像型号的挂单价（按张 × 倍率）', () => {
  it('八个型号都有官方每张价，倍率乘在每张价上', () => {
    for (const model of OPENAI_IMAGE_MODELS) {
      expect(imageRatesAtBps(model, MAX_PRICE_RATE_BPS)).not.toBeNull();
    }
    expect(imageRatesAtBps('gpt-image-2', MAX_PRICE_RATE_BPS)).toEqual({
      low: 6_000_000,
      medium: 53_000_000,
      high: 211_000_000,
    });
    expect(imageRatesAtBps('gpt-image-2', 8_000)).toEqual({
      low: 4_800_000,
      medium: 42_400_000,
      high: 168_800_000,
    });
    // 聊天型号没有「每张」这个单位。
    expect(imageRatesAtBps('gpt-6-luna', 8_000)).toBeNull();
  });

  it('成交价带上倍率，`match` 说清按哪一档算的', () => {
    const half = quoteImage('gpt-image-2', { count: 1, pixels: 1024 * 1024, quality: 'low' }, 5_000);
    expect(half).toEqual({
      match: 'gpt-image-2@5000bps',
      unit: 'image',
      per_image_nanos: 3_000_000,
      nanos: 3_000_000,
    });
    // 不传倍率 = 官方价原价。
    expect(quoteImage('gpt-image-2', { count: 1, pixels: 0, quality: 'low' })?.match).toBe('gpt-image-2');
  });
});

describe('补录模型的公开上架锚点（listingAnchor）', () => {
  it('Step 5 / Muse / Claude 5-5 / MiniMax M4 / Kimi K3.1 等都具备官方锚点', () => {
    expect(listingAnchor('step-5', MAX_PRICE_RATE_BPS)).toEqual({
      match: 'step-5@10000bps',
      rates: { input: 1_000_000_000, cached: 100_000_000, output: 2_700_000_000 },
    });
    expect(listingAnchor('muse-ember-1.1-free', 8_000)).toEqual({
      match: 'muse-ember-1.1@8000bps',
      rates: { input: 56_000_000, cached: 1_600_000, output: 280_000_000 },
    });
    expect(listingAnchor('claude-haiku-5-5', MAX_PRICE_RATE_BPS)?.match).toBe('claude-haiku-5-5@10000bps');
    expect(listingAnchor('minimax-m4', MAX_PRICE_RATE_BPS)?.match).toBe('minimax-m4@10000bps');
    expect(listingAnchor('kimi-k3.1-pro', MAX_PRICE_RATE_BPS)?.match).toBe('kimi-k3.1-pro@10000bps');
    expect(listingAnchor('qwen3-embedding-8b', MAX_PRICE_RATE_BPS)?.rates).toEqual({
      input: 100_000_000,
      cached: 100_000_000,
      output: 0,
    });
  });
});
