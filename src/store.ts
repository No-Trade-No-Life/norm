import { writeRequestPoint, type RequestTelemetry } from './analytics';
import { parseExitIntelJson, type ProxyExitIntel } from './proxy-intel';
import type { Env } from './env';
import { audioCodecFor, type AudioAsk } from './audio';
import { imageCodecFor, type ImageAsk } from './images';
import { videoCodecFor, type VideoAsk, type VideoJobStatus, type VideoResolution } from './videos';
import { type Dialect, type Modalities, type ModelInfo, protocolFor, type Protocol } from './protocols';
import { searchModelFor, type SearchDialect } from './search';
import { hostOf } from './base-urls';
import { isOfficialHost, OFFICIAL_HOSTS } from './host-catalog';
import { isCoolingDown, isPermanentCooldown } from './circuit';
import { affinityTtlSeconds } from './env';
import { fail } from './http';
import { nowSeconds, randomToken } from './ids';
import {
  ALLOW_OVERDRAFT,
  D1_ROW_WRITES,
  D1_SETTLE_WRITES,
  GAS_AFFINITY_UPSERT_NANOS,
  type GasMeter,
} from './gas';
import { logError } from './log';
import {
  affinityFresh,
  affinityHash,
  narrowByDialectPreference,
  narrowToHighestPriority,
  narrowToLowestPrice,
  narrowToOwned,
  narrowToServingModel,
  narrowToTrusted,
  pickByRendezvous,
  type AffinityKey,
} from './routing';

/**
 * 账户的五块只增累计数，方向不同、归属不同：
 *
 *   充值       用户真的打进来的钱（可以提现）
 *   上游收入   他人调用自己上游时，转进来的 Token 价值（价值转移，非平台增发）
 *   Gas 支出   付给 Norm 的执行与落库费用（无论自有/公共池、成功/失败都收）
 *   Token 支出 调用上游产生的 Token 价值（调用自有上游时与上游收入同增，净额为 0）
 *   提现       已经拿走的
 *
 * 可用余额 = 充值 + 上游收入 − Gas 支出 − Token 支出 − 提现。
 * 总消费   = Gas 支出 + Token 支出。
 * 两者都不落库，就是为了让它们永远等于这两个算式。
 */
export type PrincipalCounters = {
  recharge_nanos: number;
  earn_nanos: number;
  gas_spend_nanos: number;
  token_spend_nanos: number;
  withdraw_nanos: number;
};

export type PrincipalRow = PrincipalCounters & {
  address: string;
  label: string;
  created_at: number;
  /** 累计落账推理次数（结算同条主键 UPDATE 维护，0 额外 D1 写行；供 /stats 零全表扫汇总）。 */
  request_count?: number;
  /** 累计跨用户供给成交次数（仅他人付费调用本账户上游时 +1；供 /me 跳过纯自用全表扫）。 */
  external_earn_count?: number;
};

/** 累计总消费 = Gas 支出（付给 Norm）+ Token 支出（转给上游用户）。 */
export function totalSpendNanos(counters: {
  gas_spend_nanos: number;
  token_spend_nanos: number;
}): number {
  return counters.gas_spend_nanos + counters.token_spend_nanos;
}

/** 可用余额：唯一的算法，出现在页面、接口与扣费判断里，都是同一句。 */
export function availableNanos(counters: PrincipalCounters): number {
  return (
    counters.recharge_nanos +
    counters.earn_nanos -
    counters.gas_spend_nanos -
    counters.token_spend_nanos -
    counters.withdraw_nanos
  );
}

export type ProviderView = ProviderRow & {
  /** 主机名是否在信任清单里。只回事实，怎么措辞由前端决定。 */
  trusted: boolean;
  /** 清单里记着几个型号。0 且 `models_fetched_at` 为 0 = 这条还没建立清单。 */
  models_count: number;
  /** 其中公开上架了几个（`provider_models.is_public = 1`）。0 = 没有可被别家调用的型号。 */
  public_models: number;
  /** true = 本账户名下的一条；false = 公共池里站点持有的那条，只能看不能改。 */
  mine: boolean;
};



/** 配置了代理的上游最近一次观测到的代理连通状态。 */
export type ProviderProxyStatus = 'ok' | 'error';

/** 独立上游代理节点行（`upstream_proxies` 表）：每条属于单个用户，可被多条上游提供商链接复用。 */
export type UpstreamProxyRow = {
  id: string;
  address: string;
  label: string | null;
  sealed_url: string;
  proxy_hint: string;
  status: ProviderProxyStatus | null;
  error: string | null;
  checked_at: number | null;
  exit_ip: string | null;
  exit_meta: string | null;
  created_at: number;
  updated_at: number;
};

/** 面向管理面的代理节点视图：隐去密文、归属地址与原始 JSON，返回解析后的出口画像与引用上游数。 */
export type UpstreamProxyView = Omit<UpstreamProxyRow, 'address' | 'sealed_url' | 'exit_meta'> & {
  exit_intel: ProxyExitIntel | null;
  providers_count: number;
};

/** 统一的上游代理投影列：所有读取 `ProviderRow` 的查询共用同一份 `LEFT JOIN upstream_proxies` 映射。 */
const PROVIDER_PROXY_SELECT = `COALESCE(up.sealed_url, '') AS sealed_proxy,
            COALESCE(up.proxy_hint, '') AS proxy_hint,
            up.label AS proxy_label,
            up.status AS proxy_status,
            up.error AS proxy_error,
            up.checked_at AS proxy_checked_at,
            up.exit_ip AS proxy_exit_ip,
            up.exit_meta AS proxy_exit_meta`;

export type ProviderRow = {
  id: string;
  address: string;
  /** 人看的名字。`null` = 没有标签：它从来不是必填项，显示什么由前端决定。 */
  label: string | null;
  base_url: string;
  key_hint: string;
  sealed_key: string;
  /** 链接到的上游代理节点 ID（`upstream_proxies.id`）；null = 直连。 */
  proxy_id: string | null;
  /** 链接到的代理节点标签（投影自 `upstream_proxies.label`）；直连或未命名时为 null。 */
  proxy_label: string | null;
  /** 代理地址的密文（投影自 `upstream_proxies.sealed_url`）。空串 = 直连，不走隧道。 */
  sealed_proxy: string;
  /** 展示用提示：密码位置是 ***。空串 = 没配代理。 */
  proxy_hint: string;
  /** 最近一次代理健康状态：'ok' / 'error'，null = 未配代理或尚未检查。 */
  proxy_status: ProviderProxyStatus | null;
  /** 最近一次代理不通的原因摘要（截断脱敏，严守 ZDR）；正常或未配代理为 null。 */
  proxy_error: string | null;
  /** 最近一次代理检查或观测的 unix 秒；null = 尚未观测。 */
  proxy_checked_at: number | null;
  /** 最近一次代理检测观测到的出口 IP；未检测或直连为 null。 */
  proxy_exit_ip: string | null;
  /** 内部持久化 JSON（listProviders/listOwnedProviders 会解析为 proxy_exit_intel）。 */
  proxy_exit_meta?: string | null;
  /** 最近一次代理检测观测到的出口多维度画像；非自有上游严格隐藏为 null。 */
  proxy_exit_intel?: ProxyExitIntel | null;
  /** 上一次抓到上游清单的时刻；0 = 从没抓到过（清单未知，不是「它什么都没有」）。 */
  models_fetched_at: number;
  kdf: string;
  // INVARIANT: 这两列只由 providers 路由写入，写入前已校验枚举；
  // 因此读出来一定是合法取值，不需要在每个调用点再判一次。
  protocol: Protocol;
  /** 1 = 参与选址；0 = 暂时不用。撤销（revoked_at）才是永久退场。 */
  enabled: number;
  /** 自有上游选址优先级：整数，数值越大越优先，默认 0，支持负数。 */
  priority: number;
  /** 熔断冷却截止时刻（unix 秒）；NULL 或 <= 当前时刻 = 健康可用。 */
  cooldown_until: number | null;
  /** 触发熔断的简短原因摘要（不含请求内容或密钥）；NULL = 未熔断。 */
  cooldown_reason: string | null;
  created_at: number;
  revoked_at: number | null;
};

/**
 * 地址第一次出现就开户。重复调用安全（主键是地址）。
 *
 * 新地址余额从 0 开始，没有管理员也没有抵扣券；欠费由部署常量 `ALLOW_OVERDRAFT` 统一控制，
 * 现为 false（正式计费）：余额不足的新账户会被入口闸门直接 402，先充值再调用。
 */
export async function ensurePrincipal(env: Env, address: string, at: number): Promise<boolean> {
  const opened = await env.DB.prepare('INSERT OR IGNORE INTO principals (address, created_at) VALUES (?, ?)')
    .bind(address, at)
    .run();
  return (opened.meta.changes ?? 0) > 0;
}

export async function principalExists(env: Env, address: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT 1 AS found FROM principals WHERE address = ?').bind(address).first<{ found: number }>();
  return row !== null;
}

export async function findPrincipal(env: Env, address: string): Promise<PrincipalRow> {
  const row = await env.DB.prepare('SELECT * FROM principals WHERE address = ?').bind(address).first<PrincipalRow>();
  if (!row) throw new Error(`账户不存在：${address}`);
  return row;
}

/**
 * 账户看得见的上游：自己名下的 + 公共池里的。
 *
 * 池子那条对调用方是只读的，而且只回「是什么」：host / protocol / 启用状态。
 * 「拿什么去打」与持有者私密备注不回——label、key_hint、proxy_hint 都是持有者隐私，
 * 摆到第三方前等于暴露上游备注与账户线索；sealed_key / sealed_proxy 更是密文，绝不离开持有者账户。
 */
export type TrustedHostRow = {
  host: string;
  created_at: number;
};

/** 读取账户的「默认信任所有官方直连主机」策略（尚未落库的新地址同默认值 true）。 */
export async function getTrustOfficialHosts(env: Env, address: string, gas?: GasMeter): Promise<boolean> {
  const { results, meta } = await env.DB.prepare(
    'SELECT trust_official_hosts FROM principals WHERE address = ?',
  )
    .bind(address)
    .all<{ trust_official_hosts: number }>();
  gas?.report(meta);
  if (results.length === 0) return true;
  return results[0].trust_official_hosts !== 0;
}

/** 更新账户的「默认信任所有官方直连主机」策略。 */
export async function setTrustOfficialHosts(
  env: Env,
  address: string,
  trustOfficialHosts: boolean,
  at: number,
): Promise<boolean> {
  await ensurePrincipal(env, address, at);
  await env.DB.prepare('UPDATE principals SET trust_official_hosts = ? WHERE address = ?')
    .bind(trustOfficialHosts ? 1 : 0, address)
    .run();
  return trustOfficialHosts;
}

/** 用户的显式信任主机白名单（仅作用于他人 / 公共池上游；自有上游默认信任）。 */
export async function listTrustedHosts(env: Env, address: string): Promise<TrustedHostRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT host, created_at FROM user_trusted_hosts WHERE address = ? ORDER BY created_at DESC, host ASC',
  )
    .bind(address)
    .all<TrustedHostRow>();
  return results;
}

/**
 * 账户实际生效的受信任主机集合 = 显式白名单 ∪（若开启 trust_official_hosts 则并入全部官方直连主机）。
 * 合并为单条 SQL 查询，避免额外 D1 往返；空串哨兵永不与合法主机名冲突。
 */
export async function trustedHostSet(env: Env, address: string, gas?: GasMeter): Promise<Set<string>> {
  const { results, meta } = await env.DB.prepare(
    `SELECT host FROM user_trusted_hosts WHERE address = ?
     UNION ALL
     SELECT '' AS host
      WHERE COALESCE((SELECT trust_official_hosts FROM principals WHERE address = ?), 1) = 1`,
  )
    .bind(address, address)
    .all<{ host: string }>();
  gas?.report(meta);
  const hosts = new Set<string>();
  let trustOfficial = false;
  for (const row of results) {
    if (row.host === '') {
      trustOfficial = true;
    } else {
      hosts.add(row.host);
    }
  }
  if (trustOfficial) {
    for (const host of OFFICIAL_HOSTS) hosts.add(host);
  }
  return hosts;
}

export async function isHostTrustedByUser(
  env: Env,
  address: string,
  host: string,
  gas?: GasMeter,
): Promise<boolean> {
  if (!host) return false;
  if (isOfficialHost(host)) {
    const { results, meta } = await env.DB.prepare(
      `SELECT 1 AS found
        WHERE COALESCE((SELECT trust_official_hosts FROM principals WHERE address = ?), 1) = 1
           OR EXISTS (SELECT 1 FROM user_trusted_hosts WHERE address = ? AND host = ?)`,
    )
      .bind(address, address, host)
      .all<{ found: number }>();
    gas?.report(meta);
    return results.length > 0;
  }
  const { results, meta } = await env.DB.prepare(
    'SELECT 1 AS found FROM user_trusted_hosts WHERE address = ? AND host = ? LIMIT 1',
  )
    .bind(address, host)
    .all<{ found: number }>();
  gas?.report(meta);
  return results.length > 0;
}

export async function addTrustedHost(
  env: Env,
  address: string,
  host: string,
  at: number,
): Promise<TrustedHostRow> {
  await env.DB.prepare(
    'INSERT OR IGNORE INTO user_trusted_hosts (address, host, created_at) VALUES (?, ?, ?)',
  )
    .bind(address, host, at)
    .run();
  const row = await env.DB.prepare(
    'SELECT host, created_at FROM user_trusted_hosts WHERE address = ? AND host = ?',
  )
    .bind(address, host)
    .first<TrustedHostRow>();
  return row ?? { host, created_at: at };
}

export async function removeTrustedHost(env: Env, address: string, host: string): Promise<boolean> {
  const result = await env.DB.prepare(
    'DELETE FROM user_trusted_hosts WHERE address = ? AND host = ?',
  )
    .bind(address, host)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export type BuyLimitRow = {
  model: string;
  max_rate_bps: number;
  updated_at: number;
};

/** 列出当前账户全部已设置的 BUY LIMIT（仅作用于他人/公共池上游）。 */
export async function listBuyLimits(env: Env, address: string): Promise<BuyLimitRow[]> {
  const { results } = await env.DB.prepare(
    'SELECT model, max_rate_bps, updated_at FROM user_buy_limits WHERE address = ? ORDER BY model ASC',
  )
    .bind(address)
    .all<BuyLimitRow>();
  return results;
}

/** 按 (address, model) 主键点查买方限价（1 次聚簇主键检索）；未设置返回 null。 */
export async function getBuyLimit(
  env: Env,
  address: string,
  model: string,
  gas?: GasMeter,
): Promise<number | null> {
  if (!model) return null;
  const { results, meta } = await env.DB.prepare(
    'SELECT max_rate_bps FROM user_buy_limits WHERE address = ? AND model = ? LIMIT 1',
  )
    .bind(address, model)
    .all<{ max_rate_bps: number }>();
  gas?.report(meta);
  return results[0]?.max_rate_bps ?? null;
}

/** 设定或更新某个型号的 BUY LIMIT（UPSERT WITHOUT ROWID 主键 1 行写）。 */
export async function setBuyLimit(
  env: Env,
  address: string,
  model: string,
  maxRateBps: number,
  at: number,
): Promise<BuyLimitRow> {
  await env.DB.prepare(
    `INSERT INTO user_buy_limits (address, model, max_rate_bps, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(address, model) DO UPDATE SET
       max_rate_bps = excluded.max_rate_bps,
       updated_at = excluded.updated_at`,
  )
    .bind(address, model, maxRateBps, at)
    .run();
  return { model, max_rate_bps: maxRateBps, updated_at: at };
}

/** 取消某个型号的 BUY LIMIT（恢复为接受任意 ≤100% 卖单）。 */
export async function deleteBuyLimit(env: Env, address: string, model: string): Promise<boolean> {
  const result = await env.DB.prepare(
    'DELETE FROM user_buy_limits WHERE address = ? AND model = ?',
  )
    .bind(address, model)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

export async function listProviders(
  env: Env,
  address: string,
  options: {
    /**
     * 是否把「别家公开上架了型号」的上游也读进来。管理页不传：别人的上游不该出现在自己的
     * 上游列表里；模型总表传 true：那是买家看货的地方，公开的型号必须能看见。
     */
    includePublic?: boolean;
  } = {},
): Promise<ProviderView[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.*,
            ${PROVIDER_PROXY_SELECT},
            (SELECT COUNT(*) FROM provider_models m WHERE m.provider_id = p.id) AS models_count,
            (SELECT COUNT(*) FROM provider_models m
              WHERE m.provider_id = p.id AND m.is_public = 1) AS public_models
       FROM providers p
       LEFT JOIN upstream_proxies up ON up.id = p.proxy_id
      WHERE p.revoked_at IS NULL
        AND (p.address = ?
             OR (? = 1 AND EXISTS (
                   SELECT 1 FROM provider_models m
                    WHERE m.provider_id = p.id AND m.is_public = 1)))
      ORDER BY p.priority DESC, p.created_at DESC, p.rowid DESC`,
  )
    .bind(address, options.includePublic === true ? 1 : 0)
    .all<ProviderRow & { models_count: number; public_models: number }>();
  const trustedHosts = results.some((row) => row.address !== address)
    ? await trustedHostSet(env, address)
    : null;
  // 自有上游默认受信任；公开市场上的他人上游仅在主机名命中当前用户白名单时才视为受信任。
  return results.map((row) => {
    const mine = row.address === address;
    const { proxy_exit_meta, ...rest } = row;
    return {
      ...rest,
      proxy_exit_ip: mine ? row.proxy_exit_ip : null,
      proxy_exit_intel: mine ? parseExitIntelJson(proxy_exit_meta) : null,
      trusted: mine || (trustedHosts?.has(hostOf(row.base_url)) ?? false),
      mine,
      ...(mine
        ? {}
        : {
            label: null,
            key_hint: '',
            sealed_key: '',
            proxy_id: null,
            proxy_label: null,
            sealed_proxy: '',
            proxy_hint: '',
            proxy_status: null,
            proxy_error: null,
            proxy_checked_at: null,
            priority: 0,
          }),
    };
  });
}

/**
 * 本账户名下的上游（含已禁用的那些）。
 *
 * 模型目录「我的」那片切片只回答一个问题：我自己有什么。池子里那条属于站点，别家
 * 公开上架的那条属于别人，两条都落在「全站」那片切片里，不在这里重复一遍。
 */
export async function listOwnedProviders(env: Env, address: string): Promise<ProviderView[]> {
  const { results } = await env.DB.prepare(
    `SELECT p.*,
            ${PROVIDER_PROXY_SELECT},
            (SELECT COUNT(*) FROM provider_models m WHERE m.provider_id = p.id) AS models_count,
            (SELECT COUNT(*) FROM provider_models m
              WHERE m.provider_id = p.id AND m.is_public = 1) AS public_models
       FROM providers p
       LEFT JOIN upstream_proxies up ON up.id = p.proxy_id
      WHERE p.address = ? AND p.revoked_at IS NULL
      ORDER BY p.priority DESC, p.created_at DESC, p.rowid DESC`,
  )
    .bind(address)
    .all<ProviderRow & { models_count: number; public_models: number }>();
  // 自有上游默认受信任：白名单管的是别人的主机，管不到自己名下。
  return results.map((row) => {
    const { proxy_exit_meta, ...rest } = row;
    return {
      ...rest,
      proxy_exit_intel: parseExitIntelJson(proxy_exit_meta),
      trusted: true,
      mine: true,
    };
  });
}

/**
 * 全站可服务的上游：在公开市场上架了至少一个型号的上游。
 *
 * 查询里没有调用者地址——这正是模型目录「全站一致」那片切片的来源：谁读都是同一批行。
 * 别家的私有型号不在里面：它们只属于主人，落在主人自己那片切片里。
 */
export async function siteProviders(
  env: Env,
): Promise<Array<ProviderRow & { public_models: number }>> {
  const { results } = await env.DB.prepare(
    `SELECT p.*,
            ${PROVIDER_PROXY_SELECT},
            (SELECT COUNT(*) FROM provider_models m
              WHERE m.provider_id = p.id AND m.is_public = 1) AS public_models
       FROM providers p
       LEFT JOIN upstream_proxies up ON up.id = p.proxy_id
      WHERE p.revoked_at IS NULL AND p.enabled = 1
        AND EXISTS (SELECT 1 FROM provider_models m
                     WHERE m.provider_id = p.id AND m.is_public = 1)
      ORDER BY p.created_at, p.id`,
  ).all<ProviderRow & { public_models: number }>();
  return results;
}

export async function findProvider(env: Env, address: string, id: string): Promise<ProviderRow | null> {
  return env.DB.prepare(
    `SELECT p.*, ${PROVIDER_PROXY_SELECT}
       FROM providers p
       LEFT JOIN upstream_proxies up ON up.id = p.proxy_id
      WHERE p.id = ? AND p.address = ? AND p.revoked_at IS NULL`,
  )
    .bind(id, address)
    .first<ProviderRow>();
}

/** 列出当前用户的全部上游代理节点，并附带当前未撤销的引用上游数。 */
export async function listUpstreamProxies(env: Env, address: string): Promise<UpstreamProxyView[]> {
  const { results } = await env.DB.prepare(
    `SELECT up.id,
            up.label,
            up.proxy_hint,
            up.status,
            up.error,
            up.checked_at,
            up.exit_ip,
            up.exit_meta,
            up.created_at,
            up.updated_at,
            (SELECT COUNT(*) FROM providers p
              WHERE p.proxy_id = up.id AND p.revoked_at IS NULL) AS providers_count
       FROM upstream_proxies up
      WHERE up.address = ?
      ORDER BY up.created_at DESC, up.rowid DESC`,
  )
    .bind(address)
    .all<Omit<UpstreamProxyRow, 'address' | 'sealed_url'> & { providers_count: number }>();
  return results.map(({ exit_meta, ...row }) => ({
    ...row,
    exit_intel: parseExitIntelJson(exit_meta),
  }));
}

/** 按归属地址和主键读取单条上游代理节点（含密文，供探测或编辑使用）。 */
export async function findUpstreamProxy(
  env: Env,
  address: string,
  id: string,
): Promise<UpstreamProxyRow | null> {
  return env.DB.prepare('SELECT * FROM upstream_proxies WHERE id = ? AND address = ?')
    .bind(id, address)
    .first<UpstreamProxyRow>();
}

/** 写入一条新的上游代理节点。 */
export async function insertUpstreamProxy(
  env: Env,
  row: {
    id: string;
    address: string;
    label: string | null;
    sealedUrl: string;
    proxyHint: string;
    createdAt: number;
  },
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO upstream_proxies
       (id, address, label, sealed_url, proxy_hint, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(row.id, row.address, row.label, row.sealedUrl, row.proxyHint, row.createdAt, row.createdAt)
    .run();
}

/**
 * 更新一条上游代理节点。
 * 若更换了代理连接地址（`urlChanged === true`），自动清空该节点旧的健康观测状态，
 * 并同步解除所有链接到该节点的上游熔断冷却，让新连接方式立即恢复参与路由。
 */
export async function updateUpstreamProxy(
  env: Env,
  input: {
    id: string;
    address: string;
    label: string | null;
    sealedUrl: string;
    proxyHint: string;
    urlChanged: boolean;
    updatedAt: number;
  },
): Promise<boolean> {
  if (input.urlChanged) {
    const [updated] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE upstream_proxies
            SET label = ?,
                sealed_url = ?,
                proxy_hint = ?,
                status = NULL,
                error = NULL,
                checked_at = NULL,
                exit_ip = NULL,
                exit_meta = NULL,
                updated_at = ?
          WHERE id = ? AND address = ?`,
      ).bind(input.label, input.sealedUrl, input.proxyHint, input.updatedAt, input.id, input.address),
      env.DB.prepare(
        `UPDATE providers
            SET cooldown_until = NULL,
                cooldown_reason = NULL
          WHERE proxy_id = ? AND address = ? AND revoked_at IS NULL`,
      ).bind(input.id, input.address),
    ]);
    return (updated.meta.changes ?? 0) > 0;
  }
  const updated = await env.DB.prepare(
    `UPDATE upstream_proxies
        SET label = ?,
            updated_at = ?
      WHERE id = ? AND address = ?`,
  )
    .bind(input.label, input.updatedAt, input.id, input.address)
    .run();
  return (updated.meta.changes ?? 0) > 0;
}

/**
 * 删除一条上游代理节点：先原子解绑引用它的未撤销上游（恢复直连并解除代理故障熔断），再删节点。
 */
export async function deleteUpstreamProxy(
  env: Env,
  address: string,
  id: string,
): Promise<{ deleted: boolean; unboundProviders: number }> {
  const [unbound, removed] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE providers
          SET proxy_id = NULL,
              cooldown_until = CASE WHEN cooldown_reason LIKE '502 proxy_error:%' THEN NULL ELSE cooldown_until END,
              cooldown_reason = CASE WHEN cooldown_reason LIKE '502 proxy_error:%' THEN NULL ELSE cooldown_reason END
        WHERE proxy_id = ? AND address = ? AND revoked_at IS NULL`,
    ).bind(id, address),
    env.DB.prepare('DELETE FROM upstream_proxies WHERE id = ? AND address = ?').bind(id, address),
  ]);
  return {
    deleted: (removed.meta.changes ?? 0) > 0,
    unboundProviders: unbound.meta.changes ?? 0,
  };
}

/**
 * 换过新的 OAuth 凭据写回库。
 *
 * 只动密文，不动提示：轮换换的是令牌，工作区 id 与 key_hint 一个字都不变。按 id 写而不是
 * 按 address 写，是因为调用发生的那一刻就要生效——公共池里那条属于站点，但那条行是谁的
 * 不会因为谁在借用而改变。
 */
/** 按主键读取上游当前落库的凭据密文（用于并发刷新去重与 CAS 冲突回读，严格 1 行读）。 */
export async function getProviderSealedKey(env: Env, providerId: string): Promise<string | null> {
  const row = await env.DB.prepare('SELECT sealed_key FROM providers WHERE id = ? AND revoked_at IS NULL')
    .bind(providerId)
    .first<{ sealed_key: string }>();
  return row?.sealed_key ?? null;
}

export async function updateProviderSealedKey(
  env: Env,
  { providerId, sealed, expectedSealed }: { providerId: string; sealed: string; expectedSealed?: string },
): Promise<boolean> {
  if (expectedSealed !== undefined) {
    const result = await env.DB.prepare('UPDATE providers SET sealed_key = ? WHERE id = ? AND sealed_key = ?')
      .bind(sealed, providerId, expectedSealed)
      .run();
    return (result.meta?.changes ?? 0) > 0;
  }
  const result = await env.DB.prepare('UPDATE providers SET sealed_key = ? WHERE id = ?')
    .bind(sealed, providerId)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/**
 * 一次调用的全部记账：Gas 与 Token 分开结算，同时写入请求记录。
 *
 *   1. Gas 费（gas_fee_nanos → gas_billed_nanos）：付给 Norm，覆盖执行与落库成本；
 *      成功/失败、自有/他人上游都照收，优先从余额里扣。
 *   2. Token 费（token_nanos → token_billed_nanos）：一律按**实际价值**记账，不为 0。
 *      - 调用自己的上游（providerUser === address）：同账户「自转自」——扣 tokenBilled 的同时
 *        等额加回自己的 earn_nanos，余额净额不变，但账本上留下了这次调用真实的 Token 价值；
 *      - 调用他人/公共池上游（providerUser !== address）：余下余额扣 tokenBilled，
 *        等额计入上游提供方的 earn_nanos（绝不凭空增发未扣到的钱）。
 *
 * 余额充足时 `unbilled_nanos` 恒为 0，`fee_nanos = gas_billed_nanos + token_billed_nanos`。
 * 自转自不消耗余额，所以它的 Token 部分永远不会被记成 unbilled：`fee_nanos` 是这次调用的
 * 真实价值，而**余额的变化**只等于其中的 Gas 部分。
 * 失败（上游提供商报错、网络不可达）也走这里：Gas 照收，token 那部分是 0。
 */

export type Settled = {
  /**
   * 记进账本的总额（= gasBilledNanos + tokenBilledNanos），也是这次调用的真实价值。
   * 注意它不等于余额变化：自有上游的 Token 部分是自转自，余额只减 Gas。
   */
  billedNanos: number;
  /** 实际扣到的 Gas 费（付给 Norm）。 */
  gasBilledNanos: number;
  /** 实际记进账本的 Token 费（含自有上游的自转自；失败时恒为 0）。 */
  tokenBilledNanos: number;
  /** 扣不满、未能收上来的部分。 */
  unbilledNanos: number;
  /** 扣费后消费方的可用余额。 */
  balanceNanos: number;
};

export type RequestRecord = {
  requestId: string;
  address: string;
  providerId: string | null;
  /** 上游提供商持有者的地址：自有上游时与 address 相同，公共池时不同（收 Token 费的一方）。 */
  providerUser: string | null;
  /** 花钱的那一方的地址（consumer 密钥属于谁）：签名直连时为空。 */
  consumerUser: string | null;
  /** 这次调用由哪把下游消费者密钥发起；签名直连时为空。 */
  consumerId: string | null;
  baseUrl: string;
  model: string;
  status: string;
  statusCode: number | null;
  latencyMs: number;
  /** 首字延迟：第一个文本增量到达的时刻；非流式没有这个事件，记 null。 */
  firstTokenMs: number | null;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** 音频用量：转写覆盖的时长（毫秒）与合成的字符数；文本调用恒为 0。 */
  audioMs: number;
  audioCharacters: number;
  /** 图像用量：这次画了几张、一张多少像素；非图像调用恒为 0。 */
  imageCount: number;
  imagePixels: number;
  gasFeeNanos: number;
  tokenNanos: number;
  /**
   * 这一次成交的公开倍率（基点，10000 = 官方价）。自有上游恒为 10000；公开上架的型号记
   * 实际成交的那一档——卖家随时能改倍率，不记下来就没人能复核这笔钱是按哪一档算的。
   */
  priceRateBps: number;
  feeNanos: number;
  unbilledNanos: number;
  at: number;
  /** 仅用于 AE 分析抄送的路由与执行维度（不落 D1 `requests` 表）。 */
  telemetry?: RequestTelemetry;
};

/**
 * 这次转发用哪条上游：模型跑得了是前提，自己名下的优先，公共池兜底，会话按 thread-id / session-id 粘住。
 *
 * 旧版本在多条上游时拒绝服务（409 provider_ambiguous），理由是「钱付给谁」不该由默认值
 * 替用户决定。那条理由现在不成立了：上游只有两种来源——你自己的，或站点的池子——
 * 两种都是配置好、声明过的，自动选址不再是把钱打给一个陌生账户。剩下的问题只是
 * 「这一次打到哪台主机上」，而那个问题可以随手给，也可以给得很稳定。
 *
 * 判定顺序（每一步都能单独解释）：
 *   0. 候选里跑不了这个型号的先去掉了（见 narrowToServingModel）：清单抓过而不含它，
 *      就不是「优先级低」，是跑不了；清单从没抓过的那条留着，没有证据不等于说它没有
 *   1. 候选 = 启用中、未撤销、(自己名下 或 池子里)
 *   2. 有自有候选 → 只留自有的；一条都没有 → 这一单落到池子上
 *   3. 亲和键命中且那条仍在候选里 → 就是它
 *   4. 否则 rendezvous 重挑（同一会话在候选不变时稳定落在同一条），并写回亲和表
 */
export type ProviderChoice = {
  provider: ProviderRow;
  /** owned = 自己名下的一条；public = 别家公开上架的型号。 */
  via: 'owned' | 'public';
  /**
   * 这一单的公开成交倍率（基点，10000 = 官方价）；null = 自有上游（按真实价值记账，不按挂牌价）。
   * 计费在非 null 时走官方价 × 倍率。
   */
  listingRateBps: number | null;
  /** 这次是按亲和表钉住的，还是重新挑的。 */
  sticky: boolean;
};

/** 这一次要问的三件事：谁的清单抓过、谁有这个名字、哪几行公开上架了。 */
export type ModelCoverage = {
  known: Set<string>;
  serving: Set<string>;
  /**
   * 公开上架的行：provider_id → 成交倍率（基点）。只收 `is_public = 1` 的那几行。
   * 别家私有的上游只有出现在这张表里才有资格接这一单；倍率同时是计费的依据。
   */
  publicRateBps: Map<string, number>;
  /** 这条查询实际读了多少行（D1 `meta.rows_read` 之和），供 Gas 按行计价。 */
  rowsRead: number;
};

/**
 * D1 每次查询最多 100 个绑定变量（`too many SQL variables`）。
 *
 * 写清单的 INSERT 每行 4 个变量（provider_id / model / fetched_at / modalities），
 * 所以一条语句最多 25 行——取 24 留余量。这个数不是性能参数，是**正确性**参数：
 * 越过去就是整条写入失败，而它在「清单有多少条」这个维度上才暴露，夹具只有三五个
 * 模型时永远看不见。
 */
export const MODEL_ROWS_PER_STATEMENT = 24;

/** 问清单时的 IN (...) 宽度：一个模型名 + N 个上游 id，同样要留在 100 以内。 */
const MODEL_QUERY_CHUNK = 40;

/** 把一串待写入的行切成每次 INSERT 能装下的若干批。纯函数，方便钉住上面那条上限。 */
export function modelInsertChunks<T>(rows: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < rows.length; start += MODEL_ROWS_PER_STATEMENT) {
    chunks.push(rows.slice(start, start + MODEL_ROWS_PER_STATEMENT));
  }
  return chunks;
}

/**
 * 模态的落库形状：JSON 文本，没声明就是 NULL。
 *
 * 不用 `'[]'` 表示「没说」：那是「说了，但没有」——两句话在总表上显示成两种东西
 * （`null` = 未声明，空数组 = 上游明确说自己哪样都不吃），不能压成一种。
 */
function modalitiesText(modalities: Modalities | undefined): string | null {
  if (modalities === undefined) return null;
  const input = [...new Set(modalities.input)];
  const output = [...new Set(modalities.output)];
  return input.length === 0 && output.length === 0 ? null : JSON.stringify({ input, output });
}

/**
 * 「这个型号谁能跑」：一次左连接同时回答两件事。
 *
 * `models_fetched_at > 0` 或表里有任何一行 = 这条上游的清单**建立过**（拉过一次，或者人
 * 手动加过一行）；`provider_models` 里有这一行 = 它有它。
 *
 * 两个集合都要，因为「清单建立过但没有它」与「清单从没建立过」是两种处境，不该压成一句：
 * 前者是跑不了，后者是还说不准（新加的上游不该因为一张空表被判死刑）。清单只有这一份，
 * 没有第二份名单要并进来。
 */
export async function modelCoverage(
  env: Env,
  providerIds: readonly string[],
  model: string,
): Promise<ModelCoverage> {
  const known = new Set<string>();
  const serving = new Set<string>();
  const publicRateBps = new Map<string, number>();
  let rowsRead = 0;
  if (providerIds.length === 0 || model.length === 0) return { known, serving, publicRateBps, rowsRead };

  for (let start = 0; start < providerIds.length; start += MODEL_QUERY_CHUNK) {
    const chunk = providerIds.slice(start, start + MODEL_QUERY_CHUNK);
    const { results, meta } = await env.DB.prepare(
      `SELECT p.id AS id, p.models_fetched_at AS fetched_at,
              EXISTS(SELECT 1 FROM provider_models x WHERE x.provider_id = p.id) AS has_models,
              m.model AS model, m.is_public AS is_public, m.price_rate_bps AS price_rate_bps
         FROM providers p
         LEFT JOIN provider_models m ON m.provider_id = p.id AND m.model = ?
        WHERE p.id IN (${chunk.map(() => '?').join(', ')})`,
    )
      .bind(model, ...chunk)
      .all<{
        id: string;
        fetched_at: number;
        has_models: number;
        model: string | null;
        is_public: number | null;
        price_rate_bps: number | null;
      }>();
    for (const row of results) {
      if (row.fetched_at > 0 || row.has_models === 1) known.add(row.id);
      if (row.model !== null) serving.add(row.id);
      if (row.model !== null && row.is_public === 1) publicRateBps.set(row.id, row.price_rate_bps ?? 10_000);
    }
    rowsRead += meta.rows_read ?? 0;
  }
  return { known, serving, publicRateBps, rowsRead };
}

/**
 * 把「人勾选过的那几个型号」补进清单：只插缺失的行，已有的一行不动。
 *
 * 与早先的「整份替换」相反：拉取只是**问**，写哪几行由人在弹窗里勾。勾到的名字表里
 * 已经有了就跳过——那一行可能带着上一次确认的模态与时刻，不该被一次新的拉取悄悄改写；
 * 想改就先删掉它、再勾一次。
 *
 * 一块 apply 只写两种行：新名字各一行、`models_fetched_at` 一行。什么都没勾（或者勾的
 * 全是已有的）就一行不写：清单保持「没建立过」的那份语义，兜底照旧。
 */
export async function applyProviderModels(
  env: Env,
  providerId: string,
  models: readonly ModelInfo[],
  at: number,
): Promise<{ added: number }> {
  // 同名只留第一条：上游偶尔把同一个名字列两遍，后一条不该覆盖前一条的模态。
  const wanted = new Map<string, string | null>();
  for (const item of models) {
    if (item.id.length === 0 || wanted.has(item.id)) continue;
    wanted.set(item.id, modalitiesText(item.modalities));
  }
  if (wanted.size === 0) return { added: 0 };

  // 先读一遍已有的名字：`ON CONFLICT DO NOTHING` 虽然不会改行，但仍然是一条写语句
  // （主键与二级索引都得先探一次）。勾的全是已有的（重复点一次「应用」就是这种）时，
  // 这一读换来的是 0 次写——一次人为动作不该悄悄花掉一百行写。
  const existing = await env.DB.prepare('SELECT model FROM provider_models WHERE provider_id = ?')
    .bind(providerId)
    .all<{ model: string }>();
  const current = new Set(existing.results.map((row) => row.model));
  const missing = [...wanted.entries()].filter(([name]) => !current.has(name));
  if (missing.length === 0) return { added: 0 };

  const statements = modelInsertChunks(missing).map((chunk) =>
    env.DB.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, modalities)
       VALUES ${chunk.map(() => '(?, ?, ?, ?)').join(', ')}
       ON CONFLICT(provider_id, model) DO NOTHING`,
    ).bind(...chunk.flatMap(([name, modalities]) => [providerId, name, at, modalities])),
  );
  const results = await env.DB.batch(statements);
  const added = results.reduce((sum, result) => sum + (result.meta?.changes ?? 0), 0);
  if (added === 0) return { added: 0 };

  await env.DB.prepare('UPDATE providers SET models_fetched_at = ? WHERE id = ?').bind(at, providerId).run();
  return { added };
}

/**
 * 搜索型号那一行的模态：一次查询进去，一页带 `url` 的来源出来。
 *
 * 搜索没有「上游报的模态」可抄——它不在任何一家的 `/models` 清单里，属于协议自带的能力
 * （`PROTOCOLS` 的 `search`）。这一行必须存在，它才能被单独上架、单独计价、被选址看见。
 */
const SEARCH_MODALITIES = JSON.stringify({ input: ['text'], output: ['text'] });

/**
 * 把一条上游自带的搜索型号落成 `provider_models` 的一行：`deepseek` → `deepseek-search`，
 * `openai-search` / `openai-oauth` → `openai-search`。不会搜索的协议什么都不做。
 *
 * 为什么必须是一行：搜索在 Norm 里是一种型号，而「这条上游承认哪些型号」只有一个来源——
 * 这张表。不上这张表，它就只能靠「整条上游进公共池」被调用，那是正在退场的旧机制。
 *
 * 幂等：`ON CONFLICT DO NOTHING`。建上游、拉清单、迁移都叫它，重复调用不多写一行。
 */
export async function ensureProviderSearchModel(
  env: Env,
  providerId: string,
  protocol: Protocol,
  at: number,
): Promise<boolean> {
  const model = searchModelFor(protocol);
  if (model === null) return false;
  const inserted = await env.DB.prepare(
    `INSERT INTO provider_models (provider_id, model, fetched_at, modalities)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(provider_id, model) DO NOTHING`,
  )
    .bind(providerId, model, at, SEARCH_MODALITIES)
    .run();
  return (inserted.meta.changes ?? 0) > 0;
}

/**
 * 把一条视频专属协议（如 `pixverse`）声明的视频型号写入 `provider_models`。
 *
 * 与 `ensureProviderSearchModel` 同理：PixVerse 没有 `/models` 清单端点，新建上游或拉取清单时
 * 主动补齐声明型号（`pixverse-v7` / `pixverse-v6`），否则上游新建后无法立刻在公开市场上架。
 * 幂等：`ON CONFLICT DO NOTHING`。
 */
export async function ensureProviderVideoModels(
  env: Env,
  providerId: string,
  protocol: Protocol,
  at: number,
): Promise<number> {
  const dialect = protocolFor(protocol).video;
  if (dialect === undefined) return 0;
  const models = videoCodecFor(dialect).catalog();
  if (models.length === 0) return 0;
  const stmt = env.DB.prepare(
    `INSERT INTO provider_models (provider_id, model, fetched_at, modalities)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(provider_id, model) DO NOTHING`,
  );
  let added = 0;
  for (const item of models) {
    const modalities = item.modalities ? JSON.stringify(item.modalities) : null;
    const res = await stmt.bind(providerId, item.id, at, modalities).run();
    added += res.meta.changes ?? 0;
  }
  return added;
}

/**
 * 把免密钥单模型音频协议（`edge-tts`）声明的模型主动写入 `provider_models`。
 *
 * 与 `ensureProviderVideoModels` 同理：Edge TTS 没有 `/models` 清单端点，新建上游或拉取清单时
 * 主动补齐 `edge-tts`，以便立即可用于 `/v1/models?kind=tts`、`/v1/audio/voices` 与公开市场上架。
 */
export async function ensureProviderAudioModels(
  env: Env,
  providerId: string,
  protocol: Protocol,
  at: number,
): Promise<number> {
  if (protocol !== 'edge-tts') return 0;
  const dialect = protocolFor(protocol).audio;
  if (dialect === undefined) return 0;
  const models = audioCodecFor(dialect).catalog();
  if (models.length === 0) return 0;
  const stmt = env.DB.prepare(
    `INSERT INTO provider_models (provider_id, model, fetched_at, modalities)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(provider_id, model) DO NOTHING`,
  );
  let added = 0;
  for (const item of models) {
    const modalities = item.modalities ? JSON.stringify(item.modalities) : null;
    const res = await stmt.bind(providerId, item.id, at, modalities).run();
    added += res.meta.changes ?? 0;
  }
  return added;
}

/** 一条上游的清单行：名字、模态（JSON 文本，NULL = 上游没说）、这一行最后确认的时刻。 */
export type ProviderModelRow = {
  model: string;
  modalities: string | null;
  fetched_at: number;
  /** 1 = 这个型号公开上架，别的账户可以直接调用它。 */
  is_public: number;
  /** 公开成交倍率（基点，10000 = 官方零售价）。只有 `is_public = 1` 时参与计费。 */
  price_rate_bps: number;
};

const PROVIDER_MODEL_COLUMNS = 'model, modalities, fetched_at, is_public, price_rate_bps';

/** 读一条上游的清单，按名字排序。模型弹窗与「拉取」后的回读都走这里。 */
export async function listProviderModels(env: Env, providerId: string): Promise<ProviderModelRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${PROVIDER_MODEL_COLUMNS} FROM provider_models WHERE provider_id = ? ORDER BY model`,
  )
    .bind(providerId)
    .all<ProviderModelRow>();
  return results;
}

/** 单读一行：上架开关要先确认这一行真的在这条上游名下，再谈改不改得。 */
export async function findProviderModel(
  env: Env,
  providerId: string,
  model: string,
): Promise<ProviderModelRow | null> {
  return env.DB.prepare(
    `SELECT ${PROVIDER_MODEL_COLUMNS} FROM provider_models WHERE provider_id = ? AND model = ?`,
  )
    .bind(providerId, model)
    .first<ProviderModelRow>();
}

/**
 * 改一行的公开状态与倍率。返回真的写了几行（0 = 不在表里）。
 *
 * 只动这两列：名字、模态、确认时刻都不动——上架是**报价**，不是重新确认这条上游有它。
 * 校验（官方价与模态是否齐全、倍率范围）在路由里做完再进来，存储层只负责把两个值写下去。
 */
export async function setProviderModelListing(
  env: Env,
  providerId: string,
  model: string,
  listing: { isPublic: boolean; priceRateBps: number },
): Promise<number> {
  const result = await env.DB.prepare(
    `UPDATE provider_models
        SET is_public = ?, price_rate_bps = ?
      WHERE provider_id = ? AND model = ?`,
  )
    .bind(listing.isPublic ? 1 : 0, listing.priceRateBps, providerId, model)
    .run();
  return result.meta?.changes ?? 0;
}

/** 一次读多条上游的清单：数据面与总表都要按账户拼表，逐条查会多出 N 次 D1 往返。 */
export async function listModelsOfProviders(
  env: Env,
  providerIds: readonly string[],
): Promise<Map<string, ProviderModelRow[]>> {
  const grouped = new Map<string, ProviderModelRow[]>();
  for (let start = 0; start < providerIds.length; start += MODEL_QUERY_CHUNK) {
    const chunk = providerIds.slice(start, start + MODEL_QUERY_CHUNK);
    const { results } = await env.DB.prepare(
      `SELECT provider_id, ${PROVIDER_MODEL_COLUMNS}
         FROM provider_models
        WHERE provider_id IN (${chunk.map(() => '?').join(', ')})
        ORDER BY provider_id, model`,
    )
      .bind(...chunk)
      .all<ProviderModelRow & { provider_id: string }>();
    for (const { provider_id, ...row } of results) {
      const list = grouped.get(provider_id);
      if (list) list.push(row);
      else grouped.set(provider_id, [row]);
    }
  }
  return grouped;
}

/**
 * 手动加一行：`provider_models` 就是清单本身，加一行等于说「这条上游承认它」。
 *
 * 已经有的名字不改写（不覆盖它已有的模态与确认时刻），也不重复插，返回 false。
 */
export async function insertProviderModel(
  env: Env,
  providerId: string,
  model: string,
  at: number,
): Promise<boolean> {
  const result = await env.DB.prepare(
    `INSERT INTO provider_models (provider_id, model, fetched_at, modalities)
     VALUES (?, ?, ?, NULL)
     ON CONFLICT(provider_id, model) DO NOTHING`,
  )
    .bind(providerId, model, at)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

/** 划掉一行：人在模型弹窗里删掉它。返回实际删掉的行数（0 或 1）。 */
export async function dropProviderModel(env: Env, providerId: string, model: string): Promise<number> {
  if (model.length === 0) return 0;
  const result = await env.DB.prepare('DELETE FROM provider_models WHERE provider_id = ? AND model = ?')
    .bind(providerId, model)
    .run();
  // 返回**写了几行**（表行 + 每条受影响的二级索引），不是改了几行：D1 就是这么计费的。
  return result.meta?.rows_written ?? 0;
}

/**
 * 批量划掉若干行：模型页上勾一批名字一次删掉。
 *
 * 先读一遍这条上游的清单，把「真的在表里」的那些挑出来，再把它们按 `MODEL_QUERY_CHUNK`
 * 切块删——一个名字一个变量，SQLite 的变量上限是 100，几百个名字不该撞死在这条线上。
 *
 * 先读的意义与 `applyProviderModels` 相同：勾的全是不在表里的名字（比如另一处刚删过／
 * 清单已经换了一份）时，这一读换来的是 **0 次写**。它同时让「删掉了几个」这个数字是真的，
 * 而不是写行数——调用方要拿它告诉人这次到底动了什么。
 *
 * 只删点名的那几个：清单里别的行一个不动，`models_fetched_at` 也不动（它记的是「上一次
 * 拉取」，不是「上一次改动」）。
 */
export async function dropProviderModels(
  env: Env,
  providerId: string,
  models: readonly string[],
): Promise<string[]> {
  const wanted = new Set(models.filter((name) => name.length > 0));
  if (wanted.size === 0) return [];

  const existing = await env.DB.prepare('SELECT model FROM provider_models WHERE provider_id = ?')
    .bind(providerId)
    .all<{ model: string }>();
  const removed = existing.results.map((row) => row.model).filter((name) => wanted.has(name));
  if (removed.length === 0) return [];

  const statements = [];
  for (let start = 0; start < removed.length; start += MODEL_QUERY_CHUNK) {
    const chunk = removed.slice(start, start + MODEL_QUERY_CHUNK);
    statements.push(
      env.DB.prepare(
        `DELETE FROM provider_models
          WHERE provider_id = ? AND model IN (${chunk.map(() => '?').join(', ')})`,
      ).bind(providerId, ...chunk),
    );
  }
  await env.DB.batch(statements);
  return removed;
}

/** 忘掉一条会话的粘性：这条路选错了，下一次重挑。返回实际删掉的行数（0 或 1，WITHOUT ROWID = 1 行写）。 */
/**
 * 将上游提供商置入熔断冷却期：只在新的截止时刻更晚时更新（防止并发请求把长窗口覆写回短窗口，
 * 也省掉重复的无意义 D1 写）。`cooldown_until` / `cooldown_reason` 均无二级索引 → 严格 1 行写。
 */
export async function tripProviderCooldown(
  env: Env,
  providerId: string,
  cooldownUntil: number,
  reason: string,
  proxyFailure?: { error: string; checkedAt: number },
): Promise<number> {
  if (proxyFailure) {
    const [providerUpdate, proxyUpdate] = await env.DB.batch([
      env.DB.prepare(
        `UPDATE providers
            SET cooldown_until = CASE WHEN cooldown_until IS NULL OR cooldown_until < ? THEN ? ELSE cooldown_until END,
                cooldown_reason = CASE WHEN cooldown_until IS NULL OR cooldown_until < ? THEN ? ELSE cooldown_reason END
          WHERE id = ? AND revoked_at IS NULL`,
      ).bind(cooldownUntil, cooldownUntil, cooldownUntil, reason, providerId),
      env.DB.prepare(
        `UPDATE upstream_proxies
            SET status = 'error',
                error = ?,
                checked_at = ?
          WHERE id = (SELECT proxy_id FROM providers WHERE id = ? AND revoked_at IS NULL)`,
      ).bind(proxyFailure.error, proxyFailure.checkedAt, providerId),
    ]);
    return (providerUpdate.meta?.rows_written ?? 0) + (proxyUpdate.meta?.rows_written ?? 0);
  }
  const result = await env.DB.prepare(
    `UPDATE providers
        SET cooldown_until = ?, cooldown_reason = ?
      WHERE id = ? AND revoked_at IS NULL AND (cooldown_until IS NULL OR cooldown_until < ?)`,
  )
    .bind(cooldownUntil, reason, providerId, cooldownUntil)
    .run();
  return result.meta?.rows_written ?? 0;
}

/**
 * 记录一条独立上游代理节点最近一次连通观测状态（按主键单行写，无二级索引）。
 *
 * 当 `status === 'ok'` 且 `options?.clearProxyCooldown === true` 时，顺带解除所有链接到该节点且
 * 因代理故障（`502 proxy_error:`）处于熔断冷却的上游，让修好后的代理一次性恢复全部关联上游。
 */
export async function recordUpstreamProxyStatus(
  env: Env,
  proxyId: string,
  status: ProviderProxyStatus,
  error: string | null,
  checkedAt: number,
  options?: { clearProxyCooldown?: boolean; exit?: ProxyExitIntel | null },
): Promise<number> {
  const hasExit = options?.exit !== undefined;
  const exitIp = options?.exit?.ip ?? null;
  const exitMeta = options?.exit ? JSON.stringify(options.exit) : null;
  const proxyStmt = hasExit
    ? env.DB.prepare(
        `UPDATE upstream_proxies
            SET status = ?,
                error = ?,
                checked_at = ?,
                exit_ip = ?,
                exit_meta = ?
          WHERE id = ?`,
      ).bind(status, status === 'ok' ? null : error, checkedAt, exitIp, exitMeta, proxyId)
    : env.DB.prepare(
        `UPDATE upstream_proxies
            SET status = ?,
                error = ?,
                checked_at = ?
          WHERE id = ?`,
      ).bind(status, status === 'ok' ? null : error, checkedAt, proxyId);

  if (status === 'ok' && options?.clearProxyCooldown === true) {
    const [proxyUpdate, providersUpdate] = await env.DB.batch([
      proxyStmt,
      env.DB.prepare(
        `UPDATE providers
            SET cooldown_until = NULL,
                cooldown_reason = NULL
          WHERE proxy_id = ? AND revoked_at IS NULL AND cooldown_reason LIKE '502 proxy_error:%'`,
      ).bind(proxyId),
    ]);
    return (proxyUpdate.meta?.rows_written ?? 0) + (providersUpdate.meta?.rows_written ?? 0);
  }
  const result = await proxyStmt.run();
  return result.meta?.rows_written ?? 0;
}

/**
 * 按上游提供商 ID 更新其所链接代理节点的健康状态（转发面与上游探针共用入口）。
 * 未链接代理节点时 0 行写；若 `clearProxyCooldown === true`，同步解除绑定该节点的所有代理熔断。
 */
export async function recordProviderProxyStatus(
  env: Env,
  providerId: string,
  status: ProviderProxyStatus,
  error: string | null,
  checkedAt: number,
  options?: { clearProxyCooldown?: boolean; exit?: ProxyExitIntel | null },
): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT proxy_id FROM providers WHERE id = ? AND revoked_at IS NULL',
  )
    .bind(providerId)
    .first<{ proxy_id: string | null }>();
  if (!row?.proxy_id) return 0;
  return recordUpstreamProxyStatus(env, row.proxy_id, status, error, checkedAt, options);
}

/** 人工解除熔断（或更换密钥 / 重新启用时复位），让上游立刻恢复参与路由。 */
export async function clearProviderCooldown(env: Env, address: string, providerId: string): Promise<boolean> {
  const result = await env.DB.prepare(
    `UPDATE providers
        SET cooldown_until = NULL, cooldown_reason = NULL
      WHERE id = ? AND address = ? AND revoked_at IS NULL`,
  )
    .bind(providerId, address)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function forgetAffinity(env: Env, address: string, hash: string): Promise<number> {
  const result = await env.DB.prepare('DELETE FROM affinities WHERE address = ? AND affinity_hash = ?')
    .bind(address, hash)
    .run();
  return result.meta?.rows_written ?? 0;
}

/** 白名单页（「可信上游」）与市场盘口页在站点里的相对地址：错误话要把人送到能改配置的那一页。 */
const WHITELIST_PAGE = '/#/provenance';
const MARKET_PAGE = '/#/market';

/** 白名单页的完整地址。没有请求源（单测、内部调用）时退回相对地址，不编一个域名出来。 */
function whitelistPageUrl(origin: string | undefined): string {
  return origin === undefined ? WHITELIST_PAGE : `${origin}${WHITELIST_PAGE}`;
}

function marketPageUrl(origin: string | undefined): string {
  return origin === undefined ? MARKET_PAGE : `${origin}${MARKET_PAGE}`;
}

function formatRatePercent(bps: number): string {
  const pct = bps / 100;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(2).replace(/\.?0+$/, '')}%`;
}

/**
 * 两个倍率上限取严：任一为 null 表示「没设」，两个都 null = 不设上限。
 * 主账户 BUY LIMIT 与钥匙的 `max_rate_bps` 是两条独立的约束，谁更严谁生效。
 */
function tightenBps(accountLimit: number | null, consumerLimit: number | null): number | null {
  if (accountLimit === null) return consumerLimit;
  if (consumerLimit === null) return accountLimit;
  return Math.min(accountLimit, consumerLimit);
}

function failBuyLimitExceeded(
  model: string,
  limitBps: number,
  minAskBps: number,
  origin: string | undefined,
  source: 'account' | 'consumer' = 'account',
): never {
  const who = source === 'consumer' ? '这把消费者密钥的 max_rate_bps' : '你设定的 BUY LIMIT';
  const where =
    source === 'consumer'
      ? '可到「下游消费者」页调高或取消这把钥匙的 max_rate_bps，或信任更低价的卖方主机'
      : `可到「市场」页（${marketPageUrl(origin)}）调高或取消限价，或信任更低价的卖方主机`;
  fail(
    409,
    'buy_limit_exceeded',
    `${model} 当前最低可信卖价为官方价 ${formatRatePercent(minAskBps)}，高于${who}（${formatRatePercent(limitBps)}）。${where}`,
  );
}

/**
 * 这个型号在信任范围外有没有人跑：有就把那几条主机名交回去。
 *
 * 只在「受信任的候选跑不了它」这条错误路径上问一次：正常路径一行都不该多读。
 * 只认清单里真有这个型号的那几条——清单未知的上游「可能」能跑，把它写进错误话里
 * 就是拿一句没根据的话去指挥人改白名单。
 */
async function hostsServingOutsideTrust(
  env: Env,
  rows: readonly ProviderRow[],
  model: string,
  gas?: GasMeter,
): Promise<string[]> {
  if (rows.length === 0 || model.length === 0) return [];
  const coverage = await modelCoverage(env, rows.map((row) => row.id), model);
  gas?.chargeD1Reads(coverage.rowsRead);
  const hosts = rows.filter((row) => coverage.serving.has(row.id)).map((row) => hostOf(row.base_url));
  return [...new Set(hosts)];
}

/**
 * 信任范围内没有能跑这个型号的上游，但站点上有人跑：这句话要同时说清「为什么」与
 * 「去哪加白名单」——只说「没有上游」会让人以为这个型号不存在。
 */
function failModelUntrusted(model: string, hosts: readonly string[], origin: string | undefined): never {
  fail(
    403,
    'model_untrusted',
    `在信任范围内没有可用的上游能跑 ${model}：${hosts.join('、')} 在提供它，但这些主机不在你的白名单里。先到「可信上游」页（${whitelistPageUrl(origin)}）把它们加入白名单`,
  );
}

/**
 * 一条能跑这个型号的上游都没有：说清楚，别把请求丢给明知道没有它的上游。
 *
 * 信任范围外有人跑的时候这句话换一种说法（见 `failModelUntrusted`）：模型确实存在，
 * 缺的是白名单，不是清单。
 */
function failModelNotServed(model: string, untrustedHosts: readonly string[], origin: string | undefined): never {
  if (untrustedHosts.length > 0) failModelUntrusted(model, untrustedHosts, origin);
  fail(
    404,
    'model_not_served',
    `没有上游提供模型 ${model}：到「模型」页看全站都有哪些型号；也可以到「上游提供商」页给有它的那条加一行，或在那条上按「拉取」`,
  );
}

export type ResolveRequest = {
  /** 这次要跑的模型名。空 = 不问模型（只看账户与会话），给「列清单」这类调用留的。 */
  model?: string;
  /**
   * 入口请求的线缆方言（可选）：同等优先级 / 同等最低价的多条候选平手时，
   * 优先命中同方言直通，其次避开 Legacy `openai-chat`。
   */
  preferredDialect?: Dialect;
  /**
   * 这个 Worker 对外服务的源（`https://norm.ntnl.io`）。只用于「去哪加白名单」这句话里的
   * 页面地址：调用方手上只有请求，比存储层自己猜一个域名可靠。
   */
  origin?: string;
  /** 这一次请求已经试过的上游：重试时排掉，保证「换」真的发生了。 */
  exclude?: readonly string[];
  /**
   * 纯读模式（如 GET /v1/models）：命中已有亲和就沿用，未命中只按 rendezvous 返回候选，
   * 绝不回写 `affinities` 表——彻底杜绝「读导致写」。
   */
  readOnly?: boolean;
  /** 传入动态 Gas 计量器时：写亲和前先做余额闸门检查，写完立刻按真实行写累加。 */
  gas?: GasMeter;
  /** 写亲和之后必然还会发生的原始成本（如 consumer_touch + settle），用于预算检查。 */
  pendingRequiredNanos?: number;
  /** 余额不足以支付写亲和 + 后续必经成本时：true 直接 402 中止（首次尝试），false 跳过写亲和。 */
  abortOnInsufficientBalance?: boolean;
  /**
   * 只许走自己名下的上游（余额低于安全阈值时为 true）。
   *
   * 自转自的 Gas 由站点垫付、Token 自收自付；公共池 / 别人的上游是别人的钱，不能替用户垫。
   * 收窄后一条自有上游都没有就直接 402 —— 那才是「余额不足」，也避免重试时溢出到别人的上游
   * 之后又被闸门拦住，把真正的上游报错换掉。
   */
  ownedOnly?: boolean;
  /**
   * 这一次是一次音频调用：只有「音频方言做得了它」的上游才进候选（`audio.ts` 的 `serves`）。
   * 传的是解析后的规范请求，因为「做不做得了」既看转写还是合成，也看跑不跑得了这个型号。
   */
  audio?: AudioAsk;
  /**
   * 这一次是一次联网搜索，且指定了要哪一条**搜索方言**（`ProtocolProfile.search`）。
   *
   * 搜索没有模型可问：它不跑模型，也没有「这次用哪个型号」这回事，所以「跑不跑得了」由
   * 协议声明，而不是由清单里某一行的型号决定。下游选的 `source`（deepseek / openai）落到
   * 这里就是一条方言名，只有说这条方言的上游才进候选。
   */
  search?: SearchDialect;
  /**
   * 这一次是一次图像调用：只有「图像方言做得了它」的上游才进候选（`images.ts` 的 `serves`）。
   * 与音频同一个理由——跑不了这次调用的上游连一次 400 的机会都不该有。
   */
  image?: ImageAsk;
  /** 决策模型调用：只选声明了 `decision` 方言的上游。 */
  decision?: true;
  /** 向量嵌入调用：只选声明了 `embedding` 方言的上游。 */
  embedding?: true;
  /** 这一次是一次异步视频生成调用：只有「视频方言做得了它」的上游才进候选。 */
  video?: VideoAsk;
  /**
   * 这把消费者钥匙允不允许走主账户名下的自有上游（默认允许）。
   *
   * 禁掉时自有上游整批退出候选——不是「优先级低一点」：它必须在**亲和快路径**与完整选址
   * 两处都生效，否则一次旧亲和就能把请求送回刚刚被禁掉的那一类上游。
   */
  allowOwnProviders?: boolean;
  /**
   * 这把消费者钥匙允不允许走他人公开上架与公共池上游（默认允许）。
   * 与 `allowOwnProviders` 同一条硬约束，同样在两条选址路径上生效。
   */
  allowMarket?: boolean;
  /**
   * 这把钥匙在公开市场上的全局倍率上限（基点）；null = 只受主账户 BUY LIMIT 约束。
   * 与他人/公共池上游的有效限价取严：`min(BUY LIMIT, consumerMaxRateBps)`。
   */
  consumerMaxRateBps?: number | null;
  /**
   * 精确锁定某一条上游的 ID（来自请求头 `X-Norm-Provider-Id`）。
   * 未传或空白时走默认选址（自有优先 / 优先级 / 最低价撮合 / 会话亲和）；
   * 传入时只考察该上游，跳过自有优先与比价竞争且不读写亲和表，但仍严格校验归属可见性、
   * 消费者策略、信任白名单、能力方言、型号覆盖、熔断冷却与 BUY LIMIT 限价。
   */
  providerId?: string | null;
  /** 仅供服务端内部合成指纹探针使用：允许在将陌生公开卖单加入白名单前先跑零隐私探针验真。 */
  skipTrustedHostCheck?: boolean;
};

/**
 * 判断一条上游协议是否具备本次调用所需的专用能力方言（音频 / 搜索 / 图像 / 向量嵌入 / 视频）。
 * 同时用于亲和快路径、完整选址以及白名单外候选排查，避免把不支持该能力的未信任主机写进
 * `model_untrusted` 提示里误导用户。
 */
function providerMatchesCapability(row: ProviderRow, request: ResolveRequest): boolean {
  const profile = protocolFor(row.protocol);
  if (request.audio !== undefined) {
    if (profile.audio === undefined || !audioCodecFor(profile.audio).serves(request.audio)) return false;
  }
  if (request.search !== undefined && profile.search !== request.search) return false;
  if (request.image !== undefined) {
    if (profile.image === undefined || !imageCodecFor(profile.image).serves(request.image)) return false;
  }
  if (request.decision && profile.decision === undefined) return false;
  if (request.embedding && profile.embedding === undefined) return false;
  if (request.video !== undefined) {
    if (profile.video === undefined || !videoCodecFor(profile.video).serves(request.video)) return false;
  }
  return true;
}

/**
 * 亲和命中时的快路径：按主键取「钉住的那一条」，不扫 providers 全表；只按主键联一次清单行。
 *
 * 命中必须满足「这条现在还能接这一单」：还在、还启用、还归自己或还在池子里、
 * 音频/搜索/图像方言做得了、型号在它的清单里（清单没抓过算未知，允许一试）。
 * 任何一条不满足就返回 null，让调用方回落到完整选址——粘性是「尽量不搬家」，不是「宁可失败」。
 */
async function pinnedProvider(
  env: Env,
  address: string,
  providerId: string,
  request: ResolveRequest,
  now: number,
): Promise<{ provider: ProviderRow; listingRateBps: number | null } | null> {
  const model = (request.model ?? '').trim();
  const { results, meta } = await env.DB.prepare(
    `SELECT p.*,
            ${PROVIDER_PROXY_SELECT},
            m.model AS served_model,
            m.is_public AS listed, m.price_rate_bps AS listing_rate_bps,
            EXISTS(SELECT 1 FROM provider_models x WHERE x.provider_id = p.id) AS has_models,
            CASE WHEN p.address = ? THEN EXISTS(
              SELECT 1 FROM providers o
               WHERE o.address = p.address
                 AND o.id <> p.id
                 AND o.revoked_at IS NULL
                 AND o.enabled = 1
                 AND o.priority > p.priority
                 AND (o.cooldown_until IS NULL OR o.cooldown_until <= ?)
                 AND (? = ''
                      OR EXISTS(SELECT 1 FROM provider_models om WHERE om.provider_id = o.id AND om.model = ?)
                      OR (m.model IS NULL AND o.models_fetched_at = 0
                          AND NOT EXISTS(SELECT 1 FROM provider_models ox WHERE ox.provider_id = o.id)))
            ) ELSE 0 END AS has_higher_owned
       FROM providers p
       LEFT JOIN upstream_proxies up ON up.id = p.proxy_id
       LEFT JOIN provider_models m ON m.provider_id = p.id AND m.model = ?
      WHERE p.id = ? AND p.revoked_at IS NULL AND p.enabled = 1
        AND (p.address = ?
             OR (? <> '' AND EXISTS (
                   SELECT 1 FROM provider_models x
                    WHERE x.provider_id = p.id AND x.model = ? AND x.is_public = 1)))`,
  )
    .bind(address, now, model, model, model, providerId, address, model, model)
    .all<{
      served_model: string | null;
      has_models: number;
      listed: number | null;
      listing_rate_bps: number | null;
      has_higher_owned: number;
    } & ProviderRow>();
  request.gas?.report(meta);
  const row = results[0];
  if (!row) return null;
  const {
    served_model: servedModel,
    has_models: hasModels,
    listed,
    listing_rate_bps: listedBps,
    has_higher_owned: hasHigherOwned,
    ...provider
  } = row;
  // 钉住的上游正在熔断冷却中：立即跳过快路径，落回完整选址切到健康 backup。
  if (isCoolingDown(provider.cooldown_until, now)) return null;
  // 清单建立过（拉过或手动加过）就必须真有这个型号；从没建立过算未知，允许一试。
  if (model.length > 0 && servedModel === null && (provider.models_fetched_at > 0 || hasModels === 1)) {
    return null;
  }
  // 别家的上游：只有点名的这一行标了公开才能接；没有型号可问的请求（列清单）也不接。
  const external = provider.address !== address;
  // 钥匙自身的上游范围：禁自有 / 禁市场在亲和快路径上同样生效。命中被否掉就回落到完整选址，
  // 由那里给出准确的 403——粘性是「尽量不搬家」，不是「绕过这把钥匙的策略」。
  const allowOwnProviders = request.allowOwnProviders ?? true;
  const allowMarket = request.allowMarket ?? true;
  if (!allowOwnProviders && !external) return null;
  if (!allowMarket && external) return null;
  if (external && (model === '' || listed !== 1)) return null;
  if (!providerMatchesCapability(provider, request)) return null;
  // 自有上游优先级回切：钉住的低优自有渠道背后若已有更高优先级且健康、能接该模型的自有上游，
  // 主动打破低优粘性，回落完整选址切回高优档（与下方「自有恢复打破市场粘性」同一原则）。
  if (!external && hasHigherOwned === 1) return null;
  // 公共池硬白名单 + 自有优先：钉住的是他人上游时，主机名必须仍在当前用户的信任白名单内，
  // 且自己名下没有启用中的自有上游，才直接沿用亲和快路径。
  if (provider.address !== address) {
    const trusted = await isHostTrustedByUser(env, address, hostOf(provider.base_url), request.gas);
    if (!trusted) return null;
    if (model.length > 0) {
      const buyLimit = await getBuyLimit(env, address, model, request.gas);
      const effectiveBps = listed === 1 ? (listedBps ?? 10_000) : 10_000;
      // 钥匙的 max_rate_bps 与账户 BUY LIMIT 取严：亲和也不能绕过其中更严的那一条。
      const limit = tightenBps(buyLimit, request.consumerMaxRateBps ?? null);
      if (limit !== null && effectiveBps > limit) return null;
    }
    const own = await env.DB.prepare(
      'SELECT 1 AS found FROM providers WHERE address = ? AND revoked_at IS NULL AND enabled = 1 AND (cooldown_until IS NULL OR cooldown_until <= ?) LIMIT 1',
    )
      .bind(address, now)
      .first<{ found: number }>();
    if (own !== null) return null;
  }
  return {
    provider,
    listingRateBps: external && listed === 1 ? (listedBps ?? 10_000) : null,
  };
}

export async function resolveProvider(
  env: Env,
  address: string,
  affinityKey: AffinityKey | null,
  request: ResolveRequest = {},
): Promise<ProviderChoice> {
  const now = nowSeconds();
  const requestedProviderId = (request.providerId ?? '').trim();
  const explicitPin = requestedProviderId.length > 0;
  // 顺序固定（created_at, id）：rendezvous 的落点必须是候选的确定函数，
  // 否则两个 Worker 上同一个会话会落到不同上游。
  // 亲和命中是转发面最热的路径：钉住的那条还在，就直接按主键取那一行发过去，
  // 不扫 providers 全表、也不联 provider_models。命中不了再走下面的完整选址。
  // 显式点名上游（X-Norm-Provider-Id）时跳过亲和快路径，也不读写亲和表。
  const hash = !explicitPin && affinityKey ? affinityHash(address, affinityKey.value) : null;
  let pinned: { provider_id: string; expires_at: number } | null = null;
  if (hash !== null) {
    const fastExcluded = new Set(request.exclude ?? []);
    pinned = await env.DB.prepare(
      'SELECT provider_id, expires_at FROM affinities WHERE address = ? AND affinity_hash = ?',
    )
      .bind(address, hash)
      .first<{ provider_id: string; expires_at: number }>();
    if (pinned && affinityFresh(pinned.expires_at, now) && !fastExcluded.has(pinned.provider_id)) {
      const chosen = await pinnedProvider(env, address, pinned.provider_id, request, now);
      // 亲和命中也得服从余额边界：余额低于安全阈值的人不许粘在别人的上游上——那会替用户垫
      // 别人的 Token。这种命中直接丢掉，落到下面的完整选址去挑自己的上游（或按余额 402）。
      if (chosen && (!request.ownedOnly || chosen.provider.address === address)) {
        // 归属一确定就钉下来：后面的闸门（B / C）按它判定这一单要不要垫付 Gas。
        request.gas?.pinSelfHosted(chosen.provider.address === address);
        return {
          provider: chosen.provider,
          via: chosen.provider.address === address ? 'owned' : 'public',
          listingRateBps: chosen.listingRateBps,
          sticky: true,
        };
      }
    }
  }

  // 有型号的请求才把「别家公开上架了它」的私有上游拉进候选：没有型号可问的请求
  // （列清单、搜索）不该因为某家上架过一个型号就落到别人的上游上。
  const model = (request.model ?? '').trim();
  const { results, meta } = explicitPin
    ? await env.DB.prepare(
        `SELECT p.*, ${PROVIDER_PROXY_SELECT}
           FROM providers p
           LEFT JOIN upstream_proxies up ON up.id = p.proxy_id
          WHERE p.id = ? AND p.revoked_at IS NULL AND p.enabled = 1
            AND (p.address = ?
                 OR (? <> '' AND EXISTS (
                       SELECT 1 FROM provider_models m
                        WHERE m.provider_id = p.id AND m.model = ? AND m.is_public = 1)))`,
      )
        .bind(requestedProviderId, address, model, model)
        .all<ProviderRow>()
    : await env.DB.prepare(
        `SELECT p.*, ${PROVIDER_PROXY_SELECT}
           FROM providers p
           LEFT JOIN upstream_proxies up ON up.id = p.proxy_id
          WHERE p.revoked_at IS NULL AND p.enabled = 1
            AND (p.address = ?
                 OR (? <> '' AND EXISTS (
                       SELECT 1 FROM provider_models m
                        WHERE m.provider_id = p.id AND m.model = ? AND m.is_public = 1)))
          ORDER BY p.created_at, p.id`,
      )
        .bind(address, model, model)
        .all<ProviderRow>();
  // 全表扫读到多少行就收多少（1 纳/行）：provider 变多时 Gas 会自己跟上，不用回来改常数。
  request.gas?.report(meta);
  if (results.length === 0) {
    if (explicitPin) {
      fail(
        404,
        'provider_not_found',
        `指定的上游 ${requestedProviderId} 不存在、未启用，或未对当前请求公开提供${model.length > 0 ? `型号 ${model}` : '服务'}`,
      );
    }
    return failNoCandidate(env, address, [], model, request.origin);
  }

  // 钥匙自身的上游范围（默认都放开）：禁自有就把自己名下那几条整批去掉，禁市场就把他人与
  // 公共池整批去掉。放在白名单/型号筛之前，纯内存过滤、0 额外 D1 读、0 写库。
  const allowOwnProviders = request.allowOwnProviders ?? true;
  const allowMarket = request.allowMarket ?? true;
  // 余额低于安全阈值只许走自有上游；这把钥匙又禁止自有——那不是选址失败，是真的没有钱可走。
  if (request.ownedOnly && !allowOwnProviders) {
    fail(
      402,
      'insufficient_balance',
      `余额不足：${model.length > 0 ? `型号 ${model} ` : '这次调用'}只能走自己名下的上游（余额低于安全阈值时站点只垫付自有上游的 Gas），而这把消费者密钥禁止自有上游（allow_own_providers = false）。先充值，或换一把允许自有上游的钥匙`,
    );
  }
  const permitted = results.filter(
    (row) => (allowOwnProviders || row.address !== address) && (allowMarket || row.address === address),
  );
  if (permitted.length === 0) {
    fail(
      403,
      'consumer_route_forbidden',
      allowOwnProviders
        ? `这把消费者密钥禁止走公开市场（allow_market = false），而${model.length > 0 ? `型号 ${model} ` : '这次调用'}没有你自己名下的上游可走。到「下游消费者」页放开 allow_market，或给自己的账户加一条能跑它的上游`
        : `这把消费者密钥禁止走自有上游（allow_own_providers = false），而${model.length > 0 ? `型号 ${model} ` : '这次调用'}没有公开市场上的上游可走。到「下游消费者」页放开 allow_own_providers，或信任/启用一条市场上游`,
    );
  }

  // 硬白名单：自有上游默认受信任；公共池里的他人上游必须主机名命中当前用户白名单才参与选址。
  // 全是自有上游时跳过白名单查询（0 额外 D1 读）。
  const hasPool = permitted.some((row) => row.address !== address);
  const trustedResults =
    hasPool && !request.skipTrustedHostCheck
      ? [...narrowToTrusted(permitted, address, await trustedHostSet(env, address, request.gas))]
      : permitted;
  // 白名单外的那几条先留在手里：受信任的候选都跑不了这个型号时，它们决定这句话该说
  // 「去加白名单」还是「真的没有这个型号」。同时按能力方言收窄，只提示真正做得了本次
  // 调用的主机（例如一台不具备音频方言的未信任上游，绝不该出现在音频调用的加白提示里）。
  const trustedIds = new Set(trustedResults.map((row) => row.id));
  const untrustedCapable = permitted.filter(
    (row) => !trustedIds.has(row.id) && providerMatchesCapability(row, request),
  );
  if (trustedResults.length === 0) {
    return failNoCandidate(
      env,
      address,
      await hostsServingOutsideTrust(env, untrustedCapable, model, request.gas),
      model,
      request.origin,
    );
  }

  // 试过的不再选：换候选时这一步保证「换」真的发生了，而不是原地重试。
  const excluded = new Set(request.exclude ?? []);
  let pool = trustedResults.filter((row) => !excluded.has(row.id));
  if (pool.length === 0) fail(404, 'provider_exhausted', '试过的上游都跑了、也没有别的上游可以换');

  const failUntrustedIfServedOutside = async (): Promise<void> => {
    const hosts = await hostsServingOutsideTrust(env, untrustedCapable, model, request.gas);
    if (hosts.length > 0) failModelUntrusted(model, hosts, request.origin);
  };

  // 音频调用还有一条硬约束，比「自有优先」更硬：这条上游的音频方言得做得了这一次
  // （转写还是合成、跑不跑得了这个型号）。跑不了的上游连一次 400 的机会都不该有。
  // 受信任候选滤空后，仍要核查信任白名单外是否有具备音频能力的上游在提供该型号：
  // 有就明确回 403 model_untrusted 指明去加白名单，绝不报成误导性的 404 audio_not_served。
  const audio = request.audio;
  if (audio !== undefined) {
    pool = pool.filter((row) => {
      const dialect = protocolFor(row.protocol).audio;
      return dialect !== undefined && audioCodecFor(dialect).serves(audio);
    });
    if (pool.length === 0) {
      await failUntrustedIfServedOutside();
      fail(404, 'audio_not_served', `没有上游能接这次音频调用：${audio.model}`);
    }
  }

  // 搜索同理，而且更简单：这次调用没有模型可问，能问的只有「这条上游会不会搜索」。
  // 不会的那条连一次上游请求都不该有——搜索是它的能力缺口，不是它的配置问题。
  if (request.search !== undefined) {
    const dialect = request.search;
    pool = pool.filter((row) => protocolFor(row.protocol).search === dialect);
    if (pool.length === 0) {
      await failUntrustedIfServedOutside();
      fail(
        404,
        'search_not_served',
        `没有上游能做 ${dialect} 这条搜索：搜索协议由上游的协议决定（deepseek 直连 Search API，openai-search 走封装了宿主模型的上游），启用一条对应的上游后再试`,
      );
    }
  }

  // 图像调用同理，而且更硬：只有声明了图像方言、且那条方言认得这个型号的上游才进候选。
  const image = request.image;
  if (image !== undefined) {
    pool = pool.filter((row) => {
      const dialect = protocolFor(row.protocol).image;
      return dialect !== undefined && imageCodecFor(dialect).serves(image);
    });
    if (pool.length === 0) {
      await failUntrustedIfServedOutside();
      fail(404, 'image_not_served', `没有上游能接这次图像调用：${image.model}`);
    }
  }

  // 决策模型调用同理：只选协议声明了 `decision` 能力的上游，避免把请求打到不支持 `/decisions` 的上游。
  if (request.decision) {
    pool = pool.filter((row) => protocolFor(row.protocol).decision !== undefined);
    if (pool.length === 0) {
      fail(404, 'decision_not_served', `没有上游能接这次决策模型调用${model ? `：${model}` : ''}`);
    }
  }

  // 向量嵌入调用同理：只选协议声明了 `embedding` 能力的上游，避免把请求打到不支持 `/embeddings` 的上游。
  if (request.embedding) {
    pool = pool.filter((row) => protocolFor(row.protocol).embedding !== undefined);
    if (pool.length === 0) {
      await failUntrustedIfServedOutside();
      fail(404, 'embedding_not_served', `没有上游能接这次向量嵌入调用${model ? `：${model}` : ''}`);
    }
  }

  // 视频调用同理：只有声明了视频方言、且那条方言认得这个型号的上游才进候选。
  const video = request.video;
  if (video !== undefined) {
    pool = pool.filter((row) => {
      const dialect = protocolFor(row.protocol).video;
      return dialect !== undefined && videoCodecFor(dialect).serves(video);
    });
    if (pool.length === 0) {
      await failUntrustedIfServedOutside();
      fail(404, 'video_not_served', `没有上游能接这次视频生成调用：${video.model}`);
    }
  }

  // 模型是硬约束，自有优先是偏好：先把「跑不了这个型号」的整批去掉，再在能跑的里面
  // 让自有的赢。反过来的顺序会让「自己有一条不支持这个型号的上游」把请求卡死在它身上，
  // 池子里那条能跑的反而用不上。
  //
  // 「别家的私有上游」还多一道门：只有这一行标了公开才算候选。公开是逐型号的事实，
  // 不是整条上游的事实——同一条上游里没标的型号，别人一行都不该看到。
  const coverage = model ? await modelCoverage(env, pool.map((row) => row.id), model) : null;
  if (coverage !== null) {
    request.gas?.chargeD1Reads(coverage.rowsRead);
    const visible = pool.filter(
      (row) => row.address === address || coverage.publicRateBps.has(row.id),
    );
    pool = [...narrowToServingModel(visible, coverage)];
    if (pool.length === 0) {
      failModelNotServed(model, await hostsServingOutsideTrust(env, untrustedCapable, model, request.gas), request.origin);
    }
  }

  // 熔断过滤放在「自有优先」与「最低价撮合」之前：
  //   - 自有上游（如 OpenCode Go 达周限额）熔断时，不再把其他自有 backup 或公开市场/公共池兜底挤出候选；
  //   - 最低价卖单熔断时，自动撮合下一档健康的 backup 卖单；
  //   - 所有能跑该型号的候选均处于熔断冷却期时，明确报 503 provider_circuit_open + Retry-After，
  //     不再把请求白白打到已知不可用的上游。
  const healthy = pool.filter((row) => !isCoolingDown(row.cooldown_until, now));
  if (healthy.length === 0) {
    const earliest = pool.reduce((best, row) =>
      (row.cooldown_until ?? Infinity) < (best.cooldown_until ?? Infinity) ? row : best,
    );
    const resetAt = earliest.cooldown_until ?? now + 60;
    const reason = earliest.cooldown_reason ? `（${earliest.cooldown_reason}）` : '';
    if (isPermanentCooldown(resetAt)) {
      fail(
        503,
        'provider_circuit_open',
        `${model.length > 0 ? `型号 ${model} 的` : ''}全部可用上游均因凭据失效处于持续熔断状态，需提供方重新授权后恢复${reason}`,
      );
    }
    const retryAfter = Math.max(1, resetAt - now);
    fail(
      503,
      'provider_circuit_open',
      `${model.length > 0 ? `型号 ${model} 的` : ''}全部可用上游均处于熔断冷却中，预计 ${retryAfter} 秒后恢复（${new Date(resetAt * 1000).toISOString()}）${reason}`,
      { 'Retry-After': String(retryAfter) },
    );
  }
  pool = healthy;

  // 自有优先：别人上架得再便宜，也只在自己名下没有能跑这个型号的上游时才接这一单。
  //
  // 余额低于安全阈值的账户（`ownedOnly`）只留自己名下的上游：Gas 由站点垫付、Token 自收
  // 自付；公共池 / 别人的上游一分都不替用户垫。一条都没有就直接 402——那才是「余额不足」。
  let candidates = request.ownedOnly
    ? pool.filter((row) => row.address === address)
    : narrowToOwned(pool, address);
  if (request.ownedOnly && candidates.length === 0) {
    fail(
      402,
      'insufficient_balance',
      `余额不足：${model.length > 0 ? `型号 ${model} ` : '这次调用'}没有你自己名下的上游可走。余额低于安全阈值时只允许调用自己的上游（Gas 由站点垫付），先充值，或者给${model.length > 0 ? ` ${model} ` : '它'}加一条自己的上游`,
    );
  }
  // 自有上游优先级收窄：同一账户下有多条健康自有候选时，只留 priority 最高的一档；
  // 同档多条全部保留，继续走会话粘性与 rendezvous 均摊。公开市场仍由下方最低价撮合决定。
  if (candidates.length > 1 && candidates[0].address === address) {
    candidates = narrowToHighestPriority(candidates);
  }
  // 市场撮合（仅在走他人/公共池上游且有明确型号时生效）：
  //   1. 读取买方为该型号设定的 BUY LIMIT（未设则接受任意 ≤100% 卖单）；
  //   2. 过滤超出 BUY LIMIT 的卖单，并在可成交卖单里优先撮合最低价；
  //   3. 没有任何卖单 ≤ BUY LIMIT 时返回 409 buy_limit_exceeded 并附带当前最低卖价。
  if (candidates.length > 0 && candidates[0].address !== address && model.length > 0) {
    const buyLimitBps = await getBuyLimit(env, address, model, request.gas);
    const consumerMaxRateBps = request.consumerMaxRateBps ?? null;
    // 两条上限取严：钥匙的 max_rate_bps 是这把钥匙在公开市场上的全局硬顶，账户 BUY LIMIT 是
    // 账户级的偏好；哪个更严哪个生效，任何一条都不能被另一条放松。
    const limitBps = tightenBps(buyLimitBps, consumerMaxRateBps);
    const rateOf = (provider: ProviderRow): number => coverage?.publicRateBps.get(provider.id) ?? 10_000;
    const { matched, minBps } = narrowToLowestPrice(candidates, rateOf, limitBps);
    if (matched.length === 0 && limitBps !== null && minBps !== null) {
      const keyIsBinding =
        consumerMaxRateBps !== null && (buyLimitBps === null || consumerMaxRateBps <= buyLimitBps);
      failBuyLimitExceeded(model, limitBps, minBps, request.origin, keyIsBinding ? 'consumer' : 'account');
    }
    if (matched.length > 0) candidates = matched;
  }
  // 同档候选内的方言偏好：在同等优先级 / 同等最低价下优先同方言直通、其次避开 Legacy `openai-chat`。
  if (request.preferredDialect !== undefined && candidates.length > 1) {
    candidates = narrowByDialectPreference(
      candidates,
      (row) => protocolFor(row.protocol).dialectFor(model),
      request.preferredDialect,
    );
  }
  // 归属一确定就把「这一单能不能垫付 Gas」钉下来：窄化之后候选要么全是自己的、要么全不是，
  // 所以在闸门与写亲和之前就能给出权威判定——余额不足的他人上游请求仍然 0 写库。
  request.gas?.pinSelfHosted(candidates[0].address === address);
  const via = (provider: ProviderRow): 'owned' | 'public' =>
    provider.address === address ? 'owned' : 'public';
  // 公开成交倍率只对「别人给的」有意义：自有上游按真实价值记账，不按自己的挂牌价。
  const listingOf = (provider: ProviderRow): number | null =>
    provider.address === address ? null : coverage?.publicRateBps.get(provider.id) ?? null;

  // 没有亲和键 = 这次请求不粘：直接按随机种子摊开，连亲和表都不读。
  if (hash === null) {
    const chosen = pickByRendezvous(candidates, randomToken(12));
    return { provider: chosen, via: via(chosen), listingRateBps: listingOf(chosen), sticky: false };
  }

  if (pinned && affinityFresh(pinned.expires_at, now)) {
    const hit = candidates.find((candidate) => candidate.id === pinned.provider_id);
    // 钉住的那条还在候选里才算命中。不在（禁用了、撤销了、自己的上游恢复把池子挤掉）
    // 就重挑——粘性是「尽量不搬家」，不是「宁可失败也不搬家」。
    if (hit) return { provider: hit, via: via(hit), listingRateBps: listingOf(hit), sticky: true };
  }

  const chosen = pickByRendezvous(candidates, hash);
  // 纯读请求（如 GET /v1/models）绝不触发写库，避免「读导致写」放大 D1 写入与锁竞争。
  if (request.readOnly) {
    return { provider: chosen, via: via(chosen), listingRateBps: listingOf(chosen), sticky: false };
  }
  const gas = request.gas;
  if (gas) {
    const needed = GAS_AFFINITY_UPSERT_NANOS + (request.pendingRequiredNanos ?? 0);
    if (!gas.canAfford(needed)) {
      if (request.abortOnInsufficientBalance) {
        fail(
          402,
          'insufficient_balance',
          `余额不足：本次请求预计至少需要 ${gas.projectedTotal(needed)} 纳美元 Gas，当前 ${gas.availableNanos}`,
        );
      }
      // 二次重试时余额紧到不够写亲和，就跳过写亲和省下这 1 行写，继续走本次选出的上游。
      return { provider: chosen, via: via(chosen), listingRateBps: listingOf(chosen), sticky: false };
    }
  }
  const affinityRows = await rememberAffinity(env, address, hash, chosen.id, now);
  // 按实测收：这条 UPSERT 真正写了几行，就收几行（正常 1 行）。
  gas?.chargeD1Writes(affinityRows);
  return { provider: chosen, via: via(chosen), listingRateBps: listingOf(chosen), sticky: false };
}

/**
 * 写回亲和（WITHOUT ROWID 聚簇表，0 二级索引 = 严格 1 行写 / 1,000 纳）。
 *
 * 只在「没记住 / 记住的不是这条 / 那条已过期」时才写；稳态 7 天内每次命中都是纯读（0.001 纳）。
 * 刻意不在写亲和时顺手删过期行：过期判定读的时候靠 `expires_at > now` 完成，100 万条历史
 * 记录也仅占 ~120 MB（远低于 D1 5 GB 额度），不该让单次正常请求为历史清理买单。
 */
export async function rememberAffinity(
  env: Env,
  address: string,
  hash: string,
  providerId: string,
  now: number,
): Promise<number> {
  const ttl = affinityTtlSeconds(env);
  const result = await env.DB.prepare(
    `INSERT INTO affinities (address, affinity_hash, provider_id, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(address, affinity_hash) DO UPDATE SET
       provider_id = excluded.provider_id,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
  )
    .bind(address, hash, providerId, now + ttl, now)
    .run();
  // 写了几行由 D1 说了算（WITHOUT ROWID 1 行；真要是 0 行，就不该收这 1,000 纳）。
  return result.meta?.rows_written ?? 0;
}

/**
 * 一条受信任的候选都没有：三种处境各说各的。
 *
 *   1. 这个型号在信任范围外有人跑 → 403：缺的是白名单，不是上游（新账户最常见的一种，
 *      模型目录里已经能选它了，所以这句话必须告诉他去哪加）；
 *   2. 自己名下的上游都在、只是都关着 → 409：去启用一条；
 *   3. 压根没有上游 → 400：去加一条。
 */
export async function failNoCandidate(
  env: Env,
  address: string,
  untrustedHosts: readonly string[],
  model: string,
  origin: string | undefined,
): Promise<never> {
  if (untrustedHosts.length > 0) failModelUntrusted(model, untrustedHosts, origin);
  const own = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM providers WHERE address = ? AND revoked_at IS NULL',
  )
    .bind(address)
    .first<{ n: number }>();
  if ((own?.n ?? 0) > 0) {
    fail(
      409,
      'provider_disabled',
      `自己的上游提供商都已禁用：到「上游提供商」页启用一条。公开市场上的他人上游要参与选址，还得把它的主机加进「可信上游」白名单（${whitelistPageUrl(origin)}）`,
    );
  }
  fail(
    400,
    'provider_missing',
    `还没有上游提供商：先去「上游提供商」页添加自己的上游；只想用公开市场的话，到「可信上游」页（${whitelistPageUrl(origin)}）把它的主机加入白名单`,
  );
}

/**
 * 模型列表的候选上游：自有 + 已经信任的市场提供方。
 *
 * 自有 = 当前账户名下启用中的上游；市场 = 公共池里的上游，或别家公开上架了型号的上游。
 * 市场提供方只有在主机名命中当前账户的信任白名单（`user_trusted_hosts`）时才进入列表；
 * 不做「有自有就把市场整批退出」——自有优先只属于同一型号选址时的偏好，不是列表裁剪规则。
 *
 * 钥匙的 `allow_own_providers` / `allow_market` 是另一层收窄：禁哪一边就整批去掉哪一边。
 * 纯读：不改 `last_used_at`、不动亲和、不计费。
 */
export async function catalogProviders(
  env: Env,
  address: string,
  policy: { allowOwnProviders?: boolean; allowMarket?: boolean } = {},
): Promise<ProviderRow[]> {
  const allowOwnProviders = policy.allowOwnProviders ?? true;
  const allowMarket = policy.allowMarket ?? true;
  const { results } = await env.DB.prepare(
    `SELECT p.*, ${PROVIDER_PROXY_SELECT}
       FROM providers p
       LEFT JOIN upstream_proxies up ON up.id = p.proxy_id
      WHERE p.revoked_at IS NULL AND p.enabled = 1
        AND (p.address = ?
             OR EXISTS (SELECT 1 FROM provider_models m
                         WHERE m.provider_id = p.id AND m.is_public = 1))
      ORDER BY p.created_at, p.id`,
  )
    .bind(address)
    .all<ProviderRow>();
  const own = results.filter((row) => row.address === address && allowOwnProviders);
  const market = results.filter((row) => row.address !== address && allowMarket);
  if (market.length === 0) return own;
  const trustedHosts = await trustedHostSet(env, address);
  return [...own, ...narrowToTrusted(market, address, trustedHosts)];
}

/** 结算第一段的结果：钱扣了没有、这一段实际写了几行、账怎么记。 */
export type SettlementCharge = {
  /**
   * 钱有没有真的扣到：false = 这一笔一行都没写成，记成未收（0 行写）。
   *
   * 扣款是一条 SQL 算完的，没有「冲突重试三次就放弃」这条路——同一账户的并发只会在
   * SQLite 的单写者事务上排队，不会把整笔 Gas + Token 静默丢掉。
   */
  collected: boolean;
  /**
   * 这一段**实际**写入的行数：D1 每条语句返回的 `meta.rows_written` 之和。
   * 扣款命中 1 行，跨用户转账再 1 行。
   */
  rowsWritten: number;
  gasBilledNanos: number;
  tokenBilledNanos: number;
  balanceNanos: number;
  spendBeforeNanos: number;
  spendAfterNanos: number;
  earnBeforeNanos: number;
  earnAfterNanos: number;
};

/**
 * 结算第一段：只扣钱（`UPDATE principals`），请求行留给第二段。
 *
 * 为什么拆两段：结算要写两处——扣款与请求行——而请求行里写的那个 Gas 数字包含这两次写
 * 的成本。先把钱扣了、把这一段真实写了几行（`meta.rows_written`）拿到手，调用方才能把
 * 「实测扣款行数 + 结构上的 1 行请求行」一起计入 GasMeter，冻结出最终价，再写那一行。
 * 拆完，结算路上除了请求行本身，没有任何一行是按常数收的。
 *
 * 分开结算 Gas 费（付给 Norm）与 Token 费（转给上游提供方）：
 *
 *   - 扣费优先级：先扣 Gas（基础设施成本已发生），余下余额再扣 Token；余额不会变成负数，
 *     唯一例外是自转自的 Gas 垫付：Token 净额为 0，站点为这一单真实付出的只有 Gas，
 *     所以调用自己名下的上游时 Gas 全额记账、余额可以为负（不设额度，见 `src/gas.ts`）。
 *   - 价值守恒：只有「调用他人/公共池上游」时才产生 Token 费用；实际从消费方扣到的
 *     `tokenBilled` 会等额加到上游提供方的 `earn_nanos` 上，绝不凭空增发未扣到的钱。
 *   - 调用自己的上游（`providerUser === address`）不产生跨用户价值转移：`tokenDue = 0`，
 *     只扣 Gas、不写上游提供方，稳态严格维持 1 行扣款写。
 *
 * 并发控制（不再有乐观锁，也就没有「碰撞三次就丢账」）：
 *
 *   - 扣款走一次 `env.DB.batch([读计数器, 单条 UPDATE ... RETURNING])`：D1 把整批当作一个
 *     事务（单写者），读到的余额就是写时的余额。截断、先 Gas 后 Token 的分配、自转自的
 *     等额回加**全部在那一条 UPDATE 的 SQL 表达式里算完**，实扣额由「批内读到的」与
 *     「RETURNING 回来的」之差给出。同一个账户的高并发只排队，不会失败。
 *   - 上游提供方的入账仍是纯加法 `SET earn_nanos = earn_nanos + ? RETURNING earn_nanos`，
 *     在 SQLite 里天然原子、可交换，且直接返回准确的 `earn_after_nanos`。
 */
export async function chargeSettlement(
  env: Env,
  row: RequestRecord,
  // 生产路径永不传第三个参数：默认取部署常量。单测显式传值验证开关两态。
  allowOverdraft: boolean = ALLOW_OVERDRAFT,
  /**
   * 是否把这笔实收累计到 `consumers.spent_nanos`（只有设了 budget_nanos 的钥匙才传 true）。
   *
   * 累计的是 `gasBilledNanos + tokenBilledNanos`：自转自的 Token 价值也计入——否则一把针对
   * 自有上游的预算帽会被「自转自不花钱」绕过，预算就名存实亡。未设预算时这条 UPDATE 一次
   * 都不执行，稳态 0 行写、0 Gas。
   */
  trackConsumerBudget: boolean = false,
): Promise<SettlementCharge> {
  const isExternal = Boolean(row.providerUser && row.providerUser !== row.address);
  /** 自转自：Token 净额为 0，站点真实付出的只有 Gas，所以这一单的 Gas 允许垫付到额度上限。 */
  const selfHosted = Boolean(row.providerUser) && row.providerUser === row.address;
  const gasDue = row.gasFeeNanos;
  // Token 费按真价记：自有上游不是免费，只是「自己转给了自己」。记成 0 会让账本说不出
  // 这一次到底花了多少钱，所以自转自也照样记全额。
  const tokenDue = row.providerUser ? row.tokenNanos : 0;
  const countersSql = 'recharge_nanos, earn_nanos, gas_spend_nanos, token_spend_nanos, withdraw_nanos';

  // 绑定值按 SQL 文本里 `?` 出现的先后压栈：下面两个片段工厂每被调用一次，就把自己那几个
  // 占位符的绑定值压进去，所以「拼接顺序 = 绑定顺序」，改 SQL 时不会错位。
  const params: (string | number)[] = [];
  /** 可用余额（截到 0）：与 `availableNanos` 同一句。它只决定「能扣多少」，不决定「记多少」。 */
  const availSql = 'MAX(recharge_nanos + earn_nanos - gas_spend_nanos - token_spend_nanos - withdraw_nanos, 0)';
  /**
   * 这一单能记多少 Gas：允许欠费（含自有上游的站点垫付）时不截断，
   * 他人/公共池只记到余额为止。先 Gas 后 Token 的优先级必须是同一行上的一次判断。
   */
  const gasBilledSql = () => {
    params.push(allowOverdraft || selfHosted ? 1 : 0, gasDue, gasDue);
    return `(CASE WHEN ? = 1 THEN ? ELSE MIN(?, ${availSql}) END)`;
  };
  /** 这一单能记多少 Token：跨账户转移只转得出扣掉 Gas 后真正剩的钱；自转自与欠费照实全额记。 */
  const tokenBilledSql = () => {
    params.push(allowOverdraft || !isExternal ? 1 : 0, tokenDue, tokenDue);
    return `(CASE WHEN ? = 1 THEN ? ELSE MIN(?, MAX(${availSql} - ${gasBilledSql()}, 0)) END)`;
  };

  const gasSetSql = gasBilledSql();
  const tokenSetSql = tokenBilledSql();
  // 自转自的那一半 Token 价值在同一条 UPDATE 里加回同一账户：余额只减 Gas，仍然只写 1 行。
  const earnSetSql = isExternal ? '0' : tokenBilledSql();
  params.push(row.address);

  // 一个 batch = 一个事务：读与写之间插不进别的写者，所以「读到的余额」就是「写时的余额」。
  const [beforeResult, updateResult] = await env.DB.batch<PrincipalCounters>([
    env.DB.prepare(`SELECT ${countersSql} FROM principals WHERE address = ?`).bind(row.address),
    env.DB
      .prepare(
        `UPDATE principals
            SET gas_spend_nanos = gas_spend_nanos + ${gasSetSql},
                token_spend_nanos = token_spend_nanos + ${tokenSetSql},
                earn_nanos = earn_nanos + ${earnSetSql},
                request_count = request_count + 1
          WHERE address = ?
          RETURNING ${countersSql}`,
      )
      .bind(...params),
  ]);

  const before = beforeResult.results[0];
  if (!before) throw new Error(`账户不存在：${row.address}`);

  const next = updateResult.results[0];
  // 事务里行还在，UPDATE 必然命中；真没命中就只有「这一行没写成」一种解释：一纳也不记。
  if (!next) {
    const spend = totalSpendNanos(before);
    return {
      collected: false,
      rowsWritten: 0,
      gasBilledNanos: 0,
      tokenBilledNanos: 0,
      balanceNanos: availableNanos(before),
      spendBeforeNanos: spend,
      spendAfterNanos: spend,
      earnBeforeNanos: 0,
      earnAfterNanos: 0,
    };
  }

  // 实扣额 = 「同事务读到的」与「RETURNING 回来的」之差：截断与先 Gas 后 Token 已经在 SQL 里
  // 算过一遍，这里只读差额，不在 JS 里再造第二份真值。
  const gasBilled = next.gas_spend_nanos - before.gas_spend_nanos;
  const tokenBilled = next.token_spend_nanos - before.token_spend_nanos;
  let rowsWritten = updateResult.meta?.rows_written ?? 0;

  // 跨用户 Token 价值转移：只有实际从消费方扣到的那部分才转给上游提供方，保证全站价值守恒。
  // 自转自的那一半已经在上面的 UPDATE 里加回同一账户，这里只读出来记进收入链。
  let earnBefore = 0;
  let earnAfter = 0;
  if (isExternal && tokenBilled > 0 && row.providerUser) {
    const credited = await env.DB.prepare(
      `UPDATE principals
          SET earn_nanos = earn_nanos + ?,
              external_earn_count = external_earn_count + 1
        WHERE address = ?
        RETURNING earn_nanos`,
    )
      .bind(tokenBilled, row.providerUser)
      .all<{ earn_nanos: number }>();
    rowsWritten += credited.meta?.rows_written ?? 0;
    const credit = credited.results[0];
    if (credit) {
      earnAfter = credit.earn_nanos;
      earnBefore = credit.earn_nanos - tokenBilled;
    }
  } else if (tokenBilled > 0) {
    earnAfter = next.earn_nanos;
    earnBefore = next.earn_nanos - tokenBilled;
  }

  // 消费者预算累计：实收（Gas + Token）计进这把钥匙的 spent_nanos。
  // 按主键更新、spent_nanos 不在任何二级索引里 = 严格 1 行写；没设预算的钥匙一次都不执行。
  const billedTotal = gasBilled + tokenBilled;
  if (trackConsumerBudget && billedTotal > 0) {
    const spent = await env.DB.prepare(
      'UPDATE consumers SET spent_nanos = spent_nanos + ? WHERE id = ?',
    )
      .bind(billedTotal, row.consumerId)
      .run();
    rowsWritten += spent.meta?.rows_written ?? 0;
  }

  return {
    collected: true,
    rowsWritten,
    gasBilledNanos: gasBilled,
    tokenBilledNanos: tokenBilled,
    balanceNanos: availableNanos(next),
    spendBeforeNanos: totalSpendNanos(before),
    spendAfterNanos: totalSpendNanos(next),
    earnBeforeNanos: earnBefore,
    earnAfterNanos: earnAfter,
  };
}

/**
 * 结算第二段：把这一次调用写成 `requests` 那一行，并把 `unbilled` 按真实差价补齐。
 *
 * 这一行是整条结算路上唯一按结构算行数的地方——它携带的正是这次 Gas，先有价才能写、
 * 先写才有价。结构是 WITHOUT ROWID 聚簇表（主键 (address, id)）且线上 0 条二级索引，
 * 所以恒为 1 行；写完之后拿 `meta.rows_written` 核对，哪天给这张表加了索引，这里会立刻
 * 报 `d1_settle_write_drift`，而不是默默少收。
 */
export async function writeSettlement(env: Env, row: RequestRecord, charge: SettlementCharge): Promise<Settled> {
  const tokenDue = row.providerUser ? row.tokenNanos : 0;
  const billed = charge.gasBilledNanos + charge.tokenBilledNanos;
  // 冻结出来的价减去真正扣到的，就是这一次没扣满的部分；扣满了就是 0。
  const unbilled = Math.max(row.gasFeeNanos + tokenDue - billed, 0);
  const settledRow: RequestRecord = { ...row, tokenNanos: tokenDue, feeNanos: billed, unbilledNanos: unbilled };
  const result = await requestInsert(env, settledRow, charge).run();
  const written = result.meta?.rows_written ?? 0;
  if (written !== D1_SETTLE_WRITES.request) {
    logError('d1_settle_write_drift', new Error(`requests 单行插入实际写了 ${written} 行`), {
      request_id: row.requestId,
      rows_written: written,
      expected: D1_SETTLE_WRITES.request,
    });
  }
  writeRequestPoint(env.AE, settledRow, charge);
  return {
    billedNanos: billed,
    gasBilledNanos: charge.gasBilledNanos,
    tokenBilledNanos: charge.tokenBilledNanos,
    unbilledNanos: unbilled,
    balanceNanos: charge.balanceNanos,
  };
}

type SettlementTrail = {
  gasBilledNanos: number;
  tokenBilledNanos: number;
  spendBeforeNanos: number;
  spendAfterNanos: number;
  earnBeforeNanos: number;
  earnAfterNanos: number;
};

function requestInsert(env: Env, row: RequestRecord, trail: SettlementTrail) {
  return env.DB.prepare(
    `INSERT INTO requests
       (id, address, provider_id, provider_user, consumer_id, consumer_user, base_url, model, status, status_code, latency_ms,
        input_tokens, cached_tokens, output_tokens, audio_ms, audio_characters,
        image_count, image_pixels,
        gas_fee_nanos, gas_billed_nanos, token_nanos, token_billed_nanos, fee_nanos, unbilled_nanos,
        price_rate_bps,
        spend_before_nanos, spend_after_nanos, earn_before_nanos, earn_after_nanos, first_token_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    row.requestId,
    row.address,
    row.providerId,
    row.providerUser,
    row.consumerId,
    row.consumerUser,
    row.baseUrl,
    row.model,
    row.status,
    row.statusCode,
    row.latencyMs,
    row.inputTokens,
    row.cachedTokens,
    row.outputTokens,
    row.audioMs,
    row.audioCharacters,
    row.imageCount,
    row.imagePixels,
    row.gasFeeNanos,
    trail.gasBilledNanos,
    row.tokenNanos,
    trail.tokenBilledNanos,
    row.feeNanos,
    row.unbilledNanos,
    row.priceRateBps,
    trail.spendBeforeNanos,
    trail.spendAfterNanos,
    trail.earnBeforeNanos,
    trail.earnAfterNanos,
    row.firstTokenMs,
    row.at,
  );
}


/* ── 异步视频任务最小路由账表（video_jobs，严格 ZDR） ──────────────────── */

export type VideoJobRow = {
  address: string;
  job_id: string;
  consumer_id: string;
  provider_id: string;
  provider_user: string;
  protocol: Protocol;
  via: 'owned' | 'public';
  listing_rate_bps: number | null;
  model: string;
  upstream_job_id: string;
  resolution: VideoResolution;
  aspect_ratio: string | null;
  duration_seconds: number;
  input_video_seconds: number;
  billable_seconds: number;
  generate_audio: number;
  status: VideoJobStatus;
  settled: number;
  created_at: number;
  updated_at: number;
};

export type NewVideoJob = Omit<VideoJobRow, 'settled'>;

/** 写入一条新提交的异步视频任务句柄（WITHOUT ROWID 聚簇表，1 行写）。 */
export async function createVideoJob(env: Env, job: NewVideoJob, gas?: GasMeter): Promise<void> {
  const res = await env.DB.prepare(
    `INSERT INTO video_jobs (
       address, job_id, consumer_id, provider_id, provider_user, protocol, via,
       listing_rate_bps, model, upstream_job_id, resolution, aspect_ratio,
       duration_seconds, input_video_seconds, billable_seconds, generate_audio, status, settled,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  )
    .bind(
      job.address,
      job.job_id,
      job.consumer_id,
      job.provider_id,
      job.provider_user,
      job.protocol,
      job.via,
      job.listing_rate_bps,
      job.model,
      job.upstream_job_id,
      job.resolution,
      job.aspect_ratio,
      job.duration_seconds,
      job.input_video_seconds,
      job.billable_seconds,
      job.generate_audio,
      job.status,
      job.created_at,
      job.updated_at,
    )
    .run();
  gas?.report(res.meta);
}

/** 按调用方地址 + 任务 ID 精确查询任务句柄（隔离账户，绝不跨户越权轮询）。 */
export async function findVideoJob(
  env: Env,
  address: string,
  jobId: string,
  gas?: GasMeter,
): Promise<VideoJobRow | null> {
  const { results, meta } = await env.DB.prepare(
    `SELECT address, job_id, consumer_id, provider_id, provider_user, protocol, via,
            listing_rate_bps, model, upstream_job_id, resolution, aspect_ratio,
            duration_seconds, input_video_seconds, billable_seconds, generate_audio, status, settled,
            created_at, updated_at
       FROM video_jobs
      WHERE address = ? AND job_id = ?`,
  )
    .bind(address, jobId)
    .all<VideoJobRow>();
  gas?.report(meta);
  return results[0] ?? null;
}

/** 按主键读取上游记录（供异步任务轮询定向回原上游，允许命中公共池/市场卖方上游）。 */
export async function findProviderById(
  env: Env,
  providerId: string,
  gas?: GasMeter,
): Promise<ProviderRow | null> {
  const { results, meta } = await env.DB.prepare(
    `SELECT p.*, ${PROVIDER_PROXY_SELECT}
       FROM providers p
       LEFT JOIN upstream_proxies up ON up.id = p.proxy_id
      WHERE p.id = ? AND p.revoked_at IS NULL`,
  )
    .bind(providerId)
    .all<ProviderRow>();
  gas?.report(meta);
  return results[0] ?? null;
}

/** 更新非结算状态推进（如 pending → in_progress，或失败/取消/过期终态）。 */
export async function updateVideoJobStatus(
  env: Env,
  address: string,
  jobId: string,
  status: Exclude<VideoJobStatus, 'completed'>,
  updatedAt: number,
  gas?: GasMeter,
): Promise<void> {
  const res = await env.DB.prepare(
    `UPDATE video_jobs SET status = ?, updated_at = ?
      WHERE address = ? AND job_id = ? AND settled = 0`,
  )
    .bind(status, updatedAt, address, jobId)
    .run();
  gas?.report(res.meta);
}

/**
 * 原子抢占终态视频费结算权（并发轮询幂等保护）：
 * 只有第一个把 `settled` 从 0 翻成 1 的轮询请求返回 `true`，才真正扣除视频生成费用；
 * 后续重复或并发轮询均返回 `false`（只收轮询 Gas，绝不重复扣视频费）。
 */
export async function claimVideoJobSettlement(
  env: Env,
  address: string,
  jobId: string,
  updatedAt: number,
  gas?: GasMeter,
): Promise<boolean> {
  const res = await env.DB.prepare(
    `UPDATE video_jobs SET status = 'completed', settled = 1, updated_at = ?
      WHERE address = ? AND job_id = ? AND settled = 0`,
  )
    .bind(updatedAt, address, jobId)
    .run();
  gas?.report(res.meta);
  return (res.meta.changes ?? 0) === 1;
}

/** 全站启用上游的去重模型聚合摘要（零隐私字段：不含账户地址、上游 ID、备注或基址）。 */
export type ActiveModelSummary = {
  model: string;
  provider_count: number;
  public_count: number;
  protocols: string[];
};

/**
 * 汇总全站启用且未撤销上游中出现过的全部去重模型名。
 *
 * 供配置缺失巡检（`GET /api/v1/config-gaps`）识别「已被接入但尚缺目录资料或官方价而无法上架」
 * 的模型：只返回按模型名聚合的计数与协议集合，绝不读取或暴露任何账户、上游 ID、备注或密钥。
 */
export async function listActiveModelSummaries(env: Env): Promise<ActiveModelSummary[]> {
  const { results } = await env.DB.prepare(
    `SELECT m.model AS model,
            COUNT(DISTINCT m.provider_id) AS provider_count,
            COALESCE(SUM(CASE WHEN m.is_public = 1 THEN 1 ELSE 0 END), 0) AS public_count,
            GROUP_CONCAT(DISTINCT p.protocol) AS protocols
       FROM provider_models m
       JOIN providers p ON p.id = m.provider_id
      WHERE p.revoked_at IS NULL AND p.enabled = 1
      GROUP BY m.model
      ORDER BY m.model ASC`,
  ).all<{
    model: string;
    provider_count: number;
    public_count: number;
    protocols: string | null;
  }>();
  return results.map((row) => ({
    model: row.model,
    provider_count: Number(row.provider_count) || 0,
    public_count: Number(row.public_count) || 0,
    protocols: (row.protocols ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .sort(),
  }));
}
