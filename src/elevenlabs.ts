/**
 * ElevenLabs（elevenlabs.io）的厂商事实：一条协议要接的几样本事都写在这里。
 *
 * ElevenLabs 只有音频，没有聊天端点。它对外是两条互不相干的入口：
 *
 *   POST {base}/v1/text-to-speech/{voice_id}   合成（JSON 进，音频字节出）
 *   POST {base}/v1/speech-to-text              转写（multipart 进，JSON 出）
 *
 * 身份是 `xi-api-key` 头（不是 Bearer），声音在**路径**里而不是请求体里，模型叫
 * `model_id`——这三处差异就是「它不说 OpenAI 音频」的全部含义，翻译在这一个文件里。
 *
 * 型号与价目同 Qwen 一样写在代码里：ElevenLabs 的 `GET /v1/models` 只列「账号能用哪些」，
 * 不区分 Norm 能不能按它算钱。音频没有兜底价——不在表里的型号在转发之前就被拒
 * （`audio_model_unpriced`），所以「能不能跑」与「按什么算钱」必须是同一个答案。
 * 价目本身在 `catalog/models.json`（官方指导价：合成按 1,000 字符、转写按每小时），
 * 这里只说哪个型号是合成、哪个是转写。
 */
import type { AudioKind } from './audio';
import type { ModelInfo } from './codecs';

/** ElevenLabs 的生产基址（协议钉死，用户只填密钥）。 */
export const ELEVENLABS_BASE_URL = 'https://api.elevenlabs.io';

/** 合成端点前缀；声音（`voice_id`）与输出格式（`output_format`）都在地址里。 */
export const ELEVENLABS_TTS_PATH = '/v1/text-to-speech';

/** 转写端点。 */
export const ELEVENLABS_STT_PATH = '/v1/speech-to-text';

/** 型号清单端点（`GET`，回一个数组，元素带 `model_id`）。 */
export const ELEVENLABS_MODELS_PATH = '/v1/models';

/** 音色清单端点（`GET`，回 `{voices:[{voice_id,name,category,labels}]}`）。 */
export const ELEVENLABS_VOICES_PATH = '/v1/voices';

/**
 * 默认输出格式。官方默认值也是 mp3_44100_128——所有付费档都能用，不必订阅 Pro 才能开 PCM。
 * 下游没有指定格式的字段传到这里（`AudioAsk` 只有 model / input / voice 三个字段）。
 */
export const ELEVENLABS_OUTPUT_FORMAT = 'mp3_44100_128';

/**
 * 一条 ElevenLabs 音频型号的事实。`match` 是型号前缀，最长匹配优先。
 *
 * 只收能用 Norm 的两条音频入口（`/v1/audio/speech` 与 `/v1/audio/transcriptions`）跑到的
 * 型号：实时转写（`scribe_v3_live` / `scribe_v2_realtime`）走 WebSocket，音乐 / 音效 /
 * 变声器各自是别的端点——它们不是「这条路暂时不给」，而是根本没有对得上的入口，不列。
 */
export type ElevenAudioModel = { match: string; kind: AudioKind };

/**
 * 可调用的型号与它们各自的端点。与 `catalog/models.json` 的价目同一批名字：表里没有的
 * 型号到不了上游（先被 `400 audio_model_unpriced` 拒掉），没有价目的型号也进不了这张表。
 */
export const ELEVENLABS_AUDIO_MODELS: ElevenAudioModel[] = [
  // 合成。官方价：v4 / v3 / Multilingual v2 每 1,000 字符 $0.08；v4 Turbo / v3
  // Conversational / Flash / Turbo 每 1,000 字符 $0.04。
  { match: 'eleven_v4', kind: 'speech' },
  { match: 'eleven_v4_turbo', kind: 'speech' },
  { match: 'eleven_v3', kind: 'speech' },
  { match: 'eleven_v3_conversational', kind: 'speech' },
  { match: 'eleven_multilingual_v2', kind: 'speech' },
  { match: 'eleven_flash_v2_5', kind: 'speech' },
  { match: 'eleven_flash_v2', kind: 'speech' },
  { match: 'eleven_turbo_v2_5', kind: 'speech' },
  { match: 'eleven_turbo_v2', kind: 'speech' },
  // 转写。官方价：Scribe v3 / v2 / v2 Medical 每小时 $0.20（按秒计费）。
  { match: 'scribe_v3', kind: 'transcriptions' },
  { match: 'scribe_v2', kind: 'transcriptions' },
  { match: 'scribe_v2_medical', kind: 'transcriptions' },
];

/**
 * 这个型号在 ElevenLabs 音频表里是哪一行；不是音频型号就是 null。
 *
 * **整名匹配**，不是前缀：ElevenLabs 的 model_id 是固定字符串，没有快照日期后缀。用前缀
 * 会让 `scribe_v2_realtime`（WebSocket 实时转写，没有 REST 入口）命中 `scribe_v2` 那一行，
 * 把一条跑不了的请求当成能跑的发出去。名字前带命名空间（`elevenlabs/eleven_v4`）照常剥掉。
 */
export function elevenAudioModelOf(model: string): ElevenAudioModel | null {
  const name = model.trim().toLowerCase();
  const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf(':'));
  const bare = cut === -1 ? name : name.slice(cut + 1);
  return ELEVENLABS_AUDIO_MODELS.find((row) => row.match === bare) ?? null;
}

/**
 * 合成请求：地址把声音与格式放进路径 / 查询串，请求体只说 text 与 model_id。
 *
 * `voice` 是下游传来的 OpenAI 音色名（`alloy` 之类）——ElevenLabs 认的是 voice_id
 * （`JBFqnCBsd6RMkjVDRZzb` 这种）。这里原样当 voice_id 用：改名对照表只会把「我不知道
 * 你的声音」这件事藏起来，而上游回的 404 说得很清楚。
 */
export function elevenSpeechPath(voice: string): string {
  return `${ELEVENLABS_TTS_PATH}/${encodeURIComponent(voice)}?output_format=${ELEVENLABS_OUTPUT_FORMAT}`;
}

export function elevenSpeechBody({ model, input }: { model: string; input: string }): unknown {
  return { text: input, model_id: model };
}

const encoder = new TextEncoder();

/** 一个 multipart 段落的头。文件名里的引号与换行会被压平（否则拼出来的头是坏的）。 */
function partHeader(disposition: string, contentType: string | null): string {
  return contentType === null
    ? `Content-Disposition: form-data; ${disposition}\r\n\r\n`
    : `Content-Disposition: form-data; ${disposition}\r\nContent-Type: ${contentType}\r\n\r\n`;
}

const safeName = (name: string): string => name.replace(/[\r\n"]/g, '_');

/**
 * 转写请求体：multipart/form-data，`model_id` / `file` / 可选 `language_code`。
 *
 * 下游送来的是 OpenAI 的 multipart（字段叫 `model` / `language`），字段名不一样，不能原样
 * 转发——所以要重拼一份。边界自己定（`----norm-elevenlabs-boundary`），这样 `Content-Type`
 * 能连同 boundary 一起给出，上游按字节解析时与浏览器送的一模一样。
 */
export function elevenTranscriptionWire({
  model,
  language,
  file,
}: {
  model: string;
  language: string | null;
  file: { bytes: Uint8Array; filename: string; mime: string };
}): { contentType: string; body: Uint8Array } {
  const boundary = '----norm-elevenlabs-boundary';
  const chunks: Uint8Array[] = [];
  const push = (text: string) => chunks.push(encoder.encode(text));

  push(`--${boundary}\r\n${partHeader('name="model_id"', null)}${model}\r\n`);
  if (language !== null && language !== '' && language !== 'auto') {
    push(`--${boundary}\r\n${partHeader('name="language_code"', null)}${language}\r\n`);
  }
  push(
    `--${boundary}\r\n${partHeader(
      `name="file"; filename="${safeName(file.filename)}"`,
      file.mime === '' ? 'application/octet-stream' : file.mime,
    )}`,
  );
  chunks.push(file.bytes);
  push(`\r\n--${boundary}--\r\n`);

  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const body = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return { contentType: `multipart/form-data; boundary=${boundary}`, body };
}

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

const secondsOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/**
 * 转写应答：`text` 在顶层，时长优先读 `audio_duration_secs`。
 *
 * 时长是可空字段（有的账号/版本不回）；没回就退到 words 的最后一个 `end`（词级时间戳是
 * 应答的必填字段）——那不是猜，是同一份应答里的另一个事实。两样都没有才是 null。
 */
export function readElevenTranscription(json: unknown): { text: string; seconds: number | null } {
  const record = recordOf(json);
  const text = typeof record.text === 'string' ? record.text : '';
  const direct = secondsOf(record.audio_duration_secs);
  if (direct !== null) return { text, seconds: direct };
  const words = Array.isArray(record.words) ? record.words : [];
  let end: number | null = null;
  for (const word of words) {
    const value = secondsOf(recordOf(word).end);
    if (value !== null && (end === null || value > end)) end = value;
  }
  return { text, seconds: end };
}

/**
 * `GET /v1/models` 的读法：ElevenLabs 回的是一个**数组**（不是 OpenAI 的 `{data: […]}`），
 * 每个元素叫 `model_id`。形状不认识就当空清单，不猜。
 */
export function decodeElevenModels(json: unknown): ModelInfo[] {
  if (!Array.isArray(json)) return [];
  return json.flatMap((entry) => {
    const id = recordOf(entry).model_id;
    return typeof id === 'string' && id.length > 0 ? [{ id, owned_by: 'elevenlabs' }] : [];
  });
}

/**
 * `GET /v1/voices` 的读法：`{voices:[{voice_id, name, category, labels}]}`。
 *
 * 下游的 `voice` 字段发的是 `voice_id`（`CwhRBWXzGAHq8TQ4Fs17` 这种），人认的是名字；
 * 所以每条音色带两个字段：`id`（发回上游的那个）与 `name` / `note`（给人看的那一层）。
 * 免费档的 library voice 用不了，但清单里本来就只有这个账号能用的那些。
 */
export function decodeElevenVoices(json: unknown): { id: string; name: string; note: string | null }[] {
  const record = recordOf(json);
  const voices = Array.isArray(record.voices) ? record.voices : [];
  return voices.flatMap((entry) => {
    const row = recordOf(entry);
    const id = typeof row.voice_id === 'string' ? row.voice_id : '';
    if (id === '') return [];
    const name = typeof row.name === 'string' && row.name !== '' ? row.name : id;
    const labels = recordOf(row.labels);
    const bits = [row.category, labels.gender, labels.accent].filter(
      (part): part is string => typeof part === 'string' && part !== '',
    );
    return [{ id, name, note: bits.length > 0 ? bits.join(' · ') : null }];
  });
}
