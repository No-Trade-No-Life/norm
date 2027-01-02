import { describe, expect, it } from 'vitest';

import { DIALECTS, dialectCodecFor } from '../src/codecs';
import { OAUTH_CLIENT_VERSION } from '../src/oauth';
import { PROTOCOL_SCHEMAS, PROTOCOLS, protocolFor, protocolUrlFor, schemaOf, streamPathFor } from '../src/protocols';

/**
 * 「Base URL + API key」不是两个可以自由组合的输入框，而是协议的一部分：厂商协议
 * （`deepseek` / `opencode-go`）的地址是官方定死的，用户只给密钥；通用的四条方言由用户填自己的上游。
 * 前端「先选协议、再按协议渲染字段」与创建接口的校验都读这一份，所以钉在这里。
 */
describe('协议契约（protocol schema）', () => {
  it('三大订阅类协议强制绑定固定出口代理（openai-oauth / github-copilot / xai-oauth）', () => {
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.requires_proxy).map((schema) => schema.protocol)).toEqual([
      'openai-oauth',
      'github-copilot',
      'xai-oauth',
    ]);
  });

  it('每条协议都有一份，顺序与 PROTOCOLS 一致', () => {
    expect(PROTOCOL_SCHEMAS.map((schema) => schema.protocol)).toEqual([...PROTOCOLS]);
  });

  it('deepseek：基址由协议给定，只要密钥', () => {
    expect(schemaOf('deepseek')).toEqual({
      protocol: 'deepseek',
      dialect: 'openai-responses',
      base_url: 'https://api.deepseek.com',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: ['speech'],
      image: false,
      video: false,
      embedding: false,
      decision: false,
      search: true,
      balance: true,
    });
  });

  it('四条通用方言：基址由用户填，base_url 排在密钥前面', () => {
    for (const protocol of DIALECTS) {
      const schema = schemaOf(protocol);
      expect(schema.base_url).toBeNull();
      expect(schema.dialect).toBe(protocol);
      expect(schema.fields).toEqual(['base_url', 'provider_key']);
    }
  });

  it('opencode-go：基址是官方推理面，只要密钥，方言仍是 openai-chat', () => {
    expect(schemaOf('opencode-go')).toEqual({
      protocol: 'opencode-go',
      dialect: 'openai-chat',
      base_url: 'https://opencode.ai/inference/go',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: [],
      image: false,
      video: false,
      embedding: true,
      decision: true,
      search: false,
      balance: true,
    });
  });

  it('openai-oauth：凭据走 OAuth、上游只认流式，基址钉死为官方地址（出口由 proxy_url 决定）', () => {
    expect(schemaOf('openai-oauth')).toEqual({
      protocol: 'openai-oauth',
      dialect: 'openai-responses',
      base_url: 'https://chatgpt.com/backend-api/codex',
      fields: ['provider_key'],
      oauth: true,
      oauth_flow: 'pkce',
      stream_only: true,
      requires_proxy: true,
      audio: ['transcriptions'],
      image: true,
      video: false,
      embedding: false,
      decision: false,
      search: true,
      balance: true,
    });
  });

  it('钉死基址的协议只有 deepseek、opencode-go、openai-oauth、qwen、naive、elevenlabs 与 github-copilot：哪条协议不要 base_url 是数据，不是判断', () => {
    const fixed = PROTOCOL_SCHEMAS.filter((schema) => schema.base_url !== null);
    expect(fixed.map((schema) => schema.protocol)).toEqual([
      'deepseek',
      'opencode-go',
      'openai-oauth',
      'qwen',
      'naive',
      'elevenlabs',
      'edge-tts',
      'pixverse',
      'sand-ai',
      'sand-ai-cn',
      'github-copilot',
      'xai-oauth',
      'derouter',
      'zerouter',
      'aihubmix',
      'typesafe',
      'minimax',
      'minimax-intl',
      'moonshot',
      'moonshot-intl',
      'zhipu',
      'z-ai',
      'volcengine',
      'qianfan',
      'hunyuan',
      'stepfun',
      'xiaomi-mimo',
      'longcat',
      'ant-ling',
    ]);
  });

  it('视频能力落在 pixverse、sand-ai 与 sand-ai-cn 上，均钉死基址并支持余额探活', () => {
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.video).map((schema) => schema.protocol)).toEqual([
      'pixverse',
      'sand-ai',
      'sand-ai-cn',
    ]);
    expect(protocolFor('pixverse').video).toBe('pixverse-native');
    expect(schemaOf('pixverse')).toEqual({
      protocol: 'pixverse',
      dialect: 'openai-chat',
      base_url: 'https://app-api.pixverse.ai',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: [],
      image: false,
      video: true,
      embedding: false,
      decision: false,
      search: false,
      balance: true,
    });
    const h = protocolFor('pixverse').headers('pv_key');
    expect(h['API-KEY']).toBe('pv_key');
    expect(h['Ai-trace-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(protocolFor('pixverse').modelsPath()).toBe('/openapi/v2/account/balance');

    expect(protocolFor('sand-ai').video).toBe('sand-ai-ark');
    expect(schemaOf('sand-ai')).toEqual({
      protocol: 'sand-ai',
      dialect: 'openai-chat',
      base_url: 'https://api.sand.ai',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: [],
      image: false,
      video: true,
      embedding: false,
      decision: false,
      search: false,
      balance: true,
    });
    expect(protocolFor('sand-ai').headers('sand_key')).toEqual({ Authorization: 'Bearer sand_key' });
    expect(protocolFor('sand-ai').modelsPath()).toBe('/v1/balance');

    expect(protocolFor('sand-ai-cn').video).toBe('sand-ai-cn-ark');
    expect(schemaOf('sand-ai-cn')).toEqual({
      protocol: 'sand-ai-cn',
      dialect: 'openai-chat',
      base_url: 'https://api.sandai.cn',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: [],
      image: false,
      video: true,
      embedding: false,
      decision: false,
      search: false,
      balance: true,
    });
    expect(protocolFor('sand-ai-cn').headers('sand_cn_key')).toEqual({ Authorization: 'Bearer sand_cn_key' });
    expect(protocolFor('sand-ai-cn').modelsPath()).toBe('/v1/balance');
  });

  it('图像能力只落在 openai-oauth 上：订阅上游没有 Images 端点，出图走 image_generation 工具', () => {
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.image).map((schema) => schema.protocol)).toEqual(['openai-oauth']);
    expect(protocolFor('openai-oauth').image).toBe('openai-image-tool');
  });

  it('余额 / 额度查询能力只落在四条有上游接口的协议上：deepseek、opencode-go、openai-oauth 与 github-copilot', () => {
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.balance).map((schema) => schema.protocol)).toEqual([
      'deepseek',
      'opencode-go',
      'openai-oauth',
      'pixverse',
      'sand-ai',
      'sand-ai-cn',
      'github-copilot',
      'xai-oauth',
      'derouter',
      'aihubmix',
      'sub2api',
      'new-api',
      'moonshot',
      'moonshot-intl',
      'xiaomi-mimo',
    ]);
  });

  it('决策能力落在六条协议上：openai-chat / openai-responses / google-gemini / opencode-go / github-copilot / typesafe', () => {
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.decision).map((schema) => schema.protocol)).toEqual([
      'openai-chat',
      'openai-responses',
      'google-gemini',
      'opencode-go',
      'github-copilot',
      'typesafe',
    ]);
    expect(protocolFor('opencode-go').decision).toBe('systemone');
    expect(protocolFor('opencode-go').decisionsPath()).toBe('/systemone/v1/systemone');
    expect(protocolFor('google-gemini').decision).toBe('google-gemini');
    expect(protocolFor('google-gemini').decisionsPath()).toBe('/v1beta/decisions');
    expect(protocolFor('openai-chat').decision).toBe('openai-decisions');
    expect(protocolFor('openai-responses').decision).toBe('openai-decisions');
    expect(protocolFor('github-copilot').decision).toBe('openai-decisions');
    expect(protocolFor('github-copilot').decisionsPath()).toBe('/v1/decisions');
    expect(protocolFor('typesafe').decision).toBe('typesafe-native');
    expect(protocolFor('typesafe').decisionsPath()).toBe('/v1/systemone');
    expect(protocolFor('anthropic-messages').decision).toBeUndefined();
  });

  it('向量嵌入能力落在六条协议上：openai-chat / openai-responses / google-gemini / opencode-go / qwen / naive', () => {
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.embedding).map((schema) => schema.protocol)).toEqual([
      'openai-chat',
      'openai-responses',
      'google-gemini',
      'opencode-go',
      'qwen',
      'naive',
      'aihubmix',
      'sub2api',
      'new-api',
      'zhipu',
      'z-ai',
      'volcengine',
      'qianfan',
      'hunyuan',
    ]);
    expect(protocolFor('google-gemini').embedding).toBe('google-gemini');
    expect(protocolFor('opencode-go').embeddingsPath()).toBe('/openai/v1/embeddings');
    expect(protocolFor('qwen').embeddingsPath()).toBe('/compatible-mode/v1/embeddings');
  });

  it('搜索能力落在三条协议上：deepseek 直连、openai-search 的信封、openai-oauth 自己包工具', () => {
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.search).map((schema) => schema.protocol)).toEqual([
      'deepseek',
      'openai-oauth',
      'openai-search',
    ]);
    expect(protocolFor('openai-oauth').search).toBe('openai-search');
  });

  it('音频能力：openai-oauth 只接转写，deepseek 只接合成，qwen / openai-audio / elevenlabs 两个入口都认', () => {
    expect(
      PROTOCOL_SCHEMAS.filter((schema) => schema.audio.length > 0).map((schema) => [schema.protocol, schema.audio]),
    ).toEqual([
      ['deepseek', ['speech']],
      ['openai-oauth', ['transcriptions']],
      ['openai-audio', ['transcriptions', 'speech']],
      ['qwen', ['transcriptions', 'speech']],
      ['elevenlabs', ['transcriptions', 'speech']],
      ['edge-tts', ['speech']],
    ]);
    expect(protocolFor('openai-oauth').audio).toBe('chatgpt-desktop');
    expect(protocolFor('elevenlabs').audio).toBe('elevenlabs-native');
    expect(protocolFor('deepseek').audio).toBe('deepseek-native');
    expect(protocolFor('edge-tts').audio).toBe('edge-tts-native');
  });

  it('elevenlabs：基址钉死为官方 API，凭据是 xi-api-key 头，模型清单走 /v1/models', () => {
    expect(schemaOf('elevenlabs')).toEqual({
      protocol: 'elevenlabs',
      dialect: 'openai-chat',
      base_url: 'https://api.elevenlabs.io',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: ['transcriptions', 'speech'],
      image: false,
      video: false,
      embedding: false,
      decision: false,
      search: false,
      balance: false,
    });
    expect(protocolFor('elevenlabs').headers('sk_key')).toEqual({ 'xi-api-key': 'sk_key' });
    expect(protocolFor('elevenlabs').modelsPath()).toBe('/v1/models');
  });

  it('edge-tts：免 API Key、基址钉死为 speech.platform.bing.com，仅支持语音合成', () => {
    expect(schemaOf('edge-tts')).toEqual({
      protocol: 'edge-tts',
      dialect: 'openai-chat',
      base_url: 'https://speech.platform.bing.com',
      fields: [],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: ['speech'],
      image: false,
      video: false,
      embedding: false,
      decision: false,
      search: false,
      balance: false,
    });
    expect(protocolFor('edge-tts').keyless).toBe(true);
    expect(protocolFor('edge-tts').modelsPath()).toContain('/consumer/speech/synthesize/readaloud/voices/list');
  });

  it('qwen：基址是百炼的根，文本走兼容层路径，音频走原生接口', () => {
    expect(schemaOf('qwen')).toEqual({
      protocol: 'qwen',
      dialect: 'openai-chat',
      base_url: 'https://dashscope.aliyuncs.com',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: ['transcriptions', 'speech'],
      image: false,
      video: false,
      embedding: true,
      decision: false,
      search: false,
      balance: false,
    });
    expect(protocolUrlFor('qwen', 'https://dashscope.aliyuncs.com/', 'qwen-max', false)).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    );
    expect(protocolFor('qwen').modelsPath()).toBe('/compatible-mode/v1/models');
  });

  it('openai-audio：基址由用户填（Qwen LB / OpenAI / 任何兼容实现都是它），两个音频入口都认', () => {
    expect(schemaOf('openai-audio')).toEqual({
      protocol: 'openai-audio',
      dialect: 'openai-chat',
      base_url: null,
      fields: ['base_url', 'provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: ['transcriptions', 'speech'],
      image: false,
      video: false,
      embedding: false,
      decision: false,
      search: false,
      balance: false,
    });
  });

  it('naive：基址是 NaiveAI 官方那一跳，只要密钥，方言是 openai-chat（NaiveAI 没有 Responses）', () => {
    expect(schemaOf('naive')).toEqual({
      protocol: 'naive',
      dialect: 'openai-chat',
      base_url: 'https://api.naive.ai/v1',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: [],
      image: false,
      video: false,
      embedding: true,
      decision: false,
      search: false,
      balance: false,
    });
    expect(protocolUrlFor('naive', 'https://api.naive.ai/v1', 'naive-n0.5-flash', false)).toBe(
      'https://api.naive.ai/v1/chat/completions',
    );
    expect(protocolUrlFor('naive', 'https://api.naive.ai/v1/', 'naive-n0.5-flash', true)).toBe(
      'https://api.naive.ai/v1/chat/completions',
    );
    // 清单就是标准的 `{base}/models`：没有隐藏型号要协议补，也不用覆写路径。
    expect(protocolFor('naive').modelsPath()).toBe('/models');
  });

  it('「OAuth 凭据」与「只认流式」各只落在 openai-oauth 一条协议上', () => {
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.oauth).map((schema) => schema.protocol)).toEqual([
      'openai-oauth',
      'xai-oauth',
    ]);
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.stream_only).map((schema) => schema.protocol)).toEqual([
      'openai-oauth',
    ]);
  });
});

/**
 * OpenAI OAuth 的上游契约：地址、路径、方言复用三件事钉在协议层，凭据那一段在
 * `oauth.ts`（见 tests/oauth.test.ts）。少一条，线上拿到的都是上游一句不好查的 4xx。
 */
describe('openai-oauth 协议', () => {
  it('清单是它自己的端点：查询串必须带上钉住的客户端版本', () => {
    // 版本不是可有可无的装饰：版本太旧上游回 `{models:[]}`，与「订阅里没有这个模型」同形。
    expect(protocolFor('openai-oauth').modelsPath()).toBe(`/models?client_version=${OAUTH_CLIENT_VERSION}`);
  });

  it('路径就是 Codex 的 /responses，拼在用户填的那一跳后面', () => {
    const profile = protocolFor('openai-oauth');
    expect(profile.path('gpt-5.6-luna')).toBe('/responses');
    expect(streamPathFor('openai-oauth', 'gpt-5.6-luna')).toBe('/responses');
    expect(protocolUrlFor('openai-oauth', 'https://hop.example.com/codex/', 'gpt-5.6-luna', true)).toBe(
      'https://hop.example.com/codex/responses',
    );
  });

  it('复用 Responses 方言：请求体与清单读法都借那一份，翻译代码增量是 0', () => {
    const profile = protocolFor('openai-oauth');
    expect(profile.dialect).toBe('openai-responses');
    const codec = dialectCodecFor(profile.dialect);
    expect(
      codec.encodeRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }, 'm'),
    ).toMatchObject({ model: 'm', stream: true, input: [{ role: 'user', content: 'hi' }] });
  });
});

/**
 * 模态是上游清单里的原话，不是 Norm 的推断：只有 OpenRouter 那一系（及照抄它形状的
 * 聚合型上游）会带，认不得的写法就当没说。这几条钉住「说什么信什么，没说就不写」。
 */
describe('清单里的模态（OpenRouter 式字段）', () => {
  const read = (json: unknown) => dialectCodecFor('openai-chat').decodeModels(json);

  it('architecture.input_modalities / output_modalities 原样读进来', () => {
    const [item] = read({
      data: [{ id: 'm', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } }],
    });
    expect(item.modalities).toEqual({ input: ['text', 'image'], output: ['text'] });
  });

  it('老字段 modality 是一个字符串，也能拆成两侧', () => {
    const [item] = read({ data: [{ id: 'm', architecture: { modality: 'text+image->text' } }] });
    expect(item.modalities).toEqual({ input: ['text', 'image'], output: ['text'] });
  });

  it('摊平在顶层的抄法也认', () => {
    const [item] = read({ data: [{ id: 'm', input_modalities: ['text'], output_modalities: ['image'] }] });
    expect(item.modalities).toEqual({ input: ['text'], output: ['image'] });
  });

  it('没有这个字段时条目上就没有 modalities——不补一个默认的 text', () => {
    const [item] = read({ data: [{ id: 'm', created: 1, owned_by: 'x' }] });
    expect('modalities' in item).toBe(false);
  });

  it('认不得的词丢掉、重复的去掉、大小写归一', () => {
    const [item] = read({
      data: [{ id: 'm', architecture: { input_modalities: ['TEXT', 'text', 'text/plain; charset=utf-8', '', 7] } }],
    });
    expect(item.modalities).toEqual({ input: ['text'], output: [] });
  });

  it('只声明了一半，就只写一半（另一侧是空的，不是猜的）', () => {
    const [item] = read({ data: [{ id: 'm', architecture: { output_modalities: ['image'] } }] });
    expect(item.modalities).toEqual({ input: [], output: ['image'] });
  });

  it('别的方言的清单里有这个字段也照样读，不被方言挡住', () => {
    const [item] = dialectCodecFor('anthropic-messages').decodeModels({
      data: [{ id: 'm', input_modalities: ['text', 'image'], created_at: '2026-01-01T00:00:00Z' }],
    });
    expect(item.modalities).toEqual({ input: ['text', 'image'], output: [] });
  });
});

/**
 * 架构不变量：协议层（ProtocolProfile）与翻译层（DialectCodec）彻底解耦。
 * 新增上游厂商协议只声明复用哪一种 `dialect` 与传输/计价契约，翻译代码增量为 0。
 */
describe('方言编解码与协议契约分层', () => {
  it('协议对象只含传输/计价契约，不含翻译方法；所有协议均映射到 4 种方言之一', () => {
    for (const protocol of PROTOCOLS) {
      const resolved = protocolFor(protocol);
      expect(DIALECTS).toContain(resolved.dialect);
      expect(dialectCodecFor(resolved.dialect).dialect).toBe(resolved.dialect);
      // 翻译方法只存在于 DialectCodec，协议层绝不分叉出自己的编解码方法。
      expect('encodeRequest' in resolved).toBe(false);
      expect('decodeStreamEvents' in resolved).toBe(false);
      expect('decodeModels' in resolved).toBe(false);
    }
  });

  it('流式路径按方言/契约派生：Gemini 走 :streamGenerateContent?alt=sse，覆写路径的协议沿用自身路径', () => {
    expect(streamPathFor('google-gemini', 'gemini-2.0-flash')).toBe(
      '/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse',
    );
    expect(streamPathFor('opencode-go', 'glm-5.3-flash')).toBe('/openai/v1/chat/completions');
    expect(streamPathFor('deepseek', 'deepseek-v4-pro')).toBe('/responses');
  });
});

/**
 * OpenCode Go 是一条「基址钉死 + 必须带会话头」的厂商协议：这三条断言就是它全部的
 * 契约。少任何一条，线上拿到的都是上游那句 `400 MissingSessionID`。
 */
describe('opencode-go 协议', () => {
  it('路径自带版本段，清单也走同一段', () => {
    const profile = protocolFor('opencode-go');
    expect(profile.path('m')).toBe('/openai/v1/chat/completions');
    expect(profile.modelsPath()).toBe('/openai/v1/models');
    expect(protocolUrlFor('opencode-go', 'https://opencode.ai/inference/go/', 'glm-5.3-flash', false)).toBe(
      'https://opencode.ai/inference/go/openai/v1/chat/completions',
    );
  });

  it('声明了会话头，其余协议一个都不声明', () => {
    expect(protocolFor('opencode-go').session_header).toBe('x-opencode-session');
    const others = PROTOCOLS.filter((protocol) => protocol !== 'opencode-go');
    expect(others.filter((protocol) => protocolFor(protocol).session_header !== undefined)).toEqual([]);
  });

  it('声明了 safety_identifier 出站补全，其余协议一个都不声明', () => {
    expect(protocolFor('opencode-go').safety_identifier).toBe(true);
    const others = PROTOCOLS.filter((protocol) => protocol !== 'opencode-go');
    expect(others.filter((protocol) => protocolFor(protocol).safety_identifier === true)).toEqual([]);
  });

  it('鉴权仍是 Bearer，与 openai-chat 同一套', () => {
    expect(protocolFor('opencode-go').headers('oc_sk_x')).toEqual(protocolFor('openai-chat').headers('oc_sk_x'));
  });
});

/**
 * GitHub Copilot 是一条「基址钉死 + 双层凭据 + 客户端身份头 + 内部 Responses 适配」的厂商协议：
 * 对外暴露 `openai-responses`（由 `src/copilot-responses.ts` 与 Copilot `/chat/completions`
 * 含思考签名方言等价互译），线缆路径仍打到 `/chat/completions`。
 */
describe('github-copilot 协议', () => {
  const credentialText = JSON.stringify({
    github_token: 'gho_abcdefghijklmnop',
    access_token: 'tid=abc;exp=1;sku=individual',
    expires_at: 1_900_000_000,
  });

  it('基址是 CAPI 那一跳，只要密钥；对外方言是 openai-responses', () => {
    expect(schemaOf('github-copilot')).toEqual({
      protocol: 'github-copilot',
      dialect: 'openai-responses',
      base_url: 'https://api.githubcopilot.com',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: 'device',
      stream_only: false,
      requires_proxy: true,
      audio: [],
      image: false,
      video: false,
      embedding: false,
      decision: true,
      search: false,
      balance: true,
    });
  });

  it('线缆路径显式打向 /chat/completions，清单仍在 /models', () => {
    const profile = protocolFor('github-copilot');
    expect(profile.path('gpt-5.4')).toBe('/chat/completions');
    expect(streamPathFor('github-copilot', 'gpt-5.4')).toBe('/chat/completions');
    expect(profile.modelsPath()).toBe('/models');
    expect(protocolUrlFor('github-copilot', 'https://api.githubcopilot.com/', 'gpt-5.4', true)).toBe(
      'https://api.githubcopilot.com/chat/completions',
    );
  });

  it('鉴权是换出来的短命令牌，并叠上客户端身份四件套（缺一个上游就不收）', () => {
    const headers = protocolFor('github-copilot').headers(credentialText);
    expect(headers.Authorization).toBe('Bearer tid=abc;exp=1;sku=individual');
    expect(headers['Copilot-Integration-Id']).toBe('vscode-chat');
    expect(headers['Editor-Version']).toBeTruthy();
    expect(headers['Editor-Plugin-Version']).toBeTruthy();
    expect(headers['User-Agent']).toBeTruthy();
  });

  it('「连接」这一步长什么样是数据：ChatGPT 是授权码，GitHub 是设备码，其余自己贴密钥', () => {
    expect(PROTOCOL_SCHEMAS.filter((schema) => schema.oauth_flow !== null).map((s: { protocol: string; oauth_flow: unknown }) => [s.protocol, s.oauth_flow])).toEqual([
      ['openai-oauth', 'pkce'],
      ['github-copilot', 'device'],
      ['xai-oauth', 'device'],
    ]);
  });

  it('「凭据要先换一枚令牌」只落在 github-copilot 一条协议上', () => {
    expect(PROTOCOLS.filter((protocol) => protocolFor(protocol).copilot === true)).toEqual(['github-copilot']);
    // Copilot 不是 OAuth 协议：前端要的是一个贴 GitHub token 的输入框，不是「连接」按钮。
    expect(protocolFor('github-copilot').oauth).toBeUndefined();
  });
});

/**
 * NaiveAI 的请求契约：`ultrafast` 贵 10 倍且上游不回显档位，收下就无法核对——所以这条协议
 * 声明「发出去之前把 `service_tier` 剥掉」。剥掉的动作在转发层（`src/routes/relay.ts`），
 * 这里只钉住「哪条协议声明了它」，因为多声明一条就等于有人能悄悄把成本乘十。
 */
describe('naive 协议', () => {
  it('只有 naive 声明 `drop_service_tier`，别的协议一个字节都不碰', () => {
    const dropping = PROTOCOLS.filter((protocol) => protocolFor(protocol).drop_service_tier === true);
    expect(dropping).toEqual(['naive']);
  });

  it('其余传输规则全部沿用 openai-chat 方言：鉴权头与 chat 同一套，没有会话头', () => {
    const profile = protocolFor('naive');
    expect(profile.headers('nv_sk_x')).toEqual(protocolFor('openai-chat').headers('nv_sk_x'));
    expect(profile.session_header).toBeUndefined();
  });
});

/**
 * 系统槽的位置：只有**开头连续那一段** system/developer 进上游的系统槽，后段留在
 * 它写下的位置、降级成带 `<system-note>` 的 user 轮。
 *
 * 这条不是审美：提示词缓存是前缀匹配，而单槽上游（Gemini、Anthropic，以及 Copilot
 * 那种把 system 折进上层系统指令的聚合网关）会把系统槽放在整条请求的最前面。一段
 * 每轮都变的后段 system 被搬上去，等于让整条请求每轮都是新前缀——cybion#885 实测
 * 命中率 85% → 0。
 */
describe('系统槽的位置（system slot policy）', () => {
  const leading = [
    { role: 'developer', content: 'policy A' },
    { role: 'system', content: 'policy B' },
  ];
  const tail = { role: 'developer', content: '[spend] 1 request' };
  const conversation = [
    { role: 'user', content: 'hello' },
    tail,
    { role: 'user', content: 'again' },
  ];
  const body = { model: 'm', messages: [...leading, ...conversation] };
  const note = '<system-note>\n[spend] 1 request';

  it('gemini：系统槽只收开头那段，后段是带标记的 user', () => {
    const out = dialectCodecFor('google-gemini').encodeRequest(body, 'gemini-4-neon') as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: Array<{ role: string; parts: Array<{ text?: string }> }>;
    };
    expect(out.systemInstruction.parts[0].text).toBe('policy A\n\npolicy B');
    // 相邻同角色的轮次会被 pushBlocks 并成一轮，这里只看角色与文字的先后。
    expect(out.contents.every((turn) => turn.role === 'user')).toBe(true);
    expect(out.contents.flatMap((turn) => turn.parts.map((part) => part.text))).toEqual([
      'hello',
      note,
      'again',
    ]);
  });

  it('chat：后段不再是一条 system 消息', () => {
    const out = dialectCodecFor('openai-chat').encodeRequest(body, 'gemini-4-neon') as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(out.messages.map((message) => message.role)).toEqual(['system', 'user', 'user', 'user']);
    expect(out.messages[0].content).toBe('policy A\n\npolicy B');
    expect(out.messages[2].content).toBe(note);
  });

  it('anthropic 与 responses：系统字段同样只收开头那段', () => {
    const anthropic = dialectCodecFor('anthropic-messages').encodeRequest(body, 'm') as {
      system?: string;
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(anthropic.system).toBe('policy A\n\npolicy B');
    expect(JSON.stringify(anthropic.messages)).toContain('<system-note>');

    const responses = dialectCodecFor('openai-responses').encodeRequest(body, 'm') as {
      instructions?: string;
      input: Array<{ role?: string; content?: string }>;
    };
    expect(responses.instructions).toBe('policy A\n\npolicy B');
    expect(responses.input.some((item) => item.content === note)).toBe(true);
  });

  it('hoist-all：调用方自报后仍能把后段折到最前（代价自付）', () => {
    const out = dialectCodecFor('google-gemini').encodeRequest(body, 'm', { systemSlot: 'hoist-all' }) as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: unknown[];
    };
    expect(out.systemInstruction.parts[0].text).toBe('policy A\n\npolicy B\n\n[spend] 1 request');
    expect(JSON.stringify(out.contents)).not.toContain('<system-note>');
  });
});

describe('derouter 协议', () => {
  it('基址钉死为 api-direct.derouter.ai，只要密钥并支持余额查询', () => {
    expect(schemaOf('derouter')).toEqual({
      protocol: 'derouter',
      dialect: 'openai-responses',
      base_url: 'https://api-direct.derouter.ai',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: [],
      image: false,
      video: false,
      embedding: false,
      decision: false,
      search: false,
      balance: true,
    });
  });

  it('协议内按模型族路由方言、路径与鉴权头：Claude 走 Anthropic Messages，GPT 走 OpenAI Responses', () => {
    const profile = protocolFor('derouter');
    expect(profile.dialectFor('claude-opus-4-6')).toBe('anthropic-messages');
    expect(profile.dialectFor('Claude-Sonnet-5-5')).toBe('anthropic-messages');
    expect(profile.dialectFor('gpt-6-sol')).toBe('openai-responses');
    expect(profile.dialectFor('gpt-5.6-luna')).toBe('openai-responses');

    expect(protocolUrlFor('derouter', 'https://api-direct.derouter.ai/', 'claude-opus-4-6', false)).toBe(
      'https://api-direct.derouter.ai/proxy/v1/messages',
    );
    expect(protocolUrlFor('derouter', 'https://api-direct.derouter.ai', 'claude-opus-4-6', true)).toBe(
      'https://api-direct.derouter.ai/proxy/v1/messages',
    );
    expect(protocolUrlFor('derouter', 'https://api-direct.derouter.ai/', 'gpt-6-sol', false)).toBe(
      'https://api-direct.derouter.ai/openai/v1/responses',
    );
    expect(protocolUrlFor('derouter', 'https://api-direct.derouter.ai', 'gpt-6-sol', true)).toBe(
      'https://api-direct.derouter.ai/openai/v1/responses',
    );
    expect(profile.modelsPath()).toBe('/proxy/v1/models');

    expect(profile.headers('sk-ant-dr', 'claude-opus-4-6')).toEqual({
      'x-api-key': 'sk-ant-dr',
      'anthropic-version': '2023-06-01',
    });
    expect(profile.headers('sk-ant-dr', 'gpt-6-sol')).toEqual({
      Authorization: 'Bearer sk-ant-dr',
    });
  });
});

describe('typesafe 协议', () => {
  it('基址钉死为 api.typesafe.ai，只需填写 API Key，原生支持 /v1/systemone 决策推理与 /v1/models 探活', () => {
    expect(schemaOf('typesafe')).toEqual({
      protocol: 'typesafe',
      dialect: 'openai-chat',
      base_url: 'https://api.typesafe.ai',
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: [],
      image: false,
      video: false,
      embedding: false,
      decision: true,
      search: false,
      balance: false,
    });
    const profile = protocolFor('typesafe');
    expect(profile.decision).toBe('typesafe-native');
    expect(profile.decisionsPath()).toBe('/v1/systemone');
    expect(profile.modelsPath()).toBe('/v1/models');
    expect(profile.headers('apikey_demo')).toEqual({ Authorization: 'Bearer apikey_demo' });
  });
});

describe('国内基模厂商上游协议（MiniMax / 月之暗面 / 智谱及主流基模）', () => {
  const cases = [
    {
      protocol: 'minimax',
      baseUrl: 'https://api.minimax.cn/v1',
      embedding: false,
      balance: false,
      model: 'MiniMax-M4',
    },
    {
      protocol: 'minimax-intl',
      baseUrl: 'https://api.minimax.io/v1',
      embedding: false,
      balance: false,
      model: 'MiniMax-M4',
    },
    {
      protocol: 'moonshot',
      baseUrl: 'https://api.moonshot.cn/v1',
      embedding: false,
      balance: true,
      model: 'kimi-k3.1-pro',
    },
    {
      protocol: 'moonshot-intl',
      baseUrl: 'https://api.moonshot.ai/v1',
      embedding: false,
      balance: true,
      model: 'kimi-k3.1-pro',
    },
    {
      protocol: 'zhipu',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      embedding: true,
      balance: false,
      model: 'glm-5.3',
    },
    {
      protocol: 'z-ai',
      baseUrl: 'https://api.z.ai/api/paas/v4',
      embedding: true,
      balance: false,
      model: 'glm-5.3',
    },
    {
      protocol: 'volcengine',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      embedding: true,
      balance: false,
      model: 'doubao-seed-2.1-pro',
    },
    {
      protocol: 'qianfan',
      baseUrl: 'https://qianfan.baidubce.com/v2',
      embedding: true,
      balance: false,
      model: 'ernie-5.1',
    },
    {
      protocol: 'hunyuan',
      baseUrl: 'https://tokenhub.tencentmaas.com/v1',
      embedding: true,
      balance: false,
      model: 'hy4',
    },
    {
      protocol: 'stepfun',
      baseUrl: 'https://api.stepfun.com/v1',
      embedding: false,
      balance: false,
      model: 'step-5',
    },
    {
      protocol: 'xiaomi-mimo',
      baseUrl: 'https://api.xiaomimimo.com/v1',
      embedding: false,
      balance: true,
      model: 'mimo-v2.6-pro',
    },
    {
      protocol: 'longcat',
      baseUrl: 'https://api.longcat.chat/openai/v1',
      embedding: false,
      balance: false,
      model: 'LongCat-2.5',
    },
    {
      protocol: 'ant-ling',
      baseUrl: 'https://api.ant-ling.com/v1',
      embedding: false,
      balance: false,
      model: 'ling-3.2-flash',
    },
  ] as const;

  it.each(cases)('$protocol：固定官方基址、复用 openai-chat 方言与标准 Bearer 鉴权', (item) => {
    expect(schemaOf(item.protocol)).toEqual({
      protocol: item.protocol,
      dialect: 'openai-chat',
      base_url: item.baseUrl,
      fields: ['provider_key'],
      oauth: false,
      oauth_flow: null,
      stream_only: false,
      requires_proxy: false,
      audio: [],
      image: false,
      video: false,
      embedding: item.embedding,
      decision: false,
      search: false,
      balance: item.balance,
    });
    const profile = protocolFor(item.protocol);
    expect(profile.modelsPath()).toBe('/models');
    expect(protocolUrlFor(item.protocol, item.baseUrl, item.model, false)).toBe(`${item.baseUrl}/chat/completions`);
    expect(protocolUrlFor(item.protocol, item.baseUrl, item.model, true)).toBe(`${item.baseUrl}/chat/completions`);
    expect(profile.headers('sk-demo')).toEqual({ Authorization: 'Bearer sk-demo' });
    if (item.embedding) {
      expect(profile.embedding).toBe('openai-embeddings');
      expect(profile.embeddingsPath()).toBe('/embeddings');
    }
  });
});

describe('aihubmix 协议契约与四方言路由', () => {
  it('钉死基址 https://aihubmix.com，按模型族分流四种原生方言并开启向量与余额能力', () => {
    const profile = protocolFor('aihubmix');
    expect(profile.base_url).toBe('https://aihubmix.com');
    expect(profile.modelsPath()).toBe('/v1/models');
    expect(profile.embeddingsPath()).toBe('/v1/embeddings');
    expect(profile.embedding).toBe('openai-embeddings');
    expect(profile.balance).toBe('aihubmix');

    expect(profile.dialectFor('claude-sonnet-4-6')).toBe('anthropic-messages');
    expect(profile.dialectFor('cc-claude-opus')).toBe('anthropic-messages');
    expect(protocolUrlFor('aihubmix', profile.base_url!, 'claude-sonnet-4-6', false)).toBe('https://aihubmix.com/v1/messages');
    expect(profile.headers('sk-test', 'claude-sonnet-4-6')).toEqual({
      'x-api-key': 'sk-test',
      'anthropic-version': '2023-06-01',
    });

    expect(profile.dialectFor('gemini-2.5-pro')).toBe('google-gemini');
    expect(profile.dialectFor('gemma-4-31b-it')).toBe('google-gemini');
    expect(protocolUrlFor('aihubmix', profile.base_url!, 'gemini-2.5-pro', false)).toBe(
      'https://aihubmix.com/gemini/v1beta/models/gemini-2.5-pro:generateContent',
    );
    expect(protocolUrlFor('aihubmix', profile.base_url!, 'gemini-2.5-pro', true)).toBe(
      'https://aihubmix.com/gemini/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
    expect(profile.headers('sk-test', 'gemini-2.5-pro')).toEqual({ 'x-goog-api-key': 'sk-test' });

    expect(profile.dialectFor('gpt-5.4')).toBe('openai-responses');
    expect(profile.dialectFor('o3-mini')).toBe('openai-responses');
    expect(protocolUrlFor('aihubmix', profile.base_url!, 'gpt-5.4', true)).toBe('https://aihubmix.com/v1/responses');
    expect(profile.headers('sk-test', 'gpt-5.4')).toEqual({ Authorization: 'Bearer sk-test' });

    expect(profile.dialectFor('deepseek-chat')).toBe('openai-chat');
    expect(profile.dialectFor('gpt-oss-120b')).toBe('openai-chat');
    expect(protocolUrlFor('aihubmix', profile.base_url!, 'deepseek-chat', false)).toBe(
      'https://aihubmix.com/v1/chat/completions',
    );

    const schema = schemaOf('aihubmix');
    expect(schema.base_url).toBe('https://aihubmix.com');
    expect(schema.fields).toEqual(['provider_key']);
    expect(schema.embedding).toBe(true);
    expect(schema.balance).toBe(true);
  });
});

describe('sub2api 与 new-api 自建多协议中转网关契约', () => {
  it('sub2api 由用户填写基址，自动剥离末尾 /v1 或 /v1beta，按模型族分流四种原生方言', () => {
    const profile = protocolFor('sub2api');
    expect(profile.base_url).toBeUndefined();
    expect(profile.modelsPath()).toBe('/v1/models');
    expect(profile.embeddingsPath()).toBe('/v1/embeddings');
    expect(profile.embedding).toBe('openai-embeddings');
    expect(profile.balance).toBe('sub2api');

    expect(profile.normalizeBaseUrl('https://sub.example.com/v1/')).toBe('https://sub.example.com');
    expect(profile.normalizeBaseUrl('https://sub.example.com/v1beta')).toBe('https://sub.example.com');
    expect(profile.normalizeBaseUrl('https://sub.example.com/gateway/v1')).toBe('https://sub.example.com/gateway');
    expect(profile.normalizeBaseUrl('https://v1.example.com/v10')).toBe('https://v1.example.com/v10');

    expect(profile.dialectFor('claude-sonnet-4-6')).toBe('anthropic-messages');
    expect(protocolUrlFor('sub2api', 'https://sub.example.com/v1', 'claude-sonnet-4-6', false)).toBe(
      'https://sub.example.com/v1/messages',
    );
    expect(profile.headers('sk-sub', 'claude-sonnet-4-6')).toEqual({
      'x-api-key': 'sk-sub',
      'anthropic-version': '2023-06-01',
    });

    expect(profile.dialectFor('gemini-2.5-pro')).toBe('google-gemini');
    expect(protocolUrlFor('sub2api', 'https://sub.example.com/v1', 'gemini-2.5-pro', false)).toBe(
      'https://sub.example.com/v1beta/models/gemini-2.5-pro:generateContent',
    );
    expect(protocolUrlFor('sub2api', 'https://sub.example.com/v1beta/', 'gemini-2.5-pro', true)).toBe(
      'https://sub.example.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    );
    expect(profile.headers('sk-sub', 'gemini-2.5-pro')).toEqual({ 'x-goog-api-key': 'sk-sub' });

    expect(profile.dialectFor('gpt-5.4')).toBe('openai-responses');
    expect(profile.dialectFor('codex-mini-latest')).toBe('openai-responses');
    expect(protocolUrlFor('sub2api', 'https://sub.example.com/v1', 'gpt-5.4', true)).toBe(
      'https://sub.example.com/v1/responses',
    );
    expect(profile.headers('sk-sub', 'gpt-5.4')).toEqual({ Authorization: 'Bearer sk-sub' });

    expect(profile.dialectFor('deepseek-chat')).toBe('openai-chat');
    expect(protocolUrlFor('sub2api', 'https://sub.example.com/v1', 'deepseek-chat', false)).toBe(
      'https://sub.example.com/v1/chat/completions',
    );

    const schema = schemaOf('sub2api');
    expect(schema.base_url).toBeNull();
    expect(schema.fields).toEqual(['base_url', 'provider_key']);
    expect(schema.embedding).toBe(true);
    expect(schema.balance).toBe(true);
  });

  it('new-api 由用户填写基址，自动剥离末尾 /v1 或 /v1beta，按模型族分流四种原生方言', () => {
    const profile = protocolFor('new-api');
    expect(profile.base_url).toBeUndefined();
    expect(profile.modelsPath()).toBe('/v1/models');
    expect(profile.embeddingsPath()).toBe('/v1/embeddings');
    expect(profile.embedding).toBe('openai-embeddings');
    expect(profile.balance).toBe('new-api');

    expect(profile.normalizeBaseUrl('https://newapi.example.com/v1/')).toBe('https://newapi.example.com');
    expect(profile.normalizeBaseUrl('https://newapi.example.com/v1beta')).toBe('https://newapi.example.com');
    expect(profile.normalizeBaseUrl('https://newapi.example.com/relay/v1')).toBe('https://newapi.example.com/relay');

    expect(profile.dialectFor('claude-opus-4-6')).toBe('anthropic-messages');
    expect(protocolUrlFor('new-api', 'https://newapi.example.com/v1', 'claude-opus-4-6', false)).toBe(
      'https://newapi.example.com/v1/messages',
    );
    expect(profile.headers('sk-na', 'claude-opus-4-6')).toEqual({
      'x-api-key': 'sk-na',
      'anthropic-version': '2023-06-01',
    });

    expect(profile.dialectFor('gemini-2.5-flash')).toBe('google-gemini');
    expect(protocolUrlFor('new-api', 'https://newapi.example.com/v1', 'gemini-2.5-flash', false)).toBe(
      'https://newapi.example.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    expect(protocolUrlFor('new-api', 'https://newapi.example.com/v1', 'gemini-2.5-flash', true)).toBe(
      'https://newapi.example.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(profile.headers('sk-na', 'gemini-2.5-flash')).toEqual({ 'x-goog-api-key': 'sk-na' });

    expect(profile.dialectFor('o3')).toBe('openai-responses');
    expect(protocolUrlFor('new-api', 'https://newapi.example.com/v1', 'o3', false)).toBe(
      'https://newapi.example.com/v1/responses',
    );

    expect(profile.dialectFor('qwen3-max')).toBe('openai-chat');
    expect(protocolUrlFor('new-api', 'https://newapi.example.com/v1', 'qwen3-max', false)).toBe(
      'https://newapi.example.com/v1/chat/completions',
    );

    const schema = schemaOf('new-api');
    expect(schema.base_url).toBeNull();
    expect(schema.fields).toEqual(['base_url', 'provider_key']);
    expect(schema.embedding).toBe(true);
    expect(schema.balance).toBe(true);
  });
});

describe('ZeRouter 多协议网关契约', () => {
  it('钉死 api.zerouter.ai 基址并按模型族路由四种原生线缆方言', () => {
    const profile = protocolFor('zerouter');
    expect(profile.base_url).toBe('https://api.zerouter.ai');
    expect(profile.modelsPath()).toBe('/v1/models');
    expect(profile.embedding).toBeUndefined();
    expect(profile.balance).toBeUndefined();

    expect(profile.dialectFor('claude-fable-5-2')).toBe('anthropic-messages');
    expect(profile.dialectFor('agy/claude-sonnet-5-5')).toBe('anthropic-messages');
    expect(profile.dialectFor('kimi-k3')).toBe('anthropic-messages');
    expect(protocolUrlFor('zerouter', profile.base_url!, 'claude-fable-5-2', false)).toBe(
      'https://api.zerouter.ai/v1/messages',
    );
    expect(profile.headers('sk-zr', 'claude-fable-5-2')).toEqual({
      'x-api-key': 'sk-zr',
      'anthropic-version': '2023-06-01',
    });

    expect(profile.dialectFor('gemini-4-neon')).toBe('google-gemini');
    expect(profile.dialectFor('gemini-3.8-flash-low')).toBe('google-gemini');
    expect(protocolUrlFor('zerouter', profile.base_url!, 'gemini-4-neon', false)).toBe(
      'https://api.zerouter.ai/v1beta/models/gemini-4-neon:generateContent',
    );
    expect(protocolUrlFor('zerouter', profile.base_url!, 'gemini-4-neon', true)).toBe(
      'https://api.zerouter.ai/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
    );
    expect(profile.headers('sk-zr', 'gemini-4-neon')).toEqual({ 'x-goog-api-key': 'sk-zr' });

    expect(profile.dialectFor('gpt-6.3-astra')).toBe('openai-responses');
    expect(profile.dialectFor('gpt-6-luna')).toBe('openai-responses');
    expect(profile.dialectFor('grok-4.7')).toBe('openai-responses');
    expect(protocolUrlFor('zerouter', profile.base_url!, 'gpt-6-luna', true)).toBe(
      'https://api.zerouter.ai/v1/responses',
    );
    expect(protocolUrlFor('zerouter', profile.base_url!, 'grok-4.7', false)).toBe(
      'https://api.zerouter.ai/v1/responses',
    );
    expect(profile.headers('sk-zr', 'gpt-6-luna')).toEqual({ Authorization: 'Bearer sk-zr' });

    expect(profile.dialectFor('third-party/kimi-k3')).toBe('openai-chat');
    expect(profile.dialectFor('third-party/glm-5.3-flash')).toBe('openai-chat');
    expect(profile.dialectFor('third-party/deepseek-v4.1-flash-1214')).toBe('openai-chat');
    expect(profile.dialectFor('gpt-oss-120b')).toBe('openai-chat');
    expect(protocolUrlFor('zerouter', profile.base_url!, 'third-party/kimi-k3', false)).toBe(
      'https://api.zerouter.ai/v1/chat/completions',
    );
    expect(profile.headers('sk-zr')).toEqual({ Authorization: 'Bearer sk-zr' });

    const schema = schemaOf('zerouter');
    expect(schema.base_url).toBe('https://api.zerouter.ai');
    expect(schema.fields).toEqual(['provider_key']);
    expect(schema.embedding).toBe(false);
    expect(schema.balance).toBe(false);
  });
});
