import {
  ArrowDownLeft,
  ArrowUpRight,
  AudioLines,
  Camera,
  Check,
  ChevronDown,
  Circle,
  Clapperboard,
  Clock3,
  Download,
  FileText,
  Info,
  LayoutGrid,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Power,
  RefreshCw,
  Scissors,
  Square,
  Trash2,
  Upload,
  TriangleAlert,
  WandSparkles,
  X,
} from 'lucide-react';
import { Alert, Button as AntdButton, Dropdown, Popover, Tooltip, Typography } from 'antd';
import {
  useNodeConnections,
  useUpdateNodeInternals,
  useStore,
  type NodeProps,
  type ReactFlowState,
} from '@xyflow/react';
import {
  cloneElement,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type FocusEvent,
  type HTMLAttributes,
  type ReactNode,
  type ReactElement,
  type CSSProperties,
  type RefObject,
} from 'react';

import type {
  Asset,
  MidjourneyChangeAction,
  MidjourneyQuadrant,
  RunRecord,
  RunStatus,
  VideoMode,
} from '@multimodal-canvas/domain';
import {
  displayVideoMode,
  ImageOutputParameterError,
  resolveImageOutputParameters,
  isImageEditSourceNode,
  isMidjourneyModel,
  isVideoUpscaleModel,
  midjourneyModelAction,
  midjourneyQuadrants,
  readMidjourneySource,
  videoModeLabels,
} from '@multimodal-canvas/domain';
import {
  Button,
  Input,
  FilePicker,
  type FilePickerHandle,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  type ButtonProps,
} from '@multimodal-canvas/ui';
import type { AssetFlowNode } from '../canvas-utils';
import { videoGenerationPresentation, type ClientRunRecord } from '../run-update-utils';
import { serverClockNow } from '../server-clock';
import { isImeKeyboardEvent } from '../ime';
import { NodeHandles, videoInputRoleLabel } from '../NodeHandles';
import { BatchOutputHandles } from './BatchOutputHandles';
import { AssetPreview, type AssetPreviewLoadState } from './AssetPreview';
import { ArchivingVideoPreview } from './ArchivingVideoPreview';
import { AssetShareButton, resolveAssetShareVersion } from './AssetShareButton';
import { resolveOriginalImageAsset } from './image-thumbnail-cache';
import { summarizeConnectedVideoInputs } from './video-input-summary';
import type { VideoFrameSelection } from './video-recreation-frames';
import { downloadNodeAsset } from './node-asset-download';
import { useDownloadProgress } from './use-download-progress';
import { mediaIcons, mediaLabels, modeLabels, type ModelEntry } from './contracts';
import { NodeDurationBadge, useSharedNodeClock } from './NodeDurationBadge';
import { GenerationBatchViewContext } from './generation-batch-view';
import { getNodeInfoTimes } from './node-info';
import { useNodeHandleMotion } from './node-handle-motion';
import { useNodeRunRecord } from './node-run-context';
import {
  FailureDiagnostics,
  getArchiveFailureDetails,
  isUnknownVideoSubmission,
} from '../FailureDiagnostics';
import { formatAssetFileSize, resolveAssetFileSize } from './asset-file-size';
import {
  AssetRetentionContext,
  formatRetentionCountdown,
  formatRetentionDuration,
  getAssetRetention,
  useAssetExpiryClock,
} from './asset-retention';
import {
  CanvasPerformanceContext,
  CanvasPortContext,
  useNodeRenderDetail,
} from './canvas-render-detail';
import { NodeRunControlStoreContext, NodeStopContext, useNodeRunControl } from './node-run-control';
import { MobileWorkspacePanel, useMobileWorkspace } from './MobileWorkspacePanel';
import {
  NodeParameterSelect,
  groupModelsByCredential,
  modelOptionValue,
  parseModelOptionValue,
  type QuickOption,
} from './NodeQuickEditor';
import './asset-node.css';

/** 节点本体把点击修饰键交给画布，避免捕获阶段覆盖 React Flow 的多选。 */
export type NodeSelectionHandler = (data: AssetFlowNode['data'], event?: MouseEvent) => void;
export const NodeSelectionContext = createContext<NodeSelectionHandler | null>(null);
/** Tab 待框选、框选手势、引用选区菜单或多选期间暂停节点悬浮栏；默认保留单节点交互。 */
export const CanvasSelectionModeContext = createContext<boolean>(false);
/** 当前已打开输入编辑器的节点 ID；框选或全选状态不能代替实际编辑器状态。 */
export const NodeQuickEditorIdContext = createContext<string | null>(null);
/** 节点名称变更回调；由画布统一负责历史记录和持久化。 */
export type NodeLabelChangeHandler = (nodeId: string, label: string) => void;
export const NodeLabelChangeContext = createContext<NodeLabelChangeHandler | null>(null);
export type NodeResizeHandler = (nodeId: string, width: number, height: number) => void;
export const NodeResizeContext = createContext<NodeResizeHandler | null>(null);
export type NodeResizeStartHandler = (nodeId: string) => void;
export const NodeResizeStartContext = createContext<NodeResizeStartHandler | null>(null);
export type NodeRetryHandler = (nodeId: string) => void | Promise<void>;
export const NodeRetryContext = createContext<NodeRetryHandler | null>(null);
/** 视频任务失败后查询原上游任务，不创建新的生成请求。 */
export type NodeRecoverHandler = (nodeId: string) => void | Promise<void>;
export const NodeRecoverContext = createContext<NodeRecoverHandler | null>(null);
/** 强行将卡住的活动任务标记为失败以解锁卡片，不取消上游任务或退款。 */
export type NodeForceFailHandler = (nodeId: string) => void | Promise<void>;
export const NodeForceFailContext = createContext<NodeForceFailHandler | null>(null);
export type NodeEnabledHandler = (nodeId: string, enabled: boolean) => void;
export const NodeEnabledContext = createContext<NodeEnabledHandler | null>(null);
/** 删除指定节点；画布负责确认、关联边清理、撤销记录及持久化。 */
export type NodeDeleteHandler = (nodeId: string) => void;
/** 供节点顶部操作栏调用画布统一的删除行为。 */
export const NodeDeleteContext = createContext<NodeDeleteHandler | null>(null);
/** 手动内容替换交由画布完成上传、历史记录与持久化；失败拒绝 Promise。 */
export type NodeContentHandlers = {
  upload: (nodeId: string, file: File, onProgress: (value: number) => void) => Promise<void>;
  saveText: (nodeId: string, text: string) => Promise<void>;
};
/** 节点内容写入能力，只在已加载的项目画布中提供。 */
export const NodeContentContext = createContext<NodeContentHandlers | null>(null);
/**
 * “修改图片”入口。回调携带来源节点 ID，由画布层创建引用当前图片的草稿节点；
 * 用户手动生成前不提交运行，来源节点本身不会被覆盖。
 */
export type NodeImageEditHandler = (nodeId: string) => void;
export const NodeImageEditContext = createContext<NodeImageEditHandler | null>(null);
export type NodeMediaDerivationHandler = (
  nodeId: string,
  asset: Asset,
  signal: AbortSignal,
) => Promise<void>;
export type NodeVideoFrameHandler = (
  nodeId: string,
  asset: Asset,
  signal: AbortSignal,
  selection: VideoFrameSelection,
) => Promise<void>;
export type AudioTrimRange = { startMs: number; endMs: number };
export type NodeAudioTrimHandler = (
  nodeId: string,
  asset: Asset,
  signal: AbortSignal,
  range: AudioTrimRange,
) => Promise<void>;
export const NodeMediaDerivationContext = createContext<{
  splitImage?: NodeMediaDerivationHandler;
  captureFrame?: NodeVideoFrameHandler;
  extractAudio?: NodeMediaDerivationHandler;
  trimAudio?: NodeAudioTrimHandler;
} | null>(null);

const mediaDerivationMessages = {
  splitImage: {
    loading: '正在拆图并上传…',
    failure: '拆图失败，请重试',
    sourceChanged: '原图版本已变化，请重新拆图',
  },
  captureFrame: {
    loading: '正在截图…',
    failure: '截图失败，请重试',
    sourceChanged: '原视频已变化，请重新截图',
  },
  extractAudio: {
    loading: '正在分离音频…',
    failure: '分离音频失败，请重试',
    sourceChanged: '原视频已变化，请重新分离音频',
  },
};
type MediaDerivationKind = keyof typeof mediaDerivationMessages;

export type NodeMidjourneyActionItem = {
  action: MidjourneyChangeAction;
  index: MidjourneyQuadrant;
  modelAlias?: string;
  credentialId?: string;
};

export type NodeMidjourneyActionInput = {
  sourceNodeId: string;
  items: NodeMidjourneyActionItem[];
  repeatCount?: number;
  originTaskId: string;
  credentialId?: string;
  sourceAssetId?: string;
  sourceAssetVersion?: number;
};

/** 按动作类型与象限（先 U1–U4、后 V1–V4）去重并排序 Midjourney 批量操作项。 */
export function sortMidjourneyActionItems(
  items: readonly NodeMidjourneyActionItem[],
): NodeMidjourneyActionItem[] {
  const seen = new Set<string>();
  const unique: NodeMidjourneyActionItem[] = [];
  for (const item of items) {
    const key = `${item.action}:${item.index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({
      action: item.action,
      index: item.index,
      ...(item.modelAlias ? { modelAlias: item.modelAlias } : {}),
      ...(item.credentialId ? { credentialId: item.credentialId } : {}),
    });
  }
  return unique.sort((left, right) => {
    if (left.action !== right.action) return left.action === 'upscale' ? -1 : 1;
    return left.index - right.index;
  });
}

export type NodeMidjourneyActionContextValue = {
  models: readonly ModelEntry[];
  onAction: (input: NodeMidjourneyActionInput) => Promise<void> | void;
};

export const NodeMidjourneyActionContext = createContext<NodeMidjourneyActionContextValue | null>(
  null,
);

export type ResolvedNodeMidjourneyActions =
  | {
      mode: 'grid';
      originTaskId: string;
      credentialId?: string;
      sourceAssetId?: string;
      sourceAssetVersion?: number;
      upscaleModel?: ModelEntry;
      variationModel?: ModelEntry;
    }
  | {
      mode: 'quadrant';
      index: MidjourneyQuadrant;
      originTaskId: string;
      credentialId?: string;
      sourceAssetId?: string;
      sourceAssetVersion?: number;
      upscaleModel?: ModelEntry;
      variationModel?: ModelEntry;
    };

type StoredMjModelSelection = { id: string; credentialId?: string };
const MJ_ACTION_MODEL_STORAGE_PREFIX = 'mc_mj_action_model_';

function readStoredMjActionModel(
  action: MidjourneyChangeAction,
): StoredMjModelSelection | undefined {
  try {
    const raw = window.localStorage.getItem(`${MJ_ACTION_MODEL_STORAGE_PREFIX}${action}`);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as { id?: unknown }).id !== 'string'
    ) {
      return undefined;
    }
    const id = (parsed as { id: string }).id.trim();
    if (!id) return undefined;
    const credentialId =
      typeof (parsed as { credentialId?: unknown }).credentialId === 'string' &&
      (parsed as { credentialId: string }).credentialId.trim()
        ? (parsed as { credentialId: string }).credentialId.trim()
        : undefined;
    return { id, ...(credentialId ? { credentialId } : {}) };
  } catch {
    return undefined;
  }
}

function writeStoredMjActionModel(
  action: MidjourneyChangeAction,
  selection: StoredMjModelSelection | undefined,
): void {
  try {
    const key = `${MJ_ACTION_MODEL_STORAGE_PREFIX}${action}`;
    if (!selection) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, JSON.stringify(selection));
  } catch {
    // 忽略存储受限或隐私模式错误
  }
}

function formatModelUnavailableReason(reason?: string): string {
  switch (reason?.trim()) {
    case 'missing_pricing':
      return '未同步定价或计费不兼容';
    case 'missing_profile':
      return '未声明图片端点';
    case 'model_disabled':
      return '模型已停用';
    case 'model_maintenance':
      return '维护中';
    case 'invalid_model_id':
      return '模型 ID 无效';
    default:
      return reason?.trim() || '未同步或暂不可用';
  }
}

function buildMidjourneyModelOptions(
  models: readonly ModelEntry[],
  action: MidjourneyChangeAction,
): QuickOption[] {
  if (models.length === 0) return [{ value: '', label: '暂无可用模型', disabled: true }];
  const toOption = (model: ModelEntry, groupLabel: string): QuickOption => {
    const groupText = model.group ?? model.credentialLabel ?? '未知分组';
    const maintenance = Boolean(
      model.maintenance || model.unavailableReason === 'model_maintenance',
    );
    return {
      value: modelOptionValue({
        modelAlias: model.id,
        credentialId: model.credentialId,
      }),
      label: model.name,
      searchText: model.id,
      trailingLabel: model.group ?? model.credentialLabel,
      groupLabel,
      filterGroup: groupText,
      ...(model.recommended ? { recommended: true } : {}),
      ...(maintenance ? { maintenance: true, disabled: true } : {}),
      ...(model.pricingSummary ? { pricingSummary: model.pricingSummary } : {}),
      ...(model.available === false
        ? { description: formatModelUnavailableReason(model.unavailableReason) }
        : {}),
    };
  };

  const options: QuickOption[] = [];
  const actionMatched: ModelEntry[] = [];
  const remaining: ModelEntry[] = [];
  for (const model of models) {
    if (midjourneyModelAction(model.id, model.capabilities) === action) {
      actionMatched.push(model);
    } else {
      remaining.push(model);
    }
  }
  const preferredGroupLabel = action === 'upscale' ? '推荐放大模型' : '推荐变体模型';
  for (const model of actionMatched) {
    options.push(toOption(model, preferredGroupLabel));
  }
  for (const group of groupModelsByCredential(remaining)) {
    for (const model of group.models) {
      options.push(toOption(model, group.label));
    }
  }
  return options.length > 0 ? options : [{ value: '', label: '暂无可用模型', disabled: true }];
}

const MJ_VARIATION_REPEAT_COUNT_OPTIONS = [1, 2, 3, 4].map((count) => ({
  value: count,
  label: `每项 ${count} 份`,
}));

const MidjourneyFloatingCards = memo(function MidjourneyFloatingCards({
  mode,
  quadrantIndex,
  style,
  disabled,
  upscaleOptions,
  variationOptions,
  upscaleModelValue,
  variationModelValue,
  upscaleQuadrants,
  variationQuadrants,
  variationRepeatCount,
  onSelectModel,
  onToggleQuadrant,
  onToggleAllQuadrants,
  onVariationRepeatCountChange,
  onModelMenuOpenChange,
  onSubmitCard,
}: {
  mode: 'grid' | 'quadrant';
  quadrantIndex?: MidjourneyQuadrant;
  style: CSSProperties;
  disabled: boolean;
  upscaleOptions: QuickOption[];
  variationOptions: QuickOption[];
  upscaleModelValue?: string;
  variationModelValue?: string;
  upscaleQuadrants: readonly MidjourneyQuadrant[];
  variationQuadrants: readonly MidjourneyQuadrant[];
  variationRepeatCount: number;
  onSelectModel: (action: MidjourneyChangeAction, optionValue: string | undefined) => void;
  onToggleQuadrant: (action: MidjourneyChangeAction, quadrant: MidjourneyQuadrant) => void;
  onToggleAllQuadrants: (action: MidjourneyChangeAction) => void;
  onVariationRepeatCountChange: (count: number) => void;
  onModelMenuOpenChange: (action: MidjourneyChangeAction, open: boolean) => void;
  onSubmitCard: (action: MidjourneyChangeAction) => void;
}) {
  const upscaleTargets = mode === 'grid' ? upscaleQuadrants : quadrantIndex ? [quadrantIndex] : [];
  const variationTargets =
    mode === 'grid' ? variationQuadrants : quadrantIndex ? [quadrantIndex] : [];
  const allCardUpscaleSelected = upscaleQuadrants.length === midjourneyQuadrants.length;
  const allCardVariationSelected = variationQuadrants.length === midjourneyQuadrants.length;
  const variationTotalTasks = variationTargets.length * variationRepeatCount;

  return (
    <div
      className="flow-node-mj-floating-dock nodrag nopan nowheel"
      style={style}
      role="group"
      aria-label="Midjourney 放大与变体悬浮卡片"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <section className="flow-node-mj-card" role="region" aria-label="Midjourney 放大卡片">
        <div className="flow-node-mj-card-header">
          <span className="flow-node-mj-card-title">放大（U）</span>
          {mode === 'grid' && (
            <button
              type="button"
              className="flow-node-mj-card-toggle"
              disabled={disabled}
              aria-label={allCardUpscaleSelected ? '取消全选卡片放大' : '全选卡片放大 U1-U4'}
              onClick={() => onToggleAllQuadrants('upscale')}
            >
              {allCardUpscaleSelected ? '取消全选' : '全选'}
            </button>
          )}
        </div>
        <div className="flow-node-mj-card-field">
          <NodeParameterSelect
            label="放大模型"
            value={upscaleModelValue}
            options={upscaleOptions}
            onChange={(value) => onSelectModel('upscale', value || undefined)}
            onOpenChange={(open) => onModelMenuOpenChange('upscale', open)}
            className="flow-node-mj-card-model-select"
            placement="bottomLeft"
            optionLayout="two-column"
            searchable
            groupFilterable
            searchPlaceholder="搜索模型名称或分组..."
            disabled={disabled}
          />
        </div>
        {mode === 'grid' ? (
          <div className="flow-node-mj-card-action-row">
            {midjourneyQuadrants.map((quadrant) => {
              const active = upscaleQuadrants.includes(quadrant);
              return (
                <button
                  key={`card-U${quadrant}`}
                  type="button"
                  className={`flow-node-mj-card-btn${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  aria-label={`卡片放大 U${quadrant}`}
                  disabled={disabled}
                  onClick={() => onToggleQuadrant('upscale', quadrant)}
                >
                  {`U${quadrant}`}
                </button>
              );
            })}
            <button
              type="button"
              className="flow-node-mj-card-submit"
              aria-label="生成放大"
              disabled={disabled || !upscaleModelValue || upscaleTargets.length === 0}
              onClick={() => onSubmitCard('upscale')}
            >
              {upscaleTargets.length > 0 ? `生成 (${upscaleTargets.length})` : '生成'}
            </button>
          </div>
        ) : (
          <div className="flow-node-mj-card-action-row is-quadrant">
            <span className="flow-node-mj-card-target">{`当前图片：U${quadrantIndex}`}</span>
            <button
              type="button"
              className="flow-node-mj-card-submit"
              aria-label="生成放大"
              disabled={disabled || !upscaleModelValue || upscaleTargets.length === 0}
              onClick={() => onSubmitCard('upscale')}
            >
              {upscaleTargets.length > 0 ? `生成 (${upscaleTargets.length})` : '生成'}
            </button>
          </div>
        )}
      </section>

      <section className="flow-node-mj-card" role="region" aria-label="Midjourney 变体卡片">
        <div className="flow-node-mj-card-header">
          <span className="flow-node-mj-card-title">变体（V）</span>
          <div className="flow-node-mj-card-header-actions">
            <select
              className="flow-node-mj-native-select flow-node-mj-card-count"
              aria-label="变体份数"
              value={String(variationRepeatCount)}
              disabled={disabled}
              onChange={(event) => onVariationRepeatCountChange(Number(event.currentTarget.value))}
            >
              {MJ_VARIATION_REPEAT_COUNT_OPTIONS.map((option) => (
                <option key={option.value} value={String(option.value)}>
                  {option.label}
                </option>
              ))}
            </select>
            {mode === 'grid' && (
              <button
                type="button"
                className="flow-node-mj-card-toggle"
                disabled={disabled}
                aria-label={allCardVariationSelected ? '取消全选卡片变体' : '全选卡片变体 V1-V4'}
                onClick={() => onToggleAllQuadrants('variation')}
              >
                {allCardVariationSelected ? '取消全选' : '全选'}
              </button>
            )}
          </div>
        </div>
        <div className="flow-node-mj-card-field">
          <NodeParameterSelect
            label="变体模型"
            value={variationModelValue}
            options={variationOptions}
            onChange={(value) => onSelectModel('variation', value || undefined)}
            onOpenChange={(open) => onModelMenuOpenChange('variation', open)}
            className="flow-node-mj-card-model-select"
            placement="bottomLeft"
            optionLayout="two-column"
            searchable
            groupFilterable
            searchPlaceholder="搜索模型名称或分组..."
            disabled={disabled}
          />
        </div>
        {mode === 'grid' ? (
          <div className="flow-node-mj-card-action-row">
            {midjourneyQuadrants.map((quadrant) => {
              const active = variationQuadrants.includes(quadrant);
              return (
                <button
                  key={`card-V${quadrant}`}
                  type="button"
                  className={`flow-node-mj-card-btn${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  aria-label={`卡片变体 V${quadrant}`}
                  disabled={disabled}
                  onClick={() => onToggleQuadrant('variation', quadrant)}
                >
                  {`V${quadrant}`}
                </button>
              );
            })}
            <button
              type="button"
              className="flow-node-mj-card-submit"
              aria-label="生成变体"
              disabled={disabled || !variationModelValue || variationTargets.length === 0}
              onClick={() => onSubmitCard('variation')}
            >
              {variationTotalTasks > 0 ? `生成 (${variationTotalTasks})` : '生成'}
            </button>
          </div>
        ) : (
          <div className="flow-node-mj-card-action-row is-quadrant">
            <span className="flow-node-mj-card-target">{`当前图片：V${quadrantIndex}`}</span>
            <button
              type="button"
              className="flow-node-mj-card-submit"
              aria-label="生成变体"
              disabled={disabled || !variationModelValue || variationTargets.length === 0}
              onClick={() => onSubmitCard('variation')}
            >
              {variationTotalTasks > 0 ? `生成 (${variationTotalTasks})` : '生成'}
            </button>
          </div>
        )}
      </section>
    </div>
  );
});

function listMidjourneySelectableModels(
  models: readonly ModelEntry[],
  action: MidjourneyChangeAction,
  preferredCredentialId?: string,
): ModelEntry[] {
  const imageOrMj = models.filter(
    (model) =>
      model.mediaTypes.includes('image') ||
      midjourneyModelAction(model.id, model.capabilities) !== undefined ||
      isMidjourneyModel(model.id),
  );
  const pool = imageOrMj.length > 0 ? imageOrMj : [...models];
  const rank = (model: ModelEntry) => {
    const detected = midjourneyModelAction(model.id, model.capabilities);
    const actionScore =
      detected === action ? 40 : detected !== undefined || isMidjourneyModel(model.id) ? 20 : 0;
    const availableScore = model.available !== false ? 8 : 0;
    const mediaScore = model.mediaTypes.includes('image') ? 4 : 0;
    const credScore = preferredCredentialId && model.credentialId === preferredCredentialId ? 2 : 0;
    return actionScore + availableScore + mediaScore + credScore;
  };
  return [...pool].sort((left, right) => rank(right) - rank(left));
}

function findMidjourneyActionModel(
  models: readonly ModelEntry[],
  action: MidjourneyChangeAction,
  preferredCredentialId?: string,
): ModelEntry | undefined {
  const candidates = models.filter(
    (model) => midjourneyModelAction(model.id, model.capabilities) === action,
  );
  if (candidates.length === 0) return undefined;
  const score = (model: ModelEntry) =>
    (model.available !== false ? 4 : 0) +
    (model.mediaTypes.includes('image') ? 2 : 0) +
    (preferredCredentialId && model.credentialId === preferredCredentialId ? 1 : 0);
  return [...candidates].sort((left, right) => score(right) - score(left))[0];
}

/** 解析节点当前可执行的 Midjourney U/V 放大与变体能力（支持四宫格原图与拆图后的单图子节点）。 */
export function resolveNodeMidjourneyActions(
  data: AssetFlowNode['data'],
  run?: RunRecord,
  knownAsset?: Asset,
  models: readonly ModelEntry[] = [],
): ResolvedNodeMidjourneyActions | undefined {
  if (data.mediaType !== 'image' || knownAsset?.status === 'archived') return undefined;
  if (data.mode === 'source') {
    const source = readMidjourneySource(data);
    if (!source) return undefined;
    return {
      mode: 'quadrant',
      index: source.index,
      originTaskId: source.originTaskId,
      ...(source.credentialId ? { credentialId: source.credentialId } : {}),
      ...(data.assetId ? { sourceAssetId: data.assetId } : {}),
      upscaleModel: findMidjourneyActionModel(models, 'upscale', source.credentialId),
      variationModel: findMidjourneyActionModel(models, 'variation', source.credentialId),
    };
  }
  const result = data.resultAsset;
  if (
    data.manualOutput ||
    (data.runStatus !== undefined && data.runStatus !== 'succeeded') ||
    !result?.version
  ) {
    return undefined;
  }
  const matches = (asset: typeof result | undefined) =>
    asset?.assetId === result.assetId && asset.version === result.version;
  const runOwnsResult = Boolean(
    run && (matches(run.result?.asset) || run.result?.imageAssets?.some(matches)),
  );
  const effectiveModelAlias = runOwnsResult ? run?.modelAlias : data.modelAlias;
  const mjResultAction = runOwnsResult ? run?.result?.midjourneyAction : undefined;
  if (mjResultAction === 'UPSCALE' || midjourneyModelAction(effectiveModelAlias) === 'upscale') {
    return undefined;
  }
  if (
    mjResultAction !== 'IMAGINE' &&
    mjResultAction !== 'VARIATION' &&
    !isMidjourneyModel(effectiveModelAlias)
  ) {
    return undefined;
  }
  const rawTaskId = runOwnsResult
    ? ((run as (RunRecord & { platformJobId?: string }) | undefined)?.platformJobId ??
      run?.providerJob?.platformJobId ??
      data.upstreamTaskId)
    : !run
      ? data.upstreamTaskId
      : undefined;
  const originTaskId = typeof rawTaskId === 'string' && rawTaskId.trim() ? rawTaskId.trim() : '';
  if (!originTaskId) return undefined;
  const credentialId =
    (runOwnsResult ? run?.snapshot.credentialId : undefined) ?? data.credentialId;
  return {
    mode: 'grid',
    originTaskId,
    ...(credentialId ? { credentialId } : {}),
    ...(result.assetId ? { sourceAssetId: result.assetId } : {}),
    ...(result.version ? { sourceAssetVersion: result.version } : {}),
    upscaleModel: findMidjourneyActionModel(models, 'upscale', credentialId),
    variationModel: findMidjourneyActionModel(models, 'variation', credentialId),
  };
}

/** 解析当前回显，供截帧操作核对来源。 */
export function resolveNodePreviewAsset(data: AssetFlowNode['data']): Asset | undefined {
  const displayedResultAsset =
    !data.manualOutput && (data.runStatus === undefined || data.runStatus === 'succeeded')
      ? data.resultAsset
      : undefined;
  const resultPreviewAsset = displayedResultAsset
    ? ({
        id: displayedResultAsset.assetId,
        name: `${data.label}结果`,
        mediaType: data.mediaType,
        mimeType: displayedResultAsset.mimeType ?? data.mimeType ?? 'application/octet-stream',
        sizeBytes: displayedResultAsset.sizeBytes ?? 0,
        latestVersion: displayedResultAsset.version,
        status: 'ready',
        // 旧记录可能带有指向最新版的通用地址，恢复时仍须使用该次生成的固定版本。
        contentUrl:
          !displayedResultAsset.contentUrl ||
          displayedResultAsset.contentUrl === getResultAssetContentUrl(displayedResultAsset.assetId)
            ? getResultAssetContentUrl(displayedResultAsset.assetId, displayedResultAsset.version)
            : displayedResultAsset.contentUrl,
        tags: [],
      } satisfies Asset)
    : undefined;
  const recreationSource = data.videoRecreation?.source;
  const recreationSourcePreviewAsset =
    data.mediaType === 'video' && recreationSource && !resultPreviewAsset
      ? ({
          id: recreationSource.assetId,
          name: recreationSource.name,
          mediaType: 'video',
          mimeType: videoMimeTypeFromFilename(recreationSource.name),
          sizeBytes: 0,
          latestVersion: recreationSource.assetVersion,
          status: 'ready',
          contentUrl: getResultAssetContentUrl(
            recreationSource.assetId,
            recreationSource.assetVersion,
          ),
          tags: [],
        } satisfies Asset)
      : undefined;
  return (
    resultPreviewAsset ??
    recreationSourcePreviewAsset ??
    (data.assetId && data.contentUrl
      ? ({
          id: data.assetId,
          name: data.label,
          mediaType: data.mediaType,
          mimeType: data.mimeType ?? 'application/octet-stream',
          sizeBytes: 0,
          status: 'ready',
          contentUrl: data.contentUrl,
          tags: [],
        } satisfies Asset)
      : undefined)
  );
}

/** 试听、裁剪和写入前的复查必须对应同一音频版本。 */
export function resolveNodeTrimAudio(
  asset: Asset | undefined,
  knownAsset?: Asset,
): Asset | undefined {
  if (
    asset?.mediaType !== 'audio' ||
    !asset.contentUrl ||
    asset.status !== 'ready' ||
    knownAsset?.status === 'archived'
  )
    return undefined;
  const version =
    resolveAssetShareVersion(asset) ??
    (knownAsset?.id === asset.id && knownAsset.contentUrl === asset.contentUrl
      ? resolveAssetShareVersion(knownAsset)
      : undefined);
  if (!version) return undefined;
  const contentUrl = getResultAssetContentUrl(asset.id, version);
  if (!contentUrl) return undefined;
  return { ...asset, latestVersion: version, contentUrl };
}

/** 只拆当前生成回显的固定版本，模型身份优先使用该产物所属的运行记录。 */
export function resolveNodeSplitImage(
  data: AssetFlowNode['data'],
  run?: RunRecord,
  knownAsset?: Asset,
): Asset | undefined {
  const result = data.resultAsset;
  if (
    data.mediaType !== 'image' ||
    data.manualOutput ||
    (data.runStatus !== undefined && data.runStatus !== 'succeeded') ||
    !result?.version ||
    knownAsset?.status === 'archived'
  )
    return undefined;
  const matches = (asset: typeof result | undefined) =>
    asset?.assetId === result.assetId && asset.version === result.version;
  const runOwnsResult = matches(run?.result?.asset) || run?.result?.imageAssets?.some(matches);
  const effectiveModelAlias = runOwnsResult ? run?.modelAlias : data.modelAlias;
  if (
    (runOwnsResult && (run?.result?.imageAssets?.length ?? 0) > 1) ||
    (runOwnsResult && run?.result?.midjourneyAction === 'UPSCALE') ||
    midjourneyModelAction(effectiveModelAlias) === 'upscale'
  ) {
    return undefined;
  }
  if (!isMidjourneyModel(effectiveModelAlias)) return undefined;
  const contentUrl = getResultAssetContentUrl(result.assetId, result.version);
  if (!contentUrl) return undefined;
  const sameVersion = knownAsset?.latestVersion === result.version ? knownAsset : undefined;
  return {
    id: result.assetId,
    name: `${data.label}结果`,
    mediaType: 'image',
    mimeType:
      result.mimeType ?? sameVersion?.mimeType ?? data.mimeType ?? 'application/octet-stream',
    sizeBytes: result.sizeBytes ?? sameVersion?.sizeBytes ?? 0,
    latestVersion: result.version,
    status: 'ready',
    contentUrl,
    tags: [],
  };
}
/** 从当前视频回显创建独立复刻草稿；不覆盖来源，不触发模型调用。 */
export const NodeVideoRecreationContext = createContext<((nodeId: string) => void) | null>(null);
/**
 * 打开节点的只读「生成提示词」入口。
 *
 * 与节点输入编辑入口分开：它只展示该节点本次执行真正发送的请求文本，
 * 不修改节点内容，也不触发拖拽、重命名或媒体预览。
 */
export type NodePromptHandler = (nodeId: string) => void;
export const NodePromptContext = createContext<NodePromptHandler | null>(null);

type NodePresentationState = 'empty' | 'running' | 'failed' | 'cancelled' | 'preview' | 'missing';

/** 手机动作已在抽屉中显示名称，不再由触摸触发悬浮说明。 */
const MobileNodeActionsContext = createContext(false);

/** 桌面保留原悬浮栏，手机只在卡片内放置一个明确的操作入口。 */
function NodeActionsContainer({
  mobile,
  open,
  onOpenChange,
  label,
  controlsRef,
  style,
  inlineEditing,
  children,
}: {
  mobile: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  label: string;
  controlsRef: RefObject<HTMLDivElement | null>;
  style: CSSProperties;
  inlineEditing?: boolean;
  children: ReactNode;
}) {
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(true);
  useEffect(() => {
    if (!mobile || !open) return;
    const frame = requestAnimationFrame(() => {
      document
        .getElementById(panelId)
        ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [mobile, open, panelId]);
  if (!mobile) {
    return (
      <div
        ref={controlsRef}
        className="flow-node-header flow-node-floating-controls"
        style={style}
        role="group"
        aria-label={`节点操作：${label}`}
        aria-disabled={false}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    );
  }
  return (
    <div
      className="flow-node-mobile-controls nodrag nopan nowheel"
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <AntdButton
        ref={triggerRef}
        className="flow-node-mobile-trigger"
        style={style}
        icon={<MoreHorizontal size={22} aria-hidden="true" />}
        aria-label={`节点操作：${label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          restoreFocus.current = true;
          onOpenChange(true);
        }}
      />
      {(!inlineEditing || open) && (
        <MobileWorkspacePanel
          mobile
          open={open}
          title={`节点操作：${label}`}
          id={panelId}
          kind="menu"
          onClose={() => {
            restoreFocus.current = true;
            onOpenChange(false);
          }}
          restoreFocusRef={restoreFocus.current ? triggerRef : undefined}
        >
          <MobileNodeActionsContext.Provider value>
            <div
              className="flow-node-floating-controls flow-node-mobile-actions"
              role="group"
              aria-label={`节点操作：${label}`}
              onClickCapture={(event) => {
                // 进入画布编辑或外部对话框前收起抽屉；分享和信息仍在当前层级操作。
                if (
                  (event.target as Element).closest(
                    '.flow-node-prompt-button, .flow-node-edit-image-button, .flow-node-recreate-video-button, .flow-node-delete-button',
                  ) &&
                  !(event.target as Element).closest('button:disabled')
                ) {
                  restoreFocus.current = false;
                  onOpenChange(false);
                }
              }}
            >
              {children}
            </div>
          </MobileNodeActionsContext.Provider>
        </MobileWorkspacePanel>
      )}
    </div>
  );
}

/**
 * 悬浮栏图标旁的功能简述，始终与图标一起显示。
 * @param children 简短中文功能名。
 */
function NodeFloatingActionLabel({ children }: { children: ReactNode }) {
  return <span className="flow-node-action-label">{children}</span>;
}

/** 直接附着原操作元素，说明浮层不增加影响拖动命中的 DOM 包裹层。 */
function NodeFloatingHint({
  description,
  children,
}: {
  description: string;
  children: ReactElement<HTMLAttributes<HTMLElement>>;
}) {
  const mobile = useContext(MobileNodeActionsContext);
  const [open, setOpen] = useState(false);

  /** Modal 会在 effect 内恢复焦点；延后更新说明，避免库的 focus trigger 同步 flush。 */
  const updateFocus = (event: FocusEvent<HTMLElement>) => {
    const element = event.currentTarget;
    queueMicrotask(() => {
      if (!element.isConnected) return;
      setOpen(element.ownerDocument.activeElement === element);
    });
  };

  if (mobile) return children;

  return (
    <Tooltip
      title={description}
      trigger={['hover']}
      open={open}
      onOpenChange={setOpen}
      placement="top"
      destroyOnHidden
      getPopupContainer={() => document.body}
      styles={{ root: { pointerEvents: 'none' } }}
    >
      {cloneElement(children, {
        onFocus: (event) => {
          children.props.onFocus?.(event);
          updateFocus(event);
        },
        onBlur: (event) => {
          children.props.onBlur?.(event);
          updateFocus(event);
        },
      })}
    </Tooltip>
  );
}

/** title 只用于功能说明；原生禁用、可访问名与拖动事件原样透传给按钮。 */
function NodeFloatingActionButton({ title, ...props }: ButtonProps & { title: string }) {
  return (
    <NodeFloatingHint description={title}>
      <Button {...props} variant="ghost" />
    </NodeFloatingHint>
  );
}

/**
 * 节点是否处于进行中的运行状态。
 *
 * 只有这些节点需要递增显示已用时间，因此共享时钟按此订阅。
 *
 * @param status 节点当前运行状态。
 * @returns 排队、准备、运行、处理或取消请求中时为 true。
 */
/** 已提交上游的任务超过 8900 秒仍无终态（死任务）才开放强行中断。 */
export const FORCE_FAIL_STALE_TIMEOUT_MS = 8900 * 1000;

function isNodeRunning(status: RunStatus | undefined): boolean {
  return (
    status === 'queued' ||
    status === 'preparing' ||
    status === 'running' ||
    status === 'processing' ||
    status === 'archiving' ||
    status === 'cancel_requested'
  );
}

/** 只有切入和切出编辑器的节点需要刷新内容，其他节点复用原有子树。 */
export function AssetNode(props: NodeProps<AssetFlowNode>) {
  const editorId = useContext(NodeQuickEditorIdContext);
  // 断点变化需要穿透节点内容的 memo。否则 React Flow 复用节点实例时，
  // 桌面/移动切换会继续显示旧的操作入口。
  const mobile = useMobileWorkspace();
  return <AssetNodeContent {...props} editing={editorId === props.id} mobile={mobile} />;
}

/** 展示节点占位或产物；生成节点的控制栏悬浮在内容上方，不参与尺寸计算。 */
const AssetNodeContent = memo(function AssetNodeContent({
  editing,
  mobile,
  id,
  data,
  selected,
  dragging,
  positionAbsoluteX,
  positionAbsoluteY,
  width,
  height,
}: NodeProps<AssetFlowNode> & { editing: boolean; mobile: boolean }) {
  const setHandleExpanded = useNodeHandleMotion(id);
  const [mobileActionsOpen, setMobileActionsOpen] = useState(false);
  const largeCanvas = useContext(CanvasPerformanceContext);
  const portQueue = useContext(CanvasPortContext);
  const selectionMode = useContext(CanvasSelectionModeContext);
  const updateNodeInternals = useUpdateNodeInternals();
  const selectNode = useContext(NodeSelectionContext);
  const changeLabel = useContext(NodeLabelChangeContext);
  const retryNode = useContext(NodeRetryContext);
  const recoverNode = useContext(NodeRecoverContext);
  const forceFailNode = useContext(NodeForceFailContext);
  const currentRun = useNodeRunRecord(id);
  const setNodeEnabled = useContext(NodeEnabledContext);
  const deleteNode = useContext(NodeDeleteContext);
  const contentHandlers = useContext(NodeContentContext);
  const editImage = useContext(NodeImageEditContext);
  const { splitImage, captureFrame, extractAudio, trimAudio } =
    useContext(NodeMediaDerivationContext) ?? {};
  const [trimSource, setTrimSource] = useState<Asset>();
  const midjourneyActions = useContext(NodeMidjourneyActionContext);
  const recreateVideo = useContext(NodeVideoRecreationContext);
  const openPrompt = useContext(NodePromptContext);
  const runControlStore = useContext(NodeRunControlStoreContext);
  const stopNode = useContext(NodeStopContext);
  const runControl = useNodeRunControl(runControlStore, id);
  /** 创建 Run 返回前展示本地准备态；真实活动状态到达后立即以服务端为准。 */
  const isLocallySubmitting = runControl.submitting && !isNodeRunning(data.runStatus);
  const effectiveRunStatus: RunStatus | undefined = isLocallySubmitting
    ? runControl.stopRequested
      ? 'cancel_requested'
      : 'preparing'
    : data.runStatus;
  // 节点缓存可能暂时保留上一次的任务号和进度，本次运行的记录才是受理依据。
  const currentVideoRun =
    data.mediaType === 'video' && !isLocallySubmitting && currentRun?.id === data.runId
      ? (currentRun as ClientRunRecord | undefined)
      : undefined;
  const currentVideoUpstreamTaskId =
    currentVideoRun?.platformJobId?.trim() || currentVideoRun?.providerJob?.platformJobId?.trim();
  const videoGeneration =
    data.mediaType === 'video'
      ? videoGenerationPresentation(
          effectiveRunStatus,
          currentVideoUpstreamTaskId,
          currentVideoRun?.videoProgress,
        )
      : undefined;
  const displayedUpstreamTaskId = videoGeneration
    ? currentVideoUpstreamTaskId
    : data.upstreamTaskId;
  const effectiveRunProgress = videoGeneration
    ? videoGeneration.progress
    : isLocallySubmitting
      ? undefined
      : data.runProgress;
  const effectiveRunError = isLocallySubmitting ? undefined : data.runError;
  const isRunningNow = isNodeRunning(effectiveRunStatus);
  const isUnsentQueuedRun =
    effectiveRunStatus === 'queued' && !displayedUpstreamTaskId && !isLocallySubmitting;
  const currentRunCreatedAtMs =
    !isLocallySubmitting &&
    currentRun &&
    data.runId &&
    currentRun.id === data.runId &&
    typeof currentRun.createdAt === 'string'
      ? Date.parse(currentRun.createdAt)
      : NaN;
  const [staleForceFailTick, setStaleForceFailTick] = useState(0);
  const staleRemainingMs =
    isRunningNow && Number.isFinite(currentRunCreatedAtMs)
      ? FORCE_FAIL_STALE_TIMEOUT_MS - (serverClockNow() - currentRunCreatedAtMs)
      : Number.POSITIVE_INFINITY;
  const isStaleDeadRun = isRunningNow && staleRemainingMs <= 0;
  useEffect(() => {
    if (!isRunningNow || !Number.isFinite(staleRemainingMs) || staleRemainingMs <= 0) return;
    const timer = window.setTimeout(
      () => setStaleForceFailTick((tick) => tick + 1),
      Math.min(staleRemainingMs + 1000, 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [isRunningNow, currentRunCreatedAtMs, staleRemainingMs, staleForceFailTick]);
  const batchContext = useContext(GenerationBatchViewContext);
  const batchView = batchContext.views.get(id);
  useEffect(() => {
    if (!mobile || selectionMode || batchView?.hidden) setMobileActionsOpen(false);
  }, [mobile, selectionMode, batchView?.hidden]);
  const inputRef = useRef<FilePickerHandle>(null);
  const floatingControlsRef = useRef<HTMLDivElement>(null);
  const uploadLock = useRef(false);
  /** 当前下载请求；切换节点产物或卸载时取消，防止下载过时内容。 */
  const downloadAbort = useRef<AbortController | null>(null);
  /** 下载请求状态独立于上传，不阻塞节点内容编辑。 */
  const [isDownloading, setIsDownloading] = useState(false);
  const downloadProgress = useDownloadProgress();
  /** 保留下载失败信息，用户可以再次点击下载按钮重试。 */
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const mediaActionRequest = useRef<{
    controller: AbortController;
    kind: MediaDerivationKind;
  } | null>(null);
  const [mediaActionKind, setMediaActionKind] = useState<MediaDerivationKind | null>(null);
  const isDerivingMedia = mediaActionKind !== null;
  const [mediaActionError, setMediaActionError] = useState<string | null>(null);
  const inlinePreviewRef = useRef<HTMLDivElement>(null);
  const frameMenuTrigger = useRef<HTMLButtonElement>(null);
  const frameMenuId = useId();
  const [frameMenuOpen, setFrameMenuOpen] = useState(false);
  const [mjMenuOpen, setMjMenuOpen] = useState(false);
  const [selectedMjItems, setSelectedMjItems] = useState<NodeMidjourneyActionItem[]>([]);
  const [cardUpscaleQuadrants, setCardUpscaleQuadrants] = useState<MidjourneyQuadrant[]>([]);
  const [cardVariationQuadrants, setCardVariationQuadrants] = useState<MidjourneyQuadrant[]>([]);
  const [variationRepeatCount, setVariationRepeatCount] = useState(1);
  const [storedUpscaleModel, setStoredUpscaleModel] = useState<StoredMjModelSelection | undefined>(
    () => readStoredMjActionModel('upscale'),
  );
  const [storedVariationModel, setStoredVariationModel] = useState<
    StoredMjModelSelection | undefined
  >(() => readStoredMjActionModel('variation'));
  const [isMjSubmitting, setIsMjSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [retryFile, setRetryFile] = useState<File | null>(null);
  /** 画面尺寸按当前资产版本隔离，只用于回显布局和图片尺寸提示。 */
  const [mediaDimensions, setMediaDimensions] = useState<{
    identity: string;
    width: number;
    height: number;
    previewOnly?: boolean;
  }>();
  const [previewLoadState, setPreviewLoadState] = useState<AssetPreviewLoadState | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const [isRecovering, setIsRecovering] = useState(false);
  const [recoverError, setRecoverError] = useState<string | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [inlineRenaming, setInlineRenaming] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [retentionOpen, setRetentionOpen] = useState(false);
  const [previewHovered, setPreviewHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [mjCardMenusOpen, setMjCardMenusOpen] = useState<{ upscale: boolean; variation: boolean }>({
    upscale: false,
    variation: false,
  });
  const mjCardMenuOpen = mjCardMenusOpen.upscale || mjCardMenusOpen.variation;
  const [previewInteracting, setPreviewInteracting] = useState(false);
  /** 框选经过节点不强制挂载重内容；实际编辑草稿、播放器和原图 Dialog 仍保留。 */
  const keepDetail = Boolean(
    (!selectionMode &&
      (selected || focusWithin || mjCardMenuOpen || (!mobile && previewHovered))) ||
    dragging ||
    previewInteracting ||
    mobileActionsOpen ||
    infoOpen ||
    retentionOpen ||
    renameOpen ||
    inlineRenaming ||
    isDownloading ||
    isRecovering ||
    isRetrying ||
    trimSource ||
    isDerivingMedia ||
    frameMenuOpen ||
    mjMenuOpen ||
    isMjSubmitting ||
    uploadProgress !== null ||
    isNodeRunning(effectiveRunStatus) ||
    editing,
  );
  const { nodeShell, renderDetail } = useNodeRenderDetail(largeCanvas, keepDetail);
  /** 选区模式及隐藏的操作栏使用固定视口快照，减少画布移动时的测量。 */
  const controlsVisible =
    !selectionMode &&
    (mobile ? renderDetail === 'full' : Boolean(focusWithin || selected)) &&
    !batchView?.hidden;
  const mjCardMenuZoomActive =
    !selectionMode && !mobile && !batchView?.hidden && data.mediaType === 'image' && mjCardMenuOpen;
  useEffect(() => {
    if (!controlsVisible && mjMenuOpen) setMjMenuOpen(false);
  }, [controlsVisible, mjMenuOpen]);
  useEffect(() => {
    if (!controlsVisible || (mobile && !mobileActionsOpen)) setFrameMenuOpen(false);
  }, [controlsVisible, mobile, mobileActionsOpen]);
  useEffect(() => {
    if (selectionMode || mobile || batchView?.hidden) {
      setMjCardMenusOpen({ upscale: false, variation: false });
    }
  }, [batchView?.hidden, mobile, selectionMode]);
  const [viewportX, viewportY, zoom] = useStore(
    (state) =>
      [
        controlsVisible && !mobile ? state.transform[0] : 0,
        controlsVisible && !mobile ? state.transform[1] : 0,
        controlsVisible || mjCardMenuZoomActive ? state.transform[2] : 1,
      ] as const,
    (previous, next) =>
      previous[0] === next[0] && previous[1] === next[1] && previous[2] === next[2],
  );
  /** 按屏幕像素避让；已有偏移经 CSS 反向缩放抵消，可从测量结果直接扣除。 */
  const constrainControls = useCallback(() => {
    const controls = floatingControlsRef.current;
    const canvas = controls?.closest('.react-flow');
    if (!controls || !canvas) return;

    const canvasBounds = canvas.getBoundingClientRect();
    const maxWidth = Math.max(1, canvasBounds.width - 16) + 'px';
    // 仅容器限宽改变时先更新宽度，保证随后测到换行后的高度；拖动不重复写入。
    if (controls.style.getPropertyValue('--flow-node-toolbar-max-width') !== maxWidth) {
      controls.style.setProperty('--flow-node-toolbar-max-width', maxWidth);
    }
    const bounds = controls.getBoundingClientRect();
    const previousX = controls.style.getPropertyValue('--flow-node-toolbar-shift-x');
    const previousY = controls.style.getPropertyValue('--flow-node-toolbar-shift-y');
    const left = bounds.left - (Number.parseFloat(previousX) || 0);
    const top = bounds.top - (Number.parseFloat(previousY) || 0);
    const shiftX =
      Math.max(canvasBounds.left + 8, Math.min(left, canvasBounds.right - bounds.width - 8)) - left;
    const shiftY =
      Math.max(canvasBounds.top + 8, Math.min(top, canvasBounds.bottom - bounds.height - 8)) - top;
    if (previousX !== shiftX + 'px') {
      controls.style.setProperty('--flow-node-toolbar-shift-x', shiftX + 'px');
    }
    if (previousY !== shiftY + 'px') {
      controls.style.setProperty('--flow-node-toolbar-shift-y', shiftY + 'px');
    }
  }, []);

  useLayoutEffect(() => {
    if (!controlsVisible || mobile) return;
    const controls = floatingControlsRef.current;
    const canvas = controls?.closest('.react-flow');
    const node = controls?.closest('.react-flow__node');
    if (!controls || !canvas || !node) return;
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(constrainControls);
    observer?.observe(canvas);
    observer?.observe(controls);
    observer?.observe(node);
    node.addEventListener('transitionend', constrainControls);
    return () => {
      observer?.disconnect();
      node.removeEventListener('transitionend', constrainControls);
    };
  }, [constrainControls, controlsVisible, mobile]);

  // 仅可见悬浮卡片或信息面板中的活动计时订阅共享时钟。
  const durationNow = useSharedNodeClock(
    (infoOpen || (mobile ? mobileActionsOpen : controlsVisible)) &&
      isNodeRunning(effectiveRunStatus),
  );
  const [draftLabel, setDraftLabel] = useState(data.label);
  const skipInlineBlurCommitRef = useRef(false);
  const renameTitleId = useId();
  const infoTitleId = useId();
  const isVideoRecreation = data.mediaType === 'video' && Boolean(data.videoRecreation);
  const isVideoUpscale = data.mediaType === 'video' && isVideoUpscaleModel(data.modelAlias);
  const Icon = isVideoRecreation
    ? Clapperboard
    : isVideoUpscale
      ? WandSparkles
      : mediaIcons[data.mediaType];
  const enabled = data.enabled !== false;
  /** 全部节点共用悬浮操作栏，保持内容区域固定尺寸。 */
  const floatingControls = true;
  /**
   * 服务端受理新运行后旧结果即解绑：只有成功运行或尚未记录运行状态时，resultAsset/resultTiming
   * 才能当作节点当前输出。失败、取消、进行中都不再回显旧成功结果；旧资产版本仍可在资产库与
   * 运行记录中查看，不会被删除。
   */
  const resultBoundToCurrentRun = data.runStatus === undefined || data.runStatus === 'succeeded';
  const displayedResultAsset =
    resultBoundToCurrentRun && !data.manualOutput ? data.resultAsset : undefined;
  const displayedResultTiming = resultBoundToCurrentRun ? data.resultTiming : undefined;
  /**
   * 归档失败诊断来自服务端运行记录的 providerJob.payload；只在最近一次运行已
   * 终结失败/取消且确实带归档诊断字段时展示，避免节点信息被普通错误塞满。
   */
  const latestRun = currentRun;
  const archiveFailure =
    latestRun && (latestRun.status === 'failed' || latestRun.status === 'cancelled')
      ? getArchiveFailureDetails(latestRun)
      : undefined;
  const knownAssets = useContext(AssetRetentionContext);
  const resultRecord = displayedResultAsset
    ? knownAssets.get(displayedResultAsset.assetId)
    : undefined;
  const sourceRecord = data.assetId ? knownAssets.get(data.assetId) : undefined;
  const splitAsset = splitImage ? resolveNodeSplitImage(data, currentRun, resultRecord) : undefined;
  const mjActions = midjourneyActions
    ? resolveNodeMidjourneyActions(
        data,
        currentRun,
        data.mode === 'source' ? sourceRecord : resultRecord,
        midjourneyActions.models,
      )
    : undefined;
  const videoDerivationAsset =
    (captureFrame || extractAudio) && data.mediaType === 'video'
      ? resolveNodePreviewAsset(data)
      : undefined;
  const canDeriveVideo = Boolean(
    videoDerivationAsset?.contentUrl &&
    knownAssets.get(videoDerivationAsset.id)?.status !== 'archived',
  );
  const mediaActionAsset =
    data.mediaType === 'video' ? (canDeriveVideo ? videoDerivationAsset : undefined) : splitAsset;
  const mediaActionIdentity = mediaActionAsset
    ? JSON.stringify([
        id,
        data.mediaType,
        mediaActionAsset.id,
        mediaActionAsset.latestVersion,
        mediaActionAsset.contentUrl,
      ])
    : undefined;
  const lastMediaActionIdentity = useRef(mediaActionIdentity);
  useLayoutEffect(() => {
    if (lastMediaActionIdentity.current !== mediaActionIdentity) {
      lastMediaActionIdentity.current = mediaActionIdentity;
      setFrameMenuOpen(false);
      const request = mediaActionRequest.current;
      setMediaActionError(request ? mediaDerivationMessages[request.kind].sourceChanged : null);
      mediaActionRequest.current = null;
      setMediaActionKind(null);
    }
    return () => {
      mediaActionRequest.current?.controller.abort();
    };
  }, [mediaActionIdentity]);
  const retentionMetadata =
    !data.manualOutput && displayedResultAsset
      ? (displayedResultAsset.metadata ??
        (resultRecord && resultRecord.latestVersion === displayedResultAsset.version
          ? resultRecord.metadata
          : undefined))
      : sourceRecord?.metadata;
  const retention = getAssetRetention(retentionMetadata);
  const retentionNow = useAssetExpiryClock(retention?.expiresAt.timestamp);
  const retentionCountdown = retention
    ? formatRetentionCountdown(retention.expiresAt.timestamp, retentionNow)
    : undefined;
  const retentionRemainingMs = retention ? retention.expiresAt.timestamp - retentionNow : undefined;
  const retentionExpired = retentionRemainingMs !== undefined && retentionRemainingMs <= 0;
  const retentionExpiringSoon =
    retentionRemainingMs !== undefined &&
    retentionRemainingMs > 0 &&
    retentionRemainingMs <= 12 * 3_600_000;
  const resolvedPreviewAsset = resolveNodePreviewAsset(data);
  const rawPreviewAsset =
    displayedResultAsset && resolvedPreviewAsset
      ? { ...resolvedPreviewAsset, metadata: retentionMetadata }
      : resolvedPreviewAsset;
  const originalPreviewAsset = rawPreviewAsset
    ? resolveOriginalImageAsset(rawPreviewAsset, knownAssets.get(rawPreviewAsset.id))
    : undefined;
  const fileSize = originalPreviewAsset
    ? resolveAssetFileSize(originalPreviewAsset, knownAssets.get(originalPreviewAsset.id))
    : undefined;
  const previewAsset = originalPreviewAsset
    ? { ...originalPreviewAsset, sizeBytes: fileSize ?? 0 }
    : undefined;
  const downloadNode = { label: data.label };
  const trimAsset =
    trimAudio && previewAsset?.mediaType === 'audio'
      ? resolveNodeTrimAudio(previewAsset, knownAssets.get(previewAsset.id))
      : undefined;
  const infoTimes = getNodeInfoTimes(id, {
    ...data,
    resultAsset: displayedResultAsset,
    resultTiming: displayedResultTiming,
  });
  const displayedTiming = data.manualOutput
    ? undefined
    : previewAsset
      ? displayedResultTiming
      : data.nodeTiming;
  const previewIdentity = previewAsset
    ? `${previewAsset.id}:${previewAsset.latestVersion}:${previewAsset.contentUrl}:${previewAsset.mimeType}`
    : '';
  const actualMediaSize =
    mediaDimensions?.identity === previewIdentity ? mediaDimensions : undefined;
  const actualImageSize =
    previewAsset?.mediaType === 'image' && !actualMediaSize?.previewOnly
      ? actualMediaSize
      : undefined;
  /** 当前设置只用于对照，不能冒充历史请求或供应商实际返回的像素。 */
  const selectedImageSize = useMemo(() => {
    if (data.mediaType !== 'image') return undefined;
    try {
      return { output: resolveImageOutputParameters(data.parameters ?? {}, data.modelAlias) };
    } catch (error) {
      if (error instanceof ImageOutputParameterError) return { issue: error.message };
      throw error;
    }
  }, [data.mediaType, data.parameters, data.modelAlias]);
  const requestedSize = selectedImageSize?.output;
  const imageSizeWarning =
    displayedResultAsset &&
    !data.stale &&
    !isNodeRunning(effectiveRunStatus) &&
    actualImageSize &&
    requestedSize?.width &&
    requestedSize.height &&
    (actualImageSize.width < requestedSize.width || actualImageSize.height < requestedSize.height)
      ? `实际 ${actualImageSize.width}×${actualImageSize.height}，未达到所选 ${requestedSize.width}×${requestedSize.height}`
      : undefined;
  /** 同一版本重复加载不触发额外渲染；切换版本后不沿用旧画面尺寸。 */
  const handleNaturalMediaSize = useCallback(
    (width: number, height: number) => {
      if (
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width <= 0 ||
        height <= 0
      )
        return;
      setMediaDimensions((current) =>
        current?.identity === previewIdentity &&
        !current.previewOnly &&
        current.width === width &&
        current.height === height
          ? current
          : { identity: previewIdentity, width, height },
      );
    },
    [previewIdentity],
  );
  const presentationState = getNodePresentationState(
    { ...data, resultAsset: displayedResultAsset, resultTiming: displayedResultTiming },
    previewAsset,
    effectiveRunStatus,
  );
  const writingDisabled = isNodeRunning(effectiveRunStatus) || uploadProgress !== null;
  const videoDerivationDisabled = !canDeriveVideo || writingDisabled || isDerivingMedia;
  const trimCurrent =
    trimSource &&
    !writingDisabled &&
    presentationState === 'preview' &&
    trimSource.id === trimAsset?.id &&
    trimSource.latestVersion === trimAsset.latestVersion;
  const activeTrim = trimSource && trimCurrent && trimAudio ? trimSource : undefined;
  const closeTrim = () => {
    setTrimSource(undefined);
    requestAnimationFrame(() => {
      inlinePreviewRef.current
        ?.querySelector<HTMLButtonElement>('.audio-waveform-play')
        ?.focus({ preventScroll: true });
    });
  };
  useEffect(() => {
    if (trimSource && !trimCurrent) {
      setTrimSource(undefined);
      setMediaActionError('原音频或版本已变化，请重新裁剪');
    }
  }, [trimCurrent, trimSource]);
  useEffect(() => {
    if (activeTrim) inlinePreviewRef.current?.focus({ preventScroll: true });
  }, [activeTrim]);
  /** 只分享已就绪的明确版本；新任务的排队、运行或失败不沿用旧结果入口。 */
  const shareableAsset =
    previewAsset?.status === 'ready' &&
    previewAsset.id.trim() &&
    !previewAsset.id.startsWith('inline_') &&
    !previewAsset.id.startsWith('remote_') &&
    previewAsset.contentUrl &&
    resolveAssetShareVersion(previewAsset) !== undefined &&
    uploadProgress === null &&
    (effectiveRunStatus === undefined || effectiveRunStatus === 'succeeded')
      ? previewAsset
      : undefined;
  /** 抵消画布缩放，让悬浮栏保持屏幕像素大小；宽度随图标和文字收缩。 */
  const floatingControlStyle = useMemo(
    () =>
      ({
        '--flow-node-zoom': zoom,
        '--flow-node-inverse-zoom': 1 / zoom,
      }) as CSSProperties,
    [zoom],
  );
  /** 文件选择和拖放共用同一上传入口，错误保留可重试文件。 */
  const uploadFile = async (file: File) => {
    if (!contentHandlers || writingDisabled || uploadLock.current) return;
    uploadLock.current = true;
    setRetryFile(file);
    setUploadProgress(0);
    setUploadError(null);
    try {
      await contentHandlers.upload(id, file, setUploadProgress);
      setRetryFile(null);
    } catch (reason) {
      setUploadError(reason instanceof Error ? reason.message : '上传失败');
    } finally {
      uploadLock.current = false;
      setUploadProgress(null);
    }
  };
  const effectivePreviewLoadState = previewAsset?.contentUrl
    ? (previewLoadState ?? 'loading')
    : 'missing';
  const keepVisualPreview =
    renderDetail === 'compact' &&
    effectivePreviewLoadState === 'ready' &&
    (previewAsset?.mediaType === 'image' || previewAsset?.mediaType === 'video');
  let previewInsetX = 0;
  let previewInsetY = 0;
  let compactVideoControls = false;
  if (
    presentationState === 'preview' &&
    effectivePreviewLoadState === 'ready' &&
    effectiveRunStatus !== 'failed' &&
    effectiveRunStatus !== 'cancelled' &&
    !isRecovering &&
    actualMediaSize &&
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 2 &&
    height > 2
  ) {
    // 边框虽透明，仍占两侧各 1px。使用 React Flow 已测量的尺寸，避免单独观察节点。
    const innerWidth = width - 2;
    const innerHeight = height - 2;
    const scale = Math.min(
      innerWidth / actualMediaSize.width,
      innerHeight / actualMediaSize.height,
    );
    const previewWidth = actualMediaSize.width * scale;
    previewInsetX = Math.max(0, (innerWidth - previewWidth) / 2);
    previewInsetY = Math.max(0, (innerHeight - actualMediaSize.height * scale) / 2);
    compactVideoControls = previewAsset?.mediaType === 'video' && previewWidth < 240;
  }
  const horizontallyFitted = previewInsetX > 0.01;
  const verticallyFitted = previewInsetY > 0.01;
  // 首次由 React Flow 测量。封面和成片的宽高比变化会移动端口，但不会触发节点 ResizeObserver。
  const portInsetX = horizontallyFitted ? previewInsetX : 0;
  const portLayout = useMemo(
    () => [id, data.mediaType, data.mode, data.videoMode, data.modelAlias, portInsetX],
    [id, data.mediaType, data.mode, data.videoMode, data.modelAlias, portInsetX],
  );
  const measuredPortLayout = useRef(portLayout);
  useEffect(() => {
    if (measuredPortLayout.current === portLayout) return;
    measuredPortLayout.current = portLayout;
    const element = nodeShell.current?.closest<HTMLDivElement>('.react-flow__node');
    if (portQueue && element) return portQueue.schedule(id, element);
    updateNodeInternals(id);
  }, [id, nodeShell, portLayout, portQueue, updateNodeInternals]);
  useLayoutEffect(() => {
    if (controlsVisible && !mobile) constrainControls();
  }, [
    constrainControls,
    controlsVisible,
    mobile,
    positionAbsoluteX,
    positionAbsoluteY,
    previewInsetY,
    viewportX,
    viewportY,
    zoom,
  ]);
  const canRetry = Boolean(retryNode) && data.mode !== 'source';
  const createsNewVideo =
    data.mediaType === 'video' &&
    effectiveRunStatus === 'failed' &&
    currentRun !== undefined &&
    isUnknownVideoSubmission(currentRun);
  const showUnconfirmedVideoSubmission =
    createsNewVideo && currentVideoRun?.status === 'failed' && !currentVideoUpstreamTaskId;
  const canRecover =
    Boolean(recoverNode) &&
    data.mode !== 'source' &&
    data.mediaType === 'video' &&
    Boolean(data.upstreamTaskId) &&
    (effectiveRunStatus === 'failed' || effectiveRunStatus === 'cancelled');
  const handlePreviewLoadState = useCallback(
    (state: AssetPreviewLoadState) => {
      setPreviewLoadState(state);
      // 旧缩略图可能没有原图尺寸头。只借用其宽高比定位端口，不用它报告原图像素。
      if (state !== 'ready' || previewAsset?.mediaType !== 'image') return;
      const image =
        inlinePreviewRef.current?.querySelector<HTMLImageElement>('img.asset-preview-image');
      if (!image?.naturalWidth || !image.naturalHeight) return;
      const { naturalWidth: width, naturalHeight: height } = image;
      setMediaDimensions((current) =>
        current?.identity === previewIdentity
          ? current
          : { identity: previewIdentity, width, height, previewOnly: true },
      );
    },
    [previewAsset?.mediaType, previewIdentity],
  );

  useEffect(() => {
    setPreviewLoadState(null);
    setDownloadError(null);
    setIsDownloading(false);
    return () => {
      downloadAbort.current?.abort();
      downloadAbort.current = null;
    };
  }, [previewIdentity]);

  useEffect(() => {
    setRetryError(null);
    setRecoverError(null);
  }, [effectiveRunStatus]);

  useEffect(() => {
    if (!renameOpen && !inlineRenaming) setDraftLabel(data.label);
  }, [data.label, renameOpen, inlineRenaming]);

  /** 打开重命名对话框并带上当前名称。 */
  const openRename = () => {
    setInlineRenaming(false);
    setDraftLabel(data.label);
    setRenameOpen(true);
  };

  /** 在节点左上角原地展开行内输入框重命名，不弹出对话框。 */
  const openInlineRename = () => {
    if (!changeLabel) return;
    skipInlineBlurCommitRef.current = false;
    setRenameOpen(false);
    setDraftLabel(data.label);
    setInlineRenaming(true);
  };

  /** 取消行内重命名并恢复当前名称。 */
  const cancelInlineRename = () => {
    skipInlineBlurCommitRef.current = true;
    setDraftLabel(data.label);
    setInlineRenaming(false);
  };

  /** 提交行内重命名；空白名称恢复原值。 */
  const commitInlineLabel = useCallback(() => {
    const nextLabel = draftLabel.trim();
    skipInlineBlurCommitRef.current = true;
    setInlineRenaming(false);
    setDraftLabel(nextLabel || data.label);
    if (nextLabel && nextLabel !== data.label) changeLabel?.(id, nextLabel);
  }, [changeLabel, data.label, draftLabel, id]);

  /** 行内输入键位处理：Enter 提交、Escape 取消，阻断快捷键冒泡到画布。 */
  const handleInlineRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelInlineRename();
      return;
    }
    if (event.key !== 'Enter' || isImeKeyboardEvent(event)) return;
    event.preventDefault();
    commitInlineLabel();
  };

  /** 关闭重命名对话框并丢弃未提交草稿。 */
  const cancelRename = () => {
    setDraftLabel(data.label);
    setRenameOpen(false);
  };

  /** 保存非空名称；空白名称恢复原值，实际修改交给画布记录历史。 */
  const commitLabel = useCallback(() => {
    const nextLabel = draftLabel.trim();
    setRenameOpen(false);
    setDraftLabel(nextLabel || data.label);
    if (nextLabel && nextLabel !== data.label) changeLabel?.(id, nextLabel);
  }, [changeLabel, data.label, draftLabel, id]);

  /** Enter 保存名称；输入法确认键不提交。 */
  const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || isImeKeyboardEvent(event)) return;
    event.preventDefault();
    commitLabel();
  };

  /** 提交重试并保留错误；同一节点在提交期间不重复发送请求。 */
  const handleRetry = async () => {
    if (!retryNode || isRetrying || isRecovering) return;
    setIsRetrying(true);
    setRetryError(null);
    try {
      await retryNode(id);
    } catch (error) {
      setRetryError(error instanceof Error ? error.message : '重试提交失败');
    } finally {
      setIsRetrying(false);
    }
  };

  /** 查询原 Run 的上游任务；不会创建新的 Run 或重复提交 Provider 请求。 */
  const handleRecover = async () => {
    if (!recoverNode || isRecovering || isRetrying) return;
    setIsRecovering(true);
    setRecoverError(null);
    try {
      await recoverNode(id);
    } catch (error) {
      setRecoverError(error instanceof Error ? error.message : '获取原资源失败');
    } finally {
      setIsRecovering(false);
    }
  };

  /** 拉取当前版本内容并触发浏览器保存；失败显示错误，取消不产生下载。 */
  const handleDownload = async () => {
    if (!previewAsset?.contentUrl || downloadAbort.current) return;
    const abort = new AbortController();
    downloadAbort.current = abort;
    setIsDownloading(true);
    setDownloadError(null);
    try {
      await downloadNodeAsset(previewAsset, {
        node: downloadNode,
        signal: abort.signal,
        ...(previewAsset.mediaType === 'video'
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

  const handleMediaAction = async (
    kind: MediaDerivationKind,
    action: NodeMediaDerivationHandler,
  ) => {
    if (!mediaActionAsset || writingDisabled || mediaActionRequest.current) return;
    const request = { controller: new AbortController(), kind };
    mediaActionRequest.current = request;
    const { signal } = request.controller;
    setFrameMenuOpen(false);
    setMediaActionKind(kind);
    setMediaActionError(null);
    try {
      await action(id, mediaActionAsset, signal);
    } catch (error) {
      if (!signal.aborted)
        setMediaActionError(
          error instanceof Error ? error.message : mediaDerivationMessages[kind].failure,
        );
    } finally {
      if (mediaActionRequest.current === request) {
        mediaActionRequest.current = null;
        if (!signal.aborted) setMediaActionKind(null);
      }
    }
  };

  const allCatalogModels = midjourneyActions?.models ?? [];
  const hasMjActions = Boolean(mjActions);
  const mjCredentialId = mjActions?.credentialId;
  const mjOriginTaskId = mjActions?.originTaskId;
  const mjSourceAssetId = mjActions?.sourceAssetId;
  const mjSourceAssetVersion = mjActions?.sourceAssetVersion;
  const mjMode = mjActions?.mode;
  const mjQuadrantIndex = mjActions?.mode === 'quadrant' ? mjActions.index : undefined;
  const upscaleSelectableModels = useMemo(
    () =>
      hasMjActions
        ? listMidjourneySelectableModels(allCatalogModels, 'upscale', mjCredentialId)
        : [],
    [allCatalogModels, hasMjActions, mjCredentialId],
  );
  const variationSelectableModels = useMemo(
    () =>
      hasMjActions
        ? listMidjourneySelectableModels(allCatalogModels, 'variation', mjCredentialId)
        : [],
    [allCatalogModels, hasMjActions, mjCredentialId],
  );
  const upscaleModelOptions = useMemo(
    () => buildMidjourneyModelOptions(upscaleSelectableModels, 'upscale'),
    [upscaleSelectableModels],
  );
  const variationModelOptions = useMemo(
    () => buildMidjourneyModelOptions(variationSelectableModels, 'variation'),
    [variationSelectableModels],
  );
  const resolveSelectedMjModel = (
    stored: StoredMjModelSelection | undefined,
    selectable: readonly ModelEntry[],
    fallback?: ModelEntry,
  ): { model?: ModelEntry; explicit: boolean } => {
    if (stored) {
      const matched = selectable.find(
        (candidate) =>
          candidate.id === stored.id &&
          (stored.credentialId === undefined || candidate.credentialId === stored.credentialId),
      );
      if (matched) return { model: matched, explicit: true };
    }
    return { model: fallback, explicit: false };
  };
  const resolvedUpscaleSelection = resolveSelectedMjModel(
    storedUpscaleModel,
    upscaleSelectableModels,
    mjActions?.upscaleModel,
  );
  const resolvedVariationSelection = resolveSelectedMjModel(
    storedVariationModel,
    variationSelectableModels,
    mjActions?.variationModel,
  );
  const effectiveUpscaleModel = resolvedUpscaleSelection.model;
  const effectiveVariationModel = resolvedVariationSelection.model;
  const upscaleModelValue = useMemo(
    () =>
      effectiveUpscaleModel
        ? modelOptionValue({
            modelAlias: effectiveUpscaleModel.id,
            credentialId: effectiveUpscaleModel.credentialId,
          })
        : undefined,
    [effectiveUpscaleModel],
  );
  const variationModelValue = useMemo(
    () =>
      effectiveVariationModel
        ? modelOptionValue({
            modelAlias: effectiveVariationModel.id,
            credentialId: effectiveVariationModel.credentialId,
          })
        : undefined,
    [effectiveVariationModel],
  );

  useEffect(() => {
    setSelectedMjItems([]);
    setCardUpscaleQuadrants([]);
    setCardVariationQuadrants([]);
    setVariationRepeatCount(1);
  }, [id, mjActions?.originTaskId]);

  const isMjItemSelected = (action: MidjourneyChangeAction, index: MidjourneyQuadrant) =>
    selectedMjItems.some((item) => item.action === action && item.index === index);

  const toggleMjItem = (action: MidjourneyChangeAction, index: MidjourneyQuadrant) => {
    setSelectedMjItems((current) => {
      const exists = current.some((item) => item.action === action && item.index === index);
      if (exists) {
        return current.filter((item) => !(item.action === action && item.index === index));
      }
      return sortMidjourneyActionItems([...current, { action, index }]);
    });
  };

  const toggleAllMjAction = (action: MidjourneyChangeAction) => {
    setSelectedMjItems((current) => {
      const allSelected = midjourneyQuadrants.every((quadrant) =>
        current.some((item) => item.action === action && item.index === quadrant),
      );
      if (allSelected) {
        return current.filter((item) => item.action !== action);
      }
      return sortMidjourneyActionItems([
        ...current,
        ...midjourneyQuadrants.map((quadrant) => ({ action, index: quadrant })),
      ]);
    });
  };

  const toggleCardQuadrant = useCallback(
    (action: MidjourneyChangeAction, quadrant: MidjourneyQuadrant) => {
      const setter = action === 'upscale' ? setCardUpscaleQuadrants : setCardVariationQuadrants;
      setter((current) =>
        current.includes(quadrant)
          ? current.filter((item) => item !== quadrant)
          : [...current, quadrant].sort((a, b) => a - b),
      );
    },
    [],
  );

  const toggleAllCardQuadrants = useCallback((action: MidjourneyChangeAction) => {
    const setter = action === 'upscale' ? setCardUpscaleQuadrants : setCardVariationQuadrants;
    setter((current) =>
      current.length === midjourneyQuadrants.length ? [] : [...midjourneyQuadrants],
    );
  }, []);

  const selectMjActionModel = useCallback(
    (action: MidjourneyChangeAction, optionValue: string | undefined) => {
      const parsed = optionValue ? parseModelOptionValue(optionValue) : undefined;
      const pool = action === 'upscale' ? upscaleSelectableModels : variationSelectableModels;
      const picked = parsed?.modelAlias
        ? pool.find(
            (item) =>
              item.id === parsed.modelAlias &&
              (parsed.credentialId === undefined
                ? item.credentialId === undefined
                : item.credentialId === parsed.credentialId),
          )
        : undefined;
      const nextStored = picked
        ? { id: picked.id, ...(picked.credentialId ? { credentialId: picked.credentialId } : {}) }
        : parsed?.modelAlias
          ? {
              id: parsed.modelAlias,
              ...(parsed.credentialId ? { credentialId: parsed.credentialId } : {}),
            }
          : undefined;
      writeStoredMjActionModel(action, nextStored);
      if (action === 'upscale') setStoredUpscaleModel(nextStored);
      else setStoredVariationModel(nextStored);
    },
    [upscaleSelectableModels, variationSelectableModels],
  );

  const handleVariationRepeatCountChange = useCallback((count: number) => {
    setVariationRepeatCount(count);
  }, []);

  const handleModelMenuOpenChange = useCallback((action: MidjourneyChangeAction, open: boolean) => {
    setMjCardMenusOpen((current) =>
      current[action] === open ? current : { ...current, [action]: open },
    );
  }, []);

  const handleMidjourneySubmit = useCallback(
    async (items: readonly NodeMidjourneyActionItem[], repeatCount?: number) => {
      const sorted = sortMidjourneyActionItems(items);
      if (
        !midjourneyActions ||
        !mjOriginTaskId ||
        writingDisabled ||
        isMjSubmitting ||
        sorted.length === 0
      )
        return;
      setIsMjSubmitting(true);
      setMjMenuOpen(false);
      setSelectedMjItems([]);
      try {
        await midjourneyActions.onAction({
          sourceNodeId: id,
          items: sorted,
          ...(repeatCount && repeatCount > 1 ? { repeatCount } : {}),
          originTaskId: mjOriginTaskId,
          ...(mjCredentialId ? { credentialId: mjCredentialId } : {}),
          ...(mjSourceAssetId ? { sourceAssetId: mjSourceAssetId } : {}),
          ...(mjSourceAssetVersion ? { sourceAssetVersion: mjSourceAssetVersion } : {}),
        });
      } finally {
        setIsMjSubmitting(false);
      }
    },
    [
      id,
      isMjSubmitting,
      midjourneyActions,
      mjCredentialId,
      mjOriginTaskId,
      mjSourceAssetId,
      mjSourceAssetVersion,
      writingDisabled,
    ],
  );

  const handleSubmitCard = useCallback(
    (action: MidjourneyChangeAction) => {
      if (!mjMode) return;
      const chosenModel = action === 'upscale' ? effectiveUpscaleModel : effectiveVariationModel;
      if (!chosenModel) return;
      const targets =
        mjMode === 'grid'
          ? action === 'upscale'
            ? cardUpscaleQuadrants
            : cardVariationQuadrants
          : mjQuadrantIndex
            ? [mjQuadrantIndex]
            : [];
      if (targets.length === 0) return;
      const count = action === 'upscale' ? 1 : variationRepeatCount;
      void handleMidjourneySubmit(
        targets.map((index) => ({
          action,
          index,
          modelAlias: chosenModel.id,
          ...(chosenModel.credentialId ? { credentialId: chosenModel.credentialId } : {}),
        })),
        count,
      );
      if (action === 'upscale') setCardUpscaleQuadrants([]);
      else setCardVariationQuadrants([]);
    },
    [
      cardUpscaleQuadrants,
      cardVariationQuadrants,
      effectiveUpscaleModel,
      effectiveVariationModel,
      handleMidjourneySubmit,
      mjMode,
      mjQuadrantIndex,
      variationRepeatCount,
    ],
  );

  /** 悬浮栏左侧名称；点击打开重命名对话框。 */
  const nodeLabel = (
    <div className="flow-node-label" title={data.label}>
      {changeLabel ? (
        <Button
          type="button"
          className="flow-node-label-button nodrag nopan nowheel"
          aria-label={`重命名节点：${data.label}`}
          title="重命名节点"
          onClick={(event) => {
            event.stopPropagation();
            openRename();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.stopPropagation();
              openRename();
            }
          }}
        >
          {data.label}
        </Button>
      ) : (
        data.label
      )}
    </div>
  );
  // 预览若是手动版本或复刻来源，其加载状态不能遮住当前任务的运行或失败状态；生成结果在受理
  // 新运行后已解绑，不再存在「保留旧结果」的展示场景。
  const statusArtifactState =
    isNodeRunning(effectiveRunStatus) ||
    effectiveRunStatus === 'failed' ||
    effectiveRunStatus === 'cancelled'
      ? undefined
      : presentationState === 'preview'
        ? effectivePreviewLoadState
        : presentationState === 'missing'
          ? 'missing'
          : undefined;
  const statusTooltip =
    videoGeneration?.label ?? nodeStatusTooltip(effectiveRunStatus, statusArtifactState);
  const nodeStatePresentationState =
    presentationState === 'preview' &&
    (effectiveRunStatus === 'failed' || effectiveRunStatus === 'cancelled')
      ? effectiveRunStatus
      : presentationState;
  const nodeTimingStartedAtMs =
    !isLocallySubmitting && typeof data.nodeTiming?.startedAt === 'string'
      ? Date.parse(data.nodeTiming.startedAt)
      : NaN;
  const generationStartedAtMs = isLocallySubmitting
    ? undefined
    : Number.isFinite(nodeTimingStartedAtMs)
      ? nodeTimingStartedAtMs
      : Number.isFinite(currentRunCreatedAtMs)
        ? currentRunCreatedAtMs
        : undefined;
  const nodeStateContent = (
    <NodeStateContent
      state={nodeStatePresentationState}
      status={effectiveRunStatus}
      videoGenerationLabel={videoGeneration?.label}
      progress={data.mediaType === 'video' && isRecovering ? undefined : effectiveRunProgress}
      startedAtMs={generationStartedAtMs}
      runKey={isLocallySubmitting ? 'submitting' : (data.runId ?? id)}
      timerActive={!selectionMode && renderDetail !== 'offscreen' && !batchView?.hidden}
      error={effectiveRunError}
      canRetry={
        canRetry &&
        (nodeStatePresentationState === 'failed' ||
          nodeStatePresentationState === 'cancelled' ||
          nodeStatePresentationState === 'missing')
      }
      canRecover={canRecover}
      isRetrying={isRetrying}
      retryError={retryError}
      createsNewVideo={createsNewVideo}
      showUnconfirmedVideoSubmission={showUnconfirmedVideoSubmission}
      onRetry={() => void handleRetry()}
      isRecovering={isRecovering}
      recoverError={recoverError}
      onRecover={() => void handleRecover()}
      stoppable={
        Boolean(stopNode) &&
        !displayedUpstreamTaskId &&
        (runControl.stoppable ||
          isLocallySubmitting ||
          effectiveRunStatus === 'queued' ||
          effectiveRunStatus === 'preparing' ||
          effectiveRunStatus === 'cancel_requested')
      }
      stopRequested={runControl.stopRequested || effectiveRunStatus === 'cancel_requested'}
      onStop={stopNode ? () => stopNode(id) : undefined}
      canForceFail={
        Boolean(forceFailNode) &&
        Boolean(data.runId) &&
        isRunningNow &&
        !runControl.submitting &&
        (isUnsentQueuedRun || isStaleDeadRun)
      }
      onForceFail={forceFailNode ? () => forceFailNode(id) : undefined}
      emptyLabel={
        data.mode === 'source' ? '资源内容不可用' : isVideoUpscale ? '待超分视频' : '尚未生成'
      }
      emptyHint={
        isVideoRecreation
          ? '再次点击节点，打开复刻编辑器'
          : isVideoUpscale
            ? '连入视频节点，或点击上传 / 选择源视频'
            : undefined
      }
      icon={<Icon size={24} strokeWidth={1.7} aria-hidden="true" />}
    />
  );

  return (
    <div
      ref={nodeShell}
      className={`flow-asset-node ${data.mode !== 'source' ? 'flow-generate-node' : ''} ${selected ? 'is-selected' : ''} ${enabled ? '' : 'is-disabled'}`}
      aria-disabled={!enabled}
      inert={batchView?.hidden || undefined}
      data-media-type={data.mediaType}
      data-batch-root={batchView?.rootNodeId}
      data-render-detail={renderDetail}
      data-selection-mode={selectionMode}
      data-preview-fitted={horizontallyFitted || verticallyFitted || undefined}
      data-preview-compact-controls={compactVideoControls || undefined}
      style={
        horizontallyFitted || verticallyFitted
          ? ({
              '--flow-node-preview-inset-x': horizontallyFitted ? `${previewInsetX}px` : undefined,
              '--flow-node-preview-inset-y': verticallyFitted ? `${previewInsetY}px` : undefined,
            } as CSSProperties)
          : undefined
      }
      onMouseEnter={() => {
        if (largeCanvas && !selectionMode && !mobile) setPreviewHovered(true);
      }}
      onMouseLeave={() => {
        if (previewHovered) setPreviewHovered(false);
      }}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') setHandleExpanded(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType !== 'touch') setHandleExpanded(false);
      }}
      onFocusCapture={() => setFocusWithin(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocusWithin(false);
        }
      }}
      onClickCapture={(event) => {
        const target = event.target as Element;
        if (!event.currentTarget.contains(target)) return;
        // 上传按钮还会触发隐藏文件输入框的第二次点击，不让它冒泡到画布。
        if (target.matches('input[type="file"]')) {
          event.stopPropagation();
          return;
        }
        if (
          target.closest(
            '.flow-node-floating-controls, .flow-node-mobile-controls, .flow-node-mj-floating-dock',
          ) ||
          target.closest(
            '.flow-node-batch-toggle, .flow-node-external-label, .audio-trim-active, .audio-waveform .nodrag, .artifact-preview-video-shell .nodrag, .artifact-preview-video-player, .archive-video-layer',
          )
        )
          return;
        selectNode?.(data, event);
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length) {
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer.files.length !== 1) setUploadError('每次只能替换一个文件');
          else void uploadFile(event.dataTransfer.files[0]);
        }
      }}
    >
      {batchView?.rootNodeId === id && batchContext.onExpandedChange ? (
        <Button
          type="button"
          className="flow-node-batch-toggle nodrag nopan nowheel"
          aria-label={
            batchView.expanded
              ? `收起 ${batchView.count} 个生成结果`
              : `展开 ${batchView.count} 个生成结果`
          }
          aria-expanded={batchView.expanded}
          title={batchView.expanded ? '收起全部结果' : '展开全部结果'}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            batchContext.onExpandedChange?.(id, !batchView.expanded);
          }}
        >
          {batchView.expanded ? (
            <ArrowDownLeft size={18} aria-hidden="true" />
          ) : (
            <ArrowUpRight size={18} aria-hidden="true" />
          )}
        </Button>
      ) : null}
      <div
        className={`flow-node-external-label nodrag nopan nokey${inlineRenaming ? ' is-editing' : ''}`}
        title={
          inlineRenaming
            ? undefined
            : `${changeLabel ? '点击重命名' : '点击复制节点名称'}：${data.label}`
        }
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          if (changeLabel || inlineRenaming) return;
          const writeText = navigator.clipboard?.writeText;
          if (writeText) void writeText.call(navigator.clipboard, data.label).catch(() => {});
        }}
      >
        {inlineRenaming ? (
          <input
            type="text"
            className="flow-node-external-label-input nodrag nopan nowheel"
            aria-label="编辑节点名称"
            placeholder="输入节点名称"
            value={draftLabel}
            autoFocus
            onFocus={(event) => event.currentTarget.select()}
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onChange={(event) => setDraftLabel(event.currentTarget.value)}
            onKeyDown={handleInlineRenameKeyDown}
            onBlur={() => {
              if (skipInlineBlurCommitRef.current) {
                skipInlineBlurCommitRef.current = false;
                return;
              }
              commitInlineLabel();
            }}
          />
        ) : changeLabel ? (
          <>
            <button
              type="button"
              className="flow-node-external-label-text"
              aria-label={`重命名：${data.label}`}
              onClick={openInlineRename}
            >
              {data.label}
            </button>
            <Button
              type="button"
              className="flow-node-external-label-edit nodrag nopan nowheel"
              aria-label={`编辑节点名称：${data.label}`}
              title="重命名节点"
              onClick={openInlineRename}
            >
              <Pencil size={13} aria-hidden="true" />
            </Button>
          </>
        ) : (
          <span className="flow-node-external-label-text">{data.label}</span>
        )}
      </div>
      <BatchOutputHandles nodeId={id} mediaType={data.mediaType} />
      <NodeHandles
        nodeId={id}
        mediaType={data.mediaType}
        mode={data.mode}
        videoMode={data.videoMode}
        modelAlias={data.modelAlias}
      />
      {isVideoRecreation ? (
        <span className="flow-node-recreation-badge" title="选中节点后点击此处打开复刻编辑器">
          <Clapperboard size={14} aria-hidden="true" />
          短视频复刻
        </span>
      ) : null}
      {isVideoUpscale ? (
        <span className="flow-node-upscale-badge" title="视频超分：画面尺寸放大 2 倍并保留原音轨">
          <WandSparkles size={13} aria-hidden="true" />
          视频超分 2×
        </span>
      ) : null}
      {data.mediaType === 'video' && data.mode === 'generate' ? (
        <VideoInputSummary
          nodeId={id}
          videoMode={data.videoMode}
          isVideoUpscale={isVideoUpscale}
          targetResourceRefs={data.resourceRefs}
        />
      ) : null}
      {contentHandlers && (!largeCanvas || renderDetail === 'full') ? (
        <FilePicker
          ref={inputRef}
          aria-label={`上传到节点：${data.label}`}
          accept={
            data.mediaType === 'text' ? '.txt,.md,text/plain,text/markdown' : `${data.mediaType}/*`
          }
          disabled={writingDisabled}
          onFilesSelected={([file]) => {
            if (file) void uploadFile(file);
          }}
        />
      ) : null}
      {!selectionMode && (!largeCanvas || controlsVisible) && (
        <NodeActionsContainer
          mobile={mobile}
          open={mobileActionsOpen}
          onOpenChange={setMobileActionsOpen}
          label={data.label}
          controlsRef={floatingControlsRef}
          style={floatingControlStyle}
          inlineEditing={Boolean(activeTrim)}
        >
          {floatingControls ? (
            <>
              {mobile && changeLabel ? (
                <NodeFloatingActionButton
                  type="button"
                  className="flow-node-action-button flow-node-label-button nodrag nopan nowheel"
                  data-node-action="rename"
                  aria-label={`重命名节点：${data.label}`}
                  title="修改节点名称，不影响已有内容"
                  onClick={(event) => {
                    event.stopPropagation();
                    openRename();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      event.stopPropagation();
                      openRename();
                    }
                  }}
                >
                  <Pencil size={18} aria-hidden="true" />
                  <NodeFloatingActionLabel>重命名</NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              ) : null}
              {mobile ? (
                <Typography.Text type="secondary" className="flow-node-mobile-move-hint">
                  关闭面板后，按住卡片即可移动节点
                </Typography.Text>
              ) : null}
              <NodeFloatingActionButton
                type="button"
                className={`flow-node-action-button flow-node-info-button nodrag nopan nowheel${data.stale ? ' is-stale' : ''}`}
                data-node-action="info"
                aria-label="查看节点信息"
                title={
                  data.stale
                    ? '查看节点信息；上游内容已变更，节点待更新'
                    : '查看节点类型、运行状态与资源信息'
                }
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  setInfoOpen(true);
                }}
              >
                <Info size={18} aria-hidden="true" />
                <NodeFloatingActionLabel>信息</NodeFloatingActionLabel>
              </NodeFloatingActionButton>
              {mobile && openPrompt ? (
                <NodeFloatingActionButton
                  type="button"
                  id={`node-prompt-trigger-${id}`}
                  className="flow-node-action-button flow-node-prompt-button nodrag nopan nowheel"
                  data-node-action="prompt"
                  aria-label={`查看生成提示词：${data.label}`}
                  title="查看本次生成实际发送的提示词"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    openPrompt(id);
                  }}
                >
                  <FileText size={18} aria-hidden="true" />
                  <NodeFloatingActionLabel>提示词</NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              ) : null}
              <NodeFloatingHint
                description={previewAsset ? '查看当前结果的生成耗时' : '查看节点本次生成的耗时'}
              >
                <span
                  className="flow-node-action-button flow-node-floating-duration nodrag nopan nowheel"
                  aria-label="节点生成耗时"
                  tabIndex={0}
                >
                  <NodeDurationBadge
                    {...(displayedTiming ? { timing: displayedTiming } : {})}
                    label="耗时"
                    now={durationNow}
                    running={!previewAsset && isNodeRunning(effectiveRunStatus)}
                  />
                </span>
              </NodeFloatingHint>
              {previewAsset && isNodeRunning(effectiveRunStatus) ? (
                <NodeFloatingHint description="当前任务已用时间">
                  <span
                    className="flow-node-action-button flow-node-floating-duration nodrag nopan nowheel"
                    aria-label="当前执行耗时"
                    tabIndex={0}
                  >
                    <NodeDurationBadge
                      {...(data.nodeTiming ? { timing: data.nodeTiming } : {})}
                      label="当前执行"
                      now={durationNow}
                      running
                    />
                  </span>
                </NodeFloatingHint>
              ) : null}
              {setNodeEnabled ? (
                <NodeFloatingActionButton
                  type="button"
                  className="flow-node-action-button flow-node-enabled-toggle nodrag nopan nowheel"
                  data-node-action="enabled"
                  aria-label={enabled ? '停用节点' : '启用节点'}
                  aria-pressed={enabled}
                  title={enabled ? '停用后不参与生成，保留已有内容' : '重新启用此节点参与生成'}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setNodeEnabled(id, !enabled);
                  }}
                >
                  <Power size={18} strokeWidth={2.2} aria-hidden="true" />
                  <NodeFloatingActionLabel>{enabled ? '停用' : '启用'}</NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              ) : null}
              <NodeFloatingHint description={`运行与资源状态：${statusTooltip}`}>
                <span
                  className={`flow-node-action-button flow-node-status ${
                    effectivePreviewLoadState === 'error' || presentationState === 'missing'
                      ? 'is-error'
                      : ''
                  }`}
                  tabIndex={0}
                >
                  <RunStatusIcon
                    status={effectiveRunStatus}
                    artifactState={statusArtifactState}
                    videoGenerationLabel={videoGeneration?.label}
                  />
                  <NodeFloatingActionLabel>{statusTooltip}</NodeFloatingActionLabel>
                </span>
              </NodeFloatingHint>
              {contentHandlers && (
                <NodeFloatingActionButton
                  type="button"
                  className="flow-node-action-button flow-node-upload-button nodrag nopan nowheel"
                  data-node-action="upload"
                  disabled={writingDisabled}
                  aria-label={`上传到节点：${data.label}`}
                  title={
                    writingDisabled
                      ? '节点正在运行或保存，请稍后再上传'
                      : '上传本地文件并替换当前节点内容'
                  }
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    inputRef.current?.click();
                  }}
                >
                  {uploadProgress === null ? (
                    <Upload size={18} aria-hidden="true" />
                  ) : (
                    <LoaderCircle className="spin" size={18} aria-hidden="true" />
                  )}
                  <NodeFloatingActionLabel>
                    {uploadProgress === null ? '上传' : '上传中'}
                  </NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              )}
              {mobile && editImage && isImageEditSourceNode({ data }) ? (
                <NodeFloatingActionButton
                  type="button"
                  className="flow-node-action-button flow-node-edit-image-button nodrag nopan nowheel"
                  data-node-action="edit-image"
                  disabled={writingDisabled}
                  aria-label={`修改图片：${data.label}`}
                  title={
                    writingDisabled
                      ? '节点正在运行或保存，请稍后再修改图片'
                      : '引用当前图片创建编辑节点，不覆盖原图'
                  }
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    // 与上传一致：运行或保存期间不进入编辑流程，避免半成品节点。
                    if (writingDisabled) return;
                    editImage(id);
                  }}
                >
                  <WandSparkles size={18} aria-hidden="true" />
                  <NodeFloatingActionLabel>修改图片</NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              ) : null}
              {recreateVideo && data.mediaType === 'video' && previewAsset?.contentUrl ? (
                <NodeFloatingActionButton
                  type="button"
                  className="flow-node-action-button flow-node-recreate-video-button nodrag nopan nowheel"
                  data-node-action="recreate-video"
                  disabled={writingDisabled}
                  aria-label={`复刻短视频：${data.label}`}
                  title="创建短视频复刻节点，原视频保留不变"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (!writingDisabled) recreateVideo(id);
                  }}
                >
                  <Clapperboard size={18} aria-hidden="true" />
                  <NodeFloatingActionLabel>复刻短视频</NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              ) : null}
              {captureFrame && data.mediaType === 'video' && (
                <Dropdown
                  open={frameMenuOpen && !videoDerivationDisabled}
                  onOpenChange={setFrameMenuOpen}
                  trigger={['click']}
                  autoFocus
                  disabled={videoDerivationDisabled}
                  destroyOnHidden
                  rootClassName="nodrag nopan nowheel"
                  getPopupContainer={(trigger) =>
                    trigger.closest<HTMLElement>(
                      mobile ? '[role="dialog"]' : '.flow-node-floating-controls',
                    ) ?? trigger.ownerDocument.body
                  }
                  menu={{
                    id: frameMenuId,
                    'aria-label': '视频截图',
                    items: [
                      { key: 'current', label: '当前帧' },
                      { key: 'first', label: '首帧' },
                      { key: 'last', label: '尾帧' },
                    ],
                    onPointerDown: (event) => event.stopPropagation(),
                    onDoubleClick: (event) => event.stopPropagation(),
                    onKeyDown: (event) => {
                      if (event.key === 'Tab') return;
                      event.stopPropagation();
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        setFrameMenuOpen(false);
                        frameMenuTrigger.current?.focus({ preventScroll: true });
                      }
                    },
                    onClick: ({ key, domEvent }) => {
                      domEvent.stopPropagation();
                      setFrameMenuOpen(false);
                      if (key !== 'current' && key !== 'first' && key !== 'last') return;
                      // 只读取当前节点的内联预览，菜单打开期间视频仍可继续播放。
                      const selection: VideoFrameSelection =
                        key === 'current'
                          ? {
                              kind: key,
                              timeSeconds:
                                inlinePreviewRef.current?.querySelector('video')?.currentTime ?? 0,
                            }
                          : { kind: key };
                      void handleMediaAction('captureFrame', (nodeId, asset, signal) =>
                        captureFrame(nodeId, asset, signal, selection),
                      );
                    },
                  }}
                >
                  <Button
                    ref={frameMenuTrigger}
                    type="button"
                    variant="ghost"
                    className="flow-node-action-button nodrag nopan nowheel"
                    data-node-action="capture-frame"
                    aria-label="截图"
                    aria-haspopup="menu"
                    aria-expanded={frameMenuOpen && !videoDerivationDisabled}
                    aria-controls={
                      frameMenuOpen && !videoDerivationDisabled ? frameMenuId : undefined
                    }
                    aria-busy={mediaActionKind === 'captureFrame'}
                    title={canDeriveVideo ? '从当前视频创建截图节点' : '暂无可截图的视频'}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      if (event.key === 'ArrowDown') {
                        event.preventDefault();
                        event.stopPropagation();
                        setFrameMenuOpen(true);
                      }
                    }}
                  >
                    {mediaActionKind === 'captureFrame' ? (
                      <LoaderCircle className="spin" size={18} aria-hidden="true" />
                    ) : (
                      <Camera size={18} aria-hidden="true" />
                    )}
                    <NodeFloatingActionLabel>
                      {mediaActionKind === 'captureFrame' ? '截图中' : '截图'}
                    </NodeFloatingActionLabel>
                    <ChevronDown size={14} aria-hidden="true" />
                  </Button>
                </Dropdown>
              )}
              {extractAudio && data.mediaType === 'video' && (
                <NodeFloatingActionButton
                  type="button"
                  className="flow-node-action-button nodrag nopan nowheel"
                  data-node-action="extract-audio"
                  disabled={videoDerivationDisabled}
                  aria-label="分离音频"
                  aria-busy={mediaActionKind === 'extractAudio'}
                  title={canDeriveVideo ? '从当前视频创建独立音频节点' : '暂无可分离音频的视频'}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleMediaAction('extractAudio', extractAudio);
                  }}
                >
                  {mediaActionKind === 'extractAudio' ? (
                    <LoaderCircle className="spin" size={18} aria-hidden="true" />
                  ) : (
                    <AudioLines size={18} aria-hidden="true" />
                  )}
                  <NodeFloatingActionLabel>
                    {mediaActionKind === 'extractAudio' ? '分离音频中' : '分离音频'}
                  </NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              )}
              {trimAudio && data.mediaType === 'audio' && (
                <NodeFloatingActionButton
                  type="button"
                  className="flow-node-action-button nodrag nopan nowheel"
                  data-node-action="trim-audio"
                  disabled={!trimAsset || writingDisabled || presentationState !== 'preview'}
                  aria-label={activeTrim ? '退出裁剪' : '裁剪音频'}
                  aria-expanded={Boolean(activeTrim)}
                  title={
                    activeTrim
                      ? '关闭音频裁剪'
                      : trimAsset
                        ? '试听并将选段保存为新音频节点'
                        : '暂无可裁剪的音频版本'
                  }
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (activeTrim) return closeTrim();
                    const player = inlinePreviewRef.current?.querySelector('audio');
                    if (player && !player.paused) player.pause();
                    setMediaActionError(null);
                    setMobileActionsOpen(false);
                    setTrimSource(trimAsset);
                  }}
                >
                  <Scissors size={18} aria-hidden="true" />
                  <NodeFloatingActionLabel>
                    {activeTrim ? '退出裁剪' : '裁剪音频'}
                  </NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              )}
              {splitAsset && splitImage && (
                <NodeFloatingActionButton
                  type="button"
                  className="flow-node-action-button nodrag nopan nowheel"
                  data-node-action="split-image"
                  disabled={writingDisabled || isDerivingMedia}
                  aria-label="拆成四图"
                  aria-busy={isDerivingMedia}
                  title="从当前版本原图创建四个独立图片节点"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleMediaAction('splitImage', splitImage);
                  }}
                >
                  {isDerivingMedia ? (
                    <LoaderCircle className="spin" size={18} aria-hidden="true" />
                  ) : (
                    <LayoutGrid size={18} aria-hidden="true" />
                  )}
                  <NodeFloatingActionLabel>
                    {isDerivingMedia ? '拆图并上传中' : '拆成四图'}
                  </NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              )}
              {mobile &&
                mjActions?.mode === 'grid' &&
                (() => {
                  const allUpscaleSelected = midjourneyQuadrants.every((quadrant) =>
                    isMjItemSelected('upscale', quadrant),
                  );
                  const allVariationSelected = midjourneyQuadrants.every((quadrant) =>
                    isMjItemSelected('variation', quadrant),
                  );
                  const selectedTags = selectedMjItems.map(
                    (item) => `${item.action === 'upscale' ? 'U' : 'V'}${item.index}`,
                  );
                  return (
                    <Popover
                      open={mjMenuOpen}
                      onOpenChange={(open) => {
                        setMjMenuOpen(open);
                        if (!open) setSelectedMjItems([]);
                      }}
                      trigger={['click']}
                      placement="top"
                      destroyOnHidden
                      getPopupContainer={() => document.body}
                      content={
                        <div
                          className="flow-node-mj-menu nodrag nopan nowheel"
                          role="group"
                          aria-label="Midjourney 放大与变体"
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => event.stopPropagation()}
                        >
                          <div className="flow-node-mj-row">
                            <div className="flow-node-mj-row-header">
                              <span className="flow-node-mj-row-label">放大</span>
                              <AntdButton
                                type="link"
                                size="small"
                                className="flow-node-mj-row-toggle"
                                disabled={
                                  writingDisabled || isMjSubmitting || !effectiveUpscaleModel
                                }
                                aria-label={allUpscaleSelected ? '取消全选放大' : '全选放大 U1-U4'}
                                onClick={() => toggleAllMjAction('upscale')}
                              >
                                {allUpscaleSelected ? '取消全选' : '全选'}
                              </AntdButton>
                            </div>
                            <div className="flow-node-mj-buttons">
                              {midjourneyQuadrants.map((quadrant) => {
                                const selected = isMjItemSelected('upscale', quadrant);
                                return (
                                  <AntdButton
                                    key={`U${quadrant}`}
                                    size="small"
                                    type={selected ? 'primary' : 'default'}
                                    aria-pressed={selected}
                                    disabled={
                                      writingDisabled || isMjSubmitting || !effectiveUpscaleModel
                                    }
                                    title={
                                      effectiveUpscaleModel
                                        ? `放大第 ${quadrant} 张（U${quadrant}）`
                                        : '请在节点右侧放大卡片选择模型'
                                    }
                                    aria-label={`放大 U${quadrant}`}
                                    onClick={() => toggleMjItem('upscale', quadrant)}
                                  >
                                    {`U${quadrant}`}
                                  </AntdButton>
                                );
                              })}
                            </div>
                            {!effectiveUpscaleModel && (
                              <span className="flow-node-mj-hint">未配置 mj_upscale 模型</span>
                            )}
                          </div>
                          <div className="flow-node-mj-row">
                            <div className="flow-node-mj-row-header">
                              <span className="flow-node-mj-row-label">变体</span>
                              <AntdButton
                                type="link"
                                size="small"
                                className="flow-node-mj-row-toggle"
                                disabled={
                                  writingDisabled || isMjSubmitting || !effectiveVariationModel
                                }
                                aria-label={
                                  allVariationSelected ? '取消全选变体' : '全选变体 V1-V4'
                                }
                                onClick={() => toggleAllMjAction('variation')}
                              >
                                {allVariationSelected ? '取消全选' : '全选'}
                              </AntdButton>
                            </div>
                            <div className="flow-node-mj-buttons">
                              {midjourneyQuadrants.map((quadrant) => {
                                const selected = isMjItemSelected('variation', quadrant);
                                return (
                                  <AntdButton
                                    key={`V${quadrant}`}
                                    size="small"
                                    type={selected ? 'primary' : 'default'}
                                    aria-pressed={selected}
                                    disabled={
                                      writingDisabled || isMjSubmitting || !effectiveVariationModel
                                    }
                                    title={
                                      effectiveVariationModel
                                        ? `基于第 ${quadrant} 张生成变体（V${quadrant}）`
                                        : '请在节点右侧变体卡片选择模型'
                                    }
                                    aria-label={`变体 V${quadrant}`}
                                    onClick={() => toggleMjItem('variation', quadrant)}
                                  >
                                    {`V${quadrant}`}
                                  </AntdButton>
                                );
                              })}
                            </div>
                            {!effectiveVariationModel && (
                              <span className="flow-node-mj-hint">未配置 mj_variation 模型</span>
                            )}
                          </div>
                          <div className="flow-node-mj-footer">
                            <span className="flow-node-mj-summary">
                              {selectedTags.length > 0
                                ? `已选 ${selectedTags.join('、')}`
                                : '可多选后并发执行'}
                            </span>
                            <div className="flow-node-mj-footer-actions">
                              {selectedMjItems.length > 0 && (
                                <AntdButton
                                  size="small"
                                  aria-label="清空"
                                  disabled={writingDisabled || isMjSubmitting}
                                  onClick={() => setSelectedMjItems([])}
                                >
                                  清空
                                </AntdButton>
                              )}
                              <AntdButton
                                type="primary"
                                size="small"
                                disabled={
                                  writingDisabled || isMjSubmitting || selectedMjItems.length === 0
                                }
                                onClick={() =>
                                  void handleMidjourneySubmit(
                                    selectedMjItems.map((item) => {
                                      const explicitSelection =
                                        item.action === 'upscale'
                                          ? resolvedUpscaleSelection
                                          : resolvedVariationSelection;
                                      if (!explicitSelection.explicit || !explicitSelection.model) {
                                        return item;
                                      }
                                      return {
                                        ...item,
                                        modelAlias: explicitSelection.model.id,
                                        ...(explicitSelection.model.credentialId
                                          ? { credentialId: explicitSelection.model.credentialId }
                                          : {}),
                                      };
                                    }),
                                  )
                                }
                              >
                                {selectedMjItems.length === 0
                                  ? '开始执行'
                                  : selectedMjItems.length === 1
                                    ? `执行 ${selectedTags[0]}`
                                    : `并发执行 (${selectedMjItems.length})`}
                              </AntdButton>
                            </div>
                          </div>
                        </div>
                      }
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        className="flow-node-action-button nodrag nopan nowheel"
                        data-node-action="midjourney-uv"
                        disabled={writingDisabled || isMjSubmitting}
                        aria-label="U/V 放大与变体"
                        aria-expanded={mjMenuOpen}
                        title="选择四宫格中的图片执行放大（U1–U4）或变体（V1–V4）"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => event.stopPropagation()}
                      >
                        {isMjSubmitting ? (
                          <LoaderCircle className="spin" size={18} aria-hidden="true" />
                        ) : (
                          <WandSparkles size={18} aria-hidden="true" />
                        )}
                        <NodeFloatingActionLabel>U/V</NodeFloatingActionLabel>
                      </Button>
                    </Popover>
                  );
                })()}
              {mjActions?.mode === 'quadrant' && (
                <>
                  <NodeFloatingActionButton
                    type="button"
                    className="flow-node-action-button nodrag nopan nowheel"
                    data-node-action="midjourney-upscale"
                    disabled={writingDisabled || isMjSubmitting || !effectiveUpscaleModel}
                    aria-label={`放大 U${mjActions.index}`}
                    title={
                      effectiveUpscaleModel
                        ? `对当前第 ${mjActions.index} 张图执行 Midjourney 放大（U${mjActions.index}）`
                        : '未配置 mj_upscale 模型'
                    }
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleMidjourneySubmit([
                        {
                          action: 'upscale',
                          index: mjActions.index,
                          ...(resolvedUpscaleSelection.explicit && resolvedUpscaleSelection.model
                            ? {
                                modelAlias: resolvedUpscaleSelection.model.id,
                                ...(resolvedUpscaleSelection.model.credentialId
                                  ? { credentialId: resolvedUpscaleSelection.model.credentialId }
                                  : {}),
                              }
                            : {}),
                        },
                      ]);
                    }}
                  >
                    <WandSparkles size={18} aria-hidden="true" />
                    <NodeFloatingActionLabel>{`U${mjActions.index}`}</NodeFloatingActionLabel>
                  </NodeFloatingActionButton>
                  <NodeFloatingActionButton
                    type="button"
                    className="flow-node-action-button nodrag nopan nowheel"
                    data-node-action="midjourney-variation"
                    disabled={writingDisabled || isMjSubmitting || !effectiveVariationModel}
                    aria-label={`变体 V${mjActions.index}`}
                    title={
                      effectiveVariationModel
                        ? `对当前第 ${mjActions.index} 张图生成 Midjourney 变体（V${mjActions.index}）`
                        : '未配置 mj_variation 模型'
                    }
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      void handleMidjourneySubmit([
                        {
                          action: 'variation',
                          index: mjActions.index,
                          ...(resolvedVariationSelection.explicit &&
                          resolvedVariationSelection.model
                            ? {
                                modelAlias: resolvedVariationSelection.model.id,
                                ...(resolvedVariationSelection.model.credentialId
                                  ? { credentialId: resolvedVariationSelection.model.credentialId }
                                  : {}),
                              }
                            : {}),
                        },
                      ]);
                    }}
                  >
                    <WandSparkles size={18} aria-hidden="true" />
                    <NodeFloatingActionLabel>{`V${mjActions.index}`}</NodeFloatingActionLabel>
                  </NodeFloatingActionButton>
                </>
              )}
              {mobile && mediaActionError && (
                <Alert
                  type="error"
                  banner
                  className="flow-node-split-feedback"
                  role="alert"
                  title={mediaActionError}
                />
              )}
              <NodeFloatingActionButton
                type="button"
                className="flow-node-action-button flow-node-download-button nodrag nopan nowheel"
                data-node-action="download"
                disabled={!previewAsset?.contentUrl || isDownloading}
                aria-label={`下载${mediaLabels[data.mediaType]}`}
                aria-busy={isDownloading}
                title={
                  isDownloading
                    ? '正在准备下载'
                    : previewAsset?.contentUrl
                      ? `下载当前回显的${mediaLabels[data.mediaType]}文件`
                      : '暂无可下载内容'
                }
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleDownload();
                }}
              >
                {isDownloading ? (
                  <LoaderCircle className="spin" size={18} aria-hidden="true" />
                ) : (
                  <Download size={18} aria-hidden="true" />
                )}
                <NodeFloatingActionLabel>
                  {isDownloading ? '下载中' : '下载'}
                </NodeFloatingActionLabel>
              </NodeFloatingActionButton>
              {shareableAsset ? (
                <AssetShareButton asset={shareableAsset} presentation="node-toolbar" />
              ) : null}
              {deleteNode ? (
                <NodeFloatingActionButton
                  type="button"
                  className="flow-node-action-button flow-node-delete-button nodrag nopan nowheel"
                  data-node-action="delete"
                  aria-label={`删除节点：${data.label}`}
                  title="删除当前节点及关联连线（支持撤销）"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    deleteNode(id);
                  }}
                >
                  <Trash2 size={18} strokeWidth={2.2} aria-hidden="true" />
                  <NodeFloatingActionLabel>删除</NodeFloatingActionLabel>
                </NodeFloatingActionButton>
              ) : null}
            </>
          ) : (
            <>
              <span className="flow-node-type">{mediaLabels[data.mediaType]}</span>
              <span
                className={`flow-node-mode-badge flow-node-mode-${data.mode}`}
                title={`${modeLabels[data.mode]}模式`}
              >
                {modeLabels[data.mode]}
              </span>
              {!enabled && <span className="flow-node-disabled-badge">停用</span>}
              {data.stale && (
                <span className="flow-node-stale-badge" title="上游内容已变更，节点待更新">
                  待更新
                </span>
              )}
            </>
          )}
          {floatingControls ? null : (
            <>
              {setNodeEnabled ? (
                <Button
                  type="button"
                  className="flow-node-enabled-toggle nodrag nopan nowheel"
                  aria-label={enabled ? '停用节点' : '启用节点'}
                  aria-pressed={enabled}
                  title={enabled ? '停用节点' : '启用节点'}
                  onClick={() => setNodeEnabled(id, !enabled)}
                >
                  <Power size={18} strokeWidth={2.2} aria-hidden="true" />
                </Button>
              ) : null}
              <span
                className={`flow-node-status ${effectivePreviewLoadState === 'error' || presentationState === 'missing' ? 'is-error' : ''}`}
              >
                <RunStatusIcon
                  status={effectiveRunStatus}
                  artifactState={statusArtifactState}
                  videoGenerationLabel={videoGeneration?.label}
                />
              </span>
            </>
          )}
        </NodeActionsContainer>
      )}
      {mjActions &&
      midjourneyActions &&
      !selectionMode &&
      !mobile &&
      !batchView?.hidden &&
      (selected || focusWithin || mjCardMenuOpen) ? (
        <MidjourneyFloatingCards
          mode={mjActions.mode}
          {...(mjActions.mode === 'quadrant' ? { quadrantIndex: mjActions.index } : {})}
          style={floatingControlStyle}
          disabled={writingDisabled || isMjSubmitting}
          upscaleOptions={upscaleModelOptions}
          variationOptions={variationModelOptions}
          upscaleModelValue={upscaleModelValue}
          variationModelValue={variationModelValue}
          upscaleQuadrants={cardUpscaleQuadrants}
          variationQuadrants={cardVariationQuadrants}
          variationRepeatCount={variationRepeatCount}
          onSelectModel={selectMjActionModel}
          onToggleQuadrant={toggleCardQuadrant}
          onToggleAllQuadrants={toggleAllCardQuadrants}
          onVariationRepeatCountChange={handleVariationRepeatCountChange}
          onModelMenuOpenChange={handleModelMenuOpenChange}
          onSubmitCard={handleSubmitCard}
        />
      ) : null}
      <Dialog
        open={renameOpen}
        onOpenChange={(open) => {
          if (open) openRename();
          else cancelRename();
        }}
      >
        {renameOpen && (
          <DialogContent
            className="flow-node-dialog"
            overlayClassName="flow-node-dialog-backdrop"
            aria-labelledby={renameTitleId}
            style={{
              display: 'inline-flex',
              padding: '14px 16px 16px',
              width: 'min(420px, calc(100vw - 32px))',
            }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="flow-node-dialog-header">
              <DialogTitle id={renameTitleId}>重命名节点</DialogTitle>
              <DialogClose asChild>
                <Button
                  type="button"
                  className="flow-node-dialog-close"
                  aria-label="关闭重命名"
                  title="关闭"
                >
                  <X size={17} aria-hidden="true" />
                </Button>
              </DialogClose>
            </div>
            <label className="flow-node-dialog-field">
              <span>节点名称</span>
              <Input
                className="flow-node-label-input"
                aria-label="编辑节点名称"
                placeholder="输入节点名称"
                value={draftLabel}
                autoFocus
                onChange={(event) => setDraftLabel(event.currentTarget.value)}
                onKeyDown={handleRenameKeyDown}
              />
            </label>
            <div className="flow-node-dialog-actions">
              <Button type="button" className="flow-node-dialog-secondary" onClick={cancelRename}>
                取消
              </Button>
              <Button type="button" className="flow-node-dialog-primary" onClick={commitLabel}>
                保存
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
      <Dialog open={infoOpen} onOpenChange={setInfoOpen}>
        {infoOpen && (
          <DialogContent
            className="flow-node-dialog"
            overlayClassName="flow-node-dialog-backdrop"
            aria-labelledby={infoTitleId}
            style={{
              display: 'inline-flex',
              padding: '14px 16px 16px',
              width: 'min(420px, calc(100vw - 32px))',
            }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="flow-node-dialog-header">
              <DialogTitle id={infoTitleId}>节点信息</DialogTitle>
              <DialogClose asChild>
                <Button
                  type="button"
                  className="flow-node-dialog-close"
                  aria-label="关闭节点信息"
                  title="关闭"
                >
                  <X size={17} aria-hidden="true" />
                </Button>
              </DialogClose>
            </div>
            <p className="flow-node-dialog-intro">{nodeIntroduction(data)}</p>
            <dl className="flow-node-info-list">
              <div>
                <dt>名称</dt>
                <dd>{data.label}</dd>
              </div>
              <div>
                <dt>类型</dt>
                <dd>{mediaLabels[data.mediaType]}</dd>
              </div>
              <div>
                <dt>文件大小</dt>
                <dd>{formatAssetFileSize(fileSize)}</dd>
              </div>
              <div>
                <dt>模式</dt>
                <dd>{modeLabels[data.mode]}</dd>
              </div>
              <div>
                <dt>状态</dt>
                <dd>{enabled ? '已启用' : '已停用'}</dd>
              </div>
              <div>
                <dt>运行</dt>
                <dd>
                  {videoGeneration?.label ??
                    (effectiveRunStatus ? runStatusLabel(effectiveRunStatus) : '未运行')}
                </dd>
              </div>
              <div>
                <dt>任务 ID</dt>
                <dd>{data.runId ?? '未记录'}</dd>
              </div>
              {(data.mediaType === 'video' || Boolean(displayedUpstreamTaskId)) &&
              data.mode !== 'source' ? (
                <div>
                  <dt>上游任务 ID</dt>
                  <dd>
                    {displayedUpstreamTaskId ? <code>{displayedUpstreamTaskId}</code> : '尚未返回'}
                  </dd>
                </div>
              ) : null}
              {canRecover ? (
                <div>
                  <dt>手动查询</dt>
                  <dd>
                    <Button
                      type="button"
                      className="flow-node-prompt-link"
                      onClick={() => void handleRecover()}
                      disabled={isRecovering || isRetrying}
                    >
                      {isRecovering ? (
                        <LoaderCircle className="spin" size={13} aria-hidden="true" />
                      ) : (
                        <RefreshCw size={13} aria-hidden="true" />
                      )}
                      {isRecovering ? '查询中' : '查询上游任务'}
                    </Button>
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>节点创建时间</dt>
                <dd>
                  {infoTimes.createdAt ? (
                    <time dateTime={infoTimes.createdAt.dateTime}>{infoTimes.createdAt.label}</time>
                  ) : (
                    '未记录'
                  )}
                </dd>
              </div>
              <div>
                <dt>结果回显时间</dt>
                <dd title="当前展示结果的服务端完成时间，不是浏览器首次加载或新任务的执行时间。">
                  {infoTimes.resultAt ? (
                    <>
                      <time dateTime={infoTimes.resultAt.dateTime}>{infoTimes.resultAt.label}</time>
                      （服务端完成）
                    </>
                  ) : (
                    '未记录'
                  )}
                </dd>
              </div>
              {data.mediaType === 'image' && previewAsset ? (
                <>
                  <div>
                    <dt>实际像素</dt>
                    <dd>
                      {actualImageSize
                        ? `${actualImageSize.width}×${actualImageSize.height}`
                        : '原图尺寸待获取'}
                    </dd>
                  </div>
                  {requestedSize?.size ? (
                    <div>
                      <dt>当前设置</dt>
                      <dd>
                        {requestedSize.size === 'auto'
                          ? '自动'
                          : requestedSize.size.replace('x', '×')}
                      </dd>
                    </div>
                  ) : null}
                  {selectedImageSize?.issue ? (
                    <div>
                      <dt>参数问题</dt>
                      <dd>{selectedImageSize.issue}</dd>
                    </div>
                  ) : null}
                  {imageSizeWarning ? (
                    <div>
                      <dt>像素提示</dt>
                      <dd>{imageSizeWarning}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>下载方式</dt>
                    <dd>原始文件（不缩放）</dd>
                  </div>
                </>
              ) : null}
              {effectiveRunError ? (
                <div>
                  <dt>错误</dt>
                  <dd role="alert">
                    <Typography.Text type="danger">{effectiveRunError}</Typography.Text>
                  </dd>
                </div>
              ) : null}
              <div>
                <dt>耗时</dt>
                <dd>
                  <NodeDurationBadge
                    {...(displayedTiming ? { timing: displayedTiming } : {})}
                    now={durationNow}
                    running={!previewAsset && isNodeRunning(effectiveRunStatus)}
                  />
                </dd>
              </div>
              {previewAsset && isNodeRunning(effectiveRunStatus) ? (
                <div>
                  <dt>当前执行</dt>
                  <dd>
                    <NodeDurationBadge
                      {...(data.nodeTiming ? { timing: data.nodeTiming } : {})}
                      now={durationNow}
                      running
                    />
                  </dd>
                </div>
              ) : null}
              {openPrompt ? (
                <div>
                  <dt>提示词</dt>
                  <dd>
                    <Button
                      type="button"
                      id={`node-prompt-info-trigger-${id}`}
                      className="flow-node-prompt-link"
                      aria-label={`查看生成提示词：${data.label}`}
                      title="查看该节点此次生成真正发送的请求文本"
                      onClick={() => {
                        openPrompt(id);
                      }}
                    >
                      <FileText size={13} aria-hidden="true" />
                      查看生成提示词
                    </Button>
                  </dd>
                </div>
              ) : null}
              {data.stale ? (
                <div>
                  <dt>更新</dt>
                  <dd>上游已变更，节点待更新</dd>
                </div>
              ) : null}
              {retention ? (
                <div>
                  <dt>过期时间</dt>
                  <dd>
                    <time dateTime={retention.expiresAt.dateTime}>{retention.expiresAt.label}</time>
                    {retentionCountdown ? `（${retentionCountdown}）` : null}
                  </dd>
                </div>
              ) : null}
            </dl>
            {latestRun && archiveFailure ? (
              <div className="flow-node-dialog-diagnostics">
                <FailureDiagnostics run={latestRun} />
              </div>
            ) : null}
          </DialogContent>
        )}
      </Dialog>
      {renderDetail !== 'full' && !keepVisualPreview ? (
        <div className="flow-node-preview flow-node-summary" aria-label={`节点摘要：${data.label}`}>
          <Icon size={28} strokeWidth={1.7} aria-hidden="true" />
          <span className="flow-node-summary-label">{data.label}</span>
          <span className="flow-node-summary-status">{statusTooltip}</span>
        </div>
      ) : presentationState === 'preview' && previewAsset ? (
        <div
          className={
            activeTrim
              ? 'flow-node-preview audio-trim-active nodrag nopan nowheel'
              : 'flow-node-preview'
          }
          ref={inlinePreviewRef}
          role={activeTrim ? 'group' : undefined}
          aria-label={activeTrim ? '裁剪音频' : undefined}
          tabIndex={activeTrim ? -1 : undefined}
          onPointerDown={activeTrim ? (event) => event.stopPropagation() : undefined}
          onClick={activeTrim ? (event) => event.stopPropagation() : undefined}
          onKeyDown={
            activeTrim
              ? (event) => {
                  event.stopPropagation();
                  if (isImeKeyboardEvent(event)) return;
                  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                    event.preventDefault();
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    closeTrim();
                  }
                }
              : undefined
          }
        >
          {/* 已固定版本的音频沿用原播放器，避免补写 latestVersion 导致重新挂载和重置进度。 */}
          <AssetPreview
            asset={
              activeTrim && activeTrim.contentUrl !== previewAsset.contentUrl
                ? activeTrim
                : previewAsset
            }
            downloadNode={downloadNode}
            inlineVideoControls={data.mediaType === 'video'}
            preferOriginalVideo={
              Boolean(displayedResultAsset) || retentionMetadata?.generated === true
            }
            audioWaveform={data.mediaType === 'audio'}
            audioTrim={
              activeTrim && trimAudio
                ? {
                    onCancel: closeTrim,
                    onConfirm: (range, signal) => trimAudio(id, activeTrim, signal, range),
                  }
                : undefined
            }
            thumbnail
            className="flow-node-preview-content"
            mode="content"
            canvasNode
            mediaClickPreviewEnabled={editing}
            onTextSave={
              contentHandlers && !writingDisabled
                ? (text) => contentHandlers.saveText(id, text)
                : undefined
            }
            onInteractionChange={setPreviewInteracting}
            onLoadStateChange={handlePreviewLoadState}
            onNaturalSize={
              previewAsset.mediaType === 'image' || previewAsset.mediaType === 'video'
                ? handleNaturalMediaSize
                : undefined
            }
          />
          {(effectiveRunStatus === 'failed' ||
            effectiveRunStatus === 'cancelled' ||
            isRecovering) &&
          presentationState === 'preview' &&
          (canRecover || canRetry) ? (
            <div className="flow-node-preview-recovery">{nodeStateContent}</div>
          ) : null}
        </div>
      ) : (
        nodeStateContent
      )}
      {!floatingControls && nodeLabel}
      {renderDetail !== 'offscreen' &&
      !batchView?.hidden &&
      data.mediaType === 'video' &&
      data.runId &&
      (effectiveRunStatus === 'archiving' || effectiveRunStatus === 'succeeded') ? (
        <ArchivingVideoPreview
          key={data.runId}
          runId={data.runId}
          archiving={effectiveRunStatus === 'archiving'}
        />
      ) : null}
      {retention && previewAsset && renderDetail === 'full' ? (
        <Popover
          open={retentionOpen}
          onOpenChange={setRetentionOpen}
          trigger={mobile ? ['click'] : ['hover', 'focus', 'click']}
          placement="bottom"
          destroyOnHidden
          getPopupContainer={() => document.body}
          title="资源过期时间"
          content={
            <div
              className="flow-node-retention-card nodrag nopan nowheel"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
            >
              <p
                className={`flow-node-retention-countdown${
                  retentionExpired
                    ? ' is-expired'
                    : retentionExpiringSoon
                      ? ' is-expiring-soon'
                      : ''
                }`}
              >
                {retentionCountdown}
              </p>
              <dl className="flow-node-retention-meta">
                <div>
                  <dt>自动清除</dt>
                  <dd>
                    <time dateTime={retention.expiresAt.dateTime}>{retention.expiresAt.label}</time>
                  </dd>
                </div>
                {retention.generatedAt ? (
                  <div>
                    <dt>生成时间</dt>
                    <dd>
                      <time dateTime={retention.generatedAt.dateTime}>
                        {retention.generatedAt.label}
                      </time>
                    </dd>
                  </div>
                ) : null}
              </dl>
              <p className="flow-node-retention-hint">
                {`非管理员生成资源将在 ${formatRetentionDuration(retention.retentionHours)}后自动清除，请及时下载备份。`}
              </p>
            </div>
          }
        >
          <button
            type="button"
            className={`flow-node-expiry-bar nodrag nopan nowheel${
              retentionExpired ? ' is-expired' : retentionExpiringSoon ? ' is-expiring-soon' : ''
            }`}
            aria-label={`资源过期时间：${retention.expiresAt.label}（${retentionCountdown}）`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <Clock3 size={12} aria-hidden="true" />
            <time dateTime={retention.expiresAt.dateTime}>{retentionCountdown}</time>
          </button>
        </Popover>
      ) : null}
      {(() => {
        const loadingMessage = mediaActionKind
          ? mediaDerivationMessages[mediaActionKind].loading
          : uploadProgress !== null
            ? `正在上传 ${uploadProgress}%`
            : isDownloading
              ? (downloadProgress.label ?? '正在准备下载…')
              : null;
        if (!loadingMessage) return null;
        return (
          <div className="flow-node-download-overlay" role="status" aria-live="polite">
            <span className="flow-node-download-pill">
              <LoaderCircle
                className="spin flow-node-download-spinner"
                size={16}
                aria-hidden="true"
              />
              <span className="flow-node-download-text">{loadingMessage}</span>
            </span>
          </div>
        );
      })()}
      {downloadError && (
        <Alert
          type="error"
          banner
          className="flow-node-download-feedback is-error nodrag nopan"
          title={downloadError}
        />
      )}
      {mediaActionError && !mobileActionsOpen && (
        <Alert
          type="error"
          banner
          className="flow-node-download-feedback is-error nodrag nopan"
          role="alert"
          title={mediaActionError}
        />
      )}
      {uploadError && (
        <Alert
          type="error"
          banner
          className="flow-node-upload-feedback is-error nodrag nopan"
          title={uploadError}
          action={
            retryFile ? (
              <AntdButton autoInsertSpace={false} onClick={() => void uploadFile(retryFile)}>
                重试
              </AntdButton>
            ) : undefined
          }
        />
      )}
    </div>
  );
});

function formatGenerationElapsed(milliseconds: number): string {
  const safeMs = Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

/** 独立叶子组件订阅共享时钟，避免每秒计时重渲染整个节点。 */
const GenerationElapsedTime = memo(function GenerationElapsedTime({
  startedAtMs,
  runKey,
  active,
}: {
  startedAtMs?: number;
  runKey: string;
  active: boolean;
}) {
  const validStartedAtMs =
    startedAtMs !== undefined && Number.isFinite(startedAtMs) ? startedAtMs : undefined;
  const originRef = useRef<{ key: string; originMs: number } | null>(null);
  const prev = originRef.current;
  if (!prev) {
    originRef.current = { key: runKey, originMs: validStartedAtMs ?? serverClockNow() };
  } else if (runKey === 'submitting') {
    if (prev.key !== 'submitting') {
      originRef.current = { key: runKey, originMs: serverClockNow() };
    }
  } else if (prev.key === 'submitting') {
    // 从本地提交无缝衔接到服务端运行记录，不因服务端时间戳晚到而倒跳回 00:00。
    const originMs =
      validStartedAtMs !== undefined && validStartedAtMs >= prev.originMs - 5_000
        ? Math.min(prev.originMs, validStartedAtMs)
        : (validStartedAtMs ?? prev.originMs);
    originRef.current = { key: runKey, originMs };
  } else if (prev.key !== runKey) {
    originRef.current = { key: runKey, originMs: validStartedAtMs ?? serverClockNow() };
  } else if (validStartedAtMs !== undefined && validStartedAtMs < prev.originMs) {
    originRef.current = { key: runKey, originMs: validStartedAtMs };
  }
  const now = useSharedNodeClock(active);
  const elapsedText = formatGenerationElapsed(Math.max(0, now - originRef.current!.originMs));
  return (
    <div className="flow-node-generation-footer">
      <span className="flow-node-generation-elapsed" aria-label={`已耗时 ${elapsedText}`}>
        <Clock3 size={12} aria-hidden="true" />
        <span className="flow-node-generation-elapsed-label">已耗时</span>
        <span className="flow-node-generation-elapsed-value">{elapsedText}</span>
      </span>
    </div>
  );
});

function NodeStateContent({
  state,
  status,
  videoGenerationLabel,
  progress,
  startedAtMs,
  runKey = 'running',
  timerActive = true,
  error,
  canRetry,
  canRecover,
  isRetrying,
  retryError,
  createsNewVideo,
  showUnconfirmedVideoSubmission,
  onRetry,
  isRecovering,
  recoverError,
  onRecover,
  stoppable,
  stopRequested,
  onStop,
  canForceFail = false,
  onForceFail,
  emptyLabel,
  emptyHint,
  icon,
}: {
  state: NodePresentationState;
  status?: RunStatus;
  videoGenerationLabel?: string;
  progress?: number;
  startedAtMs?: number;
  runKey?: string;
  timerActive?: boolean;
  error?: string;
  canRetry: boolean;
  canRecover: boolean;
  isRetrying: boolean;
  retryError: string | null;
  createsNewVideo: boolean;
  showUnconfirmedVideoSubmission: boolean;
  onRetry: () => void;
  isRecovering: boolean;
  recoverError: string | null;
  onRecover: () => void;
  stoppable: boolean;
  stopRequested: boolean;
  onStop?: () => void | Promise<void>;
  canForceFail?: boolean;
  onForceFail?: () => void | Promise<void>;
  emptyLabel: string;
  /** 只在空态展示的下一步提示，不改变运行和失败状态。 */
  emptyHint?: string;
  icon: ReactNode;
}) {
  if (state === 'running') {
    const label = isRecovering
      ? '获取原任务资源中…'
      : status === 'archiving' || status === 'cancel_requested'
        ? runStatusLabel(status)
        : (videoGenerationLabel ?? '生成中');
    const normalizedProgress =
      typeof progress === 'number' && Number.isFinite(progress)
        ? Math.min(100, Math.max(0, progress))
        : undefined;
    return (
      <div
        className="flow-node-placeholder flow-node-runtime-state flow-node-generation-card"
        role="status"
        aria-live="polite"
      >
        <div className="flow-node-generation-stage" aria-hidden="true">
          <span className="flow-node-generation-grid" />
          <span className="flow-node-generation-block is-a" />
          <span className="flow-node-generation-block is-b" />
          <span className="flow-node-generation-block is-c" />
        </div>
        <div className="flow-node-generation-panel">
          <div className="flow-node-generation-emblem" aria-hidden="true">
            <span className="flow-node-generation-emblem-orbit is-outer" />
            <span className="flow-node-generation-emblem-orbit is-inner" />
            <span className="flow-node-generation-emblem-core" />
          </div>
          <div className="flow-node-generation-heading">
            <span className="flow-node-generation-indicator" aria-hidden="true" />
            <span className="flow-node-generation-label">{label}</span>
          </div>
          <div className="flow-node-generation-progress">
            {normalizedProgress !== undefined || !videoGenerationLabel ? (
              <div className="flow-node-generation-progress-meta">
                <span className="flow-node-generation-progress-caption">
                  {normalizedProgress === undefined ? '处理中' : '任务进度'}
                </span>
                {normalizedProgress !== undefined ? (
                  <span
                    className="flow-node-progress"
                    aria-label={`运行进度 ${normalizedProgress}%`}
                  >
                    {normalizedProgress}%
                  </span>
                ) : null}
              </div>
            ) : null}
            <div
              className={`flow-node-progress-track${normalizedProgress === undefined ? ' is-indeterminate' : ''}`}
              role="progressbar"
              aria-label="运行进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={normalizedProgress}
              aria-valuetext={
                normalizedProgress === undefined
                  ? `${videoGenerationLabel ? label : '处理中'}，具体进度暂不可用`
                  : undefined
              }
            >
              <span
                className="flow-node-progress-fill"
                style={
                  normalizedProgress === undefined ? undefined : { width: `${normalizedProgress}%` }
                }
              />
            </div>
          </div>
          <GenerationElapsedTime startedAtMs={startedAtMs} runKey={runKey} active={timerActive} />
          {stoppable ? (
            <Button
              type="button"
              className="button button-secondary flow-node-stop nodrag nopan"
              onClick={() => void onStop?.()}
              disabled={stopRequested}
              title="仅在请求尚未发送到上游时停止"
            >
              <Square size={13} aria-hidden="true" />
              {stopRequested ? '停止中' : '停止'}
            </Button>
          ) : null}
          {canForceFail ? (
            <Button
              type="button"
              className="button button-secondary flow-node-stop flow-node-force-fail nodrag nopan"
              onClick={() => void onForceFail?.()}
              title="仅未发送到上游或超过 8900 秒无响应的死任务可强行中断释放卡片"
            >
              <TriangleAlert size={13} aria-hidden="true" />
              强行中断
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  if (state === 'failed' || state === 'cancelled' || state === 'missing') {
    const message =
      state === 'missing'
        ? '产物不存在或已失效'
        : state === 'cancelled'
          ? '运行已取消'
          : error || '生成失败，请检查运行详情';
    return (
      <Alert
        type="error"
        showIcon
        banner
        className="flow-node-placeholder flow-node-runtime-state is-error"
        icon={
          state === 'cancelled' ? (
            <X size={21} aria-hidden="true" />
          ) : (
            <TriangleAlert size={21} aria-hidden="true" />
          )
        }
        title={
          <span className="flow-node-state-message" title={message}>
            {state === 'failed' && showUnconfirmedVideoSubmission ? (
              <>
                上游是否受理尚未确认，请先核对原任务，避免重复计费。
                <br />
              </>
            ) : null}
            {message}
          </span>
        }
        description={
          retryError || recoverError ? (
            <>
              {retryError ? <span className="flow-node-retry-error">{retryError}</span> : null}
              {recoverError ? <span className="flow-node-retry-error">{recoverError}</span> : null}
            </>
          ) : undefined
        }
        action={
          canRecover || canRetry ? (
            <div className="flow-node-retry-actions">
              {canRecover ? (
                <AntdButton
                  autoInsertSpace={false}
                  className="flow-node-recover nodrag nopan"
                  onClick={onRecover}
                  disabled={isRecovering || isRetrying}
                  icon={<Download size={13} aria-hidden="true" />}
                  loading={
                    isRecovering
                      ? { icon: <LoaderCircle className="spin" size={13} aria-hidden="true" /> }
                      : false
                  }
                  title="尝试查询原上游任务；任务不可恢复时会提示原因，不会重新提交生成请求"
                >
                  {isRecovering ? '获取中…' : '获取资源'}
                </AntdButton>
              ) : null}
              {canRetry ? (
                <AntdButton
                  autoInsertSpace={false}
                  className="flow-node-retry nodrag nopan"
                  onClick={onRetry}
                  disabled={isRetrying || isRecovering}
                  icon={<RefreshCw size={13} aria-hidden="true" />}
                  loading={
                    isRetrying
                      ? { icon: <LoaderCircle className="spin" size={13} aria-hidden="true" /> }
                      : false
                  }
                >
                  {isRetrying ? '提交中…' : createsNewVideo ? '创建新视频' : '重试生成'}
                </AntdButton>
              ) : null}
            </div>
          ) : undefined
        }
      />
    );
  }

  if (state === 'preview') return null;

  return (
    <div className="flow-node-placeholder">
      {icon}
      <span>{emptyLabel}</span>
      {emptyHint ? <span className="flow-node-recreation-hint">{emptyHint}</span> : null}
    </div>
  );
}

/**
 * 按节点模式和媒体类型生成简短介绍，供信息对话框展示。
 * @param data 当前节点数据。
 * @returns 中文介绍文案。
 */
function nodeIntroduction(data: AssetFlowNode['data']): string {
  const media = mediaLabels[data.mediaType];
  if (data.mode === 'source') {
    return `来源${media}节点，把已有${media}素材放入画布，供下游节点引用。`;
  }
  return `生成${media}节点，根据提示词和上游输入生成${media}。`;
}

/**
 * 悬浮栏状态图标的文字提示。
 * @param status 运行状态。
 * @param artifactState 产物加载状态。
 * @returns 提示文案。
 */
function nodeStatusTooltip(status?: RunStatus, artifactState?: AssetPreviewLoadState): string {
  if (artifactState === 'error') return '产物加载失败';
  if (artifactState === 'missing') return '产物不可用';
  if (artifactState === 'loading') return '产物加载中';
  if (!status) return '未运行';
  return nodeRunStatusLabel(status);
}

function RunStatusIcon({
  status,
  artifactState,
  videoGenerationLabel,
}: {
  status?: RunStatus;
  artifactState?: AssetPreviewLoadState;
  videoGenerationLabel?: string;
}) {
  if (artifactState === 'error') return <X size={16} aria-label="产物加载失败" />;
  if (artifactState === 'missing') return <TriangleAlert size={16} aria-label="产物不可用" />;
  if (artifactState === 'loading') {
    return <LoaderCircle className="spin" size={16} aria-label="产物加载中" />;
  }
  if (status === 'succeeded') return <Check size={16} aria-label="运行成功" />;
  if (status === 'failed' || status === 'cancelled') return <X size={16} aria-label="运行失败" />;
  if (status === 'cancel_requested') {
    return <Clock3 size={16} aria-label={videoGenerationLabel ?? '等待运行'} />;
  }
  if (status === 'archiving') {
    return <LoaderCircle className="spin" size={16} aria-label="归档中" />;
  }
  if (
    status === 'queued' ||
    status === 'preparing' ||
    status === 'running' ||
    status === 'processing'
  ) {
    return (
      <LoaderCircle className="spin" size={16} aria-label={videoGenerationLabel ?? '请求中'} />
    );
  }
  return <Circle size={14} aria-label="未运行" />;
}

function getNodePresentationState(
  data: AssetFlowNode['data'],
  previewAsset?: Asset,
  runStatus: RunStatus | undefined = data.runStatus,
): NodePresentationState {
  if (previewAsset?.contentUrl && (data.manualOutput || data.resultAsset || data.videoRecreation))
    return 'preview';
  if (
    runStatus === 'queued' ||
    runStatus === 'preparing' ||
    runStatus === 'running' ||
    runStatus === 'processing' ||
    runStatus === 'archiving' ||
    runStatus === 'cancel_requested'
  ) {
    return 'running';
  }
  if (runStatus === 'failed') return 'failed';
  if (runStatus === 'cancelled') return 'cancelled';
  if (runStatus === 'succeeded' && !previewAsset?.contentUrl) return 'missing';
  if (previewAsset?.contentUrl) return 'preview';
  if (data.mode === 'source') return 'missing';
  return 'empty';
}

/** 来源配置只保存资源名和冻结版本；按已知后缀标识预览类型，未知格式不冒充 MP4。 */
function videoMimeTypeFromFilename(name: string): string {
  const extension = name.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (extension === 'webm') return 'video/webm';
  if (extension === 'mov') return 'video/quicktime';
  if (extension === 'm4v') return 'video/x-m4v';
  if (extension === 'avi') return 'video/x-msvideo';
  if (extension === 'mp4') return 'video/mp4';
  return 'video/unknown';
}

/**
 * 当公共运行记录仅包含生成资产标识时，构造受保护的 API 路径。
 * 内联或仅有远程地址的结果没有本地资产边界，必须等待供应商 URL；
 * 缺少版本时使用资产最新版本端点，避免成功结果无法回显。
 */
function getResultAssetContentUrl(assetId: string, version?: number): string {
  if (!assetId || assetId.startsWith('inline_') || assetId.startsWith('remote_')) {
    return '';
  }
  const encodedId = encodeURIComponent(assetId);
  return version === undefined
    ? `/v1/assets/${encodedId}/content`
    : `/v1/assets/${encodedId}/versions/${version}/content`;
}

export function runStatusLabel(status: RunStatus) {
  const labels: Record<RunStatus, string> = {
    draft: '草稿',
    queued: '排队中',
    preparing: '准备中',
    running: '运行中',
    processing: '处理中',
    archiving: '归档中',
    succeeded: '已完成',
    failed: '失败',
    cancel_requested: '取消中',
    cancelled: '已取消',
  };
  return labels[status];
}

/** 节点请求期间统一显示稳定文案，任务详情仍保留真实执行阶段。 */
function nodeRunStatusLabel(status: RunStatus): string {
  return ['queued', 'preparing', 'running', 'processing'].includes(status)
    ? '请求中'
    : runStatusLabel(status);
}

/**
 * 视频节点的紧凑输入摘要。绝对定位在预览上方，不参与外部尺寸计算。
 */
const VideoInputSummary = memo(function VideoInputSummary({
  nodeId,
  videoMode,
  isVideoUpscale = false,
  targetResourceRefs,
}: {
  nodeId: string;
  videoMode?: VideoMode;
  isVideoUpscale?: boolean;
  targetResourceRefs?: AssetFlowNode['data']['resourceRefs'];
}) {
  const edges = useNodeConnections({ id: nodeId, handleType: 'target' });
  const knownAssets = useContext(AssetRetentionContext);
  const sources = useStore(
    useCallback(
      (state: ReactFlowState) => {
        const connected = new Map<string, AssetFlowNode>();
        for (const { source: sourceId } of edges) {
          if (connected.has(sourceId)) continue;
          const source = state.nodeLookup.get(sourceId)?.internals.userNode as
            AssetFlowNode | undefined;
          if (source) connected.set(sourceId, source);
        }
        return connected;
      },
      [edges],
    ),
    (previous, next) => {
      if (previous.size !== next.size) return false;
      // 拖动会替换节点对象，摘要只依赖节点数据。
      for (const [id, source] of previous) {
        if (next.get(id)?.data !== source.data) return false;
      }
      return true;
    },
  );
  const { roles, counts, pending } = useMemo(
    () => summarizeConnectedVideoInputs(nodeId, sources, edges, knownAssets, targetResourceRefs),
    [nodeId, sources, edges, knownAssets, targetResourceRefs],
  );
  const resolvedMode = displayVideoMode({ videoMode }, roles);
  const chips = [...counts.entries()].map(([role, count]) => ({
    role,
    count,
    label: videoInputRoleLabel(role, resolvedMode),
  }));
  const total = chips.reduce((sum, chip) => sum + chip.count, 0);
  if (isVideoUpscale) {
    const hasAttachedVideo = Boolean(
      targetResourceRefs?.some((ref) => ref.mediaType === 'video' && ref.attached !== false),
    );
    const hasVideoInput = total > 0 || hasAttachedVideo;
    return (
      <div
        className="flow-node-input-summary"
        aria-label={`视频超分输入：${hasVideoInput ? '已选源视频' : '未选源视频'}`}
      >
        <span className="flow-node-input-chip is-upscale">视频超分 · 2×</span>
        {hasVideoInput ? (
          <span className="flow-node-input-chip is-ready">已选源视频</span>
        ) : pending.length > 0 ? (
          <span
            className="flow-node-input-chip is-needed"
            title={pending.map((item) => `${item.label}：${item.reason}`).join('；')}
          >
            待补齐 ×{pending.length}
          </span>
        ) : (
          <span className="flow-node-input-chip is-needed">未选源视频</span>
        )}
      </div>
    );
  }
  return (
    <div
      className="flow-node-input-summary"
      aria-label={`视频输入 ${total} 项${pending.length ? `，${pending.length} 项待补齐` : ''}`}
    >
      <span className="flow-node-input-chip">{videoModeLabels[resolvedMode]}</span>
      {chips.map((chip) => (
        <span key={chip.role} className="flow-node-input-chip">
          {chip.label}
          {chip.count > 1 ? ` ×${chip.count}` : ''}
        </span>
      ))}
      {pending.length > 0 && (
        <span
          className="flow-node-input-chip"
          title={pending.map((item) => `${item.label}：${item.reason}`).join('；')}
        >
          待补齐 ×{pending.length}
        </span>
      )}
    </div>
  );
});

const MemoAssetNode = memo(AssetNode);
export const nodeTypes = {
  text: MemoAssetNode,
  image: MemoAssetNode,
  audio: MemoAssetNode,
  video: MemoAssetNode,
};
