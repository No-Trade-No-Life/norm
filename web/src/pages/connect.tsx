import {
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  FolderOpenIcon,
  KeyRoundIcon,
  PlusIcon,
  ShieldCheckIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { ModelPicker } from '../components/model-picker';
import { ErrorNote, PageHeader, Section } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import type { CopyKey } from '../copy';
import { useGuideOptional } from '../guide-context';
import { useI18n } from '../i18n';
import {
  isAbortError,
  isWritableAgent,
  supportsDirectoryPicker,
  writeAgentConfigToDirectory,
  type DirectoryPickerHost,
  type DirectoryWriteResult,
  type WritableAgentId,
} from '../lib/agent-config-writer';
import {
  AGENT_IDS,
  AGENT_META,
  AGENT_PLATFORMS,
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
  type AgentId,
  type AgentPlatform,
} from '../lib/agent-guides';
import { useConsumers, useCreateConsumer, useModelCatalog } from '../queries';

type GuideContext = {
  origin: string;
  apiKey: string;
  model: string;
  models: string[];
  platform: AgentPlatform;
  configPath: string | null;
};

type AutoWriteFeedback = {
  agent: WritableAgentId;
  result: DirectoryWriteResult;
  minted: { name: string; hint: string } | null;
};

const PLATFORM_LABELS: Record<AgentPlatform, string> = {
  macos: 'macOS',
  linux: 'Linux',
  windows: 'Windows',
};

const AGENT_DESC_KEY: Record<AgentId, CopyKey> = {
  'claude-code': 'cn.desc_claude_code',
  codex: 'cn.desc_codex',
  opencode: 'cn.desc_opencode',
  openclaw: 'cn.desc_openclaw',
  cursor: 'cn.desc_cursor',
  cline: 'cn.desc_cline',
  dsh: 'cn.desc_dsh',
  'direct-api': 'cn.desc_direct_api',
};

const AGENT_VERIFY_KEY: Record<AgentId, CopyKey> = {
  'claude-code': 'cn.verify_claude_code',
  codex: 'cn.verify_codex',
  opencode: 'cn.verify_opencode',
  openclaw: 'cn.verify_openclaw',
  cursor: 'cn.verify_cursor',
  cline: 'cn.verify_cline',
  dsh: 'cn.verify_dsh',
  'direct-api': 'cn.verify_direct_api',
};

/**
 * Agent 接入教程：单页多 Tab 汇聚主流编程与通用 Agent 的 Norm API Key 接入步骤。
 *
 * 顶部工作台统一管理本次接入所需的密钥（可一键现铸专用 `sk-norm-…`、或贴入已有密钥，仅存 React 内存）、
 * 默认模型与目标操作系统；所有支持本地配置文件的 Agent 均提供 `showDirectoryPicker` 一键选目录无损写入，
 * 下方手动配置片段与 CLI 验证命令随工作台实时联动更新。
 */
export function ConnectPage() {
  const { t } = useI18n();
  const guide = useGuideOptional();
  const [searchParams, setSearchParams] = useSearchParams();
  const agent = resolveAgentId(searchParams.get('agent'));

  const catalog = useModelCatalog(true);
  const consumers = useConsumers(true);
  const createConsumer = useCreateConsumer();

  const chatModels = useMemo(() => pickChatModels(catalog.data), [catalog.data]);
  const [selectedModel, setSelectedModel] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [mintedNotice, setMintedNotice] = useState<{ name: string; hint: string } | null>(null);
  const [mintError, setMintError] = useState<string | null>(null);
  const [platform, setPlatform] = useState<AgentPlatform>(() => detectPlatform(navigator.userAgent));

  const [writePending, setWritePending] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [writeFeedback, setWriteFeedback] = useState<AutoWriteFeedback | null>(null);

  useEffect(() => {
    if (!selectedModel.trim() && chatModels.length > 0) setSelectedModel(chatModels[0]);
  }, [selectedModel, chatModels]);

  const meta = AGENT_META[agent];
  const origin = normalizeOrigin(window.location.origin);
  const activeKey = effectiveApiKey(apiKeyInput);
  const keyTrimmed = apiKeyInput.trim();
  const keyState = keyTrimmed === '' ? 'placeholder' : isNormApiKey(keyTrimmed) ? 'live' : 'warn';
  const activeModel = selectedModel.trim() || meta.defaultModel;
  const modelList = useMemo(
    () => pickModelList(chatModels, activeModel, meta.defaultModel),
    [chatModels, activeModel, meta.defaultModel],
  );
  const canPickDirectory = supportsDirectoryPicker();

  const selectAgent = (next: string) => {
    const resolved = resolveAgentId(next);
    setWriteError(null);
    setSearchParams({ agent: resolved }, { replace: true });
  };

  const mintDedicatedKey = async (targetAgent: AgentId) => {
    const targetMeta = AGENT_META[targetAgent];
    const existingNames = (consumers.data?.items ?? []).map((item) => item.name);
    const name = nextConsumerName(targetMeta.consumerName, existingNames);
    const created = await createConsumer.mutateAsync({ name });
    setApiKeyInput(created.key);
    setShowKey(true);
    const notice = { name: created.name, hint: created.key_hint };
    setMintedNotice(notice);
    return { key: created.key, notice };
  };

  const mintKey = async () => {
    setMintError(null);
    try {
      await mintDedicatedKey(agent);
    } catch (caught) {
      setMintError((caught as Error).message);
    }
  };

  const autoWriteToDirectory = async (targetAgent: WritableAgentId) => {
    setWriteError(null);
    setWriteFeedback(null);

    if (keyState === 'warn') {
      setWriteError(t('cn.auto_write_fix_key'));
      return;
    }

    const picker = (window as DirectoryPickerHost).showDirectoryPicker;
    if (typeof picker !== 'function') {
      setWriteError(t('cn.auto_write_unsupported'));
      return;
    }

    // 必须在点击手势内同步调用 showDirectoryPicker，绝不能先 await 网络请求否则触发 SecurityError。
    let directory;
    try {
      directory = await picker({ id: 'norm-agent-config', mode: 'readwrite' });
    } catch (caught) {
      if (isAbortError(caught)) return;
      setWriteError((caught as Error).message);
      return;
    }

    setWritePending(true);
    let freshlyMinted: { name: string; hint: string } | null = null;
    try {
      const result = await writeAgentConfigToDirectory({
        agent: targetAgent,
        directory,
        origin,
        model: activeModel,
        models: modelList,
        resolveApiKey: async () => {
          if (keyState === 'live') return keyTrimmed;
          const created = await mintDedicatedKey(targetAgent);
          freshlyMinted = created.notice;
          return created.key;
        },
      });
      setWriteFeedback({ agent: targetAgent, result, minted: freshlyMinted });
      guide?.markConnectConfigured();
    } catch (caught) {
      if (!isAbortError(caught)) setWriteError((caught as Error).message);
    } finally {
      setWritePending(false);
    }
  };

  const guideContext: GuideContext = {
    origin,
    apiKey: activeKey,
    model: activeModel,
    models: modelList,
    platform,
    configPath: meta.configPath(platform),
  };

  const activeDir = meta.configDir(platform);
  const currentFeedback = writeFeedback?.agent === agent ? writeFeedback : null;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('cn.title')}
        description={t('cn.desc')}
        actions={
          <Button variant="outline" size="sm" render={<Link to="/consumers" />}>
            <KeyRoundIcon />
            {t('cn.manage_keys')}
          </Button>
        }
      />

      <Section
        title={t('cn.workbench_title')}
        description={t('cn.workbench_desc')}
        actions={
          <Badge variant={keyState === 'live' ? 'default' : keyState === 'warn' ? 'destructive' : 'secondary'}>
            {keyState === 'live'
              ? t('cn.key_badge_live')
              : keyState === 'warn'
                ? t('cn.key_badge_warn')
                : t('cn.key_badge_placeholder')}
          </Badge>
        }
        bodyClassName="flex flex-col gap-3 p-3"
      >
        {mintError ? <ErrorNote title={t('common.error')} message={mintError} /> : null}

        <div className="grid gap-4 md:grid-cols-12">
          <div className="flex flex-col gap-1.5 md:col-span-5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="cn-api-key">{t('cn.field_key')}</Label>
              <Button
                variant="outline"
                size="xs"
                className="-my-1"
                disabled={createConsumer.isPending || writePending}
                onClick={() => void mintKey()}
              >
                <PlusIcon className="size-3" />
                {createConsumer.isPending
                  ? t('co.creating')
                  : t('cn.mint_for_agent', { agent: meta.label })}
              </Button>
            </div>
            <div className="flex items-center gap-1.5">
              <Input
                id="cn-api-key"
                type={showKey ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                value={apiKeyInput}
                onChange={(event) => {
                  setApiKeyInput(event.target.value);
                  setMintedNotice(null);
                }}
                placeholder="sk-norm-…"
                className="min-w-0 font-mono text-xs"
              />
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => setShowKey((prev) => !prev)}
                aria-label={showKey ? t('action.hide') : t('cn.show_key')}
              >
                {showKey ? <EyeOffIcon /> : <EyeIcon />}
              </Button>
              {apiKeyInput ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => {
                    setApiKeyInput('');
                    setMintedNotice(null);
                  }}
                  aria-label={t('cn.clear_key')}
                >
                  <XIcon />
                </Button>
              ) : null}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {mintedNotice
                ? t('cn.minted_notice', { name: mintedNotice.name, hint: mintedNotice.hint })
                : keyState === 'warn'
                  ? t('cn.key_prefix_warn')
                  : t('cn.key_memory_hint')}
            </p>
          </div>

          <div className="md:col-span-4">
            <ModelPicker
              value={selectedModel}
              onChange={setSelectedModel}
              options={chatModels}
              placeholder={meta.defaultModel}
              label={t('cn.field_model')}
              status={
                catalog.isPending
                  ? t('common.loading')
                  : chatModels.length > 0
                    ? t('cn.models_ready', { count: chatModels.length })
                    : t('cn.models_empty')
              }
            />
          </div>

          <div className="flex flex-col gap-1.5 md:col-span-3">
            <Label>{t('cn.field_platform')}</Label>
            <div className="inline-flex h-8 w-full items-center rounded-lg border border-border bg-muted/50 p-0.5">
              {AGENT_PLATFORMS.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={platform === item}
                  onClick={() => setPlatform(item)}
                  className={
                    platform === item
                      ? 'h-full flex-1 rounded-md bg-background px-1.5 text-[11px] font-medium text-foreground shadow-xs transition-all'
                      : 'h-full flex-1 rounded-md px-1.5 text-[11px] text-muted-foreground transition-all hover:text-foreground'
                  }
                >
                  {PLATFORM_LABELS[item]}
                </button>
              ))}
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">{t('cn.platform_hint')}</p>
          </div>
        </div>
      </Section>

      <Tabs data-guide="connect-tabs" value={agent} onValueChange={(value) => selectAgent(String(value))} className="flex flex-col gap-3">
        <TabsList aria-label={t('cn.tabs_aria')} className="w-full justify-start">
          {AGENT_IDS.map((id) => (
            <TabsTrigger key={id} value={id}>
              {AGENT_META[id].label}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value={agent}>
          <Section
            title={meta.label}
            description={t(AGENT_DESC_KEY[agent])}
            actions={
              <Badge variant="secondary" className="font-mono text-[11px]">
                {meta.dialectLabel}
              </Badge>
            }
            bodyClassName="flex flex-col gap-5 p-4"
          >
            <EndpointSummary
              baseUrl={meta.baseUrl(origin)}
              endpointPath={meta.endpointPath}
              thirdLabel={guideContext.configPath ? t('cn.meta_config_file') : t('cn.meta_auth_header')}
              thirdValue={guideContext.configPath ?? meta.authHeader}
            />

            {isWritableAgent(agent) && activeDir ? (
              <AutoWriteCard
                agentLabel={meta.label}
                dirPath={activeDir}
                files={meta.configFiles}
                importedModelCount={agent === 'opencode' || agent === 'openclaw' || agent === 'dsh' ? modelList.length : null}
                platform={platform}
                keyState={keyState}
                supported={canPickDirectory}
                pending={writePending}
                error={writeError}
                feedback={currentFeedback}
                onWrite={() => void autoWriteToDirectory(agent)}
              />
            ) : null}

            <AgentGuideBody agent={agent} ctx={guideContext} />

            <div className="flex items-start gap-2.5 rounded-lg border border-dashed border-border bg-muted/30 p-3">
              <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="flex min-w-0 flex-col gap-1 text-xs leading-relaxed">
                <p className="font-medium text-foreground">{t('cn.verify_title')}</p>
                <p className="text-muted-foreground">{t(AGENT_VERIFY_KEY[agent])}</p>
                <p className="text-[11px] text-muted-foreground">{t('cn.security_note')}</p>
              </div>
            </div>
          </Section>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function AutoWriteCard({
  agentLabel,
  dirPath,
  files,
  importedModelCount,
  platform,
  keyState,
  supported,
  pending,
  error,
  feedback,
  onWrite,
}: {
  agentLabel: string;
  dirPath: string;
  files: readonly string[];
  importedModelCount: number | null;
  platform: AgentPlatform;
  keyState: 'live' | 'placeholder' | 'warn';
  supported: boolean;
  pending: boolean;
  error: string | null;
  feedback: AutoWriteFeedback | null;
  onWrite: () => void;
}) {
  const { t } = useI18n();
  const hiddenTip =
    platform === 'windows'
      ? t('cn.auto_write_hidden_windows', { dir: dirPath })
      : platform === 'linux'
        ? t('cn.auto_write_hidden_linux')
        : t('cn.auto_write_hidden_macos');

  const filesSummary = feedback
    ? feedback.result.files
        .map((item) =>
          item.created
            ? t('cn.auto_write_file_created', { file: item.fileName })
            : t('cn.auto_write_file_updated', { file: item.fileName }),
        )
        .join(', ')
    : '';

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/25 p-3.5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h3 className="text-xs font-semibold text-foreground">{t('cn.auto_write_title')}</h3>
            {files.map((file) => (
              <Badge key={file} variant="outline" className="font-mono text-[10px]">
                {file}
              </Badge>
            ))}
            {importedModelCount !== null ? (
              <Badge variant="secondary" className="text-[10px] tabular-nums">
                {t('cn.auto_write_models_count', { count: importedModelCount })}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t('cn.auto_write_desc', { dir: dirPath })}
          </p>
        </div>

        <Button
          size="sm"
          className="shrink-0"
          disabled={!supported || pending || keyState === 'warn'}
          onClick={onWrite}
        >
          <FolderOpenIcon className="size-3.5" />
          {pending ? t('cn.auto_write_writing') : t('cn.auto_write_button', { dir: dirPath })}
        </Button>
      </div>

      {error ? <ErrorNote title={t('common.error')} message={error} /> : null}

      {feedback ? (
        <div className="flex items-start gap-2 rounded-md border border-border bg-background px-3 py-2 text-xs leading-relaxed">
          <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <p className="text-foreground">
            {feedback.minted
              ? t('cn.auto_write_success_minted', {
                  name: feedback.minted.name,
                  hint: feedback.minted.hint,
                  dir: feedback.result.directoryName || dirPath,
                  files: filesSummary,
                })
              : t('cn.auto_write_success', {
                  dir: feedback.result.directoryName || dirPath,
                  files: filesSummary,
                })}
          </p>
        </div>
      ) : null}

      <div className="flex flex-col gap-0.5 text-[11px] leading-relaxed text-muted-foreground">
        {!supported ? (
          <p>{t('cn.auto_write_unsupported')}</p>
        ) : (
          <>
            <p>
              {keyState === 'live'
                ? t('cn.auto_write_use_key_hint')
                : t('cn.auto_write_mint_hint', { agent: agentLabel })}
            </p>
            <p>{hiddenTip}</p>
          </>
        )}
      </div>
    </div>
  );
}

function AgentGuideBody({ agent, ctx }: { agent: AgentId; ctx: GuideContext }) {
  const { t } = useI18n();
  const shellLabel = ctx.platform === 'windows' ? 'PowerShell' : 'Bash / Zsh';

  if (agent === 'claude-code') {
    return (
      <div className="flex flex-col gap-5">
        <GuideStep number={1} title={t('cn.cc_step1_title')} description={t('cn.cc_step1_desc', { path: ctx.configPath ?? '' })}>
          <CodeCard
            label={ctx.configPath ?? '~/.claude/settings.json'}
            code={buildClaudeCodeSettings(ctx.origin, ctx.apiKey, ctx.model)}
          />
          <p className="text-[11px] text-muted-foreground">{t('cn.cc_base_url_note')}</p>
        </GuideStep>
        <GuideStep number={2} title={t('cn.cc_step2_title')} description={t('cn.cc_step2_desc')}>
          <CodeCard label={shellLabel} code={buildClaudeCodeShell(ctx.origin, ctx.apiKey, ctx.model, ctx.platform)} />
        </GuideStep>
        <GuideStep number={3} title={t('cn.cc_step3_title')} description={t('cn.cc_step3_desc')}>
          <CodeCard label="curl · POST /v1/messages" code={buildClaudeCodeVerify(ctx.origin, ctx.apiKey, ctx.model)} />
        </GuideStep>
      </div>
    );
  }

  if (agent === 'codex') {
    return (
      <div className="flex flex-col gap-5">
        <GuideStep number={1} title={t('cn.codex_step1_title')} description={t('cn.codex_step1_desc', { path: ctx.configPath ?? '' })}>
          <CodeCard
            label={ctx.configPath ?? '~/.codex/config.toml'}
            code={buildCodexToml(ctx.origin, ctx.apiKey, ctx.model)}
          />
          <p className="text-[11px] text-muted-foreground">{t('cn.codex_inline_note')}</p>
        </GuideStep>
        <GuideStep number={2} title={t('cn.codex_step2_title')} description={t('cn.codex_step2_desc')}>
          <CodeCard label="Codex CLI" code='codex exec "Reply with OK"' />
        </GuideStep>
      </div>
    );
  }

  if (agent === 'opencode') {
    return (
      <div className="flex flex-col gap-5">
        <GuideStep number={1} title={t('cn.oc_step1_title')} description={t('cn.oc_step1_desc', { path: ctx.configPath ?? '' })}>
          <CodeCard
            label={ctx.configPath ?? '~/.config/opencode/opencode.json'}
            code={buildOpenCodeConfig(ctx.origin, ctx.apiKey, ctx.model, ctx.models)}
          />
          <p className="text-[11px] text-muted-foreground">{t('cn.oc_env_note')}</p>
        </GuideStep>
        <GuideStep number={2} title={t('cn.oc_step2_title')} description={t('cn.oc_step2_desc', { model: ctx.model })} />
      </div>
    );
  }

  if (agent === 'openclaw') {
    return (
      <div className="flex flex-col gap-5">
        <GuideStep number={1} title={t('cn.claw_step1_title')} description={t('cn.claw_step1_desc', { path: ctx.configPath ?? '' })}>
          <CodeCard
            label={ctx.configPath ?? '~/.openclaw/openclaw.json'}
            code={buildOpenClawConfig(ctx.origin, ctx.apiKey, ctx.model, ctx.models)}
          />
          <p className="text-[11px] text-muted-foreground">{t('cn.claw_env_note')}</p>
        </GuideStep>
        <GuideStep number={2} title={t('cn.claw_step2_title')} description={t('cn.claw_step2_desc')}>
          <CodeCard label="OpenClaw CLI" code={'openclaw doctor\nopenclaw models list'} />
        </GuideStep>
      </div>
    );
  }

  if (agent === 'cursor') {
    return (
      <div className="flex flex-col gap-5">
        <GuideStep number={1} title={t('cn.cursor_step1_title')} description={t('cn.cursor_step1_desc')}>
          <FieldChecklist
            items={[
              { label: 'Override OpenAI Base URL', value: `${ctx.origin}/v1` },
              { label: 'OpenAI API Key', value: ctx.apiKey },
              { label: 'Custom Model ID', value: ctx.model },
            ]}
          />
        </GuideStep>
        <GuideStep number={2} title={t('cn.cursor_step2_title')} description={t('cn.cursor_step2_desc')} />
        <p className="text-[11px] text-muted-foreground">{t('cn.cursor_scope_note')}</p>
      </div>
    );
  }

  if (agent === 'cline') {
    return (
      <div className="flex flex-col gap-5">
        <GuideStep number={1} title={t('cn.cline_step1_title')} description={t('cn.cline_step1_desc')}>
          <FieldChecklist
            items={[
              { label: 'API Provider', value: 'Anthropic' },
              { label: 'Use custom base URL', value: ctx.origin },
              { label: 'Anthropic API Key', value: ctx.apiKey },
              { label: 'Model', value: ctx.model },
            ]}
          />
        </GuideStep>
        <GuideStep number={2} title={t('cn.cline_step2_title')} description={t('cn.cline_step2_desc')}>
          <FieldChecklist
            items={[
              { label: 'API Provider (Legacy)', value: 'OpenAI Compatible' },
              { label: 'Base URL', value: `${ctx.origin}/v1` },
              { label: 'API Key', value: ctx.apiKey },
              { label: 'Model ID', value: ctx.model },
            ]}
          />
        </GuideStep>
      </div>
    );
  }

  if (agent === 'dsh') {
    const credsPath =
      ctx.platform === 'windows' ? '%USERPROFILE%\\.dsh\\.credentials.yaml' : '~/.dsh/.credentials.yaml';
    return (
      <div className="flex flex-col gap-5">
        <GuideStep number={1} title={t('cn.dsh_step1_title')} description={t('cn.dsh_step1_desc', { path: ctx.configPath ?? '' })}>
          <CodeCard label={ctx.configPath ?? '~/.dsh/settings.yaml'} code={buildDshSettingsYaml(ctx.origin, ctx.models)} />
          <CodeCard label={credsPath} code={buildDshCredentialsYaml(ctx.apiKey)} />
        </GuideStep>
        <GuideStep number={2} title={t('cn.dsh_step2_title')} description={t('cn.dsh_step2_desc')}>
          <FieldChecklist
            items={[
              { label: 'Provider ID', value: 'norm' },
              { label: 'API URL', value: `${ctx.origin}/v1` },
              { label: 'API protocol', value: 'openai-responses' },
              { label: 'API Key', value: ctx.apiKey },
            ]}
          />
        </GuideStep>
      </div>
    );
  }

  const direct = buildDirectApiSnippets(ctx.origin, ctx.apiKey, ctx.model);
  return (
    <div className="flex flex-col gap-5">
      <GuideStep number={1} title={t('cn.api_step1_title')} description={t('cn.api_step1_desc')}>
        <div className="grid gap-3 lg:grid-cols-2">
          <CodeCard label="GET /v1/models" code={direct.models} />
          <CodeCard label="GET /v1/consumer" code={direct.selfCheck} />
        </div>
      </GuideStep>
      <GuideStep number={2} title={t('cn.api_step2_title')} description={t('cn.api_step2_desc')}>
        <div className="grid gap-3 lg:grid-cols-2">
          <CodeCard
            label="OpenAI Responses · POST /v1/responses"
            badge={t('cn.direct_recommended')}
            badgeVariant="default"
            code={direct.openaiResponses}
          />
          <CodeCard label="Anthropic Messages · POST /v1/messages" code={direct.anthropicMessages} />
          <CodeCard label="Google Gemini · POST /v1/models/{model}:generateContent" code={direct.googleGemini} />
          <CodeCard
            label="OpenAI Chat · POST /v1/chat/completions"
            badge={t('cn.direct_legacy')}
            badgeVariant="outline"
            code={direct.openaiChat}
          />
        </div>
      </GuideStep>
    </div>
  );
}

function EndpointSummary({
  baseUrl,
  endpointPath,
  thirdLabel,
  thirdValue,
}: {
  baseUrl: string;
  endpointPath: string;
  thirdLabel: string;
  thirdValue: string;
}) {
  const { t } = useI18n();
  const rows = [
    { label: t('cn.meta_base_url'), value: baseUrl },
    { label: t('cn.meta_endpoint'), value: endpointPath },
    { label: thirdLabel, value: thirdValue },
  ];

  return (
    <dl className="grid gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-3">
      {rows.map((row) => (
        <div key={row.label} className="flex items-start justify-between gap-2 bg-background px-3 py-2.5">
          <div className="min-w-0">
            <dt className="text-[11px] text-muted-foreground">{row.label}</dt>
            <dd className="mt-0.5 font-mono text-xs break-all text-foreground">{row.value}</dd>
          </div>
          <CopyIconButton value={row.value} />
        </div>
      ))}
    </dl>
  );
}

function GuideStep({
  number,
  title,
  description,
  children,
}: {
  number: number;
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="grid gap-2.5 sm:grid-cols-[1.5rem_minmax(0,1fr)]">
      <span className="flex size-6 items-center justify-center rounded-md bg-muted text-xs font-semibold text-foreground tabular-nums">
        {number}
      </span>
      <div className="flex min-w-0 flex-col gap-2.5">
        <div>
          <h3 className="text-xs font-semibold text-foreground">{title}</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>
        {children}
      </div>
    </div>
  );
}

function FieldChecklist({ items }: { items: Array<{ label: string; value: string }> }) {
  return (
    <dl className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-muted/20">
      {items.map((item) => (
        <div key={item.label} className="flex items-center justify-between gap-3 px-3 py-2">
          <div className="min-w-0">
            <dt className="text-[11px] text-muted-foreground">{item.label}</dt>
            <dd className="mt-0.5 font-mono text-xs break-all text-foreground">{item.value}</dd>
          </div>
          <CopyIconButton value={item.value} />
        </div>
      ))}
    </dl>
  );
}

function CodeCard({
  label,
  code,
  badge,
  badgeVariant = 'secondary',
}: {
  label: string;
  code: string;
  badge?: string;
  badgeVariant?: 'default' | 'secondary' | 'outline';
}) {
  const { t } = useI18n();
  const guide = useGuideOptional();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      guide?.markConnectConfigured();
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板权限被拒绝时不伪造成功状态。
    }
  };

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-muted/35">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-mono text-[11px] text-muted-foreground">{label}</span>
          {badge ? (
            <Badge variant={badgeVariant} className="h-4 shrink-0 px-1.5 text-[10px]">
              {badge}
            </Badge>
          ) : null}
        </div>
        <Button variant="ghost" size="xs" onClick={() => void copy()}>
          {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
          {copied ? t('action.copied') : t('action.copy')}
        </Button>
      </div>
      <pre className="max-h-96 overflow-auto p-3 font-mono text-xs leading-relaxed text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function CopyIconButton({ value }: { value: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板不可用时保持原状。
    }
  };

  return (
    <Button
      variant="ghost"
      size="icon-xs"
      onClick={() => void copy()}
      aria-label={copied ? t('action.copied') : t('action.copy')}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}
