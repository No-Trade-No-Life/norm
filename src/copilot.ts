/**
 * GitHub Copilot：把一份 Copilot 订阅当成一条上游。
 *
 * 这条协议跟别处最大的不同是「密钥」是两层，不是一把：
 *
 *   github_token  长效的那一枚，来自 GitHub 授权（`gho_` / `ghu_` / `ghp_` / `github_pat_…`）。
 *                 它**不该被发到推理端点上去**——`api.githubcopilot.com` 不认它。
 *   access_token  短命的 Copilot 令牌（约 30 分钟），形状是 `tid=…;exp=…;sku=…`，
 *                 由上面那枚在 `GET https://api.github.com/copilot_internal/v2/token` 换出来，
 *                 原样当 Bearer 用。
 *
 * 所以库里存的是 `{github_token, access_token?, expires_at?}`：前者是用户交进来的那枚，
 * 后者是换出来的那一枚与它的过期时刻（unix 秒）。换出来的令牌写回库——不写回，每个请求
 * 都要多打一次 GitHub，翻页一样地把速率配额耗光。
 *
 * 与 `oauth.ts` 的区别只有一条，但很关键：OpenAI 的 `refresh_token` 会**轮换**，换过一次
 * 旧的就作废，所以那边并发换新有输赢；Copilot 这枚 GitHub token 不轮换，换出来的短命令牌
 * 也不是一次性的——两个并发请求各换一枚，两枚同时有效，谁后写库谁生效，没有「旧令牌被自
 * 己挤死」的坑。
 *
 * 基址钉死为 `https://api.githubcopilot.com`。换令牌的应答里可能带 `endpoints.api`
 * （部分账户是 `api.individual.githubcopilot.com`），这里**故意不用**：一个只活在令牌里的
 * 主机名会绕开 base_url 的钉死与买家的信任主机白名单，让「打给谁」变成上游单方面说了算。
 * 地址是协议的常量，出口由 `proxy_url` 决定——与 `openai-oauth` 同一条纪律。
 */
import { nowSeconds } from './ids';

/**
 * 换令牌的端点。它是 Copilot 客户端与服务端之间的集成边界，不在 GitHub 公开 REST 文档里，
 * 但每一家开源 Copilot 客户端都打这一条（地址多年未变），也是唯一能拿到推理用 Bearer 的地方。
 */
const TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token';

/**
 * 客户端身份四件套。Copilot 网关按这几个头认「你是哪一族客户端」，名单在服务端，缺一个
 * 就是一句不好查的 4xx（`missing required Copilot-Integration-Id header`）。声明的是一族
 * 真实存在的客户端，不是伪造版本号：版本抬门槛时跟着抬。
 */
const INTEGRATION_ID = 'vscode-chat';
const EDITOR_VERSION = 'vscode/1.107.0';
const EDITOR_PLUGIN_VERSION = 'copilot-chat/0.35.0';
const USER_AGENT = 'GitHubCopilotChat/0.35.0';

/**
 * CAPI 的版本头。带不带它，`/models` 回的是两张表：不带只有一撮老模型，带上才有后来那些
 * （opencode#32627 的实测：20 条 → 30 条）。清单决定选址，所以它对这条上游是必需头；
 * 对话端点收下它也不会因此改变行为，于是两个端点共用一份头。
 */
const API_VERSION = '2024-12-15';

/**
 * GitHub 令牌的已知前缀。认不出前缀就不收：贴错的那一枚应当在写入口变成一句 400，
 * 而不是等到第一次调用才以上游 401 出现。
 */
const GITHUB_TOKEN_PREFIXES = ['gho_', 'ghu_', 'ghs_', 'ghp_', 'ghr_', 'github_pat_'];

/** 一条 Copilot 凭据：长效的 GitHub token + 换出来的那枚短命令牌（还没换过就没有）。 */
export type CopilotCredential = {
  github_token: string;
  access_token?: string;
  expires_at?: number;
};

/** 解析结果。写入口（新建 / 编辑上游）与转发前各用一次。 */
export type CopilotParse = { ok: true; credential: CopilotCredential } | { ok: false; message: string };

/**
 * 把一份凭据读成两枚令牌。
 *
 * 收两种写法，因为两种都真实存在于用户手上：
 *   1. 用户直接贴的那枚 GitHub token（`gho_…` / `github_pat_…`）——新建上游时的正常形状；
 *   2. 库里的整份 `{github_token, access_token, expires_at}`——换过令牌之后的样子。
 *
 * 不收预换好的 `tid=…` 裸 Copilot 令牌：它半个钟头就死，存进库只会让这条上游在半小时后
 * 静默失效，而那种「昨天还好好的」最难查。
 */
export function copilotCredentialOf(providerKey: string): CopilotParse {
  const text = providerKey.trim();
  if (text.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, message: '凭据看起来是 JSON，但读不出来：{"github_token":"…"}' };
    }
    const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    const githubToken = typeof record.github_token === 'string' ? record.github_token.trim() : '';
    if (!githubToken) return { ok: false, message: '凭据里缺 github_token' };
    if (!hasGithubPrefix(githubToken)) {
      return { ok: false, message: 'github_token 不像一枚 GitHub 令牌（gho_ / ghu_ / ghp_ / github_pat_ 开头）' };
    }
    const accessToken = typeof record.access_token === 'string' ? record.access_token.trim() : '';
    const expiresAt = typeof record.expires_at === 'number' && Number.isFinite(record.expires_at)
      ? record.expires_at
      : undefined;
    return {
      ok: true,
      credential: {
        github_token: githubToken,
        // 两枚是一对：只有 access_token 没有过期时刻就没法判断它还能不能用，那还不如不留。
        ...(accessToken && expiresAt !== undefined ? { access_token: accessToken, expires_at: expiresAt } : {}),
      },
    };
  }
  if (!hasGithubPrefix(text)) {
    return {
      ok: false,
      message: '凭据必须是 GitHub 令牌（gho_ / ghu_ / ghp_ / ghs_ / ghr_ / github_pat_ 开头），或 {"github_token":"…"}',
    };
  }
  return { ok: true, credential: { github_token: text } };
}

/** 存回库里的那份文本：长效 token 永远在，换出来的那枚有就一起存。 */
export function copilotCredentialText(credential: CopilotCredential): string {
  const { github_token: githubToken, access_token: accessToken, expires_at: expiresAt } = credential;
  return accessToken !== undefined && expiresAt !== undefined
    ? JSON.stringify({ github_token: githubToken, access_token: accessToken, expires_at: expiresAt })
    : JSON.stringify({ github_token: githubToken });
}

/**
 * 该不该换一枚新的。
 *
 * 留 `margin` 秒余量：一枚正好在路上的令牌比死掉的更难查——它会在上游那侧过期，而账本上
 * 只留下一次 401。上游没说过期时刻时按「该换」处理：宁可多打一次 GitHub，也不拿一枚不知道
 * 还能活多久的令牌去敲门。
 */
export function copilotNeedsMint(credential: CopilotCredential, marginSeconds: number): boolean {
  if (credential.access_token === undefined || credential.expires_at === undefined) return true;
  return credential.expires_at - marginSeconds <= nowSeconds();
}

/**
 * 换一枚短命 Copilot 令牌。
 *
 * 鉴权用 GitHub 的老写法 `Authorization: token <github-token>`（REST 也认 `Bearer`，但这条
 * 端点是第一方客户端在打的，跟着它们写）。身份四件套一起带上：网关对这条端点也认客户端。
 */
export async function copilotMint(githubToken: string): Promise<CopilotCredential> {
  const response = await fetch(TOKEN_URL, {
    method: 'GET',
    headers: { Authorization: `token ${githubToken}`, Accept: 'application/json', ...clientHeaders() },
  });
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`GitHub 的 Copilot 令牌端点回 ${response.status}${detail ? `：${detail}` : ''}`);
  }
  const json = (await response.json()) as Record<string, unknown>;
  const token = typeof json.token === 'string' ? json.token.trim() : '';
  if (!token) throw new Error('GitHub 的 Copilot 令牌端点没有回 token');
  const expiresAt = expiryOf(json);
  return {
    github_token: githubToken,
    access_token: token,
    ...(expiresAt === null ? {} : { expires_at: expiresAt }),
  };
}

/**
 * 上游请求头：短命令牌当 Bearer，再叠客户端身份与 CAPI 版本。
 *
 * 凭据读不出来、或者还没换过令牌时直接抛——不静默发一个缺头 / 缺令牌的请求。
 */
export function copilotHeaders(credentialText: string): Record<string, string> {
  const parsed = copilotCredentialOf(credentialText);
  if (!parsed.ok) throw new Error(parsed.message);
  const token = parsed.credential.access_token;
  if (token === undefined) {
    throw new Error('这条上游还没有 Copilot 令牌：凭据里只有 GitHub token，换一枚发生在 src/credentials.ts');
  }
  return {
    Authorization: `Bearer ${token}`,
    ...clientHeaders(),
    'X-GitHub-Api-Version': API_VERSION,
  };
}

/** 客户端身份四件套（不含鉴权、不含 CAPI 版本）：换令牌与推理共用。 */
function clientHeaders(): Record<string, string> {
  return {
    'Copilot-Integration-Id': INTEGRATION_ID,
    'Editor-Version': EDITOR_VERSION,
    'Editor-Plugin-Version': EDITOR_PLUGIN_VERSION,
    'User-Agent': USER_AGENT,
  };
}

/**
 * 令牌的过期时刻（unix 秒）；读不出来就是 null——「不知道」不是「永远有效」。
 *
 * 上游按客户端版本给两种写法：unix 秒（第一方客户端读的那种）与 ISO 时间串。两种都认。
 * 只有 `refresh_in`（「过多少秒建议重换」）时用它换算：那是上游自己声明的保守时刻，早于
 * 真正的过期，按它算只会多换一次，不会拿着一枚死令牌去敲门。
 */
function expiryOf(json: Record<string, unknown>): number | null {
  const raw = json.expires_at;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === 'string') {
    const at = Math.floor(Date.parse(raw) / 1000);
    if (Number.isFinite(at) && at > 0) return at;
  }
  const refreshIn = json.refresh_in;
  if (typeof refreshIn === 'number' && Number.isFinite(refreshIn) && refreshIn > 0) {
    return nowSeconds() + Math.floor(refreshIn);
  }
  return null;
}

function hasGithubPrefix(token: string): boolean {
  return GITHUB_TOKEN_PREFIXES.some((prefix) => token.startsWith(prefix) && token.length > prefix.length);
}
