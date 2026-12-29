import { describe, expect, it } from 'vitest';

import { COPY } from '../web/src/copy';
import { MODEL_KIND_ROUTES } from '../web/src/lib/labels';
import {
  DEFAULT_PLAYGROUND_TAB,
  PLAYGROUND_TABS,
  playgroundPath,
  playgroundTabLabelKey,
  resolvePlaygroundTab,
} from '../web/src/lib/playground';

describe('playground URL state', () => {
  it('覆盖全部 9 个在线测试工具且 ID 唯一、文案键完整', () => {
    const ids = PLAYGROUND_TABS.map((tab) => tab.id);
    expect(ids).toEqual([
      'chat',
      'images',
      'videos',
      'decisions',
      'embeddings',
      'web-search',
      'transcriptions',
      'speech',
      'fingerprints',
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const tab of PLAYGROUND_TABS) {
      expect(COPY[tab.labelKey].zh.length).toBeGreaterThan(0);
      expect(COPY[tab.labelKey].en.length).toBeGreaterThan(0);
      expect(playgroundTabLabelKey(tab.id)).toBe(tab.labelKey);
    }
  });

  it('resolvePlaygroundTab 规范化有效值并对空值/未知值回退到 chat', () => {
    expect(resolvePlaygroundTab(null)).toBe(DEFAULT_PLAYGROUND_TAB);
    expect(resolvePlaygroundTab(undefined)).toBe(DEFAULT_PLAYGROUND_TAB);
    expect(resolvePlaygroundTab('')).toBe(DEFAULT_PLAYGROUND_TAB);
    expect(resolvePlaygroundTab('unknown')).toBe(DEFAULT_PLAYGROUND_TAB);
    expect(resolvePlaygroundTab('  Web-Search  ')).toBe('web-search');
    expect(resolvePlaygroundTab('DECISIONS')).toBe('decisions');
    for (const tab of PLAYGROUND_TABS) {
      expect(resolvePlaygroundTab(tab.id)).toBe(tab.id);
    }
  });

  it('playgroundPath 生成标准查询参数路径且所有模型类型跳转均有效', () => {
    expect(playgroundPath('chat')).toBe('/playground?tab=chat');
    expect(playgroundPath('web-search')).toBe('/playground?tab=web-search');

    for (const route of Object.values(MODEL_KIND_ROUTES)) {
      if (!route.toolPath) continue;
      const url = new URL(route.toolPath, 'https://norm.ntnl.io');
      expect(url.pathname).toBe('/playground');
      const tab = url.searchParams.get('tab');
      expect(tab).toBeTruthy();
      expect(resolvePlaygroundTab(tab)).toBe(tab);
    }
  });
});
