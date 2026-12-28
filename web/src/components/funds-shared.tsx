import { CheckIcon, CopyIcon } from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';

import { useI18n } from '../i18n';
import { buildVoucherCastCommand } from '../lib/funds-utils';
import type { WithdrawalStatus, WithdrawalVoucher } from '../types';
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

export function useCopyText() {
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

export function WithdrawalStatusBadge({
  status,
  forwardState,
}: {
  status: WithdrawalStatus;
  forwardState?: string | null;
}) {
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

/** 无许可自领永久 EIP-712 支票详情弹窗（含 JSON 与 `cast send` 自领命令复制）。 */
export function VoucherDialog({
  voucher,
  fallbackVault,
  fallbackCctpRouter,
  onClose,
}: {
  voucher: WithdrawalVoucher | null;
  fallbackVault?: string | null;
  fallbackCctpRouter?: string | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { copiedKey, copy } = useCopyText();

  const castCommand = useMemo(
    () => buildVoucherCastCommand(voucher, fallbackVault, fallbackCctpRouter),
    [voucher, fallbackVault, fallbackCctpRouter],
  );

  return (
    <Dialog open={voucher !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('fn.voucher_dialog_title')}</DialogTitle>
          <DialogDescription>{t('fn.voucher_dialog_desc')}</DialogDescription>
        </DialogHeader>
        {voucher ? (
          <DialogBody className="flex flex-col gap-3">
            <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap">
              {JSON.stringify(voucher, null, 2)}
            </pre>
          </DialogBody>
        ) : null}
        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            disabled={!voucher}
            onClick={() => voucher && void copy('voucher-json', JSON.stringify(voucher, null, 2))}
          >
            {copiedKey === 'voucher-json' ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            {copiedKey === 'voucher-json' ? t('fn.copied') : t('fn.voucher_copy_json')}
          </Button>
          {castCommand ? (
            <Button variant="default" size="sm" onClick={() => void copy('voucher-cast', castCommand)}>
              {copiedKey === 'voucher-cast' ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              {copiedKey === 'voucher-cast' ? t('fn.copied') : t('fn.voucher_copy_cast')}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
