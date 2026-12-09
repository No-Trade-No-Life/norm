/**
 * 向量嵌入工具页（`/embeddings`）的纯计算逻辑：响应解析、base64 解码、L2 范数与余弦相似度矩阵。
 *
 * 单独收成纯函数文件，不耦合 React 状态，方便直接单测覆盖。
 */

export type EmbeddingVectorRow = {
  index: number;
  /** 数值向量（float 格式直接使用；base64 格式按 IEEE-754 float32 little-endian 解码）。 */
  values: number[];
  /** 原始 base64 串（仅 `encoding_format = 'base64'` 时有值）。 */
  rawBase64: string | null;
  /** 向量维度。 */
  dimensions: number;
  /** L2 欧几里得范数 `‖v‖₂`。 */
  norm: number;
};

export type EmbeddingOutcome = {
  model: string;
  vectors: EmbeddingVectorRow[];
  promptTokens: number;
  totalTokens: number;
};

/** IEEE-754 float32 little-endian base64 → 浮点数组。 */
export function decodeFloat32Base64(b64: string): number[] {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  if (bytes.byteLength % 4 !== 0) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength / 4;
  const out: number[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

/** 向量 L2 范数。 */
export function l2Norm(values: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i] * values[i];
  }
  return Math.sqrt(sum);
}

/** 两条等长向量的余弦相似度（范围 [-1, 1]）；维度不等或零向量返回 null。 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number | null {
  if (a.length === 0 || a.length !== b.length) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return null;
  const value = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, value));
}

/** 计算多条向量之间的 N×N 余弦相似度矩阵。 */
export function similarityMatrix(vectors: readonly EmbeddingVectorRow[]): Array<Array<number | null>> {
  return vectors.map((rowA, i) =>
    vectors.map((rowB, j) => (i === j ? 1 : cosineSimilarity(rowA.values, rowB.values))),
  );
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const nonNegInt = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;

/** 解析 `POST /v1/embeddings` 的 OpenAI 标准回包。 */
export function readEmbeddingOutcome(payload: unknown): EmbeddingOutcome {
  const body = asRecord(payload);
  const rawList = Array.isArray(body.data) ? body.data : [];
  const vectors: EmbeddingVectorRow[] = [];

  for (let i = 0; i < rawList.length; i += 1) {
    const item = asRecord(rawList[i]);
    const index = typeof item.index === 'number' && Number.isInteger(item.index) ? item.index : i;
    const raw = item.embedding;
    if (typeof raw === 'string' && raw.length > 0) {
      const decoded = decodeFloat32Base64(raw);
      vectors.push({
        index,
        values: decoded,
        rawBase64: raw,
        dimensions: decoded.length,
        norm: l2Norm(decoded),
      });
    } else if (Array.isArray(raw)) {
      const values = raw.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      vectors.push({
        index,
        values,
        rawBase64: null,
        dimensions: values.length,
        norm: l2Norm(values),
      });
    }
  }

  vectors.sort((a, b) => a.index - b.index);
  const usage = asRecord(body.usage);
  const promptTokens = nonNegInt(usage.prompt_tokens);
  const totalTokens = nonNegInt(usage.total_tokens) || promptTokens;

  return {
    model: typeof body.model === 'string' ? body.model : '',
    vectors,
    promptTokens,
    totalTokens,
  };
}
