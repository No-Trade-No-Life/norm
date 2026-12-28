import {
  ArrowRightIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  CompassIcon,
  KeyRoundIcon,
  RotateCcwIcon,
  SparklesIcon,
  StoreIcon,
  TrendingUpIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { useGuide } from '../guide-context';
import { useI18n } from '../i18n';
import {
  GUIDE_PATH_IDS,
  GUIDE_PATH_META,
  computeCalloutPosition,
  type CalloutPlacement,
  type GuideAnchorId,
  type GuidePathId,
  type RectBox,
} from '../lib/guide';
import { cn } from '../lib/utils';
import { Badge } from './ui/badge';
import { Button } from './ui/button';

const PATH_ICONS: Record<GuidePathId, ReactNode> = {
  byok: <KeyRoundIcon className="size-4" />,
  buy: <StoreIcon className="size-4" />,
  sell: <TrendingUpIcon className="size-4" />,
};

/** 顶栏入口按钮：老用户零打扰，随时可一键呼出、展开或切换引导路径。 */
export function GuideTriggerButton() {
  const { t } = useI18n();
  const { status, path, openPicker, expand, collapse } = useGuide();
  const isLive = status === 'active' || status === 'collapsed' || status === 'picker';

  const handleClick = () => {
    if (status === 'active' || status === 'picker') {
      collapse();
      return;
    }
    if (status === 'collapsed' && path) {
      expand();
      return;
    }
    openPicker();
  };

  return (
    <Button
      variant="ghost"
      size="icon-sm"
      onClick={handleClick}
      aria-label={t('gd.trigger_label')}
      title={t('gd.trigger_label')}
      className="relative"
    >
      <CompassIcon />
      {isLive ? (
        <span
          aria-hidden="true"
          className="absolute top-1 right-1 size-1.5 rounded-full bg-foreground"
        />
      ) : null}
    </Button>
  );
}

function isRectVisible(rect: DOMRect): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (rect.bottom < 0 || rect.top > window.innerHeight) return false;
  if (rect.right < 0 || rect.left > window.innerWidth) return false;
  return true;
}

function findVisibleAnchor(anchor: GuideAnchorId): HTMLElement | null {
  const nodes = document.querySelectorAll<HTMLElement>(`[data-guide="${anchor}"]`);
  for (const el of nodes) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return el;
  }
  return null;
}

function hasBlockingModalDialog(): boolean {
  return document.querySelector('[data-slot="dialog-content"]:not([data-guide-drawer="true"])') !== null;
}

type SpotlightState = {
  rect: RectBox;
  calloutText: string;
  preferSide: CalloutPlacement;
};

/**
 * 无黑幕呼吸高亮框 + 单行轻气泡：
 * - 遇到任何业务弹窗（新增上游、身份导出、新建密钥等）自动退让，绝不遮挡输入框；
 * - 侧栏被移动端收起时，自动改指左上角菜单展开按钮。
 */
function GuideSpotlight() {
  const { t } = useI18n();
  const { status, activeStep } = useGuide();
  const [spotlight, setSpotlight] = useState<SpotlightState | null>(null);
  const calloutRef = useRef<HTMLDivElement | null>(null);
  const [calloutSize, setCalloutSize] = useState({ width: 256, height: 48 });
  const scrolledKeyRef = useRef<string | null>(null);

  const shouldRender = status === 'active' && activeStep !== null;

  useEffect(() => {
    if (!shouldRender || !activeStep) {
      setSpotlight(null);
      return;
    }

    let rafId = 0;

    const measure = () => {
      rafId = 0;
      if (hasBlockingModalDialog()) {
        setSpotlight(null);
        return;
      }

      let anchor: GuideAnchorId = activeStep.activeAnchor;
      let target = findVisibleAnchor(anchor);
      let calloutText = t(activeStep.calloutKey);

      // 移动端侧栏隐藏且抽屉未打开时，改指向左上角菜单按钮。
      if (!target && anchor.startsWith('nav-')) {
        anchor = 'mobile-menu-toggle';
        target = findVisibleAnchor(anchor);
        calloutText = t('gd.open_menu_hint');
      }

      if (!target) {
        setSpotlight(null);
        return;
      }

      const scrollKey = `${activeStep.id}:${anchor}`;
      const rawRect = target.getBoundingClientRect();
      if (scrolledKeyRef.current !== scrollKey && !anchor.startsWith('nav-') && anchor !== 'identity-trigger') {
        scrolledKeyRef.current = scrollKey;
        if (rawRect.top < 64 || rawRect.bottom > window.innerHeight - 96) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }

      const rect = target.getBoundingClientRect();
      if (!isRectVisible(rect)) {
        setSpotlight(null);
        return;
      }

      const preferSide: CalloutPlacement = anchor.startsWith('nav-')
        ? 'right'
        : anchor === 'btn-playground-send'
          ? 'top'
          : 'bottom';

      setSpotlight({
        rect: {
          top: rect.top,
          left: rect.left,
          width: rect.width,
          height: rect.height,
        },
        calloutText,
        preferSide,
      });
    };

    const schedule = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(measure);
    };

    measure();
    // 路由切换后目标页组件或接口数据可能稍后挂载，短周期补测几次确保落准。
    const timer1 = window.setTimeout(schedule, 120);
    const timer2 = window.setTimeout(schedule, 360);

    window.addEventListener('resize', schedule, { passive: true });
    window.addEventListener('scroll', schedule, { passive: true, capture: true });
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-guide', 'data-collapsed', 'class'] });

    return () => {
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
      window.clearTimeout(timer1);
      window.clearTimeout(timer2);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule, true);
      observer.disconnect();
    };
  }, [activeStep, shouldRender, t]);

  useLayoutEffect(() => {
    if (!calloutRef.current || !spotlight) return;
    const rect = calloutRef.current.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setCalloutSize((prev) =>
        Math.abs(prev.width - rect.width) > 2 || Math.abs(prev.height - rect.height) > 2
          ? { width: rect.width, height: rect.height }
          : prev,
      );
    }
  }, [spotlight?.calloutText]);

  if (!shouldRender || !spotlight) return null;

  const pad = 4;
  const pos = computeCalloutPosition(
    spotlight.rect,
    calloutSize,
    { width: window.innerWidth, height: window.innerHeight },
    spotlight.preferSide,
  );

  return (
    <>
      <div
        aria-hidden="true"
        className="guide-beacon-ring pointer-events-none fixed z-40 rounded-lg border-2 border-foreground"
        style={{
          top: spotlight.rect.top - pad,
          left: spotlight.rect.left - pad,
          width: spotlight.rect.width + pad * 2,
          height: spotlight.rect.height + pad * 2,
        }}
      />
      <div
        ref={calloutRef}
        role="status"
        aria-live="polite"
        className="pointer-events-none fixed z-40 max-w-[272px] rounded-lg border border-foreground/15 bg-primary px-3 py-2 text-xs leading-relaxed text-primary-foreground shadow-lg"
        style={{ top: pos.top, left: pos.left }}
      >
        {spotlight.calloutText}
      </div>
    </>
  );
}

/** 右下角非阻塞式任务进度浮窗：支持 3 选 1 路径、跨路由跟随、折叠胶囊与完成庆祝。 */
function GuideDock() {
  const { t } = useI18n();
  const {
    path,
    status,
    steps,
    activeStepIndex,
    completedCount,
    totalCount,
    startPath,
    openPicker,
    collapse,
    expand,
    dismiss,
    goToRoute,
    markKeyBackedUp,
    markConnectConfigured,
    markMarketVerified,
  } = useGuide();

  if (status === 'dismissed') return null;

  if (status === 'collapsed') {
    const meta = path ? GUIDE_PATH_META[path] : null;
    return (
      <div className="fixed right-4 bottom-4 z-40">
        <button
          type="button"
          onClick={expand}
          className="inline-flex h-9 items-center gap-2 rounded-full border border-border bg-card px-3.5 text-xs font-medium text-foreground shadow-md transition-colors hover:bg-muted"
          aria-label={t('gd.action_expand')}
        >
          <CompassIcon className="size-3.5 shrink-0" />
          <span className="max-w-[160px] truncate">{meta ? t(meta.titleKey) : t('gd.dock_title')}</span>
          {totalCount > 0 ? (
            <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px] tabular-nums">
              {t('gd.progress', { done: completedCount, total: totalCount })}
            </Badge>
          ) : null}
          <ChevronUpIcon className="size-3.5 text-muted-foreground" />
        </button>
      </div>
    );
  }

  return (
    <aside
      aria-label={t('gd.dock_title')}
      className="fixed right-3 bottom-3 left-3 z-40 flex max-h-[calc(100dvh-5rem)] flex-col overflow-hidden rounded-xl border border-border bg-card text-foreground shadow-xl sm:left-auto sm:right-4 sm:bottom-4 sm:w-[356px]"
    >
      {status === 'picker' ? (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <CompassIcon className="size-4 shrink-0" />
              <p className="truncate text-sm font-semibold">{t('gd.dock_title')}</p>
            </div>
            <div className="flex items-center gap-0.5">
              <Button variant="ghost" size="icon-xs" onClick={dismiss} aria-label={t('gd.action_dismiss')}>
                <XIcon />
              </Button>
            </div>
          </div>

          <div className="flex flex-col gap-2 overflow-y-auto p-3">
            <p className="text-xs leading-relaxed text-muted-foreground">{t('gd.picker_lead')}</p>
            <div className="flex flex-col gap-2">
              {GUIDE_PATH_IDS.map((id) => {
                const meta = GUIDE_PATH_META[id];
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => startPath(id, true)}
                    className="group flex items-start gap-2.5 rounded-lg border border-border bg-background p-2.5 text-left transition-colors hover:border-foreground/40 hover:bg-muted/40"
                  >
                    <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-muted/60 text-foreground">
                      {PATH_ICONS[id]}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-foreground">{t(meta.titleKey)}</span>
                        <Badge variant="outline" className="h-4 shrink-0 px-1.5 text-[10px] font-normal text-muted-foreground">
                          {t('gd.steps_count', { count: meta.stepCount })}
                        </Badge>
                      </span>
                      <span className="mt-0.5 block text-[11px] leading-relaxed text-muted-foreground">
                        {t(meta.descKey)}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </>
      ) : status === 'completed' ? (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <SparklesIcon className="size-4 shrink-0" />
              <p className="truncate text-sm font-semibold">{t('gd.done_title')}</p>
            </div>
            <Button variant="ghost" size="icon-xs" onClick={dismiss} aria-label={t('gd.done_close')}>
              <XIcon />
            </Button>
          </div>
          <div className="flex flex-col gap-3 p-3.5">
            <p className="text-xs leading-relaxed text-muted-foreground">{t('gd.done_desc')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={dismiss}>
                {t('gd.done_close')}
              </Button>
              <Button variant="outline" size="sm" onClick={openPicker}>
                <RotateCcwIcon />
                {t('gd.action_switch_path')}
              </Button>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="text-foreground">{path ? PATH_ICONS[path] : <CompassIcon className="size-4" />}</span>
              <p className="truncate text-xs font-semibold">
                {path ? t(GUIDE_PATH_META[path].titleKey) : t('gd.dock_title')}
              </p>
              <Badge variant="secondary" className="h-5 shrink-0 px-1.5 font-mono text-[10px] tabular-nums">
                {t('gd.progress', { done: completedCount, total: totalCount })}
              </Badge>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={openPicker}
                aria-label={t('gd.action_switch_path')}
                title={t('gd.action_switch_path')}
              >
                <RotateCcwIcon />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={collapse}
                aria-label={t('gd.action_collapse')}
                title={t('gd.action_collapse')}
              >
                <ChevronDownIcon />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={dismiss}
                aria-label={t('gd.action_dismiss')}
                title={t('gd.action_dismiss')}
              >
                <XIcon />
              </Button>
            </div>
          </div>

          <ol className="flex flex-col gap-1.5 overflow-y-auto p-3">
            {steps.map((step, index) => {
              const isActive = index === activeStepIndex;
              const confirmManual = () => {
                if (step.manualConfirmKind === 'backup') markKeyBackedUp();
                else if (step.manualConfirmKind === 'connect') markConnectConfigured();
                else if (step.manualConfirmKind === 'market') markMarketVerified();
              };

              return (
                <li
                  key={step.id}
                  className={cn(
                    'rounded-lg border px-2.5 py-2 transition-colors',
                    isActive
                      ? 'border-foreground/30 bg-muted/45'
                      : 'border-transparent bg-transparent',
                  )}
                >
                  <div className="flex items-start gap-2">
                    {step.completed ? (
                      <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <span
                        className={cn(
                          'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border font-mono text-[10px] tabular-nums',
                          isActive
                            ? 'border-foreground bg-foreground text-background font-semibold'
                            : 'border-border text-muted-foreground',
                        )}
                      >
                        {index + 1}
                      </span>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <p
                          className={cn(
                            'text-xs font-medium',
                            step.completed
                              ? 'text-muted-foreground line-through'
                              : isActive
                                ? 'text-foreground'
                                : 'text-muted-foreground',
                          )}
                        >
                          {t(step.titleKey)}
                        </p>
                        {!isActive && !step.completed && step.route ? (
                          <button
                            type="button"
                            onClick={() => goToRoute(step.route!)}
                            className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
                          >
                            {t('gd.action_go')}
                          </button>
                        ) : null}
                      </div>

                      {isActive ? (
                        <div className="mt-1.5 flex flex-col gap-2">
                          <p className="text-[11px] leading-relaxed text-muted-foreground">
                            {t(step.onTargetPage ? step.actionKey : step.navHintKey)}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {!step.onTargetPage && step.route ? (
                              <Button size="xs" onClick={() => goToRoute(step.route!)}>
                                {t('gd.action_go')}
                                <ArrowRightIcon />
                              </Button>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] text-foreground">
                                <span className="size-1.5 rounded-full bg-foreground animate-pulse" />
                                {t('gd.here_hint')}
                              </span>
                            )}

                            {step.secondaryAction ? (
                              <Button
                                variant="outline"
                                size="xs"
                                onClick={() => goToRoute(step.secondaryAction!.route)}
                              >
                                {t(step.secondaryAction.labelKey)}
                              </Button>
                            ) : null}

                            {step.manualConfirmKind ? (
                              <Button variant="ghost" size="xs" onClick={confirmManual}>
                                {t('gd.action_confirm_done')}
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </aside>
  );
}

export function GuideOverlay() {
  return (
    <>
      <GuideSpotlight />
      <GuideDock />
    </>
  );
}
