import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
} from '@tanstack/react-table';
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileKey2Icon,
  RefreshCwIcon,
  ShieldCheckIcon,
  WalletIcon,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { Empty, ErrorNote, PageHeader, Section, SkeletonRows } from '../components/page';
import { Badge } from '../components/ui/badge';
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
import { Switch } from '../components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../components/ui/table';
import { useI18n } from '../i18n';
import { shortAddress, shortHash, usd, when } from '../lib/format';
import {
  useCctpQuote,
  useCreateGasWithdrawal,
  useCreateWithdrawal,
  useFunds,
  useFundsReserve,
  useRefreshWithdrawal,
  useSyncBaseDeposit,
} from '../queries';
import type {
  PublicGasWithdrawal,
  WithdrawalMode,
  WithdrawalRailInfo,
  WithdrawalRecord,
  WithdrawalStatus,
  WithdrawalVoucher,
} from '../types';

const USDC_RAW_TO_NANOS = 1_000;
const AUTO_SYNC_INTERVAL_MS = 15_000;

/** 精确解析十进制美元字符串（最多 6 位小数）为整数纳美元，彻底避免浮点舍入误差。 */
function parseUsdInputToNanos(raw: string): number | null {
  const cleaned = raw.trim().replace(/^\$/, '');
  if (!/^\d+(\.\d{0,6})?$/.test(cleaned)) return null;
  const [wholePart, fracPart = ''] = cleaned.split('.');
  const whole = Number(wholePart);
  if (!Number.isSafeInteger(whole)) return null;
  const fracRaw = Number(fracPart.padEnd(6, '0'));
  const totalRaw = whole * 1_000_000 + fracRaw;
  if (!Number.isSafeInteger(totalRaw) || totalRaw <= 0) return null;
  const nanos = totalRaw * USDC_RAW_TO_NANOS;
  return Number.isSafeInteger(nanos) ? nanos : null;
}

/** 把纳美元向下截断到 6 位小数（1,000 nUSD 整数倍），格式化为输入框文本。 */
function formatMaxUsdcInput(nanos: number): string {
  const raw = Math.floor(Math.max(nanos, 0) / USDC_RAW_TO_NANOS);
  if (raw <= 0) return '';
  const whole = Math.floor(raw / 1_000_000);
  const frac = String(raw % 1_000_000).padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : String(whole);
}

function formatUsdcRaw(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return '—';
  const num = typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isFinite(num)) return '—';
  return usd(num * USDC_RAW_TO_NANOS);
}

function useCopyText() {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copy = useCallback(async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    } catch {
      // 浏览器禁用剪贴板时静默忽略
    }
  }, []);
  return { copiedKey, copy };
}

function StatusBadge({ status, forwardState }: { status: WithdrawalStatus; forwardState?: string | null }) {
  const { t } = useI18n();
  if (status === 'submitted' && forwardState === 'FAILED') {
    return <Badge variant="destructive">{t('fn.st_forward_failed')}</Badge>;
  }
  if (status === 'submitted' && forwardState === 'PENDING') {
    return <Badge variant="secondary">{t('fn.st_forwarding')}</Badge>;
  }
  switch (status) {
    case 'confirmed':
      return <Badge variant="default">{t('fn.st_confirmed')}</Badge>;
    case 'submitted':
      return <Badge variant="secondary">{t('fn.st_submitted')}</Badge>;
    case 'self_claim':
      return <Badge variant="outline">{t('fn.st_self_claim')}</Badge>;
    case 'failed':
      return <Badge variant="destructive">{t('fn.st_failed')}</Badge>;
    default:
      return <Badge variant="dashed">{t('fn.st_pending')}</Badge>;
  }
}

export function FundsPage() {
  const { t } = useI18n();
  const funds = useFunds(true);
  const reserve = useFundsReserve();
  const syncDeposit = useSyncBaseDeposit();
  const createWithdrawal = useCreateWithdrawal();
  const refreshWithdrawal = useRefreshWithdrawal();
  const createGasWithdrawal = useCreateGasWithdrawal();
  const { copiedKey, copy } = useCopyText();

  const data = funds.data;
  const reserveData = reserve.data;

  // 充值自动检测
  const [autoSync, setAutoSync] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncPartialError, setSyncPartialError] = useState<string | null>(null);

  // 用户提现表单
  const [rail, setRail] = useState('base-usdc');
  const [mode, setMode] = useState<WithdrawalMode>('relay');
  const [recipient, setRecipient] = useState('');
  const [amountText, setAmountText] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  // 永久支票弹窗
  const [activeVoucher, setActiveVoucher] = useState<WithdrawalVoucher | null>(null);

  // 站点实收 Gas 提取弹窗
  const [gasDialogOpen, setGasDialogOpen] = useState(false);
  const [gasRecipient, setGasRecipient] = useState('');
  const [gasAmountText, setGasAmountText] = useState('');
  const [gasMode, setGasMode] = useState<WithdrawalMode>('relay');
  const [gasError, setGasError] = useState<string | null>(null);

  // 当后端未开启代发中继时自动切到 self，避免表单停留在不可用模式
  useEffect(() => {
    if (data && !data.relay_enabled && mode === 'relay') {
      setMode('self');
    }
    if (data && !data.relay_enabled && gasMode === 'relay') {
      setGasMode('self');
    }
  }, [data, gasMode, mode]);

  // 无 Durable Object 后台轮询后，前端对在途代发提现每 4 秒自动推进一次状态直到终态。
  const inFlightWithdrawalId = useMemo(() => {
    const list = data?.withdrawals ?? [];
    const active = list.find(
      (item) =>
        item.mode === 'relay' &&
        (item.status === 'pending' || item.status === 'submitted') &&
        item.cctp_forward_state !== 'FAILED',
    );
    return active?.id ?? null;
  }, [data?.withdrawals]);

  useEffect(() => {
    if (!inFlightWithdrawalId) return;
    const timer = window.setInterval(() => {
      if (!refreshWithdrawal.isPending) {
        refreshWithdrawal.mutate(inFlightWithdrawalId);
      }
    }, 4_000);
    return () => window.clearInterval(timer);
  }, [inFlightWithdrawalId, refreshWithdrawal]);

  const handleSync = useCallback(
    (silentNoChange = false) => {
      if (!data?.enabled || syncDeposit.isPending) return;
      if (!silentNoChange) {
        setSyncNotice(null);
        setSyncPartialError(null);
      }
      syncDeposit.mutate(undefined, {
        onSuccess: (res) => {
          const failedRails = (res.rails ?? []).filter((item) => Boolean(item.error));
          if (failedRails.length > 0) {
            const details = failedRails.map((item) => `${item.short_name}: ${item.error}`).join('; ');
            setSyncPartialError(t('fn.sync_partial_error', { details }));
          } else {
            setSyncPartialError(null);
          }

          if (res.credited_nanos > 0) {
            setSyncNotice(t('fn.sync_credited', { amount: usd(res.credited_nanos) }));
          } else if (failedRails.length === 0 && !silentNoChange) {
            setSyncNotice(t('fn.sync_no_new'));
          }
        },
      });
    },
    [data?.enabled, syncDeposit, t],
  );

  // 开启自动检测时每 15 秒轮询一次水表
  useEffect(() => {
    if (!autoSync || !data?.enabled) return;
    const timer = window.setInterval(() => {
      handleSync(true);
    }, AUTO_SYNC_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [autoSync, data?.enabled, handleSync]);

  const rails = useMemo<WithdrawalRailInfo[]>(
    () =>
      data?.withdrawal_rails ??
      reserveData?.withdrawal_rails ?? [
        {
          rail: 'base-usdc',
          name: 'Base',
          short_name: 'Base',
          chain_id: data?.chain_id ?? 8453,
          cctp_domain: 6,
          usdc_address: data?.usdc_address ?? '',
          explorer_url: data?.explorer_url ?? 'https://basescan.org',
          is_cctp: false,
          enabled: Boolean(data?.enabled),
          estimated_seconds: 5,
        },
      ],
    [data, reserveData],
  );
  const railMap = useMemo(() => new Map(rails.map((item) => [item.rail, item])), [rails]);
  const selectedRail = railMap.get(rail) ?? rails[0]!;
  const isCctpSelected = selectedRail.is_cctp;

  const railOptions = useMemo(
    () =>
      rails.map((item) => ({
        value: item.rail,
        label: item.is_cctp
          ? `${item.name} (${t('fn.rail_cctp_tag', { sec: item.estimated_seconds })})`
          : `${item.name} (${t('fn.rail_native_tag')})`,
      })),
    [rails, t],
  );

  const parsedAmountNanos = useMemo(() => parseUsdInputToNanos(amountText), [amountText]);
  const relayFeeNanos = mode === 'relay' ? (data?.relay_fee_nanos ?? 10_000_000) : 0;
  const minWithdrawNanos =
    mode === 'relay' ? (data?.min_relay_withdraw_nanos ?? 100_000_000) : (data?.min_self_withdraw_nanos ?? 10_000_000);
  const netWithdrawNanos =
    parsedAmountNanos !== null ? Math.max(0, parsedAmountNanos - relayFeeNanos) : null;

  const cctpQuote = useCctpQuote(
    rail,
    parsedAmountNanos,
    mode,
    isCctpSelected && Boolean(data?.cctp_enabled) && parsedAmountNanos !== null && parsedAmountNanos >= minWithdrawNanos,
  );

  const modeOptions = useMemo(() => {
    const items: Array<{ value: WithdrawalMode; label: string }> = [];
    if (data?.relay_enabled ?? true) {
      items.push({ value: 'relay', label: t('fn.mode_relay') });
    }
    items.push({ value: 'self', label: t('fn.mode_self') });
    return items;
  }, [data?.relay_enabled, t]);

  const submitWithdrawal = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setFormSuccess(null);

    if (isCctpSelected && !data?.cctp_enabled) {
      setFormError(t('fn.rail_cctp_pending'));
      return;
    }
    const trimmedRecipient = recipient.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(trimmedRecipient)) {
      setFormError(t('fn.withdraw_invalid_recipient'));
      return;
    }
    const nanos = parseUsdInputToNanos(amountText);
    if (nanos === null) {
      setFormError(t('fn.withdraw_invalid_amount'));
      return;
    }
    if (nanos < minWithdrawNanos) {
      setFormError(t('fn.withdraw_min_error', { min: usd(minWithdrawNanos) }));
      return;
    }
    if (data && nanos > data.balance_nanos) {
      setFormError(t('fn.withdraw_insufficient'));
      return;
    }

    createWithdrawal.mutate(
      { rail, recipient: trimmedRecipient, amount_nanos: nanos, mode },
      {
        onSuccess: (res) => {
          setAmountText('');
          setFormSuccess(
            res.withdrawal.mode === 'relay' ? t('fn.withdraw_created_relay') : t('fn.withdraw_created_self'),
          );
          if (res.withdrawal.mode === 'self') {
            setActiveVoucher(res.withdrawal.voucher);
          }
        },
        onError: (err) => {
          setFormError((err as Error).message);
        },
      },
    );
  };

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

  const explorerUrl = data?.explorer_url ?? reserveData?.explorer_url ?? 'https://basescan.org';

  // 提现记录表（@tanstack/react-table）
  const withdrawalColumns = useMemo<ColumnDef<WithdrawalRecord>[]>(
    () => [
      {
        accessorKey: 'created_at',
        header: () => t('fn.col_time'),
        cell: ({ row }) => (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">{when(row.original.created_at)}</span>
        ),
      },
      {
        accessorKey: 'mode',
        header: () => t('fn.col_mode'),
        cell: ({ row }) => {
          const item = row.original;
          const info = railMap.get(item.rail);
          return (
            <div className="flex flex-wrap items-center gap-1">
              <Badge variant={info?.is_cctp ? 'secondary' : 'outline'}>
                {info?.short_name ?? item.rail}
              </Badge>
              <Badge variant="outline">
                {item.mode === 'relay' ? t('fn.mode_relay_short') : t('fn.mode_self_short')}
              </Badge>
            </div>
          );
        },
      },
      {
        accessorKey: 'recipient',
        header: () => t('fn.col_recipient'),
        cell: ({ row }) => {
          const info = railMap.get(row.original.rail);
          const destExplorer = info?.explorer_url ?? explorerUrl;
          return (
            <a
              href={`${destExplorer}/address/${row.original.recipient}`}
              target="_blank"
              rel="noreferrer"
              title={row.original.recipient}
              className="inline-flex items-center gap-1 font-mono text-xs hover:underline"
            >
              {shortAddress(row.original.recipient)}
              <ExternalLinkIcon className="size-3 text-muted-foreground" />
            </a>
          );
        },
      },
      {
        id: 'amount',
        header: () => <span className="block text-right">{t('fn.col_amount')}</span>,
        cell: ({ row }) => (
          <div className="text-right font-mono text-xs tabular-nums">
            <span className="font-medium text-foreground">{formatUsdcRaw(row.original.net_usdc_raw)}</span>
            {row.original.relay_fee_nanos > 0 ? (
              <span className="ml-1 text-[11px] text-muted-foreground">
                ({usd(row.original.relay_fee_nanos)})
              </span>
            ) : null}
          </div>
        ),
      },
      {
        accessorKey: 'status',
        header: () => t('fn.col_status'),
        cell: ({ row }) => (
          <div className="flex flex-col gap-0.5">
            <StatusBadge status={row.original.status} forwardState={row.original.cctp_forward_state} />
            {row.original.last_error ? (
              <span className="max-w-44 truncate text-[11px] text-destructive" title={row.original.last_error}>
                {row.original.last_error}
              </span>
            ) : null}
          </div>
        ),
      },
      {
        id: 'actions',
        header: () => <span className="block text-right">{t('fn.col_actions')}</span>,
        cell: ({ row }) => {
          const item = row.original;
          const info = railMap.get(item.rail);
          const isCctp = Boolean(info?.is_cctp);
          const destExplorer = info?.explorer_url ?? explorerUrl;
          return (
            <div className="flex items-center justify-end gap-1.5">
              {item.tx_hash ? (
                <Button
                  variant="ghost"
                  size="sm"
                  render={<a href={`${explorerUrl}/tx/${item.tx_hash}`} target="_blank" rel="noreferrer" />}
                >
                  <span className="font-mono text-xs">
                    {isCctp ? `${t('fn.tx_burn')} ` : ''}
                    {shortHash(item.tx_hash)}
                  </span>
                  <ExternalLinkIcon className="size-3" />
                </Button>
              ) : null}
              {item.cctp_dest_tx_hash ? (
                <Button
                  variant="ghost"
                  size="sm"
                  render={<a href={`${destExplorer}/tx/${item.cctp_dest_tx_hash}`} target="_blank" rel="noreferrer" />}
                >
                  <span className="font-mono text-xs">
                    {t('fn.tx_mint')} {shortHash(item.cctp_dest_tx_hash)}
                  </span>
                  <ExternalLinkIcon className="size-3" />
                </Button>
              ) : null}
              {item.status !== 'confirmed' ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={refreshWithdrawal.isPending}
                  onClick={() => refreshWithdrawal.mutate(item.id)}
                >
                  <RefreshCwIcon className="size-3.5" />
                  {t('fn.action_refresh')}
                </Button>
              ) : null}
              <Button variant="outline" size="sm" onClick={() => setActiveVoucher(item.voucher)}>
                <FileKey2Icon className="size-3.5" />
                {t('fn.action_voucher')}
              </Button>
            </div>
          );
        },
      },
    ],
    [explorerUrl, railMap, refreshWithdrawal, t],
  );

  const withdrawalsData = useMemo(() => data?.withdrawals ?? [], [data?.withdrawals]);
  const withdrawalTable = useReactTable({
    data: withdrawalsData,
    columns: withdrawalColumns,
    getCoreRowModel: getCoreRowModel(),
  });

  // 公开站点 Gas 提取记录表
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
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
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

  const castCommand = useMemo(() => {
    if (!activeVoucher) return '';
    const resolvedVault = activeVoucher.vault_address ?? reserveData?.vault_address ?? null;
    const resolvedCctpRouter = activeVoucher.cctp?.router_address ?? reserveData?.cctp_router_address ?? null;
    if (activeVoucher.cctp && resolvedCctpRouter) {
      const c = activeVoucher.cctp;
      return [
        `cast send ${resolvedCctpRouter}`,
        '"withdrawViaCctp(bytes32,uint32,bytes32,uint256,uint256,uint32,bytes,bytes)"',
        c.salt,
        String(c.destination_domain),
        c.mint_recipient,
        activeVoucher.amount_usdc_raw,
        c.max_fee_usdc_raw,
        String(c.min_finality_threshold),
        c.hook_data,
        activeVoucher.signature,
        '--rpc-url https://mainnet.base.org',
        '--private-key "$ETH_PRIVATE_KEY"',
      ].join(' ');
    }
    if (!resolvedVault) return '';
    return [
      `cast send ${resolvedVault}`,
      '"withdraw(bytes32,address,uint256,bytes)"',
      activeVoucher.withdraw_id,
      activeVoucher.recipient,
      activeVoucher.amount_usdc_raw,
      activeVoucher.signature,
      '--rpc-url https://mainnet.base.org',
      '--private-key "$ETH_PRIVATE_KEY"',
    ].join(' ');
  }, [activeVoucher, reserveData?.vault_address, reserveData?.cctp_router_address]);

  const unifiedDepositEnabled = Boolean(data?.unified_deposit_enabled);
  const depositRails = useMemo(() => data?.deposit_rails ?? reserveData?.deposit_rails ?? [], [data, reserveData]);
  const depositRailChainNames = useMemo(() => depositRails.map((r) => r.short_name).join(' / '), [depositRails]);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageHeader title={t('fn.title')} description={t('fn.desc')} />

      {funds.isError ? <ErrorNote title={t('fn.load_failed')} message={(funds.error as Error).message} /> : null}

      {/* 顶部 4 张摘要卡 */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card px-3 py-2.5">
          <p className="text-[11px] uppercase tracking-[0.1em] text-muted-foreground">{t('fn.card_balance')}</p>
          <p className="mt-1 text-lg font-semibold tabular-nums">
            {funds.isPending ? '—' : usd(data?.balance_nanos)}
          </p>
          {data && data.balance_nanos < 0 ? (
            <p className="mt-0.5 text-[11px] text-destructive">{t('fn.card_balance_overdraft')}</p>
          ) : null}
        </div>
        <div className="rounded-xl border border-border bg-card px-3 py-2.5">
          <p className="text-[11px] uppercase tracking-[0.1em] text-muted-foreground">{t('fn.card_deposited')}</p>
          <p className="mt-1 text-base font-medium tabular-nums">
            {funds.isPending ? '—' : usd(data?.recharge_nanos)}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card px-3 py-2.5">
          <p className="text-[11px] uppercase tracking-[0.1em] text-muted-foreground">{t('fn.card_withdrawn')}</p>
          <p className="mt-1 text-base font-medium tabular-nums">
            {funds.isPending ? '—' : usd(data?.withdraw_nanos)}
          </p>
        </div>
        <div className="rounded-xl border border-border bg-card px-3 py-2.5">
          <p className="text-[11px] uppercase tracking-[0.1em] text-muted-foreground">{t('fn.card_rail')}</p>
          <div className="mt-1 flex items-center gap-2">
            <span className="font-mono text-sm font-medium">
              {unifiedDepositEnabled ? 'EVM USDC (CCTP v2)' : 'Base USDC'}
            </span>
            <Badge variant={data?.enabled ? 'default' : 'outline'}>
              {data?.enabled ? t('fn.status_active') : t('fn.status_pending_deploy')}
            </Badge>
          </div>
        </div>
      </div>

      {/* 合约尚未部署时的明确提示（平稳降级） */}
      {data && !data.enabled ? (
        <div className="rounded-xl border border-dashed border-border bg-muted/30 px-4 py-3 text-xs">
          <p className="font-semibold text-foreground">{t('fn.not_configured_title')}</p>
          <p className="mt-1 leading-relaxed text-muted-foreground">{t('fn.not_configured_body')}</p>
        </div>
      ) : null}

      {/* 充提两栏 */}
      <div className="grid gap-4 lg:grid-cols-2">
        {/* 左栏：充值 */}
        <Section
          className="min-w-0"
          title={unifiedDepositEnabled ? t('fn.deposit_title_unified') : t('fn.deposit_title')}
          description={unifiedDepositEnabled ? t('fn.deposit_desc_unified') : t('fn.deposit_desc')}
          bodyClassName="flex flex-col gap-3 p-4"
        >
          {syncDeposit.isError ? <ErrorNote message={(syncDeposit.error as Error).message} /> : null}
          {syncPartialError ? <ErrorNote message={syncPartialError} /> : null}
          {syncNotice ? (
            <div className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-foreground">
              {syncNotice}
            </div>
          ) : null}

          {unifiedDepositEnabled && depositRails.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {depositRails.map((r) => (
                <a
                  key={r.rail}
                  href={data?.deposit_address ? `${r.explorer_url}/address/${data.deposit_address}` : r.explorer_url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1"
                >
                  <Badge variant="secondary" className="font-mono text-[11px]">
                    {r.short_name}
                    <ExternalLinkIcon className="ml-0.5 size-2.5 opacity-60" />
                  </Badge>
                </a>
              ))}
            </div>
          ) : null}

          <div className="flex flex-col items-start gap-4 sm:flex-row">
            <div className="flex shrink-0 items-center justify-center rounded-xl border border-border bg-white p-3">
              {data?.deposit_address ? (
                <QRCodeSVG value={data.deposit_address} size={132} level="M" />
              ) : (
                <div className="flex size-[132px] items-center justify-center text-muted-foreground">
                  <WalletIcon className="size-8 opacity-30" />
                </div>
              )}
            </div>

            <div className="flex w-full min-w-0 flex-1 flex-col gap-2.5">
              <div className="flex flex-col gap-1">
                <Label>
                  {unifiedDepositEnabled ? t('fn.deposit_address_label_unified') : t('fn.deposit_address_label')}
                </Label>
                <div className="rounded-lg border border-border bg-muted/40 px-2.5 py-2 font-mono text-xs break-all select-all">
                  {data?.deposit_address ?? '—'}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="default"
                  disabled={!data?.enabled || syncDeposit.isPending}
                  onClick={() => handleSync(false)}
                >
                  <RefreshCwIcon className={syncDeposit.isPending ? 'size-3.5 animate-spin' : 'size-3.5'} />
                  {syncDeposit.isPending ? t('fn.syncing') : t('fn.sync_now')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!data?.deposit_address}
                  onClick={() => data?.deposit_address && void copy('deposit-addr', data.deposit_address)}
                >
                  {copiedKey === 'deposit-addr' ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                  {copiedKey === 'deposit-addr' ? t('fn.copied') : t('fn.copy_address')}
                </Button>
                {data?.deposit_address ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    render={<a href={`${explorerUrl}/address/${data.deposit_address}`} target="_blank" rel="noreferrer" />}
                  >
                    {t('fn.view_explorer')}
                    <ExternalLinkIcon className="size-3.5" />
                  </Button>
                ) : null}
              </div>

              <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 px-2.5 py-1.5">
                <span className="text-xs text-muted-foreground">{t('fn.auto_sync')}</span>
                <Switch
                  checked={autoSync}
                  disabled={!data?.enabled}
                  onCheckedChange={(checked) => setAutoSync(Boolean(checked))}
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 border-t border-border pt-3">
            <div className="rounded-lg border border-border/60 px-2.5 py-1.5">
              <p className="text-[11px] text-muted-foreground">{t('fn.wm_synced')}</p>
              <p className="mt-0.5 font-mono text-xs font-medium tabular-nums">
                {data ? formatUsdcRaw(data.watermark.synced_usdc_raw) : '—'}
              </p>
            </div>
            <div className="rounded-lg border border-border/60 px-2.5 py-1.5">
              <p className="text-[11px] text-muted-foreground">{t('fn.wm_unswept')}</p>
              <p className="mt-0.5 font-mono text-xs font-medium tabular-nums">
                {data ? formatUsdcRaw(data.watermark.unswept_usdc_raw) : '—'}
              </p>
            </div>
          </div>

          {unifiedDepositEnabled && depositRails.length > 1 ? (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {depositRails.map((r) => (
                <div key={r.rail} className="rounded-lg border border-border/50 bg-muted/20 px-2 py-1.5 text-[11px]">
                  <p className="font-medium text-foreground">{r.short_name}</p>
                  <p className="mt-0.5 font-mono text-muted-foreground tabular-nums">
                    {formatUsdcRaw(r.synced_usdc_raw ?? 0)}
                  </p>
                </div>
              ))}
            </div>
          ) : null}

          {unifiedDepositEnabled &&
          data?.legacy_base_deposit_address &&
          ((data.legacy_base_watermark?.synced_usdc_raw ?? 0) > 0 ||
            (data.legacy_base_watermark?.unswept_usdc_raw ?? 0) > 0) ? (
            <p className="text-[11px] text-muted-foreground">
              {t('fn.deposit_legacy_note', {
                addr: shortAddress(data.legacy_base_deposit_address),
                synced: formatUsdcRaw(data.legacy_base_watermark?.synced_usdc_raw ?? 0),
              })}
            </p>
          ) : null}

          <p className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
            {unifiedDepositEnabled
              ? t('fn.deposit_warn_unified', { chains: depositRailChainNames || 'Base' })
              : t('fn.deposit_warn', { chainId: data?.chain_id ?? 8453 })}
          </p>
        </Section>

        {/* 右栏：提现 */}
        <Section
          className="min-w-0"
          title={t('fn.withdraw_title')}
          description={t('fn.withdraw_desc')}
          bodyClassName="p-4"
        >
          <form onSubmit={submitWithdrawal} className="flex flex-col gap-3">
            {formError ? <ErrorNote message={formError} /> : null}
            {formSuccess ? (
              <div className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-foreground">
                {formSuccess}
              </div>
            ) : null}
            {data && data.enabled && !data.withdraw_signing_enabled ? (
              <div className="rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
                {t('fn.withdraw_disabled_signer')}
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <Label>{t('fn.rail_label')}</Label>
              <Select
                value={rail}
                onValueChange={(value) => {
                  setRail(value as string);
                  setFormError(null);
                }}
                items={railOptions}
                disabled={!data?.withdraw_signing_enabled}
              >
                <SelectTrigger className="min-w-0 overflow-hidden">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {railOptions.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {isCctpSelected && data && !data.cctp_enabled ? (
                <p className="rounded-lg border border-dashed border-border px-2.5 py-1.5 text-[11px] text-muted-foreground">
                  {t('fn.rail_cctp_pending')}
                </p>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>{t('fn.mode_label')}</Label>
              <Select
                value={mode}
                onValueChange={(value) => setMode(value as WithdrawalMode)}
                items={modeOptions}
                disabled={!data?.withdraw_signing_enabled}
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
              <Label htmlFor="withdraw-recipient">{t('fn.recipient_label', { chain: selectedRail.name })}</Label>
              <Input
                id="withdraw-recipient"
                value={recipient}
                onChange={(e) => setRecipient(e.target.value)}
                placeholder={t('fn.recipient_placeholder', { chain: selectedRail.name })}
                disabled={!data?.withdraw_signing_enabled}
                className="font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <Label htmlFor="withdraw-amount">{t('fn.amount_label')}</Label>
                <button
                  type="button"
                  disabled={!data || data.balance_nanos <= 0 || !data.withdraw_signing_enabled}
                  onClick={() => data && setAmountText(formatMaxUsdcInput(data.balance_nanos))}
                  className="text-[11px] font-medium text-muted-foreground underline underline-offset-2 hover:text-foreground disabled:opacity-40"
                >
                  {t('fn.amount_max')}
                </button>
              </div>
              <Input
                id="withdraw-amount"
                inputMode="decimal"
                value={amountText}
                onChange={(e) => setAmountText(e.target.value)}
                placeholder="10.00"
                disabled={!data?.withdraw_signing_enabled}
                className="font-mono text-xs tabular-nums"
                autoComplete="off"
              />
            </div>

            {isCctpSelected ? (
              <div className="flex flex-col gap-2">
                <div className="grid grid-cols-2 gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs sm:grid-cols-4">
                  <div>
                    <p className="text-[11px] text-muted-foreground">{t('fn.summary_gross')}</p>
                    <p className="mt-0.5 font-mono tabular-nums">
                      {parsedAmountNanos !== null ? usd(parsedAmountNanos) : '—'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-muted-foreground">{t('fn.summary_fee')}</p>
                    <p className="mt-0.5 font-mono tabular-nums">{usd(relayFeeNanos)}</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-muted-foreground">{t('fn.summary_cctp_fee')}</p>
                    <p className="mt-0.5 font-mono tabular-nums">
                      {cctpQuote.isFetching
                        ? t('fn.summary_cctp_quoting')
                        : cctpQuote.data
                          ? formatUsdcRaw(cctpQuote.data.estimated_cctp_fee_usdc_raw)
                          : '—'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[11px] text-muted-foreground">{t('fn.summary_cctp_net')}</p>
                    <p className="mt-0.5 font-mono font-semibold tabular-nums">
                      {cctpQuote.data ? formatUsdcRaw(cctpQuote.data.estimated_receive_usdc_raw) : '—'}
                    </p>
                  </div>
                </div>
                {cctpQuote.isError ? <ErrorNote message={(cctpQuote.error as Error).message} /> : null}
                {cctpQuote.data ? (
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    {t('fn.summary_cctp_note', {
                      maxFee: formatUsdcRaw(cctpQuote.data.max_fee_usdc_raw),
                      minReceive: formatUsdcRaw(cctpQuote.data.min_receive_usdc_raw),
                    })}
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="grid grid-cols-3 gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs">
                <div>
                  <p className="text-[11px] text-muted-foreground">{t('fn.summary_gross')}</p>
                  <p className="mt-0.5 font-mono tabular-nums">{parsedAmountNanos !== null ? usd(parsedAmountNanos) : '—'}</p>
                </div>
                <div>
                  <p className="text-[11px] text-muted-foreground">{t('fn.summary_fee')}</p>
                  <p className="mt-0.5 font-mono tabular-nums">{usd(relayFeeNanos)}</p>
                </div>
                <div>
                  <p className="text-[11px] text-muted-foreground">{t('fn.summary_net')}</p>
                  <p className="mt-0.5 font-mono font-semibold tabular-nums">
                    {netWithdrawNanos !== null ? usd(netWithdrawNanos) : '—'}
                  </p>
                </div>
              </div>
            )}

            <Button
              type="submit"
              disabled={
                !data?.withdraw_signing_enabled ||
                createWithdrawal.isPending ||
                (isCctpSelected && (!data?.cctp_enabled || cctpQuote.isError))
              }
              className="w-full"
            >
              {createWithdrawal.isPending ? t('fn.submitting') : t('fn.submit_withdraw')}
            </Button>
          </form>
        </Section>
      </div>

      {/* 提现记录与永久支票 */}
      <Section className="min-w-0" title={t('fn.history_title')} description={t('fn.history_desc')} bodyClassName="p-0">
        {funds.isPending ? (
          <SkeletonRows rows={3} cols={6} />
        ) : withdrawalsData.length === 0 ? (
          <Empty>{t('fn.history_empty')}</Empty>
        ) : (
          <Table>
            <TableHeader>
              {withdrawalTable.getHeaderGroups().map((hg) => (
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
              {withdrawalTable.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      {/* 公开验资与站点实收 Gas 守恒 */}
      <Section
        className="min-w-0"
        title={t('fn.reserve_title')}
        description={t('fn.reserve_desc')}
        actions={
          data?.can_withdraw_gas && data.withdraw_signing_enabled ? (
            <Button size="sm" variant="outline" onClick={() => setGasDialogOpen(true)}>
              <ShieldCheckIcon className="size-3.5" />
              {t('fn.gas_withdraw_btn')}
            </Button>
          ) : null
        }
        bodyClassName="flex flex-col gap-4 p-4"
      >
        {reserve.isError ? <ErrorNote message={(reserve.error as Error).message} /> : null}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {[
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
                    value: reserveData?.onchain?.cold_usdc_raw
                      ? formatUsdcRaw(reserveData.onchain.cold_usdc_raw)
                      : '—',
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
          ].map((item) => (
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

        {/* 合约公开元数据 */}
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

        {/* 公开站点 Gas 提取审计记录 */}
        {gasWithdrawalsData.length > 0 ? (
          <div className="flex flex-col gap-2">
            <h3 className="text-xs font-semibold text-muted-foreground">{t('fn.gas_history_title')}</h3>
            <div className="rounded-lg border border-border">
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
                        <TableCell key={cell.id}>
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        ) : null}
      </Section>

      {/* 永久支票详情弹窗 */}
      <Dialog open={activeVoucher !== null} onOpenChange={(open) => !open && setActiveVoucher(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('fn.voucher_dialog_title')}</DialogTitle>
            <DialogDescription>{t('fn.voucher_dialog_desc')}</DialogDescription>
          </DialogHeader>
          {activeVoucher ? (
            <DialogBody className="flex flex-col gap-3">
              <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap">
                {JSON.stringify(activeVoucher, null, 2)}
              </pre>
            </DialogBody>
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              disabled={!activeVoucher}
              onClick={() => activeVoucher && void copy('voucher-json', JSON.stringify(activeVoucher, null, 2))}
            >
              {copiedKey === 'voucher-json' ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copiedKey === 'voucher-json' ? t('fn.copied') : t('fn.voucher_copy_json')}
            </Button>
            {castCommand ? (
              <Button
                variant="default"
                size="sm"
                onClick={() => void copy('voucher-cast', castCommand)}
              >
                {copiedKey === 'voucher-cast' ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                {copiedKey === 'voucher-cast' ? t('fn.copied') : t('fn.voucher_copy_cast')}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
