import { describe, expect, it } from 'vitest';
import { ProxyError } from 'workers-fetch-proxy';

import {
  createChainedSink,
  proxyCredentialsFrom,
  stripHopByHopHeaders,
  translateProxyError,
  writeInChunks,
} from '../src/tunnel';
import { parseProxyUrl } from '../src/proxy';

describe('隧道里的请求体写入', () => {
  const collect = async (size: number) => {
    const chunks: Uint8Array[] = [];
    const body = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) body[i] = i % 251;
    await writeInChunks(async (chunk) => {
      chunks.push(chunk.slice());
      return undefined;
    }, body);
    return { chunks, body };
  };

  it('按 16 KiB 分块，且拼回去与原文逐字节相同', async () => {
    const { chunks, body } = await collect(64 * 1024);
    expect(chunks.map((c) => c.byteLength)).toEqual([16384, 16384, 16384, 16384]);
    const joined = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
    let at = 0;
    for (const c of chunks) {
      joined.set(c, at);
      at += c.byteLength;
    }
    expect(joined).toEqual(body);
  });

  it('小请求体一次写完，不多切', async () => {
    const { chunks } = await collect(100);
    expect(chunks.map((c) => c.byteLength)).toEqual([100]);
  });

  it('空请求体不写任何字节', async () => {
    const { chunks } = await collect(0);
    expect(chunks).toEqual([]);
  });
});

describe('createChainedSink：16 KiB 背压与底层写错误传播', () => {
  it('每 16 KiB 等待前一块真正写入底层 socket 后再推下一块（严守顺序、不并发挤爆队列）', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const written: number[] = [];

    const sink = createChainedSink({
      write: async (bytes) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        written.push(bytes.byteLength);
        inFlight -= 1;
      },
    });

    const fakeTls = {
      write: (plain: Uint8Array) => {
        // 模拟 subtls 同步回调向底层 socket 写密文。
        sink.enqueue(plain.slice());
      },
    };

    await sink.writeThrough(fakeTls, new Uint8Array(40 * 1024));
    expect(maxInFlight).toBe(1);
    expect(written).toEqual([16384, 16384, 8192]);
  });

  it('底层 socket 写失败时及时向上抛出错误，不再继续写剩余大块', async () => {
    let calls = 0;
    const sink = createChainedSink({
      write: async () => {
        calls += 1;
        if (calls === 2) throw new Error('socket broken pipe');
      },
    });

    const fakeTls = {
      write: (plain: Uint8Array) => sink.enqueue(plain),
    };

    await expect(sink.writeThrough(fakeTls, new Uint8Array(64 * 1024))).rejects.toThrow('socket broken pipe');
    expect(calls).toBe(2);
  });
});

describe('proxyCredentialsFrom：从 ProxyTarget 还原 workers-fetch-proxy 凭据', () => {
  it('无认证代理不带 username / password', () => {
    const target = parseProxyUrl('https://proxy.example.com:50443');
    expect(target).not.toBeNull();
    expect(proxyCredentialsFrom(target!)).toEqual({ host: 'proxy.example.com', port: 50443 });
  });

  it('保留密码中包含的冒号与特殊字符', () => {
    const target = parseProxyUrl('https://alice:p%3Ass%3Aword@proxy.example.com:50443');
    expect(target).not.toBeNull();
    expect(proxyCredentialsFrom(target!)).toEqual({
      host: 'proxy.example.com',
      port: 50443,
      username: 'alice',
      password: 'p:ss:word',
    });
  });
});

describe('translateProxyError：翻译 ProxyError 为面向排障的中文诊断语', () => {
  it('401 与 407 分开提示密码错误与缺少凭据', () => {
    const err401 = translateProxyError(
      new ProxyError('HTTP proxy refused CONNECT to api.githubcopilot.com:443: 401 Unauthorized'),
    );
    expect(err401).toBeInstanceOf(Error);
    expect((err401 as Error).message).toContain('代理拒绝了凭据');
    expect((err401 as Error).message).toContain('401 Unauthorized');

    const err407 = translateProxyError(
      new ProxyError('HTTP proxy refused CONNECT to api.githubcopilot.com:443: 407 Proxy Authentication Required'),
    );
    expect(err407).toBeInstanceOf(Error);
    expect((err407 as Error).message).toContain('代理要求认证');
    expect((err407 as Error).message).toContain('407 Proxy Authentication Required');
  });

  it('其他状态码与非 ProxyError 保留原语义', () => {
    const err403 = translateProxyError(new ProxyError('HTTP proxy refused CONNECT to example.com:443: 403 Forbidden'));
    expect((err403 as Error).message).toContain('代理拒绝隧道：HTTP/1.1 403 Forbidden');

    const plain = new Error('connection reset');
    expect(translateProxyError(plain)).toBe(plain);
  });
});

describe('stripHopByHopHeaders：剥离 HTTP/1.1 逐跳响应头', () => {
  it('去掉 transfer-encoding / connection / content-length / keep-alive，保留其余业务头', async () => {
    const raw = new Response('data: ok\n\n', {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Transfer-Encoding': 'chunked',
        Connection: 'keep-alive',
        'Content-Length': '10',
        'Keep-Alive': 'timeout=5',
        'X-Request-Id': 'req_123',
      },
    });
    const cleaned = stripHopByHopHeaders(raw);
    expect(cleaned.headers.get('content-type')).toBe('text/event-stream');
    expect(cleaned.headers.get('x-request-id')).toBe('req_123');
    expect(cleaned.headers.has('transfer-encoding')).toBe(false);
    expect(cleaned.headers.has('connection')).toBe(false);
    expect(cleaned.headers.has('content-length')).toBe(false);
    expect(cleaned.headers.has('keep-alive')).toBe(false);
    expect(await cleaned.text()).toBe('data: ok\n\n');
  });

  it('不含逐跳头时直接返回原响应对象', () => {
    const raw = new Response('ok', { headers: { 'Content-Type': 'text/plain' } });
    expect(stripHopByHopHeaders(raw)).toBe(raw);
  });
});
