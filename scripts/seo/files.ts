/**
 * 机器可读 SEO / GEO 静态资产生成：
 *   - `robots.txt`       允许全部主流搜索引擎与 AI 检索/引用爬虫，声明 Content-Signal 与 Sitemap
 *   - `sitemap.xml`      规范 HTML 页面索引，附带英文 / 中文 hreflang 关联（确定性 lastmod）
 *   - `llms.txt`         符合 llmstxt.org 规范的精简站点导航与权威事实摘要
 *   - `llms-full.txt`    全量自包含技术规格书（139 条模型、12 种协议、动态 Gas、金库地址）
 *   - `_headers`         Cloudflare Workers Static Assets 响应头与防 workers.dev 镜像索引
 *   - `${key}.txt`       IndexNow 域名所有权验证文件
 */
import {
  CANONICAL_PAGES,
  INDEXNOW_KEY,
  ORG_URL,
  REPO_URL,
  SITE_URL,
  formatInt,
  formatNanosAsUsd,
  type SeoSnapshot,
} from './data';

/**
 * 生成 `robots.txt`：显式欢迎传统搜索引擎与生成式 AI 爬虫索引与引用，
 * 屏蔽需鉴权的私有管理面与转发面以避免无意义 401 抓取噪音。
 */
export function renderRobotsTxt(): string {
  const aiAndSearchBots = [
    'Googlebot',
    'Google-Extended',
    'Bingbot',
    'GPTBot',
    'OAI-SearchBot',
    'ChatGPT-User',
    'ClaudeBot',
    'Claude-SearchBot',
    'Claude-User',
    'PerplexityBot',
    'Perplexity-User',
    'Applebot',
    'Applebot-Extended',
    'DuckDuckBot',
    'Baiduspider',
    'YandexBot',
  ];

  // RFC 9309: specific User-agent groups override User-agent: * rather than inheriting it,
  // so both the wildcard group and the named crawler group carry the exact same allow/disallow rules.
  const sharedRules = [
    'Content-Signal: search=yes, ai-input=yes, ai-train=yes',
    'Allow: /',
    'Allow: /api/v1/market',
    'Allow: /api/v1/model-catalog',
    'Allow: /api/v1/pricing',
    'Allow: /api/v1/protocols',
    'Allow: /api/v1/base-urls',
    'Allow: /api/v1/stats',
    'Allow: /api/v1/attestation',
    'Allow: /api/v1/funds/reserve',
    'Allow: /api/v1/funds/cctp-quote',
    'Disallow: /api/v1/auth/',
    'Disallow: /api/v1/account/',
    'Disallow: /api/v1/providers',
    'Disallow: /api/v1/consumers',
    'Disallow: /api/v1/trusted-hosts',
    'Disallow: /api/v1/buy-limits',
    'Disallow: /api/v1/models',
    'Disallow: /api/v1/funds/sync',
    'Disallow: /api/v1/funds/withdraw',
    'Disallow: /v1/',
  ];

  const blocks = [
    '# Norm — Verifiable P2P AI Model Exchange & Private BYOK Gateway',
    '# Open documentation, model catalog, pricing, and build attestation are welcome for search and AI citation.',
    '',
    'User-agent: *',
    ...sharedRules,
    '',
    ...aiAndSearchBots.map((bot) => `User-agent: ${bot}`),
    ...sharedRules,
    '',
    `Sitemap: ${SITE_URL}/sitemap.xml`,
    '',
  ];

  return blocks.join('\n');
}

/**
 * 生成 `sitemap.xml`：使用 `catalogUpdatedAt` 作为确定性 `lastmod`，
 * 不读取系统时钟，确保跨机器 `pnpm attest` 哈希完全可复现。
 */
export function renderSitemapXml(snap: SeoSnapshot): string {
  const urls = CANONICAL_PAGES.map((page) => {
    const loc = `${SITE_URL}${page.path}`;
    const hreflangLinks =
      page.path === '/' || page.path === '/zh/'
        ? [
            `    <xhtml:link rel="alternate" hreflang="en" href="${SITE_URL}/" />`,
            `    <xhtml:link rel="alternate" hreflang="zh-CN" href="${SITE_URL}/zh/" />`,
            `    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_URL}/" />`,
          ].join('\n')
        : '';

    return [
      '  <url>',
      `    <loc>${loc}</loc>`,
      `    <lastmod>${snap.catalogUpdatedAt}</lastmod>`,
      `    <changefreq>${page.changefreq}</changefreq>`,
      `    <priority>${page.priority}</priority>`,
      ...(hreflangLinks ? [hreflangLinks] : []),
      '  </url>',
    ].join('\n');
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}

/**
 * 生成 `/llms.txt`（严格遵循 llmstxt.org 规范：H1 + blockquote + 核心事实 + H2 导航清单）。
 */
export function renderLlmsTxt(snap: SeoSnapshot): string {
  return [
    '# Norm',
    '',
    `> Norm (${SITE_URL}) — The only AI gateway you need. An open-source, zero-data-retention (ZDR) gateway aggregating LLMs, web search, image, and audio APIs alongside a 0% markup P2P exchange on one Cloudflare Worker + D1: BUY LIMIT matching, 4 native dialects bridged across ${snap.protocols.length} upstream protocols, Agent spend caps, local Ed25519 identity, Base native USDC settlement, and byte-for-byte reproducible builds.`,
    '',
    'Norm serves two cleanly separated modes under one browser-local Ed25519 identity and one `sk-norm-…` consumer API key:',
    '- **Mode A — P2P AI Model Exchange**: Sellers list spare API quota or subscriptions per model at discounts up to 100% of official retail prices (`price_rate_bps <= 10000`). Buyers whitelist trusted hosts and set per-model `BUY LIMIT` caps. Token fees transfer 100% directly to sellers (0% platform markup); dynamic Gas covers Cloudflare execution at 1.0× cost.',
    '- **Mode B — Private Hosted BYOK Gateway**: Connect personal ChatGPT subscriptions (OAuth PKCE), GitHub Copilot (Device Flow), OpenAI, Anthropic, Google Gemini, DeepSeek, Qwen, or custom compatible keys. Private and unlisted by default; owned upstreams always route first with self-call Gas fronted uncapped.',
    `- **Verifiable ZDR**: Prompts, completions, and plaintext keys stay strictly in Worker memory. Live \`source_sha256\` and \`assets_sha256\` are published at ${SITE_URL}/api/v1/attestation.`,
    '',
    '## Core Pages',
    '',
    `- [Norm Overview (English)](${SITE_URL}/): Interactive landing page with live P2P order book highlights, dual-mode explanation, 4-dialect matrix, dynamic Gas overview, and live build attestation.`,
    `- [Norm 中文概览](${SITE_URL}/zh/): Chinese product overview, dual-mode guide, API quickstart, and FAQ.`,
    `- [Developer Use Cases (60s Guides)](${SITE_URL}/use-cases/): Zero-signup guides for private subscription bridging, Agent spend caps, and BUY LIMIT discount routing.`,
    `- [Claude Code & Copilot Bridge Guide](${SITE_URL}/use-cases/claude-code-copilot/): Connect GitHub Copilot (Device Flow) and ChatGPT (OAuth PKCE) subscriptions privately to Claude Code, Codex CLI, and any SDK.`,
    `- [AI Agent Hard Spend Caps Guide](${SITE_URL}/use-cases/agent-spend-cap/): Enforce per-key cumulative budget_nanos ceilings, expiry timestamps, model allowlists, and zero-Gas GET /v1/consumer self-inspection.`,
    `- [Norm vs OpenRouter, Resellers & LiteLLM](${SITE_URL}/compare/): Structural benchmark across 0% token markup, dynamic Gas, ZDR proofs, USDC reserve audits, and honest boundaries on when not to choose Norm.`,
    `- [AI Model Catalog & Official Pricing (${snap.catalogCount} Models)](${SITE_URL}/models/): Complete supervised model catalog (v${snap.catalogVersion}, ${snap.pricedCount} priced entries) anchoring public P2P discounts across OpenAI, Anthropic, Google, DeepSeek, Qwen, GLM, xAI, Moonshot, and more.`,
    `- [Pricing & Dynamic Gas Schedule](${SITE_URL}/pricing/): Exact 1.0× Cloudflare cost Gas opcodes (starting at ${snap.gas.schedule.worker_invocation} nUSD, ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD steady passthrough base), DeepSeek time-tiered tariffs, and image/audio unit rates.`,
    `- [API & SDK Documentation](${SITE_URL}/docs/): Drop-in setup for OpenAI SDK, Anthropic SDK, Google Gemini SDK, Claude Code, and Codex CLI; 4×4 dialect bridge matrix; all ${snap.protocols.length} upstream protocol profiles.`,
    `- [Security, ZDR & Immutable Base USDC Vault](${SITE_URL}/security/): Reproducible build verification commands, explicit threat boundaries (defended vs. not defended), and Base mainnet BaseVault / BaseVaultDepositRouter / BaseVaultCctpRouter contracts.`,
    `- [Full Technical Specification for LLMs](${SITE_URL}/llms-full.txt): Self-contained Markdown reference containing all ${snap.catalogCount} model entries, Gas opcodes, protocol contracts, and on-chain addresses in a single file.`,
    '',
    '## Live Anonymous JSON APIs',
    '',
    `- [Live P2P Order Book](${SITE_URL}/api/v1/market): Real-time tradable models, ask depth, best discount rates, and upstream hostnames.`,
    `- [Verified Model Catalog JSON](${SITE_URL}/api/v1/model-catalog): Canonical catalog/models.json with normalized SHA-256 and ETag.`,
    `- [Full Pricing & Gas JSON](${SITE_URL}/api/v1/pricing): Machine-readable token rates, DeepSeek time tiers, audio/image unit rates, and Gas opcode schedule.`,
    `- [Upstream Protocols JSON](${SITE_URL}/api/v1/protocols): Declarative schemas for all ${snap.protocols.length} supported upstream protocols.`,
    `- [Live Build Attestation](${SITE_URL}/api/v1/attestation): Deployed commit, build timestamp, source_sha256, assets_sha256, GitHub Actions run URL, and ZDR policy codes.`,
    `- [Public On-Chain Reserve Audit](${SITE_URL}/api/v1/funds/reserve): Live Base USDC vault balance, user positive balances, and site Gas conservation counters.`,
    `- [Network Stats](${SITE_URL}/api/v1/stats): Aggregate principal count, enabled providers, request volume, and Gas/Token totals.`,
    '',
    '## Source Code & Deep Docs',
    '',
    `- [GitHub Repository (No-Trade-No-Life/norm)](${REPO_URL}): Full Cloudflare Worker, D1 migrations, Solidity contracts, frontend SPA, and test suite.`,
    `- [Architecture Spec](${REPO_URL}/blob/main/docs/spec.md): Five architectural guarantees, identity design, BYOK sealing, and ZDR model.`,
    `- [API Contract](${REPO_URL}/blob/main/docs/api.md): Complete /api/v1/* management and /v1/* relay endpoint documentation.`,
    `- [Economics & Gas Modeling](${REPO_URL}/blob/main/docs/economics.md): Cloudflare marginal cost breakdown and D1 write accounting.`,
    `- [On-Chain Vault & CCTP v2](${REPO_URL}/blob/main/docs/vault.md): Immutable BaseVault, 4-chain BaseVaultDepositRouter, CCTP v2 withdrawals, and explicit trust exception analysis.`,
    '',
    '## Optional',
    '',
    `- [No Trade No Life Ecosystem](${ORG_URL}): Parent product suite including Cybion, Linkit, eXe, Norm, Docs, and Midas.`,
    '',
  ].join('\n');
}

/**
 * 生成 `/llms-full.txt`：完整自包含技术事实手册，供 AI 搜索引擎与开发 Agent 单次获取。
 */
export function renderLlmsFullTxt(snap: SeoSnapshot): string {
  const { gas, wrangler } = snap;
  const protocolLines = snap.protocols.map((p) => {
    const auth = p.oauth ? `OAuth (${p.oauth_flow ?? 'flow'})` : 'API Key';
    const caps = [
      p.stream_only ? 'stream-only' : 'stream+sync',
      p.image ? 'images' : null,
      p.video ? 'videos' : null,
      p.audio.length ? `audio:${p.audio.join('/')}` : null,
      p.embedding ? 'embeddings' : null,
      p.search ? 'web-search' : null,
    ]
      .filter(Boolean)
      .join(', ');
    return `| \`${p.protocol}\` | \`${p.dialect}\` | ${p.base_url ?? 'user-defined'} | ${auth} | ${caps} |`;
  });

  const modelLines = snap.models.map((m) => {
    let priceStr = '—';
    if (m.tokenPrice) {
      priceStr = `$${m.tokenPrice.input} in / $${m.tokenPrice.cached} cached / $${m.tokenPrice.output} out (per 1M tokens)`;
    } else if (m.unitPrice) {
      priceStr = `$${m.unitPrice.amount} / ${m.unitPrice.unit}`;
    }
    return `| \`${m.match}\` | ${m.vendorLabelEn} | ${m.billing} | ${m.input.join('+')} -> ${m.output.join('+')} | ${priceStr} | ${m.checkedAt} |`;
  });

  const deepseekLines = snap.deepseek.tariffs.map(
    (t) =>
      `| \`${t.match}\` | ${t.peakInputUsd} / ${t.peakCachedUsd} / ${t.peakOutputUsd} | ${t.offPeakInputUsd} / ${t.offPeakCachedUsd} / ${t.offPeakOutputUsd} |`,
  );

  const imageLines = snap.imageRates.map(
    (r) =>
      `| \`${r.match}\` | ${formatNanosAsUsd(r.nanos.low)} | ${formatNanosAsUsd(r.nanos.medium)} | ${formatNanosAsUsd(r.nanos.high)} |`,
  );

  const audioLines = snap.audioRates.map((r) => {
    const rate =
      r.unit === 'token'
        ? `${formatNanosAsUsd(r.input)} in / ${formatNanosAsUsd(r.output)} out (per 1M tokens)`
        : `${formatNanosAsUsd(r.nanos)} / ${r.unit}`;
    return `| \`${r.match}\` | ${r.unit} | ${rate} |`;
  });

  return [
    '# Norm — Complete Technical & Product Reference',
    '',
    `- **Canonical URL**: ${SITE_URL}`,
    `- **Chinese Overview**: ${SITE_URL}/zh/`,
    `- **Source Repository**: ${REPO_URL}`,
    `- **Publisher**: No Trade No Life (${ORG_URL})`,
    `- **Model Catalog Version**: v${snap.catalogVersion} (updated ${snap.catalogUpdatedAt}, SHA-256: \`${snap.catalogSha256}\`, ${snap.catalogCount} entries, ${snap.pricedCount} with verified official retail price anchors)`,
    '',
    '## 1. Executive Summary',
    '',
    'Norm is an open-source, zero-data-retention (ZDR) **P2P AI Model Exchange** and **Private BYOK API Gateway** deployed as a single Cloudflare Worker (Hono + same-origin static assets) + one Cloudflare D1 SQLite database + Cloudflare Analytics Engine + immutable Base mainnet USDC smart contracts (`BaseVault`, `BaseVaultDepositRouter`, `BaseVaultCctpRouter`).',
    '',
    '### Dual Positioning',
    '1. **Mode A — Open P2P Model Exchange**: Sellers connect spare API keys or subscriptions and list individual models at any rate from `0` to `10000` bps (`0%–100%` of official retail price; markup above 100% is blocked in code). Buyers configure a personal trusted-host whitelist and per-model `BUY LIMIT` caps. Routing automatically fills the cheapest trusted ask (rejecting overpriced asks with HTTP `409`). **100% of token fees go directly to the seller (`0%` platform markup).**',
    '2. **Mode B — Private Hosted BYOK Gateway**: Connect personal ChatGPT subscriptions (OAuth PKCE), GitHub Copilot (Device Flow), OpenAI, Anthropic, Google Gemini, DeepSeek, Qwen, or custom OpenAI/Anthropic/Gemini-compatible endpoints. All models stay private and unlisted by default. Owned upstreams always take top routing priority, and Gas for self-hosted personal calls is fronted by Norm with no per-account cap.',
    '',
    '## 2. Five Architectural Guarantees & Trust Boundaries',
    '',
    '1. **Serverless, single deployment**: One Cloudflare Worker + one D1 + same-origin static assets. Zero standing servers; static assets serve from the Cloudflare edge at 0 Worker invocations.',
    '2. **BYOK with AES-256-GCM key sealing**: Upstream keys are submitted once on creation/rotation, encrypted at rest with Worker secret `NORM_MASTER_KEY` (AAD bound to `address|providerId`), and unsealed only in Worker memory during forwarding.',
    '3. **Strict Dual-Plane Identity Isolation**:',
    `   - **Management Plane (\`/api/v1/*\`)**: Browser-local Ed25519 keypair (64-byte Solana \`id.json\` compatible; base58 public key = account address). Per-request signature (\`X-Norm-Address\`, \`X-Norm-Timestamp\`, \`X-Norm-Signature\`, ±${wrangler.signatureWindowSeconds}s window). Zero signup, email, password, or cookie sessions. Never accepted on \`/v1/*\`.`,
    '   - **Inference Plane (`/v1/*`)**: Standard `sk-norm-…` consumer API token (stored in D1 as SHA-256 hash only). Accepted via `Authorization: Bearer`, `x-api-key`, or `x-goog-api-key`. Zero proprietary headers required; cannot modify account or provider settings.',
    '4. **Zero Data Retention (ZDR) & Reproducible Builds**: No request bodies, response bodies, or plaintext upstream keys are written to D1 or logs (`policy.logs = no-bodies`, `policy.storage = billing-fields-only`, `policy.keys = sealed-at-rest`). Anyone can run `pnpm install && pnpm build && pnpm attest` and match `source_sha256` & `assets_sha256` against `/api/v1/attestation`.',
    '5. **Pinned Upstreams & User-Owned Whitelist**: Upstream `base_url` is pinned in D1 and cannot be overridden by request headers. Public-pool providers are only routed when their exact hostname appears in the caller\'s `/api/v1/trusted-hosts` whitelist.',
    '',
    '### Explicit Non-Defenses (Honest Threat Boundaries)',
    '- Whoever controls both `NORM_MASTER_KEY` and the D1 database can unseal stored provider keys.',
    '- The managed Cloudflare Workers runtime itself lies outside self-attestation.',
    '- `WITHDRAW_SIGNER_KEY` (the immutable `SIGNER` on `BaseVault`) sits at the same trust tier as `NORM_MASTER_KEY` due to the off-chain micro-billing vs. trustless custody trilemma; mitigated by immutable minimal contracts, live reserve accounting at `/api/v1/funds/reserve`, and small on-demand balances.',
    '- Personal trusted-host whitelists match exact hostnames, not cryptographic vendor identity proofs.',
    '',
    '## 3. API Quickstart & Supported Endpoints',
    '',
    'Base URL: `https://norm.ntnl.io`',
    '',
    '### Inference Endpoints (`/v1/*`, authenticated via `sk-norm-…`)',
    '- `POST /v1/chat/completions` (`openai-chat` dialect)',
    '- `POST /v1/responses` (`openai-responses` dialect)',
    '- `POST /v1/messages` (`anthropic-messages` dialect — works directly with `ANTHROPIC_BASE_URL=https://norm.ntnl.io` and Claude Code)',
    '- `POST /v1/models/{model}:generateContent` & `:streamGenerateContent` (`google-gemini` dialect)',
    '- `POST /v1/embeddings` (OpenAI-compatible & Gemini vector embeddings)',
    '- `POST /v1/images/generations` (per-image quality pricing)',
    '- `POST /v1/videos` & `GET /v1/videos/{id}` (async video generation: T2V, I2V, transition, multi-reference Fusion; per-second resolution pricing)',
    '- `POST /v1/audio/transcriptions` (per-second duration pricing)',
    '- `POST /v1/audio/speech` (per-character or token pricing)',
    '- `POST /v1/web-search` (upstream web search)',
    '- `GET /v1/models` (free, 0 D1 writes)',
    '- `GET /v1/requests/{request_id}` (exact nano-USD Gas + Token receipt)',
    '',
    `Same-dialect calls pass through byte-for-byte with zero field loss. Cross-dialect calls translate through one canonical layer supporting SSE streaming, reasoning, and tool calling. Pass \`thread-id\` or \`session-id\` for up to ${Math.round(wrangler.affinityTtlSeconds / 86400)}-day upstream session affinity to preserve prompt caches.`,
    '',
    `### All ${snap.protocols.length} Upstream Protocol Profiles`,
    '',
    '| Protocol | Wire Dialect | Base URL | Auth | Capabilities |',
    '|---|---|---|---|---|',
    ...protocolLines,
    '',
    '### Anonymous Public Read-Only APIs',
    `- \`GET ${SITE_URL}/api/v1/health\``,
    `- \`GET ${SITE_URL}/api/v1/market\``,
    `- \`GET ${SITE_URL}/api/v1/model-catalog\``,
    `- \`GET ${SITE_URL}/api/v1/pricing\``,
    `- \`GET ${SITE_URL}/api/v1/protocols\``,
    `- \`GET ${SITE_URL}/api/v1/base-urls\``,
    `- \`GET ${SITE_URL}/api/v1/stats\``,
    `- \`GET ${SITE_URL}/api/v1/attestation\``,
    `- \`GET ${SITE_URL}/api/v1/funds/reserve\``,
    `- \`GET ${SITE_URL}/api/v1/funds/cctp-quote\``,
    '',
    '## 4. Economics, Dynamic Gas & Multimodal Pricing',
    '',
    'All accounting uses integer **nano-USD (nUSD)** where `1,000,000,000 nUSD = $1.00 USD`.',
    `Formula: \`fee = gas + token\`. Platform token markup = **0%**. Gas margin = **${gas.marginBps} bps (1.0× Cloudflare cost)**.`,
    `Public listing formula: \`settled = price_rate_bps × official_price / ${snap.maxPriceRateBps}\` (\`0 <= price_rate_bps <= ${snap.maxPriceRateBps}\`).`,
    '',
    '### Dynamic Gas Opcode Schedule (`src/gas.ts`)',
    `- \`worker_invocation\`: ${formatInt(gas.schedule.worker_invocation)} nUSD ($0.30 / 1M requests)`,
    `- \`log_event\`: ${formatInt(gas.schedule.log_event)} nUSD (error log amortization; invocation_logs disabled)`,
    `- \`d1_reads\`: ${formatInt(gas.schedule.d1_reads)} nUSD reserved (5 rows × ${gas.schedule.d1_row_read} nUSD; dynamic queries billed from \`meta.rows_read\`)`,
    `- \`cpu_base\`: +${formatInt(gas.schedule.cpu_base)} nUSD per upstream forward attempt`,
    `- \`cpu_per_kb\`: +${formatInt(gas.schedule.cpu_per_kb)} nUSD / KB of outbound output volume (\`output_tokens × 4B\`)`,
    `- \`cpu_bridge\`: +${formatInt(gas.schedule.cpu_bridge)} nUSD for cross-dialect canonical translation (0 on passthrough)`,
    `- \`cpu_stream\`: +${formatInt(gas.schedule.cpu_stream)} nUSD for SSE stream parsing (0 on non-streaming)`,
    `- \`d1_row_write\`: ${formatInt(gas.schedule.d1_row_write)} nUSD per actual D1 row written ($1.00 / 1M writes)`,
    `- \`ae_write\`: +${formatInt(gas.schedule.ae_write)} nUSD per Analytics Engine request event ($0.25 / 1M points)`,
    `- **Entry base (rejected / gate)**: ${formatInt(gas.entryBaseNanos)} nUSD`,
    `- **Steady own-upstream passthrough (non-stream)**: ${formatInt(gas.steadyPassthroughNanos)} nUSD (${formatNanosAsUsd(gas.steadyPassthroughNanos)}; fronted uncapped by Norm)`,
    `- **Steady P2P market passthrough (with cross-user token credit)**: ${formatInt(gas.marketTransferNanos)} nUSD (${formatNanosAsUsd(gas.marketTransferNanos)})`,
    `- **Market 402 minimum balance threshold**: ${formatInt(gas.minBalanceNanos)} nUSD (${formatNanosAsUsd(gas.minBalanceNanos)})`,
    '',
    '### DeepSeek Time-Tiered Pricing (`deepseek` protocol)',
    `Peak windows: UTC ${snap.deepseek.peakWindowsUtc.join(', ')} on ISO weekdays ${snap.deepseek.peakWeekdays.join(',')} (Mon–Fri, excluding statutory holidays). Off-peak = 50% discount. DeepSeek Search = ${snap.deepseek.searchCallUsd} (${formatInt(snap.deepseek.searchCallNanos)} nUSD) per successful call.`,
    '',
    '| Model Prefix | Peak (In / Cached / Out per 1M) | Off-Peak (In / Cached / Out per 1M) |',
    '|---|---|---|',
    ...deepseekLines,
    '',
    '### Image Generation Rates (per 1024×1024 image)',
    '',
    '| Model Prefix | Low | Medium | High |',
    '|---|---|---|---|',
    ...imageLines,
    '',
    '### Audio Transcription & Speech Synthesis Rates',
    '',
    '| Model Prefix | Unit | Official Anchor Rate |',
    '|---|---|---|',
    ...audioLines,
    '',
    '## 5. On-Chain Base Native USDC Vault & Multi-Chain Rails',
    '',
    `- **Base Chain ID**: ${wrangler.baseChainId} (${wrangler.explorerUrl})`,
    `- **Enabled Unified Deposit Rails**: ${wrangler.depositEnabledRails.join(', ')}`,
    `- **BaseVault (immutable, no owner/guardian/pause/upgrade)**: \`${wrangler.baseVaultAddress}\``,
    `- **BaseVaultDepositRouter (same 0x address on Base, Arbitrum, OP, Polygon; 0-fee CCTP v2 Standard sweep)**: \`${wrangler.depositRouterAddress}\``,
    `- **BaseVaultCctpRouter (permissionless CCTP v2 withdrawals)**: \`${wrangler.baseCctpRouterAddress}\``,
    `- **Base Native USDC**: \`${wrangler.baseUsdcAddress}\``,
    `- **Immutable Voucher SIGNER**: \`${wrangler.baseWithdrawSignerAddress}\``,
    '- **Public Gas Conservation Formula**: `Withdrawable Site Gas = (Total Deposits - User Withdrawals) - Sum(Positive User Balances) - Withdrawn Site Gas`',
    '',
    `## 6. Supervised AI Model Catalog (v${snap.catalogVersion}, ${snap.catalogCount} Entries)`,
    '',
    'Longest prefix matching applies; vendor namespaces (`openai/gpt-5.4-mini`) are stripped automatically.',
    '',
    '| Model Prefix | Vendor | Billing | Modalities | Official Reference Price | Checked |',
    '|---|---|---|---|---|---|',
    ...modelLines,
    '',
  ].join('\n');
}

/**
 * 生成 Cloudflare Workers Static Assets `_headers`：
 *   - 安全与 AI 发现头（Content-Signal + Link to llms.txt）
 *   - 长效哈希静态资源缓存（提升 Core Web Vitals & 降低回源）
 *   - 防止 `llms*.txt` 与 HTML 争抢传统搜索索引，并防止 `*.workers.dev` 镜像被收录
 */
export function renderCfHeaders(): string {
  return [
    '/*',
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  X-Frame-Options: SAMEORIGIN',
    `  Link: <${SITE_URL}/llms.txt>; rel="alternate"; type="text/markdown"`,
    '  Content-Signal: search=yes, ai-input=yes, ai-train=yes',
    '',
    '/assets/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
    '/og-card.png',
    '  Cache-Control: public, max-age=86400',
    '',
    '/vendors/*',
    '  Cache-Control: public, max-age=604800',
    '',
    '/llms.txt',
    '  Content-Type: text/markdown; charset=utf-8',
    '  X-Robots-Tag: noindex, follow',
    '',
    '/llms-full.txt',
    '  Content-Type: text/markdown; charset=utf-8',
    '  X-Robots-Tag: noindex, follow',
    '',
    'https://:worker.:subdomain.workers.dev/*',
    '  X-Robots-Tag: noindex, nofollow',
    '',
    'https://:subdomain.workers.dev/*',
    '  X-Robots-Tag: noindex, nofollow',
    '',
  ].join('\n');
}

export function renderIndexNowKeyFile(): string {
  return INDEXNOW_KEY;
}
