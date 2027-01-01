import { Hono } from 'hono';
import {
  queryAccountEarnedFromAe,
  queryAccountEarningsKeysFromAe,
  queryAccountTotalsFromAe,
  queryUsageByConsumerFromAe,
  queryUsageByProviderFromAe,
  type AccountEarnedAgg,
  type AccountTotalsAgg,
} from '../account-ae';
import type { Identity } from '../auth';
import type { Env } from '../env';
import { uuidv7 } from '../ids';
import { availableNanos, findPrincipal, listProviders, totalSpendNanos } from '../store';

export type AccountRoutes = Hono<{ Bindings: Env; Variables: { principal: Identity } }>;

export const accountRoutes: AccountRoutes = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();

/**
 * 速度：token / 秒，一位小数。
 *
 * 分母为 0 时返回 null 而不是 0：没有样本和「每秒 0 个 token」是两件事，前者该显示「—」。
 */
function tpsOf(tokens: number, ms: number): number | null {
  return ms > 0 ? Math.round((tokens / ms) * 10_000) / 10 : null;
}

async function queryAccountTotalsFromD1(db: Env['DB'], address: string): Promise<AccountTotalsAgg | null> {
  return db
    .prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(gas_fee_nanos), 0) AS gas_fee_nanos,
              COALESCE(SUM(gas_billed_nanos), 0) AS gas_billed_nanos,
              COALESCE(SUM(token_nanos), 0) AS token_nanos,
              COALESCE(SUM(token_billed_nanos), 0) AS token_billed_nanos,
              COALESCE(SUM(unbilled_nanos), 0) AS unbilled_nanos,
              -- 延迟分两个数：首字只对成功的流式调用有值，平均只在有值的那部分上算。
              COALESCE(AVG(CASE WHEN first_token_ms IS NOT NULL THEN first_token_ms END), 0) AS avg_first_token_ms,
              COALESCE(AVG(latency_ms), 0) AS avg_latency_ms,
              COUNT(first_token_ms) AS streamed_requests,
              -- 速度只有一个口径：端到端。分子分母都留成和，比值在 JS 里除一次：Σtoken / Σ时间
              -- 是吞吐，AVG(输出/时间) 是「每一笔权重相同」的另一种东西（3 token 的回答会与
              -- 3000 token 的回答等权）。只算真正产出了字的调用：0 输出的那条流是在挂着，
              -- 不是在出字，它只会往分母里加时间。
              COALESCE(SUM(CASE WHEN output_tokens > 0 THEN output_tokens END), 0) AS tps_tokens,
              COALESCE(SUM(CASE WHEN output_tokens > 0 THEN latency_ms END), 0) AS tps_ms
       FROM requests WHERE address = ?`,
    )
    .bind(address)
    .first<AccountTotalsAgg>();
}

async function queryAccountEarnedFromD1(db: Env['DB'], address: string): Promise<AccountEarnedAgg | null> {
  return db
    .prepare(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(token_billed_nanos), 0) AS token_billed_nanos
         FROM requests
        WHERE provider_user = ? AND address <> ? AND token_billed_nanos > 0`,
    )
    .bind(address, address)
    .first<AccountEarnedAgg>();
}

accountRoutes.get('/me', async (c) => {
  const principal = await findPrincipal(c.env, c.get('principal').address);
  const providers = await listProviders(c.env, principal.address);
  // 累计供给的明细（他人用你的上游）：只有在确实收到过跨用户 Token 供给时才查聚合，
  // 0 供给账户省掉一次查询。自有上游的自转自不在这里——那只是自己转给自己。
  const hasExternalEarnings =
    principal.external_earn_count !== undefined ? principal.external_earn_count > 0 : principal.earn_nanos > 0;

  // 财务真值（余额、五块只增计数器、总请求数）来自 D1 `principals` 单行主键点查（1 行读，永久精确）；
  // Token / 延迟 / 供给明细聚合优先走 Analytics Engine（O(1) 计费，彻底消灭对 D1 `requests` 的数万行扫描），
  // 未绑定 ANALYTICS_SQL（本地开发/单测）或 AE 瞬时不可用时自动降级回 D1。
  const sql = c.env.ANALYTICS_SQL;
  const [aeTotals, aeEarned] = sql
    ? await Promise.all([
        queryAccountTotalsFromAe(sql, principal.address),
        hasExternalEarnings ? queryAccountEarnedFromAe(sql, principal.address) : Promise.resolve(null),
      ])
    : [null, null];

  const totals = aeTotals ?? (await queryAccountTotalsFromD1(c.env.DB, principal.address));
  const earnedTotals = hasExternalEarnings
    ? (aeEarned ?? (await queryAccountEarnedFromD1(c.env.DB, principal.address)))
    : null;

  return c.json({
    address: principal.address,
    label: principal.label,
    // 余额是算出来的，五块累计数各自只增：充值 + 上游收入 − Gas 支出 − Token 支出 − 提现。
    balance_nanos: availableNanos(principal),
    recharge_nanos: principal.recharge_nanos,
    // 累计供给 = 你的上游被调用（他人调用 + 你自己用自有上游）产生过的 Token 价值。
    earn_nanos: principal.earn_nanos,
    gas_spend_nanos: principal.gas_spend_nanos,
    // 累计消费 = 你的下游调用（他人上游 + 自有上游）产生过的 Token 价值。
    token_spend_nanos: principal.token_spend_nanos,
    spend_nanos: totalSpendNanos(principal),
    // 你对其他用户的净值 = 累计供给 − 累计消费。自己用自己的上游时两边同增，净值为 0。
    // Gas 不在这条算式里：它是付给 Norm 的成本，不是用户之间的价值。
    net_supply_nanos: principal.earn_nanos - principal.token_spend_nanos,
    withdraw_nanos: principal.withdraw_nanos,
    // 优先使用 principals 永久计数器，防止超过 AE 90 天保留期后总调用次数回落；同时兼容未回填的测试夹具。
    requests: Math.max(principal.request_count ?? 0, totals?.n ?? 0),
    providers: providers.length,
    usage: {
      input_tokens: totals?.input_tokens ?? 0,
      cached_tokens: totals?.cached_tokens ?? 0,
      output_tokens: totals?.output_tokens ?? 0,
    },
    // 账目构成：Gas 费（付给 Norm）vs Token 费（转给他人上游），以及没能收上来的部分。
    billed: {
      gas_fee_nanos: totals?.gas_fee_nanos ?? 0,
      gas_billed_nanos: totals?.gas_billed_nanos ?? 0,
      token_nanos: totals?.token_nanos ?? 0,
      token_billed_nanos: totals?.token_billed_nanos ?? 0,
      unbilled_nanos: totals?.unbilled_nanos ?? 0,
    },
    // 累计供给里「他人用你上游」那一部分的用量汇总（自有上游的自转自不重复计）。
    earned: {
      requests: earnedTotals?.n ?? 0,
      input_tokens: earnedTotals?.input_tokens ?? 0,
      cached_tokens: earnedTotals?.cached_tokens ?? 0,
      output_tokens: earnedTotals?.output_tokens ?? 0,
      token_nanos: earnedTotals?.token_billed_nanos ?? 0,
    },
    // 延迟与缓存率：一个是体感，一个是钱；两者都只在有值的那部分上取平均。
    // 速度只给端到端口径：等首字的时间也是用户等掉的时间，而且它不会被上游攒批下发抬高。
    latency: {
      avg_first_token_ms: Math.round(totals?.avg_first_token_ms ?? 0),
      avg_latency_ms: Math.round(totals?.avg_latency_ms ?? 0),
      streamed_requests: totals?.streamed_requests ?? 0,
      tps: tpsOf(totals?.tps_tokens ?? 0, totals?.tps_ms ?? 0),
    },
    created_at: principal.created_at,
  });
});

/**
 * 请求记录。游标翻页：`before` 传上一页最后一行的 request_id。
 *
 * 为什么按 id 而不是按时间翻：request_id 是 UUID v7，字典序就是时间序，
 * 一次走完索引，也不需要 `OFFSET` 那种越翻越慢的写法。
 *
 * 顺带把这条上游的名字查出来（`providers` 按主键命中，一页 50 条就是 50 行读）：
 * 明细页要显示「打给谁」，但绝不该为了几个名字去拉一次全量聚合。
 */
accountRoutes.get('/usage', async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50), 1), 200);
  const before = c.req.query('before') ?? '';
  const address = c.get('principal').address;

  const where = before ? 'r.address = ? AND r.id < ?' : 'r.address = ?';
  const statement = c.env.DB.prepare(
    `SELECT r.*,
            CASE WHEN p.address = r.address THEN p.label ELSE NULL END AS provider_label
       FROM requests r
       LEFT JOIN providers p ON p.id = r.provider_id
      WHERE ${where}
      ORDER BY r.id DESC LIMIT ?`,
  );
  const { results } = await (before ? statement.bind(address, before, limit) : statement.bind(address, limit)).all();

  return c.json({ items: results });
});

/**
 * 上游收入记录：他人调用本账户名下上游（公共池）时，转入本账户的 Token 价值明细。
 *
 * 只返回与收入核对相关的字段（调用方公钥、模型、token、转入额、收入前后链），
 * 不暴露调用方的 Gas 费与余额。游标同样是 UUID v7 `id`。
 */
const EARNINGS_SELECT = `SELECT r.id,
            r.address AS consumer_address,
            r.provider_id,
            p.label AS provider_label,
            r.base_url,
            r.model,
            r.status,
            r.status_code,
            r.input_tokens,
            r.cached_tokens,
            r.output_tokens,
            r.token_nanos,
            r.token_billed_nanos,
            r.earn_before_nanos,
            r.earn_after_nanos,
            r.created_at
       FROM requests r
       LEFT JOIN providers p ON p.id = r.provider_id`;

accountRoutes.get('/earnings', async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50), 1), 200);
  const before = c.req.query('before') ?? '';
  const address = c.get('principal').address;

  // 优先走 AE 按 `blob3 = address` 定位主键对 `(address, id)`，再用聚簇主键回表点查 D1（50 行读替代 87k 行全表扫），
  // 不给 `requests` 加二级索引（0 额外写 Gas），同时完整保留 `earn_before_nanos` / `earn_after_nanos` 账本真值。
  if (c.env.ANALYTICS_SQL) {
    const keys = await queryAccountEarningsKeysFromAe(c.env.ANALYTICS_SQL, address, limit, before);
    if (keys !== null) {
      if (keys.length === 0) return c.json({ items: [] });
      const items: Record<string, unknown>[] = [];
      // D1 单条 SQL 绑定参数上限 100；每批 25 对 = 50 个位置参数，安全留余量。
      const BATCH = 25;
      for (let i = 0; i < keys.length; i += BATCH) {
        const slice = keys.slice(i, i + BATCH);
        const clauses = slice.map(() => '(r.address = ? AND r.id = ?)').join(' OR ');
        const binds: unknown[] = [];
        for (const k of slice) {
          binds.push(k.address, k.id);
        }
        const { results } = await c.env.DB.prepare(
          `${EARNINGS_SELECT} WHERE (${clauses}) AND r.provider_user = ? AND r.address <> ? AND r.token_billed_nanos > 0`,
        )
          .bind(...binds, address, address)
          .all<Record<string, unknown>>();
        items.push(...results);
      }
      items.sort((a, b) => String(b.id ?? '').localeCompare(String(a.id ?? '')));
      return c.json({ items: items.slice(0, limit) });
    }
  }

  const where = before
    ? 'r.provider_user = ? AND r.address <> ? AND r.token_billed_nanos > 0 AND r.id < ?'
    : 'r.provider_user = ? AND r.address <> ? AND r.token_billed_nanos > 0';
  const statement = c.env.DB.prepare(
    `${EARNINGS_SELECT}
      WHERE ${where}
      ORDER BY r.id DESC LIMIT ?`,
  );
  const { results } = await (before
    ? statement.bind(address, address, before, limit)
    : statement.bind(address, address, limit)
  ).all();

  return c.json({ items: results });
});

/**
 * 记账流水。游标翻页：`cursor` 传上一页最后一行的 `cursor` 字段。
 *
 * 流水没有时间序主键（它的 id 是随机的 base58），但 D1 的 rowid 就是写入顺序，
 * 而这张表只追加、不更新——所以 rowid 序等于时间序，翻页也不必 `OFFSET`。
 */
accountRoutes.get('/ledger', async (c) => {
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 50), 1), 200);
  const cursor = c.req.query('cursor') ?? '';
  const address = c.get('principal').address;

  const { results } = await c.env.DB.prepare(
    `SELECT rowid AS cursor, id, kind, amount_nanos, available_after_nanos, created_at
     FROM ledger WHERE address = ? ${cursor ? 'AND rowid < ?' : ''}
     ORDER BY rowid DESC LIMIT ?`,
  )
    .bind(...(cursor ? [address, Number(cursor), limit] : [address, limit]))
    .all();

  return c.json({ items: results });
});

/**
 * D1 回退路径的聚合时间窗：`days` 缺省或 <= 0 表示全部历史。
 *
 * 用 `id > uuidv7(截止点)` 而不是 `created_at >= ?`：`requests` 是 WITHOUT ROWID 聚簇表、
 * 主键 `(address, id)`，id 是 UUID v7（前 48 位毫秒时间戳），所以「最近 N 天」正好是主键上的
 * 一个区间——扫到边界就停，不会把更早的行也读一遍。
 */
function windowStartId(days: number): string | null {
  if (!Number.isFinite(days) || days <= 0) return null;
  return uuidv7(Date.now() - days * 86_400_000 - 1);
}

/**
 * 按下游消费者密钥聚合用量：账本要能回答「这把钥匙花了多少（Gas vs Token）」。
 * 优先走 Analytics Engine O(1) 聚合 + D1 `consumers` 轻量名称点查；未绑定或异常时回退 D1。
 */
accountRoutes.get('/usage/by-consumer', async (c) => {
  const address = c.get('principal').address;
  const days = Number(c.req.query('days') ?? '0');

  if (c.env.ANALYTICS_SQL) {
    const aeRows = await queryUsageByConsumerFromAe(c.env.ANALYTICS_SQL, address, days);
    if (aeRows !== null) {
      if (aeRows.length === 0) return c.json({ items: [] });
      const { results: consumers } = await c.env.DB.prepare(
        'SELECT id, name, key_hint FROM consumers WHERE address = ?',
      )
        .bind(address)
        .all<{ id: string; name: string | null; key_hint: string | null }>();
      const metaById = new Map(consumers.map((item) => [item.id, item]));
      return c.json({
        items: aeRows.map((row) => {
          const meta = row.consumer_id ? metaById.get(row.consumer_id) : undefined;
          return {
            consumer_id: row.consumer_id,
            consumer_name: meta?.name ?? null,
            key_hint: meta?.key_hint ?? null,
            requests: row.requests,
            input_tokens: row.input_tokens,
            cached_tokens: row.cached_tokens,
            output_tokens: row.output_tokens,
            gas_fee_nanos: row.gas_fee_nanos,
            token_nanos: row.token_nanos,
            fee_nanos: row.fee_nanos,
          };
        }),
      });
    }
  }

  const start = windowStartId(days);
  const { results } = await c.env.DB.prepare(
    `SELECT requests.consumer_id AS consumer_id,
            consumers.name AS consumer_name,
            consumers.key_hint AS key_hint,
            COUNT(*) AS requests,
            COALESCE(SUM(requests.input_tokens), 0) AS input_tokens,
            COALESCE(SUM(requests.cached_tokens), 0) AS cached_tokens,
            COALESCE(SUM(requests.output_tokens), 0) AS output_tokens,
            COALESCE(SUM(requests.gas_billed_nanos), 0) AS gas_fee_nanos,
            COALESCE(SUM(requests.token_billed_nanos), 0) AS token_nanos,
            COALESCE(SUM(requests.fee_nanos), 0) AS fee_nanos
     FROM requests
     LEFT JOIN consumers ON consumers.id = requests.consumer_id
     WHERE requests.address = ?${start ? ' AND requests.id > ?' : ''}
     GROUP BY requests.consumer_id
     ORDER BY fee_nanos DESC`,
  )
    .bind(...(start ? [address, start] : [address]))
    .all();

  return c.json({ items: results });
});

/**
 * 按上游提供商聚合：钱花在哪个上游提供商（Gas 付给 Norm，Token 转给上游提供方）。
 * 优先走 Analytics Engine O(1) 聚合 + D1 `providers`（仅查自有上游名称，绝不泄露他人 label）；未绑定或异常时回退 D1。
 */
accountRoutes.get('/usage/by-provider', async (c) => {
  const address = c.get('principal').address;
  const days = Number(c.req.query('days') ?? '0');

  if (c.env.ANALYTICS_SQL) {
    const aeRows = await queryUsageByProviderFromAe(c.env.ANALYTICS_SQL, address, days);
    if (aeRows !== null) {
      if (aeRows.length === 0) return c.json({ items: [] });
      const { results: ownProviders } = await c.env.DB.prepare(
        'SELECT id, label FROM providers WHERE address = ?',
      )
        .bind(address)
        .all<{ id: string; label: string | null }>();
      const labelById = new Map(ownProviders.map((item) => [item.id, item.label]));
      return c.json({
        items: aeRows.map((row) => ({
          provider_id: row.provider_id,
          provider_label: row.provider_id ? (labelById.get(row.provider_id) ?? null) : null,
          is_own: row.is_own,
          requests: row.requests,
          input_tokens: row.input_tokens,
          cached_tokens: row.cached_tokens,
          output_tokens: row.output_tokens,
          gas_fee_nanos: row.gas_fee_nanos,
          token_nanos: row.token_nanos,
          fee_nanos: row.fee_nanos,
        })),
      });
    }
  }

  const start = windowStartId(days);
  const { results } = await c.env.DB.prepare(
    `SELECT requests.provider_id AS provider_id,
            MAX(CASE WHEN providers.address = requests.address THEN providers.label ELSE NULL END) AS provider_label,
            MAX(CASE WHEN requests.provider_user = requests.address THEN 1 ELSE 0 END) AS is_own,
            COUNT(*) AS requests,
            COALESCE(SUM(requests.input_tokens), 0) AS input_tokens,
            COALESCE(SUM(requests.cached_tokens), 0) AS cached_tokens,
            COALESCE(SUM(requests.output_tokens), 0) AS output_tokens,
            COALESCE(SUM(requests.gas_billed_nanos), 0) AS gas_fee_nanos,
            COALESCE(SUM(requests.token_billed_nanos), 0) AS token_nanos,
            COALESCE(SUM(requests.fee_nanos), 0) AS fee_nanos
     FROM requests
     LEFT JOIN providers ON providers.id = requests.provider_id
     WHERE requests.address = ?${start ? ' AND requests.id > ?' : ''}
     GROUP BY requests.provider_id
     ORDER BY fee_nanos DESC`,
  )
    .bind(...(start ? [address, start] : [address]))
    .all();

  return c.json({ items: results });
});
