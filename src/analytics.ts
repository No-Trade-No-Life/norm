import { hostOf } from './base-urls';
import { isChunkedBody } from './json-blob-splice';
import type { Protocol } from './protocols';
import type { ProviderChoice, RequestRecord, SettlementCharge } from './store';

/**
 * Workers Analytics Engine 请求级抄送（dataset: `norm_requests`）。
 *
 * 定位与边界：
 *   - 只做 OLAP 分析副表（90 天滚动保留，best-effort 异步落盘），不替代 D1 `requests` 权威账本；
 *   - 同时服务两类分析：
 *       1. 用户级分析：`WHERE index1 = '<address>'` 按户隔离与分桶，按消费者密钥/上游/模型/能力/时间聚合；
 *       2. 全站级分析：全局扫描，支持按模型/能力/上游主机/协议/公共池占比/错误率/分位延迟、TPS 与活跃地址数聚合。
 *   - 严格 ZDR：只写入计费与路由元数据，不含请求体、响应体与明文密钥。
 *
 * 列位契约（AE 按位置存储，已有槽位语义永不复用，新增字段只能追加到末尾空槽）：
 *   - index1   : address            调用方 Ed25519 公钥（≤ 96 B），用于按户隔离采样与索引
 *   - blob1    : request_id         UUID v7，可回溯关联 D1 `requests`
 *   - blob2    : provider_id        命中的上游提供商 ID
 *   - blob3    : provider_user      上游持有者地址（自有 = address，公共池 = 上游提供方地址）
 *   - blob4    : consumer_id        下游消费者密钥 ID
 *   - blob5    : host               上游主机名（小写，如 api.openai.com）
 *   - blob6    : model              请求模型名（与计费口径一致；搜索为空）
 *   - blob7    : status             ok / provider_error / network_error / search_data_missing 等
 *   - blob8    : kind               能力类别：chat / decision / audio / image / video / search / embedding
 *   - blob9    : dialect            入口方言（如 openai-chat / audio-transcriptions / images-generations / deepseek-search）
 *   - blob10   : protocol           上游协议（如 openai-chat / deepseek / naive / openai-oauth 等）
 *   - blob11   : via                owned / public (历史行可能含旧值 pool)
 *   - blob12   : stream             '1' = 流式，'0' = 非流式
 *   - blob13   : bridged            '1' = 跨方言桥接，'0' = 同方言直通
 *   - blob14   : sticky             '1' = 命中会话亲和，'0' = 重新选址
 *   - double1  : status_code        HTTP 状态码（无则 0）
 *   - double2  : latency_ms         总延迟（ms）
 *   - double3  : first_token_ms     首字延迟（ms；非流式或无输出为 0，配合 double4 过滤）
 *   - double4  : has_first_token    1 = 有首字延迟，0 = 无（计算 TTFT 均值/分位及扣首字 TPS 时用于过滤）
 *   - double5  : input_tokens       输入 token（含缓存命中）
 *   - double6  : cached_tokens      缓存命中 token
 *   - double7  : output_tokens      输出 token
 *   - double8  : audio_ms           音频时长（ms）
 *   - double9  : audio_characters   音频合成字符数
 *   - double10 : image_count        生成图像张数
 *   - double11 : image_pixels       生成图像像素数
 *   - double12 : gas_fee_nanos      应付 Gas 费（纳美元）
 *   - double13 : gas_billed_nanos   实收 Gas 费（纳美元，付给 Norm）
 *   - double14 : token_nanos        应付 Token 费（纳美元）
 *   - double15 : token_billed_nanos 实收/记账 Token 费（纳美元；fee_nanos = double13 + double15）
 *   - double16 : unbilled_nanos     未收金额（纳美元）
 *   - double17 : attempts           上游尝试次数（1 = 首次命中，≥ 2 = 触发纠偏或宿主重试）
 *   - double18 : price_rate_bps     成交倍率（bps，10000 = 100% 官方价；0 = 早期未记录）
 *   - double19 : sse_frames         流式转发处理的 SSE data 帧数（前馈 CPU 特征观测；非流式为 0）
 *   - double20 : traffic_bytes      口径一：单次请求经 Norm 节点的四段总流量字节数（client_in + upstream_out + upstream_in + client_out，含重试累计，解压后 HTTP body 体积；0 = 早期未记录）
 */

export const AE_DATASET_NAME = 'norm_requests' as const;

/** AE 单条 index 的平台硬上限为 96 字节。 */
export const AE_INDEX_MAX_BYTES = 96;

/** 单个可变长 blob（model / host）的截断上限：14 个 blob 合计远低于 16 KB 平台上限。 */
export const AE_BLOB_FIELD_MAX_BYTES = 256;

/** AE 列位映射表：代码与未来用户级 / 全站级 SQL API 查询的单一真源。 */
export const AE_COLUMNS = {
  index: {
    address: 'index1',
  },
  blobs: {
    request_id: 'blob1',
    provider_id: 'blob2',
    provider_user: 'blob3',
    consumer_id: 'blob4',
    host: 'blob5',
    model: 'blob6',
    status: 'blob7',
    kind: 'blob8',
    dialect: 'blob9',
    protocol: 'blob10',
    via: 'blob11',
    stream: 'blob12',
    bridged: 'blob13',
    sticky: 'blob14',
  },
  doubles: {
    status_code: 'double1',
    latency_ms: 'double2',
    first_token_ms: 'double3',
    has_first_token: 'double4',
    input_tokens: 'double5',
    cached_tokens: 'double6',
    output_tokens: 'double7',
    audio_ms: 'double8',
    audio_characters: 'double9',
    image_count: 'double10',
    image_pixels: 'double11',
    gas_fee_nanos: 'double12',
    gas_billed_nanos: 'double13',
    token_nanos: 'double14',
    token_billed_nanos: 'double15',
    unbilled_nanos: 'double16',
    attempts: 'double17',
    price_rate_bps: 'double18',
    sse_frames: 'double19',
    traffic_bytes: 'double20',
  },
} as const;

export type RequestKind = 'chat' | 'decision' | 'audio' | 'image' | 'video' | 'search' | 'embedding';

/** 仅用于分析抄送的转发上下文维度（不写入 D1 `requests`）。 */
export type RequestTelemetry = {
  kind: RequestKind;
  dialect: string;
  /** 尚未发往上游就被本地 400 拒掉时为空串，不进入按协议/主机的公开聚合。 */
  protocol: Protocol | '';
  via: ProviderChoice['via'] | '';
  stream: boolean;
  bridged: boolean;
  sticky: boolean;
  attempts: number;
  /** 流式响应处理的 SSE data 帧数（纯内存计数，供 CPU 前馈回归验证）。 */
  sseFrames?: number;
  /** 口径一：单次请求经 Norm 节点的四段实测总流量字节数（client_in + upstream_out + upstream_in + client_out）。 */
  trafficBytes?: number;
};

/** 结算后附加在响应 JSON 或流尾帧里的 `cost_usd_nanos` + `norm` 回执体估算字节数（±30 B）。 */
export const ESTIMATED_NORM_META_BYTES = 380;

/**
 * 零拷贝计算字符串的 UTF-8 字节长度（与 `TextEncoder.encode(value).byteLength` 逐字节等价，
 * 但不分配任何临时 `Uint8Array`，避免在 128 MiB Worker 堆里放大请求/响应体）。
 * 优先走 V8 / workerd（nodejs_compat）原生 C++ `Buffer.byteLength`，消除 30+ MB 多模态请求体上
 * 纯 JS 逐字符扫描带来的数十毫秒 CPU 开销；极端无 Buffer 环境回落到逐字符计算。
 */
export function utf8ByteLength(value: string): number {
  if (value.length === 0) return 0;
  if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') {
    return Buffer.byteLength(value, 'utf8');
  }
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** 估算一次 HTTP 请求/响应载荷的字节长度（零拷贝支持 string / ChunkedBody / TypedArray / ArrayBuffer / Blob / FormData）。 */
export function bodyByteLength(body: unknown): number {
  if (body === null || body === undefined) return 0;
  if (typeof body === 'string') return utf8ByteLength(body);
  if (isChunkedBody(body)) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.size;
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return utf8ByteLength(body.toString());
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    let total = 0;
    for (const [key, value] of body.entries()) {
      total += utf8ByteLength(key) + (typeof value === 'string' ? utf8ByteLength(value) : value.size) + 64;
    }
    return total;
  }
  return 0;
}

/**
 * 单次请求经 Norm 节点的四段流量字节计量器（口径一：`client_in + upstream_out + upstream_in + client_out`）。
 * 纯内存整数累加，零拷贝、零堆放大；上游重试时跨 attempt 持续累计真实发送与接收字节。
 */
export class TrafficMeter {
  private bytes = 0;

  add(bytes: number): void {
    if (Number.isFinite(bytes) && bytes > 0) this.bytes += Math.round(bytes);
  }

  addText(text: string): void {
    this.add(utf8ByteLength(text));
  }

  addBody(body: unknown): void {
    this.add(bodyByteLength(body));
  }

  total(): number {
    return this.bytes;
  }
}

/** 读取非流式上游响应原始字节并记入流量计量器，返回等价可重读的 Response 供编解码器解析。 */
export async function readMeasuredResponse(reply: Response, traffic: TrafficMeter): Promise<Response> {
  const bytes = new Uint8Array(await reply.arrayBuffer());
  traffic.add(bytes.byteLength);
  return new Response(bytes, {
    status: reply.status,
    statusText: reply.statusText,
    headers: reply.headers,
  });
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/** 按 UTF-8 字节数截断，避免多字节字符被截断或超限导致 AE 丢点。 */
function clampUtf8(value: string, maxBytes: number): string {
  const bytes = utf8Encoder.encode(value);
  if (bytes.byteLength <= maxBytes) return value;
  return utf8Decoder.decode(bytes.subarray(0, maxBytes)).replace(/\uFFFD+$/, '');
}

/** 把已结算的请求记录与扣费结果编码为 AE 数据点（纯函数，不执行 I/O）。 */
export function buildRequestDataPoint(
  row: RequestRecord,
  billed: Pick<SettlementCharge, 'gasBilledNanos' | 'tokenBilledNanos'>,
): AnalyticsEngineDataPoint {
  const telemetry = row.telemetry;
  return {
    indexes: [clampUtf8(row.address, AE_INDEX_MAX_BYTES)],
    blobs: [
      row.requestId,
      row.providerId ?? '',
      row.providerUser ?? '',
      row.consumerId ?? '',
      clampUtf8(hostOf(row.baseUrl), AE_BLOB_FIELD_MAX_BYTES),
      clampUtf8(row.model, AE_BLOB_FIELD_MAX_BYTES),
      row.status,
      telemetry?.kind ?? '',
      telemetry?.dialect ?? '',
      telemetry?.protocol ?? '',
      telemetry?.via ?? '',
      telemetry?.stream ? '1' : '0',
      telemetry?.bridged ? '1' : '0',
      telemetry?.sticky ? '1' : '0',
    ],
    doubles: [
      row.statusCode ?? 0,
      row.latencyMs,
      row.firstTokenMs ?? 0,
      row.firstTokenMs !== null ? 1 : 0,
      row.inputTokens,
      row.cachedTokens,
      row.outputTokens,
      row.audioMs,
      row.audioCharacters,
      row.imageCount,
      row.imagePixels,
      row.gasFeeNanos,
      billed.gasBilledNanos,
      row.tokenNanos,
      billed.tokenBilledNanos,
      row.unbilledNanos,
      telemetry?.attempts ?? 1,
      row.priceRateBps,
      telemetry?.sseFrames ?? 0,
      Number.isFinite(telemetry?.trafficBytes) && (telemetry?.trafficBytes ?? 0) > 0
        ? Math.round(telemetry!.trafficBytes!)
        : 0,
    ],
  };
}

/**
 * 同步、非阻塞地向 Workers Analytics Engine 抄送一条已结算的请求事实。
 *
 * `writeDataPoint` 在 Cloudflare 运行时内是 fire-and-forget，不阻塞响应也不需 `waitUntil`。
 */
export function writeRequestPoint(
  dataset: AnalyticsEngineDataset | undefined,
  row: RequestRecord,
  billed: Pick<SettlementCharge, 'gasBilledNanos' | 'tokenBilledNanos'>,
): void {
  if (!dataset) return;
  dataset.writeDataPoint(buildRequestDataPoint(row, billed));
}
