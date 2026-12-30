import {
  BadgeCheckIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  GlobeIcon,
  ShieldCheckIcon,
} from 'lucide-react';
import { useState, type MouseEvent } from 'react';

import { useI18n } from '../i18n';
import {
  HOST_DIRECTORY_PR_URL,
  hostDisplayName,
  hostProfileOf,
  type HostCatalogEntry,
  type HostCategory,
} from '../lib/host-catalog';
import { cn } from '../lib/utils';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { PreviewCard, PreviewCardContent, PreviewCardTrigger } from './ui/preview-card';
import { VendorLogo } from './vendor-logo';

/**
 * 认证对勾徽章：
 *   - `official`（官方基模 / 官方平台端点）：高对比实心认证徽章；
 *   - `relay`（经 PR 审核收录的认证路由 / 中转站）：清晰描边认证徽章。
 * 保持 NTNL 黑白灰阶审美，只靠实心与描边形成一眼可辨的信任层级。
 */
export function HostVerifiedMark({
  category,
  className,
}: {
  category: HostCategory;
  className?: string;
}) {
  if (category === 'official') {
    return (
      <BadgeCheckIcon
        aria-hidden="true"
        data-host-verified="official"
        className={cn('size-3.5 shrink-0 fill-foreground text-background', className)}
      />
    );
  }
  return (
    <BadgeCheckIcon
      aria-hidden="true"
      data-host-verified="relay"
      className={cn('size-3.5 shrink-0 text-foreground/75', className)}
    />
  );
}

/** 品牌小标识：命中 vendor SVG 用单色品牌标，未配 SVG 的认证站点用简洁单字徽章。 */
export function HostEmblem({
  profile,
  size = 'sm',
}: {
  profile: HostCatalogEntry | null;
  size?: 'sm' | 'md';
}) {
  if (!profile) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-md border border-dashed border-border bg-muted/60 text-muted-foreground',
          size === 'md' ? 'size-9 rounded-lg' : 'size-4',
        )}
      >
        <GlobeIcon className={size === 'md' ? 'size-4' : 'size-2.5'} />
      </span>
    );
  }

  if (profile.vendor) {
    if (size === 'md') {
      return (
        <span
          aria-hidden="true"
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50 text-foreground"
        >
          <VendorLogo vendor={profile.vendor} className="size-4.5" />
        </span>
      );
    }
    return <VendorLogo vendor={profile.vendor} className="size-3.5 text-foreground" />;
  }

  const initial = profile.name.trim().charAt(0).toUpperCase() || '?';
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex shrink-0 items-center justify-center border border-border bg-muted/70 font-semibold text-foreground select-none',
        size === 'md' ? 'size-9 rounded-lg text-sm' : 'size-4 rounded-[4px] text-[9px] leading-none',
      )}
    >
      {initial}
    </span>
  );
}

export type HostIdentityProps = {
  /** 精确主机名（如 `api.deepseek.com`、`api-direct.derouter.ai`）。 */
  host: string;
  /** 可选：该主机下实际观测到的完整 Base URL 列表，仅在 hover 名片内展示。 */
  baseUrls?: readonly string[];
  /** 可选：当前账户是否已信任该主机，用于在 hover 名片内展示状态与一键开关。 */
  trusted?: boolean;
  /** 可选：自有上游恒受信任，不在名片内显示信任切换按钮。 */
  own?: boolean;
  /** 可选：该官方直连主机已由「默认信任所有官方直连主机」策略托管。 */
  trustedByPolicy?: boolean;
  /** 可选：在 hover 名片内就地切换信任状态。 */
  onToggleTrust?: (host: string, nextTrusted: boolean) => void;
  /** 可选：信任操作进行中禁用按钮。 */
  mutatingTrust?: boolean;
  /** 紧凑模式（用于白名单标签、表格次级栏或账单条）。 */
  compact?: boolean;
  /** 名片弹出方向。 */
  side?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
};

/**
 * 主机身份名片触发器 + Hover 悬浮名片：
 *   - 已收录于 `catalog/hosts.json` 的主机：内联只展示「品牌图标 + 品牌名 + 认证对勾」，
 *     不裸露域名；悬停（或键盘聚焦）后弹出完整名片，展示站点定位、详细介绍、实际域名
 *     （带一键复制）、线上接入路径、官网/文档链接以及就地信任开关；
 *   - 未收录的主机：内联展示原始等宽主机名，悬停弹出「未登记主机」提示卡片与 PR 登记入口。
 */
export function HostIdentity({
  host,
  baseUrls,
  trusted,
  own,
  trustedByPolicy = false,
  onToggleTrust,
  mutatingTrust = false,
  compact = false,
  side = 'top',
  className,
}: HostIdentityProps) {
  const { t, lang } = useI18n();
  const [copied, setCopied] = useState(false);

  const normalizedHost = host.trim().toLowerCase();
  const profile = hostProfileOf(normalizedHost);
  const label = hostDisplayName(normalizedHost, lang);

  const copyHost = async (event: MouseEvent) => {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(normalizedHost);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // 忽略无剪贴板权限时的静默失败
    }
  };

  const stop = (event: MouseEvent) => {
    event.stopPropagation();
  };

  return (
    <PreviewCard>
      <PreviewCardTrigger
        render={
          <button
            type="button"
            onClick={stop}
            data-host-identity={normalizedHost}
            data-host-category={profile?.category ?? 'unregistered'}
            className={cn(
              'group inline-flex max-w-full items-center gap-1.5 rounded-md text-left align-middle transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
              profile
                ? 'font-medium text-foreground hover:text-foreground/80'
                : 'font-mono text-foreground/90 underline decoration-muted-foreground/50 decoration-dotted underline-offset-4 hover:decoration-foreground',
              compact ? 'text-xs' : 'text-[13px]',
              className,
            )}
          >
            {profile ? (
              <>
                <HostEmblem profile={profile} size="sm" />
                <span className="truncate">{label}</span>
                <HostVerifiedMark category={profile.category} className={compact ? 'size-3' : 'size-3.5'} />
              </>
            ) : (
              <span className="truncate">{normalizedHost || '—'}</span>
            )}
          </button>
        }
      />

      <PreviewCardContent side={side} align="start" onClick={stop}>
        {profile ? (
          <div className="flex flex-col gap-3">
            {/* 头部：Logo + 品牌名 + 认证徽章 + 分类 */}
            <div className="flex items-start gap-2.5">
              <HostEmblem profile={profile} size="md" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-sm font-semibold text-foreground">{label}</span>
                  <HostVerifiedMark category={profile.category} className="size-3.5" />
                  <Badge
                    variant={profile.category === 'official' ? 'default' : 'secondary'}
                    className="h-4 px-1.5 text-[10px] font-normal"
                  >
                    {profile.category === 'official' ? t('host.badge_official') : t('host.badge_relay')}
                  </Badge>
                </div>
                <p className="mt-0.5 text-xs font-medium text-muted-foreground">
                  {profile.tagline[lang]}
                </p>
              </div>
            </div>

            {/* 详细介绍 */}
            <p className="text-xs leading-relaxed text-muted-foreground">
              {profile.description[lang]}
            </p>

            {/* 特性标签 */}
            {profile.tags && profile.tags.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {profile.tags.map((tag) => (
                  <Badge key={tag} variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal">
                    {tag}
                  </Badge>
                ))}
              </div>
            ) : null}

            {/* 实际域名与线上端点：默认隐藏，悬停时透明可核对 */}
            <div className="rounded-lg border border-border bg-muted/40 px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                  {t('host.card_hostname')}
                </span>
                <button
                  type="button"
                  onClick={(event) => void copyHost(event)}
                  className="inline-flex items-center gap-1 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
                >
                  {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                  {copied ? t('host.card_copied') : t('host.card_copy_host')}
                </button>
              </div>
              <code className="mt-1 block truncate text-xs font-medium text-foreground">{normalizedHost}</code>
              {baseUrls && baseUrls.length > 0 ? (
                <div className="mt-2 border-t border-border/70 pt-1.5">
                  <span className="block text-[10px] text-muted-foreground">{t('host.card_endpoints')}</span>
                  <div className="mt-0.5 flex flex-col gap-0.5">
                    {baseUrls.map((url) => (
                      <code key={url} className="block truncate text-[11px] text-muted-foreground">
                        {url}
                      </code>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>

            {/* 底部：官网 / 文档链接 + 可选就地信任按钮 */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5">
              <div className="flex items-center gap-3 text-xs">
                <a
                  href={profile.website}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-foreground underline-offset-4 hover:underline"
                >
                  {t('host.card_website')}
                  <ExternalLinkIcon className="size-3 text-muted-foreground" />
                </a>
                {profile.docs_url ? (
                  <a
                    href={profile.docs_url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                  >
                    {t('host.card_docs')}
                    <ExternalLinkIcon className="size-3" />
                  </a>
                ) : null}
              </div>

              {!own && trustedByPolicy ? (
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                  <ShieldCheckIcon className="size-3" />
                  {t('host.card_official_policy')}
                </span>
              ) : onToggleTrust && !own && trusted !== undefined ? (
                <Button
                  size="xs"
                  variant={trusted ? 'ghost' : 'default'}
                  disabled={mutatingTrust}
                  onClick={() => onToggleTrust(normalizedHost, !trusted)}
                >
                  <ShieldCheckIcon className="size-3" />
                  {trusted ? t('pv.action_untrust') : t('pv.action_trust')}
                </Button>
              ) : null}
            </div>

            <p className="text-[10px] leading-normal text-muted-foreground/80">
              {t('host.card_verified_note')}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex items-start gap-2.5">
              <HostEmblem profile={null} size="md" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal">
                    {t('host.badge_unregistered')}
                  </Badge>
                </div>
                <code className="mt-1 block truncate text-xs font-semibold text-foreground">
                  {normalizedHost}
                </code>
              </div>
              <button
                type="button"
                onClick={(event) => void copyHost(event)}
                aria-label={t('host.card_copy_host')}
                className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              </button>
            </div>

            <p className="text-xs leading-relaxed text-muted-foreground">
              {t('host.card_unregistered_desc')}
            </p>

            {baseUrls && baseUrls.length > 0 ? (
              <div className="rounded-lg border border-border bg-muted/40 px-2.5 py-2">
                <span className="block text-[10px] text-muted-foreground">{t('host.card_endpoints')}</span>
                <div className="mt-0.5 flex flex-col gap-0.5">
                  {baseUrls.map((url) => (
                    <code key={url} className="block truncate text-[11px] text-muted-foreground">
                      {url}
                    </code>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5">
              <a
                href={HOST_DIRECTORY_PR_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs font-medium text-foreground underline-offset-4 hover:underline"
              >
                <GitPullRequestIcon className="size-3.5 text-muted-foreground" />
                {t('host.card_register_pr')}
              </a>

              {onToggleTrust && !own && trusted !== undefined ? (
                <Button
                  size="xs"
                  variant={trusted ? 'ghost' : 'outline'}
                  disabled={mutatingTrust}
                  onClick={() => onToggleTrust(normalizedHost, !trusted)}
                >
                  <ShieldCheckIcon className="size-3" />
                  {trusted ? t('pv.action_untrust') : t('pv.action_trust')}
                </Button>
              ) : null}
            </div>
          </div>
        )}
      </PreviewCardContent>
    </PreviewCard>
  );
}
