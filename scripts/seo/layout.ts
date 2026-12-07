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

/** 构建期行内双语文本（与 SPA 共享 localStorage('norm.lang')，零懒加载、不靠 URL 切换）。 */
export function bi(zh: string, en: string): string {
  return `<span class="i18n-zh">${esc(zh)}</span><span class="i18n-en">${esc(en)}</span>`;
}

/** 构建期行内双语富文本（调用方保证内容已安全转义）。 */
export function biRaw(zhHtml: string, enHtml: string): string {
  return `<span class="i18n-zh">${zhHtml}</span><span class="i18n-en">${enHtml}</span>`;
}

/** 构建期块级双语容器。 */
export function biBlock(zhHtml: string, enHtml: string): string {
  return `<div class="i18n-zh">${zhHtml}</div><div class="i18n-en">${enHtml}</div>`;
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
html[data-lang="zh"] .i18n-en { display: none !important; }
html[data-lang="en"] .i18n-zh { display: none !important; }
.nav-actions { display: flex; align-items: center; gap: 8px; }
.lang-menu { position: relative; }
.lang-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 38px; height: 38px; border-radius: 10px; border: 1px solid transparent;
  background: transparent; color: var(--muted-fg); cursor: pointer;
  transition: background 120ms, color 120ms, border-color 120ms;
}
.lang-btn:hover, .lang-btn[aria-expanded="true"] {
  background: var(--muted); color: var(--fg); border-color: var(--border);
}
.lang-popover {
  position: absolute; right: 0; top: calc(100% + 6px); min-width: 152px;
  padding: 6px; border-radius: 12px; border: 1px solid var(--border);
  background: var(--card); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.12);
  display: none; flex-direction: column; gap: 2px; z-index: 60;
}
.lang-popover.open { display: flex; }
.lang-popover-label {
  padding: 6px 10px 4px; font-size: 11px; letter-spacing: 0.14em;
  text-transform: uppercase; color: var(--muted-fg);
}
.lang-option {
  display: flex; align-items: center; justify-content: space-between; width: 100%;
  padding: 7px 10px; border: 0; border-radius: 8px; background: transparent;
  color: var(--fg); font-size: 14px; text-align: left; cursor: pointer;
}
.lang-option:hover { background: var(--muted); }
.lang-option .check { opacity: 0; font-size: 13px; }
html[data-lang="zh"] .lang-option[data-set-lang="zh"] .check,
html[data-lang="en"] .lang-option[data-set-lang="en"] .check { opacity: 1; }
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

const LANGUAGES_ICON_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg>`;

export function renderNav(active: StaticPageOptions['activeNav']): string {
  const cur = (key: StaticPageOptions['activeNav']) => (active === key ? ' aria-current="page"' : '');

  return `<header class="topbar">
  <div class="wrap topbar-inner">
    <a class="brand" href="/" aria-label="Norm">
      ${RING_MARK_SVG}
      <span>Norm</span>
    </a>
    <nav class="nav-links" aria-label="Primary">
      <a href="/"${cur('home')}>${bi('首页', 'Overview')}</a>
      <a href="/use-cases/"${cur('use-cases')}>${bi('上手场景', 'Use Cases')}</a>
      <a href="/compare/"${cur('compare')}>${bi('横向对比', 'Compare')}</a>
      <a href="/models/"${cur('models')}>${bi('模型与官价', 'Models')}</a>
      <a href="/pricing/"${cur('pricing')}>${bi('Gas 与计费', 'Pricing & Gas')}</a>
      <a href="/docs/"${cur('docs')}>${bi('API 文档', 'API Docs')}</a>
      <a href="/security/"${cur('security')}>${bi('安全与金库', 'Security & Vault')}</a>
    </nav>
    <div class="nav-actions">
      <div class="lang-menu" data-lang-menu>
        <button type="button" class="lang-btn" data-lang-trigger aria-haspopup="menu" aria-expanded="false" aria-label="Language / 语言">
          ${LANGUAGES_ICON_SVG}
        </button>
        <div class="lang-popover" data-lang-popover role="menu">
          <div class="lang-popover-label">${bi('语言', 'Language')}</div>
          <button type="button" class="lang-option" role="menuitemradio" data-set-lang="zh">
            <span>简体中文</span><span class="check" aria-hidden="true">✓</span>
          </button>
          <button type="button" class="lang-option" role="menuitemradio" data-set-lang="en">
            <span>English</span><span class="check" aria-hidden="true">✓</span>
          </button>
        </div>
      </div>
      <a class="btn btn-outline" href="${REPO_URL}" target="_blank" rel="noreferrer">GitHub</a>
      <a class="btn btn-primary" href="/#/market">${bi('进入市场 →', 'Open Market →')}</a>
    </div>
  </div>
</header>`;
}

export function renderFooter(): string {
  return `<footer>
  <div class="wrap">
    <div class="footer-grid">
      <div>
        <div class="brand">${RING_MARK_SVG}<span>Norm</span></div>
        <p style="margin-top:10px;max-width:300px;">${bi(
          '单个 Cloudflare Worker 与 D1 数据库。开源、零留存、构建哈希与计费规则公开可核验的 P2P 模型市场与个人托管网关。',
          'One Cloudflare Worker and one D1 database. Open-source, zero-retention P2P AI model exchange and private BYOK gateway with publicly verifiable builds and pricing.',
        )}</p>
      </div>
      <div class="footer-col">
        <h4>${bi('产品控制台', 'Console')}</h4>
        <ul>
          <li><a href="/#/market">${bi('实时交易盘口', 'Live Order Book')}</a></li>
          <li><a href="/#/providers">${bi('个人托管网关 / 挂牌', 'Personal Gateway / Sell')}</a></li>
          <li><a href="/#/consumers">${bi('下游消费者密钥', 'Consumer Keys')}</a></li>
          <li><a href="/#/funds">${bi('多链 USDC 资金', 'USDC Funds & Reserve')}</a></li>
          <li><a href="/#/attestation">${bi('在线构建证明', 'Live Attestation')}</a></li>
        </ul>
      </div>
      <div class="footer-col">
        <h4>${bi('公开规格与指南', 'Specifications')}</h4>
        <ul>
          <li><a href="/use-cases/">${bi('60 秒场景上手指南', '60-Second Use Cases')}</a></li>
          <li><a href="/compare/">${bi('横向方案对比', 'Compare Alternatives')}</a></li>
          <li><a href="/models/">${bi('模型目录与官价表', 'Model Catalog & Pricing')}</a></li>
          <li><a href="/pricing/">${bi('动态 Gas 与费用拆解', 'Dynamic Gas & Fees')}</a></li>
          <li><a href="/docs/">${bi('API 与 SDK 接入指南', 'API & SDK Quickstart')}</a></li>
          <li><a href="/security/">${bi('零留存与不可升级金库', 'ZDR Security & Vault')}</a></li>
        </ul>
      </div>
      <div class="footer-col">
        <h4>${bi('机器可读与源码', 'Machine-Readable & Source')}</h4>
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

/**
 * 与 SPA（web/src/i18n.tsx）完全对齐的全局语言初始化与 IconButton 交互脚本：
 *   - 唯一状态源：localStorage('norm.lang')，未设置时按 navigator.languages 自动检测
 *   - 绝不读取或改写 URL 参数，切完语言后全站（SPA + 静态页）立即同步
 */
const GLOBAL_I18N_HEAD_SCRIPT = `(function(){var k='norm.lang',l=null;try{var s=localStorage.getItem(k);if(s==='zh'||s==='en')l=s;}catch(e){}if(!l){try{var cs=(navigator.languages&&navigator.languages.length)?navigator.languages:[navigator.language];for(var i=0;i<cs.length;i++){var c=cs[i];if(typeof c==='string'&&c.toLowerCase().indexOf('zh')===0){l='zh';break;}if(typeof c==='string'&&c.trim()){l='en';break;}}}catch(e){}}if(!l)l='en';var r=document.documentElement;r.setAttribute('data-lang',l);r.lang=l==='zh'?'zh-CN':'en';})();`;

const GLOBAL_I18N_MENU_SCRIPT = `(function(){var k='norm.lang',m=document.querySelector('[data-lang-menu]');if(!m)return;var t=m.querySelector('[data-lang-trigger]'),p=m.querySelector('[data-lang-popover]');function set(n){if(n!=='zh'&&n!=='en')return;try{localStorage.setItem(k,n);}catch(e){}document.documentElement.setAttribute('data-lang',n);document.documentElement.lang=n==='zh'?'zh-CN':'en';}function close(){if(p)p.classList.remove('open');if(t)t.setAttribute('aria-expanded','false');}if(t&&p){t.addEventListener('click',function(e){e.stopPropagation();var o=p.classList.toggle('open');t.setAttribute('aria-expanded',o?'true':'false');});p.addEventListener('click',function(e){var b=e.target&&e.target.closest&&e.target.closest('[data-set-lang]');if(!b)return;set(b.getAttribute('data-set-lang'));close();});document.addEventListener('click',function(e){if(!m.contains(e.target))close();});document.addEventListener('keydown',function(e){if(e.key==='Escape')close();});}window.addEventListener('storage',function(e){if(e.key===k&&(e.newValue==='zh'||e.newValue==='en')){document.documentElement.setAttribute('data-lang',e.newValue);document.documentElement.lang=e.newValue==='zh'?'zh-CN':'en';}});})();`;

export function renderStaticPage(options: StaticPageOptions): string {
  const canonicalUrl = `${SITE_URL}${options.canonicalPath}`;
  const isZh = options.lang === 'zh-CN';
  const alternatesHtml = (options.alternates ?? [])
    .map((alt) => `    <link rel="alternate" hreflang="${esc(alt.hreflang)}" href="${esc(alt.href)}" />`)
    .join('\n');

  return `<!doctype html>
<html lang="${options.lang}" data-lang="${isZh ? 'zh' : 'en'}">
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
    <script>${GLOBAL_I18N_HEAD_SCRIPT}</script>
    <style>${SHARED_STYLES}</style>
  </head>
  <body>
    ${renderNav(options.activeNav)}
    <main>
      ${options.bodyHtml}
    </main>
    ${renderFooter()}
    <script>${GLOBAL_I18N_MENU_SCRIPT}</script>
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
