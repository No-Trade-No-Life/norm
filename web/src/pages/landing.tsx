import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  LanguagesIcon,
  MoonIcon,
  SunIcon,
  XIcon,
} from 'lucide-react';
import { useCallback, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import type { CopyKey, Lang } from '../copy';
import { Logo } from '../components/logo';
import { buttonVariants } from '../components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu';
import { useI18n } from '../i18n';
import { perMillion, shortHash, usd } from '../lib/format';
import { applyRateBps, buildPublicHighlights, formatBpsPercent, formatDiscount } from '../lib/market';
import { vendorLabel } from '../lib/labels';
import { VendorLogo } from '../components/vendor-logo';
import { cn } from '../lib/utils';
import { useAttestation, usePublicMarket, usePublicStats } from '../queries';
import { useTheme } from '../theme';

const REPO = 'https://github.com/No-Trade-No-Life/norm';

/**
 * 首页是 LandingPage，不是控制台的第一页：到这里的人可能只是想知道这是什么，
 * 所以它不挂侧栏、不等登录、不渲染任何需要身份的东西——唯一的网络请求是那份
 * 公开的发布证明。
 */
export function LandingPage() {
  return (
    <div className="lp min-h-svh bg-background text-foreground">
      <LandingNav />
      <main>
        <Hero />
        <Stats />
        <LiveMarketBand />
        <Block id="who" index="01" labelKey="ld.who_label" titleKey="ld.who_title" leadKey="ld.who_lead">
          <WhoPays />
        </Block>
        <Block id="promises" index="02" labelKey="ld.nav_promises" titleKey="ld.promises_title" leadKey="ld.promises_lead">
          <Promises />
        </Block>
        <Block id="identity" index="03" labelKey="ld.nav_identity" titleKey="ld.id_title" leadKey="ld.id_lead">
          <IdentityLanes />
        </Block>
        <Block id="dialects" index="04" labelKey="ld.nav_dialects" titleKey="ld.dx_title" leadKey="ld.dx_lead">
          <DialectMatrix />
        </Block>
        <CodeSection />
        <Block id="pricing" index="06" labelKey="ld.nav_fee" titleKey="ld.fee_title" leadKey="ld.fee_lead">
          <FeeTable />
        </Block>
        <AttestBand />
        <DefendSection />
      </main>
      <Footer />
    </div>
  );
}

/* ────────────────────────────── 导航 ────────────────────────────── */

const NAV: Array<{ id: string; labelKey: CopyKey }> = [
  { id: 'market', labelKey: 'ld.nav_market' },
  { id: 'who', labelKey: 'ld.nav_who' },
  { id: 'promises', labelKey: 'ld.nav_promises' },
  { id: 'identity', labelKey: 'ld.nav_identity' },
  { id: 'dialects', labelKey: 'ld.nav_dialects' },
  { id: 'pricing', labelKey: 'ld.nav_fee' },
];

/**
 * 章节跳转不用 `<a href="#id">`：这一版是 HashRouter，`#` 后面是要交给路由的地名，
 * 拿去当锚点会把「跳到承诺」变成「跳到 /promises 这个不存在的页面」。
 */
function jumpTo(id: string): void {
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function GithubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor" className={className ?? 'size-4'}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A7.995 7.995 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function LanguageMenu() {
  const { t, lang, setLang } = useI18n();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<button type="button" className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground" aria-label={t('common.language')} />}>
        <LanguagesIcon className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-36">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('common.language')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={lang} onValueChange={(value) => setLang(value as Lang)}>
            <DropdownMenuRadioItem value="zh" closeOnClick>
              {t('common.zh')}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="en" closeOnClick>
              {t('common.en')}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('common.theme')}</DropdownMenuLabel>
          <ThemeRadios />
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ThemeRadios() {
  const { t } = useI18n();
  const { theme, setTheme } = useTheme();
  return (
    <DropdownMenuRadioGroup value={theme} onValueChange={(value) => setTheme(value as 'light' | 'dark')}>
      <DropdownMenuRadioItem value="light" closeOnClick>
        {t('common.light')}
      </DropdownMenuRadioItem>
      <DropdownMenuRadioItem value="dark" closeOnClick>
        {t('common.dark')}
      </DropdownMenuRadioItem>
    </DropdownMenuRadioGroup>
  );
}

function LandingNav() {
  const { t } = useI18n();
  const { theme, toggle } = useTheme();
  const navigate = useNavigate();

  return (
    <header className="sticky top-0 z-40 border-b border-border bg-background/85 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-4 sm:px-6">
        <Link to="/" className="flex shrink-0 items-center gap-2 rounded-lg" aria-label="Norm">
          <Logo className="size-6 text-foreground" />
          <span className="text-sm font-semibold tracking-tight">Norm</span>
        </Link>

        <nav className="ml-6 hidden items-center gap-0.5 lg:flex">
          {NAV.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => jumpTo(item.id)}
              className="rounded-lg px-2.5 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              {t(item.labelKey)}
            </button>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-1">
          <LanguageMenu />
          <button
            type="button"
            onClick={toggle}
            aria-label={t('action.toggle_theme')}
            className="inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {theme === 'dark' ? <SunIcon className="size-4" /> : <MoonIcon className="size-4" />}
          </button>
          <span className="hidden sm:block">
            <a href={REPO} target="_blank" rel="noreferrer" className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
              <GithubMark />
              {t('ld.cta_source')}
            </a>
          </span>
          <button type="button" onClick={() => navigate('/market')} className={buttonVariants({ size: 'sm' })}>
            {t('ld.cta_console')}
            <ArrowRightIcon className="size-3.5" />
          </button>
        </div>
      </div>
    </header>
  );
}

/* ────────────────────────────── Hero ────────────────────────────── */

function Hero() {
  const { t } = useI18n();
  const navigate = useNavigate();

  return (
    <section className="relative overflow-hidden border-b border-border">
      <div aria-hidden="true" className="lp-grid pointer-events-none absolute inset-0" />
      <div className="relative mx-auto grid w-full max-w-6xl items-center gap-12 px-4 pt-14 pb-16 sm:px-6 lg:grid-cols-[minmax(0,0.94fr)_minmax(0,1.06fr)] lg:gap-14 lg:pt-24 lg:pb-24">
        <div>
          <p className="lp-rise mono text-[10px] tracking-[0.26em] text-muted-foreground uppercase">{t('ld.eyebrow')}</p>
          <h1 className="lp-rise mt-5 text-[clamp(2.75rem,7vw,4.6rem)] leading-[0.92] font-semibold tracking-[-0.045em]" style={{ animationDelay: '60ms' }}>
            {t('ld.title')}
          </h1>
          <p className="lp-rise mt-6 max-w-xl text-[15px] leading-[1.75] text-muted-foreground" style={{ animationDelay: '120ms' }}>
            {t('ld.lead')}
          </p>

          <div className="lp-rise mt-8 flex flex-wrap items-center gap-2.5" style={{ animationDelay: '180ms' }}>
            <button type="button" onClick={() => navigate('/market')} className={cn(buttonVariants({ size: 'lg' }), 'h-11 rounded-xl px-5 text-[15px]')}>
              {t('ld.cta_console')}
              <ArrowRightIcon className="size-4" />
            </button>
            <a href={REPO} target="_blank" rel="noreferrer" className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'h-11 rounded-xl px-5 text-[15px]')}>
              <GithubMark className="size-4" />
              {t('ld.cta_source')}
            </a>
          </div>
          <p className="lp-rise mt-3 text-[11px] text-muted-foreground" style={{ animationDelay: '220ms' }}>
            {t('ld.cta_note')}
          </p>

          <ProofStrip />
        </div>

        <HeroDiagram />
      </div>
    </section>
  );
}

/** 线上正在运行的字节：首页自己就把构建哈希摊开，这比任何「安全」形容词都具体。 */
function ProofStrip() {
  const { t } = useI18n();
  const attestation = useAttestation();
  const data = attestation.data;

  return (
    <div className="lp-rise mt-8 max-w-xl rounded-xl border border-border bg-card/70" style={{ animationDelay: '260ms' }}>
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <span className="mono text-[10px] tracking-[0.2em] text-muted-foreground uppercase">{t('ld.proof_label')}</span>
        <Link to="/attestation" className="inline-flex items-center gap-1 text-[11px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
          {t('ld.proof_action')}
          <ArrowUpRightIcon className="size-3" />
        </Link>
      </div>
      <dl className="mono grid gap-1 px-3 py-2 text-[11px]">
        {attestation.isError ? (
          <p className="text-destructive">{t('ld.proof_failed')}</p>
        ) : (
          <>
            <Row label="source" value={data ? shortHash(data.source_sha256) : t('ld.proof_pending')} title={data?.source_sha256 ?? undefined} />
            <Row label="assets" value={data ? shortHash(data.assets_sha256) : t('ld.proof_pending')} title={data?.assets_sha256 ?? undefined} />
            <Row label="commit" value={data?.commit ? data.commit.slice(0, 7) : t('ld.proof_pending')} title={data?.commit ?? undefined} />
            <Row label="built" value={data?.built_at ?? t('ld.proof_pending')} />
          </>
        )}
      </dl>
    </div>
  );
}

function Row({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="truncate text-foreground/80" title={title}>
        {value}
      </dd>
    </div>
  );
}

const UPSTREAMS = ['OpenAI', 'Anthropic', 'Gemini', 'DeepSeek'];

/**
 * 一张手绘的流程图：两条入口从左边进来，穿过中间那个环（Norm 的标记就是环），
 * 再扇出到右边四条上游。光束用 SVG 虚线动画表示「转发」，不是装饰——
 * 它走的正是请求走的那三段。
 */
function HeroDiagram() {
  const { t } = useI18n();
  const lanes = [78, 159, 241, 322];

  return (
    <figure className="lp-rise flex flex-col gap-3" style={{ animationDelay: '140ms' }}>
      <svg viewBox="0 0 720 400" className="w-full" role="img" aria-label={`${t('ld.diagram_human')}, ${t('ld.diagram_sdk')} → Norm → ${UPSTREAMS.join(', ')}`}>
        <g fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.25">
          <path d="M72 132 C 156 132 160 200 244 200" />
          <path d="M72 268 C 156 268 160 200 244 200" />
          {lanes.map((y) => (
            <path key={y} d={`M416 200 C 496 200 500 ${y} 576 ${y}`} />
          ))}
        </g>
        <g fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
          <path className="lp-beam" d="M72 132 C 156 132 160 200 244 200" />
          <path className="lp-beam" d="M72 268 C 156 268 160 200 244 200" />
          {lanes.map((y) => (
            <path key={y} className="lp-beam" d={`M416 200 C 496 200 500 ${y} 576 ${y}`} />
          ))}
        </g>

        <circle cx="330" cy="200" r="86" fill="none" stroke="currentColor" strokeWidth="26" />
        <text x="330" y="196" textAnchor="middle" fontSize="26" fontWeight="600" letterSpacing="1" fill="currentColor">
          Norm
        </text>
        <text x="330" y="218" textAnchor="middle" fontSize="9" letterSpacing="3" fill="currentColor" fillOpacity="0.45">
          WORKER
        </text>

        <text x="330" y="74" textAnchor="middle" fontSize="11" letterSpacing="1.5" fill="currentColor" fillOpacity="0.45">
          {t('ld.diagram_worker')}
        </text>
        <text x="330" y="336" textAnchor="middle" fontSize="11" letterSpacing="1.5" fill="currentColor" fillOpacity="0.45">
          {t('ld.diagram_db')}
        </text>

        <g fill="currentColor">
          <circle cx="64" cy="132" r="4.5" />
          <circle cx="64" cy="268" r="4.5" />
          <text x="64" y="112" textAnchor="middle" fontSize="15" fill="currentColor" fillOpacity="0.9">
            {t('ld.diagram_human')}
          </text>
          <text x="64" y="292" textAnchor="middle" fontSize="15" fill="currentColor" fillOpacity="0.9">
            {t('ld.diagram_sdk')}
          </text>
          {UPSTREAMS.map((name, index) => (
            <g key={name}>
              <circle cx="584" cy={lanes[index]} r="4.5" />
              <text x="598" y={lanes[index] + 5} fontSize="15" fill="currentColor" fillOpacity="0.9">
                {name}
              </text>
            </g>
          ))}
        </g>
      </svg>
      <figcaption className="text-[11px] leading-relaxed text-muted-foreground">{t('ld.diagram_caption')}</figcaption>
    </figure>
  );
}

/* ────────────────────────────── 数字条 ────────────────────────────── */

const STATS: Array<{ value: string; unitKey: CopyKey; noteKey: CopyKey }> = [
  { value: '4', unitKey: 'ld.stat_dialect', noteKey: 'ld.stat_dialect_note' },
  { value: '0', unitKey: 'ld.stat_body', noteKey: 'ld.stat_body_note' },
  { value: '0%', unitKey: 'ld.stat_cut', noteKey: 'ld.stat_cut_note' },
  { value: '300', unitKey: 'ld.stat_gas', noteKey: 'ld.stat_gas_note' },
];

const CELL_BORDER = ['', 'border-l', 'border-t lg:border-t-0 lg:border-l', 'border-t border-l lg:border-t-0'];

function Stats() {
  const { t } = useI18n();
  return (
    <section className="border-b border-border">
      <dl className="mx-auto grid max-w-6xl grid-cols-2 border-x border-border lg:grid-cols-4">
        {STATS.map((stat, index) => (
          <div key={stat.unitKey} className={cn('flex flex-col gap-1 px-5 py-7', CELL_BORDER[index])}>
            <dt className="mono text-[10px] tracking-[0.18em] text-muted-foreground uppercase">{t(stat.unitKey)}</dt>
            <dd className="text-3xl font-semibold tracking-tight tabular-nums">{stat.value}</dd>
            <p className="text-[11px] leading-relaxed text-muted-foreground">{t(stat.noteKey)}</p>
          </div>
        ))}
      </dl>
    </section>
  );
}

/* ────────────────────────────── 实时市场盘口条 ────────────────────────────── */

function LiveMarketBand() {
  const { t, lang } = useI18n();
  const market = usePublicMarket();
  const stats = usePublicStats();
  const navigate = useNavigate();

  const highlights = buildPublicHighlights(market.data, 8);
  const totalModels = market.data?.models.length ?? 0;
  const totalSellers = market.data?.providers.length ?? 0;
  const totalAsks =
    market.data?.models.reduce((sum, m) => sum + (m.asks?.length ?? m.providers.length), 0) ?? 0;

  return (
    <section id="market" className="scroll-mt-16 border-b border-border bg-muted/25">
      <div className="mx-auto w-full max-w-6xl px-4 py-12 sm:px-6 lg:py-16">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="mono text-[10px] tracking-[0.22em] text-muted-foreground uppercase">
              {t('ld.mk_kicker')}
            </p>
            <h2 className="mt-2 text-[clamp(1.5rem,3vw,2.15rem)] leading-[1.12] font-semibold tracking-[-0.035em]">
              {t('ld.mk_title')}
            </h2>
            <p className="mt-2 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
              {t('ld.mk_lead')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => navigate('/market')}
              className={buttonVariants({ size: 'sm' })}
            >
              {t('ld.mk_open')}
              <ArrowRightIcon className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => navigate('/providers')}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              {t('ld.mk_sell')}
            </button>
          </div>
        </div>

        {/* 公开盘口摘要 */}
        <div className="mt-6 flex flex-wrap items-center gap-x-6 gap-y-2 text-[11px] text-muted-foreground tabular-nums">
          <span>
            <strong className="font-mono text-foreground">{totalModels || '—'}</strong> {t('ld.mk_metric_models')}
          </span>
          <span>
            <strong className="font-mono text-foreground">{totalAsks || '—'}</strong> {t('ld.mk_metric_asks')}
          </span>
          <span>
            <strong className="font-mono text-foreground">{totalSellers || '—'}</strong> {t('ld.mk_metric_sellers')}
          </span>
          {stats.data ? (
            <span>
              <strong className="font-mono text-foreground">{usd(stats.data.token_spend_nanos)}</strong>{' '}
              {t('ld.mk_metric_volume')}
            </span>
          ) : null}
        </div>

        {/* 实时模型报价表 */}
        <div className="mt-4 overflow-hidden rounded-xl border border-border bg-card">
          {market.isPending ? (
            <div className="grid divide-y divide-border">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="flex items-center justify-between px-4 py-3">
                  <span className="h-3.5 w-44 animate-pulse rounded bg-muted" />
                  <span className="h-3.5 w-24 animate-pulse rounded bg-muted" />
                </div>
              ))}
            </div>
          ) : highlights.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-muted-foreground">{t('ld.mk_empty')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-border text-[10px] tracking-[0.14em] text-muted-foreground uppercase">
                    <th className="px-4 py-2.5 font-medium">{t('mk.col_model')}</th>
                    <th className="px-4 py-2.5 text-right font-medium">{t('mk.col_best_ask')}</th>
                    <th className="px-4 py-2.5 text-right font-medium">{t('mk.col_official')}</th>
                    <th className="px-4 py-2.5 text-right font-medium">{t('mk.col_depth')}</th>
                    <th className="px-4 py-2.5 text-right font-medium">{t('ld.mk_col_action')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {highlights.map((item) => {
                    const official = item.model.official;
                    const effIn = official ? applyRateBps(official.input, item.bestAskBps) : null;
                    const effOut = official ? applyRateBps(official.output, item.bestAskBps) : null;
                    return (
                      <tr
                        key={item.model.id}
                        onClick={() => navigate('/market')}
                        className="cursor-pointer transition-colors hover:bg-muted/40"
                      >
                        <td className="px-4 py-2.5">
                          <div className="flex items-center gap-2">
                            <VendorLogo vendor={item.model.vendor} className="size-4 shrink-0" />
                            <div className="min-w-0">
                              <div className="truncate font-mono text-xs font-medium">{item.model.id}</div>
                              <div className="text-[10px] text-muted-foreground">
                                {vendorLabel(item.model.vendor, lang)}
                                {item.hosts.length > 0 ? ` · ${item.hosts.slice(0, 2).join(', ')}` : ''}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <span className="font-mono text-xs font-semibold tabular-nums">
                              {formatBpsPercent(item.bestAskBps)}
                            </span>
                            {item.discountPct > 0 ? (
                              <span className="mono rounded bg-primary px-1.5 py-0.5 text-[10px] font-medium text-primary-foreground tabular-nums">
                                {formatDiscount(item.bestAskBps)}
                              </span>
                            ) : null}
                          </div>
                          {effIn !== null && effOut !== null ? (
                            <div className="font-mono text-[10px] text-muted-foreground tabular-nums">
                              {perMillion(effIn)} / {perMillion(effOut)}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-[11px] text-muted-foreground tabular-nums">
                          {official ? `${perMillion(official.input)} / ${perMillion(official.output)}` : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-xs tabular-nums">
                          {item.askCount} <span className="text-[10px] text-muted-foreground">{t('mk.asks_unit')}</span>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium underline-offset-4 hover:underline">
                            {t('ld.mk_set_limit')}
                            <ArrowUpRightIcon className="size-3" />
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/* ────────────────────────────── 章节骨架 ────────────────────────────── */

function Block({
  id,
  index,
  labelKey,
  titleKey,
  leadKey,
  children,
}: {
  id: string;
  index: string;
  labelKey: CopyKey;
  titleKey: CopyKey;
  leadKey?: CopyKey;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section id={id} className="scroll-mt-16 border-b border-border">
      <div className="mx-auto grid w-full max-w-6xl gap-8 px-4 py-14 sm:px-6 lg:grid-cols-[180px_minmax(0,1fr)] lg:gap-12 lg:py-20">
        <div className="lg:sticky lg:top-20 lg:self-start">
          <p className="mono text-[11px] tracking-[0.22em] text-muted-foreground">{index}</p>
          <p className="mt-1 text-[13px] font-medium">{t(labelKey)}</p>
        </div>
        <div className="min-w-0">
          <h2 className="text-[clamp(1.6rem,3.2vw,2.35rem)] leading-[1.1] font-semibold tracking-[-0.035em]">{t(titleKey)}</h2>
          {leadKey ? <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted-foreground">{t(leadKey)}</p> : null}
          <div className="mt-8">{children}</div>
        </div>
      </div>
    </section>
  );
}

/* ────────────────────────────── 谁在用 ────────────────────────────── */

const STANCE: Array<{ titleKey: CopyKey; bodyKey: CopyKey }> = [
  { titleKey: 'ld.who_stance_1_title', bodyKey: 'ld.who_stance_1_body' },
  { titleKey: 'ld.who_stance_2_title', bodyKey: 'ld.who_stance_2_body' },
  { titleKey: 'ld.who_stance_3_title', bodyKey: 'ld.who_stance_3_body' },
];

function WhoPays() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col">
      <div className="grid gap-4 md:grid-cols-2">
        <Persona
          tag={t('ld.who_supply_tag')}
          name={t('ld.who_supply_name')}
          want={t('ld.who_supply_want')}
          fear={t('ld.who_supply_fear')}
        />
        <Persona
          tag={t('ld.who_demand_tag')}
          name={t('ld.who_demand_name')}
          want={t('ld.who_demand_want')}
          fear={t('ld.who_demand_fear')}
        />
      </div>

      {/* 两张卡之间不是「各有各的诉求」，是同一根线上的拉扯：画成一条带标签的虚线。 */}
      <div className="mt-6 flex items-center gap-3" aria-hidden="true">
        <span className="h-px flex-1 border-t border-dashed border-border" />
        <span className="mono shrink-0 rounded-full border border-border px-3 py-1 text-[10px] tracking-[0.16em] text-muted-foreground uppercase">
          {t('ld.who_tension')}
        </span>
        <span className="h-px flex-1 border-t border-dashed border-border" />
      </div>
      <p className="mx-auto mt-4 max-w-2xl text-center text-[13px] leading-relaxed text-muted-foreground">{t('ld.who_tension_note')}</p>

      <div className="mt-8 rounded-2xl border border-border bg-muted/40 p-5 sm:p-6">
        <p className="mono text-[10px] tracking-[0.2em] text-muted-foreground uppercase">{t('ld.who_stance_kicker')}</p>
        <h3 className="mt-2 text-xl font-semibold tracking-tight">{t('ld.who_stance_title')}</h3>
        <p className="mt-2 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">{t('ld.who_stance_lead')}</p>
        <div className="mt-6 grid gap-5 md:grid-cols-3">
          {STANCE.map((item, index) => (
            <div key={item.titleKey} className="flex flex-col gap-1.5">
              <span className="mono text-[11px] text-muted-foreground">{String(index + 1).padStart(2, '0')}</span>
              <h4 className="text-sm font-semibold tracking-tight">{t(item.titleKey)}</h4>
              <p className="text-[12.5px] leading-relaxed text-muted-foreground">{t(item.bodyKey)}</p>
            </div>
          ))}
        </div>
      </div>

      <OpsCost />
    </div>
  );
}

/**
 * 第二笔账：机器。数据那条冲突是「想不想卖」，成本这条冲突是「该不该为没发生的峰值付钱」。
 * 两块必须并排说，否则读者会以为 Norm 的立场只是「我们不卖数据」，而它同时是「不用运维机器」。
 */
const OPS_STEPS: CopyKey[] = ['ld.ops_step_1', 'ld.ops_step_2', 'ld.ops_step_3'];

function OpsCost() {
  const { t } = useI18n();
  return (
    <div className="mt-10 border-t border-border pt-8">
      <h3 className="text-lg font-semibold tracking-tight">{t('ld.ops_title')}</h3>
      <p className="mt-2 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">{t('ld.ops_lead')}</p>

      <div className="mt-6 grid gap-4 md:grid-cols-2">
        <div className="rounded-2xl border border-dashed border-border p-5">
          <span className="mono text-[10px] tracking-[0.2em] text-muted-foreground uppercase">{t('ld.ops_problem_tag')}</span>
          <ol className="mt-3 flex flex-col">
            {OPS_STEPS.map((key, index) => (
              <li key={key} className="flex flex-col">
                <div className="flex items-baseline gap-3">
                  <span className="mono text-[10px] text-muted-foreground">{String(index + 1).padStart(2, '0')}</span>
                  <span className="text-[13px] leading-relaxed">{t(key)}</span>
                </div>
                {index < OPS_STEPS.length - 1 ? (
                  <span aria-hidden="true" className="mono py-1 pl-6 text-[11px] text-muted-foreground">
                    ↓
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        </div>

        <div className="flex flex-col rounded-2xl border border-border bg-muted/40 p-5">
          <span className="mono text-[10px] tracking-[0.2em] text-muted-foreground uppercase">{t('ld.ops_answer_tag')}</span>
          <h4 className="mt-3 text-sm font-semibold tracking-tight">{t('ld.ops_answer_title')}</h4>
          <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{t('ld.ops_answer_body')}</p>
          <p className="mt-auto pt-3 text-[12px] leading-relaxed text-muted-foreground">{t('ld.ops_answer_note')}</p>
        </div>
      </div>
    </div>
  );
}

function Persona({ tag, name, want, fear }: { tag: string; name: string; want: string; fear: string }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-border p-5">
      <span className="mono text-[10px] tracking-[0.2em] text-muted-foreground uppercase">{tag}</span>
      <p className="text-lg font-semibold tracking-tight">{name}</p>
      <dl className="flex flex-col gap-2 text-[13px] leading-relaxed">
        <div className="grid grid-cols-[4.25rem_minmax(0,1fr)] gap-2">
          <dt className="mono pt-0.5 text-[10px] tracking-[0.14em] text-muted-foreground uppercase">{t('ld.who_want')}</dt>
          <dd>{want}</dd>
        </div>
        <div className="grid grid-cols-[4.25rem_minmax(0,1fr)] gap-2">
          <dt className="mono pt-0.5 text-[10px] tracking-[0.14em] text-muted-foreground uppercase">{t('ld.who_fear')}</dt>
          <dd className="text-muted-foreground">{fear}</dd>
        </div>
      </dl>
    </div>
  );
}

/* ────────────────────────────── 五条承诺 ────────────────────────────── */

// 与「关于」页共用同一组文案：承诺只有一份，两处说法不该有分叉。
const PROMISES: Array<{ titleKey: CopyKey; bodyKey: CopyKey }> = [
  { titleKey: 'ab.p1_title', bodyKey: 'ab.p1_body' },
  { titleKey: 'ab.p2_title', bodyKey: 'ab.p2_body' },
  { titleKey: 'ab.p3_title', bodyKey: 'ab.p3_body' },
  { titleKey: 'ab.p4_title', bodyKey: 'ab.p4_body' },
  { titleKey: 'ab.p5_title', bodyKey: 'ab.p5_body' },
];

function Promises() {
  const { t } = useI18n();
  return (
    <ol className="border-t border-border">
      {PROMISES.map((promise, index) => (
        <li key={promise.titleKey} className="group grid grid-cols-[2.5rem_minmax(0,1fr)] gap-4 border-b border-border py-5 transition-colors hover:bg-muted/40 lg:grid-cols-[3.5rem_minmax(0,1fr)]">
          <span className="mono pt-0.5 text-[11px] text-muted-foreground transition-colors group-hover:text-foreground">
            {String(index + 1).padStart(2, '0')}
          </span>
          <div>
            <h3 className="text-sm font-semibold tracking-tight">{t(promise.titleKey)}</h3>
            <p className="mt-1.5 max-w-3xl text-[13px] leading-relaxed text-muted-foreground">{t(promise.bodyKey)}</p>
          </div>
        </li>
      ))}
    </ol>
  );
}

/* ────────────────────────────── 两种身份 ────────────────────────────── */

function IdentityLanes() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Lane
          tag={t('ld.id_sig_tag')}
          path="/api/v1/*"
          cred={t('ld.id_sig_cred')}
          can={t('ld.id_sig_use')}
          cannot={t('ld.id_sig_limit')}
        />
        <Lane
          tag={t('ld.id_token_tag')}
          path="/v1/*"
          cred={t('ld.id_token_cred')}
          can={t('ld.id_token_use')}
          cannot={t('ld.id_token_limit')}
        />
      </div>
      <p className="max-w-3xl text-[13px] leading-relaxed text-muted-foreground">{t('ld.id_note')}</p>
    </div>
  );
}

function Lane({ tag, path, cred, can, cannot }: { tag: string; path: string; cred: string; can: string; cannot: string }) {
  return (
    <div className="rounded-2xl border border-border p-5">
      <div className="flex items-center justify-between gap-2">
        <span className="mono text-[10px] tracking-[0.2em] text-muted-foreground uppercase">{tag}</span>
        <code className="mono rounded-md border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">{path}</code>
      </div>
      <p className="mt-3 text-lg leading-tight font-semibold tracking-tight">{cred}</p>
      <ul className="mt-4 flex flex-col gap-2 text-[13px]">
        <li className="flex items-start gap-2">
          <CheckIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>{can}</span>
        </li>
        <li className="flex items-start gap-2 text-muted-foreground">
          <XIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>{cannot}</span>
        </li>
      </ul>
    </div>
  );
}

/* ────────────────────────────── 方言矩阵 ────────────────────────────── */

const DIALECTS = ['openai-chat', 'openai-responses', 'anthropic', 'google-gemini'] as const;

const ENTRIES: Array<{ path: string; dialect: (typeof DIALECTS)[number] }> = [
  { path: 'POST /v1/chat/completions', dialect: 'openai-chat' },
  { path: 'POST /v1/responses', dialect: 'openai-responses' },
  { path: 'POST /v1/messages', dialect: 'anthropic' },
  { path: 'POST /v1/models/{model}:generateContent', dialect: 'google-gemini' },
];

function DialectMatrix() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-3">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[620px] border-collapse text-left">
          <thead>
            <tr>
              <th className="pb-2.5 text-[10px] font-normal tracking-[0.18em] text-muted-foreground uppercase">{t('ld.dx_entry')}</th>
              {DIALECTS.map((dialect) => (
                <th key={dialect} className="mono px-1 pb-2.5 text-center text-[10px] font-normal text-muted-foreground">
                  {dialect}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="border-t border-border">
            {ENTRIES.map((entry) => (
              <tr key={entry.path} className="border-b border-border">
                <td className="mono py-2.5 pr-3 text-[11px] whitespace-nowrap">{entry.path}</td>
                {DIALECTS.map((dialect) => (
                  <td key={dialect} className="px-1 py-2">
                    {dialect === entry.dialect ? (
                      <span className="flex h-7 items-center justify-center rounded-md bg-primary text-[10px] font-medium text-primary-foreground">
                        {t('ld.dx_pass')}
                      </span>
                    ) : (
                      <span className="flex h-7 items-center justify-center rounded-md border border-dashed border-border text-[10px] text-muted-foreground">
                        {t('ld.dx_bridge')}
                      </span>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-primary" />
          {t('ld.dx_legend_pass')}
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm border border-dashed border-muted-foreground" />
          {t('ld.dx_legend_bridge')}
        </span>
      </div>
    </div>
  );
}

/* ────────────────────────────── 代码 ────────────────────────────── */

const SNIPPETS: Array<{ id: string; label: string; code: string }> = [
  {
    id: 'openai',
    label: 'OpenAI SDK · curl',
    code: `curl https://norm.ntnl.io/v1/chat/completions \\
  -H "Authorization: Bearer sk-norm-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hi"}]}'`,
  },
  {
    id: 'anthropic',
    label: 'Anthropic SDK',
    code: `curl https://norm.ntnl.io/v1/messages \\
  -H "x-api-key: sk-norm-…" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"claude-sonnet-4-20250514","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'`,
  },
  {
    id: 'gemini',
    label: 'Google Gemini SDK',
    code: `curl "https://norm.ntnl.io/v1/models/gemini-2.0-flash:generateContent" \\
  -H "x-goog-api-key: sk-norm-…" \\
  -H "Content-Type: application/json" \\
  -d '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}'`,
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    code: `export ANTHROPIC_BASE_URL=https://norm.ntnl.io
export ANTHROPIC_API_KEY=sk-norm-…
claude`,
  },
];

function CodeSection() {
  const { t } = useI18n();
  const [active, setActive] = useState(SNIPPETS[0].id);
  const [copied, setCopied] = useState(false);
  const snippet = SNIPPETS.find((item) => item.id === active) ?? SNIPPETS[0];

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(snippet.code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 剪贴板被拒时不给假反馈：按钮就停在「复制」上。
    }
  }, [snippet.code]);

  return (
    <section className="scroll-mt-16 border-b border-border">
      <div className="mx-auto grid w-full max-w-6xl gap-8 px-4 py-14 sm:px-6 lg:grid-cols-[180px_minmax(0,1fr)] lg:gap-12 lg:py-20">
        <div className="lg:sticky lg:top-20 lg:self-start">
          <p className="mono text-[11px] tracking-[0.22em] text-muted-foreground">05</p>
          <p className="mt-1 text-[13px] font-medium">{t('ld.nav_call')}</p>
        </div>
        <div className="min-w-0">
          <h2 className="text-[clamp(1.6rem,3.2vw,2.35rem)] leading-[1.1] font-semibold tracking-[-0.035em]">{t('ld.code_title')}</h2>
          <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted-foreground">{t('ld.code_lead')}</p>

          <div className="mt-8 overflow-hidden rounded-xl border border-border bg-muted/50">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-2 py-1.5">
              <div className="flex flex-wrap gap-1">
                {SNIPPETS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActive(item.id)}
                    aria-pressed={item.id === active}
                    className={cn(
                      'rounded-md px-2 py-1 text-[11px] transition-colors',
                      item.id === active ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void copy()}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
              >
                <CopyIcon className="size-3" />
                {copied ? t('action.copied') : t('action.copy')}
              </button>
            </div>
            <pre className="mono overflow-x-auto px-4 py-4 text-[11.5px] leading-[1.8] whitespace-pre">{snippet.code}</pre>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ────────────────────────────── 计费 ────────────────────────────── */

const FEE_ROWS: Array<{ labelKey: CopyKey; value: string }> = [
  { labelKey: 'ld.fee_base', value: '300' },
  { labelKey: 'ld.fee_steady', value: '3,040' },
  { labelKey: 'ld.fee_output_cpu', value: '+400 / KB' },
  { labelKey: 'ld.fee_stream', value: '+60' },
  { labelKey: 'ld.fee_bridge', value: '+100' },
  { labelKey: 'ld.fee_seal', value: '+1,000' },
  { labelKey: 'ld.fee_affinity', value: '+1,000' },
  { labelKey: 'ld.fee_transfer', value: '+1,000' },
];

function FeeTable() {
  const { t } = useI18n();
  return (
    <div className="flex flex-col gap-4">
      <dl className="border-t border-border">
        {FEE_ROWS.map((row) => (
          <div key={row.labelKey} className="flex items-baseline justify-between gap-4 border-b border-border py-2.5">
            <dt className="text-[13px]">{t(row.labelKey)}</dt>
            <dd className="mono shrink-0 text-[13px] tabular-nums text-foreground/85">{row.value}</dd>
          </div>
        ))}
        <div className="flex items-baseline justify-between gap-4 py-2.5 text-muted-foreground">
          <dt className="text-[13px]">{t('ld.fee_unit')}</dt>
          <dd className="mono shrink-0 text-[11px]">nUSD</dd>
        </div>
      </dl>
      <div className="flex flex-col gap-2">
        <p className="mono w-fit rounded-lg border border-border bg-muted/50 px-3 py-1.5 text-[11px]">{t('ld.fee_sum')}</p>
        <p className="max-w-3xl text-[12px] leading-relaxed text-muted-foreground">
          {t('ld.fee_fail')} · {t('ld.fee_floor')}
        </p>
      </div>
    </div>
  );
}

/* ────────────────────────────── 自己跑一遍 ────────────────────────────── */

const ATTEST_COMMANDS = `git clone https://github.com/No-Trade-No-Life/norm && cd norm
pnpm install && pnpm build && pnpm attest`;

function AttestBand() {
  const { t } = useI18n();
  const attestation = useAttestation();
  const data = attestation.data;

  return (
    <section className="border-b border-border bg-[#080808] text-[#ededed] dark:bg-[#131313]">
      <div className="mx-auto grid w-full max-w-6xl gap-10 px-4 py-16 sm:px-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:gap-14 lg:py-20">
        <div className="flex flex-col gap-4">
          <p className="mono text-[10px] tracking-[0.22em] text-white/40 uppercase">07 · attestation</p>
          <h2 className="text-[clamp(1.6rem,3.2vw,2.35rem)] leading-[1.1] font-semibold tracking-[-0.035em]">{t('ld.at_title')}</h2>
          <p className="max-w-lg text-sm leading-relaxed text-white/60">{t('ld.at_lead')}</p>
          <Link
            to="/attestation"
            className="inline-flex w-fit items-center gap-1.5 text-[12px] text-white/80 underline-offset-4 hover:text-white hover:underline"
          >
            {t('ld.at_open')}
            <ArrowUpRightIcon className="size-3.5" />
          </Link>
        </div>

        <div className="flex min-w-0 flex-col gap-3">
          <pre className="mono overflow-x-auto rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3.5 text-[11.5px] leading-[1.9] whitespace-pre text-white/85">
            {ATTEST_COMMANDS}
          </pre>
          <dl className="mono grid gap-1.5 rounded-xl border border-white/10 px-4 py-3 text-[11px]">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-white/40">source_sha256</dt>
              <dd className="truncate text-white/85" title={data?.source_sha256 ?? undefined}>
                {attestation.isError ? t('ld.proof_failed') : (data?.source_sha256 ?? t('ld.proof_pending'))}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-white/40">assets_sha256</dt>
              <dd className="truncate text-white/85" title={data?.assets_sha256 ?? undefined}>
                {attestation.isError ? t('ld.proof_failed') : (data?.assets_sha256 ?? t('ld.proof_pending'))}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-white/40">built_at</dt>
              <dd className="text-white/85">{data?.built_at ?? t('ld.proof_pending')}</dd>
            </div>
          </dl>
        </div>
      </div>
    </section>
  );
}

/* ────────────────────────────── 防什么 / 不防什么 ────────────────────────────── */

const DEFENDED: CopyKey[] = ['ld.no_d1', 'ld.no_replay', 'ld.no_dest', 'ld.no_code'];
const NOT_DEFENDED: CopyKey[] = ['ld.no_master', 'ld.no_runtime', 'ld.no_trusted'];

function DefendSection() {
  const { t } = useI18n();
  return (
    <section className="border-b border-border">
      <div className="mx-auto grid w-full max-w-6xl gap-8 px-4 py-14 sm:px-6 lg:grid-cols-[180px_minmax(0,1fr)] lg:gap-12 lg:py-20">
        <div className="lg:sticky lg:top-20 lg:self-start">
          <p className="mono text-[11px] tracking-[0.22em] text-muted-foreground">08</p>
          <p className="mt-1 text-[13px] font-medium">{t('ld.no_label')}</p>
        </div>
        <div className="min-w-0">
          <h2 className="text-[clamp(1.6rem,3.2vw,2.35rem)] leading-[1.1] font-semibold tracking-[-0.035em]">{t('ld.no_title')}</h2>
          <div className="mt-8 grid gap-4 md:grid-cols-2">
            <div className="rounded-2xl border border-border p-5">
              <h3 className="mono text-[10px] tracking-[0.2em] text-muted-foreground uppercase">{t('ld.no_defend')}</h3>
              <ul className="mt-3 flex flex-col gap-2.5 text-[13px] leading-relaxed">
                {DEFENDED.map((key) => (
                  <li key={key} className="flex items-start gap-2">
                    <CheckIcon className="mt-0.5 size-3.5 shrink-0" />
                    <span>{t(key)}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="rounded-2xl border border-dashed border-border p-5">
              <h3 className="mono text-[10px] tracking-[0.2em] text-muted-foreground uppercase">{t('ld.no_not')}</h3>
              <ul className="mt-3 flex flex-col gap-2.5 text-[13px] leading-relaxed text-muted-foreground">
                {NOT_DEFENDED.map((key) => (
                  <li key={key} className="flex items-start gap-2">
                    <XIcon className="mt-0.5 size-3.5 shrink-0" />
                    <span>{t(key)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ────────────────────────────── 页脚 ────────────────────────────── */

const FOOTER_LINKS: Array<{ titleKey: CopyKey; items: Array<{ labelKey: CopyKey; to?: string; href?: string }> }> = [
  {
    titleKey: 'ld.footer_console',
    items: [
      { labelKey: 'nav.market', to: '/market' },
      { labelKey: 'nav.chat', to: '/chat' },
      { labelKey: 'nav.images', to: '/images' },
      { labelKey: 'nav.web_search', to: '/web-search' },
      { labelKey: 'nav.provenance', to: '/provenance' },
      { labelKey: 'nav.models', to: '/models' },
      { labelKey: 'nav.usage', to: '/usage' },
    ],
  },
  {
    titleKey: 'ld.footer_trust',
    items: [
      { labelKey: 'nav.attestation', to: '/attestation' },
      { labelKey: 'nav.about', to: '/about' },
      { labelKey: 'ld.footer_source', href: REPO },
      { labelKey: 'ld.footer_docs', href: `${REPO}#readme` },
    ],
  },
];

function Footer() {
  const { t } = useI18n();
  return (
    <footer>
      <div className="mx-auto grid w-full max-w-6xl gap-10 px-4 py-12 sm:px-6 md:grid-cols-[minmax(0,1.6fr)_repeat(2,minmax(0,1fr))]">
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-2">
            <Logo className="size-6 text-foreground" />
            <span className="text-sm font-semibold tracking-tight">Norm</span>
            <span className="text-[11px] text-muted-foreground">{t('app.tagline')}</span>
          </div>
          <p className="max-w-xs text-[12px] leading-relaxed text-muted-foreground">{t('ld.footer_note')}</p>
        </div>
        {FOOTER_LINKS.map((group) => (
          <div key={group.titleKey} className="flex flex-col gap-2">
            <p className="mono text-[10px] tracking-[0.2em] text-muted-foreground uppercase">{t(group.titleKey)}</p>
            <ul className="flex flex-col gap-1.5 text-[12px]">
              {group.items.map((item) => (
                <li key={item.labelKey}>
                  {item.to ? (
                    <Link to={item.to} className="text-foreground/75 underline-offset-4 hover:text-foreground hover:underline">
                      {t(item.labelKey)}
                    </Link>
                  ) : (
                    <a href={item.href} target="_blank" rel="noreferrer" className="text-foreground/75 underline-offset-4 hover:text-foreground hover:underline">
                      {t(item.labelKey)}
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="border-t border-border">
        <div className="mono mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-2 px-4 py-4 text-[10px] text-muted-foreground sm:px-6">
          <span>© 2026 Norm · NormAI Next</span>
          <span>norm.ntnl.io</span>
        </div>
      </div>
    </footer>
  );
}
