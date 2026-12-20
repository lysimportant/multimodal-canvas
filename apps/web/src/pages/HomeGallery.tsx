import { assetSchema, type Asset } from '@multimodal-canvas/domain';
import { message, Modal, Popconfirm } from 'antd';
import {
  Check,
  Download,
  FileImage,
  Film,
  ImageOff,
  Loader2,
  LockKeyhole,
  RotateCcw,
  Trash2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent,
} from 'react';

import {
  apiFetch,
  AuthSessionChangedError,
  getAuthSessionGeneration,
  readAuthSession,
  subscribeAuthSession,
} from '../auth-client';
import { downloadProjectExport } from '../export-utils';
import { resolveUploadUrl } from '../upload-utils';
import { AssetShareButton } from '../workspace/AssetShareButton';
import { API_BASE_URL } from '../workspace/contracts';
import {
  getImageThumbnailSource,
  getVideoPosterSource,
  type ImageThumbnailSource,
} from '../workspace/image-thumbnail-cache';
import { fetchNodeAssetDownload } from '../workspace/node-asset-download';
import { useImageThumbnail } from '../workspace/use-image-thumbnail';
import { homeScenes } from './home-scenes';
import { HomeDemoImage } from './HomeDemoImage';

/** 首页只读取一页近期资源，避免为了展示作品列表遍历当前用户的完整资源库。 */
const HOME_GALLERY_PAGE_SIZE = 48;
/** 空态、加载态与错误态保留四个固定尺寸占位格，避免页面几何跳动。 */
const HOME_GALLERY_PLACEHOLDER_COUNT = 4;
/** 预览弹窗图片缩放范围与按钮步进。 */
const LIGHTBOX_MIN_SCALE = 0.5;
const LIGHTBOX_MAX_SCALE = 6;
const LIGHTBOX_ZOOM_STEP = 1.25;
/** 左键拖动框选的最小位移阈值（px），避免普通点击误触发框选。 */
const MARQUEE_DRAG_THRESHOLD_PX = 6;

type LightboxTransform = {
  scale: number;
  x: number;
  y: number;
};

type MarqueeRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};

type DragSession = {
  pointerId: number;
  startX: number;
  startY: number;
  additive: boolean;
  baseSelected: Set<string>;
  active: boolean;
};

/** 首页登录画廊的数据状态；匿名访客只显示公开演示和占位。 */
export type HomeGalleryState = {
  status: 'anonymous' | 'loading' | 'ready' | 'empty' | 'error';
  assets: Asset[];
};

type ResolvedHomeGalleryState = HomeGalleryState & {
  identity: string;
  sessionIdentity: string;
};

/** 返回认证代次与不可变用户 ID，换号或退出时让旧画廊在同一帧失效。 */
function homeGalleryUserSessionIdentity(): string {
  return String(getAuthSessionGeneration()) + ':' + (readAuthSession()?.user.id ?? '');
}

/** 返回含刷新序号的完整请求标识。 */
function homeGallerySessionIdentity(refreshKey: number): string {
  return homeGalleryUserSessionIdentity() + ':' + String(refreshKey);
}

/** 适配 useSyncExternalStore 的无参数通知签名，不向 React 暴露会话对象。 */
function subscribeHomeGallerySession(onStoreChange: () => void): () => void {
  return subscribeAuthSession(() => onStoreChange());
}

/** 优先解析资源冻结内容地址，缺失时回退到版本内容接口。 */
function resolveGalleryAssetContentUrl(asset: Asset): string {
  if (asset.contentUrl) return resolveUploadUrl(asset.contentUrl, API_BASE_URL);
  const version = asset.latestVersion ?? 1;
  return `${API_BASE_URL}/v1/assets/${encodeURIComponent(asset.id)}/versions/${version}/content`;
}

/** 把缩放值限制在允许区间内。 */
function clampLightboxScale(value: number): number {
  return Math.min(LIGHTBOX_MAX_SCALE, Math.max(LIGHTBOX_MIN_SCALE, value));
}

/** 判断两个视口矩形是否相交（忽略零宽高未布局节点）。 */
function rectsIntersect(
  a: { left: number; top: number; right: number; bottom: number },
  b: DOMRect,
): boolean {
  if (b.width <= 0 || b.height <= 0) return false;
  return a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
}

/**
 * 从当前账户的一页资源中选出全部可用于首页「我的作品」展示的生成图片和视频。
 * 保持接口返回的最新优先顺序，不去重之外丢弃或随机打乱。
 * @param assets 当前会话已获授权的资源列表。
 * @param _random 保留兼容签名，不再随机打乱顺序。
 * @returns 不重复、状态可用且带生成运行来源的媒体资源列表。
 */
export function selectHomeGalleryAssets(assets: readonly Asset[], _random?: () => number): Asset[] {
  const seen = new Set<string>();
  const generated: Asset[] = [];
  for (const asset of assets) {
    if (seen.has(asset.id)) continue;
    if (
      asset.status === 'ready' &&
      (asset.mediaType === 'image' || asset.mediaType === 'video') &&
      asset.metadata?.generated === true &&
      typeof asset.metadata?.runId === 'string' &&
      asset.metadata.runId.length > 0
    ) {
      seen.add(asset.id);
      generated.push(asset);
    }
  }
  return generated;
}

/**
 * 读取当前登录用户可见的一页生成媒体，不创建项目、运行或公开分享。
 * 同一用户因 refreshKey 刷新时保留当前已展示作品避免闪烁；
 * 页面卸载、退出和换号会中断请求，身份代次不一致的迟到结果不会进入状态。
 */
export function useHomeGeneratedGallery(refreshKey = 0): HomeGalleryState {
  const sessionIdentity = useSyncExternalStore(
    subscribeHomeGallerySession,
    homeGalleryUserSessionIdentity,
    homeGalleryUserSessionIdentity,
  );
  const identity = homeGallerySessionIdentity(refreshKey);
  const userId = readAuthSession()?.user.id;
  const [resolved, setResolved] = useState<ResolvedHomeGalleryState>();

  useEffect(() => {
    if (!userId) return;
    const controller = new AbortController();
    const expectedAuthGeneration = getAuthSessionGeneration();
    const url = new URL(API_BASE_URL + '/v1/assets', window.location.href);
    url.searchParams.set('status', 'ready');
    url.searchParams.set('page', '1');
    url.searchParams.set('pageSize', String(HOME_GALLERY_PAGE_SIZE));

    void apiFetch(url, { signal: controller.signal }, { expectedAuthGeneration })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as {
          assets?: unknown;
          error?: string;
        } | null;
        if (!response.ok)
          throw new Error(payload?.error ?? '资源读取失败（' + response.status + '）');
        const parsed = assetSchema.array().safeParse(payload?.assets);
        if (!parsed.success) throw new Error('资源列表格式无效');
        const assets = selectHomeGalleryAssets(parsed.data);
        if (
          controller.signal.aborted ||
          expectedAuthGeneration !== getAuthSessionGeneration() ||
          readAuthSession()?.user.id !== userId
        )
          return;
        setResolved({
          identity,
          sessionIdentity,
          status: assets.length > 0 ? 'ready' : 'empty',
          assets,
        });
      })
      .catch(() => {
        if (
          controller.signal.aborted ||
          expectedAuthGeneration !== getAuthSessionGeneration() ||
          readAuthSession()?.user.id !== userId
        )
          return;
        setResolved({ identity, sessionIdentity, status: 'error', assets: [] });
      });

    return () => controller.abort();
  }, [identity, sessionIdentity, userId]);

  if (!userId) return { status: 'anonymous', assets: [] };
  if (resolved?.identity === identity) return resolved;
  if (resolved?.sessionIdentity === sessionIdentity && resolved.status === 'ready') {
    return { status: 'ready', assets: resolved.assets };
  }
  return { status: 'loading', assets: [] };
}

/** 图片复用现有缩略图合同，视频复用同一鉴权缓存读取固定海报。 */
function getHomeGalleryPreviewSource(asset: Asset | null): ImageThumbnailSource | null {
  if (!asset) return null;
  return getImageThumbnailSource(asset) ?? getVideoPosterSource(asset);
}

/** 作品大图预览弹窗（支持按钮与滚轮缩放、双击放大、拖拽平移）。 */
function HomeGalleryLightboxImage({ asset }: { asset: Asset }) {
  const contentUrl = resolveGalleryAssetContentUrl(asset);
  const preview = useImageThumbnail(
    {
      url: contentUrl,
      immutable: true,
    },
    0,
  );
  const stageRef = useRef<HTMLDivElement>(null);
  const [transform, setTransform] = useState<LightboxTransform>({ scale: 1, x: 0, y: 0 });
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
  }, [asset.id, asset.latestVersion, contentUrl]);

  const zoomAt = useCallback((clientX: number, clientY: number, nextScale: number) => {
    const clamped = clampLightboxScale(nextScale);
    const current = transformRef.current;
    if (clamped === current.scale) return;
    const stage = stageRef.current;
    if (!stage) {
      setTransform({ scale: clamped, x: 0, y: 0 });
      return;
    }
    const rect = stage.getBoundingClientRect();
    const px = clientX - rect.left - rect.width / 2;
    const py = clientY - rect.top - rect.height / 2;
    const contentX = (px - current.x) / current.scale;
    const contentY = (py - current.y) / current.scale;
    setTransform({
      scale: clamped,
      x: clamped <= 1 ? 0 : px - contentX * clamped,
      y: clamped <= 1 ? 0 : py - contentY * clamped,
    });
  }, []);

  const zoomBy = useCallback(
    (factor: number) => {
      const stage = stageRef.current;
      const current = transformRef.current;
      const nextScale = clampLightboxScale(current.scale * factor);
      if (!stage) {
        setTransform({ scale: nextScale, x: 0, y: 0 });
        return;
      }
      const rect = stage.getBoundingClientRect();
      zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, nextScale);
    },
    [zoomAt],
  );

  const resetTransform = useCallback(() => {
    setTransform({ scale: 1, x: 0, y: 0 });
    dragRef.current = null;
    setPanning(false);
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
      zoomAt(event.clientX, event.clientY, transformRef.current.scale * factor);
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [zoomAt, preview.url]);

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || transformRef.current.scale <= 1) return;
    event.preventDefault();
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: transformRef.current.x,
      originY: transformRef.current.y,
    };
    setPanning(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setTransform({
      scale: transformRef.current.scale,
      x: drag.originX + (event.clientX - drag.startX),
      y: drag.originY + (event.clientY - drag.startY),
    });
  };

  const handlePointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setPanning(false);
  };

  const handleDoubleClick = () => {
    if (transformRef.current.scale > 1) {
      resetTransform();
    } else {
      setTransform({ scale: 2, x: 0, y: 0 });
    }
  };

  if (!preview.url || preview.error) {
    return (
      <div className="mc-home-lightbox-fallback">
        {preview.error ? '原图加载失败，请稍后重试' : '正在加载原图…'}
      </div>
    );
  }

  const atDefault = transform.scale === 1 && transform.x === 0 && transform.y === 0;

  return (
    <div className="mc-home-lightbox-wrap">
      <div className="mc-home-lightbox-zoom-bar" role="group" aria-label="图片缩放控制">
        <button
          type="button"
          className="mc-home-lightbox-zoom-btn"
          aria-label="缩小图片"
          title="缩小"
          disabled={transform.scale <= LIGHTBOX_MIN_SCALE}
          onClick={() => zoomBy(1 / LIGHTBOX_ZOOM_STEP)}
        >
          <ZoomOut size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mc-home-lightbox-zoom-btn is-scale"
          aria-label="重置图片缩放"
          title="重置为 100%"
          onClick={resetTransform}
        >
          {Math.round(transform.scale * 100)}%
        </button>
        <button
          type="button"
          className="mc-home-lightbox-zoom-btn"
          aria-label="放大图片"
          title="放大"
          disabled={transform.scale >= LIGHTBOX_MAX_SCALE}
          onClick={() => zoomBy(LIGHTBOX_ZOOM_STEP)}
        >
          <ZoomIn size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="mc-home-lightbox-zoom-btn is-reset"
          aria-label="恢复原始大小"
          title="恢复原始大小"
          disabled={atDefault}
          onClick={resetTransform}
        >
          <RotateCcw size={14} aria-hidden="true" />
          <span>重置</span>
        </button>
      </div>

      <div
        ref={stageRef}
        className={`mc-home-lightbox-stage${transform.scale > 1 ? ' is-zoomed' : ''}${panning ? ' is-panning' : ''}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onDoubleClick={handleDoubleClick}
      >
        <img
          src={preview.url}
          alt={asset.name}
          className="mc-home-lightbox-img"
          draggable={false}
          style={{
            transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
          }}
        />
      </div>
    </div>
  );
}

/** 作品视频播放预览弹窗，复用鉴权接口读取视频流并在卸载时释放 blob URL。 */
function HomeGalleryLightboxVideo({ asset }: { asset: Asset }) {
  const contentUrl = resolveGalleryAssetContentUrl(asset);
  const poster = useImageThumbnail(getVideoPosterSource(asset), 0);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const expectedAuthGeneration = getAuthSessionGeneration();
    let activeUrl: string | null = null;
    setBlobUrl(null);
    setError(null);

    void apiFetch(contentUrl, { signal: controller.signal }, { expectedAuthGeneration })
      .then(async (response) => {
        if (!response.ok) throw new Error(`视频加载失败（${response.status}）`);
        const blob = await response.blob();
        if (controller.signal.aborted || expectedAuthGeneration !== getAuthSessionGeneration()) {
          return;
        }
        activeUrl = URL.createObjectURL(blob);
        setBlobUrl(activeUrl);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted || expectedAuthGeneration !== getAuthSessionGeneration()) {
          return;
        }
        setError(reason instanceof Error ? reason.message : '视频加载失败，请稍后重试');
      });

    return () => {
      controller.abort();
      if (activeUrl) URL.revokeObjectURL(activeUrl);
    };
  }, [contentUrl, retryCount]);

  if (error) {
    return (
      <div className="mc-home-lightbox-fallback is-error">
        <p>{error}</p>
        <button
          type="button"
          className="mc-home-lightbox-action-btn"
          onClick={() => setRetryCount((count) => count + 1)}
        >
          重试加载
        </button>
      </div>
    );
  }

  if (!blobUrl) {
    return (
      <div className="mc-home-lightbox-fallback is-loading">
        <Loader2 size={22} className="mc-home-spin" aria-hidden="true" />
        <span>正在加载视频预览…</span>
      </div>
    );
  }

  return (
    <div className="mc-home-lightbox-stage is-video">
      <video
        src={blobUrl}
        poster={poster.url || undefined}
        controls
        playsInline
        autoPlay
        className="mc-home-lightbox-video"
        aria-label={`视频预览 ${asset.name}`}
      />
    </div>
  );
}

/** 单层媒体预览；失败和缺失都保持固定尺寸占位，不回退加载原文件。 */
function HomeGalleryPreview({ asset }: { asset: Asset | null }) {
  const source = getHomeGalleryPreviewSource(asset);
  const preview = useImageThumbnail(source, 0);
  const [imageFailed, setImageFailed] = useState<string>();
  const failed =
    !asset || !source || !preview.url || !!preview.error || imageFailed === preview.url;
  const className = 'mc-home-gallery-preview' + (failed ? ' is-placeholder' : '');

  return (
    <span className={className} aria-hidden="true">
      {!failed && preview.url ? (
        <img
          src={preview.url}
          alt=""
          loading="lazy"
          draggable={false}
          onError={() => setImageFailed(preview.url)}
        />
      ) : (
        <span className="mc-home-gallery-placeholder">
          {asset?.mediaType === 'video' ? <Film size={22} /> : <ImageOff size={22} />}
        </span>
      )}
      {asset?.mediaType === 'video' && (
        <span className="mc-home-gallery-kind">
          <Film size={12} /> VIDEO
        </span>
      )}
    </span>
  );
}

/** 单个生成作品格，支持左键框选、右上角勾选与右下角分享/下载/删除。 */
function HomeGalleryTile({
  asset,
  selected = false,
  onTriggerClick,
  onToggleSelect,
  onDownload,
  onDelete,
  downloading,
  deleting,
  registerRef,
}: {
  asset: Asset | null;
  selected?: boolean;
  onTriggerClick?: (asset: Asset, event: ReactMouseEvent<HTMLDivElement>) => void;
  onToggleSelect?: (assetId: string) => void;
  onDownload?: (asset: Asset) => void;
  onDelete?: (asset: Asset) => void;
  downloading?: boolean;
  deleting?: boolean;
  registerRef?: (assetId: string, node: HTMLDivElement | null) => void;
}) {
  if (!asset) {
    return (
      <div className="mc-home-gallery-tile" role="img" aria-label="生成预览占位">
        <HomeGalleryPreview asset={null} />
      </div>
    );
  }
  const canPreview =
    (asset.mediaType === 'image' || asset.mediaType === 'video') && Boolean(onTriggerClick);
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!canPreview) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onTriggerClick?.(asset, event as unknown as ReactMouseEvent<HTMLDivElement>);
    }
  };
  return (
    <div
      ref={(node) => registerRef?.(asset.id, node)}
      data-asset-id={asset.id}
      className={
        'mc-home-gallery-tile' +
        (canPreview ? ' is-clickable' : '') +
        (selected ? ' is-selected' : '')
      }
    >
      <div
        className="mc-home-gallery-tile-trigger"
        role="img"
        aria-label={'生成预览：' + asset.name}
        tabIndex={canPreview ? 0 : undefined}
        onClick={canPreview ? (event) => onTriggerClick?.(asset, event) : undefined}
        onKeyDown={canPreview ? handleKeyDown : undefined}
      >
        <HomeGalleryPreview asset={asset} />
        <span className="mc-home-gallery-caption" aria-hidden="true">
          {asset.name}
        </span>
      </div>

      {onToggleSelect && (
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-label={selected ? `取消选择 ${asset.name}` : `选择 ${asset.name}`}
          className={`mc-home-gallery-select-btn${selected ? ' is-checked' : ''}`}
          onClick={(event) => {
            event.stopPropagation();
            onToggleSelect(asset.id);
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {selected && <Check size={12} strokeWidth={3} aria-hidden="true" />}
        </button>
      )}

      <div
        className="mc-home-gallery-tile-actions"
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <AssetShareButton asset={asset} presentation="node-toolbar" />
        <button
          type="button"
          className="mc-home-gallery-action-btn"
          aria-label={`下载 ${asset.name}`}
          title="下载原文件"
          disabled={downloading}
          onClick={() => onDownload?.(asset)}
        >
          {downloading ? (
            <Loader2 size={13} className="mc-home-spin" aria-hidden="true" />
          ) : (
            <Download size={13} aria-hidden="true" />
          )}
        </button>
        <Popconfirm
          title="删除该作品？"
          description="删除后将无法恢复，相关分享链接也会失效。"
          okText="删除"
          cancelText="取消"
          okButtonProps={{ danger: true }}
          placement="topRight"
          onConfirm={() => onDelete?.(asset)}
        >
          <button
            type="button"
            className="mc-home-gallery-action-btn is-danger"
            aria-label={`删除 ${asset.name}`}
            title="删除作品"
            disabled={deleting}
          >
            {deleting ? (
              <Loader2 size={13} className="mc-home-spin" aria-hidden="true" />
            ) : (
              <Trash2 size={13} aria-hidden="true" />
            )}
          </button>
        </Popconfirm>
      </div>
    </div>
  );
}

/** 登录用户直接展示本人全部可见生成缩略图，支持左键框选多选及批量下载/删除。 */
export function HomeGallery({
  state,
  onAssetsDeleted,
}: {
  state: HomeGalleryState;
  onAssetsDeleted?: (deletedIds: string[]) => void;
}) {
  const authSessionIdentity = useSyncExternalStore(
    subscribeHomeGallerySession,
    homeGalleryUserSessionIdentity,
    homeGalleryUserSessionIdentity,
  );
  const [lightboxAsset, setLightboxAsset] = useState<Asset | null>(null);
  const [downloadingAssetId, setDownloadingAssetId] = useState<string | null>(null);
  const [deletedIds, setDeletedIds] = useState<Set<string>>(() => new Set());
  const [deletingIds, setDeletingIds] = useState<Set<string>>(() => new Set());
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [batchDownloadProgress, setBatchDownloadProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRect | null>(null);

  const gridAreaRef = useRef<HTMLDivElement>(null);
  const tileElementsRef = useRef(new Map<string, HTMLDivElement>());
  const dragSessionRef = useRef<DragSession | null>(null);
  const suppressNextClickRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 切换账户或退出时清空本地选中与已删除缓存
  useEffect(() => {
    setDeletedIds(new Set());
    setDeletingIds(new Set());
    setSelectedIds(new Set());
    setLightboxAsset(null);
    setMarqueeRect(null);
    dragSessionRef.current = null;
  }, [authSessionIdentity]);

  const anonymous = state.status === 'anonymous';
  const visibleAssets = useMemo(
    () => (anonymous ? [] : state.assets.filter((asset) => !deletedIds.has(asset.id))),
    [anonymous, deletedIds, state.assets],
  );
  const hasAssets = !anonymous && visibleAssets.length > 0;
  const selectionMode = selectedIds.size > 0;
  const allSelected = hasAssets && selectedIds.size === visibleAssets.length;

  // 过滤掉已不可见的选中 ID
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(visibleAssets.map((asset) => asset.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [visibleAssets]);

  // 按 Esc 退出多选（预览弹窗打开时不抢占 Esc）
  useEffect(() => {
    if (!selectionMode || lightboxAsset) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSelectedIds(new Set());
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxAsset, selectionMode]);

  const registerTileRef = useCallback((assetId: string, node: HTMLDivElement | null) => {
    if (node) tileElementsRef.current.set(assetId, node);
    else tileElementsRef.current.delete(assetId);
  }, []);

  const toggleSelect = useCallback((assetId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });
  }, []);

  const handleTriggerClick = useCallback(
    (asset: Asset, event: ReactMouseEvent<HTMLDivElement>) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      if (event.ctrlKey || event.metaKey || event.shiftKey || selectedIds.size > 0) {
        toggleSelect(asset.id);
        return;
      }
      setLightboxAsset(asset);
    },
    [selectedIds.size, toggleSelect],
  );

  const handleAreaPointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!hasAssets || event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          '.mc-home-gallery-tile-actions, .mc-home-gallery-select-btn, button, input, .ant-popover, .ant-popconfirm',
        )
      ) {
        return;
      }

      const session: DragSession = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        additive: event.shiftKey || event.ctrlKey || event.metaKey,
        baseSelected: new Set(selectedIds),
        active: false,
      };
      dragSessionRef.current = session;

      const handleMove = (moveEvent: globalThis.PointerEvent) => {
        const current = dragSessionRef.current;
        if (!current || moveEvent.pointerId !== current.pointerId) return;
        const dx = moveEvent.clientX - current.startX;
        const dy = moveEvent.clientY - current.startY;
        if (!current.active && Math.hypot(dx, dy) < MARQUEE_DRAG_THRESHOLD_PX) return;

        current.active = true;
        moveEvent.preventDefault();

        const viewportBox = {
          left: Math.min(current.startX, moveEvent.clientX),
          top: Math.min(current.startY, moveEvent.clientY),
          right: Math.max(current.startX, moveEvent.clientX),
          bottom: Math.max(current.startY, moveEvent.clientY),
        };

        const areaRect = gridAreaRef.current?.getBoundingClientRect();
        if (areaRect) {
          setMarqueeRect({
            left: viewportBox.left - areaRect.left,
            top: viewportBox.top - areaRect.top,
            width: Math.max(0, viewportBox.right - viewportBox.left),
            height: Math.max(0, viewportBox.bottom - viewportBox.top),
          });
        }

        const nextSelected = current.additive ? new Set(current.baseSelected) : new Set<string>();
        for (const [assetId, node] of tileElementsRef.current.entries()) {
          if (rectsIntersect(viewportBox, node.getBoundingClientRect())) {
            nextSelected.add(assetId);
          }
        }
        setSelectedIds(nextSelected);
      };

      const handleUp = (upEvent: globalThis.PointerEvent) => {
        const current = dragSessionRef.current;
        if (!current || upEvent.pointerId !== current.pointerId) return;
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleUp);
        dragSessionRef.current = null;
        setMarqueeRect(null);
        if (current.active) {
          suppressNextClickRef.current = true;
          window.setTimeout(() => {
            suppressNextClickRef.current = false;
          }, 0);
        }
      };

      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleUp);
    },
    [hasAssets, selectedIds],
  );

  const handleDownloadAsset = useCallback(
    async (asset: Asset) => {
      if (downloadingAssetId === asset.id) return;
      setDownloadingAssetId(asset.id);
      try {
        const result = await fetchNodeAssetDownload(asset);
        downloadProjectExport(result);
      } catch (reason) {
        message.error(reason instanceof Error ? reason.message : '下载失败，请重试');
      } finally {
        setDownloadingAssetId((current) => (current === asset.id ? null : current));
      }
    },
    [downloadingAssetId],
  );

  const handleBatchDownload = useCallback(async () => {
    if (batchDownloadProgress || batchDeleting) return;
    const targets = visibleAssets.filter((asset) => selectedIds.has(asset.id));
    if (targets.length === 0) return;

    setBatchDownloadProgress({ current: 0, total: targets.length });
    let failedCount = 0;
    try {
      for (let index = 0; index < targets.length; index += 1) {
        if (!mountedRef.current) break;
        setBatchDownloadProgress({ current: index + 1, total: targets.length });
        try {
          const result = await fetchNodeAssetDownload(targets[index]!);
          downloadProjectExport(result);
        } catch {
          failedCount += 1;
        }
      }
      if (failedCount > 0) {
        message.error(`有 ${failedCount} 项下载失败，请稍后重试`);
      } else {
        message.success(`已触发下载 ${targets.length} 项作品`);
      }
    } finally {
      if (mountedRef.current) setBatchDownloadProgress(null);
    }
  }, [batchDeleting, batchDownloadProgress, selectedIds, visibleAssets]);

  const handleDeleteAsset = useCallback(
    async (asset: Asset) => {
      if (deletingIds.has(asset.id)) return;
      const expectedAuthGeneration = getAuthSessionGeneration();
      setDeletingIds((prev) => new Set(prev).add(asset.id));
      try {
        const response = await apiFetch(
          `${API_BASE_URL}/v1/assets/${encodeURIComponent(asset.id)}`,
          { method: 'DELETE' },
          { expectedAuthGeneration },
        );
        if (!response.ok && response.status !== 404) {
          const payload = (await response.json().catch(() => null)) as {
            error?: string;
            message?: string;
          } | null;
          throw new Error(payload?.message ?? payload?.error ?? `删除失败（${response.status}）`);
        }
        if (expectedAuthGeneration !== getAuthSessionGeneration() || !mountedRef.current) return;
        setDeletedIds((prev) => new Set(prev).add(asset.id));
        setSelectedIds((prev) => {
          if (!prev.has(asset.id)) return prev;
          const next = new Set(prev);
          next.delete(asset.id);
          return next;
        });
        setLightboxAsset((current) => (current?.id === asset.id ? null : current));
        onAssetsDeleted?.([asset.id]);
        message.success('已删除作品');
      } catch (reason) {
        if (
          reason instanceof AuthSessionChangedError ||
          expectedAuthGeneration !== getAuthSessionGeneration() ||
          !mountedRef.current
        ) {
          return;
        }
        message.error(reason instanceof Error ? reason.message : '删除失败，请重试');
      } finally {
        if (mountedRef.current) {
          setDeletingIds((prev) => {
            if (!prev.has(asset.id)) return prev;
            const next = new Set(prev);
            next.delete(asset.id);
            return next;
          });
        }
      }
    },
    [deletingIds, onAssetsDeleted],
  );

  const handleBatchDelete = useCallback(async () => {
    if (batchDeleting) return;
    const targetIds = visibleAssets
      .filter((asset) => selectedIds.has(asset.id))
      .map((asset) => asset.id);
    if (targetIds.length === 0) return;

    const expectedAuthGeneration = getAuthSessionGeneration();
    setBatchDeleting(true);
    try {
      const response = await apiFetch(
        `${API_BASE_URL}/v1/assets/batch-delete`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ assetIds: targetIds }),
        },
        { expectedAuthGeneration },
      );
      const payload = (await response.json().catch(() => null)) as {
        deletedAssetIds?: unknown;
        missingAssetIds?: unknown;
        error?: string;
        message?: string;
      } | null;
      if (!response.ok) {
        throw new Error(payload?.message ?? payload?.error ?? `批量删除失败（${response.status}）`);
      }
      if (expectedAuthGeneration !== getAuthSessionGeneration() || !mountedRef.current) return;

      const parsedDeleted = Array.isArray(payload?.deletedAssetIds)
        ? payload.deletedAssetIds.filter((id): id is string => typeof id === 'string')
        : [];
      const parsedMissing = Array.isArray(payload?.missingAssetIds)
        ? payload.missingAssetIds.filter((id): id is string => typeof id === 'string')
        : [];
      const removedIds =
        parsedDeleted.length > 0 || parsedMissing.length > 0
          ? Array.from(new Set([...parsedDeleted, ...parsedMissing]))
          : targetIds;
      const removedSet = new Set(removedIds);

      setDeletedIds((prev) => {
        const next = new Set(prev);
        for (const id of removedIds) next.add(id);
        return next;
      });
      setSelectedIds(new Set());
      setLightboxAsset((current) => (current && removedSet.has(current.id) ? null : current));
      onAssetsDeleted?.(removedIds);
      message.success(`已删除 ${removedIds.length} 项作品`);
    } catch (reason) {
      if (
        reason instanceof AuthSessionChangedError ||
        expectedAuthGeneration !== getAuthSessionGeneration() ||
        !mountedRef.current
      ) {
        return;
      }
      message.error(reason instanceof Error ? reason.message : '批量删除失败，请重试');
    } finally {
      if (mountedRef.current) setBatchDeleting(false);
    }
  }, [batchDeleting, onAssetsDeleted, selectedIds, visibleAssets]);

  const statusCopy = hasAssets
    ? `共 ${visibleAssets.length} 项 · 仅当前账户可见`
    : {
        anonymous: '登录后可显示你自己的生成缩略图',
        loading: '正在读取当前账户的生成缩略图',
        ready: '当前账户还没有可展示的图片或视频结果',
        empty: '当前账户还没有可展示的图片或视频结果',
        error: '生成缩略图暂时不可用，已保留固定占位',
      }[state.status];

  return (
    <div className="mc-home-gallery" aria-label="LoveTV 生成作品预览">
      <header>
        <span>
          {!anonymous ? (
            <LockKeyhole size={15} aria-hidden="true" />
          ) : (
            <FileImage size={15} aria-hidden="true" />
          )}
          {anonymous ? '原创插画与公开样片' : '你的生成结果'}
        </span>
        <div className="mc-home-gallery-header-meta">
          {hasAssets && <span className="mc-home-gallery-drag-hint">按住左键可框选</span>}
          <small>{statusCopy}</small>
        </div>
      </header>

      {hasAssets && selectionMode && (
        <div className="mc-home-gallery-selection-bar" role="region" aria-label="多选操作栏">
          <span className="mc-home-gallery-selection-count">
            已选 {selectedIds.size} / {visibleAssets.length} 项
          </span>
          <div className="mc-home-gallery-selection-actions">
            <button
              type="button"
              className="mc-home-gallery-selection-btn"
              onClick={() =>
                setSelectedIds(
                  allSelected ? new Set() : new Set(visibleAssets.map((asset) => asset.id)),
                )
              }
            >
              {allSelected ? '取消全选' : '全选'}
            </button>
            <button
              type="button"
              className="mc-home-gallery-selection-btn"
              aria-label="批量下载已选作品"
              disabled={Boolean(batchDownloadProgress) || batchDeleting}
              onClick={() => void handleBatchDownload()}
            >
              {batchDownloadProgress ? (
                <Loader2 size={13} className="mc-home-spin" aria-hidden="true" />
              ) : (
                <Download size={13} aria-hidden="true" />
              )}
              <span>
                {batchDownloadProgress
                  ? `下载中 ${batchDownloadProgress.current}/${batchDownloadProgress.total}`
                  : '批量下载'}
              </span>
            </button>
            <Popconfirm
              title={`删除已选的 ${selectedIds.size} 项作品？`}
              description="删除后将无法恢复，相关分享链接也会失效。"
              okText="删除"
              cancelText="取消"
              okButtonProps={{ danger: true }}
              onConfirm={() => void handleBatchDelete()}
            >
              <button
                type="button"
                className="mc-home-gallery-selection-btn is-danger"
                aria-label="批量删除已选作品"
                disabled={batchDeleting || Boolean(batchDownloadProgress)}
              >
                {batchDeleting ? (
                  <Loader2 size={13} className="mc-home-spin" aria-hidden="true" />
                ) : (
                  <Trash2 size={13} aria-hidden="true" />
                )}
                <span>{batchDeleting ? '删除中…' : '批量删除'}</span>
              </button>
            </Popconfirm>
            <button
              type="button"
              className="mc-home-gallery-selection-btn"
              aria-label="取消多选"
              onClick={() => setSelectedIds(new Set())}
            >
              取消选择
            </button>
          </div>
        </div>
      )}

      <div
        ref={gridAreaRef}
        className={`mc-home-gallery-selectable-area${marqueeRect ? ' is-marquee-active' : ''}`}
        onPointerDown={handleAreaPointerDown}
      >
        <div className={`mc-home-gallery-grid${selectionMode ? ' is-selecting-mode' : ''}`}>
          {anonymous ? (
            <>
              {homeScenes.map((scene) => (
                <div
                  key={scene.src}
                  className="mc-home-gallery-tile is-public"
                  role="img"
                  aria-label={`原创插画，${scene.name}`}
                >
                  <img loading="lazy" src={scene.src} alt="" />
                  <span>{scene.name}</span>
                </div>
              ))}
              <div
                className="mc-home-gallery-tile is-public"
                role="img"
                aria-label="公开自然观察演示画面"
              >
                <HomeDemoImage alt="" />
                <span>自然观察</span>
              </div>
            </>
          ) : hasAssets ? (
            visibleAssets.map((asset) => (
              <HomeGalleryTile
                key={asset.id}
                asset={asset}
                selected={selectedIds.has(asset.id)}
                registerRef={registerTileRef}
                onTriggerClick={handleTriggerClick}
                onToggleSelect={toggleSelect}
                onDownload={(target) => void handleDownloadAsset(target)}
                onDelete={(target) => void handleDeleteAsset(target)}
                downloading={downloadingAssetId === asset.id}
                deleting={deletingIds.has(asset.id)}
              />
            ))
          ) : (
            Array.from({ length: HOME_GALLERY_PLACEHOLDER_COUNT }, (_, index) => (
              <HomeGalleryTile key={`placeholder-${index}`} asset={null} />
            ))
          )}
        </div>

        {marqueeRect && (
          <div
            className="mc-home-gallery-marquee"
            aria-hidden="true"
            style={{
              left: marqueeRect.left,
              top: marqueeRect.top,
              width: marqueeRect.width,
              height: marqueeRect.height,
            }}
          />
        )}
      </div>

      <Modal
        open={Boolean(lightboxAsset)}
        onCancel={() => setLightboxAsset(null)}
        footer={null}
        width={960}
        centered
        className="mc-home-lightbox-modal"
        title={
          lightboxAsset ? (
            <div className="mc-home-lightbox-modal-title">
              <span className="mc-home-lightbox-type-badge">
                {lightboxAsset.mediaType === 'video' ? '视频' : '图片'}
              </span>
              <span className="mc-home-lightbox-name">{lightboxAsset.name}</span>
            </div>
          ) : (
            '作品预览'
          )
        }
        destroyOnHidden
      >
        {lightboxAsset && (
          <div className="mc-home-lightbox-body">
            {lightboxAsset.mediaType === 'video' ? (
              <HomeGalleryLightboxVideo asset={lightboxAsset} />
            ) : (
              <HomeGalleryLightboxImage asset={lightboxAsset} />
            )}

            <div className="mc-home-lightbox-toolbar">
              <span className="mc-home-lightbox-hint">
                {lightboxAsset.mediaType === 'video'
                  ? '支持进度拖拽与全屏播放'
                  : '滚轮缩放 · 双击放大 · 放大后可拖拽'}
              </span>
              <div className="mc-home-lightbox-toolbar-actions">
                <AssetShareButton asset={lightboxAsset} presentation="node-toolbar" />
                <button
                  type="button"
                  className="mc-home-lightbox-action-btn"
                  aria-label={`下载 ${lightboxAsset.name}`}
                  disabled={downloadingAssetId === lightboxAsset.id}
                  onClick={() => void handleDownloadAsset(lightboxAsset)}
                >
                  {downloadingAssetId === lightboxAsset.id ? (
                    <Loader2 size={15} className="mc-home-spin" aria-hidden="true" />
                  ) : (
                    <Download size={15} aria-hidden="true" />
                  )}
                  <span>{downloadingAssetId === lightboxAsset.id ? '下载中…' : '下载'}</span>
                </button>
                <Popconfirm
                  title="删除该作品？"
                  description="删除后将无法恢复，相关分享链接也会失效。"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  placement="topRight"
                  onConfirm={() => void handleDeleteAsset(lightboxAsset)}
                >
                  <button
                    type="button"
                    className="mc-home-lightbox-action-btn is-danger"
                    aria-label={`删除 ${lightboxAsset.name}`}
                    disabled={deletingIds.has(lightboxAsset.id)}
                  >
                    {deletingIds.has(lightboxAsset.id) ? (
                      <Loader2 size={15} className="mc-home-spin" aria-hidden="true" />
                    ) : (
                      <Trash2 size={15} aria-hidden="true" />
                    )}
                    <span>{deletingIds.has(lightboxAsset.id) ? '删除中…' : '删除'}</span>
                  </button>
                </Popconfirm>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
