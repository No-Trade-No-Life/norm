import rawHostCatalog from '../../../catalog/hosts.json';
import type { Lang } from '../copy';
import type { BaseUrlGroup } from '../types';

export type HostCategory = 'official' | 'relay';

export type HostCatalogEntry = {
  host: string;
  name: string;
  name_zh?: string;
  category: HostCategory;
  vendor?: string;
  tagline: { zh: string; en: string };
  description: { zh: string; en: string };
  website: string;
  docs_url?: string;
  tags?: string[];
  checked_at: string;
};

type RawHostCatalog = {
  version: number;
  updated_at: string;
  hosts: HostCatalogEntry[];
};

const CATALOG = rawHostCatalog as RawHostCatalog;

export const HOST_CATALOG_VERSION = CATALOG.version;
export const HOST_CATALOG_UPDATED_AT = CATALOG.updated_at;
export const HOST_CATALOG_HOSTS: readonly HostCatalogEntry[] = CATALOG.hosts;

/** 外部中转站 / 路由平台提交名片 PR 的官方仓库入口。 */
export const HOST_DIRECTORY_PR_URL = 'https://github.com/No-Trade-No-Life/norm/blob/main/catalog/hosts.json';
export const HOST_DIRECTORY_GUIDE_URL = 'https://github.com/No-Trade-No-Life/norm/blob/main/docs/hosts.md';

const HOST_BY_NAME = new Map<string, HostCatalogEntry>(
  HOST_CATALOG_HOSTS.map((entry) => [entry.host.toLowerCase(), entry]),
);

export const OFFICIAL_HOSTS: readonly string[] = HOST_CATALOG_HOSTS
  .filter((entry) => entry.category === 'official')
  .map((entry) => entry.host.toLowerCase());

export const OFFICIAL_HOST_SET: ReadonlySet<string> = new Set(OFFICIAL_HOSTS);

export function isOfficialHost(host: string): boolean {
  const key = host.trim().toLowerCase();
  return key.length > 0 && OFFICIAL_HOST_SET.has(key);
}

/** 按精确主机名查找认证名片资料；未收录返回 null。 */
export function hostProfileOf(host: string): HostCatalogEntry | null {
  const key = host.trim().toLowerCase();
  if (!key) return null;
  return HOST_BY_NAME.get(key) ?? null;
}

/** 面向界面的主机显示名：已收录显示品牌名，未收录回落原始主机名。 */
export function hostDisplayName(host: string, lang: Lang): string {
  const profile = hostProfileOf(host);
  if (!profile) return host;
  return lang === 'zh' ? (profile.name_zh ?? profile.name) : profile.name;
}

/** 搜索匹配：同时命主机名、完整接口地址、品牌名（中英）、定位语与标签。 */
export function hostMatchesQuery(host: string, needle: string, baseUrls?: readonly string[]): boolean {
  const q = needle.trim().toLowerCase();
  if (!q) return true;
  if (host.toLowerCase().includes(q)) return true;
  if (baseUrls?.some((url) => url.toLowerCase().includes(q))) return true;
  const profile = hostProfileOf(host);
  if (!profile) return false;
  return (
    profile.name.toLowerCase().includes(q) ||
    (profile.name_zh?.toLowerCase().includes(q) ?? false) ||
    profile.tagline.zh.toLowerCase().includes(q) ||
    profile.tagline.en.toLowerCase().includes(q) ||
    (profile.tags?.some((tag) => tag.toLowerCase().includes(q)) ?? false)
  );
}

/** 按精确 host 聚合同主机下的多条 base_url（信任白名单粒度是 host，而非单条 path）。 */
export type HostGroup = {
  host: string;
  base_urls: string[];
  providers: number;
  listed: number;
  protocols: string[];
  last_seen_at: number;
  profile: HostCatalogEntry | null;
};

const CATEGORY_RANK: Record<HostCategory | 'unregistered', number> = {
  official: 0,
  relay: 1,
  unregistered: 2,
};

export function groupBaseUrlsByHost(items: readonly BaseUrlGroup[]): HostGroup[] {
  const map = new Map<string, HostGroup>();
  for (const item of items) {
    const host = item.host.trim().toLowerCase();
    if (!host) continue;
    const existing = map.get(host);
    if (!existing) {
      map.set(host, {
        host,
        base_urls: [item.base_url],
        providers: item.providers,
        listed: item.listed,
        protocols: [...item.protocols],
        last_seen_at: item.last_seen_at,
        profile: hostProfileOf(host),
      });
      continue;
    }
    if (!existing.base_urls.includes(item.base_url)) existing.base_urls.push(item.base_url);
    existing.providers += item.providers;
    existing.listed += item.listed;
    for (const protocol of item.protocols) {
      if (!existing.protocols.includes(protocol)) existing.protocols.push(protocol);
    }
    if (item.last_seen_at > existing.last_seen_at) existing.last_seen_at = item.last_seen_at;
  }

  return [...map.values()].sort((a, b) => {
    const rankA = CATEGORY_RANK[a.profile?.category ?? 'unregistered'];
    const rankB = CATEGORY_RANK[b.profile?.category ?? 'unregistered'];
    if (rankA !== rankB) return rankA - rankB;
    if (b.listed !== a.listed) return b.listed - a.listed;
    if (b.providers !== a.providers) return b.providers - a.providers;
    return a.host.localeCompare(b.host);
  });
}
