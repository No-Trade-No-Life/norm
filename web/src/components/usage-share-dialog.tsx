import { CheckIcon, CopyIcon, DownloadIcon } from 'lucide-react';
import { QRCodeCanvas } from 'qrcode.react';
import { useEffect, useRef, useState } from 'react';

import type { CopyKey, Lang } from '../copy';
import { useI18n } from '../i18n';
import {
  buildShareFileName,
  drawUsageShareCard,
  getShareCardTemplate,
  NORM_SHARE_URL,
  SHARE_CARD_TEMPLATES,
  type ShareCardTemplateId,
} from '../lib/usage-share-card';
import { cn } from '../lib/utils';
import type { Me } from '../types';
import { Button } from './ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog';
import { Switch } from './ui/switch';

const TEMPLATE_COPY: Record<
  ShareCardTemplateId,
  { name: CopyKey; platform: CopyKey }
> = {
  'bill-shock': { name: 'us.share_tpl_bill_shock', platform: 'us.share_tpl_bill_shock_hint' },
  receipt: { name: 'us.share_tpl_receipt', platform: 'us.share_tpl_receipt_hint' },
  poster: { name: 'us.share_tpl_poster', platform: 'us.share_tpl_poster_hint' },
  terminal: { name: 'us.share_tpl_terminal', platform: 'us.share_tpl_terminal_hint' },
};

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/png'));
}

export function UsageShareDialog({
  open,
  onOpenChange,
  me,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  me: Me | undefined;
}) {
  const { lang: appLang, t } = useI18n();
  const [template, setTemplate] = useState<ShareCardTemplateId>('bill-shock');
  const [cardLang, setCardLang] = useState<Lang>(appLang);
  const [showEarnings, setShowEarnings] = useState(true);
  const [showAddress, setShowAddress] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const qrRef = useRef<HTMLCanvasElement | null>(null);

  // 每次打开时同步当前界面语言，清除上次提示。
  useEffect(() => {
    if (!open) return;
    setCardLang(appLang);
    setCopied(false);
    setCopyError(null);
  }, [appLang, open]);

  // 任一选项变化时重绘 2× Retina Canvas（所见即所得，预览与导出像素逐一对应）。
  useEffect(() => {
    if (!open || !me) return;
    const render = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      drawUsageShareCard(canvas, qrRef.current, me, {
        template,
        lang: cardLang,
        showEarnings,
        showAddress,
      });
    };
    const raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, [open, me, template, cardLang, showEarnings, showAddress]);

  const activeTemplate = getShareCardTemplate(template);
  const hasSupply = Boolean(me && (me.earn_nanos > 0 || me.net_supply_nanos !== 0 || me.earned.requests > 0));

  async function handleDownload() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const blob = await canvasToBlob(canvas);
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = buildShareFileName(template);
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async function handleCopy() {
    setCopyError(null);
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      setCopyError(t('us.share_copy_unsupported'));
      return;
    }
    try {
      const blob = await canvasToBlob(canvas);
      if (!blob) throw new Error('empty');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyError(t('us.share_copy_unsupported'));
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>{t('us.share_title')}</DialogTitle>
          <DialogDescription>{t('us.share_desc')}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
        {/* 隐藏的真实 QR 码 Canvas，供 2D Canvas 以最近邻采样无损绘制，确保任何扫码器一扫即开。 */}
        <div className="sr-only" aria-hidden="true">
          <QRCodeCanvas
            ref={qrRef}
            value={NORM_SHARE_URL}
            size={256}
            level="M"
            marginSize={0}
            bgColor="#ffffff"
            fgColor="#0a0a0a"
          />
        </div>

        {/* 4 套版式切换 */}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {SHARE_CARD_TEMPLATES.map((item) => {
            const selected = item.id === template;
            const copy = TEMPLATE_COPY[item.id];
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTemplate(item.id);
                  setCopied(false);
                  setCopyError(null);
                }}
                className={cn(
                  'flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors',
                  selected
                    ? 'border-foreground bg-muted/80 text-foreground'
                    : 'border-border bg-card text-muted-foreground hover:border-foreground/30 hover:text-foreground',
                )}
              >
                <div className="flex w-full items-center justify-between gap-1">
                  <span className="text-xs font-semibold text-foreground">{t(copy.name)}</span>
                  <span className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {item.aspectLabel}
                  </span>
                </div>
                <span className="mt-0.5 text-[11px] text-muted-foreground">{t(copy.platform)}</span>
              </button>
            );
          })}
        </div>

        {/* 预览画布台：自适应横图/竖图高度，不撑爆弹窗 */}
        <div className="flex items-center justify-center rounded-xl border border-border bg-zinc-950/90 p-3 sm:p-4">
          <canvas
            ref={canvasRef}
            aria-label={t(TEMPLATE_COPY[template].name)}
            style={{
              aspectRatio: `${activeTemplate.width} / ${activeTemplate.height}`,
            }}
            className="max-h-[52svh] w-auto max-w-full rounded-lg shadow-2xl ring-1 ring-white/10"
          />
        </div>

        {/* 选项条：卡片语言 + 隐私开关 */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2">
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-muted-foreground">{t('us.share_lang')}</span>
            <div className="inline-flex rounded-md border border-border bg-background p-0.5">
              {(['zh', 'en'] as const).map((code) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => setCardLang(code)}
                  className={cn(
                    'rounded px-2 py-0.5 text-xs font-medium transition-colors',
                    cardLang === code
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {code === 'zh' ? '中文' : 'EN'}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            {hasSupply ? (
              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <Switch checked={showEarnings} onCheckedChange={setShowEarnings} />
                <span>{t('us.share_show_earnings')}</span>
              </label>
            ) : null}

            <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <Switch checked={showAddress} onCheckedChange={setShowAddress} />
              <span>{t('us.share_show_address')}</span>
            </label>
          </div>
        </div>

        {copyError ? (
          <p role="alert" className="text-xs text-destructive">
            {copyError}
          </p>
        ) : null}
        </DialogBody>

        <DialogFooter className="items-center justify-between sm:justify-between">
          <span className="font-mono text-[11px] text-muted-foreground">
            {activeTemplate.width * 2} × {activeTemplate.height * 2} PNG · QR → {NORM_SHARE_URL}
          </span>
          <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
            <Button variant="outline" onClick={handleCopy} disabled={!me}>
              {copied ? <CheckIcon /> : <CopyIcon />}
              {copied ? t('us.share_copied') : t('us.share_copy')}
            </Button>
            <Button onClick={handleDownload} disabled={!me}>
              <DownloadIcon />
              {t('us.share_download')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
