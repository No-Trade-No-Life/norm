import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { consumerError, publicJson, requestJson } from './api';
import { consumerResponse } from './consumer-key';
import { pinnedProviderHeaders } from './lib/upstreams';
import { useIdentity } from './identity-context';
import type {
  ApplyModel,
  Attestation,
  BaseUrlGroup,
  BuyLimit,
  PublicMarket,
  PublicFingerprintsResponse,
  RunFingerprintResponse,
  Consumer,
  ConsumerPatch,
  ConsumerUsage,
  EarningRow,
  LedgerRow,
  LoginResponse,
  Me,
  GasEpochsResponse,
  UserStatsResponse,
  Pricing,
  ProtocolSchema,
  Provider,
  ProviderModelApply,
  ProviderModelList,
  ProviderBalance,
  ProviderModelProbe,
  ProviderProxyProbe,
  ProviderUsage,
  ModelCatalog,
  AudioVoice,
  RequestRow,
  CctpWithdrawalQuote,
  DepositSyncResponse,
  FundsOverview,
  FundsReserve,
  TrustedHost,
  TrustedHostsResponse,
  UpstreamProxy,
  WithdrawalMode,
  WithdrawalRecord,
  AnalyticsWindow,
  BreakdownDimension,
  EarningsAnalyticsResponse,
  PublicAnalyticsWindow,
  PublicHostsAnalyticsResponse,
  PublicMarketAnalyticsResponse,
  PublicModelAnalyticsResponse,
  PublicTrafficAnalyticsResponse,
  UsageBreakdownResponse,
  UsageEfficiencyResponse,
  UsageSeriesResponse,
  UsageStabilityResponse,
} from './types';

/** 登录：签名走通一次即开户。没有 body，签的是空字节串的 sha256。 */
export function useLogin(enabled: boolean, address: string) {
  return useQuery({
    // 地址进 key：导入种子换身份后必须重新登录，不能复用上一个账号的结果。
    queryKey: ['login', address],
    enabled,
    retry: false,
    staleTime: 60_000,
    queryFn: () => requestJson<LoginResponse>({ path: '/api/v1/auth/login', method: 'POST' }),
  });
}

export function useMe(enabled: boolean) {
  return useQuery({
    queryKey: ['me'],
    enabled,
    retry: false,
    queryFn: () => requestJson<Me>({ path: '/api/v1/account/me' }),
  });
}

export function useProviders(enabled: boolean) {
  return useQuery({
    queryKey: ['providers'],
    enabled,
    retry: false,
    queryFn: () =>
      requestJson<{ items: Provider[] }>({ path: '/api/v1/providers' }),
  });
}

/**
 * 账户的模型总表：所有启用中的上游提供商各自回了什么，并成一张表。
 *
 * 与数据面的 `/v1/models` 分工不同：那个一次只答一条上游、要一把下游 Token；
 * 这张表是资源视图，走签名，一次问完所有上游。它不扣费，所以取回来可以多放一会儿；
 * 也因为它会真的去打每条上游，页面加载时不主动重取，点「刷新」才再问一遍。
 */
export function useModelCatalog(enabled: boolean) {
  const { identity } = useIdentity();
  return useQuery({
    queryKey: ['model-catalog', identity.address],
    enabled,
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: () => requestJson<ModelCatalog>({ path: '/api/v1/models' }),
  });
}

const PER_PAGE = 20;

/**
 * 请求记录：游标翻页。`cursor` 是上一页最后一行的 request_id
 * （UUID v7，字典序即时间序），undefined 表示第一页。
 *
 * 为什么不做「拉 200 行再本地切片」：那是旧 id（随机串）带来的权宜，
 * 账本一旦按 token 计价，行数增长得比请求数快，本地切片会先把流量撑爆。
 */
export function useUsage(enabled: boolean, cursor: string | undefined) {
  return useQuery({
    queryKey: ['usage', cursor ?? 'head'],
    enabled,
    retry: false,
    queryFn: () =>
      requestJson<{ items: RequestRow[] }>({
        path: `/api/v1/account/usage?limit=${PER_PAGE}${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`,
      }),
    select: (data) => data.items,
  });
}

/** 上游收入记录：他人调用本账户上游时转入的 Token 费用，同样按 request_id（UUID v7）倒序游标翻页。 */
export function useEarnings(enabled: boolean, cursor: string | undefined) {
  return useQuery({
    queryKey: ['earnings', cursor ?? 'head'],
    enabled,
    retry: false,
    queryFn: () =>
      requestJson<{ items: EarningRow[] }>({
        path: `/api/v1/account/earnings?limit=${PER_PAGE}${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`,
      }),
    select: (data) => data.items,
  });
}

/** 记账流水：同样游标翻页，游标是 D1 的 rowid（这张表只追加，rowid 序即时间序）。 */
export function useLedger(enabled: boolean, cursor: number | undefined) {
  return useQuery({
    queryKey: ['ledger', cursor ?? 'head'],
    enabled,
    retry: false,
    queryFn: () =>
      requestJson<{ items: LedgerRow[] }>({
        path: `/api/v1/account/ledger?limit=${PER_PAGE}${cursor ? `&cursor=${cursor}` : ''}`,
      }),
    select: (data) => data.items,
  });
}

/**
 * 按下游消费者密钥聚合的用量：账本要能回答「这把钥匙花了多少」。
 *
 * `days` 是聚合的时间窗（0 = 全部历史）。它进 key：切换窗口就是另一份数据，不能复用。
 * 聚合本身要把窗口内的请求扫一遍，所以默认只给近 30 天，而不是「一进来就全量」。
 */
export function useUsageByConsumer(enabled: boolean, days: number) {
  return useQuery({
    queryKey: ['usage-by-consumer', days],
    enabled,
    retry: false,
    queryFn: () =>
      requestJson<{ items: ConsumerUsage[] }>({
        path: `/api/v1/account/usage/by-consumer${days > 0 ? `?days=${days}` : ''}`,
      }),
    select: (data) => data.items,
  });
}

/** 按上游提供商聚合的用量：钱花在哪个上游提供商。时间窗同 `useUsageByConsumer`。 */
export function useUsageByProvider(enabled: boolean, days: number) {
  return useQuery({
    queryKey: ['usage-by-provider', days],
    enabled,
    retry: false,
    queryFn: () =>
      requestJson<{ items: ProviderUsage[] }>({
        path: `/api/v1/account/usage/by-provider${days > 0 ? `?days=${days}` : ''}`,
      }),
    select: (data) => data.items,
  });
}

/** 协议清单：新建上游时「先选协议、再按协议渲染字段」的依据（公开、随代码发布）。 */
export function useProtocols() {
  return useQuery({
    queryKey: ['protocols'],
    staleTime: 300_000,
    queryFn: () => publicJson<{ items: ProtocolSchema[] }>('/api/v1/protocols'),
    select: (data) => data.items,
  });
}

/** 公开价目表：账本旁边要能查到「这个价是怎么算出来的」。 */
export function usePricing() {
  return useQuery({
    queryKey: ['pricing'],
    staleTime: 300_000,
    queryFn: () => publicJson<Pricing>('/api/v1/pricing'),
  });
}

/** 自动 Gas 控制器只追加公开账本（/api/v1/gas/epochs，供独立复算）。 */
export function useGasEpochs(limit = 30) {
  return useQuery({
    queryKey: ['gas-epochs', limit],
    staleTime: 60_000,
    queryFn: () => publicJson<GasEpochsResponse>(`/api/v1/gas/epochs?limit=${limit}`),
  });
}

export function useConsumers(enabled: boolean) {
  return useQuery({
    queryKey: ['consumers'],
    enabled,
    retry: false,
    queryFn: () => requestJson<{ items: Consumer[] }>({ path: '/api/v1/consumers' }),
  });
}

export function useCreateConsumer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string }) =>
      requestJson<{ id: string; name: string; key: string; key_hint: string }>({
        path: '/api/v1/consumers',
        method: 'POST',
        body: JSON.stringify(body),
      }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['consumers'] }),
  });
}

/** 轮换与新建一样，明文只在响应里出现一次。 */
export function useRotateConsumer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      requestJson<{ id: string; key: string; key_hint: string }>({ path: `/api/v1/consumers/${id}/rotate`, method: 'POST' }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['consumers'] }),
  });
}

/**
 * 改一把钥匙的策略：`PATCH` 只传要改的字段，其余由服务端原样保留。
 *
 * 预算的加减（`budget_delta_nanos`）也走这里，而不是「读当前值 → 加 → 写回」：那两步之间
 * 另一次加减会丢掉，而服务端那一条是原子的。改名同样在这里——`name` 只是众多可改字段之一，
 * 单独开一个「改名」接口只会让策略的写入面分成两套。
 */
export function useUpdateConsumer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: ConsumerPatch }) =>
      requestJson<Consumer>({
        path: `/api/v1/consumers/${id}`,
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    // 服务端回的整条策略就是新的真相：列表一起刷新，弹窗里的「已用 / 上限」跟着动。
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['consumers'] }),
  });
}

export function useRevokeConsumer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      requestJson<{ id: string; revoked: boolean }>({ path: `/api/v1/consumers/${id}`, method: 'DELETE' }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['consumers'] }),
  });
}

/** 公开 P2P 市场行情（匿名可读，缓存 60 秒）：首页行情条与盘口预览用。 */
export function usePublicMarket(enabled = true) {
  return useQuery({
    queryKey: ['public-market'],
    enabled,
    staleTime: 60_000,
    queryFn: () => publicJson<PublicMarket>('/api/v1/market'),
  });
}

export type PublicStats = {
  principals: number;
  providers: number;
  requests: number;
  gas_spend_nanos: number;
  token_spend_nanos: number;
  earn_nanos: number;
  spend_nanos: number;
};

/** 公开全站成交统计（匿名可读，缓存 60 秒）。 */
export function usePublicStats() {
  return useQuery({
    queryKey: ['public-stats'],
    staleTime: 60_000,
    queryFn: () => publicJson<PublicStats>('/api/v1/stats'),
  });
}

/** 公开用户看板统计（匿名可读，服务端 10 分钟 Edge + 内存多层缓存，零 requests 表扫描）。 */
export function usePublicUserStats() {
  return useQuery({
    queryKey: ['public-user-stats'],
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    queryFn: () => publicJson<UserStatsResponse>('/api/v1/stats/users'),
  });
}

export function useBuyLimits(enabled = true) {
  const { identity } = useIdentity();
  return useQuery({
    queryKey: ['buy-limits', identity.address],
    enabled,
    retry: false,
    queryFn: () => requestJson<{ items: BuyLimit[] }>({ path: '/api/v1/buy-limits' }),
    select: (data) => data.items,
  });
}

export function useSetBuyLimit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ model, maxRateBps }: { model: string; maxRateBps: number }) =>
      requestJson<BuyLimit>({
        path: `/api/v1/buy-limits/${encodeURIComponent(model)}`,
        method: 'PUT',
        body: JSON.stringify({ max_rate_bps: maxRateBps }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['buy-limits'] });
      void queryClient.invalidateQueries({ queryKey: ['model-catalog'] });
    },
  });
}

export function useDeleteBuyLimit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (model: string) =>
      requestJson<{ model: string; deleted: boolean }>({
        path: `/api/v1/buy-limits/${encodeURIComponent(model)}`,
        method: 'DELETE',
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['buy-limits'] });
      void queryClient.invalidateQueries({ queryKey: ['model-catalog'] });
    },
  });
}

export function useBaseUrls() {
  return useQuery({
    queryKey: ['base-urls'],
    queryFn: () => publicJson<{ items: BaseUrlGroup[] }>('/api/v1/base-urls'),
    select: (data) => data.items,
  });
}

export function useTrustedHosts(enabled = true) {
  const { identity } = useIdentity();
  return useQuery({
    queryKey: ['trusted-hosts', identity.address],
    enabled,
    retry: false,
    queryFn: () => requestJson<TrustedHostsResponse>({ path: '/api/v1/trusted-hosts' }),
  });
}

export function useSetTrustOfficialHosts() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (trustOfficialHosts: boolean) =>
      requestJson<{ trust_official_hosts: boolean; official_hosts: string[] }>({
        path: '/api/v1/trusted-hosts',
        method: 'PATCH',
        body: JSON.stringify({ trust_official_hosts: trustOfficialHosts }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['trusted-hosts'] });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['model-catalog'] });
      void queryClient.invalidateQueries({ queryKey: ['models'] });
    },
  });
}

export function useAddTrustedHost() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (host: string) =>
      requestJson<TrustedHost>({
        path: '/api/v1/trusted-hosts',
        method: 'POST',
        body: JSON.stringify({ host }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['trusted-hosts'] });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['model-catalog'] });
      void queryClient.invalidateQueries({ queryKey: ['models'] });
    },
  });
}

export function useRemoveTrustedHost() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (host: string) =>
      requestJson<{ host: string; deleted: boolean }>({
        path: `/api/v1/trusted-hosts/${encodeURIComponent(host)}`,
        method: 'DELETE',
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['trusted-hosts'] });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['model-catalog'] });
      void queryClient.invalidateQueries({ queryKey: ['models'] });
    },
  });
}

export function useAttestation() {
  return useQuery({
    queryKey: ['attestation'],
    queryFn: () => publicJson<Attestation>('/api/v1/attestation'),
  });
}

export function useUpstreamProxies(enabled = true) {
  return useQuery({
    queryKey: ['proxies'],
    enabled,
    queryFn: () => requestJson<{ items: UpstreamProxy[] }>({ path: '/api/v1/proxies' }),
  });
}

export function useCreateUpstreamProxy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { label?: string | null; proxy_url: string }) =>
      requestJson<UpstreamProxy>({ path: '/api/v1/proxies', method: 'POST', body: JSON.stringify(body) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['proxies'] });
    },
  });
}

export function useUpdateUpstreamProxy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: { label?: string | null; proxy_url?: string } }) =>
      requestJson<{ id: string }>({ path: `/api/v1/proxies/${id}`, method: 'PATCH', body: JSON.stringify(body) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['proxies'] });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
    },
  });
}

export function useDeleteUpstreamProxy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      requestJson<{ id: string; deleted: boolean; unbound_providers: number }>({
        path: `/api/v1/proxies/${id}`,
        method: 'DELETE',
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['proxies'] });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
    },
  });
}

export function useProbeUpstreamProxy(id: string) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ['upstream-proxy-probe', id],
    retry: false,
    gcTime: 0,
    staleTime: 0,
    queryFn: async () => {
      const data = await requestJson<ProviderProxyProbe>({
        path: `/api/v1/proxies/${id}/probe`,
        method: 'POST',
      });
      void queryClient.invalidateQueries({ queryKey: ['proxies'] });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      return data;
    },
  });
}

export function useCreateProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      requestJson<{ id: string }>({ path: '/api/v1/providers', method: 'POST', body: JSON.stringify(body) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['proxies'] });
      void queryClient.invalidateQueries({ queryKey: ['me'] });
    },
  });
}

/**
 * OpenAI OAuth 的第一步：拿授权地址。
 *
 * PKCE 的 verifier 与 state 由服务端现生成、随响应回到这里——服务端不存流程表，
 * 也不该存：换币要的 verifier 只存在于发起这次授权的那只浏览器里。
 */
export function useStartOAuth() {
  return useMutation({
    mutationFn: () =>
      requestJson<{ authorize_url: string; verifier: string; state: string }>({
        path: '/api/v1/providers/oauth/start',
        method: 'POST',
      }),
  });
}

/** 第二步：把回调 URL 里的 code 换成一对令牌。它随后作为 provider_key 交给创建 / 编辑接口。 */
export function useExchangeOAuth() {
  return useMutation({
    mutationFn: (body: { code: string; verifier: string }) =>
      requestJson<{ provider_key: string; account_id: string }>({
        path: '/api/v1/providers/oauth/exchange',
        method: 'POST',
        body: JSON.stringify(body),
      }),
  });
}

/**
 * GitHub Copilot 的第一步：向 GitHub 要一个设备码。
 *
 * GitHub 的 OAuth 端点不给 CORS 头，浏览器自己打不了，所以这一步由服务端代打；
 * 服务端不存流程状态，`device_code` 随响应回到这里，下一次轮询再带回去。
 */
export function useStartCopilotDevice() {
  return useMutation({
    mutationFn: () =>
      requestJson<{
        device_code: string;
        user_code: string;
        verification_uri: string;
        interval: number;
        expires_in: number;
      }>({ path: '/api/v1/providers/copilot/device/start', method: 'POST' }),
  });
}

/** 一次轮询的答案：`ok` 才带凭据，其余三种（还在等 / 问太勤 / 过期或被拒）各说各的。 */
export type CopilotDevicePoll =
  | { state: 'ok'; provider_key: string; login: string | null }
  | { state: 'pending' }
  | { state: 'slow_down'; retry_after_seconds: number }
  | { state: 'expired' | 'denied'; message: string };

/** 第二步（反复执行）：问一次人点完了没有。 */
export function usePollCopilotDevice() {
  return useMutation({
    mutationFn: (body: { device_code: string }) =>
      requestJson<CopilotDevicePoll>({
        path: '/api/v1/providers/copilot/device/poll',
        method: 'POST',
        body: JSON.stringify(body),
      }),
  });
}

/** xAI Grok 订阅（SuperGrok / X Premium+）设备码第一步：向 auth.x.ai 申请设备码。 */
export function useStartXaiDevice() {
  return useMutation({
    mutationFn: () =>
      requestJson<{
        device_code: string;
        user_code: string;
        verification_uri: string;
        verification_uri_complete: string | null;
        interval: number;
        expires_in: number;
      }>({ path: '/api/v1/providers/xai/device/start', method: 'POST' }),
  });
}

export type XaiDevicePoll =
  | { state: 'ok'; provider_key: string; account_id: string | null; label: string | null }
  | { state: 'pending' }
  | { state: 'slow_down'; retry_after_seconds: number }
  | { state: 'expired' | 'denied'; message: string };

/** xAI 设备码第二步：轮询用户是否在浏览器里同意授权。 */
export function usePollXaiDevice() {
  return useMutation({
    mutationFn: (body: { device_code: string }) =>
      requestJson<XaiDevicePoll>({
        path: '/api/v1/providers/xai/device/poll',
        method: 'POST',
        body: JSON.stringify(body),
      }),
  });
}

export function useUpdateProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      requestJson<{ id: string }>({ path: `/api/v1/providers/${id}`, method: 'PATCH', body: JSON.stringify(body) }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['proxies'] });
      void queryClient.invalidateQueries({ queryKey: ['base-urls'] });
      void queryClient.invalidateQueries({ queryKey: ['me'] });
    },
  });
}

export function useSetEnabled() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      requestJson<{ id: string; enabled: number }>({
        path: `/api/v1/providers/${id}/enabled`,
        method: 'POST',
        body: JSON.stringify({ enabled }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['base-urls'] });
    },
  });
}

export function useResetProviderCooldown() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      requestJson<{ id: string; cleared: boolean }>({
        path: `/api/v1/providers/${id}/cooldown/reset`,
        method: 'POST',
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['model-catalog'] });
    },
  });
}

export function useRevokeProvider() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => requestJson<{ id: string; revoked: boolean }>({ path: `/api/v1/providers/${id}`, method: 'DELETE' }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['proxies'] });
      void queryClient.invalidateQueries({ queryKey: ['base-urls'] });
      void queryClient.invalidateQueries({ queryKey: ['me'] });
    },
  });
}

export function useFunds(enabled = true) {
  const { identity } = useIdentity();
  return useQuery({
    queryKey: ['funds', identity.address],
    enabled,
    retry: false,
    queryFn: () => requestJson<FundsOverview>({ path: '/api/v1/funds' }),
  });
}

export function useFundsReserve() {
  return useQuery({
    queryKey: ['funds-reserve'],
    retry: false,
    queryFn: () => publicJson<FundsReserve>('/api/v1/funds/reserve'),
  });
}

export function useSyncBaseDeposit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      requestJson<DepositSyncResponse>({
        path: '/api/v1/funds/sync',
        method: 'POST',
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['funds'] });
      void queryClient.invalidateQueries({ queryKey: ['funds-reserve'] });
      void queryClient.invalidateQueries({ queryKey: ['me'] });
      void queryClient.invalidateQueries({ queryKey: ['ledger'] });
    },
  });
}

export function useCctpQuote(
  rail: string,
  amountNanos: number | null,
  mode: WithdrawalMode,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['cctp-quote', rail, amountNanos, mode],
    enabled: enabled && rail !== 'base-usdc' && amountNanos !== null && amountNanos > 0,
    retry: false,
    staleTime: 15_000,
    queryFn: () =>
      publicJson<CctpWithdrawalQuote>(
        `/api/v1/funds/cctp-quote?rail=${encodeURIComponent(rail)}&amount_nanos=${amountNanos}&mode=${encodeURIComponent(mode)}`,
      ),
  });
}

export function useCreateWithdrawal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { rail?: string; recipient: string; amount_nanos: number; mode: WithdrawalMode }) =>
      requestJson<{ withdrawal: WithdrawalRecord; balance_nanos: number }>({
        path: '/api/v1/funds/withdraw',
        method: 'POST',
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['funds'] });
      void queryClient.invalidateQueries({ queryKey: ['funds-reserve'] });
      void queryClient.invalidateQueries({ queryKey: ['me'] });
      void queryClient.invalidateQueries({ queryKey: ['ledger'] });
    },
  });
}

export function useRefreshWithdrawal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      requestJson<{ withdrawal: WithdrawalRecord }>({
        path: `/api/v1/funds/withdrawals/${encodeURIComponent(id)}/refresh`,
        method: 'POST',
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['funds'] });
      void queryClient.invalidateQueries({ queryKey: ['funds-reserve'] });
    },
  });
}

export function useCreateGasWithdrawal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { recipient: string; amount_nanos: number; mode: WithdrawalMode }) =>
      requestJson<{ withdrawal: Record<string, unknown> }>({
        path: '/api/v1/funds/gas-withdraw',
        method: 'POST',
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['funds-reserve'] });
      void queryClient.invalidateQueries({ queryKey: ['funds'] });
    },
  });
}

/**
 * 一条上游的模型清单：`provider_models` 里有什么就回什么。
 *
 * 走签名、只读，不探测：上游只在人按下「拉取」时问一次，打开弹窗不该顺手打一次上游。
 */
export function useProviderModels(id: string | null) {
  return useQuery({
    queryKey: ['provider-models', id],
    enabled: id !== null,
    retry: false,
    queryFn: () => requestJson<ProviderModelList>({ path: `/api/v1/providers/${id}/models` }),
  });
}

/** 单个型号的公开上架 / 下架与倍率（`PATCH /api/v1/providers/:id/models/:model`）。 */
export function useSetProviderModelListing() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      id,
      model,
      isPublic,
      priceRateBps,
    }: {
      id: string;
      model: string;
      isPublic?: boolean;
      priceRateBps?: number;
    }) =>
      requestJson<{ id: string; model: string }>({
        path: `/api/v1/providers/${id}/models/${encodeURIComponent(model)}`,
        method: 'PATCH',
        body: JSON.stringify({
          ...(isPublic === undefined ? {} : { is_public: isPublic }),
          ...(priceRateBps === undefined ? {} : { price_rate_bps: priceRateBps }),
        }),
      }),
    onSuccess: (_data, variables) => invalidateModels(queryClient, variables.id),
  });
}

/** 清单变了，三份读法都可能变：上游行的计数、模型弹窗、模型总表与数据面清单。 */
function invalidateModels(queryClient: ReturnType<typeof useQueryClient>, id?: string) {
  if (id !== undefined) void queryClient.invalidateQueries({ queryKey: ['provider-models', id] });
  void queryClient.invalidateQueries({ queryKey: ['providers'] });
  void queryClient.invalidateQueries({ queryKey: ['model-catalog'] });
  void queryClient.invalidateQueries({ queryKey: ['public-market'] });
  void queryClient.invalidateQueries({ queryKey: ['models'] });
}

/** 手动加一行：清单就是 `provider_models`，加一个名字等于说「这条上游承认它」。 */
export function useAddProviderModel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, model }: { id: string; model: string }) =>
      requestJson<{ id: string; model: string }>({
        path: `/api/v1/providers/${id}/models`,
        method: 'POST',
        body: JSON.stringify({ model }),
      }),
    onSuccess: (_data, variables) => invalidateModels(queryClient, variables.id),
  });
}

/** 手动删一行。名字里可能有斜杠，所以整段编码后放在路径最后一段。 */
export function useDeleteProviderModel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, model }: { id: string; model: string }) =>
      requestJson<{ id: string; model: string; removed: boolean }>({
        path: `/api/v1/providers/${id}/models/${encodeURIComponent(model)}`,
        method: 'DELETE',
      }),
    onSuccess: (_data, variables) => invalidateModels(queryClient, variables.id),
  });
}

/**
 * 批量划掉勾中的名字（清单页上的「删除选中」）。只删点名的那些，别的行一个不动。
 *
 * 一次请求带一整批，而不是循环打单行删除：勾二十行就是二十次往返，中途断一次还会留下
 * 删了一半的清单。服务端把**真的删掉了哪些名字**回过来，页面上的提示才数得准。
 */
export function useRemoveProviderModels() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, models }: { id: string; models: string[] }) =>
      requestJson<{ id: string; models: string[]; count: number }>({
        path: `/api/v1/providers/${id}/models/remove`,
        method: 'POST',
        body: JSON.stringify({ models }),
      }),
    onSuccess: (_data, variables) => invalidateModels(queryClient, variables.id),
  });
}

/**
 * 问一次上游清单（「拉取」的第一步）。**只答不写**：不 invalidate 任何东西，因为这一趟
 * 一行库都没改。答案进的是弹窗里的勾选步骤，不是表。
 *
 * 不进缓存（`gcTime: 0`）：这是「此刻上游说了什么」，弹窗关掉就该忘掉；下次按下拉取
 * 重新问，不拿上回那份过期答复铺一张看起来一样的表。
 */
/**
 * 实时查一条上游的余额 / 额度（`GET /api/v1/providers/:id/balance`）。
 * 与 `useProbeProviderModels` 同口径：只在弹窗挂载时问一次、关掉就忘（`gcTime: 0`），
 * 不把上游实时余额缓存成陈旧快照。
 */
export function useProviderBalance(id: string) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ['provider-balance', id],
    retry: false,
    gcTime: 0,
    staleTime: 0,
    queryFn: async () => {
      const data = await requestJson<ProviderBalance>({ path: `/api/v1/providers/${id}/balance` });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      return data;
    },
  });
}

export function useProbeProviderModels(id: string) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ['provider-model-probe', id],
    retry: false,
    gcTime: 0,
    staleTime: 0,
    queryFn: async () => {
      const data = await requestJson<ProviderModelProbe>({
        path: `/api/v1/providers/${id}/models/probe`,
        method: 'POST',
      });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      return data;
    },
  });
}

/**
 * 实时检查一条已保存上游的代理状态（`POST /api/v1/providers/:id/proxy/probe`）。
 * 探测完毕自动刷新 `providers` 缓存，使列表上的代理徽章与熔断状态即时同步。
 */
export function useProbeProviderProxy(id: string) {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ['provider-proxy-probe', id],
    retry: false,
    gcTime: 0,
    staleTime: 0,
    queryFn: async () => {
      const data = await requestJson<ProviderProxyProbe>({
        path: `/api/v1/providers/${id}/proxy/probe`,
        method: 'POST',
      });
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      void queryClient.invalidateQueries({ queryKey: ['proxies'] });
      return data;
    },
  });
}

/** 保存前即时测试一条代理地址，或测试已保存的代理节点 / 上游代理连通性。 */
export function useTestProxy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      proxyId?: string;
      providerId?: string;
      proxyUrl?: string;
      baseUrl?: string;
      protocol?: string;
    }) => {
      if (input.proxyUrl && input.proxyUrl.trim() !== '') {
        return requestJson<ProviderProxyProbe>({
          path: '/api/v1/proxies/probe',
          method: 'POST',
          body: JSON.stringify({
            proxy_url: input.proxyUrl.trim(),
            ...(input.baseUrl?.trim() ? { base_url: input.baseUrl.trim() } : {}),
            ...(input.protocol ? { protocol: input.protocol } : {}),
          }),
        });
      }
      if (input.proxyId && input.proxyId.trim() !== '') {
        const data = await requestJson<ProviderProxyProbe>({
          path: `/api/v1/proxies/${input.proxyId.trim()}/probe`,
          method: 'POST',
          body: JSON.stringify({
            ...(input.baseUrl?.trim() ? { base_url: input.baseUrl.trim() } : {}),
            ...(input.protocol ? { protocol: input.protocol } : {}),
          }),
        });
        void queryClient.invalidateQueries({ queryKey: ['proxies'] });
        void queryClient.invalidateQueries({ queryKey: ['providers'] });
        return data;
      }
      if (input.providerId) {
        const data = await requestJson<ProviderProxyProbe>({
          path: `/api/v1/providers/${input.providerId}/proxy/probe`,
          method: 'POST',
        });
        void queryClient.invalidateQueries({ queryKey: ['providers'] });
        void queryClient.invalidateQueries({ queryKey: ['proxies'] });
        return data;
      }
      throw new Error('缺少代理地址或代理节点');
    },
  });
}

/**
 * 把勾中的型号补进清单（「拉取」的第二步）。只补缺失的行：已有的名字连模态带时刻
 * 原样留着，上游这次没勾的名字一个不删。
 */
export function useApplyProviderModels() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, models }: { id: string; models: ApplyModel[] }) =>
      requestJson<ProviderModelApply>({
        path: `/api/v1/providers/${id}/models/apply`,
        method: 'POST',
        body: JSON.stringify({ models }),
      }),
    onSuccess: (_data, variables) => invalidateModels(queryClient, variables.id),
  });
}


/* ── Analytics Engine 只读查询（全部支持 enabled 懒加载） ───────────────────── */

export function useAnalyticsUsageSeries(
  enabled: boolean,
  window: AnalyticsWindow,
  filter?: { model?: string; consumerId?: string; providerId?: string },
) {
  const qs = new URLSearchParams({ window });
  if (filter?.model) qs.set('model', filter.model);
  if (filter?.consumerId) qs.set('consumer_id', filter.consumerId);
  if (filter?.providerId) qs.set('provider_id', filter.providerId);
  return useQuery({
    queryKey: ['analytics-usage-series', window, filter?.model ?? '', filter?.consumerId ?? '', filter?.providerId ?? ''],
    enabled,
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      requestJson<UsageSeriesResponse>({ path: `/api/v1/analytics/usage/series?${qs.toString()}`, signal }),
  });
}

export function useAnalyticsUsageBreakdown(
  enabled: boolean,
  window: AnalyticsWindow,
  by: BreakdownDimension,
) {
  return useQuery({
    queryKey: ['analytics-usage-breakdown', window, by],
    enabled,
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      requestJson<UsageBreakdownResponse>({
        path: `/api/v1/analytics/usage/breakdown?window=${window}&by=${by}`,
        signal,
      }),
  });
}

export function useAnalyticsUsageStability(enabled: boolean, window: AnalyticsWindow) {
  return useQuery({
    queryKey: ['analytics-usage-stability', window],
    enabled,
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      requestJson<UsageStabilityResponse>({ path: `/api/v1/analytics/usage/stability?window=${window}`, signal }),
  });
}

export function useAnalyticsUsageEfficiency(enabled: boolean, window: AnalyticsWindow) {
  return useQuery({
    queryKey: ['analytics-usage-efficiency', window],
    enabled,
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      requestJson<UsageEfficiencyResponse>({ path: `/api/v1/analytics/usage/efficiency?window=${window}`, signal }),
  });
}

export function useAnalyticsEarnings(enabled: boolean, window: AnalyticsWindow) {
  return useQuery({
    queryKey: ['analytics-earnings', window],
    enabled,
    staleTime: 60_000,
    queryFn: ({ signal }) =>
      requestJson<EarningsAnalyticsResponse>({ path: `/api/v1/analytics/earnings?window=${window}`, signal }),
  });
}

export function usePublicHostsAnalytics(enabled: boolean, window: PublicAnalyticsWindow) {
  return useQuery({
    queryKey: ['analytics-public-hosts', window],
    enabled,
    staleTime: 180_000,
    queryFn: ({ signal }) =>
      publicJson<PublicHostsAnalyticsResponse>(`/api/v1/analytics/public/hosts?window=${window}`, signal),
  });
}

export function usePublicTrafficAnalytics(enabled: boolean, window: AnalyticsWindow) {
  return useQuery({
    queryKey: ['analytics-public-traffic', window],
    enabled,
    staleTime: 180_000,
    queryFn: ({ signal }) =>
      publicJson<PublicTrafficAnalyticsResponse>(`/api/v1/analytics/public/traffic?window=${window}`, signal),
  });
}

export function usePublicMarketAnalytics(enabled: boolean, window: PublicAnalyticsWindow) {
  return useQuery({
    queryKey: ['analytics-public-market', window],
    enabled,
    staleTime: 180_000,
    queryFn: ({ signal }) =>
      publicJson<PublicMarketAnalyticsResponse>(`/api/v1/analytics/public/market?window=${window}`, signal),
  });
}

export function usePublicModelAnalytics(
  enabled: boolean,
  model: string | null,
  window: PublicAnalyticsWindow,
) {
  return useQuery({
    queryKey: ['analytics-public-model', model ?? '', window],
    enabled: enabled && Boolean(model),
    staleTime: 180_000,
    queryFn: ({ signal }) =>
      publicJson<PublicModelAnalyticsResponse>(
        `/api/v1/analytics/public/model?model=${encodeURIComponent(model ?? '')}&window=${window}`,
        signal,
      ),
  });
}

export { PER_PAGE };

/**
 * 这个合成型号此刻可用的音色：`GET /v1/audio/voices?model=…`（转发面，消费者 Token）。
 *
 * 型号一变就重问一次——音色是「这条型号在上游上有哪些声音」的事实：Qwen 与 OpenAI 回的是
 * 写死在方言里的表，ElevenLabs 回的是它账号档位下真能用的那批 voice_id（免费档用不了的
 * library voice 不会出现）。语音合成页的第二个选择器就照它变。
 */
export function useAudioVoices(enabled: boolean, model: string, providerId = '') {
  const { identity } = useIdentity();
  const pinned = providerId.trim();
  return useQuery({
    queryKey: ['audio-voices', identity.address, model, pinned],
    enabled: enabled && model !== '',
    retry: false,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const response = await consumerResponse({
        address: identity.address,
        path: `/v1/audio/voices?model=${encodeURIComponent(model)}`,
        method: 'GET',
        headers: pinnedProviderHeaders(pinned),
      });
      if (!response.ok) throw await consumerError(response);
      const payload = (await response.json()) as { data?: AudioVoice[] };
      return payload.data ?? [];
    },
  });
}

/** 全站公开缓存的模型指纹探针结果（匿名可读，可选按模型过滤）。 */
export function usePublicFingerprints(model?: string, enabled = true) {
  const trimmed = (model ?? "").trim();
  const path = trimmed
    ? `/api/v1/fingerprints?model=${encodeURIComponent(trimmed)}`
    : "/api/v1/fingerprints";
  return useQuery({
    queryKey: ["fingerprints", trimmed || "__all__"],
    enabled,
    retry: false,
    staleTime: 30_000,
    queryFn: () => publicJson<PublicFingerprintsResponse>(path),
  });
}

/** 触发一次真实模型指纹探针：费用记在发起者账上，公开卖单结果自动刷新全站缓存。 */
export function useRunFingerprint() {
  const { identity } = useIdentity();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: { model: string; provider_id: string }): Promise<RunFingerprintResponse> => {
      const response = await consumerResponse({
        address: identity.address,
        path: "/v1/fingerprints/run",
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!response.ok) {
        throw await consumerError(response);
      }
      return (await response.json()) as RunFingerprintResponse;
    },
    onSuccess: (data) => {
      if (data.cached) {
        void qc.invalidateQueries({ queryKey: ["fingerprints"] });
      }
      void qc.invalidateQueries({ queryKey: ["me"] });
    },
  });
}
