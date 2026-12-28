import type { CopyKey } from '../copy';

/** 三条核心闭环路径：托管自有订阅/Key、公开市场买折扣算力、上架闲置额度赚钱。 */
export type GuidePathId = 'byok' | 'buy' | 'sell';

export const GUIDE_PATH_IDS: readonly GuidePathId[] = ['byok', 'buy', 'sell'];

/** 页面上可被高亮锚定的显式 `data-guide` 语义键；用联合类型防止手滑写错。 */
export type GuideAnchorId =
  | 'mobile-menu-toggle'
  | 'identity-trigger'
  | 'nav-providers'
  | 'nav-consumers'
  | 'nav-connect'
  | 'nav-playground'
  | 'nav-funds'
  | 'nav-provenance'
  | 'nav-market'
  | 'btn-new-provider'
  | 'btn-provider-models'
  | 'btn-list-model'
  | 'btn-new-consumer'
  | 'connect-tabs'
  | 'btn-playground-send'
  | 'funds-deposit'
  | 'provenance-trust'
  | 'market-listings';

export type GuideStatus = 'picker' | 'active' | 'collapsed' | 'dismissed' | 'completed';

export type GuidePersistedState = {
  path: GuidePathId | null;
  status: GuideStatus;
  keyBackedUp: boolean;
  connectConfigured: boolean;
  marketVerified: boolean;
  updatedAt: number;
};

/** 驱动每一步自动打勾的真实业务信号（来自 React Query 缓存 + 极少本地确认位）。 */
export type GuideSignals = {
  hasProvider: boolean;
  firstProviderId: string | null;
  hasConsumer: boolean;
  hasTrustedHost: boolean;
  hasBalanceOrDeposit: boolean;
  hasRequest: boolean;
  hasPublicListing: boolean;
  keyBackedUp: boolean;
  connectConfigured: boolean;
  marketVerified: boolean;
};

export type GuideStepId =
  | 'byok-provider'
  | 'byok-consumer'
  | 'byok-run'
  | 'buy-backup'
  | 'buy-trust'
  | 'buy-fund'
  | 'buy-consumer'
  | 'buy-run'
  | 'sell-backup'
  | 'sell-provider'
  | 'sell-list'
  | 'sell-verify';

export type ResolvedGuideStep = {
  id: GuideStepId;
  titleKey: CopyKey;
  /** 用户当前停在目标页时展示的一句话指令。 */
  actionKey: CopyKey;
  /** 用户不在目标页时，指向侧栏导航的一句话指令。 */
  navHintKey: CopyKey;
  /** 目标路由；null 表示任意页面都能操作（例如顶栏身份弹窗）。 */
  route: string | null;
  /** 可选次要快捷跳转（如 Connect ↔ Playground 互达）。 */
  secondaryAction?: {
    labelKey: CopyKey;
    route: string;
  };
  /** 是否允许用户手动点「我已完成这一步」（用于私钥备份/已线下配置等不可完全由接口判定的步骤）。 */
  manualConfirmKind?: 'backup' | 'connect' | 'market';
  /** 当前页面是否正好位于该步操作页。 */
  onTargetPage: boolean;
  /** 当前应当高亮的 DOM `data-guide` 锚点。 */
  activeAnchor: GuideAnchorId;
  /** 指向该锚点的单行气泡文案。 */
  calloutKey: CopyKey;
  completed: boolean;
};

export type GuidePathMeta = {
  id: GuidePathId;
  titleKey: CopyKey;
  descKey: CopyKey;
  stepCount: number;
};

export const GUIDE_PATH_META: Record<GuidePathId, GuidePathMeta> = {
  byok: {
    id: 'byok',
    titleKey: 'gd.path_byok_title',
    descKey: 'gd.path_byok_desc',
    stepCount: 3,
  },
  buy: {
    id: 'buy',
    titleKey: 'gd.path_buy_title',
    descKey: 'gd.path_buy_desc',
    stepCount: 5,
  },
  sell: {
    id: 'sell',
    titleKey: 'gd.path_sell_title',
    descKey: 'gd.path_sell_desc',
    stepCount: 4,
  },
};

export function parseGuidePathParam(raw: string | null | undefined): GuidePathId | null {
  if (raw === 'byok' || raw === 'buy' || raw === 'sell') return raw;
  return null;
}

export function guideStorageKey(address: string): string {
  return `norm.guide.v1.${address}`;
}

export function defaultGuideState(status: GuideStatus = 'dismissed'): GuidePersistedState {
  return {
    path: null,
    status,
    keyBackedUp: false,
    connectConfigured: false,
    marketVerified: false,
    updatedAt: 0,
  };
}

export function parsePersistedGuideState(raw: string | null): GuidePersistedState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<GuidePersistedState> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const path = parseGuidePathParam(parsed.path ?? null);
    const status =
      parsed.status === 'picker' ||
      parsed.status === 'active' ||
      parsed.status === 'collapsed' ||
      parsed.status === 'dismissed' ||
      parsed.status === 'completed'
        ? parsed.status
        : 'dismissed';
    return {
      path,
      status: status === 'active' && path === null ? 'picker' : status,
      keyBackedUp: Boolean(parsed.keyBackedUp),
      connectConfigured: Boolean(parsed.connectConfigured),
      marketVerified: Boolean(parsed.marketVerified),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

/**
 * 判断是否是“全新无记录账户”：老用户进控制台绝不主动弹引导打扰。
 * 只要已有上游、发过请求或充过值，就视为已上手账户。
 */
export function isFreshAccountForGuide(me: {
  providers: number;
  requests: number;
  recharge_nanos: number;
}): boolean {
  return me.providers === 0 && me.requests === 0 && me.recharge_nanos === 0;
}

function isProviderModelsPath(pathname: string): boolean {
  return /^\/providers\/[^/]+\/models\/?$/.test(pathname);
}

/**
 * 根据选定路径、当前路由与实时账户信号，推导出每一步的完成态与当前唯一高亮锚点。
 */
export function resolveGuideSteps(
  path: GuidePathId,
  pathname: string,
  signals: GuideSignals,
): ResolvedGuideStep[] {
  if (path === 'byok') {
    const onProviders = pathname === '/providers';
    const onConsumers = pathname === '/consumers';
    const onConnect = pathname === '/connect';
    const onPlayground = pathname === '/playground';

    return [
      {
        id: 'byok-provider',
        titleKey: 'gd.step_byok_provider_title',
        actionKey: 'gd.step_byok_provider_action',
        navHintKey: 'gd.step_byok_provider_nav',
        route: '/providers',
        onTargetPage: onProviders,
        activeAnchor: onProviders ? 'btn-new-provider' : 'nav-providers',
        calloutKey: onProviders ? 'gd.step_byok_provider_action' : 'gd.step_byok_provider_nav',
        completed: signals.hasProvider,
      },
      {
        id: 'byok-consumer',
        titleKey: 'gd.step_byok_consumer_title',
        actionKey: 'gd.step_byok_consumer_action',
        navHintKey: 'gd.step_byok_consumer_nav',
        route: '/consumers',
        onTargetPage: onConsumers,
        activeAnchor: onConsumers ? 'btn-new-consumer' : 'nav-consumers',
        calloutKey: onConsumers ? 'gd.step_byok_consumer_action' : 'gd.step_byok_consumer_nav',
        completed: signals.hasConsumer,
      },
      {
        id: 'byok-run',
        titleKey: 'gd.step_byok_run_title',
        actionKey: 'gd.step_byok_run_action',
        navHintKey: 'gd.step_byok_run_nav',
        route: '/connect',
        secondaryAction: { labelKey: 'gd.action_playground', route: '/playground' },
        manualConfirmKind: 'connect',
        onTargetPage: onConnect || onPlayground,
        activeAnchor: onPlayground
          ? 'btn-playground-send'
          : onConnect
            ? 'connect-tabs'
            : 'nav-connect',
        calloutKey: onConnect || onPlayground ? 'gd.step_byok_run_action' : 'gd.step_byok_run_nav',
        completed: signals.hasRequest || signals.connectConfigured,
      },
    ];
  }

  if (path === 'buy') {
    const onProvenance = pathname === '/provenance';
    const onFunds = pathname === '/funds';
    const onConsumers = pathname === '/consumers';
    const onPlayground = pathname === '/playground';
    const onConnect = pathname === '/connect';

    return [
      {
        id: 'buy-backup',
        titleKey: 'gd.step_backup_title',
        actionKey: 'gd.step_backup_action',
        navHintKey: 'gd.step_backup_action',
        route: null,
        manualConfirmKind: 'backup',
        onTargetPage: true,
        activeAnchor: 'identity-trigger',
        calloutKey: 'gd.step_backup_action',
        completed: signals.keyBackedUp,
      },
      {
        id: 'buy-trust',
        titleKey: 'gd.step_buy_trust_title',
        actionKey: 'gd.step_buy_trust_action',
        navHintKey: 'gd.step_buy_trust_nav',
        route: '/provenance',
        onTargetPage: onProvenance,
        activeAnchor: onProvenance ? 'provenance-trust' : 'nav-provenance',
        calloutKey: onProvenance ? 'gd.step_buy_trust_action' : 'gd.step_buy_trust_nav',
        completed: signals.hasTrustedHost,
      },
      {
        id: 'buy-fund',
        titleKey: 'gd.step_buy_fund_title',
        actionKey: 'gd.step_buy_fund_action',
        navHintKey: 'gd.step_buy_fund_nav',
        route: '/funds',
        onTargetPage: onFunds,
        activeAnchor: onFunds ? 'funds-deposit' : 'nav-funds',
        calloutKey: onFunds ? 'gd.step_buy_fund_action' : 'gd.step_buy_fund_nav',
        completed: signals.hasBalanceOrDeposit,
      },
      {
        id: 'buy-consumer',
        titleKey: 'gd.step_buy_consumer_title',
        actionKey: 'gd.step_buy_consumer_action',
        navHintKey: 'gd.step_buy_consumer_nav',
        route: '/consumers',
        onTargetPage: onConsumers,
        activeAnchor: onConsumers ? 'btn-new-consumer' : 'nav-consumers',
        calloutKey: onConsumers ? 'gd.step_buy_consumer_action' : 'gd.step_buy_consumer_nav',
        completed: signals.hasConsumer,
      },
      {
        id: 'buy-run',
        titleKey: 'gd.step_buy_run_title',
        actionKey: 'gd.step_buy_run_action',
        navHintKey: 'gd.step_buy_run_nav',
        route: '/playground',
        secondaryAction: { labelKey: 'gd.action_connect', route: '/connect' },
        manualConfirmKind: 'connect',
        onTargetPage: onPlayground || onConnect,
        activeAnchor: onPlayground
          ? 'btn-playground-send'
          : onConnect
            ? 'connect-tabs'
            : 'nav-playground',
        calloutKey: onPlayground || onConnect ? 'gd.step_buy_run_action' : 'gd.step_buy_run_nav',
        completed: signals.hasRequest || signals.connectConfigured,
      },
    ];
  }

  // path === 'sell'
  const onProviders = pathname === '/providers';
  const onProviderModels = isProviderModelsPath(pathname);
  const onMarket = pathname === '/market';
  const listRoute = signals.firstProviderId ? `/providers/${signals.firstProviderId}/models` : '/providers';

  return [
    {
      id: 'sell-backup',
      titleKey: 'gd.step_backup_title',
      actionKey: 'gd.step_backup_action',
      navHintKey: 'gd.step_backup_action',
      route: null,
      manualConfirmKind: 'backup',
      onTargetPage: true,
      activeAnchor: 'identity-trigger',
      calloutKey: 'gd.step_backup_action',
      completed: signals.keyBackedUp,
    },
    {
      id: 'sell-provider',
      titleKey: 'gd.step_sell_provider_title',
      actionKey: 'gd.step_sell_provider_action',
      navHintKey: 'gd.step_sell_provider_nav',
      route: '/providers',
      onTargetPage: onProviders,
      activeAnchor: onProviders ? 'btn-new-provider' : 'nav-providers',
      calloutKey: onProviders ? 'gd.step_sell_provider_action' : 'gd.step_sell_provider_nav',
      completed: signals.hasProvider,
    },
    {
      id: 'sell-list',
      titleKey: 'gd.step_sell_list_title',
      actionKey: onProviderModels ? 'gd.step_sell_list_action' : 'gd.step_sell_list_from_providers',
      navHintKey: 'gd.step_sell_list_nav',
      route: listRoute,
      onTargetPage: onProviderModels || onProviders,
      activeAnchor: onProviderModels
        ? 'btn-list-model'
        : onProviders
          ? 'btn-provider-models'
          : 'nav-providers',
      calloutKey: onProviderModels
        ? 'gd.step_sell_list_action'
        : onProviders
          ? 'gd.step_sell_list_from_providers'
          : 'gd.step_sell_list_nav',
      completed: signals.hasPublicListing,
    },
    {
      id: 'sell-verify',
      titleKey: 'gd.step_sell_verify_title',
      actionKey: 'gd.step_sell_verify_action',
      navHintKey: 'gd.step_sell_verify_nav',
      route: '/market',
      manualConfirmKind: 'market',
      onTargetPage: onMarket,
      activeAnchor: onMarket ? 'market-listings' : 'nav-market',
      calloutKey: onMarket ? 'gd.step_sell_verify_action' : 'gd.step_sell_verify_nav',
      completed: signals.hasPublicListing && signals.marketVerified,
    },
  ];
}

export function resolveActiveStepIndex(steps: readonly ResolvedGuideStep[]): number {
  return steps.findIndex((step) => !step.completed);
}

export type RectBox = {
  top: number;
  left: number;
  width: number;
  height: number;
};

export type CalloutPlacement = 'right' | 'bottom' | 'top' | 'left';

export type CalloutPosition = {
  top: number;
  left: number;
  placement: CalloutPlacement;
};

/**
 * 零依赖计算指向气泡的视口坐标：自动贴边防溢出，优先放在右侧（适配侧栏）或下方（适配顶栏与按钮）。
 */
export function computeCalloutPosition(
  target: RectBox,
  callout: { width: number; height: number },
  viewport: { width: number; height: number },
  preferSide: CalloutPlacement = 'bottom',
): CalloutPosition {
  const gap = 12;
  const margin = 12;
  const clamp = (value: number, min: number, max: number) =>
    max <= min ? min : Math.min(Math.max(value, min), max);

  const candidates: CalloutPlacement[] =
    preferSide === 'right'
      ? ['right', 'bottom', 'top', 'left']
      : preferSide === 'top'
        ? ['top', 'bottom', 'left', 'right']
        : preferSide === 'left'
          ? ['left', 'bottom', 'top', 'right']
          : ['bottom', 'top', 'left', 'right'];

  for (const placement of candidates) {
    if (placement === 'right') {
      const left = target.left + target.width + gap;
      if (left + callout.width + margin <= viewport.width) {
        const centeredTop = target.top + target.height / 2 - callout.height / 2;
        return {
          placement,
          left,
          top: clamp(centeredTop, margin, viewport.height - callout.height - margin),
        };
      }
    } else if (placement === 'left') {
      const left = target.left - callout.width - gap;
      if (left >= margin) {
        const centeredTop = target.top + target.height / 2 - callout.height / 2;
        return {
          placement,
          left,
          top: clamp(centeredTop, margin, viewport.height - callout.height - margin),
        };
      }
    } else if (placement === 'bottom') {
      const top = target.top + target.height + gap;
      if (top + callout.height + margin <= viewport.height) {
        const centeredLeft = target.left + target.width / 2 - callout.width / 2;
        return {
          placement,
          top,
          left: clamp(centeredLeft, margin, viewport.width - callout.width - margin),
        };
      }
    } else if (placement === 'top') {
      const top = target.top - callout.height - gap;
      if (top >= margin) {
        const centeredLeft = target.left + target.width / 2 - callout.width / 2;
        return {
          placement,
          top,
          left: clamp(centeredLeft, margin, viewport.width - callout.width - margin),
        };
      }
    }
  }

  // 极端小视口回退：贴底居中保证不被裁切。
  return {
    placement: 'bottom',
    left: clamp(target.left, margin, viewport.width - callout.width - margin),
    top: clamp(target.top + target.height + gap, margin, viewport.height - callout.height - margin),
  };
}

/** 识别聊天/调试报错里的高频可操作错误码，返回就地修复动作类型。 */
export function classifyActionableError(message: string | null | undefined): 'untrusted' | 'balance' | null {
  if (!message) return null;
  const lower = message.toLowerCase();
  if (lower.includes('model_untrusted') || lower.includes('403') || lower.includes('白名单') || lower.includes('whitelist')) {
    return 'untrusted';
  }
  if (lower.includes('insufficient_balance') || lower.includes('402') || lower.includes('余额不足')) {
    return 'balance';
  }
  return null;
}
