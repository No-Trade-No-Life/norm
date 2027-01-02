/**
 * FCB 导向的静态获客与对比专题页生成器（构建期全量中英双语编译，边缘免费直出）：
 *   - `/use-cases/`                      Q3 零摩擦上手场景总览（订阅复用 / Agent 预算帽 / BUY LIMIT）
 *   - `/use-cases/claude-code-copilot/`  把 GitHub Copilot / ChatGPT 订阅接进 Claude Code 与 Codex CLI
 *   - `/use-cases/agent-spend-cap/`      给自主 AI Agent 钥匙加硬预算帽（Spend Cap）与型号白名单
 *   - `/compare/`                        Q1 相对锚点横向对比（Norm vs OpenRouter vs 灰色中转站 vs 自建网关）
 *
 * 全局 i18n 严格与 SPA 共用 `localStorage('norm.lang')` 与顶栏 IconButton 下拉切换，
 * 绝不使用 URL 参数（`?lang=`）控制语言；所有价格、Gas 与模型数量均派生自 `SeoSnapshot`。
 */
import {
  REPO_URL,
  SITE_URL,
  formatInt,
  formatNanosAsUsd,
  type SeoSnapshot,
} from './data';
import { bi, biRaw, breadcrumbSchema, orgSchemaNode, renderStaticPage } from './layout';

type BiFaq = { qZh: string; qEn: string; aZh: string; aEn: string };

function renderBilingualFaq(items: readonly BiFaq[]): string {
  return items
    .map(
      (item) =>
        `<details class="faq"><summary>${bi(item.qZh, item.qEn)}</summary><p>${bi(item.aZh, item.aEn)}</p></details>`,
    )
    .join('\n      ');
}

/** `/use-cases/` Q3 场景总览页 */
export function renderUseCasesPage(snap: SeoSnapshot): string {
  const faq: BiFaq[] = [
    {
      qZh: '体验 Norm 之前必须先注册账号或充值 USDC 吗？',
      qEn: 'Do I need to deposit USDC or sign up before trying Norm?',
      aZh: '不需要。打开 norm.ntnl.io 浏览器本地即生成 Ed25519 密钥对，无邮箱、无密码。接入自有 API Key 或个人订阅（Mode B）时，自有上游永远最高优先级且自转自 Gas 由站点垫付；只有需要去公开 P2P 市场（Mode A）买折扣算力时才需要充值 USDC。',
      aEn: 'No. Opening norm.ntnl.io generates an Ed25519 keypair locally in your browser with no email or password. When you connect your own API keys or subscriptions (Mode B), your own upstreams always route first and self-call Gas is fronted by Norm — you only deposit USDC if you want to buy discounted capacity on the public P2P market (Mode A).',
    },
    {
      qZh: '我接入的个人 ChatGPT 或 GitHub Copilot 订阅会被别人用到吗？',
      qEn: 'Will my personal ChatGPT or GitHub Copilot subscription be shared with other users?',
      aZh: '绝不会。添加的每一条上游默认完全私有、不上架（is_public = 0），只有你自己能调用，且备注名仅本人可见；除非你主动为某个型号开启公开挂牌。',
      aEn: 'Never by default. Every upstream you add starts completely private and unlisted (is_public = 0). Other users cannot see or route to your upstream unless you explicitly opt a specific model into public listing.',
    },
    {
      qZh: 'Norm 如何防止失控的编程 Agent 一夜烧穿余额？',
      qEn: 'How does Norm prevent runaway coding agents from burning through my balance?',
      aZh: '每把 sk-norm-… 消费密钥都支持独立的纯累计预算帽（budget_nanos）、过期时间、模型白名单、上游范围（仅自有 / 仅市场）与最高折扣倍率上限。触达预算帽前在入口直接返回 402 consumer_budget_exceeded 熔断，0 写库、0 上游调用。',
      aEn: 'Every sk-norm-… consumer key supports an independent cumulative spend cap (budget_nanos), expiration timestamp, model allowlist, upstream scope (own-only vs. market), and maximum price_rate_bps ceiling. When a key hits its cap, requests fail fast with HTTP 402 consumer_budget_exceeded before reaching any upstream.',
    },
  ];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      breadcrumbSchema([
        { name: 'Norm', url: `${SITE_URL}/` },
        { name: 'Use Cases', url: `${SITE_URL}/use-cases/` },
      ]),
      {
        '@type': 'CollectionPage',
        name: 'Norm Developer Use Cases — 60-Second Zero-Friction Guides',
        url: `${SITE_URL}/use-cases/`,
        inLanguage: ['en', 'zh-CN'],
        description:
          'Start using Norm in 60 seconds with zero signup and zero upfront deposit: bridge GitHub Copilot & ChatGPT subscriptions to Claude Code/Codex, enforce Agent hard spend caps, or route under BUY LIMIT caps.',
      },
      {
        '@type': 'FAQPage',
        inLanguage: 'en',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.qEn,
          acceptedAnswer: { '@type': 'Answer', text: item.aEn },
        })),
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / ${bi('上手场景', 'Use Cases')}</p>
    <p class="eyebrow mono">${bi('60 秒上手 · 免注册 · 免预存', 'START IN 60 SECONDS · ZERO SIGNUP · ZERO UPFRONT DEPOSIT')}</p>
    <h1>${bi('不用先读白皮书：挑一个痛点，60 秒直接跑通。', 'Pick one developer workflow and run it in 60 seconds.')}</h1>
    <p class="lead">
      ${biRaw(
        '不需要先读完密码学规格，也不用先充 USDC。打开控制台即可本地生成 Ed25519 身份，私密接入你手头已有的订阅或 API Key，并签发一把标准 <code>sk-norm-…</code> 钥匙。',
        'You do not need to read a cryptography spec or fund USDC to get immediate value from Norm. Open the console to generate a local Ed25519 keypair, connect your existing subscription or API key privately, and issue a standard <code>sk-norm-…</code> key.',
      )}
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/#/providers">${bi('接入个人上游 →', 'Connect Private Upstream →')}</a>
      <a class="btn btn-outline" href="/#/consumers">${bi('签发受控 Agent 钥匙', 'Issue Scoped Agent Key')}</a>
      <a class="btn btn-outline" href="/compare/">${bi('横向对比其他方案', 'Compare Alternatives')}</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('三个零摩擦上手入口', 'Three zero-friction entry points')}</h2>
    <div class="grid-3">
      <article class="card">
        <span class="pill pill-solid mono">USE CASE 01</span>
        <h3 style="margin-top:12px;">${bi('把 Copilot / ChatGPT 订阅接进 Claude Code 与 Codex', 'Copilot & ChatGPT → Claude Code & Codex')}</h3>
        <p>${bi('通过设备码或 OAuth PKCE 接入个人 GitHub Copilot / ChatGPT 订阅，统一成一个私有端点：自动续期、保留思考签名与前缀缓存亲和。', 'Bridge your personal GitHub Copilot (Device Flow) or ChatGPT subscription (OAuth PKCE) into a single private endpoint with auto token refresh, thinking signature preservation, and prompt-cache affinity.')}</p>
        <ul>
          <li>${bi('默认完全私有、不上架', 'Private & unlisted by default')}</li>
          <li>${bi('零改动接入 Claude Code、Codex CLI、OpenAI 与 Anthropic SDK', 'Drop-in for Claude Code, Codex CLI, OpenAI & Anthropic SDKs')}</li>
          <li>${bi('自有上游自转自 Gas 由站点垫付', 'Self-call Gas fronted by Norm')}</li>
        </ul>
        <div class="cta-row">
          <a class="btn btn-primary" href="/use-cases/claude-code-copilot/">${bi('查看 60 秒接入指南 →', 'Read 60s Guide →')}</a>
        </div>
      </article>

      <article class="card">
        <span class="pill pill-solid mono">USE CASE 02</span>
        <h3 style="margin-top:12px;">${bi('给自主 AI Agent 钥匙加上硬预算帽', 'Hard Spend Caps for Autonomous AI Agents')}</h3>
        <p>${biRaw('防止失控 Agent 死循环一夜烧穿 API 余额。按 Agent 单独签发带纯累计 <code>budget_nanos</code> 上限、过期时间与型号白名单的 <code>sk-norm-…</code> 钥匙。', 'Stop runaway agent loops from draining your API credits. Issue per-agent <code>sk-norm-…</code> keys with hard cumulative <code>budget_nanos</code> caps, expiry dates, and strict model allowlists.')}</p>
        <ul>
          <li>${biRaw('触顶直接 <code>402 consumer_budget_exceeded</code> 熔断', 'Fast <code>402 consumer_budget_exceeded</code> circuit breaker')}</li>
          <li>${bi('未设帽钥匙 0 额外 Gas；设帽钥匙才多记 1 行写（+1,000 nUSD）', '0 extra Gas on uncapped keys; +1,000 nUSD only when capped')}</li>
          <li>${biRaw('支持 <code>GET /v1/consumer</code> 零写库免费自查', 'Zero-write self-check via <code>GET /v1/consumer</code>')}</li>
        </ul>
        <div class="cta-row">
          <a class="btn btn-primary" href="/use-cases/agent-spend-cap/">${bi('查看预算帽指南 →', 'Read Spend Cap Guide →')}</a>
        </div>
      </article>

      <article class="card">
        <span class="pill pill-solid mono">USE CASE 03</span>
        <h3 style="margin-top:12px;">${bi('四方言统一网关 + BUY LIMIT 折扣路由', '4-Dialect Gateway + BUY LIMIT Discount Routing')}</h3>
        <p>${biRaw(`一把 <code>sk-norm-…</code> 原生通吃 OpenAI Chat、Responses、Anthropic Messages 与 Gemini 四大方言（覆盖 ${snap.protocols.length} 种上游协议）：自有上游永远最优先，溢出需求按限价自动撮合公开市场最低可信卖单。`, `One <code>sk-norm-…</code> key speaks OpenAI Chat, OpenAI Responses, Anthropic Messages, and Google Gemini across ${snap.protocols.length} upstream protocols — owned upstreams route first, public P2P market fills overflow under your price ceiling.`)}</p>
        <ul>
          <li>${bi('Token 0% 平台抽成，100% 直达卖方', '0% platform token markup; 100% paid to sellers')}</li>
          <li>${biRaw('精确主机白名单 + 逐型号 <code>BUY LIMIT</code>（超价 <code>409</code> 拒绝）', 'Exact host whitelist + per-model <code>BUY LIMIT</code> (<code>409</code> reject)')}</li>
          <li>${bi(`受监督规格库收录 ${snap.catalogCount} 条模型（${snap.pricedCount} 条锚定官价）`, `${snap.catalogCount} supervised model specs (${snap.pricedCount} anchored prices)`)}</li>
        </ul>
        <div class="cta-row">
          <a class="btn btn-outline" href="/#/market">${bi('打开实时盘口 →', 'Inspect Live Order Book →')}</a>
        </div>
      </article>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('从个人网关平滑过渡到 P2P 市场', 'How the transition from private gateway to P2P market works')}</h2>
    <div class="grid-2">
      <div class="card">
        <h3>${bi('第一步 — 先用 Mode B（个人私有 BYOK）', 'Step 1 — Start in Mode B (Private BYOK)')}</h3>
        <p>${bi('接入你手头的 GitHub Copilot、ChatGPT OAuth、OpenAI、Anthropic、Gemini、DeepSeek 或 Qwen 凭据。全部默认私有，落库仅存 AES-256-GCM 密文，转发时内存现解现用。', 'Plug in your existing GitHub Copilot, ChatGPT OAuth, OpenAI, Anthropic, Gemini, DeepSeek, or Qwen credentials. Everything stays private, AES-256-GCM sealed at rest, and unsealed only in Worker memory during forwarding.')}</p>
      </div>
      <div class="card card-muted">
        <h3>${bi('第二步 — 需要更便宜的弹性额度时再切 Mode A', 'Step 2 — Add Mode A only when you want cheaper overflow')}</h3>
        <p>${biRaw('想用低于官方价的折扣算力时，勾选你信任的上游主机白名单、为模型设好 <code>BUY LIMIT</code>，通过 Base / Arbitrum / OP / Polygon 四链同址 <code>0x</code> 地址充入原生 USDC 即可按需撮合。', 'If you want discounted capacity below official list prices, whitelist the upstream hosts you trust, set per-model <code>BUY LIMIT</code> caps, and fund native USDC via one shared <code>0x</code> address across Base, Arbitrum, Optimism, and Polygon.')}</p>
      </div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('常见问题', 'Frequently asked questions')}</h2>
    <div class="faq-list">
      ${renderBilingualFaq(faq)}
    </div>
  </div>
</section>
`;

  return renderStaticPage({
    lang: 'en',
    canonicalPath: '/use-cases/',
    title: 'Norm Use Cases · Claude Code Bridge, Agent Spend Caps & BUY LIMIT Routing',
    description:
      'Start using Norm in 60 seconds with zero signup: connect GitHub Copilot & ChatGPT subscriptions to Claude Code or Codex, add hard spend caps to AI Agents, and route across 4 API dialects with 0% markup.',
    activeNav: 'use-cases',
    jsonLd,
    bodyHtml,
  });
}

/** `/use-cases/claude-code-copilot/` Q3 订阅复用落地页 */
export function renderClaudeCodeCopilotPage(snap: SeoSnapshot): string {
  const faq: BiFaq[] = [
    {
      qZh: 'Norm 会留存我的代码片段、提示词或明文 OAuth 令牌吗？',
      qEn: 'Does Norm store my prompts, code diffs, or OAuth tokens in plaintext?',
      aZh: '不会。Norm 强制零留存（ZDR）：请求体与响应体绝不写入 D1 或日志；OAuth 刷新令牌与上游 Key 以 AES-256-GCM（AAD 绑定地址与 providerId）加密落库，仅在转发时内存现解现用。可随时对照 /api/v1/attestation 复算线上字节。',
      aEn: 'No. Norm enforces Zero Data Retention (ZDR): request bodies and responses are never written to D1 or logs. OAuth refresh tokens and API keys are encrypted at rest with AES-256-GCM (AAD bound to your address and provider ID) and decrypted only in Worker memory per request. Verify the exact live code via /api/v1/attestation.',
    },
    {
      qZh: '接编程 Agent 时，思考签名和前缀缓存亲和会丢失吗？',
      qEn: 'Does Norm preserve reasoning signatures and prompt cache locality for coding agents?',
      aZh: '不会丢失。Norm 将 Copilot Chat 内部适配为 OpenAI Responses 并保留思考签名，出站透传 X-Interaction-Id 与 prompt_cache_key 等缓存亲和键，同时通过 thread-id / session-id 将多轮会话钉在同一条后端上游上。',
      aEn: 'Yes. Norm adapts Copilot Chat into OpenAI Responses while preserving reasoning/thinking signatures, forwards cache affinity keys (including X-Interaction-Id and prompt_cache_key), and maintains session affinity via thread-id / session-id so multi-turn coding sessions stay pinned to the same upstream.',
    },
    {
      qZh: '用自己的订阅走 Norm 要花多少钱？',
      qEn: 'How much does it cost to run my own subscriptions through Norm?',
      aZh: `调用自有上游的 Token 费记为同账户自转自（净支出 $0），自转自 Gas（稳态直通基础 ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD = ${formatNanosAsUsd(snap.gas.steadyPassthroughNanos)}）在常规个人自用速率内由站点直接垫付，无需预先充值 USDC。`,
      aEn: `Calling your own private upstreams settles token value as a self-transfer (net $0), and self-call Gas (steady passthrough base ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD = ${formatNanosAsUsd(snap.gas.steadyPassthroughNanos)}) is fronted by Norm under normal personal usage rates without requiring an upfront USDC deposit.`,
    },
  ];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      breadcrumbSchema([
        { name: 'Norm', url: `${SITE_URL}/` },
        { name: 'Use Cases', url: `${SITE_URL}/use-cases/` },
        { name: 'Claude Code & Copilot Bridge', url: `${SITE_URL}/use-cases/claude-code-copilot/` },
      ]),
      {
        '@type': 'TechArticle',
        headline: 'Use GitHub Copilot & ChatGPT Subscriptions with Claude Code, Codex CLI & Any SDK',
        url: `${SITE_URL}/use-cases/claude-code-copilot/`,
        inLanguage: ['en', 'zh-CN'],
        author: { '@id': `${SITE_URL}/#organization` },
        publisher: { '@id': `${SITE_URL}/#organization` },
        description:
          'Step-by-step guide to hosting personal GitHub Copilot (Device Flow) and ChatGPT (OAuth PKCE) subscriptions privately on Norm for Claude Code, Codex CLI, and OpenAI/Anthropic SDKs.',
      },
      {
        '@type': 'FAQPage',
        inLanguage: 'en',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.qEn,
          acceptedAnswer: { '@type': 'Answer', text: item.aEn },
        })),
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / <a href="/use-cases/">${bi('上手场景', 'Use Cases')}</a> / ${bi('Claude Code 与订阅复用', 'Claude Code & Copilot Bridge')}</p>
    <p class="eyebrow mono">${bi('USE CASE 01 · 个人 BYOK 网关 · 60 秒接入', 'USE CASE 01 · PRIVATE BYOK GATEWAY · 60-SECOND SETUP')}</p>
    <h1>${bi('把 GitHub Copilot 与 ChatGPT 订阅接进 Claude Code 和 Codex。', 'Wire GitHub Copilot & ChatGPT subscriptions into Claude Code and Codex.')}</h1>
    <p class="lead">
      ${biRaw(
        '告别满地跑的本地代理脚本、过期的 OAuth 令牌和不兼容的 API 方言。Norm 运行在单个开源零留存 Cloudflare Worker 上：私密接入个人订阅（默认绝不上架），再把 Claude Code、Codex CLI 或任意 SDK 指向 <code>https://norm.ntnl.io</code>。',
        'Stop juggling local proxy scripts, expiring OAuth tokens, and mismatched API dialects. Norm runs on one open-source, zero-retention Cloudflare Worker: connect your personal subscriptions privately (unlisted by default) and point Claude Code, Codex CLI, or any SDK at <code>https://norm.ntnl.io</code>.',
      )}
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/#/providers">${bi('去控制台接入上游 →', 'Connect Upstream in Console →')}</a>
      <a class="btn btn-outline" href="/docs/">${bi('查看 4×4 方言互通矩阵', 'Full 4×4 Dialect Matrix')}</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('三步完成首次调用', 'Three steps from zero to first coding turn')}</h2>
    <div class="grid-3">
      <div class="card">
        <span class="pill mono">STEP 1 · 15s</span>
        <h3 style="margin-top:10px;">${bi('打开控制台（免注册）', 'Open Console (No Signup)')}</h3>
        <p>${biRaw('进入 <a href="/#/providers">上游提供者</a> 页面，浏览器本地自动生成 Ed25519 密钥身份——无邮箱、无密码、无 Cookie。', 'Visit <a href="/#/providers">Providers</a>. Your browser generates a local Ed25519 identity automatically — no email, no password, no cookies.')}</p>
      </div>
      <div class="card">
        <span class="pill mono">STEP 2 · 30s</span>
        <h3 style="margin-top:10px;">${bi('授权自有上游', 'Authorize Your Upstream')}</h3>
        <p>${biRaw('添加 <code>github-copilot</code>（GitHub 设备码）、<code>openai-oauth</code>（ChatGPT OAuth PKCE）或各家官方 API Key。所有型号默认<strong>完全私有不上架</strong>。', 'Add <code>github-copilot</code> (GitHub Device Flow), <code>openai-oauth</code> (ChatGPT OAuth PKCE), or any Anthropic / OpenAI / Gemini / DeepSeek API key. All models start <strong>strictly private</strong>.')}</p>
      </div>
      <div class="card">
        <span class="pill mono">STEP 3 · 15s</span>
        <h3 style="margin-top:10px;">${biRaw('签发 <code>sk-norm-…</code> 并配置环境变量', 'Create <code>sk-norm-…</code> &amp; Export')}</h3>
        <p>${biRaw('在 <a href="/#/consumers">下游消费者</a> 页生成一把消费钥匙，直接填进终端或 SDK，无需任何专有请求头或封装库。', 'Issue a consumer token on <a href="/#/consumers">Consumers</a> and drop it straight into your terminal or SDK — no custom headers or wrapper SDKs required.')}</p>
      </div>
    </div>

    <h3 style="margin-top:28px;">${bi('Claude Code（Anthropic Messages 方言）', 'Claude Code (Anthropic Messages dialect)')}</h3>
    <pre><code>export ANTHROPIC_BASE_URL=https://norm.ntnl.io
export ANTHROPIC_API_KEY=sk-norm-…
claude</code></pre>

    <h3>${bi('Codex CLI 与 OpenAI Responses / Chat SDK', 'Codex CLI & OpenAI Responses / Chat SDK')}</h3>
    <pre><code>export OPENAI_BASE_URL=https://norm.ntnl.io/v1
export OPENAI_API_KEY=sk-norm-…

curl https://norm.ntnl.io/v1/responses \\
  -H "Authorization: Bearer sk-norm-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-5.4","input":"Summarize this diff"}'</code></pre>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('为什么比自己维护本地 OAuth 代理脚本更省心', 'Why developers use Norm instead of ad-hoc local OAuth proxies')}</h2>
    <div class="grid-2">
      <div class="card">
        <h3>${bi('四大原生方言互通（4 + 4 规范中间层）', 'Native 4-dialect translation (4 + 4 Hub)')}</h3>
        <p>${biRaw('用 Anthropic <code>/v1/messages</code>、OpenAI <code>/v1/responses</code>、<code>/v1/chat/completions</code> 或 Gemini <code>:generateContent</code> 随意调用兼容上游，流式 SSE 与双向 Tool Calling 完整互译。', 'Call Anthropic <code>/v1/messages</code>, OpenAI <code>/v1/responses</code>, <code>/v1/chat/completions</code>, or Gemini <code>:generateContent</code> against any compatible upstream. Streaming SSE and bidirectional tool calling translate cleanly through one canonical layer.')}</p>
      </div>
      <div class="card">
        <h3>${bi('保留前缀缓存亲和与思考签名', 'Cache affinity & thinking signatures preserved')}</h3>
        <p>${biRaw('通过 <code>thread-id</code> / <code>session-id</code> 维持会话亲和，出站补全 <code>X-Interaction-Id</code> 与 <code>prompt_cache_key</code>，让长对话编程会话稳稳钉在同一后端引擎上吃满缓存。', 'Norm pins multi-turn conversations via <code>thread-id</code> / <code>session-id</code> and forwards upstream cache keys (<code>X-Interaction-Id</code>, <code>prompt_cache_key</code>) so prefix caching stays warm across long coding sessions.')}</p>
      </div>
      <div class="card">
        <h3>${bi('多设备安全复用，管理与消费物理隔离', 'Multi-device access with strict key isolation')}</h3>
        <p>${biRaw('笔记本、远程开发机和 CI Runner 只拿一把可随时撤销的 <code>sk-norm-…</code>（库内只存 SHA-256）。就算某台机器令牌泄露，也绝无法读出上游密钥或改动账户配置。', 'Your laptop, CI runner, and remote devbox only ever hold a revocable <code>sk-norm-…</code> consumer key (stored as SHA-256). Even if a devbox leaks its token, it cannot read your upstream keys or alter account settings.')}</p>
      </div>
      <div class="card">
        <h3>${bi('可复现零留存 + 支持随时自部署', 'Verifiable ZDR + optional self-hosting')}</h3>
        <p>${biRaw(`运行 <code>pnpm build &amp;&amp; pnpm attest</code> 即可与 <a href="/api/v1/attestation">/api/v1/attestation</a> 逐字节核对线上代码；也可以直接从 <a href="${REPO_URL}" target="_blank" rel="noreferrer">GitHub</a> 用 5 条命令部署一份属于自己的 Cloudflare Worker 实例。`, `Verify the exact Worker code running at <code>norm.ntnl.io</code> with <code>pnpm build &amp;&amp; pnpm attest</code> against <a href="/api/v1/attestation">/api/v1/attestation</a> — or deploy your own private instance to Cloudflare Workers in 5 commands from <a href="${REPO_URL}" target="_blank" rel="noreferrer">GitHub</a>.`)}</p>
      </div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('常见问题', 'FAQ')}</h2>
    <div class="faq-list">
      ${renderBilingualFaq(faq)}
    </div>
  </div>
</section>
`;

  return renderStaticPage({
    lang: 'en',
    canonicalPath: '/use-cases/claude-code-copilot/',
    title: 'Use GitHub Copilot & ChatGPT with Claude Code & Codex · Norm',
    description:
      'Connect your personal GitHub Copilot or ChatGPT subscription privately to Claude Code, Codex CLI, and any OpenAI/Anthropic/Gemini SDK in 60 seconds with zero data retention.',
    ogType: 'article',
    activeNav: 'use-cases',
    jsonLd,
    bodyHtml,
  });
}

/** `/use-cases/agent-spend-cap/` Q3 Agent 预算帽落地页 */
export function renderAgentSpendCapPage(snap: SeoSnapshot): string {
  const cappedSteady = snap.gas.steadyPassthroughNanos + snap.gas.schedule.d1_row_write;
  const faq: BiFaq[] = [
    {
      qZh: '消费者钥匙的硬预算帽是怎么拦截超支的？',
      qEn: 'How is a consumer key spend cap enforced?',
      aZh: '每把钥匙可设置纯累计预算帽 budget_nanos。转发前入口会先检查剩余额度是否不低于安全阈值（10,000 nUSD），超额直接返回 HTTP 402 consumer_budget_exceeded，产生 0 次 D1 写和 0 次上游请求。',
      aEn: 'Each consumer key can set a cumulative budget_nanos ceiling. Before forwarding to any upstream, Norm checks remaining budget against the safety floor (10,000 nUSD). If exceeded, the request is rejected immediately with HTTP 402 consumer_budget_exceeded, producing 0 D1 writes and 0 upstream calls.',
    },
    {
      qZh: '调我自己的 BYOK 上游也会计入预算帽吗？',
      qEn: 'Does the spend cap count calls to my own BYOK upstreams?',
      aZh: '会计入。spent_nanos 累计实收的 Gas 加上真实 Token 价值（含自有上游的自转自 Token 价值）——否则一把指向自有 OpenAI / Anthropic Key 的失控 Agent 就能绕过预算帽无限烧钱。',
      aEn: 'Yes. Both Gas and real token value (including self-transferred token value on owned upstreams) accumulate into spent_nanos. Otherwise an agent looping against your own OpenAI or Anthropic key could silently bypass the budget cap.',
    },
    {
      qZh: 'Agent 能自己查剩余预算而不烧 Gas、也不暴露我的主账户余额吗？',
      qEn: 'Can an agent inspect its own remaining budget without burning Gas or seeing my account balance?',
      aZh: '可以。拿着 sk-norm-… 调用 GET /v1/consumer 会返回停用状态、过期时间、预算帽、已用额、上游范围和允许型号清单——纯读接口，0 次 D1 写、0 Gas、不刷新活跃日，且绝不泄露主账户余额；即使钥匙已停用/超预算也照常返回 200。',
      aEn: 'Yes. Calling GET /v1/consumer with the sk-norm-… Bearer token returns enabled status, expires_at, budget_nanos, spent_nanos, allowed upstream scopes, and model allowlist — strictly read-only, 0 D1 writes, 0 Gas, and never exposes your main account balance.',
    },
  ];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      breadcrumbSchema([
        { name: 'Norm', url: `${SITE_URL}/` },
        { name: 'Use Cases', url: `${SITE_URL}/use-cases/` },
        { name: 'Agent Spend Caps', url: `${SITE_URL}/use-cases/agent-spend-cap/` },
      ]),
      {
        '@type': 'TechArticle',
        headline: 'Hard Spend Caps, Model Allowlists & Self-Inspection for Autonomous AI Agents',
        url: `${SITE_URL}/use-cases/agent-spend-cap/`,
        inLanguage: ['en', 'zh-CN'],
        author: { '@id': `${SITE_URL}/#organization` },
        publisher: { '@id': `${SITE_URL}/#organization` },
        description:
          'Prevent runaway AI agent loops from draining API balances. Configure per-key cumulative spend caps, expiry timestamps, model allowlists, and zero-Gas GET /v1/consumer self-checks on Norm.',
      },
      {
        '@type': 'FAQPage',
        inLanguage: 'en',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.qEn,
          acceptedAnswer: { '@type': 'Answer', text: item.aEn },
        })),
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / <a href="/use-cases/">${bi('上手场景', 'Use Cases')}</a> / ${bi('Agent 硬预算帽', 'Agent Spend Caps')}</p>
    <p class="eyebrow mono">${bi('USE CASE 02 · 下游消费者策略 · 失控熔断保险丝', 'USE CASE 02 · CONSUMER KEY POLICIES · FAIL-FAST CIRCUIT BREAKER')}</p>
    <h1>${bi('给每一把 AI Agent 钥匙装上硬预算保险丝。', 'Put a hard spend cap on every AI Agent key.')}</h1>
    <p class="lead">
      ${biRaw(
        '把主 OpenAI / Anthropic Key 直接交给自主运行的编程 Agent 或定时任务，离一夜烧掉 500 美元只差一个死循环。在 Norm 上，随时签发带硬预算帽、过期时间、型号白名单与上游隔离的 <code>sk-norm-…</code> 受控钥匙，无需自己搭代理后台。',
        'Handing an autonomous coding agent or cron worker your root OpenAI / Anthropic key is one infinite retry loop away from a $500 bill. On Norm, issue scoped <code>sk-norm-…</code> keys with hard cumulative budgets, expiry timestamps, model allowlists, and upstream isolation — with zero server ops.',
      )}
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/#/consumers">${bi('去签发受控钥匙 →', 'Create Scoped Key →')}</a>
      <a class="btn btn-outline" href="/pricing/">${bi('查看动态 Gas 计费规则', 'Inspect Dynamic Gas Rules')}</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${biRaw('每把 <code>sk-norm-…</code> 钥匙自带六道守卫', 'Six guardrails per <code>sk-norm-…</code> key')}</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>${bi('策略字段', 'Policy Field')}</th>
            <th>${bi('守卫能力', 'What It Enforces')}</th>
            <th>${bi('触发响应', 'When Triggered')}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td class="mono">budget_nanos</td>
            <td>${bi('纯累计硬预算帽（同时累计自有与市场调用的 Gas + 真实 Token 价值）', 'Hard cumulative spend ceiling (tracks Gas + real token value across own & market calls)')}</td>
            <td class="mono">402 consumer_budget_exceeded (0 writes)</td>
          </tr>
          <tr>
            <td class="mono">enabled</td>
            <td>${bi('一键暂停开关：异常时立即止血，无需吊销或重发环境变量', 'Instant kill switch to pause a misbehaving agent without revoking or redeploying secrets')}</td>
            <td class="mono">403 consumer_disabled</td>
          </tr>
          <tr>
            <td class="mono">expires_at</td>
            <td>${bi('Unix 时间戳自动过期，适合临时 CI 任务、演示环境或外包协作', 'Automatic Unix timestamp expiry for temporary CI jobs, demos, or contractor runs')}</td>
            <td class="mono">403 consumer_expired</td>
          </tr>
          <tr>
            <td class="mono">models_mode / models</td>
            <td>${biRaw('显式型号白名单（例如仅允许 <code>gpt-4o-mini</code> 或 <code>deepseek-chat</code>）', 'Restrict a key to an explicit allowlist (e.g. only <code>gpt-4o-mini</code> or <code>deepseek-chat</code>)')}</td>
            <td class="mono">403 model_not_allowed</td>
          </tr>
          <tr>
            <td class="mono">allow_own_providers / allow_market</td>
            <td>${bi('严格钉死上游范围：仅走自有 BYOK、仅走公开市场，或两者皆可', 'Pin an agent strictly to your own BYOK upstreams, strictly to the public market, or both')}</td>
            <td class="mono">404 / 403 upstream scope</td>
          </tr>
          <tr>
            <td class="mono">max_rate_bps</td>
            <td>${biRaw('单把钥匙级的公开市场成交倍率上限（<code>10000 = 100%</code> 官价）', 'Per-key ceiling on market price ratio (<code>10000 = 100%</code> official list price)')}</td>
            <td class="mono">409 buy_limit_exceeded</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${biRaw('零 Gas 钥匙自查接口（<code>GET /v1/consumer</code>）', 'Zero-Gas agent self-inspection (<code>GET /v1/consumer</code>)')}</h2>
    <p class="lead">
      ${bi('Agent 或调度器可以随时自查「我还剩多少预算、为什么调不动」，严格 0 次 D1 写、0 Gas、不泄露主账户余额；即使钥匙已经停用、过期或超预算也照常返回 HTTP 200。', 'Agents and harnesses can check why a key is blocked or how much budget remains without writing to D1, paying Gas, or ever seeing your main account balance. Even paused, expired, or over-budget keys receive HTTP 200 on this endpoint.')}
    </p>
    <pre><code>curl https://norm.ntnl.io/v1/consumer \\
  -H "Authorization: Bearer sk-norm-…"</code></pre>
    <div class="metrics">
      <div class="metric">
        <div class="metric-val mono">0 nUSD</div>
        <div class="metric-lbl">${biRaw('<code>GET /v1/consumer</code> 自查的费用与写库行数', 'Cost &amp; D1 writes for <code>GET /v1/consumer</code> self-check')}</div>
      </div>
      <div class="metric">
        <div class="metric-val mono">+0 nUSD</div>
        <div class="metric-lbl">${bi('未设预算帽的钥匙完全跳过预算 UPDATE，零额外 Gas', 'Extra Gas on uncapped keys (budget UPDATE skipped completely)')}</div>
      </div>
      <div class="metric">
        <div class="metric-val mono">${formatInt(cappedSteady)} nUSD</div>
        <div class="metric-lbl">${bi('设了预算帽的钥匙稳态直通总 Gas（仅多 1 行实测写 +1,000 nUSD）', 'Steady passthrough Gas on capped keys (+1,000 nUSD measured D1 row write)')}</div>
      </div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('常见问题', 'FAQ')}</h2>
    <div class="faq-list">
      ${renderBilingualFaq(faq)}
    </div>
  </div>
</section>
`;

  return renderStaticPage({
    lang: 'en',
    canonicalPath: '/use-cases/agent-spend-cap/',
    title: 'Hard Spend Caps & Model Allowlists for AI Agents · Norm',
    description:
      'Protect your AI API balances from runaway agents: issue sk-norm-… keys with hard cumulative spend caps, expiry timestamps, model allowlists, and 0-Gas GET /v1/consumer self-inspection.',
    ogType: 'article',
    activeNav: 'use-cases',
    jsonLd,
    bodyHtml,
  });
}

/** `/compare/` Q1 相对锚点横向对比页 */
export function renderComparePage(snap: SeoSnapshot): string {
  const faq: BiFaq[] = [
    {
      qZh: '为什么别家网关要收 5% 甚至更高的抽成，Norm 敢做到 Token 0% 抽成？',
      qEn: 'Why does Norm charge 0% token markup when other gateways charge 5% or more?',
      aZh: `传统中转平台必须靠 Token 差价或充值手续费来覆盖常驻服务器集群与运营成本。Norm 运行在单个 Serverless Cloudflare Worker + D1 上，闲置零机器费，并将执行成本（1.0× Cloudflare 列表价 Gas，${snap.gas.schedule.worker_invocation} nUSD 起步，稳态基础 ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD）与 P2P Token 价值（100% 直达卖方）彻底拆分。`,
      aEn: `Traditional relays fund standing server fleets and company overhead through token markups or top-up fees. Norm runs on one serverless Cloudflare Worker + D1 with zero idle compute bill and separates execution cost (1.0× Cloudflare cost Gas starting at ${snap.gas.schedule.worker_invocation} nUSD, ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD steady base) from P2P token value (100% direct to sellers).`,
    },
    {
      qZh: '什么时候我不应该选择 Norm？',
      qEn: 'When should I NOT use Norm?',
      aZh: '如果你需要法币对公发票（信用卡 / 银行转账 / 增值税专票）、带人工客户经理的企业 SLA，或者拒绝在任何环节存在热签名密钥（Norm 在文档中明确将 WITHDRAW_SIGNER_KEY 记为链下微计费不可能三角下的显式信任例外），那就不适合直接使用公共实例。若有企业内网合规需求，可以把 Norm 源码直接自部署到你自己的 Cloudflare 账号。',
      aEn: 'Do not pick Norm if you require fiat invoicing (credit cards / wire transfers / VAT receipts), contractual enterprise SLAs with human account managers, or strict self-custody without any hot signing key (Norm honestly documents WITHDRAW_SIGNER_KEY as an explicit trust exception due to the off-chain micro-billing trilemma). For enterprise VPC compliance, you can self-host Norm on your own Cloudflare account.',
    },
    {
      qZh: '我怎么验证 Norm 没有暗中记录提示词或虚报价格？',
      qEn: 'How can I verify that Norm is not secretly logging prompts or inflating prices?',
      aZh: '克隆 https://github.com/No-Trade-No-Life/norm，本地运行 pnpm install && pnpm build && pnpm attest，把输出的 source_sha256 与 assets_sha256 和 https://norm.ntnl.io/api/v1/attestation 逐字对照即可。Gas 单价写在 src/gas.ts，官方锚价写在 catalog/models.json，全站链上储备实时公开在 /api/v1/funds/reserve。',
      aEn: 'Clone https://github.com/No-Trade-No-Life/norm, run pnpm install && pnpm build && pnpm attest, and compare source_sha256 and assets_sha256 byte-for-byte with https://norm.ntnl.io/api/v1/attestation. Gas unit prices live in src/gas.ts, official model anchors live in catalog/models.json, and live USDC reserves are auditable at /api/v1/funds/reserve.',
    },
  ];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      breadcrumbSchema([
        { name: 'Norm', url: `${SITE_URL}/` },
        { name: 'Compare', url: `${SITE_URL}/compare/` },
      ]),
      {
        '@type': 'WebPage',
        name: 'Norm vs OpenRouter, Opaque AI Resellers & Self-Hosted Gateways (LiteLLM / One-API)',
        url: `${SITE_URL}/compare/`,
        inLanguage: ['en', 'zh-CN'],
        description:
          'Structural comparison of Norm against centralized AI aggregators (OpenRouter), opaque API resellers, and self-hosted proxies (LiteLLM, One-API) across markup, infra cost, fund auditability, ZDR, and Agent spend caps.',
      },
      {
        '@type': 'FAQPage',
        inLanguage: 'en',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.qEn,
          acceptedAnswer: { '@type': 'Answer', text: item.aEn },
        })),
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / ${bi('横向对比', 'Compare')}</p>
    <p class="eyebrow mono">${bi('相对锚点 · 硬结构取舍 · 不吹嘘', 'RELATIVE BENCHMARK · STRUCTURAL TRADE-OFFS · ZERO HYPE')}</p>
    <h1>${bi('Norm vs 聚合平台、灰色中转站与自建网关。', 'Norm vs. Aggregators, Resellers, and Self-Hosted Gateways.')}</h1>
    <p class="lead">
      ${biRaw(
        '每一种 AI API 网关都在费率透明、运维负担、资金托管与隐私边界上做了结构性取舍。下面把 Norm 和开发者最常遇到的三种方案放在同一张表里比——同时也坦诚列出<strong>什么时候你不该选 Norm</strong>。',
        'Every AI API gateway makes a structural trade-off across fee transparency, operational overhead, fund custody, and privacy. Here is how Norm compares against the three alternatives developers reach for — including when you should <em>not</em> pick Norm.',
      )}
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/#/compare">${bi('打开实时账本与成本计算器 →', 'Open Live Benchmark & TCO Calculator →')}</a>
      <a class="btn btn-outline" href="/#/providers">${bi('先试用私有网关（Gas 垫付）', 'Try Private Gateway (Free Gas)')}</a>
      <a class="btn btn-outline" href="/security/">${bi('阅读坦诚安全边界', 'Read Honest Threat Model')}</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('为什么连自建服务器都很难打赢 Norm：四笔结构硬账', 'Why even self-hosting struggles to beat Norm: four structural bills')}</h2>
    <div class="grid-2" style="grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));">
      <div class="card">
        <h3>${bi('01 · 公网出站流量费（Egress）：仅这一项就贵 34×–45×', '01 · Cloud egress tax: 34×–45× higher on bandwidth alone')}</h3>
        <p>${biRaw(
          'Agent 长上下文让 AI 网关成为高带宽、低 CPU 负载（实测单笔等效出站约 <code>2.2 MB</code>）。Cloudflare Workers 零出站费，而 AWS 美东收 <code>$0.09/GB</code>、亚太与 GCP 收 <code>$0.12/GB</code>。跑满 1 TB 出站，AWS 光流量费就要 <code>$90–$120</code>，而 Norm 全部 Gas 仅约 <code>$2.65</code>。',
          'Long Agent contexts make AI gateways bandwidth-heavy and CPU-light (~<code>2.2 MB</code> egress/call in production). Cloudflare Workers charges <code>$0</code> egress while AWS charges <code>$0.09–$0.12/GB</code>. Moving 1 TB costs <code>$90–$120</code> in AWS bandwidth alone vs. ~<code>$2.65</code> all-in on Norm.',
        )}</p>
      </div>
      <div class="card">
        <h3>${bi('02 · 常驻保底门槛：没发第 1 条请求月租就已超标', '02 · Standing compute floor: over budget before request #1')}</h3>
        <p>${biRaw(
          'AWS 最小非高可用单机（<code>t4g.small</code> + EBS + EIP）起步 <code>$17.4/月</code>，生产高可用（双机 + 托管 PG + Redis + LB）起步 <code>$80+/月</code>；即便是 <code>$4.8/月</code> 的单点廉价 VPS，光保底费也相当于在 Norm 上跑 <strong>80 万次以上</strong>推理的全部 Gas。',
          'A minimal non-HA AWS node (<code>t4g.small</code> + EBS + EIP) starts at <code>$17.4/mo</code>, and production HA starts at <code>$80+/mo</code>. Even a <code>$4.8/mo</code> single-PoP VPS equals over <strong>800,000</strong> Norm inferences in fixed rent before your first call.',
        )}</p>
      </div>
      <div class="card">
        <h3>${bi('03 · CPU-ms vs 墙上时间：等待上游吐字的几十秒免费', '03 · CPU-ms vs. wall-clock: streaming I/O wait is free')}</h3>
        <p>${biRaw(
          'AI 网关 99% 的时间都在 <code>await</code> 上游 SSE 吐字（5–60 秒）。传统 VM/容器按常驻内存与峰值并发计费；Cloudflare Workers 等待上游 I/O 零计费，只按单笔平均约 <code>~79 ms</code> 真实 CPU 收费（<code>$0.02 / 1M CPU-ms</code>）。',
          'AI gateways spend 99% of wall-clock time (5–60s) awaiting upstream SSE tokens. VMs and containers bill for standing memory; Cloudflare Workers bills <code>$0</code> during I/O waits and charges only for ~<code>79 ms</code> of actual CPU work (<code>$0.02 / 1M CPU-ms</code>).',
        )}</p>
      </div>
      <div class="card">
        <h3>${bi('04 · 隐性维护税：每月 1 小时人力 = 数百万次 Norm 请求', '04 · Hidden ops tax: 1 hr/mo = millions of Norm calls')}</h3>
        <p>${biRaw(
          'Norm 已封装 4 种原生方言 ↔ 34 种上游协议（含 ChatGPT OAuth、GitHub Copilot、xAI OAuth 自动续期与 7 类熔断）。按 <code>$50/h</code> 计，每月花 1 小时修自建网关的鉴权/OOM/锁库问题，够在 Norm 上跑 <strong>800 万次以上</strong>推理。',
          'Norm maintains 4 native dialects across 34 upstream protocols (incl. ChatGPT OAuth, Copilot, xAI OAuth refresh &amp; 7-class circuit breaking). At <code>$50/hr</code>, one hour of monthly self-host debugging pays for over <strong>8 million</strong> Norm calls.',
        )}</p>
      </div>
    </div>
    <p class="muted" style="margin-top:16px;">${biRaw(
      '上述数字均可在 <a href="/#/compare">交互式 TCO 计算器</a> 与 <a href="/api/v1/gas/epochs">/api/v1/gas/epochs</a> 实时核对。',
      'Verify live production numbers anytime in the <a href="/#/compare">interactive TCO calculator</a> or at <a href="/api/v1/gas/epochs">/api/v1/gas/epochs</a>.',
    )}</p>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('核心结构逐项对比', 'Side-by-side structural comparison')}</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>${bi('对比维度', 'Dimension')}</th>
            <th>Norm (norm.ntnl.io)</th>
            <th>${biRaw('中心化聚合平台<br/>（如 OpenRouter）', 'Centralized Aggregators<br/>(e.g. OpenRouter)')}</th>
            <th>${biRaw('灰色中转站<br/>（不透明渠道）', 'Opaque AI Resellers<br/>(Gray Relays)')}</th>
            <th>${biRaw('自建代理网关<br/>（LiteLLM / One-API）', 'Self-Hosted Proxies<br/>(LiteLLM / One-API)')}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>${bi('Token 抽成', 'Token markup')}</strong></td>
            <td>${biRaw('<strong>0%</strong> — P2P 成交 Token 费 100% 直达卖方；公开挂牌价永不高于官价。', '<strong>0%</strong> — 100% of P2P token fees go directly to sellers; public asks capped at ≤100% official list price.')}</td>
            <td>${bi('充值手续费 + 隐性渠道差价。', 'Top-up fees + hidden provider spread.')}</td>
            <td>${bi('黑盒倍率，往往靠暗中换弱模型或降智赚取利润。', 'Opaque rate multipliers; margin often relies on silent model downgrades.')}</td>
            <td>${bi('0%（直接按各家官方价付给模型厂商）。', '0% (pay official vendor invoices directly).')}</td>
          </tr>
          <tr>
            <td><strong>${bi('执行成本与运维', 'Infra & ops overhead')}</strong></td>
            <td>${biRaw(`单个 Cloudflare Worker + D1；<strong>1.0× 公开云成本 Gas</strong>（稳态基础 ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD；自有 BYOK 站点垫付）。`, `Single Cloudflare Worker + D1; <strong>1.0× open cost Gas</strong> (${formatInt(snap.gas.steadyPassthroughNanos)} nUSD steady base; fronted for own BYOK).`)}</td>
            <td>${bi('免运维，成本由平台抽成覆盖。', 'Managed, paid for by platform cut.')}</td>
            <td>${bi('免运维，但可用性与限流高度不可预测。', 'Managed, inconsistent uptime & rate limits.')}</td>
            <td>${bi('常驻 VPS / 云主机账单 + 峰值扩容、打补丁与数据库备份时间。', 'Standing VPS/cloud bills + patching, scaling, and DB backups.')}</td>
          </tr>
          <tr>
            <td><strong>${bi('资金托管与提现', 'Funds & withdrawal')}</strong></td>
            <td>${biRaw('不可升级 Base USDC <code>BaseVault</code> + <a href="/api/v1/funds/reserve">实时公开验资</a> + 永久 EIP-712 自领支票。', 'Immutable Base USDC <code>BaseVault</code> + <a href="/api/v1/funds/reserve">live reserve audit</a> + perpetual EIP-712 withdrawal vouchers.')}</td>
            <td>${bi('平台托管预付余额，通常不可原路退回。', 'Custodial prepaid credits; typically non-refundable.')}</td>
            <td>${bi('随时跑路归零，无任何可核验储备。', 'High rug-pull risk; zero verifiable reserve.')}</td>
            <td>${bi('预付余额分散沉淀在各家厂商账户里。', 'Prepaid balances fragmented across vendor accounts.')}</td>
          </tr>
          <tr>
            <td><strong>${bi('防掺假与控价', 'Model integrity & price cap')}</strong></td>
            <td>${biRaw('精确主机白名单 + 逐型号 <code>BUY LIMIT</code>（超价 <code>409</code> 拒单）+ <code>base_url</code> 钉死入库。', 'Exact hostname whitelist + per-model <code>BUY LIMIT</code> (<code>409</code> fast reject) + pinned <code>base_url</code>.')}</td>
            <td>${bi('依赖平台人工筛选与品牌信誉。', 'Relies on platform curation & reputation.')}</td>
            <td>${bi('极高风险遭遇提示词篡改或偷换廉价模型。', 'High risk of silent prompt/model substitution.')}</td>
            <td>${bi('完全自控（但只能调度你自己的 Key）。', 'Full control over your own endpoints only.')}</td>
          </tr>
          <tr>
            <td><strong>${bi('隐私与代码自证', 'Privacy & code proof')}</strong></td>
            <td>${biRaw('零留存（ZDR）+ 开源 + <a href="/api/v1/attestation">/api/v1/attestation</a> 逐字节复算。', 'Zero data retention (ZDR) + open source + byte-for-byte <a href="/api/v1/attestation">/api/v1/attestation</a>.')}</td>
            <td>${bi('闭源服务端，依靠隐私政策文本承诺。', 'Closed-source servers; trust privacy policy text.')}</td>
            <td>${bi('明文经手，存在日志收集与倒卖风险。', 'Plaintext relay; risk of log harvesting or resale.')}</td>
            <td>${bi('完全留在你自己的基础设施内部。', 'Fully inside your own infrastructure.')}</td>
          </tr>
          <tr>
            <td><strong>${bi('个人订阅与 Agent 控费', 'Personal subscriptions & Agent caps')}</strong></td>
            <td>${biRaw('原生支持 GitHub Copilot / ChatGPT OAuth 托管 + 钥匙级 <code>budget_nanos</code> 硬预算帽与白名单。', 'Native GitHub Copilot / ChatGPT OAuth hosting + per-key <code>budget_nanos</code> hard spend caps &amp; allowlists.')}</td>
            <td>${bi('支持基础 Key 限额，不支持托管个人订阅。', 'Basic key limits; cannot host personal subscriptions.')}</td>
            <td>${bi('通常是共享中转 Key 加粗粒度配额。', 'Shared relay keys with coarse quotas.')}</td>
            <td>${bi('需自行拼装 OAuth 续期与配额插件。', 'Requires custom OAuth plumbing & quota plugins.')}</td>
          </tr>
          <tr>
            <td><strong>${bi('特权与管理员', 'Admin privileges')}</strong></td>
            <td>${biRaw('<strong>无管理员、无运营后台、无抵扣券</strong> — 全站账号遵守同一套账本守恒。', '<strong>No admins, no ops panel, no vouchers</strong> — all accounts obey the same ledger rules.')}</td>
            <td>${bi('平台全权托管并拥有裁量封号权。', 'Full operator custody & discretionary account bans.')}</td>
            <td>${bi('站长拥有任意控制权。', 'Arbitrary operator control.')}</td>
            <td>${bi('你自己就是管理员。', 'You are the admin.')}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('坦诚边界：什么时候你不该选 Norm', 'Honest boundaries: when you should NOT pick Norm')}</h2>
    <div class="grid-3">
      <div class="card card-muted">
        <h3>${bi('需要法币对公发票与账期结算', 'You need fiat invoices & net-30 billing')}</h3>
        <p>${bi('Norm 的公开市场只通过 Base / Arbitrum / OP / Polygon 原生 USDC 结算，没有法币收单或开票部门。若公司采购流程必须走信用卡发票，请直接对接官方厂商或企业级聚合商。', 'Norm settles P2P market calls in native USDC on Base / Arbitrum / OP / Polygon and has no billing department or VAT invoice desk. If corporate procurement requires credit card invoices, use a vendor directly or an enterprise aggregator.')}</p>
      </div>
      <div class="card card-muted">
        <h3>${bi('需要企业 SLA 与 SOC-2 / BAA 协议', 'You need an enterprise SLA & SOC-2 BAA')}</h3>
        <p>${bi('Norm 是极简的单 Worker 开源协议，不设人工客服团队。如果你需要专有 VPC 或法律合规 BAA，请将 Norm 源码自部署到你自己的 Cloudflare 账号，而不是使用公共共享实例。', 'Norm is a lean, single-Worker open protocol with no human support desk. If you require private VPC peering or legal BAAs, self-host the Norm codebase on your own Cloudflare account instead of using the shared instance.')}</p>
      </div>
      <div class="card card-muted">
        <h3>${bi('拒绝任何热签名密钥的大额资金托管', 'You refuse any hot signing key for large treasuries')}</h3>
        <p>${biRaw('正如 <a href="/security/">安全与金库规格</a> 坦诚说明的，链下微计费 + 无感 Bearer + 纯去托管构成不可能三角，<code>WITHDRAW_SIGNER_KEY</code> 是显式信任例外；请只在金库中保留按需使用的 API 周转余额。', 'As documented in <a href="/security/">Security &amp; Vault</a>, off-chain micro-billing + Bearer UX + pure self-custody form an impossible triangle. <code>WITHDRAW_SIGNER_KEY</code> is an explicit trust exception; keep only working API balances in the vault.')}</p>
      </div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>${bi('常见问题', 'FAQ')}</h2>
    <div class="faq-list">
      ${renderBilingualFaq(faq)}
    </div>
  </div>
</section>
`;

  return renderStaticPage({
    lang: 'en',
    canonicalPath: '/compare/',
    title: 'Norm vs OpenRouter, Gray Relays & LiteLLM · Honest AI Gateway Comparison',
    description:
      'Compare Norm against centralized AI aggregators (OpenRouter), opaque API resellers, and self-hosted proxies (LiteLLM / One-API) across 0% token markup, dynamic Gas, ZDR proofs, USDC vault reserves, and honest trade-offs.',
    activeNav: 'compare',
    jsonLd,
    bodyHtml,
  });
}
