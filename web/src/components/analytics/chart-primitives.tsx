import type { CSSProperties } from 'react';

import { Button } from '../ui/button';
import { useI18n } from '../../i18n';
import type { AnalyticsWindow, PublicAnalyticsWindow, SparklinePoint } from '../../types';

/**
 * 图表色板：沿用 Norm 的黑白灰主基调，只在「缓存/收入（绿）」与「错误/429（红/琥珀）」
 * 两个需要一眼识别的语义位引入少量克制色相，明暗两套主题均可读。
 */
export const CHART_COLORS = {
  ink: 'var(--foreground)',
  inkSoft: 'color-mix(in srgb, var(--foreground) 55%, transparent)',
  inkFaint: 'color-mix(in srgb, var(--foreground) 22%, transparent)',
  muted: 'var(--muted-foreground)',
  grid: 'var(--border)',
  emerald: '#10b981',
  amber: '#f59e0b',
  destructive: 'var(--destructive)',
  slate: '#64748b',
  indigo: '#6366f1',
} as const;

export const TOOLTIP_CONTENT_STYLE: CSSProperties = {
  backgroundColor: 'var(--popover)',
  borderColor: 'var(--border)',
  borderRadius: '0.5rem',
  fontSize: '12px',
  color: 'var(--foreground)',
  boxShadow: '0 4px 16px rgba(0,0,0,0.08)',
};

export function formatBucketLabel(iso: string, bucket: '1h' | '6h' | '1d'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  if (bucket === '1d') return `${mm}-${dd}`;
  const hh = String(date.getHours()).padStart(2, '0');
  return bucket === '1h' ? `${hh}:00` : `${mm}-${dd} ${hh}h`;
}

export function nanosToUsdNumber(nanos: number): number {
  return nanos / 1_000_000_000;
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

export function formatUsdAxis(usdValue: number): string {
  if (!Number.isFinite(usdValue) || usdValue === 0) return '$0';
  if (usdValue < 0.01) return `$${usdValue.toFixed(4)}`;
  if (usdValue < 1) return `$${usdValue.toFixed(3)}`;
  if (usdValue < 100) return `$${usdValue.toFixed(2)}`;
  return `$${Math.round(usdValue)}`;
}

export function formatPct(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(ratio >= 0.995 ? 1 : 1)}%`;
}

export function formatBpsRate(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps) || bps <= 0) return '—';
  const pct = bps / 100;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

/** 极简纯 SVG 火花线（零第三方图表库开销，适合表格内密集展示）。 */
export function MiniSparkline({
  points,
  width = 72,
  height = 20,
}: {
  points: SparklinePoint[];
  width?: number;
  height?: number;
}) {
  if (!points || points.length === 0) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }
  const values = points.map((p) => p.requests);
  const max = Math.max(...values, 1);
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const coords = values.map((v, idx) => {
    const x = values.length === 1 ? width / 2 : idx * step;
    const y = height - 2 - (v / max) * (height - 4);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="overflow-visible">
      {values.length === 1 ? (
        <circle cx={width / 2} cy={height - 2 - (values[0] / max) * (height - 4)} r={2} fill="currentColor" />
      ) : (
        <polyline
          fill="none"
          stroke="currentColor"
          strokeWidth={1.4}
          strokeLinecap="round"
          strokeLinejoin="round"
          points={coords.join(' ')}
          className="text-foreground/75"
        />
      )}
    </svg>
  );
}

const ALL_WINDOWS: readonly AnalyticsWindow[] = ['24h', '7d', '30d', '90d'];
const PUBLIC_WINDOWS: readonly PublicAnalyticsWindow[] = ['7d', '30d'];

export function AnalyticsWindowPicker({
  value,
  onChange,
}: {
  value: AnalyticsWindow;
  onChange: (next: AnalyticsWindow) => void;
}) {
  const { t } = useI18n();
  const labelFor = (win: AnalyticsWindow) =>
    win === '24h'
      ? t('an.win_24h')
      : win === '7d'
        ? t('an.win_7d')
        : win === '30d'
          ? t('an.win_30d')
          : t('an.win_90d');
  return (
    <div className="inline-flex items-center gap-0.5 rounded-lg border border-border p-0.5">
      {ALL_WINDOWS.map((win) => (
        <Button
          key={win}
          size="xs"
          variant={value === win ? 'default' : 'ghost'}
          onClick={() => onChange(win)}
        >
          {labelFor(win)}
        </Button>
      ))}
    </div>
  );
}

export function PublicWindowPicker({
  value,
  onChange,
}: {
  value: PublicAnalyticsWindow;
  onChange: (next: PublicAnalyticsWindow) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="inline-flex items-center gap-0.5 rounded-lg border border-border p-0.5">
      {PUBLIC_WINDOWS.map((win) => (
        <Button
          key={win}
          size="xs"
          variant={value === win ? 'default' : 'ghost'}
          onClick={() => onChange(win)}
        >
          {win === '7d' ? t('an.win_7d') : t('an.win_30d')}
        </Button>
      ))}
    </div>
  );
}

export function ChartSuspenseFallback() {
  const { t } = useI18n();
  return (
    <div className="flex h-44 items-center justify-center rounded-xl border border-dashed border-border text-xs text-muted-foreground">
      {t('an.loading_chart')}
    </div>
  );
}
