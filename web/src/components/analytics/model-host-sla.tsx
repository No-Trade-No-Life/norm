import { useMemo, useState } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { Empty, ErrorNote, SkeletonRows } from '../page';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { useI18n } from '../../i18n';
import { latency, tps } from '../../lib/format';
import { cn } from '../../lib/utils';
import { usePublicModelAnalytics } from '../../queries';
import type { PublicAnalyticsWindow } from '../../types';
import {
  CHART_COLORS,
  PublicWindowPicker,
  TOOLTIP_CONTENT_STYLE,
  formatBpsRate,
  formatBucketLabel,
  formatPct,
} from './chart-primitives';

/** 选中模型的跨主机实测速度与成功率（图表 10），按需展开加载。 */
export default function ModelHostSlaPanel({ model }: { model: string }) {
  const { t } = useI18n();
  const [window, setWindow] = useState<PublicAnalyticsWindow>('7d');
  const [metric, setMetric] = useState<'ttft' | 'total'>('ttft');
  const query = usePublicModelAnalytics(true, model, window);

  const hosts = query.data?.hosts ?? [];
  const maxMs = useMemo(() => {
    const vals = hosts.map((h) => (metric === 'ttft' ? (h.p95_ttft_ms ?? h.p95_latency_ms ?? 0) : (h.p95_latency_ms ?? 0)));
    return Math.max(...vals, 1);
  }, [hosts, metric]);

  const rateSeries = useMemo(
    () =>
      (query.data?.rate_series ?? [])
        .filter((pt) => pt.avg_rate_bps !== null)
        .map((pt) => ({
          label: formatBucketLabel(pt.bucket, '1d'),
          ratePct: Math.round((pt.avg_rate_bps! / 100) * 10) / 10,
          requests: pt.requests,
        })),
    [query.data],
  );

  if (query.data?.enabled === false) {
    return <p className="text-xs text-muted-foreground">{t('an.disabled')}</p>;
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-0.5 rounded-lg border border-border p-0.5">
          <Button size="xs" variant={metric === 'ttft' ? 'default' : 'ghost'} onClick={() => setMetric('ttft')}>
            {t('an.metric_ttft')}
          </Button>
          <Button size="xs" variant={metric === 'total' ? 'default' : 'ghost'} onClick={() => setMetric('total')}>
            {t('an.metric_total')}
          </Button>
        </div>
        <PublicWindowPicker value={window} onChange={setWindow} />
      </div>

      <p className="text-[11px] text-muted-foreground">{t('an.mk_model_sla_desc')}</p>

      {query.isError ? (
        <ErrorNote title={t('common.error')} message={(query.error as Error).message} />
      ) : query.isPending ? (
        <SkeletonRows rows={3} cols={3} />
      ) : hosts.length === 0 ? (
        <Empty className="border-0 py-4">{t('an.empty')}</Empty>
      ) : (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {hosts.map((row) => {
            const p50 = metric === 'ttft' ? (row.p50_ttft_ms ?? row.p50_latency_ms) : row.p50_latency_ms;
            const p95 = metric === 'ttft' ? (row.p95_ttft_ms ?? row.p95_latency_ms) : row.p95_latency_ms;
            const leftPct = p50 !== null ? Math.min(92, Math.round((p50 / maxMs) * 100)) : 0;
            const rightPct = p95 !== null ? Math.min(100, Math.round((p95 / maxMs) * 100)) : leftPct;
            const spanWidth = Math.max(4, rightPct - leftPct);
            return (
              <li key={row.host} className="flex flex-col gap-1.5 px-3 py-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="truncate font-mono font-medium" title={row.host}>
                    {row.host}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] tabular-nums">
                    <span className={cn(row.success_rate < 0.95 && 'text-destructive')}>
                      {formatPct(row.success_rate)}
                    </span>
                    {row.err_429 > 0 ? (
                      <Badge variant="outline" className="h-4 border-amber-500/40 px-1 text-[10px] text-amber-600">
                        429×{row.err_429}
                      </Badge>
                    ) : null}
                    <span className="text-muted-foreground">{tps(row.tps)}</span>
                  </div>
                </div>
                {/* P50 — P95 水平区间条 */}
                <div className="relative h-2 w-full rounded-full bg-muted">
                  <div
                    className="absolute inset-y-0 rounded-full bg-foreground/35"
                    style={{ left: `${leftPct}%`, width: `${spanWidth}%` }}
                  />
                  <div
                    className="absolute top-0 bottom-0 w-1 rounded-full bg-foreground"
                    style={{ left: `${leftPct}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[10px] text-muted-foreground tabular-nums">
                  <span>
                    P50 {latency(p50)} · P95 {latency(p95)}
                  </span>
                  <span>
                    {row.requests.toLocaleString('en-US')} req
                    {row.avg_rate_bps ? ` · ${formatBpsRate(row.avg_rate_bps)}` : ''}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {/* 成交倍率走势（double18 累积后自动呈现） */}
      {!query.isPending && !query.isError ? (
        <div className="rounded-lg border border-border/70 p-2.5">
          <p className="text-[11px] font-medium">{t('an.mk_rate_trend')}</p>
          {rateSeries.length > 0 ? (
            <div className="mt-2 h-28 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={rateSeries} margin={{ top: 4, right: 8, left: -16, bottom: 0 }}>
                  <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 10, fill: CHART_COLORS.muted }} tickLine={false} />
                  <YAxis
                    domain={[0, 100]}
                    tick={{ fontSize: 10, fill: CHART_COLORS.muted }}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={(v: number) => `${v}%`}
                  />
                  <Tooltip
                    contentStyle={TOOLTIP_CONTENT_STYLE}
                    formatter={(val) => [`${val ?? 0}%`, t('an.col_avg_rate')]}
                  />
                  <Line
                    type="monotone"
                    dataKey="ratePct"
                    stroke={CHART_COLORS.emerald}
                    strokeWidth={1.75}
                    dot={{ r: 2 }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <p className="mt-1 text-[11px] text-muted-foreground">{t('an.mk_rate_collecting')}</p>
          )}
        </div>
      ) : null}
    </div>
  );
}
