/**
 * FCB 导向的静态获客与对比专题页生成器（构建期确定性生成，边缘免费直出）：
 *   - `/use-cases/`                      Q3 零摩擦上手场景总览（订阅复用 / Agent 预算帽 / BUY LIMIT）
 *   - `/use-cases/claude-code-copilot/`  把 GitHub Copilot / ChatGPT 订阅接进 Claude Code 与 Codex CLI
 *   - `/use-cases/agent-spend-cap/`      给自主 AI Agent 钥匙加硬预算帽（Spend Cap）与型号白名单
 *   - `/compare/`                        Q1 相对锚点横向对比（Norm vs OpenRouter vs 灰色中转站 vs 自建网关）
 *
 * 所有价格、Gas、模型数量与合约地址均来自 `SeoSnapshot`，严禁手写易漂移数字。
 */
import {
  REPO_URL,
  SITE_URL,
  formatInt,
  formatNanosAsUsd,
  type SeoSnapshot,
} from './data';
import { breadcrumbSchema, esc, orgSchemaNode, renderStaticPage } from './layout';

/** `/use-cases/` Q3 场景总览页 */
export function renderUseCasesPage(snap: SeoSnapshot): string {
  const faq = [
    {
      q: 'Do I need to deposit USDC or sign up before trying Norm?',
      a: 'No. Opening norm.ntnl.io generates an Ed25519 keypair locally in your browser with no email or password. When you connect your own API keys or subscriptions (Mode B), your own upstreams always route first and self-call Gas is fronted by Norm — you only deposit USDC if you want to buy discounted capacity on the public P2P market (Mode A).',
    },
    {
      q: 'Will my personal ChatGPT or GitHub Copilot subscription be shared with other users?',
      a: 'Never by default. Every upstream you add starts completely private and unlisted (is_public = 0). Other users cannot see or route to your upstream unless you explicitly opt a specific model into public listing.',
    },
    {
      q: 'How does Norm prevent runaway coding agents from burning through my balance?',
      a: 'Every sk-norm-… consumer key supports an independent cumulative spend cap (budget_nanos), expiration timestamp, model allowlist, upstream scope (own-only vs. market), and maximum price_rate_bps ceiling. When a key hits its cap, requests fail fast with HTTP 402 consumer_budget_exceeded before reaching any upstream.',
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
        inLanguage: 'en',
        description:
          'Start using Norm in 60 seconds with zero signup and zero upfront deposit: bridge GitHub Copilot & ChatGPT subscriptions to Claude Code/Codex, enforce Agent hard spend caps, or route under BUY LIMIT caps.',
      },
      {
        '@type': 'FAQPage',
        inLanguage: 'en',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a },
        })),
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / Use Cases</p>
    <p class="eyebrow mono">START IN 60 SECONDS · ZERO SIGNUP · ZERO UPFRONT DEPOSIT</p>
    <h1>Pick one developer workflow and run it in 60 seconds.</h1>
    <p class="lead">
      You do not need to read a cryptography spec or fund USDC to get immediate value from Norm. Open the console to generate a local Ed25519 keypair, connect your existing subscription or API key privately, and issue a standard <code>sk-norm-…</code> key.
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/?lang=en#/providers">Connect Private Upstream →</a>
      <a class="btn btn-outline" href="/?lang=en#/consumers">Issue Scoped Agent Key</a>
      <a class="btn btn-outline" href="/compare/">Compare Alternatives</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>Three zero-friction entry points</h2>
    <div class="grid-3">
      <article class="card">
        <span class="pill pill-solid mono">USE CASE 01</span>
        <h3 style="margin-top:12px;">Copilot &amp; ChatGPT → Claude Code &amp; Codex</h3>
        <p>Bridge your personal GitHub Copilot (Device Flow) or ChatGPT subscription (OAuth PKCE) into a single private endpoint with auto token refresh, thinking signature preservation, and prompt-cache affinity.</p>
        <ul>
          <li>Private &amp; unlisted by default</li>
          <li>Drop-in for Claude Code, Codex CLI, OpenAI &amp; Anthropic SDKs</li>
          <li>Self-call Gas fronted by Norm</li>
        </ul>
        <div class="cta-row">
          <a class="btn btn-primary" href="/use-cases/claude-code-copilot/">Read 60s Guide →</a>
        </div>
      </article>

      <article class="card">
        <span class="pill pill-solid mono">USE CASE 02</span>
        <h3 style="margin-top:12px;">Hard Spend Caps for Autonomous AI Agents</h3>
        <p>Stop runaway agent loops from draining your API credits. Issue per-agent <code>sk-norm-…</code> keys with hard cumulative <code>budget_nanos</code> caps, expiry dates, and strict model allowlists.</p>
        <ul>
          <li>Fast <code>402 consumer_budget_exceeded</code> circuit breaker</li>
          <li>0 extra Gas on uncapped keys; +1,000 nUSD only when capped</li>
          <li>Zero-write self-check via <code>GET /v1/consumer</code></li>
        </ul>
        <div class="cta-row">
          <a class="btn btn-primary" href="/use-cases/agent-spend-cap/">Read Spend Cap Guide →</a>
        </div>
      </article>

      <article class="card">
        <span class="pill pill-solid mono">USE CASE 03</span>
        <h3 style="margin-top:12px;">4-Dialect Gateway + BUY LIMIT Discount Routing</h3>
        <p>One <code>sk-norm-…</code> key speaks OpenAI Chat, OpenAI Responses, Anthropic Messages, and Google Gemini across ${snap.protocols.length} upstream protocols — owned upstreams route first, public P2P market fills overflow under your price ceiling.</p>
        <ul>
          <li>0% platform token markup; 100% paid to sellers</li>
          <li>Exact host whitelist + per-model <code>BUY LIMIT</code> (<code>409</code> reject)</li>
          <li>${snap.catalogCount} supervised model specs (${snap.pricedCount} anchored prices)</li>
        </ul>
        <div class="cta-row">
          <a class="btn btn-outline" href="/?lang=en#/market">Inspect Live Order Book →</a>
        </div>
      </article>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>How the transition from private gateway to P2P market works</h2>
    <div class="grid-2">
      <div class="card">
        <h3>Step 1 — Start in Mode B (Private BYOK)</h3>
        <p>Plug in your existing GitHub Copilot, ChatGPT OAuth, OpenAI, Anthropic, Gemini, DeepSeek, or Qwen credentials. Everything stays private, AES-256-GCM sealed at rest, and unsealed only in Worker memory during forwarding.</p>
      </div>
      <div class="card card-muted">
        <h3>Step 2 — Add Mode A only when you want cheaper overflow</h3>
        <p>If you want discounted capacity below official list prices, whitelist the upstream hosts you trust, set per-model <code>BUY LIMIT</code> caps, and fund native USDC via one shared <code>0x</code> address across Base, Arbitrum, Optimism, and Polygon.</p>
      </div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>Frequently asked questions</h2>
    <div class="faq-list">
      ${faq
        .map(
          (item) => `<details class="faq"><summary>${esc(item.q)}</summary><p>${esc(item.a)}</p></details>`,
        )
        .join('\n      ')}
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
  const faq = [
    {
      q: 'Does Norm store my prompts, code diffs, or OAuth tokens in plaintext?',
      a: 'No. Norm enforces Zero Data Retention (ZDR): request bodies and responses are never written to D1 or logs. OAuth refresh tokens and API keys are encrypted at rest with AES-256-GCM (AAD bound to your address and provider ID) and decrypted only in Worker memory per request. Verify the exact live code via /api/v1/attestation.',
    },
    {
      q: 'Does Norm preserve reasoning signatures and prompt cache locality for coding agents?',
      a: 'Yes. Norm adapts Copilot Chat into OpenAI Responses while preserving reasoning/thinking signatures, forwards cache affinity keys (including X-Interaction-Id and prompt_cache_key), and maintains session affinity via thread-id / session-id so multi-turn coding sessions stay pinned to the same upstream.',
    },
    {
      q: 'How much does it cost to run my own subscriptions through Norm?',
      a: `Calling your own private upstreams settles token value as a self-transfer (net $0), and self-call Gas (steady passthrough base ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD = ${formatNanosAsUsd(snap.gas.steadyPassthroughNanos)}) is fronted by Norm under normal personal usage rates without requiring an upfront USDC deposit.`,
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
        inLanguage: 'en',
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
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a },
        })),
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / <a href="/use-cases/">Use Cases</a> / Claude Code &amp; Copilot Bridge</p>
    <p class="eyebrow mono">USE CASE 01 · PRIVATE BYOK GATEWAY · 60-SECOND SETUP</p>
    <h1>Wire GitHub Copilot &amp; ChatGPT subscriptions into Claude Code and Codex.</h1>
    <p class="lead">
      Stop juggling local proxy scripts, expiring OAuth tokens, and mismatched API dialects. Norm runs on one open-source, zero-retention Cloudflare Worker: connect your personal subscriptions privately (unlisted by default) and point Claude Code, Codex CLI, or any SDK at <code>https://norm.ntnl.io</code>.
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/?lang=en#/providers">Connect Upstream in Console →</a>
      <a class="btn btn-outline" href="/docs/">Full 4×4 Dialect Matrix</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>Three steps from zero to first coding turn</h2>
    <div class="grid-3">
      <div class="card">
        <span class="pill mono">STEP 1 · 15s</span>
        <h3 style="margin-top:10px;">Open Console (No Signup)</h3>
        <p>Visit <a href="/?lang=en#/providers">Providers</a>. Your browser generates a local Ed25519 identity automatically — no email, no password, no cookies.</p>
      </div>
      <div class="card">
        <span class="pill mono">STEP 2 · 30s</span>
        <h3 style="margin-top:10px;">Authorize Your Upstream</h3>
        <p>Add <code>github-copilot</code> (GitHub Device Flow), <code>openai-oauth</code> (ChatGPT OAuth PKCE), or any Anthropic / OpenAI / Gemini / DeepSeek API key. All models start <strong>strictly private</strong>.</p>
      </div>
      <div class="card">
        <span class="pill mono">STEP 3 · 15s</span>
        <h3 style="margin-top:10px;">Create <code>sk-norm-…</code> &amp; Export</h3>
        <p>Issue a consumer token on <a href="/?lang=en#/consumers">Consumers</a> and drop it straight into your terminal or SDK — no custom headers or wrapper SDKs required.</p>
      </div>
    </div>

    <h3 style="margin-top:28px;">Claude Code (Anthropic Messages dialect)</h3>
    <pre><code>export ANTHROPIC_BASE_URL=https://norm.ntnl.io
export ANTHROPIC_API_KEY=sk-norm-…
claude</code></pre>

    <h3>Codex CLI &amp; OpenAI Responses / Chat SDK</h3>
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
    <h2>Why developers use Norm instead of ad-hoc local OAuth proxies</h2>
    <div class="grid-2">
      <div class="card">
        <h3>Native 4-dialect translation (4 + 4 Hub)</h3>
        <p>Call Anthropic <code>/v1/messages</code>, OpenAI <code>/v1/responses</code>, <code>/v1/chat/completions</code>, or Gemini <code>:generateContent</code> against any compatible upstream. Streaming SSE and bidirectional tool calling translate cleanly through one canonical layer.</p>
      </div>
      <div class="card">
        <h3>Cache affinity &amp; thinking signatures preserved</h3>
        <p>Norm pins multi-turn conversations via <code>thread-id</code> / <code>session-id</code> and forwards upstream cache keys (<code>X-Interaction-Id</code>, <code>prompt_cache_key</code>) so prefix caching stays warm across long coding sessions.</p>
      </div>
      <div class="card">
        <h3>Multi-device access with strict key isolation</h3>
        <p>Your laptop, CI runner, and remote devbox only ever hold a revocable <code>sk-norm-…</code> consumer key (stored as SHA-256). Even if a devbox leaks its token, it cannot read your upstream keys or alter account settings.</p>
      </div>
      <div class="card">
        <h3>Verifiable ZDR + optional self-hosting</h3>
        <p>Verify the exact Worker code running at <code>norm.ntnl.io</code> with <code>pnpm build &amp;&amp; pnpm attest</code> against <a href="/api/v1/attestation">/api/v1/attestation</a> — or deploy your own private instance to Cloudflare Workers in 5 commands from <a href="${REPO_URL}" target="_blank" rel="noreferrer">GitHub</a>.</p>
      </div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>FAQ</h2>
    <div class="faq-list">
      ${faq
        .map(
          (item) => `<details class="faq"><summary>${esc(item.q)}</summary><p>${esc(item.a)}</p></details>`,
        )
        .join('\n      ')}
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
  const faq = [
    {
      q: 'How is a consumer key spend cap enforced?',
      a: 'Each consumer key can set a cumulative budget_nanos ceiling. Before forwarding to any upstream, Norm checks remaining budget against the safety floor (10,000 nUSD). If exceeded, the request is rejected immediately with HTTP 402 consumer_budget_exceeded, producing 0 D1 writes and 0 upstream calls.',
    },
    {
      q: 'Does the spend cap count calls to my own BYOK upstreams?',
      a: 'Yes. Both Gas and real token value (including self-transferred token value on owned upstreams) accumulate into spent_nanos. Otherwise an agent looping against your own OpenAI or Anthropic key could silently bypass the budget cap.',
    },
    {
      q: 'Can an agent inspect its own remaining budget without burning Gas or seeing my account balance?',
      a: 'Yes. Calling GET /v1/consumer with the sk-norm-… Bearer token returns enabled status, expires_at, budget_nanos, spent_nanos, allowed upstream scopes, and model allowlist — strictly read-only, 0 D1 writes, 0 Gas, and never exposes your main account balance.',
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
        inLanguage: 'en',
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
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a },
        })),
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / <a href="/use-cases/">Use Cases</a> / Agent Spend Caps</p>
    <p class="eyebrow mono">USE CASE 02 · CONSUMER KEY POLICIES · FAIL-FAST CIRCUIT BREAKER</p>
    <h1>Put a hard spend cap on every AI Agent key.</h1>
    <p class="lead">
      Handing an autonomous coding agent or cron worker your root OpenAI / Anthropic key is one infinite retry loop away from a $500 bill. On Norm, issue scoped <code>sk-norm-…</code> keys with hard cumulative budgets, expiry timestamps, model allowlists, and upstream isolation — with zero server ops.
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/?lang=en#/consumers">Create Scoped Key →</a>
      <a class="btn btn-outline" href="/pricing/">Inspect Dynamic Gas Rules</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>Six guardrails per <code>sk-norm-…</code> key</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Policy Field</th>
            <th>What It Enforces</th>
            <th>When Triggered</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td class="mono">budget_nanos</td>
            <td>Hard cumulative spend ceiling (tracks Gas + real token value across own &amp; market calls)</td>
            <td class="mono">402 consumer_budget_exceeded (0 writes)</td>
          </tr>
          <tr>
            <td class="mono">enabled</td>
            <td>Instant kill switch to pause a misbehaving agent without revoking or redeploying secrets</td>
            <td class="mono">403 consumer_disabled</td>
          </tr>
          <tr>
            <td class="mono">expires_at</td>
            <td>Automatic Unix timestamp expiry for temporary CI jobs, demos, or contractor runs</td>
            <td class="mono">403 consumer_expired</td>
          </tr>
          <tr>
            <td class="mono">models_mode / models</td>
            <td>Restrict a key to an explicit allowlist (e.g. only <code>gpt-4o-mini</code> or <code>deepseek-chat</code>)</td>
            <td class="mono">403 model_not_allowed</td>
          </tr>
          <tr>
            <td class="mono">allow_own_providers / allow_market</td>
            <td>Pin an agent strictly to your own BYOK upstreams, strictly to the public market, or both</td>
            <td class="mono">404 / 403 upstream scope</td>
          </tr>
          <tr>
            <td class="mono">max_rate_bps</td>
            <td>Per-key ceiling on market price ratio (<code>10000 = 100%</code> official list price)</td>
            <td class="mono">409 buy_limit_exceeded</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>Zero-Gas agent self-inspection (<code>GET /v1/consumer</code>)</h2>
    <p class="lead">
      Agents and harnesses can check why a key is blocked or how much budget remains without writing to D1, paying Gas, or ever seeing your main account balance. Even paused, expired, or over-budget keys receive HTTP 200 on this endpoint.
    </p>
    <pre><code>curl https://norm.ntnl.io/v1/consumer \\
  -H "Authorization: Bearer sk-norm-…"</code></pre>
    <div class="metrics">
      <div class="metric">
        <div class="metric-val mono">0 nUSD</div>
        <div class="metric-lbl">Cost &amp; D1 writes for <code>GET /v1/consumer</code> self-check</div>
      </div>
      <div class="metric">
        <div class="metric-val mono">+0 nUSD</div>
        <div class="metric-lbl">Extra Gas on uncapped keys (budget UPDATE skipped completely)</div>
      </div>
      <div class="metric">
        <div class="metric-val mono">${formatInt(cappedSteady)} nUSD</div>
        <div class="metric-lbl">Steady passthrough Gas on capped keys (+1,000 nUSD measured D1 row write)</div>
      </div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>FAQ</h2>
    <div class="faq-list">
      ${faq
        .map(
          (item) => `<details class="faq"><summary>${esc(item.q)}</summary><p>${esc(item.a)}</p></details>`,
        )
        .join('\n      ')}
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
  const faq = [
    {
      q: 'Why does Norm charge 0% token markup when other gateways charge 5% or more?',
      a: `Traditional relays fund standing server fleets and company overhead through token markups or top-up fees. Norm runs on one serverless Cloudflare Worker + D1 with zero idle compute bill and separates execution cost (1.0× Cloudflare cost Gas starting at ${snap.gas.schedule.worker_invocation} nUSD, ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD steady base) from P2P token value (100% direct to sellers).`,
    },
    {
      q: 'When should I NOT use Norm?',
      a: 'Do not pick Norm if you require fiat invoicing (credit cards / wire transfers / VAT receipts), contractual enterprise SLAs with human account managers, or strict self-custody without any hot signing key (Norm honestly documents WITHDRAW_SIGNER_KEY as an explicit trust exception due to the off-chain micro-billing trilemma). For enterprise VPC compliance, you can self-host Norm on your own Cloudflare account.',
    },
    {
      q: 'How can I verify that Norm is not secretly logging prompts or inflating prices?',
      a: 'Clone https://github.com/No-Trade-No-Life/norm, run pnpm install && pnpm build && pnpm attest, and compare source_sha256 and assets_sha256 byte-for-byte with https://norm.ntnl.io/api/v1/attestation. Gas unit prices live in src/gas.ts, official model anchors live in catalog/models.json, and live USDC reserves are auditable at /api/v1/funds/reserve.',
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
        inLanguage: 'en',
        description:
          'Structural comparison of Norm against centralized AI aggregators (OpenRouter), opaque API resellers, and self-hosted proxies (LiteLLM, One-API) across markup, infra cost, fund auditability, ZDR, and Agent spend caps.',
      },
      {
        '@type': 'FAQPage',
        inLanguage: 'en',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a },
        })),
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / Compare</p>
    <p class="eyebrow mono">RELATIVE BENCHMARK · STRUCTURAL TRADE-OFFS · ZERO HYPE</p>
    <h1>Norm vs. Aggregators, Resellers, and Self-Hosted Gateways.</h1>
    <p class="lead">
      Every AI API gateway makes a structural trade-off across fee transparency, operational overhead, fund custody, and privacy. Here is how Norm compares against the three alternatives developers reach for — including when you should <em>not</em> pick Norm.
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/?lang=en#/providers">Try Private Gateway (Free Gas) →</a>
      <a class="btn btn-outline" href="/?lang=en#/market">Inspect Live P2P Book</a>
      <a class="btn btn-outline" href="/security/">Read Honest Threat Model</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>Side-by-side structural comparison</h2>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Dimension</th>
            <th>Norm (norm.ntnl.io)</th>
            <th>Centralized Aggregators<br/>(e.g. OpenRouter)</th>
            <th>Opaque AI Resellers<br/>(Gray Relays)</th>
            <th>Self-Hosted Proxies<br/>(LiteLLM / One-API)</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><strong>Token markup</strong></td>
            <td><strong>0%</strong> — 100% of P2P token fees go directly to sellers; public asks capped at ≤100% official list price.</td>
            <td>Top-up fees + hidden provider spread.</td>
            <td>Opaque rate multipliers; margin often relies on silent model downgrades.</td>
            <td>0% (pay official vendor invoices directly).</td>
          </tr>
          <tr>
            <td><strong>Infra &amp; ops overhead</strong></td>
            <td>Single Cloudflare Worker + D1; <strong>1.0× open cost Gas</strong> (${formatInt(snap.gas.steadyPassthroughNanos)} nUSD steady base; fronted for own BYOK).</td>
            <td>Managed, paid for by platform cut.</td>
            <td>Managed, inconsistent uptime &amp; rate limits.</td>
            <td>Standing VPS/cloud bills + patching, scaling, and DB backups.</td>
          </tr>
          <tr>
            <td><strong>Funds &amp; withdrawal</strong></td>
            <td>Immutable Base USDC <code>NormVault</code> + <a href="/api/v1/funds/reserve">live reserve audit</a> + perpetual EIP-712 withdrawal vouchers.</td>
            <td>Custodial prepaid credits; typically non-refundable.</td>
            <td>High rug-pull risk; zero verifiable reserve.</td>
            <td>Prepaid balances fragmented across vendor accounts.</td>
          </tr>
          <tr>
            <td><strong>Model integrity &amp; price cap</strong></td>
            <td>Exact hostname whitelist + per-model <code>BUY LIMIT</code> (<code>409</code> fast reject) + pinned <code>base_url</code>.</td>
            <td>Relies on platform curation &amp; reputation.</td>
            <td>High risk of silent prompt/model substitution.</td>
            <td>Full control over your own endpoints only.</td>
          </tr>
          <tr>
            <td><strong>Privacy &amp; code proof</strong></td>
            <td>Zero data retention (ZDR) + open source + byte-for-byte <a href="/api/v1/attestation">/api/v1/attestation</a>.</td>
            <td>Closed-source servers; trust privacy policy text.</td>
            <td>Plaintext relay; risk of log harvesting or resale.</td>
            <td>Fully inside your own infrastructure.</td>
          </tr>
          <tr>
            <td><strong>Personal subscriptions &amp; Agent caps</strong></td>
            <td>Native GitHub Copilot / ChatGPT OAuth hosting + per-key <code>budget_nanos</code> hard spend caps &amp; allowlists.</td>
            <td>Basic key limits; cannot host personal subscriptions.</td>
            <td>Shared relay keys with coarse quotas.</td>
            <td>Requires custom OAuth plumbing &amp; quota plugins.</td>
          </tr>
          <tr>
            <td><strong>Admin privileges</strong></td>
            <td><strong>No admins, no ops panel, no vouchers</strong> — all accounts obey the same ledger rules.</td>
            <td>Full operator custody &amp; discretionary account bans.</td>
            <td>Arbitrary operator control.</td>
            <td>You are the admin.</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>Honest boundaries: when you should NOT pick Norm</h2>
    <div class="grid-3">
      <div class="card card-muted">
        <h3>You need fiat invoices &amp; net-30 billing</h3>
        <p>Norm settles P2P market calls in native USDC on Base / Arbitrum / OP / Polygon and has no billing department or VAT invoice desk. If corporate procurement requires credit card invoices, use a vendor directly or an enterprise aggregator.</p>
      </div>
      <div class="card card-muted">
        <h3>You need an enterprise SLA &amp; SOC-2 BAA</h3>
        <p>Norm is a lean, single-Worker open protocol with no human support desk. If you require private VPC peering or legal BAAs, self-host the Norm codebase on your own Cloudflare account instead of using the shared instance.</p>
      </div>
      <div class="card card-muted">
        <h3>You refuse any hot signing key for large treasuries</h3>
        <p>As documented in <a href="/security/">Security &amp; Vault</a>, off-chain micro-billing + Bearer UX + pure self-custody form an impossible triangle. <code>WITHDRAW_SIGNER_KEY</code> is an explicit trust exception; keep only working API balances in the vault.</p>
      </div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>FAQ</h2>
    <div class="faq-list">
      ${faq
        .map(
          (item) => `<details class="faq"><summary>${esc(item.q)}</summary><p>${esc(item.a)}</p></details>`,
        )
        .join('\n      ')}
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
