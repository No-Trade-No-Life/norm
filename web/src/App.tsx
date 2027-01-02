import { useQueryClient } from '@tanstack/react-query';
import { Suspense, lazy, useEffect, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';

import { AppShell } from './components/app-shell';
import { GuideOverlay } from './components/guide-overlay';
import { GuideProvider } from './guide-context';
import { ErrorBoundary } from './components/error-boundary';
import { ErrorNote } from './components/page';
import { useIdentity } from './identity-context';
import { useLogin } from './queries';
import type { CopyKey } from './copy';
import { useI18n } from './i18n';
import { AboutPage } from './pages/about';
import { AttestationPage } from './pages/attestation';
import { ConnectPage } from './pages/connect';
import { ConsumersPage } from './pages/consumers';
import { FundsPage } from './pages/funds';
import { ReservePage } from './pages/reserve';
import { MarketPage } from './pages/market';
import { ModelsPage } from './pages/models';
import { ProviderModelsPage } from './pages/provider-models';
import { ProvidersPage } from './pages/providers';
import { ProxiesPage } from './pages/proxies';
import { PLAYGROUND_TABS, playgroundPath, playgroundTabLabelKey, resolvePlaygroundTab } from './lib/playground';
import { ComparePage } from './pages/compare';
import { LandingPage } from './pages/landing';
import { PlaygroundPage } from './pages/playground';
import { ProvenancePage } from './pages/provenance';
import { ChartSuspenseFallback } from './components/analytics/chart-primitives';
import { UsagePage } from './pages/usage';

// 分析图表页按需懒加载：独立拆包 Recharts，不访问分析页的用户零下载开销。
const UsageAnalyticsPage = lazy(() => import('./pages/usage-analytics'));
const GasDashboardPage = lazy(() => import('./pages/gas'));
const UsersDashboardPage = lazy(() => import('./pages/users'));
import { UsageByConsumerPage } from './pages/usage-by-consumer';
import { UsageByProviderPage } from './pages/usage-by-provider';
import { UsageEarningsPage } from './pages/usage-earnings';
import { UsageLedgerPage } from './pages/usage-ledger';
import { UsageRequestsPage } from './pages/usage-requests';

/**
 * 首页是 LandingPage，其余全部是控制台。
 *
 * 这两条路径的要求正好相反：首页要给第一次来的人解释「Norm 是什么」，所以它不挂侧栏、
 * 不等登录、不发签名请求（只读一份公开的发布证明）；控制台要求身份就位后才允许发签名请求。
 * 把「等登录」留在控制台一侧，首页才不会先白屏一下再出现。
 */
const ROUTE_TITLES: Record<string, CopyKey> = {
  '/market': 'nav.market',
  '/playground': 'nav.playground',
  '/providers': 'nav.providers',
  '/proxies': 'nav.proxies',
  '/models': 'nav.models',
  '/consumers': 'nav.consumers',
  '/connect': 'nav.connect',
  '/funds': 'nav.funds',
  '/usage': 'nav.usage',
  '/provenance': 'nav.provenance',
  '/gas': 'nav.gas',
  '/reserve': 'nav.reserve',
  '/users': 'nav.users',
  '/attestation': 'nav.attestation',
  '/about': 'nav.about',
};

export function App() {
  const { pathname, search } = useLocation();
  const { t } = useI18n();

  useEffect(() => {
    if (pathname === '/') {
      document.title = t('ld.doc_title');
      return;
    }
    if (pathname === '/compare') {
      document.title = t('cmp.doc_title');
      return;
    }
    if (pathname === '/playground') {
      const tab = resolvePlaygroundTab(new URLSearchParams(search).get('tab'));
      document.title = `${t(playgroundTabLabelKey(tab))} · ${t('nav.playground')} · Norm`;
      return;
    }
    const base = pathname.startsWith('/usage/')
      ? '/usage'
      : pathname.startsWith('/providers/')
        ? '/providers'
        : pathname;
    const key = ROUTE_TITLES[base];
    document.title = key ? `${t(key)} · Norm` : t('ld.doc_title');
  }, [pathname, search, t]);

  return (
    <Routes>
      <Route
        path="/"
        element={
          <ErrorBoundary>
            <LandingPage />
          </ErrorBoundary>
        }
      />
      <Route
        path="/compare"
        element={
          <ErrorBoundary>
            <ComparePage />
          </ErrorBoundary>
        }
      />
      <Route path="/*" element={<ConsoleApp />} />
    </Routes>
  );
}

function ConsoleApp() {
  const { t } = useI18n();
  const { identity } = useIdentity();
  const queryClient = useQueryClient();
  const login = useLogin(true, identity.address);

  useEffect(() => {
    // 换身份后旧账号的数据一律作废，不能串到新地址上。
    void queryClient.invalidateQueries();
  }, [identity.address, queryClient]);

  if (login.isPending) {
    return (
      <main className="flex min-h-svh items-center justify-center p-6 text-sm text-muted-foreground">
        <div className="flex flex-col items-center gap-3">
          <span className="size-5 animate-pulse rounded-full bg-primary/40" />
          <span>{t('common.loading')}</span>
        </div>
      </main>
    );
  }

  if (login.isError) {
    return (
      <main className="flex min-h-svh items-center justify-center p-6">
        <div className="w-full max-w-md space-y-3">
          <ErrorNote title={t('common.error')} message={(login.error as Error).message} />
          <button
            type="button"
            onClick={() => void login.refetch()}
            className="h-8 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground"
          >
            {t('action.retry')}
          </button>
        </div>
      </main>
    );
  }

  return (
    <GuideProvider>
      <AppShell>
        {/* 一页崩了不该把外壳一起带走：每条路由各自兜底，侧栏与导航还在，换个页面继续用。 */}
        <Routes>
          {ROUTES.map((route) => (
            <Route
              key={route.path}
              path={route.path}
              element={<ErrorBoundary>{route.element}</ErrorBoundary>}
            />
          ))}
          {/* 认不出的地址落回控制台的默认页，而不是弹回「介绍页」——人在应用里，别把人送回门口。 */}
          <Route path="*" element={<Navigate replace to="/market" />} />
        </Routes>
      </AppShell>
      <GuideOverlay />
    </GuideProvider>
  );
}

/**
 * 路由表：路径与页面在这里一一对应。
 *
 * 拿它建成一张表而不是写一串 `<Route>`，是为了让「每条路由都有一层边界」是结构上的事实——
 * 增一条路由时不可能忘记挂边界。
 */
const ROUTES: Array<{ path: string; element: ReactNode }> = [
  { path: '/market', element: <MarketPage /> },
  // 全部在线测试工具收敛到单一导航页（URL state: ?tab=<tool>）；旧独立路径原地重定向保兼容。
  { path: '/playground', element: <PlaygroundPage /> },
  ...PLAYGROUND_TABS.map((tab) => ({
    path: `/${tab.id}`,
    element: <Navigate replace to={playgroundPath(tab.id)} />,
  })),
  { path: '/providers', element: <ProvidersPage /> },
  // 一条上游的模型清单单独一页：拉取的勾选屏与清单本身都要地方摆。
  { path: '/providers/:id/models', element: <ProviderModelsPage /> },
  { path: '/proxies', element: <ProxiesPage /> },
  { path: '/models', element: <ModelsPage /> },
  { path: '/consumers', element: <ConsumersPage /> },
  { path: '/connect', element: <ConnectPage /> },
  { path: '/funds', element: <FundsPage /> },
  // 账本拆成五页：每页只请求自己那一段数据。聚合最贵（要扫时间窗），单独一页。
  { path: '/usage', element: <UsagePage /> },
  {
    path: '/usage/analytics',
    element: (
      <Suspense fallback={<ChartSuspenseFallback />}>
        <UsageAnalyticsPage />
      </Suspense>
    ),
  },
  { path: '/usage/requests', element: <UsageRequestsPage /> },
  { path: '/usage/earnings', element: <UsageEarningsPage /> },
  { path: '/usage/ledger', element: <UsageLedgerPage /> },
  // 两个聚合维度各是一页、各一条查询：谁在花 / 钱花在哪，不该互相买单。
  { path: '/usage/by-consumer', element: <UsageByConsumerPage /> },
  { path: '/usage/by-provider', element: <UsageByProviderPage /> },
  // 旧链接（拆页前的「聚合」）不再是一个页面，直接落到其中一页上。
  { path: '/usage/breakdown', element: <Navigate replace to="/usage/by-provider" /> },
  { path: '/provenance', element: <ProvenancePage /> },
  { path: '/reserve', element: <ReservePage /> },
  {
    path: '/gas',
    element: (
      <Suspense fallback={<ChartSuspenseFallback />}>
        <GasDashboardPage />
      </Suspense>
    ),
  },
  {
    path: '/users',
    element: (
      <Suspense fallback={<ChartSuspenseFallback />}>
        <UsersDashboardPage />
      </Suspense>
    ),
  },
  { path: '/attestation', element: <AttestationPage /> },
  { path: '/about', element: <AboutPage /> },
];
