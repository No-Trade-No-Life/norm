import { ChevronRightIcon, RotateCwIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useI18n } from '../i18n';
import type { CopyKey, Lang } from '../copy';
import { latency, perMillion, when } from '../lib/format';
import { modalityLabel, modalitySetLabel, protocolLabel, trustLabel, vendorLabel } from '../lib/labels';
import {
  ALL,
  EMPTY_CATALOG_FILTERS,
  catalogFacets,
  catalogProviderCount,
  catalogVendorCount,
  filterCatalog,
  filtered,
  groupCatalog,
  inputKey,
  outputKey,
  type CatalogFilters,
  type CatalogGroupBy,
} from '../lib/model-catalog';
import { useModelCatalog } from '../queries';
import { PROTOCOLS, type CatalogModel, type CatalogProvider } from '../types';

/** 分组轴的文案键。 */
const GROUP_BY_KEYS: Record<CatalogGroupBy, CopyKey> = {
  vendor: 'md.group_vendor',
  input: 'md.group_input',
  output: 'md.group_output',
};

/** 一次问多少条上游由服务端定；这里只把它写在「没问」的原因里。 */
const MAX_PROBES = 24;

/**
 * 窄屏藏掉哪一列。上游与落点都能从模型名下面那行字与详情里查回来，
 * 而「谁有它」在模型名下面有一份文字副本——事实不能被表宽挤掉。
 */
const HIDE_MD = 'hidden md:table-cell';

/** 输出里有非文本模态：这类模型根本走不了 chat completions，值得单独标出来。 */
const textOnly = (output: string[]): boolean => output.every((token) => token === 'text');

/**
 * 一侧的模态词。空数组 = 上游没说——不补默认值，也不按模型名猜。
 * `alert` 只给非文本输出用：能读图是能力，只能出图是「这个入口用不了」。
 */
function ModalityChips({ tokens, lang, alert }: { tokens: string[]; lang: Lang; alert?: boolean }) {
  if (tokens.length === 0) {
    return <span className="text-[11px] text-muted-foreground">{modalitySetLabel('', lang)}</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {tokens.map((token) => (
        <Badge key={token} variant={alert ? 'destructive' : 'outline'} className="px-1.5 font-normal">
          {modalityLabel(token, lang)}
        </Badge>
      ))}
    </span>
  );
}

/** 一行筛选器：值 + 「全部」那一项 + 这一批数据里真出现过的取值。 */
function FilterSelect({
  label,
  value,
  allLabel,
  options,
  onChange,
}: {
  label: string;
  value: string;
  allLabel: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => onChange(String(next))}>
      <SelectTrigger size="sm" className="w-full text-xs sm:w-40" aria-label={label}>
        <SelectValue>
          {(current: string) =>
            current === ALL ? allLabel : (options.find((option) => option.value === current)?.label ?? current)
          }
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{allLabel}</SelectItem>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * 模型目录：账户现在到底能调哪些模型，按厂商 / 模态分组。
 *
 * 一行 = 一个模型名。同一个名字被几条上游提供时合成一行，`providers` 列写清是谁——
 * 因为「能调」这件事在 Norm 里是 per 上游的：同一个 `gpt-4o-mini`，A 家有、B 家没有，
 * 或者 A 家的 key 已失效。所以这一页只报事实：谁回了什么、哪几条这次没回、问在哪一刻；
 * 想逐条核，点开一行看服务它的每条上游。
 */
export function ModelsPage() {
  const { t, lang } = useI18n();
  const catalog = useModelCatalog(true);

  const [filters, setFilters] = useState<CatalogFilters>(EMPTY_CATALOG_FILTERS);
  const [groupBy, setGroupBy] = useState<CatalogGroupBy>('vendor');
  /** 只记模型名：详情随时从这次响应里查，免得手上留着一份会过期的副本。 */
  const [detailId, setDetailId] = useState<string | null>(null);

  const providers = useMemo(() => catalog.data?.providers ?? [], [catalog.data]);
  const models = useMemo(() => catalog.data?.models ?? [], [catalog.data]);
  const byId = useMemo(() => new Map(providers.map((provider) => [provider.id, provider])), [providers]);

  /** 一行模型 → 提供它的那几条上游（撤销后可能缺一条，缺了就当没有）。 */
  const servingOf = (model: CatalogModel): CatalogProvider[] =>
    model.providers.map((id) => byId.get(id)).filter((provider): provider is CatalogProvider => provider !== undefined);

  const facets = useMemo(() => catalogFacets(models), [models]);
  const visible = useMemo(() => filterCatalog(models, filters, byId), [models, filters, byId]);
  const groups = useMemo(() => groupCatalog(visible, groupBy), [visible, groupBy]);
  const detail = detailId === null ? null : models.find((model) => model.id === detailId) ?? null;

  const set = (patch: Partial<CatalogFilters>) => setFilters((current) => ({ ...current, ...patch }));
  const anyFilter = filtered(filters);

  // 只数真的给出了清单的上游：失败的那几条在下面的「探测情况」里另说。
  const answered = providers.filter((provider) => provider.ok === true).length;
  // 没给出清单的：上游拒了、打不通、密钥解不开，以及这次没问的（禁用 / 超出上限）。
  const problems = providers.filter((provider) => provider.ok !== true);
  const noProvider = catalog.data !== undefined && providers.length === 0;

  const showVendor = groupBy !== 'vendor';
  const columns = showVendor ? 7 : 6;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('md.title')}
        description={t('md.desc')}
        actions={
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <Input
              value={filters.search}
              onChange={(event) => set({ search: event.target.value })}
              placeholder={t('md.search')}
              className="h-7 w-full text-xs sm:w-56"
              spellCheck={false}
            />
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

      {catalog.isError ? <ErrorNote title={t('md.load_failed')} message={(catalog.error as Error).message} /> : null}

      {problems.length > 0 ? (
        <Section title={t('md.probes_title')} description={t('md.probes_desc')} bodyClassName="p-0">
          <ul className="divide-y divide-border">
            {problems.map((provider) => (
              <li key={provider.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs">
                <Badge variant={provider.probed ? 'destructive' : 'outline'} className="font-normal">
                  {t(provider.probed ? 'md.probe_failed' : 'md.probe_unasked')}
                </Badge>
                <span className="max-w-40 truncate font-medium" title={provider.label ?? undefined}>
                  {provider.label ?? '—'}
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">{provider.host}</span>
                <Badge variant="outline" className="font-normal">
                  {protocolLabel(provider.protocol, lang)}
                </Badge>
                {provider.scope === 'pool' ? (
                  <Badge variant="secondary" className="font-normal">
                    {t('md.pool')}
                  </Badge>
                ) : null}
                {/* 清单答不上话、但人写了名单：这些名字仍然参与选址，页面上要说出来源。 */}
                {provider.declared > 0 ? (
                  <Badge variant="outline" className="font-normal">
                    {t('md.declared', { count: provider.declared })}
                  </Badge>
                ) : null}
                <span
                  className={`min-w-0 flex-1 truncate ${provider.probed ? 'text-destructive' : 'text-muted-foreground'}`}
                  title={provider.error ?? undefined}
                >
                  {provider.error ??
                    (provider.enabled === 0
                      ? t('md.probe_disabled')
                      : t('md.probe_skipped', { max: MAX_PROBES }))}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <Section bodyClassName="p-0">
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
          <FilterSelect
            label={t('md.filter_vendor')}
            value={filters.vendor}
            allLabel={t('md.filter_all_vendors')}
            options={facets.vendors.map((vendor) => ({ value: vendor, label: vendorLabel(vendor, lang) }))}
            onChange={(vendor) => set({ vendor })}
          />
          <FilterSelect
            label={t('md.filter_input')}
            value={filters.input}
            allLabel={t('md.filter_all_inputs')}
            options={facets.inputs.map((key) => ({ value: key, label: modalitySetLabel(key, lang) }))}
            onChange={(input) => set({ input })}
          />
          <FilterSelect
            label={t('md.filter_output')}
            value={filters.output}
            allLabel={t('md.filter_all_outputs')}
            options={facets.outputs.map((key) => ({ value: key, label: modalitySetLabel(key, lang) }))}
            onChange={(output) => set({ output })}
          />
          <FilterSelect
            label={t('md.filter_provider')}
            value={filters.provider}
            allLabel={t('md.filter_all_providers')}
            options={providers.map((provider) => ({ value: provider.id, label: provider.label ?? provider.host }))}
            onChange={(provider) => set({ provider })}
          />
          <FilterSelect
            label={t('md.filter_protocol')}
            value={filters.protocol}
            allLabel={t('md.filter_all_protocols')}
            options={PROTOCOLS.map((protocol) => ({ value: protocol, label: protocolLabel(protocol, lang) }))}
            onChange={(protocol) => set({ protocol })}
          />
          {anyFilter ? (
            <Button variant="ghost" size="sm" onClick={() => setFilters(EMPTY_CATALOG_FILTERS)}>
              {t('md.clear_filters')}
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5">
          <span className="text-[11px] text-muted-foreground tabular-nums">
            {catalog.data
              ? t('md.counts', {
                  models: visible.length,
                  vendors: catalogVendorCount(visible),
                  providers: catalogProviderCount(visible),
                  time: when(catalog.data.fetched_at),
                })
              : '—'}
          </span>
          <span className="flex items-center gap-2">
            <span className="text-[11px] text-muted-foreground">{t('md.group_by')}</span>
            <Select value={groupBy} onValueChange={(next) => setGroupBy(String(next) as CatalogGroupBy)}>
              <SelectTrigger size="sm" className="w-40 text-xs" aria-label={t('md.group_by')}>
                <SelectValue>
                  {(current: CatalogGroupBy) => t(GROUP_BY_KEYS[current])}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="vendor">{t('md.group_vendor')}</SelectItem>
                <SelectItem value="input">{t('md.group_input')}</SelectItem>
                <SelectItem value="output">{t('md.group_output')}</SelectItem>
              </SelectContent>
            </Select>
          </span>
        </div>

        {catalog.isPending ? (
          <SkeletonRows rows={10} cols={showVendor ? 5 : 4} />
        ) : noProvider ? (
          <Empty className="border-0">
            <span>
              {t('md.empty_no_provider')}{' '}
              <Link to="/providers" className="underline underline-offset-2 hover:text-foreground">
                {t('nav.providers')}
              </Link>
            </span>
          </Empty>
        ) : models.length === 0 ? (
          <Empty className="border-0">{t('md.empty_no_model')}</Empty>
        ) : visible.length === 0 ? (
          <Empty className="border-0">
            <span className="flex flex-col items-center gap-2">
              <span>{t('md.empty_filtered')}</span>
              <Button variant="outline" size="sm" onClick={() => setFilters(EMPTY_CATALOG_FILTERS)}>
                {t('md.clear_filters')}
              </Button>
            </span>
          </Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('md.col_model')}</TableHead>
                {showVendor ? <TableHead>{t('md.col_vendor')}</TableHead> : null}
                <TableHead>{t('md.col_modalities')}</TableHead>
                <TableHead>{t('md.col_official')}</TableHead>
                <TableHead className={HIDE_MD}>{t('md.col_providers')}</TableHead>
                <TableHead>{t('md.col_trust')}</TableHead>
                <TableHead className="w-8">
                  <span className="sr-only">{t('md.col_detail')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            {groups.map((group) => (
              <TableBody key={group.key}>
                <TableRow className="hover:bg-transparent">
                  <TableHead
                    scope="colgroup"
                    colSpan={columns}
                    className="h-auto border-t border-border bg-muted/40 py-1.5 text-xs font-medium text-foreground"
                  >
                    <span className="flex items-center gap-2">
                      {groupLabel(group.key, groupBy, lang)}
                      <span className="font-normal text-muted-foreground tabular-nums">
                        {t('md.group_count', { count: group.models.length })}
                      </span>
                    </span>
                  </TableHead>
                </TableRow>
                {group.models.map((model) => (
                  <ModelRow
                    key={model.id}
                    model={model}
                    serving={servingOf(model)}
                    lang={lang}
                    showVendor={showVendor}
                    onOpen={() => setDetailId(model.id)}
                  />
                ))}
              </TableBody>
            ))}
          </Table>
        )}
      </Section>

      <ModelDetailDialog
        model={detail}
        serving={detail === null ? [] : servingOf(detail)}
        lang={lang}
        onClose={() => setDetailId(null)}
      />
    </div>
  );
}

/** 组头那一句：厂商名，或一组模态（`文本 + 图片`），或「未声明」。 */
function groupLabel(key: string, groupBy: CatalogGroupBy, lang: Lang) {
  return groupBy === 'vendor' ? vendorLabel(key, lang) : modalitySetLabel(key, lang);
}

function ModelRow({
  model,
  serving,
  lang,
  showVendor,
  onOpen,
}: {
  model: CatalogModel;
  serving: CatalogProvider[];
  lang: Lang;
  showVendor: boolean;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  const official = model.official;
  const modalities = model.modalities;
  const alert = modalities !== null && !textOnly(modalities.output);
  const shown = serving.slice(0, 2);
  const rest = serving.length - shown.length;
  const servingText = serving.map((provider) => `${provider.label ?? '—'} · ${provider.host}`).join('\n');

  return (
    <TableRow
      className="cursor-pointer focus-visible:bg-muted/40 focus-visible:outline-none"
      tabIndex={0}
      aria-label={t('md.open_detail', { model: model.id })}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onOpen();
      }}
    >
      <TableCell>
        <span className="block max-w-72 truncate font-mono text-xs md:max-w-[26rem]" title={model.id}>
          {model.id}
        </span>
        {/* 窄屏的上游列藏起来了，这里补一份文字副本。 */}
        <span className="mt-0.5 block truncate text-[11px] text-muted-foreground md:hidden">
          {serving.map((provider) => provider.label ?? provider.host).join(' · ')}
        </span>
      </TableCell>
      {showVendor ? (
        <TableCell className="max-w-28 truncate text-xs" title={vendorLabel(model.vendor, lang)}>
          {vendorLabel(model.vendor, lang)}
        </TableCell>
      ) : null}
      <TableCell>
        {modalities === null ? (
          <span className="text-[11px] text-muted-foreground" title={t('md.modalities_missing_hint')}>
            {t('md.modalities_missing')}
          </span>
        ) : (
          <span
            className="flex flex-wrap items-center gap-1"
            title={[
              t('md.modalities_declared', { declared: modalities.declared, total: model.providers.length }),
              t('md.modalities_source'),
              alert ? t('md.modalities_output_warning') : null,
            ]
              .filter(Boolean)
              .join('\n')}
          >
            <ModalityChips tokens={modalities.input} lang={lang} />
            <span className="text-[11px] text-muted-foreground">→</span>
            <ModalityChips tokens={modalities.output} lang={lang} alert={alert} />
          </span>
        )}
      </TableCell>
      <TableCell>
        {official === null ? (
          <span className="text-xs text-muted-foreground">{t('md.official_missing')}</span>
        ) : (
          // 表里只放两个最常比的数（输入 / 输出），缓存价与低谷价挂在 title 里：
          // 这一列是锚点，不是账单。
          <span
            className="whitespace-nowrap font-mono text-xs tabular-nums"
            title={[
              t('md.official_hint', {
                match: official.match,
                input: perMillion(official.input),
                cached: perMillion(official.cached),
                output: perMillion(official.output),
              }),
              official.off_peak
                ? t('md.official_off_peak', {
                    input: perMillion(official.off_peak.input),
                    cached: perMillion(official.off_peak.cached),
                    output: perMillion(official.off_peak.output),
                  })
                : null,
            ]
              .filter(Boolean)
              .join('\n')}
          >
            {perMillion(official.input)} / {perMillion(official.output)}
          </span>
        )}
      </TableCell>
      <TableCell className={HIDE_MD}>
        <span className="flex flex-wrap items-center gap-1">
          {shown.map((provider) => (
            <Badge
              key={provider.id}
              variant="secondary"
              className="max-w-36 truncate font-normal"
              title={servingText}
            >
              {provider.label ?? provider.host}
            </Badge>
          ))}
          {rest > 0 ? (
            <Badge variant="outline" className="font-normal" title={servingText}>
              +{rest}
            </Badge>
          ) : null}
        </span>
      </TableCell>
      <TableCell>
        <TrustCell serving={serving} lang={lang} />
      </TableCell>
      <TableCell className="text-right">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('md.open_detail', { model: model.id })}
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
        >
          <ChevronRightIcon />
        </Button>
      </TableCell>
    </TableRow>
  );
}

/** 落点：信任清单是全票、全不在，还是混合。 */
function TrustCell({ serving, lang }: { serving: CatalogProvider[]; lang: Lang }) {
  const { t } = useI18n();
  const trusted = serving.filter((provider) => provider.trusted).length;
  if (serving.length > 0 && trusted === serving.length) {
    return <Badge variant="secondary">{trustLabel(true, lang)}</Badge>;
  }
  if (trusted === 0) return <Badge variant="outline">{trustLabel(false, lang)}</Badge>;
  return (
    <Badge
      variant="outline"
      title={t('md.trust_mixed_hint', { trusted, off: serving.length - trusted })}
    >
      {t('md.trust_mixed')}
    </Badge>
  );
}

/** 一条上游这次答了什么：给了几条、多快，或者没问 / 没问到。 */
function ProbeState({ provider }: { provider: CatalogProvider }) {
  const { t } = useI18n();
  if (provider.enabled === 0) {
    return <Badge variant="outline">{t('md.up_disabled')}</Badge>;
  }
  if (!provider.probed) {
    return <Badge variant="outline">{t('md.up_unasked')}</Badge>;
  }
  if (provider.ok !== true) {
    return (
      <span className="flex min-w-0 flex-col gap-0.5">
        <Badge variant="destructive">{t('md.up_failed')}</Badge>
        <span className="max-w-64 truncate text-[11px] text-destructive" title={provider.error ?? undefined}>
          {provider.error ?? '—'}
        </span>
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      <Badge variant="secondary">{t('md.up_listed')}</Badge>
      <span className="text-[11px] text-muted-foreground tabular-nums">
        {t('md.up_listed_detail', { count: provider.count, latency: latency(provider.latency_ms) })}
      </span>
    </span>
  );
}

function DetailTerm({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

/**
 * 一条模型的详情：这一行的事实 + 服务它的每条上游。
 *
 * 弹窗里不重新发请求：数据就是表里这份响应，上游撤销了就少一行、如实说一句，
 * 不为了「看起来完整」再问一次接口。
 */
function ModelDetailDialog({
  model,
  serving,
  lang,
  onClose,
}: {
  model: CatalogModel | null;
  serving: CatalogProvider[];
  lang: Lang;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const official = model?.official ?? null;
  const modalities = model?.modalities ?? null;

  return (
    <Dialog open={model !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="font-mono text-sm break-all">{model?.id ?? ''}</DialogTitle>
          <DialogDescription>{t('md.detail_desc')}</DialogDescription>
        </DialogHeader>
        {model === null ? null : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="secondary">{vendorLabel(model.vendor, lang)}</Badge>
              {modalities === null ? (
                <Badge variant="dashed">{t('md.modalities_missing')}</Badge>
              ) : (
                <Badge variant="outline">
                  {modalitySetLabel(inputKey(model), lang)} → {modalitySetLabel(outputKey(model), lang)}
                </Badge>
              )}
              {modalities !== null && !textOnly(modalities.output) ? (
                <Badge variant="destructive">{t('md.modalities_output_warning')}</Badge>
              ) : null}
            </div>

            <dl className="grid grid-cols-1 gap-x-6 gap-y-3 border-t border-border pt-3 sm:grid-cols-2">
              <DetailTerm label={t('md.detail_vendor')}>{vendorLabel(model.vendor, lang)}</DetailTerm>
              <DetailTerm label={t('md.detail_modalities')}>
                {modalities === null ? (
                  <span className="text-xs text-muted-foreground">{t('md.modalities_missing')}</span>
                ) : (
                  <span className="flex flex-wrap items-center gap-1">
                    <ModalityChips tokens={modalities.input} lang={lang} />
                    <span className="text-[11px] text-muted-foreground">→</span>
                    <ModalityChips tokens={modalities.output} lang={lang} alert={!textOnly(modalities.output)} />
                  </span>
                )}
              </DetailTerm>
              <DetailTerm label={t('md.detail_price')}>
                {official === null ? (
                  <span className="text-xs text-muted-foreground">{t('md.detail_price_none')}</span>
                ) : (
                  <span className="flex flex-col gap-0.5">
                    <span className="font-mono text-xs tabular-nums">
                      {perMillion(official.input)} / {perMillion(official.cached)} / {perMillion(official.output)}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {t('md.official_hint', {
                        match: official.match,
                        input: perMillion(official.input),
                        cached: perMillion(official.cached),
                        output: perMillion(official.output),
                      })}
                    </span>
                    {official.off_peak ? (
                      <span className="text-[11px] text-muted-foreground">
                        {t('md.official_off_peak', {
                          input: perMillion(official.off_peak.input),
                          cached: perMillion(official.off_peak.cached),
                          output: perMillion(official.off_peak.output),
                        })}
                      </span>
                    ) : null}
                  </span>
                )}
              </DetailTerm>
              <DetailTerm label={t('md.detail_declared')}>
                <span className="text-xs text-muted-foreground">
                  {modalities === null
                    ? t('md.modalities_missing_hint')
                    : t('md.modalities_declared', {
                        declared: modalities.declared,
                        total: model.providers.length,
                      })}
                </span>
              </DetailTerm>
              {model.owned_by || model.created !== undefined ? (
                <DetailTerm label={t('md.detail_attested')}>
                  <span className="text-xs text-muted-foreground">
                    {[
                      model.owned_by ? t('md.detail_owned_by', { owner: model.owned_by }) : null,
                      model.created === undefined ? null : t('md.detail_created', { time: when(model.created) }),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </DetailTerm>
              ) : null}
            </dl>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium">{t('md.detail_upstreams')}</span>
              {serving.length === 0 ? (
                <p className="text-[11px] text-muted-foreground">{t('md.detail_upstreams_empty')}</p>
              ) : (
                <div className="overflow-hidden rounded-lg border border-border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('md.col_providers')}</TableHead>
                        <TableHead className="hidden sm:table-cell">{t('md.up_host')}</TableHead>
                        <TableHead>{t('md.up_protocol')}</TableHead>
                        <TableHead>{t('md.up_trust')}</TableHead>
                        <TableHead>{t('md.up_scope')}</TableHead>
                        <TableHead>{t('md.up_probe')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {serving.map((provider) => (
                        <TableRow key={provider.id}>
                          <TableCell
                            className="max-w-40 truncate text-xs font-medium"
                            title={provider.label ?? undefined}
                          >
                            {provider.label ?? '—'}
                          </TableCell>
                          <TableCell className="hidden font-mono text-[11px] text-muted-foreground sm:table-cell">
                            {provider.host}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className="font-normal">
                              {protocolLabel(provider.protocol, lang)}
                            </Badge>
                          </TableCell>
                          <TableCell>
                            <Badge variant={provider.trusted ? 'secondary' : 'outline'} className="font-normal">
                              {trustLabel(provider.trusted, lang)}
                            </Badge>
                          </TableCell>
                          <TableCell>
                            <Badge variant={provider.scope === 'pool' ? 'secondary' : 'outline'} className="font-normal">
                              {provider.scope === 'pool' ? t('md.pool') : t('md.scope_mine')}
                            </Badge>
                          </TableCell>
                          <TableCell>
                            <ProbeState provider={provider} />
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
