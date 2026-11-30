import { ArrowLeftIcon, PlusIcon, RotateCwIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';

import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { ProviderModelPicker } from '../components/provider-model-picker';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { useI18n } from '../i18n';
import { providerName, safeHost, when } from '../lib/format';
import { protocolLabel } from '../lib/labels';
import { useAddProviderModel, useDeleteProviderModel, useProviderModels, useProviders } from '../queries';

/** 与服务端 `src/model-names.ts` 同一个上限：这里先拦一次，人到服务端时不该再被拒。 */
const MAX_MODEL_NAME_BYTES = 128;

const encoder = new TextEncoder();

/**
 * 一条上游的模型清单：**一个页面，不是弹窗**。
 *
 * 这份清单值得一整页，是因为它有两种来源、两种动作：上游这次列了什么（拉取），以及人
 * 亲手确认过什么（增删）。挤进弹窗后，一次「拉取」要在同一个小框里换屏、在几百行勾选
 * 框里滚动、再回到清单核对结果——每一步都在跟弹窗的高度预算抢地方。给它一页，「拉取」
 * 的勾选屏就摆在清单正上方，应用之后清单就在下面变，前后因果一眼能对上。
 *
 * 页面里只有一份事实：`provider_models` 里有什么就列什么。人加一行、删一行都是立刻
 * 落库的（CRUD），没有「草稿」也没有「保存」。
 */
export function ProviderModelsPage() {
  const { t, lang } = useI18n();
  const { id = '' } = useParams();
  const providers = useProviders(true);
  const models = useProviderModels(id === '' ? null : id);
  const add = useAddProviderModel();
  const remove = useDeleteProviderModel();

  const [pulling, setPulling] = useState(false);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const rows = models.data?.models ?? [];
  const names = new Set(rows.map((row) => row.model));
  const busy = add.isPending || remove.isPending;

  const back = (
    <Button variant="outline" size="sm" render={<Link to="/providers" />}>
      <ArrowLeftIcon />
      {t('mp.back')}
    </Button>
  );

  if (providers.isPending) return <SkeletonRows rows={3} cols={3} />;
  if (providers.isError) {
    return <ErrorNote title={t('common.error')} message={(providers.error as Error).message} />;
  }

  const provider = providers.data.items.find((item) => item.id === id) ?? null;
  if (provider === null) {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title={t('mp.missing')} actions={back} />
        <Empty>{t('mp.missing_hint')}</Empty>
      </div>
    );
  }

  const title = providerName(provider.label, safeHost(provider.base_url));

  const submit = async (): Promise<void> => {
    const name = draft.trim();
    if (name === '') return;
    if (names.has(name)) {
      setError(t('pm.duplicate'));
      return;
    }
    if (encoder.encode(name).byteLength > MAX_MODEL_NAME_BYTES) {
      setError(t('pm.too_long', { bytes: MAX_MODEL_NAME_BYTES }));
      return;
    }
    setError(null);
    setNotice(null);
    try {
      await add.mutateAsync({ id: provider.id, model: name });
      setDraft('');
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  const drop = async (model: string): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      await remove.mutateAsync({ id: provider.id, model });
    } catch (caught) {
      setError((caught as Error).message);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t('mp.title', { name: title })} description={t('mp.desc')} actions={back} />

      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="outline" className="font-normal">
          {protocolLabel(provider.protocol, lang)}
        </Badge>
        <span className="font-mono">{provider.base_url}</span>
        {provider.scope === 'pool' ? <Badge variant="secondary">{t('md.pool')}</Badge> : null}
        {provider.enabled === 0 ? <Badge variant="outline">{t('md.up_disabled')}</Badge> : null}
      </div>

      {provider.mine ? null : (
        <Empty className="rounded-xl border">{t('mp.not_mine')}</Empty>
      )}

      {/* 「拉取」的勾选屏就插在清单上方：应用之后，下面那份清单立刻跟着变。 */}
      {provider.mine && pulling ? (
        <Section title={t('mp.pull_title')} description={t('mp.pull_desc')} bodyClassName="p-3">
          <ProviderModelPicker
            providerId={provider.id}
            onCancel={() => setPulling(false)}
            onDone={(added) => {
              setPulling(false);
              setNotice(t('pm.pick_applied', { count: added }));
            }}
          />
        </Section>
      ) : null}

      <Section
        title={t('mp.list_title')}
        description={
          models.data === undefined
            ? undefined
            : `${t('pm.count', { count: rows.length })} · ${
                models.data.models_fetched_at > 0
                  ? t('pm.pulled_at', { time: when(models.data.models_fetched_at) })
                  : t('pm.never_pulled')
              }`
        }
        actions={
          provider.mine ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy || pulling}
              onClick={() => {
                setError(null);
                setNotice(null);
                setPulling(true);
              }}
            >
              <RotateCwIcon />
              {t('mp.pull_action')}
            </Button>
          ) : null
        }
        bodyClassName="flex flex-col"
      >
        {models.isPending ? (
          <div className="p-3">
            <SkeletonRows rows={3} cols={2} />
          </div>
        ) : models.isError ? (
          <div className="p-3">
            <ErrorNote title={t('pm.load_failed')} message={(models.error as Error).message} />
          </div>
        ) : (
          <>
            {notice ? <p className="px-3 pt-2.5 text-[11px] text-muted-foreground">{notice}</p> : null}
            {rows.length === 0 ? (
              <p className="px-3 py-8 text-center text-xs text-muted-foreground">{t('pm.empty')}</p>
            ) : (
              <ul className="divide-y divide-border">
                {rows.map((row) => (
                  <li key={row.model} className="group flex items-center gap-2 px-3 py-2">
                    <span className="min-w-0 flex-1 truncate font-mono text-xs" title={row.model}>
                      {row.model}
                    </span>
                    {row.modalities === null ? (
                      <span className="shrink-0 text-[10px] text-muted-foreground">{t('mp.modalities_unknown')}</span>
                    ) : (
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {row.modalities.input.join('+') || '—'} → {row.modalities.output.join('+') || '—'}
                      </span>
                    )}
                    <span className="w-28 shrink-0 text-right text-[10px] text-muted-foreground tabular-nums">
                      {when(row.fetched_at)}
                    </span>
                    <button
                      type="button"
                      disabled={busy || !provider.mine}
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

            {provider.mine ? (
              <div className="flex flex-col gap-1.5 border-t border-border px-3 py-3">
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
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {t('pm.add_hint', { bytes: MAX_MODEL_NAME_BYTES })}
                </p>
              </div>
            ) : null}

            {error ? (
              <div className="px-3 pb-3">
                <ErrorNote message={error} />
              </div>
            ) : null}
          </>
        )}
      </Section>
    </div>
  );
}
