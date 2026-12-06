import type { Env } from './env';
import { ALLOW_OVERDRAFT } from './gas';
import { logError } from './log';

/**
 * 边缘限速：Cloudflare 原生 Workers Rate Limiting Binding。
 *
 * 两层，都是**每 PoP 本地计数**：不读写 D1、不跨机房同步、不额外收费，代价是计数只覆盖
 * 单个机房的一小段时间窗（跨机房的全站精确配额不在这里做——那是 D1 的活，而 D1 写正是
 * 这两层要保护的东西）。
 *
 *   1. `SITE_RATE_LIMITER`：全站级宽限流，挡住极端泛洪与恶意递归；
 *   2. `GAS_FRONT_LIMITER`：零余额账户「自转自免费垫付 Gas」的全站速率上限。
 *      有余额的账户完全不经过这个桶，所以正常付费用户不受任何影响。
 */

/** 全站限速桶的键：只有一个桶，所有面（管理面 + 转发面）共用同一份计数。 */
export const SITE_RATE_LIMIT_KEY = 'site';

/** 超限后建议客户端等待的秒数，与 `wrangler.jsonc` 里 `SITE_RATE_LIMITER` 的周期对齐。 */
export const SITE_RATE_LIMIT_RETRY_AFTER = 10;

/** 免费 Gas 垫付桶的键：全站共享一个速率上限。 */
export const GAS_FRONT_LIMIT_KEY = 'gas-front';

/**
 * 全站级宽限流：`true` 放行，`false` 说明这一 PoP 在窗口内已经超限。
 *
 * 未绑定限流器（单测 / 自部署）时直接放行；限流器自身偶发异常也**fail-open**：
 * 限速是保护层，不是正确性依赖，绝不因为它自己抖动而把整个站点误杀。
 */
export async function checkSiteRateLimit(env: Env): Promise<boolean> {
  const limiter = env.SITE_RATE_LIMITER;
  if (!limiter) return true;
  try {
    const outcome = await limiter.limit({ key: SITE_RATE_LIMIT_KEY });
    return outcome.success;
  } catch (error) {
    logError('site_rate_limit_error', error);
    return true;
  }
}

/**
 * 这一单还允不允许动用「站点免费垫付 Gas」。
 *
 * **只有需要垫付时才消耗 `GAS_FRONT_LIMITER`**：账户余额够（`availableNanos >= minBalance`）
 * 或处于欠费模式时直接放行，一次都不调用限流器——限流桶只保护站点替零余额账户付出去的那部分
 * Gas，不该让正常付费的用户为它排队。
 *
 * 与 `checkSiteRateLimit` 一样：未绑定或限流器异常时 fail-open。
 */
export async function allowGasFronting(
  env: Env,
  availableNanos: number,
  minBalance: number,
  allowOverdraft = ALLOW_OVERDRAFT,
): Promise<boolean> {
  if (allowOverdraft || availableNanos >= minBalance) return true;
  const limiter = env.GAS_FRONT_LIMITER;
  if (!limiter) return true;
  try {
    const outcome = await limiter.limit({ key: GAS_FRONT_LIMIT_KEY });
    return outcome.success;
  } catch (error) {
    logError('gas_front_rate_limit_error', error);
    return true;
  }
}
