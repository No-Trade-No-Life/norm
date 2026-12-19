/**
 * Microsoft Edge TTS DRM 令牌模块（Sec-MS-GEC v2 与 MUID）。
 *
 * 微软自 2026 年 10 月起强制启用 v2 格式：`<16位大写十六进制 CS64>-<64位大写十六进制修改版 SHA-256>`，
 * 配合 `Sec-MS-GEC-Version=2-143.0.3650.75`。纯 TypeScript 32 位运算实现，零外部依赖，兼容 Workers 边缘运行时。
 */
export const EDGE_TTS_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
export const EDGE_TTS_CHROMIUM_MAJOR = '143';
export const EDGE_TTS_CHROMIUM_FULL = '143.0.3650.75';
export const EDGE_TTS_SEC_MS_GEC_VERSION = `2-${EDGE_TTS_CHROMIUM_FULL}`;

const WIN_EPOCH_SECONDS = 11_644_473_600;
const EDGE_WS_TIMEOUT_MS = 30_000;
const EDGE_MAX_CHUNK_CHARS = 2000;

const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;

const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a,
  0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
] as const;

const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba,
  0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33,
  0xd258b060, 0x72766564,
] as const;

const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_CONSTANTS = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15),
] as const;
const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0;

const CS64_COEFFICIENTS: ReadonlyArray<readonly [number, number]> = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
];
const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

const encoder = new TextEncoder();

const rotr = (value: number, bits: number): number => ((value >>> bits) | (value << (32 - bits))) >>> 0;
const rol16 = (value: number): number => ((value << 16) | (value >>> 16)) >>> 0;
const sigma0 = (value: number): number => (rotr(value, 7) ^ rotr(value, 18) ^ (value >>> 3)) >>> 0;
const sigma1 = (value: number): number => (rotr(value, 17) ^ rotr(value, 19) ^ (value >>> 10)) >>> 0;

function expandSchedule(words: number[], firstWord = 16): void {
  for (let i = firstWord; i < 64; i += 1) {
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) >>> 0;
  }
}

function sha256Rounds(state: readonly number[], words: readonly number[], firstRound = 0): number[] {
  let [a, b, c, d, e, f, g, h] = state;
  const k = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
  for (let i = firstRound; i < 64; i += 1) {
    const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
    const ch = (g ^ (e & (f ^ g))) >>> 0;
    const t1 = (h + s1 + ch + k[i] + words[i]) >>> 0;
    const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
    const maj = ((a & b) | (c & (a | b))) >>> 0;
    const t2 = (s0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  return [a, b, c, d, e, f, g, h];
}

function modifiedSha256(data: Uint8Array): Uint8Array {
  const words = new Array<number>(64).fill(0);
  words[14] = ((data[0] << 16) | (data[1] << 8) | data[2]) >>> 0;
  words[15] = ((data[3] << 24) | (data[4] << 16) | (data[5] << 8) | data[6]) >>> 0;
  for (let i = 16; i < 30; i += 1) {
    let val: number = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      const s1 = sigma1(words[i - 2]);
      val = (val + (i === 16 ? ((s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0) : s1)) >>> 0;
    }
    if (i - 7 >= 14) val = (val + words[i - 7]) >>> 0;
    if (i - 15 >= 14) {
      const s0 = sigma0(words[i - 15]);
      val = (val + (i === 29 ? ((s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0) : s0)) >>> 0;
    }
    words[i] = val >>> 0;
  }
  words[30] =
    (sigma1(words[28]) + words[23] + sigma0(words[15]) + words[14] + SHA256_ADJUSTMENT - SHA256_ROUND_CONSTANTS[14]) >>>
    0;
  expandSchedule(words, 31);
  let state = sha256Rounds(SHA256_STATE, words, 14).map((word, idx) => (SHA256_INITIAL[idx] + word) >>> 0);

  const tail = data.subarray(7);
  const length = 57 + data.length;
  const zeroLen = (((55 - length) % 64) + 64) % 64;
  const padded = new Uint8Array(tail.length + 1 + zeroLen + 8);
  padded.set(tail, 0);
  padded[tail.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setBigUint64(padded.length - 8, BigInt(length) * 8n, false);

  for (let offset = 0; offset < padded.length; offset += 64) {
    const blockWords = new Array<number>(64).fill(0);
    for (let j = 0; j < 16; j += 1) blockWords[j] = dv.getUint32(offset + j * 4, false);
    expandSchedule(blockWords, 16);
    const working = sha256Rounds(state, blockWords, 0);
    state = state.map((s, idx) => (s + working[idx]) >>> 0);
  }
  const out = new Uint8Array(32);
  const outDv = new DataView(out.buffer);
  for (let idx = 0; idx < 8; idx += 1) outDv.setUint32(idx * 4, state[idx], false);
  return out;
}

function cs64Digest(data: Uint8Array, digest: Uint8Array): Uint8Array {
  const digestView = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const keyA = (digestView.getUint32(0, true) | 1) >>> 0;
  const keyB = (digestView.getUint32(4, true) | 1) >>> 0;
  const factors: readonly [number, number] = [
    Math.imul(keyA, CS64_FACTOR) >>> 0,
    Math.imul(keyB, CS64_FACTOR) >>> 0,
  ];
  const terms = CS64_COEFFICIENTS.map(([coeff], i) => Math.imul(coeff, factors[i & 1]) >>> 0);
  const offsets = CS64_COEFFICIENTS.map(([, offset]) => offset >>> 0);

  const prefixed = new Uint8Array(1 + data.length);
  prefixed.set(data, 1);
  const padLen = (4 - (prefixed.length % 4)) % 4;
  const buf = new Uint8Array(prefixed.length + padLen);
  buf.set(prefixed, 0);
  const dv = new DataView(buf.buffer);
  const leWords: number[] = [];
  for (let offset = 0; offset < buf.length; offset += 4) leWords.push(dv.getUint32(offset, true));
  if (leWords.length % 2 === 1) leWords.push(0);

  for (let i = 0; i < leWords.length; i += 1) {
    const word = leWords[i];
    let term = Math.imul(word, (i & 1) === 0 ? keyA : keyB) >>> 0;
    let offset = Math.imul(rol16(word), (i & 1) === 0 ? 0xef0569fb : 0xc31713db) >>> 0;
    if (i === 0) {
      term = (term + Math.imul(CS64_ADJUSTMENT0, factors[0])) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term);
    offsets.push(offset);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];
    let t = rol16((offsets[i] + x) >>> 0);
    let q = Math.imul(t, 0x76f50f34) >>> 0;
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;
    t = rol16((offsets[i + 1] + y) >>> 0);
    q = Math.imul(t, 0x1881ce3c) >>> 0;
    swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (Math.imul(state, keyA) + x) >>> 0;
    state = Math.imul(rol16(state), 0xcf98b111) >>> 0;
    state = Math.imul(rol16(state), 0x87085b9f) >>> 0;
    state = Math.imul(rol16(state), 0x12ceb96d) >>> 0;
    state = Math.imul(rol16(state), 0x257e1d83) >>> 0;
    acc = (acc + state) >>> 0;
    t = (Math.imul(state, keyB) + y) >>> 0;
    t = Math.imul(rol16(t), 0xa27416f5) >>> 0;
    t = Math.imul(rol16(t), 0xd38396ff) >>> 0;
    state = Math.imul(rol16(Math.imul(rol16(t), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0;
    acc = (acc + state) >>> 0;
  }

  const out = new Uint8Array(8);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, (swapLast ^ state) >>> 0, true);
  outDv.setUint32(4, (swapAcc ^ acc) >>> 0, true);
  return out;
}

function toHexUpper(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out.toUpperCase();
}

/** 生成随机 16 字节大写 MUID Cookie。 */
export function generateEdgeMuid(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toHexUpper(bytes);
}

/**
 * 生成 Sec-MS-GEC v2 令牌（`<16 hex CS64>-<64 hex modified SHA-256>`）。
 *
 * 按 Windows FileTime 向下对齐到 5 分钟（300 秒）边界，再转为 100ns ticks。
 */
export function generateEdgeSecMsGec(unixSeconds: number = Date.now() / 1000): string {
  let ticks = Math.floor(unixSeconds) + WIN_EPOCH_SECONDS;
  ticks -= ticks % 300;
  const ticks100ns = Math.round(ticks * 1e7);
  const payload = encoder.encode(`${ticks100ns}${EDGE_TTS_TRUSTED_CLIENT_TOKEN}`);
  const digest = modifiedSha256(payload);
  const cs64 = cs64Digest(payload, digest);
  return `${toHexUpper(cs64)}-${toHexUpper(digest)}`;
}

