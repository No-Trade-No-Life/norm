import { ArrowRightIcon } from 'lucide-react';
import { useMemo } from 'react';

import { Empty, Section, SkeletonRows } from './page';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import { bytes, bytesExact } from '../lib/format';
import { formatSignedNanosCompact, formatUtcShort } from '../lib/gas-dashboard';
import {
  buildReconciliationFromEpoch,
  buildReconciliationFromLive,
  formatUsdFromNanos,
  type ReconciliationChannel,
  type ReconciliationResourceId,
} from '../lib/gas-reconciliation';
import { cn } from '../lib/utils';
import type { GasEpochsResponse } from '../types';

const RES_LABEL_KEYS: Record<ReconciliationResourceId, CopyKey> = {
  worker_invocation: 'gas.rec_res_worker_inv',
  worker_cpu: 'gas.rec_res_worker_cpu',
  worker_logs: 'gas.rec_res_worker_logs',
  d1_read: 'gas.rec_res_d1_read',
  d1_write: 'gas.rec_res_d1_write',
  d1_storage: 'gas.rec_res_d1_storage',
  ae_write: 'gas.rec_res_ae_write',
  ae_read: 'gas.rec_res_ae_read',
};

const RES_NOTE_KEYS: Record<ReconciliationResourceId, CopyKey> = {
  worker_invocation: 'gas.rec_note_worker_inv',
  worker_cpu: 'gas.rec_note_worker_cpu',
  worker_logs: 'gas.rec_note_worker_logs',
  d1_read: 'gas.rec_note_d1_read',
  d1_write: 'gas.rec_note_d1_write',
  d1_storage: 'gas.rec_note_d1_storage',
  ae_write: 'gas.rec_note_ae_write',
  ae_read: 'gas.rec_note_ae_read',
};

const CHANNEL_LABEL_KEYS: Record<ReconciliationChannel, CopyKey> = {
  channel_a: 'gas.rec_ch_a',
  channel_b: 'gas.rec_ch_b',
  direct: 'gas.rec_ch_direct',
  observed: 'gas.rec_ch_observed',
};

export type ReconciliationSourceSelection = 'live' | number;

export function GasReconciliationPanel({
  data,
  isPending,
  selection,
  onSelect,
}: {
  data: GasEpochsResponse | undefined;
  isPending: boolean;
  selection: ReconciliationSourceSelection;
  onSelect: (next: ReconciliationSourceSelection) => void;
}) {
  const { t } = useI18n();
  const hasLive = Boolean(data?.live_24h);
  const epochs = data?.epochs ?? [];

  const effectiveSelection: ReconciliationSourceSelection | null = useMemo(() => {
    if (selection === 'live') {
      if (hasLive) return 'live';
      return epochs[0] ? epochs[0].epoch_id : null;
    }
    if (epochs.some((e) => e.epoch_id === selection)) return selection;
    if (hasLive) return 'live';
    return epochs[0] ? epochs[0].epoch_id : null;
  }, [selection, hasLive, epochs]);

  const view = useMemo(() => {
    if (effectiveSelection === null || !data) return null;
    if (effectiveSelection === 'live' && data.live_24h) {
      return buildReconciliationFromLive(data.live_24h, data.official_rates);
    }
    const ep = epochs.find((e) => e.epoch_id === effectiveSelection);
    return ep ? buildReconciliationFromEpoch(ep, data.official_rates) : null;
  }, [effectiveSelection, data, epochs]);

  const quickEpochs = useMemo(() => {
    const top = epochs.slice(0, 4);
    if (typeof effectiveSelection === 'number' && !top.some((e) => e.epoch_id === effectiveSelection)) {
      const picked = epochs.find((e) => e.epoch_id === effectiveSelection);
      if (picked) return [...top.slice(0, 3), picked];
    }
    return top;
  }, [epochs, effectiveSelection]);

  const switcher =
    hasLive || quickEpochs.length > 0 ? (
      <div className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-border p-0.5">
        {hasLive ? (
          <Button
            size="xs"
            variant={effectiveSelection === 'live' ? 'default' : 'ghost'}
            onClick={() => onSelect('live')}
          >
            {t('gas.rec_src_live')}
          </Button>
        ) : null}
        {quickEpochs.map((ep) => (
          <Button
            key={ep.epoch_id}
            size="xs"
            variant={effectiveSelection === ep.epoch_id ? 'default' : 'ghost'}
            onClick={() => onSelect(ep.epoch_id)}
          >
            Epoch #{ep.epoch_id}
          </Button>
        ))}
      </div>
    ) : null;

  return (
    <Section title={t('gas.rec_title')} description={t('gas.rec_desc')} actions={switcher} bodyClassName="p-4">
      {isPending ? (
        <SkeletonRows rows={8} cols={6} />
      ) : !view ? (
        <Empty className="min-h-28 border-0">{t('gas.rec_empty')}</Empty>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={view.mode === 'live_24h' ? 'default' : 'outline'}>
                {view.mode === 'live_24h' ? t('gas.rec_badge_live') : `Epoch #${view.epochId}`}
              </Badge>
              <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                {formatUtcShort(view.windowStart)} → {formatUtcShort(view.windowEnd)} UTC
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-muted-foreground">
              <span>
                {t('gas.rec_meta_inf')}: <strong className="text-foreground">{view.billedInferences.toLocaleString('en-US')}</strong>
              </span>
              <span>
                {t('gas.rec_meta_out')}:{' '}
                <strong className="text-foreground">{view.billedOutputTokens.toLocaleString('en-US')}</strong>
              </span>
              <span>
                {t('gas.rec_meta_ratio')}: <strong className="text-foreground">{view.readRatio.toFixed(2)}×</strong>
              </span>
              {view.trafficBytes !== null ? (
                <span title={bytesExact(view.trafficBytes)}>
                  {t('gas.rec_meta_traffic')}:{' '}
                  <strong className="text-foreground">{bytes(view.trafficBytes)}</strong>
                  {view.trafficMeasuredInferences && view.trafficMeasuredInferences > 0
                    ? ` (${bytes(view.trafficBytes / view.trafficMeasuredInferences)}/req)`
                    : ''}
                </span>
              ) : null}
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="px-2.5 text-xs">{t('gas.rec_col_resource')}</TableHead>
                  <TableHead className="px-2.5 text-right text-xs">{t('gas.rec_col_usage')}</TableHead>
                  <TableHead className="px-2.5 text-right text-xs">{t('gas.rec_col_price')}</TableHead>
                  <TableHead className="px-2.5 text-right text-xs">{t('gas.rec_col_cf_cost')}</TableHead>
                  <TableHead className="px-2.5 text-right text-xs">{t('gas.rec_col_norm_billed')}</TableHead>
                  <TableHead className="px-2.5 text-right text-xs">{t('gas.rec_col_delta')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {view.rows.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell className="min-w-[180px] max-w-[260px] px-2.5 align-top whitespace-normal">
                      <div className="text-xs font-medium">{t(RES_LABEL_KEYS[row.id])}</div>
                      <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                        {t(RES_NOTE_KEYS[row.id])}
                      </div>
                    </TableCell>
                    <TableCell className="px-2.5 text-right align-top font-mono text-xs tabular-nums">
                      <div className={cn(!row.observed && 'text-muted-foreground')}>{row.usageText}</div>
                      {row.usageSub ? (
                        <div className="mt-0.5 text-[10px] text-muted-foreground">{row.usageSub}</div>
                      ) : null}
                    </TableCell>
                    <TableCell className="px-2.5 text-right align-top font-mono text-xs tabular-nums">
                      <div>{row.listPriceText}</div>
                      <div className="mt-0.5 text-[10px] text-muted-foreground">
                        {row.unitNanosText} · {t('gas.rec_free_incl', { free: row.includedMonthly })}
                      </div>
                    </TableCell>
                    <TableCell className="px-2.5 text-right align-top font-mono text-xs tabular-nums">
                      {row.cfCostNanos !== null ? (
                        <>
                          <div className="font-medium">{row.cfCostNanos.toLocaleString('en-US')}</div>
                          <div className="mt-0.5 text-[10px] text-muted-foreground">
                            {formatUsdFromNanos(row.cfCostNanos)}
                          </div>
                        </>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="px-2.5 text-right align-top font-mono text-xs tabular-nums">
                      {row.normBilledNanos !== null ? (
                        <>
                          <div className="font-medium">{row.normBilledNanos.toLocaleString('en-US')}</div>
                          <div className="mt-0.5 text-[10px] text-muted-foreground">
                            {formatUsdFromNanos(row.normBilledNanos)}
                          </div>
                        </>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="px-2.5 text-right align-top">
                      <div className="flex flex-col items-end gap-1">
                        {row.deltaNanos !== null ? (
                          <span
                            className={cn(
                              'font-mono text-xs font-medium tabular-nums',
                              row.deltaNanos === 0
                                ? 'text-muted-foreground'
                                : row.deltaNanos > 0
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : 'text-amber-600 dark:text-amber-400',
                            )}
                          >
                            {formatSignedNanosCompact(row.deltaNanos)}
                          </span>
                        ) : (
                          <span className="font-mono text-xs text-muted-foreground">—</span>
                        )}
                        <Badge
                          variant={row.channel === 'observed' ? 'secondary' : 'outline'}
                          className="text-[10px] font-normal"
                        >
                          {t(CHANNEL_LABEL_KEYS[row.channel])}
                        </Badge>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                <TableRow className="border-t-2 border-border bg-muted/35 font-medium">
                  <TableCell colSpan={3} className="px-2.5 text-xs whitespace-normal">
                    <div>{t('gas.rec_total_label')}</div>
                    <div className="mt-0.5 text-[11px] font-normal text-muted-foreground">
                      {view.normTotalIsExact ? t('gas.rec_total_exact_note') : t('gas.rec_total_est_note')}
                    </div>
                  </TableCell>
                  <TableCell className="px-2.5 text-right font-mono text-xs tabular-nums">
                    <div>{view.cfTotalNanos.toLocaleString('en-US')}</div>
                    <div className="text-[10px] font-normal text-muted-foreground">
                      {formatUsdFromNanos(view.cfTotalNanos)}
                    </div>
                  </TableCell>
                  <TableCell className="px-2.5 text-right font-mono text-xs tabular-nums">
                    <div>{view.normTotalBilledNanos.toLocaleString('en-US')}</div>
                    <div className="text-[10px] font-normal text-muted-foreground">
                      {formatUsdFromNanos(view.normTotalBilledNanos)}
                    </div>
                  </TableCell>
                  <TableCell className="px-2.5 text-right font-mono text-xs tabular-nums">
                    <div
                      className={cn(
                        view.netDeltaNanos >= 0
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-400',
                      )}
                    >
                      {formatSignedNanosCompact(view.netDeltaNanos)}
                    </div>
                    {view.coveragePct !== null ? (
                      <div className="text-[10px] font-normal text-muted-foreground">
                        {t('gas.rec_coverage', { pct: view.coveragePct.toFixed(1) })}
                      </div>
                    ) : null}
                  </TableCell>
                </TableRow>
                {view.overdraft.deficitNanos !== null ? (
                  <TableRow className="bg-muted/15 text-xs">
                    <TableCell colSpan={3} className="px-2.5 whitespace-normal">
                      <div className="font-medium">{t('gas.rec_overdraft_label')}</div>
                      <div className="mt-0.5 text-[11px] text-muted-foreground">
                        {t('gas.rec_overdraft_note', {
                          deficit: formatUsdFromNanos(view.overdraft.deficitNanos),
                        })}
                      </div>
                    </TableCell>
                    <TableCell className="px-2.5 text-right font-mono text-xs tabular-nums">
                      <div>
                        {view.overdraft.deltaNanos !== null
                          ? formatSignedNanosCompact(view.overdraft.deltaNanos)
                          : '—'}
                      </div>
                      <div className="text-[10px] text-muted-foreground">
                        {view.overdraft.deltaNanos !== null
                          ? formatUsdFromNanos(view.overdraft.deltaNanos)
                          : t('gas.rec_overdraft_baseline')}
                      </div>
                    </TableCell>
                    <TableCell className="px-2.5 text-right font-mono text-xs tabular-nums">
                      <div className="font-medium">{view.overdraft.cashGasTotalNanos.toLocaleString('en-US')}</div>
                      <div className="text-[10px] text-muted-foreground">
                        {formatUsdFromNanos(view.overdraft.cashGasTotalNanos)}
                      </div>
                    </TableCell>
                    <TableCell className="px-2.5 text-right">
                      <Badge variant={view.overdraft.clamped ? 'destructive' : 'outline'} className="text-[10px] font-normal">
                        {view.overdraft.clamped ? t('gas.rec_overdraft_clamped') : t('gas.rec_ch_b')}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
          </div>

          <div className="grid gap-2.5 md:grid-cols-4">
            <StepCard
              step="01"
              title={t('gas.rec_step1_title')}
              metric={`${view.billedInferences.toLocaleString('en-US')} / ${(view.billedInferences + view.nonBilledInvocations).toLocaleString('en-US')} req`}
              body={t('gas.rec_step1_body')}
            />
            <StepCard
              step="02"
              title={t('gas.rec_step2_title')}
              metric={formatUsdFromNanos(view.cfTotalNanos)}
              body={t('gas.rec_step2_body', { nanos: view.cfTotalNanos.toLocaleString('en-US') })}
            />
            <StepCard
              step="03"
              title={t('gas.rec_step3_title')}
              metric={`A: ${formatSignedNanosCompact(view.channelA.deltaNanos)} · B: ${formatSignedNanosCompact(
                view.channelB.billedReadSubsidyNanos -
                  (view.channelB.accountableReadCostNanos ?? view.channelB.actualReadCostNanos),
              )}`}
              body={
                view.channelB.clamped
                  ? t('gas.rec_step3_body_clamped')
                  : t('gas.rec_step3_body')
              }
            />
            <StepCard
              step="04"
              title={t('gas.rec_step4_title')}
              metric={
                view.channelA.nextMultBps !== null && (view.channelB.nextReadSubsidyBps !== null || view.channelB.nextReadSubsidyNanos !== null)
                  ? `${(view.channelA.nextMultBps / 100).toFixed(2)}% / ${
                      view.channelB.nextReadSubsidyBps !== null
                        ? `+${(view.channelB.nextReadSubsidyBps / 100).toFixed(2)}%`
                        : `+${view.channelB.nextReadSubsidyNanos} nUSD`
                    }`
                  : t('gas.rec_step4_pending')
              }
              body={t('gas.rec_step4_body')}
              last
            />
          </div>
        </div>
      )}
    </Section>
  );
}

function StepCard({
  step,
  title,
  metric,
  body,
  last = false,
}: {
  step: string;
  title: string;
  metric: string;
  body: string;
  last?: boolean;
}) {
  return (
    <div className="relative flex flex-col gap-1.5 rounded-lg border border-border bg-muted/15 p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[10px] font-semibold tracking-wider text-muted-foreground">STEP {step}</span>
        {!last ? <ArrowRightIcon className="hidden size-3.5 text-muted-foreground/60 md:block" /> : null}
      </div>
      <div className="text-xs font-semibold">{title}</div>
      <div className="font-mono text-xs font-medium tabular-nums text-foreground">{metric}</div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">{body}</p>
    </div>
  );
}
