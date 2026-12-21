import { Hono } from 'hono';
import { canOwnPool, type Env } from '../env';
import type { Identity } from '../auth';
import { fail } from '../http';
import { nowSeconds, uuidv4 } from '../ids';
import { logError } from '../log';
import { PROTOCOLS, isProtocol, protocolFor, type ModelInfo, type Protocol } from '../protocols';
import { hostOf } from '../base-urls';
import { parseModalitiesInput, parseModalitiesText, probeErrorText, probeProviderModels } from '../models';
import { balanceErrorText, probeProviderBalance } from '../balance';
import { catalogFor, isUnitPrice, priceNanos, toNanos } from '../catalog';
import { MAX_PRICE_RATE_BPS, applyBps, audioRateFor, imageRateFor, imageRatesAtBps, rateBps, videoRateFor, videoRatesAtBps } from '../pricing';
import { normalizeModelName } from '../model-names';
import { isSearchModel, searchModelFor } from '../search';
import { DEEPSEEK_SEARCH_CALL_NANOS } from '../deepseek';
import { keyHintOf, sealProviderKey } from '../seal';
import { connectTargetOf, parseProxyUrl, proxyHintOf } from '../proxy';
import { summarizeProxyError } from '../circuit';
import { probeProviderProxy, probeProxyTarget } from '../tunnel';
import {
  applyProviderModels,
  clearProviderCooldown,
  dropProviderModel,
  ensureProviderAudioModels,
  ensureProviderSearchModel,
  ensureProviderVideoModels,
  dropProviderModels,
  findProvider,
  findProviderModel,
  insertProviderModel,
  listProviderModels,
  listProviders,
  recordProviderProxyStatus,
  setProviderModelListing,
  type ProviderModelRow,
} from '../store';
import { copilotCredentialOf, copilotDevicePoll, copilotDeviceStart } from '../copilot';
import {
  openaiAccountHint,
  openaiAuthorize,
  openaiCredentialOf,
  openaiCredentialText,
  openaiExchange,
  type CredentialParse,
} from '../oauth';

type Body = {
  /**
   * 人看的名字。**可选、可空**：没有标签不该拦住一条能跑的上游，`null` / 空串 / 不填
   * 都是「没有标签」，库里存 NULL，页面上退回主机名。
   */
  label?: string | null;
  /** 基址：协议钉死时（`deepseek`）可以不填；通用协议必填。 */
  base_url?: string;
  /** 上游提供商明文密钥：只在这一次请求体里出现，服务端立刻封装，之后再也不见明文。 */
  provider_key?: string;
  protocol?: string;
  /**
   * private / pool，默认 private。pool 的那条是**公共池**：所有账户在自己的上游
   * 不可用时都能兜底用到它。只有站点地址（POOL_ADMIN_ADDRESSES）能写这个值。
   */
  scope?: string;
  /** 可选，默认启用。禁用后不参与选址。 */
  enabled?: boolean;
  /**
   * 这条上游专用的 HTTP 代理：`http://host:port`，可带 `user:pass`。
   * 不填 = 直连；更新时空串 = 拆掉原来那条。
   */
  proxy_url?: string | null;
};

/** 库里密文的封装方式。改这个常量意味着要迁移全部旧密文。 */
const KDF = 'aes-256-gcm+worker-secret';

export const providerRoutes = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();

providerRoutes.get('/', async (c) => {
  const address = c.get('principal').address;
  return c.json({
    items: await listProviders(c.env, address),
    // 「公开」只有一个开关（进公共池），但能拨它的只有站点地址：前端据此把开关置灰，
    // 而不是让人点完才收一个 403。
    can_own_pool: canOwnPool(c.env, address),
  });
});

/**
 * 开始一次 OpenAI OAuth：现生成 PKCE（S256）与 state，把授权地址交给浏览器。
 *
 * Norm 不存这次流程的任何状态。verifier 随响应回到浏览器，回调回来时再一起送回来——
 * 换币要的正是它，而它只存在于发起授权的这只浏览器里。没有服务端那张流程表，就没有
 * 过期清理，也没有多实例一致性问题。
 *
 * 回调地址是 `http://localhost:1455/auth/callback`：那台机器上不会有服务在听，浏览器会停在
 * 「连不上」，而地址栏里已经有 code 与 state。把那一行贴回来就是这一步的人机接口。
 */
providerRoutes.post('/oauth/start', async (c) => c.json(await openaiAuthorize()));

/**
 * 用回调 URL 里的 code 换一对令牌，回给浏览器当 provider_key。
 *
 * 令牌走的还是 BYOK 那条老路：经过浏览器、由浏览器在创建上游时交回来一次，服务端立刻封装。
 * 所以这里不回别的、也不落库——它只是一次「把 code 换成令牌」的翻译。
 */
providerRoutes.post('/oauth/exchange', async (c) => {
  const body = await c.req.json<{ code?: string; verifier?: string }>();
  const code = (body.code ?? '').trim();
  const verifier = (body.verifier ?? '').trim();
  if (!code || !verifier) fail(400, 'oauth_parameters_missing', '需要授权码 code 与本次授权的 verifier');

  let credential;
  try {
    credential = await openaiExchange({ code, verifier });
  } catch (error) {
    // 换币失败是上游的答案（code 过期、verifier 对不上），原话交回去才好查。
    fail(502, 'oauth_exchange_failed', (error as Error).message);
  }
  return c.json({ provider_key: openaiCredentialText(credential), account_id: credential.account_id });
});

/**
 * 开始一次 GitHub Copilot 的设备码授权：把「一串码 + 一个地址」交给浏览器。
 *
 * 与 OpenAI 那条路的区别只在手势：那边是授权码 + 回调行，这边是把码敲进 github.com；
 * 共同点是**服务端不存流程状态**——`device_code` 随响应回到浏览器，下一次轮询带回来。
 * 所以这里不落库、不签名、不占任何存储。
 */
providerRoutes.post('/copilot/device/start', async (c) => {
  try {
    return c.json(await copilotDeviceStart());
  } catch (error) {
    // 打不出去 / GitHub 拒了：原话交回去。「服务内部错误」会把唯一一条能诊断的信息吞掉。
    fail(502, 'copilot_device_unavailable', (error as Error).message);
  }
});

/**
 * 问一次「人点完了没有」。成了就把那枚 `ghu_…` 当 provider_key 交回去——它走的还是 BYOK
 * 那条老路：经过浏览器、由浏览器在创建上游时交回来一次，服务端立刻封装。
 *
 * GitHub 把「还在等」「问太勤」「码过期」「被拒了」都写成 HTTP 200 + `error`，所以这里
 * 如实转述那四种状态，而不是把「还没成」当成一次 502。
 */
providerRoutes.post('/copilot/device/poll', async (c) => {
  const body = await c.req.json<{ device_code?: string }>();
  const deviceCode = (body.device_code ?? '').trim();
  if (!deviceCode) fail(400, 'device_code_missing', '需要上一次设备码授权拿到的 device_code');
  try {
    return c.json(await copilotDevicePoll(deviceCode));
  } catch (error) {
    fail(502, 'copilot_device_unavailable', (error as Error).message);
  }
});

/**
 * 保存前测试一条代理地址（只测连通、认证与 CONNECT 握手，不落库、不记录明文）。
 * 若提供了 base_url 或固定基址的 protocol，则测试到该上游主机端口的 CONNECT 隧道；
 * 否则以 `api.openai.com:443` 作为默认目标验证代理自身是否可建隧道。
 */
providerRoutes.post('/proxy/probe', async (c) => {
  const body = await c.req.json<{ proxy_url?: string; base_url?: string; protocol?: string }>();
  const proxyUrl = (body.proxy_url ?? '').trim();
  const proxy = parseProxyUrl(proxyUrl);
  if (proxy === null) {
    fail(400, 'proxy_url_invalid', 'proxy_url 只能是 http:// 或 https:// 的 host:port，可带 user:pass');
  }
  const givenBaseUrl = (body.base_url ?? '').trim();
  let targetUrl = givenBaseUrl;
  if (!targetUrl && typeof body.protocol === 'string' && isProtocol(body.protocol)) {
    targetUrl = protocolFor(body.protocol).base_url ?? '';
  }
  if (!targetUrl) targetUrl = 'https://api.openai.com';
  const connectTarget = connectTargetOf(targetUrl);
  if (connectTarget === null) {
    fail(400, 'base_url_invalid', 'base_url 必须是绝对 URL');
  }
  const probe = await probeProxyTarget({ proxy, target: connectTarget });
  return c.json(
    {
      configured: true,
      proxy_hint: proxyHintOf(proxyUrl),
      checked_at: nowSeconds(),
      ...probe,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

/**
 * 检查一条已保存上游的代理状态，并把结果落库到 `providers.proxy_status / proxy_error / proxy_checked_at`。
 * 若代理测试通过且该上游正因代理故障处于熔断期，顺带解除代理熔断，使其立刻恢复参与选址。
 */
providerRoutes.post('/:id/proxy/probe', async (c) => {
  const address = c.get('principal').address;
  const provider = await findProvider(c.env, address, c.req.param('id'));
  if (!provider) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  const checkedAt = nowSeconds();
  const probe = await probeProviderProxy({ env: c.env, address, provider });
  if (probe.configured) {
    await recordProviderProxyStatus(
      c.env,
      provider.id,
      probe.ok ? 'ok' : 'error',
      probe.ok ? null : summarizeProxyError(probe.error ?? '代理不可达'),
      checkedAt,
      { clearProxyCooldown: probe.ok },
    );
  }
  return c.json(
    {
      id: provider.id,
      proxy_hint: provider.proxy_hint,
      checked_at: checkedAt,
      ...probe,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

providerRoutes.post('/', async (c) => {
  const body = await c.req.json<Body>();
  // 标签不填就不填：它只影响回头认人，不影响这条上游能不能用。
  const label = labelOf(body.label);
  // 协议可省，默认最通用的 chat；scope 不写就绝不会进池子。
  const protocol = body.protocol ?? 'openai-chat';
  // 不写就绝不会进池子：池子里的密钥是站点的，进不进是一个显式动作。
  const scope = body.scope ?? 'private';
  const enabled = body.enabled ?? true;

  if (!isProtocol(protocol)) fail(400, 'protocol_invalid', `protocol 只能是 ${PROTOCOLS.join(' / ')}`);
  if (scope !== 'private' && scope !== 'pool') fail(400, 'scope_invalid', 'scope 只能是 private / pool');
  if (scope === 'pool' && !canOwnPool(c.env, c.get('principal').address)) {
    fail(403, 'pool_forbidden', '只有站点地址可以把上游放进公共池');
  }
  if (typeof enabled !== 'boolean') fail(400, 'enabled_invalid', 'enabled 必须是布尔值');

  // 基址从哪来由协议决定：厂商协议（`deepseek` / `opencode-go`）的地址是协议自带的，用户不填；通用的
  // 四条方言才要用户填自己的上游。填了固定协议的地址且对不上，说明调用方以为它能选。
  const profile = protocolFor(protocol);
  const fixedBaseUrl = profile.base_url;
  const givenBaseUrl = (body.base_url ?? '').trim().replace(/\/+$/, '');
  if (fixedBaseUrl !== undefined && givenBaseUrl && givenBaseUrl !== fixedBaseUrl) {
    fail(400, 'base_url_fixed', `${protocol} 协议的基址固定为 ${fixedBaseUrl}，不要另填 base_url`);
  }
  const baseUrl = fixedBaseUrl ?? givenBaseUrl;
  if (!baseUrl || !hostOf(baseUrl)) fail(400, 'base_url_invalid', 'base_url 必须是绝对 URL');
  const keyless = profile.keyless === true;
  if (!keyless && !body.provider_key?.trim()) fail(400, 'provider_key_missing', '缺少 provider_key');

  const now = nowSeconds();
  const address = c.get('principal').address;
  // 上游提供商不按时间被扫描，只是一个被引用的名字：UUID v4。
  const id = uuidv4();

  // 明文只活在这几行里：封装后立刻丢弃，既不进 D1 也不进日志。免密钥协议封装空串、提示为「—」。
  const providerKey = keyless ? '' : (body.provider_key ?? '').trim();
  const oauth = keyless ? null : credentialFor(protocol, providerKey);
  const sealedKey = await sealProviderKey({ env: c.env, address, providerId: id, providerKey });
  // 代理地址和密钥一样进门就封装：里面通常带着 user:pass，明文不该在库里过夜。
  const proxyUrl = (body.proxy_url ?? '').trim();
  if (proxyUrl !== '' && parseProxyUrl(proxyUrl) === null) {
    fail(400, 'proxy_url_invalid', 'proxy_url 只能是 http:// 或 https:// 的 host:port，可带 user:pass');
  }
  const sealedProxy =
    proxyUrl === '' ? '' : await sealProviderKey({ env: c.env, address, providerId: id, providerKey: proxyUrl });

  await c.env.DB.prepare(
    `INSERT INTO providers
       (id, address, label, base_url, key_hint, sealed_key, kdf,
        protocol, scope, enabled, created_at, sealed_proxy, proxy_hint)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      address,
      label,
      baseUrl,
      keyless ? '—' : hintOf(providerKey, oauth),
      sealedKey,
      KDF,
      protocol,
      scope,
      enabled ? 1 : 0,
      now,
      sealedProxy,
      proxyHintOf(proxyUrl),
    )
    .run();

  // 清单不在这里抓：`provider_models` 只在人按下「拉取」并勾选之后更新（见 `POST /:id/models/apply`），
  // 新建一条上游不该偷偷打一次它、更不该因为打不通就写下一份空快照。没有清单的上游
  // 仍然按「未知」参与兜底。
  //
  // 唯一在这里落地的一行是**搜索型号**：它不在任何一家的 `/models` 里（协议自带的能力），
  // 不主动写一行，就永远没人能上架它、也没人能按型号单独调它。
  await ensureProviderSearchModel(c.env, id, protocol, now);
  await ensureProviderVideoModels(c.env, id, protocol, now);
  await ensureProviderAudioModels(c.env, id, protocol, now);

  return c.json({ id, scope }, 201);
});

/**
 * 把一条已在名下的上游放进 / 拿回公共池。只有站点地址能动这个开关：
 * 池子里的密钥是站点付钱，别人往里塞一条等于替站点决定「拿什么服务全站」。
 */
providerRoutes.post('/:id/scope', async (c) => {
  const { scope } = await c.req.json<{ scope?: string }>();
  if (scope !== 'private' && scope !== 'pool') fail(400, 'scope_invalid', 'scope 只能是 private / pool');
  const address = c.get('principal').address;
  if (scope === 'pool' && !canOwnPool(c.env, address)) fail(403, 'pool_forbidden', '只有站点地址可以把上游放进公共池');
  const id = c.req.param('id');
  const updated = await c.env.DB.prepare(
    'UPDATE providers SET scope = ? WHERE id = ? AND address = ? AND revoked_at IS NULL',
  )
    .bind(scope, id, address)
    .run();
  if (updated.meta.changes === 0) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  return c.json({ id, scope });
});

providerRoutes.post('/:id/enabled', async (c) => {
  const { enabled } = await c.req.json<{ enabled?: boolean }>();
  if (typeof enabled !== 'boolean') fail(400, 'enabled_invalid', 'enabled 必须是布尔值');
  const address = c.get('principal').address;
  const id = c.req.param('id');
  // 重新启用时顺带复位熔断冷却：用户显式操作意味着希望立刻恢复参与选址。
  const updated = await c.env.DB.prepare(
    enabled
      ? 'UPDATE providers SET enabled = 1, cooldown_until = NULL, cooldown_reason = NULL WHERE id = ? AND address = ? AND revoked_at IS NULL'
      : 'UPDATE providers SET enabled = 0 WHERE id = ? AND address = ? AND revoked_at IS NULL',
  )
    .bind(id, address)
    .run();
  if (updated.meta.changes === 0) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  return c.json({ id, enabled: enabled ? 1 : 0 });
});

/** 人工解除一条上游提供商的熔断冷却（例如已在控制台开启 Extra Usage 或充值）。 */
providerRoutes.post('/:id/cooldown/reset', async (c) => {
  const address = c.get('principal').address;
  const id = c.req.param('id');
  const ok = await clearProviderCooldown(c.env, address, id);
  if (!ok) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  return c.json({ id, cleared: true });
});

/**
 * 这条上游承认的模型名：`provider_models` 里的行，按名字排序。
 *
 * 没有第二份名单：上游说的、人加的，都在这张表里。`models_fetched_at` 只说明上一次
 * 「拉取」是什么时候，不参与「这行算不算数」——算不算数只看行在不在。
 */
/** 纳美元 → 美元字符串：`6_000_000` → `0.006`。页面照着它显示「一张图多少钱」。 */
function usdOf(nanos: number): string {
  const whole = Math.floor(nanos / 1_000_000_000);
  const rest = nanos - whole * 1_000_000_000;
  if (rest === 0) return String(whole);
  return `${whole}.${String(rest).padStart(9, '0').replace(/0+$/, '')}`;
}

/**
 * 一行清单的读法：上游的事实（模态）、模型资料里的事实（官方指导价与模态）、以及这一行
 * 自己的公开状态。
 *
 * `official` 直接来自 `catalog/models.json`——那是**引用**，不是在这里重新判断一遍：
 * 资料里没有官方指导价，`can_list` 就是 false，页面据此把上架开关置灰。上架的锚点是
 * 「有可核对的官方指导价」，不是「有 token 单价」，而且锚点有三个家：
 *
 *   - 按 token 卖的换算成 `rates`（纳美元 / 1M token）；
 *   - 按秒 / 按字符卖的换算成 `unit_rates`（纳美元 / 单位）；
 *   - 按张卖的图像型号在 `official.image_price`（美元 / 张，低 / 中 / 高）里，换算成
 *     `image_rates`（纳美元 / 张）——每张多少钱不在模型资料里，在图像价目表里。
 *
 * 三者都是 倍率 × 官方价 / 10000，且只有能上架时才有。
 */
function providerModelView(row: ProviderModelRow, protocol: Protocol) {
  const official = catalogFor(row.model);
  const price = official?.price;
  // 搜索型号的自有事实：它不靠 catalog 里的官方价锚定，报价由方言自己算（按成功调用一口价，
  // 或按上游报的 token 与通用价目表）。还要这条上游**真的**带这个搜索型号，否则那一行只是
  // 一个与型号同名的字符串。
  const search = isSearchModel(row.model) && searchModelFor(protocol) === row.model ? row.model : null;
  // 音频 / 图像 / 视频型号的官方价可能在 pricing.ts 里（如 0 元的 edge-tts 或分档价目表）。
  const audioRate = audioRateFor(row.model);
  const imageRate = imageRateFor(row.model);
  const videoRate = videoRateFor(row.model);
  const canList =
    price !== undefined || search !== null || audioRate !== null || imageRate !== null || videoRate !== null;
  const tokenPrice = price !== undefined && !isUnitPrice(price) ? price : null;
  const unitPrice = price !== undefined && isUnitPrice(price) ? price : null;
  return {
    model: row.model,
    modalities: parseModalitiesText(row.modalities) ?? null,
    fetched_at: row.fetched_at,
    is_public: row.is_public === 1,
    price_rate_bps: row.price_rate_bps,
    // `search` 非空 = 这一行是一次搜索能力：`priced_by` 说它怎么算钱，前端据此显示。
    search:
      search === null
        ? null
        : {
            dialect: search,
            priced_by: search === 'deepseek-search' ? 'call' : 'tokens',
            call_nanos: search === 'deepseek-search' ? DEEPSEEK_SEARCH_CALL_NANOS : null,
          },
    official:
      official === null
        ? null
        : {
            match: official.match,
            kind: official.kind,
            billing: official.billing,
            input: official.input,
            output: official.output,
            ...(official.price === undefined ? {} : { price: official.price }),
            ...(imageRate === null
              ? {}
              : {
                  image_price: {
                    low: usdOf(imageRate.nanos.low),
                    medium: usdOf(imageRate.nanos.medium),
                    high: usdOf(imageRate.nanos.high),
                  },
                }),
            ...(videoRate === null
              ? {}
              : {
                  video_price: Object.fromEntries(
                    Object.entries(videoRate.nanos).filter((entry): entry is [string, number] => entry[1] !== undefined).map(([res, nanos]) => [res, usdOf(nanos)]),
                  ),
                }),
            source: official.source,
            checked_at: official.checked_at,
            ...(official.note === undefined ? {} : { note: official.note }),
          },
    can_list: canList,
    rates: tokenPrice === null ? null : rateBps(priceNanos(tokenPrice), row.price_rate_bps),
    unit_rates:
      unitPrice !== null
        ? { unit: unitPrice.unit, nanos: applyBps(toNanos(unitPrice.amount), row.price_rate_bps) }
        : audioRate !== null && audioRate.unit !== 'token'
          ? { unit: audioRate.unit, nanos: applyBps(audioRate.nanos, row.price_rate_bps) }
          : null,
    image_rates: imageRate === null ? null : imageRatesAtBps(row.model, row.price_rate_bps),
    video_rates: videoRate === null ? null : videoRatesAtBps(row.model, row.price_rate_bps),
  };
}

/**
 * 问一次上游「现在还有多少余额 / 额度」，只答不写库（OAuth 凭据临近过期时会自动保鲜）。
 *
 * 与 `POST /:id/models/probe` 同一条边界：Norm 自身鉴权或找不到上游回 401 / 404；
 * 一旦进入探测，始终回 HTTP 200 + 结构化体（`supported` / `ok` / `error`），避免把上游 401
 * 混成 Norm 自身签名失效。响应显式带 `Cache-Control: no-store`。
 */
providerRoutes.get('/:id/balance', async (c) => {
  const address = c.get('principal').address;
  const provider = await findProvider(c.env, address, c.req.param('id'));
  if (!provider) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  const probe = await probeProviderBalance({ env: c.env, address, provider });
  const fetchedAt = nowSeconds();
  if (provider.sealed_proxy !== '') {
    if (!probe.ok && probe.kind === 'proxy') {
      await recordProviderProxyStatus(
        c.env,
        provider.id,
        'error',
        summarizeProxyError(probe.message),
        fetchedAt,
      );
    } else if (
      probe.ok ||
      probe.kind === 'upstream' ||
      probe.kind === 'invalid' ||
      (probe.kind === 'unreachable' && probe.proxy_ok === true)
    ) {
      await recordProviderProxyStatus(c.env, provider.id, 'ok', null, fetchedAt, { clearProxyCooldown: true });
    }
  }
  if (probe.ok) {
    return c.json(
      {
        id: provider.id,
        protocol: provider.protocol,
        supported: true,
        ok: true,
        fetched_at: fetchedAt,
        latency_ms: probe.latency_ms,
        available: probe.snapshot.available,
        plan: probe.snapshot.plan,
        unlimited: probe.snapshot.unlimited,
        balances: probe.snapshot.balances,
        windows: probe.snapshot.windows,
        raw: probe.snapshot.raw,
        error: null,
        error_source: null,
      },
      200,
      { 'Cache-Control': 'no-store' },
    );
  }
  return c.json(
    {
      id: provider.id,
      protocol: provider.protocol,
      supported: probe.supported,
      ok: false,
      fetched_at: fetchedAt,
      latency_ms: 0,
      available: null,
      plan: null,
      unlimited: false,
      balances: [],
      windows: [],
      raw: null,
      error: balanceErrorText(probe),
      error_source: probe.kind === 'proxy' ? 'proxy' : probe.kind === 'local' ? 'local' : 'upstream',
      ...(probe.kind === 'proxy' ? { proxy_stage: probe.stage } : {}),
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

providerRoutes.get('/:id/models', async (c) => {
  const address = c.get('principal').address;
  const provider = await findProvider(c.env, address, c.req.param('id'));
  if (!provider) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  const rows = await listProviderModels(c.env, provider.id);
  return c.json({
    id: provider.id,
    models: rows.map((row) => providerModelView(row, provider.protocol)),
    models_fetched_at: provider.models_fetched_at,
  });
});

/**
 * 手动加一行：清单就是 `provider_models`，加一行等于说「这条上游承认它」。
 *
 * 与凭证表单是两件事：密钥、基址、协议决定「怎么打」，模型名决定「承认哪些名字」。
 * 混在一个表单里只会互相拖累——加一个名字不该逼人重新填一次密钥，反过来也一样。
 */
providerRoutes.post('/:id/models', async (c) => {
  const body = await c.req.json<{ model?: unknown }>();
  const parsed = normalizeModelName(body.model);
  if (!parsed.ok) fail(400, 'model_invalid', parsed.message);
  const address = c.get('principal').address;
  const provider = await findProvider(c.env, address, c.req.param('id'));
  if (!provider) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  // 搜索型号是协议自带的能力：这条协议不带它，写了也只是一行与型号同名的字符串。
  if (isSearchModel(parsed.name)) {
    fail(
      400,
      'model_is_search',
      `${parsed.name} 是搜索型号，由协议自带：${
        searchModelFor(provider.protocol) === parsed.name
          ? '这条上游已经有它那一行了'
          : `这条上游是 ${provider.protocol}，不带它`
      }`,
    );
  }
  const inserted = await insertProviderModel(c.env, provider.id, parsed.name, nowSeconds());
  if (!inserted) fail(409, 'model_exists', `这条上游已经有 ${parsed.name} 了`);
  return c.json({ id: provider.id, model: parsed.name }, 201);
});

/**
 * 单个型号的公开上架 / 下架与倍率：`PATCH /api/v1/providers/:id/models/:model`。
 *
 * 上架是一行的事，不是整条上游的事：请求体只带 `is_public` / `price_rate_bps`，别的列
 * （名字、模态、确认时刻）一个不动。打开公开之前先查模型资料：没有**任何形态的官方
 * 指导价**（按 token、按秒、按字符都算）就拒绝——没有指导价就没有可核对的成交锚点，
 * 正式费用算不出来。倍率对三种单位是同一个公式：`倍率 × 官方价 / 10000`。
 *
 * 倍率上限是 `MAX_PRICE_RATE_BPS`（10000 = 官方价）。公开报价只允许不高于官方零售价：
 * 买家不必再维护一份价格上限，卖家也不可能在一条已有会话里把价格抬到官方价以上。
 */
providerRoutes.patch('/:id/models/:model{.+}', async (c) => {
  const address = c.get('principal').address;
  const provider = await findProvider(c.env, address, c.req.param('id'));
  if (!provider) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  const model = decodeURIComponent(c.req.param('model') ?? '').trim();
  if (model === '') fail(400, 'model_invalid', 'model 不能为空');

  const entry = await findProviderModel(c.env, provider.id, model);
  if (entry === null) fail(404, 'model_not_found', `这条上游没有 ${model}`);

  const body = await c.req.json<{ is_public?: unknown; price_rate_bps?: unknown }>();
  if (body.is_public !== undefined && typeof body.is_public !== 'boolean') {
    fail(400, 'is_public_invalid', 'is_public 必须是布尔值');
  }
  let priceRateBps = entry.price_rate_bps;
  if (body.price_rate_bps !== undefined) {
    const raw = body.price_rate_bps;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_PRICE_RATE_BPS) {
      fail(400, 'price_rate_bps_invalid', `price_rate_bps 必须是 1..${MAX_PRICE_RATE_BPS} 的整数（100 bps = 1%）`);
    }
    priceRateBps = raw;
  }
  const isPublic = body.is_public ?? entry.is_public === 1;

  if (isPublic) {
    const official = catalogFor(model);
    // 任何形态的官方指导价都能上架：按 token 的，或按秒 / 按字符的。没有价就没有可核对
    // 的成交锚点——正式费用算不出来，卖家用什么倍率报价都无从核对。
    //
    // 搜索型号是这条的唯一例外，而且只是「锚点在别处」：它的锚点就是方言自己的报价
    // （按成功调用一口价，或上游报的 token 与通用价目表），写在 `search.ts` 与
    // `GET /api/v1/pricing` 里，一样可核对。
    const search = isSearchModel(model) && searchModelFor(provider.protocol) === model;
    // 音频 / 图像 / 视频型号的锚点可能在 pricing.ts 价目表里（如免费 edge-tts 或分档价目表）。
    const audio = audioRateFor(model) !== null;
    const image = imageRateFor(model) !== null;
    const video = videoRateFor(model) !== null;
    if (!search && !audio && !image && !video && (official === null || official.price === undefined)) {
      fail(
        400,
        'model_not_listable',
        `模型资料里没有 ${model} 的官方指导价，不能上架：先在 catalog/models.json（或 pricing.ts 图像/视频价目表）收录它的价目`,
      );
    }
  }

  await setProviderModelListing(c.env, provider.id, model, { isPublic, priceRateBps });
  const fresh = await findProviderModel(c.env, provider.id, model);
  if (fresh === null) fail(404, 'model_not_found', `这条上游没有 ${model}`);
  return c.json({ id: provider.id, ...providerModelView(fresh, provider.protocol) });
});

/** 手动删一行。名字里可能带斜杠（`meta-llama/Llama-3`），所以这里不能用单段参数。 */
providerRoutes.delete('/:id/models/:model{.+}', async (c) => {
  const address = c.get('principal').address;
  const provider = await findProvider(c.env, address, c.req.param('id'));
  if (!provider) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  const model = decodeURIComponent(c.req.param('model') ?? '').trim();
  if (model === '') fail(400, 'model_invalid', 'model 不能为空');
  const removed = await dropProviderModel(c.env, provider.id, model);
  if (removed === 0) fail(404, 'model_not_found', `这条上游没有 ${model}`);
  return c.json({ id: provider.id, model, removed: true });
});

/**
 * 问一次上游「你现在有哪些模型」，只答不写（页面上的「拉取」第一步）。
 *
 * 这是 `provider_models` 之外唯一的「读上游清单」动作，而它写不进去任何东西：答案回到
 * 弹窗里由人勾选，勾中的那几个再走 `apply`。抓不到时原话照抄，表里的旧行一行不动——
 * 人不该为了知道「为什么不回」再去翻别处，也不该因为一次网络故障丢掉一份还能用的清单。
 */
providerRoutes.post('/:id/models/probe', async (c) => {
  const address = c.get('principal').address;
  const provider = await findProvider(c.env, address, c.req.param('id'));
  if (!provider) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  const probe = await probeProviderModels({ env: c.env, address, provider });
  if (provider.sealed_proxy !== '') {
    const checkedAt = nowSeconds();
    if (!probe.ok && probe.kind === 'proxy') {
      await recordProviderProxyStatus(
        c.env,
        provider.id,
        'error',
        summarizeProxyError(probe.message),
        checkedAt,
      );
    } else if (
      probe.ok ||
      probe.kind === 'upstream' ||
      (probe.kind === 'unreachable' && probe.proxy_ok === true)
    ) {
      await recordProviderProxyStatus(c.env, provider.id, 'ok', null, checkedAt, { clearProxyCooldown: true });
    }
  }
  return c.json({
    ok: probe.ok,
    // 失败时是空数组：这一次什么都没看到，不代表清单里没有东西。
    models: probe.ok ? probe.items.map((item) => ({ model: item.id, modalities: item.modalities ?? null })) : [],
    error: probeErrorText(probe),
    error_source: probe.ok ? null : probe.kind === 'proxy' ? 'proxy' : probe.kind === 'local' ? 'local' : 'upstream',
    ...(!probe.ok && probe.kind === 'proxy' ? { proxy_stage: probe.stage } : {}),
  });
});

/** 一次 apply 最多收几个名字。上游清单能列几百个，两千已经远超任何一条真实上游。 */
const MAX_APPLY_MODELS = 2000;

/**
 * 把勾选过的那几个型号补进清单（页面上的「拉取」第二步）。
 *
 * 只补缺失的行：已有的名字原样留着（模态与确认时刻都不动），新名字各插一行，然后把
 * `models_fetched_at` 记成这一次。什么都没勾就一行不写——清单保持「没建立过」，
 * 兜底照旧。名字与模态都在这里先校验一次，坏输入不该落到表里。
 */
providerRoutes.post('/:id/models/apply', async (c) => {
  const body = await c.req.json<{ models?: unknown }>();
  if (!Array.isArray(body.models)) fail(400, 'models_invalid', 'models 必须是数组');
  if (body.models.length > MAX_APPLY_MODELS) {
    fail(400, 'models_too_many', `一次最多应用 ${MAX_APPLY_MODELS} 个型号`);
  }
  const picked: ModelInfo[] = [];
  for (const item of body.models) {
    const row = (item ?? {}) as { model?: unknown; modalities?: unknown };
    const parsed = normalizeModelName(row.model);
    if (!parsed.ok) fail(400, 'model_invalid', parsed.message);
    const modalities = parseModalitiesInput(row.modalities);
    if (!modalities.ok) fail(400, 'modalities_invalid', modalities.message);
    picked.push({ id: parsed.name, ...(modalities.modalities === undefined ? {} : { modalities: modalities.modalities }) });
  }

  const address = c.get('principal').address;
  const provider = await findProvider(c.env, address, c.req.param('id'));
  if (!provider) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');

  const at = nowSeconds();
  const { added } = await applyProviderModels(c.env, provider.id, picked, at);
  // 搜索型号可能被手删过，这条上游也可能早于「搜索是一种型号」：拉一次清单就补回来，
  // 否则这条上游的搜索能力再也上不了架。
  await ensureProviderSearchModel(c.env, provider.id, provider.protocol, at);
  await ensureProviderVideoModels(c.env, provider.id, provider.protocol, at);
  await ensureProviderAudioModels(c.env, provider.id, provider.protocol, at);
  const rows = await listProviderModels(c.env, provider.id);
  const fresh = await findProvider(c.env, address, provider.id);
  return c.json({
    id: provider.id,
    added,
    models: rows.map((row) => providerModelView(row, provider.protocol)),
    models_fetched_at: fresh?.models_fetched_at ?? provider.models_fetched_at,
  });
});

/** 一次 remove 最多收几个名字：与 apply 同一个上限（两千已远超任何一条真实上游）。 */
const MAX_REMOVE_MODELS = MAX_APPLY_MODELS;

/**
 * 一次划掉勾中的那几个型号（模型页上的「删除选中」）。
 *
 * 只删点名的名字：清单里别的行一个不动，`models_fetched_at` 也不动。全都不在表里就
 * `404 model_not_found`——那是「你以为删掉了，其实早就没有」，得让人知道这一趟什么都没发生，
 * 而不是回一句「成功了」再让清单看起来没变化。
 *
 * 一次请求收一批，而不是让前端循环打单行删除：勾二十行就是二十次往返，中途断一次还会
 * 留下删了一半的清单。答案里带回**真的删掉了哪些名字**，页面上的提示才数得准。
 */
providerRoutes.post('/:id/models/remove', async (c) => {
  const body = await c.req.json<{ models?: unknown }>();
  if (!Array.isArray(body.models)) fail(400, 'models_invalid', 'models 必须是数组');
  if (body.models.length > MAX_REMOVE_MODELS) {
    fail(400, 'models_too_many', `一次最多删除 ${MAX_REMOVE_MODELS} 个型号`);
  }
  const wanted: string[] = [];
  for (const item of body.models) {
    const parsed = normalizeModelName(item);
    if (!parsed.ok) fail(400, 'model_invalid', parsed.message);
    wanted.push(parsed.name);
  }

  const address = c.get('principal').address;
  const provider = await findProvider(c.env, address, c.req.param('id'));
  if (!provider) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');

  const removed = await dropProviderModels(c.env, provider.id, wanted);
  if (removed.length === 0) fail(404, 'model_not_found', '这条上游没有勾中的这些型号');
  return c.json({ id: provider.id, models: removed, count: removed.length });
});

/**
 * 编辑一条上游：只有本人名下的那条能动。密钥是**可换不可看**的——请求里给新值就重新
 * 封装并更新提示，留空就保持原密文；明文既不进日志、也不进响应。
 *
 * 基址仍由协议决定：固定基址的协议不接受另一个地址；从固定基址的协议换到通用协议时
 * 必须给一个新地址，否则会把官方地址悄悄当成用户自己的上游。
 */
providerRoutes.patch('/:id', async (c) => {
  const address = c.get('principal').address;
  const existing = await findProvider(c.env, address, c.req.param('id'));
  if (!existing) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');

  const body = await c.req.json<Body>();
  // 标签三种写法，与 proxy_url 同一种三态：字段不出现 = 保持原值；null / 空串 = 清掉；
  // 有值 = 换一个。名字不是必填项，所以「清掉」也必须能表达。
  const label = body.label === undefined ? existing.label : labelOf(body.label);
  const protocol = body.protocol ?? existing.protocol;
  const enabled = body.enabled === undefined ? existing.enabled === 1 : body.enabled;

  if (!isProtocol(protocol)) fail(400, 'protocol_invalid', `protocol 只能是 ${PROTOCOLS.join(' / ')}`);
  if (typeof enabled !== 'boolean') fail(400, 'enabled_invalid', 'enabled 必须是布尔值');

  const fixedBaseUrl = protocolFor(protocol).base_url;
  const givenBaseUrl = (body.base_url ?? '').trim().replace(/\/+$/, '');
  let baseUrl: string;
  if (fixedBaseUrl !== undefined) {
    if (givenBaseUrl && givenBaseUrl !== fixedBaseUrl) {
      fail(400, 'base_url_fixed', `${protocol} 协议的基址固定为 ${fixedBaseUrl}，不要另填 base_url`);
    }
    baseUrl = fixedBaseUrl;
  } else if (givenBaseUrl) {
    baseUrl = givenBaseUrl;
  } else if (protocol === existing.protocol || protocolFor(existing.protocol).base_url === undefined) {
    // 通用方言之间换协议，地址还是用户自己那一个，沿用；只有从厂商给定的地址
    // 换回通用方言时，才必须重新填一次。
    baseUrl = existing.base_url;
  } else {
    fail(400, 'base_url_invalid', '切换到这个协议要填 base_url');
  }
  if (!hostOf(baseUrl)) fail(400, 'base_url_invalid', 'base_url 必须是绝对 URL');

  const nextKeyless = protocolFor(protocol).keyless === true;
  const nextKey = nextKeyless ? '' : (body.provider_key?.trim() ?? '');
  const oauth = nextKeyless ? null : credentialFor(nextKey === '' ? null : protocol, nextKey);
  const sealedKey = nextKeyless
    ? await sealProviderKey({ env: c.env, address, providerId: existing.id, providerKey: '' })
    : nextKey
      ? await sealProviderKey({ env: c.env, address, providerId: existing.id, providerKey: nextKey })
      : existing.sealed_key;
  const keyHint = nextKeyless ? '—' : nextKey ? hintOf(nextKey, oauth) : existing.key_hint;

  // 代理有三种意思：字段没提 = 不动；空串 = 拆掉；有值 = 换一条。
  const givenProxy = body.proxy_url === undefined ? undefined : (body.proxy_url ?? '').trim();
  if (givenProxy !== undefined && givenProxy !== '' && parseProxyUrl(givenProxy) === null) {
    fail(400, 'proxy_url_invalid', 'proxy_url 只能是 http:// 或 https:// 的 host:port，可带 user:pass');
  }
  const sealedProxy =
    givenProxy === undefined
      ? existing.sealed_proxy
      : givenProxy === ''
        ? ''
        : await sealProviderKey({ env: c.env, address, providerId: existing.id, providerKey: givenProxy });
  const proxyHint = givenProxy === undefined ? existing.proxy_hint : proxyHintOf(givenProxy);

  // 换了新密钥、改动或移除代理、或从禁用切回启用时，顺带解除旧的熔断冷却；
  // 改动或移除代理时同时清空旧的代理观测状态，避免沿用上一条代理的红标或绿标。
  const proxyChanged = givenProxy !== undefined;
  const resetCooldown = nextKey !== '' || proxyChanged || (existing.enabled === 0 && enabled);
  const setClauses = [
    'label = ?',
    'base_url = ?',
    'protocol = ?',
    'enabled = ?',
    'sealed_key = ?',
    'key_hint = ?',
    'kdf = ?',
    'sealed_proxy = ?',
    'proxy_hint = ?',
  ];
  if (proxyChanged) {
    setClauses.push('proxy_status = NULL', 'proxy_error = NULL', 'proxy_checked_at = NULL');
  }
  if (resetCooldown) {
    setClauses.push('cooldown_until = NULL', 'cooldown_reason = NULL');
  }
  const updated = await c.env.DB.prepare(
    `UPDATE providers
        SET ${setClauses.join(', ')}
      WHERE id = ? AND address = ? AND revoked_at IS NULL`,
  )
    .bind(label, baseUrl, protocol, enabled ? 1 : 0, sealedKey, keyHint, KDF, sealedProxy, proxyHint, existing.id, address)
    .run();
  if (updated.meta.changes === 0) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');

  // 换了协议、地址或密钥，旧清单可能已经不对了——但也不在这里悄悄重抓：问上游是「拉取」
  // 那个显式动作。页面会显示上次拉取的时刻，人能自己判断要不要重拉。

  return c.json({ id: existing.id });
});

providerRoutes.delete('/:id', async (c) => {
  const address = c.get('principal').address;
  const id = c.req.param('id');
  const updated = await c.env.DB.prepare(
    'UPDATE providers SET revoked_at = ? WHERE id = ? AND address = ? AND revoked_at IS NULL',
  )
    .bind(nowSeconds(), id, address)
    .run();
  if (updated.meta.changes === 0) fail(404, 'provider_not_found', '上游提供商不存在或已撤销');
  return c.json({ id, revoked: true });
});

/**
 * 标签归一：没填、空串、全空白 → `null`。库里只有一个「没有标签」的值，
 * 免得 `''` 与 `NULL` 两种空法各自被页面读成不同意思。
 */
function labelOf(input: string | null | undefined): string | null {
  const text = (input ?? '').trim();
  return text === '' ? null : text;
}

/**
 * 凭据在写入口解析一次：贴错的 JSON、缺 refresh_token、不是 OpenAI 的令牌、不是 GitHub
 * 令牌……都在这里变成一句 400，而不是等到第一次调用才以上游 401 出现。别的协议原样放行。
 *
 * 返回的是 OpenAI OAuth 那一份解析结果——只有它需要从令牌里读出工作区 id 做展示提示；
 * Copilot 的凭据是一枚 GitHub token（前后四位就够认），别的协议连解析都不必。
 */
function credentialFor(
  protocol: Protocol | null,
  providerKey: string,
): Extract<CredentialParse, { ok: true }> | null {
  if (protocol === null) return null;
  const profile = protocolFor(protocol);
  if (profile.copilot === true) {
    const parsed = copilotCredentialOf(providerKey);
    if (!parsed.ok) fail(400, 'provider_key_invalid', parsed.message);
    return null;
  }
  if (profile.oauth !== true) return null;
  const parsed = openaiCredentialOf(providerKey);
  if (!parsed.ok) fail(400, 'provider_key_invalid', parsed.message);
  return parsed;
}

/** 展示用提示：OAuth 凭据没有「前后四位」可言，能核对的是工作区 id。 */
function hintOf(providerKey: string, oauth: Extract<CredentialParse, { ok: true }> | null): string {
  return oauth === null ? keyHintOf(providerKey) : openaiAccountHint(oauth.credential.account_id);
}

/**
 * 挂在响应之后跑的一件事：`waitUntil` 让它在响应发出去之后继续，调用方不用等它。
 *
 * 拿不到 executionCtx 的环境（单测、`vite` 预览）就当没跑——这类同步是尽力而为，
 * 它失败不该改变请求的结果：没有清单的上游仍然参与选址，只是筛不了模型。
 */
function background(
  c: { readonly executionCtx: { waitUntil(promise: Promise<unknown>): void } },
  task: Promise<unknown>,
): void {
  try {
    c.executionCtx.waitUntil(
      task.catch((error) => {
        logError('background_task_error', error);
      }),
    );
  } catch {
    // 没有 executionCtx：这次不同步，等「模型」页读一次总表时再补。
  }
}
