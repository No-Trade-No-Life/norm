/**
 * Deterministic procedural stereo soundtrack & foley synthesizer for the Norm promo film.
 * Pure TypeScript (zero DOM / Web Audio dependency) so the exact same 48kHz stereo score
 * plays live in the browser AND renders offline to WAV for 1080p MP4 muxing.
 */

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
    // Pure fundamental + faint crystalline 2nd and 3rd architectural overtones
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
  const endIdx = Math.min(left.length, startIdx + Math.floor(0.055 * sr));
  const gL = Math.cos(((pan + 1) * Math.PI) / 4);
  const gR = Math.sin(((pan + 1) * Math.PI) / 4);

  for (let i = startIdx; i < endIdx; i++) {
    const dt = (i - startIdx) / sr;
    const decay = Math.exp(-dt / 0.009);
    const s = (Math.sin(TAU * freq * dt) * 0.65 + Math.sin(TAU * freq * 2.41 * dt) * 0.35) * decay * amp;
    left[i] += s * gL;
    right[i] += s * gR;
  }
}

function addSubImpact(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  startSec: number,
  amp: number,
): void {
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const endIdx = Math.min(left.length, startIdx + Math.floor(2.6 * sr));
  let phase = 0;
  let noiseState = 1337;
  let lp = 0;

  for (let i = startIdx; i < endIdx; i++) {
    const dt = (i - startIdx) / sr;
    const freq = 34 + 92 * Math.exp(-dt * 7.5);
    phase += (TAU * freq) / sr;
    const sub = Math.sin(phase) * Math.exp(-dt / 0.72) * Math.min(1, dt / 0.005);

    // Deterministic crisp glass-shearing noise transient
    noiseState = (noiseState * 1664525 + 1013904223) >>> 0;
    const white = (noiseState / 0xffffffff) * 2 - 1;
    lp = lp * 0.88 + white * 0.12;
    const glass = (white - lp) * Math.exp(-dt / 0.16) * 0.42;

    const s = (sub * 0.82 + glass) * amp;
    left[i] += s;
    right[i] += s;
  }
}

function addWhoosh(
  left: Float32Array,
  right: Float32Array,
  sr: number,
  centerSec: number,
  halfDur: number,
  amp: number,
): void {
  const startSec = centerSec - halfDur;
  const startIdx = Math.max(0, Math.floor(startSec * sr));
  const endIdx = Math.min(left.length, Math.floor((centerSec + halfDur) * sr));
  let noiseState = 424242;
  let bp1 = 0;
  let bp2 = 0;

  for (let i = startIdx; i < endIdx; i++) {
    const t = i / sr;
    const u = (t - startSec) / (halfDur * 2);
    const shape = Math.sin(u * Math.PI);
    const bell = shape * shape;

    noiseState = (noiseState * 1664525 + 1013904223) >>> 0;
    const white = (noiseState / 0xffffffff) * 2 - 1;
    const cutoff = 0.015 + bell * 0.14;
    bp1 += cutoff * (white - bp1);
    bp2 += cutoff * (bp1 - bp2);
    const filtered = (bp1 - bp2) * 2.4;

    const sub = Math.sin(TAU * (48 + bell * 26) * (t - startSec)) * 0.35;
    const pan = (u - 0.5) * 0.55;
    const gL = Math.cos(((pan + 1) * Math.PI) / 4);
    const gR = Math.sin(((pan + 1) * Math.PI) / 4);
    const s = (filtered + sub) * bell * amp;
    left[i] += s * gL;
    right[i] += s * gR;
  }
}

export function synthesizeScore(durationSec: number, sampleRate = 48000): StereoPCM {
  const totalSamples = Math.ceil(durationSec * sampleRate);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);

  // ── 1. Continuous architectural harmonic bed (D Dorian / D Major-9th resolve)
  let pSub = 0;
  let pRoot = 0;
  let pFifth = 0;
  let pUpper = 0;
  let pDetune = 0;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;

    // Subtle harmonic root motion across the 7 acts
    let rootHz = 73.42; // D2
    let upperHz = 110.0; // A2
    if (t < 5.05) {
      // Act I tension: low D2 + brooding tritone G#2
      rootHz = 73.42;
      upperHz = 103.83;
    } else if (t < 16.0) {
      // Act II reveal: pure open D2 + A2 + E3
      rootHz = 73.42;
      upperHz = 164.81;
    } else if (t < 24.5) {
      // Act III identity: Bb1/F2 grounded clarity
      rootHz = 65.41; // C2
      upperHz = 146.83; // D3
    } else if (t < 34.0) {
      // Act IV dialects: bright F2 + C3 + G3
      rootHz = 87.31;
      upperHz = 196.0;
    } else if (t < 41.5) {
      // Act V tunnel: weightless G2 + D3
      rootHz = 98.0;
      upperHz = 146.83;
    } else {
      // Act VI & VII attestation + finale: serene home D2 + A2 + F#3
      rootHz = 73.42;
      upperHz = 185.0;
    }

    pSub += (TAU * (rootHz * 0.5)) / sampleRate;
    pRoot += (TAU * rootHz) / sampleRate;
    pFifth += (TAU * (rootHz * 1.4983)) / sampleRate;
    pUpper += (TAU * upperHz) / sampleRate;
    pDetune += (TAU * (upperHz * 1.0028)) / sampleRate;

    // Master bed envelope (fades cleanly in at 0s and out by 55.6s)
    const master = env(t, 0.0, durationSec - 0.35, 1.4, 3.2);
    // Slight dip right before the 5.05s black-box shatter for dramatic impact
    const preDrop = 1 - 0.65 * env(t, 4.45, 5.15, 0.25, 0.15);
    const pulse = 0.88 + 0.12 * Math.sin(TAU * 0.5 * t);

    // Act I ominous subtle throb
    const tension = env(t, 0.0, 5.05, 0.8, 0.25);
    const darkPulse = tension * (0.5 + 0.5 * Math.sin(TAU * 2.0 * t)) * 0.16;

    const sub = Math.sin(pSub) * 0.24;
    const warm = Math.sin(pRoot) * 0.18 + Math.sin(pFifth) * 0.11;
    const airL = Math.sin(pUpper) * 0.085;
    const airR = Math.sin(pDetune) * 0.085;

    const gain = master * preDrop * pulse;
    left[i] += (sub + warm + airL + Math.sin(pRoot * 2) * darkPulse) * gain;
    right[i] += (sub + warm + airR + Math.sin(pRoot * 2) * darkPulse) * gain;
  }

  // ── 2. Act-synced Foley, Precision Ticks, & Harmonic Motifs ────────────────

  // Act I: Ominous warning ticks inside the Black Box
  for (let k = 0; k < 8; k++) {
    addTick(left, right, sampleRate, 0.6 + k * 0.52, 420 + (k % 2) * 90, 0.11, (k % 2 === 0 ? -1 : 1) * 0.35);
  }

  // 5.05s: Aperture Slicer cleaves the Black Box!
  addSubImpact(left, right, sampleRate, 5.02, 0.72);
  addBell(left, right, sampleRate, 5.08, 587.33, 0.24, 1.8, 0.0); // D5
  addBell(left, right, sampleRate, 5.18, 880.0, 0.16, 2.2, 0.25); // A5

  // Act II (8.0s): Norm Ring Reveal chord
  addBell(left, right, sampleRate, 8.05, 293.66, 0.26, 2.4, -0.2); // D4
  addBell(left, right, sampleRate, 8.22, 440.0, 0.22, 2.4, 0.2); // A4
  addBell(left, right, sampleRate, 8.42, 659.25, 0.18, 2.6, 0.0); // E5
  addBell(left, right, sampleRate, 11.4, 587.33, 0.14, 1.9, -0.35);
  addBell(left, right, sampleRate, 13.2, 739.99, 0.12, 2.1, 0.35);

  // Act III (16.0s): Dual-Plane Identity Isolation — left Ed25519 chimes vs right token pulses
  addWhoosh(left, right, sampleRate, 16.2, 0.9, 0.22);
  const idTimes = [16.8, 17.6, 18.4, 19.2, 20.0, 20.8, 21.6, 22.4, 23.2];
  idTimes.forEach((ts, idx) => {
    addTick(left, right, sampleRate, ts, idx % 2 === 0 ? 1680 : 1120, 0.12, idx % 2 === 0 ? -0.55 : 0.55);
    if (idx % 3 === 0) {
      addBell(left, right, sampleRate, ts, idx % 2 === 0 ? 523.25 : 587.33, 0.14, 1.4, idx % 2 === 0 ? -0.45 : 0.45);
    }
  });

  // Act IV (24.5s): 4 + 4 Dialect Canonical Bridge — crystalline harmonic arpeggio
  const arpNotes = [293.66, 392.0, 440.0, 523.25, 587.33, 659.25, 783.99, 880.0];
  for (let i = 0; i < 16; i++) {
    const ts = 24.8 + i * 0.52;
    const freq = arpNotes[i % arpNotes.length];
    const pan = ((i % 4) - 1.5) * 0.38;
    addBell(left, right, sampleRate, ts, freq, 0.14, 1.35, pan);
    addTick(left, right, sampleRate, ts, 2200, 0.055, -pan);
  }

  // Act V (34.0s): Macro Fly-Through the hollow Norm Ring (Zero Data Retention)
  addWhoosh(left, right, sampleRate, 36.4, 2.3, 0.48);
  // Ephemeral AES-256-GCM unseal shimmer
  addBell(left, right, sampleRate, 36.2, 1174.66, 0.16, 1.5, 0.0); // D6
  addBell(left, right, sampleRate, 36.45, 1760.0, 0.1, 1.4, 0.3); // A6
  // Sparse D1 billing drops
  for (let d = 0; d < 6; d++) {
    addTick(left, right, sampleRate, 37.2 + d * 0.55, 1480, 0.09, (d % 2 === 0 ? -1 : 1) * 0.25);
  }

  // Act VI (41.5s): Nano-USD Conservation & SHA-256 Laser Verification
  addBell(left, right, sampleRate, 41.7, 329.63, 0.2, 2.0, -0.35); // E4
  addBell(left, right, sampleRate, 42.1, 440.0, 0.2, 2.0, 0.35); // A4
  for (let m = 0; m < 8; m++) {
    addTick(left, right, sampleRate, 42.6 + m * 0.28, 1900 + m * 120, 0.075, -0.4 + m * 0.11);
  }
  // 45.4s: SHA-256 Laser Sweep shimmer + 47.4s VERIFIED harmonic lock
  addWhoosh(left, right, sampleRate, 47.1, 1.5, 0.28);
  addSubImpact(left, right, sampleRate, 47.45, 0.36);
  addBell(left, right, sampleRate, 47.48, 587.33, 0.24, 2.8, -0.2); // D5
  addBell(left, right, sampleRate, 47.56, 739.99, 0.2, 2.8, 0.2); // F#5
  addBell(left, right, sampleRate, 47.64, 880.0, 0.2, 3.0, 0.0); // A5

  // Act VII (49.5s): Serene Aperture Finale resolve
  addBell(left, right, sampleRate, 50.2, 293.66, 0.26, 4.2, -0.15); // D4
  addBell(left, right, sampleRate, 50.45, 440.0, 0.2, 4.2, 0.15); // A4
  addBell(left, right, sampleRate, 50.7, 659.25, 0.15, 4.5, 0.0); // E5

  // ── 3. Subtle studio soft-clipper & -1 dBFS mastering headroom ─────────────
  const ceiling = 0.89;
  for (let i = 0; i < totalSamples; i++) {
    left[i] = Math.tanh(left[i] * 1.15) * ceiling;
    right[i] = Math.tanh(right[i] * 1.15) * ceiling;
  }

  return { sampleRate, left, right };
}
