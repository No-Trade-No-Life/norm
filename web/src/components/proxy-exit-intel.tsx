import { ExternalLinkIcon } from 'lucide-react';

import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import type { ProxyExitFlags, ProxyExitIntel } from '../types';
import { Badge } from './ui/badge';

const USAGE_LABEL_KEY: Record<string, CopyKey> = {
  residential: 'px.exit_usage_residential',
  isp: 'px.exit_usage_isp',
  mobile: 'px.exit_usage_mobile',
  business: 'px.exit_usage_business',
  hosting: 'px.exit_usage_hosting',
  datacenter: 'px.exit_usage_hosting',
};

const NATIVE_LABEL_KEY: Record<string, CopyKey> = {
  native: 'px.exit_native',
  broadcast: 'px.exit_broadcast',
};

type FlagSpec = {
  key: keyof ProxyExitFlags;
  labelKey: CopyKey;
  severe: boolean;
};

const FLAG_SPECS: FlagSpec[] = [
  { key: 'is_tor', labelKey: 'px.exit_flag_tor', severe: true },
  { key: 'is_proxy', labelKey: 'px.exit_flag_proxy', severe: true },
  { key: 'is_vpn', labelKey: 'px.exit_flag_vpn', severe: true },
  { key: 'is_datacenter', labelKey: 'px.exit_flag_datacenter', severe: false },
  { key: 'is_relay', labelKey: 'px.exit_flag_relay', severe: false },
  { key: 'is_mobile', labelKey: 'px.exit_flag_mobile', severe: false },
];

export function formatExitLocation(exit: ProxyExitIntel): string {
  const parts: string[] = [];
  if (exit.country_code) parts.push(exit.country_code);
  const place = [exit.country, exit.city && exit.city !== exit.country ? exit.city : exit.region]
    .filter(Boolean)
    .join(' · ');
  if (place) parts.push(place);
  return parts.join(' · ');
}

export function formatExitShortLocation(exit: ProxyExitIntel): string {
  if (exit.country_code && exit.city) return `${exit.country_code} · ${exit.city}`;
  if (exit.country_code && exit.country) return `${exit.country_code} · ${exit.country}`;
  return exit.country_code ?? exit.country ?? '';
}

function purityBadgeVariant(score: number): 'secondary' | 'outline' | 'destructive' {
  if (score >= 80) return 'secondary';
  if (score >= 50) return 'outline';
  return 'destructive';
}

function ScoreBar({ label, score }: { label: string; score: number }) {
  const barTone = score < 50 ? 'bg-destructive' : 'bg-foreground';
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-mono font-medium text-foreground">{score} / 100</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
        <div className={`h-full rounded-full ${barTone}`} style={{ width: `${Math.max(2, score)}%` }} />
      </div>
    </div>
  );
}

/** 代理列表表格里的紧凑「出口画像」单元格：两行内展示出口 IP、地区、类型与纯净度。 */
export function ProxyExitSummaryCell({
  exitIp,
  exitIntel,
  onClick,
}: {
  exitIp: string | null;
  exitIntel: ProxyExitIntel | null;
  onClick?: () => void;
}) {
  const { t } = useI18n();
  const ip = exitIntel?.ip ?? exitIp;
  if (!ip) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }

  const shortLoc = exitIntel ? formatExitShortLocation(exitIntel) : '';
  const usageKey = exitIntel?.usage_type ? USAGE_LABEL_KEY[exitIntel.usage_type] : undefined;
  const activeSevereFlags = exitIntel?.flags
    ? FLAG_SPECS.filter((spec) => spec.severe && exitIntel.flags![spec.key])
    : [];

  return (
    <div
      className={onClick ? 'flex min-w-52 cursor-pointer flex-col gap-1' : 'flex min-w-52 flex-col gap-1'}
      onClick={onClick}
      title={exitIntel ? [ip, formatExitLocation(exitIntel), exitIntel.org].filter(Boolean).join(' · ') : ip}
    >
      <div className="flex items-center gap-1.5 whitespace-nowrap">
        <code className="font-mono text-xs text-foreground">{ip}</code>
        {shortLoc ? <span className="max-w-32 truncate text-[11px] text-muted-foreground">{shortLoc}</span> : null}
      </div>
      {exitIntel ? (
        <div className="flex items-center gap-1 whitespace-nowrap">
          {exitIntel.purity_score !== null ? (
            <Badge variant={purityBadgeVariant(exitIntel.purity_score)} className="h-5 px-1.5 text-[10px] font-normal">
              {t('px.exit_purity_short', { score: exitIntel.purity_score })}
            </Badge>
          ) : null}
          {usageKey ? (
            <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-normal">
              {t(usageKey)}
            </Badge>
          ) : null}
          {activeSevereFlags.slice(0, 1).map((spec) => (
            <Badge key={spec.key} variant="destructive" className="h-5 px-1.5 text-[10px] font-normal">
              {t(spec.labelKey)}
            </Badge>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 代理检测弹窗与表单测试结果里的完整出口 IP 多维度画像卡片。 */
export function ProxyExitIntelCard({
  exit,
  compact = false,
}: {
  exit: ProxyExitIntel | null;
  compact?: boolean;
}) {
  const { t } = useI18n();

  if (!exit) {
    if (compact) return null;
    return (
      <p className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
        {t('px.exit_unavailable')}
      </p>
    );
  }

  const locationText = formatExitLocation(exit);
  const networkText = [exit.asn, exit.org].filter(Boolean).join(' · ');
  const usageKey = exit.usage_type ? USAGE_LABEL_KEY[exit.usage_type] : undefined;
  const nativeKey = exit.native_type ? NATIVE_LABEL_KEY[exit.native_type] : undefined;
  const activeFlags = exit.flags ? FLAG_SPECS.filter((spec) => exit.flags![spec.key]) : [];

  if (compact) {
    return (
      <div className="flex flex-col gap-1.5 rounded-md border border-border bg-muted/20 px-2.5 py-2 text-[11px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-muted-foreground">{t('px.exit_ip')}</span>
            <code className="font-mono text-foreground">{exit.ip}</code>
            {locationText ? <span className="text-muted-foreground">· {locationText}</span> : null}
          </div>
          {exit.report_url ? (
            <a
              href={exit.report_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground hover:underline"
            >
              {t('px.exit_report')}
              <ExternalLinkIcon className="size-3" />
            </a>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {exit.purity_score !== null ? (
            <Badge variant={purityBadgeVariant(exit.purity_score)} className="h-5 px-1.5 text-[10px] font-normal">
              {t('px.exit_purity_short', { score: exit.purity_score })}
            </Badge>
          ) : null}
          {exit.ai_score !== null ? (
            <Badge variant={purityBadgeVariant(exit.ai_score)} className="h-5 px-1.5 text-[10px] font-normal">
              {t('px.exit_ai_short', { score: exit.ai_score })}
            </Badge>
          ) : null}
          {usageKey ? (
            <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-normal">
              {t(usageKey)}
              {nativeKey ? ` · ${t(nativeKey)}` : ''}
            </Badge>
          ) : null}
          {activeFlags.map((spec) => (
            <Badge
              key={spec.key}
              variant={spec.severe ? 'destructive' : 'outline'}
              className="h-5 px-1.5 text-[10px] font-normal"
            >
              {t(spec.labelKey)}
            </Badge>
          ))}
          {networkText ? <span className="truncate text-muted-foreground">{networkText}</span> : null}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2.5 rounded-md border border-border px-3 py-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">{t('px.exit_title')}</span>
        <div className="flex items-center gap-2">
          <Badge variant="outline" className="h-5 px-1.5 font-mono text-[10px] font-normal uppercase">
            {exit.source}
          </Badge>
          {exit.report_url ? (
            <a
              href={exit.report_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline"
            >
              {t('px.exit_report')}
              <ExternalLinkIcon className="size-3" />
            </a>
          ) : null}
        </div>
      </div>

      <div className="grid gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-muted-foreground">{t('px.exit_ip')}</span>
          <code className="font-mono text-[11px] text-foreground">{exit.ip}</code>
        </div>

        {locationText ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('px.exit_location')}</span>
            <span className="text-right text-foreground">{locationText}</span>
          </div>
        ) : null}

        {networkText ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('px.exit_network')}</span>
            <span className="max-w-72 truncate text-right text-foreground" title={networkText}>
              {networkText}
            </span>
          </div>
        ) : null}

        {usageKey || nativeKey ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground">{t('px.exit_type')}</span>
            <div className="flex flex-wrap items-center justify-end gap-1">
              {usageKey ? (
                <Badge variant="outline" className="font-normal">
                  {t(usageKey)}
                </Badge>
              ) : null}
              {nativeKey ? (
                <Badge variant="secondary" className="font-normal">
                  {t(nativeKey)}
                </Badge>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {exit.purity_score !== null || exit.ai_score !== null ? (
        <div className="grid grid-cols-1 gap-3 border-t border-border pt-2 sm:grid-cols-2">
          {exit.purity_score !== null ? <ScoreBar label={t('px.exit_purity')} score={exit.purity_score} /> : null}
          {exit.ai_score !== null ? <ScoreBar label={t('px.exit_ai_score')} score={exit.ai_score} /> : null}
        </div>
      ) : null}

      {exit.flags ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
          <span className="text-muted-foreground">{t('px.exit_signals')}</span>
          <div className="flex flex-wrap items-center justify-end gap-1">
            {activeFlags.length === 0 ? (
              <Badge variant="secondary" className="font-normal">
                {t('px.exit_signals_clean')}
              </Badge>
            ) : (
              activeFlags.map((spec) => (
                <Badge
                  key={spec.key}
                  variant={spec.severe ? 'destructive' : 'outline'}
                  className="font-normal"
                >
                  {t(spec.labelKey)}
                </Badge>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
