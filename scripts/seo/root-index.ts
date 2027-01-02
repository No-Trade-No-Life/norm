/**
 * SPA 根文档 `index.html` 的构建期 SEO / GEO 增强：
 *   1. 修复并补齐 `<head>` 元标签（规范 `property="og:*"`、`twitter:*`、`canonical`、
 *      中英 `hreflang`、`llms.txt` alternate 与多实体 JSON-LD `@graph`）；
 *   2. 在 `<div id="root">` 中注入可读的语义首屏快照（面向不执行 JS 的搜索引擎初抓与
 *      AI 爬虫如 GPTBot / ClaudeBot / PerplexityBot）；浏览器加载 React 后由 `createRoot`
 *      无闪烁接管为完整交互式应用，不使用 `display:none` 规避 cloaking 风险。
 */
import {
  LOGO_URL,
  OG_IMAGE_URL,
  REPO_URL,
  SITE_URL,
  formatInt,
  type SeoSnapshot,
} from './data';
import { esc, jsonLdScript, orgSchemaNode } from './layout';

export const ROOT_TITLE = 'Norm · The Only AI Gateway You Need (LLMs, Web Search & P2P Exchange)';
export const ROOT_DESCRIPTION =
  'No servers, no signup. Open-source, zero-data-retention (ZDR) AI API gateway for LLMs, web search, image, and audio APIs — plus a 0% markup P2P exchange on one Cloudflare Worker + D1 with 4 native dialects, Agent spend caps, and verifiable builds.';

export function buildRootJsonLd(snap: SeoSnapshot) {
  const faq = [
    {
      q: 'What is Norm?',
      a: `Norm (https://norm.ntnl.io) is an open-source, zero-data-retention P2P AI model marketplace and private hosted BYOK API gateway running on a single Cloudflare Worker and D1 database. It bridges OpenAI, Anthropic, and Google Gemini APIs across ${snap.protocols.length} upstream protocols with 0% token markup and publicly verifiable build hashes.`,
    },
    {
      q: 'How does Norm differ from OpenRouter or traditional AI API relays?',
      a: `Unlike closed-source custodial relays that mark up token prices or run opaque servers, Norm charges 0% token markup (100% of token fees go directly to the seller), bills dynamic Gas strictly at 1.0× Cloudflare execution cost (starting at ${snap.gas.schedule.worker_invocation} nUSD, ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD steady passthrough base), stores zero prompts or completions, lets buyers enforce per-model BUY LIMIT caps and host whitelists, and publishes reproducible SHA-256 build hashes at /api/v1/attestation.`,
    },
    {
      q: 'Can I host my own ChatGPT subscription or API keys privately on Norm?',
      a: 'Yes. Every upstream you add (ChatGPT OAuth PKCE, GitHub Copilot, OpenAI, Anthropic, Gemini, DeepSeek, Qwen, or custom endpoints) is private and unlisted by default. Your own upstreams always take top routing priority, and Gas for calling your own private upstreams is fronted by Norm with no cap.',
    },
    {
      q: 'Which AI models and SDKs does Norm support?',
      a: `Norm's supervised catalog tracks ${snap.catalogCount} model specifications (${snap.pricedCount} with verified official retail price anchors) across OpenAI GPT, Anthropic Claude, Google Gemini, DeepSeek, Qwen, GLM, xAI Grok, Kimi, Doubao, MiniMax, Mistral, and Meta Llama. One sk-norm-… API key drops directly into OpenAI, Anthropic, and Gemini SDKs, Claude Code, and Codex CLI with zero proprietary headers.`,
    },
    {
      q: 'How do accounts, privacy, and USDC payments work on Norm?',
      a: 'No signup, email, password, or cookies are required: your browser generates a local Ed25519 keypair (Solana id.json compatible) for management (/api/v1/*) while inference (/v1/*) accepts only standard sk-norm-… Bearer tokens. Deposits share one deterministic 0x address across Base, Arbitrum, Optimism, and Polygon via BaseVaultDepositRouter, settling into the immutable Base mainnet USDC BaseVault with public reserve audits at /api/v1/funds/reserve.',
    },
  ];

  return {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'Norm',
        alternateName: ['Norm AI Relay', 'Norm P2P AI Model Market', 'NormAI Next'],
        url: `${SITE_URL}/`,
        inLanguage: ['en', 'zh-CN'],
        publisher: { '@id': `${SITE_URL}/#organization` },
      },
      {
        '@type': 'SoftwareApplication',
        '@id': `${SITE_URL}/#app`,
        name: 'Norm',
        alternateName: ['Norm P2P AI Market', 'Norm BYOK Gateway', 'NormAI Next'],
        url: `${SITE_URL}/`,
        image: OG_IMAGE_URL,
        logo: LOGO_URL,
        applicationCategory: 'DeveloperApplication',
        applicationSubCategory: 'AI API Gateway & P2P Model Exchange',
        operatingSystem: 'Web, Cloudflare Workers',
        inLanguage: ['en', 'zh-CN'],
        isAccessibleForFree: true,
        description: ROOT_DESCRIPTION,
        codeRepository: REPO_URL,
        softwareHelp: `${SITE_URL}/docs/`,
        featureList: [
          '0% platform token markup P2P AI model order book with per-model BUY LIMIT caps',
          'Private unlisted BYOK gateway for ChatGPT OAuth, GitHub Copilot, OpenAI, Anthropic, Gemini, DeepSeek, and Qwen',
          '4 native API dialects (OpenAI Chat, OpenAI Responses, Anthropic Messages, Google Gemini) with canonical bridging',
          `${snap.catalogCount} supervised model specifications (${snap.pricedCount} official retail price anchors) verified by SHA-256`,
          'Zero data retention (ZDR) with AES-256-GCM key sealing and byte-for-byte reproducible builds (/api/v1/attestation)',
          'Dual-plane Ed25519 management vs sk-norm-… Bearer token isolation',
          'Immutable Base mainnet USDC BaseVault & 4-chain unified EVM deposits (Base, Arbitrum, OP, Polygon)',
        ],
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
          description: `0% token markup; 1.0× Cloudflare execution cost Gas (from ${snap.gas.schedule.worker_invocation} nUSD); self-hosted personal Gas fronted uncapped.`,
        },
        publisher: { '@id': `${SITE_URL}/#organization` },
      },
      {
        '@type': 'FAQPage',
        '@id': `${SITE_URL}/#faq`,
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a },
        })),
      },
    ],
  };
}

export function renderRootHeadTags(snap: SeoSnapshot): string {
  return [
    `<meta name="description" content="${esc(ROOT_DESCRIPTION)}" />`,
    `<meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />`,
    `<meta name="application-name" content="Norm" />`,
    `<link rel="canonical" href="${SITE_URL}/" />`,
    `<link rel="alternate" hreflang="en" href="${SITE_URL}/" />`,
    `<link rel="alternate" hreflang="zh-CN" href="${SITE_URL}/zh/" />`,
    `<link rel="alternate" hreflang="x-default" href="${SITE_URL}/" />`,
    `<link rel="alternate" type="text/markdown" title="Norm LLMs summary" href="${SITE_URL}/llms.txt" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Norm" />`,
    `<meta property="og:locale" content="en_US" />`,
    `<meta property="og:locale:alternate" content="zh_CN" />`,
    `<meta property="og:url" content="${SITE_URL}/" />`,
    `<meta property="og:title" content="${esc(ROOT_TITLE)}" />`,
    `<meta property="og:description" content="${esc(ROOT_DESCRIPTION)}" />`,
    `<meta property="og:image" content="${OG_IMAGE_URL}" />`,
    `<meta property="og:image:type" content="image/png" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta property="og:image:alt" content="Norm — Verifiable P2P AI Model Market &amp; Private BYOK Gateway" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${esc(ROOT_TITLE)}" />`,
    `<meta name="twitter:description" content="${esc(ROOT_DESCRIPTION)}" />`,
    `<meta name="twitter:image" content="${OG_IMAGE_URL}" />`,
    `<meta name="twitter:image:alt" content="Norm — Verifiable P2P AI Model Market &amp; Private BYOK Gateway" />`,
    jsonLdScript(buildRootJsonLd(snap)),
  ].join('\n    ');
}

/**
 * 放入 `<div id="root">` 的首屏静态语义骨架：
 * 无 JS 爬虫直接读到完整标题、双模式说明、核心数据、SDK 代码与全部专题页内链；
 * 浏览器加载 React 后由 `createRoot().render()` 完整接管。
 */
export function renderRootFallbackHtml(snap: SeoSnapshot): string {
  const vendorList = snap.vendors
    .filter((v) => v.slug !== 'unknown')
    .slice(0, 12)
    .map((v) => v.labelEn)
    .join(', ');

  return `<div style="max-width:1120px;margin:0 auto;padding:48px 24px;font-family:Inter,ui-sans-serif,system-ui,-apple-system,sans-serif;line-height:1.65;">
      <header style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:16px;padding-bottom:24px;border-bottom:1px solid #e5e5e5;">
        <a href="/" style="font-weight:600;font-size:18px;color:inherit;text-decoration:none;">Norm</a>
        <nav aria-label="Primary" style="display:flex;gap:16px;flex-wrap:wrap;font-size:14px;">
          <a href="/use-cases/">Use Cases</a>
          <a href="/compare/">Compare</a>
          <a href="/models/">Models (${snap.catalogCount})</a>
          <a href="/pricing/">Pricing &amp; Gas</a>
          <a href="/docs/">API Docs</a>
          <a href="/security/">Security &amp; Vault</a>
          <a href="/zh/">中文</a>
          <a href="${REPO_URL}">GitHub</a>
        </nav>
      </header>
      <main style="padding:40px 0;">
        <p style="font-family:ui-monospace,monospace;font-size:12px;letter-spacing:0.2em;text-transform:uppercase;opacity:0.65;">
          LLMS · WEB SEARCH · MULTIMODAL APIS · P2P EXCHANGE
        </p>
        <h1 style="font-size:44px;line-height:1.08;letter-spacing:-0.04em;margin:14px 0 18px;">
          The only AI gateway you need.
        </h1>
        <p style="font-size:18px;max-width:740px;opacity:0.8;">
          ${esc(ROOT_DESCRIPTION)}
        </p>
        <section style="margin-top:32px;display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;">
          <div><strong>0% Token Markup</strong><br/>100% of P2P token fees transfer directly to upstream sellers.</div>
          <div><strong>0 Bodies Retained (ZDR)</strong><br/>Prompts, responses, and plaintext keys stay in Worker memory only.</div>
          <div><strong>${snap.dialects.length} Dialects → ${snap.protocols.length} Protocols</strong><br/>OpenAI Chat, Responses, Anthropic Messages, and Google Gemini bridged cleanly.</div>
          <div><strong>1.0× Cost Gas</strong><br/>Starts at ${snap.gas.schedule.worker_invocation} nUSD (${formatInt(snap.gas.steadyPassthroughNanos)} nUSD steady passthrough base); personal BYOK Gas fronted uncapped.</div>
        </section>
        <section style="margin-top:36px;">
          <h2>Two Modes, One Open-Source Cloudflare Worker</h2>
          <ul>
            <li><strong>Mode A — Open P2P Model Exchange:</strong> Sellers list spare API capacity per model at discounts up to 100% of official retail prices in <code>catalog/models.json</code>. Buyers set per-model <code>BUY LIMIT</code> caps and trusted-host whitelists, settling in native USDC on Base / Arbitrum / Optimism / Polygon.</li>
            <li><strong>Mode B — Private Hosted BYOK Gateway:</strong> Host your own ChatGPT subscription (OAuth PKCE), GitHub Copilot, OpenAI, Anthropic, Gemini, DeepSeek, or Qwen keys. Strictly private and unlisted by default, with one <code>sk-norm-…</code> API key for OpenAI/Anthropic/Gemini SDKs, Claude Code, and Codex CLI.</li>
          </ul>
        </section>
        <section style="margin-top:32px;">
          <h2>Explore Full Specifications</h2>
          <ul>
            <li><a href="/use-cases/">60-Second Developer Use Cases (Claude Code + Copilot Bridge, Agent Spend Caps &amp; BUY LIMIT Routing)</a></li>
            <li><a href="/compare/">Norm vs OpenRouter, Gray Relays &amp; Self-Hosted Gateways (LiteLLM / One-API)</a></li>
            <li><a href="/models/">AI Model Catalog &amp; Official Pricing (${snap.catalogCount} specs across ${esc(vendorList)})</a></li>
            <li><a href="/pricing/">Dynamic Gas Schedule, DeepSeek Time Tiers &amp; Multimodal Rates</a></li>
            <li><a href="/docs/">API Reference, 4×4 Dialect Matrix &amp; SDK / Claude Code Quickstart</a></li>
            <li><a href="/security/">Zero Data Retention, Reproducible Build Attestation &amp; Base USDC BaseVault</a></li>
            <li><a href="/zh/">Norm 中文概览与常见问题</a></li>
            <li><a href="/llms.txt">llms.txt</a> · <a href="/llms-full.txt">llms-full.txt</a> · <a href="/api/v1/market">Live Order Book JSON</a> · <a href="/api/v1/attestation">Live Build Attestation</a></li>
          </ul>
        </section>
      </main>
      <footer style="padding-top:24px;border-top:1px solid #e5e5e5;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:16px;">
        <div>
          <p style="margin:0;font-family:ui-monospace,monospace;font-size:12px;letter-spacing:0.2em;text-transform:uppercase;opacity:0.65;">Directory Index</p>
          <p style="margin:4px 0 0;font-size:14px;opacity:0.75;">Listed in public product directories.</p>
        </div>
        <a href="https://newname.ai/badge?ref=norm" target="_blank" rel="noopener" data-newname-badge="norm"><img src="https://newname.ai/badge/listed.svg" alt="Listed on NewName.ai" width="200" height="54" /></a>
      </footer>
    </div>`;
}

/**
 * 替换 `web/index.html` 内的 SEO 占位标记，产出完整静态可抓取 HTML。
 */
export function transformRootIndexHtml(html: string, snap: SeoSnapshot): string {
  const headTags = renderRootHeadTags(snap);
  const fallbackBody = renderRootFallbackHtml(snap);

  let out = html
    .replace('<!-- NORM_SEO_HEAD -->', headTags)
    .replace('<!-- NORM_SEO_FALLBACK -->', fallbackBody);

  // 确保标题与规范一致
  out = out.replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(ROOT_TITLE)}</title>`);
  return out;
}
