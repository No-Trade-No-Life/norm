import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { useIdentity } from './identity-context';
import {
  defaultGuideState,
  guideStorageKey,
  isFreshAccountForGuide,
  parseGuidePathParam,
  parsePersistedGuideState,
  resolveActiveStepIndex,
  resolveGuideSteps,
  type GuidePathId,
  type GuidePersistedState,
  type GuideSignals,
  type GuideStatus,
  type ResolvedGuideStep,
} from './lib/guide';
import { useConsumers, useMe, useProviders, usePublicMarket, useTrustedHosts } from './queries';

type GuideContextValue = {
  path: GuidePathId | null;
  status: GuideStatus;
  steps: ResolvedGuideStep[];
  activeStepIndex: number;
  activeStep: ResolvedGuideStep | null;
  completedCount: number;
  totalCount: number;
  /** 启动或切换到某条闭环路径，并可选自动跳转到当前步目标页。 */
  startPath: (path: GuidePathId, autoNavigate?: boolean) => void;
  /** 打开路径选择器（顶栏按钮或切换路径用）。 */
  openPicker: () => void;
  /** 折叠成右下角小胶囊。 */
  collapse: () => void;
  /** 从胶囊恢复展开。 */
  expand: () => void;
  /** 彻底收起（不再主动弹出，但可随时从顶栏重新打开）。 */
  dismiss: () => void;
  /** 导航到某步对应的路由。 */
  goToRoute: (route: string) => void;
  /** 记录本地确认类信号（私钥已导出/复制、接入配置已生成/复制、市场挂单已核对）。 */
  markKeyBackedUp: () => void;
  markConnectConfigured: () => void;
  markMarketVerified: () => void;
};

const GuideContext = createContext<GuideContextValue | null>(null);

function readStored(address: string): GuidePersistedState | null {
  try {
    return parsePersistedGuideState(window.localStorage.getItem(guideStorageKey(address)));
  } catch {
    return null;
  }
}

function writeStored(address: string, state: GuidePersistedState): void {
  try {
    window.localStorage.setItem(guideStorageKey(address), JSON.stringify(state));
  } catch {
    // 无痕模式或禁用存储时退化为内存态，不影响使用。
  }
}

export function GuideProvider({ children }: { children: ReactNode }) {
  const { identity } = useIdentity();
  const address = identity.address;
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // 按地址隔离持久化状态；未存储过时以 null 区分「首次新账户」与「用户主动关闭过」。
  const [storedState, setStoredState] = useState<GuidePersistedState | null>(() => readStored(address));
  const lastAddressRef = useRef(address);

  useEffect(() => {
    if (lastAddressRef.current !== address) {
      lastAddressRef.current = address;
      setStoredState(readStored(address));
    }
  }, [address]);

  const commit = useCallback(
    (updater: (prev: GuidePersistedState) => GuidePersistedState) => {
      setStoredState((prev) => {
        const base = prev ?? defaultGuideState('dismissed');
        const next: GuidePersistedState = {
          ...updater(base),
          updatedAt: Date.now(),
        };
        writeStored(address, next);
        return next;
      });
    },
    [address],
  );

  // 承接首页或外链带进来的 ?guide=byok|buy|sell 参数，激活对应路径后清掉 URL 参数。
  const guideParam = parseGuidePathParam(searchParams.get('guide'));
  useEffect(() => {
    if (!guideParam) return;
    commit((prev) => ({
      ...prev,
      path: guideParam,
      status: 'active',
    }));
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('guide');
    setSearchParams(nextParams, { replace: true });
  }, [commit, guideParam, searchParams, setSearchParams]);

  // useMe 已被顶栏 IdentityDialog 订阅，这里直接共享缓存，不增加额外请求。
  const me = useMe(true);

  // 仅当从未存过状态、且账户确认为全新零记录账户时，自动弹出右下角轻量 3 选 1 卡片；老用户零打扰。
  useEffect(() => {
    if (storedState !== null || guideParam !== null || !me.data) return;
    const initialStatus: GuideStatus = isFreshAccountForGuide(me.data) ? 'picker' : 'dismissed';
    const next: GuidePersistedState = {
      ...defaultGuideState(initialStatus),
      updatedAt: Date.now(),
    };
    writeStored(address, next);
    setStoredState(next);
  }, [address, guideParam, me.data, storedState]);

  const state = storedState ?? defaultGuideState('dismissed');
  const needsSignals = state.path !== null && (state.status === 'active' || state.status === 'collapsed');
  const needsBuySignals = needsSignals && state.path === 'buy';
  const needsSellSignals = needsSignals && state.path === 'sell';

  const providers = useProviders(needsSignals);
  const consumers = useConsumers(needsSignals);
  const trustedHosts = useTrustedHosts(needsBuySignals);
  const publicMarket = usePublicMarket(needsSellSignals);

  const signals = useMemo<GuideSignals>(() => {
    const ownedProviders = (providers.data?.items ?? []).filter((p) => p.mine && p.revoked_at === null);
    const activeConsumers = (consumers.data?.items ?? []).filter((c) => c.enabled);
    const myProviderIds = new Set(ownedProviders.map((p) => p.id));
    const hasPublicListing = (publicMarket.data?.providers ?? []).some(
      (sp) => myProviderIds.has(sp.id) && sp.public_models > 0,
    );

    return {
      hasProvider: ownedProviders.length > 0 || (me.data?.providers ?? 0) > 0,
      firstProviderId: ownedProviders[0]?.id ?? null,
      hasConsumer: activeConsumers.length > 0,
      hasTrustedHost:
        (trustedHosts.data?.trust_official_hosts ?? true) || (trustedHosts.data?.items.length ?? 0) > 0,
      hasBalanceOrDeposit: (me.data?.recharge_nanos ?? 0) > 0 || (me.data?.balance_nanos ?? 0) >= 10_000,
      hasRequest: (me.data?.requests ?? 0) > 0,
      hasPublicListing,
      keyBackedUp: state.keyBackedUp,
      connectConfigured: state.connectConfigured,
      marketVerified: state.marketVerified,
    };
  }, [
    consumers.data,
    me.data,
    providers.data,
    publicMarket.data,
    state.connectConfigured,
    state.keyBackedUp,
    state.marketVerified,
    trustedHosts.data,
  ]);

  const steps = useMemo<ResolvedGuideStep[]>(() => {
    if (!state.path) return [];
    return resolveGuideSteps(state.path, location.pathname, signals);
  }, [location.pathname, signals, state.path]);

  const activeStepIndex = useMemo(() => resolveActiveStepIndex(steps), [steps]);
  const activeStep = activeStepIndex >= 0 ? (steps[activeStepIndex] ?? null) : null;
  const completedCount = useMemo(() => steps.filter((step) => step.completed).length, [steps]);
  const totalCount = steps.length;

  // 卖方路径第 4 步：已有公开挂单且来到模型市场页时，自动认定核对完成。
  useEffect(() => {
    if (
      state.path === 'sell' &&
      (state.status === 'active' || state.status === 'collapsed') &&
      location.pathname === '/market' &&
      signals.hasPublicListing &&
      !state.marketVerified
    ) {
      commit((prev) => ({ ...prev, marketVerified: true }));
    }
  }, [commit, location.pathname, signals.hasPublicListing, state.marketVerified, state.path, state.status]);

  // 全部步骤已由真实状态自动打勾完成时，自动切换到完成卡片，避免空高亮。
  useEffect(() => {
    if (
      state.path !== null &&
      (state.status === 'active' || state.status === 'collapsed') &&
      totalCount > 0 &&
      completedCount === totalCount
    ) {
      commit((prev) => ({ ...prev, status: 'completed' }));
    }
  }, [commit, completedCount, state.path, state.status, totalCount]);

  const startPath = useCallback(
    (nextPath: GuidePathId, autoNavigate = true) => {
      commit((prev) => ({
        ...prev,
        path: nextPath,
        status: 'active',
      }));
      if (autoNavigate) {
        const previewSteps = resolveGuideSteps(nextPath, location.pathname, signals);
        const firstPending = previewSteps.find((s) => !s.completed);
        if (firstPending?.route && !firstPending.onTargetPage) {
          navigate(firstPending.route);
        }
      }
    },
    [commit, location.pathname, navigate, signals],
  );

  const openPicker = useCallback(() => {
    commit((prev) => ({
      ...prev,
      status: 'picker',
    }));
  }, [commit]);

  const collapse = useCallback(() => {
    commit((prev) => ({
      ...prev,
      status: 'collapsed',
    }));
  }, [commit]);

  const expand = useCallback(() => {
    commit((prev) => ({
      ...prev,
      status: prev.path ? 'active' : 'picker',
    }));
  }, [commit]);

  const dismiss = useCallback(() => {
    commit((prev) => ({
      ...prev,
      status: 'dismissed',
    }));
  }, [commit]);

  const goToRoute = useCallback(
    (route: string) => {
      navigate(route);
    },
    [navigate],
  );

  const markKeyBackedUp = useCallback(() => {
    commit((prev) => (prev.keyBackedUp ? prev : { ...prev, keyBackedUp: true }));
  }, [commit]);

  const markConnectConfigured = useCallback(() => {
    commit((prev) => (prev.connectConfigured ? prev : { ...prev, connectConfigured: true }));
  }, [commit]);

  const markMarketVerified = useCallback(() => {
    commit((prev) => (prev.marketVerified ? prev : { ...prev, marketVerified: true }));
  }, [commit]);

  const value = useMemo<GuideContextValue>(
    () => ({
      path: state.path,
      status: state.status,
      steps,
      activeStepIndex,
      activeStep,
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
    }),
    [
      activeStep,
      activeStepIndex,
      collapse,
      completedCount,
      dismiss,
      expand,
      goToRoute,
      markConnectConfigured,
      markKeyBackedUp,
      markMarketVerified,
      openPicker,
      startPath,
      state.path,
      state.status,
      steps,
      totalCount,
    ],
  );

  return <GuideContext.Provider value={value}>{children}</GuideContext.Provider>;
}

export function useGuide(): GuideContextValue {
  const value = useContext(GuideContext);
  if (!value) throw new Error('useGuide 必须在 GuideProvider 内使用');
  return value;
}

export function useGuideOptional(): GuideContextValue | null {
  return useContext(GuideContext);
}
