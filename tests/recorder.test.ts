import { describe, expect, it } from 'vitest';

import {
  joinTranscript,
  micErrorKey,
  pickRecordingMime,
  recordClock,
  recordingExtension,
  recordingFile,
} from '../web/src/lib/recorder';

/**
 * 直接录音这一侧的判断。
 *
 * 页面里唯一会出错的几处都收敛在这几个纯函数上：格式挑错会让服务端认不出这段字节，
 * 名字写错会录出一个 `.bin`，错误映射糊在一起会让「点了不允许」和「没有麦克风」
 * 说成同一句话——这三种情况该做的事完全不同。
 */
describe('录音格式', () => {
  it('挑浏览器支持的第一个：压缩过的优先', () => {
    expect(pickRecordingMime(() => true)).toBe('audio/webm;codecs=opus');
    expect(pickRecordingMime((mime) => mime.startsWith('audio/mp4'))).toBe('audio/mp4');
    expect(pickRecordingMime((mime) => mime === 'audio/ogg;codecs=opus')).toBe('audio/ogg;codecs=opus');
  });

  it('一个都不支持就交回空串，让 MediaRecorder 用它自己的默认', () => {
    expect(pickRecordingMime(() => false)).toBe('');
    expect(pickRecordingMime(() => false, ['audio/wav'])).toBe('');
  });

  it('扩展名跟着 MIME 走，认得出 codecs 参数', () => {
    expect(recordingExtension('audio/webm;codecs=opus')).toBe('webm');
    expect(recordingExtension('audio/mp4')).toBe('m4a');
    expect(recordingExtension('audio/ogg;codecs=opus')).toBe('ogg');
    expect(recordingExtension('audio/x-wav')).toBe('wav');
    expect(recordingExtension('audio/unknown')).toBeNull();
    expect(recordingExtension('')).toBeNull();
  });

  it('文件名带上服务端认得的扩展名，类型去掉 codecs 参数', () => {
    const file = recordingFile(new Blob(['abc'], { type: 'audio/webm;codecs=opus' }), 'audio/webm;codecs=opus');
    expect(file.name).toBe('recording.webm');
    expect(file.type).toBe('audio/webm');
    expect(file.size).toBe(3);
  });

  it('认不出的类型照样录：名字写 .bin，交给服务端明说一次', () => {
    const file = recordingFile(new Blob(['abc']), 'audio/unknown');
    expect(file.name).toBe('recording.bin');
    expect(file.type).toBe('audio/unknown');
  });
});

describe('recordClock', () => {
  it('像一块秒表，不像一次测量结果', () => {
    expect(recordClock(0)).toBe('0:00');
    expect(recordClock(999)).toBe('0:00');
    expect(recordClock(7_400)).toBe('0:07');
    expect(recordClock(65_000)).toBe('1:05');
    expect(recordClock(-1)).toBe('0:00');
  });
});

describe('joinTranscript', () => {
  it('空着就直接填，已有文字就空一格接在后面', () => {
    expect(joinTranscript('', '你好，世界')).toBe('你好，世界');
    expect(joinTranscript('   ', '你好，世界')).toBe('你好，世界');
    expect(joinTranscript('第一句。', '第二句。')).toBe('第一句。 第二句。');
    expect(joinTranscript('第一句。  ', '第二句。')).toBe('第一句。 第二句。');
  });

  it('没听出字就什么都不改：不能顺手把已有文字擦掉', () => {
    expect(joinTranscript('第一句。', '')).toBe('第一句。');
    expect(joinTranscript('第一句。', '   ')).toBe('第一句。');
  });
});

describe('micErrorKey', () => {
  it('点了不允许、没有麦克风、被别的程序占着，三种说法分开', () => {
    expect(micErrorKey({ name: 'NotAllowedError' })).toBe('sp.record_denied');
    expect(micErrorKey({ name: 'NotFoundError' })).toBe('sp.record_no_device');
    expect(micErrorKey({ name: 'NotReadableError' })).toBe('sp.record_busy');
    expect(micErrorKey(new Error('别的什么'))).toBe('sp.record_failed');
    expect(micErrorKey(null)).toBe('sp.record_failed');
  });
});
