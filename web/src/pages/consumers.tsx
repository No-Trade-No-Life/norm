import { CheckIcon, CopyIcon, PlusIcon, ShieldCheckIcon, TerminalIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { consumerJson } from '../api';
import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Switch } from '../components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { Textarea } from '../components/ui/textarea';
import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import {
  budgetUsedRatio,
  consumerSelfStatus,
  consumerStatus,
  formatPercentInput,
  formatUsdInput,
  fromDateTimeLocal,
  parseModelList,
  parsePercentInput,
  parseUsdInput,
  toDateTimeLocal,
  toggleModel,
  type ConsumerStatus,
} from '../lib/consumer-policy';
import { usd, when } from '../lib/format';
import { selectableModels } from '../lib/model-catalog';
import { cn } from '../lib/utils';
import {
  useConsumers,
  useCreateConsumer,
  useModelCatalog,
  useRevokeConsumer,
  useRotateConsumer,
  useUpdateConsumer,
} from '../queries';
import type { Consumer, ConsumerModelsMode, ConsumerPatch, ConsumerSelf } from '../types';

/**
 * 下游消费者：给程序用的 `sk-norm-…`，连同挂在它身上的整份策略。
 *
 * 与「上游提供商」页的区别是「谁在说话」：那一页管资源（钱付给谁、上游在哪），这一页管消费
 * （谁的代码拿着 Token 来敲门，以及它被允许花多少、走到哪、用哪些型号）。
 *
 * 策略放在钥匙上而不是请求里：暂停、过期、预算、上游范围、模型白名单都跟着这把钥匙走，
 * 调用方仍然只是「一个普通 api key 打一个 OpenAI 兼容端点」，不需要任何 Norm 专有的头。
 *
 * 三件事在页面上分成三个入口：一键创建（按钮即创建，明文只出现一次）、逐把配置（弹窗里改
 * 名字与策略）、额度自查（贴入任意一把 `sk-norm-…`，走 `GET /v1/consumer` 只凭它自己问）。
 * 自查故意不依赖当前浏览器的身份：被赞助者拿到的是一把钥匙，而不是这个账户的签名能力。
 */
export function ConsumersPage() {
  const { t } = useI18n();
  const consumers = useConsumers(true);
  const create = useCreateConsumer();
  const revoke = useRevokeConsumer();
  const update = useUpdateConsumer();
  const [revealed, setRevealed] = useState<string | null>(null);
  // 配置弹窗只记 id：列表刷新后从最新的那一行渲染，增发预算之后弹窗里的数字自己会动。
  const [configId, setConfigId] = useState<string | null>(null);
  const [selfCheckOpen, setSelfCheckOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const items = consumers.data?.items ?? [];
  const configuring = items.find((item) => item.id === configId) ?? null;
  const now = Math.floor(Date.now() / 1000);

  // 按钮即创建：名字只是备注，默认值取一个没被占用的序号，用户随后改名即可。
  const createNow = async () => {
    setCreateError(null);
    try {
      const result = await create.mutateAsync({ name: nextName(t('co.default_name'), items) });
      setRevealed(result.key);
    } catch (caught) {
      setCreateError((caught as Error).message);
    }
  };

  // 行内启停：只改一个字段，其余策略原样保留。
  const toggleEnabled = (item: Consumer, enabled: boolean) => {
    setActionError(null);
    update.mutate({ id: item.id, patch: { enabled } }, { onError: (caught) => setActionError((caught as Error).message) });
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('co.title')}
        description={t('co.desc')}
        actions={
          <>
            <Button variant="outline" render={<Link to="/connect" />}>
              <TerminalIcon />
              {t('nav.connect')}
            </Button>
            <Button variant="outline" onClick={() => setSelfCheckOpen(true)}>
              <ShieldCheckIcon />
              {t('co.self_check')}
            </Button>
            <Button data-guide="btn-new-consumer" onClick={() => void createNow()} disabled={create.isPending}>
              <PlusIcon />
              {create.isPending ? t('co.creating') : t('co.new')}
            </Button>
          </>
        }
      />

      <Section bodyClassName="p-0">
        {consumers.isPending ? (
          <SkeletonRows rows={3} cols={5} />
        ) : consumers.isError ? (
          <div className="p-3">
            <ErrorNote title={t('common.error')} message={(consumers.error as Error).message} />
          </div>
        ) : items.length === 0 ? (
          <Empty className="border-0">{t('co.empty')}</Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('co.col_name')}</TableHead>
                <TableHead className="hidden sm:table-cell">{t('co.col_budget')}</TableHead>
                <TableHead className="hidden lg:table-cell">{t('co.col_policy')}</TableHead>
                <TableHead className="hidden md:table-cell">{t('co.col_last_used')}</TableHead>
                <TableHead className="text-right">{t('co.col_actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => (
                <ConsumerRow
                  key={item.id}
                  item={item}
                  now={now}
                  onConfigure={() => setConfigId(item.id)}
                  onToggleEnabled={(enabled) => toggleEnabled(item, enabled)}
                  onRevealed={setRevealed}
                  onRevoke={() => revoke.mutate(item.id)}
                  busy={update.isPending && update.variables?.id === item.id}
                />
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      {createError ? <ErrorNote title={t('common.error')} message={createError} /> : null}
      {actionError ? <ErrorNote title={t('common.error')} message={actionError} /> : null}
      {revoke.isError ? <ErrorNote title={t('common.error')} message={(revoke.error as Error).message} /> : null}

      {configuring ? <ConfigureDialog key={configuring.id} consumer={configuring} onClose={() => setConfigId(null)} /> : null}
      {selfCheckOpen ? <SelfCheckDialog onClose={() => setSelfCheckOpen(false)} /> : null}
      {revealed ? <KeyDialog value={revealed} onClose={() => setRevealed(null)} /> : null}
    </div>
  );
}

/** 四种状态各自的文案键。状态本身由 `consumerStatus` 算，这里只负责把它叫出来。 */
const STATUS_COPY: Record<ConsumerStatus, CopyKey> = {
  active: 'co.status_active',
  disabled: 'co.status_disabled',
  expired: 'co.status_expired',
  exhausted: 'co.status_exhausted',
};

function StatusBadge({ status }: { status: ConsumerStatus }) {
  const { t } = useI18n();
  const variant =
    status === 'active' ? 'default' : status === 'disabled' ? 'outline' : status === 'exhausted' ? 'destructive' : 'secondary';
  return (
    <Badge variant={variant} className="font-normal">
      {t(STATUS_COPY[status])}
    </Badge>
  );
}

function ConsumerRow({
  item,
  now,
  busy,
  onConfigure,
  onToggleEnabled,
  onRevealed,
  onRevoke,
}: {
  item: Consumer;
  now: number;
  busy: boolean;
  onConfigure: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onRevealed: (key: string) => void;
  onRevoke: () => void;
}) {
  const { t } = useI18n();
  const rotate = useRotateConsumer();
  const [confirming, setConfirming] = useState<'rotate' | 'revoke' | null>(null);

  const runRotate = async () => {
    const result = await rotate.mutateAsync(item.id);
    onRevealed(result.key);
    setConfirming(null);
  };

  return (
    <TableRow>
      <TableCell>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium">{item.name}</span>
          <StatusBadge status={consumerStatus(item, now)} />
        </div>
        {/* 窄屏没有独立的预算 / 策略列，密钥提示贴在名字下面：事实不能被藏起来。 */}
        <code className="mt-0.5 block font-mono text-[11px] text-muted-foreground">{item.key_hint}</code>
      </TableCell>
      <TableCell className="hidden align-top sm:table-cell">
        <BudgetCell item={item} />
      </TableCell>
      <TableCell className="hidden align-top lg:table-cell">
        <PolicyTags item={item} />
      </TableCell>
      <TableCell className="hidden align-top md:table-cell">
        {item.last_used_at ? (
          <span className="text-xs text-muted-foreground tabular-nums">{when(item.last_used_at)}</span>
        ) : (
          <Badge variant="outline" className="font-normal">
            {t('co.never_used')}
          </Badge>
        )}
      </TableCell>
      <TableCell className="text-right align-top">
        <div className="flex flex-wrap items-center justify-end gap-1">
          <Switch
            checked={item.enabled}
            onCheckedChange={onToggleEnabled}
            disabled={busy}
            aria-label={t('co.field_enabled')}
          />
          <Button variant="ghost" size="sm" className="whitespace-nowrap" onClick={onConfigure}>
            {t('co.configure')}
          </Button>
          <Button
            variant={confirming === 'rotate' ? 'destructive' : 'ghost'}
            size="sm"
            className="whitespace-nowrap"
            disabled={rotate.isPending}
            onClick={() => (confirming === 'rotate' ? void runRotate() : setConfirming('rotate'))}
          >
            {confirming === 'rotate' ? t('co.rotate_confirm') : t('co.rotate')}
          </Button>
          <Button
            variant={confirming === 'revoke' ? 'destructive' : 'ghost'}
            size="sm"
            className="whitespace-nowrap"
            onClick={() => (confirming === 'revoke' ? onRevoke() : setConfirming('revoke'))}
          >
            {confirming === 'revoke' ? t('co.revoke_confirm') : t('co.revoke')}
          </Button>
        </div>
      </TableCell>
    </TableRow>
  );
}

/**
 * 预算与已用。
 *
 * 无上限不是「上限 0」：它是一件不同的事，所以只印一行「无上限」，再补累计已用（有花钱时）。
 * 有上限才画进度条——进度条表达的是「离撞墙还有多远」，没有墙就没有进度可画。
 */
function BudgetCell({ item }: { item: Consumer }) {
  const { t } = useI18n();
  if (item.budget_nanos === null) {
    return (
      <div className="flex flex-col gap-0.5">
        <span className="text-xs tabular-nums">{t('co.budget_unlimited')}</span>
        {item.spent_nanos > 0 ? (
          <span className="text-[11px] text-muted-foreground tabular-nums">{t('co.budget_spent_only', { spent: usd(item.spent_nanos) })}</span>
        ) : null}
      </div>
    );
  }

  const ratio = budgetUsedRatio(item.spent_nanos, item.budget_nanos) ?? 0;
  const remaining = item.budget_nanos - item.spent_nanos;
  return (
    <div className="flex min-w-36 flex-col gap-1">
      <span className="text-xs tabular-nums">
        {t('co.budget_used', { spent: usd(item.spent_nanos), cap: usd(item.budget_nanos) })}
      </span>
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(ratio * 100)}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn('h-full rounded-full transition-[width]', ratio >= 1 ? 'bg-destructive' : 'bg-primary')}
          style={{ width: `${Math.round(ratio * 100)}%` }}
        />
      </div>
      <span className={cn('text-[11px] tabular-nums', remaining < 0 ? 'text-destructive' : 'text-muted-foreground')}>
        {remaining >= 0
          ? t('co.budget_remaining', { remaining: usd(remaining) })
          : t('co.budget_negative', { over: usd(-remaining) })}
      </span>
    </div>
  );
}

/** 策略摘要：能一眼看出「这把钥匙被允许干什么」，详情留给配置弹窗。 */
function PolicyTags({ item }: { item: Consumer }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap gap-1">
      {item.allow_own_providers ? <Badge variant="secondary">{t('co.policy_own')}</Badge> : null}
      {item.allow_market ? (
        <Badge variant="secondary">
          {item.max_rate_bps === null
            ? t('co.policy_market')
            : t('co.policy_market_rate', { percent: formatPercentInput(item.max_rate_bps) })}
        </Badge>
      ) : null}
      <Badge variant="outline">
        {item.models_mode === 'all' ? t('co.policy_models_all') : t('co.policy_models_list', { count: item.models.length })}
      </Badge>
      {item.expires_at !== null ? <Badge variant="outline">{t('co.policy_expires', { when: when(item.expires_at) })}</Badge> : null}
    </div>
  );
}

/** 默认备注名：`未命名消费者 1`，取第一个没被占用的序号。 */
function nextName(base: string, existing: Consumer[]): string {
  const taken = new Set(existing.map((item) => item.name));
  for (let index = 1; ; index += 1) {
    const candidate = `${base} ${index}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * 配置策略：改名与整份策略在同一张表单里。
 *
 * 保存是**一次 PATCH、只带改过的字段**——没动的字段不进请求，也就没有「保存把别人刚改的
 * 东西覆盖回去」这条路。两个例外是刻意的即时动作：预算增发与「重置已用」直接打服务端，
 * 不等保存按钮——它们是「现在就要生效」的动作，不是表单的一部分。
 */
function ConfigureDialog({ consumer, onClose }: { consumer: Consumer; onClose: () => void }) {
  const { t } = useI18n();
  const update = useUpdateConsumer();
  const catalog = useModelCatalog(true);

  const [name, setName] = useState(consumer.name);
  const [enabled, setEnabled] = useState(consumer.enabled);
  const [budget, setBudget] = useState(formatUsdInput(consumer.budget_nanos));
  const [expiry, setExpiry] = useState(toDateTimeLocal(consumer.expires_at));
  const [allowOwn, setAllowOwn] = useState(consumer.allow_own_providers);
  const [allowMarket, setAllowMarket] = useState(consumer.allow_market);
  const [maxRate, setMaxRate] = useState(formatPercentInput(consumer.max_rate_bps));
  const [modelsMode, setModelsMode] = useState<ConsumerModelsMode>(consumer.models_mode);
  const [models, setModels] = useState<string[]>(consumer.models);
  const [modelInput, setModelInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  // 模型列表 = 自有上游 + 已经信任的市场提供方；目录只用来「点一下就加」。
  const suggestions = useMemo(() => {
    const ids = new Set(selectableModels(catalog.data).map((model) => model.id));
    const query = modelInput.trim().toLowerCase();
    return [...ids]
      .filter((id) => !models.includes(id))
      .filter((id) => (query === '' ? true : id.toLowerCase().includes(query)))
      .sort((left, right) => left.localeCompare(right))
      .slice(0, 12);
  }, [catalog.data, modelInput, models]);

  const applyBudgetResponse = (updated: Consumer) => setBudget(formatUsdInput(updated.budget_nanos));

  /** 原子增发：服务端在原值上加减，不用先读一遍当前值（读-改-写会丢掉并发的那一次）。 */
  const topUp = async (nanos: number) => {
    setError(null);
    try {
      applyBudgetResponse(await update.mutateAsync({ id: consumer.id, patch: { budget_delta_nanos: nanos } }));
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  const resetSpent = async () => {
    setError(null);
    setConfirmReset(false);
    try {
      await update.mutateAsync({ id: consumer.id, patch: { reset_spent: true } });
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  const addModels = (text: string) => {
    const incoming = parseModelList(text);
    if (incoming.length === 0) return;
    setModels((current) => incoming.reduce((list, model) => toggleModel(list, model, true), current));
    setModelInput('');
  };

  const submit = async () => {
    setError(null);
    const trimmed = name.trim();
    if (trimmed === '') {
      setError(t('co.missing'));
      return;
    }
    const parsedBudget = parseUsdInput(budget);
    if (!parsedBudget.ok) {
      setError(t(parsedBudget.reason === 'too_large' ? 'co.invalid_budget_large' : 'co.invalid_budget'));
      return;
    }
    // 倍率的三种失败（不是数 / 位数太多 / 超出 1%–100%）对用户是同一句话：重填一个范围内的数。
    const parsedRate = parsePercentInput(maxRate);
    if (!parsedRate.ok) {
      setError(t('co.max_rate_invalid'));
      return;
    }
    if (!allowOwn && !allowMarket) {
      setError(t('co.route_guard'));
      return;
    }
    if (modelsMode === 'allowlist' && models.length === 0) {
      setError(t('co.models_empty'));
      return;
    }

    const patch: ConsumerPatch = {};
    if (trimmed !== consumer.name) patch.name = trimmed;
    if (enabled !== consumer.enabled) patch.enabled = enabled;
    if (parsedBudget.nanos !== consumer.budget_nanos) patch.budget_nanos = parsedBudget.nanos;
    const expiresAt = fromDateTimeLocal(expiry);
    if (expiresAt !== consumer.expires_at) patch.expires_at = expiresAt;
    if (allowOwn !== consumer.allow_own_providers) patch.allow_own_providers = allowOwn;
    if (allowMarket !== consumer.allow_market) patch.allow_market = allowMarket;
    if (parsedRate.bps !== consumer.max_rate_bps) patch.max_rate_bps = parsedRate.bps;
    if (modelsMode !== consumer.models_mode) patch.models_mode = modelsMode;
    if (modelsMode === 'allowlist' && models.join('\n') !== consumer.models.join('\n')) patch.models = models;

    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    try {
      await update.mutateAsync({ id: consumer.id, patch });
      onClose();
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  const remaining = consumer.budget_nanos === null ? null : consumer.budget_nanos - consumer.spent_nanos;

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('co.config_title')}</DialogTitle>
          <DialogDescription>
            {t('co.config_meta', { hint: consumer.key_hint, when: when(consumer.created_at) })}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="grid gap-4 sm:grid-cols-2">
          {/* 备注名与启用：最常改的两项放最上面。 */}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="co-name">{t('co.field_name')}</Label>
            <Input id="co-name" value={name} onChange={(event) => setName(event.target.value)} autoFocus />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label>{t('co.field_enabled')}</Label>
            <div className="flex items-center gap-2">
              <Switch checked={enabled} onCheckedChange={setEnabled} aria-label={t('co.field_enabled')} />
              <span className="text-[11px] leading-relaxed text-muted-foreground">{t('co.field_enabled_hint')}</span>
            </div>
          </div>

          {/* 预算：上限、已用 / 剩余、原子增发、清零已用。 */}
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <Label htmlFor="co-budget">{t('co.field_budget')}</Label>
            <Input
              id="co-budget"
              inputMode="decimal"
              value={budget}
              onChange={(event) => setBudget(event.target.value)}
              placeholder={t('co.budget_placeholder')}
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {consumer.budget_nanos === null || remaining === null
                ? t('co.budget_spent_only', { spent: usd(consumer.spent_nanos) })
                : t('co.budget_hint', {
                    spent: usd(consumer.spent_nanos),
                    remaining: usd(Math.max(remaining, 0)),
                  })}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground">{t('co.budget_top_up')}</span>
              {[1_000_000_000, 5_000_000_000, 10_000_000_000].map((nanos) => (
                <Button
                  key={nanos}
                  variant="outline"
                  size="sm"
                  className="tabular-nums"
                  disabled={consumer.budget_nanos === null || update.isPending}
                  title={consumer.budget_nanos === null ? t('co.budget_top_up_needs_cap') : t('co.budget_top_up_hint')}
                  onClick={() => void topUp(nanos)}
                >
                  +{usd(nanos)}
                </Button>
              ))}
              {/* 二次确认：清零是一次有后果的动作，但它与预算本身无关，所以单独一颗按钮。 */}
              <Button
                variant={confirmReset ? 'destructive' : 'ghost'}
                size="sm"
                className="ml-auto"
                disabled={update.isPending}
                title={t('co.reset_spent_hint')}
                onClick={() => (confirmReset ? void resetSpent() : setConfirmReset(true))}
              >
                {confirmReset ? t('co.reset_spent_confirm') : t('co.reset_spent')}
              </Button>
            </div>
          </div>

          {/* 有效期：选一个时刻，或干脆永不过期。 */}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="co-expiry">{t('co.field_expiry')}</Label>
            <div className="flex items-center gap-1.5">
              <Input
                id="co-expiry"
                type="datetime-local"
                value={expiry}
                onChange={(event) => setExpiry(event.target.value)}
                className="min-w-0"
              />
              <Button variant="ghost" size="sm" className="whitespace-nowrap" onClick={() => setExpiry('')}>
                {t('co.expiry_clear')}
              </Button>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">{t('co.expiry_hint')}</p>
          </div>

          {/* 公开市场倍率上限：留空 = 继承主账户 BUY LIMIT。 */}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="co-rate">{t('co.field_max_rate')}</Label>
            <Input
              id="co-rate"
              inputMode="decimal"
              value={maxRate}
              onChange={(event) => setMaxRate(event.target.value)}
              placeholder={t('co.max_rate_placeholder')}
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">{t('co.max_rate_hint')}</p>
          </div>

          {/* 上游范围：两个开关不能同时关——那样这把钥匙一条上游都走不了。 */}
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <Label>{t('co.field_route')}</Label>
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex items-center gap-2 text-xs">
                <Switch
                  checked={allowOwn}
                  onCheckedChange={setAllowOwn}
                  disabled={!allowMarket}
                  aria-label={t('co.field_own_providers')}
                />
                {t('co.field_own_providers')}
              </label>
              <label className="flex items-center gap-2 text-xs">
                <Switch
                  checked={allowMarket}
                  onCheckedChange={setAllowMarket}
                  disabled={!allowOwn}
                  aria-label={t('co.field_market')}
                />
                {t('co.field_market')}
              </label>
            </div>
            {!allowOwn || !allowMarket ? (
              <p className="text-[11px] leading-relaxed text-muted-foreground">{t('co.route_guard')}</p>
            ) : null}
          </div>

          {/* 模型权限：全部，或一份白名单。 */}
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <Label>{t('co.field_models')}</Label>
            <Select
              value={modelsMode}
              onValueChange={(value) => setModelsMode(value === 'allowlist' ? 'allowlist' : 'all')}
              items={[
                { value: 'all', label: t('co.models_all') },
                { value: 'allowlist', label: t('co.models_allowlist') },
              ]}
            >
              <SelectTrigger className="sm:max-w-64">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('co.models_all')}</SelectItem>
                <SelectItem value="allowlist">{t('co.models_allowlist')}</SelectItem>
              </SelectContent>
            </Select>

            {modelsMode === 'allowlist' ? (
              <>
                <div className="flex flex-wrap gap-1">
                  {models.map((model) => (
                    <Badge key={model} variant="secondary" className="max-w-full">
                      <span className="truncate font-mono text-[11px]">{model}</span>
                      <button
                        type="button"
                        aria-label={t('co.models_remove', { model })}
                        className="ml-0.5 text-muted-foreground hover:text-foreground"
                        onClick={() => setModels((current) => toggleModel(current, model, false))}
                      >
                        ×
                      </button>
                    </Badge>
                  ))}
                  {models.length === 0 ? (
                    <p className="text-[11px] leading-relaxed text-destructive">{t('co.models_empty')}</p>
                  ) : null}
                </div>
                <div className="flex items-start gap-1.5">
                  <Textarea
                    value={modelInput}
                    onChange={(event) => setModelInput(event.target.value)}
                    placeholder={t('co.models_input_placeholder')}
                    rows={2}
                    className="min-h-16 font-mono text-xs"
                  />
                  <Button variant="outline" size="sm" className="whitespace-nowrap" onClick={() => addModels(modelInput)}>
                    {t('co.models_add')}
                  </Button>
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-[11px] text-muted-foreground">{t('co.models_suggest')}</span>
                  {suggestions.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {suggestions.map((model) => (
                        <Button
                          key={model}
                          variant="outline"
                          size="sm"
                          className="h-6 max-w-full font-mono text-[11px]"
                          onClick={() => setModels((current) => toggleModel(current, model, true))}
                        >
                          <span className="truncate">{model}</span>
                        </Button>
                      ))}
                    </div>
                  ) : (
                    <span className="text-[11px] text-muted-foreground">{t('co.models_no_catalog')}</span>
                  )}
                </div>
              </>
            ) : null}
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
          <Button onClick={() => void submit()} disabled={update.isPending}>
            {t('action.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * 密钥额度自查：贴入任意一把 `sk-norm-…`，只凭它自己去问 `GET /v1/consumer`。
 *
 * 这一屏服务的是「拿到别人分发的钥匙」的人——被赞助者、员工、外部程序作者。他们能登录的
 * 只会是这把钥匙，而不是这个账户：所以查询走转发面（`Authorization: Bearer`），不碰签名，
 * 也不要求浏览器里存着身份密钥。明文只活在这个组件的 state 里，关窗即丢，不进缓存。
 */
function SelfCheckDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [key, setKey] = useState('');
  const [result, setResult] = useState<ConsumerSelf | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const run = async () => {
    setError(null);
    const trimmed = key.trim();
    if (trimmed === '') {
      setError(t('co.self_missing'));
      return;
    }
    setPending(true);
    try {
      setResult(await consumerJson<ConsumerSelf>({ path: '/v1/consumer', consumerKey: trimmed }));
    } catch (caught) {
      setResult(null);
      setError((caught as Error).message);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('co.self_title')}</DialogTitle>
          <DialogDescription>{t('co.self_desc')}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="co-self-key">{t('co.self_field_key')}</Label>
          <div className="flex items-center gap-1.5">
            <Input
              id="co-self-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 font-mono text-xs"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              placeholder={t('co.self_placeholder')}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void run();
              }}
            />
            <Button size="sm" className="whitespace-nowrap" disabled={pending} onClick={() => void run()}>
              {pending ? t('co.self_running') : t('co.self_run')}
            </Button>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{t('co.self_hint')}</p>
        </div>

        {error ? <ErrorNote message={error} /> : null}

        {result ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-semibold">{result.name}</span>
              <StatusBadge status={consumerSelfStatus(result)} />
              <code className="font-mono text-[11px] text-muted-foreground">{result.key_hint}</code>
            </div>

            <dl className="grid gap-x-3 gap-y-1.5 text-xs sm:grid-cols-2">
              <SelfRow label={t('co.self_remaining')}>
                {result.remaining_nanos === null ? t('co.budget_unlimited') : usd(result.remaining_nanos)}
              </SelfRow>
              <SelfRow label={t('co.self_budget')}>
                {result.budget_nanos === null ? t('co.budget_unlimited') : usd(result.budget_nanos)}
              </SelfRow>
              <SelfRow label={t('co.self_spent')}>{usd(result.spent_nanos)}</SelfRow>
              <SelfRow label={t('co.self_expiry')}>
                {result.expires_at === null ? t('co.self_never') : when(result.expires_at)}
              </SelfRow>
              <SelfRow label={t('co.self_created')}>{when(result.created_at)}</SelfRow>
              <SelfRow label={t('co.self_last_used')}>
                {result.last_used_at === null ? t('co.never_used') : when(result.last_used_at)}
              </SelfRow>
            </dl>

            <PolicyTags item={result} />
            {result.models_mode === 'allowlist' && result.models.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                <span className="text-[11px] text-muted-foreground">{t('co.self_models')}</span>
                <span className="font-mono text-[11px] break-all">{result.models.join(', ')}</span>
              </div>
            ) : null}
          </div>
        ) : null}
        </DialogBody>

        <DialogFooter>
          <Button onClick={onClose}>{t('action.close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SelfRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right tabular-nums">{children}</dd>
    </div>
  );
}

/** 一次性明文：只在创建与轮换后弹一次，关掉即无法再取。 */
function KeyDialog({ value, onClose }: { value: string; onClose: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 没有剪贴板权限时用户可以手动选中，不做额外提示。
    }
  };

  return (
    <Dialog open onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('co.reveal_title')}</DialogTitle>
          <DialogDescription>{t('co.reveal_body')}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-3">
        <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
          <code className="min-w-0 flex-1 font-mono text-xs leading-relaxed break-all">{value}</code>
          <Button variant="ghost" size="icon-xs" onClick={() => void copy()} aria-label={t('action.copy')}>
            {copied ? <CheckIcon /> : <CopyIcon />}
          </Button>
        </div>

        <div className="rounded-lg border border-border px-3 py-2">
          <p className="text-[11px] font-semibold text-foreground">{t('co.entries_title')}</p>
          <p className="mt-1 font-mono text-[10px] leading-relaxed break-all text-muted-foreground">
            /v1/chat/completions · /v1/responses · /v1/messages · /v1/models/{'{model}'}:generateContent
          </p>
          <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{t('co.entries_body')}</p>
        </div>
        <p className="text-[11px] leading-relaxed text-muted-foreground">{t('co.usage_hint')}</p>
        {/* 拿到钥匙的人自查额度、策略的那一条路：不依赖主账户登录。 */}
        <p className="text-[11px] leading-relaxed text-muted-foreground">{t('co.self_check_tip')}</p>
        </DialogBody>

        <DialogFooter>
          <Button onClick={onClose}>{t('co.done')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
