import type { CopyKey } from '../copy';

/**
 * 「在线测试」导航页的全部工具 Tab（顺序即页面 Tab 排列顺序）。
 *
 * 每一项的 `id` 直接进 URL 查询参数（`#/playground?tab=<id>`），刷新或分享链接时
 * 无需重新点击即可直达同一工具；原 8 条独立路径也在路由表里重定向到对应 `?tab=`。
 */
export const PLAYGROUND_TABS = [
  { id: 'chat', labelKey: 'nav.chat' },
  { id: 'images', labelKey: 'nav.images' },
  { id: 'videos', labelKey: 'nav.videos' },
  { id: 'decisions', labelKey: 'nav.decisions' },
  { id: 'embeddings', labelKey: 'nav.embeddings' },
  { id: 'web-search', labelKey: 'nav.web_search' },
  { id: 'transcriptions', labelKey: 'nav.transcriptions' },
  { id: 'speech', labelKey: 'nav.speech' },
  { id: 'fingerprints', labelKey: 'nav.fingerprints' },
] as const satisfies ReadonlyArray<{ id: string; labelKey: CopyKey }>;

export type PlaygroundTab = (typeof PLAYGROUND_TABS)[number]['id'];

export const DEFAULT_PLAYGROUND_TAB: PlaygroundTab = 'chat';

const TAB_LABEL_BY_ID = new Map<string, CopyKey>(PLAYGROUND_TABS.map((tab) => [tab.id, tab.labelKey]));

/** 把任意 URL 参数安全收窄为合法工具 Tab；缺省或非法值回退到默认「对话」。 */
export function resolvePlaygroundTab(raw: string | null | undefined): PlaygroundTab {
  if (!raw) return DEFAULT_PLAYGROUND_TAB;
  const normalized = raw.trim().toLowerCase();
  return TAB_LABEL_BY_ID.has(normalized) ? (normalized as PlaygroundTab) : DEFAULT_PLAYGROUND_TAB;
}

/** 生成带 URL state 的在线测试路由路径。 */
export function playgroundPath(tab: PlaygroundTab): string {
  return `/playground?tab=${tab}`;
}

/** 返回指定工具 Tab 对应的双语文案键。 */
export function playgroundTabLabelKey(tab: PlaygroundTab): CopyKey {
  return TAB_LABEL_BY_ID.get(tab) ?? 'nav.chat';
}
