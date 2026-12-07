import './styles.css';

import { synthesizeScore } from './audio/score';
import { createHud } from './hud';
import { createPromoEngine } from './scene/engine';
import { ACTS, BEATS, CUES, DURATION, activeActAt, type Lang } from './timeline';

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

// ── Synchronized Score + English Narration Player (live interactive mode) ────
let audioCtx: AudioContext | null = null;
let audioBuffer: AudioBuffer | null = null;
let audioSource: AudioBufferSourceNode | null = null;
let voAudio: HTMLAudioElement | null = null;
let audioMuted = true;

function ensureAudio(): AudioContext {
  if (!audioCtx) {
    audioCtx = new AudioContext({ sampleRate: 48000 });
    const pcm = synthesizeScore(DURATION, 48000, CUES, BEATS);
    audioBuffer = audioCtx.createBuffer(2, pcm.left.length, pcm.sampleRate);
    audioBuffer.copyToChannel(pcm.left, 0);
    audioBuffer.copyToChannel(pcm.right, 1);
  }
  if (!voAudio) {
    voAudio = new Audio('/audio/narration.mp3');
    voAudio.preload = 'auto';
  }
  return audioCtx;
}

function stopAudio(): void {
  if (audioSource) {
    try {
      audioSource.stop();
    } catch {
      // ignore
    }
    audioSource.disconnect();
    audioSource = null;
  }
  if (voAudio) {
    voAudio.pause();
  }
}

function syncAudioAt(t: number): void {
  stopAudio();
  if (audioMuted || !playing || isCaptureMode) return;
  const ctx = ensureAudio();
  if (ctx.state === 'suspended') {
    void ctx.resume();
  }
  const offset = Math.max(0, Math.min(DURATION - 0.05, t));
  if (audioBuffer) {
    const src = ctx.createBufferSource();
    src.buffer = audioBuffer;
    const gain = ctx.createGain();
    gain.gain.value = 0.55;
    src.connect(gain).connect(ctx.destination);
    src.start(0, offset);
    audioSource = src;
  }
  if (voAudio) {
    voAudio.currentTime = offset;
    void voAudio.play().catch(() => {});
  }
}

function renderFrame(t: number): void {
  currentTime = Math.max(0, Math.min(DURATION, t));
  const anchors = engine.renderAt(currentTime);
  hud.update(currentTime, anchors);
}

// ── Interactive Studio Controls ──────────────────────────────────────────────
let playBtn: HTMLButtonElement | null = null;
let muteBtn: HTMLButtonElement | null = null;
let langBtn: HTMLButtonElement | null = null;
let scrubber: HTMLInputElement | null = null;
const dotEls: HTMLButtonElement[] = [];

if (!isCaptureMode) {
  controlsRoot.innerHTML = `
    <button class="ctrl-btn" data-ctrl="play">PAUSE</button>
    <input class="ctrl-scrubber" data-ctrl="scrub" type="range" min="0" max="${DURATION.toFixed(2)}" step="0.01" value="${currentTime.toFixed(2)}" />
    <div class="ctrl-chapters" data-ctrl="chapters"></div>
    <button class="ctrl-btn" data-ctrl="mute">AUDIO: OFF</button>
    <button class="ctrl-btn" data-ctrl="lang">${lang.toUpperCase()}</button>
  `;

  playBtn = controlsRoot.querySelector<HTMLButtonElement>('[data-ctrl="play"]');
  muteBtn = controlsRoot.querySelector<HTMLButtonElement>('[data-ctrl="mute"]');
  langBtn = controlsRoot.querySelector<HTMLButtonElement>('[data-ctrl="lang"]');
  scrubber = controlsRoot.querySelector<HTMLInputElement>('[data-ctrl="scrub"]');
  const chaptersBox = controlsRoot.querySelector<HTMLElement>('[data-ctrl="chapters"]');

  ACTS.forEach((act) => {
    const dot = document.createElement('button');
    dot.className = 'ctrl-dot';
    dot.textContent = act.index;
    dot.title = `${act.index} · ${act.label[lang]}`;
    dot.addEventListener('click', () => {
      renderFrame(act.start + 0.05);
      syncAudioAt(currentTime);
    });
    chaptersBox?.appendChild(dot);
    dotEls.push(dot);
  });

  playBtn?.addEventListener('click', () => {
    playing = !playing;
    if (playBtn) playBtn.textContent = playing ? 'PAUSE' : 'PLAY';
    if (playing) {
      lastRafMs = performance.now();
      syncAudioAt(currentTime);
    } else {
      stopAudio();
    }
  });

  scrubber?.addEventListener('input', () => {
    if (!scrubber) return;
    renderFrame(Number(scrubber.value));
    syncAudioAt(currentTime);
  });

  muteBtn?.addEventListener('click', () => {
    audioMuted = !audioMuted;
    if (muteBtn) muteBtn.textContent = audioMuted ? 'AUDIO: OFF' : 'AUDIO: ON';
    if (audioMuted) stopAudio();
    else syncAudioAt(currentTime);
  });

  langBtn?.addEventListener('click', () => {
    lang = lang === 'zh' ? 'en' : 'zh';
    hud.setLang(lang);
    if (langBtn) langBtn.textContent = lang.toUpperCase();
    renderFrame(currentTime);
  });

  let idleTimer = window.setTimeout(() => document.body.classList.add('controls-idle'), 2800);
  window.addEventListener('pointermove', () => {
    document.body.classList.remove('controls-idle');
    window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => document.body.classList.add('controls-idle'), 2800);
  });
}

window.addEventListener('resize', () => {
  if (isCaptureMode) return;
  engine.resize(window.innerWidth, window.innerHeight);
  renderFrame(currentTime);
});

window.__NORM_PROMO__ = {
  duration: DURATION,
  seek(t: number): void {
    playing = false;
    renderFrame(t);
  },
  setLang(nextLang: Lang): void {
    lang = nextLang;
    hud.setLang(lang);
    renderFrame(currentTime);
  },
  resize(width: number, height: number, dpr = 1): void {
    engine.resize(width, height, dpr);
    renderFrame(currentTime);
  },
};

renderFrame(currentTime);

if (!isCaptureMode) {
  const tick = (nowMs: number): void => {
    const dt = Math.min(0.05, (nowMs - lastRafMs) / 1000);
    lastRafMs = nowMs;
    if (playing) {
      let next = currentTime + dt;
      if (next >= DURATION) {
        next = 0;
        syncAudioAt(0);
      }
      renderFrame(next);
      if (scrubber) scrubber.value = currentTime.toFixed(2);
      const act = activeActAt(currentTime);
      dotEls.forEach((d, idx) => d.classList.toggle('is-active', ACTS[idx].id === act.id));
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
