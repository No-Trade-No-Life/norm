import { applyEdits, modify, parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { isMap, parseDocument } from 'yaml';

import { isNormApiKey, normalizeOrigin, type AgentId } from './agent-guides';

/**
 * 基于浏览器 File System Access API（showDirectoryPicker）的本地配置文件无损合并与写入器。
 *
 * 设计边界：
 *   1. 每种格式的合并都是纯函数（JSON/JSONC 用 jsonc-parser、TOML 用 smol-toml 校验后行级更新、
 *      YAML 用 yaml CST），在写入 Norm 节点时完整保留用户的注释、其他 provider 与自定义配置；
 *   2. 原文件语法已损坏或结构冲突时直接抛出明确错误，绝不盲目覆盖用户本地文件；
 *   3. 目录写入执行器采用两阶段（先读盘 dry-run 校验 → 通过后再 resolveApiKey 并落盘），
 *      确保本地文件校验失败时不会白白铸造新密钥、也不会改动磁盘任何字节。
 */

export type WritableAgentId = 'claude-code' | 'codex' | 'opencode' | 'openclaw' | 'dsh';

const WRITABLE_AGENTS: ReadonlySet<string> = new Set<WritableAgentId>([
  'claude-code',
  'codex',
  'opencode',
  'openclaw',
  'dsh',
]);

export function isWritableAgent(id: AgentId): id is WritableAgentId {
  return WRITABLE_AGENTS.has(id);
}

export type WritableConfigFileHandle = {
  getFile: () => Promise<{ text: () => Promise<string> }>;
  createWritable: () => Promise<{
    write: (data: string) => Promise<void>;
    close: () => Promise<void>;
  }>;
};

export type ConfigDirectoryHandle = {
  name?: string;
  getFileHandle: (name: string, options?: { create?: boolean }) => Promise<WritableConfigFileHandle>;
};

export type DirectoryPickerHost = {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
  }) => Promise<ConfigDirectoryHandle>;
};

export function supportsDirectoryPicker(host: DirectoryPickerHost | undefined = globalThis as DirectoryPickerHost): boolean {
  return typeof host?.showDirectoryPicker === 'function';
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

type JsonObject = Record<string, unknown>;

const DRY_RUN_KEY = 'sk-norm-dryrun-validation';
const NORM_PROVIDER_ID = 'norm';

function assertApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (!isNormApiKey(trimmed)) {
    throw new Error('API key must start with sk-norm- and contain no whitespace.');
  }
  return trimmed;
}

function detectNewline(content: string): '\r\n' | '\n' {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

function ensureTrailingNewline(text: string, newline: '\r\n' | '\n'): string {
  if (!text) return '';
  return text.endsWith('\n') ? text : `${text}${newline}`;
}

function parseJsoncObject(content: string, fileName: string): JsonObject {
  if (!content.trim()) return {};
  const errors: ParseError[] = [];
  const parsed = parseJsonc(content, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0) {
    throw new Error(`${fileName} could not be parsed as valid JSON/JSONC.`);
  }
  return assertJsonObject(parsed, fileName);
}

function assertJsonObject(value: unknown, label: string): JsonObject {
  if (value === undefined) return {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return value as JsonObject;
}

function applyJsoncPaths(
  content: string,
  updates: ReadonlyArray<readonly [Array<string | number>, unknown]>,
): string {
  const newline = detectNewline(content);
  let next = content.trim() ? content : '{}';
  for (const [path, value] of updates) {
    const edits = modify(next, path, value, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: newline },
    });
    next = applyEdits(next, edits);
  }
  return ensureTrailingNewline(next, newline);
}

/** 合并 ~/.claude/settings.json：保留原有顶层字段与其他 env，仅写入 Norm 所需三项 Anthropic 环境变量。 */
export function mergeClaudeCodeSettings(
  content: string,
  origin: string,
  apiKey: string,
  model: string,
): string {
  const key = assertApiKey(apiKey);
  const base = normalizeOrigin(origin);
  const doc = parseJsoncObject(content, 'settings.json');
  const existingEnv = assertJsonObject(doc.env, 'settings.json env');
  return applyJsoncPaths(content, [
    [
      ['env'],
      {
        ...existingEnv,
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_AUTH_TOKEN: key,
        ANTHROPIC_MODEL: model,
      },
    ],
  ]);
}

function isTomlTableHeader(line: string): boolean {
  return /^\s*\[\[?[^\]]+\]\]?\s*(?:#.*)?$/u.test(line);
}

function isNormProviderHeader(line: string): boolean {
  return /^\s*\[\s*model_providers\s*\.\s*norm\s*\]\s*(?:#.*)?$/u.test(line);
}

function isNormProviderArrayHeader(line: string): boolean {
  return /^\s*\[\[\s*model_providers\s*\.\s*norm\s*\]\]\s*(?:#.*)?$/u.test(line);
}

function tomlKeyLines(lines: readonly string[], key: string, start: number, end: number): number[] {
  const pattern = new RegExp(`^\\s*${key}\\s*=`, 'u');
  const matches: number[] = [];
  for (let index = start; index < end; index += 1) {
    if (pattern.test(lines[index])) matches.push(index);
  }
  return matches;
}

function upsertRootTomlKey(lines: string[], key: string, value: string): void {
  const firstTable = lines.findIndex(isTomlTableHeader);
  const rootEnd = firstTable === -1 ? lines.length : firstTable;
  const matches = tomlKeyLines(lines, key, 0, rootEnd);
  if (matches.length > 1) {
    throw new Error(`config.toml contains more than one ${key} setting.`);
  }
  const line = `${key} = ${JSON.stringify(value)}`;
  if (matches.length === 1) {
    lines[matches[0]] = line;
  } else {
    lines.splice(rootEnd, 0, line);
  }
}

/** 合并 ~/.codex/config.toml：校验 TOML 合法后保留原注释与其他段，更新 Responses 提供方与 bearer token。 */
export function mergeCodexConfigToml(
  content: string,
  origin: string,
  apiKey: string,
  model: string,
): string {
  const key = assertApiKey(apiKey);
  const base = normalizeOrigin(origin);
  if (content.trim()) {
    try {
      parseToml(content);
    } catch (caught) {
      throw new Error(`config.toml could not be parsed as valid TOML: ${(caught as Error).message}`);
    }
  }

  const newline = detectNewline(content);
  const lines = content === '' ? [] : content.split(/\r?\n/u);
  if (/\r?\n$/u.test(content)) lines.pop();

  upsertRootTomlKey(lines, 'model_provider', NORM_PROVIDER_ID);
  upsertRootTomlKey(lines, 'model', model);

  const rootEnd = (() => {
    const idx = lines.findIndex(isTomlTableHeader);
    return idx === -1 ? lines.length : idx;
  })();
  if (tomlKeyLines(lines, 'model_providers', 0, rootEnd).length > 0) {
    throw new Error('config.toml uses an inline model_providers setting.');
  }
  if (lines.some(isNormProviderArrayHeader)) {
    throw new Error('config.toml uses an array table for model_providers.norm.');
  }

  const settings: ReadonlyArray<readonly [string, string]> = [
    ['name', 'Norm'],
    ['base_url', `${base}/v1`],
    ['wire_api', 'responses'],
    ['experimental_bearer_token', key],
  ];

  const headerIndex = lines.findIndex(isNormProviderHeader);
  if (headerIndex === -1) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(`[model_providers.${NORM_PROVIDER_ID}]`);
    for (const [field, value] of settings) {
      lines.push(`${field} = ${JSON.stringify(value)}`);
    }
  } else {
    const nextTable = lines.findIndex((line, index) => index > headerIndex && isTomlTableHeader(line));
    let tableEnd = nextTable === -1 ? lines.length : nextTable;

    // Codex 文档明确禁止在同一 provider 内混用 env_key 与 experimental_bearer_token，更新时顺手清理 env_key。
    const conflictLines = tomlKeyLines(lines, 'env_key', headerIndex + 1, tableEnd);
    for (let i = conflictLines.length - 1; i >= 0; i -= 1) {
      lines.splice(conflictLines[i], 1);
      tableEnd -= 1;
    }

    const missing: string[] = [];
    for (const [field, value] of settings) {
      const matches = tomlKeyLines(lines, field, headerIndex + 1, tableEnd);
      if (matches.length > 1) {
        throw new Error(`config.toml contains more than one ${field} setting in [model_providers.norm].`);
      }
      if (matches.length === 1) {
        lines[matches[0]] = `${field} = ${JSON.stringify(value)}`;
      } else {
        missing.push(`${field} = ${JSON.stringify(value)}`);
      }
    }
    lines.splice(tableEnd, 0, ...missing);
  }

  return `${lines.join(newline)}${newline}`;
}

/** 合并 opencode.json / opencode.jsonc：无损保留注释与其他 provider，使用 @ai-sdk/openai 走 Responses API。 */
export function mergeOpenCodeConfig(
  content: string,
  origin: string,
  apiKey: string,
  model: string,
  models: readonly string[],
): string {
  const key = assertApiKey(apiKey);
  if (models.length === 0) throw new Error('At least one model is required for OpenCode.');
  const base = normalizeOrigin(origin);
  const doc = parseJsoncObject(content, 'opencode.json');
  const providers = assertJsonObject(doc.provider, 'opencode.json provider');
  const existingNorm = assertJsonObject(providers[NORM_PROVIDER_ID], 'opencode.json provider.norm');
  const existingOptions = assertJsonObject(existingNorm.options, 'opencode.json provider.norm.options');
  const existingModels = assertJsonObject(existingNorm.models, 'opencode.json provider.norm.models');

  const mergedModels = {
    ...existingModels,
    ...Object.fromEntries(
      models.map((id) => [
        id,
        { ...assertJsonObject(existingModels[id], `opencode.json model ${id}`), name: id },
      ]),
    ),
  };

  const updates: Array<[Array<string | number>, unknown]> = [];
  if (doc.$schema === undefined) {
    updates.push([['$schema'], 'https://opencode.ai/config.json']);
  }
  updates.push([['model'], `${NORM_PROVIDER_ID}/${model}`]);
  updates.push([
    ['provider', NORM_PROVIDER_ID],
    {
      ...existingNorm,
      npm: '@ai-sdk/openai',
      name: 'Norm',
      options: {
        ...existingOptions,
        baseURL: `${base}/v1`,
        apiKey: key,
      },
      models: mergedModels,
    },
  ]);

  return applyJsoncPaths(content, updates);
}

/** 合并 ~/.openclaw/openclaw.json：保留已有配置，声明 openai-responses 提供方并设为默认模型。 */
export function mergeOpenClawConfig(
  content: string,
  origin: string,
  apiKey: string,
  model: string,
  models: readonly string[],
): string {
  const key = assertApiKey(apiKey);
  if (models.length === 0) throw new Error('At least one model is required for OpenClaw.');
  const base = normalizeOrigin(origin);
  const doc = parseJsoncObject(content, 'openclaw.json');
  const modelsSection = assertJsonObject(doc.models, 'openclaw.json models');
  const providers = assertJsonObject(modelsSection.providers, 'openclaw.json models.providers');
  const existingNorm = assertJsonObject(providers[NORM_PROVIDER_ID], 'openclaw.json models.providers.norm');

  const updates: Array<[Array<string | number>, unknown]> = [
    [['agents', 'defaults', 'model', 'primary'], `${NORM_PROVIDER_ID}/${model}`],
  ];
  if (modelsSection.mode === undefined) {
    updates.push([['models', 'mode'], 'merge']);
  }
  updates.push([
    ['models', 'providers', NORM_PROVIDER_ID],
    {
      ...existingNorm,
      baseUrl: `${base}/v1`,
      apiKey: key,
      api: 'openai-responses',
      models: models.map((id) => ({ id, name: id })),
    },
  ]);

  return applyJsoncPaths(content, updates);
}

function parseYamlDoc(content: string, fileName: string) {
  const doc = parseDocument(content);
  if (doc.errors.length > 0) {
    throw new Error(`${fileName} could not be parsed as valid YAML.`);
  }
  return doc;
}

function assertYamlMapOrMissing(value: unknown, label: string): void {
  if (value !== undefined && value !== null && !isMap(value)) {
    throw new Error(`${label} must be a YAML mapping.`);
  }
}

function serializeYamlDoc(doc: ReturnType<typeof parseDocument>, original: string): string {
  const newline = detectNewline(original);
  return doc.toString({ lineWidth: 0 }).replace(/\r?\n/gu, newline);
}

/** 合并 ~/.dsh/settings.yaml：保留原注释与其他提供方，写入 openai-responses 规范的 norm 提供方。 */
export function mergeDshSettingsYaml(
  content: string,
  origin: string,
  models: readonly string[],
): string {
  if (models.length === 0) throw new Error('At least one model is required for DSH.');
  const base = normalizeOrigin(origin);
  const doc = parseYamlDoc(content, 'settings.yaml');
  assertYamlMapOrMissing(doc.contents, 'settings.yaml');
  assertYamlMapOrMissing(doc.getIn(['llm-pi-ai'], true), 'llm-pi-ai');
  assertYamlMapOrMissing(doc.getIn(['llm-pi-ai', 'providers'], true), 'llm-pi-ai.providers');
  const existingNode = doc.getIn(['llm-pi-ai', 'providers', NORM_PROVIDER_ID], true);
  assertYamlMapOrMissing(existingNode, `llm-pi-ai.providers.${NORM_PROVIDER_ID}`);
  const existing = isMap(existingNode) ? (existingNode.toJSON() as Record<string, unknown>) : {};

  doc.setIn(['llm-pi-ai', 'providers', NORM_PROVIDER_ID], {
    ...existing,
    displayName: 'Norm',
    apiKeyEnv: 'NORM_API_KEY',
    api: 'openai-responses',
    baseURL: `${base}/v1`,
    models: models.map((id) => ({ id, name: id })),
  });
  return serializeYamlDoc(doc, content);
}

/** 合并 ~/.dsh/.credentials.yaml：仅更新 NORM_API_KEY，保留其他提供方凭据。 */
export function mergeDshCredentialsYaml(content: string, apiKey: string): string {
  const key = assertApiKey(apiKey);
  const doc = parseYamlDoc(content, '.credentials.yaml');
  assertYamlMapOrMissing(doc.contents, '.credentials.yaml');
  doc.setIn(['NORM_API_KEY'], key);
  return serializeYamlDoc(doc, content);
}

type FileSpec = {
  fileName: string;
  render: (existingContent: string, apiKey: string) => string;
};

async function readOptionalFile(
  dir: ConfigDirectoryHandle,
  fileName: string,
): Promise<{ existed: boolean; content: string }> {
  try {
    const handle = await dir.getFileHandle(fileName, { create: false });
    const file = await handle.getFile();
    return { existed: true, content: await file.text() };
  } catch (caught) {
    if (caught instanceof Error && caught.name === 'NotFoundError') {
      return { existed: false, content: '' };
    }
    throw caught;
  }
}

async function writeTextFile(
  dir: ConfigDirectoryHandle,
  fileName: string,
  content: string,
): Promise<void> {
  const handle = await dir.getFileHandle(fileName, { create: true });
  const writable = await handle.createWritable();
  await writable.write(content);
  await writable.close();
}

async function resolveFileSpecs(
  agent: WritableAgentId,
  dir: ConfigDirectoryHandle,
  origin: string,
  model: string,
  models: readonly string[],
): Promise<FileSpec[]> {
  if (agent === 'claude-code') {
    return [{ fileName: 'settings.json', render: (src, key) => mergeClaudeCodeSettings(src, origin, key, model) }];
  }
  if (agent === 'codex') {
    return [{ fileName: 'config.toml', render: (src, key) => mergeCodexConfigToml(src, origin, key, model) }];
  }
  if (agent === 'opencode') {
    // 若用户目录里已有 opencode.jsonc，则优先原位更新它而不是新建一份冲突的 opencode.json。
    const jsonc = await readOptionalFile(dir, 'opencode.jsonc');
    const targetName = jsonc.existed ? 'opencode.jsonc' : 'opencode.json';
    return [{ fileName: targetName, render: (src, key) => mergeOpenCodeConfig(src, origin, key, model, models) }];
  }
  if (agent === 'openclaw') {
    return [{ fileName: 'openclaw.json', render: (src, key) => mergeOpenClawConfig(src, origin, key, model, models) }];
  }
  return [
    { fileName: 'settings.yaml', render: (src) => mergeDshSettingsYaml(src, origin, models) },
    { fileName: '.credentials.yaml', render: (src, key) => mergeDshCredentialsYaml(src, key) },
  ];
}

export type WrittenFileResult = {
  fileName: string;
  created: boolean;
};

export type DirectoryWriteResult = {
  directoryName: string;
  files: WrittenFileResult[];
};

/**
 * 两阶段安全写入本地配置目录：
 *   阶段 1 读取全部目标文件并用占位密钥 dry-run 合并，确认原文件无语法损坏；
 *   阶段 2 调用 `resolveApiKey`（复用工作台已有密钥，或按需现铸一把专用密钥）后依次落盘。
 */
export async function writeAgentConfigToDirectory(params: {
  agent: WritableAgentId;
  directory: ConfigDirectoryHandle;
  origin: string;
  model: string;
  models: readonly string[];
  resolveApiKey: () => Promise<string>;
}): Promise<DirectoryWriteResult> {
  const { agent, directory, origin, model, models, resolveApiKey } = params;
  const specs = await resolveFileSpecs(agent, directory, origin, model, models);

  const loaded = await Promise.all(
    specs.map(async (spec) => ({
      spec,
      ...(await readOptionalFile(directory, spec.fileName)),
    })),
  );

  // 阶段 1：先校验原文件结构与语法，失败立刻抛出，绝不触发新密钥铸造或写入。
  for (const item of loaded) {
    item.spec.render(item.content, DRY_RUN_KEY);
  }

  // 阶段 2：获取真实 sk-norm-… 密钥，渲染最终文本并逐个写入。
  const apiKey = assertApiKey(await resolveApiKey());
  const rendered = loaded.map((item) => ({
    fileName: item.spec.fileName,
    created: !item.existed,
    nextContent: item.spec.render(item.content, apiKey),
  }));

  const files: WrittenFileResult[] = [];
  for (const item of rendered) {
    await writeTextFile(directory, item.fileName, item.nextContent);
    files.push({ fileName: item.fileName, created: item.created });
  }

  return {
    directoryName: directory.name || '',
    files,
  };
}
