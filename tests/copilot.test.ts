import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  copilotCredentialOf,
  copilotCredentialText,
  copilotHeaders,
  copilotMint,
  copilotNeedsMint,
} from '../src/copilot';
import { nowSeconds } from '../src/ids';

const GITHUB_TOKEN = 'gho_abcdefghijklmnopqrstuvwxyz0123456789';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Copilot 凭据', () => {
  it('用户直接贴的那枚 GitHub token 就是一份凭据，还没有换过令牌', () => {
    const parsed = copilotCredentialOf(` ${GITHUB_TOKEN} `);
    expect(parsed).toEqual({ ok: true, credential: { github_token: GITHUB_TOKEN } });
  });

  it('库里的整份凭据读得回两枚令牌与过期时刻', () => {
    const text = JSON.stringify({ github_token: GITHUB_TOKEN, access_token: 'tid=x;exp=1', expires_at: 1_900_000_000 });
    const parsed = copilotCredentialOf(text);
    expect(parsed).toEqual({
      ok: true,
      credential: { github_token: GITHUB_TOKEN, access_token: 'tid=x;exp=1', expires_at: 1_900_000_000 },
    });
  });

  it('贴错的东西在写入口就被挡住，而不是变成一次上游 401', () => {
    expect(copilotCredentialOf('sk-not-a-github-token').ok).toBe(false);
    // 短暂的 Copilot 令牌不该被当成凭据存进来：半个钟头后它就静默失效。
    expect(copilotCredentialOf('tid=abc;exp=1;sku=individual').ok).toBe(false);
    expect(copilotCredentialOf('{"github_token":""}').ok).toBe(false);
    expect(copilotCredentialOf('{"github_token":"nope"}').ok).toBe(false);
    expect(copilotCredentialOf('{ 不是 JSON').ok).toBe(false);
  });

  it('换了令牌却没带过期时刻时，那份令牌就不留——不知道还能活多久的令牌等于没有', () => {
    const parsed = copilotCredentialOf(JSON.stringify({ github_token: GITHUB_TOKEN, access_token: 'tid=x' }));
    expect(parsed).toEqual({ ok: true, credential: { github_token: GITHUB_TOKEN } });
  });

  it('存回去的文本：长效 token 永远在，换出来的那枚有就一起存', () => {
    expect(JSON.parse(copilotCredentialText({ github_token: GITHUB_TOKEN }))).toEqual({ github_token: GITHUB_TOKEN });
    expect(
      JSON.parse(copilotCredentialText({ github_token: GITHUB_TOKEN, access_token: 'tid=x', expires_at: 42 })),
    ).toEqual({ github_token: GITHUB_TOKEN, access_token: 'tid=x', expires_at: 42 });
  });
});

describe('Copilot 换令牌的时机', () => {
  const now = nowSeconds();

  it('还没换过就该换；留足提前量', () => {
    expect(copilotNeedsMint({ github_token: GITHUB_TOKEN }, 120)).toBe(true);
    expect(copilotNeedsMint({ github_token: GITHUB_TOKEN, access_token: 't', expires_at: now + 60 }, 120)).toBe(true);
    expect(copilotNeedsMint({ github_token: GITHUB_TOKEN, access_token: 't', expires_at: now + 3600 }, 120)).toBe(false);
  });
});

describe('Copilot 请求头', () => {
  const credentialText = JSON.stringify({
    github_token: GITHUB_TOKEN,
    access_token: 'tid=abc;exp=1;sku=individual',
    expires_at: nowSeconds() + 3600,
  });

  it('Bearer 是换出来的那枚短命令牌，外加客户端身份与 CAPI 版本', () => {
    expect(copilotHeaders(credentialText)).toEqual({
      Authorization: 'Bearer tid=abc;exp=1;sku=individual',
      'Copilot-Integration-Id': 'vscode-chat',
      'Editor-Version': 'vscode/1.107.0',
      'Editor-Plugin-Version': 'copilot-chat/0.35.0',
      'User-Agent': 'GitHubCopilotChat/0.35.0',
      'X-GitHub-Api-Version': '2024-12-15',
    });
  });

  it('还没换过令牌时抛错——不静默拿 GitHub token 去敲推理端点', () => {
    expect(() => copilotHeaders(GITHUB_TOKEN)).toThrow('还没有 Copilot 令牌');
  });

  it('凭据读不出来时抛错，说的是凭据的毛病', () => {
    expect(() => copilotHeaders('garbage')).toThrow('凭据必须是 GitHub 令牌');
  });
});

describe('Copilot 换令牌', () => {
  it('拿 GitHub token 换一枚短命令牌，并把过期时刻一起存下来', async () => {
    const expiresAt = nowSeconds() + 1800;
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ token: 'tid=abc;exp=1', expires_at: expiresAt, refresh_in: 1500 }), {
        status: 200,
      });
    });

    const minted = await copilotMint(GITHUB_TOKEN);
    expect(minted).toEqual({ github_token: GITHUB_TOKEN, access_token: 'tid=abc;exp=1', expires_at: expiresAt });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.github.com/copilot_internal/v2/token');
    expect(calls[0].init.method).toBe('GET');
    // 换令牌用的是 GitHub 的老写法 `token <…>`，不是 Bearer。
    expect(calls[0].init.headers).toMatchObject({
      Authorization: `token ${GITHUB_TOKEN}`,
      'Copilot-Integration-Id': 'vscode-chat',
    });
  });

  it('上游只说过期时刻是 ISO 串时也认；只有 refresh_in 时按它换算', async () => {
    const iso = new Date((nowSeconds() + 1800) * 1000).toISOString();
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ token: 'tid=a', expires_at: iso }), { status: 200 }));
    expect((await copilotMint(GITHUB_TOKEN)).expires_at).toBe(Math.floor(Date.parse(iso) / 1000));

    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ token: 'tid=a', refresh_in: 1500 }), { status: 200 }));
    const minted = await copilotMint(GITHUB_TOKEN);
    expect(minted.expires_at).toBeGreaterThanOrEqual(nowSeconds() + 1500);
    expect(minted.expires_at).toBeLessThanOrEqual(nowSeconds() + 1505);
  });

  it('上游拒了就把原话交回去——那才是能不能用的唯一答案', async () => {
    vi.stubGlobal(
      'fetch',
      async () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 }),
    );
    await expect(copilotMint('gho_dead')).rejects.toThrow('GitHub 的 Copilot 令牌端点回 401');
  });

  it('回了 200 却没有 token，也算失败', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ expires_at: 1 }), { status: 200 }));
    await expect(copilotMint(GITHUB_TOKEN)).rejects.toThrow('没有回 token');
  });
});
