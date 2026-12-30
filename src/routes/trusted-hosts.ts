import { Hono } from 'hono';
import type { Env } from '../env';
import type { Identity } from '../auth';
import { normalizeTrustedHost } from '../base-urls';
import { OFFICIAL_HOSTS } from '../host-catalog';
import { fail } from '../http';
import { nowSeconds } from '../ids';
import {
  addTrustedHost,
  getTrustOfficialHosts,
  listTrustedHosts,
  removeTrustedHost,
  setTrustOfficialHosts,
} from '../store';

/**
 * 用户级信任主机策略与白名单（`/api/v1/trusted-hosts`，仅认 Ed25519 签名）。
 *
 * - 自己添加的上游默认受信任；
 * - 账户默认开启 `trust_official_hosts = true`，自动信任 `catalog/hosts.json` 中全部
 *   `category = 'official'` 的官方直连上游主机；
 * - 第三方中转站 / 未登记主机须显式加入白名单（`POST /api/v1/trusted-hosts`）才参与路由与目录；
 * - 随时可通过 `PATCH /api/v1/trusted-hosts` 关闭 `trust_official_hosts` 退回纯手动白名单。
 */
export const trustedHostRoutes = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();

trustedHostRoutes.get('/', async (c) => {
  const address = c.get('principal').address;
  const [trustOfficialHosts, items] = await Promise.all([
    getTrustOfficialHosts(c.env, address),
    listTrustedHosts(c.env, address),
  ]);
  return c.json({
    trust_official_hosts: trustOfficialHosts,
    official_hosts: [...OFFICIAL_HOSTS],
    items,
  });
});

trustedHostRoutes.patch('/', async (c) => {
  let body: { trust_official_hosts?: unknown };
  try {
    body = await c.req.json<{ trust_official_hosts?: unknown }>();
  } catch {
    fail(400, 'invalid_json', '请求体必须是 JSON 对象');
  }
  if (typeof body.trust_official_hosts !== 'boolean') {
    fail(400, 'policy_invalid', 'trust_official_hosts 必须是布尔值');
  }
  const address = c.get('principal').address;
  const enabled = await setTrustOfficialHosts(c.env, address, body.trust_official_hosts, nowSeconds());
  return c.json({
    trust_official_hosts: enabled,
    official_hosts: [...OFFICIAL_HOSTS],
  });
});

trustedHostRoutes.post('/', async (c) => {
  const body = await c.req.json<{ host?: string }>();
  const host = normalizeTrustedHost(body.host ?? '');
  if (!host) {
    fail(400, 'host_invalid', '请填写有效的主机名（例如 api.openai.com）或完整 base_url');
  }
  const address = c.get('principal').address;
  const item = await addTrustedHost(c.env, address, host, nowSeconds());
  return c.json(item, 201);
});

trustedHostRoutes.delete('/:host', async (c) => {
  const raw = decodeURIComponent(c.req.param('host'));
  const host = normalizeTrustedHost(raw);
  if (!host) {
    fail(400, 'host_invalid', '主机名格式无效');
  }
  const address = c.get('principal').address;
  const deleted = await removeTrustedHost(c.env, address, host);
  return c.json({ host, deleted });
});
