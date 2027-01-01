/**
 * 这次请求真正要发出去的那把「密钥」。
 *
 * 绝大多数协议里它就是库里那条密文解出来的明文。OpenAI OAuth 协议不一样：解出来的是一对
 * 令牌，access_token 会过期，用之前得先拿 refresh_token 换一枚新的。
 *
 * 换新**有副作用**——上游会轮换 refresh_token，换了不发生效，旧的那枚就作废了。所以换完
 * 必须写回库：不写回，下一次就拿着一枚已经死掉的令牌去换，整条上游从此只剩「重新连接」
 * 一条路。
 *
 * ASSUMPTION: 换新成功即视为可用，不等下一次请求回证。
 * 如果两个并发请求同时换新：上游只认后一枚 refresh_token，谁后写库谁生效。落败的那次手里
 * 的 access_token 已经作废，会收到一次上游 401——不是静默错误，客户端重试就会用上库里那一枚。
 */
import type { Env } from './env';
import { protocolFor, type Protocol } from './protocols';
import { openaiCredentialOf, openaiCredentialText, openaiNeedsRefresh, openaiRefresh } from './oauth';
import { xaiOAuthCredentialOf, xaiOAuthCredentialText, xaiOAuthNeedsRefresh, xaiOAuthRefresh } from './xai-oauth';
import { copilotCredentialOf, copilotCredentialText, copilotMint, copilotNeedsMint } from './copilot';
import { sealProviderKey, unsealProviderKey } from './seal';
import { updateProviderSealedKey } from './store';

/** 换新的提前量：离过期不到两分钟就换，别让一枚正在路上的令牌变成一次上游 401。 */
export const CREDENTIAL_REFRESH_MARGIN_SECONDS = 120;

export type CredentialTarget = {
  id: string;
  protocol: Protocol;
  sealed_key: string;
};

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
  const sealed = await unsealProviderKey({ env, address, providerId: provider.id, sealed: provider.sealed_key });
  // 只有两种协议解出来的不是「一把能直接用的密钥」：Copilot 要先换一枚短命令牌，
  // OpenAI OAuth 要先换新一对令牌。其余协议密钥就是密钥，一个字节都不碰。
  if (protocolFor(provider.protocol).copilot === true) {
    return copilotBearer({ env, address, provider, sealed });
  }
  if (protocolFor(provider.protocol).oauth !== true) return sealed;

  if (provider.protocol === 'xai-oauth') {
    const parsed = xaiOAuthCredentialOf(sealed);
    if (!parsed.ok) throw new Error(`这条上游的 xAI OAuth 凭据读不出来：${parsed.message}`);
    if (!xaiOAuthNeedsRefresh(parsed.credential, CREDENTIAL_REFRESH_MARGIN_SECONDS)) return sealed;

    const refreshed = xaiOAuthCredentialText(await xaiOAuthRefresh(parsed.credential));
    await updateProviderSealedKey(env, {
      providerId: provider.id,
      sealed: await sealProviderKey({ env, address, providerId: provider.id, providerKey: refreshed }),
    });
    return refreshed;
  }

  const parsed = openaiCredentialOf(sealed);
  if (!parsed.ok) throw new Error(`这条上游的 OAuth 凭据读不出来：${parsed.message}`);
  if (!openaiNeedsRefresh(parsed.credential, CREDENTIAL_REFRESH_MARGIN_SECONDS)) return sealed;

  const refreshed = openaiCredentialText(await openaiRefresh(parsed.credential));
  await updateProviderSealedKey(env, {
    providerId: provider.id,
    sealed: await sealProviderKey({ env, address, providerId: provider.id, providerKey: refreshed }),
  });
  return refreshed;
}

/**
 * Copilot：拿长效 GitHub token 换一枚短命 Copilot 令牌，连同过期时刻一起写回库。
 *
 * 与 OAuth 的换新同一个落点、同一条理由：不写回，每个请求都要多打一次 GitHub，速率配额会被
 * 翻页一样地耗光。副作用的方向却相反——OpenAI 换新会让旧 `refresh_token` 作废（并发换新有
 * 输赢，输的那次手里那枚已经死了），Copilot 换出来的每一枚都同时有效，并发写库只是重复劳动。
 *
 * 换不动就直接抛：调用方（转发层 / 清单探针）把原话交给客户端，比一次 upstream 401 好查。
 */
async function copilotBearer({
  env,
  address,
  provider,
  sealed,
}: {
  env: Env;
  address: string;
  provider: CredentialTarget;
  sealed: string;
}): Promise<string> {
  const parsed = copilotCredentialOf(sealed);
  if (!parsed.ok) throw new Error(`这条上游的 Copilot 凭据读不出来：${parsed.message}`);
  if (!copilotNeedsMint(parsed.credential, CREDENTIAL_REFRESH_MARGIN_SECONDS)) return sealed;

  const minted = copilotCredentialText(await copilotMint(parsed.credential.github_token));
  await updateProviderSealedKey(env, {
    providerId: provider.id,
    sealed: await sealProviderKey({ env, address, providerId: provider.id, providerKey: minted }),
  });
  return minted;
}
