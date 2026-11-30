import type { ProjectedAnchor } from './scene/engine';
import {
  ACTS,
  DURATION,
  activeActAt,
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
const VERIFIED_ASSETS_SHA = '7b31d9c408e2a6f519d0c4b87e32a15f6c94d0e82a71b5c39f406e18d2a7c5b1';

function deterministicHashDisplay(finalHash: string, progress: number, seedOffset: number): string {
  const locked = Math.floor(clamp01(progress) * 16);
  let out = '';
  for (let i = 0; i < 16; i++) {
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
  act1Eyebrow: string;
  act1Title: string;
  act1Tags: [string, string, string, string];
  act2Eyebrow: string;
  act2Title: string;
  act2Sub: string;
  act2Stats: Array<{ val: string; label: string }>;
  act3Eyebrow: string;
  act3Title: string;
  act3EdTitle: string;
  act3EdSub: string;
  act3TokTitle: string;
  act3TokSub: string;
  act4Eyebrow: string;
  act4Title: string;
  act4Sub: string;
  act4Badge: string;
  act5Eyebrow: string;
  act5Title: string;
  act5Pills: [string, string, string];
  act6aEyebrow: string;
  act6aTitle: string;
  act6aSub: string;
  act6aGas: string;
  act6aToken: string;
  act6bEyebrow: string;
  act6bTitle: string;
  act6bSub: string;
  act6bStatusScanning: string;
  act6bStatusVerified: string;
  act7Tagline: string;
  act7Meta: string;
}

const COPY: Record<Lang, CopyBundle> = {
  zh: {
    topBrand: 'NORM · VERIFIABLE AI RELAY',
    act1Eyebrow: 'TRADITIONAL AI RELAYS',
    act1Title: '黑盒不该承载信任。',
    act1Tags: ['留存对话内容', '黑盒倍率抽成', '上游模型掺水', '常驻运维开销'],
    act2Eyebrow: 'CLOUDFLARE WORKER + D1 · OPEN SOURCE',
    act2Title: '可验证的 AI 中转。',
    act2Sub: '一份开源、零留存、构建哈希与计费规则公开可复算的转发规则。',
    act2Stats: [
      { val: '4', label: '种原生协议' },
      { val: '0', label: '条内容留存' },
      { val: '0%', label: 'Token 抽成' },
      { val: '300', label: 'nUSD Gas 起步' },
    ],
    act3Eyebrow: '01 · IDENTITY ISOLATION',
    act3Title: '钥匙各管一段，\n互不越界。',
    act3EdTitle: '管理身份 · /api/v1/*',
    act3EdSub: 'Ed25519 逐请求签名 · 私钥永不离开浏览器',
    act3TokTitle: '消费凭据 · /v1/*',
    act3TokSub: 'sk-norm-… Token · 仅调模型 · 库中仅存 SHA-256',
    act4Eyebrow: '02 · CANONICAL DIALECT HUB',
    act4Title: '四种原生协议，统一中间层。',
    act4Sub: '同协议原始字节直通 · 跨协议流式与工具调用无损桥接',
    act4Badge: 'COMPLEXITY  4 + 4  ≠  4 × N',
    act5Eyebrow: '03 · ZERO DATA RETENTION',
    act5Title: '过眼即空，不留一字。',
    act5Pills: ['请求 / 响应体 0 留存', 'AES-256-GCM 内存现解现用', 'base_url 钉死入库'],
    act6aEyebrow: '04 · NANO-USD CONSERVATION',
    act6aTitle: 'Token 零抽成，Gas 按成本。',
    act6aSub: 'fee = gas + token · 全站价值严格守恒，按 1.0× Cloudflare 边际成本计费',
    act6aGas: 'GAS · 300 nUSD 起步\n1.0× 实际执行成本',
    act6aToken: 'TOKEN · 100% 直达上游\nNORM 0% 抽成',
    act6bEyebrow: '05 · REPRODUCIBLE ATTESTATION',
    act6bTitle: '眼见为实，逐字节复算。',
    act6bSub: '线上跑的不是一句承诺，而是一份任何人都能本地复算的 SHA-256 构建证明。',
    act6bStatusScanning: 'HASHING BUILD TREE…',
    act6bStatusVerified: 'SHA-256 MATCH · VERIFIED',
    act7Tagline: '可验证的 AI 中转。',
    act7Meta: 'norm.ntnl.io  ·  开源 · 零留存 · 可复算构建',
  },
  en: {
    topBrand: 'NORM · VERIFIABLE AI RELAY',
    act1Eyebrow: 'TRADITIONAL AI RELAYS',
    act1Title: 'Never trust a black box.',
    act1Tags: ['Logged prompts', 'Opaque markups', 'Downgraded models', 'Standing ops overhead'],
    act2Eyebrow: 'CLOUDFLARE WORKER + D1 · OPEN SOURCE',
    act2Title: 'A verifiable AI relay.',
    act2Sub: 'Open source, zero data retention, with publicly reproducible build hashes and billing.',
    act2Stats: [
      { val: '4', label: 'Native Dialects' },
      { val: '0', label: 'Bodies Retained' },
      { val: '0%', label: 'Token Markup' },
      { val: '300', label: 'nUSD Gas Floor' },
    ],
    act3Eyebrow: '01 · IDENTITY ISOLATION',
    act3Title: 'Separate keys for control and spend.',
    act3EdTitle: 'Management · /api/v1/*',
    act3EdSub: 'Ed25519 per-request signatures · Private key stays in browser',
    act3TokTitle: 'Consumption · /v1/*',
    act3TokSub: 'sk-norm-… token · Inference only · Stored as SHA-256',
    act4Eyebrow: '02 · CANONICAL DIALECT HUB',
    act4Title: 'Four native protocols, one canonical hub.',
    act4Sub: 'Byte-for-byte passthrough on match · Lossless streaming & tool-calling bridge',
    act4Badge: 'COMPLEXITY  4 + 4  ≠  4 × N',
    act5Eyebrow: '03 · ZERO DATA RETENTION',
    act5Title: 'Passes cleanly. Retains nothing.',
    act5Pills: ['0 B Body Retention', 'AES-256-GCM Unsealed in Memory', 'Pinned Upstream base_url'],
    act6aEyebrow: '04 · NANO-USD CONSERVATION',
    act6aTitle: '0% token cut. 1.0× cost gas.',
    act6aSub: 'fee = gas + token · Strict value conservation metered at 1.0× Cloudflare cost',
    act6aGas: 'GAS · 300 nUSD FLOOR\n1.0× INFRA COST',
    act6aToken: 'TOKEN · 100% TO UPSTREAM\n0% PLATFORM CUT',
    act6bEyebrow: '05 · REPRODUCIBLE ATTESTATION',
    act6bTitle: 'Don’t trust. Recompute the build.',
    act6bSub: 'Production trust is not a slogan — it is a byte-for-byte reproducible SHA-256 proof.',
    act6bStatusScanning: 'HASHING BUILD TREE…',
    act6bStatusVerified: 'SHA-256 MATCH · VERIFIED',
    act7Tagline: 'A verifiable AI relay.',
    act7Meta: 'norm.ntnl.io  ·  Open Source · ZDR · Reproducible Build',
  },
};

const SPATIAL_NODE_LABELS: Record<string, { text: string; align: 'left' | 'right' }> = {
  'in-chat': { text: 'OpenAI Chat', align: 'right' },
  'in-responses': { text: 'Responses API', align: 'right' },
  'in-anthropic': { text: 'Anthropic Messages', align: 'right' },
  'in-gemini': { text: 'Google Gemini', align: 'right' },
  'out-openai': { text: 'OpenAI', align: 'left' },
  'out-anthropic': { text: 'Anthropic', align: 'left' },
  'out-gemini': { text: 'Gemini', align: 'left' },
  'out-deepseek': { text: 'DeepSeek', align: 'left' },
  'out-qwen': { text: 'Qwen', align: 'left' },
};

function setLayer(el: HTMLElement, opacity: number, yPx = 0): void {
  if (opacity <= 0.004) {
    el.style.opacity = '0';
    el.style.visibility = 'hidden';
    return;
  }
  el.style.visibility = 'visible';
  el.style.opacity = opacity.toFixed(4);
  el.style.transform = `translate3d(0, ${yPx.toFixed(2)}px, 0)`;
}

export function createHud(root: HTMLElement, initialLang: Lang = 'zh'): HudController {
  let lang: Lang = initialLang;

  root.innerHTML = `
    <div class="hud-chrome">
      <div class="hud-corner hud-tl">
        <svg class="hud-logo" viewBox="0 0 64 64" aria-hidden="true">
          <circle cx="32" cy="32" r="19.5" fill="none" stroke="currentColor" stroke-width="9" />
        </svg>
        <span class="mono" data-k="topBrand"></span>
      </div>
      <div class="hud-corner hud-tr mono">
        <span data-k="actMeta"></span>
        <span class="hud-sep">|</span>
        <span data-k="timecode">00:00.00</span>
      </div>
      <div class="hud-progress-track">
        <div class="hud-progress-fill" data-k="progress"></div>
      </div>
    </div>

    <!-- ACT I: Black Box -->
    <section class="act-layer act-bottom-left" data-act="1">
      <div class="eyebrow mono is-alert"><span class="alert-dot"></span><span data-k="act1Eyebrow"></span></div>
      <h1 class="headline" data-k="act1Title"></h1>
      <div class="strike-row mono" data-k="act1Tags"></div>
    </section>

    <!-- ACT II: Enter Norm -->
    <section class="act-layer act-bottom-center" data-act="2">
      <div class="eyebrow mono" data-k="act2Eyebrow"></div>
      <h1 class="headline headline-hero" data-k="act2Title"></h1>
      <p class="subline" data-k="act2Sub"></p>
      <div class="stat-strip" data-k="act2Stats"></div>
    </section>

    <!-- ACT III: Identity Isolation -->
    <section class="act-layer act-top-right" data-act="3">
      <div class="eyebrow mono" data-k="act3Eyebrow"></div>
      <h2 class="headline headline-md" data-k="act3Title"></h2>
    </section>
    <div class="spatial-card" data-anchor="id-ed25519">
      <div class="spatial-card-title mono" data-k="act3EdTitle"></div>
      <div class="spatial-card-sub" data-k="act3EdSub"></div>
    </div>
    <div class="spatial-card" data-anchor="id-token">
      <div class="spatial-card-title mono" data-k="act3TokTitle"></div>
      <div class="spatial-card-sub" data-k="act3TokSub"></div>
    </div>

    <!-- ACT IV: 4+4 Dialect Bridge -->
    <section class="act-layer act-top-center" data-act="4">
      <div class="eyebrow mono" data-k="act4Eyebrow"></div>
      <h2 class="headline headline-md" data-k="act4Title"></h2>
      <p class="subline" data-k="act4Sub"></p>
    </section>
    <div class="act-layer act-bottom-badge mono" data-act="4-badge" data-k="act4Badge"></div>
    <div class="spatial-nodes" data-k="spatialNodes"></div>

    <!-- ACT V: Zero Data Retention -->
    <section class="act-layer act-bottom-center" data-act="5">
      <div class="eyebrow mono" data-k="act5Eyebrow"></div>
      <h2 class="headline headline-hero" data-k="act5Title"></h2>
      <div class="pill-row mono" data-k="act5Pills"></div>
    </section>

    <!-- ACT VI-A: Economics -->
    <section class="act-layer act-top-center" data-act="6a">
      <div class="eyebrow mono" data-k="act6aEyebrow"></div>
      <h2 class="headline headline-md" data-k="act6aTitle"></h2>
      <p class="subline" data-k="act6aSub"></p>
    </section>
    <div class="spatial-pillar-tag mono" data-anchor="econ-gas" data-k="act6aGas"></div>
    <div class="spatial-pillar-tag mono is-bright" data-anchor="econ-token" data-k="act6aToken"></div>

    <!-- ACT VI-B: Reproducible Attestation -->
    <section class="act-layer act-bottom-left" data-act="6b">
      <div class="eyebrow mono" data-k="act6bEyebrow"></div>
      <h2 class="headline headline-md" data-k="act6bTitle"></h2>
      <p class="subline subline-left" data-k="act6bSub"></p>
    </section>
    <aside class="attest-panel mono" data-act="6b-card">
      <div class="attest-head">
        <span>$ pnpm build &amp;&amp; pnpm attest</span>
        <span class="attest-badge" data-k="attestStatus"></span>
      </div>
      <div class="attest-row"><span>source_sha256</span><span data-k="sourceSha"></span></div>
      <div class="attest-row"><span>assets_sha256</span><span data-k="assetsSha"></span></div>
      <div class="attest-row"><span>endpoint</span><span>/api/v1/attestation</span></div>
    </aside>

    <!-- ACT VII: Finale Lockup -->
    <div class="finale-ring-wordmark" data-anchor="finale-center">Norm</div>
    <section class="act-layer act-finale" data-act="7">
      <div class="finale-tagline" data-k="act7Tagline"></div>
      <div class="finale-meta mono" data-k="act7Meta"></div>
    </section>
  `;

  const q = <T extends HTMLElement>(sel: string): T => {
    const node = root.querySelector<T>(sel);
    if (!node) throw new Error(`HUD element missing: ${sel}`);
    return node;
  };

  const chromeEl = q<HTMLElement>('.hud-chrome');
  const actMetaEl = q<HTMLElement>('[data-k="actMeta"]');
  const timecodeEl = q<HTMLElement>('[data-k="timecode"]');
  const progressEl = q<HTMLElement>('[data-k="progress"]');

  const layer1 = q<HTMLElement>('[data-act="1"]');
  const layer2 = q<HTMLElement>('[data-act="2"]');
  const layer3 = q<HTMLElement>('[data-act="3"]');
  const layer4 = q<HTMLElement>('[data-act="4"]');
  const layer4Badge = q<HTMLElement>('[data-act="4-badge"]');
  const layer5 = q<HTMLElement>('[data-act="5"]');
  const layer6a = q<HTMLElement>('[data-act="6a"]');
  const layer6b = q<HTMLElement>('[data-act="6b"]');
  const layer6bCard = q<HTMLElement>('[data-act="6b-card"]');
  const layer7 = q<HTMLElement>('[data-act="7"]');

  const attestStatusEl = q<HTMLElement>('[data-k="attestStatus"]');
  const sourceShaEl = q<HTMLElement>('[data-k="sourceSha"]');
  const assetsShaEl = q<HTMLElement>('[data-k="assetsSha"]');

  const spatialNodesRoot = q<HTMLElement>('[data-k="spatialNodes"]');
  const anchorEls = new Map<string, HTMLElement>();

  // Pre-create spatial node tags for Act IV
  for (const [id, spec] of Object.entries(SPATIAL_NODE_LABELS)) {
    const el = document.createElement('div');
    el.className = `spatial-node mono align-${spec.align}`;
    el.innerHTML = `<span class="spatial-dot"></span><span>${spec.text}</span>`;
    spatialNodesRoot.appendChild(el);
    anchorEls.set(id, el);
  }
  for (const cardId of ['id-ed25519', 'id-token', 'econ-gas', 'econ-token', 'finale-center']) {
    anchorEls.set(cardId, q<HTMLElement>(`[data-anchor="${cardId}"]`));
  }

  const applyCopy = (): void => {
    const c = COPY[lang];
    q('[data-k="topBrand"]').textContent = c.topBrand;
    q('[data-k="act1Eyebrow"]').textContent = c.act1Eyebrow;
    q('[data-k="act1Title"]').textContent = c.act1Title;
    q('[data-k="act1Tags"]').innerHTML = c.act1Tags.map((item) => `<span class="strike-chip">${item}</span>`).join('');

    q('[data-k="act2Eyebrow"]').textContent = c.act2Eyebrow;
    q('[data-k="act2Title"]').textContent = c.act2Title;
    q('[data-k="act2Sub"]').textContent = c.act2Sub;
    q('[data-k="act2Stats"]').innerHTML = c.act2Stats
      .map(
        (s) =>
          `<div class="stat-cell"><span class="stat-val">${s.val}</span><span class="stat-label mono">${s.label}</span></div>`,
      )
      .join('');

    q('[data-k="act3Eyebrow"]').textContent = c.act3Eyebrow;
    q('[data-k="act3Title"]').textContent = c.act3Title;
    q('[data-k="act3EdTitle"]').textContent = c.act3EdTitle;
    q('[data-k="act3EdSub"]').textContent = c.act3EdSub;
    q('[data-k="act3TokTitle"]').textContent = c.act3TokTitle;
    q('[data-k="act3TokSub"]').textContent = c.act3TokSub;

    q('[data-k="act4Eyebrow"]').textContent = c.act4Eyebrow;
    q('[data-k="act4Title"]').textContent = c.act4Title;
    q('[data-k="act4Sub"]').textContent = c.act4Sub;
    q('[data-k="act4Badge"]').textContent = c.act4Badge;

    q('[data-k="act5Eyebrow"]').textContent = c.act5Eyebrow;
    q('[data-k="act5Title"]').textContent = c.act5Title;
    q('[data-k="act5Pills"]').innerHTML = c.act5Pills.map((p) => `<span class="zdr-pill">${p}</span>`).join('');

    q('[data-k="act6aEyebrow"]').textContent = c.act6aEyebrow;
    q('[data-k="act6aTitle"]').textContent = c.act6aTitle;
    q('[data-k="act6aSub"]').textContent = c.act6aSub;
    q('[data-k="act6aGas"]').textContent = c.act6aGas;
    q('[data-k="act6aToken"]').textContent = c.act6aToken;

    q('[data-k="act6bEyebrow"]').textContent = c.act6bEyebrow;
    q('[data-k="act6bTitle"]').textContent = c.act6bTitle;
    q('[data-k="act6bSub"]').textContent = c.act6bSub;

    q('[data-k="act7Tagline"]').textContent = c.act7Tagline;
    q('[data-k="act7Meta"]').textContent = c.act7Meta;
  };

  applyCopy();

  const update = (t: number, anchors: readonly ProjectedAnchor[]): void => {
    const act = activeActAt(t);
    actMetaEl.textContent = `${act.index} / 0${ACTS.length} · ${act.label[lang]}`;
    timecodeEl.textContent = formatTimecode(t);
    progressEl.style.width = `${(clamp01(t / DURATION) * 100).toFixed(3)}%`;

    // Fade top HUD chrome out cleanly during the serene Finale lockup
    const chromeOp = (1 - smootherstep(50.2, 52.0, t)) * smootherstep(0.0, 0.7, t);
    chromeEl.style.opacity = chromeOp.toFixed(4);

    // Act I (0.45s -> 5.05s)
    const e1 = envelope(t, 0.35, 5.1, 0.65, 0.45);
    setLayer(layer1, e1, (1 - smootherstep(0.35, 1.1, t)) * 18);

    // Act II (8.1s -> 15.8s)
    const e2 = envelope(t, 8.1, 15.8, 0.8, 0.75);
    setLayer(layer2, e2, (1 - smootherstep(8.1, 9.0, t)) * 20);

    // Act III (16.2s -> 24.3s)
    const e3 = envelope(t, 16.2, 24.3, 0.7, 0.7);
    setLayer(layer3, e3, (1 - smootherstep(16.2, 17.0, t)) * 16);

    // Act IV (24.7s -> 33.8s)
    const e4 = envelope(t, 24.7, 33.8, 0.75, 0.7);
    setLayer(layer4, e4, (1 - smootherstep(24.7, 25.5, t)) * 16);
    setLayer(layer4Badge, e4, (1 - smootherstep(24.7, 25.6, t)) * 12);

    // Act V (34.4s -> 41.3s)
    const e5 = envelope(t, 34.4, 41.3, 0.75, 0.7);
    setLayer(layer5, e5, (1 - smootherstep(34.4, 35.3, t)) * 18);

    // Act VI-A: Economics (41.6s -> 45.6s)
    const e6a = envelope(t, 41.6, 45.6, 0.65, 0.55);
    setLayer(layer6a, e6a, (1 - smootherstep(41.6, 42.3, t)) * 16);

    // Act VI-B: Attestation (45.6s -> 49.6s)
    const e6b = envelope(t, 45.6, 49.6, 0.55, 0.65);
    setLayer(layer6b, e6b, (1 - smootherstep(45.6, 46.3, t)) * 16);
    setLayer(layer6bCard, e6b, (1 - smootherstep(45.6, 46.4, t)) * 16);
    if (e6b > 0.01) {
      const scanProgress = clamp01((t - 45.65) / 1.75);
      const isVerified = scanProgress >= 0.98;
      sourceShaEl.textContent = deterministicHashDisplay(VERIFIED_SOURCE_SHA, scanProgress, Math.floor(t * 24));
      assetsShaEl.textContent = deterministicHashDisplay(VERIFIED_ASSETS_SHA, scanProgress, Math.floor(t * 24) + 7);
      attestStatusEl.textContent = isVerified ? COPY[lang].act6bStatusVerified : COPY[lang].act6bStatusScanning;
      attestStatusEl.classList.toggle('is-verified', isVerified);
    }

    // Act VII: Finale Lockup (50.3s -> 56.0s)
    const e7 = smootherstep(50.3, 52.0, t) * (1 - smootherstep(55.4, 56.0, t));
    setLayer(layer7, e7, (1 - smootherstep(50.3, 52.2, t)) * 14);

    // Update 3D-projected spatial anchors
    for (const a of anchors) {
      const el = anchorEls.get(a.id);
      if (!el) continue;
      if (a.opacity <= 0.01) {
        el.style.opacity = '0';
        el.style.visibility = 'hidden';
      } else {
        el.style.visibility = 'visible';
        el.style.opacity = a.opacity.toFixed(4);
        el.style.left = `${a.x.toFixed(1)}px`;
        el.style.top = `${a.y.toFixed(1)}px`;
      }
    }
  };

  return {
    setLang(next: Lang) {
      lang = next;
      applyCopy();
    },
    update,
  };
}
