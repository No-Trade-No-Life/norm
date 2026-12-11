/**
 * `src/json-blob-splice.ts` 单元测试：
 *   - 零拷贝视图断言（回填切片直接指向入站 `rawBytes.buffer`）；
 *   - `data:...;base64,` 头部保留在骨架中，纯 base64 零拷贝切片；
 *   - 含反斜杠转义的大文本在单层独立值、单层拼接、双层嵌套 `JSON.stringify` 下均 100% 字节等价；
 *   - 对象键名不剥离、占位符前缀碰撞确定性规避、畸形未闭合 JSON 安全回退 `null`；
 *   - `toFetchInit` 在单分片 / ReadableStream / FixedLengthStream 三种传输形态下逐字节一致。
 */
import { describe, expect, it } from 'vitest';
import {
  concatChunkedBody,
  extractJsonBlobs,
  singleChunkBody,
  spliceJsonBlobs,
  toFetchInit,
} from '../src/json-blob-splice';

const enc = new TextEncoder();
const dec = new TextDecoder();

async function readFetchBody(body: BodyInit | null | undefined): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  if (typeof body === 'string') return enc.encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ReadableStream) {
    const reader = body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      parts.push(chunk);
      total += chunk.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.byteLength;
    }
    return out;
  }
  throw new Error(`unexpected body type: ${typeof body}`);
}

describe('JsonBlobSplicer 零拷贝剥离与回填', () => {
  it('data URI 保留头部前缀于骨架，仅对纯 base64 负载零拷贝切片并支持重排回填', () => {
    const img1 = 'iVBOR' + 'A'.repeat(2048);
    const img2 = 'R0lGO' + 'B'.repeat(2048);
    const input = {
      model: 'gemini-4-neon',
      input: [
        { type: 'input_image', image_url: `data:image/png;base64,${img1}` },
        { type: 'input_image', image_url: `data:image/gif;base64,${img2}` },
      ],
    };
    const rawBytes = enc.encode(JSON.stringify(input));

    const ctx = extractJsonBlobs(rawBytes, { bodyThresholdBytes: 512, minBlobBytes: 512 });
    expect(ctx).not.toBeNull();
    expect(ctx!.blobs).toHaveLength(2);
    expect(ctx!.blobs.every((b) => !b.hasEscape)).toBe(true);

    const parsed = JSON.parse(ctx!.skeleton) as typeof input;
    // 骨架保留完整的 data:<mime>;base64, 前缀，仅替换纯 base64 负载
    expect(parsed.input[0].image_url).toBe('data:image/png;base64,__NORM_BLOB_0__');
    expect(parsed.input[1].image_url).toBe('data:image/gif;base64,__NORM_BLOB_1__');

    // 模拟重排与增删字段（如 Copilot 把图片搬到末尾 user 消息）
    const transformed = {
      model: parsed.model,
      prompt_cache_key: 'ses_123',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: parsed.input[1].image_url } },
            { type: 'image_url', image_url: { url: parsed.input[0].image_url } },
          ],
        },
      ],
    };
    const chunked = spliceJsonBlobs(JSON.stringify(transformed), ctx!);

    // 断言两个大图分片与 rawBytes 共享底层 ArrayBuffer（真零拷贝！）
    const sharedChunks = chunked.chunks.filter((c) => c.buffer === rawBytes.buffer);
    expect(sharedChunks).toHaveLength(2);
    expect(sharedChunks[0].byteLength).toBe(img2.length);
    expect(sharedChunks[1].byteLength).toBe(img1.length);

    const finalObj = JSON.parse(dec.decode(concatChunkedBody(chunked)));
    expect(finalObj).toEqual({
      model: 'gemini-4-neon',
      prompt_cache_key: 'ses_123',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/gif;base64,${img2}` } },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${img1}` } },
          ],
        },
      ],
    });
  });

  it('含反斜杠转义的大文本：单层独立值、单层拼接、双层嵌套 stringify 均 100% 字节等价', () => {
    const bigText = Array.from(
      { length: 80 },
      (_, i) => `line ${i}: "quoted" \\backslash\\ \t 中文🎉`,
    ).join('\n');
    const rawBytes = enc.encode(JSON.stringify({ text: bigText }));
    const ctx = extractJsonBlobs(rawBytes, { bodyThresholdBytes: 512, minBlobBytes: 512 });
    expect(ctx).not.toBeNull();
    expect(ctx!.blobs).toHaveLength(1);
    expect(ctx!.blobs[0].hasEscape).toBe(true);

    const parsed = JSON.parse(ctx!.skeleton) as { text: string };

    // 1. 单层独立字段（零拷贝）
    const single = spliceJsonBlobs(JSON.stringify({ content: parsed.text }), ctx!);
    expect(single.chunks.some((c) => c.buffer === rawBytes.buffer)).toBe(true);
    expect(JSON.parse(dec.decode(concatChunkedBody(single)))).toEqual({ content: bigText });

    // 2. 单层拼接（如 leadingSystem.join('\n\n')，依然零拷贝）
    const joined = spliceJsonBlobs(JSON.stringify({ content: `header\n\n${parsed.text}\n\nfooter` }), ctx!);
    expect(joined.chunks.some((c) => c.buffer === rawBytes.buffer)).toBe(true);
    expect(JSON.parse(dec.decode(concatChunkedBody(joined)))).toEqual({
      content: `header\n\n${bigText}\n\nfooter`,
    });

    // 3. 双层嵌套 JSON.stringify（通过双引号探针自动补一层转义）
    const nested = spliceJsonBlobs(JSON.stringify({ args: JSON.stringify({ code: parsed.text }) }), ctx!);
    const outer = JSON.parse(dec.decode(concatChunkedBody(nested))) as { args: string };
    expect(JSON.parse(outer.args)).toEqual({ code: bigText });
  });

  it('跳过 JSON 对象键名、自动规避骨架中的前缀碰撞、并对未闭合引号返回 null', () => {
    const hugeKey = 'k'.repeat(1024);
    const hugeVal = 'v'.repeat(1024);
    const payload = {
      note: 'skeleton already contains __NORM_BLOB_ and __NORM_BLOB_1_ markers',
      [hugeKey]: hugeVal,
    };
    const rawBytes = enc.encode(JSON.stringify(payload));
    const ctx = extractJsonBlobs(rawBytes, { bodyThresholdBytes: 512, minBlobBytes: 512 });
    expect(ctx).not.toBeNull();
    // 只有 hugeVal 被剥离，hugeKey 保持原样
    expect(ctx!.blobs).toHaveLength(1);
    expect(ctx!.prefix).toBe('__NORM_BLOB_2_');

    const parsed = JSON.parse(ctx!.skeleton) as Record<string, string>;
    expect(Object.keys(parsed)).toContain(hugeKey);
    expect(parsed[hugeKey]).toBe('__NORM_BLOB_2_0__');
    expect(parsed.note).toBe(payload.note);

    const restored = JSON.parse(dec.decode(concatChunkedBody(spliceJsonBlobs(JSON.stringify(parsed), ctx!))));
    expect(restored).toEqual(payload);

    // 畸形未闭合字符串返回 null，交回标准 JSON.parse 报 400
    const broken = enc.encode('{"a":"' + 'x'.repeat(2048));
    expect(extractJsonBlobs(broken, { bodyThresholdBytes: 512, minBlobBytes: 512 })).toBeNull();
  });

  it('toFetchInit：单分片直出 Uint8Array，多分片支持 ReadableStream 与 FixedLengthStream', async () => {
    const raw = enc.encode('{"ok":true}');
    const singleInit = toFetchInit({ 'Content-Type': 'application/json' }, singleChunkBody(raw));
    expect(singleInit.body).toBe(raw);

    const multi = {
      kind: 'norm-chunked-body' as const,
      byteLength: 11,
      chunks: [enc.encode('{"ok":'), enc.encode('true}')],
    };

    // Node ReadableStream 路径
    const streamInit = toFetchInit({ 'Content-Type': 'application/json' }, multi);
    expect(streamInit.duplex).toBe('half');
    expect((streamInit.headers as Record<string, string>)['Content-Length']).toBe('11');
    expect(dec.decode(await readFetchBody(streamInit.body))).toBe('{"ok":true}');

    // 模拟 Cloudflare Workers FixedLengthStream 路径
    let fixedExpected = -1;
    class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
      constructor(expected: number) {
        super();
        fixedExpected = expected;
      }
    }
    const g = globalThis as { FixedLengthStream?: unknown };
    const prev = g.FixedLengthStream;
    g.FixedLengthStream = FakeFixedLengthStream;
    try {
      const cfInit = toFetchInit({ 'Content-Type': 'application/json' }, multi);
      expect(fixedExpected).toBe(11);
      expect(cfInit.duplex).toBeUndefined();
      expect(dec.decode(await readFetchBody(cfInit.body))).toBe('{"ok":true}');
    } finally {
      if (prev === undefined) delete g.FixedLengthStream;
      else g.FixedLengthStream = prev;
    }
  });
});
