import { getAuthSessionGeneration, readAuthSession, subscribeAuthSession } from '../auth-client';
import { API_BASE_URL } from './contracts';
import { MediaBlob } from './media-blob';
import {
  clearDiskVideos,
  MAX_DISK_VIDEO_BYTES,
  prepareDiskVideoCache,
  readDiskVideo,
  touchDiskVideo,
  writeDiskVideo,
} from './video-disk-cache';

// 完整原画可进入 IndexedDB。当前标签只保留有界的近期视频与连续分段。
const MAX_TOTAL = 256 * 1024 * 1024;
const WORKER = '/canvas-video.js';
const CDN_START_TIMEOUT_MS = 2500;
const CDN_IDLE_TIMEOUT_MS = 5000;
type Quality = 'original' | 'preview';
type Route = {
  path: string;
  url: string;
  key: string;
  expiresAt: number;
  source: 'upstream' | 'storage' | 'proxy';
  expectedSize?: number;
  diskKey?: string;
  previewSignal?: AbortSignal;
};
type Entry = { blob: Blob; total: number; until: number; path: string };
const routes = new Map<string, Route>();
const videos = new Map<string, Entry>();
const failedUpstreams = new Map<string, number>();
let cacheGeneration = 0;
// 超出本页复用上限的原画只经浏览器 Blob 分块暂存，同时最多组装一个。
let largePartial: Entry | undefined;
let largeRead = false;
let largeTimer: ReturnType<typeof setTimeout> | undefined;
let channel: BroadcastChannel | undefined;
let reserved = 0;
let generation = getAuthSessionGeneration();
let session = new AbortController();
let initialized = false;
let observingSession = false;
let registration: Promise<boolean> | undefined;
let warming = false;

function clearLocalCopies() {
  cacheGeneration++;
  videos.clear();
  largePartial = undefined;
  clearTimeout(largeTimer);
}

/** 下载开始时读取代次，避免清理后将先前的下载重新写入。 */
export function videoCacheGeneration() {
  return cacheGeneration;
}

export async function clearVideoCache(): Promise<boolean> {
  clearLocalCopies();
  try {
    channel?.postMessage('clear');
  } catch {
    // 即使其他页面收不到通知，也照常清理共享磁盘库。
  }
  return clearDiskVideos();
}

function syncSession() {
  if (!observingSession) {
    // 刷新页面后首次恢复登录与主动切换账号分开处理。
    generation = getAuthSessionGeneration();
    subscribeAuthSession(syncSession);
    observingSession = true;
    return;
  }
  if (generation === getAuthSessionGeneration()) return;
  generation = getAuthSessionGeneration();
  session.abort();
  session = new AbortController();
  routes.clear();
  failedUpstreams.clear();
  clearLocalCopies();
  if ('indexedDB' in globalThis) void clearDiskVideos();
}

// 刷新后还没有再次播放便退出时，也要清掉上次访问留下的原画。
if (typeof window !== 'undefined' && 'indexedDB' in window) {
  syncSession();
  try {
    channel = new window.BroadcastChannel('multimodal-canvas-video-cache');
    channel.onmessage = (event) => {
      if (event.data === 'clear') clearLocalCopies();
    };
  } catch {
    // 不支持跨页通知时，磁盘库仍由所有标签共享。
  }
}

/** 同页播放和下载共用失败记录。只跳过原地址，重新签发的新链接可立即使用。 */
export function upstreamUnavailable(url: string): boolean {
  syncSession();
  const until = failedUpstreams.get(url);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  failedUpstreams.delete(url);
  return false;
}

export function noteUpstreamFailure(url: string, status?: number) {
  const permanent = status === 403 || status === 404 || status === 410;
  if (failedUpstreams.get(url) === Infinity) return;
  if (failedUpstreams.size >= 128) failedUpstreams.delete(failedUpstreams.keys().next().value!);
  failedUpstreams.set(url, permanent ? Infinity : Date.now() + 60_000);
}

function prune(bytes = 0) {
  const now = Date.now();
  for (const [path, route] of routes) if (route.expiresAt <= now) routes.delete(path);
  let used = reserved + bytes;
  for (const [key, entry] of videos) {
    if (entry.until <= now) videos.delete(key);
    else used += entry.blob.size;
  }
  for (const [key, entry] of videos) {
    if (used <= MAX_TOTAL && videos.size <= 12) break;
    used -= entry.blob.size;
    videos.delete(key);
  }
  return used <= MAX_TOTAL;
}

function workerActive() {
  const controller = navigator.serviceWorker.controller;
  return !!controller && controller.scriptURL === new URL(WORKER, location.origin).href;
}

/** 同一页面只预备一次，不申请任何素材授权或读取视频。 */
export function warmVideoReplay() {
  if (warming || document.hidden || !window.isSecureContext) return;
  warming = true;
  prepareDiskVideoCache();
  void prepareVideoReplay();
}

/** 其它站点控制器、非安全上下文或浏览器限制均保留原生播放。 */
export function prepareVideoReplay(): Promise<boolean> {
  // 隐私模式和嵌入页面可能在读取 navigator.serviceWorker 时同步拒绝访问。
  try {
    return ensureVideoWorker();
  } catch {
    return Promise.resolve(false);
  }
}

function ensureVideoWorker(): Promise<boolean> {
  if (
    !window.isSecureContext ||
    !navigator.serviceWorker ||
    !window.TransformStream ||
    !AbortSignal.any ||
    !crypto.randomUUID ||
    (navigator.serviceWorker.controller && !workerActive())
  )
    return Promise.resolve(false);
  if (!initialized) {
    // 部分浏览器支持流式 fetch，但不支持把流交给 Service Worker。
    try {
      const probe = new ReadableStream({
        start(sink) {
          sink.close();
        },
      });
      structuredClone(probe, { transfer: [probe] });
    } catch {
      return Promise.resolve(false);
    }
    navigator.serviceWorker.addEventListener('message', onRead);
    initialized = true;
  }
  if (workerActive()) return Promise.resolve(true);
  if (!registration) {
    registration = (async () => {
      const current = await navigator.serviceWorker.getRegistration('/');
      if (
        current &&
        [current.active, current.waiting, current.installing].some(
          (worker) => worker && worker.scriptURL !== new URL(WORKER, location.origin).href,
        )
      )
        return false;
      await navigator.serviceWorker.register(WORKER, { scope: '/' });
      if (workerActive()) return true;
      return new Promise<boolean>((resolve) => {
        const finish = () => {
          clearTimeout(timeout);
          navigator.serviceWorker.removeEventListener('controllerchange', finish);
          resolve(workerActive());
        };
        const timeout = setTimeout(finish, 1000);
        navigator.serviceWorker.addEventListener('controllerchange', finish);
      });
    })().catch(() => false);
  }
  return Promise.race([
    registration,
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 400)),
  ]);
}

function cacheKey(assetId: string, version: number, quality: Quality) {
  return JSON.stringify([assetId, version, quality]);
}

function scopedKey(key: string) {
  if (!('indexedDB' in globalThis)) return;
  const user = readAuthSession()?.user;
  return user?.id ? JSON.stringify([API_BASE_URL, user.id, user.role, key]) : undefined;
}

// 本地库被其它标签页占用时，不让播放器或下载一直等锁。
async function fromDisk(key: string, expectedSize: number | undefined, signal: AbortSignal) {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const blob = await Promise.race([
      readDiskVideo(key, AbortSignal.any([signal, stop.signal])),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          stop.abort();
          resolve(undefined);
        }, 500);
      }),
    ]);
    if (
      !signal.aborted &&
      blob?.size &&
      blob.size <= MAX_DISK_VIDEO_BYTES &&
      blob.type.startsWith('video/') &&
      (!expectedSize || blob.size === expectedSize)
    )
      return blob;
  } finally {
    clearTimeout(timer);
  }
}

function publicUpstream(source: URL) {
  return (
    source.protocol === 'https:' &&
    source.origin !== location.origin &&
    !source.username &&
    !source.password &&
    !source.hash &&
    !source.port &&
    source.hostname.includes('.') &&
    !/(?:\d|\.local|\.internal|\.localhost)\.?$/i.test(source.hostname)
  );
}

const ossMediaHost =
  /^[a-z\d][a-z\d-]{1,61}[a-z\d]\.s3\.oss-(cn-(?:hangzhou|hongkong))\.aliyuncs\.com$/;

/** 浏览器仅使用 API 核发且未过期的 OSS 读取地址，OSS 仍独立核验签名。 */
export function ossMediaReadExpiry(url: URL, authorizedUntil: number, now = Date.now()) {
  const region = ossMediaHost.exec(url.hostname)?.[1];
  if (
    !region ||
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.href.includes('#') ||
    url.pathname === '/' ||
    !Number.isFinite(authorizedUntil) ||
    authorizedUntil <= now
  )
    return;
  const query = url.searchParams;
  const params = [
    'X-Amz-Algorithm',
    'X-Amz-Credential',
    'X-Amz-Date',
    'X-Amz-Expires',
    'X-Amz-SignedHeaders',
    'X-Amz-Signature',
  ];
  if (params.some((name) => query.getAll(name).length !== 1)) return;
  const stamp = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(query.get('X-Amz-Date') ?? '');
  const ttl = query.get('X-Amz-Expires') ?? '';
  const [keyId, ...scope] = (query.get('X-Amz-Credential') ?? '').split('/');
  if (
    !stamp ||
    !/^[1-9]\d{0,2}$/.test(ttl) ||
    Number(ttl) > 900 ||
    !/^[a-z\d]{16,128}$/i.test(keyId) ||
    scope.join('/') !== `${stamp[0].slice(0, 8)}/${region}/s3/aws4_request` ||
    query.get('X-Amz-Algorithm') !== 'AWS4-HMAC-SHA256' ||
    query.get('X-Amz-SignedHeaders') !== 'host' ||
    !/^[a-f\d]{64}$/i.test(query.get('X-Amz-Signature') ?? '')
  )
    return;
  const [, year, month, day, hour, minute, second] = stamp;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const signedAt = Date.parse(iso);
  if (
    !Number.isFinite(signedAt) ||
    signedAt > now + 60_000 ||
    new Date(signedAt).toISOString() !== iso
  )
    return;
  const expiresAt = Math.min(authorizedUntil, signedAt + Number(ttl) * 1000);
  if (expiresAt > now) return expiresAt;
}

/** 短时播放只注册本页随机路由，不借用正式资产 ID，不写入原画缓存。 */
export function registerRunPreview(url: string, expiresAt: number, signal: AbortSignal) {
  syncSession();
  prune();
  if (
    signal.aborted ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now() ||
    routes.size >= 256
  )
    return;
  let source: URL;
  try {
    source = new URL(url);
  } catch {
    return;
  }
  if (!publicUpstream(source) || upstreamUnavailable(source.href)) return;
  const path = '/_canvas-video/' + crypto.randomUUID();
  routes.set(path, {
    path,
    key: path,
    url: source.href,
    source: 'upstream',
    expiresAt,
    previewSignal: signal,
  });
  signal.addEventListener('abort', () => routes.delete(path), { once: true });
  return path;
}

/** 调用方已获得固定版本的读取授权。每次授权分配独立入口，绝不把地址写回画布。 */
export function videoReplayUrl(input: {
  assetId: string;
  version: number;
  quality: Quality;
  url: string;
  expiresAt: number;
  upstream: boolean;
  sizeBytes: number;
}): string | undefined {
  syncSession();
  prune();
  if (
    !Number.isSafeInteger(input.version) ||
    input.version < 1 ||
    !Number.isFinite(input.expiresAt) ||
    input.expiresAt <= Date.now() ||
    routes.size >= 256
  )
    return;
  let source: URL;
  try {
    source = new URL(input.url, window.location.href);
  } catch {
    return;
  }
  if (source.username || source.password || source.hash) return;
  let expiresAt = input.expiresAt;
  if (input.upstream) {
    if (!publicUpstream(source) || input.quality !== 'original' || input.version !== 1) return;
  } else if (source.origin !== location.origin) {
    const storageExpiry = ossMediaReadExpiry(source, expiresAt);
    if (storageExpiry === undefined) return;
    expiresAt = storageExpiry;
  } else {
    const suffix = input.quality === 'original' ? 'content' : 'preview';
    if (
      !source.searchParams.has('access_token') ||
      source.pathname !==
        '/v1/assets/' +
          encodeURIComponent(input.assetId) +
          '/versions/' +
          input.version +
          '/' +
          suffix
    )
      return;
  }
  const path = '/_canvas-video/' + crypto.randomUUID();
  const key = cacheKey(input.assetId, input.version, input.quality);
  routes.set(path, {
    path,
    key,
    diskKey: input.quality === 'original' ? scopedKey(key) : undefined,
    url: source.href,
    source: input.upstream ? 'upstream' : source.origin === location.origin ? 'proxy' : 'storage',
    expiresAt,
    expectedSize: input.quality === 'original' && input.sizeBytes > 0 ? input.sizeBytes : undefined,
  });
  return path;
}

/** 下载端须先取得同版本的新授权。绝不把低清预览当作原画。 */
export function authorizedOriginal(assetId: string, version: number): Blob | undefined {
  syncSession();
  prune();
  const key = cacheKey(assetId, version, 'original');
  const entry = videos.get(key);
  if (!entry || entry.blob.size !== entry.total) return;
  videos.delete(key);
  videos.set(key, entry);
  return entry.blob;
}

export function hasReplayOriginal(assetId: string, version: number): boolean {
  syncSession();
  prune();
  const entry = videos.get(cacheKey(assetId, version, 'original'));
  return !!entry && entry.blob.size === entry.total;
}

/** 仅在下载已获本站同版原件授权后调用，迟到的旧账号响应不可使用。 */
export async function cachedDownload(
  assetId: string,
  version: number,
  expectedSize?: number,
  signal?: AbortSignal,
) {
  const hit = authorizedOriginal(assetId, version);
  const key = scopedKey(cacheKey(assetId, version, 'original'));
  if (hit && (!expectedSize || hit.size === expectedSize)) {
    if (key) void touchDiskVideo(key, session.signal);
    return hit;
  }
  if (!key) return;
  return fromDisk(
    key,
    expectedSize,
    signal ? AbortSignal.any([session.signal, signal]) : session.signal,
  );
}

/** 下载已完整接收的原件也可供下次播放。仅供本站已验证的固定视频版本使用。 */
export function cacheDownloadedVideo(assetId: string, version: number, blob: Blob) {
  if (!blob.size || blob.size > MAX_DISK_VIDEO_BYTES || !blob.type.startsWith('video/')) return;
  syncSession();
  const key = scopedKey(cacheKey(assetId, version, 'original'));
  if (key) void writeDiskVideo(key, blob, session.signal);
}

function replay(blob: Blob, range: string | null) {
  let start = 0;
  let end = blob.size - 1;
  const headers = new Headers({
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-store',
    'content-type': blob.type,
  });
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
    if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416 });
    start = match[1] ? Number(match[1]) : Math.max(0, blob.size - Number(match[2]));
    if (match[1] && match[2]) end = Math.min(Number(match[2]), end);
    if (start > end || start >= blob.size)
      return new Response(null, {
        status: 416,
        headers: { 'content-range': 'bytes */' + blob.size },
      });
    headers.set('content-range', 'bytes ' + start + '-' + end + '/' + blob.size);
  }
  headers.set('content-length', String(end - start + 1));
  return new Response(blob.slice(start, end + 1, blob.type), {
    status: range ? 206 : 200,
    headers,
  });
}

/** 只合并同一授权入口顺序到达且无间隙的完整分段。跳播和取消不会把残片变成成片。 */
function remember(route: Route, offset: number, total: number, part: Blob) {
  const large = total > MAX_TOTAL;
  const old = large ? largePartial : videos.get(route.key);
  if (old && old.blob.size === old.total) return;
  if (
    offset !== 0 &&
    (!old ||
      old.path !== route.path ||
      old.total !== total ||
      old.blob.size !== offset ||
      old.blob.type !== part.type)
  )
    return;
  const blob = old && offset ? new Blob([old.blob, part], { type: part.type }) : part;
  const entry = {
    blob,
    total,
    path: route.path,
    until: blob.size === total ? Infinity : Date.now() + 120_000,
  };
  if (large) {
    clearTimeout(largeTimer);
    largePartial = blob.size === total ? undefined : entry;
    if (largePartial)
      largeTimer = setTimeout(() => {
        largePartial = undefined;
      }, 120_000);
  } else {
    videos.delete(route.key);
    videos.set(route.key, entry);
  }
  if (blob.size === total && route.diskKey) {
    void writeDiskVideo(route.diskKey, blob, session.signal);
  }
}

/** 在播放器请求下一块时才开始计时，暂停导致的背压不算作网络卡顿。 */
function watchUpstream(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  controller: AbortController,
  firstByteDeadline?: number,
  onTimeout?: () => void,
) {
  const reader = body.getReader();
  let started = false;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(sink) {
      const budget =
        firstByteDeadline === undefined
          ? 10_000
          : started
            ? CDN_IDLE_TIMEOUT_MS
            : Math.max(0, firstByteDeadline - performance.now());
      const timer = setTimeout(() => {
        if (!controller.signal.aborted) onTimeout?.();
        controller.abort();
      }, budget);
      try {
        const { value, done } = await reader.read();
        if (done) sink.close();
        else {
          if (value.byteLength) started = true;
          sink.enqueue(value);
        }
      } finally {
        clearTimeout(timer);
      }
    },
    cancel() {
      controller.abort();
      return reader.cancel().catch(() => {});
    },
  });
}

/** 播放器与缓存共享同一次网络读取，避免再发起整片下载。 */
async function readVideo(route: Route, range: string | null) {
  const start = performance.now();
  const epoch = cacheGeneration;
  const hit = videos.get(route.key);
  if (
    hit &&
    hit.blob.size === hit.total &&
    (!route.expectedSize || hit.total === route.expectedSize)
  ) {
    videos.delete(route.key);
    videos.set(route.key, hit);
    if (route.diskKey) void touchDiskVideo(route.diskKey, session.signal);
    recordRead('memory', start, hit.blob.size);
    return replay(hit.blob, range);
  }
  const active = session.signal;
  if (route.diskKey && !hit && largePartial?.path !== route.path) {
    const stored = await fromDisk(route.diskKey, route.expectedSize, active);
    active.throwIfAborted();
    if (route.expiresAt <= Date.now()) throw new Error('视频授权过期');
    if (stored) {
      recordRead('disk', start, stored.size);
      return replay(stored, range);
    }
  }
  const upstream = route.source === 'upstream';
  if (upstream && upstreamUnavailable(route.url)) throw new Error('视频来源暂不可用');
  const failed = (status?: number) => {
    if (upstream && !active.aborted && !route.previewSignal) noteUpstreamFailure(route.url, status);
  };
  const controller = new AbortController();
  const signal = AbortSignal.any([
    active,
    controller.signal,
    ...(route.previewSignal ? [route.previewSignal] : []),
  ]);
  // 未归档时还不知道文件总长。首次从头播放用流式 GET，避免依赖跨域暴露 Content-Range。
  if (route.previewSignal && range === 'bytes=0-') range = null;
  const deadline =
    route.source === 'upstream' ? performance.now() + CDN_START_TIMEOUT_MS : undefined;
  const timeout = setTimeout(
    () => controller.abort(),
    deadline === undefined ? 15000 : CDN_START_TIMEOUT_MS,
  );
  let response: Response;
  try {
    response = await fetch(route.url, {
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal,
      headers: range ? { Range: range } : {},
    });
  } catch (error) {
    failed();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok || !response.body || ![200, 206].includes(response.status)) {
    failed(response.status);
    void response.body?.cancel().catch(() => {});
    throw new Error('视频读取失败');
  }
  const mime = response.headers.get('content-type')?.split(';')[0] ?? '';
  const declaredLength = Number(response.headers.get('content-length'));
  // 跨域 CDN 可能没有暴露 Content-Range。仅在从零读取且与已归档长度精确相同时补齐。
  const span =
    response.headers.get('content-range') ??
    (response.status === 206 &&
    range === 'bytes=0-' &&
    declaredLength > 0 &&
    route.expectedSize === declaredLength
      ? 'bytes 0-' + (declaredLength - 1) + '/' + declaredLength
      : null);
  const interval = span?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
  const offset = interval ? Number(interval[1]) : 0;
  // 部分 CDN 只给 Content-Range 或按块传输。只有实际收齐同版声明的字节才提交缓存。
  const length =
    declaredLength || (interval ? Number(interval[2]) - offset + 1 : (route.expectedSize ?? 0));
  const total = interval ? Number(interval[3]) : length;
  if (
    (response.status === 206 &&
      (!interval ||
        Number(interval[2]) < offset ||
        Number(interval[2]) >= total ||
        (length && Number(interval[2]) - offset + 1 !== length))) ||
    (route.source === 'upstream' &&
      (!mime.startsWith('video/') ||
        (route.expectedSize && total > 0 && total !== route.expectedSize)))
  ) {
    failed();
    void response.body.cancel().catch(() => {});
    throw new Error('视频响应不匹配');
  }
  const headers = new Headers({ 'cache-control': 'private, no-store', 'accept-ranges': 'bytes' });
  for (const key of ['content-type', 'content-length', 'content-range']) {
    const value = response.headers.get(key);
    if (value) headers.set(key, value);
  }
  if (span) headers.set('content-range', span);
  recordRead(route.source, start, length);
  let body =
    route.source !== 'proxy'
      ? watchUpstream(response.body, controller, deadline, failed)
      : response.body;
  const large = total > MAX_TOTAL;
  const partial = large ? largePartial : hit;
  if (
    !route.previewSignal &&
    epoch === cacheGeneration &&
    (response.status === 206 || !span) &&
    Number.isSafeInteger(length) &&
    length > 0 &&
    total <= MAX_DISK_VIDEO_BYTES &&
    (offset === 0 || (partial?.path === route.path && partial.blob.size === offset)) &&
    (!route.expectedSize || total === route.expectedSize) &&
    mime.startsWith('video/') &&
    (large ? route.diskKey && !largeRead : prune(length))
  ) {
    if (large) {
      largeRead = true;
      if (!offset) largePartial = undefined;
    } else reserved += length;
    const chunks = new MediaBlob();
    let received = 0;
    const stream = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, sink) {
        received += chunk.byteLength;
        if (epoch === cacheGeneration && received <= length) chunks.append(chunk);
        sink.enqueue(chunk);
      },
      flush() {
        if (epoch === cacheGeneration && !signal.aborted && received === length) {
          remember(route, offset, total, chunks.finish(mime));
        }
      },
    });
    void body
      .pipeTo(stream.writable, { signal })
      .catch(() => {})
      .finally(() => {
        if (large) largeRead = false;
        else reserved -= length;
      });
    body = stream.readable;
  }
  return new Response(body, { status: response.status, headers });
}

// 只在本页性能面板提供最近一次各线路的响应头耗时和字节数，不收集请求地址或资产身份。
function recordRead(source: 'memory' | 'disk' | Route['source'], start: number, bytes: number) {
  try {
    const name = 'canvas.video.' + source;
    performance.clearMeasures(name);
    performance.measure(name, { start, detail: { bytes } });
  } catch {
    // 可选诊断不影响播放。
  }
}

function onRead(event: MessageEvent) {
  if (
    !event.source ||
    event.source !== navigator.serviceWorker.controller ||
    event.data?.type !== 'canvas-video-read' ||
    !event.ports[0]
  )
    return;
  syncSession();
  prune();
  const port = event.ports[0];
  const route = routes.get(event.data.path);
  const active = session.signal;
  void (async () => {
    try {
      if (!route) throw new Error('视频授权过期');
      const response = await readVideo(route, event.data.range);
      active.throwIfAborted();
      const { status, body, headers } = response;
      port.postMessage({ status, body, headers: Object.fromEntries(headers) }, body ? [body] : []);
    } catch {
      // 跨域读取不可用时，从头播放可以交给视频元素处理不透明响应。
      if (
        event.data.nativePreview === true &&
        (!event.data.range || event.data.range === 'bytes=0-') &&
        route?.previewSignal &&
        !route.previewSignal.aborted &&
        !active.aborted &&
        route.expiresAt > Date.now() &&
        route.source === 'upstream' &&
        publicUpstream(new URL(route.url))
      ) {
        port.postMessage({ previewUrl: route.url });
        return;
      }
      port.postMessage({ status: 502 });
    } finally {
      port.close();
    }
  })();
}
