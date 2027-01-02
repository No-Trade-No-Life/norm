/**
 * 受监督的主机名片目录（`catalog/hosts.json`）。
 *
 * 与 `catalog/models.json` 遵循同一条纪律：随代码仓库评审、随构建哈希发布、通过
 * `GET /api/v1/host-catalog` 公开可核对。它提供经审查的主机身份名片，并区分两档：
 *   - `official`：基座模型厂商或官方产品直连端点（带官方认证对勾与品牌标识）；账户默认开启
 *     `trust_official_hosts` 策略自动信任全部 `official` 主机，用户也可随时在 `/api/v1/trusted-hosts` 关闭该策略退回纯手动白名单；
 *   - `relay`：经 PR 自我介绍审核收录的第三方中转站 / 聚合路由（带认证站点对勾与站点说明），始终需用户显式加入白名单才参与转发。
 *
 * 未收录的主机展示为原始主机名与未登记提示；任何中转站或上游服务商只需向本仓库
 * `catalog/hosts.json` 提交 Pull Request 补充一条介绍，合并上线后即生效。
 */
import { sha256 } from '@noble/hashes/sha2.js';
import rawHostCatalog from '../catalog/hosts.json';
import { normalizeTrustedHost } from './base-urls';

export const HOST_CATEGORIES = ['official', 'relay'] as const;
export type HostCategory = (typeof HOST_CATEGORIES)[number];

/** 与 `web/public/vendors/*.svg` 严格对应的单色品牌图标 slug。 */
export const HOST_VENDOR_SLUGS = [
  'alibaba',
  'ant',
  'anthropic',
  'baidu',
  'bytedance',
  'cloudflare',
  'deepseek',
  'elevenlabs',
  'google',
  'meituan',
  'meta',
  'microsoft',
  'minimax',
  'mistral',
  'moonshot',
  'naive',
  'openai',
  'perplexity',
  'pixverse',
  'sandai',
  'stepfun',
  'tencent',
  'typesafe',
  'xai',
  'xiaomi',
  'zhipu',
] as const;

export type HostVendorSlug = (typeof HOST_VENDOR_SLUGS)[number];

export type LocalizedText = {
  zh: string;
  en: string;
};

export type HostCatalogEntry = {
  /** 精确归一化主机名（小写、无协议与路径，如 `api.openai.com`、`api-direct.derouter.ai`）。 */
  host: string;
  /** 名片展示主名（英文 / 通用品牌名）。 */
  name: string;
  /** 可选中文名（省略时中文界面沿用 `name`）。 */
  name_zh?: string;
  /** 认证档位：`official` = 官方直连端点；`relay` = 认证中转 / 路由站。 */
  category: HostCategory;
  /** 可选品牌图标 slug（必须命中 `HOST_VENDOR_SLUGS`）。 */
  vendor?: HostVendorSlug;
  /** 一句话定位（中英双语）。 */
  tagline: LocalizedText;
  /** 详细自我介绍（hover 名片卡片内展示，中英双语）。 */
  description: LocalizedText;
  /** 官方网站 HTTPS 链接。 */
  website: string;
  /** 可选接口文档 / 定价 / 隐私政策 HTTPS 链接。 */
  docs_url?: string;
  /** 可选特性标签（最多 4 项，每项不超过 24 字）。 */
  tags?: string[];
  /** 核对 / 收录日期（`YYYY-MM-DD`）。 */
  checked_at: string;
};

export type HostCatalog = {
  version: number;
  updated_at: string;
  hosts: HostCatalogEntry[];
};

export class HostCatalogError extends Error {
  constructor(
    public readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = 'HostCatalogError';
  }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new HostCatalogError(path, message);
}

function readDate(path: string, value: unknown): string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) fail(path, '日期必须形如 YYYY-MM-DD');
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    fail(path, '日期不存在');
  }
  return value;
}

function readText(path: string, value: unknown, maxLen: number): string {
  if (typeof value !== 'string') fail(path, '必须是字符串');
  const trimmed = value.trim();
  if (trimmed.length === 0) fail(path, '不能为空');
  if (trimmed.length > maxLen) fail(path, `最多 ${maxLen} 字`);
  return trimmed;
}

function readLocalizedText(path: string, value: unknown, maxLen: number): LocalizedText {
  if (!isRecord(value)) fail(path, '必须是包含 zh 与 en 的双语对象');
  return {
    zh: readText(`${path}.zh`, value.zh, maxLen),
    en: readText(`${path}.en`, value.en, maxLen),
  };
}

function readHttpsUrl(path: string, value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('https://')) {
    fail(path, '必须是 https:// 开头的链接');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(path, '不是合法 URL');
  }
  if (url.protocol !== 'https:' || !url.hostname) fail(path, '必须是合法 https:// 链接');
  return value;
}

/** 校验整份主机名片目录；PR 里填错任何字段都会在构建 / 测试期被拦住。 */
export function parseHostCatalog(raw: unknown): HostCatalog {
  if (!isRecord(raw)) fail('$', '根对象必须是 JSON 对象');
  const version = raw.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    fail('$.version', 'version 必须是正整数');
  }
  const updatedAt = readDate('$.updated_at', raw.updated_at);
  if (!Array.isArray(raw.hosts) || raw.hosts.length === 0) {
    fail('$.hosts', 'hosts 必须是非空数组');
  }

  let previous = '';
  const hosts: HostCatalogEntry[] = raw.hosts.map((item, index) => {
    const where = `$.hosts[${index}]`;
    if (!isRecord(item)) fail(where, '条目必须是对象');
    if (typeof item.host !== 'string') fail(`${where}.host`, 'host 必须是字符串');
    const normalized = normalizeTrustedHost(item.host);
    if (!normalized || normalized !== item.host) {
      fail(`${where}.host`, 'host 必须是已归一化的小写主机名（不含协议头、路径或空白）');
    }
    if (normalized <= previous) {
      fail(`${where}.host`, '条目必须按 host 严格升序且不能重复');
    }
    previous = normalized;

    const name = readText(`${where}.name`, item.name, 60);
    let nameZh: string | undefined;
    if (item.name_zh !== undefined) {
      nameZh = readText(`${where}.name_zh`, item.name_zh, 60);
      if (nameZh === name) {
        fail(`${where}.name_zh`, '与 name 相同时请省略 name_zh');
      }
    }

    const categoryRaw = item.category;
    if (typeof categoryRaw !== 'string' || !(HOST_CATEGORIES as readonly string[]).includes(categoryRaw)) {
      fail(`${where}.category`, `category 必须是 ${HOST_CATEGORIES.join(' / ')}`);
    }
    const category = categoryRaw as HostCategory;

    let vendor: HostVendorSlug | undefined;
    if (item.vendor !== undefined) {
      if (typeof item.vendor !== 'string' || !(HOST_VENDOR_SLUGS as readonly string[]).includes(item.vendor)) {
        fail(`${where}.vendor`, `vendor 必须是已收录图标之一：${HOST_VENDOR_SLUGS.join(', ')}`);
      }
      vendor = item.vendor as HostVendorSlug;
    }

    const tagline = readLocalizedText(`${where}.tagline`, item.tagline, 80);
    const description = readLocalizedText(`${where}.description`, item.description, 320);
    const website = readHttpsUrl(`${where}.website`, item.website);
    const docsUrl = item.docs_url === undefined ? undefined : readHttpsUrl(`${where}.docs_url`, item.docs_url);

    let tags: string[] | undefined;
    if (item.tags !== undefined) {
      if (!Array.isArray(item.tags)) fail(`${where}.tags`, 'tags 必须是字符串数组');
      if (item.tags.length > 4) fail(`${where}.tags`, 'tags 最多 4 项');
      const seen = new Set<string>();
      tags = item.tags.map((tag, tagIdx) => {
        const cleaned = readText(`${where}.tags[${tagIdx}]`, tag, 24);
        const key = cleaned.toLowerCase();
        if (seen.has(key)) fail(`${where}.tags[${tagIdx}]`, 'tags 不能重复');
        seen.add(key);
        return cleaned;
      });
    }

    const checkedAt = readDate(`${where}.checked_at`, item.checked_at);
    if (checkedAt > updatedAt) {
      fail(`${where}.checked_at`, '核对日期不能晚于目录更新时间');
    }

    return {
      host: normalized,
      name,
      ...(nameZh === undefined ? {} : { name_zh: nameZh }),
      category,
      ...(vendor === undefined ? {} : { vendor }),
      tagline,
      description,
      website,
      ...(docsUrl === undefined ? {} : { docs_url: docsUrl }),
      ...(tags === undefined ? {} : { tags }),
      checked_at: checkedAt,
    };
  });

  return { version, updated_at: updatedAt, hosts };
}

export const HOST_CATALOG = parseHostCatalog(rawHostCatalog);

/** 对读进来的主机目录做规范化序列化后求 sha256，供 `GET /api/v1/host-catalog` 核对版本与 ETag。 */
export const HOST_CATALOG_SHA256 = Array.from(sha256(new TextEncoder().encode(JSON.stringify(rawHostCatalog))))
  .map((byte) => byte.toString(16).padStart(2, '0'))
  .join('');

const HOST_CATALOG_BY_HOST = new Map(HOST_CATALOG.hosts.map((entry) => [entry.host, entry]));

/** 全部「官方直连」主机清单（`category === 'official'`），随受监督目录构建固化。 */
export const OFFICIAL_HOSTS: readonly string[] = HOST_CATALOG.hosts
  .filter((entry) => entry.category === 'official')
  .map((entry) => entry.host);

export const OFFICIAL_HOST_SET: ReadonlySet<string> = new Set(OFFICIAL_HOSTS);

/** 某精确主机名是否属于受监督目录中的「官方直连」端点（大小写不敏感）。 */
export function isOfficialHost(host: string): boolean {
  const key = host.trim().toLowerCase();
  return key.length > 0 && OFFICIAL_HOST_SET.has(key);
}

/** 按精确主机名取名片资料（大小写不敏感）；未收录返回 null。 */
export function hostCatalogFor(host: string): HostCatalogEntry | null {
  const key = host.trim().toLowerCase();
  if (!key) return null;
  return HOST_CATALOG_BY_HOST.get(key) ?? null;
}
