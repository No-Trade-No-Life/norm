import { Hono, type Context, type Next } from 'hono';
import type { Env } from './env';
import { HttpError } from './http';
import { logError } from './log';
import { authenticate, authenticateConsumer, type Identity, type Principal } from './auth';
import { availableNanos, totalSpendNanos, type PrincipalCounters } from './store';
import { publicRoutes } from './routes/public';
import { pricingRoutes } from './routes/pricing';
import { accountRoutes } from './routes/account';
import { providerRoutes } from './routes/providers';
import { proxyRoutes } from './routes/proxies';
import { trustedHostRoutes } from './routes/trusted-hosts';
import { buyLimitRoutes } from './routes/buy-limits';
import { consumerRoutes } from './routes/consumers';
import { consumerRoutes as consumerSelfRoutes } from './routes/consumer';
import { modelCatalogRoutes } from './routes/model-catalog';
import { modelRoutes } from './routes/models';
import { audioRoutes } from './routes/audio';
import { decisionRoutes } from './routes/decisions';
import { embeddingRoutes } from './routes/embeddings';
import { imageRoutes } from './routes/images';
import { videoRoutes } from './routes/videos';
import { searchRoutes } from './routes/search';
import { relayRoutes } from './routes/relay';
import { fingerprintPublicRoutes, fingerprintRelayRoutes } from './routes/fingerprints';
import { requestQueryRoutes } from './routes/requests';
import { vaultPublicRoutes, vaultSignedRoutes } from './routes/vault';
import { analyticsPublicRoutes, analyticsSignedRoutes } from './routes/analytics';
import { SITE_RATE_LIMIT_RETRY_AFTER, checkSiteRateLimit } from './rate-limit';
import { runGasControllerCron } from './gas-controller';
import { tickBaseVaultRelayer } from './vault';

/**
 * 两个面各放一份身份：管理面是 `Identity`（地址 + 是否新开户），转发面是 `Principal`
 * （地址 + 哪把下游 Token）。两者刻意不相互继承。
 */
type Variables = { principal: Identity | Principal };
type App = { Bindings: Env; Variables: Variables };

const app = new Hono<App>();

/**
 * 健康检查与构建证明端点豁免全站限速：部署流水线的 smoke test 与线上自检不能被限流误拦。
 */
const SITE_RATE_LIMIT_EXEMPT = new Set(['/api/v1/health', '/api/v1/attestation']);

/**
 * 全站级边缘限速：注册在所有鉴权与业务路由之前，拒单 0 D1 读、0 D1 写、0 上游请求。
 *
 * 只挡 `/api/v1/*` 与 `/v1/*`（静态资源由边缘直出，不进 Worker）。限流器未绑定或自身异常时
 * fail-open（见 `src/rate-limit.ts`），限速是保护层，不是正确性依赖。
 */
async function siteRateLimit(c: Context<App>, next: Next) {
  const { pathname } = new URL(c.req.url);
  if (c.req.method === 'GET' && SITE_RATE_LIMIT_EXEMPT.has(pathname)) {
    await next();
    return;
  }
  if (!(await checkSiteRateLimit(c.env))) {
    return c.json(
      { error: 'rate_limited', message: '全站请求频率过高，请稍后重试' },
      429,
      { 'Retry-After': String(SITE_RATE_LIMIT_RETRY_AFTER) },
    );
  }
  return next();
}

app.use('/api/v1/*', siteRateLimit);
app.use('/v1/*', siteRateLimit);

app.route('/api/v1', publicRoutes);
// 价目表：账本要能被用户自己核算，所以它就是公开数据。
app.route('/api/v1/pricing', pricingRoutes);
// 公开验资：链上金库地址、账本总额与站点实收 Gas 明细均可匿名核对。
app.route('/api/v1/funds', vaultPublicRoutes);
// 公开分析看板：基于 Analytics SQL 绑定按主机/模型/模式聚合，边缘缓存 180s。
app.route('/api/v1/analytics/public', analyticsPublicRoutes);
// 模型指纹探针全站共享缓存：匿名公开可读，含缓存时间与探针摘要。
app.route('/api/v1/fingerprints', fingerprintPublicRoutes);

/**
 * 登录只是「签名走通一次」：地址首次出现时由 authenticate 自动开户。
 *
 * 开户本身是行内幂等的：`principals` 的主键就是地址（`INSERT OR IGNORE`），
 * 不会开出第二个账户；新账户余额从 0 开始。
 * `created` 只在真正建了新行时才是 true。
 */
app.post('/api/v1/auth/login', async (c) => {
  const principal = await authenticate(c.req.raw, c.env);
  // 余额不落库：它就是五块只增累计数的一个算式，接口现算。
  const row = await c.env.DB.prepare(
    'SELECT recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos, created_at FROM principals WHERE address = ?',
  )
    .bind(principal.address)
    .first<PrincipalCounters & { created_at: number }>();
  return c.json({
    address: principal.address,
    balance_nanos: row ? availableNanos(row) : 0,
    // 五块只增累计数一起回：新账户余额从 0 开始，Gas 与 Token 分开统计。
    recharge_nanos: row?.recharge_nanos ?? 0,
    earn_nanos: row?.earn_nanos ?? 0,
    gas_spend_nanos: row?.gas_spend_nanos ?? 0,
    token_spend_nanos: row?.token_spend_nanos ?? 0,
    spend_nanos: row ? totalSpendNanos(row) : 0,
    withdraw_nanos: row?.withdraw_nanos ?? 0,
    created: principal.opened,
  });
});

/**
 * 管理面 `/api/v1/*`：只接受 Ed25519 签名。
 *
 * 账户、上游提供商、消费者密钥都是「浏览器里的人在操作」，所以一把下游密钥不该能
 * 凭空再铸一把下游密钥，也不该能撤销别人的上游提供商。
 */
function signedOnly() {
  const signed = new Hono<App>();
  signed.use('*', async (c, next) => {
    c.set('principal', await authenticate(c.req.raw, c.env));
    await next();
  });
  signed.route('/account', accountRoutes);
  signed.route('/funds', vaultSignedRoutes);
  signed.route('/providers', providerRoutes);
  signed.route('/proxies', proxyRoutes);
  signed.route('/trusted-hosts', trustedHostRoutes);
  signed.route('/buy-limits', buyLimitRoutes);
  // 模型总表：账户现在到底能调哪些模型，由管理面回答（不带下游 Token）。
  signed.route('/models', modelCatalogRoutes);
  signed.route('/consumers', consumerRoutes);
  // 个人与卖方分析：按调用方或供给方隔离读取 Analytics Engine 90 天数据。
  signed.route('/analytics', analyticsSignedRoutes);
  return signed;
}

/**
 * 转发面 `/v1/*`：只接受下游消费者 Token（`sk-norm-…`），没有任何签名入口。
 *
 * 两条入口用前缀划开，而不是在同一前缀上再按路径分流——那样两个 `/*` 中间件
 * 会互相抢同一个请求，谁先跑取决于注册顺序，而这种顺序没人看得出来。
 *
 * relay 自己的路径就是完整的 `/chat/completions`，挂在根上，
 * 于是 `/v1/chat/completions` 直接落在 relayRoutes 上。
 *
 * 模型清单（`/v1/models`）挂在这里而不是管理面：它要用上游密钥，而密钥服务端才有。
 * 它不扣费，只回答「这个上游有哪些模型」。
 */
function relayOnly() {
  const relay = new Hono<App>();
  relay.use('*', async (c, next) => {
    c.set('principal', await authenticateConsumer(c.req.raw, c.env));
    await next();
  });
  relay.route('/models', modelRoutes);
  // 转发面自查：拿着自己的钥匙问「我是哪把钥匙、为什么调不动」。纯读、0 Gas、不写 last_used_at。
  relay.route('/', consumerSelfRoutes);
  // 音频两个入口、图像一个入口、搜索一个入口与聊天入口同属转发面：
  // 同一把 Token、同一份余额、同一本账。
  relay.route('/', audioRoutes);
  relay.route('/', decisionRoutes);
  relay.route('/', embeddingRoutes);
  relay.route('/', imageRoutes);
  relay.route('/', videoRoutes);
  relay.route('/', searchRoutes);
  relay.route('/', relayRoutes);
  relay.route('/', fingerprintRelayRoutes);
  // 请求费用查询：网关按它结账。与上面几条同一把 Token、同一个账户，只是读而不写。
  relay.route('/', requestQueryRoutes);
  return relay;
}

app.route('/api/v1', signedOnly());
app.route('/v1', relayOnly());

app.notFound((c) => c.json({ error: 'not_found', message: `没有这个接口：${new URL(c.req.url).pathname}` }, 404));

app.onError((error, c) => {
  const path = new URL(c.req.url).pathname;
  if (error instanceof HttpError) {
    if (error.status >= 500) {
      logError('http_error', error, { method: c.req.method, path, status: error.status, code: error.code });
    }
    return c.json({ error: error.code, message: error.message }, error.status as 400, error.headers);
  }
  logError('unhandled_error', error, { method: c.req.method, path });
  return c.json({ error: 'internal_error', message: '服务内部错误' }, 500);
});

/** 静态资源与 SPA：Hash Router，所以只有 / 真正需要 index.html。 */
app.all('*', async (c) => {
  const { pathname } = new URL(c.req.url);
  if (pathname.startsWith('/api/') || pathname.startsWith('/v1/')) {
    return c.json({ error: 'not_found', message: `没有这个接口：${pathname}` }, 404);
  }
  return c.env.ASSETS.fetch(c.req.raw);
});

export default {
  fetch: app.fetch,
  request: app.request.bind(app),
  /**
   * 定时任务分发：
   *   - 每日 UTC 00:00：自动 Gas 双通道水库 PI 校准（路径 A，严格 fail-closed）；
   *   - 每 5 分钟：兜底唤醒独立 BaseVault 无状态中继推进在途提现与 Spoke -> Base CCTP 归集。
   */
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
    if (!controller.cron || controller.cron === '0 0 * * *') {
      ctx.waitUntil(runGasControllerCron(env));
    }
    ctx.waitUntil(tickBaseVaultRelayer(env));
  },
};
