import { describe, expect, it } from 'vitest';

import {
  buildShareFileName,
  deriveUsageShareMetrics,
  formatGasRatio,
  getShareCardTemplate,
  NORM_SHARE_URL,
  SHARE_CARD_TEMPLATES,
} from '../web/src/lib/usage-share-metrics';
import type { Me } from '../web/src/types';

function makeMe(overrides: Partial<Me> = {}): Me {
  return {
    address: '8f2a9c4b1e7d6a5c3f0b2a1d9e8c7b6a5f4e3d2c9c1e',
    label: 'cz',
    balance_nanos: 15_510_000_000,
    recharge_nanos: 11_770_000_000,
    earn_nanos: 1_059_500_000_000,
    gas_spend_nanos: 151_000_000,
    token_spend_nanos: 1_048_750_000_000,
    spend_nanos: 1_048_901_000_000,
    net_supply_nanos: 10_750_000_000,
    withdraw_nanos: 6_850_000_000,
    requests: 18481,
    providers: 4,
    usage: {
      input_tokens: 2_700_000_000,
      cached_tokens: 2_450_000_000,
      output_tokens: 28_300_000,
    },
    billed: {
      gas_fee_nanos: 101_000_000,
      gas_billed_nanos: 101_000_000,
      token_nanos: 1_043_230_000_000,
      token_billed_nanos: 1_043_230_000_000,
      unbilled_nanos: 0,
    },
    earned: {
      requests: 1661,
      input_tokens: 200_000_000,
      cached_tokens: 160_000_000,
      output_tokens: 4_000_000,
      token_nanos: 10_750_000_000,
    },
    latency: {
      avg_first_token_ms: 6850,
      avg_latency_ms: 15670,
      streamed_requests: 18000,
      tps: 105,
    },
    created_at: 1764000000,
    ...overrides,
  };
}

describe('usage-share-card', () => {
  it('按重度账本样本准确推导全部展示指标与平台费率', () => {
    const fixedDate = new Date(2026, 11, 11);
    const m = deriveUsageShareMetrics(makeMe(), 'zh', fixedDate);

    expect(m.tokenValueText).toBe('$1048.75');
    expect(m.gasSpendText).toBe('$0.151');
    expect(m.gasRatioText).toBe('0.014%');
    expect(m.inputTokensText).toBe('2.7B');
    expect(m.cachedTokensText).toBe('2.45B');
    expect(m.outputTokensText).toBe('28.3M');
    expect(m.cacheRatePct).toBe(91);
    expect(m.cacheRateText).toBe('91%');
    expect(m.requestsText).toBe('18,481');
    expect(m.servedOthersText).toBe('1,661');
    expect(m.earnText).toBe('+$1059.50');
    expect(m.netSupplyText).toBe('+$10.75');
    expect(m.isNetPositive).toBe(true);
    expect(m.tpsText).toBe('105 tok/s');
    expect(m.ttftText).toBe('6.85 s');
    expect(m.totalLatencyText).toBe('15.67 s');
    expect(m.rankBadge).toBe('十亿级 TOKEN 俱乐部');
    expect(m.shortAddress).toBe('8f2a…9c1e');
    expect(m.dateStamp).toBe('2026-12-11');
  });

  it('英文版式与零消费新账户兜底不出现 NaN 或除零异常', () => {
    const empty = makeMe({
      earn_nanos: 0,
      gas_spend_nanos: 0,
      token_spend_nanos: 0,
      net_supply_nanos: 0,
      requests: 0,
      usage: { input_tokens: 0, cached_tokens: 0, output_tokens: 0 },
      earned: { requests: 0, input_tokens: 0, cached_tokens: 0, output_tokens: 0, token_nanos: 0 },
      latency: { avg_first_token_ms: 0, avg_latency_ms: 0, streamed_requests: 0, tps: null },
    });
    const m = deriveUsageShareMetrics(empty, 'en', new Date(2026, 11, 11));

    expect(m.tokenValueText).toBe('$0');
    expect(m.gasSpendText).toBe('$0');
    expect(m.gasRatioText).toBeNull();
    expect(m.cacheRatePct).toBe(0);
    expect(m.cacheRateText).toBe('0%');
    expect(m.hasSupplyActivity).toBe(false);
    expect(m.isNetPositive).toBe(false);
    expect(m.tpsText).toBe('—');
    expect(m.rankBadge).toBe('NORM EARLY ADOPTER');
  });

  it('formatGasRatio 覆盖极小比例、常规比例与边界值', () => {
    expect(formatGasRatio(151_000_000, 1_048_750_000_000)).toBe('0.014%');
    expect(formatGasRatio(100, 1_000_000_000)).toBe('<0.001%');
    expect(formatGasRatio(0, 1_000_000_000)).toBe('0%');
    expect(formatGasRatio(500, 0)).toBeNull();
  });

  it('四套版式元数据、二维码目标地址与导出文件名规范', () => {
    expect(NORM_SHARE_URL).toBe('https://norm.ntnl.io');
    expect(SHARE_CARD_TEMPLATES.map((t) => t.id)).toEqual(['bill-shock', 'receipt', 'poster', 'terminal']);
    expect(getShareCardTemplate('receipt')).toEqual({ id: 'receipt', width: 900, height: 1200, aspectLabel: '3:4' });
    expect(buildShareFileName('bill-shock', new Date(2026, 11, 11))).toBe('norm-bill-shock-2026-12-11.png');
  });
});
