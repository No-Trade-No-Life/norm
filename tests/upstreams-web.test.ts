import { describe, expect, it } from 'vitest';

import { COPY } from '../web/src/copy';
import { billFromHeaders } from '../web/src/lib/audio';
import {
  PINNED_PROVIDER_HEADER,
  candidateUpstreams,
  formatUpstreamRatePct,
  formatUpstreamTriggerLabel,
  pinnedProviderHeaders,
} from '../web/src/lib/upstreams';
import type { ModelCatalog } from '../web/src/types';

function makeCatalog(): ModelCatalog {
  return {
    fetched_at: 1_700_000_000,
    site: {
      providers: [
        {
          id: 'prov_market_expensive_0001',
          base_url: 'https://api.openai.com/v1',
          host: 'api.openai.com',
          protocol: 'openai-chat',
          count: 1,
          public_models: 1,
          models_fetched_at: 1_700_000_000,
        },
        {
          id: 'prov_market_cheap_0002',
          base_url: 'https://relay.trusted.example/v1',
          host: 'relay.trusted.example',
          protocol: 'openai-chat',
          count: 1,
          public_models: 1,
          models_fetched_at: 1_700_000_000,
        },
        {
          id: 'prov_market_untrusted_0003',
          base_url: 'https://untrusted.example/v1',
          host: 'untrusted.example',
          protocol: 'openai-chat',
          count: 1,
          public_models: 1,
          models_fetched_at: 1_700_000_000,
        },
      ],
      models: [
        {
          id: 'gpt-4o',
          vendor: 'openai',
          kind: 'chat',
          providers: ['prov_market_expensive_0001', 'prov_market_cheap_0002', 'prov_market_untrusted_0003'],
          asks: [
            { provider_id: 'prov_market_cheap_0002', price_rate_bps: 8500, source: 'listed' },
            { provider_id: 'prov_market_expensive_0001', price_rate_bps: 10000, source: 'listed' },
            { provider_id: 'prov_market_untrusted_0003', price_rate_bps: 5000, source: 'listed' },
          ],
          official: null,
          billing: null,
          facts: null,
          modalities: null,
        },
      ],
    },
    mine: {
      providers: [
        {
          id: 'prov_own_private_0004',
          base_url: 'https://api.openai.com/v1',
          host: 'api.openai.com',
          protocol: 'openai-chat',
          label: '主力私有',
          enabled: 1,
          count: 2,
          public_models: 0,
          models_fetched_at: 1_700_000_000,
        },
        {
          id: 'prov_own_disabled_0005',
          base_url: 'https://api.openai.com/v1',
          host: 'api.openai.com',
          protocol: 'openai-chat',
          label: '已停用',
          enabled: 0,
          count: 1,
          public_models: 0,
          models_fetched_at: 1_700_000_000,
        },
        {
          id: 'prov_own_gemini_0006',
          base_url: 'https://generativelanguage.googleapis.com',
          host: 'generativelanguage.googleapis.com',
          protocol: 'google-gemini',
          label: 'Gemini 直连',
          enabled: 1,
          count: 1,
          public_models: 0,
          models_fetched_at: 1_700_000_000,
        },
      ],
      models: [
        {
          id: 'gpt-4o',
          vendor: 'openai',
          kind: 'chat',
          providers: ['prov_own_private_0004', 'prov_own_disabled_0005'],
          official: null,
          billing: null,
          facts: null,
          modalities: null,
        },
        {
          id: 'gemini-2.5-flash-image',
          vendor: 'google',
          kind: 'image',
          providers: ['prov_own_gemini_0006'],
          official: null,
          billing: null,
          facts: null,
          modalities: { input: ['text'], output: ['image'], declared: 1 },
        },
      ],
      trusted_hosts: ['api.openai.com', 'relay.trusted.example'],
    },
  };
}

describe('upstreams picker helpers', () => {
  it('pinnedProviderHeaders 仅在非空时附带 X-Norm-Provider-Id', () => {
    expect(pinnedProviderHeaders('')).toEqual({});
    expect(pinnedProviderHeaders('   ')).toEqual({});
    expect(pinnedProviderHeaders(null)).toEqual({});
    expect(pinnedProviderHeaders(undefined)).toEqual({});
    expect(pinnedProviderHeaders('  prv_123  ')).toEqual({ [PINNED_PROVIDER_HEADER]: 'prv_123' });
  });

  it('candidateUpstreams 合并 site 与 mine 两片模型上游、过滤禁用与未信任，且自有优先、市场按低价排序', () => {
    const result = candidateUpstreams(makeCatalog(), { model: 'gpt-4o' });
    expect(result.matchedModel).toBe(true);
    expect(result.items.map((item) => item.id)).toEqual([
      'prov_own_private_0004',
      'prov_market_cheap_0002',
      'prov_market_expensive_0001',
    ]);
    expect(result.items[0]).toMatchObject({ mine: true, isPublic: false, label: '主力私有', servesModel: true });
    expect(result.items[1]).toMatchObject({ mine: false, isPublic: true, priceRateBps: 8500, servesModel: true });
    expect(result.items[2]).toMatchObject({ mine: false, isPublic: true, priceRateBps: 10000, servesModel: true });
  });

  it('candidateUpstreams 按 protocols 过滤且在目录无模型记录时回退列出可用上游', () => {
    const filtered = candidateUpstreams(makeCatalog(), {
      model: 'unlisted-custom-model',
      protocols: ['google-gemini'],
    });
    expect(filtered.matchedModel).toBe(false);
    expect(filtered.items.map((item) => item.id)).toEqual(['prov_own_gemini_0006']);
    expect(filtered.items[0].servesModel).toBe(false);

    const allFallback = candidateUpstreams(makeCatalog(), { model: 'unlisted-custom-model' });
    expect(allFallback.matchedModel).toBe(false);
    expect(allFallback.items.map((item) => item.id)).toEqual([
      'prov_own_gemini_0006',
      'prov_own_private_0004',
      'prov_market_expensive_0001',
      'prov_market_cheap_0002',
    ]);
  });

  it('formatUpstreamRatePct 与 formatUpstreamTriggerLabel 格式化清晰且双语文案完整', () => {
    expect(formatUpstreamRatePct(10000)).toBe('100');
    expect(formatUpstreamRatePct(8550)).toBe('85.5');
    const items = candidateUpstreams(makeCatalog(), { model: 'gpt-4o' }).items;
    expect(formatUpstreamTriggerLabel(items[0])).toContain('主力私有 · api.openai.com');
    expect(formatUpstreamTriggerLabel(items[1])).toContain('relay.trusted.example');

    const keys = [
      'tool.upstream',
      'tool.upstream_auto',
      'tool.upstream_manual',
      'tool.upstream_pick',
      'tool.upstream_clear',
      'tool.upstream_placeholder',
      'tool.upstream_own',
      'tool.upstream_market_rate',
      'tool.upstream_auto_count',
      'tool.upstream_auto_all',
      'tool.upstream_auto_empty',
      'tool.upstream_pinned_hint',
      'pg.upstream_auto_hint',
    ] as const;
    for (const key of keys) {
      expect(COPY[key].zh.length).toBeGreaterThan(0);
      expect(COPY[key].en.length).toBeGreaterThan(0);
    }
  });

  it('billFromHeaders 读取上游观测头 X-Norm-Provider-Id / X-Norm-Host / X-Norm-Protocol', () => {
    const headers = new Headers({
      'X-Norm-Request-Id': 'req_1',
      'X-Norm-Fee-Nanos': '5000',
      'X-Norm-Gas-Billed-Nanos': '1000',
      'X-Norm-Token-Billed-Nanos': '4000',
      'X-Norm-Token-Self-Nanos': '0',
      'X-Norm-Provider-Id': 'prov_123',
      'X-Norm-Host': 'api.elevenlabs.io',
      'X-Norm-Protocol': 'elevenlabs',
    });
    expect(billFromHeaders(headers)).toEqual({
      request_id: 'req_1',
      fee_nanos: 5000,
      gas_billed_nanos: 1000,
      token_billed_nanos: 4000,
      token_self_nanos: 0,
      provider_id: 'prov_123',
      host: 'api.elevenlabs.io',
      protocol: 'elevenlabs',
    });
  });
});
