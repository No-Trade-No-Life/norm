/**
 * 这次请求真正要发出去的那把「密钥」。
 *
 * 绝大多数协议里它就是库里那条密文解出来的明文。OAuth（OpenAI / xAI）与 Copilot 协议不一样：
 * 解出来的是一对令牌，access_token 会过期，也可能在 `exp` 之前被上游服务端提前作废。
 *
 * 换新**有副作用**——OpenAI / xAI 会轮换 `refresh_token`，换了不写回库，旧的那枚就作废了。
 * 为防并发双刷互相覆盖或误判死号，采用两层保护：
 *   1. 写库走 CAS（`WHERE id = ? AND sealed_key = ?`），后写者不覆盖先写者的新令牌；
 *   2. 换新若被授权端点拒掉（例如并发竞争导致 `refresh_token_reused`），先按主键回读一次 D1：
 *      若库里密文已被另一条并发请求更新，直接复用新令牌；只有库里密文未变且仍被授权端点明确拒绝
 *      （400/401/403）时，才确证为不可自愈死号，交由调用方触发持续熔断。
 */
import type { Env } from './env';
import { protocolFor, type Protocol } from './protocols';
import { openaiCredentialOf, openaiCredentialText, openaiNeedsRefresh, openaiRefresh } from './oauth';
import { xaiOAuthCredentialOf, xaiOAuthCredentialText, xaiOAuthNeedsRefresh, xaiOAuthRefresh } from './xai-oauth';
import { copilotCredentialOf, copilotCredentialText, copilotMint, copilotNeedsMint } from './copilot';
import { CredentialMalformedError, isPermanentCredentialError } from './oauth-errors';
import { sealProviderKey, unsealProviderKey } from './seal';
import { getProviderSealedKey, updateProviderSealedKey } from './store';

export { isPermanentCredentialError } from './oauth-errors';

/** 换新的提前量：离过期不到两分钟就换，别让一枚正在路上的令牌变成一次上游 401。 */
export const CREDENTIAL_REFRESH_MARGIN_SECONDS = 120;

export type CredentialTarget = {
  id: string;
  protocol: Protocol;
  sealed_key: string;
};

export type RefreshResult = {
  key: string;
  sealedKey: string;
  wroteDb: boolean;
};

/** 这条协议的凭据是否支持自动刷新 / 重签短命令牌（收到上游 401 时可先自愈一次）。 */
export function isRefreshableProtocol(protocol: Protocol): boolean {
  const profile = protocolFor(protocol);
  return profile.oauth === true || profile.copilot === true;
}

export async function providerCredential({
  env,
  address,
  provider,
}: {
  env: Env;
  /** 持有者的地址（不是调用方的）：公共池里那条属于站点。 */
  address: string;
  provider: CredentialTarget;
}): Promise<string> {
  if (protocolFor(provider.protocol).keyless === true) return '';
  const plain = await unsealProviderKey({ env, address, providerId: provider.id, sealed: provider.sealed_key });
  if (!isRefreshableProtocol(provider.protocol)) return plain;
  if (!needsRefresh(provider.protocol, plain)) return plain;

  const refreshed = await performRefreshWithCas({ env, address, provider, currentPlain: plain });
  return refreshed.key;
}

/**
 * 转发层收到上游 HTTP 401 时的被动刷新自愈入口：
 *   1. 先回读 D1 密文：若另一条并发请求已经刷出新令牌，直接复用，不重复触发 refresh 轮换；
 *   2. 否则强制向授权端点刷新一次并 CAS 写回 D1；
 *   3. 若刷新报错，再回读 D1 兜底一次并发竞争；确认库内未变才把真实错误抛给转发层判定持续熔断。
 */
export async function refreshProviderCredentialOn401({
  env,
  address,
  provider,
}: {
  env: Env;
  address: string;
  provider: CredentialTarget;
}): Promise<RefreshResult> {
  const latestSealed = await getProviderSealedKey(env, provider.id);
  if (latestSealed !== null && latestSealed !== provider.sealed_key) {
    const latestPlain = await unsealProviderKey({ env, address, providerId: provider.id, sealed: latestSealed });
    provider.sealed_key = latestSealed;
    if (!needsRefresh(provider.protocol, latestPlain)) {
      return { key: latestPlain, sealedKey: latestSealed, wroteDb: false };
    }
    return performRefreshWithCas({ env, address, provider, currentPlain: latestPlain });
  }

  const currentPlain = await unsealProviderKey({ env, address, providerId: provider.id, sealed: provider.sealed_key });
  return performRefreshWithCas({ env, address, provider, currentPlain });
}

function needsRefresh(protocol: Protocol, plain: string): boolean {
  if (protocolFor(protocol).copilot === true) {
    const parsed = copilotCredentialOf(plain);
    if (!parsed.ok) throw new CredentialMalformedError(`这条上游的 Copilot 凭据读不出来：${parsed.message}`);
    return copilotNeedsMint(parsed.credential, CREDENTIAL_REFRESH_MARGIN_SECONDS);
  }
  if (protocol === 'xai-oauth') {
    const parsed = xaiOAuthCredentialOf(plain);
    if (!parsed.ok) throw new CredentialMalformedError(`这条上游的 xAI OAuth 凭据读不出来：${parsed.message}`);
    return xaiOAuthNeedsRefresh(parsed.credential, CREDENTIAL_REFRESH_MARGIN_SECONDS);
  }
  const parsed = openaiCredentialOf(plain);
  if (!parsed.ok) throw new CredentialMalformedError(`这条上游的 OAuth 凭据读不出来：${parsed.message}`);
  return openaiNeedsRefresh(parsed.credential, CREDENTIAL_REFRESH_MARGIN_SECONDS);
}

async function fetchRefreshedPlain(protocol: Protocol, plain: string): Promise<string> {
  if (protocolFor(protocol).copilot === true) {
    const parsed = copilotCredentialOf(plain);
    if (!parsed.ok) throw new CredentialMalformedError(`这条上游的 Copilot 凭据读不出来：${parsed.message}`);
    return copilotCredentialText(await copilotMint(parsed.credential.github_token));
  }
  if (protocol === 'xai-oauth') {
    const parsed = xaiOAuthCredentialOf(plain);
    if (!parsed.ok) throw new CredentialMalformedError(`这条上游的 xAI OAuth 凭据读不出来：${parsed.message}`);
    return xaiOAuthCredentialText(await xaiOAuthRefresh(parsed.credential));
  }
  const parsed = openaiCredentialOf(plain);
  if (!parsed.ok) throw new CredentialMalformedError(`这条上游的 OAuth 凭据读不出来：${parsed.message}`);
  return openaiCredentialText(await openaiRefresh(parsed.credential));
}

async function performRefreshWithCas({
  env,
  address,
  provider,
  currentPlain,
}: {
  env: Env;
  address: string;
  provider: CredentialTarget;
  currentPlain: string;
}): Promise<RefreshResult> {
  const expectedSealed = provider.sealed_key;
  let refreshedPlain: string;
  try {
    refreshedPlain = await fetchRefreshedPlain(provider.protocol, currentPlain);
  } catch (error) {
    // 若并发请求刚好在我们之前完成了 refresh_token 轮换并写回库，授权端点会对落败方回
    // 400/401（refresh_token_reused）。回读一次 D1：密文已更新就复用新令牌，绝不误判死号。
    if (isPermanentCredentialError(error)) {
      const latestSealed = await getProviderSealedKey(env, provider.id);
      if (latestSealed !== null && latestSealed !== expectedSealed) {
        const latestPlain = await unsealProviderKey({ env, address, providerId: provider.id, sealed: latestSealed });
        provider.sealed_key = latestSealed;
        return { key: latestPlain, sealedKey: latestSealed, wroteDb: false };
      }
    }
    throw error;
  }

  const nextSealed = await sealProviderKey({ env, address, providerId: provider.id, providerKey: refreshedPlain });
  const wroteDb = await updateProviderSealedKey(env, {
    providerId: provider.id,
    sealed: nextSealed,
    expectedSealed,
  });
  if (wroteDb) {
    provider.sealed_key = nextSealed;
    return { key: refreshedPlain, sealedKey: nextSealed, wroteDb: true };
  }

  // CAS 未命中说明并发请求抢先写回了另一枚最新凭据：回读并用库里生效的那一枚。
  const latestSealed = await getProviderSealedKey(env, provider.id);
  if (latestSealed !== null && latestSealed !== expectedSealed) {
    const latestPlain = await unsealProviderKey({ env, address, providerId: provider.id, sealed: latestSealed });
    provider.sealed_key = latestSealed;
    return { key: latestPlain, sealedKey: latestSealed, wroteDb: false };
  }
  provider.sealed_key = nextSealed;
  return { key: refreshedPlain, sealedKey: nextSealed, wroteDb: false };
}
