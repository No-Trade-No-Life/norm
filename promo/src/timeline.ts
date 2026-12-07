import * as THREE from 'three';

import rawTimeline from './data/timeline.json';

export type Lang = 'zh' | 'en';

export interface ActDef {
  readonly id: string;
  readonly index: string;
  readonly start: number;
  readonly end: number;
  readonly label: Record<Lang, string>;
}

export interface CueDef {
  readonly id: string;
  readonly actId: string;
  readonly start: number;
  readonly end: number;
  readonly en: string;
  readonly zh: string;
}

export const DURATION: number = rawTimeline.duration;
export const ACTS: readonly ActDef[] = rawTimeline.acts;
export const CUES: readonly CueDef[] = rawTimeline.cues;

/** Key synchronized visual beat timestamps anchored to the English voiceover */
export const BEATS = {
  chaosSlice: 10.65,
  ringReveal: 11.15,
  allApisStart: ACTS[1].start,
  subsStart: ACTS[2].start,
  subsSnap: 35.95,
  capsStart: ACTS[3].start,
  capSlam: 49.65,
  dialectsStart: ACTS[4].start,
  marketStart: ACTS[5].start,
  marketCompare: 74.15,
  trustStart: ACTS[6].start,
  zdrEnd: 85.65,
  attestStart: 85.45,
  attestLock: 88.2,
  finaleStart: 89.75,
} as const;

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

export function easeInOutCubic(x: number): number {
  const t = clamp01(x);
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** Smooth trapezoidal visibility envelope: fades in [start, start+fadeIn], holds, fades out [end-fadeOut, end]. */
export function envelope(t: number, start: number, end: number, fadeIn = 0.55, fadeOut = 0.55): number {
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

export function activeCueAt(t: number): CueDef | null {
  for (let i = 0; i < CUES.length; i++) {
    const c = CUES[i];
    if (t >= c.start - 0.08 && t <= c.end + 0.14) return c;
  }
  return null;
}

interface CameraKey {
  t: number;
  pos: [number, number, number];
  look: [number, number, number];
  fov: number;
}

const CAMERA_KEYS: readonly CameraKey[] = [
  // Act 01 (0–17.69s): Chaotic .env shards floating, sudden razor slice at 10.65s, hero Ring reveal
  { t: 0.0, pos: [2.8, 1.35, 8.6], look: [0.0, -0.1, 0.0], fov: 38 },
  { t: 5.5, pos: [-1.4, 0.95, 7.6], look: [0.0, 0.05, 0.0], fov: 37 },
  { t: 10.4, pos: [0.8, 0.55, 6.2], look: [0.0, 0.05, 0.0], fov: 36 },
  { t: 11.8, pos: [-2.1, 0.85, 10.4], look: [0.0, -0.82, 0.0], fov: 36 },
  { t: 17.2, pos: [1.8, 0.72, 10.2], look: [0.0, -0.82, 0.0], fov: 35 },

  // Act 02 (17.69–29.91s): All Paid AI APIs — wide 3/4 view showing single beam -> Ring -> 4 category modules
  { t: 18.4, pos: [-0.8, 1.2, 12.2], look: [0.75, -0.15, 0.0], fov: 36 },
  { t: 24.5, pos: [1.0, 1.05, 12.0], look: [0.85, -0.15, 0.0], fov: 36 },
  { t: 29.4, pos: [0.5, 1.15, 10.6], look: [0.2, -0.1, 0.0], fov: 36 },

  // Act 03 (29.91–43.15s): Subscriptions into Mode B Private Rail -> Claude Code, Cursor, Agents
  { t: 30.8, pos: [-1.6, 1.45, 10.8], look: [-0.35, -0.05, 0.0], fov: 35 },
  { t: 36.2, pos: [0.2, 1.05, 10.2], look: [0.15, -0.1, 0.0], fov: 35 },
  { t: 42.6, pos: [1.5, 1.25, 10.6], look: [0.35, -0.05, 0.0], fov: 35 },

  // Act 04 (43.15–54.15s): Agent Hard Spend Caps — push in tight on the $5.00 meter & guillotine slam at 49.65s
  { t: 44.0, pos: [-0.8, 1.35, 10.4], look: [0.1, -0.15, 0.0], fov: 35 },
  { t: 48.8, pos: [0.25, 0.85, 8.6], look: [0.0, 0.05, 0.0], fov: 34 },
  { t: 50.0, pos: [0.15, 0.72, 8.2], look: [0.0, 0.12, 0.0], fov: 34 },
  { t: 53.7, pos: [-0.7, 1.15, 10.4], look: [0.0, -0.1, 0.0], fov: 35 },

  // Act 05 (54.15–67.33s): 4 Native Dialects Canonical Prism — clean architectural elevation
  { t: 55.2, pos: [0.0, 0.75, 12.6], look: [0.0, 0.08, 0.0], fov: 35 },
  { t: 62.0, pos: [1.15, 0.85, 12.2], look: [0.0, 0.08, 0.0], fov: 35 },
  { t: 66.8, pos: [-0.6, 1.15, 12.4], look: [0.0, 0.05, 0.0], fov: 35 },

  // Act 06 (67.33–81.48s): 0% Markup P2P Market — exchange overview, then push cleanly to 0% comparison pillars
  { t: 68.2, pos: [-0.9, 1.35, 12.4], look: [0.0, 0.05, 0.0], fov: 35 },
  { t: 73.6, pos: [0.55, 1.15, 11.8], look: [0.0, 0.05, 0.0], fov: 35 },
  { t: 75.5, pos: [-0.5, 0.95, 10.8], look: [0.0, 0.1, 0.0], fov: 35 },
  { t: 80.8, pos: [0.25, 0.35, 7.6], look: [0.0, 0.0, 0.0], fov: 38 },

  // Act 07 (81.48–97.18s): ZDR Aperture Fly-Through -> SHA-256 Laser Sweep -> Centered Finale Hero Lockup
  { t: 82.8, pos: [0.0, 0.04, 3.4], look: [0.0, 0.0, -3.5], fov: 46 },
  { t: 84.5, pos: [0.0, -0.04, -0.8], look: [0.0, -0.06, -7.2], fov: 50 },
  { t: 86.2, pos: [0.55, 0.48, 9.2], look: [0.0, -0.1, 0.0], fov: 35 },
  { t: 89.2, pos: [0.12, 0.18, 9.6], look: [0.0, -0.25, 0.0], fov: 35 },
  { t: 91.2, pos: [0.0, -0.05, 11.2], look: [0.0, -0.68, 0.0], fov: 34 },
  { t: 97.18, pos: [0.0, -0.05, 11.7], look: [0.0, -0.68, 0.0], fov: 33 },
];

export interface CameraState {
  position: THREE.Vector3;
  lookAt: THREE.Vector3;
  fov: number;
}

const _pos = new THREE.Vector3();
const _look = new THREE.Vector3();

/** Evaluates Hermite-smoothed camera state with subtle cinema breathing and micro impact shake on Cap Slam. */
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

  const breathAmp = 0.036 * (1 - smootherstep(BEATS.finaleStart, BEATS.finaleStart + 2.5, clamped));
  const bx = Math.sin(clamped * 0.43) * breathAmp;
  const by = Math.cos(clamped * 0.31) * breathAmp * 0.6;

  // Crisp tactile camera impulse right at Chaos Slice (10.65s) and Guillotine Slam (49.65s)
  let shakeX = 0;
  let shakeY = 0;
  for (const hit of [BEATS.chaosSlice, BEATS.capSlam]) {
    const dt = clamped - hit;
    if (dt >= 0 && dt < 0.45) {
      const decay = Math.exp(-dt * 11.5) * 0.14;
      shakeX += Math.sin(dt * 95) * decay;
      shakeY += Math.cos(dt * 118) * decay * 1.25;
    }
  }

  _pos.set(blendPos(0) + bx + shakeX, blendPos(1) + by + shakeY, blendPos(2));
  _look.set(blendLook(0), blendLook(1), blendLook(2));
  const fov = k1.fov + (k2.fov - k1.fov) * u;

  return { position: _pos, lookAt: _look, fov };
}
