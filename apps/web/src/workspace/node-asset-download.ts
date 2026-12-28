import type { Asset } from '@multimodal-canvas/domain';
import {
  apiFetch,
  AuthSessionChangedError,
  getAuthSessionGeneration,
  subscribeAuthSession,
} from '../auth-client';
import {
  filenameFromContentDisposition,
  sanitizeDownloadFilename,
  type ProjectExportDownload,
} from '../export-utils';
import { isApiOriginUrl, resolveUploadUrl } from '../upload-utils';
import { API_BASE_URL } from './contracts';
import { resolveOriginalImageAsset } from './image-thumbnail-cache';
import {
  cachedDownload,
  cacheDownloadedVideo,
  hasReplayOriginal,
  noteUpstreamFailure,
  upstreamUnavailable,
  videoCacheGeneration,
} from './video-replay';
import { MediaBlob } from './media-blob';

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
const r2DownloadHost =
  /^(?:[a-z\d][a-z\d-]{1,61}[a-z\d]\.)?[a-f\d]{32}\.(?:(?:eu|fedramp)\.)?r2\.cloudflarestorage\.com$/;
const sigV4Params = [
  'X-Amz-Algorithm',
  'X-Amz-Credential',
  'X-Amz-Date',
  'X-Amz-Expires',
  'X-Amz-SignedHeaders',
  'X-Amz-Signature',
] as const;
const publicDownloadHost = /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]{0,62}$/;
const localDownloadHost = /\.(?:arpa|home|internal|invalid|lan|local|localdomain|localhost|onion)$/;
const VIDEO_DOWNLOAD_FIRST_BYTE_TIMEOUT_MS = 3_000;
const VIDEO_DOWNLOAD_IDLE_TIMEOUT_MS = 15_000;

type DownloadProgress = (received: number, total?: number) => void;
type DirectDownload = { response: Response; blob: Blob; cached?: true };

/**
 * 下载节点当前回显的资产或版本，复用 API 会话认证与已有文件名处理。
 * 仅 API 同源地址接收 Bearer；CDN、data 和 blob 地址不携带认证信息。
 * 固定原件可使用已签发的 R2 地址，第 1 版沿用 OSS 授权，视频也可使用上游原件地址。
 * @param inputAsset 当前回显资产；contentUrl 已指向来源、手动替换或指定结果版本。
 * @param signal 节点切换或卸载时取消请求。
 * @param onProgress 每次响应都从 0 开始报告字节数，响应未提供总量时省略 total。
 * @returns 文件内容与安全文件名，交由已有浏览器下载工具保存。
 * @throws 地址无效、网络失败、HTTP 失败、内容为空或请求取消时拒绝。
 */
export async function fetchNodeAssetDownload(
  inputAsset: Asset,
  signal?: AbortSignal,
  maxBytes?: number,
  onProgress?: DownloadProgress,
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
  const assetPath = `/v1/assets/${encodeURIComponent(asset.id)}`;
  const versionMatch = /\/versions\/([1-9]\d*)\/content$/.exec(parsedUrl.pathname);
  const version = Number(versionMatch?.[1]);
  const fixedVersion =
    apiContent &&
    maxBytes === undefined &&
    !parsedUrl.search &&
    !parsedUrl.hash &&
    version <= 2147483647 &&
    parsedUrl.pathname ===
      new URL(
        resolveUploadUrl(`${assetPath}/versions/${version}/content`, API_BASE_URL),
        window.location.href,
      ).pathname;
  const useOssDownload =
    fixedVersion &&
    version === 1 &&
    (asset.mediaType === 'image' || asset.mediaType === 'video') &&
    assetUuid.test(asset.id);
  const useUpstreamDownload =
    fixedVersion &&
    asset.mediaType === 'video' &&
    (version === 1 || asset.metadata?.generated === true || hasReplayOriginal(asset.id, version));
  const expectedSize =
    asset.latestVersion === version && asset.sizeBytes > 0 ? asset.sizeBytes : undefined;
  const authGeneration =
    useOssDownload || useUpstreamDownload ? getAuthSessionGeneration() : undefined;
  const cacheGeneration = videoCacheGeneration();
  const directDownload =
    authGeneration === undefined
      ? undefined
      : await tryDirectDownload({
          assetId: asset.id,
          assetPath,
          apiOrigin: parsedUrl.origin,
          mediaType: asset.mediaType,
          version,
          expectedSize,
          useOssDownload,
          useUpstreamDownload,
          authGeneration,
          signal,
          onProgress,
        });

  let response: Response;
  try {
    response =
      directDownload?.response ??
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
    if (
      signal?.aborted ||
      (authGeneration !== undefined && cause instanceof AuthSessionChangedError)
    )
      throw cause;
    throw new Error('下载失败，请检查网络或资源跨域权限后重试', { cause });
  }
  if (!response.ok) throw new Error(`下载失败（${response.status}），请重试`);
  const reportProgress: DownloadProgress | undefined = onProgress
    ? (received, total) => {
        if (authGeneration !== undefined) assertDownloadActive(authGeneration, signal);
        onProgress(received, total);
      }
    : undefined;
  const blob =
    directDownload?.blob ??
    (maxBytes === undefined && !reportProgress
      ? await response.blob()
      : await readDownload(response, {
          maxBytes,
          mediaType: asset.mediaType,
          signal,
          onProgress: reportProgress,
        }));
  signal?.throwIfAborted();
  if (authGeneration !== undefined) assertDownloadActive(authGeneration, signal);
  if (blob.size === 0) throw new Error('下载内容为空，请重试');
  if (
    useUpstreamDownload &&
    cacheGeneration === videoCacheGeneration() &&
    !directDownload?.cached &&
    response.status === 200 &&
    (!expectedSize || blob.size === expectedSize)
  ) {
    cacheDownloadedVideo(asset.id, version, blob);
  }
  const responseMime = blob.type.split(';')[0].trim().toLowerCase();
  const extension =
    mediaExtensions[responseMime] ?? mediaExtensions[asset.mimeType.split(';')[0].toLowerCase()];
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
    ...(!responseMime || responseMime === 'application/octet-stream'
      ? { mimeType: asset.mimeType }
      : {}),
  };
}

function assertDownloadActive(authGeneration: number, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (authGeneration !== getAuthSessionGeneration()) throw new AuthSessionChangedError();
}

/** 只使用精确版本的已授权 URL。签名及跨域错误原文不离开直连流程。 */
async function tryDirectDownload({
  assetId,
  assetPath,
  apiOrigin,
  mediaType,
  version,
  expectedSize,
  useOssDownload,
  useUpstreamDownload,
  authGeneration,
  signal,
  onProgress,
}: {
  assetId: string;
  assetPath: string;
  apiOrigin: string;
  mediaType: Asset['mediaType'];
  version: number;
  expectedSize?: number;
  useOssDownload: boolean;
  useUpstreamDownload: boolean;
  authGeneration: number;
  signal?: AbortSignal;
  onProgress?: DownloadProgress;
}): Promise<DirectDownload | undefined> {
  let currentUpstream: string | undefined;
  async function download(
    activeSignal?: AbortSignal,
    resetTimeout?: (durationMs?: number) => void,
  ): Promise<DirectDownload | undefined> {
    async function attempt<T>(request: () => Promise<T>): Promise<T | undefined> {
      assertDownloadActive(authGeneration, activeSignal);
      try {
        return await request();
      } catch (error) {
        if (error instanceof AuthSessionChangedError) throw error;
        if (error instanceof Error && error.name === 'AbortError') {
          throw new DOMException('下载已取消', 'AbortError');
        }
        return undefined;
      } finally {
        assertDownloadActive(authGeneration, activeSignal);
      }
    }

    const grant = await attempt(() =>
      apiFetch(
        resolveUploadUrl(`${assetPath}/access-url`, API_BASE_URL),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ version }),
          cache: 'no-store',
          redirect: 'error',
          signal: activeSignal,
        },
        { expectedAuthGeneration: authGeneration },
      ),
    );
    if (!grant || grant.status === 404 || grant.status >= 500) return undefined;
    if (!grant.ok) throw new Error(`下载失败（${grant.status}）`);
    const body:
      { url?: unknown; source?: unknown; expiresAt?: unknown; playback?: unknown } | undefined =
      await attempt(() => grant.json());
    if (body?.playback !== undefined && body.playback !== 'original') return undefined;
    const upstream = body?.source === 'upstream';
    const expiresAt = typeof body?.expiresAt === 'string' ? Date.parse(body.expiresAt) : NaN;
    if (useUpstreamDownload && typeof body?.url === 'string' && expiresAt > Date.now()) {
      const cached = await cachedDownload(assetId, version, expectedSize, activeSignal);
      assertDownloadActive(authGeneration, activeSignal);
      if (cached && expiresAt > Date.now()) {
        onProgress?.(cached.size, cached.size);
        return {
          response: new Response(null, { headers: { 'content-type': cached.type } }),
          blob: cached,
          cached: true,
        };
      }
    }
    const storage = upstream
      ? undefined
      : parseStorageDownloadUrl(body?.url, apiOrigin, {
          useOssDownload,
          r2ExpiresAt: expiresAt,
        });
    const signedUrl = upstream
      ? useUpstreamDownload && expiresAt > Date.now()
        ? parseUpstreamDownloadUrl(body?.url, apiOrigin)
        : undefined
      : storage?.url;
    if (!signedUrl) return undefined;
    if (upstream) {
      if (upstreamUnavailable(signedUrl)) return undefined;
      currentUpstream = signedUrl;
    }

    resetTimeout?.(upstream ? VIDEO_DOWNLOAD_FIRST_BYTE_TIMEOUT_MS : undefined);
    const response = await attempt(() =>
      fetch(signedUrl, {
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: activeSignal,
      }),
    );
    if (!response) {
      if (upstream) noteUpstreamFailure(signedUrl);
      return undefined;
    }
    const responseMime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    const verifyOriginal = upstream || storage?.source === 'r2';
    if (
      response.redirected ||
      response.status !== 200 ||
      (verifyOriginal &&
        responseMime &&
        responseMime !== 'application/octet-stream' &&
        !responseMime.startsWith(`${mediaType}/`))
    ) {
      if (upstream) noteUpstreamFailure(signedUrl, response.status);
      void response.body?.cancel().catch(() => undefined);
      // CDN 提前撤销时仍须由原件 API 独立核验会话和版本。本站授权拒绝在上面直接终止。
      return undefined;
    }
    const blob = await attempt(() =>
      verifyOriginal || resetTimeout || onProgress
        ? readDownload(response, {
            signal: activeSignal,
            checkLength: verifyOriginal,
            onProgress: (received, total) => {
              assertDownloadActive(authGeneration, activeSignal);
              // 响应头触发的零进度不能延长上游首字节等待。
              if (!upstream || received > 0) resetTimeout?.();
              onProgress?.(received, total);
            },
          })
        : response.blob(),
    );
    if (verifyOriginal && (!blob?.size || (expectedSize && blob.size !== expectedSize))) {
      if (upstream) noteUpstreamFailure(signedUrl);
      return undefined;
    }
    return blob?.size ? { response, blob } : undefined;
  }

  if (!useUpstreamDownload) return download(signal);

  // 首个上游字节有独立限时，其后只按空闲时间超时。账户切换及用户取消立即结束操作。
  assertDownloadActive(authGeneration, signal);
  const controller = new AbortController();
  const activeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const unsubscribe = subscribeAuthSession(() => {
    if (authGeneration !== getAuthSessionGeneration()) controller.abort();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resetTimeout = (durationMs = VIDEO_DOWNLOAD_IDLE_TIMEOUT_MS) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (currentUpstream && !activeSignal.aborted) noteUpstreamFailure(currentUpstream);
      controller.abort();
    }, durationMs);
  };
  let onAbort!: () => void;
  const stopped = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    activeSignal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    resetTimeout();
    const result = await Promise.race([stopped, download(activeSignal, resetTimeout)]);
    assertDownloadActive(authGeneration, signal);
    return result;
  } finally {
    clearTimeout(timer);
    activeSignal.removeEventListener('abort', onAbort);
    unsubscribe();
  }
}

function parseUpstreamDownloadUrl(value: unknown, apiOrigin: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  // API 签发时校验公网来源；浏览器同时拒绝本地地址形式和 URL 凭据。
  const host = url.hostname.replace(/\.$/, '');
  if (
    url.protocol !== 'https:' ||
    url.origin === apiOrigin ||
    url.origin === window.location.origin ||
    !publicDownloadHost.test(host) ||
    localDownloadHost.test(host) ||
    url.username ||
    url.password ||
    url.port ||
    url.hash
  ) {
    return undefined;
  }
  return url.href;
}

function parseStorageDownloadUrl(
  value: unknown,
  apiOrigin: string,
  { useOssDownload, r2ExpiresAt }: { useOssDownload: boolean; r2ExpiresAt: number },
): { url: string; source: 'oss' | 'r2' } | undefined {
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
  if (useOssDownload && ossDownloadHost.test(url.hostname)) return { url: url.href, source: 'oss' };

  const now = Date.now();
  if (
    !r2DownloadHost.test(url.hostname) ||
    url.href.includes('#') ||
    !(r2ExpiresAt > now) ||
    sigV4Params.some((name) => params.getAll(name).length !== 1) ||
    !validR2PresignExpiry(params, now)
  ) {
    return undefined;
  }
  return { url: url.href, source: 'r2' };
}

/** 校验 R2 GET 签名的必要字段和失效时间，签名真实性由 R2 验证。 */
function validR2PresignExpiry(params: URLSearchParams, now: number): boolean {
  const date = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(
    params.get('X-Amz-Date') ?? '',
  );
  const credentialDate = /^[^/\s]+\/(\d{8})\/[a-z\d-]+\/s3\/aws4_request$/.exec(
    params.get('X-Amz-Credential') ?? '',
  )?.[1];
  const ttl = params.get('X-Amz-Expires') ?? '';
  if (
    !date ||
    credentialDate !== date[0].slice(0, 8) ||
    params.get('X-Amz-SignedHeaders') !== 'host' ||
    !/^[1-9]\d{0,5}$/.test(ttl) ||
    Number(ttl) > 604_800
  ) {
    return false;
  }
  const [, year, month, day, hour, minute, second] = date;
  const signedIso = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const signedAt = Date.parse(signedIso);
  return signedAt + Number(ttl) * 1000 > now && new Date(signedAt).toISOString() === signedIso;
}

/** 按流读取素材并按响应报告进度，处理类操作可进一步限制大小。 */
async function readDownload(
  response: Response,
  {
    maxBytes,
    mediaType,
    signal,
    checkLength,
    onProgress,
  }: {
    maxBytes?: number;
    mediaType?: Asset['mediaType'];
    signal?: AbortSignal;
    checkLength?: boolean;
    onProgress?: DownloadProgress;
  },
): Promise<Blob> {
  const declaredLength = Number(response.headers.get('content-length'));
  const contentEncoding = response.headers.get('content-encoding');
  const total =
    (!contentEncoding || contentEncoding === 'identity') &&
    Number.isSafeInteger(declaredLength) &&
    declaredLength > 0
      ? declaredLength
      : undefined;
  const reader = response.body?.getReader();
  if (!reader) {
    if (maxBytes !== undefined) throw new Error('无法读取文件内容');
    return response.blob();
  }
  const parts = new MediaBlob();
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
    signal?.throwIfAborted();
    if (maxBytes !== undefined && declaredLength > maxBytes) throw new Error(sizeError);
    onProgress?.(0, total);
    while (true) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (value.byteLength === 0) continue;
      size += value.byteLength;
      if (maxBytes !== undefined && size > maxBytes) throw new Error(sizeError);
      parts.appendOwned(value);
      onProgress?.(size, total);
    }
    if (checkLength && total !== undefined && size !== total) throw new Error('下载内容不完整');
    return parts.finish(response.headers.get('content-type') ?? '');
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
