/**
 * 联网搜索：一条独立的转发线缆，不是一次对话。
 *
 * 搜索这件事在 Norm 里没有「宿主模型」这一环可选。DeepSeek 的 `/v1/tools/search` 就是搜索
 * 引擎本身：一次 JSON 请求进去、一页结构化结果出来，不跑任何模型、没有 tool 循环、没有流。
 * 所以 `/v1/web-search` 是**独立端点**——把它包成一次 `/v1/responses` 带 `tools` 的调用，
 * 等于让一个模型去替一次确定的 API 调用做决定：多一次推理、多一份不确定性，而且同一次搜索
 * 还要按 token 再付一遍钱。
 *
 * 搜索在 Norm 里是一种**型号**（`deepseek-search` / `openai-search`）：与聊天型号同一张
 * 清单、同一道选址、同一条上架。谁能不能调它、按什么价成交，都写在型号那一行上，而不是
 * 写在「这条上游公不公开」上。旧写法 `source`（`deepseek` / `openai`）仍然收——它本来
 * 就在说「哪条搜索协议」，而协议与型号一对一，两种写法落同一个型号。两条方言的区别在
 * 上游怎么把搜索做出来，而不在「用哪个型号」——
 *
 *   deepseek-search  DeepSeek 的 Search API：搜索引擎直连，没有模型，按成功的调用计费。
 *   openai-search    OpenAI 那条路：上游把**宿主模型 + `web_search` 工具**包成同一条搜索
 *                    信封（OpenAI LB 的 `/v1/web-search` 就是这么做的）。宿主模型是那条上游
 *                    的部署设置，不是调用方的参数——所以这里同样没有模型选项，只有用量：
 *                    上游报多少 token，就按 token 记多少。
 *
 * `openai-search` 这条方言有两种上游。一种是把信封已经做好、整件事卖给我们的服务
 * （`openai-search` 协议：基址由用户填，OpenAI LB 的 `/v1/web-search` 就是它）；另一种是
 * 一条 ChatGPT 订阅（`openai-oauth`）——订阅端点没有 `/v1/web-search`，只有 `/responses`，
 * 而 `web_search` 在那里是一个**工具**，于是 Norm 自己把「宿主模型 + `web_search`」包成
 * 一次搜索。同一条方言、两种上游，所以编解码按**协议**取（`searchCodecForProtocol`），
 * 不按方言名取：方言说的是「这是什么能力」，协议说的是「跟谁说、怎么说」。
 *
 * 信封是下游的一件事：`sources[]`，`url` 必有。两条协议都把它说成同一个形状，于是调用方
 * 换一次 `source` 就能换一条路，代码不必改。
 */
import { DEEPSEEK_SEARCH_CALL_NANOS } from './deepseek';
import { HOST_MODELS } from './hosts';
import { fail } from './http';
import { quote, type Usage } from './pricing';
import { protocolFor, type Protocol } from './protocols';

/** 搜索在 Norm 里是一种**型号**：名字就是上游方言名，与聊天型号同一张清单、同一条上架。 */
export type SearchModel = 'deepseek-search' | 'openai-search';

/** 全部搜索型号，按文档顺序。 */
export const SEARCH_MODELS: readonly SearchModel[] = ['deepseek-search', 'openai-search'];

/** `true` = 这个名字是搜索型号，不是聊天型号。 */
export const isSearchModel = (value: string): value is SearchModel =>
  (SEARCH_MODELS as readonly string[]).includes(value);

/** 下游能选的搜索协议（旧写法 `source` 的取值）。它由型号推出，不再是请求里的主字段。 */
export type SearchProtocol = 'deepseek' | 'openai';

/** 全部搜索协议，按文档顺序。 */
export const SEARCH_PROTOCOLS: SearchProtocol[] = ['deepseek', 'openai'];

const isSearchProtocol = (value: string): value is SearchProtocol =>
  (SEARCH_PROTOCOLS as string[]).includes(value);

/** 上游说哪一种搜索方言。 */
export type SearchDialect = 'deepseek-search' | 'openai-search';

/** 型号 → 下游的搜索协议：`deepseek-search` 说成 `deepseek`，`openai-search` 说成 `openai`。 */
const PROTOCOL_OF_MODEL: Record<SearchModel, SearchProtocol> = {
  'deepseek-search': 'deepseek',
  'openai-search': 'openai',
};

/** 型号 → 下游的搜索协议（回应里的 `source` 与它同一个值）。 */
export function searchProtocolOf(model: SearchModel): SearchProtocol {
  return PROTOCOL_OF_MODEL[model];
}

/**
 * 型号 → 上游方言。两者同名，但不合并：型号是**下游挑的东西**，方言是**上游说的话**，
 * 换一条上游照样是同一个型号。
 */
export function searchDialectOf(model: SearchModel): SearchDialect {
  return model;
}

/**
 * 一条上游协议自带的搜索型号：`null` = 这条协议不会搜索。
 *
 * 事实只有一份，仍是协议自己的 `search`（见 `PROTOCOLS`）：这里只是把那条方言名当成
 * **型号名**说出来。搜索之所以能「做成一种型号」，靠的就是这个名字本来就是下游看得懂的
 * 那一个，不必另起一套命名。
 */
export function searchModelFor(protocol: Protocol): SearchModel | null {
  const dialect = protocolFor(protocol).search;
  return dialect === undefined ? null : dialect;
}

/**
 * 下游的一次搜索：选哪个**型号**、问什么，其余参数是那条协议自己的语言。
 *
 * `deepseek-search` 根本不跑宿主模型，`openai-search` 的宿主模型由上游部署时定下——但这两件事
 * 都不影响「这是一次按型号的调用」：型号说的是**这次要哪种搜索能力**，宿主是谁由上游决定。
 */
export type SearchAsk = {
  /** 这一次搜索的型号（`deepseek-search` / `openai-search`）。 */
  model: SearchModel;
  /** 下游的搜索协议，由型号推出——回应里的 `source` 仍然是它。 */
  protocol: SearchProtocol;
  query: string;
  /** `model` / `source` / `query` 之外的参数，交给方言去解释（每一条只认自己的那几种）。 */
  params: Record<string, unknown>;
};

/**
 * 一条结果。`url` 必有——那是调用方要引用的东西，没有它的一条不是结果，是一条噪声。
 * 其余字段上游给什么就带什么：这里不是翻译层的职责。
 */
export type SearchSource = { url: string } & Record<string, unknown>;

/** 一次成功搜索的答案：一页结果 + 上游报的 token 用量（直连搜索的方言全零）。 */
export type SearchAnswer = {
  sources: SearchSource[];
  usage: Usage;
};

/**
 * 一种上游搜索方言：打到哪个路径、请求体怎么说、结果怎么读、这次值多少钱。
 *
 * 与 `AudioCodec` 同一个形状、同一条纪律：方言名进协议（`ProtocolProfile.search`），编解码
 * 只活在这一份文件里。报价是一句 `quote` 而不是一个常数，因为两条方言的记价方式本来就不同：
 * 一条按**成功的调用**，一条按上游报的 **token**。
 */
export type SearchCodec = {
  dialect: SearchDialect;
  /** 这条编解码对谁说：同一条方言可以有不止一条上游协议（见文件头）。 */
  protocol: Protocol;
  /** 上游搜索路径，拼在协议基址之后。 */
  path: string;
  /**
   * 宿主模型候选：有它 = 这条方言要把搜索包成一次模型回合（工具 + 事件流），而不是把
   * 一句话交给一台搜索引擎。宿主是谁与调用方无关，所以它在编解码里、不在请求里。
   */
  hostModels?: readonly string[];
  /** 规范化、校验这条协议自己的参数，并给出上游请求体（JSON 文本）。 */
  encode: (ask: SearchAsk, hostModel?: string) => string;
  /** 上游的成功应答 → 一页结果；没有结果的那一次按失败处理，不收钱。 */
  read: (reply: Response) => Promise<SearchAnswer>;
  /** 这一次成功的搜索报多少 Token 费（纳美元）。 */
  quote: (answer: SearchAnswer) => number;
};

const NO_USAGE: Usage = { input: 0, cached: 0, output: 0 };

/**
 * 读一次 `/v1/web-search` 的请求体：只有 `source` 与 `query` 是公共的。
 *
 * 其余参数一律先收下、再由方言逐个认领：不认识的**拒掉而不是忽略**——一个拼错的
 * `max_results` 如果被悄悄丢掉，调用方会以为「这次只要 3 条」，而实际拿到上游的默认页。
 */
export function readSearchAsk(raw: string): SearchAsk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail(400, 'body_invalid', '搜索请求必须是一个 JSON 对象');
  }
  const body = recordOf(parsed);
  if (body === null) fail(400, 'body_invalid', '搜索请求必须是一个 JSON 对象');

  const model = readSearchModel(body);

  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (query === '') fail(400, 'query_required', '搜索请求缺少 query（一个非空字符串）');

  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'model' || key === 'source' || key === 'query') continue;
    params[key] = value;
  }
  return { model, protocol: searchProtocolOf(model), query, params };
}

/**
 * 读这次搜索要哪个型号。
 *
 * `model` 是正写法；`source` 留着，是这条端点早先的写法：它本来就在说「哪条搜索协议」，
 * 而协议与型号一对一，所以两种写法落到同一个型号上，不是两件事。两个都写又对不上，就是
 * 两次自相矛盾的声明——拒掉，别替调用方挑一个。
 */
function readSearchModel(body: Record<string, unknown>): SearchModel {
  const rawModel = typeof body.model === 'string' ? body.model.trim() : '';
  const rawSource = typeof body.source === 'string' ? body.source.trim() : '';
  if (rawSource !== '' && !isSearchProtocol(rawSource)) {
    fail(
      400,
      'source_invalid',
      `source 是旧写法，只能是 ${SEARCH_PROTOCOLS.join(' 或 ')}；正写法是 model：${SEARCH_MODELS.join(' / ')}`,
    );
  }
  if (rawModel === '' && rawSource === '') {
    fail(400, 'model_required', `搜索请求要给出 model：${SEARCH_MODELS.join(' / ')}`);
  }
  let model: SearchModel;
  if (rawModel !== '') {
    if (!isSearchModel(rawModel)) {
      fail(400, 'model_invalid', `model 只能是 ${SEARCH_MODELS.join(' 或 ')}：这两个之外没有别的搜索型号`);
    }
    model = rawModel;
  } else {
    model = SEARCH_MODELS[SEARCH_PROTOCOLS.indexOf(rawSource as SearchProtocol)];
  }
  if (rawSource !== '' && searchProtocolOf(model) !== rawSource) {
    fail(400, 'source_conflict', `model ${model} 与 source ${rawSource} 说的不是同一条搜索：只留一个`);
  }
  return model;
}

/** 型号 → 上游方言（选址按它筛）。 */
export function searchDialectForModel(model: SearchModel): SearchDialect {
  return searchDialectOf(model);
}

/** 下游的搜索协议 → 型号。回应只带 `source` 时，用它把话说回型号。 */
export function searchModelOf(protocol: SearchProtocol): SearchModel {
  return SEARCH_MODELS[SEARCH_PROTOCOLS.indexOf(protocol)];
}

/**
 * 按**上游协议**取 codec：null = 这条协议不会搜索。
 *
 * 按协议而不是按方言取，是因为一条方言可以有不止一条上游（`openai-search` 既有做好信封
 * 的服务，也有由 Norm 自己包工具的订阅上游）。取到之后 `codec.dialect` 仍要说回下游要的
 * 那一条方言——选址按方言筛过，两边对不上就是一个实现错误，路由会当场拒掉。
 */
export function searchCodecForProtocol(protocol: Protocol): SearchCodec | null {
  return SEARCH_CODECS[protocol] ?? null;
}

// ─────────────────────────── deepseek-search ───────────────────────────

/** 下游没指定条数时要几条。 */
export const DEFAULT_MAX_RESULTS = 8;

/** 上游 `count` 的上限，与 Search API 自己的范围一致。 */
export const MAX_MAX_RESULTS = 50;

/** 上游对 `query` 的长度上限（域名操作符也算在内）。 */
const MAX_QUERY_CHARS = 128;

const DEEPSEEK_PARAMS = ['max_results', 'need_content', 'allowed_domains', 'blocked_domains'];

/**
 * DeepSeek 的搜索方言：官方 Search API 直连，没有模型，按成功的调用计费。
 *
 * DeepSeek 没有「只在这些域名里搜」这个字段，只有查询语法里的 `site:` / `-site:`，所以
 * 过滤在发出去之前就落进查询里，而不是留给上游去猜。
 */
const DEEPSEEK_SEARCH: SearchCodec = {
  dialect: 'deepseek-search',
  protocol: 'deepseek',
  path: '/v1/tools/search',
  encode: (ask) => {
    const params = onlyKnown(ask, DEEPSEEK_PARAMS, 'search_context_size / filters / user_location 是 openai 那条协议的语言');
    const allowed = optionalDomains(params, 'allowed_domains');
    const blocked = optionalDomains(params, 'blocked_domains');
    if (allowed !== null && blocked !== null) {
      fail(400, 'domains_conflict', 'allowed_domains 与 blocked_domains 不能同时给：只搜这些域名，与只不搜这些域名，是两件事');
    }
    const query = withDomainOperators(ask.query, allowed, blocked);
    if ([...query].length > MAX_QUERY_CHARS) {
      fail(
        400,
        'query_too_long',
        `带上域名过滤之后 query 必须在 ${MAX_QUERY_CHARS} 个字符以内：上游的查询语句有长度上限，由我们说出来，别让它 400`,
      );
    }
    return JSON.stringify({
      query,
      count: boundedInteger(params, 'max_results', DEFAULT_MAX_RESULTS, MAX_MAX_RESULTS),
      need_content: optionalBoolean(params, 'need_content'),
    });
  },
  read: async (reply) => {
    const body = recordOf(await jsonOf(reply));
    const results = body === null ? null : body.results;
    if (!Array.isArray(results)) {
      fail(502, 'search_data_missing', '联网搜索失败：上游的回答里没有 results 数组');
    }
    const sources = results.map(sourceOf).filter((source): source is SearchSource => source !== null);
    // 0 条结果是合法搜索结果（不是上游故障），正常返回 200 空列表；Token 费按下方 quote 记 0。
    return { sources, usage: NO_USAGE };
  },
  // 上游按**有结果的成功调用**计费：一次 750,000 纳美元（每 1,000 次 0.75 美元）；
  // 0 条结果不收 Token 调用费（与 src/deepseek.ts 发票口径一致），Gas 照收。
  quote: (answer) => (answer.sources.length === 0 ? 0 : DEEPSEEK_SEARCH_CALL_NANOS),
};

// ─────────────────────────── openai-search ───────────────────────────

const OPENAI_PARAMS = ['search_context_size', 'filters', 'user_location'];

/**
 * OpenAI 那条路：上游把**宿主模型 + `web_search` 工具**包成同一条搜索信封。
 *
 * 请求参数是 OpenAI 的三个：`search_context_size`（搜多深）、`filters.allowed_domains`
 * （来源域名）、`user_location`（人在哪）。宿主模型由那条上游部署时定下（OpenAI LB 的
 * `web_search_host_model`），这里既不传也不认——调用方选的是 `openai-search` 这个型号，
 * 宿主是谁是上游的部署事实。
 *
 * 计价按上游报的 **token**：一次搜索在那边就是一次模型回合，Norm 看不到那条上游用的是哪个
 * 宿主模型，所以按通用价目表折价（`pricing.ts` 的 `DEFAULT_RATES`）——这是这条方言唯一
 * 诚实的记法：账本不去猜上游的部署设置，改价只改价目表。
 */
const OPENAI_SEARCH: SearchCodec = {
  dialect: 'openai-search',
  protocol: 'openai-search',
  path: '/v1/web-search',
  encode: (ask) => {
    const params = onlyKnown(ask, OPENAI_PARAMS, 'max_results / need_content / allowed_domains / blocked_domains 是 deepseek 那条协议的语言');
    return JSON.stringify({ query: ask.query, ...params });
  },
  read: async (reply) => {
    const body = recordOf(await jsonOf(reply));
    const sources = collectOpenAiSources(body);
    const usage = recordOf(body?.usage);
    return {
      sources,
      usage: {
        input: numberOrZero(usage?.input_tokens),
        cached: numberOrZero(usage?.cached_tokens),
        output: numberOrZero(usage?.output_tokens),
      },
    };
  },
  quote: (answer) => quote('', answer.usage).total_nanos,
};

// ─────────────────────────── openai-oauth ───────────────────────────

/** 让宿主模型只做一件事：把调用方的查询原样搬进工具参数，别自己改写。 */
const SEARCH_INSTRUCTIONS =
  "You are a web search engine. You MUST call web_search exactly once and return only that tool call. Mirror the user's request verbatim into the query argument.";

/**
 * `openai-search` 的第二条上游：ChatGPT 订阅（`openai-oauth`）。
 *
 * 订阅端点没有 `/v1/web-search`——它只有 `/responses`，而 `web_search` 在那里是一个**工具**。
 * 所以「一次搜索」在这里被说成一次只调这个工具的 Responses 请求：宿主模型替调用方说出那次
 * 工具调用，答是一条 SSE 流（见 `readSearchStream`）。`include` 要来源的完整清单：不带它，
 * `web_search_call` 里只剩「搜过了」，没有搜到什么。
 *
 * 三个参数搬进工具对象而不是请求顶层：它们本来就是工具的字段（`searchTool`）。宿主模型由
 * `hosts.ts` 的候选表给——它属于订阅，不属于这次调用。
 */
const OPENAI_OAUTH_SEARCH: SearchCodec = {
  dialect: 'openai-search',
  protocol: 'openai-oauth',
  path: '/responses',
  hostModels: HOST_MODELS,
  encode: (ask, hostModel) => {
    const params = onlyKnown(ask, OPENAI_PARAMS, 'max_results / need_content / allowed_domains / blocked_domains 是 deepseek 那条协议的语言');
    return JSON.stringify({
      model: hostModel ?? HOST_MODELS[0],
      instructions: SEARCH_INSTRUCTIONS,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: ask.query }] }],
      tools: [searchTool(params)],
      // 只调这一个工具：搜索是一次确定的调用，不该让宿主模型再决定要不要搜。
      tool_choice: { type: 'web_search' },
      include: ['web_search_call.action.sources'],
      // 订阅只认流式（与文本、图像同一个契约），来源与用量都在事件流里。
      stream: true,
      store: false,
    });
  },
  read: async (reply) => readSearchStream(await reply.text()),
  // 与 `openai-search` 协议同一条记法：上游报的 token × 通用价目表。
  quote: (answer) => quote('', answer.usage).total_nanos,
};

/**
 * 三个参数 → 上游的 `web_search` 工具对象。
 *
 * 没给的字段不发：默认值是上游的默认值，替它填一个只会让「我没说」变成「我要这个」。
 */
function searchTool(params: Record<string, unknown>): Record<string, unknown> {
  const tool: Record<string, unknown> = { type: 'web_search' };
  for (const field of OPENAI_PARAMS) {
    const value = params[field];
    if (value !== undefined && value !== null) tool[field] = value;
  }
  return tool;
}

/**
 * 读一条搜索的 responses 事件流。
 *
 * 来源出现在三处，都读、按 `url` 合成一条：
 *
 *   `web_search_call.action.sources[]`  上游真的搜到的来源（`include` 要来的；常常只有 url）
 *   `message.content[].annotations[]`   宿主模型引用到的来源（`type: 'url_citation'`，带 title）
 *   `response.output[]`                 收尾帧里的同一批条目（有的上游只在收尾帧里给全）
 *
 * 一条来源都没有就不是一次成功的搜索：零结果的那一笔不收 Token 费——与两条 JSON 方言
 * 同一个口径。失败时要把上游的原话与最后一条事件带上：「200 + 空流」是这条路上最难查的
 * 一种败法。
 */
export function readSearchStream(text: string): SearchAnswer {
  const byUrl = new Map<string, SearchSource>();
  let usage: Usage = { input: 0, cached: 0, output: 0 };
  let eventCount = 0;
  let lastEvent: string | null = null;
  let upstreamError: string | null = null;
  let completedOutput: unknown[] = [];

  const noteUsage = (value: unknown) => {
    const record = recordOf(value);
    if (record === null || Object.keys(record).length === 0) return;
    usage = {
      input: numberOrZero(record.input_tokens),
      cached: numberOrZero(recordOf(record.input_tokens_details)?.cached_tokens),
      output: numberOrZero(record.output_tokens),
    };
  };

  const noteError = (event: Record<string, unknown>) => {
    if (upstreamError !== null) return;
    const candidates = [
      recordOf(event.error)?.message,
      recordOf(recordOf(event.response)?.error)?.message,
      recordOf(recordOf(event.response)?.incomplete_details)?.reason,
      recordOf(recordOf(event.item)?.error)?.message,
      // 有的上游把原因直接摊在事件顶上（`{"type":"error","message":"…"}`）。
      event.message,
    ];
    for (const candidate of candidates) {
      const message = typeof candidate === 'string' ? candidate.trim() : '';
      if (message !== '') {
        upstreamError = message;
        return;
      }
    }
  };

  /** 同一来源的两种写法：一个只有 url，一个带 title——补齐，不覆盖已经有了的真值。 */
  const add = (source: SearchSource | null) => {
    if (source === null) return;
    const existing = byUrl.get(source.url);
    if (existing === undefined) {
      byUrl.set(source.url, source);
      return;
    }
    for (const [key, value] of Object.entries(source)) {
      if (existing[key] === undefined) existing[key] = value;
    }
  };

  const takeCitations = (item: Record<string, unknown>) => {
    for (const block of arrayOf(item.content)) {
      for (const annotation of arrayOf(recordOf(block)?.annotations)) {
        const record = recordOf(annotation);
        if (record === null || record.type !== 'url_citation') continue;
        const url = typeof record.url === 'string' ? record.url.trim() : '';
        if (url === '') continue;
        const title = typeof record.title === 'string' ? record.title.trim() : '';
        add(title === '' ? { url } : { url, title });
      }
    }
  };

  const takeItem = (item: unknown) => {
    const record = recordOf(item);
    if (record === null) return;
    if (record.type === 'web_search_call') {
      for (const source of arrayOf(recordOf(record.action)?.sources)) add(sourceOf(source));
    }
    if (record.type === 'message') takeCitations(record);
  };

  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const payload = line.slice('data: '.length).trim();
    if (payload === '' || payload === '[DONE]') continue;
    let event: Record<string, unknown> | null;
    try {
      event = recordOf(JSON.parse(payload));
    } catch {
      continue;
    }
    if (event === null) continue;
    eventCount += 1;
    const type = typeof event.type === 'string' ? event.type : '';
    if (type !== '') lastEvent = type;
    noteError(event);
    noteUsage(event.usage);
    noteUsage(recordOf(event.response)?.usage);
    if (type === 'response.output_item.done') takeItem(event.item);
    if (type === 'response.completed') {
      const output = recordOf(event.response)?.output;
      if (Array.isArray(output)) completedOutput = output;
    }
  }

  // `output_item.done` 一条都没有时，收尾帧里的那份是唯一的来源。
  if (byUrl.size === 0) for (const item of completedOutput) takeItem(item);

  const sources = [...byUrl.values()];
  if (eventCount === 0) {
    fail(502, 'search_data_missing', '联网搜索失败：上游的回答不是一条事件流（一条可读事件都没有）');
  }
  if (sources.length === 0 && upstreamError !== null) {
    const summary =
      lastEvent === null ? '' : `最后一条事件是 ${lastEvent}，整段响应里有 ${eventCount} 条可读事件。`;
    fail(502, 'search_empty', `联网搜索失败：这次搜索一条来源都没有。 上游的原话：${upstreamError}。${summary}`);
  }
  return { sources, usage };
}

const SEARCH_CODECS: Partial<Record<Protocol, SearchCodec>> = {
  deepseek: DEEPSEEK_SEARCH,
  'openai-search': OPENAI_SEARCH,
  'openai-oauth': OPENAI_OAUTH_SEARCH,
};


// ─────────────────────────── 共用的小工具 ───────────────────────────

const recordOf = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const numberOrZero = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(Math.trunc(value), 0) : 0;

async function jsonOf(reply: Response): Promise<unknown> {
  try {
    return await reply.json();
  } catch {
    fail(502, 'search_data_missing', '联网搜索失败：上游的回答不是 JSON');
  }
}

/**
 * 在选址与发往上游之前，校验不依赖上游的搜索方言参数（如 query ≤ 128 字符、参数白名单、域名过滤冲突）。
 * 这样坏请求在进入上游选址与代理发送之前就能直接以 400 结算 Gas，不会把参数错混进上游失败里。
 */
export function validateSearchAsk(ask: SearchAsk): void {
  if (ask.model === 'deepseek-search') {
    DEEPSEEK_SEARCH.encode(ask);
    return;
  }
  OPENAI_SEARCH.encode(ask);
}

/**
 * 只留下这条方言认识的参数；不认识的当场拒，并在话里点出它属于另一条协议。
 *
 * 静默忽略是最坏的一种：调用方以为过滤生效了，拿到的是没过滤的一页。
 */
function onlyKnown(
  ask: SearchAsk,
  known: readonly string[],
  elsewhere: string,
): Record<string, unknown> {
  for (const key of Object.keys(ask.params)) {
    if (!known.includes(key)) {
      fail(
        400,
        'param_unsupported',
        `${ask.protocol} 这条搜索协议不认 ${key}：它认 ${known.join(' / ')}${elsewhere === '' ? '' : `（${elsewhere}）`}`,
      );
    }
  }
  return ask.params;
}

function optionalBoolean(params: Record<string, unknown>, field: string): boolean {
  const value = params[field];
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') fail(400, `${field}_invalid`, `${field} 必须是 true 或 false`);
  return value;
}

function boundedInteger(
  params: Record<string, unknown>,
  field: string,
  fallback: number,
  maximum: number,
): number {
  const value = params[field];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) {
    fail(400, `${field}_invalid`, `${field} 必须是 1 到 ${maximum} 之间的整数`);
  }
  return value;
}

/**
 * 域名过滤：只接受裸域名。
 *
 * 带协议、带路径、带空白的「域名」到了上游只会变成一句搜不到东西的查询，而调用方会以为
 * 自己过滤对了——所以这里直接拒。
 */
function optionalDomains(params: Record<string, unknown>, field: string): string[] | null {
  const value = params[field];
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length === 0) {
    fail(400, `${field}_invalid`, `${field} 必须是一个非空数组`);
  }
  return value.map((domain) => {
    const text = typeof domain === 'string' ? domain.trim() : '';
    if (text === '' || /[/\\]/.test(text) || /\s/.test(text)) {
      fail(400, `${field}_invalid`, `${field} 只能放裸域名，例如 example.com`);
    }
    return text;
  });
}

/** 域名过滤落进查询语法：允许多个是 OR，屏蔽的每一个都排除。 */
function withDomainOperators(
  query: string,
  allowed: string[] | null,
  blocked: string[] | null,
): string {
  if (allowed !== null) return `${query} ${allowed.map((domain) => `site:${domain}`).join(' OR ')}`;
  if (blocked !== null) return `${query} ${blocked.map((domain) => `-site:${domain}`).join(' ')}`;
  return query;
}

/**
 * 一条 `results[]` 折成一条 source：字段名用信封那一套（`date` 说成 `published_at`），
 * 空串与 null 不带。`url` 缺失的那条直接丢掉——它没法被引用。
 */
function sourceOf(item: unknown): SearchSource | null {
  const entry = recordOf(item);
  if (entry === null) return null;
  const url = typeof entry.url === 'string' ? entry.url.trim() : '';
  if (url === '') return null;
  const source: SearchSource = { url };
  for (const [field, output] of [
    ['title', 'title'],
    ['snippet', 'snippet'],
    ['summary', 'summary'],
    ['content', 'content'],
    ['date', 'published_at'],
    ['site_name', 'site_name'],
    ['authority', 'authority'],
    ['rerank_score', 'rerank_score'],
  ] as const) {
    const value = entry[field];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    source[output] = value;
  }
  return source;
}

/**
 * OpenAI 那条路的信封里有两种放来源的地方：
 *
 *   `data[].action.sources[]`  Responses 里的 `web_search_call` 调用项（OpenAI LB 走这条，
 *                              它给上游带上 `include: web_search_call.action.sources`）；
 *   顶层 `sources[]`            已经归一过的搜索服务。
 *
 * 两处都读，读到的合成一页：这是「同一条信封」的两个写法，不是两种契约。
 */
function collectOpenAiSources(body: Record<string, unknown> | null): SearchSource[] {
  if (body === null) return [];
  const collected: SearchSource[] = [];
  const push = (item: unknown) => {
    const source = sourceOf(item);
    if (source !== null) collected.push(source);
  };
  for (const item of arrayOf(body.data)) {
    const action = recordOf(recordOf(item)?.action);
    for (const source of arrayOf(action?.sources)) push(source);
  }
  for (const item of arrayOf(body.sources)) push(item);
  return collected;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
