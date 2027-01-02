import { ArrowLeftIcon, PlusIcon, RefreshCwIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { ProviderPresetPicker, SelectedProviderBanner } from '../components/provider-preset-picker';
import { ProviderProxyDialog, ProxyTestControl } from '../components/provider-proxy-dialog';
import { UpstreamProxyFormDialog } from '../components/upstream-proxy-dialog';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Switch } from '../components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useI18n } from '../i18n';
import {
  useCreateProvider,
  useExchangeOAuth,
  usePollCopilotDevice,
  usePollXaiDevice,
  useProtocols,
  useProviderBalance,
  useProviders,
  useResetProviderCooldown,
  useRevokeProvider,
  useSetEnabled,
  useStartCopilotDevice,
  useStartXaiDevice,
  useStartOAuth,
  useUpdateProvider,
  useUpstreamProxies,
} from '../queries';
import type { CopyKey } from '../copy';
import type { Provider, ProviderQuotaWindow } from '../types';
import { latency, providerName, safeHost, when } from '../lib/format';
import { protocolLabel } from '../lib/labels';
import { buildProviderPresets, findPresetForProtocol, type ProviderPreset } from '../lib/provider-presets';

const PROTOCOL_HINTS: Record<string, CopyKey> = {
  'openai-chat': 'pr.protocol_hint_openai-chat',
  deepseek: 'pr.protocol_hint_deepseek',
  'opencode-go': 'pr.protocol_hint_opencode-go',
  'openai-oauth': 'pr.protocol_hint_openai-oauth',
  qwen: 'pr.protocol_hint_qwen',
  naive: 'pr.protocol_hint_naive',
  elevenlabs: 'pr.protocol_hint_elevenlabs',
  'edge-tts': 'pr.protocol_hint_edge-tts',
  'github-copilot': 'pr.protocol_hint_github-copilot',
  'xai-oauth': 'pr.protocol_hint_xai-oauth',
  'openai-audio': 'pr.protocol_hint_openai-audio',
  'openai-search': 'pr.protocol_hint_openai-search',
  pixverse: 'pr.protocol_hint_pixverse',
  'sand-ai': 'pr.protocol_hint_sand-ai',
  'sand-ai-cn': 'pr.protocol_hint_sand-ai-cn',
  derouter: 'pr.protocol_hint_derouter',
  zerouter: 'pr.protocol_hint_zerouter',
  aihubmix: 'pr.protocol_hint_aihubmix',
  sub2api: 'pr.protocol_hint_sub2api',
  'new-api': 'pr.protocol_hint_new-api',
  typesafe: 'pr.protocol_hint_typesafe',
  minimax: 'pr.protocol_hint_minimax',
  'minimax-intl': 'pr.protocol_hint_minimax-intl',
  moonshot: 'pr.protocol_hint_moonshot',
  'moonshot-intl': 'pr.protocol_hint_moonshot-intl',
  zhipu: 'pr.protocol_hint_zhipu',
  'z-ai': 'pr.protocol_hint_z-ai',
  volcengine: 'pr.protocol_hint_volcengine',
  qianfan: 'pr.protocol_hint_qianfan',
  hunyuan: 'pr.protocol_hint_hunyuan',
  stepfun: 'pr.protocol_hint_stepfun',
  'xiaomi-mimo': 'pr.protocol_hint_xiaomi-mimo',
  longcat: 'pr.protocol_hint_longcat',
  'ant-ling': 'pr.protocol_hint_ant-ling',
};

function protocolHintKey(protocol: string): CopyKey {
  return PROTOCOL_HINTS[protocol] ?? 'pr.protocol_hint_generic';
}

const MIN_PRIORITY = -1000;
const MAX_PRIORITY = 1000;

const PRIORITY_PRESETS: ReadonlyArray<{ value: number; labelKey: CopyKey }> = [
  { value: 10, labelKey: 'pr.priority_preset_high' },
  { value: 0, labelKey: 'pr.priority_preset_default' },
  { value: -10, labelKey: 'pr.priority_preset_fallback' },
];

/** 解析优先级输入：空白视作 0；仅接受合法整数（支持负数），否则返回 null。 */
function parsePriorityInput(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed === '') return 0;
  if (!/^-?\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < MIN_PRIORITY || value > MAX_PRIORITY) return null;
  return value;
}

function PriorityField({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const { t } = useI18n();
  const parsed = parsePriorityInput(value);
  return (
    <div className="flex flex-col gap-1.5">
      <Label>{t('pr.field_priority')}</Label>
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          className="w-24 font-mono tabular-nums"
          type="text"
          inputMode="numeric"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder="0"
          spellCheck={false}
          aria-label={t('pr.field_priority')}
        />
        {PRIORITY_PRESETS.map((preset) => (
          <Button
            key={preset.value}
            type="button"
            size="sm"
            variant={parsed === preset.value ? 'default' : 'outline'}
            onClick={() => onChange(String(preset.value))}
          >
            {t(preset.labelKey)}
          </Button>
        ))}
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_priority_hint')}</p>
    </div>
  );
}

export function ProvidersPage() {
  const { t, lang } = useI18n();
  const providers = useProviders(true);
  const protocols = useProtocols();
  const setEnabled = useSetEnabled();
  const resetCooldown = useResetProviderCooldown();
  const revoke = useRevokeProvider();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Provider | null>(null);
  const [balanceTarget, setBalanceTarget] = useState<Provider | null>(null);
  const [proxyTarget, setProxyTarget] = useState<Provider | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const items = providers.data?.items ?? [];
  const balanceSupported = new Set((protocols.data ?? []).filter((schema) => schema.balance === true).map((schema) => schema.protocol));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('pr.title')}
        description={t('pr.desc')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" render={<Link to="/proxies" />}>
              {t('pr.field_proxy_manage')}
            </Button>
            <Button data-guide="btn-new-provider" onClick={() => setDialogOpen(true)}>
              <PlusIcon />
              {t('action.new_provider')}
            </Button>
          </div>
        }
      />

      <Section bodyClassName="p-0">
        {providers.isPending ? (
          <SkeletonRows rows={4} cols={6} />
        ) : providers.isError ? (
          <div className="p-3">
            <ErrorNote title={t('common.error')} message={(providers.error as Error).message} />
          </div>
        ) : items.length === 0 ? (
          <Empty className="border-0">{t('pr.empty')}</Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('pr.col_label')}</TableHead>
                <TableHead className="hidden xl:table-cell">{t('pr.col_base_url')}</TableHead>
                <TableHead className="hidden md:table-cell">{t('pr.col_protocol')}</TableHead>
                <TableHead className="hidden lg:table-cell">{t('pr.col_hint')}</TableHead>
                <TableHead title={t('pr.priority_tooltip')}>{t('pr.col_priority')}</TableHead>
                <TableHead>{t('pr.col_enabled')}</TableHead>
                <TableHead className="text-right">{t('pr.col_actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item, idx) => (
                <ProviderRow
                  key={item.id}
                  item={item}
                  isGuideTarget={idx === 0}
                  confirming={confirmId === item.id}
                  onConfirm={(value) => setConfirmId(value ? item.id : null)}
                  canCheckBalance={balanceSupported.has(item.protocol)}
                  onCheckBalance={() => setBalanceTarget(item)}
                  onCheckProxy={() => setProxyTarget(item)}
                  onEdit={() => setEditing(item)}
                  onToggleEnabled={(value) => setEnabled.mutate({ id: item.id, enabled: value })}
                  cooldownBusy={resetCooldown.isPending}
                  onResetCooldown={() => resetCooldown.mutate(item.id)}
                  onRevoke={() => {
                    revoke.mutate(item.id, { onSettled: () => setConfirmId(null) });
                  }}
                  lang={lang}
                />
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      {setEnabled.isError ? <ErrorNote title={t('common.error')} message={(setEnabled.error as Error).message} /> : null}
      {resetCooldown.isError ? <ErrorNote title={t('common.error')} message={(resetCooldown.error as Error).message} /> : null}
      {revoke.isError ? <ErrorNote title={t('common.error')} message={(revoke.error as Error).message} /> : null}

      <NewProviderDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onCreated={() => {
          setDialogOpen(false);
        }}
      />

      {/* 以 key 重挂载：换一条就重新读一次已保存的配置，不残留上一条的草稿。 */}
      {editing ? <EditProviderDialog key={editing.id} provider={editing} onClose={() => setEditing(null)} /> : null}
      {balanceTarget ? <ProviderBalanceDialog key={balanceTarget.id} provider={balanceTarget} onClose={() => setBalanceTarget(null)} /> : null}
      {proxyTarget ? (
        <ProviderProxyDialog
          key={proxyTarget.id}
          provider={proxyTarget}
          onClose={() => setProxyTarget(null)}
          onEdit={() => setEditing(proxyTarget)}
        />
      ) : null}

    </div>
  );
}

function ProviderRow({
  item,
  isGuideTarget,
  lang,
  confirming,
  canCheckBalance,
  onConfirm,
  onCheckBalance,
  onCheckProxy,
  onEdit,
  onToggleEnabled,
  cooldownBusy,
  onResetCooldown,
  onRevoke,
}: {
  item: Provider;
  isGuideTarget?: boolean;
  lang: 'zh' | 'en';
  confirming: boolean;
  canCheckBalance: boolean;
  cooldownBusy: boolean;
  onConfirm: (value: boolean) => void;
  onCheckBalance: () => void;
  onCheckProxy: () => void;
  onEdit: () => void;
  onToggleEnabled: (value: boolean) => void;
  onResetCooldown: () => void;
  onRevoke: () => void;
}) {
  const { t } = useI18n();
  const coolingUntil = item.cooldown_until;
  const cooling = coolingUntil !== null && coolingUntil > Math.floor(Date.now() / 1000);
  const permanentCooldown = cooling && coolingUntil >= 4_102_444_800;
  const cooldownTitle = cooling
    ? [
        permanentCooldown
          ? t('pr.cooldown_permanent_title')
          : t('pr.cooldown_until', { time: when(coolingUntil) }),
        item.cooldown_reason,
      ]
        .filter(Boolean)
        .join(' — ')
    : undefined;
  const hasProxy = item.mine && Boolean(item.proxy_hint);
  const hasProxyError =
    hasProxy &&
    (item.proxy_status === 'error' ||
      (cooling && (item.cooldown_reason ?? '').includes('proxy_error:')));
  const proxyReason =
    item.proxy_error ??
    (cooling && (item.cooldown_reason ?? '').includes('proxy_error:') ? item.cooldown_reason : null);
  const exitHint = item.proxy_exit_ip
    ? [
        item.proxy_exit_ip,
        item.proxy_exit_intel?.country_code,
        item.proxy_exit_intel?.purity_score !== null && item.proxy_exit_intel?.purity_score !== undefined
          ? t('px.exit_purity_short', { score: item.proxy_exit_intel.purity_score })
          : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : null;
  const proxyBadgeTitle = hasProxy
    ? [
        item.proxy_label,
        item.proxy_hint,
        exitHint,
        item.proxy_checked_at ? when(item.proxy_checked_at) : null,
        proxyReason,
      ]
        .filter(Boolean)
        .join(' — ')
    : undefined;

  return (
    <TableRow>
      <TableCell className="font-medium">
        <div className="flex flex-col gap-0.5">
          <span className="flex flex-wrap items-center gap-1.5">
            {providerName(item.label, safeHost(item.base_url))}
            {hasProxyError ? (
              <Badge
                variant="destructive"
                className="cursor-pointer font-normal"
                title={proxyBadgeTitle}
                onClick={onCheckProxy}
              >
                {t('pr.proxy_error_badge')}
              </Badge>
            ) : hasProxy ? (
              <Badge
                variant={item.proxy_status === 'ok' ? 'secondary' : 'outline'}
                className="cursor-pointer font-normal"
                title={proxyBadgeTitle}
                onClick={onCheckProxy}
              >
                {item.proxy_status === 'ok' ? t('pr.proxy_ok_badge') : t('pr.proxy_badge')}
              </Badge>
            ) : null}
            {cooling ? (
              <Badge variant="destructive" className="font-normal" title={cooldownTitle}>
                {permanentCooldown ? t('pr.cooldown_permanent_badge') : t('pr.cooldown_badge')}
              </Badge>
            ) : null}
            {item.models_count > 0 ? (
              <Badge variant="outline" className="font-normal">
                {t('pr.models_count', { count: item.models_count })}
              </Badge>
            ) : null}
          </span>
          {hasProxyError && proxyReason ? (
            <span
              className="max-w-60 cursor-pointer truncate text-[11px] font-normal text-destructive hover:underline" onClick={onCheckProxy}
              title={proxyReason}
            >
              {proxyReason}
            </span>
          ) : null}
        </div>
      </TableCell>
      <TableCell className="hidden max-w-44 xl:table-cell">
        <span className="block truncate font-mono text-xs text-muted-foreground" title={item.base_url}>
          {item.base_url}
        </span>
      </TableCell>
      <TableCell className="hidden md:table-cell">
        <Badge variant="outline" className="font-normal">
          {protocolLabel(item.protocol, lang)}
        </Badge>
      </TableCell>
      <TableCell className="hidden lg:table-cell">
        <code className="text-xs">{item.key_hint}</code>
      </TableCell>
      <TableCell>
        {item.priority > 0 ? (
          <Badge variant="secondary" className="font-mono font-normal tabular-nums" title={t('pr.priority_tooltip')}>
            +{item.priority}
          </Badge>
        ) : item.priority < 0 ? (
          <Badge variant="outline" className="font-mono font-normal tabular-nums text-muted-foreground" title={t('pr.priority_tooltip')}>
            {item.priority}
          </Badge>
        ) : (
          <span className="font-mono text-xs tabular-nums text-muted-foreground" title={t('pr.priority_tooltip')}>
            0
          </span>
        )}
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <Switch
            checked={item.enabled === 1}
            onCheckedChange={onToggleEnabled}
            aria-label={t('pr.col_enabled')}
          />
          <span className="hidden text-[11px] whitespace-nowrap text-muted-foreground 2xl:inline">
            {item.enabled === 1 ? t('pr.enabled_on') : t('pr.enabled_off')}
          </span>
        </div>
      </TableCell>
      <TableCell className="text-right">
        <div className="flex items-center justify-end gap-1">
          {cooling ? (
            <Button
              variant="outline"
              size="sm"
              className="whitespace-nowrap"
              disabled={cooldownBusy}
              onClick={onResetCooldown}
              title={cooldownTitle}
            >
              {t('pr.cooldown_reset')}
            </Button>
          ) : null}
          {hasProxy ? (
            <Button
              variant={hasProxyError ? 'destructive' : 'ghost'}
              size="sm"
              className="whitespace-nowrap"
              onClick={onCheckProxy}
              title={proxyBadgeTitle}
            >
              {t('pr.proxy_action')}
            </Button>
          ) : null}
          {canCheckBalance ? (
            <Button variant="ghost" size="sm" className="whitespace-nowrap" onClick={onCheckBalance}>
              {t('pr.balance_action')}
            </Button>
          ) : null}
          {/* 清单是单独一页：几百个模型名与勾选屏不该挤在这张表的一个格子里。 */}
          <Button
            variant="ghost"
            size="sm"
            data-guide={isGuideTarget ? 'btn-provider-models' : undefined}
            className="whitespace-nowrap"
            render={<Link to={`/providers/${item.id}/models`} />}
          >
            {t('pr.models_action')}
          </Button>
          <Button variant="ghost" size="sm" className="whitespace-nowrap" onClick={onEdit}>
            {t('action.edit')}
          </Button>
          <Button
            variant={confirming ? 'destructive' : 'ghost'}
            size="sm"
            className="whitespace-nowrap"
            onClick={() => (confirming ? onRevoke() : onConfirm(true))}
          >
            {confirming ? t('action.revoke_confirm') : t('action.revoke')}
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}

/**
 * 「连接」这一步：OpenAI OAuth 的凭据不是一把能贴的 API key，而是一对会过期的令牌。
 *
 * 两步手势（与那批走 Codex 的客户端一致）：点开授权页 → 登录 → 浏览器停在
 * `http://localhost:1455/auth/callback?code=…`（那台机器上没有服务在听，页面是打不开的，
 * 但地址栏里已经有 code）→ 把整行贴回来。PKCE 的 verifier 与 state 只活在这个组件的状态里：
 * 服务端不存流程表，换币时再由这里送回去。state 对不上就不换——那是「这次回调不是为这次
 * 授权来的」唯一一条可判的信号。
 */
function OAuthConnect({ onConnected }: { onConnected: (providerKey: string) => void }) {
  const { t } = useI18n();
  const start = useStartOAuth();
  const exchange = useExchangeOAuth();
  const [flow, setFlow] = useState<{ verifier: string; state: string } | null>(null);
  const [callbackUrl, setCallbackUrl] = useState('');
  const [accountId, setAccountId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const openAuthorize = async () => {
    setError(null);
    setAccountId(null);
    try {
      const started = await start.mutateAsync();
      setFlow({ verifier: started.verifier, state: started.state });
      // 新标签页打开：verifier 必须留在这个对话框里，所以不能就地跳转。
      window.open(started.authorize_url, '_blank', 'noopener');
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  const finish = async () => {
    setError(null);
    if (flow === null) {
      setError(t('pr.oauth_need_start'));
      return;
    }
    let code = '';
    let state = '';
    try {
      const url = new URL(callbackUrl.trim());
      code = url.searchParams.get('code') ?? '';
      state = url.searchParams.get('state') ?? '';
    } catch {
      setError(t('pr.oauth_url_invalid'));
      return;
    }
    if (!code) {
      setError(t('pr.oauth_url_invalid'));
      return;
    }
    if (state !== flow.state) {
      setError(t('pr.oauth_state_mismatch'));
      return;
    }
    try {
      const result = await exchange.mutateAsync({ code, verifier: flow.verifier });
      setAccountId(result.account_id);
      onConnected(result.provider_key);
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <Label>{t('pr.field_key')}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={() => void openAuthorize()} disabled={start.isPending}>
          {start.isPending ? t('pr.oauth_starting') : t('pr.oauth_start')}
        </Button>
        {accountId ? (
          <span className="text-xs text-muted-foreground">{t('pr.oauth_connected', { account: accountId })}</span>
        ) : null}
      </div>
      {flow === null ? null : (
        <>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.oauth_hint')}</p>
          <Input
            value={callbackUrl}
            onChange={(event) => setCallbackUrl(event.target.value)}
            placeholder={t('pr.oauth_paste_placeholder')}
            spellCheck={false}
          />
          <div>
            <Button size="sm" onClick={() => void finish()} disabled={exchange.isPending || callbackUrl.trim() === ''}>
              {exchange.isPending ? t('pr.oauth_finishing') : t('pr.oauth_finish')}
            </Button>
          </div>
        </>
      )}
      {error ? <ErrorNote message={error} /> : null}
      <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.oauth_credential_hint')}</p>
    </div>
  );
}

/**
 * 「连接 GitHub」：Copilot 的凭据是一次 GitHub 设备码授权的产物（`ghu_…`），不是一把能贴的
 * API key——换令牌的端点只认它认得的 GitHub App 发的令牌，PAT（`ghp_` / `github_pat_`）一律
 * 换不出来。所以这条路必须自己走一次 OAuth，而不是让人去别处弄一枚 token 回来贴。
 *
 * 手势与 `OAuthConnect` 不同，边界一样：服务端只替浏览器打两次 GitHub（GitHub 不给 CORS），
 * `device_code` 只活在这个组件的状态里——没有流程表落库，也没有过期清理。
 */
function CopilotConnect({ onConnected }: { onConnected: (providerKey: string) => void }) {
  const { t } = useI18n();
  const start = useStartCopilotDevice();
  const poll = usePollCopilotDevice();
  const [flow, setFlow] = useState<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    interval: number;
  } | null>(null);
  const [login, setLogin] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const openDevice = async () => {
    setError(null);
    setLogin(null);
    try {
      const started = await start.mutateAsync();
      setFlow({
        device_code: started.device_code,
        user_code: started.user_code,
        verification_uri: started.verification_uri,
        interval: started.interval,
      });
      // 新标签页打开授权页：device_code 必须留在这个对话框里，不能就地跳转。
      window.open(started.verification_uri, '_blank', 'noopener');
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  // 轮询：码还活着的时候按上游给的节奏问，成了就收工。组件卸载 / 换码时取消。
  useEffect(() => {
    if (flow === null) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const result = await poll.mutateAsync({ device_code: flow.device_code });
        if (cancelled) return;
        if (result.state === 'ok') {
          setLogin(result.login);
          setFlow(null);
          onConnected(result.provider_key);
          return;
        }
        if (result.state === 'pending') {
          timer = window.setTimeout(() => void tick(), flow.interval * 1000);
          return;
        }
        if (result.state === 'slow_down') {
          timer = window.setTimeout(() => void tick(), result.retry_after_seconds * 1000);
          return;
        }
        setError(result.message);
        setFlow(null);
      } catch (caught) {
        if (cancelled) return;
        setError((caught as Error).message);
        setFlow(null);
      }
    };
    timer = window.setTimeout(() => void tick(), flow.interval * 1000);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [flow]);

  return (
    <div className="flex flex-col gap-1.5">
      <Label>{t('pr.field_key')}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void openDevice()}
          disabled={start.isPending || flow !== null}
        >
          {start.isPending ? t('pr.copilot_starting') : flow === null ? t('pr.copilot_connect') : t('pr.copilot_pending')}
        </Button>
        {login ? (
          <span className="text-xs text-muted-foreground">{t('pr.copilot_connected', { account: login })}</span>
        ) : null}
      </div>
      {flow === null ? null : (
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {t('pr.copilot_code_hint', { code: flow.user_code, url: flow.verification_uri })}
        </p>
      )}
      {error ? <ErrorNote message={error} /> : null}
      <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.copilot_credential_hint')}</p>
    </div>
  );
}

/**
 * 「连接 xAI / Grok」：通过 RFC 8628 设备码授权连接个人 SuperGrok / X Premium+ 订阅。
 * 优先打开带 user_code 的 `verification_uri_complete` 一键直达授权页，同时展示用户码供核对。
 */
function XaiOAuthConnect({ onConnected }: { onConnected: (providerKey: string) => void }) {
  const { t } = useI18n();
  const start = useStartXaiDevice();
  const poll = usePollXaiDevice();
  const [flow, setFlow] = useState<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string | null;
    interval: number;
  } | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const openDevice = async () => {
    setError(null);
    setAccount(null);
    try {
      const started = await start.mutateAsync();
      setFlow({
        device_code: started.device_code,
        user_code: started.user_code,
        verification_uri: started.verification_uri,
        verification_uri_complete: started.verification_uri_complete,
        interval: started.interval,
      });
      window.open(started.verification_uri_complete ?? started.verification_uri, '_blank', 'noopener');
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  useEffect(() => {
    if (flow === null) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const result = await poll.mutateAsync({ device_code: flow.device_code });
        if (cancelled) return;
        if (result.state === 'ok') {
          setAccount(result.label ?? result.account_id ?? 'xAI');
          setFlow(null);
          onConnected(result.provider_key);
          return;
        }
        if (result.state === 'pending') {
          timer = window.setTimeout(() => void tick(), flow.interval * 1000);
          return;
        }
        if (result.state === 'slow_down') {
          timer = window.setTimeout(() => void tick(), result.retry_after_seconds * 1000);
          return;
        }
        setFlow(null);
        setError(result.message);
      } catch (caught) {
        if (cancelled) return;
        setFlow(null);
        setError((caught as Error).message);
      }
    };
    timer = window.setTimeout(() => void tick(), flow.interval * 1000);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [flow]);

  return (
    <div className="flex flex-col gap-1.5">
      <Label>{t('pr.field_key')}</Label>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void openDevice()}
          disabled={start.isPending || flow !== null}
        >
          {start.isPending ? t('pr.xai_starting') : flow === null ? t('pr.xai_connect') : t('pr.xai_pending')}
        </Button>
        {flow !== null ? (
          <a
            href={flow.verification_uri_complete ?? flow.verification_uri}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-primary underline underline-offset-2"
          >
            {t('pr.xai_open_link')}
          </a>
        ) : null}
        {account ? (
          <span className="text-xs text-muted-foreground">{t('pr.xai_connected', { account })}</span>
        ) : null}
      </div>
      {flow === null ? null : (
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {t('pr.xai_code_hint', { code: flow.user_code, url: flow.verification_uri })}
        </p>
      )}
      {error ? <ErrorNote message={error} /> : null}
      <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.xai_credential_hint')}</p>
    </div>
  );
}

/**
 * 新建上游：**先选协议**，字段跟着协议走，最后才是「是否公开」。
 *
 * 「Base URL + API key」是协议的一部分，不是两个可以自由组合的输入框：通用的四条方言
 * 要你填自己的上游地址，`deepseek` 的地址是官方固定值、只要密钥。字段集合由
 * `GET /api/v1/protocols` 给出，前端不留第二份判断。
 */
const PROXY_NONE_VALUE = '__none__';

/**
 * 上游配置里的代理节点选择器：从用户已保存的 `upstream_proxies` 节点中选择链接，
 * 并提供内联「新建代理节点」弹窗（创建后自动选中，不打断当前上游表单）与即时测试。
 */
function ProviderProxySelectField({
  proxyId,
  onChange,
  baseUrl,
  protocol,
  required = false,
}: {
  proxyId: string | null;
  onChange: (next: string | null) => void;
  baseUrl?: string;
  protocol?: string;
  required?: boolean;
}) {
  const { t } = useI18n();
  const proxies = useUpstreamProxies(true);
  const [creatingProxy, setCreatingProxy] = useState(false);

  const items = proxies.data?.items ?? [];
  const selected = proxyId ? (items.find((item) => item.id === proxyId) ?? null) : null;
  const selectValue = proxyId && items.some((item) => item.id === proxyId) ? proxyId : PROXY_NONE_VALUE;
  const selectItems = [
    {
      value: PROXY_NONE_VALUE,
      label: required ? t('pr.field_proxy_select_required') : t('pr.field_proxy_select_none'),
    },
    ...items.map((item) => ({
      value: item.id,
      label: item.label ? `${item.label} (${item.proxy_hint})` : item.proxy_hint,
    })),
  ];

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label>{required ? t('pr.field_proxy_required') : t('pr.field_proxy')}</Label>
        <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => setCreatingProxy(true)}>
          <PlusIcon className="size-3.5" />
          {t('pr.field_proxy_add_inline')}
        </Button>
      </div>
      <Select
        value={selectValue}
        onValueChange={(value) => {
          const next = String(value);
          onChange(next === PROXY_NONE_VALUE ? null : next);
        }}
        items={selectItems}
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {selectItems.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {selected && selected.status === 'error' && selected.error ? (
        <ErrorNote
          title={t('pr.proxy_error_title')}
          message={t('pr.proxy_current_error', { reason: selected.error })}
        />
      ) : null}
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        {required
          ? t('pr.field_proxy_required_hint')
          : items.length === 0
            ? t('pr.field_proxy_empty_hint')
            : t('pr.field_proxy_select_hint')}
      </p>
      {proxyId ? <ProxyTestControl proxyId={proxyId} baseUrl={baseUrl} protocol={protocol} /> : null}
      {creatingProxy ? (
        <UpstreamProxyFormDialog
          proxy={null}
          baseUrl={baseUrl}
          protocol={protocol}
          onClose={() => setCreatingProxy(false)}
          onCreated={(created) => onChange(created.id)}
        />
      ) : null}
    </div>
  );
}

function NewProviderDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (value: boolean) => void;
  onCreated: () => void;
}) {
  const { t, lang } = useI18n();
  const create = useCreateProvider();
  const protocols = useProtocols();

  const [step, setStep] = useState<'pick' | 'configure'>('pick');
  const [selectedPreset, setSelectedPreset] = useState<ProviderPreset | null>(null);
  const [protocol, setProtocol] = useState<string>('openai-responses');
  const [providerKey, setProviderKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [label, setLabel] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [priorityText, setPriorityText] = useState('0');
  const [proxyId, setProxyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const schemas = protocols.data ?? [];
  const presets = useMemo(() => buildProviderPresets(schemas), [schemas]);
  const schema = schemas.find((item) => item.protocol === protocol) ?? null;
  const activePreset = useMemo(
    () => selectedPreset ?? findPresetForProtocol(presets, protocol, baseUrl),
    [selectedPreset, presets, protocol, baseUrl],
  );
  const asksBaseUrl = schema?.fields.includes('base_url') === true;
  const asksKey = schema?.fields.includes('provider_key') === true;
  const requiresProxy = schema?.requires_proxy === true;
  const isPrefilledBrandUrl = Boolean(asksBaseUrl && activePreset?.defaultBaseUrl);

  const reset = () => {
    setStep('pick');
    setSelectedPreset(null);
    setProtocol('openai-responses');
    setLabel('');
    setProviderKey('');
    setBaseUrl('');
    setEnabled(true);
    setPriorityText('0');
    setProxyId(null);
    setError(null);
  };

  const handleOpenChange = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  const handleSelectPreset = (preset: ProviderPreset) => {
    setSelectedPreset(preset);
    setProtocol(preset.protocol);
    setBaseUrl(preset.defaultBaseUrl ?? '');
    setProviderKey('');
    setError(null);
    setStep('configure');
  };

  const submit = async () => {
    setError(null);
    // 只有真正决定「这条上游能不能用」的字段才拦人：标签不填就不填；免密钥协议不拦 provider_key。
    if ((asksKey && !providerKey.trim()) || (asksBaseUrl && !baseUrl.trim())) {
      setError(t('pr.missing'));
      return;
    }
    if (requiresProxy && !proxyId) {
      setError(t('pr.proxy_required_error', { protocol: protocolLabel(protocol, lang) }));
      return;
    }
    const priority = parsePriorityInput(priorityText);
    if (priority === null) {
      setError(t('pr.priority_invalid'));
      return;
    }
    try {
      // 明文密钥这一次经过请求体，服务端立刻用 Worker secret 封装，之后只剩提示。
      // base_url 只在协议要的时候才发：固定基址的协议不接受另一个地址。
      await create.mutateAsync({
        // 标签可选：留空就不发，服务端存「没有标签」，页面用主机名认这条上游。
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(asksKey ? { provider_key: providerKey.trim() } : {}),
        protocol,
        enabled,
        priority,
        ...(asksBaseUrl ? { base_url: baseUrl.trim() } : {}),
        ...(proxyId ? { proxy_id: proxyId } : {}),
      });
      reset();
      onCreated();
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className={step === 'pick' ? 'h-[min(42rem,calc(100dvh-2rem))] sm:h-[min(44rem,calc(100dvh-4rem))] sm:max-w-2xl' : 'sm:max-w-lg'}>
        <DialogHeader>
          <div className="flex items-center gap-2">
            <DialogTitle>{step === 'pick' ? t('pr.pick_title') : t('pr.new_title')}</DialogTitle>
            <Badge variant="outline" className="font-mono text-[10px] font-normal tabular-nums">
              {t('pr.step_indicator', { step: step === 'pick' ? 1 : 2 })}
            </Badge>
          </div>
          <DialogDescription>{step === 'pick' ? t('pr.pick_desc') : t('pr.new_desc')}</DialogDescription>
        </DialogHeader>

        {step === 'pick' ? (
          <>
            {protocols.isError ? <ErrorNote message={(protocols.error as Error).message} /> : null}
            {schemas.length === 0 && !protocols.isError ? (
              <DialogBody>
                <p className="py-8 text-center text-xs text-muted-foreground">{t('pr.protocol_loading')}</p>
              </DialogBody>
            ) : (
              <ProviderPresetPicker
                presets={presets}
                schemas={schemas}
                selectedId={selectedPreset?.id ?? null}
                onSelect={handleSelectPreset}
              />
            )}
            <DialogFooter>
              <Button variant="outline" onClick={() => handleOpenChange(false)}>
                {t('action.cancel')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogBody className="grid gap-3">
              {activePreset ? (
                <div className="flex flex-col gap-1.5">
                  <SelectedProviderBanner
                    preset={activePreset}
                    schema={schema ?? undefined}
                    onChangeProvider={() => {
                      setError(null);
                      setStep('pick');
                    }}
                  />
                  <p className="text-[11px] leading-relaxed text-muted-foreground">{t(protocolHintKey(protocol))}</p>
                  {/*
                    音频能力是协议的事实（`GET /api/v1/protocols` 的 audio），前端不留第二份判断。
                    `?? []` 不是防御性编程：那条公开读带 `max-age=60`，浏览器手里的响应可能比这份
                    前端还旧（新前端 + 旧响应），少读一个字段就够把整页打崩一次。
                  */}
                  {schema !== null && (schema.audio ?? []).length > 0 ? (
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      {t((schema.audio ?? []).includes('speech') ? 'pr.audio_hint' : 'pr.audio_hint_transcriptions')}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {protocols.isError ? <ErrorNote message={(protocols.error as Error).message} /> : null}

              {/* 协议 contextual 的一段：选完协议才存在，`deepseek` 与通用方言在这里分岔。 */}
              {schema === null ? (
                <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.protocol_loading')}</p>
              ) : (
                <>
                  {asksBaseUrl ? (
                    <div className="flex flex-col gap-1.5">
                      <Label>{t('pr.field_base_url')}</Label>
                      <Input
                        value={baseUrl}
                        onChange={(event) => setBaseUrl(event.target.value)}
                        placeholder={activePreset?.defaultBaseUrl ?? t('pr.field_base_url_placeholder')}
                        spellCheck={false}
                      />
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        {isPrefilledBrandUrl ? t('pr.prefilled_url_hint') : t('pr.field_base_url_hint')}
                      </p>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      <Label>{t('pr.field_base_url')}</Label>
                      <p className="rounded-md border border-border bg-muted/40 px-2 py-1.5 font-mono text-xs break-all">
                        {schema.base_url}
                      </p>
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        {t('pr.field_base_url_fixed', { protocol: protocolLabel(protocol, lang) })}
                      </p>
                    </div>
                  )}

                  {!asksKey ? (
                    <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_key_none')}</p>
                  ) : protocol === 'xai-oauth' ? (
                    <XaiOAuthConnect onConnected={setProviderKey} />
                  ) : schema.oauth_flow === 'device' ? (
                    <CopilotConnect onConnected={setProviderKey} />
                  ) : schema.oauth ? (
                    <OAuthConnect onConnected={setProviderKey} />
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      <Label>{t('pr.field_key')}</Label>
                      <Input
                        type="password"
                        value={providerKey}
                        onChange={(event) => setProviderKey(event.target.value)}
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_key_hint')}</p>
                    </div>
                  )}

                  {schema.stream_only ? (
                    <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.stream_only_hint')}</p>
                  ) : null}
                </>
              )}

              <ProviderProxySelectField
                proxyId={proxyId}
                onChange={(next) => {
                  setProxyId(next);
                  setError(null);
                }}
                baseUrl={asksBaseUrl ? baseUrl : (schema?.base_url ?? undefined)}
                protocol={protocol}
                required={requiresProxy}
              />

              <div className="flex flex-col gap-1.5">
                <Label>{t('pr.field_label')}</Label>
                <Input value={label} onChange={(event) => setLabel(event.target.value)} placeholder={t('pr.field_label_placeholder')} />
                <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_label_hint')}</p>
              </div>

              <PriorityField value={priorityText} onChange={setPriorityText} />

              <div className="flex items-center justify-between gap-3">
                <div className="flex flex-col gap-1">
                  <Label>{t('pr.field_enabled')}</Label>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_enabled_hint')}</p>
                </div>
                <Switch checked={enabled} onCheckedChange={setEnabled} aria-label={t('pr.field_enabled')} />
              </div>
            </DialogBody>

            {error ? (
              <div className="shrink-0">
                <ErrorNote message={error} />
              </div>
            ) : null}

            <DialogFooter className="sm:justify-between">
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  setError(null);
                  setStep('pick');
                }}
              >
                <ArrowLeftIcon />
                {t('pr.back_to_pick')}
              </Button>
              <div className="flex flex-col-reverse gap-2 sm:flex-row">
                <Button variant="outline" onClick={() => handleOpenChange(false)}>
                  {t('action.cancel')}
                </Button>
                <Button onClick={() => void submit()} disabled={create.isPending || schema === null}>
                  {create.isPending ? t('pr.creating') : t('action.create')}
                </Button>
              </div>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * 编辑一条上游：表单读的是已保存的配置，密钥只以提示的形式露一半。
 *
 * 两个刻意的约束：密钥留空 = 保持原密文（它只能被替换，不能被读出来）；基址仍由协议
 * 决定——固定基址的协议不给输入框，从固定基址换到通用协议时清掉厂商地址，让用户自己填。
 */
function EditProviderDialog({ provider, onClose }: { provider: Provider; onClose: () => void }) {
  const { t, lang } = useI18n();
  const update = useUpdateProvider();
  const protocols = useProtocols();

  const [pickingProtocol, setPickingProtocol] = useState(false);
  const [selectedPreset, setSelectedPreset] = useState<ProviderPreset | null>(null);
  const [label, setLabel] = useState(provider.label ?? '');
  const [protocol, setProtocol] = useState<string>(provider.protocol);
  const [baseUrl, setBaseUrl] = useState(provider.base_url);
  const [enabled, setEnabled] = useState(provider.enabled === 1);
  const [priorityText, setPriorityText] = useState(String(provider.priority ?? 0));
  const [providerKey, setProviderKey] = useState('');
  const [proxyId, setProxyId] = useState<string | null>(provider.proxy_id);
  const [error, setError] = useState<string | null>(null);

  const schemas = protocols.data ?? [];
  const presets = useMemo(() => buildProviderPresets(schemas), [schemas]);
  const schema = schemas.find((item) => item.protocol === protocol) ?? null;
  const activePreset = useMemo(
    () => selectedPreset ?? findPresetForProtocol(presets, protocol, baseUrl),
    [selectedPreset, presets, protocol, baseUrl],
  );
  const asksBaseUrl = schema?.fields.includes('base_url') === true;
  const asksKey = schema?.fields.includes('provider_key') === true;
  const requiresProxy = schema?.requires_proxy === true;

  const selectPreset = (preset: ProviderPreset) => {
    const previous = schemas.find((item) => item.protocol === protocol);
    const next = schemas.find((item) => item.protocol === preset.protocol);
    setSelectedPreset(preset);
    setProtocol(preset.protocol);
    if (preset.defaultBaseUrl) {
      setBaseUrl(preset.defaultBaseUrl);
    } else if (next?.fields.includes('base_url') && previous?.base_url && baseUrl === previous.base_url) {
      // 厂商给的地址不该被当成用户自己的上游：换到通用协议时清空，强迫重新填一次。
      setBaseUrl('');
    }
    setPickingProtocol(false);
  };

  const submit = async () => {
    setError(null);
    if (asksBaseUrl && !baseUrl.trim()) {
      setError(t('pr.missing'));
      return;
    }
    if (requiresProxy && !proxyId) {
      setError(t('pr.proxy_required_error', { protocol: protocolLabel(protocol, lang) }));
      return;
    }
    const priority = parsePriorityInput(priorityText);
    if (priority === null) {
      setError(t('pr.priority_invalid'));
      return;
    }
    try {
      const body: Record<string, unknown> = {
        // 清空标签是一个明确的动作：发 null，而不是把空串当名字存进去。
        label: label.trim() === '' ? null : label.trim(),
        protocol,
        enabled,
        priority,
      };
      if (asksBaseUrl) body.base_url = baseUrl.trim();
      if (providerKey.trim()) body.provider_key = providerKey.trim();
      body.proxy_id = proxyId;
      await update.mutateAsync({ id: provider.id, body });
      onClose();
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <DialogContent className={pickingProtocol ? 'h-[min(42rem,calc(100dvh-2rem))] sm:h-[min(44rem,calc(100dvh-4rem))] sm:max-w-2xl' : 'sm:max-w-lg'}>
        <DialogHeader>
          <DialogTitle>{pickingProtocol ? t('pr.edit_pick_title') : t('pr.edit_title')}</DialogTitle>
          <DialogDescription>{pickingProtocol ? t('pr.edit_pick_desc') : t('pr.edit_desc')}</DialogDescription>
        </DialogHeader>

        {pickingProtocol ? (
          <>
            {protocols.isError ? <ErrorNote message={(protocols.error as Error).message} /> : null}
            <ProviderPresetPicker
              presets={presets}
              schemas={schemas}
              selectedId={activePreset?.id ?? null}
              onSelect={selectPreset}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setPickingProtocol(false)}>
                <ArrowLeftIcon />
                {t('pr.back_to_edit')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogBody className="grid gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>{t('pr.field_protocol')}</Label>
                {activePreset ? (
                  <SelectedProviderBanner
                    preset={activePreset}
                    schema={schema ?? undefined}
                    onChangeProvider={() => setPickingProtocol(true)}
                  />
                ) : (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2">
                    <span className="text-xs font-medium text-foreground">{protocolLabel(protocol, lang)}</span>
                    <Button type="button" variant="outline" size="sm" onClick={() => setPickingProtocol(true)}>
                      {t('pr.change_provider')}
                    </Button>
                  </div>
                )}
                <p className="text-[11px] leading-relaxed text-muted-foreground">{t(protocolHintKey(protocol))}</p>
                {/*
                  音频能力是协议的事实（`GET /api/v1/protocols` 的 audio），前端不留第二份判断。
                  `?? []` 不是防御性编程：那条公开读带 `max-age=60`，浏览器手里的响应可能比这份
                  前端还旧（新前端 + 旧响应），少读一个字段就够把整页打崩一次。
                */}
                {schema !== null && (schema.audio ?? []).length > 0 ? (
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    {t((schema.audio ?? []).includes('speech') ? 'pr.audio_hint' : 'pr.audio_hint_transcriptions')}
                  </p>
                ) : null}
              </div>

              {protocols.isError ? <ErrorNote message={(protocols.error as Error).message} /> : null}

              {schema === null ? (
                <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.protocol_loading')}</p>
              ) : (
                <>
                  {asksBaseUrl ? (
                    <div className="flex flex-col gap-1.5">
                      <Label>{t('pr.field_base_url')}</Label>
                      <Input
                        value={baseUrl}
                        onChange={(event) => setBaseUrl(event.target.value)}
                        placeholder={t('pr.field_base_url_placeholder')}
                        spellCheck={false}
                      />
                      <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_base_url_hint')}</p>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      <Label>{t('pr.field_base_url')}</Label>
                      <p className="rounded-md border border-border bg-muted/40 px-2 py-1.5 font-mono text-xs break-all">
                        {schema.base_url}
                      </p>
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        {t('pr.field_base_url_fixed', { protocol: protocolLabel(protocol, lang) })}
                      </p>
                    </div>
                  )}

                  {!asksKey ? (
                    <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_key_none')}</p>
                  ) : (
                    <div className="flex flex-col gap-1.5">
                      {/* 已保存的密钥只以提示的形式露一半：可核对、可替换，但读不出明文。 */}
                      <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span>{t('pr.field_key_current')}</span>
                        <code className="rounded bg-muted/60 px-1.5 py-0.5 text-foreground">{provider.key_hint}</code>
                      </div>
                      {protocol === 'xai-oauth' ? (
                        <XaiOAuthConnect onConnected={setProviderKey} />
                      ) : schema.oauth_flow === 'device' ? (
                        <CopilotConnect onConnected={setProviderKey} />
                      ) : schema.oauth ? (
                        <OAuthConnect onConnected={setProviderKey} />
                      ) : (
                        <>
                          <Label>{t('pr.field_key')}</Label>
                          <Input
                            type="password"
                            value={providerKey}
                            onChange={(event) => setProviderKey(event.target.value)}
                            placeholder={t('pr.field_key_keep')}
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_key_edit_hint')}</p>
                        </>
                      )}
                    </div>
                  )}
                </>
              )}

              <div className="flex flex-col gap-1.5">
                <Label>{t('pr.field_label')}</Label>
                <Input value={label} onChange={(event) => setLabel(event.target.value)} placeholder={t('pr.field_label_placeholder')} />
                <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_label_hint')}</p>
              </div>

              <ProviderProxySelectField
                proxyId={proxyId}
                onChange={(next) => {
                  setProxyId(next);
                  setError(null);
                }}
                baseUrl={asksBaseUrl ? baseUrl : (schema?.base_url ?? undefined)}
                protocol={protocol}
                required={requiresProxy}
              />

              <PriorityField value={priorityText} onChange={setPriorityText} />

              <div className="flex items-center justify-between gap-3">
                <div className="flex flex-col gap-1">
                  <Label>{t('pr.field_enabled')}</Label>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pr.field_enabled_hint')}</p>
                </div>
                <Switch checked={enabled} onCheckedChange={setEnabled} aria-label={t('pr.field_enabled')} />
              </div>
            </DialogBody>

            {error ? (
              <div className="shrink-0">
                <ErrorNote message={error} />
              </div>
            ) : null}

            <DialogFooter>
              <Button variant="outline" onClick={onClose}>
                {t('action.cancel')}
              </Button>
              <Button onClick={() => void submit()} disabled={update.isPending || schema === null}>
                {update.isPending ? t('pr.saving') : t('action.save')}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

const WINDOW_LABEL_KEY: Record<string, CopyKey> = {
  rolling: 'pr.window_rolling',
  weekly: 'pr.window_weekly',
  monthly: 'pr.window_monthly',
  primary: 'pr.window_primary',
  secondary: 'pr.window_secondary',
  premium_interactions: 'pr.window_premium_interactions',
  chat: 'pr.window_chat',
  completions: 'pr.window_completions',
  budget: 'pr.window_budget',
};

function windowLabel(id: string, t: (key: CopyKey) => string): string {
  const key = WINDOW_LABEL_KEY[id];
  return key ? t(key) : id;
}

/**
 * 实时查看一条上游提供商的余额或订阅额度。
 *
 * 按需打开时查询（`GET /api/v1/providers/:id/balance`），不缓存、不落库；
 * 金额余额与订阅额度窗口按各自诚实口径渲染，并附带原始上游 JSON 供核对。
 */
function ProviderBalanceDialog({ provider, onClose }: { provider: Provider; onClose: () => void }) {
  const { t, lang } = useI18n();
  const query = useProviderBalance(provider.id);
  const data = query.data;
  const title = providerName(provider.label, safeHost(provider.base_url));

  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <span>{t('pr.balance_title')}</span>
            <Badge variant="outline" className="font-normal">
              {protocolLabel(provider.protocol, lang)}
            </Badge>
          </DialogTitle>
          <DialogDescription>
            <span className="font-medium text-foreground">{title}</span> · {t('pr.balance_desc')}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-3">
          {query.isPending ? (
            <div className="flex flex-col gap-2 py-2">
              <p className="text-xs text-muted-foreground">{t('pr.balance_loading')}</p>
              <SkeletonRows rows={3} cols={2} />
            </div>
          ) : query.isError ? (
            <ErrorNote title={t('common.error')} message={(query.error as Error).message} />
          ) : data === undefined ? null : !data.supported ? (
            <Empty>{t('pr.balance_unsupported')}</Empty>
          ) : !data.ok ? (
            <ErrorNote
              title={data.error_source === 'proxy' ? t('pr.balance_proxy_failed') : t('common.error')}
              message={data.error ?? t('common.error')}
            />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                {data.available !== null ? (
                  <Badge variant={data.available ? 'secondary' : 'destructive'} className="font-normal">
                    {data.available ? t('pr.balance_status_available') : t('pr.balance_status_limited')}
                  </Badge>
                ) : null}
                {data.plan ? (
                  <Badge variant="outline" className="font-normal">
                    {t('pr.balance_plan', { plan: data.plan })}
                  </Badge>
                ) : null}
                {data.unlimited ? (
                  <Badge variant="outline" className="font-normal">
                    {t('pr.balance_unlimited')}
                  </Badge>
                ) : null}
              </div>

              {data.balances.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="text-xs font-medium text-muted-foreground">{t('pr.balance_balances')}</div>
                  <div className="grid gap-2">
                    {data.balances.map((entry, idx) => (
                      <div
                        key={`${entry.currency}-${idx}`}
                        className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-border px-3 py-2"
                      >
                        <div className="flex items-baseline gap-2">
                          <span className="font-mono text-xs text-muted-foreground">{entry.currency}</span>
                          <span className="font-mono text-base font-semibold tabular-nums">{entry.total}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground font-mono tabular-nums">
                          {entry.topped_up !== undefined ? (
                            <span>{t('pr.balance_topped_up', { value: entry.topped_up })}</span>
                          ) : null}
                          {entry.granted !== undefined ? (
                            <span>{t('pr.balance_granted', { value: entry.granted })}</span>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {data.windows.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="text-xs font-medium text-muted-foreground">{t('pr.balance_windows')}</div>
                  <div className="grid gap-2">
                    {data.windows.map((win) => (
                      <QuotaWindowCard key={win.id} win={win} />
                    ))}
                  </div>
                </div>
              ) : null}

              {data.balances.length === 0 && data.windows.length === 0 && !data.unlimited ? (
                <Empty>{t('pr.balance_empty')}</Empty>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>
                  {t('pr.balance_fetched', {
                    latency: latency(data.latency_ms),
                    time: when(data.fetched_at),
                  })}
                </span>
              </div>

              {data.raw ? (
                <details className="rounded-md border border-border px-3 py-2 text-xs">
                  <summary className="cursor-pointer select-none text-muted-foreground">
                    {t('pr.balance_raw')}
                  </summary>
                  <pre className="mt-2 max-h-56 overflow-auto font-mono text-[11px] leading-relaxed text-foreground">
                    {JSON.stringify(data.raw, null, 2)}
                  </pre>
                </details>
              ) : null}
            </>
          )}
        </DialogBody>

        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => void query.refetch()}
            disabled={query.isFetching}
          >
            <RefreshCwIcon className={query.isFetching ? 'animate-spin' : undefined} />
            {t('pr.balance_refresh')}
          </Button>
          <Button onClick={onClose}>{t('pr.balance_close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function QuotaWindowCard({ win }: { win: ProviderQuotaWindow }) {
  const { t } = useI18n();
  const used = win.used_percent;
  const barWidth = used === null ? 0 : Math.min(100, Math.max(0, used));

  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-border px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium">{windowLabel(win.id, t)}</span>
        <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
          {win.unlimited ? (
            <Badge variant="outline" className="font-normal">
              {t('pr.balance_unlimited')}
            </Badge>
          ) : (
            <>
              {win.remaining !== null && win.entitlement !== null ? (
                <span className="text-foreground">
                  {t('pr.balance_count', { remaining: win.remaining, entitlement: win.entitlement })}
                </span>
              ) : null}
              {win.used_percent !== null ? (
                <span className={win.limited ? 'text-destructive font-medium' : 'text-muted-foreground'}>
                  {t('pr.balance_used', { percent: win.used_percent })}
                </span>
              ) : null}
              {win.remaining_percent !== null ? (
                <span className="text-muted-foreground">
                  · {t('pr.balance_remaining', { percent: win.remaining_percent })}
                </span>
              ) : null}
            </>
          )}
        </div>
      </div>

      {!win.unlimited && used !== null ? (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
          <div
            className={win.limited ? 'h-full bg-destructive' : 'h-full bg-foreground'}
            style={{ width: `${barWidth}%` }}
          />
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>{win.reset_at ? t('pr.balance_reset_at', { time: when(win.reset_at) }) : '—'}</span>
        {win.overage_count !== undefined && win.overage_count > 0 ? (
          <span className="font-mono tabular-nums">{t('pr.balance_overage', { count: win.overage_count })}</span>
        ) : null}
      </div>
    </div>
  );
}
