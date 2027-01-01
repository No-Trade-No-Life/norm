import { ExternalLinkIcon, RefreshCwIcon, ShieldCheckIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import {
  AnalyticsWindowPicker,
  CHART_COLORS,
  TOOLTIP_CONTENT_STYLE,
  formatBucketLabel,
  formatPct,
} from '../components/analytics/chart-primitives';
import { GasFormulaPanel } from '../components/gas-formula-panel';
import { GasReconciliationPanel, type ReconciliationSourceSelection } from '../components/gas-reconciliation-panel';
import { GasSiteCostHero } from '../components/gas-site-cost-hero';
import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import {
  buildCompositionBars,
  buildEpochChartSeries,
  buildRateCompareRows,
  clampTrackPct,
  epochEffectiveReadSubsidyBps,
  extractActiveRates,
  extractBaselineRates,
  formatBpsAsMult,
  formatBpsAsPct,
  formatSignedNanosCompact,
  formatUtcShort,
  nextDailyUtcCron,
  type CompositionBarRow,
  type RateCompareRow,
} from '../lib/gas-dashboard';
import { bytes, bytesExact, estimateEgressSavings, usd } from '../lib/format';
import { cn } from '../lib/utils';
import { useGasEpochs, usePublicTrafficAnalytics } from '../queries';
import type { AnalyticsWindow } from '../types';

const COMP_LABEL_KEYS: Record<CompositionBarRow['id'], CopyKey> = {
  direct_base: 'gas.bar_direct_base',
  direct_now: 'gas.bar_direct_now',
  stream_base: 'gas.bar_stream_base',
  stream_now: 'gas.bar_stream_now',
  bridge_base: 'gas.bar_bridge_base',
  bridge_now: 'gas.bar_bridge_now',
};

const ROW_LABEL_KEYS: Record<RateCompareRow['id'], CopyKey> = {
  cpu_base: 'gas.row_cpu_base',
  cpu_per_kb: 'gas.row_cpu_per_kb',
  cpu_bridge: 'gas.row_cpu_bridge',
  cpu_stream: 'gas.row_cpu_stream',
  read_subsidy_bps: 'gas.row_read_subsidy',
  typical_direct: 'gas.row_typical_direct',
  typical_stream: 'gas.row_typical_stream',
  typical_bridge: 'gas.row_typical_bridge',
};

export default function GasDashboardPage() {
  const { t } = useI18n();
  const [limit, setLimit] = useState<30 | 90>(30);
  const [recSelection, setRecSelection] = useState<ReconciliationSourceSelection>('live');
  const [trafficWindow, setTrafficWindow] = useState<AnalyticsWindow>('7d');
  const epochsQ = useGasEpochs(limit);
  const trafficQ = usePublicTrafficAnalytics(true, trafficWindow);
  const data = epochsQ.data;

  const baseline = useMemo(() => extractBaselineRates(data), [data]);
  const active = useMemo(() => extractActiveRates(data), [data]);
  const compareRows = useMemo(() => buildRateCompareRows(baseline, active), [baseline, active]);
  const compositionBars = useMemo(
    () =>
      buildCompositionBars(baseline, active).map((row) => ({
        ...row,
        label: t(COMP_LABEL_KEYS[row.id]),
      })),
    [baseline, active, t],
  );
  const series = useMemo(() => buildEpochChartSeries(data?.epochs ?? []), [data?.epochs]);
  const trafficSeries = useMemo(() => {
    const bucket = trafficQ.data?.bucket ?? '1d';
    return (trafficQ.data?.series ?? []).map((pt) => ({
      ...pt,
      label: formatBucketLabel(pt.bucket, bucket),
    }));
  }, [trafficQ.data]);
  const latestEpoch = data?.epochs?.[0] ?? null;
  const nextCron = useMemo(() => nextDailyUtcCron(), []);

  const cpuMinPct = Math.round((data?.params.cpu.min_multiplier_bps ?? 3_500) / 100);
  const cpuMaxPct = Math.round((data?.params.cpu.max_multiplier_bps ?? 25_000) / 100);
  const cpuCurPct = active.cpu_multiplier_bps / 100;
  const cpuStepPct = Math.round((Math.exp(data?.params.cpu.max_step_log ?? 0.15) - 1) * 100);
  const readMinPct = Math.round((data?.params.read_subsidy.min_bps ?? 0) / 100);
  const readMaxPct = Math.round((data?.params.read_subsidy.max_bps ?? 5_000) / 100);
  const readCurPct = active.read_subsidy_bps / 100;
  const readStepPct = Math.round((data?.params.read_subsidy.max_step_bps ?? 300) / 100);
  const ratioClamp = ((data?.params.read_subsidy.max_accountable_read_ratio_bps ?? 30_000) / 10_000).toFixed(1);
  const overdraftCapPct = Math.round((data?.params.read_subsidy.max_accountable_overdraft_bps ?? 2_000) / 100);

  const cpuTrackPct = clampTrackPct(cpuCurPct, cpuMinPct, cpuMaxPct);
  const cpuBaseMarkPct = clampTrackPct(100, cpuMinPct, cpuMaxPct);
  const readTrackPct = clampTrackPct(readCurPct, readMinPct, readMaxPct);
  const cpuDeltaPct = cpuCurPct - 100;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('gas.title')}
        description={t('gas.desc')}
        actions={
          <>
            <div className="inline-flex items-center gap-0.5 rounded-lg border border-border p-0.5">
              {([30, 90] as const).map((n) => (
                <Button key={n} size="xs" variant={limit === n ? 'default' : 'ghost'} onClick={() => setLimit(n)}>
                  {n === 30 ? t('gas.win_30') : t('gas.win_90')}
                </Button>
              ))}
            </div>
            <Button variant="outline" size="sm" onClick={() => { void epochsQ.refetch(); void trafficQ.refetch(); }} disabled={epochsQ.isFetching || trafficQ.isFetching}>
              <RefreshCwIcon className={cn('size-3.5', epochsQ.isFetching && 'animate-spin')} />
              {t('action.refresh')}
            </Button>
            <Button variant="outline" size="sm" render={<Link to="/attestation" />}>
              <ShieldCheckIcon className="size-3.5" />
              {t('gas.open_attestation')}
            </Button>
            <Button variant="outline" size="sm" render={<a href="/api/v1/gas/epochs" target="_blank" rel="noreferrer" />}>
              {t('at.gas_open_json')}
              <ExternalLinkIcon className="size-3.5" />
            </Button>
          </>
        }
      />

      {epochsQ.isError ? <ErrorNote title={t('gas.load_failed')} message={(epochsQ.error as Error).message} /> : null}

      <GasSiteCostHero data={data} isPending={epochsQ.isPending} />

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label={t('gas.kpi_epoch')}
          value={active.epoch_id > 0 ? `#${active.epoch_id}` : t('gas.kpi_epoch_baseline')}
          sub={
            active.epoch_id > 0
              ? t('gas.kpi_effective_at', { time: formatUtcShort(active.effective_at), countdown: nextCron.countdown })
              : t('gas.kpi_next_cron', { time: nextCron.nextUtcLabel, countdown: nextCron.countdown })
          }
        />
        <KpiCard
          label={t('gas.kpi_cpu_mult')}
          value={`${cpuCurPct.toFixed(2)}%`}
          badge={
            Math.abs(cpuDeltaPct) < 0.005
              ? t('gas.delta_unchanged')
              : `${cpuDeltaPct > 0 ? '+' : ''}${cpuDeltaPct.toFixed(2)}%`
          }
          badgeTone={Math.abs(cpuDeltaPct) < 0.005 ? 'neutral' : cpuDeltaPct > 0 ? 'warn' : 'good'}
          sub={t('gas.kpi_cpu_sub', { min: cpuMinPct, max: cpuMaxPct, step: cpuStepPct })}
        />
        <KpiCard
          label={t('gas.kpi_read_subsidy')}
          value={`${formatBpsAsPct(active.read_subsidy_bps)} (${formatBpsAsMult(active.read_subsidy_bps)})`}
          badge={latestEpoch ? `${(latestEpoch.read_ratio_bps / 10_000).toFixed(2)}×` : undefined}
          badgeTone={latestEpoch?.read_anomaly_clamped ? 'warn' : 'neutral'}
          sub={t('gas.kpi_read_sub', { max: readMaxPct, step: readStepPct, ratio: ratioClamp })}
        />
        <KpiCard
          label={t('gas.kpi_pool')}
          value={
            latestEpoch
              ? `${formatSignedNanosCompact(latestEpoch.cpu_pool_nanos)} / ${formatSignedNanosCompact(latestEpoch.read_pool_nanos)}`
              : '0 / 0 nUSD'
          }
          valueTone={!latestEpoch ? 'neutral' : latestEpoch.cpu_pool_nanos >= 0 ? 'good' : 'warn'}
          sub={t('gas.kpi_pool_sub')}
        />
      </div>

      <GasFormulaPanel data={data} isPending={epochsQ.isPending} baseline={baseline} active={active} />

      <GasReconciliationPanel
        data={data}
        isPending={epochsQ.isPending}
        selection={recSelection}
        onSelect={setRecSelection}
      />

      <Section
        title={t('gas.traffic_title')}
        description={t('gas.traffic_desc')}
        actions={<AnalyticsWindowPicker value={trafficWindow} onChange={setTrafficWindow} />}
        bodyClassName="p-4"
      >
        {trafficQ.isError ? (
          <ErrorNote title={t('common.error')} message={(trafficQ.error as Error).message} />
        ) : trafficQ.isPending ? (
          <SkeletonRows rows={4} cols={3} />
        ) : trafficQ.data?.enabled === false ? (
          <Empty className="min-h-24 border-0">{t('gas.traffic_disabled')}</Empty>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <KpiCard
                label={t('gas.traffic_kpi_total')}
                value={bytes(trafficQ.data?.total_traffic_bytes ?? 0)}
                sub={t('gas.traffic_kpi_total_sub', { exact: bytesExact(trafficQ.data?.total_traffic_bytes ?? 0) })}
              />
              <KpiCard
                label={t('gas.traffic_kpi_avg')}
                value={bytes(trafficQ.data?.avg_bytes_per_request ?? null)}
                sub={
                  (trafficQ.data?.measured_requests ?? 0) > 0
                    ? t('gas.traffic_kpi_avg_sub', {
                        measured: (trafficQ.data?.measured_requests ?? 0).toLocaleString('en-US'),
                      })
                    : t('gas.traffic_kpi_avg_empty')
                }
              />
              <KpiCard
                label={t('gas.traffic_kpi_reqs')}
                value={(trafficQ.data?.total_requests ?? 0).toLocaleString('en-US')}
                sub={t('gas.traffic_kpi_reqs_sub', {
                  pct: formatPct(
                    (trafficQ.data?.total_requests ?? 0) > 0
                      ? (trafficQ.data?.measured_requests ?? 0) / (trafficQ.data?.total_requests ?? 1)
                      : null,
                  ),
                  measured: (trafficQ.data?.measured_requests ?? 0).toLocaleString('en-US'),
                })}
              />
              {(() => {
                const savings = estimateEgressSavings(trafficQ.data?.total_traffic_bytes ?? 0);
                return (
                  <KpiCard
                    label={t('gas.traffic_kpi_saved')}
                    badge={t('gas.traffic_kpi_saved_badge')}
                    badgeTone={savings.usEastNanos > 0 ? 'good' : 'neutral'}
                    value={usd(savings.usEastNanos)}
                    valueTone={savings.usEastNanos > 0 ? 'good' : 'neutral'}
                    sub={t('gas.traffic_kpi_saved_sub', {
                      egress: bytes(savings.egressBytes),
                      apac: usd(savings.apacGcpNanos),
                    })}
                  />
                );
              })()}
            </div>

            {trafficSeries.length === 0 ? (
              <Empty className="min-h-28 border-0">{t('gas.traffic_empty')}</Empty>
            ) : (
              <div className="h-[250px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={trafficSeries} margin={{ top: 8, right: 12, left: 4, bottom: 0 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickLine={false} />
                    <YAxis
                      yAxisId="bytes"
                      tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                      tickLine={false}
                      axisLine={false}
                      width={66}
                      tickFormatter={(v: number) => bytes(v)}
                    />
                    <YAxis
                      yAxisId="avg"
                      orientation="right"
                      tick={{ fontSize: 11, fill: CHART_COLORS.emerald }}
                      tickLine={false}
                      axisLine={false}
                      width={66}
                      tickFormatter={(v: number) => bytes(v)}
                    />
                    <Tooltip
                      contentStyle={TOOLTIP_CONTENT_STYLE}
                      formatter={(val, name) => {
                        const n = Number(val ?? 0);
                        return [`${bytes(n)} (${bytesExact(n)})`, String(name)];
                      }}
                    />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <Bar
                      yAxisId="bytes"
                      dataKey="traffic_bytes"
                      name={t('gas.traffic_leg_total')}
                      fill={CHART_COLORS.ink}
                      radius={[3, 3, 0, 0]}
                    />
                    <Line
                      yAxisId="avg"
                      type="monotone"
                      dataKey="avg_bytes_per_request"
                      name={t('gas.traffic_leg_avg')}
                      stroke={CHART_COLORS.emerald}
                      strokeWidth={1.75}
                      dot={false}
                      connectNulls
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>
        )}
      </Section>

      <Section title={t('gas.baseline_title')} description={t('gas.baseline_desc')} bodyClassName="p-4">
        {epochsQ.isPending ? (
          <SkeletonRows rows={6} cols={4} />
        ) : (
          <div className="grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
            <div className="flex flex-col gap-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <GuardrailTrack
                  label={t('gas.gauge_cpu_label')}
                  currentText={`${cpuCurPct.toFixed(2)}%`}
                  minText={`${cpuMinPct}%`}
                  maxText={`${cpuMaxPct}%`}
                  fillPct={cpuTrackPct}
                  markerPct={cpuBaseMarkPct}
                  markerText={t('gas.gauge_cpu_baseline')}
                />
                <GuardrailTrack
                  label={t('gas.gauge_read_label')}
                  currentText={formatBpsAsPct(active.read_subsidy_bps)}
                  minText={`+${readMinPct}%`}
                  maxText={`+${readMaxPct}%`}
                  fillPct={readTrackPct}
                />
              </div>

              <div className="overflow-x-auto rounded-lg border border-border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-xs">{t('gas.col_item')}</TableHead>
                      <TableHead className="text-right text-xs">{t('gas.col_baseline')}</TableHead>
                      <TableHead className="text-right text-xs">{t('gas.col_active')}</TableHead>
                      <TableHead className="text-right text-xs">{t('gas.col_delta')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {compareRows.map((row) => (
                      <TableRow key={row.id} className={cn(row.isSummary && 'bg-muted/35 font-medium')}>
                        <TableCell className="text-xs">{t(ROW_LABEL_KEYS[row.id])}</TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                          {row.unit === 'bps' ? formatBpsAsPct(row.baseline) : row.baseline.toLocaleString('en-US')}
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs font-medium tabular-nums">
                          {row.unit === 'bps' ? formatBpsAsPct(row.active) : row.active.toLocaleString('en-US')}
                        </TableCell>
                        <TableCell
                          className={cn(
                            'text-right font-mono text-xs tabular-nums',
                            row.delta === 0
                              ? 'text-muted-foreground'
                              : row.delta > 0
                                ? 'text-amber-600 dark:text-amber-400'
                                : 'text-emerald-600 dark:text-emerald-400',
                          )}
                        >
                          {row.delta === 0
                            ? row.unit === 'bps' ? '0.00%' : '0'
                            : row.unit === 'bps'
                              ? formatBpsAsPct(row.delta)
                              : `${row.delta > 0 ? '+' : ''}${row.delta.toLocaleString('en-US')}${
                                  row.deltaPct !== null ? ` (${row.deltaPct > 0 ? '+' : ''}${row.deltaPct.toFixed(1)}%)` : ''
                                }`}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>

            <div className="flex flex-col rounded-lg border border-border p-3">
              <div className="mb-2">
                <h3 className="text-xs font-semibold">{t('gas.comp_title')}</h3>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">{t('gas.comp_desc')}</p>
              </div>
              <div className="h-[310px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={compositionBars} layout="vertical" margin={{ top: 6, right: 16, left: 4, bottom: 4 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" horizontal={false} />
                    <XAxis
                      type="number"
                      tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                      tickFormatter={(v: number) => v.toLocaleString('en-US')}
                    />
                    <YAxis type="category" dataKey="label" width={108} tick={{ fontSize: 11, fill: CHART_COLORS.muted }} />
                    <Tooltip
                      contentStyle={TOOLTIP_CONTENT_STYLE}
                      formatter={(value) => [`${Number(value).toLocaleString('en-US')} nUSD`]}
                    />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <Bar dataKey="entry" stackId="gas" name={t('gas.seg_entry')} fill={CHART_COLORS.inkFaint} />
                    <Bar dataKey="cpu" stackId="gas" name={t('gas.seg_cpu')} fill={CHART_COLORS.ink} />
                    <Bar dataKey="readSubsidy" stackId="gas" name={t('gas.seg_read')} fill={CHART_COLORS.amber} />
                    <Bar dataKey="settle" stackId="gas" name={t('gas.seg_settle')} fill={CHART_COLORS.slate} radius={[0, 3, 3, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>
        )}
      </Section>

      {series.length === 0 && !epochsQ.isPending ? (
        <Section title={t('gas.chart_cpu_title')} description={t('gas.chart_cpu_desc')} bodyClassName="p-0">
          <Empty className="min-h-32 border-0">
            <div className="max-w-xl space-y-1.5">
              <p className="text-foreground">
                {t('gas.waiting_first_epoch', { time: nextCron.nextUtcLabel, countdown: nextCron.countdown })}
              </p>
              <p className="font-mono text-[11px] text-muted-foreground">
                Epoch #0 · cpu_base={baseline.cpu_base} · cpu_per_kb={baseline.cpu_per_kb} · cpu_bridge={baseline.cpu_bridge} · cpu_stream={baseline.cpu_stream} · read_subsidy_bps=0 (+0.00%)
              </p>
            </div>
          </Empty>
        </Section>
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            <Section title={t('gas.chart_cpu_title')} description={t('gas.chart_cpu_desc')} bodyClassName="p-3">
              <div className="h-[270px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={series} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} />
                    <YAxis yAxisId="cost" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickFormatter={(v: number) => `${v}k`} />
                    <YAxis
                      yAxisId="pct"
                      orientation="right"
                      domain={[Math.max(cpuMinPct, 50), 'auto']}
                      tick={{ fontSize: 11, fill: CHART_COLORS.muted }}
                      tickFormatter={(v: number) => `${v}%`}
                    />
                    <Tooltip contentStyle={TOOLTIP_CONTENT_STYLE} />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <ReferenceLine yAxisId="pct" y={100} stroke={CHART_COLORS.muted} strokeDasharray="4 4" />
                    <Bar yAxisId="cost" dataKey="actualCpuK" name={t('gas.leg_actual_cpu')} fill={CHART_COLORS.inkFaint} radius={[3, 3, 0, 0]} />
                    <Bar yAxisId="cost" dataKey="billedCpuK" name={t('gas.leg_billed_cpu')} fill={CHART_COLORS.inkSoft} radius={[3, 3, 0, 0]} />
                    <Line yAxisId="pct" type="monotone" dataKey="cpuMultPct" name={t('gas.leg_cpu_mult')} stroke={CHART_COLORS.ink} strokeWidth={2} dot={{ r: 3 }} />
                    <Line yAxisId="pct" type="monotone" dataKey="cpuFfPct" name={t('gas.leg_cpu_ff')} stroke={CHART_COLORS.emerald} strokeWidth={1.5} strokeDasharray="4 3" dot={false} />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </Section>

            <Section title={t('gas.chart_read_title')} description={t('gas.chart_read_desc')} bodyClassName="p-3">
              <div className="h-[270px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={series} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} />
                    <YAxis yAxisId="pct" domain={[0, readMaxPct]} tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickFormatter={(v: number) => `+${v}%`} />
                    <YAxis yAxisId="ratio" orientation="right" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickFormatter={(v: number) => `${v}×`} />
                    <Tooltip contentStyle={TOOLTIP_CONTENT_STYLE} />
                    <Legend wrapperStyle={{ fontSize: '11px' }} />
                    <ReferenceLine yAxisId="ratio" y={Number(ratioClamp)} stroke={CHART_COLORS.amber} strokeDasharray="4 4" />
                    <Bar yAxisId="ratio" dataKey="readRatio" name={t('gas.leg_read_ratio')} fill={CHART_COLORS.inkFaint} radius={[3, 3, 0, 0]} />
                    <Line yAxisId="pct" type="monotone" dataKey="readSubsidyPct" name={t('gas.leg_read_subsidy')} stroke={CHART_COLORS.ink} strokeWidth={2} dot={{ r: 3 }} />
                    <Line yAxisId="pct" type="monotone" dataKey="readFfPct" name={t('gas.leg_read_ff')} stroke={CHART_COLORS.amber} strokeWidth={1.5} strokeDasharray="4 3" dot={false} />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </Section>
          </div>

          <Section title={t('gas.chart_pool_title')} description={t('gas.chart_pool_desc')} bodyClassName="p-3">
            <div className="h-[220px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={series} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} />
                  <YAxis tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickFormatter={(v: number) => `${v}k`} />
                  <Tooltip contentStyle={TOOLTIP_CONTENT_STYLE} />
                  <Legend wrapperStyle={{ fontSize: '11px' }} />
                  <ReferenceLine y={0} stroke={CHART_COLORS.ink} strokeOpacity={0.5} />
                  <Bar dataKey="cpuPoolK" name={t('gas.leg_cpu_pool')} fill={CHART_COLORS.ink} radius={[3, 3, 0, 0]} />
                  <Bar dataKey="readPoolK" name={t('gas.leg_read_pool')} fill={CHART_COLORS.amber} radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </Section>
        </>
      )}

      <Section
        title={t('gas.ledger_title')}
        description={`${t('gas.ledger_desc')} ${t('gas.ledger_click_hint')}`}
        bodyClassName="p-0"
      >
        {epochsQ.isPending ? (
          <SkeletonRows rows={4} cols={6} />
        ) : !data?.epochs.length ? (
          <Empty className="border-0">{t('at.gas_empty')}</Empty>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="text-xs">{t('at.gas_col_epoch')}</TableHead>
                  <TableHead className="text-xs">{t('at.gas_col_time')}</TableHead>
                  <TableHead className="text-right text-xs">{t('at.gas_col_inf')}</TableHead>
                  <TableHead className="text-right text-xs">{t('at.gas_col_cpu')}</TableHead>
                  <TableHead className="text-right text-xs">{t('at.gas_col_mult')}</TableHead>
                  <TableHead className="text-right text-xs">{t('at.gas_col_read')}</TableHead>
                  <TableHead className="text-right text-xs">{t('at.gas_col_pool')}</TableHead>
                  <TableHead className="text-xs">{t('at.gas_col_status')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="font-mono text-xs tabular-nums">
                {data.epochs.map((ep) => {
                  const statusText = ep.skipped_reason
                    ? t('at.gas_status_low')
                    : ep.read_anomaly_clamped
                      ? t('at.gas_status_clamped')
                      : t('at.gas_status_ok');
                  const statusVariant = ep.skipped_reason
                    ? 'secondary'
                    : ep.read_anomaly_clamped
                      ? 'destructive'
                      : 'outline';
                  return (
                    <TableRow
                      key={ep.epoch_id}
                      className={cn(
                        'cursor-pointer transition-colors hover:bg-muted/40',
                        recSelection === ep.epoch_id && 'bg-muted/50',
                      )}
                      onClick={() => setRecSelection(ep.epoch_id)}
                    >
                      <TableCell>#{ep.epoch_id}</TableCell>
                      <TableCell className="text-muted-foreground">{formatUtcShort(ep.effective_at)}</TableCell>
                      <TableCell className="text-right">{ep.billed_inferences.toLocaleString('en-US')}</TableCell>
                      <TableCell className="text-right">
                        {formatSignedNanosCompact(ep.actual_cpu_nanos).replace(/^\+/, '')} /{' '}
                        {formatSignedNanosCompact(ep.billed_cpu_nanos).replace(/^\+/, '')}
                      </TableCell>
                      <TableCell className="text-right">{(ep.cpu_multiplier_bps / 100).toFixed(2)}%</TableCell>
                      <TableCell className="text-right">
                        {(() => {
                          const eff = epochEffectiveReadSubsidyBps(ep);
                          return eff.legacyV1
                            ? `+${ep.read_subsidy_nanos} nUSD (≈${formatBpsAsPct(eff.bps)})`
                            : `${formatBpsAsPct(eff.bps)} (${(ep.read_ratio_bps / 10_000).toFixed(2)}×)`;
                        })()}
                      </TableCell>
                      <TableCell className="text-right">
                        {formatSignedNanosCompact(ep.cpu_pool_nanos)} / {formatSignedNanosCompact(ep.read_pool_nanos)}
                      </TableCell>
                      <TableCell className="font-sans">
                        <Badge variant={statusVariant}>{statusText}</Badge>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </Section>

      <Section title={t('gas.params_title')} description={t('gas.params_desc')} bodyClassName="p-0">
        <dl className="grid divide-y divide-border sm:grid-cols-2 lg:grid-cols-3 sm:divide-y-0">
          <ParamCell label={t('gas.param_algo')} value={data?.params.algorithm ?? 'dual_channel_reservoir_pi_v3'} />
          <ParamCell
            label={t('gas.param_window')}
            value={`${Math.round((data?.params.window_seconds ?? 86_400) / 3_600)}h / ≥ ${data?.params.min_inferences_for_step ?? 20} req`}
          />
          <ParamCell
            label={t('gas.param_cache')}
            value={`${Math.round((data?.params.cache_ttl_ms ?? 300_000) / 60_000)} min (0 D1 reads on hit)`}
          />
          <ParamCell
            label={t('gas.param_cpu_gains')}
            value={`${data?.params.cpu.alpha_ff ?? 0.25} / ${data?.params.cpu.k_pool ?? 0.65} / ${data?.params.cpu.horizon_windows ?? 5}d`}
          />
          <ParamCell
            label={t('gas.param_read_gains')}
            value={`${data?.params.read_subsidy.alpha_ff ?? 0.2} / ${data?.params.read_subsidy.k_pool ?? 0.6} / ${data?.params.read_subsidy.horizon_windows ?? 5}d (ΔD ≤ ${overdraftCapPct}%)`}
          />
          <ParamCell
            label={t('gas.param_unit_price')}
            value={`${data?.params.nanos_per_cpu_ms ?? 20} nUSD / CPU-ms ($0.02 / 1M ms)`}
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
  valueTone = 'neutral',
}: {
  label: string;
  value: string;
  sub: string;
  badge?: string;
  badgeTone?: 'neutral' | 'good' | 'warn';
  valueTone?: 'neutral' | 'good' | 'warn';
}) {
  return (
    <div className="flex flex-col justify-between gap-2 rounded-xl border border-border bg-card p-3.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">{label}</span>
        {badge ? (
          <span
            className={cn(
              'shrink-0 whitespace-nowrap rounded-full border px-1.5 py-0.5 font-mono text-[10px] tabular-nums',
              badgeTone === 'good' && 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
              badgeTone === 'warn' && 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400',
              badgeTone === 'neutral' && 'border-border bg-muted/50 text-muted-foreground',
            )}
          >
            {badge}
          </span>
        ) : null}
      </div>
      <div
        className={cn(
          'font-mono text-lg font-semibold tracking-tight tabular-nums',
          valueTone === 'good' && 'text-emerald-600 dark:text-emerald-400',
          valueTone === 'warn' && 'text-amber-600 dark:text-amber-400',
        )}
      >
        {value}
      </div>
      <p className="text-[11px] leading-snug text-muted-foreground">{sub}</p>
    </div>
  );
}

function GuardrailTrack({
  label,
  currentText,
  minText,
  maxText,
  fillPct,
  markerPct,
  markerText,
}: {
  label: string;
  currentText: string;
  minText: string;
  maxText: string;
  fillPct: number;
  markerPct?: number;
  markerText?: string;
}) {
  return (
    <div className="rounded-lg border border-border bg-muted/20 p-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted-foreground">{label}</span>
        <span className="font-mono text-xs font-semibold tabular-nums">{currentText}</span>
      </div>
      <div className="relative mt-2.5 h-2 w-full rounded-full bg-muted">
        <div className="h-full rounded-full bg-foreground/80 transition-all" style={{ width: `${Math.max(2, fillPct)}%` }} />
        {markerPct !== undefined ? (
          <div className="absolute top-[-3px] h-3.5 w-0.5 bg-foreground" style={{ left: `${markerPct}%` }} title={markerText} />
        ) : null}
      </div>
      <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-muted-foreground">
        <span>{minText}</span>
        {markerText ? <span>{markerText}</span> : null}
        <span>{maxText}</span>
      </div>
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
