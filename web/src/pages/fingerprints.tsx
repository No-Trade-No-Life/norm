import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  PlayIcon,
  RefreshCwIcon,
  ScanSearchIcon,
  XCircleIcon,
} from 'lucide-react';
import { Fragment, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { Empty, ErrorNote, Section } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useI18n } from '../i18n';
import { latency, shortAddress, shortKey, usd, when } from '../lib/format';
import { useModelCatalog, usePublicFingerprints, usePublicMarket, useRunFingerprint } from '../queries';
import type { FingerprintRecord, FingerprintVerdict, OwnedProvider, SiteProvider } from '../types';

type UpstreamRow = {
  providerId: string;
  host: string;
  protocol: string;
  label: string | null;
  isPublic: boolean;
  isOwned: boolean;
  priceRateBps: number | null;
  record: FingerprintRecord | null;
};

type ModelOption = {
  id: string;
  upstreamCount: number;
  cachedCount: number;
  volumeNanos: number;
};

function formatRatePct(bps: number): string {
  const pct = bps / 100;
  return Number.isInteger(pct) ? String(pct) : pct.toFixed(1);
}

function relativeTimeLabel(
  probedAt: number,
  t: ReturnType<typeof useI18n>['t'],
): string {
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000) - probedAt);
  if (diffSec < 60) return t('fp.just_now');
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return t('fp.mins_ago', { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t('fp.hours_ago', { n: hours });
  const days = Math.floor(hours / 24);
  return t('fp.days_ago', { n: days });
}

function VerdictBadge({
  label,
  verdict,
}: {
  label: string;
  verdict: FingerprintVerdict;
}) {
  const { t } = useI18n();
  if (verdict === 'exact') {
    return (
      <Badge variant="secondary" className="gap-1 font-normal">
        <CheckCircle2Icon className="size-3 text-foreground" />
        <span>{label}: {t('fp.verdict_exact')}</span>
      </Badge>
    );
  }
  if (verdict === 'loose') {
    return (
      <Badge variant="outline" className="gap-1 font-normal">
        <AlertTriangleIcon className="size-3 text-foreground" />
        <span>{label}: {t('fp.verdict_loose')}</span>
      </Badge>
    );
  }
  if (verdict === 'empty') {
    return (
      <Badge variant="dashed" className="gap-1 font-normal">
        <AlertTriangleIcon className="size-3 text-muted-foreground" />
        <span>{label}: {t('fp.verdict_empty')}</span>
      </Badge>
    );
  }
  return (
    <Badge variant="destructive" className="gap-1 font-normal">
      <XCircleIcon className="size-3" />
      <span>{label}: {verdict === 'error' ? t('fp.verdict_error') : t('fp.verdict_wrong')}</span>
    </Badge>
  );
}

/**
 * 模型指纹对照面板（`/playground?tab=fingerprints&model=<id>`）。
 *
 * 匿名/未登录也可直接浏览全站公开缓存与缓存时间；点击「更新探针」或「更新全部上游」时
 * 走发起者自己的 playground 消费者密钥真实计费，公开卖单结果自动写入全站共享缓存，
 * 自有未上架上游仅保留在本地状态展示，绝不写入全站公开缓存表。
 */
export function FingerprintsPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlModel = (searchParams.get('model') ?? '').trim();

  const market = usePublicMarket(true);
  const fingerprints = usePublicFingerprints(undefined, true);
  // 若已登录，顺带合并展示用户自己的自有上游；未登录或尚未就绪时静默降级为纯公开视图。
  const catalog = useModelCatalog(true);
  const runProbe = useRunFingerprint();

  // 私有未上架上游的探测结果只留在当前页面内存，绝不写入全站缓存。
  const [localPrivateResults, setLocalPrivateResults] = useState<Record<string, FingerprintRecord>>({});
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [probingId, setProbingId] = useState<string | null>(null);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  // 全站公开缓存按 model::provider_id 索引，并统计每个模型已缓存上游数。
  const { publicCacheByKey, cachedCountByModel } = useMemo(() => {
    const byKey = new Map<string, FingerprintRecord>();
    const counts = new Map<string, number>();
    for (const item of fingerprints.data?.items ?? []) {
      byKey.set(`${item.model}::${item.provider_id}`, item);
      counts.set(item.model, (counts.get(item.model) ?? 0) + 1);
    }
    return { publicCacheByKey: byKey, cachedCountByModel: counts };
  }, [fingerprints.data]);

  // 公开卖单上游字典 + 自有上游字典。
  const { siteProviderMap, ownedProviderMap } = useMemo(() => {
    const siteMap = new Map<string, SiteProvider>();
    for (const p of market.data?.providers ?? []) siteMap.set(p.id, p);
    const ownedMap = new Map<string, OwnedProvider>();
    for (const p of catalog.data?.mine.providers ?? []) {
      if (p.enabled === 1) ownedMap.set(p.id, p);
    }
    return { siteProviderMap: siteMap, ownedProviderMap: ownedMap };
  }, [market.data, catalog.data]);

  // 聚合全部可对照的聊天模型：多上游聊天模型排在最前面。
  const modelOptions = useMemo<ModelOption[]>(() => {
    const map = new Map<string, { upstreams: Set<string>; volumeNanos: number }>();

    for (const m of market.data?.models ?? []) {
      if (m.kind && m.kind !== 'chat') continue;
      const entry = map.get(m.id) ?? { upstreams: new Set<string>(), volumeNanos: 0 };
      for (const pid of m.providers) entry.upstreams.add(pid);
      for (const ask of m.asks ?? []) entry.upstreams.add(ask.provider_id);
      entry.volumeNanos = Math.max(entry.volumeNanos, m.volume_nanos ?? 0);
      map.set(m.id, entry);
    }

    for (const m of catalog.data?.mine.models ?? []) {
      if (m.kind && m.kind !== 'chat') continue;
      const entry = map.get(m.id) ?? { upstreams: new Set<string>(), volumeNanos: 0 };
      for (const pid of m.providers) {
        if (ownedProviderMap.has(pid)) entry.upstreams.add(pid);
      }
      map.set(m.id, entry);
    }

    const list: ModelOption[] = [];
    for (const [id, info] of map.entries()) {
      if (info.upstreams.size === 0) continue;
      list.push({
        id,
        upstreamCount: info.upstreams.size,
        cachedCount: cachedCountByModel.get(id) ?? 0,
        volumeNanos: info.volumeNanos,
      });
    }

    list.sort((a, b) => {
      const aMulti = a.upstreamCount >= 2 ? 1 : 0;
      const bMulti = b.upstreamCount >= 2 ? 1 : 0;
      if (aMulti !== bMulti) return bMulti - aMulti;
      if (a.upstreamCount !== b.upstreamCount) return b.upstreamCount - a.upstreamCount;
      if (a.cachedCount !== b.cachedCount) return b.cachedCount - a.cachedCount;
      if (a.volumeNanos !== b.volumeNanos) return b.volumeNanos - a.volumeNanos;
      return a.id.localeCompare(b.id);
    });

    return list;
  }, [market.data, catalog.data, ownedProviderMap, cachedCountByModel]);

  const selectedModel = useMemo(() => {
    if (urlModel && modelOptions.some((opt) => opt.id === urlModel)) return urlModel;
    return modelOptions[0]?.id ?? '';
  }, [urlModel, modelOptions]);

  // URL ?model= 双向同步：若 URL 为空且有默认模型，静默补全到查询参数。
  useEffect(() => {
    if (!selectedModel) return;
    if (urlModel === selectedModel) return;
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'fingerprints');
    next.set('model', selectedModel);
    setSearchParams(next, { replace: true });
  }, [selectedModel, urlModel, searchParams, setSearchParams]);

  const handleSelectModel = (nextModel: string) => {
    setProbeError(null);
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'fingerprints');
    next.set('model', nextModel);
    setSearchParams(next);
  };

  // 构建当前模型下的全部上游行（公开卖单 + 已登录用户的自有上游）。
  const rows = useMemo<UpstreamRow[]>(() => {
    if (!selectedModel) return [];
    const byId = new Map<string, UpstreamRow>();

    const publicModel = (market.data?.models ?? []).find((m) => m.id === selectedModel);
    if (publicModel) {
      const askBps = new Map<string, number>();
      for (const ask of publicModel.asks ?? []) {
        askBps.set(ask.provider_id, ask.price_rate_bps);
      }
      const pids = new Set<string>([
        ...publicModel.providers,
        ...(publicModel.asks ?? []).map((a) => a.provider_id),
      ]);
      for (const pid of pids) {
        const sp = siteProviderMap.get(pid);
        const op = ownedProviderMap.get(pid);
        const record = publicCacheByKey.get(`${selectedModel}::${pid}`) ?? null;
        byId.set(pid, {
          providerId: pid,
          host: sp?.host ?? op?.host ?? record?.host ?? 'unknown',
          protocol: sp?.protocol ?? op?.protocol ?? record?.protocol ?? 'openai',
          label: op?.label ?? null,
          isPublic: true,
          isOwned: Boolean(op),
          priceRateBps: askBps.get(pid) ?? record?.price_rate_bps ?? 10_000,
          record,
        });
      }
    }

    const mineModel = (catalog.data?.mine.models ?? []).find((m) => m.id === selectedModel);
    if (mineModel) {
      for (const pid of mineModel.providers) {
        const op = ownedProviderMap.get(pid);
        if (!op) continue;
        if (byId.has(pid)) continue;
        const localRec = localPrivateResults[`${selectedModel}::${pid}`] ?? null;
        byId.set(pid, {
          providerId: pid,
          host: op.host,
          protocol: op.protocol,
          label: op.label,
          isPublic: false,
          isOwned: true,
          priceRateBps: null,
          record: localRec,
        });
      }
    }

    return [...byId.values()].sort((a, b) => {
      // 公开卖单按报价从低到高，自有私有排在后面。
      if (a.isPublic !== b.isPublic) return a.isPublic ? -1 : 1;
      const aBps = a.priceRateBps ?? Number.MAX_SAFE_INTEGER;
      const bBps = b.priceRateBps ?? Number.MAX_SAFE_INTEGER;
      if (aBps !== bBps) return aBps - bBps;
      return a.host.localeCompare(b.host);
    });
  }, [selectedModel, market.data, catalog.data, siteProviderMap, ownedProviderMap, publicCacheByKey, localPrivateResults]);

  // 自动以当前模型所有已探测上游中最低 sys_probe.prompt_tokens 作为加料对比基准锚点。
  const minPromptTokens = useMemo(() => {
    let min: number | null = null;
    for (const row of rows) {
      const pt = row.record?.summary.sys_probe.prompt_tokens;
      if (typeof pt === 'number' && pt > 0) {
        if (min === null || pt < min) min = pt;
      }
    }
    return min;
  }, [rows]);

  const toggleExpand = (providerId: string) => {
    setExpandedIds((prev) => ({ ...prev, [providerId]: !prev[providerId] }));
  };

  const runOne = async (row: UpstreamRow) => {
    if (!selectedModel) return;
    setProbeError(null);
    setProbingId(row.providerId);
    try {
      const res = await runProbe.mutateAsync({ model: selectedModel, provider_id: row.providerId });
      if (!res.cached) {
        setLocalPrivateResults((prev) => ({
          ...prev,
          [`${selectedModel}::${row.providerId}`]: res.item,
        }));
      }
    } catch (error) {
      setProbeError(error instanceof Error ? error.message : String(error));
    } finally {
      setProbingId(null);
    }
  };

  const runAll = async () => {
    if (!selectedModel || rows.length === 0 || batchProgress) return;
    setProbeError(null);
    setBatchProgress({ done: 0, total: rows.length });
    const errors: string[] = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      setProbingId(row.providerId);
      try {
        const res = await runProbe.mutateAsync({ model: selectedModel, provider_id: row.providerId });
        if (!res.cached) {
          setLocalPrivateResults((prev) => ({
            ...prev,
            [`${selectedModel}::${row.providerId}`]: res.item,
          }));
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(`${row.host}: ${msg}`);
      }
      setBatchProgress({ done: i + 1, total: rows.length });
    }
    setProbingId(null);
    setBatchProgress(null);
    if (errors.length > 0) {
      setProbeError(errors.join(' | '));
    }
  };

  const isBusy = probingId !== null || batchProgress !== null;

  return (
    <div className="flex flex-col gap-4">
      <Section
        title={t('fp.title')}
        description={t('fp.desc')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={fingerprints.isFetching}
              onClick={() => void fingerprints.refetch()}
            >
              <RefreshCwIcon className={fingerprints.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} />
              {t('fp.refresh_cache')}
            </Button>
            <Button
              size="sm"
              disabled={isBusy || rows.length === 0}
              onClick={() => void runAll()}
            >
              <PlayIcon className="size-3.5" />
              {batchProgress
                ? t('fp.probing_progress', { done: batchProgress.done, total: batchProgress.total })
                : t('fp.probe_all')}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          {/* 计费与缓存归属说明 */}
          <p className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            {t('fp.billing_notice')}
          </p>

          {/* 模型选择器 */}
          {modelOptions.length === 0 && !market.isPending ? (
            <Empty>{t('fp.empty_models')}</Empty>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-xs font-medium text-muted-foreground">{t('fp.model_label')}</span>
              <div className="w-full max-w-md">
                <Select
                  value={selectedModel}
                  onValueChange={(value) => {
                    if (typeof value === 'string' && value) handleSelectModel(value);
                  }}
                >
                  <SelectTrigger>
                    <SelectValue placeholder={t('fp.model_placeholder')} />
                  </SelectTrigger>
                  <SelectContent>
                    {modelOptions.map((opt) => (
                      <SelectItem key={opt.id} value={opt.id}>
                        <span className="font-mono text-xs">{opt.id}</span>
                        <span className="ml-auto text-xs text-muted-foreground">
                          {t('fp.model_option_meta', { upstreams: opt.upstreamCount, cached: opt.cachedCount })}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          )}

          {/* 错误置顶显示，绝不沉底 */}
          {probeError ? <ErrorNote title={t('fp.error_title')} message={probeError} /> : null}
          {fingerprints.isError ? (
            <ErrorNote title={t('common.error')} message={(fingerprints.error as Error).message} />
          ) : null}
        </div>
      </Section>

      {/* 横向对照表 */}
      <Section title={selectedModel || t('fp.title')} bodyClassName="p-0">
        {rows.length === 0 ? (
          <Empty className="border-0">{t('fp.empty_upstreams')}</Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8" />
                <TableHead>{t('fp.col_upstream')}</TableHead>
                <TableHead>{t('fp.col_cache')}</TableHead>
                <TableHead>{t('fp.col_prompt')}</TableHead>
                <TableHead>{t('fp.col_probes')}</TableHead>
                <TableHead>{t('fp.col_health')}</TableHead>
                <TableHead className="text-right">{t('fp.col_actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => {
                const rec = row.record;
                const isExpanded = Boolean(expandedIds[row.providerId]);
                const isRowProbing = probingId === row.providerId;
                const pt = rec?.summary.sys_probe.prompt_tokens ?? null;
                const delta = pt !== null && minPromptTokens !== null ? pt - minPromptTokens : null;

                return (
                  <Fragment key={row.providerId}>
                    <TableRow>
                      <TableCell className="w-8 pr-0">
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={!rec}
                          onClick={() => toggleExpand(row.providerId)}
                          aria-label="Toggle details"
                        >
                          {isExpanded ? (
                            <ChevronDownIcon className="size-3.5" />
                          ) : (
                            <ChevronRightIcon className="size-3.5" />
                          )}
                        </Button>
                      </TableCell>

                      {/* 上游 */}
                      <TableCell>
                        <div className="flex flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-xs font-medium">{row.host}</span>
                            <Badge variant="outline" className="font-mono text-[10px]">
                              {row.protocol}
                            </Badge>
                            {row.isOwned && !row.isPublic ? (
                              <Badge variant="dashed" className="text-[10px]">
                                {t('fp.own_private_badge')}
                              </Badge>
                            ) : row.isOwned && row.isPublic ? (
                              <Badge variant="secondary" className="text-[10px]">
                                {t('fp.own_public_badge')}
                              </Badge>
                            ) : null}
                            {row.isPublic && row.priceRateBps !== null ? (
                              <Badge variant="secondary" className="font-mono text-[10px]">
                                {t('fp.rate_pct', { pct: formatRatePct(row.priceRateBps) })}
                              </Badge>
                            ) : null}
                          </div>
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {shortKey(row.providerId)}
                            {row.label ? ` · ${row.label}` : ''}
                          </span>
                        </div>
                      </TableCell>

                      {/* 缓存时间 */}
                      <TableCell>
                        {rec ? (
                          <div className="flex flex-col gap-0.5 text-xs">
                            <span
                              className="inline-flex items-center gap-1 font-medium"
                              title={when(rec.probed_at)}
                            >
                              <ClockIcon className="size-3 text-muted-foreground" />
                              {relativeTimeLabel(rec.probed_at, t)}
                            </span>
                            <span className="font-mono text-[11px] text-muted-foreground">
                              {t('fp.contributor_cost', {
                                who: shortAddress(rec.probed_by),
                                cost: usd(rec.cost_nanos),
                              })}
                            </span>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t('fp.not_probed')}</span>
                        )}
                      </TableCell>

                      {/* Prompt 加料检测 */}
                      <TableCell>
                        {rec ? (
                          <div className="flex flex-col gap-1">
                            {pt !== null && delta !== null ? (
                              delta === 0 ? (
                                <Badge variant="secondary" className="font-mono text-[11px]">
                                  {t('fp.baseline', { tokens: pt })}
                                </Badge>
                              ) : (
                                <Badge variant="destructive" className="font-mono text-[11px]">
                                  {t('fp.overhead', { delta, tokens: pt })}
                                </Badge>
                              )
                            ) : (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                            <Badge
                              variant={rec.summary.sys_probe.hidden_system_prompt === 'yes' ? 'destructive' : 'outline'}
                              className="text-[10px]"
                            >
                              {rec.summary.sys_probe.hidden_system_prompt === 'yes'
                                ? t('fp.sys_yes')
                                : rec.summary.sys_probe.hidden_system_prompt === 'no'
                                  ? t('fp.sys_no')
                                  : t('fp.sys_other')}
                            </Badge>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>

                      {/* 微题通过率 */}
                      <TableCell>
                        {rec ? (
                          <div className="flex flex-wrap gap-1.5">
                            <VerdictBadge label={t('fp.cnt_label')} verdict={rec.summary.cnt_probe.verdict} />
                            <VerdictBadge label={t('fp.code_label')} verdict={rec.summary.code_probe.verdict} />
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>

                      {/* 协议 & 延迟 */}
                      <TableCell>
                        {rec ? (
                          <div className="flex flex-wrap items-center gap-1.5 text-xs">
                            <Badge variant={rec.summary.sys_probe.logprobs_supported ? 'secondary' : 'outline'} className="text-[10px]">
                              {rec.summary.sys_probe.logprobs_supported ? t('fp.logprobs_yes') : t('fp.logprobs_no')}
                            </Badge>
                            {rec.summary.sys_probe.has_reasoning ||
                            rec.summary.cnt_probe.has_reasoning ||
                            rec.summary.code_probe.has_reasoning ? (
                              <Badge variant="outline" className="text-[10px]">
                                {t('fp.reasoning')}
                              </Badge>
                            ) : null}
                            <span className="font-mono text-muted-foreground">{latency(rec.latency_ms)}</span>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </TableCell>

                      {/* 操作 */}
                      <TableCell className="text-right">
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={isBusy}
                          onClick={() => void runOne(row)}
                        >
                          <ScanSearchIcon className={isRowProbing ? 'size-3 animate-pulse' : 'size-3'} />
                          {isRowProbing ? t('fp.probing') : t('fp.probe_one')}
                        </Button>
                      </TableCell>
                    </TableRow>

                    {/* 展开详情：3 题短答、耗时、费用与 logprobs 分布 */}
                    {isExpanded && rec ? (
                      <TableRow className="bg-muted/20 hover:bg-muted/20">
                        <TableCell colSpan={7} className="p-4">
                          <div className="grid gap-3 md:grid-cols-3">
                            {/* 1. sys_probe */}
                            <div className="rounded-lg border border-border bg-background p-3 text-xs">
                              <div className="mb-1.5 flex items-center justify-between font-medium">
                                <span>{t('fp.detail_sys')}</span>
                                <span className="font-mono text-muted-foreground">
                                  HTTP {rec.summary.sys_probe.status_code} · {latency(rec.summary.sys_probe.latency_ms)} · {usd(rec.summary.sys_probe.cost_nanos)}
                                </span>
                              </div>
                              <p className="mb-1 text-muted-foreground">
                                {t('fp.detail_answer')}: <span className="font-mono text-foreground">{rec.summary.sys_probe.answer_excerpt || '—'}</span>
                              </p>
                              {rec.summary.sys_probe.error ? (
                                <p className="font-mono text-destructive">{rec.summary.sys_probe.error}</p>
                              ) : null}
                              {rec.summary.sys_probe.logprobs_top.length > 0 ? (
                                <div className="mt-2 border-t border-border pt-2">
                                  <p className="mb-1 text-[11px] font-medium text-muted-foreground">{t('fp.detail_logprobs')}</p>
                                  <div className="flex flex-wrap gap-1">
                                    {rec.summary.sys_probe.logprobs_top.map((item, idx) => (
                                      <Badge key={idx} variant="outline" className="font-mono text-[10px]">
                                        {JSON.stringify(item.token)}: {item.logprob.toFixed(3)}
                                      </Badge>
                                    ))}
                                  </div>
                                </div>
                              ) : null}
                            </div>

                            {/* 2. cnt_probe */}
                            <div className="rounded-lg border border-border bg-background p-3 text-xs">
                              <div className="mb-1.5 flex items-center justify-between font-medium">
                                <span>{t('fp.detail_cnt')}</span>
                                <span className="font-mono text-muted-foreground">
                                  HTTP {rec.summary.cnt_probe.status_code} · {latency(rec.summary.cnt_probe.latency_ms)} · {usd(rec.summary.cnt_probe.cost_nanos)}
                                </span>
                              </div>
                              <p className="mb-1 font-mono text-[11px] text-muted-foreground">
                                &apos;{rec.summary.cnt_probe.target_char}&apos; in &apos;{rec.summary.cnt_probe.word}&apos;
                              </p>
                              <p className="mb-1 text-muted-foreground">
                                {t('fp.detail_expected', {
                                  expected: rec.summary.cnt_probe.expected,
                                  parsed: rec.summary.cnt_probe.parsed ?? '—',
                                })}
                              </p>
                              <p className="text-muted-foreground">
                                {t('fp.detail_answer')}: <span className="font-mono text-foreground">{rec.summary.cnt_probe.answer_excerpt || '—'}</span>
                              </p>
                              {rec.summary.cnt_probe.error ? (
                                <p className="mt-1 font-mono text-destructive">{rec.summary.cnt_probe.error}</p>
                              ) : null}
                            </div>

                            {/* 3. code_probe */}
                            <div className="rounded-lg border border-border bg-background p-3 text-xs">
                              <div className="mb-1.5 flex items-center justify-between font-medium">
                                <span>{t('fp.detail_code')}</span>
                                <span className="font-mono text-muted-foreground">
                                  HTTP {rec.summary.code_probe.status_code} · {latency(rec.summary.code_probe.latency_ms)} · {usd(rec.summary.code_probe.cost_nanos)}
                                </span>
                              </div>
                              <p className="mb-1 break-all font-mono text-[11px] text-muted-foreground">
                                {rec.summary.code_probe.expression}
                              </p>
                              <p className="mb-1 text-muted-foreground">
                                {t('fp.detail_expected', {
                                  expected: rec.summary.code_probe.expected,
                                  parsed: rec.summary.code_probe.parsed ?? '—',
                                })}
                              </p>
                              <p className="text-muted-foreground">
                                {t('fp.detail_answer')}: <span className="font-mono text-foreground">{rec.summary.code_probe.answer_excerpt || '—'}</span>
                              </p>
                              {rec.summary.code_probe.error ? (
                                <p className="mt-1 font-mono text-destructive">{rec.summary.code_probe.error}</p>
                              ) : null}
                            </div>
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : null}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Section>
    </div>
  );
}
