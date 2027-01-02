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
import { VendorLogo } from '../components/vendor-logo';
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
import { bytes, perMillion, shortHash, usd } from '../lib/format';
import { deriveLiveBenchmark, formatCompareUsd, formatMultiple } from '../lib/compare-benchmark';
import { applyRateBps, buildPublicHighlights, formatBpsPercent, formatDiscount } from '../lib/market';
import { hostDisplayName } from '../lib/host-catalog';
import { vendorLabel } from '../lib/labels';
import { cn } from '../lib/utils';
import { useAttestation, useGasEpochs, usePricing, usePublicMarket, usePublicStats } from '../queries';
import { useTheme } from '../theme';

const REPO = 'https://github.com/No-Trade-No-Life/norm';

/**
 * 首页是 LandingPage，不是控制台的第一页：到这里的人可能只是想知道这是什么、
 * 现在市场上多少钱，所以它不挂侧栏、不等登录、不渲染任何需要身份的东西——
 * 唯一的网络请求都是公开只读接口（盘口、全站统计、发布证明）。
 *
 * 这一版把叙事重心放在「市场」上：首屏先摊开盘口，再说明它同时还能当个人
 * 订阅 / API Key 的自用托管网关（不上架、只给自己）。
 */
export function LandingPage() {
  return (
    <div className="lp min-h-svh bg-background text-foreground">
      <LandingNav />
      <main>
        <Hero />
        <StatsBand />
        <UseCasesBand />
        <LiveMarketBand />
        <CompareSection />
        <ModesSection />
        <ArchSection />
        <EconSection />
        <TrustSection />
      </main>
      <Footer />
    </div>
  );
}

/* ────────────────────────────── 导航 ────────────────────────────── */

export type LandingNavItem = { id: string; labelKey: CopyKey };

const NAV: LandingNavItem[] = [
  { id: 'use-cases', labelKey: 'ld.nav_cases' },
  { id: 'market', labelKey: 'ld.nav_market' },
  { id: 'compare', labelKey: 'ld.nav_compare' },
  { id: 'modes', labelKey: 'ld.nav_modes' },
  { id: 'pricing', labelKey: 'ld.nav_fee' },
  { id: 'trust', labelKey: 'ld.footer_trust' },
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
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="inline-flex size-10 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            aria-label={t('common.language')}
          />
        }
      >
        <LanguagesIcon className="size-[18px]" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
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

export function LandingNav({ navItems = NAV }: { navItems?: LandingNavItem[] } = {}) {
  const { t } = useI18n();
  const { theme, toggle } = useTheme();
  const navigate = useNavigate();

  return (
    <header className="sticky top-0 z-40 border-b border-border bg-background/85 backdrop-blur-md">
      <div className="mx-auto flex h-[4.5rem] w-full max-w-7xl items-center gap-3 px-6 lg:px-10">
        <Link to="/" className="flex shrink-0 items-center gap-2.5 rounded-lg" aria-label="Norm">
          <Logo className="size-8 text-foreground" />
          <span className="text-lg font-semibold tracking-tight">Norm</span>
        </Link>

        <nav className="ml-8 hidden items-center gap-1 lg:flex">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => jumpTo(item.id)}
              className="rounded-lg px-3 py-2 text-[15px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              {t(item.labelKey)}
            </button>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-1.5">
          <LanguageMenu />
          <button
            type="button"
            onClick={toggle}
            aria-label={t('action.toggle_theme')}
            className="inline-flex size-10 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {theme === 'dark' ? <SunIcon className="size-[18px]" /> : <MoonIcon className="size-[18px]" />}
          </button>
          <span className="hidden md:block">
            <a href={REPO} target="_blank" rel="noreferrer" className={cn(buttonVariants({ variant: 'ghost' }), 'h-10 px-3 text-[15px]')}>
              <GithubMark className="size-4" />
              {t('ld.cta_source')}
            </a>
          </span>
          <button
            type="button"
            onClick={() => navigate('/market')}
            className={cn(buttonVariants({ size: 'default' }), 'h-10 px-4 text-[15px]')}
          >
            {t('ld.cta_console')}
            <ArrowRightIcon className="size-4" />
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
      <div className="relative mx-auto grid w-full max-w-7xl items-center gap-14 px-6 pt-16 pb-20 sm:px-8 lg:grid-cols-[minmax(0,1.06fr)_minmax(0,0.94fr)] lg:gap-10 lg:px-10 lg:pt-24 lg:pb-28">
        <div>
          <p className="lp-rise mono text-[12px] tracking-[0.26em] text-muted-foreground uppercase">
            {t('ld.eyebrow')}
          </p>
          <h1
            className="lp-rise mt-6 text-[clamp(2.9rem,6vw,5rem)] leading-[1.02] font-semibold tracking-[-0.045em] [word-break:keep-all]"
            style={{ animationDelay: '60ms' }}
          >
            {t('ld.title')}
          </h1>
          <p
            className="lp-rise mt-7 max-w-xl text-[17px] leading-[1.75] text-muted-foreground lg:text-[19px] lg:leading-[1.8]"
            style={{ animationDelay: '120ms' }}
          >
            {t('ld.lead')}
          </p>

          <div className="lp-rise mt-9 flex flex-wrap items-center gap-3" style={{ animationDelay: '180ms' }}>
            <button
              type="button"
              onClick={() => navigate('/providers')}
              className={cn(buttonVariants({ size: 'lg' }), 'h-12 rounded-xl px-6 text-[16px]')}
            >
              {t('ld.cta_gateway')}
              <ArrowRightIcon className="size-4" />
            </button>
            <button
              type="button"
              onClick={() => navigate('/market')}
              className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'h-12 rounded-xl px-6 text-[16px]')}
            >
              {t('ld.cta_console')}
            </button>
          </div>
          <div className="lp-rise mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-[14px] leading-relaxed text-muted-foreground" style={{ animationDelay: '220ms' }}>
            <span>{t('ld.cta_note')}</span>
            <button
              type="button"
              onClick={() => jumpTo('use-cases')}
              className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
            >
              {t('ld.hero_cases_jump')}
              <ArrowRightIcon className="size-3.5" />
            </button>
          </div>

          <ProofStrip />
        </div>

        <NormRing
          labelTop={t('ld.ring_label_top')}
          labelBottom={t('ld.ring_label_bottom')}
          coreSub={t('ld.ring_core_sub')}
          caption={t('ld.ring_caption')}
        />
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
    <div className="lp-rise mt-10 max-w-xl rounded-2xl border border-border bg-card/70" style={{ animationDelay: '260ms' }}>
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
        <span className="mono text-[12px] tracking-[0.18em] text-muted-foreground uppercase">{t('ld.proof_label')}</span>
        <Link
          to="/attestation"
          className="inline-flex items-center gap-1 text-[13px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {t('ld.proof_action')}
          <ArrowUpRightIcon className="size-3.5" />
        </Link>
      </div>
      <dl className="mono grid gap-1.5 px-4 py-3 text-[13px]">
        {attestation.isError ? (
          <p className="text-destructive">{t('ld.proof_failed')}</p>
        ) : (
          <>
            <Row label={t('ld.proof_source')} value={data ? shortHash(data.source_sha256) : t('ld.proof_pending')} title={data?.source_sha256 ?? undefined} />
            <Row label={t('ld.proof_assets')} value={data ? shortHash(data.assets_sha256) : t('ld.proof_pending')} title={data?.assets_sha256 ?? undefined} />
            <Row label={t('ld.proof_commit')} value={data?.commit ? data.commit.slice(0, 7) : t('ld.proof_pending')} title={data?.commit ?? undefined} />
            <Row label={t('ld.proof_built')} value={data?.built_at ?? t('ld.proof_pending')} />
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

/**
 * 首屏的 Norm 环：品牌标记（与 Logo 同一比例）站在正中，外面套两层反向旋转的
 * 刻度盘与一条扫过的光弧，最外圈是往四面八方流出的请求光束。
 *
 * 只画形状、只借 `currentColor` 与主题灰阶，不引入第二种颜色；环本身不做位移，
 * 位移一律交给 prefers-reduced-motion 关掉的那几个 CSS 动画。
 */
function NormRing({
  labelTop,
  labelBottom,
  coreSub,
  caption,
}: {
  labelTop: string;
  labelBottom: string;
  coreSub: string;
  caption: string;
}) {
  // 外刻度盘：72 根发丝刻度，长短交替，绕环一圈。
  const ticks = Array.from({ length: 72 }, (_, index) => {
    const angle = (index * 360) / 72;
    const long = index % 6 === 0;
    return { angle, inner: long ? 196 : 208, outer: 224 };
  });
  // 出站光束：八条从环外缘射出去的发丝，方向就是「请求出去」。
  const beams = Array.from({ length: 8 }, (_, index) => {
    const angle = (index * 360) / 8 - 90;
    const rad = (angle * Math.PI) / 180;
    return {
      x1: 280 + 150 * Math.cos(rad),
      y1: 280 + 150 * Math.sin(rad),
      x2: 280 + 236 * Math.cos(rad),
      y2: 280 + 236 * Math.sin(rad),
      index,
    };
  });

  return (
    <figure className="lp-rise m-0 flex flex-col items-center gap-4" style={{ animationDelay: '140ms' }}>
      <p className="mono text-[12px] tracking-[0.24em] text-muted-foreground uppercase">{labelTop}</p>

      <svg
        viewBox="0 0 560 560"
        className="w-full max-w-[520px] text-foreground"
        role="img"
        aria-label={`${labelTop} / ${labelBottom}`}
      >
        <defs>
          <linearGradient id="lp-sweep" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0.45" />
          </linearGradient>
        </defs>

        {/* 呼吸环：两圈错开半个周期，说明这是一个「一直在这」的引擎 */}
        <circle cx="280" cy="280" r="150" fill="none" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1.25" className="lp-pulse-ring" />
        <circle cx="280" cy="280" r="150" fill="none" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1.25" className="lp-pulse-ring-delay" />

        {/* 外刻度盘（反向慢转） */}
        <g className="lp-orbit-ccw" stroke="currentColor" strokeOpacity="0.28" strokeWidth="1.25">
          {ticks.map((tick) => (
            <line
              key={tick.angle}
              x1={280 + tick.inner * Math.cos(((tick.angle - 90) * Math.PI) / 180)}
              y1={280 + tick.inner * Math.sin(((tick.angle - 90) * Math.PI) / 180)}
              x2={280 + tick.outer * Math.cos(((tick.angle - 90) * Math.PI) / 180)}
              y2={280 + tick.outer * Math.sin(((tick.angle - 90) * Math.PI) / 180)}
            />
          ))}
        </g>

        {/* 外侧发丝圆（正向慢转），带两个卫星点 */}
        <g className="lp-orbit-cw">
          <circle cx="280" cy="280" r="180" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.25" strokeDasharray="2 10" />
          <circle cx="280" cy="100" r="3.5" fill="currentColor" fillOpacity="0.55" />
          <circle cx="280" cy="460" r="2.5" fill="currentColor" fillOpacity="0.35" />
        </g>

        {/* 出站光束：八向虚线沿半径流动 */}
        <g stroke="currentColor" strokeOpacity="0.5" strokeWidth="1.5" strokeLinecap="round">
          {beams.map((beam) => (
            <line
              key={beam.index}
              x1={beam.x1}
              y1={beam.y1}
              x2={beam.x2}
              y2={beam.y2}
              className="lp-beam"
              style={{ animationDelay: `${beam.index * 0.22}s` }}
            />
          ))}
        </g>

        {/* 扫过的光弧（9 秒一圈），一条就这么一点亮，够指认「在转」 */}
        <circle
          cx="280"
          cy="280"
          r="120"
          fill="none"
          stroke="url(#lp-sweep)"
          strokeWidth="2"
          strokeDasharray="170 585"
          strokeLinecap="round"
          className="lp-sweep"
        />

        {/* 内圈虚线（反向），把视线收进环里 */}
        <circle
          cx="280"
          cy="280"
          r="58"
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.22"
          strokeWidth="1.25"
          strokeDasharray="1 7"
          className="lp-orbit-ccw"
        />

        {/* 环本体：与 Logo 同一比例（r / stroke ≈ 2.17）。
            环里只留字标——内孔只有 ~134 宽，再塞一行小字会横穿环带、两头被白色吃掉。 */}
        <circle cx="280" cy="280" r="88" fill="none" stroke="currentColor" strokeWidth="42" />
        <text x="280" y="294" textAnchor="middle" fontSize="38" fontWeight="600" letterSpacing="0.5" fill="currentColor">
          Norm
        </text>
        {/* 环外的定位标记：四角的内向刻度，指明这是被框住的引擎而不是漂浮的装饰 */}
        <g stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.5">
          <path d="M280 32 v18" />
          <path d="M280 510 v18" />
          <path d="M32 280 h18" />
          <path d="M510 280 h18" />
        </g>
        <text x="280" y="486" textAnchor="middle" fontSize="11" letterSpacing="3.2" fill="currentColor" fillOpacity="0.45" className="mono">
          {coreSub}
        </text>
      </svg>

      <p className="mono text-[12px] tracking-[0.24em] text-muted-foreground uppercase">{labelBottom}</p>
      <figcaption className="mt-1 max-w-md text-center text-[14px] leading-relaxed text-muted-foreground">{caption}</figcaption>
    </figure>
  );
}

/* ────────────────────────────── 数字条 ────────────────────────────── */

const STATS: Array<{ value: string; titleKey: CopyKey; subKey: CopyKey }> = [
  { value: '0%', titleKey: 'ld.stat_cut_title', subKey: 'ld.stat_cut_sub' },
  { value: '0', titleKey: 'ld.stat_body_title', subKey: 'ld.stat_body_sub' },
  { value: '4', titleKey: 'ld.stat_dialect_title', subKey: 'ld.stat_dialect_sub' },
  { value: '1.0×', titleKey: 'ld.stat_gas_title', subKey: 'ld.stat_gas_sub' },
];

function StatsBand() {
  const { t } = useI18n();
  return (
    <section className="border-b border-border">
      <dl className="mx-auto grid w-full max-w-7xl grid-cols-1 divide-y divide-border px-6 sm:grid-cols-2 sm:divide-x lg:grid-cols-4 lg:px-10">
        {STATS.map((stat) => (
          <div key={stat.titleKey} className="flex flex-col gap-2 py-10 sm:px-8 lg:py-12">
            <dt className="text-[14px] font-medium tracking-wide text-muted-foreground">{t(stat.titleKey)}</dt>
            <dd className="text-[clamp(2.6rem,4.4vw,3.6rem)] leading-none font-semibold tracking-[-0.03em] tabular-nums">
              {stat.value}
            </dd>
            <p className="mt-1 text-[14px] leading-relaxed text-muted-foreground">{t(stat.subKey)}</p>
          </div>
        ))}
      </dl>
    </section>
  );
}

/* ────────────────────────────── 章节骨架 ────────────────────────────── */

function SectionHead({
  kickerKey,
  titleKey,
  leadKey,
  id,
}: {
  kickerKey: CopyKey;
  titleKey: CopyKey;
  leadKey?: CopyKey;
  id?: string;
}) {
  const { t } = useI18n();
  return (
    <div id={id} className="scroll-mt-24">
      <p className="mono text-[12px] tracking-[0.24em] text-muted-foreground uppercase">{t(kickerKey)}</p>
      <h2 className="mt-4 max-w-4xl text-[clamp(1.9rem,3.4vw,3rem)] leading-[1.1] font-semibold tracking-[-0.035em] [word-break:keep-all]">
        {t(titleKey)}
      </h2>
      {leadKey ? (
        <p className="mt-5 max-w-3xl text-[16px] leading-[1.75] text-muted-foreground lg:text-[17px]">
          {t(leadKey)}
        </p>
      ) : null}
    </div>
  );
}

function Section({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <section className={cn('border-b border-border', className)}>
      <div className="mx-auto w-full max-w-7xl px-6 py-20 sm:px-8 lg:px-10 lg:py-28">{children}</div>
    </section>
  );
}

/* ────────────────────────────── Q3 场景入口（60 秒上手） ────────────────────────────── */

const USE_CASES: Array<{
  tagKey: CopyKey;
  titleKey: CopyKey;
  bodyKey: CopyKey;
  ctaKey: CopyKey;
  guideKey: CopyKey;
  to: string;
  guideHref: string;
  snippet: string;
}> = [
  {
    tagKey: 'ld.uc1_tag',
    titleKey: 'ld.uc1_title',
    bodyKey: 'ld.uc1_body',
    ctaKey: 'ld.uc1_cta',
    guideKey: 'ld.uc1_guide',
    to: '/providers?guide=byok',
    guideHref: '/use-cases/claude-code-copilot/',
    snippet: `export ANTHROPIC_BASE_URL=https://norm.ntnl.io
export ANTHROPIC_API_KEY=sk-norm-…
claude`,
  },
  {
    tagKey: 'ld.uc2_tag',
    titleKey: 'ld.uc2_title',
    bodyKey: 'ld.uc2_body',
    ctaKey: 'ld.uc2_cta',
    guideKey: 'ld.uc2_guide',
    to: '/consumers?guide=byok',
    guideHref: '/use-cases/agent-spend-cap/',
    snippet: `curl https://norm.ntnl.io/v1/consumer \\
  -H "Authorization: Bearer sk-norm-…"
# -> { enabled, budget_nanos, spent_nanos, models }`,
  },
  {
    tagKey: 'ld.uc3_tag',
    titleKey: 'ld.uc3_title',
    bodyKey: 'ld.uc3_body',
    ctaKey: 'ld.uc3_cta',
    guideKey: 'ld.uc3_guide',
    to: '/provenance?guide=buy',
    guideHref: '/use-cases/',
    snippet: `# Own upstream routes first (Gas fronted)
# Overflow -> cheapest trusted ask <= BUY LIMIT
# Above cap -> 409 buy_limit_exceeded`,
  },
];

function UseCasesBand() {
  const { t } = useI18n();
  const navigate = useNavigate();

  return (
    <Section>
      <SectionHead id="use-cases" kickerKey="ld.uc_kicker" titleKey="ld.uc_title" leadKey="ld.uc_lead" />

      <div className="mt-12 grid gap-6 lg:grid-cols-3">
        {USE_CASES.map((item) => (
          <div key={item.tagKey} className="flex flex-col rounded-3xl border border-border bg-card p-7 lg:p-8">
            <span className="mono text-[12px] tracking-[0.18em] text-muted-foreground uppercase">{t(item.tagKey)}</span>
            <h3 className="mt-3.5 text-[20px] leading-snug font-semibold tracking-[-0.02em]">{t(item.titleKey)}</h3>
            <p className="mt-3 text-[15px] leading-[1.7] text-muted-foreground">{t(item.bodyKey)}</p>
            <pre className="mono mt-5 overflow-x-auto rounded-xl border border-border bg-muted/50 px-4 py-3 text-[12.5px] leading-[1.75] whitespace-pre text-foreground/85">
              {item.snippet}
            </pre>
            <div className="mt-auto flex flex-wrap items-center justify-between gap-3 pt-6">
              <button
                type="button"
                onClick={() => navigate(item.to)}
                className={cn(buttonVariants({ size: 'sm' }), 'h-9 rounded-lg px-4 text-[14px]')}
              >
                {t(item.ctaKey)}
                <ArrowRightIcon className="size-3.5" />
              </button>
              <a
                href={item.guideHref}
                className="inline-flex items-center gap-1 text-[14px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                {t(item.guideKey)}
                <ArrowUpRightIcon className="size-3.5" />
              </a>
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}

/* ────────────────────────────── 实时盘口 ────────────────────────────── */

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
    <Section className="bg-muted/25">
      <div id="market" className="scroll-mt-24">
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="relative flex size-2.5">
                <span className="absolute inline-flex size-2.5 animate-ping rounded-full bg-foreground/40" />
                <span className="relative inline-flex size-2.5 rounded-full bg-foreground" />
              </span>
              <span className="mono text-[12px] tracking-[0.24em] text-muted-foreground uppercase">{t('ld.mk_bar_live')}</span>
              <span className="mono text-[12px] tracking-[0.16em] text-muted-foreground uppercase">· {t('ld.mk_kicker')}</span>
            </div>
            <h2 className="mt-4 text-[clamp(1.9rem,3.4vw,3rem)] leading-[1.1] font-semibold tracking-[-0.035em] [word-break:keep-all]">
              {t('ld.mk_title')}
            </h2>
            <p className="mt-4 max-w-3xl text-[16px] leading-[1.75] text-muted-foreground lg:text-[17px]">
              {t('ld.mk_lead')}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={() => navigate('/market')} className={cn(buttonVariants({ size: 'lg' }), 'h-11 rounded-xl px-5 text-[15px]')}>
              {t('ld.mk_open')}
              <ArrowRightIcon className="size-4" />
            </button>
            <button
              type="button"
              onClick={() => navigate('/providers')}
              className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'h-11 rounded-xl px-5 text-[15px]')}
            >
              {t('ld.mk_sell')}
            </button>
          </div>
        </div>

        {/* 全站摘要：四个数字，横着摆一排 */}
        <dl className="mt-10 grid grid-cols-2 gap-y-6 border-y border-border py-6 lg:grid-cols-4">
          {[
            { value: totalModels, labelKey: 'ld.mk_metric_models' as CopyKey },
            { value: totalAsks, labelKey: 'ld.mk_metric_asks' as CopyKey },
            { value: totalSellers, labelKey: 'ld.mk_metric_sellers' as CopyKey },
            {
              value: stats.data ? usd(stats.data.token_spend_nanos) : '—',
              labelKey: 'ld.mk_metric_volume' as CopyKey,
            },
          ].map((item) => (
            <div key={item.labelKey} className="flex flex-col gap-1">
              <dd className="text-[clamp(1.75rem,2.6vw,2.35rem)] leading-none font-semibold tracking-[-0.03em] tabular-nums">
                {item.value === 0 ? '—' : item.value}
              </dd>
              <dt className="text-[14px] text-muted-foreground">{t(item.labelKey)}</dt>
            </div>
          ))}
        </dl>

        {/* 盘口表：行高放宽、字号拉大，模型名与报价都能一眼读清 */}
        <div className="mt-8 overflow-hidden rounded-2xl border border-border bg-card">
          {market.isPending ? (
            <div className="grid divide-y divide-border">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="flex items-center justify-between px-6 py-5">
                  <span className="h-4 w-52 animate-pulse rounded bg-muted" />
                  <span className="h-4 w-28 animate-pulse rounded bg-muted" />
                </div>
              ))}
            </div>
          ) : highlights.length === 0 ? (
            <p className="px-6 py-14 text-center text-[15px] text-muted-foreground">{t('ld.mk_empty')}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[840px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-border text-[12px] tracking-[0.14em] text-muted-foreground uppercase">
                    <th className="px-6 py-4 font-medium">{t('mk.col_model')}</th>
                    <th className="px-6 py-4 text-right font-medium">{t('mk.col_best_ask')}</th>
                    <th className="px-6 py-4 text-right font-medium">{t('mk.col_official')}</th>
                    <th className="px-6 py-4 text-right font-medium whitespace-nowrap">{t('mk.col_volume')}</th>
                    <th className="px-6 py-4 text-right font-medium">{t('mk.col_depth')}</th>
                    <th className="px-6 py-4 text-right font-medium">{t('ld.mk_col_action')}</th>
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
                        className="cursor-pointer transition-colors hover:bg-muted/50"
                      >
                        <td className="px-6 py-4">
                          <div className="flex items-center gap-3">
                            <VendorLogo vendor={item.model.vendor} className="size-[18px]" />
                            <div className="min-w-0">
                              <div className="truncate font-mono text-[15px] font-medium">{item.model.id}</div>
                              <div className="mt-0.5 text-[13px] text-muted-foreground">
                                {vendorLabel(item.model.vendor, lang)}
                                {item.hosts.length > 0 ? ` · ${item.hosts.slice(0, 2).map((h) => hostDisplayName(h, lang)).join(', ')}` : ''}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-6 py-4 text-right">
                          <div className="inline-flex items-center justify-end gap-2">
                            <span className="font-mono text-[16px] font-semibold tabular-nums">
                              {formatBpsPercent(item.bestAskBps)}
                            </span>
                            {item.discountPct > 0 ? (
                              <span className="mono rounded bg-primary px-2 py-0.5 text-[12px] font-medium text-primary-foreground tabular-nums">
                                {formatDiscount(item.bestAskBps)}
                              </span>
                            ) : null}
                          </div>
                          {effIn !== null && effOut !== null ? (
                            <div className="mt-1 font-mono text-[13px] text-muted-foreground tabular-nums">
                              {perMillion(effIn)} / {perMillion(effOut)}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-6 py-4 text-right">
                          <div className="font-mono text-[15px] text-muted-foreground tabular-nums">
                            {official ? `${perMillion(official.input)} / ${perMillion(official.output)}` : '—'}
                          </div>
                          <div className="mt-1 text-[12px] tracking-[0.1em] text-muted-foreground/70 uppercase">
                            {t('ld.mk_official_tag')}
                          </div>
                        </td>
                        <td className="px-6 py-4 text-right">
                          <span className="font-mono text-[15px] font-medium tabular-nums">
                            {item.volumeNanos > 0 ? usd(item.volumeNanos) : '—'}
                          </span>
                        </td>
                        <td className="px-6 py-4 text-right">
                          <span className="font-mono text-[15px] tabular-nums">{item.askCount}</span>
                          <span className="ml-1 text-[13px] text-muted-foreground">{t('mk.asks_unit')}</span>
                        </td>
                        <td className="px-6 py-4 text-right">
                          <span className="inline-flex items-center gap-1.5 text-[14px] font-medium underline-offset-4 hover:underline">
                            {t('ld.mk_set_limit')}
                            <ArrowUpRightIcon className="size-3.5" />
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

        <p className="mt-4 text-[14px] text-muted-foreground">{t('ld.mk_bar_hint')}</p>
      </div>
    </Section>
  );
}

/* ────────────────────────────── Q1 相对锚点横向对比 ────────────────────────────── */

export const COMPARE_ROWS: Array<{
  dim: CopyKey;
  norm: CopyKey;
  agg: CopyKey;
  reseller: CopyKey;
  self: CopyKey;
}> = [
  { dim: 'ld.cmp_r1_dim', norm: 'ld.cmp_r1_norm', agg: 'ld.cmp_r1_agg', reseller: 'ld.cmp_r1_reseller', self: 'ld.cmp_r1_self' },
  { dim: 'ld.cmp_r2_dim', norm: 'ld.cmp_r2_norm', agg: 'ld.cmp_r2_agg', reseller: 'ld.cmp_r2_reseller', self: 'ld.cmp_r2_self' },
  { dim: 'ld.cmp_r3_dim', norm: 'ld.cmp_r3_norm', agg: 'ld.cmp_r3_agg', reseller: 'ld.cmp_r3_reseller', self: 'ld.cmp_r3_self' },
  { dim: 'ld.cmp_r4_dim', norm: 'ld.cmp_r4_norm', agg: 'ld.cmp_r4_agg', reseller: 'ld.cmp_r4_reseller', self: 'ld.cmp_r4_self' },
  { dim: 'ld.cmp_r5_dim', norm: 'ld.cmp_r5_norm', agg: 'ld.cmp_r5_agg', reseller: 'ld.cmp_r5_reseller', self: 'ld.cmp_r5_self' },
  { dim: 'ld.cmp_r6_dim', norm: 'ld.cmp_r6_norm', agg: 'ld.cmp_r6_agg', reseller: 'ld.cmp_r6_reseller', self: 'ld.cmp_r6_self' },
];

function formatCompactCalls(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000).toLocaleString('en-US')}k`;
  return Math.round(value).toLocaleString('en-US');
}

function CompareSection() {
  const { t } = useI18n();
  const stats = usePublicStats();
  const gasEpochs = useGasEpochs(1);
  const live = deriveLiveBenchmark(stats.data, gasEpochs.data);
  const live24h = live.live24h;

  return (
    <Section>
      <SectionHead id="compare" kickerKey="ld.cmp_kicker" titleKey="ld.cmp_title" leadKey="ld.cmp_lead" />

      {/* 实时生产账本证据带：不拿 PPT 估算说话，直接读 /api/v1/stats 与 /api/v1/gas/epochs */}
      <div className="mt-10 overflow-hidden rounded-2xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/35 px-5 py-3">
          <span className="inline-flex items-center gap-2 mono text-[11px] tracking-[0.2em] text-muted-foreground uppercase">
            <span className="size-2 rounded-full bg-foreground" />
            {t('ld.cmp_live_tag')}
          </span>
          <Link
            to="/compare"
            className="inline-flex items-center gap-1 text-[13px] font-medium text-foreground underline-offset-4 hover:underline"
          >
            {t('ld.cmp_cta')}
            <ArrowRightIcon className="size-3.5" />
          </Link>
        </div>
        <dl className="grid grid-cols-1 divide-y divide-border sm:grid-cols-2 sm:divide-x lg:grid-cols-4 lg:divide-y-0">
          <div className="flex flex-col gap-1.5 p-5 lg:p-6">
            <dt className="text-[13px] font-medium text-muted-foreground">{t('ld.cmp_m1_label')}</dt>
            <dd className="font-mono text-[clamp(1.6rem,2.4vw,2.15rem)] leading-none font-semibold tracking-tight tabular-nums">
              {formatCompareUsd(live.effectiveGasPerMillionUsd)}
            </dd>
            <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
              {live.lifetimeRequests !== null &&
              live.lifetimeTokenUsd !== null &&
              live.lifetimeGasUsd !== null &&
              live.gasShareOfTokenPct !== null
                ? t('ld.cmp_m1_sub', {
                    requests: live.lifetimeRequests.toLocaleString('en-US'),
                    token: formatCompareUsd(live.lifetimeTokenUsd),
                    gas: formatCompareUsd(live.lifetimeGasUsd),
                    pct: live.gasShareOfTokenPct.toFixed(3),
                  })
                : t('ld.cmp_m1_sub_fallback')}
            </p>
          </div>
          <div className="flex flex-col gap-1.5 p-5 lg:p-6">
            <dt className="text-[13px] font-medium text-muted-foreground">{t('ld.cmp_m2_label')}</dt>
            <dd className="font-mono text-[clamp(1.6rem,2.4vw,2.15rem)] leading-none font-semibold tracking-tight tabular-nums">
              {live24h
                ? `${formatMultiple(live24h.awsUsEastMultiple)}–${formatMultiple(live24h.awsApacMultiple)}`
                : '34×–45×'}
            </dd>
            <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
              {live24h
                ? t('ld.cmp_m2_sub', {
                    egress: bytes(live24h.egressBytes),
                    aws: `${formatCompareUsd(live24h.awsUsEastEgress24hUsd)}–${formatCompareUsd(live24h.awsApacEgress24hUsd)}`,
                    norm: formatCompareUsd(live24h.billedGas24hUsd),
                  })
                : t('ld.cmp_m2_sub_fallback')}
            </p>
          </div>
          <div className="flex flex-col gap-1.5 p-5 lg:p-6">
            <dt className="text-[13px] font-medium text-muted-foreground">{t('ld.cmp_m3_label')}</dt>
            <dd className="font-mono text-[clamp(1.6rem,2.4vw,2.15rem)] leading-none font-semibold tracking-tight tabular-nums">
              {Math.round(live.effectiveCpuMsPerCall)} ms
            </dd>
            <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">{t('ld.cmp_m3_sub')}</p>
          </div>
          <div className="flex flex-col gap-1.5 p-5 lg:p-6">
            <dt className="text-[13px] font-medium text-muted-foreground">{t('ld.cmp_m4_label')}</dt>
            <dd className="font-mono text-[clamp(1.6rem,2.4vw,2.15rem)] leading-none font-semibold tracking-tight tabular-nums">
              {formatCompactCalls(live.oneHourOpsCalls)}
            </dd>
            <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">{t('ld.cmp_m4_sub')}</p>
          </div>
        </dl>
      </div>

      <div className="mt-8 overflow-x-auto rounded-2xl border border-border bg-card">
        <table className="w-full min-w-[820px] border-collapse text-left">
          <thead>
            <tr className="border-b border-border bg-muted/40 text-[12px] tracking-[0.12em] text-muted-foreground uppercase">
              <th className="w-[15%] px-5 py-4 font-medium">{t('ld.cmp_col_dim')}</th>
              <th className="w-[26%] bg-primary/5 px-5 py-4 font-semibold text-foreground">{t('ld.cmp_col_norm')}</th>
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
          </tbody>
        </table>
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-4 text-[14.5px] text-muted-foreground">
        <p className="max-w-2xl">{t('ld.cmp_note')}</p>
        <Link
          to="/compare"
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'h-9 rounded-lg px-4 text-[14px]')}
        >
          {t('ld.cmp_cta')}
          <ArrowRightIcon className="size-3.5" />
        </Link>
      </div>
    </Section>
  );
}

/* ────────────────────────────── 两种模式 ────────────────────────────── */

function ModesSection() {
  const { t } = useI18n();
  const navigate = useNavigate();

  return (
    <Section>
      <SectionHead id="modes" kickerKey="ld.modes_kicker" titleKey="ld.modes_title" leadKey="ld.modes_lead" />

      <div className="mt-12 grid gap-6 lg:grid-cols-2">
        <div className="flex flex-col rounded-3xl border border-border bg-card p-8 lg:p-10">
          <span className="mono text-[12px] tracking-[0.2em] text-muted-foreground uppercase">{t('ld.mode_market_tag')}</span>
          <h3 className="mt-4 text-[clamp(1.4rem,2.2vw,1.85rem)] leading-tight font-semibold tracking-[-0.025em]">
            {t('ld.mode_market_title')}
          </h3>
          <p className="mt-4 text-[15.5px] leading-[1.75] text-muted-foreground">{t('ld.mode_market_body')}</p>
          <ul className="mt-6 flex flex-col gap-3 text-[15px] leading-relaxed">
            {(['ld.mode_market_p1', 'ld.mode_market_p2', 'ld.mode_market_p3'] as CopyKey[]).map((key) => (
              <li key={key} className="flex items-start gap-2.5">
                <CheckIcon className="mt-1 size-4 shrink-0" />
                <span>{t(key)}</span>
              </li>
            ))}
          </ul>
          <div className="mt-8 pt-2">
            <button
              type="button"
              onClick={() => navigate('/market')}
              className={cn(buttonVariants({ size: 'lg' }), 'h-11 rounded-xl px-5 text-[15px]')}
            >
              {t('ld.mode_market_cta')}
              <ArrowRightIcon className="size-4" />
            </button>
          </div>
        </div>

        <div className="flex flex-col rounded-3xl border border-border bg-muted/40 p-8 lg:p-10">
          <span className="mono text-[12px] tracking-[0.2em] text-muted-foreground uppercase">{t('ld.mode_gateway_tag')}</span>
          <h3 className="mt-4 text-[clamp(1.4rem,2.2vw,1.85rem)] leading-tight font-semibold tracking-[-0.025em]">
            {t('ld.mode_gateway_title')}
          </h3>
          <p className="mt-4 text-[15.5px] leading-[1.75] text-muted-foreground">{t('ld.mode_gateway_body')}</p>
          <ul className="mt-6 flex flex-col gap-3 text-[15px] leading-relaxed">
            {(['ld.mode_gateway_p1', 'ld.mode_gateway_p2', 'ld.mode_gateway_p3'] as CopyKey[]).map((key) => (
              <li key={key} className="flex items-start gap-2.5">
                <CheckIcon className="mt-1 size-4 shrink-0" />
                <span>{t(key)}</span>
              </li>
            ))}
          </ul>
          <div className="mt-8 pt-2">
            <button
              type="button"
              onClick={() => navigate('/providers')}
              className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'h-11 rounded-xl px-5 text-[15px]')}
            >
              {t('ld.mode_gateway_cta')}
              <ArrowRightIcon className="size-4" />
            </button>
          </div>
        </div>
      </div>
    </Section>
  );
}

/* ────────────────────────────── 架构与协议 ────────────────────────────── */

function ArchSection() {
  const { t } = useI18n();
  return (
    <Section>
      <SectionHead kickerKey="ld.arch_kicker" titleKey="ld.arch_title" leadKey="ld.arch_lead" />

      <div id="identity" className="mt-16 scroll-mt-24">
        <h3 className="text-[clamp(1.4rem,2.2vw,1.85rem)] leading-tight font-semibold tracking-[-0.025em]">{t('ld.id_title')}</h3>
        <p className="mt-3 max-w-3xl text-[16px] leading-[1.75] text-muted-foreground">{t('ld.id_lead')}</p>
        <IdentityLanes />
      </div>

      <div id="dialects" className="mt-20 scroll-mt-24">
        <h3 className="text-[clamp(1.4rem,2.2vw,1.85rem)] leading-tight font-semibold tracking-[-0.025em]">{t('ld.dx_title')}</h3>
        <p className="mt-3 max-w-3xl text-[16px] leading-[1.75] text-muted-foreground">{t('ld.dx_lead')}</p>
        <DialectMatrix />
      </div>

      <div id="quickstart" className="mt-20 scroll-mt-24">
        <h3 className="text-[clamp(1.4rem,2.2vw,1.85rem)] leading-tight font-semibold tracking-[-0.025em]">{t('ld.code_title')}</h3>
        <p className="mt-3 max-w-3xl text-[16px] leading-[1.75] text-muted-foreground">{t('ld.code_lead')}</p>
        <CodeBlock />
      </div>
    </Section>
  );
}

function IdentityLanes() {
  const { t } = useI18n();
  return (
    <div className="mt-8 flex flex-col gap-5">
      <div className="grid gap-5 md:grid-cols-2">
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
      <p className="max-w-3xl text-[15px] leading-[1.75] text-muted-foreground">{t('ld.id_note')}</p>
    </div>
  );
}

function Lane({ tag, path, cred, can, cannot }: { tag: string; path: string; cred: string; can: string; cannot: string }) {
  return (
    <div className="rounded-2xl border border-border p-7">
      <div className="flex items-center justify-between gap-3">
        <span className="mono text-[12px] tracking-[0.2em] text-muted-foreground uppercase">{tag}</span>
        <code className="mono rounded-md border border-border px-2 py-0.5 text-[12px] text-muted-foreground">{path}</code>
      </div>
      <p className="mt-4 text-[20px] leading-tight font-semibold tracking-tight">{cred}</p>
      <ul className="mt-5 flex flex-col gap-3 text-[15px] leading-relaxed">
        <li className="flex items-start gap-2.5">
          <CheckIcon className="mt-1 size-4 shrink-0" />
          <span>{can}</span>
        </li>
        <li className="flex items-start gap-2.5 text-muted-foreground">
          <XIcon className="mt-1 size-4 shrink-0" />
          <span>{cannot}</span>
        </li>
      </ul>
    </div>
  );
}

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
    <div className="mt-8 flex flex-col gap-4">
      <div className="overflow-x-auto rounded-2xl border border-border">
        <table className="w-full min-w-[720px] border-collapse text-left">
          <thead>
            <tr className="border-b border-border bg-muted/40">
              <th className="px-5 py-4 text-[12px] font-medium tracking-[0.18em] text-muted-foreground uppercase">
                {t('ld.dx_entry')}
              </th>
              {DIALECTS.map((dialect) => (
                <th key={dialect} className="mono px-3 py-4 text-center text-[13px] font-normal text-muted-foreground">
                  {dialect}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {ENTRIES.map((entry) => (
              <tr key={entry.path}>
                <td className="mono px-5 py-4 text-[14px] whitespace-nowrap">{entry.path}</td>
                {DIALECTS.map((dialect) => (
                  <td key={dialect} className="px-3 py-3">
                    {dialect === entry.dialect ? (
                      <span className="flex h-9 items-center justify-center rounded-lg bg-primary text-[13px] font-medium text-primary-foreground">
                        {t('ld.dx_pass')}
                      </span>
                    ) : (
                      <span className="flex h-9 items-center justify-center rounded-lg border border-dashed border-border text-[13px] text-muted-foreground">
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
      <div className="flex flex-col gap-2 text-[14px] text-muted-foreground">
        <span className="flex items-center gap-2">
          <span className="size-2.5 shrink-0 rounded-sm bg-primary" />
          {t('ld.dx_legend_pass')}
        </span>
        <span className="flex items-center gap-2">
          <span className="size-2.5 shrink-0 rounded-sm border border-dashed border-muted-foreground" />
          {t('ld.dx_legend_bridge')}
        </span>
      </div>
    </div>
  );
}

/* ────────────────────────────── 代码片段 ────────────────────────────── */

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

function CodeBlock() {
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
    <div className="mt-8 overflow-hidden rounded-2xl border border-border bg-muted/50">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2.5">
        <div className="flex flex-wrap gap-1">
          {SNIPPETS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActive(item.id)}
              aria-pressed={item.id === active}
              className={cn(
                'rounded-lg px-3 py-1.5 text-[14px] transition-colors',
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
          className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[14px] text-muted-foreground transition-colors hover:text-foreground"
        >
          <CopyIcon className="size-3.5" />
          {copied ? t('action.copied') : t('action.copy')}
        </button>
      </div>
      <pre className="mono overflow-x-auto px-5 py-5 text-[14px] leading-[1.9] whitespace-pre">{snippet.code}</pre>
    </div>
  );
}

/* ────────────────────────────── 计费与承诺 ────────────────────────────── */

// 与「关于」页共用同一组文案：承诺只有一份，两处说法不该有分叉。
const PROMISES: Array<{ titleKey: CopyKey; bodyKey: CopyKey }> = [
  { titleKey: 'ab.p1_title', bodyKey: 'ab.p1_body' },
  { titleKey: 'ab.p2_title', bodyKey: 'ab.p2_body' },
  { titleKey: 'ab.p3_title', bodyKey: 'ab.p3_body' },
  { titleKey: 'ab.p4_title', bodyKey: 'ab.p4_body' },
  { titleKey: 'ab.p5_title', bodyKey: 'ab.p5_body' },
];

function EconSection() {
  const { t } = useI18n();
  const pricing = usePricing();
  const sched = pricing.data?.gas_fee.schedule;
  const ctrl = pricing.data?.gas_fee.controller;

  const baseInvoke = sched?.worker_invocation ?? 300;
  const logEvent = sched?.log_event ?? 10;
  const d1Reads = sched?.d1_reads ?? 5;
  const cpuBase = sched?.cpu_base ?? 560;
  const cpuPerKb = sched?.cpu_per_kb ?? 140;
  const cpuStream = sched?.cpu_stream ?? 60;
  const cpuBridge = sched?.cpu_bridge ?? 100;
  const readSubsidyBps = sched?.read_subsidy_bps ?? ctrl?.read_subsidy_bps ?? 0;
  const d1Write = sched?.d1_row_write ?? 1_000;
  const aeWrite = sched?.ae_write ?? 250;
  const steadyDirect = baseInvoke + logEvent + d1Reads + cpuBase + 2 * d1Write + aeWrite;
  const steadyBase = Math.ceil((steadyDirect * (10_000 + readSubsidyBps)) / 10_000);
  const readSubsidyPct = (readSubsidyBps / 100).toFixed(2);
  const fmt = (n: number) => n.toLocaleString('en-US');

  const feeRows: Array<{ labelKey: CopyKey; value: string }> = [
    { labelKey: 'ld.fee_base', value: fmt(baseInvoke) },
    { labelKey: 'ld.fee_steady', value: fmt(steadyBase) },
    { labelKey: 'ld.fee_read_subsidy', value: `+${readSubsidyPct}% × DirectGas` },
    { labelKey: 'ld.fee_output_cpu', value: `+${fmt(cpuPerKb)} / KB` },
    { labelKey: 'ld.fee_stream', value: `+${fmt(cpuStream)}` },
    { labelKey: 'ld.fee_bridge', value: `+${fmt(cpuBridge)}` },
    { labelKey: 'ld.fee_seal', value: `+${fmt(d1Write)}` },
    { labelKey: 'ld.fee_affinity', value: `+${fmt(d1Write)}` },
    { labelKey: 'ld.fee_transfer', value: `+${fmt(d1Write)}` },
  ];

  const multPct = ((ctrl?.cpu_multiplier_bps ?? 10_000) / 100).toFixed(2);

  return (
    <Section>
      <SectionHead id="pricing" kickerKey="ld.econ_kicker" titleKey="ld.econ_title" leadKey="ld.econ_lead" />

      <div className="mt-12 grid gap-10 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)] lg:gap-16">
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[15px] font-medium tracking-[0.02em]">{t('ld.econ_gas_title')}</h3>
            <Link
              to="/gas"
              className="mono inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2.5 py-0.5 text-[12px] text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
            >
              {t('ld.fee_auto_badge', {
                epoch: ctrl?.epoch_id ?? 0,
                mult: multPct,
                subsidy: `+${readSubsidyPct}%`,
              })}
              <ArrowUpRightIcon className="size-3" />
            </Link>
          </div>
          <dl className="mt-5 border-t border-border">
            {feeRows.map((row) => (
              <div key={row.labelKey} className="flex items-baseline justify-between gap-5 border-b border-border py-3.5">
                <dt className="text-[15px] leading-relaxed">{t(row.labelKey)}</dt>
                <dd className="mono shrink-0 text-[15px] tabular-nums text-foreground/85">{row.value}</dd>
              </div>
            ))}
            <div className="flex items-baseline justify-between gap-5 py-3.5 text-muted-foreground">
              <dt className="text-[15px]">{t('ld.fee_unit')}</dt>
              <dd className="mono shrink-0 text-[13px]">nUSD</dd>
            </div>
          </dl>
          <p className="mono mt-5 w-fit rounded-lg border border-border bg-muted/50 px-3.5 py-2 text-[13px]">{t('ld.fee_sum')}</p>
          <p className="mt-3 text-[14px] leading-relaxed text-muted-foreground">
            {t('ld.fee_fail')} · {t('ld.econ_gas_note')}{' '}
            <Link to="/gas" className="text-foreground underline underline-offset-2">
              {t('ld.fee_epochs_link')}
            </Link>
          </p>
        </div>

        <div>
          <h3 className="text-[15px] font-medium tracking-[0.02em]">{t('ld.econ_promises_title')}</h3>
          <ol className="mt-5 border-t border-border">
            {PROMISES.map((promise, index) => (
              <li
                key={promise.titleKey}
                className="group grid grid-cols-[3rem_minmax(0,1fr)] gap-4 border-b border-border py-5 transition-colors hover:bg-muted/40"
              >
                <span className="mono pt-1 text-[13px] text-muted-foreground transition-colors group-hover:text-foreground">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <div>
                  <h4 className="text-[17px] font-semibold tracking-tight">{t(promise.titleKey)}</h4>
                  <p className="mt-2 max-w-2xl text-[15px] leading-[1.75] text-muted-foreground">{t(promise.bodyKey)}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </Section>
  );
}

/* ────────────────────────────── 可信 ────────────────────────────── */

const ATTEST_COMMANDS = `git clone https://github.com/No-Trade-No-Life/norm && cd norm
pnpm install && pnpm build && pnpm attest`;

const DEFENDED: CopyKey[] = ['ld.no_d1', 'ld.no_replay', 'ld.no_dest', 'ld.no_code'];
const NOT_DEFENDED: CopyKey[] = ['ld.no_master', 'ld.no_signer', 'ld.no_runtime', 'ld.no_trusted'];

function TrustSection() {
  const { t } = useI18n();
  const attestation = useAttestation();
  const data = attestation.data;

  return (
    <section id="trust" className="scroll-mt-24 border-b border-border bg-[#080808] text-[#ededed] dark:bg-[#0d0d0d]">
      <div className="mx-auto w-full max-w-7xl px-6 py-20 sm:px-8 lg:px-10 lg:py-28">
        <p className="mono text-[12px] tracking-[0.24em] text-white/45 uppercase">{t('ld.trust_kicker')}</p>
        <div className="mt-8 grid gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:gap-16">
          <div>
            <h2 className="text-[clamp(1.9rem,3.4vw,3rem)] leading-[1.1] font-semibold tracking-[-0.035em] [word-break:keep-all]">{t('ld.at_title')}</h2>
            <p className="mt-5 max-w-lg text-[16px] leading-[1.75] text-white/60 lg:text-[17px]">{t('ld.at_lead')}</p>
            <Link
              to="/attestation"
              className="mt-6 inline-flex w-fit items-center gap-1.5 text-[15px] text-white/85 underline-offset-4 hover:text-white hover:underline"
            >
              {t('ld.at_open')}
              <ArrowUpRightIcon className="size-4" />
            </Link>
          </div>

          <div className="flex min-w-0 flex-col gap-4">
            <p className="mono text-[12px] tracking-[0.2em] text-white/40 uppercase">{t('ld.trust_proof_title')}</p>
            <pre className="mono overflow-x-auto rounded-xl border border-white/10 bg-white/[0.04] px-5 py-4 text-[13.5px] leading-[1.9] whitespace-pre text-white/85">
              {ATTEST_COMMANDS}
            </pre>
            <dl className="mono grid gap-2 rounded-xl border border-white/10 px-5 py-4 text-[13px]">
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-white/40">{t('ld.proof_source')}</dt>
                <dd className="truncate text-white/85" title={data?.source_sha256 ?? undefined}>
                  {attestation.isError ? t('ld.proof_failed') : (data?.source_sha256 ?? t('ld.proof_pending'))}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-white/40">{t('ld.proof_assets')}</dt>
                <dd className="truncate text-white/85" title={data?.assets_sha256 ?? undefined}>
                  {attestation.isError ? t('ld.proof_failed') : (data?.assets_sha256 ?? t('ld.proof_pending'))}
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-white/40">{t('ld.proof_built')}</dt>
                <dd className="text-white/85">{data?.built_at ?? t('ld.proof_pending')}</dd>
              </div>
            </dl>
          </div>
        </div>

        <div className="mt-14 rounded-2xl border border-white/12 bg-white/[0.03] p-7 lg:p-8">
          <div className="flex flex-wrap items-end justify-between gap-6">
            <div className="max-w-3xl">
              <p className="mono text-[12px] tracking-[0.2em] text-white/45 uppercase">{t('ld.stance_kicker')}</p>
              <h3 className="mt-2.5 text-[clamp(1.25rem,2vw,1.6rem)] leading-tight font-semibold tracking-[-0.02em]">
                {t('ld.stance_title')}
              </h3>
              <p className="mt-3 text-[15px] leading-[1.75] text-white/65">{t('ld.stance_body')}</p>
            </div>
            <div className="flex flex-wrap items-center gap-4 text-[14.5px]">
              <Link
                to="/funds"
                className="inline-flex items-center gap-1.5 text-white/90 underline-offset-4 hover:text-white hover:underline"
              >
                {t('ld.stance_reserve')}
                <ArrowUpRightIcon className="size-4" />
              </Link>
              <a
                href="/security/"
                className="inline-flex items-center gap-1.5 text-white/75 underline-offset-4 hover:text-white hover:underline"
              >
                {t('ld.stance_security')}
                <ArrowUpRightIcon className="size-4" />
              </a>
            </div>
          </div>
        </div>

        <div className="mt-16">
          <h3 className="text-[clamp(1.3rem,2vw,1.65rem)] leading-tight font-semibold tracking-[-0.02em]">
            {t('ld.trust_boundaries_title')}
          </h3>
          <div className="mt-8 grid gap-5 md:grid-cols-2">
            <div className="rounded-2xl border border-white/12 p-7">
              <h4 className="mono text-[12px] tracking-[0.2em] text-white/45 uppercase">{t('ld.no_defend')}</h4>
              <ul className="mt-4 flex flex-col gap-3 text-[15px] leading-relaxed">
                {DEFENDED.map((key) => (
                  <li key={key} className="flex items-start gap-2.5">
                    <CheckIcon className="mt-1 size-4 shrink-0" />
                    <span>{t(key)}</span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="rounded-2xl border border-dashed border-white/20 p-7">
              <h4 className="mono text-[12px] tracking-[0.2em] text-white/45 uppercase">{t('ld.no_not')}</h4>
              <ul className="mt-4 flex flex-col gap-3 text-[15px] leading-relaxed text-white/60">
                {NOT_DEFENDED.map((key) => (
                  <li key={key} className="flex items-start gap-2.5">
                    <XIcon className="mt-1 size-4 shrink-0" />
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

const FOOTER_LINKS: Array<{
  titleKey: CopyKey;
  items: Array<{ labelKey: CopyKey; to?: string; href?: string; external?: boolean }>;
}> = [
  {
    titleKey: 'ld.footer_console',
    items: [
      { labelKey: 'nav.market', to: '/market' },
      { labelKey: 'nav.playground', to: '/playground' },
      { labelKey: 'nav.images', to: '/playground?tab=images' },
      { labelKey: 'nav.web_search', to: '/playground?tab=web-search' },
      { labelKey: 'nav.provenance', to: '/provenance' },
      { labelKey: 'nav.models', to: '/models' },
      { labelKey: 'nav.usage', to: '/usage' },
    ],
  },
  {
    titleKey: 'ld.footer_specs',
    items: [
      { labelKey: 'ld.footer_cases', href: '/use-cases/' },
      { labelKey: 'ld.footer_compare', href: '/compare/' },
      { labelKey: 'ld.footer_models', href: '/models/' },
      { labelKey: 'ld.footer_pricing', href: '/pricing/' },
      { labelKey: 'ld.footer_api', href: '/docs/' },
      { labelKey: 'ld.footer_security', href: '/security/' },
    ],
  },
  {
    titleKey: 'ld.footer_trust',
    items: [
      { labelKey: 'nav.attestation', to: '/attestation' },
      { labelKey: 'nav.about', to: '/about' },
      { labelKey: 'ld.footer_source', href: REPO, external: true },
      { labelKey: 'ld.footer_docs', href: `${REPO}#readme`, external: true },
    ],
  },
];

/**
 * 外部公开目录 / 收录索引徽章列表：
 * 置于页脚链接区与版权栏之间的独立横向条目，既不打断首屏自证叙事，
 * 也为后续新增目录徽章留出自然流式槽位；同时与 scripts/seo/root-index.ts
 * 的静态回退页脚保持一致，确保无 JS 抓取器与浏览器端均可核验。
 */
const INDEX_BADGES: Array<{
  id: string;
  href: string;
  src: string;
  alt: string;
  width: number;
  height: number;
  dataAttrs?: Record<string, string>;
}> = [
  {
    id: 'newname',
    href: 'https://newname.ai/badge?ref=norm',
    src: 'https://newname.ai/badge/listed.svg',
    alt: 'Listed on NewName.ai',
    width: 200,
    height: 54,
    dataAttrs: { 'data-newname-badge': 'norm' },
  },
];

export function Footer() {
  const { t } = useI18n();
  return (
    <footer>
      <div className="mx-auto grid w-full max-w-7xl gap-12 px-6 py-16 sm:px-8 md:grid-cols-[minmax(0,1.5fr)_repeat(3,minmax(0,1fr))] lg:px-10">
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-2.5">
            <Logo className="size-7 text-foreground" />
            <span className="text-lg font-semibold tracking-tight">Norm</span>
            <span className="text-[13px] text-muted-foreground">{t('app.tagline')}</span>
          </div>
          <p className="max-w-sm text-[15px] leading-relaxed text-muted-foreground">{t('ld.footer_note')}</p>
        </div>
        {FOOTER_LINKS.map((group) => (
          <div key={group.titleKey} className="flex flex-col gap-3">
            <p className="mono text-[12px] tracking-[0.2em] text-muted-foreground uppercase">{t(group.titleKey)}</p>
            <ul className="flex flex-col gap-2.5 text-[15px]">
              {group.items.map((item) => (
                <li key={item.labelKey}>
                  {item.to ? (
                    <Link to={item.to} className="text-foreground/75 underline-offset-4 hover:text-foreground hover:underline">
                      {t(item.labelKey)}
                    </Link>
                  ) : (
                    <a href={item.href} {...(item.external ? { target: "_blank", rel: "noreferrer" } : {})} className="text-foreground/75 underline-offset-4 hover:text-foreground hover:underline">
                      {t(item.labelKey)}
                    </a>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="border-t border-border bg-muted/20">
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-6 py-7 sm:px-8 md:flex-row md:items-center md:justify-between lg:px-10">
          <div className="flex flex-col gap-1">
            <p className="mono text-[12px] tracking-[0.2em] text-muted-foreground uppercase">
              {t('ld.footer_directory_kicker')}
            </p>
            <p className="text-[14px] leading-relaxed text-muted-foreground">
              {t('ld.footer_directory_note')}
            </p>
          </div>
          <ul
            aria-label={t('ld.footer_directory_kicker')}
            className="flex flex-wrap items-center gap-3"
          >
            {INDEX_BADGES.map((badge) => (
              <li key={badge.id} className="shrink-0">
                <a
                  href={badge.href}
                  target="_blank"
                  rel="noopener"
                  {...badge.dataAttrs}
                  className="inline-flex overflow-hidden rounded-lg border border-border bg-[#171717] text-[13px] text-[#fafafa] transition-[border-color,transform] duration-150 hover:-translate-y-px hover:border-foreground/35 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:hover:translate-y-0"
                >
                  <img
                    src={badge.src}
                    alt={badge.alt}
                    width={badge.width}
                    height={badge.height}
                    decoding="async"
                    className="block h-[54px] w-[200px]"
                  />
                </a>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="border-t border-border">
        <div className="mono mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-3 px-6 py-5 text-[13px] text-muted-foreground sm:px-8 lg:px-10">
          <span>© 2026 Norm</span>
          <span className="flex items-center gap-3"><a href="/llms.txt" className="hover:text-foreground hover:underline">llms.txt</a><span>·</span><span>norm.ntnl.io</span></span>
        </div>
      </div>
    </footer>
  );
}
