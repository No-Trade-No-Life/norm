import { afterEach, describe, expect, it, vi } from 'vitest';

import { decodeXaiOAuthBalance } from '../src/balance';
import { protocolFor, protocolUrlFor, schemaOf, streamPathFor } from '../src/protocols';
import {
  XAI_OAUTH_BASE_URL,
  XAI_OAUTH_CLIENT_VERSION,
  XAI_OAUTH_MODELS_PATH,
  decodeXaiOAuthModels,
  parseXaiOAuthUserId,
  xaiOAuthAccountHint,
  xaiOAuthCredentialOf,
  xaiOAuthCredentialText,
  xaiOAuthDevicePoll,
  xaiOAuthDeviceStart,
  xaiOAuthExpiresAt,
  xaiOAuthHeaders,
  xaiOAuthNeedsRefresh,
  xaiOAuthRefresh,
} from '../src/xai-oauth';

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${encode({ alg: 'ES256', typ: 'JWT' })}.${encode(payload)}.sig`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('xai-oauth 协议与凭据契约', () => {
  it('schema 契约：钉死 cli-chat-proxy.grok.com/v1、复用 openai-responses、走设备码且支持额度查询', () => {
    expect(schemaOf('xai-oauth')).toEqual({
      protocol: 'xai-oauth',
      dialect: 'openai-responses',
      base_url: XAI_OAUTH_BASE_URL,
      fields: ['provider_key'],
      oauth: true,
      oauth_flow: 'device',
      stream_only: false,
      requires_proxy: true,
      audio: [],
      image: false,
      video: false,
      embedding: false,
      decision: false,
      search: false,
      balance: true,
    });
    expect(streamPathFor('xai-oauth', 'grok-4.7')).toBe('/responses');
    expect(protocolFor('xai-oauth').modelsPath()).toBe(XAI_OAUTH_MODELS_PATH);
    expect(protocolFor('xai-oauth').modelsPath()).toBe('/models-v2');
    expect(protocolUrlFor('xai-oauth', `${XAI_OAUTH_BASE_URL}/`, 'grok-4.7', true)).toBe(
      'https://cli-chat-proxy.grok.com/v1/responses',
    );
  });

  it('凭据解析：校验 JSON 形状与 JWT payload，并提取用户标识与过期时刻', () => {
    expect(xaiOAuthCredentialOf('xai-api-key').ok).toBe(false);
    expect(xaiOAuthCredentialOf('{"access_token":"not-a-jwt","refresh_token":"rt"}').ok).toBe(false);
    expect(xaiOAuthCredentialOf('{"access_token":"a.b.c"}').ok).toBe(false);

    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = makeJwt({ sub: 'user-1234567890', email: 'alice@example.com', exp });
    const raw = xaiOAuthCredentialText({ access_token: token, refresh_token: 'rt_abc' });
    const parsed = xaiOAuthCredentialOf(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.credential.account_id).toBe('user-1234567890');
    expect(parsed.credential.label).toBe('alice@example.com');
    expect(xaiOAuthExpiresAt(parsed.credential)).toBe(exp);
    expect(xaiOAuthNeedsRefresh(parsed.credential, 120)).toBe(false);
    expect(xaiOAuthNeedsRefresh(parsed.credential, 7200)).toBe(true);
    expect(xaiOAuthAccountHint(parsed.credential)).toBe('al…e@example.com');
  });

  it('请求头：默认不把 JWT sub 注入 x-userid，仅显式传入 /v1/user 的 userId 才带 x-userid，仅推理时带 model override', () => {
    const token = makeJwt({ sub: 'usr_99887766', exp: Math.floor(Date.now() / 1000) + 3600 });
    const key = xaiOAuthCredentialText({ access_token: token, refresh_token: 'rt_1' });

    const listHeaders = protocolFor('xai-oauth').headers(key);
    expect(listHeaders.Authorization).toBe(`Bearer ${token}`);
    expect(listHeaders['X-XAI-Token-Auth']).toBe('xai-grok-cli');
    expect(listHeaders['x-authenticateresponse']).toBe('authenticate-response');
    expect(listHeaders['x-grok-client-version']).toBe(XAI_OAUTH_CLIENT_VERSION);
    expect(listHeaders['x-grok-client-identifier']).toBe('grok-shell');
    expect(listHeaders['x-userid']).toBeUndefined();
    expect(listHeaders['x-grok-model-override']).toBeUndefined();

    const inferHeaders = xaiOAuthHeaders(key, 'grok-4.7-build-fast');
    expect(inferHeaders['x-grok-model-override']).toBe('grok-4.7-build-fast');
    expect(inferHeaders['x-userid']).toBeUndefined();

    const billingHeaders = xaiOAuthHeaders(key, undefined, 'xai-internal-uid-42');
    expect(billingHeaders['x-userid']).toBe('xai-internal-uid-42');
    expect(parseXaiOAuthUserId({ userId: 'xai-internal-uid-42' })).toBe('xai-internal-uid-42');
    expect(parseXaiOAuthUserId({ user: { user_id: 'nested-uid' } })).toBe('nested-uid');
    expect(parseXaiOAuthUserId({})).toBeNull();
  });

  it('设备码启动：表单提交且带 referrer=grok-build、不带 PKCE code_challenge', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          device_code: 'dev_123',
          user_code: 'ABCD-1234',
          verification_uri: 'https://accounts.x.ai/oauth2/device',
          verification_uri_complete: 'https://accounts.x.ai/oauth2/device?user_code=ABCD-1234',
          interval: 5,
          expires_in: 1800,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const started = await xaiOAuthDeviceStart();
    expect(started).toEqual({
      device_code: 'dev_123',
      user_code: 'ABCD-1234',
      verification_uri: 'https://accounts.x.ai/oauth2/device',
      verification_uri_complete: 'https://accounts.x.ai/oauth2/device?user_code=ABCD-1234',
      interval: 5,
      expires_in: 1800,
    });
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://auth.x.ai/oauth2/device/code');
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('referrer')).toBe('grok-build');
    expect(body.get('code_challenge')).toBeNull();
    expect(body.get('scope')).toContain('grok-cli:access');
    expect(body.get('scope')).toContain('offline_access');
  });

  it('设备码轮询：正确区分 pending / slow_down / denied / expired 与 ok，且绝不传 code_verifier', async () => {
    const token = makeJwt({ sub: 'sub_ok', email: 'bob@x.ai', exp: Math.floor(Date.now() / 1000) + 3600 });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'slow_down', interval: 12 }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'access_denied' }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'expired_token' }), { status: 400 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: token, refresh_token: 'rt_new' }), { status: 200 }),
      );

    expect(await xaiOAuthDevicePoll('dev_1')).toEqual({ state: 'pending' });
    expect(await xaiOAuthDevicePoll('dev_1')).toEqual({ state: 'slow_down', retry_after_seconds: 12 });
    expect((await xaiOAuthDevicePoll('dev_1')).state).toBe('denied');
    expect((await xaiOAuthDevicePoll('dev_1')).state).toBe('expired');
    const ok = await xaiOAuthDevicePoll('dev_1');
    expect(ok).toEqual({
      state: 'ok',
      provider_key: JSON.stringify({ access_token: token, refresh_token: 'rt_new' }),
      account_id: 'sub_ok',
      label: 'bob@x.ai',
    });

    const [, init] = fetchSpy.mock.calls[0]!;
    const params = new URLSearchParams(String(init?.body));
    expect(params.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
    expect(params.get('code_verifier')).toBeNull();
  });

  it('刷新令牌：上游轮换 refresh_token 时更新，省略时保留原 refresh_token', async () => {
    const oldToken = makeJwt({ sub: 'u1', exp: 100 });
    const newToken1 = makeJwt({ sub: 'u1', exp: 200 });
    const newToken2 = makeJwt({ sub: 'u1', exp: 300 });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: newToken1, refresh_token: 'rt_2' }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: newToken2 }), { status: 200 }));

    const first = await xaiOAuthRefresh({
      access_token: oldToken,
      refresh_token: 'rt_1',
      account_id: 'u1',
      label: 'u1',
    });
    expect(first.access_token).toBe(newToken1);
    expect(first.refresh_token).toBe('rt_2');

    const second = await xaiOAuthRefresh(first);
    expect(second.access_token).toBe(newToken2);
    expect(second.refresh_token).toBe('rt_2');
  });

  it('模型清单解码：兼容 /models-v2 多种包装与字段，仅过滤 hidden 内部项、保留订阅专属模型', () => {
    const models = decodeXaiOAuthModels({
      data: [
        { id: 'grok-4.7', model: 'grok-4.7', hidden: false, supportedInApi: true },
        { model: 'grok-4.7-build-fast', hidden: false, supportedInApi: false },
        { modelId: 'grok-4.6', hidden: false, supported_in_api: false },
        { slug: 'grok-build', isHidden: false },
        { id: 'grok-internal-hidden', hidden: true, supportedInApi: true },
      ],
    });
    expect(models.map((m) => m.id)).toEqual(['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-build']);

    expect(decodeXaiOAuthModels({ models: [{ model_id: 'grok-4.5' }, 'grok-4.3'] }).map((m) => m.id)).toEqual([
      'grok-4.5',
      'grok-4.3',
    ]);
    expect(decodeXaiOAuthModels([{ id: 'grok-4.7' }]).map((m) => m.id)).toEqual(['grok-4.7']);
  });

  it('额度解码：兼容真实 /v1/billing?format=credits 的 config 包装、美分对象与 proto3 零值省略', () => {
    const zeroOmitted = decodeXaiOAuthBalance({
      config: {
        currentPeriod: {
          type: 'USAGE_PERIOD_TYPE_WEEKLY',
          start: '2027-01-01T00:00:00Z',
          end: '2027-01-08T00:00:00Z',
        },
        monthlyLimit: { val: '2000' },
        used: {},
        onDemandCap: { val: 5000 },
        onDemandUsed: {},
        prepaidBalance: { val: 1250 },
        isUnifiedBillingUser: true,
      },
    });
    expect(zeroOmitted.ok).toBe(true);
    if (zeroOmitted.ok) {
      expect(zeroOmitted.snapshot.plan).toBe('Unified Billing');
      expect(zeroOmitted.snapshot.available).toBe(true);
      expect(zeroOmitted.snapshot.balances).toEqual([{ currency: 'USD', total: '12.50' }]);
      expect(zeroOmitted.snapshot.windows).toEqual([
        {
          id: 'weekly',
          used_percent: 0,
          remaining_percent: 100,
          entitlement: null,
          remaining: null,
          reset_at: Math.floor(Date.parse('2027-01-08T00:00:00Z') / 1000),
          window_seconds: 7 * 86400,
          unlimited: false,
          limited: false,
        },
        {
          id: 'monthly',
          used_percent: 0,
          remaining_percent: 100,
          entitlement: 20,
          remaining: 20,
          reset_at: Math.floor(Date.parse('2027-01-08T00:00:00Z') / 1000),
          window_seconds: 30 * 86400,
          unlimited: false,
          limited: false,
        },
        {
          id: 'on_demand',
          used_percent: 0,
          remaining_percent: 100,
          entitlement: 50,
          remaining: 50,
          reset_at: Math.floor(Date.parse('2027-01-08T00:00:00Z') / 1000),
          window_seconds: null,
          unlimited: false,
          limited: false,
        },
      ]);
    }

    const withUsage = decodeXaiOAuthBalance({
      config: {
        currentPeriod: {
          type: 'USAGE_PERIOD_TYPE_WEEKLY',
          start: { seconds: '1798761600' },
          end: { seconds: '1799366400' },
        },
        creditUsagePercent: 34.5,
        prepaidBalance: {},
        isUnifiedBillingUser: true,
      },
    });
    expect(withUsage.ok).toBe(true);
    if (withUsage.ok) {
      expect(withUsage.snapshot.balances).toEqual([]);
      expect(withUsage.snapshot.windows).toHaveLength(1);
      expect(withUsage.snapshot.windows[0]).toMatchObject({
        id: 'weekly',
        used_percent: 34.5,
        remaining_percent: 65.5,
        reset_at: 1799366400,
        window_seconds: 7 * 86400,
        limited: false,
      });
    }
  });

  it('额度解码：兼容 Grok Build credits 周度百分比与月度限额响应', () => {
    const weekly = decodeXaiOAuthBalance({
      subscriptionTier: 'SuperGrok Heavy',
      usagePeriodType: 'USAGE_PERIOD_TYPE_WEEKLY',
      creditUsagePercent: 27.5,
      resetsAt: '2027-01-08T00:00:00Z',
    });
    expect(weekly.ok).toBe(true);
    if (weekly.ok) {
      expect(weekly.snapshot.plan).toBe('SuperGrok Heavy');
      expect(weekly.snapshot.available).toBe(true);
      expect(weekly.snapshot.windows).toEqual([
        {
          id: 'weekly',
          used_percent: 27.5,
          remaining_percent: 72.5,
          entitlement: null,
          remaining: null,
          reset_at: Math.floor(Date.parse('2027-01-08T00:00:00Z') / 1000),
          window_seconds: 7 * 86400,
          unlimited: false,
          limited: false,
        },
      ]);
    }

    const monthly = decodeXaiOAuthBalance({
      plan: 'SuperGrok',
      monthlyLimit: 1000,
      used: 250,
      onDemandCap: 500,
      onDemandUsed: 50,
    });
    expect(monthly.ok).toBe(true);
    if (monthly.ok) {
      expect(monthly.snapshot.windows.map((w) => [w.id, w.used_percent, w.remaining])).toEqual([
        ['monthly', 25, 750],
        ['on_demand', 10, 450],
      ]);
    }

    expect(decodeXaiOAuthBalance({}).ok).toBe(false);
  });
});
