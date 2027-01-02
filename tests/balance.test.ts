import { Hono } from 'hono';
import type { Identity } from '../src/auth';
import { HttpError } from '../src/http';
import { providerRoutes } from '../src/routes/providers';
import type { ProviderRow } from '../src/store';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  balanceErrorText,
  decodeCopilotBalance,
  decodeDeepSeekBalance,
  decodeDeRouterAccountBalance,
  decodeDeRouterClientBalance,
  decodeMoonshotBalance,
  decodeXiaomiMimoBalance,
  decodeAiHubMixBalance,
  decodePixVerseBalance,
  decodeSandAiBalance,
  decodeOpenAIOAuthBalance,
  decodeOpenCodeGoBalance,
  probeProviderBalance,
} from '../src/balance';
import type { Env } from '../src/env';
import { sealProviderKey } from '../src/seal';

const TEST_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
const TEST_ENV = { NORM_MASTER_KEY: TEST_MASTER_KEY } as unknown as Env;
const TEST_ADDRESS = 'test_owner_address';

function fakeOpenAIJwt(accountId: string, exp: number): string {
  const encode = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${encode({ alg: 'RS256' })}.${encode({
    exp,
    'https://api.openai.com/auth': { chatgpt_account_id: accountId },
  })}.sig`;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DeepSeek 余额解码（decodeDeepSeekBalance）', () => {
  it('解析多币种余额并保留原始字符串精度', () => {
    const res = decodeDeepSeekBalance({
      is_available: true,
      balance_infos: [
        { currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' },
        { currency: 'USD', total_balance: '12.50', granted_balance: '0.00', topped_up_balance: '12.50' },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(true);
    expect(res.snapshot.balances).toEqual([
      { currency: 'CNY', total: '110.00', granted: '10.00', topped_up: '100.00' },
      { currency: 'USD', total: '12.50', granted: '0.00', topped_up: '12.50' },
    ]);
    expect(res.snapshot.windows).toEqual([]);
  });

  it('缺少预期字段时报错而非静默返回空对象', () => {
    const res = decodeDeepSeekBalance({ foo: 'bar' });
    expect(res.ok).toBe(false);
  });
});

describe('OpenCode Go 额度解码（decodeOpenCodeGoBalance）', () => {
  it('按 rolling / weekly / monthly 顺序解析窗口并识别 rate-limited', () => {
    const res = decodeOpenCodeGoBalance({
      usage: {
        rolling: { status: 'ok', percent: 0.5, resetsAt: '2026-11-21T15:00:00.000Z' },
        weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-11-23T00:00:00.000Z' },
        monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' },
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(false);
    expect(res.snapshot.windows).toEqual([
      {
        id: 'rolling',
        used_percent: 0.5,
        remaining_percent: 99.5,
        entitlement: null,
        remaining: null,
        reset_at: Math.floor(Date.parse('2026-11-21T15:00:00.000Z') / 1000),
        window_seconds: 18000,
        unlimited: false,
        limited: false,
      },
      {
        id: 'weekly',
        used_percent: 100,
        remaining_percent: 0,
        entitlement: null,
        remaining: null,
        reset_at: Math.floor(Date.parse('2026-11-23T00:00:00.000Z') / 1000),
        window_seconds: 604800,
        unlimited: false,
        limited: true,
      },
      {
        id: 'monthly',
        used_percent: 50,
        remaining_percent: 50,
        entitlement: null,
        remaining: null,
        reset_at: Math.floor(Date.parse('2026-12-01T00:00:00.000Z') / 1000),
        window_seconds: null,
        unlimited: false,
        limited: false,
      },
    ]);
  });

  it('缺 usage 字段时报错', () => {
    expect(decodeOpenCodeGoBalance({}).ok).toBe(false);
  });
});

describe('OpenAI OAuth（ChatGPT 订阅）额度解码（decodeOpenAIOAuthBalance）', () => {
  it('解析套餐、主/次窗口与额外 credits 余额', () => {
    const now = 1_765_000_000;
    const res = decodeOpenAIOAuthBalance(
      {
        plan_type: 'pro',
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: 25.5,
            limit_window_seconds: 18000,
            reset_after_seconds: 3600,
          },
          secondary_window: {
            used_percent: 40,
            limit_window_seconds: 604800,
            reset_at: 1_765_500_000,
          },
        },
        credits: {
          unlimited: false,
          balance: '18.25',
        },
      },
      now,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(true);
    expect(res.snapshot.plan).toBe('pro');
    expect(res.snapshot.unlimited).toBe(false);
    expect(res.snapshot.balances).toEqual([{ currency: 'USD', total: '18.25' }]);
    expect(res.snapshot.windows).toEqual([
      {
        id: 'primary',
        used_percent: 25.5,
        remaining_percent: 74.5,
        entitlement: null,
        remaining: null,
        reset_at: now + 3600,
        window_seconds: 18000,
        unlimited: false,
        limited: false,
      },
      {
        id: 'secondary',
        used_percent: 40,
        remaining_percent: 60,
        entitlement: null,
        remaining: null,
        reset_at: 1_765_500_000,
        window_seconds: 604800,
        unlimited: false,
        limited: false,
      },
    ]);
  });

  it('limit_reached 为 true 时 available 为 false', () => {
    const res = decodeOpenAIOAuthBalance(
      {
        plan_type: 'plus',
        rate_limit: { limit_reached: true, primary_window: { used_percent: 100 } },
      },
      1_765_000_000,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(false);
    expect(res.snapshot.windows[0]?.limited).toBe(true);
  });
});

describe('GitHub Copilot 额度解码（decodeCopilotBalance）', () => {
  it('解析付费账号 quota_snapshots：区分有限配额、无限桶与跳过空占位桶', () => {
    const res = decodeCopilotBalance({
      copilot_plan: 'pro',
      quota_reset_date_utc: '2026-12-31T00:00:00Z',
      quota_snapshots: {
        premium_interactions: {
          entitlement: 300,
          remaining: 240,
          percent_remaining: 80,
          overage_count: 0,
          overage_permitted: false,
          unlimited: false,
          has_quota: true,
        },
        chat: { unlimited: true },
        completions: { has_quota: false, entitlement: 0, remaining: 0 },
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(true);
    expect(res.snapshot.plan).toBe('pro');
    expect(res.snapshot.unlimited).toBe(false);
    expect(res.snapshot.windows).toEqual([
      {
        id: 'premium_interactions',
        used_percent: 20,
        remaining_percent: 80,
        entitlement: 300,
        remaining: 240,
        reset_at: Math.floor(Date.parse('2026-12-31T00:00:00Z') / 1000),
        window_seconds: null,
        unlimited: false,
        limited: false,
        overage_count: 0,
        overage_permitted: false,
      },
      {
        id: 'chat',
        used_percent: null,
        remaining_percent: null,
        entitlement: null,
        remaining: null,
        reset_at: Math.floor(Date.parse('2026-12-31T00:00:00Z') / 1000),
        window_seconds: null,
        unlimited: true,
        limited: false,
      },
    ]);
  });

  it('无 quota_snapshots 时回退读取 limited_user_quotas / monthly_quotas 与纯日期重置日', () => {
    const res = decodeCopilotBalance({
      copilot_plan: 'free',
      quota_reset_date: '2026-12-15',
      limited_user_quotas: { chat: 25, completions: 0 },
      monthly_quotas: { chat: 50, completions: 2000 },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.plan).toBe('free');
    expect(res.snapshot.available).toBe(true);
    expect(res.snapshot.windows.map((w) => ({ id: w.id, remaining: w.remaining, used: w.used_percent, limited: w.limited }))).toEqual([
      { id: 'chat', remaining: 25, used: 50, limited: false },
      { id: 'completions', remaining: 0, used: 100, limited: true },
    ]);
    expect(res.snapshot.windows[0]?.reset_at).toBe(Math.floor(Date.parse('2026-12-15T00:00:00Z') / 1000));
  });
});

describe('probeProviderBalance 协议分派与请求构造', () => {
  it('不支持查余额的协议直接返回 supported=false，不发任何上游请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_qwen',
        base_url: 'https://dashscope.aliyuncs.com',
        protocol: 'qwen',
        sealed_key: 'unused',
        sealed_proxy: '',
      },
    });
    expect(probe.ok).toBe(false);
    expect(probe.supported).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('deepseek：打 GET /user/balance 并带 Bearer 密钥', async () => {
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_ds',
      providerKey: 'sk-ds-secret',
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.deepseek.com/user/balance');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-ds-secret');
      return new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '88.88', granted_balance: '0.00', topped_up_balance: '88.88' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_ds',
        base_url: 'https://api.deepseek.com',
        protocol: 'deepseek',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.snapshot.balances[0]?.total).toBe('88.88');
  });

  it('opencode-go：打 GET /v1/usage 并带 Bearer 密钥', async () => {
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_oc',
      providerKey: 'oc_sk_secret',
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://opencode.ai/inference/go/v1/usage');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer oc_sk_secret');
      return new Response(
        JSON.stringify({
          usage: {
            rolling: { status: 'ok', percent: 12, resetsAt: '2026-12-07T06:00:00.000Z' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_oc',
        base_url: 'https://opencode.ai/inference/go',
        protocol: 'opencode-go',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.snapshot.windows[0]?.used_percent).toBe(12);
  });

  it('openai-oauth：打 /backend-api/wham/usage 并带 Bearer + chatgpt-account-id + originator', async () => {
    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const accessToken = fakeOpenAIJwt('acct_123456', futureExp);
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_oa',
      providerKey: JSON.stringify({ access_token: accessToken, refresh_token: 'rt_xyz' }),
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://chatgpt.com/backend-api/wham/usage');
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe(`Bearer ${accessToken}`);
      expect(headers['chatgpt-account-id']).toBe('acct_123456');
      expect(headers.originator).toBe('codex_cli_rs');
      return new Response(
        JSON.stringify({
          plan_type: 'team',
          rate_limit: { primary_window: { used_percent: 33 } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_oa',
        base_url: 'https://chatgpt.com/backend-api/codex',
        protocol: 'openai-oauth',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.snapshot.plan).toBe('team');
    expect(probe.snapshot.windows[0]?.remaining_percent).toBe(67);
  });

  it('github-copilot：直接用长效 github_token 调 /copilot_internal/user（不额外换短命令牌）', async () => {
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_cp',
      providerKey: JSON.stringify({ github_token: 'ghu_longlivedtoken' }),
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.github.com/copilot_internal/user');
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe('token ghu_longlivedtoken');
      expect(headers['Copilot-Integration-Id']).toBe('vscode-chat');
      expect(headers['User-Agent']).toBeTruthy();
      return new Response(
        JSON.stringify({
          copilot_plan: 'individual',
          quota_snapshots: {
            premium_interactions: { entitlement: 300, remaining: 150, percent_remaining: 50, unlimited: false },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_cp',
        base_url: 'https://api.githubcopilot.com',
        protocol: 'github-copilot',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.snapshot.plan).toBe('individual');
    expect(probe.snapshot.windows[0]?.remaining).toBe(150);
  });

  it('上游返回 401 时包装成 upstream 错误并用 balanceErrorText 格式化', async () => {
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_ds_401',
      providerKey: 'sk-bad',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":{"message":"Authentication Fails"}}', { status: 401 })),
    );
    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_ds_401',
        base_url: 'https://api.deepseek.com',
        protocol: 'deepseek',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(probe.ok).toBe(false);
    expect(probe.supported).toBe(true);
    expect(balanceErrorText(probe)).toContain('上游回 401');
  });
});

describe('GET /api/v1/providers/:id/balance 路由', () => {
  function makeApp(row: ProviderRow | null) {
    const app = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();
    app.use('*', async (c, next) => {
      c.set('principal', { address: TEST_ADDRESS, opened: false });
      await next();
    });
    app.route('/providers', providerRoutes);
    app.onError((err, c) => {
      if (err instanceof HttpError) return c.json({ error: err.code, message: err.message }, err.status as 400);
      return c.json({ error: 'internal_error', message: String(err) }, 500);
    });
    const db = {
      prepare: () => ({
        bind: () => ({
          first: async () => row,
        }),
      }),
    };
    const env = { NORM_MASTER_KEY: TEST_MASTER_KEY, DB: db } as unknown as Env;
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    return (path: string) => app.fetch(new Request(`https://norm.test${path}`), env, ctx);
  }

  it('找不到上游时回 404 provider_not_found', async () => {
    const request = makeApp(null);
    const res = await request('/providers/missing/balance');
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('provider_not_found');
  });

  it('不支持查余额的协议回 200 supported=false + no-store', async () => {
    const request = makeApp({
      id: 'prv_naive',
      address: TEST_ADDRESS,
      label: 'Naive',
      base_url: 'https://api.naive.ai/v1',
      key_hint: 'sk-n…1234',
      sealed_key: 'sealed',
      protocol: 'naive',
      enabled: 1,
      priority: 0,
      cooldown_until: null,
      cooldown_reason: null,
      created_at: 1,
      kdf: 'aes-256-gcm+worker-secret',
      revoked_at: null,
      models_fetched_at: 0,
      proxy_id: null,
      proxy_label: null,
      sealed_proxy: '',
      proxy_hint: '',
      proxy_status: null,
      proxy_error: null,
      proxy_checked_at: null,
      proxy_exit_ip: null,
    });
    const res = await request('/providers/prv_naive/balance');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as { supported: boolean; ok: boolean; protocol: string };
    expect(body.supported).toBe(false);
    expect(body.ok).toBe(false);
    expect(body.protocol).toBe('naive');
  });

  it('支持查余额的协议回 200 ok=true + 归一化余额 + no-store', async () => {
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_ds_route',
      providerKey: 'sk-ds-route',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [{ currency: 'USD', total_balance: '42.00', granted_balance: '2.00', topped_up_balance: '40.00' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const request = makeApp({
      id: 'prv_ds_route',
      address: TEST_ADDRESS,
      label: 'DeepSeek',
      base_url: 'https://api.deepseek.com',
      key_hint: 'sk-d…oute',
      sealed_key: sealed,
      protocol: 'deepseek',
      enabled: 1,
      priority: 0,
      cooldown_until: null,
      cooldown_reason: null,
      created_at: 1,
      kdf: 'aes-256-gcm+worker-secret',
      revoked_at: null,
      models_fetched_at: 0,
      proxy_id: null,
      proxy_label: null,
      sealed_proxy: '',
      proxy_hint: '',
      proxy_status: null,
      proxy_error: null,
      proxy_checked_at: null,
      proxy_exit_ip: null,
    });
    const res = await request('/providers/prv_ds_route/balance');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as {
      id: string;
      protocol: string;
      supported: boolean;
      ok: boolean;
      available: boolean;
      balances: Array<{ currency: string; total: string }>;
    };
    expect(body.id).toBe('prv_ds_route');
    expect(body.protocol).toBe('deepseek');
    expect(body.supported).toBe(true);
    expect(body.ok).toBe(true);
    expect(body.available).toBe(true);
    expect(body.balances).toEqual([{ currency: 'USD', total: '42.00', granted: '2.00', topped_up: '40.00' }]);
  });
});


describe('decodePixVerseBalance', () => {
  it('合并 credit_monthly 与 credit_package 为总 CREDITS 余额', () => {
    const out = decodePixVerseBalance({
      ErrCode: 0,
      ErrMsg: 'success',
      Resp: { account_id: 12345, credit_monthly: 500, credit_package: 1750 },
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.snapshot.available).toBe(true);
    expect(out.snapshot.balances).toEqual([
      { currency: 'CREDITS', total: '2250', granted: '500', topped_up: '1750' },
    ]);
  });

  it('ErrCode 非 0 时判为失败', () => {
    const out = decodePixVerseBalance({
      ErrCode: 10005,
      ErrMsg: 'invalid api key',
      Resp: null,
    });
    expect(out.ok).toBe(false);
  });
});

describe('DeRouter 余额解码与探针（Account Key / Client Key）', () => {
  it('Account Key：解析 available / balance 并保留原始字符串精度', () => {
    const res = decodeDeRouterAccountBalance({
      balance: '100.0000',
      locked_balance: '20.0000',
      available: '80.0000',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(true);
    expect(res.snapshot.plan).toBe('account');
    expect(res.snapshot.balances).toEqual([{ currency: 'USD', total: '80.0000' }]);
    expect(res.snapshot.windows).toEqual([]);
  });

  it('Client Key：解析 remaining 余额、label 套餐与 budget 额度窗口', () => {
    const res = decodeDeRouterClientBalance({
      budget: 200,
      spent: 50,
      remaining: 150,
      label: 'Client A',
      usage: { today: { requests: 5, cost: 1.0 } },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(true);
    expect(res.snapshot.plan).toBe('client · Client A');
    expect(res.snapshot.balances).toEqual([{ currency: 'USD', total: '150' }]);
    expect(res.snapshot.windows).toEqual([
      {
        id: 'budget',
        used_percent: 25,
        remaining_percent: 75,
        entitlement: 200,
        remaining: 150,
        reset_at: null,
        window_seconds: null,
        unlimited: false,
        limited: false,
      },
    ]);
  });

  it('probeProviderBalance(derouter)：Account Key 一次命中 https://cf-api.derouter.ai/balance', async () => {
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_dr_acct',
      providerKey: 'sk-ant-dr-account',
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://cf-api.derouter.ai/balance');
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-ant-dr-account');
      return new Response(
        JSON.stringify({ balance: '100.0000', locked_balance: '10.0000', available: '90.0000' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_dr_acct',
        base_url: 'https://api-direct.derouter.ai',
        protocol: 'derouter',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.snapshot.plan).toBe('account');
    expect(probe.snapshot.balances).toEqual([{ currency: 'USD', total: '90.0000' }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('probeProviderBalance(derouter)：Client Key 在 /balance 回 401 后自动回退 /sub-key/balance', async () => {
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_dr_client',
      providerKey: 'sk-ant-dr-client',
    });
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-ant-dr-client');
      if (url === 'https://cf-api.derouter.ai/balance') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ budget: 100, spent: 40, remaining: 60, label: 'Norm Prod' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_dr_client',
        base_url: 'https://api-direct.derouter.ai',
        protocol: 'derouter',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(urls).toEqual([
      'https://cf-api.derouter.ai/balance',
      'https://cf-api.derouter.ai/sub-key/balance',
    ]);
    expect(probe.ok).toBe(true);
    if (!probe.ok) return;
    expect(probe.snapshot.plan).toBe('client · Norm Prod');
    expect(probe.snapshot.balances).toEqual([{ currency: 'USD', total: '60' }]);
    expect(probe.snapshot.windows[0]?.used_percent).toBe(40);
  });

  it('probeProviderBalance(derouter)：无效密钥两边均回 401 时诚实返回上游 401 错误', async () => {
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_dr_bad',
      providerKey: 'sk-ant-invalid',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })),
    );

    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_dr_bad',
        base_url: 'https://api-direct.derouter.ai',
        protocol: 'derouter',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(probe.ok).toBe(false);
    if (probe.ok || probe.kind !== 'upstream') return;
    expect(probe.status).toBe(401);
  });
});

describe('Moonshot 与 Xiaomi MiMo 余额查询', () => {
  it('decodeMoonshotBalance：解码人民币/美元可用余额、代金券与现金余额', () => {
    const res = decodeMoonshotBalance(
      {
        code: 0,
        status: true,
        scode: '0x0',
        data: {
          available_balance: 49.58894,
          voucher_balance: 46.58893,
          cash_balance: 3.00001,
        },
      },
      'CNY',
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(true);
    expect(res.snapshot.balances).toEqual([
      { currency: 'CNY', total: '49.58894', granted: '46.58893', topped_up: '3.00001' },
    ]);

    const bad = decodeMoonshotBalance({ code: 401, status: false, message: 'Invalid auth' }, 'USD');
    expect(bad.ok).toBe(false);
  });

  it('probeProviderBalance(moonshot / moonshot-intl)：分别命中国内 CNY 与国际 USD /users/me/balance', async () => {
    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_kimi',
      providerKey: 'sk-kimi-secret',
    });
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(String(input));
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-kimi-secret');
        return new Response(
          JSON.stringify({
            code: 0,
            status: true,
            data: { available_balance: 12.5, voucher_balance: 2.5, cash_balance: 10 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const cn = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_kimi',
        base_url: 'https://api.moonshot.cn/v1',
        protocol: 'moonshot',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(cn.ok).toBe(true);
    if (cn.ok) expect(cn.snapshot.balances[0]?.currency).toBe('CNY');

    const intl = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_kimi',
        base_url: 'https://api.moonshot.ai/v1',
        protocol: 'moonshot-intl',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(intl.ok).toBe(true);
    if (intl.ok) expect(intl.snapshot.balances[0]?.currency).toBe('USD');

    expect(urls).toEqual([
      'https://api.moonshot.cn/v1/users/me/balance',
      'https://api.moonshot.ai/v1/users/me/balance',
    ]);
  });

  it('decodeXiaomiMimoBalance 与 probeProviderBalance(xiaomi-mimo)：命中 /v1/platform/balance 并解码现金/赠金/总额', async () => {
    const res = decodeXiaomiMimoBalance({
      object: 'balance',
      is_available: true,
      balance_infos: [
        {
          currency: 'CNY',
          cash_balance: '88.50',
          gift_balance: '11.50',
          frozen_balance: '0.00',
          credit_limit: '0.00',
          credit_available: '0.00',
          total_available: '100.00',
        },
      ],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(true);
    expect(res.snapshot.balances).toEqual([
      { currency: 'CNY', total: '100.00', granted: '11.50', topped_up: '88.50' },
    ]);

    const sealed = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_mimo',
      providerKey: 'sk-mimo-secret',
    });
    let calledUrl = '';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calledUrl = String(input);
        expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer sk-mimo-secret');
        return new Response(
          JSON.stringify({
            object: 'balance',
            is_available: true,
            balance_infos: [{ currency: 'USD', cash_balance: '20.00', gift_balance: '5.00', total_available: '25.00' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    );

    const probe = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_mimo',
        base_url: 'https://api.xiaomimimo.com/v1',
        protocol: 'xiaomi-mimo',
        sealed_key: sealed,
        sealed_proxy: '',
      },
    });
    expect(calledUrl).toBe('https://api.xiaomimimo.com/v1/platform/balance');
    expect(probe.ok).toBe(true);
    if (probe.ok) {
      expect(probe.snapshot.balances).toEqual([
        { currency: 'USD', total: '25.00', granted: '5.00', topped_up: '20.00' },
      ]);
    }
  });
});

describe('AIHubMix 余额解码（decodeAiHubMixBalance）', () => {
  it('解码有限额度 Key 的剩余 USD 金额', () => {
    const res = decodeAiHubMixBalance({ object: 'list', total_usage: 42.75 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(true);
    expect(res.snapshot.unlimited).toBe(false);
    expect(res.snapshot.balances).toEqual([{ currency: 'USD', total: '42.75' }]);
  });

  it('零余额时标记 available=false', () => {
    const res = decodeAiHubMixBalance({ object: 'list', total_usage: 0 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.snapshot.available).toBe(false);
    expect(res.snapshot.unlimited).toBe(false);
    expect(res.snapshot.balances).toEqual([{ currency: 'USD', total: '0' }]);
  });

  it('将无上限 Key 的负值与 100000000 哨兵统一识别为 unlimited=true', () => {
    for (const sentinel of [-0.000002, 100_000_000]) {
      const res = decodeAiHubMixBalance({ object: 'list', total_usage: sentinel });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.snapshot.available).toBe(true);
      expect(res.snapshot.unlimited).toBe(true);
      expect(res.snapshot.plan).toBe('unlimited');
      expect(res.snapshot.balances).toEqual([]);
    }
  });

  it('缺少 total_usage 时返回清晰错误', () => {
    expect(decodeAiHubMixBalance({}).ok).toBe(false);
    expect(decodeAiHubMixBalance(null).ok).toBe(false);
  });
});

describe('Sand.AI 国际站与中国站余额解码与探活（decodeSandAiBalance / probeProviderBalance）', () => {
  it('解码国际站 USD 余额与国内站 CNY 余额，保留原始十进制字符串精度', () => {
    const intl = decodeSandAiBalance(
      { availableBalance: '110.50', currency: 'USD', asOf: '2027-01-02T12:00:00.000Z' },
      'USD',
    );
    expect(intl.ok).toBe(true);
    if (intl.ok) {
      expect(intl.snapshot.available).toBe(true);
      expect(intl.snapshot.balances).toEqual([{ currency: 'USD', total: '110.50' }]);
    }

    const cnZero = decodeSandAiBalance(
      { availableBalance: '0.00', currency: 'CNY', asOf: '2027-01-02T12:00:00.000Z' },
      'CNY',
    );
    expect(cnZero.ok).toBe(true);
    if (cnZero.ok) {
      expect(cnZero.snapshot.available).toBe(false);
      expect(cnZero.snapshot.balances).toEqual([{ currency: 'CNY', total: '0.00' }]);
    }

    expect(decodeSandAiBalance({}).ok).toBe(false);
    expect(decodeSandAiBalance(null).ok).toBe(false);
  });

  it('probeProviderBalance 对 sand-ai 与 sand-ai-cn 携带 Bearer 请求 /v1/balance', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, auth: headers.get('Authorization') });
      const currency = url.includes('sandai.cn') ? 'CNY' : 'USD';
      return new Response(
        JSON.stringify({ availableBalance: '12.34', currency, asOf: '2027-01-02T12:00:00.000Z' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const sealedIntl = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_sand_intl',
      providerKey: 'sand-intl-secret',
    });
    const probeIntl = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_sand_intl',
        protocol: 'sand-ai',
        base_url: 'https://api.sand.ai',
        sealed_key: sealedIntl,
        sealed_proxy: '',
      },
    });
    expect(probeIntl.ok).toBe(true);
    if (probeIntl.ok) {
      expect(probeIntl.snapshot.balances).toEqual([{ currency: 'USD', total: '12.34' }]);
    }

    const sealedCn = await sealProviderKey({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      providerId: 'prv_sand_cn',
      providerKey: 'sand-cn-secret',
    });
    const probeCn = await probeProviderBalance({
      env: TEST_ENV,
      address: TEST_ADDRESS,
      provider: {
        id: 'prv_sand_cn',
        protocol: 'sand-ai-cn',
        base_url: 'https://api.sandai.cn',
        sealed_key: sealedCn,
        sealed_proxy: '',
      },
    });
    expect(probeCn.ok).toBe(true);
    if (probeCn.ok) {
      expect(probeCn.snapshot.balances).toEqual([{ currency: 'CNY', total: '12.34' }]);
    }

    expect(seen).toEqual([
      { url: 'https://api.sand.ai/v1/balance', auth: 'Bearer sand-intl-secret' },
      { url: 'https://api.sandai.cn/v1/balance', auth: 'Bearer sand-cn-secret' },
    ]);
  });
});
