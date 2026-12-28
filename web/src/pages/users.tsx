import { ExternalLinkIcon, RefreshCwIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { CHART_COLORS, TOOLTIP_CONTENT_STYLE } from '../components/analytics/chart-primitives';
import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import { compactNumber } from '../lib/format';
import {
  buildDailySignupSummary,
  buildUserFunnel,
  buildUserMetricRows,
  formatPctText,
  formatUtcDateOnly,
  formatUtcTimestamp,
  type SignupTrendWindow,
  type UserFunnelStepId,
  type UserMetricRow,
} from '../lib/users-dashboard';
import { cn } from '../lib/utils';
import { usePublicUserStats } from '../queries';

const FUNNEL_LABEL_KEYS: Record<UserFunnelStepId, CopyKey> = {
  total: 'users.funnel_step_total',
  non_empty: 'users.funnel_step_non_empty',
  consumer: 'users.funnel_step_consumer',
  used_consumer: 'users.funnel_step_used_consumer',
  billed_requests: 'users.funnel_step_billed_requests',
  funded: 'users.funnel_step_funded',
};

const ROW_LABEL_KEYS: Record<UserMetricRow['id'], CopyKey> = {
  total_principals: 'users.row_total_principals_label',
  non_empty: 'users.row_non_empty_label',
  empty: 'users.row_empty_label',
  consumer_key: 'users.row_consumer_key_label',
  used_consumer: 'users.row_used_consumer_label',
  billed_requests: 'users.row_billed_requests_label',
  funded: 'users.row_funded_label',
  supply_providers: 'users.row_supply_providers_label',
  public_sellers: 'users.row_public_sellers_label',
  buyer_config: 'users.row_buyer_config_label',
};

const ROW_DEF_KEYS: Record<UserMetricRow['id'], CopyKey> = {
  total_principals: 'users.row_total_principals_def',
  non_empty: 'users.row_non_empty_def',
  empty: 'users.row_empty_def',
  consumer_key: 'users.row_consumer_key_def',
  used_consumer: 'users.row_used_consumer_def',
  billed_requests: 'users.row_billed_requests_def',
  funded: 'users.row_funded_def',
  supply_providers: 'users.row_supply_providers_def',
  public_sellers: 'users.row_public_sellers_def',
  buyer_config: 'users.row_buyer_config_def',
};

export default function UsersDashboardPage() {
  const { t } = useI18n();
  const [windowDays, setWindowDays] = useState<SignupTrendWindow>(30);
  const statsQ = usePublicUserStats();
  const data = statsQ.data;

  const funnel = useMemo(() => buildUserFunnel(data), [data]);
  const signups = useMemo(
    () => buildDailySignupSummary(data?.daily_new_accounts_30d, windowDays),
    [data?.daily_new_accounts_30d, windowDays],
  );
  const metricRows = useMemo(() => buildUserMetricRows(data), [data]);

  const cacheMins = Math.max(1, Math.round((data?.cache_ttl_seconds ?? 600) / 60));
  const peakText =
    signups.peakCount > 0 && signups.peakDay
      ? t('users.chart_signups_peak_val', { count: signups.peakCount, day: signups.peakDay })
      : t('users.chart_signups_peak_none');

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('users.title')}
        description={t('users.desc')}
        actions={
          <>
            <Badge variant="outline" className="font-mono text-[11px] tabular-nums">
              {t('users.cache_badge', { mins: cacheMins })}
            </Badge>
            <div className="inline-flex items-center gap-0.5 rounded-lg border border-border p-0.5">
              {([7, 30] as const).map((days) => (
                <Button
                  key={days}
                  size="xs"
                  variant={windowDays === days ? 'default' : 'ghost'}
                  onClick={() => setWindowDays(days)}
                >
                  {days === 7 ? t('users.win_7') : t('users.win_30')}
                </Button>
              ))}
            </div>
            <Button variant="outline" size="sm" onClick={() => void statsQ.refetch()} disabled={statsQ.isFetching}>
              <RefreshCwIcon className={cn('size-3.5', statsQ.isFetching && 'animate-spin')} />
              {t('action.refresh')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              render={<a href="/api/v1/stats/users" target="_blank" rel="noreferrer" />}
            >
              {t('users.open_json')}
              <ExternalLinkIcon className="size-3.5" />
            </Button>
          </>
        }
      />

      {statsQ.isError ? <ErrorNote title={t('users.load_failed')} message={statsQ.error} /> : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label={t('users.kpi_total')}
          value={data ? data.summary.total_principals.toLocaleString() : '—'}
          badge={data ? t('users.badge_7d_new', { count: data.activity.new_7d }) : undefined}
          badgeTone={data && data.activity.new_7d > 0 ? 'good' : 'neutral'}
          sub={
            data
              ? t('users.kpi_total_sub', {
                  nonEmpty: data.summary.non_empty_principals.toLocaleString(),
                  empty: data.summary.empty_principals.toLocaleString(),
                })
              : '—'
          }
        />
        <KpiCard
          label={t('users.kpi_active_7d')}
          value={data ? data.activity.active_users_7d.toLocaleString() : '—'}
          badge={data ? t('users.badge_24h_active', { count: data.activity.active_users_24h }) : undefined}
          badgeTone={data && data.activity.active_users_24h > 0 ? 'good' : 'neutral'}
          sub={data ? t('users.kpi_active_7d_sub', { d30: data.activity.active_users_30d.toLocaleString() }) : '—'}
        />
        <KpiCard
          label={t('users.kpi_billed')}
          value={data ? data.summary.with_requests.toLocaleString() : '—'}
          badge={data ? t('users.badge_10plus', { count: data.summary.with_10plus_requests }) : undefined}
          sub={
            data
              ? t('users.kpi_billed_sub', {
                  reqs: compactNumber(data.summary.total_requests),
                  used: data.consumers.users_ever_used_consumer.toLocaleString(),
                })
              : '—'
          }
        />
        <KpiCard
          label={t('users.kpi_funded')}
          value={data ? data.summary.with_recharge.toLocaleString() : '—'}
          badge={data ? t('users.badge_active_providers', { count: data.roles.users_with_active_provider }) : undefined}
          sub={
            data
              ? t('users.kpi_funded_sub', {
                  bal: data.summary.positive_balance.toLocaleString(),
                  providers: data.roles.users_with_active_provider.toLocaleString(),
                  sellers: data.roles.users_with_public_listing.toLocaleString(),
                })
              : '—'
          }
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Section
          title={t('users.chart_signups_title')}
          description={t('users.chart_signups_desc', {
            total: signups.total.toLocaleString(),
            avg: signups.dailyAvg.toFixed(1),
            peak: peakText,
          })}
          bodyClassName="p-3"
        >
          {statsQ.isPending ? (
            <SkeletonRows rows={6} cols={4} />
          ) : signups.series.length === 0 ? (
            <Empty>{t('users.chart_empty')}</Empty>
          ) : (
            <div className="h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={signups.series} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={CHART_COLORS.grid} vertical={false} />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                    tickLine={false}
                    axisLine={false}
                    minTickGap={16}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                    tickLine={false}
                    axisLine={false}
                  />
                  <Tooltip
                    contentStyle={TOOLTIP_CONTENT_STYLE}
                    labelFormatter={(_label, payload) => {
                      const row = payload?.[0]?.payload as { dayUtc?: string } | undefined;
                      return row?.dayUtc ? `${row.dayUtc} (UTC)` : '';
                    }}
                    formatter={(value, name) => [
                      Number(value).toLocaleString(),
                      name === 'newAccounts' ? t('users.chart_new_accounts') : t('users.chart_cumulative'),
                    ]}
                  />
                  <Bar
                    dataKey="newAccounts"
                    name="newAccounts"
                    fill={CHART_COLORS.ink}
                    radius={[4, 4, 0, 0]}
                    maxBarSize={24}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Section>

        <Section
          title={t('users.funnel_title')}
          description={t('users.funnel_desc')}
          bodyClassName="p-3.5"
        >
          {statsQ.isPending ? (
            <SkeletonRows rows={6} cols={3} />
          ) : funnel.length === 0 ? (
            <Empty>{t('users.chart_empty')}</Empty>
          ) : (
            <div className="flex flex-col gap-3">
              {funnel.map((step) => (
                <div key={step.id} className="space-y-1.5">
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="truncate font-medium text-foreground">{t(FUNNEL_LABEL_KEYS[step.id])}</span>
                    <div className="flex shrink-0 items-baseline gap-2 font-mono tabular-nums">
                      <span className="font-semibold text-foreground">{step.count.toLocaleString()}</span>
                      <span className="w-12 text-right text-[11px] text-muted-foreground">
                        {formatPctText(step.shareOfTotalPct)}
                      </span>
                      <span className="hidden w-20 text-right text-[10px] text-muted-foreground sm:inline">
                        {step.stepConversionPct !== null
                          ? t('users.funnel_step_conv', { pct: formatPctText(step.stepConversionPct) })
                          : ''}
                      </span>
                    </div>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-foreground/80 transition-all"
                      style={{ width: `${step.count > 0 ? Math.max(2, step.shareOfTotalPct) : 0}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </Section>
      </div>

      <Section title={t('users.table_title')} description={t('users.table_desc')}>
        {statsQ.isPending ? (
          <SkeletonRows rows={8} cols={4} />
        ) : metricRows.length === 0 ? (
          <Empty>{t('users.chart_empty')}</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-44">{t('users.col_dimension')}</TableHead>
                  <TableHead>{t('users.col_definition')}</TableHead>
                  <TableHead className="w-28 text-right">{t('users.col_count')}</TableHead>
                  <TableHead className="w-28 text-right">{t('users.col_share')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {metricRows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="font-medium">{t(ROW_LABEL_KEYS[row.id])}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {t(ROW_DEF_KEYS[row.id], {
                        a: (row.secondaryCount ?? 0).toLocaleString(),
                        b: (row.tertiaryCount ?? 0).toLocaleString(),
                      })}
                    </TableCell>
                    <TableCell className="text-right font-mono font-semibold tabular-nums">
                      {row.count.toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                      {formatPctText(row.shareOfTotalPct)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Section>

      <Section title={t('users.cache_title')} description={t('users.cache_desc')}>
        <dl className="grid divide-y divide-border sm:grid-cols-2 lg:grid-cols-3 sm:divide-y-0">
          <ParamCell
            label={t('users.param_cache_policy')}
            value={t('users.param_cache_policy_val', { mins: cacheMins })}
          />
          <ParamCell label={t('users.param_scan_scope')} value={t('users.param_scan_scope_val')} />
          <ParamCell
            label={t('users.param_snapshot_time')}
            value={formatUtcTimestamp(data?.generated_at)}
          />
          <ParamCell
            label={t('users.param_next_refresh')}
            value={formatUtcTimestamp(data?.next_refresh_at)}
          />
          <ParamCell
            label={t('users.param_account_span')}
            value={
              data?.summary.first_created_at
                ? `${formatUtcDateOnly(data.summary.first_created_at)} → ${formatUtcDateOnly(data.summary.last_created_at)}`
                : '—'
            }
          />
          <ParamCell
            label={t('users.param_growth_pace')}
            value={
              data
                ? t('users.param_growth_pace_val', {
                    d1: data.activity.new_24h,
                    d7: data.activity.new_7d,
                    d30: data.activity.new_30d,
                  })
                : '—'
            }
          />
        </dl>
      </Section>
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  badge,
  badgeTone = 'neutral',
}: {
  label: string;
  value: string;
  sub: string;
  badge?: string;
  badgeTone?: 'neutral' | 'good' | 'warn';
}) {
  return (
    <div className="flex flex-col justify-between gap-2 rounded-xl border border-border bg-card p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">{label}</span>
        {badge ? (
          <span
            className={cn(
              'rounded-full border px-1.5 py-0.5 font-mono text-[10px] tabular-nums',
              badgeTone === 'good' && 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
              badgeTone === 'warn' && 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400',
              badgeTone === 'neutral' && 'border-border bg-muted/50 text-muted-foreground',
            )}
          >
            {badge}
          </span>
        ) : null}
      </div>
      <div className="font-mono text-lg font-semibold tracking-tight tabular-nums">{value}</div>
      <p className="text-[11px] leading-snug text-muted-foreground">{sub}</p>
    </div>
  );
}

function ParamCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="border-border px-3 py-2.5 sm:border-r sm:border-b last:border-r-0">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-mono text-xs font-medium">{value}</dd>
    </div>
  );
}
