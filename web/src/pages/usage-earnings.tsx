import { BarChart3Icon, ChevronDownIcon, ChevronUpIcon } from 'lucide-react';
import { Suspense, lazy, useState } from 'react';

import { ChartSuspenseFallback } from '../components/analytics/chart-primitives';
import { Empty, ErrorNote, Section, SkeletonRows } from '../components/page';
import { Button } from '../components/ui/button';
import { useI18n } from '../i18n';
import { useEarnings } from '../queries';
import { Pager, UsageShell, useCursorPages } from './usage-shell';
import { EarningsTable } from './usage-tables';

const EarningsChartsPanel = lazy(() => import('../components/analytics/earnings-charts'));

/** 账本 · 上游收入：他人调用你上游时转入的 Token 价值，逐条可核；顶部支持按需展开 90 天 AE 图表。 */
export function UsageEarningsPage() {
  const { t } = useI18n();
  const [showCharts, setShowCharts] = useState(false);
  const earnings = useCursorPages<string>((cursor) => useEarnings(true, cursor));

  return (
    <UsageShell title={t('us.earnings_title')} description={t('us.earnings_desc')}>
      {/* 卖方供给趋势与健康度矩阵（默认折叠，点击后才加载 Recharts chunk 与 AE 查询） */}
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <BarChart3Icon className="size-4 shrink-0 text-foreground/75" />
            <span>{t('an.earn_panel_hint')}</span>
          </div>
          <Button size="xs" variant="outline" onClick={() => setShowCharts((prev) => !prev)}>
            {showCharts ? <ChevronUpIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
            {showCharts ? t('an.earn_toggle_close') : t('an.earn_toggle_open')}
          </Button>
        </div>
        {showCharts ? (
          <Suspense fallback={<ChartSuspenseFallback />}>
            <EarningsChartsPanel />
          </Suspense>
        ) : null}
      </div>

      <Section
        description={t('us.page_of_hint')}
        bodyClassName="p-0"
        actions={
          <Pager
            page={earnings.page}
            setPage={earnings.setPage}
            hasNext={earnings.hasNext}
            loading={earnings.query.isFetching}
          />
        }
      >
        {earnings.query.isPending ? (
          <SkeletonRows rows={4} cols={6} />
        ) : earnings.query.isError ? (
          <div className="p-3">
            <ErrorNote title={t('common.error')} message={(earnings.query.error as Error).message} />
          </div>
        ) : earnings.rows.length === 0 ? (
          <Empty className="border-0">{t('us.earnings_empty')}</Empty>
        ) : (
          <EarningsTable rows={earnings.rows} />
        )}
      </Section>
    </UsageShell>
  );
}
