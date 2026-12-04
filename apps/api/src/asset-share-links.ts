import { createAssetShareToken } from './asset-shares';

/**
 * 从可信部署配置生成固定版本的分享页链接（默认永久有效），不读取文件或使用请求 Host。
 * 分享令牌只放 URL fragment；未配置签名密钥或地址无效时不创建链接。
 */
export function createAssetShareLink(
  input: { assetId: string; ownerId: string; version: number },
  options: {
    secret?: string;
    webUrl?: string;
    allowLocalDefault?: boolean;
    now?: number;
    ttlMs?: number;
  },
): { url: string; expiresAt: string | null; version: number } | undefined {
  if (!options.secret?.trim()) return undefined;
  const origin = validatedShareOrigin(options.webUrl, options.allowLocalDefault);
  if (!origin) return undefined;

  const expiresAt =
    options.ttlMs !== undefined ? (options.now ?? Date.now()) + options.ttlMs : undefined;
  const token = createAssetShareToken(
    {
      assetId: input.assetId,
      ownerId: input.ownerId,
      version: input.version,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
    options.secret,
  );
  const url = new URL('/share', origin);
  url.hash = `token=${encodeURIComponent(token)}`;
  return {
    url: url.toString(),
    expiresAt: expiresAt !== undefined ? new Date(expiresAt).toISOString() : null,
    version: input.version,
  };
}

/** 显式错误配置不回退；HTTP 仅允许原样写出的三个回环主机，防伪回环规范化。 */
function validatedShareOrigin(
  configuredUrl: string | undefined,
  allowLocalDefault = false,
): string | undefined {
  const configured =
    configuredUrl === undefined && allowLocalDefault ? 'http://localhost:8080' : configuredUrl;
  const value = configured?.trim();
  if (!value || /[?#\\\u0000-\u0020\u007f]/.test(value)) return undefined;
  const authority = /^https?:\/\/([^/]+)(?:\/|$)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return undefined;

  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return undefined;
    if (
      url.protocol === 'http:' &&
      !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(authority)
    )
      return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}
