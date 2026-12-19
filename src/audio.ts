/**
 * 音频能力（转写 / 合成）的线缆层。
 *
 * 下游只有**一种**音频线缆：OpenAI 的 `/v1/audio/transcriptions` 与 `/v1/audio/speech`。
 * 四家 SDK 里只有它把这件事件说成公共语言，Qwen LB 与 NormAI 也都对齐在它这一侧，
 * 所以入口不必有方言参数——音频的方言只在上游。
 *
 * 上游有三种音频方言：
 *
 *   openai-audio      上游自己就说 OpenAI 音频（Qwen LB、OpenAI、任何兼容实现）：请求体原样转发，
 *                     应答原样回来。零翻译，和文本那四条通用方言协议同一个思路。
 *   qwen-native       Qwen 原生接口（多模态生成 / 语音合成器）：由 `qwen.ts` 构造请求、归一化应答，
 *                     即 Qwen LB 那层适配逻辑。它换来的是一件原生接口不会白给的事——转写。
 *   chatgpt-desktop   ChatGPT 订阅的桌面专属转写端点（`/backend-api/transcribe`，OpenAI-LB 那条路）：
 *                     请求体同样原样转发，变的是地址与身份——它不在 Codex API 根下面，也只认桌面客户端。
 *   elevenlabs-native  ElevenLabs（elevenlabs.io）：两条原生端点各自适配——合成走
 *                     `/v1/text-to-speech/{voice_id}`（声音在路径里），转写走 `/v1/speech-to-text`
 *                     （multipart 字段名不同，重拼一份）；身份头是 `xi-api-key`。
 *
 * 音频不进 `Dialect`：那种编解码是「请求体是 JSON、响应体是 JSON」的形状，音频这边一个入口是
 * multipart + 二进制、另一个入口回的是一段 WAV 字节。硬塞进四条方言的联合类型，只会让文本
 * 那侧每一个分支都多出一个与它无关的可能。
 */
import type { ModelInfo } from './codecs';
import { fail } from './http';
import { openaiTranscriptionHeaders } from './oauth';
import {
  DEEPSEEK_TTS_MODEL,
  DEEPSEEK_TTS_PATH,
  DEEPSEEK_TTS_VOICES,
  deepseekBillingCharacters,
  deepseekSpeechRequest,
  deepseekTtsModelOf,
} from './deepseek';
import { ZERO_AUDIO_USAGE, type AudioUsage } from './pricing';
import {
  decodeElevenVoices,
  elevenAudioModelOf,
  elevenSpeechBody,
  elevenSpeechPath,
  elevenTranscriptionWire,
  ELEVENLABS_AUDIO_MODELS,
  ELEVENLABS_STT_PATH,
  ELEVENLABS_VOICES_PATH,
  readElevenTranscription,
} from './elevenlabs';
import {
  decodeEdgeVoices,
  EDGE_TTS_MODEL,
  edgeHttpHeaders,
  edgeTtsModelOf,
  edgeVoicesPath,
  synthesizeEdgeSpeech,
  type EdgeWsOpener,
} from './edge-tts';
import {
  audioFormatOf,
  QWEN_AUDIO_MODELS,
  qwenAudioModelOf,
  qwenSpeechRequest,
  qwenTranscriptionBody,
  readQwenSpeech,
  readQwenTranscription,
} from './qwen';


/** 音频的两类调用：听写（音频→文本）与合成（文本→音频）。 */
export type AudioKind = 'transcriptions' | 'speech';

/** 上游说哪一种音频方言。 */
export type AudioDialect =
  | 'openai-audio'
  | 'qwen-native'
  | 'chatgpt-desktop'
  | 'elevenlabs-native'
  | 'deepseek-native'
  | 'edge-tts-native';

/**
 * 一次音频调用的规范形式（Hub）：下游到底要什么，与上游怎么说不相干。
 *
 * 转写带音频字节与它的身份（文件名、MIME）：原生方言要把它们折成 data URI，直通方言
 * 则连字节都不碰。合成只有三个字段——Qwen 的两条原生接口都只认这三个。
 */
export type AudioAsk =
  | {
      kind: 'transcriptions';
      model: string;
      language: string | null;
      file: { bytes: Uint8Array; filename: string; mime: string };
    }
  | { kind: 'speech'; model: string; input: string; voice: string; speed?: number };

/** 下游送来的原始字节与它的类型。直通方言把它们一个字节不改地发出去。 */
export type AudioWire = { contentType: string; body: BodyInit };

/** 上游的成功应答，已归一成「客户端要的东西 + 计费要的用量」。 */
export type AudioAnswer =
  | { kind: 'transcriptions'; text: string; usage: AudioUsage }
  | { kind: 'speech'; audio: Uint8Array; contentType: string; usage: AudioUsage };

/** 一种可选音色：`id` 是发给上游的 `voice` 值，`name` / `note` 是给人看的那一层。 */
export type AudioVoice = { id: string; name: string; note: string | null };

/**
 * 音色清单从哪来：
 *
 *   static    方言自己就知道（Qwen 的四种、OpenAI 的十来个）——不问上游，一列就是答案
 *   upstream  上游自己有一份（ElevenLabs 的 `GET /v1/voices`）——拿这条上游的密钥问一次
 */
export type AudioVoiceCatalog =
  | { kind: 'static'; voices: readonly AudioVoice[] }
  | {
      kind: 'upstream';
      path: string | (() => string);
      headers?: (providerKey: string) => Record<string, string>;
      decode: (json: unknown) => AudioVoice[];
    };

export type AudioExecuteContext = {
  ask: AudioAsk;
  wire: AudioWire;
  baseUrl: string;
  providerKey: string;
  openWebSocket: EdgeWsOpener;
};

export type AudioExecuteResult =
  | { ok: true; status: number; answer: AudioAnswer }
  | { ok: false; status: number; body: string; contentType?: string; headers?: Headers };

/** 一种上游音频方言：能不能跑、怎么问、怎么读、能往清单里贡献哪些型号。 */
export type AudioCodec = {
  dialect: AudioDialect;
  /**
   * 这条方言接得住哪几种叫法。`GET /api/v1/protocols` 的 `audio` 就照它报，
   * 不在别处再写一份「这条协议能不能合成」。
   */
  kinds: AudioKind[];
  /** 这条方言能不能满足这次调用：选址在打出去之前问，问不过的候选不参与。 */
  serves: (ask: AudioAsk) => boolean;
  /**
   * 规范请求 + 下游原始字节 + 上游基址 → 打给上游的地址与请求体。
   *
   * 地址由方言给出而不是转发层拼，因为这些方言的上游根并不一致：直通与原生方言是
   * `{base}/audio/*` 与 `{base}/api/v1/*`，而 ChatGPT 的转写端点在文本基址的**旁边**
   * （`{base 去掉 /codex}/transcribe`）。谁家的路长什么样，只有那一家的方言知道。
   */
  encode: (ask: AudioAsk, wire: AudioWire, baseUrl: string) => { url: string; wire: AudioWire };
  /**
   * 这条方言自己的上游头；不写就沿用协议的头（`profile.headers`）。
   * 只有「同一个上游、另一套身份」的端点在用（ChatGPT 的桌面转写）。
   */
  headers?: (providerKey: string) => Record<string, string>;
  /** 上游的成功应答 → 规范应答。 */
  read: (ask: AudioAsk, reply: Response) => Promise<AudioAnswer>;
  /**
   * 非标准 HTTP POST 协议（如 WebSocket 语音合成 Edge TTS）的自定义执行钩子。
   * 存在时由音频转发路由优先调用，仍复用同一套选址、熔断与结算管道。
   */
  execute?: (ctx: AudioExecuteContext) => Promise<AudioExecuteResult>;
  /** 这条方言能替上游清单补上的型号（原生方言才有；直通方言由上游自己列）。 */
  catalog: () => ModelInfo[];
  /** 这条方言的音色清单从哪来；不写就是「列不出音色」，下游只能手填 voice。 */
  voices?: AudioVoiceCatalog;
  /**
   * 按型号取音色清单：同一个方言下不同型号可能没有同一批音色
   * （Qwen 的 cosyvoice-v3.5 两个型号没有系统音色，只能是复刻 / 设计出来的 ID）。
   * 写了它就先问它，返回 `undefined` 再退回 `voices`。
   */
  voicesFor?: (model: string) => AudioVoiceCatalog | undefined;
};

/** 一次转写最多带 24 MiB 音频（与 Qwen LB 同一上限，base64 之后仍在上游限制内）。 */
export const MAX_AUDIO_BYTES = 24 * 1024 * 1024;

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const isFile = (value: unknown): value is File =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as File).arrayBuffer === 'function' &&
  typeof (value as File).name === 'string';

/**
 * 转写入口：`multipart/form-data`，`file` 必填，`model` 必填，`language` 可选
 * （留空或 `auto` 由上游自己认）。
 *
 * 原始字节要先留下来：直通方言（把 Norm 指到 Qwen LB 或 OpenAI 的那种）要把这段 multipart
 * 一个字节不改地发出去，重新拼一遍只会丢掉客户端带来的那些我们没打算理解的字段。
 */
export async function readTranscriptionAsk(request: Request): Promise<{ ask: AudioAsk; wire: AudioWire }> {
  const contentType = request.headers.get('Content-Type') ?? '';
  const body = await request.arrayBuffer();
  const wire: AudioWire = { contentType, body };

  let form: FormData;
  try {
    form = await new Response(body, { headers: { 'Content-Type': contentType } }).formData();
  } catch {
    fail(400, 'body_invalid', '转写请求必须是 multipart/form-data，并带一个 file 字段');
  }

  const file = form.get('file');
  if (!isFile(file)) fail(400, 'audio_file_required', '转写请求缺少 file 字段');
  if (file.size === 0) fail(400, 'audio_file_empty', 'file 是一段空音频');
  if (file.size > MAX_AUDIO_BYTES) {
    fail(413, 'audio_too_large', `一次转写最多 ${Math.floor(MAX_AUDIO_BYTES / 1024 / 1024)} MiB 音频，这次是 ${file.size} 字节`);
  }

  const model = textOf(form.get('model'));
  if (model === '') fail(400, 'model_required', '转写请求缺少 model 字段');

  return {
    ask: {
      kind: 'transcriptions',
      model,
      language: textOf(form.get('language')) || null,
      file: {
        bytes: new Uint8Array(await file.arrayBuffer()),
        filename: file.name,
        mime: file.type === '' ? 'application/octet-stream' : file.type,
      },
    },
    wire,
  };
}

/** 合成入口：JSON，`input` / `model` / `voice` 三个字段（与 OpenAI 的 `/audio/speech` 同形）。 */
export function readSpeechAsk({ rawBody, contentType }: { rawBody: string; contentType: string }): {
  ask: AudioAsk;
  wire: AudioWire;
} {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    fail(400, 'body_invalid', '合成请求必须是 JSON');
  }

  const model = textOf(raw.model);
  const input = typeof raw.input === 'string' ? raw.input : '';
  const voice = textOf(raw.voice);
  const speed = typeof raw.speed === 'number' && Number.isFinite(raw.speed) && raw.speed > 0 ? raw.speed : undefined;
  if (model === '') fail(400, 'model_required', '合成请求缺少 model 字段');
  if (input === '') fail(400, 'audio_input_required', '合成请求缺少要念的 input');
  if (voice === '') fail(400, 'audio_voice_required', '合成请求缺少 voice：Qwen 的音色不能留空');

  return {
    ask: { kind: 'speech', model, input, voice, ...(speed === undefined ? {} : { speed }) },
    wire: { contentType: contentType === '' ? 'application/json' : contentType, body: rawBody },
  };
}

/** 一次音频上游调用失败的原话（状态码 + 响应体），与文本那侧同一个形状。 */
const upstreamJson = async (reply: Response): Promise<Record<string, unknown>> => {
  try {
    return recordOf(await reply.json());
  } catch {
    return {};
  }
};

/**
 * 非负秒数：上游只报了 `usage.seconds`（OpenAI 的转写）或 `duration`（Whisper）时才认，
 * 都没有就是 0——「没报」不等于「报了 0」，但两种情况下这一笔都收不到钱，账本只记事实。
 */
const secondsOf = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

/** 基址 + 路径：基址末尾的斜杠在这里归零，方言不必各自再处理一遍。 */
const endpointOf = (baseUrl: string, path: string): string => `${baseUrl.replace(/\/+$/, '')}${path}`;

/**
 * OpenAI 形状的转写应答：`{text}`，时长在 `usage.seconds`（或更老形状的 `duration`）里。
 * 直通方言与 ChatGPT 桌面方言共用这一份——它们回来的就是同一个东西。
 */
const readOpenAITranscription = async (reply: Response): Promise<AudioAnswer> => {
  const json = await upstreamJson(reply);
  const text = typeof json.text === 'string' ? json.text : '';
  if (text === '') fail(502, 'upstream_transcription_empty', '上游的转写应答里没有 text 字段');
  const seconds = Math.max(secondsOf(recordOf(json.usage).seconds), secondsOf(json.duration));
  return { kind: 'transcriptions', text, usage: { ...ZERO_AUDIO_USAGE, milliseconds: Math.round(seconds * 1000) } };
};

/**
 * 直通方言：上游自己就说 OpenAI 音频。
 *
 * 请求体原样转发，应答原样读——转写读 `text` 与用量，合成把字节直接交回去。合成那侧的
 * 字符数只能自己数（OpenAI 不回用量），这正是按字符计价要的那个数。
 */
/** OpenAI 的固定音色（`/v1/audio/speech` 文档里那一组）。 */
const OPENAI_SPEECH_VOICES: readonly AudioVoice[] = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'onyx',
  'nova',
  'sage',
  'shimmer',
  'verse',
].map((name) => ({ id: name, name, note: null }));

const openaiAudio: AudioCodec = {
  dialect: 'openai-audio',
  kinds: ['transcriptions', 'speech'],
  serves: () => true,
  voices: { kind: 'static', voices: OPENAI_SPEECH_VOICES },
  encode: (ask, wire, baseUrl) => ({ url: endpointOf(baseUrl, `/audio/${ask.kind}`), wire }),
  read: async (ask, reply) => {
    if (ask.kind === 'transcriptions') return readOpenAITranscription(reply);
    return {
      kind: 'speech',
      audio: new Uint8Array(await reply.arrayBuffer()),
      contentType: reply.headers.get('Content-Type') ?? 'audio/wav',
      usage: { ...ZERO_AUDIO_USAGE, characters: [...ask.input].length },
    };
  },
  catalog: () => [],
};

/**
 * ChatGPT 桌面端的转写端点（`/backend-api/transcribe`）：OpenAI OAuth 的 ASR 能力。
 *
 * 与直通方言的差别只有两处，都不是翻译：
 *   1. 地址：它不在 Codex API 根下面。文本的基址带着 `/codex`，转写端点在它**旁边**——
 *      同一个 `/backend-api` 根（OpenAI-LB 是 `upstream_base.trim_end_matches("/codex") + "/transcribe"`，
 *      同一条推导）；
 *   2. 身份：这条端点是桌面专属的，`codex_cli_rs` 那一支进不去，User-Agent 得是桌面那一个
 *      （见 `oauth.ts` 的 `openaiTranscriptionHeaders`）。
 *
 * 请求体仍是下游那段 multipart，一个字节不改：`model` 是 Norm 用来计价与选址的名字，上游
 * 不需要它（OpenAI-LB 的控制台连这个字段都不发，照样能转写）。只有转写——订阅额度里没有
 * 一条合成的路。
 */
const chatgptDesktop: AudioCodec = {
  dialect: 'chatgpt-desktop',
  kinds: ['transcriptions'],
  serves: (ask) => ask.kind === 'transcriptions',
  headers: openaiTranscriptionHeaders,
  // 基址去掉 `/codex` 才是转写端点所在的根；不带 `/codex` 的基址原样用。
  encode: (_ask, wire, baseUrl) => ({ url: endpointOf(baseUrl.replace(/\/codex\/?$/, ''), '/transcribe'), wire }),
  read: (_ask, reply) => readOpenAITranscription(reply),
  // 订阅的清单端点是 Codex 那批文本型号，转写不在里面；替它补一行，否则选址会按「清单里
  // 没有它」把这条上游划掉（与 Qwen 补音频型号同一个理由）。只补一行，端点本身与型号无关：
  // 多补几个名字只是给同一件事多标几个价。
  catalog: () => [
    { id: 'gpt-4o-transcribe', owned_by: 'openai', modalities: { input: ['audio'], output: ['text'] } },
  ],
};

/** Workers 里没有 Buffer 也要能 base64：分段折字符串，别一次展开几千万个参数。 */
function base64Of(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 8192;
  for (let at = 0; at < bytes.length; at += chunk) {
    binary += String.fromCharCode(...bytes.subarray(at, at + chunk));
  }
  return btoa(binary);
}

/**
 * Qwen 原生方言：把 OpenAI 音频翻成百炼的原生接口，再把应答归一回来。
 *
 * 三件事与 Qwen LB 逐一对应：转写走多模态生成（`input_audio` data URI）；合成按型号行
 * 的「调用方式」走多模态生成或语音合成器；合成的应答给的是一个临时地址，音频要再下载一次。
 */
/**
 * Qwen3-TTS 的四个系统音色（官方 qwen3-tts-flash 音色表：`Cherry` 芊悦、`Serena` 苏瑶、
 * `Ethan` 晨煦、`Chelsie` 千雪；四个都说中文普通话、英语、日语、韩语等十种语言）。
 * 清单问不到「有哪些音色」，所以写在这里；`cosyvoice-v3.5-*` 没有系统音色（见 `voicesFor`）。
 */
const QWEN_SPEECH_VOICES: readonly AudioVoice[] = [
  { id: 'Cherry', name: '芊悦', note: '阳光积极、亲切自然的小姐姐（女）' },
  { id: 'Serena', name: '苏瑶', note: '温柔小姐姐（女）' },
  { id: 'Ethan', name: '晨煦', note: '标准普通话带部分北方口音，阳光温暖（男）' },
  { id: 'Chelsie', name: '千雪', note: '二次元虚拟女友（女）' },
];

const qwenNative: AudioCodec = {
  dialect: 'qwen-native',
  kinds: ['transcriptions', 'speech'],
  serves: (ask) => qwenAudioModelOf(ask.model)?.kind === ask.kind,
  voices: { kind: 'static', voices: QWEN_SPEECH_VOICES },
  // cosyvoice-v3.5-* 不支持系统音色：合成前得先复刻 / 设计一个音色，返回的 ID 填进 voice。
  voicesFor: (model) =>
    model.trim().toLowerCase().includes('cosyvoice-v3.5') ? { kind: 'static', voices: [] } : undefined,
  encode: (ask, wire, baseUrl) => {
    if (ask.kind === 'speech') {
      const row = qwenAudioModelOf(ask.model);
      if (row === null) fail(400, 'audio_model_unpriced', `${ask.model} 不在 Qwen 音频型号表里`);
      const { path, body } = qwenSpeechRequest({ surface: row.surface, model: ask.model, input: ask.input, voice: ask.voice });
      return { url: endpointOf(baseUrl, path), wire: { contentType: 'application/json', body: JSON.stringify(body) } };
    }
    const format = audioFormatOf(ask.file.mime, ask.file.filename);
    if (format === null) {
      fail(400, 'audio_format_unsupported', `认不出这段音频的格式（${ask.file.mime || ask.file.filename}）：请声明 audio/* 的 MIME 或用常见扩展名`);
    }
    const body = qwenTranscriptionBody({
      model: ask.model,
      format,
      language: ask.language,
      mime: ask.file.mime,
      audioBase64: base64Of(ask.file.bytes),
    });
    // 转写只有一条原生接口，路径由 `qwenSpeechRequest` 之外的这一支单独给出。
    return {
      url: endpointOf(baseUrl, '/api/v1/services/aigc/multimodal-generation/generation'),
      wire: { contentType: 'application/json', body: JSON.stringify(body) },
    };
  },
  read: async (ask, reply) => {
    const json = await upstreamJson(reply);
    if (ask.kind === 'transcriptions') {
      const { text, seconds } = readQwenTranscription(json);
      if (text === '') fail(502, 'upstream_transcription_empty', '上游的转写应答里没有文本');
      return {
        kind: 'transcriptions',
        text,
        usage: { ...ZERO_AUDIO_USAGE, milliseconds: Math.round((seconds ?? 0) * 1000) },
      };
    }
    const { audioUrl, characters, inputTokens, outputTokens } = readQwenSpeech(json);
    if (audioUrl === '') fail(502, 'upstream_speech_empty', '上游的合成应答里没有音频地址');
    // ASSUMPTION: 这个地址是上游自己的对象存储，不是客户端能左右的目标。
    // 取错了只会得到一次 502 与一句「音频下载失败」，不改任何账目（这一笔按未成功记账）。
    const download = await fetch(audioUrl);
    if (!download.ok) fail(502, 'audio_download_failed', `合成结果下载失败：上游回 ${download.status}`);
    return {
      kind: 'speech',
      audio: new Uint8Array(await download.arrayBuffer()),
      contentType: download.headers.get('Content-Type') ?? 'audio/wav',
      usage: { ...ZERO_AUDIO_USAGE, characters, input: inputTokens, output: outputTokens },
    };
  },
  catalog: () =>
    QWEN_AUDIO_MODELS.map(({ match, kind }) => ({
      id: match,
      owned_by: 'qwen',
      // 转写吃音频吐文本，合成吃文本吐音频：模态是这两个端点自己的事实。
      modalities: kind === 'transcriptions' ? { input: ['audio'], output: ['text'] } : { input: ['text'], output: ['audio'] },
    })),
};

/**
 * ElevenLabs 原生方言：两条原生端点各自把 OpenAI 音频翻一遍。
 *
 * 三处与 OpenAI 音频不同，都在这一个 codec 里：身份是 `xi-api-key`（不是 Bearer）、合成的声音
 * 在**路径**里（`/v1/text-to-speech/{voice_id}?output_format=…`）、转写的字段名是
 * `model_id` / `language_code` 而不是 `model` / `language`——所以转写不能原样转发，要重拼
 * 一份 multipart。应答那边：合成回来是音频字节（按字符计价，只数输入），转写回来是 JSON
 * （`text` + `audio_duration_secs`，按时长计价）。
 */
const elevenlabsNative: AudioCodec = {
  dialect: 'elevenlabs-native',
  kinds: ['transcriptions', 'speech'],
  serves: (ask) => elevenAudioModelOf(ask.model)?.kind === ask.kind,
  voices: { kind: 'upstream', path: ELEVENLABS_VOICES_PATH, decode: decodeElevenVoices },
  encode: (ask, _wire, baseUrl) => {
    if (ask.kind === 'speech') {
      return {
        url: endpointOf(baseUrl, elevenSpeechPath(ask.voice)),
        wire: {
          contentType: 'application/json',
          body: JSON.stringify(elevenSpeechBody({ model: ask.model, input: ask.input })),
        },
      };
    }
    const wire = elevenTranscriptionWire({
      model: ask.model,
      language: ask.language,
      file: ask.file,
    });
    return { url: endpointOf(baseUrl, ELEVENLABS_STT_PATH), wire };
  },
  read: async (ask, reply) => {
    if (ask.kind === 'transcriptions') {
      const json = await upstreamJson(reply);
      const { text, seconds } = readElevenTranscription(json);
      if (text === '') fail(502, 'upstream_transcription_empty', '上游的转写应答里没有 text 字段');
      return {
        kind: 'transcriptions',
        text,
        usage: { ...ZERO_AUDIO_USAGE, milliseconds: Math.round((seconds ?? 0) * 1000) },
      };
    }
    return {
      kind: 'speech',
      audio: new Uint8Array(await reply.arrayBuffer()),
      contentType: reply.headers.get('Content-Type') ?? 'audio/mpeg',
      usage: { ...ZERO_AUDIO_USAGE, characters: [...ask.input].length },
    };
  },
  catalog: () =>
    ELEVENLABS_AUDIO_MODELS.map(({ match, kind }) => ({
      id: match,
      owned_by: 'elevenlabs',
      modalities: kind === 'transcriptions' ? { input: ['audio'], output: ['text'] } : { input: ['text'], output: ['audio'] },
    })),
};

/**
 * DeepSeek 原生方言：只有合成（`POST /v1/tools/tts`，Bearer 鉴权，回 WAV 流）。
 *
 * 三处与 OpenAI 音频不同：端点叫 `/v1/tools/tts`、请求体说 `text` 与 `voice_id`（没有
 * `input` / `model`）、按**计费字符**算钱（汉字算 2 个，其他算 1 个）。整段 HTTP 直接把
 * 音频字节回给下游；模型名是 Norm 侧的 `deepseek-tts`（端点本身没有型号字段）。
 */
const deepseekNative: AudioCodec = {
  dialect: 'deepseek-native',
  kinds: ['speech'],
  serves: (ask) => ask.kind === 'speech' && deepseekTtsModelOf(ask.model),
  encode: (ask, _wire, baseUrl) => {
    if (ask.kind !== 'speech') fail(400, 'audio_model_unpriced', `${ask.model} 不是合成型号`);
    return {
      url: endpointOf(baseUrl, DEEPSEEK_TTS_PATH),
      wire: {
        contentType: 'application/json',
        body: JSON.stringify(deepseekSpeechRequest({ input: ask.input, voice: ask.voice })),
      },
    };
  },
  read: async (ask, reply) => ({
    kind: 'speech',
    audio: new Uint8Array(await reply.arrayBuffer()),
    contentType: reply.headers.get('Content-Type') ?? 'audio/wav',
    usage: { ...ZERO_AUDIO_USAGE, characters: deepseekBillingCharacters(ask.kind === 'speech' ? ask.input : '') },
  }),
  catalog: () => [
    { id: DEEPSEEK_TTS_MODEL, owned_by: 'deepseek', modalities: { input: ['text'], output: ['audio'] } },
  ],
  voices: { kind: 'static', voices: DEEPSEEK_TTS_VOICES },
};

/**
 * Microsoft Edge TTS 原生方言：免 API Key、音色清单走 Bing voices/list、合成走 WebSocket + Sec-MS-GEC v2。
 */
const edgeTtsNative: AudioCodec = {
  dialect: 'edge-tts-native',
  kinds: ['speech'],
  serves: (ask) => ask.kind === 'speech' && edgeTtsModelOf(ask.model),
  voices: {
    kind: 'upstream',
    path: () => edgeVoicesPath(),
    headers: () => edgeHttpHeaders(),
    decode: decodeEdgeVoices,
  },
  encode: (ask, _wire, baseUrl) => {
    if (ask.kind !== 'speech') fail(400, 'audio_model_unpriced', `${ask.model} 不是合成型号`);
    return {
      url: endpointOf(baseUrl, '/consumer/speech/synthesize/readaloud/edge/v1'),
      wire: { contentType: 'application/json', body: '' },
    };
  },
  read: async () => fail(502, 'upstream_speech_empty', 'Edge TTS 仅通过 WebSocket 执行'),
  execute: async ({ ask, baseUrl, openWebSocket }) => {
    if (ask.kind !== 'speech') fail(400, 'audio_model_unpriced', `${ask.model} 不是合成型号`);
    const result = await synthesizeEdgeSpeech({
      baseUrl,
      voice: ask.voice,
      input: ask.input,
      speed: ask.speed,
      openSocket: openWebSocket,
    });
    if (!result.ok) {
      return {
        ok: false,
        status: result.status,
        body: result.body,
        contentType: result.contentType,
        headers: result.headers,
      };
    }
    return {
      ok: true,
      status: 200,
      answer: {
        kind: 'speech',
        audio: result.audio,
        contentType: result.contentType,
        usage: { ...ZERO_AUDIO_USAGE, characters: result.characters },
      },
    };
  },
  catalog: () => [
    { id: EDGE_TTS_MODEL, owned_by: 'microsoft', modalities: { input: ['text'], output: ['audio'] } },
  ],
};

const AUDIO_CODECS: Record<AudioDialect, AudioCodec> = {
  'openai-audio': openaiAudio,
  'qwen-native': qwenNative,
  'chatgpt-desktop': chatgptDesktop,
  'elevenlabs-native': elevenlabsNative,
  'deepseek-native': deepseekNative,
  'edge-tts-native': edgeTtsNative,
};

/** 取一条上游音频方言的编解码（与文本那条 `.dialect → dialectCodecFor` 同一个思路）。 */
export function audioCodecFor(dialect: AudioDialect): AudioCodec {
  return AUDIO_CODECS[dialect];
}
