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
import { sealProviderKey } from '../src/seal';
import { listProviders, recordProviderProxyStatus, tripProviderCooldown } from '../src/store';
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

describe('熔断联动、D1 代理状态持久化、隐私脱敏与管理面 API', () => {
  it('tripTransportDecision 区分代理错误与普通网络错误，并联动 D1 持久化与恢复', async () => {
    const { db, env } = openD1();
    const now = 1_765_000_000;
    const sealedProxy = await sealProviderKey({
      env,
      address: ME,
      providerId: 'prv_1',
      providerKey: 'http://user:pass@proxy.example.com:8888',
    });
    db.prepare(
      `INSERT INTO providers
        (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at, sealed_proxy, proxy_hint)
       VALUES ('prv_1', ?, 'My Proxy Provider', 'https://api.openai.com/v1', 'sk-1…2345', 'sealed', 'aes-256-gcm+worker-secret', 'openai-chat', 1, ?, ?, 'http://***@proxy.example.com:8888')`,
    ).run(ME, now, sealedProxy);

    const proxyErr = new ProxyTunnelError('connect', '无法连接到代理服务器：ECONNREFUSED');
    const decision = tripTransportDecision(proxyErr, now);
    expect(decision.isProxy).toBe(true);
    expect(decision.errorCode).toBe('provider_proxy_unreachable');
    expect(decision.proxyStage).toBe('connect');
    expect(decision.decision.kind).toBe('proxy');
    expect(decision.decision.cooldownSeconds).toBe(DEFAULT_PROXY_COOLDOWN_SECONDS);
    expect(decision.decision.reason).toContain('502 proxy_error:');

    await tripProviderCooldown(
      env,
      'prv_1',
      decision.decision.cooldownUntil,
      decision.decision.reason,
      decision.proxyFailure,
    );
    const rowAfterErr = db
      .prepare('SELECT cooldown_until, cooldown_reason, proxy_status, proxy_error, proxy_checked_at FROM providers WHERE id = ?')
      .get('prv_1') as {
      cooldown_until: number;
      cooldown_reason: string;
      proxy_status: string;
      proxy_error: string;
      proxy_checked_at: number;
    };
    expect(rowAfterErr.cooldown_until).toBe(now + DEFAULT_PROXY_COOLDOWN_SECONDS);
    expect(rowAfterErr.cooldown_reason).toContain('502 proxy_error:');
    expect(rowAfterErr.proxy_status).toBe('error');
    expect(rowAfterErr.proxy_error).toContain('ECONNREFUSED');
    expect(rowAfterErr.proxy_checked_at).toBe(now);

    // 恢复正常且 clearProxyCooldown=true 时，清掉 proxy_error 熔断与红标
    await recordProviderProxyStatus(env, 'prv_1', 'ok', null, now + 10, { clearProxyCooldown: true });
    const rowAfterOk = db
      .prepare('SELECT cooldown_until, cooldown_reason, proxy_status, proxy_error, proxy_checked_at FROM providers WHERE id = ?')
      .get('prv_1') as {
      cooldown_until: number | null;
      cooldown_reason: string | null;
      proxy_status: string;
      proxy_error: string | null;
      proxy_checked_at: number;
    };
    expect(rowAfterOk).toEqual({
      cooldown_until: null,
      cooldown_reason: null,
      proxy_status: 'ok',
      proxy_error: null,
      proxy_checked_at: now + 10,
    });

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

  it('listProviders 对他人 / 公共池上游严格隐藏 proxy_status / proxy_error / proxy_checked_at', async () => {
    const { db, env } = openD1();
    const now = 1_765_000_000;
    db.prepare(
      `INSERT INTO providers
        (id, address, label, base_url, key_hint, sealed_key, kdf, protocol, enabled, created_at, sealed_proxy, proxy_hint, proxy_status, proxy_error, proxy_checked_at)
       VALUES ('prv_pool', ?, 'Pool', 'https://api.openai.com/v1', 'sk-p…1234', 'sealed', 'aes-256-gcm+worker-secret', 'openai-chat', 1, ?, 'sealed-proxy', 'http://***@secret-proxy:8888', 'error', 'proxy down', ?)`,
    ).run(OTHER, now, now);
    db.prepare(
      `INSERT INTO provider_models (provider_id, model, fetched_at, modalities, is_public, price_rate_bps)
       VALUES ('prv_pool', 'gpt-4o-mini', ?, NULL, 1, 10000)`,
    ).run(now);

    const mineView = await listProviders(env, OTHER);
    expect(mineView[0].proxy_hint).toBe('http://***@secret-proxy:8888');
    expect(mineView[0].proxy_status).toBe('error');
    expect(mineView[0].proxy_error).toBe('proxy down');

    expect(await listProviders(env, ME)).toEqual([]);
    const outsiderView = await listProviders(env, ME, { includePublic: true });
    expect(outsiderView[0].mine).toBe(false);
    expect(outsiderView[0].proxy_hint).toBe('');
    expect(outsiderView[0].proxy_status).toBeNull();
    expect(outsiderView[0].proxy_error).toBeNull();
    expect(outsiderView[0].proxy_checked_at).toBeNull();
  });

  it('管理面 POST /proxy/probe、POST /:id/proxy/probe 与 PATCH /:id 换代理自动清除状态与熔断', async () => {
    const { db, env } = openD1();
    const app = makeProviderApp(ME);

    // 1. 保存前测试非法代理地址返 400
    const badRes = await app.request(
      '/providers/proxy/probe',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ proxy_url: 'socks5://1.2.3.4:1080' }) },
      env,
    );
    expect(badRes.status).toBe(400);

    // 2. 创建一条未配代理的上游与一条配了代理的上游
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
    const directBody = (await directProbe.json()) as { configured: boolean; ok: boolean };
    expect(directBody.configured).toBe(false);
    expect(directBody.ok).toBe(false);

    const createProxied = await app.request(
      '/providers',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'Proxied',
          protocol: 'deepseek',
          provider_key: 'sk-proxied-1234567890',
          proxy_url: 'http://user:pass@127.0.0.1:18888',
        }),
      },
      env,
    );
    expect(createProxied.status).toBe(201);
    const { id: proxiedId } = (await createProxied.json()) as { id: string };

    // 3. 在 Node 测试环境中（cloudflare:sockets stub 抛错），POST /:id/proxy/probe 明确归因到 connect 并落库 error
    const proxyProbe = await app.request(`/providers/${proxiedId}/proxy/probe`, { method: 'POST' }, env);
    expect(proxyProbe.status).toBe(200);
    expect(proxyProbe.headers.get('Cache-Control')).toBe('no-store');
    const proxyBody = (await proxyProbe.json()) as {
      configured: boolean;
      ok: boolean;
      stage: string;
      target: string;
      error: string;
    };
    expect(proxyBody.configured).toBe(true);
    expect(proxyBody.ok).toBe(false);
    expect(proxyBody.stage).toBe('connect');
    expect(proxyBody.target).toBe('api.deepseek.com:443');
    expect(proxyBody.error).toContain('无法连接代理');

    const stored = db
      .prepare('SELECT proxy_status, proxy_error, proxy_checked_at FROM providers WHERE id = ?')
      .get(proxiedId) as { proxy_status: string; proxy_error: string; proxy_checked_at: number };
    expect(stored.proxy_status).toBe('error');
    expect(stored.proxy_error).toContain('无法连接代理');
    expect(stored.proxy_checked_at).toBeGreaterThan(0);

    // 4. 拉取模型与查询额度在代理不通时均返回 error_source: 'proxy'
    const modelsRes = await app.request(`/providers/${proxiedId}/models/probe`, { method: 'POST' }, env);
    expect(modelsRes.status).toBe(200);
    const modelsBody = (await modelsRes.json()) as { ok: boolean; error_source: string; proxy_stage: string };
    expect(modelsBody.ok).toBe(false);
    expect(modelsBody.error_source).toBe('proxy');
    expect(modelsBody.proxy_stage).toBe('connect');

    const balRes = await app.request(`/providers/${proxiedId}/balance`, { method: 'GET' }, env);
    expect(balRes.status).toBe(200);
    const balBody = (await balRes.json()) as { ok: boolean; error_source: string; proxy_stage: string };
    expect(balBody.ok).toBe(false);
    expect(balBody.error_source).toBe('proxy');
    expect(balBody.proxy_stage).toBe('connect');

    // 5. 同时验证底层 probeProviderModels / probeProviderBalance 直接归因到 kind === 'proxy'
    const pRow = db.prepare('SELECT * FROM providers WHERE id = ?').get(proxiedId) as {
      id: string;
      base_url: string;
      protocol: 'deepseek';
      sealed_key: string;
      sealed_proxy: string;
    };
    const mProbe = await probeProviderModels({ env, address: ME, provider: pRow });
    expect(mProbe.ok).toBe(false);
    if (!mProbe.ok) expect(mProbe.kind).toBe('proxy');
    const bProbe = await probeProviderBalance({ env, address: ME, provider: pRow });
    expect(bProbe.ok).toBe(false);
    if (!bProbe.ok) expect(bProbe.kind).toBe('proxy');

    // 6. PATCH /:id 修改或移除 proxy_url 时，自动清空 proxy_status / proxy_error / proxy_checked_at 并复位熔断
    const future = Math.floor(Date.now() / 1000) + 600;
    db.prepare('UPDATE providers SET cooldown_until = ?, cooldown_reason = ? WHERE id = ?').run(
      future,
      '502 proxy_error: down',
      proxiedId,
    );
    const patchRes = await app.request(
      `/providers/${proxiedId}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ proxy_url: '' }),
      },
      env,
    );
    expect(patchRes.status).toBe(200);
    const afterPatch = db
      .prepare('SELECT sealed_proxy, proxy_hint, proxy_status, proxy_error, proxy_checked_at, cooldown_until, cooldown_reason FROM providers WHERE id = ?')
      .get(proxiedId) as Record<string, unknown>;
    expect(afterPatch).toEqual({
      sealed_proxy: '',
      proxy_hint: '',
      proxy_status: null,
      proxy_error: null,
      proxy_checked_at: null,
      cooldown_until: null,
      cooldown_reason: null,
    });
  });
});
