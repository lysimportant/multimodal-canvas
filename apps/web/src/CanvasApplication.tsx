import { readCanvasDraft, backupCanvasDraft, writeCanvasDraft } from './canvas-draft-storage';
import { readLastProjectId, rememberProject } from './state/last-project';
import {
  searchProjectResources,
  type ProjectResourceSearchOptions,
} from './project-resource-search';
import { useCanvasDraft } from './use-canvas-draft';
import { CanvasAssistantPanel } from './assistant/CanvasAssistantPanel';
import { createNodeDragDropAssistantGuard } from './assistant/assistant-context';
import {
  ImageComparisonCatalogContext,
  type ImageComparisonCatalog,
} from './workspace/image-comparison-context';
import { useAppNotice } from './use-app-notice';
import { isBrowserNetworkError, retryNetworkRead } from './network-error';
import { useNodeFocusOffer } from './use-node-focus-offer';
import { useNodeCompletionSound } from './workspace/useNodeCompletionSound';
import {
  createGenerationRevisionReader,
  mergeIndependentCanvasEdits,
  mergeRemoteCanvasRuntime,
  remoteCanvasMatches,
} from './canvas-remote-sync';
import {
  confirmsCanvasPositionPatch,
  isCanvasPositionPatchUnsupported,
  planCanvasPositionPatch,
} from './canvas-position-patch';
import { CanvasHistory } from './canvas-history';
import { planCanvasConnections, type CanvasConnection } from './canvas-connection-plan';
import {
  arrangeCanvasNodes,
  arrangeSelectedCanvasNodes,
  type SelectionLayoutDirection,
} from './canvas-auto-arrange';
import './workspace/canvas-arrange-button.css';
import { MobileWorkspacePanel, useMobileWorkspace } from './workspace/MobileWorkspacePanel';
import {
  CanvasOnboardingTour,
  hasCompletedCanvasOnboarding,
} from './workspace/CanvasOnboardingTour';
import { CanvasPersistence, sameCanvasContent, type CanvasSnapshot } from './canvas-persistence';
import {
  applyIndexedNodePositionChanges,
  reuseNodeContentSnapshot,
  useNodeStateIds,
} from './workspace/canvas-drag-performance';
import { applyCanvasRunBatch, type CanvasRunChange } from './canvas-run-batch';
import { Alert, Dropdown, Modal, Typography } from 'antd';
import { Input as UiInput, Button as UiButton, type FilePickerHandle } from '@multimodal-canvas/ui';
import {
  Archive,
  Bot,
  Check,
  ChevronDown,
  Clock3,
  Download,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  HelpCircle,
  LayoutGrid,
  LoaderCircle,
  Menu,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  Pencil,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Redo2,
  Square,
  Undo2,
  Upload,
  Video,
  WandSparkles,
  X,
} from 'lucide-react';
import {
  ReactFlowProvider,
  applyEdgeChanges,
  applyNodeChanges,
  useEdgesState,
  useNodesState,
  useStoreApi,
  type OnEdgesChange,
  type OnNodesChange,
} from '@xyflow/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createStore } from 'zustand';
import { fetchSkillLibrary } from './skill-library';
import { serverClockNow } from './server-clock';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type DragEvent,
  type InputHTMLAttributes,
  type MouseEvent,
  type SetStateAction,
} from 'react';

import {
  type Asset,
  type CanvasDocument,
  type CanvasGroup,
  type MediaType,
  type NodeMode,
  type NodeResourceRef,
  type PromptDocument,
  type PromptMention,
  type PromptSkill,
  type RunRecord,
  type VideoCompletionAction,
  type VideoFrameRole,
  type VideoMode,
  type VideoRecreationConfig,
  type VideoReferenceSyntax,
  assetSchema,
  videoRecreationConfigSchema,
  isPortConnectionAllowed,
  isVideoUpscaleModel,
  getEffectivePromptDocument,
  withVideoPromptAffixes,
  getNodeGenerationCount,
  isValidGenerationCount,
  renderPromptDocument,
  mentionDisplayName,
  defaultResourceDisplayName,
  nodeResourceRefSchema,
  resolveImageOutputParameters,
  normalizeImageOutputParameters,
  readMidjourneyOperation,
  midjourneyModelAction,
  CANVAS_NODE_CARD_GAP,
  CANVAS_NODE_VERTICAL_GAP,
  placeCanvasNodeCard,
} from '@multimodal-canvas/domain';
import {
  fromCanvasDocument,
  copyCanvasSelection,
  pasteCanvasClipboard,
  parseCanvasClipboard,
  serializeCanvasClipboard,
  markDownstreamNodesStale,
  withNodeAutoGrowthLimit,
  getNewNodeDimensions,
  withoutNodeAutoGrowthLimit,
  assignNodeToGroup,
  expandGroupToFitNode,
  createCanvasGroup,
  nodeCenter,
  normalizeCanvasGroups,
  pruneGroupMembers,
  reconcileCanvasGroupMembers,
  resizeCanvasGroup,
  resolveDropTargetGroup,
  translateGroup,
  type CanvasClipboard,
  type AssetFlowNode,
  type FlowEdge,
} from './canvas-utils';
import { isUploadSession, transferInitializedUpload, type UploadInitResult } from './inline-upload';
import {
  assertUploadSize,
  buildUploadCompletePayload,
  buildUploadInitPayload,
  type CanvasUploadProgress,
  createCanvasUploadProgress,
  createCanvasUploadQueue,
  resolveCompleteUrl,
  resolveUploadUrl,
  sha256Hex,
  type UploadTransferProgress,
  uploadFailureMessage,
  UPLOAD_TIMEOUT_MS,
} from './upload-utils';
import {
  createIncrementedNodeLabel,
  createUniqueNodeLabel,
  resolveCatalogCredentialIdForSelection,
} from './app-contract-utils';
import {
  getNextElevatedNodeZIndex,
  getNodePlacementRightOf,
  placeUploadedCanvasNode,
} from './workspace/canvas-position';
import {
  checkBatchSize,
  createBatchAssetReader,
  createGenerationBatch,
  DEFAULT_CANVAS_BODY_LIMIT_BYTES,
  groupsForGenerationBatch,
} from './workspace/generation-batch';
import {
  collectConnectedPromptAssets,
  createConnectedResourceReferenceId,
  createSelectedNodesPromptDocument,
  hasVideoUpscaleInput,
  missingReferenceAssetVersions,
} from './workspace/connected-prompt-assets';
import {
  ensureReferenceAssetVersions,
  hydrateMissingReferenceAssetVersions,
} from './workspace/reference-asset-versions';
import { pruneDeletedAssets } from './workspace/deleted-assets';
import {
  collectCanvasReferencedAssetIds,
  collectDeletableNodeAssets,
} from './workspace/node-delete-assets';
import type { ResourceMentionSelection } from './ResourceMentionEditor';
import { connectSelectedMention } from './workspace/mention-connection';
import { projectGenerationBatches } from './workspace/generation-batch-view';
import {
  addNodeResourceReference,
  applyVideoFrameConnectionChanges,
  attachUploadedNodeResource,
  clearNodeVideoFrameResource,
  disconnectCanvasEdges,
  promoteNodeVideoFrameResources,
  removeNodeResourceReference,
  reorderNodeResources,
  resolveUploadedVideoFrameRole,
  setNodeVideoFrameResource,
  swapNodeVideoFrameResources,
  type NodeResourceIdentity,
} from './workspace/node-resource-actions';
import {
  retainNodeResourceReferences,
  projectConnectedPromptDocument,
  renameConnectedPromptDocument,
} from './resource-mention-sync';
import {
  appendGeneratedContentToPrompt,
  canForkNewNode,
  createUniqueForkLabel,
  findReadyFinalFrameImageNode,
  freezeImageEditSource,
  imageForkPromptOverride,
  inheritedGenerateData,
  nodeHasPrompt,
  type NodeRunPromptOverride,
  type NodeRunTarget,
} from './workspace/fork-generate-node';
import {
  fetchNodeEchoText,
  nodeEchoAssetVersion,
  resultAssetContentUrl,
} from './workspace/node-echo-text';
import { fetchAssetVersions } from './result-versions';
import {
  applyVideoRecreationConfig,
  recreationGenerationIssue,
} from './workspace/video-recreation-node';
import {
  fetchAssetRequestPrompt,
  fetchRunRequestPrompt,
  saveRequestPromptSummary,
} from './request-prompts';
import { prepareGenerationRequests } from './generation-client';
import { isUnknownVideoSubmission } from './FailureDiagnostics';
import {
  collectEmptyNodeCandidates,
  findBlockingEmptyUpstreamNodes,
  formatBlockingEmptyUpstreamMessage,
  hasRetainedResult,
  isActiveRunStatus,
  type EmptyNodeRuntimeState,
} from './workspace/empty-node-rules';
import type { ClearActionCounts } from './workspace/ClearCanvasMenu';
import {
  evictImageThumbnailAsset,
  primeUploadedImageThumbnail,
} from './workspace/image-thumbnail-cache';
import type { PendingCanvasUpload } from './workspace/CanvasUploadPreviews';
import type { RequestPromptDialogState } from './workspace/RequestPromptDialog';
import {
  buildConnectedGenerateNodeConnection,
  validateResolvedCanvasConnection,
  validateCanvasConnection,
  type ConnectedGenerateNodeRequest,
} from './connection-utils';
import { isCanvasShortcutTarget, shouldUseNativeTextShortcut } from './keyboard-utils';
import { isImeKeyboardEvent, useImeDraft } from './ime';
import { downloadProjectExport, fetchProjectExport, type ProjectExportKind } from './export-utils';
import { CommandPalette, type CommandPaletteCommand } from './CommandPalette';
import { AppNavigation } from './navigation';
import { AccountMenu, useAccountActions } from './navigation/AccountMenu';
import { CanvasBalance } from './workspace/CanvasBalance';
const ManagementPage = lazy(() =>
  import('./management').then((module) => ({ default: module.ManagementPage })),
);
const ProjectHub = lazy(() =>
  import('./ProjectHub').then((module) => ({ default: module.ProjectHub })),
);
const AgentConnectionPanel = lazy(() =>
  import('./workspace/AgentConnectionPanel').then((module) => ({
    default: module.AgentConnectionPanel,
  })),
);
const ReversePromptPanel = lazy(() =>
  import('./workspace/ReversePromptPanel').then((module) => ({
    default: module.ReversePromptPanel,
  })),
);
const RequestPromptDialog = lazy(() =>
  import('./workspace/RequestPromptDialog').then((module) => ({
    default: module.RequestPromptDialog,
  })),
);
const SkillWorkbench = lazy(() =>
  import('./workspace/SkillWorkbench').then((module) => ({ default: module.SkillWorkbench })),
);
const SettingsPanel = lazy(() =>
  import('./workspace/SettingsPanel').then((module) => ({ default: module.SettingsPanel })),
);
import { fetchProjects, projectQueryKeys, type ProjectSummary } from './query/projects';
import { appPaths, shouldInterceptAppLink, type AppRoute } from './routing';
import {
  resolveNodeMidjourneyActions,
  resolveNodeSplitImage,
  resolveNodePreviewAsset,
  resolveNodeTrimAudio,
  runStatusLabel,
  sortMidjourneyActionItems,
  type NodeMediaDerivationHandler,
  type NodeMidjourneyActionInput,
  type NodeVideoFrameHandler,
  type AudioTrimRange,
  type NodeAudioTrimHandler,
} from './workspace/AssetNode';
import { resolveAssetShareVersion } from './workspace/AssetShareButton';
import { splitImageGrid } from './workspace/split-image-grid';
import { captureVideoFrame, type VideoFrameSelection } from './workspace/video-recreation-frames';
import { AssetLibraryModal } from './workspace/AssetLibraryModal';
import { ResourcePanel } from './workspace/ResourcePanel';
import { canvasAssetSeeds, useProjectAssets } from './use-project-assets';
import { TopbarEditTools } from './workspace/CanvasToolFlyout';
import {
  AppearancePicker,
  appearanceMenuActions,
  appearanceThemeOptions,
} from './workspace/AppearancePicker';
import { WorkflowCanvas } from './workspace/WorkflowCanvas';
import { canvasViewportMemoryKey } from './workspace/canvas-viewport-memory';
import {
  createNodeRunControlStore,
  type NodeRunControlStore,
  useNodeRunControl,
} from './workspace/node-run-control';
import {
  applyNodeGenerationDefaults,
  getAudioParameterIssue,
  resolvePreviousOperationSeed,
  type InferenceStrength,
} from './workspace/NodeQuickEditor';
import { createOperationLogId, recordOperationLog } from './operation-log';
import { synchronizeNewApiAccount } from './query/account-sync';
import { usePlatformModelCatalogQuery, useCustomGroupsModelQuery } from './query/models';
import {
  useCustomApiGroupsStore,
  getCustomApiVisibleForUsers,
} from './state/workspace-preferences';
import {
  mergeRunUpdate,
  hasRunRecordChanged,
  shouldApplyRunUpdate,
  type ClientRunRecord,
  type RunUpdate,
} from './run-update-utils';
import { useWorkspacePreferences } from './state/workspace-preferences';
import { readNodeModelPreference, writeNodeModelPreference } from './state/node-model-preferences';
import {
  API_BASE_URL,
  ASSET_DRAG_TYPE,
  formatBytes,
  mediaIcons,
  mediaLabels,
  modeLabels,
  type AssetFilter,
  type ModelEntry,
  type ModelSelection,
  type AiSettings,
  type ModelDefaults,
} from './workspace/contracts';
import {
  apiFetch,
  AuthSessionChangedError,
  getAuthSessionGeneration,
  openAuthEventStream,
  readAuthSession,
  type AuthUser,
} from './auth-client';

import '@xyflow/react/dist/style.css';

const CANVAS_DRAFT_KEY_PREFIX = 'multimodal-canvas:canvas';
const BACKGROUND_READ_RETRY_DELAYS = [250, 1_000];
const RUN_READ_RETRY_DELAYS = [500, 1_500, 4_000];

function canvasRateLimitDelay(status: number, body: { code?: string; retryAfterSeconds?: number }) {
  const seconds = body.retryAfterSeconds;
  return status === 429 &&
    body.code === 'rate_limit_exceeded' &&
    typeof seconds === 'number' &&
    Number.isSafeInteger(seconds) &&
    seconds >= 1 &&
    seconds <= 60
    ? seconds * 1000
    : undefined;
}
const EMPTY_COMMAND_PALETTE_COMMANDS: readonly CommandPaletteCommand[] = [];
const EMPTY_ASSISTANT_ITEMS = [] as const;
const CANVAS_SAVE_NETWORK_ERROR = '网络连接中断，画布保存未确认，请在连接恢复后手动保存';
const CANVAS_SYNC_SAVE_ERROR = '画布正在同步，当前更改尚未保存到项目';
const PROJECT_SWITCH_SAVE_TIMEOUT_MS = 10_000;

class RunStatusNetworkError extends Error {
  constructor() {
    super('网络连接中断，暂时无法确认任务状态，请在连接恢复后查看运行记录');
  }
}

const audioExtractionErrors = new Map([
  ['no_audio_track', '视频没有可用音轨'],
  ['invalid_video', '无法读取视频音轨'],
  ['audio_too_large', '分离出的音频超过大小限制'],
  ['ffmpeg_unavailable', '音频分离服务暂不可用'],
  ['audio_timeout', '音频分离超时，请重试'],
  ['audio_busy', '音频分离服务繁忙，请稍后重试'],
  ['source_missing', '原视频或指定版本已不可用'],
  ['source_too_large', '原视频超过大小限制'],
  ['asset_archived', '原视频已归档，无法分离音频'],
  ['project_not_found', '项目已不存在，无法分离音频'],
  ['project_archived', '项目已归档，无法分离音频'],
  ['invalid_request', '音频分离参数无效'],
]);
const audioTrimErrors = new Map([
  ['invalid_request', '请检查裁剪范围是否在原音频时长内'],
  ['invalid_video', '无法读取或裁剪原音频，请检查选段和音频格式'],
  ['audio_too_large', '裁剪后的音频超过大小限制'],
  ['ffmpeg_unavailable', '音频裁剪服务暂不可用'],
  ['audio_timeout', '音频裁剪超时，请重试'],
  ['audio_busy', '音频服务繁忙，请稍后重试'],
  ['source_missing', '原音频或指定版本已不可用'],
  ['source_too_large', '原音频超过大小限制'],
  ['asset_archived', '原音频已归档，无法裁剪'],
  ['project_not_found', '项目已不存在，无法裁剪音频'],
  ['project_archived', '项目已归档，无法裁剪音频'],
]);

type CanvasApiDocument = CanvasDocument;
type CanvasResponse = {
  canvas?: CanvasApiDocument;
  deletedAssetIds?: string[];
  imageUploadMode?: 'project-multipart';
};
/** 只写入本机草稿，记录上一页可能已提交但尚未确认的画布内容。 */
type LocalCanvasDraft = CanvasDocument & { pendingWrites?: readonly CanvasDocument[] };

type CanvasNodeOrder = { nodes: readonly { id: string }[] };

function sameCanvasNodeOrder(left: CanvasNodeOrder, right: CanvasNodeOrder): boolean {
  return (
    left.nodes.length === right.nodes.length &&
    left.nodes.every((node, index) => node.id === right.nodes[index]!.id)
  );
}

/** 内容匹配后只按冻结提交调整节点顺序，所有持久化字段仍来自服务端。 */
function alignConfirmedCanvasNodes(
  remote: CanvasDocument,
  submitted: CanvasNodeOrder | undefined,
): CanvasDocument {
  if (!submitted || sameCanvasNodeOrder(remote, submitted)) return remote;
  const nodesById = new Map(remote.nodes.map((node) => [node.id, node]));
  return { ...remote, nodes: submitted.nodes.map(({ id }) => nodesById.get(id)!) };
}

function findPendingCanvasWrite(
  remote: CanvasDocument,
  revision: number,
  pendingWrites: readonly CanvasDocument[],
  checkedSubmission?: CanvasNodeOrder,
): { nodeOrder?: CanvasNodeOrder } | undefined {
  if (remote.revision !== revision + 1)
    return checkedSubmission ? { nodeOrder: checkedSubmission } : undefined;
  let matchedWrite = checkedSubmission;
  for (const write of pendingWrites) {
    if (write.revision === revision && remoteCanvasMatches(remote, fromCanvasDocument(write))) {
      // 符合内容的冻结提交有不同顺序时，无法确认哪一份实际落盘。
      if (matchedWrite && !sameCanvasNodeOrder(matchedWrite, write)) return {};
      matchedWrite = write;
    }
  }
  return matchedWrite ? { nodeOrder: matchedWrite } : undefined;
}

function readLocalCanvasDraft(encoded: string): LocalCanvasDraft {
  const draft = JSON.parse(encoded) as LocalCanvasDraft;
  if (!Array.isArray(draft.pendingWrites)) return { ...draft, pendingWrites: undefined };
  return {
    ...draft,
    pendingWrites: draft.pendingWrites.filter(
      (write) =>
        write?.revision === draft.revision &&
        Array.isArray(write.nodes) &&
        Array.isArray(write.edges),
    ),
  };
}

/** 画布运行相关异步任务共享的本地生命周期令牌。 */
type RunPollingLifecycle = { active: boolean; readSignal?: AbortSignal };

type CanvasOperationScope = {
  lifecycle: RunPollingLifecycle;
  authGeneration: number;
  projectId: string;
};

/** 一次用户生成动作的本地边界；批量目标共享停止意图，但不关联其它节点历史 Run。 */
type NodeRunOperation = CanvasOperationScope & {
  id: string;
  sourceNodeId: string;
  nodeIds: Set<string>;
  runs: Map<string, RunRecord>;
  cancellingRunIds: Set<string>;
  stopRequested: boolean;
  stopWaiting?: () => void;
  terminalListeners?: Map<string, (run: RunRecord) => void>;
};

type RunConfirmation = CanvasOperationScope & {
  nodeId: string;
  operation: NodeRunOperation | undefined;
  runId: string | undefined;
};

function isTerminalRun(run: RunRecord) {
  return run.status === 'succeeded' || run.status === 'failed' || run.status === 'cancelled';
}

/** API 只在旧视频发送状态未知且当前提交与原请求完全一致时返回该确认边界。 */
const IDENTICAL_UNKNOWN_SUBMISSION_CONFIRMATION_REQUIRED =
  'IDENTICAL_UNKNOWN_SUBMISSION_CONFIRMATION_REQUIRED';

type UnknownVideoRecreation = { previousRunId: string };

/** 只有服务端标记为发送状态未知的失败视频才走“创建新视频”保护协议。 */
function unknownVideoRecreation(
  node: AssetFlowNode,
  run: RunRecord | undefined,
): UnknownVideoRecreation | undefined {
  if (node.data.mediaType !== 'video' || run?.status !== 'failed' || !isUnknownVideoSubmission(run))
    return undefined;
  return { previousRunId: run.id };
}

/** Public run responses expose only the upstream task ID, while internal records may include it in providerJob. */
function upstreamTaskIdForRun(run: RunRecord | undefined): string | undefined {
  const publicId = (run as (RunRecord & { platformJobId?: string }) | undefined)?.platformJobId;
  const value = publicId ?? run?.providerJob?.platformJobId;
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function videoRunCanStillStop(
  run: RunRecord | undefined,
  node: AssetFlowNode | undefined,
): boolean {
  if (!run) return true;
  return !(
    node?.data.mediaType === 'video' &&
    isActiveRunStatus(run.status) &&
    upstreamTaskIdForRun(run)
  );
}

/** 本地草稿按当前用户与项目隔离，旧版无归属草稿不自动导入其他账户。 */
function canvasDraftKey(projectId: string, userId?: string) {
  return `${CANVAS_DRAFT_KEY_PREFIX}:${userId ?? 'anonymous'}:${projectId}`;
}

// 浏览器历史导航会绕过菜单保存。仅在离开后短暂协调同一标签页、会话和项目的重进。
type DepartingSave = {
  wait: Promise<void>;
  settled: boolean;
  write?: CanvasDocument;
  onSettled?: () => void;
};
const departingSaves = new Map<string, DepartingSave>();

function rememberDepartingSave(key: string, request: Promise<void>, write?: CanvasDocument) {
  let release!: () => void;
  const save: DepartingSave = {
    wait: new Promise<void>((resolve) => {
      release = resolve;
    }),
    settled: false,
    write,
  };
  departingSaves.set(key, save);
  const unblock = () => {
    if (departingSaves.get(key) === save) departingSaves.delete(key);
    release();
  };
  // 弱网时照常加载本地草稿，等迟到的请求结束后再核对远端修订。
  const timer = setTimeout(unblock, 800);
  const finish = () => {
    clearTimeout(timer);
    save.settled = true;
    unblock();
    save.onSettled?.();
  };
  void request.then(finish, finish);
}

type ImeInputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'onCompositionStart' | 'onCompositionEnd' | 'onBlur'
> & {
  value: string;
  identity?: string;
  onValueChange: (value: string) => void;
  onValueBlur?: (value: string) => void;
};

function ImeInput({ value, identity, onValueChange, onValueBlur, ...props }: ImeInputProps) {
  const { bind } = useImeDraft<HTMLInputElement>({
    value,
    identity,
    onCommit: onValueChange,
    onBlur: onValueBlur,
  });
  return <UiInput {...props} {...bind} />;
}

/** 新建项目表单保留 IME 与业务校验，浮层和焦点生命周期交给 Modal。 */
export function ProjectCreateDialog({
  open,
  name,
  error,
  busy,
  onNameChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  name: string;
  error: string;
  busy: boolean;
  onNameChange: (value: string) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <Modal
      open={open}
      title="新建项目"
      width={420}
      footer={null}
      destroyOnHidden
      closable={{ disabled: busy, 'aria-label': '关闭新建项目' }}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={(event) => {
        if (!busy && !('key' in event && isImeKeyboardEvent(event))) onClose();
      }}
    >
      <form
        onKeyDown={(event) => {
          if (event.key === 'Enter' && isImeKeyboardEvent(event)) event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) onSubmit();
        }}
      >
        <label className="project-create-field">
          <span>项目名称</span>
          <ImeInput
            autoFocus
            value={name}
            maxLength={80}
            onValueChange={onNameChange}
            placeholder="例如：春季短片工作流"
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'project-create-error' : undefined}
          />
          {error && (
            <Typography.Text
              id="project-create-error"
              className="project-create-error"
              type="danger"
              role="alert"
            >
              {error}
            </Typography.Text>
          )}
        </label>
        <div className="project-create-actions">
          <UiButton
            type="button"
            className="button button-secondary"
            onClick={onClose}
            disabled={busy}
          >
            取消
          </UiButton>
          <UiButton type="submit" className="button button-primary" disabled={busy}>
            {busy && <LoaderCircle className="spin" size={15} />}
            {busy ? '创建中' : '创建项目'}
          </UiButton>
        </div>
      </form>
    </Modal>
  );
}

/** 编辑资源名称；校验失败或保存失败时保留草稿，保存期间不能重复提交或关闭。 */
function AssetRenameDialog({
  asset,
  onClose,
  onSubmit,
}: {
  asset: Asset | null;
  onClose: () => void;
  onSubmit: (asset: Asset, name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setName(asset?.name ?? '');
    setError('');
  }, [asset]);

  /** 仅提交去除首尾空白后的新名称；错误保留在弹窗中供用户重试。 */
  const submit = async () => {
    if (!asset || busy) return;
    const nextName = name.trim();
    if (!nextName) {
      setError('请输入资源名称');
      return;
    }
    if (nextName === asset.name) {
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSubmit(asset, nextName);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重命名失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(asset)}
      title="重命名资源"
      width={420}
      footer={null}
      destroyOnHidden
      closable={{ disabled: busy, 'aria-label': '关闭资源重命名' }}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={(event) => {
        if (!busy && !('key' in event && isImeKeyboardEvent(event))) onClose();
      }}
    >
      <form
        onKeyDown={(event) => {
          if (event.key === 'Enter' && isImeKeyboardEvent(event)) event.preventDefault();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label className="project-create-field">
          <span>资源名称</span>
          <ImeInput
            autoFocus
            value={name}
            identity={asset?.id}
            onValueChange={setName}
            disabled={busy}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? 'asset-rename-error' : undefined}
          />
        </label>
        {error && (
          <Typography.Text
            id="asset-rename-error"
            role="alert"
            className="project-create-error"
            type="danger"
          >
            {error}
          </Typography.Text>
        )}
        <div className="project-create-actions">
          <UiButton type="button" onClick={onClose} disabled={busy}>
            取消
          </UiButton>
          <UiButton type="submit" variant="default" disabled={busy}>
            {busy ? '保存中' : '保存名称'}
          </UiButton>
        </div>
      </form>
    </Modal>
  );
}

/**
 * 生成“清空画布”确认框的作用范围描述。
 *
 * 数量为 0 的部分不写进文案，避免出现“0 个组”这样的噪音。
 *
 * @param nodes 当前画布节点。
 * @param edges 当前画布连线。
 * @param groups 当前画布分组。
 * @returns 例如「4 个节点、3 条连线和 1 个分组」。
 */
function describeClearCanvasScope(
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  groups: readonly CanvasGroup[],
): string {
  const parts: string[] = [];
  if (nodes.length > 0) parts.push(`${nodes.length} 个节点`);
  if (edges.length > 0) parts.push(`${edges.length} 条连线`);
  if (groups.length > 0) parts.push(`${groups.length} 个分组`);
  return parts.length > 0 ? parts.join('、') : '当前内容';
}

/**
 * 汇总随节点删除必须同步断开的保留下游入边：
 * 既包含被删节点连向保留节点的出边，也包含额外选中的独立边。
 */
function collectDeletionDisconnectEdgeIds(
  edges: readonly FlowEdge[],
  deletingNodeIds: ReadonlySet<string>,
  explicitEdgeIds?: ReadonlySet<string>,
): Set<string> {
  return new Set(
    edges
      .filter(
        (edge) =>
          !deletingNodeIds.has(edge.target) &&
          (deletingNodeIds.has(edge.source) || Boolean(explicitEdgeIds?.has(edge.id))),
      )
      .map((edge) => edge.id),
  );
}

/**
 * 构造空节点判定所需的运行状态视图。
 *
 * 判定必须看到节点自身以外的信息，否则会误删用户内容：有效上游输入来自画布
 * 连线，运行状态来自持久化运行记录，尚未回填的运行记录则标记为待查询并保留。
 * 候选数量预览与真正执行共用这一份构造函数，保证两者一致。
 *
 * @param input 画布节点、连线、运行记录与各类进行中锁。
 * @returns 按节点查询运行状态的函数。
 */
function buildEmptyNodeRuntimeState(input: {
  nodes: readonly AssetFlowNode[];
  edges: readonly FlowEdge[];
  runRecords: Record<string, RunRecord>;
  /** 本轮会话尚未回填运行记录的节点；状态未知时先保留。 */
  pendingUpdateNodeIds: ReadonlySet<string>;
  contentLocks: ReadonlySet<string>;
  runLocks: ReadonlySet<string>;
}): (node: AssetFlowNode) => EmptyNodeRuntimeState {
  const nodesById = new Map(input.nodes.map((node) => [node.id, node]));
  const upstreamTargets = new Set<string>();
  for (const edge of input.edges) {
    // 只有仍然存在且启用的上游节点才算有效输入。
    const source = nodesById.get(edge.source);
    if (source && source.data.enabled !== false) upstreamTargets.add(edge.target);
  }
  return (node) => {
    const run = input.runRecords[node.id];
    return {
      busy: input.contentLocks.has(node.id),
      hasActiveRun: isActiveRunStatus(run?.status) || input.runLocks.has(node.id),
      hasRunRecord: Boolean(run),
      // 展示解绑不等于内容删除：节点当前展示的结果、或最新运行归档出的结果，都说明这里
      // 有用户内容，清空空节点时必须保留；解绑只影响节点回显，资产仍可从资产库查看。
      hasRetainedOutput: Boolean(node.data.resultAsset?.assetId) || hasRetainedResult(run?.result),
      hasUpstreamInput: upstreamTargets.has(node.id),
      pendingLookup: input.pendingUpdateNodeIds.has(node.id),
    };
  };
}

async function uploadAsset(
  file: File,
  onProgress: (progress: UploadTransferProgress) => void,
  projectId: string,
  authGeneration: number,
  {
    signal,
    projectMultipart,
  }: {
    signal?: AbortSignal;
    projectMultipart?: boolean;
  } = {},
) {
  assertUploadSize(file);
  if (!file.size) throw new Error(`${file.name} 文件为空，请重新选择`);
  try {
    if (projectMultipart && file.type.startsWith('image/')) {
      signal?.throwIfAborted();
      const form = new FormData();
      form.append('file', file);
      const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
      const response = await apiFetch(
        `${API_BASE_URL}/v1/assets/uploads/project/${encodeURIComponent(projectId)}`,
        {
          method: 'POST',
          body: form,
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
        {
          expectedAuthGeneration: authGeneration,
          onUploadProgress: onProgress,
        },
      );
      const result = (await response.json().catch(() => null)) as {
        asset?: unknown;
        error?: string;
      } | null;
      if (response.status !== 201)
        throw new Error(uploadFailureMessage(file.name, response.status, result?.error));
      const parsed = assetSchema.safeParse(result?.asset);
      if (
        !parsed.success ||
        parsed.data.mediaType !== 'image' ||
        parsed.data.status !== 'ready' ||
        parsed.data.sizeBytes !== file.size ||
        !parsed.data.latestVersion
      )
        throw new Error(`${file.name} 上传响应异常，请刷新资源库确认`);
      return parsed.data;
    }
    return await performUploadAsset(file, onProgress, projectId, authGeneration, signal);
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new Error(`${file.name} 上传超时，请检查网络后重试`);
    }
    throw error;
  }
}

async function performUploadAsset(
  file: File,
  onProgress: (progress: UploadTransferProgress) => void,
  projectId: string,
  authGeneration: number,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const sha256 = await file.arrayBuffer().then((content) => {
    signal?.throwIfAborted();
    return sha256Hex(content);
  });
  signal?.throwIfAborted();
  const uploadSignal = () => {
    const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };
  const mimeType = file.type || 'application/octet-stream';
  const metadata = {
    name: file.name,
    mimeType,
    sizeBytes: file.size,
    sha256,
  };
  const initResponse = await apiFetch(
    `${API_BASE_URL}/v1/assets/uploads/init`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildUploadInitPayload(metadata)),
      signal: uploadSignal(),
    },
    { expectedAuthGeneration: authGeneration },
  );
  const initResult = (await initResponse.json().catch(() => null)) as UploadInitResult | null;
  if (!initResponse.ok || !isUploadSession(initResult)) {
    throw new Error(uploadFailureMessage(file.name, initResponse.status, initResult?.error));
  }

  return transferInitializedUpload({
    session: initResult,
    apiBaseUrl: API_BASE_URL,
    projectId,
    metadata,
    body: file,
    expectedAuthGeneration: authGeneration,
    signal,
    onProgress,
    complete: () =>
      apiFetch(
        resolveCompleteUrl(initResult.completeUrl, API_BASE_URL),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...buildUploadCompletePayload(initResult.uploadId, metadata),
            projectId,
          }),
          signal: uploadSignal(),
        },
        { expectedAuthGeneration: authGeneration },
      ),
    readCompletedAsset: async (response) => {
      const result = (await response.json().catch(() => null)) as {
        asset?: unknown;
        error?: string;
      } | null;
      if (!response.ok || !result?.asset) {
        throw new Error(uploadFailureMessage(file.name, response.status, result?.error));
      }
      const parsed = assetSchema.safeParse(result.asset);
      if (!parsed.success || parsed.data.status !== 'ready' || parsed.data.sizeBytes !== file.size)
        throw new Error(`${file.name} 上传响应异常，请刷新资源库确认`);
      return parsed.data;
    },
  });
}

type WorkspaceAppProps = {
  route: Extract<AppRoute, { id: 'project' }>;
  initialProject: ProjectSummary;
  authUser: AuthUser | null;
  onRequestLogin: () => void;
  onLoggedOut: () => void;
  onNavigate: (to: string) => void;
};

export function WorkspaceApp(props: WorkspaceAppProps) {
  return (
    <ReactFlowProvider>
      <WorkspaceAppContent {...props} />
    </ReactFlowProvider>
  );
}

function WorkspaceAppContent({
  route,
  initialProject,
  authUser,
  onRequestLogin,
  onLoggedOut,
  onNavigate,
}: WorkspaceAppProps) {
  const flowStore = useStoreApi();
  const [modal, modalHolder] = Modal.useModal();
  const [renamingAsset, setRenamingAsset] = useState<Asset | null>(null);
  /** 清理确认异步等待期间只允许一个清理事务，避免重复确认与历史快照。 */
  const clearActionPendingRef = useRef(false);
  const [stopConfirmation, setStopConfirmation] = useState<RunConfirmation | null>(null);
  /** 同一时刻只确认一个节点，且确认按钮只能消费一次目标节点。 */
  const stopConfirmationRef = useRef<RunConfirmation | null>(null);
  const [forceFailConfirmation, setForceFailConfirmation] = useState<RunConfirmation | null>(null);
  const forceFailConfirmationRef = useRef<RunConfirmation | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showAssetLibrary, setShowAssetLibrary] = useState(false);
  const openAssetLibrary = useCallback(() => setShowAssetLibrary(true), []);
  const [assetLibraryRefreshToken, setAssetLibraryRefreshToken] = useState(0);
  const [assistantSidebarWidth, setAssistantSidebarWidth] = useState(0);
  const [assistantDropActive, setAssistantDropActive] = useState(false);
  const [pendingAssistantDrop, setPendingAssistantDrop] = useState<{
    nonce: number;
    nodeId: string;
  } | null>(null);
  const assistantBallRef = useRef<HTMLButtonElement | null>(null);
  const assistantDragGuardRef = useRef(createNodeDragDropAssistantGuard());
  const assistantDragMetaRef = useRef<{
    historyLength: number;
    wasDirty: boolean;
    lastPoint: { clientX: number; clientY: number } | null;
  } | null>(null);
  const assistantDropNonceRef = useRef(0);
  const previousAuthRoleRef = useRef<AuthUser['role'] | null>(authUser?.role ?? null);
  useEffect(() => {
    const previousRole = previousAuthRoleRef.current;
    if (!authUser || (previousRole === 'admin' && authUser.role !== 'admin')) {
      setShowSettings(false);
    }
    previousAuthRoleRef.current = authUser?.role ?? null;
  }, [authUser]);
  const [activeFilter, setActiveFilter] = useState<AssetFilter>('all');
  const [query, setQuery] = useState('');
  const [projectOnlyAssets, setProjectOnlyAssets] = useState(true);
  const {
    knownAssets: assets,
    pageAssets,
    pagination,
    seedAssets,
    upsertAssets,
    removeAsset,
    removeAssets,
    markDeletedAssets,
    deletedAssetIds,
    reload: loadAssets,
  } = useProjectAssets({
    projectId: initialProject.id,
    userId: authUser?.id ?? null,
    query,
    activeFilter,
    showArchived,
    projectOnly: projectOnlyAssets,
  });
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const deletedAssetIdsRef = useRef(deletedAssetIds);
  deletedAssetIdsRef.current = deletedAssetIds;
  /** 项目引用搜索独立于左侧资源栏分页，结果纳入已有资源索引以供提及解析。 */
  const handleSearchProjectResources = useCallback(
    async (options: ProjectResourceSearchOptions) => {
      const result = await searchProjectResources(initialProject.id, options);
      if (!options.signal.aborted) upsertAssets(result.assets);
      return result;
    },
    [initialProject.id, upsertAssets],
  );
  const imageComparisonCatalog = useMemo<ImageComparisonCatalog>(
    () => ({
      scopeKey: `${authUser?.id ?? 'anonymous'}:${initialProject.id}`,
      assets,
      onSearchProjectResources: handleSearchProjectResources,
    }),
    [authUser?.id, initialProject.id, assets, handleSearchProjectResources],
  );
  // 进度只交给资源栏订阅，不让每个网络事件重新渲染画布和全部节点。
  const [uploadProgress] = useState(() => createStore<CanvasUploadProgress | null>(() => null));
  const multipartProjectRef = useRef<string | null>(null);
  const [pendingCanvasUploads, setPendingCanvasUploads] = useState<PendingCanvasUpload[]>([]);
  const pendingCanvasUploadsRef = useRef<PendingCanvasUpload[]>([]);
  const activeUploadSourcesRef = useRef(new Map<string, string>());
  const canvasAssetUploadsRef = useRef(new Map<AbortController, CanvasUploadProgress>());
  const [enqueueCanvasUpload] = useState(createCanvasUploadQueue);
  const setNoticeState = useAppNotice();
  const setNotice: Dispatch<SetStateAction<{ kind: 'error' | 'success'; message: string } | null>> =
    useCallback(
      (value) => {
        if (typeof value !== 'function' && value?.kind === 'error')
          recordOperationLog(authUser?.id, {
            category: 'system',
            action: '画布操作提示错误',
            projectId: initialProject.id,
            errorType: 'UI_OPERATION_FAILED',
          });
        setNoticeState(value);
      },
      [authUser?.id, initialProject.id, setNoticeState],
    );
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  /** Skill 库以用户隔离并由所有节点共用，目录读取不会触发模型。 */
  const [showSkillWorkbench, setShowSkillWorkbench] = useState(false);
  const skillLibraryQuery = useQuery({
    queryKey: ['prompt-skills', authUser?.id],
    enabled: Boolean(authUser && (selectedNodeId || showSkillWorkbench)),
    queryFn: ({ signal }) => fetchSkillLibrary(signal),
    retry: false,
  });
  /** 当前新建操作的偏好读取错误，避免被随后的“节点已添加”通知覆盖。 */
  const nodePreferenceNoticeRef = useRef<string | null>(null);
  const queryClient = useQueryClient();
  const accountActions = useAccountActions();
  const accountActionsRef = useRef(accountActions);
  accountActionsRef.current = accountActions;
  const platformModelsQuery = usePlatformModelCatalogQuery(authUser?.id);
  const platformModelsRefetchRef = useRef(platformModelsQuery.refetch);
  platformModelsRefetchRef.current = platformModelsQuery.refetch;
  const customApiConfig = useCustomApiGroupsStore((s) => s.config);
  const customGroupsQueries = useCustomGroupsModelQuery(customApiConfig);
  const customGroupsQueriesRef = useRef(customGroupsQueries);
  customGroupsQueriesRef.current = customGroupsQueries;
  const modelCatalogRef = useRef<ModelEntry[]>([]);
  const nextModelCatalog = [
    ...(platformModelsQuery.data ?? []),
    ...customGroupsQueries
      .filter((query) => query.isSuccess && query.data)
      .flatMap((query) => query.data ?? []),
  ];
  const previousModelCatalog = modelCatalogRef.current;
  const modelCatalog =
    previousModelCatalog.length === nextModelCatalog.length &&
    previousModelCatalog.every((model, index) => model === nextModelCatalog[index])
      ? previousModelCatalog
      : (modelCatalogRef.current = nextModelCatalog);
  const [autoExpandNodeRequest, setAutoExpandNodeRequest] = useState<{
    nodeId: string;
    token: number;
  } | null>(null);
  const [onboardingTourOpen, setOnboardingTourOpen] = useState(false);
  const onboardingCheckedRef = useRef(false);
  /** 新建节点缺少模型时记录待回填队列，自动同步一次后为仍未选模型的节点默认选中其一。 */
  const pendingAutoModelNodesRef = useRef<Map<string, MediaType>>(new Map());
  const autoModelSyncInFlightRef = useRef<Promise<void> | null>(null);
  const createGenerateNodeRef = useRef<
    (
      mediaType: MediaType,
      position: { x: number; y: number },
      dataOverrides?: Partial<AssetFlowNode['data']>,
    ) => AssetFlowNode
  >(null!);
  const [runRecords, setRunRecords] = useState<Record<string, RunRecord>>({});
  const [saveState, setSaveState] = useState('准备就绪');
  const [projectId, setProjectId] = useState<string | null>(null);
  /** 运行响应必须回到发起时的项目，不能按迟到响应覆盖当前工作区。 */
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  /** 异步创建复刻节点时防止跨项目或账号的迟到版本查询写入。 */
  const recreationProjectRef = useRef(projectId);
  recreationProjectRef.current = projectId;
  const recreationCreatingRef = useRef(new Set<string>());
  const defaultsQuery = useQuery({
    queryKey: ['node-model-defaults', authUser?.id, authUser?.role, projectId],
    enabled: Boolean(authUser && projectId),
    queryFn: async ({ signal }): Promise<{ global: ModelDefaults; project: ModelDefaults }> => {
      const [globalResponse, projectResponse] = await Promise.all([
        apiFetch(`${API_BASE_URL}/v1/settings/ai`, { signal }),
        apiFetch(`${API_BASE_URL}/v1/projects/${encodeURIComponent(projectId!)}/models/defaults`, {
          signal,
        }),
      ]);
      const global: { settings?: AiSettings; resolvedDefaults?: ModelDefaults; error?: string } =
        globalResponse ? await globalResponse.json() : {};
      const project = (await projectResponse.json()) as {
        defaults?: ModelDefaults;
        resolvedDefaults?: ModelDefaults;
        error?: string;
      };
      if (globalResponse && (!globalResponse.ok || !global.settings))
        throw new Error(global.error ?? '全局默认模型加载失败');
      if (!projectResponse.ok || !project.defaults)
        throw new Error(project.error ?? '项目默认模型加载失败');
      return {
        global: global.resolvedDefaults ?? global.settings?.defaultModels ?? {},
        project: project.resolvedDefaults ?? project.defaults,
      };
    },
  });
  const [projectName, setProjectName] = useState('未命名项目');
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [showProjects, setShowProjects] = useState(false);
  const [showProjectHub, setShowProjectHub] = useState(false);
  const [hasOpenedProjectHub, setHasOpenedProjectHub] = useState(false);
  const openProjectHub = useCallback(() => {
    setHasOpenedProjectHub(true);
    setShowProjectHub(true);
  }, []);
  const [includeArchivedProjects, setIncludeArchivedProjects] = useState(false);
  const [showProjectCreate, setShowProjectCreate] = useState(false);
  const [projectCreateName, setProjectCreateName] = useState('未命名项目');
  const [projectCreateError, setProjectCreateError] = useState('');
  const [isProjectLoading, setIsProjectLoading] = useState(false);
  const canvasBackground = useWorkspacePreferences((state) => state.canvasBackground);
  const nodeCorners = useWorkspacePreferences((state) => state.nodeCorners);
  const setCanvasBackground = useWorkspacePreferences((state) => state.setCanvasBackground);
  const canvasTheme = useWorkspacePreferences((state) => state.canvasTheme);
  const setCanvasTheme = useWorkspacePreferences((state) => state.setCanvasTheme);
  const canvasEdgePathStyle = useWorkspacePreferences((state) => state.canvasEdgePathStyle);
  const setCanvasEdgePathStyle = useWorkspacePreferences((state) => state.setCanvasEdgePathStyle);
  const canvasEdgeEffect = useWorkspacePreferences((state) => state.canvasEdgeEffect);
  const setCanvasEdgeEffect = useWorkspacePreferences((state) => state.setCanvasEdgeEffect);
  const canvasEdgeEffectMode = useWorkspacePreferences((state) => state.canvasEdgeEffectMode);
  const setCanvasEdgeEffectMode = useWorkspacePreferences((state) => state.setCanvasEdgeEffectMode);
  const canvasShowEdges = useWorkspacePreferences((state) => state.canvasShowEdges);
  const setCanvasShowEdges = useWorkspacePreferences((state) => state.setCanvasShowEdges);
  /** 是否在画布外同步新增节点后自动把视口聚焦到新节点。 */
  const autoFocusNewNodes = useWorkspacePreferences((state) => state.autoFocusNewNodes);
  const isMobileWorkspace = useMobileWorkspace();
  /** 手机浮层独立于持久化桌面偏好，每次进入手机断点均默认关闭。 */
  const [showMobileMenu, setShowMobileMenu] = useState(false);
  const [showMobileResources, setShowMobileResources] = useState(false);
  const mobileMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const mobileResourcesTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setShowMobileMenu(false);
    setShowMobileResources(false);
  }, [isMobileWorkspace]);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [openingWallet, setOpeningWallet] = useState(false);
  const openingWalletRef = useRef(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [hasOpenedCommandPalette, setHasOpenedCommandPalette] = useState(false);
  const openCommandPalette = useCallback(() => {
    setHasOpenedCommandPalette(true);
    setShowCommandPalette(true);
  }, []);
  const handleOpenResourceSearch = openCommandPalette;
  const [showAgentConnections, setShowAgentConnections] = useState(false);
  const [hasOpenedAgentConnections, setHasOpenedAgentConnections] = useState(false);
  const openAgentConnections = useCallback(() => {
    setHasOpenedAgentConnections(true);
    setShowAgentConnections(true);
  }, []);
  useEffect(() => setShowAgentConnections(false), [projectId, authUser?.id]);
  const isResourceCollapsed = useWorkspacePreferences((state) => state.isResourcePanelCollapsed);
  const isResourceDocked = useWorkspacePreferences((state) => state.isResourcePanelDocked);
  const setIsResourceCollapsed = useWorkspacePreferences(
    (state) => state.setResourcePanelCollapsed,
  );
  const [canvasRevision, setCanvasRevision] = useState(0);
  const [autosaveResumeCount, setAutosaveResumeCount] = useState(0);
  const [isCanvasReady, setIsCanvasReady] = useState(false);
  const [hydratedViewportMemoryKey, setHydratedViewportMemoryKey] = useState<string>();
  const currentViewportMemoryKey = canvasViewportMemoryKey(authUser?.id, projectId);
  const viewportMemoryKey =
    isCanvasReady &&
    !isProjectLoading &&
    projectId === route.projectId &&
    projectId === initialProject.id &&
    currentViewportMemoryKey === hydratedViewportMemoryKey
      ? currentViewportMemoryKey
      : undefined;
  const accountMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const commandPaletteTriggerRef = useRef<HTMLButtonElement>(null);
  const uploadInputRef = useRef<FilePickerHandle>(null);
  const canvasCenterPositionRef = useRef<{ x: number; y: number } | null>(null);
  const settingsWasOpenRef = useRef(false);
  const canvasRevisionRef = useRef(0);
  const canvasBodyLimitRef = useRef(DEFAULT_CANVAS_BODY_LIMIT_BYTES);
  const positionsProjectRef = useRef<string | null>(null);
  const layoutProjectRef = useRef<string | null>(null);
  /** 三方合并只以服务端确认的文档为基线。 */
  const confirmedCanvasRef = useRef<CanvasApiDocument | null>(null);
  const hasLoadedCanvasRef = useRef(false);
  const canvasDirtyRef = useRef(false);
  const saveRequestRef = useRef<Promise<void> | null>(null);
  const returningSaveRef = useRef<DepartingSave | undefined>(undefined);
  const savingSnapshotRef = useRef<CanvasSnapshot | null>(null);
  const savingTargetRevisionRef = useRef<number | null>(null);
  const savingPositionEventRef = useRef<{ targetRevision: number; latestRevision: number } | null>(
    null,
  );
  const sseConnectedRef = useRef(false);
  const deferredAssetRefreshRef = useRef(false);
  const canvasSyncReadRef = useRef<AbortController | null>(null);
  const projectNavigationRef = useRef(0);
  const runWaitersRef = useRef(new Map<string, (reason?: 'disconnect') => void>());
  const pendingCanvasWritesRef = useRef<readonly CanvasDocument[]>([]);
  const unconfirmedCanvasWritesRef = useRef<readonly CanvasDocument[]>([]);
  const projectListRequestRef = useRef(0);
  const canvasSyncRequestRef = useRef(0);
  const expectedCanvasRevisionRef = useRef(0);
  const canvasConflictRef = useRef<CanvasApiDocument | null>(null);
  const awaitingRemoteCanvasRef = useRef(false);
  const remoteCanvasLoadRef = useRef<Promise<void> | null>(null);
  const latestCanvasLoaderRef = useRef<(() => Promise<void>) | null>(null);
  const latestCanvasRetryRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [unreadableCanvasDraft, setUnreadableCanvasDraft] = useState(false);
  const refreshedResultAssetKeysRef = useRef(new Set<string>());
  const runRecordsRef = useRef<Record<string, RunRecord>>({});
  /** 记录每个节点在当前项目所有已知运行中产生过的资产 ID，避免重跑或末次失败导致删节点漏删旧产物。 */
  const nodeHistoricalAssetIdsRef = useRef<Map<string, Set<string>>>(new Map());
  const nodeRunControlStoreRef = useRef<NodeRunControlStore | null>(null);
  if (!nodeRunControlStoreRef.current) {
    nodeRunControlStoreRef.current = createNodeRunControlStore();
  }
  const nodeRunControlStore = nodeRunControlStoreRef.current;
  /** 节点只映射到当前由本页发起的操作；恢复的 Run 不伪装成本地批次。 */
  const nodeRunOperationByNodeRef = useRef(new Map<string, NodeRunOperation>());
  /** 已创建画布节点的批次保留到汇总结束，仅保护会移除这些节点的历史操作。 */
  const activeGenerationBatchesRef = useRef(new Set<NodeRunOperation>());
  /** 同节点写入锁覆盖上传、文本保存和生成提交的异步窗口。 */
  const nodeContentLocksRef = useRef(new Set<string>());
  const nodeRunLocksRef = useRef(new Set<string>());
  /** React 展示锁快照；ref 同步阻断同节点在重渲染前的重复操作。 */
  const [lockedNodeIds, setLockedNodeIds] = useState<ReadonlySet<string>>(() => new Set());
  const nodeLockFrameRef = useRef<number | undefined>(undefined);
  /** 发布运行与内容写入锁的并集，不把一个节点的操作扩散到整个画布。 */
  const syncNodeLocks = useCallback(() => {
    if (nodeLockFrameRef.current !== undefined) {
      cancelAnimationFrame(nodeLockFrameRef.current);
      nodeLockFrameRef.current = undefined;
    }
    setLockedNodeIds(new Set([...nodeContentLocksRef.current, ...nodeRunLocksRef.current]));
  }, []);
  const scheduleNodeLockSync = useCallback(() => {
    nodeLockFrameRef.current ??= requestAnimationFrame(syncNodeLocks);
  }, [syncNodeLocks]);
  /** 保存失败重试复用已上传资源，避免重复创建相同草稿资产。 */
  const pendingNodeUploadsRef = useRef(new Map<string, { file: File; asset: Asset }>());
  /** 当前画布生命周期的轮询令牌，离开画布时终止后台等待。 */
  const runPollingLifecycleRef = useRef<RunPollingLifecycle>({ active: true });
  const mediaDerivationsRef = useRef(new Map<string, AbortController>());
  const initializedRef = useRef(false);
  const nodesRef = useRef<AssetFlowNode[]>([]);
  const nodeIndexByIdRef = useRef<Map<string, number> | null>(null);
  const edgesRef = useRef<FlowEdge[]>([]);
  const groupsRef = useRef<CanvasGroup[]>([]);
  /** 本次整组移动的成员，仅用于临时拖动显示，不写入文档。 */
  const groupDragNodeIdsRef = useRef(new Set<string>());
  /** 本次框编辑的目标；归属只在交互边界同步，不在移动帧中扫描。 */
  const interactingGroupIdRef = useRef<string | undefined>(undefined);
  /** 历史、待保存请求与本地草稿共享不可变画布对象。 */
  const historyRef = useRef(new CanvasHistory());
  const persistenceRef = useRef(new CanvasPersistence());
  /** NodeResizer 的连续 dimensions 事件属于同一条历史。 */
  const resizingNodeIdsRef = useRef(new Set<string>());
  const clipboardRef = useRef<{
    clipboard: CanvasClipboard;
    authUserId?: string;
    credentialByNodeId: Map<string, string>;
  } | null>(null);
  const [nodes, setNodes, applyNodesChange] = useNodesState<AssetFlowNode>([]);
  const canvasReferencedAssetIds = useMemo(() => collectCanvasReferencedAssetIds(nodes), [nodes]);
  /** 画布外同步新增节点后下发给画布的聚焦请求；requestId 递增触发一次聚焦。 */
  const [revealNodesRequest, setRevealNodesRequest] = useState<{
    nodeIds: readonly string[];
    requestId: number;
  } | null>(null);
  /** 完成提示里的「聚焦」复用同一套聚焦请求，只移动视口，不改节点数据。 */
  const focusNodeInViewport = useCallback((nodeId: string) => {
    setRevealNodesRequest((previous) => ({
      nodeIds: [nodeId],
      requestId: (previous?.requestId ?? 0) + 1,
    }));
  }, []);
  const offerFocusToCompletedNode = useNodeFocusOffer(focusNodeInViewport);
  const playCompletionSound = useNodeCompletionSound();
  /** 本次实时完成的节点；画布判断它不在视口内才回调弹提示，requestId 递增触发一次判断。 */
  const [focusOfferRequest, setFocusOfferRequest] = useState<{
    nodeId: string;
    label: string;
    requestId: number;
  } | null>(null);
  const [edges, setEdges, applyEdgesChange] = useEdgesState<FlowEdge>([]);
  /** 画布布局区域；不进入运行 DAG，也不出现在模型与生成请求中。 */
  const [groups, setGroups] = useState<CanvasGroup[]>([]);
  /** 当前选中的组，用于显示重命名与解散操作。 */
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  /** 拖拽节点时预高亮的落点组。 */
  const [dropTargetGroupId, setDropTargetGroupId] = useState<string | null>(null);
  /** 本轮会话已开始回填、但运行记录尚未写入的节点；状态未知时保留。 */
  const pendingRunUpdateRef = useRef(new Set<string>());
  const [restoredRunsProjectId, setRestoredRunsProjectId] = useState<string | null>(null);
  /** 生成提示词 Dialog 的当前节点与读取状态。 */
  const [promptDialog, setPromptDialog] = useState<
    | {
        nodeId: string;
        assetId?: string;
        version?: number;
        triggerId?: string;
        state: RequestPromptDialogState;
      }
    | undefined
  >(undefined);
  /** 异步清理确认后读取当前提示词窗口，避免关闭或保留错误的旧节点窗口。 */
  const promptDialogRef = useRef(promptDialog);
  promptDialogRef.current = promptDialog;
  const reversePromptModels = modelCatalog;
  /** 防止关闭、切换节点或版本后的异步响应重新打开旧说明。 */
  const promptRequestRef = useRef(0);
  const selectedNode = useMemo(
    () => nodes.find((node) => node.id === selectedNodeId) ?? null,
    [nodes, selectedNodeId],
  );

  /** 编辑回调只依赖仍存在的选中身份；位置变化不换回调，节点数据在执行时读取。 */
  const effectiveSelectedNodeId = selectedNode?.id;

  // 内容统计和锁不依赖位置、选中或测量，拖动时沿用上次提交的内容快照。
  const previousContentNodes = useRef<readonly AssetFlowNode[]>([]);
  const contentNodes = reuseNodeContentSnapshot(previousContentNodes.current, nodes);
  useEffect(() => {
    previousContentNodes.current = contentNodes;
  }, [contentNodes]);

  // 纯坐标变化不应重新创建全图的助手上下文。选区单独读取，内容快照不含实时选中态。
  const assistantNodes = useMemo(
    () => contentNodes.map(({ id, data }) => ({ id, label: data.label, type: data.mediaType })),
    [contentNodes],
  );
  const assistantAssets = useMemo(
    () =>
      assets.flatMap(({ id, name, latestVersion, mediaType }) =>
        latestVersion && latestVersion >= 1
          ? [{ assetId: id, name, version: latestVersion, mediaType }]
          : [],
      ),
    [assets],
  );
  const assistantSelection = useNodeStateIds(nodes, 'selected');
  const refreshAssistantModels = useCallback(() => platformModelsRefetchRef.current(), []);
  const refetchSkills = skillLibraryQuery.refetch;
  const requestAssistantSkills = useCallback(() => {
    void refetchSkills();
  }, [refetchSkills]);
  const updateAssistantSkills = useCallback(
    (skills: PromptSkill[]) => {
      if (authUser) queryClient.setQueryData(['prompt-skills', authUser.id], skills);
    },
    [authUser, queryClient],
  );

  /** 本地提交窗口与服务端恢复的活动运行都只占用各自节点。 */
  const busyNodeIds = useMemo(() => {
    const ids = new Set(lockedNodeIds);
    for (const node of contentNodes) {
      if (
        isActiveRunStatus(runRecords[node.id]?.status) ||
        isActiveRunStatus(node.data.runStatus)
      ) {
        ids.add(node.id);
      }
    }
    return ids;
  }, [lockedNodeIds, contentNodes, runRecords]);
  const selectedNodeBusy = Boolean(selectedNode && busyNodeIds.has(selectedNode.id));
  const selectedRunControl = useNodeRunControl(nodeRunControlStore, selectedNode?.id);

  /** 事件入口读取实时锁和运行记录，不能依赖按钮渲染时的闭包。 */
  const isNodeBusy = useCallback(
    (nodeId: string) =>
      nodeContentLocksRef.current.has(nodeId) ||
      nodeRunLocksRef.current.has(nodeId) ||
      isActiveRunStatus(runRecordsRef.current[nodeId]?.status) ||
      isActiveRunStatus(nodesRef.current.find((node) => node.id === nodeId)?.data.runStatus),
    [],
  );

  useEffect(() => {
    runPollingLifecycleRef.current.active = false;
    // 只中止本页的读取。PATCH、生成提交和用户主动导出各自保留原有生命周期。
    const reads = new AbortController();
    const lifecycle: RunPollingLifecycle = { active: true, readSignal: reads.signal };
    runPollingLifecycleRef.current = lifecycle;
    const generation = getAuthSessionGeneration();
    const waiters = runWaitersRef.current;
    const uploads = canvasAssetUploadsRef.current;
    uploadProgress.setState(null);
    pendingCanvasUploadsRef.current = [];
    setPendingCanvasUploads([]);
    activeUploadSourcesRef.current.clear();
    nodeRunControlStore.clearAll();
    nodeRunOperationByNodeRef.current.clear();
    activeGenerationBatchesRef.current.clear();
    nodeRunLocksRef.current.clear();
    stopConfirmationRef.current = null;
    forceFailConfirmationRef.current = null;
    setStopConfirmation(null);
    setForceFailConfirmation(null);
    nodeContentLocksRef.current = new Set();
    pendingNodeUploadsRef.current = new Map();
    syncNodeLocks();
    return () => {
      lifecycle.active = false;
      if (projectId && saveRequestRef.current) {
        rememberDepartingSave(
          `${generation}:${canvasDraftKey(projectId, authUser?.id)}`,
          saveRequestRef.current,
          pendingCanvasWritesRef.current.at(-1),
        );
      }
      reads.abort();
      canvasSyncReadRef.current?.abort();
      canvasSyncReadRef.current = null;
      for (const wake of waiters.values()) wake();
      clearTimeout(latestCanvasRetryRef.current);
      if (runPollingLifecycleRef.current === lifecycle) {
        for (const operation of nodeRunOperationByNodeRef.current.values())
          operation.stopWaiting?.();
        for (const upload of uploads.keys()) upload.abort();
        uploads.clear();
        for (const split of mediaDerivationsRef.current.values()) split.abort();
        mediaDerivationsRef.current.clear();
        nodeRunControlStore.clearAll();
        nodeRunOperationByNodeRef.current.clear();
        activeGenerationBatchesRef.current.clear();
        nodeRunLocksRef.current.clear();
        if (nodeLockFrameRef.current !== undefined) {
          cancelAnimationFrame(nodeLockFrameRef.current);
          nodeLockFrameRef.current = undefined;
        }
      }
    };
  }, [authUser?.id, nodeRunControlStore, projectId, syncNodeLocks, uploadProgress]);

  /** 仅接纳仍属于当前账号、项目和画布生命周期的操作。 */
  const isOperationCurrent = useCallback(
    (operation: CanvasOperationScope) =>
      operation.lifecycle.active &&
      operation.lifecycle === runPollingLifecycleRef.current &&
      operation.authGeneration === getAuthSessionGeneration() &&
      operation.projectId === projectIdRef.current,
    [],
  );

  /** 历史还需保护活跃批次的已结束成员，普通删除只遵守当前节点的运行与保存锁。 */
  const canRemoveNodes = useCallback(
    (nodeIds: ReadonlySet<string>, action: string, fromHistory = false) => {
      if (nodeIds.size === 0) return true;
      const activeBatches = fromHistory
        ? [...activeGenerationBatchesRef.current].filter(isOperationCurrent)
        : [];
      const blocked = nodesRef.current.filter(
        (node) =>
          nodeIds.has(node.id) &&
          (isNodeBusy(node.id) ||
            activeBatches.some((operation) => operation.nodeIds.has(node.id))),
      );
      if (blocked.length === 0) return true;
      setNotice({
        kind: 'error',
        message: `${blocked.map((node) => `「${node.data.label || node.id}」`).join('、')}正在运行或保存，暂不能${action}。`,
      });
      return false;
    },
    [isNodeBusy, isOperationCurrent, setNotice],
  );

  const releaseNodeRunOperation = useCallback(
    (nodeId: string, operation: NodeRunOperation) => {
      if (nodeRunOperationByNodeRef.current.get(nodeId) !== operation) return false;
      nodeRunOperationByNodeRef.current.delete(nodeId);
      nodeRunLocksRef.current.delete(nodeId);
      const run = runRecordsRef.current[nodeId];
      if (run && isActiveRunStatus(run.status)) {
        nodeRunControlStore.set(nodeId, {
          stoppable: videoRunCanStillStop(
            run,
            nodesRef.current.find((candidate) => candidate.id === nodeId),
          ),
          stopRequested: run.status === 'cancel_requested',
          submitting: false,
        });
      } else {
        nodeRunControlStore.clear(nodeId);
      }
      return true;
    },
    [nodeRunControlStore],
  );

  useEffect(() => {
    if (settingsWasOpenRef.current && !showSettings) {
      const trigger = isMobileWorkspace ? mobileMenuTriggerRef : accountMenuTriggerRef;
      trigger.current?.focus();
    }
    settingsWasOpenRef.current = showSettings;
  }, [showSettings, isMobileWorkspace]);

  useEffect(() => {
    const handleCommandShortcut = (event: KeyboardEvent) => {
      if (isImeKeyboardEvent(event)) return;
      const key = event.key.toLowerCase();
      if (!(event.metaKey || event.ctrlKey)) return;

      // 搜索是全局命令，即使焦点在输入控件中也应拦截浏览器默认行为。
      if (key === 'e') {
        event.preventDefault();
        openCommandPalette();
        return;
      }

      if (key !== 'k' || isCanvasShortcutTarget(event.target)) return;
      event.preventDefault();
      openCommandPalette();
    };
    window.addEventListener('keydown', handleCommandShortcut);
    return () => window.removeEventListener('keydown', handleCommandShortcut);
  }, [openCommandPalette]);

  useEffect(() => {
    nodesRef.current = nodes;
    edgesRef.current = edges;
    groupsRef.current = groups;
  }, [edges, groups, nodes]);

  /** 只捕获不可变引用；事件回调与保存请求都能同步读取最新图。 */
  const currentCanvasSnapshot = useCallback(
    (): CanvasSnapshot => ({
      nodes: nodesRef.current,
      edges: edgesRef.current,
      groups: groupsRef.current,
    }),
    [],
  );

  /** 在用户编辑前记录引用；非 resize 操作同时结束尺寸合并窗口。 */
  const rememberHistory = useCallback(() => {
    resizingNodeIdsRef.current.clear();
    historyRef.current.remember(currentCanvasSnapshot());
  }, [currentCanvasSnapshot]);

  /** 同步更新 refs，避免同一事件内连续撤销、重做或保存读到上一帧。 */
  const applyHistorySnapshot = useCallback(
    (snapshot: CanvasSnapshot | undefined) => {
      if (!snapshot) return;
      nodesRef.current = snapshot.nodes;
      edgesRef.current = snapshot.edges;
      groupsRef.current = snapshot.groups;
      setNodes(snapshot.nodes);
      setEdges(snapshot.edges);
      setGroups(snapshot.groups);
      resizingNodeIdsRef.current.clear();
      canvasDirtyRef.current = true;
    },
    [setEdges, setNodes],
  );

  // 结果来自运行记录，等待恢复完成才能区分当前输出和旧绑定。撤销或粘贴也不能复活已删素材。
  useEffect(() => {
    if (
      !isCanvasReady ||
      !projectId ||
      restoredRunsProjectId !== projectId ||
      !deletedAssetIds.size
    )
      return;
    if (awaitingRemoteCanvasRef.current || nodes.some((node) => node.dragging || node.resizing))
      return;
    let result;
    try {
      result = pruneDeletedAssets({ nodes, edges, groups }, deletedAssetIds, busyNodeIds);
    } catch {
      // 例如提及转文字会超过正文长度限制。不能截断文字或部分应用删除。
      setNotice({
        kind: 'error',
        message: '解除已删资源的引用会使提示词无效，请先检查提示词。画布内容已保留。',
      });
      return;
    }
    if (!result) return;
    const { removed, snapshot } = result;
    applyHistorySnapshot(snapshot);
    for (const id of removed) nodeHistoricalAssetIdsRef.current.delete(id);
    setSelectedNodeId((id) => (id && removed.has(id) ? null : id));
    if (promptDialogRef.current && removed.has(promptDialogRef.current.nodeId)) {
      promptRequestRef.current += 1;
      setPromptDialog(undefined);
    }
    setNotice({
      kind: 'success',
      message: removed.size
        ? `资源已删除，已移除 ${removed.size} 个关联节点及对应连线`
        : '已解除已删除资源的引用，提示词文字已保留',
    });
  }, [
    applyHistorySnapshot,
    busyNodeIds,
    deletedAssetIds,
    edges,
    groups,
    isCanvasReady,
    nodes,
    projectId,
    restoredRunsProjectId,
    setNotice,
  ]);

  const hydrationScope = `${authUser?.id ?? ''}:${projectId ?? ''}`;
  const hydrationScopeRef = useRef(hydrationScope);
  const hydratedSourceAssetIdsRef = useRef<Set<string>>(new Set());
  if (hydrationScopeRef.current !== hydrationScope) {
    hydrationScopeRef.current = hydrationScope;
    hydratedSourceAssetIdsRef.current = new Set();
  }

  /** 后台容错补齐画布页外手动上传来源节点的版本，消除角标误报「待补齐」与自动匹配跳过。 */
  useEffect(() => {
    if (!isCanvasReady || !authUser || import.meta.env.MODE === 'test') return;
    const missing = missingReferenceAssetVersions(contentNodes, assets).filter(
      (target) =>
        !hydratedSourceAssetIdsRef.current.has(target.assetId) &&
        !deletedAssetIds.has(target.assetId),
    );
    if (missing.length === 0) return;
    const targetNodeIds = new Set(missing.map((target) => target.sourceNodeId));
    for (const target of missing) {
      hydratedSourceAssetIdsRef.current.add(target.assetId);
    }
    const targetNodes = contentNodes.filter((node) => targetNodeIds.has(node.id));
    const lifecycle = runPollingLifecycleRef.current;
    void hydrateMissingReferenceAssetVersions(targetNodes, assets, {
      signal: lifecycle.readSignal,
    }).then(
      (resolved) => {
        if (lifecycle.active && resolved.length > 0) upsertAssets(resolved);
      },
      () => {
        // 后台补齐失败不影响手动添加，使用时仍会重新核对版本。
        if (lifecycle.active)
          for (const target of missing) hydratedSourceAssetIdsRef.current.delete(target.assetId);
      },
    );
  }, [assets, authUser, deletedAssetIds, isCanvasReady, contentNodes, upsertAssets]);

  /** 一次整理所有节点的位置与组框；保留连线、内容和节点尺寸，只记录一步撤销。 */
  const arrangeCanvas = useCallback(() => {
    if (!isCanvasReady || isProjectLoading) return;
    const current = currentCanvasSnapshot();
    if (current.nodes.some((node) => node.dragging || node.resizing)) return;
    try {
      const groups = reconcileCanvasGroupMembers(current.groups, current.nodes);
      const arranged = arrangeCanvasNodes(current.nodes, groups, current.edges);
      if (arranged.nodes === current.nodes && arranged.groups === current.groups) return;
      rememberHistory();
      applyHistorySnapshot({ ...current, ...arranged });
      setDropTargetGroupId(null);
    } catch (error) {
      setNotice({
        kind: 'error',
        message: error instanceof Error ? error.message : '整理节点失败',
      });
    }
  }, [
    applyHistorySnapshot,
    currentCanvasSnapshot,
    isCanvasReady,
    isProjectLoading,
    rememberHistory,
  ]);

  /** 按指定方向整理选中的可见节点，只记录一步撤销。 */
  const arrangeSelectedCanvas = useCallback(
    (direction: SelectionLayoutDirection) => {
      if (!isCanvasReady || isProjectLoading) return;
      const current = currentCanvasSnapshot();
      if (current.nodes.some((node) => node.dragging || node.resizing)) return;
      const selectedIds = new Set(
        projectGenerationBatches(current.nodes, [])
          .nodes.filter((node) => node.selected && !node.hidden)
          .map((node) => node.id),
      );
      if (selectedIds.size < 2) return;
      try {
        const arranged = arrangeSelectedCanvasNodes(
          current.nodes,
          selectedIds,
          current.groups,
          current.edges,
          direction,
        );
        if (arranged.nodes === current.nodes && arranged.groups === current.groups) return;
        rememberHistory();
        applyHistorySnapshot({ ...current, ...arranged });
        setDropTargetGroupId(null);
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '整理选中节点失败',
        });
      }
    },
    [applyHistorySnapshot, currentCanvasSnapshot, isCanvasReady, isProjectLoading, rememberHistory],
  );

  /** 撤销用户编辑，运行状态从当前会话合并而非从历史回滚。 */
  const undoCanvas = useCallback(() => {
    const previous = currentCanvasSnapshot();
    const target = [...historyRef.current.past]
      .reverse()
      .find((snapshot) => !sameCanvasContent(snapshot, previous));
    if (target) {
      const retained = new Set(target.nodes.map((node) => node.id));
      if (
        !canRemoveNodes(
          new Set(previous.nodes.filter((node) => !retained.has(node.id)).map((node) => node.id)),
          '撤销此操作',
          true,
        )
      )
        return;
    }
    const next = historyRef.current.undo(previous, runRecordsRef.current);
    if (!next) return;
    const nextIds = new Set(next.nodes.map((node) => node.id));
    const changedNodes = previous.nodes.filter((node) => !nextIds.has(node.id));
    const previousIds = new Set(previous.nodes.map((node) => node.id));
    changedNodes.push(...next.nodes.filter((node) => !previousIds.has(node.id)));
    recordOperationLog(authUser?.id, {
      category: 'canvas',
      action: '撤销画布操作',
      projectId: initialProject.id,
      nodeIds: changedNodes.map((node) => node.id),
      nodeTypes: changedNodes.map((node) => node.data.mediaType),
      count: changedNodes.length,
    });
    applyHistorySnapshot(next);
  }, [
    applyHistorySnapshot,
    authUser?.id,
    canRemoveNodes,
    currentCanvasSnapshot,
    initialProject.id,
  ]);

  /** 重做布局与配置，仍保留异步更新后的最新运行展示。 */
  const redoCanvas = useCallback(() => {
    const previous = currentCanvasSnapshot();
    const target = historyRef.current.future.at(-1);
    if (target) {
      const retained = new Set(target.nodes.map((node) => node.id));
      if (
        !canRemoveNodes(
          new Set(previous.nodes.filter((node) => !retained.has(node.id)).map((node) => node.id)),
          '重做此操作',
          true,
        )
      )
        return;
    }
    const next = historyRef.current.redo(previous, runRecordsRef.current);
    if (!next) return;
    const nextIds = new Set(next.nodes.map((node) => node.id));
    const changedNodes = previous.nodes.filter((node) => !nextIds.has(node.id));
    const previousIds = new Set(previous.nodes.map((node) => node.id));
    changedNodes.push(...next.nodes.filter((node) => !previousIds.has(node.id)));
    recordOperationLog(authUser?.id, {
      category: 'canvas',
      action: '重做画布操作',
      projectId: initialProject.id,
      nodeIds: changedNodes.map((node) => node.id),
      nodeTypes: changedNodes.map((node) => node.data.mediaType),
      count: changedNodes.length,
    });
    applyHistorySnapshot(next);
  }, [
    applyHistorySnapshot,
    authUser?.id,
    canRemoveNodes,
    currentCanvasSnapshot,
    initialProject.id,
  ]);

  /**
   * 清空当前画布中的节点、连线与组。
   *
   * 清空属于可逆的画布编辑操作：执行前要求用户确认，并将当前快照写入
   * 历史记录，因此仍可通过撤销恢复；项目资源库中的资产、资产版本、生成说明、
   * 运行记录与 Key 都不受影响，也不会额外发起供应商取消或重试。
   */
  const clearCanvas = useCallback(async () => {
    if (clearActionPendingRef.current) return;
    const canClear = () =>
      canRemoveNodes(new Set(nodesRef.current.map((node) => node.id)), '清空画布');
    if (!canClear()) return;
    const lifecycle = runPollingLifecycleRef.current;
    /** 对比实际对象标识与在途任务，而非只比较数量，避免异步等待后误用旧范围。 */
    const currentScope = () => {
      const activeRunIds = Array.from(
        new Set(
          Object.values(runRecordsRef.current)
            .filter((run) => isActiveRunStatus(run.status))
            .map((run) => run.id),
        ),
      ).sort();
      return {
        empty:
          nodesRef.current.length === 0 &&
          edgesRef.current.length === 0 &&
          groupsRef.current.length === 0,
        description: describeClearCanvasScope(
          nodesRef.current,
          edgesRef.current,
          groupsRef.current,
        ),
        activeRuns: activeRunIds.length,
        signature: JSON.stringify([
          nodesRef.current.map((node) => node.id).sort(),
          edgesRef.current.map((edge) => edge.id).sort(),
          groupsRef.current.map((group) => group.id).sort(),
          activeRunIds,
        ]),
      };
    };
    if (currentScope().empty) return;
    clearActionPendingRef.current = true;
    try {
      let changed = false;
      while (lifecycle.active) {
        const scope = currentScope();
        if (scope.empty) return;
        const confirmed = await modal.confirm({
          title: '清空画布',
          content: `${changed ? '画布状态已变化，请确认更新后的范围。' : ''}确定清空当前画布吗？将移除${scope.description}。运行或保存中的节点不能清空。当前有 ${scope.activeRuns} 个在途任务，运行记录和资源库中的结果会保留。画布资源不会删除，且可以通过撤销恢复。`,
          okText: '确认清空',
          cancelText: '取消',
          cancelButtonProps: { autoInsertSpace: false },
          okButtonProps: { danger: true },
          mask: { closable: false },
        });
        if (!confirmed || !lifecycle.active) return;
        if (!canClear()) return;
        if (currentScope().signature === scope.signature) break;
        changed = true;
      }
      if (!lifecycle.active) return;
      rememberHistory();
      recordOperationLog(authUser?.id, {
        category: 'canvas',
        action: '清空画布',
        projectId: initialProject.id,
        nodeIds: nodesRef.current.map((node) => node.id),
        nodeTypes: nodesRef.current.map((node) => node.data.mediaType),
        count: nodesRef.current.length,
      });
      nodesRef.current = [];
      edgesRef.current = [];
      groupsRef.current = [];
      setNodes([]);
      setEdges([]);
      setGroups([]);
      setSelectedNodeId(null);
      setSelectedGroupId(null);
      setDropTargetGroupId(null);
      promptRequestRef.current += 1;
      setPromptDialog(undefined);
      canvasDirtyRef.current = true;
      setNotice({ kind: 'success', message: '画布已清空，可通过撤销恢复' });
    } finally {
      clearActionPendingRef.current = false;
    }
  }, [authUser?.id, canRemoveNodes, initialProject.id, modal, rememberHistory, setEdges, setNodes]);

  /**
   * 只清理内容为空的提示词节点。
   *
   * 候选由 `collectEmptyNodeCandidates` 计算：已填写提示词、已绑定资源、有保留
   * 结果、有有效输入或有进行中操作的节点都会保留。删除范围是候选节点、与之
   * 相连的边以及组内的成员引用，组本身（空组）保留；整个清理是一次历史事务。
   */
  const clearEmptyNodes = useCallback(async () => {
    if (clearActionPendingRef.current) return;
    const lifecycle = runPollingLifecycleRef.current;
    /** 每轮确认后重新读取实时状态，避免异步运行或输入使候选失效。 */
    const currentCandidateIds = () =>
      collectEmptyNodeCandidates(
        nodesRef.current,
        buildEmptyNodeRuntimeState({
          edges: edgesRef.current,
          nodes: nodesRef.current,
          runRecords: runRecordsRef.current,
          pendingUpdateNodeIds: pendingRunUpdateRef.current,
          contentLocks: nodeContentLocksRef.current,
          runLocks: nodeRunLocksRef.current,
        }),
      ).candidateIds;
    const candidateIds = currentCandidateIds();
    if (candidateIds.length === 0) return;
    clearActionPendingRef.current = true;
    try {
      let removable = new Set(candidateIds);
      let changed = false;
      while (removable.size > 0) {
        const removedEdgeCount = edgesRef.current.filter(
          (edge) => removable.has(edge.source) || removable.has(edge.target),
        ).length;
        const confirmed = await modal.confirm({
          title: '清空空节点',
          content:
            `${changed ? '节点状态已变化，请确认更新后的范围。' : ''}确定清空空节点吗？将移除 ${removable.size} 个空节点` +
            `${removedEdgeCount > 0 ? `和 ${removedEdgeCount} 条关联连线` : ''}。` +
            '已填写提示词、已绑定资源或有生成结果的节点会保留，且本次清理可以撤销。',
          okText: '确认清理',
          cancelText: '取消',
          cancelButtonProps: { autoInsertSpace: false },
          okButtonProps: { danger: true },
          mask: { closable: false },
        });
        if (!confirmed || !lifecycle.active) return;
        const latest = new Set(currentCandidateIds().filter((id) => removable.has(id)));
        const latestEdgeCount = edgesRef.current.filter(
          (edge) => latest.has(edge.source) || latest.has(edge.target),
        ).length;
        const stable = latest.size === removable.size && latestEdgeCount === removedEdgeCount;
        removable = latest;
        if (stable) break;
        changed = true;
      }
      if (removable.size === 0) {
        setNotice({
          kind: 'success',
          message: '节点状态已变化，当前有 0 个可清理的空节点，未移除任何内容',
        });
        return;
      }
      rememberHistory();
      const remainingNodes = nodesRef.current.filter((node) => !removable.has(node.id));
      const removedNodes = nodesRef.current.filter((node) => removable.has(node.id));
      recordOperationLog(authUser?.id, {
        category: 'canvas',
        action: '清理空节点',
        projectId: initialProject.id,
        nodeIds: removedNodes.map((node) => node.id),
        nodeTypes: removedNodes.map((node) => node.data.mediaType),
        count: removedNodes.length,
      });
      const remainingEdges = edgesRef.current.filter(
        (edge) => !removable.has(edge.source) && !removable.has(edge.target),
      );
      const remainingGroups = pruneGroupMembers(
        groupsRef.current,
        remainingNodes.map((node) => node.id),
      );
      nodesRef.current = remainingNodes;
      edgesRef.current = remainingEdges;
      groupsRef.current = remainingGroups;
      for (const nodeId of removable) {
        nodeHistoricalAssetIdsRef.current.delete(nodeId);
      }
      setNodes(remainingNodes);
      setEdges(remainingEdges);
      setGroups(remainingGroups);
      setSelectedNodeId((current) => (current && removable.has(current) ? null : current));
      if (promptDialogRef.current && removable.has(promptDialogRef.current.nodeId)) {
        promptRequestRef.current += 1;
        setPromptDialog(undefined);
      }
      canvasDirtyRef.current = true;
      setNotice({
        kind: 'success',
        message: `已清理 ${removable.size} 个空节点，可通过撤销恢复`,
      });
    } finally {
      clearActionPendingRef.current = false;
    }
  }, [authUser?.id, initialProject.id, modal, rememberHistory, setEdges, setNodes]);

  /**
   * 清空菜单的候选数量。
   *
   * 与真正执行共用同一份空节点规则与同一份运行状态视图，因此预览数字和实际
   * 删除范围一致。
   */
  const clearCounts = useMemo((): ClearActionCounts => {
    const { candidateIds } = collectEmptyNodeCandidates(
      contentNodes,
      buildEmptyNodeRuntimeState({
        edges,
        nodes: contentNodes,
        runRecords: runRecordsRef.current,
        pendingUpdateNodeIds: pendingRunUpdateRef.current,
        contentLocks: nodeContentLocksRef.current,
        runLocks: nodeRunLocksRef.current,
      }),
    );
    const removable = new Set(candidateIds);
    return {
      nodes: contentNodes.length,
      edges: edges.length,
      groups: groups.length,
      emptyNodes: candidateIds.length,
      emptyNodeEdges: edges.filter(
        (edge) => removable.has(edge.source) || removable.has(edge.target),
      ).length,
    };
  }, [edges, contentNodes, groups.length, runRecords, lockedNodeIds]);

  /** 组选中与节点编辑互斥；成员关系保留，用于整组移动和复制。 */
  const selectCanvasGroup = useCallback(
    (groupId?: string) => {
      setSelectedGroupId(groupId ?? null);
      if (!groupId) return;
      setSelectedNodeId(null);
      setNodes((current) =>
        current.map((node) => (node.selected ? { ...node, selected: false } : node)),
      );
    },
    [setNodes],
  );

  /**
   * 创建布局区域。
   *
   * 有选中节点时包围选区，没有选区时在视口中心附近创建固定尺寸组框；吸纳框内无归属节点。
   * 组只表达布局，不新增生成调用，也不改变节点输入输出语义。
   */
  const createGroupFromSelection = useCallback(() => {
    const selected = nodesRef.current.filter((node) => node.selected);
    const center = canvasCenterPositionRef.current;
    const group = createCanvasGroup({
      id: `group_${crypto.randomUUID()}`,
      name: `组 ${groupsRef.current.length + 1}`,
      ...(selected.length > 0 ? { selectedNodes: selected } : {}),
      ...(center ? { fallbackCenter: center } : {}),
    });
    let nextGroups: CanvasGroup[];
    try {
      nextGroups = reconcileCanvasGroupMembers(
        normalizeCanvasGroups(
          [...groupsRef.current, group],
          nodesRef.current.map((n) => n.id),
        ),
        nodesRef.current,
        group.id,
      );
    } catch (error) {
      setNotice({
        kind: 'error',
        message: error instanceof Error ? error.message : '创建分组失败',
      });
      return;
    }
    rememberHistory();
    groupsRef.current = nextGroups;
    setGroups(nextGroups);
    selectCanvasGroup(group.id);
    canvasDirtyRef.current = true;
    setNotice({
      kind: 'success',
      message:
        nextGroups.at(-1)!.nodeIds.length > 0
          ? `已把 ${nextGroups.at(-1)!.nodeIds.length} 个节点放入新组`
          : '已创建空组',
    });
  }, [rememberHistory, selectCanvasGroup]);

  /** 在同一次组编辑中吸纳覆盖节点；失败时保留原成员并明确提示，不额外记录历史。 */
  const reconcileGroupMembership = useCallback((groupId: string) => {
    try {
      const next = reconcileCanvasGroupMembers(groupsRef.current, nodesRef.current, groupId);
      if (next === groupsRef.current) return;
      groupsRef.current = next;
      setGroups(next);
      canvasDirtyRef.current = true;
    } catch (error) {
      setNotice({
        kind: 'error',
        message: error instanceof Error ? error.message : '同步分组成员失败',
      });
    }
  }, []);

  /** 先保存历史再补齐框内成员，让首次整组拖动也能带走此前遗漏的节点。 */
  const startGroupInteraction = useCallback(
    (groupId: string, kind: 'move' | 'resize') => {
      rememberHistory();
      interactingGroupIdRef.current = groupId;
      reconcileGroupMembership(groupId);
      if (kind !== 'move') return;
      const members = new Set(
        groupsRef.current.find((group) => group.id === groupId)?.nodeIds ?? [],
      );
      groupDragNodeIdsRef.current = members;
      const next = nodesRef.current.map((node) =>
        members.has(node.id) ? { ...node, dragging: true } : node,
      );
      nodesRef.current = next;
      setNodes(next);
    },
    [reconcileGroupMembership, rememberHistory, setNodes],
  );

  /** 组框松手后吸纳新覆盖节点，再清理拖动态；归属、几何与移动共用一次撤销。 */
  const endGroupInteraction = useCallback(() => {
    const groupId = interactingGroupIdRef.current;
    interactingGroupIdRef.current = undefined;
    if (groupId) reconcileGroupMembership(groupId);
    const members = groupDragNodeIdsRef.current;
    // 空组移动和调整组框不会产生节点 dragging 的结束帧，主动恢复自动保存。
    if (members.size === 0) {
      if (groupId) setAutosaveResumeCount((count) => count + 1);
      return;
    }
    groupDragNodeIdsRef.current = new Set();
    const next = nodesRef.current.map((node) =>
      members.has(node.id) && node.dragging ? { ...node, dragging: false } : node,
    );
    nodesRef.current = next;
    setNodes(next);
  }, [reconcileGroupMembership, setNodes]);

  /** 整组移动：组与成员使用同一位移，成员之间保持相对位置。 */
  const translateGroupBy = useCallback(
    (groupId: string, delta: { x: number; y: number }) => {
      const moved = translateGroup({
        groups: groupsRef.current,
        nodes: nodesRef.current,
        groupId,
        delta,
      });
      if (!moved) return;
      groupsRef.current = moved.groups;
      nodesRef.current = moved.nodes;
      setGroups(moved.groups);
      setNodes(moved.nodes);
      canvasDirtyRef.current = true;
    },
    [setNodes],
  );

  /** 调整组外框：不缩放成员，且不会把成员挤出组。 */
  const resizeGroupTo = useCallback(
    (
      groupId: string,
      size: { width: number; height: number; position?: { x: number; y: number } },
    ) => {
      const next = groupsRef.current.map((group) => {
        if (group.id !== groupId) return group;
        const repositioned = size.position ? { ...group, position: size.position } : group;
        return resizeCanvasGroup(repositioned, nodesRef.current, size);
      });
      groupsRef.current = next;
      setGroups(next);
      canvasDirtyRef.current = true;
    },
    [],
  );

  /** 重命名组；空名称由组件层过滤，这里只写入合法值。 */
  const renameGroup = useCallback(
    (groupId: string, name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      rememberHistory();
      setGroups((current) =>
        current.map((group) => (group.id === groupId ? { ...group, name: trimmed } : group)),
      );
      canvasDirtyRef.current = true;
    },
    [rememberHistory],
  );

  /** 解散组只移除区域，保留成员、坐标与连线。 */
  const dissolveGroup = useCallback(
    (groupId: string) => {
      rememberHistory();
      setGroups((current) => current.filter((group) => group.id !== groupId));
      setSelectedGroupId((current) => (current === groupId ? null : current));
      canvasDirtyRef.current = true;
      setNotice({ kind: 'success', message: '已解散分组，成员与连线保留' });
    },
    [rememberHistory],
  );

  /** 先验证并纯计算手动断线结果；忙碌目标或坏引用时由调用方整批拒绝。 */
  const prepareManualEdgeDisconnect = useCallback(
    (requestedEdgeIds: ReadonlySet<string>) => {
      const existingEdgeIds = new Set(
        edgesRef.current.filter((edge) => requestedEdgeIds.has(edge.id)).map((edge) => edge.id),
      );
      const targetIds = new Set(
        edgesRef.current.filter((edge) => existingEdgeIds.has(edge.id)).map((edge) => edge.target),
      );
      const busyTargets = nodesRef.current.filter(
        (node) => targetIds.has(node.id) && isNodeBusy(node.id),
      );
      if (busyTargets.length > 0) {
        const busyTargetIds = new Set(busyTargets.map((node) => node.id));
        return {
          ok: false as const,
          reason: 'busy' as const,
          blockedEdgeIds: new Set(
            edgesRef.current
              .filter((edge) => existingEdgeIds.has(edge.id) && busyTargetIds.has(edge.target))
              .map((edge) => edge.id),
          ),
          message: `${busyTargets.map((node) => `「${node.data.label || node.id}」`).join('、')}正在运行或保存，暂不能断开连线。`,
        };
      }
      try {
        return {
          ok: true as const,
          result: disconnectCanvasEdges(
            nodesRef.current,
            edgesRef.current,
            assets,
            existingEdgeIds,
          ),
        };
      } catch (error) {
        return {
          ok: false as const,
          reason: 'error' as const,
          message: error instanceof Error ? `断开连线失败：${error.message}` : '断开连线失败',
        };
      }
    },
    [assets, isNodeBusy],
  );

  const handleNodesChange: OnNodesChange<AssetFlowNode> = useCallback(
    (changes) => {
      // 纯位置帧用稳定 ID 索引与浅数组复制，保留完整受控更新同时跳过 React Flow 的逐节点变化分发。
      if (changes.length > 0 && changes.every((change) => change.type === 'position')) {
        const result = applyIndexedNodePositionChanges(
          nodesRef.current,
          changes,
          nodeIndexByIdRef.current,
        );
        nodeIndexByIdRef.current = result.indexById;
        if (result.nodes !== nodesRef.current) {
          nodesRef.current = result.nodes;
          setNodes(result.nodes);
        }
        canvasDirtyRef.current = true;
        return;
      }
      // React Flow 的 remove 和换身份 replace 也可能绕过菜单与键盘删除入口。
      const removals = new Set(
        changes
          .filter(
            (change) =>
              change.type === 'remove' ||
              (change.type === 'replace' && change.item.id !== change.id),
          )
          .map((change) => ('id' in change ? change.id : '')),
      );
      if (!canRemoveNodes(removals, '删除')) {
        changes = changes.filter(
          (change) =>
            !(
              (change.type === 'remove' ||
                (change.type === 'replace' && change.item.id !== change.id)) &&
              isNodeBusy(change.id)
            ),
        );
      }
      if (changes.length === 0) return;
      const activeRemovals = new Set(
        changes
          .filter(
            (change) =>
              change.type === 'remove' ||
              (change.type === 'replace' && change.item.id !== change.id),
          )
          .map((change) => ('id' in change ? change.id : '')),
      );
      let disconnectedGraph: { nodes: AssetFlowNode[]; edges: FlowEdge[] } | undefined;
      if (activeRemovals.size > 0) {
        const outgoingEdgeIds = collectDeletionDisconnectEdgeIds(edgesRef.current, activeRemovals);
        if (outgoingEdgeIds.size > 0) {
          const prepared = prepareManualEdgeDisconnect(outgoingEdgeIds);
          if (!prepared.ok) {
            setNotice({ kind: 'error', message: prepared.message });
            const blockedSources =
              prepared.reason === 'busy'
                ? new Set(
                    edgesRef.current
                      .filter((edge) => prepared.blockedEdgeIds.has(edge.id))
                      .map((edge) => edge.source),
                  )
                : activeRemovals;
            changes = changes.filter(
              (change) =>
                !(
                  (change.type === 'remove' ||
                    (change.type === 'replace' && change.item.id !== change.id)) &&
                  blockedSources.has(change.id)
                ),
            );
            if (changes.length === 0) return;
          } else {
            disconnectedGraph = { nodes: prepared.result.nodes, edges: prepared.result.edges };
          }
        }
      }
      if (changes.some((change) => change.type === 'select')) {
        const next = applyNodeChanges(changes, disconnectedGraph?.nodes ?? nodesRef.current);
        const selected = projectGenerationBatches(next, []).nodes.filter(
          (node) => node.selected && !node.hidden,
        );
        if (selected.length > 0) setSelectedGroupId(null);
        setSelectedNodeId(selected.length === 1 ? selected[0].id : null);
      }
      // 初次 DOM 测量不修改画布；只有用户调尺寸的标记才进入保存和撤销历史。
      const documentChanges = changes.filter(
        (change) =>
          change.type !== 'dimensions' || Boolean(change.resizing || change.setAttributes),
      );
      if (
        documentChanges.some((change) =>
          ['position', 'dimensions', 'add', 'remove', 'replace'].includes(change.type),
        )
      ) {
        canvasDirtyRef.current = true;
      }
      const dimensions = documentChanges.filter((change) => change.type === 'dimensions');
      if (
        documentChanges.some((change) => ['add', 'remove', 'replace'].includes(change.type)) ||
        dimensions.some((change) => !resizingNodeIdsRef.current.has(change.id))
      ) {
        rememberHistory();
      }
      for (const change of dimensions) {
        if (change.resizing) resizingNodeIdsRef.current.add(change.id);
      }
      if (disconnectedGraph) {
        const nextNodes = applyNodeChanges(changes, disconnectedGraph.nodes);
        const survivingNodeIds = new Set(nextNodes.map((node) => node.id));
        const nextEdges = disconnectedGraph.edges.filter(
          (edge) => survivingNodeIds.has(edge.source) && survivingNodeIds.has(edge.target),
        );
        const nextGroups = pruneGroupMembers(groupsRef.current, [...survivingNodeIds]);
        nodesRef.current = nextNodes;
        edgesRef.current = nextEdges;
        groupsRef.current = nextGroups;
        setNodes(nextNodes);
        setEdges(nextEdges);
        setGroups(nextGroups);
        setSelectedNodeId((current) =>
          current && !survivingNodeIds.has(current) ? null : current,
        );
        setSelectedGroupId((current) =>
          current && !nextGroups.some((group) => group.id === current) ? null : current,
        );
        if (promptDialogRef.current && !survivingNodeIds.has(promptDialogRef.current.nodeId)) {
          promptRequestRef.current += 1;
          setPromptDialog(undefined);
        }
        return;
      }
      applyNodesChange(changes);
    },
    [
      applyNodesChange,
      canRemoveNodes,
      isNodeBusy,
      prepareManualEdgeDisconnect,
      rememberHistory,
      setEdges,
      setNodes,
      setNotice,
    ],
  );

  const handleNodeDragStart = useCallback(() => {
    assistantDragMetaRef.current = {
      historyLength: historyRef.current.past.length,
      wasDirty: canvasDirtyRef.current,
      lastPoint: null,
    };
    for (const currentNode of nodesRef.current) {
      assistantDragGuardRef.current.onDragStart(currentNode.id, currentNode.position);
    }
    rememberHistory();
    canvasDirtyRef.current = true;
  }, [rememberHistory]);

  /**
   * 拖拽过程中预高亮落点组与助手投放区。
   *
   * 使用节点中心判定，与松手后的落地规则完全一致，避免预览与实际归属不一致。
   */
  const handleNodeDrag = useCallback((event: unknown, node: AssetFlowNode) => {
    const point = extractClientPoint(event);
    if (point && assistantDragMetaRef.current) {
      assistantDragMetaRef.current.lastPoint = point;
      const rects = getAssistantDropZoneRects();
      const overAssistant = rects.some(
        (rect) =>
          point.clientX >= rect.left &&
          point.clientX <= rect.right &&
          point.clientY >= rect.top &&
          point.clientY <= rect.bottom,
      );
      setAssistantDropActive((prev) => (prev === overAssistant ? prev : overAssistant));
    }
    const target = resolveDropTargetGroup(groupsRef.current, nodeCenter(node));
    setDropTargetGroupId((current) =>
      current === (target?.id ?? null) ? current : (target?.id ?? null),
    );
  }, []);

  /**
   * 松手后优先检测是否投放到画布助手；命中时复原原节点坐标且不写撤销栈或保存。
   * 否则按节点中心决定入组或解除归属。
   */
  const handleNodeDragStop = useCallback(
    (event: unknown, node: AssetFlowNode) => {
      setDropTargetGroupId(null);
      setAssistantDropActive(false);
      const dragMeta = assistantDragMetaRef.current;
      assistantDragMetaRef.current = null;
      const point = extractClientPoint(event) ?? dragMeta?.lastPoint ?? null;
      if (point) {
        const dropResult = assistantDragGuardRef.current.onDragStop(
          node.id,
          point,
          getAssistantDropZoneRects(),
        );
        if (dropResult.droppedOnAssistant) {
          setNodes((current) =>
            current.map((entry) =>
              entry.id === node.id ? { ...entry, position: dropResult.restorePosition } : entry,
            ),
          );
          if (dragMeta && historyRef.current.past.length > dragMeta.historyLength) {
            historyRef.current.past.length = dragMeta.historyLength;
          }
          if (dragMeta) canvasDirtyRef.current = dragMeta.wasDirty;
          assistantDropNonceRef.current += 1;
          setPendingAssistantDrop({ nonce: assistantDropNonceRef.current, nodeId: node.id });
          return;
        }
      }
      const target = resolveDropTargetGroup(groupsRef.current, nodeCenter(node));
      const next = assignNodeToGroup(groupsRef.current, node.id, target?.id);
      if (next === groupsRef.current) return;
      rememberHistory();
      setGroups(next);
      canvasDirtyRef.current = true;
    },
    [rememberHistory, setNodes],
  );

  const handleResizeNode = useCallback(
    (nodeId: string, width: number, height: number) => {
      if (!resizingNodeIdsRef.current.has(nodeId)) rememberHistory();
      resizingNodeIdsRef.current.delete(nodeId);
      canvasDirtyRef.current = true;
      setNodes((current) =>
        current.map((node) =>
          node.id === nodeId ? withNodeAutoGrowthLimit({ ...node, width, height }) : node,
        ),
      );
    },
    [rememberHistory, setNodes],
  );

  const handleResizeStart = useCallback(
    (nodeId: string) => {
      rememberHistory();
      resizingNodeIdsRef.current.add(nodeId);
      setNodes((current) =>
        current.map((node) => (node.id === nodeId ? withoutNodeAutoGrowthLimit(node) : node)),
      );
    },
    [rememberHistory, setNodes],
  );

  const handleEdgesChange: OnEdgesChange<FlowEdge> = useCallback(
    (incomingChanges) => {
      let changes = incomingChanges;
      const removedEdgeIds = new Set(
        changes.flatMap((change) => (change.type === 'remove' ? [change.id] : [])),
      );
      if (removedEdgeIds.size > 0) {
        const nonRemovalChanges = changes.filter((change) => change.type !== 'remove');
        const prepared = prepareManualEdgeDisconnect(removedEdgeIds);
        if (!prepared.ok) {
          setNotice({ kind: 'error', message: prepared.message });
          changes = nonRemovalChanges;
        } else if (prepared.result.changed) {
          try {
            const nextEdges = applyEdgeChanges(nonRemovalChanges, prepared.result.edges);
            rememberHistory();
            nodesRef.current = prepared.result.nodes;
            edgesRef.current = nextEdges;
            setNodes(prepared.result.nodes);
            setEdges(nextEdges);
            canvasDirtyRef.current = true;
            return;
          } catch (error) {
            setNotice({
              kind: 'error',
              message: error instanceof Error ? `断开连线失败：${error.message}` : '断开连线失败',
            });
            changes = nonRemovalChanges;
          }
        } else {
          changes = nonRemovalChanges;
        }
      }
      if (changes.length === 0) return;
      if (changes.some((change) => ['add', 'replace'].includes(change.type))) {
        canvasDirtyRef.current = true;
        rememberHistory();
      }
      applyEdgesChange(changes);
    },
    [applyEdgesChange, prepareManualEdgeDisconnect, rememberHistory, setEdges, setNodes, setNotice],
  );

  const updateAsset = useCallback(
    async (asset: Asset, patch: { name?: string }) => {
      const response = await apiFetch(`${API_BASE_URL}/v1/assets/${asset.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const result = (await response.json().catch(() => ({}))) as { asset?: Asset; error?: string };
      if (!response.ok || !result.asset) throw new Error(result.error ?? '资源更新失败');
      upsertAssets([result.asset]);
    },
    [upsertAssets],
  );

  const archiveAsset = useCallback(
    async (asset: Asset) => {
      const action = asset.status === 'archived' ? 'restore' : 'archive';
      const response = await apiFetch(`${API_BASE_URL}/v1/assets/${asset.id}/${action}`, {
        method: 'POST',
      });
      const result = (await response.json().catch(() => ({}))) as { asset?: Asset; error?: string };
      if (!response.ok || !result.asset) throw new Error(result.error ?? '资源状态更新失败');
      upsertAssets([result.asset]);
    },
    [upsertAssets],
  );
  const permanentlyDeleteAssetIds = useCallback(
    async (assetIds: readonly string[], options?: { uploadsOnly?: boolean }) => {
      const requestedIds = [...new Set(assetIds.map((id) => id.trim()).filter(Boolean))];
      if (!requestedIds.length) return [] as string[];
      const authGeneration = getAuthSessionGeneration();
      const deletedIds: string[] = [];
      for (let index = 0; index < requestedIds.length; index += 500) {
        const chunk = requestedIds.slice(index, index + 500);
        const response = await apiFetch(
          `${API_BASE_URL}/v1/assets/batch-delete`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              assetIds: chunk,
              ...(options?.uploadsOnly ? { uploadsOnly: true } : {}),
            }),
          },
          { expectedAuthGeneration: authGeneration },
        );
        const result = (await response.json().catch(() => ({}))) as {
          deletedAssetIds?: string[];
          retainedAssetIds?: string[];
          missingAssetIds?: string[];
          error?: string;
        };
        if (authGeneration !== getAuthSessionGeneration()) throw new AuthSessionChangedError();
        if (!response.ok || !Array.isArray(result.deletedAssetIds))
          throw new Error(result.error ?? '资源批量永久删除失败');
        const requested = new Set(chunk);
        const confirmed = [...new Set(result.deletedAssetIds.filter((id) => requested.has(id)))];
        const retained = new Set(
          Array.isArray(result.retainedAssetIds)
            ? result.retainedAssetIds.filter((id) => requested.has(id))
            : [],
        );
        const missing = Array.isArray(result.missingAssetIds)
          ? result.missingAssetIds.filter((id) => requested.has(id) && !retained.has(id))
          : [];
        removeAssets(confirmed, missing);
        for (const assetId of confirmed) {
          evictImageThumbnailAsset(assetId);
          deletedIds.push(assetId);
        }
      }
      if (deletedIds.length > 0) setAssetLibraryRefreshToken((token) => token + 1);
      return deletedIds;
    },
    [removeAssets],
  );
  const deleteAsset = useCallback(
    async (asset: Asset) => {
      const authGeneration = getAuthSessionGeneration();
      const response = await apiFetch(
        `${API_BASE_URL}/v1/assets/${encodeURIComponent(asset.id)}`,
        { method: 'DELETE' },
        { expectedAuthGeneration: authGeneration },
      );
      if (authGeneration !== getAuthSessionGeneration()) throw new AuthSessionChangedError();
      if (response.status !== 204) throw new Error('资源永久删除失败');
      removeAsset(asset.id);
      evictImageThumbnailAsset(asset.id);
      setAssetLibraryRefreshToken((token) => token + 1);
    },
    [removeAsset],
  );
  const deleteAssets = useCallback(
    async (assetsToDelete: Asset[]) => {
      const deletedIds = await permanentlyDeleteAssetIds(assetsToDelete.map((asset) => asset.id));
      if (!deletedIds.length) return;
      setNotice({
        kind: 'success',
        message: `已永久删除 ${deletedIds.length} 项资源`,
      });
    },
    [permanentlyDeleteAssetIds, setNotice],
  );

  const refreshProjects = useCallback(
    async (includeArchived = false, force = false) => {
      const requestId = ++projectListRequestRef.current;
      const authGeneration = getAuthSessionGeneration();
      const isCurrent = () =>
        requestId === projectListRequestRef.current &&
        runPollingLifecycleRef.current.active &&
        getAuthSessionGeneration() === authGeneration;
      try {
        // 与路由共享列表及在途请求，画布卸载时不能中止其它订阅者仍需要的查询。
        const projects = await retryNetworkRead(
          () =>
            queryClient.fetchQuery({
              queryKey: projectQueryKeys.list(includeArchived),
              queryFn: ({ signal }) => fetchProjects({ includeArchived, signal }),
              ...(force ? { staleTime: 0 } : {}),
            }),
          BACKGROUND_READ_RETRY_DELAYS,
          isCurrent,
        );
        if (isCurrent()) setProjects(projects);
      } catch (error) {
        if (!isCurrent()) return;
        setNotice({
          kind: 'error',
          message: isBrowserNetworkError(error)
            ? '网络连接中断，无法加载项目列表，请稍后重试'
            : error instanceof Error
              ? error.message
              : '项目列表加载失败',
        });
      }
    },
    [queryClient, setNotice],
  );

  const renameProject = useCallback(
    async (project: ProjectSummary, name: string) => {
      const response = await apiFetch(
        `${API_BASE_URL}/v1/projects/${encodeURIComponent(project.id)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name }),
        },
      );
      const result = (await response.json().catch(() => ({}))) as {
        project?: ProjectSummary;
        error?: string;
      };
      if (!response.ok || !result.project) throw new Error(result.error ?? '项目重命名失败');
      setProjects((current) =>
        current.map((item) => (item.id === project.id ? result.project! : item)),
      );
      if (project.id === projectId) setProjectName(result.project.name);
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
      setNotice({ kind: 'success', message: `项目已重命名为「${result.project.name}」` });
    },
    [projectId, queryClient],
  );

  const setProjectArchived = useCallback(
    async (project: ProjectSummary, archived: boolean) => {
      if (archived && project.id === projectId) {
        throw new Error('请先切换到其他项目，再归档当前项目');
      }
      if (archived) {
        const runsResponse = await apiFetch(
          `${API_BASE_URL}/v1/projects/${encodeURIComponent(project.id)}/runs`,
        );
        const runsResult = (await runsResponse.json().catch(() => ({}))) as {
          runs?: RunRecord[];
          error?: string;
        };
        if (!runsResponse.ok || !Array.isArray(runsResult.runs)) {
          throw new Error(runsResult.error ?? '无法确认项目运行状态，请稍后重试');
        }
        const activeRuns = runsResult.runs.filter((run) => isActiveRunStatus(run.status));
        if (activeRuns.length > 0) {
          throw new Error(
            `项目仍有 ${activeRuns.length} 个未结束任务（排队、运行或取消处理中），请等待任务结束后再归档。`,
          );
        }
      }
      const action = archived ? 'archive' : 'restore';
      const response = await apiFetch(
        `${API_BASE_URL}/v1/projects/${encodeURIComponent(project.id)}/${action}`,
        { method: 'POST' },
      );
      const result = (await response.json().catch(() => ({}))) as {
        project?: ProjectSummary;
        error?: string;
      };
      if (!response.ok || !result.project) {
        throw new Error(result.error ?? (archived ? '项目归档失败' : '项目恢复失败'));
      }
      if (includeArchivedProjects) {
        setProjects((current) =>
          current.map((item) => (item.id === project.id ? result.project! : item)),
        );
      } else if (archived) {
        setProjects((current) => current.filter((item) => item.id !== project.id));
      } else {
        setProjects((current) =>
          [...current.filter((item) => item.id !== project.id), result.project!].sort(
            (left, right) => right.updatedAt.localeCompare(left.updatedAt),
          ),
        );
      }
      setNotice({
        kind: 'success',
        message: archived ? `项目「${project.name}」已归档` : `项目「${project.name}」已恢复`,
      });
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
    },
    [includeArchivedProjects, projectId, queryClient],
  );

  const toggleArchivedProjects = useCallback(() => {
    const next = !includeArchivedProjects;
    setIncludeArchivedProjects(next);
    void refreshProjects(next, true);
  }, [includeArchivedProjects, refreshProjects]);

  const queueLatestCanvas = useCallback((delay = 300) => {
    clearTimeout(latestCanvasRetryRef.current);
    latestCanvasRetryRef.current = setTimeout(() => {
      void latestCanvasLoaderRef.current?.();
    }, delay);
  }, []);

  /** 外部更新先暂停旧版本写入，保存结束后自动备份并接纳最新文档。 */
  const presentCanvasConflict = useCallback(
    (document: CanvasApiDocument) => {
      if (canvasConflictRef.current && canvasConflictRef.current.revision >= document.revision)
        return;
      canvasConflictRef.current = document;
      awaitingRemoteCanvasRef.current = true;
      setSaveState('正在同步最新画布');
      queueLatestCanvas();
    },
    [queueLatestCanvas],
  );

  const serializeCanvasDraft = useCallback((snapshot: CanvasSnapshot, revision: number) => {
    const encoded = persistenceRef.current.capture(snapshot).serialize(revision);
    const pendingWrites = pendingCanvasWritesRef.current;
    // 保留既有草稿正文与惰性编码，只在存在未确认 PATCH 时加上本机恢复信息。
    return pendingWrites.length
      ? `${encoded.slice(0, -1)},"pendingWrites":${JSON.stringify(pendingWrites)}}`
      : encoded;
  }, []);
  const serializeDraft = useCallback(
    () => serializeCanvasDraft({ nodes, edges, groups }, canvasRevision),
    [nodes, edges, groups, canvasRevision, serializeCanvasDraft],
  );
  const writeDraftImmediately = useCanvasDraft(
    isCanvasReady && projectId && !unreadableCanvasDraft
      ? canvasDraftKey(projectId, authUser?.id)
      : null,
    serializeDraft,
    (error) =>
      setNotice({
        kind: 'error',
        message:
          error instanceof DOMException && error.name === 'QuotaExceededError'
            ? '本地草稿保存失败：浏览器存储空间不足；请手动保存到项目'
            : '本地草稿保存失败；请手动保存到项目',
      }),
  );
  const checkpointCanvasDraft = useCallback(() => {
    writeDraftImmediately(() =>
      serializeCanvasDraft(currentCanvasSnapshot(), canvasRevisionRef.current),
    );
  }, [currentCanvasSnapshot, serializeCanvasDraft, writeDraftImmediately]);

  const acknowledgeCanvasSave = useCallback(
    (document: CanvasApiDocument, dirty: boolean) => {
      const { revision } = document;
      confirmedCanvasRef.current = document;
      pendingCanvasWritesRef.current = pendingCanvasWritesRef.current.filter(
        (write) => write.revision >= revision,
      );
      unconfirmedCanvasWritesRef.current = unconfirmedCanvasWritesRef.current.filter((write) =>
        pendingCanvasWritesRef.current.includes(write),
      );
      canvasRevisionRef.current = revision;
      setCanvasRevision(revision);
      canvasDirtyRef.current = dirty;
      checkpointCanvasDraft();
    },
    [checkpointCanvasDraft],
  );

  /** 接纳远端文档时同步 refs，避免同一轮保存或事件读取旧图。 */
  const applyRemoteCanvas = useCallback(
    (
      document: CanvasApiDocument,
      options?: { revealNewNodes?: boolean; merged?: CanvasDocument; backedUpLocal?: boolean },
    ) => {
      const previousNodeIds = new Set(nodesRef.current.map((node) => node.id));
      const merged = options?.merged;
      const nextDocument = merged ?? document;
      // 用同一个入口取代防抖队列中的旧图；无法读取的原稿保持只读，不随远端更新覆盖。
      writeDraftImmediately(() => JSON.stringify(nextDocument));
      const next = mergeRemoteCanvasRuntime(
        nextDocument,
        currentCanvasSnapshot(),
        runRecordsRef.current,
      );
      nodesRef.current = next.nodes;
      edgesRef.current = next.edges;
      groupsRef.current = next.groups;
      setNodes(next.nodes);
      setEdges(next.edges);
      setGroups(next.groups);
      seedAssets(canvasAssetSeeds(next.nodes));
      setSelectedNodeId((id) => (next.nodes.some((node) => node.id === id) ? id : null));
      setSelectedGroupId((id) => (next.groups.some((group) => group.id === id) ? id : null));
      pendingCanvasWritesRef.current = [];
      unconfirmedCanvasWritesRef.current = [];
      confirmedCanvasRef.current = document;
      hasLoadedCanvasRef.current = true;
      canvasRevisionRef.current = document.revision;
      setCanvasRevision(document.revision);
      canvasDirtyRef.current = Boolean(merged);
      canvasConflictRef.current = null;
      awaitingRemoteCanvasRef.current = false;
      historyRef.current = new CanvasHistory();
      resizingNodeIdsRef.current.clear();
      /** 新节点来自画布外同步（如 Agent 生成）时，按偏好把视口聚焦过去；MJ/批量生成及拆图衍生节点不自动聚焦。 */
      if (options?.revealNewNodes && autoFocusNewNodes) {
        const addedNodeIds = next.nodes
          .filter(
            (node) =>
              !previousNodeIds.has(node.id) &&
              !node.id.startsWith('image-result-') &&
              !node.data.derivedFromNodeId,
          )
          .map((node) => node.id);
        if (addedNodeIds.length > 0) {
          setRevealNodesRequest((previous) => ({
            nodeIds: addedNodeIds,
            requestId: (previous?.requestId ?? 0) + 1,
          }));
        }
      }
      setHydratedViewportMemoryKey(canvasViewportMemoryKey(authUser?.id, projectId));
      setSaveState(merged ? '有未保存更改' : '已同步外部更新');
      if (options?.backedUpLocal && !merged)
        setNotice({ kind: 'error', message: '本地更改与远端画布有冲突，已保留独立备份' });
    },
    [
      authUser?.id,
      autoFocusNewNodes,
      currentCanvasSnapshot,
      projectId,
      seedAssets,
      setEdges,
      setNodes,
      setNotice,
      writeDraftImmediately,
    ],
  );

  /** SSE 只传修订号；合并响应时再次检查草稿、保存锁和生命周期。 */
  const synchronizeRemoteCanvas = useCallback(
    async (expectedRevision?: number) => {
      if (!projectId || !isCanvasReady) return;
      const lifecycle = runPollingLifecycleRef.current;
      if (!lifecycle.active || projectIdRef.current !== projectId) return;
      if (expectedRevision !== undefined) {
        if (
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision <= canvasRevisionRef.current
        )
          return;
        expectedCanvasRevisionRef.current = Math.max(
          expectedCanvasRevisionRef.current,
          expectedRevision,
        );
        const positionSave = savingPositionEventRef.current;
        if (positionSave) {
          positionSave.latestRevision = Math.max(positionSave.latestRevision, expectedRevision);
          // 同修订可能是本页写入。等回执核对后再决定是否读取整图。
          if (expectedRevision === positionSave.targetRevision) return;
        }
      }
      // 后台只记住最高修订。草稿、未确认写入和冲突仍走原来的核对流程。
      if (
        document.visibilityState === 'hidden' &&
        !canvasDirtyRef.current &&
        !saveRequestRef.current &&
        !awaitingRemoteCanvasRef.current &&
        !pendingCanvasWritesRef.current.length
      )
        return;
      const requestId = ++canvasSyncRequestRef.current;
      const controller = new AbortController();
      canvasSyncReadRef.current?.abort();
      canvasSyncReadRef.current = controller;
      const authGeneration = getAuthSessionGeneration();
      try {
        const response = await apiFetch(
          `${API_BASE_URL}/v1/projects/${projectId}/canvas`,
          { cache: 'no-store', signal: controller.signal },
          {
            expectedAuthGeneration: authGeneration,
          },
        );
        if (controller.signal.aborted) return;
        const result = (await response.json()) as CanvasResponse;
        if (!response.ok || !result.canvas) throw new Error('外部画布更新读取失败');
        if (
          !lifecycle.active ||
          projectIdRef.current !== projectId ||
          requestId !== canvasSyncRequestRef.current ||
          getAuthSessionGeneration() !== authGeneration
        )
          return;
        markDeletedAssets(result.deletedAssetIds);
        const remote = result.canvas;
        if (remote.revision < expectedCanvasRevisionRef.current) {
          // 恢复可见时读取可能尚未追上已知修订。保留编辑并通过原冲突流程补读。
          if (!saveRequestRef.current && !remoteCanvasLoadRef.current) {
            awaitingRemoteCanvasRef.current = true;
            queueLatestCanvas();
          }
          return;
        }
        if (remote.revision <= canvasRevisionRef.current) return;
        // 本页保存的 SSE 可能比 PATCH 回执更早到达；匹配目标修订或冻结提交就只等回执，避免误报正在同步。
        if (
          saveRequestRef.current &&
          (remote.revision === savingTargetRevisionRef.current ||
            (savingSnapshotRef.current && remoteCanvasMatches(remote, savingSnapshotRef.current)))
        )
          return;
        if (remoteCanvasLoadRef.current) return;
        const matchedWrite =
          !saveRequestRef.current &&
          !awaitingRemoteCanvasRef.current &&
          findPendingCanvasWrite(remote, canvasRevisionRef.current, pendingCanvasWritesRef.current);
        if (matchedWrite) {
          const confirmed = alignConfirmedCanvasNodes(remote, matchedWrite.nodeOrder);
          const dirty = !remoteCanvasMatches(confirmed, currentCanvasSnapshot(), {
            preserveNodeOrder: true,
          });
          acknowledgeCanvasSave(confirmed, dirty);
          setSaveState(dirty ? '有未保存更改' : '已保存到项目');
          return;
        }
        const editor =
          document.activeElement instanceof HTMLElement &&
          !document.activeElement.closest('.canvas-assistant-panel') &&
          Boolean(
            document.activeElement.closest(
              'input, textarea, [contenteditable="true"], .node-quick-editor, .artifact-preview-text-editor, .flow-node-label-input',
            ),
          );
        if (
          saveRequestRef.current ||
          canvasDirtyRef.current ||
          awaitingRemoteCanvasRef.current ||
          interactingGroupIdRef.current !== undefined ||
          nodesRef.current.some((node) => node.dragging || node.resizing) ||
          editor ||
          nodeContentLocksRef.current.size > 0
        ) {
          presentCanvasConflict(remote);
          return;
        }
        if (canvasConflictRef.current) return;
        applyRemoteCanvas(remote, { revealNewNodes: true });
      } catch (error) {
        if (
          !lifecycle.active ||
          projectIdRef.current !== projectId ||
          requestId !== canvasSyncRequestRef.current ||
          getAuthSessionGeneration() !== authGeneration
        )
          return;
        if (
          isBrowserNetworkError(error) &&
          !awaitingRemoteCanvasRef.current &&
          expectedCanvasRevisionRef.current <= canvasRevisionRef.current
        ) {
          if (canvasDirtyRef.current && !saveRequestRef.current) {
            setSaveState(
              unconfirmedCanvasWritesRef.current.some((write) =>
                pendingCanvasWritesRef.current.includes(write),
              )
                ? CANVAS_SAVE_NETWORK_ERROR
                : '网络连接中断，有未保存更改',
            );
          }
          return;
        }
        awaitingRemoteCanvasRef.current = true;
        setSaveState('最新画布同步失败，本地内容已保留，正在自动重试');
        queueLatestCanvas(2000);
      } finally {
        if (canvasSyncReadRef.current === controller) canvasSyncReadRef.current = null;
      }
    },
    [
      acknowledgeCanvasSave,
      applyRemoteCanvas,
      currentCanvasSnapshot,
      isCanvasReady,
      markDeletedAssets,
      presentCanvasConflict,
      projectId,
      queueLatestCanvas,
    ],
  );

  const loadProjectCanvas = useCallback(
    async (requestedProjectId?: string, project?: ProjectSummary) => {
      setHydratedViewportMemoryKey(undefined);
      setIsCanvasReady(false);
      setRestoredRunsProjectId(null);
      setIsProjectLoading(true);
      clearTimeout(latestCanvasRetryRef.current);
      remoteCanvasLoadRef.current = null;
      ++canvasSyncRequestRef.current;
      expectedCanvasRevisionRef.current = 0;
      confirmedCanvasRef.current = null;
      positionsProjectRef.current = null;
      layoutProjectRef.current = null;
      interactingGroupIdRef.current = undefined;
      groupDragNodeIdsRef.current = new Set();
      hasLoadedCanvasRef.current = false;
      multipartProjectRef.current = null;
      pendingCanvasWritesRef.current = [];
      unconfirmedCanvasWritesRef.current = [];
      canvasConflictRef.current = null;
      awaitingRemoteCanvasRef.current = false;
      setUnreadableCanvasDraft(false);
      const authGeneration = getAuthSessionGeneration();
      const lifecycle = runPollingLifecycleRef.current;
      const isCurrent = () => lifecycle.active && getAuthSessionGeneration() === authGeneration;
      try {
        let currentProjectId = requestedProjectId ?? readLastProjectId();
        let currentProject = project;
        if (currentProjectId && !currentProject) {
          const existing = await apiFetch(`${API_BASE_URL}/v1/projects/${currentProjectId}`, {
            signal: lifecycle.readSignal,
          });
          if (!isCurrent()) return;
          if (!existing.ok) {
            if (requestedProjectId) throw new Error('目标项目不存在');
            currentProjectId = null;
          } else {
            currentProject = ((await existing.json()) as { project: ProjectSummary }).project;
          }
        }
        if (!currentProjectId) {
          const created = await apiFetch(`${API_BASE_URL}/v1/projects`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: '未命名项目' }),
          });
          if (!created.ok) throw new Error('项目创建失败');
          const result = (await created.json()) as { project: ProjectSummary };
          currentProjectId = result.project.id;
          currentProject = result.project;
          rememberProject(currentProjectId);
        }

        if (!isCurrent()) return;
        const draftKey = canvasDraftKey(currentProjectId, authUser?.id);
        const departing = departingSaves.get(`${authGeneration}:${draftKey}`);
        if (departing) {
          await departing.wait;
          if (!isCurrent()) return;
          if (!departing.settled) returningSaveRef.current = departing;
        }
        const response = await apiFetch(`${API_BASE_URL}/v1/projects/${currentProjectId}/canvas`, {
          cache: 'no-store',
          signal: lifecycle.readSignal,
        });
        if (!isCurrent()) return;
        if (!response.ok) throw new Error('画布加载失败');
        const result = (await response.json()) as CanvasResponse;
        if (!result.canvas) throw new Error('画布加载失败');
        if (!isCurrent()) return;
        const limit = Number(response.headers.get('x-canvas-body-limit-bytes'));
        canvasBodyLimitRef.current =
          Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_CANVAS_BODY_LIMIT_BYTES;
        if (result.imageUploadMode === 'project-multipart')
          multipartProjectRef.current = currentProjectId;
        markDeletedAssets(result.deletedAssetIds);
        expectedCanvasRevisionRef.current = result.canvas.revision;
        let confirmed = result.canvas;
        let localDraft: LocalCanvasDraft | undefined;
        let recoveredDraft = false;
        try {
          const stored = await readCanvasDraft(draftKey);
          if (!isCurrent()) return;
          if (stored !== null) {
            const candidate = readLocalCanvasDraft(stored);
            // 本机落盘可能早于自动保存。复用离开时冻结的提交，绝不把未提交的草稿当作已发送。
            const submitted = departing?.write;
            const pending = candidate.pendingWrites ?? [];
            const last = pending.at(-1);
            const sameSubmission =
              submitted &&
              last &&
              remoteCanvasMatches(last, fromCanvasDocument(submitted), { preserveNodeOrder: true });
            const writes =
              submitted?.revision === candidate.revision && !sameSubmission
                ? [...pending.slice(-7), submitted]
                : pending;
            const matchedWrite = findPendingCanvasWrite(confirmed, candidate.revision, writes);
            confirmed = alignConfirmedCanvasNodes(confirmed, matchedWrite?.nodeOrder);
            if (
              !remoteCanvasMatches(confirmed, fromCanvasDocument(candidate), {
                preserveNodeOrder: Boolean(matchedWrite),
              })
            ) {
              localDraft = candidate;
              recoveredDraft = candidate.revision === confirmed.revision || Boolean(matchedWrite);
              if (candidate.revision === confirmed.revision) {
                pendingCanvasWritesRef.current = writes;
                // 不在旧请求尚未确认时自动重发同一份草稿。手动保存和后续编辑仍可提交。
                if (returningSaveRef.current && submitted?.revision === candidate.revision)
                  unconfirmedCanvasWritesRef.current = writes.slice(-1);
              }
            }
          }
        } catch {
          setUnreadableCanvasDraft(true);
          setNotice({
            kind: 'error',
            message: '本地草稿无法读取；已保留原始记录，请勿清理浏览器数据',
          });
        }
        if (localDraft && !recoveredDraft) {
          try {
            await backupCanvasDraft(draftKey, JSON.stringify(localDraft));
            if (!isCurrent()) return;
            await writeCanvasDraft(draftKey, JSON.stringify(result.canvas));
            localDraft = undefined;
          } catch {
            // 备份未落盘前继续保留本地内容，自动同步入口会重试。
          }
        }
        if (!isCurrent()) return;
        setProjectId(currentProjectId);
        setProjectName(currentProject?.name ?? '未命名项目');
        if (currentProject) {
          setProjects((current) =>
            current.some((item) => item.id === currentProject!.id)
              ? current.map((item) => (item.id === currentProject!.id ? currentProject! : item))
              : [currentProject!, ...current],
          );
        }
        rememberProject(currentProjectId);
        const loaded =
          recoveredDraft && localDraft
            ? { ...localDraft, revision: confirmed.revision }
            : (localDraft ?? confirmed);
        canvasRevisionRef.current = loaded.revision;
        setCanvasRevision(loaded.revision);
        const flowCanvas = fromCanvasDocument(loaded);
        let initialNodes = flowCanvas.nodes;
        if (initialNodes.length === 0 && !localDraft) {
          const defaultImageNode = createGenerateNodeRef.current('image', { x: 160, y: 120 });
          initialNodes = [{ ...defaultImageNode, selected: false }];
        }
        nodesRef.current = initialNodes;
        edgesRef.current = flowCanvas.edges;
        groupsRef.current = flowCanvas.groups;
        seedAssets(canvasAssetSeeds(initialNodes));
        setNodes(initialNodes);
        setEdges(flowCanvas.edges);
        setGroups(flowCanvas.groups);
        setSelectedGroupId(null);
        setSelectedNodeId(null);
        setAutoExpandNodeRequest(null);
        if (
          !onboardingCheckedRef.current &&
          import.meta.env.MODE !== 'test' &&
          !hasCompletedCanvasOnboarding()
        ) {
          onboardingCheckedRef.current = true;
          setOnboardingTourOpen(true);
        }
        runRecordsRef.current = {};
        nodeHistoricalAssetIdsRef.current.clear();
        setRunRecords({});
        promptRequestRef.current += 1;
        setPromptDialog(undefined);
        refreshedResultAssetKeysRef.current.clear();
        historyRef.current = new CanvasHistory();
        resizingNodeIdsRef.current.clear();
        confirmedCanvasRef.current = confirmed;
        if (response.headers.get('x-canvas-positions') === '1')
          positionsProjectRef.current = currentProjectId;
        if (response.headers.get('x-canvas-layout') === '1')
          layoutProjectRef.current = currentProjectId;
        hasLoadedCanvasRef.current = true;
        canvasDirtyRef.current = Boolean(localDraft);
        setHydratedViewportMemoryKey(canvasViewportMemoryKey(authUser?.id, currentProjectId));
        if (recoveredDraft) {
          setSaveState(
            unconfirmedCanvasWritesRef.current.length
              ? '已恢复本地草稿，先前的保存尚未确认'
              : '已恢复本地草稿',
          );
        } else if (localDraft) {
          presentCanvasConflict(result.canvas);
          setSaveState('最新画布同步失败，本地内容已保留，正在自动重试');
          queueLatestCanvas(2000);
        } else setSaveState(result.canvas.revision > 0 ? '已从项目恢复' : '项目已连接');
      } catch (error) {
        if (!isCurrent()) return;
        if (requestedProjectId && requestedProjectId !== initialProject.id) {
          setNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : '目标项目加载失败',
          });
          throw error;
        }
        try {
          const fallbackProjectId = requestedProjectId ?? readLastProjectId();
          if (fallbackProjectId) setProjectId(fallbackProjectId);
          const stored = fallbackProjectId
            ? await readCanvasDraft(canvasDraftKey(fallbackProjectId, authUser?.id))
            : null;
          if (!isCurrent()) return;
          if (stored !== null) {
            const parsed = readLocalCanvasDraft(stored);
            pendingCanvasWritesRef.current = parsed.pendingWrites ?? [];
            canvasRevisionRef.current = parsed.revision ?? 0;
            setCanvasRevision(parsed.revision ?? 0);
            const flowCanvas = fromCanvasDocument(parsed);
            nodesRef.current = flowCanvas.nodes;
            edgesRef.current = flowCanvas.edges;
            groupsRef.current = flowCanvas.groups;
            if (fallbackProjectId === initialProject.id)
              seedAssets(canvasAssetSeeds(flowCanvas.nodes));
            setNodes(flowCanvas.nodes);
            setEdges(flowCanvas.edges);
            setGroups(flowCanvas.groups);
            historyRef.current = new CanvasHistory();
            resizingNodeIdsRef.current.clear();
            hasLoadedCanvasRef.current = true;
            canvasDirtyRef.current = true;
            setHydratedViewportMemoryKey(canvasViewportMemoryKey(authUser?.id, fallbackProjectId));
          }
        } catch {
          setUnreadableCanvasDraft(true);
          setNotice({
            kind: 'error',
            message: '本地草稿无法读取；已保留原始记录，请勿清理浏览器数据',
          });
        }
        if (!isCurrent()) return;
        awaitingRemoteCanvasRef.current = true;
        setSaveState('最新画布同步失败，本地内容已保留，正在自动重试');
        queueLatestCanvas(2000);
      } finally {
        if (isCurrent()) {
          setIsCanvasReady(true);
          setIsProjectLoading(false);
        }
      }
    },
    [
      authUser?.id,
      initialProject.id,
      markDeletedAssets,
      presentCanvasConflict,
      queueLatestCanvas,
      seedAssets,
      setEdges,
      setNodes,
    ],
  );

  useEffect(() => {
    if (initializedRef.current) return;
    // StrictMode 首次清理后会重新挂载。只让仍有效的挂载消费首载标记。
    const lifecycle = runPollingLifecycleRef.current;
    queueMicrotask(() => {
      if (!lifecycle.active || initializedRef.current) return;
      initializedRef.current = true;
      void loadProjectCanvas(initialProject.id, initialProject);
      void refreshProjects();
    });
  }, [initialProject, loadProjectCanvas, refreshProjects]);

  const saveCanvas = useCallback(
    async (automatic = false) => {
      if (!projectId) return;
      const lifecycle = runPollingLifecycleRef.current;
      const authGeneration = getAuthSessionGeneration();
      const isCurrent = () =>
        lifecycle.active &&
        projectIdRef.current === projectId &&
        getAuthSessionGeneration() === authGeneration;
      // 多个等待者唤醒后必须重新检查锁，否则它们会同时 PATCH 同一修订。
      while (saveRequestRef.current || remoteCanvasLoadRef.current) {
        if (awaitingRemoteCanvasRef.current) {
          if (!automatic) throw new Error(CANVAS_SYNC_SAVE_ERROR);
          return;
        }
        await (saveRequestRef.current ?? remoteCanvasLoadRef.current);
      }
      if (!isCurrent()) return;
      if (awaitingRemoteCanvasRef.current) {
        if (!automatic && !nodesRef.current.some((node) => node.dragging || node.resizing)) {
          const pendingLoad = remoteCanvasLoadRef.current as Promise<void> | null;
          if (pendingLoad) {
            await pendingLoad.catch(() => undefined);
          } else {
            await latestCanvasLoaderRef.current?.().catch(() => undefined);
          }
        }
        if (awaitingRemoteCanvasRef.current) {
          queueLatestCanvas();
          if (!automatic) throw new Error(CANVAS_SYNC_SAVE_ERROR);
          return;
        }
      }
      if (!isCurrent() || !canvasDirtyRef.current) return;
      // 等待上一次保存期间可能开始另一轮组编辑，避免在松手前提交中间位置。
      if (automatic && interactingGroupIdRef.current !== undefined) return;
      const current = currentCanvasSnapshot();
      // 只抑制同一份断网后未获回执的文档；新编辑仍按原修订校验保存。
      if (
        automatic &&
        unconfirmedCanvasWritesRef.current.some(
          (write) =>
            pendingCanvasWritesRef.current.includes(write) &&
            remoteCanvasMatches(write, current, { preserveNodeOrder: true }),
        )
      )
        return;
      let unresolvedSaveConflict = false;
      const request = (async () => {
        const snapshot = persistenceRef.current.capture(current);
        const revision = canvasRevisionRef.current;
        const positions = positionsProjectRef.current === projectId;
        const layout = layoutProjectRef.current === projectId;
        let positionPatch =
          positions || layout
            ? planCanvasPositionPatch(confirmedCanvasRef.current, snapshot.source, revision, {
                positions,
                layout,
              })
            : undefined;
        savingSnapshotRef.current = snapshot.source;
        savingTargetRevisionRef.current = revision + 1;
        if (positionPatch)
          savingPositionEventRef.current = { targetRevision: revision + 1, latestRevision: 0 };
        setSaveState('保存中');
        const previousWrites = pendingCanvasWritesRef.current;
        const lastWrite = previousWrites[previousWrites.length - 1];
        const isDuplicateOfLast =
          lastWrite !== undefined &&
          lastWrite.revision === revision &&
          remoteCanvasMatches(lastWrite, current, { preserveNodeOrder: true });
        let write = positionPatch
          ? { ...positionPatch.document, revision }
          : snapshot.document(revision);
        const rememberWrite = () => {
          // 最多保留 8 份不同的未确认提交，避免弱网时丢掉已落盘的早期提交记录。
          pendingCanvasWritesRef.current = isDuplicateOfLast
            ? previousWrites
            : [...previousWrites.slice(-7), write];
        };
        rememberWrite();
        const canvasPath = `/v1/projects/${encodeURIComponent(projectId)}/canvas`;
        const canvasUrl = `${API_BASE_URL}${canvasPath}`;
        const sendSave = async (url: string, body: string, allowCompression: boolean) => {
          let requestBody: BodyInit = body;
          const headers: Record<string, string> = { 'content-type': 'application/json' };
          if (
            allowCompression &&
            body.length >= 16_384 &&
            typeof CompressionStream === 'function'
          ) {
            try {
              const sourceBytes = new TextEncoder().encode(body);
              const gzip = new CompressionStream('gzip');
              const writer = gzip.writable.getWriter();
              const [compressed] = await Promise.all([
                new Response(gzip.readable).arrayBuffer(),
                writer.write(sourceBytes).then(() => writer.close()),
              ]);
              if (compressed.byteLength < sourceBytes.byteLength) {
                requestBody = compressed;
                headers['content-encoding'] = 'gzip';
              }
            } catch {
              // 压缩失败时使用原始 JSON。
            }
          }
          if (!isCurrent()) return;
          const response = await apiFetch(
            url,
            { method: 'PATCH', headers, body: requestBody },
            { expectedAuthGeneration: authGeneration },
          );
          if (!isCurrent()) {
            // 请求已提交。离开后无需再下载、解析可能有数 MB 的完整回执。
            void response.body?.cancel().catch(() => undefined);
            return;
          }
          const result = (await response.json().catch((error: unknown) => {
            if (isBrowserNetworkError(error)) throw error;
            return {};
          })) as (CanvasResponse & { error?: string; revision?: number }) | null;
          return { response, result: result ?? {} };
        };
        const recordUnconfirmed = () => {
          unconfirmedCanvasWritesRef.current = [
            ...unconfirmedCanvasWritesRef.current.filter((pending) =>
              pendingCanvasWritesRef.current.includes(pending),
            ),
            isDuplicateOfLast ? lastWrite : write,
          ];
          checkpointCanvasDraft();
          setSaveState(CANVAS_SAVE_NETWORK_ERROR);
          if (positionPatch) {
            awaitingRemoteCanvasRef.current = true;
            queueLatestCanvas();
          }
        };
        let saved: Awaited<ReturnType<typeof sendSave>>;
        try {
          if (positionPatch) {
            const endpoint = positionPatch.payload.groupPositions ? 'layout' : 'positions';
            const patchPath = `${canvasPath}/${endpoint}`;
            const patchUrl = `${API_BASE_URL}${patchPath}`;
            saved = await sendSave(patchUrl, JSON.stringify(positionPatch.payload), false);
            if (!isCurrent() || !saved) return;
            if (
              isCanvasPositionPatchUnsupported(
                saved.response.status,
                saved.result,
                [new URL(patchUrl, window.location.href).pathname, patchPath],
                endpoint,
              )
            ) {
              if (endpoint === 'layout') layoutProjectRef.current = null;
              else positionsProjectRef.current = null;
              positionPatch = undefined;
              write = snapshot.document(revision);
              rememberWrite();
              saved = await sendSave(canvasUrl, snapshot.serialize(revision), true);
            }
          } else saved = await sendSave(canvasUrl, snapshot.serialize(revision), true);
        } catch (error) {
          if (!isBrowserNetworkError(error)) throw error;
          if (!isCurrent()) throw error;
          recordUnconfirmed();
          if (!automatic) throw new Error(CANVAS_SAVE_NETWORK_ERROR);
          return;
        }
        if (!isCurrent() || !saved) return;
        const { response, result } = saved;
        if (response.status === 400) markDeletedAssets(result.deletedAssetIds);
        if (response.status === 409) {
          unresolvedSaveConflict = true;
          pendingCanvasWritesRef.current = previousWrites;
          awaitingRemoteCanvasRef.current = true;
          expectedCanvasRevisionRef.current = Math.max(
            expectedCanvasRevisionRef.current,
            result.revision ?? 0,
          );
          setSaveState('正在同步最新画布');
          // 新修订不是覆盖许可。只有远端已经等于冻结提交时，才将本次保存视为完成。
          try {
            const latestResponse = await apiFetch(
              canvasUrl,
              { cache: 'no-store', signal: lifecycle.readSignal },
              { expectedAuthGeneration: authGeneration },
            );
            const latestResult = (await latestResponse.json().catch(() => ({}))) as CanvasResponse;
            if (!isCurrent()) return;
            if (!latestResponse.ok || !latestResult.canvas) throw new Error('远端画布读取失败');
            markDeletedAssets(latestResult.deletedAssetIds);
            if (
              latestResult.canvas.revision <
              Math.max(
                canvasRevisionRef.current,
                expectedCanvasRevisionRef.current,
                canvasConflictRef.current?.revision ?? 0,
              )
            ) {
              queueLatestCanvas();
              return;
            }
            const current = currentCanvasSnapshot();
            const submitted = remoteCanvasMatches(latestResult.canvas, snapshot.source);
            const matchedWrite = findPendingCanvasWrite(
              latestResult.canvas,
              write.revision,
              previousWrites,
              submitted ? snapshot.source : undefined,
            );
            if (!matchedWrite) {
              presentCanvasConflict(latestResult.canvas);
              return;
            }
            const confirmed = alignConfirmedCanvasNodes(
              latestResult.canvas,
              matchedWrite.nodeOrder,
            );
            acknowledgeCanvasSave(
              confirmed,
              !remoteCanvasMatches(confirmed, current, { preserveNodeOrder: true }),
            );
            unresolvedSaveConflict = !submitted;
            canvasConflictRef.current = null;
            awaitingRemoteCanvasRef.current = false;
            setSaveState(canvasDirtyRef.current ? '有未保存更改' : '已保存到项目');
          } catch {
            if (!isCurrent()) return;
            setSaveState('最新画布同步失败，本地内容已保留，正在自动重试');
            queueLatestCanvas(2000);
          }
          return;
        }
        if (
          positionPatch &&
          (response.status >= 500 ||
            (response.ok && !confirmsCanvasPositionPatch(result, positionPatch)))
        ) {
          recordUnconfirmed();
          if (!automatic) throw new Error(CANVAS_SAVE_NETWORK_ERROR);
          return;
        }
        const confirmed = positionPatch?.document ?? result.canvas;
        if (!response.ok || !confirmed) throw new Error(result.error ?? '画布保存失败');
        acknowledgeCanvasSave(confirmed, !snapshot.matches(currentCanvasSnapshot()));
        if (awaitingRemoteCanvasRef.current) {
          queueLatestCanvas();
          return;
        }
        setSaveState(canvasDirtyRef.current ? '有未保存更改' : '已保存到项目');
      })();
      saveRequestRef.current = request;
      try {
        await request;
      } finally {
        if (saveRequestRef.current === request) {
          const positionSave = savingPositionEventRef.current;
          saveRequestRef.current = null;
          savingSnapshotRef.current = null;
          savingTargetRevisionRef.current = null;
          savingPositionEventRef.current = null;
          if (
            isCurrent() &&
            positionSave &&
            positionSave.latestRevision > canvasRevisionRef.current &&
            !awaitingRemoteCanvasRef.current
          ) {
            awaitingRemoteCanvasRef.current = true;
            setSaveState('正在同步最新画布');
            queueLatestCanvas();
          }
        }
      }
      if (!automatic && (unresolvedSaveConflict || awaitingRemoteCanvasRef.current))
        throw new Error(CANVAS_SYNC_SAVE_ERROR);
    },
    [
      acknowledgeCanvasSave,
      checkpointCanvasDraft,
      projectId,
      currentCanvasSnapshot,
      markDeletedAssets,
      presentCanvasConflict,
      queueLatestCanvas,
    ],
  );

  /** 切换远端前保存独立恢复副本；备份失败时不替换页面中的任何内容。 */
  const loadRemoteAfterBackup = useCallback(async () => {
    if (!projectId) return;
    if (remoteCanvasLoadRef.current) return remoteCanvasLoadRef.current;
    const lifecycle = runPollingLifecycleRef.current;
    const authGeneration = getAuthSessionGeneration();
    const isCurrent = () =>
      lifecycle.active &&
      projectIdRef.current === projectId &&
      getAuthSessionGeneration() === authGeneration;
    const request = Promise.resolve().then(async () => {
      try {
        clearTimeout(latestCanvasRetryRef.current);
        ++canvasSyncRequestRef.current;
        await saveRequestRef.current?.catch(() => undefined);
        if (!isCurrent()) return;
        const isEditing = () =>
          nodeContentLocksRef.current.size > 0 ||
          interactingGroupIdRef.current !== undefined ||
          nodesRef.current.some((node) => node.dragging || node.resizing) ||
          (document.activeElement instanceof HTMLElement &&
            Boolean(
              document.activeElement.closest(
                'input, textarea, [contenteditable="true"], .node-quick-editor, .artifact-preview-text-editor, .flow-node-label-input',
              ),
            ));
        if (isEditing()) {
          setSaveState('等待编辑结束后同步最新画布');
          queueLatestCanvas();
          return;
        }
        const response = await apiFetch(
          `${API_BASE_URL}/v1/projects/${projectId}/canvas`,
          {
            cache: 'no-store',
            signal: lifecycle.readSignal,
          },
          { expectedAuthGeneration: authGeneration },
        );
        if (!isCurrent()) return;
        const result = (await response.json()) as CanvasResponse;
        if (!response.ok || !result.canvas) throw new Error('远端画布读取失败，仍保留本地草稿');
        if (!isCurrent()) return;
        markDeletedAssets(result.deletedAssetIds);
        if (isEditing()) {
          setSaveState('等待编辑结束后同步最新画布');
          queueLatestCanvas();
          return;
        }
        const remote = result.canvas;
        if (
          remote.revision <
          Math.max(
            canvasRevisionRef.current,
            expectedCanvasRevisionRef.current,
            canvasConflictRef.current?.revision ?? 0,
          )
        )
          throw new Error('最新修订尚未可用');
        const snapshot = currentCanvasSnapshot();
        const revision = canvasRevisionRef.current;
        const matchedWrite = findPendingCanvasWrite(
          remote,
          revision,
          pendingCanvasWritesRef.current,
        );
        if ((hasLoadedCanvasRef.current && remote.revision === revision) || matchedWrite) {
          const confirmed = alignConfirmedCanvasNodes(remote, matchedWrite?.nodeOrder);
          const dirty =
            canvasDirtyRef.current &&
            !remoteCanvasMatches(confirmed, snapshot, {
              preserveNodeOrder: Boolean(matchedWrite),
            });
          canvasConflictRef.current = null;
          awaitingRemoteCanvasRef.current = false;
          acknowledgeCanvasSave(confirmed, dirty);
          setSaveState(dirty ? '有未保存更改' : '已保存到项目');
          // 修订未变时仍需重新触发原有的 400ms 自动保存。
          if (dirty && remote.revision === revision) setAutosaveResumeCount((count) => count + 1);
          return;
        }
        if (
          (canvasDirtyRef.current || canvasConflictRef.current) &&
          !remoteCanvasMatches(remote, snapshot)
        ) {
          await backupCanvasDraft(
            canvasDraftKey(projectId, authUser?.id),
            serializeCanvasDraft(snapshot, revision),
          );
          if (!isCurrent()) return;
          // 事务提交期间可能又编辑了画布或收到了更高修订；不能用旧备份覆盖新内容。
          if (
            isEditing() ||
            revision !== canvasRevisionRef.current ||
            !sameCanvasContent(snapshot, currentCanvasSnapshot()) ||
            remote.revision < expectedCanvasRevisionRef.current
          ) {
            queueLatestCanvas();
            return;
          }
          const base = confirmedCanvasRef.current;
          const dirty = canvasDirtyRef.current;
          const merged =
            dirty && base?.revision === revision
              ? mergeIndependentCanvasEdits(base, snapshot, remote)
              : undefined;
          ++canvasSyncRequestRef.current;
          applyRemoteCanvas(remote, { merged, backedUpLocal: dirty });
          return;
        }
        ++canvasSyncRequestRef.current;
        applyRemoteCanvas(remote);
      } catch (error) {
        if (!isCurrent()) return;
        awaitingRemoteCanvasRef.current = true;
        setSaveState('最新画布同步失败，本地内容已保留，正在自动重试');
        queueLatestCanvas(2000);
      }
    });
    remoteCanvasLoadRef.current = request;
    try {
      await request;
    } finally {
      if (remoteCanvasLoadRef.current === request) remoteCanvasLoadRef.current = null;
    }
  }, [
    acknowledgeCanvasSave,
    applyRemoteCanvas,
    authUser?.id,
    currentCanvasSnapshot,
    markDeletedAssets,
    serializeCanvasDraft,
    projectId,
    queueLatestCanvas,
  ]);
  latestCanvasLoaderRef.current = loadRemoteAfterBackup;

  useEffect(() => {
    // 初次连接项目会替换生命周期并清理旧计时器，须在项目就绪后恢复失败重试。
    if (isCanvasReady && projectId && awaitingRemoteCanvasRef.current) queueLatestCanvas(2000);
  }, [isCanvasReady, projectId, queueLatestCanvas]);

  const canLeaveCanvas = useCallback(() => {
    if (nodeContentLocksRef.current.size === 0) return true;
    setNotice({ kind: 'error', message: '节点内容正在保存，请完成后再离开画布' });
    return false;
  }, [setNotice]);

  const showLeaveCanvasError = (error: unknown) => {
    setNotice({
      kind: 'error',
      message: error instanceof Error ? error.message : '保存失败，暂未离开画布',
    });
  };

  /**
   * 离开画布前先保存当前编辑。
   * 同页导航在保存成功后跳转，失败则停留并保留草稿。
   * 账户菜单新标签在用户手势内打开空白页，保存成功后再跳转，失败则关闭并留在原画布。
   */
  const handlePageNavigation = (href: string, event: MouseEvent<HTMLAnchorElement>) => {
    const target = event.currentTarget.target || undefined;
    const opensNewTab = target === '_blank';
    if (!shouldInterceptAppLink(event, href, opensNewTab ? undefined : target, undefined)) {
      return;
    }
    event.preventDefault();
    if (!canLeaveCanvas()) return;
    if (opensNewTab) {
      const next = appPaths.withProject(href, projectId);
      const popup = window.open('about:blank', '_blank');
      if (popup) popup.opener = null;
      void saveCanvas()
        .then(() => {
          if (popup && !popup.closed) {
            popup.location.replace(next);
            return;
          }
          onNavigate(next);
        })
        .catch((error: unknown) => {
          popup?.close();
          showLeaveCanvasError(error);
        });
      return;
    }
    void saveCanvas()
      .then(() => onNavigate(appPaths.withProject(href, projectId)))
      .catch(showLeaveCanvasError);
  };

  const handleTopUp = async (
    event: MouseEvent<HTMLButtonElement>,
    closeAccountMenu: () => void,
  ) => {
    if (accountActions?.onOpenWallet) {
      if (!projectId || openingWalletRef.current || event.detail > 1 || !canLeaveCanvas()) return;
      const scope = {
        lifecycle: runPollingLifecycleRef.current,
        authGeneration: getAuthSessionGeneration(),
        projectId,
      };
      openingWalletRef.current = true;
      setOpeningWallet(true);
      try {
        await saveCanvas();
        const openWallet = accountActionsRef.current?.onOpenWallet;
        if (!openWallet || !isOperationCurrent(scope) || !canLeaveCanvas()) return;
        if (canvasDirtyRef.current || awaitingRemoteCanvasRef.current)
          throw new Error('画布尚未保存到项目，请保存后再充值');
        closeAccountMenu();
        setShowMobileMenu(false);
        openWallet();
      } catch (error) {
        if (isOperationCurrent(scope)) showLeaveCanvasError(error);
      } finally {
        openingWalletRef.current = false;
        setOpeningWallet(false);
      }
      return;
    }

    if (accountActions?.topUpUrl) {
      closeAccountMenu();
      setShowMobileMenu(false);
      window.open(accountActions.topUpUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const exportProject = useCallback(
    async (kind: ProjectExportKind) => {
      if (!projectId) {
        setNotice({ kind: 'error', message: '项目尚未加载，暂时无法导出' });
        return;
      }
      setIsExporting(true);
      setShowExportMenu(false);
      try {
        // Flush the latest canvas revision before asking the API for a snapshot.
        await saveCanvas();
        const download = await fetchProjectExport(API_BASE_URL, projectId, kind, apiFetch);
        downloadProjectExport(download);
        setNotice({
          kind: 'success',
          message: kind === 'workflow' ? '工作流已导出' : '结果包已导出',
        });
      } catch (error) {
        setNotice({ kind: 'error', message: error instanceof Error ? error.message : '导出失败' });
      } finally {
        setIsExporting(false);
      }
    },
    [projectId, saveCanvas],
  );

  const confirmLeavingUploads = useCallback(() => {
    return modal.confirm({
      title: '还有文件正在上传',
      content: '离开当前项目会中止尚未完成的上传，已上传的文件会保留。',
      okText: '中止上传并离开',
      cancelText: '留下继续上传',
      focusable: { autoFocusButton: 'cancel' },
      okButtonProps: { danger: true },
      mask: { closable: false },
    });
  }, [modal]);

  // 只让本次导航过期，不取消在途写入，也不让迟到的成功回执触发跳转。
  const saveBeforeProjectChange = useCallback(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        saveCanvas(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('保存尚未确认，已留在当前项目。请在保存成功后重试')),
            PROJECT_SWITCH_SAVE_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }, [saveCanvas]);

  const switchProject = useCallback(
    async (project: ProjectSummary) => {
      const intent = ++projectNavigationRef.current;
      if (project.id === projectId || isProjectLoading) {
        setShowProjects(false);
        return;
      }
      if (!canLeaveCanvas()) return;
      const lifecycle = runPollingLifecycleRef.current;
      const isCurrent = () => lifecycle.active && intent === projectNavigationRef.current;
      try {
        await saveBeforeProjectChange();
        if (!isCurrent() || !canLeaveCanvas()) return;
        if (canvasAssetUploadsRef.current.size) {
          setShowProjects(false);
          if (!(await confirmLeavingUploads()) || !isCurrent()) return;
          // 确认期间文件可能已传完并添加了素材节点，需先保存到原项目。
          await saveBeforeProjectChange();
          if (!isCurrent() || !canLeaveCanvas()) return;
        }
        if (canvasDirtyRef.current) throw new Error('保存期间画布有新更改，请稍后再切换项目');
        setShowProjects(false);
        onNavigate(appPaths.project(project.id));
      } catch (error) {
        if (!isCurrent()) return;
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '项目切换失败',
        });
      }
    },
    [
      canLeaveCanvas,
      confirmLeavingUploads,
      isProjectLoading,
      onNavigate,
      projectId,
      saveBeforeProjectChange,
      setNotice,
    ],
  );

  const createProject = useCallback(async () => {
    if (isProjectLoading) return;
    const name = projectCreateName.trim();
    if (!name) {
      setProjectCreateError('请输入项目名称');
      return;
    }
    setProjectCreateError('');
    if (!canLeaveCanvas()) return;
    ++projectNavigationRef.current;
    const lifecycle = runPollingLifecycleRef.current;
    setIsProjectLoading(true);
    try {
      if (canvasAssetUploadsRef.current.size && !(await confirmLeavingUploads())) return;
      if (!lifecycle.active || !canLeaveCanvas()) return;
      await saveBeforeProjectChange();
      if (!lifecycle.active || !canLeaveCanvas()) return;
      if (canvasDirtyRef.current) throw new Error('保存期间画布有新更改，请稍后再新建项目');
      const response = await apiFetch(`${API_BASE_URL}/v1/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        project?: ProjectSummary;
        error?: string;
      };
      if (!response.ok || !result.project) throw new Error(result.error ?? '项目创建失败');
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
      if (!lifecycle.active) return;
      setProjects((current) => [result.project!, ...current]);
      setShowProjectCreate(false);
      if (!canLeaveCanvas()) return;
      if (canvasDirtyRef.current) {
        setNotice({
          kind: 'error',
          message: '新项目已创建。请先保存当前更改，再从项目集合打开新项目',
        });
        return;
      }
      onNavigate(appPaths.project(result.project.id));
    } catch (error) {
      if (!lifecycle.active) return;
      setNotice({
        kind: 'error',
        message: error instanceof Error ? error.message : '项目创建失败',
      });
    } finally {
      setIsProjectLoading(false);
    }
  }, [
    canLeaveCanvas,
    confirmLeavingUploads,
    isProjectLoading,
    onNavigate,
    projectCreateName,
    queryClient,
    saveBeforeProjectChange,
    setNotice,
  ]);

  useEffect(() => {
    if (!isCanvasReady || !projectId || !canvasDirtyRef.current || awaitingRemoteCanvasRef.current)
      return;
    // 连续交互只保留本地草稿；松手后沿用 400ms 防抖，显式保存入口不受此门控影响。
    if (
      interactingGroupIdRef.current !== undefined ||
      nodes.some((node) => node.dragging || node.resizing)
    )
      return;
    const timer = window.setTimeout(async () => {
      try {
        await saveCanvas(true);
      } catch (error) {
        if (
          awaitingRemoteCanvasRef.current ||
          isBrowserNetworkError(error) ||
          (error instanceof Error && error.message === CANVAS_SAVE_NETWORK_ERROR)
        )
          return;
        setSaveState('项目保存失败，请重试');
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '画布保存失败',
        });
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [
    autosaveResumeCount,
    canvasRevision,
    edges,
    groups,
    isCanvasReady,
    nodes,
    projectId,
    saveCanvas,
  ]);

  const createNodeForAsset = useCallback(
    (
      asset: Asset,
      position: { x: number; y: number },
      usedLabels = nodesRef.current.map((node) => node.data.label),
    ): AssetFlowNode => {
      const label = createUniqueNodeLabel(asset.name, usedLabels);
      return withNodeAutoGrowthLimit({
        id: `node_${asset.id}_${crypto.randomUUID()}`,
        type: asset.mediaType,
        position,
        ...getNewNodeDimensions(asset.mediaType),
        data: {
          label,
          mediaType: asset.mediaType,
          mode: 'source',
          createdAt: new Date().toISOString(),
          generationCount: useWorkspacePreferences.getState().defaultGenerationCount,
          assetId: asset.id,
          contentUrl: asset.contentUrl,
          mimeType: asset.mimeType,
        },
      });
    },
    [],
  );

  /**
   * 新建节点优先继承项目和类型默认；未配置默认时沿用同类节点或本机偏好。
   * @param mediaType 新节点媒体类型。
   * @param position 新节点左上角画布坐标。
   * @param mode 节点模式；生成流程固定为 generate。
   * @param dataOverrides 覆盖默认生成的节点数据，例如图片编辑来源引用。
   */
  const createOperationNode = useCallback(
    (
      mediaType: MediaType,
      position: { x: number; y: number },
      mode: Exclude<NodeMode, 'source'>,
      dataOverrides?: Partial<AssetFlowNode['data']>,
    ): AssetFlowNode => {
      nodePreferenceNoticeRef.current = null;
      const previous = resolvePreviousOperationSeed(nodesRef.current, mediaType, mode);
      const configuredGlobal = defaultsQuery.data?.global[mediaType];
      const configuredSelection = defaultsQuery.data?.project[mediaType] ?? configuredGlobal;
      const mayUsePreference = Boolean(authUser && platformModelsQuery.isSuccess);
      if (defaultsQuery.error)
        nodePreferenceNoticeRef.current = '默认模型加载失败，生成时将由服务端解析默认配置';
      const configuredIdentity =
        configuredSelection && typeof configuredSelection === 'object'
          ? configuredSelection
          : undefined;
      /** 分叉节点的显式模型优先于项目默认，否则默认值会参与子节点参数补齐。 */
      const overrideModelAlias =
        typeof dataOverrides?.modelAlias === 'string' && dataOverrides.modelAlias.trim()
          ? dataOverrides.modelAlias.trim()
          : undefined;
      const overrideCredentialId =
        typeof dataOverrides?.credentialId === 'string' && dataOverrides.credentialId.trim()
          ? dataOverrides.credentialId.trim()
          : undefined;
      let selection: ModelSelection | undefined = overrideModelAlias
        ? {
            modelAlias: overrideModelAlias,
            ...(overrideCredentialId ? { credentialId: overrideCredentialId } : {}),
          }
        : configuredIdentity?.modelAlias
          ? {
              modelAlias: configuredIdentity.modelAlias,
              ...(configuredIdentity.credentialId
                ? { credentialId: configuredIdentity.credentialId }
                : {}),
            }
          : previous?.modelAlias
            ? {
                modelAlias: previous.modelAlias,
                ...(previous.credentialId ? { credentialId: previous.credentialId } : {}),
              }
            : undefined;
      const inheritedSelection = Boolean(
        overrideModelAlias || configuredSelection || previous?.modelAlias,
      );
      if (selection?.modelAlias && !selection.credentialId) {
        const resolvedCredentialId = resolveCatalogCredentialIdForSelection(
          modelCatalog,
          mediaType,
          selection.modelAlias,
        );
        if (resolvedCredentialId) {
          selection = { ...selection, credentialId: resolvedCredentialId };
        }
      }
      if (
        selection &&
        !modelCatalog.some(
          (candidate) =>
            candidate.id === selection?.modelAlias &&
            candidate.credentialId === selection?.credentialId,
        )
      )
        nodePreferenceNoticeRef.current = '原分组模型已失效，请重新选择；系统不会自动改用其他分组';
      if (!selection && authUser && mayUsePreference && !inheritedSelection) {
        try {
          selection = readNodeModelPreference(authUser.id, mediaType, mode, modelCatalog);
        } catch (error) {
          nodePreferenceNoticeRef.current =
            error instanceof Error ? error.message : '无法读取本机模型偏好';
        }
      }
      const catalogModel =
        modelCatalog.find(
          (candidate) =>
            candidate.mediaTypes.includes(mediaType) && candidate.availability !== 'unavailable',
        ) ?? modelCatalog.find((candidate) => candidate.mediaTypes.includes(mediaType));
      if (!selection && catalogModel && !inheritedSelection) {
        selection = {
          modelAlias: catalogModel.id,
          ...(catalogModel.credentialId ? { credentialId: catalogModel.credentialId } : {}),
        };
      }
      const model = selection
        ? modelCatalog.find(
            (candidate) =>
              candidate.id === selection.modelAlias &&
              candidate.credentialId === selection.credentialId,
          )
        : undefined;
      const createdNode = withNodeAutoGrowthLimit({
        id: `node_${mediaType}_${mode}_${crypto.randomUUID()}`,
        type: mediaType,
        position,
        ...getNewNodeDimensions(mediaType),
        data: applyNodeGenerationDefaults(
          {
            label: createUniqueNodeLabel(
              `${mediaLabels[mediaType]}${modeLabels[mode]}节点`,
              nodesRef.current.map((node) => node.data.label),
            ),
            mediaType,
            mode,
            generationCount: useWorkspacePreferences.getState().defaultGenerationCount,
            ...selection,
            ...(previous?.parameters &&
            previous.modelAlias === selection?.modelAlias &&
            previous.credentialId === selection?.credentialId
              ? { parameters: previous.parameters }
              : {}),
            ...(previous?.inferenceStrength
              ? { inferenceStrength: previous.inferenceStrength }
              : {}),
            ...(dataOverrides ?? {}),
            ...(selection?.credentialId && !overrideCredentialId
              ? { credentialId: selection.credentialId }
              : {}),
            ...(mediaType === 'video'
              ? { videoMode: dataOverrides?.videoMode ?? ('omni_reference' as const) }
              : {}),
            createdAt: new Date().toISOString(),
          },
          model,
        ),
      });
      if (!createdNode.data.modelAlias && !inheritedSelection && authUser?.id) {
        pendingAutoModelNodesRef.current.set(createdNode.id, mediaType);
        if (!autoModelSyncInFlightRef.current) {
          const syncUserId = authUser.id;
          autoModelSyncInFlightRef.current = (async () => {
            try {
              await synchronizeNewApiAccount(queryClient, syncUserId).catch(() => undefined);
              const refreshed = await platformModelsRefetchRef.current();
              const latestCatalog = [
                ...(refreshed.data ?? modelCatalogRef.current),
                ...customGroupsQueriesRef.current
                  .filter((query) => query.isSuccess && query.data)
                  .flatMap((query) => query.data ?? []),
              ];
              const pending = Array.from(pendingAutoModelNodesRef.current.entries());
              pendingAutoModelNodesRef.current.clear();
              if (!pending.length || !latestCatalog.length) return;
              setNodes((current) => {
                let changed = false;
                const next = current.map((candidate) => {
                  const targetMediaType = pending.find(([id]) => id === candidate.id)?.[1];
                  if (!targetMediaType || candidate.data.modelAlias) return candidate;
                  const fallbackModel =
                    latestCatalog.find(
                      (item) =>
                        item.mediaTypes.includes(targetMediaType) &&
                        item.availability !== 'unavailable',
                    ) ?? latestCatalog.find((item) => item.mediaTypes.includes(targetMediaType));
                  if (!fallbackModel) return candidate;
                  changed = true;
                  return {
                    ...candidate,
                    data: applyNodeGenerationDefaults(
                      {
                        ...candidate.data,
                        modelAlias: fallbackModel.id,
                        ...(fallbackModel.credentialId
                          ? { credentialId: fallbackModel.credentialId }
                          : {}),
                      },
                      fallbackModel,
                    ),
                  };
                });
                if (changed) nodesRef.current = next;
                return changed ? next : current;
              });
            } finally {
              autoModelSyncInFlightRef.current = null;
            }
          })();
        }
      }
      return createdNode;
    },
    [
      authUser,
      modelCatalog,
      platformModelsQuery.isSuccess,
      queryClient,
      defaultsQuery.data,
      defaultsQuery.isSuccess,
      defaultsQuery.error,
      setNodes,
    ],
  );

  const createGenerateNode = useCallback(
    (
      mediaType: MediaType,
      position: { x: number; y: number },
      dataOverrides?: Partial<AssetFlowNode['data']>,
    ) => createOperationNode(mediaType, position, 'generate', dataOverrides),
    [createOperationNode],
  );
  createGenerateNodeRef.current = createGenerateNode;

  /**
   * 资产来源节点不能直接 POST /runs。提升为 generate 并保留当前回显，
   * 这样独立节点也可以点「生成」把结果写回自己。
   * @param source 当前来源节点。
   * @returns 同一 ID 的可运行节点，保留原创建时间及缺失状态。
   */
  const promoteSourceNodeToGenerate = useCallback(
    (source: AssetFlowNode): AssetFlowNode => {
      if (source.data.mode !== 'source') return source;
      const template = createGenerateNode(source.data.mediaType, source.position, {
        ...inheritedGenerateData(source.data),
        label: source.data.label,
        generationCount: getNodeGenerationCount(source.data),
        ...(source.data.prompt !== undefined ? { prompt: source.data.prompt } : {}),
        ...(source.data.promptDocument ? { promptDocument: source.data.promptDocument } : {}),
        ...(source.data.resourceRefs ? { resourceRefs: source.data.resourceRefs } : {}),
        ...(source.data.assetId ? { assetId: source.data.assetId } : {}),
        ...(source.data.contentUrl ? { contentUrl: source.data.contentUrl } : {}),
        ...(source.data.mimeType ? { mimeType: source.data.mimeType } : {}),
        manualOutput: true,
      });
      const promoted: AssetFlowNode = {
        ...source,
        data: { ...template.data, createdAt: source.data.createdAt },
      };
      if (source.data.createdAt === undefined) delete promoted.data.createdAt;
      rememberHistory();
      const next = nodesRef.current.map((node) => (node.id === source.id ? promoted : node));
      nodesRef.current = next;
      setNodes(next);
      canvasDirtyRef.current = true;
      return promoted;
    },
    [createGenerateNode, rememberHistory, setNodes],
  );

  const selectCanvasNode = useCallback(
    (nodeId: string | null) => {
      setSelectedGroupId(null);
      setSelectedNodeId(nodeId);
      setNodes((current) => {
        // 点击多选成员只切换编辑器，不收窄选区；点其他节点或背景仍按单选合同处理。
        const visibleSelection = projectGenerationBatches(current, []).nodes.filter(
          (node) => node.selected && !node.hidden,
        );
        if (visibleSelection.length > 1 && visibleSelection.some((node) => node.id === nodeId))
          return current;
        let changed = false;
        const next = current.map((node) => {
          const selected = node.id === nodeId;
          if (node.selected === selected) return node;
          changed = true;
          return { ...node, selected };
        });
        return changed ? next : current;
      });
    },
    [setNodes],
  );

  const appendNodes = useCallback(
    (
      newNodes: AssetFlowNode[],
      selection: 'select-last' | 'preserve' = 'select-last',
      beforeNodeId?: string,
    ) => {
      if (newNodes.length === 0) return;
      recordOperationLog(authUser?.id, {
        category: 'canvas',
        action: '添加节点',
        projectId: initialProject.id,
        nodeIds: newNodes.map((node) => node.id),
        nodeTypes: newNodes.map((node) => node.data.mediaType),
        count: newNodes.length,
      });
      const selectedId = selection === 'select-last' ? newNodes[newNodes.length - 1].id : null;
      const append = (current: AssetFlowNode[]) => {
        let nextZIndex = getNextElevatedNodeZIndex(current);
        const next = current.map((node) =>
          selection !== 'preserve' && node.selected ? { ...node, selected: false } : node,
        );
        const insertAt = beforeNodeId ? next.findIndex((node) => node.id === beforeNodeId) : -1;
        next.splice(
          insertAt < 0 ? next.length : insertAt,
          0,
          ...newNodes.map((node) => ({
            ...node,
            selected: node.id === selectedId,
            zIndex: nextZIndex++,
          })),
        );
        return next;
      };
      const current = nodesRef.current;
      const next = append(current);
      nodesRef.current = next;
      setNodes((latest) => (latest === current ? next : append(latest)));
      if (selection !== 'preserve') {
        setSelectedGroupId(null);
        setSelectedNodeId(selectedId);
      }
    },
    [authUser?.id, initialProject.id, setNodes],
  );

  /** 按选择顺序预留位置。临时预览只存在视图中，不参与保存、连线或撤销。 */
  const planUploads = useCallback(
    (files: File[], dropPosition?: { x: number; y: number }) => {
      const existing = [...nodesRef.current, ...pendingCanvasUploadsRef.current];
      const {
        width,
        height,
        transform: [x, y, zoom],
      } = flowStore.getState();
      const viewport =
        width > 0 && height > 0 && zoom > 0
          ? { left: -x / zoom, top: -y / zoom, width: width / zoom, height: height / zoom }
          : undefined;
      const fallback = canvasCenterPositionRef.current ?? { x: 80, y: 80 };
      return files.map((file): PendingCanvasUpload => {
        const type = file.type.split('/')[0];
        const dimensions = getNewNodeDimensions(
          type === 'image' || type === 'video' || type === 'audio' ? type : 'text',
        );
        const position = placeUploadedCanvasNode({
          dimensions,
          existing,
          viewport,
          fallback,
          verticalFirst: isMobileWorkspace,
          dropPosition,
        });
        const preview = { id: crypto.randomUUID(), file, position, ...dimensions };
        existing.push(preview);
        return preview;
      });
    },
    [flowStore, isMobileWorkspace],
  );

  const addUploadedSource = useCallback(
    (asset: Asset, slot: PendingCanvasUpload, beforeNodeId?: string) => {
      const position = placeUploadedCanvasNode({
        dimensions: slot,
        existing: nodesRef.current,
        fallback: slot.position,
        dropPosition: slot.position,
        verticalFirst: isMobileWorkspace,
      });
      const source =
        asset.mediaType === 'image' && asset.latestVersion
          ? { ...asset, contentUrl: resultAssetContentUrl(asset.id, asset.latestVersion) }
          : asset;
      const node = createNodeForAsset(source, position);
      canvasDirtyRef.current = true;
      appendNodes([node], 'preserve', beforeNodeId);
      return node.id;
    },
    [appendNodes, createNodeForAsset, isMobileWorkspace],
  );

  /** 上传与进度绑定发起时的画布和认证代次，切换后只清理对应任务。 */
  const beginCanvasAssetUpload = useCallback(
    (files: readonly File[]) => {
      if (!isCanvasReady || isProjectLoading || !projectId || projectId !== initialProject.id)
        throw new Error('画布尚未就绪，请稍后上传');
      const scope = {
        lifecycle: runPollingLifecycleRef.current,
        authGeneration: getAuthSessionGeneration(),
        projectId,
      };
      const controller = new AbortController();
      const progress = createCanvasUploadProgress(files);
      const uploads = canvasAssetUploadsRef.current;
      const isCurrent = () => isOperationCurrent(scope) && !controller.signal.aborted;
      const requireCurrent = () => {
        if (!isCurrent()) throw new Error('项目或账号已切换，请重新上传');
      };
      const publishProgress = () => {
        if (!isCurrent()) return;
        uploads.set(controller, progress.get());
        uploadProgress.setState(uploads.values().next().value ?? null);
      };
      requireCurrent();
      publishProgress();
      return {
        isCurrent,
        requireCurrent,
        upload: async (index: number) => {
          const file = files[index];
          const report = (stage: UploadTransferProgress | { phase: 'confirmed' | 'failed' }) => {
            progress.update(index, stage);
            publishProgress();
          };
          try {
            const asset = await enqueueCanvasUpload(file, controller.signal, async () => {
              requireCurrent();
              return uploadAsset(file, report, projectId, scope.authGeneration, {
                signal: controller.signal,
                projectMultipart: multipartProjectRef.current === projectId,
              });
            });
            requireCurrent();
            primeUploadedImageThumbnail(asset, file, scope.authGeneration);
            report({ phase: 'confirmed' });
            return asset;
          } catch (error) {
            report({ phase: 'failed' });
            throw error;
          }
        },
        finish: () => {
          uploads.delete(controller);
          if (!isCurrent()) return;
          uploadProgress.setState(uploads.values().next().value ?? null);
        },
      };
    },
    [
      enqueueCanvasUpload,
      initialProject.id,
      isCanvasReady,
      isOperationCurrent,
      isProjectLoading,
      projectId,
      uploadProgress,
    ],
  );

  /** 编辑器继续绑定其参考资料，来源节点加入画布时保留当前选中项。 */
  const uploadProjectAsset = useCallback(
    async (file: File) => {
      const operation = beginCanvasAssetUpload([file]);
      try {
        const asset = await operation.upload(0);
        operation.requireCurrent();
        upsertAssets([asset]);
        rememberHistory();
        addUploadedSource(asset, planUploads([file])[0]);
        return asset;
      } catch (error) {
        if (operation.isCurrent())
          setNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : '上传失败',
          });
        throw error;
      } finally {
        operation.finish();
      }
    },
    [
      addUploadedSource,
      beginCanvasAssetUpload,
      planUploads,
      rememberHistory,
      setNotice,
      upsertAssets,
    ],
  );

  const uploadFiles = useCallback(
    async (files: File[], position?: { x: number; y: number }) => {
      if (files.length === 0) return;
      let operation: ReturnType<typeof beginCanvasAssetUpload> | undefined;
      const added = new Map<string, string>();
      try {
        const activeOperation = beginCanvasAssetUpload(files);
        operation = activeOperation;
        setNotice(null);
        const slots = planUploads(files, position);
        pendingCanvasUploadsRef.current = [...pendingCanvasUploadsRef.current, ...slots];
        setPendingCanvasUploads(pendingCanvasUploadsRef.current);
        if (!position) setShowMobileResources(false);
        const sourceIds: string[] = [];
        let batchHistory: CanvasSnapshot | undefined;
        const results = await Promise.allSettled(
          slots.map(async (slot, index) => {
            try {
              const asset = await activeOperation.upload(index);
              activeOperation.requireCurrent();
              if (deletedAssetIdsRef.current.has(asset.id) || added.has(asset.id)) return asset;
              upsertAssets([asset]);
              // 先完成的先可用。其间若发生其它编辑或撤销，后续完成的文件另起撤销步骤。
              const history = historyRef.current;
              if (!batchHistory || history.past.at(-1) !== batchHistory || history.future.length) {
                rememberHistory();
                batchHistory = history.past.at(-1);
              }
              const before = sourceIds
                .slice(index + 1)
                .find((id) => id && nodesRef.current.some((node) => node.id === id));
              const nodeId = addUploadedSource(asset, slot, before);
              sourceIds[index] = nodeId;
              added.set(asset.id, nodeId);
              activeUploadSourcesRef.current.set(asset.id, nodeId);
              return asset;
            } finally {
              if (activeOperation.isCurrent()) {
                pendingCanvasUploadsRef.current = pendingCanvasUploadsRef.current.filter(
                  (entry) => entry !== slot,
                );
                setPendingCanvasUploads(pendingCanvasUploadsRef.current);
              }
            }
          }),
        );
        if (!activeOperation.isCurrent()) return;

        const uploaded: Asset[] = [];
        const failures: string[] = [];
        for (const [index, result] of results.entries()) {
          if (result.status === 'fulfilled') uploaded.push(result.value);
          else
            failures.push(
              result.reason instanceof Error
                ? result.reason.message
                : `${files[index].name} 上传失败`,
            );
        }
        let autoGrouped = false;
        if (files.length > 1) {
          const claimedNodeIds = new Set(groupsRef.current.flatMap((group) => group.nodeIds));
          const groupedNodes = sourceIds
            .filter((id): id is string => Boolean(id) && !claimedNodeIds.has(id))
            .map((id) => nodesRef.current.find((node) => node.id === id))
            .filter((node): node is AssetFlowNode => node !== undefined);
          if (groupedNodes.length > 1) {
            const history = historyRef.current;
            if (!batchHistory || history.past.at(-1) !== batchHistory || history.future.length) {
              rememberHistory();
              batchHistory = history.past.at(-1);
            }
            const group = createCanvasGroup({
              id: `group_${crypto.randomUUID()}`,
              name: `组 ${groupsRef.current.length + 1}`,
              selectedNodes: groupedNodes,
            });
            const nextGroups = normalizeCanvasGroups(
              [...groupsRef.current, group],
              nodesRef.current.map((node) => node.id),
            );
            groupsRef.current = nextGroups;
            setGroups(nextGroups);
            canvasDirtyRef.current = true;
            autoGrouped = true;
          }
        }
        const sourcesAdded = added.size;
        const baseSuccess =
          sourcesAdded === uploaded.length
            ? `${uploaded.length} 个资源已加入项目并添加到画布`
            : `${uploaded.length} 个资源已加入项目，${sourcesAdded} 个来源节点已添加到画布`;
        const success = autoGrouped ? `${baseSuccess}，已自动创建分组` : baseSuccess;
        const failure =
          failures.length === 1 && uploaded.length === 0
            ? failures[0]
            : `${failures.length} 个文件上传失败。${failures[0]}`;
        setNotice(
          failures.length
            ? { kind: 'error', message: uploaded.length ? `${success}。${failure}` : failure }
            : { kind: 'success', message: success },
        );
      } catch (error) {
        if (!operation || operation.isCurrent())
          setNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : '上传失败',
          });
      } finally {
        for (const [assetId, nodeId] of added) {
          if (activeUploadSourcesRef.current.get(assetId) === nodeId)
            activeUploadSourcesRef.current.delete(assetId);
        }
        operation?.finish();
      }
    },
    [
      addUploadedSource,
      beginCanvasAssetUpload,
      planUploads,
      rememberHistory,
      setNotice,
      upsertAssets,
    ],
  );

  /** 手动拆分当前 Midjourney 固定版本；全部上传并复核来源后再一次性写入四节点。 */
  const handleSplitImage = useCallback(
    async (sourceNodeId: string, sourceAsset: Asset, requestSignal: AbortSignal) => {
      const operationProjectId = projectIdRef.current;
      if (!operationProjectId) throw new Error('项目已变化，请重新拆图');
      if (mediaDerivationsRef.current.has(sourceNodeId)) throw new Error('正在拆图，请稍候');
      const controller = new AbortController();
      mediaDerivationsRef.current.set(sourceNodeId, controller);
      const signal = AbortSignal.any([requestSignal, controller.signal]);
      const lifecycle = runPollingLifecycleRef.current;
      const authGeneration = getAuthSessionGeneration();
      const isOperationCurrent = () =>
        !signal.aborted &&
        lifecycle.active &&
        lifecycle === runPollingLifecycleRef.current &&
        projectIdRef.current === operationProjectId &&
        getAuthSessionGeneration() === authGeneration;
      const getCurrentSource = () => {
        const node = nodesRef.current.find((candidate) => candidate.id === sourceNodeId);
        if (!node) return undefined;
        const knownAsset = assetsRef.current.find((candidate) => candidate.id === sourceAsset.id);
        const currentAsset = resolveNodeSplitImage(
          node.data,
          runRecordsRef.current[sourceNodeId],
          knownAsset,
        );
        return currentAsset?.id === sourceAsset.id &&
          currentAsset.latestVersion === sourceAsset.latestVersion &&
          currentAsset.contentUrl === sourceAsset.contentUrl
          ? node
          : undefined;
      };

      try {
        if (!isOperationCurrent() || !getCurrentSource())
          throw new Error('原图版本或项目已变化，请重新拆图');
        const files = await splitImageGrid(sourceAsset, signal);
        if (files.length !== 4) throw new Error('拆图未能生成完整的四张图片');
        if (!isOperationCurrent() || !getCurrentSource())
          throw new Error('原图版本或项目已变化，请重新拆图');

        const uploaded: Asset[] = [];
        for (const file of files) {
          uploaded.push(
            await uploadAsset(file, () => undefined, operationProjectId, authGeneration, {
              signal,
              projectMultipart: multipartProjectRef.current === operationProjectId,
            }),
          );
          if (!isOperationCurrent() || !getCurrentSource())
            throw new Error('原图版本或项目已变化，请重新拆图');
        }

        const sourceNode = getCurrentSource();
        if (!isOperationCurrent() || !sourceNode)
          throw new Error('原图版本或项目已变化，请重新拆图');
        const dimensions = getNewNodeDimensions('image');
        const blockGapX = CANVAS_NODE_CARD_GAP;
        const blockGapY = CANVAS_NODE_VERTICAL_GAP;
        const blockWidth = dimensions.width * 2 + blockGapX;
        const blockHeight = dimensions.height * 2 + blockGapY;
        const blockPosition = placeCanvasNodeCard({
          width: blockWidth,
          height: blockHeight,
          existing: nodesRef.current,
          position: {
            x: sourceNode.position.x + (sourceNode.width ?? dimensions.width) + blockGapX,
            y: sourceNode.position.y + ((sourceNode.height ?? dimensions.height) - blockHeight) / 2,
          },
          gap: CANVAS_NODE_CARD_GAP,
          verticalGap: CANVAS_NODE_VERTICAL_GAP,
        });
        const positions = [
          blockPosition,
          { x: blockPosition.x + dimensions.width + blockGapX, y: blockPosition.y },
          { x: blockPosition.x, y: blockPosition.y + dimensions.height + blockGapY },
          {
            x: blockPosition.x + dimensions.width + blockGapX,
            y: blockPosition.y + dimensions.height + blockGapY,
          },
        ];
        const sourceActions = resolveNodeMidjourneyActions(
          sourceNode.data,
          runRecordsRef.current[sourceNodeId],
          assetsRef.current.find((candidate) => candidate.id === sourceAsset.id),
          modelCatalogRef.current,
        );
        const labels = nodesRef.current.map((node) => node.data.label);
        const newNodes = uploaded.map((asset, index) => {
          const node = createNodeForAsset(asset, positions[index]!);
          const label = createUniqueNodeLabel(asset.name, labels);
          labels.push(label);
          return {
            ...node,
            data: {
              ...node.data,
              label,
              derivedFromNodeId: sourceNodeId,
              ...(sourceActions?.mode === 'grid'
                ? {
                    midjourneySource: {
                      originTaskId: sourceActions.originTaskId,
                      index: (index + 1) as 1 | 2 | 3 | 4,
                      sourceNodeId,
                      ...(sourceActions.credentialId
                        ? { credentialId: sourceActions.credentialId }
                        : {}),
                    },
                  }
                : {}),
            },
          };
        });

        if (!isOperationCurrent() || !getCurrentSource())
          throw new Error('原图版本或项目已变化，请重新拆图');
        upsertAssets(uploaded);
        rememberHistory();
        canvasDirtyRef.current = true;
        if (newNodes.length > 0) {
          recordOperationLog(authUser?.id, {
            category: 'canvas',
            action: '添加节点',
            projectId: initialProject.id,
            nodeIds: newNodes.map((node) => node.id),
            nodeTypes: newNodes.map((node) => node.data.mediaType),
            count: newNodes.length,
          });
          setNodes((current) => {
            let nextZIndex = getNextElevatedNodeZIndex(current);
            return [
              ...current,
              ...newNodes.map((node) => ({
                ...node,
                selected: false,
                zIndex: nextZIndex++,
              })),
            ];
          });
        }
        setNotice({ kind: 'success', message: '已从当前原图拆分并添加四张图片' });
      } finally {
        if (mediaDerivationsRef.current.get(sourceNodeId) === controller)
          mediaDerivationsRef.current.delete(sourceNodeId);
      }
    },
    [authUser?.id, createNodeForAsset, initialProject.id, rememberHistory, setNodes, upsertAssets],
  );

  /** 从当前音视频创建独立媒体节点，来源变化时停止写入画布。 */
  const handleMediaDerivation = useCallback(
    async (
      sourceNodeId: string,
      sourceAsset: Asset,
      requestSignal: AbortSignal,
      option?: VideoFrameSelection | AudioTrimRange,
    ) => {
      const selection = option && 'kind' in option ? option : undefined;
      const trim = option && 'startMs' in option ? option : undefined;
      const actionLabel = selection ? '截图' : trim ? '裁剪音频' : '分离音频';
      const frameLabel = selection
        ? { current: '当前帧', first: '首帧', last: '末帧' }[selection.kind]
        : '';
      const operationProjectId = projectIdRef.current;
      if (!operationProjectId) throw new Error(`项目已变化，请重新${actionLabel}`);
      if (mediaDerivationsRef.current.has(sourceNodeId)) throw new Error('素材正在处理，请稍候');
      const controller = new AbortController();
      mediaDerivationsRef.current.set(sourceNodeId, controller);
      const signal = AbortSignal.any([requestSignal, controller.signal]);
      const authGeneration = getAuthSessionGeneration();
      const scope = {
        lifecycle: runPollingLifecycleRef.current,
        authGeneration,
        projectId: operationProjectId,
      };
      const requireCurrentSource = () => {
        signal.throwIfAborted();
        const source = nodesRef.current.find((node) => node.id === sourceNodeId);
        const preview = source && resolveNodePreviewAsset(source.data);
        const known = assetsRef.current.find((asset) => asset.id === preview?.id);
        const current = trim ? resolveNodeTrimAudio(preview, known) : preview;
        if (
          !isOperationCurrent(scope) ||
          !source ||
          current?.mediaType !== (trim ? 'audio' : 'video') ||
          current.id !== sourceAsset.id ||
          current.latestVersion !== sourceAsset.latestVersion ||
          current.contentUrl !== sourceAsset.contentUrl ||
          known?.status === 'archived'
        ) {
          throw new Error(`原${trim ? '音频' : '视频'}或项目已变化，请重新${actionLabel}`);
        }
        return source;
      };

      try {
        const initialSource = requireCurrentSource();
        let asset: Asset;
        let label: string;
        if (selection) {
          const png = await captureVideoFrame(sourceAsset, signal, selection);
          label = requireCurrentSource().data.label + frameLabel;
          const file = new File([png], label + '.png', { type: 'image/png' });
          asset = await uploadAsset(file, () => undefined, operationProjectId, authGeneration, {
            signal,
            projectMultipart: multipartProjectRef.current === operationProjectId,
          });
        } else {
          const assetPath = `/v1/assets/${encodeURIComponent(sourceAsset.id)}`;
          const version = resolveAssetShareVersion(sourceAsset);
          if (version === undefined) {
            if (trim) throw new Error('原音频版本不可用，无法裁剪');
            const legacyPath = `${assetPath}/content`;
            const legacyUrl = new URL(
              resolveUploadUrl(legacyPath, API_BASE_URL),
              window.location.href,
            );
            const sourceUrl = sourceAsset.contentUrl?.split(/[?#]/, 1)[0];
            if (
              sourceUrl !== legacyPath &&
              sourceUrl !== legacyUrl.pathname &&
              sourceUrl !== legacyUrl.href
            )
              throw new Error('原视频版本不可用，无法分离音频');
          }
          const suffix = trim ? '选段.mp3' : '音频.mp3';
          const sourceLabel = initialSource.data.label.trim();
          const base = (
            trim ? sourceLabel.replace(/\.(mp3|wav|m4a|flac|aac|ogg|opus|webm)$/i, '') : sourceLabel
          )
            .trim()
            .slice(0, 240 - suffix.length)
            .replace(/[\uD800-\uDBFF]$/, '')
            .trimEnd();
          const name = base + suffix;
          const result = await apiFetch(
            `${API_BASE_URL}${assetPath}/${trim ? 'trim-audio' : 'extract-audio'}`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ projectId: operationProjectId, version, name, ...trim }),
              signal,
            },
            { expectedAuthGeneration: authGeneration },
          );
          const body = (await result.json().catch(() => undefined)) as
            { code?: string; asset?: unknown } | undefined;
          requireCurrentSource();
          if (result.status !== 201)
            throw new Error(
              (trim ? audioTrimErrors : audioExtractionErrors).get(body?.code ?? '') ??
                `${actionLabel}失败，请重试`,
            );
          const parsed = assetSchema.safeParse(body?.asset);
          if (
            !parsed.success ||
            parsed.data.id === sourceAsset.id ||
            parsed.data.mediaType !== 'audio' ||
            !parsed.data.mimeType.startsWith('audio/') ||
            parsed.data.status !== 'ready' ||
            !parsed.data.contentUrl ||
            parsed.data.sizeBytes <= 0
          ) {
            throw new Error(trim ? '裁剪后的音频资产不可用' : '分离后的音频资产不可用');
          }
          asset = parsed.data;
          label = base + (trim ? '选段' : '音频');
        }
        const source = requireCurrentSource();
        const dimensions = getNewNodeDimensions(selection ? 'image' : 'audio');
        const position = placeCanvasNodeCard({
          ...dimensions,
          existing: nodesRef.current,
          position: {
            x: source.position.x + (source.width ?? dimensions.width) + CANVAS_NODE_CARD_GAP,
            y: source.position.y,
          },
          gap: CANVAS_NODE_CARD_GAP,
          verticalGap: CANVAS_NODE_VERTICAL_GAP,
        });
        const node = createNodeForAsset(asset, position);
        node.data = {
          ...node.data,
          ...(asset.mediaType === 'audio' && asset.latestVersion
            ? { contentUrl: resultAssetContentUrl(asset.id, asset.latestVersion) }
            : {}),
          label: createUniqueNodeLabel(
            label,
            nodesRef.current.map((item) => item.data.label),
          ),
          derivedFromNodeId: sourceNodeId,
        };
        upsertAssets([asset]);
        rememberHistory();
        canvasDirtyRef.current = true;
        appendNodes([node]);
        setNotice({
          kind: 'success',
          message: selection
            ? `已截取${frameLabel}并添加图片节点`
            : trim
              ? '已将选段保存为新音频节点'
              : '已分离音频并添加音频节点',
        });
      } finally {
        if (mediaDerivationsRef.current.get(sourceNodeId) === controller)
          mediaDerivationsRef.current.delete(sourceNodeId);
      }
    },
    [appendNodes, createNodeForAsset, isOperationCurrent, rememberHistory, setNotice, upsertAssets],
  );
  const handleCaptureFrame: NodeVideoFrameHandler = handleMediaDerivation;
  const handleExtractAudio: NodeMediaDerivationHandler = handleMediaDerivation;
  const handleTrimAudio: NodeAudioTrimHandler = handleMediaDerivation;

  /** 将手动文件保存为独立资产并替换当前节点引用，失败保留草稿与已上传资源。 */
  const uploadToNode = useCallback(
    async (nodeId: string, originalFile: File, onProgress: (value: number) => void) => {
      const node = nodesRef.current.find((candidate) => candidate.id === nodeId);
      if (!node || !projectId) throw new Error('节点或项目已不存在');
      if (isNodeBusy(nodeId)) throw new Error('节点正在运行或保存，请稍后再试');
      const textFile = node.data.mediaType === 'text' && /\.(txt|md)$/i.test(originalFile.name);
      if (!originalFile.type.startsWith(`${node.data.mediaType}/`) && !textFile)
        throw new Error(`请选择${mediaLabels[node.data.mediaType]}文件`);
      const file =
        textFile && !originalFile.type.startsWith('text/')
          ? new File([originalFile], originalFile.name, { type: 'text/plain' })
          : originalFile;
      const scope = {
        lifecycle: runPollingLifecycleRef.current,
        authGeneration: getAuthSessionGeneration(),
        projectId,
      };
      if (!isOperationCurrent(scope)) throw new Error('项目或账号已切换，请重新上传');
      const locks = nodeContentLocksRef.current;
      const pendingUploads = pendingNodeUploadsRef.current;
      const reportProgress = (value: number) => {
        if (isOperationCurrent(scope)) onProgress(value);
      };
      locks.add(nodeId);
      syncNodeLocks();
      try {
        const pending = pendingUploads.get(nodeId);
        const projectMultipart = multipartProjectRef.current === projectId;
        const transferCeiling = projectMultipart && file.type.startsWith('image/') ? 95 : 90;
        const asset =
          pending?.file === originalFile
            ? pending.asset
            : await uploadAsset(
                file,
                (progress) =>
                  reportProgress(
                    progress.phase === 'confirming'
                      ? transferCeiling
                      : Math.round((progress.fraction ?? 0) * transferCeiling),
                  ),
                projectId,
                scope.authGeneration,
                { projectMultipart },
              );
        if (pending?.file !== originalFile) reportProgress(100);
        if (!isOperationCurrent(scope)) throw new Error('已离开项目，上传资源已保留在资源库');
        primeUploadedImageThumbnail(asset, file, scope.authGeneration);
        pendingUploads.set(nodeId, { file: originalFile, asset });
        upsertAssets([asset]);
        const currentNode = nodesRef.current.find((candidate) => candidate.id === nodeId);
        if (!currentNode) throw new Error('节点已删除，上传资源已保留在资源库');
        if (currentNode.data.assetId !== asset.id || !currentNode.data.manualOutput) {
          rememberHistory();
          const versionedContentUrl =
            typeof asset.latestVersion === 'number' &&
            Number.isInteger(asset.latestVersion) &&
            asset.latestVersion > 0
              ? resultAssetContentUrl(asset.id, asset.latestVersion)
              : asset.contentUrl;
          const updated = nodesRef.current.map((candidate) =>
            candidate.id === nodeId
              ? {
                  ...candidate,
                  data: {
                    ...candidate.data,
                    assetId: asset.id,
                    contentUrl: versionedContentUrl,
                    mimeType: asset.mimeType,
                    manualOutput: true,
                    manualOutputRunId: undefined,
                    resultAsset: undefined,
                    runStatus: undefined,
                    runProgress: undefined,
                    runError: undefined,
                    stale: false,
                  },
                }
              : candidate,
          );
          nodesRef.current = markDownstreamNodesStale(updated, edgesRef.current, [nodeId]);
          setNodes(nodesRef.current);
          canvasDirtyRef.current = true;
        }
        await saveCanvas();
        pendingUploads.delete(nodeId);
        reportProgress(100);
      } finally {
        locks.delete(nodeId);
        if (isOperationCurrent(scope)) syncNodeLocks();
      }
    },
    [
      isNodeBusy,
      isOperationCurrent,
      projectId,
      rememberHistory,
      saveCanvas,
      setNodes,
      syncNodeLocks,
      upsertAssets,
    ],
  );

  /** 正文编辑复用文件上传与保存契约；相同失败草稿重试沿用原文件身份。 */
  const saveNodeText = useCallback(
    async (nodeId: string, text: string) => {
      const pending = pendingNodeUploadsRef.current.get(nodeId);
      const file =
        pending && (await pending.file.text()) === text
          ? pending.file
          : new File([text], `${nodeId}.txt`, { type: 'text/plain' });
      await uploadToNode(nodeId, file, () => undefined);
    },
    [uploadToNode],
  );
  const nodeContentHandlers = useMemo(
    () => ({ upload: uploadToNode, saveText: saveNodeText }),
    [uploadToNode, saveNodeText],
  );

  /**
   * 画布只接收本地文件上传。资源库拖拽不再复制来源节点，避免误放到画布；
   * 资源放入画布请用卡片上的添加按钮，拖拽仅用于提示词引用。
   */
  const handleCanvasDrop = useCallback(
    (files: File[], assetId: string | undefined, position: { x: number; y: number }) => {
      if (assetId) return;
      void uploadFiles(files, position);
    },
    [uploadFiles],
  );

  const handleAssetDragStart = useCallback((event: DragEvent, asset: Asset) => {
    event.dataTransfer.setData(ASSET_DRAG_TYPE, asset.id);
    event.dataTransfer.effectAllowed = 'link';
  }, []);

  const handleAddAsset = useCallback(
    (asset: Asset) => {
      const uploadedNode = activeUploadSourcesRef.current.get(asset.id);
      if (uploadedNode && nodesRef.current.some((node) => node.id === uploadedNode)) {
        // 用户已主动选用此资源，保留它并将后续到达的来源单独撤销。
        rememberHistory();
        selectCanvasNode(uploadedNode);
        return;
      }
      const column = nodes.length % 3;
      const row = Math.floor(nodes.length / 3);
      const position =
        canvasCenterPositionRef.current ?? ({ x: 80 + column * 230, y: 80 + row * 210 } as const);
      const node = createNodeForAsset(asset, position);
      rememberHistory();
      appendNodes([node]);
      canvasDirtyRef.current = true;
      setNotice({ kind: 'success', message: `${asset.name} 已添加到画布` });
    },
    [appendNodes, createNodeForAsset, nodes.length, rememberHistory, selectCanvasNode],
  );

  /** 资源重命名先编辑草稿，取消不会写入资源库。 */
  const handleRenameAsset = useCallback((asset: Asset) => setRenamingAsset(asset), []);

  /** 保存通过校验的新名称，失败交给表单显示并保留输入。 */
  const submitAssetRename = useCallback(
    async (asset: Asset, name: string) => {
      await updateAsset(asset, { name });
      setNotice({ kind: 'success', message: '资源已重命名' });
    },
    [updateAsset],
  );

  const handleArchiveAsset = useCallback(
    (asset: Asset) => {
      void archiveAsset(asset).then(
        () =>
          setNotice({
            kind: 'success',
            message: asset.status === 'archived' ? '资源已恢复' : '资源已归档',
          }),
        (error: unknown) =>
          setNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : '资源状态更新失败',
          }),
      );
    },
    [archiveAsset],
  );

  /** 切换归档视图，不捕获当前开关值。 */
  const handleToggleArchived = useCallback(() => setShowArchived((current) => !current), []);
  /** 切换仅显示当前项目资源，保持资源抽屉回调引用稳定。 */
  const handleToggleProjectOnly = useCallback(
    () => setProjectOnlyAssets((current) => !current),
    [],
  );

  /** 文件选择与画布工具栏共用项目上传入口。 */
  const handleResourceFilesSelected = useCallback(
    (files: FileList | File[]) => void uploadFiles(Array.from(files)),
    [uploadFiles],
  );

  /** 资源区接收文件时阻止浏览器默认打开。 */
  const handleResourceDrop = useCallback(
    (event: DragEvent) => {
      event.preventDefault();
      void uploadFiles(Array.from(event.dataTransfer.files));
    },
    [uploadFiles],
  );

  const handleDeleteAsset = useCallback(
    async (asset: Asset) => {
      try {
        await deleteAsset(asset);
        setNotice({ kind: 'success', message: '资源已永久删除' });
      } catch (error) {
        setNotice({ kind: 'error', message: '资源永久删除失败，已保留画布节点' });
        throw error;
      }
    },
    [deleteAsset, setNotice],
  );

  /** 批量永久删除保留 Promise，让确认框仅在服务端确认成功后关闭。 */
  const handleDeleteAssets = useCallback(
    async (assetsToDelete: Asset[]) => {
      try {
        await deleteAssets(assetsToDelete);
      } catch (error) {
        const message = error instanceof Error ? error.message : '资源批量永久删除失败';
        setNotice({ kind: 'error', message });
        throw error;
      }
    },
    [deleteAssets, setNotice],
  );

  /** 手机只切换临时浮层；桌面显式切换才更新持久化收起偏好。 */
  const handleToggleResourceCollapsed = useCallback(() => {
    if (isMobileWorkspace) {
      setShowMobileResources((current) => !current);
      setShowMobileMenu(false);
    } else {
      setIsResourceCollapsed((current) => !isResourceDocked && !current);
    }
  }, [isMobileWorkspace, isResourceDocked, setIsResourceCollapsed]);

  const handleAddGenerateNode = useCallback(
    (mediaType: MediaType, position?: { x: number; y: number }) => {
      const column = nodes.length % 3;
      const row = Math.floor(nodes.length / 3);
      const nodePosition =
        position ??
        canvasCenterPositionRef.current ??
        ({ x: 100 + column * 250, y: 100 + row * 220 } as const);
      let node: AssetFlowNode;
      try {
        node = createGenerateNode(mediaType, nodePosition);
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '节点输出参数无效',
        });
        return;
      }
      rememberHistory();
      appendNodes([node]);
      canvasDirtyRef.current = true;
      setNotice(
        nodePreferenceNoticeRef.current
          ? { kind: 'error', message: `节点已添加；${nodePreferenceNoticeRef.current}` }
          : { kind: 'success', message: `${mediaLabels[mediaType]}生成节点已添加` },
      );
    },
    [appendNodes, createGenerateNode, nodes.length, rememberHistory],
  );

  /**
   * 创作型技能只提供只读指令；用它新建文本节点，用户补充创作需求后按普通文本生成运行。
   * @param skill 工作台选中的 kind=text 技能。
   */
  const handleUseTextSkill = useCallback(
    (skill: PromptSkill) => {
      const column = nodes.length % 3;
      const row = Math.floor(nodes.length / 3);
      const position =
        canvasCenterPositionRef.current ?? ({ x: 100 + column * 250, y: 100 + row * 220 } as const);
      let node: AssetFlowNode;
      try {
        node = createGenerateNode('text', position, {
          label: skill.name,
          promptDocument: {
            version: 1,
            blocks: [{ type: 'text', text: skill.instruction }],
          },
        });
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '节点输出参数无效',
        });
        return;
      }
      rememberHistory();
      appendNodes([node]);
      canvasDirtyRef.current = true;
      setShowSkillWorkbench(false);
      setNotice({
        kind: 'success',
        message: `已用「${skill.name}」新建文本节点，填写创作需求后点生成`,
      });
    },
    [appendNodes, createGenerateNode, nodes.length, rememberHistory],
  );

  /**
   * 用实时可见选区的真实资产新建引用节点，不触发运行或改变来源选择。
   * @param mediaType 目标生成类型；模型默认值沿用普通新建流程。
   * @param position 框选松手或打开画布菜单时的画布位置。
   * 资源、版本或连线无效时整次拒绝；新节点和所有来源边共用一次撤销。
   */
  const handleAddSelectionGenerateNode = useCallback(
    (
      mediaType: MediaType,
      position: { x: number; y: number },
      options?: { sourceIds?: readonly string[]; selectCreatedNode?: boolean },
    ) => {
      try {
        const visibleNodes = projectGenerationBatches(nodesRef.current, []).nodes.filter(
          (node) => !node.hidden,
        );
        let selected: AssetFlowNode[];
        if (options?.sourceIds !== undefined) {
          if (
            options.sourceIds.length < 2 ||
            new Set(options.sourceIds).size !== options.sourceIds.length
          ) {
            throw new Error('选区中的来源无效，请重新选择后重试');
          }
          const visibleNodesById = new Map(visibleNodes.map((node) => [node.id, node]));
          const resolvedSources = options.sourceIds.map((sourceId) =>
            visibleNodesById.get(sourceId),
          );
          if (resolvedSources.some((source) => !source || source.connectable === false)) {
            throw new Error('选区中的来源已不存在或不可见，请重新选择后重试');
          }
          selected = resolvedSources as AssetFlowNode[];
          const disabledSource = selected.find((source) => source.data.enabled === false);
          if (disabledSource) {
            throw new Error(
              `「${disabledSource.data.label}」已停用，请先启用后再创建全能参考视频节点`,
            );
          }
        } else {
          selected = visibleNodes.filter((node) => node.selected);
        }
        // 拖线也可以先搭建工作流。尚无产物的生成节点只建依赖边，不虚构素材版本。
        const references = options?.sourceIds
          ? selected.filter(
              ({ data }) =>
                data.mode === 'source' ||
                data.manualOutput ||
                data.assetId ||
                data.resultAsset ||
                data.contentUrl,
            )
          : selected;
        const promptDocument =
          references.length || !options?.sourceIds
            ? createSelectedNodesPromptDocument(references, assets)
            : undefined;
        const node = createGenerateNode(mediaType, position, {
          ...(promptDocument
            ? { promptDocument, prompt: renderPromptDocument(promptDocument) }
            : {}),
          ...(mediaType === 'video' ? { videoMode: 'omni_reference' as const } : {}),
        });
        // 先验证完整图，再一起写入，不能留下缺来源边的半成品节点。
        const elevatedNode = {
          ...node,
          selected: options?.selectCreatedNode === true,
          zIndex: getNextElevatedNodeZIndex(nodesRef.current),
        };
        const next = [
          ...nodesRef.current.map((current) =>
            options?.selectCreatedNode && current.selected
              ? { ...current, selected: false }
              : current,
          ),
          elevatedNode,
        ];
        const nextEdges = [...edgesRef.current];
        for (const source of selected) {
          const validation = validateResolvedCanvasConnection(
            { source: source.id, target: node.id, sourceHandle: null, targetHandle: null },
            next,
            nextEdges,
          );
          if (!validation.ok)
            throw new Error(
              '「' + source.data.label + '」无法连接到新节点，请检查资源类型与输入模式',
            );
          nextEdges.push({
            ...validation.connection,
            id: `edge_${source.id}_${node.id}`,
            animated: true,
          });
        }
        rememberHistory();
        // 保留来源选择，使用本次批量分叉规划的层级和布局。
        recordOperationLog(authUser?.id, {
          category: 'canvas',
          action: '添加引用生成节点',
          projectId: initialProject.id,
          nodeId: node.id,
          nodeIds: [node.id],
          nodeTypes: [node.data.mediaType],
          count: 1,
        });
        nodesRef.current = next;
        edgesRef.current = nextEdges;
        if (options?.selectCreatedNode) {
          setSelectedGroupId(null);
          setSelectedNodeId(node.id);
        }
        setNodes(next);
        setEdges(nextEdges);
        canvasDirtyRef.current = true;
        const count =
          promptDocument?.blocks.filter((block) => block.type === 'mention').length ?? 0;
        setNotice({
          kind: nodePreferenceNoticeRef.current ? 'error' : 'success',
          message:
            (options?.sourceIds !== undefined
              ? `已创建全能参考视频节点，连接 ${selected.length} 个来源，引用 ${count} 个资源，未开始生成`
              : '已引用 ' + count + ' 个资源新建节点并连线，原选区保留，未开始生成') +
            (nodePreferenceNoticeRef.current ? '；' + nodePreferenceNoticeRef.current : ''),
        });
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '引用节点创建失败',
        });
      }
    },
    [
      assets,
      authUser?.id,
      createGenerateNode,
      initialProject.id,
      rememberHistory,
      setEdges,
      setNodes,
    ],
  );

  /** 连到已有节点或从空白创建下游节点，共用一次图校验与撤销。 */
  const commitConnection = useCallback(
    (connection: CanvasConnection, created?: AssetFlowNode) => {
      const currentNodes = nodesRef.current;
      const currentEdges = edgesRef.current;
      let additions: FlowEdge[];
      try {
        additions = planCanvasConnections(
          connection,
          created ? [...currentNodes, created] : currentNodes,
          currentEdges,
        );
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '无法完成连线',
        });
        return false;
      }
      if (additions.length === 0) return false;
      rememberHistory();
      const candidateNodes = created ? [...currentNodes, created] : currentNodes;
      const applied = applyVideoFrameConnectionChanges(
        candidateNodes,
        currentEdges,
        assets,
        additions,
      );
      if (applied.nodesChanged) {
        nodesRef.current = applied.nodes;
        setNodes(applied.nodes);
      } else if (created) {
        appendNodes([created]);
      }
      edgesRef.current = applied.edges;
      setEdges(applied.edges);
      canvasDirtyRef.current = true;
      return true;
    },
    [appendNodes, assets, rememberHistory, setEdges, setNodes, setNotice],
  );

  /** 从悬空连线创建生成节点。全能参考同时固定选中素材的版本和提示词顺序。 */
  const handleAddConnectedGenerateNode = useCallback(
    (request: ConnectedGenerateNodeRequest) => {
      if (request.selectedSourceIds !== undefined) {
        if (
          request.handleType !== 'source' ||
          (request.mediaType === 'video' && request.videoMode !== 'omni_reference') ||
          !request.selectedSourceIds.includes(request.existingNodeId)
        ) {
          setNotice({ kind: 'error', message: '多选连线来源无效，请重新选择后重试' });
          return;
        }
        if (request.mediaType === 'video') {
          handleAddSelectionGenerateNode('video', request.position, {
            sourceIds: request.selectedSourceIds,
            selectCreatedNode: true,
          });
          return;
        }
      }
      const existing = nodesRef.current.find((node) => node.id === request.existingNodeId);
      if (!existing) return;
      let node: AssetFlowNode;
      try {
        node = createGenerateNode(
          request.mediaType,
          request.position,
          request.mediaType === 'video' && request.videoMode
            ? { videoMode: request.videoMode }
            : undefined,
        );
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '节点输出参数无效',
        });
        return;
      }
      const connectionRequest =
        request.mediaType === 'video'
          ? {
              ...request,
              videoMode: request.videoMode ?? ('omni_reference' as const),
            }
          : request;
      const connection = buildConnectedGenerateNodeConnection(connectionRequest, node.id, existing);
      if (!commitConnection({ ...connection, selectedSourceIds: request.selectedSourceIds }, node))
        return;
      setNotice(
        nodePreferenceNoticeRef.current
          ? { kind: 'error', message: `节点已添加并连线；${nodePreferenceNoticeRef.current}` }
          : { kind: 'success', message: `${request.label}已创建并连线` },
      );
    },
    [commitConnection, createGenerateNode, handleAddSelectionGenerateNode, setNotice],
  );

  /**
   * 把分叉子节点和新建边写入同一条历史记录，并同步 nodesRef 以免立刻运行读到旧画布。
   * 父节点只取消选中，不改位置、尺寸或产物字段。新节点短暂抬升层级，避免被邻近节点挡住。
   * @param child 新建的子节点。
   * @param extraEdges 这次分叉新建的边。
   * @param parentId 来源节点 ID；子节点继承其分组，区域扩展与节点创建共用一次撤销。
   */
  const commitForkGraph = useCallback(
    (child: AssetFlowNode, extraEdges: FlowEdge[], parentId: string) => {
      rememberHistory();
      setSelectedGroupId(null);
      const elevatedChild = {
        ...child,
        selected: true,
        zIndex: getNextElevatedNodeZIndex(nodesRef.current),
      };
      recordOperationLog(authUser?.id, {
        category: 'canvas',
        action: '添加分叉节点',
        projectId: initialProject.id,
        nodeId: child.id,
        nodeIds: [child.id],
        nodeTypes: [child.data.mediaType],
        count: 1,
      });
      const nextNodes = [
        ...nodesRef.current.map((node) => (node.selected ? { ...node, selected: false } : node)),
        elevatedChild,
      ];
      const nextEdges = [...edgesRef.current, ...extraEdges];
      const sourceGroup = groupsRef.current.find((group) => group.nodeIds.includes(parentId));
      const nextGroups = sourceGroup
        ? assignNodeToGroup(groupsRef.current, child.id, sourceGroup.id).map((group) =>
            group.id === sourceGroup.id ? expandGroupToFitNode(group, elevatedChild) : group,
          )
        : groupsRef.current;
      nodesRef.current = nextNodes;
      edgesRef.current = nextEdges;
      groupsRef.current = nextGroups;
      setNodes(nextNodes);
      setGroups(nextGroups);
      setSelectedNodeId(child.id);
      setEdges(nextEdges);
      canvasDirtyRef.current = true;
    },
    [authUser?.id, initialProject.id, rememberHistory, setEdges, setNodes],
  );

  const updateNodeDataAndMarkDownstreamStale = useCallback(
    (nodeId: string, update: (data: AssetFlowNode['data']) => AssetFlowNode['data']) => {
      // 生成到新节点可能紧跟在参数修改后触发；只等 useEffect 同步 ref 会让保存和
      // 分叉读到上一帧的 parameters。这里以实时 ref 计算并立即回写，保证同一事件
      // 窗口内的运行入口与 React 展示状态使用同一份节点数据。
      const nextNodes = markDownstreamNodesStale(
        nodesRef.current.map((node) =>
          node.id === nodeId
            ? {
                ...node,
                data: {
                  ...update(node.data),
                  ...(node.data.mode !== 'source' ? { stale: true } : {}),
                },
              }
            : node,
        ),
        edgesRef.current,
        [nodeId],
      );
      nodesRef.current = nextNodes;
      setNodes(nextNodes);
    },
    [setNodes],
  );

  /** 显式选模型时同时补齐缺失参数并记忆本机偏好；已有节点参数与历史数据保留。 */
  const pruneIncompatibleTargetEdges = useCallback(
    (nodeId: string, nextData: AssetFlowNode['data']) => {
      const current = edgesRef.current;
      const next = current.filter((edge) => {
        if (edge.target !== nodeId) return true;
        const source = nodesRef.current.find((node) => node.id === edge.source);
        const target = nodesRef.current.find((node) => node.id === nodeId);
        if (!source || !target || !edge.sourceHandle || !edge.targetHandle) return false;
        return isPortConnectionAllowed(
          {
            id: source.id,
            type: source.data.mediaType,
            position: source.position,
            data: source.data,
          },
          edge.sourceHandle,
          {
            id: target.id,
            type: target.data.mediaType,
            position: target.position,
            data: nextData,
          },
          edge.targetHandle,
        );
      });
      if (next.length === current.length) return;
      edgesRef.current = next;
      setEdges(next);
    },
    [setEdges],
  );

  /** 修改指定或选中节点的视频模式，并按实时数据清理不兼容连线。 */
  const updateSelectedVideoMode = useCallback(
    (videoMode: VideoMode, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(targetNodeId, (data) => {
        const nextRefs =
          videoMode === 'first_frame'
            ? data.resourceRefs?.filter((ref) => ref.role !== 'lastFrame')
            : videoMode === 'text_to_video'
              ? data.resourceRefs?.filter(
                  (ref) => ref.role !== 'firstFrame' && ref.role !== 'lastFrame',
                )
              : data.resourceRefs;
        return {
          ...data,
          videoMode,
          ...(data.resourceRefs ? { resourceRefs: nextRefs } : {}),
        };
      });
      const current = nodesRef.current.find((node) => node.id === targetNodeId);
      if (current) {
        if (videoMode === 'first_frame' || videoMode === 'first_last_frame') {
          const updatedNodes = nodesRef.current.map((node) =>
            node.id === targetNodeId ? { ...node, data: { ...node.data, videoMode } } : node,
          );
          const promoted = promoteNodeVideoFrameResources(
            updatedNodes,
            edgesRef.current,
            assets,
            targetNodeId,
            videoMode,
          );
          nodesRef.current = promoted.nodes;
          edgesRef.current = promoted.edges;
          setNodes(promoted.nodes);
          setEdges(promoted.edges);
        }
        pruneIncompatibleTargetEdges(targetNodeId, { ...current.data, videoMode });
      }
    },
    [
      assets,
      pruneIncompatibleTargetEdges,
      rememberHistory,
      effectiveSelectedNodeId,
      setEdges,
      setNodes,
      updateNodeDataAndMarkDownstreamStale,
    ],
  );

  /** 按当前目录选择模型并保存账户偏好，目标节点数据在调用时读取。 */
  const updateSelectedModel = useCallback(
    ({ modelAlias, credentialId }: ModelSelection, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      const targetNode = nodesRef.current.find((node) => node.id === targetNodeId);
      if (!targetNode) return;
      /** 模型来源也参与身份匹配，避免同名模型在不同 Provider 间混用。 */
      const selection = {
        modelAlias: modelAlias.trim(),
        credentialId: modelAlias.trim() && credentialId ? credentialId : undefined,
      };
      const model = modelCatalog.find(
        (candidate) =>
          candidate.id === selection.modelAlias &&
          candidate.credentialId === selection.credentialId,
      );
      rememberHistory();
      canvasDirtyRef.current = true;
      const nextData = applyNodeGenerationDefaults(
        {
          ...targetNode.data,
          modelAlias: selection.modelAlias || undefined,
          credentialId: selection.credentialId,
        },
        model,
      );
      updateNodeDataAndMarkDownstreamStale(targetNodeId, () => nextData);
      if (
        nextData.mediaType !== 'video' ||
        (!isVideoUpscaleModel(targetNode.data.modelAlias) &&
          !isVideoUpscaleModel(nextData.modelAlias))
      ) {
        pruneIncompatibleTargetEdges(targetNodeId, nextData);
      }
      checkpointCanvasDraft();
      if (authUser && targetNode.data.mode !== 'source') {
        try {
          writeNodeModelPreference(
            authUser.id,
            targetNode.data.mediaType,
            targetNode.data.mode,
            selection,
          );
        } catch {
          setNotice({
            kind: 'error',
            message: '模型已选择，但无法保存本机偏好；请检查浏览器存储设置',
          });
        }
      }
    },
    [
      authUser,
      checkpointCanvasDraft,
      modelCatalog,
      pruneIncompatibleTargetEdges,
      rememberHistory,
      effectiveSelectedNodeId,
      updateNodeDataAndMarkDownstreamStale,
    ],
  );

  const updateNodeEnabled = useCallback(
    (nodeId: string, enabled: boolean) => {
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(nodeId, (data) => ({ ...data, enabled }));
    },
    [rememberHistory, updateNodeDataAndMarkDownstreamStale],
  );

  const updateCanvasCenterPosition = useCallback((position: { x: number; y: number }) => {
    canvasCenterPositionRef.current = position;
  }, []);

  /** 修改仍存在的选中节点的启用状态；没有选中节点时不操作。 */
  const updateSelectedEnabled = useCallback(
    (enabled: boolean) => {
      if (!effectiveSelectedNodeId) return;
      updateNodeEnabled(effectiveSelectedNodeId, enabled);
    },
    [effectiveSelectedNodeId, updateNodeEnabled],
  );

  /** 更新指定或选中节点的纯文本提示词，资料池独立保留。 */
  const updateSelectedPrompt = useCallback(
    (prompt: string, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      const connectedAssets = collectConnectedPromptAssets(
        targetNodeId,
        nodesRef.current,
        edgesRef.current,
        assets,
      );
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(targetNodeId, (data) => ({
        ...data,
        prompt: prompt || undefined,
        resourceRefs: retainNodeResourceReferences(
          data,
          { version: 1, blocks: [{ type: 'text', text: prompt }] },
          connectedAssets,
        ),
        // 仅提供纯文本的调用方（例如结果编辑）会显式替换结构化文档，
        // 避免旧提及继续作为实际执行来源。
        ...(data.promptDocument
          ? {
              promptDocument: {
                version: 1 as const,
                blocks: [{ type: 'text' as const, text: prompt }],
              },
            }
          : {}),
      }));
    },
    [assets, rememberHistory, effectiveSelectedNodeId, updateNodeDataAndMarkDownstreamStale],
  );

  /** 每次点击原子保存参考和连线；页外来源先按需补齐最新版本，错误保留当前图与添加模式。 */
  const handleAddNodeReference = useCallback(
    async (sourceId: string, targetId: string) => {
      const target = nodesRef.current.find((node) => node.id === targetId);
      if (target && isNodeBusy(targetId)) throw new Error('节点正在生成，请完成后再添加参考资源');
      const source = nodesRef.current.find((node) => node.id === sourceId);
      if (
        target?.data.mediaType === 'video' &&
        isVideoUpscaleModel(target.data.modelAlias) &&
        source &&
        source.data.mediaType !== 'video'
      ) {
        throw new Error('请选择要超分的视频节点');
      }
      const { readSignal } = runPollingLifecycleRef.current;
      const referenceAssets = source
        ? await ensureReferenceAssetVersions([source], assets, { signal: readSignal })
        : { assets, resolved: [] };
      if (readSignal?.aborted) return;
      if (referenceAssets.resolved.length > 0) upsertAssets(referenceAssets.resolved);
      const next = addNodeResourceReference(
        nodesRef.current,
        edgesRef.current,
        referenceAssets.assets,
        targetId,
        sourceId,
      );
      if (!next.changed) return;
      rememberHistory();
      nodesRef.current = next.nodes;
      edgesRef.current = next.edges;
      setNodes(next.nodes);
      setEdges(next.edges);
      canvasDirtyRef.current = true;
    },
    [assets, isNodeBusy, rememberHistory, setNodes, setEdges, upsertAssets],
  );

  /** 上传只保存独立资料；首帧/首尾帧模式下按槽位保存真实帧角色，整次操作共用一个画布撤销。 */
  const handleResourceAttach = useCallback(
    (asset: Asset, nodeId?: string, frameRole?: VideoFrameRole) => {
      const targetId = nodeId ?? effectiveSelectedNodeId;
      const target = nodesRef.current.find((node) => node.id === targetId);
      if (!target) throw new Error('节点已不存在，请重新打开编辑器');
      if (isNodeBusy(target.id)) throw new Error('节点正在生成，请完成后再添加参考资源');
      const effectiveFrameRole =
        frameRole ??
        resolveUploadedVideoFrameRole(target, nodesRef.current, edgesRef.current, assets, asset);
      if (effectiveFrameRole) {
        const next = setNodeVideoFrameResource(
          nodesRef.current,
          edgesRef.current,
          assets,
          target.id,
          effectiveFrameRole,
          asset,
        );
        if (!next.changed) return;
        rememberHistory();
        nodesRef.current = next.nodes;
        edgesRef.current = next.edges;
        setNodes(next.nodes);
        setEdges(next.edges);
        canvasDirtyRef.current = true;
        return;
      }
      const next = attachUploadedNodeResource(
        target,
        nodesRef.current,
        edgesRef.current,
        assets,
        asset,
      );
      if (!next.changed) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(target.id, () => next.data);
    },
    [
      assets,
      isNodeBusy,
      effectiveSelectedNodeId,
      rememberHistory,
      setNodes,
      setEdges,
      updateNodeDataAndMarkDownstreamStale,
    ],
  );

  /** 移除指定视频节点的显式首帧或尾帧槽位（兼容连线与独立上传图）。 */
  const handleClearVideoFrame = useCallback(
    (role: VideoFrameRole, nodeId?: string) => {
      const targetId = nodeId ?? effectiveSelectedNodeId;
      if (!targetId) throw new Error('节点已不存在，请重新打开编辑器');
      if (isNodeBusy(targetId)) throw new Error('节点正在生成，请完成后再移除帧图');
      const next = clearNodeVideoFrameResource(
        nodesRef.current,
        edgesRef.current,
        assets,
        targetId,
        role,
      );
      if (!next.changed) return;
      rememberHistory();
      nodesRef.current = next.nodes;
      edgesRef.current = next.edges;
      setNodes(next.nodes);
      setEdges(next.edges);
      canvasDirtyRef.current = true;
    },
    [assets, effectiveSelectedNodeId, isNodeBusy, rememberHistory, setNodes, setEdges],
  );

  /** 原子互换指定视频节点的首帧与尾帧。 */
  const handleSwapVideoFrames = useCallback(
    (nodeId?: string) => {
      const targetId = nodeId ?? effectiveSelectedNodeId;
      if (!targetId) throw new Error('节点已不存在，请重新打开编辑器');
      if (isNodeBusy(targetId)) throw new Error('节点正在生成，请完成后再互换首尾帧');
      const next = swapNodeVideoFrameResources(
        nodesRef.current,
        edgesRef.current,
        assets,
        targetId,
      );
      if (!next.changed) return;
      rememberHistory();
      nodesRef.current = next.nodes;
      edgesRef.current = next.edges;
      setNodes(next.nodes);
      setEdges(next.edges);
      canvasDirtyRef.current = true;
    },
    [assets, effectiveSelectedNodeId, isNodeBusy, rememberHistory, setNodes, setEdges],
  );

  /** 引用顺序沿既有 resourceRefs 持久化；正文、连线及素材版本不互换。 */
  const handleResourceReorder = useCallback(
    (resources: readonly NodeResourceIdentity[], nodeId?: string) => {
      const targetId = nodeId ?? effectiveSelectedNodeId;
      const target = nodesRef.current.find((node) => node.id === targetId);
      if (!target) throw new Error('节点已不存在，请重新打开编辑器');
      if (isNodeBusy(target.id)) throw new Error('节点正在生成，请完成后再排序');
      const data = reorderNodeResources(
        target,
        nodesRef.current,
        edgesRef.current,
        assets,
        resources,
      );
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(target.id, () => data);
    },
    [
      assets,
      isNodeBusy,
      effectiveSelectedNodeId,
      rememberHistory,
      updateNodeDataAndMarkDownstreamStale,
    ],
  );

  /** 移除指定版本的引用和连线，原文不变；整次操作共用一个画布撤销与保存。 */
  const handleResourceRemove = useCallback(
    (resource: NodeResourceIdentity, document: PromptDocument, nodeId?: string) => {
      const targetId = nodeId ?? effectiveSelectedNodeId;
      if (!targetId) throw new Error('节点已不存在，请重新打开编辑器');
      if (isNodeBusy(targetId)) throw new Error('节点正在生成，请完成后再移除引用');
      const next = removeNodeResourceReference(
        nodesRef.current,
        edgesRef.current,
        assets,
        targetId,
        resource,
        document,
      );
      if (!next.changed) return;
      rememberHistory();
      nodesRef.current = next.nodes;
      edgesRef.current = next.edges;
      setNodes(next.nodes);
      setEdges(next.edges);
      canvasDirtyRef.current = true;
    },
    [assets, effectiveSelectedNodeId, isNodeBusy, rememberHistory, setNodes, setEdges],
  );

  /** 原子保存复刻状态；分析POST必须等待此保存成功，才能恢复同一幂等请求。 */
  const updateVideoRecreation = useCallback(
    async (config: VideoRecreationConfig, nodeId: string) => {
      const current = nodesRef.current.find((candidate) => candidate.id === nodeId);
      if (
        (!current?.data.videoRecreation && !current?.data.videoRecreationDraft) ||
        !projectId ||
        isNodeBusy(nodeId)
      )
        throw new Error('复刻节点不可编辑，请稍后重试');
      if (
        current.data.videoRecreation &&
        (current.data.videoRecreation.source.assetId !== config.source.assetId ||
          current.data.videoRecreation.source.assetVersion !== config.source.assetVersion)
      )
        throw new Error('视频来源已变更，请重新打开复刻节点');
      const { videoRecreationDraft: _draft, ...next } = applyVideoRecreationConfig(
        current.data,
        config,
      );
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(nodeId, () => next);
      await saveCanvas();
    },
    [projectId, isNodeBusy, rememberHistory, saveCanvas, updateNodeDataAndMarkDownstreamStale],
  );

  /** 独立保存视频提示词的前段或后段。 */
  const updateVideoPromptAffix = useCallback(
    (side: 'prefix' | 'suffix', value: string, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      const current = nodesRef.current.find((node) => node.id === targetNodeId);
      if (current?.data.mediaType !== 'video') return;
      const field = side === 'prefix' ? 'videoPromptPrefix' : 'videoPromptSuffix';
      const nextValue = value.trim() ? value : undefined;
      if (current.data[field] === nextValue) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(targetNodeId, (data) => ({
        ...data,
        [field]: nextValue,
      }));
    },
    [effectiveSelectedNodeId, rememberHistory, updateNodeDataAndMarkDownstreamStale],
  );

  /** 保存结构化提示词，并同步维护旧节点仍读取的纯文本派生字段。 */
  const updateSelectedPromptDocument = useCallback(
    (document: PromptDocument, nodeId?: string, selection?: ResourceMentionSelection) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      const current = nodesRef.current.find((node) => node.id === targetNodeId);
      if (!current || (selection && isNodeBusy(targetNodeId))) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      const prompt = renderPromptDocument(document);
      const connectedAssets = collectConnectedPromptAssets(
        targetNodeId,
        nodesRef.current,
        edgesRef.current,
        assetsRef.current,
      );
      /** 恢复已有连线或编辑既有提及不会增加输入，不因此切换模式或剪掉原有连线。 */
      const attachedIdentities = new Set(
        (current.data.resourceRefs ?? [])
          .filter((reference) => reference.attached)
          .map((reference) => JSON.stringify([reference.assetId, reference.assetVersion])),
      );
      const hasNewResource = document.blocks.some(
        (block) =>
          block.type === 'mention' &&
          !current.data.promptDocument?.blocks.some(
            (existing) =>
              existing.type === 'mention' &&
              existing.assetId === block.assetId &&
              existing.assetVersion === block.assetVersion,
          ) &&
          !connectedAssets.some(
            (asset) => asset.id === block.assetId && asset.assetVersion === block.assetVersion,
          ) &&
          !attachedIdentities.has(JSON.stringify([block.assetId, block.assetVersion])),
      );
      const promoteOmni =
        current.data.mediaType === 'video' &&
        current.data.mode !== 'source' &&
        (!selection || !current.data.videoMode) &&
        hasNewResource &&
        !['omni_reference', 'video_edit', 'video_extend'].includes(current.data.videoMode ?? '');
      const attachedFrames = (current.data.resourceRefs ?? []).filter(
        (ref) => ref.attached && (ref.role === 'firstFrame' || ref.role === 'lastFrame'),
      );
      const nextData = {
        ...current.data,
        prompt: prompt || undefined,
        promptDocument: document,
        resourceRefs: retainNodeResourceReferences(current.data, document, connectedAssets),
        ...(promoteOmni ? { videoMode: 'omni_reference' as const } : {}),
      };
      // 只有用户在 @ 菜单里确认了具体资源才建线。普通编辑和旧文档回显不会补建节点。
      if (
        selection &&
        current.data.mode !== 'source' &&
        !current.data.imageEditSource &&
        !attachedFrames.some(
          (ref) =>
            ref.assetId === selection.mention.assetId &&
            ref.assetVersion === selection.mention.assetVersion &&
            ref.mediaType === selection.mention.mediaType,
        ) &&
        !connectedAssets.some(
          (input) =>
            input.id === selection.mention.assetId &&
            input.assetVersion === selection.mention.assetVersion &&
            input.mediaType === selection.mention.mediaType,
        )
      ) {
        try {
          if (deletedAssetIdsRef.current.has(selection.mention.assetId))
            throw new Error('该资源已被删除');
          const linked = connectSelectedMention(
            { ...current, data: nextData },
            nodesRef.current,
            edgesRef.current,
            assetsRef.current,
            selection,
            createNodeForAsset,
          );
          nodesRef.current = linked.nodes;
          edgesRef.current = linked.edges;
          setNodes(linked.nodes);
          setEdges(linked.edges);
          return;
        } catch (error) {
          // 保留刚编辑的正文，禁止在建线失败时留下孤立来源或改接其他版本。
          setNotice({
            kind: 'error',
            message:
              '已保留引用，无法自动连线：' +
              (error instanceof Error && error.name === 'Error'
                ? error.message
                : '请检查资源和连线后重试'),
          });
        }
      }
      updateNodeDataAndMarkDownstreamStale(targetNodeId, () => nextData);
      if (promoteOmni) pruneIncompatibleTargetEdges(targetNodeId, nextData);
    },
    [
      createNodeForAsset,
      isNodeBusy,
      pruneIncompatibleTargetEdges,
      rememberHistory,
      effectiveSelectedNodeId,
      setEdges,
      setNodes,
      setNotice,
      updateNodeDataAndMarkDownstreamStale,
    ],
  );

  /** 自动匹配命中画布其他节点时，单次撤销内先切换全能参考模式、关联来源连线，再保存文档。 */
  const handleApplyAutoMatchReferences = useCallback(
    (document: PromptDocument, sourceNodeIds: readonly string[], nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      const current = nodesRef.current.find((node) => node.id === targetNodeId);
      if (!current) return;
      rememberHistory();
      let nextNodes = nodesRef.current;
      let nextEdges = edgesRef.current;
      const promoteOmni =
        current.data.mediaType === 'video' &&
        current.data.mode !== 'source' &&
        !['omni_reference', 'video_edit', 'video_extend'].includes(current.data.videoMode ?? '');
      if (promoteOmni) {
        const promotedData: AssetFlowNode['data'] = {
          ...current.data,
          videoMode: 'omni_reference',
        };
        nextNodes = nextNodes.map((node) =>
          node.id === targetNodeId ? { ...node, data: promotedData } : node,
        );
        nextEdges = nextEdges.filter((edge) => {
          if (edge.target !== targetNodeId) return true;
          const source = nextNodes.find((node) => node.id === edge.source);
          const target = nextNodes.find((node) => node.id === targetNodeId);
          if (!source || !target || !edge.sourceHandle || !edge.targetHandle) return false;
          return isPortConnectionAllowed(
            {
              id: source.id,
              type: source.data.mediaType,
              position: source.position,
              data: source.data,
            },
            edge.sourceHandle,
            {
              id: target.id,
              type: target.data.mediaType,
              position: target.position,
              data: promotedData,
            },
            edge.targetHandle,
          );
        });
      }
      for (const sourceId of new Set(sourceNodeIds)) {
        if (nextEdges.some((edge) => edge.source === sourceId && edge.target === targetNodeId)) {
          continue;
        }
        try {
          const linked = addNodeResourceReference(
            nextNodes,
            nextEdges,
            assetsRef.current,
            targetNodeId,
            sourceId,
          );
          nextNodes = linked.nodes;
          nextEdges = linked.edges;
        } catch {
          // 单个来源无法连线（如循环或类型不兼容）时不阻断其余连线与正文引用保存。
        }
      }
      const prompt = renderPromptDocument(document);
      const nextConnected = collectConnectedPromptAssets(
        targetNodeId,
        nextNodes,
        nextEdges,
        assetsRef.current,
      );
      nextNodes = nextNodes.map((node) =>
        node.id === targetNodeId
          ? {
              ...node,
              data: {
                ...node.data,
                prompt: prompt || undefined,
                promptDocument: document,
                resourceRefs: retainNodeResourceReferences(node.data, document, nextConnected),
                ...(promoteOmni ? { videoMode: 'omni_reference' as const } : {}),
                ...(node.data.mode !== 'source' ? { stale: true } : {}),
              },
            }
          : node,
      );
      nextNodes = markDownstreamNodesStale(nextNodes, nextEdges, [targetNodeId]);
      nodesRef.current = nextNodes;
      edgesRef.current = nextEdges;
      setNodes(nextNodes);
      setEdges(nextEdges);
      canvasDirtyRef.current = true;
    },
    [effectiveSelectedNodeId, rememberHistory, setEdges, setNodes],
  );

  /** 按需读取并补齐页外手动上传画布来源节点的最新版本，供自动匹配重跑与建边使用。 */
  const handleResolveCanvasAssetVersions = useCallback(
    async (sourceNodeIds: readonly string[]): Promise<readonly Asset[]> => {
      const targetIds = new Set(sourceNodeIds);
      const sourceNodes = nodesRef.current.filter((node) => targetIds.has(node.id));
      const baseAssets = assetsRef.current;
      const { readSignal } = runPollingLifecycleRef.current;
      const resolved = await hydrateMissingReferenceAssetVersions(sourceNodes, baseAssets, {
        signal: readSignal,
      });
      readSignal?.throwIfAborted();
      if (resolved.length === 0) return baseAssets;
      const merged = new Map(baseAssets.map((asset) => [asset.id, asset]));
      for (const asset of resolved) merged.set(asset.id, asset);
      const nextAssets = [...merged.values()];
      assetsRef.current = nextAssets;
      upsertAssets(resolved);
      return nextAssets;
    },
    [upsertAssets],
  );

  /**
   * 同步连线别名与正文中的结构化引用，不追加文字或修改视频模式、连线和原资源。
   * 别名、引用和冻结版本共用一次撤销；不重建其它提及或覆盖同资源的自定义别名。
   * @param assetId 当前连线输入的资产身份。
   * @param name 节点内别名，去除首尾空白后为 1 至 160 字符。
   * @param nodeId 目标节点；省略时使用当前选中节点。
   * @throws 节点或连线已移除、身份/名称有歧义、格式非法或超出引用限制时拒绝保存。
   */
  const renameConnectedResource = useCallback(
    (assetId: string, name: string, nodeId?: string, assetVersion?: number) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      const current = nodesRef.current.find((node) => node.id === targetNodeId);
      if (!current) throw new Error('目标节点已不存在');
      const connectedAssets = collectConnectedPromptAssets(
        current.id,
        nodesRef.current,
        edgesRef.current,
        assets,
      );
      const candidates = connectedAssets.filter(
        (asset) =>
          asset.id === assetId &&
          (assetVersion === undefined || asset.assetVersion === assetVersion),
      );
      if (candidates.length > 1) throw new Error('连线资源包含多个版本，请先明确来源版本');
      const references = current.data.resourceRefs ?? [];
      const connected = candidates[0];
      if (connected?.versionUnavailable) {
        throw new Error('连线生成结果缺少明确版本，请等待来源结果恢复后再引用');
      }
      const documentMentions = (current.data.promptDocument?.blocks ?? []).filter(
        (block): block is PromptMention =>
          block.type === 'mention' &&
          block.assetId === assetId &&
          (assetVersion === undefined || block.assetVersion === assetVersion),
      );
      if (
        !connected &&
        assetVersion === undefined &&
        new Set(documentMentions.map((mention) => mention.assetVersion)).size > 1
      )
        throw new Error('引用资源包含多个版本，请先明确引用版本');
      const existingMention = documentMentions[0];
      const effectiveVersion =
        connected?.assetVersion ?? assetVersion ?? existingMention?.assetVersion;
      const sameIdentity = (item: { assetId: string; assetVersion?: number }) =>
        item.assetId === assetId && item.assetVersion === effectiveVersion;
      const sourceReferenceId =
        connected?.sourceNodeId && connected.assetVersion !== undefined
          ? `connected:source:${encodeURIComponent(connected.sourceNodeId)}:${encodeURIComponent(assetId)}`
          : undefined;
      const stripOrder = (id: string) => id.replace(/^(?:ordered:)+/u, '');
      const previous =
        (sourceReferenceId
          ? references.find((item) => stripOrder(item.id) === sourceReferenceId)
          : undefined) ??
        references.find(
          (item) => sameIdentity(item) && stripOrder(item.id) === `connected:${assetId}`,
        ) ??
        references.find((item) => sameIdentity(item)) ??
        (existingMention
          ? {
              id: `reference:${existingMention.mentionId}`,
              assetId,
              assetVersion: existingMention.assetVersion,
              mediaType: existingMention.mediaType,
              name: mentionDisplayName(existingMention),
              attached: true,
            }
          : undefined);
      if (!connected && !previous) throw new Error('连线资源已移除，请重新选择');
      if (
        references.some((item) => item !== previous && item.name === name && !sameIdentity(item)) ||
        connectedAssets.some(
          (asset) =>
            (asset.id !== assetId || asset.assetVersion !== effectiveVersion) &&
            (asset.referenceName ?? defaultResourceDisplayName(asset.name)) === name,
        )
      ) {
        throw new Error('这个名字已被其他资源占用');
      }
      const resource =
        connected ??
        (previous
          ? {
              id: previous.assetId,
              name: previous.name,
              mediaType: previous.mediaType,
              ...(previous.assetVersion !== undefined
                ? { assetVersion: previous.assetVersion }
                : {}),
              referenceName: previous.name,
            }
          : undefined);
      if (!resource) throw new Error('连线资源已移除，请重新选择');
      const parsed = nodeResourceRefSchema.safeParse({
        ...previous,
        id: previous?.id ?? sourceReferenceId ?? `connected:${assetId}`,
        assetId,
        mediaType: resource.mediaType,
        name,
        ...(effectiveVersion !== undefined ? { assetVersion: effectiveVersion } : {}),
      });
      if (!parsed.success) throw new Error('资源名称或引用身份无效，名称须为 1 至 160 字符');
      const reference = parsed.data;
      const document = renameConnectedPromptDocument(current.data, resource, reference.name);
      if (
        previous?.name === reference.name &&
        previous.assetId === reference.assetId &&
        previous.mediaType === reference.mediaType &&
        previous.assetVersion === reference.assetVersion &&
        !document
      )
        return;
      if (!references.some((item) => item.id === reference.id) && references.length >= 40)
        throw new Error('节点引用资源不能超过 40 个');
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(current.id, (data) => {
        const refs = data.resourceRefs ?? [];
        return {
          ...data,
          resourceRefs: refs.some((item) => item.id === reference.id)
            ? refs.map((item) => (item.id === reference.id ? { ...item, ...reference } : item))
            : [...refs, reference],
          ...(document
            ? { promptDocument: document, prompt: renderPromptDocument(document) || undefined }
            : {}),
        };
      });
    },
    [assets, rememberHistory, effectiveSelectedNodeId, updateNodeDataAndMarkDownstreamStale],
  );

  /** 替换指定或选中节点的参数，保留执行时最新的其余节点数据。 */
  const updateSelectedParameters = useCallback(
    (parameters: Record<string, unknown>, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(targetNodeId, (data) => ({
        ...data,
        parameters,
      }));
    },
    [rememberHistory, effectiveSelectedNodeId, updateNodeDataAndMarkDownstreamStale],
  );

  /** 保存单节点的素材编号语法覆盖；未选时恢复按模型家族自动匹配。 */
  const updateSelectedReferenceSyntax = useCallback(
    (value: VideoReferenceSyntax | undefined, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(targetNodeId, (data) => ({
        ...data,
        videoReferenceSyntax: value,
      }));
    },
    [rememberHistory, effectiveSelectedNodeId, updateNodeDataAndMarkDownstreamStale],
  );

  /** 仅保存 Skill 选择；实际提示词未改变时不把已有产物标记为过期。 */
  const updateSelectedPromptSkill = useCallback(
    (promptSkillId: string | undefined, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      const current = nodesRef.current.find((node) => node.id === targetNodeId);
      if (!current || current.data.promptSkillId === promptSkillId) return;
      rememberHistory();
      const next = nodesRef.current.map((node) =>
        node.id === targetNodeId ? { ...node, data: { ...node.data, promptSkillId } } : node,
      );
      nodesRef.current = next;
      setNodes(next);
      canvasDirtyRef.current = true;
    },
    [rememberHistory, effectiveSelectedNodeId, setNodes],
  );

  /** 保存节点的批量数量；非法值保留在编辑器中，不进入画布和运行请求。 */
  const updateSelectedGenerationCount = useCallback(
    (generationCount: number, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId || !isValidGenerationCount(generationCount)) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(targetNodeId, (data) => ({ ...data, generationCount }));
    },
    [rememberHistory, effectiveSelectedNodeId, updateNodeDataAndMarkDownstreamStale],
  );

  /** 只更新卡牌展示状态，保持节点尺寸及生成结果不变，并支持保存与撤销。 */
  const updateBatchExpanded = useCallback(
    (rootNodeId: string, expanded: boolean) => {
      rememberHistory();
      const next = nodesRef.current.map((node) =>
        node.id === rootNodeId
          ? { ...node, data: { ...node.data, generationBatchExpanded: expanded } }
          : node,
      );
      nodesRef.current = next;
      setNodes(next);
      canvasDirtyRef.current = true;
    },
    [rememberHistory, setNodes],
  );

  /** 更新完成动作；离开指定回填模式时清除原目标节点。 */
  const updateSelectedCompletionAction = useCallback(
    (completionAction: VideoCompletionAction, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(targetNodeId, (data) => ({
        ...data,
        completionAction,
        ...(completionAction === 'fill_designated_image_node'
          ? {}
          : { completionTargetNodeId: undefined }),
      }));
    },
    [rememberHistory, effectiveSelectedNodeId, updateNodeDataAndMarkDownstreamStale],
  );

  /** 更新指定或选中节点的回填目标，undefined 表示清除目标。 */
  const updateSelectedCompletionTarget = useCallback(
    (completionTargetNodeId: string | undefined, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(targetNodeId, (data) => ({
        ...data,
        completionTargetNodeId,
      }));
    },
    [rememberHistory, effectiveSelectedNodeId, updateNodeDataAndMarkDownstreamStale],
  );

  const updateSelectedLabel = useCallback(
    (nodeId: string, label: string) => {
      const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(nodeId, (data) => ({ ...data, label }));
      if (!sourceNode) return;
      const assetId = sourceNode.data.resultAsset?.assetId ?? sourceNode.data.assetId;
      if (!assetId) return;
      const sourceReferenceId = createConnectedResourceReferenceId(nodeId, assetId);
      const oldName = sourceNode.data.label.trim().slice(0, 160).trimEnd();
      const oldDefaultName = defaultResourceDisplayName(sourceNode.data.label);
      const newName = label.trim().slice(0, 160).trimEnd();
      const renamedNodes = nodesRef.current;
      const nextNodes = renamedNodes.map((node) => {
        const refs = node.data.resourceRefs;
        if (!refs?.length || node.id === nodeId) return node;
        const video = node.data.mediaType === 'video';
        const name = video ? newName : label;
        if (!name) return node;
        const updated = refs.map((ref) => {
          if (ref.id.replace(/^(?:ordered:)+/u, '') !== sourceReferenceId || ref.name === name)
            return ref;
          // 手动边的文件名回退留在展示层；已绑定的默认名按改名前的标题判断，
          // 添加参考资料时可能去掉了标题的扩展名。不同的独立别名不能被覆盖。
          if (video && ref.name !== oldName && !(ref.attached && ref.name === oldDefaultName))
            return ref;
          return { ...ref, name };
        });
        return updated.some((ref, index) => ref !== refs[index])
          ? { ...node, data: { ...node.data, resourceRefs: updated } }
          : node;
      });
      if (nextNodes.some((node, index) => node !== renamedNodes[index])) {
        nodesRef.current = nextNodes;
        setNodes(nextNodes);
      }
    },
    [rememberHistory, updateNodeDataAndMarkDownstreamStale, setNodes],
  );

  /** 显式修改推理强度时移除历史参数别名；空值清除配置，并标记下游结果过期。 */
  const updateSelectedInferenceStrength = useCallback(
    (inferenceStrength: InferenceStrength, nodeId?: string) => {
      const targetNodeId = nodeId ?? effectiveSelectedNodeId;
      if (!targetNodeId) return;
      rememberHistory();
      canvasDirtyRef.current = true;
      updateNodeDataAndMarkDownstreamStale(targetNodeId, (data) => {
        const nextData = { ...data, inferenceStrength: inferenceStrength || undefined };
        if (
          data.parameters &&
          (Object.hasOwn(data.parameters, 'inferenceStrength') ||
            Object.hasOwn(data.parameters, 'reasoning_effort'))
        ) {
          const parameters = { ...data.parameters };
          delete parameters.inferenceStrength;
          delete parameters.reasoning_effort;
          return { ...nextData, parameters };
        }
        return nextData;
      });
    },
    [rememberHistory, effectiveSelectedNodeId, updateNodeDataAndMarkDownstreamStale],
  );

  /** 检查同一账号其他项目（包括归档和隐藏工作台）是否仍引用候选资产。 */
  const findCrossProjectAssetReferences = useCallback(
    async (assetIds: readonly string[], signal?: AbortSignal): Promise<Set<string>> => {
      const candidates = [...new Set(assetIds)];
      const shared = new Set<string>();
      if (!authUser || candidates.length === 0) return new Set(candidates);
      const authGeneration = getAuthSessionGeneration();
      const projectsResponse = await apiFetch(
        `${API_BASE_URL}/v1/projects?includeArchived=true&includeInternal=true`,
        { signal },
        { expectedAuthGeneration: authGeneration },
      );
      signal?.throwIfAborted();
      const projectResult = (await projectsResponse.json().catch(() => ({}))) as {
        projects?: Array<{ id: string }>;
      };
      if (!projectsResponse.ok || !Array.isArray(projectResult.projects))
        throw new Error('无法核对其他项目中的资源引用');

      const otherProjectIds = projectResult.projects
        .map((project) => project.id)
        .filter((id) => id && id !== initialProject.id);
      for (let index = 0; index < otherProjectIds.length; index += 4) {
        signal?.throwIfAborted();
        const batch = otherProjectIds.slice(index, index + 4);
        const responses = await Promise.all(
          batch.map(async (id) => {
            const response = await apiFetch(
              `${API_BASE_URL}/v1/projects/${encodeURIComponent(id)}/canvas`,
              { signal },
              { expectedAuthGeneration: authGeneration },
            );
            signal?.throwIfAborted();
            const result = (await response.json().catch(() => ({}))) as {
              canvas?: { nodes?: unknown };
            };
            if (!response.ok || !Array.isArray(result.canvas?.nodes))
              throw new Error('无法核对其他项目中的资源引用');
            return result.canvas.nodes as AssetFlowNode[];
          }),
        );
        if (authGeneration !== getAuthSessionGeneration()) throw new AuthSessionChangedError();
        for (const canvasNodes of responses) {
          const referenced = collectCanvasReferencedAssetIds(canvasNodes);
          for (const assetId of candidates) if (referenced.has(assetId)) shared.add(assetId);
        }
        // 已确认整批素材都需要保留，后续项目不再影响决定。
        if (shared.size === candidates.length) break;
      }
      if (authGeneration !== getAuthSessionGeneration()) throw new AuthSessionChangedError();
      return shared;
    },
    [authUser, initialProject.id],
  );

  /** 删除节点和关联连线；无其他引用的节点资产永久删除，已删资产不会随画布撤销恢复。 */
  const deleteCanvasSelection = useCallback(
    async (nodeIds?: readonly string[]) => {
      const requestedNodeIds = new Set(
        nodeIds ?? nodesRef.current.filter((node) => node.selected).map((node) => node.id),
      );
      const blockedNodes = nodesRef.current.filter(
        (node) => requestedNodeIds.has(node.id) && isNodeBusy(node.id),
      );
      const selectedNodeIds = new Set(
        [...requestedNodeIds].filter((nodeId) => !blockedNodes.some((node) => node.id === nodeId)),
      );
      const selectedEdgeIds = new Set(
        nodeIds ? [] : edgesRef.current.filter((edge) => edge.selected).map((edge) => edge.id),
      );
      if (selectedNodeIds.size === 0 && selectedEdgeIds.size === 0) {
        if (blockedNodes.length === 0) return false;
        setNotice({
          kind: 'error',
          message: `${blockedNodes.map((node) => `「${node.data.label || node.id}」`).join('、')}正在运行或保存，暂不能删除。`,
        });
        return true;
      }
      if (selectedNodeIds.size === 0) {
        const prepared = prepareManualEdgeDisconnect(selectedEdgeIds);
        if (!prepared.ok) {
          setNotice({ kind: 'error', message: prepared.message });
          return true;
        }
        if (!prepared.result.changed) return true;
        rememberHistory();
        nodesRef.current = prepared.result.nodes;
        const remainingEdges = prepared.result.edges;
        edgesRef.current = remainingEdges;
        setNodes(prepared.result.nodes);
        setEdges(remainingEdges);
        canvasDirtyRef.current = true;
        return true;
      }
      const removableNodes = nodesRef.current.filter((node) => selectedNodeIds.has(node.id));
      const edgesToDisconnect = collectDeletionDisconnectEdgeIds(
        edgesRef.current,
        selectedNodeIds,
        selectedEdgeIds,
      );
      const prepared = prepareManualEdgeDisconnect(edgesToDisconnect);
      if (!prepared.ok) {
        setNotice({ kind: 'error', message: prepared.message });
        return true;
      }
      const remainingNodes = prepared.result.nodes.filter((node) => !selectedNodeIds.has(node.id));
      const remainingEdges = prepared.result.edges.filter(
        (edge) => !selectedNodeIds.has(edge.source) && !selectedNodeIds.has(edge.target),
      );
      const remainingGroups = pruneGroupMembers(
        groupsRef.current,
        remainingNodes.map((node) => node.id),
      );
      const removedEdgeCount = edgesRef.current.length - remainingEdges.length;
      const assetCleanup = collectDeletableNodeAssets(
        removableNodes,
        nodesRef.current,
        nodeHistoricalAssetIdsRef.current,
        assetsRef.current,
      );
      let deletedAssetIds: string[] = [];
      let retainedGeneratedCount = assetCleanup.retainedGeneratedAssetIds.length;
      const retainedAssetIds = new Set(assetCleanup.sharedAssetIds);
      if (assetCleanup.deletableAssetIds.length > 0) {
        if (!authUser || !projectId) {
          for (const assetId of assetCleanup.deletableAssetIds) retainedAssetIds.add(assetId);
        } else {
          const lifecycle = runPollingLifecycleRef.current;
          try {
            const crossProjectShared = await findCrossProjectAssetReferences(
              assetCleanup.deletableAssetIds,
              lifecycle.readSignal,
            );
            if (!lifecycle.active) return true;
            for (const assetId of crossProjectShared) retainedAssetIds.add(assetId);
            const safeAssetIds = assetCleanup.deletableAssetIds.filter(
              (assetId) => !crossProjectShared.has(assetId),
            );
            if (safeAssetIds.length > 0) {
              deletedAssetIds = await permanentlyDeleteAssetIds(safeAssetIds, {
                uploadsOnly: true,
              });
              if (!lifecycle.active) return true;
              for (const assetId of safeAssetIds) {
                if (!deletedAssetIds.includes(assetId)) retainedGeneratedCount += 1;
              }
            }
          } catch (error) {
            if (!lifecycle.active) return true;
            setNotice({
              kind: 'error',
              message:
                error instanceof Error
                  ? `资源引用核对或删除失败，画布节点未删除：${error.message}`
                  : '资源引用核对或删除失败，画布节点未删除',
            });
            return true;
          }
        }
      }
      if (deletedAssetIds.length > 0) historyRef.current.discardNodeIds(selectedNodeIds);
      else rememberHistory();
      recordOperationLog(authUser?.id, {
        category: 'canvas',
        action: '删除节点',
        projectId: initialProject.id,
        nodeIds: removableNodes.map((node) => node.id),
        nodeTypes: removableNodes.map((node) => node.data.mediaType),
        count: removableNodes.length,
      });
      nodesRef.current = remainingNodes;
      edgesRef.current = remainingEdges;
      groupsRef.current = remainingGroups;
      for (const nodeId of selectedNodeIds) {
        nodeHistoricalAssetIdsRef.current.delete(nodeId);
      }
      setNodes(remainingNodes);
      setEdges(remainingEdges);
      setGroups(remainingGroups);
      setSelectedNodeId((current) => (current && selectedNodeIds.has(current) ? null : current));
      if (promptDialogRef.current && selectedNodeIds.has(promptDialogRef.current.nodeId)) {
        promptRequestRef.current += 1;
        setPromptDialog(undefined);
      }
      canvasDirtyRef.current = true;
      const skipped = blockedNodes.length
        ? `运行中或保存中的节点未删除：${blockedNodes.map((node) => `「${node.data.label || node.id}」`).join('、')}。`
        : '';
      setNotice({
        kind: blockedNodes.length > 0 ? 'error' : 'success',
        message: `已从画布移除 ${removableNodes.length} 个节点及 ${removedEdgeCount} 条关联连线。${deletedAssetIds.length > 0 ? ` 已从资源库和本地清理 ${deletedAssetIds.length} 项上传文件，相关节点不能通过撤销恢复。` : ''}${retainedGeneratedCount > 0 ? ` ${retainedGeneratedCount} 项生成资源保留 21 天，可在左侧素材库找回。` : ''}${retainedAssetIds.size > 0 ? ` 保留 ${retainedAssetIds.size} 项仍被其他节点或项目引用的上传文件。` : ''}${skipped}`,
      });
      return true;
    },
    [
      authUser?.id,
      initialProject.id,
      isNodeBusy,
      authUser,
      projectId,
      findCrossProjectAssetReferences,
      permanentlyDeleteAssetIds,
      rememberHistory,
      setEdges,
      setGroups,
      setNodes,
      setNotice,
      prepareManualEdgeDisconnect,
    ],
  );

  /** 直接删除分组及组内全部节点与关联连线（不弹窗、不销毁已入库资产，支持撤销）。 */
  const deleteGroup = useCallback(
    (groupId: string) => {
      const group = groupsRef.current.find((candidate) => candidate.id === groupId);
      if (!group) return;
      const memberIdSet = new Set(group.nodeIds);
      const memberNodes = nodesRef.current.filter((node) => memberIdSet.has(node.id));
      const blockedNodes = memberNodes.filter((node) => isNodeBusy(node.id));
      if (blockedNodes.length > 0) {
        setNotice({
          kind: 'error',
          message: `${blockedNodes.map((node) => `「${node.data.label || node.id}」`).join('、')}正在运行或保存，暂不能删除分组。`,
        });
        return;
      }
      const edgesToDisconnect = collectDeletionDisconnectEdgeIds(edgesRef.current, memberIdSet);
      const prepared = prepareManualEdgeDisconnect(edgesToDisconnect);
      if (!prepared.ok) {
        setNotice({ kind: 'error', message: prepared.message });
        return;
      }
      rememberHistory();
      if (memberNodes.length > 0) {
        recordOperationLog(authUser?.id, {
          category: 'canvas',
          action: '删除节点',
          projectId: initialProject.id,
          nodeIds: memberNodes.map((node) => node.id),
          nodeTypes: memberNodes.map((node) => node.data.mediaType),
          count: memberNodes.length,
        });
      }
      const remainingNodes = prepared.result.nodes.filter((node) => !memberIdSet.has(node.id));
      const remainingEdges = prepared.result.edges.filter(
        (edge) => !memberIdSet.has(edge.source) && !memberIdSet.has(edge.target),
      );
      const remainingGroups = pruneGroupMembers(
        groupsRef.current.filter((candidate) => candidate.id !== group.id),
        remainingNodes.map((node) => node.id),
      );
      nodesRef.current = remainingNodes;
      edgesRef.current = remainingEdges;
      groupsRef.current = remainingGroups;
      for (const nodeId of memberIdSet) {
        nodeHistoricalAssetIdsRef.current.delete(nodeId);
      }
      setNodes(remainingNodes);
      setEdges(remainingEdges);
      setGroups(remainingGroups);
      setSelectedNodeId((current) => (current && memberIdSet.has(current) ? null : current));
      setSelectedGroupId((current) => (current === group.id ? null : current));
      if (promptDialogRef.current && memberIdSet.has(promptDialogRef.current.nodeId)) {
        promptRequestRef.current += 1;
        setPromptDialog(undefined);
      }
      canvasDirtyRef.current = true;
      setNotice({
        kind: 'success',
        message: `已删除分组「${group.name}」（含 ${memberNodes.length} 个节点），可通过撤销恢复。`,
      });
    },
    [
      authUser?.id,
      initialProject.id,
      isNodeBusy,
      prepareManualEdgeDisconnect,
      rememberHistory,
      setEdges,
      setGroups,
      setNodes,
      setNotice,
    ],
  );

  const pasteClipboardIntoCanvas = useCallback(
    (
      clipboard: CanvasClipboard,
      action: '粘贴节点' | '复制节点',
      preservedCredentials?: ReadonlyMap<string, string>,
    ) => {
      if (clipboard.nodes.length === 0) return;
      const pasted = pasteCanvasClipboard(clipboard);
      const occupiedLabels = new Set(nodesRef.current.map((candidate) => candidate.data.label));
      // 剪贴板不携带 URL 或凭据；按当前项目资产恢复预览，并递增节点名称、保留/唯一补齐有效分组凭据。
      const hydratedNodes = pasted.nodes.map((node, index) => {
        const nextLabel = createIncrementedNodeLabel(node.data.label, occupiedLabels);
        occupiedLabels.add(nextLabel);
        const sourceNodeId = clipboard.nodes[index]?.id ?? '';
        const preferredCredentialId = preservedCredentials?.get(sourceNodeId)?.trim();
        let nextCredentialId = node.data.credentialId;
        if (
          preferredCredentialId &&
          (modelCatalog.length === 0 ||
            !node.data.modelAlias ||
            resolveCatalogCredentialIdForSelection(
              modelCatalog,
              node.data.mediaType,
              node.data.modelAlias,
              preferredCredentialId,
            ) === preferredCredentialId)
        ) {
          nextCredentialId = preferredCredentialId;
        } else if (!nextCredentialId && node.data.modelAlias) {
          nextCredentialId = resolveCatalogCredentialIdForSelection(
            modelCatalog,
            node.data.mediaType,
            node.data.modelAlias,
          );
        }
        const assetId = node.data.assetId;
        const asset = assetId ? assets.find((candidate) => candidate.id === assetId) : undefined;
        return {
          ...node,
          data: {
            ...node.data,
            label: nextLabel,
            ...(nextCredentialId ? { credentialId: nextCredentialId } : {}),
            ...(asset ? { contentUrl: asset.contentUrl, mimeType: asset.mimeType } : {}),
          },
        };
      });
      rememberHistory();
      recordOperationLog(authUser?.id, {
        category: 'canvas',
        action,
        projectId: initialProject.id,
        nodeIds: hydratedNodes.map((node) => node.id),
        nodeTypes: hydratedNodes.map((node) => node.data.mediaType),
        count: hydratedNodes.length,
      });
      const nextNodes = [
        ...nodesRef.current.map((node) => (node.selected ? { ...node, selected: false } : node)),
        ...hydratedNodes,
      ];
      nodesRef.current = nextNodes;
      setNodes(nextNodes);
      // 整组复制会重建组与成员 ID；只复制部分成员时剪贴板不携带悬空归属。
      const pastedGroups = pasted.groups ?? [];
      if (pastedGroups.length > 0) {
        setGroups((currentGroups) =>
          normalizeCanvasGroups(
            [...currentGroups, ...pastedGroups],
            nextNodes.map((node) => node.id),
          ),
        );
      }
      setEdges((current) => [...current, ...pasted.edges]);
      setSelectedGroupId(null);
      setSelectedNodeId(hydratedNodes[0]?.id ?? null);
      canvasDirtyRef.current = true;
    },
    [assets, authUser?.id, initialProject.id, modelCatalog, rememberHistory, setEdges, setNodes],
  );

  const duplicateCanvasNode = useCallback(
    (nodeId: string) => {
      const currentNodes = nodesRef.current;
      const node = currentNodes.find((candidate) => candidate.id === nodeId);
      if (!node) return;
      const nodeIds = new Set(currentNodes.map((candidate) => candidate.id));
      const preservedCredentials = new Map<string, string>();
      if (typeof node.data.credentialId === 'string' && node.data.credentialId.trim()) {
        preservedCredentials.set(node.id, node.data.credentialId.trim());
      }
      // 画布内复制可引用原来源节点，系统剪贴板仍只携带选区内的边。
      const incomingEdges = edgesRef.current
        .filter(
          (edge) => edge.target === nodeId && edge.source !== nodeId && nodeIds.has(edge.source),
        )
        .map((edge) => ({ ...edge, selected: false }));
      const clipboard = copyCanvasSelection([node], [], nodeId);
      pasteClipboardIntoCanvas(
        { ...clipboard, edges: incomingEdges },
        '复制节点',
        preservedCredentials,
      );
    },
    [pasteClipboardIntoCanvas],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeKeyboardEvent(event)) return;
      const command = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();

      if (key === 'delete' || key === 'backspace') {
        const target = event.target instanceof Element ? event.target : null;
        const isInsideCanvas = Boolean(target?.closest('.canvas-area'));
        const isEditable = Boolean(
          (target instanceof HTMLElement && target.isContentEditable) ||
          target?.closest(
            'input, textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"]',
          ),
        );
        if (
          isEditable ||
          target?.closest('[role="dialog"], .ant-modal') ||
          (isCanvasShortcutTarget(event.target) && !isInsideCanvas)
        )
          return;
        const hasCanvasSelection =
          nodesRef.current.some((node) => node.selected) ||
          edgesRef.current.some((edge) => edge.selected);
        if (!hasCanvasSelection) return;
        void deleteCanvasSelection();
        event.preventDefault();
        return;
      }

      // 保存是全局画布命令，即使焦点在输入控件中也应保留 Ctrl/Cmd+S。
      if (command && key === 's') {
        event.preventDefault();
        void saveCanvas().catch((error: unknown) => {
          if (awaitingRemoteCanvasRef.current) return;
          if (!(error instanceof Error && error.message === CANVAS_SAVE_NETWORK_ERROR))
            setSaveState('保存失败');
          setNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : '画布保存失败',
          });
        });
        return;
      }

      if (isCanvasShortcutTarget(event.target) || shouldUseNativeTextShortcut(event)) return;

      if (command && key === 'a') {
        if (nodesRef.current.length === 0) return;
        event.preventDefault();
        setNodes((current) => {
          const next = current.map((node) => (node.selected ? node : { ...node, selected: true }));
          return next.every((node, index) => node === current[index]) ? current : next;
        });
        return;
      }
      if (command && key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redoCanvas();
        else undoCanvas();
        return;
      }
      if (command && key === 'y') {
        event.preventDefault();
        redoCanvas();
        return;
      }
      if (command && key === 'c') {
        const selectedGroup = groupsRef.current.find((group) => group.id === selectedGroupId);
        const sourceNodes = selectedGroup
          ? nodesRef.current.map((node) => ({
              ...node,
              selected: selectedGroup.nodeIds.includes(node.id),
            }))
          : nodesRef.current;
        const clipboard = copyCanvasSelection(
          sourceNodes,
          edgesRef.current,
          selectedNode?.id,
          groupsRef.current,
        );
        if (clipboard.nodes.length === 0) return;
        event.preventDefault();
        const credentialByNodeId = new Map<string, string>();
        const sourceNodeById = new Map(sourceNodes.map((node) => [node.id, node]));
        for (const copiedNode of clipboard.nodes) {
          const originalCred = sourceNodeById.get(copiedNode.id)?.data.credentialId;
          if (typeof originalCred === 'string' && originalCred.trim()) {
            credentialByNodeId.set(copiedNode.id, originalCred.trim());
          }
        }
        clipboardRef.current = {
          clipboard,
          authUserId: authUser?.id,
          credentialByNodeId,
        };
        const writeText = window.navigator.clipboard?.writeText;
        if (writeText) {
          void writeText
            .call(window.navigator.clipboard, serializeCanvasClipboard(clipboard))
            .catch(() => undefined);
        }
        return;
      }
      if (command && key === 'v') {
        event.preventDefault();
        void (async () => {
          const saved = clipboardRef.current;
          let clipboard = saved?.clipboard ?? null;
          const readText = window.navigator.clipboard?.readText;
          if (readText) {
            try {
              const parsed = parseCanvasClipboard(await readText.call(window.navigator.clipboard));
              if (parsed) clipboard = parsed;
            } catch {
              // Browser clipboard permissions are optional; use the in-memory fallback.
            }
          }
          if (!clipboard) return;
          const matchesSaved =
            Boolean(saved) &&
            saved!.authUserId === authUser?.id &&
            saved!.clipboard.nodes.length === clipboard.nodes.length &&
            saved!.clipboard.nodes.every((node, index) => node.id === clipboard!.nodes[index]?.id);
          pasteClipboardIntoCanvas(
            clipboard,
            '粘贴节点',
            matchesSaved ? saved!.credentialByNodeId : undefined,
          );
        })();
        return;
      }
      return;
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    authUser?.id,
    deleteCanvasSelection,
    pasteClipboardIntoCanvas,
    redoCanvas,
    saveCanvas,
    selectedNode,
    selectedGroupId,
    setNodes,
    undoCanvas,
  ]);

  const updateRunBatch = useCallback(
    (
      updates: readonly { nodeId: string; incoming: RunUpdate }[],
      origin: 'live' | 'restore' | 'submitted',
    ) => {
      if (!updates.length) return;
      let records = runRecordsRef.current;
      const changes: CanvasRunChange[] = [];
      const byId =
        updates.length > 1 ? new Map(nodesRef.current.map((node) => [node.id, node])) : undefined;
      const lookup = (id: string) =>
        byId ? byId.get(id) : nodesRef.current.find((node) => node.id === id);
      let refreshAssets = false;
      let refreshCanvas = false;
      let refreshCredits = false;
      for (const { nodeId, incoming } of updates) {
        const currentRun = records[nodeId];
        if (!shouldApplyRunUpdate(currentRun, incoming)) {
          // SSE 可能先于提交响应到达。此时旧响应只用于确认该运行由本页发起。
          if (
            origin === 'submitted' &&
            currentRun?.id === incoming.id &&
            currentRun.status === 'succeeded'
          ) {
            playCompletionSound(currentRun.id);
          }
          continue;
        }
        const run = mergeRunUpdate(currentRun, incoming);
        if (!run) continue;
        if (origin !== 'submitted' && currentRun && !hasRunRecordChanged(currentRun, run, nodeId)) {
          const currentNode = lookup(nodeId);
          if (
            currentNode &&
            currentNode.data.runId === run.id &&
            currentNode.data.runStatus === run.status &&
            currentNode.data.runProgress === run.progress
          ) {
            pendingRunUpdateRef.current.delete(nodeId);
            continue;
          }
        }
        const upstreamTaskId = upstreamTaskIdForRun(run);
        const runOutputAssetIds = [
          run.result?.asset?.assetId,
          ...(run.result?.imageAssets ?? []).map((item) => item.assetId),
        ].filter((assetId): assetId is string => Boolean(assetId?.trim()));
        if (runOutputAssetIds.length > 0) {
          let bucket = nodeHistoricalAssetIdsRef.current.get(nodeId);
          if (!bucket) {
            bucket = new Set<string>();
            nodeHistoricalAssetIdsRef.current.set(nodeId, bucket);
          }
          for (const assetId of runOutputAssetIds) bucket.add(assetId.trim());
        }
        if (records === runRecordsRef.current)
          records = Object.assign(Object.create(null), records);
        records[nodeId] = run;
        pendingRunUpdateRef.current.delete(nodeId);
        // 连接和重连时 SSE 都会回放历史。只提示本页提交成功或同一运行从进行中转为成功。
        if (
          run.status === 'succeeded' &&
          (origin === 'submitted' ||
            (origin === 'live' &&
              currentRun?.id === run.id &&
              isActiveRunStatus(currentRun.status))) &&
          lookup(nodeId)
        ) {
          playCompletionSound(run.id);
        }
        // 只有本次实时收到的完成事件才交给画布判断是否需要提示；恢复历史运行时不打扰用户。
        if (
          origin === 'live' &&
          run.status === 'succeeded' &&
          currentRun !== undefined &&
          isActiveRunStatus(currentRun.status)
        ) {
          const label = lookup(nodeId)?.data.label.trim() || '节点';
          setFocusOfferRequest((previous) => ({
            nodeId,
            label,
            requestId: (previous?.requestId ?? 0) + 1,
          }));
        }
        if (
          origin === 'live' &&
          currentRun !== undefined &&
          isActiveRunStatus(currentRun.status) &&
          !isActiveRunStatus(run.status)
        ) {
          refreshCredits = true;
        }
        if (
          run.status === 'failed' &&
          run.error &&
          run.providerJob?.payload?.refundStatus &&
          (currentRun?.status !== 'failed' || currentRun.error !== run.error)
        ) {
          setNotice({ kind: 'error', message: run.error });
        }
        if (isActiveRunStatus(run.status)) {
          const currentControl = nodeRunControlStore.getSnapshot(nodeId);
          nodeRunControlStore.set(nodeId, {
            stoppable: videoRunCanStillStop(run, lookup(nodeId)),
            stopRequested: currentControl.stopRequested || run.status === 'cancel_requested',
            submitting: false,
          });
        } else if (!nodeRunOperationByNodeRef.current.has(nodeId)) {
          nodeRunControlStore.clear(nodeId);
        }
        // 服务端受理新运行即解绑旧结果的展示关联：节点当前输出只跟随最新运行，失败、取消、进行中
        // 都表示旧结果不再作为当前输出展示。资产版本与历史运行结果仍保留在资产库和运行记录中。
        const resultAsset = run.status === 'succeeded' ? run.result?.asset : undefined;
        const isNewRun = currentRun?.id !== run.id;
        const resultAssetKey = resultAsset
          ? `${resultAsset.assetId}:${resultAsset.version ?? 0}:${resultAsset.contentUrl ?? ''}`
          : undefined;
        if (resultAssetKey && !refreshedResultAssetKeysRef.current.has(resultAssetKey)) {
          refreshedResultAssetKeysRef.current.add(resultAssetKey);
          refreshAssets = true;
          // 多图节点由 Worker 同事务创建。只读新修订，沿用现有本地编辑冲突保护。
          if (origin !== 'restore' && run.result?.imageAssets?.length) refreshCanvas = true;
        }
        changes.push({ nodeId, run, upstreamTaskId, isNewRun });
      }
      if (!changes.length) return;
      runRecordsRef.current = records;
      for (const { nodeId, run } of changes) {
        if (!isActiveRunStatus(run.status)) runWaitersRef.current.get(run.id)?.();
        if (isTerminalRun(run)) {
          nodeRunOperationByNodeRef.current.get(nodeId)?.terminalListeners?.get(nodeId)?.(run);
        }
      }
      setRunRecords(records);
      if (refreshCredits) accountActionsRef.current?.onRefreshCredits?.();
      if (refreshAssets) {
        deferredAssetRefreshRef.current = document.visibilityState === 'hidden';
        if (!deferredAssetRefreshRef.current) void loadAssets();
      }
      if (refreshCanvas) void synchronizeRemoteCanvas();
      setNodes((current) => {
        const next = applyCanvasRunBatch(
          current,
          edgesRef.current,
          changes,
          canvasDirtyRef.current,
        );
        if (next.dirty) canvasDirtyRef.current = true;
        return next.nodes;
      });
    },
    [loadAssets, nodeRunControlStore, playCompletionSound, setNodes, synchronizeRemoteCanvas],
  );

  const updateNodeRunState = useCallback(
    (nodeId: string, incoming: RunUpdate, origin: 'live' | 'submitted' = 'live') =>
      updateRunBatch([{ nodeId, incoming }], origin),
    [updateRunBatch],
  );

  /**
   * 请求取消一个已经确认属于目标节点的 Run。服务端会再次校验项目权限。
   * @param run 已知 Run；targetNodeId 必须与节点一致，避免误取消其它运行。
   * @param nodeId 该操作的目标节点。
   * @returns 服务端返回的 cancel_requested/cancelled 运行记录。
   */
  const cancelKnownRun = useCallback(
    async (run: RunRecord, nodeId: string, operation: NodeRunOperation) => {
      if (!isOperationCurrent(operation)) return undefined;
      if (run.targetNodeId !== nodeId || run.projectId !== operation.projectId)
        throw new Error('运行目标与节点不一致，已拒绝停止');
      const currentRun = runRecordsRef.current[nodeId];
      const latestRun = currentRun?.id === run.id ? currentRun : run;
      if (latestRun.status === 'cancel_requested' || !isActiveRunStatus(latestRun.status)) {
        operation.runs.set(nodeId, latestRun);
        return latestRun;
      }
      const response = await apiFetch(
        `${API_BASE_URL}/v1/runs/${encodeURIComponent(latestRun.id)}/cancel`,
        {
          method: 'POST',
        },
        { expectedAuthGeneration: operation.authGeneration },
      );
      const result = (await response.json().catch(() => ({}))) as {
        run?: RunRecord;
        error?: string;
      };
      if (!isOperationCurrent(operation)) return undefined;
      if (!response.ok || !result.run) throw new Error(result.error ?? '停止运行失败');
      if (
        result.run.id !== run.id ||
        result.run.targetNodeId !== nodeId ||
        result.run.projectId !== operation.projectId
      )
        throw new Error('停止响应目标与节点不一致');
      const owner = nodeRunOperationByNodeRef.current.get(nodeId);
      if ((!owner || owner === operation) && runRecordsRef.current[nodeId]?.id === run.id)
        updateNodeRunState(nodeId, result.run);
      return result.run;
    },
    [isOperationCurrent, updateNodeRunState],
  );

  /** 当前操作已经取得的 Run 逐一取消；同一 Run 只发送一次取消请求。 */
  const cancelOperationRuns = useCallback(
    async (operation: NodeRunOperation, onlyNodeId?: string) => {
      if (!isOperationCurrent(operation)) return;
      const requests: Promise<void>[] = [];
      for (const [nodeId, run] of operation.runs) {
        if (onlyNodeId && nodeId !== onlyNodeId) continue;
        if (nodeRunOperationByNodeRef.current.get(nodeId) !== operation) continue;
        const currentRun = runRecordsRef.current[nodeId];
        const latestRun = currentRun?.id === run.id ? currentRun : run;
        if (latestRun !== run) operation.runs.set(nodeId, latestRun);
        if (latestRun.status === 'cancel_requested' || !isActiveRunStatus(latestRun.status))
          continue;
        if (operation.cancellingRunIds.has(latestRun.id)) continue;
        operation.cancellingRunIds.add(latestRun.id);
        requests.push(
          cancelKnownRun(latestRun, nodeId, operation)
            .then((updated) => {
              if (
                updated &&
                isOperationCurrent(operation) &&
                nodeRunOperationByNodeRef.current.get(nodeId) === operation &&
                !isTerminalRun(operation.runs.get(nodeId) ?? run)
              )
                operation.runs.set(nodeId, updated);
            })
            .catch((error: unknown) => {
              operation.cancellingRunIds.delete(latestRun.id);
              throw error;
            }),
        );
      }
      const results = await Promise.allSettled(requests);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
    },
    [cancelKnownRun, isOperationCurrent],
  );

  /** 节点入口统一停止当前本地操作，或取消恢复后该节点最新的活动 Run。 */
  const handleStopNode = useCallback(
    async (confirmation: RunConfirmation) => {
      if (!isOperationCurrent(confirmation)) return;
      const { nodeId, operation, runId } = confirmation;
      if (operation) {
        const ownedNodeIds = [...operation.nodeIds].filter(
          (id) => nodeRunOperationByNodeRef.current.get(id) === operation,
        );
        if (!ownedNodeIds.length) return;
        operation.stopRequested = true;
        operation.stopWaiting?.();
        for (const operationNodeId of ownedNodeIds) {
          nodeRunControlStore.set(operationNodeId, { stoppable: true, stopRequested: true });
        }
        setNotice({
          kind: 'success',
          message: '已请求停止：仅尚未发送到上游的任务会取消',
        });
        try {
          await cancelOperationRuns(operation);
        } catch (error) {
          if (!isOperationCurrent(operation)) return;
          for (const operationNodeId of ownedNodeIds) {
            if (nodeRunOperationByNodeRef.current.get(operationNodeId) === operation)
              nodeRunControlStore.set(operationNodeId, { stoppable: true, stopRequested: false });
          }
          setNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : '停止运行失败',
          });
        }
        return;
      }
      // 恢复的 Run 没有本地生成 operation；同步读取停止意图，拦住重渲染前的重复入口。
      if (
        nodeRunOperationByNodeRef.current.has(nodeId) ||
        nodeRunControlStore.getSnapshot(nodeId).stopRequested
      )
        return;
      const run = runRecordsRef.current[nodeId];
      if (!run || run.id !== runId || run.targetNodeId !== nodeId || !isActiveRunStatus(run.status))
        return;
      if (run.status === 'cancel_requested') return;
      const currentProjectId = projectIdRef.current;
      if (!currentProjectId) return;
      const standaloneOperation: NodeRunOperation = {
        id: `node-stop-${Date.now()}-${nodeId}`,
        sourceNodeId: nodeId,
        nodeIds: new Set([nodeId]),
        runs: new Map([[nodeId, run]]),
        cancellingRunIds: new Set(),
        stopRequested: true,
        lifecycle: runPollingLifecycleRef.current,
        authGeneration: getAuthSessionGeneration(),
        projectId: currentProjectId,
      };
      nodeRunControlStore.set(nodeId, { stoppable: true, stopRequested: true });
      setNotice({
        kind: 'success',
        message: '已请求停止：仅尚未发送到上游的任务会取消',
      });
      try {
        await cancelKnownRun(run, nodeId, standaloneOperation);
      } catch (error) {
        if (
          !isOperationCurrent(standaloneOperation) ||
          nodeRunOperationByNodeRef.current.has(nodeId) ||
          runRecordsRef.current[nodeId]?.id !== run.id ||
          !isActiveRunStatus(runRecordsRef.current[nodeId]?.status)
        )
          return;
        nodeRunControlStore.set(nodeId, { stoppable: true, stopRequested: false });
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '停止运行失败',
        });
      }
    },
    [cancelKnownRun, cancelOperationRuns, isOperationCurrent, nodeRunControlStore],
  );

  const captureRunConfirmation = useCallback((nodeId: string): RunConfirmation | undefined => {
    const currentProjectId = projectIdRef.current;
    if (!currentProjectId) return;
    return {
      nodeId,
      operation: nodeRunOperationByNodeRef.current.get(nodeId),
      runId: runRecordsRef.current[nodeId]?.id,
      lifecycle: runPollingLifecycleRef.current,
      authGeneration: getAuthSessionGeneration(),
      projectId: currentProjectId,
    };
  }, []);

  const isRunConfirmationCurrent = useCallback(
    (confirmation: RunConfirmation) =>
      isOperationCurrent(confirmation) &&
      nodeRunOperationByNodeRef.current.get(confirmation.nodeId) === confirmation.operation &&
      runRecordsRef.current[confirmation.nodeId]?.id === confirmation.runId,
    [isOperationCurrent],
  );

  /** 打开节点停止确认窗口；在用户确认前不改变本地操作或远端 Run。 */
  const requestStopNode = useCallback(
    (nodeId: string) => {
      const control = nodeRunControlStore.getSnapshot(nodeId);
      if (!control.stoppable || control.stopRequested || stopConfirmationRef.current) return;
      const confirmation = captureRunConfirmation(nodeId);
      if (!confirmation) return;
      stopConfirmationRef.current = confirmation;
      setStopConfirmation(confirmation);
    },
    [captureRunConfirmation, nodeRunControlStore],
  );

  /** 放弃本次停止请求，不触发任何取消副作用。 */
  const closeStopConfirmation = useCallback((confirmation: RunConfirmation | null) => {
    if (!confirmation || stopConfirmationRef.current !== confirmation) return false;
    stopConfirmationRef.current = null;
    setStopConfirmation(null);
    return true;
  }, []);

  /** 消费当前确认目标并执行一次既有停止流程。 */
  const confirmStopNode = useCallback(
    (confirmation: RunConfirmation | null) => {
      if (confirmation && closeStopConfirmation(confirmation)) void handleStopNode(confirmation);
    },
    [closeStopConfirmation, handleStopNode],
  );

  /** 打开「强行中断」确认窗口；确认前不改变任务状态。 */
  const requestForceFailNode = useCallback(
    (nodeId: string) => {
      const run = runRecordsRef.current[nodeId];
      if (!run || !isActiveRunStatus(run.status) || forceFailConfirmationRef.current) return;
      const clientRun = run as ClientRunRecord;
      const hasUpstreamTask = Boolean(
        clientRun.platformJobId?.trim() || run.providerJob?.platformJobId?.trim(),
      );
      const isUnsent = run.status === 'queued' && !hasUpstreamTask;
      const createdAtMs = Date.parse(run.createdAt);
      const isStaleDeadTask =
        Number.isFinite(createdAtMs) && serverClockNow() - createdAtMs >= 8900 * 1000;
      if (!isUnsent && !isStaleDeadTask) {
        setNotice({
          kind: 'error',
          message: '任务已提交上游，排队或生成中暂不允许中断；超过 8900 秒仍无响应时将开放强行中断',
        });
        return;
      }
      const confirmation = captureRunConfirmation(nodeId);
      if (!confirmation) return;
      forceFailConfirmationRef.current = confirmation;
      setForceFailConfirmation(confirmation);
    },
    [captureRunConfirmation],
  );

  const closeForceFailConfirmation = useCallback((confirmation: RunConfirmation | null) => {
    if (!confirmation || forceFailConfirmationRef.current !== confirmation) return false;
    forceFailConfirmationRef.current = null;
    setForceFailConfirmation(null);
    return true;
  }, []);

  const confirmForceFailNode = useCallback(
    async (confirmation: RunConfirmation | null) => {
      if (!confirmation || !closeForceFailConfirmation(confirmation)) return;
      if (!isRunConfirmationCurrent(confirmation)) return;
      const { nodeId } = confirmation;
      const run = runRecordsRef.current[nodeId];
      if (!run || !isActiveRunStatus(run.status)) return;
      try {
        const response = await apiFetch(
          `${API_BASE_URL}/v1/runs/${run.id}/force-fail`,
          { method: 'POST' },
          { expectedAuthGeneration: confirmation.authGeneration },
        );
        const result = (await response.json().catch(() => ({}))) as {
          run?: RunUpdate;
          error?: string;
        };
        if (!isRunConfirmationCurrent(confirmation)) return;
        if (!response.ok || !result.run) {
          throw new Error(result.error ?? '强行中断失败');
        }
        if (
          result.run.id !== run.id ||
          result.run.targetNodeId !== nodeId ||
          result.run.projectId !== confirmation.projectId
        )
          throw new Error('中断响应目标与节点不一致');
        updateNodeRunState(nodeId, result.run);
        setNotice({
          kind: 'success',
          message: '已强行中断并解锁卡片；上游任务未取消，如后续完成可点击「获取资源」找回',
        });
      } catch (error) {
        if (!isRunConfirmationCurrent(confirmation)) return;
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '强行中断失败',
        });
      }
    },
    [closeForceFailConfirmation, isRunConfirmationCurrent, updateNodeRunState],
  );

  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    sseConnectedRef.current = false;
    const setConnected = (connected: boolean) => {
      if (controller.signal.aborted || sseConnectedRef.current === connected) return;
      sseConnectedRef.current = connected;
      if (!connected) {
        for (const wake of runWaitersRef.current.values()) wake('disconnect');
      }
    };
    void openAuthEventStream(
      `${API_BASE_URL}/v1/projects/${projectId}/events`,
      (eventName, data) => {
        if (controller.signal.aborted) return;
        setConnected(eventName !== 'error');
        try {
          if (eventName === 'canvas.updated') {
            const update = JSON.parse(data) as { projectId?: string; revision?: number };
            if (update.projectId === projectId && typeof update.revision === 'number')
              void synchronizeRemoteCanvas(update.revision).catch(() => undefined);
            return;
          }
          if (eventName !== 'run.updated') return;
          const run = JSON.parse(data) as RunUpdate;
          if (run.projectId !== projectId) return;
          updateNodeRunState(run.targetNodeId, run);
        } catch {
          // Ignore malformed events and keep REST polling as a fallback.
        }
      },
      controller.signal,
      {
        runView: 'latest',
        onConnectionChange: setConnected,
        onRunBatch(records) {
          if (controller.signal.aborted) return;
          sseConnectedRef.current = true;
          const updates = [];
          for (const data of records) {
            try {
              const incoming = JSON.parse(data) as RunUpdate;
              if (incoming.projectId === projectId && typeof incoming.targetNodeId === 'string')
                updates.push({ nodeId: incoming.targetNodeId, incoming });
            } catch {
              // 单条无效消息不影响同一批中其余运行。
            }
          }
          updateRunBatch(updates, 'live');
        },
      },
    ).catch((error: unknown) => {
      setConnected(false);
      if (error instanceof DOMException && error.name === 'AbortError') return;
      // REST polling remains the fallback when SSE is unavailable.
    });
    return () => {
      sseConnectedRef.current = false;
      controller.abort();
    };
  }, [projectId, synchronizeRemoteCanvas, updateNodeRunState, updateRunBatch]);

  useEffect(() => {
    const save = returningSaveRef.current;
    if (!isCanvasReady || !projectId || !save) return;
    const lifecycle = runPollingLifecycleRef.current;
    const reconcile = () => {
      returningSaveRef.current = undefined;
      if (!unconfirmedCanvasWritesRef.current.length || saveRequestRef.current) return;
      // 只以重新读取的服务端内容认领提交，不能拿旧页的回执直接覆盖当前编辑。
      void synchronizeRemoteCanvas().then(() => {
        if (
          lifecycle.active &&
          unconfirmedCanvasWritesRef.current.length &&
          !saveRequestRef.current &&
          !awaitingRemoteCanvasRef.current
        ) {
          setSaveState('先前的保存尚未确认，请手动保存到项目');
        }
      });
    };
    if (save.settled) reconcile();
    else save.onSettled = reconcile;
    return () => {
      save.onSettled = undefined;
    };
  }, [isCanvasReady, projectId, synchronizeRemoteCanvas]);

  /** 断线期间与重新回到页面时补读修订；SSE 正常时降频至 60s，断线时保持 15s 兜底。 */
  useEffect(() => {
    if (!projectId || !isCanvasReady) return;
    let lastFallbackAt = Date.now();
    let lastResumeAt = -Infinity;
    const refresh = (event?: Event) => {
      if (document.visibilityState === 'hidden') {
        lastResumeAt = -Infinity;
        return;
      }
      if (deferredAssetRefreshRef.current) {
        deferredAssetRefreshRef.current = false;
        void loadAssets();
      }
      // 切回标签通常同时收到 visibilitychange 和 focus。联网恢复仍须独立核对。
      const now = Date.now();
      if (event?.type !== 'online' && now - lastResumeAt < 250) return;
      lastResumeAt = lastFallbackAt = now;
      void synchronizeRemoteCanvas().catch(() => undefined);
    };
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      const intervalMs = sseConnectedRef.current ? 60_000 : 15_000;
      if (Date.now() - lastFallbackAt < intervalMs - 1_000) return;
      refresh();
    }, 15_000);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [isCanvasReady, loadAssets, projectId, synchronizeRemoteCanvas]);

  /**
   * 打开节点的只读「生成提示词」Dialog。
   *
   * 优先查询当前展示的资产版本；节点没有当前输出（从未生成，或最新运行未产出/已解绑旧结果）时
   * 读取最新运行当前节点的真实请求；记录缺失时明确区分冻结输入与当前编辑内容。
   *
   * @param nodeId 目标节点 ID。
   */
  const openRequestPrompt = useCallback(async (nodeId: string) => {
    const requestId = ++promptRequestRef.current;
    const { readSignal } = runPollingLifecycleRef.current;
    const triggerId =
      document.activeElement?.id === `node-prompt-info-trigger-${nodeId}`
        ? `node-prompt-info-trigger-${nodeId}`
        : `node-prompt-trigger-${nodeId}`;
    const node = nodesRef.current.find((candidate) => candidate.id === nodeId);
    const result = node?.data.manualOutput ? undefined : node?.data.resultAsset;
    const assetId = result?.assetId ?? node?.data.assetId;
    let version = node ? nodeEchoAssetVersion(node) : undefined;
    const show = (state: RequestPromptDialogState) => {
      if (!readSignal?.aborted && requestId === promptRequestRef.current)
        setPromptDialog({ nodeId, assetId, version, triggerId, state });
    };
    show({ status: 'loading' });
    try {
      if (!assetId) {
        const latestRun = runRecordsRef.current[nodeId];
        const runId = latestRun?.id ?? node?.data.runId;
        const hasRun = Boolean(runId || node?.data.runStatus);
        if (runId) {
          const result = await fetchRunRequestPrompt(
            runId,
            nodeId,
            API_BASE_URL,
            apiFetch,
            readSignal,
            latestRun?.attempt,
          );
          if (result.record) {
            show({
              status: 'ready',
              record: result.record,
              recordId: result.recordId,
              timing: latestRun?.nodeTimings?.[nodeId],
            });
            return;
          }
        }
        // 公开运行记录可以省略 nodes；是否运行过依据运行身份，不能依赖冻结节点是否可见。
        const latestRunNode = latestRun?.snapshot.nodes?.find(
          (candidate) => candidate.id === nodeId,
        );
        const data = latestRunNode?.data ?? node?.data;
        const text = data?.promptDocument
          ? renderPromptDocument(data.promptDocument)
          : data?.prompt;
        show(
          text
            ? {
                status: 'input',
                text,
                historical: Boolean(latestRunNode),
                latestRun: Boolean(latestRunNode),
                requestMissing: hasRun,
              }
            : { status: 'missing', hasRun },
        );
        return;
      }
      version ??= (await fetchAssetVersions(assetId, API_BASE_URL, apiFetch, readSignal)).at(
        -1,
      )?.version;
      if (!version) throw new Error('结果版本未记录');
      const result = await fetchAssetRequestPrompt(
        assetId,
        version,
        API_BASE_URL,
        apiFetch,
        readSignal,
      );
      if (!result.record) {
        show(
          result.inputSnapshot
            ? { status: 'input', historical: true, text: result.inputSnapshot.text }
            : { status: 'missing' },
        );
        return;
      }
      show({
        status: 'ready',
        record: result.record,
        recordId: result.recordId,
        timing: result.timing,
      });
    } catch (error) {
      show({
        status: 'failed',
        message: error instanceof Error ? error.message : '生成说明加载失败',
      });
    }
  }, []);

  const fetchRun = useCallback(
    async (runId: string, nodeId: string, operation: NodeRunOperation) => {
      if (!isOperationCurrent(operation)) throw new Error('已离开画布，停止等待运行结果');
      const response = await apiFetch(
        `${API_BASE_URL}/v1/runs/${runId}`,
        { signal: operation.lifecycle.readSignal },
        {
          expectedAuthGeneration: operation.authGeneration,
        },
      );
      const result = (await response.json().catch(() => ({}))) as {
        run?: RunRecord;
        error?: string;
        code?: string;
        retryAfterSeconds?: number;
      };
      if (!isOperationCurrent(operation)) throw new Error('已离开画布，停止等待运行结果');
      const retryAfterMs = canvasRateLimitDelay(response.status, result);
      if (retryAfterMs) return { retryAfterMs };
      if (!response.ok || !result.run) throw new Error(result.error ?? '运行状态加载失败');
      if (
        result.run.id !== runId ||
        result.run.targetNodeId !== nodeId ||
        result.run.projectId !== operation.projectId
      )
        throw new Error('运行状态响应与原任务不一致');
      if (nodeRunOperationByNodeRef.current.get(nodeId) === operation)
        updateNodeRunState(nodeId, result.run);
      return result.run;
    },
    [isOperationCurrent, updateNodeRunState],
  );

  // Restore the latest run/result for every node when a project is opened.
  // SSE remains the live update channel, but a REST snapshot is required for
  // browsers where EventSource is unavailable or the stream reconnects late.
  useEffect(() => {
    if (!projectId || !isCanvasReady) return;
    const controller = new AbortController();
    const authGeneration = getAuthSessionGeneration();
    const isCurrent = () =>
      !controller.signal.aborted &&
      projectIdRef.current === projectId &&
      getAuthSessionGeneration() === authGeneration;
    void retryNetworkRead(
      () =>
        apiFetch(
          `${API_BASE_URL}/v1/projects/${projectId}/runs`,
          { signal: controller.signal, headers: { 'X-Canvas-Run-View': 'latest' } },
          {
            expectedAuthGeneration: authGeneration,
          },
        ),
      BACKGROUND_READ_RETRY_DELAYS,
      isCurrent,
    )
      .then(async (response) => {
        const result = (await response.json().catch(() => ({}))) as {
          runs?: RunRecord[];
          deletedAssetIds?: string[];
          error?: string;
        };
        if (!response.ok || !Array.isArray(result.runs)) {
          throw new Error(result.error ?? '运行记录加载失败');
        }
        if (!isCurrent()) return;
        markDeletedAssets(result.deletedAssetIds);
        // 旧服务可能忽略请求头返回完整历史，按原顺序合并且只提交一次视图。
        updateRunBatch(
          result.runs
            .filter((run) => run.projectId === projectId)
            .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
            .map((incoming) => ({ nodeId: incoming.targetNodeId, incoming })),
          'restore',
        );
        // 已拿到快照：尚未出现在记录里的节点不再是“待查询”，而是确实没有运行记录。
        pendingRunUpdateRef.current.clear();
        setRestoredRunsProjectId(projectId);
        setRunRecords((current) => ({ ...current }));
      })
      .catch((error: unknown) => {
        if (isCurrent()) {
          setNotice({
            kind: 'error',
            message: isBrowserNetworkError(error)
              ? '网络连接中断，无法加载运行记录，请稍后重试'
              : error instanceof Error
                ? error.message
                : '运行记录加载失败',
          });
        }
      });
    return () => {
      controller.abort();
    };
  }, [authUser?.id, isCanvasReady, projectId, updateRunBatch, markDeletedAssets, setNotice]);

  const pollRun = useCallback(
    async (
      runId: string,
      nodeId: string,
      operation: NodeRunOperation,
      batchIndex = 0,
      readCompleted?: () => RunRecord | undefined,
    ) => {
      const readTerminal = () => {
        const completed = readCompleted?.();
        if (completed) return completed;
        const latest = runRecordsRef.current[nodeId];
        return latest?.id === runId &&
          latest.projectId === operation.projectId &&
          latest.targetNodeId === nodeId &&
          isTerminalRun(latest)
          ? latest
          : undefined;
      };
      const stagger = (batchIndex * 73) % 1_000;
      const waitForUpdate = (delayMs: number, waitingOnStream = false) =>
        new Promise<void>((resolve) => {
          const wake = (reason?: 'disconnect') => {
            if (reason === 'disconnect') {
              // 重连抖动不能打断已有的 REST 退避，也不能同时唤醒整批请求。
              if (!waitingOnStream) return;
              waitingOnStream = false;
              clearTimeout(timer);
              timer = setTimeout(wake, stagger);
              return;
            }
            clearTimeout(timer);
            runWaitersRef.current.delete(runId);
            resolve();
          };
          let timer = setTimeout(wake, delayMs);
          runWaitersRef.current.set(runId, wake);
        });
      let retryDelay = 0;
      const ownsRun = () =>
        isOperationCurrent(operation) &&
        nodeRunOperationByNodeRef.current.get(nodeId) === operation;
      // 服务端控制生成超时；队列等待和自定义长任务不能被浏览器固定次数误判失败。
      for (let attempt = 0; ownsRun(); attempt += 1) {
        const known = readTerminal();
        if (known) return known;
        // 终态事件立即唤醒；流正常时只做低频校对，断流按原身份查状态。
        // 同一批任务错峰补读，避免同一毫秒发起全部查询。
        if (retryDelay) {
          await waitForUpdate(retryDelay + stagger);
          retryDelay = 0;
        } else if (sseConnectedRef.current) {
          await waitForUpdate(15_000 + stagger, true);
        } else if (attempt > 0 || stagger > 0) {
          const delay = attempt === 0 ? 0 : Math.min(4_000, 500 * 2 ** Math.min(3, attempt - 1));
          await waitForUpdate((document.hidden ? Math.max(5_000, delay) : delay) + stagger);
        }
        const delivered = readTerminal();
        if (delivered && isOperationCurrent(operation)) return delivered;
        if (!ownsRun()) break;
        const run = await retryNetworkRead(
          async () => readTerminal() ?? fetchRun(runId, nodeId, operation),
          RUN_READ_RETRY_DELAYS,
          ownsRun,
        ).catch((error: unknown) => {
          const terminal = isOperationCurrent(operation) && readTerminal();
          if (terminal) return terminal;
          if (isOperationCurrent(operation) && isBrowserNetworkError(error))
            throw new RunStatusNetworkError();
          throw error;
        });
        const completed = readTerminal();
        if (completed && isOperationCurrent(operation)) return completed;
        if (!ownsRun()) break;
        if ('retryAfterMs' in run) {
          retryDelay = run.retryAfterMs;
          continue;
        }
        if (isTerminalRun(run)) return run;
      }
      throw new Error('已离开画布，停止等待运行结果');
    },
    [fetchRun, isOperationCurrent],
  );

  /**
   * 节点运行或分叉入口。`sameNode` 原地生成；`newNode` 仅创建关联草稿子节点，不自动提交生成。
   * @param node 被点击的节点。
   * @param target 写入目标。
   * @param promptOverride 仅用于本次 POST 的提示词，不写回节点 data。
   */
  const runNode = useCallback(
    async (
      node: AssetFlowNode,
      target: NodeRunTarget = 'sameNode',
      promptOverride?: NodeRunPromptOverride,
      existingOperation?: NodeRunOperation,
      trigger = 'canvas-control',
      recreation?: UnknownVideoRecreation,
    ) => {
      const currentNode = nodesRef.current.find((candidate) => candidate.id === node.id) ?? node;
      const videoUpscale =
        currentNode.data.mediaType === 'video' && isVideoUpscaleModel(currentNode.data.modelAlias);
      const operationId = existingOperation?.id ?? createOperationLogId('operation');
      if (!existingOperation && target !== 'newNode') {
        const requestedCount = videoUpscale ? 1 : currentNode.data.generationCount;
        recordOperationLog(authUser?.id, {
          category: 'generation',
          action: '用户触发生成',
          operationId,
          ...(projectId ? { projectId } : {}),
          nodeId: currentNode.id,
          mediaType: currentNode.data.mediaType,
          target,
          trigger,
          ...(typeof requestedCount === 'number' && Number.isFinite(requestedCount)
            ? { generationCount: requestedCount }
            : {}),
          outcome: 'pending',
        });
      }
      try {
        const recreationIssue = videoUpscale
          ? undefined
          : recreationGenerationIssue(currentNode.data);
        if (recreationIssue) throw new Error(recreationIssue);
        if (videoUpscale) {
          if (target === 'newNode') throw new Error('请在视频超分节点上点击生成');
          const connected = collectConnectedPromptAssets(
            currentNode.id,
            nodesRef.current,
            edgesRef.current,
            assetsRef.current,
          );
          if (!hasVideoUpscaleInput(currentNode.data, connected)) {
            throw new Error('请先上传或连接要超分的视频');
          }
        }
        // 工具栏、命令面板和新节点入口也必须预检，不能仅依靠快捷编辑器禁用按钮。
        if (currentNode.data.mediaType === 'image') {
          resolveImageOutputParameters(
            currentNode.data.parameters ?? {},
            currentNode.data.modelAlias,
          );
        } else if (currentNode.data.mediaType === 'audio') {
          const issue = getAudioParameterIssue(currentNode.data.parameters ?? {});
          if (issue) throw new Error(issue);
        }
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '节点输出参数无效',
        });
        return;
      }
      if (target === 'newNode') {
        const source = nodesRef.current.find((candidate) => candidate.id === node.id) ?? node;
        if (isNodeBusy(source.id)) {
          setNotice({ kind: 'error', message: '节点正在保存或提交，请稍后再试' });
          return;
        }
        if (!projectId) {
          setNotice({ kind: 'error', message: '项目尚未连接' });
          return;
        }
        if (!canForkNewNode(source)) {
          setNotice({ kind: 'error', message: '当前节点还没有回显，无法创建新节点' });
          return;
        }
        if (source.data.enabled === false) {
          setNotice({ kind: 'error', message: '节点已停用，请先启用后再操作' });
          return;
        }

        const mediaType = source.data.mediaType;
        const dimensions = getNewNodeDimensions(mediaType);
        const position = getNodePlacementRightOf(source, nodesRef.current, dimensions);
        const preferredModelNotice = nodePreferenceNoticeRef.current;
        const extraData: Partial<AssetFlowNode['data']> = {
          ...inheritedGenerateData(source.data),
          label: createUniqueForkLabel(source.data.label, nodesRef.current),
        };
        const extraEdges: FlowEdge[] = [];

        let frameNode: AssetFlowNode | undefined;
        if (mediaType === 'image') {
          const imageEditSource = freezeImageEditSource(source);
          if (!imageEditSource) {
            setNotice({ kind: 'error', message: '该节点还没有图片内容，请先上传或生成图片' });
            return;
          }
          extraData.imageEditSource = imageEditSource;
          if (source.data.prompt !== undefined || source.data.promptDocument) {
            const imagePrompt = imageForkPromptOverride(source.data);
            if (nodeHasPrompt(imagePrompt)) {
              if (imagePrompt.promptDocument) {
                extraData.promptDocument = imagePrompt.promptDocument;
              }
              if (imagePrompt.prompt !== undefined) {
                extraData.prompt = imagePrompt.prompt;
              }
            }
          }
        } else if (mediaType === 'text') {
          const operation: NodeRunOperation = {
            id: operationId,
            sourceNodeId: source.id,
            nodeIds: new Set([source.id]),
            runs: new Map(),
            cancellingRunIds: new Set(),
            stopRequested: false,
            lifecycle: runPollingLifecycleRef.current,
            authGeneration: getAuthSessionGeneration(),
            projectId,
          };
          nodeRunOperationByNodeRef.current.set(source.id, operation);
          nodeRunControlStore.set(source.id, {
            stoppable: true,
            stopRequested: false,
            submitting: false,
          });
          nodeRunLocksRef.current.add(source.id);
          syncNodeLocks();
          try {
            const echoText = await fetchNodeEchoText(source);
            if (!isOperationCurrent(operation) || operation.stopRequested) return;
            const appended = appendGeneratedContentToPrompt(source.data, echoText);
            extraData.promptDocument = appended.promptDocument;
            extraData.prompt = appended.prompt;
          } catch (error) {
            setNotice({
              kind: 'error',
              message: error instanceof Error ? error.message : '无法读取当前回显正文',
            });
            return;
          } finally {
            for (const operationNodeId of operation.nodeIds) {
              if (nodeRunOperationByNodeRef.current.get(operationNodeId) !== operation) continue;
              nodeRunOperationByNodeRef.current.delete(operationNodeId);
              nodeRunLocksRef.current.delete(operationNodeId);
              nodeRunControlStore.clear(operationNodeId);
            }
            syncNodeLocks();
          }
        } else if (mediaType === 'audio') {
          if (source.data.promptDocument) {
            extraData.promptDocument = structuredClone(source.data.promptDocument);
          }
          if (source.data.prompt !== undefined) {
            extraData.prompt = source.data.prompt;
          }
        } else if (mediaType === 'video') {
          frameNode = findReadyFinalFrameImageNode(
            source,
            nodesRef.current,
            runRecordsRef.current[source.id],
          );
          const sourceConnectedAssets = collectConnectedPromptAssets(
            source.id,
            nodesRef.current,
            edgesRef.current,
            assetsRef.current,
          );
          const sourcePromptDocument = projectConnectedPromptDocument(
            {
              prompt: source.data.prompt,
              promptDocument: source.data.promptDocument,
            },
            sourceConnectedAssets,
          );
          extraData.completionAction = 'none';
          extraData.videoMode = 'omni_reference';
          if (sourcePromptDocument) {
            extraData.promptDocument = structuredClone(sourcePromptDocument);
            extraData.prompt = renderPromptDocument(sourcePromptDocument);
          } else if (source.data.prompt !== undefined) {
            extraData.prompt = source.data.prompt;
          }
          const mentionKeys = new Set<string>();
          for (const block of sourcePromptDocument?.blocks ?? []) {
            if (block.type === 'mention') {
              mentionKeys.add(JSON.stringify([block.assetId, block.assetVersion]));
            }
          }
          const seenRefKeys = new Set<string>();
          const videoResourceRefs: NodeResourceRef[] = [];
          for (const ref of source.data.resourceRefs ?? []) {
            const key = JSON.stringify([ref.assetId, ref.assetVersion]);
            if (ref.attached === true || mentionKeys.has(key)) {
              videoResourceRefs.push(structuredClone(ref));
              seenRefKeys.add(key);
            }
          }
          if (source.data.videoMode === 'omni_reference') {
            for (const input of sourceConnectedAssets) {
              if (input.versionUnavailable || !input.sourceNodeId) continue;
              if (frameNode && input.sourceNodeId === frameNode.id) continue;
              const key = JSON.stringify([input.id, input.assetVersion]);
              if (!seenRefKeys.has(key) && !mentionKeys.has(key)) {
                videoResourceRefs.push({
                  id: createConnectedResourceReferenceId(input.sourceNodeId, input.id),
                  assetId: input.id,
                  mediaType: input.mediaType,
                  name:
                    input.referenceName ??
                    input.sourceDisplayName ??
                    defaultResourceDisplayName(input.name),
                  ...(input.assetVersion !== undefined ? { assetVersion: input.assetVersion } : {}),
                  attached: true,
                });
                seenRefKeys.add(key);
              }
            }
          }
          if (videoResourceRefs.length > 0) {
            extraData.resourceRefs = videoResourceRefs;
          }
        }

        const child = createGenerateNode(mediaType, position, extraData);

        if (mediaType === 'image') {
          const connection = buildConnectedGenerateNodeConnection(
            {
              mediaType: 'image',
              position,
              existingNodeId: source.id,
              handleType: 'source',
              handleId: 'output:image',
              role: 'imageEdit',
              label: '图片修改节点',
            },
            child.id,
            source,
          );
          const validation = validateCanvasConnection(
            connection,
            [...nodesRef.current, child],
            edgesRef.current,
          );
          if (!validation.ok) {
            setNotice({
              kind: 'error',
              message:
                validation.reason === 'cycle'
                  ? '不能创建循环依赖，修改节点未创建'
                  : '来源图无法连接到修改节点，请重新选择图片节点',
            });
            return;
          }
          extraEdges.push({
            ...connection,
            id: `edge_${connection.source}_${connection.target}_${Date.now()}`,
            animated: true,
          });
        } else if (mediaType === 'video' && frameNode) {
          const connection = buildConnectedGenerateNodeConnection(
            {
              mediaType: 'video',
              position,
              existingNodeId: frameNode.id,
              handleType: 'source',
              handleId: 'output:image',
              role: 'referenceImage',
              label: '视频参考图节点',
              videoMode: 'omni_reference',
            },
            child.id,
            frameNode,
          );
          const validation = validateCanvasConnection(
            connection,
            [...nodesRef.current, child],
            edgesRef.current,
          );
          if (!validation.ok) {
            setNotice({
              kind: 'error',
              message:
                validation.reason === 'cycle'
                  ? '不能创建循环依赖，修改节点未创建'
                  : '末帧图无法连接到新视频节点',
            });
            return;
          }
          extraEdges.push({
            ...connection,
            id: `edge_${connection.source}_${connection.target}_${Date.now()}`,
            animated: true,
          });
        }

        nodePreferenceNoticeRef.current = preferredModelNotice;
        commitForkGraph(child, extraEdges, source.id);
        setNotice(
          preferredModelNotice
            ? { kind: 'error', message: `已创建新节点；${preferredModelNotice}` }
            : { kind: 'success', message: `已创建${child.data.label}，确认后请手动点击生成` },
        );
        return;
      }

      if (isNodeBusy(node.id)) {
        setNotice({ kind: 'error', message: '节点正在保存或提交，请稍后再试' });
        return;
      }
      let nodeSnapshot = nodesRef.current.find((candidate) => candidate.id === node.id) ?? node;
      if (!projectId) {
        setNotice({ kind: 'error', message: '项目尚未连接' });
        return;
      }
      try {
        if (nodeSnapshot.data.mode === 'source') {
          nodeSnapshot = promoteSourceNodeToGenerate(nodeSnapshot);
        }
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '节点输出参数无效',
        });
        return;
      }
      if (nodeSnapshot.data.enabled === false) {
        setNotice({ kind: 'error', message: '节点已停用，请先启用后再运行' });
        return;
      }
      try {
        if (!videoUpscale) getNodeGenerationCount(nodeSnapshot.data);
      } catch (error) {
        setNotice({ kind: 'error', message: (error as Error).message });
        return;
      }
      const emptyUpstreamNodes = findBlockingEmptyUpstreamNodes(
        nodeSnapshot.id,
        nodesRef.current,
        edgesRef.current,
        {
          hasSucceededResult: (candidate) => {
            const latestRun = runRecordsRef.current[candidate.id];
            return latestRun?.status === 'succeeded' && hasRetainedResult(latestRun.result);
          },
        },
      );
      if (emptyUpstreamNodes.length > 0) {
        setNotice({
          kind: 'error',
          message: formatBlockingEmptyUpstreamMessage(emptyUpstreamNodes),
        });
        return;
      }
      const operation: NodeRunOperation = existingOperation ?? {
        id: operationId,
        sourceNodeId: node.id,
        nodeIds: new Set([node.id]),
        runs: new Map(),
        cancellingRunIds: new Set(),
        stopRequested: false,
        lifecycle: runPollingLifecycleRef.current,
        authGeneration: getAuthSessionGeneration(),
        projectId,
      };
      if (!isOperationCurrent(operation)) return;
      operation.nodeIds.add(node.id);
      const terminalListeners = (operation.terminalListeners ??= new Map());
      nodeRunOperationByNodeRef.current.set(node.id, operation);
      nodeRunControlStore.set(node.id, {
        stoppable: true,
        stopRequested: operation.stopRequested,
        submitting: true,
      });
      nodeRunLocksRef.current.add(node.id);
      syncNodeLocks();
      setNotice(null);
      let targets = [nodeSnapshot];
      const submitted: Array<{
        node: AssetFlowNode;
        run: RunRecord;
        completion: Promise<PromiseSettledResult<RunRecord>>;
      }> = [];
      let submissionError: string | undefined;
      try {
        const batch = recreation
          ? { targets: [nodeSnapshot], nodes: nodesRef.current, edges: edgesRef.current }
          : createGenerationBatch(
              nodeSnapshot,
              nodesRef.current,
              edgesRef.current,
              canvasBodyLimitRef.current,
            );
        targets = batch.targets;
        if (targets.length > 1) {
          const nextGroups = groupsForGenerationBatch(groupsRef.current, batch);
          // 复用保存编码，包含现有节点、连线和完整组。超出解压后大小时不改变画布和撤销栈。
          const snapshot = persistenceRef.current.capture({
            nodes: batch.nodes,
            edges: batch.edges,
            groups: nextGroups,
          });
          checkBatchSize(
            new TextEncoder().encode(snapshot.serialize(canvasRevisionRef.current)).byteLength,
            canvasBodyLimitRef.current,
          );
          recordOperationLog(authUser?.id, {
            category: 'canvas',
            action: '按生成数量创建节点',
            projectId: operation.projectId,
            nodeIds: targets.slice(1).map((targetNode) => targetNode.id),
            nodeTypes: targets.slice(1).map((targetNode) => targetNode.data.mediaType),
            count: targets.length - 1,
          });
          rememberHistory();
          nodesRef.current = batch.nodes;
          edgesRef.current = batch.edges;
          setNodes(batch.nodes);
          setEdges(batch.edges);
          if (nextGroups !== groupsRef.current) {
            groupsRef.current = nextGroups;
            setGroups(nextGroups);
          }
          canvasDirtyRef.current = true;
          activeGenerationBatchesRef.current.add(operation);
          for (const targetNode of targets) {
            nodeRunLocksRef.current.add(targetNode.id);
            operation.nodeIds.add(targetNode.id);
            nodeRunOperationByNodeRef.current.set(targetNode.id, operation);
            nodeRunControlStore.set(targetNode.id, {
              stoppable: true,
              stopRequested: operation.stopRequested,
              submitting: true,
            });
          }
          syncNodeLocks();
        }
        await saveCanvas();
        if (!isOperationCurrent(operation)) return;
        const submissionRevision = canvasRevisionRef.current;
        const submissionCanvas = confirmedCanvasRef.current;
        const readAssets = createBatchAssetReader(
          targets,
          nodesRef.current,
          edgesRef.current,
          assets,
        );
        const plannedRequests = targets.map((target, index) => {
          const bodyText = promptOverride?.prompt ?? target.data.prompt;
          const projected = projectConnectedPromptDocument(
            {
              prompt: bodyText,
              promptDocument: promptOverride?.promptDocument ?? target.data.promptDocument,
            },
            readAssets(target.id),
          );
          // 只对正文恢复旧别名。附加文字仅写入本次请求，不能回填到编辑器。
          const promptDocument =
            target.data.mediaType === 'video' &&
            !videoUpscale &&
            (target.data.videoPromptPrefix?.trim() || target.data.videoPromptSuffix?.trim())
              ? withVideoPromptAffixes(
                  projected ?? getEffectivePromptDocument({ prompt: bodyText }),
                  target.data,
                )
              : projected;
          const prompt = (promptDocument ? renderPromptDocument(promptDocument) : bodyText)?.trim();
          const inferenceStrength = target.data.inferenceStrength;
          const parameters = videoUpscale
            ? {}
            : target.data.mediaType === 'image'
              ? normalizeImageOutputParameters(target.data.parameters ?? {}, target.data.modelAlias)
              : (target.data.parameters ?? {});
          const effectiveCredentialId =
            target.data.credentialId ||
            resolveCatalogCredentialIdForSelection(
              modelCatalogRef.current,
              target.data.mediaType,
              target.data.modelAlias,
            );
          return {
            path: `/v1/nodes/${target.id}/runs`,
            body: {
              projectId: operation.projectId,
              idempotencyKey: `canvas:${operation.id}:${index}`,
              ...(target.data.modelAlias
                ? {
                    modelAlias: target.data.modelAlias,
                    ...(effectiveCredentialId ? { credentialId: effectiveCredentialId } : {}),
                  }
                : {}),
              parameters: {
                ...parameters,
                ...(!videoUpscale && prompt ? { prompt } : {}),
                ...(!videoUpscale && inferenceStrength ? { inferenceStrength } : {}),
              },
              ...(promptDocument ? { promptDocument } : {}),
              ...(recreation ? { recreateFromRunId: recreation.previousRunId } : {}),
            },
          };
        });
        const confirmedRequests = prepareGenerationRequests(plannedRequests);
        if (
          confirmedRequests.some((request) => request.authGeneration !== operation.authGeneration)
        )
          return;
        if (operation.stopRequested || !isOperationCurrent(operation)) return;
        const currentNodes = new Map(nodesRef.current.map((entry) => [entry.id, entry]));
        if (!currentNodes.has(node.id) || targets.some((entry) => !currentNodes.has(entry.id)))
          throw new Error('生成节点已移除，停止提交');
        const waiting = new Set<() => void>();
        operation.stopWaiting = () => {
          for (const wake of waiting) wake();
        };
        const readLatestCanvas = async () => {
          const current = await apiFetch(
            `${API_BASE_URL}/v1/projects/${operation.projectId}/canvas`,
            { cache: 'no-store', signal: operation.lifecycle.readSignal },
            { expectedAuthGeneration: operation.authGeneration },
          );
          return current.ok ? ((await current.json()) as CanvasResponse).canvas : undefined;
        };
        const readGenerationRevision =
          submissionCanvas?.revision === submissionRevision
            ? createGenerationRevisionReader(
                submissionCanvas,
                readLatestCanvas,
                () => isOperationCurrent(operation) && !operation.stopRequested,
              )
            : undefined;
        // 每份独立提交和监听。只有明确在受理前的拒绝才允许原身份重试。
        const submitTarget = async (targetNode: AssetFlowNode, targetIndex: number) => {
          try {
            const nodeSnapshot = currentNodes.get(targetNode.id)!;
            const confirmed = confirmedRequests[targetIndex]!;
            const requestBody = { ...confirmed.body, canvasRevision: submissionRevision };
            const submit = async (body: Record<string, unknown>) => {
              const requestId = createOperationLogId('request');
              const response = await apiFetch(
                `${API_BASE_URL}${confirmed.path}`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(body),
                },
                {
                  expectedAuthGeneration: confirmed.authGeneration,
                  logContext: {
                    requestId,
                    operationId: operation.id,
                    projectId: operation.projectId,
                    nodeId: nodeSnapshot.id,
                    mediaType: nodeSnapshot.data.mediaType,
                    target,
                    trigger,
                  },
                },
              );
              return { requestId, response };
            };
            let submittedRequest = await submit(requestBody);
            let result = (await submittedRequest.response.json().catch(() => ({}))) as {
              run?: RunRecord;
              error?: string;
              code?: string;
              revision?: number;
              retryAfterSeconds?: number;
              previousRunId?: string;
              issues?: Array<{ message?: string }>;
            };
            // 只允许在服务端明确表示未创建任务时继续，最多各处理一次，始终沿用原身份。
            let waited = false;
            let refreshed = false;
            while (!result.run && isOperationCurrent(operation) && !operation.stopRequested) {
              const delay = canvasRateLimitDelay(submittedRequest.response.status, result);
              if (!waited && delay) {
                waited = true;
                await new Promise<void>((resolve) => {
                  const wake = () => {
                    clearTimeout(timer);
                    waiting.delete(wake);
                    resolve();
                  };
                  const timer = setTimeout(wake, delay);
                  waiting.add(wake);
                });
              } else if (
                !refreshed &&
                submittedRequest.response.status === 409 &&
                result.code === 'revision_conflict' &&
                typeof result.revision === 'number' &&
                Number.isSafeInteger(result.revision) &&
                result.revision > submissionRevision &&
                readGenerationRevision
              ) {
                refreshed = true;
                const revision = await readGenerationRevision(targetNode.id, result.revision);
                if (revision === undefined) break;
                requestBody.canvasRevision = revision;
              } else break;
              if (!isOperationCurrent(operation)) return;
              if (operation.stopRequested) throw new Error('已停止重试');
              if (
                !nodesRef.current.some((candidate) => candidate.id === node.id) ||
                !nodesRef.current.some((candidate) => candidate.id === targetNode.id)
              )
                throw new Error('生成节点已移除，停止重试');
              submittedRequest = await submit(requestBody);
              result = (await submittedRequest.response.json().catch(() => ({}))) as typeof result;
            }
            if (
              recreation &&
              submittedRequest.response.status === 409 &&
              result.code === IDENTICAL_UNKNOWN_SUBMISSION_CONFIRMATION_REQUIRED &&
              result.previousRunId === recreation.previousRunId
            ) {
              const accepted = await modal.confirm({
                title: '确认创建新视频',
                content: '内容与状态未知的原请求完全一致，继续可能重复生成或计费',
                okText: '继续创建',
                cancelText: '取消',
                cancelButtonProps: { autoInsertSpace: false },
                okButtonProps: { danger: true },
                mask: { closable: false },
              });
              if (!accepted || !isOperationCurrent(operation) || operation.stopRequested) return;
              submittedRequest = await submit({
                ...requestBody,
                confirmIdenticalSubmission: true,
              });
              result = (await submittedRequest.response.json().catch(() => ({}))) as typeof result;
            }
            if (!isOperationCurrent(operation)) return;
            if (!submittedRequest.response.ok || !result.run) {
              throw new Error(result.issues?.[0]?.message ?? result.error ?? '运行提交失败');
            }
            if (
              result.run.targetNodeId !== nodeSnapshot.id ||
              result.run.projectId !== operation.projectId
            ) {
              throw new Error('运行提交响应目标与节点不一致');
            }
            recordOperationLog(authUser?.id, {
              category: 'generation',
              action: '运行已受理',
              operationId: operation.id,
              requestId: submittedRequest.requestId,
              projectId: operation.projectId,
              nodeId: nodeSnapshot.id,
              runId: result.run.id,
              mediaType: nodeSnapshot.data.mediaType,
              target,
              outcome: 'success',
            });
            operation.runs.set(nodeSnapshot.id, result.run);
            const runId = result.run.id;
            // 手工输出绑定仍要保存画布。终态可先入账，释放锁要等该节点保存结束。
            let mayRelease = !nodeSnapshot.data.manualOutput;
            let completedRun: RunRecord | undefined;
            let resolveTerminal!: (run: RunRecord) => void;
            const terminal = new Promise<RunRecord>((resolve) => {
              resolveTerminal = resolve;
            });
            const acceptTerminal = (run: RunRecord) => {
              if (
                !isOperationCurrent(operation) ||
                nodeRunOperationByNodeRef.current.get(nodeSnapshot.id) !== operation ||
                run.id !== runId ||
                run.targetNodeId !== nodeSnapshot.id ||
                run.projectId !== operation.projectId ||
                !isTerminalRun(run)
              )
                return;
              const latest = runRecordsRef.current[nodeSnapshot.id];
              if (
                latest?.id !== runId ||
                latest.targetNodeId !== nodeSnapshot.id ||
                latest.projectId !== operation.projectId ||
                !isTerminalRun(latest)
              )
                return;
              completedRun = latest;
              operation.runs.set(nodeSnapshot.id, latest);
              resolveTerminal(latest);
              if (
                !mayRelease ||
                (nodeSnapshot.data.mediaType === 'video' &&
                  latest.status === 'failed' &&
                  isUnknownVideoSubmission(latest))
              )
                return;
              terminalListeners.delete(nodeSnapshot.id);
              if (releaseNodeRunOperation(nodeSnapshot.id, operation)) scheduleNodeLockSync();
            };
            terminalListeners.set(nodeSnapshot.id, acceptTerminal);
            updateNodeRunState(nodeSnapshot.id, result.run, 'submitted');
            // SSE 可能先于提交回执；只有两者的运行身份一致才能释放节点。
            const known = runRecordsRef.current[nodeSnapshot.id];
            if (known) acceptTerminal(known);
            // 立即接住轮询错误，不用等同批其他请求拿到回执后才处理。
            const completion = Promise.race([
              terminal,
              pollRun(runId, nodeSnapshot.id, operation, targetIndex, () => completedRun),
            ]).then(
              (value) => ({ status: 'fulfilled' as const, value }),
              (reason: unknown) => ({ status: 'rejected' as const, reason }),
            );
            submitted.push({ node: nodeSnapshot, run: result.run, completion });
            if (nodeSnapshot.data.manualOutput) {
              nodesRef.current = nodesRef.current.map((candidate) =>
                candidate.id === nodeSnapshot.id
                  ? { ...candidate, data: { ...candidate.data, manualOutputRunId: result.run!.id } }
                  : candidate,
              );
              setNodes(nodesRef.current);
              canvasDirtyRef.current = true;
              try {
                await saveCanvas();
              } finally {
                mayRelease = true;
                const latest = runRecordsRef.current[nodeSnapshot.id];
                if (latest) acceptTerminal(latest);
              }
              if (!isOperationCurrent(operation)) return;
            }
            if (operation.stopRequested) {
              try {
                await cancelOperationRuns(operation, nodeSnapshot.id);
              } catch (error) {
                if (!isOperationCurrent(operation)) return;
                for (const operationNodeId of operation.nodeIds) {
                  if (nodeRunOperationByNodeRef.current.get(operationNodeId) === operation) {
                    nodeRunControlStore.set(operationNodeId, {
                      stoppable: videoRunCanStillStop(
                        runRecordsRef.current[operationNodeId],
                        nodesRef.current.find((candidate) => candidate.id === operationNodeId),
                      ),
                      stopRequested: false,
                    });
                  }
                }
                setNotice({
                  kind: 'error',
                  message: error instanceof Error ? error.message : '停止运行失败',
                });
                submissionError = error instanceof Error ? error.message : '停止运行失败';
              }
            }
          } catch (error) {
            if (!isOperationCurrent(operation)) return;
            submissionError ??= isBrowserNetworkError(error)
              ? '网络连接中断，无法确认提交结果，请先核对运行记录'
              : error instanceof Error
                ? error.message
                : '运行提交失败';
            recordOperationLog(authUser?.id, {
              category: 'system',
              action: '运行提交失败',
              operationId: operation.id,
              projectId: operation.projectId,
              nodeId: targetNode.id,
              mediaType: targetNode.data.mediaType,
              errorType: error instanceof Error ? error.name : 'UnknownError',
            });
          }
        };
        await Promise.all(targets.map(submitTarget));
        delete operation.stopWaiting;
        if (!isOperationCurrent(operation) || (!submitted.length && !submissionError)) return;
        if (
          submissionError &&
          !operation.stopRequested &&
          submitted.length > 0 &&
          submitted.length < targets.length
        ) {
          setNotice({
            kind: 'error',
            message: `已确认受理 ${submitted.length}/${targets.length} 份。${submissionError}`,
          });
        }
        const completed = await Promise.all(submitted.map((entry) => entry.completion));
        if (!isOperationCurrent(operation)) return;
        completed.forEach((entry, index) => {
          const submittedRun = submitted[index];
          if (!submittedRun) return;
          const networkUnknown =
            entry.status === 'rejected' && entry.reason instanceof RunStatusNetworkError;
          const succeeded = entry.status === 'fulfilled' && entry.value.status === 'succeeded';
          recordOperationLog(authUser?.id, {
            category: succeeded ? 'generation' : 'system',
            action: networkUnknown ? '暂无法确认运行状态' : succeeded ? '生成完成' : '生成未成功',
            operationId: operation.id,
            projectId: operation.projectId,
            nodeId: submittedRun.node.id,
            runId: submittedRun.run.id,
            mediaType: submittedRun.node.data.mediaType,
            outcome: networkUnknown ? 'pending' : succeeded ? 'success' : 'error',
            ...(entry.status === 'rejected' ? { errorType: 'RUN_STATUS_UNAVAILABLE' } : {}),
          });
        });
        const succeeded = completed.filter(
          (entry) => entry.status === 'fulfilled' && entry.value.status === 'succeeded',
        ).length;
        const failed = completed.find(
          (entry) => entry.status === 'rejected' || entry.value.status !== 'succeeded',
        );
        const errorMessage =
          submissionError ??
          (failed?.status === 'rejected'
            ? failed.reason instanceof Error
              ? failed.reason.message
              : '运行状态加载失败'
            : (failed?.value.error ?? (failed ? runStatusLabel(failed.value.status) : undefined)));
        setNotice(
          errorMessage
            ? {
                kind: 'error',
                message:
                  targets.length > 1
                    ? `已完成 ${succeeded}/${targets.length} 份，已确认受理 ${submitted.length} 份。${errorMessage}${submitted.length < targets.length && !errorMessage.includes('核对运行记录') ? '。请先核对运行记录' : ''}`
                    : errorMessage,
              }
            : {
                kind: 'success',
                message:
                  targets.length > 1
                    ? `已完成 ${succeeded} 份生成`
                    : `${nodeSnapshot.data.label} 已完成`,
              },
        );
      } catch (error) {
        if (!isOperationCurrent(operation)) return;
        setNotice({ kind: 'error', message: error instanceof Error ? error.message : '运行失败' });
      } finally {
        activeGenerationBatchesRef.current.delete(operation);
        let released = false;
        for (const operationNodeId of operation.nodeIds) {
          if (releaseNodeRunOperation(operationNodeId, operation)) released = true;
        }
        terminalListeners.clear();
        if (released) scheduleNodeLockSync();
      }
    },
    [
      commitForkGraph,
      authUser?.id,
      cancelOperationRuns,
      createGenerateNode,
      isOperationCurrent,
      isNodeBusy,
      modal,
      nodeRunControlStore,
      pollRun,
      promoteSourceNodeToGenerate,
      projectId,
      releaseNodeRunOperation,
      rememberHistory,
      saveCanvas,
      scheduleNodeLockSync,
      setEdges,
      setNodes,
      syncNodeLocks,
      updateNodeRunState,
    ],
  );

  /** 画布运行入口跟随 runNode 的实际依赖，节点内容仍由 runNode 读取最新快照。 */
  const handleRunNode = useCallback(
    (node: AssetFlowNode, target?: NodeRunTarget, trigger?: string) =>
      void runNode(node, target, undefined, undefined, trigger),
    [runNode],
  );

  /** 打开共用 Skill 库，不捕获画布节点或选中状态。 */
  const handleOpenSkillWorkbench = useCallback(() => setShowSkillWorkbench(true), []);

  /**
   * 图片悬浮栏「修改图片」只创建带原图引用的草稿，选中后等待用户手动生成。
   * @param sourceNodeId 被引用的图片节点 ID；来源缺失或正忙时提示错误，不创建节点。
   */
  const handleCreateImageEditNode = useCallback(
    (sourceNodeId: string) => {
      const source = nodesRef.current.find((node) => node.id === sourceNodeId);
      if (!source) {
        setNotice({ kind: 'error', message: '图片来源节点已不存在，请重新选择图片节点' });
        return;
      }
      if (isNodeBusy(source.id)) {
        setNotice({ kind: 'error', message: '节点正在保存或提交，请稍后再试' });
        return;
      }
      if (!projectId) {
        setNotice({ kind: 'error', message: '项目尚未连接' });
        return;
      }
      const imageEditSource = freezeImageEditSource(source);
      if (!imageEditSource) {
        setNotice({ kind: 'error', message: '该节点还没有图片内容，请先上传或生成图片' });
        return;
      }
      const dimensions = getNewNodeDimensions('image');
      const position = getNodePlacementRightOf(source, nodesRef.current, dimensions);
      let child: AssetFlowNode;
      try {
        child = createGenerateNode('image', position, {
          ...inheritedGenerateData(source.data),
          label: createUniqueForkLabel(source.data.label, nodesRef.current),
          imageEditSource,
        });
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '图片输出参数无效',
        });
        return;
      }
      const connection = buildConnectedGenerateNodeConnection(
        {
          mediaType: 'image',
          position,
          existingNodeId: source.id,
          handleType: 'source',
          handleId: 'output:image',
          role: 'imageEdit',
          label: '图片修改节点',
        },
        child.id,
        source,
      );
      const validation = validateCanvasConnection(
        connection,
        [...nodesRef.current, child],
        edgesRef.current,
      );
      if (!validation.ok) {
        setNotice({ kind: 'error', message: '来源图无法连接到修改节点，请重新选择图片节点' });
        return;
      }
      commitForkGraph(
        child,
        [
          {
            ...connection,
            id: `edge_${connection.source}_${connection.target}_${Date.now()}`,
            animated: true,
          },
        ],
        source.id,
      );
      setNotice(
        nodePreferenceNoticeRef.current
          ? { kind: 'error', message: `已创建新节点；${nodePreferenceNoticeRef.current}` }
          : { kind: 'success', message: `已创建${child.data.label}` },
      );
    },
    [commitForkGraph, createGenerateNode, isNodeBusy, projectId],
  );

  /** 对 Midjourney 四宫格或拆图子节点批量创建节点并并发发起 U1-U4 放大或 V1-V4 变体。 */
  const handleMidjourneyAction = useCallback(
    async (input: NodeMidjourneyActionInput) => {
      const items = sortMidjourneyActionItems(input.items);
      if (items.length === 0) return;
      if (!projectId) {
        setNotice({ kind: 'error', message: '项目尚未连接' });
        return;
      }
      const source = nodesRef.current.find((node) => node.id === input.sourceNodeId);
      if (!source) {
        setNotice({ kind: 'error', message: '来源图片节点已不存在，请重新选择图片节点' });
        return;
      }
      if (isNodeBusy(source.id)) {
        setNotice({ kind: 'error', message: '节点正在保存或提交，请稍后再试' });
        return;
      }
      const repeatCount = Math.min(4, Math.max(1, Math.trunc(input.repeatCount ?? 1)));
      const resolveItemModel = (item: (typeof items)[number]) => {
        if (item.modelAlias) {
          const preferredCred = item.credentialId ?? input.credentialId;
          const exact =
            (preferredCred
              ? modelCatalog.find(
                  (model) => model.id === item.modelAlias && model.credentialId === preferredCred,
                )
              : undefined) ?? modelCatalog.find((model) => model.id === item.modelAlias);
          return (
            exact ?? {
              id: item.modelAlias,
              ...(preferredCred ? { credentialId: preferredCred } : {}),
            }
          );
        }
        const candidates = modelCatalog.filter(
          (model) => midjourneyModelAction(model.id, model.capabilities) === item.action,
        );
        if (candidates.length === 0) return undefined;
        const score = (model: (typeof modelCatalog)[number]) =>
          (model.available !== false ? 4 : 0) +
          (model.mediaTypes.includes('image') ? 2 : 0) +
          (input.credentialId && model.credentialId === input.credentialId ? 1 : 0);
        return [...candidates].sort((left, right) => score(right) - score(left))[0];
      };
      const itemModels = new Map<(typeof items)[number], { id: string; credentialId?: string }>();
      for (const item of items) {
        const targetModel = resolveItemModel(item);
        if (!targetModel) {
          setNotice({
            kind: 'error',
            message:
              item.action === 'upscale'
                ? '未找到可用的 Midjourney 放大模型，请在节点右侧放大卡片手动选择模型'
                : '未找到可用的 Midjourney 变体模型，请在节点右侧变体卡片手动选择模型',
          });
          return;
        }
        itemModels.set(item, targetModel);
      }

      const dimensions = getNewNodeDimensions('image');
      const plannedNodes: AssetFlowNode[] = [...nodesRef.current];
      const existingLabels = nodesRef.current.map((node) => node.data.label);
      const children: AssetFlowNode[] = [];
      for (const item of items) {
        const targetModel = itemModels.get(item)!;
        const tag = `${item.action === 'upscale' ? 'U' : 'V'}${item.index}`;
        for (let copy = 0; copy < repeatCount; copy++) {
          const position = getNodePlacementRightOf(source, plannedNodes, dimensions);
          const label = createUniqueNodeLabel(`${source.data.label} · ${tag}`, existingLabels);
          existingLabels.push(label);
          let child: AssetFlowNode;
          try {
            child = createGenerateNode('image', position, {
              label,
              modelAlias: targetModel.id,
              ...(targetModel.credentialId ? { credentialId: targetModel.credentialId } : {}),
              generationCount: 1,
              prompt: `${item.action === 'upscale' ? '放大' : '变体'} ${tag}`,
              parameters: {
                n: 1,
                midjourneyOperation: {
                  action: item.action,
                  index: item.index,
                  originTaskId: input.originTaskId,
                  sourceNodeId: source.id,
                  ...(input.sourceAssetId ? { sourceAssetId: input.sourceAssetId } : {}),
                  ...(input.sourceAssetVersion
                    ? { sourceAssetVersion: input.sourceAssetVersion }
                    : {}),
                },
              },
            });
          } catch (error) {
            setNotice({
              kind: 'error',
              message: error instanceof Error ? error.message : 'Midjourney 操作参数无效',
            });
            return;
          }
          children.push(child);
          plannedNodes.push(child);
        }
      }

      rememberHistory();
      setSelectedGroupId(null);
      let nextZIndex = getNextElevatedNodeZIndex(nodesRef.current);
      const lastChildId = children[children.length - 1]!.id;
      const elevatedChildren = children.map((child) => ({
        ...child,
        selected: child.id === lastChildId,
        zIndex: nextZIndex++,
      }));
      recordOperationLog(authUser?.id, {
        category: 'canvas',
        action: '添加分叉节点',
        projectId: initialProject.id,
        nodeId: lastChildId,
        nodeIds: elevatedChildren.map((child) => child.id),
        nodeTypes: elevatedChildren.map((child) => child.data.mediaType),
        count: elevatedChildren.length,
      });
      const nextNodes = [
        ...nodesRef.current.map((node) => (node.selected ? { ...node, selected: false } : node)),
        ...elevatedChildren,
      ];
      const sourceGroup = groupsRef.current.find((group) => group.nodeIds.includes(source.id));
      let nextGroups = groupsRef.current;
      if (sourceGroup) {
        for (const child of elevatedChildren) {
          nextGroups = assignNodeToGroup(nextGroups, child.id, sourceGroup.id).map((group) =>
            group.id === sourceGroup.id ? expandGroupToFitNode(group, child) : group,
          );
        }
      }
      nodesRef.current = nextNodes;
      groupsRef.current = nextGroups;
      setNodes(nextNodes);
      setGroups(nextGroups);
      setSelectedNodeId(lastChildId);
      canvasDirtyRef.current = true;

      try {
        await saveCanvas();
      } catch (error) {
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '画布保存失败',
        });
        return;
      }
      if (awaitingRemoteCanvasRef.current) {
        setNotice({
          kind: 'error',
          message: '画布存在待同步更改，请同步后从新建节点重新执行',
        });
        return;
      }

      for (const child of elevatedChildren) {
        void runNode(child, 'sameNode', undefined, undefined, 'midjourney-action');
      }
      const tags = items.map((item) => {
        const tag = `${item.action === 'upscale' ? 'U' : 'V'}${item.index}`;
        return repeatCount > 1 ? `${tag}×${repeatCount}` : tag;
      });
      setNotice({
        kind: 'success',
        message:
          elevatedChildren.length === 1
            ? `已创建 ${elevatedChildren[0]!.data.label} 并开始生成`
            : `已创建 ${elevatedChildren.length} 个 Midjourney 任务（${tags.join('、')}）并并发生成`,
      });
    },
    [
      authUser?.id,
      createGenerateNode,
      initialProject.id,
      isNodeBusy,
      modelCatalog,
      projectId,
      rememberHistory,
      runNode,
      saveCanvas,
      setGroups,
      setNodes,
    ],
  );

  /** 无来源时直接创建空草稿；从视频节点发起时仍冻结该节点的回显版本。 */
  const handleCreateVideoRecreationNode = useCallback(
    async (sourceNodeId?: string, requestedPosition?: { x: number; y: number }) => {
      if (!projectId) return;
      if (!sourceNodeId) {
        const count = nodesRef.current.length;
        const position = requestedPosition ??
          canvasCenterPositionRef.current ?? {
            x: 100 + (count % 3) * 250,
            y: 100 + Math.floor(count / 3) * 220,
          };
        const child = createGenerateNode('video', position, {
          label: createUniqueNodeLabel(
            '短视频复刻',
            nodesRef.current.map((item) => item.data.label),
          ),
          videoMode: 'omni_reference',
          videoRecreationDraft: true,
          generationCount: 1,
          parameters: {},
        });
        rememberHistory();
        appendNodes([child]);
        canvasDirtyRef.current = true;
        setNotice({ kind: 'success', message: '已创建短视频复刻节点' });
        return;
      }
      if (recreationCreatingRef.current.has(sourceNodeId)) return;
      const source = nodesRef.current.find((item) => item.id === sourceNodeId);
      if (!source || source.data.mediaType !== 'video' || isNodeBusy(sourceNodeId)) return;
      const result = source.data.manualOutput ? undefined : source.data.resultAsset;
      const assetId = result?.assetId ?? source.data.assetId;
      if (!assetId) {
        setNotice({ kind: 'error', message: '请先上传或生成参考视频' });
        return;
      }
      const generation = getAuthSessionGeneration();
      const { readSignal } = runPollingLifecycleRef.current;
      recreationCreatingRef.current.add(sourceNodeId);
      try {
        const asset = assets.find((item) => item.id === assetId);
        const knownVersion = nodeEchoAssetVersion(source) ?? asset?.latestVersion;
        // 历史回显必须读取对应版本的时长，不能套用资源库中最新视频的元数据。
        const versions =
          knownVersion === undefined || knownVersion !== asset?.latestVersion
            ? await fetchAssetVersions(assetId, API_BASE_URL, apiFetch, readSignal)
            : undefined;
        const version = knownVersion ?? versions?.at(-1)?.version;
        if (!version || (versions && !versions.some((item) => item.version === version)))
          throw new Error('无法确认视频版本，请刷新资源后重试');
        if (
          readSignal?.aborted ||
          generation !== getAuthSessionGeneration() ||
          recreationProjectRef.current !== projectId
        )
          return;
        const latest = nodesRef.current.find((item) => item.id === sourceNodeId);
        const latestResult = latest?.data.manualOutput ? undefined : latest?.data.resultAsset;
        if (
          !latest ||
          (latestResult?.assetId ?? latest.data.assetId) !== assetId ||
          (nodeEchoAssetVersion(latest) !== undefined && nodeEchoAssetVersion(latest) !== version)
        )
          throw new Error('来源视频已变化，请重新创建复刻节点');
        const duration =
          versions?.find((item) => item.version === version)?.metadata?.durationSeconds ??
          (asset?.latestVersion === version ? asset?.metadata?.durationSeconds : undefined);
        const config = videoRecreationConfigSchema.parse({
          version: 1,
          source: {
            assetId,
            assetVersion: version,
            name: (asset?.name ?? source.data.label).slice(0, 160),
            sourceNodeId,
            ...(typeof duration === 'number' && duration > 0 ? { durationSeconds: duration } : {}),
          },
          bindings: [],
        });
        const position = getNodePlacementRightOf(
          latest,
          nodesRef.current,
          getNewNodeDimensions('video'),
        );
        const child = createGenerateNode('video', position, {
          label: createUniqueNodeLabel(
            '短视频复刻',
            nodesRef.current.map((item) => item.data.label),
          ),
          videoMode: 'omni_reference',
          videoRecreation: config,
          generationCount: 1,
        });
        child.data = applyVideoRecreationConfig(child.data, config);
        commitForkGraph(child, [], sourceNodeId);
        setNotice({
          kind: 'success',
          message: '已创建短视频复刻节点：分析整条视频后绑定人物即可，无需手写提示词',
        });
      } catch (error) {
        if (
          !readSignal?.aborted &&
          generation === getAuthSessionGeneration() &&
          recreationProjectRef.current === projectId
        )
          setNotice({
            kind: 'error',
            message: error instanceof Error ? error.message : '创建复刻节点失败',
          });
      } finally {
        recreationCreatingRef.current.delete(sourceNodeId);
      }
    },
    [
      assets,
      projectId,
      isNodeBusy,
      createGenerateNode,
      commitForkGraph,
      appendNodes,
      rememberHistory,
    ],
  );

  const retryNodeRun = useCallback(
    async (nodeId: string) => {
      const previousRun = runRecordsRef.current[nodeId];
      const node = nodesRef.current.find((candidate) => candidate.id === nodeId);
      if (!previousRun || !node) throw new Error('没有可重试的运行记录');
      const hasSavedPrompt =
        nodeHasPrompt(node.data) ||
        (typeof node.data.parameters?.prompt === 'string' &&
          node.data.parameters.prompt.trim().length > 0);
      const hasConnectedInput = edgesRef.current.some((edge) => edge.target === node.id);
      const hasAttachedResource = Boolean(node.data.resourceRefs?.some((ref) => ref.attached));
      const isVideoUpscale =
        node.data.mediaType === 'video' && isVideoUpscaleModel(node.data.modelAlias);
      const isMidjourneyOp = Boolean(readMidjourneyOperation(node.data.parameters));
      if (node.data.imageEditSource && !hasSavedPrompt) {
        throw new Error('请先填写图片修改要求后再重试');
      }
      if (
        !isVideoUpscale &&
        !isMidjourneyOp &&
        !hasSavedPrompt &&
        !hasConnectedInput &&
        !hasAttachedResource
      ) {
        throw new Error('当前节点没有保存提示词或参考素材，请先补充提示词或参考图后再生成');
      }

      // 配置修改后不能继续复用旧 Run 的冻结绑定；重新走当前节点入口，
      // 让服务端基于最新画布、模型和凭据创建新的不可变快照。
      await runNode(
        node,
        'sameNode',
        undefined,
        undefined,
        'retry',
        unknownVideoRecreation(node, previousRun),
      );
    },
    [runNode],
  );

  /** 只读查询失败或历史取消视频节点的原上游任务；复用原 Run，不创建新任务。 */
  const recoverNodeRun = useCallback(
    async (nodeId: string) => {
      const run = runRecordsRef.current[nodeId];
      const node = nodesRef.current.find((candidate) => candidate.id === nodeId);
      if (!run || !node) throw new Error('没有可获取资源的运行记录');
      if (
        node.data.mode === 'source' ||
        node.data.mediaType !== 'video' ||
        !['failed', 'cancelled'].includes(run.status) ||
        !upstreamTaskIdForRun(run)
      )
        throw new Error('仅有上游任务 ID 的失败视频可查询原资源');
      if (run.targetNodeId !== nodeId || run.projectId !== projectIdRef.current)
        throw new Error('原运行记录与当前节点不一致');
      if (isNodeBusy(nodeId)) throw new Error('该节点正在处理任务，请稍后再试');
      const operation: NodeRunOperation = {
        id: crypto.randomUUID(),
        sourceNodeId: nodeId,
        nodeIds: new Set([nodeId]),
        runs: new Map([[nodeId, run]]),
        cancellingRunIds: new Set(),
        stopRequested: false,
        lifecycle: runPollingLifecycleRef.current,
        authGeneration: getAuthSessionGeneration(),
        projectId: run.projectId,
      };
      nodeRunLocksRef.current.add(nodeId);
      nodeRunOperationByNodeRef.current.set(nodeId, operation);
      syncNodeLocks();
      try {
        const response = await apiFetch(
          `${API_BASE_URL}/v1/runs/${encodeURIComponent(run.id)}/recover`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ retrieveOnly: true }),
          },
          { expectedAuthGeneration: operation.authGeneration },
        );
        const result = (await response.json().catch(() => ({}))) as {
          run?: RunRecord;
          error?: string;
        };
        if (!isOperationCurrent(operation)) return;
        if (!response.ok || !result.run) throw new Error(result.error ?? '获取原资源失败');
        if (
          result.run.id !== run.id ||
          result.run.targetNodeId !== nodeId ||
          result.run.projectId !== run.projectId
        )
          throw new Error('获取资源响应与原运行记录不一致');
        updateNodeRunState(nodeId, result.run);
        const completed = isActiveRunStatus(result.run.status)
          ? await pollRun(run.id, nodeId, operation)
          : result.run;
        if (!isOperationCurrent(operation)) return;
        if (completed.status !== 'succeeded' || !completed.result?.asset)
          throw new Error(completed.error ?? '原任务暂未返回可用资源，请稍后再次尝试获取');
        setNotice({ kind: 'success', message: '已获取原任务资源' });
      } catch (error) {
        if (!isOperationCurrent(operation)) return;
        setNotice({
          kind: 'error',
          message: error instanceof Error ? error.message : '获取原资源失败',
        });
        throw error;
      } finally {
        if (nodeRunOperationByNodeRef.current.get(nodeId) === operation) {
          nodeRunOperationByNodeRef.current.delete(nodeId);
          nodeRunLocksRef.current.delete(nodeId);
          const current = runRecordsRef.current[nodeId];
          if (current && isActiveRunStatus(current.status))
            nodeRunControlStore.set(nodeId, {
              stoppable: videoRunCanStillStop(
                current,
                nodesRef.current.find((candidate) => candidate.id === nodeId),
              ),
              stopRequested: current.status === 'cancel_requested',
              submitting: false,
            });
          else nodeRunControlStore.clear(nodeId);
          syncNodeLocks();
        }
      }
    },
    [
      isNodeBusy,
      isOperationCurrent,
      nodeRunControlStore,
      pollRun,
      syncNodeLocks,
      updateNodeRunState,
    ],
  );

  const retryNodeFromCanvas = useCallback(
    async (nodeId: string) => {
      try {
        await retryNodeRun(nodeId);
      } catch (error) {
        setNotice({ kind: 'error', message: error instanceof Error ? error.message : '重试失败' });
        throw error;
      }
    },
    [retryNodeRun],
  );

  const commandPaletteCommands = useMemo<readonly CommandPaletteCommand[]>(() => {
    if (!showCommandPalette) return EMPTY_COMMAND_PALETTE_COMMANDS;

    const commands: CommandPaletteCommand[] = [
      {
        id: 'new-text-node',
        label: '新建文字生成节点',
        category: '画布',
        description: '在画布中添加一个可编辑的提示词节点',
        shortcut: 'T',
        icon: <FileText size={15} aria-hidden="true" />,
        onSelect: () => handleAddGenerateNode('text'),
      },
      {
        id: 'upload-asset',
        label: '上传资源',
        category: '资源',
        description: '上传图片、音频、视频或文本资源',
        icon: <Upload size={15} aria-hidden="true" />,
        onSelect: () => uploadInputRef.current?.click(),
      },
      {
        id: 'open-project-hub',
        label: '打开工作台',
        category: '项目',
        description: '查看和切换所有画布项目',
        shortcut: 'H',
        icon: <LayoutGrid size={15} aria-hidden="true" />,
        onSelect: openProjectHub,
      },
      {
        id: 'save-canvas',
        label: '保存画布',
        category: '画布',
        description: '立即保存当前工作流',
        shortcut: '⌘S',
        icon: <Check size={15} aria-hidden="true" />,
        disabled: !projectId || isProjectLoading,
        onSelect: async () => {
          await saveCanvas();
          setNotice({ kind: 'success', message: '画布已保存' });
        },
      },
      {
        id: 'export-workflow',
        label: '导出工作流 JSON',
        category: '导出',
        description: '导出节点、连线和运行元数据',
        icon: <Download size={15} aria-hidden="true" />,
        disabled: !projectId || isExporting,
        onSelect: () => exportProject('workflow'),
      },
      {
        id: 'export-results',
        label: '导出结果 ZIP',
        category: '导出',
        description: '导出工作流清单和结果文件',
        icon: <Archive size={15} aria-hidden="true" />,
        disabled: !projectId || isExporting,
        onSelect: () => exportProject('results'),
      },
      {
        id: 'open-settings',
        label: '打开设置',
        category: '应用',
        description: '管理 API 连接和默认模型',
        icon: <Settings size={15} aria-hidden="true" />,
        onSelect: () => setShowSettings(true),
      },
      {
        id: 'open-asset-library',
        label: '打开素材库',
        category: '资源',
        description: '查看并找回删除节点后保留的生成资源',
        icon: <FolderOpen size={15} aria-hidden="true" />,
        onSelect: () => setShowAssetLibrary(true),
      },
      {
        id: 'toggle-resource-panel',
        label: isMobileWorkspace
          ? showMobileResources
            ? '关闭全部资源'
            : '打开全部资源'
          : isResourceCollapsed || isResourceDocked
            ? '展开资源栏'
            : '折叠资源栏',
        category: '布局',
        icon:
          isResourceCollapsed || isResourceDocked ? (
            <PanelLeftOpen size={15} aria-hidden="true" />
          ) : (
            <PanelLeftClose size={15} aria-hidden="true" />
          ),
        onSelect: handleToggleResourceCollapsed,
      },
    ];

    nodes.forEach((node) => {
      const Icon = mediaIcons[node.data.mediaType];
      commands.push({
        id: `node-${node.id}`,
        label: node.data.label,
        category: '当前项目节点',
        description: `${mediaLabels[node.data.mediaType]}${modeLabels[node.data.mode]}节点`,
        icon: <Icon size={15} aria-hidden="true" />,
        keywords: [node.id, node.data.mediaType, node.data.mode],
        onSelect: () => selectCanvasNode(node.id),
      });
    });

    appearanceThemeOptions.forEach((option) => {
      commands.push({
        id: `theme-${option.value}`,
        label: `切换到${option.label}主题`,
        category: '主题',
        icon: <Palette size={15} aria-hidden="true" />,
        disabled: canvasTheme === option.value,
        onSelect: () => setCanvasTheme(option.value),
      });
    });

    if (selectedNode) {
      const stopping = selectedRunControl.stopRequested;
      const stoppable = selectedNodeBusy && selectedRunControl.stoppable;
      commands.unshift({
        id: 'run-selected-node',
        label: `${stopping ? '停止中' : stoppable ? '停止' : '运行'}「${selectedNode.data.label}」`,
        category: '运行',
        description: stoppable
          ? '仅在请求尚未发送到上游时停止；已受理的视频会继续等待终态'
          : '使用当前提示词、模型和推理强度',
        shortcut: 'R',
        icon: stoppable ? (
          <Square size={15} aria-hidden="true" />
        ) : (
          <Play size={15} aria-hidden="true" />
        ),
        disabled:
          stopping || (!stoppable && (selectedNodeBusy || selectedNode.data.enabled === false)),
        onSelect: () =>
          stoppable
            ? requestStopNode(selectedNode.id)
            : runNode(selectedNode, 'sameNode', undefined, undefined, 'command-palette'),
      });
    }
    return commands;
  }, [
    authUser?.role,
    canvasTheme,
    exportProject,
    handleAddGenerateNode,
    isExporting,
    isProjectLoading,
    isResourceCollapsed,
    isResourceDocked,
    isMobileWorkspace,
    showCommandPalette,
    openProjectHub,
    showMobileResources,
    handleToggleResourceCollapsed,
    selectedNodeBusy,
    selectedRunControl,
    requestStopNode,
    nodes,
    onNavigate,
    projectId,
    runNode,
    saveCanvas,
    selectCanvasNode,
    selectedNode,
  ]);
  return (
    <ImageComparisonCatalogContext.Provider value={imageComparisonCatalog}>
      {modalHolder}
      <Modal
        open={Boolean(stopConfirmation)}
        title="取消当前生成？"
        okText="确认取消"
        cancelText="继续生成"
        okButtonProps={{ danger: true, autoInsertSpace: false }}
        cancelButtonProps={{ autoInsertSpace: false }}
        closable={false}
        destroyOnHidden
        mask={{ closable: false }}
        onCancel={() => closeStopConfirmation(stopConfirmation)}
        onOk={() => confirmStopNode(stopConfirmation)}
      >
        <p>
          仅当请求尚未发送到上游时可以取消。视频任务一旦被上游受理，将继续等待成功回传或明确失败，
          不能因用户取消退款；上游明确失败时系统会处理退款。
        </p>
      </Modal>
      <Modal
        open={Boolean(forceFailConfirmation)}
        title="确认强行中断当前任务？"
        okText="确认强行中断"
        cancelText="继续等待"
        okButtonProps={{ danger: true, autoInsertSpace: false }}
        cancelButtonProps={{ autoInsertSpace: false }}
        closable={false}
        destroyOnHidden
        mask={{ closable: false }}
        onCancel={() => closeForceFailConfirmation(forceFailConfirmation)}
        onOk={() => void confirmForceFailNode(forceFailConfirmation)}
      >
        <p>
          仅未发送到上游的任务或超过 8900
          秒无响应的死任务允许强行中断。未发出的任务会直接中止且不扣费；已提交上游的死任务会标记失败并解锁卡片，不会取消上游任务或自动退款，原上游任务
          ID 会保留，如后续完成仍可点击「获取资源」找回。
        </p>
      </Modal>
      <AssetRenameDialog
        asset={renamingAsset}
        onClose={() => setRenamingAsset(null)}
        onSubmit={submitAssetRename}
      />
      <main className="app-shell" data-theme={canvasTheme} data-node-corners={nodeCorners}>
        <AppNavigation
          route={route}
          projectId={projectId}
          className="mc-canvas-navigation"
          onNavigate={handlePageNavigation}
        />
        <header className="topbar">
          <div className="project-context">
            <Dropdown
              open={showProjects}
              onOpenChange={(open, info) => {
                if (info.source === 'trigger') setShowProjects(open);
              }}
              trigger={['click']}
              autoFocus
              destroyOnHidden
              // 两侧翻转都放不下时由组件库水平避让，保留窄视口内的完整菜单。
              align={{ overflow: { adjustX: true, adjustY: true, shiftX: true } }}
              styles={{ root: { width: 300, maxWidth: 'calc(100vw - 24px)' } }}
              menu={{
                'aria-label': '项目集合',
                selectable: true,
                selectedKeys: projectId ? [projectId] : [],
                style: { maxHeight: 360, overflowY: 'auto' },
                items: [
                  {
                    key: 'create-project',
                    label: '新建',
                    icon: <Plus size={14} aria-hidden="true" />,
                    disabled: isProjectLoading,
                    onClick: () => {
                      setShowProjects(false);
                      setProjectCreateName('未命名项目');
                      setProjectCreateError('');
                      setShowProjectCreate(true);
                    },
                  },
                  { type: 'divider', key: 'project-divider' },
                  ...(showProjects ? projects : []).map((project) => ({
                    key: project.id,
                    disabled: isProjectLoading,
                    icon:
                      project.id === projectId ? (
                        <Check size={14} aria-hidden="true" />
                      ) : (
                        <FolderOpen size={14} aria-hidden="true" />
                      ),
                    label: (
                      <span className="project-menu-item-copy">
                        <strong>{project.name}</strong>
                        <small>{project.id === projectId ? '当前项目' : '一张工作流画布'}</small>
                      </span>
                    ),
                    onClick: () => void switchProject(project),
                  })),
                  ...(projects.length === 0
                    ? [{ key: 'empty-projects', label: '还没有项目', disabled: true }]
                    : []),
                  {
                    type: 'group',
                    key: 'project-note',
                    label: '每个项目独立保存一张工作流画布',
                    children: [],
                  },
                ],
              }}
            >
              <UiButton
                type="button"
                className="project-switcher"
                aria-label="打开项目集合"
                aria-expanded={showProjects}
                aria-haspopup="menu"
                disabled={isProjectLoading}
              >
                <FolderOpen size={15} aria-hidden="true" />
                <span className="project-name">{projectName}</span>
                <ChevronDown size={14} aria-hidden="true" />
              </UiButton>
            </Dropdown>
            <UiButton
              type="button"
              className="icon-button project-hub-trigger"
              aria-label="打开工作台"
              title="工作台：查看所有画布"
              onClick={() => {
                setShowProjects(false);
                openProjectHub();
              }}
              disabled={isProjectLoading}
            >
              <LayoutGrid size={15} aria-hidden="true" />
            </UiButton>
            <span className="save-state" role="status" aria-label={saveState} title={saveState}>
              {saveState === '已保存到项目' ? <Check size={13} aria-hidden="true" /> : null}
              <span className="save-state-label">{saveState}</span>
            </span>
            {!isMobileWorkspace && (
              <AppearancePicker
                placement="bottom"
                canvasTheme={canvasTheme}
                onThemeChange={setCanvasTheme}
                canvasBackground={canvasBackground}
                onBackgroundChange={setCanvasBackground}
                canvasEdgePathStyle={canvasEdgePathStyle}
                onEdgePathStyleChange={setCanvasEdgePathStyle}
                canvasEdgeEffect={canvasEdgeEffect}
                onEdgeEffectChange={setCanvasEdgeEffect}
                canvasEdgeEffectMode={canvasEdgeEffectMode}
                onEdgeEffectModeChange={setCanvasEdgeEffectMode}
                canvasShowEdges={canvasShowEdges}
                onShowEdgesChange={setCanvasShowEdges}
              />
            )}
          </div>
          {isMobileWorkspace && (
            <div className="mobile-workspace-triggers" aria-label="手机画布工具">
              <UiButton
                type="button"
                className="icon-button"
                ref={mobileResourcesTriggerRef}
                aria-label="打开全部资源"
                title="全部资源"
                aria-haspopup="dialog"
                aria-expanded={showMobileResources}
                aria-controls="mobile-workspace-resources"
                onClick={() => {
                  setShowMobileMenu(false);
                  setShowMobileResources(true);
                }}
              >
                <PanelLeftOpen size={19} aria-hidden="true" />
              </UiButton>
              <UiButton
                ref={mobileMenuTriggerRef}
                type="button"
                className="icon-button"
                aria-label="打开画布菜单"
                title="画布菜单"
                aria-haspopup="dialog"
                aria-expanded={showMobileMenu}
                aria-controls="mobile-workspace-menu"
                onClick={() => {
                  setShowMobileResources(false);
                  setShowMobileMenu(true);
                }}
              >
                <Menu size={19} aria-hidden="true" />
              </UiButton>
            </div>
          )}
          <MobileWorkspacePanel
            mobile={isMobileWorkspace}
            open={showMobileMenu}
            title="画布菜单"
            id="mobile-workspace-menu"
            kind="menu"
            restoreFocusRef={
              showCommandPalette || showSettings || showAgentConnections
                ? undefined
                : mobileMenuTriggerRef
            }
            onClose={() => setShowMobileMenu(false)}
          >
            <div className="topbar-actions">
              {isMobileWorkspace && (
                <TopbarEditTools
                  mobile={isMobileWorkspace}
                  commandPaletteOpen={showCommandPalette}
                  triggerRef={commandPaletteTriggerRef}
                >
                  <div className="topbar-tool-cluster" aria-label="画布编辑工具">
                    <UiButton
                      type="button"
                      className="icon-button command-palette-trigger"
                      aria-label="打开命令面板"
                      title="命令面板（Ctrl/Cmd+K）"
                      onClick={() => {
                        setShowMobileMenu(false);
                        openCommandPalette();
                      }}
                    >
                      <Search size={16} aria-hidden="true" />
                      <span className="command-palette-trigger-label">命令</span>
                    </UiButton>
                    <span className="topbar-tool-divider" aria-hidden="true" />
                    <UiButton
                      type="button"
                      className="icon-button"
                      aria-label="撤销"
                      title="撤销"
                      onClick={undoCanvas}
                      disabled={historyRef.current.past.length === 0}
                    >
                      <Undo2 size={16} />
                    </UiButton>
                    <UiButton
                      type="button"
                      className="icon-button"
                      aria-label="重做"
                      title="重做"
                      onClick={redoCanvas}
                      disabled={historyRef.current.future.length === 0}
                    >
                      <Redo2 size={16} />
                    </UiButton>
                    <span className="topbar-tool-divider" aria-hidden="true" />
                    <UiButton
                      type="button"
                      className="icon-button canvas-arrange-trigger"
                      aria-label="整理节点"
                      title="整理全部节点：从左到右排列，独立节点每行最多 5 个，相连节点按层级排列，父节点居中；保留分组，可撤销"
                      onClick={arrangeCanvas}
                      disabled={!isCanvasReady || isProjectLoading || nodes.length < 2}
                    >
                      <LayoutGrid size={16} aria-hidden="true" />
                      <span>整理</span>
                    </UiButton>
                    <AppearancePicker
                      placement="top"
                      canvasTheme={canvasTheme}
                      onThemeChange={setCanvasTheme}
                      canvasBackground={canvasBackground}
                      onBackgroundChange={setCanvasBackground}
                      canvasEdgePathStyle={canvasEdgePathStyle}
                      onEdgePathStyleChange={setCanvasEdgePathStyle}
                      canvasEdgeEffect={canvasEdgeEffect}
                      onEdgeEffectChange={setCanvasEdgeEffect}
                    />
                  </div>
                </TopbarEditTools>
              )}
              <AccountMenu
                clickOnly={isMobileWorkspace}
                projectId={projectId}
                user={authUser}
                onRequestLogin={onRequestLogin}
                onLogout={onLoggedOut}
                onNavigate={handlePageNavigation}
                triggerRef={accountMenuTriggerRef}
                renderContainer={(accountTrigger, closeAccountMenu) => (
                  <div className="topbar-right-cluster">
                    {authUser &&
                      typeof accountActions?.credits === 'number' &&
                      Number.isFinite(accountActions.credits) && (
                        <>
                          <CanvasBalance
                            credits={accountActions.credits}
                            onToggle={closeAccountMenu}
                          />
                          <span className="topbar-cluster-divider" aria-hidden="true" />
                        </>
                      )}
                    {authUser && (accountActions?.onOpenWallet || accountActions?.topUpUrl) && (
                      <>
                        <UiButton
                          type="button"
                          variant="ghost"
                          className="topbar-topup-button"
                          aria-label="积分充值"
                          title="前往 New API 钱包充值"
                          disabled={
                            Boolean(accountActions.onOpenWallet) &&
                            (openingWallet || !isCanvasReady || isProjectLoading)
                          }
                          onClick={(event) => void handleTopUp(event, closeAccountMenu)}
                        >
                          充值
                        </UiButton>
                        <span className="topbar-cluster-divider" aria-hidden="true" />
                      </>
                    )}
                    <UiButton
                      type="button"
                      className="icon-button topbar-onboarding-button"
                      aria-label="新手引导"
                      title="新手引导"
                      onClick={() => {
                        closeAccountMenu();
                        setShowMobileMenu(false);
                        setOnboardingTourOpen(true);
                      }}
                    >
                      <HelpCircle size={16} aria-hidden="true" />
                    </UiButton>
                    <span className="topbar-cluster-divider" aria-hidden="true" />
                    <UiButton
                      type="button"
                      className="icon-button topbar-agent-button"
                      aria-label="连接 Agent"
                      title="连接外部 Agent"
                      disabled={!isCanvasReady || isProjectLoading || !authUser}
                      onClick={() => {
                        closeAccountMenu();
                        const generation = getAuthSessionGeneration();
                        void saveCanvas()
                          .then(() => {
                            if (
                              projectIdRef.current !== projectId ||
                              generation !== getAuthSessionGeneration()
                            )
                              return;
                            setShowMobileMenu(false);
                            openAgentConnections();
                          })
                          .catch((error: unknown) => {
                            setNotice({
                              kind: 'error',
                              message:
                                error instanceof Error ? error.message : '请先保存画布后连接 Agent',
                            });
                          });
                      }}
                    >
                      <Bot size={16} aria-hidden="true" />
                    </UiButton>
                    <span className="topbar-cluster-divider" aria-hidden="true" />
                    {accountTrigger}
                  </div>
                )}
                actions={
                  isMobileWorkspace
                    ? []
                    : [
                        {
                          key: 'onboarding-tour',
                          label: '新手引导',
                          icon: <HelpCircle size={15} aria-hidden="true" />,
                          title: '重新查看画布新手操作引导',
                          onSelect: () => {
                            setShowMobileMenu(false);
                            setOnboardingTourOpen(true);
                          },
                        },
                        {
                          key: 'skill-workbench',
                          label: '技能工作台',
                          icon: <WandSparkles size={15} aria-hidden="true" />,
                          title: '打开技能工作台',
                          onSelect: () => {
                            setShowMobileMenu(false);
                            handleOpenSkillWorkbench();
                          },
                        },
                        ...appearanceMenuActions({
                          canvasTheme,
                          onThemeChange: setCanvasTheme,
                          canvasBackground,
                          onBackgroundChange: setCanvasBackground,
                        }),
                        {
                          key: 'toggle-canvas-edges',
                          label: canvasShowEdges ? '隐藏连线' : '显示连线',
                          icon: canvasShowEdges ? (
                            <Eye size={15} aria-hidden="true" />
                          ) : (
                            <EyeOff size={15} aria-hidden="true" />
                          ),
                          title: '显示或隐藏画布连接线（不影响实际连接关系与运行）',
                          onSelect: () => {
                            setCanvasShowEdges((current) => !current);
                          },
                        },
                        {
                          key: 'canvas-edge-effect-mode',
                          label: '连线特效',
                          icon: <Sparkles size={15} aria-hidden="true" />,
                          choices: {
                            items: (
                              [
                                { value: 'focus', label: '仅聚焦节点（默认）' },
                                { value: 'always', label: '始终显示' },
                                { value: 'off', label: '关闭特效' },
                              ] as const
                            ).map((option) => ({
                              key: option.value,
                              checked: canvasEdgeEffectMode === option.value,
                              label: (
                                <span className="appearance-choice">
                                  <span>{option.label}</span>
                                  {canvasEdgeEffectMode === option.value ? (
                                    <Check size={16} strokeWidth={2.5} aria-hidden="true" />
                                  ) : null}
                                </span>
                              ),
                              onSelect: () => setCanvasEdgeEffectMode(option.value),
                            })),
                            render: (list) => (
                              <section
                                role="group"
                                aria-label="连线特效触发方式"
                                className="appearance-choices is-flyout"
                              >
                                <h3>连线特效</h3>
                                {list}
                              </section>
                            ),
                          },
                        },
                        {
                          key: 'settings',
                          label: '设置',
                          icon: <Settings size={15} aria-hidden="true" />,
                          title: '设置',
                          onSelect: () => {
                            setShowMobileMenu(false);
                            setShowSettings(true);
                          },
                        },
                        {
                          key: 'export-workflow',
                          label: '导出工作流 JSON',
                          icon: <FileText size={15} aria-hidden="true" />,
                          title: '节点、连线和运行元数据',
                          disabled: isExporting || !projectId,
                          onSelect: () => {
                            setShowMobileMenu(false);
                            void exportProject('workflow');
                          },
                        },
                        {
                          key: 'export-results',
                          label: '导出结果 ZIP',
                          icon: <Archive size={15} aria-hidden="true" />,
                          title: '工作流、清单和生成结果文件',
                          disabled: isExporting || !projectId,
                          onSelect: () => {
                            setShowMobileMenu(false);
                            void exportProject('results');
                          },
                        },
                        {
                          key: 'run-selected-node',
                          label: selectedRunControl.stopRequested
                            ? '停止中'
                            : selectedNodeBusy && selectedRunControl.stoppable
                              ? '停止'
                              : selectedNodeBusy
                                ? '运行中'
                                : '运行',
                          icon: selectedRunControl.stopRequested ? (
                            <LoaderCircle className="spin" size={15} aria-hidden="true" />
                          ) : selectedNodeBusy && selectedRunControl.stoppable ? (
                            <Square size={15} aria-hidden="true" />
                          ) : selectedNodeBusy ? (
                            <LoaderCircle className="spin" size={15} aria-hidden="true" />
                          ) : (
                            <Play size={15} aria-hidden="true" />
                          ),
                          title:
                            selectedNodeBusy && selectedRunControl.stoppable
                              ? '仅在请求尚未发送到上游时停止；已受理的视频会继续等待终态'
                              : selectedNode
                                ? '运行选中的节点'
                                : '先选择要运行的节点',
                          disabled:
                            !selectedNode ||
                            selectedRunControl.stopRequested ||
                            (!selectedRunControl.stoppable &&
                              (selectedNode.data.enabled === false || selectedNodeBusy)),
                          onSelect: () => {
                            setShowMobileMenu(false);
                            if (!selectedNode) return;
                            if (selectedNodeBusy && selectedRunControl.stoppable)
                              requestStopNode(selectedNode.id);
                            else
                              void runNode(
                                selectedNode,
                                'sameNode',
                                undefined,
                                undefined,
                                'keyboard-shortcut',
                              );
                          },
                        },
                      ]
                }
              />
              {isMobileWorkspace && (
                <UiButton
                  type="button"
                  className="icon-button"
                  aria-label="打开设置"
                  title="设置"
                  onClick={() => {
                    setShowMobileMenu(false);
                    setShowSettings(true);
                  }}
                >
                  <Settings size={16} />
                </UiButton>
              )}
              {isMobileWorkspace && (
                <>
                  <Dropdown
                    open={showExportMenu}
                    onOpenChange={setShowExportMenu}
                    trigger={['click']}
                    autoFocus
                    destroyOnHidden
                    styles={{ root: { minWidth: 236 } }}
                    menu={{
                      id: 'project-export-menu',
                      'aria-label': '导出选项',
                      items: [
                        {
                          key: 'workflow',
                          label: '导出工作流 JSON',
                          title: '节点、连线和运行元数据',
                          icon: <FileText size={15} aria-hidden="true" />,
                          disabled: isExporting,
                          onClick: () => void exportProject('workflow'),
                        },
                        {
                          key: 'results',
                          label: '导出结果 ZIP',
                          title: '工作流、清单和生成结果文件',
                          icon: <Archive size={15} aria-hidden="true" />,
                          disabled: isExporting,
                          onClick: () => void exportProject('results'),
                        },
                      ],
                    }}
                  >
                    <UiButton
                      type="button"
                      className="button button-secondary"
                      aria-haspopup="menu"
                      aria-expanded={showExportMenu}
                      aria-controls="project-export-menu"
                      aria-busy={isExporting}
                      disabled={isExporting || !projectId}
                      title={!projectId ? '项目加载后可导出' : '导出工作流或结果'}
                    >
                      {isExporting ? (
                        <LoaderCircle className="spin" size={15} />
                      ) : (
                        <Download size={15} />
                      )}
                      {isExporting ? '导出中' : '导出'}
                      <ChevronDown size={13} aria-hidden="true" />
                    </UiButton>
                  </Dropdown>
                  <UiButton
                    type="button"
                    className="button button-primary"
                    disabled={
                      !selectedNode ||
                      selectedRunControl.stopRequested ||
                      (!selectedRunControl.stoppable &&
                        (selectedNode.data.enabled === false || selectedNodeBusy))
                    }
                    onClick={() => {
                      setShowMobileMenu(false);
                      if (!selectedNode) return;
                      if (selectedNodeBusy && selectedRunControl.stoppable)
                        requestStopNode(selectedNode.id);
                      else
                        void runNode(
                          selectedNode,
                          'sameNode',
                          undefined,
                          undefined,
                          'keyboard-shortcut',
                        );
                    }}
                    title={
                      selectedNodeBusy && selectedRunControl.stoppable
                        ? '仅在请求尚未发送到上游时停止；已受理的视频会继续等待终态'
                        : selectedNode
                          ? '运行选中的节点'
                          : '先选择要运行的节点'
                    }
                  >
                    {selectedRunControl.stopRequested ? (
                      <LoaderCircle className="spin" size={15} />
                    ) : selectedNodeBusy && selectedRunControl.stoppable ? (
                      <Square size={15} />
                    ) : selectedNodeBusy ? (
                      <LoaderCircle className="spin" size={15} />
                    ) : (
                      <Play size={15} />
                    )}
                    {selectedRunControl.stopRequested
                      ? '停止中'
                      : selectedNodeBusy && selectedRunControl.stoppable
                        ? '停止'
                        : selectedNodeBusy
                          ? '运行中'
                          : '运行'}
                  </UiButton>
                </>
              )}
            </div>
          </MobileWorkspacePanel>
        </header>

        {hasOpenedAgentConnections && projectId ? (
          <Suspense fallback={null}>
            <AgentConnectionPanel
              projectId={projectId}
              open={showAgentConnections}
              onClose={() => setShowAgentConnections(false)}
            />
          </Suspense>
        ) : null}

        {hasOpenedProjectHub && (
          <Suspense fallback={null}>
            <ProjectHub
              open={showProjectHub}
              projects={projects}
              activeProjectId={projectId}
              isLoading={isProjectLoading}
              includeArchived={includeArchivedProjects}
              onClose={() => setShowProjectHub(false)}
              onSelectProject={(project) => {
                setShowProjectHub(false);
                void switchProject(project);
              }}
              onRenameProject={renameProject}
              onSetArchivedProject={setProjectArchived}
              onToggleArchived={toggleArchivedProjects}
              onCreateProject={() => {
                setShowProjectHub(false);
                setProjectCreateName('未命名项目');
                setProjectCreateError('');
                setShowProjectCreate(true);
              }}
            />
          </Suspense>
        )}

        {hasOpenedCommandPalette && (
          <Suspense fallback={null}>
            <CommandPalette
              open={showCommandPalette}
              commands={commandPaletteCommands}
              onClose={() => setShowCommandPalette(false)}
              restoreFocusRef={isMobileWorkspace ? mobileMenuTriggerRef : commandPaletteTriggerRef}
            />
          </Suspense>
        )}

        {promptDialog ? (
          <Suspense fallback={null}>
            <RequestPromptDialog
              state={promptDialog.state}
              reversePromptActions={
                projectId && authUser && promptDialog.assetId && promptDialog.version ? (
                  <Suspense fallback={null}>
                    <ReversePromptPanel
                      key={`${authUser.id}:${projectId}:${promptDialog.assetId}:${promptDialog.version}`}
                      userId={authUser.id}
                      target={{
                        projectId,
                        assetId: promptDialog.assetId,
                        version: promptDialog.version,
                      }}
                      models={reversePromptModels}
                    />
                  </Suspense>
                ) : undefined
              }
              triggerId={promptDialog.triggerId}
              onClose={() => {
                promptRequestRef.current += 1;
                setPromptDialog(undefined);
              }}
              onRetry={() => void openRequestPrompt(promptDialog.nodeId)}
              onSaveSummary={
                promptDialog.assetId &&
                promptDialog.version &&
                promptDialog.state.status === 'ready' &&
                promptDialog.state.recordId
                  ? async (summary) => {
                      const current = promptDialog;
                      if (current.state.status !== 'ready' || !current.state.recordId) return;
                      const record = await saveRequestPromptSummary(
                        current.assetId!,
                        current.version!,
                        current.state.recordId,
                        summary,
                        API_BASE_URL,
                      );
                      setPromptDialog((dialog) =>
                        dialog === current
                          ? { ...current, state: { ...current.state, status: 'ready', record } }
                          : dialog,
                      );
                    }
                  : undefined
              }
            />
          </Suspense>
        ) : null}

        <ProjectCreateDialog
          open={showProjectCreate}
          name={projectCreateName}
          error={projectCreateError}
          busy={isProjectLoading}
          onNameChange={(value) => {
            setProjectCreateName(value);
            setProjectCreateError('');
          }}
          onClose={() => setShowProjectCreate(false)}
          onSubmit={() => void createProject()}
        />

        <div
          className="workspace"
          style={
            assistantSidebarWidth > 0 ? { paddingRight: `${assistantSidebarWidth}px` } : undefined
          }
        >
          <MobileWorkspacePanel
            mobile={isMobileWorkspace}
            open={showMobileResources}
            title="全部资源"
            id="mobile-workspace-resources"
            kind="resources"
            restoreFocusRef={mobileResourcesTriggerRef}
            onClose={() => setShowMobileResources(false)}
          >
            <ResourcePanel
              assets={pageAssets}
              pagination={pagination}
              collapsed={isMobileWorkspace ? false : isResourceCollapsed}
              isRenameDialogOpen={renamingAsset !== null}
              showArchived={showArchived}
              activeFilter={activeFilter}
              canvasShowEdges={canvasShowEdges}
              canvasEdgeEffectMode={canvasEdgeEffectMode}
              query={query}
              projectOnly={projectOnlyAssets}
              uploadProgress={uploadProgress}
              onToggleArchived={handleToggleArchived}
              onToggleProjectOnly={handleToggleProjectOnly}
              onFilterChange={setActiveFilter}
              onShowEdgesChange={setCanvasShowEdges}
              onEdgeEffectModeChange={setCanvasEdgeEffectMode}
              onOpenSearch={handleOpenResourceSearch}
              onQueryChange={setQuery}
              onFilesSelected={handleResourceFilesSelected}
              onAssetDragStart={handleAssetDragStart}
              onAddAsset={handleAddAsset}
              onRenameAsset={handleRenameAsset}
              onArchiveAsset={handleArchiveAsset}
              onDeleteAsset={handleDeleteAsset}
              onDeleteAssets={handleDeleteAssets}
              onOpenAssetLibrary={openAssetLibrary}
              onDrop={handleResourceDrop}
              onToggleCollapsed={handleToggleResourceCollapsed}
              uploadInputRef={uploadInputRef}
            />
          </MobileWorkspacePanel>
          {showSkillWorkbench && (
            <Suspense fallback={null}>
              <SkillWorkbench
                key={authUser?.id ?? 'anonymous'}
                projectId={projectId ?? undefined}
                models={reversePromptModels}
                open
                onOpenChange={setShowSkillWorkbench}
                onUseTextSkill={handleUseTextSkill}
                onChanged={() => {
                  void queryClient.invalidateQueries({ queryKey: ['prompt-skills', authUser?.id] });
                }}
              />
            </Suspense>
          )}
          <WorkflowCanvas
            canvasLoading={Boolean(isProjectLoading || (authUser && projectId && !isCanvasReady))}
            projectId={projectId ?? undefined}
            {...(viewportMemoryKey ? { viewportMemoryKey } : {})}
            promptSkills={skillLibraryQuery.data ?? []}
            skillLibraryLoading={skillLibraryQuery.isPending}
            skillLibraryError={
              skillLibraryQuery.error
                ? `Skill 目录读取失败：${skillLibraryQuery.error.message}`
                : undefined
            }
            onOpenSkillWorkbench={handleOpenSkillWorkbench}
            nodes={nodes}
            revealNodesRequest={revealNodesRequest}
            focusOfferRequest={focusOfferRequest}
            onCompletedNodeOffscreen={offerFocusToCompletedNode}
            autoExpandNodeRequest={autoExpandNodeRequest}
            edges={edges}
            selectedNode={selectedNode}
            assets={assets}
            models={reversePromptModels}
            busyNodeIds={busyNodeIds}
            nodeRunControlStore={nodeRunControlStore}
            runRecords={runRecords}
            onNodesChange={handleNodesChange}
            onEdgesChange={handleEdgesChange}
            onConnect={commitConnection}
            onNodeDragStart={handleNodeDragStart}
            onCanvasDrop={handleCanvasDrop}
            pendingUploads={pendingCanvasUploads}
            onNodeSelect={(node) => selectCanvasNode(node.id)}
            onClearNodeSelection={() => selectCanvasNode(null)}
            onResizeNode={handleResizeNode}
            onResizeStart={handleResizeStart}
            onNodeLabelChange={updateSelectedLabel}
            onNodeEnabledChange={updateNodeEnabled}
            onRetryNode={retryNodeFromCanvas}
            onRecoverNode={recoverNodeRun}
            onForceFailNode={requestForceFailNode}
            onPromptDocumentChange={updateSelectedPromptDocument}
            onVideoPromptAffixChange={updateVideoPromptAffix}
            onApplyAutoMatchReferences={handleApplyAutoMatchReferences}
            onResolveCanvasAssetVersions={handleResolveCanvasAssetVersions}
            onConnectedResourceRename={renameConnectedResource}
            onAddNodeReference={handleAddNodeReference}
            onResourceReorder={handleResourceReorder}
            onResourceRemove={handleResourceRemove}
            onResourceAttach={handleResourceAttach}
            onClearVideoFrame={handleClearVideoFrame}
            onSwapVideoFrames={handleSwapVideoFrames}
            onSearchProjectResources={handleSearchProjectResources}
            onPromptSkillChange={updateSelectedPromptSkill}
            onUploadResource={uploadProjectAsset}
            onParametersChange={updateSelectedParameters}
            onGenerationCountChange={updateSelectedGenerationCount}
            onBatchExpandedChange={updateBatchExpanded}
            onCompletionActionChange={updateSelectedCompletionAction}
            onVideoModeChange={updateSelectedVideoMode}
            onVideoReferenceSyntaxChange={updateSelectedReferenceSyntax}
            onCompletionTargetNodeIdChange={updateSelectedCompletionTarget}
            onModelChange={updateSelectedModel}
            onInferenceStrengthChange={updateSelectedInferenceStrength}
            onRunNode={handleRunNode}
            onRunNodeWithTrigger={handleRunNode}
            onStopNode={requestStopNode}
            onDuplicateNode={duplicateCanvasNode}
            onDeleteNode={(nodeId) => deleteCanvasSelection([nodeId])}
            onDeleteSelection={() => deleteCanvasSelection()}
            nodeContentHandlers={nodeContentHandlers}
            onAddGenerateNode={handleAddGenerateNode}
            onEditImage={handleCreateImageEditNode}
            onSplitImage={handleSplitImage}
            onCaptureFrame={handleCaptureFrame}
            onExtractAudio={handleExtractAudio}
            onTrimAudio={handleTrimAudio}
            onMidjourneyAction={handleMidjourneyAction}
            onRecreateVideo={handleCreateVideoRecreationNode}
            onVideoRecreationChange={updateVideoRecreation}
            onAddConnectedGenerateNode={handleAddConnectedGenerateNode}
            onAddSelectionGenerateNode={handleAddSelectionGenerateNode}
            onOpenRequestPrompt={(nodeId) => void openRequestPrompt(nodeId)}
            onCanvasCenterChange={updateCanvasCenterPosition}
            onRequestUpload={() => uploadInputRef.current?.click()}
            onClearCanvas={clearCanvas}
            onClearEmptyNodes={clearEmptyNodes}
            clearCounts={clearCounts}
            groups={groups}
            selectedGroupId={selectedGroupId}
            dropTargetGroupId={dropTargetGroupId}
            onSelectGroup={selectCanvasGroup}
            onCreateGroup={createGroupFromSelection}
            onRenameGroup={renameGroup}
            onDissolveGroup={dissolveGroup}
            onDeleteGroup={deleteGroup}
            onTranslateGroup={translateGroupBy}
            onResizeGroup={resizeGroupTo}
            onGroupInteractionStart={startGroupInteraction}
            onGroupInteractionEnd={endGroupInteraction}
            onArrangeNodes={arrangeCanvas}
            onArrangeSelection={arrangeSelectedCanvas}
            canArrangeNodes={isCanvasReady && !isProjectLoading && nodes.length >= 2}
            onNodeDrag={handleNodeDrag}
            onNodeDragStop={handleNodeDragStop}
            onUndoCanvas={undoCanvas}
            onRedoCanvas={redoCanvas}
            onOpenSearch={() => {
              openCommandPalette();
            }}
            canvasTheme={canvasTheme}
            onThemeChange={setCanvasTheme}
            onBackgroundChange={setCanvasBackground}
            edgePathStyle={canvasEdgePathStyle}
            onEdgePathStyleChange={setCanvasEdgePathStyle}
            edgeEffect={canvasEdgeEffect}
            onEdgeEffectChange={setCanvasEdgeEffect}
            edgeEffectMode={canvasEdgeEffectMode}
            showEdges={canvasShowEdges}
            canClearCanvas={nodes.length > 0 || edges.length > 0}
            canUndo={historyRef.current.past.length > 0}
            canRedo={historyRef.current.future.length > 0}
            onOpenProjectHub={openProjectHub}
            background={canvasBackground}
          />
        </div>
        {authUser && projectId && import.meta.env.VITE_CANVAS_ASSISTANT_ENABLED !== 'false' ? (
          <CanvasAssistantPanel
            key={`${authUser.id}::${projectId}`}
            accountId={authUser.id}
            projectId={projectId}
            isMobile={isMobileWorkspace}
            canvasRevision={canvasRevision}
            nodes={assistantNodes}
            selectedNodeIds={assistantSelection}
            assets={assistantAssets}
            skills={skillLibraryQuery.data ?? EMPTY_ASSISTANT_ITEMS}
            onRequestSkills={requestAssistantSkills}
            onLibraryChange={updateAssistantSkills}
            models={platformModelsQuery.data ?? EMPTY_ASSISTANT_ITEMS}
            dropActive={assistantDropActive}
            droppedNode={pendingAssistantDrop}
            ballRef={assistantBallRef}
            onRefreshModels={refreshAssistantModels}
            onLocateNode={focusNodeInViewport}
            onCanvasChanged={synchronizeRemoteCanvas}
            onSidebarWidthChange={setAssistantSidebarWidth}
          />
        ) : null}
        {showAssetLibrary && (
          <AssetLibraryModal
            open={showAssetLibrary}
            projectId={initialProject.id}
            userId={authUser?.id ?? null}
            canvasReferencedAssetIds={canvasReferencedAssetIds}
            refreshToken={assetLibraryRefreshToken}
            fallbackAssets={assets}
            onClose={() => setShowAssetLibrary(false)}
            onRestoreToCanvas={handleAddAsset}
            onDeleteAsset={handleDeleteAsset}
          />
        )}
        {showSettings && authUser && (
          <Suspense fallback={null}>
            <SettingsPanel
              projectId={projectId}
              projectName={projectName}
              onClose={() => {
                setShowSettings(false);
                void defaultsQuery.refetch();
              }}
              onNotice={setNotice}
              isAdmin={authUser?.role === 'admin' || getCustomApiVisibleForUsers()}
            />
          </Suspense>
        )}
        <CanvasOnboardingTour
          open={onboardingTourOpen}
          onClose={() => setOnboardingTourOpen(false)}
          onDemoSpaceFocus={() => {
            const target = selectedNode ?? nodesRef.current[0];
            if (!target) return false;
            focusNodeInViewport(target.id);
            return true;
          }}
        />
      </main>
    </ImageComparisonCatalogContext.Provider>
  );
}

/** 兼容性导出；页面路由由轻量 AppRoutes 模块统一处理。 */
export function CanvasApplication(props: Parameters<typeof WorkspaceApp>[0]) {
  return <WorkspaceApp {...props} />;
}

function extractClientPoint(event: unknown): { clientX: number; clientY: number } | null {
  if (!event || typeof event !== 'object') return null;
  const candidate = event as {
    clientX?: unknown;
    clientY?: unknown;
    changedTouches?: ArrayLike<{ clientX: number; clientY: number }>;
  };
  if (typeof candidate.clientX === 'number' && typeof candidate.clientY === 'number') {
    return { clientX: candidate.clientX, clientY: candidate.clientY };
  }
  const touch = candidate.changedTouches?.[0];
  if (touch && typeof touch.clientX === 'number' && typeof touch.clientY === 'number') {
    return { clientX: touch.clientX, clientY: touch.clientY };
  }
  return null;
}

function getAssistantDropZoneRects() {
  if (typeof document === 'undefined') return [];
  return [...document.querySelectorAll('[data-assistant-drop-zone="true"]')].map((el) => {
    const rect = el.getBoundingClientRect();
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
  });
}
