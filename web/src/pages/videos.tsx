import {
  DownloadIcon,
  Loader2Icon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { consumerError } from '../api';
import { BillBar, type Bill } from '../components/call-bill';
import { ModelPicker } from '../components/model-picker';
import { UpstreamPicker } from '../components/upstream-picker';
import { Empty, ErrorNote, ToolIntro } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Textarea } from '../components/ui/textarea';
import { consumerResponse } from '../consumer-key';
import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import { useIdentity } from '../identity-context';
import { candidateModels } from '../lib/catalog';
import { pinnedProviderHeaders } from '../lib/upstreams';
import {
  VIDEO_ASPECT_RATIOS,
  VIDEO_RESOLUTIONS,
  buildVideoRequestBody,
  isTerminalVideoStatus,
  type VideoAspectRatio,
  type VideoJobResponse,
  type VideoJobStatus,
  type VideoMode,
  type VideoReferenceDraft,
  type VideoResolution,
} from '../lib/videos';
import { useModelCatalog } from '../queries';

const MODES: readonly VideoMode[] = ['t2v', 'i2v', 'flf', 'fusion'];
const VIDEO_PROTOCOLS = ['pixverse', 'sand-ai', 'sand-ai-cn'] as const;
const POLL_INTERVAL_MS = 4000;

function statusVariant(status: VideoJobStatus): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'completed') return 'default';
  if (status === 'failed' || status === 'cancelled' || status === 'expired') return 'destructive';
  if (status === 'in_progress') return 'secondary';
  return 'outline';
}

export function VideosPage() {
  const { t } = useI18n();
  const { identity } = useIdentity();
  const catalog = useModelCatalog(true);

  const options = useMemo(
    () => candidateModels(catalog.data, { protocols: [...VIDEO_PROTOCOLS], output: 'video' }),
    [catalog.data],
  );

  const [mode, setMode] = useState<VideoMode>('t2v');
  const [model, setModel] = useState('');
  const [providerId, setProviderId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [durationText, setDurationText] = useState('5');
  const [resolution, setResolution] = useState<VideoResolution>('720p');
  const [aspectRatio, setAspectRatio] = useState<VideoAspectRatio>('16:9');
  const [audioMode, setAudioMode] = useState<'auto' | 'on' | 'off'>('auto');
  const [seedText, setSeedText] = useState('');
  const [firstFrameUrl, setFirstFrameUrl] = useState('');
  const [lastFrameUrl, setLastFrameUrl] = useState('');
  const [references, setReferences] = useState<VideoReferenceDraft[]>([
    { id: 'ref-1', type: 'image', name: 'image1', url: '' },
  ]);
  const nextRefId = useRef(2);

  const [submitting, setSubmitting] = useState(false);
  const [polling, setPolling] = useState(false);
  const [autoPoll, setAutoPoll] = useState(false);
  const [lookupId, setLookupId] = useState('');
  const [job, setJob] = useState<VideoJobResponse | null>(null);
  const [bill, setBill] = useState<Bill | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!model && options.length > 0) setModel(options[0]);
  }, [model, options]);

  // MAGI-2 / MAGI-2.5 仅支持 1080p；切换至该系列型号时自动对齐默认分辨率，避免误用 720p 触发 400。
  useEffect(() => {
    const bare = model.trim().toLowerCase().split(/[/:]/).pop() ?? '';
    if (bare.startsWith('magi-') && resolution !== '1080p') {
      setResolution('1080p');
    }
  }, [model, resolution]);

  const pollJob = useCallback(
    async (jobId: string) => {
      const cleanId = jobId.trim();
      if (!cleanId) return;
      setPolling(true);
      try {
        const response = await consumerResponse({
          address: identity.address,
          path: `/v1/videos/${encodeURIComponent(cleanId)}`,
          method: 'GET',
        });
        if (!response.ok) throw await consumerError(response);
        const data = (await response.json()) as VideoJobResponse;
        setJob(data);
        setLookupId(data.id);
        if (data.norm) setBill(data.norm);
        if (isTerminalVideoStatus(data.status)) {
          setAutoPoll(false);
        }
        setError(null);
      } catch (caught) {
        setError((caught as Error).message);
        setAutoPoll(false);
      } finally {
        setPolling(false);
      }
    },
    [identity.address],
  );

  useEffect(() => {
    if (!autoPoll || !job || isTerminalVideoStatus(job.status)) return;
    const timer = window.setInterval(() => {
      void pollJob(job.id);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [autoPoll, job, pollJob]);

  const addReference = () => {
    const id = `ref-${nextRefId.current}`;
    nextRefId.current += 1;
    const imageCount = references.filter((r) => r.type === 'image').length + 1;
    setReferences((prev) => [...prev, { id, type: 'image', name: `image${imageCount}`, url: '' }]);
  };

  const updateReference = (id: string, patch: Partial<VideoReferenceDraft>) => {
    setReferences((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const removeReference = (id: string) => {
    setReferences((prev) => prev.filter((r) => r.id !== id));
  };

  const submit = async () => {
    setError(null);
    const cleanModel = model.trim();
    if (!cleanModel) return setError(t('vd.need_model'));

    const duration = Number(durationText.trim());
    if (!Number.isInteger(duration) || duration < 1 || duration > 60) {
      return setError(t('vd.bad_duration'));
    }

    let seed: number | null = null;
    if (seedText.trim() !== '') {
      const parsed = Number(seedText.trim());
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 2_147_483_647) {
        return setError(t('vd.bad_seed'));
      }
      seed = parsed;
    }

    if (mode === 't2v' && !prompt.trim()) return setError(t('vd.need_prompt'));
    if (mode === 'i2v' && !firstFrameUrl.trim()) return setError(t('vd.need_first_frame'));
    if (mode === 'flf' && (!firstFrameUrl.trim() || !lastFrameUrl.trim())) {
      return setError(t('vd.need_last_frame'));
    }
    if (mode === 'fusion') {
      const nonEmpty = references.filter((r) => r.url.trim() !== '');
      if (nonEmpty.length === 0) return setError(t('vd.need_references'));
      if (nonEmpty.some((r) => r.type === 'image' || r.type === 'video') && !prompt.trim()) {
        return setError(t('vd.need_prompt'));
      }
    }

    setSubmitting(true);
    try {
      const body = buildVideoRequestBody({
        mode,
        model: cleanModel,
        prompt,
        duration,
        resolution,
        aspectRatio,
        audioMode,
        seed,
        firstFrameUrl,
        lastFrameUrl,
        references,
      });
      const response = await consumerResponse({
        address: identity.address,
        path: '/v1/videos',
        method: 'POST',
        headers: pinnedProviderHeaders(providerId),
        body: JSON.stringify(body),
      });
      if (!response.ok) throw await consumerError(response);
      const data = (await response.json()) as VideoJobResponse;
      setJob(data);
      setLookupId(data.id);
      if (data.norm) setBill(data.norm);
      setAutoPoll(!isTerminalVideoStatus(data.status));
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const videoUrl = job?.urls?.[0] ?? null;

  return (
    <div className="flex min-h-full flex-col gap-4">
      <ToolIntro
        description={t('vd.desc')}
        actions={<code className="text-[11px] text-muted-foreground">{t('vd.entry')}</code>}
      />

      <div className="grid gap-4 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3">
          <div className="flex flex-col gap-1.5">
            <Label>{t('vd.mode')}</Label>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {MODES.map((m) => (
                <Button
                  key={m}
                  type="button"
                  size="sm"
                  variant={mode === m ? 'default' : 'outline'}
                  className="justify-center text-xs"
                  onClick={() => setMode(m)}
                >
                  {t(`vd.mode_${m}` as CopyKey)}
                </Button>
              ))}
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <ModelPicker
              value={model}
              onChange={setModel}
              options={options}
              placeholder={t('vd.model_placeholder')}
              status={
                catalog.isPending
                  ? t('tool.models_loading')
                  : catalog.isError
                    ? t('tool.models_failed')
                    : options.length > 0
                      ? t('vd.models_count', { count: options.length })
                      : t('vd.no_model')
              }
            />
            <UpstreamPicker
              value={providerId}
              onChange={setProviderId}
              catalog={catalog.data}
              model={model}
              protocols={VIDEO_PROTOCOLS}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>{t('vd.prompt')}</Label>
            <Textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t('vd.prompt_placeholder')}
              rows={4}
              className="min-h-24 resize-y"
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
          </div>

          {mode === 'i2v' || mode === 'flf' ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className={mode === 'i2v' ? 'flex flex-col gap-1.5 sm:col-span-2' : 'flex flex-col gap-1.5'}>
                <Label>{t('vd.first_frame')}</Label>
                <Input
                  type="url"
                  value={firstFrameUrl}
                  onChange={(event) => setFirstFrameUrl(event.target.value)}
                  placeholder={t('vd.url_placeholder')}
                />
              </div>
              {mode === 'flf' ? (
                <div className="flex flex-col gap-1.5">
                  <Label>{t('vd.last_frame')}</Label>
                  <Input
                    type="url"
                    value={lastFrameUrl}
                    onChange={(event) => setLastFrameUrl(event.target.value)}
                    placeholder={t('vd.url_placeholder')}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {mode === 'fusion' ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <Label>{t('vd.references')}</Label>
                <Button type="button" variant="outline" size="sm" onClick={addReference}>
                  <PlusIcon />
                  {t('vd.ref_add')}
                </Button>
              </div>
              <div className="flex flex-col gap-2">
                {references.map((ref) => (
                  <div key={ref.id} className="grid gap-2 sm:grid-cols-[6.5rem_6.5rem_minmax(0,1fr)_auto]">
                    <Select
                      value={ref.type}
                      onValueChange={(next) =>
                        updateReference(ref.id, { type: next as 'image' | 'video' | 'audio' })
                      }
                      items={[
                        { value: 'image', label: t('vd.ref_type_image') },
                        { value: 'video', label: t('vd.ref_type_video') },
                        { value: 'audio', label: t('vd.ref_type_audio') },
                      ]}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="image">{t('vd.ref_type_image')}</SelectItem>
                        <SelectItem value="video">{t('vd.ref_type_video')}</SelectItem>
                        <SelectItem value="audio">{t('vd.ref_type_audio')}</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input
                      value={ref.name}
                      onChange={(event) => updateReference(ref.id, { name: event.target.value })}
                      placeholder={t('vd.ref_name_placeholder')}
                      className="font-mono text-xs"
                    />
                    <Input
                      type="url"
                      value={ref.url}
                      onChange={(event) => updateReference(ref.id, { url: event.target.value })}
                      placeholder={t('vd.url_placeholder')}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={references.length <= 1}
                      onClick={() => removeReference(ref.id)}
                      aria-label={t('vd.ref_remove')}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-muted-foreground">{t('vd.references_hint')}</p>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="flex flex-col gap-1.5">
              <Label>{t('vd.duration')}</Label>
              <Input
                type="number"
                min={1}
                max={60}
                value={durationText}
                onChange={(event) => setDurationText(event.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>{t('vd.resolution')}</Label>
              <Select
                value={resolution}
                onValueChange={(next) => setResolution(next as VideoResolution)}
                items={VIDEO_RESOLUTIONS.map((v) => ({ value: v, label: v }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {VIDEO_RESOLUTIONS.map((v) => (
                    <SelectItem key={v} value={v}>
                      <span className="font-mono text-xs">{v}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>{t('vd.aspect_ratio')}</Label>
              <Select
                value={aspectRatio}
                onValueChange={(next) => setAspectRatio(next as VideoAspectRatio)}
                disabled={mode === 'i2v' || mode === 'flf'}
                items={VIDEO_ASPECT_RATIOS.map((v) => ({ value: v, label: v }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {VIDEO_ASPECT_RATIOS.map((v) => (
                    <SelectItem key={v} value={v}>
                      <span className="font-mono text-xs">{v}</span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label>{t('vd.audio')}</Label>
              <Select
                value={audioMode}
                onValueChange={(next) => setAudioMode(next as 'auto' | 'on' | 'off')}
                items={[
                  { value: 'auto', label: t('vd.audio_auto') },
                  { value: 'on', label: t('vd.audio_on') },
                  { value: 'off', label: t('vd.audio_off') },
                ]}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">{t('vd.audio_auto')}</SelectItem>
                  <SelectItem value="on">{t('vd.audio_on')}</SelectItem>
                  <SelectItem value="off">{t('vd.audio_off')}</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>{t('vd.seed')}</Label>
              <Input
                type="number"
                min={0}
                max={2147483647}
                value={seedText}
                onChange={(event) => setSeedText(event.target.value)}
                placeholder={t('vd.seed_placeholder')}
              />
            </div>
          </div>

          {error ? <ErrorNote title={t('vd.failed')} message={error} /> : null}

          <div className="flex items-center justify-end">
            <Button onClick={() => void submit()} disabled={submitting}>
              {submitting ? <Loader2Icon className="animate-spin" /> : null}
              {submitting ? t('vd.submitting') : t('vd.submit')}
            </Button>
          </div>
        </section>

        <section className="flex min-h-[26rem] flex-col rounded-xl border border-border bg-card lg:min-h-0">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold">{t('vd.result')}</h2>
              {job ? (
                <Badge variant={statusVariant(job.status)}>
                  {t(`vd.status_${job.status}` as CopyKey)}
                </Badge>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5">
              <Input
                value={lookupId}
                onChange={(event) => setLookupId(event.target.value)}
                placeholder={t('vd.lookup_placeholder')}
                className="h-7 w-44 font-mono text-xs"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={polling || !lookupId.trim()}
                onClick={() => void pollJob(lookupId)}
              >
                <RefreshCwIcon className={polling ? 'size-3.5 animate-spin' : 'size-3.5'} />
                {t('vd.poll_now')}
              </Button>
              {job && !isTerminalVideoStatus(job.status) ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setAutoPoll((v) => !v)}
                >
                  {autoPoll ? <PauseIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
                  {autoPoll ? t('vd.stop_poll') : t('vd.resume_poll')}
                </Button>
              ) : null}
              {videoUrl ? (
                <a
                  href={videoUrl}
                  target="_blank"
                  rel="noreferrer"
                  download={`${job?.id ?? 'norm-video'}.mp4`}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-border px-2 text-[0.8rem] font-medium hover:bg-muted"
                >
                  <DownloadIcon className="size-3.5" />
                  {t('vd.download')}
                </a>
              ) : null}
            </div>
          </header>

          <div className="flex flex-1 flex-col items-center justify-center gap-3 overflow-auto p-3">
            {job ? (
              <div className="flex w-full flex-col items-center gap-3">
                <p className="w-full rounded-lg border border-border bg-muted/40 px-3 py-2 font-mono text-xs text-muted-foreground">
                  {t('vd.job_meta', {
                    id: job.id,
                    resolution: job.resolution,
                    duration: job.duration,
                    extra:
                      job.input_video_seconds > 0
                        ? t('vd.job_extra_input', { secs: job.input_video_seconds })
                        : '',
                    billable: job.billable_seconds,
                  })}
                </p>

                {videoUrl ? (
                  <video
                    src={videoUrl}
                    controls
                    playsInline
                    className="max-h-[28rem] w-full rounded-lg border border-border bg-black"
                  />
                ) : job.error ? (
                  <ErrorNote title={job.error.code} message={job.error.message} />
                ) : (
                  <div className="flex flex-col items-center gap-2 py-12 text-sm text-muted-foreground">
                    <Loader2Icon className="size-6 animate-spin" />
                    <span>{autoPoll ? t('vd.polling_hint') : t(`vd.status_${job.status}` as CopyKey)}</span>
                  </div>
                )}
              </div>
            ) : (
              <Empty className="border-0">{t('vd.empty')}</Empty>
            )}
          </div>

          <BillBar bill={bill} empty={t('tool.bill_empty')} />
        </section>
      </div>
    </div>
  );
}
