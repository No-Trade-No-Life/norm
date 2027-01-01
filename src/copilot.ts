/**
 * GitHub Copilot：把一份 Copilot 订阅当成一条上游。
 *
 * 这条协议跟别处最大的不同是「密钥」是两层，不是一把：
 *
 *   github_token  长效的那一枚，由 **GitHub 的设备码 OAuth** 发给 Copilot 那个 GitHub App
 *                 （`Iv1.b507a08c87ecfe98`，VS Code Copilot 用的就是它），形状是 `ghu_…`。
 *                 它**不该被发到推理端点上去**——`api.githubcopilot.com` 不认它。
 *                 换令牌的端点只认它认得的 App 发的令牌：经典 PAT（`ghp_`）与细粒度 PAT
 *                 （`github_pat_`）会被 404 拒掉，所以这条协议不能靠「让人手贴一把 key」。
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
import { OAuthEndpointError } from './oauth-errors';

/**
 * 换令牌的端点。它是 Copilot 客户端与服务端之间的集成边界，不在 GitHub 公开 REST 文档里，
 * 但每一家开源 Copilot 客户端都打这一条（地址多年未变），也是唯一能拿到推理用 Bearer 的地方。
 */
const TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token';

/** 查 Copilot 账号与配额快照的内部端点（与换令牌端点同源，均认长效 GitHub token）。 */
export const COPILOT_USER_URL = 'https://api.github.com/copilot_internal/user';

/**
 * 设备码授权的两个端点与那个**公共客户端 id**。
 *
 * Copilot 只把「认得的那几个 GitHub App」发的令牌换成长命令牌，而 VS Code Copilot 这个 App
 * 的 client id 是公开的、设备码流程不需要 client_secret——所以第三方可以照着它走一次设备码，
 * 拿到的 `ghu_…` 就能换。代价是同意页上写的是「GitHub for VS Code」，这就是这条路的全部代价。
 */
const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const OAUTH_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
const OAUTH_SCOPE = 'read:user';
const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/**
 * GitHub 这两条端点收的是**表单**，而 Worker 的 `fetch` 传字符串 body 时盖的是
 * `text/plain;charset=UTF-8`——GitHub 见到非表单内容直接回 `404 {"error":"Not Found"}`，
 * 于是「设备码拿不到」长成一次 404，查起来像地址写错了。所以这个头必须显式写死，
 * 不能指望 fetch 替我们补（`oauth.ts` 那条 OpenAI 的换币请求同一个道理）。
 */
const FORM_HEADERS = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };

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
 * GitHub 令牌的已知前缀。上面那条设备码给出的是 `ghu_`（GitHub App 的 user-to-server
 * 令牌），也是唯一被换令牌端点认的那一类。
 *
 * 其余几个照收（`gho_` / `ghs_` / `ghr_` / `ghp_` / `github_pat_`）：它们的**形状**是合法的
 * GitHub 令牌，能不能用只有 GitHub 说了算——写入口不该替它判死，但错误文案要把「多半是
 * 贴了 PAT」说在前面，别让人对着一次 404 猜。
 */
const GITHUB_TOKEN_PREFIXES = ['ghu_', 'gho_', 'ghs_', 'ghr_', 'ghp_', 'github_pat_'];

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
      message:
        '凭据必须是 GitHub 令牌（ghu_ / gho_ / ghp_ / github_pat_ 开头），或 {"github_token":"…"}；' +
        '推荐点「连接 GitHub」走设备码，PAT（ghp_ / github_pat_）换不出 Copilot 令牌',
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
    const permanent = response.status === 401 || response.status === 403 || response.status === 404;
    throw new OAuthEndpointError(
      `GitHub 的 Copilot 令牌端点回 ${response.status}${detail ? `：${detail}` : ''}`,
      response.status,
      permanent,
    );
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

/**
 * 查 Copilot 账号与配额（`GET https://api.github.com/copilot_internal/user`）用的头：
 * 用长效 GitHub token（`token <ghu_…>`），叠客户端身份与 CAPI 版本。
 */
export function copilotUserHeaders(githubToken: string): Record<string, string> {
  return {
    Authorization: `token ${githubToken}`,
    Accept: 'application/json',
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

/** 一次设备码授权：给人看的码与地址，加上只该在这个浏览器里流转的 `device_code`。 */
export type CopilotDeviceStart = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  /** 建议的轮询间隔（秒）。 */
  interval: number;
  /** 这个码还能活多久（秒）。 */
  expires_in: number;
};

/** 一次轮询的答案。`ok` 才带凭据；其余三种都是「还没成」，各自有各自的下一步。 */
export type CopilotDevicePoll =
  | { state: 'ok'; provider_key: string; login: string | null }
  /** 还在等人在浏览器里点同意。 */
  | { state: 'pending' }
  /** 问得太勤了：按上游说的加长间隔再来。 */
  | { state: 'slow_down'; retry_after_seconds: number }
  /** 码过期或被人拒了：重新点一次「连接」。 */
  | { state: 'expired' | 'denied'; message: string };

/**
 * 开始一次设备码授权。
 *
 * 服务端**不存**这次流程的任何状态：`device_code` 随响应回到发起授权的那只浏览器，下一次
 * 轮询再带回来。没有服务端流程表，就没有过期清理，也没有多实例一致性问题——与 `oauth.ts`
 * 的 PKCE 同一条思路（那边存的是 verifier，这边存的是 device_code）。
 */
export async function copilotDeviceStart(): Promise<CopilotDeviceStart> {
  const response = await fetch(DEVICE_CODE_URL, {
    method: 'POST',
    headers: FORM_HEADERS,
    body: new URLSearchParams({ client_id: OAUTH_CLIENT_ID, scope: OAUTH_SCOPE }).toString(),
  });
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`GitHub 的设备码端点回 ${response.status}${detail ? `：${detail}` : ''}`);
  }
  const json = (await response.json()) as Record<string, unknown>;
  const deviceCode = typeof json.device_code === 'string' ? json.device_code.trim() : '';
  const userCode = typeof json.user_code === 'string' ? json.user_code.trim() : '';
  const verificationUri = typeof json.verification_uri === 'string' ? json.verification_uri.trim() : '';
  if (!deviceCode || !userCode || !verificationUri) throw new Error('GitHub 的设备码端点回的应答不完整');
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    interval: numberOr(json.interval, 5),
    expires_in: numberOr(json.expires_in, 900),
  };
}

/**
 * 问一次「人点完了没有」。
 *
 * GitHub 把拒绝也写成 HTTP 200 + `error` 字段，所以判的是那个字段，不是状态码。
 * 成了就把令牌交给调用方当 `provider_key`（它的形状与 `copilotCredentialOf` 认的一致）；
 * 顺带读一次登录名（`GET /user`）——它只用来在界面上写「已连接 @某人」，读不到就算了，
 * 不该因为一次展示用的查询把一次成功的授权判成失败。
 */
export async function copilotDevicePoll(deviceCode: string): Promise<CopilotDevicePoll> {
  const response = await fetch(ACCESS_TOKEN_URL, {
    method: 'POST',
    headers: FORM_HEADERS,
    body: new URLSearchParams({
      client_id: OAUTH_CLIENT_ID,
      device_code: deviceCode,
      grant_type: DEVICE_CODE_GRANT,
    }).toString(),
  });
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new Error(`GitHub 的令牌端点回 ${response.status}${detail ? `：${detail}` : ''}`);
  }
  const json = (await response.json()) as Record<string, unknown>;
  const token = typeof json.access_token === 'string' ? json.access_token.trim() : '';
  if (token) {
    return {
      state: 'ok',
      provider_key: copilotCredentialText({ github_token: token }),
      login: await githubLoginOf(token),
    };
  }
  const error = typeof json.error === 'string' ? json.error : '';
  if (error === 'authorization_pending') return { state: 'pending' };
  if (error === 'slow_down') return { state: 'slow_down', retry_after_seconds: numberOr(json.interval, 5) };
  if (error === 'expired_token') return { state: 'expired', message: '设备码过期了，重新点一次「连接 GitHub」' };
  if (error === 'access_denied') return { state: 'denied', message: '这台 GitHub 账号拒绝了这次授权' };
  const description = typeof json.error_description === 'string' ? json.error_description : '';
  throw new Error(`GitHub 的令牌端点回了一个没见过的答案${error ? `：${error}` : ''}${description ? `（${description}）` : ''}`);
}

/** 令牌属于哪个 GitHub 账号；读不出来就是 null——这只是展示用的一行字。 */
async function githubLoginOf(token: string): Promise<string | null> {
  try {
    // `clientHeaders()` 里的 `User-Agent` 在这条路上不是装饰：Worker 的 fetch 默认不带 UA，
    // 而 api.github.com 对没有 UA 的请求回 403 `Request forbidden by administrative rules`。
    const response = await fetch('https://api.github.com/user', {
      headers: { Authorization: `token ${token}`, Accept: 'application/vnd.github+json', ...clientHeaders() },
    });
    if (!response.ok) return null;
    const json = (await response.json()) as Record<string, unknown>;
    return typeof json.login === 'string' && json.login.length > 0 ? json.login : null;
  } catch {
    return null;
  }
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}
