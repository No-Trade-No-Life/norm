import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';

import type { Identity } from '../src/auth';
import {
  DEFAULT_PROXY_COOLDOWN_SECONDS,
  summarizeProxyError,
  tripProxyDecision,
  tripTransportDecision,
} from '../src/circuit';
import type { Env } from '../src/env';
import { HttpError } from '../src/http';
import { probeProviderBalance } from '../src/balance';
import { probeProviderModels } from '../src/models';
import { parseProxyUrl, readResponse } from '../src/proxy';
import { providerRoutes } from '../src/routes/providers';
import { proxyRoutes } from '../src/routes/proxies';
import { sealProviderKey, unsealProviderKey } from '../src/seal';
import { findProvider, listProviders, recordProviderProxyStatus, tripProviderCooldown } from '../src/store';
import {
  ProxyTunnelError,
  fetchViaProxy,
  isProxyTunnelError,
  openProxyConnectTunnel,
  prependSocketReadable,
  probeProxyTarget,
  type ProxyDialer,
} from '../src/tunnel';

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));
const MASTER_KEY = Buffer.alloc(32, 9).toString('base64');
const ME = 'proxy-owner-addr';
const OTHER = 'proxy-other-addr';
const encoder = new TextEncoder();

function createMockSocket({
  chunks = [],
  openError,
  neverOpen = false,
  writeError,
  readError,
  onWrite,
}: {
  chunks?: Uint8Array[];
  openError?: Error;
  neverOpen?: boolean;
  writeError?: Error;
  readError?: Error;
  onWrite?: (bytes: Uint8Array) => void;
} = {}): Socket {
  let closedResolve: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    closedResolve = resolve;
  });
  let idx = 0;
  const readable = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (readError) {
        controller.error(readError);
        return;
      }
      if (idx < chunks.length) {
        controller.enqueue(chunks[idx++]);
      } else {
        controller.close();
      }
    },
  });
  const writable = new WritableStream<Uint8Array>({
    async write(chunk) {
      if (writeError) throw writeError;
      onWrite?.(chunk);
    },
  });
  const opened: Promise<SocketInfo> = neverOpen
    ? new Promise<SocketInfo>(() => {})
    : openError
      ? Promise.reject(openError)
      : Promise.resolve({ remoteAddress: '127.0.0.1:8888', localAddress: '127.0.0.1:50000' });
  opened.catch(() => {});

  return {
    readable,
    writable,
    opened,
    closed,
    upgraded: false,
    secureTransport: 'off',
    close: async () => {
      closedResolve();
    },
    startTls: () => {
      throw new Error('startTls not supported in mock');
    },
  };
}

function openD1(): { db: DatabaseSync; env: Env } {
  const db = new DatabaseSync(':memory:');
  const files = readdirSync(MIGRATIONS)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  db.prepare('INSERT INTO principals (address, created_at) VALUES (?, 1), (?, 1)').run(ME, OTHER);
  const makeStmt = (sql: string, params: unknown[] = []) => {
    const stmt = {
      bind: (...next: unknown[]) => makeStmt(sql, next),
      first: async <T,>() => {
        const row = db.prepare(sql).get(...(params as string[])) as T | undefined;
        return row ?? null;
      },
      all: async <T,>() => {
        const results = db.prepare(sql).all(...(params as string[])) as T[];
        return { results };
      },
      run: async () => {
        const info = db.prepare(sql).run(...(params as string[]));
        const changes = Number(info.changes ?? 0);
        return { success: true, meta: { changes, rows_written: changes } };
      },
    };
    return stmt;
  };
  const fakeDb = {
    prepare: (sql: string) => makeStmt(sql),
    batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())),
  } as unknown as D1Database;
  const env = {
    DB: fakeDb,
    NORM_MASTER_KEY: MASTER_KEY,
  } as unknown as Env;
  return { db, env };
}

function makeProviderApp(address: string = ME) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();
  app.use('*', async (c, next) => {
    c.set('principal', { address, opened: false });
    await next();
  });
  app.route('/providers', providerRoutes);
  app.route('/proxies', proxyRoutes);
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ error: error.code, message: error.message }, error.status as 400, error.headers);
    }
    throw error;
  });
  return app;
}

describe('openProxyConnectTunnel 与 probeProxyTarget：分阶段代理错误归因', () => {
  const httpProxy = parseProxyUrl('http://proxy.example.com:8888')!;
  const authedProxy = parseProxyUrl('http://alice:secret@proxy.example.com:8888')!;
  const httpsProxy = parseProxyUrl('https://proxy.example.com:8443')!;
  const target = { host: 'api.openai.com', port: 443 };

  it('阶段 1：代理 TCP / 外层 TLS 连接失败归因到 connect 阶段', async () => {
    const dialFail: ProxyDialer = () => createMockSocket({ openError: new Error('ECONNREFUSED') });

    const resHttp = await probeProxyTarget({ proxy: httpProxy, target, dial: dialFail });
    expect(resHttp.ok).toBe(false);
    expect(resHttp.stage).toBe('connect');
    expect(resHttp.status_code).toBeNull();
    expect(resHttp.error).toContain('无法连接到代理服务器');
    expect(resHttp.error).toContain('ECONNREFUSED');

    const resHttps = await probeProxyTarget({ proxy: httpsProxy, target, dial: dialFail });
    expect(resHttps.ok).toBe(false);
    expect(resHttps.stage).toBe('connect');
    expect(resHttps.error).toContain('HTTPS 代理');
  });

  it('阶段 1：代理建连超时归因到 timeout 阶段', async () => {
    const dialHang: ProxyDialer = () => createMockSocket({ neverOpen: true });
    const res = await probeProxyTarget({ proxy: httpProxy, target, timeoutMs: 30, dial: dialHang });
    expect(res.ok).toBe(false);
    expect(res.stage).toBe('timeout');
    expect(res.error).toContain('超时');
  });

  it('阶段 2：代理在 CONNECT 阶段直接 EOF 或返回非 HTTP 响应归因到 handshake 阶段', async () => {
    const dialEof: ProxyDialer = () => createMockSocket({ chunks: [] });
    const resEof = await probeProxyTarget({ proxy: httpProxy, target, dial: dialEof });
    expect(resEof.ok).toBe(false);
    expect(resEof.stage).toBe('handshake');
    expect(resEof.error).toContain('断开了连接');

    const dialSocks: ProxyDialer = () =>
      createMockSocket({ chunks: [encoder.encode('\x05\x00NOT_HTTP\r\n\r\n')] });
    const resSocks = await probeProxyTarget({ proxy: httpProxy, target, dial: dialSocks });
    expect(resSocks.ok).toBe(false);
    expect(resSocks.stage).toBe('handshake');
    expect(resSocks.error).toContain('不是合法 HTTP 响应');
  });

  it('阶段 2：401 与 407（区分是否已带凭据）归因到 auth 阶段', async () => {
    const dial407: ProxyDialer = () =>
      createMockSocket({
        chunks: [encoder.encode('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')],
      });
    const noCred = await probeProxyTarget({ proxy: httpProxy, target, dial: dial407 });
    expect(noCred.ok).toBe(false);
    expect(noCred.stage).toBe('auth');
    expect(noCred.status_code).toBe(407);
    expect(noCred.error).toContain('没有带用户名与密码');

    const badCred = await probeProxyTarget({ proxy: authedProxy, target, dial: dial407 });
    expect(badCred.ok).toBe(false);
    expect(badCred.stage).toBe('auth');
    expect(badCred.status_code).toBe(407);
    expect(badCred.error).toContain('用户名或密码不对');

    const dial401: ProxyDialer = () =>
      createMockSocket({ chunks: [encoder.encode('HTTP/1.1 401 Unauthorized\r\n\r\n')] });
    const res401 = await probeProxyTarget({ proxy: authedProxy, target, dial: dial401 });
    expect(res401.ok).toBe(false);
    expect(res401.stage).toBe('auth');
    expect(res401.status_code).toBe(401);
    expect(res401.error).toContain('代理拒绝了凭据');
  });

  it('阶段 2：403 与 502/503 归因到 refused 阶段并附带针对性说明', async () => {
    const dial403: ProxyDialer = () =>
      createMockSocket({ chunks: [encoder.encode('HTTP/1.1 403 Forbidden\r\n\r\n')] });
    const res403 = await probeProxyTarget({ proxy: httpProxy, target, dial: dial403 });
    expect(res403.ok).toBe(false);
    expect(res403.stage).toBe('refused');
    expect(res403.status_code).toBe(403);
    expect(res403.error).toContain('规则禁止');

    const dial502: ProxyDialer = () =>
      createMockSocket({ chunks: [encoder.encode('HTTP/1.1 502 Bad Gateway\r\n\r\n')] });
    const res502 = await probeProxyTarget({ proxy: httpProxy, target, dial: dial502 });
    expect(res502.ok).toBe(false);
    expect(res502.stage).toBe('refused');
    expect(res502.status_code).toBe(502);
    expect(res502.error).toContain('无法连通目标上游');
  });

  it('CONNECT 200 成功返回 ok，并保留握手后多读的 leftover 字节', async () => {
    let sent = '';
    const dialOk: ProxyDialer = () =>
      createMockSocket({
        chunks: [
          encoder.encode('HTTP/1.1 200 Connection Established\r\n\r\nLEFT'),
          encoder.encode('_REST'),
        ],
        onWrite: (bytes) => {
          sent += new TextDecoder().decode(bytes);
        },
      });
    const tunnel = await openProxyConnectTunnel({ proxy: authedProxy, target, dial: dialOk });
    expect(tunnel.statusCode).toBe(200);
    expect(sent).toContain('CONNECT api.openai.com:443 HTTP/1.1');
    expect(sent).toContain('Proxy-Authorization: Basic ');

    const wrapped = prependSocketReadable(tunnel.socket, tunnel.leftover);
    const reader = wrapped.readable.getReader();
    let out = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      out += new TextDecoder().decode(value);
    }
    expect(out).toBe('LEFT_REST');
  });
});

describe('fetchViaProxy 明文 HTTP 代理故障拦截与 readResponse 增强', () => {
  const authedProxy = parseProxyUrl('http://alice:bad@proxy.example.com:8888')!;

  it('明文 HTTP 代理返回 407 时抛出 ProxyTunnelError(auth, 407)，不伪装成上游响应', async () => {
    const dial407: ProxyDialer = () =>
      createMockSocket({
        chunks: [
          encoder.encode(
            'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 4\r\n\r\nfail',
          ),
        ],
      });
    try {
      await fetchViaProxy({
        proxy: authedProxy,
        url: 'http://upstream.example.com/v1/models',
        init: { method: 'GET', headers: {} },
        dial: dial407,
      });
      expect.unreachable('should have thrown ProxyTunnelError');
    } catch (error) {
      expect(isProxyTunnelError(error)).toBe(true);
      if (isProxyTunnelError(error)) {
        expect(error.stage).toBe('auth');
        expect(error.statusCode).toBe(407);
      }
    }
  });

  it('readResponse 正确跳过 100 Continue 并按 Content-Length 截断响应体', async () => {
    const chunks = [
      encoder.encode('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhelloTRAILING'),
    ];
    let i = 0;
    const response = await readResponse({
      read: async () => (i < chunks.length ? chunks[i++] : undefined),
      write: async () => {},
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hello');
  });
});

describe('独立上游代理节点表、熔断联动、隐私隔离与管理面 API', () => {
  it('tripTransportDecision 区分代理错误与普通网络错误，并联动 upstream_proxies 持久化与多上游一键恢复', async () => {
    const { db, env } = openD1();
    const now = 1_765_000_000;
    const sealedProxy = await sealProviderKey({
      env,
      address: ME,
      providerId: 'px_1',
      providerKey: 'http://user:pass@proxy.example.com:8888',
    });
    db.prepare(
      `INSERT INTO upstream_proxies
        (id, address, label, sealed_url, proxy_hint, created_at, updated_at)
       VALUES ('px_1', ?, 'Tokyo Proxy', ?, 'http://***@proxy.example.com:8888', ?, ?)`,
    ).run(ME, sealedProxy, now, now);
    db.prepare(
      `INSERT INTO providers
        (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at, proxy_id)
       VALUES
        ('prv_1', ?, 'My Proxy Provider 1', 'https://api.openai.com/v1', 'sk-1…2345', 'sealed', 'aes-256-gcm+worker-secret', 'openai-chat', 1, ?, 'px_1'),
        ('prv_2', ?, 'My Proxy Provider 2', 'https://api.deepseek.com', 'sk-2…6789', 'sealed', 'aes-256-gcm+worker-secret', 'deepseek', 1, ?, 'px_1')`,
    ).run(ME, now, ME, now);

    const proxyErr = new ProxyTunnelError('connect', '无法连接到代理服务器：ECONNREFUSED');
    const decision = tripTransportDecision(proxyErr, now);
    expect(decision.isProxy).toBe(true);
    expect(decision.errorCode).toBe('provider_proxy_unreachable');
    expect(decision.proxyStage).toBe('connect');
    expect(decision.decision.kind).toBe('proxy');
    expect(decision.decision.cooldownSeconds).toBe(DEFAULT_PROXY_COOLDOWN_SECONDS);
    expect(decision.decision.reason).toContain('502 proxy_error:');

    // 两条共享同一代理的上游均因代理故障熔断，同时把节点状态写入 upstream_proxies
    await tripProviderCooldown(
      env,
      'prv_1',
      decision.decision.cooldownUntil,
      decision.decision.reason,
      decision.proxyFailure,
    );
    await tripProviderCooldown(
      env,
      'prv_2',
      decision.decision.cooldownUntil,
      decision.decision.reason,
      decision.proxyFailure,
    );

    const proxyAfterErr = db
      .prepare('SELECT status, error, checked_at FROM upstream_proxies WHERE id = ?')
      .get('px_1') as { status: string; error: string; checked_at: number };
    expect(proxyAfterErr.status).toBe('error');
    expect(proxyAfterErr.error).toContain('ECONNREFUSED');
    expect(proxyAfterErr.checked_at).toBe(now);

    // 经 findProvider 投影出来的两条上游均实时看到该代理节点的红标
    const p1 = await findProvider(env, ME, 'prv_1');
    const p2 = await findProvider(env, ME, 'prv_2');
    expect(p1?.proxy_id).toBe('px_1');
    expect(p1?.proxy_label).toBe('Tokyo Proxy');
    expect(p1?.proxy_status).toBe('error');
    expect(p2?.proxy_status).toBe('error');

    // 恢复正常且 clearProxyCooldown=true 时，清掉节点红标并一次性解除所有共享该节点的代理熔断
    await recordProviderProxyStatus(env, 'prv_1', 'ok', null, now + 10, {
      clearProxyCooldown: true,
      exit: {
        ip: '203.0.113.8',
        country_code: 'SG',
        country: 'Singapore',
        region: null,
        city: 'Singapore',
        asn: 'AS13335',
        org: 'Cloudflare',
        usage_type: 'hosting',
        native_type: 'broadcast',
        purity_score: 72,
        ai_score: 80,
        flags: {
          is_datacenter: true,
          is_proxy: false,
          is_vpn: false,
          is_tor: false,
          is_mobile: false,
          is_relay: false,
        },
        source: 'ipure',
        report_url: 'https://ipure.dev/ip/203.0.113.8',
      },
    });
    const proxyAfterOk = db
      .prepare('SELECT status, error, checked_at, exit_ip FROM upstream_proxies WHERE id = ?')
      .get('px_1') as { status: string; error: string | null; checked_at: number; exit_ip: string | null };
    expect(proxyAfterOk).toEqual({
      status: 'ok',
      error: null,
      checked_at: now + 10,
      exit_ip: '203.0.113.8',
    });
    const cooldowns = db
      .prepare('SELECT id, cooldown_until, cooldown_reason FROM providers WHERE proxy_id = ? ORDER BY id')
      .all('px_1') as Array<{ id: string; cooldown_until: number | null; cooldown_reason: string | null }>;
    expect(cooldowns).toEqual([
      { id: 'prv_1', cooldown_until: null, cooldown_reason: null },
      { id: 'prv_2', cooldown_until: null, cooldown_reason: null },
    ]);

    // 非代理熔断（例如 429 限额）不会被代理检查通过误清除
    db.prepare('UPDATE providers SET cooldown_until = ?, cooldown_reason = ? WHERE id = ?').run(
      now + 3600,
      '429 Weekly usage limit reached',
      'prv_1',
    );
    await recordProviderProxyStatus(env, 'prv_1', 'ok', null, now + 20, { clearProxyCooldown: true });
    const rowKeep429 = db
      .prepare('SELECT cooldown_until, cooldown_reason FROM providers WHERE id = ?')
      .get('prv_1') as { cooldown_until: number; cooldown_reason: string };
    expect(rowKeep429.cooldown_until).toBe(now + 3600);
    expect(rowKeep429.cooldown_reason).toBe('429 Weekly usage limit reached');

    // 普通网络错不走 proxy 分支
    const plain = tripTransportDecision(new Error('TLS handshake failed'), now);
    expect(plain.isProxy).toBe(false);
    expect(plain.errorCode).toBe('provider_unreachable');
    expect(plain.proxyFailure).toBeUndefined();
    expect(tripProxyDecision('auth failed', now).kind).toBe('proxy');
    expect(summarizeProxyError('Bearer sk-abcdefghijklmnopqrstuvwxyz123456')).toContain('[redacted]');
  });

  it('listProviders 对他人 / 公共池上游严格隐藏 proxy_id / proxy_label / proxy_hint / proxy_status', async () => {
    const { db, env } = openD1();
    const now = 1_765_000_000;
    db.prepare(
      `INSERT INTO upstream_proxies
        (id, address, label, sealed_url, proxy_hint, status, error, checked_at, exit_ip, exit_meta, created_at, updated_at)
       VALUES ('px_pool', ?, 'Secret Pool Proxy', 'sealed-proxy', 'http://***@secret-proxy:8888', 'error', 'proxy down', ?, '198.51.100.77', ?, ?, ?)`,
    ).run(
      OTHER,
      now,
      JSON.stringify({
        ip: '198.51.100.77',
        country_code: 'JP',
        country: 'Japan',
        region: 'Tokyo',
        city: 'Tokyo',
        asn: 'AS38136',
        org: 'Example ISP',
        usage_type: 'residential',
        native_type: 'native',
        purity_score: 96,
        ai_score: 94,
        flags: {
          is_datacenter: false,
          is_proxy: false,
          is_vpn: false,
          is_tor: false,
          is_mobile: false,
          is_relay: false,
        },
        source: 'ipure',
        report_url: 'https://ipure.dev/ip/198.51.100.77',
      }),
      now,
      now,
    );
    db.prepare(
      `INSERT INTO providers
        (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at, proxy_id)
       VALUES ('prv_pool', ?, 'Pool', 'https://api.openai.com/v1', 'sk-p…1234', 'sealed', 'aes-256-gcm+worker-secret', 'openai-chat', 1, ?, 'px_pool')`,
    ).run(OTHER, now);
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps)
       VALUES ('prv_pool', 'gpt-4o-mini', ?, NULL, 1, 10000)`,
    ).run(now);

    const mineView = await listProviders(env, OTHER);
    expect(mineView[0].proxy_id).toBe('px_pool');
    expect(mineView[0].proxy_label).toBe('Secret Pool Proxy');
    expect(mineView[0].proxy_hint).toBe('http://***@secret-proxy:8888');
    expect(mineView[0].proxy_status).toBe('error');
    expect(mineView[0].proxy_error).toBe('proxy down');
    expect(mineView[0].proxy_exit_ip).toBe('198.51.100.77');
    expect(mineView[0].proxy_exit_intel?.country_code).toBe('JP');
    expect(mineView[0].proxy_exit_intel?.purity_score).toBe(96);

    expect(await listProviders(env, ME)).toEqual([]);
    const outsiderView = await listProviders(env, ME, { includePublic: true });
    expect(outsiderView[0].mine).toBe(false);
    expect(outsiderView[0].proxy_id).toBeNull();
    expect(outsiderView[0].proxy_label).toBeNull();
    expect(outsiderView[0].proxy_hint).toBe('');
    expect(outsiderView[0].proxy_status).toBeNull();
    expect(outsiderView[0].proxy_error).toBeNull();
    expect(outsiderView[0].proxy_checked_at).toBeNull();
    expect(outsiderView[0].proxy_exit_ip).toBeNull();
    expect(outsiderView[0].proxy_exit_intel).toBeNull();
  });

  it('管理面 /api/v1/proxies CRUD、探测、跨用户隔离、上游 proxy_id 链接与删除自动解绑', async () => {
    const { db, env } = openD1();
    const app = makeProviderApp(ME);
    const otherApp = makeProviderApp(OTHER);

    // 1. 保存前测试非法代理地址返 400
    const badRes = await app.request(
      '/proxies/probe',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proxy_url: 'socks5://1.2.3.4:1080' }) },
      env,
    );
    expect(badRes.status).toBe(400);

    // 2. 创建代理节点：不返回密文，脱敏 hint 正确
    const createProxyRes = await app.request(
      '/proxies',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '东京出口',
          proxy_url: 'http://user:pass@127.0.0.1:18888',
        }),
      },
      env,
    );
    expect(createProxyRes.status).toBe(201);
    const createdProxy = (await createProxyRes.json()) as {
      id: string;
      label: string;
      proxy_hint: string;
      providers_count: number;
      sealed_url?: string;
    };
    expect(createdProxy.label).toBe('东京出口');
    expect(createdProxy.proxy_hint).toBe('http://***@127.0.0.1:18888');
    expect(createdProxy.providers_count).toBe(0);
    expect(createdProxy.sealed_url).toBeUndefined();

    // 3. 跨用户隔离：OTHER 无法读取、编辑、探测、删除 ME 的代理，也不能在新建上游时链接 ME 的 proxy_id
    await expect((await otherApp.request('/proxies', {}, env)).json()).resolves.toEqual({ items: [] });
    expect((await otherApp.request(`/proxies/${createdProxy.id}/probe`, { method: 'POST' }, env)).status).toBe(404);
    expect(
      (
        await otherApp.request(
          `/proxies/${createdProxy.id}`,
          { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'hack' }) },
          env,
        )
      ).status,
    ).toBe(404);
    expect((await otherApp.request(`/proxies/${createdProxy.id}`, { method: 'DELETE' }, env)).status).toBe(404);
    const stealLink = await otherApp.request(
      '/providers',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Steal',
          protocol: 'deepseek',
          provider_key: 'sk-other-1234567890',
          proxy_id: createdProxy.id,
        }),
      },
      env,
    );
    expect(stealLink.status).toBe(404);

    // 4. 创建一条直连上游与两条链接到同一代理节点的上游
    const createDirect = await app.request(
      '/providers',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Direct',
          protocol: 'openai-chat',
          base_url: 'https://api.openai.com/v1',
          provider_key: 'sk-direct-1234567890',
        }),
      },
      env,
    );
    expect(createDirect.status).toBe(201);
    const { id: directId } = (await createDirect.json()) as { id: string };

    const directProbe = await app.request(`/providers/${directId}/proxy/probe`, { method: 'POST' }, env);
    expect(directProbe.status).toBe(200);
    expect(await directProbe.json()).toMatchObject({ configured: false, ok: false });

    const createProxied1 = await app.request(
      '/providers',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Proxied 1',
          protocol: 'deepseek',
          provider_key: 'sk-proxied-1234567890',
          proxy_id: createdProxy.id,
        }),
      },
      env,
    );
    expect(createProxied1.status).toBe(201);
    const { id: proxiedId } = (await createProxied1.json()) as { id: string };

    const createProxied2 = await app.request(
      '/providers',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Proxied 2',
          protocol: 'openai-chat',
          base_url: 'https://api.openai.com/v1',
          provider_key: 'sk-proxied-0987654321',
          proxy_id: createdProxy.id,
        }),
      },
      env,
    );
    expect(createProxied2.status).toBe(201);
    const { id: proxiedId2 } = (await createProxied2.json()) as { id: string };

    // GET /proxies 正确统计 providers_count === 2
    const listProxies = (await (await app.request('/proxies', {}, env)).json()) as {
      items: Array<{ id: string; providers_count: number }>;
    };
    expect(listProxies.items).toHaveLength(1);
    expect(listProxies.items[0].providers_count).toBe(2);

    // 5. POST /providers/:id/proxy/probe 归因到 connect 并落库到 upstream_proxies
    const proxyProbe = await app.request(`/providers/${proxiedId}/proxy/probe`, { method: 'POST' }, env);
    expect(proxyProbe.status).toBe(200);
    expect(proxyProbe.headers.get('Cache-Control')).toBe('no-store');
    const proxyBody = (await proxyProbe.json()) as {
      configured: boolean;
      ok: boolean;
      stage: string;
      target: string;
      error: string;
      proxy_id: string;
      proxy_label: string;
    };
    expect(proxyBody.configured).toBe(true);
    expect(proxyBody.ok).toBe(false);
    expect(proxyBody.stage).toBe('connect');
    expect(proxyBody.target).toBe('api.deepseek.com:443');
    expect(proxyBody.proxy_id).toBe(createdProxy.id);
    expect(proxyBody.proxy_label).toBe('东京出口');
    expect(proxyBody.error).toContain('无法连接代理');

    const stored = db
      .prepare('SELECT status, error, checked_at FROM upstream_proxies WHERE id = ?')
      .get(createdProxy.id) as { status: string; error: string; checked_at: number };
    expect(stored.status).toBe('error');
    expect(stored.error).toContain('无法连接代理');
    expect(stored.checked_at).toBeGreaterThan(0);

    // 6. 拉取模型与查询额度在代理不通时均返回 error_source: 'proxy'
    const modelsRes = await app.request(`/providers/${proxiedId}/models/probe`, { method: 'POST' }, env);
    expect(modelsRes.status).toBe(200);
    expect(await modelsRes.json()).toMatchObject({ ok: false, error_source: 'proxy', proxy_stage: 'connect' });

    const balRes = await app.request(`/providers/${proxiedId}/balance`, { method: 'GET' }, env);
    expect(balRes.status).toBe(200);
    expect(await balRes.json()).toMatchObject({ ok: false, error_source: 'proxy', proxy_stage: 'connect' });

    // 验证底层 probeProviderModels / probeProviderBalance 通过 proxy_id AAD 正常解封并归因到 kind === 'proxy'
    const pRow = await findProvider(env, ME, proxiedId);
    expect(pRow).not.toBeNull();
    const mProbe = await probeProviderModels({ env, address: ME, provider: pRow! });
    expect(mProbe.ok).toBe(false);
    if (!mProbe.ok) expect(mProbe.kind).toBe('proxy');
    const bProbe = await probeProviderBalance({ env, address: ME, provider: pRow! });
    expect(bProbe.ok).toBe(false);
    if (!bProbe.ok) expect(bProbe.kind).toBe('proxy');

    // 7. PATCH /proxies/:id 更换连接地址，自动清空节点旧状态并解除全部关联上游的熔断冷却
    const future = Math.floor(Date.now() / 1000) + 600;
    db.prepare('UPDATE upstream_proxies SET exit_ip = ?, exit_meta = ? WHERE id = ?').run(
      '198.51.100.9',
      JSON.stringify({ ip: '198.51.100.9', country_code: 'JP', source: 'cloudflare' }),
      createdProxy.id,
    );
    db.prepare('UPDATE providers SET cooldown_until = ?, cooldown_reason = ? WHERE proxy_id = ?').run(
      future,
      '502 proxy_error: down',
      createdProxy.id,
    );
    const patchProxy = await app.request(
      `/proxies/${createdProxy.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: '新加坡出口',
          proxy_url: 'https://newuser:newpass@sg.proxy.test:8443',
        }),
      },
      env,
    );
    expect(patchProxy.status).toBe(200);
    const proxyAfterPatch = db
      .prepare('SELECT label, proxy_hint, status, error, checked_at, exit_ip, exit_meta FROM upstream_proxies WHERE id = ?')
      .get(createdProxy.id) as Record<string, unknown>;
    expect(proxyAfterPatch).toEqual({
      label: '新加坡出口',
      proxy_hint: 'https://***@sg.proxy.test:8443',
      status: null,
      error: null,
      checked_at: null,
      exit_ip: null,
      exit_meta: null,
    });
    const bothCleared = db
      .prepare('SELECT cooldown_until, cooldown_reason FROM providers WHERE proxy_id = ?')
      .all(createdProxy.id) as Array<{ cooldown_until: number | null; cooldown_reason: string | null }>;
    expect(bothCleared).toEqual([
      { cooldown_until: null, cooldown_reason: null },
      { cooldown_until: null, cooldown_reason: null },
    ]);

    // 8. PATCH /providers/:id 解除单条上游的代理链接，不影响另一条上游与节点本身
    const unlinkOne = await app.request(
      `/providers/${proxiedId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proxy_id: null }),
      },
      env,
    );
    expect(unlinkOne.status).toBe(200);
    expect((await findProvider(env, ME, proxiedId))?.proxy_id).toBeNull();
    expect((await findProvider(env, ME, proxiedId2))?.proxy_id).toBe(createdProxy.id);

    // 9. DELETE /proxies/:id 自动解绑剩余关联上游并解除代理故障熔断
    db.prepare('UPDATE providers SET cooldown_until = ?, cooldown_reason = ? WHERE id = ?').run(
      future,
      '502 proxy_error: down',
      proxiedId2,
    );
    const delRes = await app.request(`/proxies/${createdProxy.id}`, { method: 'DELETE' }, env);
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({
      id: createdProxy.id,
      deleted: true,
      unbound_providers: 1,
    });
    const afterDel = await findProvider(env, ME, proxiedId2);
    expect(afterDel?.proxy_id).toBeNull();
    expect(afterDel?.sealed_proxy).toBe('');
    expect(afterDel?.cooldown_until).toBeNull();
  });

  it('迁移 0052_upstream_proxies.sql 零损迁移存量内联代理并保持 AAD 密文可直接解封', async () => {
    const db = new DatabaseSync(':memory:');
    const files = readdirSync(MIGRATIONS)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    const before0052 = files.filter((f) => f < '0052_');
    const migration0052 = files.find((f) => f.startsWith('0052_'));
    expect(migration0052).toBeDefined();
    for (const file of before0052) {
      db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
    }

    const makeStmt = (sql: string, params: unknown[] = []) => ({
      bind: (...next: unknown[]) => makeStmt(sql, next),
      first: async <T,>() => (db.prepare(sql).get(...(params as string[])) as T | undefined) ?? null,
      all: async <T,>() => ({ results: db.prepare(sql).all(...(params as string[])) as T[] }),
      run: async () => {
        const info = db.prepare(sql).run(...(params as string[]));
        const changes = Number(info.changes ?? 0);
        return { success: true, meta: { changes, rows_written: changes } };
      },
    });
    const env = {
      DB: { prepare: (sql: string) => makeStmt(sql) } as unknown as D1Database,
      NORM_MASTER_KEY: MASTER_KEY,
    } as unknown as Env;

    const now = 1_765_100_000;
    const rawProxyUrl = 'http://legacyUser:legacyPass@legacy.proxy.example:9090';
    const legacySealed = await sealProviderKey({
      env,
      address: ME,
      providerId: 'prv_legacy',
      providerKey: rawProxyUrl,
    });
    db.prepare('INSERT INTO principals (address, created_at) VALUES (?, ?)').run(ME, now);
    db.prepare(
      `INSERT INTO providers
        (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at, sealed_proxy, proxy_hint, proxy_status, proxy_error, proxy_checked_at)
       VALUES
        ('prv_legacy', ?, 'Legacy Proxied', 'https://api.openai.com/v1', 'sk-l…egac', 'sealed', 'aes-256-gcm+worker-secret', 'openai-chat', 1, ?, ?, 'http://***@legacy.proxy.example:9090', 'ok', NULL, ?),
        ('prv_direct', ?, 'Legacy Direct', 'https://api.deepseek.com', 'sk-d…irec', 'sealed', 'aes-256-gcm+worker-secret', 'deepseek', 1, ?, '', '', NULL, NULL, NULL)`,
    ).run(ME, now, legacySealed, now + 5, ME, now);

    // 执行 0052 迁移
    db.exec(readFileSync(join(MIGRATIONS, migration0052!), 'utf8'));

    // providers 不再包含旧 5 列
    const cols = (db.prepare('PRAGMA table_info(providers)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('proxy_id');
    expect(cols).not.toContain('sealed_proxy');
    expect(cols).not.toContain('proxy_hint');
    expect(cols).not.toContain('proxy_status');

    // 顺跑 0052 之后的迁移（例如 0053_proxy_exit_intel.sql），确保与最新读写路径完整对齐
    for (const file of files.filter((f) => f > migration0052!)) {
      db.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
    }

    // 存量上游自动链接到迁移生成的代理节点，且原密文按 proxy_id AAD 逐字节无损解封
    const migrated = await findProvider(env, ME, 'prv_legacy');
    expect(migrated?.proxy_id).toBe('prv_legacy');
    expect(migrated?.proxy_label).toBe('Legacy Proxied');
    expect(migrated?.proxy_hint).toBe('http://***@legacy.proxy.example:9090');
    expect(migrated?.proxy_status).toBe('ok');
    expect(migrated?.proxy_checked_at).toBe(now + 5);

    const decrypted = await unsealProviderKey({
      env,
      address: ME,
      providerId: migrated!.proxy_id!,
      sealed: migrated!.sealed_proxy,
    });
    expect(decrypted).toBe(rawProxyUrl);

    const direct = await findProvider(env, ME, 'prv_direct');
    expect(direct?.proxy_id).toBeNull();
    expect(direct?.sealed_proxy).toBe('');
  });
});
