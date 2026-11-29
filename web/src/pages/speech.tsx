import { DownloadIcon, Loader2Icon, MicIcon, SquareIcon } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { consumerError } from '../api';
import { BillBar, type Bill } from '../components/call-bill';
import { ModelPicker } from '../components/model-picker';
import { Empty, ErrorNote, PageHeader } from '../components/page';
import { Button } from '../components/ui/button';
import { Label } from '../components/ui/label';
import { Textarea } from '../components/ui/textarea';
import { consumerResponse } from '../consumer-key';
import { useI18n } from '../i18n';
import { useIdentity } from '../identity-context';
import { billFromHeaders, formatBytes, formatDuration } from '../lib/audio';
import { candidateModels } from '../lib/catalog';
import { usd } from '../lib/format';
import {
  joinTranscript,
  micErrorKey,
  pickRecordingMime,
  recordClock,
  recordingFile,
} from '../lib/recorder';
import { useModelCatalog } from '../queries';

/** Qwen 的三代音色：清单问不到「有哪些音色」，所以给几个常见名字，再留一个手填。 */
const VOICES = ['Cherry', 'Serena', 'Ethan', 'Chelsie'];

/**
 * 录音之后要转写，所以这一侧还要一个「听得懂」的型号。清单里声明了音频输入的模型就跟着
 * 清单走；一个都没有就留 Qwen 的那一个——打出去被拒时服务端会说明是哪个型号没价目。
 */
const DEFAULT_ASR = 'qwen-audio-3.0-asr-flash';

/** 一次录音的状态：停下来之前在录，停下来之后在转写。 */
type Recording = 'idle' | 'recording' | 'transcribing';

/**
 * 语音合成：`POST /v1/audio/speech`，回 WAV 字节。
 *
 * 钱没法塞进音频里，所以账单挂在响应头上（`X-Norm-Fee-Nanos` 那一套）——这里把响应头
 * 读成账单条，与文本那条路共用一个组件。按字符（或按 token）计价，没有兜底价。
 *
 * 「直接录音」不是另一条转发面：说话只是另一种打字方式。停下来就把这段送去
 * `/v1/audio/transcriptions` 转成文字填进输入框，然后照旧按「合成」——所以这一笔转写
 * 也是要花钱的，它自己的时长与费用就贴在填进来的那一刻旁边，不并进合成那一笔的账单条。
 */
export function SpeechPage() {
  const { t } = useI18n();
  const { identity: who } = useIdentity();
  const catalog = useModelCatalog(true);
  const options = useMemo(() => candidateModels(catalog.data, { output: 'audio' }), [catalog.data]);
  const asrOptions = useMemo(() => candidateModels(catalog.data, { input: 'audio' }), [catalog.data]);

  const [model, setModel] = useState('qwen3-tts-flash');
  const [voice, setVoice] = useState(VOICES[0]);
  const [text, setText] = useState('');
  const [clip, setClip] = useState<{ url: string; bytes: number } | null>(null);
  const [bill, setBill] = useState<Bill | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const urlRef = useRef<string | null>(null);

  const [asrModel, setAsrModel] = useState(DEFAULT_ASR);
  const [mic, setMic] = useState<Recording>('idle');
  const [recordMs, setRecordMs] = useState(0);
  const [recordError, setRecordError] = useState<string | null>(null);
  /** 上一次录音转成的文字花了多少：转写是另一笔账，贴在文字被填进来的那一行上说清楚。 */
  const [filled, setFilled] = useState<{ durationMs: number; fee: number | null } | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const clockRef = useRef<number | null>(null);
  /** 取消 = 这段丢掉：`onstop` 里据此决定要不要真的送去转写（转写要花钱）。 */
  const cancelledRef = useRef(false);

  useEffect(() => {
    if (options.length > 0) setModel((current) => (options.includes(current) ? current : options[0]));
  }, [options]);

  useEffect(() => {
    if (asrOptions.length > 0) setAsrModel((current) => (asrOptions.includes(current) ? current : asrOptions[0]));
  }, [asrOptions]);

  // blob URL 占着内存：换一段就释放上一段，离开页面也释放。
  const replaceClip = (next: { url: string; bytes: number } | null) => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = next?.url ?? null;
    setClip(next);
  };
  useEffect(() => () => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
  }, []);

  /** 把麦克风放掉：轨道不关，浏览器标签页会一直亮着「正在录音」。 */
  const releaseMic = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (clockRef.current !== null) {
      window.clearInterval(clockRef.current);
      clockRef.current = null;
    }
  }, []);

  /** 一段录音 → 一段文字。填进输入框，不覆盖已经打过的一半。 */
  const transcribe = useCallback(
    async (blob: Blob, mime: string) => {
      setMic('transcribing');
      setRecordError(null);
      try {
        const file = recordingFile(blob, mime);
        const form = new FormData();
        form.append('file', file, file.name);
        form.append('model', asrModel.trim());

        // multipart 的边界由浏览器现生成：这里绝不能自己塞 Content-Type。
        const response = await consumerResponse({
          address: who.address,
          path: '/v1/audio/transcriptions',
          method: 'POST',
          body: form,
        });
        if (!response.ok) throw await consumerError(response);

        const payload = (await response.json()) as { text?: string; norm?: Bill };
        const transcript = (payload.text ?? '').trim();
        if (transcript === '') {
          setRecordError(t('sp.record_empty'));
          return;
        }
        setText((current) => joinTranscript(current, transcript));
        setFilled({ durationMs: payload.norm?.audio_ms ?? 0, fee: payload.norm?.fee_nanos ?? null });
      } catch (caught) {
        setRecordError((caught as Error).message);
      } finally {
        setMic('idle');
      }
    },
    [asrModel, t, who.address],
  );

  const startRecording = useCallback(async () => {
    setRecordError(null);
    setFilled(null);

    // 非 HTTPS 页面与没有 MediaRecorder 的浏览器：先明说，别让人对着一个不动的按钮猜。
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setRecordError(t('sp.record_unsupported'));
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (caught) {
      setRecordError(t(micErrorKey(caught)));
      return;
    }

    const mime = pickRecordingMime((type) => MediaRecorder.isTypeSupported(type));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, mime === '' ? undefined : { mimeType: mime });
    } catch (caught) {
      stream.getTracks().forEach((track) => track.stop());
      setRecordError((caught as Error).message);
      return;
    }

    streamRef.current = stream;
    recorderRef.current = recorder;
    chunksRef.current = [];
    cancelledRef.current = false;

    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunksRef.current.push(event.data);
    };
    recorder.onstop = () => {
      const chunks = chunksRef.current;
      chunksRef.current = [];
      // 用 MediaRecorder 自报的类型：它可能没接我们挑的那个，说了算的是它。
      const type = recorder.mimeType !== '' ? recorder.mimeType : mime;
      releaseMic();
      if (cancelledRef.current) {
        setMic('idle');
        return;
      }
      if (chunks.length === 0) {
        setMic('idle');
        setRecordError(t('sp.record_empty'));
        return;
      }
      void transcribe(new Blob(chunks, { type }), type);
    };

    startedAtRef.current = Date.now();
    setRecordMs(0);
    clockRef.current = window.setInterval(() => setRecordMs(Date.now() - startedAtRef.current), 200);
    recorder.start();
    setMic('recording');
  }, [releaseMic, t, transcribe]);

  const stopRecording = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }, []);

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    else {
      releaseMic();
      setMic('idle');
    }
  }, [releaseMic]);

  // 离开页面时把麦克风关掉：录到一半就走的人不该留下一个还在录音的标签页。
  useEffect(
    () => () => {
      cancelledRef.current = true;
      const recorder = recorderRef.current;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      streamRef.current?.getTracks().forEach((track) => track.stop());
      if (clockRef.current !== null) window.clearInterval(clockRef.current);
    },
    [],
  );

  const speak = async () => {
    setError(null);
    if (!text.trim()) return setError(t('sp.need_text'));
    if (!model.trim()) return setError(t('sp.need_model'));
    if (!voice.trim()) return setError(t('sp.need_voice'));

    setRunning(true);
    setBill(null);
    replaceClip(null);

    try {
      const response = await consumerResponse({
        address: who.address,
        path: '/v1/audio/speech',
        method: 'POST',
        body: JSON.stringify({ input: text.trim(), model: model.trim(), voice: voice.trim() }),
      });
      if (!response.ok) throw await consumerError(response);

      const blob = await response.blob();
      replaceClip({ url: URL.createObjectURL(blob), bytes: blob.size });
      setBill(billFromHeaders(response.headers));
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="flex min-h-full flex-col gap-4">
      <PageHeader
        title={t('sp.title')}
        description={t('sp.desc')}
        actions={<code className="text-[11px] text-muted-foreground">{t('sp.entry')}</code>}
      />

      <div className="grid gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label>{t('sp.text')}</Label>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-muted-foreground">{t('sp.count', { count: text.length })}</span>
                <Button
                  variant={mic === 'recording' ? 'destructive' : 'ghost'}
                  size="xs"
                  onClick={() => (mic === 'recording' ? stopRecording() : void startRecording())}
                  disabled={mic === 'transcribing'}
                  title={mic === 'recording' ? t('sp.record_stop') : t('sp.record_hint')}
                >
                  {mic === 'recording' ? (
                    <SquareIcon className="size-3.5" />
                  ) : mic === 'transcribing' ? (
                    <Loader2Icon className="size-3.5 animate-spin" />
                  ) : (
                    <MicIcon className="size-3.5" />
                  )}
                  {mic === 'recording'
                    ? t('sp.record_stop')
                    : mic === 'transcribing'
                      ? t('sp.record_transcribing')
                      : t('sp.record')}
                </Button>
              </div>
            </div>
            <Textarea
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={t('sp.placeholder')}
              rows={6}
              className="min-h-32 resize-y"
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault();
                  void speak();
                }
              }}
            />
            {mic === 'recording' ? (
              <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="size-2 animate-pulse rounded-full bg-destructive" aria-hidden="true" />
                <span>{t('sp.recording')}</span>
                <code className="text-foreground tabular-nums">{recordClock(recordMs)}</code>
                <span className="flex-1" />
                <Button variant="ghost" size="xs" onClick={cancelRecording}>
                  {t('action.cancel')}
                </Button>
              </div>
            ) : null}
            {mic !== 'recording' && filled ? (
              <p className="text-[11px] text-muted-foreground">
                {t('sp.record_filled', { duration: formatDuration(filled.durationMs), cost: usd(filled.fee) })}
              </p>
            ) : null}
          </div>

          {recordError ? <ErrorNote title={t('sp.record_failed')} message={recordError} /> : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <ModelPicker
              value={model}
              onChange={setModel}
              options={options}
              placeholder={t('sp.model_placeholder')}
              status={
                catalog.isPending
                  ? t('tool.models_loading')
                  : catalog.isError
                    ? t('tool.models_failed')
                    : options.length > 0
                      ? t('sp.models_count', { count: options.length })
                      : t('sp.models_empty')
              }
            />
            <ModelPicker
              label={t('sp.voice')}
              value={voice}
              onChange={setVoice}
              options={VOICES}
              placeholder={t('sp.voice_placeholder')}
              status={t('sp.voice_hint')}
            />
          </div>

          {error ? <ErrorNote title={t('sp.failed')} message={error} /> : null}

          <div className="flex items-center justify-end">
            <Button onClick={() => void speak()} disabled={running}>
              {running ? <Loader2Icon className="animate-spin" /> : null}
              {running ? t('sp.running') : t('sp.run')}
            </Button>
          </div>
        </section>

        <section className="flex min-h-[26rem] flex-col rounded-xl border border-border bg-card lg:min-h-0">
          <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <h2 className="text-sm font-semibold">{t('sp.result')}</h2>
            {clip ? (
              <a
                href={clip.url}
                download="norm-speech.wav"
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-border px-2 text-[0.8rem] font-medium hover:bg-muted"
              >
                <DownloadIcon className="size-3.5" />
                {t('sp.download')}
              </a>
            ) : null}
          </header>
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-3 py-3">
            {clip ? (
              <>
                {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                <audio controls src={clip.url} className="w-full" />
                <p className="text-[11px] text-muted-foreground">{t('sp.size', { size: formatBytes(clip.bytes) })}</p>
              </>
            ) : (
              <Empty className="w-full border-0">{running ? t('sp.running') : t('sp.empty')}</Empty>
            )}
          </div>
          <BillBar bill={bill} empty={t('tool.bill_empty')} />
        </section>
      </div>
    </div>
  );
}
