import { describe, expect, it } from 'vitest';

import {
  applyRateBps,
  buildMarketBoard,
  buildPublicHighlights,
  discountPercentOf,
  formatBpsPercent,
  formatDiscount,
  parsePercentToBps,
  sortMarketRows,
} from '../web/src/lib/market';
import type { ModelCatalog, PublicMarket } from '../web/src/types';

const siteProvider = (id: string, host: string, scope: 'private' | 'pool' = 'private') => ({
  id,
  label: id,
  base_url: `https://${host}/v1`,
  host,
  protocol: 'openai-chat' as const,
  scope,
  count: 1,
  public_models: 1,
  models_fetched_at: 1700000000,
});

const sampleCatalog: ModelCatalog = {
  fetched_at: 1700000100,
  site: {
    providers: [
      siteProvider('p_cheap', 'cheap.example'),
      siteProvider('p_mid', 'mid.example'),
      siteProvider('p_pool', 'pool.example', 'pool'),
    ],
    models: [
      {
        id: 'gpt-4o-mini',
        vendor: 'openai',
        providers: ['p_cheap', 'p_mid', 'p_pool'],
        asks: [
          { provider_id: 'p_cheap', price_rate_bps: 7000, source: 'listed' },
          { provider_id: 'p_mid', price_rate_bps: 8500, source: 'listed' },
          { provider_id: 'p_pool', price_rate_bps: 10000, source: 'pool' },
        ],
        best_ask_bps: 7000,
        official: { match: 'gpt-4o-mini', input: 150_000_000, cached: 75_000_000, output: 600_000_000 },
        billing: { kind: 'token', match: 'gpt-4o-mini' },
        facts: null,
        modalities: { input: ['text'], output: ['text'], declared: 3 },
      },
      {
        id: 'claude-3-5-sonnet',
        vendor: 'anthropic',
        providers: ['p_mid'],
        asks: [{ provider_id: 'p_mid', price_rate_bps: 9000, source: 'listed' }],
        best_ask_bps: 9000,
        official: { match: 'claude-3-5-sonnet', input: 3_000_000_000, cached: 300_000_000, output: 15_000_000_000 },
        billing: { kind: 'token', match: 'claude-3-5-sonnet' },
        facts: null,
        modalities: { input: ['text'], output: ['text'], declared: 1 },
      },
    ],
  },
  mine: {
    providers: [],
    models: [],
    trusted_hosts: ['mid.example'],
    buy_limits: [
      { model: 'gpt-4o-mini', max_rate_bps: 8000, updated_at: 1700000050 },
      { model: 'claude-3-5-sonnet', max_rate_bps: 9500, updated_at: 1700000050 },
    ],
  },
};

describe('market formatting & parsing', () => {
  it('格式化倍率、折扣与解析百分比', () => {
    expect(formatBpsPercent(8000)).toBe('80%');
    expect(formatBpsPercent(8250)).toBe('82.5%');
    expect(discountPercentOf(7000)).toBe(30);
    expect(formatDiscount(7000)).toBe('-30%');
    expect(formatDiscount(10000)).toBe('0%');
    expect(parsePercentToBps('80')).toBe(8000);
    expect(parsePercentToBps('72.5')).toBe(7250);
    expect(parsePercentToBps('0')).toBeNull();
    expect(parsePercentToBps('101')).toBeNull();
    expect(applyRateBps(1_000_000, 7500)).toBe(750_000);
  });
});

describe('buildMarketBoard & sortMarketRows', () => {
  it('正确计算卖单撮合状态（未信任 / 超出 BUY LIMIT / 可成交）', () => {
    const board = buildMarketBoard(sampleCatalog);
    expect(board.summary).toMatchObject({
      totalModels: 2,
      discountedModels: 2,
      totalAsks: 4,
      activeProviders: 3,
      activeBuyLimits: 2,
      bestDiscountPct: 30,
    });

    // gpt-4o-mini: cheap(70%) 未信任，mid(85%) 已信任但超出 80% BUY LIMIT -> limit_blocked
    const gpt = board.rows.find((row) => row.model.id === 'gpt-4o-mini')!;
    expect(gpt.status).toBe('limit_blocked');
    expect(gpt.bestAskBps).toBe(7000);
    expect(gpt.bestTrustedAskBps).toBe(8500);
    expect(gpt.asks.map((a) => [a.provider.id, a.blocked_by])).toEqual([
      ['p_cheap', 'untrusted'],
      ['p_mid', 'buy_limit'],
      ['p_pool', 'untrusted'],
    ]);

    // claude-3-5-sonnet: mid(90%) 已信任且 <= 95% BUY LIMIT -> matched
    const claude = board.rows.find((row) => row.model.id === 'claude-3-5-sonnet')!;
    expect(claude.status).toBe('matched');

    // 按折扣最大排序：30% (gpt-4o-mini) 在 10% (claude) 之前
    expect(sortMarketRows(board.rows, 'discount').map((r) => r.model.id)).toEqual([
      'gpt-4o-mini',
      'claude-3-5-sonnet',
    ]);
  });

  it('首页公开行情条按折扣优先选出代表型号', () => {
    const pub: PublicMarket = {
      fetched_at: 1700000100,
      providers: sampleCatalog.site.providers,
      models: sampleCatalog.site.models,
    };
    const highlights = buildPublicHighlights(pub, 5);
    expect(highlights.map((h) => [h.model.id, h.discountPct])).toEqual([
      ['gpt-4o-mini', 30],
      ['claude-3-5-sonnet', 10],
    ]);
  });
});
