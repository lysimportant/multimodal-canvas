import type { ProjectResourceSearch } from '../project-resource-search';
import type { ResourceMentionSelection } from '../ResourceMentionEditor';
import { AssetRetentionContext } from './asset-retention';
import { CanvasUploadPreviews, type PendingCanvasUpload } from './CanvasUploadPreviews';
import { CanvasBackgroundImage } from './CanvasBackgroundImage';
import './canvas-drag-performance.css';
import './canvas-alignment-guide.css';
import './node-reference-pick.css';
import { Button } from '@multimodal-canvas/ui';
import { Button as AntdButton, message } from 'antd';
import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  SelectionMode,
  getViewportForBounds,
  useReactFlow,
  useViewport,
  useStoreApi,
  type Connection,
  type ConnectionLineComponentProps,
  type FinalConnectionState,
  type FitViewOptions,
  type InternalNode,
  type IsValidConnection,
  type OnConnectStart,
  type OnConnectStartParams,
  type OnEdgesChange,
  type OnMove,
  type Viewport,
  type OnNodesChange,
  type NodeProps,
} from '@xyflow/react';
import {
  ArrowLeftRight,
  ArrowUpDown,
  FileText,
  Group,
  LayoutGrid,
  LoaderCircle,
  Maximize2,
  Minus,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ComponentProps,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type ReactNode,
} from 'react';

import type {
  Asset,
  CanvasGroup,
  MediaType,
  PortRole,
  PromptDocument,
  RunRecord,
  VideoCompletionAction,
  VideoMode,
  VideoRecreationConfig,
  VideoReferenceSyntax,
} from '@multimodal-canvas/domain';
import { isVideoUpscaleModel, portRoles, videoImageRolesForMode } from '@multimodal-canvas/domain';
import type { CanvasTheme } from '../state/workspace-preferences';
import type { SelectionLayoutDirection } from '../canvas-auto-arrange';
import type { AssetFlowNode, FlowEdge } from '../canvas-utils';
import { getNewNodeDimensions } from '../canvas-utils';
import { isNodeInViewport } from './viewport-visibility';
import { AUTO_FOCUS_MAX_ZOOM, CANVAS_MAX_ZOOM, getCanvasClickFocus } from './canvas-click-focus';
import { isCanvasShortcutTarget } from '../keyboard-utils';
import { readCanvasViewport, writeCanvasViewport } from './canvas-viewport-memory';
import { emptyNodeRunRecords, NodeRunStoreProvider } from './node-run-context';
import { collectCanvasPromptAssets, collectConnectedPromptAssets } from './connected-prompt-assets';
import { isActiveRunStatus } from './empty-node-rules';
import { resolveImageEditSourcePreview } from './image-edit-source-preview';
import {
  GenerationBatchViewContext,
  createGenerationBatchProjector,
  reconcileGenerationBatchChanges,
} from './generation-batch-view';
import { projectDraggingEdges, reuseNodeContentSnapshot } from './canvas-drag-performance';
import { DERIVED_LINEAGE_EDGE_PREFIX, buildDerivedLineageEdges } from './derived-lineage-edges';
import type { NodeRunTarget } from './fork-generate-node';
import {
  NodeRunControlStoreContext,
  NodeStopContext,
  type NodeRunControlStore,
  type NodeStopHandler,
} from './node-run-control';
import type { ClearActionCounts } from './ClearCanvasMenu';
import { CanvasGroupLayer } from './CanvasGroupLayer';
import { BatchOutputContext, batchOutputs } from './BatchOutputHandles';
import { useCanvasPageZoomLock } from './use-canvas-page-zoom-lock';
import {
  NodeResizeContext,
  NodeDeleteContext,
  NodeContentContext,
  NodePromptContext,
  type NodeContentHandlers,
  NodeResizeStartContext,
  NodeEnabledContext,
  NodeImageEditContext,
  NodeMidjourneyActionContext,
  NodeMediaDerivationContext,
  type NodeMidjourneyActionInput,
  AssetNode,
  NodeVideoRecreationContext,
  NodeLabelChangeContext,
  NodeRetryContext,
  NodeRecoverContext,
  NodeForceFailContext,
  NodeSelectionContext,
  CanvasSelectionModeContext,
  NodeQuickEditorIdContext,
  nodeTypes,
  type NodeEnabledHandler,
  type NodeMediaDerivationHandler,
  type NodeResizeHandler,
  type NodeVideoFrameHandler,
  type NodeAudioTrimHandler,
} from './AssetNode';
import { CanvasNodeToolbar } from './CanvasNodeToolbar';
import { useMobileWorkspace } from './MobileWorkspacePanel';
import {
  CanvasPerformanceContext,
  CanvasPortContext,
  createCanvasPortQueue,
  LARGE_CANVAS_NODE_COUNT,
} from './canvas-render-detail';
import {
  CanvasEdgeAppearanceProvider,
  canvasEdgeAppearanceDefaults,
  type CanvasEdgeAppearance,
  type CanvasEdgeEffect,
  type CanvasEdgeEffectMode,
  type CanvasEdgePathStyle,
} from './canvas-edge-appearance';
import {
  FlowingCanvasEdge,
  FlowingConnectionLine,
  getConnectionHandlePoint,
} from './FlowingCanvasEdge';
import { motionNodeTypes } from './canvas-motion-node';
import { createFanoutProjector } from './canvas-fanout';
import { CanvasEdgeLayerPrototype } from './canvas-edge-layer';
import { createInitialHandleProjector } from './canvas-initial-handles';
import {
  CanvasContextMenu,
  type CanvasContextMenuCloseReason,
  type CanvasContextMenuTarget,
} from './CanvasContextMenu';
import { VideoInputRolePicker, type VideoInputRolePickerTarget } from './VideoInputRolePicker';
import type { CanvasConnection } from '../canvas-connection-plan';
import {
  NodeQuickEditor,
  type InferenceStrength,
  type NodeQuickEditorProps,
} from './NodeQuickEditor';
import {
  createAlignmentGuideStore,
  createAlignmentSnapSession,
  type AlignmentGuideStore,
} from './canvas-alignment';
import {
  getCenteredCanvasNodePosition,
  getToolbarCanvasNodePosition,
  type CanvasViewportBounds,
} from './canvas-position';
import { getQuickEditorLayout, type QuickEditorPlacementState } from './quick-editor-layout';
import {
  createCanvasConnectionPreviewSession,
  getConnectionDropCreateGroups,
  needsVideoImageRoleChoice,
  resolveCanvasConnectionPreview,
  validateResolvedCanvasConnection,
  type ConnectedGenerateNodeRequest,
} from '../connection-utils';
import {
  ASSET_DRAG_TYPE,
  type CanvasBackground,
  type ModelEntry,
  type ModelSelection,
} from './contracts';

/** 缺省目录保持引用稳定，空画布拖动时不会使参数表单失去缓存。 */
const EMPTY_ASSETS: readonly Asset[] = [];
/** 隐藏连线时传递稳定的空数组，不销毁底层边数据或触发重分配。 */
const EMPTY_FLOW_EDGES: FlowEdge[] = [];
/** 大画布自动降级高开销 SVG 特效（meteor / breathe）为静态连线的阈值。 */
const LARGE_EDGE_ANIMATION_NODE_THRESHOLD = 60;
const LARGE_EDGE_ANIMATION_EDGE_THRESHOLD = 80;
/** 大项目仅挂载视口及预热边界内的节点与连线，数据与端口仍保留在真实画布中。 */
export const VIRTUAL_CANVAS_RENDER_NODE_THRESHOLD = 1_000;
/** 共用素材或多选会同时点亮大量长连线。按实际高亮的边数限制装饰，不限制连接。 */
const DENSE_HIGHLIGHT_THRESHOLD = 24;

type ConnectionStartSnapshot = OnConnectStartParams & {
  selectedSourceIds?: readonly string[];
  selectedSources?: readonly AssetFlowNode[];
};

/** 选区快照只随本次手势传递，避免松手或选择视频角色时丢失。 */
function withConnectionSources(
  connection: Connection,
  selectedSourceIds?: readonly string[],
): CanvasConnection {
  return selectedSourceIds ? { ...connection, selectedSourceIds } : connection;
}

const INTERACTIVE_TARGET_SELECTOR = [
  'textarea',
  'input',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  'a',
  'button',
  'audio',
  'video',
].join(',');

const CLICK_FOCUS_EXCLUDED_TARGET = [
  INTERACTIVE_TARGET_SELECTOR,
  '[role="button"], [role="link"], [role="slider"], [role="switch"]',
  'label, summary, .nodrag, .nopan, .nowheel',
  '.react-flow__handle, .react-flow__resize-control, .react-flow__edge, .react-flow__node-toolbar',
  '.flow-node-external-label, .artifact-preview-video-player',
].join(',');
const CLICK_FOCUS_MOVE_TOLERANCE = 4;

function getClickFocusNode(target: EventTarget) {
  if (!(target instanceof Element)) return null;
  const node = target.closest<HTMLElement>('.react-flow__node[data-id]');
  if (!node) return null;
  // React Flow 会给可拖动节点的外壳添加 nopan，只有外壳内部的控件才排除聚焦。
  const control = target.closest(CLICK_FOCUS_EXCLUDED_TARGET);
  return control && control !== node && node.contains(control) ? null : node;
}

function hasClickFocusModifier(
  event: Pick<ReactMouseEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
) {
  return event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
}

// Large persisted canvases must be able to fit below React Flow's default 0.5 zoom.
const FIT_VIEW_MIN_ZOOM = 0.25;

function isValidCanvasViewport({ x, y, zoom }: Viewport) {
  return (
    Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(zoom) && zoom >= FIT_VIEW_MIN_ZOOM
  );
}

/** 静态配置不随拖动重建，避免 React Flow 对每个新引用分别广播全图 store。 */
const FLOW_FIT_VIEW_OPTIONS = {
  padding: 0.16,
  maxZoom: AUTO_FOCUS_MAX_ZOOM,
  minZoom: FIT_VIEW_MIN_ZOOM,
};

/** 解析缩放目标节点：优先以当前选中可见节点为中心，否则以全部可见节点为中心。 */
function resolveZoomTargetNodes(allNodes: readonly AssetFlowNode[]): AssetFlowNode[] {
  const visibleNodes = allNodes.filter((node) => !node.hidden);
  const selectedVisible = visibleNodes.filter((node) => node.selected);
  return selectedVisible.length > 0 ? selectedVisible : visibleNodes;
}

/** 右下角实时显示当前画布缩放百分比，独立订阅视口变化避免触发整张画布重渲染。 */
const CanvasZoomBadge = memo(function CanvasZoomBadge({
  onResetZoom,
}: {
  onResetZoom: () => void;
}) {
  const { zoom } = useViewport();
  const percent = Math.round((Number.isFinite(zoom) ? zoom : 1) * 100);
  return (
    <button
      type="button"
      className="canvas-zoom-badge"
      aria-label={`当前画布缩放 ${percent}%，点击以节点为中心重置为 100%`}
      title="当前画布缩放倍数，点击以节点为中心重置为 100%"
      onClick={onResetZoom}
    >
      {percent}%
    </button>
  );
});
/** 新连线保留既有默认路径与静止外观。 */
const FLOW_DEFAULT_EDGE_OPTIONS = { type: 'default', animated: false };
/** 未完成连接的预览样式不依赖节点位置。 */
const FLOW_CONNECTION_LINE_STYLE = { stroke: 'var(--mc-accent)', strokeWidth: 2 };
/** 归属展示选项固定，不在位置帧中创建新对象。 */
const FLOW_PRO_OPTIONS = { hideAttribution: true };
/** 画布连线使用带路径形态与特效的默认边，几何与叠加层都由偏好驱动。 */
const canvasEdgeTypes = { default: FlowingCanvasEdge };

/** 读取菜单打开时当前选中的文字，供复制操作使用。 */
function readSelectedText(): string {
  if (typeof window === 'undefined') return '';
  const active = document.activeElement;
  if (
    (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) &&
    typeof active.selectionStart === 'number' &&
    typeof active.selectionEnd === 'number' &&
    active.selectionEnd > active.selectionStart
  ) {
    return active.value.slice(active.selectionStart, active.selectionEnd).trim();
  }
  return window.getSelection()?.toString().trim() ?? '';
}

/** 读取菜单命中元素最近的超链接地址。 */
function readContextLinkUrl(target: EventTarget | null): string | undefined {
  if (!(target instanceof Element)) return undefined;
  const anchor = target.closest<HTMLAnchorElement>('a[href]');
  const href = anchor?.href?.trim();
  return href && /^https?:\/\//i.test(href) ? href : undefined;
}

/** 输入面板的设计宽度，单位为画布像素；节点过窄时也按它保底，避免底部按钮放不下。 */
const QUICK_EDITOR_FALLBACK_WIDTH = 570;
/** 快速编辑器与可见画布边界之间的最小距离，单位为像素。 */
const QUICK_EDITOR_VIEWPORT_MARGIN = 8;
/** 编辑器内容尚未完成测量时的回退高度，单位为画布像素。 */
const QUICK_EDITOR_FALLBACK_HEIGHT = 400;

/** 快速编辑器相对于视口的测量结果。 */
type QuickEditorLayout = {
  /** 浮层左边缘的视口坐标，单位为像素。 */
  left: number;
  /** 浮层上边缘的视口坐标，单位为像素。 */
  top: number;
  /** 缩放前的浮层宽度，单位为画布像素。 */
  width: number;
  /** 缩放前的最大可用高度，单位为画布像素；超长编辑器内部滚动。 */
  maxHeight: number;
  /** 与 React Flow 视口一致的缩放比例，不改写节点持久化尺寸。 */
  scale: number;
  /** 浮层相对于选中节点的展开方向；快速编辑器只在节点上下展开。 */
  placement: 'below' | 'above';
  /** 是否已取得可用于显示的首个布局结果。 */
  ready: boolean;
};

/** 默认左键/中键平移；框选期间只保留中键，数组不随指针帧重建。 */
const FLOW_PAN_ON_DRAG = [0, 1];
const FLOW_SELECTION_PAN_ON_DRAG = [1];
/** 跨平台修饰键点击使用 React Flow 的增减选择语义。 */
const FLOW_MULTI_SELECTION_KEYS = ['Control', 'Meta', 'Shift'];
/** 空白连续点击复用常驻选择提示；结果消息另用自动 key 重新计时。 */
const REFERENCE_PICK_MESSAGE_KEY = 'node-reference-pick';
/** 添加模式入口立即展示的说明，告知用户如何结束当前选择。 */
const REFERENCE_PICK_NOTICE =
  '当前处于添加参考资料模式；连续点击画布中的图片、视频、音频或文字，按 Esc 或点击“完成添加”退出';
const VIDEO_UPSCALE_REFERENCE_PICK_NOTICE =
  '添加源视频：点击画布中的视频节点，按 Esc 或点击“完成添加”退出';

export type WorkflowCanvasProps = {
  /** 画布初次打开或切换项目加载中时显示居中 Loading 遮罩，避免空白画布。 */
  canvasLoading?: boolean;
  pendingUploads?: PendingCanvasUpload[];
  /** 当前项目用于创建独立 Skill 优化任务。 */
  projectId?: string;
  /** 当前画布的视口记忆键，省略时保持默认首次适配。 */
  viewportMemoryKey?: string;
  /** 由用户级目录提供的内置与自定义技能。 */
  promptSkills?: NodeQuickEditorProps['promptSkills'];
  /** 技能工作台可从画布工具栏或节点编辑器打开。 */
  onOpenSkillWorkbench?: () => void;
  /** 技能目录不可用的错误。 */
  skillLibraryError?: string;
  /** 首次目录读取中，不允许清空或替换已有选择。 */
  skillLibraryLoading?: boolean;
  nodes: AssetFlowNode[];
  edges: FlowEdge[];
  selectedNode: AssetFlowNode | null;
  /** 当前项目中可访问的资源，供所有节点的提及编辑器共用。 */
  assets?: readonly Asset[];
  models: ModelEntry[];
  /** 运行或内容保存中的节点身份，不影响其它节点的生成入口。 */
  busyNodeIds?: ReadonlySet<string>;
  /** 节点级停止状态使用稳定外部存储，单节点更新不广播整张画布。 */
  nodeRunControlStore?: NodeRunControlStore;
  /** 各节点最近一次运行记录，供节点“节点信息”展示运行诊断；缺省时不展示。 */
  runRecords?: Readonly<Record<string, RunRecord>>;
  background: CanvasBackground;
  onNodesChange: OnNodesChange<AssetFlowNode>;
  /** 批量结果首节点的展开状态，由 App 负责历史记录和持久化。 */
  onBatchExpandedChange?: (rootNodeId: string, expanded: boolean) => void;
  onEdgesChange: OnEdgesChange<FlowEdge>;
  onConnect: (connection: CanvasConnection) => void;
  onNodeDragStart: () => void;
  /** 拖拽中的节点，用于预高亮落点组。 */
  onNodeDrag?: (event: unknown, node: AssetFlowNode) => void;
  /** 松手后决定节点入组或解除归属。 */
  onNodeDragStop?: (event: unknown, node: AssetFlowNode) => void;
  onCanvasDrop: (
    files: File[],
    assetId: string | undefined,
    position: { x: number; y: number },
  ) => void;
  onNodeSelect: (node: AssetFlowNode) => void;
  /** 以实时可见选区的真实资源创建节点；不运行且保留来源选择。 */
  onAddSelectionGenerateNode?: (mediaType: MediaType, position: { x: number; y: number }) => void;
  onClearNodeSelection: () => void;
  onResizeNode: NodeResizeHandler;
  /** 行内编辑节点名称后的保存回调。 */
  onNodeLabelChange?: (nodeId: string, label: string) => void;
  onResizeStart?: (nodeId: string) => void;
  onNodeEnabledChange: NodeEnabledHandler;
  onRetryNode: (nodeId: string) => void | Promise<void>;
  /** 失败/超时后查询原上游任务，不重新创建生成请求。 */
  onRecoverNode?: (nodeId: string) => void | Promise<void>;
  /** 强行将卡住的活动任务标记为失败以解锁卡片，不取消上游任务或退款。 */
  onForceFailNode?: (nodeId: string) => void | Promise<void>;
  onPromptChange?: (value: string, nodeId?: string) => void;
  onPromptDocumentChange?: (
    document: PromptDocument,
    nodeId?: string,
    selection?: ResourceMentionSelection,
  ) => void;
  onVideoPromptAffixChange?: (side: 'prefix' | 'suffix', value: string, nodeId?: string) => void;
  /** 自动匹配命中画布节点后，原子关联来源节点连线并保存更新后的文档。 */
  onApplyAutoMatchReferences?: (
    document: PromptDocument,
    sourceNodeIds: readonly string[],
    nodeId: string,
  ) => void;
  /** 自动匹配遇到页外缺版本的画布来源节点时，按需读取并补齐其最新版本。 */
  onResolveCanvasAssetVersions?: (sourceNodeIds: readonly string[]) => Promise<readonly Asset[]>;
  /** 仅保存目标节点的连线资源别名，不修改源资源名称或提示词。 */
  onConnectedResourceRename?: (
    assetId: string,
    name: string,
    nodeId?: string,
    assetVersion?: number,
  ) => void;
  /** 向固定目标添加已有资源及来源连线；失败时抛出可展示错误，不改变当前图。 */
  onAddNodeReference?: (sourceId: string, targetId: string) => void | Promise<void>;
  /** 按当前项目在服务端分页搜索；未提供时兼容使用传入的完整目录。 */
  onSearchProjectResources?: ProjectResourceSearch;
  /** 保存资源条排列，包含资产冻结版本。 */
  onResourceReorder?: (
    resources: readonly { assetId: string; assetVersion?: number }[],
    nodeId?: string,
  ) => void;
  /** 上传后仅追加冻结版本的参考资料，不改写目标节点正文。 */
  onResourceAttach?: (asset: Asset, nodeId?: string) => void;
  /** 原子移除目标节点的资源连线及引用，保留文档文字和源节点。 */
  onResourceRemove?: (
    resource: { assetId: string; assetVersion?: number },
    document: PromptDocument,
    nodeId?: string,
  ) => void;
  /** 保存目标节点的技能选择，不触发生成。 */
  onPromptSkillChange?: (skillId: string | undefined, nodeId?: string) => void;
  /** 上传文件为项目资源，返回真实资源及版本；引用由独立资料回调保存。 */
  onUploadResource?: (file: File) => Promise<Asset>;
  onParametersChange?: (value: Record<string, unknown>, nodeId?: string) => void;
  /** 每次生成的独立结果数量，不进入供应商 parameters。 */
  onGenerationCountChange?: (value: number, nodeId?: string) => void;
  onCompletionActionChange?: (value: VideoCompletionAction, nodeId?: string) => void;
  onCompletionTargetNodeIdChange?: (value: string | undefined, nodeId?: string) => void;
  onVideoModeChange?: (value: VideoMode, nodeId?: string) => void;
  /** 保存单节点的素材编号语法覆盖；缺省表示继续按模型自动匹配。 */
  onVideoReferenceSyntaxChange?: (value: VideoReferenceSyntax | undefined, nodeId?: string) => void;
  onModelChange: (value: ModelSelection, nodeId?: string) => void;
  onInferenceStrengthChange: (value: InferenceStrength, nodeId?: string) => void;
  onRunNode: (node: AssetFlowNode, target?: NodeRunTarget) => void;
  /** 带入口标记的生成回调；缺省时保持旧的 onRunNode 参数契约。 */
  onRunNodeWithTrigger?: (node: AssetFlowNode, target?: NodeRunTarget, trigger?: string) => void;
  onStopNode?: NodeStopHandler;
  onDuplicateNode?: (nodeId: string) => void;
  /** App owns graph history and persistence, so deletion is handed back to it. */
  onDeleteNode?: (nodeId: string) => void;
  /** 删除当前多选中的画布节点（由 App 统一确认并处理关联素材）。 */
  onDeleteSelection?: () => void;
  /** 当前节点上传和文本编辑的持久化接口。 */
  nodeContentHandlers?: NodeContentHandlers;
  onAddGenerateNode: (mediaType: MediaType, position?: { x: number; y: number }) => void;
  /**
   * 图片节点“修改图片”：新建独立编辑节点并显式连上来源图。
   * @param sourceNodeId 被修改图片的来源节点 ID。
   */
  onEditImage?: (sourceNodeId: string) => void;
  /** 从当前回显视频截图并创建图片节点。 */
  onCaptureFrame?: NodeVideoFrameHandler;
  /** 从当前回显视频分离音频并创建来源节点。 */
  onExtractAudio?: NodeMediaDerivationHandler;
  /** 裁剪固定版本音频，保留来源节点。 */
  onTrimAudio?: NodeAudioTrimHandler;
  /** 从 Midjourney 当前固定版本拆分四张独立图片。 */
  onSplitImage?: NodeMediaDerivationHandler;
  /** 对 Midjourney 四宫格或拆图后的单图发起 U1-U4 / V1-V4。 */
  onMidjourneyAction?: (input: NodeMidjourneyActionInput) => Promise<void> | void;
  /** 创建视频复刻草稿，仅引用已存在的视频版本。 */
  onRecreateVideo?: (sourceNodeId?: string, position?: { x: number; y: number }) => void;
  /** 保存专属节点分析状态和人物绑定；同时由App重建引用提示词。 */
  onVideoRecreationChange?: (config: VideoRecreationConfig, nodeId: string) => void | Promise<void>;
  /** 从悬空连线创建生成节点并立刻连到拖线起点。 */
  onAddConnectedGenerateNode: (request: ConnectedGenerateNodeRequest) => void;
  /** 打开节点的只读「生成提示词」入口，展示真正发送的请求文本。 */
  onOpenRequestPrompt?: (nodeId: string) => void;
  onCanvasCenterChange: (position: { x: number; y: number }) => void;
  onRequestUpload: () => void;
  /** 清空画布并由 App 负责确认、历史记录与脏状态。 */
  onClearCanvas?: () => void;
  /** 只清理空节点并由 App 负责确认、历史记录与脏状态。 */
  onClearEmptyNodes?: () => void;
  /** 两个清空动作的候选数量。 */
  clearCounts?: ClearActionCounts;
  /** 画布布局区域；不进入运行 DAG。 */
  groups?: readonly CanvasGroup[];
  /** 当前选中的组。 */
  selectedGroupId?: string | null;
  /** 拖拽节点时预高亮的落点组。 */
  dropTargetGroupId?: string | null;
  onSelectGroup?: (groupId: string | undefined) => void;
  /** 按当前选区或视口中心创建组。 */
  onCreateGroup?: () => void;
  onRenameGroup?: (groupId: string, name: string) => void;
  /** 解散组：只移除区域，保留成员与连线。 */
  onDissolveGroup?: (groupId: string) => void;
  /** 删除组及其所有节点（可选同步清理关联素材）。 */
  onDeleteGroup?: (groupId: string) => void;
  onTranslateGroup?: (groupId: string, delta: { x: number; y: number }) => void;
  onResizeGroup?: (
    groupId: string,
    size: { width: number; height: number; position?: { x: number; y: number } },
  ) => void;
  /** 整理全部节点，由 App 原子更新布局与历史。 */
  onArrangeNodes?: () => void;
  /** 按指定方式排列当前多选节点，由 App 原子更新布局与历史。 */
  onArrangeSelection?: (direction: SelectionLayoutDirection) => void;
  /** 装载完成且至少有两个节点时允许整理。 */
  canArrangeNodes?: boolean;
  /** 整组移动或缩放前记录一次历史。 */
  onGroupInteractionStart?: (groupId: string, kind: 'move' | 'resize') => void;
  /** 松手或取消后恢复组成员的正常显示。 */
  onGroupInteractionEnd?: () => void;
  /** 撤销最近一次画布变更。 */
  onUndoCanvas?: () => void;
  /** 重做最近一次撤销的画布变更。 */
  onRedoCanvas?: () => void;
  /** 打开搜索/命令面板。 */
  onOpenSearch?: () => void;
  /** 当前界面主题。 */
  canvasTheme?: CanvasTheme;
  /** 从底部胶囊切换主题。 */
  onThemeChange?: (theme: CanvasTheme) => void;
  /** 从底部胶囊切换画布背景。 */
  onBackgroundChange?: (background: CanvasBackground) => void;
  /** 当前连接线路径形态。 */
  edgePathStyle?: CanvasEdgePathStyle;
  /** 从底部外观面板切换连接线路径形态。 */
  onEdgePathStyleChange?: (pathStyle: CanvasEdgePathStyle) => void;
  /** 当前连接线动态特效。 */
  edgeEffect?: CanvasEdgeEffect;
  /** 从底部外观面板切换连接线动态特效。 */
  onEdgeEffectChange?: (effect: CanvasEdgeEffect) => void;
  /** 连线特效触发模式；默认 `focus`（仅选中/聚焦节点时播放）。 */
  edgeEffectMode?: CanvasEdgeEffectMode;
  /** 切换连线特效触发模式。 */
  onEdgeEffectModeChange?: (mode: CanvasEdgeEffectMode) => void;
  /** 是否显示画布连接线；隐藏后仅跳过 SVG 渲染，不影响连接关系与运行。 */
  showEdges?: boolean;
  /** 切换画布连接线显示/隐藏。 */
  onShowEdgesChange?: (visible: boolean) => void;
  /** 底部工具栏清空按钮是否可用。 */
  canClearCanvas?: boolean;
  /** 底部工具栏撤销按钮是否可用。 */
  canUndo?: boolean;
  /** 底部工具栏重做按钮是否可用。 */
  canRedo?: boolean;
  /**
   * 画布外同步新增节点后的聚焦请求；`requestId` 变化时视口聚焦到这批节点。
   * App 负责按用户偏好决定是否下发，本组件只执行。
   */
  revealNodesRequest?: { nodeIds: readonly string[]; requestId: number } | null;
  /**
   * 本次实时完成的节点；画布判断它不在视口内时才回调 `onCompletedNodeOffscreen`。
   * `requestId` 变化触发一次判断。
   */
  focusOfferRequest?: { nodeId: string; label: string; requestId: number } | null;
  /** 完成节点不在视口内时通知 App 弹出聚焦提示；在视口内不回调。 */
  onCompletedNodeOffscreen?: (nodeId: string, label: string) => void;
  /** 空画布默认创建的图片节点一次性以最大化完整编辑器打开的请求。 */
  autoExpandNodeRequest?: { nodeId: string; token: number } | null;
  onOpenProjectHub: () => void;
};

export function WorkflowCanvas(props: WorkflowCanvasProps) {
  return <WorkflowCanvasSession key={props.viewportMemoryKey} {...props} />;
}

function WorkflowCanvasSession({
  canvasLoading = false,
  pendingUploads,
  projectId,
  viewportMemoryKey,
  promptSkills,
  onOpenSkillWorkbench,
  skillLibraryError,
  skillLibraryLoading,
  nodes,
  revealNodesRequest,
  focusOfferRequest,
  onCompletedNodeOffscreen,
  autoExpandNodeRequest,
  edges,
  selectedNode,
  assets = EMPTY_ASSETS,
  models,
  busyNodeIds,
  nodeRunControlStore,
  runRecords,
  background,
  onNodesChange,
  onBatchExpandedChange,
  onEdgesChange,
  onConnect,
  onNodeDragStart,
  onNodeDrag,
  onNodeDragStop,
  onCanvasDrop,
  onNodeSelect,
  onAddSelectionGenerateNode,
  onClearNodeSelection,
  onResizeNode,
  onNodeLabelChange,
  onResizeStart,
  onNodeEnabledChange,
  onRetryNode,
  onRecoverNode,
  onForceFailNode,
  onPromptChange,
  onPromptDocumentChange,
  onVideoPromptAffixChange,
  onApplyAutoMatchReferences,
  onResolveCanvasAssetVersions,
  onConnectedResourceRename,
  onAddNodeReference,
  onSearchProjectResources,
  onResourceReorder,
  onResourceAttach,
  onResourceRemove,
  onPromptSkillChange,
  onUploadResource,
  onParametersChange,
  onGenerationCountChange,
  onCompletionActionChange,
  onCompletionTargetNodeIdChange,
  onVideoModeChange,
  onVideoReferenceSyntaxChange,
  onModelChange,
  onInferenceStrengthChange,
  onRunNode,
  onRunNodeWithTrigger,
  onStopNode,
  onDuplicateNode,
  onDeleteNode,
  onDeleteSelection,
  nodeContentHandlers,
  onAddGenerateNode,
  onEditImage,
  onSplitImage,
  onCaptureFrame,
  onExtractAudio,
  onTrimAudio,
  onMidjourneyAction,
  onRecreateVideo,
  onVideoRecreationChange,
  onAddConnectedGenerateNode,
  onCanvasCenterChange,
  onOpenRequestPrompt,
  onRequestUpload,
  onClearCanvas,
  onClearEmptyNodes,
  clearCounts,
  groups = [],
  selectedGroupId,
  dropTargetGroupId,
  onSelectGroup,
  onCreateGroup,
  onRenameGroup,
  onDissolveGroup,
  onDeleteGroup,
  onTranslateGroup,
  onResizeGroup,
  onGroupInteractionStart,
  onGroupInteractionEnd,
  onArrangeNodes,
  onArrangeSelection,
  canArrangeNodes,
  onUndoCanvas,
  onRedoCanvas,
  onOpenSearch,
  canvasTheme,
  onThemeChange,
  onBackgroundChange,
  edgePathStyle = canvasEdgeAppearanceDefaults.pathStyle,
  onEdgePathStyleChange,
  edgeEffect = canvasEdgeAppearanceDefaults.effect,
  onEdgeEffectChange,
  edgeEffectMode = 'focus',
  onEdgeEffectModeChange,
  showEdges = true,
  onShowEdgesChange,
  canClearCanvas,
  canUndo,
  canRedo,
  onOpenProjectHub,
}: WorkflowCanvasProps) {
  const canvasEdgePrototype =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('canvasEdges') === 'canvas';
  const midjourneyActionValue = useMemo(
    () => (onMidjourneyAction ? { models, onAction: onMidjourneyAction } : null),
    [models, onMidjourneyAction],
  );
  const runNodeWithTrigger = useCallback(
    (node: AssetFlowNode, target?: NodeRunTarget, trigger?: string) => {
      if (onRunNodeWithTrigger) onRunNodeWithTrigger(node, target, trigger);
      else if (target === undefined) onRunNode(node);
      else onRunNode(node, target);
    },
    [onRunNode, onRunNodeWithTrigger],
  );
  useCanvasPageZoomLock();
  const {
    screenToFlowPosition,
    getNodesBounds,
    getZoom,
    setCenter,
    fitView: fitMeasuredNodes,
    setViewport,
    zoomIn,
    zoomOut,
    zoomTo,
  } = useReactFlow();
  const flowStore = useStoreApi();
  const portQueue = useMemo(
    () =>
      createCanvasPortQueue((updates) => {
        flowStore.getState().updateNodeInternals(updates, { triggerFitView: false });
      }),
    [flowStore],
  );
  useLayoutEffect(() => portQueue.cancel, [portQueue]);
  const isLargeCanvas = nodes.length >= LARGE_CANVAS_NODE_COUNT;
  const [renderNodeContentOnDemand, setRenderNodeContentOnDemand] = useState(isLargeCanvas);
  // 会话一旦启用按需渲染，删减节点时仍保留，避免同时挂载其他节点的预览。
  if (isLargeCanvas && !renderNodeContentOnDemand) {
    setRenderNodeContentOnDemand(true);
  }
  const [initialViewport] = useState(() => {
    const saved =
      viewportMemoryKey === undefined ? undefined : readCanvasViewport(viewportMemoryKey);
    return saved && isValidCanvasViewport(saved) ? saved : undefined;
  });
  const latestViewport = useRef(initialViewport);
  const syncCompactZoomLabels = useCallback((zoom: number) => {
    const area = canvasAreaRef.current;
    if (!area || !Number.isFinite(zoom) || zoom <= 0) return;
    area.toggleAttribute('data-zoom-compact-labels', zoom < 0.5);
  }, []);
  useLayoutEffect(() => {
    syncCompactZoomLabels(flowStore.getState().transform[2]);
    return flowStore.subscribe((state, previous) => {
      if (state.transform[2] !== previous.transform[2]) {
        syncCompactZoomLabels(state.transform[2]);
      }
    });
  }, [flowStore, syncCompactZoomLabels]);
  const persistViewport = useCallback(() => {
    if (viewportMemoryKey !== undefined && latestViewport.current) {
      writeCanvasViewport(viewportMemoryKey, latestViewport.current);
    }
  }, [viewportMemoryKey]);
  useLayoutEffect(() => {
    if (viewportMemoryKey === undefined) return;
    // 在 React Flow 清理 store 前保存最后有效快照。逐帧只记录，不写存储。
    const unsubscribe = flowStore.subscribe((state, previous) => {
      if (
        !state.panZoom ||
        state.fitViewQueued ||
        (state.transform === previous.transform &&
          state.panZoom === previous.panZoom &&
          state.fitViewQueued === previous.fitViewQueued)
      )
        return;
      const [x, y, zoom] = state.transform;
      const viewport = { x, y, zoom };
      if (isValidCanvasViewport(viewport)) latestViewport.current = viewport;
    });
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') persistViewport();
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', persistViewport);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', persistViewport);
      persistViewport();
    };
  }, [flowStore, persistViewport, viewportMemoryKey]);
  const [recreationDialogNodeId, setRecreationDialogNodeId] = useState<string | null>(null);
  const selectedNodeIdRef = useRef<string | null>(selectedNode?.id ?? null);
  selectedNodeIdRef.current = selectedNode?.id ?? null;
  /** 发生节点拖动后关闭提示词输入框，松手不再自动弹出，直到用户再次点击节点聚焦时才重新打开。 */
  const [editorClosedByDrag, setEditorClosedByDrag] = useState(false);
  /** 节点指针按下时先延迟编辑器挂载，拖动只会进入一次全画布更新。 */
  const nodePointerGesture = useRef<
    { nodeId: string; dragged: boolean; modifier: boolean } | undefined
  >(undefined);
  /** 菜单选中节点时不弹出下方提示词输入面板，直到用户再点击节点才恢复。 */
  const suppressQuickEditorOnSelectRef = useRef<string | null>(null);
  /** 抑制拖拽松手瞬间可能紧随其后的尾随 click，避免把刚关闭的提示词框再次弹开。 */
  const suppressNextNodeClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const previousSelectedIdRef = useRef<string | null>(selectedNode?.id ?? null);
  /** 拖动节点命中左侧 x / 底部 y 对齐时使用的外部存储，避免拖动帧触发整张画布重渲染。 */
  const alignmentGuideStore = useMemo(() => createAlignmentGuideStore(), []);
  const alignmentSnapSession = useMemo(() => createAlignmentSnapSession(), []);
  /** 复刻节点先聚焦并允许拖动，连续第二次点击同一节点才打开编辑窗口。 */
  const focusedRecreationNodeRef = useRef<string | null>(null);
  const canvasAreaRef = useRef<HTMLElement>(null);
  const selectionToolbarRef = useRef<HTMLDivElement>(null);
  /** 画布相对 React Flow 容器的屏幕边界，移动帧只读缓存，单位为 CSS 像素。 */
  const canvasBoundsRef = useRef<CanvasViewportBounds | null>(null);
  /** 视口动画期间只切换装饰层，不广播 React 状态或改变节点几何。 */
  const viewportMoving = useRef(false);
  const clickFocusPress = useRef<{
    node: HTMLElement;
    pointerId: number;
    x: number;
    y: number;
    released: boolean;
  } | null>(null);
  const connectionStartRef = useRef<ConnectionStartSnapshot | null>(null);
  const connectionPreviewRef = useRef<ReturnType<
    typeof createCanvasConnectionPreviewSession
  > | null>(null);
  /** 吞掉拖线松手后紧随而来的 pane click，避免菜单刚弹出就被关掉。 */
  const suppressPaneClickRef = useRef(false);
  const [contextMenu, setContextMenu] = useState<CanvasContextMenuTarget | null>(null);
  /** 添加模式锁定目标，点击来源时不切换当前编辑器。 */
  const [referenceTargetId, setReferenceTargetId] = useState<string | null>(null);
  const [referencePickMessage, setReferencePickMessage] = useState<string | null>(null);
  const [referenceMessageApi, referenceMessageHolder] = message.useMessage({ maxCount: 1 });
  const referenceTargetRef = useRef<string | null>(null);
  referenceTargetRef.current = referenceTargetId;
  const referenceAddSessionRef = useRef(0);
  /** 异步补齐来源版本期间按点击顺序排队，同来源去重，避免连续点击第二个素材被静默丢弃。 */
  const referenceAddInFlightSourceRef = useRef<string | null>(null);
  const referenceAddQueueRef = useRef<Array<{ sourceId: string; targetId: string }>>([]);
  /** 结束模式并移除待选择提示；不改变当前节点、已添加引用或画布位置。 */
  const exitReferencePick = useCallback(() => {
    referenceAddSessionRef.current += 1;
    referenceAddInFlightSourceRef.current = null;
    referenceAddQueueRef.current = [];
    setReferenceTargetId(null);
    setReferencePickMessage(null);
    referenceMessageApi.destroy();
  }, [referenceMessageApi]);
  useEffect(
    () => () => {
      referenceAddSessionRef.current += 1;
      referenceAddInFlightSourceRef.current = null;
      referenceAddQueueRef.current = [];
      referenceMessageApi.destroy();
    },
    [referenceMessageApi],
  );
  useEffect(() => {
    if (
      referenceTargetId &&
      (selectedNode?.id !== referenceTargetId ||
        !nodes.some((node) => node.id === referenceTargetId))
    ) {
      exitReferencePick();
    }
  }, [nodes, selectedNode?.id, referenceTargetId, exitReferencePick]);
  useEffect(() => {
    if (!referenceTargetId) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      exitReferencePick();
    };
    window.addEventListener('keydown', cancel);
    return () => window.removeEventListener('keydown', cancel);
  }, [referenceTargetId, exitReferencePick]);
  /** 在节点内控件之前消费资源点击，避免预览、删除或选择改变目标。 */
  const handleReferenceClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      if (!referenceTargetId || !onAddNodeReference || !(event.target instanceof Element)) return;
      const element = event.target.closest('.react-flow__node[data-id]');
      const sourceId = element?.getAttribute('data-id');
      if (!sourceId) return;
      event.preventDefault();
      event.stopPropagation();
      const succeed = () => {
        setReferencePickMessage(null);
        void referenceMessageApi.success({
          content: '已添加参考资料',
        });
      };
      const fail = (error: unknown) => {
        const errorMessage = error instanceof Error ? error.message : '添加资源失败，请重试';
        setReferencePickMessage(errorMessage);
        void referenceMessageApi.error({ content: errorMessage });
      };
      const runAdd = (currentSourceId: string, targetId: string, session: number) => {
        const drainNext = () => {
          if (referenceAddSessionRef.current !== session) return;
          referenceAddInFlightSourceRef.current = null;
          const next = referenceAddQueueRef.current.shift();
          if (next && next.targetId === referenceTargetRef.current) {
            runAdd(next.sourceId, next.targetId, session);
          }
        };
        try {
          const adding = onAddNodeReference(currentSourceId, targetId);
          // 同步回调保持原有即时结果；返回 thenable 时等补齐版本后再提示并消费队列下一项。
          if (adding && typeof (adding as PromiseLike<void>).then === 'function') {
            referenceAddInFlightSourceRef.current = currentSourceId;
            setReferencePickMessage('正在添加参考资料…');
            void (adding as Promise<void>).then(
              () => {
                if (referenceAddSessionRef.current !== session) return;
                succeed();
                drainNext();
              },
              (error: unknown) => {
                if (referenceAddSessionRef.current !== session) return;
                fail(error);
                drainNext();
              },
            );
            return;
          }
          succeed();
          drainNext();
        } catch (error) {
          fail(error);
          drainNext();
        }
      };
      if (referenceAddInFlightSourceRef.current !== null) {
        if (
          referenceAddInFlightSourceRef.current === sourceId ||
          referenceAddQueueRef.current.some(
            (item) => item.sourceId === sourceId && item.targetId === referenceTargetId,
          )
        ) {
          return;
        }
        referenceAddQueueRef.current.push({ sourceId, targetId: referenceTargetId });
        return;
      }
      runAdd(sourceId, referenceTargetId, referenceAddSessionRef.current);
    },
    [onAddNodeReference, referenceTargetId, referenceMessageApi],
  );
  /** 单次 Tab 锁存一次框选，松鼠标或取消后恢复默认平移。 */
  const [tabSelectionActive, setTabSelectionActive] = useState(false);
  const tabSelectionActiveRef = useRef(false);
  /** 拖动开始后锁定框选至松开鼠标。单独按住 Ctrl/Meta 不隐藏编辑器，也不拦截节点点击。 */
  const [modifierSelectionDragging, setModifierSelectionDragging] = useState(false);
  const [modifierHeld, setModifierHeld] = useState(false);
  const mobile = useMobileWorkspace();
  const isDragSelectionActive = modifierSelectionDragging || tabSelectionActive;
  const selectionOnDrag = isDragSelectionActive || modifierHeld;
  // React Flow 的鼠标按键数组不限制触摸平移，手机框选需显式关闭它。
  const panOnDrag = !selectionOnDrag
    ? FLOW_PAN_ON_DRAG
    : mobile
      ? false
      : FLOW_SELECTION_PAN_ON_DRAG;
  /** 手势进行时再次按 Tab 不截断指针；取消时不弹创建菜单。 */
  const selectionGesture = useRef<{
    target: HTMLElement;
    pointerId: number;
    viaTab: boolean;
  } | null>(null);
  const pointerInsideCanvas = useRef(false);
  /** 框选经过单个节点时不反复挂载编辑器，原有草稿只隐藏、不卸载。 */
  const editorBeforeSelection = useRef(selectedNode);
  useLayoutEffect(() => {
    if (!isDragSelectionActive) editorBeforeSelection.current = selectedNode;
  }, [selectedNode, isDragSelectionActive]);

  /** 取消库内的指针捕获与自动平移，然后恢复普通画布操作。 */
  const cancelSelectionGesture = useCallback(() => {
    const gesture = selectionGesture.current;
    selectionGesture.current = null;
    tabSelectionActiveRef.current = false;
    setTabSelectionActive(false);
    setModifierSelectionDragging(false);
    setModifierHeld(false);
    if (gesture) {
      // 先让 React Flow 清理自己的自动平移 RAF，单独清 store 会遗留循环。
      gesture.target.dispatchEvent(
        new PointerEvent('pointercancel', { bubbles: true, pointerId: gesture.pointerId }),
      );
      if (gesture.target.hasPointerCapture?.(gesture.pointerId))
        gesture.target.releasePointerCapture(gesture.pointerId);
    }
    flowStore.setState({ userSelectionActive: false, userSelectionRect: null });
  }, [flowStore]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (referenceTargetRef.current) return;
      if (event.key === 'Escape') {
        if (selectionOnDrag || selectionGesture.current) cancelSelectionGesture();
        return;
      }
      if (event.key === 'Control' || event.key === 'Meta') {
        // React Flow 会为增减选择先 preventDefault；这里仍须同步空白处框选。
        const target = event.target instanceof Element ? event.target : document.activeElement;
        if (
          !event.repeat &&
          !event.isComposing &&
          !target?.closest(
            'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]',
          )
        ) {
          setModifierHeld(true);
        }
        return;
      }
      if (
        event.key !== 'Tab' ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.defaultPrevented
      )
        return;
      const canvas = canvasAreaRef.current;
      const target = event.target instanceof Element ? event.target : document.activeElement;
      // 表单、菜单和弹窗保留原生 Tab 导航；只有当前画布接管无修饰键的 Tab。
      if (
        !canvas ||
        target?.closest(
          INTERACTIVE_TARGET_SELECTOR + ',[role="menu"],[role="dialog"],[role="listbox"]',
        ) ||
        (!canvas.contains(target) && !(target === document.body && pointerInsideCanvas.current))
      )
        return;
      event.preventDefault();
      if (event.repeat || selectionGesture.current) return;
      tabSelectionActiveRef.current = !tabSelectionActiveRef.current;
      setTabSelectionActive(tabSelectionActiveRef.current);
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Control' || event.key === 'Meta')
        setModifierHeld(event.ctrlKey || event.metaKey);
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', cancelSelectionGesture);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', cancelSelectionGesture);
    };
  }, [cancelSelectionGesture, selectionOnDrag]);

  /** 按下时锁定本次手势，只有库实际完成非空框选才按入口决定是否弹出菜单。 */
  const handleSelectionPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const target = event.target as HTMLElement;
      if (target.classList.contains('react-flow__pane') && event.button === 0)
        canvasAreaRef.current?.focus({ preventScroll: true });
      const viaTab = tabSelectionActiveRef.current;
      if (!selectionOnDrag || event.button !== 0 || event.isPrimary === false) return;
      if (!target.classList.contains('react-flow__pane')) return;
      // 按下后锁定到松鼠标，提前松开 Ctrl 也不会在半途切成平移。
      if (!viaTab) setModifierSelectionDragging(true);
      selectionGesture.current = { target, pointerId: event.pointerId, viaTab };
      setContextMenu(null);
    },
    [selectionOnDrag],
  );
  /** 空框或点击也消费本次框选；修饰键仍按住时可以继续框选。 */
  const handleSelectionPointerUp = useCallback(() => {
    if (!selectionGesture.current) return;
    selectionGesture.current = null;
    setModifierSelectionDragging(false);
    tabSelectionActiveRef.current = false;
    setTabSelectionActive(false);
  }, []);
  /** 使用鼠标松开时已提交的 store 选区，避免闭包停留在上一指针帧。 */
  const handleSelectionEnd = useCallback(
    (event: ReactMouseEvent) => {
      const gesture = selectionGesture.current;
      if (!gesture) return;
      handleSelectionPointerUp();
      if (!gesture.viaTab) return;
      const selected = flowStore.getState().nodes.filter((node) => node.selected && !node.hidden);
      if (selected.length === 0 || !onAddSelectionGenerateNode) return;
      setContextMenu({
        kind: 'selection',
        count: selected.length,
        clientPosition: { x: event.clientX, y: event.clientY },
        flowPosition: screenToFlowPosition({ x: event.clientX, y: event.clientY }),
        returnFocusTo: canvasAreaRef.current,
      });
    },
    [flowStore, handleSelectionPointerUp, onAddSelectionGenerateNode, screenToFlowPosition],
  );
  const [videoImageRolePicker, setVideoImageRolePicker] = useState<
    (VideoInputRolePickerTarget & { selectedSourceIds?: readonly string[] }) | null
  >(null);
  /** 只按拖动成员缓存，避免每一帧都重建隐藏边对象并触发节点的连线订阅。 */
  const draggingNodeIdsKey = JSON.stringify(
    nodes.filter((node) => node.dragging).map((node) => node.id),
  );
  const retentionAssets = useMemo(
    () => new Map(assets.map((asset) => [asset.id, asset])),
    [assets],
  );
  /** 纯位移保留内容快照，参数表单和衍生展示边共用。 */
  const previousContentNodes = useRef<readonly AssetFlowNode[]>([]);
  const contentNodes = reuseNodeContentSnapshot(previousContentNodes.current, nodes);
  useLayoutEffect(() => {
    previousContentNodes.current = contentNodes;
  }, [contentNodes]);
  const displayEdgesWithLineage = useMemo(
    () => buildDerivedLineageEdges(contentNodes, edges, runRecords),
    [contentNodes, edges, runRecords],
  );
  const draggingIds = useMemo(
    () => JSON.parse(draggingNodeIdsKey) as string[],
    [draggingNodeIdsKey],
  );
  /** 拖动和批量折叠都只投影显示状态，不修改真实节点与连线。 */
  const projectBatches = useMemo(() => createGenerationBatchProjector(), []);
  const batchProjection = useMemo(
    () => projectBatches(nodes, displayEdgesWithLineage, contentNodes),
    [nodes, displayEdgesWithLineage, contentNodes, projectBatches],
  );
  const virtualHandles =
    canvasEdgePrototype && nodes.length >= VIRTUAL_CANVAS_RENDER_NODE_THRESHOLD;
  const projectInitialHandles = useMemo(() => createInitialHandleProjector(), []);
  const flowNodes = useMemo(
    () => (virtualHandles ? projectInitialHandles(batchProjection.nodes) : batchProjection.nodes),
    [batchProjection.nodes, projectInitialHandles, virtualHandles],
  );
  const batchFanout =
    virtualHandles &&
    showEdges &&
    !selectionOnDrag &&
    !referenceTargetId &&
    edgePathStyle === 'bezier' &&
    (edgeEffect !== 'marching' || edgeEffectMode === 'off');
  const splitCanvasFanout = useMemo(() => createFanoutProjector(), []);
  const fanout = useMemo(
    () => (batchFanout ? splitCanvasFanout(flowNodes, batchProjection.edges) : undefined),
    [batchFanout, flowNodes, batchProjection.edges, splitCanvasFanout],
  );
  const nativeEdges = fanout?.native ?? batchProjection.edges;
  const dragDisplayEdges = useMemo(
    () => (batchFanout ? nativeEdges : projectDraggingEdges(nativeEdges, draggingIds)),
    [nativeEdges, draggingIds, batchFanout],
  );
  const hiddenBatchNodeIds = useMemo(() => {
    const hiddenIds = new Set<string>();
    for (const [nodeId, view] of batchProjection.views) {
      if (view.hidden) hiddenIds.add(nodeId);
    }
    return hiddenIds;
  }, [batchProjection.views]);
  /** 选区签名在拖动或其他节点更新时保持稳定，避免向所有边广播无关变化。 */
  const selectedNodeIdsSignature = JSON.stringify(
    batchProjection.nodes.filter((node) => node.selected && !node.hidden).map((node) => node.id),
  );
  /** 选中节点的集合只用于边的视觉强调，不写回持久化边数据。 */
  const selectedNodeIds = useMemo(
    () => new Set(JSON.parse(selectedNodeIdsSignature) as string[]),
    [selectedNodeIdsSignature],
  );
  /** 事件读取最近提交的节点和回调，位置变化不向所有节点广播选择上下文。 */
  const nodeActionsRef = useRef({
    nodes,
    edges,
    groups,
    onNodeSelect,
    onDeleteNode,
    onOpenRequestPrompt,
    onNodesChange,
    onConnect,
    batchViews: batchProjection.views,
    hiddenBatchNodeIds,
  });
  useLayoutEffect(() => {
    nodeActionsRef.current = {
      nodes,
      edges,
      groups,
      onNodeSelect,
      onDeleteNode,
      onOpenRequestPrompt,
      onNodesChange,
      onConnect,
      batchViews: batchProjection.views,
      hiddenBatchNodeIds,
    };
  }, [
    nodes,
    edges,
    groups,
    onNodeSelect,
    onDeleteNode,
    onOpenRequestPrompt,
    onNodesChange,
    onConnect,
    batchProjection.views,
    hiddenBatchNodeIds,
  ]);
  const batchContext = useMemo(
    () => ({ views: batchProjection.views, onExpandedChange: onBatchExpandedChange }),
    [batchProjection.views, onBatchExpandedChange],
  );
  const isNodeDragging = draggingNodeIdsKey !== '[]';
  useLayoutEffect(() => {
    const nextSelectedId = selectedNode?.id ?? null;
    const prevSelectedId = previousSelectedIdRef.current;
    previousSelectedIdRef.current = nextSelectedId;
    if (isNodeDragging) {
      setEditorClosedByDrag(true);
    } else if (nextSelectedId !== prevSelectedId) {
      if (nodePointerGesture.current) {
        setEditorClosedByDrag(true);
      } else if (
        suppressQuickEditorOnSelectRef.current &&
        suppressQuickEditorOnSelectRef.current === nextSelectedId
      ) {
        suppressQuickEditorOnSelectRef.current = null;
        setEditorClosedByDrag(true);
      } else {
        suppressQuickEditorOnSelectRef.current = null;
        setEditorClosedByDrag(false);
      }
    }
  }, [isNodeDragging, selectedNode?.id]);
  useEffect(
    () => () => {
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
    },
    [],
  );
  /** 收起后的后方卡牌以及拖拽关闭期间不显示输入编辑器；需再次点击节点聚焦才打开。 */
  const editorCandidate = isDragSelectionActive ? editorBeforeSelection.current : selectedNode;
  const quickEditorNode =
    !isNodeDragging &&
    !editorClosedByDrag &&
    editorCandidate &&
    !batchProjection.views.get(editorCandidate.id)?.hidden
      ? editorCandidate
      : null;
  const selectedResourceNodes = batchProjection.nodes.filter(
    (node) => node.selected && !node.hidden,
  );
  const suppressNodeInteractions =
    Boolean(referenceTargetId) ||
    isDragSelectionActive ||
    selectedResourceNodes.length > 1 ||
    contextMenu?.kind === 'selection';
  /** 菜单打开后仍读取实时节点，避免恢复/SSE 更新被打开时的快照遮住。 */
  const currentContextMenu =
    contextMenu?.kind === 'node'
      ? {
          ...contextMenu,
          node: nodes.find((node) => node.id === contextMenu.node.id) ?? contextMenu.node,
        }
      : contextMenu?.kind === 'selection'
        ? { ...contextMenu, count: selectedResourceNodes.length }
        : contextMenu;
  /** 所有节点入口共用本地锁及服务端活动状态。 */
  const isNodeBusy = (node: AssetFlowNode) =>
    Boolean(busyNodeIds?.has(node.id)) || isActiveRunStatus(node.data.runStatus);
  /** React Flow 只接收显示坐标；历史记录和保存始终接收真实坐标，同时处理拖动左边缘对齐吸附。 */
  const deferredMeasurements = useRef(
    new Map<
      string,
      Extract<Parameters<OnNodesChange<AssetFlowNode>>[0][number], { type: 'dimensions' }>
    >(),
  );
  const handleNodesChange = useCallback<OnNodesChange<AssetFlowNode>>(
    (changes) => {
      const current = nodeActionsRef.current;
      // 仅合并库已写入内部几何的初测通知，调整尺寸和编辑仍同步提交。
      if (
        virtualHandles &&
        viewportMoving.current &&
        changes.length &&
        changes.every(
          (change) => change.type === 'dimensions' && !change.resizing && !change.setAttributes,
        )
      ) {
        for (const change of changes)
          if (change.type === 'dimensions') deferredMeasurements.current.set(change.id, change);
        return;
      }
      const reconciled = reconcileGenerationBatchChanges(
        changes,
        current.nodes,
        current.batchViews,
      );
      const snapped = alignmentSnapSession.apply(reconciled, current.nodes, {
        zoom: flowStore.getState().transform[2],
        hiddenNodeIds: current.hiddenBatchNodeIds,
        trustUnchangedTargets:
          changes.length > 0 &&
          changes.every((change) => change.type === 'position' && change.dragging === true),
      });
      if (snapped.guides !== undefined) {
        alignmentGuideStore.set(snapped.guides);
      }
      current.onNodesChange(snapped.changes);
    },
    [flowStore, alignmentGuideStore, alignmentSnapSession, virtualHandles],
  );
  const handleEdgesChange = useCallback<OnEdgesChange<FlowEdge>>(
    (changes) => {
      const filtered = changes.filter(
        (change) =>
          !(
            'id' in change &&
            typeof change.id === 'string' &&
            change.id.startsWith(DERIVED_LINEAGE_EDGE_PREFIX)
          ),
      );
      if (filtered.length > 0) onEdgesChange(filtered);
    },
    [onEdgesChange],
  );
  const outputs = useMemo(
    () =>
      referenceTargetId || isDragSelectionActive || (!groups.length && selectedNodeIds.size < 2)
        ? null
        : batchOutputs(batchProjection.nodes, groups),
    [referenceTargetId, isDragSelectionActive, groups, selectedNodeIds, batchProjection.nodes],
  );
  /** 显式分组端口仅连接该组。节点自己的端口仍按多选优先、否则整组的规则起拖。 */
  const handleConnectStart = useCallback<OnConnectStart>((event, params) => {
    clickFocusPress.current = null;
    connectionStartRef.current = params;
    connectionPreviewRef.current = createCanvasConnectionPreviewSession();
    const { nodeId } = params;
    if (params.handleType !== 'source' || !nodeId) return;
    const { nodes, batchViews, groups } = nodeActionsRef.current;
    const visible = nodes.filter(
      (node) => !node.hidden && node.connectable !== false && !batchViews.get(node.id)?.hidden,
    );
    const output =
      event?.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-batch-output]')
        : null;
    // 归还快捷键焦点，否则拖完后 Ctrl+Z 会被当作按钮内的键盘操作。
    if (output) canvasAreaRef.current?.focus({ preventScroll: true });
    const outputGroup = output?.dataset.outputGroup;
    let selectedSources = visible.filter((node) => node.selected);
    if (
      outputGroup ||
      selectedSources.length < 2 ||
      !selectedSources.some((node) => node.id === nodeId)
    ) {
      const group = groups.find((candidate) => candidate.nodeIds.includes(nodeId));
      if (outputGroup && group?.id !== outputGroup) return;
      if (!group) return;
      const members = new Set(group.nodeIds);
      selectedSources = visible.filter((node) => members.has(node.id));
    }
    if (selectedSources.length < 2 || !selectedSources.some((node) => node.id === nodeId)) return;
    connectionStartRef.current = {
      ...params,
      selectedSourceIds: selectedSources.map((node) => node.id),
      selectedSources,
    };
  }, []);
  const handleClickConnectEnd = useCallback(() => {
    connectionStartRef.current = null;
    connectionPreviewRef.current = null;
  }, []);
  /** React Flow 排除平移拖动后才回调；添加模式提示选择去留，普通点击清除节点选择。 */
  const handlePaneClick = useCallback(() => {
    if (referenceTargetRef.current) {
      void referenceMessageApi.info({
        key: REFERENCE_PICK_MESSAGE_KEY,
        duration: 0,
        content: (
          <div className="node-reference-pick-message">
            <span>当前处于添加参考资料模式</span>
            <div className="node-reference-pick-message-actions">
              <AntdButton
                size="small"
                type="primary"
                autoInsertSpace={false}
                onClick={() => referenceMessageApi.destroy(REFERENCE_PICK_MESSAGE_KEY)}
              >
                继续添加资料
              </AntdButton>
              <AntdButton size="small" autoInsertSpace={false} onClick={exitReferencePick}>
                退出模式
              </AntdButton>
            </div>
          </div>
        ),
      });
      return;
    }
    if (suppressPaneClickRef.current) {
      suppressPaneClickRef.current = false;
      return;
    }
    focusedRecreationNodeRef.current = null;
    setContextMenu(null);
    onClearNodeSelection();
  }, [onClearNodeSelection, referenceMessageApi, exitReferencePick]);
  const handleNodeDragStart = useCallback(() => {
    if (nodePointerGesture.current) nodePointerGesture.current.dragged = true;
    focusedRecreationNodeRef.current = null;
    setEditorClosedByDrag(true);
    suppressNextNodeClickRef.current = true;
    clickFocusPress.current = null;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    alignmentSnapSession.reset();
    alignmentGuideStore.set(null);
    // 拖动开始首帧同步挂上样式类，不等 React 重渲染即可冻结连线与加载动画。
    canvasAreaRef.current?.classList.add('is-node-dragging');
    onNodeDragStart();
  }, [alignmentGuideStore, alignmentSnapSession, onNodeDragStart]);
  const handleNodeDragStop = useCallback(
    (event: unknown, node: AssetFlowNode) => {
      alignmentSnapSession.reset();
      alignmentGuideStore.set(null);
      canvasAreaRef.current?.classList.remove('is-node-dragging');
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressNextNodeClickRef.current = false;
        suppressClickTimerRef.current = null;
      }, 0);
      onNodeDragStop?.(event, node);
    },
    [alignmentGuideStore, alignmentSnapSession, onNodeDragStop],
  );
  /** 资源拖入画布保持复制语义，不随节点位置重新绑定。 */
  const handleDragOver = useCallback((event: DragEvent) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, []);
  // 用拖动投影之前的边计数，避免按下和松手时反复挂载高开销特效。
  const denseHighlight = useMemo(() => {
    if (displayEdgesWithLineage.length < DENSE_HIGHLIGHT_THRESHOLD) return false;
    let count = 0;
    for (const edge of displayEdgesWithLineage) {
      if (edge.hidden || hiddenBatchNodeIds.has(edge.source) || hiddenBatchNodeIds.has(edge.target))
        continue;
      if (edge.selected || selectedNodeIds.has(edge.source) || selectedNodeIds.has(edge.target)) {
        if (++count >= DENSE_HIGHLIGHT_THRESHOLD) return true;
      }
    }
    return false;
  }, [displayEdgesWithLineage, hiddenBatchNodeIds, selectedNodeIds]);
  const effectiveEdgeEffect: CanvasEdgeEffect =
    denseHighlight ||
    (edgeEffectMode === 'always' &&
      (nodes.length >= LARGE_EDGE_ANIMATION_NODE_THRESHOLD ||
        edges.length >= LARGE_EDGE_ANIMATION_EDGE_THRESHOLD) &&
      (edgeEffect === 'meteor' || edgeEffect === 'breathe'))
      ? 'none'
      : edgeEffect;
  /** 连接线外观；路径形态、特效与触发时机互相独立。 */
  const edgeAppearance = useMemo<CanvasEdgeAppearance>(
    () => ({ pathStyle: edgePathStyle, effect: effectiveEdgeEffect, effectMode: edgeEffectMode }),
    [edgePathStyle, effectiveEdgeEffect, edgeEffectMode],
  );
  /** 隐藏卡牌与禁用连接的节点不接受预览或松手投放。 */
  const canConnectFlowNodes = useCallback((connection: Connection) => {
    const { nodes, batchViews } = nodeActionsRef.current;
    return [connection.source, connection.target].every((id) => {
      const node = nodes.find((candidate) => candidate.id === id);
      return node && !node.hidden && node.connectable !== false && !batchViews.get(id)?.hidden;
    });
  }, []);
  /** 预览与松手都使用完整图校验，不把循环或重复输入显示为可吸附目标。 */
  const resolveFlowConnection = useCallback(
    (connection: Connection) => {
      if (!canConnectFlowNodes(connection)) return undefined;
      const { nodes, edges } = nodeActionsRef.current;
      const validation = validateResolvedCanvasConnection(connection, nodes, edges);
      return validation.ok ? validation.connection : undefined;
    },
    [canConnectFlowNodes],
  );
  /** 鼠标移动和库的预览校验共用手势缓存。 */
  const resolvePreviewConnection = useCallback((connection: Connection) => {
    const { nodes, edges, hiddenBatchNodeIds } = nodeActionsRef.current;
    return (connectionPreviewRef.current ?? resolveCanvasConnectionPreview)(
      connection,
      nodes,
      edges,
      hiddenBatchNodeIds,
    );
  }, []);
  const resolveFinalPreviewConnection = useCallback((connection: Connection) => {
    const { nodes, edges, hiddenBatchNodeIds } = nodeActionsRef.current;
    return resolveCanvasConnectionPreview(connection, nodes, edges, hiddenBatchNodeIds);
  }, []);
  /** 接受库传入的 Edge 或 Connection，保持缺省 handle 的主体投放语义。 */
  const isValidFlowConnection = useCallback<IsValidConnection>(
    (connection) => {
      const normalized: Connection = {
        source: connection.source,
        sourceHandle: connection.sourceHandle ?? null,
        target: connection.target,
        targetHandle: connection.targetHandle ?? null,
      };
      return Boolean(resolvePreviewConnection(normalized));
    },
    [resolvePreviewConnection],
  );
  /** 预览拒绝图错误后仍复用 App 的通知；多角色只选一个错误候选，不创建连线。 */
  const reportConnectionRejection = useCallback(
    (connection: Connection, selectedSourceIds?: readonly string[]) => {
      if (!canConnectFlowNodes(connection)) return;
      const { nodes, edges, onConnect } = nodeActionsRef.current;
      const target = nodes.find((node) => node.id === connection.target);
      const candidates = needsVideoImageRoleChoice(connection, nodes)
        ? videoImageRolesForMode(target?.data.videoMode).map((role) => ({
            ...connection,
            targetHandle: `input:${role}`,
          }))
        : [connection];
      for (const candidate of candidates) {
        const validation = validateResolvedCanvasConnection(candidate, nodes, edges);
        if (
          !validation.ok &&
          (validation.reason === 'cycle' || validation.reason === 'duplicate')
        ) {
          onConnect(withConnectionSources(candidate, selectedSourceIds));
          return;
        }
      }
    },
    [canConnectFlowNodes],
  );
  /** 只在库原有的预览渲染中读取 store；鼠标帧不更新节点或节点 Context。 */
  const connectionLineComponent = useMemo(
    () =>
      function CanvasConnectionLine(props: ConnectionLineComponentProps) {
        const { nodeLookup, transform } = flowStore.getState();
        const pointer = {
          x: (props.pointer.x - transform[0]) / transform[2],
          y: (props.pointer.y - transform[1]) / transform[2],
        };
        const fromTarget = props.fromHandle.type === 'target';
        const nodeId = props.toHandle
          ? props.toHandle.nodeId
          : findConnectionBodyNode(nodeLookup, pointer)?.id;
        const connection = nodeId
          ? fromTarget
            ? {
                source: nodeId,
                sourceHandle: props.toHandle?.id ?? null,
                target: props.fromNode.id,
                targetHandle: props.fromHandle.id ?? null,
              }
            : {
                source: props.fromNode.id,
                sourceHandle: props.fromHandle.id ?? null,
                target: nodeId,
                targetHandle: props.toHandle?.id ?? null,
              }
          : undefined;
        const resolved =
          connection &&
          (!props.toHandle ||
            (props.toHandle.type !== props.fromHandle.type && props.connectionStatus !== 'invalid'))
            ? resolvePreviewConnection(connection)
            : undefined;
        const snapped = resolved
          ? getConnectionHandlePoint(
              nodeLookup.get(nodeId!),
              fromTarget ? 'source' : 'target',
              fromTarget ? resolved.sourceHandle : resolved.targetHandle,
            )
          : undefined;
        const line = {
          ...props,
          fromNodeId: props.fromNode.id,
          toNodeId: snapped ? nodeId : undefined,
          toX: snapped?.x ?? pointer.x,
          toY: snapped?.y ?? pointer.y,
          toPosition: snapped?.position ?? props.toPosition,
          pathStyle: edgePathStyle,
          effect: edgeEffect,
        };
        const start = connectionStartRef.current;
        if (fromTarget || start?.nodeId !== props.fromNode.id || !start.selectedSources)
          return <FlowingConnectionLine {...line} />;
        // 共享同一个吸附点，每条线从各自已测量的输出圆心出发。
        return start.selectedSources.map((source) => {
          if (source.id === props.fromNode.id)
            return <FlowingConnectionLine key={source.id} {...line} />;
          if (snapped && source.id === nodeId) return null;
          const from = getConnectionHandlePoint(
            nodeLookup.get(source.id),
            'source',
            `output:${source.data.mediaType}`,
          );
          return from ? (
            <FlowingConnectionLine
              key={source.id}
              {...line}
              fromNodeId={source.id}
              fromX={from.x}
              fromY={from.y}
              fromPosition={from.position}
            />
          ) : null;
        });
      },
    [edgePathStyle, edgeEffect, flowStore, resolvePreviewConnection],
  );

  /** 移动期间实时发布新建位置；使用事件倍率和已测边界，避免转换 API 内部再次读取 DOM。 */
  const handleViewportMove = useCallback<OnMove>(
    (_event, viewport) => {
      syncCompactZoomLabels(viewport.zoom);
      const bounds = canvasBoundsRef.current;
      if (!bounds || !Number.isFinite(viewport.zoom) || viewport.zoom <= 0) return;
      const { snapToGrid, snapGrid } = flowStore.getState();
      const position = getCenteredCanvasNodePosition(bounds, (center) => {
        const x = (center.x - viewport.x) / viewport.zoom;
        const y = (center.y - viewport.y) / viewport.zoom;
        // 与 screenToFlowPosition 一致：先吸附中心，再由定位函数减默认节点半宽/半高。
        return snapToGrid
          ? {
              x: Math.round(x / snapGrid[0]) * snapGrid[0],
              y: Math.round(y / snapGrid[1]) * snapGrid[1],
            }
          : { x, y };
      });
      if (position) onCanvasCenterChange(position);
    },
    [flowStore, onCanvasCenterChange],
  );

  /** 初始化、交互边界及尺寸变化时校准相对位置，不能假设画布与 Flow 容器原点重合。 */
  const reportCanvasCenter = useCallback(() => {
    const canvas = canvasAreaRef.current;
    const { domNode, transform } = flowStore.getState();
    if (!canvas || !domNode) {
      canvasBoundsRef.current = null;
      return;
    }
    const bounds = canvas.getBoundingClientRect();
    const flowBounds = domNode.getBoundingClientRect();
    canvasBoundsRef.current = {
      left: bounds.left - flowBounds.left,
      top: bounds.top - flowBounds.top,
      width: bounds.width,
      height: bounds.height,
    };
    handleViewportMove(null, { x: transform[0], y: transform[1], zoom: transform[2] });
  }, [flowStore, handleViewportMove]);

  /** 窗口切后台或失焦时直接冻结画布装饰动画，不触发 React 重渲染，切回前台瞬间恢复。 */
  useEffect(() => {
    const syncWindowActivity = (inactive: boolean) => {
      canvasAreaRef.current?.classList.toggle('is-window-inactive', inactive);
    };
    const handleVisibilityChange = () => {
      syncWindowActivity(document.visibilityState === 'hidden');
    };
    const handleWindowBlur = () => {
      syncWindowActivity(true);
    };
    const handleWindowFocus = () => {
      syncWindowActivity(document.visibilityState === 'hidden');
    };
    handleVisibilityChange();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('focus', handleWindowFocus);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      syncWindowActivity(false);
    };
  }, []);

  /** 手势开始时先刷新边界，再切换装饰层；后续移动无需同步布局。 */
  const handleViewportMoveStart = useCallback(() => {
    clickFocusPress.current = null;
    reportCanvasCenter();
    viewportMoving.current = true;
    canvasAreaRef.current?.classList.add('is-viewport-moving');
  }, [reportCanvasCenter]);
  /** 视口停止后校准最终中心，覆盖移动期间容器位置发生变化的情况。 */
  const handleViewportMoveEnd = useCallback(
    (_event: MouseEvent | TouchEvent | null, viewport?: Viewport) => {
      // 先读取最终边界，再恢复 SVG 命中区，避免样式写入后立即强制全图布局。
      reportCanvasCenter();
      viewportMoving.current = false;
      canvasAreaRef.current?.classList.remove('is-viewport-moving');
      if (deferredMeasurements.current.size) {
        const { nodeLookup } = flowStore.getState();
        const current = Array.from(deferredMeasurements.current.values()).filter((change) => {
          const measured = nodeLookup.get(change.id)?.measured;
          return (
            measured &&
            measured.width === change.dimensions?.width &&
            measured.height === change.dimensions?.height
          );
        });
        deferredMeasurements.current.clear();
        if (current.length) handleNodesChange(current);
      }
      if (viewportMemoryKey !== undefined && viewport && isValidCanvasViewport(viewport)) {
        latestViewport.current = viewport;
      }
      persistViewport();
    },
    [persistViewport, reportCanvasCenter, viewportMemoryKey, handleNodesChange, flowStore],
  );
  useEffect(() => {
    const handleBlur = () => handleViewportMoveEnd(null);
    window.addEventListener('blur', handleBlur);
    return () => window.removeEventListener('blur', handleBlur);
  }, [handleViewportMoveEnd]);

  const handleCenterNode = useCallback(
    (node: AssetFlowNode) => {
      const bounds = getNodesBounds([node.id]);
      if (
        !Number.isFinite(bounds.x) ||
        !Number.isFinite(bounds.y) ||
        !Number.isFinite(bounds.width) ||
        !Number.isFinite(bounds.height) ||
        bounds.width <= 0 ||
        bounds.height <= 0
      ) {
        return;
      }

      const zoom = getZoom();
      if (!Number.isFinite(zoom) || zoom <= 0) return;

      const viewport = flowStore.getState().domNode ?? canvasAreaRef.current;
      const focus = viewport
        ? getCanvasClickFocus(bounds, viewport.getBoundingClientRect())
        : undefined;
      const targetZoom = focus
        ? Math.min(AUTO_FOCUS_MAX_ZOOM, focus.zoom)
        : Math.min(AUTO_FOCUS_MAX_ZOOM, zoom);

      void setCenter(
        focus ? focus.x : bounds.x + bounds.width / 2,
        focus ? focus.y : bounds.y + bounds.height / 2,
        {
          zoom: targetZoom,
          duration: 220,
        },
      );
    },
    [flowStore, getNodesBounds, getZoom, setCenter],
  );

  useEffect(() => {
    reportCanvasCenter();
    window.addEventListener('resize', reportCanvasCenter);
    // 资源侧栏开合等容器变化不一定触发窗口 resize，也须刷新后续资源新建的位置。
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reportCanvasCenter);
    if (canvasAreaRef.current) observer?.observe(canvasAreaRef.current);
    const flowContainer = flowStore.getState().domNode;
    if (flowContainer) observer?.observe(flowContainer);
    return () => {
      window.removeEventListener('resize', reportCanvasCenter);
      observer?.disconnect();
    };
  }, [flowStore, reportCanvasCenter]);

  const handleAddGenerateNode = useCallback(
    (mediaType: MediaType) => {
      const bounds = canvasAreaRef.current?.getBoundingClientRect();
      onAddGenerateNode(
        mediaType,
        bounds
          ? getToolbarCanvasNodePosition(
              bounds,
              screenToFlowPosition,
              getNewNodeDimensions(mediaType),
            )
          : undefined,
      );
    },
    [onAddGenerateNode, screenToFlowPosition],
  );

  /** 以当前选中可见节点（或全部可见节点）的几何中心执行目标缩放。 */
  const zoomCenteredOnNodes = useCallback(
    (targetZoom: number, duration = 200): boolean => {
      if (!Number.isFinite(targetZoom)) return false;
      const clampedZoom = Math.max(FIT_VIEW_MIN_ZOOM, targetZoom);
      const targetNodes = resolveZoomTargetNodes(nodeActionsRef.current.nodes);
      if (
        targetNodes.length === 0 ||
        typeof getNodesBounds !== 'function' ||
        typeof setCenter !== 'function'
      ) {
        return false;
      }
      const bounds = getNodesBounds(targetNodes.map((node) => node.id));
      if (
        !Number.isFinite(bounds.x) ||
        !Number.isFinite(bounds.y) ||
        !Number.isFinite(bounds.width) ||
        !Number.isFinite(bounds.height) ||
        bounds.width <= 0 ||
        bounds.height <= 0
      ) {
        return false;
      }
      void setCenter(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2, {
        zoom: clampedZoom,
        duration,
      });
      return true;
    },
    [getNodesBounds, setCenter],
  );

  const handleZoomIn = useCallback(() => {
    const current = typeof getZoom === 'function' ? getZoom() : 1;
    const baseZoom = Number.isFinite(current) && current > 0 ? current : 1;
    if (!zoomCenteredOnNodes(baseZoom * 1.2, 200) && typeof zoomIn === 'function') {
      void zoomIn({ duration: 200 });
    }
  }, [getZoom, zoomCenteredOnNodes, zoomIn]);

  const handleZoomOut = useCallback(() => {
    const current = typeof getZoom === 'function' ? getZoom() : 1;
    const baseZoom = Number.isFinite(current) && current > 0 ? current : 1;
    if (!zoomCenteredOnNodes(baseZoom / 1.2, 200) && typeof zoomOut === 'function') {
      void zoomOut({ duration: 200 });
    }
  }, [getZoom, zoomCenteredOnNodes, zoomOut]);

  const handleResetZoom = useCallback(() => {
    if (!zoomCenteredOnNodes(1, 200) && typeof zoomTo === 'function') {
      void zoomTo(1, { duration: 200 });
    }
  }, [zoomCenteredOnNodes, zoomTo]);

  // 屏外节点尚未挂载，原生 fitView 会等待全图测量。与原生算法共用边界、留白和缩放范围。
  const fitView = useCallback(
    (options: FitViewOptions) => {
      if (!virtualHandles) return fitMeasuredNodes?.(options);
      const { width, height, nodeLookup } = flowStore.getState();
      const ids = (options.nodes ?? nodeActionsRef.current.nodes)
        .map((node) => node.id)
        .filter((id) => nodeLookup.has(id) && !nodeLookup.get(id)?.hidden);
      if (!width || !height || !ids.length) return;
      const viewport = getViewportForBounds(
        getNodesBounds(ids),
        width,
        height,
        options.minZoom ?? FIT_VIEW_MIN_ZOOM,
        options.maxZoom ?? AUTO_FOCUS_MAX_ZOOM,
        options.padding ?? FLOW_FIT_VIEW_OPTIONS.padding,
      );
      return setViewport(viewport, { duration: options.duration ?? 0 });
    },
    [fitMeasuredNodes, flowStore, getNodesBounds, setViewport, virtualHandles],
  );
  const initialFitDone = useRef(Boolean(initialViewport));
  useEffect(() => {
    if (!nodes.length || initialFitDone.current) return;
    if (!virtualHandles) {
      initialFitDone.current = true;
      return;
    }
    let unsubscribe: (() => void) | undefined;
    const tryFit = () => {
      const { width, height, panZoom, nodeLookup } = flowStore.getState();
      if (initialFitDone.current || !width || !height || !panZoom || !nodeLookup.size) return;
      initialFitDone.current = true;
      unsubscribe?.();
      void fitView(FLOW_FIT_VIEW_OPTIONS);
    };
    tryFit();
    if (!initialFitDone.current) unsubscribe = flowStore.subscribe(tryFit);
    return unsubscribe;
  }, [fitView, flowStore, nodes.length, virtualHandles]);

  /** 将视口以当前选中节点或全部可见节点为中心缩放到完整可见范围。 */
  const handleFitView = useCallback(() => {
    if (typeof fitView !== 'function') return;
    const targetNodes = resolveZoomTargetNodes(nodeActionsRef.current.nodes);
    if (targetNodes.length === 0) return;
    let padding: FitViewOptions['padding'] = FLOW_FIT_VIEW_OPTIONS.padding;
    const canvas = canvasAreaRef.current;
    const selectionToolbar = selectionToolbarRef.current;
    if (targetNodes.length > 1 && canvas && selectionToolbar) {
      const canvasRect = canvas.getBoundingClientRect();
      const toolbarRect = selectionToolbar.getBoundingClientRect();
      const toolbarBottom = toolbarRect.bottom - canvasRect.top;
      if (canvasRect.height > 0 && toolbarRect.height > 0 && toolbarBottom > 0) {
        // 矮视口最多预留一半高度，避免工具条留白挤占全部节点显示空间。
        const top = Math.min(Math.ceil(toolbarBottom + 12), Math.floor(canvasRect.height / 2));
        padding = {
          x: FLOW_FIT_VIEW_OPTIONS.padding,
          y: FLOW_FIT_VIEW_OPTIONS.padding,
          top: `${top}px`,
        };
      }
    }
    void fitView({
      nodes: targetNodes.map((node) => ({ id: node.id })),
      padding,
      maxZoom: AUTO_FOCUS_MAX_ZOOM,
      minZoom: FIT_VIEW_MIN_ZOOM,
      duration: 220,
    });
  }, [fitView]);

  /** 记录已执行的聚焦请求，避免同一批次在重渲染时重复移动视口。 */
  const handledRevealRequestId = useRef(0);

  useEffect(() => {
    if (!revealNodesRequest || revealNodesRequest.nodeIds.length === 0) return;
    if (revealNodesRequest.requestId === handledRevealRequestId.current) return;
    handledRevealRequestId.current = revealNodesRequest.requestId;
    if (typeof fitView !== 'function') return;

    let cancelled = false;
    // 新节点首帧尚未完成测量，等一帧后再按真实节点边界聚焦。
    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      const currentIds = new Set(nodeActionsRef.current.nodes.map((node) => node.id));
      const targetIds = revealNodesRequest.nodeIds.filter((id) => currentIds.has(id));
      if (targetIds.length === 0) return;
      void fitView({
        nodes: targetIds.map((id) => ({ id })),
        padding: 0.18,
        maxZoom: AUTO_FOCUS_MAX_ZOOM,
        minZoom: FIT_VIEW_MIN_ZOOM,
        duration: 220,
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [revealNodesRequest, fitView]);

  /** 读取 React Flow 内部节点与视口，判断完成节点是否还看得见。 */
  const isNodeVisible = useCallback(
    (nodeId: string) => {
      const { nodeLookup, transform, domNode } = flowStore.getState();
      const internal = nodeLookup.get(nodeId);
      const container = canvasAreaRef.current ?? domNode;
      return isNodeInViewport({
        node: internal
          ? {
              position: internal.position,
              width: internal.measured?.width ?? internal.width ?? 0,
              height: internal.measured?.height ?? internal.height ?? 0,
            }
          : undefined,
        transform,
        viewport: {
          width: container?.clientWidth ?? 0,
          height: container?.clientHeight ?? 0,
        },
      });
    },
    [flowStore],
  );

  /** 记录已判断过的完成事件，避免重渲染重复回调。 */
  const handledFocusOfferRequestId = useRef(0);

  useEffect(() => {
    if (!focusOfferRequest || focusOfferRequest.requestId === handledFocusOfferRequestId.current) {
      return;
    }
    handledFocusOfferRequestId.current = focusOfferRequest.requestId;
    const { nodeId, label } = focusOfferRequest;
    let cancelled = false;
    // 结果回填后节点可能刚完成测量，等一帧再判断可见性。
    const frame = requestAnimationFrame(() => {
      if (cancelled || isNodeVisible(nodeId)) return;
      onCompletedNodeOffscreen?.(nodeId, label);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [focusOfferRequest, isNodeVisible, onCompletedNodeOffscreen]);

  /** 通过最新数据定位节点；兼容控件持有的历史数据对象，不冻结拖动后的坐标。 */
  const selectNodeByData = useCallback((data: AssetFlowNode['data'], event?: ReactMouseEvent) => {
    if (suppressNextNodeClickRef.current) return;
    if (event?.ctrlKey || event?.metaKey || event?.shiftKey) return;
    const { nodes: currentNodes, onNodeSelect: select } = nodeActionsRef.current;
    const node =
      currentNodes.find((candidate) => candidate.data === data) ??
      currentNodes.find(
        (candidate) =>
          candidate.data.label === data.label &&
          candidate.data.mediaType === data.mediaType &&
          candidate.data.mode === data.mode,
      );
    if (node) {
      suppressQuickEditorOnSelectRef.current = null;
      setEditorClosedByDrag(false);
      select(node);
    }
  }, []);

  const clickFocusBlocked = useCallback(() => {
    const flow = flowStore.getState();
    return (
      suppressNodeInteractions ||
      selectionOnDrag ||
      tabSelectionActiveRef.current ||
      selectionGesture.current !== null ||
      viewportMoving.current ||
      connectionStartRef.current !== null ||
      flow.userSelectionActive ||
      flow.nodesSelectionActive ||
      flow.connection?.inProgress ||
      Boolean(flow.connectionClickStartHandle)
    );
  }, [flowStore, selectionOnDrag, suppressNodeInteractions]);

  const trackClickFocusMotion = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const press = clickFocusPress.current;
    if (
      press &&
      (event.pointerId !== press.pointerId ||
        hasClickFocusModifier(event) ||
        Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_FOCUS_MOVE_TOLERANCE)
    ) {
      clickFocusPress.current = null;
    }
  }, []);

  const handleClickFocusPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      trackClickFocusMotion(event);
      const press = clickFocusPress.current;
      if (!press) return;
      if (event.button !== 0 || getClickFocusNode(event.target) !== press.node) {
        clickFocusPress.current = null;
        return;
      }
      press.released = true;
    },
    [trackClickFocusMotion],
  );

  const focusNodeBySpace = useCallback(
    (nodeId: string) => {
      const zoom = getZoom();
      if (!Number.isFinite(zoom) || zoom <= 0) return false;
      const viewport = flowStore.getState().domNode ?? canvasAreaRef.current;
      if (!viewport) return false;
      const focus = getCanvasClickFocus(getNodesBounds([nodeId]), viewport.getBoundingClientRect());
      if (!focus) return false;
      const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      void setCenter(focus.x, focus.y, {
        zoom: Math.min(AUTO_FOCUS_MAX_ZOOM, focus.zoom),
        duration: reduceMotion ? 0 : 220,
      });
      return true;
    },
    [flowStore, getNodesBounds, getZoom, setCenter],
  );

  useEffect(() => {
    const handleSpaceFocusKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' && event.key !== ' ') return;
      if (
        event.repeat ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        referenceTargetRef.current ||
        clickFocusBlocked()
      ) {
        return;
      }

      const targetElement = event.target instanceof Element ? event.target : null;
      const activeElement =
        document.activeElement instanceof Element ? document.activeElement : null;
      const isBlockedFocus = (element: Element | null) =>
        Boolean(
          element &&
          (element.closest(
            '.quick-editor-overlay, [role="dialog"], .ant-modal, [role="menu"], [role="listbox"], .ant-tour',
          ) ||
            isCanvasShortcutTarget(element)),
        );
      if (isBlockedFocus(targetElement) || isBlockedFocus(activeElement)) return;

      const allNodes = nodeActionsRef.current.nodes;
      const visibleSelectedNodes = allNodes.filter((n) => n.selected && !n.hidden);
      const focusedNodeId =
        activeElement?.closest('.react-flow__node[data-id]')?.getAttribute('data-id') ?? null;
      let targetNodeId: string | null = null;
      if (
        selectedNodeIdRef.current &&
        allNodes.some((candidate) => candidate.id === selectedNodeIdRef.current)
      ) {
        targetNodeId = selectedNodeIdRef.current;
      } else if (focusedNodeId && allNodes.some((candidate) => candidate.id === focusedNodeId)) {
        targetNodeId = focusedNodeId;
      } else if (visibleSelectedNodes.length === 1) {
        targetNodeId = visibleSelectedNodes[0]!.id;
      }
      if (!targetNodeId) return;

      event.preventDefault();
      event.stopPropagation();
      focusNodeBySpace(targetNodeId);
    };

    window.addEventListener('keydown', handleSpaceFocusKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleSpaceFocusKeyDown, true);
    };
  }, [clickFocusBlocked, focusNodeBySpace]);

  /** 保持 React Flow 节点包装器的点击回调引用稳定，选择仍交给当前 App 回调。 */
  const handleNodeClick = useCallback(
    (event: ReactMouseEvent, node: AssetFlowNode) => {
      if (suppressNextNodeClickRef.current) {
        suppressNextNodeClickRef.current = false;
        return;
      }
      clickFocusPress.current = null;
      const targetEl = event.target instanceof Element ? event.target : null;
      if (
        targetEl &&
        !targetEl.closest('.quick-editor-overlay') &&
        !isCanvasShortcutTarget(targetEl) &&
        document.activeElement instanceof HTMLElement &&
        document.activeElement.closest('.quick-editor-overlay')
      ) {
        document.activeElement.blur();
      }
      selectNodeByData(node.data, event);
      if (event.ctrlKey || event.metaKey || event.shiftKey) return;
      setEditorClosedByDrag(false);
      if (node.data.videoRecreation || node.data.videoRecreationDraft) {
        if (focusedRecreationNodeRef.current === node.id) setRecreationDialogNodeId(node.id);
        else {
          focusedRecreationNodeRef.current = node.id;
          setRecreationDialogNodeId(null);
        }
      } else {
        focusedRecreationNodeRef.current = null;
        setRecreationDialogNodeId(null);
      }
    },
    [selectNodeByData],
  );

  /** App 的内联动作保持最新语义，但不因坐标刷新而广播整个节点树。 */
  const handleDeleteNode = useCallback((nodeId: string) => {
    nodeActionsRef.current.onDeleteNode?.(nodeId);
  }, []);
  /** 提示词入口沿用当前回调；未提供入口时 Context 仍为 null。 */
  const handleOpenRequestPrompt = useCallback((nodeId: string) => {
    nodeActionsRef.current.onOpenRequestPrompt?.(nodeId);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent) => {
      event.preventDefault();
      const position = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      const assetId = event.dataTransfer.getData(ASSET_DRAG_TYPE) || undefined;
      onCanvasDrop(Array.from(event.dataTransfer.files), assetId, position);
    },
    [onCanvasDrop, screenToFlowPosition],
  );

  const getReturnFocusTarget = useCallback((target: EventTarget | null) => {
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement !== document.body) {
      return activeElement;
    }
    return target instanceof HTMLElement && target.hasAttribute('tabindex')
      ? target
      : canvasAreaRef.current;
  }, []);

  const canOpenDoubleClickMenu = useCallback(
    (event: ReactMouseEvent) =>
      event.button === 0 &&
      !event.defaultPrevented &&
      !hasClickFocusModifier(event) &&
      !referenceTargetRef.current &&
      !tabSelectionActiveRef.current &&
      !selectionGesture.current &&
      !flowStore.getState().userSelectionActive,
    [flowStore],
  );

  const openPaneMenu = useCallback(
    (event: ReactMouseEvent, focusTarget: EventTarget | null) => {
      event.preventDefault();
      event.stopPropagation();
      const selectedText = readSelectedText();
      const linkUrl = readContextLinkUrl(event.target);
      setContextMenu({
        kind:
          selectedResourceNodes.length > 0 && onAddSelectionGenerateNode ? 'selection' : 'canvas',
        count: selectedResourceNodes.length,
        clientPosition: { x: event.clientX, y: event.clientY },
        flowPosition: screenToFlowPosition({ x: event.clientX, y: event.clientY }),
        returnFocusTo: getReturnFocusTarget(focusTarget),
        ...(selectedText ? { selectedText } : {}),
        ...(linkUrl ? { linkUrl } : {}),
      });
    },
    [
      getReturnFocusTarget,
      screenToFlowPosition,
      selectedResourceNodes.length,
      onAddSelectionGenerateNode,
    ],
  );

  /** React Flow 只提供节点双击回调，空白和选区从根元素接收冒泡的事件。 */
  const handlePaneDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const { target } = event;
      if (
        canOpenDoubleClickMenu(event) &&
        target instanceof Element &&
        target.matches('.react-flow__pane, .react-flow__nodesselection-rect') &&
        event.currentTarget.contains(target)
      ) {
        openPaneMenu(event, target);
      }
    },
    [canOpenDoubleClickMenu, openPaneMenu],
  );

  const handleNodeDoubleClick = useCallback(
    (event: ReactMouseEvent, node: AssetFlowNode) => {
      const { target } = event;
      if (
        !canOpenDoubleClickMenu(event) ||
        !(target instanceof Element) ||
        target.closest('[role="dialog"], .ant-modal') ||
        !event.currentTarget.contains(target) ||
        (!target.matches('.artifact-preview-node-media') &&
          (isCanvasShortcutTarget(target) || getClickFocusNode(target) !== event.currentTarget))
      ) {
        return;
      }
      if (node.selected && selectedResourceNodes.length > 1 && onAddSelectionGenerateNode) {
        // 第一次点击可能已打开成员编辑器，进入选区菜单时收起，避免挡住连线目标。
        setEditorClosedByDrag(true);
        openPaneMenu(event, event.currentTarget);
        return;
      }
      // 复刻节点的第二次点击负责打开独立对话框。
      if (node.data.videoRecreation || node.data.videoRecreationDraft) return;
      event.preventDefault();
      event.stopPropagation();
      focusedRecreationNodeRef.current = null;
      const selectedText = readSelectedText();
      const linkUrl = readContextLinkUrl(target);
      suppressQuickEditorOnSelectRef.current = node.id;
      setEditorClosedByDrag(true);
      nodeActionsRef.current.onNodeSelect(node);
      setContextMenu({
        kind: 'node',
        clientPosition: { x: event.clientX, y: event.clientY },
        node,
        returnFocusTo: getReturnFocusTarget(event.currentTarget),
        ...(selectedText ? { selectedText } : {}),
        ...(linkUrl ? { linkUrl } : {}),
      });
    },
    [
      canOpenDoubleClickMenu,
      getReturnFocusTarget,
      openPaneMenu,
      selectedResourceNodes.length,
      onAddSelectionGenerateNode,
    ],
  );

  const handleContextMenuClose = useCallback(
    (reason: CanvasContextMenuCloseReason) => {
      const returnFocusTo = contextMenu?.returnFocusTo;
      setContextMenu(null);
      if (reason === 'outside') return;
      window.setTimeout(() => {
        // 菜单操作打开 Dialog 后，保留新浮层的焦点，避免覆盖其初始聚焦。
        if (
          document.activeElement instanceof HTMLElement &&
          document.activeElement !== document.body
        ) {
          return;
        }
        const focusTarget = returnFocusTo?.isConnected ? returnFocusTo : canvasAreaRef.current;
        focusTarget?.focus({ preventScroll: true });
      }, 0);
    },
    [contextMenu],
  );

  const handleConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      const { nodes, onConnect } = nodeActionsRef.current;
      const start = connectionStartRef.current;
      connectionStartRef.current = null;
      connectionPreviewRef.current = null;
      if (!start?.nodeId) return;
      // Escape 取消连线时 React Flow 仍会触发 onConnectEnd，不能弹出创建菜单。
      if ('key' in event) return;

      if (state.toHandle) {
        if (state.isValid !== false || state.toHandle.type === start.handleType) return;
        const connection: Connection =
          start.handleType === 'target'
            ? {
                source: state.toHandle.nodeId,
                sourceHandle: state.toHandle.id ?? null,
                target: start.nodeId,
                targetHandle: start.handleId,
              }
            : {
                source: start.nodeId,
                sourceHandle: start.handleId,
                target: state.toHandle.nodeId,
                targetHandle: state.toHandle.id ?? null,
              };
        reportConnectionRejection(connection, start.selectedSourceIds);
        return;
      }

      const point =
        'changedTouches' in event
          ? event.changedTouches.item(0)
          : { clientX: event.clientX, clientY: event.clientY };
      if (!point) return;
      const hitElements =
        typeof document.elementsFromPoint === 'function'
          ? document.elementsFromPoint(point.clientX, point.clientY)
          : [];
      const nodeElement = hitElements
        .map((element) => element.closest<HTMLElement>('.react-flow__node[data-id]'))
        .find(Boolean);
      const targetNodeId =
        (typeof state.toNode?.id === 'string' ? state.toNode.id : undefined) ??
        findConnectionBodyNode(
          flowStore.getState().nodeLookup,
          screenToFlowPosition({ x: point.clientX, y: point.clientY }, { snapToGrid: false }),
        )?.id ??
        nodeElement?.dataset.id;

      if (targetNodeId && targetNodeId !== start.nodeId) {
        const connection: Connection =
          start.handleType === 'target'
            ? {
                source: targetNodeId,
                sourceHandle: null,
                target: start.nodeId,
                targetHandle: start.handleId,
              }
            : {
                source: start.nodeId,
                sourceHandle: start.handleId,
                target: targetNodeId,
                targetHandle: null,
              };
        if (!canConnectFlowNodes(connection)) return;
        if (needsVideoImageRoleChoice(connection, nodes)) {
          if (!resolveFinalPreviewConnection(connection)) {
            reportConnectionRejection(connection, start.selectedSourceIds);
            return;
          }
          setVideoImageRolePicker({
            connection,
            selectedSourceIds: start.selectedSourceIds,
            clientPosition: { x: point.clientX, y: point.clientY },
          });
          return;
        }
        const resolved = resolveFlowConnection(connection);
        onConnect(withConnectionSources(resolved ?? connection, start.selectedSourceIds));
        return;
      }

      if (targetNodeId === start.nodeId) return;

      const sourceNode = nodes.find((node) => node.id === start.nodeId);
      if (!sourceNode) return;
      const handleType = start.handleType === 'target' ? 'target' : 'source';
      const groups = getConnectionDropCreateGroups({
        node: sourceNode,
        handleType,
        handleId: start.handleId ?? null,
        selectedSources: start.selectedSources,
      });
      if (groups.length === 0) return;

      suppressPaneClickRef.current = true;
      window.setTimeout(() => {
        suppressPaneClickRef.current = false;
      }, 0);
      setVideoImageRolePicker(null);
      setContextMenu({
        kind: 'connection-drop',
        clientPosition: { x: point.clientX, y: point.clientY },
        flowPosition: screenToFlowPosition({ x: point.clientX, y: point.clientY }),
        sourceNode,
        handleType,
        handleId: start.handleId ?? null,
        selectedSourceIds: start.selectedSourceIds,
        groups,
        returnFocusTo: canvasAreaRef.current,
      });
    },
    [
      flowStore,
      screenToFlowPosition,
      canConnectFlowNodes,
      resolveFinalPreviewConnection,
      resolveFlowConnection,
      reportConnectionRejection,
    ],
  );

  const handleFlowConnect = useCallback(
    (connection: Connection) => {
      if (!canConnectFlowNodes(connection)) return;
      const { nodes, onConnect } = nodeActionsRef.current;
      const selectedSourceIds = connectionStartRef.current?.selectedSourceIds;
      if (needsVideoImageRoleChoice(connection, nodes)) {
        if (!resolveFinalPreviewConnection(connection)) {
          reportConnectionRejection(connection, selectedSourceIds);
          return;
        }
        const nodeElement = document.querySelector(
          `.react-flow__node[data-id="${CSS.escape(connection.target ?? '')}"]`,
        );
        const rect = nodeElement?.getBoundingClientRect();
        setVideoImageRolePicker({
          connection,
          selectedSourceIds,
          clientPosition: rect ? { x: rect.left, y: rect.top + rect.height / 2 } : { x: 24, y: 24 },
        });
        return;
      }
      const resolved = resolveFlowConnection(connection);
      if (!resolved) {
        reportConnectionRejection(connection, selectedSourceIds);
        return;
      }
      onConnect(withConnectionSources(resolved, selectedSourceIds));
    },
    [
      canConnectFlowNodes,
      reportConnectionRejection,
      resolveFinalPreviewConnection,
      resolveFlowConnection,
    ],
  );

  const handleVideoImageRoleSelect = useCallback(
    (role: PortRole) => {
      if (!videoImageRolePicker) return;
      const connection = {
        ...videoImageRolePicker.connection,
        targetHandle: `input:${role}`,
      };
      if (canConnectFlowNodes(connection))
        nodeActionsRef.current.onConnect(
          withConnectionSources(
            resolveFlowConnection(connection) ?? connection,
            videoImageRolePicker.selectedSourceIds,
          ),
        );
      setVideoImageRolePicker(null);
    },
    [canConnectFlowNodes, resolveFlowConnection, videoImageRolePicker],
  );

  /** 位置变化只移动 portal 外壳，引用、参数和目录不变时复用完整表单。 */
  const editorNodes = contentNodes;
  const editorNode = quickEditorNode
    ? (editorNodes.find((candidate) => candidate.id === quickEditorNode.id) ?? quickEditorNode)
    : null;
  const editorBusy = editorNode ? isNodeBusy(editorNode) : false;
  const videoUpscaleReferencePick =
    editorNode?.data.mediaType === 'video' && isVideoUpscaleModel(editorNode.data.modelAlias);
  const quickEditor = useMemo(() => {
    if (!editorNode) return null;
    return (
      <MemoizedNodeQuickEditor
        key={editorNode.id}
        projectId={projectId}
        promptSkills={promptSkills}
        onOpenSkillWorkbench={onOpenSkillWorkbench}
        skillLibraryError={skillLibraryError}
        skillLibraryLoading={skillLibraryLoading}
        node={editorNode}
        autoExpandRequest={autoExpandNodeRequest}
        recreationDialogOpen={recreationDialogNodeId === editorNode.id && !referenceTargetId}
        onRecreationDialogClose={() => {
          focusedRecreationNodeRef.current = null;
          setRecreationDialogNodeId(null);
        }}
        models={models}
        busy={editorBusy}
        runControlStore={nodeRunControlStore}
        assets={assets}
        canvasAssets={collectCanvasPromptAssets(editorNode.id, editorNodes, assets)}
        onSearchProjectResources={onSearchProjectResources}
        connectedAssets={collectConnectedPromptAssets(editorNode.id, editorNodes, edges, assets)}
        onConnectedResourceRename={
          onConnectedResourceRename
            ? (assetId, name, assetVersion) =>
                assetVersion === undefined
                  ? onConnectedResourceRename(assetId, name, editorNode.id)
                  : onConnectedResourceRename(assetId, name, editorNode.id, assetVersion)
            : undefined
        }
        onPromptChange={
          onPromptChange ? (value) => onPromptChange(value, editorNode.id) : undefined
        }
        onPromptDocumentChange={
          onPromptDocumentChange
            ? (document, selection) =>
                selection
                  ? onPromptDocumentChange(document, editorNode.id, selection)
                  : onPromptDocumentChange(document, editorNode.id)
            : undefined
        }
        onVideoPromptAffixChange={
          onVideoPromptAffixChange
            ? (side, value) => onVideoPromptAffixChange(side, value, editorNode.id)
            : undefined
        }
        onApplyAutoMatchReferences={
          onApplyAutoMatchReferences
            ? (document, sourceNodeIds) =>
                onApplyAutoMatchReferences(document, sourceNodeIds, editorNode.id)
            : undefined
        }
        onResolveCanvasAssetVersions={onResolveCanvasAssetVersions}
        onUploadResource={onUploadResource}
        onVideoRecreationChange={
          onVideoRecreationChange
            ? (config) => onVideoRecreationChange(config, editorNode.id)
            : undefined
        }
        referencePickActive={referenceTargetId === editorNode.id}
        onReferencePickToggle={
          onAddNodeReference && !editorBusy
            ? () => {
                cancelSelectionGesture();
                setContextMenu(null);
                setReferencePickMessage(null);
                if (referenceTargetId === editorNode.id) {
                  exitReferencePick();
                  return;
                }
                setReferenceTargetId(editorNode.id);
                void referenceMessageApi.info({
                  key: REFERENCE_PICK_MESSAGE_KEY,
                  duration: 0,
                  content: videoUpscaleReferencePick
                    ? VIDEO_UPSCALE_REFERENCE_PICK_NOTICE
                    : REFERENCE_PICK_NOTICE,
                });
              }
            : undefined
        }
        onResourceReorder={
          onResourceReorder ? (resources) => onResourceReorder(resources, editorNode.id) : undefined
        }
        onResourceAttach={
          onResourceAttach ? (asset) => onResourceAttach(asset, editorNode.id) : undefined
        }
        onResourceRemove={
          onResourceRemove
            ? (resource, document) => onResourceRemove(resource, document, editorNode.id)
            : undefined
        }
        onPromptSkillChange={
          onPromptSkillChange ? (id) => onPromptSkillChange(id, editorNode.id) : undefined
        }
        onParametersChange={
          onParametersChange ? (value) => onParametersChange(value, editorNode.id) : undefined
        }
        onGenerationCountChange={
          onGenerationCountChange
            ? (value) => onGenerationCountChange(value, editorNode.id)
            : undefined
        }
        onCompletionActionChange={
          onCompletionActionChange
            ? (value) => onCompletionActionChange(value, editorNode.id)
            : undefined
        }
        onCompletionTargetNodeIdChange={
          onCompletionTargetNodeIdChange
            ? (value) => onCompletionTargetNodeIdChange(value, editorNode.id)
            : undefined
        }
        onVideoModeChange={
          onVideoModeChange ? (value) => onVideoModeChange(value, editorNode.id) : undefined
        }
        onVideoReferenceSyntaxChange={
          onVideoReferenceSyntaxChange
            ? (value) => onVideoReferenceSyntaxChange(value, editorNode.id)
            : undefined
        }
        connectedInputRoles={edges.flatMap((edge) => {
          if (edge.target !== editorNode.id || !edge.targetHandle?.startsWith('input:')) {
            return [];
          }
          const role = edge.targetHandle.slice('input:'.length);
          return portRoles.includes(role as PortRole) ? [role as PortRole] : [];
        })}
        imageEditSource={resolveImageEditSourcePreview(editorNode, editorNodes, assets)}
        onFocusImageEditSource={(sourceNodeId) => {
          const source = nodeActionsRef.current.nodes.find(
            (candidate) => candidate.id === sourceNodeId,
          );
          if (source) handleCenterNode(source);
        }}
        emptyImageNodes={editorNodes
          .filter(
            (item) =>
              item.id !== editorNode.id &&
              item.data.mediaType === 'image' &&
              !item.data.assetId &&
              !item.data.contentUrl &&
              !item.data.resultAsset,
          )
          .map((item) => ({ id: item.id, label: item.data.label }))}
        onModelChange={(value) => onModelChange(value, editorNode.id)}
        onInferenceStrengthChange={(value) => onInferenceStrengthChange(value, editorNode.id)}
        hasConnectedInput={edges.some((edge) => edge.target === editorNode.id)}
        hasConnectedTextPromptInput={edges.some(
          (edge) =>
            edge.target === editorNode.id &&
            (edge.targetHandle === 'input:prompt' || edge.targetHandle === 'input:content') &&
            editorNodes.some(
              (source) => source.id === edge.source && source.data.mediaType === 'text',
            ),
        )}
        onRun={() => {
          const current = nodeActionsRef.current.nodes.find(
            (candidate) => candidate.id === editorNode.id,
          );
          if (current) runNodeWithTrigger(current, 'sameNode', 'quick-editor');
        }}
        onStop={onStopNode ? () => onStopNode(editorNode.id) : undefined}
        onRunNewNode={() => {
          const current = nodeActionsRef.current.nodes.find(
            (candidate) => candidate.id === editorNode.id,
          );
          if (current) runNodeWithTrigger(current, 'newNode', 'quick-editor-new-node');
        }}
      />
    );
  }, [
    editorNode,
    autoExpandNodeRequest,
    recreationDialogNodeId,
    editorNodes,
    editorBusy,
    nodeRunControlStore,
    edges,
    assets,
    models,
    projectId,
    promptSkills,
    onOpenSkillWorkbench,
    skillLibraryError,
    skillLibraryLoading,
    onConnectedResourceRename,
    onSearchProjectResources,
    onResourceReorder,
    onResourceAttach,
    onResourceRemove,
    onAddNodeReference,
    referenceTargetId,
    videoUpscaleReferencePick,
    cancelSelectionGesture,
    exitReferencePick,
    referenceMessageApi,
    onPromptChange,
    onPromptDocumentChange,
    onVideoPromptAffixChange,
    onApplyAutoMatchReferences,
    onResolveCanvasAssetVersions,
    onUploadResource,
    onVideoRecreationChange,
    onPromptSkillChange,
    onParametersChange,
    onGenerationCountChange,
    onCompletionActionChange,
    onCompletionTargetNodeIdChange,
    onVideoModeChange,
    onVideoReferenceSyntaxChange,
    onModelChange,
    onInferenceStrengthChange,
    runNodeWithTrigger,
    onStopNode,
    handleCenterNode,
  ]);

  const mediaActions = useMemo(
    () => ({
      splitImage: onSplitImage,
      captureFrame: onCaptureFrame,
      extractAudio: onExtractAudio,
      trimAudio: onTrimAudio,
    }),
    [onSplitImage, onCaptureFrame, onExtractAudio, onTrimAudio],
  );
  const canvas = (
    <section
      ref={canvasAreaRef}
      className={`canvas-area${quickEditorNode ? ' has-quick-editor' : ''}${draggingNodeIdsKey !== '[]' ? ' is-node-dragging' : ''}${viewportMoving.current ? ' is-viewport-moving' : ''}${tabSelectionActive ? ' is-tab-selecting' : ''}${selectionOnDrag ? ' is-pointer-selecting' : ''}${suppressNodeInteractions ? ' is-selection-mode' : ''}${referenceTargetId ? ' is-reference-picking' : ''}`}
      data-reference-target={referenceTargetId ?? undefined}
      data-edge-path-style={edgePathStyle}
      data-edge-effect={edgeEffect}
      data-dense-highlight={denseHighlight || undefined}
      aria-label="工作流画布"
      tabIndex={-1}
      onPointerEnter={() => {
        pointerInsideCanvas.current = true;
      }}
      onPointerLeave={() => {
        clickFocusPress.current = null;
        pointerInsideCanvas.current = false;
      }}
      onClickCapture={handleReferenceClick}
      onPointerDownCapture={(event) => {
        const node = getClickFocusNode(event.target);
        clickFocusPress.current =
          node &&
          event.button === 0 &&
          event.isPrimary !== false &&
          !hasClickFocusModifier(event) &&
          !clickFocusBlocked()
            ? {
                node,
                pointerId: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                released: false,
              }
            : null;
        const target = event.target instanceof Element ? event.target : null;
        const flowNode = target?.closest<HTMLElement>('.react-flow__node[data-id]');
        if (
          flowNode?.dataset.id &&
          event.button === 0 &&
          event.isPrimary !== false &&
          !target?.closest('.nodrag')
        ) {
          nodePointerGesture.current = {
            nodeId: flowNode.dataset.id,
            dragged: false,
            modifier: hasClickFocusModifier(event),
          };
          // 已启用的媒体预览依赖编辑状态，提前关闭会取消这次点击。真正起拖时仍会关闭。
          const pressingPreview =
            flowNode.dataset.id === quickEditorNode?.id &&
            !nodePointerGesture.current.modifier &&
            target?.closest('.artifact-preview-node-media[aria-haspopup="dialog"]');
          if (!pressingPreview) setEditorClosedByDrag(true);
        } else {
          nodePointerGesture.current = undefined;
        }
        if (
          referenceTargetId &&
          event.target instanceof Element &&
          event.target.closest('.react-flow__node[data-id]')
        ) {
          event.stopPropagation();
          return;
        }
        handleSelectionPointerDown(event);
      }}
      onPointerMoveCapture={trackClickFocusMotion}
      onPointerUpCapture={(event) => {
        handleClickFocusPointerUp(event);
        const gesture = nodePointerGesture.current;
        nodePointerGesture.current = undefined;
        if (
          gesture &&
          !gesture.dragged &&
          (gesture.modifier ||
            !(event.target instanceof Element) ||
            event.target.closest('.react-flow__node[data-id]')?.getAttribute('data-id') !==
              gesture.nodeId)
        ) {
          setEditorClosedByDrag(false);
        }
      }}
      onPointerUp={handleSelectionPointerUp}
      onPointerCancelCapture={() => {
        clickFocusPress.current = null;
        const gesture = nodePointerGesture.current;
        nodePointerGesture.current = undefined;
        if (gesture && !gesture.dragged) setEditorClosedByDrag(false);
      }}
      onPointerCancel={cancelSelectionGesture}
    >
      {canvasLoading && (
        <div
          className="canvas-loading-overlay nodrag nopan nowheel"
          role="status"
          aria-live="polite"
        >
          <div className="canvas-loading-card">
            <LoaderCircle size={20} className="spin" aria-hidden="true" />
            <span>正在加载画布…</span>
          </div>
        </div>
      )}
      {background === 'image' && <CanvasBackgroundImage />}
      {referenceMessageHolder}
      {referenceTargetId && <div className="node-reference-pick-backdrop" aria-hidden="true" />}
      {referenceTargetId && (
        <div className="node-reference-pick-banner nodrag nopan nowheel" role="status">
          <span>
            {referencePickMessage ??
              (videoUpscaleReferencePick
                ? VIDEO_UPSCALE_REFERENCE_PICK_NOTICE
                : '添加参考资料：连续点击画布中的图片、视频、音频或文字，按 Esc 或点击“完成添加”退出')}
          </span>
          <Button type="button" onClick={exitReferencePick}>
            完成添加
          </Button>
        </div>
      )}
      {selectedResourceNodes.length > 1 &&
        !referenceTargetId &&
        (onArrangeSelection || onCreateGroup || onDeleteSelection) && (
          <div
            ref={selectionToolbarRef}
            className="canvas-selection-bar nodrag nopan nowheel"
            role="toolbar"
            aria-label="多选节点操作"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <span className="canvas-selection-bar-count">
              <span>已选中 </span>
              {selectedResourceNodes.length}
              <span> 个节点</span>
            </span>
            {onArrangeSelection && (
              <>
                <Button
                  type="button"
                  className="canvas-selection-bar-btn"
                  aria-label="横向排列"
                  title="横向排列选中的节点（可撤销）"
                  onClick={() => onArrangeSelection('horizontal')}
                >
                  <ArrowLeftRight size={14} aria-hidden="true" />
                  <span>横向排列</span>
                </Button>
                <Button
                  type="button"
                  className="canvas-selection-bar-btn"
                  aria-label="纵向排列"
                  title="纵向排列选中的节点（可撤销）"
                  onClick={() => onArrangeSelection('vertical')}
                >
                  <ArrowUpDown size={14} aria-hidden="true" />
                  <span>纵向排列</span>
                </Button>
                <Button
                  type="button"
                  className="canvas-selection-bar-btn canvas-selection-bar-btn-compact"
                  aria-label="五宫格排列"
                  title="每行最多 5 个节点（可撤销）"
                  onClick={() => onArrangeSelection('grid')}
                >
                  <LayoutGrid size={14} aria-hidden="true" />
                  <span>五宫格排列</span>
                </Button>
              </>
            )}
            {onCreateGroup && (
              <Button
                type="button"
                className="canvas-selection-bar-btn canvas-selection-bar-btn-compact"
                aria-label={`为选中的 ${selectedResourceNodes.length} 个节点新建分组`}
                title="新建分组"
                onClick={onCreateGroup}
              >
                <Group size={14} aria-hidden="true" />
                <span>新建分组</span>
              </Button>
            )}
            {onDeleteSelection && (
              <Button
                type="button"
                className="canvas-selection-bar-btn canvas-selection-bar-btn-compact is-danger"
                aria-label={`删除选中的 ${selectedResourceNodes.length} 个节点`}
                title="删除选中的节点"
                onClick={onDeleteSelection}
              >
                <Trash2 size={14} aria-hidden="true" />
                <span>删除</span>
              </Button>
            )}
          </div>
        )}
      <CanvasNodeToolbar
        onOpenSkillWorkbench={onOpenSkillWorkbench}
        onAddGenerateNode={handleAddGenerateNode}
        onFitView={handleFitView}
        onRequestUpload={onRequestUpload}
        onClearCanvas={onClearCanvas}
        onClearEmptyNodes={onClearEmptyNodes}
        clearCounts={clearCounts}
        onArrangeNodes={onArrangeNodes}
        canArrangeNodes={canArrangeNodes}
        onCreateGroup={onCreateGroup}
        onUndoCanvas={onUndoCanvas}
        onRedoCanvas={onRedoCanvas}
        onOpenSearch={onOpenSearch}
        canvasTheme={canvasTheme}
        onThemeChange={onThemeChange}
        canvasBackground={background}
        onBackgroundChange={onBackgroundChange}
        canvasEdgePathStyle={edgePathStyle}
        onEdgePathStyleChange={onEdgePathStyleChange}
        canvasEdgeEffect={edgeEffect}
        onEdgeEffectChange={onEdgeEffectChange}
        canvasEdgeEffectMode={edgeEffectMode}
        onEdgeEffectModeChange={onEdgeEffectModeChange}
        canvasShowEdges={showEdges}
        onShowEdgesChange={onShowEdgesChange}
        canClearCanvas={canClearCanvas ?? (nodes.length > 0 || edges.length > 0)}
        canUndo={canUndo}
        canRedo={canRedo}
      />
      <AssetRetentionContext.Provider value={retentionAssets}>
        <CanvasSelectionModeContext.Provider value={suppressNodeInteractions}>
          <NodeRunControlStoreContext.Provider value={nodeRunControlStore ?? null}>
            <NodeRunStoreProvider records={runRecords ?? emptyNodeRunRecords}>
              <NodeStopContext.Provider value={onStopNode ?? null}>
                <NodeSelectionContext.Provider value={selectNodeByData}>
                  <NodeResizeContext.Provider value={onResizeNode}>
                    <NodeResizeStartContext.Provider value={onResizeStart ?? null}>
                      <NodeLabelChangeContext.Provider value={onNodeLabelChange ?? null}>
                        <NodeEnabledContext.Provider value={onNodeEnabledChange}>
                          <NodeRetryContext.Provider value={onRetryNode}>
                            <NodeRecoverContext.Provider value={onRecoverNode ?? null}>
                              <NodeForceFailContext.Provider value={onForceFailNode ?? null}>
                                <NodeDeleteContext.Provider
                                  value={onDeleteNode ? handleDeleteNode : null}
                                >
                                  <NodeContentContext.Provider value={nodeContentHandlers ?? null}>
                                    <NodeVideoRecreationContext.Provider
                                      value={onRecreateVideo ?? null}
                                    >
                                      <NodeImageEditContext.Provider value={onEditImage ?? null}>
                                        <NodeMediaDerivationContext.Provider value={mediaActions}>
                                          <NodeMidjourneyActionContext.Provider
                                            value={midjourneyActionValue}
                                          >
                                            <NodePromptContext.Provider
                                              value={
                                                onOpenRequestPrompt ? handleOpenRequestPrompt : null
                                              }
                                            >
                                              <NodeQuickEditorIdContext.Provider
                                                value={quickEditorNode?.id ?? null}
                                              >
                                                <CanvasPerformanceContext.Provider
                                                  value={renderNodeContentOnDemand}
                                                >
                                                  <GenerationBatchViewContext.Provider
                                                    value={batchContext}
                                                  >
                                                    <CanvasEdgeAppearanceProvider
                                                      appearance={edgeAppearance}
                                                      selectedNodeIds={selectedNodeIds}
                                                    >
                                                      {/* 组背景接受空白拖动，标题和外框在节点之上，正文仍保留节点与端口交互。 */}
                                                      <ViewportGroupLayer
                                                        groups={groups}
                                                        nodes={nodes}
                                                        {...(dropTargetGroupId
                                                          ? { dropTargetGroupId }
                                                          : {})}
                                                        {...(selectedGroupId
                                                          ? { selectedGroupId }
                                                          : {})}
                                                        {...(onSelectGroup
                                                          ? {
                                                              onSelectGroup: (id) =>
                                                                onSelectGroup(id),
                                                            }
                                                          : {})}
                                                        {...(onRenameGroup
                                                          ? { onRenameGroup }
                                                          : {})}
                                                        {...(onDissolveGroup
                                                          ? { onDissolveGroup }
                                                          : {})}
                                                        {...(onDeleteGroup
                                                          ? { onDeleteGroup }
                                                          : {})}
                                                        {...(onTranslateGroup
                                                          ? { onTranslateGroup }
                                                          : {})}
                                                        {...(onResizeGroup
                                                          ? { onResizeGroup }
                                                          : {})}
                                                        {...(onGroupInteractionStart
                                                          ? { onGroupInteractionStart }
                                                          : {})}
                                                        {...(onGroupInteractionEnd
                                                          ? { onGroupInteractionEnd }
                                                          : {})}
                                                      />
                                                      <ReactFlow
                                                        nodes={flowNodes}
                                                        edges={
                                                          showEdges
                                                            ? dragDisplayEdges
                                                            : EMPTY_FLOW_EDGES
                                                        }
                                                        nodeTypes={
                                                          virtualHandles
                                                            ? motionNodeTypes
                                                            : nodeTypes
                                                        }
                                                        edgeTypes={canvasEdgeTypes}
                                                        connectionLineComponent={
                                                          connectionLineComponent
                                                        }
                                                        onNodesChange={handleNodesChange}
                                                        onEdgesChange={handleEdgesChange}
                                                        // 删除统一走 App 的控件边界、历史记录及保存，避免库默认 Backspace 穿透菜单。
                                                        deleteKeyCode={null}
                                                        onConnect={handleFlowConnect}
                                                        isValidConnection={isValidFlowConnection}
                                                        onConnectStart={handleConnectStart}
                                                        onConnectEnd={handleConnectEnd}
                                                        onClickConnectStart={handleConnectStart}
                                                        onClickConnectEnd={handleClickConnectEnd}
                                                        onNodeDragStart={handleNodeDragStart}
                                                        onNodeDrag={onNodeDrag}
                                                        onNodeDragStop={handleNodeDragStop}
                                                        onMoveStart={handleViewportMoveStart}
                                                        onMove={handleViewportMove}
                                                        onMoveEnd={handleViewportMoveEnd}
                                                        onDrop={handleDrop}
                                                        onDragOver={handleDragOver}
                                                        onNodeClick={handleNodeClick}
                                                        onNodeDoubleClick={handleNodeDoubleClick}
                                                        onDoubleClick={handlePaneDoubleClick}
                                                        selectionKeyCode={null}
                                                        selectionOnDrag={selectionOnDrag}
                                                        selectionMode={SelectionMode.Partial}
                                                        nodesDraggable={!referenceTargetId}
                                                        nodesConnectable={!referenceTargetId}
                                                        onlyRenderVisibleElements={
                                                          nodes.length >=
                                                          VIRTUAL_CANVAS_RENDER_NODE_THRESHOLD
                                                        }
                                                        elementsSelectable={!referenceTargetId}
                                                        panOnDrag={panOnDrag}
                                                        onSelectionEnd={handleSelectionEnd}
                                                        multiSelectionKeyCode={
                                                          FLOW_MULTI_SELECTION_KEYS
                                                        }
                                                        onPaneClick={handlePaneClick}
                                                        defaultViewport={initialViewport}
                                                        fitView={
                                                          !initialViewport && !virtualHandles
                                                        }
                                                        zoomOnPinch
                                                        zoomOnDoubleClick={false}
                                                        minZoom={FIT_VIEW_MIN_ZOOM}
                                                        maxZoom={CANVAS_MAX_ZOOM}
                                                        fitViewOptions={FLOW_FIT_VIEW_OPTIONS}
                                                        connectionLineStyle={
                                                          FLOW_CONNECTION_LINE_STYLE
                                                        }
                                                        connectionRadius={44}
                                                        defaultEdgeOptions={
                                                          FLOW_DEFAULT_EDGE_OPTIONS
                                                        }
                                                        proOptions={FLOW_PRO_OPTIONS}
                                                      >
                                                        {!!pendingUploads?.length && (
                                                          <CanvasUploadPreviews
                                                            slots={pendingUploads}
                                                          />
                                                        )}
                                                        {background !== 'blank' &&
                                                          background !== 'image' && (
                                                            <Background
                                                              color="color-mix(in srgb, var(--mc-text-faint) 45%, transparent)"
                                                              gap={background === 'lines' ? 56 : 24}
                                                              size={
                                                                background === 'cross' ? 7 : 1.2
                                                              }
                                                              variant={
                                                                background === 'lines'
                                                                  ? BackgroundVariant.Lines
                                                                  : background === 'cross'
                                                                    ? BackgroundVariant.Cross
                                                                    : BackgroundVariant.Dots
                                                              }
                                                            />
                                                          )}
                                                        <Controls
                                                          showInteractive={false}
                                                          showZoom={false}
                                                          showFitView={false}
                                                          position="bottom-right"
                                                        >
                                                          <button
                                                            type="button"
                                                            className="react-flow__controls-button"
                                                            aria-label="放大画布"
                                                            title="以节点为中心放大"
                                                            onClick={handleZoomIn}
                                                          >
                                                            <Plus size={14} aria-hidden="true" />
                                                          </button>
                                                          <button
                                                            type="button"
                                                            className="react-flow__controls-button"
                                                            aria-label="缩小画布"
                                                            title="以节点为中心缩小"
                                                            onClick={handleZoomOut}
                                                          >
                                                            <Minus size={14} aria-hidden="true" />
                                                          </button>
                                                          <button
                                                            type="button"
                                                            className="react-flow__controls-button"
                                                            aria-label="自动适配缩放"
                                                            title="以节点为中心自动适配缩放"
                                                            onClick={handleFitView}
                                                          >
                                                            <Maximize2
                                                              size={14}
                                                              aria-hidden="true"
                                                            />
                                                          </button>
                                                        </Controls>
                                                        <CanvasZoomBadge
                                                          onResetZoom={handleResetZoom}
                                                        />
                                                        {canvasEdgePrototype && showEdges && (
                                                          <CanvasEdgeLayerPrototype
                                                            renderRevision={dragDisplayEdges}
                                                            fanout={fanout?.groups}
                                                            selected={selectedNodeIds}
                                                            dragging={draggingIds}
                                                            selectionRevision={
                                                              selectedNodeIdsSignature
                                                            }
                                                            appearanceRevision={JSON.stringify([
                                                              canvasTheme,
                                                              edgeAppearance,
                                                            ])}
                                                          />
                                                        )}
                                                      </ReactFlow>
                                                      <ViewportAlignmentGuideLayer
                                                        store={alignmentGuideStore}
                                                      />
                                                    </CanvasEdgeAppearanceProvider>
                                                  </GenerationBatchViewContext.Provider>
                                                </CanvasPerformanceContext.Provider>
                                              </NodeQuickEditorIdContext.Provider>
                                            </NodePromptContext.Provider>
                                          </NodeMidjourneyActionContext.Provider>
                                        </NodeMediaDerivationContext.Provider>
                                      </NodeImageEditContext.Provider>
                                    </NodeVideoRecreationContext.Provider>
                                  </NodeContentContext.Provider>
                                </NodeDeleteContext.Provider>
                              </NodeForceFailContext.Provider>
                            </NodeRecoverContext.Provider>
                          </NodeRetryContext.Provider>
                        </NodeEnabledContext.Provider>
                      </NodeLabelChangeContext.Provider>
                    </NodeResizeStartContext.Provider>
                  </NodeResizeContext.Provider>
                </NodeSelectionContext.Provider>
              </NodeStopContext.Provider>
            </NodeRunStoreProvider>
          </NodeRunControlStoreContext.Provider>
        </CanvasSelectionModeContext.Provider>
      </AssetRetentionContext.Provider>
      {quickEditorNode &&
        (quickEditorNode.data.videoRecreation || quickEditorNode.data.videoRecreationDraft) &&
        recreationDialogNodeId === quickEditorNode.id &&
        !referenceTargetId &&
        quickEditor}
      {quickEditorNode &&
        !quickEditorNode.data.videoRecreation &&
        !quickEditorNode.data.videoRecreationDraft && (
          <QuickEditorOverlay
            key={quickEditorNode.id}
            nodeId={quickEditorNode.id}
            canvasAreaRef={canvasAreaRef}
            hidden={
              draggingNodeIdsKey !== '[]' ||
              isDragSelectionActive ||
              contextMenu?.kind === 'selection' ||
              Boolean(referenceTargetId)
            }
          >
            {quickEditor}
          </QuickEditorOverlay>
        )}
      {nodes.length === 0 && !pendingUploads?.length && (
        <div className="canvas-welcome">
          <span className="canvas-kicker">工作流画布</span>
          <h2>从一个节点开始</h2>
          <p>上传资源、创建提示词节点，或从工作台打开另一张画布。</p>
          <div className="canvas-welcome-actions">
            <Button type="button" className="button button-primary" onClick={onRequestUpload}>
              <Upload size={15} aria-hidden="true" />
              上传资源
            </Button>
            <Button
              type="button"
              className="button button-secondary"
              onClick={() => handleAddGenerateNode('text')}
            >
              <FileText size={15} aria-hidden="true" />
              新建文字节点
            </Button>
            <Button type="button" className="button button-secondary" onClick={onOpenProjectHub}>
              <LayoutGrid size={15} aria-hidden="true" />
              打开工作台
            </Button>
          </div>
        </div>
      )}
      {videoImageRolePicker && (
        <VideoInputRolePicker
          target={videoImageRolePicker}
          videoMode={
            nodes.find((node) => node.id === videoImageRolePicker.connection.target)?.data.videoMode
          }
          onSelect={handleVideoImageRoleSelect}
          onClose={() => setVideoImageRolePicker(null)}
        />
      )}
      {currentContextMenu && (
        <CanvasContextMenu
          target={currentContextMenu}
          busy={currentContextMenu.kind === 'node' && isNodeBusy(currentContextMenu.node)}
          canDeleteNode={Boolean(onDeleteNode)}
          onRunNode={(node, target) => runNodeWithTrigger(node, target, 'context-menu')}
          onStopNode={onStopNode}
          runControlStore={nodeRunControlStore}
          onCenterNode={handleCenterNode}
          onNodeEnabledChange={onNodeEnabledChange}
          onDuplicateNode={onDuplicateNode}
          onDeleteNode={(nodeId) => onDeleteNode?.(nodeId)}
          onDeleteSelection={onDeleteSelection}
          onAddGenerateNode={onAddGenerateNode}
          onCreateVideoRecreation={
            onRecreateVideo ? (position) => onRecreateVideo(undefined, position) : undefined
          }
          onAddSelectionGenerateNode={onAddSelectionGenerateNode}
          onAddConnectedGenerateNode={onAddConnectedGenerateNode}
          onRequestUpload={onRequestUpload}
          onOpenRequestPrompt={onOpenRequestPrompt}
          onEditImage={onEditImage}
          onCreateGroup={onCreateGroup}
          onUndoCanvas={onUndoCanvas}
          onRedoCanvas={onRedoCanvas}
          onClearCanvas={onClearCanvas}
          onClearEmptyNodes={onClearEmptyNodes}
          clearCounts={clearCounts}
          canClearCanvas={
            canClearCanvas ?? (nodes.length > 0 || edges.length > 0 || groups.length > 0)
          }
          canUndo={canUndo}
          canRedo={canRedo}
          onFitView={handleFitView}
          onOpenSearch={onOpenSearch}
          onClose={handleContextMenuClose}
        />
      )}
    </section>
  );
  return (
    <CanvasPortContext.Provider value={portQueue}>
      <BatchOutputContext.Provider value={outputs}>{canvas}</BatchOutputContext.Provider>
    </CanvasPortContext.Provider>
  );
}

/** 视口坐标仅向组区域层广播，平移不重渲染画布全部节点和菜单。 */
function ViewportGroupLayer(props: Omit<ComponentProps<typeof CanvasGroupLayer>, 'viewport'>) {
  const viewport = useViewport();
  return <CanvasGroupLayer {...props} viewport={viewport} />;
}

/** 拖动节点触发左边缘 x 或底边缘 y 对齐时，在画布视口中渲染贯穿全屏的纵向/横向虚线。 */
function ViewportAlignmentGuideLayer({ store }: { store: AlignmentGuideStore }) {
  const guides = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const viewport = useViewport();
  if (!guides) return null;
  const verticalLeft =
    guides.verticalX !== null ? guides.verticalX * viewport.zoom + viewport.x : null;
  const horizontalTop =
    guides.horizontalY !== null ? guides.horizontalY * viewport.zoom + viewport.y : null;
  return (
    <div className="canvas-alignment-guide-layer" aria-hidden="true">
      {verticalLeft !== null && (
        <div
          className="canvas-alignment-guide-line is-vertical"
          data-testid="canvas-left-alignment-guide"
          style={{ left: `${verticalLeft}px` }}
        />
      )}
      {horizontalTop !== null && (
        <div
          className="canvas-alignment-guide-line is-horizontal"
          data-testid="canvas-bottom-alignment-guide"
          style={{ top: `${horizontalTop}px` }}
        />
      )}
    </div>
  );
}

/** 浮层跟随视口移动时复用输入控件，只在节点内容或参数变化时重渲染。 */
const MemoizedNodeQuickEditor = memo(NodeQuickEditor);

/** 快速编辑器 portal 所需的节点与画布引用。 */
type QuickEditorOverlayProps = {
  /** 节点拖动或框选期间保留表单状态，但不显示或测量浮层。 */
  hidden?: boolean;
  /** 当前编辑节点身份，几何从实时 DOM 读取，不与表单内容绑定。 */
  nodeId: string;
  /** 已按内容依赖缓存的参数表单。 */
  children: ReactNode;
  /** 用于约束浮层可见范围的画布容器引用。 */
  canvasAreaRef: RefObject<HTMLElement | null>;
};

/**
 * 在画布外层渲染输入面板，空间足够时宽度为节点的两倍，并跟随画布倍率缩放。
 * portal 避免被节点的 overflow 裁剪；碰撞检测使用屏幕像素，最终尺寸换回画布像素，
 * 使输入内容不影响节点外框；贴边时允许重叠节点，整卡过高时限制显示倍率以保留全部控件。
 */
function QuickEditorOverlay({
  nodeId,
  canvasAreaRef,
  children,
  hidden = false,
}: QuickEditorOverlayProps) {
  // 视口由 DOM 观察器跟踪；测量时读取最新倍率，不为每个缩放帧重建 React 订阅和监听器。
  const store = useStoreApi();
  const overlayRef = useRef<HTMLDivElement>(null);
  /** portal 宿主在客户端挂载后确定，服务端渲染阶段保持为空。 */
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);
  /** 当前编辑器视口坐标；完成首次测量前保持隐藏。 */
  const [layout, setLayout] = useState<QuickEditorLayout>({
    left: QUICK_EDITOR_VIEWPORT_MARGIN,
    top: QUICK_EDITOR_VIEWPORT_MARGIN,
    width: QUICK_EDITOR_FALLBACK_WIDTH,
    maxHeight: 420,
    scale: 1,
    placement: 'below',
    ready: false,
  });
  /** 记录实际触边位置与可用面板尺寸，仅在节点外侧布局中使用。 */
  const placementRef = useRef<QuickEditorPlacementState | null>(null);

  useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const host = canvasAreaRef.current?.closest<HTMLElement>('.app-shell') ?? document.body;
    setPortalHost((current) => (current === host ? current : host));
  }, [canvasAreaRef]);

  const measure = useCallback(() => {
    const viewportZoom = store.getState().transform[2];
    const canvas = canvasAreaRef.current;
    const overlay = overlayRef.current;
    const nodeElement = findReactFlowNodeElement(nodeId);
    if (
      !canvas ||
      !overlay ||
      !nodeElement ||
      !Number.isFinite(viewportZoom) ||
      viewportZoom <= 0
    ) {
      setLayout((current) => (current.ready ? { ...current, ready: false } : current));
      return;
    }

    const viewportWidth =
      Math.max(window.innerWidth || 0, document.documentElement.clientWidth || 0) ||
      QUICK_EDITOR_FALLBACK_WIDTH + QUICK_EDITOR_VIEWPORT_MARGIN * 2;
    const viewportHeight = Math.max(
      window.innerHeight || 0,
      document.documentElement.clientHeight || 0,
      480,
    );
    const canvasRect = canvas.getBoundingClientRect();
    const hasCanvasBounds = canvasRect.width > 0 && canvasRect.height > 0;
    const resourcePanel = canvas.closest('.app-shell')?.querySelector('.resource-panel');
    const resourcePanelRect = resourcePanel?.getBoundingClientRect();
    // 资源抽屉浮在画布上方；贴边面板须避开其可见列，不能让模型栏被盖住。
    const resourcePanelRight =
      resourcePanelRect && resourcePanelRect.width > 0 && resourcePanelRect.height > 0
        ? resourcePanelRect.right + QUICK_EDITOR_VIEWPORT_MARGIN
        : 0;
    const canvasLeft = hasCanvasBounds
      ? Math.max(QUICK_EDITOR_VIEWPORT_MARGIN, canvasRect.left + QUICK_EDITOR_VIEWPORT_MARGIN)
      : QUICK_EDITOR_VIEWPORT_MARGIN;
    const editorLeftBound = Math.max(canvasLeft, resourcePanelRight);
    const canvasRight = hasCanvasBounds
      ? Math.min(
          viewportWidth - QUICK_EDITOR_VIEWPORT_MARGIN,
          canvasRect.right - QUICK_EDITOR_VIEWPORT_MARGIN,
        )
      : viewportWidth - QUICK_EDITOR_VIEWPORT_MARGIN;
    const topbarBottom =
      canvas.closest('.app-shell')?.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0;
    const canvasTop = Math.max(
      topbarBottom + QUICK_EDITOR_VIEWPORT_MARGIN,
      hasCanvasBounds
        ? canvasRect.top + QUICK_EDITOR_VIEWPORT_MARGIN
        : QUICK_EDITOR_VIEWPORT_MARGIN,
    );
    const canvasBottom = hasCanvasBounds
      ? Math.min(
          viewportHeight - QUICK_EDITOR_VIEWPORT_MARGIN,
          canvasRect.bottom - QUICK_EDITOR_VIEWPORT_MARGIN,
        )
      : viewportHeight - QUICK_EDITOR_VIEWPORT_MARGIN;
    const boundedRight = Math.max(editorLeftBound, canvasRight);
    const boundedBottom = Math.max(canvasTop, canvasBottom);
    let maxHeight = Math.max(1, boundedBottom - canvasTop);
    // 矮窗口内编辑器可能盖住整个画面。保留一段可再次点击的媒体区域，沿用面板的限高缩放。
    const media = nodeElement
      .querySelector('.flow-node-preview .artifact-preview-node-media')
      ?.getBoundingClientRect();
    if (media?.height) {
      const visibleStrip = Math.min(48, media.height / 2);
      const room = Math.max(boundedBottom - media.top, media.bottom - canvasTop);
      maxHeight = Math.min(maxHeight, Math.max(1, room - visibleStrip));
    }
    const editor = overlay.firstElementChild as HTMLElement | null;
    // 完整内容含边框并预留 1px；大倍率时缩小整卡显示，不压缩固定输入区或滚动操作栏。
    const contentHeight =
      editor && editor.scrollHeight > 0
        ? editor.scrollHeight + editor.offsetHeight - editor.clientHeight + 1
        : QUICK_EDITOR_FALLBACK_HEIGHT;
    const editorScale = Math.min(viewportZoom, maxHeight / contentHeight);
    const nodeRect = nodeElement.getBoundingClientRect();
    const hasNodeBounds = nodeRect.width > 0 && nodeRect.height > 0;
    // 逻辑宽度只由画布几何决定；限高缩放不再反向改变工具栏换行和自然高度。
    // 节点过窄时用设计宽度保底，否则提示词输入框会被压到按钮都放不下。
    const designWidth = QUICK_EDITOR_FALLBACK_WIDTH * viewportZoom;
    const desiredWidth = hasNodeBounds ? Math.max(nodeRect.width * 2, designWidth) : designWidth;
    let width =
      (Math.min(desiredWidth, Math.max(1, boundedRight - editorLeftBound)) / viewportZoom) *
      editorScale;
    const nodeCenter = hasNodeBounds
      ? nodeRect.left + nodeRect.width / 2
      : (editorLeftBound + boundedRight) / 2;
    const getCenteredLeft = (editorWidth: number) =>
      clampQuickEditorValue(
        nodeCenter - editorWidth / 2,
        editorLeftBound,
        Math.max(editorLeftBound, boundedRight - editorWidth),
      );

    let left = getCenteredLeft(width);

    let top = canvasTop;
    let placement: QuickEditorLayout['placement'] = 'below';
    if (hasNodeBounds) {
      const floatingControlsRect = nodeElement
        .querySelector<HTMLElement>('.flow-node-floating-controls')
        ?.getBoundingClientRect();
      const topGap =
        floatingControlsRect && floatingControlsRect.height > 0
          ? Math.max(106, Math.ceil(nodeRect.top - floatingControlsRect.top) + 12)
          : 106;
      const resolved = getQuickEditorLayout({
        node: nodeRect,
        bounds: {
          left: editorLeftBound,
          right: boundedRight,
          top: canvasTop,
          bottom: boundedBottom,
        },
        zoom: viewportZoom,
        editorHeight: contentHeight * editorScale,
        editorWidth: width,
        topGap,
        previous: placementRef.current,
      });
      placementRef.current = resolved?.state ?? null;
      if (!resolved) {
        setLayout((current) => (current.ready ? { ...current, ready: false } : current));
        return;
      }
      ({ left, top, width, maxHeight, placement } = resolved);
    }

    const nextLayout: QuickEditorLayout = {
      left,
      top,
      width: width / editorScale,
      maxHeight: maxHeight / editorScale,
      scale: editorScale,
      placement,
      ready: true,
    };
    setLayout((current) =>
      current.left === nextLayout.left &&
      current.top === nextLayout.top &&
      current.width === nextLayout.width &&
      current.maxHeight === nextLayout.maxHeight &&
      current.scale === nextLayout.scale &&
      current.placement === nextLayout.placement &&
      current.ready === nextLayout.ready
        ? current
        : nextLayout,
    );
  }, [canvasAreaRef, nodeId, store]);

  useLayoutEffect(() => {
    if (!portalHost || hidden) return;
    let disposed = false;
    let frame: number | null = null;
    /** 同一帧的尺寸、DOM 和滚动通知共用一次测量，且在 React Flow 写完视口后读取。 */
    const update = () => {
      if (disposed || frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        if (!disposed) measure();
      });
    };

    // 首次定位仍在显示前同步完成；下一帧补测挂载后内容，避免浮层闪到错误位置。
    measure();
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);

    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    const canvas = canvasAreaRef.current;
    const nodeElement = findReactFlowNodeElement(nodeId);
    const overlay = overlayRef.current;
    if (canvas) resizeObserver?.observe(canvas);
    if (nodeElement) resizeObserver?.observe(nodeElement);
    if (overlay) resizeObserver?.observe(overlay);
    const resourcePanel = canvas?.closest('.app-shell')?.querySelector('.resource-panel');
    if (resourcePanel) resizeObserver?.observe(resourcePanel);

    const mutationObserver =
      typeof MutationObserver === 'undefined' ? null : new MutationObserver(update);
    if (mutationObserver && nodeElement) {
      mutationObserver.observe(nodeElement, {
        attributes: true,
        attributeFilter: ['class', 'style'],
      });
    }
    if (mutationObserver && overlay?.firstElementChild) {
      mutationObserver.observe(overlay.firstElementChild, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
    const viewportElement = canvas?.querySelector<HTMLElement>('.react-flow__viewport');
    if (viewportElement) {
      mutationObserver?.observe(viewportElement, {
        attributes: true,
        attributeFilter: ['style'],
      });
    }
    // 抽屉显隐是工作区直接子节点变化，不订阅画布子树或节点位置更新。
    const workspace = canvas?.closest('.workspace');
    if (workspace) mutationObserver?.observe(workspace, { childList: true });

    return () => {
      disposed = true;
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [canvasAreaRef, hidden, measure, nodeId, portalHost]);

  if (!portalHost) return null;

  const style: CSSProperties & { '--quick-editor-max-height': string } = {
    left: `${layout.left}px`,
    top: `${layout.top}px`,
    visibility: layout.ready ? 'visible' : 'hidden',
    width: `${layout.width}px`,
    transform: `scale(${layout.scale})`,
    transformOrigin: 'top left',
    '--quick-editor-max-height': `${layout.maxHeight}px`,
  };

  return createPortal(
    <div
      ref={overlayRef}
      className="quick-editor-overlay"
      hidden={hidden}
      inert={hidden || undefined}
      data-node-id={nodeId}
      data-placement={layout.placement}
      style={style}
    >
      {children}
    </div>,
    portalHost,
  );
}

/**
 * 按已测量的节点矩形寻找最上层主体；预览与松手共用，不在鼠标帧查询 DOM 布局。
 * @param nodeLookup React Flow 当前内部节点，包含绝对坐标、测量尺寸和显示层级。
 * @param point 未经网格取整的画布坐标，单位为画布像素。
 * @returns 指针所在的可连接节点；隐藏、未测量或矩形外的节点不参与。
 */
function findConnectionBodyNode(
  nodeLookup: ReadonlyMap<string, InternalNode>,
  point: { x: number; y: number },
): InternalNode | undefined {
  let hit: InternalNode | undefined;
  for (const node of nodeLookup.values()) {
    if (node.hidden || node.connectable === false) continue;
    const width = node.measured.width ?? node.width ?? 0;
    const height = node.measured.height ?? node.height ?? 0;
    const { x, y } = node.internals.positionAbsolute;
    if (
      width <= 0 ||
      height <= 0 ||
      point.x < x ||
      point.x > x + width ||
      point.y < y ||
      point.y > y + height
    )
      continue;
    if (!hit || node.internals.z >= hit.internals.z) hit = node;
  }
  return hit;
}

/**
 * 查找 React Flow 为节点生成的视口元素，兼容测试替身使用的 data-node-id。
 * @param nodeId 需要定位的画布节点 ID。
 * @returns 匹配的节点元素；尚未挂载时返回 null。
 */
function findReactFlowNodeElement(nodeId: string): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const elements = document.querySelectorAll<HTMLElement>('.react-flow__node');
  for (const element of elements) {
    if (element.dataset.id === nodeId || element.dataset.nodeId === nodeId) return element;
  }
  return null;
}

/**
 * 将编辑器坐标限制在画布可见边界内。
 * @param value 待约束的坐标值。
 * @param minimum 可见范围下限。
 * @param maximum 可见范围上限。
 * @returns 位于闭区间内的有限数值；非有限输入回退到下限。
 */
function clampQuickEditorValue(value: number, minimum: number, maximum: number) {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(Math.max(value, minimum), Math.max(minimum, maximum));
}
