import './styles.css';

import { synthesizeScore } from './audio/score';
import { createHud } from './hud';
import { createPromoEngine } from './scene/engine';
import { ACTS, DURATION, activeActAt, type Lang } from './timeline';

declare global {
  interface Window {
    __NORM_PROMO__?: {
      readonly duration: number;
      seek(t: number): void;
      setLang(lang: Lang): void;
      resize(width: number, height: number, dpr?: number): void;
    };
  }
}

const params = new URLSearchParams(window.location.search);
const isCaptureMode = params.get('capture') === '1';
const initialLang: Lang = params.get('lang') === 'en' ? 'en' : 'zh';

if (isCaptureMode) {
  document.body.classList.add('is-capture');
}

const canvas = document.getElementById('webgl') as HTMLCanvasElement;
const hudRoot = document.getElementById('hud') as HTMLElement;
const controlsRoot = document.getElementById('controls') as HTMLElement;

const engine = createPromoEngine(canvas);
const hud = createHud(hudRoot, initialLang);

let currentTime = Number(params.get('t') ?? '0') || 0;
let playing = !isCaptureMode;
let lang: Lang = initialLang;
let lastRafMs = performance.now();

// ── Synchronized Web Audio Score Player (live interactive mode only) ─────────
let audioCtx: AudioContext | null = null;
let audioBuffer: AudioBuffer | null = null;
let audioSource: AudioBufferSourceNode | null = null;
let audioMuted = true;

function ensureAudioBuffer(): AudioContext {
  if (!audioCtx) {
    audioCtx = new AudioContext({ sampleRate: 48000 });
    const pcm = synthesizeScore(DURATION, 48000);
    audioBuffer = audioCtx.createBuffer(2, pcm.left.length, pcm.sampleRate);
    audioBuffer.copyToChannel(pcm.left, 0);
    audioBuffer.copyToChannel(pcm.right, 1);
  }
  return audioCtx;
}

function stopAudioSource(): void {
  if (audioSource) {
    try {
      audioSource.stop();
    } catch {
      // Source may already have ended.
    }
    audioSource.disconnect();
    audioSource = null;
  }
}

function syncAudioAt(t: number): void {
  stopAudioSource();
  if (audioMuted || !playing || isCaptureMode) return;
  const ctx = ensureAudioBuffer();
  if (!audioBuffer) return;
  if (ctx.state === 'suspended') {
    void ctx.resume();
  }
  const offset = Math.max(0, Math.min(DURATION - 0.05, t));
  const src = ctx.createBufferSource();
  src.buffer = audioBuffer;
  src.connect(ctx.destination);
  src.start(0, offset);
  audioSource = src;
}

// ── Render Single Deterministic Frame ────────────────────────────────────────
function renderFrame(t: number): void {
  currentTime = Math.max(0, Math.min(DURATION, t));
  const anchors = engine.renderAt(currentTime);
  hud.update(currentTime, anchors);
  syncControlsUi();
}

// ── Interactive Studio Controls ──────────────────────────────────────────────
let playBtn: HTMLButtonElement | null = null;
let soundBtn: HTMLButtonElement | null = null;
let langBtn: HTMLButtonElement | null = null;
let scrubber: HTMLInputElement | null = null;
const chapterButtons: HTMLButtonElement[] = [];

function syncControlsUi(): void {
  if (isCaptureMode) return;
  if (playBtn) playBtn.textContent = playing ? 'PAUSE' : 'PLAY';
  if (soundBtn) soundBtn.textContent = audioMuted ? 'SOUND OFF' : 'SOUND ON';
  if (langBtn) langBtn.textContent = lang === 'zh' ? 'EN' : '中文';
  if (scrubber) scrubber.value = currentTime.toFixed(2);
  const act = activeActAt(currentTime);
  for (const btn of chapterButtons) {
    btn.classList.toggle('is-active', btn.dataset.actId === act.id);
  }
}

if (!isCaptureMode) {
  controlsRoot.innerHTML = `
    <button class="ctrl-btn" data-role="play">PAUSE</button>
    <input class="ctrl-scrubber" data-role="scrub" type="range" min="0" max="${DURATION}" step="0.05" value="0" />
    <div class="ctrl-chapters" data-role="chapters"></div>
    <button class="ctrl-btn" data-role="sound">SOUND OFF</button>
    <button class="ctrl-btn" data-role="lang">${lang === 'zh' ? 'EN' : '中文'}</button>
  `;

  playBtn = controlsRoot.querySelector<HTMLButtonElement>('[data-role="play"]');
  soundBtn = controlsRoot.querySelector<HTMLButtonElement>('[data-role="sound"]');
  langBtn = controlsRoot.querySelector<HTMLButtonElement>('[data-role="lang"]');
  scrubber = controlsRoot.querySelector<HTMLInputElement>('[data-role="scrub"]');
  const chaptersWrap = controlsRoot.querySelector<HTMLElement>('[data-role="chapters"]');

  for (const act of ACTS) {
    const btn = document.createElement('button');
    btn.className = 'ctrl-dot';
    btn.textContent = act.index;
    btn.title = act.label[lang];
    btn.dataset.actId = act.id;
    btn.addEventListener('click', () => {
      renderFrame(act.start + 0.05);
      syncAudioAt(currentTime);
    });
    chaptersWrap?.appendChild(btn);
    chapterButtons.push(btn);
  }

  playBtn?.addEventListener('click', () => {
    if (currentTime >= DURATION - 0.1) currentTime = 0;
    playing = !playing;
    lastRafMs = performance.now();
    if (playing) syncAudioAt(currentTime);
    else stopAudioSource();
    syncControlsUi();
  });

  soundBtn?.addEventListener('click', () => {
    audioMuted = !audioMuted;
    if (!audioMuted) syncAudioAt(currentTime);
    else stopAudioSource();
    syncControlsUi();
  });

  langBtn?.addEventListener('click', () => {
    lang = lang === 'zh' ? 'en' : 'zh';
    hud.setLang(lang);
    renderFrame(currentTime);
  });

  scrubber?.addEventListener('input', () => {
    const next = Number(scrubber?.value ?? '0');
    renderFrame(next);
    syncAudioAt(currentTime);
  });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space') {
      e.preventDefault();
      playBtn?.click();
    } else if (e.key === 'm' || e.key === 'M') {
      soundBtn?.click();
    }
  });

  // Auto-dim controls after idle pointer
  let idleTimer = window.setTimeout(() => document.body.classList.add('controls-idle'), 2600);
  window.addEventListener('pointermove', () => {
    document.body.classList.remove('controls-idle');
    window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => document.body.classList.add('controls-idle'), 2600);
  });
}

window.addEventListener('resize', () => {
  if (isCaptureMode) return;
  engine.resize(window.innerWidth, window.innerHeight);
  renderFrame(currentTime);
});

// Deterministic automation API used by scripts/render.mjs
window.__NORM_PROMO__ = {
  duration: DURATION,
  seek(t: number) {
    playing = false;
    renderFrame(t);
  },
  setLang(next: Lang) {
    lang = next;
    hud.setLang(next);
    renderFrame(currentTime);
  },
  resize(width: number, height: number, dpr = 1) {
    engine.resize(width, height, dpr);
    renderFrame(currentTime);
  },
};

// Initial frame
renderFrame(currentTime);

// Live playback loop (disabled in deterministic ?capture=1 mode)
if (!isCaptureMode) {
  const tick = (nowMs: number): void => {
    const dt = Math.min(0.1, (nowMs - lastRafMs) / 1000);
    lastRafMs = nowMs;
    if (playing) {
      const next = currentTime + dt;
      if (next >= DURATION) {
        renderFrame(0);
        syncAudioAt(0);
      } else {
        renderFrame(next);
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
