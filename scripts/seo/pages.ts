/**
 * 静态 SEO / GEO 专题页生成器：
 *   - `/zh/`       中文完整概览页（与英文主站 `/` 互为 hreflang 对应页）
 *   - `/models/`   完整模型目录与官方指导价表（含客户端零依赖即时搜索与厂商筛选）
 *   - `/pricing/`  动态 Gas 操作码表、典型请求路径成本、DeepSeek 分时价与音视频/图像定价
 *   - `/docs/`     API 契约、4×4 方言互译矩阵、12 种上游协议表、SDK & CLI 快速接入
 *   - `/security/` ZDR 零留存、可复现构建复算指南、安全边界与 Base 不可升级 USDC 金库
 *
 * 所有事实均来自 `SeoSnapshot`，不手写易漂移的数字或模型名。
 */
import {
  REPO_URL,
  SITE_URL,
  formatInt,
  formatNanosAsUsd,
  type CatalogRow,
  type SeoSnapshot,
} from './data';
import { breadcrumbSchema, esc, orgSchemaNode, renderStaticPage } from './layout';

function formatRowPrice(row: CatalogRow): { main: string; detail: string } {
  if (row.tokenPrice) {
    return {
      main: `$${row.tokenPrice.input} / $${row.tokenPrice.output}`,
      detail: `cached $${row.tokenPrice.cached} · per 1M tokens`,
    };
  }
  if (row.unitPrice) {
    return {
      main: `$${row.unitPrice.amount} / ${row.unitPrice.unit}`,
      detail: 'official unit price',
    };
  }
  return {
    main: '—',
    detail: row.billing === 'token' ? 'modalities tracked' : `${row.billing} billing`,
  };
}

function formatModalityList(list: readonly string[]): string {
  return list.join(' + ');
}

/** `/zh/` 中文主概览页（与 `/` 英文主站通过 hreflang 互指）。 */
export function renderZhOverviewPage(snap: SeoSnapshot): string {
  const faq = [
    {
      q: 'Norm 是什么？和传统 AI 中转站有什么区别？',
      a: `Norm 是运行在单个 Cloudflare Worker + D1 上的开源、零留存（ZDR）P2P AI 模型交易所与个人托管网关。区别于传统黑盒中转站：Norm 对 Token 费用 0% 平台抽成（100% 直达上游提供方），Gas 仅按 1.0× Cloudflare 实际执行成本计费（300 nUSD 起步，稳态直通基础 ${formatInt(snap.gas.steadyPassthroughNanos)} nUSD），不存储任何请求体、响应体或明文密钥，且线上运行的源码与前端构建哈希公开在 /api/v1/attestation 接受任何人本地复算核验。`,
    },
    {
      q: '我只想托管自己的 ChatGPT 订阅或 API Key 自用，可以不对外公开吗？',
      a: '完全可以。添加上游提供商后，所有型号默认私有、绝不公开上架，仅归本人使用；且调用自有上游时永远拥有最高路由优先级，自转自的 Gas 费用由站点垫付且不设额度，你可以用一把 sk-norm-… 消费密钥在 Claude Code、Codex CLI、OpenAI/Anthropic/Gemini SDK 与多台设备间统一调用。',
    },
    {
      q: 'P2P 公开市场如何定价与防止高价成交？',
      a: `所有可公开上架的模型均以受监督的 catalog/models.json（当前收录 ${snap.catalogCount} 条规格）中的官方指导价为锚点。卖方按官方价倍率 price_rate_bps（范围 0–10,000 bps，最高不超过 100% 官方价）挂牌报价；买方可为每个模型设定 BUY LIMIT 最高成交价倍率并配置个人可信主机白名单，路由自动匹配白名单内最便宜的卖单，超出限价直接返回 409 拒绝。`,
    },
    {
      q: '如何注册账号与充值提现？',
      a: '无需注册、邮箱、密码或 Cookie。打开 https://norm.ntnl.io 浏览器本地即生成 Ed25519 密钥对（兼容 Solana id.json），公钥即账号地址。资金通过不可升级的 Base 主网 USDC 金库（BaseVault）与四链同址充值路由（Base / Arbitrum / OP / Polygon）结算，支持交易所直充与无审批随时提现，全站储备匿名公开于 /api/v1/funds/reserve。',
    },
    {
      q: '支持哪些模型协议与编程工具？',
      a: `支持 OpenAI Chat Completions (/v1/chat/completions)、OpenAI Responses (/v1/responses)、Anthropic Messages (/v1/messages) 与 Google Gemini (/v1/models/{model}:generateContent) 四大原生方言双向互译，并覆盖图像生成、语音转写/合成与联网搜索，原生接入 OpenAI / Anthropic / Gemini SDK、Claude Code、Codex CLI 等工具，无需专有 SDK 或自定义请求头。`,
    },
  ];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      breadcrumbSchema([
        { name: 'Norm', url: `${SITE_URL}/` },
        { name: '中文概览', url: `${SITE_URL}/zh/` },
      ]),
      {
        '@type': 'SoftwareApplication',
        name: 'Norm',
        alternateName: ['Norm AI Relay', 'Norm P2P 模型市场', 'NormAI Next'],
        url: `${SITE_URL}/zh/`,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Web, Cloudflare Workers',
        inLanguage: 'zh-CN',
        isAccessibleForFree: true,
        description:
          '可验证的 P2P AI 模型交易市场与个人订阅/API Key 托管网关：0% Token 抽成、BUY LIMIT 限价撮合、四大原生协议互通、零留存（ZDR）与可复现构建。',
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
          description: 'Token 0% 平台抽成，Gas 按 1.0× Cloudflare 成本价计费，自有上游自用 Gas 由站点垫付。',
        },
        publisher: { '@id': `${SITE_URL}/#organization` },
      },
      {
        '@type': 'FAQPage',
        inLanguage: 'zh-CN',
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
    <p class="eyebrow mono">大模型 · 联网搜索 · 多模态 API · P2P 交易市场</p>
    <h1>年轻人的第一个 API 网关。</h1>
    <p class="lead">
      免买服务器、免注册账号。60 秒把你手里的订阅、大模型与联网搜索、图像、语音等付费 API 变成统一网关——支持四方言互通、Claude Code / Codex 与 Agent 硬预算帽，也能通过 <code>BUY LIMIT</code> 零抽成买卖闲置额度。开源零留存（ZDR），单个 Cloudflare Worker + D1，构建哈希公开可复算。
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/#/market">进入实时盘口 →</a>
      <a class="btn btn-outline" href="/#/providers">配置个人托管网关</a>
      <a class="btn btn-outline" href="/models/">查看 ${snap.catalogCount} 条模型与官价</a>
    </div>
    <div class="metrics">
      <div class="metric"><div class="metric-val">0%</div><div class="metric-lbl">平台 Token 抽成（100% 直达卖方）</div></div>
      <div class="metric"><div class="metric-val">0</div><div class="metric-lbl">对话内容与明文密钥留存（ZDR）</div></div>
      <div class="metric"><div class="metric-val">${snap.dialects.length} → ${snap.protocols.length}</div><div class="metric-lbl">原生方言双向互译 / 上游协议契约</div></div>
      <div class="metric"><div class="metric-val">${formatInt(snap.gas.steadyPassthroughNanos)} nUSD</div><div class="metric-lbl">稳态直通基础 Gas（1.0× 成本价）</div></div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <p class="eyebrow mono">01 · 双模式引擎</p>
    <h2>既是 P2P 模型交易市场，也是你的个人订阅托管网关</h2>
    <p class="lead">同一套浏览器本地 Ed25519 身份、同一把 <code>sk-norm-…</code> 消费密钥，两条轨道清晰隔离、并行工作。</p>
    <div class="grid-2">
      <article class="card">
        <span class="pill pill-solid mono">MODE A · P2P 公开市场</span>
        <h3 style="margin-top:14px;">按官方价折扣挂单撮合，BUY LIMIT 控价</h3>
        <p>卖方将闲置 API 额度或订阅按型号独立上架，自由设置不高于 100% 官方指导价的倍率；买方用个人白名单圈定可信主机并设 BUY LIMIT，系统自动路由至最便宜的可信卖单。</p>
        <ul>
          <li>公开基准：${snap.catalogCount} 条受监督型号规格，${snap.pricedCount} 条含可复核官方参考价</li>
          <li>买方保护：超出 BUY LIMIT 倍率直接返回 409，绝不高价成交</li>
          <li>链上结算：Base / Arbitrum / OP / Polygon 四链同址原生 USDC 充值与无审批提现</li>
        </ul>
      </article>
      <article class="card card-muted">
        <span class="pill mono">MODE B · 个人托管网关（默认私有）</span>
        <h3 style="margin-top:14px;">统一管理个人订阅与多把 API Key，只给自己用</h3>
        <p>接入你的 ChatGPT 订阅（OAuth PKCE）、GitHub Copilot（Device Flow）、OpenAI、Anthropic、Gemini、DeepSeek、Qwen 或任意兼容上游，默认不上架、不共享，仅本人可用。</p>
        <ul>
          <li>统一入口：一把 <code>sk-norm-…</code> 接入 Claude Code、Codex CLI 与全部主流 SDK</li>
          <li>协议互通：4 种原生方言自动桥接（含流式输出与跨协议工具调用）</li>
          <li>成本透明：自有上游永远优先路由，自转自 Gas 费由站点垫付不设上限</li>
        </ul>
      </article>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <p class="eyebrow mono">02 · 架构与接入</p>
    <h2>双轨密钥隔离，零改代码接入现有 SDK</h2>
    <div class="grid-2">
      <div class="card">
        <h3>管理身份 · <code>/api/v1/*</code></h3>
        <p>浏览器本地生成 Ed25519 密钥对（兼容 Solana <code>id.json</code>），逐请求签名 + ${snap.wrangler.signatureWindowSeconds} 秒时间窗。无注册、无邮箱、无密码、无 Cookie，且无法在 <code>/v1/*</code> 发起消费。</p>
      </div>
      <div class="card">
        <h3>消费凭据 · <code>/v1/*</code></h3>
        <p>标准 <code>sk-norm-…</code> API Key（D1 仅存 SHA-256 哈希），直接作为 <code>Authorization: Bearer</code>、<code>x-api-key</code> 或 <code>x-goog-api-key</code> 使用，无法修改任何账户或上游配置。</p>
      </div>
    </div>
    <pre><code># OpenAI SDK / Codex CLI / curl
curl ${SITE_URL}/v1/chat/completions \\
  -H "Authorization: Bearer sk-norm-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello Norm"}]}'

# Claude Code / Anthropic SDK
export ANTHROPIC_BASE_URL=${SITE_URL}
export ANTHROPIC_API_KEY=sk-norm-…
claude</code></pre>
    <p style="margin-top:14px;">
      深入阅读：<a href="/docs/">完整 API 与 12 协议文档</a> ·
      <a href="/models/">全部 ${snap.catalogCount} 条模型与官方价目</a> ·
      <a href="/pricing/">动态 Gas 操作码明细</a> ·
      <a href="/security/">零留存安全边界与不可升级金库</a>
    </p>
  </div>
</section>

<section class="section" style="border-bottom:none;">
  <div class="wrap">
    <p class="eyebrow mono">03 · 常见问题</p>
    <h2>关于 Norm 的关键问题</h2>
    <div class="faq-list">
      ${faq
        .map(
          (item) => `<details class="faq" open>
        <summary>${esc(item.q)}</summary>
        <p>${esc(item.a)}</p>
      </details>`,
        )
        .join('\n')}
    </div>
  </div>
</section>`;

  return renderStaticPage({
    lang: 'zh-CN',
    canonicalPath: '/zh/',
    title: 'Norm · 可验证的 P2P AI 模型市场与个人托管网关',
    description:
      '开源、零留存（ZDR）的 P2P AI 模型交易所与个人订阅/API Key 托管网关。单个 Cloudflare Worker + D1，0% Token 抽成，BUY LIMIT 限价撮合，四大原生协议互通，支持 Base 原生 USDC 出入金与构建哈希公开复算。',
    alternates: [
      { hreflang: 'en', href: `${SITE_URL}/` },
      { hreflang: 'zh-CN', href: `${SITE_URL}/zh/` },
      { hreflang: 'x-default', href: `${SITE_URL}/` },
    ],
    jsonLd,
    activeNav: 'zh',
    bodyHtml,
  });
}

/** `/models/` 模型目录与官方参考价专题页。 */
export function renderModelsPage(snap: SeoSnapshot): string {
  const vendorChips = snap.vendors
    .map(
      (v) =>
        `<button type="button" class="chip-btn" data-vendor="${esc(v.slug)}">${esc(v.labelEn)} (${v.total})</button>`,
    )
    .join('\n');

  const rowsHtml = snap.models
    .map((row) => {
      const price = formatRowPrice(row);
      const searchText = `${row.match} ${row.vendor} ${row.vendorLabelEn} ${row.billing} ${row.input.join(' ')} ${row.output.join(' ')}`.toLowerCase();
      return `<tr data-vendor="${esc(row.vendor)}" data-q="${esc(searchText)}">
        <td class="mono" style="font-weight:500;">${esc(row.match)}</td>
        <td>${esc(row.vendorLabelEn)}</td>
        <td><span class="pill mono">${esc(row.billing)}</span></td>
        <td class="mono" style="font-size:12.5px;">${esc(formatModalityList(row.input))} → ${esc(formatModalityList(row.output))}</td>
        <td class="num">
          <div class="mono" style="font-weight:500;">${esc(price.main)}</div>
          <div style="font-size:12px;color:var(--muted-fg);">${esc(price.detail)}</div>
        </td>
        <td class="mono" style="font-size:12px;white-space:nowrap;">
          <a href="${esc(row.source)}" target="_blank" rel="noreferrer">${esc(row.checkedAt)} ↗</a>
        </td>
      </tr>`;
    })
    .join('\n');

  const topPricedForSchema = snap.models.filter((m) => m.tokenPrice).slice(0, 30);

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      breadcrumbSchema([
        { name: 'Norm', url: `${SITE_URL}/` },
        { name: 'Model Catalog & Official Pricing', url: `${SITE_URL}/models/` },
      ]),
      {
        '@type': 'Dataset',
        name: `Norm Verified AI Model Catalog (v${snap.catalogVersion})`,
        description: `Supervised, version-controlled catalog of ${snap.catalogCount} AI model specifications (${snap.pricedCount} with verified official retail pricing) across OpenAI, Anthropic, Google Gemini, DeepSeek, Qwen, GLM, xAI Grok, Kimi, Doubao, MiniMax, Mistral, and Meta Llama. Published with SHA-256 verification at ${SITE_URL}/api/v1/model-catalog.`,
        url: `${SITE_URL}/models/`,
        version: String(snap.catalogVersion),
        dateModified: snap.catalogUpdatedAt,
        creator: { '@id': `${SITE_URL}/#organization` },
        distribution: [
          {
            '@type': 'DataDownload',
            encodingFormat: 'application/json',
            contentUrl: `${SITE_URL}/api/v1/model-catalog`,
          },
          {
            '@type': 'DataDownload',
            encodingFormat: 'application/json',
            contentUrl: `${SITE_URL}/api/v1/market`,
          },
        ],
      },
      {
        '@type': 'ItemList',
        name: 'Priced AI Models Supported on Norm',
        numberOfItems: topPricedForSchema.length,
        itemListElement: topPricedForSchema.map((m, idx) => ({
          '@type': 'ListItem',
          position: idx + 1,
          name: `${m.match} (${m.vendorLabelEn}) — $${m.tokenPrice!.input}/M input, $${m.tokenPrice!.output}/M output`,
        })),
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / Models &amp; Official Pricing</p>
    <p class="eyebrow mono">SUPERVISED MODEL SPECIFICATION · v${snap.catalogVersion} · UPDATED ${esc(snap.catalogUpdatedAt)}</p>
    <h1>AI Model Catalog &amp; Official Reference Pricing</h1>
    <p class="lead">
      Every public listing on the Norm P2P exchange is anchored to <code>catalog/models.json</code> — a version-controlled specification reviewed in git and hashed into the live build attestation. Sellers may list models at any rate from <code>0%</code> up to <code>100%</code> of these official retail benchmarks (<code>price_rate_bps ≤ 10000</code>).
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/#/market">Open Live Order Book →</a>
      <a class="btn btn-outline" href="/api/v1/model-catalog">JSON API (/api/v1/model-catalog)</a>
      <a class="btn btn-outline" href="/api/v1/market">Live Market Quotes (/api/v1/market)</a>
    </div>
    <div class="metrics">
      <div class="metric"><div class="metric-val">${snap.catalogCount}</div><div class="metric-lbl">Cataloged Model Prefixes</div></div>
      <div class="metric"><div class="metric-val">${snap.pricedCount}</div><div class="metric-lbl">Models with Official Price Anchors</div></div>
      <div class="metric"><div class="metric-val">${snap.vendors.filter((v) => v.slug !== 'unknown').length}</div><div class="metric-lbl">AI Vendors Covered</div></div>
      <div class="metric"><div class="metric-val mono" style="font-size:18px;padding-top:6px;">${esc(snap.catalogSha256.slice(0, 12))}</div><div class="metric-lbl">Catalog SHA-256 Prefix</div></div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>Browse All ${snap.catalogCount} Model Specifications</h2>
    <p class="lead">Longest prefix matching applies (e.g. <code>gpt-5.4-mini</code> beats <code>gpt-5.4</code>; vendor namespaces like <code>openai/gpt-5.4-mini</code> are stripped automatically). Click any source date to verify against the vendor's published pricing page.</p>

    <div class="filter-bar">
      <input id="model-q" class="filter-input" type="search" placeholder="Filter by model, vendor, or modality (e.g. claude, gpt-5, gemini, deepseek, audio)…" aria-label="Filter models" />
      <span id="model-count" class="mono" style="font-size:13px;color:var(--muted-fg);">${snap.catalogCount} / ${snap.catalogCount} models</span>
    </div>
    <div class="vendor-chips" id="vendor-chips">
      <button type="button" class="chip-btn active" data-vendor="all">All (${snap.catalogCount})</button>
      ${vendorChips}
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Model Prefix</th>
            <th>Vendor</th>
            <th>Billing</th>
            <th>Modalities (In → Out)</th>
            <th class="num">Official Retail Anchor</th>
            <th>Verified Source</th>
          </tr>
        </thead>
        <tbody id="model-tbody">
          ${rowsHtml}
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section" style="border-bottom:none;">
  <div class="wrap">
    <h2>How Public P2P Settlement Uses This Catalog</h2>
    <div class="grid-3">
      <div class="card">
        <h3>1. Official Anchor Formula</h3>
        <p>Public asks quote in basis points (<code>100 bps = 1%</code>) capped at <code>${formatInt(snap.maxPriceRateBps)} bps</code> (100% retail): <code>settled = price_rate_bps × official_price / 10000</code>.</p>
      </div>
      <div class="card">
        <h3>2. Zero Platform Token Cut</h3>
        <p>100% of the settled token fee credits directly to the upstream provider's <code>earn_nanos</code>. Norm never marks up tokens or hides exchange spreads.</p>
      </div>
      <div class="card">
        <h3>3. Live Depth &amp; BUY LIMIT</h3>
        <p>Query <a href="/api/v1/market"><code>GET /api/v1/market</code></a> for real-time asks, seller depth, and best discount per model, then configure your personal BUY LIMIT in the <a href="/#/market">Order Book</a>.</p>
      </div>
    </div>
  </div>
</section>`;

  const inlineScript = `
(function(){
  var q = document.getElementById('model-q');
  var chips = document.getElementById('vendor-chips');
  var rows = Array.prototype.slice.call(document.querySelectorAll('#model-tbody tr'));
  var count = document.getElementById('model-count');
  var vendor = 'all';
  function apply(){
    var term = (q.value || '').trim().toLowerCase();
    var shown = 0;
    for (var i = 0; i < rows.length; i++){
      var r = rows[i];
      var okV = vendor === 'all' || r.getAttribute('data-vendor') === vendor;
      var okQ = !term || (r.getAttribute('data-q') || '').indexOf(term) !== -1;
      var show = okV && okQ;
      r.style.display = show ? '' : 'none';
      if (show) shown++;
    }
    count.textContent = shown + ' / ' + rows.length + ' models';
  }
  q.addEventListener('input', apply);
  chips.addEventListener('click', function(e){
    var btn = e.target.closest('button[data-vendor]');
    if (!btn) return;
    vendor = btn.getAttribute('data-vendor') || 'all';
    chips.querySelectorAll('button').forEach(function(b){ b.classList.toggle('active', b === btn); });
    apply();
  });
})();`.trim();

  return renderStaticPage({
    lang: 'en',
    canonicalPath: '/models/',
    title: `AI Model Catalog & Official Pricing (${snap.catalogCount} Models) · Norm`,
    description: `Verified catalog of ${snap.catalogCount} AI model specifications and ${snap.pricedCount} official retail price anchors across OpenAI GPT, Anthropic Claude, Google Gemini, DeepSeek, Qwen, GLM, xAI Grok, and more. Anchors Norm's 0%-markup P2P AI model market.`,
    jsonLd,
    activeNav: 'models',
    bodyHtml,
    inlineScript,
  });
}

/** `/pricing/` 动态 Gas 与全量计费规则专题页。 */
export function renderPricingPage(snap: SeoSnapshot): string {
  const { gas } = snap;
  const faq = [
    {
      q: 'What is a nano-USD (nUSD) and why does Norm meter in integers?',
      a: '1 nano-USD equals $0.000000001 (10^-9 USD), so 1,000,000,000 nUSD = $1.00. Because a single Cloudflare Worker execution or short AI completion costs fractions of a thousandth of a cent, integer nano-USD prevents rounding bias and floating-point drift on every single request.',
    },
    {
      q: 'How much does Norm charge when I call my own private API key or subscription?',
      a: 'Token billing goes directly to your upstream vendor (Norm records self-transfer at true value so your ledger reflects real spend, while net token balance impact is $0). Gas for calling your own private upstreams is fronted by Norm with no per-account cap.',
    },
    {
      q: 'How much does Norm charge on public P2P market requests?',
      a: `Norm takes 0% markup on tokens — 100% of the settled token fee transfers to the seller. You pay only 1.0× Cloudflare execution cost as dynamic Gas (e.g., ${formatInt(gas.marketTransferNanos)} nUSD ≈ ${formatNanosAsUsd(gas.marketTransferNanos)} for a steady passthrough market call including the cross-user token credit write, plus ${formatInt(gas.schedule.cpu_per_kb)} nUSD per KB of output volume).`,
    },
    {
      q: 'What happens when a request fails or my balance is too low?',
      a: `Failed calls pay only the Gas actually consumed along the execution path — never token fees. For public market calls, balances below ${formatInt(gas.minBalanceNanos)} nUSD (${formatNanosAsUsd(gas.minBalanceNanos)}) are rejected immediately with HTTP 402 before any D1 write or upstream call.`,
    },
  ];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      breadcrumbSchema([
        { name: 'Norm', url: `${SITE_URL}/` },
        { name: 'Pricing & Dynamic Gas', url: `${SITE_URL}/pricing/` },
      ]),
      {
        '@type': 'WebPage',
        name: 'Norm Pricing & Dynamic Gas Schedule',
        url: `${SITE_URL}/pricing/`,
        description:
          'Complete 1.0× Cloudflare cost dynamic Gas schedule, 0% token markup settlement formula, DeepSeek time-tiered tariffs, and audio/image unit pricing.',
      },
      {
        '@type': 'FAQPage',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a },
        })),
      },
    ],
  };

  const gasRows = [
    ['Entry · Worker invocation', 'worker_invocation', 'Cloudflare Workers Paid ($0.30 / 1M requests)', `${formatInt(gas.schedule.worker_invocation)}`],
    ['Entry · Error log amortization', 'log_event', 'invocation_logs disabled; reserves for rare console.error logs', `${formatInt(gas.schedule.log_event)}`],
    ['Entry · Reserved D1 reads', 'd1_reads', `5 point-lookup rows × ${gas.schedule.d1_row_read} nUSD ($0.001 / 1M rows); dynamic queries metered from meta.rows_read`, `${formatInt(gas.schedule.d1_reads)}`],
    ['Forward · Base CPU quota', 'cpu_base', 'Calibrated to live CF CPU telemetry; charged only when forwarding to upstream', `+${formatInt(gas.schedule.cpu_base)}`],
    ['Forward · Output volume CPU', 'cpu_per_kb', 'Proportional to outbound tokens (output_tokens × 4B), rounded up per KB', `+${formatInt(gas.schedule.cpu_per_kb)} / KB`],
    ['Forward · Cross-dialect bridge', 'cpu_bridge', 'Canonical translation between OpenAI / Responses / Anthropic / Gemini (0 on passthrough)', `+${formatInt(gas.schedule.cpu_bridge)}`],
    ['Forward · SSE stream parsing', 'cpu_stream', 'Streaming frame inspection & usage sniffing (0 on non-streaming)', `+${formatInt(gas.schedule.cpu_stream)}`],
    ['State · Consumer daily touch', 'consumer_touch', 'UPDATE consumers.last_used_at throttled once per UTC day (0 on repeat calls same day)', `+0 or +${formatInt(gas.consumerTouchNanos)}`],
    ['State · Session affinity write', 'affinity_upsert', 'WITHOUT ROWID table (0 secondary indexes = 1 row write); 0 on 7-day cache hit', `+0 or +${formatInt(gas.affinityUpsertNanos)}`],
    ['Settle · Debit + Request row', 'settle', `2 D1 row writes × ${formatInt(gas.schedule.d1_row_write)} nUSD ($1.00 / 1M writes)`, `+${formatInt(gas.d1Writes.settle * gas.schedule.d1_row_write)}`],
    ['Settle · Analytics Engine', 'ae_write', '1 Workers Analytics Engine data point ($0.25 / 1M points)', `+${formatInt(gas.schedule.ae_write)}`],
    ['Settle · P2P token transfer', 'token_transfer', 'Extra UPDATE principals.earn_nanos for seller on public market calls (0 on own upstream)', `+0 or +${formatInt(gas.tokenTransferNanos)}`],
  ];

  const typicalPaths = [
    ['Own upstream · Same-dialect passthrough · Non-stream (steady)', `${gas.entryBaseNanos} + ${gas.forwardBaseNanos} + ${gas.settleNanos}`, gas.steadyPassthroughNanos, 'Gas fronted by Norm'],
    ['Own upstream · Same-dialect passthrough · Streaming (steady)', `${formatInt(gas.steadyPassthroughNanos)} + ${gas.schedule.cpu_stream}`, gas.steadyStreamNanos, 'Gas fronted by Norm'],
    ['Own upstream · Cross-dialect bridge · Non-stream (steady)', `${formatInt(gas.steadyPassthroughNanos)} + ${gas.schedule.cpu_bridge}`, gas.steadyBridgeNanos, 'Gas fronted by Norm'],
    ['Own upstream · Cross-dialect bridge · Streaming (steady)', `${formatInt(gas.steadyPassthroughNanos)} + ${gas.schedule.cpu_bridge} + ${gas.schedule.cpu_stream}`, gas.steadyBridgeStreamNanos, 'Gas fronted by Norm'],
    ['P2P market / pool · Same-dialect passthrough · Non-stream (steady)', `${formatInt(gas.steadyPassthroughNanos)} + ${formatInt(gas.tokenTransferNanos)}`, gas.marketTransferNanos, '0% token markup'],
    ['Worst single attempt (bridge + stream + daily touch + affinity write)', `${formatInt(gas.steadyBridgeStreamNanos)} + 1,000 + 1,000`, gas.worstSingleAttemptNanos, `Covered by ${formatInt(gas.minBalanceNanos)} nUSD gate`],
  ] as const;

  const deepseekRows = snap.deepseek.tariffs
    .map(
      (t) => `<tr>
        <td class="mono">${esc(t.match)}</td>
        <td class="num mono">${esc(t.peakInputUsd)} / ${esc(t.peakCachedUsd)} / ${esc(t.peakOutputUsd)}</td>
        <td class="num mono">${esc(t.offPeakInputUsd)} / ${esc(t.offPeakCachedUsd)} / ${esc(t.offPeakOutputUsd)}</td>
      </tr>`,
    )
    .join('\n');

  const imageRows = snap.imageRates
    .map(
      (r) => `<tr>
        <td class="mono">${esc(r.match)}</td>
        <td class="num mono">${esc(formatNanosAsUsd(r.nanos.low))}</td>
        <td class="num mono">${esc(formatNanosAsUsd(r.nanos.medium))}</td>
        <td class="num mono">${esc(formatNanosAsUsd(r.nanos.high))}</td>
      </tr>`,
    )
    .join('\n');

  const audioRows = snap.audioRates
    .map((r) => {
      const rateText =
        r.unit === 'token'
          ? `${formatNanosAsUsd(r.input)} in / ${formatNanosAsUsd(r.output)} out (per 1M tokens)`
          : `${formatNanosAsUsd(r.nanos)} / ${r.unit}`;
      return `<tr>
        <td class="mono">${esc(r.match)}</td>
        <td><span class="pill mono">${esc(r.unit)}</span></td>
        <td class="num mono">${esc(rateText)}</td>
      </tr>`;
    })
    .join('\n');

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / Pricing &amp; Dynamic Gas</p>
    <p class="eyebrow mono">TRANSPARENT ECONOMICS · 0% TOKEN MARKUP · 1.0× COST GAS</p>
    <h1>Dynamic Gas &amp; Settlement Pricing</h1>
    <p class="lead">
      Norm separates execution cost from model value: <code>fee = gas + token</code>. Token fees transfer 100% directly between buyer and upstream provider with 0% platform cut. Dynamic Gas starts at <code>${formatInt(gas.schedule.worker_invocation)} nUSD</code> and meters only the exact Cloudflare compute, D1 rows, and Analytics Engine points consumed — hardcoded in <code>src/gas.ts</code> and verified by the build hash.
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/#/market">Check Live Market Discounts →</a>
      <a class="btn btn-outline" href="/api/v1/pricing">Live Pricing JSON (/api/v1/pricing)</a>
      <a class="btn btn-outline" href="/models/">All ${snap.catalogCount} Model Anchors</a>
    </div>
    <div class="metrics">
      <div class="metric"><div class="metric-val">0%</div><div class="metric-lbl">Platform Token Cut (Margin = ${gas.marginBps} bps)</div></div>
      <div class="metric"><div class="metric-val">${formatInt(gas.schedule.worker_invocation)} nUSD</div><div class="metric-lbl">Worker Invocation Floor</div></div>
      <div class="metric"><div class="metric-val">${formatInt(gas.steadyPassthroughNanos)} nUSD</div><div class="metric-lbl">Steady Passthrough Base (${formatNanosAsUsd(gas.steadyPassthroughNanos)})</div></div>
      <div class="metric"><div class="metric-val">${formatInt(gas.minBalanceNanos)} nUSD</div><div class="metric-lbl">Market 402 Safety Threshold (${formatNanosAsUsd(gas.minBalanceNanos)})</div></div>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>1. Dynamic Gas Opcode Schedule (<code>src/gas.ts</code>)</h2>
    <p class="lead">Every number maps directly to Cloudflare Workers Paid, D1, and Analytics Engine list pricing with <code>GAS_MARGIN_BPS = ${gas.marginBps}</code> (1.0× cost). Static pages and read-only API calls never trigger D1 writes.</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Stage</th>
            <th>Opcode</th>
            <th>Cloudflare Basis / Metering Rule</th>
            <th class="num">nUSD / Op</th>
          </tr>
        </thead>
        <tbody>
          ${gasRows
            .map(
              ([stage, op, basis, val]) => `<tr>
            <td style="font-weight:500;">${esc(stage)}</td>
            <td class="mono">${esc(op)}</td>
            <td style="color:var(--muted-fg);">${esc(basis)}</td>
            <td class="num mono">${esc(val)}</td>
          </tr>`,
            )
            .join('\n')}
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>2. Typical Request Gas Breakdown</h2>
    <p class="lead">Output volume CPU adds <code>+${formatInt(gas.schedule.cpu_per_kb)} nUSD / KB</code> (output tokens × 4 bytes). Requests rejected at the entry gate pay only the <code>${gas.entryBaseNanos} nUSD</code> entry floor — never inference CPU or token fees.</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Execution Path</th>
            <th>Formula (nUSD)</th>
            <th class="num">Base Gas (nUSD)</th>
            <th class="num">Approx. USD</th>
            <th>Notes</th>
          </tr>
        </thead>
        <tbody>
          ${typicalPaths
            .map(
              ([label, formula, nanos, note]) => `<tr>
            <td style="font-weight:500;">${esc(label)}</td>
            <td class="mono" style="font-size:12.5px;">${esc(formula)}</td>
            <td class="num mono" style="font-weight:600;">${formatInt(nanos)}</td>
            <td class="num mono">${esc(formatNanosAsUsd(nanos))}</td>
            <td style="color:var(--muted-fg);">${esc(note)}</td>
          </tr>`,
            )
            .join('\n')}
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>3. Protocol-Native &amp; Multimodal Tariffs</h2>
    <div class="grid-2">
      <div>
        <h3>DeepSeek Time-Tiered Pricing (<code>deepseek</code> protocol)</h3>
        <p style="color:var(--muted-fg);font-size:14.5px;">
          Peak windows: UTC ${esc(snap.deepseek.peakWindowsUtc.join(', '))} on weekdays (Mon–Fri, excluding statutory holidays). All other times bill at 50% off-peak automatically. DeepSeek Search API bills <code>${esc(snap.deepseek.searchCallUsd)}</code> per successful call (${formatInt(snap.deepseek.searchCallNanos)} nUSD).
        </p>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Model Prefix</th>
                <th class="num">Peak (In / Cache / Out)</th>
                <th class="num">Off-Peak (In / Cache / Out)</th>
              </tr>
            </thead>
            <tbody>${deepseekRows}</tbody>
          </table>
        </div>
      </div>

      <div>
        <h3>Image Generation (per 1024×1024 image)</h3>
        <p style="color:var(--muted-fg);font-size:14.5px;">
          Billed per generated image by quality tier and scaled proportionally by pixel count (clamped 0.25×–4×). Public listings apply <code>price_rate_bps</code> directly to the per-image anchor.
        </p>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Model Prefix</th>
                <th class="num">Low</th>
                <th class="num">Medium</th>
                <th class="num">High</th>
              </tr>
            </thead>
            <tbody>${imageRows}</tbody>
          </table>
        </div>
      </div>
    </div>

    <h3 style="margin-top:32px;">Audio Transcription &amp; Speech Synthesis</h3>
    <p style="color:var(--muted-fg);font-size:14.5px;">No fallback price exists for unpriced audio models — unrecognized models are rejected upfront (<code>audio_model_unpriced</code>) rather than guessed.</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Model Prefix</th>
            <th>Unit</th>
            <th class="num">Official Anchor Rate</th>
          </tr>
        </thead>
        <tbody>${audioRows}</tbody>
      </table>
    </div>
  </div>
</section>

<section class="section" style="border-bottom:none;">
  <div class="wrap">
    <h2>Pricing FAQ</h2>
    <div class="faq-list">
      ${faq
        .map(
          (item) => `<details class="faq" open>
        <summary>${esc(item.q)}</summary>
        <p>${esc(item.a)}</p>
      </details>`,
        )
        .join('\n')}
    </div>
  </div>
</section>`;

  return renderStaticPage({
    lang: 'en',
    canonicalPath: '/pricing/',
    title: 'Pricing & Dynamic Gas (0% Token Markup, 1.0× Cost) · Norm',
    description: `Complete transparent pricing for Norm: 0% platform markup on AI tokens, dynamic Gas starting at ${gas.schedule.worker_invocation} nUSD (${formatInt(gas.steadyPassthroughNanos)} nUSD steady passthrough base at 1.0× Cloudflare cost), free Gas fronting for personal BYOK upstreams, plus DeepSeek time-tiered, image, and audio schedules.`,
    jsonLd,
    activeNav: 'pricing',
    bodyHtml,
  });
}

/** `/docs/` API、协议与 SDK 快速接入文档页。 */
export function renderDocsPage(snap: SeoSnapshot): string {
  const dialectEntries = [
    { path: 'POST /v1/chat/completions', dialect: 'openai-chat' },
    { path: 'POST /v1/responses', dialect: 'openai-responses' },
    { path: 'POST /v1/messages', dialect: 'anthropic-messages' },
    { path: 'POST /v1/models/{model}:generateContent', dialect: 'google-gemini' },
  ];

  const protocolRows = snap.protocols
    .map((p) => {
      const caps = [
        p.oauth ? `OAuth (${p.oauth_flow ?? 'flow'})` : 'API Key',
        p.stream_only ? 'stream-only' : 'stream + sync',
        p.image ? 'images' : null,
        p.audio.length ? `audio:${p.audio.join('/')}` : null,
        p.embedding ? 'embeddings' : null,
        p.search ? 'web-search' : null,
      ]
        .filter(Boolean)
        .join(' · ');
      return `<tr>
        <td class="mono" style="font-weight:500;">${esc(p.protocol)}</td>
        <td class="mono">${esc(p.dialect)}</td>
        <td class="mono" style="font-size:12.5px;">${p.base_url ? esc(p.base_url) : 'User-defined base_url'}</td>
        <td style="font-size:13px;color:var(--muted-fg);">${esc(caps)}</td>
      </tr>`;
    })
    .join('\n');

  const publicEndpoints = [
    ['GET', '/api/v1/market', 'Live P2P order book: tradable models, ask depth, best price_rate_bps discounts, and host list (60s cache).'],
    ['GET', '/api/v1/model-catalog', `Supervised catalog/models.json (${snap.catalogCount} entries) with normalized SHA-256 and ETag.`],
    ['GET', '/api/v1/pricing', 'Full token rates, DeepSeek time-tiered windows, audio/image unit schedules, and dynamic Gas opcodes.'],
    ['GET', '/api/v1/protocols', `All ${snap.protocols.length} upstream protocol profiles, fixed base URLs, OAuth flows, and multimodal capabilities.`],
    ['GET', '/api/v1/base-urls', 'Objective aggregate view of upstream hostnames serving the network (without platform bias).'],
    ['GET', '/api/v1/stats', 'Site-wide principal count, enabled providers, request volume, and aggregate Gas/Token counters.'],
    ['GET', '/api/v1/attestation', 'Live commit, build timestamp, source_sha256, assets_sha256, GitHub Actions run URL, and ZDR policy codes (no-store).'],
    ['GET', '/api/v1/funds/reserve', 'Public on-chain reserve audit: BaseVault & BaseVaultDepositRouter addresses, live Base USDC balance, user positive balances, and gas conservation.'],
    ['GET', '/api/v1/funds/cctp-quote', 'Real-time Circle CCTP v2 cross-chain withdrawal fee quote across Arbitrum, OP, Polygon, Ethereum, and Avalanche.'],
    ['GET', '/api/v1/health', 'Liveness probe returning service version and Unix timestamp.'],
  ];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      breadcrumbSchema([
        { name: 'Norm', url: `${SITE_URL}/` },
        { name: 'API & SDK Docs', url: `${SITE_URL}/docs/` },
      ]),
      {
        '@type': 'TechArticle',
        headline: 'Norm API & SDK Documentation — OpenAI, Anthropic, Gemini & CLI Integration',
        description:
          'How to call AI models through Norm using standard OpenAI, Anthropic, and Google Gemini SDKs, Claude Code, Codex CLI, 4-dialect bridging, 12 upstream protocols, and dual-plane Ed25519 / Bearer token authentication.',
        url: `${SITE_URL}/docs/`,
        author: { '@id': `${SITE_URL}/#organization` },
        publisher: { '@id': `${SITE_URL}/#organization` },
      },
      {
        '@type': 'HowTo',
        name: 'Connect OpenAI, Anthropic, Gemini SDKs or Claude Code to Norm',
        step: [
          {
            '@type': 'HowToStep',
            name: 'Generate your local Ed25519 identity',
            text: 'Visit https://norm.ntnl.io — an Ed25519 keypair is generated locally in your browser with zero signup or email required.',
          },
          {
            '@type': 'HowToStep',
            name: 'Choose P2P Market or Personal BYOK Gateway',
            text: 'Either whitelist trusted hosts and set BUY LIMIT caps in the Order Book (funding with native USDC), or add your own private API key / ChatGPT OAuth / GitHub Copilot upstream (unlisted by default).',
          },
          {
            '@type': 'HowToStep',
            name: 'Mint a consumer API key (sk-norm-…)',
            text: 'Create an sk-norm-… consumer token in the Console. Norm stores only its SHA-256 hash; it can call /v1/* inference endpoints but cannot modify account configuration.',
          },
          {
            '@type': 'HowToStep',
            name: 'Point your existing SDK or CLI at https://norm.ntnl.io',
            text: 'Use Authorization: Bearer, x-api-key, or x-goog-api-key with zero proprietary headers or SDK changes.',
          },
        ],
      },
    ],
  };

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / API &amp; SDK Documentation</p>
    <p class="eyebrow mono">ONE ENDPOINT · 4 NATIVE DIALECTS · ${snap.protocols.length} UPSTREAM PROTOCOLS</p>
    <h1>API Reference &amp; SDK Quickstart</h1>
    <p class="lead">
      Drop Norm into any OpenAI, Anthropic, or Google Gemini SDK — plus Claude Code, Codex CLI, Cursor, or custom agents — with a single <code>sk-norm-…</code> API key and zero proprietary headers. Management (<code>/api/v1/*</code>) and inference (<code>/v1/*</code>) are strictly isolated.
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/#/consumers">Create Consumer Key →</a>
      <a class="btn btn-outline" href="/llms-full.txt">Download Full AI Spec (llms-full.txt)</a>
      <a class="btn btn-outline" href="${REPO_URL}/blob/main/docs/api.md" target="_blank" rel="noreferrer">Full API Spec on GitHub</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>1. Drop-In SDK &amp; CLI Quickstart</h2>
    <div class="grid-2">
      <div class="card">
        <h3>OpenAI SDK / Codex CLI / curl</h3>
        <pre><code>curl ${SITE_URL}/v1/chat/completions \\
  -H "Authorization: Bearer sk-norm-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"Hello"}]}'</code></pre>
      </div>
      <div class="card">
        <h3>OpenAI Responses API</h3>
        <pre><code>curl ${SITE_URL}/v1/responses \\
  -H "Authorization: Bearer sk-norm-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-5.4-mini","input":"Summarize zero data retention."}'</code></pre>
      </div>
      <div class="card">
        <h3>Anthropic SDK &amp; Claude Code</h3>
        <pre><code>export ANTHROPIC_BASE_URL=${SITE_URL}
export ANTHROPIC_API_KEY=sk-norm-…
claude

# Or direct curl to /v1/messages:
curl ${SITE_URL}/v1/messages \\
  -H "x-api-key: sk-norm-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":128,"messages":[{"role":"user","content":"Hi"}]}'</code></pre>
      </div>
      <div class="card">
        <h3>Google Gemini SDK</h3>
        <pre><code>curl "${SITE_URL}/v1/models/gemini-2.5-flash:generateContent" \\
  -H "x-goog-api-key: sk-norm-…" \\
  -H "Content-Type: application/json" \\
  -d '{"contents":[{"role":"user","parts":[{"text":"Hello"}]}]}'</code></pre>
      </div>
    </div>

    <div class="card" style="margin-top:20px;">
      <h3>Multimodal &amp; Request Receipt Endpoints (same <code>sk-norm-…</code> key)</h3>
      <pre><code>POST ${SITE_URL}/v1/embeddings              # Vector embeddings (OpenAI / Gemini)
POST ${SITE_URL}/v1/images/generations      # Image generation (per-image quality pricing)
POST ${SITE_URL}/v1/audio/transcriptions    # Speech-to-text (per-second duration pricing)
POST ${SITE_URL}/v1/audio/speech            # Text-to-speech (per-character or token pricing)
POST ${SITE_URL}/v1/web-search              # Upstream web search (DeepSeek / OpenAI Search)
GET  ${SITE_URL}/v1/models                  # List available models (0 D1 writes, free)
GET  ${SITE_URL}/v1/requests/{request_id}   # Exact nano-USD gas + token receipt for any call</code></pre>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>2. Four-Dialect Passthrough &amp; Canonical Bridge Matrix</h2>
    <p class="lead">Matching entry and upstream dialects pass through byte-for-byte with zero field loss. Cross-dialect requests translate through one canonical intermediate layer — preserving streaming SSE, reasoning traces, and tool calls — so adding a vendor protocol never creates an N×N adapter matrix.</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Client Entry Endpoint</th>
            ${snap.dialects.map((d) => `<th class="mono" style="text-align:center;">${esc(d)}</th>`).join('')}
          </tr>
        </thead>
        <tbody>
          ${dialectEntries
            .map(
              (entry) => `<tr>
            <td class="mono">${esc(entry.path)}</td>
            ${snap.dialects
              .map((d) =>
                d === entry.dialect
                  ? `<td style="text-align:center;"><span class="pill pill-solid">Passthrough</span></td>`
                  : `<td style="text-align:center;"><span class="pill">Canonical Bridge</span></td>`,
              )
              .join('')}
          </tr>`,
            )
            .join('\n')}
        </tbody>
      </table>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>3. All ${snap.protocols.length} Upstream Protocol Profiles</h2>
    <p class="lead">Each upstream protocol declares a wire dialect plus vendor contract (fixed base URL, OAuth flow, multimodal flags) with zero duplicated translation code.</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Protocol</th>
            <th>Wire Dialect</th>
            <th>Base URL Contract</th>
            <th>Auth &amp; Capabilities</th>
          </tr>
        </thead>
        <tbody>${protocolRows}</tbody>
      </table>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>4. Dual-Plane Identity &amp; Routing Guarantees</h2>
    <div class="grid-2">
      <div class="card">
        <h3>Management Plane (<code>/api/v1/*</code>)</h3>
        <p>Authenticated exclusively by per-request Ed25519 signatures (<code>X-Norm-Address</code>, <code>X-Norm-Timestamp</code>, <code>X-Norm-Signature</code>) over <code>"norm-v1\\n" + METHOD + "\\n" + PATH + "\\n" + timestamp + "\\n" + sha256hex(body)</code> within a ±${snap.wrangler.signatureWindowSeconds}s window. Never accepted on <code>/v1/*</code>.</p>
      </div>
      <div class="card">
        <h3>Session Affinity &amp; Routing Order</h3>
        <p>Your own private upstreams always route first. If none serves the model, Norm matches the cheapest ask within your trusted-host whitelist and BUY LIMIT. Pass <code>thread-id</code> or <code>session-id</code> to pin a conversation to the same upstream for up to ${Math.round(snap.wrangler.affinityTtlSeconds / 86400)} days to preserve upstream prompt caches.</p>
      </div>
    </div>
  </div>
</section>

<section class="section" style="border-bottom:none;">
  <div class="wrap">
    <h2>5. Anonymous Public Read-Only APIs</h2>
    <p class="lead">All verification, market depth, catalog, pricing, and reserve endpoints require no authentication and return clean JSON for audits, dashboards, and AI agents.</p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Method</th>
            <th>Endpoint</th>
            <th>Description</th>
          </tr>
        </thead>
        <tbody>
          ${publicEndpoints
            .map(
              ([m, path, desc]) => `<tr>
            <td class="mono">${esc(m)}</td>
            <td class="mono"><a href="${esc(path)}">${esc(path)}</a></td>
            <td style="color:var(--muted-fg);">${esc(desc)}</td>
          </tr>`,
            )
            .join('\n')}
        </tbody>
      </table>
    </div>
  </div>
</section>`;

  return renderStaticPage({
    lang: 'en',
    canonicalPath: '/docs/',
    title: 'API & SDK Quickstart (OpenAI, Anthropic, Gemini, Claude Code) · Norm',
    description: `Connect OpenAI, Anthropic, and Google Gemini SDKs, Claude Code, and Codex CLI to Norm with one sk-norm-… key. Covers 4-dialect passthrough/bridge matrix, ${snap.protocols.length} upstream protocols, Ed25519 vs Bearer isolation, and anonymous public APIs.`,
    ogType: 'article',
    jsonLd,
    activeNav: 'docs',
    bodyHtml,
  });
}

/** `/security/` 零留存、可复现构建与不可升级金库安全专题页。 */
export function renderSecurityPage(snap: SeoSnapshot): string {
  const { wrangler } = snap;
  const faq = [
    {
      q: 'How can I verify what code is actually running at https://norm.ntnl.io?',
      a: 'Clone https://github.com/No-Trade-No-Life/norm, run `pnpm install && pnpm build && pnpm attest`, and compare the resulting `source_sha256` and `assets_sha256` byte-for-byte with https://norm.ntnl.io/api/v1/attestation. Pricing, dynamic Gas schedules, and catalog/models.json are all inside the hashed tree.',
    },
    {
      q: 'Does Norm store my prompts, completions, or plaintext upstream API keys?',
      a: 'No. Prompts, responses, and unsealed upstream keys exist only in Worker memory during request forwarding and are never logged or written to D1. D1 stores only AES-256-GCM encrypted upstream keys (AAD bound to address|providerId), SHA-256 hashes of sk-norm-… consumer tokens, and minimal billing counters.',
    },
    {
      q: 'Is BaseVault upgradeable or controlled by an admin key?',
      a: 'BaseVault has no owner, guardian, pause, setSigner, adminWithdraw, or upgrade proxy; USDC, SIGNER, and SWEEPER_INIT_CODE_HASH are immutable constructor parameters. However, Norm explicitly documents that WITHDRAW_SIGNER_KEY (the immutable SIGNER signing EIP-712 withdrawal vouchers) is a trust exception at the same trust tier as NORM_MASTER_KEY — mitigated by keeping the contract minimal, publishing real-time reserve audits at /api/v1/funds/reserve, and encouraging small on-demand balances.',
    },
    {
      q: 'Which blockchains are supported for USDC deposits and withdrawals?',
      a: 'Every user receives a deterministic CREATE2 deposit address shared identically across Base, Arbitrum, Optimism, and Polygon via BaseVaultDepositRouter (so cross-chain deposit mistakes are eliminated and exchange withdrawals work directly without signing). Cross-chain deposits sweep back to the unified Base BaseVault via 0-fee Circle CCTP v2 Standard; withdrawals support Base direct and multi-chain EVM via BaseVaultCctpRouter.',
    },
  ];

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      orgSchemaNode(),
      breadcrumbSchema([
        { name: 'Norm', url: `${SITE_URL}/` },
        { name: 'Security, ZDR & Vault', url: `${SITE_URL}/security/` },
      ]),
      {
        '@type': 'TechArticle',
        headline: 'Norm Security Architecture: Zero Data Retention, Reproducible Builds & Immutable Base USDC Vault',
        url: `${SITE_URL}/security/`,
        description:
          'Explicit security model for Norm: what is defended, what is not defended, how to independently verify live source/asset SHA-256 hashes, and Base mainnet immutable BaseVault contract addresses.',
        author: { '@id': `${SITE_URL}/#organization` },
      },
      {
        '@type': 'FAQPage',
        mainEntity: faq.map((item) => ({
          '@type': 'Question',
          name: item.q,
          acceptedAnswer: { '@type': 'Answer', text: item.a },
        })),
      },
    ],
  };

  const contracts = [
    ['BaseVault (immutable USDC vault)', wrangler.baseVaultAddress, 'No owner, no guardian, no pause, no proxy upgrade. CREATE2 sweeping + EIP-712 vouchers only.'],
    ['BaseVaultDepositRouter (4-chain unified deposit)', wrangler.depositRouterAddress, 'Same deterministic 0x address across Base, Arbitrum, Optimism, and Polygon; 0-fee CCTP v2 Standard sweep to Base.'],
    ['BaseVaultCctpRouter (CCTP v2 withdrawals)', wrangler.baseCctpRouterAddress, 'Permissionless single-tx cross-chain native USDC withdrawals via Circle CCTP v2 Forwarding.'],
    ['Base Native USDC', wrangler.baseUsdcAddress, `Chain ID ${wrangler.baseChainId} (Base Mainnet).`],
    ['Voucher SIGNER (immutable)', wrangler.baseWithdrawSignerAddress, 'Explicit trust exception — signs perpetual EIP-712 withdrawal vouchers; same trust tier as NORM_MASTER_KEY.'],
  ];

  const bodyHtml = `
<section class="hero">
  <div class="wrap">
    <p class="crumbs"><a href="/">Norm</a> / Security, ZDR &amp; On-Chain Vault</p>
    <p class="eyebrow mono">ZERO DATA RETENTION · REPRODUCIBLE BUILDS · IMMUTABLE BASE VAULT</p>
    <h1>Verifiable Security &amp; Explicit Trust Boundaries</h1>
    <p class="lead">
      Norm replaces vague "trust us" privacy promises with verifiable code, deterministic build hashes, and explicit threat boundaries — stating both what the architecture defends against and what remains outside the proof.
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="/#/attestation">Inspect Live Build Attestation →</a>
      <a class="btn btn-outline" href="/api/v1/attestation">Raw /api/v1/attestation</a>
      <a class="btn btn-outline" href="/api/v1/funds/reserve">Live Reserve Audit (/api/v1/funds/reserve)</a>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>1. Recompute the Live Production Build Yourself</h2>
    <p class="lead">Every deployment publishes <code>source_sha256</code> (all files under <code>src/</code>) and <code>assets_sha256</code> (all files under <code>dist/</code>) at <a href="/api/v1/attestation"><code>/api/v1/attestation</code></a> alongside the exact GitHub commit and Actions workflow run URL.</p>
    <pre><code>git clone ${REPO_URL} && cd norm
pnpm install --frozen-lockfile
pnpm build && pnpm attest
# Compare output source_sha256 &amp; assets_sha256 byte-for-byte with:
curl -s ${SITE_URL}/api/v1/attestation</code></pre>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>2. Threat Model: Defended vs. Not Defended</h2>
    <div class="grid-2">
      <article class="card">
        <span class="pill pill-solid mono">DEFENDED</span>
        <ul style="margin-top:14px;">
          <li><strong>Zero Data Retention (ZDR):</strong> Request bodies, responses, and unsealed keys stay strictly in Worker memory — never written to D1 or logs (<code>policy.logs = no-bodies</code>, <code>policy.storage = billing-fields-only</code>).</li>
          <li><strong>Database Dumps:</strong> Upstream API keys are sealed at rest with AES-256-GCM (AAD bound to <code>address|providerId</code>) and consumer tokens are stored only as SHA-256 hashes.</li>
          <li><strong>Session Hijacking &amp; Replay:</strong> Management uses per-request Ed25519 signatures with a ±${wrangler.signatureWindowSeconds}s window — zero passwords, cookies, or server sessions.</li>
          <li><strong>Destination Tampering:</strong> Upstream <code>base_url</code> is pinned in D1; client override headers are ignored, and public-pool routing strictly obeys your personal trusted-host whitelist.</li>
          <li><strong>Silent Code or Price Changes:</strong> Pricing tables, Gas opcodes, and model specs are committed in git and hashed into <code>source_sha256</code>.</li>
        </ul>
      </article>
      <article class="card card-muted">
        <span class="pill mono">NOT DEFENDED (EXPLICIT EXCEPTIONS)</span>
        <ul style="margin-top:14px;">
          <li><strong>Master Key + D1 Compromise:</strong> Because forwarding requires unsealing keys in memory, whoever controls both <code>NORM_MASTER_KEY</code> and the D1 database can decrypt stored upstream keys.</li>
          <li><strong>Managed Runtime Boundary:</strong> Cloudflare Workers' managed execution environment itself sits outside self-attestation.</li>
          <li><strong><code>WITHDRAW_SIGNER_KEY</code> Exception:</strong> Due to the impossible trilemma between micro-billing off-chain, zero-friction Bearer UX, and pure trustless custody, the immutable voucher <code>SIGNER</code> holds the same trust tier as <code>NORM_MASTER_KEY</code>. Norm mitigates exposure through minimal immutable contracts, public reserve accounting, and recommending small on-demand balances.</li>
          <li><strong>Hostname vs. Cryptographic Vendor Proof:</strong> Personal whitelists filter public pool providers by exact hostname, not a cryptographic proof of vendor identity.</li>
        </ul>
      </article>
    </div>
  </div>
</section>

<section class="section">
  <div class="wrap">
    <h2>3. On-Chain Base USDC Vault &amp; Unified EVM Deposit Contracts</h2>
    <p class="lead">
      Enabled deposit rails: <code>${esc(wrangler.depositEnabledRails.join(', '))}</code>. No 24/7 chain-scanning daemon is required — deposits reconcile via a monotonic <code>depositState</code> watermeter (<code>totalDeposited + unsweptBalance</code>) in a single <code>eth_call</code>.
    </p>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Contract / Role</th>
            <th>Address (Base Mainnet)</th>
            <th>Properties</th>
          </tr>
        </thead>
        <tbody>
          ${contracts
            .map(
              ([name, addr, note]) => `<tr>
            <td style="font-weight:500;">${esc(name)}</td>
            <td class="mono" style="font-size:12.5px;"><a href="${esc(wrangler.explorerUrl)}/address/${esc(addr)}" target="_blank" rel="noreferrer">${esc(addr)} ↗</a></td>
            <td style="color:var(--muted-fg);">${esc(note)}</td>
          </tr>`,
            )
            .join('\n')}
        </tbody>
      </table>
    </div>
    <pre><code># Public Gas Conservation Equation (verifiable at ${SITE_URL}/api/v1/funds/reserve):
Withdrawable Site Gas = (Total Deposits − User Withdrawals) − Sum(Positive User Balances) − Withdrawn Site Gas</code></pre>
  </div>
</section>

<section class="section" style="border-bottom:none;">
  <div class="wrap">
    <h2>Security &amp; Vault FAQ</h2>
    <div class="faq-list">
      ${faq
        .map(
          (item) => `<details class="faq" open>
        <summary>${esc(item.q)}</summary>
        <p>${esc(item.a)}</p>
      </details>`,
        )
        .join('\n')}
    </div>
  </div>
</section>`;

  return renderStaticPage({
    lang: 'en',
    canonicalPath: '/security/',
    title: 'Security, Zero Data Retention & Immutable Base USDC Vault · Norm',
    description:
      'Norm verifiable security architecture: zero data retention (ZDR), byte-for-byte reproducible Cloudflare Worker builds (/api/v1/attestation), AES-256-GCM key sealing, Ed25519 identity, explicit threat boundaries, and immutable Base mainnet USDC BaseVault contracts.',
    ogType: 'article',
    jsonLd,
    activeNav: 'security',
    bodyHtml,
  });
}
