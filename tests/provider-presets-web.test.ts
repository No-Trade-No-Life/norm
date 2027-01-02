import { describe, expect, it } from 'vitest';

import { PROTOCOL_SCHEMAS } from '../src/protocols';
import type { ProtocolSchema } from '../web/src/types';
import {
  CURATED_PROVIDER_PRESETS,
  PROVIDER_PRESET_CATEGORIES,
  buildProviderPresets,
  filterProviderPresets,
  findPresetForProtocol,
  groupProviderPresets,
  presetTitle,
} from '../web/src/lib/provider-presets';
import { vendorIconUrl } from '../web/src/lib/vendor-logos';

const schemas = PROTOCOL_SCHEMAS as unknown as ProtocolSchema[];
const schemaMap = new Map(schemas.map((item) => [item.protocol, item]));

describe('上游提供商两步分类选择器（provider-presets）', () => {
  it('覆盖后端 PROTOCOL_SCHEMAS 中的每一条协议，零遗漏', () => {
    const presets = buildProviderPresets(schemas);
    const covered = new Set(presets.map((preset) => preset.protocol));
    for (const schema of schemas) {
      expect(covered.has(schema.protocol), `缺失协议预设：${schema.protocol}`).toBe(true);
    }
  });

  it('四大全球旗舰品牌预设位于品牌官方首位，配有真实品牌 Logo 与准确官方基址', () => {
    const presets = buildProviderPresets(schemas);
    const brands = groupProviderPresets(presets).find((group) => group.meta.id === 'brands');
    expect(brands).toBeDefined();
    const top4 = brands!.items.slice(0, 4);
    expect(top4.map((item) => item.id)).toEqual([
      'brand-openai',
      'brand-gemini',
      'brand-anthropic',
      'brand-grok',
    ]);
    expect(top4.map((item) => [item.protocol, item.defaultBaseUrl])).toEqual([
      ['openai-responses', 'https://api.openai.com/v1'],
      ['google-gemini', 'https://generativelanguage.googleapis.com'],
      ['anthropic-messages', 'https://api.anthropic.com'],
      ['openai-responses', 'https://api.x.ai/v1'],
    ]);
    for (const item of top4) {
      expect(item.vendor).toBeDefined();
      expect(vendorIconUrl(item.vendor!)).not.toBeNull();
    }
  });

  it('第三方兼容分组包含四条核心兼容协议且不预填官方基址', () => {
    const presets = buildProviderPresets(schemas);
    const compatible = groupProviderPresets(presets).find((group) => group.meta.id === 'compatible');
    expect(compatible).toBeDefined();
    const top4 = compatible!.items.slice(0, 4);
    expect(top4.map((item) => item.id)).toEqual([
      'compat-openai-responses',
      'compat-google-gemini',
      'compat-anthropic-messages',
      'compat-openai-chat',
    ]);
    for (const item of compatible!.items) {
      expect(item.compatible).toBe(true);
      expect(item.defaultBaseUrl).toBeUndefined();
    }
    expect(presetTitle(top4[0], 'zh')).toBe('OpenAI Responses 兼容');
    expect(presetTitle(top4[1], 'zh')).toBe('Gemini Content Generation 兼容');
    expect(presetTitle(top4[2], 'zh')).toBe('Anthropic Messages 兼容');
    expect(presetTitle(top4[3], 'zh')).toBe('OpenAI Chat 兼容');
  });

  it('所有声明了 vendor 的预设都对应有效的单色厂商图标', () => {
    for (const preset of CURATED_PROVIDER_PRESETS) {
      if (preset.vendor) {
        expect(vendorIconUrl(preset.vendor), `${preset.id} 的 vendor=${preset.vendor} 没有图标`).not.toBeNull();
      }
    }
  });

  it('服务端新增未手工编排协议时自动兜底收录，不吞掉任何新协议', () => {
    const synthetic: ProtocolSchema = {
      protocol: 'future-custom-proto' as ProtocolSchema['protocol'],
      dialect: 'openai-chat',
      base_url: null,
      fields: ['base_url', 'provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: [],
      decision: false,
      embedding: false,
      video: false,
      balance: false,
    };
    const presets = buildProviderPresets([...schemas, synthetic]);
    const added = presets.find((preset) => preset.protocol === 'future-custom-proto');
    expect(added).toBeDefined();
    expect(added!.category).toBe('compatible');
  });

  it('支持按分类筛选与中英文关键词搜索', () => {
    const presets = buildProviderPresets(schemas);
    const claudeHits = filterProviderPresets(presets, schemaMap, { category: 'all', query: 'claude', lang: 'zh' });
    expect(claudeHits.map((item) => item.id)).toContain('brand-anthropic');
    expect(claudeHits.map((item) => item.id)).toContain('compat-anthropic-messages');

    const onlyCompat = filterProviderPresets(presets, schemaMap, {
      category: 'compatible',
      query: 'claude',
      lang: 'en',
    });
    expect(onlyCompat.map((item) => item.id)).toEqual(['compat-anthropic-messages']);

    const grokHits = filterProviderPresets(presets, schemaMap, { category: 'all', query: 'grok', lang: 'zh' });
    expect(grokHits.map((item) => item.id)).toEqual(['brand-grok', 'sub-xai-oauth']);
  });

  it('findPresetForProtocol 能按 base_url 区分官方品牌与第三方兼容上游', () => {
    const presets = buildProviderPresets(schemas);
    expect(findPresetForProtocol(presets, 'openai-responses', 'https://api.openai.com/v1')?.id).toBe('brand-openai');
    expect(findPresetForProtocol(presets, 'openai-responses', 'https://api.x.ai/v1')?.id).toBe('brand-grok');
    expect(findPresetForProtocol(presets, 'openai-responses', 'https://proxy.example.com/v1')?.id).toBe(
      'compat-openai-responses',
    );
    expect(findPresetForProtocol(presets, 'anthropic-messages', 'https://api.anthropic.com')?.id).toBe(
      'brand-anthropic',
    );
    expect(findPresetForProtocol(presets, 'deepseek', 'https://api.deepseek.com')?.id).toBe('brand-deepseek');
    expect(findPresetForProtocol(presets, 'naive', 'https://api.naive.ai/v1')?.id).toBe('brand-naive');
  });

  it('NaiveAI 归类在品牌官方分组并配有单色品牌 Logo，而非聚合与中转', () => {
    const presets = buildProviderPresets(schemas);
    const groups = groupProviderPresets(presets);
    const brands = groups.find((group) => group.meta.id === 'brands');
    const relays = groups.find((group) => group.meta.id === 'relays');
    const naive = brands?.items.find((item) => item.protocol === 'naive');
    expect(naive?.id).toBe('brand-naive');
    expect(naive?.vendor).toBe('naive');
    expect(vendorIconUrl('naive')).toBe('/vendors/naive.svg');
    expect(relays?.items.some((item) => item.protocol === 'naive')).toBe(false);
  });

  it('分类严格按接入关系划分为四大类，ElevenLabs / Edge TTS / PixVerse / TypeSafe 均归品牌官方', () => {
    expect(PROVIDER_PRESET_CATEGORIES.map((item) => item.id)).toEqual([
      'brands',
      'compatible',
      'subscriptions',
      'relays',
    ]);
    const presets = buildProviderPresets(schemas);
    const brands = groupProviderPresets(presets).find((group) => group.meta.id === 'brands');
    for (const [protocol, vendor] of [
      ['elevenlabs', 'elevenlabs'],
      ['edge-tts', 'microsoft'],
      ['pixverse', 'pixverse'],
      ['sand-ai', 'sandai'],
      ['sand-ai-cn', 'sandai'],
      ['typesafe', 'typesafe'],
    ] as const) {
      const hit = brands?.items.find((item) => item.protocol === protocol);
      expect(hit, `${protocol} should be in brands`).toBeDefined();
      expect(hit?.vendor).toBe(vendor);
      expect(vendorIconUrl(vendor)).not.toBeNull();
    }
  });
});
