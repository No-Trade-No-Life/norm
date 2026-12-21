import { useEffect, useMemo, useState } from 'react';

import { useI18n } from '../i18n';
import { useApplyProviderModels, useProbeProviderModels, useProviderModels } from '../queries';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Label } from './ui/label';
import { ErrorNote, SkeletonRows } from './page';

/**
 * 「拉取」的第二步：把上游这次列出的型号摆出来，由人勾选。
 *
 * 拉取本身**只问不写**：上游这次答了什么，就在这个列表里；写进 `provider_models` 的
 * 只有勾中的那几个，而且**只补缺失的行**——表里已经有的名字标成「已有」并禁选，它们
 * 带着上次确认的模态与时刻，不该被一次新的拉取悄悄改写。这次没勾的名字一个都不会被删：
 * 想删有删除按钮，想改先删再勾。
 *
 * 选择状态记的是「哪些新名字被取消勾选」(`unpicked`)，不是「哪些被勾上」：上游能列
 * 几百个名字，默认全选才是这个动作的常态，一个 `Set` 里躺着三条取消记录，比躺着两百条
 * 勾选记录便宜，也让「上游变了之后重问一次」自然回到全选。
 */
export function ProviderModelPicker({
  providerId,
  onCancel,
  onDone,
}: {
  providerId: string;
  onCancel: () => void;
  /** 应用成功之后：`added` 是这次真的插进去了几行。 */
  onDone: (added: number) => void;
}) {
  const { t } = useI18n();
  // 「已有的名字」直接读清单这一份缓存：上游页的弹窗已经读过一次，这里是同一个 key，
  // 不会多打一次接口；模型页则靠这一次读，把「已有」标出来。
  const models = useProviderModels(providerId);
  const probe = useProbeProviderModels(providerId);
  const apply = useApplyProviderModels();

  const existing = useMemo(
    () => new Set((models.data?.models ?? []).map((row) => row.model)),
    [models.data],
  );

  const [unpicked, setUnpicked] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<string | null>(null);

  // 重新问一次（失败后点「再问一次」）时把上一次的取消记录清掉：那是一份新答案，
  // 不该继承上一份答案里「这个我不要」的判断。
  const probedAt = probe.dataUpdatedAt;
  useEffect(() => {
    setUnpicked(new Set());
  }, [probedAt]);

  const rows = probe.data?.models ?? [];
  const fresh = useMemo(() => rows.filter((row) => !existing.has(row.model)), [rows, existing]);
  const selected = fresh.filter((row) => !unpicked.has(row.model));
  const known = rows.length - fresh.length;
  const busy = apply.isPending;

  const toggle = (model: string): void => {
    if (existing.has(model)) return;
    setUnpicked((current) => {
      const next = new Set(current);
      if (next.has(model)) next.delete(model);
      else next.add(model);
      return next;
    });
  };

  const run = async (): Promise<void> => {
    setError(null);
    try {
      const result = await apply.mutateAsync({
        id: providerId,
        models: selected.map((row) => ({ model: row.model, modalities: row.modalities })),
      });
      onDone(result.added);
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  if (models.isPending || probe.isPending) return <SkeletonRows rows={4} cols={2} />;

  if (models.isError) {
    return <ErrorNote title={t('pm.load_failed')} message={(models.error as Error).message} />;
  }

  if (probe.isError || probe.data === undefined) {
    return (
      <div className="grid gap-3">
        <ErrorNote title={t('pm.pull_failed')} message={(probe.error as Error)?.message ?? ''} />
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            {t('action.cancel')}
          </Button>
          <Button variant="outline" onClick={() => void probe.refetch()}>
            {t('pm.pick_retry')}
          </Button>
        </div>
      </div>
    );
  }

  if (!probe.data.ok) {
    const failedTitle = probe.data.error_source === 'proxy' ? t('pm.pull_proxy_failed') : t('pm.pull_failed');
    return (
      <div className="grid gap-3">
        <ErrorNote title={failedTitle} message={probe.data.error ?? ''} />
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            {t('action.cancel')}
          </Button>
          <Button variant="outline" onClick={() => void probe.refetch()}>
            {t('pm.pick_retry')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="min-w-0">
          <Label>{t('pm.pick_title')}</Label>
          <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
            {t('pm.pick_count', { selected: selected.length, total: fresh.length })}
            {known > 0 ? ` · ${t('pm.pick_known_count', { count: known })}` : ''}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || selected.length === fresh.length}
            onClick={() => setUnpicked(new Set())}
          >
            {t('pm.pick_all')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || selected.length === 0}
            onClick={() => setUnpicked(new Set(fresh.map((row) => row.model)))}
          >
            {t('pm.pick_none')}
          </Button>
        </div>
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pm.pick_hint')}</p>

      {/* 高度钉死：上游列两百个型号也不该把弹窗撑到屏幕外，滚动发生在这块自己身上。 */}
      <div className="max-h-80 overflow-y-auto rounded-lg border border-border">
        {rows.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-muted-foreground">{t('pm.pick_empty_upstream')}</p>
        ) : (
          <ul className="divide-y divide-border">
            {rows.map((row) => {
              const already = existing.has(row.model);
              const checked = !already && !unpicked.has(row.model);
              return (
                <li
                  key={row.model}
                  className={already ? 'flex items-center gap-2 px-2.5 py-1.5 opacity-60' : 'flex cursor-pointer items-center gap-2 px-2.5 py-1.5 hover:bg-muted/50'}
                  onClick={() => toggle(row.model)}
                >
                  <Checkbox
                    checked={checked}
                    disabled={busy || already}
                    aria-label={row.model}
                    // 点在这一行哪儿都算勾/取消：勾选框只负责显示状态与键盘，状态在行上改。
                    onCheckedChange={() => undefined}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={row.model}>
                    {row.model}
                  </span>
                  {row.modalities === null ? null : (
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {[...row.modalities.input].join('+') || '—'} → {[...row.modalities.output].join('+') || '—'}
                    </span>
                  )}
                  {already ? (
                    <Badge variant="outline" className="shrink-0 text-[10px] font-normal">
                      {t('pm.pick_known')}
                    </Badge>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {rows.length > 0 && fresh.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">{t('pm.pick_nothing_new')}</p>
      ) : null}

      {error ? <ErrorNote message={error} /> : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="outline" onClick={onCancel} disabled={busy}>
          {t('action.cancel')}
        </Button>
        <Button disabled={busy || selected.length === 0} onClick={() => void run()}>
          {apply.isPending ? t('pm.pick_applying') : t('pm.pick_apply', { count: selected.length })}
        </Button>
      </div>
    </div>
  );
}
