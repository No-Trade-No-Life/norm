import {
  AudioLinesIcon,
  CheckIcon,
  ChevronRightIcon,
  PlugIcon,
  RouteIcon,
  SearchIcon,
  ServerIcon,
  TerminalIcon,
  XIcon,
} from 'lucide-react';
import { useMemo, useState } from 'react';

import { useI18n } from '../i18n';
import {
  PROVIDER_PRESET_CATEGORIES,
  filterProviderPresets,
  groupProviderPresets,
  presetMatchesQuery,
  presetSubtitle,
  presetTitle,
  type ProviderPreset,
  type ProviderPresetFilter,
} from '../lib/provider-presets';
import { cn } from '../lib/utils';
import { vendorIconUrl } from '../lib/vendor-logos';
import type { ProtocolSchema } from '../types';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { VendorLogo } from './vendor-logo';

/**
 * 上游卡片的视觉锚点图标：
 * - 官方品牌 / 订阅 / 专有能力：实线容器 + 单色品牌 Logo（跟文字同色）；
 * - 第三方兼容协议：虚线边框容器 + 协议对应标记，一眼区分「直连某家官方」与「接入第三方兼容」。
 */
export function ProviderPresetIcon({
  preset,
  size = 'md',
}: {
  preset: ProviderPreset;
  size?: 'sm' | 'md';
}) {
  const hasVendorLogo = Boolean(preset.vendor && vendorIconUrl(preset.vendor) !== null);
  const frameClass = size === 'sm' ? 'size-8 rounded-md' : 'size-9 rounded-lg';
  const iconClass = size === 'sm' ? 'size-4' : 'size-[18px]';

  let glyph: React.ReactNode;
  if (hasVendorLogo && preset.vendor) {
    glyph = <VendorLogo vendor={preset.vendor} className={iconClass} />;
  } else {
    switch (preset.fallbackIcon) {
      case 'audio':
        glyph = <AudioLinesIcon className={iconClass} />;
        break;
      case 'search':
        glyph = <SearchIcon className={iconClass} />;
        break;
      case 'route':
        glyph = <RouteIcon className={iconClass} />;
        break;
      case 'server':
        glyph = <ServerIcon className={iconClass} />;
        break;
      case 'terminal':
        glyph = <TerminalIcon className={iconClass} />;
        break;
      default:
        glyph = <PlugIcon className={iconClass} />;
        break;
    }
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center justify-center transition-colors',
        frameClass,
        preset.compatible
          ? 'border border-dashed border-border bg-background text-muted-foreground group-hover:border-foreground/30 group-hover:text-foreground'
          : 'border border-border bg-muted/60 text-foreground group-hover:bg-muted',
      )}
    >
      {glyph}
    </span>
  );
}

/**
 * 步骤 1：独立的上游提供商分类选择器。
 *
 * 搜索框与分类筛选栏固定在滚动区上方，卡片区按类别分区并以 2 列栅格排布，
 * 避免 30+ 条协议堆在一条超长下拉菜单里。
 */
export function ProviderPresetPicker({
  presets,
  schemas,
  selectedId,
  onSelect,
}: {
  presets: readonly ProviderPreset[];
  schemas: readonly ProtocolSchema[];
  selectedId?: string | null;
  onSelect: (preset: ProviderPreset) => void;
}) {
  const { t, lang } = useI18n();
  const [category, setCategory] = useState<ProviderPresetFilter>('all');
  const [query, setQuery] = useState('');

  const schemaByProtocol = useMemo(
    () => new Map<string, ProtocolSchema>(schemas.map((schema) => [schema.protocol, schema])),
    [schemas],
  );

  // 每个分类在当前搜索词下的实时条数，让筛选标签既可点又可预测数据量。
  const counts = useMemo(() => {
    const byCat: Record<ProviderPresetFilter, number> = {
      all: 0,
      brands: 0,
      compatible: 0,
      subscriptions: 0,
      relays: 0,
      specialized: 0,
    };
    for (const preset of presets) {
      if (!presetMatchesQuery(preset, schemaByProtocol.get(preset.protocol), query, lang)) continue;
      byCat.all += 1;
      byCat[preset.category] += 1;
    }
    return byCat;
  }, [presets, schemaByProtocol, query, lang]);

  const visible = useMemo(
    () => filterProviderPresets(presets, schemaByProtocol, { category, query, lang }),
    [presets, schemaByProtocol, category, query, lang],
  );

  const groups = useMemo(() => groupProviderPresets(visible), [visible]);

  const tabs: ReadonlyArray<{ id: ProviderPresetFilter; label: string }> = [
    { id: 'all', label: t('pr.pick_cat_all') },
    ...PROVIDER_PRESET_CATEGORIES.map((meta) => ({ id: meta.id, label: t(meta.labelKey) })),
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {/* 固定在滚动区外的搜索框与分类筛选栏，滚长列表也不丢操作锚点 */}
      <div className="flex shrink-0 flex-col gap-2.5">
        <div className="relative">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('pr.pick_search_placeholder')}
            aria-label={t('pr.pick_search_placeholder')}
            className="pr-8 pl-8"
            spellCheck={false}
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label={t('pr.pick_search_clear')}
              className="absolute top-1/2 right-2 flex size-5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label={t('pr.pick_title')}>
          {tabs.map((tab) => {
            const active = category === tab.id;
            const count = counts[tab.id];
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-provider-category={tab.id}
                onClick={() => setCategory(tab.id)}
                className={cn(
                  'inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                  active
                    ? 'border-foreground bg-foreground text-background'
                    : 'border-border bg-muted/40 text-muted-foreground hover:bg-muted hover:text-foreground',
                )}
              >
                <span>{tab.label}</span>
                <span
                  className={cn(
                    'font-mono text-[10px] tabular-nums',
                    active ? 'text-background/80' : 'text-muted-foreground/80',
                  )}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 可滚动的分组卡片区 */}
      <div className="-mx-4 min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-0.5">
        {groups.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-4 py-10 text-center">
            <SearchIcon className="size-5 text-muted-foreground/70" />
            <p className="text-xs text-muted-foreground">{t('pr.pick_empty')}</p>
          </div>
        ) : (
          <div className="flex flex-col gap-5 pb-1">
            {groups.map((group) => (
              <section key={group.meta.id} className="flex flex-col gap-2">
                <div className="flex flex-col gap-0.5">
                  <div className="flex items-center gap-2">
                    <h3 className="text-xs font-semibold tracking-tight text-foreground">
                      {t(group.meta.labelKey)}
                    </h3>
                    <span className="font-mono text-[10px] text-muted-foreground tabular-nums">
                      {group.items.length}
                    </span>
                  </div>
                  <p className="text-[11px] leading-snug text-muted-foreground">{t(group.meta.descKey)}</p>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {group.items.map((preset) => {
                    const schema = schemaByProtocol.get(preset.protocol);
                    const title = presetTitle(preset, lang);
                    const subtitle = presetSubtitle(preset, schema, lang);
                    const isSelected = selectedId === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        data-provider-preset={preset.id}
                        onClick={() => onSelect(preset)}
                        className={cn(
                          'group flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
                          isSelected
                            ? 'border-foreground bg-muted/60'
                            : 'border-border bg-card hover:border-foreground/30 hover:bg-muted/35',
                        )}
                      >
                        <ProviderPresetIcon preset={preset} />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium text-foreground">{title}</span>
                            {preset.badgeKey ? (
                              <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px] font-normal">
                                {t(preset.badgeKey)}
                              </Badge>
                            ) : null}
                          </span>
                          <span className="truncate font-mono text-[11px] text-muted-foreground">{subtitle}</span>
                        </span>
                        {isSelected ? (
                          <CheckIcon className="size-4 shrink-0 text-foreground" />
                        ) : (
                          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground/50 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
                        )}
                      </button>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 步骤 2（及编辑表单）顶部的已选上游锚点卡片：展示品牌 Logo、名称与协议，
 * 并提供一键「更换」回到分类选择器。
 */
export function SelectedProviderBanner({
  preset,
  schema,
  onChangeProvider,
}: {
  preset: ProviderPreset;
  schema: ProtocolSchema | undefined;
  onChangeProvider: () => void;
}) {
  const { t, lang } = useI18n();
  const title = presetTitle(preset, lang);
  const subtitle = presetSubtitle(preset, schema, lang);

  return (
    <div className="group flex items-center gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2.5">
      <ProviderPresetIcon preset={preset} size="sm" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[13px] font-semibold text-foreground">{title}</span>
          {preset.badgeKey ? (
            <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px] font-normal">
              {t(preset.badgeKey)}
            </Badge>
          ) : null}
        </div>
        <span className="truncate font-mono text-[11px] text-muted-foreground">
          {subtitle === preset.protocol ? preset.protocol : `${subtitle} · ${preset.protocol}`}
        </span>
      </div>
      <Button type="button" variant="outline" size="sm" onClick={onChangeProvider} className="shrink-0">
        {t('pr.change_provider')}
      </Button>
    </div>
  );
}
