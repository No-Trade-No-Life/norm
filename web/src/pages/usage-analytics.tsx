import { XIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from 'recharts';

import {
  AnalyticsWindowPicker,
  CHART_COLORS,
  TOOLTIP_CONTENT_STYLE,
  formatBucketLabel,
  formatCompactNumber,
  formatPct,
  formatUsdAxis,
  nanosToUsdNumber,
} from '../components/analytics/chart-primitives';
import { Empty, ErrorNote, Section, SkeletonRows } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useI18n } from '../i18n';
import { bytes, bytesExact, estimateEgressSavings, latency, providerName, tokens, usd } from '../lib/format';
import { cn } from '../lib/utils';
import {
  useAnalyticsUsageBreakdown,
  useAnalyticsUsageEfficiency,
  useAnalyticsUsageSeries,
  useAnalyticsUsageStability,
  useConsumers,
  useProviders,
} from '../queries';
import type { AnalyticsWindow, BreakdownDimension } from '../types';
import { UsageShell } from './usage-shell';

type AnalyticsSubTab = 'trends' | 'stability' | 'efficiency';
type SeriesMode = 'cost' | 'tokens' | 'traffic' | 'multimodal';
type LatencyMode = 'ttft' | 'total';
type CrossFilter = { dim: 'model' | 'consumer' | 'provider'; value: string; label: string } | null;

/**
 * 账本 · 分析图表（懒加载路由，Recharts 独立拆包）。
 *
 * 按子标签按需查询 AE：
 *   - 走势与归因（默认）：仅发 series + 当前维度的 breakdown（图表 1/2/3）；
 *   - 稳定性与异常：切换时才发 stability（图表 4）；
 *   - 缓存亲和与桥接：切换时才发 efficiency（图表 5 + 个人方言→协议矩阵）。
 */
export default function UsageAnalyticsPage() {
  const { t } = useI18n();
  const [window, setWindow] = useState<AnalyticsWindow>('7d');
  const [subTab, setSubTab] = useState<AnalyticsSubTab>('trends');
  const [seriesMode, setSeriesMode] = useState<SeriesMode>('cost');
  const [latencyMode, setLatencyMode] = useState<LatencyMode>('ttft');
  const [dimension, setDimension] = useState<BreakdownDimension>('model');
  const [crossFilter, setCrossFilter] = useState<CrossFilter>(null);

  const seriesFilter = useMemo(() => {
    if (!crossFilter) return undefined;
    if (crossFilter.dim === 'model') return { model: crossFilter.value };
    if (crossFilter.dim === 'consumer') return { consumerId: crossFilter.value };
    return { providerId: crossFilter.value };
  }, [crossFilter]);

  const seriesQ = useAnalyticsUsageSeries(subTab === 'trends', window, seriesFilter);
  const breakdownQ = useAnalyticsUsageBreakdown(subTab === 'trends', window, dimension);
  const stabilityQ = useAnalyticsUsageStability(subTab === 'stability', window);
  const efficiencyQ = useAnalyticsUsageEfficiency(subTab === 'efficiency', window);

  // 仅当需要把 consumer_id / provider_id 映射为可读备注名时按需拉取，不平白多打管理面接口。
  const needConsumers = subTab === 'trends' && dimension === 'consumer';
  const needProviders = (subTab === 'trends' && dimension === 'provider') || subTab === 'stability';
  const consumersQ = useConsumers(needConsumers);
  const providersQ = useProviders(needProviders);

  const consumerMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of consumersQ.data?.items ?? []) {
      map.set(item.id, item.name ? `${item.name} (${item.key_hint})` : item.key_hint);
    }
    return map;
  }, [consumersQ.data]);

  const providerMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of providersQ.data?.items ?? []) {
      map.set(item.id, providerName(item.label, item.base_url));
    }
    return map;
  }, [providersQ.data]);

  const resolveKeyLabel = (dim: BreakdownDimension, key: string): string => {
    if (!key) return '—';
    if (dim === 'consumer') return consumerMap.get(key) ?? key;
    if (dim === 'provider') return providerMap.get(key) ?? key;
    if (dim === 'kind') {
      if (key === 'chat') return t('an.leg_kind_chat');
      if (key === 'decision') return t('an.leg_kind_decision');
      if (key === 'embedding') return t('an.leg_kind_embedding');
      if (key === 'image') return t('an.leg_kind_image');
      if (key === 'audio') return t('an.leg_kind_audio');
      if (key === 'video') return t('an.leg_kind_video');
      if (key === 'search') return t('an.leg_kind_search');
    }
    return key;
  };

  const disabled =
    (subTab === 'trends' && seriesQ.data?.enabled === false) ||
    (subTab === 'stability' && stabilityQ.data?.enabled === false) ||
    (subTab === 'efficiency' && efficiencyQ.data?.enabled === false);

  const seriesData = useMemo(() => {
    const bucket = seriesQ.data?.bucket ?? '1d';
    return (seriesQ.data?.series ?? []).map((pt) => ({
      ...pt,
      label: formatBucketLabel(pt.bucket, bucket),
      marketUsd: nanosToUsdNumber(pt.market_token_nanos),
      ownedUsd: nanosToUsdNumber(pt.owned_token_nanos),
      gasUsd: nanosToUsdNumber(pt.gas_billed_nanos),
      freshInput: Math.max(0, pt.input_tokens - pt.cached_tokens),
      cachePct: pt.cache_hit_rate !== null ? Math.round(pt.cache_hit_rate * 1000) / 10 : null,
      audioSec: Math.round((pt.audio_ms / 1000) * 10) / 10,
      trafficBytes: pt.traffic_bytes ?? 0,
      avgTrafficBytes:
        (pt.traffic_measured_requests ?? 0) > 0
          ? Math.round((pt.traffic_bytes ?? 0) / (pt.traffic_measured_requests ?? 1))
          : null,
    }));
  }, [seriesQ.data]);

  const trendsSummary = useMemo(() => {
    const pts = seriesQ.data?.series ?? [];
    let requests = 0;
    let okRequests = 0;
    let tokenNanos = 0;
    let gasNanos = 0;
    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    let trafficBytes = 0;
    let trafficMeasured = 0;
    for (const pt of pts) {
      requests += pt.requests;
      okRequests += pt.ok_requests;
      tokenNanos += pt.token_billed_nanos;
      gasNanos += pt.gas_billed_nanos;
      inputTokens += pt.input_tokens;
      cachedTokens += pt.cached_tokens;
      outputTokens += pt.output_tokens;
      trafficBytes += pt.traffic_bytes ?? 0;
      trafficMeasured += pt.traffic_measured_requests ?? 0;
    }
    return {
      requests,
      okRequests,
      successRate: requests > 0 ? okRequests / requests : null,
      tokenNanos,
      gasNanos,
      totalNanos: tokenNanos + gasNanos,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      cacheRate: inputTokens > 0 ? Math.min(1, cachedTokens / inputTokens) : null,
      trafficBytes,
      trafficMeasured,
      avgTrafficBytes: trafficMeasured > 0 ? Math.round(trafficBytes / trafficMeasured) : null,
    };
  }, [seriesQ.data]);

  const errorSeriesData = useMemo(() => {
    const bucket = stabilityQ.data?.bucket ?? '1d';
    return (stabilityQ.data?.error_series ?? []).map((pt) => ({
      ...pt,
      label: formatBucketLabel(pt.bucket, bucket),
    }));
  }, [stabilityQ.data]);

  const scatterData = useMemo(
    () =>
      (stabilityQ.data?.scatter ?? []).map((pt) => ({
        ...pt,
        label: `${providerMap.get(pt.provider_id) ?? pt.host} · ${pt.model || '—'}`,
        xMs: pt.p95_ttft_ms ?? pt.p95_latency_ms ?? 0,
        yPct: Math.round(pt.success_rate * 1000) / 10,
        highRetry: pt.retry_rate >= 0.05,
      })),
    [providerMap, stabilityQ.data],
  );

  const stickyChartData = useMemo(
    () =>
      (efficiencyQ.data?.sticky_cache ?? []).map((item) => ({
        name: item.model ? `${item.model} (${item.protocol})` : item.protocol,
        stickyPct: item.sticky_cache_rate !== null ? Math.round(item.sticky_cache_rate * 1000) / 10 : null,
        nonStickyPct: item.non_sticky_cache_rate !== null ? Math.round(item.non_sticky_cache_rate * 1000) / 10 : null,
        stickyRequests: item.sticky_requests,
        nonStickyRequests: item.non_sticky_requests,
      })),
    [efficiencyQ.data],
  );

  return (
    <UsageShell title={t('an.title')} description={t('an.desc')}>
      {/* 顶部控制条：子视图切换 + 时间窗 + AE 抽样边界声明 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border p-0.5">
          {(
            [
              { id: 'trends', label: t('an.tab_trends') },
              { id: 'stability', label: t('an.tab_stability') },
              { id: 'efficiency', label: t('an.tab_efficiency') },
            ] as const
          ).map((item) => (
            <Button
              key={item.id}
              size="xs"
              variant={subTab === item.id ? 'default' : 'ghost'}
              onClick={() => setSubTab(item.id)}
            >
              {item.label}
            </Button>
          ))}
        </div>

        <AnalyticsWindowPicker value={window} onChange={setWindow} />
      </div>

      <p className="text-[11px] text-muted-foreground">{t('an.disclaimer')}</p>

      {crossFilter && subTab === 'trends' ? (
        <div className="flex items-center gap-2">
          <Badge variant="secondary" className="gap-1.5 py-1 text-xs font-normal">
            <span>{t('an.filter_active', { label: crossFilter.label })}</span>
            <button
              type="button"
              onClick={() => setCrossFilter(null)}
              aria-label={t('an.filter_clear')}
              className="rounded p-0.5 hover:bg-muted"
            >
              <XIcon className="size-3" />
            </button>
          </Badge>
        </div>
      ) : null}

      {disabled ? <Empty>{t('an.disabled')}</Empty> : null}

      {/* ── 子视图 1：走势、延迟分位与归因拆解（图表 1 / 2 / 3） ── */}
      {!disabled && subTab === 'trends' ? (
        <div className="flex flex-col gap-4">
          {seriesQ.isError ? (
            <ErrorNote title={t('common.error')} message={(seriesQ.error as Error).message} />
          ) : null}

          {/* 窗口汇总 KPI 卡：费用 / 请求 / Token / 流量 */}
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex flex-col gap-1 rounded-xl border border-border bg-card p-3.5">
              <span className="text-xs text-muted-foreground">{t('an.kpi_cost')}</span>
              <div className="font-mono text-lg font-semibold tracking-tight tabular-nums">
                {seriesQ.isPending ? '…' : usd(trendsSummary.totalNanos)}
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground tabular-nums">
                {t('an.kpi_cost_sub', { token: usd(trendsSummary.tokenNanos), gas: usd(trendsSummary.gasNanos) })}
              </p>
            </div>
            <div className="flex flex-col gap-1 rounded-xl border border-border bg-card p-3.5">
              <span className="text-xs text-muted-foreground">{t('an.kpi_requests')}</span>
              <div className="font-mono text-lg font-semibold tracking-tight tabular-nums">
                {seriesQ.isPending ? '…' : trendsSummary.requests.toLocaleString('en-US')}
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground tabular-nums">
                {t('an.kpi_requests_sub', {
                  rate: formatPct(trendsSummary.successRate),
                  ok: trendsSummary.okRequests.toLocaleString('en-US'),
                })}
              </p>
            </div>
            <div className="flex flex-col gap-1 rounded-xl border border-border bg-card p-3.5">
              <span className="text-xs text-muted-foreground">{t('an.kpi_tokens')}</span>
              <div className="font-mono text-lg font-semibold tracking-tight tabular-nums">
                {seriesQ.isPending ? '…' : tokens(trendsSummary.totalTokens)}
              </div>
              <p className="text-[11px] leading-snug text-muted-foreground tabular-nums">
                {t('an.kpi_tokens_sub', {
                  inTok: tokens(trendsSummary.inputTokens),
                  outTok: tokens(trendsSummary.outputTokens),
                  cache: formatPct(trendsSummary.cacheRate),
                })}
              </p>
            </div>
            {(() => {
              const savings = estimateEgressSavings(trendsSummary.trafficBytes);
              const trafficTooltip = t('an.kpi_traffic_tooltip', {
                exact: bytesExact(trendsSummary.trafficBytes),
                egress: bytes(savings.egressBytes),
                usEast: usd(savings.usEastNanos),
                apac: usd(savings.apacGcpNanos),
              });
              return (
                <button
                  type="button"
                  onClick={() => setSeriesMode('traffic')}
                  title={trafficTooltip}
                  className={cn(
                    'flex flex-col gap-1 rounded-xl border bg-card p-3.5 text-left transition-colors hover:bg-muted/40',
                    seriesMode === 'traffic' ? 'border-foreground/50' : 'border-border',
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-xs text-muted-foreground">{t('an.kpi_traffic')}</span>
                    {!seriesQ.isPending && savings.usEastNanos > 0 ? (
                      <span className="shrink-0 whitespace-nowrap rounded-full border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-emerald-600 dark:text-emerald-400">
                        {t('an.kpi_traffic_saved_badge', { saved: usd(savings.usEastNanos) })}
                      </span>
                    ) : null}
                  </div>
                  <div className="font-mono text-lg font-semibold tracking-tight tabular-nums">
                    {seriesQ.isPending ? '…' : bytes(trendsSummary.trafficBytes)}
                  </div>
                  <p className="truncate text-[11px] leading-snug text-muted-foreground tabular-nums">
                    {trendsSummary.avgTrafficBytes !== null
                      ? t('an.kpi_traffic_sub', {
                          avg: bytes(trendsSummary.avgTrafficBytes),
                          apac: usd(savings.apacGcpNanos),
                        })
                      : t('an.kpi_traffic_sub_empty')}
                  </p>
                </button>
              );
            })()}
          </div>

          {/* 图表 1：费用 / Token / 流量 / 多模态 */}
          <Section
            title={t('an.cost_title')}
            description={t('an.cost_desc')}
            actions={
              <div className="flex flex-wrap items-center gap-0.5 rounded-lg border border-border p-0.5">
                {(
                  [
                    { id: 'cost', label: t('an.mode_cost') },
                    { id: 'tokens', label: t('an.mode_tokens') },
                    { id: 'traffic', label: t('an.mode_traffic') },
                    { id: 'multimodal', label: t('an.mode_multimodal') },
                  ] as const
                ).map((m) => (
                  <Button
                    key={m.id}
                    size="xs"
                    variant={seriesMode === m.id ? 'default' : 'ghost'}
                    onClick={() => setSeriesMode(m.id)}
                  >
                    {m.label}
                  </Button>
                ))}
              </div>
            }
          >
            {seriesQ.isPending ? (
              <SkeletonRows rows={4} cols={4} />
            ) : seriesData.length === 0 ? (
              <Empty className="border-0">{t('an.empty')}</Empty>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={seriesData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickLine={false} />
                    <YAxis
                      yAxisId="left"
                      tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                      tickLine={false}
                      axisLine={false}
                      width={seriesMode === 'traffic' ? 66 : undefined}
                      tickFormatter={(v: number) =>
                        seriesMode === 'cost'
                          ? formatUsdAxis(v)
                          : seriesMode === 'traffic'
                            ? bytes(v)
                            : formatCompactNumber(v)
                      }
                    />
                    {seriesMode === 'traffic' ? (
                      <YAxis
                        yAxisId="right"
                        orientation="right"
                        width={66}
                        tick={{ fontSize: 11, fill: CHART_COLORS.emerald }}
                        tickLine={false}
                        axisLine={false}
                        tickFormatter={(v: number) => bytes(v)}
                      />
                    ) : seriesMode !== 'multimodal' ? (
                      <YAxis
                        yAxisId="right"
                        orientation="right"
                        domain={[0, 100]}
                        tick={{ fontSize: 11, fill: CHART_COLORS.emerald }}
                        tickLine={false}
                        axisLine={false}
                        tickFormatter={(v: number) => `${v}%`}
                      />
                    ) : null}
                    <Tooltip
                      contentStyle={TOOLTIP_CONTENT_STYLE}
                      formatter={(val, name) => {
                        const n = Number(val ?? 0);
                        if (name === t('an.leg_cache_rate')) return [`${n}%`, String(name)];
                        if (seriesMode === 'traffic') return [`${bytes(n)} (${bytesExact(n)})`, String(name)];
                        if (seriesMode === 'cost') return [usd(Math.round(n * 1_000_000_000)), String(name)];
                        // Token 系列看的是这一桶的原值（轴仍是紧凑刻度）；多模态混着秒与张数，仍用紧凑计数。
                        if (seriesMode === 'tokens') return [Math.round(n).toLocaleString('en-US'), String(name)];
                        return [formatCompactNumber(n), String(name)];
                      }}
                    />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    {seriesMode === 'cost' ? (
                      <>
                        <Bar
                          yAxisId="left"
                          dataKey="marketUsd"
                          stackId="cost"
                          name={t('an.leg_market_token')}
                          fill={CHART_COLORS.ink}
                          radius={[0, 0, 0, 0]}
                        />
                        <Bar
                          yAxisId="left"
                          dataKey="ownedUsd"
                          stackId="cost"
                          name={t('an.leg_owned_token')}
                          fill={CHART_COLORS.inkSoft}
                        />
                        <Bar
                          yAxisId="left"
                          dataKey="gasUsd"
                          stackId="cost"
                          name={t('an.leg_gas')}
                          fill={CHART_COLORS.inkFaint}
                          radius={[3, 3, 0, 0]}
                        />
                        <Line
                          yAxisId="right"
                          type="monotone"
                          dataKey="cachePct"
                          name={t('an.leg_cache_rate')}
                          stroke={CHART_COLORS.emerald}
                          strokeWidth={1.75}
                          dot={false}
                          connectNulls
                        />
                      </>
                    ) : seriesMode === 'tokens' ? (
                      <>
                        <Bar
                          yAxisId="left"
                          dataKey="freshInput"
                          stackId="tok"
                          name={t('an.leg_input_fresh')}
                          fill={CHART_COLORS.ink}
                        />
                        <Bar
                          yAxisId="left"
                          dataKey="cached_tokens"
                          stackId="tok"
                          name={t('an.leg_cached')}
                          fill={CHART_COLORS.emerald}
                        />
                        <Bar
                          yAxisId="left"
                          dataKey="output_tokens"
                          stackId="tok"
                          name={t('an.leg_output')}
                          fill={CHART_COLORS.inkSoft}
                          radius={[3, 3, 0, 0]}
                        />
                        <Line
                          yAxisId="right"
                          type="monotone"
                          dataKey="cachePct"
                          name={t('an.leg_cache_rate')}
                          stroke={CHART_COLORS.emerald}
                          strokeWidth={1.75}
                          dot={false}
                          connectNulls
                        />
                      </>
                    ) : seriesMode === 'traffic' ? (
                      <>
                        <Bar
                          yAxisId="left"
                          dataKey="trafficBytes"
                          name={t('an.leg_traffic')}
                          fill={CHART_COLORS.ink}
                          radius={[3, 3, 0, 0]}
                        />
                        <Line
                          yAxisId="right"
                          type="monotone"
                          dataKey="avgTrafficBytes"
                          name={t('an.leg_avg_traffic')}
                          stroke={CHART_COLORS.emerald}
                          strokeWidth={1.75}
                          dot={false}
                          connectNulls
                        />
                      </>
                    ) : (
                      <>
                        <Bar
                          yAxisId="left"
                          dataKey="image_count"
                          stackId="mm"
                          name={t('an.leg_images')}
                          fill={CHART_COLORS.ink}
                        />
                        <Bar
                          yAxisId="left"
                          dataKey="audioSec"
                          stackId="mm"
                          name={t('an.leg_audio_sec')}
                          fill={CHART_COLORS.inkSoft}
                        />
                        <Bar
                          yAxisId="left"
                          dataKey="search_requests"
                          stackId="mm"
                          name={t('an.leg_search')}
                          fill={CHART_COLORS.inkFaint}
                          radius={[3, 3, 0, 0]}
                        />
                      </>
                    )}
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            )}
          </Section>

          {/* 图表 3：延迟分位（P50/P95 TTFT 或总延迟）+ 端到端 TPS */}
          <Section
            title={t('an.latency_title')}
            description={t('an.latency_desc')}
            actions={
              <div className="flex items-center gap-0.5 rounded-lg border border-border p-0.5">
                <Button
                  size="xs"
                  variant={latencyMode === 'ttft' ? 'default' : 'ghost'}
                  onClick={() => setLatencyMode('ttft')}
                >
                  {t('an.metric_ttft')}
                </Button>
                <Button
                  size="xs"
                  variant={latencyMode === 'total' ? 'default' : 'ghost'}
                  onClick={() => setLatencyMode('total')}
                >
                  {t('an.metric_total')}
                </Button>
              </div>
            }
          >
            {seriesQ.isPending ? (
              <SkeletonRows rows={3} cols={4} />
            ) : seriesData.length === 0 ? (
              <Empty className="border-0">{t('an.empty')}</Empty>
            ) : (
              <div className="h-60 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={seriesData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickLine={false} />
                    <YAxis
                      yAxisId="ms"
                      tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={(v: number) => `${v}ms`}
                    />
                    <YAxis
                      yAxisId="tps"
                      orientation="right"
                      tick={{ fontSize: 11, fill: CHART_COLORS.emerald }}
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={(v: number) => `${v} t/s`}
                    />
                    <Tooltip
                      contentStyle={TOOLTIP_CONTENT_STYLE}
                      formatter={(val, name) => {
                        const n = Number(val ?? 0);
                        if (name === t('an.leg_tps')) return [`${n} tok/s`, String(name)];
                        return [latency(n), String(name)];
                      }}
                    />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Line
                      yAxisId="ms"
                      type="monotone"
                      dataKey={latencyMode === 'ttft' ? 'p50_ttft_ms' : 'p50_latency_ms'}
                      name={t('an.leg_p50')}
                      stroke={CHART_COLORS.ink}
                      strokeWidth={1.75}
                      dot={false}
                      connectNulls
                    />
                    <Line
                      yAxisId="ms"
                      type="monotone"
                      dataKey={latencyMode === 'ttft' ? 'p95_ttft_ms' : 'p95_latency_ms'}
                      name={t('an.leg_p95')}
                      stroke={CHART_COLORS.inkSoft}
                      strokeWidth={1.5}
                      strokeDasharray="4 4"
                      dot={false}
                      connectNulls
                    />
                    <Line
                      yAxisId="tps"
                      type="monotone"
                      dataKey="tps"
                      name={t('an.leg_tps')}
                      stroke={CHART_COLORS.emerald}
                      strokeWidth={1.5}
                      dot={false}
                      connectNulls
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            )}
          </Section>

          {/* 图表 2：消费归因拆解（点击行交叉筛选上方走势图） */}
          <Section
            title={t('an.breakdown_title')}
            description={t('an.breakdown_desc')}
            bodyClassName="p-0"
            actions={
              <div className="flex flex-wrap items-center gap-0.5 rounded-lg border border-border p-0.5">
                {(
                  [
                    { id: 'model', label: t('an.dim_model') },
                    { id: 'consumer', label: t('an.dim_consumer') },
                    { id: 'provider', label: t('an.dim_provider') },
                    { id: 'kind', label: t('an.dim_kind') },
                  ] as const
                ).map((d) => (
                  <Button
                    key={d.id}
                    size="xs"
                    variant={dimension === d.id ? 'default' : 'ghost'}
                    onClick={() => setDimension(d.id)}
                  >
                    {d.label}
                  </Button>
                ))}
              </div>
            }
          >
            {breakdownQ.isError ? (
              <div className="p-3">
                <ErrorNote title={t('common.error')} message={(breakdownQ.error as Error).message} />
              </div>
            ) : breakdownQ.isPending ? (
              <SkeletonRows rows={4} cols={6} />
            ) : (breakdownQ.data?.items ?? []).length === 0 ? (
              <Empty className="border-0">{t('an.empty')}</Empty>
            ) : (
              (() => {
                const items = breakdownQ.data?.items ?? [];
                const maxTotal = Math.max(...items.map((i) => i.total_billed_nanos), 1);
                return (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('an.col_name')}</TableHead>
                        <TableHead className="w-24 text-right">{t('an.col_requests')}</TableHead>
                        <TableHead className="hidden w-24 text-right sm:table-cell">{t('an.col_success')}</TableHead>
                        <TableHead className="hidden w-24 text-right md:table-cell">{t('an.col_cache')}</TableHead>
                        <TableHead className="hidden w-24 text-right md:table-cell">{t('an.col_p95')}</TableHead>
                        <TableHead className="hidden w-28 text-right sm:table-cell">{t('an.col_traffic')}</TableHead>
                        <TableHead className="w-32 text-right">{t('an.col_total_cost')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {items.map((item) => {
                        const label = resolveKeyLabel(dimension, item.key);
                        const pctWidth = Math.max(4, Math.round((item.total_billed_nanos / maxTotal) * 100));
                        const clickable = dimension !== 'kind' && Boolean(item.key);
                        const selected =
                          crossFilter !== null && crossFilter.dim === dimension && crossFilter.value === item.key;
                        return (
                          <TableRow
                            key={item.key || '__empty__'}
                            onClick={() => {
                              if (!clickable) return;
                              if (selected) setCrossFilter(null);
                              else setCrossFilter({ dim: dimension, value: item.key, label });
                            }}
                            className={cn(
                              clickable && 'cursor-pointer hover:bg-muted/60',
                              selected && 'bg-muted/80 font-medium',
                            )}
                          >
                            <TableCell>
                              <div className="flex flex-col gap-1">
                                <span className="max-w-72 truncate font-mono text-xs" title={label}>
                                  {label}
                                </span>
                                <div className="h-1.5 w-full max-w-64 overflow-hidden rounded-full bg-muted">
                                  <div
                                    className="h-full rounded-full bg-foreground/70"
                                    style={{ width: `${pctWidth}%` }}
                                  />
                                </div>
                              </div>
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              {item.requests.toLocaleString('en-US')}
                            </TableCell>
                            <TableCell
                              className={cn(
                                'hidden text-right font-mono text-xs tabular-nums sm:table-cell',
                                item.success_rate < 0.95 && 'text-destructive',
                              )}
                            >
                              {formatPct(item.success_rate)}
                            </TableCell>
                            <TableCell className="hidden text-right font-mono text-xs tabular-nums md:table-cell">
                              {formatPct(item.cache_hit_rate)}
                            </TableCell>
                            <TableCell className="hidden text-right font-mono text-xs tabular-nums md:table-cell">
                              {latency(item.p95_latency_ms)}
                            </TableCell>
                            <TableCell
                              className="hidden text-right font-mono text-xs tabular-nums sm:table-cell"
                              title={bytesExact(item.traffic_bytes ?? 0)}
                            >
                              <div>{bytes(item.traffic_bytes ?? 0)}</div>
                              <div className="text-[10px] text-muted-foreground">
                                {(item.traffic_measured_requests ?? 0) > 0
                                  ? `${bytes((item.traffic_bytes ?? 0) / (item.traffic_measured_requests ?? 1))}/req`
                                  : '—'}
                              </div>
                            </TableCell>
                            <TableCell className="text-right font-mono text-xs tabular-nums">
                              <div>{usd(item.total_billed_nanos)}</div>
                              <div className="text-[10px] text-muted-foreground">
                                {usd(item.market_token_nanos)} / {usd(item.gas_billed_nanos)}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                );
              })()
            )}
          </Section>
        </div>
      ) : null}

      {/* ── 子视图 2：稳定性与异常诊断（图表 4，按需查询） ── */}
      {!disabled && subTab === 'stability' ? (
        <div className="flex flex-col gap-4">
          {stabilityQ.isError ? (
            <ErrorNote title={t('common.error')} message={(stabilityQ.error as Error).message} />
          ) : null}

          <Section title={t('an.stability_err_title')} description={t('an.stability_err_desc')}>
            {stabilityQ.isPending ? (
              <SkeletonRows rows={3} cols={4} />
            ) : errorSeriesData.length === 0 ? (
              <Empty className="border-0">{t('an.empty')}</Empty>
            ) : (
              <div className="h-56 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={errorSeriesData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickLine={false} />
                    <YAxis tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickLine={false} axisLine={false} />
                    <Tooltip contentStyle={TOOLTIP_CONTENT_STYLE} />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Bar dataKey="err_429" stackId="err" name={t('an.leg_429')} fill={CHART_COLORS.amber} />
                    <Bar dataKey="err_5xx" stackId="err" name={t('an.leg_5xx')} fill={CHART_COLORS.destructive} />
                    <Bar dataKey="err_4xx" stackId="err" name={t('an.leg_4xx')} fill={CHART_COLORS.inkSoft} />
                    <Bar
                      dataKey="err_network"
                      stackId="err"
                      name={t('an.leg_net')}
                      fill={CHART_COLORS.inkFaint}
                      radius={[3, 3, 0, 0]}
                    />
                    <Line
                      type="monotone"
                      dataKey="retried_requests"
                      name={t('an.leg_retry')}
                      stroke={CHART_COLORS.ink}
                      strokeWidth={1.5}
                      dot={false}
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            )}
          </Section>

          <Section title={t('an.stability_scatter_title')} description={t('an.stability_scatter_desc')}>
            {stabilityQ.isPending ? (
              <SkeletonRows rows={3} cols={4} />
            ) : scatterData.length === 0 ? (
              <Empty className="border-0">{t('an.empty')}</Empty>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ScatterChart margin={{ top: 10, right: 16, left: 0, bottom: 8 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" />
                    <XAxis
                      type="number"
                      dataKey="xMs"
                      name="P95"
                      unit="ms"
                      tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                    />
                    <YAxis
                      type="number"
                      dataKey="yPct"
                      name={t('an.col_success')}
                      unit="%"
                      domain={[0, 100]}
                      tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                    />
                    <ZAxis type="number" dataKey="requests" range={[40, 360]} name={t('an.col_requests')} />
                    <Tooltip
                      contentStyle={TOOLTIP_CONTENT_STYLE}
                      cursor={{ strokeDasharray: '3 3' }}
                      content={({ active, payload }) => {
                        if (!active || !payload?.length) return null;
                        const row = payload[0].payload as (typeof scatterData)[number];
                        return (
                          <div style={TOOLTIP_CONTENT_STYLE} className="border p-2.5 text-xs">
                            <p className="font-mono font-medium">{row.label}</p>
                            <p className="mt-1 tabular-nums text-muted-foreground">
                              {t('an.col_requests')}: {row.requests} · {t('an.col_success')}: {row.yPct}%
                            </p>
                            <p className="tabular-nums text-muted-foreground">
                              P95: {latency(row.xMs)} · 429: {row.err_429} · {t('an.leg_retry')}:{' '}
                              {formatPct(row.retry_rate)}
                            </p>
                          </div>
                        );
                      }}
                    />
                    <Scatter data={scatterData}>
                      {scatterData.map((entry, idx) => (
                        <Cell
                          key={idx}
                          fill={entry.yPct < 95 ? CHART_COLORS.destructive : CHART_COLORS.ink}
                          fillOpacity={0.65}
                          stroke={entry.highRetry ? CHART_COLORS.destructive : CHART_COLORS.ink}
                          strokeWidth={entry.highRetry ? 2 : 1}
                        />
                      ))}
                    </Scatter>
                  </ScatterChart>
                </ResponsiveContainer>
              </div>
            )}
          </Section>
        </div>
      ) : null}

      {/* ── 子视图 3：缓存亲和与方言桥接（图表 5 + 个人方言→协议矩阵，按需查询） ── */}
      {!disabled && subTab === 'efficiency' ? (
        <div className="flex flex-col gap-4">
          {efficiencyQ.isError ? (
            <ErrorNote title={t('common.error')} message={(efficiencyQ.error as Error).message} />
          ) : null}

          <Section title={t('an.sticky_title')} description={t('an.sticky_desc')}>
            {efficiencyQ.isPending ? (
              <SkeletonRows rows={3} cols={4} />
            ) : stickyChartData.length === 0 ? (
              <Empty className="border-0">{t('an.empty')}</Empty>
            ) : (
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={stickyChartData} margin={{ top: 8, right: 12, left: 0, bottom: 20 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                    <XAxis
                      dataKey="name"
                      tick={{ fontSize: 10, fill: CHART_COLORS.muted }}
                      tickLine={false}
                      interval={0}
                      angle={-15}
                      textAnchor="end"
                    />
                    <YAxis
                      domain={[0, 100]}
                      tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={(v: number) => `${v}%`}
                    />
                    <Tooltip
                      contentStyle={TOOLTIP_CONTENT_STYLE}
                      formatter={(val, name) => [`${val ?? 0}%`, String(name)]}
                    />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Bar
                      dataKey="stickyPct"
                      name={t('an.leg_sticky_on')}
                      fill={CHART_COLORS.emerald}
                      radius={[3, 3, 0, 0]}
                    />
                    <Bar
                      dataKey="nonStickyPct"
                      name={t('an.leg_sticky_off')}
                      fill={CHART_COLORS.inkSoft}
                      radius={[3, 3, 0, 0]}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </Section>

          <Section title={t('an.bridge_title')} description={t('an.bridge_desc')} bodyClassName="p-0">
            {efficiencyQ.isPending ? (
              <SkeletonRows rows={4} cols={6} />
            ) : (efficiencyQ.data?.bridge_matrix ?? []).length === 0 ? (
              <Empty className="border-0">{t('an.empty')}</Empty>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('an.col_dialect')}</TableHead>
                    <TableHead>{t('an.col_protocol')}</TableHead>
                    <TableHead>{t('an.col_mode')}</TableHead>
                    <TableHead className="text-right">{t('an.col_requests')}</TableHead>
                    <TableHead className="text-right">{t('an.col_success')}</TableHead>
                    <TableHead className="text-right">P50 / P95</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(efficiencyQ.data?.bridge_matrix ?? []).map((row, idx) => (
                    <TableRow key={`${row.dialect}-${row.protocol}-${row.bridged}-${idx}`}>
                      <TableCell className="font-mono text-xs">{row.dialect || '—'}</TableCell>
                      <TableCell className="font-mono text-xs">{row.protocol || '—'}</TableCell>
                      <TableCell>
                        <Badge variant={row.bridged ? 'outline' : 'secondary'} className="font-normal">
                          {row.bridged ? t('an.mode_bridged') : t('an.mode_direct')}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {row.requests.toLocaleString('en-US')}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {formatPct(row.success_rate)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs tabular-nums">
                        {latency(row.p50_latency_ms)} / {latency(row.p95_latency_ms)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>
        </div>
      ) : null}
    </UsageShell>
  );
}
