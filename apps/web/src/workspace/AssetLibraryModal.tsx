import { Button, Input } from '@multimodal-canvas/ui';
import { Alert, Checkbox, Modal } from 'antd';
import {
  ChevronLeft,
  ChevronRight,
  Clock3,
  Download,
  FolderOpen,
  History,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  Search,
  SquarePlus,
  Trash2,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { Asset } from '@multimodal-canvas/domain';
import { useImeDraft } from '../ime';
import { useProjectAssets } from '../use-project-assets';
import { AssetGenerationHistory } from './AssetGenerationHistory';
import { AssetPreview, AssetViewerDialog } from './AssetPreview';
import {
  formatRetentionCountdown,
  getAssetRetention,
  useAssetExpiryClock,
} from './asset-retention';
import { mediaLabels, type AssetFilter } from './contracts';
import { downloadNodeAsset } from './node-asset-download';
import './AssetLibraryModal.css';

type LibraryTab = 'recoverable' | 'all';

const mediaFilterItems: readonly AssetFilter[] = ['all', 'image', 'video', 'audio', 'text'];

export type AssetLibraryModalProps = {
  open: boolean;
  projectId: string | null;
  userId: string | null;
  canvasReferencedAssetIds: ReadonlySet<string>;
  refreshToken?: number;
  fallbackAssets?: readonly Asset[];
  onClose: () => void;
  onRestoreToCanvas: (asset: Asset) => void;
  onDeleteAsset?: (asset: Asset) => void | Promise<void>;
};

export function AssetLibraryModal({
  open,
  projectId,
  userId,
  canvasReferencedAssetIds,
  refreshToken = 0,
  fallbackAssets = [],
  onClose,
  onRestoreToCanvas,
  onDeleteAsset,
}: AssetLibraryModalProps) {
  const [tab, setTab] = useState<LibraryTab>('recoverable');
  const [activeFilter, setActiveFilter] = useState<AssetFilter>('all');
  const [query, setQuery] = useState('');
  const [projectOnly, setProjectOnly] = useState(true);
  const [previewAsset, setPreviewAsset] = useState<Asset | null>(null);
  const [historyAsset, setHistoryAsset] = useState<Asset | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [modal, modalContextHolder] = Modal.useModal();
  const previousOpenRef = useRef(false);
  const previousTokenRef = useRef(refreshToken);

  const remoteEnabled = Boolean(projectId && userId);
  const { pageAssets, pagination, reload } = useProjectAssets({
    projectId: open && remoteEnabled ? projectId : null,
    userId: open && remoteEnabled ? userId : null,
    query,
    activeFilter,
    showArchived: false,
    projectOnly,
  });

  useEffect(() => {
    const justOpened = open && !previousOpenRef.current;
    const tokenChanged = open && refreshToken !== previousTokenRef.current;
    previousOpenRef.current = open;
    previousTokenRef.current = refreshToken;
    if (justOpened || tokenChanged) {
      reload();
    }
  }, [open, refreshToken, reload]);

  const { bind: queryBinding } = useImeDraft<HTMLInputElement>({
    value: query,
    onCommit: setQuery,
  });

  const baseAssets = useMemo(() => {
    if (remoteEnabled) {
      return pagination.loading || pagination.error ? [] : pageAssets;
    }
    const normalized = query.trim().toLowerCase();
    return fallbackAssets.filter((asset) => {
      if (asset.status === 'archived') return false;
      if (activeFilter !== 'all' && asset.mediaType !== activeFilter) return false;
      if (normalized && !asset.name.toLowerCase().includes(normalized)) return false;
      return true;
    });
  }, [
    remoteEnabled,
    pagination.loading,
    pagination.error,
    pageAssets,
    fallbackAssets,
    query,
    activeFilter,
  ]);

  const recoverableAssets = useMemo(
    () => baseAssets.filter((asset) => !canvasReferencedAssetIds.has(asset.id)),
    [baseAssets, canvasReferencedAssetIds],
  );
  const visibleAssets = tab === 'recoverable' ? recoverableAssets : baseAssets;

  const nextExpiry = visibleAssets.reduce<number | undefined>((soonest, asset) => {
    const info = getAssetRetention(asset.metadata);
    if (!info) return soonest;
    return soonest === undefined
      ? info.expiresAt.timestamp
      : Math.min(soonest, info.expiresAt.timestamp);
  }, undefined);
  const retentionNow = useAssetExpiryClock(nextExpiry);

  const totalPages =
    pagination.total == null
      ? null
      : Math.max(1, Math.ceil(pagination.total / pagination.pageSize));

  const handleDownload = async (asset: Asset) => {
    if (downloadingId) return;
    setDownloadingId(asset.id);
    try {
      await downloadNodeAsset(asset);
    } catch {
      // 下载组件本身已处理可公开错误，避免弹窗崩溃。
    } finally {
      setDownloadingId((current) => (current === asset.id ? null : current));
    }
  };

  return (
    <>
      <Modal
        open={open}
        width={920}
        centered
        footer={null}
        onCancel={onClose}
        className="asset-library-modal"
        aria-label="素材库"
        title={
          <div className="asset-library-header">
            <span className="asset-library-title-row">
              <FolderOpen size={18} aria-hidden="true" />
              <span>素材库</span>
            </span>
            <p className="asset-library-subtitle">
              删除节点后，生成资源会保留 21 天，可随时找回至画布
            </p>
          </div>
        }
      >
        <div className="asset-library-toolbar">
          <div className="asset-library-tabs" role="tablist" aria-label="素材视图">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'recoverable'}
              className={`asset-library-tab${tab === 'recoverable' ? ' is-active' : ''}`}
              onClick={() => setTab('recoverable')}
            >
              <span>已移除 / 可找回</span>
              <span className="asset-library-tab-count">{recoverableAssets.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'all'}
              className={`asset-library-tab${tab === 'all' ? ' is-active' : ''}`}
              onClick={() => setTab('all')}
            >
              <span>全部素材</span>
              <span className="asset-library-tab-count">{baseAssets.length}</span>
            </button>
          </div>

          <div className="asset-library-controls">
            <label className="asset-library-search">
              <Search size={14} aria-hidden="true" />
              <Input
                type="search"
                aria-label="搜索素材"
                placeholder="搜索素材名称..."
                maxLength={512}
                {...queryBinding}
              />
              {queryBinding.value ? (
                <button
                  type="button"
                  className="asset-library-search-clear"
                  aria-label="清空素材搜索"
                  onClick={() => setQuery('')}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              ) : null}
            </label>
            <Checkbox
              checked={projectOnly}
              onChange={(event) => setProjectOnly(event.target.checked)}
              aria-label="仅当前项目素材"
            >
              仅当前项目
            </Checkbox>
            <Button
              type="button"
              size="sm"
              className="asset-library-refresh-btn"
              aria-label="刷新素材库"
              disabled={remoteEnabled && pagination.loading}
              onClick={reload}
            >
              <RefreshCw
                size={14}
                className={remoteEnabled && pagination.loading ? 'spin' : undefined}
                aria-hidden="true"
              />
              <span>刷新</span>
            </Button>
          </div>
        </div>

        <div className="asset-library-media-filters" role="group" aria-label="媒体类型筛选">
          {mediaFilterItems.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={activeFilter === item}
              className={`asset-library-media-pill${activeFilter === item ? ' is-active' : ''}`}
              onClick={() => setActiveFilter(item)}
            >
              {item === 'all' ? '全部' : mediaLabels[item]}
            </button>
          ))}
        </div>

        <div className="asset-library-body" aria-busy={remoteEnabled && pagination.loading}>
          {remoteEnabled && pagination.loading ? (
            <div className="asset-library-state" role="status">
              <LoaderCircle size={22} className="spin" aria-hidden="true" />
              <span>正在加载素材库…</span>
            </div>
          ) : remoteEnabled && pagination.error ? (
            <Alert
              type="error"
              showIcon
              title="素材库加载失败"
              description={pagination.error}
              action={
                <Button type="button" size="sm" onClick={reload}>
                  重试
                </Button>
              }
            />
          ) : visibleAssets.length === 0 ? (
            <div className="asset-library-state">
              <FolderOpen size={26} aria-hidden="true" />
              {tab === 'recoverable' && baseAssets.length > 0 ? (
                <>
                  <strong>当前页暂无已从画布移除的素材</strong>
                  <Button type="button" size="sm" onClick={() => setTab('all')}>
                    查看全部素材
                  </Button>
                </>
              ) : (
                <strong>暂无匹配素材</strong>
              )}
            </div>
          ) : (
            <div className="asset-library-grid" role="list" aria-label="素材列表">
              {visibleAssets.map((asset) => {
                const isGenerated = asset.metadata?.generated === true;
                const onCanvas = canvasReferencedAssetIds.has(asset.id);
                const retention = getAssetRetention(asset.metadata);
                const retentionCountdown = retention
                  ? formatRetentionCountdown(retention.expiresAt.timestamp, retentionNow)
                  : undefined;
                const retentionRemainingMs = retention
                  ? retention.expiresAt.timestamp - retentionNow
                  : undefined;
                const retentionExpired =
                  retentionRemainingMs !== undefined && retentionRemainingMs <= 0;
                const retentionExpiringSoon =
                  retentionRemainingMs !== undefined &&
                  retentionRemainingMs > 0 &&
                  retentionRemainingMs <= 12 * 3_600_000;
                return (
                  <article className="asset-library-card" role="listitem" key={asset.id}>
                    <button
                      type="button"
                      className="asset-library-thumb"
                      aria-label={`预览 ${asset.name}`}
                      title={asset.name}
                      onClick={() => setPreviewAsset(asset)}
                    >
                      <AssetPreview asset={asset} thumbnail className="asset-library-preview" />
                    </button>

                    <div className="asset-library-card-info">
                      <div className="asset-library-card-name" title={asset.name}>
                        {asset.name}
                      </div>
                      <div className="asset-library-card-badges">
                        <span
                          className={`asset-library-badge ${isGenerated ? 'is-generated' : 'is-upload'}`}
                        >
                          {isGenerated ? '生成资源' : '本地上传'}
                        </span>
                        <span
                          className={`asset-library-badge ${onCanvas ? 'is-on-canvas' : 'is-recoverable'}`}
                        >
                          {onCanvas ? '已在画布' : '未在画布'}
                        </span>
                      </div>
                      {retention ? (
                        <div
                          className={`asset-library-expiry${
                            retentionExpired
                              ? ' is-expired'
                              : retentionExpiringSoon
                                ? ' is-expiring-soon'
                                : ''
                          }`}
                          title={`过期时间：${retention.expiresAt.label}`}
                        >
                          <Clock3 size={11} aria-hidden="true" />
                          <time dateTime={retention.expiresAt.dateTime}>{retentionCountdown}</time>
                        </div>
                      ) : null}
                    </div>

                    <div className="asset-library-card-actions">
                      <Button
                        type="button"
                        size="sm"
                        className="asset-library-restore-btn"
                        aria-label={`${onCanvas ? '添加到画布' : '找回至画布'} ${asset.name}`}
                        onClick={() => onRestoreToCanvas(asset)}
                      >
                        {onCanvas ? (
                          <SquarePlus size={14} aria-hidden="true" />
                        ) : (
                          <RotateCcw size={14} aria-hidden="true" />
                        )}
                        <span>{onCanvas ? '添加到画布' : '找回至画布'}</span>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className="asset-library-icon-btn"
                        aria-label={`生成记录 ${asset.name}`}
                        title="生成记录"
                        onClick={() => setHistoryAsset(asset)}
                      >
                        <History size={14} aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className="asset-library-icon-btn"
                        aria-label={`下载 ${asset.name}`}
                        title="下载原文件"
                        disabled={downloadingId === asset.id}
                        onClick={() => void handleDownload(asset)}
                      >
                        <Download size={14} aria-hidden="true" />
                      </Button>
                      {onDeleteAsset ? (
                        <Button
                          type="button"
                          size="sm"
                          className="asset-library-icon-btn is-danger"
                          aria-label={`永久删除 ${asset.name}`}
                          title="永久删除"
                          onClick={() => {
                            modal.confirm({
                              title: '永久删除素材',
                              content: `确定要永久删除「${asset.name}」吗？删除后无法找回。`,
                              okText: '永久删除',
                              cancelText: '取消',
                              okButtonProps: { danger: true },
                              focusable: { autoFocusButton: 'cancel' },
                              onOk: async () => {
                                await onDeleteAsset(asset);
                                reload();
                              },
                            });
                          }}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </Button>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>

        {remoteEnabled ? (
          <nav className="asset-library-pagination" aria-label="素材库分页">
            <Button
              type="button"
              size="sm"
              aria-label="素材库上一页"
              disabled={pagination.loading || pagination.page <= 1}
              onClick={() => pagination.onPageChange(pagination.page - 1)}
            >
              <ChevronLeft size={15} aria-hidden="true" />
              <span>上一页</span>
            </Button>
            <span className="asset-library-page-info">
              第 {pagination.page} / {totalPages ?? '—'} 页
              {pagination.total === null ? '' : ` · 共 ${pagination.total} 项`}
            </span>
            <Button
              type="button"
              size="sm"
              aria-label="素材库下一页"
              disabled={pagination.loading || totalPages === null || pagination.page >= totalPages}
              onClick={() => pagination.onPageChange(pagination.page + 1)}
            >
              <span>下一页</span>
              <ChevronRight size={15} aria-hidden="true" />
            </Button>
          </nav>
        ) : null}
      </Modal>
      {modalContextHolder}
      {previewAsset ? (
        <AssetViewerDialog
          asset={previewAsset}
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPreviewAsset(null);
          }}
        />
      ) : null}
      {historyAsset ? (
        <AssetGenerationHistory
          key={historyAsset.id}
          asset={historyAsset}
          onClose={() => setHistoryAsset(null)}
        />
      ) : null}
    </>
  );
}
