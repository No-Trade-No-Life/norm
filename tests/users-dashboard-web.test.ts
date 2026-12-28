import { describe, expect, it } from 'vitest';

import {
  buildDailySignupSummary,
  buildUserFunnel,
  buildUserMetricRows,
  formatPctText,
  formatUtcDateOnly,
  formatUtcTimestamp,
  pctOf,
} from '../web/src/lib/users-dashboard';
import type { UserStatsResponse } from '../web/src/types';

function makeResponse(overrides?: Partial<UserStatsResponse>): UserStatsResponse {
  return {
    generated_at: 1_798_451_340, // 2026-12-28 09:49 UTC
    cache_ttl_seconds: 600,
    next_refresh_at: 1_798_451_940,
    summary: {
      total_principals: 107,
      non_empty_principals: 47,
      empty_principals: 60,
      with_requests: 12,
      with_10plus_requests: 6,
      total_requests: 73_633,
      with_recharge: 6,
      with_withdraw: 1,
      with_earn: 4,
      with_spend: 12,
      positive_balance: 6,
      first_created_at: 1_795_533_359,
      last_created_at: 1_798_450_785,
    },
    activity: {
      new_24h: 1,
      new_7d: 3,
      new_30d: 77,
      active_users_24h: 3,
      active_users_7d: 6,
      active_users_30d: 9,
    },
    consumers: {
      total_consumers: 86,
      users_with_consumer: 44,
      users_with_active_consumer: 41,
      users_ever_used_consumer: 20,
    },
    roles: {
      total_providers: 33,
      active_providers: 21,
      users_with_any_provider: 10,
      users_with_active_provider: 5,
      users_with_public_listing: 1,
      users_with_trusted_hosts: 10,
      users_with_buy_limits: 1,
    },
    daily_new_accounts_30d: Array.from({ length: 30 }, (_, idx) => ({
      day_utc: `2026-12-${String(idx + 1).padStart(2, '0')}`,
      new_accounts: idx === 19 ? 8 : idx >= 27 ? 1 : 0,
    })),
    ...overrides,
  };
}

describe('users-dashboard 前端纯计算逻辑', () => {
  it('正确计算激活漏斗占比与步进转化率', () => {
    const funnel = buildUserFunnel(makeResponse());
    expect(funnel).toHaveLength(6);
    expect(funnel[0]).toEqual({ id: 'total', count: 107, shareOfTotalPct: 100, stepConversionPct: null });
    expect(funnel[1].id).toBe('non_empty');
    expect(funnel[1].shareOfTotalPct).toBeCloseTo((47 / 107) * 100, 3);
    expect(funnel[1].stepConversionPct).toBeCloseTo((47 / 107) * 100, 3);
    expect(funnel[5].id).toBe('funded');
    expect(funnel[5].stepConversionPct).toBeCloseTo(50, 3);
  });

  it('支持 7d / 30d 前端窗口切片并准确计算合计、日均与峰值', () => {
    const resp = makeResponse();
    const s30 = buildDailySignupSummary(resp.daily_new_accounts_30d, 30);
    expect(s30.series).toHaveLength(30);
    expect(s30.total).toBe(11);
    expect(s30.peakDay).toBe('2026-12-20');
    expect(s30.peakCount).toBe(8);
    expect(s30.series[29].cumulative).toBe(11);

    const s7 = buildDailySignupSummary(resp.daily_new_accounts_30d, 7);
    expect(s7.series).toHaveLength(7);
    expect(s7.total).toBe(3);
    expect(s7.peakCount).toBe(1);
  });

  it('构建 10 行分层与角色明细并在空数据时安全兜底', () => {
    const rows = buildUserMetricRows(makeResponse());
    expect(rows).toHaveLength(10);
    expect(rows.find((r) => r.id === 'consumer_key')?.secondaryCount).toBe(41);
    expect(rows.find((r) => r.id === 'supply_providers')?.tertiaryCount).toBe(21);

    expect(buildUserFunnel(undefined)).toEqual([]);
    expect(buildUserMetricRows(undefined)).toEqual([]);
    expect(buildDailySignupSummary(undefined, 30).total).toBe(0);
    expect(pctOf(5, 0)).toBe(0);
    expect(formatPctText(0)).toBe('0%');
    expect(formatPctText(100)).toBe('100%');
    expect(formatPctText(null)).toBe('—');
    expect(formatUtcTimestamp(1_798_451_340)).toBe('2026-12-28 09:49 UTC');
    expect(formatUtcDateOnly(1_795_533_359)).toBe('2026-11-24');
  });
});
