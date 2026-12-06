import { Hono, type Context } from 'hono';
import type { Env } from '../env';
import { minBalanceNanos } from '../env';
import type { Principal } from '../auth';
import { listConsumerModels } from '../consumers';
import { nowSeconds } from '../ids';

type ConsumerContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

/**
 * 转发面自查：`GET /v1/consumer`。
 *
 * 一把下游钥匙拿自己就能问「我是谁、我为什么调不动」——这把钥匙的名字、策略、预算与用量。
 * 它存在的理由很具体：暂停、过期、预算耗尽都**不是**鉴权失败（那些仍然 401），
 * 所以不能让用户拿着一把被停用的钥匙去猜自己错在哪。
 *
 * 三条硬约束：
 *   1. **纯读**：0 次 D1 写、0 Gas、不更新 `last_used_at`——查一次不该花掉一分钱，
 *      也不该让「自查」变成一次消费；
 *   2. 即使已停用 / 已过期 / 预算耗尽也回 200：这三种状态正是它要回答的问题；
 *   3. **隐私边界**：只回答这把钥匙自己的事，绝不带出主账户余额（`principals`）或任何
 *      主账户的其他资源——钥匙是发给程序的，程序不该因为拿到钥匙就看到账户全貌。
 */
export const consumerRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

consumerRoutes.get('/consumer', async (c: ConsumerContext) => {
  const principal = c.get('principal');
  const now = nowSeconds();
  const models = principal.modelsMode === 'allowlist' ? await listConsumerModels(c.env, principal.consumerId) : [];
  const remaining =
    principal.budgetNanos === null ? null : Math.max(principal.budgetNanos - principal.spentNanos, 0);
  const exhausted =
    principal.budgetNanos !== null &&
    principal.budgetNanos - principal.spentNanos < minBalanceNanos(c.env);

  return c.json({
    id: principal.consumerId,
    name: principal.consumerName,
    key_hint: principal.consumerKeyHint,
    enabled: principal.enabled,
    expires_at: principal.expiresAt,
    expired: principal.expiresAt !== null && now >= principal.expiresAt,
    budget_nanos: principal.budgetNanos,
    spent_nanos: principal.spentNanos,
    remaining_nanos: remaining,
    budget_exhausted: exhausted,
    allow_own_providers: principal.allowOwnProviders,
    allow_market: principal.allowMarket,
    max_rate_bps: principal.maxRateBps,
    models_mode: principal.modelsMode,
    models,
    created_at: principal.consumerCreatedAt,
    last_used_at: principal.consumerLastUsedAt,
  });
});
