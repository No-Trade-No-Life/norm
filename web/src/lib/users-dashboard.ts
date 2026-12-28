import type { UserStatsDailyPoint, UserStatsResponse } from '../types';

export type SignupTrendWindow = 7 | 30;

export type UserFunnelStepId =
  | 'total'
  | 'non_empty'
  | 'consumer'
  | 'used_consumer'
  | 'billed_requests'
  | 'funded';

export type UserFunnelStep = {
  id: UserFunnelStepId;
  count: number;
  shareOfTotalPct: number;
  stepConversionPct: number | null;
};

export type UserMetricRowId =
  | 'total_principals'
  | 'non_empty'
  | 'empty'
  | 'consumer_key'
  | 'used_consumer'
  | 'billed_requests'
  | 'funded'
  | 'supply_providers'
  | 'public_sellers'
  | 'buyer_config';

export type UserMetricRow = {
  id: UserMetricRowId;
  count: number;
  shareOfTotalPct: number;
  secondaryCount?: number;
  tertiaryCount?: number;
};

export type DailySignupChartRow = {
  dayUtc: string;
  label: string;
  newAccounts: number;
  cumulative: number;
};

export type DailySignupSummary = {
  series: DailySignupChartRow[];
  total: number;
  dailyAvg: number;
  peakDay: string | null;
  peakCount: number;
};

export function pctOf(part: number, whole: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0;
  return Math.max(0, Math.min(100, (part / whole) * 100));
}

export function formatPctText(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '—';
  if (pct === 0) return '0%';
  if (pct >= 99.95) return '100%';
  return `${pct.toFixed(1)}%`;
}

export function formatUtcTimestamp(unixSeconds: number | null | undefined): string {
  if (!unixSeconds || !Number.isFinite(unixSeconds)) return '—';
  const d = new Date(unixSeconds * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${day} ${hh}:${mm} UTC`;
}

export function formatUtcDateOnly(unixSeconds: number | null | undefined): string {
  if (!unixSeconds || !Number.isFinite(unixSeconds)) return '—';
  const d = new Date(unixSeconds * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildUserFunnel(data: UserStatsResponse | undefined): UserFunnelStep[] {
  if (!data) return [];
  const total = data.summary.total_principals;
  const raw: Array<{ id: UserFunnelStepId; count: number }> = [
    { id: 'total', count: total },
    { id: 'non_empty', count: data.summary.non_empty_principals },
    { id: 'consumer', count: data.consumers.users_with_consumer },
    { id: 'used_consumer', count: data.consumers.users_ever_used_consumer },
    { id: 'billed_requests', count: data.summary.with_requests },
    { id: 'funded', count: data.summary.with_recharge },
  ];

  return raw.map((item, idx) => {
    const prev = idx > 0 ? raw[idx - 1].count : null;
    return {
      id: item.id,
      count: item.count,
      shareOfTotalPct: pctOf(item.count, total),
      stepConversionPct: prev === null ? null : prev > 0 ? pctOf(item.count, prev) : 0,
    };
  });
}

export function buildDailySignupSummary(
  points: ReadonlyArray<UserStatsDailyPoint> | undefined,
  windowDays: SignupTrendWindow,
): DailySignupSummary {
  if (!points || points.length === 0) {
    return { series: [], total: 0, dailyAvg: 0, peakDay: null, peakCount: 0 };
  }
  const sliced = points.slice(-windowDays);
  let cumulative = 0;
  let peakDay: string | null = null;
  let peakCount = 0;

  const series: DailySignupChartRow[] = sliced.map((p) => {
    const n = Math.max(0, Math.trunc(p.new_accounts));
    cumulative += n;
    if (n > peakCount) {
      peakCount = n;
      peakDay = p.day_utc;
    }
    return {
      dayUtc: p.day_utc,
      label: p.day_utc.slice(5),
      newAccounts: n,
      cumulative,
    };
  });

  return {
    series,
    total: cumulative,
    dailyAvg: sliced.length > 0 ? cumulative / sliced.length : 0,
    peakDay,
    peakCount,
  };
}

export function buildUserMetricRows(data: UserStatsResponse | undefined): UserMetricRow[] {
  if (!data) return [];
  const total = data.summary.total_principals;
  return [
    {
      id: 'total_principals',
      count: total,
      shareOfTotalPct: total > 0 ? 100 : 0,
    },
    {
      id: 'non_empty',
      count: data.summary.non_empty_principals,
      shareOfTotalPct: pctOf(data.summary.non_empty_principals, total),
    },
    {
      id: 'empty',
      count: data.summary.empty_principals,
      shareOfTotalPct: pctOf(data.summary.empty_principals, total),
    },
    {
      id: 'consumer_key',
      count: data.consumers.users_with_consumer,
      shareOfTotalPct: pctOf(data.consumers.users_with_consumer, total),
      secondaryCount: data.consumers.users_with_active_consumer,
      tertiaryCount: data.consumers.total_consumers,
    },
    {
      id: 'used_consumer',
      count: data.consumers.users_ever_used_consumer,
      shareOfTotalPct: pctOf(data.consumers.users_ever_used_consumer, total),
    },
    {
      id: 'billed_requests',
      count: data.summary.with_requests,
      shareOfTotalPct: pctOf(data.summary.with_requests, total),
      secondaryCount: data.summary.with_10plus_requests,
      tertiaryCount: data.summary.total_requests,
    },
    {
      id: 'funded',
      count: data.summary.with_recharge,
      shareOfTotalPct: pctOf(data.summary.with_recharge, total),
      secondaryCount: data.summary.positive_balance,
      tertiaryCount: data.summary.with_withdraw,
    },
    {
      id: 'supply_providers',
      count: data.roles.users_with_any_provider,
      shareOfTotalPct: pctOf(data.roles.users_with_any_provider, total),
      secondaryCount: data.roles.users_with_active_provider,
      tertiaryCount: data.roles.active_providers,
    },
    {
      id: 'public_sellers',
      count: data.roles.users_with_public_listing,
      shareOfTotalPct: pctOf(data.roles.users_with_public_listing, total),
      secondaryCount: data.summary.with_earn,
    },
    {
      id: 'buyer_config',
      count: data.roles.users_with_trusted_hosts,
      shareOfTotalPct: pctOf(data.roles.users_with_trusted_hosts, total),
      secondaryCount: data.roles.users_with_buy_limits,
    },
  ];
}
