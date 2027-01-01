import { ArrowRightIcon } from 'lucide-react';
import { useMemo, useState } from 'react';

import { SkeletonRows } from './page';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import { formatUtcShort } from '../lib/gas-dashboard';
import {
  buildSiteCostOverviewFromEpochs,
  buildSiteCostOverviewFromLifetime,
  buildSiteCostOverviewFromLive,
  formatUsdFromNanos,
  type SiteCostOverview,
  type SiteCostResourceId,
} from '../lib/gas-reconciliation';
import { cn } from '../lib/utils';
import type { GasEpochsResponse } from '../types';

type HeroScope = 'lifetime' | 'live_24h';

const ITEM_LABEL_KEYS: Record<SiteCostResourceId, CopyKey> = {
  worker_cpu: 'gas.hero_res_cpu',
  d1_read: 'gas.hero_res_d1_read',
  d1_write: 'gas.hero_res_d1_write',
  worker_invocation: 'gas.hero_res_worker_inv',
  ae_write: 'gas.hero_res_ae_write',
  d1_storage: 'gas.hero_res_d1_storage',
  worker_logs: 'gas.hero_res_logs',
};

/** 7 阶高对比黑白灰阶色带，按费用从大到小依次分配，严格契合黑白极简主题。 */
const RANK_BAR_CLASSES = [
  'bg-foreground',
  'bg-foreground/75',
  'bg-foreground/55',
  'bg-foreground/40',
  'bg-foreground/28',
  'bg-foreground/18',
  'bg-foreground/10',
] as const;

function formatNanosShort(nanos: number): string {
  const abs = Math.abs(nanos);
  const sign = nanos < 0 ? '-' : '';
  if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(2)}B nUSD`;
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M nUSD`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}K nUSD`;
  return `${sign}${Math.round(abs)} nUSD`;
}

function formatHeroUsd(nanos: number): string {
  const abs = Math.abs(nanos) / 1_000_000_000;
  const sign = nanos < 0 ? '-' : '';
  if (abs === 0) return '$0';
  if (abs >= 100) return `${sign}$${abs.toFixed(2)}`;
  if (abs >= 1) return `${sign}$${abs.toFixed(3)}`;
  if (abs >= 0.001) return `${sign}$${abs.toFixed(4)}`;
  if (abs >= 0.00001) return `${sign}$${abs.toFixed(5)}`;
  return formatUsdFromNanos(nanos);
}

function formatSignedUsd(nanos: number): string {
  if (nanos === 0) return '$0';
  return `${nanos > 0 ? '+' : ''}${formatHeroUsd(nanos)}`;
}

function coverageStatus(pct: number | null): 'aligned' | 'under' | 'over' | 'none' {
  if (pct === null || !Number.isFinite(pct)) return 'none';
  if (pct >= 95 && pct <= 105) return 'aligned';
  return pct < 95 ? 'under' : 'over';
}

export function GasSiteCostHero({
  data,
  isPending,
}: {
  data: GasEpochsResponse | undefined;
  isPending: boolean;
}) {
  const { t } = useI18n();
  const [scope, setScope] = useState<HeroScope>('lifetime');

  const lifetimeOverview = useMemo<SiteCostOverview | null>(() => {
    if (!data) return null;
    if (data.lifetime) return buildSiteCostOverviewFromLifetime(data.lifetime, data.official_rates);
    return buildSiteCostOverviewFromEpochs(data.epochs, data.official_rates);
  }, [data]);

  const liveOverview = useMemo<SiteCostOverview | null>(() => {
    if (!data?.live_24h) return null;
    return buildSiteCostOverviewFromLive(data.live_24h, data.official_rates);
  }, [data]);

  const activeScope: HeroScope | null = useMemo(() => {
    if (scope === 'lifetime') return lifetimeOverview ? 'lifetime' : liveOverview ? 'live_24h' : null;
    return liveOverview ? 'live_24h' : lifetimeOverview ? 'lifetime' : null;
  }, [scope, lifetimeOverview, liveOverview]);

  const overview = activeScope === 'lifetime' ? lifetimeOverview : activeScope === 'live_24h' ? liveOverview : null;
  const altOverview = activeScope === 'lifetime' ? liveOverview : lifetimeOverview;

  if (isPending && !overview) {
    return (
      <div className="rounded-xl border border-border bg-card p-5">
        <SkeletonRows rows={4} cols={3} />
      </div>
    );
  }

  if (!overview) return null;

  const status = coverageStatus(overview.coveragePct);
  const progressPct = overview.coveragePct !== null ? Math.max(0, Math.min(100, overview.coveragePct)) : 0;
  const hasOverdraft = overview.overdraftDeficitNanos !== null && overview.overdraftDeficitNanos > 0;
  const periodLabel =
    overview.scope === 'lifetime'
      ? t('gas.hero_period_lifetime', {
          epochs: overview.epochCount,
          start: formatUtcShort(overview.windowStart),
          end: formatUtcShort(overview.windowEnd),
        })
      : t('gas.hero_period_live', {
          start: formatUtcShort(overview.windowStart),
          end: formatUtcShort(overview.windowEnd),
        });

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      {/* 顶栏：站长核心问题定义 + 口径切换 */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0 max-w-3xl">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight">{t('gas.hero_title')}</h2>
            <Badge variant="outline" className="font-mono text-[10px] font-normal">
              {t('gas.hero_badge_list_price')}
            </Badge>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t('gas.hero_desc')}</p>
        </div>

        <div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-muted/30 p-0.5">
          {lifetimeOverview ? (
            <Button
              size="xs"
              variant={activeScope === 'lifetime' ? 'default' : 'ghost'}
              onClick={() => setScope('lifetime')}
            >
              {t('gas.hero_tab_lifetime', { epochs: lifetimeOverview.epochCount })}
            </Button>
          ) : null}
          {liveOverview ? (
            <Button
              size="xs"
              variant={activeScope === 'live_24h' ? 'default' : 'ghost'}
              onClick={() => setScope('live_24h')}
            >
              {t('gas.hero_tab_live')}
            </Button>
          ) : null}
        </div>
      </div>

      {/* 主体：三列核心财务对齐（顶部标签齐平、主数字基线齐平、底部说明贴底齐平） */}
      <div className="grid gap-px bg-border md:grid-cols-3">
        {/* 1. 站长真实总支出（应回收负债） */}
        <div className="flex flex-col bg-card p-5">
          <div className="flex min-h-5 items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('gas.hero_col_cost')}</span>
            <span className="font-mono text-[11px] text-muted-foreground">{t('gas.hero_col_cost_tag')}</span>
          </div>
          <div className="mt-3 font-mono text-3xl leading-none font-semibold tracking-tight tabular-nums">
            {formatHeroUsd(overview.totalCostNanos)}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
            <span>{formatNanosShort(overview.totalCostNanos)}</span>
            {overview.scope === 'lifetime' ? (
              <span>
                · {t('gas.hero_avg_daily', { usd: formatHeroUsd(overview.avgDailyCostNanos) })}
              </span>
            ) : null}
          </div>
          <p className="mt-auto pt-3 text-[11px] leading-snug text-muted-foreground">{periodLabel}</p>
        </div>

        {/* 2. Gas 实收总收入 */}
        <div className="flex flex-col bg-card p-5">
          <div className="flex min-h-5 items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('gas.hero_col_revenue')}</span>
            <span className="font-mono text-[11px] text-muted-foreground">{t('gas.hero_col_revenue_tag')}</span>
          </div>
          <div className="mt-3 font-mono text-3xl leading-none font-semibold tracking-tight tabular-nums">
            {formatHeroUsd(overview.gasRevenueNanos)}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
            <span>{formatNanosShort(overview.gasRevenueNanos)}</span>
            <span>
              · {t('gas.hero_inferences', { count: overview.billedInferences.toLocaleString('en-US') })}
            </span>
          </div>
          <p className="mt-auto pt-3 font-mono text-[11px] leading-snug text-muted-foreground tabular-nums">
            {hasOverdraft
              ? t('gas.hero_cash_split', {
                  cash: formatHeroUsd(overview.cashRevenueNanos),
                  overdraft: formatHeroUsd(overview.overdraftDeficitNanos!),
                })
              : t('gas.hero_cash_full')}
          </p>
        </div>

        {/* 3. 收支对齐差额与回收率（目标 100%） */}
        <div className="flex flex-col bg-card p-5">
          <div className="flex min-h-5 items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">{t('gas.hero_col_delta')}</span>
            <Badge
              variant={status === 'aligned' ? 'default' : 'outline'}
              className={cn(
                'h-5 font-mono text-[11px] tabular-nums',
                status === 'under' &&
                  'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
                status === 'aligned' &&
                  'border-emerald-500/40 bg-emerald-600 text-white dark:bg-emerald-500 dark:text-zinc-950',
                status === 'over' && 'border-border bg-muted text-foreground',
              )}
            >
              {overview.coveragePct !== null
                ? t('gas.hero_coverage_badge', { pct: overview.coveragePct.toFixed(1) })
                : '—'}
            </Badge>
          </div>
          <div
            className={cn(
              'mt-3 font-mono text-3xl leading-none font-semibold tracking-tight tabular-nums',
              status === 'aligned' && 'text-emerald-600 dark:text-emerald-400',
              status === 'under' && 'text-amber-600 dark:text-amber-400',
            )}
          >
            {formatSignedUsd(overview.netDeltaNanos)}
          </div>
          {/* 100% 收支对齐进度轨 */}
          <div className="mt-2.5">
            <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={cn(
                  'h-full rounded-full transition-all',
                  status === 'aligned'
                    ? 'bg-emerald-600 dark:bg-emerald-400'
                    : status === 'under'
                      ? 'bg-foreground'
                      : 'bg-foreground/80',
                )}
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-muted-foreground tabular-nums">
              <span>0%</span>
              <span>{t('gas.hero_target_100')}</span>
            </div>
          </div>
          <p className="mt-auto pt-3 text-[11px] leading-snug text-muted-foreground">
            {status === 'aligned'
              ? t('gas.hero_status_aligned')
              : status === 'under'
                ? t('gas.hero_status_under', { gap: formatHeroUsd(Math.abs(overview.netDeltaNanos)) })
                : status === 'over'
                  ? t('gas.hero_status_over', { surplus: formatHeroUsd(overview.netDeltaNanos) })
                  : t('gas.hero_status_none')}
          </p>
        </div>
      </div>

      {/* 下部：7 项物理资源支出拆解（明确展示 逐项相加 === 总支出） */}
      <div className="border-t border-border bg-muted/15 px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium">{t('gas.hero_breakdown_title')}</span>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {t('gas.hero_breakdown_sum', {
              count: overview.items.length,
              total: formatHeroUsd(overview.totalCostNanos),
            })}
          </span>
        </div>

        {/* 堆叠占比条 */}
        <div className="mt-2.5 flex h-2 w-full gap-px overflow-hidden rounded-full bg-muted">
          {overview.items.map((item, idx) =>
            item.sharePct > 0 ? (
              <div
                key={item.id}
                className={cn('h-full transition-all', RANK_BAR_CLASSES[idx] ?? 'bg-foreground/15')}
                style={{ width: `${Math.max(item.sharePct, 0.4)}%` }}
                title={`${t(ITEM_LABEL_KEYS[item.id])}: ${formatHeroUsd(item.costNanos)} (${item.sharePct.toFixed(1)}%)`}
              />
            ) : null,
          )}
        </div>

        {/* 7 项明细卡片矩阵（桌面端恰好 7 列铺满） */}
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
          {overview.items.map((item, idx) => (
            <div
              key={item.id}
              className="flex flex-col justify-between gap-1.5 rounded-lg border border-border bg-card px-2.5 py-2"
            >
              <div className="flex items-center justify-between gap-1">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <span
                    className={cn(
                      'size-2 shrink-0 rounded-full',
                      RANK_BAR_CLASSES[idx] ?? 'bg-foreground/15',
                    )}
                  />
                  <span className="truncate text-[11px] font-medium text-foreground">
                    {t(ITEM_LABEL_KEYS[item.id])}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                  {item.sharePct >= 0.1 || item.costNanos === 0 ? `${item.sharePct.toFixed(1)}%` : '<0.1%'}
                </span>
              </div>
              <div className="font-mono text-sm font-semibold tracking-tight tabular-nums">
                {item.observed ? formatHeroUsd(item.costNanos) : '—'}
              </div>
              <div className="flex flex-col font-mono text-[10px] leading-tight text-muted-foreground tabular-nums">
                <span className="truncate" title={item.usageText}>
                  {item.usageText}
                </span>
                <span className="truncate opacity-80">{item.unitPriceShort}</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* 底部对照条：一键速览并切换另一口径（建站累计 ↔ 近 24 小时） */}
      {altOverview ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground tabular-nums">
            <span className="font-sans font-medium text-foreground">
              {altOverview.scope === 'live_24h'
                ? t('gas.hero_alt_live_label')
                : t('gas.hero_alt_lifetime_label', { epochs: altOverview.epochCount })}
            </span>
            <span>
              {t('gas.hero_alt_cost')}{' '}
              <strong className="text-foreground">{formatHeroUsd(altOverview.totalCostNanos)}</strong>
            </span>
            <span>
              {t('gas.hero_alt_rev')}{' '}
              <strong className="text-foreground">{formatHeroUsd(altOverview.gasRevenueNanos)}</strong>
            </span>
            <span>
              {t('gas.hero_alt_delta')}{' '}
              <strong className="text-foreground">{formatSignedUsd(altOverview.netDeltaNanos)}</strong>
              {altOverview.coveragePct !== null ? ` (${altOverview.coveragePct.toFixed(1)}%)` : ''}
            </span>
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setScope(altOverview.scope)}
            className="h-6 px-2 text-[11px]"
          >
            {altOverview.scope === 'live_24h' ? t('gas.hero_switch_live') : t('gas.hero_switch_lifetime')}
            <ArrowRightIcon className="size-3" />
          </Button>
        </div>
      ) : null}
    </section>
  );
}
