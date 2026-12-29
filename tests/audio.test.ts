import { afterEach, describe, expect, it, vi } from 'vitest';

import { audioCodecFor, readSpeechAsk, readTranscriptionAsk } from '../src/audio';
import { receiptHeaders } from '../src/routes/billing';
import { audioRateFor, quoteAudio, ZERO_AUDIO_USAGE } from '../src/pricing';
import {
  audioFormatOf,
  QWEN_AUDIO_MODELS,
  qwenSpeechRequest,
  qwenTranscriptionBody,
  readQwenSpeech,
  readQwenTranscription,
} from '../src/qwen';

const base64url = (value: string): string => btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** 造一份 OpenAI OAuth 凭据：`chatgpt_account_id` 在 access token 的 claim 里。 */
const credentialText = (accountId: string): string =>
  JSON.stringify({
    access_token: `header.${base64url(JSON.stringify({ exp: 1, 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }))}.signature`,
    refresh_token: 'rt_123',
  });

describe('Qwen 的原生音频接口（Qwen LB 那一层适配）', () => {
  it('格式：MIME 与扩展名都认得，认不出就交回 null', () => {
    expect(audioFormatOf('audio/wav', 'clip.bin')).toBe('wav');
    expect(audioFormatOf('audio/mpeg', 'clip')).toBe('mp3');
    expect(audioFormatOf('audio/x-m4a', 'clip')).toBe('m4a');
    expect(audioFormatOf('application/octet-stream', 'clip.webm')).toBe('webm');
    expect(audioFormatOf('video/mp4', 'clip.mov')).toBe('mov');
    expect(audioFormatOf('application/octet-stream', 'clip.unknown')).toBeNull();
  });

  it('转写请求：音频折成 data URI 进 input_audio，语言只在上游认得出时带', () => {
    const body = qwenTranscriptionBody({
      model: 'qwen-audio-3.0-asr-flash',
      format: 'wav',
      language: 'zh',
      mime: 'audio/wav',
      audioBase64: 'AAAA',
    }) as Record<string, any>;
    expect(body.model).toBe('qwen-audio-3.0-asr-flash');
    expect(body.parameters).toEqual({ format: 'wav', language_hints: ['zh'] });
    expect(body.input.messages[0].content[0]).toEqual({
      type: 'input_audio',
      input_audio: { data: 'data:audio/wav;base64,AAAA' },
    });

    // `auto` 与空值都不带 language_hints：让上游自己认，不替它猜。
    const auto = qwenTranscriptionBody({
      model: 'm',
      format: 'wav',
      language: 'auto',
      mime: 'audio/wav',
      audioBase64: 'AAAA',
    }) as Record<string, any>;
    expect(auto.parameters).toEqual({ format: 'wav' });
  });

  it('合成的两条原生接口由型号的调用方式决定，与计价无关', () => {
    const multi = qwenSpeechRequest({ surface: 'generation', model: 'qwen3-tts-flash', input: '你好', voice: 'Cherry' });
    expect(multi.path).toBe('/api/v1/services/aigc/multimodal-generation/generation');
    expect(multi.body).toEqual({ model: 'qwen3-tts-flash', input: { text: '你好', voice: 'Cherry' } });

    const synth = qwenSpeechRequest({ surface: 'synthesizer', model: 'cosyvoice-v3.5-flash', input: '你好', voice: 'v' });
    expect(synth.path).toBe('/api/v1/services/audio/tts/SpeechSynthesizer');
    expect(synth.body).toEqual({
      model: 'cosyvoice-v3.5-flash',
      input: { text: '你好', voice: 'v', format: 'wav', sample_rate: 24000 },
    });
  });

  it('转写应答：文本来自 output.text，时长来自 usage.duration；没报时长就是 null', () => {
    expect(readQwenTranscription({ output: { text: '你好世界' }, usage: { duration: 2.5 } })).toEqual({
      text: '你好世界',
      seconds: 2.5,
    });
    expect(readQwenTranscription({ output: { text: '嗯' } })).toEqual({ text: '嗯', seconds: null });
    expect(readQwenTranscription({ output: {} })).toEqual({ text: '', seconds: null });
  });

  it('合成应答：音频地址 + 两种计价方式的用量都读出来', () => {
    expect(
      readQwenSpeech({
        output: { audio: { url: 'https://oss.example/a.wav' } },
        usage: { characters: 12 },
      }),
    ).toEqual({ audioUrl: 'https://oss.example/a.wav', characters: 12, inputTokens: 0, outputTokens: 0 });
    expect(
      readQwenSpeech({
        output: { audio: { url: 'https://oss.example/a.wav' } },
        usage: { input_tokens: 7, output_tokens: 108 },
      }),
    ).toEqual({ audioUrl: 'https://oss.example/a.wav', characters: 0, inputTokens: 7, outputTokens: 108 });
    expect(readQwenSpeech({ output: {} })).toEqual({ audioUrl: '', characters: 0, inputTokens: 0, outputTokens: 0 });
  });

  it('音频型号表：转写只有一条原生接口，合成按型号分两条', () => {
    expect(QWEN_AUDIO_MODELS.filter((row) => row.kind === 'transcriptions').every((row) => row.surface === 'generation')).toBe(
      true,
    );
    expect(QWEN_AUDIO_MODELS.map((row) => row.match)).toContain('cosyvoice-v3.5-plus');
  });
});

describe('回执头：文本与音频同一套', () => {
  it('把这次的钱、请求 ID 与命中的上游身份说全', () => {
    const headers = receiptHeaders({
      request_id: 'r1', fee_nanos: 80390, gas_fee_nanos: 4000, gas_billed_nanos: 4000,
      token_nanos: 76390, token_billed_nanos: 76390, token_self_nanos: 0, input_tokens: 0, cached_tokens: 0,
      output_tokens: 0, audio_ms: 2500, audio_characters: 0, image_count: 0, image_pixels: 0,
      unbilled_nanos: 0,
      balance_nanos: null, latency_ms: 820, provider_id: 'prov_1', host: 'h', protocol: 'openai-chat', pool: false,
    });
    expect(headers).toEqual({
      'X-Norm-Request-Id': 'r1',
      'X-Norm-Fee-Nanos': '80390',
      'X-Norm-Gas-Billed-Nanos': '4000',
      'X-Norm-Token-Billed-Nanos': '76390',
      // 自有上游时它等于 Token 费（自转自）；这一条是他人上游，所以是 0。
      'X-Norm-Token-Self-Nanos': '0',
      'X-Norm-Provider-Id': 'prov_1',
      'X-Norm-Host': 'h',
      'X-Norm-Protocol': 'openai-chat',
    });
  });
});

describe('上游音频方言', () => {
  it('qwen-native 只接自己表里的型号，而且类型要对得上', () => {
    const qwen = audioCodecFor('qwen-native');
    expect(qwen.serves({ kind: 'transcriptions', model: 'qwen-audio-3.0-asr-flash', language: null, file: {} as any })).toBe(
      true,
    );
    // 拿合成的型号去转写：这条路不存在，不能让它打出去换来一句看不懂的 400。
    expect(qwen.serves({ kind: 'transcriptions', model: 'qwen3-tts-flash', language: null, file: {} as any })).toBe(false);
    expect(qwen.serves({ kind: 'speech', model: 'qwen3-tts-flash', input: 'x', voice: 'Cherry' })).toBe(true);
    expect(qwen.serves({ kind: 'speech', model: 'gpt-4o-mini-tts', input: 'x', voice: 'alloy' })).toBe(false);
  });

  it('openai-audio 什么都接：请求体原样转发，地址就是 {base}/audio/*', () => {
    const passthrough = audioCodecFor('openai-audio');
    const wire = { contentType: 'application/json', body: '{"model":"m","input":"hi","voice":"v"}' };
    expect(passthrough.serves({ kind: 'speech', model: 'anything', input: 'hi', voice: 'v' })).toBe(true);
    expect(
      passthrough.encode({ kind: 'speech', model: 'anything', input: 'hi', voice: 'v' }, wire, 'https://lb.example/v1/'),
    ).toEqual({ url: 'https://lb.example/v1/audio/speech', wire });
  });

  it('chatgpt-desktop：地址在 Codex 根旁边（去掉 /codex 再 /transcribe），请求体原样', () => {
    const desktop = audioCodecFor('chatgpt-desktop');
    const wire = { contentType: 'multipart/form-data; boundary=test', body: new Uint8Array([0, 82, 73, 70, 70]) };
    const ask = { kind: 'transcriptions' as const, model: 'gpt-4o-transcribe', language: null, file: {} as any };

    expect(desktop.encode(ask, wire, 'https://chatgpt.com/backend-api/codex')).toEqual({
      url: 'https://chatgpt.com/backend-api/transcribe',
      wire,
    });
    // 没有 `/codex` 的基址原样用：这条路不靠猜，靠的是「转写与 Codex API 同一个根」。
    expect(desktop.encode(ask, wire, 'https://chatgpt.com/backend-api')).toEqual({
      url: 'https://chatgpt.com/backend-api/transcribe',
      wire,
    });
    // 订阅额度里没有一条合成的路：合成的请求不能落到这条方言上。
    expect(desktop.serves(ask)).toBe(true);
    expect(desktop.serves({ kind: 'speech', model: 'tts-1', input: 'hi', voice: 'alloy' })).toBe(false);
  });

  it('chatgpt-desktop 的头：凭据照旧，User-Agent 换成桌面那一个（端点只认桌面客户端）', () => {
    const credential = credentialText('acct_12345678');
    const headers = audioCodecFor('chatgpt-desktop').headers?.(credential);
    expect(headers).toEqual({
      Authorization: `Bearer ${(JSON.parse(credential) as { access_token: string }).access_token}`,
      'chatgpt-account-id': 'acct_12345678',
      originator: 'codex_cli_rs',
      'User-Agent': 'Codex Desktop/26.519.81530 (macos; aarch64)',
    });
  });

  it('chatgpt-desktop 读转写应答：文本 + 上游报的时长，没报就是 0 毫秒', async () => {
    const desktop = audioCodecFor('chatgpt-desktop');
    const ask = { kind: 'transcriptions' as const, model: 'gpt-4o-transcribe', language: null, file: {} as any };

    expect(await desktop.read(ask, Response.json({ text: '你好世界' }))).toEqual({
      kind: 'transcriptions',
      text: '你好世界',
      usage: { ...ZERO_AUDIO_USAGE, milliseconds: 0 },
    });
    expect(await desktop.read(ask, Response.json({ text: '嗯', usage: { seconds: 2.5 } }))).toEqual({
      kind: 'transcriptions',
      text: '嗯',
      usage: { ...ZERO_AUDIO_USAGE, milliseconds: 2500 },
    });
    await expect(desktop.read(ask, Response.json({}))).rejects.toThrow(/text/);
  });

  it('chatgpt-desktop 替订阅补一行转写型号：清单抓过之后，音频调用才选得中它', () => {
    expect(audioCodecFor('chatgpt-desktop').catalog()).toEqual([
      { id: 'gpt-4o-transcribe', owned_by: 'openai', modalities: { input: ['audio'], output: ['text'] } },
    ]);
  });

  it('qwen-native 的清单：音频型号带 audio 模态，音频调用才选得中它', () => {
    const items = audioCodecFor('qwen-native').catalog();
    const asr = items.find((item) => item.id === 'qwen-audio-3.0-asr-flash');
    const tts = items.find((item) => item.id === 'qwen3-tts-flash');
    expect(asr?.modalities).toEqual({ input: ['audio'], output: ['text'] });
    expect(tts?.modalities).toEqual({ input: ['text'], output: ['audio'] });
    expect(audioCodecFor('openai-audio').catalog()).toEqual([]);
  });
});

describe('ElevenLabs 原生音频方言', () => {
  it('只接自己表里那一类的型号：合成 / 转写各管各的', () => {
    const codec = audioCodecFor('elevenlabs-native');
    expect(codec.serves({ kind: 'speech', model: 'eleven_v4', input: 'hi', voice: 'JBFqnCBsd6RMkjVDRZzb' })).toBe(true);
    // 用转写型号去合成：表里那一行是 transcriptions，不该让它出去。
    expect(codec.serves({ kind: 'speech', model: 'scribe_v3', input: 'hi', voice: 'v' })).toBe(false);
    expect(
      codec.serves({
        kind: 'transcriptions',
        model: 'scribe_v3',
        language: 'zh',
        file: { bytes: new Uint8Array([1]), filename: 'a.wav', mime: 'audio/wav' },
      }),
    ).toBe(true);
    // 别家的型号（或音乐 / 实时转写这类没有对应入口的）一律不接。
    expect(codec.serves({ kind: 'speech', model: 'gpt-4o-mini-tts', input: 'hi', voice: 'alloy' })).toBe(false);
    expect(codec.serves({ kind: 'transcriptions', model: 'scribe_v2_realtime', language: null, file: {} as any })).toBe(false);
  });

  it('合成：声音与格式进地址，请求体只说 text 与 model_id', () => {
    const codec = audioCodecFor('elevenlabs-native');
    const wire = { contentType: 'application/json', body: '{"model":"eleven_v4","input":"你好","voice":"JBFqnCBsd6RMkjVDRZzb"}' };
    const call = codec.encode({ kind: 'speech', model: 'eleven_v4', input: '你好', voice: 'JBFqnCBsd6RMkjVDRZzb' }, wire, 'https://api.elevenlabs.io/');
    expect(call.url).toBe(
      'https://api.elevenlabs.io/v1/text-to-speech/JBFqnCBsd6RMkjVDRZzb?output_format=mp3_44100_128',
    );
    expect(call.wire.contentType).toBe('application/json');
    expect(JSON.parse(call.wire.body as string)).toEqual({ text: '你好', model_id: 'eleven_v4' });
  });

  it('转写：multipart 字段重拼成 model_id / language_code / file', () => {
    const codec = audioCodecFor('elevenlabs-native');
    const ask = {
      kind: 'transcriptions' as const,
      model: 'scribe_v3',
      language: 'zh',
      file: { bytes: new Uint8Array([82, 73, 70, 70]), filename: 'clip.wav', mime: 'audio/wav' },
    };
    const call = codec.encode(ask, { contentType: 'multipart/form-data; boundary=x', body: new Uint8Array() }, 'https://api.elevenlabs.io');
    expect(call.url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
    expect(call.wire.contentType).toContain('multipart/form-data; boundary=');
    const text = new TextDecoder().decode(call.wire.body as Uint8Array);
    expect(text).toContain('name="model_id"');
    expect(text).toContain('scribe_v3');
    expect(text).toContain('name="language_code"');
    expect(text).toContain('name="file"; filename="clip.wav"');
    expect(text).toContain('Content-Type: audio/wav');
    // `auto` 与空值不带 language_code：让上游自己认。
    const auto = codec.encode({ ...ask, language: 'auto' }, { contentType: 'x', body: new Uint8Array() }, 'https://api.elevenlabs.io');
    expect(new TextDecoder().decode(auto.wire.body as Uint8Array)).not.toContain('language_code');
  });

  it('转写应答：文本在 text，时长读 audio_duration_secs，缺失时退到 words 的最后一个 end', async () => {
    const codec = audioCodecFor('elevenlabs-native');
    const ask = { kind: 'transcriptions' as const, model: 'scribe_v3', language: null, file: {} as any };
    expect(await codec.read(ask, Response.json({ text: '你好世界', audio_duration_secs: 2.5 }))).toEqual({
      kind: 'transcriptions',
      text: '你好世界',
      usage: { ...ZERO_AUDIO_USAGE, milliseconds: 2500 },
    });
    expect(
      await codec.read(ask, Response.json({ text: '嗯', words: [{ end: 0.5 }, { end: 1.25 }] })),
    ).toEqual({ kind: 'transcriptions', text: '嗯', usage: { ...ZERO_AUDIO_USAGE, milliseconds: 1250 } });
    await expect(codec.read(ask, Response.json({}))).rejects.toThrow(/text/);
  });

  it('合成应答：音频字节直回，用量按输入字符数', async () => {
    const codec = audioCodecFor('elevenlabs-native');
    const ask = { kind: 'speech' as const, model: 'eleven_v4', input: '你好世界', voice: 'v' };
    const answer = await codec.read(ask, new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/mpeg' } }));
    expect(answer).toEqual({
      kind: 'speech',
      audio: new Uint8Array([1, 2, 3]),
      contentType: 'audio/mpeg',
      usage: { ...ZERO_AUDIO_USAGE, characters: 4 },
    });
  });

  it('型号清单：合成与转写各带自己的模态，音频调用才选得中那条上游', () => {
    const items = audioCodecFor('elevenlabs-native').catalog();
    expect(items.find((item) => item.id === 'eleven_v4')?.modalities).toEqual({ input: ['text'], output: ['audio'] });
    expect(items.find((item) => item.id === 'scribe_v3')?.modalities).toEqual({ input: ['audio'], output: ['text'] });
  });

  it('音色清单：向上游 /v1/voices 问一次，读 voice_id 与可读标签', () => {
    const voices = audioCodecFor('elevenlabs-native').voices;
    expect(voices?.kind).toBe('upstream');
    if (voices?.kind !== 'upstream') throw new Error('unreachable');
    expect(voices.path).toBe('/v1/voices');
    expect(
      voices.decode({
        voices: [
          {
            voice_id: 'CwhRBWXzGAHq8TQ4Fs17',
            name: 'Roger',
            category: 'premade',
            labels: { gender: 'male', accent: 'american' },
          },
          { voice_id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George' },
          { name: '缺 voice_id 的那条' },
        ],
      }),
    ).toEqual([
      { id: 'CwhRBWXzGAHq8TQ4Fs17', name: 'Roger', note: 'premade · male · american' },
      { id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George', note: null },
    ]);
    // 形状不认识就当空清单，不猜。
    expect(voices.decode({ voices: 'nope' })).toEqual([]);
    expect(voices.decode(null)).toEqual([]);
  });
});

describe('音频音色清单：静态表与上游表', () => {
  it('OpenAI 与 Qwen 的固定音色写在方言里，不必问上游', () => {
    const openai = audioCodecFor('openai-audio').voices;
    const qwen = audioCodecFor('qwen-native').voices;
    expect(openai?.kind).toBe('static');
    expect(qwen?.kind).toBe('static');
    if (openai?.kind !== 'static' || qwen?.kind !== 'static') throw new Error('unreachable');
    expect(openai.voices.map((voice) => voice.id)).toContain('alloy');
    expect(qwen.voices.map((voice) => voice.id)).toEqual(['Cherry', 'Serena', 'Ethan', 'Chelsie']);
    // 只接转写的方言列不出音色：下游只能手填 voice。
    expect(audioCodecFor('chatgpt-desktop').voices).toBeUndefined();
  });
});

describe('ElevenLabs 计价：官方按量的价目', () => {
  it('合成按字符：v4 是 $0.08 / 1,000 字符，v4 Turbo 是 $0.04', () => {
    expect(audioRateFor('eleven_v4')).toEqual({ match: 'eleven_v4', unit: 'character', nanos: 80_000 });
    expect(audioRateFor('eleven_v4_turbo')).toEqual({ match: 'eleven_v4_turbo', unit: 'character', nanos: 40_000 });
    const quote = quoteAudio('eleven_v4', { ...ZERO_AUDIO_USAGE, characters: 1000 });
    expect(quote).toEqual({ match: 'eleven_v4', unit: 'character', nanos: 80_000_000 });
  });

  it('转写按秒：$0.20 / 小时折合每秒 $0.000056', () => {
    expect(audioRateFor('scribe_v3')).toEqual({ match: 'scribe_v3', unit: 'second', nanos: 56_000 });
    const quote = quoteAudio('scribe_v3', { ...ZERO_AUDIO_USAGE, milliseconds: 60_000 });
    expect(quote).toEqual({ match: 'scribe_v3', unit: 'second', nanos: 3_360_000 });
  });
});

describe('音频计价：秒 / 字符 / token 三种单位', () => {
  it('转写按秒：毫秒 × 每秒单价（单价来自模型资料里的官方指导价）', () => {
    expect(audioRateFor('qwen-audio-3.0-asr-flash')).toEqual({
      match: 'qwen-audio-3.0-asr-flash',
      unit: 'second',
      nanos: 30_000,
    });
    const quote = quoteAudio('qwen-audio-3.0-asr-flash', { ...ZERO_AUDIO_USAGE, milliseconds: 2500 });
    expect(quote).toEqual({ match: 'qwen-audio-3.0-asr-flash', unit: 'second', nanos: 75_000 });
  });

  it('公开上架的音频型号按挂牌倍率成交：倍率 × 官方指导价', () => {
    const quote = quoteAudio('qwen-audio-3.0-asr-flash', { ...ZERO_AUDIO_USAGE, milliseconds: 2500 }, 8_000);
    expect(quote).toEqual({ match: 'qwen-audio-3.0-asr-flash', unit: 'second', nanos: 60_000 });
  });

  it('合成按字符：字符数 × 每字单价', () => {
    const quote = quoteAudio('qwen3-tts-flash', { ...ZERO_AUDIO_USAGE, characters: 9 });
    expect(quote).toEqual({ match: 'qwen3-tts-flash', unit: 'character', nanos: 99_999 });
  });

  it('合成按 token：输入输出各按自己的单价（纳美元 / 1M token）', () => {
    const quote = quoteAudio('qwen-audio-3.1-tts-flash', { ...ZERO_AUDIO_USAGE, input: 1_000_000, output: 1_000_000 });
    expect(quote).toEqual({
      match: 'qwen-audio-3.1-tts-flash',
      unit: 'token',
      nanos: 208_333_333 + 1_666_666_667,
    });
  });

  it('音频没有兜底价：认不出型号就不报价，转发之前就该拒', () => {
    expect(audioRateFor('totally-unknown-audio-model')).toBeNull();
    expect(quoteAudio('totally-unknown-audio-model', { ...ZERO_AUDIO_USAGE, milliseconds: 1000 })).toBeNull();
  });

  it('精确型号匹配：mini 转写不会按大号的价算，带日期后缀也不回退', () => {
    expect(audioRateFor('gpt-4o-mini-transcribe')?.match).toBe('gpt-4o-mini-transcribe');
    expect(audioRateFor('gpt-4o-mini-transcribe-2026-01-01')).toBeNull();
    expect(audioRateFor('tts-1-hd')?.unit).toBe('character');
  });
});

describe('音频入口：把下游那两种形状读成规范请求', () => {
  it('转写：multipart 里读 file / model / language，原始字节留给直通方言', async () => {
    const form = new FormData();
    form.set('file', new File([new Uint8Array([1, 2, 3, 4])], 'clip.wav', { type: 'audio/wav' }));
    form.set('model', 'qwen-audio-3.0-asr-flash');
    form.set('language', 'zh');
    const request = new Request('https://norm.ntl.io/v1/audio/transcriptions', { method: 'POST', body: form });

    const { ask, wire } = await readTranscriptionAsk(request);
    expect(ask).toEqual({
      kind: 'transcriptions',
      model: 'qwen-audio-3.0-asr-flash',
      language: 'zh',
      file: { bytes: new Uint8Array([1, 2, 3, 4]), filename: 'clip.wav', mime: 'audio/wav' },
    });
    // 直通方言发出去的必须是客户端送来的那一段 multipart，不是我们重拼的一份。
    expect((wire.body as ArrayBuffer).byteLength).toBeGreaterThan(0);
    expect(wire.contentType).toContain('multipart/form-data');
  });

  it('转写：缺 file 或 model 直接 400，不打上游', async () => {
    const noFile = new Request('https://norm.ntl.io/v1/audio/transcriptions', { method: 'POST', body: new FormData() });
    await expect(readTranscriptionAsk(noFile)).rejects.toThrow(/file/);

    const form = new FormData();
    form.set('file', new File([new Uint8Array([1])], 'a.wav', { type: 'audio/wav' }));
    const noModel = new Request('https://norm.ntl.io/v1/audio/transcriptions', { method: 'POST', body: form });
    await expect(readTranscriptionAsk(noModel)).rejects.toThrow(/model/);
  });

  it('合成：三个字段缺一不可', () => {
    expect(() => readSpeechAsk({ rawBody: '{"model":"m","input":"hi"}', contentType: 'application/json' })).toThrow(/voice/);
    expect(() => readSpeechAsk({ rawBody: '{"model":"m","voice":"v"}', contentType: 'application/json' })).toThrow(/input/);
    expect(
      readSpeechAsk({ rawBody: '{"model":"m","input":"hi","voice":"v"}', contentType: 'application/json' }).ask,
    ).toEqual({ kind: 'speech', model: 'm', input: 'hi', voice: 'v' });
  });
});

describe('qwen-native 读合成应答：音频要再下载一次', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('把上游给的地址下载成字节，用量按型号的计价方式读', async () => {
    const downloaded = new Uint8Array([82, 73, 70, 70]);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(downloaded, { headers: { 'Content-Type': 'audio/wav' } })),
    );

    const answer = await audioCodecFor('qwen-native').read(
      { kind: 'speech', model: 'qwen3-tts-flash', input: '你好', voice: 'Cherry' },
      Response.json({ output: { audio: { url: 'https://oss.example/a.wav' } }, usage: { characters: 2 } }),
    );

    expect(answer).toEqual({
      kind: 'speech',
      audio: downloaded,
      contentType: 'audio/wav',
      usage: { ...ZERO_AUDIO_USAGE, characters: 2 },
    });
  });

  it('上游没给音频地址：502，交回一句能查的话', async () => {
    await expect(
      audioCodecFor('qwen-native').read(
        { kind: 'speech', model: 'qwen3-tts-flash', input: '你好', voice: 'Cherry' },
        Response.json({ output: {} }),
      ),
    ).rejects.toThrow(/音频地址/);
  });
});

describe('DeepSeek 原生音频方言（TTS）', () => {
  it('只接 deepseek-tts 的合成：别的型号与转写都不认', () => {
    const codec = audioCodecFor('deepseek-native');
    expect(codec.kinds).toEqual(['speech']);
    expect(codec.serves({ kind: 'speech', model: 'deepseek-tts', input: '你好', voice: 'stella' })).toBe(true);
    expect(codec.serves({ kind: 'speech', model: 'deepseek-flash', input: 'hi', voice: 'stella' })).toBe(false);
    expect(codec.serves({ kind: 'speech', model: 'eleven_v4', input: 'hi', voice: 'stella' })).toBe(false);
    expect(codec.serves({ kind: 'transcriptions', model: 'deepseek-tts', language: null, file: {} as any })).toBe(false);
  });

  it('合成：打 /v1/tools/tts，请求体说 text 与 voice_id，WAV 回字节、按计费字符计', async () => {
    const codec = audioCodecFor('deepseek-native');
    const call = codec.encode(
      { kind: 'speech', model: 'deepseek-tts', input: '你好，世界', voice: 'stella' },
      { contentType: 'application/json', body: '{}' },
      'https://api.deepseek.com/',
    );
    expect(call.url).toBe('https://api.deepseek.com/v1/tools/tts');
    expect(JSON.parse(call.wire.body as string)).toEqual({
      text: '你好，世界',
      voice_id: 'stella',
      format: 'wav',
      filter_markdown: true,
    });
    const answer = await codec.read(
      { kind: 'speech', model: 'deepseek-tts', input: '你好，世界', voice: 'stella' },
      new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/wav' } }),
    );
    expect(answer.kind).toBe('speech');
    if (answer.kind !== 'speech') throw new Error('unreachable');
    expect(answer.contentType).toBe('audio/wav');
    // 计费字符：汉字算 2 个（4 个汉字 + 1 个全角逗号）→ 10；英文按 1 个。
    expect(answer.usage.characters).toBe(10);
    const ascii = await codec.read(
      { kind: 'speech', model: 'deepseek-tts', input: 'hello', voice: 'tide' },
      new Response(new Uint8Array([1])),
    );
    if (ascii.kind !== 'speech') throw new Error('unreachable');
    expect(ascii.usage.characters).toBe(5);
  });

  it('音色与型号清单：stella / tide；型号 deepseek-tts 补进清单', () => {
    const codec = audioCodecFor('deepseek-native');
    const voices = codec.voices;
    expect(voices?.kind).toBe('static');
    if (voices?.kind !== 'static') throw new Error('unreachable');
    expect(voices.voices.map((voice) => voice.id)).toEqual(['stella', 'tide']);
    const items = codec.catalog();
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('deepseek-tts');
    expect(items[0].modalities).toEqual({ input: ['text'], output: ['audio'] });
  });

  it('DeepSeek TTS 计价：按计费字符（目录里 $0.45 / 1 万计费字符）', () => {
    expect(audioRateFor('deepseek-tts')).toEqual({ match: 'deepseek-tts', unit: 'character', nanos: 45_000 });
    expect(quoteAudio('deepseek-tts', { ...ZERO_AUDIO_USAGE, characters: 10_000 })).toEqual({
      match: 'deepseek-tts',
      unit: 'character',
      nanos: 450_000_000,
    });
  });
});

describe('Qwen 音色表按型号给', () => {
  it('qwen3-tts-flash 是四个系统音色（带中文名）；cosyvoice-v3.5 没有系统音色', () => {
    const codec = audioCodecFor('qwen-native');
    expect(codec.voicesFor?.('qwen3-tts-flash')).toBeUndefined();
    const voices = codec.voices;
    if (voices?.kind !== 'static') throw new Error('unreachable');
    expect(voices.voices.map((voice) => voice.id)).toEqual(['Cherry', 'Serena', 'Ethan', 'Chelsie']);
    expect(voices.voices[0].name).toBe('芊悦');
    const empty = codec.voicesFor?.('cosyvoice-v3.5-flash');
    expect(empty?.kind).toBe('static');
    if (empty?.kind === 'static') expect(empty.voices).toEqual([]);
  });
});
