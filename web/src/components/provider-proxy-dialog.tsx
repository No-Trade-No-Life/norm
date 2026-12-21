import { RefreshCwIcon } from 'lucide-react';
import { useState } from 'react';

import type { CopyKey } from '../copy';
import { useI18n } from '../i18n';
import { latency, providerName, safeHost, when } from '../lib/format';
import { protocolLabel } from '../lib/labels';
import { useProbeProviderProxy, useTestProxy } from '../queries';
import type { Provider, ProviderProxyProbe, ProxyFailureStage } from '../types';
import { Empty, ErrorNote, SkeletonRows } from './page';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';

const STAGE_LABEL_KEY: Record<'ok' | ProxyFailureStage, CopyKey> = {
  ok: 'pr.proxy_stage_ok',
  connect: 'pr.proxy_stage_connect',
  timeout: 'pr.proxy_stage_timeout',
  auth: 'pr.proxy_stage_auth',
  handshake: 'pr.proxy_stage_handshake',
  refused: 'pr.proxy_stage_refused',
  config: 'pr.proxy_stage_config',
};

/**
 * 实时检查一条上游提供商的代理连通状态（`POST /api/v1/providers/:id/proxy/probe`）。
 *
 * 与余额弹窗同口径：打开即实时测一次（`gcTime: 0`），并在探测后自动刷新列表缓存，
 * 让「代理异常」与「代理正常」徽章立即可见。
 */
export function ProviderProxyDialog({
  provider,
  onClose,
  onEdit,
}: {
  provider: Provider;
  onClose: () => void;
  onEdit?: () => void;
}) {
  const { t, lang } = useI18n();
  const query = useProbeProviderProxy(provider.id);
  const data = query.data;
  const title = providerName(provider.label, safeHost(provider.base_url));

  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <span>{t('pr.proxy_title')}</span>
            <Badge variant="outline" className="font-normal">
              {protocolLabel(provider.protocol, lang)}
            </Badge>
          </DialogTitle>
          <DialogDescription>
            <span className="font-medium text-foreground">{title}</span> · {t('pr.proxy_desc')}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          {query.isPending ? (
            <div className="flex flex-col gap-2 py-2">
              <p className="text-xs text-muted-foreground">{t('pr.proxy_loading')}</p>
              <SkeletonRows rows={3} cols={2} />
            </div>
          ) : query.isError ? (
            <ErrorNote title={t('common.error')} message={(query.error as Error).message} />
          ) : data === undefined ? null : !data.configured ? (
            <Empty>{t('pr.proxy_not_configured')}</Empty>
          ) : (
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
                  <code className="font-mono text-[11px] break-all">{data.proxy_hint || provider.proxy_hint}</code>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground">{t('pr.proxy_field_target')}</span>
                  <code className="font-mono text-[11px] break-all">{data.target}</code>
                </div>
              </div>

              {data.ok ? (
                <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
                  {t('pr.proxy_repaired_hint')}
                </p>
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
        </div>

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

/**
 * 新建 / 编辑上游弹窗内嵌的即时「测试代理」控件：
 * - 若输入框里填了新代理地址，则保存前直接测试新地址；
 * - 若在编辑弹窗中留空但已有已保存代理，则测试已保存的那条代理。
 */
export function ProxyTestControl({
  proxyUrl,
  providerId,
  hasSavedProxy = false,
  baseUrl,
  protocol,
  disabled = false,
}: {
  proxyUrl: string;
  providerId?: string;
  hasSavedProxy?: boolean;
  baseUrl?: string;
  protocol?: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const testProxy = useTestProxy();
  const [result, setResult] = useState<ProviderProxyProbe | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);

  const canTest = !disabled && (proxyUrl.trim() !== '' || (Boolean(providerId) && hasSavedProxy));

  const run = async () => {
    setResult(null);
    setRequestError(null);
    try {
      const data = await testProxy.mutateAsync({
        ...(proxyUrl.trim() !== '' ? { proxyUrl: proxyUrl.trim() } : { providerId }),
        baseUrl,
        protocol,
      });
      setResult(data);
    } catch (caught) {
      setRequestError((caught as Error).message);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!canTest || testProxy.isPending}
          onClick={() => void run()}
        >
          <RefreshCwIcon className={testProxy.isPending ? 'animate-spin' : undefined} />
          {testProxy.isPending ? t('pr.proxy_testing') : t('pr.proxy_test_action')}
        </Button>
        {result?.ok ? (
          <span className="text-[11px] text-foreground">
            {t('pr.proxy_test_ok', { latency: latency(result.latency_ms), target: result.target })}
          </span>
        ) : null}
      </div>
      {requestError ? <ErrorNote title={t('pr.proxy_error_title')} message={requestError} /> : null}
      {result && !result.ok ? (
        <ErrorNote
          title={`${t('pr.proxy_error_title')} · ${t(STAGE_LABEL_KEY[result.stage])}`}
          message={result.error ?? t(STAGE_LABEL_KEY[result.stage])}
        />
      ) : null}
    </div>
  );
}
