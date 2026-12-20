import { selectableModels } from './model-catalog';
import type { ModelCatalog } from '../types';

/**
 * 著名 Agent 的 Norm API Key 接入配置生成与纯逻辑。
 *
 * 所有配置文本（JSON / TOML / YAML / Shell / curl）均由此处的纯函数生成，页面只负责渲染与交互，
 * 以便单测直接校验每种 Agent 在 macOS / Linux / Windows 下的产出语法、URL 拼接与密钥占位行为。
 */

export type AgentPlatform = 'macos' | 'linux' | 'windows';

export const AGENT_PLATFORMS: readonly AgentPlatform[] = ['macos', 'linux', 'windows'];

export type AgentId =
  | 'claude-code'
  | 'codex'
  | 'opencode'
  | 'openclaw'
  | 'cursor'
  | 'cline'
  | 'dsh'
  | 'direct-api';

export const AGENT_IDS: readonly AgentId[] = [
  'claude-code',
  'codex',
  'opencode',
  'openclaw',
  'cursor',
  'cline',
  'dsh',
  'direct-api',
];

export const KEY_PLACEHOLDER = 'sk-norm-YOUR_API_KEY';
export const FALLBACK_ORIGIN = 'https://norm.ntnl.io';
export const FALLBACK_MODELS: readonly string[] = ['claude-sonnet-4-20250514', 'gpt-4o-mini', 'deepseek-chat'];

export type AgentMeta = {
  id: AgentId;
  label: string;
  consumerName: string;
  dialectLabel: string;
  endpointPath: string;
  authHeader: string;
  baseUrl: (origin: string) => string;
  configPath: (platform: AgentPlatform) => string | null;
  defaultModel: string;
};

export const AGENT_META: Record<AgentId, AgentMeta> = {
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    consumerName: 'Claude Code',
    dialectLabel: 'Anthropic Messages',
    endpointPath: 'POST /v1/messages',
    authHeader: 'Authorization: Bearer / x-api-key',
    // Anthropic SDK 会自动追加 /v1/messages，这里故意不带 /v1 后缀。
    baseUrl: (origin) => normalizeOrigin(origin),
    configPath: (platform) =>
      platform === 'windows' ? '%USERPROFILE%\\.claude\\settings.json' : '~/.claude/settings.json',
    defaultModel: 'claude-sonnet-4-20250514',
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    consumerName: 'Codex',
    dialectLabel: 'OpenAI Responses',
    endpointPath: 'POST /v1/responses',
    authHeader: 'Authorization: Bearer',
    baseUrl: (origin) => `${normalizeOrigin(origin)}/v1`,
    configPath: (platform) =>
      platform === 'windows' ? '%USERPROFILE%\\.codex\\config.toml' : '~/.codex/config.toml',
    defaultModel: 'gpt-4o-mini',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    consumerName: 'OpenCode',
    dialectLabel: 'OpenAI Chat',
    endpointPath: 'POST /v1/chat/completions',
    authHeader: 'Authorization: Bearer',
    baseUrl: (origin) => `${normalizeOrigin(origin)}/v1`,
    configPath: (platform) =>
      platform === 'windows'
        ? '%USERPROFILE%\\.config\\opencode\\opencode.json'
        : '~/.config/opencode/opencode.json',
    defaultModel: 'gpt-4o-mini',
  },
  openclaw: {
    id: 'openclaw',
    label: 'OpenClaw',
    consumerName: 'OpenClaw',
    dialectLabel: 'OpenAI Responses',
    endpointPath: 'POST /v1/responses',
    authHeader: 'Authorization: Bearer',
    baseUrl: (origin) => `${normalizeOrigin(origin)}/v1`,
    configPath: (platform) =>
      platform === 'windows' ? '%USERPROFILE%\\.openclaw\\openclaw.json' : '~/.openclaw/openclaw.json',
    defaultModel: 'gpt-4o-mini',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor',
    consumerName: 'Cursor',
    dialectLabel: 'OpenAI Chat',
    endpointPath: 'POST /v1/chat/completions',
    authHeader: 'Authorization: Bearer',
    baseUrl: (origin) => `${normalizeOrigin(origin)}/v1`,
    configPath: () => null,
    defaultModel: 'gpt-4o-mini',
  },
  cline: {
    id: 'cline',
    label: 'Cline / Roo',
    consumerName: 'Cline',
    dialectLabel: 'OpenAI Chat',
    endpointPath: 'POST /v1/chat/completions',
    authHeader: 'Authorization: Bearer',
    baseUrl: (origin) => `${normalizeOrigin(origin)}/v1`,
    configPath: () => null,
    defaultModel: 'gpt-4o-mini',
  },
  dsh: {
    id: 'dsh',
    label: 'DSH',
    consumerName: 'DSH (DeepSeek Harness)',
    dialectLabel: 'OpenAI Responses',
    endpointPath: 'POST /v1/responses',
    authHeader: 'Authorization: Bearer',
    baseUrl: (origin) => `${normalizeOrigin(origin)}/v1`,
    configPath: (platform) =>
      platform === 'windows' ? '%USERPROFILE%\\.dsh\\settings.yaml' : '~/.dsh/settings.yaml',
    defaultModel: 'deepseek-chat',
  },
  'direct-api': {
    id: 'direct-api',
    label: 'Direct API',
    consumerName: 'Direct API',
    dialectLabel: '4 Native Dialects',
    endpointPath: '/v1/{chat/completions|responses|messages|models}',
    authHeader: 'Bearer / x-api-key / x-goog-api-key',
    baseUrl: (origin) => `${normalizeOrigin(origin)}/v1`,
    configPath: () => null,
    defaultModel: 'gpt-4o-mini',
  },
};

export function detectPlatform(userAgent: string): AgentPlatform {
  if (/Windows/i.test(userAgent)) return 'windows';
  if (/Linux/i.test(userAgent)) return 'linux';
  return 'macos';
}

export function normalizeOrigin(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/u, '');
  return trimmed || FALLBACK_ORIGIN;
}

export function resolveAgentId(raw: string | null | undefined): AgentId {
  return AGENT_IDS.includes(raw as AgentId) ? (raw as AgentId) : 'claude-code';
}

export function isNormApiKey(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith('sk-norm-') && trimmed.length > 'sk-norm-'.length && !/\s/u.test(trimmed);
}

export function effectiveApiKey(input: string): string {
  const trimmed = input.trim();
  return trimmed === '' ? KEY_PLACEHOLDER : trimmed;
}

/** 生成不撞名的专用消费者名：首选原名（如 `Codex`），重名则递增 `Codex 2`、`Codex 3`。 */
export function nextConsumerName(base: string, existingNames: readonly string[]): string {
  const taken = new Set(existingNames);
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${base} ${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 从模型目录筛出可对话模型（含未标注 kind 的通用模型），若全部无对话模型则退回全量可选清单。 */
export function pickChatModels(catalog: ModelCatalog | undefined): string[] {
  const all = selectableModels(catalog);
  const chat = all.filter((item) => item.kind === undefined || item.kind === 'chat').map((item) => item.id);
  return chat.length > 0 ? chat : all.map((item) => item.id);
}

/** 构造配置文件里的模型列表：当前选中模型置顶，其余补齐最多 `limit` 个，避免生成几百行冗余 JSON/YAML。 */
export function pickModelList(
  catalogModels: readonly string[],
  selectedModel: string,
  fallbackModel: string,
  limit = 6,
): string[] {
  const ordered: string[] = [];
  const add = (id: string) => {
    const trimmed = id.trim();
    if (trimmed && !ordered.includes(trimmed)) ordered.push(trimmed);
  };
  add(selectedModel);
  for (const id of catalogModels) {
    if (ordered.length >= limit) break;
    add(id);
  }
  if (ordered.length === 0) {
    add(fallbackModel);
    for (const id of FALLBACK_MODELS) {
      if (ordered.length >= Math.min(limit, 3)) break;
      add(id);
    }
  }
  return ordered;
}

function shellQuoteDouble(value: string): string {
  return value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"').replace(/\$/gu, '\\$').replace(/`/gu, '\\`');
}

function psQuoteDouble(value: string): string {
  return value.replace(/`/gu, '``').replace(/"/gu, '`"').replace(/\$/gu, '`$');
}

export function shellEnvBlock(
  platform: AgentPlatform,
  entries: ReadonlyArray<readonly [string, string]>,
  trailingCommand?: string,
): string {
  const lines = entries.map(([key, value]) =>
    platform === 'windows' ? `$env:${key} = "${psQuoteDouble(value)}"` : `export ${key}="${shellQuoteDouble(value)}"`,
  );
  if (trailingCommand) lines.push(trailingCommand);
  return lines.join('\n');
}

export function buildClaudeCodeSettings(origin: string, apiKey: string, model: string): string {
  const base = normalizeOrigin(origin);
  return JSON.stringify(
    {
      env: {
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_AUTH_TOKEN: apiKey,
        ANTHROPIC_MODEL: model,
      },
    },
    null,
    2,
  );
}

export function buildClaudeCodeShell(
  origin: string,
  apiKey: string,
  model: string,
  platform: AgentPlatform,
): string {
  return shellEnvBlock(
    platform,
    [
      ['ANTHROPIC_BASE_URL', normalizeOrigin(origin)],
      ['ANTHROPIC_AUTH_TOKEN', apiKey],
      ['ANTHROPIC_MODEL', model],
    ],
    'claude',
  );
}

export function buildClaudeCodeVerify(origin: string, apiKey: string, model: string): string {
  const base = normalizeOrigin(origin);
  const payload = JSON.stringify({
    model,
    max_tokens: 32,
    messages: [{ role: 'user', content: 'Reply with OK' }],
  });
  return [
    `curl ${base}/v1/messages \\`,
    `  -H "Authorization: Bearer ${apiKey}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '${payload}'`,
  ].join('\n');
}

export function buildCodexToml(origin: string, model: string): string {
  const base = normalizeOrigin(origin);
  return [
    `model_provider = "norm"`,
    `model = ${JSON.stringify(model)}`,
    ``,
    `[model_providers.norm]`,
    `name = "Norm"`,
    `base_url = ${JSON.stringify(`${base}/v1`)}`,
    `wire_api = "responses"`,
    `env_key = "NORM_API_KEY"`,
  ].join('\n');
}

export function buildCodexEnv(apiKey: string, platform: AgentPlatform): string {
  return shellEnvBlock(platform, [['NORM_API_KEY', apiKey]]);
}

export function buildOpenCodeConfig(
  origin: string,
  apiKey: string,
  model: string,
  models: readonly string[],
): string {
  const base = normalizeOrigin(origin);
  const modelMap = Object.fromEntries(models.map((id) => [id, { name: id }]));
  return JSON.stringify(
    {
      $schema: 'https://opencode.ai/config.json',
      model: `norm/${model}`,
      provider: {
        norm: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Norm',
          options: {
            baseURL: `${base}/v1`,
            apiKey,
          },
          models: modelMap,
        },
      },
    },
    null,
    2,
  );
}

export function buildOpenClawConfig(origin: string, model: string, models: readonly string[]): string {
  const base = normalizeOrigin(origin);
  return JSON.stringify(
    {
      agents: {
        defaults: {
          model: {
            primary: `norm/${model}`,
          },
        },
      },
      models: {
        mode: 'merge',
        providers: {
          norm: {
            baseUrl: `${base}/v1`,
            apiKey: '${NORM_API_KEY}',
            api: 'openai-responses',
            models: models.map((id) => ({ id, name: id })),
          },
        },
      },
    },
    null,
    2,
  );
}

export function buildOpenClawEnv(apiKey: string, platform: AgentPlatform): string {
  return shellEnvBlock(platform, [['NORM_API_KEY', apiKey]]);
}

export function buildDshSettingsYaml(origin: string, models: readonly string[]): string {
  const base = normalizeOrigin(origin);
  const modelLines = models.flatMap((id) => [
    `        - id: ${JSON.stringify(id)}`,
    `          name: ${JSON.stringify(id)}`,
  ]);
  return [
    `llm-pi-ai:`,
    `  providers:`,
    `    norm:`,
    `      displayName: "Norm"`,
    `      apiKeyEnv: "NORM_API_KEY"`,
    `      api: "openai-responses"`,
    `      baseURL: ${JSON.stringify(`${base}/v1`)}`,
    `      models:`,
    ...modelLines,
  ].join('\n');
}

export function buildDshCredentialsYaml(apiKey: string): string {
  return `NORM_API_KEY: ${JSON.stringify(apiKey)}`;
}

export type DirectApiSnippets = {
  models: string;
  selfCheck: string;
  openaiChat: string;
  openaiResponses: string;
  anthropicMessages: string;
  googleGemini: string;
};

export function buildDirectApiSnippets(origin: string, apiKey: string, model: string): DirectApiSnippets {
  const base = normalizeOrigin(origin);
  const chatPayload = JSON.stringify({
    model,
    messages: [{ role: 'user', content: 'Hello from Norm' }],
  });
  const responsesPayload = JSON.stringify({
    model,
    input: 'Hello from Norm',
  });
  const anthropicPayload = JSON.stringify({
    model,
    max_tokens: 128,
    messages: [{ role: 'user', content: 'Hello from Norm' }],
  });
  const geminiPayload = JSON.stringify({
    contents: [{ role: 'user', parts: [{ text: 'Hello from Norm' }] }],
  });

  return {
    models: [`curl ${base}/v1/models \\`, `  -H "Authorization: Bearer ${apiKey}"`].join('\n'),
    selfCheck: [`curl ${base}/v1/consumer \\`, `  -H "Authorization: Bearer ${apiKey}"`].join('\n'),
    openaiChat: [
      `curl ${base}/v1/chat/completions \\`,
      `  -H "Authorization: Bearer ${apiKey}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '${chatPayload}'`,
    ].join('\n'),
    openaiResponses: [
      `curl ${base}/v1/responses \\`,
      `  -H "Authorization: Bearer ${apiKey}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '${responsesPayload}'`,
    ].join('\n'),
    anthropicMessages: [
      `curl ${base}/v1/messages \\`,
      `  -H "x-api-key: ${apiKey}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '${anthropicPayload}'`,
    ].join('\n'),
    googleGemini: [
      `curl "${base}/v1/models/${encodeURIComponent(model)}:generateContent" \\`,
      `  -H "x-goog-api-key: ${apiKey}" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '${geminiPayload}'`,
    ].join('\n'),
  };
}
