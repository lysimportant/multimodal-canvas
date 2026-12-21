/** 受信任的同机/内网 New API 映射，仅用于把对外 origin 改写到内网 origin。 */
export type TrustedNewApiInternalOrigin = {
  publicOrigin: string;
  internalOrigin: string;
};

/**
 * 解析 `NEW_API_ISSUER` 与 `NEW_API_INTERNAL_BASE_URL` 配置。
 *
 * 任一缺失时返回 `undefined`（保持原有公网 HTTPS 请求路径）。
 * 若显式配置，两者必须是无凭据的合法 HTTP/HTTPS URL。
 */
export function parseTrustedNewApiInternalOrigin(
  env: NodeJS.ProcessEnv,
): TrustedNewApiInternalOrigin | undefined {
  const rawPublic = env.NEW_API_ISSUER?.trim();
  const rawInternal = env.NEW_API_INTERNAL_BASE_URL?.trim();
  if (!rawPublic || !rawInternal) return undefined;
  const parsedPublic = parseOriginUrl(rawPublic, 'NEW_API_ISSUER');
  const parsedInternal = parseOriginUrl(rawInternal, 'NEW_API_INTERNAL_BASE_URL');
  return {
    publicOrigin: parsedPublic.origin,
    internalOrigin: parsedInternal.origin,
  };
}

/**
 * 仅当 URL origin 严格匹配受信任的 `publicOrigin` 或 `internalOrigin` 时，
 * 将其改写为 `internalOrigin`（保留 path 与 search，丢弃 hash）。
 *
 * 其他任何第三方 URL 原样返回且 `trustedInternal: false`，不放宽 SSRF 校验边界。
 */
export function rewriteTrustedNewApiUrl(
  rawUrl: string,
  config?: TrustedNewApiInternalOrigin,
): { url: string; trustedInternal: boolean } {
  if (!config) return { url: rawUrl, trustedInternal: false };
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { url: rawUrl, trustedInternal: false };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: rawUrl, trustedInternal: false };
  }
  if (parsed.username || parsed.password) {
    return { url: rawUrl, trustedInternal: false };
  }
  if (parsed.origin !== config.publicOrigin && parsed.origin !== config.internalOrigin) {
    return { url: rawUrl, trustedInternal: false };
  }
  return {
    url: `${config.internalOrigin}${parsed.pathname}${parsed.search}`,
    trustedInternal: true,
  };
}

/**
 * 包装 `fetch`，仅对命中 `rewriteTrustedNewApiUrl` 的请求改写为内网地址；
 * 其他地址与 Request 对象保持原样透传。
 */
export function createInternalNewApiFetch(
  baseFetch: typeof fetch,
  config?: TrustedNewApiInternalOrigin,
): typeof fetch {
  if (!config) return baseFetch;
  return (input, init) => {
    if (typeof input === 'string' || input instanceof URL) {
      const rewritten = rewriteTrustedNewApiUrl(String(input), config);
      if (rewritten.trustedInternal) {
        return baseFetch(rewritten.url, init);
      }
    }
    return baseFetch(input, init);
  };
}

function parseOriginUrl(raw: string, name: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${name} 必须是合法的 HTTP/HTTPS URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name} 仅支持 HTTP/HTTPS 协议`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${name} 不允许包含凭据`);
  }
  return parsed;
}
