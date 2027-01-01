import { ExternalLinkIcon, GaugeIcon } from 'lucide-react';
import { Link } from 'react-router-dom';

import { ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { policyLabel } from '../lib/labels';
import { Button } from '../components/ui/button';
import { useI18n } from '../i18n';
import { useAttestation, useGasEpochs } from '../queries';

function formatUtc(sec: number): string {
  if (!sec) return '—';
  return new Date(sec * 1_000).toISOString().replace('T', ' ').slice(0, 16);
}

function formatNanosShort(nanos: number): string {
  const sign = nanos < 0 ? '-' : '';
  const abs = Math.abs(nanos);
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}${(abs / 1_000).toFixed(1)}k`;
  return `${sign}${Math.round(abs)}`;
}

export function AttestationPage() {
  const { t, lang } = useI18n();
  const attestation = useAttestation();
  const gasEpochs = useGasEpochs(20);
  const data = attestation.data;
  const gasData = gasEpochs.data;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t('at.title')} description={t('at.desc')} />

      {attestation.isError ? <ErrorNote title={t('at.load_failed')} message={(attestation.error as Error).message} /> : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <Section title={t('at.build_title')} bodyClassName="p-0">
          {attestation.isPending ? (
            <SkeletonRows rows={5} cols={2} />
          ) : (
            <dl className="divide-y divide-border text-sm">
              <Row label={t('at.commit')} value={data?.commit} mono />
              <Row label={t('at.built_at')} value={data?.built_at} mono />
              <Row label={t('at.source_sha')} value={data?.source_sha256} mono wrap />
              <Row label={t('at.assets_sha')} value={data?.assets_sha256} mono wrap />
              <Row
                label={t('at.run')}
                value={
                  data?.run_url ? (
                    <a className="inline-flex items-center gap-1 text-foreground underline underline-offset-2" href={data.run_url} target="_blank" rel="noreferrer">
                      {t('action.open_run')}
                      <ExternalLinkIcon className="size-3.5" />
                    </a>
                  ) : undefined
                }
              />
              <Row
                label={t('at.repo')}
                value={
                  data?.repository ? (
                    <a className="inline-flex items-center gap-1 text-foreground underline underline-offset-2" href={data.repository} target="_blank" rel="noreferrer">
                      {data.repository.replace('https://github.com/', '')}
                      <ExternalLinkIcon className="size-3.5" />
                    </a>
                  ) : undefined
                }
              />
            </dl>
          )}
        </Section>

        <div className="flex flex-col gap-4">
          <Section title={t('at.policy')} bodyClassName="p-0">
            <dl className="divide-y divide-border text-sm">
              <Row label={t('at.policy_logs')} value={data ? policyLabel('logs', data.policy.logs, lang) : undefined} />
              <Row label={t('at.policy_storage')} value={data ? policyLabel('storage', data.policy.storage, lang) : undefined} />
              <Row label={t('at.policy_keys')} value={data ? policyLabel('keys', data.policy.keys, lang) : undefined} />
            </dl>
          </Section>

          <Section title={t('at.how_title')} bodyClassName="p-3">
            <ol className="flex list-decimal flex-col gap-2 pl-4 text-xs leading-relaxed text-muted-foreground">
              <li>{t('at.how_1')}</li>
              <li>
                {t('at.how_2').split('{cmd}')[0]}
                <code className="rounded bg-muted px-1 py-0.5 text-foreground">pnpm i && pnpm build</code>
                {t('at.how_2').split('{cmd}')[1] ?? ''}
              </li>
              <li>{t('at.how_3')}</li>
              <li>{t('at.how_4')}</li>
            </ol>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="outline" size="sm" render={<a href={data?.repository ?? '#'} target="_blank" rel="noreferrer" />}>
                {t('action.open_repo')}
                <ExternalLinkIcon />
              </Button>
              {data?.run_url ? (
                <Button variant="outline" size="sm" render={<a href={data.run_url} target="_blank" rel="noreferrer" />}>
                  {t('action.open_run')}
                  <ExternalLinkIcon />
                </Button>
              ) : null}
            </div>
          </Section>
        </div>
      </div>

      <div id="gas-epochs">
        <Section
          title={t('at.gas_title')}
          description={t('at.gas_desc')}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="default" size="sm" render={<Link to="/gas" />}>
                <GaugeIcon className="size-3.5" />
                {t('at.gas_open_dashboard')}
              </Button>
              <Button variant="outline" size="sm" render={<a href="/api/v1/gas/epochs" target="_blank" rel="noreferrer" />}>
                {t('at.gas_open_json')}
                <ExternalLinkIcon />
              </Button>
            </div>
          }
          bodyClassName="p-0"
        >
          {gasEpochs.isPending ? (
            <SkeletonRows rows={4} cols={4} />
          ) : (
            <div className="divide-y divide-border">
              <dl className="grid divide-y divide-border sm:grid-cols-2 sm:divide-y-0 sm:divide-x">
                <div className="divide-y divide-border">
                  <Row label={t('at.gas_active_epoch')} value={gasData ? `#${gasData.active.epoch_id}` : '#0'} mono />
                  <Row
                    label={t('at.gas_cpu_mult')}
                    value={
                      gasData
                        ? `${(gasData.active.cpu_multiplier_bps / 100).toFixed(2)}% (base ${gasData.active.cpu_base} · ${gasData.active.cpu_per_kb}/KB · stream ${gasData.active.cpu_stream} · bridge ${gasData.active.cpu_bridge})`
                        : '100.00%'
                    }
                    mono
                  />
                </div>
                <div className="divide-y divide-border">
                  <Row
                    label={t('at.gas_read_subsidy')}
                    value={
                      gasData
                        ? `+${(gasData.active.read_subsidy_bps / 100).toFixed(2)}% (${((10_000 + gasData.active.read_subsidy_bps) / 10_000).toFixed(4)}× DirectGas)`
                        : '+0.00% (1.0000× DirectGas)'
                    }
                    mono
                  />
                  <Row
                    label={t('at.gas_bounds')}
                    value={
                      gasData
                        ? t('at.gas_bounds_val', {
                            cpuMin: Math.round(gasData.params.cpu.min_multiplier_bps / 100),
                            cpuMax: Math.round(gasData.params.cpu.max_multiplier_bps / 100),
                            readMin: Math.round(gasData.params.read_subsidy.min_bps / 100),
                            readMax: Math.round(gasData.params.read_subsidy.max_bps / 100),
                            ratio: (gasData.params.read_subsidy.max_accountable_read_ratio_bps / 10_000).toFixed(1),
                          })
                        : undefined
                    }
                  />
                </div>
              </dl>

              {!gasData?.epochs.length ? (
                <p className="px-3 py-4 text-xs text-muted-foreground">{t('at.gas_empty')}</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-muted/40 text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 font-medium">{t('at.gas_col_epoch')}</th>
                        <th className="px-3 py-2 font-medium">{t('at.gas_col_time')}</th>
                        <th className="px-3 py-2 text-right font-medium">{t('at.gas_col_inf')}</th>
                        <th className="px-3 py-2 text-right font-medium">{t('at.gas_col_cpu')}</th>
                        <th className="px-3 py-2 text-right font-medium">{t('at.gas_col_mult')}</th>
                        <th className="px-3 py-2 text-right font-medium">{t('at.gas_col_read')}</th>
                        <th className="px-3 py-2 text-right font-medium">{t('at.gas_col_pool')}</th>
                        <th className="px-3 py-2 font-medium">{t('at.gas_col_status')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border font-mono tabular-nums">
                      {gasData.epochs.map((ep) => {
                        const statusText = ep.skipped_reason
                          ? t('at.gas_status_low')
                          : ep.read_anomaly_clamped
                            ? t('at.gas_status_clamped')
                            : t('at.gas_status_ok');
                        return (
                          <tr key={ep.epoch_id}>
                            <td className="px-3 py-2">#{ep.epoch_id}</td>
                            <td className="px-3 py-2 text-muted-foreground">{formatUtc(ep.effective_at)}</td>
                            <td className="px-3 py-2 text-right">{ep.billed_inferences.toLocaleString('en-US')}</td>
                            <td className="px-3 py-2 text-right">
                              {formatNanosShort(ep.actual_cpu_nanos)} / {formatNanosShort(ep.billed_cpu_nanos)}
                            </td>
                            <td className="px-3 py-2 text-right">{(ep.cpu_multiplier_bps / 100).toFixed(2)}%</td>
                            <td className="px-3 py-2 text-right">
                              {ep.algorithm_version === 'dual_channel_reservoir_pi_v2' || ep.algorithm_version === 'dual_channel_reservoir_pi_v3'
                                ? `+${((ep.read_subsidy_bps ?? 0) / 100).toFixed(2)}% (${(ep.read_ratio_bps / 10_000).toFixed(2)}×)`
                                : `+${ep.read_subsidy_nanos} nUSD (${(ep.read_ratio_bps / 10_000).toFixed(2)}×)`}
                            </td>
                            <td className="px-3 py-2 text-right">
                              {formatNanosShort(ep.cpu_pool_nanos)} / {formatNanosShort(ep.read_pool_nanos)}
                            </td>
                            <td className="px-3 py-2 font-sans">{statusText}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}

function Row({ label, value, mono, wrap }: { label: string; value?: React.ReactNode; mono?: boolean; wrap?: boolean }) {
  const { t } = useI18n();
  const empty = value === null || value === undefined || value === '';
  return (
    <div className="flex items-start gap-3 px-3 py-2">
      <dt className="w-32 shrink-0 text-xs text-muted-foreground">{label}</dt>
      <dd className={mono ? 'min-w-0 flex-1 font-mono text-xs' : 'min-w-0 flex-1 text-xs'}>
        {empty ? (
          <span className="text-muted-foreground">{t('at.empty_value')}</span>
        ) : wrap ? (
          <span className="break-all">{value}</span>
        ) : (
          <span className="break-words">{value}</span>
        )}
      </dd>
    </div>
  );
}
