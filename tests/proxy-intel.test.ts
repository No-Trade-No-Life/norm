import { describe, expect, it, vi } from 'vitest';

import { parseProxyUrl } from '../src/proxy';
import {
  inspectProxyExit,
  parseCloudflareTrace,
  parseExitIntelJson,
  parseIpqueryLookup,
  parseIpureLookup,
  type ProxyExitIntel,
  type ProxyExitViaProxyFn,
} from '../src/proxy-intel';
import { probeProxyTarget, type ProxyDialer } from '../src/tunnel';

const encoder = new TextEncoder();

function createConnectOkSocket(): Socket {
  let idx = 0;
  const chunks = [encoder.encode('HTTP/1.1 200 Connection Established\r\n\r\n')];
  let closedResolve: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    closedResolve = resolve;
  });
  return {
    readable: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx < chunks.length) controller.enqueue(chunks[idx++]);
        else controller.close();
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write() {},
    }),
    opened: Promise.resolve({ remoteAddress: '127.0.0.1:8888', localAddress: '127.0.0.1:50000' }),
    closed,
    upgraded: false,
    secureTransport: 'off',
    close: async () => {
      closedResolve();
    },
    startTls: () => {
      throw new Error('not used');
    },
  };
}

describe('proxy-intel 解析器：Cloudflare trace / ipure / ipquery / JSON 持久化', () => {
  it('parseCloudflareTrace 正确解析 IPv4、IPv6 与大写国家码', () => {
    expect(parseCloudflareTrace('fl=123\nip=203.0.113.42\nloc=jp\ntls=TLSv1.3\n')).toEqual({
      ip: '203.0.113.42',
      country_code: 'JP',
    });
    expect(parseCloudflareTrace('ip=2001:db8::1\nloc=XX\n')).toEqual({
      ip: '2001:db8::1',
      country_code: 'XX',
    });
    expect(parseCloudflareTrace('ip=not-an-ip\nloc=US\n')).toBeNull();
    expect(parseCloudflareTrace('loc=US\n')).toBeNull();
  });

  it('parseIpureLookup 解析住宅/原生/纯净度/AI 分与风险标记', () => {
    const parsed = parseIpureLookup({
      ip: '153.120.1.9',
      geo: { country: 'jp', countryName: 'Japan', region: 'Tokyo', city: 'Shibuya' },
      asn: { asn: 2516, org: 'KDDI Corporation' },
      usageType: 'Residential',
      nativeType: 'Native',
      flags: {
        isHosting: false,
        isProxy: false,
        isVpn: false,
        isTor: false,
        isMobile: false,
        isRelay: false,
      },
      risk: { purity: 93.6 },
      scenarios: [
        { id: 'streaming', score: 90 },
        { id: 'ai', score: 88.2 },
      ],
      reportUrl: 'https://ipure.dev/ip/153.120.1.9',
    });
    expect(parsed).toEqual({
      ip: '153.120.1.9',
      country_code: 'JP',
      country: 'Japan',
      region: 'Tokyo',
      city: 'Shibuya',
      asn: 'AS2516',
      org: 'KDDI Corporation',
      usage_type: 'residential',
      native_type: 'native',
      purity_score: 94,
      ai_score: 88,
      flags: {
        is_datacenter: false,
        is_proxy: false,
        is_vpn: false,
        is_tor: false,
        is_mobile: false,
        is_relay: false,
      },
      source: 'ipure',
      report_url: 'https://ipure.dev/ip/153.120.1.9',
    });

    // 非法 reportUrl 自动回退默认 https://ipure.dev/ip/{ip}，hosting usageType 补齐 is_datacenter
    const fallbackReport = parseIpureLookup({
      ip: '198.51.100.12',
      usageType: 'hosting',
      flags: { isHosting: false, isVpn: true },
      risk: { purity: 140 },
      reportUrl: 'javascript:alert(1)',
    });
    expect(fallbackReport?.purity_score).toBe(100);
    expect(fallbackReport?.flags?.is_datacenter).toBe(true);
    expect(fallbackReport?.flags?.is_vpn).toBe(true);
    expect(fallbackReport?.report_url).toBe('https://ipure.dev/ip/198.51.100.12');
  });

  it('parseIpqueryLookup 将 risk_score 转换为 purity_score 并映射多维标志', () => {
    const parsed = parseIpqueryLookup({
      ip: '198.51.100.55',
      location: { country_code: 'us', country: 'United States', state: 'California', city: 'San Jose' },
      isp: { asn: 'AS15169', org: 'Google LLC' },
      risk: {
        is_datacenter: true,
        is_proxy: true,
        is_vpn: false,
        is_tor: false,
        is_mobile: false,
        risk_score: 65,
      },
    });
    expect(parsed).toEqual({
      ip: '198.51.100.55',
      country_code: 'US',
      country: 'United States',
      region: 'California',
      city: 'San Jose',
      asn: 'AS15169',
      org: 'Google LLC',
      usage_type: 'hosting',
      native_type: null,
      purity_score: 35,
      ai_score: null,
      flags: {
        is_datacenter: true,
        is_proxy: true,
        is_vpn: false,
        is_tor: false,
        is_mobile: false,
        is_relay: false,
      },
      source: 'ipquery',
      report_url: null,
    });
  });

  it('parseExitIntelJson 安全反序列化并在损坏或未知来源时返回 null', () => {
    const sample: ProxyExitIntel = {
      ip: '203.0.113.10',
      country_code: 'SG',
      country: 'Singapore',
      region: null,
      city: 'Singapore',
      asn: 'AS13335',
      org: 'Cloudflare',
      usage_type: 'hosting',
      native_type: 'broadcast',
      purity_score: 70,
      ai_score: 82,
      flags: {
        is_datacenter: true,
        is_proxy: false,
        is_vpn: false,
        is_tor: false,
        is_mobile: false,
        is_relay: false,
      },
      source: 'ipure',
      report_url: 'https://ipure.dev/ip/203.0.113.10',
    };
    expect(parseExitIntelJson(JSON.stringify(sample))).toEqual(sample);
    expect(parseExitIntelJson('')).toBeNull();
    expect(parseExitIntelJson('{broken')).toBeNull();
    expect(parseExitIntelJson(JSON.stringify({ ip: '1.1.1.1', source: 'unknown' }))).toBeNull();
  });
});

describe('inspectProxyExit 降级管道与 probeProxyTarget 隔离边界', () => {
  const proxy = parseProxyUrl('http://proxy.example.com:8888')!;
  const target = { host: 'api.openai.com', port: 443 };

  it('主源 ipure 成功时优先返回 ipure，并用 cloudflare trace 补全缺失国家码', async () => {
    const fetchViaProxyFn: ProxyExitViaProxyFn = async ({ url }) => {
      if (url.includes('ipure.dev')) {
        return new Response(
          JSON.stringify({
            ip: '198.51.100.3',
            geo: { countryName: 'Japan', city: 'Tokyo' },
            asn: { asn: 4713, org: 'NTT' },
            usageType: 'isp',
            nativeType: 'native',
            risk: { purity: 91 },
            scenarios: [{ id: 'ai', score: 95 }],
            flags: {},
          }),
          { status: 200 },
        );
      }
      return new Response('ip=198.51.100.3\nloc=JP\n', { status: 200 });
    };
    const directFetch = vi.fn();

    const result = await inspectProxyExit({
      proxy,
      fetchViaProxyFn,
      directFetch: directFetch as unknown as typeof fetch,
    });
    expect(result?.source).toBe('ipure');
    expect(result?.ip).toBe('198.51.100.3');
    expect(result?.country_code).toBe('JP');
    expect(result?.purity_score).toBe(91);
    expect(result?.ai_score).toBe(95);
    expect(directFetch).not.toHaveBeenCalled();
  });

  it('主源 ipure 429 限流时自动降级到 cloudflare + ipquery 补全多维画像', async () => {
    const fetchViaProxyFn: ProxyExitViaProxyFn = async ({ url }) => {
      if (url.includes('ipure.dev')) return new Response('rate limited', { status: 429 });
      return new Response('ip=203.0.113.99\nloc=US\n', { status: 200 });
    };
    const directFetch = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain('203.0.113.99');
      return new Response(
        JSON.stringify({
          ip: '203.0.113.99',
          location: { country_code: 'US', country: 'United States', city: 'Ashburn' },
          isp: { asn: 'AS14618', org: 'Amazon.com' },
          risk: { is_datacenter: true, is_proxy: false, is_vpn: false, is_tor: false, is_mobile: false, risk_score: 40 },
        }),
        { status: 200 },
      );
    });

    const result = await inspectProxyExit({
      proxy,
      fetchViaProxyFn,
      directFetch: directFetch as unknown as typeof fetch,
    });
    expect(result?.source).toBe('ipquery');
    expect(result?.ip).toBe('203.0.113.99');
    expect(result?.country_code).toBe('US');
    expect(result?.city).toBe('Ashburn');
    expect(result?.purity_score).toBe(60);
    expect(result?.flags?.is_datacenter).toBe(true);
  });

  it('ipure 与 ipquery 均失败但 cloudflare trace 成功时退回最小出口 IP 与国家码', async () => {
    const fetchViaProxyFn: ProxyExitViaProxyFn = async ({ url }) => {
      if (url.includes('ipure.dev')) throw new Error('network error');
      return new Response('ip=198.51.100.88\nloc=TW\n', { status: 200 });
    };
    const directFetch = vi.fn(async () => new Response('down', { status: 503 }));

    const result = await inspectProxyExit({
      proxy,
      fetchViaProxyFn,
      directFetch: directFetch as unknown as typeof fetch,
    });
    expect(result).toMatchObject({
      ip: '198.51.100.88',
      country_code: 'TW',
      source: 'cloudflare',
      purity_score: null,
      flags: null,
    });
  });

  it('probeProxyTarget 默认不执行出口检测；显式启用时画像抛错绝不反噬连通性', async () => {
    const dialOk: ProxyDialer = () => createConnectOkSocket();
    const spyInspector = vi.fn(async () => null);

    // 默认 inspectExit = false
    const defaultProbe = await probeProxyTarget({
      proxy,
      target,
      dial: dialOk,
      inspectExitFn: spyInspector,
    });
    expect(defaultProbe.ok).toBe(true);
    expect(defaultProbe.exit).toBeNull();
    expect(spyInspector).not.toHaveBeenCalled();

    // 显式启用且成功拿到画像
    const mockExit: ProxyExitIntel = {
      ip: '203.0.113.5',
      country_code: 'JP',
      country: 'Japan',
      region: 'Tokyo',
      city: 'Tokyo',
      asn: 'AS38136',
      org: 'Example Net',
      usage_type: 'residential',
      native_type: 'native',
      purity_score: 95,
      ai_score: 92,
      flags: {
        is_datacenter: false,
        is_proxy: false,
        is_vpn: false,
        is_tor: false,
        is_mobile: false,
        is_relay: false,
      },
      source: 'ipure',
      report_url: 'https://ipure.dev/ip/203.0.113.5',
    };
    const withExit = await probeProxyTarget({
      proxy,
      target,
      dial: dialOk,
      inspectExit: true,
      inspectExitFn: async () => mockExit,
    });
    expect(withExit.ok).toBe(true);
    expect(withExit.exit).toEqual(mockExit);

    // 画像源抛异常仍返回 ok: true, exit: null
    const throwingProbe = await probeProxyTarget({
      proxy,
      target,
      dial: dialOk,
      inspectExit: true,
      inspectExitFn: async () => {
        throw new Error('upstream intel timeout');
      },
    });
    expect(throwingProbe.ok).toBe(true);
    expect(throwingProbe.stage).toBe('ok');
    expect(throwingProbe.exit).toBeNull();
  });
});
