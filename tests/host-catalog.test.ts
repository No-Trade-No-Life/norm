import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  HOST_CATALOG,
  HOST_CATALOG_SHA256,
  HOST_VENDOR_SLUGS,
  HostCatalogError,
  hostCatalogFor,
  parseHostCatalog,
} from '../src/host-catalog';
import { publicRoutes } from '../src/routes/public';
import { hostOf } from '../src/base-urls';
import { PROTOCOL_SCHEMAS } from '../src/protocols';
import type { Env } from '../src/env';
import {
  groupBaseUrlsByHost,
  hostDisplayName,
  hostMatchesQuery,
  hostProfileOf,
} from '../web/src/lib/host-catalog';

const base = () => ({
  version: 1,
  updated_at: '2026-12-27',
  hosts: [
    {
      host: 'api.example.com',
      name: 'Example AI',
      category: 'relay',
      tagline: {
        zh: '示例聚合路由站',
        en: 'Example model router',
      },
      description: {
        zh: '用于校验 schema 的最小示例主机名片条目。',
        en: 'Minimal host profile card entry for schema validation.',
      },
      website: 'https://example.com',
      docs_url: 'https://example.com/docs',
      tags: ['Router', 'OpenAI Compat'],
      checked_at: '2026-12-27',
    },
  ],
});

const broken = (mutate: (value: ReturnType<typeof base>) => void) => {
  const value = base();
  mutate(value);
  return () => parseHostCatalog(value);
};

describe('catalog/hosts.json', () => {
  it('随代码发布的那一份必须合规、非空且覆盖关键官方与路由主机', () => {
    expect(() => parseHostCatalog(HOST_CATALOG)).not.toThrow();
    expect(HOST_CATALOG.hosts.length).toBeGreaterThanOrEqual(20);
    expect(HOST_CATALOG_SHA256).toMatch(/^[a-f0-9]{64}$/);

    const deepseek = hostCatalogFor('api.deepseek.com');
    expect(deepseek?.category).toBe('official');
    expect(deepseek?.vendor).toBe('deepseek');

    const derouter = hostCatalogFor('API-DIRECT.DEROUTER.AI');
    expect(derouter?.category).toBe('relay');
    expect(derouter?.name).toBe('DeRouter.AI');

    const typesafe = hostCatalogFor('api.typesafe.ai');
    expect(typesafe?.category).toBe('official');
    expect(typesafe?.vendor).toBe('typesafe');

    for (const [host, vendor] of [
      ['api.minimax.cn', 'minimax'],
      ['api.minimax.io', 'minimax'],
      ['api.moonshot.cn', 'moonshot'],
      ['api.moonshot.ai', 'moonshot'],
      ['open.bigmodel.cn', 'zhipu'],
      ['api.z.ai', 'zhipu'],
      ['ark.cn-beijing.volces.com', 'bytedance'],
      ['qianfan.baidubce.com', 'baidu'],
      ['tokenhub.tencentmaas.com', 'tencent'],
      ['tokenhub-intl.tencentmaas.com', 'tencent'],
      ['api.stepfun.com', 'stepfun'],
      ['api.stepfun.ai', 'stepfun'],
      ['api.xiaomimimo.com', 'xiaomi'],
      ['api.longcat.chat', 'meituan'],
      ['api.ant-ling.com', 'ant'],
      ['api.naive.ai', 'naive'],
    ] as const) {
      const entry = hostCatalogFor(host);
      expect(entry?.category, `${host} should be official`).toBe('official');
      expect(entry?.vendor, `${host} vendor`).toBe(vendor);
    }

    expect(hostCatalogFor('unknown-relay.example.invalid')).toBeNull();
  });

  it('所有固定基址的上游厂商协议域名均须登记在 catalog/hosts.json 认证渠道目录中', () => {
    for (const schema of PROTOCOL_SCHEMAS) {
      if (schema.base_url === null) continue;
      const host = hostOf(schema.base_url);
      expect(hostCatalogFor(host), `protocol ${schema.protocol} host ${host} missing from catalog/hosts.json`).not.toBeNull();
    }
  });

  it('每个声明的 vendor 图标 slug 在 web/public/vendors 中都存在对应 SVG', () => {
    const dir = join(process.cwd(), 'web', 'public', 'vendors');
    for (const slug of HOST_VENDOR_SLUGS) {
      expect(existsSync(join(dir, `${slug}.svg`)), `missing ${slug}.svg`).toBe(true);
    }
    for (const entry of HOST_CATALOG.hosts) {
      if (entry.vendor !== undefined) {
        expect(existsSync(join(dir, `${entry.vendor}.svg`)), `missing ${entry.vendor}.svg`).toBe(true);
      }
    }
  });

  it('拦截不合法的 host、排序、重复项与字段格式', () => {
    expect(
      broken((v) => {
        v.hosts[0].host = 'https://api.example.com';
      }),
    ).toThrow(HostCatalogError);

    expect(
      broken((v) => {
        v.hosts[0].host = 'API.Example.com';
      }),
    ).toThrow(HostCatalogError);

    expect(
      broken((v) => {
        v.hosts.push({ ...v.hosts[0] });
      }),
    ).toThrow(HostCatalogError);

    expect(
      broken((v) => {
        v.hosts.push({ ...v.hosts[0], host: 'a.example.com' });
      }),
    ).toThrow(HostCatalogError);

    expect(
      broken((v) => {
        v.hosts[0].category = 'trusted';
      }),
    ).toThrow(HostCatalogError);

    expect(
      broken((v) => {
        v.hosts[0].website = 'http://example.com';
      }),
    ).toThrow(HostCatalogError);

    expect(
      broken((v) => {
        v.hosts[0].checked_at = '2026-12-28';
      }),
    ).toThrow(HostCatalogError);

    expect(
      broken((v) => {
        v.hosts[0].tags = ['a', 'b', 'c', 'd', 'e'];
      }),
    ).toThrow(HostCatalogError);

    expect(
      broken((v) => {
        (v.hosts[0] as Record<string, unknown>).vendor = 'nonexistent-vendor';
      }),
    ).toThrow(HostCatalogError);

    expect(
      broken((v) => {
        (v.hosts[0] as Record<string, unknown>).name_zh = v.hosts[0].name;
      }),
    ).toThrow(HostCatalogError);
  });

  it('GET /api/v1/host-catalog 返回目录 JSON 并支持 ETag 304', async () => {
    const res = await publicRoutes.request('/host-catalog', {}, {} as Env);
    expect(res.status).toBe(200);
    const etag = res.headers.get('ETag');
    expect(etag).toBe(`"${HOST_CATALOG_SHA256}"`);
    const body = (await res.json()) as {
      version: number;
      updated_at: string;
      sha256: string;
      count: number;
      hosts: unknown[];
    };
    expect(body.version).toBe(HOST_CATALOG.version);
    expect(body.sha256).toBe(HOST_CATALOG_SHA256);
    expect(body.count).toBe(HOST_CATALOG.hosts.length);
    expect(body.hosts.length).toBe(HOST_CATALOG.hosts.length);

    const notModified = await publicRoutes.request(
      '/host-catalog',
      { headers: { 'If-None-Match': etag! } },
      {} as Env,
    );
    expect(notModified.status).toBe(304);
  });
});

describe('web/src/lib/host-catalog', () => {
  it('解析中英文名片显示名与跨字段搜索', () => {
    expect(hostDisplayName('dashscope.aliyuncs.com', 'zh')).toBe('阿里云百炼');
    expect(hostDisplayName('dashscope.aliyuncs.com', 'en')).toBe('Alibaba Bailian');
    expect(hostDisplayName('api-direct.derouter.ai', 'zh')).toBe('DeRouter.AI');
    expect(hostDisplayName('unknown.example.com', 'zh')).toBe('unknown.example.com');

    expect(hostMatchesQuery('dashscope.aliyuncs.com', '百炼')).toBe(true);
    expect(hostMatchesQuery('api-direct.derouter.ai', 'derouter')).toBe(true);
    expect(hostMatchesQuery('api-direct.derouter.ai', 'claude')).toBe(true);
    expect(hostMatchesQuery('unknown.example.com', 'example')).toBe(true);
    expect(hostMatchesQuery('unknown.example.com', 'openai')).toBe(false);
    expect(hostProfileOf('api.deepseek.com')?.category).toBe('official');
  });

  it('按 host 合并同主机下的多条 base_url 并按认证层级排序', () => {
    const groups = groupBaseUrlsByHost([
      {
        base_url: 'https://unknown-relay.example/v1',
        host: 'unknown-relay.example',
        providers: 3,
        listed: 2,
        protocols: ['openai-chat'],
        last_seen_at: 100,
      },
      {
        base_url: 'https://api-direct.derouter.ai',
        host: 'api-direct.derouter.ai',
        providers: 1,
        listed: 1,
        protocols: ['derouter'],
        last_seen_at: 200,
      },
      {
        base_url: 'https://api-direct.derouter.ai/openai/v1',
        host: 'api-direct.derouter.ai',
        providers: 2,
        listed: 1,
        protocols: ['openai-responses'],
        last_seen_at: 150,
      },
      {
        base_url: 'https://api.deepseek.com',
        host: 'api.deepseek.com',
        providers: 2,
        listed: 1,
        protocols: ['deepseek'],
        last_seen_at: 180,
      },
    ]);

    expect(groups.map((g) => g.host)).toEqual([
      'api.deepseek.com',
      'api-direct.derouter.ai',
      'unknown-relay.example',
    ]);
    const derouter = groups[1];
    expect(derouter.base_urls).toEqual([
      'https://api-direct.derouter.ai',
      'https://api-direct.derouter.ai/openai/v1',
    ]);
    expect(derouter.providers).toBe(3);
    expect(derouter.listed).toBe(2);
    expect(derouter.protocols).toEqual(['derouter', 'openai-responses']);
    expect(derouter.last_seen_at).toBe(200);
  });
});

describe('AIHubMix 认证渠道覆盖', () => {
  it('主域名、边缘路由域名与备用域名均收录为 relay 认证主机', () => {
    for (const host of ['aihubmix.com', 'api.aihubmix.com', 'api.inferera.com']) {
      const entry = hostCatalogFor(host);
      expect(entry, `expected ${host} in catalog/hosts.json`).not.toBeNull();
      expect(entry?.category).toBe('relay');
    }
  });
});

describe('ZeRouter 认证渠道覆盖', () => {
  it('官方推理域名 api.zerouter.ai 收录为 relay 认证主机', () => {
    const entry = hostCatalogFor('api.zerouter.ai');
    expect(entry).not.toBeNull();
    expect(entry?.category).toBe('relay');
    expect(entry?.name).toBe('ZeRouter');
  });
});

describe('Sand.AI 国际站与中国站官方主机收录', () => {
  it('api.sand.ai 与 api.sandai.cn 均收录为 official 主机且绑定 sandai 品牌图标', () => {
    for (const host of ['api.sand.ai', 'api.sandai.cn']) {
      const entry = hostCatalogFor(host);
      expect(entry, `expected ${host} in catalog/hosts.json`).not.toBeNull();
      expect(entry?.category).toBe('official');
      expect(entry?.vendor).toBe('sandai');
    }
  });
});
