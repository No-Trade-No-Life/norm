import type { Env } from './env';

/**
 * 上游主机名归一化与公开聚合视图。
 *
 * 账户默认启用「信任所有官方直连主机（`catalog/hosts.json` 中 `category = 'official'`）」策略，
 * 可随时关闭并退回纯手动 `user_trusted_hosts` 白名单；中转站与未登记主机始终须显式加白。
 * 公开接口 `/api/v1/base-urls` 只返回客观聚合事实（地址、主机名、上游数、公开上架上游数、协议集合）。
 */
export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 归一化用户输入的主机名（支持裸主机名如 `api.openai.com`、`127.0.0.1:8787`，
 * 也支持直接粘贴完整 `https://api.openai.com/v1` 提取主机名）。
 * 精确匹配主机名，不做后缀或通配符匹配；非法输入返回空串。
 */
export function normalizeTrustedHost(input: string): string {
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) return '';
  if (trimmed.includes('://')) {
    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
      return url.host.toLowerCase();
    } catch {
      return '';
    }
  }
  if (trimmed.includes('/') || trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('@')) {
    return '';
  }
  try {
    const url = new URL(`https://${trimmed}`);
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
      return '';
    }
    return url.host.toLowerCase();
  } catch {
    return '';
  }
}

export type BaseUrlGroup = {
  base_url: string;
  host: string;
  providers: number;
  /** 其中有几条在公开市场上架了至少一个型号（`provider_models.is_public = 1`）。 */
  listed: number;
  protocols: string[];
  last_seen_at: number;
};

type GroupRow = {
  base_url: string;
  providers: number;
  listed: number;
  protocols: string;
  last_seen_at: number;
};

/**
 * 按 base_url 聚合：同一个上游地址被多少条启用中的上游使用、其中有几条在公开市场上架了型号、说过哪些协议。
 * 这是后端关于全站上游的唯一公开视图——只陈述客观事实，不替用户决定谁可信。
 */
export async function groupByBaseUrl(env: Env): Promise<BaseUrlGroup[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.base_url,
            COUNT(*) AS providers,
            SUM(CASE WHEN EXISTS (
                  SELECT 1 FROM provider_models m
                   WHERE m.provider_id = p.id AND m.is_public = 1
                ) THEN 1 ELSE 0 END) AS listed,
            GROUP_CONCAT(DISTINCT p.protocol) AS protocols,
            MAX(p.created_at) AS last_seen_at
     FROM providers p
     WHERE p.revoked_at IS NULL AND p.enabled = 1
     GROUP BY p.base_url
     ORDER BY providers DESC, p.base_url ASC`,
  ).all<GroupRow>();

  return results.map((row) => ({
    base_url: row.base_url,
    host: hostOf(row.base_url),
    providers: row.providers,
    listed: row.listed ?? 0,
    protocols: (row.protocols ?? '').split(',').filter((p) => p.length > 0),
    last_seen_at: row.last_seen_at,
  }));
}
