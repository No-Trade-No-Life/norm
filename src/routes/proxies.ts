import { Hono } from 'hono';
import type { Env } from '../env';
import type { Identity } from '../auth';
import { fail } from '../http';
import { nowSeconds, uuidv4 } from '../ids';
import { isProtocol, protocolFor, type Protocol } from '../protocols';
import { connectTargetOf, parseProxyUrl, proxyHintOf } from '../proxy';
import { summarizeProxyError } from '../circuit';
import { sealProviderKey } from '../seal';
import { probeProxyTarget, probeSavedProxy } from '../tunnel';
import {
  deleteUpstreamProxy,
  findUpstreamProxy,
  insertUpstreamProxy,
  listUpstreamProxies,
  recordUpstreamProxyStatus,
  updateUpstreamProxy,
} from '../store';

type ProxyBody = {
  /** 人看的名字，可选可空：不填或空串存 NULL，前端退回 proxy_hint。 */
  label?: string | null;
  /** 上游代理连接方式：`http://` 或 `https://` 的 `host:port`，可带 `user:pass`。 */
  proxy_url?: string;
};

type ProbeBody = {
  proxy_url?: string;
  target_url?: string;
  base_url?: string;
  protocol?: string;
};

const DEFAULT_PROBE_TARGET = 'https://api.openai.com';

export const proxyRoutes = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();

function labelOf(input: string | null | undefined): string | null {
  const text = (input ?? '').trim();
  return text === '' ? null : text;
}

function resolveProbeTargetUrl(body: { target_url?: string; base_url?: string; protocol?: string }): string {
  const direct = (body.target_url ?? body.base_url ?? '').trim();
  if (direct) return direct;
  if (typeof body.protocol === 'string' && isProtocol(body.protocol)) {
    return protocolFor(body.protocol).base_url ?? DEFAULT_PROBE_TARGET;
  }
  return DEFAULT_PROBE_TARGET;
}

/** 列出当前用户的全部上游代理节点（不返回密文，附带当前未撤销的引用上游数量）。 */
proxyRoutes.get('/', async (c) => {
  const address = c.get('principal').address;
  return c.json({
    items: await listUpstreamProxies(c.env, address),
  });
});

/**
 * 保存前测试一条代理连接方式（只测连通、认证与 CONNECT 握手，不落库、不记录明文）。
 * 可选传入 target_url / base_url / protocol 指定 CONNECT 目标，默认测试 `api.openai.com:443`。
 */
proxyRoutes.post('/probe', async (c) => {
  const body = await c.req.json<ProbeBody>();
  const proxyUrl = (body.proxy_url ?? '').trim();
  const proxy = parseProxyUrl(proxyUrl);
  if (proxy === null) {
    fail(400, 'proxy_url_invalid', 'proxy_url 只能是 http:// 或 https:// 的 host:port，可带 user:pass');
  }
  const targetUrl = resolveProbeTargetUrl(body);
  const connectTarget = connectTargetOf(targetUrl);
  if (connectTarget === null) {
    fail(400, 'base_url_invalid', '目标地址必须是绝对 URL');
  }
  const probe = await probeProxyTarget({ proxy, target: connectTarget, inspectExit: true });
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

/** 新增一条上游代理节点：明文连接地址立即用主密钥 + `address|proxyId` AAD 封装入库。 */
proxyRoutes.post('/', async (c) => {
  const body = await c.req.json<ProxyBody>();
  const proxyUrl = (body.proxy_url ?? '').trim();
  if (parseProxyUrl(proxyUrl) === null) {
    fail(400, 'proxy_url_invalid', 'proxy_url 只能是 http:// 或 https:// 的 host:port，可带 user:pass');
  }
  const address = c.get('principal').address;
  const id = uuidv4();
  const label = labelOf(body.label);
  const now = nowSeconds();
  const sealedUrl = await sealProviderKey({ env: c.env, address, providerId: id, providerKey: proxyUrl });
  const proxyHint = proxyHintOf(proxyUrl);

  await insertUpstreamProxy(c.env, {
    id,
    address,
    label,
    sealedUrl,
    proxyHint,
    createdAt: now,
  });

  return c.json(
    {
      id,
      label,
      proxy_hint: proxyHint,
      status: null,
      error: null,
      checked_at: null,
      exit_ip: null,
      exit_intel: null,
      providers_count: 0,
      created_at: now,
      updated_at: now,
    },
    201,
  );
});

/**
 * 检查一条已保存代理节点的连通性，并将结果落库到 `upstream_proxies`。
 * 若测试通过，同步解除所有链接到该节点且因 `502 proxy_error:` 处于熔断期的上游冷却。
 */
proxyRoutes.post('/:id/probe', async (c) => {
  const address = c.get('principal').address;
  const proxy = await findUpstreamProxy(c.env, address, c.req.param('id'));
  if (!proxy) fail(404, 'proxy_not_found', '上游代理节点不存在');

  let body: { target_url?: string; base_url?: string; protocol?: string } = {};
  const rawBody = await c.req.text();
  if (rawBody.trim() !== '') {
    try {
      body = JSON.parse(rawBody) as { target_url?: string; base_url?: string; protocol?: string };
    } catch {
      fail(400, 'invalid_json', '请求体必须是合法 JSON');
    }
  }
  const targetUrl = resolveProbeTargetUrl(body);
  if (connectTargetOf(targetUrl) === null) {
    fail(400, 'base_url_invalid', '目标地址必须是绝对 URL');
  }

  const checkedAt = nowSeconds();
  const probe = await probeSavedProxy({
    env: c.env,
    address,
    proxyId: proxy.id,
    sealedUrl: proxy.sealed_url,
    targetUrl,
    inspectExit: true,
  });
  await recordUpstreamProxyStatus(
    c.env,
    proxy.id,
    probe.ok ? 'ok' : 'error',
    probe.ok ? null : summarizeProxyError(probe.error ?? '代理不可达'),
    checkedAt,
    {
      clearProxyCooldown: probe.ok,
      ...(probe.ok && probe.exit ? { exit: probe.exit } : {}),
    },
  );

  return c.json(
    {
      id: proxy.id,
      configured: true,
      proxy_hint: proxy.proxy_hint,
      checked_at: checkedAt,
      ...probe,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
});

/** 更新代理节点名称或连接地址；更换连接地址时自动清空旧观测状态并解除全部关联上游的熔断。 */
proxyRoutes.patch('/:id', async (c) => {
  const address = c.get('principal').address;
  const existing = await findUpstreamProxy(c.env, address, c.req.param('id'));
  if (!existing) fail(404, 'proxy_not_found', '上游代理节点不存在');

  const body = await c.req.json<ProxyBody>();
  const label = body.label === undefined ? existing.label : labelOf(body.label);
  const urlChanged = body.proxy_url !== undefined;
  let sealedUrl = existing.sealed_url;
  let proxyHint = existing.proxy_hint;

  if (urlChanged) {
    const nextUrl = (body.proxy_url ?? '').trim();
    if (parseProxyUrl(nextUrl) === null) {
      fail(400, 'proxy_url_invalid', 'proxy_url 只能是 http:// 或 https:// 的 host:port，可带 user:pass');
    }
    sealedUrl = await sealProviderKey({ env: c.env, address, providerId: existing.id, providerKey: nextUrl });
    proxyHint = proxyHintOf(nextUrl);
  }

  const ok = await updateUpstreamProxy(c.env, {
    id: existing.id,
    address,
    label,
    sealedUrl,
    proxyHint,
    urlChanged,
    updatedAt: nowSeconds(),
  });
  if (!ok) fail(404, 'proxy_not_found', '上游代理节点不存在');
  return c.json({ id: existing.id });
});

/** 删除一条上游代理节点，并原子解绑所有链接到它的未撤销上游（恢复直连）；若仍有强制依赖代理的订阅上游则拦截。 */
proxyRoutes.delete('/:id', async (c) => {
  const address = c.get('principal').address;
  const id = c.req.param('id');
  const linked = await c.env.DB.prepare(
    'SELECT protocol FROM providers WHERE proxy_id = ? AND address = ? AND revoked_at IS NULL',
  )
    .bind(id, address)
    .all<{ protocol: string }>();
  const requiredRows = (linked.results ?? []).filter(
    (row) => isProtocol(row.protocol) && protocolFor(row.protocol).requires_proxy === true,
  );
  if (requiredRows.length > 0) {
    const requiredProtocols = [...new Set(requiredRows.map((row) => row.protocol as Protocol))];
    fail(
      409,
      'proxy_required_by_provider',
      `无法删除该代理节点：当前仍有 ${requiredRows.length} 条订阅类上游（${requiredProtocols.join(' / ')}）强制依赖代理。请先将这些上游切换到其他代理节点或撤销后再删除。`,
    );
  }
  const result = await deleteUpstreamProxy(c.env, address, id);
  if (!result.deleted) fail(404, 'proxy_not_found', '上游代理节点不存在');
  return c.json({
    id,
    deleted: true,
    unbound_providers: result.unboundProviders,
  });
});
