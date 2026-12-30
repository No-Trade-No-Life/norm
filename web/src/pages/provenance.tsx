import {
  ActivityIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  PlusIcon,
  XIcon,
} from 'lucide-react';
import { Suspense, lazy, useMemo, useState, type FormEvent } from 'react';

import {
  ChartSuspenseFallback,
  MiniSparkline,
  formatPct,
} from '../components/analytics/chart-primitives';
import { HostIdentity } from '../components/host-identity';
import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button, buttonVariants } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Switch } from '../components/ui/switch';
import { useI18n } from '../i18n';
import { latency, tps, when } from '../lib/format';
import {
  HOST_DIRECTORY_GUIDE_URL,
  HOST_DIRECTORY_PR_URL,
  OFFICIAL_HOSTS,
  groupBaseUrlsByHost,
  hostMatchesQuery,
  isOfficialHost,
  type HostCategory,
  type HostGroup,
} from '../lib/host-catalog';
import { protocolLabel, trustLabel } from '../lib/labels';
import { cn } from '../lib/utils';
import {
  useAddTrustedHost,
  useBaseUrls,
  usePublicHostsAnalytics,
  useRemoveTrustedHost,
  useSetTrustOfficialHosts,
  useTrustedHosts,
} from '../queries';
import type { PublicAnalyticsWindow, PublicHostSlaItem } from '../types';

const ProvenanceSlaChart = lazy(() => import('../components/analytics/provenance-sla'));

type TrustFilter = 'all' | 'trusted' | 'untrusted';
type CategoryFilter = 'all' | HostCategory | 'unregistered';

/**
 * 可信主机页：
 *   1. 管理当前账户的「信任主机白名单」（仅影响公共池中的他人上游；自有上游默认受信任）；
 *   2. 按精确主机名聚合全站活跃上游，以名片卡片呈现官方基模厂商与认证路由站；
 *      悬停任意名片即可核对真实域名、接入路径、站点介绍与官网，并一键开关信任；
 *   3. 引导第三方中转站 / 路由平台通过向 `catalog/hosts.json` 提交 PR 登记自我介绍名片。
 */
export function ProvenancePage() {
  const { t, lang } = useI18n();
  const baseUrls = useBaseUrls();
  const trustedHosts = useTrustedHosts(true);
  const addHost = useAddTrustedHost();
  const removeHost = useRemoveTrustedHost();
  const setTrustOfficial = useSetTrustOfficialHosts();
  const [hostInput, setHostInput] = useState('');
  const [trustFilter, setTrustFilter] = useState<TrustFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [query, setQuery] = useState('');
  const [slaOpen, setSlaOpen] = useState(false);
  const [slaWindow, setSlaWindow] = useState<PublicAnalyticsWindow>('7d');

  // 默认关闭，点击「加载实测 SLA」后才请求边缘缓存 180s 的公开 AE 聚合。
  const hostSla = usePublicHostsAnalytics(slaOpen, slaWindow);
  const slaByHost = useMemo(() => {
    const map = new Map<string, PublicHostSlaItem>();
    for (const item of hostSla.data?.hosts ?? []) {
      map.set(item.host.toLowerCase(), item);
    }
    return map;
  }, [hostSla.data]);

  const trustOfficialHosts = trustedHosts.data?.trust_official_hosts ?? true;
  const officialHosts = trustedHosts.data?.official_hosts ?? OFFICIAL_HOSTS;
  const whitelist = trustedHosts.data?.items ?? [];
  const trustedSet = useMemo(() => {
    const next = new Set(whitelist.map((item) => item.host.toLowerCase()));
    if (trustOfficialHosts) {
      for (const host of officialHosts) next.add(host.toLowerCase());
    }
    return next;
  }, [whitelist, trustOfficialHosts, officialHosts]);

  const hostGroups = useMemo(() => groupBaseUrlsByHost(baseUrls.data ?? []), [baseUrls.data]);

  const filtered = useMemo(
    () =>
      hostGroups.filter((group) => {
        const isTrusted = trustedSet.has(group.host);
        if (trustFilter === 'trusted' && !isTrusted) return false;
        if (trustFilter === 'untrusted' && isTrusted) return false;

        const category: HostCategory | 'unregistered' = group.profile?.category ?? 'unregistered';
        if (categoryFilter !== 'all' && category !== categoryFilter) return false;

        return hostMatchesQuery(group.host, query, group.base_urls);
      }),
    [hostGroups, trustedSet, trustFilter, categoryFilter, query],
  );

  const untrustedCount = useMemo(
    () => hostGroups.filter((group) => !trustedSet.has(group.host)).length,
    [hostGroups, trustedSet],
  );

  const mutating = addHost.isPending || removeHost.isPending || setTrustOfficial.isPending;

  const toggleTrust = (host: string, nextTrusted: boolean) => {
    if (mutating) return;
    if (nextTrusted) addHost.mutate(host);
    else removeHost.mutate(host);
  };

  const submitHost = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = hostInput.trim();
    if (!trimmed) return;
    addHost.mutate(trimmed, {
      onSuccess: () => setHostInput(''),
    });
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t('pv.title')} description={t('pv.desc')} />

      {/* 我的信任主机白名单 */}
      <Section
        title={t('pv.whitelist_title')}
        description={t('pv.whitelist_desc')}
        bodyClassName="p-3"
        actions={
          <Badge variant="outline" className="tabular-nums">
            {t('pv.whitelist_count', { count: trustedSet.size })}
          </Badge>
        }
      >
        <div className="mb-3 flex items-start justify-between gap-3 rounded-xl border border-border bg-muted/30 p-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-foreground">{t('pv.policy_official_title')}</span>
              <Badge variant={trustOfficialHosts ? 'default' : 'outline'} className="h-4.5 px-1.5 text-[10px] font-normal tabular-nums">
                {t('pv.policy_official_badge', { count: officialHosts.length })}
              </Badge>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              {t('pv.policy_official_desc', { count: officialHosts.length })}
            </p>
          </div>
          <Switch
            checked={trustOfficialHosts}
            disabled={mutating}
            onCheckedChange={(checked) => setTrustOfficial.mutate(checked)}
            aria-label={t('pv.policy_official_title')}
          />
        </div>

        <form onSubmit={submitHost} className="flex flex-col gap-2 sm:flex-row">
          <Input
            value={hostInput}
            onChange={(event) => setHostInput(event.target.value)}
            placeholder={t('pv.whitelist_placeholder')}
            spellCheck={false}
            className="font-mono text-xs sm:max-w-md"
          />
          <Button type="submit" size="sm" disabled={addHost.isPending || !hostInput.trim()}>
            <PlusIcon />
            {addHost.isPending ? t('pv.whitelist_adding') : t('pv.whitelist_add')}
          </Button>
        </form>

        {trustedHosts.isError ? (
          <div className="mt-3">
            <ErrorNote title={t('common.error')} message={(trustedHosts.error as Error).message} />
          </div>
        ) : null}
        {addHost.isError ? (
          <div className="mt-3">
            <ErrorNote title={t('common.error')} message={(addHost.error as Error).message} />
          </div>
        ) : null}
        {removeHost.isError ? (
          <div className="mt-3">
            <ErrorNote title={t('common.error')} message={(removeHost.error as Error).message} />
          </div>
        ) : null}
        {setTrustOfficial.isError ? (
          <div className="mt-3">
            <ErrorNote title={t('common.error')} message={(setTrustOfficial.error as Error).message} />
          </div>
        ) : null}

        {whitelist.length === 0 ? (
          <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
            {trustOfficialHosts
              ? t('pv.policy_official_empty', { count: officialHosts.length })
              : t('pv.whitelist_empty')}
          </p>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            {whitelist.map((item) => (
              <span
                key={item.host}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/50 py-1 pr-1.5 pl-2.5 text-xs"
              >
                <HostIdentity
                  host={item.host}
                  trusted
                  trustedByPolicy={trustOfficialHosts && isOfficialHost(item.host)}
                  compact
                  side="bottom"
                  mutatingTrust={mutating}
                  onToggleTrust={toggleTrust}
                />
                <button
                  type="button"
                  onClick={() => removeHost.mutate(item.host)}
                  disabled={mutating}
                  aria-label={`${t('pv.action_untrust')} ${item.host}`}
                  className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </Section>

      {/* 按需加载的全站主机 SLA 气泡图 */}
      {slaOpen ? (
        hostSla.isError ? (
          <ErrorNote title={t('common.error')} message={(hostSla.error as Error).message} />
        ) : hostSla.data?.enabled === false ? (
          <Empty>{t('an.disabled')}</Empty>
        ) : hostSla.isPending ? (
          <ChartSuspenseFallback />
        ) : (
          <Suspense fallback={<ChartSuspenseFallback />}>
            <ProvenanceSlaChart
              hosts={hostSla.data?.hosts ?? []}
              window={slaWindow}
              onWindowChange={setSlaWindow}
            />
          </Suspense>
        )
      ) : null}

      {baseUrls.isError ? <ErrorNote title={t('pv.load_failed')} message={(baseUrls.error as Error).message} /> : null}

      {/* 全站活跃主机名片墙 */}
      <Section
        title={t('pv.catalog_title')}
        description={t('pv.catalog_desc')}
        bodyClassName="p-0"
        actions={
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <Button
              size="xs"
              variant={slaOpen ? 'default' : 'outline'}
              onClick={() => setSlaOpen((prev) => !prev)}
            >
              <ActivityIcon className="size-3.5" />
              {slaOpen ? t('an.pv_hide_sla') : t('an.pv_load_sla')}
            </Button>
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('pv.search_placeholder')}
              className="h-7 w-full text-xs sm:w-44"
            />
            {untrustedCount > 0 ? (
              <Badge variant="outline" className="tabular-nums">
                {untrustedCount} {t('trust.untrusted')}
              </Badge>
            ) : null}
          </div>
        }
      >
        {/* 分类与信任状态双筛选条 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border p-0.5">
            {(
              [
                ['all', t('pv.cat_all')],
                ['official', t('pv.cat_official')],
                ['relay', t('pv.cat_relay')],
                ['unregistered', t('pv.cat_unregistered')],
              ] as const
            ).map(([value, label]) => (
              <Button
                key={value}
                size="xs"
                variant={categoryFilter === value ? 'default' : 'ghost'}
                onClick={() => setCategoryFilter(value)}
              >
                {label}
              </Button>
            ))}
          </div>

          <div className="flex items-center gap-1 rounded-lg border border-border p-0.5">
            {(['all', 'trusted', 'untrusted'] as const).map((value) => (
              <Button
                key={value}
                size="xs"
                variant={trustFilter === value ? 'default' : 'ghost'}
                onClick={() => setTrustFilter(value)}
              >
                {value === 'all' ? t('pv.filter_all') : trustLabel(value === 'trusted', lang)}
              </Button>
            ))}
          </div>
        </div>

        {baseUrls.isPending ? (
          <SkeletonRows rows={4} cols={3} />
        ) : filtered.length === 0 ? (
          <Empty className="border-0">{t('pv.empty')}</Empty>
        ) : (
          <div className="grid grid-cols-1 gap-3 p-3 md:grid-cols-2 xl:grid-cols-3">
            {(() => {
              const guideHost = filtered.find((g) => !trustedSet.has(g.host))?.host ?? filtered[0]?.host ?? null;
              return filtered.map((group) => (
              <HostDirectoryCard
                key={group.host}
                group={group}
                isGuideTarget={group.host === guideHost}
                trusted={trustedSet.has(group.host)}
                trustedByPolicy={trustOfficialHosts && group.profile?.category === 'official'}
                disabled={mutating}
                slaOpen={slaOpen}
                sla={slaByHost.get(group.host)}
                onToggleTrust={toggleTrust}
                lang={lang}
              />
            )); })()}
          </div>
        )}
      </Section>

      {/* 外部中转站 / 路由平台提 PR 登记名片引导 */}
      <div className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-muted/25 p-4 sm:flex-row sm:items-center">
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground"
          >
            <GitPullRequestIcon className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-foreground">{t('pv.pr_banner_title')}</h3>
            <p className="mt-1 max-w-2xl text-xs leading-relaxed text-muted-foreground">
              {t('pv.pr_banner_desc')}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <a
            href={HOST_DIRECTORY_GUIDE_URL}
            target="_blank"
            rel="noreferrer"
            className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }))}
          >
            {t('pv.pr_banner_guide')}
            <ExternalLinkIcon className="size-3.5" />
          </a>
          <a
            href={HOST_DIRECTORY_PR_URL}
            target="_blank"
            rel="noreferrer"
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}
          >
            <GitPullRequestIcon className="size-3.5" />
            {t('pv.pr_banner_cta')}
          </a>
        </div>
      </div>
    </div>
  );
}

function HostDirectoryCard({
  group,
  isGuideTarget,
  trusted,
  trustedByPolicy,
  disabled,
  slaOpen,
  sla,
  onToggleTrust,
  lang,
}: {
  group: HostGroup;
  isGuideTarget?: boolean;
  trusted: boolean;
  trustedByPolicy: boolean;
  disabled: boolean;
  slaOpen: boolean;
  sla?: PublicHostSlaItem;
  onToggleTrust: (host: string, nextTrusted: boolean) => void;
  lang: 'zh' | 'en';
}) {
  const { t } = useI18n();
  const profile = group.profile;

  return (
    <article
      className={cn(
        'flex flex-col justify-between gap-3 rounded-xl border p-3.5 transition-colors',
        trusted ? 'border-foreground/30 bg-card' : 'border-border bg-muted/20 hover:bg-muted/35',
      )}
    >
      <div className="flex flex-col gap-2">
        {/* 顶行：名片触发器（品牌名 + 认证徽章，hover 看真实域名与详细介绍） + 一键信任开关 */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <HostIdentity
              host={group.host}
              baseUrls={group.base_urls}
              trusted={trusted}
              trustedByPolicy={trustedByPolicy}
              mutatingTrust={disabled}
              onToggleTrust={onToggleTrust}
              side="bottom"
              className="text-sm"
            />
          </div>
          <label
            data-guide={isGuideTarget ? 'provenance-trust' : undefined}
            title={trustedByPolicy ? t('pv.policy_official_switch_hint') : undefined}
            className={cn(
              'flex shrink-0 items-center gap-1.5 select-none',
              trustedByPolicy ? 'cursor-not-allowed' : 'cursor-pointer',
            )}
          >
            <span className="text-[11px] text-muted-foreground">
              {trustedByPolicy ? t('pv.policy_official_managed') : trustLabel(trusted, lang)}
            </span>
            <Switch
              checked={trusted}
              disabled={disabled || trustedByPolicy}
              onCheckedChange={(checked) => onToggleTrust(group.host, checked)}
              aria-label={`${trusted ? t('pv.action_untrust') : t('pv.action_trust')} ${group.host}`}
            />
          </label>
        </div>

        {/* 一句话定位 / 未登记提示 */}
        <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
          {profile ? profile.tagline[lang] : t('pv.card_unregistered_hint')}
        </p>

        {/* 按需展开的实测 SLA 指标条 */}
        {slaOpen ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/30 px-2.5 py-1.5 font-mono text-[11px] tabular-nums">
            {sla ? (
              <>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className={cn('font-medium', sla.success_rate < 0.95 && 'text-destructive')}>
                    {formatPct(sla.success_rate)}
                  </span>
                  <span className="text-muted-foreground">
                    {latency(sla.p50_ttft_ms ?? sla.p50_latency_ms)}/{latency(sla.p95_ttft_ms ?? sla.p95_latency_ms)}
                  </span>
                  <span className="text-muted-foreground">{tps(sla.tps)}</span>
                </div>
                <MiniSparkline points={sla.sparkline} width={54} height={16} />
              </>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </div>
        ) : null}
      </div>

      {/* 底行：类型与协议徽章 + 固定对齐的统计底栏 */}
      <div className="flex flex-col gap-2 border-t border-border/70 pt-2.5">
        <div className="flex flex-wrap items-center gap-1">
          <Badge
            variant={profile?.category === 'official' ? 'default' : profile ? 'secondary' : 'outline'}
            className="h-4.5 px-1.5 text-[10px] font-normal"
          >
            {profile?.category === 'official'
              ? t('host.badge_official')
              : profile
                ? t('host.badge_relay')
                : t('host.badge_unregistered')}
          </Badge>
          {group.protocols.slice(0, 2).map((protocol) => (
            <Badge key={protocol} variant="outline" className="h-4.5 max-w-44 truncate px-1.5 text-[10px] font-normal">
              {protocolLabel(protocol, lang)}
            </Badge>
          ))}
          {group.protocols.length > 2 ? (
            <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal tabular-nums">
              +{group.protocols.length - 2}
            </Badge>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground tabular-nums">
          <span>
            {t('pv.card_providers_stat', { providers: group.providers, listed: group.listed })}
            {group.base_urls.length > 1
              ? ` · ${t('pv.card_endpoints_count', { count: group.base_urls.length })}`
              : ''}
          </span>
          <span className="shrink-0 text-[10px]">{when(group.last_seen_at)}</span>
        </div>
      </div>
    </article>
  );
}
