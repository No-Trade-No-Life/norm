import type { Env } from './env';
import { minBalanceNanos } from './env';
import type { ConsumerModelsMode, Principal } from './auth';
import type { GasMeter } from './gas';
import { fail } from './http';
import { base58 } from './ids';
import { nowSeconds } from './ids';
import { sha256Hex, utf8 } from './crypto';
import { availableNanos } from './store';

/**
 * 下游消费者密钥：`sk-norm-` + base58(32 字节随机)。
 *
 * 与 Ed25519 身份是两种不同的东西：签名身份证明「我是谁」，并且能管理自己的资源；
 * 消费者密钥只是一条程序凭据，拿去就能消费。走哪条上游是转发时的决定，不写在凭据里：
 * 自己的上游优先、公共池兜底、thread-id / session-id 粘住（见 store.resolveProvider）。
 * 库里只存 sha256，拖库拿不到明文。
 *
 * 明文只在创建与轮换的那一次响应里出现，之后只有 key_hint。
 */
const PREFIX = 'sk-norm-';

export function newConsumerKey(): string {
  return PREFIX + base58.encode(crypto.getRandomValues(new Uint8Array(32)));
}

export function consumerKeyHash(key: string): string {
  return sha256Hex(utf8(key));
}

/** 展示用提示：`sk-norm-abcd…wxyz`。8 个可见字符远不足以还原 258 位的密钥。 */
export function consumerKeyHint(key: string): string {
  return `${PREFIX}${key.slice(PREFIX.length, PREFIX.length + 4)}…${key.slice(-4)}`;
}

/**
 * Bearer 凭据 → 账户、余额快照与这把钥匙的全部策略（零写入、单次 JOIN 读）。
 *
 * 刻意不在这里写 `last_used_at`：如果后面的请求体不合法、钥匙被暂停/过期/超预算或没有可用
 * 上游，提前拒绝的请求应当产生 0 次 D1 写入。真正确认执行时再调 `touchConsumer` 并计入 Gas。
 *
 * 策略字段一次读全：转发面每一次请求都要判它们，多读一次就是给每次调用加一笔无谓的 D1 读。
 * `enabled` / `expires_at` / 预算这几种「不可用」刻意**不在这里回 401**——钥匙本身仍然有效，
 * `GET /v1/consumer` 要允许拿着它自查为什么不可用；401 只留给无效与已撤销的密钥。
 */
export async function principalFromConsumerKey(env: Env, key: string): Promise<Principal> {
  const row = await env.DB.prepare(
    `SELECT c.id, c.address, c.name, c.key_hint, c.created_at, c.last_used_at,
            c.enabled, c.expires_at, c.budget_nanos, c.spent_nanos,
            c.allow_own_providers, c.allow_market, c.max_rate_bps, c.models_mode,
            p.recharge_nanos, p.earn_nanos,
            p.gas_spend_nanos, p.token_spend_nanos, p.withdraw_nanos
       FROM consumers c
       JOIN principals p ON p.address = c.address
      WHERE c.key_sha256 = ? AND c.revoked_at IS NULL`,
  )
    .bind(consumerKeyHash(key))
    .first<{
      id: string;
      address: string;
      name: string;
      key_hint: string;
      created_at: number;
      last_used_at: number | null;
      enabled: number;
      expires_at: number | null;
      budget_nanos: number | null;
      spent_nanos: number;
      allow_own_providers: number;
      allow_market: number;
      max_rate_bps: number | null;
      models_mode: ConsumerModelsMode;
      recharge_nanos: number;
      earn_nanos: number;
      gas_spend_nanos: number;
      token_spend_nanos: number;
      withdraw_nanos: number;
    }>();
  if (!row) fail(401, 'consumer_key_invalid', '消费者密钥无效或已撤销');

  return {
    address: row.address,
    consumerId: row.id,
    balanceNanos: availableNanos(row),
    consumerLastUsedAt: row.last_used_at,
    consumerName: row.name,
    consumerKeyHint: row.key_hint,
    consumerCreatedAt: row.created_at,
    enabled: row.enabled === 1,
    expiresAt: row.expires_at,
    budgetNanos: row.budget_nanos,
    spentNanos: row.spent_nanos,
    allowOwnProviders: row.allow_own_providers === 1,
    allowMarket: row.allow_market === 1,
    maxRateBps: row.max_rate_bps,
    modelsMode: row.models_mode,
  };
}

/**
 * 钥匙的可用性守卫（暂停 / 过期 / 预算耗尽）：四条推理路由在入口统一调用一次。
 *
 * 0 次 D1 读、0 次写入、0 次上游：三个判定都用鉴权时已经读到的字段，所以被挡下的请求
 * 连一笔 D1 都不产生。预算检查刻意**不受自转自垫付豁免**：预算是这把钥匙的硬顶，
 * 与「Gas 由谁垫付」是两件事。
 */
export function assertConsumerUsable(env: Env, principal: Principal, nowSec: number = nowSeconds()): void {
  if (!principal.enabled) {
    fail(403, 'consumer_disabled', `消费者密钥「${principal.consumerName}」已被暂停：到「下游消费者」页重新启用后再调用`);
  }
  if (principal.expiresAt !== null && nowSec >= principal.expiresAt) {
    fail(
      403,
      'consumer_expired',
      `消费者密钥「${principal.consumerName}」已于 ${new Date(principal.expiresAt * 1000).toISOString()} 过期：调整 expires_at 或轮换一把新钥匙`,
    );
  }
  if (
    principal.budgetNanos !== null &&
    principal.budgetNanos - principal.spentNanos < minBalanceNanos(env)
  ) {
    const remaining = Math.max(principal.budgetNanos - principal.spentNanos, 0);
    fail(
      402,
      'consumer_budget_exceeded',
      `消费者密钥「${principal.consumerName}」的预算已用尽：已用 ${principal.spentNanos} / 上限 ${principal.budgetNanos} 纳美元，剩余 ${remaining} 纳美元低于安全阈值。调高 budget_nanos、重置预算或改用另一把钥匙`,
    );
  }
}

/**
 * 型号白名单守卫：解析出 `model` 之后调用。
 *
 * `models_mode === 'all'` 时**0 查询**（这是绝大多数钥匙的形态，转发路径不该为它多读一行）；
 * `allowlist` 时按 (consumer_id, model) 主键点查 1 行，并把实测行读计入 Gas。
 */
export async function assertConsumerModel(
  env: Env,
  principal: Principal,
  model: string,
  gas?: GasMeter,
): Promise<void> {
  if (principal.modelsMode !== 'allowlist') return;
  const name = model.trim();
  const { results, meta } = await env.DB.prepare(
    'SELECT 1 AS found FROM consumer_models WHERE consumer_id = ? AND model = ?',
  )
    .bind(principal.consumerId, name)
    .all<{ found: number }>();
  gas?.report(meta);
  if (results.length === 0) {
    fail(
      403,
      'model_not_allowed',
      `消费者密钥「${principal.consumerName}」的型号白名单里没有 ${name}：到「下游消费者」页把它加进白名单，或把 models_mode 改回 all`,
    );
  }
}

/** 一把钥匙的白名单型号（按字典序，纯读）。 */
export async function listConsumerModels(env: Env, consumerId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    'SELECT model FROM consumer_models WHERE consumer_id = ? ORDER BY model ASC',
  )
    .bind(consumerId)
    .all<{ model: string }>();
  return results.map((row) => row.model);
}

/**
 * 批量取多把钥匙的白名单：管理面列表一次查完，不做 N+1。
 *
 * 传空数组时**不发查询**（全部钥匙都是 `models_mode = 'all'` 的常见情形 0 读）。
 */
export async function listConsumerModelsOf(
  env: Env,
  consumerIds: readonly string[],
): Promise<Map<string, string[]>> {
  const byConsumer = new Map<string, string[]>();
  if (consumerIds.length === 0) return byConsumer;
  const placeholders = consumerIds.map(() => '?').join(', ');
  const { results } = await env.DB.prepare(
    `SELECT consumer_id, model FROM consumer_models
      WHERE consumer_id IN (${placeholders})
      ORDER BY consumer_id ASC, model ASC`,
  )
    .bind(...consumerIds)
    .all<{ consumer_id: string; model: string }>();
  for (const row of results) {
    const list = byConsumer.get(row.consumer_id);
    if (list === undefined) byConsumer.set(row.consumer_id, [row.model]);
    else list.push(row.model);
  }
  return byConsumer;
}

/** 白名单同步的集合运算：去重、trim、忽略空串；返回「要加」「要删」两个差集。 */
export function modelListDiff(
  current: readonly string[],
  next: readonly string[],
): { add: string[]; remove: string[] } {
  const before = new Set(current);
  const after = new Set(next.map((model) => model.trim()).filter((model) => model.length > 0));
  return {
    add: [...after].filter((model) => !before.has(model)),
    remove: [...before].filter((model) => !after.has(model)),
  };
}

const SECONDS_PER_DAY = 86_400;

/**
 * 按 UTC 自然日节流 `consumers.last_used_at`：
 * 从未使用或跨了 UTC 日期才写一次（每把钥匙每天最多 1 行 D1 写，同日后续调用 0 写、+0 Gas）。
 */
export function needsConsumerTouch(lastUsedAt: number | null, nowSec: number): boolean {
  if (lastUsedAt === null) return true;
  return Math.floor(lastUsedAt / SECONDS_PER_DAY) !== Math.floor(nowSec / SECONDS_PER_DAY);
}

/**
 * 记录下游密钥最近使用时间（1 行 D1 写，last_used_at 非索引列）。
 * 仅在确认要执行请求且跨日/首次使用时调用，并由调用方计入 GasMeter。
 */
export async function touchConsumer(env: Env, consumerId: string): Promise<void> {
  await env.DB.prepare('UPDATE consumers SET last_used_at = ? WHERE id = ?')
    .bind(Math.floor(Date.now() / 1000), consumerId)
    .run();
}
