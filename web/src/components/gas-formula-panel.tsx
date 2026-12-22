import { LockIcon, SlidersHorizontalIcon } from 'lucide-react';
import { useMemo, useState } from 'react';

import { Section, SkeletonRows } from './page';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import {
  OUTPUT_TOKEN_PRESETS,
  STATIC_NON_CONTROLLED_GAS,
  estimateInferenceGas,
  formatBpsAsMult,
  formatBpsAsPct,
  formatSignedNanosCompact,
  type ActiveRatesView,
  type BaselineRates,
} from '../lib/gas-dashboard';
import { formatUsdFromNanos } from '../lib/gas-reconciliation';
import { cn } from '../lib/utils';
import type { GasEpochsResponse } from '../types';

type FixedParamItem = {
  code: string;
  rateKey: CopyKey;
  noteKey: CopyKey;
};

const FIXED_PARAMS: FixedParamItem[] = [
  { code: 'worker_invocation', rateKey: 'gas.formula_fix_inv_rate', noteKey: 'gas.formula_fix_inv_note' },
  { code: 'log_event', rateKey: 'gas.formula_fix_log_rate', noteKey: 'gas.formula_fix_log_note' },
  { code: 'd1_row_read', rateKey: 'gas.formula_fix_d1r_rate', noteKey: 'gas.formula_fix_d1r_note' },
  { code: 'd1_row_write', rateKey: 'gas.formula_fix_d1w_rate', noteKey: 'gas.formula_fix_d1w_note' },
  { code: 'ae_write', rateKey: 'gas.formula_fix_ae_rate', noteKey: 'gas.formula_fix_ae_note' },
  { code: 'GAS_MARGIN_BPS', rateKey: 'gas.formula_fix_margin_rate', noteKey: 'gas.formula_fix_margin_note' },
];

export function GasFormulaPanel({
  data,
  isPending,
  baseline,
  active,
}: {
  data: GasEpochsResponse | undefined;
  isPending: boolean;
  baseline: BaselineRates;
  active: ActiveRatesView;
}) {
  const { t } = useI18n();
  const [outputTokens, setOutputTokens] = useState<number>(256);
  const [stream, setStream] = useState<boolean>(true);
  const [bridged, setBridged] = useState<boolean>(false);
  const [publicPool, setPublicPool] = useState<boolean>(false);

  const est = useMemo(
    () => estimateInferenceGas(baseline, active, { outputTokens, stream, bridged, publicPool }),
    [baseline, active, outputTokens, stream, bridged, publicPool],
  );

  const cpuCurPct = (active.cpu_multiplier_bps / 100).toFixed(2);
  const cpuMinPct = Math.round((data?.params.cpu.min_multiplier_bps ?? 3_500) / 100);
  const cpuMaxPct = Math.round((data?.params.cpu.max_multiplier_bps ?? 25_000) / 100);
  const cpuStepPct = Math.round((Math.exp(data?.params.cpu.max_step_log ?? 0.15) - 1) * 100);
  const readMaxPct = Math.round((data?.params.read_subsidy.max_bps ?? 5_000) / 100);
  const readStepPct = Math.round((data?.params.read_subsidy.max_step_bps ?? 300) / 100);
  const readCurPct = formatBpsAsPct(active.read_subsidy_bps);
  const readCurMult = formatBpsAsMult(active.read_subsidy_bps);
  const ratioClamp = ((data?.params.read_subsidy.max_accountable_read_ratio_bps ?? 30_000) / 10_000).toFixed(1);

  const fixedBaseTotal = STATIC_NON_CONTROLLED_GAS.entry_fixed + STATIC_NON_CONTROLLED_GAS.settle_fixed;

  const cpuBreakdownParts = [
    `${est.cpuBase}`,
    ...(est.outputKb > 0 ? [`${active.cpu_per_kb}×${est.outputKb}`] : []),
    ...(est.cpuBridge > 0 ? [`${est.cpuBridge}`] : []),
    ...(est.cpuStream > 0 ? [`${est.cpuStream}`] : []),
  ].join(' + ');

  return (
    <Section title={t('gas.formula_title')} description={t('gas.formula_desc')} bodyClassName="p-4">
      {isPending ? (
        <SkeletonRows rows={6} cols={2} />
      ) : (
        <div className="flex flex-col gap-4">
          {/* 总计费公式横幅 */}
          <div className="rounded-lg border border-border bg-muted/20 p-3.5">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold">{t('gas.formula_eq_heading')}</span>
              <Badge variant="outline" className="font-mono text-[10px] font-normal">
                {t('gas.formula_scope_badge')}
              </Badge>
            </div>

            <div className="flex flex-wrap items-stretch gap-2 font-mono text-xs tabular-nums">
              <div className="flex items-center font-semibold text-foreground">Gas = (</div>

              <div className="min-w-0 max-w-full flex flex-col justify-center rounded-md border border-border bg-background px-2.5 py-1.5">
                <div className="flex items-center gap-1.5 text-[10px] font-sans text-muted-foreground">
                  <LockIcon className="size-3 shrink-0" />
                  <span>{t('gas.formula_part_fixed')}</span>
                </div>
                <div className="mt-0.5 break-words text-[11px] text-foreground">
                  300 + 10 + (5 + rows_read)×1 + rows_written×1,000 + 250
                </div>
              </div>

              <div className="flex items-center font-semibold text-muted-foreground">+</div>

              <div className="min-w-0 max-w-full flex flex-col justify-center rounded-md border border-foreground/30 bg-background px-2.5 py-1.5">
                <div className="flex items-center gap-1.5 text-[10px] font-sans text-foreground">
                  <SlidersHorizontalIcon className="size-3 shrink-0" />
                  <span>{t('gas.formula_part_knob1', { mult: cpuCurPct })}</span>
                </div>
                <div className="mt-0.5 break-words text-[11px] text-foreground">
                  {active.cpu_base} + {active.cpu_per_kb}×⌈out_KB⌉ + {active.cpu_bridge}·bridge + {active.cpu_stream}·stream
                </div>
              </div>

              <div className="flex items-center font-semibold text-foreground">) ×</div>

              <div className="min-w-0 max-w-full flex flex-col justify-center rounded-md border border-foreground/30 bg-background px-2.5 py-1.5">
                <div className="flex items-center gap-1.5 text-[10px] font-sans text-foreground">
                  <SlidersHorizontalIcon className="size-3 shrink-0" />
                  <span>{t('gas.formula_part_knob2')}</span>
                </div>
                <div className="mt-0.5 break-words text-[11px] text-foreground">
                  {readCurMult} ({readCurPct})
                </div>
              </div>
            </div>

            <p className="mt-2.5 text-[11px] leading-relaxed text-muted-foreground">{t('gas.formula_eq_footnote')}</p>
          </div>

          {/* 左右双栏：固定项 vs 仅 2 个自动调价旋钮 */}
          <div className="grid gap-4 lg:grid-cols-2">
            {/* 左：固定项 */}
            <div className="flex flex-col rounded-lg border border-border p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <LockIcon className="size-3.5 text-muted-foreground" />
                  <span>{t('gas.formula_fixed_title')}</span>
                </div>
                <Badge variant="secondary" className="text-[10px] font-normal">
                  {t('gas.formula_fixed_badge')}
                </Badge>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{t('gas.formula_fixed_desc')}</p>

              <div className="mt-3 divide-y divide-border/70 border-y border-border/70">
                {FIXED_PARAMS.map((item) => (
                  <div key={item.code} className="flex items-start justify-between gap-3 py-2">
                    <div className="min-w-0">
                      <div className="font-mono text-xs font-medium text-foreground">{item.code}</div>
                      <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{t(item.noteKey)}</div>
                    </div>
                    <div className="shrink-0 text-right font-mono text-xs font-medium tabular-nums text-foreground">
                      {t(item.rateKey)}
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                <span>{t('gas.formula_fixed_floor_label')}</span>
                <span className="font-mono font-medium tabular-nums text-foreground">
                  {fixedBaseTotal.toLocaleString('en-US')} nUSD ({formatUsdFromNanos(fixedBaseTotal)})
                </span>
              </div>
            </div>

            {/* 右：自动调价的 2 个独立旋钮 */}
            <div className="flex flex-col gap-3 rounded-lg border border-border p-3.5">
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <SlidersHorizontalIcon className="size-3.5 text-foreground" />
                    <span>{t('gas.formula_auto_title')}</span>
                  </div>
                  <Badge variant="default" className="text-[10px] font-normal">
                    {t('gas.formula_auto_badge')}
                  </Badge>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{t('gas.formula_auto_desc')}</p>
              </div>

              {/* 旋钮 1：通道 A */}
              <div className="rounded-lg border border-border bg-muted/15 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Badge variant="outline" className="font-mono text-[10px]">
                      KNOB 1
                    </Badge>
                    <span className="font-mono text-xs font-semibold">cpu_multiplier_bps</span>
                  </div>
                  <span className="font-mono text-xs font-semibold tabular-nums text-foreground">{cpuCurPct}%</span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                  {t('gas.formula_knob1_desc', { min: cpuMinPct, max: cpuMaxPct, step: cpuStepPct })}
                </p>
                <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <DerivedRateTile
                    code="cpu_base"
                    base={baseline.cpu_base}
                    cur={active.cpu_base}
                    note={t('gas.formula_cpu_base_note')}
                  />
                  <DerivedRateTile
                    code="cpu_per_kb"
                    base={baseline.cpu_per_kb}
                    cur={active.cpu_per_kb}
                    note={t('gas.formula_cpu_kb_note')}
                  />
                  <DerivedRateTile
                    code="cpu_bridge"
                    base={baseline.cpu_bridge}
                    cur={active.cpu_bridge}
                    note={t('gas.formula_cpu_bridge_note')}
                  />
                  <DerivedRateTile
                    code="cpu_stream"
                    base={baseline.cpu_stream}
                    cur={active.cpu_stream}
                    note={t('gas.formula_cpu_stream_note')}
                  />
                </div>
              </div>

              {/* 旋钮 2：通道 B */}
              <div className="rounded-lg border border-border bg-muted/15 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Badge variant="outline" className="font-mono text-[10px]">
                      KNOB 2
                    </Badge>
                    <span className="font-mono text-xs font-semibold">read_subsidy_bps</span>
                  </div>
                  <span className="font-mono text-xs font-semibold tabular-nums text-foreground">
                    {readCurMult} ({readCurPct})
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                  {t('gas.formula_knob2_desc', { max: readMaxPct, step: readStepPct, ratio: ratioClamp })}
                </p>
              </div>
            </div>
          </div>

          {/* 单次推理实时试算条 */}
          <div className="rounded-lg border border-border bg-muted/15 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold">{t('gas.formula_sim_title')}</div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">{t('gas.formula_sim_desc')}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-border bg-background p-0.5">
                  {OUTPUT_TOKEN_PRESETS.map((tok) => (
                    <Button
                      key={tok}
                      size="xs"
                      variant={outputTokens === tok ? 'default' : 'ghost'}
                      onClick={() => setOutputTokens(tok)}
                    >
                      {tok === 0 ? t('gas.formula_sim_tok0') : `${tok.toLocaleString('en-US')} tok`}
                    </Button>
                  ))}
                </div>

                <div className="inline-flex flex-wrap items-center gap-1">
                  <Button
                    size="xs"
                    variant={stream ? 'default' : 'outline'}
                    onClick={() => setStream((v) => !v)}
                  >
                    {t('gas.formula_sim_stream')}
                  </Button>
                  <Button
                    size="xs"
                    variant={bridged ? 'default' : 'outline'}
                    onClick={() => setBridged((v) => !v)}
                  >
                    {t('gas.formula_sim_bridge')}
                  </Button>
                  <Button
                    size="xs"
                    variant={publicPool ? 'default' : 'outline'}
                    onClick={() => setPublicPool((v) => !v)}
                  >
                    {t('gas.formula_sim_pool')}
                  </Button>
                </div>
              </div>
            </div>

            <div className="mt-3 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              <SimTile
                label={t('gas.formula_sim_fixed')}
                value={`${est.fixedTotal.toLocaleString('en-US')} nUSD`}
                sub={t('gas.formula_sim_fixed_sub', {
                  pct: est.fixedSharePct.toFixed(1),
                  writes: est.d1WriteRows,
                })}
              />
              <SimTile
                label={t('gas.formula_sim_knob1')}
                value={`${est.cpuTotal.toLocaleString('en-US')} nUSD`}
                delta={est.cpuDeltaVsBaseline}
                sub={cpuBreakdownParts}
              />
              <SimTile
                label={t('gas.formula_sim_knob2')}
                value={`+${est.readSubsidy.toLocaleString('en-US')} nUSD`}
                delta={est.readSubsidy - est.baselineReadSubsidy}
                sub={t('gas.formula_sim_knob2_sub', {
                  pct: (est.readSubsidyBps / 100).toFixed(2),
                  direct: est.directGasTotal.toLocaleString('en-US'),
                })}
              />
              <SimTile
                label={t('gas.formula_sim_total')}
                value={`${est.totalNanos.toLocaleString('en-US')} nUSD`}
                delta={est.deltaVsBaseline}
                highlight
                sub={`${formatUsdFromNanos(est.totalNanos)} · ${t('gas.formula_sim_auto_share', {
                  pct: est.autoSharePct.toFixed(1),
                })}`}
              />
            </div>
          </div>
        </div>
      )}
    </Section>
  );
}

function DerivedRateTile({
  code,
  base,
  cur,
  note,
}: {
  code: string;
  base: number;
  cur: number;
  note: string;
}) {
  const delta = cur - base;
  return (
    <div className="rounded-md border border-border/80 bg-background px-2.5 py-2">
      <div className="flex items-center justify-between gap-1 font-mono text-[11px]">
        <span className="font-medium text-foreground">{code}</span>
        <span className="tabular-nums">
          <span className="text-muted-foreground">{base}</span>
          <span className="mx-1 text-muted-foreground">→</span>
          <span
            className={cn(
              'font-semibold',
              delta === 0
                ? 'text-foreground'
                : delta < 0
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400',
            )}
          >
            {cur}
          </span>
        </span>
      </div>
      <div className="mt-0.5 text-[10px] leading-snug text-muted-foreground">{note}</div>
    </div>
  );
}

function SimTile({
  label,
  value,
  sub,
  delta,
  highlight = false,
}: {
  label: string;
  value: string;
  sub: string;
  delta?: number;
  highlight?: boolean;
}) {
  return (
    <div
      className={cn(
        'flex flex-col gap-1 rounded-md border px-3 py-2.5',
        highlight ? 'border-foreground/35 bg-background' : 'border-border/80 bg-background/80',
      )}
    >
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span>{label}</span>
        {delta !== undefined && delta !== 0 ? (
          <span
            className={cn(
              'font-mono text-[10px] font-medium tabular-nums',
              delta < 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400',
            )}
          >
            {formatSignedNanosCompact(delta)}
          </span>
        ) : null}
      </div>
      <div className="font-mono text-sm font-semibold tabular-nums text-foreground">{value}</div>
      <div className="font-mono text-[10px] leading-snug text-muted-foreground">{sub}</div>
    </div>
  );
}
