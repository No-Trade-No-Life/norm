#!/usr/bin/env node
/**
 * cpu-drift —— 校准 `gas.ts` 的 CPU 定额。
 *
 * Worker 自己读不到自己的 CPU（运行时只暴露墙钟），所以「实测」只能从外面取：
 * Cloudflare GraphQL 的 `workersInvocationsAdaptive.sum.cpuTimeUs` 是唯一可信的 CPU 总量。
 * 本脚本把「CF 实测」与「按 gas 表现行常数算出的应收」相除，漂出阈值就以非零码退出，
 * 交给终极机器的修复线程去改常数——改价永远走一次可审查的提交，不做运行时隐藏配置。
 *
 * 用法：
 *   node scripts/cpu-drift.mjs [--hours 6] [--threshold 0.2] [--json]
 * 环境变量：
 *   CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID（CI 长期有效；本机无该变量时
 *   若存在未过期的旧版 ~/.wrangler/config/default.toml OAuth 令牌也可兼容读取，
 *   否则以 exit 2 退出，由 scripts/cpu-drift-ci.sh 自动回落到 GitHub Actions cpu-drift.yml）
 *
 * 窗口内调用太少（<MIN_INVOCATIONS）时不判定、退出 0：没有流量就没有「实测 CPU」可比，
 * 拿空窗口报「漂了」只会叫醒一个无事可做的修复线程。
 *
 * 现行常数不在这里抄一份：直接读线上 `GET /api/v1/pricing` 的 `gas_fee.schedule`。
 * 判的是**CPU 定额**与实测 CPU 的偏差，所以应收只算 CPU 那两块：`cpu_base`（每次真正
 * 发往上游的转发，D1 里落一笔 inference 就是一次）与 `cpu_per_kb`（按**出站**体积，
 * `output_tokens × 4 B`）。入口那 315 纳/次（Worker 调用、日志、D1 行读）是真实成本但
 * 不是 CPU 定额，只作参考打印——把它算进来会让「便宜的调用多」的窗口假性变绿/变红。
 * 抄一份的话，改价那天忘了改脚本就会拿两套价去比（#97 之后已经发生过一次），
 * 而真正决定收多少钱的只有线上那一份。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_REPO_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const NORM_DIR = process.env.NORM_DIR ?? SCRIPT_REPO_DIR;
const D1_DATABASE_ID = process.env.NORM_D1_DATABASE_ID ?? '0e9f0b7f-0e98-4451-8103-a96a17e5a197';
const PRICING_URL = process.env.NORM_PRICING_URL ?? 'https://norm.ntnl.io/api/v1/pricing';
const WRANGLER_AUTH_FILE = process.env.WRANGLER_AUTH_FILE ?? join(homedir(), '.wrangler', 'config', 'default.toml');
const MIN_INVOCATIONS = 20;       // 少于这么多调用就不判定（空窗口没有信噪比）
const NANOS_PER_CPU_MS = 20;      // $0.02 / 1M CPU-ms
const BYTES_PER_TOKEN = 4;        // JSON 文本的粗略密度

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const hours = Number(arg('hours', process.env.CPU_DRIFT_HOURS ?? 6));
const threshold = Number(arg('threshold', process.env.CPU_DRIFT_THRESHOLD ?? 0.2));
const asJson = process.argv.includes('--json');
const fail = (message) => {
  console.error(message);
  process.exit(2);
};

// ── 凭据：优先 CLOUDFLARE_API_TOKEN；缺失时尝试读取尚未过期的旧 OAuth 缓存 ──

/** 兼容读取旧版 ~/.wrangler/config/default.toml（若尚未过期）。 */
const legacyOAuth = () => {
  try {
    const text = readFileSync(WRANGLER_AUTH_FILE, 'utf8');
    const token = text.match(/^oauth_token\s*=\s*"([^"]+)"/m)?.[1] ?? '';
    const expiresAt = Date.parse(text.match(/^expiration_time\s*=\s*"([^"]+)"/m)?.[1] ?? '') || 0;
    if (!token || expiresAt <= Date.now() + 60_000) return '';
    return token;
  } catch {
    return '';
  }
};

const apiToken = process.env.CLOUDFLARE_API_TOKEN ?? '';
const token = apiToken || legacyOAuth();
if (!token) fail('没有凭据：设置 CLOUDFLARE_API_TOKEN（或由 cpu-drift-ci.sh 回落至 CI）');

/** Cloudflare REST / GraphQL。 */
const call = async (path, init = {}) => {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, ...body };
};

/**
 * account id：环境变量优先，否则问 `/accounts`。失败时把 API 的原话带出来——
 * 只喊「设置 CLOUDFLARE_ACCOUNT_ID」会把「登录态过期」这种真因盖掉。
 */
let accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? '';
if (!accountId) {
  const listed = await call('/accounts');
  accountId = listed.success ? (listed.result?.[0]?.id ?? '') : '';
  if (!accountId) {
    fail(
      `拿不到 account id：${listed.errors?.[0]?.message ?? `HTTP ${listed.status}`}` +
        '（可设置 CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN）',
    );
  }
}

/** 通过 cf CLI 查询远程 D1 并返回第一行结果。 */
const queryD1 = (sql) => {
  const localCf = join(NORM_DIR, 'node_modules', '.bin', 'cf');
  const cfBin = existsSync(localCf) ? localCf : 'cf';
  let raw;
  try {
    raw = execFileSync(
      cfBin,
      ['d1', 'query', D1_DATABASE_ID, '-q', '--sql', sql],
      {
        cwd: NORM_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          CLOUDFLARE_ACCOUNT_ID: accountId,
          PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? '/usr/bin:/bin'}`,
        },
      },
    );
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr).trim() : '';
    const msg = stderr || (error instanceof Error ? error.message : String(error));
    fail(`cf d1 query 失败：${msg}`);
  }
  const startIdx = raw.indexOf('[');
  if (startIdx === -1) fail(`cf d1 query 返回非 JSON：${raw.slice(0, 300)}`);
  let parsed;
  try {
    parsed = JSON.parse(raw.slice(startIdx));
  } catch (error) {
    fail(`cf d1 query JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const row = parsed?.[0]?.results?.[0];
  if (!row) fail(`cf d1 query 未返回结果行：${raw.slice(0, 300)}`);
  return row;
};

// ── 现行定额：线上价目表是权威来源 ──

/** 读线上 `gas_fee.schedule` 的 CPU 定额；读不到就失败退出（拿旧价去比毫无意义）。 */
const fetchSchedule = async () => {
  let lastError = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(PRICING_URL, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const schedule = (await res.json())?.gas_fee?.schedule;
      const base = Number(schedule?.cpu_base);
      const perKb = Number(schedule?.cpu_per_kb);
      const entry =
        Number(schedule?.worker_invocation ?? 0) +
        Number(schedule?.log_event ?? 0) +
        Number(schedule?.d1_reads ?? 0) +
        Number(schedule?.read_subsidy ?? 0);
      if (!Number.isFinite(base) || !Number.isFinite(perKb) || base <= 0 || entry <= 0) {
        throw new Error('价目表里没有 cpu_base / cpu_per_kb / 入口基础成本');
      }
      return { base, perKb, entry };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  fail(`读不到线上价目表（${PRICING_URL}）：${lastError}`);
};
const schedule = await fetchSchedule();
const GAS_CPU_BASE_NANOS = schedule.base;
const GAS_CPU_PER_KB_NANOS = schedule.perKb;
const GAS_ENTRY_BASE_NANOS = schedule.entry;

const end = new Date();
const start = new Date(end.getTime() - hours * 3600_000);
const iso = (d) => d.toISOString().replace(/\.\d+Z$/, 'Z');

const gql = await call('/graphql', {
  method: 'POST',
  body: JSON.stringify({
    query: `query($acc:String!,$s:Time!,$e:Time!){ viewer{ accounts(filter:{accountTag:$acc}){
      workersInvocationsAdaptive(limit:10000, filter:{datetime_geq:$s,datetime_leq:$e,scriptName:"norm"}){
        sum{ requests cpuTimeUs } } } } }`,
    variables: { acc: accountId, s: iso(start), e: iso(end) },
  }),
});
if (gql.errors?.length || !gql.data) {
  fail(`GraphQL 失败: ${JSON.stringify(gql.errors?.[0]?.message ?? `HTTP ${gql.status}`)}`);
}
const buckets = gql.data.viewer.accounts[0].workersInvocationsAdaptive;
const invocations = buckets.reduce((n, b) => n + b.sum.requests, 0);
const cpuUs = buckets.reduce((n, b) => n + b.sum.cpuTimeUs, 0);

// 空窗口 / 流量断档：没有调用就没有「实测 CPU」，判定不了定额是否漂移，直接跳过。
if (invocations < MIN_INVOCATIONS) {
  const skipped = { window_hours: hours, invocations, skipped: true };
  if (asJson) console.log(JSON.stringify(skipped));
  else console.log(`${hours}h 窗口内只有 ${invocations} 次调用（< ${MIN_INVOCATIONS}），样本不足，本轮不判定 CPU 定额。`);
  process.exit(0);
}

// 体积只存在于账本里：把窗口内的 output_tokens 折成字节，再按 cpu_per_kb 计
const epoch = Math.floor(start.getTime() / 1000);
const rows = queryD1(
  `SELECT COUNT(*) AS n, COALESCE(SUM(input_tokens), 0) AS tok_in, COALESCE(SUM(output_tokens), 0) AS tok_out FROM requests WHERE created_at >= ${epoch}`,
);

const actualNanos = Math.round((cpuUs / 1000) * NANOS_PER_CPU_MS); // cpuUs(µs) → ms → 纳
const kb = Math.ceil((rows.tok_out * BYTES_PER_TOKEN) / 1024);
// 与代码同构：cpu_base 只对落了一笔 inference 的转发收，cpu_per_kb 按出站 token 算。
// 入口那 315 纳/次照收，但它是非 CPU 成本，不进判定、只看个总数。
const entryNanos = invocations * GAS_ENTRY_BASE_NANOS;
const expectedNanos = rows.n * GAS_CPU_BASE_NANOS + kb * GAS_CPU_PER_KB_NANOS;
const ratio = expectedNanos === 0 ? 0 : actualNanos / expectedNanos;
const drift = Math.abs(ratio - 1);

// ── 长窗口同向校验：六小时窗口会被一批流量的「上游分帧」带偏 ──
// 每输出 token 的实测 CPU 随上游分帧（一次 SSE 事件塞几个 token）在 55–135 µs 之间变，
// 六小时窗口的噪声就有 ±40%：2026-11-29 一天里这台机器被叫醒六次，后三次都是噪声。
// 真正的价位变化会同时在长窗口里出现，所以判定改成「短窗口与长窗口同向越界才算漂」。
const LONG_HOURS = Number(process.env.CPU_DRIFT_LONG_HOURS ?? 24);
const longStart = new Date(Date.now() - LONG_HOURS * 3600_000);
const longGql = await call('/graphql', {
  method: 'POST',
  body: JSON.stringify({
    query: `query($acc:String!,$s:Time!,$e:Time!){ viewer{ accounts(filter:{accountTag:$acc}){
      workersInvocationsAdaptive(limit:10000, filter:{datetime_geq:$s,datetime_leq:$e,scriptName:"norm"}){
        sum{ requests cpuTimeUs } } } } }`,
    variables: { acc: accountId, s: iso(longStart), e: iso(new Date()) },
  }),
});
const longBuckets = longGql.data?.viewer?.accounts[0]?.workersInvocationsAdaptive ?? [];
const longInvocations = longBuckets.reduce((n, b) => n + b.sum.requests, 0);
const longCpuUs = longBuckets.reduce((n, b) => n + b.sum.cpuTimeUs, 0);
const longRows = queryD1(
  `SELECT COUNT(*) AS n, COALESCE(SUM(output_tokens), 0) AS tok_out FROM requests WHERE created_at >= ${Math.floor(longStart.getTime() / 1000)}`,
);
const longActual = Math.round((longCpuUs / 1000) * NANOS_PER_CPU_MS);
const longExpected =
  longRows.n * GAS_CPU_BASE_NANOS + Math.ceil((longRows.tok_out * BYTES_PER_TOKEN) / 1024) * GAS_CPU_PER_KB_NANOS;
const longRatio = longExpected > 0 ? longActual / longExpected : 0;
const longDrift = Math.abs(longRatio - 1);
const sameDirection = Math.sign(ratio - 1) === Math.sign(longRatio - 1);

const scale = longRatio || ratio || 1; // 建议值按长窗口给：短窗口的噪声不该进价位
const summary = {
  window_hours: hours,
  invocations,
  inferences: rows.n,
  input_tokens: rows.tok_in,
  output_tokens: rows.tok_out,
  actual_cpu_ms: +(cpuUs / 1000).toFixed(1),
  actual_nanos: actualNanos,
  expected_nanos: expectedNanos,
  entry_nanos: entryNanos,
  total_expected_nanos: entryNanos + expectedNanos,
  ratio: +ratio.toFixed(3),
  long_ratio: +longRatio.toFixed(3),
  long_window_hours: LONG_HOURS,
  suggested_cpu_base: Math.round(GAS_CPU_BASE_NANOS * scale),
  suggested_cpu_per_kb: Math.max(1, Math.round(GAS_CPU_PER_KB_NANOS * scale)),
  cpu_base: GAS_CPU_BASE_NANOS,
  cpu_per_kb: GAS_CPU_PER_KB_NANOS,
  threshold,
};

if (asJson) console.log(JSON.stringify(summary));
else {
  console.log(`${hours}h 窗口：${invocations} 次调用 / ${rows.n} 次推理，CF 实测 CPU ${(cpuUs / 1000).toFixed(1)} ms`);
  console.log(`线上定额（${PRICING_URL}）：入口 ${GAS_ENTRY_BASE_NANOS}/次，cpu_base ${GAS_CPU_BASE_NANOS}/次转发，cpu_per_kb ${GAS_CPU_PER_KB_NANOS}/KB`);
  console.log(`CPU 定额应收 ${expectedNanos} 纳（${rows.n} 次转发 × ${GAS_CPU_BASE_NANOS} + 出站 ${rows.tok_out} tok ≈ ${kb} KB × ${GAS_CPU_PER_KB_NANOS}）；入口 ${entryNanos} 纳另计`);
  console.log(`应收 ${expectedNanos} 纳 vs 实测 ${actualNanos} 纳 → 系数 ${ratio.toFixed(2)}`);
  console.log(`近 ${LONG_HOURS}h：应收 ${longExpected} 纳 vs 实测 ${longActual} 纳 → 系数 ${longRatio.toFixed(2)}`);
  console.log(`建议：cpu_base ${GAS_CPU_BASE_NANOS} → ${summary.suggested_cpu_base}，cpu_per_kb ${GAS_CPU_PER_KB_NANOS} → ${summary.suggested_cpu_per_kb}`);
}

if (drift > threshold && longDrift > threshold && sameDirection) {
  console.error(`✗ CPU 定额漂了：近 ${hours}h 实测/应收 = ${ratio.toFixed(2)}、近 ${LONG_HOURS}h = ${longRatio.toFixed(2)}（阈值 ±${threshold}）。按上面的「建议」改 src/gas.ts 的 cpu_base / cpu_per_kb。`);
  process.exit(1);
}
if (drift > threshold) {
  console.log(`· 近 ${hours}h 偏离到 ${ratio.toFixed(2)}，但近 ${LONG_HOURS}h 是 ${longRatio.toFixed(2)}（阈值 ±${threshold}）：窗口内分帧/流量结构变化，判定为噪声，不动价位。`);
}
console.log('✓ CPU 定额在阈值内');
