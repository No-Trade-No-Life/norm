import { PlusIcon } from 'lucide-react';
import { useState } from 'react';

import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { ProxyExitSummaryCell } from '../components/proxy-exit-intel';
import { UpstreamProxyFormDialog, UpstreamProxyProbeDialog } from '../components/upstream-proxy-dialog';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useI18n } from '../i18n';
import { when } from '../lib/format';
import { useDeleteUpstreamProxy, useUpstreamProxies } from '../queries';
import type { UpstreamProxy } from '../types';

export function ProxiesPage() {
  const { t } = useI18n();
  const proxies = useUpstreamProxies(true);
  const remove = useDeleteUpstreamProxy();

  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<UpstreamProxy | null>(null);
  const [probing, setProbing] = useState<UpstreamProxy | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  const items = proxies.data?.items ?? [];

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title={t('px.title')}
        description={t('px.desc')}
        actions={
          <Button onClick={() => setCreating(true)}>
            <PlusIcon />
            {t('action.new_proxy')}
          </Button>
        }
      />

      {remove.isError ? <ErrorNote title={t('common.error')} message={(remove.error as Error).message} /> : null}

      <Section bodyClassName="p-0">
        {proxies.isPending ? (
          <SkeletonRows rows={4} cols={6} />
        ) : proxies.isError ? (
          <div className="p-3">
            <ErrorNote title={t('common.error')} message={(proxies.error as Error).message} />
          </div>
        ) : items.length === 0 ? (
          <Empty className="border-0">{t('px.empty')}</Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('px.col_label')}</TableHead>
                <TableHead>{t('px.col_address')}</TableHead>
                <TableHead>{t('px.col_status')}</TableHead>
                <TableHead className="hidden lg:table-cell">{t('px.col_exit')}</TableHead>
                <TableHead className="hidden md:table-cell">{t('px.col_providers')}</TableHead>
                <TableHead className="text-right">{t('px.col_actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => {
                const confirming = confirmId === item.id;
                const statusTitle = [item.checked_at ? when(item.checked_at) : null, item.error]
                  .filter(Boolean)
                  .join(' — ');
                return (
                  <TableRow key={item.id}>
                    <TableCell className="font-medium">
                      <span className="block max-w-48 truncate" title={item.label ?? item.proxy_hint}>
                        {item.label ?? item.proxy_hint}
                      </span>
                    </TableCell>
                    <TableCell>
                      <code className="block max-w-44 truncate font-mono text-xs text-muted-foreground" title={item.proxy_hint}>
                        {item.proxy_hint}
                      </code>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-col gap-0.5">
                        <div>
                          <Badge
                            variant={
                              item.status === 'error'
                                ? 'destructive'
                                : item.status === 'ok'
                                  ? 'secondary'
                                  : 'outline'
                            }
                            className="cursor-pointer font-normal"
                            title={statusTitle || undefined}
                            onClick={() => setProbing(item)}
                          >
                            {item.status === 'error'
                              ? t('px.status_error')
                              : item.status === 'ok'
                                ? t('px.status_ok')
                                : t('px.status_unchecked')}
                          </Badge>
                        </div>
                        {item.status === 'error' && item.error ? (
                          <span
                            className="max-w-40 cursor-pointer truncate text-[11px] text-destructive hover:underline"
                            title={item.error}
                            onClick={() => setProbing(item)}
                          >
                            {item.error}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="hidden lg:table-cell">
                      <ProxyExitSummaryCell
                        exitIp={item.exit_ip}
                        exitIntel={item.exit_intel}
                        onClick={() => setProbing(item)}
                      />
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      <Badge variant="outline" className="font-normal">
                        {item.providers_count > 0
                          ? t('px.providers_count', { count: item.providers_count })
                          : t('px.providers_none')}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center justify-end gap-1">
                        {confirming ? (
                          <>
                            <Button
                              size="sm"
                              variant="destructive"
                              disabled={remove.isPending}
                              onClick={() =>
                                remove.mutate(item.id, { onSettled: () => setConfirmId(null) })
                              }
                            >
                              {item.providers_count > 0
                                ? t('px.confirm_delete_unbind', { count: item.providers_count })
                                : t('px.confirm_delete')}
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => setConfirmId(null)}>
                              {t('action.cancel')}
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button size="sm" variant="ghost" onClick={() => setProbing(item)}>
                              {t('px.action_check')}
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => setEditing(item)}>
                              {t('action.edit')}
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => setConfirmId(item.id)}>
                              {t('action.delete')}
                            </Button>
                          </>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </Section>

      {creating ? <UpstreamProxyFormDialog proxy={null} onClose={() => setCreating(false)} /> : null}
      {editing ? (
        <UpstreamProxyFormDialog key={editing.id} proxy={editing} onClose={() => setEditing(null)} />
      ) : null}
      {probing ? (
        <UpstreamProxyProbeDialog
          key={probing.id}
          proxy={probing}
          onClose={() => setProbing(null)}
          onEdit={() => setEditing(probing)}
        />
      ) : null}
    </div>
  );
}
