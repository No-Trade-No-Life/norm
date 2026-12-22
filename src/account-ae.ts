import { AE_DATASET_NAME } from './analytics';
import { logError } from './log';

/**
 * 账户聚合查询的 Analytics Engine（AE）读路径。
 *
 * 为什么把 `/account/me`、`/usage/by-consumer`、`/usage/by-provider` 的聚合从 D1 `requests`
 * 切到 Cloudflare Analytics SQL（`norm_requests`）：
 *   - D1 行读按扫描行数线性计费（1 nUSD / 行），且 `requests` 表去掉了全部辅助索引以省写 Gas：
 *     单户数万行或按 `provider_user` 全表扫 50k+ 行时，单次查询成本 30k–50k nUSD 且随历史线性膨胀；
 *   - AE 读查询按次恒定计费（1,000 nUSD / 次，O(1)），超过 1,000 行扫描即大幅更便宜，且 ClickHouse
 *     列式聚合不会随表规模劣化；
 *   - AE 保留期为近 90 天滚动窗口，因此账户财务真值（余额、充值、提现、累计供给/消费、总请求数）
 *     仍以 D1 `principals` 单行主键计数器（1 行读 = 1 nUSD，永久精确）为准；仅 Token/延迟/多维聚合走 AE；
 *   - 未绑定 `ANALYTICS_SQL`（本地开发/单测）或 AE 瞬时异常时返回 `null`，由调用方无缝回退 D1。
 */

const AE_TABLE = `events.analyticsEngine."${AE_DATASET_NAME}"`;

export type AccountTotalsAgg = {
  n: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  gas_fee_nanos: number;
  gas_billed_nanos: number;
  token_nanos: number;
  token_billed_nanos: number;
  unbilled_nanos: number;
  avg_first_token_ms: number;
  avg_latency_ms: number;
  streamed_requests: number;
  tps_tokens: number;
  tps_ms: number;
};

export type AccountEarnedAgg = {
  n: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  token_billed_nanos: number;
};

export type ConsumerUsageAgg = {
  consumer_id: string | null;
  requests: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  gas_fee_nanos: number;
  token_nanos: number;
  fee_nanos: number;
};

export type ProviderUsageAgg = {
  provider_id: string | null;
  is_own: number;
  requests: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  gas_fee_nanos: number;
  token_nanos: number;
  fee_nanos: number;
};

function nonNegInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function nonNegNum(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isMissingDatasetError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return /unknown table|does not exist|dataset.*not found|table.*not found/i.test(msg);
}

/**
 * 执行单条账户侧 AE 聚合查询；数据集尚未建表时返回空数组，查询失败时记日志并返回 `null` 触发 D1 降级。
 */
async function runAccountAeSql<T extends Record<string, unknown>>(
  sql: AnalyticsSQLBinding,
  tag: string,
  query: string,
  params: Readonly<Record<string, AnalyticsSQLParameter>>,
): Promise<T[] | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await sql.query<T>({ query, params });
      return Array.isArray(res.data) ? res.data : [];
    } catch (error) {
      if (isMissingDatasetError(error)) return [];
      const retryable = Boolean((error as { retryable?: unknown })?.retryable);
      if (retryable && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 120));
        continue;
      }
      logError('account_ae_sql_fallback', error, { tag, attempt });
      return null;
    }
  }
  return null;
}

/** `/account/me` 消费侧聚合：单次 O(1) AE 查询替代 D1 `WHERE address = ?` 扫描。 */
export async function queryAccountTotalsFromAe(
  sql: AnalyticsSQLBinding,
  address: string,
): Promise<AccountTotalsAgg | null> {
  // Cloudflare Analytics SQL 不支持 COALESCE()，直接聚合并在 JS 侧通过 nonNegInt/nonNegNum 兜底空值。
  const rows = await runAccountAeSql<Record<string, unknown>>(
    sql,
    'me_totals',
    `SELECT
       COUNT(*) AS n,
       SUM(double5) AS input_tokens,
       SUM(double6) AS cached_tokens,
       SUM(double7) AS output_tokens,
       SUM(double12) AS gas_fee_nanos,
       SUM(double13) AS gas_billed_nanos,
       SUM(double14) AS token_nanos,
       SUM(double15) AS token_billed_nanos,
       SUM(double16) AS unbilled_nanos,
       avgIf(double3, double4 = 1) AS avg_first_token_ms,
       AVG(double2) AS avg_latency_ms,
       countIf(double4 = 1) AS streamed_requests,
       sumIf(double7, double7 > 0) AS tps_tokens,
       sumIf(double2, double7 > 0) AS tps_ms
     FROM ${AE_TABLE}
     WHERE index1 = $address`,
    { address },
  );
  if (rows === null) return null;
  const row = rows[0] ?? {};
  return {
    n: nonNegInt(row.n),
    input_tokens: nonNegInt(row.input_tokens),
    cached_tokens: nonNegInt(row.cached_tokens),
    output_tokens: nonNegInt(row.output_tokens),
    gas_fee_nanos: nonNegInt(row.gas_fee_nanos),
    gas_billed_nanos: nonNegInt(row.gas_billed_nanos),
    token_nanos: nonNegInt(row.token_nanos),
    token_billed_nanos: nonNegInt(row.token_billed_nanos),
    unbilled_nanos: nonNegInt(row.unbilled_nanos),
    avg_first_token_ms: nonNegNum(row.avg_first_token_ms),
    avg_latency_ms: nonNegNum(row.avg_latency_ms),
    streamed_requests: nonNegInt(row.streamed_requests),
    tps_tokens: nonNegInt(row.tps_tokens),
    tps_ms: nonNegInt(row.tps_ms),
  };
}

/** `/account/me` 外部供给侧聚合（他人调用本账户上游）：替代无索引 `provider_user` 全表扫。 */
export async function queryAccountEarnedFromAe(
  sql: AnalyticsSQLBinding,
  address: string,
): Promise<AccountEarnedAgg | null> {
  const rows = await runAccountAeSql<Record<string, unknown>>(
    sql,
    'me_earned',
    `SELECT
       COUNT(*) AS n,
       SUM(double5) AS input_tokens,
       SUM(double6) AS cached_tokens,
       SUM(double7) AS output_tokens,
       SUM(double15) AS token_billed_nanos
     FROM ${AE_TABLE}
     WHERE blob3 = $address AND index1 != $address AND double15 > 0`,
    { address },
  );
  if (rows === null) return null;
  const row = rows[0] ?? {};
  return {
    n: nonNegInt(row.n),
    input_tokens: nonNegInt(row.input_tokens),
    cached_tokens: nonNegInt(row.cached_tokens),
    output_tokens: nonNegInt(row.output_tokens),
    token_billed_nanos: nonNegInt(row.token_billed_nanos),
  };
}

function windowStartIsoForDays(days: number): string | null {
  if (!Number.isFinite(days) || days <= 0) return null;
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

/** `/account/usage/by-consumer` 按下游消费者密钥聚合（AE O(1) 替代 D1 扫描）。 */
export async function queryUsageByConsumerFromAe(
  sql: AnalyticsSQLBinding,
  address: string,
  days: number,
): Promise<ConsumerUsageAgg[] | null> {
  const start = windowStartIsoForDays(days);
  const rows = await runAccountAeSql<Record<string, unknown>>(
    sql,
    'usage_by_consumer',
    `SELECT
       blob4 AS consumer_id,
       COUNT(*) AS requests,
       SUM(double5) AS input_tokens,
       SUM(double6) AS cached_tokens,
       SUM(double7) AS output_tokens,
       SUM(double13) AS gas_fee_nanos,
       SUM(double15) AS token_nanos
     FROM ${AE_TABLE}
     WHERE index1 = $address${start ? ' AND timestamp >= $start' : ''}
     GROUP BY blob4
     ORDER BY (SUM(double13) + SUM(double15)) DESC, requests DESC`,
    start ? { address, start } : { address },
  );
  if (rows === null) return null;
  return rows
    .map((row) => {
      const id = String(row.consumer_id ?? '').trim();
      const gas = nonNegInt(row.gas_fee_nanos);
      const token = nonNegInt(row.token_nanos);
      return {
        consumer_id: id ? id : null,
        requests: nonNegInt(row.requests),
        input_tokens: nonNegInt(row.input_tokens),
        cached_tokens: nonNegInt(row.cached_tokens),
        output_tokens: nonNegInt(row.output_tokens),
        gas_fee_nanos: gas,
        token_nanos: token,
        fee_nanos: gas + token,
      };
    })
    .filter((row) => row.requests > 0)
    .sort((a, b) => b.fee_nanos - a.fee_nanos || b.requests - a.requests);
}

/** `/account/usage/by-provider` 按上游提供商聚合（AE O(1) 替代 D1 扫描）。 */
export async function queryUsageByProviderFromAe(
  sql: AnalyticsSQLBinding,
  address: string,
  days: number,
): Promise<ProviderUsageAgg[] | null> {
  const start = windowStartIsoForDays(days);
  const rows = await runAccountAeSql<Record<string, unknown>>(
    sql,
    'usage_by_provider',
    `SELECT
       blob2 AS provider_id,
       countIf(blob3 = $address) AS own_hits,
       COUNT(*) AS requests,
       SUM(double5) AS input_tokens,
       SUM(double6) AS cached_tokens,
       SUM(double7) AS output_tokens,
       SUM(double13) AS gas_fee_nanos,
       SUM(double15) AS token_nanos
     FROM ${AE_TABLE}
     WHERE index1 = $address${start ? ' AND timestamp >= $start' : ''}
     GROUP BY blob2
     ORDER BY (SUM(double13) + SUM(double15)) DESC, requests DESC`,
    start ? { address, start } : { address },
  );
  if (rows === null) return null;
  return rows
    .map((row) => {
      const id = String(row.provider_id ?? '').trim();
      const gas = nonNegInt(row.gas_fee_nanos);
      const token = nonNegInt(row.token_nanos);
      return {
        provider_id: id ? id : null,
        is_own: nonNegInt(row.own_hits) > 0 ? 1 : 0,
        requests: nonNegInt(row.requests),
        input_tokens: nonNegInt(row.input_tokens),
        cached_tokens: nonNegInt(row.cached_tokens),
        output_tokens: nonNegInt(row.output_tokens),
        gas_fee_nanos: gas,
        token_nanos: token,
        fee_nanos: gas + token,
      };
    })
    .filter((row) => row.requests > 0)
    .sort((a, b) => b.fee_nanos - a.fee_nanos || b.requests - a.requests);
}
