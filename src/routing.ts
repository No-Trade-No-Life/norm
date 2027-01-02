/**
 * 挑哪条上游：整块策略都在这里，纯函数，没有 IO。
 *
 * 进来的候选已经过一道模型筛（见 narrowToServingModel）：能不能跑这个型号是前提，
 * 下面三条只决定「在能跑的里面选谁」。
 *
 * 三条规则，按顺序：
 *
 *   1. 自有优先 —— 候选里只要有一条自己名下的，公共池就整批退出。池子是兜底，
 *      不是「优先级低一点」：优先级低的池子会让一部分请求悄悄花在站点的密钥上。
 *   2. 会话粘住 —— 同一个 thread-id / session-id 在候选不变时永远落在同一条上游上。
 *      没有亲和键的请求按 rendezvous 随机摊开。
 *   3. rendezvous 而不是取模 —— 候选集增减时只有该搬的那部分会话会搬家，
 *      取模会把几乎所有会话一次性搬到另一台上去。
 *
 * 这一层不知道 D1、不知道请求、不知道 HTTP 状态码：那些在 store.resolveProvider 里。
 */
import { hostOf } from './base-urls';
import type { Dialect } from './codecs';
import { sha256Hex, utf8 } from './crypto';

/** 亲和键：thread-id 优先，其次 session-id。两者都没有 = 这次请求不粘。 */
const AFFINITY_HEADERS = ['thread-id', 'session-id'] as const;

export type AffinityKey = {
  /** 键来自哪个头。只用于回话与排错，不参与选择。 */
  source: (typeof AFFINITY_HEADERS)[number];
  value: string;
};

export function affinityKeyOf(headers: { get(name: string): string | null }): AffinityKey | null {
  for (const source of AFFINITY_HEADERS) {
    const value = headers.get(source)?.trim();
    if (value) return { source, value };
  }
  return null;
}

/** 精确锁定上游的请求头：未传或空白走常规选址（自有优先 / 最低价撮合 / 亲和）。 */
export const PINNED_PROVIDER_HEADER = 'X-Norm-Provider-Id';

export function pinnedProviderIdOf(headers: { get(name: string): string | null }): string | null {
  const value = headers.get(PINNED_PROVIDER_HEADER)?.trim();
  return value ? value : null;
}

/** 亲和表的键：先把账户拼进去再哈希，所以它是「这个账户的这个会话」，不是全站一把。 */
export function affinityHash(address: string, key: string): string {
  return sha256Hex(utf8(`${address}|${key}`));
}

/** 亲和条目还有效吗：过期就等于没记住，下一次按候选重挑。 */
export function affinityFresh(expiresAt: number, now: number): boolean {
  return expiresAt > now;
}

/** 自有上游优先级边界：有界整数，支持负数，默认 0，数值越大越优先。 */
export const MIN_PROVIDER_PRIORITY = -1000;
export const MAX_PROVIDER_PRIORITY = 1000;
export const DEFAULT_PROVIDER_PRIORITY = 0;

/**
 * 自有上游优先级收窄：数值越大越优先，默认 0，支持负数（如给纯兜底渠道设为 -10）。
 * 只留下当前候选中 priority 最高的一档；同档多条全部保留，交给会话粘性与 rendezvous 均摊。
 * 仅作用于自有上游集合（公开市场仍按最低价撮合，互不干扰）。
 */
export function narrowToHighestPriority<T extends { priority: number }>(
  candidates: readonly T[],
): readonly T[] {
  if (candidates.length <= 1) return candidates;
  let best = -Infinity;
  for (const candidate of candidates) {
    if (candidate.priority > best) best = candidate.priority;
  }
  return candidates.filter((candidate) => candidate.priority === best);
}

/** 自有优先：有自有候选就只留自有的；一条都没有时原样返回（请求落到池子上）。 */
export function narrowToOwned<T extends { address: string }>(candidates: readonly T[], me: string): readonly T[] {
  const owned = candidates.filter((candidate) => candidate.address === me);
  return owned.length > 0 ? owned : candidates;
}

/**
 * 信任白名单过滤：
 *   - 自己名下的上游默认受信任，直接保留；
 *   - 公共池里的他人上游仅在主机名命中当前用户白名单时才保留，未命中绝不参与兜底。
 */
export function narrowToTrusted<T extends { address: string; base_url: string }>(
  candidates: readonly T[],
  me: string,
  trustedHosts: ReadonlySet<string>,
): readonly T[] {
  return candidates.filter((candidate) => candidate.address === me || trustedHosts.has(hostOf(candidate.base_url)));
}

/**
 * 按模型筛候选：这一层只认「谁有它」，别的都不问。
 *
 * 三句话：
 *
 *   1. 清单抓过、里面没有这个型号 → 这条候选这次不参与。它不是「优先级低一点」，
 *      是跑不了；把它留在候选里，下游拿到的就是上游的 400 原话。
 *   2. 清单从没抓到过 → 留着。没有证据不等于有证据说没有：新加的上游、或者清单端点
 *      答不上话的那条，不该因为一张空表被判死刑。
 *   3. 筛完一条不剩 → 返回空，由调用方说出「没有上游提供这个模型」，而不是把请求丢给
 *      一条明知道没有它的上游。
 *
 * `known` 与 `serving` 分开收，是因为调用方只查了一次库：一条 provider_models 的左连接
 * 同时给出「清单抓过没有」与「有没有这个型号」，这里不该再去问第二遍。
 */
export function narrowToServingModel<T extends { id: string }>(
  candidates: readonly T[],
  coverage: { known: ReadonlySet<string>; serving: ReadonlySet<string> },
): readonly T[] {
  const serving = candidates.filter((candidate) => coverage.serving.has(candidate.id));
  if (serving.length > 0) return serving;
  // 一条都不认这个型号：只有清单未知的还值得一试。
  return candidates.filter((candidate) => !coverage.known.has(candidate.id));
}

/**
 * 按卖单报价筛掉超出 BUY LIMIT 的候选，并在可成交候选中优先撮合最低价：
 *   - 仅作用于他人/公共池候选（自有上游在进入前已由 narrowToOwned 独占）；
 *   - 公共池未单独标倍率的行按 10000 bps（100% 官方价）计；
 *   - 若所有候选都高于 buyLimitBps，返回空数组和全量最低报价 minBps，交由调用方报 409 buy_limit_exceeded；
 *   - 同价多条候选全部保留，交给会话粘性与 rendezvous 稳定分摊。
 */
export function narrowToLowestPrice<T extends { id: string }>(
  candidates: readonly T[],
  rateOf: (candidate: T) => number,
  buyLimitBps: number | null,
): { matched: T[]; minBps: number | null } {
  if (candidates.length === 0) return { matched: [], minBps: null };
  let overallMin = Infinity;
  const priced = candidates.map((candidate) => {
    const bps = rateOf(candidate);
    if (bps < overallMin) overallMin = bps;
    return { candidate, bps };
  });
  const affordable =
    buyLimitBps === null ? priced : priced.filter((entry) => entry.bps <= buyLimitBps);
  if (affordable.length === 0) {
    return { matched: [], minBps: Number.isFinite(overallMin) ? overallMin : null };
  }
  let bestBps = Infinity;
  for (const entry of affordable) {
    if (entry.bps < bestBps) bestBps = entry.bps;
  }
  return {
    matched: affordable.filter((entry) => entry.bps === bestBps).map((entry) => entry.candidate),
    minBps: Number.isFinite(overallMin) ? overallMin : null,
  };
}

/**
 * 同档候选内的方言偏好收窄（位于自有优先级 / 公开市场最低价之后、亲和与 rendezvous 之前）：
 *   1. 同方言直通优先：命中与入站 `preferredDialect` 相同的上游时，零桥接、零额外桥接 Gas、语义保真度最高；
 *   2. 避开 Legacy `openai-chat`：若全部候选都需要跨方言桥接，但存在现代方言（`openai-responses` /
 *      `anthropic-messages` / `google-gemini`）与 `openai-chat` 并存，优先淘汰 `openai-chat`。
 *
 * 从不推翻自有优先、用户手动 priority 或公开市场最低价，只在同等平手的候选里择优。
 */
export function narrowByDialectPreference<T>(
  candidates: readonly T[],
  dialectOf: (candidate: T) => Dialect,
  preferredDialect?: Dialect,
): readonly T[] {
  if (candidates.length <= 1 || preferredDialect === undefined) return candidates;
  const sameShape = candidates.filter((candidate) => dialectOf(candidate) === preferredDialect);
  if (sameShape.length > 0) return sameShape;
  const modern = candidates.filter((candidate) => dialectOf(candidate) !== 'openai-chat');
  return modern.length > 0 ? modern : candidates;
}

/**
 * rendezvous（最高随机权重）：同一个 seed 在候选不变时永远选中同一条，
 * 候选变化时只有落在被移除那条上的会话会搬家。
 *
 * 调用方保证 candidates 非空——「一条都没有」是业务错误，在这里表达不了。
 */
export function pickByRendezvous<T extends { id: string }>(candidates: readonly T[], seed: string): T {
  let best = candidates[0];
  let bestWeight = -1;
  for (const candidate of candidates) {
    // 稳定且与运行环境无关：两个 Worker 上同一个 (seed, id) 必须得到同一个数。
    const weight = fnv1a(`${seed}|${candidate.id}`);
    if (weight > bestWeight) {
      best = candidate;
      bestWeight = weight;
    }
  }
  return best;
}

/** FNV-1a 32 位：只用来打分，不用于任何密码学用途。 */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}
