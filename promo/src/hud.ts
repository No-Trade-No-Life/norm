import type { ProjectedAnchor } from './scene/engine';
import {
  ACTS,
  BEATS,
  DURATION,
  activeActAt,
  activeCueAt,
  clamp01,
  envelope,
  smootherstep,
  type Lang,
} from './timeline';

export interface HudController {
  setLang(lang: Lang): void;
  update(t: number, anchors: readonly ProjectedAnchor[]): void;
}

const HASH_HEX = '0123456789abcdef';
const VERIFIED_SOURCE_SHA = 'e4f8a291c07d4b3e9a521f80d3c6e1b4927a05d8f3c1e2a74b6890d1f4a2c8e3';
const VERIFIED_RESERVE_TX = '0x94c1a8e27f03b5d6c812e4f9a3d7b019c2e8a4f1';

function deterministicHash(finalHash: string, progress: number, seedOffset: number): string {
  const locked = Math.floor(clamp01(progress) * 14);
  let out = '';
  for (let i = 0; i < 14; i++) {
    if (i < locked) {
      out += finalHash[i];
    } else {
      const idx = Math.floor(Math.abs(Math.sin(i * 19.7 + seedOffset * 13.3)) * 16) % 16;
      out += HASH_HEX[idx];
    }
  }
  return out;
}

function formatTimecode(t: number): string {
  const sec = Math.max(0, Math.min(DURATION, t));
  const whole = Math.floor(sec);
  const cs = Math.floor((sec - whole) * 100);
  const mm = String(Math.floor(whole / 60)).padStart(2, '0');
  const ss = String(whole % 60).padStart(2, '0');
  const ff = String(cs).padStart(2, '0');
  return `${mm}:${ss}.${ff}`;
}

interface CopyBundle {
  topBrand: string;
  chaosEyebrow: string;
  chaosTitle: string;
  revealEyebrow: string;
  revealTitle: string;
  revealSub: string;
  revealStats: Array<{ val: string; label: string }>;
  allApisEyebrow: string;
  allApisTitle: string;
  subsEyebrow: string;
  subsTitle: string;
  subsBadge: string;
  capsEyebrow: string;
  capsTitle: string;
  dialectsEyebrow: string;
  dialectsTitle: string;
  dialectsBadge: string;
  marketEyebrow: string;
  marketTitleA: string;
  marketTitleB: string;
  zdrEyebrow: string;
  zdrTitle: string;
  attestEyebrow: string;
  attestTitle: string;
  attestScanning: string;
  attestVerified: string;
  finaleZh: string;
  finaleEn: string;
  finaleMeta: string;
}

const COPY: Record<Lang, CopyBundle> = {
  zh: {
    topBrand: 'NORM · AI API GATEWAY FOR EVERYONE',
    chaosEyebrow: 'THE .ENV NIGHTMARE',
    chaosTitle: '十几个 Key，五套 SDK，还要自建网关？',
    revealEyebrow: '免服务器 · 免注册 · 60 秒上手',
    revealTitle: '年轻人的第一个 API 网关。',
    revealSub: 'AI API Gateway for everyone.  大模型 · 联网搜索 · 多模态 API · P2P 交易市场',
    revealStats: [
      { val: '60s', label: '免服务器开跑' },
      { val: 'All', label: '付费 AI API 通吃' },
      { val: '$Cap', label: '子钥匙硬预算帽' },
      { val: '0%', label: 'P2P Token 抽成' },
    ],
    allApisEyebrow: '02 · NOT JUST AN LLM WRAPPER',
    allApisTitle: '一把钥匙，接管所有付费 AI API。',
    subsEyebrow: '03 · MODE B · PRIVATE BY DEFAULT',
    subsTitle: '吃灰订阅，直接变身标准 API。',
    subsBadge: '默认私有不上架 · 自用 GAS 站点请客',
    capsEyebrow: '04 · PER-KEY HARD SPEND CAP',
    capsTitle: '放手跑 Agent，再也不怕刷爆账单。',
    dialectsEyebrow: '05 · CANONICAL DIALECT PRISM',
    dialectsTitle: '四大方言互通，换模型不改一行代码。',
    dialectsBadge: '4 + 4 ≠ 4 × N  ·  同协议原始字节直通',
    marketEyebrow: '06 · MODE A · 0% MARKUP P2P EXCHANGE',
    marketTitleA: '用不完一键上架，不够用限价捡漏。',
    marketTitleB: '0% Token 抽成，只收 1.0× 云成本 Gas。',
    zdrEyebrow: '07 · ZERO DATA RETENTION',
    zdrTitle: '过眼即空，对话零留存。',
    attestEyebrow: 'NO ADMINS · NO VOUCHERS · OPEN SOURCE',
    attestTitle: '源码与链上资金，人人可复算。',
    attestScanning: 'VERIFYING',
    attestVerified: 'VERIFIED',
    finaleZh: '年轻人的第一个 API 网关。',
    finaleEn: 'AI API Gateway for everyone.',
    finaleMeta: 'norm.ntnl.io  ·  OPEN SOURCE  ·  CLOUDFLARE WORKER + BASE USDC',
  },
  en: {
    topBrand: 'NORM · AI API GATEWAY FOR EVERYONE',
    chaosEyebrow: 'THE .ENV NIGHTMARE',
    chaosTitle: 'A dozen keys, five SDKs, and another YAML server?',
    revealEyebrow: 'NO SERVERS · NO SIGNUP · READY IN 60S',
    revealTitle: 'AI API Gateway for everyone.',
    revealSub: 'LLMs · Web Search · Image · Audio · 0% Markup P2P Exchange',
    revealStats: [
      { val: '60s', label: 'Zero-server start' },
      { val: 'All', label: 'Paid AI APIs' },
      { val: '$Cap', label: 'Hard spend caps' },
      { val: '0%', label: 'Token markup' },
    ],
    allApisEyebrow: '02 · NOT JUST AN LLM WRAPPER',
    allApisTitle: 'One key for every paid AI API.',
    subsEyebrow: '03 · MODE B · PRIVATE BY DEFAULT',
    subsTitle: 'Turn idle subscriptions into standard APIs.',
    subsBadge: 'PRIVATE BY DEFAULT · PERSONAL GAS ON THE HOUSE',
    capsEyebrow: '04 · PER-KEY HARD SPEND CAP',
    capsTitle: 'Unleash agents. Never blow your bill.',
    dialectsEyebrow: '05 · CANONICAL DIALECT PRISM',
    dialectsTitle: 'Four native dialects. Zero code changes.',
    dialectsBadge: '4 + 4 ≠ 4 × N  ·  RAW BYTES ON MATCH',
    marketEyebrow: '06 · MODE A · 0% MARKUP P2P EXCHANGE',
    marketTitleA: 'Sell spare quota. Buy below retail.',
    marketTitleB: '0% token markup. 1.0× cloud-cost gas.',
    zdrEyebrow: '07 · ZERO DATA RETENTION',
    zdrTitle: 'Zero chat logs stored. Ever.',
    attestEyebrow: 'NO ADMINS · NO VOUCHERS · OPEN SOURCE',
    attestTitle: 'Verifiable builds & on-chain reserves.',
    attestScanning: 'VERIFYING',
    attestVerified: 'VERIFIED',
    finaleZh: '年轻人的第一个 API 网关。',
    finaleEn: 'AI API Gateway for everyone.',
    finaleMeta: 'norm.ntnl.io  ·  OPEN SOURCE  ·  CLOUDFLARE WORKER + BASE USDC',
  },
};

function applyLayer(el: HTMLElement, opacity: number, translateY = 0): void {
  if (opacity <= 0.004) {
    el.style.opacity = '0';
    el.style.visibility = 'hidden';
  } else {
    el.style.visibility = 'visible';
    el.style.opacity = opacity.toFixed(3);
    el.style.transform = `translate3d(0, ${translateY.toFixed(1)}px, 0)`;
  }
}

export function createHud(root: HTMLElement, initialLang: Lang): HudController {
  let lang: Lang = initialLang;
  let c = COPY[lang];

  root.innerHTML = `
    <div class="hud-chrome" data-el="chrome">
      <div class="hud-corner hud-tl">
        <svg class="hud-logo" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="8.2" fill="none" stroke="currentColor" stroke-width="3.2" />
        </svg>
        <span class="mono" data-bind="topBrand"></span>
      </div>
      <div class="hud-corner hud-tr mono">
        <span data-el="actIndex">01</span>
        <span class="hud-sep">/</span>
        <span>07</span>
        <span class="hud-sep">·</span>
        <span data-el="actLabel"></span>
        <span class="hud-sep">|</span>
        <span data-el="timecode">00:00.00</span>
      </div>
      <div class="hud-progress-track">
        <div class="hud-progress-fill" data-el="progress"></div>
      </div>
    </div>

    <!-- Act 01-A: Chaos Header -->
    <section class="act-layer act-top-center" data-el="act1a">
      <div class="eyebrow is-alert mono"><span class="alert-dot"></span><span data-bind="chaosEyebrow"></span></div>
      <h1 class="headline headline-md" data-bind="chaosTitle"></h1>
    </section>

    <!-- Act 01-B: Hero Reveal (Young people's first API gateway) -->
    <section class="act-layer act-hero-lower" data-el="act1b">
      <div class="eyebrow mono" data-bind="revealEyebrow"></div>
      <h1 class="headline headline-hero" data-bind="revealTitle"></h1>
      <p class="subline" data-bind="revealSub"></p>
      <div class="stat-strip" data-el="revealStats"></div>
    </section>

    <!-- Act 02: All Paid AI APIs -->
    <section class="act-layer act-top-center" data-el="act2">
      <div class="eyebrow mono" data-bind="allApisEyebrow"></div>
      <h2 class="headline headline-md" data-bind="allApisTitle"></h2>
    </section>

    <!-- Act 03: Subscriptions to Standard API -->
    <section class="act-layer act-top-center" data-el="act3">
      <div class="eyebrow mono" data-bind="subsEyebrow"></div>
      <h2 class="headline headline-md" data-bind="subsTitle"></h2>
      <div class="inline-pill mono" data-bind="subsBadge"></div>
    </section>

    <!-- Act 04: Agent Hard Spend Caps -->
    <section class="act-layer act-top-center" data-el="act4">
      <div class="eyebrow mono" data-bind="capsEyebrow"></div>
      <h2 class="headline headline-md" data-bind="capsTitle"></h2>
    </section>

    <!-- Act 05: 4 Native Dialects -->
    <section class="act-layer act-top-center" data-el="act5">
      <div class="eyebrow mono" data-bind="dialectsEyebrow"></div>
      <h2 class="headline headline-md" data-bind="dialectsTitle"></h2>
      <div class="inline-pill mono" data-bind="dialectsBadge"></div>
    </section>

    <!-- Act 06: 0% Markup P2P Market -->
    <section class="act-layer act-top-center" data-el="act6a">
      <div class="eyebrow mono" data-bind="marketEyebrow"></div>
      <h2 class="headline headline-md" data-bind="marketTitleA"></h2>
    </section>
    <section class="act-layer act-top-center" data-el="act6b">
      <div class="eyebrow mono" data-bind="marketEyebrow"></div>
      <h2 class="headline headline-md" data-bind="marketTitleB"></h2>
    </section>

    <!-- Act 07-A: ZDR Tunnel -->
    <section class="act-layer act-top-center" data-el="act7a">
      <div class="eyebrow mono" data-bind="zdrEyebrow"></div>
      <h2 class="headline headline-md" data-bind="zdrTitle"></h2>
    </section>

    <!-- Act 07-B: Attestation Header + Card -->
    <section class="act-layer act-top-left" data-el="act7b">
      <div class="eyebrow mono" data-bind="attestEyebrow"></div>
      <h2 class="headline headline-md" data-bind="attestTitle"></h2>
    </section>
    <aside class="attest-panel mono" data-el="attestCard">
      <div class="attest-head">
        <span>GET /api/v1/attestation</span>
        <span class="attest-badge" data-el="attestBadge">VERIFYING</span>
      </div>
      <div class="attest-row"><span>ADMINS / VOUCHERS</span><span>NONE (0)</span></div>
      <div class="attest-row"><span>CHAT RETENTION</span><span>0 BYTES (ZDR)</span></div>
      <div class="attest-row"><span>SOURCE SHA-256</span><span data-el="srcHash"></span></div>
      <div class="attest-row"><span>BASE USDC VAULT</span><span data-el="vaultHash"></span></div>
    </aside>

    <!-- Act 07-C: Finale Hero Lockup -->
    <div class="finale-ring-wordmark" data-anchor="finale_center">Norm</div>
    <section class="act-layer act-finale-lockup" data-el="finale">
      <div class="finale-tagline-zh" data-bind="finaleZh"></div>
      <div class="finale-tagline-en" data-bind="finaleEn"></div>
      <div class="finale-meta mono" data-bind="finaleMeta"></div>
    </section>

    <!-- 3D-Projected Spatial Tags -->
    <div class="spatial-node mono is-chaos" data-anchor="chaos_1"><span class="spatial-dot"></span>OPENAI_API_KEY</div>
    <div class="spatial-node mono is-chaos" data-anchor="chaos_2"><span class="spatial-dot"></span>ANTHROPIC_API_KEY</div>
    <div class="spatial-node mono is-chaos" data-anchor="chaos_3"><span class="spatial-dot"></span>SEARCH_API_KEY</div>
    <div class="spatial-node mono is-alert-node" data-anchor="chaos_4"><span class="spatial-dot is-alert-dot"></span>AGENT SPIKE · $412.80!</div>
    <div class="spatial-node mono is-chaos" data-anchor="chaos_5"><span class="spatial-dot"></span>YAML_GATEWAY · $20/mo</div>
    <div class="spatial-node mono is-chaos" data-anchor="chaos_6"><span class="spatial-dot"></span>ChatGPT Plus (idle)</div>

    <div class="spatial-node align-right mono is-bright-node" data-anchor="api_key_in"><span class="spatial-dot"></span>sk-norm-… · /v1</div>
    <div class="spatial-node align-left mono" data-anchor="api_llm"><span class="spatial-dot"></span>LLMs · GPT / Claude / Gemini / DeepSeek</div>
    <div class="spatial-node align-left mono" data-anchor="api_search"><span class="spatial-dot"></span>Web Search · 联网搜索 API</div>
    <div class="spatial-node align-left mono" data-anchor="api_image"><span class="spatial-dot"></span>Image Gen · 图像生成</div>
    <div class="spatial-node align-left mono" data-anchor="api_audio"><span class="spatial-dot"></span>Audio · 语音转写 &amp; 合成</div>

    <div class="spatial-card mono" data-anchor="sub_chatgpt">
      <div class="spatial-card-title">ChatGPT Plus · OAuth</div>
      <div class="spatial-card-sub">Mode B · Private Rail</div>
    </div>
    <div class="spatial-card mono" data-anchor="sub_copilot">
      <div class="spatial-card-title">GitHub Copilot · Device Flow</div>
      <div class="spatial-card-sub">Mode B · Private Rail</div>
    </div>
    <div class="spatial-node align-left mono is-bright-node" data-anchor="tool_claude"><span class="spatial-dot"></span>Claude Code</div>
    <div class="spatial-node align-left mono is-bright-node" data-anchor="tool_cursor"><span class="spatial-dot"></span>Cursor</div>
    <div class="spatial-node align-left mono is-bright-node" data-anchor="tool_agents"><span class="spatial-dot"></span>Your Agents</div>

    <div class="spatial-pillar-tag mono" data-anchor="cap_agent2">Agent #2 · $10.00 CAP&#10;OK · 32% USED</div>
    <div class="spatial-pillar-tag mono is-bright" data-anchor="cap_hero" data-el="capHeroTag">Agent #1 · $5.00 CAP&#10;$0.40 / $5.00</div>
    <div class="spatial-pillar-tag mono" data-anchor="cap_bot3">Bot #3 · $2.00 CAP&#10;OK · 24% USED</div>

    <div class="spatial-node align-right mono" data-anchor="dial_l_0"><span class="spatial-dot"></span>OpenAI Chat</div>
    <div class="spatial-node align-right mono" data-anchor="dial_l_1"><span class="spatial-dot"></span>OpenAI Responses</div>
    <div class="spatial-node align-right mono" data-anchor="dial_l_2"><span class="spatial-dot"></span>Anthropic Messages</div>
    <div class="spatial-node align-right mono" data-anchor="dial_l_3"><span class="spatial-dot"></span>Google Gemini</div>

    <div class="spatial-node align-left mono" data-anchor="dial_r_0"><span class="spatial-dot"></span>api.openai.com</div>
    <div class="spatial-node align-left mono" data-anchor="dial_r_1"><span class="spatial-dot"></span>api.anthropic.com</div>
    <div class="spatial-node align-left mono" data-anchor="dial_r_2"><span class="spatial-dot"></span>googleapis.com</div>
    <div class="spatial-node align-left mono" data-anchor="dial_r_3"><span class="spatial-dot"></span>api.deepseek.com</div>
    <div class="spatial-node align-left mono" data-anchor="dial_r_4"><span class="spatial-dot"></span>Custom / Local</div>

    <div class="spatial-node align-right mono" data-anchor="mkt_s_0"><span class="spatial-rate">0.72×</span>OpenAI · List</div>
    <div class="spatial-node align-right mono" data-anchor="mkt_s_1"><span class="spatial-rate">0.80×</span>Claude · List</div>
    <div class="spatial-node align-right mono" data-anchor="mkt_s_2"><span class="spatial-rate">0.85×</span>Search · List</div>

    <div class="spatial-node align-left mono is-bright-node" data-anchor="mkt_d_0"><span class="spatial-dot"></span>BUY LIMIT ≤ 0.80×</div>
    <div class="spatial-node align-left mono is-bright-node" data-anchor="mkt_d_1"><span class="spatial-dot"></span>HOST WHITELIST</div>
    <div class="spatial-node align-left mono is-bright-node" data-anchor="mkt_d_2"><span class="spatial-dot"></span>100% P2P SETTLE</div>

    <div class="spatial-pillar-tag mono" data-anchor="cmp_left">商业中转 / Typical Relays&#10;5%–30% 隐性加价</div>
    <div class="spatial-pillar-tag mono is-bright" data-anchor="cmp_right">Norm P2P Market&#10;0% Token 抽成 · 1.0× 云成本 Gas</div>

    <!-- Bilingual Subtitle Dock (always bottom-center, zero overlap with headlines) -->
    <div class="subtitle-dock" data-el="subDock">
      <div class="subtitle-zh" data-el="subZh"></div>
      <div class="subtitle-en" data-el="subEn"></div>
    </div>
  `;

  const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
  const chrome = q<HTMLElement>('[data-el="chrome"]');
  const actIndexEl = q<HTMLElement>('[data-el="actIndex"]');
  const actLabelEl = q<HTMLElement>('[data-el="actLabel"]');
  const timecodeEl = q<HTMLElement>('[data-el="timecode"]');
  const progressEl = q<HTMLElement>('[data-el="progress"]');

  const act1a = q<HTMLElement>('[data-el="act1a"]');
  const act1b = q<HTMLElement>('[data-el="act1b"]');
  const revealStatsEl = q<HTMLElement>('[data-el="revealStats"]');
  const act2 = q<HTMLElement>('[data-el="act2"]');
  const act3 = q<HTMLElement>('[data-el="act3"]');
  const act4 = q<HTMLElement>('[data-el="act4"]');
  const act5 = q<HTMLElement>('[data-el="act5"]');
  const act6a = q<HTMLElement>('[data-el="act6a"]');
  const act6b = q<HTMLElement>('[data-el="act6b"]');
  const act7a = q<HTMLElement>('[data-el="act7a"]');
  const act7b = q<HTMLElement>('[data-el="act7b"]');
  const attestCard = q<HTMLElement>('[data-el="attestCard"]');
  const attestBadge = q<HTMLElement>('[data-el="attestBadge"]');
  const srcHashEl = q<HTMLElement>('[data-el="srcHash"]');
  const vaultHashEl = q<HTMLElement>('[data-el="vaultHash"]');
  const finaleEl = q<HTMLElement>('[data-el="finale"]');
  const capHeroTag = q<HTMLElement>('[data-el="capHeroTag"]');

  const subDock = q<HTMLElement>('[data-el="subDock"]');
  const subZh = q<HTMLElement>('[data-el="subZh"]');
  const subEn = q<HTMLElement>('[data-el="subEn"]');

  const anchorEls = new Map<string, HTMLElement>();
  root.querySelectorAll<HTMLElement>('[data-anchor]').forEach((el) => {
    const id = el.dataset.anchor;
    if (id) anchorEls.set(id, el);
  });

  const applyCopy = (): void => {
    c = COPY[lang];
    root.querySelectorAll<HTMLElement>('[data-bind]').forEach((el) => {
      const key = el.dataset.bind as keyof CopyBundle | undefined;
      if (key && typeof c[key] === 'string') {
        el.textContent = c[key] as string;
      }
    });
    revealStatsEl.innerHTML = c.revealStats
      .map(
        (s) =>
          `<div class="stat-cell"><span class="stat-val mono">${s.val}</span><span class="stat-label">${s.label}</span></div>`,
      )
      .join('');
  };
  applyCopy();

  return {
    setLang(nextLang: Lang): void {
      lang = nextLang;
      applyCopy();
    },

    update(t: number, anchors: readonly ProjectedAnchor[]): void {
      const act = activeActAt(t);
      const chromeOp = envelope(t, 0.2, DURATION - 0.1, 0.6, 0.8);
      chrome.style.opacity = chromeOp.toFixed(3);
      actIndexEl.textContent = act.index;
      actLabelEl.textContent = act.label[lang];
      timecodeEl.textContent = formatTimecode(t);
      progressEl.style.width = `${(clamp01(t / DURATION) * 100).toFixed(2)}%`;

      // Act 01-A (Chaos) vs Act 01-B (Hero Reveal)
      const op1a = envelope(t, 0.35, BEATS.chaosSlice + 0.15, 0.5, 0.35);
      applyLayer(act1a, op1a, (1 - op1a) * -10);

      const op1b = envelope(t, BEATS.ringReveal + 0.15, ACTS[1].start - 0.1, 0.55, 0.5);
      applyLayer(act1b, op1b, (1 - op1b) * 14);

      // Act 02: All Paid AI APIs
      const op2 = envelope(t, ACTS[1].start + 0.1, ACTS[1].end - 0.1, 0.5, 0.5);
      applyLayer(act2, op2, (1 - op2) * -10);

      // Act 03: Subscriptions
      const op3 = envelope(t, ACTS[2].start + 0.1, ACTS[2].end - 0.1, 0.5, 0.5);
      applyLayer(act3, op3, (1 - op3) * -10);

      // Act 04: Hard Spend Caps + Live Dollar Meter Counter -> 429 CUTOFF!
      const op4 = envelope(t, ACTS[3].start + 0.1, ACTS[3].end - 0.1, 0.5, 0.5);
      applyLayer(act4, op4, (1 - op4) * -10);

      if (t >= ACTS[3].start - 0.2 && t <= ACTS[3].end + 0.3) {
        const slammed = t >= BEATS.capSlam;
        if (slammed) {
          capHeroTag.textContent = '429 BUDGET_EXCEEDED\n$5.00 CAP · INSTANT CUTOFF';
          capHeroTag.classList.add('is-alert-pill');
        } else {
          const surge = smootherstep(ACTS[3].start + 0.6, BEATS.capSlam, t);
          const dollars = (0.4 + surge * 4.6).toFixed(2);
          capHeroTag.textContent = `Agent #1 · $5.00 HARD CAP\n$${dollars} / $5.00`;
          capHeroTag.classList.remove('is-alert-pill');
        }
      }

      // Act 05: Dialects
      const op5 = envelope(t, ACTS[4].start + 0.1, ACTS[4].end - 0.1, 0.5, 0.5);
      applyLayer(act5, op5, (1 - op5) * -10);

      // Act 06: Market (Part A Orderbook, Part B 0% Comparison)
      const op6a = envelope(t, ACTS[5].start + 0.1, BEATS.marketCompare + 0.15, 0.5, 0.45);
      applyLayer(act6a, op6a, (1 - op6a) * -10);

      const op6b = envelope(t, BEATS.marketCompare + 0.05, ACTS[5].end - 0.1, 0.5, 0.5);
      applyLayer(act6b, op6b, (1 - op6b) * -10);

      // Act 07-A: ZDR Tunnel
      const op7a = envelope(t, ACTS[6].start + 0.1, BEATS.zdrEnd, 0.45, 0.45);
      applyLayer(act7a, op7a, (1 - op7a) * -10);

      // Act 07-B: Attestation Scan
      const op7b = envelope(t, BEATS.attestStart + 0.05, BEATS.finaleStart + 0.15, 0.45, 0.5);
      applyLayer(act7b, op7b, (1 - op7b) * -10);
      applyLayer(attestCard, op7b, (1 - op7b) * 12);

      if (op7b > 0.01) {
        const prog = clamp01((t - (BEATS.attestStart + 0.25)) / (BEATS.attestLock - (BEATS.attestStart + 0.25)));
        const verified = t >= BEATS.attestLock;
        srcHashEl.textContent = deterministicHash(VERIFIED_SOURCE_SHA, prog, t * 24) + '…';
        vaultHashEl.textContent = verified ? VERIFIED_RESERVE_TX.slice(0, 14) + '…' : 'AUDITING…';
        attestBadge.textContent = verified ? c.attestVerified : c.attestScanning;
        attestBadge.classList.toggle('is-verified', verified);
      }

      // Act 07-C: Finale Lockup
      const opFin = smootherstep(BEATS.finaleStart + 0.2, BEATS.finaleStart + 1.35, t);
      applyLayer(finaleEl, opFin, (1 - opFin) * 14);

      // Bilingual Subtitle Dock
      const cue = activeCueAt(t);
      if (cue) {
        const subOp = envelope(t, cue.start - 0.08, cue.end + 0.14, 0.14, 0.16);
        subDock.style.opacity = subOp.toFixed(3);
        subDock.style.visibility = subOp > 0.01 ? 'visible' : 'hidden';
        subZh.textContent = cue.zh;
        subEn.textContent = cue.en;
      } else {
        subDock.style.opacity = '0';
        subDock.style.visibility = 'hidden';
      }

      // Position 3D-Projected Spatial Tags
      for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        const el = anchorEls.get(a.id);
        if (!el) continue;
        if (a.opacity <= 0.005) {
          el.style.opacity = '0';
          el.style.visibility = 'hidden';
        } else {
          el.style.visibility = 'visible';
          el.style.opacity = a.opacity.toFixed(3);
          el.style.left = `${a.x.toFixed(1)}px`;
          el.style.top = `${a.y.toFixed(1)}px`;
        }
      }
    },
  };
}
