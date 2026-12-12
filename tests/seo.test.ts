import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { CATALOG, CATALOG_SHA256 } from '../src/catalog';
import { GAS_ENTRY_BASE_NANOS, GAS_FORWARD_BASE_NANOS, GAS_SCHEDULE, GAS_SETTLE_NANOS } from '../src/gas';
import { PROTOCOL_SCHEMAS } from '../src/protocols';
import { CANONICAL_PAGES, INDEXNOW_KEY, SITE_URL, buildSeoSnapshot } from '../scripts/seo/data';
import {
  renderCfHeaders,
  renderIndexNowKeyFile,
  renderLlmsFullTxt,
  renderLlmsTxt,
  renderRobotsTxt,
  renderSitemapXml,
} from '../scripts/seo/files';
import {
  renderDocsPage,
  renderModelsPage,
  renderPricingPage,
  renderSecurityPage,
  renderZhOverviewPage,
} from '../scripts/seo/pages';
import { ROOT_TITLE, transformRootIndexHtml } from '../scripts/seo/root-index';
import {
  renderAgentSpendCapPage,
  renderClaudeCodeCopilotPage,
  renderComparePage,
  renderUseCasesPage,
} from '../scripts/seo/use-cases';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const wranglerText = readFileSync(join(repoRoot, 'cloudflare.config.ts'), 'utf8');
const rootTemplate = readFileSync(join(repoRoot, 'index.html'), 'utf8');
const snap = buildSeoSnapshot(wranglerText);

function extractJsonLdScripts(html: string): unknown[] {
  const matches = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  return matches.map((m) => JSON.parse(m[1]));
}

describe('SEO / GEO 构建期快照与源码对齐', () => {
  it('直接从 catalog、protocols、gas 与 cloudflare.config.ts 派生，不漂移', () => {
    expect(snap.catalogCount).toBe(CATALOG.models.length);
    expect(snap.catalogSha256).toBe(CATALOG_SHA256);
    expect(snap.protocols.length).toBe(PROTOCOL_SCHEMAS.length);
    expect(snap.gas.schedule.worker_invocation).toBe(GAS_SCHEDULE.worker_invocation);
    expect(snap.gas.steadyPassthroughNanos).toBe(GAS_ENTRY_BASE_NANOS + GAS_FORWARD_BASE_NANOS + GAS_SETTLE_NANOS);
    expect(snap.wrangler.baseVaultAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(snap.wrangler.depositRouterAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(snap.wrangler.baseCctpRouterAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it('构建产出完全确定（无系统时钟或随机依赖）', () => {
    const snap2 = buildSeoSnapshot(wranglerText);
    expect(renderSitemapXml(snap)).toBe(renderSitemapXml(snap2));
    expect(renderLlmsTxt(snap)).toBe(renderLlmsTxt(snap2));
    expect(renderLlmsFullTxt(snap)).toBe(renderLlmsFullTxt(snap2));
    expect(transformRootIndexHtml(rootTemplate, snap)).toBe(transformRootIndexHtml(rootTemplate, snap2));
  });
});

describe('robots.txt、sitemap.xml、llms.txt 与 _headers', () => {
  it('robots.txt 允许主流搜索引擎与 AI 爬虫、声明 Content-Signal 并保护私有接口', () => {
    const robots = renderRobotsTxt();
    expect(robots).toContain('User-agent: *');
    expect(robots).toContain('Content-Signal: search=yes, ai-input=yes, ai-train=yes');
    for (const bot of ['Googlebot', 'GPTBot', 'OAI-SearchBot', 'ClaudeBot', 'PerplexityBot', 'Bingbot']) {
      expect(robots).toContain(`User-agent: ${bot}`);
    }
    expect(robots).toContain('Allow: /api/v1/market');
    expect(robots).toContain('Allow: /api/v1/attestation');
    expect(robots).toContain('Disallow: /api/v1/auth/');
    expect(robots).toContain('Disallow: /v1/');
    expect(robots).toContain(`Sitemap: ${SITE_URL}/sitemap.xml`);
  });

  it('sitemap.xml 收录全部规范页面且包含中英 hreflang', () => {
    const xml = renderSitemapXml(snap);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    for (const page of CANONICAL_PAGES) {
      expect(xml).toContain(`<loc>${SITE_URL}${page.path}</loc>`);
    }
    expect(xml).toContain(`hreflang="en" href="${SITE_URL}/"`);
    expect(xml).toContain(`hreflang="zh-CN" href="${SITE_URL}/zh/"`);
    expect(xml).toContain(`hreflang="x-default" href="${SITE_URL}/"`);
    expect(xml).toContain(`<lastmod>${snap.catalogUpdatedAt}</lastmod>`);
  });

  it('llms.txt 与 llms-full.txt 符合 llmstxt.org 结构并覆盖全部模型与协议', () => {
    const shortDoc = renderLlmsTxt(snap);
    expect(shortDoc.startsWith('# Norm\n\n> ')).toBe(true);
    expect(shortDoc).toContain(`${SITE_URL}/models/`);
    expect(shortDoc).toContain(`${SITE_URL}/pricing/`);
    expect(shortDoc).toContain(`${SITE_URL}/docs/`);
    expect(shortDoc).toContain(`${SITE_URL}/security/`);
    expect(shortDoc).toContain(`${SITE_URL}/zh/`);
    expect(shortDoc).toContain(`${SITE_URL}/use-cases/`);
    expect(shortDoc).toContain(`${SITE_URL}/use-cases/claude-code-copilot/`);
    expect(shortDoc).toContain(`${SITE_URL}/use-cases/agent-spend-cap/`);
    expect(shortDoc).toContain(`${SITE_URL}/compare/`);
    expect(shortDoc).toContain(`${SITE_URL}/llms-full.txt`);

    const fullDoc = renderLlmsFullTxt(snap);
    for (const entry of CATALOG.models) {
      expect(fullDoc, `llms-full.txt 缺少模型 ${entry.match}`).toContain(`\`${entry.match}\``);
    }
    for (const proto of PROTOCOL_SCHEMAS) {
      expect(fullDoc, `llms-full.txt 缺少协议 ${proto.protocol}`).toContain(`\`${proto.protocol}\``);
    }
    expect(fullDoc).toContain(snap.wrangler.baseVaultAddress);
    expect(fullDoc).toContain(snap.wrangler.depositRouterAddress);
  });

  it('_headers 符合 Wrangler 解析规则（每条路径至多一个 * 通配符，防止 workers.dev 与 llms 重复收录）', () => {
    const headers = renderCfHeaders();
    const ruleLines = headers
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#') && (/^https?:\/\//.test(l) || l.startsWith('/')));

    expect(ruleLines.length).toBeGreaterThanOrEqual(6);
    for (const rule of ruleLines) {
      const wildcardCount = (rule.match(/\*/g) ?? []).length;
      expect(wildcardCount, `${rule} 含多个通配符`).toBeLessThanOrEqual(1);
    }
    expect(headers).toContain('X-Robots-Tag: noindex, follow');
    expect(headers).toContain('X-Robots-Tag: noindex, nofollow');
    expect(headers).toContain('Content-Signal: search=yes, ai-input=yes, ai-train=yes');
  });

  it('IndexNow 校验 Key 满足规范（8–128 位字母数字）', () => {
    const key = renderIndexNowKeyFile();
    expect(key).toBe(INDEXNOW_KEY);
    expect(key).toMatch(/^[a-zA-Z0-9-]{8,128}$/);
  });
});

describe('HTML 元信息、结构化数据、语义首屏与社交卡片', () => {
  const renderedPages: Array<{ path: string; html: string }> = [
    { path: '/', html: transformRootIndexHtml(rootTemplate, snap) },
    { path: '/zh/', html: renderZhOverviewPage(snap) },
    { path: '/use-cases/', html: renderUseCasesPage(snap) },
    { path: '/use-cases/claude-code-copilot/', html: renderClaudeCodeCopilotPage(snap) },
    { path: '/use-cases/agent-spend-cap/', html: renderAgentSpendCapPage(snap) },
    { path: '/compare/', html: renderComparePage(snap) },
    { path: '/models/', html: renderModelsPage(snap) },
    { path: '/pricing/', html: renderPricingPage(snap) },
    { path: '/docs/', html: renderDocsPage(snap) },
    { path: '/security/', html: renderSecurityPage(snap) },
  ];

  it('所有页面使用规范 property="og:*"、twitter:*、canonical 与可解析 JSON-LD', () => {
    for (const { path, html } of renderedPages) {
      expect(html, `${path} 仍存在错误的 name="og:"`).not.toContain('name="og:');
      expect(html, `${path} 缺少 canonical`).toContain(`<link rel="canonical" href="${SITE_URL}${path}" />`);
      expect(html, `${path} 缺少 og:title`).toContain('property="og:title"');
      expect(html, `${path} 缺少 og:description`).toContain('property="og:description"');
      expect(html, `${path} 缺少 og:image`).toContain(`property="og:image" content="${SITE_URL}/og-card.png"`);
      expect(html, `${path} 缺少 twitter:card`).toContain('name="twitter:card" content="summary_large_image"');
      expect(html, `${path} 缺少 h1`).toMatch(/<h1[\s>]/);

      const ldBlocks = extractJsonLdScripts(html);
      expect(ldBlocks.length, `${path} 缺少 JSON-LD`).toBeGreaterThanOrEqual(1);
      expect((ldBlocks[0] as Record<string, unknown>)['@context']).toBe('https://schema.org');
    }
  });

  it('根文档替换全部占位符并输出无 JS 可读首屏与全部专题内链', () => {
    const rootHtml = renderedPages[0].html;
    expect(rootHtml).not.toContain('<!-- NORM_SEO_HEAD -->');
    expect(rootHtml).not.toContain('<!-- NORM_SEO_FALLBACK -->');
    expect(rootHtml).toContain(ROOT_TITLE.replaceAll('&', '&amp;'));
    expect(rootHtml).toContain('href="/models/"');
    expect(rootHtml).toContain('href="/pricing/"');
    expect(rootHtml).toContain('href="/docs/"');
    expect(rootHtml).toContain('href="/security/"');
    expect(rootHtml).toContain('href="/use-cases/"');
    expect(rootHtml).toContain('href="/compare/"');
    expect(rootHtml).toContain('href="/zh/"');
    expect(rootHtml).toContain('href="https://newname.ai/badge?ref=norm"');
    expect(rootHtml).toContain('data-newname-badge="norm"');
    expect(rootHtml).toContain('src="https://newname.ai/badge/listed.svg"');
  });

  it('全局 i18n 统一走 localStorage(norm.lang) + IconButton 下拉切换，绝不出现 ?lang= URL 控语言', () => {
    const i18nSrc = readFileSync(join(repoRoot, 'web', 'src', 'i18n.tsx'), 'utf8');
    expect(i18nSrc).not.toContain("get('lang')");
    expect(i18nSrc).not.toContain('readLangFromQuery');

    for (const { path, html } of renderedPages) {
      expect(html, `${path} 不应包含 ?lang= URL 参数`).not.toContain('?lang=');
      if (path !== '/') {
        expect(html, `${path} 缺少全局 norm.lang 初始化脚本`).toContain("localStorage.getItem(k)");
        expect(html, `${path} 缺少 IconButton 语言下拉菜单`).toContain('data-lang-menu');
        expect(html, `${path} 缺少中文切换项`).toContain('data-set-lang="zh"');
        expect(html, `${path} 缺少英文切换项`).toContain('data-set-lang="en"');
      }
    }

    for (const p of ['/use-cases/', '/use-cases/claude-code-copilot/', '/use-cases/agent-spend-cap/', '/compare/']) {
      const page = renderedPages.find((item) => item.path === p);
      expect(page?.html, `${p} 缺少中文双语内容`).toContain('class="i18n-zh"');
      expect(page?.html, `${p} 缺少英文双语内容`).toContain('class="i18n-en"');
    }
  });

  it('web/public/og-card.png 存在且为合法的 1200×630 PNG', () => {
    const bytes = readFileSync(join(repoRoot, 'web', 'public', 'og-card.png'));
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    expect(Array.from(bytes.slice(0, 8))).toEqual(sig);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(view.getUint32(16, false)).toBe(1200);
    expect(view.getUint32(20, false)).toBe(630);
  });
});
