import { describe, expect, it } from 'vitest';
import {
  buildConfigGapsReport,
  collectCatalogGaps,
  collectModelGaps,
  collectRuntimeGaps,
  hasOfficialPriceAnchor,
  parseConfigGapsFilter,
} from '../src/config-gaps';
import type { Env } from '../src/env';
import app from '../src/index';

function fullRuntimeEnv(rows: Array<{
  model: string;
  provider_count: number;
  public_count: number;
  protocols: string | null;
}> = [], seenSql?: string[]): Env {
  return {
    DB: {
      prepare(sql: string) {
        seenSql?.push(sql);
        return {
          all: async () => ({ results: rows }),
        };
      },
    },
    ASSETS: { fetch: async () => new Response('ok') },
    AE: { writeDataPoint: () => {} },
    ANALYTICS_SQL: { query: async () => ({ data: [] }) },
    SITE_RATE_LIMITER: { limit: async () => ({ success: true }) },
    GAS_FRONT_LIMITER: { limit: async () => ({ success: true }) },
    SIGNATURE_WINDOW_SECONDS: '60',
    AFFINITY_TTL_SECONDS: '604800',
    NORM_MASTER_KEY: 'super-secret-master-key-value',
    BASEVAULT_URL: 'https://norm-vault.ntnl.io',
    BASEVAULT_API_KEY: 'super-secret-basevault-token',
    GAS_TREASURY_ADDRESSES: 'AddrTreasury111111111111111111111111111111',
    CF_ANALYTICS_READ_TOKEN: 'super-secret-cf-read-token',
    CF_ACCOUNT_ID: 'cf-account-123',
    D1_DATABASE_ID: 'd1-db-456',
    ATTEST_COMMIT: '0fe8559',
    ATTEST_BUILT_AT: '2026-12-27T00:00:00Z',
    ATTEST_SOURCE_SHA256: 'a'.repeat(64),
    ATTEST_ASSETS_SHA256: 'b'.repeat(64),
    ATTEST_RUN_URL: 'https://github.com/No-Trade-No-Life/norm/actions/runs/1',
  } as unknown as Env;
}

describe('hasOfficialPriceAnchor', () => {
  it('识别目录价、搜索、音频、图像、视频与分时价锚点', () => {
    expect(hasOfficialPriceAnchor('claude-opus-5.6')).toBe(true);
    expect(hasOfficialPriceAnchor('deepseek-search')).toBe(true);
    expect(hasOfficialPriceAnchor('openai-search')).toBe(true);
    expect(hasOfficialPriceAnchor('edge-tts')).toBe(true);
    expect(hasOfficialPriceAnchor('gpt-image-2')).toBe(true);
    expect(hasOfficialPriceAnchor('pixverse-v7')).toBe(true);
    expect(hasOfficialPriceAnchor('deepseek-v4-pro')).toBe(true);
    expect(hasOfficialPriceAnchor('brand-new-unpriced-model')).toBe(false);
    expect(hasOfficialPriceAnchor('glm-5')).toBe(true);
    expect(hasOfficialPriceAnchor('qwen3.5-plus')).toBe(true);
    expect(hasOfficialPriceAnchor('gpt-6')).toBe(false);
  });
});

describe('collectModelGaps', () => {
  it('捕获活跃上游中缺目录条目、缺官方价与未知厂商的模型，且对完整模型静默', () => {
    const items = collectModelGaps([
      {
        model: 'claude-opus-5.6',
        provider_count: 2,
        public_count: 1,
        protocols: ['anthropic-messages'],
      },
      {
        model: 'gpt-6',
        provider_count: 1,
        public_count: 0,
        protocols: ['openai-chat'],
      },
      {
        model: 'deepseek/deepseek-v3.2',
        provider_count: 1,
        public_count: 0,
        protocols: ['openai-responses'],
      },
      {
        model: 'z-ai/glm-4.6v-flash-free',
        provider_count: 1,
        public_count: 1,
        protocols: ['openai-responses'],
      },
      {
        model: 'acme-unpriced-1',
        provider_count: 3,
        public_count: 0,
        protocols: ['openai-chat', 'openai-responses'],
      },
    ]);

    // 完整收录且有官价的 claude-opus-5.6 不应产生任何模型缺口
    expect(items.filter((i) => i.target === 'claude-opus-5.6')).toEqual([]);

    // gpt-6 在目录中有条目但既无官价也无 note：只报 missing_official_price，不报 missing_catalog_entry
    expect(items.filter((i) => i.target === 'gpt-6').map((i) => i.code)).toEqual([
      'missing_official_price',
    ]);

    // 已在目录写明无价原因（note）且未公开上架（public_count=0）的模型不再误报 error
    expect(items.filter((i) => i.target === 'deepseek/deepseek-v3.2')).toEqual([]);

    // 即使目录写了 note，只要违规公开上架（public_count>0）仍硬报 missing_official_price
    expect(
      items.filter((i) => i.target === 'z-ai/glm-4.6v-flash-free').map((i) => i.code),
    ).toEqual(['missing_official_price']);

    // acme-unpriced-1 同时缺目录、缺官价且厂商未知
    const acme = items.filter((i) => i.target === 'acme-unpriced-1');
    expect(acme.map((i) => i.code).sort()).toEqual([
      'missing_catalog_entry',
      'missing_official_price',
      'unknown_vendor',
    ]);
    const missingPrice = acme.find((i) => i.code === 'missing_official_price')!;
    expect(missingPrice.severity).toBe('error');
    expect(missingPrice.details).toMatchObject({
      sources: ['active_provider'],
      active_providers: 3,
      public_listings: 0,
      protocols: ['openai-chat', 'openai-responses'],
      in_catalog: false,
    });

    // 搜索型号由协议自带计价，不误报缺目录或缺官价
    expect(
      items.filter(
        (i) =>
          (i.target === 'deepseek-search' || i.target === 'openai-search') &&
          (i.code === 'missing_catalog_entry' || i.code === 'missing_official_price'),
      ),
    ).toEqual([]);

    // 已收录 catalog/models.json 且在 IMAGE_RATES 具备锚点价的图像模型不再产生 error
    expect(
      items.filter((i) => i.target === 'gpt-image-2' && i.severity === 'error'),
    ).toEqual([]);
  });
});

describe('collectCatalogGaps', () => {
  it('捕获目录中既无官价也无备注说明的条目，跳过已有独立价目表或备注的条目', () => {
    const items = collectCatalogGaps();
    const targets = new Set(items.map((i) => i.target));

    expect(targets.has('gpt-6')).toBe(true);
    expect(targets.has('doubao-seed')).toBe(true);
    // 已补官方价的条目不再报缺价
    expect(targets.has('glm-5')).toBe(false);
    expect(targets.has('qwen3.5-plus')).toBe(false);

    // 有官方价的条目不报
    expect(targets.has('claude-opus-5.6')).toBe(false);
    // 有独立价目表的条目不报
    expect(targets.has('edge-tts')).toBe(false);
    expect(targets.has('pixverse-v7')).toBe(false);
    // 有显式 note 说明为何无官价的条目不报
    expect(targets.has('gemma-4')).toBe(false);
    expect(targets.has('deepseek-v3.2')).toBe(false);
    expect(targets.has('glm-4.6v-flash-free')).toBe(false);
  });
});

describe('collectRuntimeGaps', () => {
  it('完整运行时配置产生 0 缺口，且报告绝不回显任何 Secret', () => {
    const env = fullRuntimeEnv();
    const items = collectRuntimeGaps(env);
    expect(items).toEqual([]);
  });

  it('区分半配置错误（error）与整组未配置（warning），且不泄露明文密钥', () => {
    const partialEnv = fullRuntimeEnv();
    delete partialEnv.BASEVAULT_API_KEY;
    delete partialEnv.CF_ACCOUNT_ID;
    delete partialEnv.SITE_RATE_LIMITER;

    const items = collectRuntimeGaps(partialEnv);
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain('super-secret-master-key-value');
    expect(serialized).not.toContain('super-secret-cf-read-token');

    expect(items.find((i) => i.target === 'BASEVAULT_API_KEY')?.severity).toBe('error');
    expect(items.find((i) => i.target === 'CF_ACCOUNT_ID')?.severity).toBe('error');
    expect(items.find((i) => i.target === 'SITE_RATE_LIMITER')?.severity).toBe('warning');
  });

  it('识别格式非法的 BASEVAULT_URL 为 error', () => {
    const env = fullRuntimeEnv();
    env.BASEVAULT_URL = 'not-a-valid-url';
    const items = collectRuntimeGaps(env);
    expect(items.find((i) => i.target === 'BASEVAULT_URL')?.severity).toBe('error');
  });
});

describe('parseConfigGapsFilter & GET /api/v1/config-gaps', () => {
  it('解析有效多值过滤参数并拒绝非法值', () => {
    expect(
      parseConfigGapsFilter({
        category: 'model, runtime',
        severity: 'error',
        code: 'missing_official_price',
      }),
    ).toEqual({
      category: ['model', 'runtime'],
      severity: ['error'],
      code: ['missing_official_price'],
    });
    expect(() => parseConfigGapsFilter({ category: 'unknown' })).toThrow();
    expect(() => parseConfigGapsFilter({ severity: 'fatal' })).toThrow();
    expect(() => parseConfigGapsFilter({ code: 'no_such_code' })).toThrow();
  });

  it('通过公开路由返回结构化巡检报告，支持过滤且不查询任何私密列', async () => {
    const seenSql: string[] = [];
    const env = fullRuntimeEnv(
      [
        {
          model: 'future-new-model-x',
          provider_count: 1,
          public_count: 0,
          protocols: 'openai-chat',
        },
      ],
      seenSql,
    );

    const res = await app.request('https://norm.ntnl.io/api/v1/config-gaps?code=missing_official_price', {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(seenSql).toHaveLength(1);
    expect(seenSql[0]).not.toContain('sealed_key');
    expect(seenSql[0]).not.toContain('address');
    expect(seenSql[0]).not.toContain('label');
    expect(seenSql[0]).not.toContain('base_url');

    const body = (await res.json()) as ReturnType<typeof buildConfigGapsReport>;
    expect(body.ok).toBe(false);
    expect(body.filters).toEqual({
      category: null,
      severity: null,
      code: ['missing_official_price'],
    });
    expect(body.summary.total).toBe(1);
    expect(body.summary.by_code.missing_official_price).toBe(1);
    expect(body.items[0].target).toBe('future-new-model-x');

    // 当过滤到完整配置的 runtime 维度时，ok 为 true
    const runtimeRes = await app.request('https://norm.ntnl.io/api/v1/config-gaps?category=runtime', {}, env);
    expect(runtimeRes.status).toBe(200);
    const runtimeBody = (await runtimeRes.json()) as ReturnType<typeof buildConfigGapsReport>;
    expect(runtimeBody.ok).toBe(true);
    expect(runtimeBody.summary.total).toBe(0);
    expect(runtimeBody.items).toEqual([]);

    // 非法查询参数返回 400 invalid_filter
    const badRes = await app.request('https://norm.ntnl.io/api/v1/config-gaps?severity=critical', {}, env);
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as { error: string };
    expect(badBody.error).toBe('invalid_filter');
  });
});
