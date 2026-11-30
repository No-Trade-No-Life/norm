import { PlusIcon, RotateCwIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';

import { useI18n } from '../i18n';
import { providerName, safeHost, when } from '../lib/format';
import { useAddProviderModel, useDeleteProviderModel, useProviderModels, useSyncProviderModels } from '../queries';
import type { Provider } from '../types';
import { ErrorNote, SkeletonRows } from './page';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Separator } from './ui/separator';

/** 与服务端 `src/model-names.ts` 同一个上限：这里先拦一次，人到服务端时不该再被拒。 */
const MAX_MODEL_NAME_BYTES = 128;

const encoder = new TextEncoder();

/**
 * 一条上游的模型清单：**单独一个弹窗，不混进凭证表单**。
 *
 * 两件事本来就不相干：密钥、基址、协议决定「怎么打」，模型名决定「承认哪些名字」。
 * 挤进同一张表单里，加一个名字要重新走一遍密钥那一屏，改一次代理还要先滚过一列型号。
 *
 * 弹窗里只有一份事实：`provider_models` 里有什么就列什么。人加一行、删一行都是立刻
 * 落库的（CRUD），没有「草稿」也没有「保存」；「拉取」是唯一会整份替换清单的动作，
 * 所以它要先确认一次。
 */
export function ProviderModelsDialog({ provider, onClose }: { provider: Provider; onClose: () => void }) {
  const { t } = useI18n();
  const models = useProviderModels(provider.id);
  const add = useAddProviderModel();
  const remove = useDeleteProviderModel();
  const sync = useSyncProviderModels(provider.id);

  const [draft, setDraft] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [confirmPull, setConfirmPull] = useState(false);

  const names = models.data?.models ?? [];
  const rows = models.data?.models ?? [];
  const busy = add.isPending || remove.isPending || sync.isPending;

  const submit = async (): Promise<void> => {
    const name = draft.trim();
    if (name === '') return;
    if (names.some((row) => row.model === name)) {
      setError(t('pm.duplicate'));
      return;
    }
    if (encoder.encode(name).byteLength > MAX_MODEL_NAME_BYTES) {
      setError(t('pm.too_long', { bytes: MAX_MODEL_NAME_BYTES }));
      return;
    }
    setError(null);
    try {
      await add.mutateAsync({ id: provider.id, model: name });
      setDraft('');
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  const drop = async (model: string): Promise<void> => {
    setError(null);
    try {
      await remove.mutateAsync({ id: provider.id, model });
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  const pull = async (): Promise<void> => {
    setError(null);
    setConfirmPull(false);
    try {
      const result = await sync.mutateAsync(provider.id);
      if (!result.ok) setError(result.error ?? t('pm.pull_failed'));
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {t('pm.title')} · {providerName(provider.label, safeHost(provider.base_url))}
          </DialogTitle>
        </DialogHeader>

        {models.isPending ? (
          <SkeletonRows rows={3} cols={2} />
        ) : models.isError ? (
          <ErrorNote title={t('pm.load_failed')} message={(models.error as Error).message} />
        ) : (
          <div className="grid gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <Label>{t('pm.list_title')}</Label>
                <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                  {t('pm.count', { count: rows.length })}
                  {' · '}
                  {models.data.models_fetched_at > 0
                    ? t('pm.pulled_at', { time: when(models.data.models_fetched_at) })
                    : t('pm.never_pulled')}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => {
                  if (rows.length === 0) void pull();
                  else setConfirmPull(true);
                }}
              >
                <RotateCwIcon className={sync.isPending ? 'animate-spin' : undefined} />
                {sync.isPending ? t('pm.pulling') : t('pm.pull')}
              </Button>
            </div>

            {confirmPull ? (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/5 px-2.5 py-2 text-xs">
                <span className="min-w-0 flex-1">{t('pm.pull_confirm', { count: rows.length })}</span>
                <Button size="sm" variant="outline" onClick={() => setConfirmPull(false)}>
                  {t('action.cancel')}
                </Button>
                <Button size="sm" variant="destructive" disabled={sync.isPending} onClick={() => void pull()}>
                  {t('pm.pull_action')}
                </Button>
              </div>
            ) : null}

            {/* 高度钉死：上游列出两百个型号也不该把弹窗撑到屏幕外，滚动发生在这块自己身上。 */}
            <div className="max-h-80 overflow-y-auto rounded-lg border border-border">
              {rows.length === 0 ? (
                <p className="px-3 py-6 text-center text-xs text-muted-foreground">{t('pm.empty')}</p>
              ) : (
                <ul className="divide-y divide-border">
                  {rows.map((row) => (
                    <li key={row.model} className="group flex items-center gap-2 px-2.5 py-1.5">
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={row.model}>
                        {row.model}
                      </span>
                      <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                        {when(row.fetched_at)}
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-destructive disabled:opacity-40"
                        aria-label={t('pm.remove', { name: row.model })}
                        onClick={() => void drop(row.model)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <Separator />

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <Input
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    void submit();
                  }}
                  placeholder={t('pm.add_placeholder')}
                  spellCheck={false}
                  autoComplete="off"
                />
                <Button variant="outline" disabled={add.isPending || draft.trim() === ''} onClick={() => void submit()}>
                  <PlusIcon />
                  {t('pm.add')}
                </Button>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pm.add_hint', { bytes: MAX_MODEL_NAME_BYTES })}</p>
            </div>

            {error ? <ErrorNote message={error} /> : null}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('action.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
