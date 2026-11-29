import { Hono } from 'hono';
import type { Env } from '../env';
import type { Identity } from '../auth';
import { normalizeTrustedHost } from '../base-urls';
import { fail } from '../http';
import { nowSeconds } from '../ids';
import { addTrustedHost, listTrustedHosts, removeTrustedHost } from '../store';

/**
 * 用户级信任主机白名单（`/api/v1/trusted-hosts`，仅认 Ed25519 签名）。
 *
 * 自己添加的上游默认受信任；公共池里的他人上游仅在主机名命中此白名单时才参与选址与模型目录。
 */
export const trustedHostRoutes = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();

trustedHostRoutes.get('/', async (c) => {
  const address = c.get('principal').address;
  return c.json({ items: await listTrustedHosts(c.env, address) });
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
