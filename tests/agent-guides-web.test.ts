import { describe, expect, it, vi } from 'vitest';

import {
  isAbortError,
  isWritableAgent,
  mergeClaudeCodeSettings,
  mergeCodexConfigToml,
  mergeDshCredentialsYaml,
  mergeDshSettingsYaml,
  mergeOpenClawConfig,
  mergeOpenCodeConfig,
  supportsDirectoryPicker,
  writeAgentConfigToDirectory,
  type ConfigDirectoryHandle,
  type WritableConfigFileHandle,
} from '../web/src/lib/agent-config-writer';
import {
  AGENT_IDS,
  AGENT_META,
  KEY_PLACEHOLDER,
  buildClaudeCodeSettings,
  buildClaudeCodeShell,
  buildClaudeCodeVerify,
  buildCodexToml,
  buildDirectApiSnippets,
  buildDshCredentialsYaml,
  buildDshSettingsYaml,
  buildOpenClawConfig,
  buildOpenCodeConfig,
  detectPlatform,
  effectiveApiKey,
  isNormApiKey,
  nextConsumerName,
  normalizeOrigin,
  pickChatModels,
  pickModelList,
  resolveAgentId,
  shellEnvBlock,
} from '../web/src/lib/agent-guides';
import type { ModelCatalog } from '../web/src/types';

function createMemoryDirectory(initial: Record<string, string>, name = '.config'): {
  dir: ConfigDirectoryHandle;
  files: Map<string, string>;
} {
  const files = new Map<string, string>(Object.entries(initial));
  const dir: ConfigDirectoryHandle = {
    name,
    async getFileHandle(fileName: string, options?: { create?: boolean }): Promise<WritableConfigFileHandle> {
      if (!files.has(fileName) && !options?.create) {
        const err = new Error(`File not found: ${fileName}`);
        err.name = 'NotFoundError';
        throw err;
      }
      if (!files.has(fileName) && options?.create) {
        files.set(fileName, '');
      }
      return {
        async getFile() {
          return {
            async text() {
              return files.get(fileName) ?? '';
            },
          };
        },
        async createWritable() {
          let buf = '';
          return {
            async write(data: string) {
              buf += data;
            },
            async close() {
              files.set(fileName, buf);
            },
          };
        },
      };
    },
  };
  return { dir, files };
}

describe('agent-guides', () => {
  it('normalizes origin and resolves agent ids safely', () => {
    expect(normalizeOrigin('https://norm.ntnl.io///')).toBe('https://norm.ntnl.io');
    expect(normalizeOrigin('   ')).toBe('https://norm.ntnl.io');
    expect(resolveAgentId('codex')).toBe('codex');
    expect(resolveAgentId('unknown-agent')).toBe('claude-code');
    expect(resolveAgentId(null)).toBe('claude-code');
    expect(AGENT_IDS).toHaveLength(8);
  });

  it('detects platform and validates norm api key prefixes', () => {
    expect(detectPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('macos');
    expect(detectPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
    expect(detectPlatform('Mozilla/5.0 (X11; Linux x86_64)')).toBe('linux');

    expect(isNormApiKey('sk-norm-abc123')).toBe(true);
    expect(isNormApiKey('sk-norm-')).toBe(false);
    expect(isNormApiKey('sk-proj-abc123')).toBe(false);
    expect(isNormApiKey('sk-norm-with space')).toBe(false);

    expect(effectiveApiKey('')).toBe(KEY_PLACEHOLDER);
    expect(effectiveApiKey('  sk-norm-live  ')).toBe('sk-norm-live');
  });

  it('allocates non-colliding consumer names', () => {
    expect(nextConsumerName('Codex', [])).toBe('Codex');
    expect(nextConsumerName('Codex', ['Codex'])).toBe('Codex 2');
    expect(nextConsumerName('Codex', ['Codex', 'Codex 2', 'Claude Code'])).toBe('Codex 3');
  });

  it('prefers chat models from catalog and orders selected model first', () => {
    const catalog = {
      site: {
        providers: [
          { id: 'p1', host: 'api.openai.com', protocol: 'openai-responses', scope: 'pool', count: 2, models_fetched_at: 1 },
        ],
        models: [
          { id: 'gpt-4o', vendor: 'openai', kind: 'chat', providers: ['p1'], modalities: null },
          { id: 'whisper-1', vendor: 'openai', kind: 'audio', providers: ['p1'], modalities: null },
        ],
      },
      mine: {
        trusted_hosts: ['api.openai.com'],
        providers: [
          { id: 'p2', label: 'my-anthropic', host: 'api.anthropic.com', protocol: 'anthropic-messages', scope: 'private', enabled: 1, count: 1, models_fetched_at: 1 },
        ],
        models: [
          { id: 'claude-sonnet-4-20250514', vendor: 'anthropic', kind: 'chat', providers: ['p2'], modalities: null },
          { id: 'gpt-image-1', vendor: 'openai', kind: 'image', providers: ['p2'], modalities: null },
        ],
      },
    } as unknown as ModelCatalog;

    expect(pickChatModels(catalog)).toEqual(['claude-sonnet-4-20250514', 'gpt-4o']);
    const many = Array.from({ length: 25 }, (_, index) => `model-${index + 1}`);
    expect(pickModelList(many, 'model-10', 'gpt-4o-mini')).toEqual([
      'model-10',
      ...many.filter((id) => id !== 'model-10'),
    ]);
    expect(pickModelList(['claude-sonnet-4-20250514', 'gpt-4o'], 'custom-model', 'gpt-4o-mini', 2)).toEqual([
      'custom-model',
      'claude-sonnet-4-20250514',
    ]);
    expect(pickModelList([], '', 'deepseek-chat', 3)).toEqual([
      'deepseek-chat',
      'claude-sonnet-4-20250514',
      'gpt-4o-mini',
    ]);
  });

  it('formats shell env blocks cleanly for POSIX and PowerShell', () => {
    const posix = shellEnvBlock('macos', [['ANTHROPIC_AUTH_TOKEN', 'sk-norm-a"b$c']], 'claude');
    expect(posix).toBe('export ANTHROPIC_AUTH_TOKEN="sk-norm-a\\"b\\$c"\nclaude');

    const ps = shellEnvBlock('windows', [['ANTHROPIC_AUTH_TOKEN', 'sk-norm-a"b$c']], 'claude');
    expect(ps).toBe('$env:ANTHROPIC_AUTH_TOKEN = "sk-norm-a`"b`$c"\nclaude');
  });

  it('prioritizes OpenAI Responses across Codex, OpenCode, OpenClaw, and DSH', () => {
    expect(AGENT_META.codex.endpointPath).toBe('POST /v1/responses');
    expect(AGENT_META.opencode.endpointPath).toBe('POST /v1/responses');
    expect(AGENT_META.opencode.dialectLabel).toBe('OpenAI Responses');
    expect(AGENT_META.openclaw.endpointPath).toBe('POST /v1/responses');
    expect(AGENT_META.dsh.endpointPath).toBe('POST /v1/responses');
    expect(AGENT_META['claude-code'].endpointPath).toBe('POST /v1/messages');
    expect(AGENT_META.cline.endpointPath).toBe('POST /v1/messages');
  });

  it('builds Claude Code config without trailing /v1 on ANTHROPIC_BASE_URL', () => {
    const raw = buildClaudeCodeSettings('https://norm.ntnl.io/', 'sk-norm-key', 'claude-sonnet-4-20250514');
    const parsed = JSON.parse(raw) as { env: Record<string, string> };
    expect(parsed.env).toEqual({
      ANTHROPIC_BASE_URL: 'https://norm.ntnl.io',
      ANTHROPIC_AUTH_TOKEN: 'sk-norm-key',
      ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
    });
    expect(AGENT_META['claude-code'].baseUrl('https://norm.ntnl.io/')).toBe('https://norm.ntnl.io');
    expect(buildClaudeCodeShell('https://norm.ntnl.io', 'sk-norm-key', 'claude-sonnet-4-20250514', 'linux')).toContain(
      'export ANTHROPIC_BASE_URL="https://norm.ntnl.io"',
    );
    expect(buildClaudeCodeVerify('https://norm.ntnl.io', 'sk-norm-key', 'claude-sonnet-4-20250514')).toContain(
      'https://norm.ntnl.io/v1/messages',
    );
  });

  it('builds Codex TOML with wire_api = responses and inline bearer token', () => {
    const toml = buildCodexToml('https://norm.ntnl.io/', 'sk-norm-codex', 'gpt-5');
    expect(toml).toContain('model_provider = "norm"');
    expect(toml).toContain('model = "gpt-5"');
    expect(toml).toContain('base_url = "https://norm.ntnl.io/v1"');
    expect(toml).toContain('wire_api = "responses"');
    expect(toml).toContain('experimental_bearer_token = "sk-norm-codex"');
  });

  it('builds OpenCode JSON using @ai-sdk/openai for OpenAI Responses', () => {
    const raw = buildOpenCodeConfig('https://norm.ntnl.io', 'sk-norm-oc', 'gpt-5', ['gpt-5', 'deepseek-chat']);
    const parsed = JSON.parse(raw) as {
      model: string;
      provider: { norm: { npm: string; options: { baseURL: string; apiKey: string }; models: Record<string, unknown> } };
    };
    expect(parsed.model).toBe('norm/gpt-5');
    expect(parsed.provider.norm.npm).toBe('@ai-sdk/openai');
    expect(parsed.provider.norm.options.baseURL).toBe('https://norm.ntnl.io/v1');
    expect(parsed.provider.norm.options.apiKey).toBe('sk-norm-oc');
    expect(Object.keys(parsed.provider.norm.models)).toEqual(['gpt-5', 'deepseek-chat']);
  });

  it('builds OpenClaw JSON with openai-responses and inline apiKey', () => {
    const raw = buildOpenClawConfig('https://norm.ntnl.io', 'sk-norm-claw', 'gpt-5', ['gpt-5', 'claude-sonnet-4-20250514']);
    const parsed = JSON.parse(raw) as {
      agents: { defaults: { model: { primary: string } } };
      models: { mode: string; providers: { norm: { api: string; baseUrl: string; apiKey: string; models: Array<{ id: string }> } } };
    };
    expect(parsed.agents.defaults.model.primary).toBe('norm/gpt-5');
    expect(parsed.models.mode).toBe('merge');
    expect(parsed.models.providers.norm.api).toBe('openai-responses');
    expect(parsed.models.providers.norm.baseUrl).toBe('https://norm.ntnl.io/v1');
    expect(parsed.models.providers.norm.apiKey).toBe('sk-norm-claw');
    expect(parsed.models.providers.norm.models.map((m) => m.id)).toEqual(['gpt-5', 'claude-sonnet-4-20250514']);
  });

  it('builds DSH YAML files using openai-responses', () => {
    const settings = buildDshSettingsYaml('https://norm.ntnl.io', ['deepseek-chat', 'gpt-5']);
    expect(settings).toContain('api: "openai-responses"');
    expect(settings).toContain('baseURL: "https://norm.ntnl.io/v1"');
    expect(settings).toContain('- id: "deepseek-chat"');
    expect(buildDshCredentialsYaml('sk-norm-dsh')).toBe('NORM_API_KEY: "sk-norm-dsh"');
  });

  it('builds Direct API curl snippets with Responses first and Chat as legacy', () => {
    const snippets = buildDirectApiSnippets('https://norm.ntnl.io', 'sk-norm-api', 'gemini-2.5-flash');
    expect(snippets.models).toContain('https://norm.ntnl.io/v1/models');
    expect(snippets.selfCheck).toContain('https://norm.ntnl.io/v1/consumer');
    expect(snippets.openaiResponses).toContain('https://norm.ntnl.io/v1/responses');
    expect(snippets.anthropicMessages).toContain('-H "x-api-key: sk-norm-api"');
    expect(snippets.googleGemini).toContain('/v1/models/gemini-2.5-flash:generateContent');
    expect(snippets.openaiChat).toContain('https://norm.ntnl.io/v1/chat/completions');
  });
});

describe('agent-config-writer', () => {
  it('detects writable agents, browser support, and abort errors', () => {
    expect(isWritableAgent('claude-code')).toBe(true);
    expect(isWritableAgent('codex')).toBe(true);
    expect(isWritableAgent('opencode')).toBe(true);
    expect(isWritableAgent('openclaw')).toBe(true);
    expect(isWritableAgent('dsh')).toBe(true);
    expect(isWritableAgent('cursor')).toBe(false);
    expect(isWritableAgent('cline')).toBe(false);
    expect(isWritableAgent('direct-api')).toBe(false);

    expect(supportsDirectoryPicker(undefined)).toBe(false);
    expect(supportsDirectoryPicker({ showDirectoryPicker: () => Promise.resolve({} as ConfigDirectoryHandle) })).toBe(true);

    const abort = new Error('User aborted');
    abort.name = 'AbortError';
    expect(isAbortError(abort)).toBe(true);
    expect(isAbortError(new Error('Other'))).toBe(false);
  });

  it('merges Claude Code settings.json while preserving existing keys and unrelated env vars', () => {
    const existing = JSON.stringify(
      {
        permissions: { allow: ['Bash(git status)'] },
        env: { KEEP_ME: '1', ANTHROPIC_MODEL: 'old-model' },
      },
      null,
      2,
    );
    const merged = mergeClaudeCodeSettings(existing, 'https://norm.ntnl.io/', 'sk-norm-cc1', 'claude-sonnet-4-20250514');
    const parsed = JSON.parse(merged) as { permissions: { allow: string[] }; env: Record<string, string> };
    expect(parsed.permissions.allow).toEqual(['Bash(git status)']);
    expect(parsed.env).toEqual({
      KEEP_ME: '1',
      ANTHROPIC_BASE_URL: 'https://norm.ntnl.io',
      ANTHROPIC_AUTH_TOKEN: 'sk-norm-cc1',
      ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
    });

    expect(() => mergeClaudeCodeSettings('{broken json', 'https://norm.ntnl.io', 'sk-norm-cc1', 'm')).toThrow(/valid JSON/i);
  });

  it('merges Codex config.toml preserving comments/other sections and removing conflicting env_key', () => {
    const existing = [
      '# user comment',
      'model_provider = "openai"',
      'approval_policy = "on-request"',
      '',
      '[model_providers.norm]',
      'name = "Old Norm"',
      'env_key = "OLD_KEY"',
      'wire_api = "chat"',
      '',
      '[mcp_servers.docs]',
      'command = "docs-mcp"',
      '',
    ].join('\n');

    const merged = mergeCodexConfigToml(existing, 'https://norm.ntnl.io', 'sk-norm-codex1', 'gpt-5');
    expect(merged).toContain('# user comment');
    expect(merged).toContain('approval_policy = "on-request"');
    expect(merged).toContain('model_provider = "norm"');
    expect(merged).toContain('model = "gpt-5"');
    expect(merged).toContain('wire_api = "responses"');
    expect(merged).toContain('experimental_bearer_token = "sk-norm-codex1"');
    expect(merged).not.toContain('env_key');
    expect(merged).toContain('[mcp_servers.docs]');

    expect(() => mergeCodexConfigToml('model_provider = [unclosed', 'https://norm.ntnl.io', 'sk-norm-codex1', 'gpt-5')).toThrow(/valid TOML/i);
  });

  it('merges OpenCode JSONC preserving comments, other providers, and using @ai-sdk/openai', () => {
    const existing = `{
  // User comment
  "provider": {
    "other": { "name": "Other" },
    "norm": {
      "npm": "@ai-sdk/openai-compatible",
      "models": {
        "gpt-5": { "name": "Old GPT-5", "limit": { "context": 200000 } }
      }
    }
  }
}`;
    const merged = mergeOpenCodeConfig(existing, 'https://norm.ntnl.io', 'sk-norm-oc1', 'gpt-5', ['gpt-5', 'deepseek-chat']);
    expect(merged).toContain('// User comment');
    expect(merged).toContain('"other"');
    expect(merged).toContain('"@ai-sdk/openai"');
    expect(merged).toContain('"context": 200000');
    expect(merged).toContain('"model": "norm/gpt-5"');
    expect(merged).toContain('"apiKey": "sk-norm-oc1"');
  });

  it('merges OpenClaw openclaw.json with openai-responses and preserves existing settings', () => {
    const existing = JSON.stringify({
      gateway: { port: 18789 },
      models: {
        providers: {
          local: { baseUrl: 'http://127.0.0.1:8080/v1', api: 'openai-completions' },
        },
      },
    });
    const merged = mergeOpenClawConfig(existing, 'https://norm.ntnl.io', 'sk-norm-claw1', 'gpt-5', ['gpt-5']);
    const parsed = JSON.parse(merged) as {
      gateway: { port: number };
      agents: { defaults: { model: { primary: string } } };
      models: { mode: string; providers: Record<string, { api: string; apiKey?: string; baseUrl: string }> };
    };
    expect(parsed.gateway.port).toBe(18789);
    expect(parsed.agents.defaults.model.primary).toBe('norm/gpt-5');
    expect(parsed.models.mode).toBe('merge');
    expect(parsed.models.providers.local.baseUrl).toBe('http://127.0.0.1:8080/v1');
    expect(parsed.models.providers.norm.api).toBe('openai-responses');
    expect(parsed.models.providers.norm.apiKey).toBe('sk-norm-claw1');
  });

  it('merges DSH settings.yaml and .credentials.yaml preserving comments and other providers', () => {
    const settingsSrc = [
      '# DSH user settings',
      'llm-pi-ai:',
      '  providers:',
      '    anthropic:',
      '      displayName: Anthropic',
      '',
    ].join('\n');
    const nextSettings = mergeDshSettingsYaml(settingsSrc, 'https://norm.ntnl.io', ['deepseek-chat', 'gpt-5']);
    expect(nextSettings).toContain('# DSH user settings');
    expect(nextSettings).toContain('anthropic:');
    expect(nextSettings).toContain('api: openai-responses');
    expect(nextSettings).toContain('baseURL: https://norm.ntnl.io/v1');

    const credsSrc = 'ANTHROPIC_API_KEY: sk-ant-existing\n';
    const nextCreds = mergeDshCredentialsYaml(credsSrc, 'sk-norm-dsh1');
    expect(nextCreds).toContain('ANTHROPIC_API_KEY: sk-ant-existing');
    expect(nextCreds).toContain('NORM_API_KEY: sk-norm-dsh1');
  });

  it('runs two-phase directory writes: validates syntax before resolving key, updates opencode.jsonc in place, and writes both DSH files', async () => {
    // 1. Broken TOML rejects BEFORE calling resolveApiKey (no wasted minted key, no file corruption).
    const brokenCodex = createMemoryDirectory({ 'config.toml': 'bad = [toml' }, '.codex');
    const mintSpy = vi.fn(async () => 'sk-norm-should-not-mint');
    await expect(
      writeAgentConfigToDirectory({
        agent: 'codex',
        directory: brokenCodex.dir,
        origin: 'https://norm.ntnl.io',
        model: 'gpt-5',
        models: ['gpt-5'],
        resolveApiKey: mintSpy,
      }),
    ).rejects.toThrow(/valid TOML/i);
    expect(mintSpy).not.toHaveBeenCalled();
    expect(brokenCodex.files.get('config.toml')).toBe('bad = [toml');

    // 2. OpenCode updates existing opencode.jsonc in place rather than creating a conflicting opencode.json.
    const ocMem = createMemoryDirectory({ 'opencode.jsonc': '// keep me\n{}\n' }, 'opencode');
    const ocResult = await writeAgentConfigToDirectory({
      agent: 'opencode',
      directory: ocMem.dir,
      origin: 'https://norm.ntnl.io',
      model: 'gpt-5',
      models: ['gpt-5'],
      resolveApiKey: async () => 'sk-norm-oc-live',
    });
    expect(ocResult).toEqual({
      directoryName: 'opencode',
      files: [{ fileName: 'opencode.jsonc', created: false }],
    });
    expect(ocMem.files.has('opencode.json')).toBe(false);
    expect(ocMem.files.get('opencode.jsonc')).toContain('"@ai-sdk/openai"');
    expect(ocMem.files.get('opencode.jsonc')).toContain('// keep me');

    // 3. DSH creates/updates both settings.yaml and .credentials.yaml in one call.
    const dshMem = createMemoryDirectory({ 'settings.yaml': 'llm-pi-ai:\n  providers: {}\n' }, '.dsh');
    const dshResult = await writeAgentConfigToDirectory({
      agent: 'dsh',
      directory: dshMem.dir,
      origin: 'https://norm.ntnl.io',
      model: 'deepseek-chat',
      models: ['deepseek-chat'],
      resolveApiKey: async () => 'sk-norm-dsh-live',
    });
    expect(dshResult).toEqual({
      directoryName: '.dsh',
      files: [
        { fileName: 'settings.yaml', created: false },
        { fileName: '.credentials.yaml', created: true },
      ],
    });
    expect(dshMem.files.get('settings.yaml')).toContain('openai-responses');
    expect(dshMem.files.get('.credentials.yaml')).toContain('sk-norm-dsh-live');
  });
});
