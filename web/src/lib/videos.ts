import type { Bill } from '../types';

export type VideoMode = 't2v' | 'i2v' | 'flf' | 'fusion';
export type VideoResolution = '480p' | '720p' | '1080p' | '2k';
export type VideoAspectRatio = 'auto' | '16:9' | '9:16' | '4:3' | '3:4' | '1:1' | '2:3' | '3:2' | '21:9';
export type VideoJobStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled' | 'expired';

export type VideoReferenceDraft = {
  id: string;
  type: 'image' | 'video' | 'audio';
  name: string;
  url: string;
};

export type VideoJobResponse = {
  id: string;
  object: 'video';
  model: string;
  status: VideoJobStatus;
  created_at: number;
  updated_at: number;
  duration: number;
  resolution: VideoResolution;
  aspect_ratio: string | null;
  input_video_seconds: number;
  billable_seconds: number;
  polling_url?: string;
  urls: string[];
  error: { code: string; message: string } | null;
  settled: boolean;
  cost_usd_nanos?: number;
  norm?: Bill;
};

export const VIDEO_RESOLUTIONS: readonly VideoResolution[] = ['480p', '720p', '1080p', '2k'];

export const VIDEO_ASPECT_RATIOS: readonly VideoAspectRatio[] = [
  'auto',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '1:1',
  '2:3',
  '3:2',
  '21:9',
];

export function isTerminalVideoStatus(status: VideoJobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'expired';
}

export function buildVideoRequestBody(params: {
  mode: VideoMode;
  model: string;
  prompt: string;
  duration: number;
  resolution: VideoResolution;
  aspectRatio: VideoAspectRatio;
  audioMode: 'auto' | 'on' | 'off';
  seed: number | null;
  firstFrameUrl: string;
  lastFrameUrl: string;
  references: VideoReferenceDraft[];
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: params.model.trim(),
    duration: params.duration,
    resolution: params.resolution,
  };
  if (params.prompt.trim() !== '') body.prompt = params.prompt.trim();
  if (params.mode === 't2v' || params.mode === 'fusion') {
    body.aspect_ratio = params.aspectRatio;
  }
  if (params.audioMode === 'on') body.generate_audio = true;
  if (params.audioMode === 'off') body.generate_audio = false;
  if (params.seed !== null) body.seed = params.seed;

  if (params.mode === 'i2v') {
    body.frame_images = [{ frame_type: 'first_frame', url: params.firstFrameUrl.trim() }];
  } else if (params.mode === 'flf') {
    body.frame_images = [
      { frame_type: 'first_frame', url: params.firstFrameUrl.trim() },
      { frame_type: 'last_frame', url: params.lastFrameUrl.trim() },
    ];
  } else if (params.mode === 'fusion') {
    body.input_references = params.references
      .filter((r) => r.url.trim() !== '')
      .map((r) => ({
        type: r.type,
        url: r.url.trim(),
        ...(r.name.trim() !== '' ? { name: r.name.trim().replace(/^@+/, '') } : {}),
      }));
  }

  return body;
}
