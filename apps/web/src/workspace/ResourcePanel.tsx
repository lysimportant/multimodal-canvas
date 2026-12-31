import { Button, Input, FilePicker, type FilePickerHandle } from '@multimodal-canvas/ui';
import { Alert, Button as AntdButton, Checkbox, Modal, Select } from 'antd';
import { useStore, type StoreApi } from 'zustand';
import {
  Clock3,
  LoaderCircle,
  History,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  LayoutGrid,
  PanelLeftClose,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  SquarePlus,
  Upload,
  Trash2,
  X,
} from 'lucide-react';
import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';

import type { Asset } from '@multimodal-canvas/domain';
import { useImeDraft } from '../ime';
import { useWorkspacePreferences } from '../state/workspace-preferences';
import type { ProjectAssetPagination } from '../use-project-assets';
import type { CanvasUploadProgress } from '../upload-utils';
import type { CanvasEdgeEffectMode } from './canvas-edge-appearance';
import { AssetPreview, AssetViewerDialog } from './AssetPreview';
import { AssetGenerationHistory } from './AssetGenerationHistory';
import { useMobileWorkspace } from './MobileWorkspacePanel';
import {
  formatRetentionCountdown,
  getAssetRetention,
  useAssetExpiryClock,
} from './asset-retention';
import { mediaIcons, mediaLabels, type AssetFilter } from './contracts';
import './CompactSelect.css';
import './ResourcePanel.css';

type UploadProgressStore = StoreApi<CanvasUploadProgress | null>;

const quickResourceFilters = ['all', 'image', 'video', 'audio', 'text'] as const;

const uploadPhaseLabels: Record<CanvasUploadProgress['phase'], string> = {
  preparing: '正在准备上传',
  transferring: '正在传输',
  confirming: '正在确认资源',
  settled: '上传结束',
};

/** 只有这一小块订阅上传状态，资源卡片和媒体预览无需重新渲染。 */
function UploadProgress({ progress }: { progress: UploadProgressStore }) {
  const value = useStore(progress);
  if (value === null) return null;
  return (
    <div className="upload-progress" role="status">
      <div className="upload-progress-label">
        <span>{uploadPhaseLabels[value.phase]}</span>
        {value.percent !== null && <span>{value.percent}%</span>}
      </div>
      {value.percent !== null && (
        <div className="upload-progress-track" aria-hidden="true">
          <span style={{ width: `${value.percent}%` }} />
        </div>
      )}
      {(value.total > 1 || value.failed > 0) && (
        <div className="upload-progress-counts">
          已确认 {value.confirmed}/{value.total}
          {value.failed > 0 && ` · ${value.failed} 个失败`}
        </div>
      )}
    </div>
  );
}

/**
 * 项目资源抽屉：保留工具和搜索区域，悬停或聚焦时临时展开，点击箭头固定/收起。
 * 仅显式固定操作通知父级保存偏好；弹层交互期间保持展开，拖出资源时保留拖拽源 DOM。
 * 拖到提示词仍用于引用；放入画布请用添加按钮。
 */
export const ResourcePanel = memo(function ResourcePanel({
  assets,
  pagination,
  collapsed,
  isRenameDialogOpen = false,
  showArchived,
  activeFilter,
  query,
  projectOnly = false,
  uploadProgress,
  onToggleProjectOnly,
  onFilterChange,
  canvasShowEdges,
  canvasEdgeEffectMode,
  onShowEdgesChange,
  onEdgeEffectModeChange,
  onOpenSearch,
  onQueryChange,
  onFilesSelected,
  onAssetDragStart,
  onAddAsset,
  onRenameAsset,
  onArchiveAsset,
  onDeleteAsset,
  onDeleteAssets,
  onDrop,
  onToggleCollapsed,
  uploadInputRef,
}: {
  /** 分页模式下仅传 pageAssets，不传供画布解析的 knownAssets。 */
  assets: Asset[];
  /** 省略时兼容本地列表；提供时搜索、筛选和总数均以服务端查询为准。 */
  pagination?: ProjectAssetPagination;
  /** true 表示自动收起，false 表示固定展开；临时悬停/焦点不修改此值。 */
  collapsed: boolean;
  /** 父级重命名弹窗打开时保留资源列表与返回焦点，不因 portal 移出而收起。 */
  isRenameDialogOpen?: boolean;
  showArchived: boolean;
  activeFilter: AssetFilter;
  query: string;
  /** 为 true 时仅展示当前项目资源（不含跨项目个人资源）。 */
  projectOnly?: boolean;
  uploadProgress: UploadProgressStore;
  onToggleArchived: () => void;
  onToggleProjectOnly?: () => void;
  onFilterChange: (filter: AssetFilter) => void;
  canvasShowEdges: boolean;
  canvasEdgeEffectMode: CanvasEdgeEffectMode;
  onShowEdgesChange: (visible: boolean) => void;
  onEdgeEffectModeChange: (mode: CanvasEdgeEffectMode) => void;
  onOpenSearch: () => void;
  onQueryChange: (query: string) => void;
  onFilesSelected: (files: FileList | File[]) => void;
  onAssetDragStart: (event: DragEvent, asset: Asset) => void;
  onAddAsset: (asset: Asset) => void;
  onRenameAsset: (asset: Asset) => void;
  onArchiveAsset: (asset: Asset) => void;
  onDeleteAsset?: (asset: Asset) => void | Promise<void>;
  onDeleteAssets?: (assets: Asset[]) => Promise<void>;
  onDrop: (event: DragEvent) => void;
  onToggleCollapsed: () => void;
  uploadInputRef?: RefObject<FilePickerHandle | null>;
}) {
  const isUploading = useStore(uploadProgress, (progress) => progress !== null);
  const mobile = useMobileWorkspace();
  const docked = useWorkspacePreferences((state) => state.isResourcePanelDocked);
  const setDocked = useWorkspacePreferences((state) => state.setResourcePanelDocked);
  const rail = !mobile && docked;
  const dockLabel = rail ? '打开资源栏' : '收至左侧';
  const panelRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const collapseButtonRef = useRef<HTMLButtonElement>(null);
  const dockButtonRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const localInputRef = useRef<FilePickerHandle>(null);
  const inputRef = uploadInputRef ?? localInputRef;
  const [modal, modalContextHolder] = Modal.useModal();
  /** 当前正在预览的资源；关闭对话框后清空。 */
  const [previewAsset, setPreviewAsset] = useState<Asset | null>(null);
  /** 版本历史独立于原节点，资源保留时仍可读取生成说明。 */
  const [historyAsset, setHistoryAsset] = useState<Asset | null>(null);
  /** 刚结束 HTML5 拖拽时忽略随后的 click，避免误开预览。 */
  const draggedRef = useRef(false);
  const dragResetTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const previousCollapsedRef = useRef(collapsed);
  const [draggingOutside, setDraggingOutside] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(() => new Set());
  const dialogOpen = Boolean(
    previewAsset || historyAsset || confirmationOpen || isRenameDialogOpen,
  );
  const expanded =
    !rail &&
    !draggingOutside &&
    (!collapsed || dialogOpen || filterOpen || (!dismissed && (pointerInside || focusInside)));

  /** 判断事件目标是否在实际抽屉内；不把挂载到 body 的预览/确认弹窗当作悬停。 */
  const isPanelTarget = (target: EventTarget | null) =>
    target instanceof Node && Boolean(panelRef.current?.contains(target));

  /** 显式收起压过当前悬停/焦点，直到重新进入；焦点留在始终可见的箭头按钮。 */
  const dismissDrawer = () => {
    setDismissed(true);
    setPointerInside(false);
    setFocusInside(false);
    if (!collapsed) onToggleCollapsed();
    collapseButtonRef.current?.focus();
  };

  const toggleDock = () => {
    setDocked(!rail);
    setPointerInside(false);
    setFocusInside(false);
    setDismissed(true);
    setFilterOpen(false);
    dockButtonRef.current?.focus();
  };

  useEffect(() => {
    if (collapsed && !previousCollapsedRef.current) setDismissed(true);
    previousCollapsedRef.current = collapsed;
  }, [collapsed]);

  useEffect(() => () => clearTimeout(dragResetTimerRef.current), []);

  useEffect(() => {
    if (!collapsed || rail || dialogOpen) return;
    /** 画布可能阻止默认聚焦；点击抽屉外仍结束编辑焦点，不影响内部 Select 的 portal。 */
    const dismissOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      setPointerInside(false);
      setFocusInside(false);
      setDismissed(true);
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && panelRef.current?.contains(focused)) focused.blur();
    };
    document.addEventListener('pointerdown', dismissOnOutsidePointer, true);
    return () => document.removeEventListener('pointerdown', dismissOnOutsidePointer, true);
  }, [collapsed, dialogOpen, rail]);

  useEffect(() => {
    if (!collapsed || !expanded || dialogOpen || filterOpen) return;
    /** 纯悬停不转移焦点；仅收起未被画布或输入法消费的 Escape，不抢外部焦点。 */
    const dismissHoverOnEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        (event.target instanceof Node && panelRef.current?.contains(event.target))
      )
        return;
      setPointerInside(false);
      setFocusInside(false);
      setDismissed(true);
    };
    document.addEventListener('keydown', dismissHoverOnEscape);
    return () => document.removeEventListener('keydown', dismissHoverOnEscape);
  }, [collapsed, expanded, dialogOpen, filterOpen]);

  /**
   * 打开资源预览；拖拽结束后的残留 click 会被忽略。
   * @param asset 被点击的资源卡片。
   */
  const openPreview = (asset: Asset) => {
    if (draggedRef.current) return;
    setPreviewAsset(asset);
  };

  /**
   * 键盘激活卡片预览，避免把操作按钮也当成预览热区。
   * @param event 键盘事件。
   * @param asset 当前卡片资源。
   */
  const handlePreviewKeyDown = (event: KeyboardEvent<HTMLElement>, asset: Asset) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    openPreview(asset);
  };
  const { bind: queryBinding } = useImeDraft<HTMLInputElement>({
    value: query,
    onCommit: onQueryChange,
  });
  const filteredAssets = pagination
    ? pagination.loading || pagination.error
      ? []
      : assets
    : assets.filter((asset) => {
        if (showArchived !== (asset.status === 'archived')) return false;
        const matchesFilter = activeFilter === 'all' || asset.mediaType === activeFilter;
        return matchesFilter && asset.name.toLowerCase().includes(query.toLowerCase());
      });
  const visibleSelectionKey = filteredAssets.map((asset) => asset.id).join('\u0000');
  const selectedAssets = filteredAssets.filter((asset) => selectedAssetIds.has(asset.id));
  const nextExpiry = filteredAssets.reduce<number | undefined>((soonest, asset) => {
    const info = getAssetRetention(asset.metadata);
    if (!info) return soonest;
    return soonest === undefined
      ? info.expiresAt.timestamp
      : Math.min(soonest, info.expiresAt.timestamp);
  }, undefined);
  const retentionNow = useAssetExpiryClock(nextExpiry);
  const allVisibleSelected =
    filteredAssets.length > 0 && selectedAssets.length === filteredAssets.length;
  const someVisibleSelected = selectedAssets.length > 0 && !allVisibleSelected;
  useEffect(() => {
    const visibleIds = new Set(visibleSelectionKey ? visibleSelectionKey.split('\u0000') : []);
    setSelectedAssetIds((current) => {
      const next = new Set([...current].filter((id) => visibleIds.has(id)));
      if (next.size === current.size && [...next].every((id) => current.has(id))) return current;
      return next;
    });
  }, [visibleSelectionKey]);
  const visibleAssets = assets.filter((asset) =>
    showArchived ? asset.status === 'archived' : asset.status !== 'archived',
  );
  const resourceOptions = [
    { value: 'all', label: pagination ? '全部资源' : `全部资源（${visibleAssets.length}）` },
    ...(Object.keys(mediaLabels) as Array<Exclude<AssetFilter, 'all'>>).map((mediaType) => ({
      value: mediaType,
      label: pagination
        ? mediaLabels[mediaType]
        : `${mediaLabels[mediaType]}（${
            assets.filter(
              (asset) =>
                (showArchived ? asset.status === 'archived' : asset.status !== 'archived') &&
                asset.mediaType === mediaType,
            ).length
          }）`,
    })),
  ];
  const totalPages =
    pagination?.total == null
      ? null
      : Math.max(1, Math.ceil(pagination.total / pagination.pageSize));
  const hasFilters = Boolean(query.trim() || activeFilter !== 'all');
  const emptyTitle = hasFilters ? '没有匹配资源' : showArchived ? '暂无已归档资源' : '还没有资源';
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [pagination?.page, query, activeFilter, showArchived]);
  return (
    <aside
      ref={panelRef}
      aria-label="项目资源"
      className={`resource-panel resource-drawer ${expanded ? 'is-expanded' : 'is-collapsed'}${rail ? ' is-docked' : ''}`}
      onMouseOver={(event) => {
        if (rail || !isPanelTarget(event.target)) return;
        if (!isPanelTarget(event.relatedTarget) && !draggedRef.current) {
          setPointerInside(true);
          setDismissed(false);
        }
      }}
      onMouseOut={(event) => {
        if (isPanelTarget(event.target) && !isPanelTarget(event.relatedTarget)) {
          setPointerInside(false);
        }
      }}
      onFocusCapture={(event) => {
        if (rail || !isPanelTarget(event.target)) return;
        setFocusInside(true);
        if (event.target !== collapseButtonRef.current && event.target !== dockButtonRef.current) {
          setDismissed(false);
        }
      }}
      onBlurCapture={(event) => {
        if (!isPanelTarget(event.relatedTarget)) setFocusInside(false);
      }}
      onKeyDown={(event) => {
        if (
          event.key === 'Escape' &&
          !rail &&
          !event.nativeEvent.isComposing &&
          !event.defaultPrevented &&
          !filterOpen &&
          !dialogOpen
        ) {
          event.preventDefault();
          event.stopPropagation();
          dismissDrawer();
        }
      }}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={(event) => {
        if (!draggedRef.current || isPanelTarget(event.relatedTarget)) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX >= bounds.left &&
          event.clientX < bounds.right &&
          event.clientY >= bounds.top &&
          event.clientY < bounds.bottom
        )
          return;
        setDraggingOutside(true);
        setPointerInside(false);
        setFocusInside(false);
        setDismissed(true);
      }}
      onDrop={onDrop}
    >
      <div className="panel-heading resource-panel-heading">
        <div
          className="compact-select resource-filter-field"
          hidden={rail}
          data-open={filterOpen ? 'true' : 'false'}
          data-placement="bottom"
        >
          <Select<AssetFilter>
            id={`resource-filter-${listId}`}
            aria-label="资源类型"
            className="compact-select-antd"
            size="middle"
            variant="borderless"
            value={activeFilter}
            options={resourceOptions}
            open={filterOpen}
            onOpenChange={setFilterOpen}
            onChange={onFilterChange}
            virtual={false}
            showSearch={false}
            placement="bottomLeft"
            getPopupContainer={() => panelRef.current ?? document.body}
            classNames={{ popup: { root: 'compact-select-antd-popup' } }}
            styles={{
              root: { outline: 0, boxShadow: 'none' },
              popup: { root: { minWidth: 180, pointerEvents: 'auto' } },
            }}
          />
        </div>
        {!mobile && (
          <Button
            ref={dockButtonRef}
            type="button"
            className="resource-dock-button"
            aria-label={dockLabel}
            aria-expanded={!rail}
            title={dockLabel}
            aria-controls={listId}
            onClick={toggleDock}
          >
            <PanelLeftClose size={17} aria-hidden="true" />
          </Button>
        )}
        <Button
          type="button"
          hidden={rail}
          className="icon-button resource-upload-button"
          aria-label="上传资源"
          title={isUploading ? '继续添加文件到上传队列' : '上传资源（单文件最大 512 MB）'}
          onClick={() => inputRef.current?.click()}
        >
          {isUploading ? <LoaderCircle className="spin" size={17} /> : <Plus size={18} />}
        </Button>
        <Button
          ref={collapseButtonRef}
          hidden={rail}
          type="button"
          className="icon-button resource-collapse-button"
          aria-label={collapsed ? '展开资源栏' : '折叠资源栏'}
          title={collapsed ? '点击固定展开，悬停或聚焦可临时展开' : '收起资源栏'}
          aria-expanded={expanded}
          aria-pressed={!collapsed}
          aria-controls={listId}
          onClick={() => {
            if (collapsed) {
              setDismissed(false);
              onToggleCollapsed();
            } else {
              dismissDrawer();
            }
          }}
        >
          <ChevronDown size={16} aria-hidden="true" />
        </Button>
        <FilePicker
          ref={inputRef}
          accept="image/*,audio/*,video/*,text/*,.md,.json"
          multiple
          onFilesSelected={onFilesSelected}
        />
      </div>
      <label className="search-field" hidden={rail}>
        <Search size={15} aria-hidden="true" />
        <Input type="search" placeholder="搜索资源" maxLength={512} {...queryBinding} />
        {queryBinding.value && (
          <Button
            type="button"
            className="clear-search"
            aria-label="清除搜索"
            onClick={() => onQueryChange('')}
          >
            <X size={14} />
          </Button>
        )}
      </label>
      <div className="resource-quick-filters" role="group" aria-label="资源分类" hidden={rail}>
        {quickResourceFilters.map((filter) => (
          <Button
            key={filter}
            type="button"
            size="sm"
            className="resource-quick-filter"
            aria-pressed={activeFilter === filter}
            onClick={() => {
              if (filter !== activeFilter) onFilterChange(filter);
            }}
          >
            {filter === 'all' ? '全部' : mediaLabels[filter]}
          </Button>
        ))}
      </div>
      {rail ? (
        <nav className="resource-sidebar-filters" aria-label="资源类型">
          {quickResourceFilters.map((filter) => {
            const Icon = filter === 'all' ? LayoutGrid : mediaIcons[filter];
            const label = filter === 'all' ? '全部资源' : mediaLabels[filter];
            return (
              <Button
                key={filter}
                type="button"
                className={`resource-sidebar-filter${activeFilter === filter ? ' is-active' : ''}`}
                aria-label={label}
                aria-pressed={activeFilter === filter}
                title={label}
                onClick={() => {
                  onFilterChange(filter);
                  setDocked(false);
                  setDismissed(false);
                  setFocusInside(true);
                  if (collapsed) onToggleCollapsed();
                }}
              >
                <Icon size={17} aria-hidden="true" />
              </Button>
            );
          })}
        </nav>
      ) : null}
      {rail ? (
        <nav className="resource-sidebar-actions" aria-label="画布操作">
          <Button
            type="button"
            className="resource-sidebar-filter"
            aria-label={canvasShowEdges ? '隐藏连线' : '显示连线'}
            aria-pressed={!canvasShowEdges}
            title={canvasShowEdges ? '隐藏连线' : '显示连线'}
            onClick={() => onShowEdgesChange(!canvasShowEdges)}
          >
            {canvasShowEdges ? (
              <Eye size={17} aria-hidden="true" />
            ) : (
              <EyeOff size={17} aria-hidden="true" />
            )}
          </Button>
          <Button
            type="button"
            className={`resource-sidebar-filter${canvasEdgeEffectMode !== 'off' ? ' is-active' : ''}`}
            aria-label={canvasEdgeEffectMode === 'off' ? '开启连线流光' : '关闭连线流光'}
            aria-pressed={canvasEdgeEffectMode !== 'off'}
            title={canvasEdgeEffectMode === 'off' ? '开启连线流光' : '关闭连线流光'}
            onClick={() => onEdgeEffectModeChange(canvasEdgeEffectMode === 'off' ? 'focus' : 'off')}
          >
            <Sparkles size={17} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            className="resource-sidebar-filter"
            aria-label="搜索"
            title="搜索"
            onClick={() => onOpenSearch()}
          >
            <Search size={17} aria-hidden="true" />
          </Button>
        </nav>
      ) : null}
      {onToggleProjectOnly ? (
        <div className="resource-scope-toolbar" hidden={rail}>
          <Checkbox
            aria-label="仅显示当前项目资源"
            checked={projectOnly}
            onChange={onToggleProjectOnly}
          >
            <span title="仅显示当前项目资源；取消勾选可查看跨项目个人资源">仅当前项目</span>
          </Checkbox>
        </div>
      ) : null}
      <div className="resource-selection-toolbar" hidden={rail}>
        <Checkbox
          aria-label="全选本页资源"
          checked={allVisibleSelected}
          indeterminate={someVisibleSelected}
          disabled={filteredAssets.length === 0}
          onChange={(event) => {
            setSelectedAssetIds(
              event.target.checked ? new Set(filteredAssets.map((asset) => asset.id)) : new Set(),
            );
          }}
        >
          全选本页
        </Checkbox>
        <Button
          type="button"
          className="resource-batch-delete-button"
          disabled={!selectedAssets.length || !onDeleteAssets}
          onClick={() => {
            const targets = [...selectedAssets];
            setConfirmationOpen(true);
            modal.confirm({
              title: '永久删除所选资源',
              afterClose: () => setConfirmationOpen(false),
              content: `将永久删除所选 ${targets.length} 项资源，删除后无法找回。以这些资源为当前内容的画布节点及其连线也会移除。确定继续吗？`,
              okText: `永久删除 ${targets.length} 项`,
              cancelText: '取消',
              okButtonProps: { danger: true },
              focusable: { autoFocusButton: 'cancel' },
              onOk: async () => {
                try {
                  await onDeleteAssets?.(targets);
                  setSelectedAssetIds(new Set());
                } catch {
                  // 父级已显示失败提示；保留勾选，允许用户修复后直接重试。
                }
              },
            });
          }}
        >
          <Trash2 size={14} aria-hidden="true" />
          永久删除所选（{selectedAssets.length}）
        </Button>
      </div>
      {!rail && <UploadProgress progress={uploadProgress} />}
      <div
        id={listId}
        ref={listRef}
        className="asset-list"
        role="region"
        aria-label="资源列表"
        aria-live="polite"
        aria-busy={pagination?.loading ?? false}
        aria-hidden={!expanded}
        inert={!expanded}
      >
        {filteredAssets.map((asset) => {
          const retention = getAssetRetention(asset.metadata);
          const retentionCountdown = retention
            ? formatRetentionCountdown(retention.expiresAt.timestamp, retentionNow)
            : undefined;
          const retentionRemainingMs = retention
            ? retention.expiresAt.timestamp - retentionNow
            : undefined;
          const retentionExpired = retentionRemainingMs !== undefined && retentionRemainingMs <= 0;
          const retentionExpiringSoon =
            retentionRemainingMs !== undefined &&
            retentionRemainingMs > 0 &&
            retentionRemainingMs <= 12 * 3_600_000;
          return (
            <article
              className={`asset-card ${asset.status === 'archived' ? 'is-archived' : ''}`}
              draggable={asset.status !== 'archived'}
              key={asset.id}
              onDragStart={(event) => {
                clearTimeout(dragResetTimerRef.current);
                draggedRef.current = true;
                setDraggingOutside(false);
                onAssetDragStart(event, asset);
              }}
              onDragEnd={(event) => {
                // 原生拖拽可能没有外部 mouseout；以落点清除残留悬停，不依赖 dragleave 的旧坐标。
                const bounds = panelRef.current?.getBoundingClientRect();
                if (
                  bounds &&
                  (event.clientX < bounds.left ||
                    event.clientX >= bounds.right ||
                    event.clientY < bounds.top ||
                    event.clientY >= bounds.bottom)
                ) {
                  setPointerInside(false);
                  setFocusInside(false);
                  setDismissed(true);
                }
                setDraggingOutside(false);
                clearTimeout(dragResetTimerRef.current);
                dragResetTimerRef.current = setTimeout(() => {
                  draggedRef.current = false;
                }, 50);
              }}
              title={
                asset.status === 'archived'
                  ? '已归档资源'
                  : '拖到提示词中引用，使用添加按钮放入画布。点击预览。'
              }
            >
              <Checkbox
                className="asset-select-checkbox"
                aria-label={`选择 ${asset.name}`}
                checked={selectedAssetIds.has(asset.id)}
                onChange={(event) => {
                  setSelectedAssetIds((current) => {
                    const next = new Set(current);
                    if (event.target.checked) next.add(asset.id);
                    else next.delete(asset.id);
                    return next;
                  });
                }}
                onClick={(event) => event.stopPropagation()}
              />
              <div
                className="asset-card-hit"
                role="button"
                tabIndex={0}
                aria-label={`预览 ${asset.name}`}
                title={asset.name}
                onClick={() => openPreview(asset)}
                onKeyDown={(event) => handlePreviewKeyDown(event, asset)}
              >
                <AssetPreview asset={asset} thumbnail className="asset-card-preview" />
              </div>
              <div className="asset-card-actions">
                <Button
                  type="button"
                  id={`asset-history-${asset.id}`}
                  className="asset-add-button"
                  aria-label={`生成记录 ${asset.name}`}
                  title="生成记录"
                  onClick={() => setHistoryAsset(asset)}
                >
                  <History size={14} />
                </Button>
                <Button
                  type="button"
                  className="asset-add-button"
                  aria-label={
                    asset.status === 'archived' ? `恢复 ${asset.name}` : `添加 ${asset.name} 到画布`
                  }
                  title={asset.status === 'archived' ? '恢复资源' : '添加到画布'}
                  onClick={() =>
                    asset.status === 'archived' ? onArchiveAsset(asset) : onAddAsset(asset)
                  }
                >
                  {asset.status === 'archived' ? <RotateCcw size={15} /> : <SquarePlus size={16} />}
                </Button>
                <Button
                  type="button"
                  className="asset-add-button"
                  aria-label={`重命名 ${asset.name}`}
                  title="重命名"
                  onClick={() => onRenameAsset(asset)}
                >
                  <Pencil size={14} />
                </Button>
                {onDeleteAsset && (
                  <Button
                    type="button"
                    className="asset-add-button asset-delete-button"
                    aria-label={`永久删除 ${asset.name}`}
                    title="永久删除资源，删除后无法找回"
                    onClick={() => {
                      setConfirmationOpen(true);
                      modal.confirm({
                        title: '永久删除资源',
                        afterClose: () => setConfirmationOpen(false),
                        content: `资源“${asset.name}”将被永久删除，删除后无法找回。以该资源为当前内容的画布节点及其连线也会移除。确定继续吗？`,
                        okText: '永久删除',
                        cancelText: '取消',
                        okButtonProps: { danger: true },
                        focusable: { autoFocusButton: 'cancel' },
                        onOk: async () => {
                          try {
                            await onDeleteAsset(asset);
                          } catch {
                            // 父级已提示失败，保留原卡片，重试时重新确认目标。
                          }
                        },
                      });
                    }}
                  >
                    <Trash2 size={14} />
                  </Button>
                )}
              </div>
              {retention ? (
                <div
                  className={`asset-card-expiry-badge${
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
            </article>
          );
        })}
        {pagination?.loading && (
          <div className="empty-panel compact-empty" role="status">
            <LoaderCircle className="spin" size={22} aria-hidden="true" />
            <span>正在加载资源…</span>
          </div>
        )}
        {pagination?.error && (
          <Alert
            type="error"
            showIcon
            banner
            className="resource-page-error"
            title="资源加载失败"
            description={pagination.error}
            action={
              <AntdButton autoInsertSpace={false} onClick={pagination.onRetry}>
                重试加载资源
              </AntdButton>
            }
          />
        )}
        {!pagination?.loading && !pagination?.error && filteredAssets.length === 0 && (
          <div className="empty-panel compact-empty">
            <Upload size={22} aria-hidden="true" />
            <strong>
              {pagination ? emptyTitle : assets.length === 0 ? '还没有资源' : '没有匹配资源'}
            </strong>
            <p>
              {(pagination ? !hasFilters && !showArchived : assets.length === 0)
                ? '点击右上角上传，或将文件拖到这里。'
                : '尝试调整搜索或筛选条件。'}
            </p>
          </div>
        )}
      </div>
      {pagination && (
        <nav
          className="resource-pagination"
          aria-label="资源分页"
          aria-hidden={!expanded}
          inert={!expanded}
        >
          <Button
            type="button"
            className="icon-button"
            aria-label="上一页资源"
            disabled={pagination.loading || pagination.page <= 1}
            onClick={() => pagination.onPageChange(pagination.page - 1)}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </Button>
          <div className="resource-page-summary" aria-live="polite">
            <span>
              第 {pagination.page} / {totalPages ?? '—'} 页
            </span>
            <span>{pagination.total === null ? '总数待查询' : `共 ${pagination.total} 项`}</span>
          </div>
          <Button
            type="button"
            className="icon-button"
            aria-label="下一页资源"
            disabled={pagination.loading || totalPages === null || pagination.page >= totalPages}
            onClick={() => pagination.onPageChange(pagination.page + 1)}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </Button>
        </nav>
      )}
      {modalContextHolder}
      {previewAsset ? (
        <AssetViewerDialog
          asset={previewAsset}
          open
          onOpenChange={(open) => {
            if (!open) setPreviewAsset(null);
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
    </aside>
  );
});
