import { assetSchema, type Asset } from '@multimodal-canvas/domain';
import { Modal } from 'antd';
import { FileImage, Film, ImageOff, LockKeyhole } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore, type KeyboardEvent } from 'react';

import {
  apiFetch,
  getAuthSessionGeneration,
  readAuthSession,
  subscribeAuthSession,
} from '../auth-client';
import { API_BASE_URL } from '../workspace/contracts';
import {
  getImageThumbnailSource,
  getVideoPosterSource,
  type ImageThumbnailSource,
} from '../workspace/image-thumbnail-cache';
import { useImageThumbnail } from '../workspace/use-image-thumbnail';
import { homeScenes } from './home-scenes';
import { HomeDemoImage } from './HomeDemoImage';

/** 首页只读取一页近期资源，避免为了展示作品列表遍历当前用户的完整资源库。 */
const HOME_GALLERY_PAGE_SIZE = 48;
/** 空态、加载态与错误态保留四个固定尺寸占位格，避免页面几何跳动。 */
const HOME_GALLERY_PLACEHOLDER_COUNT = 4;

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

/** 作品大图预览弹窗内容，复用鉴权缩略图缓存。 */
function HomeGalleryLightboxImage({ asset }: { asset: Asset }) {
  const version = asset.latestVersion ?? 1;
  const contentUrl = `${API_BASE_URL}/v1/assets/${encodeURIComponent(asset.id)}/versions/${version}/content`;
  const preview = useImageThumbnail(
    {
      url: contentUrl,
      immutable: true,
    },
    0,
  );

  if (preview.url && !preview.error) {
    return <img src={preview.url} alt={asset.name} className="mc-home-lightbox-img" />;
  }
  return (
    <div className="mc-home-lightbox-fallback">
      {preview.error ? '原图加载失败，请稍后重试' : '正在加载原图…'}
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
        <img src={preview.url} alt="" loading="lazy" onError={() => setImageFailed(preview.url)} />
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

/** 单个生成作品格，直接展示自身预览；图片支持点击放大查看，不重新请求列表。 */
function HomeGalleryTile({
  asset,
  onOpen,
}: {
  asset: Asset | null;
  onOpen?: (asset: Asset) => void;
}) {
  if (!asset) {
    return (
      <div className="mc-home-gallery-tile" role="img" aria-label="生成预览占位">
        <HomeGalleryPreview asset={null} />
      </div>
    );
  }
  const canPreview = asset.mediaType === 'image' && Boolean(onOpen);
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!canPreview) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpen?.(asset);
    }
  };
  return (
    <div
      className={'mc-home-gallery-tile' + (canPreview ? ' is-clickable' : '')}
      role="img"
      aria-label={'生成预览：' + asset.name}
      tabIndex={canPreview ? 0 : undefined}
      onClick={canPreview ? () => onOpen?.(asset) : undefined}
      onKeyDown={canPreview ? handleKeyDown : undefined}
    >
      <HomeGalleryPreview asset={asset} />
      <span className="mc-home-gallery-caption" aria-hidden="true">
        {asset.name}
      </span>
    </div>
  );
}

/** 登录用户直接展示本人全部可见生成缩略图；匿名和空/失败状态展示公开演示或四个占位。 */
export function HomeGallery({ state }: { state: HomeGalleryState }) {
  const [lightboxAsset, setLightboxAsset] = useState<Asset | null>(null);
  const anonymous = state.status === 'anonymous';
  const hasAssets = !anonymous && state.assets.length > 0;
  const statusCopy = hasAssets
    ? `共 ${state.assets.length} 项 · 仅当前账户可见`
    : {
        anonymous: '登录后可显示你自己的生成缩略图',
        loading: '正在读取当前账户的生成缩略图',
        ready: '仅当前账户可见',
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
        <small>{statusCopy}</small>
      </header>
      <div className="mc-home-gallery-grid">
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
          state.assets.map((asset) => (
            <HomeGalleryTile key={asset.id} asset={asset} onOpen={setLightboxAsset} />
          ))
        ) : (
          Array.from({ length: HOME_GALLERY_PLACEHOLDER_COUNT }, (_, index) => (
            <HomeGalleryTile key={`placeholder-${index}`} asset={null} />
          ))
        )}
      </div>

      <Modal
        open={Boolean(lightboxAsset)}
        onCancel={() => setLightboxAsset(null)}
        footer={null}
        width={880}
        centered
        title={lightboxAsset?.name ?? '图片预览'}
        destroyOnHidden
      >
        {lightboxAsset && <HomeGalleryLightboxImage asset={lightboxAsset} />}
      </Modal>
    </div>
  );
}
