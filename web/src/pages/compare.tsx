import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  InfoIcon,
  SlidersHorizontalIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { Button, buttonVariants } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import { Switch } from '../components/ui/switch';
import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import {
  BENCHMARK_RATES,
  COMPARE_PRESETS,
  computeTcoComparison,
  deriveLiveBenchmark,
  formatCompareUsd,
  formatMultiple,
  type ComparePresetId,
  type TcoOptionId,
} from '../lib/compare-benchmark';
import { bytes } from '../lib/format';
import { cn } from '../lib/utils';
import { useGasEpochs, usePublicStats } from '../queries';
import { COMPARE_ROWS, Footer, LandingNav, type LandingNavItem } from './landing';

const COMPARE_NAV: LandingNavItem[] = [
  { id: 'telemetry', labelKey: 'cmp.nav_telemetry' },
  { id: 'calculator', labelKey: 'cmp.nav_calc' },
  { id: 'pillars', labelKey: 'cmp.nav_pillars' },
  { id: 'matrix', labelKey: 'cmp.nav_matrix' },
  { id: 'boundaries', labelKey: 'cmp.nav_limits' },
];

const PRESET_LABEL_KEYS: Record<ComparePresetId, CopyKey> = {
  solo: 'cmp.preset_solo',
  heavy_agent: 'cmp.preset_heavy_agent',
  team: 'cmp.preset_team',
  scale: 'cmp.preset_scale',
};

const OPTION_META: Record<TcoOptionId, { nameKey: CopyKey; noteKey: CopyKey }> = {
  norm: { nameKey: 'cmp.opt_norm_name', noteKey: 'cmp.opt_norm_note' },
  budget_vps: { nameKey: 'cmp.opt_budget_vps_name', noteKey: 'cmp.opt_budget_vps_note' },
  aws_min: { nameKey: 'cmp.opt_aws_min_name', noteKey: 'cmp.opt_aws_min_note' },
  aws_apac: { nameKey: 'cmp.opt_aws_apac_name', noteKey: 'cmp.opt_aws_apac_note' },
  prod_ha: { nameKey: 'cmp.opt_prod_ha_name', noteKey: 'cmp.opt_prod_ha_note' },
};

function formatCompactCalls(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000).toLocaleString('en-US')}k`;
  return Math.round(value).toLocaleString('en-US');
}

function Section({
  children,
  className,
  id,
}: {
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={cn('scroll-mt-24 border-b border-border', className)}>
      <div className="mx-auto w-full max-w-7xl px-6 py-16 sm:px-8 lg:px-10 lg:py-24">{children}</div>
    </section>
  );
}

function SectionHead({
  kickerKey,
  titleKey,
  leadKey,
}: {
  kickerKey: CopyKey;
  titleKey: CopyKey;
  leadKey?: CopyKey;
}) {
  const { t } = useI18n();
  return (
    <div>
      <p className="mono text-[12px] tracking-[0.24em] text-muted-foreground uppercase">{t(kickerKey)}</p>
      <h2 className="mt-4 max-w-4xl text-[clamp(1.8rem,3.3vw,2.85rem)] leading-[1.1] font-semibold tracking-[-0.035em] [word-break:keep-all]">
        {t(titleKey)}
      </h2>
      {leadKey ? (
        <p className="mt-4 max-w-3xl text-[16px] leading-[1.75] text-muted-foreground lg:text-[17px]">
          {t(leadKey)}
        </p>
      ) : null}
    </div>
  );
}

/**
 * 公开免登录的「为什么自建也打不赢 Norm」实证对比页（/#/compare）。
 *
 * 与首页一样独立于控制台外壳：零登录摩擦，所有实测数据直接拉取公开只读接口
 * `/api/v1/stats` 与 `/api/v1/gas/epochs`，并提供实时交互式 TCO 计算器。
 */
export function ComparePage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const stats = usePublicStats();
  const gasEpochs = useGasEpochs(1);

  const live = useMemo(
    () => deriveLiveBenchmark(stats.data, gasEpochs.data),
    [stats.data, gasEpochs.data],
  );

  const [activePreset, setActivePreset] = useState<ComparePresetId | null>('heavy_agent');
  const [monthlyCallsInput, setMonthlyCallsInput] = useState('50000');
  const [egressMbInput, setEgressMbInput] = useState('2.2');
  const [egressTouched, setEgressTouched] = useState(false);
  const [opsHoursInput, setOpsHoursInput] = useState('1');
  const [opsRateInput, setOpsRateInput] = useState(String(BENCHMARK_RATES.defaultOpsHourlyUsd));
  const [includeOps, setIncludeOps] = useState(true);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    if (!egressTouched && live.hasLive24h) {
      setEgressMbInput(String(Number(live.effectiveEgressMbPerCall.toFixed(2))));
    }
  }, [egressTouched, live.hasLive24h, live.effectiveEgressMbPerCall]);

  const applyPreset = (id: ComparePresetId) => {
    const preset = COMPARE_PRESETS.find((item) => item.id === id);
    if (!preset) return;
    setActivePreset(id);
    setMonthlyCallsInput(String(preset.monthlyCalls));
    setEgressTouched(id === 'solo');
    setEgressMbInput(
      String(
        id === 'solo'
          ? preset.egressMbPerCall
          : Number(live.effectiveEgressMbPerCall.toFixed(2)),
      ),
    );
    setOpsHoursInput(String(preset.opsHoursPerMonth));
  };

  const tco = useMemo(
    () =>
      computeTcoComparison(
        {
          monthlyCalls: Number(monthlyCallsInput),
          egressMbPerCall: Number(egressMbInput),
          opsHoursPerMonth: Number(opsHoursInput),
          opsHourlyUsd: Number(opsRateInput),
          includeOps,
        },
        live,
      ),
    [monthlyCallsInput, egressMbInput, opsHoursInput, opsRateInput, includeOps, live],
  );

  const maxTotalUsd = Math.max(...tco.options.map((item) => item.totalMonthlyUsd), 1);
  const live24h = live.live24h;

  // 1 TB 等效出站所需的近似请求数与 Norm 总 Gas
  const callsPerTb = Math.round(1_000_000 / Math.max(live.effectiveEgressMbPerCall, 0.1));
  const normCostPerTbUsd = (callsPerTb * live.effectiveGasPerCallNanos) / 1_000_000_000;

  return (
    <div className="lp min-h-svh bg-background text-foreground">
      <LandingNav navItems={COMPARE_NAV} />

      <main>
        {/* ─────────── Hero ─────────── */}
        <section className="relative overflow-hidden border-b border-border">
          <div aria-hidden="true" className="lp-grid pointer-events-none absolute inset-0" />
          <div className="relative mx-auto w-full max-w-7xl px-6 pt-12 pb-16 sm:px-8 lg:px-10 lg:pt-16 lg:pb-24">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-[14px] text-muted-foreground transition-colors hover:text-foreground"
            >
              <ArrowLeftIcon className="size-3.5" />
              {t('cmp.nav_back')}
            </Link>

            <div className="mt-8 grid items-end gap-10 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,0.75fr)]">
              <div>
                <p className="mono text-[12px] tracking-[0.24em] text-muted-foreground uppercase">
                  {t('cmp.eyebrow')}
                </p>
                <h1 className="mt-5 text-[clamp(2.4rem,5.2vw,4.2rem)] leading-[1.04] font-semibold tracking-[-0.04em] [word-break:keep-all]">
                  {t('cmp.hero_title')}
                </h1>
                <p className="mt-6 max-w-2xl text-[17px] leading-[1.75] text-muted-foreground lg:text-[18px]">
                  {t('cmp.hero_lead')}
                </p>
                <div className="mt-8 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => navigate('/providers')}
                    className={cn(buttonVariants({ size: 'lg' }), 'h-12 rounded-xl px-6 text-[15px]')}
                  >
                    {t('cmp.hero_cta_try')}
                    <ArrowRightIcon className="size-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => navigate('/gas')}
                    className={cn(
                      buttonVariants({ variant: 'outline', size: 'lg' }),
                      'h-12 rounded-xl px-5 text-[15px]',
                    )}
                  >
                    {t('cmp.hero_cta_gas')}
                    <ArrowUpRightIcon className="size-4" />
                  </button>
                  <a
                    href="/compare/"
                    className="inline-flex items-center gap-1 px-2 text-[14px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                  >
                    {t('cmp.hero_cta_static')}
                    <ArrowUpRightIcon className="size-3.5" />
                  </a>
                </div>
              </div>

              {/* 右侧实时 24h 快报卡 */}
              <div className="rounded-3xl border border-border bg-card p-6 lg:p-7">
                <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
                  <span className="inline-flex items-center gap-2 mono text-[11px] tracking-[0.2em] text-muted-foreground uppercase">
                    <span className="relative flex size-2">
                      <span className="absolute inline-flex size-2 animate-ping rounded-full bg-foreground/40" />
                      <span className="relative inline-flex size-2 rounded-full bg-foreground" />
                    </span>
                    {t('cmp.hero_summary_kicker')}
                  </span>
                  <span className="mono text-[11px] text-muted-foreground">/api/v1/gas/epochs</span>
                </div>
                <p className="mt-4 text-[15px] leading-[1.8] text-foreground/90">
                  {live24h
                    ? t('cmp.hero_summary_line', {
                        calls: live24h.inferences.toLocaleString('en-US'),
                        traffic: bytes(live24h.totalTrafficBytes),
                        egress: bytes(live24h.egressBytes),
                        norm: formatCompareUsd(live24h.billedGas24hUsd),
                        awsUs: formatCompareUsd(live24h.awsUsEastEgress24hUsd),
                        awsApac: formatCompareUsd(live24h.awsApacEgress24hUsd),
                        multUs: formatMultiple(live24h.awsUsEastMultiple),
                        multApac: formatMultiple(live24h.awsApacMultiple),
                      })
                    : t('cmp.hero_summary_loading')}
                </p>
                <div className="mt-5 grid grid-cols-2 gap-4 border-t border-border pt-4">
                  <div>
                    <div className="mono text-[11px] text-muted-foreground uppercase">Norm / 1M calls</div>
                    <div className="mt-1 font-mono text-2xl font-semibold tracking-tight tabular-nums">
                      {formatCompareUsd(live.effectiveGasPerMillionUsd)}
                    </div>
                  </div>
                  <div className="border-l border-border pl-4">
                    <div className="mono text-[11px] text-muted-foreground uppercase">AWS egress vs Norm</div>
                    <div className="mt-1 font-mono text-2xl font-semibold tracking-tight tabular-nums">
                      {live24h
                        ? `${formatMultiple(live24h.awsUsEastMultiple)}–${formatMultiple(live24h.awsApacMultiple)}`
                        : '34×–45×'}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* ─────────── 01 · 实时生产账本 ─────────── */}
        <Section id="telemetry" className="bg-muted/20">
          <SectionHead
            kickerKey="cmp.live_kicker"
            titleKey="cmp.live_title"
            leadKey="cmp.live_lead"
          />

          <dl className="mt-10 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex flex-col rounded-2xl border border-border bg-card p-6">
              <dt className="text-[13px] font-medium text-muted-foreground">{t('cmp.live_card1_title')}</dt>
              <dd className="mt-3 font-mono text-[clamp(1.7rem,2.6vw,2.25rem)] leading-none font-semibold tracking-tight tabular-nums">
                {live.lifetimeGasUsd !== null && live.gasShareOfTokenPct !== null
                  ? `${formatCompareUsd(live.lifetimeGasUsd)} (${live.gasShareOfTokenPct.toFixed(3)}%)`
                  : '—'}
              </dd>
              <p className="mt-3 text-[13.5px] leading-relaxed text-muted-foreground">
                {live.lifetimeRequests !== null &&
                live.lifetimeTokenUsd !== null &&
                live.vsFivePercentMultiple !== null
                  ? t('cmp.live_card1_sub', {
                      requests: live.lifetimeRequests.toLocaleString('en-US'),
                      token: formatCompareUsd(live.lifetimeTokenUsd),
                      ratio: formatMultiple(live.vsFivePercentMultiple),
                    })
                  : t('ld.cmp_m1_sub_fallback')}
              </p>
              <span className="mono mt-auto pt-4 text-[11px] text-muted-foreground/80">
                {t('cmp.live_source_tag')}: GET /api/v1/stats
              </span>
            </div>

            <div className="flex flex-col rounded-2xl border border-border bg-card p-6">
              <dt className="text-[13px] font-medium text-muted-foreground">{t('cmp.live_card2_title')}</dt>
              <dd className="mt-3 font-mono text-[clamp(1.7rem,2.6vw,2.25rem)] leading-none font-semibold tracking-tight tabular-nums">
                {formatCompareUsd(live.effectiveGasPerMillionUsd)}
                <span className="ml-1 text-[14px] font-normal text-muted-foreground">/ 1M</span>
              </dd>
              <p className="mt-3 text-[13.5px] leading-relaxed text-muted-foreground">
                {live24h
                  ? t('cmp.live_card2_sub', {
                      perCall: Math.round(live24h.gasPerCallNanos).toLocaleString('en-US'),
                      actual: formatCompareUsd(live24h.actualCfCost24hUsd),
                      billed: formatCompareUsd(live24h.billedGas24hUsd),
                    })
                  : t('ld.cmp_m1_sub_fallback')}
              </p>
              <span className="mono mt-auto pt-4 text-[11px] text-muted-foreground/80">
                {t('cmp.live_source_tag')}: GET /api/v1/gas/epochs
              </span>
            </div>

            <div className="flex flex-col rounded-2xl border border-border bg-card p-6">
              <dt className="text-[13px] font-medium text-muted-foreground">{t('cmp.live_card3_title')}</dt>
              <dd className="mt-3 font-mono text-[clamp(1.7rem,2.6vw,2.25rem)] leading-none font-semibold tracking-tight tabular-nums">
                {live24h ? bytes(live24h.egressBytes) : '—'}
              </dd>
              <p className="mt-3 text-[13.5px] leading-relaxed text-muted-foreground">
                {live24h
                  ? t('cmp.live_card3_sub', {
                      traffic: bytes(live24h.totalTrafficBytes),
                      perCallMb: live24h.egressMbPerCall.toFixed(2),
                      awsUs: formatCompareUsd(live24h.awsUsEastEgress24hUsd),
                      awsApac: formatCompareUsd(live24h.awsApacEgress24hUsd),
                    })
                  : t('ld.cmp_m2_sub_fallback')}
              </p>
              <span className="mono mt-auto pt-4 text-[11px] text-muted-foreground/80">
                {t('cmp.live_source_tag')}: AE traffic_bytes / 2
              </span>
            </div>

            <div className="flex flex-col rounded-2xl border border-border bg-card p-6">
              <dt className="text-[13px] font-medium text-muted-foreground">{t('cmp.live_card4_title')}</dt>
              <dd className="mt-3 font-mono text-[clamp(1.7rem,2.6vw,2.25rem)] leading-none font-semibold tracking-tight tabular-nums">
                {Math.round(live.effectiveCpuMsPerCall)} ms
              </dd>
              <p className="mt-3 text-[13.5px] leading-relaxed text-muted-foreground">
                {live24h
                  ? t('cmp.live_card4_sub', {
                      stream: live24h.streamInferences.toLocaleString('en-US'),
                      tokens: `${(live24h.outputTokens / 1_000_000).toFixed(2)}M`,
                    })
                  : t('ld.cmp_m3_sub')}
              </p>
              <span className="mono mt-auto pt-4 text-[11px] text-muted-foreground/80">
                {t('cmp.live_source_tag')}: cf_cpu_us / calls
              </span>
            </div>
          </dl>
        </Section>

        {/* ─────────── 02 · 交互式 TCO 计算器 ─────────── */}
        <Section id="calculator">
          <SectionHead
            kickerKey="cmp.calc_kicker"
            titleKey="cmp.calc_title"
            leadKey="cmp.calc_lead"
          />

          <div className="mt-10 grid gap-8 lg:grid-cols-[minmax(0,0.42fr)_minmax(0,0.58fr)]">
            {/* 左：控制面板（严格使用 shadcn 组件） */}
            <div className="flex flex-col gap-6 rounded-3xl border border-border bg-card p-6 lg:p-7">
              <div>
                <div className="flex items-center gap-2 text-[13px] font-medium text-muted-foreground">
                  <SlidersHorizontalIcon className="size-4" />
                  <span>{t('cmp.preset_label')}</span>
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  {COMPARE_PRESETS.map((preset) => (
                    <Button
                      key={preset.id}
                      type="button"
                      size="sm"
                      variant={activePreset === preset.id ? 'default' : 'outline'}
                      onClick={() => applyPreset(preset.id)}
                      className="h-8 rounded-lg px-3 text-[13px]"
                    >
                      {t(PRESET_LABEL_KEYS[preset.id])}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="grid gap-4 border-t border-border pt-5 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="cmp-calls" className="text-[13px]">
                    {t('cmp.input_calls')}
                  </Label>
                  <Input
                    id="cmp-calls"
                    type="number"
                    min={100}
                    max={100_000_000}
                    step={1000}
                    value={monthlyCallsInput}
                    onChange={(event) => {
                      setActivePreset(null);
                      setMonthlyCallsInput(event.target.value);
                    }}
                    className="h-9 font-mono tabular-nums"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="cmp-egress" className="text-[13px]">
                    {t('cmp.input_egress')}
                  </Label>
                  <Input
                    id="cmp-egress"
                    type="number"
                    min={0.01}
                    max={100}
                    step={0.1}
                    value={egressMbInput}
                    onChange={(event) => {
                      setActivePreset(null);
                      setEgressTouched(true);
                      setEgressMbInput(event.target.value);
                    }}
                    className="h-9 font-mono tabular-nums"
                  />
                  <span className="text-[12px] text-muted-foreground">
                    {t('cmp.input_egress_hint', { mb: live.effectiveEgressMbPerCall.toFixed(2) })}
                  </span>
                </div>
              </div>

              <div className="flex flex-col gap-4 border-t border-border pt-5">
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="cmp-include-ops" className="cursor-pointer text-[13.5px] font-medium">
                    {t('cmp.input_include_ops')}
                  </Label>
                  <Switch
                    id="cmp-include-ops"
                    checked={includeOps}
                    onCheckedChange={(checked) => setIncludeOps(checked)}
                  />
                </div>

                <div className={cn('grid gap-4 sm:grid-cols-2', !includeOps && 'opacity-45')}>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="cmp-ops-hours" className="text-[13px]">
                      {t('cmp.input_ops_hours')}
                    </Label>
                    <Input
                      id="cmp-ops-hours"
                      type="number"
                      min={0}
                      max={200}
                      step={0.5}
                      disabled={!includeOps}
                      value={opsHoursInput}
                      onChange={(event) => {
                        setActivePreset(null);
                        setOpsHoursInput(event.target.value);
                      }}
                      className="h-9 font-mono tabular-nums"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="cmp-ops-rate" className="text-[13px]">
                      {t('cmp.input_ops_rate')}
                    </Label>
                    <Input
                      id="cmp-ops-rate"
                      type="number"
                      min={0}
                      max={1000}
                      step={10}
                      disabled={!includeOps}
                      value={opsRateInput}
                      onChange={(event) => {
                        setActivePreset(null);
                        setOpsRateInput(event.target.value);
                      }}
                      className="h-9 font-mono tabular-nums"
                    />
                  </div>
                </div>
              </div>

              <div className="mono mt-auto rounded-xl border border-border bg-muted/40 px-4 py-3 text-[12.5px] text-foreground/85 tabular-nums">
                {t('cmp.calc_egress_badge', {
                  gb: tco.monthlyEgressGb >= 100
                    ? Math.round(tco.monthlyEgressGb).toLocaleString('en-US')
                    : tco.monthlyEgressGb.toFixed(1),
                })}
              </div>
            </div>

            {/* 右：横向对比条 + 成本拆解表 */}
            <div className="flex flex-col gap-5 rounded-3xl border border-border bg-card p-6 lg:p-7">
              <div className="flex flex-col gap-4">
                {tco.options.map((item) => {
                  const meta = OPTION_META[item.id];
                  const pct = Math.max(
                    item.id === 'norm' ? 2 : 3,
                    Math.min(100, (item.totalMonthlyUsd / maxTotalUsd) * 100),
                  );
                  const isNorm = item.id === 'norm';
                  return (
                    <div
                      key={item.id}
                      className={cn(
                        'rounded-2xl border p-4',
                        isNorm ? 'border-foreground/40 bg-primary/[0.04]' : 'border-border bg-background/60',
                      )}
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-[14.5px] font-semibold">
                            {isNorm ? <CheckIcon className="size-4 shrink-0" /> : null}
                            <span>{t(meta.nameKey)}</span>
                          </div>
                          <p className="mt-0.5 text-[12.5px] text-muted-foreground">{t(meta.noteKey)}</p>
                        </div>
                        <div className="flex items-baseline gap-2.5 text-right">
                          <span className="font-mono text-[20px] font-semibold tracking-tight tabular-nums">
                            {formatCompareUsd(item.totalMonthlyUsd)}
                            <span className="ml-0.5 text-[12px] font-normal text-muted-foreground">/mo</span>
                          </span>
                          <span
                            className={cn(
                              'mono rounded-md px-2 py-0.5 text-[12px] font-medium tabular-nums',
                              isNorm
                                ? 'bg-primary text-primary-foreground'
                                : 'border border-border text-muted-foreground',
                            )}
                          >
                            {isNorm ? '1.0×' : formatMultiple(item.ratioVsNorm)}
                          </span>
                        </div>
                      </div>

                      <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={cn(
                            'h-full rounded-full transition-all duration-300',
                            isNorm ? 'bg-foreground' : 'bg-foreground/35',
                          )}
                          style={{ width: `${pct}%` }}
                        />
                      </div>

                      <div className="mono mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-1 text-[12px] text-muted-foreground tabular-nums">
                        <span>
                          {t('cmp.calc_col_compute')}: {formatCompareUsd(item.computeMonthlyUsd)}
                        </span>
                        <span>
                          {t('cmp.calc_col_egress')}: {formatCompareUsd(item.egressMonthlyUsd)}
                        </span>
                        <span>
                          {t('cmp.calc_col_ops')}: {formatCompareUsd(item.opsMonthlyUsd)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-col gap-2.5 rounded-2xl border border-border bg-muted/35 p-4 text-[13.5px] leading-relaxed text-muted-foreground">
                <p className="flex items-start gap-2">
                  <InfoIcon className="mt-0.5 size-4 shrink-0 text-foreground" />
                  <span>
                    {t('cmp.calc_agg_note', {
                      fee: formatCompareUsd(tco.estimatedAggregatorFeeMonthlyUsd),
                    })}
                  </span>
                </p>
                <p className="flex items-start gap-2">
                  <InfoIcon className="mt-0.5 size-4 shrink-0 text-foreground" />
                  <span>
                    {tco.budgetVpsCheaperOnPureInfra && !includeOps
                      ? t('cmp.calc_vps_honest_above')
                      : t('cmp.calc_vps_honest_below', {
                          calls: formatCompactCalls(live.budgetVpsBreakevenCalls),
                        })}
                  </span>
                </p>
              </div>
            </div>
          </div>
        </Section>

        {/* ─────────── 03 · 四笔结构硬账 ─────────── */}
        <Section id="pillars" className="bg-muted/20">
          <SectionHead
            kickerKey="cmp.pillars_kicker"
            titleKey="cmp.pillars_title"
            leadKey="cmp.pillars_lead"
          />

          <div className="mt-10 grid gap-6 md:grid-cols-2">
            <article className="flex flex-col rounded-3xl border border-border bg-card p-7 lg:p-8">
              <div className="flex items-center justify-between gap-3">
                <span className="mono text-[12px] tracking-[0.18em] text-muted-foreground uppercase">
                  {t('cmp.p1_tag')}
                </span>
                <span className="mono rounded-lg border border-border bg-muted/50 px-2.5 py-1 text-[13px] font-semibold tabular-nums">
                  {t('cmp.p1_metric', {
                    multUs: live24h ? formatMultiple(live24h.awsUsEastMultiple) : '34×',
                    multApac: live24h ? formatMultiple(live24h.awsApacMultiple) : '45×',
                  })}
                </span>
              </div>
              <h3 className="mt-4 text-[20px] leading-snug font-semibold tracking-[-0.02em]">
                {t('cmp.p1_title', {
                  multUs: live24h ? formatMultiple(live24h.awsUsEastMultiple) : '34×',
                  multApac: live24h ? formatMultiple(live24h.awsApacMultiple) : '45×',
                })}
              </h3>
              <p className="mt-3 text-[15px] leading-[1.75] text-muted-foreground">
                {t('cmp.p1_body', {
                  mb: live.effectiveEgressMbPerCall.toFixed(2),
                  perTb: formatCompareUsd(normCostPerTbUsd),
                })}
              </p>
            </article>

            <article className="flex flex-col rounded-3xl border border-border bg-card p-7 lg:p-8">
              <div className="flex items-center justify-between gap-3">
                <span className="mono text-[12px] tracking-[0.18em] text-muted-foreground uppercase">
                  {t('cmp.p2_tag')}
                </span>
                <span className="mono rounded-lg border border-border bg-muted/50 px-2.5 py-1 text-[13px] font-semibold tabular-nums">
                  {t('cmp.p2_metric')}
                </span>
              </div>
              <h3 className="mt-4 text-[20px] leading-snug font-semibold tracking-[-0.02em]">
                {t('cmp.p2_title')}
              </h3>
              <p className="mt-3 text-[15px] leading-[1.75] text-muted-foreground">
                {t('cmp.p2_body', {
                  vpsCalls: formatCompactCalls(live.budgetVpsBreakevenCalls),
                })}
              </p>
            </article>

            <article className="flex flex-col rounded-3xl border border-border bg-card p-7 lg:p-8">
              <div className="flex items-center justify-between gap-3">
                <span className="mono text-[12px] tracking-[0.18em] text-muted-foreground uppercase">
                  {t('cmp.p3_tag')}
                </span>
                <span className="mono rounded-lg border border-border bg-muted/50 px-2.5 py-1 text-[13px] font-semibold tabular-nums">
                  {t('cmp.p3_metric', { cpu: String(Math.round(live.effectiveCpuMsPerCall)) })}
                </span>
              </div>
              <h3 className="mt-4 text-[20px] leading-snug font-semibold tracking-[-0.02em]">
                {t('cmp.p3_title', { cpu: String(Math.round(live.effectiveCpuMsPerCall)) })}
              </h3>
              <p className="mt-3 text-[15px] leading-[1.75] text-muted-foreground">
                {t('cmp.p3_body', { cpu: String(Math.round(live.effectiveCpuMsPerCall)) })}
              </p>
            </article>

            <article className="flex flex-col rounded-3xl border border-border bg-card p-7 lg:p-8">
              <div className="flex items-center justify-between gap-3">
                <span className="mono text-[12px] tracking-[0.18em] text-muted-foreground uppercase">
                  {t('cmp.p4_tag')}
                </span>
                <span className="mono rounded-lg border border-border bg-muted/50 px-2.5 py-1 text-[13px] font-semibold tabular-nums">
                  {t('cmp.p4_metric', { calls: formatCompactCalls(live.oneHourOpsCalls) })}
                </span>
              </div>
              <h3 className="mt-4 text-[20px] leading-snug font-semibold tracking-[-0.02em]">
                {t('cmp.p4_title', { calls: formatCompactCalls(live.oneHourOpsCalls) })}
              </h3>
              <p className="mt-3 text-[15px] leading-[1.75] text-muted-foreground">
                {t('cmp.p4_body', { calls: formatCompactCalls(live.oneHourOpsCalls) })}
              </p>
            </article>
          </div>
        </Section>

        {/* ─────────── 04 · 完整四方横向对比表 ─────────── */}
        <Section id="matrix">
          <SectionHead kickerKey="cmp.matrix_kicker" titleKey="cmp.matrix_title" />

          <div className="mt-10 overflow-x-auto rounded-2xl border border-border bg-card">
            <table className="w-full min-w-[820px] border-collapse text-left">
              <thead>
                <tr className="border-b border-border bg-muted/40 text-[12px] tracking-[0.12em] text-muted-foreground uppercase">
                  <th className="w-[15%] px-5 py-4 font-medium">{t('ld.cmp_col_dim')}</th>
                  <th className="w-[26%] bg-primary/5 px-5 py-4 font-semibold text-foreground">
                    {t('ld.cmp_col_norm')}
                  </th>
                  <th className="w-[20%] px-5 py-4 font-medium">{t('ld.cmp_col_agg')}</th>
                  <th className="w-[19%] px-5 py-4 font-medium">{t('ld.cmp_col_reseller')}</th>
                  <th className="w-[20%] px-5 py-4 font-medium">{t('ld.cmp_col_self')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border text-[14px] leading-[1.65]">
                {COMPARE_ROWS.map((row) => (
                  <tr key={row.dim}>
                    <td className="px-5 py-4 font-medium text-foreground">{t(row.dim)}</td>
                    <td className="bg-primary/[0.03] px-5 py-4 font-medium text-foreground">{t(row.norm)}</td>
                    <td className="px-5 py-4 text-muted-foreground">{t(row.agg)}</td>
                    <td className="px-5 py-4 text-muted-foreground">{t(row.reseller)}</td>
                    <td className="px-5 py-4 text-muted-foreground">{t(row.self)}</td>
                  </tr>
                ))}
                <tr>
                  <td className="px-5 py-4 font-medium text-foreground">{t('cmp.matrix_r7_dim')}</td>
                  <td className="bg-primary/[0.03] px-5 py-4 font-medium text-foreground">
                    {t('cmp.matrix_r7_norm')}
                  </td>
                  <td className="px-5 py-4 text-muted-foreground">{t('cmp.matrix_r7_agg')}</td>
                  <td className="px-5 py-4 text-muted-foreground">{t('cmp.matrix_r7_reseller')}</td>
                  <td className="px-5 py-4 text-muted-foreground">{t('cmp.matrix_r7_self')}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </Section>

        {/* ─────────── 05 · 坦诚边界 ─────────── */}
        <Section id="boundaries" className="bg-muted/20">
          <SectionHead
            kickerKey="cmp.limits_kicker"
            titleKey="cmp.limits_title"
            leadKey="cmp.limits_lead"
          />

          <div className="mt-10 grid gap-6 lg:grid-cols-3">
            <div className="rounded-3xl border border-border bg-card p-7">
              <h3 className="text-[18px] leading-snug font-semibold tracking-tight">
                {t('cmp.lim1_title')}
              </h3>
              <p className="mt-3 text-[14.5px] leading-[1.75] text-muted-foreground">
                {t('cmp.lim1_body', {
                  vpsCalls: formatCompactCalls(live.budgetVpsBreakevenCalls),
                })}
              </p>
            </div>
            <div className="rounded-3xl border border-border bg-card p-7">
              <h3 className="text-[18px] leading-snug font-semibold tracking-tight">
                {t('cmp.lim2_title')}
              </h3>
              <p className="mt-3 text-[14.5px] leading-[1.75] text-muted-foreground">
                {t('cmp.lim2_body')}
              </p>
            </div>
            <div className="rounded-3xl border border-border bg-card p-7">
              <h3 className="text-[18px] leading-snug font-semibold tracking-tight">
                {t('cmp.lim3_title')}
              </h3>
              <p className="mt-3 text-[14.5px] leading-[1.75] text-muted-foreground">
                {t('cmp.lim3_body')}
              </p>
            </div>
          </div>

          <div className="mt-12 flex flex-col items-start justify-between gap-6 rounded-3xl border border-border bg-card p-8 md:flex-row md:items-center lg:p-10">
            <div className="max-w-2xl">
              <h3 className="text-[clamp(1.35rem,2.3vw,1.85rem)] font-semibold tracking-tight">
                {t('cmp.bottom_title')}
              </h3>
              <p className="mt-2.5 text-[15px] leading-relaxed text-muted-foreground">
                {t('cmp.bottom_lead')}
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => navigate('/providers')}
                className={cn(buttonVariants({ size: 'lg' }), 'h-12 rounded-xl px-6 text-[15px]')}
              >
                {t('cmp.hero_cta_try')}
                <ArrowRightIcon className="size-4" />
              </button>
              <button
                type="button"
                onClick={() => navigate('/gas')}
                className={cn(
                  buttonVariants({ variant: 'outline', size: 'lg' }),
                  'h-12 rounded-xl px-5 text-[15px]',
                )}
              >
                {t('cmp.hero_cta_gas')}
              </button>
            </div>
          </div>
        </Section>
      </main>

      <Footer />
    </div>
  );
}
