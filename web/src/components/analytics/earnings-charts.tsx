import { useMemo, useState } from 'react';
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { Empty, ErrorNote, Section, SkeletonRows } from '../page';
import { Badge } from '../ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { useI18n } from '../../i18n';
import { latency, providerName, usd } from '../../lib/format';
import { cn } from '../../lib/utils';
import { useAnalyticsEarnings, useProviders } from '../../queries';
import type { AnalyticsWindow } from '../../types';
import {
  AnalyticsWindowPicker,
  CHART_COLORS,
  TOOLTIP_CONTENT_STYLE,
  formatBpsRate,
  formatBucketLabel,
  formatPct,
  formatUsdAxis,
  nanosToUsdNumber,
} from './chart-primitives';

/** 卖方供给分析（图表 6 收入走势 + 图表 7 上游健康度矩阵），仅在用户展开面板时懒加载。 */
export default function EarningsChartsPanel() {
  const { t } = useI18n();
  const [window, setWindow] = useState<AnalyticsWindow>('30d');
  const earningsQ = useAnalyticsEarnings(true, window);
  const providersQ = useProviders(true);

  const providerMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of providersQ.data?.items ?? []) {
      map.set(p.id, providerName(p.label, p.base_url));
    }
    return map;
  }, [providersQ.data]);

  const seriesData = useMemo(() => {
    const bucket = earningsQ.data?.bucket ?? '1d';
    return (earningsQ.data?.series ?? []).map((pt) => ({
      ...pt,
      label: formatBucketLabel(pt.bucket, bucket),
      earnedUsd: nanosToUsdNumber(pt.earned_nanos),
    }));
  }, [earningsQ.data]);

  if (earningsQ.data?.enabled === false) {
    return <Empty>{t('an.disabled')}</Empty>;
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] text-muted-foreground">{t('an.disclaimer')}</p>
        <AnalyticsWindowPicker value={window} onChange={setWindow} />
      </div>

      {earningsQ.isError ? (
        <ErrorNote title={t('common.error')} message={(earningsQ.error as Error).message} />
      ) : null}

      {/* 图表 6：卖方收入与承接量走势 */}
      <Section title={t('an.earn_series_title')} description={t('an.earn_series_desc')}>
        {earningsQ.isPending ? (
          <SkeletonRows rows={3} cols={4} />
        ) : seriesData.length === 0 ? (
          <Empty className="border-0">{t('an.empty')}</Empty>
        ) : (
          <div className="h-56 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={seriesData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickLine={false} />
                <YAxis
                  yAxisId="usd"
                  tick={{ fontSize: 11, fill: CHART_COLORS.emerald }}
                  tickLine={false}
                  axisLine={false}
                  tickFormatter={(v: number) => formatUsdAxis(v)}
                />
                <YAxis
                  yAxisId="req"
                  orientation="right"
                  tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                  tickLine={false}
                  axisLine={false}
                />
                <Tooltip
                  contentStyle={TOOLTIP_CONTENT_STYLE}
                  formatter={(val, name) => {
                    const n = Number(val ?? 0);
                    if (name === t('an.leg_earned')) return [usd(Math.round(n * 1_000_000_000)), String(name)];
                    return [n.toLocaleString('en-US'), String(name)];
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar
                  yAxisId="usd"
                  dataKey="earnedUsd"
                  name={t('an.leg_earned')}
                  fill={CHART_COLORS.emerald}
                  radius={[3, 3, 0, 0]}
                />
                <Line
                  yAxisId="req"
                  type="monotone"
                  dataKey="requests"
                  name={t('an.col_requests')}
                  stroke={CHART_COLORS.ink}
                  strokeWidth={1.5}
                  dot={false}
                />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        )}
      </Section>

      {/* 图表 7：卖方上游 × 模型健康度矩阵 */}
      <Section title={t('an.earn_matrix_title')} description={t('an.earn_matrix_desc')} bodyClassName="p-0">
        {earningsQ.isPending ? (
          <SkeletonRows rows={3} cols={6} />
        ) : (earningsQ.data?.matrix ?? []).length === 0 ? (
          <Empty className="border-0">{t('an.empty')}</Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('an.col_name')}</TableHead>
                <TableHead className="text-right">{t('an.col_requests')}</TableHead>
                <TableHead className="text-right">{t('an.col_success')}</TableHead>
                <TableHead className="text-right">{t('an.col_rate_429')}</TableHead>
                <TableHead className="hidden text-right md:table-cell">{t('an.col_p95_ttft')}</TableHead>
                <TableHead className="hidden text-right lg:table-cell">{t('an.col_avg_rate')}</TableHead>
                <TableHead className="text-right">{t('an.col_earned')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {(earningsQ.data?.matrix ?? []).map((row) => (
                <TableRow key={`${row.provider_id}-${row.model}`}>
                  <TableCell>
                    <div className="font-mono text-xs">{row.model || '—'}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {providerMap.get(row.provider_id) ?? (row.host || row.provider_id)}
                    </div>
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {row.requests.toLocaleString('en-US')}
                  </TableCell>
                  <TableCell
                    className={cn(
                      'text-right font-mono text-xs tabular-nums',
                      row.success_rate < 0.95 && 'text-destructive',
                    )}
                  >
                    {formatPct(row.success_rate)}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs tabular-nums">
                    {row.rate_429 >= 0.02 ? (
                      <Badge variant="outline" className="border-destructive/50 text-destructive">
                        {formatPct(row.rate_429)}
                      </Badge>
                    ) : (
                      formatPct(row.rate_429)
                    )}
                  </TableCell>
                  <TableCell className="hidden text-right font-mono text-xs tabular-nums md:table-cell">
                    {latency(row.p95_ttft_ms ?? row.p95_latency_ms)}
                  </TableCell>
                  <TableCell className="hidden text-right font-mono text-xs tabular-nums lg:table-cell">
                    {formatBpsRate(row.avg_rate_bps)}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs font-medium tabular-nums text-emerald-600 dark:text-emerald-400">
                    {usd(row.earned_nanos)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>
    </div>
  );
}
