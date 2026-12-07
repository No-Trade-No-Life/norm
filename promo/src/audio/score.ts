/**
 * Deterministic procedural stereo soundtrack & precision Foley synthesizer for the
 * 97s 7-act Norm v2 launch film ("AI API Gateway for everyone / 年轻人的第一个 API 网关").
 * Pure TypeScript (zero DOM / Web Audio dependency) so the exact same 48kHz stereo score
 * plays live in the browser AND renders offline to WAV for 1080p MP4 muxing with English VO.
 */

export interface ScoreCue {
  readonly start: number;
  readonly end: number;
}

export interface ScoreBeats {
  readonly chaosSlice: number;
  readonly ringReveal: number;
  readonly allApisStart: number;
  readonly subsStart: number;
  readonly subsSnap: number;
  readonly capsStart: number;
  readonly capSlam: number;
  readonly dialectsStart: number;
  readonly marketStart: number;
  readonly marketCompare: number;
  readonly trustStart: number;
  readonly attestLock: number;
  readonly finaleStart: number;
}

export interface StereoPCM {
  readonly sampleRate: number;
  readonly left: Float32Array<ArrayBuffer>;
  readonly right: Float32Array<ArrayBuffer>;
}

const TAU = Math.PI * 2;

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function smooth(a: number, b: number, x: number): number {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}

function env(t: number, start: number, end: number, attack: number, release: number): number {
  if (t <= start || t >= end) return 0;
  return smooth(start, start + attack, t) * (1 - smooth(end - release, end, t));
}

function pseudoNoise(i: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

function addBell(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  startSec: number,
  freq: number,
  amp: number,
  decaySec: number,
  pan = 0,
): void {
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const durIdx = Math.floor(decaySec * 4.5 * sr);
  const endIdx = Math.min(left.length, startIdx + durIdx);
  const gL = Math.cos(((pan + 1) * Math.PI) / 4);
  const gR = Math.sin(((pan + 1) * Math.PI) / 4);

  for (let i = startIdx; i < endIdx; i++) {
    const dt = (i - startIdx) / sr;
    const attack = Math.min(1, dt / 0.008);
    const decay = Math.exp(-dt / decaySec);
    const s =
      (Math.sin(TAU * freq * dt) * 0.72 +
        Math.sin(TAU * freq * 2.0 * dt) * 0.19 * Math.exp(-dt * 2.4) +
        Math.sin(TAU * freq * 3.0 * dt) * 0.09 * Math.exp(-dt * 5.0)) *
      attack *
      decay *
      amp;
    left[i] += s * gL;
    right[i] += s * gR;
  }
}

function addPluck(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  startSec: number,
  freq: number,
  amp: number,
  decaySec = 0.22,
  pan = 0,
): void {
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const endIdx = Math.min(left.length, startIdx + Math.floor(decaySec * 4.0 * sr));
  const gL = Math.cos(((pan + 1) * Math.PI) / 4);
  const gR = Math.sin(((pan + 1) * Math.PI) / 4);

  for (let i = startIdx; i < endIdx; i++) {
    const dt = (i - startIdx) / sr;
    const attack = Math.min(1, dt / 0.004);
    const decay = Math.exp(-dt / decaySec);
    const s =
      (Math.sin(TAU * freq * dt) * 0.65 +
        Math.sin(TAU * freq * 2.0 * dt) * 0.25 * Math.exp(-dt * 8) +
        Math.sin(TAU * freq * 3.0 * dt) * 0.1 * Math.exp(-dt * 14)) *
      attack *
      decay *
      amp;
    left[i] += s * gL;
    right[i] += s * gR;
  }
}

function addTick(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  startSec: number,
  freq: number,
  amp: number,
  pan = 0,
): void {
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const endIdx = Math.min(left.length, startIdx + Math.floor(0.05 * sr));
  const gL = Math.cos(((pan + 1) * Math.PI) / 4);
  const gR = Math.sin(((pan + 1) * Math.PI) / 4);

  for (let i = startIdx; i < endIdx; i++) {
    const dt = (i - startIdx) / sr;
    const decay = Math.exp(-dt / 0.008);
    const s = (Math.sin(TAU * freq * dt) * 0.62 + Math.sin(TAU * freq * 2.41 * dt) * 0.38) * decay * amp;
    left[i] += s * gL;
    right[i] += s * gR;
  }
}

function addBassDrop(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  startSec: number,
  fStart: number,
  fEnd: number,
  durSec: number,
  amp: number,
  noiseAmp = 0.08,
): void {
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const endIdx = Math.min(left.length, startIdx + Math.floor(durSec * sr));
  let phase = 0;

  for (let i = startIdx; i < endIdx; i++) {
    const dt = (i - startIdx) / sr;
    const u = dt / durSec;
    const freq = fEnd + (fStart - fEnd) * Math.exp(-dt * 9.5);
    phase += (TAU * freq) / sr;
    const body = Math.sin(phase) * Math.exp(-dt * 2.2) * Math.min(1, dt / 0.006);
    const click = pseudoNoise(i) * Math.exp(-dt * 28.0) * noiseAmp;
    const s = (body + click) * amp * (1 - smooth(0.85, 1.0, u));
    left[i] += s;
    right[i] += s;
  }
}

function addMetallicSlam(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  startSec: number,
  amp = 0.42,
): void {
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const durSec = 1.1;
  const endIdx = Math.min(left.length, startIdx + Math.floor(durSec * sr));
  let phase = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const dt = (i - startIdx) / sr;
    const fSub = 44 + 130 * Math.exp(-dt * 22);
    phase += (TAU * fSub) / sr;
    const thud = Math.sin(phase) * Math.exp(-dt * 4.5);
    const clank =
      (Math.sin(TAU * 420 * dt) * 0.4 +
        Math.sin(TAU * 912 * dt) * 0.35 +
        Math.sin(TAU * 1680 * dt) * 0.25) *
      Math.exp(-dt * 15.0);
    const burst = pseudoNoise(i * 3) * Math.exp(-dt * 34.0) * 0.5;
    const s = (thud * 0.78 + clank * 0.48 + burst * 0.35) * amp;
    left[i] += s * 1.02;
    right[i] += s * 0.98;
  }
}

function addWhoosh(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  startSec: number,
  durSec: number,
  amp = 0.16,
): void {
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const endIdx = Math.min(left.length, startIdx + Math.floor(durSec * sr));
  let lp = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const dt = (i - startIdx) / sr;
    const u = dt / durSec;
    const shape = Math.sin(Math.PI * u);
    const cutoff = 0.015 + 0.18 * shape * shape;
    lp += (pseudoNoise(i * 7) - lp) * cutoff;
    const pan = (u - 0.5) * 0.65;
    const s = lp * shape * amp;
    left[i] += s * (1 - pan * 0.5);
    right[i] += s * (1 + pan * 0.5);
  }
}

/** Compute smooth ducking envelope for voiceover clarity (~-7 dB while speaking). */
function computeDuckingGain(t: number, cues: readonly ScoreCue[]): number {
  let duck = 0;
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (t >= c.start - 0.18 && t <= c.end + 0.28) {
      const a = smooth(c.start - 0.18, c.start + 0.04, t);
      const b = 1 - smooth(c.end + 0.02, c.end + 0.28, t);
      const d = a * b;
      if (d > duck) duck = d;
    }
  }
  return 1.0 - duck * 0.56; // 1.0 in pauses, 0.44 (-7.1dB) during VO
}

export function synthesizeScore(
  durationSec: number,
  sampleRate: number,
  cues: readonly ScoreCue[],
  BEATS: ScoreBeats,
): StereoPCM {
  const totalSamples = Math.ceil(durationSec * sampleRate);
  const left = new Float32Array(new ArrayBuffer(totalSamples * 4));
  const right = new Float32Array(new ArrayBuffer(totalSamples * 4));

  // Modern architectural pulse: 112 BPM (beat = 0.5357s)
  const beatDur = 60 / 112;

  // 1. Continuous atmospheric harmonic bed + driving minimal bass pulse
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;

    // Act 01 Chaos tension (0 -> 10.65s): ominous low C2 drone + nervous LFO throb
    const chaosEnv = env(t, 0.0, BEATS.chaosSlice + 0.18, 0.5, 0.15);
    let chaosSig = 0;
    if (chaosEnv > 0) {
      const throb = 0.65 + 0.35 * Math.sin(TAU * 2.8 * t);
      chaosSig =
        (Math.sin(TAU * 55.0 * t) * 0.6 +
          Math.sin(TAU * 82.41 * t) * 0.28 +
          Math.sin(TAU * 116.54 * t) * 0.14 * throb) *
        chaosEnv *
        0.22;
    }

    // Main Act 01c–07 architectural warm pad (D minor9 -> F maj7 -> C maj9 progression)
    const mainEnv = env(t, BEATS.chaosSlice, durationSec, 0.7, 2.2);
    let padL = 0;
    let padR = 0;
    if (mainEnv > 0) {
      // Shift root smoothly per section for musical momentum
      let root = 65.41; // C2
      let fifth = 196.0; // G3
      let color = 293.66; // D4 (add9)
      if (t >= BEATS.allApisStart && t < BEATS.subsStart) {
        root = 73.42; // D2
        fifth = 220.0; // A3
        color = 329.63; // E4
      } else if (t >= BEATS.subsStart && t < BEATS.capsStart) {
        root = 87.31; // F2
        fifth = 261.63; // C4
        color = 329.63; // E4
      } else if (t >= BEATS.capsStart && t < BEATS.dialectsStart) {
        root = 82.41; // E2
        fifth = 246.94; // B3
        color = 293.66; // D4
      } else if (t >= BEATS.dialectsStart && t < BEATS.marketStart) {
        root = 73.42; // D2
        fifth = 220.0; // A3
        color = 349.23; // F4
      } else if (t >= BEATS.marketStart && t < BEATS.trustStart) {
        root = 65.41; // C2
        fifth = 196.0; // G3
        color = 329.63; // E4
      } else if (t >= BEATS.trustStart) {
        root = 65.41; // C2
        fifth = 196.0; // G3
        color = 293.66; // D4 (C add9 resolution)
      }

      const sub = Math.sin(TAU * root * t) * 0.55 + Math.sin(TAU * root * 2 * t) * 0.16;
      const airL = Math.sin(TAU * fifth * t) * 0.24 + Math.sin(TAU * (color + 0.35) * t) * 0.16;
      const airR = Math.sin(TAU * (fifth + 0.3) * t) * 0.24 + Math.sin(TAU * (color - 0.35) * t) * 0.16;
      const shimmer = 0.85 + 0.15 * Math.sin(TAU * 0.35 * t);

      // Gentle minimal pulse bassline from Ring Reveal through P2P Market
      const grooveEnv = env(t, BEATS.ringReveal, BEATS.trustStart + 0.4, 0.8, 1.0);
      const beatPos = (t % beatDur) / beatDur;
      const pulse = Math.exp(-beatPos * 5.2) * grooveEnv * 0.28;
      const subPulse = Math.sin(TAU * root * 2 * t) * pulse;

      padL = (sub * 0.22 + airL * 0.14 * shimmer + subPulse) * mainEnv;
      padR = (sub * 0.22 + airR * 0.14 * shimmer + subPulse) * mainEnv;
    }

    const duck = computeDuckingGain(t, cues);
    left[i] = (chaosSig + padL) * duck;
    right[i] = (chaosSig + padR) * duck;
  }

  // 2. Rhythmic precision ticks & minimalist synth plucks (112 BPM groove, ducked smoothly)
  const scaleNotes = [261.63, 293.66, 329.63, 392.0, 440.0, 523.25, 587.33]; // C major pentatonic + 9th
  let step = 0;
  for (let bt = BEATS.ringReveal + 0.2; bt < BEATS.trustStart - 0.2; bt += beatDur * 0.5) {
    const duck = computeDuckingGain(bt, cues);
    const isDownbeat = step % 2 === 0;
    // Crisp architectural hi-hat / clockwork tick
    addTick(left, right, sampleRate, bt, isDownbeat ? 2800 : 4100, (isDownbeat ? 0.048 : 0.026) * duck, (step % 4 - 1.5) * 0.18);
    // Subtle minimalist pluck every 2nd or 3rd eighth note for lively forward momentum
    if (step % 4 === 0 || step % 4 === 3) {
      const freq = scaleNotes[(step * 3) % scaleNotes.length];
      addPluck(left, right, sampleRate, bt, freq, 0.055 * duck, 0.18, Math.sin(step) * 0.35);
    }
    step++;
  }

  // 3. Chaos warning glitches in Act 01 (0.5s -> 10.2s)
  for (const gt of [1.2, 3.1, 5.4, 7.1, 8.3, 9.2, 9.8]) {
    addTick(left, right, sampleRate, gt, 1180, 0.065, -0.3);
    addBell(left, right, sampleRate, gt, 932.33, 0.04, 0.14, 0.35);
  }

  // 4. KEY CHOREOGRAPHED FOLEY & IMPACT BEATS (not over-ducked so physical moments punch!)
  // Act 01: White Ring Slice at 10.65s!
  addBassDrop(left, right, sampleRate, BEATS.chaosSlice, 145, 42, 1.35, 0.48, 0.16);
  addBell(left, right, sampleRate, BEATS.chaosSlice + 0.04, 523.25, 0.22, 1.8, -0.25);
  addBell(left, right, sampleRate, BEATS.chaosSlice + 0.08, 783.99, 0.17, 1.6, 0.25);
  addBell(left, right, sampleRate, BEATS.chaosSlice + 0.12, 1046.5, 0.12, 1.5, 0.0);

  // Act 02: Four Paid API modules igniting cleanly
  for (let m = 0; m < 4; m++) {
    const mt = BEATS.allApisStart + 1.0 + m * 1.15;
    addBell(left, right, sampleRate, mt, [329.63, 392.0, 440.0, 587.33][m], 0.11, 0.7, (m - 1.5) * 0.25);
  }

  // Act 03: Two Subscription cards snapping magnetically into Mode B rail!
  addTick(left, right, sampleRate, BEATS.subsSnap, 1850, 0.24, -0.35);
  addBell(left, right, sampleRate, BEATS.subsSnap + 0.02, 523.25, 0.14, 0.55, -0.25);
  addTick(left, right, sampleRate, BEATS.subsSnap + 0.32, 2100, 0.24, 0.35);
  addBell(left, right, sampleRate, BEATS.subsSnap + 0.34, 659.25, 0.15, 0.65, 0.25);

  // Act 04: $5.00 Guillotine SLAM at 49.65s!
  addMetallicSlam(left, right, sampleRate, BEATS.capSlam, 0.44);
  addBell(left, right, sampleRate, BEATS.capSlam + 0.05, 880.0, 0.11, 0.22, 0.0);
  addBell(left, right, sampleRate, BEATS.capSlam + 0.18, 659.25, 0.09, 0.28, 0.0);

  // Act 05: Dialect Prism crystalline chimes
  for (let d = 0; d < 4; d++) {
    const dt = BEATS.dialectsStart + 0.8 + d * 0.85;
    addBell(left, right, sampleRate, dt, [440.0, 523.25, 587.33, 659.25][d], 0.095, 0.75, (d - 1.5) * 0.3);
  }

  // Act 06: P2P Market Order Matches & 0% Markup Chord
  for (let k = 0; k < 3; k++) {
    addTick(left, right, sampleRate, BEATS.marketStart + 1.4 + k * 1.1, 2400 + k * 300, 0.12, (k - 1) * 0.35);
  }
  addBassDrop(left, right, sampleRate, BEATS.marketCompare, 110, 48, 0.9, 0.3, 0.06);
  addBell(left, right, sampleRate, BEATS.marketCompare + 0.04, 523.25, 0.15, 1.3, -0.2);
  addBell(left, right, sampleRate, BEATS.marketCompare + 0.08, 659.25, 0.14, 1.3, 0.2);

  // Act 07: ZDR Vacuum Whoosh -> SHA-256 Laser Sweep -> Resolved Finale Chord
  addWhoosh(left, right, sampleRate, BEATS.trustStart + 0.2, 3.6, 0.2);
  addBell(left, right, sampleRate, BEATS.attestLock, 783.99, 0.16, 1.2, -0.15);
  addBell(left, right, sampleRate, BEATS.attestLock + 0.08, 1046.5, 0.18, 1.5, 0.15);

  // Finale Majestic Resolution (90.0s -> end)
  addBassDrop(left, right, sampleRate, BEATS.finaleStart, 98, 44, 2.2, 0.32, 0.04);
  addBell(left, right, sampleRate, BEATS.finaleStart + 0.08, 261.63, 0.16, 3.6, -0.3);
  addBell(left, right, sampleRate, BEATS.finaleStart + 0.16, 392.0, 0.15, 3.8, 0.3);
  addBell(left, right, sampleRate, BEATS.finaleStart + 0.24, 587.33, 0.14, 4.0, 0.0);
  addBell(left, right, sampleRate, 94.35, 523.25, 0.16, 2.5, -0.2);
  addBell(left, right, sampleRate, 94.45, 783.99, 0.14, 2.5, 0.2);

  // Soft tanh master limiter
  for (let i = 0; i < totalSamples; i++) {
    left[i] = Math.tanh(left[i] * 1.15) * 0.86;
    right[i] = Math.tanh(right[i] * 1.15) * 0.86;
  }

  return { sampleRate, left, right };
}
