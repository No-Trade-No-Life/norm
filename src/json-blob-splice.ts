/**
 * 大请求体零拷贝 JSON 字面量剥离与流式回填。
 *
 * 为什么需要它：
 *   一份 22 MiB 的多图会话请求里，真正需要 Norm 解析与改写的 JSON 骨架通常只有几十 KB，
 *   其余 99.5% 全是透传给上游的巨型字符串字面量（如 `data:image/png;base64,...` 或大段工具输出）。
 *   在 Cloudflare Workers 128 MiB isolate 堆限制下，只要让大字面量进入 `TextDecoder` / `JSON.parse` /
 *   `JSON.stringify`，堆内存立刻放大到 2–3× 甚至更高，极易触发 128 MiB 软驱逐导致 30s 断流。
 *
 * 做法：
 *   1. `extractJsonBlobs(rawBytes)`：单遍线性扫描原始 `Uint8Array`，只剥离长度 ≥ 阈值的 JSON
 *      字符串值（跳过对象 key；遇到 `data:...;base64,` 保留头部前缀仅剥离纯 base64 负载），
 *      产出几十 KB 的紧凑 JSON 骨架与零拷贝字节偏移表。
 *   2. Norm 全部既有逻辑（路由、鉴权、会话键、字段改写、跨方言/Copilot 转译）照常在几十 KB
 *      骨架对象上执行，内存 < 1 MiB、CPU < 1 ms。
 *   3. `spliceJsonBlobs(serializedSkeleton, ctx)`：把出口骨架中的占位符原地替换为
 *      `rawBytes.subarray(start, end)` 零拷贝视图，产出精确已知 `byteLength` 的 `ChunkedBody`；
 *      对含反斜杠转义的大文本，占位符内嵌一枚双引号 `"`，天然随 `JSON.stringify` 层数自动区分
 *      单层直通与双层嵌套转义，保证数学上 100% 字节等价。
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 入站总字节低于此阈值直接走普通字符串路径，避免对常规小请求做字节扫描。 */
export const BLOB_SPLICE_BODY_THRESHOLD_BYTES = 256 * 1024;

/** 单个 JSON 字符串值达到此字节长度才剥离。 */
export const BLOB_LITERAL_MIN_BYTES = 32 * 1024;

/** 零拷贝分片请求体：精确总字节数 + 顺序字节视图切片。 */
export type ChunkedBody = {
  readonly kind: 'norm-chunked-body';
  readonly byteLength: number;
  readonly chunks: ReadonlyArray<Uint8Array>;
};

export function isChunkedBody(value: unknown): value is ChunkedBody {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { kind?: unknown }).kind === 'norm-chunked-body' &&
    typeof (value as { byteLength?: unknown }).byteLength === 'number' &&
    Array.isArray((value as { chunks?: unknown }).chunks)
  );
}

export type BlobSlice = {
  /** 在 `rawBytes` 中的起始偏移（不含 JSON 起始引号，若为 data URI 则跳过 `;base64,` 头部）。 */
  readonly start: number;
  /** 在 `rawBytes` 中的结束偏移（不含 JSON 结束引号）。 */
  readonly end: number;
  /** 原字面量切片内是否包含反斜杠 `\` 转义序列。 */
  readonly hasEscape: boolean;
};

export type JsonBlobContext = {
  readonly rawBytes: Uint8Array;
  readonly blobs: ReadonlyArray<BlobSlice>;
  /** 占位符前缀，如 `__NORM_BLOB_`（确认与非剥离骨架无碰撞）。 */
  readonly prefix: string;
  /** 仅包含几十 KB 骨架的合法 JSON 文本。 */
  skeleton: string;
};

export type ExtractBlobOptions = {
  bodyThresholdBytes?: number;
  minBlobBytes?: number;
};

const QUOTE = 0x22; // "
const BACKSLASH = 0x5c; // \
const COLON = 0x3a; // :

function isJsonWhitespace(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

/**
 * 若 JSON 字符串内容以 `data:...;base64,` 开头（检查前 128 字节），返回 `;base64,` 之后的偏移，
 * 这样骨架保留完整的 `data:<mime>;base64,` 前缀，后续任何方言或媒体类型识别都能透明工作。
 */
function dataUriBase64Offset(bytes: Uint8Array, start: number, end: number): number | null {
  const maxHead = Math.min(end, start + 128);
  if (maxHead - start < 13) return null;
  // "data:" = 0x64 0x61 0x74 0x61 0x3a
  if (
    bytes[start] !== 0x64 ||
    bytes[start + 1] !== 0x61 ||
    bytes[start + 2] !== 0x74 ||
    bytes[start + 3] !== 0x61 ||
    bytes[start + 4] !== 0x3a
  ) {
    return null;
  }
  // 匹配 ";base64," (8 bytes: 0x3b 0x62 0x61 0x73 0x65 0x36 0x34 0x2c)
  for (let i = start + 5; i + 8 <= maxHead; i += 1) {
    if (
      bytes[i] === 0x3b &&
      bytes[i + 1] === 0x62 &&
      bytes[i + 2] === 0x61 &&
      bytes[i + 3] === 0x73 &&
      bytes[i + 4] === 0x65 &&
      bytes[i + 5] === 0x36 &&
      bytes[i + 6] === 0x34 &&
      bytes[i + 7] === 0x2c
    ) {
      return i + 8;
    }
  }
  return null;
}

/** 检查切片范围 `[start, end)` 中是否存在反斜杠。 */
function containsBackslash(bytes: Uint8Array, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    if (bytes[i] === BACKSLASH) return true;
  }
  return false;
}

/** 检查给定 ASCII 子串是否出现在若干字节切片中的任意一段里（用于保证占位符前缀确定性无碰撞）。 */
function slicesContainAscii(bytes: Uint8Array, ranges: ReadonlyArray<readonly [number, number]>, needle: string): boolean {
  const n = encoder.encode(needle);
  const nLen = n.length;
  for (const [start, end] of ranges) {
    if (end - start < nLen) continue;
    outer: for (let i = start; i <= end - nLen; i += 1) {
      if (bytes[i] !== n[0]) continue;
      for (let j = 1; j < nLen; j += 1) {
        if (bytes[i + j] !== n[j]) continue outer;
      }
      return true;
    }
  }
  return false;
}

/**
 * 单遍扫描原始 JSON 字节流，将所有超长字符串值剥离为极短占位符。
 * 若请求小于阈值、不存在大字面量或 JSON 引号未闭合（交回标准 `JSON.parse` 报 400），返回 `null`。
 */
export function extractJsonBlobs(rawBytes: Uint8Array, options?: ExtractBlobOptions): JsonBlobContext | null {
  const bodyThreshold = options?.bodyThresholdBytes ?? BLOB_SPLICE_BODY_THRESHOLD_BYTES;
  const minBlob = options?.minBlobBytes ?? BLOB_LITERAL_MIN_BYTES;
  if (rawBytes.byteLength < bodyThreshold) return null;

  const len = rawBytes.byteLength;
  const blobs: BlobSlice[] = [];

  let i = 0;
  while (i < len) {
    if (rawBytes[i] !== QUOTE) {
      i += 1;
      continue;
    }
    const contentStart = i + 1;
    let j = contentStart;
    let hasEscape = false;
    while (j < len) {
      const b = rawBytes[j];
      if (b === BACKSLASH) {
        hasEscape = true;
        j += 2;
        continue;
      }
      if (b === QUOTE) break;
      j += 1;
    }
    // 未闭合字符串：交给标准 JSON.parse 走统一 400 错误路径
    if (j >= len) return null;

    const contentEnd = j;
    i = contentEnd + 1;

    if (contentEnd - contentStart < minBlob) continue;

    // 跳过 JSON 对象键名（紧跟非空白字节为 `:`）
    let k = i;
    while (k < len && isJsonWhitespace(rawBytes[k])) k += 1;
    if (k < len && rawBytes[k] === COLON) continue;

    // 若为 data:...;base64,... 则把头部留在骨架里，仅剥离纯 base64 负载
    const base64Start = dataUriBase64Offset(rawBytes, contentStart, contentEnd);
    if (base64Start !== null) {
      if (contentEnd - base64Start < minBlob) continue;
      blobs.push({
        start: base64Start,
        end: contentEnd,
        hasEscape: hasEscape && containsBackslash(rawBytes, base64Start, contentEnd),
      });
    } else {
      blobs.push({
        start: contentStart,
        end: contentEnd,
        hasEscape,
      });
    }
  }

  if (blobs.length === 0) return null;

  // 收集非剥离的骨架字节区间，并选出绝对无碰撞的确定性前缀
  const keepRanges: Array<readonly [number, number]> = [];
  let cursor = 0;
  for (const blob of blobs) {
    if (blob.start > cursor) keepRanges.push([cursor, blob.start]);
    cursor = blob.end;
  }
  if (cursor < len) keepRanges.push([cursor, len]);

  let prefix = '__NORM_BLOB_';
  let suffixAttempt = 1;
  while (slicesContainAscii(rawBytes, keepRanges, prefix)) {
    prefix = `__NORM_BLOB_${suffixAttempt}_`;
    suffixAttempt += 1;
  }

  // 组装几十 KB 的紧凑骨架字节并解码为 JSON 字符串：
  //   - 无反斜杠字面量：写入 `${prefix}${idx}__`
  //   - 含反斜杠字面量：写入 `${prefix}\"${idx}__`（经 JSON.parse 后字符串含一枚 `"` 探针，
  //     在出口骨架里单层 stringify 仍表现为 `\"`，双层 stringify 表现为 `\\\"`）
  const tokenBytes = blobs.map((blob, idx) =>
    encoder.encode(blob.hasEscape ? `${prefix}\\"${idx}__` : `${prefix}${idx}__`),
  );

  let skeletonLen = 0;
  for (const [s, e] of keepRanges) skeletonLen += e - s;
  for (const tok of tokenBytes) skeletonLen += tok.byteLength;

  const skeletonBuf = new Uint8Array(skeletonLen);
  let outOffset = 0;
  cursor = 0;
  for (let idx = 0; idx < blobs.length; idx += 1) {
    const blob = blobs[idx];
    if (blob.start > cursor) {
      const seg = rawBytes.subarray(cursor, blob.start);
      skeletonBuf.set(seg, outOffset);
      outOffset += seg.byteLength;
    }
    const tok = tokenBytes[idx];
    skeletonBuf.set(tok, outOffset);
    outOffset += tok.byteLength;
    cursor = blob.end;
  }
  if (cursor < len) {
    const tail = rawBytes.subarray(cursor, len);
    skeletonBuf.set(tail, outOffset);
  }

  return {
    rawBytes,
    blobs,
    prefix,
    skeleton: decoder.decode(skeletonBuf),
  };
}

/** 对已经是 1 层 JSON 字符串内容的字节切片再做一层 JSON 转义（仅在罕见的双层 stringify 场景调用）。 */
function escapeJsonLayerOnce(bytes: Uint8Array): Uint8Array {
  let extra = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i];
    if (b === QUOTE || b === BACKSLASH) extra += 1;
  }
  if (extra === 0) return bytes;
  const out = new Uint8Array(bytes.byteLength + extra);
  let j = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i];
    if (b === QUOTE || b === BACKSLASH) {
      out[j] = BACKSLASH;
      j += 1;
    }
    out[j] = b;
    j += 1;
  }
  return out;
}

/**
 * 将序列化后的出口骨架 JSON 中的占位符原地零拷贝回填为原始 `Uint8Array` 切片。
 * 不拼接大字符串、不复制大字节数组，产出精确 `byteLength` 的 `ChunkedBody`。
 */
export function spliceJsonBlobs(serializedSkeleton: string, ctx: JsonBlobContext): ChunkedBody {
  const { rawBytes, blobs, prefix } = ctx;
  const chunks: Uint8Array[] = [];
  let byteLength = 0;

  const pushBytes = (bytes: Uint8Array) => {
    if (bytes.byteLength === 0) return;
    chunks.push(bytes);
    byteLength += bytes.byteLength;
  };

  let cursor = 0;
  const prefixLen = prefix.length;
  const totalLen = serializedSkeleton.length;

  while (cursor < totalLen) {
    const hit = serializedSkeleton.indexOf(prefix, cursor);
    if (hit < 0) {
      pushBytes(encoder.encode(serializedSkeleton.slice(cursor)));
      break;
    }

    let p = hit + prefixLen;
    let escapeLayers = 0;

    // 识别 `hasEscape` 占位符的 `"` 探针层数：
    //   - 单层 JSON.stringify: `\"`（2 chars）→ escapeLayers = 1（零拷贝直塞）
    //   - 双层 JSON.stringify: `\\\"`（4 chars）→ escapeLayers = 2（补一层转义）
    if (p + 1 < totalLen && serializedSkeleton[p] === '\\' && serializedSkeleton[p + 1] === '"') {
      escapeLayers = 1;
      p += 2;
    } else if (
      p + 3 < totalLen &&
      serializedSkeleton[p] === '\\' &&
      serializedSkeleton[p + 1] === '\\' &&
      serializedSkeleton[p + 2] === '\\' &&
      serializedSkeleton[p + 3] === '"'
    ) {
      escapeLayers = 2;
      p += 4;
    }

    // 读取十进制索引与结尾 `__`
    const digitStart = p;
    while (p < totalLen) {
      const code = serializedSkeleton.charCodeAt(p);
      if (code < 0x30 || code > 0x39) break;
      p += 1;
    }
    if (p > digitStart && p + 1 < totalLen && serializedSkeleton[p] === '_' && serializedSkeleton[p + 1] === '_') {
      const idx = Number(serializedSkeleton.slice(digitStart, p));
      if (idx >= 0 && idx < blobs.length) {
        const blob = blobs[idx];
        const validToken =
          (!blob.hasEscape && escapeLayers === 0) || (blob.hasEscape && (escapeLayers === 1 || escapeLayers === 2));
        if (validToken) {
          if (hit > cursor) pushBytes(encoder.encode(serializedSkeleton.slice(cursor, hit)));
          const slice = rawBytes.subarray(blob.start, blob.end);
          pushBytes(escapeLayers === 2 ? escapeJsonLayerOnce(slice) : slice);
          cursor = p + 2;
          continue;
        }
      }
    }

    // 非合法占位符（理论上因无碰撞校验不会触发，防御性按普通文本推进）
    pushBytes(encoder.encode(serializedSkeleton.slice(cursor, hit + prefixLen)));
    cursor = hit + prefixLen;
  }

  return { kind: 'norm-chunked-body', byteLength, chunks };
}

/** 把原始完整 `Uint8Array` 直接包装为单分片零拷贝 `ChunkedBody`（用于同形无改动直通）。 */
export function singleChunkBody(bytes: Uint8Array): ChunkedBody {
  return { kind: 'norm-chunked-body', byteLength: bytes.byteLength, chunks: [bytes] };
}

/** 把 `ChunkedBody` 合并为连续字节数组（仅用于测试断言或不支持流的环境）。 */
export function concatChunkedBody(body: ChunkedBody): Uint8Array {
  if (body.chunks.length === 1) return body.chunks[0];
  const out = new Uint8Array(body.byteLength);
  let offset = 0;
  for (const chunk of body.chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * 把 `ChunkedBody` 转成可直接交给 `fetch(url, init)` 的零拷贝 `BodyInit`：
 *   - 单个切片：直接返回该 `Uint8Array`（零拷贝，自带精确 Content-Length）；
 *   - Cloudflare Workers 运行时（提供 `FixedLengthStream`）：通过 `FixedLengthStream(byteLength)`
 *     流式发出，既完全零拷贝合并，又强制携带精确 `Content-Length`（避免上游拒绝 chunked POST）；
 *   - Node / 通用 Fetch 运行时：返回 `ReadableStream<Uint8Array>` 并附加 `duplex: 'half'`。
 */
export function toFetchInit(
  headers: Record<string, string>,
  body: ChunkedBody,
  method = 'POST',
): RequestInit & { duplex?: 'half' } {
  if (body.chunks.length === 1) {
    return { method, headers, body: body.chunks[0] as unknown as BodyInit };
  }

  const FixedStream = (globalThis as { FixedLengthStream?: new (expectedLength: number) => TransformStream<Uint8Array, Uint8Array> })
    .FixedLengthStream;
  if (typeof FixedStream === 'function') {
    const stream = new FixedStream(body.byteLength);
    const writer = stream.writable.getWriter();
    void (async () => {
      try {
        for (const chunk of body.chunks) {
          if (chunk.byteLength > 0) await writer.write(chunk);
        }
        await writer.close();
      } catch {
        // 对端取消或连接断开时吞掉写端异常，防止未捕获的 rejection
        await writer.abort().catch(() => undefined);
      }
    })();
    return { method, headers, body: stream.readable as unknown as BodyInit };
  }

  let index = 0;
  const readable = new ReadableStream<Uint8Array>({
    pull(controller) {
      while (index < body.chunks.length) {
        const chunk = body.chunks[index];
        index += 1;
        if (chunk.byteLength > 0) {
          controller.enqueue(chunk);
          return;
        }
      }
      controller.close();
    },
  });
  return {
    method,
    headers: { ...headers, 'Content-Length': String(body.byteLength) },
    body: readable as unknown as BodyInit,
    duplex: 'half',
  };
}
