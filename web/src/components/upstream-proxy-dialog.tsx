import { RefreshCwIcon } from 'lucide-react';
import { useState } from 'react';

import { useI18n } from '../i18n';
import { latency, when } from '../lib/format';
import { useCreateUpstreamProxy, useProbeUpstreamProxy, useUpdateUpstreamProxy } from '../queries';
import type { UpstreamProxy } from '../types';
import { ErrorNote, SkeletonRows } from './page';
import { ProxyExitIntelCard } from './proxy-exit-intel';
import { ProxyTestControl, STAGE_LABEL_KEY } from './provider-proxy-dialog';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import { Input } from './ui/input';
import { Label } from './ui/label';

/**
 * 新建或编辑上游代理节点弹窗：
 * - 新建时要求填写代理连接方式，保存前可一键测试；创建成功后把新节点回传给 `onCreated`；
 * - 编辑时连接方式留空表示仅修改名称，填写新地址则会重新封装并同步生效于所有关联上游。
 */
export function UpstreamProxyFormDialog({
  proxy,
  onClose,
  onCreated,
  baseUrl,
  protocol,
}: {
  proxy: UpstreamProxy | null;
  onClose: () => void;
  onCreated?: (created: UpstreamProxy) => void;
  baseUrl?: string;
  protocol?: string;
}) {
  const { t } = useI18n();
  const create = useCreateUpstreamProxy();
  const update = useUpdateUpstreamProxy();
  const isEdit = proxy !== null;

  const [label, setLabel] = useState(proxy?.label ?? '');
  const [proxyUrl, setProxyUrl] = useState('');
  const [error, setError] = useState<string | null>(null);

  const busy = create.isPending || update.isPending;

  const submit = async () => {
    setError(null);
    const trimmedUrl = proxyUrl.trim();
    if (!isEdit && trimmedUrl === '') {
      setError(t('px.missing_url'));
      return;
    }
    try {
      const normalizedLabel = label.trim() === '' ? null : label.trim();
      if (isEdit) {
        await update.mutateAsync({
          id: proxy.id,
          body: {
            label: normalizedLabel,
            ...(trimmedUrl !== '' ? { proxy_url: trimmedUrl } : {}),
          },
        });
        onClose();
      } else {
        const created = await create.mutateAsync({
          label: normalizedLabel,
          proxy_url: trimmedUrl,
        });
        onCreated?.(created);
        onClose();
      }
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
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{isEdit ? t('px.edit_title') : t('px.new_title')}</DialogTitle>
          <DialogDescription>{isEdit ? t('px.edit_desc') : t('px.new_desc')}</DialogDescription>
        </DialogHeader>

        <DialogBody className="grid gap-3">
          <div className="flex flex-col gap-1.5">
            <Label>{t('px.field_label')}</Label>
            <Input
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              placeholder={t('px.field_label_placeholder')}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>{t('px.field_url')}</Label>
            {isEdit ? (
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {t('pr.field_proxy_current', { hint: proxy.proxy_hint })}
              </p>
            ) : null}
            {isEdit && proxy.status === 'error' && proxy.error ? (
              <ErrorNote
                title={t('pr.proxy_error_title')}
                message={t('pr.proxy_current_error', { reason: proxy.error })}
              />
            ) : null}
            <Input
              value={proxyUrl}
              onChange={(event) => setProxyUrl(event.target.value)}
              placeholder={isEdit ? t('px.field_url_keep') : t('pr.field_proxy_placeholder')}
              autoComplete="off"
              spellCheck={false}
            />
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {isEdit ? t('px.field_url_edit_hint') : t('pr.field_proxy_hint')}
            </p>
            <ProxyTestControl
              proxyUrl={proxyUrl}
              proxyId={isEdit ? proxy.id : undefined}
              baseUrl={baseUrl}
              protocol={protocol}
            />
          </div>

        </DialogBody>

        {error ? (
          <div className="shrink-0">
            <ErrorNote message={error} />
          </div>
        ) : null}

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {t('action.cancel')}
          </Button>
          <Button onClick={() => void submit()} disabled={busy}>
            {busy ? (isEdit ? t('pr.saving') : t('pr.creating')) : isEdit ? t('action.save') : t('action.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 实时检测一条已保存上游代理节点的连通性弹窗（`POST /api/v1/proxies/:id/probe`）。 */
export function UpstreamProxyProbeDialog({
  proxy,
  onClose,
  onEdit,
}: {
  proxy: UpstreamProxy;
  onClose: () => void;
  onEdit?: () => void;
}) {
  const { t } = useI18n();
  const query = useProbeUpstreamProxy(proxy.id);
  const data = query.data;
  const title = proxy.label ?? proxy.proxy_hint;

  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('px.probe_title')}</DialogTitle>
          <DialogDescription>
            <span className="font-medium text-foreground">{title}</span> · {t('px.probe_desc')}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-3">
          {query.isPending ? (
            <div className="flex flex-col gap-2 py-2">
              <p className="text-xs text-muted-foreground">{t('pr.proxy_loading')}</p>
              <SkeletonRows rows={3} cols={2} />
            </div>
          ) : query.isError ? (
            <ErrorNote title={t('common.error')} message={(query.error as Error).message} />
          ) : data === undefined ? null : (
            <>
              <div className="grid gap-2 rounded-md border border-border px-3 py-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground">{t('pr.proxy_field_stage')}</span>
                  <Badge variant={data.ok ? 'secondary' : 'destructive'} className="font-normal">
                    {t(STAGE_LABEL_KEY[data.stage])}
                    {typeof data.status_code === 'number' ? ` (HTTP ${data.status_code})` : ''}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground">{t('pr.proxy_field_address')}</span>
                  <code className="font-mono text-[11px] break-all">{data.proxy_hint || proxy.proxy_hint}</code>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground">{t('pr.proxy_field_target')}</span>
                  <code className="font-mono text-[11px] break-all">{data.target}</code>
                </div>
              </div>

              {data.ok ? (
                <>
                  <ProxyExitIntelCard exit={data.exit} />
                  <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
                    {t('pr.proxy_repaired_hint')}
                  </p>
                </>
              ) : (
                <ErrorNote
                  title={t('pr.proxy_error_title')}
                  message={data.error ?? t(STAGE_LABEL_KEY[data.stage])}
                />
              )}

              <div className="text-[11px] text-muted-foreground">
                {t('pr.proxy_checked_at', {
                  latency: latency(data.latency_ms),
                  time: when(data.checked_at),
                })}
              </div>
            </>
          )}
        </DialogBody>

        <DialogFooter>
          {onEdit ? (
            <Button
              variant="outline"
              onClick={() => {
                onClose();
                onEdit();
              }}
            >
              {t('pr.proxy_edit')}
            </Button>
          ) : null}
          <Button variant="outline" onClick={() => void query.refetch()} disabled={query.isFetching}>
            <RefreshCwIcon className={query.isFetching ? 'animate-spin' : undefined} />
            {t('pr.proxy_recheck')}
          </Button>
          <Button onClick={onClose}>{t('pr.balance_close')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
