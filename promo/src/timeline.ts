import * as THREE from 'three';

export type Lang = 'zh' | 'en';

export const DURATION = 65.0;

export interface ActDef {
  readonly id: string;
  readonly index: string;
  readonly start: number;
  readonly end: number;
  readonly label: Record<Lang, string>;
}

export const ACTS: readonly ActDef[] = [
  { id: 'blackbox', index: '01', start: 0.0, end: 8.0, label: { zh: '破局 · 黑盒', en: 'The Black Box' } },
  { id: 'reveal', index: '02', start: 8.0, end: 16.0, label: { zh: '环 · 认识 Norm', en: 'Enter Norm' } },
  { id: 'identity', index: '03', start: 16.0, end: 24.5, label: { zh: '双轨 · 身份隔离', en: 'Identity Isolation' } },
  { id: 'dialects', index: '04', start: 24.5, end: 34.0, label: { zh: '互通 · 四方言桥', en: '4 + 4 Dialect Hub' } },
  { id: 'market', index: '05', start: 34.0, end: 43.0, label: { zh: '市场 · 双边撮合', en: 'The Open Market' } },
  { id: 'zdr', index: '06', start: 43.0, end: 50.5, label: { zh: '零留存 · 密文', en: 'Zero Data Retention' } },
  { id: 'attest', index: '07', start: 50.5, end: 58.5, label: { zh: '守恒 · 可信构建', en: 'Economics & Attestation' } },
  { id: 'finale', index: '08', start: 58.5, end: 65.0, label: { zh: '终章 · 穿过环', en: 'The Aperture' } },
];

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function smootherstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

export function easeOutExpo(x: number): number {
  const t = clamp01(x);
  return t === 1 ? 1 : 1 - Math.pow(2, -10 * t);
}

export function easeOutCubic(x: number): number {
  const t = clamp01(x);
  return 1 - Math.pow(1 - t, 3);
}

/** Smooth trapezoidal visibility envelope: fades in [start, start+fadeIn], holds, fades out [end-fadeOut, end]. */
export function envelope(t: number, start: number, end: number, fadeIn = 0.65, fadeOut = 0.65): number {
  if (t <= start || t >= end) return 0;
  const a = smootherstep(start, start + fadeIn, t);
  const b = 1 - smootherstep(end - fadeOut, end, t);
  return a * b;
}

export function activeActAt(t: number): ActDef {
  for (let i = ACTS.length - 1; i >= 0; i--) {
    if (t >= ACTS[i].start) return ACTS[i];
  }
  return ACTS[0];
}

interface CameraKey {
  t: number;
  pos: [number, number, number];
  look: [number, number, number];
  fov: number;
}

const CAMERA_KEYS: readonly CameraKey[] = [
  // Act 1 (0–8s): Tight ominous push-in on the Black Box monolith, then cleave through
  { t: 0.0, pos: [2.9, 1.35, 7.1], look: [0.0, 0.12, 0.0], fov: 36 },
  { t: 4.9, pos: [1.55, 0.68, 5.4], look: [0.0, 0.08, 0.0], fov: 35 },
  { t: 6.8, pos: [0.3, 0.4, 8.2], look: [0.0, -0.1, 0.0], fov: 37 },

  // Act 2 (8–16s): Heroic 3/4 reveal — Ring framed in upper-center so typography breathes cleanly below
  { t: 8.5, pos: [-2.1, 0.95, 9.4], look: [0.0, -0.58, 0.0], fov: 37 },
  { t: 13.0, pos: [2.0, 0.85, 9.2], look: [0.0, -0.58, 0.0], fov: 36 },
  { t: 15.8, pos: [2.4, 1.55, 8.5], look: [0.0, -0.1, 0.0], fov: 36 },

  // Act 3 (16–24.5s): Elevated architectural split-plane view (Left = Ed25519 + Token; Right = Headline)
  { t: 17.5, pos: [-2.4, 2.0, 8.8], look: [0.1, 0.05, 0.0], fov: 35 },
  { t: 22.8, pos: [-1.1, 1.5, 9.0], look: [0.25, 0.05, 0.0], fov: 35 },

  // Act 4 (24.5–34s): Wide architectural elevation — ample horizontal margin for all 9 spatial portal tags
  { t: 25.0, pos: [0.0, 0.65, 12.6], look: [0.0, 0.28, 0.0], fov: 35 },
  { t: 31.8, pos: [1.1, 0.72, 12.2], look: [0.0, 0.26, 0.0], fov: 35 },

  // Act 5 (34–43s): The Open Market — wide elevated exchange overview showing Supply Slabs -> Whitelist Ring -> Demand
  { t: 34.8, pos: [-0.85, 1.35, 12.6], look: [0.0, 0.18, 0.0], fov: 35 },
  { t: 38.8, pos: [0.45, 1.15, 12.2], look: [0.0, 0.18, 0.0], fov: 35 },
  { t: 42.6, pos: [0.2, 0.25, 7.6], look: [0.0, 0.0, 0.0], fov: 38 },

  // Act 6 (43–50.5s): Zero Data Retention — dramatic macro fly-through straight into the hollow aperture
  { t: 44.5, pos: [0.0, 0.05, 3.6], look: [0.0, 0.0, -3.5], fov: 46 },
  { t: 47.2, pos: [0.0, -0.05, -0.6], look: [0.0, -0.08, -7.0], fov: 50 },
  { t: 49.8, pos: [0.35, 0.5, 9.6], look: [0.0, 0.15, 0.0], fov: 36 },

  // Act 7-A (50.5–54.5s): Precision elevation for Value Conservation Pillars
  { t: 51.2, pos: [-0.55, 0.72, 11.0], look: [0.0, 0.28, 0.0], fov: 35 },
  { t: 54.2, pos: [0.25, 0.52, 10.0], look: [0.0, 0.15, 0.0], fov: 35 },

  // Act 7-B (54.5–58.5s): Dramatic framing for SHA-256 Laser Sweep & Attestation Card
  { t: 55.8, pos: [0.45, 0.42, 8.9], look: [0.0, -0.12, 0.0], fov: 35 },
  { t: 58.2, pos: [0.1, 0.15, 9.4], look: [0.0, -0.35, 0.0], fov: 35 },

  // Act 8 (58.5–65s): Regal centered dead-on hero lockup — Ring slightly above center, tagline cleanly beneath
  { t: 60.0, pos: [0.0, 0.0, 10.4], look: [0.0, -0.42, 0.0], fov: 34 },
  { t: 65.0, pos: [0.0, 0.0, 11.0], look: [0.0, -0.42, 0.0], fov: 33 },
];

export interface CameraState {
  position: THREE.Vector3;
  lookAt: THREE.Vector3;
  fov: number;
}

const _pos = new THREE.Vector3();
const _look = new THREE.Vector3();

/** Evaluates Hermite-smoothed camera state with subtle breathing micro-drift. */
export function evaluateCamera(t: number): CameraState {
  const clamped = Math.max(0, Math.min(DURATION, t));
  let idx = 0;
  for (let i = 0; i < CAMERA_KEYS.length - 1; i++) {
    if (clamped >= CAMERA_KEYS[i].t) idx = i;
  }
  const k0 = CAMERA_KEYS[Math.max(0, idx - 1)];
  const k1 = CAMERA_KEYS[idx];
  const k2 = CAMERA_KEYS[Math.min(CAMERA_KEYS.length - 1, idx + 1)];
  const k3 = CAMERA_KEYS[Math.min(CAMERA_KEYS.length - 1, idx + 2)];

  const span = Math.max(0.0001, k2.t - k1.t);
  const u = smootherstep(0, 1, (clamped - k1.t) / span);

  const blendPos = (axis: 0 | 1 | 2): number => {
    const p1 = k1.pos[axis];
    const p2 = k2.pos[axis];
    const m1 = idx === 0 ? 0 : (k2.pos[axis] - k0.pos[axis]) * 0.25;
    const m2 = idx >= CAMERA_KEYS.length - 2 ? 0 : (k3.pos[axis] - k1.pos[axis]) * 0.25;
    const u2 = u * u;
    const u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * p1 + (u3 - 2 * u2 + u) * m1 + (-2 * u3 + 3 * u2) * p2 + (u3 - u2) * m2;
  };

  const blendLook = (axis: 0 | 1 | 2): number => {
    return k1.look[axis] + (k2.look[axis] - k1.look[axis]) * u;
  };

  const breathAmp = 0.04 * (1 - smootherstep(58.5, 61.5, clamped));
  const bx = Math.sin(clamped * 0.41) * breathAmp;
  const by = Math.cos(clamped * 0.33) * breathAmp * 0.6;

  _pos.set(blendPos(0) + bx, blendPos(1) + by, blendPos(2));
  _look.set(blendLook(0), blendLook(1), blendLook(2));
  const fov = k1.fov + (k2.fov - k1.fov) * u;

  return { position: _pos, lookAt: _look, fov };
}
