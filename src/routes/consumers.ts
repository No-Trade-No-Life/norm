import { Hono } from 'hono';
import type { ConsumerModelsMode, Identity } from '../auth';
import type { Env } from '../env';
import {
  consumerKeyHash,
  consumerKeyHint,
  listConsumerModels,
  listConsumerModelsOf,
  modelListDiff,
  newConsumerKey,
} from '../consumers';
import { fail } from '../http';
import { nowSeconds, randomToken } from '../ids';
import { MAX_PRICE_RATE_BPS } from '../pricing';

/**
 * 下游消费者策略在库里的那一行：凭据本身（key_sha256 绝不外回）+ 全部策略列。
 *
 * `enabled` / `allow_*` 在 SQLite 里是 0/1，出口统一转成布尔：策略是给人配置的，
 * 不该让每个调用方自己记得「1 是真」。
 */
type ConsumerPolicyRow = {
  id: string;
  name: string;
  key_hint: string;
  enabled: number;
  expires_at: number | null;
  budget_nanos: number | null;
  spent_nanos: number;
  allow_own_providers: number;
  allow_market: number;
  max_rate_bps: number | null;
  models_mode: ConsumerModelsMode;
  created_at: number;
  last_used_at: number | null;
};

/** 出口形状：列表、单条、创建与更新都用它，绝不回 key_sha256。 */
export type ConsumerView = {
  id: string;
  name: string;
  key_hint: string;
  enabled: boolean;
  expires_at: number | null;
  budget_nanos: number | null;
  spent_nanos: number;
  allow_own_providers: boolean;
  allow_market: boolean;
  max_rate_bps: number | null;
  models_mode: ConsumerModelsMode;
  models: string[];
  created_at: number;
  last_used_at: number | null;
};

/**
 * 列表与更新都逐列写出：SELECT * 会把 key_sha256 顺手带出去，而它虽然不是明文，
 * 却把「哪把钥匙属于这一行」变成了可下载的指纹，前端一行都不需要它。
 */
const POLICY_COLUMNS = `id, name, key_hint, enabled, expires_at, budget_nanos, spent_nanos,
       allow_own_providers, allow_market, max_rate_bps, models_mode, created_at, last_used_at`;

function viewOf(row: ConsumerPolicyRow, models: readonly string[]): ConsumerView {
  return {
    id: row.id,
    name: row.name,
    key_hint: row.key_hint,
    enabled: row.enabled === 1,
    expires_at: row.expires_at,
    budget_nanos: row.budget_nanos,
    spent_nanos: row.spent_nanos,
    allow_own_providers: row.allow_own_providers === 1,
    allow_market: row.allow_market === 1,
    max_rate_bps: row.max_rate_bps,
    models_mode: row.models_mode,
    // `models_mode = 'all'` 时白名单没有意义：回空数组，别让人误以为它真的只允许这几个。
    models: row.models_mode === 'allowlist' ? [...models] : [],
    created_at: row.created_at,
    last_used_at: row.last_used_at,
  };
}

/** 两个上游开关不能同时关掉——那样这把钥匙一条上游都走不了，只会在调用时撞 403。 */
function assertRoutePolicy(allowOwnProviders: boolean, allowMarket: boolean): void {
  if (!allowOwnProviders && !allowMarket) {
    fail(
      400,
      'policy_invalid',
      'allow_own_providers 与 allow_market 不能同时为 false：那把钥匙将没有任何可走的上游。至少放开一边',
    );
  }
}

function optionalBoolean(value: unknown, code: string, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') fail(400, code, `${label} 必须是布尔值`);
  return value;
}

/** `expires_at`：正整数 Unix 秒，或 null（永不过期）。 */
function parseExpiresAt(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    fail(400, 'expires_at_invalid', 'expires_at 必须是正整数 Unix 秒（或 null 表示永不过期）');
  }
  return value;
}

/** `budget_nanos`：非负安全整数纳美元，或 null（无上限）。 */
function parseBudgetNanos(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(400, 'budget_invalid', 'budget_nanos 必须是非负安全整数（纳美元），或 null 表示无上限');
  }
  return value;
}

/** `budget_delta_nanos`：非零安全整数，正数加预算、负数减预算。 */
function parseBudgetDelta(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value === 0) {
    fail(400, 'budget_delta_invalid', 'budget_delta_nanos 必须是非零安全整数（纳美元），正数增加、负数减少');
  }
  return value;
}

/** `max_rate_bps`：1..10000 的整数基点，或 null（继承主账户 BUY LIMIT）。 */
function parseMaxRateBps(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_PRICE_RATE_BPS) {
    fail(
      400,
      'max_rate_bps_invalid',
      `max_rate_bps 必须是 1..${MAX_PRICE_RATE_BPS} 的整数（100 bps = 1%），或 null 表示继承主账户 BUY LIMIT`,
    );
  }
  return value;
}

function parseModelsMode(value: unknown): ConsumerModelsMode | undefined {
  if (value === undefined) return undefined;
  if (value !== 'all' && value !== 'allowlist') {
    fail(400, 'models_mode_invalid', "models_mode 只能是 'all' 或 'allowlist'");
  }
  return value;
}

/** 白名单：去重、trim、忽略空串；不是字符串数组就 400。 */
function parseModels(value: unknown): string[] {
  if (!Array.isArray(value)) fail(400, 'models_invalid', 'models 必须是字符串数组');
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') fail(400, 'models_invalid', 'models 必须是字符串数组');
    const model = item.trim();
    if (model.length > 0) seen.add(model);
  }
  return [...seen];
}

async function findConsumer(env: Env, address: string, id: string): Promise<ConsumerPolicyRow | null> {
  return env.DB.prepare(
    `SELECT ${POLICY_COLUMNS} FROM consumers WHERE id = ? AND address = ? AND revoked_at IS NULL`,
  )
    .bind(id, address)
    .first<ConsumerPolicyRow>();
}

/** 白名单落库：按集合 diff 同步，清单没变就 0 次写库。 */
async function syncModels(env: Env, consumerId: string, models: readonly string[]): Promise<void> {
  const current = await listConsumerModels(env, consumerId);
  const diff = modelListDiff(current, models);
  if (diff.remove.length === 0 && diff.add.length === 0) return;
  if (diff.remove.length > 0) {
    await env.DB.prepare(
      `DELETE FROM consumer_models WHERE consumer_id = ? AND model IN (${diff.remove.map(() => '?').join(', ')})`,
    )
      .bind(consumerId, ...diff.remove)
      .run();
  }
  if (diff.add.length > 0) {
    const at = nowSeconds();
    const values = diff.add.map(() => '(?, ?, ?)').join(', ');
    await env.DB.prepare(
      `INSERT OR IGNORE INTO consumer_models (consumer_id, model, created_at) VALUES ${values}`,
    )
      .bind(...diff.add.flatMap((model) => [consumerId, model, at]))
      .run();
  }
}

export const consumerRoutes = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();

/**
 * 列出账户名下所有未撤销的钥匙，连同它们的完整策略。
 *
 * 白名单型号一次批量查完（`listConsumerModelsOf`），不做 N+1：列表页有几十把钥匙时，
 * 那会是几十次 D1 读。
 */
consumerRoutes.get('/', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT ${POLICY_COLUMNS}
       FROM consumers WHERE address = ? AND revoked_at IS NULL
      ORDER BY created_at DESC, rowid DESC`,
  )
    .bind(c.get('principal').address)
    .all<ConsumerPolicyRow>();
  const withList = results.filter((row) => row.models_mode === 'allowlist').map((row) => row.id);
  const modelsByConsumer = await listConsumerModelsOf(c.env, withList);
  return c.json({ items: results.map((row) => viewOf(row, modelsByConsumer.get(row.id) ?? [])) });
});

/**
 * 建钥只要一个名字；策略字段全部可选，缺省就是「宽松」——与存量密钥同一套默认值。
 *
 * 少一个必填字段就少一次配置错误：新钥匙默认启用、永不过期、无预算上限、自有与市场都放开。
 */
consumerRoutes.post('/', async (c) => {
  const body = await c.req.json<Record<string, unknown>>();
  const address = c.get('principal').address;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) fail(400, 'name_missing', '缺少 name');

  const enabled = optionalBoolean(body.enabled, 'enabled_invalid', 'enabled') ?? true;
  const expiresAt = body.expires_at === undefined ? null : parseExpiresAt(body.expires_at);
  const budgetNanos = body.budget_nanos === undefined ? null : parseBudgetNanos(body.budget_nanos);
  const allowOwnProviders =
    optionalBoolean(body.allow_own_providers, 'allow_own_providers_invalid', 'allow_own_providers') ?? true;
  const allowMarket =
    optionalBoolean(body.allow_market, 'allow_market_invalid', 'allow_market') ?? true;
  const maxRateBps = body.max_rate_bps === undefined ? null : parseMaxRateBps(body.max_rate_bps);
  const modelsMode = parseModelsMode(body.models_mode) ?? 'all';
  const models = body.models === undefined ? [] : parseModels(body.models);
  assertRoutePolicy(allowOwnProviders, allowMarket);

  // 明文密钥只在这几行里存在：哈希入库，明文只随这一次响应离开服务器。
  const id = `cons_${randomToken(12)}`;
  const key = newConsumerKey();
  const at = nowSeconds();
  await c.env.DB.prepare(
    `INSERT INTO consumers
       (id, address, name, key_sha256, key_hint, created_at,
        enabled, expires_at, budget_nanos, spent_nanos,
        allow_own_providers, allow_market, max_rate_bps, models_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      address,
      name,
      consumerKeyHash(key),
      consumerKeyHint(key),
      at,
      enabled ? 1 : 0,
      expiresAt,
      budgetNanos,
      allowOwnProviders ? 1 : 0,
      allowMarket ? 1 : 0,
      maxRateBps,
      modelsMode,
    )
    .run();
  if (models.length > 0) await syncModels(c.env, id, models);

  return c.json(
    {
      ...viewOf(
        {
          id,
          name,
          key_hint: consumerKeyHint(key),
          enabled: enabled ? 1 : 0,
          expires_at: expiresAt,
          budget_nanos: budgetNanos,
          spent_nanos: 0,
          allow_own_providers: allowOwnProviders ? 1 : 0,
          allow_market: allowMarket ? 1 : 0,
          max_rate_bps: maxRateBps,
          models_mode: modelsMode,
          created_at: at,
          last_used_at: null,
        },
        models,
      ),
      key,
    },
    201,
  );
});

/** 单条：形状与列表项一致，白名单按需读一次。 */
consumerRoutes.get('/:id', async (c) => {
  const row = await findConsumer(c.env, c.get('principal').address, c.req.param('id'));
  if (!row) fail(404, 'consumer_not_found', '消费者不存在或已撤销');
  const models = row.models_mode === 'allowlist' ? await listConsumerModels(c.env, row.id) : [];
  return c.json(viewOf(row, models));
});

/**
 * 局部更新策略：只改传了的字段，其余原样保留。
 *
 * `budget_delta_nanos` 是原子的 `budget_nanos = COALESCE(budget_nanos, 0) + delta`（并发加减不会
 * 互相覆盖），并在同一条 SQL 的 WHERE 里拒绝把预算减成负数——读-改-写分成两步就会丢更新。
 * `reset_spent` 把累计消费清零（换结算周期时用），与预算本身是两件事。
 */
consumerRoutes.patch('/:id', async (c) => {
  const address = c.get('principal').address;
  const id = c.req.param('id');
  const current = await findConsumer(c.env, address, id);
  if (!current) fail(404, 'consumer_not_found', '消费者不存在或已撤销');

  const body = await c.req.json<Record<string, unknown>>();
  const name = body.name === undefined ? undefined : typeof body.name === 'string' ? body.name.trim() : '';
  if (name !== undefined && name === '') fail(400, 'name_missing', 'name 不能为空');
  const enabled = optionalBoolean(body.enabled, 'enabled_invalid', 'enabled');
  const expiresAt = body.expires_at === undefined ? undefined : parseExpiresAt(body.expires_at);
  const allowOwnProviders = optionalBoolean(
    body.allow_own_providers,
    'allow_own_providers_invalid',
    'allow_own_providers',
  );
  const allowMarket = optionalBoolean(body.allow_market, 'allow_market_invalid', 'allow_market');
  const maxRateBps = body.max_rate_bps === undefined ? undefined : parseMaxRateBps(body.max_rate_bps);
  const modelsMode = parseModelsMode(body.models_mode);
  const models = body.models === undefined ? undefined : parseModels(body.models);
  const resetSpent =
    optionalBoolean(body.reset_spent, 'reset_spent_invalid', 'reset_spent') === true;

  const hasBudget = body.budget_nanos !== undefined;
  const hasDelta = body.budget_delta_nanos !== undefined;
  if (hasBudget && hasDelta) {
    fail(400, 'budget_conflict', 'budget_nanos 与 budget_delta_nanos 不能同时传：一个是设定值，一个是原子增减');
  }
  const budgetNanos = hasBudget ? parseBudgetNanos(body.budget_nanos) : undefined;
  const budgetDelta = hasDelta ? parseBudgetDelta(body.budget_delta_nanos) : undefined;

  // 两个开关按「最终生效值」判：只改一边时，另一边取库里的现值。
  assertRoutePolicy(
    allowOwnProviders ?? current.allow_own_providers === 1,
    allowMarket ?? current.allow_market === 1,
  );

  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (name !== undefined) {
    sets.push('name = ?');
    params.push(name);
  }
  if (enabled !== undefined) {
    sets.push('enabled = ?');
    params.push(enabled ? 1 : 0);
  }
  if (expiresAt !== undefined) {
    sets.push('expires_at = ?');
    params.push(expiresAt);
  }
  if (budgetNanos !== undefined) {
    sets.push('budget_nanos = ?');
    params.push(budgetNanos);
  }
  if (budgetDelta !== undefined) {
    sets.push('budget_nanos = COALESCE(budget_nanos, 0) + ?');
    params.push(budgetDelta);
  }
  if (resetSpent) sets.push('spent_nanos = 0');
  if (allowOwnProviders !== undefined) {
    sets.push('allow_own_providers = ?');
    params.push(allowOwnProviders ? 1 : 0);
  }
  if (allowMarket !== undefined) {
    sets.push('allow_market = ?');
    params.push(allowMarket ? 1 : 0);
  }
  if (maxRateBps !== undefined) {
    sets.push('max_rate_bps = ?');
    params.push(maxRateBps);
  }
  if (modelsMode !== undefined) {
    sets.push('models_mode = ?');
    params.push(modelsMode);
  }

  let updated = current;
  if (sets.length > 0) {
    // 预算增减的原子守卫与写在同一条语句里：结果 < 0 时 WHERE 不命中 → 0 行写，预算不动。
    const guard = budgetDelta !== undefined ? ' AND COALESCE(budget_nanos, 0) + ? >= 0' : '';
    const bindings: (string | number | null)[] = [...params, id, address];
    if (budgetDelta !== undefined) bindings.push(budgetDelta);
    const { results } = await c.env.DB.prepare(
      `UPDATE consumers SET ${sets.join(', ')}
        WHERE id = ? AND address = ? AND revoked_at IS NULL${guard}
        RETURNING ${POLICY_COLUMNS}`,
    )
      .bind(...bindings)
      .all<ConsumerPolicyRow>();
    if (results.length === 0) {
      // 读到的行还在，唯一可能是预算守卫没命中。再确认一次：并发撤销该回 404，而不是预算错误。
      const still = await findConsumer(c.env, address, id);
      if (!still) fail(404, 'consumer_not_found', '消费者不存在或已撤销');
      fail(
        400,
        'budget_negative',
        `budget_delta_nanos = ${budgetDelta} 会让预算变成负数：当前 budget_nanos 为 ${still.budget_nanos ?? 'null（按 0 起算）'}`,
      );
    }
    updated = results[0];
  }

  if (models !== undefined) await syncModels(c.env, id, models);
  const modelsNow =
    models ?? (updated.models_mode === 'allowlist' ? await listConsumerModels(c.env, id) : []);
  return c.json(viewOf(updated, modelsNow));
});

/**
 * 轮换：旧的立刻作废，新的明文同样只出现一次。
 * 就地换哈希而不是新建一行，是因为「这是同一个消费者」——备注名与使用历史都该留着。
 */
consumerRoutes.post('/:id/rotate', async (c) => {
  const address = c.get('principal').address;
  const id = c.req.param('id');
  const key = newConsumerKey();
  const keyHint = consumerKeyHint(key);
  const updated = await c.env.DB.prepare(
    'UPDATE consumers SET key_sha256 = ?, key_hint = ? WHERE id = ? AND address = ? AND revoked_at IS NULL',
  )
    .bind(consumerKeyHash(key), keyHint, id, address)
    .run();
  if (updated.meta.changes === 0) fail(404, 'consumer_not_found', '消费者不存在或已撤销');
  return c.json({ id, key, key_hint: keyHint });
});

consumerRoutes.post('/:id/name', async (c) => {
  const body = await c.req.json<{ name?: string }>();
  const name = (body.name ?? '').trim();
  if (!name) fail(400, 'name_missing', '缺少 name');

  const address = c.get('principal').address;
  const id = c.req.param('id');
  const updated = await c.env.DB.prepare(
    'UPDATE consumers SET name = ? WHERE id = ? AND address = ? AND revoked_at IS NULL',
  )
    .bind(name, id, address)
    .run();
  if (updated.meta.changes === 0) fail(404, 'consumer_not_found', '消费者不存在或已撤销');
  return c.json({ id, name });
});

consumerRoutes.delete('/:id', async (c) => {
  const address = c.get('principal').address;
  const id = c.req.param('id');
  const updated = await c.env.DB.prepare(
    'UPDATE consumers SET revoked_at = ? WHERE id = ? AND address = ? AND revoked_at IS NULL',
  )
    .bind(nowSeconds(), id, address)
    .run();
  if (updated.meta.changes === 0) fail(404, 'consumer_not_found', '消费者不存在或已撤销');
  return c.json({ id, revoked: true });
});
