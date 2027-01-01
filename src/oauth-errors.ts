/**
 * OAuth / Copilot 凭据刷新错误分类：区分「永久失效（不可自愈）」与「上游临时抖动」。
 *
 * 只有令牌端点返回明确的客户端/授权拒绝（如 OAuth 400 invalid_grant / 401 / 403，
 * Copilot 401 / 403 / 404）或库内凭据格式已损坏时，才标为 `permanent = true` 并触发持续熔断；
 * 遇到 429 / 5xx / 网络超时时一律 `permanent = false`，只走短冷却，绝不误杀健康上游。
 */
export class OAuthEndpointError extends Error {
  readonly status: number;
  readonly permanent: boolean;

  constructor(message: string, status: number, permanent: boolean) {
    super(message);
    this.name = 'OAuthEndpointError';
    this.status = status;
    this.permanent = permanent;
  }
}

export class CredentialMalformedError extends Error {
  readonly permanent = true as const;

  constructor(message: string) {
    super(message);
    this.name = 'CredentialMalformedError';
  }
}

/** 该错误是否已确证凭据不可自愈（需提供方重新授权或更新密钥）。 */
export function isPermanentCredentialError(error: unknown): boolean {
  if (error instanceof OAuthEndpointError) return error.permanent;
  if (error instanceof CredentialMalformedError) return true;
  return false;
}
