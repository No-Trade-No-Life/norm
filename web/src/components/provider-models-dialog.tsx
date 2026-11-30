import { PlusIcon, RotateCwIcon, XIcon } from 'lucide-react';
import { useMemo, useState } from 'react';

import { useI18n } from '../i18n';
import { providerName, safeHost, when } from '../lib/format';
import { useProviderModels, useSaveProviderModels, useSyncProviderModels } from '../queries';
import type { Provider } from '../types';
import { ErrorNote, SkeletonRows } from './page';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Separator } from './ui/separator';

/** 与服务端 `src/model-names.ts` 同一组上限：这里先拦一次，人到服务端时不该再被拒。 */
const MAX_CUSTOM_MODELS = 64;
const MAX_MODEL_NAME_BYTES = 128;

const encoder = new TextEncoder();

/**
 * 一条上游的模型名：**单独一个弹窗，不混进凭证表单**。
 *
 * 两件事本来就不相干：密钥、基址、协议决定「怎么打」，模型名决定「承认哪些名字」。
 * 挤进同一张表单里，换一份名单要重新走一遍密钥那一屏，改一次代理还要先滚过一列型号。
 *
 * 弹窗里两份事实分开放：
 *   · 自定义名单（可改）——人替这条上游说的话，与上游清单取并集；
 *   · 上游清单（只读）——上一次真的问到的型号，点一个就加进名单；「从上游同步」现在就再问一次。
 */
export function ProviderModelsDialog({ provider, onClose }: { provider: Provider; onClose: () => void }) {
  const { t } = useI18n();
  const models = useProviderModels(provider.id);
  const save = useSaveProviderModels();
  const sync = useSyncProviderModels();

  /** `null` = 还没动过，显示服务端的值；动过之后以本地草稿为准（不必先写库）。 */
  const [draftNames, setDraftNames] = useState<string[] | null>(null);
  const [draft, setDraft] = useState('');
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const names = draftNames ?? models.data?.custom_models ?? [];
  const probed = models.data?.probed_models ?? [];
  const probedSet = useMemo(() => new Set(probed), [probed]);

  /** 上游清单里还能加的那些：已经在名单里的不重复出现，筛掉的只是显示。 */
  const addable = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return probed.filter((name) => !names.includes(name) && (needle === '' || name.toLowerCase().includes(needle)));
  }, [probed, names, filter]);

  const customOnly = useMemo(() => names.filter((name) => !probedSet.has(name)), [names, probedSet]);

  const add = (raw: string): boolean => {
    const name = raw.trim();
    if (name === '') return false;
    if (names.includes(name)) {
      setError(t('pm.duplicate'));
      return false;
    }
    if (encoder.encode(name).byteLength > MAX_MODEL_NAME_BYTES) {
      setError(t('pm.too_long', { bytes: MAX_MODEL_NAME_BYTES }));
      return false;
    }
    if (names.length >= MAX_CUSTOM_MODELS) {
      setError(t('pm.too_many', { max: MAX_CUSTOM_MODELS }));
      return false;
    }
    setError(null);
    setDraftNames([...names, name]);
    return true;
  };

  const remove = (name: string) => {
    setError(null);
    setDraftNames(names.filter((entry) => entry !== name));
  };

  const submit = async () => {
    setError(null);
    try {
      await save.mutateAsync({ id: provider.id, models: names });
      onClose();
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  const runSync = async () => {
    setSyncError(null);
    try {
      const result = await sync.mutateAsync(provider.id);
      if (!result.ok) setSyncError(result.error ?? t('pm.sync_failed'));
    } catch (caught) {
      setSyncError((caught as Error).message);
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
          <DialogDescription>{t('pm.desc')}</DialogDescription>
        </DialogHeader>

        {models.isPending ? (
          <SkeletonRows rows={3} cols={2} />
        ) : models.isError ? (
          <ErrorNote title={t('pm.load_failed')} message={(models.error as Error).message} />
        ) : (
          <div className="grid gap-4">
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <Label>{t('pm.custom_title')}</Label>
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {t('pm.custom_count', { count: names.length, max: MAX_CUSTOM_MODELS })}
                </span>
              </div>
              {/* 高度钉死：64 个名字也不该把弹窗撑到屏幕外，滚动发生在这块自己身上。 */}
              <div className="flex max-h-28 min-h-8 flex-wrap content-start items-start gap-1 overflow-y-auto rounded-lg border border-border bg-muted/20 p-1.5">
                {names.length === 0 ? (
                  <span className="px-1 py-1 text-[11px] text-muted-foreground">{t('pm.custom_empty')}</span>
                ) : (
                  names.map((name) => (
                    <span
                      key={name}
                      className="inline-flex h-6 items-center gap-1 rounded-full border border-border bg-background pr-1 pl-2 font-mono text-[11px]"
                    >
                      <span className="max-w-72 truncate" title={name}>
                        {name}
                      </span>
                      <button
                        type="button"
                        className="rounded-full p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                        aria-label={t('pm.remove', { name })}
                        onClick={() => remove(name)}
                      >
                        <XIcon className="size-3" />
                      </button>
                    </span>
                  ))
                )}
              </div>
              <div className="flex items-center gap-2">
                <Input
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    if (add(draft)) setDraft('');
                  }}
                  placeholder={t('pm.add_placeholder')}
                  spellCheck={false}
                  autoComplete="off"
                />
                <Button
                  variant="outline"
                  onClick={() => {
                    if (add(draft)) setDraft('');
                  }}
                >
                  {t('pm.add')}
                </Button>
              </div>
              <p className="text-[11px] leading-relaxed text-muted-foreground">{t('pm.custom_hint', { max: MAX_CUSTOM_MODELS })}</p>
            </div>

            <Separator />

            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <Label>{t('pm.probed_title')}</Label>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
                    {probed.length === 0
                      ? t('pm.probed_never')
                      : t('pm.probed_desc', { count: probed.length })}
                    {models.data.models_fetched_at > 0
                      ? ` · ${t('pm.probed_time', { time: when(models.data.models_fetched_at) })}`
                      : ''}
                  </p>
                </div>
                <Button variant="outline" size="sm" disabled={sync.isPending} onClick={() => void runSync()}>
                  <RotateCwIcon className={sync.isPending ? 'animate-spin' : undefined} />
                  {sync.isPending ? t('pm.syncing') : t('pm.sync')}
                </Button>
              </div>

              {probed.length > 0 ? (
                <>
                  <Input
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder={t('pm.search')}
                    className="h-7 text-xs"
                    spellCheck={false}
                  />
                  <div className="flex max-h-40 min-h-8 flex-wrap content-start items-start gap-1 overflow-y-auto rounded-lg border border-border p-1.5">
                    {addable.length === 0 ? (
                      <span className="px-1 py-1 text-[11px] text-muted-foreground">{t('pm.probed_empty_filter')}</span>
                    ) : (
                      addable.map((name) => (
                        <button
                          key={name}
                          type="button"
                          onClick={() => add(name)}
                          title={name}
                          className="inline-flex h-6 max-w-72 items-center gap-1 rounded-full border border-dashed border-border bg-background px-2 font-mono text-[11px] text-muted-foreground hover:border-solid hover:text-foreground"
                        >
                          <PlusIcon className="size-3 shrink-0" />
                          <span className="truncate">{name}</span>
                        </button>
                      ))
                    )}
                  </div>
                </>
              ) : null}

              {customOnly.length > 0 ? (
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {t('pm.custom_only', { count: customOnly.length })}
                </p>
              ) : null}
              {syncError ? <ErrorNote title={t('pm.sync_failed')} message={syncError} /> : null}
            </div>

            {error ? <ErrorNote message={error} /> : null}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('action.cancel')}
          </Button>
          <Button onClick={() => void submit()} disabled={save.isPending || models.isError}>
            {save.isPending ? t('pm.saving') : t('action.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
