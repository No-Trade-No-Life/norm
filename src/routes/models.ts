import { Hono, type Context } from 'hono';
import type { Env } from '../env';
import type { Principal } from '../auth';
import { hostOf } from '../base-urls';
import { fail } from '../http';
import { randomToken } from '../ids';
import { declaredModelsFor, matchesModelKind, MODEL_LIST_KINDS, parseModalitiesText, parseModelListKind, unionModels } from '../models';
import { catalogProviders, listModelsOfProviders, type ProviderModelRow, type ProviderRow } from '../store';
import { listConsumerModels } from '../consumers';
import { type ModelInfo } from '../protocols';

type ModelsContext = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

/**
 * 模型清单：`GET /v1/models` 与 `GET /v1/models/:model`。
 *
 * 这是转发面的一部分（只认消费者密钥），但它**不联网**：清单只有一个来源
 * ——`provider_models`。上游的 `GET /models` 只在人按下「拉取」时问一次
 * （`POST /api/v1/providers/:id/models/probe`），勾中的那几个再落进那张表；人也可以
 * 在模型弹窗里逐条增删。所以这里既不进上游、也不解密钥，没有超时，也没有「某条上游答不上」
 * 这回事：读到的就是这张表此刻的内容。列清单本来就不扣费，也不写 `requests`。
 *
 * 出口只有一种方言：OpenAI 的 `/models`。四种上游的清单形状互不相干，统一在这里
 * 归一成 `{object:"list", data:[{id, object:"model", …}]}`——各家 SDK 里只有它
 * 是通用形状（`/v1/messages` 那种入口天生没有列模型的方法）。
 *
 * 清单回答的是「这个账户现在能调什么」，全站统一一条规则：模型列表 = 自有上游 +
 * 已经信任的市场提供方。市场提供方指公共池里的上游，以及公开上架了型号且主机名命中
 * 当前账户信任白名单的别家上游；自有与公共池读整张表，别家只露公开上架的那几行
 * （公开是逐型号的承诺）。同名的合成一行（`unionModels`）。
 *
 * 还有些型号根本问不出来，只能由协议声明：图像工具方言与音频原生方言的型号表写在
 * 代码里（见 `declaredModelsFor`）。它们属于自有与公共池提供方启用的那些协议，按这份
 * 清单的来源一并报出；否则下游网关永远发现不了图片型号，图像入口也就永远选不中
 * 真正的那条上游。
 */
export const modelRoutes = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

modelRoutes.get('/', async (c: ModelsContext) => {
  const rawKind = c.req.query('kind')?.trim() ?? '';
  const kind = rawKind === '' ? null : parseModelListKind(rawKind);
  if (rawKind !== '' && kind === null) {
    fail(400, 'invalid_model_kind', `不支持的模型筛选类型 kind=${rawKind}，可选值：${MODEL_LIST_KINDS.join(', ')}`);
  }
  const principal = c.get('principal');
  const address = principal.address;
  const startedAt = Date.now();
  // 钥匙的上游范围同样约束清单：禁自有就不报自有来源的型号，禁市场就不报池子/市场来源的型号。
  const providers = await catalogProviders(c.env, address, {
    allowOwnProviders: principal.allowOwnProviders,
    allowMarket: principal.allowMarket,
  });
  const rows = await listModelsOfProviders(
    c.env,
    providers.map((provider) => provider.id),
  );
  // 型号白名单：`allowlist` 时只报白名单里的型号（纯读，一次取完再按集合过滤）；`all` 时 0 查询。
  const allowed =
    principal.modelsMode === 'allowlist'
      ? new Set(await listConsumerModels(c.env, principal.consumerId))
      : null;

  const items: ModelInfo[] = [];
  const hosts: string[] = [];
  for (const provider of providers) {
    const list = visibleRows(provider, rows.get(provider.id) ?? [], address);
    const declared = declaredModelsOf(provider, address);
    if (list.length === 0 && declared.length === 0) continue;
    hosts.push(hostOf(provider.base_url));
    for (const row of list) items.push(modelInfoOf(row));
    items.push(...declared);
  }

  const merged = unionModels(items);
  const allowedItems = allowed === null ? merged : merged.filter((item) => allowed.has(item.id));
  const visible = kind === null ? allowedItems : allowedItems.filter((item) => matchesModelKind(item, kind));

  return c.json({
    object: 'list',
    data: visible.map((item) => modelShape(item)),
    norm: zeroReceipt({
      startedAt,
      hosts,
      pool: providers.every((provider) => provider.address !== address),
    }),
  });
});

/** 模型名里可能带斜杠（`meta-llama/Llama-3`），所以这里不能用单段参数。 */
modelRoutes.get('/:model{.+}', async (c: ModelsContext) => {
  const wanted = decodeURIComponent(c.req.param('model') ?? '');
  const principal = c.get('principal');
  const address = principal.address;
  const startedAt = Date.now();
  // 型号白名单先判：不在白名单里就是 403（而不是 404），因为这把钥匙确实不许用它。
  if (principal.modelsMode === 'allowlist') {
    const allowed = await listConsumerModels(c.env, principal.consumerId);
    if (!allowed.includes(wanted)) {
      fail(
        403,
        'model_not_allowed',
        `消费者密钥「${principal.consumerName}」的型号白名单里没有 ${wanted}：到「下游消费者」页把它加进白名单，或把 models_mode 改回 all`,
      );
    }
  }
  const providers = await catalogProviders(c.env, address, {
    allowOwnProviders: principal.allowOwnProviders,
    allowMarket: principal.allowMarket,
  });
  const rows = await listModelsOfProviders(
    c.env,
    providers.map((provider) => provider.id),
  );

  for (const provider of providers) {
    const list = visibleRows(provider, rows.get(provider.id) ?? [], address);
    const row = list.find((entry) => entry.model === wanted);
    const found =
      row === undefined ? declaredModelsOf(provider, address).find((item) => item.id === wanted) : modelInfoOf(row);
    if (found === undefined) continue;
    return c.json({
      ...modelShape(found),
      norm: zeroReceipt({
        startedAt,
        hosts: [hostOf(provider.base_url)],
        pool: provider.address !== address,
      }),
    });
  }
  fail(404, 'model_not_found', `没有上游提供 ${wanted}：GET /v1/models 看全部`);
});

/** 对外可见的清单行：自有与公共池读整张表，别家只读公开上架的那几行。 */
function visibleRows(
  provider: ProviderRow,
  rows: readonly ProviderModelRow[],
  address: string,
): readonly ProviderModelRow[] {
  if (provider.address === address || provider.scope === 'pool') return rows;
  return rows.filter((row) => row.is_public === 1);
}

/** 协议声明的型号属于自有与公共池提供方；别家只承诺公开上架的那几行，不补声明型号。 */
function declaredModelsOf(provider: ProviderRow, address: string): ModelInfo[] {
  if (provider.address !== address && provider.scope !== 'pool') return [];
  return declaredModelsFor(provider.protocol);
}

/** 一行表记录在出口方言里的形状：名字 + 模态（有就说，没有就不编）。 */
function modelInfoOf(row: ProviderModelRow): ModelInfo {
  const modalities = parseModalitiesText(row.modalities);
  return modalities === undefined ? { id: row.model } : { id: row.model, modalities };
}

/** 一个模型在出口方言里的形状。`created` / `owned_by` 不是每家都给，缺了就不编。 */
function modelShape(item: ModelInfo): Record<string, unknown> {
  return {
    id: item.id,
    object: 'model',
    ...(item.created === undefined ? {} : { created: item.created }),
    ...(item.owned_by === undefined ? {} : { owned_by: item.owned_by }),
  };
}

/**
 * 一张全是 0 的账单：没有 Gas（没打出去一次生成）、没有 token、也没去读余额。
 *
 * `host` 只在整份清单来自一条上游时给一个名字；并了几条上游的答案时它留空，
 * 由 `hosts` 说清这几行分别来自哪几条——这里编一个「那一条」只会在对账时对不上。
 */
function zeroReceipt({
  startedAt,
  hosts,
  pool,
}: {
  startedAt: number;
  hosts: string[];
  pool: boolean;
}): Record<string, unknown> {
  return {
    request_id: `req_${randomToken(12)}`,
    fee_nanos: 0,
    gas_fee_nanos: 0,
    gas_billed_nanos: 0,
    token_nanos: 0,
    token_billed_nanos: 0,
    input_tokens: 0,
    cached_tokens: 0,
    output_tokens: 0,
    unbilled_nanos: 0,
    balance_nanos: null,
    latency_ms: Date.now() - startedAt,
    host: hosts.length === 1 ? hosts[0] : '',
    hosts,
    pool,
  };
}

