/**
 * 直接录音：把麦克风里的一段声音变成一个「服务端认得的音频文件」。
 *
 * 合成页的输入只有一段文字，所以录音这一侧真正要办的事只有一件——把说的话变成字，
 * 转写走的就是同一套 `/v1/audio/transcriptions`。这个文件不碰网络、不碰 MediaRecorder，
 * 只收拢页面反复要判断的三件事：录成哪种格式、文件叫什么、麦克风为什么没开成。
 *
 * 格式只能挑浏览器给的：MediaRecorder 在 Chrome 上是 webm/opus、在 Safari 上只有 mp4，
 * 而服务端认格式看的是 MIME 与扩展名（`src/qwen.ts` 的 `audioFormatOf`）。两者必须一起定，
 * 否则会录出一个 `.bin`，让上游去猜一段它认不出的字节。
 */

/** 录成哪一种：压缩过的优先，体积与上传时间都更小。 */
export const RECORD_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus',
] as const;

/** MIME（去掉 `;codecs=…`）→ 文件名用的扩展名。认不出就是 null。 */
const EXTENSION_BY_MIME: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
};

const baseMimeOf = (mime: string): string => mime.split(';')[0]?.trim().toLowerCase() ?? '';

export function recordingExtension(mime: string): string | null {
  return EXTENSION_BY_MIME[baseMimeOf(mime)] ?? null;
}

/**
 * 录下来的那段字节叫什么：扩展名跟着 MIME 走，服务端凭它认格式。
 *
 * 认不出的类型也照样录——名字写成 `.bin`、类型退回 `application/octet-stream`，
 * 让服务端用 `audio_format_unsupported` 明说一次，比在这里悄悄编一个扩展名干净。
 */
export function recordingFile(blob: Blob, mime: string): File {
  const extension = recordingExtension(mime) ?? 'bin';
  const type = baseMimeOf(mime);
  return new File([blob], `recording.${extension}`, {
    type: type === '' ? 'application/octet-stream' : type,
  });
}

/**
 * 挑一个浏览器支持的类型；一个都不支持就交回空串，让 MediaRecorder 用它自己的默认。
 *
 * `supported` 由页面传 `MediaRecorder.isTypeSupported`：这个文件不引用那个构造器，
 * 才能在 Node 里被测试，也不会在「浏览器根本没有 MediaRecorder」时于模块加载期就炸。
 */
export function pickRecordingMime(
  supported: (mime: string) => boolean,
  candidates: readonly string[] = RECORD_MIME_CANDIDATES,
): string {
  return candidates.find((mime) => supported(mime)) ?? '';
}

/** 录音时长的钟面：`0:07`。秒表要读得像表，不像一次测量结果。 */
export function recordClock(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(total / 60);
  return `${minutes}:${String(total - minutes * 60).padStart(2, '0')}`;
}

/**
 * 转写文字接到已有文字后面：空着就直接写，已有内容就空一格再接。
 *
 * 不覆盖原文——用户可能先打了一半的字，再把下半句说出来。空转写什么都不改：
 * 「没听出字」由页面单独说，不能顺手把已有文字擦掉。
 */
export function joinTranscript(current: string, transcript: string): string {
  const next = transcript.trim();
  if (next === '') return current;
  const base = current.replace(/\s+$/, '');
  return base === '' ? next : `${base} ${next}`;
}

export type MicErrorKey =
  | 'sp.record_denied'
  | 'sp.record_no_device'
  | 'sp.record_busy'
  | 'sp.record_failed';

/**
 * 麦克风没开成的原因 → 一句能照着做的文案。
 *
 * 只认 `DOMException.name`：浏览器把「用户点了不允许」「机器上没有麦克风」「别的程序占着」
 * 说成三个不同的名字，而这三种情况该做的事完全不同——翻成同一句「录音失败」等于没说。
 */
export function micErrorKey(error: unknown): MicErrorKey {
  const name =
    error !== null && typeof error === 'object' && typeof (error as { name?: unknown }).name === 'string'
      ? String((error as { name: string }).name)
      : '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return 'sp.record_denied';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return 'sp.record_no_device';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return 'sp.record_busy';
  }
  return 'sp.record_failed';
}
