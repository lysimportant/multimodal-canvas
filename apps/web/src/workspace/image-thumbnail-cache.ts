import type { Asset } from '@multimodal-canvas/domain';
import { apiFetch, getAuthSessionGeneration, subscribeAuthSession } from '../auth-client';
import { isApiOriginUrl, resolveUploadUrl } from '../upload-utils';
import { API_BASE_URL } from './contracts';
import { withAssetReadTimeout } from './asset-read-timeout';
import { UPLOAD_PREVIEW_FAST_BYTES } from './upload-image-preview-codec';
import { getPreparedUploadImage } from './upload-image-preview';

/** 小预览源；版本路径可长期复用，未标明版本的旧资源只作短期缓存。 */
export type ImageThumbnailSource = { url: string; immutable: boolean };
/** 展示图地址和已验证的原图像素；缺少元数据时不能以缩略图尺寸冒充原图。 */
export type ImageThumbnail = { url: string; originalWidth?: number; originalHeight?: number };
/** 引用期间保留 Blob URL；组件卸载后释放引用，由缓存决定回收时机。 */
export type ImageThumbnailLease = { promise: Promise<ImageThumbnail>; release: () => void };
/** 单标签页缓存限制；正在显示的图片不强制回收，闲置条目按最近使用顺序淘汰。 */
const MAX_IDLE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 128;
const MAX_THUMBNAIL_BYTES = 8 * 1024 * 1024;
const IMMUTABLE_TTL_MS = 10 * 60_000;
const UPLOAD_PREVIEW_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
]);
/** 限制初次进入大项目时的请求/转码洪峰；队列只保留仍有消费者的任务。 */
const MAX_REQUESTS = 8;
// 给最多六次 thumbnail_busy 退避（每次最多 5 秒）保留足够时间读取响应。
const MAX_REQUEST_WAIT_MS = 45_000;
let activeRequests = 0;
const waitingRequests: Array<() => void> = [];

/** 排队期间取消立即移除；持有者释放请求槽后唤醒下一项。 */
function acquireRequestSlot(signal: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      const index = waitingRequests.indexOf(start);
      if (index >= 0) waitingRequests.splice(index, 1);
      reject(signal.reason);
    };
    const start = () => {
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) {
        cancel();
        return;
      }
      activeRequests++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeRequests--;
        waitingRequests.shift()?.();
      });
    };
    if (signal.aborted) {
      cancel();
      return;
    }
    if (activeRequests < MAX_REQUESTS) start();
    else {
      waitingRequests.push(start);
      signal.addEventListener('abort', cancel, { once: true });
    }
  });
}

/** 单个缩略图请求、引用和对象 URL 的生命周期。 */
type CacheEntry = {
  key: string;
  promise: Promise<ImageThumbnail>;
  abort: AbortController;
  refs: number;
  bytes: number;
  objectUrl?: string;
  expiresAt: number;
  usedAt: number;
};
/** 包括 TTL 替换后仍被组件引用的旧条目；退出账户必须撤销所有 URL。 */
const liveEntries = new Set<CacheEntry>();
const cache = new Map<string, CacheEntry>();
let generation = getAuthSessionGeneration();
let unsubscribeAuth: (() => void) | undefined;

/** 仅加载同源海报。版本号由服务端校验，历史版本没有海报时绝不回退下载原片。 */
export function getVideoPosterSource(asset: Asset): ImageThumbnailSource | null {
  if (asset.mediaType !== 'video' || !asset.contentUrl) return null;
  const original = resolveUploadUrl(asset.contentUrl, API_BASE_URL);
  if (!isApiOriginUrl(original, API_BASE_URL, window.location.href)) return null;
  const { pathname } = new URL(original, window.location.href);
  const match = /^\/v1\/assets\/([^/]+)(?:\/versions\/([1-9]\d*))?\/content$/.exec(pathname);
  if (!match || match[1] !== encodeURIComponent(asset.id)) return null;
  const version = match[2] ? Number(match[2]) : asset.latestVersion;
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) return null;
  const query = version
    ? `?version=${version}`
    : asset.sha256
      ? `?v=${encodeURIComponent(asset.sha256)}`
      : '';
  return {
    url: resolveUploadUrl(`/v1/assets/${match[1]}/derivatives/poster${query}`, API_BASE_URL),
    immutable: false,
  };
}

/**
 * 仅应用内图片原文件可派生缩略图；外部 URL、data/blob 和显式衍生图保持原行为。
 * @returns 同一资产版本的统一地址；不支持的来源返回 null，不把凭据写入缓存键。
 */
export function getImageThumbnailSource(asset: Asset): ImageThumbnailSource | null {
  if (asset.mediaType !== 'image' || !asset.contentUrl) return null;
  const original = resolveUploadUrl(asset.contentUrl, API_BASE_URL);
  if (!isApiOriginUrl(original, API_BASE_URL, window.location.href)) return null;
  const parsed = new URL(original, window.location.href);
  const basePath = `/v1/assets/${encodeURIComponent(asset.id)}`;
  const match = /^\/v1\/assets\/([^/]+)(?:\/versions\/([1-9]\d*))?\/content$/.exec(parsed.pathname);
  if (!match || match[1] !== encodeURIComponent(asset.id)) return null;
  const version = match[2] ? Number(match[2]) : asset.latestVersion;
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) return null;
  const path = version
    ? `${basePath}/versions/${version}/derivatives/thumbnail`
    : `${basePath}/derivatives/thumbnail`;
  const revision = !version && asset.sha256 ? `?v=${asset.sha256}` : '';
  return { url: resolveUploadUrl(`${path}${revision}`, API_BASE_URL), immutable: !!version };
}

/**
 * 将资源索引已知的图片版本固定为原文件地址，保证小图、Dialog 和下载读取同一版本。
 * 显式版本、外部地址和无版本的旧资源地址不改写；返回只读副本，不更新持久化资产。
 * 素材目录只能补充同一版本的图片 MIME，不能把最新版本的元数据套到历史图片上。
 */
export function resolveOriginalImageAsset(asset: Asset, knownAsset?: Asset): Asset {
  const version = imageContentVersion(asset);
  const knownVersion = knownAsset && imageContentVersion(knownAsset);
  const sameVersion =
    version !== undefined && knownVersion !== undefined
      ? version === knownVersion
      : version === undefined && asset.contentUrl === knownAsset?.contentUrl;
  const resolved =
    asset.mediaType === 'image' &&
    knownAsset?.id === asset.id &&
    knownAsset.mediaType === 'image' &&
    knownAsset.mimeType.toLowerCase().startsWith('image/') &&
    sameVersion
      ? { ...asset, mimeType: knownAsset.mimeType }
      : asset;
  const source = getImageThumbnailSource(resolved);
  if (!source?.immutable || /\/versions\/[1-9]\d*\/content(?:$|\?)/.test(resolved.contentUrl))
    return resolved;
  return { ...resolved, contentUrl: source.url.replace(/\/derivatives\/thumbnail$/, '/content') };
}

/** URL 中的固定版本优先，目录 latestVersion 只能用于未冻结的地址。 */
function imageContentVersion(asset: Asset): number | undefined {
  const match = /\/versions\/([1-9]\d*)\/content(?:$|[?#])/.exec(asset.contentUrl);
  return match ? Number(match[1]) : asset.latestVersion;
}

/** 回收 URL 和未完成的网络请求；引用计数由持有者负责，不修改资产数据。 */
function dispose(entry: CacheEntry): void {
  liveEntries.delete(entry);
  entry.abort.abort(new DOMException('缩略图请求已取消', 'AbortError'));
  if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
  entry.objectUrl = undefined;
}

/** 退出或切换账户立即清空，迟到的旧账户响应不得进入新缓存。 */
export function clearImageThumbnailCache(): void {
  for (const entry of liveEntries) dispose(entry);
  cache.clear();
  generation = getAuthSessionGeneration();
}

function syncThumbnailAuth(): void {
  if (!unsubscribeAuth)
    unsubscribeAuth = subscribeAuthSession(() => {
      if (generation !== getAuthSessionGeneration()) clearImageThumbnailCache();
    });
  if (generation !== getAuthSessionGeneration()) clearImageThumbnailCache();
}

/** 永久删除指定素材后立即清理其前端缩略图缓存及 Blob URL。 */
export function evictImageThumbnailAsset(assetId: string): void {
  if (!assetId) return;
  const marker = `/v1/assets/${encodeURIComponent(assetId)}/`;
  for (const entry of liveEntries) {
    if (!entry.key.includes(marker)) continue;
    if (cache.get(entry.key) === entry) cache.delete(entry.key);
    dispose(entry);
  }
}

/** 淘汰过期和超过容量的闲置缓存；不撤销组件正在使用的 URL。 */
function prune(): void {
  let bytes = [...liveEntries].reduce((sum, entry) => sum + entry.bytes, 0);
  const idle = [...cache.entries()]
    .filter(([, entry]) => entry.refs === 0)
    .sort((a, b) => a[1].usedAt - b[1].usedAt);
  for (const [key, entry] of idle) {
    if (entry.expiresAt > Date.now() && cache.size <= MAX_ENTRIES && bytes <= MAX_IDLE_BYTES)
      continue;
    bytes -= entry.bytes;
    cache.delete(key);
    dispose(entry);
  }
}

/** 可取消等待；同一槽位退避，防止服务端繁忙时把后续图片逐项打成失败。 */
function waitForRetry(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, delay);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

/** 只重试明确的转码繁忙 GET，最多六次；其他失败保持原错误，不重试原文件或供应商请求。 */
async function fetchThumbnail(
  source: ImageThumbnailSource,
  retry: number,
  signal: AbortSignal,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const response = await apiFetch(source.url, {
      signal,
      cache: retry > 0 ? 'reload' : source.immutable ? 'default' : 'no-cache',
    });
    signal.throwIfAborted();
    if (response.status !== 503 || attempt >= 6) return response;
    const error = (await response
      .clone()
      .json()
      .catch(() => null)) as { code?: string } | null;
    if (error?.code !== 'thumbnail_busy') return response;
    const retryAfter = response.headers.get('retry-after');
    const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : 1;
    const delay = Math.min(5000, Math.max(seconds * 1000, 500 * 2 ** attempt));
    await waitForRetry(delay, signal);
  }
}

async function readThumbnail(source: ImageThumbnailSource, retry: number, signal: AbortSignal) {
  const response = await fetchThumbnail(source, retry, signal);
  signal.throwIfAborted();
  if (!response.ok) throw new Error(`缩略图读取失败（${response.status}），原文件未受影响`);
  const blob = await response.blob();
  signal.throwIfAborted();
  if (!blob.type.startsWith('image/') || blob.size === 0 || blob.size > MAX_THUMBNAIL_BYTES)
    throw new Error('缩略图内容无效，请重试；原文件未受影响');
  return { response, blob };
}

/** 仅保留已知的有效原图像素值。 */
function readImageDimension(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 上传确认后复用当前文件预览；已知尺寸很小的原图仍可直接预热。 */
export function primeUploadedImageThumbnail(
  asset: Asset,
  file: File,
  authGeneration: number,
): void {
  if (
    authGeneration !== getAuthSessionGeneration() ||
    asset.status !== 'ready' ||
    file.size === 0 ||
    file.size !== asset.sizeBytes ||
    !UPLOAD_PREVIEW_TYPES.has(file.type) ||
    file.type !== asset.mimeType.toLowerCase() ||
    typeof window === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof URL.revokeObjectURL !== 'function'
  )
    return;

  const source = getImageThumbnailSource(asset);
  if (!source?.immutable) return;
  if (asset.latestVersion !== undefined && imageContentVersion(asset) !== asset.latestVersion)
    return;

  syncThumbnailAuth();
  const key = `${source.url}:0`;
  if (cache.has(key)) return;

  const local = getPreparedUploadImage(file, authGeneration);
  const originalWidth = readImageDimension(asset.metadata?.width) ?? local?.originalWidth;
  const originalHeight = readImageDimension(asset.metadata?.height) ?? local?.originalHeight;
  const smallOriginal =
    originalWidth && originalHeight
      ? Math.max(originalWidth, originalHeight) <= 2048 &&
        originalWidth * originalHeight <= 2_500_000
      : typeof createImageBitmap !== 'function' && file.size <= UPLOAD_PREVIEW_FAST_BYTES;
  const blob = local?.blob ?? (smallOriginal ? file : undefined);
  if (!blob || blob.size > MAX_THUMBNAIL_BYTES) return;
  let objectUrl: string;
  try {
    objectUrl = URL.createObjectURL(blob);
  } catch {
    // 上传已完成。对象 URL 不可用时，组件照常请求服务端缩略图。
    return;
  }

  const now = Date.now();
  const entry: CacheEntry = {
    key,
    promise: Promise.resolve({
      url: objectUrl,
      originalWidth,
      originalHeight,
    }),
    abort: new AbortController(),
    refs: 0,
    bytes: blob.size,
    objectUrl,
    expiresAt: now + IMMUTABLE_TTL_MS,
    usedAt: now,
  };
  liveEntries.add(entry);
  cache.set(key, entry);
  prune();
}

/**
 * 合并同账户、同版本、同重试代次的请求，使用 Blob URL 让节点和资源栏复用展示图。
 * @param source 经过来源检查的缩略图地址。
 * @param retry 用户重试代次；避开损坏的浏览器响应和旧 Blob。
 * @returns 请求及幂等释放函数；失败不进入缓存，后续调用可重新请求。
 * @throws HTTP 失败、非图片、空内容、超限内容或账户切换时请求拒绝；不降级加载原图。
 */
export function acquireImageThumbnail(
  source: ImageThumbnailSource,
  retry = 0,
): ImageThumbnailLease {
  syncThumbnailAuth();
  const key = `${source.url}:${retry}`;
  let entry = cache.get(key);
  if (entry && entry.expiresAt <= Date.now()) {
    cache.delete(key);
    if (entry.refs === 0) dispose(entry);
    entry = undefined;
  }
  if (!entry) {
    const currentGeneration = generation;
    const next: CacheEntry = {
      key,
      abort: new AbortController(),
      refs: 0,
      bytes: 0,
      usedAt: Date.now(),
      expiresAt: Infinity,
      promise: Promise.resolve({ url: '' }),
    };
    liveEntries.add(next);
    next.promise = (async () => {
      const { signal } = next.abort;
      const releaseSlot = await acquireRequestSlot(signal);
      try {
        const { response, blob } = await withAssetReadTimeout(
          next.abort,
          MAX_REQUEST_WAIT_MS,
          '缩略图读取超时，请重新加载',
          (signal) => readThumbnail(source, retry, signal),
        );
        signal.throwIfAborted();
        if (currentGeneration !== getAuthSessionGeneration())
          throw new DOMException('缩略图请求已取消', 'AbortError');
        next.objectUrl = URL.createObjectURL(blob);
        next.bytes = blob.size;
        next.expiresAt = Date.now() + (source.immutable ? IMMUTABLE_TTL_MS : 30_000);
        prune();
        return {
          url: next.objectUrl,
          originalWidth: readImageDimension(Number(response.headers.get('x-original-width'))),
          originalHeight: readImageDimension(Number(response.headers.get('x-original-height'))),
        };
      } finally {
        releaseSlot();
      }
    })().catch((error: unknown) => {
      if (cache.get(key) === next) cache.delete(key);
      dispose(next);
      throw error;
    });
    cache.set(key, next);
    entry = next;
  }
  const current = entry;
  current.refs++;
  current.usedAt = Date.now();
  prune();
  let released = false;
  return {
    promise: current.promise,
    release: () => {
      if (released) return;
      released = true;
      current.refs--;
      current.usedAt = Date.now();
      if (current.refs === 0 && cache.get(key) !== current) dispose(current);
      else if (current.refs === 0 && !current.objectUrl) {
        // 严格模式会立即重新挂载；微任务内复核引用，避免取消共享请求。
        queueMicrotask(() => {
          if (current.refs !== 0 || current.objectUrl) return;
          if (cache.get(key) === current) cache.delete(key);
          dispose(current);
        });
      }
      prune();
    },
  };
}
