import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { Identity } from '../src/auth';
import type { Env } from '../src/env';
import { HttpError } from '../src/http';
import { analyticsPublicRoutes, analyticsSignedRoutes, normalizeBucket } from '../src/routes/analytics';

type RecordedCall = { query: string; params?: AnalyticsSQLQuery['params'] };

function mockAnalyticsSql(
  handler: (req: AnalyticsSQLQuery, callIndex: number) => Promise<Record<string, unknown>[]> | Record<string, unknown>[],
) {
  const calls: RecordedCall[] = [];
  const binding: AnalyticsSQLBinding = {
    async query<T extends Record<string, unknown>>(req: AnalyticsSQLQuery) {
      const idx = calls.length;
      calls.push({ query: req.query, params: req.params });
      const data = (await handler(req, idx)) as T[];
      return {
        data,
        rows: data.length,
        statistics: { elapsed_ms: 5, rows_read: data.length, bytes_read: 1024 },
      };
    },
  };
  return { binding, calls };
}

function makeSignedApp(address: string, binding?: AnalyticsSQLBinding) {
  const app = new Hono<{ Bindings: Env; Variables: { principal: Identity } }>();
  app.use('*', async (c, next) => {
    c.set('principal', { address, opened: false });
    await next();
  });
  app.route('/analytics', analyticsSignedRoutes);
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    return c.json({ error: 'internal_error', message: String(err) }, 500);
  });
  const env = { ANALYTICS_SQL: binding } as unknown as Env;
  const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
  return (path: string) => app.fetch(new Request(`https://norm.test${path}`), env, ctx);
}

function makePublicApp(binding?: AnalyticsSQLBinding) {
  const app = new Hono<{ Bindings: Env }>();
  app.route('/public', analyticsPublicRoutes);
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.code, message: err.message }, err.status as 400);
    return c.json({ error: 'internal_error', message: String(err) }, 500);
  });
  const env = { ANALYTICS_SQL: binding } as unknown as Env;
  const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
  return (path: string) => app.fetch(new Request(`https://norm.test${path}`), env, ctx);
}

describe('Analytics SQL 只读路由', () => {
  it('normalizeBucket 规范化 ClickHouse 时间字符串与时间戳为 UTC ISO', () => {
    expect(normalizeBucket('2026-12-06 14:00:00')).toBe('2026-12-06T14:00:00Z');
    expect(normalizeBucket('2026-12-06')).toBe('2026-12-06T00:00:00Z');
    expect(normalizeBucket('2026-12-06T14:00:00Z')).toBe('2026-12-06T14:00:00Z');
    expect(normalizeBucket(1_765_000_000)).toBe(new Date(1_765_000_000 * 1000).toISOString());
  });

  it('未绑定 ANALYTICS_SQL 时所有接口优雅降级返回 enabled: false', async () => {
    const signed = makeSignedApp('AddrUser111111111111111111111111111111111111', undefined);
    const pub = makePublicApp(undefined);

    for (const path of [
      '/analytics/usage/series',
      '/analytics/usage/breakdown',
      '/analytics/usage/stability',
      '/analytics/usage/efficiency',
      '/analytics/earnings',
    ]) {
      const res = await signed(path);
      expect(res.status).toBe(200);
      expect((await res.json() as { enabled: boolean }).enabled).toBe(false);
    }

    for (const path of ['/public/hosts', '/public/market', '/public/traffic', '/public/model?model=gpt-4o-mini']) {
      const res = await pub(path);
      expect(res.status).toBe(200);
      expect((await res.json() as { enabled: boolean }).enabled).toBe(false);
    }
  });

  it('个人消费走势严格按 index1 隔离，TTFT 仅过滤 double4=1 且合并输出正确口径', async () => {
    const addr = 'AddrUser111111111111111111111111111111111111';
    const { binding, calls } = mockAnalyticsSql((req) => {
      if (req.query.includes('double4 = 1')) {
        return [{ bucket: '2026-12-06 00:00:00', streamed_requests: 8, p50_ttft_ms: 120.4, p95_ttft_ms: 410.9 }];
      }
      return [
        {
          bucket: '2026-12-06 00:00:00',
          requests: 10,
          ok_requests: 9,
          gas_billed_nanos: 30_000,
          token_billed_nanos: 500_000,
          owned_token_nanos: 100_000,
          market_token_nanos: 400_000,
          input_tokens: 10_000,
          cached_tokens: 6_000,
          output_tokens: 2_000,
          audio_ms: 0,
          audio_characters: 0,
          image_count: 1,
          image_pixels: 1_048_576,
          search_requests: 2,
          p50_latency_ms: 900,
          p95_latency_ms: 2100,
          tps_tokens: 2_000,
          tps_ms: 40_000,
          traffic_bytes: 184_320,
          traffic_measured_requests: 8,
        },
      ];
    });

    const signed = makeSignedApp(addr, binding);
    const res = await signed('/analytics/usage/series?window=30d&model=gpt-4o-mini');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { enabled: boolean; series: Array<Record<string, unknown>> };
    expect(body.enabled).toBe(true);
    expect(body.series).toHaveLength(1);
    expect(body.series[0]).toMatchObject({
      bucket: '2026-12-06T00:00:00Z',
      requests: 10,
      ok_requests: 9,
      error_requests: 1,
      owned_token_nanos: 100_000,
      market_token_nanos: 400_000,
      cache_hit_rate: 0.6,
      p50_ttft_ms: 120,
      p95_ttft_ms: 411,
      tps: 50,
      traffic_bytes: 184_320,
      traffic_measured_requests: 8,
    });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.query).toContain('events.analyticsEngine."norm_requests"');
      expect(call.query).toContain('index1 = $address');
      expect(call.query).not.toMatch(/accountTag|zoneTag|FORMAT\s+/i);
      expect(call.query).not.toContain('_sample_interval');
      expect((call.params as Record<string, unknown>).address).toBe(addr);
      expect((call.params as Record<string, unknown>).model).toBe('gpt-4o-mini');
    }
  });

  it('卖方供给收益强制按 blob3 = $address AND index1 != $address 剔除自转自', async () => {
    const seller = 'SellerAddr1111111111111111111111111111111111';
    const { binding, calls } = mockAnalyticsSql(() => []);
    const signed = makeSignedApp(seller, binding);
    const res = await signed('/analytics/earnings?window=7d');
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.query).toContain('blob3 = $address AND index1 != $address');
      expect((call.params as Record<string, unknown>).address).toBe(seller);
    }
  });

  it('公开看板端点绝不查询或泄露个人与凭证标识列（index1 / blob1..4），并在 retryable 错时自动重试一次', async () => {
    let failedOnce = false;
    const { binding, calls } = mockAnalyticsSql((req) => {
      if (!failedOnce && req.query.includes('blob5 AS host')) {
        failedOnce = true;
        const err = new Error('transient clickhouse overload') as Error & { retryable?: boolean };
        err.retryable = true;
        throw err;
      }
      if (req.query.includes('toStartOfDay')) return [];
      if (req.query.includes('double4 = 1')) return [];
      return [
        {
          host: 'api.openai.com',
          requests: 120,
          ok_requests: 118,
          err_429: 2,
          err_5xx: 0,
          p50_latency_ms: 850,
          p95_latency_ms: 1950,
          tps_tokens: 12_000,
          tps_ms: 200_000,
        },
      ];
    });

    const pub = makePublicApp(binding);
    const res = await pub('/public/hosts?window=7d');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { enabled: boolean; hosts: Array<{ host: string; tps: number }> };
    expect(body.enabled).toBe(true);
    expect(body.hosts[0]).toMatchObject({ host: 'api.openai.com', tps: 60 });
    expect(failedOnce).toBe(true);

    // 额外核对 /public/market 与 /public/model
    const mRes = await pub('/public/market?window=7d');
    expect(mRes.status).toBe(200);
    const badModel = await pub('/public/model');
    expect(badModel.status).toBe(400);
    const okModel = await pub('/public/model?model=gpt-4o-mini&window=7d');
    expect(okModel.status).toBe(200);
    const trafficRes = await pub('/public/traffic?window=24h');
    expect(trafficRes.status).toBe(200);

    for (const call of calls) {
      expect(call.query).not.toMatch(/\b(index1|blob1|blob2|blob3|blob4)\b/);
      expect(call.query).not.toMatch(/accountTag|zoneTag|FORMAT\s+/i);
    }
  });

  it('消费拆解与全站流量走势正确聚合 double20 并按已计量请求计算均值', async () => {
    const addr = 'AddrUser111111111111111111111111111111111111';
    const { binding: signedBinding, calls: signedCalls } = mockAnalyticsSql(() => [
      {
        key: 'gpt-4o-mini',
        requests: 20,
        ok_requests: 19,
        gas_billed_nanos: 60_000,
        token_billed_nanos: 900_000,
        owned_token_nanos: 100_000,
        market_token_nanos: 800_000,
        input_tokens: 20_000,
        cached_tokens: 10_000,
        output_tokens: 4_000,
        p50_latency_ms: 800,
        p95_latency_ms: 1900,
        tps_tokens: 4_000,
        tps_ms: 80_000,
        traffic_bytes: 512_000,
        traffic_measured_requests: 16,
      },
    ]);
    const signed = makeSignedApp(addr, signedBinding);
    const breakdownRes = await signed('/analytics/usage/breakdown?window=7d&by=model');
    expect(breakdownRes.status).toBe(200);
    const breakdownBody = (await breakdownRes.json()) as {
      enabled: boolean;
      items: Array<Record<string, unknown>>;
    };
    expect(breakdownBody.enabled).toBe(true);
    expect(breakdownBody.items[0]).toMatchObject({
      key: 'gpt-4o-mini',
      traffic_bytes: 512_000,
      traffic_measured_requests: 16,
    });
    expect(signedCalls[0]?.query).toContain('SUM(double20) AS traffic_bytes');

    const { binding: pubBinding, calls: pubCalls } = mockAnalyticsSql(() => [
      {
        bucket: '2026-12-30 12:00:00',
        requests: 100,
        measured_requests: 0,
        traffic_bytes: 0,
      },
      {
        bucket: '2026-12-30 13:00:00',
        requests: 50,
        measured_requests: 40,
        traffic_bytes: 400_000,
      },
    ]);
    const pub = makePublicApp(pubBinding);
    const trafficRes = await pub('/public/traffic?window=24h');
    expect(trafficRes.status).toBe(200);
    const trafficBody = (await trafficRes.json()) as {
      enabled: boolean;
      window: string;
      bucket: string;
      total_traffic_bytes: number;
      total_requests: number;
      measured_requests: number;
      avg_bytes_per_request: number | null;
      series: Array<Record<string, unknown>>;
    };
    expect(trafficBody).toMatchObject({
      enabled: true,
      window: '24h',
      bucket: '1h',
      total_traffic_bytes: 400_000,
      total_requests: 150,
      measured_requests: 40,
      avg_bytes_per_request: 10_000,
    });
    expect(trafficBody.series[0]).toMatchObject({
      bucket: '2026-12-30T12:00:00Z',
      requests: 100,
      measured_requests: 0,
      traffic_bytes: 0,
      avg_bytes_per_request: null,
    });
    expect(trafficBody.series[1]).toMatchObject({
      bucket: '2026-12-30T13:00:00Z',
      requests: 50,
      measured_requests: 40,
      traffic_bytes: 400_000,
      avg_bytes_per_request: 10_000,
    });
    expect(pubCalls[0]?.query).not.toMatch(/\b(index1|blob1|blob2|blob3|blob4)\b/);
  });
});
