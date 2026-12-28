import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from '@tanstack/react-table';
import { ExternalLinkIcon, RefreshCwIcon, ShieldCheckIcon } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { VoucherDialog, WithdrawalStatusBadge } from '../components/funds-shared';
import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { Button } from '../components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog';
import { Input } from '../components/ui/input';
import { Label } from '../components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useI18n } from '../i18n';
import { shortAddress, shortHash, usd, when } from '../lib/format';
import { formatMaxUsdcInput, formatUsdcRaw, parseUsdInputToNanos } from '../lib/funds-utils';
import { useCreateGasWithdrawal, useFunds, useFundsReserve } from '../queries';
import type { PublicGasWithdrawal, WithdrawalMode, WithdrawalVoucher } from '../types';

/**
 * 公开验资与站点 Gas 守恒独立页（位于「可信」导航分组下）。
 *
 * 匿名公开展示全站账本守恒项、BaseVault 热/冷金库实时链上 USDC 余额、不可升级合约元数据
 * 与公开站点 Gas 提取审计流水；仅对后端白名单地址（`GAS_TREASURY_ADDRESSES`）暴露提取入口。
 */
export function ReservePage() {
  const { t } = useI18n();
  const reserve = useFundsReserve();
  const funds = useFunds(true);
  const createGasWithdrawal = useCreateGasWithdrawal();

  const reserveData = reserve.data;
  const fundsData = funds.data;
  const explorerUrl = reserveData?.explorer_url ?? fundsData?.explorer_url ?? 'https://basescan.org';

  // 站点实收 Gas 提取弹窗与自领永久支票弹窗
  const [gasDialogOpen, setGasDialogOpen] = useState(false);
  const [gasRecipient, setGasRecipient] = useState('');
  const [gasAmountText, setGasAmountText] = useState('');
  const [gasMode, setGasMode] = useState<WithdrawalMode>('relay');
  const [gasError, setGasError] = useState<string | null>(null);
  const [activeVoucher, setActiveVoucher] = useState<WithdrawalVoucher | null>(null);

  useEffect(() => {
    if (fundsData && !fundsData.relay_enabled && gasMode === 'relay') {
      setGasMode('self');
    }
  }, [fundsData, gasMode]);

  const modeOptions = useMemo(() => {
    const items: Array<{ value: WithdrawalMode; label: string }> = [];
    if (fundsData?.relay_enabled ?? true) {
      items.push({ value: 'relay', label: t('fn.mode_relay') });
    }
    items.push({ value: 'self', label: t('fn.mode_self') });
    return items;
  }, [fundsData?.relay_enabled, t]);

  const submitGasWithdrawal = (e: React.FormEvent) => {
    e.preventDefault();
    setGasError(null);

    const trimmedRecipient = gasRecipient.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(trimmedRecipient)) {
      setGasError(t('fn.withdraw_invalid_recipient'));
      return;
    }
    const nanos = parseUsdInputToNanos(gasAmountText);
    if (nanos === null) {
      setGasError(t('fn.withdraw_invalid_amount'));
      return;
    }
    const maxGas = reserveData?.ledger.withdrawable_gas_nanos ?? 0;
    if (nanos > maxGas) {
      setGasError(t('fn.withdraw_insufficient'));
      return;
    }

    createGasWithdrawal.mutate(
      { recipient: trimmedRecipient, amount_nanos: nanos, mode: gasMode },
      {
        onSuccess: (res) => {
          setGasDialogOpen(false);
          setGasAmountText('');
          const voucher = (res.withdrawal as { voucher?: WithdrawalVoucher }).voucher;
          if (gasMode === 'self' && voucher) {
            setActiveVoucher(voucher);
          }
        },
        onError: (err) => {
          setGasError((err as Error).message);
        },
      },
    );
  };

  // 公开站点 Gas 提取审计记录表
  const gasColumns = useMemo<ColumnDef<PublicGasWithdrawal>[]>(
    () => [
      {
        accessorKey: 'created_at',
        header: () => t('fn.col_time'),
        cell: ({ row }) => (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">{when(row.original.created_at)}</span>
        ),
      },
      {
        accessorKey: 'recipient',
        header: () => t('fn.col_recipient'),
        cell: ({ row }) => (
          <a
            href={`${explorerUrl}/address/${row.original.recipient}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-mono text-xs hover:underline"
          >
            {shortAddress(row.original.recipient)}
            <ExternalLinkIcon className="size-3 text-muted-foreground" />
          </a>
        ),
      },
      {
        accessorKey: 'amount_nanos',
        header: () => <span className="block text-right">{t('fn.col_amount')}</span>,
        cell: ({ row }) => (
          <div className="text-right font-mono text-xs font-medium tabular-nums">
            {usd(row.original.amount_nanos)}
          </div>
        ),
      },
      {
        accessorKey: 'status',
        header: () => t('fn.col_status'),
        cell: ({ row }) => <WithdrawalStatusBadge status={row.original.status} />,
      },
      {
        id: 'tx',
        header: () => <span className="block text-right">{t('fn.col_actions')}</span>,
        cell: ({ row }) => (
          <div className="flex justify-end">
            {row.original.tx_hash ? (
              <a
                href={`${explorerUrl}/tx/${row.original.tx_hash}`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-mono text-xs hover:underline"
              >
                {shortHash(row.original.tx_hash)}
                <ExternalLinkIcon className="size-3 text-muted-foreground" />
              </a>
            ) : (
              <span className="text-xs text-muted-foreground">—</span>
            )}
          </div>
        ),
      },
    ],
    [explorerUrl, t],
  );

  const gasWithdrawalsData = useMemo(
    () => reserveData?.recent_gas_withdrawals ?? [],
    [reserveData?.recent_gas_withdrawals],
  );
  const gasTable = useReactTable({
    data: gasWithdrawalsData,
    columns: gasColumns,
    getCoreRowModel: getCoreRowModel(),
  });

  const reserveCards = [
    { label: t('fn.res_total_recharge'), value: usd(reserveData?.ledger.total_recharge_nanos) },
    { label: t('fn.res_total_withdraw'), value: usd(reserveData?.ledger.total_user_withdraw_nanos) },
    { label: t('fn.res_positive_bal'), value: usd(reserveData?.ledger.positive_balances_nanos) },
    { label: t('fn.res_overdraft'), value: usd(reserveData?.ledger.overdraft_deficit_nanos) },
    { label: t('fn.res_gas_withdrawn'), value: usd(reserveData?.ledger.total_gas_withdrawn_nanos) },
    { label: t('fn.res_gas_withdrawable'), value: usd(reserveData?.ledger.withdrawable_gas_nanos), emphasis: true },
    { label: t('fn.res_expected_onchain'), value: usd(reserveData?.ledger.expected_onchain_usdc_nanos) },
    {
      label: t('fn.res_vault_onchain'),
      value: reserveData?.onchain ? formatUsdcRaw(reserveData.onchain.vault_usdc_raw) : '—',
    },
    ...(reserveData?.hot_cold_cap_enabled || reserveData?.onchain?.cold_usdc_raw
      ? [
          {
            label: t('fn.res_cold_onchain'),
            value: reserveData?.onchain?.cold_usdc_raw ? formatUsdcRaw(reserveData.onchain.cold_usdc_raw) : '—',
          },
          {
            label: t('fn.res_hot_cap'),
            value:
              reserveData?.hot_float_max_raw !== null && reserveData?.hot_float_max_raw !== undefined
                ? formatUsdcRaw(reserveData.hot_float_max_raw)
                : '—',
          },
        ]
      : []),
    {
      label: t('fn.res_unswept'),
      value: reserveData ? formatUsdcRaw(reserveData.ledger.total_unswept_usdc_raw) : '—',
    },
    ...(reserveData?.unified_deposit_enabled || (reserveData?.ledger.in_flight_cctp_usdc_raw ?? 0) > 0
      ? [
          {
            label: t('fn.res_in_flight_cctp'),
            value: reserveData ? formatUsdcRaw(reserveData.ledger.in_flight_cctp_usdc_raw ?? 0) : '—',
          },
        ]
      : []),
  ];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageHeader
        title={t('fn.reserve_title')}
        description={t('fn.reserve_desc')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {fundsData?.can_withdraw_gas && fundsData.withdraw_signing_enabled ? (
              <Button size="sm" variant="outline" onClick={() => setGasDialogOpen(true)}>
                <ShieldCheckIcon className="size-3.5" />
                {t('fn.gas_withdraw_btn')}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={reserve.isFetching}
              onClick={() => void reserve.refetch()}
            >
              <RefreshCwIcon className={reserve.isFetching ? 'size-3.5 animate-spin' : 'size-3.5'} />
              {t('action.refresh')}
            </Button>
          </div>
        }
      />

      {reserve.isError ? <ErrorNote message={(reserve.error as Error).message} /> : null}

      {/* 账本守恒与链上储备总览 */}
      <Section className="min-w-0" title={t('fn.res_section_ledger')} bodyClassName="p-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {reserveCards.map((item) => (
            <div key={item.label} className="rounded-lg border border-border/60 px-3 py-2">
              <p className="text-[11px] text-muted-foreground">{item.label}</p>
              <p
                className={
                  item.emphasis
                    ? 'mt-0.5 font-mono text-sm font-semibold tabular-nums'
                    : 'mt-0.5 font-mono text-sm tabular-nums'
                }
              >
                {reserve.isPending ? '—' : item.value}
              </p>
            </div>
          ))}
        </div>
      </Section>

      {/* 合约公开元数据 */}
      <Section className="min-w-0" title={t('fn.res_section_contracts')} bodyClassName="p-4">
        <dl className="divide-y divide-border rounded-lg border border-border text-xs">
          <div className="flex flex-wrap items-center gap-2 px-3 py-2">
            <dt className="w-full shrink-0 text-muted-foreground sm:w-48">{t('fn.res_vault_contract')}</dt>
            <dd className="min-w-0 flex-1 font-mono break-all">
              {reserveData?.vault_address ? (
                <a
                  href={`${explorerUrl}/address/${reserveData.vault_address}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 hover:underline"
                >
                  {reserveData.vault_address}
                  <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                </a>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap items-center gap-2 px-3 py-2">
            <dt className="w-full shrink-0 text-muted-foreground sm:w-48">{t('fn.res_deposit_router_contract')}</dt>
            <dd className="min-w-0 flex-1 font-mono break-all">
              {reserveData?.deposit_router_address ? (
                <a
                  href={`${explorerUrl}/address/${reserveData.deposit_router_address}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 hover:underline"
                >
                  {reserveData.deposit_router_address}
                  <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                </a>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap items-center gap-2 px-3 py-2">
            <dt className="w-full shrink-0 text-muted-foreground sm:w-48">{t('fn.res_cctp_router_contract')}</dt>
            <dd className="min-w-0 flex-1 font-mono break-all">
              {reserveData?.cctp_router_address ? (
                <a
                  href={`${explorerUrl}/address/${reserveData.cctp_router_address}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 hover:underline"
                >
                  {reserveData.cctp_router_address}
                  <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                </a>
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap items-center gap-2 px-3 py-2">
            <dt className="w-full shrink-0 text-muted-foreground sm:w-48">{t('fn.res_usdc_contract')}</dt>
            <dd className="min-w-0 flex-1 font-mono break-all">
              {reserveData?.usdc_address ? (
                <a
                  href={`${explorerUrl}/address/${reserveData.usdc_address}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 hover:underline"
                >
                  {reserveData.usdc_address}
                  <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                </a>
              ) : (
                '—'
              )}
            </dd>
          </div>
          <div className="flex flex-wrap items-center gap-2 px-3 py-2">
            <dt className="w-full shrink-0 text-muted-foreground sm:w-48">{t('fn.res_signer_addr')}</dt>
            <dd className="min-w-0 flex-1 font-mono break-all">
              {reserveData?.signer_address ?? <span className="text-muted-foreground">—</span>}
            </dd>
          </div>
          {reserveData?.authority_address ? (
            <div className="flex flex-wrap items-center gap-2 px-3 py-2">
              <dt className="w-full shrink-0 text-muted-foreground sm:w-48">{t('fn.res_authority_addr')}</dt>
              <dd className="min-w-0 flex-1 font-mono break-all">
                <a
                  href={`${explorerUrl}/address/${reserveData.authority_address}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 hover:underline"
                >
                  {reserveData.authority_address}
                  <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                </a>
              </dd>
            </div>
          ) : null}
          {reserveData?.cold_treasury_address ? (
            <div className="flex flex-wrap items-center gap-2 px-3 py-2">
              <dt className="w-full shrink-0 text-muted-foreground sm:w-48">{t('fn.res_cold_treasury')}</dt>
              <dd className="min-w-0 flex-1 font-mono break-all">
                <a
                  href={`${explorerUrl}/address/${reserveData.cold_treasury_address}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 hover:underline"
                >
                  {reserveData.cold_treasury_address}
                  <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                </a>
              </dd>
            </div>
          ) : null}
          {reserveData?.basevault_url ? (
            <div className="flex flex-wrap items-center gap-2 px-3 py-2">
              <dt className="w-full shrink-0 text-muted-foreground sm:w-48">{t('fn.res_basevault_service')}</dt>
              <dd className="min-w-0 flex-1 font-mono break-all">
                <a
                  href={reserveData.basevault_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 hover:underline"
                >
                  {reserveData.basevault_url}
                  <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                </a>
              </dd>
            </div>
          ) : null}
        </dl>
      </Section>

      {/* 公开站点 Gas 提取审计记录 */}
      <Section className="min-w-0" title={t('fn.gas_history_title')}>
        {reserve.isPending ? (
          <SkeletonRows rows={3} cols={5} />
        ) : gasWithdrawalsData.length === 0 ? (
          <Empty>{t('fn.gas_history_empty')}</Empty>
        ) : (
          <Table>
            <TableHeader>
              {gasTable.getHeaderGroups().map((hg) => (
                <TableRow key={hg.id}>
                  {hg.headers.map((header) => (
                    <TableHead key={header.id}>
                      {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {gasTable.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      {/* 永久支票详情弹窗（站点 Gas self 模式提取时弹出） */}
      <VoucherDialog
        voucher={activeVoucher}
        fallbackVault={reserveData?.vault_address}
        fallbackCctpRouter={reserveData?.cctp_router_address}
        onClose={() => setActiveVoucher(null)}
      />

      {/* 提取站点实收 Gas 弹窗（仅 GAS_TREASURY_ADDRESSES 可见） */}
      <Dialog open={gasDialogOpen} onOpenChange={setGasDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('fn.gas_withdraw_title')}</DialogTitle>
            <DialogDescription>
              {t('fn.gas_withdraw_desc', { max: usd(reserveData?.ledger.withdrawable_gas_nanos ?? 0) })}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={submitGasWithdrawal} className="flex min-h-0 flex-1 flex-col gap-4">
            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <Label>{t('fn.mode_label')}</Label>
                <Select
                  value={gasMode}
                  onValueChange={(value) => setGasMode(value as WithdrawalMode)}
                  items={modeOptions}
                >
                  <SelectTrigger className="min-w-0 overflow-hidden">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {modeOptions.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="gas-recipient">{t('fn.recipient_label', { chain: 'Base' })}</Label>
                <Input
                  id="gas-recipient"
                  value={gasRecipient}
                  onChange={(e) => setGasRecipient(e.target.value)}
                  placeholder="0x…"
                  className="font-mono text-xs"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="gas-amount">{t('fn.amount_label')}</Label>
                  <button
                    type="button"
                    onClick={() =>
                      setGasAmountText(formatMaxUsdcInput(reserveData?.ledger.withdrawable_gas_nanos ?? 0))
                    }
                    className="text-[11px] font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground"
                  >
                    {t('fn.amount_max')}
                  </button>
                </div>
                <Input
                  id="gas-amount"
                  inputMode="decimal"
                  value={gasAmountText}
                  onChange={(e) => setGasAmountText(e.target.value)}
                  placeholder="1.00"
                  className="font-mono text-xs tabular-nums"
                />
              </div>
            </DialogBody>
            {gasError ? (
              <div className="shrink-0">
                <ErrorNote message={gasError} />
              </div>
            ) : null}
            <DialogFooter>
              <Button type="submit" disabled={createGasWithdrawal.isPending}>
                {createGasWithdrawal.isPending ? t('fn.submitting') : t('fn.submit_withdraw')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
