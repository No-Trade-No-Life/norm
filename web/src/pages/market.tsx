import {
  ActivityIcon,
  ArrowDownUpIcon,
  BarChart3Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  CheckIcon,
  FlameIcon,
  PlusIcon,
  RotateCwIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  StoreIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { Suspense, lazy, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { ChartSuspenseFallback } from '../components/analytics/chart-primitives';
import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';

const MarketPulsePanel = lazy(() => import('../components/analytics/market-pulse'));
const ModelHostSlaPanel = lazy(() => import('../components/analytics/model-host-sla'));
import { HostIdentity } from '../components/host-identity';
import { VendorLogo } from '../components/vendor-logo';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Switch } from '../components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import type { CopyKey, Lang } from '../copy';
import { useI18n } from '../i18n';
import { perMillion, providerName, usd, when } from '../lib/format';
import { hostMatchesQuery, isOfficialHost } from '../lib/host-catalog';
import { billingLabel, modalityLabel, modelKindLabel, protocolLabel, trustLabel, vendorLabel } from '../lib/labels';
import {
  applyRateBps,
  buildMarketBoard,
  formatBpsPercent,
  formatDiscount,
  parsePercentToBps,
  sortMarketRows,
  type MarketAskEntry,
  type MarketMatchStatus,
  type MarketSortKey,
  type MarketTickerRow,
} from '../lib/market';
import { ALL, catalogFacets, kindKey } from '../lib/model-catalog';
import {
  useAddTrustedHost,
  useDeleteBuyLimit,
  useModelCatalog,
  usePublicStats,
  useRemoveTrustedHost,
  useSetBuyLimit,
} from '../queries';
import { cn } from '../lib/utils';

type MarketTab = 'all' | 'discounted' | 'limits' | 'matchable';

const SORT_LABELS: Record<MarketSortKey, CopyKey> = {
  volume: 'mk.sort_volume',
  discount: 'mk.sort_discount',
  asks: 'mk.sort_asks',
  price: 'mk.sort_price',
  name: 'mk.sort_name',
};

const QUICK_LIMITS = [50, 70, 80, 90, 100] as const;

/**
 * P2P 模型市场盘口页（`/market`）：
 *   - 顶部市场总览带：可交易型号数、挂牌卖单数、活跃卖方节点、我的 BUY LIMIT 数量、全站 Token 成交额；
 *   - 左侧行情主表：不同模型的官方锚价、全站最低卖价（折扣 %）、卖单深度条、我的 BUY LIMIT、实时撮合状态；
 *   - 右侧（桌面端粘性常驻 / 移动端紧贴其下）交易面板：选中模型的卖单盘口（Order Book，按价格升序）、
 *     就地设定/清除 BUY LIMIT Price（快捷档位 + 自定义 % + 折算美元/1M 预览）、以及就地信任卖方主机开关。
 */
export function MarketPage() {
  const { t, lang } = useI18n();
  const catalog = useModelCatalog(true);
  const stats = usePublicStats();

  const [search, setSearch] = useState('');
  const [kind, setKind] = useState(ALL);
  const [vendor, setVendor] = useState(ALL);
  const [tab, setTab] = useState<MarketTab>('all');
  const [sortBy, setSortBy] = useState<MarketSortKey>('volume');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pulseOpen, setPulseOpen] = useState(false);

  const board = useMemo(() => buildMarketBoard(catalog.data), [catalog.data]);
  const facets = useMemo(() => catalogFacets(board.rows.map((row) => row.model)), [board.rows]);

  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const filtered = board.rows.filter((row) => {
      if (kind !== ALL && kindKey(row.model) !== kind) return false;
      if (vendor !== ALL && row.model.vendor !== vendor) return false;
      if (tab === 'discounted' && row.discountPct <= 0) return false;
      if (tab === 'limits' && row.buyLimitBps === null) return false;
      if (tab === 'matchable' && row.status !== 'owned' && row.status !== 'matched') return false;
      if (!needle) return true;
      return (
        row.model.id.toLowerCase().includes(needle) ||
        row.asks.some(
          (ask) =>
            hostMatchesQuery(ask.provider.host, needle) ||
            (ask.provider.label ?? '').toLowerCase().includes(needle),
        )
      );
    });
    return sortMarketRows(filtered, sortBy);
  }, [board.rows, search, kind, vendor, tab, sortBy]);

  // 自动保持选中行在当前数据里有效：首次进入默认选中第一条（最划算/最活跃的模型），
  // 让右侧卖单深度与 BUY LIMIT 控制台立即可见、无需多点一步。
  useEffect(() => {
    if (visible.length === 0) {
      if (selectedId !== null && !board.rows.some((row) => row.model.id === selectedId)) {
        setSelectedId(null);
      }
      return;
    }
    if (selectedId === null || !board.rows.some((row) => row.model.id === selectedId)) {
      setSelectedId(visible[0].model.id);
    }
  }, [visible, board.rows, selectedId]);

  const selected = useMemo(
    () => (selectedId === null ? null : (board.rows.find((row) => row.model.id === selectedId) ?? null)),
    [board.rows, selectedId],
  );

  const anyFilter = search.trim() !== '' || kind !== ALL || vendor !== ALL || tab !== 'all';

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('mk.title')}
        description={t('mk.desc')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant={pulseOpen ? 'default' : 'outline'} size="sm" onClick={() => setPulseOpen((p) => !p)}>
              <BarChart3Icon />
              {pulseOpen ? t('an.mk_pulse_close') : t('an.mk_pulse_open')}
            </Button>
            <Button variant="outline" size="sm" render={<Link to="/providers" />}>
              <PlusIcon />
              {t('mk.action_sell')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={catalog.isFetching}
              onClick={() => void catalog.refetch()}
              aria-label={t('action.refresh')}
            >
              <RotateCwIcon className={catalog.isFetching ? 'animate-spin' : undefined} />
              {t('action.refresh')}
            </Button>
          </div>
        }
      />

      {/* 市场总览数字条：P2P 盘口的即时流动性与我的限价概况 */}
      <dl className="grid grid-cols-2 overflow-hidden rounded-xl border border-border bg-card sm:grid-cols-3 lg:grid-cols-5">
        <MetricCell
          label={t('mk.stat_models')}
          value={catalog.data ? String(board.summary.totalModels) : '—'}
          note={
            catalog.data
              ? t('mk.stat_models_note', { discounted: board.summary.discountedModels })
              : undefined
          }
        />
        <MetricCell
          label={t('mk.stat_asks')}
          value={catalog.data ? String(board.summary.totalAsks) : '—'}
          note={
            catalog.data
              ? t('mk.stat_asks_note', { sellers: board.summary.activeProviders })
              : undefined
          }
          borderClass="border-l"
        />
        <MetricCell
          label={t('mk.stat_best_discount')}
          value={
            catalog.data
              ? board.summary.bestDiscountPct > 0
                ? `-${board.summary.bestDiscountPct}%`
                : '0%'
              : '—'
          }
          note={t('mk.stat_best_discount_note')}
          borderClass="border-t sm:border-t-0 sm:border-l"
        />
        <MetricCell
          label={t('mk.stat_my_limits')}
          value={catalog.data ? String(board.summary.activeBuyLimits) : '—'}
          note={t('mk.stat_my_limits_note')}
          borderClass="border-t border-l lg:border-t-0"
        />
        <MetricCell
          label={t('mk.stat_volume')}
          value={stats.data ? usd(stats.data.token_spend_nanos) : '—'}
          note={
            stats.data
              ? t('mk.stat_volume_note', { requests: stats.data.requests.toLocaleString('en-US') })
              : undefined
          }
          borderClass="col-span-2 border-t sm:col-span-2 lg:col-span-1 lg:border-t-0 lg:border-l"
        />
      </dl>

      {pulseOpen ? (
        <Suspense fallback={<ChartSuspenseFallback />}>
          <MarketPulsePanel onSelectModel={(id) => setSelectedId(id)} />
        </Suspense>
      ) : null}

      {catalog.isError ? <ErrorNote title={t('md.load_failed')} message={(catalog.error as Error).message} /> : null}

      {/* 主体：左 盘口行情表 / 右 选中模型的卖单深度与 BUY LIMIT 控制台 */}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1.45fr)_minmax(340px,0.95fr)]">
        <Section dataGuide="market-listings" bodyClassName="p-0">
          {/* 顶部筛选与排序条：高度紧凑，错误信息紧贴此处，避免长表滚动找报错 */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
            <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border p-0.5">
              {(
                [
                  { id: 'all', label: t('mk.tab_all'), count: board.rows.length },
                  { id: 'discounted', label: t('mk.tab_discounted'), count: board.summary.discountedModels },
                  { id: 'limits', label: t('mk.tab_limits'), count: board.summary.activeBuyLimits },
                  {
                    id: 'matchable',
                    label: t('mk.tab_matchable'),
                    count: board.rows.filter((r) => r.status === 'owned' || r.status === 'matched').length,
                  },
                ] as const
              ).map((item) => (
                <Button
                  key={item.id}
                  size="xs"
                  variant={tab === item.id ? 'default' : 'ghost'}
                  onClick={() => setTab(item.id)}
                  className="gap-1"
                >
                  <span>{item.label}</span>
                  <span
                    className={cn(
                      'font-mono text-[10px] tabular-nums',
                      tab === item.id ? 'text-primary-foreground/75' : 'text-muted-foreground',
                    )}
                  >
                    {item.count}
                  </span>
                </Button>
              ))}
            </div>

            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t('mk.search')}
                className="h-7 w-full text-xs sm:w-44"
                spellCheck={false}
              />
              <Select value={kind} onValueChange={(next) => setKind(String(next))}>
                <SelectTrigger size="sm" className="w-32 text-xs" aria-label={t('md.filter_kind')}>
                  <SelectValue>
                    {(current: string) =>
                      current === ALL ? t('md.filter_all_kinds') : modelKindLabel(current, lang)
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL}>{t('md.filter_all_kinds')}</SelectItem>
                  {facets.kinds.map((k) => (
                    <SelectItem key={k} value={k}>
                      {modelKindLabel(k, lang)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={vendor} onValueChange={(next) => setVendor(String(next))}>
                <SelectTrigger size="sm" className="w-32 text-xs" aria-label={t('md.filter_vendor')}>
                  <SelectValue>
                    {(current: string) =>
                      current === ALL ? t('md.filter_all_vendors') : vendorLabel(current, lang)
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL}>{t('md.filter_all_vendors')}</SelectItem>
                  {facets.vendors.map((v) => (
                    <SelectItem key={v} value={v}>
                      {vendorLabel(v, lang)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={sortBy} onValueChange={(next) => setSortBy(String(next) as MarketSortKey)}>
                <SelectTrigger size="sm" className="w-36 text-xs" aria-label={t('mk.sort_label')}>
                  <ArrowDownUpIcon className="size-3 text-muted-foreground" />
                  <SelectValue>{(current: MarketSortKey) => t(SORT_LABELS[current])}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="volume">{t('mk.sort_volume')}</SelectItem>
                  <SelectItem value="discount">{t('mk.sort_discount')}</SelectItem>
                  <SelectItem value="asks">{t('mk.sort_asks')}</SelectItem>
                  <SelectItem value="price">{t('mk.sort_price')}</SelectItem>
                  <SelectItem value="name">{t('mk.sort_name')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-[11px] text-muted-foreground">
            <span className="tabular-nums">
              {catalog.data
                ? t('mk.counts', {
                    shown: visible.length,
                    total: board.rows.length,
                    time: when(catalog.data.fetched_at),
                  })
                : '—'}
            </span>
            <span className="flex items-center gap-2">
              {anyFilter ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearch('');
                    setKind(ALL);
                    setVendor(ALL);
                    setTab('all');
                  }}
                  className="underline underline-offset-2 hover:text-foreground"
                >
                  {t('md.clear_filters')}
                </button>
              ) : null}
              <Link to="/models" className="underline underline-offset-2 hover:text-foreground">
                {t('mk.open_full_catalog')}
              </Link>
            </span>
          </div>

          {catalog.isPending ? (
            <SkeletonRows rows={10} cols={6} />
          ) : board.rows.length === 0 ? (
            <Empty className="border-0">{t('mk.empty_market')}</Empty>
          ) : visible.length === 0 ? (
            <Empty className="border-0">
              <span className="flex flex-col items-center gap-2">
                <span>{t('md.empty_filtered')}</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setSearch('');
                    setKind(ALL);
                    setVendor(ALL);
                    setTab('all');
                  }}
                >
                  {t('md.clear_filters')}
                </Button>
              </span>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('mk.col_model')}</TableHead>
                  <TableHead className="text-right">{t('mk.col_best_ask')}</TableHead>
                  <TableHead className="hidden text-right 2xl:table-cell">{t('mk.col_official')}</TableHead>
                  <TableHead className="hidden text-right whitespace-nowrap sm:table-cell">{t('mk.col_volume')}</TableHead>
                  <TableHead className="text-right">{t('mk.col_depth')}</TableHead>
                  <TableHead className="text-right">{t('mk.col_buy_limit')}</TableHead>
                  <TableHead className="text-right">{t('mk.col_status')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((row) => (
                  <TickerRow
                    key={row.model.id}
                    row={row}
                    selected={row.model.id === selected?.model.id}
                    lang={lang}
                    onSelect={() => setSelectedId(row.model.id)}
                  />
                ))}
              </TableBody>
            </Table>
          )}
        </Section>

        {/* 右侧：实时卖单深度（Order Book）与 BUY LIMIT 限价控制台 */}
        <div className="xl:sticky xl:top-4">
          <OrderBookPanel
            row={selected}
            trustOfficialHosts={catalog.data?.mine.trust_official_hosts ?? true}
            lang={lang}
          />
        </div>
      </div>
    </div>
  );
}

function MetricCell({
  label,
  value,
  note,
  borderClass,
}: {
  label: string;
  value: string;
  note?: string;
  borderClass?: string;
}) {
  return (
    <div className={cn('flex flex-col gap-1 border-border px-4 py-3', borderClass)}>
      <dt className="mono text-[10px] tracking-[0.14em] text-muted-foreground uppercase">{label}</dt>
      <dd className="text-xl font-semibold tracking-tight tabular-nums">{value}</dd>
      {note ? <p className="truncate text-[11px] text-muted-foreground">{note}</p> : null}
    </div>
  );
}

function MatchStatusBadge({ status }: { status: MarketMatchStatus }) {
  const { t } = useI18n();
  if (status === 'owned') {
    return (
      <Badge variant="secondary" className="font-normal">
        {t('mk.status_owned')}
      </Badge>
    );
  }
  if (status === 'matched') {
    return (
      <Badge variant="default" className="font-normal">
        {t('mk.status_matched')}
      </Badge>
    );
  }
  if (status === 'limit_blocked') {
    return (
      <Badge variant="destructive" className="font-normal">
        {t('mk.status_limit_blocked')}
      </Badge>
    );
  }
  if (status === 'untrusted') {
    return (
      <Badge variant="outline" className="font-normal text-muted-foreground">
        {t('mk.status_untrusted')}
      </Badge>
    );
  }
  return <span className="text-xs text-muted-foreground">—</span>;
}

function TickerRow({
  row,
  selected,
  lang,
  onSelect,
}: {
  row: MarketTickerRow;
  selected: boolean;
  lang: Lang;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const official = row.model.official;
  const askBps = row.bestAskBps;
  const effIn = official && askBps !== null ? applyRateBps(official.input, askBps) : null;
  const effOut = official && askBps !== null ? applyRateBps(official.output, askBps) : null;

  return (
    <TableRow
      onClick={onSelect}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onSelect();
      }}
      data-selected={selected ? 'true' : undefined}
      className={cn(
        'cursor-pointer transition-colors focus-visible:bg-muted/60 focus-visible:outline-none',
        selected && 'bg-muted/70 hover:bg-muted/70',
      )}
    >
      <TableCell>
        <div className="flex min-w-0 items-center gap-2">
          <VendorLogo vendor={row.model.vendor} className="size-4 shrink-0" />
          <div className="min-w-0">
            <div className="max-w-44 truncate font-mono text-xs font-medium sm:max-w-52" title={row.model.id}>
              {row.model.id}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
              {row.model.kind ? (
                <Badge
                  variant={row.model.kind === 'embedding' || row.model.kind === 'decision' ? 'default' : 'outline'}
                  className="h-4 px-1 text-[10px] font-normal"
                >
                  {modelKindLabel(row.model.kind, lang)}
                </Badge>
              ) : null}
              <span>{vendorLabel(row.model.vendor, lang)}</span>
              {row.model.modalities ? (
                <span>
                  · {row.model.modalities.input.map((m) => modalityLabel(m, lang)).join('+')} →{' '}
                  {row.model.kind === 'embedding'
                    ? t('md.vector_output')
                    : row.model.kind === 'decision'
                      ? t('md.decision_output')
                      : row.model.modalities.output.map((m) => modalityLabel(m, lang)).join('+')}
                </span>
              ) : null}
            </div>
          </div>
        </div>
      </TableCell>

      {/* 全站最低卖价（倍率 + 折算单价） */}
      <TableCell className="text-right">
        {askBps === null ? (
          <span className="text-xs text-muted-foreground">{t('mk.own_only')}</span>
        ) : (
          <div className="flex flex-col items-end gap-0.5">
            <span className="inline-flex items-center gap-1.5">
              <span className="font-mono text-xs font-semibold tabular-nums">
                {formatBpsPercent(askBps)}
              </span>
              {row.discountPct > 0 ? (
                <Badge variant="default" className="h-4 px-1 font-mono text-[10px] tabular-nums">
                  {formatDiscount(askBps)}
                </Badge>
              ) : null}
            </span>
            {effIn !== null && effOut !== null ? (
              <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                {perMillion(effIn)} / {perMillion(effOut)}
              </span>
            ) : row.model.billing ? (
              <span className="text-[10px] text-muted-foreground">
                {billingLabel(row.model.billing.kind, lang)}
              </span>
            ) : null}
          </div>
        )}
      </TableCell>

      {/* 官方指导价锚点 */}
      <TableCell className="hidden text-right 2xl:table-cell">
        {official ? (
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {perMillion(official.input)} / {perMillion(official.output)}
          </span>
        ) : (
          <span className="text-[11px] text-muted-foreground">
            {row.model.billing ? billingLabel(row.model.billing.kind, lang) : '—'}
          </span>
        )}
      </TableCell>

      {/* 近 30 天全站成交金额 */}
      <TableCell className="hidden text-right sm:table-cell">
        <span className="font-mono text-xs tabular-nums">
          {row.volumeNanos > 0 ? usd(row.volumeNanos) : '—'}
        </span>
      </TableCell>

      {/* 卖单深度（挂单数） */}
      <TableCell className="text-right">
        <span className="font-mono text-xs tabular-nums">
          {row.marketAsks.length}
        </span>
        <span className="ml-0.5 text-[10px] text-muted-foreground">{t('mk.asks_unit')}</span>
      </TableCell>

      {/* 买方 BUY LIMIT */}
      <TableCell className="text-right">
        {row.buyLimitBps !== null ? (
          <Badge variant="outline" className="font-mono text-[11px] tabular-nums">
            ≤ {formatBpsPercent(row.buyLimitBps)}
          </Badge>
        ) : (
          <span className="text-[11px] text-muted-foreground">{t('mk.limit_none_short')}</span>
        )}
      </TableCell>

      {/* 撮合状态 */}
      <TableCell className="text-right">
        <MatchStatusBadge status={row.status} />
      </TableCell>
    </TableRow>
  );
}

/** 右侧交易面板：卖单深度（Order Book）+ 买家 BUY LIMIT Price 设置器 + 就地信任主机开关。 */
function OrderBookPanel({
  row,
  trustOfficialHosts,
  lang,
}: {
  row: MarketTickerRow | null;
  trustOfficialHosts: boolean;
  lang: Lang;
}) {
  const { t } = useI18n();
  const setBuyLimit = useSetBuyLimit();
  const deleteBuyLimit = useDeleteBuyLimit();
  const addHost = useAddTrustedHost();
  const removeHost = useRemoveTrustedHost();

  const [limitInput, setLimitInput] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [showHostSla, setShowHostSla] = useState(false);

  useEffect(() => {
    setFormError(null);
    setSavedNotice(null);
    if (!row) {
      setLimitInput('');
      return;
    }
    if (row.buyLimitBps !== null) {
      setLimitInput(String(row.buyLimitBps / 100));
    } else if (row.bestAskBps !== null) {
      setLimitInput(String(row.bestAskBps / 100));
    } else {
      setLimitInput('100');
    }
  }, [row?.model.id, row?.buyLimitBps, row?.bestAskBps]);

  if (row === null) {
    return (
      <Section title={t('mk.panel_title')} bodyClassName="p-6">
        <div className="flex flex-col items-center gap-2 py-8 text-center text-xs text-muted-foreground">
          <StoreIcon className="size-5 opacity-60" />
          <p>{t('mk.panel_empty')}</p>
        </div>
      </Section>
    );
  }

  const parsedBps = parsePercentToBps(limitInput);
  const official = row.model.official;
  const mutatingLimit = setBuyLimit.isPending || deleteBuyLimit.isPending;
  const mutatingTrust = addHost.isPending || removeHost.isPending;
  const trustError = addHost.isError ? addHost.error : removeHost.isError ? removeHost.error : null;

  const commitLimit = async (targetBps: number | null) => {
    setFormError(null);
    setSavedNotice(null);
    if (targetBps === null) {
      setFormError(t('mk.limit_invalid'));
      return;
    }
    try {
      await setBuyLimit.mutateAsync({ model: row.model.id, maxRateBps: targetBps });
      setSavedNotice(t('mk.limit_saved', { rate: formatBpsPercent(targetBps) }));
    } catch (caught) {
      setFormError((caught as Error).message);
    }
  };

  const clearLimit = async () => {
    setFormError(null);
    setSavedNotice(null);
    try {
      await deleteBuyLimit.mutateAsync(row.model.id);
      setSavedNotice(t('mk.limit_cleared'));
    } catch (caught) {
      setFormError((caught as Error).message);
    }
  };

  const toggleTrust = (host: string, trusted: boolean) => {
    addHost.reset();
    removeHost.reset();
    if (trusted) addHost.mutate(host);
    else removeHost.mutate(host);
  };

  const maxBpsInBook = Math.max(10_000, ...row.asks.map((entry) => entry.price_rate_bps));

  return (
    <div className="flex flex-col gap-4">
      {/* 卡片 1：标的头 + 买方 BUY LIMIT 限价单 */}
      <Section bodyClassName="flex flex-col gap-4 p-4">
        <div className="flex items-start justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 font-mono text-xs font-semibold break-all">
              <VendorLogo vendor={row.model.vendor} className="size-4 shrink-0" />
              <span>{row.model.id}</span>
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {official
                ? t('mk.panel_anchor', {
                    input: perMillion(official.input),
                    cached: perMillion(official.cached),
                    output: perMillion(official.output),
                  })
                : t('mk.panel_no_anchor')}
            </p>
          </div>
          <MatchStatusBadge status={row.status} />
        </div>
        {/* 快捷价差汇总 */}
        <div className="grid grid-cols-3 gap-2 rounded-lg border border-border bg-muted/30 p-2.5">
          <div className="flex flex-col gap-0.5">
            <span className="mono text-[10px] text-muted-foreground uppercase">{t('mk.best_ask')}</span>
            <span className="font-mono text-sm font-semibold tabular-nums">
              {row.bestAskBps !== null ? formatBpsPercent(row.bestAskBps) : '—'}
            </span>
          </div>
          <div className="flex flex-col gap-0.5 border-l border-border pl-2.5">
            <span className="mono text-[10px] text-muted-foreground uppercase">{t('mk.best_trusted')}</span>
            <span className="font-mono text-sm font-semibold tabular-nums">
              {row.bestTrustedAskBps !== null ? formatBpsPercent(row.bestTrustedAskBps) : '—'}
            </span>
          </div>
          <div className="flex flex-col gap-0.5 border-l border-border pl-2.5">
            <span className="mono text-[10px] text-muted-foreground uppercase">{t('mk.my_limit')}</span>
            <span className="font-mono text-sm font-semibold tabular-nums">
              {row.buyLimitBps !== null ? `≤ ${formatBpsPercent(row.buyLimitBps)}` : t('mk.limit_any')}
            </span>
          </div>
        </div>

        {/* BUY LIMIT 表单 */}
        <div className="flex flex-col gap-2.5 rounded-xl border border-border p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
              <SlidersHorizontalIcon className="size-3.5" />
              {t('mk.buy_limit_title')}
            </span>
            {row.buyLimitBps !== null ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={mutatingLimit}
                onClick={() => void clearLimit()}
                className="text-muted-foreground hover:text-destructive"
              >
                <Trash2Icon className="size-3" />
                {t('mk.limit_clear')}
              </Button>
            ) : null}
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{t('mk.buy_limit_desc')}</p>

          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void commitLimit(parsedBps);
            }}
          >
            <div className="relative flex-1">
              <Input
                type="number"
                min={0.01}
                max={100}
                step="any"
                value={limitInput}
                onChange={(event) => {
                  setLimitInput(event.target.value);
                  setFormError(null);
                  setSavedNotice(null);
                }}
                placeholder="80"
                className="pr-8 font-mono text-xs tabular-nums"
                aria-label={t('mk.buy_limit_input')}
              />
              <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 font-mono text-[11px] text-muted-foreground">
                %
              </span>
            </div>
            <Button type="submit" size="sm" disabled={mutatingLimit || parsedBps === null}>
              <CheckIcon className="size-3.5" />
              {t('mk.limit_apply')}
            </Button>
          </form>

          {/* 快捷百分比档位 */}
          <div className="flex flex-wrap items-center gap-1">
            {QUICK_LIMITS.map((pct) => {
              const active = row.buyLimitBps === pct * 100;
              return (
                <Button
                  key={pct}
                  type="button"
                  size="xs"
                  variant={active ? 'default' : 'outline'}
                  disabled={mutatingLimit}
                  onClick={() => {
                    setLimitInput(String(pct));
                    void commitLimit(pct * 100);
                  }}
                  className="font-mono tabular-nums"
                >
                  {pct}%
                </Button>
              );
            })}
            {row.bestAskBps !== null && !QUICK_LIMITS.some((pct) => pct * 100 === row.bestAskBps) ? (
              <Button
                type="button"
                size="xs"
                variant={row.buyLimitBps === row.bestAskBps ? 'default' : 'outline'}
                disabled={mutatingLimit}
                onClick={() => {
                  if (row.bestAskBps === null) return;
                  setLimitInput(String(row.bestAskBps / 100));
                  void commitLimit(row.bestAskBps);
                }}
                className="font-mono tabular-nums"
              >
                <FlameIcon className="size-3" />
                {t('mk.match_best_ask', { rate: formatBpsPercent(row.bestAskBps) })}
              </Button>
            ) : null}
          </div>

          {/* 实时折算预览：把抽象倍率翻成具体的「每百万 token 最多花多少美元」 */}
          {official && parsedBps !== null ? (
            <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {t('mk.limit_preview', {
                rate: formatBpsPercent(parsedBps),
                input: perMillion(applyRateBps(official.input, parsedBps)),
                output: perMillion(applyRateBps(official.output, parsedBps)),
              })}
            </p>
          ) : null}

          {formError ? <ErrorNote message={formError} /> : null}
          {savedNotice ? (
            <p className="flex items-center gap-1 text-[11px] text-foreground/80">
              <CheckIcon className="size-3" />
              {savedNotice}
            </p>
          ) : null}
        </div>

        {/* 撮合规则提示 + 快捷跳转去对话 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-[11px] text-muted-foreground">
          <span>{t('mk.routing_rule')}</span>
          <div className="flex items-center gap-2">
            {!row.model.kind || row.model.kind === 'chat' ? (
              <Button
                size="xs"
                variant="outline"
                render={<Link to={`/playground?tab=fingerprints&model=${encodeURIComponent(row.model.id)}`} />}
              >
                {t('mk.compare_fingerprints')}
              </Button>
            ) : null}
            <Button size="xs" variant="outline" render={<Link to="/chat" />}>
              {t('mk.try_in_chat')}
            </Button>
          </div>
        </div>
      </Section>

      {/* 卡片 2：卖单盘口深度（Order Book） */}
      <Section
        title={t('mk.book_title')}
        description={t('mk.book_desc', { count: row.asks.length })}
        bodyClassName="p-0"
      >
        {trustError ? (
          <div className="p-3">
            <ErrorNote title={t('md.up_trust_failed')} message={trustError} />
          </div>
        ) : null}

        {row.asks.length === 0 ? (
          <Empty className="border-0">{t('mk.book_empty')}</Empty>
        ) : (
          <ul className="divide-y divide-border">
            {row.asks.map((entry, index) => (
              <AskDepthRow
                key={entry.provider.id}
                entry={entry}
                rank={index + 1}
                official={official}
                maxBps={maxBpsInBook}
                buyLimitBps={row.buyLimitBps}
                trustOfficialHosts={trustOfficialHosts}
                mutatingTrust={mutatingTrust}
                onToggleTrust={toggleTrust}
                lang={lang}
              />
            ))}
          </ul>
        )}
      </Section>

      {/* 卡片 3：同模型跨主机实测速度与成功率（默认折叠，展开后按模型懒加载） */}
      <Section bodyClassName="flex flex-col gap-3 p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-medium">
            <ActivityIcon className="size-3.5 text-muted-foreground" />
            {t('an.mk_model_sla_open')}
          </span>
          <Button size="xs" variant="outline" onClick={() => setShowHostSla((prev) => !prev)}>
            {showHostSla ? <ChevronUpIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
            {showHostSla ? t('an.mk_model_sla_close') : t('an.mk_model_sla_open')}
          </Button>
        </div>
        {showHostSla ? (
          <Suspense fallback={<ChartSuspenseFallback />}>
            <ModelHostSlaPanel model={row.model.id} />
          </Suspense>
        ) : null}
      </Section>
    </div>
  );
}

function AskDepthRow({
  entry,
  rank,
  official,
  maxBps,
  buyLimitBps,
  trustOfficialHosts,
  mutatingTrust,
  onToggleTrust,
  lang,
}: {
  entry: MarketAskEntry;
  rank: number;
  official: MarketTickerRow['model']['official'];
  maxBps: number;
  buyLimitBps: number | null;
  trustOfficialHosts: boolean;
  mutatingTrust: boolean;
  onToggleTrust: (host: string, trusted: boolean) => void;
  lang: Lang;
}) {
  const trustedByPolicy = !entry.provider.mine && trustOfficialHosts && isOfficialHost(entry.provider.host);
  const { t } = useI18n();
  // 深度视觉条宽度：折扣越大（越便宜），条越饱满，一眼看出最优卖单位置。
  const barWidth = Math.max(12, Math.min(100, Math.round(((maxBps - entry.price_rate_bps + 2000) / (maxBps + 2000)) * 100)));
  const effIn = official ? applyRateBps(official.input, entry.price_rate_bps) : null;
  const effOut = official ? applyRateBps(official.output, entry.price_rate_bps) : null;
  const exceedsLimit = !entry.provider.mine && buyLimitBps !== null && entry.price_rate_bps > buyLimitBps;

  return (
    <li className="relative overflow-hidden px-3 py-2.5">
      {/* 灰阶深度背景条 */}
      <div
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute inset-y-0 left-0 transition-all',
          entry.matchable ? 'bg-foreground/[0.045]' : 'bg-muted/30',
        )}
        style={{ width: `${barWidth}%` }}
      />
      <div className="relative flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mono text-[10px] text-muted-foreground tabular-nums">
              #{String(rank).padStart(2, '0')}
            </span>
            {entry.provider.mine && entry.provider.label ? (
              <span className="truncate text-xs font-medium">
                {providerName(entry.provider.label, entry.provider.host)}
              </span>
            ) : (
              <HostIdentity
                host={entry.provider.host}
                trusted={entry.provider.trusted}
                own={entry.provider.mine}
                trustedByPolicy={trustedByPolicy}
                mutatingTrust={mutatingTrust}
                onToggleTrust={onToggleTrust}
                compact
              />
            )}
            <Badge
              variant={entry.provider.mine ? 'secondary' : 'default'}
              className="h-4 px-1.5 text-[10px] font-normal"
            >
              {entry.provider.mine ? t('md.scope_mine') : t('mk.source_listed')}
            </Badge>
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
            {entry.provider.mine && entry.provider.label ? (
              <>
                <HostIdentity host={entry.provider.host} own compact className="text-[11px] text-muted-foreground" />
                <span>·</span>
              </>
            ) : null}
            <span>{protocolLabel(entry.provider.protocol, lang)}</span>
          </div>
          {entry.blocked_by === 'buy_limit' ? (
            <p className="mt-1 inline-flex items-center gap-1 text-[10px] text-destructive">
              <XIcon className="size-3" />
              {t('mk.ask_over_limit')}
            </p>
          ) : entry.blocked_by === 'untrusted' ? (
            <p className="mt-1 inline-flex items-center gap-1 text-[10px] text-muted-foreground">
              <ShieldCheckIcon className="size-3" />
              {t('mk.ask_need_trust')}
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-col items-end gap-1">
          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                'font-mono text-xs font-semibold tabular-nums',
                exceedsLimit && 'text-muted-foreground line-through',
              )}
            >
              {formatBpsPercent(entry.price_rate_bps)}
            </span>
            {entry.price_rate_bps < 10_000 ? (
              <Badge variant="outline" className="h-4 px-1 font-mono text-[10px] tabular-nums">
                {formatDiscount(entry.price_rate_bps)}
              </Badge>
            ) : null}
          </div>
          {effIn !== null && effOut !== null ? (
            <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
              {perMillion(effIn)} / {perMillion(effOut)}
            </span>
          ) : null}

          {/* 就地信任主机开关（自有上游恒受信任，不画开关） */}
          {entry.provider.mine ? (
            <span className="text-[10px] text-muted-foreground">{t('md.up_trust_own_status')}</span>
          ) : trustedByPolicy ? (
            <span className="text-[10px] text-muted-foreground" title={t('md.up_trust_official_hint')}>
              {t('md.up_trust_official_status')}
            </span>
          ) : (
            <span className="mt-0.5 inline-flex items-center gap-1.5">
              <Switch
                checked={entry.provider.trusted}
                disabled={mutatingTrust}
                onCheckedChange={(checked) => onToggleTrust(entry.provider.host, checked)}
                aria-label={`${t('md.up_trust')} ${entry.provider.host}`}
              />
              <span className="text-[10px] text-muted-foreground">
                {trustLabel(entry.provider.trusted, lang)}
              </span>
            </span>
          )}
        </div>
      </div>
    </li>
  );
}
