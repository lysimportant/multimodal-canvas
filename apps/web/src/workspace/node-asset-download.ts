import type { Asset } from '@multimodal-canvas/domain';
import { apiFetch, AuthSessionChangedError, getAuthSessionGeneration } from '../auth-client';
import {
  filenameFromContentDisposition,
  sanitizeDownloadFilename,
  type ProjectExportDownload,
} from '../export-utils';
import { isApiOriginUrl, resolveUploadUrl } from '../upload-utils';
import { API_BASE_URL } from './contracts';
import { resolveOriginalImageAsset } from './image-thumbnail-cache';

/** 常见图片、视频 MIME 对应扩展名，用于没有后缀的节点名称。 */
const mediaExtensions: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
};

const assetUuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const ossDownloadHost =
  /^[a-z\d][a-z\d-]{1,61}[a-z\d]\.s3\.oss-cn-(?:hangzhou|hongkong)\.aliyuncs\.com$/;

/**
 * 下载节点当前回显的资产或版本，复用 API 会话认证与已有文件名处理。
 * 仅 API 同源地址接收 Bearer；CDN、data 和 blob 地址不携带认证信息。
 * 第 1 版图片或视频原件可由 API 授权后从指定区域的 OSS 读取。
 * @param inputAsset 当前回显资产；contentUrl 已指向来源、手动替换或指定结果版本。
 * @param signal 节点切换或卸载时取消请求。
 * @returns 文件内容与安全文件名，交由已有浏览器下载工具保存。
 * @throws 地址无效、网络失败、HTTP 失败、内容为空或请求取消时拒绝。
 */
export async function fetchNodeAssetDownload(
  inputAsset: Asset,
  signal?: AbortSignal,
  maxBytes?: number,
): Promise<ProjectExportDownload> {
  const asset = resolveOriginalImageAsset(inputAsset);
  if (!asset.contentUrl) throw new Error('暂无可下载内容');
  const contentUrl = resolveUploadUrl(asset.contentUrl, API_BASE_URL);
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(contentUrl, window.location.href);
  } catch {
    throw new Error('下载地址无效');
  }
  if (
    !['http:', 'https:', 'data:', 'blob:'].includes(parsedUrl.protocol) ||
    parsedUrl.username ||
    parsedUrl.password
  ) {
    throw new Error('下载地址无效');
  }

  const apiContent = isApiOriginUrl(contentUrl, API_BASE_URL, window.location.href);
  const immutableVersionedImage =
    apiContent &&
    asset.mediaType === 'image' &&
    /\/v1\/assets\/[^/]+\/versions\/[1-9]\d*\/content(?:$|\?)/.test(contentUrl);
  const assetPath = `/v1/assets/${asset.id}`;
  const useOssDownload =
    apiContent &&
    maxBytes === undefined &&
    (asset.mediaType === 'image' || asset.mediaType === 'video') &&
    assetUuid.test(asset.id) &&
    !parsedUrl.search &&
    !parsedUrl.hash &&
    parsedUrl.pathname ===
      new URL(
        resolveUploadUrl(`${assetPath}/versions/1/content`, API_BASE_URL),
        window.location.href,
      ).pathname;
  const authGeneration = useOssDownload ? getAuthSessionGeneration() : undefined;
  const ossDownload =
    authGeneration === undefined
      ? undefined
      : await tryOssDownload(assetPath, parsedUrl.origin, authGeneration, signal);

  let response: Response;
  try {
    response =
      ossDownload?.response ??
      (apiContent
        ? await apiFetch(
            contentUrl,
            { cache: immutableVersionedImage ? 'force-cache' : 'no-store', signal },
            { expectedAuthGeneration: authGeneration },
          )
        : await fetch(contentUrl, {
            cache: 'no-store',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            signal,
          }));
  } catch (cause) {
    if (signal?.aborted || (useOssDownload && cause instanceof AuthSessionChangedError))
      throw cause;
    throw new Error('下载失败，请检查网络或资源跨域权限后重试', { cause });
  }
  if (!response.ok) throw new Error(`下载失败（${response.status}），请重试`);
  const blob =
    ossDownload?.blob ??
    (maxBytes === undefined
      ? await response.blob()
      : await readLimitedDownload(response, maxBytes, asset.mediaType, signal));
  if (authGeneration !== undefined) assertDownloadActive(authGeneration, signal);
  if (blob.size === 0) throw new Error('下载内容为空，请重试');
  const extension =
    mediaExtensions[blob.type.split(';')[0].toLowerCase()] ??
    mediaExtensions[asset.mimeType.split(';')[0].toLowerCase()];
  const fallbackName = sanitizeDownloadFilename(
    asset.name,
    asset.mediaType === 'video' ? '视频' : '图片',
  );
  const filename =
    extension && !/\.[a-z\d]{2,8}$/i.test(fallbackName)
      ? `${fallbackName}.${extension}`
      : fallbackName;
  return {
    blob,
    filename: filenameFromContentDisposition(response.headers.get('content-disposition'), filename),
  };
}

function assertDownloadActive(authGeneration: number, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (authGeneration !== getAuthSessionGeneration()) throw new AuthSessionChangedError();
}

/** 仅跟随授权接口返回的 OSS S3 预签名地址，连接和读流失败可回退至原件 API。 */
async function tryOssDownload(
  assetPath: string,
  apiOrigin: string,
  authGeneration: number,
  signal?: AbortSignal,
): Promise<{ response: Response; blob: Blob } | undefined> {
  async function attempt<T>(request: () => Promise<T>): Promise<T | undefined> {
    assertDownloadActive(authGeneration, signal);
    try {
      return await request();
    } catch (error) {
      if (error instanceof AuthSessionChangedError) throw error;
      if (error instanceof Error && error.name === 'AbortError') {
        throw new DOMException('下载已取消', 'AbortError');
      }
      // 跨域传输错误可能包含临时地址。回退时不传播地址或错误原文。
      return undefined;
    } finally {
      assertDownloadActive(authGeneration, signal);
    }
  }

  const grant = await attempt(() =>
    apiFetch(
      resolveUploadUrl(`${assetPath}/access-url`, API_BASE_URL),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: 1 }),
        cache: 'no-store',
        redirect: 'error',
        signal,
      },
      { expectedAuthGeneration: authGeneration },
    ),
  );
  if (!grant || grant.status === 404 || grant.status >= 500) return undefined;
  if (!grant.ok) throw new Error(`下载失败（${grant.status}）`);
  const grantBody: { url?: unknown } | undefined = await attempt(() => grant.json());
  const signedUrl = parseOssDownloadUrl(grantBody?.url, apiOrigin);
  if (!signedUrl) return undefined;

  const response = await attempt(() =>
    fetch(signedUrl, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal,
    }),
  );
  if (!response || response.status !== 200) {
    await response?.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const blob = await attempt(() => response.blob());
  return blob?.size ? { response, blob } : undefined;
}

function parseOssDownloadUrl(value: unknown, apiOrigin: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const params = url.searchParams;
  if (
    url.protocol !== 'https:' ||
    url.origin === apiOrigin ||
    url.origin === window.location.origin ||
    !ossDownloadHost.test(url.hostname) ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    url.pathname === '/' ||
    params.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256' ||
    !params.get('X-Amz-Credential') ||
    !params.get('X-Amz-Date') ||
    !params.get('X-Amz-Expires') ||
    !params.get('X-Amz-SignedHeaders') ||
    !/^[a-f\d]{64}$/i.test(params.get('X-Amz-Signature') ?? '')
  ) {
    return undefined;
  }
  return url.href;
}

/** 限制需要在浏览器中处理的素材下载大小。 */
async function readLimitedDownload(
  response: Response,
  maxBytes: number,
  mediaType: Asset['mediaType'],
  signal?: AbortSignal,
) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('无法读取文件内容');
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const sizeError =
    mediaType === 'video'
      ? '视频过大，当前支持裁剪不超过 128 MB 的文件'
      : '图片过大，当前支持不超过 32 MB 的文件';
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (Number(response.headers.get('content-length')) > maxBytes) throw new Error(sizeError);
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error(sizeError);
      parts.push(new Uint8Array(value));
    }
    return new Blob(parts, { type: response.headers.get('content-type') ?? '' });
  } finally {
    signal?.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
