/**
 * 录音的那台小机器：麦克风进去，一个音频文件出来。
 *
 * 两个工具页要的是同一件事——转写页把它当成一个待转写的文件，合成页把它当成一段要说的话；
 * 差别全在「拿到文件之后」。所以这里只管从按下到拿到文件这一路：权限、格式、计时、取消、
 * 开不成时说什么。拿到的 `File` 交回给页面，页面自己决定下一步。
 *
 * 不放在页面里各写一遍的理由很实在：麦克风是「用完了要还」的资源——中途离开、点了取消、
 * 用户拒绝授权，每一条路都得把轨道关掉、把计时器停掉。这种清理写两遍，迟早有一份忘了。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useI18n } from '../i18n';
import { micErrorKey, pickRecordingMime, recordingFile } from './recorder';

export type Recorder = {
  /** 正在录：按钮该变红、界面该出计时。 */
  recording: boolean;
  /** 已经录了多久（毫秒），只在录音时有意义。 */
  elapsedMs: number;
  /** 麦克风没开成、或这一段是空的。已经翻成人话，页面只负责放在哪儿说。 */
  error: string | null;
  start: () => void;
  stop: () => void;
  /** 取消 = 这段丢掉：不交给页面，也不会被送去转写。 */
  cancel: () => void;
  clearError: () => void;
};

export function useRecorder(onClip: (file: File) => void): Recorder {
  const { t } = useI18n();

  // 回调存进 ref：`start` 的身份不该跟着页面每次渲染变化，否则每次都是一个新的点击目标。
  const clipRef = useRef(onClip);
  useEffect(() => {
    clipRef.current = onClip;
  }, [onClip]);

  const [recording, setRecording] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const clockRef = useRef<number | null>(null);
  /** 取消 = 这段不要了：`onstop` 里据此决定交不交给页面。 */
  const cancelledRef = useRef(false);
  /** 上一次点击还在向浏览器要麦克风：再点一次不该开出第二条流。 */
  const openingRef = useRef(false);

  /** 把麦克风还回去：轨道不关，标签页会一直亮着「正在录音」。 */
  const release = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (clockRef.current !== null) {
      window.clearInterval(clockRef.current);
      clockRef.current = null;
    }
  }, []);

  const begin = useCallback(async () => {
    if (openingRef.current || recorderRef.current !== null) return;
    setError(null);

    // 非 HTTPS 页面与没有 MediaRecorder 的浏览器：先明说，别让人对着一个不动的按钮猜。
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setError(t('mic.unsupported'));
      return;
    }

    openingRef.current = true;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (caught) {
      setError(t(micErrorKey(caught)));
      return;
    } finally {
      openingRef.current = false;
    }

    const mime = pickRecordingMime((type) => MediaRecorder.isTypeSupported(type));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, mime === '' ? undefined : { mimeType: mime });
    } catch (caught) {
      stream.getTracks().forEach((track) => track.stop());
      setError((caught as Error).message);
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
      // 用 MediaRecorder 自报的类型：它可能没接我们挑的那一个，说了算的是它。
      const type = recorder.mimeType !== '' ? recorder.mimeType : mime;
      recorderRef.current = null;
      release();
      setRecording(false);
      if (cancelledRef.current) return;
      if (chunks.length === 0) {
        setError(t('mic.empty'));
        return;
      }
      clipRef.current(recordingFile(new Blob(chunks, { type }), type));
    };

    startedAtRef.current = Date.now();
    setElapsedMs(0);
    clockRef.current = window.setInterval(() => setElapsedMs(Date.now() - startedAtRef.current), 200);
    recorder.start();
    setRecording(true);
  }, [release, t]);

  const start = useCallback(() => {
    void begin();
  }, [begin]);

  const stop = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }, []);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    else {
      release();
      setRecording(false);
    }
  }, [release]);

  const clearError = useCallback(() => setError(null), []);

  // 录到一半就离开页面：把麦克风关掉，别留下一个还在录音的标签页。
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

  return { recording, elapsedMs, error, start, stop, cancel, clearError };
}
