/**
 * 静态 SEO / GEO 专题页的共享版式与组件。
 *
 * 与 Norm 主站完全一致的黑白建筑风：无色相灰阶、细发丝边框、等宽技术标注、
 * 原生暗色模式自适应，零外部字体阻塞、零重型运行时脚本，边缘静态直出（0 Worker 调用）。
 */
import { LOGO_URL, OG_IMAGE_URL, REPO_URL, SITE_URL } from './data';

export function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** 安全序列化 JSON-LD：转义 `<` 防止 `</script>` 注入。 */
export function jsonLdScript(payload: unknown): string {
  const serialized = JSON.stringify(payload).replaceAll('<', '\\u003c');
  return `<script type="application/ld+json">${serialized}</script>`;
}

export type AlternateLink = {
  hreflang: string;
  href: string;
};

export type StaticPageOptions = {
  lang: 'en' | 'zh-CN';
  canonicalPath: string;
  title: string;
  description: string;
  ogType?: 'website' | 'article';
  alternates?: readonly AlternateLink[];
  jsonLd: unknown;
  activeNav: 'home' | 'zh' | 'use-cases' | 'compare' | 'models' | 'pricing' | 'docs' | 'security';
  bodyHtml: string;
  inlineScript?: string;
};

export const SHARED_STYLES = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #0a0a0a;
  --muted: #f5f5f5;
  --muted-fg: #5c5c5c;
  --card: #ffffff;
  --border: #e5e5e5;
  --primary: #0a0a0a;
  --primary-fg: #ffffff;
  --code-bg: #f6f6f6;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0a0a0a;
    --fg: #ededed;
    --muted: #161616;
    --muted-fg: #a1a1a1;
    --card: #111111;
    --border: #262626;
    --primary: #fafafa;
    --primary-fg: #0a0a0a;
    --code-bg: #141414;
  }
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", sans-serif;
  line-height: 1.65;
  -webkit-font-smoothing: antialiased;
}
a { color: inherit; text-decoration-color: var(--border); text-underline-offset: 4px; }
a:hover { text-decoration-color: currentColor; }
code, pre, .mono { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace; }
code {
  font-size: 0.9em;
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 5px;
  padding: 0.1em 0.35em;
}
pre {
  background: var(--code-bg);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px 20px;
  overflow-x: auto;
  font-size: 13.5px;
  line-height: 1.75;
  margin: 16px 0;
}
pre code { background: none; border: none; padding: 0; font-size: inherit; }
.wrap { max-width: 1120px; margin: 0 auto; padding: 0 24px; }
.topbar {
  position: sticky; top: 0; z-index: 30;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg) 88%, transparent);
  backdrop-filter: blur(10px);
}
.topbar-inner {
  display: flex; align-items: center; justify-content: space-between;
  gap: 16px; min-height: 64px; flex-wrap: wrap; padding: 10px 0;
}
.brand {
  display: inline-flex; align-items: center; gap: 10px;
  font-weight: 600; font-size: 17px; letter-spacing: -0.02em; text-decoration: none;
}
.nav-links { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.nav-links a {
  padding: 6px 11px; border-radius: 8px; font-size: 14px;
  color: var(--muted-fg); text-decoration: none; transition: background 120ms, color 120ms;
}
.nav-links a:hover, .nav-links a[aria-current="page"] {
  background: var(--muted); color: var(--fg);
}
.nav-actions { display: flex; align-items: center; gap: 8px; }
.btn {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 9px 16px; border-radius: 10px; font-size: 14px; font-weight: 500;
  text-decoration: none; border: 1px solid var(--border); transition: opacity 120ms, background 120ms;
}
.btn-primary { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
.btn-primary:hover { opacity: 0.9; }
.btn-outline { background: transparent; color: var(--fg); }
.btn-outline:hover { background: var(--muted); }
.hero { border-bottom: 1px solid var(--border); padding: 56px 0 48px; }
.eyebrow {
  font-size: 12px; letter-spacing: 0.2em; text-transform: uppercase;
  color: var(--muted-fg); margin: 0 0 14px;
}
h1 {
  font-size: clamp(2.1rem, 4.6vw, 3.4rem);
  line-height: 1.08; letter-spacing: -0.04em; font-weight: 650; margin: 0 0 18px;
}
h2 {
  font-size: clamp(1.45rem, 2.5vw, 2rem);
  line-height: 1.18; letter-spacing: -0.03em; font-weight: 600; margin: 0 0 14px;
}
h3 { font-size: 1.1rem; line-height: 1.3; font-weight: 600; margin: 0 0 8px; }
.lead { font-size: 17px; color: var(--muted-fg); max-width: 740px; margin: 0; }
.cta-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 24px; }
.section { border-bottom: 1px solid var(--border); padding: 48px 0; }
.metrics {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 16px; margin-top: 28px;
}
.metric {
  border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; background: var(--card);
}
.metric-val { font-size: 28px; font-weight: 650; letter-spacing: -0.03em; font-variant-numeric: tabular-nums; }
.metric-lbl { font-size: 13px; color: var(--muted-fg); margin-top: 4px; }
.grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 20px; margin-top: 20px; }
.grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 16px; margin-top: 20px; }
.card {
  border: 1px solid var(--border); border-radius: 16px; padding: 22px 24px; background: var(--card);
}
.card-muted { background: var(--muted); }
.card p { margin: 8px 0 0; color: var(--muted-fg); font-size: 15px; }
.card ul { margin: 12px 0 0; padding-left: 18px; font-size: 14.5px; }
.card li { margin: 6px 0; }
.table-wrap {
  overflow-x: auto; border: 1px solid var(--border); border-radius: 14px;
  background: var(--card); margin-top: 18px;
}
table { width: 100%; border-collapse: collapse; font-size: 14px; text-align: left; }
th, td { padding: 11px 14px; border-bottom: 1px solid var(--border); vertical-align: top; }
tr:last-child td { border-bottom: none; }
th {
  font-size: 12px; letter-spacing: 0.08em; text-transform: uppercase;
  color: var(--muted-fg); font-weight: 500; background: var(--muted);
}
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.pill {
  display: inline-block; font-size: 12px; padding: 2px 8px; border-radius: 999px;
  border: 1px solid var(--border); color: var(--muted-fg); background: var(--muted);
  white-space: nowrap;
}
.pill-solid { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
.crumbs { font-size: 13px; color: var(--muted-fg); margin: 0 0 16px; }
.crumbs a { text-decoration: none; }
.crumbs a:hover { color: var(--fg); text-decoration: underline; }
.faq-list { display: grid; gap: 12px; margin-top: 18px; }
details.faq {
  border: 1px solid var(--border); border-radius: 12px; padding: 14px 18px; background: var(--card);
}
details.faq summary { cursor: pointer; font-weight: 600; font-size: 15.5px; }
details.faq p { margin: 10px 0 0; color: var(--muted-fg); font-size: 14.5px; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-top: 18px; }
.filter-input {
  flex: 1 1 260px; max-width: 420px; padding: 9px 14px; font-size: 14px;
  border: 1px solid var(--border); border-radius: 10px; background: var(--card); color: var(--fg);
}
.vendor-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 14px; }
.chip-btn {
  padding: 5px 11px; border-radius: 999px; font-size: 12.5px; cursor: pointer;
  border: 1px solid var(--border); background: var(--card); color: var(--muted-fg);
}
.chip-btn.active, .chip-btn:hover { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
footer { padding: 40px 0 32px; color: var(--muted-fg); font-size: 14px; }
.footer-grid { display: grid; grid-template-columns: 1.5fr repeat(3, 1fr); gap: 28px; }
@media (max-width: 820px) { .footer-grid { grid-template-columns: 1fr 1fr; } }
@media (max-width: 760px) { .topbar { position: static; } }
@media (max-width: 520px) { .footer-grid { grid-template-columns: 1fr; } }
.footer-col h4 {
  font-size: 12px; letter-spacing: 0.16em; text-transform: uppercase;
  margin: 0 0 10px; color: var(--muted-fg);
}
.footer-col ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 7px; }
.footer-col a { text-decoration: none; color: var(--fg); opacity: 0.8; }
.footer-col a:hover { opacity: 1; text-decoration: underline; }
.footer-bottom {
  margin-top: 28px; padding-top: 18px; border-top: 1px solid var(--border);
  display: flex; justify-content: space-between; flex-wrap: wrap; gap: 12px; font-size: 12.5px;
}
`.trim();

const RING_MARK_SVG = `<svg width="26" height="26" viewBox="0 0 64 64" fill="none" aria-hidden="true"><circle cx="32" cy="32" r="19.5" stroke="currentColor" stroke-width="9" /></svg>`;

export function renderNav(active: StaticPageOptions['activeNav'], isZh: boolean): string {
  const marketHref = isZh ? '/?lang=zh#/market' : '/?lang=en#/market';
  const cur = (key: StaticPageOptions['activeNav']) => (active === key ? ' aria-current="page"' : '');
  const labels = isZh
    ? {
        home: 'English',
        zh: '中文概览',
        useCases: '场景指南',
        compare: '横向对比',
        models: '模型与官价',
        pricing: 'Gas 与计费',
        docs: 'API 文档',
        security: '安全与金库',
        cta: '进入市场 →',
      }
    : {
        home: 'Overview',
        zh: '中文',
        useCases: 'Use Cases',
        compare: 'Compare',
        models: 'Models',
        pricing: 'Pricing & Gas',
        docs: 'API Docs',
        security: 'Security & Vault',
        cta: 'Open Market →',
      };

  return `<header class="topbar">
  <div class="wrap topbar-inner">
    <a class="brand" href="${isZh ? '/zh/' : '/'}" aria-label="Norm">
      ${RING_MARK_SVG}
      <span>Norm</span>
    </a>
    <nav class="nav-links" aria-label="Primary">
      <a href="/"${cur('home')}>${labels.home}</a>
      <a href="/use-cases/"${cur('use-cases')}>${labels.useCases}</a>
      <a href="/compare/"${cur('compare')}>${labels.compare}</a>
      <a href="/models/"${cur('models')}>${labels.models}</a>
      <a href="/pricing/"${cur('pricing')}>${labels.pricing}</a>
      <a href="/docs/"${cur('docs')}>${labels.docs}</a>
      <a href="/security/"${cur('security')}>${labels.security}</a>
      <a href="/zh/"${cur('zh')}>${labels.zh}</a>
    </nav>
    <div class="nav-actions">
      <a class="btn btn-outline" href="${REPO_URL}" target="_blank" rel="noreferrer">GitHub</a>
      <a class="btn btn-primary" href="${marketHref}">${labels.cta}</a>
    </div>
  </div>
</header>`;
}

export function renderFooter(isZh: boolean): string {
  const langParam = isZh ? '?lang=zh' : '?lang=en';
  return `<footer>
  <div class="wrap">
    <div class="footer-grid">
      <div>
        <div class="brand">${RING_MARK_SVG}<span>Norm</span></div>
        <p style="margin-top:10px;max-width:300px;">${
          isZh
            ? '单个 Cloudflare Worker 与 D1 数据库。开源、零留存、构建哈希与计费规则公开可核验的 P2P 模型市场与个人托管网关。'
            : 'One Cloudflare Worker and one D1 database. Open-source, zero-retention P2P AI model exchange and private BYOK gateway with publicly verifiable builds and pricing.'
        }</p>
      </div>
      <div class="footer-col">
        <h4>${isZh ? '产品控制台' : 'Console'}</h4>
        <ul>
          <li><a href="/${langParam}#/market">${isZh ? '实时交易盘口' : 'Live Order Book'}</a></li>
          <li><a href="/${langParam}#/providers">${isZh ? '个人托管网关 / 挂牌' : 'Personal Gateway / Sell'}</a></li>
          <li><a href="/${langParam}#/models">${isZh ? '模型总表' : 'Model Explorer'}</a></li>
          <li><a href="/${langParam}#/funds">${isZh ? '多链 USDC 资金' : 'USDC Funds & Reserve'}</a></li>
          <li><a href="/${langParam}#/attestation">${isZh ? '在线构建证明' : 'Live Attestation'}</a></li>
        </ul>
      </div>
      <div class="footer-col">
        <h4>${isZh ? '公开规格与文档' : 'Specifications'}</h4>
        <ul>
          <li><a href="/use-cases/">${isZh ? '60 秒场景上手指南' : '60-Second Use Cases'}</a></li>
          <li><a href="/compare/">${isZh ? '横向方案对比' : 'Compare Alternatives'}</a></li>
          <li><a href="/models/">${isZh ? '模型目录与官价表' : 'Model Catalog & Pricing'}</a></li>
          <li><a href="/pricing/">${isZh ? '动态 Gas 与费用拆解' : 'Dynamic Gas & Fees'}</a></li>
          <li><a href="/docs/">${isZh ? 'API 与 SDK 接入指南' : 'API & SDK Quickstart'}</a></li>
          <li><a href="/security/">${isZh ? '零留存与不可升级金库' : 'ZDR Security & Vault'}</a></li>
          <li><a href="/zh/">中文概览</a> · <a href="/">English</a></li>
        </ul>
      </div>
      <div class="footer-col">
        <h4>${isZh ? '机器可读与源码' : 'Machine-Readable & Source'}</h4>
        <ul>
          <li><a href="/llms.txt">llms.txt</a> · <a href="/llms-full.txt">llms-full.txt</a></li>
          <li><a href="/api/v1/market">/api/v1/market (JSON)</a></li>
          <li><a href="/api/v1/model-catalog">/api/v1/model-catalog</a></li>
          <li><a href="/api/v1/attestation">/api/v1/attestation</a></li>
          <li><a href="${REPO_URL}" target="_blank" rel="noreferrer">GitHub · No-Trade-No-Life/norm</a></li>
        </ul>
      </div>
    </div>
    <div class="footer-bottom mono">
      <span>© 2026 Norm · NormAI Next · <a href="https://www.ntnl.io/">No Trade No Life</a></span>
      <span>norm.ntnl.io</span>
    </div>
  </div>
</footer>`;
}

export function renderStaticPage(options: StaticPageOptions): string {
  const canonicalUrl = `${SITE_URL}${options.canonicalPath}`;
  const isZh = options.lang === 'zh-CN';
  const alternatesHtml = (options.alternates ?? [])
    .map((alt) => `    <link rel="alternate" hreflang="${esc(alt.hreflang)}" href="${esc(alt.href)}" />`)
    .join('\n');

  return `<!doctype html>
<html lang="${options.lang}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${esc(options.title)}</title>
    <meta name="description" content="${esc(options.description)}" />
    <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />
    <meta name="application-name" content="Norm" />
    <meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff" />
    <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0a0a0a" />
    <link rel="canonical" href="${esc(canonicalUrl)}" />
${alternatesHtml ? `${alternatesHtml}\n` : ''}    <link rel="alternate" type="text/markdown" title="Norm LLMs summary" href="${SITE_URL}/llms.txt" />
    <link rel="icon" type="image/svg+xml" href="/normai.svg" />
    <meta property="og:type" content="${options.ogType ?? 'website'}" />
    <meta property="og:site_name" content="Norm" />
    <meta property="og:locale" content="${isZh ? 'zh_CN' : 'en_US'}" />
    <meta property="og:locale:alternate" content="${isZh ? 'en_US' : 'zh_CN'}" />
    <meta property="og:url" content="${esc(canonicalUrl)}" />
    <meta property="og:title" content="${esc(options.title)}" />
    <meta property="og:description" content="${esc(options.description)}" />
    <meta property="og:image" content="${OG_IMAGE_URL}" />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="Norm — Verifiable P2P AI Model Market &amp; Private BYOK Gateway" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${esc(options.title)}" />
    <meta name="twitter:description" content="${esc(options.description)}" />
    <meta name="twitter:image" content="${OG_IMAGE_URL}" />
    <meta name="twitter:image:alt" content="Norm — Verifiable P2P AI Model Market &amp; Private BYOK Gateway" />
    ${jsonLdScript(options.jsonLd)}
    <style>${SHARED_STYLES}</style>
  </head>
  <body>
    ${renderNav(options.activeNav, isZh)}
    <main>
      ${options.bodyHtml}
    </main>
    ${renderFooter(isZh)}
    ${options.inlineScript ? `<script>${options.inlineScript}</script>` : ''}
  </body>
</html>
`;
}

export function orgSchemaNode() {
  return {
    '@type': 'Organization',
    '@id': `${SITE_URL}/#organization`,
    name: 'No Trade No Life',
    alternateName: 'NTNL',
    url: 'https://www.ntnl.io/',
    logo: LOGO_URL,
    sameAs: ['https://github.com/No-Trade-No-Life', REPO_URL],
  };
}

export function breadcrumbSchema(items: Array<{ name: string; url: string }>) {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: item.name,
      item: item.url,
    })),
  };
}
