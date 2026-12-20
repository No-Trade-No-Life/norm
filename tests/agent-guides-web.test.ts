import { describe, expect, it } from 'vitest';

import {
  AGENT_IDS,
  AGENT_META,
  KEY_PLACEHOLDER,
  buildClaudeCodeSettings,
  buildClaudeCodeShell,
  buildClaudeCodeVerify,
  buildCodexEnv,
  buildCodexToml,
  buildDirectApiSnippets,
  buildDshCredentialsYaml,
  buildDshSettingsYaml,
  buildOpenClawConfig,
  buildOpenClawEnv,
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

describe('agent-guides helpers', () => {
  it('detectPlatform classifies Windows, Linux, and macOS user agents', () => {
    expect(detectPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
    expect(detectPlatform('Mozilla/5.0 (X11; Linux x86_64)')).toBe('linux');
    expect(detectPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('macos');
    expect(detectPlatform('')).toBe('macos');
  });

  it('normalizeOrigin strips trailing slashes and falls back when empty', () => {
    expect(normalizeOrigin('https://norm.ntnl.io///')).toBe('https://norm.ntnl.io');
    expect(normalizeOrigin('  http://localhost:5173/  ')).toBe('http://localhost:5173');
    expect(normalizeOrigin('   ')).toBe('https://norm.ntnl.io');
  });

  it('resolveAgentId validates known agent tabs and falls back to claude-code', () => {
    for (const id of AGENT_IDS) {
      expect(resolveAgentId(id)).toBe(id);
    }
    expect(resolveAgentId('unknown')).toBe('claude-code');
    expect(resolveAgentId(null)).toBe('claude-code');
  });

  it('isNormApiKey and effectiveApiKey validate sk-norm- consumer tokens', () => {
    expect(isNormApiKey('sk-norm-abc123')).toBe(true);
    expect(isNormApiKey('sk-norm-')).toBe(false);
    expect(isNormApiKey('sk-openai-123')).toBe(false);
    expect(isNormApiKey('sk-norm-abc 123')).toBe(false);
    expect(effectiveApiKey('')).toBe(KEY_PLACEHOLDER);
    expect(effectiveApiKey('  sk-norm-live123  ')).toBe('sk-norm-live123');
  });

  it('nextConsumerName keeps base when unused and increments on collision', () => {
    expect(nextConsumerName('Codex', ['Claude Code'])).toBe('Codex');
    expect(nextConsumerName('Codex', ['Codex'])).toBe('Codex 2');
    expect(nextConsumerName('Codex', ['Codex', 'Codex 2', 'Codex 4'])).toBe('Codex 3');
  });

  it('pickChatModels filters selectable chat models and pickModelList prioritizes selection', () => {
    const catalog = {
      site: {
        providers: [
          {
            id: 'p1',
            host: 'api.openai.com',
            protocol: 'openai-responses',
            scope: 'pool',
            count: 2,
            models_fetched_at: 1,
          },
        ],
        models: [
          { id: 'gpt-5.4', vendor: 'openai', kind: 'chat', providers: ['p1'], modalities: null },
          { id: 'text-embedding-3-large', vendor: 'openai', kind: 'embedding', providers: ['p1'], modalities: null },
        ],
      },
      mine: {
        trusted_hosts: ['api.openai.com'],
        providers: [
          {
            id: 'p2',
            label: 'my-anthropic',
            host: 'api.anthropic.com',
            protocol: 'anthropic-messages',
            scope: 'private',
            enabled: 1,
            count: 1,
            models_fetched_at: 1,
          },
        ],
        models: [
          { id: 'claude-sonnet-4-6', vendor: 'anthropic', kind: 'chat', providers: ['p2'], modalities: null },
        ],
      },
    } as unknown as ModelCatalog;

    expect(pickChatModels(catalog)).toEqual(['claude-sonnet-4-6', 'gpt-5.4']);
    expect(pickModelList(['a', 'b', 'c', 'd'], 'c', 'fallback', 3)).toEqual(['c', 'a', 'b']);
    expect(pickModelList([], '', 'deepseek-chat', 3)[0]).toBe('deepseek-chat');
  });

  it('shellEnvBlock emits POSIX export and PowerShell $env syntax', () => {
    expect(shellEnvBlock('macos', [['NORM_API_KEY', 'sk-norm-1']], 'codex')).toBe(
      'export NORM_API_KEY="sk-norm-1"\ncodex',
    );
    expect(shellEnvBlock('windows', [['NORM_API_KEY', 'sk-norm-1']], 'codex')).toBe(
      '$env:NORM_API_KEY = "sk-norm-1"\ncodex',
    );
  });
});

describe('agent config builders', () => {
  const origin = 'https://norm.ntnl.io/';
  const key = 'sk-norm-testkey123';
  const model = 'claude-sonnet-4-6';

  it('AGENT_META exposes accurate base URLs and platform config paths', () => {
    expect(AGENT_META['claude-code'].baseUrl(origin)).toBe('https://norm.ntnl.io');
    expect(AGENT_META.codex.baseUrl(origin)).toBe('https://norm.ntnl.io/v1');
    expect(AGENT_META.codex.configPath('macos')).toBe('~/.codex/config.toml');
    expect(AGENT_META.codex.configPath('windows')).toBe('%USERPROFILE%\\.codex\\config.toml');
    expect(AGENT_META.cursor.configPath('macos')).toBeNull();
  });

  it('buildClaudeCodeSettings produces valid JSON without /v1 on ANTHROPIC_BASE_URL', () => {
    const parsed = JSON.parse(buildClaudeCodeSettings(origin, key, model)) as {
      env: Record<string, string>;
    };
    expect(parsed.env).toEqual({
      ANTHROPIC_BASE_URL: 'https://norm.ntnl.io',
      ANTHROPIC_AUTH_TOKEN: key,
      ANTHROPIC_MODEL: model,
    });
    expect(buildClaudeCodeShell(origin, key, model, 'linux')).toContain('export ANTHROPIC_BASE_URL="https://norm.ntnl.io"');
    expect(buildClaudeCodeShell(origin, key, model, 'windows')).toContain('$env:ANTHROPIC_AUTH_TOKEN = "sk-norm-testkey123"');
    expect(buildClaudeCodeVerify(origin, key, model)).toContain('curl https://norm.ntnl.io/v1/messages');
  });

  it('buildCodexToml and buildCodexEnv emit valid Responses API TOML and env export', () => {
    const toml = buildCodexToml(origin, 'gpt-5.4');
    expect(toml).toContain('model_provider = "norm"');
    expect(toml).toContain('model = "gpt-5.4"');
    expect(toml).toContain('[model_providers.norm]');
    expect(toml).toContain('base_url = "https://norm.ntnl.io/v1"');
    expect(toml).toContain('wire_api = "responses"');
    expect(toml).toContain('env_key = "NORM_API_KEY"');
    expect(buildCodexEnv(key, 'macos')).toBe(`export NORM_API_KEY="${key}"`);
  });

  it('buildOpenCodeConfig produces valid opencode.json with provider.norm and models', () => {
    const parsed = JSON.parse(buildOpenCodeConfig(origin, key, 'gpt-5.4', ['gpt-5.4', 'deepseek-chat'])) as {
      $schema: string;
      model: string;
      provider: {
        norm: {
          npm: string;
          name: string;
          options: { baseURL: string; apiKey: string };
          models: Record<string, { name: string }>;
        };
      };
    };
    expect(parsed.$schema).toBe('https://opencode.ai/config.json');
    expect(parsed.model).toBe('norm/gpt-5.4');
    expect(parsed.provider.norm.npm).toBe('@ai-sdk/openai-compatible');
    expect(parsed.provider.norm.options).toEqual({
      baseURL: 'https://norm.ntnl.io/v1',
      apiKey: key,
    });
    expect(Object.keys(parsed.provider.norm.models)).toEqual(['gpt-5.4', 'deepseek-chat']);
  });

  it('buildOpenClawConfig produces valid openclaw.json with merge mode and responses adapter', () => {
    const parsed = JSON.parse(buildOpenClawConfig(origin, 'gpt-5.4', ['gpt-5.4'])) as {
      agents: { defaults: { model: { primary: string } } };
      models: {
        mode: string;
        providers: {
          norm: { baseUrl: string; apiKey: string; api: string; models: Array<{ id: string; name: string }> };
        };
      };
    };
    expect(parsed.agents.defaults.model.primary).toBe('norm/gpt-5.4');
    expect(parsed.models.mode).toBe('merge');
    expect(parsed.models.providers.norm).toEqual({
      baseUrl: 'https://norm.ntnl.io/v1',
      apiKey: '${NORM_API_KEY}',
      api: 'openai-responses',
      models: [{ id: 'gpt-5.4', name: 'gpt-5.4' }],
    });
    expect(buildOpenClawEnv(key, 'windows')).toBe(`$env:NORM_API_KEY = "${key}"`);
  });

  it('buildDshSettingsYaml and buildDshCredentialsYaml configure openai-responses and NORM_API_KEY', () => {
    const yaml = buildDshSettingsYaml(origin, ['deepseek-chat']);
    expect(yaml).toContain('displayName: "Norm"');
    expect(yaml).toContain('apiKeyEnv: "NORM_API_KEY"');
    expect(yaml).toContain('api: "openai-responses"');
    expect(yaml).toContain('baseURL: "https://norm.ntnl.io/v1"');
    expect(yaml).toContain('- id: "deepseek-chat"');
    expect(buildDshCredentialsYaml(key)).toBe(`NORM_API_KEY: "${key}"`);
  });

  it('buildDirectApiSnippets covers discovery, self-check, and all 4 native dialects', () => {
    const direct = buildDirectApiSnippets(origin, key, model);
    expect(direct.models).toContain('https://norm.ntnl.io/v1/models');
    expect(direct.selfCheck).toContain('https://norm.ntnl.io/v1/consumer');
    expect(direct.openaiChat).toContain('https://norm.ntnl.io/v1/chat/completions');
    expect(direct.openaiChat).toContain(`Authorization: Bearer ${key}`);
    expect(direct.openaiResponses).toContain('https://norm.ntnl.io/v1/responses');
    expect(direct.anthropicMessages).toContain('https://norm.ntnl.io/v1/messages');
    expect(direct.anthropicMessages).toContain(`x-api-key: ${key}`);
    expect(direct.googleGemini).toContain(`https://norm.ntnl.io/v1/models/${encodeURIComponent(model)}:generateContent`);
    expect(direct.googleGemini).toContain(`x-goog-api-key: ${key}`);
  });
});
