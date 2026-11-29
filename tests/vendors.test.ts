import { describe, expect, it } from 'vitest';

import { mergeCatalog } from '../src/models';
import { VENDOR_UNKNOWN, vendorOf } from '../src/vendors';

/**
 * 厂商是从名字读出来的：前缀表、命名空间剥离、读不出来就是 unknown。
 * 钉在这里是因为界面的分组与筛选都靠它——读错了会把两家的模型塞进同一组。
 */
describe('vendorOf', () => {
  it('按模型名前缀归厂商', () => {
    expect(vendorOf('gpt-4o-mini')).toBe('openai');
    expect(vendorOf('o3-mini')).toBe('openai');
    expect(vendorOf('claude-sonnet-4-20250514')).toBe('anthropic');
    expect(vendorOf('gemini-2.5-pro')).toBe('google');
    expect(vendorOf('deepseek-chat')).toBe('deepseek');
    expect(vendorOf('qwen3-max')).toBe('alibaba');
    expect(vendorOf('glm-4.6')).toBe('zhipu');
    expect(vendorOf('kimi-k2')).toBe('moonshot');
    expect(vendorOf('grok-4')).toBe('xai');
  });

  it('剥掉命名空间再读：openai/gpt-4o 与 openai:gpt-4o 是同一家', () => {
    expect(vendorOf('openai/gpt-4o-mini')).toBe('openai');
    expect(vendorOf('openai:gpt-4o-mini')).toBe('openai');
    expect(vendorOf('Anthropic:Claude-Sonnet-5')).toBe('anthropic');
    expect(vendorOf('accounts/x/models/gemini-2.0-flash')).toBe('google');
  });

  it('大小写不敏感，两端空白不算数', () => {
    expect(vendorOf('  GPT-4.1  ')).toBe('openai');
  });

  it('读不出来就是 unknown——不按别的线索猜', () => {
    expect(vendorOf('mystery-model')).toBe(VENDOR_UNKNOWN);
    expect(vendorOf('')).toBe(VENDOR_UNKNOWN);
    expect(vendorOf('text-model')).toBe(VENDOR_UNKNOWN);
  });
});

describe('mergeCatalog 的厂商列', () => {
  it('每行都带厂商，取自模型名', () => {
    const rows = mergeCatalog([
      {
        provider_id: 'p',
        protocol: 'openai-chat',
        items: [{ id: 'gpt-4o-mini' }, { id: 'claude-3-5-sonnet' }, { id: 'mystery' }],
      },
    ]);
    const byId = new Map(rows.map((row) => [row.id, row.vendor]));

    expect(byId.get('gpt-4o-mini')).toBe('openai');
    expect(byId.get('claude-3-5-sonnet')).toBe('anthropic');
    expect(byId.get('mystery')).toBe(VENDOR_UNKNOWN);
  });
});
