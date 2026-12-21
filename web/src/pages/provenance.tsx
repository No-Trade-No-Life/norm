import { ActivityIcon, PlusIcon, ShieldCheckIcon, XIcon } from 'lucide-react';
import { Suspense, lazy, useMemo, useState, type FormEvent } from 'react';

import {
  ChartSuspenseFallback,
  MiniSparkline,
  formatPct,
} from '../components/analytics/chart-primitives';
import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useI18n } from '../i18n';
import { latency, tps, when } from '../lib/format';
import { protocolLabel, trustLabel } from '../lib/labels';
import { cn } from '../lib/utils';
import {
  useAddTrustedHost,
  useBaseUrls,
  usePublicHostsAnalytics,
  useRemoveTrustedHost,
  useTrustedHosts,
} from '../queries';
import type { BaseUrlGroup, PublicAnalyticsWindow, PublicHostSlaItem } from '../types';

const ProvenanceSlaChart = lazy(() => import('../components/analytics/provenance-sla'));

type Filter = 'all' | 'trusted' | 'untrusted';

/**
 * 来源与信任白名单页：
 *   1. 管理当前账户的「信任主机白名单」（仅影响公共池中的他人上游；自有上游默认受信任）；
 *   2. 展示全站按 base_url 聚合的客观视图，并支持一键将任意主机加入或移出白名单；
 *   3. 按需加载基于 Analytics Engine 的全站主机实时 SLA 口碑（成功率 / 429 / TTFT / TPS / 火花线）。
 */
export function ProvenancePage() {
  const { t, lang } = useI18n();
  const baseUrls = useBaseUrls();
  const trustedHosts = useTrustedHosts(true);
  const addHost = useAddTrustedHost();
  const removeHost = useRemoveTrustedHost();
  const [hostInput, setHostInput] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [slaOpen, setSlaOpen] = useState(false);
  const [slaWindow, setSlaWindow] = useState<PublicAnalyticsWindow>('7d');

  // 默认关闭，点击「加载实测 SLA」后才请求边缘缓存 180s 的公开 AE 聚合。
  const hostSla = usePublicHostsAnalytics(slaOpen, slaWindow);
  const slaByHost = useMemo(() => {
    const map = new Map<string, PublicHostSlaItem>();
    for (const item of hostSla.data?.hosts ?? []) {
      map.set(item.host, item);
    }
    return map;
  }, [hostSla.data]);

  const whitelist = trustedHosts.data ?? [];
  const trustedSet = useMemo(() => new Set(whitelist.map((item) => item.host)), [whitelist]);

  const items = baseUrls.data ?? [];
  const filtered = useMemo(
    () =>
      items.filter((item) => {
        const isTrusted = trustedSet.has(item.host);
        if (filter === 'trusted' && !isTrusted) return false;
        if (filter === 'untrusted' && isTrusted) return false;
        if (!query.trim()) return true;
        const needle = query.trim().toLowerCase();
        return item.base_url.toLowerCase().includes(needle) || item.host.includes(needle);
      }),
    [items, trustedSet, query, filter],
  );

  const untrusted = items.filter((item) => !trustedSet.has(item.host)).length;
  const mutating = addHost.isPending || removeHost.isPending;

  const submitHost = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = hostInput.trim();
    if (!trimmed) return;
    addHost.mutate(trimmed, {
      onSuccess: () => setHostInput(''),
    });
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t('pv.title')} description={t('pv.desc')} />

      <Section
        title={t('pv.whitelist_title')}
        description={t('pv.whitelist_desc')}
        bodyClassName="p-3"
        actions={
          <Badge variant="outline" className="tabular-nums">
            {t('pv.whitelist_count', { count: whitelist.length })}
          </Badge>
        }
      >
        <form onSubmit={submitHost} className="flex flex-col gap-2 sm:flex-row">
          <Input
            value={hostInput}
            onChange={(event) => setHostInput(event.target.value)}
            placeholder={t('pv.whitelist_placeholder')}
            spellCheck={false}
            className="font-mono text-xs sm:max-w-md"
          />
          <Button type="submit" size="sm" disabled={addHost.isPending || !hostInput.trim()}>
            <PlusIcon />
            {addHost.isPending ? t('pv.whitelist_adding') : t('pv.whitelist_add')}
          </Button>
        </form>

        {trustedHosts.isError ? (
          <div className="mt-3">
            <ErrorNote title={t('common.error')} message={(trustedHosts.error as Error).message} />
          </div>
        ) : null}
        {addHost.isError ? (
          <div className="mt-3">
            <ErrorNote title={t('common.error')} message={(addHost.error as Error).message} />
          </div>
        ) : null}
        {removeHost.isError ? (
          <div className="mt-3">
            <ErrorNote title={t('common.error')} message={(removeHost.error as Error).message} />
          </div>
        ) : null}

        {whitelist.length === 0 ? (
          <p className="mt-3 text-xs leading-relaxed text-muted-foreground">{t('pv.whitelist_empty')}</p>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            {whitelist.map((item) => (
              <span
                key={item.host}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/50 px-2.5 py-1 font-mono text-xs"
              >
                <ShieldCheckIcon className="size-3.5 text-foreground/70" />
                <span>{item.host}</span>
                <button
                  type="button"
                  onClick={() => removeHost.mutate(item.host)}
                  disabled={mutating}
                  aria-label={`${t('pv.action_untrust')} ${item.host}`}
                  className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}
      </Section>

      {/* 按需加载的全站主机 SLA 气泡图 */}
      {slaOpen ? (
        hostSla.isError ? (
          <ErrorNote title={t('common.error')} message={(hostSla.error as Error).message} />
        ) : hostSla.data?.enabled === false ? (
          <Empty>{t('an.disabled')}</Empty>
        ) : hostSla.isPending ? (
          <ChartSuspenseFallback />
        ) : (
          <Suspense fallback={<ChartSuspenseFallback />}>
            <ProvenanceSlaChart
              hosts={hostSla.data?.hosts ?? []}
              window={slaWindow}
              onWindowChange={setSlaWindow}
            />
          </Suspense>
        )
      ) : null}

      {baseUrls.isError ? <ErrorNote title={t('pv.load_failed')} message={(baseUrls.error as Error).message} /> : null}

      <Section
        bodyClassName="p-0"
        actions={
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <Button
              size="xs"
              variant={slaOpen ? 'default' : 'outline'}
              onClick={() => setSlaOpen((prev) => !prev)}
            >
              <ActivityIcon className="size-3.5" />
              {slaOpen ? t('an.pv_hide_sla') : t('an.pv_load_sla')}
            </Button>
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('pv.col_base_url')}
              className="h-7 w-full text-xs sm:w-40"
            />
            <div className="flex items-center gap-1 rounded-lg border border-border p-0.5">
              {(['all', 'trusted', 'untrusted'] as const).map((value) => (
                <Button
                  key={value}
                  size="xs"
                  variant={filter === value ? 'default' : 'ghost'}
                  onClick={() => setFilter(value)}
                >
                  {value === 'all' ? t('pv.filter_all') : trustLabel(value === 'trusted', lang)}
                </Button>
              ))}
            </div>
            {untrusted > 0 ? (
              <Badge variant="outline">
                {untrusted} {t('trust.untrusted')}
              </Badge>
            ) : null}
          </div>
        }
      >
        {baseUrls.isPending ? (
          <SkeletonRows rows={5} cols={6} />
        ) : filtered.length === 0 ? (
          <Empty className="border-0">{t('pv.empty')}</Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('pv.col_trust')}</TableHead>
                <TableHead className="min-w-32">{t('pv.col_base_url')}</TableHead>
                <TableHead className="hidden w-20 sm:table-cell">{t('pv.col_providers')}</TableHead>
                <TableHead className="hidden w-20 sm:table-cell">{t('pv.col_listed')}</TableHead>
                <TableHead className="hidden min-w-40 md:table-cell">{t('pv.col_protocols')}</TableHead>
                {slaOpen ? (
                  <>
                    <TableHead className="text-right">{t('an.pv_col_sla')}</TableHead>
                    <TableHead className="hidden text-right lg:table-cell">{t('an.pv_col_ttft')}</TableHead>
                    <TableHead className="hidden text-right xl:table-cell">{t('an.pv_col_tps')}</TableHead>
                    <TableHead className="hidden text-right xl:table-cell">{t('an.pv_col_trend')}</TableHead>
                  </>
                ) : (
                  <TableHead className="hidden w-36 lg:table-cell">{t('pv.col_last_seen')}</TableHead>
                )}
                <TableHead className="text-right">{t('pv.col_actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((item) => {
                const isTrusted = trustedSet.has(item.host);
                return (
                  <BaseUrlRow
                    key={item.base_url}
                    item={item}
                    trusted={isTrusted}
                    disabled={mutating || !item.host}
                    slaOpen={slaOpen}
                    sla={slaByHost.get(item.host)}
                    onToggleTrust={() => {
                      if (isTrusted) removeHost.mutate(item.host);
                      else addHost.mutate(item.host);
                    }}
                    lang={lang}
                  />
                );
              })}
            </TableBody>
          </Table>
        )}
      </Section>
    </div>
  );
}

function BaseUrlRow({
  item,
  trusted,
  disabled,
  slaOpen,
  sla,
  onToggleTrust,
  lang,
}: {
  item: BaseUrlGroup;
  trusted: boolean;
  disabled: boolean;
  slaOpen: boolean;
  sla?: PublicHostSlaItem;
  onToggleTrust: () => void;
  lang: 'zh' | 'en';
}) {
  const { t } = useI18n();
  return (
    <TableRow className={trusted ? undefined : 'bg-muted/40'}>
      <TableCell>
        <Badge variant={trusted ? 'secondary' : 'outline'}>{trustLabel(trusted, lang)}</Badge>
      </TableCell>
      <TableCell>
        <span className="block max-w-72 truncate font-mono text-xs" title={item.base_url}>
          {item.base_url}
        </span>
        <span className="block text-[11px] text-muted-foreground">{item.host}</span>
        <span className="block text-[11px] text-muted-foreground sm:hidden">
          {item.providers} {t('pv.col_providers')} · {item.listed} {t('pv.col_listed')}
        </span>
      </TableCell>
      <TableCell className="hidden tabular-nums sm:table-cell">{item.providers}</TableCell>
      <TableCell className="hidden tabular-nums sm:table-cell">{item.listed}</TableCell>
      <TableCell className="hidden md:table-cell">
        <div className="flex flex-wrap gap-1">
          {item.protocols.map((protocol) => (
            <Badge key={protocol} variant="outline" className="font-normal">
              {protocolLabel(protocol, lang)}
            </Badge>
          ))}
        </div>
      </TableCell>
      {slaOpen ? (
        <>
          <TableCell className="text-right font-mono text-xs tabular-nums">
            {sla ? (
              <div className="flex flex-col items-end">
                <span className={cn(sla.success_rate < 0.95 && 'text-destructive')}>
                  {formatPct(sla.success_rate)}
                </span>
                <span className="text-[10px] text-muted-foreground">
                  {sla.requests.toLocaleString('en-US')} req{sla.err_429 > 0 ? ` · 429×${sla.err_429}` : ''}
                </span>
              </div>
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </TableCell>
          <TableCell className="hidden text-right font-mono text-xs tabular-nums lg:table-cell">
            {sla ? `${latency(sla.p50_ttft_ms ?? sla.p50_latency_ms)} / ${latency(sla.p95_ttft_ms ?? sla.p95_latency_ms)}` : '—'}
          </TableCell>
          <TableCell className="hidden text-right font-mono text-xs tabular-nums xl:table-cell">
            {sla ? tps(sla.tps) : '—'}
          </TableCell>
          <TableCell className="hidden text-right xl:table-cell">
            <div className="inline-flex justify-end">
              <MiniSparkline points={sla?.sparkline ?? []} width={64} height={18} />
            </div>
          </TableCell>
        </>
      ) : (
        <TableCell className="hidden text-xs text-muted-foreground tabular-nums lg:table-cell">
          {when(item.last_seen_at)}
        </TableCell>
      )}
      <TableCell className="text-right">
        <Button size="xs" variant={trusted ? 'ghost' : 'outline'} disabled={disabled} onClick={onToggleTrust}>
          {trusted ? t('pv.action_untrust') : t('pv.action_trust')}
        </Button>
      </TableCell>
    </TableRow>
  );
}
