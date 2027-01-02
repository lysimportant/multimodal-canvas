import type { ProjectResourceSearch } from '../project-resource-search';
import type { ResourceMentionSelection } from '../ResourceMentionEditor';
import {
  ChevronDown,
  Expand,
  EyeOff,
  GitFork,
  ImageOff,
  Languages,
  Link2,
  LoaderCircle,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  ThumbsUp,
  X,
} from 'lucide-react';
import { Checkbox, Popover, Select, Slider, Tooltip, Typography, type SelectProps } from 'antd';
import {
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';

import type {
  Asset,
  ImageOutputParameters,
  PortRole,
  PromptDocument,
  PromptSkill,
  VideoCompletionAction,
  VideoFrameRole,
  VideoMode,
  VideoRecreationConfig,
  VideoReferenceSyntax,
} from '@multimodal-canvas/domain';
import {
  DEFAULT_GENERATION_COUNT,
  displayVideoMode,
  extractMidjourneyPromptParameters,
  ImageOutputParameterError,
  isGeminiChatImageModel,
  isMidjourneyModel,
  isVideoUpscaleModel,
  normalizeImageOutputParameters,
  parseVideoReferenceCapability,
  resolveImageOutputParameters,
  isValidGenerationCount,
  resolveVideoCompletionAction,
  midjourneyModelAction,
  readMidjourneyOperation,
  videoModeDescriptions,
  videoModeLabels,
  videoModes,
  videoPromptTokenFamilyForModel,
  withVideoPromptAffixes,
} from '@multimodal-canvas/domain';
import { renderPromptDocument } from '@multimodal-canvas/domain';
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  Input,
} from '@multimodal-canvas/ui';
import type { AssetFlowNode } from '../canvas-utils';
import { resolveNodeButtonPrice } from '../pages/drama-video-pricing';
import { formatCanvasPrice } from './canvas-price-display';
import { TextPromptEditor } from '../TextPromptEditor';
import {
  MidjourneyAdjuster,
  MidjourneyPersonalizationNotice,
  midjourneyPersonalizationNotice,
  midjourneySummary,
} from './MidjourneyAdjuster';
import { VideoPromptPreview } from './VideoPromptPreview';
import { VideoPromptAffixes } from './VideoPromptAffixes';
import { VideoRecreationPanel } from './VideoRecreationPanel';
import { VideoRecreationSourcePicker } from './VideoRecreationSourcePicker';
import { recreationGenerationIssue } from './video-recreation-node';
import { AssetPreview } from './AssetPreview';
import { collectVideoPromptReferences } from './video-prompt-reference-labels';
import { autoMatchVideoPromptReferences } from './video-prompt-auto-match';
import { hasVideoUpscaleInput, type ConnectedPromptAsset } from './connected-prompt-assets';
import { resultAssetContentUrl } from './node-echo-text';
import { canForkNewNode, canRunSameNode, nodeHasPrompt } from './fork-generate-node';
import { type NodeRunControlStore, useNodeRunControl } from './node-run-control';
import {
  imageEditSourcePreviewAsset,
  type ImageEditSourcePreview,
} from './image-edit-source-preview';
import { useWorkspacePreferences } from '../state/workspace-preferences';
import { isImeKeyboardEvent } from '../ime';
import './node-quick-editor.css';
import './node-quick-editor-layout.css';
import {
  mediaLabels,
  type ModelEntry,
  type ModelMetrics1h,
  type ModelPricingSummary,
  type ModelSelection,
} from './contracts';
import {
  RECOMMENDED_CATEGORY_LABEL,
  classifyVideoModelCategory,
  formatModelLatency,
  formatModelSuccessRate,
  modelSuccessRateTone,
  resolveModelCategories,
  sortCategoryLabels,
} from './model-categories';

/**
 * 模型目录声明的推理强度标识。
 *
 * 不同模型可能使用 `low`、`xhigh`、`max` 或其他供应商自定义值，
 * 因此这里不能再收窄成固定的联合类型。
 */
export type InferenceStrength = string;

/**
 * 生成节点可配置的媒体参数。
 * 未识别的字段会原样保留，便于不同模型在父层扩展自己的参数。
 */
export type NodeMediaParameters = Record<string, unknown> & {
  /** 原生 K 档、明确的像素尺寸或 auto；Provider 按各自协议发送。 */
  size?: string;
  /** 供应商原生质量；历史 K 档仅兼容读取，显式编辑后并入 size。 */
  quality?: string;
  /** 图片仅兼容旧 K 档或像素别名；视频继续使用各自合同中的清晰度标识。 */
  resolution?: string;
  aspectRatio?: string;
  duration?: number;
  /** 保留历史视频宽度，单位像素；界面不再编辑，新建不初始化。 */
  width?: number;
  /** 保留历史视频高度，单位像素；界面不再编辑，新建不初始化。 */
  height?: number;
  /** 上游音色 ID，空值时省略，不由 Canvas 收窄音色集合。 */
  voice?: string;
  /** TTS 输出格式；新建或切换模型时可初始化为支持列表中的第一项，清空后省略。 */
  response_format?: string;
  /** TTS 语速倍率，有限数值；未设置时省略，上游判断适用范围。 */
  speed?: number;
};

/** 节点提示词、模型与媒体参数编辑器的受控输入和操作回调。 */
export type NodeQuickEditorProps = {
  node: AssetFlowNode;
  /** 优化任务所属项目；未加载项目时只允许选择技能，不发起请求。 */
  projectId?: string;
  /** 当前用户共用目录；包含内置及自定义技能。 */
  promptSkills?: readonly PromptSkill[];
  /** 打开技能管理工作台。 */
  onOpenSkillWorkbench?: () => void;
  /** 目录加载状态错误时阻止提交，避免使用旧的自定义定义。 */
  skillLibraryError?: string;
  /** 目录读取中保留已保存的选择，不能将尚未返回的技能视为已删除。 */
  skillLibraryLoading?: boolean;
  /** 保存节点选择的技能，清空表示不使用。 */
  onPromptSkillChange?: (skillId: string | undefined) => void;
  models: ModelEntry[];
  busy: boolean;
  /** 节点级停止状态；创建请求尚未返回 Run 时也可立即记录停止意图。 */
  runControlStore?: NodeRunControlStore;
  /** 旧纯文本提示词回调；有结构化回调时可省略。 */
  onPromptChange?: (value: string) => void;
  /** 保存节点的结构化提示词文档。 */
  onPromptDocumentChange?: (document: PromptDocument, selection?: ResourceMentionSelection) => void;
  onVideoPromptAffixChange?: (side: 'prefix' | 'suffix', value: string) => void;
  /** 自动匹配命中画布其他节点时，原子关联来源节点连线并保存更新后的文档。 */
  onApplyAutoMatchReferences?: (document: PromptDocument, sourceNodeIds: readonly string[]) => void;
  /** 自动匹配遇到页外缺版本的画布来源节点时，按需读取并补齐其最新版本。 */
  onResolveCanvasAssetVersions?: (sourceNodeIds: readonly string[]) => Promise<readonly Asset[]>;
  /** 提示词资源条点击上传后，把本地文件收成项目资源。 */
  onUploadResource?: (file: File) => Promise<Asset>;
  /** 将上传素材加入节点资料条；保留提示词正文，不触发生成。 */
  onResourceAttach?: (asset: Asset, frameRole?: VideoFrameRole) => void;
  /** 清除视频节点指定首帧/尾帧槽位。 */
  onClearVideoFrame?: (role: VideoFrameRole) => void;
  /** 互换视频节点的首帧与尾帧。 */
  onSwapVideoFrames?: () => void;
  /** 修改复刻工作流配置；资源引用与生成提示词由父层原子更新。 */
  onVideoRecreationChange?: (config: VideoRecreationConfig) => void | Promise<void>;
  /** 复刻节点的专用 Dialog 由画布点击状态控制。 */
  recreationDialogOpen?: boolean;
  /** 关闭复刻 Dialog，不改变节点选择和草稿内容。 */
  onRecreationDialogClose?: () => void;
  /** 当前节点连续添加画布参考资源的开关；不触发生成。 */
  referencePickActive?: boolean;
  onReferencePickToggle?: () => void;
  /** 按当前项目在服务端分页搜索；未提供时兼容使用传入的完整目录。 */
  onSearchProjectResources?: ProjectResourceSearch;
  /** 保存资源条的完整版本化顺序，不移动正文引用。 */
  onResourceReorder?: (resources: readonly { assetId: string; assetVersion?: number }[]) => void;
  /** 一次移除资源连线及引用，文档保留全部可见文字。 */
  onResourceRemove?: (
    resource: { assetId: string; assetVersion?: number },
    document: PromptDocument,
  ) => void;
  /** 当前项目可访问资源，用于提示词中的 `@` 搜索。 */
  assets?: readonly Asset[];
  /** 当前画布上其他可用节点的资源，在 `@` 搜索框中仅次于当前节点资源优先展示。 */
  canvasAssets?: readonly ConnectedPromptAsset[];
  onModelChange: (value: ModelSelection) => void;
  onInferenceStrengthChange: (value: InferenceStrength) => void;
  onRun: () => void;
  /** 停止当前节点关联且尚未发送到 Provider 的本次操作。 */
  onStop?: () => void | Promise<void>;
  /** 有回显时把修改结果写到新建子节点并立刻运行。 */
  onRunNewNode?: () => void;
  /** 当前节点是否有可供转换/生成的连线输入。 */
  hasConnectedInput?: boolean;
  /**
   * 来源为文字且连接 prompt/content 的输入，用于 H3 必填正文校验。
   * content 文字角色保留旧无 videoMode 画布的语义，不将视频或音频参考当作提示词。
   */
  hasConnectedTextPromptInput?: boolean;
  /** 显式连接到当前节点的输入文件，供完整编辑器展示。 */
  connectedAssets?: readonly ConnectedPromptAsset[];
  /** 保存当前节点的连线资源别名，不重命名源资源。 */
  onConnectedResourceRename?: (assetId: string, name: string, assetVersion?: number) => void;
  /** 更新节点的媒体参数；未提供时参数控件仍可显示但不会修改父状态。 */
  onParametersChange?: (value: NodeMediaParameters) => void;
  /** 保存本次操作的生成份数，必须为正安全整数；不作为 Provider 参数发送。 */
  onGenerationCountChange?: (value: number) => void;
  /** 更新视频完成后的末帧动作。 */
  onCompletionActionChange?: (value: VideoCompletionAction) => void;
  /** 指定填充目标图片节点。 */
  onCompletionTargetNodeIdChange?: (value: string | undefined) => void;
  /** 可被末帧填充的空图片节点。 */
  emptyImageNodes?: readonly { id: string; label: string }[];
  /** 当前连到该节点的输入角色，用于旧视频节点回显推断出的模式。 */
  connectedInputRoles?: readonly PortRole[];
  /** 更新视频生成模式；切换后由父层裁掉不兼容连线。 */
  onVideoModeChange?: (value: VideoMode) => void;
  /**
   * 更新当前节点的“转换语法器”覆盖值：缺省按模型自动匹配，
   * 用户手动切换后仅对当前节点生效，并随画布保存。
   */
  onVideoReferenceSyntaxChange?: (value: VideoReferenceSyntax | undefined) => void;
  /**
   * 图片编辑节点的只读来源图。存在时编辑器显示专用文案与原图缩略图，
   * 且不允许在此修改来源节点内容。
   */
  imageEditSource?: ImageEditSourcePreview;
  /**
   * 点击来源图名称时定位到来源节点。
   * @param sourceNodeId 来源画布节点 ID。
   */
  onFocusImageEditSource?: (sourceNodeId: string) => void;
  /** 指定节点自动以完整（最大化）编辑器打开的一次性请求。 */
  autoExpandRequest?: { nodeId: string; token: number } | null;
};

/** 图片编辑节点上只读展示的来源图身份。 */
export type { ImageEditSourcePreview } from './image-edit-source-preview';

/** 模型声明的选项及其可见说明，保留供应商给出的值和顺序。 */
type MediaOption = {
  value: string;
  label: string;
  description?: string;
  previewAspectRatio?: string;
  disabled?: boolean;
};

/** 可按模型来源分组的媒体选项。 */
export type QuickOption = MediaOption & {
  groupLabel?: string;
  categoryLabels?: string[];
  modelDescription?: string;
  metrics1h?: ModelMetrics1h;
  searchText?: string;
  filterGroup?: string;
  trailingLabel?: string;
  recommended?: boolean;
  maintenance?: boolean;
  pricingSummary?: ModelPricingSummary;
};

/** 图片档位在所有模型间保持一致；实际尺寸由上游决定。 */
const imageResolutionTiers: MediaOption[] = [
  { value: '1K', label: '1K' },
  { value: '2K', label: '2K' },
  { value: '4K', label: '4K' },
];

/** 图片尺寸兼容字段；显式编辑后只保留官方 size。 */
const imageSizeParameterAliases = ['size', 'image_size', 'imageSize', 'resolution'] as const;

/** 供应商质量兼容字段；新编辑会把真实质量收敛到 quality。 */
const imageQualityParameterAliases = ['quality', 'image_quality', 'imageQuality'] as const;

const commonVideoResolutions = ['360p', '480p', '720p', '768p', '1080p', '2k', '4k'];
const hiddenVideoResolutionPattern = /^(1440|2160)p$/i;

const aspectRatioOptions: MediaOption[] = [
  { value: '1:1', label: '1:1', description: '方形', previewAspectRatio: '1 / 1' },
  { value: '16:9', label: '16:9', description: '横屏', previewAspectRatio: '16 / 9' },
  { value: '9:16', label: '9:16', description: '竖屏', previewAspectRatio: '9 / 16' },
  { value: '4:3', label: '4:3', description: '标准横向', previewAspectRatio: '4 / 3' },
  { value: '3:4', label: '3:4', description: '标准竖向', previewAspectRatio: '3 / 4' },
  { value: '3:2', label: '3:2', description: '摄影横向', previewAspectRatio: '3 / 2' },
  { value: '2:3', label: '2:3', description: '摄影竖向', previewAspectRatio: '2 / 3' },
  { value: '21:9', label: '21:9', description: '超宽屏', previewAspectRatio: '21 / 9' },
];

const midjourneyRatios: MediaOption[] = [
  ...['1:1', '2:3', '3:2', '9:16', '16:9', '3:4', '4:3', '21:9'].map((value) =>
    aspectRatioOptions.find((option) => option.value === value)!,
  ),
  { value: 'auto', label: 'Auto' },
];

const aspectRatioDescriptions: Record<string, string> = Object.fromEntries(
  aspectRatioOptions.map((option) => [option.value, option.description ?? '']),
);

/** Wan3 与 Seedance 2.x 用 -1 表示由模型根据输入自动决定时长。 */
const automaticVideoDurationOption: MediaOption = {
  value: '-1',
  label: '自动',
  description: '由模型根据输入决定',
};

/** 固定时长滑块的秒数范围；不扩大模型合同，旧值只在用户拖动时改变。 */
const VIDEO_DURATION_RANGE = { min: 5, max: 45, default: 10 } as const;

const promptSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter() : undefined;

/** 组合表情算一个字，长文本不需要分配与字数等长的数组。 */
function promptCharacterCount(text: string): number {
  let count = 0;
  for (const _ of promptSegmenter?.segment(text) ?? text) count++;
  return count;
}

/** 自动比例按模型根据提示词和输入素材决定；强制沿用素材的模式另显示原素材标签。 */
const adaptiveVideoAspectRatioOption: MediaOption = {
  value: 'adaptive',
  label: '自动比例',
  description: '由模型根据提示词和素材决定',
};

/** Provider 已支持的 TTS 格式，空选项仅用于移除显式配置。 */
const AUDIO_FORMAT_OPTIONS: MediaOption[] = [
  { value: '', label: '未设置' },
  ...['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'].map((value) => ({
    value,
    label: value.toUpperCase(),
  })),
];

/** 与 Provider 契约一致的连续语速范围，不将用户值静默截断或量化。 */

/** GPT-5.6 文本模型支持的推理强度，目录缺失时作为兼容回退。 */
const GPT_56_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

/** Text 节点的手工请求预设；是否接受由上游决定，不作为模型能力或默认值。 */
const TEXT_REASONING_PRESETS = ['low', 'high', 'xhigh', 'max'] as const;

/** 上一版兼容回退使用的档位，展示时迁移到当前的 low 到 Ultra。 */
const LEGACY_GPT_56_REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** 推理强度的用户界面标签，值仍按供应商契约原样提交。 */
const INFERENCE_STRENGTH_LABELS: Record<string, string> = {
  low: '轻度',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
  ultra: 'Ultra',
};

/** GPT-5.6 系列模型可带供应商自定义后缀，仍使用相同的推理强度菜单。 */
const GPT_56_TEXT_MODEL_ALIAS_PATTERN = /^gpt-5\.6(?:$|[-_.])/;

/** 渲染选中生成节点的紧凑编辑器。 */
export function NodeQuickEditor({
  node,
  projectId,
  models,
  busy,
  runControlStore,
  onPromptChange,
  onPromptDocumentChange,
  onVideoPromptAffixChange,
  onApplyAutoMatchReferences,
  onResolveCanvasAssetVersions,
  onUploadResource,
  onResourceAttach,
  onClearVideoFrame,
  onSwapVideoFrames,
  onVideoRecreationChange,
  recreationDialogOpen = false,
  onRecreationDialogClose,
  referencePickActive,
  onReferencePickToggle,
  onSearchProjectResources,
  onResourceReorder,
  onResourceRemove,
  assets = [],
  canvasAssets = [],
  onModelChange,
  onInferenceStrengthChange,
  onRun,
  onStop,
  onRunNewNode,
  hasConnectedInput = false,
  hasConnectedTextPromptInput = false,
  connectedAssets = [],
  onConnectedResourceRename,
  onParametersChange,
  onCompletionActionChange,
  onCompletionTargetNodeIdChange,
  emptyImageNodes = [],
  connectedInputRoles = [],
  onVideoModeChange,
  onVideoReferenceSyntaxChange,
  imageEditSource,
  onFocusImageEditSource,
  autoExpandRequest,
}: NodeQuickEditorProps) {
  const runControl = useNodeRunControl(runControlStore, node.id);
  const canStop = busy && runControl.stoppable && Boolean(onStop);
  const showImageEditSourceCard = useWorkspacePreferences((state) => state.showImageEditSourceCard);
  const priceUnit = useWorkspacePreferences((state) => state.canvasPriceUnit);
  const setShowImageEditSourceCard = useWorkspacePreferences(
    (state) => state.setShowImageEditSourceCard,
  );
  /** 参数页只改变展示状态，不修改节点或默认参数。 */
  const [mediaSettingsOpen, setMediaSettingsOpen] = useState(false);
  /** 同一节点在快速面板和 Dialog 之间共用父层保存的文档。 */
  const [expandedEditorOpen, setExpandedEditorOpen] = useState(() =>
    Boolean(
      autoExpandRequest &&
      autoExpandRequest.nodeId === node.id &&
      !node.data.videoRecreation &&
      !node.data.videoRecreationDraft,
    ),
  );
  const lastAutoExpandTokenRef = useRef<number | undefined>(
    autoExpandRequest && autoExpandRequest.nodeId === node.id ? autoExpandRequest.token : undefined,
  );
  useEffect(() => {
    if (
      !autoExpandRequest ||
      autoExpandRequest.nodeId !== node.id ||
      lastAutoExpandTokenRef.current === autoExpandRequest.token ||
      node.data.videoRecreation ||
      node.data.videoRecreationDraft
    ) {
      return;
    }
    lastAutoExpandTokenRef.current = autoExpandRequest.token;
    setExpandedEditorOpen(true);
  }, [autoExpandRequest, node.id, node.data.videoRecreation, node.data.videoRecreationDraft]);
  const [promptDraft, setPromptDraft] = useState<{ nodeId: string; document: PromptDocument }>();
  const [autoMatchNotice, setAutoMatchNotice] = useState<{
    nodeId: string;
    text: string;
    document?: PromptDocument;
  }>();
  const autoMatchingRef = useRef<{
    document: PromptDocument;
    savedPrompt?: string;
    savedDocument?: PromptDocument;
  } | null>(null);
  useLayoutEffect(
    () => () => {
      autoMatchingRef.current = null;
    },
    [node.id],
  );
  useLayoutEffect(() => {
    const request = autoMatchingRef.current;
    if (
      request &&
      (request.savedPrompt !== node.data.prompt ||
        (request.savedDocument !== node.data.promptDocument &&
          JSON.stringify(request.savedDocument) !== JSON.stringify(node.data.promptDocument)))
    ) {
      autoMatchingRef.current = null;
    }
  }, [node.data.prompt, node.data.promptDocument]);
  const invalidateAutoMatchForDraft = useCallback((document: PromptDocument) => {
    const request = autoMatchingRef.current;
    if (
      request &&
      request.document !== document &&
      JSON.stringify(request.document) !== JSON.stringify(document)
    ) {
      autoMatchingRef.current = null;
    }
  }, []);
  const commitPromptDocument = useCallback(
    (document: PromptDocument, selection?: ResourceMentionSelection) => {
      invalidateAutoMatchForDraft(document);
      if (selection) onPromptDocumentChange?.(document, selection);
      else onPromptDocumentChange?.(document);
    },
    [invalidateAutoMatchForDraft, onPromptDocumentChange],
  );
  const observePromptDraft = useCallback(
    (document: PromptDocument) => {
      invalidateAutoMatchForDraft(document);
      setPromptDraft({ nodeId: node.id, document });
      setAutoMatchNotice((current) => {
        if (!current || current.nodeId !== node.id) return current;
        if (current.document && JSON.stringify(current.document) === JSON.stringify(document)) {
          return current;
        }
        return undefined;
      });
    },
    [invalidateAutoMatchForDraft, node.id],
  );
  const handleAutoMatchReferences = useCallback(async () => {
    if (
      autoMatchingRef.current ||
      node.data.mediaType !== 'video' ||
      busy ||
      node.data.enabled === false ||
      !onPromptDocumentChange
    )
      return;
    const currentDocument: PromptDocument =
      promptDraft?.nodeId === node.id
        ? promptDraft.document
        : (node.data.promptDocument ?? {
            version: 1 as const,
            blocks: [{ type: 'text' as const, text: node.data.prompt ?? '' }],
          });
    const request = {
      document: currentDocument,
      savedPrompt: node.data.prompt,
      savedDocument: node.data.promptDocument,
    };
    autoMatchingRef.current = request;
    try {
      let effectiveAssets = assets;
      let effectiveCanvasAssets = canvasAssets;
      let result = autoMatchVideoPromptReferences({
        document: currentDocument,
        assets: effectiveAssets,
        connectedAssets,
        canvasAssets: effectiveCanvasAssets,
        resourceRefs: node.data.resourceRefs,
      });
      if (result.unavailableCanvasSourceNodeIds.length > 0 && onResolveCanvasAssetVersions) {
        const refreshed = await onResolveCanvasAssetVersions(result.unavailableCanvasSourceNodeIds);
        if (autoMatchingRef.current !== request) return;
        const byId = new Map(refreshed.map((asset) => [asset.id, asset]));
        let hydratedAny = false;
        const nextCanvasAssets = effectiveCanvasAssets.map((item) => {
          if (item.assetVersion !== undefined) return item;
          const version = byId.get(item.id)?.latestVersion;
          if (version === undefined) return item;
          hydratedAny = true;
          return {
            ...item,
            assetVersion: version,
            contentUrl: resultAssetContentUrl(item.id, version),
          };
        });
        if (hydratedAny) {
          effectiveAssets = refreshed;
          effectiveCanvasAssets = nextCanvasAssets;
          result = autoMatchVideoPromptReferences({
            document: currentDocument,
            assets: effectiveAssets,
            connectedAssets,
            canvasAssets: effectiveCanvasAssets,
            resourceRefs: node.data.resourceRefs,
          });
        }
      }
      const skipNotes: string[] = [];
      if (result.skippedAmbiguousNames.length > 0) {
        skipNotes.push(`重名已跳过：${result.skippedAmbiguousNames.join('、')}`);
      }
      if (result.skippedUnavailableNames.length > 0) {
        skipNotes.push(`不可用已跳过：${result.skippedUnavailableNames.join('、')}`);
      }
      const skipSuffix = skipNotes.length > 0 ? `（${skipNotes.join('；')}）` : '';
      if (result.insertedCount > 0) {
        setPromptDraft({ nodeId: node.id, document: result.document });
        if (result.matchedCanvasSourceNodeIds.length > 0 && onApplyAutoMatchReferences) {
          onApplyAutoMatchReferences(result.document, result.matchedCanvasSourceNodeIds);
        } else {
          onPromptDocumentChange(result.document);
        }
        const linkedNote =
          result.matchedCanvasSourceNodeIds.length > 0
            ? `（并关联 ${result.matchedCanvasSourceNodeIds.length} 个画布节点）`
            : '';
        setAutoMatchNotice({
          nodeId: node.id,
          text: `已自动匹配并添加 ${result.insertedCount} 处资源引用${linkedNote}${skipSuffix}`,
          document: result.document,
        });
      } else {
        setAutoMatchNotice({
          nodeId: node.id,
          text: skipSuffix ? `未新增资源引用${skipSuffix}` : '未找到需要补充匹配的提示词名称',
          document: currentDocument,
        });
      }
    } catch (error) {
      if (autoMatchingRef.current !== request) return;
      setAutoMatchNotice({
        nodeId: node.id,
        text:
          error instanceof Error
            ? error.message
            : '自动匹配资源引用失败，请检查提示词文档结构和现有引用。',
      });
    } finally {
      if (autoMatchingRef.current === request) autoMatchingRef.current = null;
    }
  }, [
    assets,
    busy,
    canvasAssets,
    connectedAssets,
    node.data.enabled,
    node.data.mediaType,
    node.data.prompt,
    node.data.promptDocument,
    node.data.resourceRefs,
    node.id,
    onApplyAutoMatchReferences,
    onPromptDocumentChange,
    onResolveCanvasAssetVersions,
    promptDraft,
  ]);
  /** 复刻右栏与放大窗口共用节点的结构化提示词和保存回调。 */
  const [recreationPromptOpen, setRecreationPromptOpen] = useState(false);
  const [recreationPromptSaving, setRecreationPromptSaving] = useState(false);
  const [recreationPromptError, setRecreationPromptError] = useState<string>();
  const isRecreation = Boolean(node.data.videoRecreation || node.data.videoRecreationDraft);
  const dialogOpen = isRecreation ? recreationDialogOpen : expandedEditorOpen;
  const recreationSourceIdentity = node.data.videoRecreation
    ? `${node.id}:${node.data.videoRecreation.source.assetId}:${node.data.videoRecreation.source.assetVersion}`
    : undefined;
  /** 实际媒体尺寸按冻结来源缓存，旧视频迟到的元数据不能套用到新来源。 */
  const [sourceMetadata, setSourceMetadata] = useState<{
    identity: string;
    width: number;
    height: number;
  }>();
  /** 来源默认值只补一次；显式清空或编辑后不在重新渲染时恢复。 */
  const recreationDefaultsRef = useRef<{
    identity?: string;
    dimensions: boolean;
    duration: boolean;
  }>({ dimensions: false, duration: false });
  /** 参数页 Escape 关闭后的回焦目标；外点关闭不干预用户正在操作的控件。 */
  const mediaSettingsTriggerRef = useRef<HTMLButtonElement>(null);
  const expandTriggerRef = useRef<HTMLButtonElement>(null);
  const expandedDialogRef = useRef<HTMLDivElement>(null);
  const dialogTitleId = useId();

  const [videoAdvancedOpen, setVideoAdvancedOpen] = useState(false);
  useEffect(() => {
    setVideoAdvancedOpen(false);
  }, [node.id]);

  /** 关闭参数配置不改变已持久化参数。 */
  const closeMediaSettings = () => {
    setMediaSettingsOpen(false);
    setVideoAdvancedOpen(false);
  };
  const storedModelAlias = node.data.modelAlias ?? '';
  const videoUpscale = node.data.mediaType === 'video' && isVideoUpscaleModel(storedModelAlias);
  const videoUpscaleInputIssue =
    videoUpscale && !hasVideoUpscaleInput(node.data, connectedAssets)
      ? '请先上传或连接要超分的视频'
      : undefined;
  const currentCredentialId = node.data.credentialId;
  const availableModels = models;
  const selectedModel = findSelectedModel(availableModels, storedModelAlias, currentCredentialId);
  const videoReferences = parseVideoReferenceCapability(
    selectedModel?.capabilities?.videoReferences,
  );
  /** 转换语法器：默认按模型家族自动匹配，用户可手动覆盖且仅对当前节点生效。 */
  const videoReferenceSyntaxLabels: Record<VideoReferenceSyntax, string> = {
    seedance: 'Seedance：图片1',
    wan: 'Wan：图1',
    h3: 'H3：<Picture 1>',
    kling: 'Kling：<<<image_1>>>',
    muse: 'Muse：@Image1',
    generic: '通用：Image 1',
  };
  const autoVideoReferenceSyntax = videoPromptTokenFamilyForModel(node.data.modelAlias);
  const autoVideoReferenceLabel =
    autoVideoReferenceSyntax === 'manju'
      ? 'Manju：@图片1'
      : videoReferenceSyntaxLabels[autoVideoReferenceSyntax];
  const videoReferenceSyntaxOptions = (
    Object.entries(videoReferenceSyntaxLabels) as Array<[VideoReferenceSyntax, string]>
  ).map(([value, label]) => ({ value, label }));
  const videoCompletionActionLabels: Record<VideoCompletionAction, string> = {
    none: '不提取末帧',
    preview_final_frame: '预览末帧',
    create_asset: '创建末帧图片',
    append_image_node: '追加图片节点',
    fill_designated_image_node: '填入指定空节点',
  };
  const resolvedVideoCompletionAction = resolveVideoCompletionAction(node.data);
  const videoCompletionLabel = videoCompletionActionLabels[resolvedVideoCompletionAction];
  const videoReferenceSyntaxLabel = node.data.videoReferenceSyntax
    ? (videoReferenceSyntaxOptions.find((option) => option.value === node.data.videoReferenceSyntax)
        ?.label ?? '自定义')
    : '自动';
  const currentPromptDocument: PromptDocument =
    promptDraft?.nodeId === node.id
      ? promptDraft.document
      : (node.data.promptDocument ?? {
          version: 1,
          blocks: [{ type: 'text', text: node.data.prompt ?? '' }],
        });
  /** 素材登记表：按实际发送顺序展示编号，节点与上游用同一份指代。 */
  const referenceRegistry = (() => {
    if (node.data.mediaType !== 'video' || videoUpscale) return [];
    try {
      return collectVideoPromptReferences(
        {
          modelAlias: node.data.modelAlias,
          videoMode: node.data.videoMode,
          parameters: node.data.parameters,
          videoReferences,
          videoReferenceSyntax: node.data.videoReferenceSyntax,
        },
        currentPromptDocument,
        connectedAssets,
        node.data.resourceRefs,
      );
    } catch {
      // 编辑中缺少版本或占位资源时不猜编号，等真实提示词可用后再显示。
      return [];
    }
  })();
  const currentModel = storedModelAlias;
  const parameters = readNodeMediaParameters(node.data);
  const mjOperation = readMidjourneyOperation(parameters);
  const mjModelAction = midjourneyModelAction(currentModel, selectedModel?.capabilities);
  const showMidjourney =
    node.data.mediaType === 'image' &&
    node.data.mode === 'generate' &&
    isMidjourneyModel(currentModel) &&
    !mjOperation &&
    mjModelAction !== 'upscale' &&
    mjModelAction !== 'variation';
  const currentModelIsMissing =
    Boolean(currentModel) &&
    !availableModels.some(
      (model) => model.id === currentModel && model.credentialId === currentCredentialId,
    );
  const currentModelValue = currentModel
    ? modelOptionValue({
        modelAlias: currentModel,
        credentialId: currentCredentialId,
      })
    : '';
  const modelOptions = buildModelOptions(
    availableModels,
    node.data.mediaType,
    currentModelValue,
    currentModel,
    currentCredentialId,
    currentModelIsMissing,
  );
  const visibleModelAliases = availableModels
    .filter((model) => model.mediaTypes.includes(node.data.mediaType))
    .map((model) => model.id);
  const hasDuplicateVisibleModelAlias =
    new Set(visibleModelAliases).size !== visibleModelAliases.length;
  const showAllInitialModelOptions = currentModelIsMissing || hasDuplicateVisibleModelAlias;
  const recreationSourceAsset = node.data.videoRecreation
    ? assets.find(
        (asset) =>
          asset.id === node.data.videoRecreation!.source.assetId &&
          asset.latestVersion === node.data.videoRecreation!.source.assetVersion,
      )
    : undefined;
  const sourceWidth = recreationSourceAsset?.metadata?.width;
  const sourceHeight = recreationSourceAsset?.metadata?.height;
  const sourceDimensions = recreationVideoDimensions(
    sourceWidth,
    sourceHeight,
    sourceMetadata?.identity === recreationSourceIdentity ? sourceMetadata : undefined,
  );
  const analysisDuration = node.data.videoRecreation?.analysis?.template.durationSeconds;
  useEffect(() => {
    if (!recreationSourceIdentity || !onParametersChange) return;
    if (recreationDefaultsRef.current.identity !== recreationSourceIdentity) {
      recreationDefaultsRef.current = {
        identity: recreationSourceIdentity,
        dimensions: false,
        duration: false,
      };
    }
    const applied = recreationDefaultsRef.current;
    const next = readNodeMediaParameters(node.data);
    let changed = false;
    if (sourceDimensions && !applied.dimensions) {
      applied.dimensions = true;
      if (
        next.resolution === undefined &&
        next.video_resolution === undefined &&
        next.videoResolution === undefined
      ) {
        next.resolution = `${Math.min(sourceDimensions.width, sourceDimensions.height)}p`;
        changed = true;
      }
      if (
        next.aspectRatio === undefined &&
        next.aspect_ratio === undefined &&
        next.ratio === undefined
      ) {
        next.aspectRatio = videoDimensionsRatio(sourceDimensions.width, sourceDimensions.height);
        changed = true;
      }
    }
    if (analysisDuration !== undefined && !applied.duration) {
      applied.duration = true;
      if (
        next.duration === undefined &&
        next.seconds === undefined &&
        next.durationSeconds === undefined
      ) {
        next.duration = analysisDuration;
        changed = true;
      }
    }
    if (changed) onParametersChange(next);
  }, [
    recreationSourceIdentity,
    sourceDimensions?.width,
    sourceDimensions?.height,
    analysisDuration,
    node.data.parameters,
    onParametersChange,
  ]);
  const storedInferenceStrength = readStoredInferenceStrength(node.data, parameters);
  let imageOutputParameters: ImageOutputParameters | undefined;
  let imageOutputParameterIssue: string | undefined;
  const compatibleImageOutputParameters =
    node.data.mediaType === 'image' ? readCompatibleImageOutputParameters(parameters) : undefined;
  if (node.data.mediaType === 'image') {
    try {
      imageOutputParameters = resolveImageOutputParameters(parameters);
    } catch (error) {
      if (!(error instanceof ImageOutputParameterError)) throw error;
      imageOutputParameterIssue = error.message;
    }
  }
  const storedDuration = parameters.duration ?? parameters.seconds ?? parameters.durationSeconds;
  const storedAspectRatio = parameters.aspectRatio ?? parameters.aspect_ratio ?? parameters.ratio;
  /** 历史空值和秒数原样回显；滑块或显式清除才写回，不在渲染时补默认值。 */
  const [durationDraft, setDurationDraft] = useState(
    storedDuration === undefined ? '' : String(storedDuration),
  );
  useEffect(() => {
    setDurationDraft(storedDuration === undefined ? '' : String(storedDuration));
  }, [node.id, storedDuration]);
  const generationCount = videoUpscale
    ? DEFAULT_GENERATION_COUNT
    : (node.data.generationCount ?? DEFAULT_GENERATION_COUNT);
  const generationCountIssue = isValidGenerationCount(generationCount)
    ? undefined
    : '生成数量必须为正安全整数';
  const batchDescription =
    !generationCountIssue && generationCount > 1
      ? `将提交 ${generationCount} 个请求，每个请求可能单独计费`
      : undefined;
  const durationValue = Number(durationDraft);
  const durationIssue =
    node.data.mediaType === 'video' &&
    !videoUpscale &&
    durationDraft !== '' &&
    (!Number.isFinite(durationValue) || (durationValue <= 0 && durationValue !== -1))
      ? '视频时长必须为正数秒，或使用 -1 自动时长'
      : undefined;
  const mediaOptions = getMediaOptions(
    selectedModel,
    node.data.mediaType,
    parameters,
    true,
    currentModel,
  );
  const runPrice =
    busy || !storedModelAlias
      ? null
      : resolveNodeButtonPrice(selectedModel?.pricingSummary, {
          mediaType: node.data.mediaType,
          resolution:
            node.data.mediaType === 'image'
              ? imageResolutionOptionValue(imageOutputParameters)
              : node.data.mediaType === 'video' && !videoUpscale
                ? mediaOptions.videoResolutionValue
                : undefined,
          duration:
            node.data.mediaType === 'video' && !videoUpscale && storedDuration !== undefined
              ? Number(storedDuration)
              : undefined,
          hasReferenceVideo: referenceRegistry.some((reference) => reference.mediaType === 'video'),
          generationCount,
        });
  const inferenceOptions = getInferenceStrengthOptions(
    selectedModel,
    node.data.mediaType,
    currentModel,
    storedInferenceStrength,
  );
  const enabled = node.data.enabled !== false;
  const effectivePrompt = node.data.promptDocument
    ? renderPromptDocument(node.data.promptDocument)
    : (node.data.prompt ?? '');
  // 旧引用在编辑器内已拆成名称文字和内联缩略图，只计算一次可见正文。
  const draftText = useMemo(
    () =>
      promptDraft?.nodeId === node.id
        ? renderPromptDocument(promptDraft.document)
        : effectivePrompt,
    [promptDraft, node.id, effectivePrompt],
  );
  const videoPrompt = node.data.mediaType === 'video' && !videoUpscale;
  const preview = useMemo(() => {
    try {
      const document = videoPrompt
        ? withVideoPromptAffixes(currentPromptDocument, node.data)
        : currentPromptDocument;
      return { document };
    } catch (error) {
      return {
        document: currentPromptDocument,
        issue: error instanceof Error ? error.message : '无法合并视频提示词',
      };
    }
  }, [videoPrompt, currentPromptDocument, node.data]);
  const countedText =
    preview.document === currentPromptDocument ? draftText : renderPromptDocument(preview.document);
  const promptCount = useMemo(() => promptCharacterCount(countedText), [countedText]);
  const mjPersonalization = showMidjourney
    ? midjourneyPersonalizationNotice(draftText, parameters.midjourney)
    : undefined;
  const hasPrompt = nodeHasPrompt(node.data);
  /** 图片编辑必须由用户写明修改意图，不能靠连线输入代替提示词。 */
  const imageEditPromptRequired = Boolean(imageEditSource);
  const hasRunnableParameters = videoUpscale
    ? !videoUpscaleInputIssue
    : Boolean(mjOperation) ||
      (imageEditPromptRequired ? hasPrompt : hasPrompt || hasConnectedInput);
  const invalidVideoDimensions = (['width', 'height'] as const).filter((field) => {
    const value = parameters[field];
    return (
      value !== undefined &&
      (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    );
  });
  const imageEditSourceIssue = imageEditSource?.versionUnavailable
    ? '来源图已不可读取或版本已变更，请重新从图片节点创建修改节点'
    : undefined;
  const recreationIssue = videoUpscale ? undefined : recreationGenerationIssue(node.data);
  const mediaParameterIssue =
    preview.issue ??
    recreationIssue ??
    imageOutputParameterIssue ??
    durationIssue ??
    (node.data.mediaType === 'audio'
      ? getAudioParameterIssue(parameters)
      : node.data.mediaType === 'video' && !videoUpscale && invalidVideoDimensions.length > 0
        ? '视频宽高必须为正整数像素，且不能超过安全整数范围'
        : imageEditSourceIssue);
  const runIssue = busy
    ? '生成中'
    : !enabled
      ? '节点已停用'
      : (generationCountIssue ??
        mediaParameterIssue ??
        videoUpscaleInputIssue ??
        (!hasRunnableParameters
          ? imageEditPromptRequired
            ? '请先填写想用这张图修改什么'
            : '请先填写提示词或连接输入节点'
          : undefined));

  const updateParameter = (key: keyof NodeMediaParameters, value: unknown) => {
    if (!onParametersChange) return;
    const next = { ...parameters };
    if (value === undefined || value === '') {
      delete next[key];
    } else {
      next[key] = value;
    }
    onParametersChange(next);
  };

  /** 显式编辑时收敛该控件的同义字段，其它参数原样保留。 */
  const updateVideoParameter = (key: 'duration' | 'aspectRatio' | 'resolution', value: unknown) => {
    if (!onParametersChange) return;
    const next: Record<string, unknown> = { ...parameters };
    const aliases =
      key === 'duration'
        ? ['duration', 'seconds', 'durationSeconds']
        : key === 'resolution'
          ? ['resolution', 'video_resolution', 'videoResolution']
          : ['aspectRatio', 'aspect_ratio', 'ratio'];
    for (const alias of aliases) delete next[alias];
    if (value !== undefined && value !== '') next[key] = value;
    onParametersChange(next);
  };

  /**
   * 图片参数只有在用户明确编辑时收敛为 size 和原生 quality。
   * 只收敛明确编辑的字段和可完成转换的别名，保留未知档位与自定义比例。
   */
  const applyImageAspectRatio = (next: Record<string, unknown>, value: string) => {
    const legacyTier = imageSizeParameterAliases.some((alias) =>
      /^\d+\s*[x×]\s*\d+$/i.test(normalizeCurrentOptionValue(parameters[alias])),
    )
      ? undefined
      : imageResolutionTierLabel(compatibleImageOutputParameters?.resolution ?? '');
    delete next.aspectRatio;
    delete next.aspect_ratio;
    delete next.ratio;
    const longEdge = compatibleImageOutputParameters
      ? Math.max(
          compatibleImageOutputParameters.width ?? 0,
          compatibleImageOutputParameters.height ?? 0,
        ) || 1024
      : 1024;
    const canDeriveSize = compatibleImageOutputParameters?.width !== undefined;
    const nextSize = canDeriveSize
      ? (legacyTier ?? imageSizeForRatio(longEdge, value)?.size)
      : undefined;
    if (value.toLowerCase() === 'auto' && compatibleImageOutputParameters?.width !== undefined) {
      for (const alias of imageSizeParameterAliases) {
        const storedValue = normalizeCurrentOptionValue(next[alias]);
        if (/^(?:\d+\s*[x×]\s*\d+|auto|[1-4]k)$/i.test(storedValue)) delete next[alias];
      }
      next.size = 'auto';
      next.aspectRatio = value;
    } else if (nextSize) {
      for (const alias of ['size', 'image_size', 'imageSize']) delete next[alias];
      next.size = nextSize;
      if (/^[124]K$/.test(nextSize) || !aspectRatioOptions.some((option) => option.value === value))
        next.aspectRatio = value;
    } else if (value) {
      next.aspectRatio = value;
    }
  };

  const handleMidjourneyPaste = (pastedText: string): string => {
    if (!showMidjourney || !onParametersChange) return pastedText;
    const extracted = extractMidjourneyPromptParameters(pastedText);
    if (!extracted.hasBindings) return pastedText;

    const next: Record<string, unknown> = { ...parameters };
    if (extracted.aspectRatio !== undefined) {
      applyImageAspectRatio(next, extracted.aspectRatio);
    }
    const existingMj =
      next.midjourney && typeof next.midjourney === 'object' && !Array.isArray(next.midjourney)
        ? { ...(next.midjourney as Record<string, unknown>) }
        : {};
    Object.assign(existingMj, extracted.midjourney);
    if (extracted.mode !== undefined) {
      delete existingMj.raw;
      delete existingMj.resolution;
      delete existingMj.draft;
      if (extracted.mode === 'raw') existingMj.raw = true;
      else if (extracted.mode === 'hd') existingMj.resolution = 'hd';
      else if (extracted.mode === 'draft') existingMj.draft = true;
    }
    if (Object.keys(existingMj).length > 0) {
      next.midjourney = existingMj;
    } else {
      delete next.midjourney;
    }
    onParametersChange(canonicalImageParameters(next));
    return extracted.cleanedPrompt;
  };

  const updateImageParameter = (key: 'size' | 'aspectRatio' | 'quality', value: string) => {
    if (!onParametersChange) return;
    const currentSize = compatibleImageOutputParameters?.size;
    const legacyTier = imageSizeParameterAliases.some((alias) =>
      /^\d+\s*[x×]\s*\d+$/i.test(normalizeCurrentOptionValue(parameters[alias])),
    )
      ? undefined
      : imageResolutionTierLabel(compatibleImageOutputParameters?.resolution ?? '');
    const next = { ...parameters };
    if (key === 'size') {
      for (const alias of imageSizeParameterAliases) delete next[alias];
      for (const alias of imageQualityParameterAliases) delete next[alias];
      const nativeQuality = readNativeImageQuality(parameters);
      if (nativeQuality) next.quality = nativeQuality;
      if (value) next.size = value;
      if (/^[1-4]k$/i.test(value)) {
        const ratio =
          compatibleImageOutputParameters?.aspectRatio ?? imageAspectRatioForSize(currentSize);
        if (ratio) next.aspectRatio = ratio;
      }
    }
    if (key === 'aspectRatio') {
      applyImageAspectRatio(next, value);
    }
    if (key === 'quality') {
      if (currentSize && /^(?:\d+x\d+|auto)$/i.test(currentSize))
        next.size = currentSize === 'auto' ? currentSize : (legacyTier ?? currentSize);
      if (
        compatibleImageOutputParameters?.width === undefined &&
        compatibleImageOutputParameters?.resolution &&
        (next.resolution === undefined ||
          normalizeCurrentOptionValue(next.resolution).toLowerCase() === 'auto')
      )
        next.resolution = compatibleImageOutputParameters.resolution;
      for (const alias of imageQualityParameterAliases) delete next[alias];
      if (value) next.quality = value;
    }
    onParametersChange(canonicalImageParameters(next));
  };

  /** 完整编辑弹窗顶部贴近视口上缘，顶栏及参数页内浮层默认向下展开，避免被弹窗上缘或视口顶边裁切。 */
  const topPopupPlacement = dialogOpen ? 'bottomLeft' : 'topLeft';

  /** 视频节点默认使用全能参考，并允许用户按需切换到文生视频、首帧、首尾帧、编辑和延长模式。 */
  const currentVideoMode = displayVideoMode(node.data, connectedInputRoles);
  const videoFrameMode =
    node.data.mediaType === 'video' &&
    !videoUpscale &&
    (currentVideoMode === 'first_frame' || currentVideoMode === 'first_last_frame')
      ? currentVideoMode
      : undefined;

  /** 推理强度仅供文字节点配置；媒体节点保留历史字段但不提供编辑入口。 */
  const inferenceEditor = (
    <NodeParameterSelect
      label="推理强度"
      value={storedInferenceStrength}
      options={withTextInferencePresets(inferenceOptions)}
      onChange={onInferenceStrengthChange}
      className="node-quick-editor-select-group"
      placement={topPopupPlacement}
      showOptionValue
    />
  );

  const promptEditor = (
    <div className="node-quick-editor-field node-quick-editor-prompt">
      {videoUpscale && (
        <div className="node-quick-editor-upscale-panel">
          <div className="node-quick-editor-upscale-head">
            <div className="node-quick-editor-upscale-title">
              <Sparkles size={15} aria-hidden="true" />
              <strong>视频超分 · 2× 清晰度增强</strong>
            </div>
            <span
              className={`node-quick-editor-upscale-status ${videoUpscaleInputIssue ? 'is-pending' : 'is-ready'}`}
            >
              {videoUpscaleInputIssue ? '待添加源视频' : '已就绪'}
            </span>
          </div>
          <p className="node-quick-editor-upscale-note">画面尺寸放大 2 倍，保留原音轨。</p>
          <div className="node-quick-editor-upscale-specs" aria-label="超分规格">
            <span className="node-quick-editor-upscale-spec">无需提示词</span>
            <span className="node-quick-editor-upscale-spec">保留原音轨</span>
            <span className="node-quick-editor-upscale-spec">单视频 ≤ 200MB</span>
          </div>
        </div>
      )}
      <TextPromptEditor
        frequentMentionsProjectId={node.data.mediaType === 'video' ? projectId : undefined}
        nodeId={node.id}
        onDraftDocumentChange={observePromptDraft}
        value={node.data.prompt ?? ''}
        promptDocument={node.data.promptDocument}
        assets={assets}
        canvasAssets={canvasAssets}
        onSearchProjectResources={onSearchProjectResources}
        connectedAssets={connectedAssets}
        imageReferenceContext={
          node.data.mediaType === 'image'
            ? { modelAlias: currentModel, imageEditSource }
            : undefined
        }
        videoReferenceContext={
          node.data.mediaType === 'video' && !videoUpscale
            ? {
                modelAlias: node.data.modelAlias,
                videoMode: node.data.videoMode,
                parameters: node.data.parameters,
                videoReferences,
              }
            : undefined
        }
        onConnectedResourceRename={onConnectedResourceRename}
        placeholder={
          imageEditSource ? '想用这张图修改什么？例如：换成夜景、去掉背景' : '描述你想生成的内容'
        }
        ariaLabel={imageEditSource ? '图片修改要求' : '提示词'}
        onChange={onPromptDocumentChange ? undefined : onPromptChange}
        onDocumentChange={onPromptDocumentChange ? commitPromptDocument : undefined}
        onTransformPastedText={
          showMidjourney && onParametersChange ? handleMidjourneyPaste : undefined
        }
        onUploadResource={onUploadResource}
        onResourceAttach={onResourceAttach}
        videoFrameMode={videoFrameMode}
        onClearVideoFrame={onClearVideoFrame}
        onSwapVideoFrames={onSwapVideoFrames}
        resourceOnlyMediaType={videoUpscale ? 'video' : undefined}
        referencePickActive={referencePickActive}
        onReferencePickToggle={
          onReferencePickToggle
            ? () => {
                if (expandedEditorOpen) setExpandedEditorOpen(false);
                if (mediaSettingsOpen) setMediaSettingsOpen(false);
                onReferencePickToggle();
              }
            : undefined
        }
        resourceRefs={node.data.resourceRefs}
        onResourceReorder={onResourceReorder}
        onResourceRemove={onResourceRemove}
      />
      {videoUpscaleInputIssue && (
        <div className="node-quick-editor-upscale-empty" role="status">
          <p className="node-quick-editor-parameter-issue">{videoUpscaleInputIssue}</p>
          <p className="node-quick-editor-upscale-steps">
            支持 3 种方式：点击上方「上传 /
            选库视频」、点击「点选画布视频」，或从任意视频节点拉线连入左侧端口。
          </p>
        </div>
      )}
      {!mediaSettingsOpen && <MidjourneyPersonalizationNotice notice={mjPersonalization} />}
    </div>
  );

  /** 来源图只读展示：点击缩略图预览，点击名称定位到来源节点。 */
  const sourcePreviewAsset = imageEditSource
    ? imageEditSourcePreviewAsset(imageEditSource)
    : undefined;
  const imageEditSourcePreview =
    imageEditSource && showImageEditSourceCard ? (
      <div className="node-quick-editor-image-edit-source" role="group" aria-label="来源图（只读）">
        {sourcePreviewAsset ? (
          <AssetPreview
            asset={sourcePreviewAsset}
            mode="compact"
            interactive={false}
            allowOpen
            mediaClickPreviewEnabled
            className="node-quick-editor-image-edit-thumb"
          />
        ) : (
          <span
            className="node-quick-editor-image-edit-thumb is-missing"
            role="img"
            aria-label={`来源图不可用：${imageEditSource.name}`}
          >
            <ImageOff size={18} aria-hidden="true" />
          </span>
        )}
        <span className="node-quick-editor-image-edit-meta">
          <Button
            type="button"
            className="node-quick-editor-image-edit-name nodrag nopan"
            onClick={() => onFocusImageEditSource?.(imageEditSource.sourceNodeId)}
          >
            {imageEditSource.name}
          </Button>
          <span>
            来源图固定版本：
            {imageEditSource.version ? `v${imageEditSource.version}` : '运行前冻结'}
          </span>
        </span>
        <Button
          type="button"
          className="node-quick-editor-image-edit-hide nodrag nopan"
          aria-label="隐藏来源图"
          title="隐藏来源图"
          onClick={() => setShowImageEditSourceCard(false)}
        >
          <EyeOff size={15} aria-hidden="true" />
        </Button>
      </div>
    ) : null;

  /** 切换模式只保存用户选择，不改写已保存的媒体参数。 */
  const changeVideoMode = (nextMode: VideoMode) => onVideoModeChange?.(nextMode);

  const orderedVideoModes: readonly VideoMode[] = [
    'omni_reference',
    ...videoModes.filter((mode) => mode !== 'omni_reference'),
  ];
  const videoModeEditor = videoUpscale ? (
    <div className="compact-select node-quick-editor-video-mode" role="group" aria-label="生成模式">
      <span className="compact-select-label">生成模式</span>
      <strong>视频超分</strong>
    </div>
  ) : node.data.mediaType === 'video' && !isRecreation ? (
    <NodeParameterSelect
      label="生成模式"
      placeholder="请选择生成模式"
      value={currentVideoMode}
      disabled={!onVideoModeChange}
      options={orderedVideoModes.map((mode) => ({
        value: mode,
        label: videoModeLabels[mode],
        description: videoModeDescriptions[mode],
      }))}
      onChange={(value) => changeVideoMode(value as VideoMode)}
      className="node-quick-editor-select-group node-quick-editor-video-mode"
      placement={topPopupPlacement}
    />
  ) : null;

  const mediaParameterEditor = mjOperation ? (
    <div className="node-quick-editor-media-settings" role="group" aria-label="Midjourney 操作">
      <strong>
        {`Midjourney ${mjOperation.action === 'upscale' ? '放大 U' : '变体 V'}${mjOperation.index}`}
      </strong>
      <span>{`原任务：${mjOperation.originTaskId}`}</span>
    </div>
  ) : mjModelAction === 'upscale' || mjModelAction === 'variation' ? (
    <div className="node-quick-editor-media-settings" role="group" aria-label="Midjourney 操作">
      <strong>{`Midjourney ${mjModelAction === 'upscale' ? '放大' : '变体'}模型`}</strong>
      <span>请从已生成的 Midjourney 四宫格或拆图子节点发起 U1–U4 / V1–V4</span>
    </div>
  ) : showMidjourney ? (
    <MidjourneyAdjuster
      key={node.id}
      value={parameters.midjourney}
      personalizationNotice={mjPersonalization}
      disabled={!onParametersChange}
      onChange={(value) => {
        const next = { ...parameters };
        if (Object.keys(value).length) next.midjourney = value;
        else delete next.midjourney;
        onParametersChange?.(next);
      }}
    />
  ) : (
    <div className="node-quick-editor-media-settings">
      {imageEditSource ? (
        <Checkbox
          className="node-quick-editor-source-card-toggle"
          checked={showImageEditSourceCard}
          onChange={(event) => setShowImageEditSourceCard(event.target.checked)}
          aria-label="显示来源图"
        >
          显示来源图
        </Checkbox>
      ) : null}
      {node.data.mediaType === 'image' && (
        <div
          className="node-quick-editor-media-options"
          data-columns="2"
          role="group"
          aria-label="媒体参数"
        >
          <ParameterButtonGroup
            label="图片分辨率"
            value={mediaOptions.imageResolutionValue}
            options={mediaOptions.resolution}
            onChange={(value) => updateImageParameter('size', value)}
          />
          {mediaOptions.hasNativeImageQuality && (
            <ParameterButtonGroup
              label="生成质量"
              value={imageOutputParameters?.quality ?? readNativeImageQuality(parameters) ?? ''}
              options={[{ value: '', label: '未设置' }, ...mediaOptions.quality]}
              onChange={(value) => updateImageParameter('quality', value)}
            />
          )}
          <p
            className="node-quick-editor-image-size"
            title="请求档位由你选择；实际输出尺寸由上游决定。"
          >
            <span>请求档位</span>
            <output aria-label="请求尺寸" aria-live="polite">
              {imageResolutionDisplayValue(imageOutputParameters, imageOutputParameterIssue)}
            </output>
          </p>
        </div>
      )}

      {node.data.mediaType === 'video' && (
        <>
          <div
            className="node-quick-editor-media-options"
            data-columns="2"
            role="group"
            aria-label="媒体参数"
          >
            <ParameterButtonGroup
              label="视频清晰度"
              value={mediaOptions.videoResolutionValue}
              options={mediaOptions.resolution}
              onChange={(value) =>
                updateVideoParameter(
                  'resolution',
                  resolveVideoResolutionValue(value, mediaOptions.resolution),
                )
              }
            />
            <VideoDurationControl
              value={durationDraft}
              issue={durationIssue}
              inputDisabled={!onParametersChange}
              onChange={(value) => {
                setDurationDraft(value);
                if (value === '') updateVideoParameter('duration', undefined);
                else if (
                  Number.isFinite(Number(value)) &&
                  (Number(value) > 0 || Number(value) === -1)
                )
                  updateVideoParameter('duration', Number(value));
              }}
            />
          </div>
        </>
      )}

      {node.data.mediaType === 'audio' && (
        <div
          className="node-quick-editor-media-options"
          data-columns="2"
          role="group"
          aria-label="媒体参数"
        >
          <label className="compact-select node-quick-editor-select-group">
            <span className="compact-select-label">音色</span>
            <Input
              className="compact-select-trigger"
              style={{ cursor: 'text' }}
              type="text"
              value={typeof parameters.voice === 'string' ? parameters.voice : ''}
              placeholder="输入音色 ID"
              title="填写上游音色 ID；留空时由上游处理"
              disabled={!onParametersChange}
              onChange={(event) =>
                updateParameter(
                  'voice',
                  event.currentTarget.value.trim() ? event.currentTarget.value : undefined,
                )
              }
            />
          </label>
          <ParameterButtonGroup
            label="音频格式"
            value={normalizeCurrentOptionValue(parameters.response_format)}
            options={getAudioFormatOptions(parameters.response_format, selectedModel)}
            onChange={(value) => updateParameter('response_format', value)}
            disabled={!onParametersChange}
          />
          <label className="compact-select node-quick-editor-select-group">
            <span className="compact-select-label">语速</span>
            <Input
              className="compact-select-trigger"
              style={{ cursor: 'text' }}
              type="number"
              inputMode="decimal"
              step="any"
              value={
                typeof parameters.speed === 'number' && Number.isFinite(parameters.speed)
                  ? parameters.speed
                  : typeof parameters.speed === 'string'
                    ? parameters.speed
                    : ''
              }
              placeholder="语速倍率"
              aria-invalid={
                parameters.speed !== undefined &&
                (typeof parameters.speed !== 'number' || !Number.isFinite(parameters.speed))
              }
              title="发送给上游的语速倍率"
              disabled={!onParametersChange}
              onChange={(event) =>
                updateParameter(
                  'speed',
                  event.currentTarget.value === '' ? undefined : event.currentTarget.valueAsNumber,
                )
              }
            />
          </label>
        </div>
      )}
      {mediaParameterIssue && (
        <p className="node-quick-editor-parameter-issue" role="status">
          {mediaParameterIssue}
        </p>
      )}
    </div>
  );

  // MJ 的 S/W/C 初始值只用于显示，打开或收起面板不会保存参数。
  const mjSummary = showMidjourney
    ? midjourneySummary(parameters.midjourney)
    : mjOperation
      ? `${mjOperation.action === 'upscale' ? '放大 U' : '变体 V'}${mjOperation.index}`
      : undefined;
  const summaryItems = getMediaSummary(node.data.mediaType, parameters, {
    ...mediaOptions,
    imageResolutionValue:
      compatibleImageOutputParameters?.size ?? mediaOptions.imageResolutionValue,
  });
  const visibleSummaryItems =
    isRecreation && node.data.mediaType === 'video'
      ? [summaryItems[0]!, summaryItems[2]!, summaryItems[1]!]
      : summaryItems;
  /** 所有媒体参数在同一浮层内直接编辑。 */
  const mediaSummary =
    node.data.mediaType === 'text' || videoUpscale ? null : (
      <Popover
        trigger={isRecreation ? ['hover', 'click'] : ['click']}
        placement={dialogOpen ? 'bottomRight' : 'topRight'}
        align={{
          overflow: {
            adjustX: true,
            adjustY: true,
            shiftX: true,
            // 常规面板在翻转后仍可纵向平移，MJ 保留独立的居中定位。
            ...(!showMidjourney && { shiftY: true }),
          },
        }}
        open={mediaSettingsOpen}
        onOpenChange={setMediaSettingsOpen}
        arrow={false}
        styles={{
          root: { pointerEvents: 'auto' },
          container: { padding: 0, background: 'transparent', boxShadow: 'none' },
        }}
        getPopupContainer={nodePopupContainer}
        classNames={{
          root: showMidjourney
            ? 'node-quick-editor-parameter-overlay mj-adjuster-overlay'
            : node.data.mediaType === 'video'
              ? 'node-quick-editor-parameter-overlay node-video-parameter-overlay'
              : 'node-quick-editor-parameter-overlay',
        }}
        destroyOnHidden
        content={
          <div
            className="node-quick-editor-parameter-popover"
            tabIndex={-1}
            role="region"
            aria-label="生成参数"
            onKeyDownCapture={(event) => {
              // 输入法候选操作不能被浮层解释为关闭。
              if (isImeKeyboardEvent(event)) event.stopPropagation();
            }}
            onKeyDown={(event) => {
              // Escape 只关闭参数页并将焦点归还给触发按钮。
              if (event.key !== 'Escape' || isImeKeyboardEvent(event)) return;
              event.preventDefault();
              event.stopPropagation();
              closeMediaSettings();
              mediaSettingsTriggerRef.current?.focus({ preventScroll: true });
            }}
          >
            <div className="node-quick-editor-parameter-heading">
              <strong>生成参数</strong>
              <Button type="button" aria-label="收起媒体参数" onClick={closeMediaSettings}>
                <X size={15} aria-hidden="true" />
              </Button>
            </div>
            {(node.data.mediaType === 'image' || node.data.mediaType === 'video') && (
              <AspectRatioButtons
                key={`${node.id}:${currentModel}`}
                label={node.data.mediaType === 'image' ? '图片比例' : '视频比例'}
                value={
                  node.data.mediaType === 'image'
                    ? mediaOptions.imageAspectRatioValue
                    : normalizeCurrentOptionValue(storedAspectRatio)
                }
                options={showMidjourney ? midjourneyRatios : mediaOptions.aspectRatio}
                midjourney={showMidjourney}
                disabled={showMidjourney && !onParametersChange}
                onChange={(value) => {
                  if (node.data.mediaType === 'image') updateImageParameter('aspectRatio', value);
                  else updateVideoParameter('aspectRatio', value);
                }}
              />
            )}
            {mediaParameterEditor}
            {node.data.mediaType === 'video' && (
              // 二级折叠：默认收起低频的末帧动作与素材编号语法，缩短参数面板高度。
              <div className="node-quick-editor-advanced-section">
                <button
                  type="button"
                  className={`node-quick-editor-advanced-toggle${videoAdvancedOpen ? ' is-open' : ''}`}
                  aria-expanded={videoAdvancedOpen}
                  onClick={() => setVideoAdvancedOpen((open) => !open)}
                >
                  <span className="node-quick-editor-advanced-toggle-title">
                    <ChevronDown
                      size={14}
                      className="node-quick-editor-advanced-chevron"
                      aria-hidden="true"
                    />
                    <span>更多设置</span>
                  </span>
                  <span className="node-quick-editor-advanced-summary">
                    {videoCompletionLabel} · {videoReferenceSyntaxLabel}
                  </span>
                </button>
                {videoAdvancedOpen && (
                  <div className="node-quick-editor-advanced-body">
                    <ParameterButtonGroup<VideoCompletionAction>
                      label="完成后"
                      value={resolvedVideoCompletionAction}
                      options={[
                        { value: 'none', label: '不提取末帧' },
                        { value: 'preview_final_frame', label: '预览末帧' },
                        { value: 'create_asset', label: '创建末帧图片' },
                        { value: 'append_image_node', label: '追加图片节点' },
                        { value: 'fill_designated_image_node', label: '填入指定空节点' },
                      ]}
                      onChange={(value) => onCompletionActionChange?.(value)}
                    />
                    {resolvedVideoCompletionAction === 'fill_designated_image_node' ? (
                      <ParameterButtonGroup
                        label="填充目标"
                        value={node.data.completionTargetNodeId ?? ''}
                        options={[
                          { value: '', label: '未指定' },
                          ...emptyImageNodes.map((item) => ({ value: item.id, label: item.label })),
                        ]}
                        onChange={(value) => onCompletionTargetNodeIdChange?.(value || undefined)}
                      />
                    ) : null}
                    <div className="node-quick-editor-reference-syntax">
                      <ParameterButtonGroup<VideoReferenceSyntax | ''>
                        label="素材编号语法"
                        value={node.data.videoReferenceSyntax ?? ''}
                        options={[
                          {
                            value: '',
                            label: `自动（${autoVideoReferenceLabel}）`,
                            description: '按模型家族自动匹配；手动选择后仅对当前节点生效',
                          },
                          ...videoReferenceSyntaxOptions,
                        ]}
                        onChange={(value) =>
                          onVideoReferenceSyntaxChange?.(value === '' ? undefined : value)
                        }
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
            {referenceRegistry.length > 0 && (
              <div className="node-quick-editor-reference-registry" aria-label="素材登记表">
                <strong>素材登记表</strong>
                <p>按实际发送顺序编号，上游用这些编号指代素材。</p>
                <ul>
                  {referenceRegistry.map((reference) => (
                    <li key={reference.identity}>
                      <span className="node-quick-editor-reference-token">{reference.token}</span>
                      <span aria-hidden="true">←</span>
                      <span>
                        {assets.find((asset) => asset.id === reference.assetId)?.name ??
                          reference.assetId}
                      </span>
                      {reference.assetVersion !== undefined && (
                        <span className="node-quick-editor-reference-version">
                          v{reference.assetVersion}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        }
      >
        <Tooltip
          open={mediaSettingsOpen ? false : undefined}
          title={
            mjSummary ??
            visibleSummaryItems.map((item) => item.label + '：' + item.value).join(' · ')
          }
          placement="top"
        >
          <Button
            ref={mediaSettingsTriggerRef}
            type="button"
            className={
              showMidjourney
                ? 'node-quick-editor-summary-button mj-summary'
                : 'node-quick-editor-summary-button'
            }
            aria-expanded={mediaSettingsOpen}
            aria-label={isRecreation ? '视频参数' : '媒体参数'}
            title={
              mjSummary ??
              visibleSummaryItems.map((item) => item.label + '：' + item.value).join(' · ')
            }
          >
            <SlidersHorizontal size={15} aria-hidden="true" />
            <span>{mjSummary ?? visibleSummaryItems.map((item) => item.value).join(' · ')}</span>
          </Button>
        </Tooltip>
      </Popover>
    );

  /** 设置先于输入框渲染，使键盘导航与顶部布局顺序一致。 */
  const topControls = (
    <div className="node-quick-editor-controls node-quick-editor-topbar">
      <div className="node-quick-editor-settings">
        <NodeParameterSelect
          label={isRecreation ? '视频生成模型' : '模型'}
          value={currentModelValue}
          options={modelOptions}
          onChange={(value) => {
            const selection = parseModelOptionValue(value);
            if (isVideoUpscaleModel(selection.modelAlias)) closeMediaSettings();
            onModelChange(selection);
          }}
          className="node-quick-editor-select-group"
          placement={topPopupPlacement}
          optionLayout="two-column"
          showAllInitialOptions={showAllInitialModelOptions}
          placeholder="请选择模型"
          searchable
          groupFilterable
          searchPlaceholder="搜索模型名称或分组..."
        />
        {isRecreation && mediaSummary}
        {videoModeEditor}
        {node.data.mediaType === 'text' ? inferenceEditor : !isRecreation && mediaSummary}
      </div>
      {!expandedEditorOpen && !isRecreation && (
        <Tooltip title="放大编辑器，打开完整编辑窗口" placement="top">
          <Button
            type="button"
            ref={expandTriggerRef}
            className="node-quick-editor-expand"
            aria-label="打开完整编辑器"
            onClick={() => {
              closeMediaSettings();
              setExpandedEditorOpen(true);
            }}
          >
            <Expand size={16} aria-hidden="true" />
          </Button>
        </Tooltip>
      )}
    </div>
  );

  const controls = (
    <div className="node-quick-editor-controls">
      {!videoUpscale ? (
        <span className="node-quick-editor-prompt-count">{promptCount} 字</span>
      ) : !videoUpscaleInputIssue ? (
        <span className="node-quick-editor-prompt-count">已选源视频 · 点击右侧开始 2× 超分</span>
      ) : null}
      <div className="node-quick-editor-run-group">
        {videoPrompt && (
          <>
            <VideoPromptAffixes
              key={node.id}
              prefix={node.data.videoPromptPrefix}
              suffix={node.data.videoPromptSuffix}
              disabled={busy || !enabled || !onVideoPromptAffixChange}
              onChange={onVideoPromptAffixChange}
            />
            <Tooltip
              title="按当前节点与画布节点名称自动匹配提示词，插入引用并关联对应画布节点"
              placement="top"
            >
              <Button
                type="button"
                className="video-prompt-auto-match-trigger"
                onClick={() => void handleAutoMatchReferences()}
                disabled={busy || !enabled || !onPromptDocumentChange}
                aria-label="自动引用"
              >
                <Link2 size={14} aria-hidden="true" />
                <span>自动引用</span>
              </Button>
            </Tooltip>
            <VideoPromptPreview
              key={`preview-${node.id}`}
              document={preview.document}
              projectionError={preview.issue}
              context={{
                modelAlias: node.data.modelAlias,
                videoMode: node.data.videoMode,
                parameters: node.data.parameters,
                videoReferences,
                videoReferenceSyntax: node.data.videoReferenceSyntax,
              }}
              connectedAssets={connectedAssets}
              resourceRefs={node.data.resourceRefs}
            />
          </>
        )}
        {canStop ? (
          <Tooltip
            title={
              runControl.stopRequested
                ? '正在停止尚未发送到上游的任务'
                : '仅在请求尚未发送到上游时停止；已受理的视频会继续等待终态'
            }
            placement="top"
          >
            <Button
              type="button"
              className="button button-primary node-quick-editor-run"
              aria-label={runControl.stopRequested ? '停止中' : '停止生成'}
              onClick={() => void onStop?.()}
              disabled={runControl.stopRequested}
            >
              {runControl.stopRequested ? (
                <LoaderCircle className="spin" size={16} aria-hidden="true" />
              ) : (
                <Square size={16} aria-hidden="true" />
              )}
              <span>{runControl.stopRequested ? '停止中' : '停止'}</span>
            </Button>
          </Tooltip>
        ) : (
          <>
            {canRunSameNode(node) ? (
              <Tooltip
                title={
                  runPrice
                    ? `${runIssue ?? batchDescription ?? '立即开始生成当前节点'} · ${formatCanvasPrice(runPrice.detail, priceUnit)}`
                    : (runIssue ?? batchDescription ?? '立即开始生成当前节点')
                }
                placement="top"
              >
                <Button
                  type="button"
                  className="button button-primary node-quick-editor-run"
                  aria-label={busy ? '生成中' : '生成'}
                  aria-description={busy ? undefined : batchDescription}
                  onClick={onRun}
                  disabled={
                    busy ||
                    !enabled ||
                    !hasRunnableParameters ||
                    Boolean(generationCountIssue || mediaParameterIssue)
                  }
                >
                  {busy ? (
                    <LoaderCircle className="spin" size={16} aria-hidden="true" />
                  ) : (
                    <Sparkles size={16} aria-hidden="true" />
                  )}
                  <span>
                    {busy ? '生成中' : batchDescription ? `生成 ×${generationCount}` : '生成'}
                  </span>
                  {runPrice && (
                    <span className="node-quick-editor-run-price">
                      {formatCanvasPrice(runPrice.label, priceUnit)}
                    </span>
                  )}
                </Button>
              </Tooltip>
            ) : null}
            {!videoUpscale && canForkNewNode(node) ? (
              <Tooltip
                title={
                  busy ? '生成中' : !enabled ? '节点已停用' : '创建关联的新节点草稿（不自动生成）'
                }
                placement="top"
              >
                <Button
                  type="button"
                  className="button node-quick-editor-run node-quick-editor-run-new"
                  aria-label="新节点"
                  onClick={() => onRunNewNode?.()}
                  disabled={busy || !enabled || !onRunNewNode}
                >
                  <GitFork size={16} aria-hidden="true" />
                  <span>新节点</span>
                </Button>
              </Tooltip>
            ) : null}
          </>
        )}
      </div>
    </div>
  );

  const recreationPanel =
    node.data.videoRecreation && projectId && onVideoRecreationChange ? (
      <VideoRecreationPanel
        key={
          node.data.videoRecreation.source.assetId +
          ':' +
          node.data.videoRecreation.source.assetVersion
        }
        projectId={projectId}
        config={node.data.videoRecreation}
        assets={assets}
        models={models}
        busy={busy}
        onChange={onVideoRecreationChange}
        onUploadResource={onUploadResource}
        onSearchProjectResources={onSearchProjectResources}
        onSourceMetadata={(metadata) => {
          if (!recreationSourceIdentity) return;
          setSourceMetadata((current) =>
            current?.identity === recreationSourceIdentity &&
            current.width === metadata.width &&
            current.height === metadata.height
              ? current
              : { identity: recreationSourceIdentity, ...metadata },
          );
        }}
      />
    ) : null;
  const canRebuildRecreationPrompt = Boolean(
    node.data.videoRecreation?.analysis &&
    !node.data.videoRecreation.request &&
    !busy &&
    onVideoRecreationChange,
  );
  const recreationSource =
    node.data.videoRecreationDraft && onVideoRecreationChange ? (
      <VideoRecreationSourcePicker
        assets={assets}
        onUploadResource={onUploadResource}
        onBind={onVideoRecreationChange}
      />
    ) : null;
  return (
    <>
      {!isRecreation && (
        <section
          className="node-quick-editor nodrag nowheel nopan"
          aria-label={
            imageEditSource ? `${node.data.label}图片修改设置` : `${node.data.label}生成设置`
          }
          hidden={expandedEditorOpen}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {!expandedEditorOpen && (
            <>
              {recreationPanel}
              {topControls}
              <div className="node-quick-editor-prompt-group">
                {imageEditSourcePreview}
                {promptEditor}
              </div>
              {controls}
              {autoMatchNotice?.nodeId === node.id && (
                <p className="node-quick-editor-parameter-issue" role="status">
                  {autoMatchNotice.text}
                </p>
              )}
              {generationCountIssue && (
                <p className="node-quick-editor-parameter-issue" role="status">
                  {generationCountIssue}
                </p>
              )}
            </>
          )}
        </section>
      )}
      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (isRecreation) {
            if (!open) {
              setRecreationPromptOpen(false);
              onRecreationDialogClose?.();
            }
          } else setExpandedEditorOpen(open);
        }}
      >
        <DialogContent
          ref={expandedDialogRef}
          className={`node-quick-editor-dialog${isRecreation ? ' node-quick-editor-recreation-dialog' : ''}`}
          overlayClassName="node-quick-editor-dialog-backdrop"
          aria-labelledby={dialogTitleId}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            if (isRecreation) return;
            event.preventDefault();
            const dialog = expandedDialogRef.current;
            // 库默认落在首个关闭按钮；动画结束只修正默认落点，不抢走其他业务控件焦点。
            if (
              dialog &&
              (document.activeElement === dialog ||
                document.activeElement?.matches('.node-quick-editor-dialog-close') ||
                !dialog.contains(document.activeElement))
            ) {
              dialog
                .querySelector<HTMLElement>('.resource-mention-input')
                ?.focus({ preventScroll: true });
            }
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!isRecreation) expandTriggerRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            // 子浮层先处理 Escape，不能同时关闭完整编辑器。
            if (isImeKeyboardEvent(event) || mediaSettingsOpen) event.preventDefault();
          }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="node-quick-editor-dialog-header">
            <div>
              <DialogTitle id={dialogTitleId}>
                {isRecreation ? '短视频复刻' : `${node.data.label} · 编辑设置`}
              </DialogTitle>
            </div>
            <DialogClose asChild>
              <Button
                type="button"
                className="node-quick-editor-dialog-close"
                aria-label="关闭编辑器"
                title="关闭"
              >
                <X size={17} aria-hidden="true" />
              </Button>
            </DialogClose>
          </div>
          <div
            className={`node-quick-editor-dialog-body${isRecreation ? ' node-quick-editor-recreation-body' : ''}`}
          >
            {isRecreation ? (
              <>
                {recreationPanel ?? (
                  <div className="node-quick-editor-recreation-source">{recreationSource}</div>
                )}
                {!recreationPanel && (
                  <section className="node-quick-editor-recreation-pending" aria-label="替换资源">
                    <h3>替换资源</h3>
                    <p>选择参考视频后，分析结果中的人物和商品会显示在这里。</p>
                  </section>
                )}
                <section className="node-quick-editor-recreation-generate" aria-label="生成设置">
                  <h3>生成视频</h3>
                  {topControls}
                  <div className="node-quick-editor-recreation-prompt-heading">
                    <h4>提示词</h4>
                    <div className="node-quick-editor-recreation-prompt-actions">
                      <Button
                        type="button"
                        className="node-quick-editor-recreation-prompt-rebuild"
                        aria-label="整理为中文分镜"
                        title="按现有分析重建，将覆盖当前提示词及其中的手动引用；不会重新分析"
                        disabled={!canRebuildRecreationPrompt || recreationPromptSaving}
                        onClick={async () => {
                          const config = node.data.videoRecreation;
                          if (
                            !config?.analysis ||
                            config.request ||
                            busy ||
                            !onVideoRecreationChange
                          )
                            return;
                          setRecreationPromptSaving(true);
                          setRecreationPromptError(undefined);
                          try {
                            await onVideoRecreationChange(config);
                          } catch (error) {
                            setRecreationPromptError(
                              error instanceof Error ? error.message : '整理提示词未保存，请重试',
                            );
                          } finally {
                            setRecreationPromptSaving(false);
                          }
                        }}
                      >
                        <Languages size={15} aria-hidden="true" />
                        <span>整理为中文分镜</span>
                      </Button>
                      <Button
                        type="button"
                        className="node-quick-editor-recreation-prompt-expand"
                        aria-label="放大编辑提示词"
                        title="放大编辑提示词"
                        onClick={() => setRecreationPromptOpen(true)}
                      >
                        <Expand size={16} aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                  {recreationPromptError && (
                    <Typography.Text
                      type="danger"
                      role="alert"
                      className="node-quick-editor-recreation-prompt-error"
                    >
                      {recreationPromptError}
                    </Typography.Text>
                  )}
                  <div className="node-quick-editor-prompt-group">{promptEditor}</div>
                  {controls}
                  {autoMatchNotice?.nodeId === node.id && (
                    <p className="node-quick-editor-parameter-issue" role="status">
                      {autoMatchNotice.text}
                    </p>
                  )}
                  {runIssue && (
                    <p className="node-quick-editor-parameter-issue" role="status">
                      {runIssue}
                    </p>
                  )}
                </section>
              </>
            ) : (
              <>
                {topControls}
                <div className="node-quick-editor-prompt-group">{promptEditor}</div>
                {controls}
                {autoMatchNotice?.nodeId === node.id && (
                  <p className="node-quick-editor-parameter-issue" role="status">
                    {autoMatchNotice.text}
                  </p>
                )}
                {generationCountIssue && (
                  <p className="node-quick-editor-parameter-issue" role="status">
                    {generationCountIssue}
                  </p>
                )}
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>
      {isRecreation && (
        <Dialog open={dialogOpen && recreationPromptOpen} onOpenChange={setRecreationPromptOpen}>
          <DialogContent
            className="node-quick-editor-dialog node-quick-editor-prompt-dialog"
            aria-describedby={undefined}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <div className="node-quick-editor-dialog-header">
              <DialogTitle>完整提示词</DialogTitle>
              <DialogClose asChild>
                <Button
                  type="button"
                  className="node-quick-editor-dialog-close"
                  aria-label="关闭完整提示词"
                  title="关闭"
                >
                  <X size={17} aria-hidden="true" />
                </Button>
              </DialogClose>
            </div>
            <div className="node-quick-editor-prompt-dialog-body">{promptEditor}</div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

/**
 * 读取冻结资源的正整数像素尺寸；元数据缺失时使用同一来源实际解码的尺寸。
 * 无可信宽高时返回 undefined，不伪造清晰度或比例。
 */
function recreationVideoDimensions(
  width: unknown,
  height: unknown,
  decoded?: { width: number; height: number },
): { width: number; height: number } | undefined {
  if (
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0
  )
    return { width, height };
  if (
    decoded &&
    Number.isSafeInteger(decoded.width) &&
    Number.isSafeInteger(decoded.height) &&
    decoded.width > 0 &&
    decoded.height > 0
  )
    return decoded;
  return undefined;
}

/** 将已验证的正整数像素宽高约分为原视频比例，不吸附到常用枚举。 */
function videoDimensionsRatio(width: number, height: number): string {
  let divisor = width;
  let remainder = height;
  while (remainder !== 0) {
    const next = divisor % remainder;
    divisor = remainder;
    remainder = next;
  }
  return `${width / divisor}:${height / divisor}`;
}

/** 返回两到三个当前参数标签，仅用于显示，不修改未设置项。 */
function getMediaSummary(
  mediaType: AssetFlowNode['data']['mediaType'],
  parameters: NodeMediaParameters,
  options: ReturnType<typeof getMediaOptions>,
) {
  const getOptionLabel = (value: unknown, choices: MediaOption[], fallback: string) => {
    const normalized = normalizeCurrentOptionValue(value);
    return (choices.find((option) => option.value === normalized)?.label ?? normalized) || fallback;
  };
  if (mediaType === 'image') {
    return [
      {
        label: '分辨率',
        value:
          imageResolutionTierLabel(normalizeCurrentOptionValue(options.imageResolutionValue)) ??
          (normalizeCurrentOptionValue(options.imageResolutionValue) ? '其他' : '未设置'),
      },
      {
        label: '比例',
        value: options.imageAspectRatioValue || '未设置',
      },
    ];
  }
  if (mediaType === 'video') {
    const duration = normalizeCurrentOptionValue(
      parameters.duration ?? parameters.seconds ?? parameters.durationSeconds,
    );
    return [
      ...(options.videoResolutionSupported
        ? [
            {
              label: '清晰度',
              value: getOptionLabel(options.videoResolutionValue, options.resolution, '未设置'),
            },
          ]
        : []),
      {
        label: '比例',
        value: getOptionLabel(
          parameters.aspectRatio ?? parameters.aspect_ratio ?? parameters.ratio,
          options.aspectRatio,
          '未设置',
        ),
      },
      {
        label: '时长',
        value:
          duration === '-1'
            ? getOptionLabel(duration, options.duration, '自动')
            : duration
              ? `${duration}s`
              : '未设置',
      },
    ];
  }
  return [
    { label: '音色', value: normalizeCurrentOptionValue(parameters.voice) || '未设置' },
    {
      label: '格式',
      value: normalizeCurrentOptionValue(parameters.response_format)?.toUpperCase() || '未设置',
    },
    {
      label: '语速',
      value:
        parameters.speed !== undefined && parameters.speed !== null
          ? `${parameters.speed}x`
          : '未设置',
    },
  ];
}
/** 从节点数据中读取媒体参数，并返回可独立修改的浅拷贝。 */
function readNodeMediaParameters(data: unknown): NodeMediaParameters {
  if (!data || typeof data !== 'object') return {};
  const candidate = (data as { parameters?: unknown }).parameters;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return {};
  return { ...(candidate as Record<string, unknown>) };
}

/** 先回读节点推理强度，再兼容原生 reasoning_effort 和旧 inferenceStrength 参数。 */
function readStoredInferenceStrength(
  data: AssetFlowNode['data'],
  parameters: NodeMediaParameters,
): string | undefined {
  return (
    normalizeCurrentOptionValue(
      data.inferenceStrength ?? parameters.reasoning_effort ?? parameters.inferenceStrength,
    ) || undefined
  );
}

/**
 * 用共享解析器区分图片 K 档与历史像素别名，不根据模型名或标签推算尺寸。
 * @returns 合法字段的解析值；无效字段留给完整参数校验展示错误，不隐藏原始节点数据。
 */
function readImageResolutionParameter(value: unknown): ImageOutputParameters | undefined {
  if (typeof value !== 'string' || !/^(?:[1-4]k|\d+x\d+|auto)$/i.test(value.trim()))
    return undefined;
  try {
    return resolveImageOutputParameters({ resolution: value });
  } catch (error) {
    if (!(error instanceof ImageOutputParameterError)) throw error;
    return undefined;
  }
}

/**
 * 兼容读取旧图片参数并返回完整像素；冲突数据优先使用旧 K 档帮助用户显式修复。
 * @param parameters 节点保存的原始图片参数。
 * @returns 可用于只读显示和编辑迁移的尺寸；完全无法解析时返回 undefined。
 */
function readCompatibleImageOutputParameters(
  parameters: NodeMediaParameters,
): ImageOutputParameters | undefined {
  try {
    return resolveImageOutputParameters(parameters);
  } catch (error) {
    if (!(error instanceof ImageOutputParameterError)) throw error;
  }
  const aspectRatio = normalizeCurrentOptionValue(
    parameters.aspectRatio ?? parameters.aspect_ratio ?? parameters.ratio,
  );
  for (const alias of ['resolution', ...imageQualityParameterAliases] as const) {
    const resolution = readImageResolutionParameter(parameters[alias])?.resolution;
    if (!resolution) continue;
    try {
      return resolveImageOutputParameters({
        resolution,
        ...(aspectRatio ? { aspectRatio } : {}),
      });
    } catch (error) {
      if (!(error instanceof ImageOutputParameterError)) throw error;
    }
  }
  for (const alias of imageSizeParameterAliases) {
    try {
      return resolveImageOutputParameters({ size: parameters[alias] });
    } catch (error) {
      if (!(error instanceof ImageOutputParameterError)) throw error;
    }
  }
  return undefined;
}

/** 从 quality 及兼容别名中读取真实供应商质量，旧 K 档不作为 quality 返回。 */
function readNativeImageQuality(parameters: NodeMediaParameters): string | undefined {
  for (const alias of imageQualityParameterAliases) {
    const value = parameters[alias];
    if (value === undefined) continue;
    try {
      const parsed = resolveImageOutputParameters({ [alias]: value });
      if (parsed.quality) return parsed.quality;
    } catch (error) {
      if (!(error instanceof ImageOutputParameterError)) throw error;
    }
  }
  return undefined;
}

/**
 * 把可转换的图片参数收敛为官方 size 与原生 quality，保留明确的自定义比例。
 * @param parameters 原始节点参数；函数不修改输入。
 * @returns 可直接保存的新参数对象；未知档位、字段和值以及自定义比例原样保留。
 * @throws ImageOutputParameterError 数值比例过于极端、无法换算有效像素时抛出。
 */
function canonicalImageParameters(parameters: NodeMediaParameters): NodeMediaParameters {
  const next = normalizeImageOutputParameters(parameters) as NodeMediaParameters;
  for (const alias of ['aspectRatio', 'aspect_ratio', 'ratio']) {
    const value = normalizeCurrentOptionValue(parameters[alias]);
    if (value && !aspectRatioOptions.some((option) => option.value === value))
      next[alias] = parameters[alias];
  }
  return next;
}

/** 按当前菜单比例和长边生成 16 px 对齐尺寸，并由共享解析器校验精确模型。 */
function imageSizeForRatio(
  longEdge: number,
  aspectRatio: string,
  modelAlias?: string,
): ImageOutputParameters | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(aspectRatio);
  const horizontal = Number(match?.[1]);
  const vertical = Number(match?.[2]);
  if (
    !Number.isSafeInteger(longEdge) ||
    longEdge <= 0 ||
    !Number.isFinite(horizontal) ||
    !Number.isFinite(vertical) ||
    horizontal <= 0 ||
    vertical <= 0
  )
    return undefined;
  const shortEdge =
    Math.round((longEdge * Math.min(horizontal, vertical)) / Math.max(horizontal, vertical) / 16) *
    16;
  if (!Number.isSafeInteger(shortEdge) || shortEdge <= 0) return undefined;
  const width = horizontal >= vertical ? longEdge : shortEdge;
  const height = horizontal >= vertical ? shortEdge : longEdge;
  try {
    return resolveImageOutputParameters({ size: `${width}x${height}` }, modelAlias);
  } catch (error) {
    if (!(error instanceof ImageOutputParameterError)) throw error;
    return undefined;
  }
}

/**
 * 按保存时相同的 16 px 对齐规则从像素反推菜单比例，不模糊匹配相邻自定义尺寸。
 * @param size 官方 WIDTHxHEIGHT 尺寸。
 * @returns 首个匹配的固定比例；自动或自定义比例返回 undefined。
 */
function imageAspectRatioForSize(size: string | undefined): string | undefined {
  if (!size || size === 'auto') return undefined;
  const match = /^(\d+)x(\d+)$/i.exec(size.trim());
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
    return undefined;
  for (const option of aspectRatioOptions) {
    const ratio = /^([0-9]+(?:\.[0-9]+)?):([0-9]+(?:\.[0-9]+)?)$/.exec(option.value);
    if (!ratio) continue;
    if (
      width * Number(ratio[2]) === height * Number(ratio[1]) ||
      imageSizeForRatio(Math.max(width, height), option.value)?.size === `${width}x${height}`
    )
      return option.value;
  }
  return undefined;
}

/** 将已保存档位或标准历史像素值映射为统一的 1K、2K、4K 显示。 */
function imageResolutionTierLabel(value: string): string | undefined {
  if (/^[124]k$/i.test(value)) return value.toUpperCase();
  const match = /^(\d+)x(\d+)$/i.exec(value);
  if (!match) return undefined;
  const longEdge = Math.max(Number(match[1]), Number(match[2]));
  const tier = new Map([
    [1024, '1K'],
    [2048, '2K'],
    [3840, '4K'],
  ]);
  return tier.get(longEdge);
}

function imageResolutionOptionValue(parameters: ImageOutputParameters | undefined): string {
  const resolution = normalizeCurrentOptionValue(parameters?.resolution);
  const size = normalizeCurrentOptionValue(parameters?.size);
  return (
    imageResolutionTierLabel(size) ?? (size || imageResolutionTierLabel(resolution) || resolution)
  );
}

function imageResolutionDisplayValue(
  parameters: ImageOutputParameters | undefined,
  issue: string | undefined,
): string {
  const optionValue = imageResolutionOptionValue(parameters);
  if (imageResolutionTierLabel(optionValue)) return imageResolutionTierLabel(optionValue)!;
  if (optionValue) return '其他';
  return issue ? '请修正参数' : '未设置';
}

/** 验证音频参数的可序列化格式，不依据目录限制音色、格式或倍率。 */
export function getAudioParameterIssue(parameters: NodeMediaParameters): string | undefined {
  if (parameters.voice !== undefined && typeof parameters.voice !== 'string')
    return '音色必须为字符串';
  if (parameters.response_format !== undefined && typeof parameters.response_format !== 'string')
    return '音频格式必须为字符串';
  if (
    parameters.speed !== undefined &&
    (typeof parameters.speed !== 'number' || !Number.isFinite(parameters.speed))
  )
    return '语速必须为有限数值';
  return undefined;
}

/** 常用格式、目录建议和已保存格式都可再次选择。 */
function getAudioFormatOptions(value: unknown, model?: ModelEntry): MediaOption[] {
  return ensureCurrentOption(getSupportedAudioFormatOptions(model), value, 'resolution');
}

/** 目录补充音频格式建议，不收窄用户选择。 */
function getSupportedAudioFormatOptions(model?: ModelEntry): MediaOption[] {
  const declared =
    readCapabilityOptions(
      getCapabilityRoots(model, 'audio'),
      [
        'response_format',
        'response_formats',
        'responseFormat',
        'responseFormats',
        'formats',
        'audioFormats',
        'audio_formats',
      ],
      'resolution',
    ) ?? [];
  return mergeOptions(AUDIO_FORMAT_OPTIONS, declared);
}

/** 将节点浮层挂到最近的模态窗口，非模态编辑器使用 body，避免画布裁切。 */
function nodePopupContainer(trigger: HTMLElement): HTMLElement {
  return trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body;
}

/**
 * 视频滑块提供 5–45 秒快捷编辑，输入框可保存其它秒数；适用范围交给上游。
 * 滑块仅展示参考起点，打开面板时不改写历史值、空值或自动时长。
 */
function VideoDurationControl({
  value,
  issue,
  inputDisabled,
  onChange,
}: {
  value: string;
  issue?: string;
  inputDisabled: boolean;
  onChange: (value: string) => void;
}) {
  const inputId = useId();
  const contentRef = useRef<HTMLDivElement>(null);
  const descriptionId = issue ? `${inputId}-hint ${inputId}-issue` : `${inputId}-hint`;
  const automatic = value === '-1';
  const sliderMin = VIDEO_DURATION_RANGE.min;
  const sliderMax = VIDEO_DURATION_RANGE.max;
  const sliderDefault = VIDEO_DURATION_RANGE.default;
  const selectionLabel = value === '' ? '未设置' : automatic ? '自动' : value + ' 秒';
  const seconds = Number(value);
  const fixedDuration = value !== '' && Number.isSafeInteger(seconds) && seconds > 0;
  const outsideSlider = fixedDuration && (seconds < sliderMin || seconds > sliderMax);
  const sliderValue = fixedDuration
    ? Math.min(sliderMax, Math.max(sliderMin, seconds))
    : sliderDefault;
  const hint =
    value === ''
      ? `未设置；滑块从 ${sliderDefault} 秒起，拖动后才保存。`
      : automatic
        ? '当前为自动时长；拖动后改用固定秒数。'
        : outsideSlider
          ? '已保存 ' + value + ' 秒，超出滑块范围；保留原值，拖动后才修改。'
          : '拖动或使用方向键调整，每次 1 秒。';
  return (
    <div
      role="group"
      aria-label="视频时长"
      className="node-quick-editor-duration-card"
      ref={(container) => {
        contentRef.current = container;
        // Slider 未提供描述与校验属性的透传接口，把它们放到实际可聚焦的手柄上。
        const handle = container?.querySelector<HTMLElement>('[role="slider"]');
        handle?.setAttribute('aria-invalid', String(Boolean(issue)));
        handle?.setAttribute('aria-describedby', descriptionId);
      }}
      onKeyDown={(event) => {
        // 滑杆方向键和输入键留在本组，Escape 交给生成参数面板。
        if (event.key !== 'Escape') event.stopPropagation();
      }}
    >
      <div className="node-quick-editor-duration-heading">
        <strong>视频时长</strong>
        <output htmlFor={inputId} aria-live="polite">
          {selectionLabel}
        </output>
        <Input
          type="number"
          step="any"
          aria-label="自定义时长（秒）"
          aria-invalid={Boolean(issue)}
          aria-describedby={descriptionId}
          value={value}
          disabled={inputDisabled}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
      </div>
      <div
        className="node-quick-editor-duration-range"
        onClickCapture={(event) => {
          // 点击历史值的参考圆点同样属于显式选择；轨道点击由 Slider 计算位置。
          if (
            !inputDisabled &&
            String(sliderValue) !== value &&
            (event.target as HTMLElement).closest('[role="slider"]')
          )
            onChange(String(sliderValue));
        }}
        onKeyDownCapture={(event) => {
          if (isImeKeyboardEvent(event)) {
            event.stopPropagation();
            return;
          }
          if (
            inputDisabled ||
            (fixedDuration && !outsideSlider) ||
            !(event.target as HTMLElement).closest('[role="slider"]')
          )
            return;
          // 参考值已在端点时 Slider 不触发 change，仍保存用户显式选中的端点。
          if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            event.stopPropagation();
            onChange(String(event.key === 'Home' ? sliderMin : sliderMax));
          }
        }}
      >
        <div className="node-quick-editor-duration-slider-wrap">
          <Slider
            id={inputId}
            min={sliderMin}
            max={sliderMax}
            step={1}
            value={sliderValue}
            tooltip={{ open: false }}
            ariaLabelForHandle="视频时长（秒）"
            ariaValueTextFormatterForHandle={() =>
              fixedDuration && !outsideSlider
                ? selectionLabel
                : selectionLabel + '，滑块参考起点 ' + sliderValue + ' 秒'
            }
            disabled={inputDisabled}
            onChange={(nextValue) => onChange(String(nextValue))}
            onChangeComplete={() => {
              if (!inputDisabled)
                contentRef.current
                  ?.querySelector<HTMLElement>('[role="slider"]')
                  ?.focus({ preventScroll: true });
            }}
          />
          <div className="node-quick-editor-duration-marks" role="presentation">
            {[12, 15, 30, 45]
              .filter((markSeconds) => markSeconds >= sliderMin && markSeconds <= sliderMax)
              .map((markSeconds) => {
                const span = sliderMax - sliderMin;
                const percent = span > 0 ? ((markSeconds - sliderMin) / span) * 100 : 0;
                const isSelected = fixedDuration && seconds === markSeconds;
                const isPassed = fixedDuration && !outsideSlider && seconds >= markSeconds;
                return (
                  <button
                    key={markSeconds}
                    type="button"
                    tabIndex={-1}
                    aria-label={`选择 ${markSeconds} 秒`}
                    aria-pressed={isSelected}
                    disabled={inputDisabled}
                    style={{ left: `${percent}%` }}
                    className={`node-quick-editor-duration-mark${isSelected ? ' is-selected' : ''}${isPassed ? ' is-passed' : ''}`}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={() => {
                      if (!inputDisabled) onChange(String(markSeconds));
                    }}
                  >
                    <span className="node-quick-editor-duration-mark-dot" aria-hidden="true" />
                    <span className="node-quick-editor-duration-mark-label">{markSeconds}</span>
                  </button>
                );
              })}
          </div>
        </div>
      </div>
      <div className="node-quick-editor-duration-hints">
        <span>
          {sliderMin}–{sliderMax} 秒 · 新建默认 {sliderDefault} 秒
        </span>
        <small id={inputId + '-hint'}>{hint}</small>
        {issue && (
          <small id={inputId + '-issue'} className="node-quick-editor-duration-issue" role="status">
            {issue}
          </small>
        )}
      </div>
      <div className="node-quick-editor-duration-actions">
        <Button
          type="button"
          variant="ghost"
          aria-label="自动时长"
          aria-pressed={automatic}
          disabled={inputDisabled}
          title="由模型根据输入决定时长"
          onClick={() => onChange('-1')}
        >
          自动时长
        </Button>
        <Button
          type="button"
          variant="ghost"
          disabled={inputDisabled || value === ''}
          title="删除显式时长参数，由上游处理未设置值"
          onClick={() => onChange('')}
        >
          清除时长
        </Button>
      </div>
    </div>
  );
}

/**
 * 在固定图标槽中等比绘制比例；未声明固定比例的选项使用虚线方框。
 * @param ratio 菜单声明的宽高比例，例如 `16 / 9`；无效或缺失时按方形绘制。
 * @returns 纯装饰图形，不提供交互，也不修改节点参数。
 */
function AspectRatioPreview({ ratio }: { ratio?: string }) {
  const [horizontal, vertical] = (ratio ?? '1 / 1').split('/').map(Number);
  const aspect =
    Number.isFinite(horizontal) && horizontal > 0 && Number.isFinite(vertical) && vertical > 0
      ? horizontal / vertical
      : 1;
  const width = Math.min(40, 28 * aspect);
  const height = Math.min(28, 40 / aspect);
  return (
    <span className="node-quick-editor-aspect-icon" aria-hidden="true">
      <svg
        className={['node-quick-editor-aspect-preview', !ratio && 'is-default']
          .filter(Boolean)
          .join(' ')}
        viewBox="0 0 44 32"
      >
        <rect
          x={(44 - width) / 2}
          y={(32 - height) / 2}
          width={width}
          height={height}
          rx={2}
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </span>
  );
}

/** 只滚动当前菜单。offsetTop 使用实际网格位置，不受弹层缩放动画影响。 */
function centerSelectedModel(container: HTMLElement) {
  const option = container.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
  const holder = option?.closest<HTMLElement>('.ant-select-dropdown-list-holder');
  if (!option || !holder || holder.scrollHeight <= holder.clientHeight) return;
  // 超高的选项优先显示顶部名称，首尾项由浏览器限制在滚动范围内。
  holder.scrollTop =
    option.offsetTop - Math.max(0, (holder.clientHeight - option.offsetHeight) / 2);
}

/** 保留参数短枚举、模型分组和未设置语义；选项导航与焦点由 Ant Design 处理。 */
export function NodeParameterSelect({
  label,
  value,
  options,
  onChange,
  className,
  disabled,
  placement = 'topLeft',
  optionLayout = 'list',
  showOptionValue = false,
  showAllInitialOptions = false,
  searchable = false,
  groupFilterable = false,
  placeholder = '未设置',
  searchPlaceholder = '搜索选项...',
  onOpenChange,
}: {
  label: string;
  value?: string;
  options: QuickOption[];
  onChange: (value: string) => void;
  className?: string;
  disabled?: boolean;
  placement?: SelectProps<string>['placement'];
  optionLayout?: 'list' | 'grid' | 'two-column';
  /** 推理档位等枚举同时展示原始请求值，保留已有可访问名称。 */
  showOptionValue?: boolean;
  showAllInitialOptions?: boolean;
  /** 下拉面板顶部显示搜索框，方便长模型列表快速过滤。 */
  searchable?: boolean;
  /** 在搜索框旁展示分组筛选下拉，默认全部。 */
  groupFilterable?: boolean;
  /** 未选中任何项时展示的占位文案。 */
  placeholder?: string;
  searchPlaceholder?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const selectId = useId();
  const priceUnit = useWorkspacePreferences((state) => state.canvasPriceUnit);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGroup, setSelectedGroup] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('');
  const [searchScopedCategory, setSearchScopedCategory] = useState('');
  const [selectOpen, setSelectOpen] = useState(false);
  const activeOptionRef = useRef<{ value: string; query: string; group: string } | null>(null);
  const [hoveredOptionValue, setHoveredOptionValue] = useState<string | undefined>(undefined);
  const [popoverAlignLeft, setPopoverAlignLeft] = useState(false);
  const popupShellRef = useRef<HTMLDivElement | null>(null);
  // rc-select 打开时还会异步按单列累计高度滚动。仅在用户接手前校正这次滚动。
  const openingModelMenu = useRef(false);
  const stopModelAlignment = () => {
    openingModelMenu.current = false;
  };
  const attachPopupShell = useCallback(
    (container: HTMLDivElement | null) => {
      popupShellRef.current = container;
      if (!container) return;
      // 列表可能延后挂载。搜索和分组切换只更新新列表的可访问名称，不抢回滚动位置。
      let initialList = selectOpen;
      const syncListbox = () => {
        const list = container.querySelector<HTMLElement>('[role="listbox"]');
        if (!list) return;
        list.setAttribute('aria-label', `${label}选项`);
        if (initialList && openingModelMenu.current) centerSelectedModel(list);
        initialList = false;
      };
      const observer = new MutationObserver(syncListbox);
      observer.observe(container, { childList: true, subtree: true });
      syncListbox();
      return () => observer.disconnect();
    },
    [label, selectOpen],
  );
  const updateHoveredOption = (nextValue?: string) => {
    setHoveredOptionValue(nextValue);
    if (nextValue && popupShellRef.current) {
      const rect = popupShellRef.current.getBoundingClientRect();
      if (rect.width > 0) {
        setPopoverAlignLeft(rect.right + 284 > window.innerWidth);
      }
    }
  };
  const selected = options.find((option) => option.value === value);
  const hoveredOption = hoveredOptionValue
    ? options.find((option) => option.value === hoveredOptionValue)
    : undefined;
  const hoveredPricing = hoveredOption?.pricingSummary;
  const selectionLabel = selected
    ? [selected.label, selected.maintenance ? '维护中' : undefined, selected.trailingLabel]
        .filter(Boolean)
        .join(' · ')
    : placeholder;
  const entries = options.map((option) => ({
    ...option,
    title: option.description ? option.label + ' · ' + option.description : option.label,
    'aria-label': [option.label, option.description, option.trailingLabel]
      .filter(Boolean)
      .join(' '),
  }));
  const filterGroups = groupFilterable
    ? [
        ...new Set(
          options
            .map((option) => option.filterGroup?.trim())
            .filter((group): group is string => Boolean(group)),
        ),
      ]
    : [];
  const effectiveGroup = selectedGroup && filterGroups.includes(selectedGroup) ? selectedGroup : '';
  const normalizedQuery = searchable ? searchQuery.trim().toLowerCase() : '';
  const groupFilteredEntries = effectiveGroup
    ? entries.filter((option) => option.filterGroup?.trim() === effectiveGroup)
    : entries;
  const visibleEntries = normalizedQuery
    ? groupFilteredEntries.filter((option) =>
        [
          option.label,
          option.searchText,
          option.description,
          option.modelDescription,
          option.trailingLabel,
          option.groupLabel,
          option.filterGroup,
          ...(option.categoryLabels ?? []),
        ]
          .filter(Boolean)
          .some((field) => field!.toLowerCase().includes(normalizedQuery)),
      )
    : groupFilteredEntries;
  const isMasterDetail = optionLayout === 'two-column';
  const ALL_RESULTS_CATEGORY = '__all__';
  const optionCategories = (option: QuickOption): string[] =>
    option.categoryLabels?.length ? option.categoryLabels : [option.groupLabel ?? '全部模型'];
  const masterDetailCategories = (() => {
    if (!isMasterDetail) return [] as Array<{ key: string; label: string; count: number }>;
    const counts = new Map<string, number>();
    for (const option of visibleEntries) {
      for (const category of optionCategories(option)) {
        counts.set(category, (counts.get(category) ?? 0) + 1);
      }
    }
    const orderedLabels = sortCategoryLabels(counts.keys());
    const tabs = orderedLabels.map((category) => ({
      key: category,
      label: category,
      count: counts.get(category) ?? 0,
    }));
    if (normalizedQuery) {
      return [
        { key: ALL_RESULTS_CATEGORY, label: '全部结果', count: visibleEntries.length },
        ...tabs,
      ];
    }
    return tabs;
  })();
  const masterDetailCategoryKeys = masterDetailCategories.map((tab) => tab.key);
  const selectedOptionCategories = selected
    ? optionCategories(entries.find((option) => option.value === selected.value) ?? selected)
    : [];
  const defaultCategory = (() => {
    if (!isMasterDetail || masterDetailCategories.length === 0) return '';
    if (normalizedQuery) return ALL_RESULTS_CATEGORY;
    if (
      selectedOptionCategories.includes(RECOMMENDED_CATEGORY_LABEL) &&
      masterDetailCategoryKeys.includes(RECOMMENDED_CATEGORY_LABEL)
    ) {
      return RECOMMENDED_CATEGORY_LABEL;
    }
    const SAVED_MISSING_CATEGORY = '已保存模型';
    const firstSelectedCategory = selectedOptionCategories.find(
      (category) =>
        masterDetailCategoryKeys.includes(category) &&
        (category !== SAVED_MISSING_CATEGORY || masterDetailCategoryKeys.length === 1),
    );
    const firstAvailableCategory =
      masterDetailCategoryKeys.find((category) => category !== SAVED_MISSING_CATEGORY) ??
      masterDetailCategories[0]!.key;
    return firstSelectedCategory ?? firstAvailableCategory;
  })();
  const effectiveCategory = isMasterDetail
    ? normalizedQuery
      ? searchScopedCategory && masterDetailCategoryKeys.includes(searchScopedCategory)
        ? searchScopedCategory
        : ALL_RESULTS_CATEGORY
      : selectedCategory && masterDetailCategoryKeys.includes(selectedCategory)
        ? selectedCategory
        : defaultCategory
    : '';
  const paneEntries = isMasterDetail
    ? effectiveCategory === ALL_RESULTS_CATEGORY ||
      !effectiveCategory ||
      (showAllInitialOptions && !selectedCategory && !searchScopedCategory)
      ? visibleEntries
      : visibleEntries.filter((option) => optionCategories(option).includes(effectiveCategory))
    : visibleEntries;
  const grouped = isMasterDetail
    ? paneEntries
    : visibleEntries.some((option) => option.groupLabel)
      ? [...new Set(visibleEntries.map((option) => option.groupLabel))].flatMap<
          NonNullable<SelectProps<string>['options']>[number]
        >((group) =>
          group
            ? [
                {
                  label: group,
                  options: visibleEntries.filter((option) => option.groupLabel === group),
                },
              ]
            : visibleEntries.filter((option) => !option.groupLabel),
        )
      : visibleEntries;
  /** rc-select 锁定打开状态下的 flattenOptions；只重挂选项菜单，保留搜索框焦点。 */
  const menuKey = JSON.stringify([normalizedQuery, effectiveGroup, effectiveCategory]);
  const selectOption = (nextValue: string) => {
    if (searchable) {
      setSearchQuery('');
      setSelectOpen(false);
    }
    if (groupFilterable) setSelectedGroup('');
    setSelectedCategory('');
    setSearchScopedCategory('');
    activeOptionRef.current = null;
    setHoveredOptionValue(undefined);
    onOpenChange?.(false);
    onChange(nextValue);
  };
  return (
    <div
      className={['node-parameter-select', 'compact-select', className].filter(Boolean).join(' ')}
      onKeyDownCapture={stopModelAlignment}
      onPointerDownCapture={stopModelAlignment}
      onWheelCapture={stopModelAlignment}
    >
      <span className="compact-select-label">{label}</span>
      <Select<string>
        id={selectId}
        open={searchable ? selectOpen : undefined}
        aria-label={label + '：' + selectionLabel}
        value={selected?.value}
        placeholder={placeholder}
        disabled={disabled || !options.some((option) => !option.disabled)}
        options={grouped}
        onSelect={selectOption}
        onPopupScroll={(event) => {
          if (openingModelMenu.current) centerSelectedModel(event.currentTarget);
        }}
        onOpenChange={(nextOpen) => {
          openingModelMenu.current = nextOpen && searchable && Boolean(selected);
          if (searchable) setSelectOpen(nextOpen);
          onOpenChange?.(nextOpen);
          if (!nextOpen) {
            if (searchable) setSearchQuery('');
            if (groupFilterable) setSelectedGroup('');
            setSelectedCategory('');
            setSearchScopedCategory('');
            activeOptionRef.current = null;
            setHoveredOptionValue(undefined);
          }
        }}
        onActive={(nextValue) => {
          activeOptionRef.current = nextValue
            ? { value: nextValue, query: normalizedQuery, group: effectiveGroup }
            : null;
          updateHoveredOption(nextValue);
        }}
        notFoundContent={
          searchable && (normalizedQuery || effectiveGroup) ? '未找到匹配模型' : undefined
        }
        virtual={false}
        listHeight={optionLayout === 'two-column' ? 360 : undefined}
        styles={{
          popup: { root: { pointerEvents: 'auto' } },
        }}
        placement={placement}
        getPopupContainer={nodePopupContainer}
        popupMatchSelectWidth={false}
        classNames={{
          popup: {
            root:
              optionLayout === 'two-column'
                ? 'node-parameter-options node-parameter-options-two-col node-model-options'
                : 'node-parameter-options',
            list:
              optionLayout === 'grid'
                ? 'node-parameter-grid'
                : optionLayout === 'two-column'
                  ? 'node-parameter-two-col'
                  : undefined,
          },
        }}
        labelRender={() => selectionLabel}
        popupRender={(menu) => (
          <div
            className="node-parameter-popup-shell"
            onMouseLeave={() => setHoveredOptionValue(undefined)}
            ref={attachPopupShell}
          >
            {searchable && (
              <div
                className="node-parameter-search"
                onMouseDown={(event) => event.stopPropagation()}
              >
                <div className="node-parameter-search-field">
                  <Search size={13} aria-hidden="true" className="node-parameter-search-icon" />
                  <Input
                    aria-label={`搜索${label}`}
                    value={searchQuery}
                    placeholder={searchPlaceholder}
                    onChange={(event) => {
                      setSearchQuery(event.currentTarget.value);
                      setSearchScopedCategory('');
                    }}
                    onKeyDown={(event) => {
                      if (isImeKeyboardEvent(event)) {
                        event.stopPropagation();
                        return;
                      }
                      if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        setSearchQuery('');
                        if (groupFilterable) setSelectedGroup('');
                        setSelectedCategory('');
                        setSearchScopedCategory('');
                        activeOptionRef.current = null;
                        setHoveredOptionValue(undefined);
                        setSelectOpen(false);
                        onOpenChange?.(false);
                        return;
                      }
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        event.stopPropagation();
                        const activeOption = activeOptionRef.current;
                        const nextOption =
                          activeOption?.query === normalizedQuery &&
                          activeOption.group === effectiveGroup
                            ? paneEntries.find(
                                (option) => option.value === activeOption.value && !option.disabled,
                              )
                            : undefined;
                        const firstAvailableOption = paneEntries.find((option) => !option.disabled);
                        const option = nextOption ?? firstAvailableOption;
                        if (option) selectOption(option.value);
                        return;
                      }
                      event.stopPropagation();
                    }}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      className="node-parameter-search-clear"
                      aria-label="清空搜索"
                      onClick={() => {
                        setSearchQuery('');
                        setSearchScopedCategory('');
                      }}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {groupFilterable && filterGroups.length > 0 && (
                  <select
                    className="node-parameter-group-filter"
                    aria-label={`按分组筛选${label}`}
                    value={effectiveGroup}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      if (event.key !== 'Escape') event.stopPropagation();
                    }}
                    onChange={(event) => {
                      setSelectedGroup(event.currentTarget.value);
                      setSelectedCategory('');
                      setSearchScopedCategory('');
                      setHoveredOptionValue(undefined);
                    }}
                  >
                    <option value="">全部</option>
                    {filterGroups.map((group) => (
                      <option key={group} value={group}>
                        {group}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
            {isMasterDetail && masterDetailCategories.length > 0 ? (
              <div className="node-parameter-master-detail-body">
                <div
                  className="node-parameter-category-list"
                  role="tablist"
                  aria-label={`${label}分类`}
                  onMouseDown={(event) => event.stopPropagation()}
                >
                  {masterDetailCategories.map((category) => {
                    const active = category.key === effectiveCategory;
                    return (
                      <button
                        key={category.key}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={['node-parameter-category-item', active ? 'is-active' : '']
                          .filter(Boolean)
                          .join(' ')}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                        }}
                        onClick={() => {
                          if (normalizedQuery) setSearchScopedCategory(category.key);
                          else setSelectedCategory(category.key);
                          setHoveredOptionValue(undefined);
                        }}
                      >
                        <span className="node-parameter-category-label">{category.label}</span>
                        <span className="node-parameter-category-count">{category.count}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="node-parameter-model-pane">
                  {searchable && isValidElement(menu) ? cloneElement(menu, { key: menuKey }) : menu}
                </div>
              </div>
            ) : searchable && isValidElement(menu) ? (
              cloneElement(menu, { key: menuKey })
            ) : (
              menu
            )}
            {hoveredOption && hoveredPricing && (
              <aside
                className={['node-parameter-price-popover', popoverAlignLeft && 'is-align-left']
                  .filter(Boolean)
                  .join(' ')}
                role="tooltip"
                aria-label={`${hoveredOption.label} 价格详情`}
                onMouseDown={(event) => event.stopPropagation()}
              >
                <div className="node-parameter-price-popover-head">
                  <div className="node-parameter-price-popover-title-wrap">
                    <strong className="node-parameter-price-popover-name">
                      {hoveredOption.label}
                    </strong>
                    {hoveredOption.recommended && (
                      <span className="node-parameter-recommended-badge">
                        <ThumbsUp size={10} aria-hidden="true" />
                        优先推荐
                      </span>
                    )}
                    {hoveredOption.maintenance && (
                      <span className="node-parameter-maintenance-badge">维护中</span>
                    )}
                  </div>
                  <span className="node-parameter-price-mode">{hoveredPricing.billingMode}</span>
                </div>
                {hoveredOption.trailingLabel && (
                  <div className="node-parameter-price-group">
                    所属分组：{hoveredOption.trailingLabel}
                  </div>
                )}
                {hoveredOption.modelDescription && (
                  <p className="node-parameter-price-note">{hoveredOption.modelDescription}</p>
                )}
                {hoveredOption.metrics1h && hoveredOption.metrics1h.requestCount > 0 && (
                  <div className="node-parameter-price-tier">
                    <span>近1小时 · {hoveredOption.metrics1h.requestCount}条</span>
                    <strong
                      className={[
                        'node-parameter-metric-rate',
                        modelSuccessRateTone(hoveredOption.metrics1h.successRate),
                      ].join(' ')}
                    >
                      成功率 {formatModelSuccessRate(hoveredOption.metrics1h.successRate)}
                      {hoveredOption.metrics1h.avgLatencyMs > 0
                        ? ` · ${formatModelLatency(hoveredOption.metrics1h.avgLatencyMs)}`
                        : ''}
                    </strong>
                  </div>
                )}
                <div className="node-parameter-price-headline">
                  {formatCanvasPrice(hoveredPricing.headline, priceUnit)}
                </div>
                {hoveredPricing.tiers && hoveredPricing.tiers.length > 0 && (
                  <div className="node-parameter-price-tiers">
                    {hoveredPricing.tiers.map((tier) => (
                      <div key={tier.label} className="node-parameter-price-tier">
                        <span>{tier.label}</span>
                        <strong>{formatCanvasPrice(tier.price, priceUnit)}</strong>
                      </div>
                    ))}
                  </div>
                )}
                {hoveredPricing.note && (
                  <p className="node-parameter-price-note">
                    {formatCanvasPrice(hoveredPricing.note, priceUnit)}
                  </p>
                )}
              </aside>
            )}
          </div>
        )}
        optionRender={(option) => (
          <span
            className={[
              'node-parameter-option',
              option.data.recommended && !option.data.maintenance
                ? 'node-parameter-option-recommended'
                : '',
              option.data.maintenance ? 'node-parameter-option-maintenance' : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onMouseEnter={() => {
              const optionValue =
                typeof option.data.value === 'string' ? option.data.value : undefined;
              if (optionValue && option.data.pricingSummary) updateHoveredOption(optionValue);
              else updateHoveredOption(undefined);
            }}
          >
            <span className="node-quick-editor-option-copy">
              <span className="node-parameter-option-title">
                <strong>{option.data.label}</strong>
                {option.data.recommended && (
                  <span className="node-parameter-recommended-badge">
                    <ThumbsUp size={10} aria-hidden="true" />
                    优先推荐
                  </span>
                )}
                {option.data.maintenance && (
                  <span className="node-parameter-maintenance-badge">维护中</span>
                )}
                {isMasterDetail &&
                  option.data.trailingLabel &&
                  (option.data.trailingLabel !== effectiveCategory ||
                    (showAllInitialOptions && !selectedCategory && !searchScopedCategory)) && (
                    <span className="node-parameter-group-pill">{option.data.trailingLabel}</span>
                  )}
              </span>
              {showOptionValue && option.data.value !== option.data.label && (
                <small>
                  <code>{option.data.value}</code>
                </small>
              )}
              {(option.data.modelDescription ?? option.data.description) && (
                <small className="node-parameter-option-desc">
                  {option.data.modelDescription ?? option.data.description}
                </small>
              )}
              {option.data.metrics1h && option.data.metrics1h.requestCount > 0 && (
                <span className="node-parameter-option-metrics">
                  <span>1h {option.data.metrics1h.requestCount}条</span>
                  <span
                    className={[
                      'node-parameter-metric-rate',
                      modelSuccessRateTone(option.data.metrics1h.successRate),
                    ].join(' ')}
                  >
                    成功率 {formatModelSuccessRate(option.data.metrics1h.successRate)}
                  </span>
                  {option.data.metrics1h.avgLatencyMs > 0 && (
                    <span>均耗时 {formatModelLatency(option.data.metrics1h.avgLatencyMs)}</span>
                  )}
                </span>
              )}
            </span>
            {option.data.pricingSummary?.compact && (
              <span className="node-parameter-option-compact-price">
                {formatCanvasPrice(option.data.pricingSummary.compact, priceUnit)}
              </span>
            )}
          </span>
        )}
      />
    </div>
  );
}

/** 短枚举直接点选。旧值未匹配时只显示状态，不代选或写回档位。 */
function ParameterButtonGroup<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; description?: string; disabled?: boolean }[];
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div className="node-parameter-choices" role="group" aria-label={label}>
      <strong>{label}</strong>
      {!options.some((option) => option.value === value) && (
        <span>{value ? '其他' : '未设置'}</span>
      )}
      <div className="node-parameter-choice-buttons">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-label={option.label}
            aria-pressed={option.value === value}
            disabled={disabled || option.disabled}
            onClick={() => onChange(option.value)}
          >
            {option.label}
            {option.description && <small>{option.description}</small>}
          </button>
        ))}
      </div>
    </div>
  );
}

/** 比例直接在生成参数内点选。 */
function AspectRatioButtons({
  label,
  value,
  options,
  midjourney,
  disabled,
  onChange,
}: {
  label: string;
  value?: string;
  options: MediaOption[];
  midjourney: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const selected = value || (midjourney ? 'auto' : '');
  return (
    <div className="node-parameter-ratios">
      <strong>{midjourney ? '比例' : label}</strong>
      <div className="node-parameter-ratio-buttons" role="group" aria-label={label}>
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-label={option.label}
            aria-pressed={selected === option.value}
            autoFocus={midjourney && selected === option.value}
            disabled={disabled || option.disabled}
            title={option.description}
            onClick={() => onChange(option.value)}
          >
            <AspectRatioPreview ratio={option.previewAspectRatio} />
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * 新建节点或显式选择模型时补齐编辑默认值，已有参数及未知字段始终保留。
 * 图片尺寸和 quality 由用户明确选择；目录只提供建议，历史节点加载不调用此函数。
 */
export function applyNodeGenerationDefaults(
  data: AssetFlowNode['data'],
  model: ModelEntry | undefined,
): AssetFlowNode['data'] {
  const mediaType = data.mediaType;
  if (mediaType === 'video' && isVideoUpscaleModel(data.modelAlias ?? model?.id)) {
    return { ...data, videoMode: 'omni_reference' };
  }
  const parameters = readNodeMediaParameters(data);
  // MJ 版本之间保留已有设置，切换出 MJ 图片生成时才清除专属参数。
  if (
    parameters.midjourney !== undefined &&
    (mediaType !== 'image' ||
      data.mode !== 'generate' ||
      !isMidjourneyModel(data.modelAlias ?? model?.id))
  ) {
    delete parameters.midjourney;
  }
  if (
    parameters.midjourneyOperation !== undefined &&
    (mediaType !== 'image' ||
      data.mode !== 'generate' ||
      !midjourneyModelAction(data.modelAlias ?? model?.id, model?.capabilities))
  ) {
    delete parameters.midjourneyOperation;
  }
  if (data.videoRecreationDraft || data.videoRecreation) return { ...data, parameters };
  if (
    mediaType === 'video' &&
    parameters.duration === undefined &&
    parameters.seconds === undefined &&
    parameters.durationSeconds === undefined
  )
    parameters.duration = VIDEO_DURATION_RANGE.default;
  if (!model) return { ...data, parameters };
  const options = getMediaOptions(model, mediaType, {}, false, model.id);
  if (mediaType === 'video') {
    for (const field of ['resolution', 'aspectRatio'] as const) {
      const aliases =
        field === 'resolution'
          ? ['resolution', 'video_resolution', 'videoResolution', 'size']
          : ['aspectRatio', 'aspect_ratio', 'ratio'];
      if (aliases.some((alias) => parameters[alias] !== undefined)) continue;
      const value = firstAvailableOption(options[field]);
      if (value !== undefined) parameters[field] = value;
    }
  }
  if (mediaType === 'audio' && parameters.response_format === undefined) {
    const format = firstAvailableOption(getSupportedAudioFormatOptions(model));
    if (format !== undefined) parameters.response_format = format;
  }
  const inferenceStrength =
    readStoredInferenceStrength(data, parameters) ??
    preferredInferenceStrength(getInferenceStrengthOptions(model, mediaType, model.id, undefined));
  return { ...data, parameters, ...(inferenceStrength === undefined ? {} : { inferenceStrength }) };
}

/** 只从可用档位选择 high，其次中文标签“高”，最后目录首项；空目录不造值。 */
function preferredInferenceStrength(options: readonly MediaOption[]): string | undefined {
  const available = options.filter((option) => !option.disabled && option.value.trim());
  return (
    available.find((option) => option.value === 'high') ??
    available.find((option) => option.label.trim() === '高') ??
    available[0]
  )?.value;
}

/** 排除空占位和禁用项后返回第一项；没有选项时返回 undefined。 */
function firstAvailableOption(options: readonly MediaOption[]): string | undefined {
  return options.find((option) => !option.disabled && option.value.trim())?.value;
}

/**
 * 从画布已有同类型操作节点取出最近一次的模型与参数，供新建节点沿用。
 * @param nodes 当前画布节点，后创建的节点优先。
 * @param mediaType 新建节点的媒体类型。
 * @param mode 新建节点的操作模式。
 * 图片参数在新建副本中规范为官方 size 与真实 quality，并保留自定义比例；旧源节点保持不变。
 * @returns 最近同类型节点的模型、凭据、参数和推理强度；没有可沿用节点时返回 undefined。
 * @throws ImageOutputParameterError 历史图片参数冲突或非法时阻止创建不确定的新副本。
 */
export function resolvePreviousOperationSeed(
  nodes: readonly AssetFlowNode[],
  mediaType: AssetFlowNode['data']['mediaType'],
  mode: Exclude<AssetFlowNode['data']['mode'], 'source'>,
):
  | Pick<AssetFlowNode['data'], 'modelAlias' | 'credentialId' | 'parameters' | 'inferenceStrength'>
  | undefined {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const data = nodes[index]?.data;
    if (!data || data.mediaType !== mediaType || data.mode !== mode) continue;
    const storedParameters = readNodeMediaParameters(data);
    const parameters =
      mediaType === 'image' ? canonicalImageParameters(storedParameters) : storedParameters;
    return {
      ...(data.modelAlias ? { modelAlias: data.modelAlias } : {}),
      ...(data.credentialId ? { credentialId: data.credentialId } : {}),
      ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
      ...(data.inferenceStrength ? { inferenceStrength: data.inferenceStrength } : {}),
    };
  }
  return undefined;
}

/** 合并建议选项并保持首见顺序；目录禁用标记不构成 Canvas 的能力门禁。 */
function mergeOptions(...sources: readonly MediaOption[][]): MediaOption[] {
  const seen = new Set<string>();
  return sources.flatMap((source) =>
    source.flatMap(({ disabled: _disabled, ...option }) => {
      if (seen.has(option.value)) return [];
      seen.add(option.value);
      return [option];
    }),
  );
}

/** 仅 2K、4K 忽略大小写。显示统一大写，写入保留目录首个声明的拼写。 */
function resolveVideoResolutionValue(value: string, options: MediaOption[]): string {
  if (!/^[24]k$/i.test(value)) return value;
  const key = value.toLowerCase();
  return options.find((option) => option.value.toLowerCase() === key)?.value ?? key;
}

function getVideoResolutionOptions(
  declared: MediaOption[],
  current: string,
  includeCommon: boolean,
) {
  const choices = new Map<string, MediaOption>();
  for (const option of declared) {
    if (hiddenVideoResolutionPattern.test(option.value)) continue;
    const isK = /^[24]k$/i.test(option.value);
    const key = isK ? option.value.toLowerCase() : option.value;
    if (!choices.has(key)) {
      choices.set(key, isK ? { ...option, label: key.toUpperCase() } : option);
    }
  }
  // 新节点仅按目录原顺序选默认值，不从常用按钮推断。
  if (!includeCommon) return [...choices.values()];
  const common = commonVideoResolutions.map(
    (value) =>
      choices.get(value) ?? { value, label: value.endsWith('k') ? value.toUpperCase() : value },
  );
  const options = mergeOptions(common, [...choices.values()]);
  // 旧档位保留原值，2160p 不转换为 4K。
  return hiddenVideoResolutionPattern.test(current)
    ? options
    : ensureCurrentOption(options, resolveVideoResolutionValue(current, options), 'resolution');
}

/** 目录提供建议，常用选项和已保存参数始终可以发送给上游。 */
function getMediaOptions(
  model: ModelEntry | undefined,
  mediaType: AssetFlowNode['data']['mediaType'],
  parameters: NodeMediaParameters,
  allowLegacyFallback = true,
  modelAlias?: string,
) {
  const roots = getCapabilityRoots(model, mediaType),
    resolvedModelAlias = modelAlias ?? model?.id;
  const isGeminiImage = mediaType === 'image' && isGeminiChatImageModel(resolvedModelAlias);
  const declaredQuality =
    readCapabilityOptions(
      roots,
      ['quality', 'qualities', 'imageQuality', 'image_quality'],
      'quality',
    ) ?? [];
  const nativeQuality = declaredQuality.filter(
    (option) => !readImageResolutionParameter(option.value)?.resolution,
  );
  const declaredRatios =
    readCapabilityOptions(
      roots,
      ['aspectRatio', 'aspectRatios', 'aspect_ratio', 'aspect_ratios', 'ratios'],
      'aspectRatio',
    ) ?? [];
  const compatibleImageOutput =
    mediaType === 'image' ? readCompatibleImageOutputParameters(parameters) : undefined;
  const imageAspectRatioValue =
    normalizeCurrentOptionValue(
      parameters.aspectRatio ?? parameters.aspect_ratio ?? parameters.ratio,
    ) || imageAspectRatioForSize(compatibleImageOutput?.size);
  const imageResolutionValue = imageResolutionOptionValue(compatibleImageOutput);
  const storedVideoResolution = normalizeCurrentOptionValue(
    parameters.resolution ?? parameters.video_resolution ?? parameters.videoResolution,
  );
  const resolution =
    mediaType === 'image'
      ? imageResolutionTiers
      : getVideoResolutionOptions(
          readCapabilityOptions(
            roots,
            [
              'resolution',
              'resolutions',
              'videoResolution',
              'video_resolution',
              'quality',
              'qualities',
            ],
            'resolution',
          ) ?? [],
          storedVideoResolution,
          allowLegacyFallback,
        );
  const aspectRatio = ensureCurrentOption(
    mergeOptions(
      declaredRatios,
      allowLegacyFallback
        ? [
            ...(mediaType === 'video' ? [adaptiveVideoAspectRatioOption] : []),
            ...aspectRatioOptions,
          ]
        : [],
    ),
    mediaType === 'image'
      ? imageAspectRatioValue
      : (parameters.aspectRatio ?? parameters.aspect_ratio ?? parameters.ratio),
    'aspectRatio',
  );
  const duration = ensureCurrentOption(
    mergeOptions(
      readCapabilityOptions(
        roots,
        ['duration', 'durations', 'seconds', 'durationSeconds', 'duration_seconds'],
        'duration',
      ) ?? [],
      allowLegacyFallback
        ? [
            automaticVideoDurationOption,
            ...[4, 8, 12, 15, 20].map((value) => ({
              value: String(value),
              label: String(value),
              description: '秒',
            })),
          ]
        : [],
    ),
    parameters.duration ?? parameters.seconds ?? parameters.durationSeconds,
    'duration',
  );
  const quality = ensureCurrentOption(nativeQuality, readNativeImageQuality(parameters), 'quality');
  return {
    quality,
    videoResolutionSupported: true,
    videoResolutionValue: resolveVideoResolutionValue(storedVideoResolution, resolution),
    resolution,
    aspectRatio,
    duration,
    imageResolutionValue,
    imageAspectRatioValue,
    hasNativeImageQuality: !isGeminiImage && quality.length > 0,
  };
}

/**
 * 从当前模型能力中读取推理强度的原始标识。
 *
 * 模型目录没有统一字段名：有的使用 `reasoning_effort`，有的使用
 * `thinking.levels` 或 `supported_reasoning_efforts`。这里按常见别名和
 * 嵌套结构读取；找不到声明时，对 GPT-5.6 系列和尚未绑定模型的文字
 * 节点显示截图约定的六档菜单，其它模型只保留节点中已经保存的当前值。
 */
function getInferenceStrengthOptions(
  model: ModelEntry | undefined,
  mediaType: AssetFlowNode['data']['mediaType'],
  modelAlias: string,
  currentValue: unknown,
): QuickOption[] {
  const roots = getCapabilityRoots(model, mediaType);
  const normalizedModelAlias = (modelAlias.trim() || model?.id || '').toLowerCase();
  const supportsGpt56Fallback =
    mediaType === 'text' && (!normalizedModelAlias || isGpt56TextModelAlias(normalizedModelAlias));
  const aliases = [
    'inferenceStrength',
    'inferenceStrengths',
    'inference_strength',
    'inference_strengths',
    'reasoningEffort',
    'reasoningEffortOptions',
    'reasoningEfforts',
    'reasoning_effort',
    'reasoning_effort_options',
    'reasoning_efforts',
    'supportedReasoningEfforts',
    'supported_reasoning_efforts',
    'reasoningLevels',
    'reasoning_levels',
    'thinkingLevels',
    'thinking_levels',
    'reasoning',
    'thinking',
    'inference',
    'effortLevels',
    'effort_levels',
    'effort',
    'efforts',
  ];
  const declared = readCapabilityOptions(roots, aliases, 'inferenceStrength');
  if (declared?.length === 0) return ensureCurrentOption([], currentValue, 'inferenceStrength');
  if (declared && declared.length > 0) {
    if (
      supportsGpt56Fallback &&
      (isLowOnlyInferenceOptions(declared) || isLegacyGpt56InferenceOptions(declared))
    ) {
      return ensureCurrentOption(
        GPT_56_REASONING_EFFORTS.map((value) => createInferenceOption(value)),
        currentValue,
        'inferenceStrength',
      );
    }
    return ensureCurrentOption(
      localizeInferenceOptions(declared),
      currentValue,
      'inferenceStrength',
    );
  }
  const nested = readNestedInferenceOptions(roots);
  if (nested.length > 0) {
    if (
      supportsGpt56Fallback &&
      (isLowOnlyInferenceOptions(nested) || isLegacyGpt56InferenceOptions(nested))
    ) {
      return ensureCurrentOption(
        GPT_56_REASONING_EFFORTS.map((value) => createInferenceOption(value)),
        currentValue,
        'inferenceStrength',
      );
    }
    return ensureCurrentOption(localizeInferenceOptions(nested), currentValue, 'inferenceStrength');
  }

  if (supportsGpt56Fallback) {
    return ensureCurrentOption(
      GPT_56_REASONING_EFFORTS.map((value) => createInferenceOption(value)),
      currentValue,
      'inferenceStrength',
    );
  }

  const current = normalizeCurrentOptionValue(currentValue);
  if (current) {
    return [
      {
        value: current,
        label: INFERENCE_STRENGTH_LABELS[current.toLowerCase()] ?? current,
        description: '已保存',
      },
    ];
  }

  return [];
}

/** 仅扩展编辑菜单，不改变目录解析、历史值或新建节点的默认强度。 */
function withTextInferencePresets(options: QuickOption[]): QuickOption[] {
  const values = new Set(options.map((option) => option.value));
  return [
    ...options,
    ...TEXT_REASONING_PRESETS.filter((value) => !values.has(value)).map(createInferenceOption),
  ];
}

/** 判断模型目录是否只返回 low 占位值。 */
function isLowOnlyInferenceOptions(options: MediaOption[]): boolean {
  return (
    options.length > 0 && options.every((option) => option.value.trim().toLowerCase() === 'low')
  );
}

/** 判断模型别名是否属于已确认支持六档推理强度的 GPT-5.6 系列。 */
function isGpt56TextModelAlias(modelAlias: string): boolean {
  return GPT_56_TEXT_MODEL_ALIAS_PATTERN.test(modelAlias.trim().toLowerCase());
}

/** 判断模型目录是否仍返回上一版包含 none 的 GPT-5.6 回退档位。 */
function isLegacyGpt56InferenceOptions(options: MediaOption[]): boolean {
  return (
    options.length === LEGACY_GPT_56_REASONING_EFFORTS.length &&
    options.every(
      (option, index) =>
        option.value.trim().toLowerCase() === LEGACY_GPT_56_REASONING_EFFORTS[index],
    )
  );
}

/** 将已知推理值转换为截图约定的中文标签，未知值保留模型目录原文。 */
function localizeInferenceOptions(options: MediaOption[]): MediaOption[] {
  return options.map((option) => ({
    ...option,
    label: INFERENCE_STRENGTH_LABELS[option.value.trim().toLowerCase()] ?? option.label,
  }));
}

/** 创建带有固定 UI 标签的 GPT 推理强度选项。 */
function createInferenceOption(value: string): MediaOption {
  return {
    value,
    label: INFERENCE_STRENGTH_LABELS[value] ?? value,
  };
}

/** 在 `reasoning`/`thinking` 等包装对象中查找强度列表。 */
function readNestedInferenceOptions(roots: Record<string, unknown>[]): MediaOption[] {
  const options: MediaOption[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown, hint: string, depth: number) => {
    if (depth > 4 || value === null || value === undefined) return;
    const hintMatches = /(reason|think|effort|inference)/i.test(hint);
    if (hintMatches) {
      const direct = normalizeRawOptions(value, 'inferenceStrength');
      for (const option of direct) {
        if (seen.has(option.value)) continue;
        seen.add(option.value);
        options.push(option);
      }
      if (isRecord(value)) {
        const keyOptions = normalizeInferenceMap(value);
        for (const option of keyOptions) {
          if (seen.has(option.value)) continue;
          seen.add(option.value);
          options.push(option);
        }
      }
    }
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, hint, depth + 1));
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const childHint = hintMatches ? `${hint}.${key}` : key;
      visit(child, childHint, depth + 1);
    }
  };
  roots.forEach((root) => visit(root, '', 0));
  return options;
}

/** 兼容 `{ low: true, high: true }` 一类的能力映射。 */
function normalizeInferenceMap(value: Record<string, unknown>): MediaOption[] {
  const metadataKeys = new Set([
    'enabled',
    'supported',
    'available',
    'default',
    'description',
    'type',
    'enum',
    'values',
    'options',
    'items',
    'levels',
    'efforts',
    'reasoning',
    'thinking',
  ]);
  const entries = Object.entries(value).filter(([key, child]) => {
    if (metadataKeys.has(key.toLowerCase())) return false;
    if (child === true) return true;
    if (!isRecord(child)) return false;
    return !['enabled', 'supported', 'available'].some((flag) => child[flag] === false);
  });
  if (entries.length === 0) return [];
  return entries.map(([key, child]) => ({
    value: key,
    label: isRecord(child) && typeof child.label === 'string' ? child.label : key,
    ...(isRecord(child) && typeof child.description === 'string'
      ? { description: child.description }
      : {}),
  }));
}

function isMaintenanceModel(model: Pick<ModelEntry, 'maintenance' | 'unavailableReason'>): boolean {
  return Boolean(model.maintenance || model.unavailableReason === 'model_maintenance');
}

/** 按节点媒体类型展示目录，保留已保存但目录缺失的精确模型身份。 */
function buildModelOptions(
  models: ModelEntry[],
  mediaType: AssetFlowNode['data']['mediaType'],
  currentValue: string,
  currentModel: string,
  currentCredentialId: string | undefined,
  currentModelIsMissing: boolean,
): QuickOption[] {
  const options: QuickOption[] = [];
  if (currentModelIsMissing && currentValue) {
    options.push({
      value: currentValue,
      label: currentModel,
      description: currentCredentialId ? '已保存的分组身份' : '已保存模型',
      groupLabel: '已保存模型',
      categoryLabels: ['已保存模型'],
    });
  }
  const visibleModels = models.filter((model) => model.mediaTypes.includes(mediaType));
  const recommendedModels = visibleModels
    .filter((model) => model.recommended)
    .sort((left, right) => {
      const leftOrder = left.recommendedOrder ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = right.recommendedOrder ?? Number.MAX_SAFE_INTEGER;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      return left.name.localeCompare(right.name);
    });
  for (const model of recommendedModels) {
    const maintenance = isMaintenanceModel(model);
    const categories = resolveModelCategories(model, mediaType);
    options.push({
      value: modelOptionValue({
        modelAlias: model.id,
        credentialId: model.credentialId,
      }),
      label: model.name,
      searchText: [model.id, model.description, ...categories].filter(Boolean).join(' '),
      trailingLabel: model.group ?? model.credentialLabel,
      modelDescription: model.description,
      description: maintenance ? '维护中' : model.description,
      groupLabel: RECOMMENDED_CATEGORY_LABEL,
      categoryLabels: categories,
      filterGroup: model.group ?? model.credentialLabel ?? '未知分组',
      recommended: true,
      ...(model.metrics1h ? { metrics1h: model.metrics1h } : {}),
      ...(maintenance ? { maintenance: true, disabled: true } : {}),
      ...(model.pricingSummary ? { pricingSummary: model.pricingSummary } : {}),
    });
  }
  const regularModels = visibleModels.filter((model) => !model.recommended);
  for (const group of groupModelsByCredential(regularModels)) {
    for (const model of group.models) {
      const maintenance = isMaintenanceModel(model);
      const categories = resolveModelCategories(model, mediaType);
      const primaryCategory =
        mediaType === 'video' ? classifyVideoModelCategory(model) : group.label;
      options.push({
        value: modelOptionValue({
          modelAlias: model.id,
          credentialId: model.credentialId,
        }),
        label: model.name,
        searchText: [model.id, model.description, ...categories].filter(Boolean).join(' '),
        trailingLabel: model.group ?? model.credentialLabel,
        modelDescription: model.description,
        description: maintenance ? '维护中' : model.description,
        groupLabel: primaryCategory,
        categoryLabels: categories,
        filterGroup: group.label,
        ...(model.metrics1h ? { metrics1h: model.metrics1h } : {}),
        ...(maintenance ? { maintenance: true, disabled: true } : {}),
        ...(model.pricingSummary ? { pricingSummary: model.pricingSummary } : {}),
      });
    }
  }
  return options.length > 0 ? options : [{ value: '', label: '暂无可用模型', disabled: true }];
}

/** 按精确模型与凭据找到目录建议；目录缺失不限制节点运行。 */
function findSelectedModel(
  models: ModelEntry[],
  modelAlias: string,
  credentialId: string | undefined,
): ModelEntry | undefined {
  return (
    models.find((model) => model.id === modelAlias && model.credentialId === credentialId) ??
    (!modelAlias ? models[0] : undefined)
  );
}

/** 规范化能力对象的嵌套来源，优先使用媒体专用能力再使用顶层兼容字段。 */
function getCapabilityRoots(
  model: ModelEntry | undefined,
  mediaType: AssetFlowNode['data']['mediaType'],
): Record<string, unknown>[] {
  if (!model) return [];
  const roots: Record<string, unknown>[] = [];
  for (const source of [model.capabilities, model.limitations]) {
    if (!isRecord(source)) continue;
    const parameters = isRecord(source.parameters) ? source.parameters : undefined;
    const mediaParameters =
      parameters && isRecord(parameters[mediaType]) ? parameters[mediaType] : undefined;
    const mediaSource = isRecord(source[mediaType]) ? source[mediaType] : undefined;
    const namedSource = (
      isRecord(source[`${mediaType}Parameters`])
        ? source[`${mediaType}Parameters`]
        : isRecord(source[`${mediaType}_parameters`])
          ? source[`${mediaType}_parameters`]
          : undefined
    ) as Record<string, unknown> | undefined;
    const candidates: Array<Record<string, unknown> | undefined> = [
      mediaSource,
      mediaParameters,
      namedSource,
      parameters,
      source,
    ];
    for (const candidate of candidates) {
      if (candidate && !roots.includes(candidate)) roots.push(candidate);
    }
  }
  return roots;
}

/** 从能力对象读取数组、包装对象或分隔字符串形式的选项。 */
function readCapabilityOptions(
  roots: Record<string, unknown>[],
  aliases: string[],
  kind: 'quality' | 'resolution' | 'aspectRatio' | 'duration' | 'inferenceStrength',
): MediaOption[] | undefined {
  for (const root of roots) {
    for (const alias of aliases) {
      if (root[alias] === undefined || root[alias] === null) continue;
      const options = normalizeRawOptions(root[alias], kind);
      if (options.length > 0 || isExplicitOptionDeclaration(root[alias])) return options;
    }
  }
  return undefined;
}

/** 空数组、禁用标记和显式枚举对象也属于目录声明，不能被旧回退列表覆盖。 */
function isExplicitOptionDeclaration(raw: unknown): boolean {
  return (
    Array.isArray(raw) ||
    raw === false ||
    (isRecord(raw) &&
      (raw.disabled === true ||
        ['enabled', 'supported', 'available'].some((flag) => raw[flag] === false) ||
        ['values', 'options', 'items', 'enum', 'allowed', 'supported'].some(
          (key) => raw[key] !== undefined,
        )))
  );
}

/** 将能力字段转换为稳定、去重且保留上游顺序的按钮选项。 */
function normalizeRawOptions(
  raw: unknown,
  kind: 'quality' | 'resolution' | 'aspectRatio' | 'duration' | 'inferenceStrength',
): MediaOption[] {
  const values = collectRawOptions(raw);
  const seen = new Set<string>();
  const options: MediaOption[] = [];
  for (const item of values) {
    const value = item.value.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    if (value === '默认值') continue;
    const fallbackDescription = kind === 'aspectRatio' ? aspectRatioDescriptions[value] : undefined;
    const rawDescription = item.description === '默认值' ? undefined : item.description;
    const description =
      rawDescription ?? fallbackDescription ?? (kind === 'duration' ? '秒' : undefined);
    const label =
      item.label && item.label !== '默认值'
        ? item.label
        : kind === 'quality'
          ? value.toUpperCase()
          : value;
    options.push({
      value,
      label,
      ...(description ? { description } : {}),
      ...(kind === 'aspectRatio' && /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(value)
        ? { previewAspectRatio: value.replace(':', ' / ') }
        : {}),
    });
  }
  return options;
}

type RawOption = { value: string; label?: string; description?: string };

/** 支持供应商常见的 values/options/items、{value,label}、映射和分隔字符串格式。 */
function collectRawOptions(raw: unknown): RawOption[] {
  if (Array.isArray(raw)) return raw.flatMap((item) => collectRawOptions(item));
  if (typeof raw === 'string' || typeof raw === 'number') {
    return String(raw)
      .split(/[,;|\n]+/)
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => ({ value }));
  }
  if (!isRecord(raw)) return [];
  if (
    raw.disabled === true ||
    ['enabled', 'supported', 'available'].some((flag) => raw[flag] === false)
  )
    return [];
  if (typeof raw.value === 'string' || typeof raw.value === 'number') {
    return [
      {
        value: String(raw.value),
        ...(typeof raw.label === 'string' ? { label: raw.label } : {}),
        ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      },
    ];
  }
  for (const key of ['values', 'options', 'items', 'enum', 'allowed', 'supported']) {
    if (raw[key] !== undefined) return collectRawOptions(raw[key]);
  }
  return Object.entries(raw).flatMap(([key, value]) => {
    if (
      [
        'type',
        'default',
        'label',
        'title',
        'description',
        'min',
        'max',
        'minimum',
        'maximum',
        'step',
        'nullable',
        'required',
        'enabled',
        'supported',
        'available',
        'disabled',
      ].includes(key)
    )
      return [];
    if (
      isRecord(value) &&
      (value.disabled === true ||
        ['enabled', 'supported', 'available'].some((flag) => value[flag] === false))
    )
      return [];
    if (value === true) return [{ value: key }];
    if (typeof value === 'string' || typeof value === 'number') {
      return [{ value: key, label: String(value) }];
    }
    if (
      isRecord(value) &&
      (typeof value.label === 'string' ||
        typeof value.description === 'string' ||
        ['enabled', 'supported', 'available'].some((flag) => value[flag] === true))
    ) {
      return [
        {
          value: key,
          label: String(value.label ?? key),
          ...(typeof value.description === 'string' ? { description: value.description } : {}),
        },
      ];
    }
    return [];
  });
}

/** 把旧节点已经保存但当前模型未声明的值追加到菜单，避免数据被静默隐藏。 */
function ensureCurrentOption(
  options: MediaOption[],
  currentValue: unknown,
  kind: 'quality' | 'resolution' | 'aspectRatio' | 'duration' | 'inferenceStrength',
): MediaOption[] {
  const value = normalizeCurrentOptionValue(currentValue);
  if (!value || options.some((option) => option.value === value)) return options;
  return [
    ...options,
    {
      value,
      label:
        kind === 'quality'
          ? value.toUpperCase()
          : kind === 'inferenceStrength'
            ? (INFERENCE_STRENGTH_LABELS[value.toLowerCase()] ?? value)
            : value,
      description: '已保存',
      ...(kind === 'aspectRatio' && /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(value)
        ? { previewAspectRatio: value.replace(':', ' / ') }
        : {}),
    },
  ];
}

/** 将节点中的旧参数安全地转换为菜单可比较的非空字符串。 */
function normalizeCurrentOptionValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 将模型与凭据绑定编码为菜单可用的稳定值。 */
export function modelOptionValue(selection: ModelSelection) {
  if (!selection.modelAlias) return '';
  return JSON.stringify([selection.credentialId ?? '', selection.modelAlias]);
}

/** 解析模型菜单值，并兼容旧版仅含模型别名的值。 */
export function parseModelOptionValue(value: string): ModelSelection {
  if (!value) return { modelAlias: '' };
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length === 3 &&
      parsed[0] === 'platform' &&
      typeof parsed[2] === 'string'
    )
      return { modelAlias: parsed[2] };
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[1]
    ) {
      return {
        modelAlias: parsed[1],
        ...(parsed[0] ? { credentialId: parsed[0] } : {}),
      };
    }
  } catch {
    // 兼容旧版只保存模型别名的节点。
  }
  return { modelAlias: value };
}

/** 按凭据分组模型，供模型菜单显示来源分组。 */
export function groupModelsByCredential(models: ModelEntry[]) {
  const groups = new Map<string, { id: string; label: string; models: ModelEntry[] }>();
  for (const model of models) {
    const id = model.credentialId ?? 'unavailable';
    const group = groups.get(id) ?? {
      id,
      label: model.group ?? model.credentialLabel ?? '未知分组',
      models: [],
    };
    group.models.push(model);
    groups.set(id, group);
  }
  return [...groups.values()];
}
