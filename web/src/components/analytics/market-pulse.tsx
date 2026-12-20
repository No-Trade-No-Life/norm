import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { Empty, ErrorNote, Section, SkeletonRows } from '../page';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../ui/table';
import { useI18n } from '../../i18n';
import { usd } from '../../lib/format';
import { cn } from '../../lib/utils';
import { usePublicMarketAnalytics } from '../../queries';
import type { PublicAnalyticsWindow } from '../../types';
import {
  CHART_COLORS,
  MiniSparkline,
  PublicWindowPicker,
  TOOLTIP_CONTENT_STYLE,
  formatBpsRate,
  formatBucketLabel,
} from './chart-primitives';

type MixMode = 'via' | 'kind';

/** 市场脉冲面板（图表 9 全站成交热度与模式结构 + 图表 11 方言→协议矩阵），展开时懒加载。 */
export default function MarketPulsePanel({
  onSelectModel,
}: {
  onSelectModel?: (modelId: string) => void;
}) {
  const { t } = useI18n();
  const [window, setWindow] = useState<PublicAnalyticsWindow>('7d');
  const [mixMode, setMixMode] = useState<MixMode>('via');
  const marketQ = usePublicMarketAnalytics(true, window);

  const viaData = useMemo(
    () =>
      (marketQ.data?.via_series ?? []).map((pt) => ({
        ...pt,
        label: formatBucketLabel(pt.bucket, '1d'),
      })),
    [marketQ.data],
  );

  const kindData = useMemo(
    () =>
      (marketQ.data?.kind_series ?? []).map((pt) => ({
        ...pt,
        label: formatBucketLabel(pt.bucket, '1d'),
      })),
    [marketQ.data],
  );

  const flows = marketQ.data?.dialect_protocol ?? [];
  const maxFlow = Math.max(...flows.map((f) => f.requests), 1);

  if (marketQ.data?.enabled === false) {
    return <Empty>{t('an.disabled')}</Empty>;
  }

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">{t('an.mk_pulse_title')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('an.mk_pulse_desc')}</p>
        </div>
        <PublicWindowPicker value={window} onChange={setWindow} />
      </div>

      {marketQ.isError ? (
        <ErrorNote title={t('common.error')} message={(marketQ.error as Error).message} />
      ) : marketQ.isPending ? (
        <SkeletonRows rows={4} cols={5} />
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            {/* 左：Top 成交模型排行 + 火花线 */}
            <Section title={t('an.mk_top_models')} bodyClassName="p-0">
              {(marketQ.data?.top_models ?? []).length === 0 ? (
                <Empty className="border-0">{t('an.empty')}</Empty>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('an.col_name')}</TableHead>
                      <TableHead className="text-right">{t('an.col_requests')}</TableHead>
                      <TableHead className="hidden text-right sm:table-cell">{t('an.col_avg_rate')}</TableHead>
                      <TableHead className="text-right">{t('an.pv_col_trend')}</TableHead>
                      <TableHead className="text-right">{t('an.col_total_cost')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(marketQ.data?.top_models ?? []).slice(0, 10).map((row) => (
                      <TableRow
                        key={row.model}
                        onClick={() => onSelectModel?.(row.model)}
                        className={cn(onSelectModel && 'cursor-pointer hover:bg-muted/60')}
                      >
                        <TableCell className="max-w-44 truncate font-mono text-xs" title={row.model}>
                          {row.model}
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums">
                          {row.requests.toLocaleString('en-US')}
                        </TableCell>
                        <TableCell className="hidden text-right font-mono text-xs tabular-nums sm:table-cell">
                          {formatBpsRate(row.avg_rate_bps)}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="inline-flex justify-end">
                            <MiniSparkline points={row.sparkline} width={60} height={18} />
                          </div>
                        </TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums">
                          {usd(row.token_billed_nanos)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </Section>

            {/* 右：Mode A/B 结构 或 多模态能力堆叠趋势 */}
            <Section
              title={t('an.mk_mix_title')}
              actions={
                <div className="flex items-center gap-0.5 rounded-lg border border-border p-0.5">
                  <Button
                    size="xs"
                    variant={mixMode === 'via' ? 'default' : 'ghost'}
                    onClick={() => setMixMode('via')}
                  >
                    {t('an.mk_mix_via')}
                  </Button>
                  <Button
                    size="xs"
                    variant={mixMode === 'kind' ? 'default' : 'ghost'}
                    onClick={() => setMixMode('kind')}
                  >
                    {t('an.mk_mix_kind')}
                  </Button>
                </div>
              }
            >
              {(mixMode === 'via' ? viaData : kindData).length === 0 ? (
                <Empty className="border-0">{t('an.empty')}</Empty>
              ) : (
                <div className="h-60 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={(mixMode === 'via' ? viaData : kindData) as Record<string, unknown>[]}
                      margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
                    >
                      <CartesianGrid stroke={CHART_COLORS.grid} strokeDasharray="3 3" vertical={false} />
                      <XAxis dataKey="label" tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickLine={false} />
                      <YAxis tick={{ fontSize: 11, fill: CHART_COLORS.muted }} tickLine={false} axisLine={false} />
                      <Tooltip contentStyle={TOOLTIP_CONTENT_STYLE} />
                      <Legend wrapperStyle={{ fontSize: 11 }} />
                      {mixMode === 'via' ? (
                        <>
                          <Bar
                            dataKey="public_requests"
                            stackId="via"
                            name={t('an.leg_via_public')}
                            fill={CHART_COLORS.emerald}
                          />
                          <Bar
                            dataKey="owned_requests"
                            stackId="via"
                            name={t('an.leg_via_owned')}
                            fill={CHART_COLORS.ink}
                          />
                          <Bar
                            dataKey="pool_requests"
                            stackId="via"
                            name={t('an.leg_via_pool')}
                            fill={CHART_COLORS.inkFaint}
                            radius={[3, 3, 0, 0]}
                          />
                        </>
                      ) : (
                        <>
                          <Bar dataKey="chat" stackId="k" name={t('an.leg_kind_chat')} fill={CHART_COLORS.ink} />
                          <Bar dataKey="decision" stackId="k" name={t('an.leg_kind_decision')} fill={CHART_COLORS.slate} />
                          <Bar dataKey="embedding" stackId="k" name={t('an.leg_kind_embedding')} fill={CHART_COLORS.indigo} />
                          <Bar dataKey="image" stackId="k" name={t('an.leg_kind_image')} fill={CHART_COLORS.inkSoft} />
                          <Bar dataKey="audio" stackId="k" name={t('an.leg_kind_audio')} fill={CHART_COLORS.emerald} />
                          <Bar dataKey="video" stackId="k" name={t('an.leg_kind_video')} fill={CHART_COLORS.amber} />
                          <Bar
                            dataKey="search"
                            stackId="k"
                            name={t('an.leg_kind_search')}
                            fill={CHART_COLORS.inkFaint}
                            radius={[3, 3, 0, 0]}
                          />
                        </>
                      )}
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </Section>
          </div>

          {/* 图表 11：全站方言 → 协议互通流向矩阵 */}
          {flows.length > 0 ? (
            <Section title={t('an.mk_flows_title')} bodyClassName="p-3">
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {flows.slice(0, 12).map((flow, idx) => {
                  const pct = Math.max(4, Math.round((flow.requests / maxFlow) * 100));
                  return (
                    <div
                      key={`${flow.dialect}-${flow.protocol}-${flow.bridged}-${idx}`}
                      className="rounded-lg border border-border/70 px-2.5 py-2"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="truncate font-mono" title={`${flow.dialect} → ${flow.protocol}`}>
                          {flow.dialect} → {flow.protocol}
                        </span>
                        <Badge variant={flow.bridged ? 'outline' : 'secondary'} className="h-4 px-1 text-[10px]">
                          {flow.bridged ? t('an.mode_bridged') : t('an.mode_direct')}
                        </Badge>
                      </div>
                      <div className="mt-1.5 flex items-center gap-2">
                        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn(
                              'h-full rounded-full',
                              flow.bridged ? 'bg-foreground/50' : 'bg-foreground/85',
                            )}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                          {flow.requests.toLocaleString('en-US')}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </Section>
          ) : null}
        </>
      )}
    </div>
  );
}
