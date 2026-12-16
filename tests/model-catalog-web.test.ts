import { describe, expect, it } from 'vitest';

import {
  ALL,
  EMPTY_CATALOG_FILTERS,
  KIND_NONE,
  MODALITY_NONE,
  catalogFacets,
  catalogProviders,
  catalogProviderCount,
  catalogVendorCount,
  filterCatalog,
  filtered,
  groupCatalog,
  modalityKey,
  selectableModels,
} from '../web/src/lib/model-catalog';
import type { ProviderView } from '../web/src/lib/model-catalog';
import type { CatalogModel, ModelCatalog } from '../web/src/types';

/** 一条上游：筛选只看标签与协议，其余字段给个最小形状。 */
function provider(id: string, label: string, protocol: ProviderView['protocol'] = 'openai-chat'): ProviderView {
  return {
    id,
    label,
    host: 'example.test',
    protocol,
    scope: 'private',
    enabled: 1,
    count: 1,
    models_fetched_at: 0,
    mine: true,
    trusted: true,
  };
}

function model(id: string, providers: string[], input?: string[], output?: string[]): CatalogModel {
  return {
    id,
    vendor: 'unknown',
    providers,
    official: null,
    billing: null,
    facts: null,
    modalities:
      input === undefined ? null : { input, output: output ?? ['text'], declared: providers.length },
  };
}

const providers = new Map([
  ['p-openai', provider('p-openai', 'OpenAI 直连')],
  ['p-pool', provider('p-pool', '公共池', 'anthropic-messages')],
]);

const models: CatalogModel[] = [
  { ...model('gpt-4o-mini', ['p-openai'], ['text'], ['text']), vendor: 'openai', kind: 'chat' },
  { ...model('gpt-4o', ['p-openai', 'p-pool'], ['text', 'image'], ['text']), vendor: 'openai', kind: 'chat' },
  { ...model('claude-3-5-sonnet', ['p-pool'], ['text'], ['text']), vendor: 'anthropic', kind: 'chat' },
  { ...model('text-embedding-3-small', ['p-openai'], ['text'], []), vendor: 'openai', kind: 'embedding' },
  { ...model('mystery', ['p-openai']), vendor: 'unknown', kind: null },
];

const filter = (overrides: Partial<typeof EMPTY_CATALOG_FILTERS>) =>
  filterCatalog(models, { ...EMPTY_CATALOG_FILTERS, ...overrides }, providers);

describe('modalityKey', () => {
  it('按固定次序拼，认不得的跟在后面', () => {
    expect(modalityKey(['image', 'text'])).toBe('text+image');
    expect(modalityKey(['audio', 'text'])).toBe('text+audio');
    expect(modalityKey(['text', 'file', 'image'])).toBe('text+image+file');
    expect(modalityKey(['zebra', 'text'])).toBe('text+zebra');
  });

  it('没声明与空数组都是「未声明」，不是「文本」', () => {
    expect(modalityKey(undefined)).toBe(MODALITY_NONE);
    expect(modalityKey([])).toBe(MODALITY_NONE);
  });
});

describe('filterCatalog', () => {
  it('默认不过滤，保持后端顺序', () => {
    expect(filter({}).map((row) => row.id)).toEqual(models.map((row) => row.id));
  });

  it('搜索同时命中模型名与上游标签，大小写不敏感', () => {
    expect(filter({ search: 'CLAUDE' }).map((row) => row.id)).toEqual(['claude-3-5-sonnet']);
    expect(filter({ search: '公共池' }).map((row) => row.id)).toEqual(['gpt-4o', 'claude-3-5-sonnet']);
    expect(filter({ search: '  ' }).length).toBe(models.length);
  });

  it('按上游、协议、厂商筛', () => {
    expect(filter({ provider: 'p-pool' }).map((row) => row.id)).toEqual(['gpt-4o', 'claude-3-5-sonnet']);
    expect(filter({ protocol: 'anthropic-messages' }).map((row) => row.id)).toEqual([
      'gpt-4o',
      'claude-3-5-sonnet',
    ]);
    expect(filter({ vendor: 'openai' }).map((row) => row.id)).toEqual(['gpt-4o-mini', 'gpt-4o', 'text-embedding-3-small']);
    expect(filter({ kind: 'embedding' }).map((row) => row.id)).toEqual(['text-embedding-3-small']);
    expect(filter({ kind: KIND_NONE }).map((row) => row.id)).toEqual(['mystery']);
  });

  // 整套比：`text+image` 的行不会因为「也能读文本」混进 `text` 那一档。
  it('模态按整套比，未声明自成一档', () => {
    expect(filter({ input: 'text' }).map((row) => row.id)).toEqual(['gpt-4o-mini', 'claude-3-5-sonnet', 'text-embedding-3-small']);
    expect(filter({ input: 'text+image' }).map((row) => row.id)).toEqual(['gpt-4o']);
    expect(filter({ input: MODALITY_NONE }).map((row) => row.id)).toEqual(['mystery']);
    expect(filter({ output: 'text' }).map((row) => row.id)).toEqual([
      'gpt-4o-mini',
      'gpt-4o',
      'claude-3-5-sonnet',
    ]);
    expect(filter({ output: MODALITY_NONE }).map((row) => row.id)).toEqual(['text-embedding-3-small', 'mystery']);
  });

  it('多轴同时生效', () => {
    expect(filter({ vendor: 'openai', input: 'text+image' }).map((row) => row.id)).toEqual(['gpt-4o']);
    expect(filter({ vendor: 'anthropic', protocol: 'openai-chat' })).toEqual([]);
  });
});

describe('groupCatalog', () => {
  it('按厂商分组，未知排最后', () => {
    const groups = groupCatalog(models, 'vendor');
    expect(groups.map((group) => group.key)).toEqual(['anthropic', 'openai', 'unknown']);
    expect(groups.find((group) => group.key === 'openai')?.models.map((row) => row.id)).toEqual([
      'gpt-4o-mini',
      'gpt-4o',
      'text-embedding-3-small',
    ]);
  });

  it('按模型类型分组：chat 在前、embedding 独立、未分类最末', () => {
    const groups = groupCatalog(models, 'kind');
    expect(groups.map((group) => group.key)).toEqual(['chat', 'embedding', KIND_NONE]);
  });

  it('按输入模态分组：窄的在前，未声明最末', () => {
    const groups = groupCatalog(models, 'input');
    expect(groups.map((group) => group.key)).toEqual(['text', 'text+image', MODALITY_NONE]);
  });

  it('按输出模态分组', () => {
    const groups = groupCatalog(models, 'output');
    expect(groups.map((group) => group.key)).toEqual(['text', MODALITY_NONE]);
  });
});

describe('catalogFacets', () => {
  it('只列数据里出现过的取值，并排好序', () => {
    expect(catalogFacets(models)).toEqual({
      kinds: ['chat', 'embedding', KIND_NONE],
      vendors: ['anthropic', 'openai', 'unknown'],
      inputs: ['text', 'text+image', MODALITY_NONE],
      outputs: ['text', MODALITY_NONE],
    });
  });
});

describe('计数与筛选态', () => {
  it('去重后数上游与厂商', () => {
    expect(catalogProviderCount(models)).toBe(2);
    expect(catalogProviderCount([])).toBe(0);
    expect(catalogVendorCount(models)).toBe(3);
  });

  it('有没有筛选生效', () => {
    expect(filtered(EMPTY_CATALOG_FILTERS)).toBe(false);
    expect(filtered({ ...EMPTY_CATALOG_FILTERS, search: '  ' })).toBe(false);
    expect(filtered({ ...EMPTY_CATALOG_FILTERS, vendor: ALL })).toBe(false);
    expect(filtered({ ...EMPTY_CATALOG_FILTERS, input: MODALITY_NONE })).toBe(true);
  });

  it('catalogProviders 仅对自有上游合并 mine.label，他人与公共池 label 恒为 null', () => {
    const views = catalogProviders({
      fetched_at: 1,
      site: {
        providers: [
          {
            id: 'p_own',
            base_url: 'https://own.example/v1',
            host: 'own.example',
            protocol: 'openai-chat',
            scope: 'private',
            count: 1,
            public_models: 1,
            models_fetched_at: 0,
          },
          {
            id: 'p_other',
            base_url: 'https://other.example/v1',
            host: 'other.example',
            protocol: 'openai-chat',
            scope: 'private',
            count: 1,
            public_models: 1,
            models_fetched_at: 0,
          },
        ],
        models: [],
      },
      mine: {
        providers: [
          {
            id: 'p_own',
            label: '我的私密备注',
            base_url: 'https://own.example/v1',
            host: 'own.example',
            protocol: 'openai-chat',
            scope: 'private',
            enabled: 1,
            count: 1,
            public_models: 1,
            models_fetched_at: 0,
          },
        ],
        models: [],
        trusted_hosts: [],
        buy_limits: [],
      },
    });
    const byId = new Map(views.map((v) => [v.id, v]));
    expect(byId.get('p_own')).toMatchObject({ mine: true, label: '我的私密备注' });
    expect(byId.get('p_other')).toMatchObject({ mine: false, label: null });
  });
});

describe('selectableModels：模型列表 = 自有 + 已信任市场提供方', () => {
  const bareModel = (id: string, providers: string[]): CatalogModel => ({
    id,
    vendor: 'unknown',
    providers,
    official: null,
    billing: null,
    facts: null,
    modalities: null,
  });

  const catalog: ModelCatalog = {
    fetched_at: 0,
    site: {
      providers: [
        {
          id: 'trusted-market',
          base_url: 'https://trusted.example/v1',
          host: 'trusted.example',
          protocol: 'openai-chat',
          scope: 'private',
          count: 1,
          public_models: 1,
          models_fetched_at: 1,
        },
        {
          id: 'untrusted-market',
          base_url: 'https://untrusted.example/v1',
          host: 'untrusted.example',
          protocol: 'openai-chat',
          scope: 'pool',
          count: 1,
          public_models: 0,
          models_fetched_at: 1,
        },
      ],
      models: [
        bareModel('shared', ['untrusted-market', 'trusted-market']),
        bareModel('untrusted-only', ['untrusted-market']),
      ],
    },
    mine: {
      providers: [
        {
          id: 'mine',
          base_url: 'https://mine.example/v1',
          host: 'mine.example',
          protocol: 'openai-chat',
          scope: 'private',
          count: 1,
          public_models: 0,
          models_fetched_at: 1,
          label: null,
          enabled: 1,
        },
        {
          id: 'mine-off',
          base_url: 'https://off.example/v1',
          host: 'off.example',
          protocol: 'openai-chat',
          scope: 'private',
          count: 1,
          public_models: 0,
          models_fetched_at: 1,
          label: null,
          enabled: 0,
        },
      ],
      models: [bareModel('own', ['mine']), bareModel('own-off', ['mine-off'])],
      trusted_hosts: ['trusted.example'],
    },
  };

  it('只留自有启用中的上游与主机已信任的市场提供方（同名有一条满足即可）', () => {
    expect(selectableModels(catalog).map((model) => model.id)).toEqual(['own', 'shared']);
  });

  it('目录还没回来时是空清单', () => {
    expect(selectableModels(undefined)).toEqual([]);
  });
});
