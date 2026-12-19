import { assetSchema, type Asset } from '@multimodal-canvas/domain';
import {
  Check,
  FileAudio,
  FileText,
  Film,
  ImageOff,
  Loader2,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { apiFetch, getAuthSessionGeneration, readAuthSession } from '../auth-client';
import { API_BASE_URL } from '../workspace/contracts';
import { getImageThumbnailSource, getVideoPosterSource } from '../workspace/image-thumbnail-cache';
import { useImageThumbnail } from '../workspace/use-image-thumbnail';

const ASSET_POPOVER_PAGE_SIZE = 24;

function PopoverAssetThumb({ asset }: { asset: Asset }) {
  const source = getImageThumbnailSource(asset) ?? getVideoPosterSource(asset);
  const preview = useImageThumbnail(source, 0);
  const [failed, setFailed] = useState(false);

  if (source && preview.url && !preview.error && !failed) {
    return (
      <img
        src={preview.url}
        alt={asset.name}
        className="mc-home-asset-popover-img"
        onError={() => setFailed(true)}
      />
    );
  }
  if (asset.mediaType === 'audio') {
    return <FileAudio size={18} aria-hidden="true" className="mc-home-asset-popover-icon" />;
  }
  if (asset.mediaType === 'text') {
    return <FileText size={18} aria-hidden="true" className="mc-home-asset-popover-icon" />;
  }
  if (asset.mediaType === 'video') {
    return <Film size={18} aria-hidden="true" className="mc-home-asset-popover-icon" />;
  }
  return <ImageOff size={18} aria-hidden="true" className="mc-home-asset-popover-icon" />;
}

export type HomeComposerAssetPopoverProps = {
  open: boolean;
  userId?: string;
  refreshKey?: number;
  attachedAssetIds: ReadonlySet<string>;
  onSelectAsset?: (asset: Asset) => void;
  onRequestLogin?: () => void;
  onViewAllAssets?: () => void;
};

/** 创作台「资产」悬浮卡片：仅在打开且已登录时懒加载近期资产，点击直接作为参考图挂载，不跳转页面。 */
export function HomeComposerAssetPopover({
  open,
  userId,
  refreshKey = 0,
  attachedAssetIds,
  onSelectAsset,
  onRequestLogin,
  onViewAllAssets,
}: HomeComposerAssetPopoverProps) {
  const [assets, setAssets] = useState<Asset[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [manualTick, setManualTick] = useState(0);

  const loadAssets = useCallback(
    async (signal: AbortSignal) => {
      if (!userId) return;
      const expectedAuthGeneration = getAuthSessionGeneration();
      setLoading(true);
      setError(null);
      try {
        const url = new URL(`${API_BASE_URL}/v1/assets`, window.location.href);
        url.searchParams.set('status', 'ready');
        url.searchParams.set('page', '1');
        url.searchParams.set('pageSize', String(ASSET_POPOVER_PAGE_SIZE));
        const response = await apiFetch(url, { signal }, { expectedAuthGeneration });
        const payload = (await response.json().catch(() => null)) as {
          assets?: unknown;
          error?: string;
        } | null;
        if (!response.ok) {
          throw new Error(payload?.error ?? `资产读取失败（${response.status}）`);
        }
        const parsed = assetSchema.array().safeParse(payload?.assets);
        if (!parsed.success) throw new Error('资产列表格式无效');
        if (
          signal.aborted ||
          expectedAuthGeneration !== getAuthSessionGeneration() ||
          readAuthSession()?.user.id !== userId
        ) {
          return;
        }
        setAssets(parsed.data.filter((item) => item.status === 'ready'));
      } catch (err) {
        if (signal.aborted) return;
        setError(err instanceof Error ? err.message : '资产读取失败');
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [userId],
  );

  useEffect(() => {
    if (!open || !userId) return;
    const controller = new AbortController();
    void loadAssets(controller.signal);
    return () => controller.abort();
  }, [loadAssets, manualTick, open, refreshKey, userId]);

  const filteredAssets = useMemo(() => {
    const trimmed = query.trim().toLocaleLowerCase();
    if (!trimmed) return assets;
    return assets.filter((item) => item.name.toLocaleLowerCase().includes(trimmed));
  }, [assets, query]);

  return (
    <div className="mc-home-asset-popover" role="region" aria-label="个人资产">
      <div className="mc-home-asset-popover-head">
        <strong>个人资产</strong>
        <div className="mc-home-asset-popover-actions">
          {userId && (
            <button
              type="button"
              className="mc-home-popover-icon-btn"
              aria-label="刷新个人资产"
              disabled={loading}
              onClick={() => setManualTick((tick) => tick + 1)}
            >
              <RefreshCw size={12} className={loading ? 'mc-home-spin' : undefined} />
            </button>
          )}
          {onViewAllAssets && (
            <button type="button" className="mc-home-popover-link-btn" onClick={onViewAllAssets}>
              全部 →
            </button>
          )}
        </div>
      </div>

      {!userId ? (
        <div className="mc-home-asset-popover-empty">
          <p>登录后可直接点选个人资产作为参考图</p>
          {onRequestLogin && (
            <button type="button" className="mc-home-model-login-btn" onClick={onRequestLogin}>
              立即登录
            </button>
          )}
        </div>
      ) : (
        <>
          <label className="mc-home-asset-popover-search">
            <Search size={12} aria-hidden="true" />
            <input
              type="search"
              value={query}
              placeholder="搜索资产名称…"
              aria-label="搜索个人资产"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>

          {loading && assets.length === 0 ? (
            <div className="mc-home-asset-popover-empty">
              <Loader2 size={16} className="mc-home-spin" aria-hidden="true" />
              <span>正在加载资产…</span>
            </div>
          ) : error ? (
            <div className="mc-home-asset-popover-empty is-error">
              <p>{error}</p>
            </div>
          ) : filteredAssets.length === 0 ? (
            <div className="mc-home-asset-popover-empty">
              <p>{query.trim() ? '未找到匹配的资产' : '暂无可用资产，可点击左上 + 上传参考文件'}</p>
            </div>
          ) : (
            <div className="mc-home-asset-popover-grid" role="list">
              {filteredAssets.map((asset) => {
                const attached = attachedAssetIds.has(asset.id);
                return (
                  <button
                    key={asset.id}
                    type="button"
                    role="listitem"
                    className={`mc-home-asset-popover-item${attached ? ' is-selected' : ''}`}
                    title={attached ? `${asset.name}（已选为参考）` : `选为参考：${asset.name}`}
                    onClick={() => onSelectAsset?.(asset)}
                  >
                    <span className="mc-home-asset-popover-thumb">
                      <PopoverAssetThumb asset={asset} />
                      {attached && (
                        <span className="mc-home-asset-popover-badge" aria-hidden="true">
                          <Check size={10} />
                          已选
                        </span>
                      )}
                    </span>
                    <span className="mc-home-asset-popover-name">{asset.name}</span>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
