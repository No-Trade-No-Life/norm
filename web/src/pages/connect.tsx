import {
  CheckIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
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
import { useI18n } from '../i18n';
import {
  AGENT_IDS,
  AGENT_META,
  AGENT_PLATFORMS,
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
 * 顶部工作台统一管理本次接入所需的密钥（可一键为当前 Agent 现铸一把专用 `sk-norm-…`、
 * 或贴入已有密钥，仅存 React 内存，刷新即清）、默认模型（读取账户真实可选模型目录）与目标操作系统；
 * 下方所有 Tab 里的配置文件、Shell 命令与 GUI 字段随工作台实时联动更新。
 */
export function ConnectPage() {
  const { t } = useI18n();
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
    () => pickModelList(chatModels, activeModel, meta.defaultModel, 6),
    [chatModels, activeModel, meta.defaultModel],
  );

  const selectAgent = (next: string) => {
    const resolved = resolveAgentId(next);
    setSearchParams({ agent: resolved }, { replace: true });
  };

  const mintKey = async () => {
    setMintError(null);
    const existingNames = (consumers.data?.items ?? []).map((item) => item.name);
    const name = nextConsumerName(meta.consumerName, existingNames);
    try {
      const created = await createConsumer.mutateAsync({ name });
      setApiKeyInput(created.key);
      setShowKey(true);
      setMintedNotice({ name: created.name, hint: created.key_hint });
    } catch (caught) {
      setMintError((caught as Error).message);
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
                disabled={createConsumer.isPending}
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

      <Tabs value={agent} onValueChange={(value) => selectAgent(String(value))} className="flex flex-col gap-3">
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
          <CodeCard label={ctx.configPath ?? '~/.codex/config.toml'} code={buildCodexToml(ctx.origin, ctx.model)} />
        </GuideStep>
        <GuideStep number={2} title={t('cn.codex_step2_title')} description={t('cn.codex_step2_desc')}>
          <CodeCard label={shellLabel} code={buildCodexEnv(ctx.apiKey, ctx.platform)} />
          <p className="text-[11px] text-muted-foreground">{t('cn.codex_inline_note')}</p>
        </GuideStep>
        <GuideStep number={3} title={t('cn.codex_step3_title')} description={t('cn.codex_step3_desc')}>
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
            code={buildOpenClawConfig(ctx.origin, ctx.model, ctx.models)}
          />
        </GuideStep>
        <GuideStep number={2} title={t('cn.claw_step2_title')} description={t('cn.claw_step2_desc')}>
          <CodeCard label={shellLabel} code={buildOpenClawEnv(ctx.apiKey, ctx.platform)} />
        </GuideStep>
        <GuideStep number={3} title={t('cn.claw_step3_title')} description={t('cn.claw_step3_desc')}>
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
              { label: 'API Provider', value: 'OpenAI Compatible' },
              { label: 'Base URL', value: `${ctx.origin}/v1` },
              { label: 'API Key', value: ctx.apiKey },
              { label: 'Model ID', value: ctx.model },
            ]}
          />
        </GuideStep>
        <GuideStep number={2} title={t('cn.cline_step2_title')} description={t('cn.cline_step2_desc')} />
      </div>
    );
  }

  if (agent === 'dsh') {
    const credsPath =
      ctx.platform === 'windows' ? '%USERPROFILE%\\.dsh\\.credentials.yaml' : '~/.dsh/.credentials.yaml';
    return (
      <div className="flex flex-col gap-5">
        <GuideStep number={1} title={t('cn.dsh_step1_title')} description={t('cn.dsh_step1_desc')}>
          <FieldChecklist
            items={[
              { label: 'Provider ID', value: 'norm' },
              { label: 'API URL', value: `${ctx.origin}/v1` },
              { label: 'API protocol', value: 'openai-responses' },
              { label: 'API Key', value: ctx.apiKey },
            ]}
          />
        </GuideStep>
        <GuideStep number={2} title={t('cn.dsh_step2_title')} description={t('cn.dsh_step2_desc', { path: ctx.configPath ?? '' })}>
          <CodeCard label={ctx.configPath ?? '~/.dsh/settings.yaml'} code={buildDshSettingsYaml(ctx.origin, ctx.models)} />
          <CodeCard label={credsPath} code={buildDshCredentialsYaml(ctx.apiKey)} />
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
          <CodeCard label="OpenAI Chat · POST /v1/chat/completions" code={direct.openaiChat} />
          <CodeCard label="OpenAI Responses · POST /v1/responses" code={direct.openaiResponses} />
          <CodeCard label="Anthropic Messages · POST /v1/messages" code={direct.anthropicMessages} />
          <CodeCard label="Google Gemini · POST /v1/models/{model}:generateContent" code={direct.googleGemini} />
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

function CodeCard({ label, code }: { label: string; code: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板权限被拒绝时不伪造成功状态。
    }
  };

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-muted/35">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-1.5">
        <span className="truncate font-mono text-[11px] text-muted-foreground">{label}</span>
        <Button variant="ghost" size="xs" onClick={() => void copy()}>
          {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
          {copied ? t('action.copied') : t('action.copy')}
        </Button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-foreground">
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
