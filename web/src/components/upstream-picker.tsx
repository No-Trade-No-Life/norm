import { ListIcon, PencilIcon, RotateCcwIcon } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { useI18n } from '../i18n';
import { shortKey } from '../lib/format';
import {
  candidateUpstreams,
  formatUpstreamRatePct,
  formatUpstreamTriggerLabel,
} from '../lib/upstreams';
import type { ModelCatalog, Protocol } from '../types';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from './ui/select';

const AUTO_VALUE = '__auto__';
const MANUAL_VALUE = '__manual__';

/**
 * 上游选择器：默认走 Norm 自动路由，也允许按当前模型点名锁定一条上游（发送 `X-Norm-Provider-Id`），
 * 或切到手填模式直接输入任意 `provider_id` 排查。
 */
export function UpstreamPicker({
  value,
  onChange,
  catalog,
  model,
  protocols,
  label,
  autoHint,
  pinnedHint,
}: {
  value: string;
  onChange: (value: string) => void;
  catalog: ModelCatalog | undefined;
  model?: string;
  protocols?: readonly Protocol[];
  label?: string;
  /** 自动路由状态下自定义说明；未传时展示可用上游数量摘要。 */
  autoHint?: (count: number, matchedModel: boolean) => ReactNode;
  /** 锁定上游状态下自定义说明；未传时展示默认点名直打提示。 */
  pinnedHint?: ReactNode;
}) {
  const { t } = useI18n();
  const [manual, setManual] = useState(false);

  const { items: options, matchedModel } = useMemo(
    () => candidateUpstreams(catalog, { model, protocols }),
    [catalog, model, protocols],
  );

  // 非手填模式下切换到一个有明确匹配上游的新模型时，若原上游不提供该模型，自动回退到自动路由。
  useEffect(() => {
    if (manual || !value || !matchedModel) return;
    if (!options.some((item) => item.id === value)) onChange('');
  }, [manual, value, matchedModel, options, onChange]);

  const selectItems = useMemo(() => {
    const list = [
      { value: AUTO_VALUE, label: t('tool.upstream_auto') },
      ...options.map((option) => ({ value: option.id, label: formatUpstreamTriggerLabel(option) })),
    ];
    if (value && !options.some((option) => option.id === value)) {
      list.push({ value, label: shortKey(value) });
    }
    return list;
  }, [options, value, t]);

  const pinned = value.trim() !== '';
  const selectValue = pinned ? value : AUTO_VALUE;

  const statusText = pinned
    ? (pinnedHint ?? t('tool.upstream_pinned_hint'))
    : autoHint
      ? autoHint(options.length, matchedModel)
      : options.length === 0
        ? t('tool.upstream_auto_empty')
        : matchedModel
          ? t('tool.upstream_auto_count', { count: options.length })
          : t('tool.upstream_auto_all', { count: options.length });

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label>{label ?? t('tool.upstream')}</Label>
        <div className="flex items-center gap-0.5">
          {pinned ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="-my-1 size-6"
              aria-label={t('tool.upstream_clear')}
              title={t('tool.upstream_clear')}
              onClick={() => onChange('')}
            >
              <RotateCcwIcon className="size-3.5" />
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="-my-1 size-6"
            aria-label={manual ? t('tool.upstream_pick') : t('tool.upstream_manual')}
            title={manual ? t('tool.upstream_pick') : t('tool.upstream_manual')}
            onClick={() => setManual((current) => !current)}
          >
            {manual ? <ListIcon className="size-3.5" /> : <PencilIcon className="size-3.5" />}
          </Button>
        </div>
      </div>

      {manual ? (
        <Input
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={t('tool.upstream_placeholder')}
          spellCheck={false}
          className="font-mono text-xs"
        />
      ) : (
        <Select
          value={selectValue}
          onValueChange={(next) => {
            const raw = String(next ?? '');
            if (raw === MANUAL_VALUE) {
              setManual(true);
              return;
            }
            onChange(raw === AUTO_VALUE ? '' : raw);
          }}
          items={selectItems}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="min-w-64">
            <SelectItem value={AUTO_VALUE}>
              <span className="text-xs">{t('tool.upstream_auto')}</span>
            </SelectItem>
            {options.length > 0 ? <SelectSeparator /> : null}
            {options.map((option) => (
              <SelectItem key={option.id} value={option.id}>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-medium">{option.label ?? option.host}</span>
                    <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{option.protocol}</span>
                    {option.mine ? (
                      <span className="shrink-0 rounded bg-muted px-1 py-0.25 text-[10px] text-foreground">
                        {t('tool.upstream_own')}
                      </span>
                    ) : option.priceRateBps !== null ? (
                      <span className="shrink-0 rounded bg-muted px-1 py-0.25 font-mono text-[10px] text-muted-foreground">
                        {t('tool.upstream_market_rate', { pct: formatUpstreamRatePct(option.priceRateBps) })}
                      </span>
                    ) : null}
                  </span>
                  <span className="truncate font-mono text-[10px] text-muted-foreground">
                    {option.label ? `${option.host} · ${shortKey(option.id)}` : shortKey(option.id)}
                  </span>
                </span>
              </SelectItem>
            ))}
            {pinned && !options.some((option) => option.id === value) ? (
              <SelectItem value={value}>
                <span className="truncate font-mono text-xs">{value}</span>
              </SelectItem>
            ) : null}
            <SelectSeparator />
            <SelectItem value={MANUAL_VALUE}>
              <span className="text-xs text-muted-foreground">{t('tool.upstream_manual')}</span>
            </SelectItem>
          </SelectContent>
        </Select>
      )}
      <p className="text-[11px] text-muted-foreground">{statusText}</p>
    </div>
  );
}
