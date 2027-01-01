import { Hono } from 'hono';
import { CATALOG, CATALOG_SHA256, isUnitPrice, priceNanos, unitPriceNanos } from '../catalog';
import { HOST_CATALOG, HOST_CATALOG_SHA256 } from '../host-catalog';
import type { Env } from '../env';
import { GAS_CONTROLLER_PARAMS, listGasEpochs, loadActiveGasRates, loadGasLifetimeSummary } from '../gas-controller';
import { CF_OFFICIAL_RATES, loadLiveGasTelemetry24h } from '../gas-telemetry';
import { groupByBaseUrl } from '../base-urls';
import { nowSeconds } from '../ids';
import { PROTOCOL_SCHEMAS } from '../protocols';
import { catalogMeta, siteCatalog, volumeCacheOptsFor } from './model-catalog';
import { buildConfigGapsReport, parseConfigGapsFilter } from '../config-gaps';
import { listActiveModelSummaries } from '../store';
import {
  loadUserStatsSnapshot,
  peekCachedUserStats,
  primeCachedUserStats,
  USER_STATS_CACHE_TTL_SECONDS,
  USER_STATS_STALE_WHILE_REVALIDATE_SECONDS,
  type UserStatsSnapshot,
} from '../user-stats';

export const publicRoutes = new Hono<{ Bindings: Env }>();

/**
 * 公开的模型资料：`GET /api/v1/model-catalog`。
 *
 * 为什么公开：这份资料是用来给外部核对的——价格与模态都是公开事实，藏着它只会让人
 * 拿页面上的数字去猜我们的口径。响应带 `version` 与 `sha256`（对规范化 JSON 求的
 * 摘要），客户端缓存 5 分钟；内容没变时按 ETag 回 304，不重复传几万字节。
 *
 * `nanos` 是同一份价目的账本单位：按 token 的条目是纳美元 / 1M token，按秒 / 按字符的
 * 条目是纳美元 / 单位（`price.unit`），让对账的人不必自己乘。
 */
publicRoutes.get('/model-catalog', (c) => {
  const etag = `"${CATALOG_SHA256}"`;
  if (c.req.header('If-None-Match') === etag) return c.body(null, 304);
  const models = CATALOG.models.map((entry) => ({
    ...entry,
    ...(entry.price === undefined
      ? {}
      : { nanos: isUnitPrice(entry.price) ? unitPriceNanos(entry.price) : priceNanos(entry.price) }),
  }));
  return c.json(
    {
      version: CATALOG.version,
      updated_at: CATALOG.updated_at,
      sha256: CATALOG_SHA256,
      count: CATALOG.models.length,
      models,
    },
    200,
    { ETag: etag, 'Cache-Control': 'public, max-age=300' },
  );
});

/**
 * 公开的主机名片目录：`GET /api/v1/host-catalog`。
 *
 * 与 `GET /api/v1/model-catalog` 同口径：公开随代码评审、随构建发布的 `catalog/hosts.json`，
 * 带 `version`、`sha256` 与 ETag（304 协商缓存）。只提供主机身份认证名片与自我介绍，
 * 不替代每个用户自己的信任白名单（`/api/v1/trusted-hosts`）。
 */
publicRoutes.get('/host-catalog', (c) => {
  const etag = `"${HOST_CATALOG_SHA256}"`;
  if (c.req.header('If-None-Match') === etag) return c.body(null, 304);
  return c.json(
    {
      version: HOST_CATALOG.version,
      updated_at: HOST_CATALOG.updated_at,
      sha256: HOST_CATALOG_SHA256,
      count: HOST_CATALOG.hosts.length,
      hosts: HOST_CATALOG.hosts,
    },
    200,
    { ETag: etag, 'Cache-Control': 'public, max-age=300' },
  );
});

publicRoutes.get('/health', (c) =>
  c.json({ ok: true, service: 'norm', version: '0.1.0', now: nowSeconds() }),
);

/**
 * 公开看板的缓存窗口：`/stats` 全部指标均直接聚合 `principals` / `providers` 小表
 * （含 `SUM(request_count)`，彻底告别 `COUNT(*) FROM requests` 50k+ 行全表扫），
 * 并保留 60 秒边缘缓存继续压缩免费读调用。
 */
const STATS_TTL_SECONDS = 60;

publicRoutes.get('/stats', async (c) => {
  // 缓存键固定成不带查询串的规范 URL：这个端点没有参数，查询串只是噪音。
  const cacheKey = new Request(new URL('/api/v1/stats', c.req.url).toString());
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const row = await c.env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM principals) AS principals,
       (SELECT COUNT(*) FROM providers WHERE revoked_at IS NULL AND enabled = 1) AS providers,
       (SELECT COALESCE(SUM(request_count), 0) FROM principals) AS requests,
       -- Gas（付给 Norm）与 Token（用户间价值转移）分开统计，均直接读 principals 累计数，不扫请求表。
       (SELECT COALESCE(SUM(gas_spend_nanos), 0) FROM principals) AS gas_spend_nanos,
       (SELECT COALESCE(SUM(token_spend_nanos), 0) FROM principals) AS token_spend_nanos,
       (SELECT COALESCE(SUM(earn_nanos), 0) FROM principals) AS earn_nanos,
       (SELECT COALESCE(SUM(gas_spend_nanos + token_spend_nanos), 0) FROM principals) AS spend_nanos,
       (SELECT COALESCE(SUM(recharge_nanos), 0) FROM principals) AS recharge_nanos,
       (SELECT COALESCE(SUM(withdraw_nanos), 0) FROM principals) AS withdraw_nanos,
       (SELECT COALESCE(SUM(MAX(recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos, 0)), 0) FROM principals) AS positive_balances_nanos`,
  ).first<{
    principals: number;
    providers: number;
    requests: number;
    gas_spend_nanos: number;
    token_spend_nanos: number;
    earn_nanos: number;
    spend_nanos: number;
    recharge_nanos?: number;
    withdraw_nanos?: number;
    positive_balances_nanos?: number;
  }>();

  const response = c.json({ ...row, window_hours: null }, 200, {
    'Cache-Control': `public, max-age=${STATS_TTL_SECONDS}`,
  });
  // 落缓存不占这次响应的延迟：访客先拿到这一版，写入交给 waitUntil。
  c.executionCtx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
});

/**
 * 公开用户看板聚合：`GET /api/v1/stats/users`（匿名只读，三层防打穿缓存）。
 *
 * 1. Isolate 内存缓存（10 分钟）：命中直接 0 D1 读、0 Cache API 调用；
 * 2. Cloudflare Edge Cache（`caches.default`，10 分钟 + 5 分钟 SWR，规范 URL 忽略查询串）：跨实例共享；
 * 3. 同实例 Single-Flight 合并：缓存到期瞬间并发请求只发 1 次 `DB.batch`，且绝不扫描 `requests` / `ledger` 大表。
 */
publicRoutes.get('/stats/users', async (c) => {
  const memHit = peekCachedUserStats(c.env);
  if (memHit) {
    return c.json(memHit.snapshot, 200, {
      'Cache-Control': `public, max-age=${memHit.remainingSeconds}, s-maxage=${memHit.remainingSeconds}, stale-while-revalidate=${USER_STATS_STALE_WHILE_REVALIDATE_SECONDS}`,
      'X-Norm-Cache': 'HIT-MEM',
    });
  }

  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request(new URL('/api/v1/stats/users', c.req.url).toString());
  if (cache) {
    const edgeHit = await cache.match(cacheKey);
    if (edgeHit) {
      // 回填进程内内存缓存不阻塞响应，失败时静默忽略。
      c.executionCtx.waitUntil(
        edgeHit
          .clone()
          .json<UserStatsSnapshot>()
          .then((snap) => {
            if (snap && typeof snap.next_refresh_at === 'number') {
              primeCachedUserStats(c.env, snap);
            }
          })
          .catch(() => {}),
      );
      return edgeHit;
    }
  }

  const { snapshot, fromMemory } = await loadUserStatsSnapshot(c.env);
  const cacheControl = `public, max-age=${USER_STATS_CACHE_TTL_SECONDS}, s-maxage=${USER_STATS_CACHE_TTL_SECONDS}, stale-while-revalidate=${USER_STATS_STALE_WHILE_REVALIDATE_SECONDS}`;
  const response = c.json(snapshot, 200, {
    'Cache-Control': cacheControl,
    'X-Norm-Cache': fromMemory ? 'HIT-MEM' : 'MISS',
  });

  if (cache && !fromMemory) {
    const edgeCopy = new Response(response.clone().body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'Cache-Control': cacheControl,
        'X-Norm-Cache': 'HIT-EDGE',
      },
    });
    c.executionCtx.waitUntil(cache.put(cacheKey, edgeCopy));
  }
  return response;
});

/**
 * 上游提供商看板：按 base_url 聚合。
 *
 * 后端不预设官方信任清单——这里只回客观聚合事实（地址、主机名、数量、协议集合）；
 * 谁值得信任由每个用户在自己的信任白名单（`/api/v1/trusted-hosts`）里决定。
 */
publicRoutes.get('/base-urls', async (c) =>
  c.json({ items: await groupByBaseUrl(c.env) }, 200, {
    // 浏览器与代理侧短缓存 60 秒（与 /stats 同口径），减少重复读打进 Worker；
    // 刻意不写 Worker 内 caches.default，保持新增/启停上游后直连接口的读后写一致性。
    'Cache-Control': 'public, max-age=60',
  }),
);

/**
 * 协议清单：每条协议的上游契约——说什么方言、基址由谁给、配置时要填哪些字段。
 *
 * 前端的表单「先选协议、再按协议渲染字段」读的就是这张表，服务端创建时也按同一份判定；
 * 没有秘密，所以公开。加一条协议 = 这里多一行，前后端都不用改。
 */
/**
 * 公开 P2P 市场盘口：`GET /api/v1/market`（匿名可读，缓存 60 秒）。
 *
 * 与 `GET /api/v1/models` 的 `site` 切片同源——不带任何账户私密信息，
 * 返回全站可成交的模型报价榜、每条卖单的挂牌倍率与上游主机，供首页实时行情条与
 * 未开户访客直接浏览市场深度。
 */
publicRoutes.get('/market', async (c) => {
  const site = await siteCatalog(c.env, volumeCacheOptsFor(c));
  return c.json(
    {
      fetched_at: nowSeconds(),
      catalog: catalogMeta(),
      ...site,
    },
    200,
    { 'Cache-Control': 'public, max-age=60' },
  );
});

/**
 * 自动 Gas 控制器公开只追加账本：`GET /api/v1/gas/epochs`（匿名可读，缓存 60 秒）。
 *
 * 完整公开算法超参数、安全护栏、当前生效动态费率，以及最近 N 期只追加 `gas_epochs`
 * 快照（含 CF GraphQL 原始观测与控制器内部状态），供任何人代入开源纯函数
 * `stepGasController()` 逐纳美元独立复算。
 */
publicRoutes.get('/gas/epochs', async (c) => {
  const limitRaw = Number(c.req.query('limit') ?? 30);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(90, Math.floor(limitRaw))) : 30;
  const [active, epochs, lifetime] = await Promise.all([
    loadActiveGasRates(c.env),
    listGasEpochs(c.env, limit),
    loadGasLifetimeSummary(c.env),
  ]);
  const live_24h = await loadLiveGasTelemetry24h(c.env, active, {
    prevEpochOverdraftDeficitNanos: epochs[0]?.overdraft_deficit_nanos ?? null,
  });
  return c.json(
    {
      params: GAS_CONTROLLER_PARAMS,
      official_rates: CF_OFFICIAL_RATES,
      active,
      lifetime,
      live_24h,
      epochs,
    },
    200,
    { 'Cache-Control': 'public, max-age=60' },
  );
});

/**
 * 全站配置与信息缺失巡检：`GET /api/v1/config-gaps`（匿名只读，60 秒短缓存）。
 *
 * 集中列出线上启用上游模型、协议声明模型、受监督目录（`catalog/models.json`）与运行期配置
 * 中的缺失项（例如未收录目录的模型、缺少官方指导价无法上架的模型、未知厂商前缀与半配置变量），
 * 仅输出客观聚合事实与修复指引，绝不暴露任何用户地址、上游 ID、备注、基址或密钥。
 *
 * 支持按 `?category=model|catalog|runtime`、`?severity=error|warning`、`?code=...`（均支持逗号
 * 分隔多值）过滤，`ok` 为过滤后 `summary.total === 0`，可直接供自动化巡检器（如 Cybion 终极机器）消费。
 */
publicRoutes.get('/config-gaps', async (c) => {
  const filter = parseConfigGapsFilter({
    category: c.req.query('category'),
    severity: c.req.query('severity'),
    code: c.req.query('code'),
  });
  const activeModels = await listActiveModelSummaries(c.env);
  const report = buildConfigGapsReport({
    env: c.env,
    activeModels,
    filter,
    checkedAt: nowSeconds(),
  });
  return c.json(report, 200, {
    'Cache-Control': 'public, max-age=60',
  });
});

publicRoutes.get('/protocols', (c) =>
  c.json({ items: PROTOCOL_SCHEMAS }, 200, {
    // 编译期常量表，随部署更新，允许浏览器/代理缓存 5 分钟压缩免费读流量。
    'Cache-Control': 'public, max-age=300',
  }),
);

/**
 * 可信发布证明：把「线上跑的到底是哪份代码」变成可核对的数字。
 * 这些值由 CI 在构建后写入 Worker 变量（见 .github/workflows/release.yml），
 * 任何人 `pnpm build` 后算一次 sha256 就能比出来。
 */
publicRoutes.get('/attestation', (c) =>
  c.json({
    service: 'norm',
    repository: 'https://github.com/No-Trade-No-Life/norm',
    commit: c.env.ATTEST_COMMIT || null,
    built_at: c.env.ATTEST_BUILT_AT || null,
    source_sha256: c.env.ATTEST_SOURCE_SHA256 || null,
    assets_sha256: c.env.ATTEST_ASSETS_SHA256 || null,
    run_url: c.env.ATTEST_RUN_URL || null,
    // 只报「是哪一条」的机器可读编号，措辞由每个客户端自己决定——
    // 把这些句子写死在这里，英文界面就会原样显示中文。
    policy: {
      logs: 'no-bodies',
      storage: 'billing-fields-only',
      keys: 'sealed-at-rest',
    },
  }, 200, {
    // 构建证明必须是「现在这一版」：它一旦被边缘缓存，部署核对就会读到上一版，
    // 把一次成功的上线判成失败（2026-11-25 那次就是这样红的）。
    'Cache-Control': 'no-store',
  }),
);
