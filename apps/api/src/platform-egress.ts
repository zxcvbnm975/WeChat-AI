import {
  blockedHostReason,
  blockedResolvedReason,
  type HostResolver,
} from "@wechat-ai/core";

export interface PlatformEgressPolicy {
  /** Env-only break-glass switch for a self-hosted provider on a private IP. */
  allowPrivateNetwork: boolean;
  /** Env-only switch for providers that cannot serve HTTPS. */
  allowInsecureHttp: boolean;
}

export class UnsafePlatformEndpointError extends Error {
  constructor(
    public readonly url: string,
    public readonly reason: string,
  ) {
    super(`大模型 API 地址不安全：${reason}`);
    this.name = "UnsafePlatformEndpointError";
  }
}

function parseEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafePlatformEndpointError(raw, "URL 格式无效");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UnsafePlatformEndpointError(raw, "只允许 HTTP(S) 协议");
  }
  if (url.username || url.password) {
    throw new UnsafePlatformEndpointError(raw, "URL 不得包含用户名或密码");
  }
  return url;
}

/**
 * Validate both the URL spelling and its current DNS answers.
 *
 * This runs while saving settings and again before every platform request, so
 * a stale or externally changed Redis value never bypasses the egress policy.
 */
export async function assertSafePlatformEndpoint(
  raw: string,
  policy: PlatformEgressPolicy,
  resolve?: HostResolver,
): Promise<void> {
  const url = parseEndpoint(raw);
  if (url.protocol === "http:" && !policy.allowInsecureHttp) {
    throw new UnsafePlatformEndpointError(
      raw,
      "默认只允许 HTTPS；确需 HTTP 时由运维设置 LLM_ALLOW_INSECURE_HTTP=true",
    );
  }
  if (policy.allowPrivateNetwork) return;

  const lexicalReason = blockedHostReason(url.hostname);
  if (lexicalReason) {
    throw new UnsafePlatformEndpointError(
      raw,
      `禁止访问内网、回环或云元数据地址（${lexicalReason}）`,
    );
  }
  const resolvedReason = await blockedResolvedReason(url.hostname, resolve);
  if (resolvedReason) {
    throw new UnsafePlatformEndpointError(
      raw,
      `DNS 指向非公网地址（${resolvedReason}）`,
    );
  }
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/**
 * Guarded fetch for platform/vision credentials.
 *
 * Redirects are disabled so an upstream cannot bounce an Authorization header
 * to a different host. DNS and address checks are repeated for every retry.
 */
export function createPlatformFetch(
  policy: PlatformEgressPolicy,
  options: {
    fetchImpl?: typeof fetch;
    resolve?: HostResolver;
  } = {},
): typeof fetch {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  return async (input, init) => {
    const url = requestUrl(input);
    await assertSafePlatformEndpoint(url, policy, options.resolve);
    const response = await fetchImpl(input, {
      ...init,
      redirect: "error",
    });
    if (response.status >= 300 && response.status < 400) {
      throw new UnsafePlatformEndpointError(
        url,
        "上游返回重定向，已阻止凭据跟随跳转",
      );
    }
    return response;
  };
}
