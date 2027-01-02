import { Alert, Button as AntdButton, Typography } from 'antd';
import {
  AudioLines,
  Copy,
  Download,
  Expand,
  FileText,
  GalleryHorizontalEnd,
  LoaderCircle,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
  X,
} from 'lucide-react';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';

import type { Asset, MediaType } from '@multimodal-canvas/domain';
import {
  Button,
  Textarea,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
} from '@multimodal-canvas/ui';
import {
  apiFetch,
  getAuthSessionGeneration,
  readAuthSession,
  subscribeAuthSession,
} from '../auth-client';
import { nodeDownloadFilename, type NodeDownloadContext } from '../export-utils';
import { isApiOriginUrl, resolveUploadUrl } from '../upload-utils';
import { API_BASE_URL } from './contracts';
import { downloadNodeAsset } from './node-asset-download';
import {
  prepareVideoReplay,
  upstreamUnavailable,
  videoReplayUrl,
  warmVideoReplay,
} from './video-replay';
import { useDownloadProgress } from './use-download-progress';
import { AssetShareButton } from './AssetShareButton';
import { AssetCompression } from './AssetCompression';
import { formatAssetFileSize } from './asset-file-size';
import { ImagePreviewStage } from './ImagePreviewStage';
import { ImageComparisonCatalogContext } from './image-comparison-context';
import { ImageComparisonPicker } from './ImageComparisonPicker';
import { MediaPreviewPlayer, type VideoPlaybackMode } from './MediaPreviewPlayer';
import { NodeVideoControls, videoBuffer } from './NodeVideoControls';
import { loadCachedFrozenVideo, MAX_CACHED_VIDEO_BYTES } from './video-recreation-frames';
import {
  getImageThumbnailSource,
  getVideoPosterSource,
  resolveOriginalImageAsset,
} from './image-thumbnail-cache';
import { prefetchOriginalImage, useCachedOriginalImage } from './image-original-cache';
import { useImageThumbnail } from './use-image-thumbnail';
import { withAssetReadTimeout } from './asset-read-timeout';
import { useThumbnailVisibility } from './use-thumbnail-visibility';
import { AudioWaveform } from './AudioWaveform';
import type { AudioTrimControls } from './AudioTrimSelection';
import './artifact-preview.css';
import './video-playback-quality.css';

/** 资源预览展示方式：紧凑图标或完整内容。 */
export type AssetPreviewMode = 'compact' | 'content';
/** 资源加载结果，用于同步节点的加载和重试状态。 */
export type AssetPreviewLoadState = 'loading' | 'ready' | 'error' | 'missing';

/** 资源预览的展示、交互和加载通知配置。 */
export type AssetPreviewProps = {
  asset: Asset;
  downloadNode?: NodeDownloadContext;
  /** 画布图片和视频在画面上直接打开预览。 */
  canvasNode?: boolean;
  /** 视频节点首次播放后显示画布内播放栏。 */
  inlineVideoControls?: boolean;
  /** 运行结果即使省略了元数据，也按生成视频原画播放。 */
  preferOriginalVideo?: boolean;
  className?: string;
  interactive?: boolean;
  mode?: AssetPreviewMode;
  /** 画布和资源栏只读展示缩略图；Dialog 和下载始终保留 asset 的原文件地址。 */
  thumbnail?: boolean;
  /** 仅画布音频节点启用；资源库和弹窗仍使用原生播放器。 */
  audioWaveform?: boolean;
  audioTrim?: AudioTrimControls;
  /** 画布节点在输入编辑器打开后启用画面预览。 */
  mediaClickPreviewEnabled?: boolean;
  /** 覆盖默认点开行为；紧凑缩略图也可打开大图预览。 */
  allowOpen?: boolean;
  onLoadStateChange?: (state: AssetPreviewLoadState) => void;
  /** 图片或视频固有尺寸就绪后回调，供节点按内容适配宽高。 */
  onNaturalSize?: (width: number, height: number) => void;
  /** 双击编辑后的持久化回调；失败拒绝 Promise，编辑器保留草稿。 */
  onTextSave?: (text: string) => Promise<void>;
  /** 编辑、播放或原图预览期间通知画布保留组件；结束与卸载时释放。 */
  onInteractionChange?: (active: boolean) => void;
};

type ArtifactKind = MediaType | 'file';
type PlaybackTransition = { source: string; currentTime: number; wasPlaying: boolean };

/** 已授权地址的共享结果；只保存短期签名，不读取或缓存资源内容。 */
type AssetPlayback = 'preview' | 'original';
type AssetAccessUrl = {
  url: string;
  playback: AssetPlayback;
  expiresAt?: number;
  previewAvailable?: boolean;
};
/** 共享签名请求及其当前消费者；无消费者的未完成请求会被取消。 */
type AssetAccessUrlEntry = {
  promise: Promise<AssetAccessUrl>;
  abort: AbortController;
  refs: number;
  reusableUntil: number;
  usedAt: number;
};

/** 精确版本签名只短暂复用，且始终早于服务端声明的到期时间。 */
const ASSET_ACCESS_URL_CACHE_TTL_MS = 30_000;
const ASSET_ACCESS_URL_EXPIRY_SKEW_MS = 5_000;
const MAX_ASSET_ACCESS_URL_ENTRIES = 64;
const ASSET_ACCESS_TIMEOUT_MS = 45_000;
const VIDEO_ACCESS_TIMEOUT_MS = 12_000;
const SLOW_IMAGE_PREVIEW_MS = 8_000;
const assetAccessUrlCache = new Map<string, AssetAccessUrlEntry>();
let assetAccessUrlGeneration = getAuthSessionGeneration();
let unsubscribeAssetAccessUrlAuth: (() => void) | undefined;

/** 解析签名目标；版本或衍生类型属于服务端授权范围，查询参数不进入缓存键。 */
function assetAccessUrlRequest(
  asset: Asset,
  proxy = false,
  playback: AssetPlayback = 'original',
): {
  body: Record<string, unknown>;
  key: string;
  reusable: boolean;
} {
  const contentUrl = asset.contentUrl ?? '';
  const versionMatch = contentUrl.match(/\/versions\/(\d+)\/content(?:$|\?)/);
  const derivativeMatch = contentUrl.match(/\/derivatives\/(thumbnail|poster|waveform)(?:$|\?)/);
  const body: Record<string, unknown> = versionMatch
    ? { version: Number(versionMatch[1]) }
    : derivativeMatch
      ? { derivative: derivativeMatch[1] }
      : {};
  const scope = versionMatch
    ? `version:${versionMatch[1]}`
    : derivativeMatch
      ? `derivative:${derivativeMatch[1]}`
      : 'current';
  if (playback === 'preview') body.playback = 'preview';
  if (proxy) body.mode = 'proxy';
  return {
    body,
    key: `${getAuthSessionGeneration()}:${asset.id}:${scope}:${playback}:${proxy ? 'proxy' : 'default'}`,
    reusable: Boolean(versionMatch),
  };
}

/** 账户变化时立即丢弃全部签名并取消旧请求，避免旧账户地址留在内存或被晚到结果复用。 */
function clearAssetAccessUrlCache(): void {
  for (const entry of assetAccessUrlCache.values()) entry.abort.abort();
  assetAccessUrlCache.clear();
  assetAccessUrlGeneration = getAuthSessionGeneration();
}

/** 注册一次会话监听；普通续期不改变身份代次，因此可继续使用尚未到期的签名。 */
function ensureAssetAccessUrlSessionIsolation(): void {
  if (!unsubscribeAssetAccessUrlAuth)
    unsubscribeAssetAccessUrlAuth = subscribeAuthSession(() => {
      if (assetAccessUrlGeneration !== getAuthSessionGeneration()) clearAssetAccessUrlCache();
    });
  if (assetAccessUrlGeneration !== getAuthSessionGeneration()) clearAssetAccessUrlCache();
}

/** 淘汰过期或超过上限的闲置签名；正在使用的条目由消费者释放后再清理。 */
function pruneAssetAccessUrls(): void {
  const now = Date.now();
  const idle = [...assetAccessUrlCache.entries()]
    .filter(([, entry]) => entry.refs === 0)
    .sort((left, right) => left[1].usedAt - right[1].usedAt);
  for (const [key, entry] of idle) {
    if (entry.reusableUntil > now && assetAccessUrlCache.size <= MAX_ASSET_ACCESS_URL_ENTRIES)
      continue;
    assetAccessUrlCache.delete(key);
    entry.abort.abort();
  }
}

/** 用户明确重载时废弃该版本的旧授权，下一位消费者将共享新的签名请求。 */
function invalidateAssetAccessUrl(key: string): void {
  const entry = assetAccessUrlCache.get(key);
  if (!entry) return;
  assetAccessUrlCache.delete(key);
  if (entry.refs === 0) entry.abort.abort();
}

/**
 * 合并同账户、同资产及同版本的授权请求；成功仅短暂保留签名地址，失败不进入缓存。
 * @param asset 需要签名的受保护资源。
 * @param request 已解析的授权范围和缓存键。
 * @returns 共享 Promise 和幂等释放函数；最后消费者卸载会取消未完成请求。
 */
function acquireAssetAccessUrl(
  asset: Asset,
  request: ReturnType<typeof assetAccessUrlRequest>,
): { promise: Promise<AssetAccessUrl>; release: () => void } {
  ensureAssetAccessUrlSessionIsolation();
  const now = Date.now();
  let entry = assetAccessUrlCache.get(request.key);
  if (entry && entry.reusableUntil <= now && entry.reusableUntil !== Infinity) {
    assetAccessUrlCache.delete(request.key);
    if (entry.refs === 0) entry.abort.abort();
    entry = undefined;
  }
  if (!entry) {
    const generation = getAuthSessionGeneration();
    const next: AssetAccessUrlEntry = {
      abort: new AbortController(),
      refs: 0,
      reusableUntil: Infinity,
      usedAt: now,
      promise: Promise.resolve({ url: '', playback: 'original' }),
    };
    next.promise = withAssetReadTimeout(
      next.abort,
      asset.mediaType === 'video' ? VIDEO_ACCESS_TIMEOUT_MS : ASSET_ACCESS_TIMEOUT_MS,
      '产物访问授权超时，请重新加载',
      async (signal) => {
        const version = Number(request.body.version);
        const replayReady =
          asset.mediaType === 'video' && request.reusable ? prepareVideoReplay() : undefined;
        const grant = async (body: Record<string, unknown>) => {
          const response = await apiFetch(
            `${API_BASE_URL}/v1/assets/${encodeURIComponent(asset.id)}/access-url`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal,
            },
          );
          const result = (await response.json().catch(() => ({}))) as {
            url?: string;
            expiresAt?: string;
            playback?: AssetPlayback;
            previewAvailable?: boolean;
            source?: string;
          };
          signal.throwIfAborted();
          if (!response.ok || !result.url)
            throw new Error(`产物访问授权失败（${response.status}）`);
          if (generation !== getAuthSessionGeneration())
            throw new DOMException('产物访问授权已取消', 'AbortError');
          return { ...result, url: result.url };
        };
        let result = await grant(request.body);
        // 已失效的同一上游地址不再让播放器经历一次失败，仍为本地复用取得同版授权。
        if (result.source === 'upstream' && !request.body.mode && upstreamUnavailable(result.url)) {
          result = await grant({ ...request.body, mode: 'proxy' });
          if (result.source === 'upstream') throw new Error('无法获得视频代理地址');
        }
        let replayUrl: string | undefined;
        if (replayReady && (await replayReady)) {
          signal.throwIfAborted();
          if (generation !== getAuthSessionGeneration())
            throw new DOMException('产物访问授权已取消', 'AbortError');
          replayUrl = videoReplayUrl({
            assetId: asset.id,
            version,
            quality: result.playback === 'preview' ? 'preview' : 'original',
            url: resolveUploadUrl(result.url, API_BASE_URL),
            expiresAt: Date.parse(result.expiresAt ?? ''),
            upstream: result.source === 'upstream',
            sizeBytes: asset.latestVersion && asset.latestVersion !== version ? 0 : asset.sizeBytes,
          });
        }
        // 浏览器不支持隔离转发时，不能把需匿名请求的上游地址直接放进 video 标签。
        if (result.source === 'upstream' && !replayUrl) {
          if (!request.body.mode) result = await grant({ ...request.body, mode: 'proxy' });
          if (result.source === 'upstream') throw new Error('无法获得视频代理地址');
        }
        const serverExpiresAt = result.expiresAt ? Date.parse(result.expiresAt) : NaN;
        const reusableUntil =
          request.reusable && Number.isFinite(serverExpiresAt)
            ? Math.min(
                Date.now() + ASSET_ACCESS_URL_CACHE_TTL_MS,
                serverExpiresAt - ASSET_ACCESS_URL_EXPIRY_SKEW_MS,
              )
            : Date.now();
        next.reusableUntil = reusableUntil;
        return {
          url: replayUrl ?? resolveUploadUrl(result.url, API_BASE_URL),
          playback: (result.playback === 'preview' ? 'preview' : 'original') as AssetPlayback,
          previewAvailable: result.previewAvailable === true,
          ...(Number.isFinite(serverExpiresAt) ? { expiresAt: serverExpiresAt } : {}),
        };
      },
    )
      .catch((error: unknown) => {
        if (assetAccessUrlCache.get(request.key) === next) assetAccessUrlCache.delete(request.key);
        throw error;
      })
      .finally(() => {
        pruneAssetAccessUrls();
      });
    assetAccessUrlCache.set(request.key, next);
    entry = next;
  }
  const current = entry;
  current.refs++;
  current.usedAt = now;
  pruneAssetAccessUrls();
  let released = false;
  return {
    promise: current.promise,
    release: () => {
      if (released) return;
      released = true;
      current.refs--;
      current.usedAt = Date.now();
      if (current.refs === 0 && current.reusableUntil === Infinity) {
        // React 严格模式会同步释放并重挂载；微任务内复核可避免重复授权。
        queueMicrotask(() => {
          if (current.refs !== 0 || current.reusableUntil !== Infinity) return;
          if (assetAccessUrlCache.get(request.key) === current)
            assetAccessUrlCache.delete(request.key);
          current.abort.abort();
        });
      } else {
        pruneAssetAccessUrls();
      }
    },
  };
}

/** 当前账户的 API 资源需要短期签名；外部地址不向本站申请授权。 */
function isApiAsset(asset: Asset): boolean {
  const url = asset.contentUrl ? resolveUploadUrl(asset.contentUrl, API_BASE_URL) : '';
  return (
    Boolean(url) &&
    isApiResultUrl(url) &&
    new URL(url, window.location.href).pathname.includes('/v1/assets/')
  );
}

function requiresAssetAuthorization(asset: Asset): boolean {
  return Boolean(readAuthSession()) && isApiAsset(asset);
}

/** 在播放入口显示交互意图时提前申请当前画质的同版授权。点击前不获取媒体正文。 */
function useVideoIntent(asset: Asset, enabled: boolean, playback: AssetPlayback) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lease = useRef<ReturnType<typeof acquireAssetAccessUrl> | undefined>(undefined);
  const stop = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    lease.current?.release();
    lease.current = undefined;
  }, []);
  useEffect(() => {
    if (enabled && requiresAssetAuthorization(asset)) warmVideoReplay();
    return stop;
  }, [enabled, asset.id, asset.contentUrl, playback, stop]);

  const schedule = () => {
    if (!enabled || timer.current || lease.current || document.hidden) return;
    const generation = getAuthSessionGeneration();
    timer.current = setTimeout(() => {
      timer.current = undefined;
      if (
        document.hidden ||
        generation !== getAuthSessionGeneration() ||
        !requiresAssetAuthorization(asset)
      )
        return;
      const request = assetAccessUrlRequest(asset, false, playback);
      if (!request.reusable) return;
      const pending = acquireAssetAccessUrl(asset, request);
      lease.current = pending;
      // 等待中真正点击会接管同一请求，游移离开或未点击时释放预备请求。
      timer.current = setTimeout(stop, 3500);
      void pending.promise
        .catch(() => undefined)
        .finally(() => {
          if (lease.current === pending) stop();
        });
    }, 180);
  };
  return { schedule, stop };
}

/**
 * 申请受保护产物的签名地址；相对签名按 API 地址解析，失败不降级成未鉴权请求。
 * @param asset 需要展示或链接的资源。
 * @param reloadKey 显式重载代次；变化时废弃当前版本的共享授权。
 * @param sign 是否需要为 API 产物申请签名。
 * @returns 当前会话地址和状态；recover 仅为读取失败自动申请一次代理签名，解码或主动中止不重试。
 */
function useAuthenticatedAssetUrl(
  asset: Asset,
  reloadKey: number,
  sign = true,
  playback: AssetPlayback = 'original',
  keepPreviousOnPlaybackSwitch = false,
): {
  url: string;
  playback: AssetPlayback;
  previewAvailable?: boolean;
  loading: boolean;
  error?: string;
  recover: (mediaErrorCode?: number) => boolean;
  refreshIfExpired: () => boolean;
} {
  const generation = useSyncExternalStore(
    subscribeAuthSession,
    getAuthSessionGeneration,
    getAuthSessionGeneration,
  );
  const fallback = asset.contentUrl ? resolveUploadUrl(asset.contentUrl, API_BASE_URL) : '';
  const protectedAsset = sign && requiresAssetAuthorization(asset);
  const awaitVideoAuthorization = resolveArtifactKind(asset) === 'video' && isApiAsset(asset);
  const baseIdentity = `${generation}:${asset.id}:${fallback}:${reloadKey}`;
  const resourceIdentity = `${baseIdentity}:${playback}`;
  const [proxyIdentity, setProxyIdentity] = useState<string>();
  const [refreshNonce, setRefreshNonce] = useState(0);
  const recovery = useRef<string | undefined>(undefined);
  const proxy = proxyIdentity === resourceIdentity;
  const request = useMemo(
    () => assetAccessUrlRequest(asset, proxy, playback),
    [asset.contentUrl, asset.id, generation, playback, proxy],
  );
  const identity = `${generation}:${request.key}:${fallback}:${reloadKey}:${refreshNonce}`;
  const [resolved, setResolved] = useState<
    AssetAccessUrl & { identity: string; baseIdentity: string; error?: string }
  >();
  const [lastGood, setLastGood] = useState<
    AssetAccessUrl & { baseIdentity: string; requestedPlayback: AssetPlayback }
  >();
  const scopeKey = assetAccessUrlRequest(asset, false, playback).key;
  const observedReload = useRef({ key: scopeKey, reloadKey });

  useEffect(() => {
    recovery.current = undefined;
    setProxyIdentity(undefined);
  }, [resourceIdentity, sign]);

  useEffect(() => {
    if (!protectedAsset) {
      setResolved(undefined);
      return;
    }
    const previousReload = observedReload.current;
    const explicitlyReloaded =
      previousReload.key === scopeKey && reloadKey > previousReload.reloadKey;
    observedReload.current = { key: scopeKey, reloadKey };
    if (explicitlyReloaded) {
      invalidateAssetAccessUrl(request.key);
    }
    let active = true;
    const lease = acquireAssetAccessUrl(asset, request);
    void lease.promise
      .then((result) => {
        if (active && generation === getAuthSessionGeneration()) {
          const next = { identity, baseIdentity, ...result };
          setResolved(next);
          setLastGood({ ...next, requestedPlayback: playback });
        }
      })
      .catch((reason: unknown) => {
        if (active && generation === getAuthSessionGeneration())
          setResolved({
            identity,
            baseIdentity,
            url: '',
            playback: 'original',
            error: reason instanceof Error ? reason.message : '产物访问授权失败',
          });
      });
    return () => {
      active = false;
      lease.release();
    };
  }, [
    asset.id,
    baseIdentity,
    generation,
    identity,
    playback,
    protectedAsset,
    refreshNonce,
    reloadKey,
    request,
    scopeKey,
  ]);

  const current = resolved?.identity === identity ? resolved : undefined;
  const isExpired = () =>
    Boolean(
      protectedAsset &&
      current?.expiresAt &&
      current.expiresAt - Date.now() <= ASSET_ACCESS_URL_EXPIRY_SKEW_MS,
    );

  /** 若签名已过期或临近过期，废弃旧授权并重新签发；未过期时不做任何网络请求。 */
  const refreshIfExpired = (): boolean => {
    if (!isExpired()) return false;
    invalidateAssetAccessUrl(request.key);
    setRefreshNonce((value) => value + 1);
    return true;
  };

  /** 签名已过期时允许反复续签；未过期错误仍沿用单次代理回退策略。 */
  const recover = (mediaErrorCode?: number): boolean => {
    if (!protectedAsset || mediaErrorCode === 1 || mediaErrorCode === 3) return false;
    if (isExpired()) {
      invalidateAssetAccessUrl(request.key);
      setRefreshNonce((value) => value + 1);
      return true;
    }
    if (resolved?.identity !== identity || !resolved.url || recovery.current === resourceIdentity)
      return false;
    recovery.current = resourceIdentity;
    const proxyKey = assetAccessUrlRequest(asset, true, playback).key;
    if (assetAccessUrlCache.get(proxyKey)?.reusableUntil !== Infinity)
      invalidateAssetAccessUrl(proxyKey);
    setProxyIdentity(resourceIdentity);
    return true;
  };
  const previous =
    keepPreviousOnPlaybackSwitch &&
    lastGood?.baseIdentity === baseIdentity &&
    lastGood.requestedPlayback !== playback
      ? lastGood
      : undefined;
  const access = !protectedAsset
    ? {
        url: awaitVideoAuthorization ? '' : fallback,
        playback: 'original' as const,
        loading: false,
      }
    : current && !current.error
      ? { ...current, loading: false }
      : current?.error
        ? {
            url: previous?.url ?? '',
            playback: previous?.playback ?? 'original',
            error: current.error,
            loading: false,
          }
        : previous
          ? { ...previous, loading: true }
          : { url: '', playback: 'original' as const, loading: true };
  return { ...access, recover, refreshIfExpired };
}

/** 根据资源类型显示真实内容，加载失败时提供重试入口。 */
export function AssetPreview({
  asset,
  downloadNode,
  canvasNode = false,
  inlineVideoControls = false,
  preferOriginalVideo = false,
  className = '',
  interactive = false,
  mode,
  thumbnail = false,
  audioWaveform = false,
  audioTrim,
  mediaClickPreviewEnabled = true,
  allowOpen,
  onLoadStateChange,
  onNaturalSize,
  onTextSave,
  onInteractionChange,
}: AssetPreviewProps) {
  const [reloadKey, setReloadKey] = useState(0);
  const kind = resolveArtifactKind(asset);
  const deferVideo =
    kind === 'video' &&
    (thumbnail || (mode ?? (interactive ? 'content' : 'compact')) === 'compact');
  const thumbnailSource = thumbnail ? getImageThumbnailSource(asset) : null;
  const { pending: thumbnailPending, placeholder: thumbnailPlaceholder } = useThumbnailVisibility(
    thumbnailSource?.url,
  );
  const thumbnailState = useImageThumbnail(thumbnailPending ? null : thumbnailSource, reloadKey);
  const originalAccess = useAuthenticatedAssetUrl(
    asset,
    reloadKey,
    kind !== 'text' && kind !== 'video' && !thumbnailSource,
  );
  const access = thumbnailSource ? thumbnailState : originalAccess;
  const src = access.url;
  useEffect(() => {
    if (thumbnailSource && thumbnailState.originalWidth && thumbnailState.originalHeight)
      onNaturalSize?.(thumbnailState.originalWidth, thumbnailState.originalHeight);
  }, [
    thumbnailSource?.url,
    thumbnailState.originalWidth,
    thumbnailState.originalHeight,
    onNaturalSize,
  ]);
  const previewMode = mode ?? (interactive ? 'content' : 'compact');
  const retry = () => setReloadKey((current) => current + 1);

  if (thumbnailPending) {
    return (
      <div
        ref={thumbnailPlaceholder}
        className={`artifact-preview-media-shell artifact-preview-image-shell ${className}`}
        style={{ minHeight: 1 }}
        aria-hidden="true"
      />
    );
  }

  if (access.loading || ('error' in access && access.error)) {
    return (
      <ArtifactState
        key={`${asset.id}:${asset.contentUrl}:${asset.latestVersion}:${reloadKey}`}
        className={className}
        state={access.loading ? 'loading' : 'error'}
        message={access.loading ? '正在读取产物…' : access.error!}
        onSlowImageRetry={kind === 'image' && previewMode === 'content' ? retry : undefined}
        {...(!access.loading && previewMode === 'content'
          ? { actionLabel: '重新加载', onAction: retry }
          : {})}
        onLoadStateChange={onLoadStateChange}
      />
    );
  }

  if (!(kind === 'video' ? asset.contentUrl : src)) {
    return (
      <ArtifactState
        className={className}
        state="missing"
        message="产物不存在或已失效"
        onLoadStateChange={onLoadStateChange}
      />
    );
  }

  if (previewMode === 'compact' && (kind === 'text' || kind === 'audio' || kind === 'file')) {
    return (
      <CompactArtifactIcon
        kind={kind}
        className={className}
        onLoadStateChange={onLoadStateChange}
      />
    );
  }

  if (kind === 'text') {
    return (
      <TextResultContent
        key={reloadKey}
        url={src}
        className={`artifact-preview-text ${className}`}
        copyable
        onSave={onTextSave}
        onInteractionChange={onInteractionChange}
        onRetry={retry}
        onLoadStateChange={onLoadStateChange}
      />
    );
  }

  if (kind === 'file') {
    return (
      <FileArtifactPreview
        key={`${src}:${reloadKey}`}
        asset={asset}
        downloadNode={downloadNode}
        src={src}
        className={className}
        onRetry={retry}
        onLoadStateChange={onLoadStateChange}
      />
    );
  }

  return (
    <MediaArtifactPreview
      key={`${asset.id}:${kind === 'video' ? asset.contentUrl : src}:${asset.latestVersion}:${reloadKey}:${kind === 'video' ? getAuthSessionGeneration() : 0}`}
      asset={asset}
      downloadNode={downloadNode}
      canvasNode={canvasNode}
      inlineVideoControls={inlineVideoControls}
      preferOriginalVideo={preferOriginalVideo && !canvasNode}
      kind={kind}
      src={src}
      isThumbnail={!!thumbnailSource}
      deferVideo={deferVideo}
      audioWaveform={audioWaveform}
      audioTrim={audioTrim}
      className={className}
      controls={interactive || previewMode === 'content'}
      allowOpen={allowOpen ?? previewMode === 'content'}
      mediaClickPreviewEnabled={mediaClickPreviewEnabled}
      onInteractionChange={onInteractionChange}
      onRetry={retry}
      onMediaError={originalAccess.recover}
      onLoadStateChange={onLoadStateChange}
      onNaturalSize={onNaturalSize}
    />
  );
}

function CompactArtifactIcon({
  kind,
  className,
  onLoadStateChange,
}: {
  kind: 'text' | 'audio' | 'file';
  className: string;
  onLoadStateChange?: (state: AssetPreviewLoadState) => void;
}) {
  useReportLoadState('ready', onLoadStateChange);
  if (kind === 'audio') {
    return <AudioLines className={`asset-preview-audio ${className}`} aria-hidden="true" />;
  }
  return <FileText className={`asset-preview-text ${className}`} aria-hidden="true" />;
}

/** 预览缩放下限，避免缩到看不见。 */
const VIEWER_MIN_SCALE = 0.5;
/** 预览缩放上限，用于查看局部细节。 */
const VIEWER_MAX_SCALE = 8;
/** 每次滚轮或按钮缩放的倍率。 */
const VIEWER_ZOOM_FACTOR = 1.12;

/** 预览内容相对适配尺寸的缩放倍率和像素偏移。 */
type ViewerTransform = {
  scale: number;
  x: number;
  y: number;
};

/** 图片或视频解码后的原始像素尺寸，也用于表示适配后的显示尺寸。 */
type MediaDimensions = {
  width: number;
  height: number;
};

/** 默认查看器最多占视口宽高的四分之三。 */
const VIEWER_VIEWPORT_RATIO = 0.75;
/** 对话框左右内边距与边框合计，须与样式保持一致。 */
const VIEWER_HORIZONTAL_CHROME = 26;
/** 对话框上下内边距、边框、标题栏和行间距合计，单位为 CSS 像素。 */
const VIEWER_VERTICAL_CHROME = 72;

/**
 * 根据原始尺寸等比适配视口；小资源保持原尺寸，大资源缩小到可用区域。
 * @param naturalSize 已验证为有限正数的媒体原始尺寸。
 * @param viewport 当前视口的 CSS 像素尺寸。
 * @param controlsHeight 媒体下方工具栏预留高度，单位为 CSS 像素；图片不额外预留。
 * @returns 留出对话框内边距、标题栏和控制区后的媒体显示尺寸。
 */
function fitMediaDimensions(
  naturalSize: MediaDimensions,
  viewport: MediaDimensions,
  controlsHeight = 0,
) {
  const availableWidth = Math.max(
    1,
    viewport.width * VIEWER_VIEWPORT_RATIO - VIEWER_HORIZONTAL_CHROME,
  );
  const availableHeight = Math.max(
    1,
    viewport.height * VIEWER_VIEWPORT_RATIO - VIEWER_VERTICAL_CHROME - controlsHeight,
  );
  const scale = Math.min(
    1,
    availableWidth / naturalSize.width,
    availableHeight / naturalSize.height,
  );
  return { width: naturalSize.width * scale, height: naturalSize.height * scale };
}

/**
 * 读取图片或视频原始尺寸后自适应展示；资源切换由 key 重建，窗口变化时重新适配。
 * 加载失败或解码尺寸无效时显示可重试错误，不沿用其他资源的尺寸。
 */
function NaturalMediaViewer({
  kind,
  src,
  name,
  resetKey,
  onMediaError,
  onRetry,
  onRefreshExpiredSource,
  sharedVideo,
  playback,
  canSwitchPlayback,
  playbackSwitchPending,
  onPlaybackChange,
}: {
  kind: 'image' | 'video';
  src: string;
  name: string;
  resetKey: string;
  onMediaError?: (mediaErrorCode?: number) => boolean;
  onRetry?: () => void;
  onRefreshExpiredSource?: () => boolean;
  sharedVideo?: HTMLVideoElement;
  playback: VideoPlaybackMode;
  canSwitchPlayback: boolean;
  playbackSwitchPending: boolean;
  onPlaybackChange: (playback: VideoPlaybackMode) => void;
}) {
  /** 当前资源解码尺寸；未知时让媒体按自身布局加载。 */
  const [naturalSize, setNaturalSize] = useState<MediaDimensions>();
  /** 当前浏览器视口，窗口缩放后重新计算可用空间。 */
  const [viewport, setViewport] = useState<MediaDimensions>(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  /** 解码失败或无效尺寸的用户可见原因。 */
  const [error, setError] = useState<string>();
  /** 增加尝试次数会重建媒体元素并触发重新加载。 */
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const updateViewport = () =>
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', updateViewport);
    return () => window.removeEventListener('resize', updateViewport);
  }, []);

  /** 只有有效的解码尺寸才参与适配，损坏文件保留可恢复错误。 */
  const acceptDimensions = (width: number, height: number) => {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      setError(`无法读取${mediaKindLabel(kind)}尺寸，请重新加载`);
      return;
    }
    setNaturalSize({ width, height });
    setError(undefined);
  };
  if (error) {
    return (
      <ArtifactState
        className="artifact-preview-viewer-state"
        state="error"
        message={error}
        actionLabel="重新加载预览"
        onAction={() => {
          setNaturalSize(undefined);
          setError(undefined);
          setAttempt((current) => current + 1);
          onRetry?.();
        }}
      />
    );
  }
  const fittedSize = naturalSize
    ? fitMediaDimensions(naturalSize, viewport, kind === 'video' ? 56 : 0)
    : undefined;
  if (kind === 'video') {
    return (
      <MediaPreviewPlayer
        key={attempt}
        kind="video"
        src={src}
        name={name}
        autoPlay
        onError={onMediaError}
        onRetry={onRetry}
        onRefreshExpiredSource={onRefreshExpiredSource}
        sharedVideo={sharedVideo}
        preserveSourceChanges
        playback={playback}
        canSwitchPlayback={canSwitchPlayback}
        playbackSwitchPending={playbackSwitchPending}
        onPlaybackChange={onPlaybackChange}
        className="artifact-preview-video-player"
        onLoadedMetadata={(event) => {
          const video = event.currentTarget as HTMLVideoElement;
          acceptDimensions(video.videoWidth, video.videoHeight);
        }}
        renderMedia={(media) => (
          <ZoomableMediaStage
            resetKey={`${resetKey}:${attempt}:${viewport.width}:${viewport.height}`}
            enablePanAtFit={false}
            dimensions={undefined}
          >
            {media}
          </ZoomableMediaStage>
        )}
      />
    );
  }
  return (
    <ZoomableMediaStage
      resetKey={`${resetKey}:${attempt}:${viewport.width}:${viewport.height}`}
      enablePanAtFit={kind === 'image'}
      dimensions={fittedSize}
    >
      <img
        key={attempt}
        src={src}
        alt={name}
        draggable={false}
        onLoad={(event) =>
          acceptDimensions(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)
        }
        onError={() => setError('图片加载失败，请重新加载预览')}
      />
    </ZoomableMediaStage>
  );
}

/** 把缩放限制在预览允许的区间内。 */
function clampViewerScale(value: number) {
  return Math.min(VIEWER_MAX_SCALE, Math.max(VIEWER_MIN_SCALE, value));
}

/**
 * 在预览舞台内相对光标缩放，并支持拖拽平移。
 * @param resetKey 资源或对话框身份变化时重置变换。
 * @param enablePanAtFit 适配比例下是否允许平移；视频在 100% 时交给原生控件。
 * @param dimensions 按资源原比例计算的显示尺寸；加载期间使用媒体自身布局。
 */
function ZoomableMediaStage({
  children,
  resetKey,
  enablePanAtFit = true,
  dimensions,
}: {
  children: ReactNode;
  resetKey: string;
  enablePanAtFit?: boolean;
  dimensions?: MediaDimensions;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState<ViewerTransform>({ scale: 1, x: 0, y: 0 });
  const transformRef = useRef(transform);
  transformRef.current = transform;
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const [panning, setPanning] = useState(false);

  useEffect(() => {
    setTransform({ scale: 1, x: 0, y: 0 });
    dragRef.current = null;
    setPanning(false);
  }, [resetKey]);

  const zoomAt = useCallback((clientX: number, clientY: number, nextScale: number) => {
    const stage = stageRef.current;
    if (!stage) return;
    const clamped = clampViewerScale(nextScale);
    const current = transformRef.current;
    if (clamped === current.scale) return;
    const rect = stage.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const contentX = (px - current.x) / current.scale;
    const contentY = (py - current.y) / current.scale;
    setTransform({
      scale: clamped,
      x: px - contentX * clamped,
      y: py - contentY * clamped,
    });
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const factor = event.deltaY < 0 ? VIEWER_ZOOM_FACTOR : 1 / VIEWER_ZOOM_FACTOR;
      zoomAt(event.clientX, event.clientY, transformRef.current.scale * factor);
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const zoomFromCenter = (direction: 1 | -1) => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const factor = direction > 0 ? VIEWER_ZOOM_FACTOR : 1 / VIEWER_ZOOM_FACTOR;
    zoomAt(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
      transformRef.current.scale * factor,
    );
  };

  /** 取消缩放和平移，恢复打开预览时的适配大小。 */
  const resetTransform = () => setTransform({ scale: 1, x: 0, y: 0 });
  /** 是否仍为打开预览时的适配位置；用于禁用恢复原始大小。 */
  const atOriginalSize = transform.scale === 1 && transform.x === 0 && transform.y === 0;
  const canPan = enablePanAtFit || transform.scale !== 1;

  return (
    <>
      <div className="artifact-preview-viewer-zoom" role="group" aria-label="预览缩放">
        <Button type="button" aria-label="缩小预览" title="缩小" onClick={() => zoomFromCenter(-1)}>
          <Minus size={15} aria-hidden="true" />
        </Button>
        <Button
          type="button"
          aria-label="重置预览缩放"
          title="重置为 100%"
          onClick={resetTransform}
        >
          {Math.round(transform.scale * 100)}%
        </Button>
        <Button type="button" aria-label="放大预览" title="放大" onClick={() => zoomFromCenter(1)}>
          <Plus size={15} aria-hidden="true" />
        </Button>
        <Button
          type="button"
          className="artifact-preview-viewer-zoom-reset"
          aria-label="恢复原始大小"
          title="取消当前缩放，恢复原始大小"
          disabled={atOriginalSize}
          onClick={resetTransform}
        >
          <RotateCcw size={15} aria-hidden="true" />
          原始大小
        </Button>
      </div>
      <div
        ref={stageRef}
        className={`artifact-preview-viewer-stage${panning ? ' is-panning' : ''}${
          transform.scale > 1 ? ' is-zoomed' : ''
        }`}
        style={dimensions}
        onPointerDown={(event) => {
          if (event.button !== 0 || !canPan) return;
          if ((event.target as HTMLElement).closest('button, select, input, label')) return;
          if (
            transformRef.current.scale === 1 &&
            (event.target as HTMLElement).closest('video, audio')
          )
            return;
          dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: transformRef.current.x,
            originY: transformRef.current.y,
          };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          event.preventDefault();
          if (!panning) setPanning(true);
          setTransform({
            ...transformRef.current,
            x: drag.originX + event.clientX - drag.startX,
            y: drag.originY + event.clientY - drag.startY,
          });
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          dragRef.current = null;
          setPanning(false);
        }}
        onPointerCancel={() => {
          dragRef.current = null;
          setPanning(false);
        }}
      >
        <div
          className="artifact-preview-viewer-transform"
          style={{
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
          }}
        >
          {children}
        </div>
      </div>
    </>
  );
}

/** 页内预览弹窗的资源、打开状态和已解析地址。 */
export type AssetViewerDialogProps = {
  asset: Asset;
  downloadNode?: NodeDownloadContext;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: ComponentProps<typeof DialogContent>['onCloseAutoFocus'];
  /** 原图尺寸就绪通知；不能用展示缩略图的尺寸代替。 */
  onNaturalSize?: (width: number, height: number) => void;
  /** 已解析的原文件地址；不得传入展示缩略图。 */
  src?: string;
  /** 已缓存的展示缩略图地址，仅用于在原图解码就绪前即时占位，不替代原图地址。 */
  placeholderSrc?: string;
  /** 节点已在播放时接管同一个元素，保留缓冲区和进度。 */
  sharedVideo?: HTMLVideoElement;
  playback?: VideoPlaybackMode;
  canSwitchPlayback?: boolean;
  playbackSwitchPending?: boolean;
  onPlaybackChange?: (playback: VideoPlaybackMode) => void;
  onSharedVideoRetry?: () => void;
  onSharedVideoError?: (mediaErrorCode?: number) => boolean;
  onSharedVideoRefreshExpired?: () => boolean;
  sharedVideoError?: string;
};

/** 单图和对比图共用读取状态；失败仅重新加载预览。 */
function ViewerImageContent({
  src,
  name,
  placeholderSrc,
  loading,
  error,
  ...stageProps
}: ComponentProps<typeof ImagePreviewStage> & { loading: boolean; error?: string }) {
  if (loading)
    return placeholderSrc ? (
      <div className="artifact-preview-image-stage artifact-preview-viewer-placeholder-stage">
        <img
          src={placeholderSrc}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="artifact-preview-image-placeholder"
        />
        <div className="artifact-preview-image-state has-placeholder" role="status">
          <LoaderCircle className="spin" size={16} aria-hidden="true" />
          正在读取产物…
        </div>
      </div>
    ) : (
      <ArtifactState
        className="artifact-preview-viewer-state"
        state="loading"
        message="正在读取产物…"
      />
    );
  if (error)
    return (
      <ArtifactState
        className="artifact-preview-viewer-state"
        state="error"
        message={error}
        actionLabel="重新加载预览"
        onAction={stageProps.onRetry}
      />
    );
  if (!src)
    return (
      <ArtifactState
        className="artifact-preview-viewer-state"
        state="missing"
        message="产物不存在或已失效"
      />
    );
  return (
    <ImagePreviewStage src={src} name={name} placeholderSrc={placeholderSrc} {...stageProps} />
  );
}

/** 对比图单独申请当前会话授权，不影响左图的加载和视图状态。 */
function ComparisonImageContent({ asset: inputAsset }: { asset: Asset }) {
  const asset = resolveOriginalImageAsset(inputAsset);
  const [reloadKey, setReloadKey] = useState(0);
  const access = useAuthenticatedAssetUrl(asset, reloadKey);
  return (
    <ViewerImageContent
      key={`${asset.id}:${access.url}:${reloadKey}`}
      src={access.url}
      name={asset.name}
      loading={access.loading}
      error={access.error}
      expanded
      showExpandControl={false}
      onExpandedChange={() => {}}
      onError={access.recover}
      onRetry={() => setReloadKey((value) => value + 1)}
    />
  );
}

/** 首次直接流式预览；本地缓存命中时在权限校验后复用原文件。 */
function useCachedVideoPreview(asset: Asset, open: boolean, reloadKey: number) {
  const generation = useSyncExternalStore(
    subscribeAuthSession,
    getAuthSessionGeneration,
    getAuthSessionGeneration,
  );
  const contentUrl = asset.contentUrl ?? '';
  const versionMatch = /\/versions\/([1-9]\d*)\/content(?:$|\?)/.exec(contentUrl);
  const version = versionMatch ? Number(versionMatch[1]) : Number(asset.latestVersion);
  const eligible =
    open &&
    asset.mediaType === 'video' &&
    Boolean(readAuthSession()) &&
    Boolean(contentUrl) &&
    isApiResultUrl(resolveUploadUrl(contentUrl, API_BASE_URL)) &&
    Number.isSafeInteger(version) &&
    version > 0 &&
    asset.sizeBytes >= 0 &&
    asset.sizeBytes <= MAX_CACHED_VIDEO_BYTES;
  const previousOpen = useRef(open);
  const openSequence = useRef(0);
  if (!open && previousOpen.current) openSequence.current++;
  previousOpen.current = open;
  const identity = `${generation}:${asset.id}:${version}:${reloadKey}:${openSequence.current}`;
  const [state, setState] = useState<{ identity: string; url?: string }>();

  useEffect(() => {
    if (!eligible || !Number.isSafeInteger(version)) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void loadCachedFrozenVideo({ assetId: asset.id, assetVersion: version }, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted || generation !== getAuthSessionGeneration()) return;
        if (blob) objectUrl = URL.createObjectURL(blob);
        setState({ identity, url: objectUrl });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ identity });
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [asset.id, eligible, generation, identity, version]);

  return {
    eligible,
    loading: eligible && state?.identity !== identity,
    url: eligible && state?.identity === identity ? state.url : undefined,
  };
}

/**
 * 页内资源预览对话框：图片/视频支持缩放平移，媒体下载保留当前版本原文件。
 * @param asset 要预览的资源。
 * @param open 是否打开对话框。
 * @param onOpenChange 开关变化回调。
 * @param src 已解析地址；缺省时在对话框内自行解析。
 */
export function AssetViewerDialog({
  asset: inputAsset,
  downloadNode,
  open,
  onOpenChange,
  onCloseAutoFocus,
  src,
  placeholderSrc,
  sharedVideo,
  playback: controlledPlayback,
  canSwitchPlayback: controlledCanSwitchPlayback = false,
  playbackSwitchPending: controlledPlaybackPending = false,
  onPlaybackChange,
  onSharedVideoRetry,
  onSharedVideoError,
  onSharedVideoRefreshExpired,
  sharedVideoError,
  onNaturalSize,
}: AssetViewerDialogProps) {
  const asset = resolveOriginalImageAsset(inputAsset);
  const kind = resolveArtifactKind(asset);
  const [reloadKey, setReloadKey] = useState(0);
  const borrowedVideo = open && !reloadKey ? sharedVideo : undefined;
  const generated = asset.mediaType === 'video' && asset.metadata?.generated === true;
  const videoIdentity =
    kind === 'video' && isApiAsset(asset)
      ? JSON.stringify([
          asset.id,
          asset.latestVersion,
          asset.contentUrl,
          getAuthSessionGeneration(),
        ])
      : '';
  const [choice, setChoice] = useState<{ identity: string; playback: VideoPlaybackMode }>();
  const localPlayback = choice?.identity === videoIdentity ? choice.playback : 'preview';
  const [previewIdentity, setPreviewIdentity] = useState<string>();
  const [localSwitchingPlayback, setLocalSwitchingPlayback] = useState(false);
  const selectedPlayback = onPlaybackChange ? (controlledPlayback ?? 'preview') : localPlayback;
  const [activeAccess, setActiveAccess] = useState<{ url: string; playback: VideoPlaybackMode }>();
  const cachedVideo = useCachedVideoPreview(
    asset,
    open && !borrowedVideo && !generated && kind === 'video' && selectedPlayback === 'original',
    reloadKey,
  );
  const cachedImage = useCachedOriginalImage(asset, open && kind === 'image', reloadKey);
  const originalSrc = asset.contentUrl === inputAsset.contentUrl ? src : undefined;
  const needsSign =
    open &&
    !borrowedVideo &&
    kind !== 'text' &&
    !cachedVideo.loading &&
    !cachedVideo.url &&
    !cachedImage.loading &&
    !cachedImage.url;
  const access = useAuthenticatedAssetUrl(
    asset,
    reloadKey,
    needsSign,
    kind === 'video' ? selectedPlayback : 'original',
    onPlaybackChange ? controlledPlaybackPending : localSwitchingPlayback,
  );
  useEffect(() => {
    if (cachedVideo.url) {
      setActiveAccess({ url: cachedVideo.url, playback: 'original' });
      setLocalSwitchingPlayback(false);
    } else if (needsSign && access.url && !access.loading && !access.error) {
      setActiveAccess({ url: access.url, playback: access.playback });
      if (localSwitchingPlayback) setLocalSwitchingPlayback(false);
    }
  }, [
    access.error,
    access.loading,
    access.playback,
    access.url,
    cachedVideo.url,
    localSwitchingPlayback,
    needsSign,
  ]);
  const resolvedSrc =
    kind === 'video' && borrowedVideo
      ? (originalSrc ?? '')
      : (cachedVideo.url ??
        cachedImage.url ??
        (cachedVideo.loading
          ? activeAccess?.url
          : (kind === 'video' && isApiAsset(asset)) ||
              (needsSign && requiresAssetAuthorization(asset))
            ? access.url
            : (originalSrc ?? access.url)) ??
        '');
  const actualPlayback: VideoPlaybackMode = borrowedVideo
    ? (controlledPlayback ?? 'original')
    : cachedVideo.url
      ? 'original'
      : activeAccess?.url === resolvedSrc
        ? activeAccess.playback
        : access.playback;
  const canSwitchPlayback = onPlaybackChange
    ? controlledCanSwitchPlayback
    : previewIdentity === videoIdentity;
  const playbackSwitchPending = onPlaybackChange
    ? controlledPlaybackPending
    : access.loading || cachedVideo.loading;
  const changePlayback = (next: VideoPlaybackMode) => {
    if (onPlaybackChange) onPlaybackChange(next);
    else {
      setLocalSwitchingPlayback(true);
      setChoice({ identity: videoIdentity, playback: next });
      if (next === selectedPlayback && next !== actualPlayback)
        setReloadKey((current) => current + 1);
    }
  };
  const recoverVideo = (mediaErrorCode?: number) => {
    if (access.recover(mediaErrorCode)) return true;
    if (mediaErrorCode !== 1 && selectedPlayback === 'preview' && actualPlayback === 'preview') {
      changePlayback('original');
      return true;
    }
    return false;
  };
  useEffect(() => {
    if (!onPlaybackChange && (access.playback === 'preview' || access.previewAvailable))
      setPreviewIdentity(videoIdentity);
    if (!onPlaybackChange && access.error && resolvedSrc && actualPlayback !== selectedPlayback)
      setChoice({ identity: videoIdentity, playback: actualPlayback });
  }, [
    access.error,
    access.loading,
    access.playback,
    access.previewAvailable,
    actualPlayback,
    cachedVideo.url,
    onPlaybackChange,
    open,
    resolvedSrc,
    selectedPlayback,
    videoIdentity,
  ]);
  const retry = () => setReloadKey((current) => current + 1);
  const viewerTitleId = useId();
  const resetKey = `${asset.id}:${reloadKey}:${open ? 'open' : 'closed'}`;
  const canDownload = kind === 'image' || kind === 'video' || kind === 'audio';
  const downloadIdentity = `${asset.id}:${asset.contentUrl}:${asset.mimeType}:${asset.latestVersion ?? ''}`;
  /** 请求按原文件版本隔离，不随预览签名地址刷新而重新下载。 */
  const downloadAbort = useRef<AbortController | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const downloadProgress = useDownloadProgress();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  /** 图片铺满仅改变对话框，不触发节点尺寸或资源数据更新。 */
  const [imageExpanded, setImageExpanded] = useState(false);
  const comparisonCatalog = useContext(ImageComparisonCatalogContext);
  const authGeneration = useSyncExternalStore(
    subscribeAuthSession,
    getAuthSessionGeneration,
    getAuthSessionGeneration,
  );
  const comparisonIdentity = `${authGeneration}:${comparisonCatalog?.scopeKey ?? ''}:${downloadIdentity}:${open}`;
  const [comparison, setComparison] = useState<{ identity: string; asset: Asset }>();
  const [pickerIdentity, setPickerIdentity] = useState<string>();
  const comparisonAsset =
    open && kind === 'image' && comparisonCatalog && comparison?.identity === comparisonIdentity
      ? comparison.asset
      : undefined;
  const pickerOpen =
    open && kind === 'image' && Boolean(comparisonCatalog) && pickerIdentity === comparisonIdentity;

  useEffect(() => {
    setComparison(undefined);
    setPickerIdentity(undefined);
  }, [comparisonIdentity]);

  useEffect(() => {
    setIsDownloading(false);
    setDownloadError(null);
    setImageExpanded(false);
    return () => {
      downloadAbort.current?.abort();
      downloadAbort.current = null;
    };
  }, [downloadIdentity, open]);

  /** 取消当前请求并允许立即重试；晚到的响应不触发保存。 */
  const cancelDownload = () => {
    downloadAbort.current?.abort();
    downloadAbort.current = null;
    setIsDownloading(false);
    setDownloadError(null);
  };

  /** 关闭时立即取消下载，不等待父组件更新打开状态。 */
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      cancelDownload();
      setComparison(undefined);
      setPickerIdentity(undefined);
    }
    onOpenChange(nextOpen);
  };

  /** 下载当前资产原文件，不使用预览地址；失败保留原因并允许重试。 */
  const handleDownload = async () => {
    if (!open || !asset.contentUrl || downloadAbort.current) return;
    const abort = new AbortController();
    downloadAbort.current = abort;
    setIsDownloading(true);
    setDownloadError(null);
    try {
      await downloadNodeAsset(asset, {
        ...(downloadNode ? { node: downloadNode } : {}),
        signal: abort.signal,
        ...(asset.mediaType === 'video'
          ? { onProgress: downloadProgress.start(abort.signal) }
          : {}),
      });
    } catch (reason) {
      if (!abort.signal.aborted) {
        setDownloadError(reason instanceof Error ? reason.message : '下载失败，请重试');
      }
    } finally {
      if (downloadAbort.current === abort) {
        downloadAbort.current = null;
        setIsDownloading(false);
      }
    }
  };

  const imagePreview = kind === 'image' && (
    <ViewerImageContent
      key={resetKey}
      src={resolvedSrc}
      name={asset.name}
      placeholderSrc={placeholderSrc}
      loading={cachedImage.loading || access.loading}
      error={access.error}
      onNaturalSize={onNaturalSize}
      expanded={imageExpanded}
      showExpandControl={!comparisonAsset}
      onExpandedChange={setImageExpanded}
      onError={access.recover}
      onRetry={retry}
    />
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {open && (
        <DialogContent
          className={`artifact-preview-viewer${
            kind === 'image' || kind === 'video' ? ' is-zoomable' : ''
          }${kind === 'image' ? ` is-image-viewer${imageExpanded || comparisonAsset ? ' is-expanded' : ''}${comparisonAsset ? ' is-comparing' : ''}` : ''}`}
          overlayClassName="artifact-preview-viewer-backdrop"
          // 居中 Modal 默认 inline-block，显式保留预览网格与尺寸计算依赖的内边距。
          style={{
            display: kind === 'image' || kind === 'video' ? 'inline-grid' : 'inline-flex',
            padding: '12px 12px 16px',
          }}
          aria-labelledby={viewerTitleId}
          onCloseAutoFocus={onCloseAutoFocus}
          onKeyDown={(event) => {
            if (borrowedVideo && event.key === 'Escape' && !document.fullscreenElement) {
              event.preventDefault();
              event.stopPropagation();
              handleOpenChange(false);
            }
          }}
          onEscapeKeyDown={(event) => {
            if (pickerOpen) {
              event.preventDefault();
              setPickerIdentity(undefined);
            } else if (comparisonAsset) {
              event.preventDefault();
              setComparison(undefined);
            } else if (kind === 'image' && imageExpanded) {
              event.preventDefault();
              setImageExpanded(false);
            }
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onWheel={(event) => event.stopPropagation()}
        >
          <div className="artifact-preview-viewer-header">
            <DialogTitle id={viewerTitleId}>{asset.name}</DialogTitle>
            <div className="artifact-preview-viewer-actions">
              {kind === 'image' && comparisonCatalog && (
                <Button
                  type="button"
                  className="artifact-preview-viewer-download"
                  onClick={() => setPickerIdentity(comparisonIdentity)}
                >
                  <GalleryHorizontalEnd size={16} aria-hidden="true" />
                  {comparisonAsset ? '更换对比图片' : '对比'}
                </Button>
              )}
              {comparisonAsset && (
                <Button
                  type="button"
                  className="artifact-preview-viewer-download"
                  onClick={() => setComparison(undefined)}
                >
                  退出对比
                </Button>
              )}
              {canDownload && (
                <Button
                  type="button"
                  className="artifact-preview-viewer-download"
                  aria-label="下载原文件"
                  aria-busy={isDownloading}
                  title="下载当前版本原文件"
                  disabled={!asset.contentUrl || isDownloading}
                  onClick={() => void handleDownload()}
                >
                  {isDownloading ? (
                    <LoaderCircle size={16} className="spin" aria-hidden="true" />
                  ) : (
                    <Download size={16} aria-hidden="true" />
                  )}
                  <span role={isDownloading ? 'status' : undefined}>
                    {isDownloading ? (downloadProgress.label ?? '下载中…') : '下载原文件'}
                  </span>
                </Button>
              )}
              {isDownloading && (
                <Button
                  type="button"
                  className="artifact-preview-viewer-download"
                  onClick={cancelDownload}
                >
                  取消下载
                </Button>
              )}
              <AssetShareButton asset={asset} />
              <DialogClose asChild>
                <Button
                  type="button"
                  className="artifact-preview-viewer-close"
                  aria-label="关闭预览"
                  title="关闭"
                >
                  <X size={17} aria-hidden="true" />
                </Button>
              </DialogClose>
            </div>
          </div>
          {downloadError && (
            <Alert
              type="error"
              banner
              className="artifact-preview-viewer-download-error"
              title={downloadError}
            />
          )}
          {kind === 'image' ? (
            comparisonAsset ? (
              <div
                className="artifact-preview-comparison"
                aria-label="图片对比"
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    setComparison(undefined);
                  }
                }}
              >
                <section
                  className="artifact-preview-comparison-pane"
                  aria-label={`当前图片：${asset.name}`}
                >
                  <h3 className="artifact-preview-comparison-title">当前图片 · {asset.name}</h3>
                  {imagePreview}
                </section>
                <section
                  className="artifact-preview-comparison-pane"
                  aria-label={`对比图片：${comparisonAsset.name}`}
                >
                  <h3 className="artifact-preview-comparison-title">
                    对比图片 · {comparisonAsset.name}
                    <span>文件大小：{formatAssetFileSize(comparisonAsset.sizeBytes)}</span>
                  </h3>
                  <ComparisonImageContent
                    key={`${comparisonAsset.id}:${comparisonAsset.contentUrl}`}
                    asset={comparisonAsset}
                  />
                </section>
              </div>
            ) : (
              imagePreview
            )
          ) : sharedVideoError ? (
            <ArtifactState
              className="artifact-preview-viewer-state"
              state="error"
              message={sharedVideoError}
              actionLabel="重新加载预览"
              onAction={onSharedVideoRetry}
            />
          ) : !resolvedSrc && (cachedVideo.loading || access.loading) && !borrowedVideo ? (
            <ArtifactState
              className="artifact-preview-viewer-state"
              state="loading"
              message="正在读取产物…"
            />
          ) : !resolvedSrc && !cachedVideo.url && access.error ? (
            <ArtifactState
              className="artifact-preview-viewer-state"
              state="error"
              message={access.error}
              actionLabel="重新加载预览"
              onAction={retry}
            />
          ) : !resolvedSrc && !borrowedVideo && !cachedVideo.loading && !access.loading ? (
            <ArtifactState
              className="artifact-preview-viewer-state"
              state="missing"
              message="产物不存在或已失效"
            />
          ) : kind === 'video' ? (
            <NaturalMediaViewer
              key={resetKey}
              resetKey={resetKey}
              kind={kind}
              src={resolvedSrc ?? ''}
              name={asset.name}
              onMediaError={borrowedVideo ? onSharedVideoError : recoverVideo}
              onRetry={borrowedVideo ? onSharedVideoRetry : retry}
              onRefreshExpiredSource={
                borrowedVideo ? onSharedVideoRefreshExpired : access.refreshIfExpired
              }
              sharedVideo={borrowedVideo}
              playback={actualPlayback}
              canSwitchPlayback={canSwitchPlayback}
              playbackSwitchPending={playbackSwitchPending}
              onPlaybackChange={changePlayback}
            />
          ) : kind === 'audio' ? (
            <div className="artifact-preview-viewer-audio">
              <MediaPreviewPlayer
                key={resetKey}
                kind="audio"
                src={resolvedSrc ?? ''}
                name={asset.name}
                autoPlay
                onError={access.recover}
                onRetry={retry}
              />
            </div>
          ) : kind === 'text' ? (
            <TextResultContent
              url={resolvedSrc}
              className="artifact-preview-viewer-text"
              expandable={false}
            />
          ) : (
            <FileArtifactPreview
              asset={asset}
              downloadNode={downloadNode}
              src={resolvedSrc}
              className="artifact-preview-viewer-file"
              onRetry={retry}
            />
          )}
          <div className="artifact-preview-viewer-footer">
            <span className="artifact-preview-file-size">
              文件大小：{formatAssetFileSize(asset.sizeBytes)}
            </span>
            <AssetCompression key={downloadIdentity} asset={asset} downloadNode={downloadNode} />
          </div>
        </DialogContent>
      )}
      {pickerOpen && (
        <ImageComparisonPicker
          key={comparisonIdentity}
          currentAsset={asset}
          onSelect={(selected) => {
            if (authGeneration === getAuthSessionGeneration())
              setComparison({ identity: comparisonIdentity, asset: selected });
          }}
          onClose={() => setPickerIdentity(undefined)}
        />
      )}
    </Dialog>
  );
}

/**
 * 节点内图片/视频默认可拖拽；预览改为页内 Dialog，不再打开新标签页。
 * 音频只在播放控件上隔离拖动，外围留白仍可移动节点。
 */
type PreviewMediaElement = HTMLImageElement | HTMLVideoElement;
type ImagePrefetchIntent = 'pointer' | 'focus';
type PreviewPress = {
  enabled: boolean;
  released: boolean;
  pointerId: number;
  x: number;
  y: number;
};
const MEDIA_PREVIEW_MOVE_TOLERANCE = 4;

function hasPreviewModifier(
  event: Pick<ReactMouseEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
) {
  return event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
}

function MediaArtifactPreview({
  asset,
  downloadNode,
  canvasNode,
  inlineVideoControls,
  preferOriginalVideo,
  kind,
  src,
  isThumbnail = false,
  deferVideo,
  audioWaveform,
  audioTrim,
  className,
  controls,
  allowOpen,
  mediaClickPreviewEnabled,
  onRetry,
  onMediaError,
  onLoadStateChange,
  onNaturalSize,
  onInteractionChange,
}: {
  asset: Asset;
  downloadNode?: NodeDownloadContext;
  canvasNode: boolean;
  inlineVideoControls: boolean;
  preferOriginalVideo: boolean;
  kind: 'image' | 'video' | 'audio';
  src: string;
  isThumbnail?: boolean;
  deferVideo: boolean;
  audioWaveform?: boolean;
  audioTrim?: AudioTrimControls;
  className: string;
  controls: boolean;
  allowOpen: boolean;
  mediaClickPreviewEnabled: boolean;
  onRetry: () => void;
  onMediaError?: (mediaErrorCode?: number) => boolean;
  onLoadStateChange?: (state: AssetPreviewLoadState) => void;
  onNaturalSize?: (width: number, height: number) => void;
  onInteractionChange?: (active: boolean) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [loadState, setLoadState] = useState<AssetPreviewLoadState>('loading');
  const failedInline = loadState === 'error';
  const [viewerOpen, setViewerOpen] = useState(false);
  const imagePrefetch = useRef<Partial<Record<ImagePrefetchIntent, () => void>>>({});
  const restoringPreviewFocus = useRef(false);
  useEffect(() => {
    return () => {
      imagePrefetch.current.pointer?.();
      imagePrefetch.current.focus?.();
      imagePrefetch.current = {};
    };
  }, [
    allowOpen,
    asset.contentUrl,
    asset.id,
    asset.latestVersion,
    canvasNode,
    isThumbnail,
    kind,
    mediaClickPreviewEnabled,
    viewerOpen,
  ]);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [videoStarted, setVideoStarted] = useState(false);
  const [videoWaiting, setVideoWaiting] = useState(false);
  const clickedAt = useRef<number | undefined>(undefined);
  const [requested, setRequested] = useState(false);
  const [selectedPlayback, setSelectedPlayback] = useState<VideoPlaybackMode>(() =>
    preferOriginalVideo ? 'original' : 'preview',
  );
  const [hadPreview, setHadPreview] = useState(false);
  const [switchingPlayback, setSwitchingPlayback] = useState(false);
  const [playbackTransition, setPlaybackTransition] = useState<PlaybackTransition>();
  const [activeStream, setActiveStream] = useState<{ url: string; playback: VideoPlaybackMode }>();
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');
  // 首次进入视口后，封面跟随当前资产预览的生命周期，避免尺寸变化导致反复卸载。
  const [posterSeen, setPosterSeen] = useState(() => typeof IntersectionObserver === 'undefined');
  const videoRequested = kind === 'video' && (!deferVideo || requested);
  const poster = useImageThumbnail(
    deferVideo && posterSeen ? getVideoPosterSource(asset) : null,
    0,
  );
  const cached = useCachedVideoPreview(
    asset,
    videoRequested && !preferOriginalVideo && selectedPlayback === 'original',
    attempt,
  );
  const streamEnabled = videoRequested && !cached.loading && !cached.url;
  const stream = useAuthenticatedAssetUrl(
    asset,
    attempt,
    streamEnabled,
    selectedPlayback,
    switchingPlayback,
  );
  // 轻量流与画质按钮同帧就绪，切回原画后仍保留切换入口。
  const streamHasPreview = stream.playback === 'preview' || stream.previewAvailable === true;
  const previewAvailable = streamHasPreview || hadPreview;
  const intent = useVideoIntent(
    asset,
    kind === 'video' && deferVideo && visible && !videoRequested,
    selectedPlayback,
  );
  const { stop: stopVideoIntent } = intent;
  useEffect(() => {
    if (cached.url) {
      setActiveStream({ url: cached.url, playback: 'original' });
      setSwitchingPlayback(false);
    } else if (streamEnabled && stream.url && !stream.loading && !stream.error) {
      setActiveStream({ url: stream.url, playback: stream.playback });
      if (switchingPlayback) setSwitchingPlayback(false);
    }
  }, [
    cached.url,
    stream.error,
    stream.loading,
    stream.playback,
    stream.url,
    streamEnabled,
    switchingPlayback,
  ]);
  // 原画缓存读取期间只保留上一次已授权的播放地址。
  const signedStream = streamEnabled ? stream.url : undefined;
  const streamUrl =
    kind !== 'video'
      ? src
      : cached.url || signedStream || (switchingPlayback ? activeStream?.url : undefined);
  const streamError = streamEnabled && !streamUrl ? stream.error : undefined;
  const actualPlayback = cached.url
    ? 'original'
    : streamUrl === activeStream?.url
      ? (activeStream?.playback ?? stream.playback)
      : stream.playback;
  const pendingPlay = useRef(false);
  useEffect(() => {
    onInteractionChange?.(viewerOpen || videoPlaying);
    return () => onInteractionChange?.(false);
  }, [onInteractionChange, viewerOpen, videoPlaying]);
  /** 缓存图片可能在 effect 前完成加载，复核元素状态以免重新盖上加载遮罩。 */
  const imageRef = useRef<HTMLImageElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const mediaShellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!onNaturalSize || !poster.url.startsWith('blob:')) return;
    // The thumbnail cache already loaded this Blob. Decode its size without opening the video.
    const image = new Image();
    image.onload = () => {
      if (!videoRef.current?.videoWidth) onNaturalSize(image.naturalWidth, image.naturalHeight);
    };
    image.src = poster.url;
    return () => {
      image.onload = null;
    };
  }, [onNaturalSize, poster.url]);
  const centralPlayButton = useRef<HTMLButtonElement>(null);
  const focusInlinePlayback = useRef(false);
  const automaticQuality = useRef(true);
  const lastStall = useRef<{ at: number; time: number } | undefined>(undefined);
  const advancedSinceWait = useRef(false);
  const requestPlaybackChange = (next: VideoPlaybackMode, automatic = false) => {
    automaticQuality.current = false;
    if (next === selectedPlayback && next === actualPlayback) return;
    const video = videoRef.current;
    // 对话框的手动画质操作由 MediaPreviewPlayer 自己恢复进度。自动降档由节点统一处理。
    if (video && (!viewerOpen || automatic)) {
      setPlaybackTransition({
        source: video.getAttribute('src') ?? '',
        currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        wasPlaying: !video.paused && !video.ended,
      });
    }
    setPlaybackError(undefined);
    setSwitchingPlayback(true);
    if (next === selectedPlayback) setAttempt((current) => current + 1);
    else setSelectedPlayback(next);
  };
  useEffect(() => {
    if (streamHasPreview) setHadPreview(true);
    if (switchingPlayback && stream.error && streamUrl && actualPlayback !== selectedPlayback) {
      setPlaybackError(`视频画质切换失败：${stream.error}`);
      setSelectedPlayback(actualPlayback);
      setPlaybackTransition(undefined);
      setSwitchingPlayback(false);
    }
  }, [
    actualPlayback,
    selectedPlayback,
    stream.error,
    streamHasPreview,
    streamUrl,
    switchingPlayback,
  ]);
  useEffect(() => {
    const video = videoRef.current;
    const shell = mediaShellRef.current;
    if (!video || kind !== 'video') return;
    const pause = () => {
      pendingPlay.current = false;
      stopVideoIntent();
      clickedAt.current = undefined;
      setVideoWaiting(false);
      setPlaybackTransition((transition) =>
        transition?.wasPlaying ? { ...transition, wasPlaying: false } : transition,
      );
      video.pause();
    };
    const pauseIfHidden = () => {
      if (document.hidden) pause();
    };
    let active = true;
    const observer =
      !shell || !deferVideo || viewerOpen || typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver((entries) => {
            const entry = entries.at(-1);
            if (!active || !entry) return;
            setVisible(entry.isIntersecting);
            if (entry.isIntersecting) setPosterSeen(true);
            else pause();
          });
    if (shell) observer?.observe(shell);
    document.addEventListener('visibilitychange', pauseIfHidden);
    return () => {
      active = false;
      observer?.disconnect();
      document.removeEventListener('visibilitychange', pauseIfHidden);
    };
  }, [viewerOpen, kind, deferVideo, failedInline, stopVideoIntent]);
  /** 记录按下时是否已打开节点编辑器，避免选中节点的同步更新吞掉第一次点击。 */
  const previewPress = useRef<PreviewPress | null>(null);
  const previewTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    return () => window.clearTimeout(previewTimer.current);
  }, [src, mediaClickPreviewEnabled]);
  /** 播放策略或解码器拒绝播放时保留原因，并允许用户再次尝试。 */
  const [playbackError, setPlaybackError] = useState<string>();

  useLayoutEffect(() => {
    const image = kind === 'image' ? imageRef.current : null;
    setLoadState(
      kind === 'video'
        ? 'ready'
        : image?.complete
          ? image.naturalWidth > 0
            ? 'ready'
            : 'error'
          : 'loading',
    );
    setVideoPlaying(false);
    setPlaybackError(undefined);
  }, [attempt, kind, src]);
  useReportLoadState(streamError ? 'error' : loadState, onLoadStateChange);

  const canPreviewInDialog = allowOpen && (kind === 'image' || kind === 'video');
  const canvasMedia = canvasNode && (kind === 'image' || kind === 'video');
  const canActivateMedia = canPreviewInDialog && !viewerOpen && (canvasMedia || kind === 'image');
  const keyboardPreview = canvasMedia && canActivateMedia && mediaClickPreviewEnabled;
  const previewName = `预览${mediaKindLabel(kind)}：${asset.name}`;
  const showInlineControls = controls && !canPreviewInDialog;
  /** 节点内视频用自定义播放按钮，避免原生控件挡住拖拽。 */
  const useNativeVideoControls = kind === 'video' && controls && !canPreviewInDialog;
  const mediaClassName = `asset-preview-${kind} artifact-preview-media ${className}${canvasMedia ? ' artifact-preview-node-media' : ''}`;
  const markReady = () => setLoadState('ready');
  const markError = (mediaErrorCode?: number) => {
    const recovering = (kind === 'video' ? stream.recover : onMediaError)?.(mediaErrorCode);
    if (!recovering) {
      if (
        kind === 'video' &&
        mediaErrorCode !== 1 &&
        selectedPlayback === 'preview' &&
        actualPlayback === 'preview' &&
        !switchingPlayback
      ) {
        pendingPlay.current =
          requested && (videoPlaying || videoWaiting || clickedAt.current !== undefined);
        requestPlaybackChange('original', true);
        return true;
      }
      setLoadState('error');
      setVideoWaiting(false);
    } else if (kind === 'video' && (!deferVideo || visible) && !document.hidden) {
      const current = videoRef.current;
      if (current && current.currentTime > 0 && !current.ended) {
        setPlaybackTransition({
          source: current.getAttribute('src') ?? '',
          currentTime: current.currentTime,
          wasPlaying: false,
        });
      }
      // 已暂停的视频只恢复位置。首帧之前失败时仍保留首次点击的播放意图。
      pendingPlay.current =
        requested && (videoPlaying || videoWaiting || clickedAt.current !== undefined);
      setVideoWaiting(pendingPlay.current);
    }
    return Boolean(recovering);
  };
  const retryVideo = () => {
    pendingPlay.current = !viewerOpen;
    setVideoWaiting(!viewerOpen);
    clickedAt.current = performance.now();
    setRequested(true);
    setLoadState('ready');
    setPlaybackTransition(undefined);
    setAttempt((current) => current + 1);
  };
  /** 切换节点内播放；播放失败保留浏览器错误并提供原位重试。 */
  const toggleVideoPlayback = () => {
    const video = videoRef.current;
    if (!video) return;
    if (!streamUrl) {
      if (pendingPlay.current) return;
      clickedAt.current = performance.now();
      setVideoWaiting(true);
      pendingPlay.current = true;
      setRequested(true);
      return;
    }
    setRequested(true);
    const replay = inlineVideoControls && video.ended;
    if (video.paused || replay) {
      clickedAt.current ??= performance.now();
      setVideoWaiting(video.readyState < 3 || replay);
      setPlaybackError(undefined);
      if (replay && stream.refreshIfExpired()) {
        pendingPlay.current = true;
        return;
      }
      if (replay) {
        try {
          video.currentTime = 0;
        } catch {
          // 流不支持跳转时，由浏览器重载当前源后重播。
        }
        if (video.currentTime > 0 && !video.seeking) video.load();
      }
      void video.play()?.catch((reason: unknown) => {
        if (
          videoRef.current !== video ||
          video.getAttribute('src') !== streamUrl ||
          video.error ||
          (reason instanceof DOMException && reason.name === 'AbortError')
        )
          return;
        const detail = reason instanceof Error ? reason.message : '浏览器未能开始播放';
        clickedAt.current = undefined;
        setVideoWaiting(false);
        setPlaybackError(`视频播放失败：${detail}。请点击播放按钮重试。`);
      });
    } else {
      video.pause();
    }
  };
  useEffect(() => {
    if (!pendingPlay.current || !streamUrl || viewerOpen) return;
    pendingPlay.current = false;
    if (!document.hidden) toggleVideoPlayback();
  }, [streamUrl, viewerOpen]);
  const showViewer = () => {
    window.clearTimeout(previewTimer.current);
    pendingPlay.current = false;
    setVideoWaiting(false);
    clickedAt.current = undefined;
    focusInlinePlayback.current = false;
    if (kind === 'video') setRequested(true);
    setViewerOpen(true);
  };
  const openViewer = (event: { preventDefault(): void; stopPropagation(): void }) => {
    event.preventDefault();
    event.stopPropagation();
    showViewer();
  };
  const trackMediaPress = (event: ReactPointerEvent<PreviewMediaElement>) => {
    const press = previewPress.current;
    if (!press || press.released) return;
    if (
      event.pointerId !== press.pointerId ||
      hasPreviewModifier(event) ||
      Math.hypot(event.clientX - press.x, event.clientY - press.y) > MEDIA_PREVIEW_MOVE_TOLERANCE
    ) {
      press.enabled = false;
    }
    if (event.type === 'pointerup') press.released = true;
  };
  const cancelMediaPress = () => {
    if (previewPress.current) previewPress.current.enabled = false;
  };
  const startImagePrefetch = (source: ImagePrefetchIntent) => {
    if (kind !== 'image' || !isThumbnail || viewerOpen || imagePrefetch.current[source]) return;
    const release = prefetchOriginalImage(resolveOriginalImageAsset(asset));
    if (release) imagePrefetch.current[source] = release;
  };
  const stopImagePrefetch = (source: ImagePrefetchIntent) => {
    imagePrefetch.current[source]?.();
    delete imagePrefetch.current[source];
  };
  const prefetchMedia = (source: ImagePrefetchIntent) => {
    if (!mediaClickPreviewEnabled) return;
    startImagePrefetch(source);
    intent.schedule();
  };
  const mediaPreviewProps = canActivateMedia
    ? {
        ...(keyboardPreview
          ? {
              role: 'button',
              tabIndex: 0,
              'aria-haspopup': 'dialog' as const,
              'aria-label': previewName,
              onKeyDown: (event: ReactKeyboardEvent<PreviewMediaElement>) => {
                if (
                  !event.repeat &&
                  !hasPreviewModifier(event) &&
                  (event.key === 'Enter' || event.key === ' ')
                ) {
                  openViewer(event);
                }
              },
              onFocus: (event: ReactFocusEvent<PreviewMediaElement>) => {
                if (restoringPreviewFocus.current) return;
                if (event.currentTarget.matches(':focus-visible')) prefetchMedia('focus');
              },
              onBlur: () => {
                stopImagePrefetch('focus');
                intent.stop();
              },
            }
          : {}),
        onPointerDown: (event: ReactPointerEvent<PreviewMediaElement>) => {
          previewPress.current = {
            enabled:
              mediaClickPreviewEnabled &&
              (!canvasMedia ||
                (event.button === 0 && event.isPrimary !== false && !hasPreviewModifier(event))),
            released: false,
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
          };
        },
        onPointerCancel: () => {
          stopImagePrefetch('pointer');
          if (canvasMedia) cancelMediaPress();
          else previewPress.current = null;
        },
        onPointerMove: canvasMedia ? trackMediaPress : undefined,
        onPointerUp: canvasMedia ? trackMediaPress : undefined,
        onPointerEnter: canvasMedia
          ? (event: ReactPointerEvent<PreviewMediaElement>) => {
              if (event.pointerType === 'mouse') prefetchMedia('pointer');
            }
          : undefined,
        onPointerLeave: canvasMedia
          ? () => {
              // 触屏先抬起并离开画面，随后才触发 click。
              if (!previewPress.current?.released) cancelMediaPress();
              stopImagePrefetch('pointer');
              intent.stop();
            }
          : undefined,
        onClick: (event: ReactMouseEvent<PreviewMediaElement>) => {
          const press = previewPress.current;
          previewPress.current = null;
          // 桌面双击留给画布菜单，触屏和键盘仍直接预览。
          const mouseClick =
            canvasMedia &&
            event.detail > 0 &&
            'pointerType' in event.nativeEvent &&
            event.nativeEvent.pointerType === 'mouse';
          if (mouseClick) {
            window.clearTimeout(previewTimer.current);
            if (event.detail > 1) return;
          }
          const enabled = press?.enabled ?? mediaClickPreviewEnabled;
          if (!enabled) return;
          if (
            canvasMedia &&
            (hasPreviewModifier(event) ||
              (!press && (!mediaClickPreviewEnabled || event.detail > 0)))
          )
            return;
          if (mouseClick) {
            event.preventDefault();
            event.stopPropagation();
            previewTimer.current = window.setTimeout(showViewer, 300);
          } else {
            openViewer(event);
          }
        },
      }
    : undefined;
  const media =
    kind === 'image' ? (
      <img
        key={`${src}:${attempt}`}
        ref={imageRef}
        className={mediaClassName}
        src={src}
        alt={asset.name}
        draggable={false}
        decoding="async"
        onLoad={(event) => {
          markReady();
          if (!isThumbnail)
            onNaturalSize?.(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight);
        }}
        onError={() => markError()}
        {...mediaPreviewProps}
      />
    ) : kind === 'video' ? (
      <video
        ref={videoRef}
        className={mediaClassName}
        poster={poster.url || undefined}
        preload={
          viewerOpen || videoPlaying || playbackTransition?.wasPlaying
            ? 'auto'
            : playbackTransition
              ? 'metadata'
              : 'none'
        }
        src={streamUrl || undefined}
        muted
        controls={useNativeVideoControls && Boolean(streamUrl)}
        draggable={false}
        playsInline
        {...mediaPreviewProps}
        onLoadedMetadata={(event) => {
          markReady();
          const transition = playbackTransition;
          const video = event.currentTarget;
          if (
            transition &&
            streamUrl &&
            transition.source !== streamUrl &&
            (!video.currentSrc || video.currentSrc === video.src)
          ) {
            setPlaybackTransition(undefined);
            try {
              const maxTime = Number.isFinite(video.duration)
                ? Math.max(0, video.duration - 0.05)
                : transition.currentTime;
              video.currentTime = Math.min(transition.currentTime, maxTime);
            } catch {
              // Keep the new source playable if its seek range is not ready.
            }
            if (transition.wasPlaying) void event.currentTarget.play()?.catch(() => {});
          }
          onNaturalSize?.(event.currentTarget.videoWidth, event.currentTarget.videoHeight);
        }}
        onError={(event) => {
          if (!viewerOpen && streamUrl) markError(event.currentTarget.error?.code);
        }}
        onSeeking={() => {
          lastStall.current = undefined;
          advancedSinceWait.current = false;
        }}
        onWaiting={(event) => {
          const video = event.currentTarget;
          if (video.paused || video.ended || document.hidden) return;
          if (!viewerOpen) setVideoWaiting(true);
          // 排除首帧、拖动、重复事件和解码等待。用户手动选择画质后不再自动切换。
          if (!advancedSinceWait.current || video.seeking || video.currentTime <= 0) return;
          advancedSinceWait.current = false;
          if (
            !automaticQuality.current ||
            !previewAvailable ||
            actualPlayback !== 'original' ||
            switchingPlayback ||
            playbackTransition ||
            !Number.isFinite(video.duration) ||
            video.duration - video.currentTime < 1 ||
            videoBuffer(video).ahead >= 1
          )
            return;
          const now = performance.now();
          if (
            lastStall.current &&
            now - lastStall.current.at < 15000 &&
            video.currentTime > lastStall.current.time
          ) {
            requestPlaybackChange('preview', true);
          }
          lastStall.current = { at: now, time: video.currentTime };
        }}
        onPlaying={() => {
          advancedSinceWait.current = true;
          setVideoWaiting(false);
          const start = clickedAt.current;
          clickedAt.current = undefined;
          if (start === undefined) return;
          try {
            performance.clearMeasures('canvas.video.click-to-playing');
            performance.measure('canvas.video.click-to-playing', { start });
          } catch {
            // 性能面板不可用时不影响播放。
          }
        }}
        onPlay={() => {
          setRequested(true);
          setVideoPlaying(true);
          setPlaybackError(undefined);
          if (inlineVideoControls && !videoStarted) {
            focusInlinePlayback.current = document.activeElement === centralPlayButton.current;
            setVideoStarted(true);
          }
        }}
        onPause={(event) => {
          lastStall.current = undefined;
          advancedSinceWait.current = false;
          if (
            playbackTransition?.wasPlaying &&
            playbackTransition.source === event.currentTarget.getAttribute('src')
          ) {
            setPlaybackTransition({ ...playbackTransition, wasPlaying: false });
          }
          setVideoPlaying(false);
          if (!pendingPlay.current) {
            setVideoWaiting(false);
            clickedAt.current = undefined;
          }
        }}
        onEnded={() => {
          setVideoPlaying(false);
          setVideoWaiting(false);
        }}
      />
    ) : audioWaveform ? (
      <CanvasAudioPlayer
        key={`${src}:${attempt}`}
        asset={asset}
        src={src}
        trim={audioTrim}
        playing={videoPlaying}
        onPlayingChange={setVideoPlaying}
        onReady={markReady}
        onError={markError}
        onRetry={onRetry}
      />
    ) : (
      <audio
        key={`${src}:${attempt}`}
        className={`${mediaClassName}${controls ? ' nodrag nopan nowheel' : ''}`}
        src={src}
        controls={controls}
        preload="metadata"
        onPlay={() => setVideoPlaying(true)}
        onPause={() => setVideoPlaying(false)}
        onEnded={() => setVideoPlaying(false)}
        onLoadedMetadata={markReady}
        onError={(event) => markError(event.currentTarget.error?.code)}
      />
    );

  if (!viewerOpen && (streamError || loadState === 'error')) {
    return (
      <ArtifactState
        className={`artifact-preview-media-shell ${className}`}
        state="error"
        message={streamError || `${mediaKindLabel(kind)}加载失败`}
        actionLabel="重新加载"
        onAction={() => {
          if (kind === 'video') {
            retryVideo();
          } else {
            setAttempt((current) => current + 1);
            onRetry();
          }
        }}
      />
    );
  }

  const showNodeVideoControls =
    kind === 'video' && inlineVideoControls && videoStarted && !viewerOpen && loadState === 'ready';
  const showVideoWait = kind === 'video' && !viewerOpen && videoWaiting && !playbackError;
  const qualityButton = kind === 'video' && previewAvailable && !viewerOpen && (
    <Button
      type="button"
      className="artifact-preview-quality-button nodrag nopan nowheel"
      aria-label={actualPlayback === 'preview' ? '切换原画' : '切换轻量预览'}
      disabled={stream.loading || cached.loading}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        requestPlaybackChange(actualPlayback === 'preview' ? 'original' : 'preview');
      }}
    >
      {stream.loading || cached.loading
        ? '正在切换…'
        : actualPlayback === 'preview'
          ? '原画'
          : '轻量'}
    </Button>
  );
  const expandButton = canPreviewInDialog && !canvasMedia && (
    <Button
      type="button"
      className="artifact-preview-open-button nodrag nopan nowheel"
      aria-label={previewName}
      title={`预览${mediaKindLabel(kind)}`}
      onPointerEnter={(event) => {
        startImagePrefetch('pointer');
        if (event.pointerType === 'mouse') intent.schedule();
      }}
      onPointerLeave={() => {
        stopImagePrefetch('pointer');
        intent.stop();
      }}
      onPointerCancel={() => stopImagePrefetch('pointer')}
      onFocus={(event) => {
        if (event.currentTarget.matches(':focus-visible')) intent.schedule();
      }}
      onBlur={intent.stop}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={openViewer}
    >
      <Expand className="artifact-preview-open-icon" size={24} aria-hidden="true" />
    </Button>
  );

  const capturePointer = kind !== 'audio' && (showInlineControls || useNativeVideoControls);
  return (
    <div
      ref={mediaShellRef}
      className={`artifact-preview-media-shell artifact-preview-${kind}-shell ${className}${capturePointer ? ' nodrag nopan nowheel' : ''}`}
    >
      {media}
      {playbackError && (
        <Typography.Text type="danger" role="alert" className="artifact-preview-playback-error">
          {playbackError}
        </Typography.Text>
      )}
      {kind === 'video' &&
        controls &&
        !videoPlaying &&
        loadState === 'ready' &&
        (!inlineVideoControls || (!videoStarted && !viewerOpen)) && (
          <Button
            type="button"
            ref={centralPlayButton}
            className="artifact-preview-play-button nodrag nopan nowheel"
            aria-label="播放视频"
            title="播放视频"
            aria-busy={showVideoWait}
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse') intent.schedule();
            }}
            onPointerLeave={intent.stop}
            onFocus={(event) => {
              if (event.currentTarget.matches(':focus-visible')) intent.schedule();
            }}
            onBlur={intent.stop}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              if (!showVideoWait) toggleVideoPlayback();
            }}
          >
            <span aria-hidden="true" className="artifact-preview-play-icon" />
          </Button>
        )}
      {showNodeVideoControls ? (
        <NodeVideoControls
          videoRef={videoRef}
          playing={videoPlaying}
          focusPlayback={focusInlinePlayback.current}
          onTogglePlayback={toggleVideoPlayback}
        >
          {qualityButton}
          {expandButton}
        </NodeVideoControls>
      ) : (
        (!inlineVideoControls || !viewerOpen) && (
          <>
            {qualityButton}
            {expandButton}
          </>
        )
      )}
      {canPreviewInDialog && viewerOpen && (
        <AssetViewerDialog
          asset={asset}
          downloadNode={downloadNode}
          open={viewerOpen}
          onOpenChange={(open) => {
            if (!open && kind === 'video' && videoRef.current?.error) setLoadState('error');
            setViewerOpen(open);
          }}
          onCloseAutoFocus={
            canvasMedia && mediaClickPreviewEnabled
              ? (event) => {
                  const media = kind === 'image' ? imageRef.current : videoRef.current;
                  if (!media?.isConnected) return;
                  event.preventDefault();
                  restoringPreviewFocus.current = kind === 'image';
                  try {
                    media.focus({ preventScroll: true });
                  } finally {
                    restoringPreviewFocus.current = false;
                  }
                }
              : undefined
          }
          onSharedVideoRetry={retryVideo}
          onSharedVideoError={markError}
          onSharedVideoRefreshExpired={stream.refreshIfExpired}
          sharedVideoError={streamError}
          src={isThumbnail ? undefined : streamUrl}
          sharedVideo={kind === 'video' ? (videoRef.current ?? undefined) : undefined}
          playback={actualPlayback}
          canSwitchPlayback={previewAvailable}
          playbackSwitchPending={stream.loading || cached.loading}
          onPlaybackChange={kind === 'video' ? requestPlaybackChange : undefined}
          placeholderSrc={isThumbnail && loadState === 'ready' ? src : undefined}
          onNaturalSize={onNaturalSize}
        />
      )}
      {showVideoWait && (
        <span className="artifact-video-wait" role="status" aria-live="polite">
          <LoaderCircle className="spin" size={15} aria-hidden="true" />
          <span>{videoStarted ? '正在缓冲…' : '正在加载视频…'}</span>
        </span>
      )}
      {loadState === 'loading' && kind !== 'video' && (
        <span className="artifact-preview-loading" aria-live="polite">
          <LoaderCircle className="spin" size={16} aria-hidden="true" />
          正在加载{mediaKindLabel(kind)}…
        </span>
      )}
    </div>
  );
}

/** 只有未指定版本的资产才可使用服务端当前波形，冻结版本从播放源解码。 */
function CanvasAudioPlayer({
  asset,
  ...props
}: Omit<ComponentProps<typeof AudioWaveform>, 'waveformSrc'>) {
  const contentPath = `/v1/assets/${encodeURIComponent(asset.id)}/content`;
  const current = !asset.latestVersion && asset.contentUrl === contentPath;
  const derivative = useAuthenticatedAssetUrl(
    { ...asset, contentUrl: contentPath.replace(/\/content$/, '/derivatives/waveform') },
    0,
    current,
  );
  return (
    <AudioWaveform
      {...props}
      asset={asset}
      waveformSrc={current ? (derivative.loading ? null : derivative.url) : undefined}
    />
  );
}

function FileArtifactPreview({
  asset,
  downloadNode,
  src,
  className,
  onRetry,
  onLoadStateChange,
}: {
  asset: Asset;
  downloadNode?: NodeDownloadContext;
  src: string;
  className: string;
  onRetry: () => void;
  onLoadStateChange?: (state: AssetPreviewLoadState) => void;
}) {
  const loadState = useFileLoadState(src, onLoadStateChange);
  if (loadState === 'loading') {
    return (
      <div className={`artifact-preview-file-pending ${className}`} role="status">
        <LoaderCircle className="spin" size={16} aria-hidden="true" />
        正在检查文件…
      </div>
    );
  }
  if (loadState === 'error') {
    return (
      <ArtifactState
        className={className}
        state="error"
        message="文件产物加载失败"
        actionLabel="重新加载"
        onAction={onRetry}
      />
    );
  }
  return (
    <div className={`artifact-preview-file ${className} nodrag nopan nowheel`}>
      <FileText className="artifact-preview-file-icon" size={22} aria-hidden="true" />
      <span className="artifact-preview-file-copy">
        <strong title={asset.name}>{asset.name}</strong>
        <span title={`${asset.mimeType} · ${formatBytes(asset.sizeBytes)}`}>
          {asset.mimeType} · {formatBytes(asset.sizeBytes)}
        </span>
      </span>
      <a
        className="artifact-preview-action"
        href={src}
        download={
          downloadNode ? nodeDownloadFilename(asset.name, asset.mimeType, downloadNode) : asset.name
        }
        aria-label={`下载文件：${asset.name}`}
        title="下载文件"
      >
        <Download size={16} aria-hidden="true" />
      </a>
    </div>
  );
}

function ArtifactState({
  className = '',
  state,
  message,
  actionLabel,
  onAction,
  onSlowImageRetry,
  onLoadStateChange,
}: {
  className?: string;
  state: 'error' | 'missing' | 'loading';
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  onSlowImageRetry?: () => void;
  onLoadStateChange?: (state: AssetPreviewLoadState) => void;
}) {
  useReportLoadState(state, onLoadStateChange);
  const [slow, setSlow] = useState(false);
  const watchImage = state === 'loading' && Boolean(onSlowImageRetry);
  useEffect(() => {
    if (!watchImage) return;
    const timer = setTimeout(() => setSlow(true), SLOW_IMAGE_PREVIEW_MS);
    return () => clearTimeout(timer);
  }, [watchImage]);
  if (state === 'loading') {
    return (
      <div
        className={`artifact-preview-state artifact-preview-state-${state} ${className}`}
        role="status"
      >
        <LoaderCircle className="spin" size={18} aria-hidden="true" />
        {slow && onSlowImageRetry ? (
          <>
            <span>图片仍在加载，可继续等待或下载原图</span>
            <AntdButton
              className="artifact-preview-retry nodrag nopan"
              icon={<RefreshCw size={14} aria-hidden="true" />}
              onClick={(event) => {
                event.stopPropagation();
                onSlowImageRetry();
              }}
            >
              重新加载预览
            </AntdButton>
          </>
        ) : (
          <span>{message}</span>
        )}
      </div>
    );
  }
  return (
    <Alert
      type="error"
      banner
      className={`artifact-preview-state artifact-preview-state-${state} ${className}`}
      icon={<TriangleAlert size={18} aria-hidden="true" />}
      title={<span>{message}</span>}
      action={
        actionLabel && onAction ? (
          <AntdButton
            autoInsertSpace={false}
            className="artifact-preview-retry nodrag nopan"
            onClick={onAction}
            icon={<RefreshCw size={14} aria-hidden="true" />}
          >
            {actionLabel}
          </AntdButton>
        ) : undefined
      }
    />
  );
}

export function AuthenticatedAssetLink({
  asset,
  className,
  children,
  current,
}: {
  asset: Asset;
  className?: string;
  children: ReactNode;
  current?: boolean;
}) {
  const { url: href, loading, error } = useAuthenticatedAssetUrl(asset, 0);
  if (loading || error)
    return (
      <span className={className} title={error}>
        {children}
      </span>
    );
  return (
    <a
      className={className}
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-current={current ? 'true' : undefined}
    >
      {children}
    </a>
  );
}

export function TextResultContent({
  url,
  className = '',
  copyable = true,
  expandable = true,
  editable = false,
  onChange,
  onSave,
  onRetry,
  onLoadStateChange,
  onInteractionChange,
}: {
  url: string;
  className?: string;
  copyable?: boolean;
  /** 使用已加载的完整正文放大查看；已有资源弹窗关闭此入口，避免嵌套。 */
  expandable?: boolean;
  /** 是否将文字结果渲染为可直接编辑的文本框。 */
  editable?: boolean;
  /** 编辑结果时回传最新文本。 */
  onChange?: (value: string) => void;
  /** 提交用户草稿并等待持久化完成；失败时保留编辑态与错误。 */
  onSave?: (value: string) => Promise<void>;
  onRetry?: () => void;
  onLoadStateChange?: (state: AssetPreviewLoadState) => void;
  /** 草稿与保存期间阻止画布卸载文字编辑器。 */
  onInteractionChange?: (active: boolean) => void;
}) {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [expanded, setExpanded] = useState(false);
  const expandTriggerRef = useRef<HTMLButtonElement>(null);
  const viewerTitleId = useId();
  /** 草稿与远端正文分离，Esc 取消不会改写资产。 */
  const [draft, setDraft] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    onInteractionChange?.(expanded || draft !== null || saving);
    return () => onInteractionChange?.(false);
  }, [onInteractionChange, expanded, draft, saving]);
  const savingRef = useRef(false);
  const composingRef = useRef(false);
  const cancelRef = useRef(false);
  const callbackRef = useRef(onLoadStateChange);
  callbackRef.current = onLoadStateChange;

  useEffect(() => {
    let active = true;
    setContent(null);
    setError(null);
    setCopyState('idle');
    setExpanded(false);
    if (!url) {
      callbackRef.current?.('missing');
      return () => {
        active = false;
      };
    }

    callbackRef.current?.('loading');
    const resolvedUrl = resolveUploadUrl(url, API_BASE_URL);
    // Signed S3/CDN URLs must never receive this application's Bearer token.
    const request = isApiResultUrl(resolvedUrl) ? apiFetch(resolvedUrl) : fetch(resolvedUrl);
    void request
      .then(async (response) => {
        if (!response.ok) throw new Error(`结果读取失败（${response.status}）`);
        return response.text();
      })
      .then((value) => {
        if (!active) return;
        setContent(value);
        callbackRef.current?.('ready');
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setError(reason instanceof Error ? reason.message : '结果读取失败');
        callbackRef.current?.('error');
      });
    return () => {
      active = false;
    };
  }, [attempt, url]);

  if (!url) {
    return <ArtifactState className={className} state="missing" message="产物不存在或已失效" />;
  }
  if (error && draft === null) {
    return (
      <ArtifactState
        className={className}
        state="error"
        message={`文字产物加载失败：${error}`}
        actionLabel="重新加载"
        onAction={() => {
          setAttempt((current) => current + 1);
          onRetry?.();
        }}
      />
    );
  }
  if (content === null && draft === null) {
    return (
      <p
        className={`artifact-preview-text-pending inspector-result-pending ${className}`}
        role="status"
      >
        <LoaderCircle className="spin" size={15} aria-hidden="true" />
        正在读取文字结果…
      </p>
    );
  }

  const copyContent = async () => {
    try {
      await writeTextToClipboard(draft ?? content ?? '');
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  /** 失焦只提交一次，输入法组合及取消引起的失焦不保存。 */
  const commitDraft = async () => {
    if (!onSave || draft === null || savingRef.current || composingRef.current || cancelRef.current)
      return;
    if (draft === content && !saveError) {
      setDraft(null);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave(draft);
      setContent(draft);
      setDraft(null);
    } catch (reason) {
      setSaveError(reason instanceof Error ? reason.message : '文字保存失败');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <div
      className={`artifact-preview-text-content ${className}${draft !== null ? ' nodrag nopan nowheel' : ''}`}
    >
      {copyable || expandable ? (
        <div className="artifact-preview-text-toolbar">
          {expandable && (
            <Button
              ref={expandTriggerRef}
              type="button"
              className="artifact-preview-action nodrag nopan"
              aria-label="放大查看文字结果"
              title="放大查看文字结果"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                setExpanded(true);
              }}
            >
              <Expand size={14} aria-hidden="true" />
            </Button>
          )}
          {copyable && (
            <Button
              type="button"
              className="artifact-preview-action nodrag nopan"
              onClick={() => void copyContent()}
              aria-label="复制文字结果"
              title="复制文字结果"
            >
              <Copy size={14} aria-hidden="true" />
            </Button>
          )}
          <span aria-live="polite">
            {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : ''}
          </span>
        </div>
      ) : null}
      {draft !== null ? (
        <>
          <Textarea
            autoFocus
            className="inspector-result-text artifact-preview-text-body artifact-preview-text-editor nodrag nopan nowheel"
            aria-label="编辑文字结果"
            value={draft}
            readOnly={saving}
            onChange={(event) => setDraft(event.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false;
              if (document.activeElement !== event.currentTarget) void commitDraft();
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (
                event.key === 'Escape' &&
                !event.nativeEvent.isComposing &&
                !composingRef.current &&
                !savingRef.current
              ) {
                cancelRef.current = true;
                setDraft(null);
                setSaveError(null);
              }
            }}
            onKeyUp={(event) => event.stopPropagation()}
            onBlur={() => void commitDraft()}
          />
          {saving && <span role="status">正在保存…</span>}
          {saveError && (
            <Alert
              type="error"
              banner
              title={saveError}
              action={
                <AntdButton
                  autoInsertSpace={false}
                  className="artifact-preview-action"
                  onClick={() => void commitDraft()}
                >
                  重试保存
                </AntdButton>
              }
            />
          )}
        </>
      ) : editable ? (
        <Textarea
          className="inspector-result-text artifact-preview-text-body artifact-preview-text-editor"
          value={content ?? ''}
          aria-label="编辑文字结果"
          onChange={(event) => {
            setContent(event.target.value);
            onChange?.(event.target.value);
          }}
        />
      ) : (
        <pre
          className="inspector-result-text artifact-preview-text-body"
          tabIndex={onSave ? 0 : undefined}
          aria-label={onSave ? '文字结果' : undefined}
          onDoubleClick={
            onSave
              ? (event) => {
                  event.stopPropagation();
                  cancelRef.current = false;
                  setDraft(content);
                }
              : undefined
          }
          onKeyDown={
            onSave
              ? (event) => {
                  if (event.key === 'Enter' || event.key === 'F2') {
                    event.preventDefault();
                    event.stopPropagation();
                    cancelRef.current = false;
                    setDraft(content);
                  }
                }
              : undefined
          }
        >
          {content}
        </pre>
      )}
      <Dialog open={expandable && expanded} onOpenChange={setExpanded}>
        {expandable && expanded && (
          <DialogContent
            className="artifact-preview-viewer artifact-preview-text-viewer nodrag nopan nowheel"
            overlayClassName="artifact-preview-viewer-backdrop"
            style={{ display: 'inline-flex', padding: '12px 12px 16px' }}
            aria-labelledby={viewerTitleId}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') event.stopPropagation();
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              expandTriggerRef.current?.focus({ preventScroll: true });
            }}
          >
            <div className="artifact-preview-viewer-header">
              <DialogTitle id={viewerTitleId}>文字结果</DialogTitle>
              <div className="artifact-preview-viewer-actions">
                {copyable && (
                  <>
                    <span className="artifact-preview-text-copy-status" aria-live="polite">
                      {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : ''}
                    </span>
                    <Button
                      type="button"
                      className="artifact-preview-viewer-download"
                      aria-label="复制文字结果"
                      onClick={() => void copyContent()}
                    >
                      <Copy size={14} aria-hidden="true" />
                      复制
                    </Button>
                  </>
                )}
                <DialogClose asChild>
                  <Button
                    type="button"
                    className="artifact-preview-viewer-close"
                    aria-label="关闭文字结果"
                    title="关闭"
                  >
                    <X size={17} aria-hidden="true" />
                  </Button>
                </DialogClose>
              </div>
            </div>
            <pre
              className="inspector-result-text artifact-preview-text-body"
              aria-label="完整文字结果"
              tabIndex={0}
            >
              {draft ?? content}
            </pre>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}

function useReportLoadState(
  state: AssetPreviewLoadState,
  onLoadStateChange?: (state: AssetPreviewLoadState) => void,
) {
  const callbackRef = useRef(onLoadStateChange);
  callbackRef.current = onLoadStateChange;
  useEffect(() => {
    callbackRef.current?.(state);
  }, [state]);
}

function useFileLoadState(
  src: string,
  onLoadStateChange?: (state: AssetPreviewLoadState) => void,
): AssetPreviewLoadState {
  const [state, setState] = useState<AssetPreviewLoadState>('loading');

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const resolvedUrl = resolveUploadUrl(src, API_BASE_URL);

    setState('loading');
    if (!isApiResultUrl(resolvedUrl)) {
      setState('ready');
      return () => {
        active = false;
        controller.abort();
      };
    }

    void apiFetch(resolvedUrl, { method: 'HEAD', signal: controller.signal })
      .then((response) => {
        if (!active) return;
        // Some object stores do not implement HEAD; the download link is
        // still usable in that case, so only definite failures are errors.
        setState(
          response.ok || response.status === 405 || response.status === 501 ? 'ready' : 'error',
        );
      })
      .catch((error: unknown) => {
        if (!active || (error instanceof DOMException && error.name === 'AbortError')) return;
        setState('error');
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [src]);

  useReportLoadState(state, onLoadStateChange);
  return state;
}

function resolveArtifactKind(asset: Asset): ArtifactKind {
  const mimeType = asset.mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/xml' ||
    mimeType === 'application/javascript' ||
    mimeType.endsWith('+json') ||
    mimeType.endsWith('+xml')
  ) {
    return 'text';
  }
  if (!mimeType) return asset.mediaType;
  // 旧来源节点可能只保存图片类型而没有真实 MIME，不能将已取得的图片缩略图当作文件。
  if (mimeType === 'application/octet-stream' && asset.mediaType === 'image') return 'image';
  return 'file';
}

function mediaKindLabel(kind: 'image' | 'video' | 'audio') {
  return kind === 'image' ? '图片' : kind === 'video' ? '视频' : '音频';
}

function formatBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = sizeBytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

async function writeTextToClipboard(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }

  const textArea = document.createElement('textarea');
  textArea.value = value;
  textArea.setAttribute('readonly', '');
  textArea.style.position = 'fixed';
  textArea.style.opacity = '0';
  document.body.appendChild(textArea);
  textArea.select();
  const copied = document.execCommand?.('copy') ?? false;
  textArea.remove();
  if (!copied) throw new Error('clipboard unavailable');
}

function isApiResultUrl(value: string): boolean {
  return isApiOriginUrl(value, API_BASE_URL, window.location.href);
}
