import {
  extractMidjourneyPromptParameters,
  isMidjourneyModel,
  type CanvasDocument,
  type MidjourneyParameters,
} from '@multimodal-canvas/domain';
import { Button, Input } from '@multimodal-canvas/ui';
import { Alert, Collapse, Drawer, Dropdown, Modal, Popconfirm, Popover, Tooltip } from 'antd';
import {
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Coins,
  Compass,
  Copy,
  ExternalLink,
  FileText,
  Film,
  FolderOpen,
  GitBranch,
  HelpCircle,
  ImagePlus,
  Images,
  Layers,
  ListChecks,
  Loader2,
  LogIn,
  Menu,
  MessageSquare,
  Palette,
  Plus,
  Search,
  Settings,
  Sparkles,
  Star,
  Trash2,
  Undo2,
  Wand2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type MouseEvent,
} from 'react';

import { useImeDraft } from '../ime';
import { AccountMenu, useAccountActions } from '../navigation/AccountMenu';
import { UserCreditsBadge } from '../navigation/UserCreditsBadge';
import { AppLink, appPaths } from '../routing';
import type { StudioView } from '../routing/routes';
import { HOME_FAQ_ITEMS } from '../seo/site-content';
import { useWorkspacePreferences, type CanvasTheme } from '../state/workspace-preferences';
import { HomeComposerAssetPopover } from './HomeComposerAssetPopover';
import { HomeComposerMidjourneyPopover } from './HomeComposerMidjourneyPopover';
import { HomeComposerModelPopover } from './HomeComposerModelPopover';
import { HomeDramaStudioView } from './HomeDramaStudioView';
import { HomeGallery, useHomeGeneratedGallery, type HomeGalleryState } from './HomeGallery';
import { HomeGenerationResults } from './HomeGenerationResults';
import { HomeImageStudioView } from './HomeImageStudioView';
import { resolveImageStudioButtonPrice } from './drama-video-pricing';
import {
  buildComposerCanvasDocument,
  buildTemplateCanvasDocument,
  composeSkillPrompt,
  HOME_ASPECT_RATIOS,
  HOME_PUBLIC_TEMPLATES,
  HOME_RATIO_META,
  HOME_RESOLUTION_META,
  HOME_STYLE_OPTIONS,
  HOME_TEMPLATE_CATEGORIES,
  type HomePublicTemplate,
  type HomeTemplateCategory,
} from './home-templates';
import { type HomeImageStudioController } from './use-home-image-studio';
import './home-faq.css';
import './home-page.css';

export const homeFaqItems = HOME_FAQ_ITEMS;

const FAVORITE_TEMPLATES_STORAGE_KEY = 'multimodal-canvas:home-favorite-templates';
const MJ_TIP_DISMISSED_KEY = 'multimodal-canvas:home-mj-tip-dismissed';

function readMjTipDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(MJ_TIP_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeMjTipDismissed(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MJ_TIP_DISMISSED_KEY, '1');
  } catch {
    // 隐私模式或存储禁用不影响提示气泡展示。
  }
}

const THEME_OPTIONS: Array<{ value: CanvasTheme; label: string }> = [
  { value: 'eye-care', label: '护眼' },
  { value: 'light', label: '明亮' },
  { value: 'dark', label: '深色' },
  { value: 'sepia', label: '暖白' },
  { value: 'contrast', label: '高对比' },
];

type HomeProjectItem = {
  id: string;
  name: string;
};

type HomeView = 'studio' | 'imageStudio' | 'dramaStudio' | 'assets';
type HomeTopMode = 'general' | 'drama';
type TemplateScope = 'public' | 'favorites' | 'works';

const STUDIO_ENTRY_VIEWS = { image: 'imageStudio', video: 'dramaStudio' } as const;

export type HomePageProps = {
  /** 直达链接指定的初始工作台。 */
  studioView?: StudioView;
  /** 嵌入时收起工作台侧栏和移动菜单。 */
  embedded?: boolean;
  /** 受信嵌入页用 Ctrl+Enter 放大。 */
  embeddedShortcuts?: boolean;
  /** 当前账户最近打开的项目，只复用现有跳转路径。 */
  continueProject?: HomeProjectItem | null;
  /** 当前账户可见的项目列表，侧栏最多展示最近 5 个快捷入口。 */
  projects?: readonly HomeProjectItem[];
  /** 站内导航回调，保留外部拦截能力。 */
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
  /** 创建项目并写入可选初始画布（不自动触发付费生成）。 */
  onCreateCanvas?: (payload: {
    name: string;
    initialCanvas?: CanvasDocument;
  }) => void | Promise<void>;
  /** 删除项目（画布永久删除，已生成资产保留在资产库）。 */
  onDeleteProject?: (project: HomeProjectItem) => void | Promise<void>;
  /** 当前正在删除的项目 ID。 */
  deletingProjectId?: string | null;
  /** 是否正在创建新画布项目。 */
  creatingCanvas?: boolean;
  /** 项目创建失败时的公开错误提示。 */
  createError?: string | null;
  /** 清除创建错误提示。 */
  onClearCreateError?: () => void;
  /** 首页直出图片控制器（由 HomeApplication 注入，避免无 Provider 的单测强依赖网络/Query）。 */
  imageStudio?: HomeImageStudioController;
  /** 生成完成后递增以刷新我的资产画廊。 */
  galleryRefreshKey?: number;
};

function readFavoriteTemplateIds(): string[] {
  if (typeof window === 'undefined') return ['lovetv-guoman-3d-storyboard'];
  try {
    const raw = window.localStorage.getItem(FAVORITE_TEMPLATES_STORAGE_KEY);
    if (raw === null) return ['lovetv-guoman-3d-storyboard'];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string');
  } catch {
    return [];
  }
}

function writeFavoriteTemplateIds(ids: string[]) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FAVORITE_TEMPLATES_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // 隐私模式或存储禁用不影响模板浏览。
  }
}

/** 根据模板真实 nodes/edges 渲染紧凑 SVG 拓扑图，所有字号 >= 12px。 */
function TemplateTopologySvg({ template }: { template: HomePublicTemplate }) {
  const layoutNodes = useMemo(() => {
    const xs = template.nodes.map((node) => node.position.x);
    const ys = template.nodes.map((node) => node.position.y);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const spanX = Math.max(maxX - minX, 1);
    const spanY = Math.max(maxY - minY, 1);
    const boxW = 136;
    const boxH = 38;
    const map = new Map<
      string,
      { x: number; y: number; w: number; h: number; node: (typeof template.nodes)[number] }
    >();
    for (const node of template.nodes) {
      const x =
        template.nodes.length === 1
          ? 202
          : 24 + ((node.position.x - minX) / spanX) * (540 - boxW - 48);
      const y = minY === maxY ? 64 : 20 + ((node.position.y - minY) / spanY) * (166 - boxH - 40);
      map.set(node.id, { x, y, w: boxW, h: boxH, node });
    }
    return map;
  }, [template.nodes]);

  const items = Array.from(layoutNodes.values());

  return (
    <svg
      className="mc-home-topology-svg"
      viewBox="0 0 540 166"
      role="img"
      aria-label={`${template.title}节点结构图`}
    >
      {template.edges.map((edge) => {
        const source = layoutNodes.get(edge.sourceNodeId);
        const target = layoutNodes.get(edge.targetNodeId);
        if (!source || !target) return null;
        const x1 = source.x + source.w;
        const y1 = source.y + source.h / 2;
        const x2 = target.x;
        const y2 = target.y + target.h / 2;
        const mx = (x1 + x2) / 2;
        return (
          <path
            key={edge.id}
            d={`M${x1} ${y1} C${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`}
            className="mc-home-topology-edge"
          />
        );
      })}
      {items.map(({ x, y, w, h, node }) => (
        <g key={node.id}>
          <rect
            x={x}
            y={y}
            width={w}
            height={h}
            rx={9}
            className={`mc-home-topology-node${node.mode === 'generate' ? ' is-generate' : ''}`}
          />
          <text
            x={x + w / 2}
            y={y + h / 2 + 4}
            textAnchor="middle"
            fontSize="12"
            className={`mc-home-topology-label${node.mode === 'generate' ? ' is-generate' : ''}`}
          >
            {node.label.length > 9 ? `${node.label.slice(0, 8)}…` : node.label}
          </text>
        </g>
      ))}
    </svg>
  );
}

/** LoveTV 极简点阵工作台首页：左侧窄栏（含制图工作台与最近项目）+ 居中创作台 + 公开模板广场。 */
export function HomePage({
  studioView,
  embedded = false,
  embeddedShortcuts,
  continueProject = null,
  projects = [],
  onNavigate,
  onCreateCanvas,
  onDeleteProject,
  deletingProjectId = null,
  creatingCanvas = false,
  createError = null,
  onClearCreateError,
  imageStudio,
  galleryRefreshKey = 0,
}: HomePageProps) {
  const account = useAccountActions();
  const galleryState = useHomeGeneratedGallery(galleryRefreshKey);
  const theme = useWorkspacePreferences((state) => state.canvasTheme);
  const setTheme = useWorkspacePreferences((state) => state.setCanvasTheme);
  const [deletedAssetIds, setDeletedAssetIds] = useState<string[]>([]);

  useEffect(() => {
    setDeletedAssetIds([]);
  }, [account?.user?.id]);

  const handleAssetsDeleted = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    setDeletedAssetIds((prev) => Array.from(new Set([...prev, ...ids])));
  }, []);

  const effectiveGalleryState = useMemo<HomeGalleryState>(() => {
    const isSignedIn = Boolean(account?.user) || galleryState.status !== 'anonymous';
    if (!isSignedIn) return galleryState;

    const deletedSet = new Set(deletedAssetIds);
    const baseAssets =
      deletedSet.size > 0
        ? galleryState.assets.filter((asset) => !deletedSet.has(asset.id))
        : galleryState.assets;
    const existingIds = new Set(baseAssets.map((asset) => asset.id));
    const freshAssets: HomeGalleryState['assets'] = [];
    const seenFreshIds = new Set<string>();
    const allJobs = [...(imageStudio?.jobs ?? []), ...(imageStudio?.videoJobs ?? [])];

    for (const job of allJobs) {
      if (job.status !== 'succeeded' || !job.resultAsset) continue;
      const asset = job.resultAsset;
      if (deletedSet.has(asset.id) || existingIds.has(asset.id) || seenFreshIds.has(asset.id)) {
        continue;
      }
      seenFreshIds.add(asset.id);
      freshAssets.push(asset);
    }

    if (freshAssets.length === 0 && deletedSet.size === 0) return galleryState;
    const mergedAssets = [...freshAssets, ...baseAssets];
    return {
      status:
        mergedAssets.length > 0
          ? 'ready'
          : galleryState.status === 'ready'
            ? 'empty'
            : galleryState.status,
      assets: mergedAssets,
    };
  }, [account?.user, deletedAssetIds, galleryState, imageStudio?.jobs, imageStudio?.videoJobs]);

  const seenSucceededRunIdsRef = useRef<Set<string> | null>(null);
  if (seenSucceededRunIdsRef.current === null) {
    const initial = new Set<string>();
    for (const job of [...(imageStudio?.jobs ?? []), ...(imageStudio?.videoJobs ?? [])]) {
      if (job.status === 'succeeded') initial.add(job.runId);
    }
    seenSucceededRunIdsRef.current = initial;
  }
  const prevGalleryRefreshKeyRef = useRef(galleryRefreshKey);

  const entryView = studioView ? STUDIO_ENTRY_VIEWS[studioView] : 'studio';
  const [viewSelection, setViewSelection] = useState<{ entryView: HomeView; activeView: HomeView }>(
    { entryView, activeView: entryView },
  );
  if (viewSelection.entryView !== entryView) {
    setViewSelection({ entryView, activeView: entryView });
  }
  const { activeView } = viewSelection;
  const setActiveView = (view: HomeView) => setViewSelection({ entryView, activeView: view });
  const [topMode, setTopMode] = useState<HomeTopMode>('general');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [mjTipDismissed, setMjTipDismissed] = useState<boolean>(readMjTipDismissed);

  // 居中创作台状态
  const [composerText, setComposerText] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [optimizedMeta, setOptimizedMeta] = useState<{
    templateId: string;
    originalPrompt: string;
    rewrittenPrompt: string;
    modelAlias?: string;
    prevAspectRatio: string;
    prevMjParams: MidjourneyParameters;
    syncedMjParams: boolean;
  } | null>(null);
  const [selectedStyle, setSelectedStyle] = useState<string | null>(null);
  const [activeAspectRatio, setActiveAspectRatio] = useState<string>('16:9');
  const [activeResolution, setActiveResolution] = useState<string | undefined>(undefined);
  const [mjParams, setMjParams] = useState<MidjourneyParameters>({});
  const [aspectPopoverOpen, setAspectPopoverOpen] = useState(false);
  const [resolutionPopoverOpen, setResolutionPopoverOpen] = useState(false);
  const [assetPopoverOpen, setAssetPopoverOpen] = useState(false);
  const [skillPopoverOpen, setSkillPopoverOpen] = useState(false);
  const [skillPickerFilter, setSkillPickerFilter] = useState<'all' | 'image' | 'video'>('all');
  const [skillPickerQuery, setSkillPickerQuery] = useState('');
  const tempFileInputRef = useRef<HTMLInputElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const { bind: composerBinding } = useImeDraft<HTMLTextAreaElement>({
    value: composerText,
    onCommit: setComposerText,
  });

  // 公开模板广场状态
  const [templateScope, setTemplateScope] = useState<TemplateScope>('public');
  const [activeCategory, setActiveCategory] = useState<'all' | HomeTemplateCategory>('all');
  const [templateQuery, setTemplateQuery] = useState('');
  const [favoriteIds, setFavoriteIds] = useState<string[]>(readFavoriteTemplateIds);
  const [detailTemplate, setDetailTemplate] = useState<HomePublicTemplate | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const { bind: searchBinding } = useImeDraft<HTMLInputElement>({
    value: templateQuery,
    onCommit: setTemplateQuery,
  });

  // 轻量信息弹窗
  const [faqOpen, setFaqOpen] = useState(false);
  const [mcpInfoOpen, setMcpInfoOpen] = useState(false);

  useEffect(() => {
    let shouldSwitch = false;
    const seen = seenSucceededRunIdsRef.current!;
    for (const job of [...(imageStudio?.jobs ?? []), ...(imageStudio?.videoJobs ?? [])]) {
      if (job.status === 'succeeded' && !seen.has(job.runId)) {
        seen.add(job.runId);
        shouldSwitch = true;
      }
    }
    if (galleryRefreshKey > prevGalleryRefreshKeyRef.current) {
      prevGalleryRefreshKeyRef.current = galleryRefreshKey;
      shouldSwitch = true;
    }
    if (shouldSwitch) {
      setTemplateScope('works');
    }
  }, [galleryRefreshKey, imageStudio?.jobs, imageStudio?.videoJobs]);

  const selectedTemplate = useMemo(
    () => HOME_PUBLIC_TEMPLATES.find((item) => item.id === selectedTemplateId) ?? null,
    [selectedTemplateId],
  );
  const attachedAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const file of imageStudio?.tempFiles ?? []) {
      if (file.asset?.id) ids.add(file.asset.id);
    }
    return ids;
  }, [imageStudio?.tempFiles]);
  const activeModelKind: 'image' | 'video' = selectedTemplate?.kind === 'video' ? 'video' : 'image';
  const isMjImageModel =
    activeModelKind === 'image' && isMidjourneyModel(imageStudio?.selectedModel?.id);
  const directGenerateMode = Boolean(imageStudio && activeModelKind === 'image');
  const submitPrice = resolveImageStudioButtonPrice(imageStudio?.selectedModel?.pricingSummary, {
    resolution: isMjImageModel ? undefined : activeResolution,
  });
  const activeModels =
    activeModelKind === 'video' ? (imageStudio?.videoModels ?? []) : (imageStudio?.models ?? []);
  const activeSelectedModel =
    activeModelKind === 'video'
      ? (imageStudio?.selectedVideoModel ?? null)
      : (imageStudio?.selectedModel ?? null);
  const activeSelectedModelKey =
    activeModelKind === 'video'
      ? imageStudio?.selectedVideoModelKey
      : imageStudio?.selectedModelKey;
  const handleSelectModel = (key: string) => {
    if (activeModelKind === 'video') {
      imageStudio?.setSelectedVideoModelKey?.(key);
    } else {
      imageStudio?.setSelectedModelKey(key);
    }
  };
  const recentProjects = useMemo(() => {
    const list = projects.length > 0 ? projects : continueProject ? [continueProject] : [];
    return list.slice(0, 5);
  }, [continueProject, projects]);

  const filteredTemplates = useMemo(() => {
    const normalized = templateQuery.trim().toLocaleLowerCase();
    return HOME_PUBLIC_TEMPLATES.filter((template) => {
      if (templateScope === 'favorites' && !favoriteIds.includes(template.id)) return false;
      if (activeCategory !== 'all' && template.category !== activeCategory) return false;
      if (!normalized) return true;
      const haystack = [
        template.title,
        template.slug,
        template.description,
        template.category,
        template.kind === 'video' ? '视频' : '图片',
        template.sourceLabel,
        ...template.tags,
      ]
        .join(' ')
        .toLocaleLowerCase();
      return haystack.includes(normalized);
    });
  }, [activeCategory, favoriteIds, templateQuery, templateScope]);

  const skillCounts = useMemo(() => {
    let image = 0;
    let video = 0;
    for (const item of HOME_PUBLIC_TEMPLATES) {
      if (item.kind === 'image') image += 1;
      else video += 1;
    }
    return { all: HOME_PUBLIC_TEMPLATES.length, image, video };
  }, []);

  const pickerSkills = useMemo(() => {
    const normalized = skillPickerQuery.trim().toLocaleLowerCase();
    return HOME_PUBLIC_TEMPLATES.filter((item) => {
      if (skillPickerFilter !== 'all' && item.kind !== skillPickerFilter) return false;
      if (!normalized) return true;
      return [item.title, item.slug, item.category, item.description, ...item.tags]
        .join(' ')
        .toLocaleLowerCase()
        .includes(normalized);
    });
  }, [skillPickerFilter, skillPickerQuery]);

  const toggleFavorite = (templateId: string) => {
    setFavoriteIds((current) => {
      const next = current.includes(templateId)
        ? current.filter((id) => id !== templateId)
        : [...current, templateId];
      writeFavoriteTemplateIds(next);
      return next;
    });
  };

  const triggerCreateCanvas = (payload: { name: string; initialCanvas?: CanvasDocument }) => {
    if (onCreateCanvas) {
      void onCreateCanvas(payload);
      return;
    }
    if (account && !account.user) {
      account.onRequestLogin();
    }
  };

  const handleComposerSubmit = () => {
    if (creatingCanvas) return;
    const trimmed = composerText.trim();
    if (selectedTemplate) {
      const initialCanvas = buildTemplateCanvasDocument(selectedTemplate, {
        userPrompt: trimmed,
        styleLabel: selectedStyle ?? undefined,
        aspectRatio: activeAspectRatio,
        selectedModel: activeSelectedModel
          ? { id: activeSelectedModel.id, credentialId: activeSelectedModel.credentialId }
          : undefined,
      });
      triggerCreateCanvas({ name: selectedTemplate.title, initialCanvas });
      return;
    }
    const initialCanvas = buildComposerCanvasDocument({
      prompt: trimmed,
      styleLabel: selectedStyle ?? undefined,
      aspectRatio: activeAspectRatio,
      mode: topMode,
    });
    const fallbackName =
      trimmed.slice(0, 20) || (topMode === 'drama' ? '新建短漫剧画布' : '新建灵感画布');
    triggerCreateCanvas({ name: fallbackName, initialCanvas });
  };

  const handleCloneTemplate = (template: HomePublicTemplate) => {
    if (creatingCanvas) return;
    const initialCanvas = buildTemplateCanvasDocument(template, {
      userPrompt: composerText.trim() || undefined,
      styleLabel: selectedStyle ?? undefined,
      aspectRatio: activeAspectRatio,
    });
    setDetailTemplate(null);
    triggerCreateCanvas({ name: template.title, initialCanvas });
  };

  const handleUseTemplate = (template: HomePublicTemplate) => {
    setSelectedTemplateId(template.id);
    setOptimizedMeta(null);
    imageStudio?.clearOptimizeError?.();
    setDetailTemplate(null);
    setSkillPopoverOpen(false);
    setActiveView('studio');
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    window.setTimeout(() => composerInputRef.current?.focus(), 0);
  };

  const handleFillTemplate = (template: HomePublicTemplate) => {
    setSelectedTemplateId(template.id);
    setOptimizedMeta(null);
    imageStudio?.clearOptimizeError?.();
    if (!composerText.trim()) {
      setComposerText(template.promptPattern);
    }
    setDetailTemplate(null);
    setActiveView('studio');
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleCopyPattern = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1800);
    } catch {
      // 剪贴板受限时不抛出未捕获异常。
    }
  };

  const extractAndApplyMidjourneyParams = (rawText: string) => {
    if (!isMjImageModel) {
      return {
        text: rawText,
        synced: false,
        prevAspectRatio: activeAspectRatio,
        prevMjParams: mjParams,
      };
    }
    const extracted = extractMidjourneyPromptParameters(rawText);
    if (!extracted.hasBindings) {
      return {
        text: rawText,
        synced: false,
        prevAspectRatio: activeAspectRatio,
        prevMjParams: mjParams,
      };
    }
    const prevAspectRatio = activeAspectRatio;
    const prevMjParams = mjParams;
    if (extracted.aspectRatio !== undefined) {
      setActiveAspectRatio(extracted.aspectRatio);
    }
    const nextMj: MidjourneyParameters = { ...mjParams, ...extracted.midjourney };
    if (extracted.mode !== undefined) {
      delete nextMj.raw;
      delete nextMj.resolution;
      delete nextMj.draft;
      if (extracted.mode === 'raw') nextMj.raw = true;
      else if (extracted.mode === 'hd') nextMj.resolution = 'hd';
      else if (extracted.mode === 'draft') nextMj.draft = true;
    }
    setMjParams(nextMj);
    return {
      text: extracted.cleanedPrompt,
      synced: true,
      prevAspectRatio,
      prevMjParams,
    };
  };

  const handleComposerPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!isMjImageModel) return;
    const pasted = event.clipboardData?.getData('text/plain') ?? '';
    if (!pasted) return;
    const extracted = extractMidjourneyPromptParameters(pasted);
    if (!extracted.hasBindings) return;
    event.preventDefault();
    const target = event.currentTarget;
    const start = target.selectionStart ?? composerText.length;
    const end = target.selectionEnd ?? composerText.length;
    const nextText = `${composerText.slice(0, start)}${extracted.cleanedPrompt}${composerText.slice(end)}`;
    extractAndApplyMidjourneyParams(pasted);
    setComposerText(nextText);
    window.setTimeout(() => {
      const cursor = start + extracted.cleanedPrompt.length;
      target.setSelectionRange?.(cursor, cursor);
    }, 0);
  };

  const handleOptimizePrompt = async () => {
    if (!selectedTemplate || !imageStudio?.optimizePromptWithSkill) return;
    const original = composerText;
    const skillId = selectedTemplate.promptSkillId ?? 'image-quality';
    const guidance =
      skillId === 'midjourney-flagship-prompt'
        ? undefined
        : selectedTemplate.skillDirective
            .replace(/\{\{input\}\}/g, '')
            .trim()
            .slice(0, 600);
    const result = await imageStudio.optimizePromptWithSkill({
      prompt: original,
      skillId,
      guidance,
      mediaType: activeModelKind,
    });
    if (!result.ok) return;
    const applied = extractAndApplyMidjourneyParams(result.prompt);
    setComposerText(applied.text);
    setOptimizedMeta({
      templateId: selectedTemplate.id,
      originalPrompt: original,
      rewrittenPrompt: applied.text,
      modelAlias: result.modelAlias,
      prevAspectRatio: applied.prevAspectRatio,
      prevMjParams: applied.prevMjParams,
      syncedMjParams: applied.synced,
    });
    window.setTimeout(() => composerInputRef.current?.focus(), 0);
  };

  const handleUndoOptimize = () => {
    if (!optimizedMeta) return;
    setComposerText(optimizedMeta.originalPrompt);
    if (optimizedMeta.syncedMjParams) {
      setActiveAspectRatio(optimizedMeta.prevAspectRatio);
      setMjParams(optimizedMeta.prevMjParams);
    }
    setOptimizedMeta(null);
    imageStudio?.clearOptimizeError?.();
    window.setTimeout(() => composerInputRef.current?.focus(), 0);
  };

  const selectView = (view: HomeView) => {
    setActiveView(view);
    setMobileMenuOpen(false);
  };

  const handleTopModeClick = (mode: 'general' | 'drama' | 'imageStudio') => {
    if (mode === 'imageStudio') {
      selectView('imageStudio');
      return;
    }
    if (mode === 'drama') {
      selectView('dramaStudio');
      return;
    }
    setTopMode(mode);
    selectView('studio');
    if (activeCategory === '短剧漫剧') {
      setActiveCategory('all');
    }
  };

  const themeMenuItems = THEME_OPTIONS.map((option) => ({
    key: option.value,
    label: (
      <span className="mc-home-theme-option">
        <span>{option.label}</span>
        {theme === option.value && <Check size={14} aria-hidden="true" />}
      </span>
    ),
    onClick: () => setTheme(option.value),
  }));

  const quickStyleItems = [
    {
      key: '__none__',
      label: '不预设风格',
      onClick: () => setSelectedStyle(null),
    },
    ...HOME_STYLE_OPTIONS.map((option) => ({
      key: option,
      label: (
        <span className="mc-home-dropdown-row">
          <span>{option}</span>
          {selectedStyle === option && <Check size={14} aria-hidden="true" />}
        </span>
      ),
      onClick: () => setSelectedStyle(option),
    })),
  ];

  const renderRailContent = (inDrawer = false) => (
    <div className={`mc-home-rail-inner${inDrawer ? ' is-drawer' : ''}`}>
      <div className="mc-home-rail-top">
        <AppLink
          className="mc-home-brand"
          to={appPaths.studio}
          aria-label="LoveTV 主页"
          onClick={(event) => {
            onNavigate?.(appPaths.studio, event);
            if (!event.defaultPrevented) {
              setActiveView('studio');
              setMobileMenuOpen(false);
            }
          }}
        >
          <img
            src="/brand/lovetv-icon-32.png"
            alt=""
            width={28}
            height={28}
            className="mc-home-brand-mark"
            aria-hidden="true"
          />
          <strong>LoveTV</strong>
        </AppLink>

        <nav className="mc-home-rail-nav" aria-label="工作台导航">
          <button
            type="button"
            className="mc-home-rail-item is-create"
            disabled={creatingCanvas}
            onClick={() => {
              setMobileMenuOpen(false);
              triggerCreateCanvas({ name: '未命名画布' });
            }}
          >
            <Plus size={16} aria-hidden="true" />
            <span>新建画布</span>
            <ArrowRight size={14} className="mc-home-rail-create-arrow" aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`mc-home-rail-item${activeView === 'studio' ? ' is-active' : ''}`}
            aria-current={activeView === 'studio' ? 'page' : undefined}
            onClick={() => selectView('studio')}
          >
            <Compass size={16} aria-hidden="true" />
            <span>LoveTV 工作台</span>
          </button>

          <div className="mc-home-rail-item-anchor">
            <button
              type="button"
              className={`mc-home-rail-item is-featured${activeView === 'imageStudio' ? ' is-active' : ''}`}
              aria-current={activeView === 'imageStudio' ? 'page' : undefined}
              onClick={() => selectView('imageStudio')}
            >
              <ImagePlus size={16} aria-hidden="true" />
              <span>制图工作台</span>
              <em className="mc-home-rail-badge">新</em>
            </button>

            {!inDrawer && !mjTipDismissed && (
              <div className="mc-home-mj-tip-bubble is-rail" role="status">
                <Sparkles size={13} className="mc-home-mj-tip-icon" aria-hidden="true" />
                <span>推荐使用 MJ - Midjourney 模型~</span>
                <button
                  type="button"
                  className="mc-home-mj-tip-close"
                  aria-label="关闭推荐提示"
                  onClick={() => {
                    setMjTipDismissed(true);
                    writeMjTipDismissed();
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            className={`mc-home-rail-item is-featured${activeView === 'dramaStudio' ? ' is-active' : ''}`}
            aria-current={activeView === 'dramaStudio' ? 'page' : undefined}
            onClick={() => selectView('dramaStudio')}
          >
            <Film size={16} aria-hidden="true" />
            <span>短漫剧工作台</span>
            <em className="mc-home-rail-badge">新</em>
          </button>

          <button
            type="button"
            className={`mc-home-rail-item${activeView === 'assets' ? ' is-active' : ''}`}
            aria-current={activeView === 'assets' ? 'page' : undefined}
            onClick={() => selectView('assets')}
          >
            <Images size={16} aria-hidden="true" />
            <span>资产</span>
          </button>
        </nav>

        <div className="mc-home-rail-section">
          <AppLink
            className="mc-home-rail-section-link"
            to={appPaths.workspace}
            onClick={(event) => {
              setMobileMenuOpen(false);
              onNavigate?.(appPaths.workspace, event);
            }}
          >
            <FolderOpen size={15} aria-hidden="true" />
            <span>我的项目</span>
            <ChevronRight size={14} className="mc-home-rail-chevron" aria-hidden="true" />
          </AppLink>

          {recentProjects.length > 0 && (
            <div className="mc-home-recent-list" aria-label="最近项目">
              <span className="mc-home-recent-label">个人</span>
              {recentProjects.map((project) => {
                const href = appPaths.project(project.id);
                return (
                  <div key={project.id} className="mc-home-recent-row">
                    <AppLink
                      className="mc-home-recent-item"
                      to={href}
                      onClick={(event) => {
                        setMobileMenuOpen(false);
                        onNavigate?.(href, event);
                      }}
                    >
                      <Layers size={13} aria-hidden="true" />
                      <span>{project.name}</span>
                    </AppLink>
                    {onDeleteProject && (
                      <Popconfirm
                        title={`删除项目「${project.name}」？`}
                        description="画布内容将被永久删除，已生成的资产仍保留在资产库中。"
                        okText="删除"
                        cancelText="取消"
                        okButtonProps={{ danger: true }}
                        placement="right"
                        onConfirm={() => onDeleteProject(project)}
                      >
                        <button
                          type="button"
                          className="mc-home-recent-delete"
                          aria-label={`删除项目 ${project.name}`}
                          title="删除项目"
                          disabled={deletingProjectId === project.id}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </Popconfirm>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="mc-home-rail-footer">
        <button
          type="button"
          className="mc-home-mcp-pill"
          onClick={() => {
            setMobileMenuOpen(false);
            setMcpInfoOpen(true);
          }}
        >
          <span className="mc-home-status-dot" aria-hidden="true" />
          <span>Canvas MCP 已就绪</span>
        </button>

        <div className="mc-home-rail-tools">
          <Tooltip title="常见问题">
            <button
              type="button"
              className="mc-home-rail-icon"
              aria-label="常见问题"
              onClick={() => {
                setMobileMenuOpen(false);
                setFaqOpen(true);
              }}
            >
              <HelpCircle size={15} aria-hidden="true" />
            </button>
          </Tooltip>
          <Dropdown
            menu={{ items: themeMenuItems, selectable: true, selectedKeys: [theme] }}
            trigger={['click']}
            placement="topLeft"
          >
            <button type="button" className="mc-home-rail-icon" aria-label="切换主题">
              <Palette size={15} aria-hidden="true" />
            </button>
          </Dropdown>
          <Tooltip title="操作日志">
            <AppLink
              className="mc-home-rail-icon"
              to={appPaths.logs}
              aria-label="操作日志"
              onClick={(event) => {
                setMobileMenuOpen(false);
                onNavigate?.(appPaths.logs, event);
              }}
            >
              <ListChecks size={15} aria-hidden="true" />
            </AppLink>
          </Tooltip>
          <Tooltip title="联系我们">
            <AppLink
              className="mc-home-rail-icon"
              to={appPaths.contact}
              aria-label="联系我们"
              onClick={(event) => {
                setMobileMenuOpen(false);
                onNavigate?.(appPaths.contact, event);
              }}
            >
              <MessageSquare size={15} aria-hidden="true" />
            </AppLink>
          </Tooltip>
        </div>
      </div>
    </div>
  );

  const continueHref = continueProject ? appPaths.project(continueProject.id) : null;

  return (
    <div className={`mc-home-studio-shell${embedded ? ' is-embedded' : ''}`}>
      <a className="mc-skip-link" href="#mc-page-main">
        跳到主要内容
      </a>

      {!embedded && (
        <>
          <aside className="mc-home-rail" aria-label="侧边导航">
            {renderRailContent(false)}
          </aside>

          <Drawer
            open={mobileMenuOpen}
            onClose={() => setMobileMenuOpen(false)}
            placement="left"
            size={248}
            closable={false}
            className="mc-home-mobile-drawer"
            styles={{ body: { padding: 0 } }}
          >
            {renderRailContent(true)}
          </Drawer>
        </>
      )}

      <div className="mc-home-workspace">
        <div className="mc-home-ambient-bg" aria-hidden="true">
          <span className="mc-home-ambient-orb is-a" />
          <span className="mc-home-ambient-orb is-b" />
          <span className="mc-home-ambient-orb is-c" />
        </div>
        <header className="mc-home-topbar">
          <div className="mc-home-topbar-left">
            {!embedded && (
              <button
                type="button"
                className="mc-home-mobile-trigger"
                aria-label="打开主菜单"
                aria-expanded={mobileMenuOpen}
                onClick={() => setMobileMenuOpen(true)}
              >
                <Menu size={18} aria-hidden="true" />
              </button>
            )}

            <div className="mc-home-mode-tabs" role="tablist" aria-label="工作模式">
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'studio' && topMode === 'general'}
                className={
                  activeView === 'studio' && topMode === 'general' ? 'is-active' : undefined
                }
                onClick={() => handleTopModeClick('general')}
              >
                综合工作台
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'dramaStudio'}
                className={activeView === 'dramaStudio' ? 'is-active' : undefined}
                onClick={() => handleTopModeClick('drama')}
              >
                短漫剧工作台
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeView === 'imageStudio'}
                className={activeView === 'imageStudio' ? 'is-active' : undefined}
                onClick={() => handleTopModeClick('imageStudio')}
              >
                制图工作台
              </button>
            </div>
          </div>

          <div className="mc-home-topbar-right">
            {account?.user && (
              <UserCreditsBadge
                credits={account.credits}
                refreshing={account.creditsRefreshing}
                onRefresh={account.onRefreshCredits}
              />
            )}

            <Tooltip title="连接与模型设置">
              <AppLink
                className="mc-home-topbar-icon"
                to={appPaths.settings()}
                aria-label="设置"
                onClick={(event) => onNavigate?.(appPaths.settings(), event)}
              >
                <Settings size={16} aria-hidden="true" />
              </AppLink>
            </Tooltip>

            {account ? (
              <AccountMenu {...account} onNavigate={onNavigate} />
            ) : (
              <AppLink
                className="mc-home-login-pill"
                to={appPaths.workspace}
                onClick={(event) => onNavigate?.(appPaths.workspace, event)}
              >
                <LogIn size={14} aria-hidden="true" />
                <span>进入工作台</span>
              </AppLink>
            )}
          </div>
        </header>

        <main
          id="mc-page-main"
          className={`mc-home-stage${activeView === 'dramaStudio' ? ' is-full-bleed' : ''}`}
        >
          {createError && (
            <Alert
              className="mc-home-alert"
              type="error"
              showIcon
              title={createError}
              closable={
                onClearCreateError
                  ? {
                      'aria-label': '关闭错误提示',
                      onClose: onClearCreateError,
                    }
                  : undefined
              }
            />
          )}

          {activeView === 'imageStudio' ? (
            <HomeImageStudioView
              galleryState={effectiveGalleryState}
              imageStudio={imageStudio}
              userId={account?.user?.id}
              galleryRefreshKey={galleryRefreshKey}
              onRequestLogin={() => account?.onRequestLogin()}
              onViewAllAssets={() => selectView('assets')}
              onBackToStudio={() => selectView('studio')}
              onNavigate={onNavigate}
            />
          ) : activeView === 'dramaStudio' ? (
            <HomeDramaStudioView
              embeddedShortcuts={embeddedShortcuts}
              imageStudio={imageStudio}
              userId={account?.user?.id}
              galleryRefreshKey={galleryRefreshKey}
              onRequestLogin={() => account?.onRequestLogin()}
              onViewAllAssets={() => selectView('assets')}
              onBackToStudio={() => selectView('studio')}
              onNavigate={onNavigate}
            />
          ) : activeView === 'assets' ? (
            <section className="mc-home-assets-view" aria-labelledby="mc-home-assets-title">
              <div className="mc-home-view-header">
                <div>
                  <p className="mc-home-eyebrow">ASSETS</p>
                  <h1 id="mc-home-assets-title">
                    {effectiveGalleryState.status === 'anonymous' ? '灵感画廊' : '我的资产'}
                  </h1>
                  <p className="mc-home-view-lead">
                    {effectiveGalleryState.status === 'anonymous'
                      ? '登录后显示当前账户的图片与视频固定版本缩略图。'
                      : '展示当前账户近期生成结果，可在项目画布中直接复用。'}
                  </p>
                </div>
                <AppLink
                  className="mc-home-ghost-link"
                  to={appPaths.workspace}
                  onClick={(event) => onNavigate?.(appPaths.workspace, event)}
                >
                  查看所有项目
                  <ArrowRight size={15} aria-hidden="true" />
                </AppLink>
              </div>
              <HomeGallery state={effectiveGalleryState} onAssetsDeleted={handleAssetsDeleted} />
            </section>
          ) : (
            <>
              <section className="mc-home-hero-block" aria-labelledby="mc-home-title">
                <div className="mc-home-hero-head">
                  <div className="mc-home-title-row">
                    <img
                      src="/brand/lovetv-icon-48.png"
                      alt=""
                      width={34}
                      height={34}
                      className="mc-home-title-mark"
                      aria-hidden="true"
                    />
                    <h1 id="mc-home-title">LoveTV</h1>
                  </div>
                  <p className="mc-home-subtitle">
                    {topMode === 'drama'
                      ? '短漫剧工作台 · 从分镜 Skill 开始创作'
                      : '选一个 Skill 开始创作，点击下方卡片预览结构或直接使用'}
                  </p>
                  {continueProject && continueHref ? (
                    <AppLink
                      className="mc-home-continue-pill"
                      to={continueHref}
                      onClick={(event) => onNavigate?.(continueHref, event)}
                    >
                      <GitBranch size={14} aria-hidden="true" />
                      <span>继续「{continueProject.name}」</span>
                      <ArrowRight size={14} className="mc-home-pill-arrow" aria-hidden="true" />
                    </AppLink>
                  ) : (
                    <button
                      type="button"
                      className="mc-home-continue-pill"
                      disabled={creatingCanvas}
                      onClick={() => triggerCreateCanvas({ name: '未命名画布' })}
                    >
                      <GitBranch size={14} aria-hidden="true" />
                      <span>进入自由画布</span>
                      <ArrowRight size={14} className="mc-home-pill-arrow" aria-hidden="true" />
                    </button>
                  )}
                </div>

                <div className="mc-home-composer" role="region" aria-label="快捷创作台">
                  <input
                    ref={tempFileInputRef}
                    type="file"
                    multiple
                    accept="image/*,audio/*,video/*,text/*,.md,.json"
                    aria-label="选择临时参考文件"
                    className="mc-home-hidden-file-input"
                    onChange={(event) => {
                      const files = event.target.files;
                      if (files && files.length > 0 && imageStudio) {
                        void imageStudio.uploadTempFiles(files);
                      }
                      event.target.value = '';
                    }}
                  />
                  <div className="mc-home-composer-top">
                    <Tooltip title={imageStudio ? '上传临时参考文件给模型使用' : '新建空白画布'}>
                      <button
                        type="button"
                        className="mc-home-composer-plus"
                        aria-label={imageStudio ? '上传临时参考文件' : '新建空白画布'}
                        disabled={creatingCanvas}
                        onClick={() => {
                          if (imageStudio) {
                            tempFileInputRef.current?.click();
                          } else {
                            triggerCreateCanvas({ name: '未命名画布' });
                          }
                        }}
                      >
                        <Plus size={16} aria-hidden="true" />
                      </button>
                    </Tooltip>

                    {imageStudio?.tempFiles.map((file) => (
                      <span
                        key={file.localId}
                        className={`mc-home-temp-file-chip is-${file.status}`}
                        title={file.error ?? file.name}
                      >
                        {file.previewUrl ? (
                          <img
                            src={file.previewUrl}
                            alt=""
                            className="mc-home-temp-file-thumb"
                            aria-hidden="true"
                          />
                        ) : (
                          <FileText size={13} aria-hidden="true" />
                        )}
                        <span className="mc-home-temp-file-name">{file.name}</span>
                        {file.status === 'uploading' && (
                          <span className="mc-home-temp-file-meta">
                            <Loader2 size={11} className="mc-home-spin" aria-hidden="true" />
                            {file.progress}%
                          </span>
                        )}
                        {file.status === 'error' && (
                          <span className="mc-home-temp-file-meta is-error">失败</span>
                        )}
                        <button
                          type="button"
                          aria-label={`移除参考文件 ${file.name}`}
                          onClick={() => imageStudio.removeTempFile(file.localId)}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                    {optimizedMeta && selectedTemplate?.id === optimizedMeta.templateId && (
                      <div className="mc-home-optimized-bar" role="status">
                        <Wand2 size={12} aria-hidden="true" />
                        <span>
                          已由「{selectedTemplate.title}」
                          {optimizedMeta.modelAlias ? `（${optimizedMeta.modelAlias}）` : ''}
                          {optimizedMeta.syncedMjParams
                            ? '生成新提示词并自动填入 MJ 参数，可直接修改后生成'
                            : '生成新提示词，可直接修改后生成'}
                        </span>
                        <button
                          type="button"
                          className="mc-home-undo-btn"
                          onClick={handleUndoOptimize}
                        >
                          <Undo2 size={12} aria-hidden="true" />
                          <span>撤销优化</span>
                        </button>
                      </div>
                    )}
                  </div>

                  <textarea
                    ref={composerInputRef}
                    rows={5}
                    className="mc-home-composer-input"
                    aria-label="创作想法或提示词"
                    placeholder={
                      selectedTemplate
                        ? selectedTemplate.inputPlaceholder
                        : directGenerateMode
                          ? '输入画面描述，点击左上 + 上传参考图，选好模型后直接生成图片…'
                          : '点「技能」挑一个创作流，或直接输入你的画面与分镜想法…'
                    }
                    {...composerBinding}
                    onPaste={handleComposerPaste}
                  />

                  <div className="mc-home-composer-bar">
                    <div className="mc-home-composer-actions">
                      {imageStudio && (
                        <HomeComposerModelPopover
                          mediaKind={activeModelKind}
                          models={activeModels}
                          selectedModel={activeSelectedModel}
                          selectedModelKey={activeSelectedModelKey}
                          loading={imageStudio.modelsLoading}
                          error={imageStudio.modelsError}
                          signedIn={Boolean(account?.user)}
                          onSelectModel={handleSelectModel}
                          onRefresh={imageStudio.refreshModels}
                          onRequestLogin={() => account?.onRequestLogin()}
                          onNavigate={onNavigate}
                        />
                      )}

                      <div className="mc-home-tool-pill-group">
                        <Popover
                          open={skillPopoverOpen}
                          onOpenChange={setSkillPopoverOpen}
                          trigger={['click']}
                          placement="topLeft"
                          destroyOnHidden
                          styles={{ container: { padding: 0 } }}
                          content={
                            <div
                              className="mc-home-skill-popover"
                              role="region"
                              aria-label="选择技能"
                            >
                              <div
                                className="mc-home-skill-picker-tabs"
                                role="group"
                                aria-label="技能类型筛选"
                              >
                                <button
                                  type="button"
                                  className={skillPickerFilter === 'all' ? 'is-active' : undefined}
                                  aria-pressed={skillPickerFilter === 'all'}
                                  onClick={() => setSkillPickerFilter('all')}
                                >
                                  全部 ({skillCounts.all})
                                </button>
                                <button
                                  type="button"
                                  className={
                                    skillPickerFilter === 'image' ? 'is-active' : undefined
                                  }
                                  aria-pressed={skillPickerFilter === 'image'}
                                  onClick={() => setSkillPickerFilter('image')}
                                >
                                  图片 ({skillCounts.image})
                                </button>
                                <button
                                  type="button"
                                  className={
                                    skillPickerFilter === 'video' ? 'is-active' : undefined
                                  }
                                  aria-pressed={skillPickerFilter === 'video'}
                                  onClick={() => setSkillPickerFilter('video')}
                                >
                                  视频 ({skillCounts.video})
                                </button>
                              </div>

                              <label className="mc-home-skill-picker-search">
                                <Search size={13} aria-hidden="true" />
                                <input
                                  type="search"
                                  value={skillPickerQuery}
                                  placeholder="搜索名称、分类或 /slug"
                                  aria-label="筛选技能"
                                  onChange={(event) => setSkillPickerQuery(event.target.value)}
                                />
                              </label>

                              {selectedTemplate && (
                                <button
                                  type="button"
                                  className="mc-home-skill-picker-clear"
                                  onClick={() => {
                                    setSelectedTemplateId(null);
                                    setOptimizedMeta(null);
                                    imageStudio?.clearOptimizeError?.();
                                    setSkillPopoverOpen(false);
                                  }}
                                >
                                  <X size={12} aria-hidden="true" />
                                  <span>取消使用当前技能</span>
                                </button>
                              )}

                              <div className="mc-home-skill-picker-list" role="list">
                                {pickerSkills.length === 0 ? (
                                  <div className="mc-home-skill-picker-empty">没有匹配的技能</div>
                                ) : (
                                  pickerSkills.map((item) => {
                                    const active = selectedTemplateId === item.id;
                                    return (
                                      <div key={item.id} role="listitem">
                                        <button
                                          type="button"
                                          className={`mc-home-skill-picker-item${active ? ' is-active' : ''}`}
                                          aria-pressed={active}
                                          onClick={() => handleUseTemplate(item)}
                                        >
                                          <span className="mc-home-skill-picker-item-main">
                                            <strong>{item.title}</strong>
                                            <code className="mc-home-skill-picker-slug">
                                              {item.slug}
                                            </code>
                                          </span>
                                          <span className="mc-home-skill-picker-item-meta">
                                            <small>{item.category}</small>
                                            <em
                                              className={`mc-home-skill-kind-tag is-${item.kind}`}
                                            >
                                              {item.kind === 'video' ? '视频' : '图片'}
                                            </em>
                                          </span>
                                        </button>
                                      </div>
                                    );
                                  })
                                )}
                              </div>
                            </div>
                          }
                        >
                          <button
                            type="button"
                            className={`mc-home-tool-btn${selectedTemplate ? ' is-selected-skill' : ''}${skillPopoverOpen ? ' is-open' : ''}`}
                            aria-expanded={skillPopoverOpen}
                          >
                            <Sparkles size={14} aria-hidden="true" />
                            <span>{selectedTemplate ? selectedTemplate.title : '技能'}</span>
                            {selectedTemplate && <ChevronDown size={12} aria-hidden="true" />}
                          </button>
                        </Popover>
                        {selectedTemplate && (
                          <button
                            type="button"
                            className="mc-home-inline-clear"
                            aria-label="移除已选技能"
                            onClick={() => {
                              setSelectedTemplateId(null);
                              setOptimizedMeta(null);
                              imageStudio?.clearOptimizeError?.();
                            }}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      {selectedTemplate && imageStudio?.optimizePromptWithSkill && (
                        <div className="mc-home-optimize-group">
                          {imageStudio.setSelectedTextModelKey && (
                            <HomeComposerModelPopover
                              mediaKind="text"
                              compact
                              triggerAriaLabel="选择推理模型"
                              models={imageStudio.textModels ?? []}
                              selectedModel={imageStudio.selectedTextModel ?? null}
                              selectedModelKey={imageStudio.selectedTextModelKey}
                              loading={imageStudio.modelsLoading}
                              error={imageStudio.modelsError}
                              signedIn={Boolean(account?.user)}
                              onSelectModel={(key) => imageStudio.setSelectedTextModelKey?.(key)}
                              onRefresh={imageStudio.refreshModels}
                              onRequestLogin={() => account?.onRequestLogin()}
                              onNavigate={onNavigate}
                            />
                          )}
                          <Tooltip
                            title={
                              imageStudio.selectedTextModel
                                ? `使用推理模型 ${imageStudio.selectedTextModel.id} 按当前 Skill 改写提示词`
                                : '使用默认推理模型按当前 Skill 改写提示词'
                            }
                          >
                            <button
                              type="button"
                              className={`mc-home-tool-btn mc-home-optimize-btn${imageStudio.optimizingPrompt ? ' is-loading' : ''}`}
                              aria-label="优化提示词"
                              disabled={imageStudio.optimizingPrompt}
                              onClick={() => void handleOptimizePrompt()}
                            >
                              {imageStudio.optimizingPrompt ? (
                                <Loader2 size={13} className="mc-home-spin" aria-hidden="true" />
                              ) : (
                                <Wand2 size={13} aria-hidden="true" />
                              )}
                              <span>{imageStudio.optimizingPrompt ? '优化中…' : '优化提示词'}</span>
                            </button>
                          </Tooltip>
                        </div>
                      )}

                      <div className="mc-home-tool-pill-group">
                        <Dropdown menu={{ items: quickStyleItems }} trigger={['click']}>
                          <button
                            type="button"
                            className={`mc-home-tool-btn${selectedStyle ? ' is-selected-style' : ''}`}
                          >
                            <Palette size={14} aria-hidden="true" />
                            <span>{selectedStyle ?? '风格'}</span>
                          </button>
                        </Dropdown>
                        {selectedStyle && (
                          <button
                            type="button"
                            className="mc-home-inline-clear"
                            aria-label="移除风格预设"
                            onClick={() => setSelectedStyle(null)}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      <Popover
                        open={assetPopoverOpen}
                        onOpenChange={setAssetPopoverOpen}
                        trigger={['hover', 'click']}
                        placement="top"
                        mouseEnterDelay={0.08}
                        mouseLeaveDelay={0.18}
                        destroyOnHidden
                        styles={{ container: { padding: 0 } }}
                        content={
                          <HomeComposerAssetPopover
                            open={assetPopoverOpen}
                            userId={account?.user?.id}
                            refreshKey={galleryRefreshKey}
                            attachedAssetIds={attachedAssetIds}
                            onSelectAsset={(asset) => {
                              imageStudio?.attachExistingAsset(asset);
                              setAssetPopoverOpen(false);
                            }}
                            onRequestLogin={() => {
                              setAssetPopoverOpen(false);
                              account?.onRequestLogin();
                            }}
                            onViewAllAssets={() => {
                              setAssetPopoverOpen(false);
                              selectView('assets');
                            }}
                          />
                        }
                      >
                        <button
                          type="button"
                          className={`mc-home-tool-btn${assetPopoverOpen ? ' is-open' : ''}`}
                          aria-label="选择个人资产"
                          aria-expanded={assetPopoverOpen}
                          onClick={() => setAssetPopoverOpen((open) => !open)}
                        >
                          <Images size={14} aria-hidden="true" />
                          <span>资产</span>
                        </button>
                      </Popover>

                      {imageStudio && activeModelKind === 'image' && isMjImageModel ? (
                        <HomeComposerMidjourneyPopover
                          value={mjParams}
                          prompt={composerText}
                          aspectRatio={activeAspectRatio}
                          disabled={imageStudio.submitting}
                          onAspectRatioChange={setActiveAspectRatio}
                          onChange={setMjParams}
                        />
                      ) : (
                        <>
                          <Popover
                            open={aspectPopoverOpen}
                            onOpenChange={setAspectPopoverOpen}
                            trigger={['hover', 'click']}
                            placement="top"
                            mouseEnterDelay={0.08}
                            mouseLeaveDelay={0.15}
                            destroyOnHidden
                            styles={{ container: { padding: 0 } }}
                            content={
                              <div
                                className="mc-home-popover-card"
                                role="group"
                                aria-label="画面比例"
                              >
                                <p className="mc-home-popover-title">画面比例</p>
                                <div className="mc-home-ratio-grid">
                                  {HOME_ASPECT_RATIOS.map((ratio) => {
                                    const meta = HOME_RATIO_META[ratio];
                                    const active = activeAspectRatio === ratio;
                                    return (
                                      <button
                                        key={ratio}
                                        type="button"
                                        className={`mc-home-ratio-option${active ? ' is-active' : ''}`}
                                        aria-pressed={active}
                                        onClick={() => {
                                          setActiveAspectRatio(ratio);
                                          setAspectPopoverOpen(false);
                                        }}
                                      >
                                        <span className="mc-home-ratio-box-wrap" aria-hidden="true">
                                          <span
                                            className="mc-home-ratio-box"
                                            style={{ width: meta.w, height: meta.h }}
                                          />
                                        </span>
                                        <strong>{ratio}</strong>
                                        <span>{meta.label}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            }
                          >
                            <button
                              type="button"
                              className={`mc-home-tool-btn${aspectPopoverOpen ? ' is-open' : ''}`}
                              aria-label={`选择画面比例，当前 ${activeAspectRatio}`}
                              aria-expanded={aspectPopoverOpen}
                              onClick={() => setAspectPopoverOpen((open) => !open)}
                            >
                              <span>{activeAspectRatio}</span>
                            </button>
                          </Popover>

                          {imageStudio && activeModelKind === 'image' && (
                            <Popover
                              open={resolutionPopoverOpen}
                              onOpenChange={setResolutionPopoverOpen}
                              trigger={['hover', 'click']}
                              placement="top"
                              mouseEnterDelay={0.08}
                              mouseLeaveDelay={0.15}
                              destroyOnHidden
                              styles={{ container: { padding: 0 } }}
                              content={
                                <div
                                  className="mc-home-popover-card"
                                  role="group"
                                  aria-label="清晰度"
                                >
                                  <p className="mc-home-popover-title">清晰度</p>
                                  <div className="mc-home-resolution-grid">
                                    {HOME_RESOLUTION_META.map((item) => {
                                      const selected = (activeResolution ?? '') === item.value;
                                      return (
                                        <button
                                          key={item.value || 'default'}
                                          type="button"
                                          className={`mc-home-resolution-option${selected ? ' is-active' : ''}`}
                                          aria-pressed={selected}
                                          onClick={() => {
                                            setActiveResolution(item.value || undefined);
                                            setResolutionPopoverOpen(false);
                                          }}
                                        >
                                          <strong>{item.label}</strong>
                                          <span>{item.hint}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              }
                            >
                              <button
                                type="button"
                                className={`mc-home-tool-btn${resolutionPopoverOpen ? ' is-open' : ''}`}
                                aria-label={`选择清晰度，当前 ${activeResolution ?? '默认'}`}
                                aria-expanded={resolutionPopoverOpen}
                                onClick={() => setResolutionPopoverOpen((open) => !open)}
                              >
                                <span>{activeResolution ?? '默认'}</span>
                              </button>
                            </Popover>
                          )}
                        </>
                      )}
                    </div>

                    {directGenerateMode && imageStudio ? (
                      <Tooltip
                        title={
                          submitPrice
                            ? `使用所选模型直接生成图片 · ${submitPrice.detail}`
                            : '使用所选模型直接生成图片'
                        }
                      >
                        <button
                          type="button"
                          className={`mc-home-send-btn${submitPrice ? ' has-price' : ''}`}
                          aria-label="生成图片"
                          disabled={imageStudio.submitting}
                          onClick={() => {
                            const hasOptimizedForCurrentSkill = Boolean(
                              optimizedMeta &&
                              selectedTemplate &&
                              optimizedMeta.templateId === selectedTemplate.id,
                            );
                            const combinedPrompt = hasOptimizedForCurrentSkill
                              ? composerText.trim()
                              : composeSkillPrompt(selectedTemplate, composerText);
                            void imageStudio.generateImage({
                              prompt: combinedPrompt,
                              styleLabel: selectedStyle,
                              aspectRatio: activeAspectRatio,
                              resolution: isMjImageModel ? undefined : activeResolution,
                              ...(isMjImageModel ? { midjourney: mjParams } : {}),
                            });
                          }}
                        >
                          {imageStudio.submitting ? (
                            <Loader2 size={16} className="mc-home-spin" aria-hidden="true" />
                          ) : submitPrice ? (
                            <>
                              <span
                                className="mc-home-send-price"
                                data-testid="home-studio-submit-price"
                              >
                                <Coins size={13} aria-hidden="true" />
                                <span>{submitPrice.label}</span>
                              </span>
                              <ArrowUp size={15} aria-hidden="true" />
                            </>
                          ) : (
                            <ArrowUp size={16} aria-hidden="true" />
                          )}
                        </button>
                      </Tooltip>
                    ) : (
                      <Tooltip title="创建画布并进入（不自动扣费生成）">
                        <button
                          type="button"
                          className="mc-home-send-btn"
                          aria-label="创建画布并进入"
                          disabled={creatingCanvas}
                          onClick={handleComposerSubmit}
                        >
                          <ArrowUp size={16} aria-hidden="true" />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                </div>

                {imageStudio?.optimizeError && (
                  <Alert
                    className="mc-home-alert"
                    type="warning"
                    showIcon
                    closable
                    title={imageStudio.optimizeError}
                    onClose={() => imageStudio.clearOptimizeError?.()}
                  />
                )}

                {imageStudio?.submitError && (
                  <Alert
                    className="mc-home-alert"
                    type="error"
                    showIcon
                    title={imageStudio.submitError}
                    closable={{
                      'aria-label': '关闭生成错误提示',
                      onClose: imageStudio.clearSubmitError,
                    }}
                  />
                )}
              </section>

              <section
                className="mc-home-templates-section"
                aria-labelledby="mc-home-templates-title"
              >
                <div className="mc-home-scope-tabs" role="tablist" aria-label="广场视图">
                  <button
                    type="button"
                    role="tab"
                    id="mc-home-templates-title"
                    aria-selected={templateScope === 'public'}
                    className={templateScope === 'public' ? 'is-active' : undefined}
                    onClick={() => setTemplateScope('public')}
                  >
                    技能
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={templateScope === 'favorites'}
                    className={templateScope === 'favorites' ? 'is-active' : undefined}
                    onClick={() => setTemplateScope('favorites')}
                  >
                    收藏 ({favoriteIds.length})
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={templateScope === 'works'}
                    className={templateScope === 'works' ? 'is-active' : undefined}
                    onClick={() => setTemplateScope('works')}
                  >
                    {effectiveGalleryState.status !== 'anonymous' &&
                    effectiveGalleryState.assets.length > 0
                      ? `我的作品 (${effectiveGalleryState.assets.length})`
                      : '我的作品'}
                  </button>
                </div>

                {templateScope === 'works' ? (
                  <div className="mc-home-inline-works">
                    <HomeGallery
                      state={effectiveGalleryState}
                      onAssetsDeleted={handleAssetsDeleted}
                    />
                  </div>
                ) : (
                  <>
                    <div className="mc-home-filter-row">
                      <div className="mc-home-categories" role="group" aria-label="技能分类">
                        <button
                          type="button"
                          className={`mc-home-cat-chip${activeCategory === 'all' ? ' is-active' : ''}`}
                          aria-pressed={activeCategory === 'all'}
                          onClick={() => setActiveCategory('all')}
                        >
                          全部
                        </button>
                        {HOME_TEMPLATE_CATEGORIES.map((category) => (
                          <button
                            key={category}
                            type="button"
                            className={`mc-home-cat-chip${activeCategory === category ? ' is-active' : ''}`}
                            aria-pressed={activeCategory === category}
                            onClick={() => setActiveCategory(category)}
                          >
                            {category}
                          </button>
                        ))}
                      </div>

                      <div className="mc-home-search-wrap">
                        <label className="mc-home-search">
                          <span className="mc-visually-hidden">搜索技能</span>
                          <Input
                            type="search"
                            placeholder="搜索 Skill / 分类 / /slug"
                            {...searchBinding}
                          />
                          <Search size={14} aria-hidden="true" />
                        </label>
                        <Tooltip title="新建空白画布">
                          <button
                            type="button"
                            className="mc-home-circle-add"
                            aria-label="快速新建画布"
                            disabled={creatingCanvas}
                            onClick={() => triggerCreateCanvas({ name: '未命名画布' })}
                          >
                            <Plus size={16} aria-hidden="true" />
                          </button>
                        </Tooltip>
                      </div>
                    </div>

                    {filteredTemplates.length === 0 ? (
                      <div className="mc-home-empty-templates">
                        <strong>没有匹配的技能</strong>
                        <span>试试切换分类，或清空搜索关键词。</span>
                      </div>
                    ) : (
                      <div className="mc-home-templates-grid" role="list" aria-label="技能列表">
                        {filteredTemplates.map((template) => {
                          const isFav = favoriteIds.includes(template.id);
                          const isSelected = selectedTemplateId === template.id;
                          return (
                            <article
                              key={template.id}
                              role="listitem"
                              className={`mc-home-template-card${isSelected ? ' is-selected' : ''}`}
                            >
                              <div
                                className="mc-home-template-cover"
                                style={{
                                  background: `linear-gradient(135deg, ${template.coverGradient[0]}, ${template.coverGradient[1]})`,
                                }}
                                onClick={() => setDetailTemplate(template)}
                              >
                                {template.coverSrc ? (
                                  <img
                                    src={template.coverSrc}
                                    alt=""
                                    loading="lazy"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <svg
                                    className="mc-home-template-cover-art"
                                    viewBox="0 0 240 150"
                                    preserveAspectRatio="xMidYMid slice"
                                    aria-hidden="true"
                                  >
                                    <circle cx="196" cy="34" r="54" fill="rgba(255,255,255,0.08)" />
                                    <circle cx="42" cy="132" r="46" fill="rgba(255,255,255,0.05)" />
                                    <path
                                      d="M0 108 Q64 78 128 96 T240 62"
                                      fill="none"
                                      stroke="rgba(255,255,255,0.16)"
                                      strokeWidth="1.2"
                                    />
                                    <path
                                      d="M0 124 Q72 94 140 112 T240 80"
                                      fill="none"
                                      stroke="rgba(255,255,255,0.1)"
                                      strokeWidth="1"
                                    />
                                    <rect
                                      x="162"
                                      y="48"
                                      width="52"
                                      height="32"
                                      rx="6"
                                      fill="rgba(255,255,255,0.06)"
                                      stroke="rgba(255,255,255,0.16)"
                                      strokeWidth="1"
                                    />
                                  </svg>
                                )}
                                <span className="mc-home-template-kind">
                                  {template.kind === 'video' ? '视频' : '图片'}
                                </span>
                                <code className="mc-home-template-slug">{template.slug}</code>
                              </div>

                              <div className="mc-home-template-body">
                                <div className="mc-home-template-head">
                                  <button
                                    type="button"
                                    className="mc-home-template-title"
                                    onClick={() => setDetailTemplate(template)}
                                  >
                                    {template.title}
                                  </button>
                                </div>

                                <p
                                  className="mc-home-template-desc"
                                  onClick={() => setDetailTemplate(template)}
                                >
                                  {template.description}
                                </p>

                                <div className="mc-home-template-meta">
                                  <span className="mc-home-template-license">
                                    {template.category} · {template.license}
                                  </span>
                                  <div className="mc-home-template-card-actions">
                                    <button
                                      type="button"
                                      className={`mc-home-fav-btn${isFav ? ' is-active' : ''}`}
                                      aria-label={
                                        isFav
                                          ? `取消收藏 ${template.title}`
                                          : `收藏 ${template.title}`
                                      }
                                      aria-pressed={isFav}
                                      onClick={() => toggleFavorite(template.id)}
                                    >
                                      <Star
                                        size={14}
                                        fill={isFav ? 'currentColor' : 'none'}
                                        aria-hidden="true"
                                      />
                                    </button>
                                    <button
                                      type="button"
                                      className={`mc-home-template-use-btn${isSelected ? ' is-active' : ''}`}
                                      aria-label={`使用 ${template.title}`}
                                      aria-pressed={isSelected}
                                      onClick={() => handleUseTemplate(template)}
                                    >
                                      {isSelected ? '已使用' : '使用'}
                                    </button>
                                  </div>
                                </div>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}
              </section>
            </>
          )}
        </main>

        {activeView === 'studio' && imageStudio && imageStudio.jobs.length > 0 && (
          <HomeGenerationResults
            layout="sideStack"
            jobs={imageStudio.jobs}
            onUseAsReference={(asset) => imageStudio.attachExistingAsset(asset)}
            onCancelJob={(runId) => void imageStudio.cancelJob(runId)}
            onRemoveJob={imageStudio.removeJob}
            onNavigate={onNavigate}
          />
        )}
      </div>

      {/* 公开模板详情弹窗 */}
      <Modal
        open={Boolean(detailTemplate)}
        onCancel={() => {
          setDetailTemplate(null);
          setCopiedPrompt(false);
        }}
        width={680}
        footer={null}
        destroyOnHidden
        title={
          detailTemplate ? (
            <div className="mc-home-modal-title">
              <span>{detailTemplate.title}</span>
              <div className="mc-home-modal-badges">
                <span>{detailTemplate.slug}</span>
                <span>{detailTemplate.kind === 'video' ? '视频 Skill' : '图片 Skill'}</span>
                <span>{detailTemplate.category}</span>
                <span>{detailTemplate.license}</span>
              </div>
            </div>
          ) : null
        }
      >
        {detailTemplate && (
          <div className="mc-home-modal-body">
            <p className="mc-home-modal-desc">{detailTemplate.description}</p>

            <div className="mc-home-modal-usage">
              <strong>使用方法</strong>
              <p>{detailTemplate.usageGuide}</p>
            </div>

            <div className="mc-home-modal-meta-row">
              <span>
                来源：
                {detailTemplate.sourceRepoUrl ? (
                  <a
                    href={detailTemplate.sourceRepoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mc-home-source-link"
                  >
                    {detailTemplate.sourceLabel}
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                ) : (
                  <strong>{detailTemplate.sourceLabel}</strong>
                )}
              </span>
              <span>
                {detailTemplate.nodes.length} 节点 · {detailTemplate.edges.length} 连线
              </span>
            </div>

            <div className="mc-home-modal-block">
              <div className="mc-home-modal-block-head">
                <strong>工作流节点结构（脱敏预览）</strong>
              </div>
              <div className="mc-home-topology-wrap">
                <TemplateTopologySvg template={detailTemplate} />
              </div>
            </div>

            <div className="mc-home-modal-grid">
              <div className="mc-home-modal-card">
                <strong>克隆后需替换的参考槽位</strong>
                <ul>
                  {detailTemplate.referenceSlots.map((slot) => (
                    <li key={slot}>{slot}</li>
                  ))}
                </ul>
              </div>
              <div className="mc-home-modal-card">
                <strong>推荐模型（进入画布自选分组）</strong>
                <div className="mc-home-chip-wrap">
                  {detailTemplate.models.map((model) => (
                    <span key={model} className="mc-home-model-tag">
                      {model}
                    </span>
                  ))}
                </div>
                <p>不携带原账号凭据与私有素材，手动运行前不会扣费。</p>
              </div>
            </div>

            <div className="mc-home-modal-block">
              <div className="mc-home-modal-block-head">
                <strong>参考提示词范式</strong>
                <button
                  type="button"
                  className="mc-home-inline-link"
                  onClick={() => void handleCopyPattern(detailTemplate.promptPattern)}
                >
                  {copiedPrompt ? (
                    <>
                      <Check size={13} aria-hidden="true" />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy size={13} aria-hidden="true" />
                      复制范式
                    </>
                  )}
                </button>
              </div>
              <pre className="mc-home-prompt-pre">{detailTemplate.promptPattern}</pre>
            </div>

            <div className="mc-home-modal-actions">
              <button
                type="button"
                className="mc-home-ghost-btn"
                onClick={() => toggleFavorite(detailTemplate.id)}
              >
                <Star
                  size={14}
                  fill={favoriteIds.includes(detailTemplate.id) ? 'currentColor' : 'none'}
                  aria-hidden="true"
                />
                {favoriteIds.includes(detailTemplate.id) ? '已收藏' : '收藏'}
              </button>
              <div className="mc-home-modal-actions-right">
                <Button
                  type="button"
                  className="mc-home-ghost-btn"
                  onClick={() => handleUseTemplate(detailTemplate)}
                >
                  使用此 Skill
                </Button>
                <Button
                  type="button"
                  className="mc-home-ghost-btn"
                  onClick={() => handleFillTemplate(detailTemplate)}
                >
                  填入创作框
                </Button>
                <Button
                  type="button"
                  className="mc-home-primary-btn"
                  disabled={creatingCanvas}
                  onClick={() => handleCloneTemplate(detailTemplate)}
                >
                  <span>克隆到我的画布</span>
                  <ArrowRight size={15} aria-hidden="true" />
                </Button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* 常见问题弹窗 */}
      <Modal
        open={faqOpen}
        onCancel={() => setFaqOpen(false)}
        footer={null}
        width={620}
        title="常见问题"
      >
        <Collapse
          className="mc-home-faq-list"
          ghost
          expandIconPlacement="end"
          items={homeFaqItems.map((item) => ({
            key: item.question,
            label: item.question,
            children: <p>{item.answer}</p>,
          }))}
        />
      </Modal>

      {/* Canvas MCP 提示弹窗 */}
      <Modal
        open={mcpInfoOpen}
        onCancel={() => setMcpInfoOpen(false)}
        footer={null}
        width={480}
        title="Canvas MCP 已就绪"
      >
        <div className="mc-home-mcp-modal">
          <p>
            你可以通过 Canvas MCP 让 AI Agent 读取项目画布、同步角色/场景参考引用并查询运行记录。
            所有生成仍须明确指令触发，默认不会自动运行。
          </p>
          <AppLink
            className="mc-home-primary-link"
            to={appPaths.settings()}
            onClick={(event) => {
              setMcpInfoOpen(false);
              onNavigate?.(appPaths.settings(), event);
            }}
          >
            前往设置查看接入信息
            <ArrowRight size={15} aria-hidden="true" />
          </AppLink>
        </div>
      </Modal>
    </div>
  );
}
