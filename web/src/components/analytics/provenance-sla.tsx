import { useMemo } from 'react';
import {
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from 'recharts';

import { Empty, Section } from '../page';
import { useI18n } from '../../i18n';
import { latency, tps } from '../../lib/format';
import { hostDisplayName, hostProfileOf } from '../../lib/host-catalog';
import type { PublicAnalyticsWindow, PublicHostSlaItem } from '../../types';
import { CHART_COLORS, PublicWindowPicker, TOOLTIP_CONTENT_STYLE } from './chart-primitives';

/** 来源看板主机 SLA 气泡图（图表 8）：X = P95 TTFT/总延迟，Y = 成功率，气泡 = 请求量。 */
export default function ProvenanceSlaChart({
  hosts,
  window,
  onWindowChange,
}: {
  hosts: PublicHostSlaItem[];
  window: PublicAnalyticsWindow;
  onWindowChange: (next: PublicAnalyticsWindow) => void;
}) {
  const { t, lang } = useI18n();
  const data = useMemo(
    () =>
      hosts.map((item) => ({
        ...item,
        xMs: item.p95_ttft_ms ?? item.p95_latency_ms ?? 0,
        yPct: Math.round(item.success_rate * 1000) / 10,
      })),
    [hosts],
  );

  return (
    <Section
      title={t('an.pv_sla_title', { window: window === '7d' ? t('an.win_7d') : t('an.win_30d') })}
      description={t('an.pv_sla_desc')}
      actions={<PublicWindowPicker value={window} onChange={onWindowChange} />}
    >
      {data.length === 0 ? (
        <Empty className="border-0">{t('an.empty')}</Empty>
      ) : (
        <div className="h-56 w-full">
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
              <ZAxis type="number" dataKey="requests" range={[45, 380]} name={t('an.col_requests')} />
              <Tooltip
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const row = payload[0].payload as (typeof data)[number];
                  return (
                    <div style={TOOLTIP_CONTENT_STYLE} className="border p-2.5 text-xs">
                      <p className="font-medium">{hostDisplayName(row.host, lang)}</p>
                      {hostProfileOf(row.host) ? <p className="font-mono text-[11px] text-muted-foreground">{row.host}</p> : null}
                      <p className="mt-1 tabular-nums text-muted-foreground">
                        {t('an.col_requests')}: {row.requests.toLocaleString('en-US')} · {t('an.col_success')}:{' '}
                        {row.yPct}%
                      </p>
                      <p className="tabular-nums text-muted-foreground">
                        TTFT P50/P95: {latency(row.p50_ttft_ms)} / {latency(row.p95_ttft_ms)} · TPS: {tps(row.tps)}
                      </p>
                    </div>
                  );
                }}
              />
              <Scatter data={data}>
                {data.map((entry) => (
                  <Cell
                    key={entry.host}
                    fill={entry.yPct < 95 ? CHART_COLORS.destructive : CHART_COLORS.ink}
                    fillOpacity={0.6}
                    stroke={entry.err_429 > 0 ? CHART_COLORS.amber : CHART_COLORS.ink}
                    strokeWidth={entry.err_429 > 0 ? 1.75 : 1}
                  />
                ))}
              </Scatter>
            </ScatterChart>
          </ResponsiveContainer>
        </div>
      )}
    </Section>
  );
}
