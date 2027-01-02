import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Copy,
  ChevronsDownUp,
  ChevronsUpDown,
  FileText,
  Pencil,
  Library,
  History,
  LocateFixed,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Slash,
  RotateCcw,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import {
  CANVAS_ASSISTANT_MODES,
  CANVAS_ASSISTANT_MAX_REFERENCES,
  type PromptSkill,
  CANVAS_ASSISTANT_REASONING_EFFORTS,
  type CanvasAssistantMode,
  type AssistantWorkspaceFile,
  type CanvasAssistantModelSelection,
  type CanvasAssistantNodeCitation,
  type CanvasAssistantReasoningEffort,
  type CanvasAssistantReference,
  type CanvasAssistantStreamEvent,
} from '@multimodal-canvas/domain';
import { isImeKeyboardEvent } from '../ime';
import { useAssistantWorkspace, type WorkspaceContinuation } from './AssistantWorkspace';
import { AssistantMessageText } from './AssistantMessageText';
import { AssistantModelPicker } from './AssistantModelPicker';
import { AssistantTurnNav } from './AssistantTurnNav';
import { AssistantInstructionsEditor } from './AssistantInstructionsEditor';
import {
  assistantInstructionsClient,
  type AssistantInstructionsClient,
} from './assistant-instructions-client';
import { useAccountInstructions } from './useAccountInstructions';
import { AssistantSkills } from './AssistantSkills';
import { AssistantConversationSidebar } from './AssistantConversationSidebar';
import {
  AssistantWindowShell,
  type AssistantDesktopMode,
  type AssistantMobileMode,
} from './AssistantWindowShell';
import {
  AssistantApiError,
  describeAssistantNetworkError,
  fetchAssistantNetworkState,
  fetchAssistantReceipt,
  fetchAssistantTurnStatus,
  filterAssistantTextModels,
  pickDefaultAssistantModelSelection,
  resolveRestoredModelSelection,
  streamAssistantTurn,
  updateAssistantNetworkState,
  type AssistantCatalogTextModel,
  type AssistantNetworkState,
} from './assistant-client';
import {
  assistantReferenceKey,
  freezeCanvasSelection,
  mergeAssistantReferences,
  removeAssistantReference,
  resolveNodeCitationTarget,
  searchMentionCandidates,
  searchSkillCandidates,
  type AssistantAssetCandidate,
  type AssistantCanvasNodeSummary,
  type AssistantSkillCandidate,
} from './assistant-context';
import {
  createAssistantStorage,
  createEmptyConversation,
  type AssistantConversationRecord,
  type AssistantMessageRecord,
  type AssistantStorage,
} from './assistant-storage';
import './assistant-panel.css';

const MODE_LABELS: Record<CanvasAssistantMode, string> = {
  agent: 'Agent',
  ask: 'Ask',
  plan: 'Plan',
};

const MODE_DESCRIPTIONS: Record<CanvasAssistantMode, string> = {
  agent: '可直接读取、编辑、连线和运行画布节点（与 MCP 能力一致）',
  ask: '只读问答与排查，不修改画布也不触发生成',
  plan: '只读分析与规划方案，不修改画布也不触发生成',
};

const MODE_STARTERS = {
  agent: '概览当前画布',
  ask: '当前画布有哪些素材？',
  plan: '为当前画布拟一份下一步计划',
} satisfies Record<CanvasAssistantMode, string>;

const MESSAGE_STATUS_LABELS: Partial<Record<AssistantMessageRecord['status'], string>> = {
  streaming: '生成中…',
  interrupted: '已中断',
  aborted: '已停止',
  failed: '失败',
};

const FOLLOW_SCROLL_THRESHOLD = 12;
const SHOW_LATEST_THRESHOLD = 56;
const VISIBLE_SELECTION_COUNT = 3;

const REASONING_LABELS: Record<CanvasAssistantReasoningEffort, string> = {
  minimal: 'minimal',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'Xhigh',
  max: 'max',
  ultra: 'ultra',
};

const TOOL_LABELS: Record<string, string> = {
  web_search: '联网搜索',
  web_fetch: '网页抓取',
  get_canvas: '读取画布',
  apply_canvas_operations: '编辑画布',
  run_node: '运行节点',
  list_assets: '查看画布素材',
  list_models: '查看可用模型',
  get_image: '查看图片',
  create_asset_share_link: '生成分享链接',
  list_project_runs: '查询运行记录',
  get_run: '查询运行状态',
  cancel_run: '取消运行',
  list_prompt_skills: '查看技能列表',
  get_prompt_skill: '读取技能详情',
};

const TRACE_STATUS_LABELS: Record<string, string> = {
  running: '执行中',
  succeeded: '已完成',
  failed: '失败',
  blocked: '已拦截',
};

function makeLocalId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function describeReference(
  ref: CanvasAssistantReference,
  nodes: readonly AssistantCanvasNodeSummary[],
  assets: readonly AssistantAssetCandidate[],
  skills: readonly AssistantSkillCandidate[],
): string {
  if (ref.type === 'node') {
    const found = nodes.find((n) => n.id === ref.nodeId);
    return `节点: ${found?.label?.trim() || ref.nodeId}`;
  }
  if (ref.type === 'asset') {
    const found = assets.find((a) => a.assetId === ref.assetId && a.version === ref.version);
    return `素材: ${found?.name || ref.assetId} v${ref.version}`;
  }
  const found = skills.find((s) => s.id === ref.skillId);
  return `技能: ${found?.name || ref.skillId}`;
}

function stripTrailingTrigger(draft: string, trigger: '@' | '/'): string {
  const index = draft.lastIndexOf(trigger);
  if (index === -1) return draft;
  const suffix = draft.slice(index + 1);
  if (/\s/.test(suffix)) return draft;
  return draft.slice(0, index).trimEnd();
}

export type CanvasAssistantPanelProps = {
  accountId: string;
  projectId: string;
  presentation?: 'canvas' | 'page';
  isMobile?: boolean;
  canvasRevision: number;
  nodes: readonly AssistantCanvasNodeSummary[];
  selectedNodeIds: readonly string[];
  assets: readonly AssistantAssetCandidate[];
  skills: readonly AssistantSkillCandidate[];
  onLibraryChange?: (skills: PromptSkill[]) => void;
  onRequestSkills?: () => void;
  models: readonly AssistantCatalogTextModel[];
  dropActive?: boolean;
  droppedNode?: { nonce: number; nodeId: string } | null;
  ballRef?: RefObject<HTMLButtonElement | null>;
  storage?: AssistantStorage;
  instructionsClient?: AssistantInstructionsClient;
  fetchImpl?: typeof globalThis.fetch;
  networkFetchImpl?: typeof globalThis.fetch;
  onRefreshModels?: () => Promise<unknown> | void;
  onLocateNode: (nodeId: string) => void;
  onCanvasChanged?: (revision: number) => void;
  onSidebarWidthChange?: (width: number) => void;
};

/**
 * 画布内置助手完整组件：
 * 整合自由拖动悬浮球/窗口壳、主题自适应 UI、底部模型与推理强度浮层、
 * 默认 gemini-漫剧专用 · gemini-4-hydrogen-times · high 选型、直接画布交互、IndexedDB 多会话存储与只读恢复。
 */
export const CanvasAssistantPanel = memo(function CanvasAssistantPanel(
  props: CanvasAssistantPanelProps,
) {
  return (
    <ScopedAssistantPanel key={JSON.stringify([props.accountId, props.projectId])} {...props} />
  );
});

function ScopedAssistantPanel({
  accountId,
  projectId,
  presentation = 'canvas',
  isMobile = false,
  canvasRevision,
  nodes,
  selectedNodeIds,
  assets,
  skills,
  onLibraryChange,
  onRequestSkills,
  models,
  dropActive = false,
  droppedNode = null,
  ballRef,
  storage: injectedStorage,
  instructionsClient = assistantInstructionsClient,
  fetchImpl,
  networkFetchImpl,
  onRefreshModels,
  onLocateNode,
  onCanvasChanged,
  onSidebarWidthChange,
}: CanvasAssistantPanelProps) {
  const storage = useMemo(() => injectedStorage ?? createAssistantStorage(), [injectedStorage]);
  const textModels = useMemo(() => filterAssistantTextModels(models), [models]);

  const [windowMode, setWindowMode] = useState<AssistantDesktopMode | AssistantMobileMode>('ball');
  const [conversations, setConversations] = useState<AssistantConversationRecord[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string>('');
  const [hydrated, setHydrated] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const pageHistoryId = useId();
  const pageHistoryToggle = useRef<HTMLButtonElement>(null);
  const canvasSidebarId = useId();
  const canvasSidebarExpandButton = useRef<HTMLButtonElement>(null);
  const canvasSidebarCollapseButton = useRef<HTMLButtonElement>(null);
  const canvasSidebarRef = useRef<HTMLDivElement>(null);
  const moveConversationSidebarFocus = useRef(false);
  const [assistantLayout, setAssistantLayout] = useState<HTMLDivElement | null>(null);
  const [compactLayout, setCompactLayout] = useState(false);
  const [desktopConversationSidebarOpen, setDesktopConversationSidebarOpen] = useState(true);
  const [mobileConversationDrawerOpen, setMobileConversationDrawerOpen] = useState(false);
  const compactSidebar = isMobile || compactLayout;
  const showCanvasSidebar = isMobile
    ? mobileConversationDrawerOpen
    : desktopConversationSidebarOpen;
  const showMobileConversationDrawer =
    presentation === 'canvas' && isMobile && mobileConversationDrawerOpen;
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [reasoningPopoverOpen, setReasoningPopoverOpen] = useState(false);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const [modelWarning, setModelWarning] = useState<string | undefined>();
  const [storageWarning, setStorageWarning] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [networkState, setNetworkState] = useState<AssistantNetworkState>({
    enabled: false,
    revision: 0,
  });
  const [networkStateLoaded, setNetworkStateLoaded] = useState(false);
  const [networkStateLoading, setNetworkStateLoading] = useState(false);
  const [networkStateError, setNetworkStateError] = useState<string | undefined>();
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [unreadCompletion, setUnreadCompletion] = useState(false);
  const [streamingConversationIds, setStreamingConversationIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [picker, setPicker] = useState<{ kind: 'mention' | 'skill'; query: string } | null>(null);
  const [showLatestButton, setShowLatestButton] = useState(false);
  const [library, setLibrary] = useState<'instructions' | 'skills'>();
  const sync = useAccountInstructions({
    accountId,
    storage,
    client: instructionsClient,
    open: windowMode !== 'ball',
    editing: library === 'instructions',
  });
  const personal = sync.settings;
  const instructionsRevision = personal?.revision;
  const libraryTrigger = useRef<HTMLButtonElement | null>(null);
  const requestSkills = useRef(onRequestSkills);
  requestSkills.current = onRequestSkills;
  const [activeQuestion, setActiveQuestion] = useState<string>();
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const [anchorRailCollapsed, setAnchorRailCollapsed] = useState(false);
  const [canvasAnchorSlot, setCanvasAnchorSlot] = useState<HTMLElement | null>(null);
  const targetScroll = useRef<number | undefined>(undefined);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const followsLatestRef = useRef(true);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const streamAbortRef = useRef<Map<string, AbortController>>(new Map());
  const streamingConversationIdsRef = useRef<Set<string>>(new Set());
  const pendingConversationIdsRef = useRef<Set<string>>(new Set());
  const deletingConversationIdsRef = useRef<Set<string>>(new Set());

  useLayoutEffect(() => {
    if (!assistantLayout || presentation !== 'canvas') return;
    const update = (width: number) => {
      if (width > 0) setCompactLayout(width < 560);
    };
    update(assistantLayout.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => update(entry.contentRect.width));
    observer.observe(assistantLayout);
    return () => observer.disconnect();
  }, [assistantLayout, presentation]);

  useLayoutEffect(() => {
    if (!moveConversationSidebarFocus.current) return;
    moveConversationSidebarFocus.current = false;
    if (!showCanvasSidebar) {
      canvasSidebarExpandButton.current?.focus({ preventScroll: true });
    } else if (isMobile) {
      canvasSidebarRef.current?.focus({ preventScroll: true });
    } else {
      canvasSidebarCollapseButton.current?.focus({ preventScroll: true });
    }
  }, [isMobile, showCanvasSidebar]);

  const windowModeRef = useRef(windowMode);
  windowModeRef.current = windowMode;
  const lastDropNonceRef = useRef<number | null>(null);
  const hadSavedUnavailableRef = useRef(false);
  const networkReadStartedRef = useRef(false);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) ?? conversations[0],
    [activeConversationId, conversations],
  );

  const loadNetworkState = useCallback(async () => {
    setNetworkStateLoading(true);
    setNetworkStateError(undefined);
    try {
      const next = await fetchAssistantNetworkState(networkFetchImpl);
      setNetworkState(next);
      setNetworkStateLoaded(true);
    } catch (error) {
      setNetworkState({ enabled: false, revision: 0 });
      setNetworkStateLoaded(false);
      setNetworkStateError(describeAssistantNetworkError(error, 'read'));
    } finally {
      setNetworkStateLoading(false);
    }
  }, [networkFetchImpl]);

  useEffect(() => {
    const isOpen = presentation === 'page' || windowMode !== 'ball';
    if (!isOpen || networkReadStartedRef.current) return;
    networkReadStartedRef.current = true;
    void loadNetworkState();
  }, [loadNetworkState, presentation, windowMode]);
  useLayoutEffect(() => {
    if (presentation !== 'canvas' || isMobile || typeof document === 'undefined') {
      setCanvasAnchorSlot(null);
      return;
    }
    setCanvasAnchorSlot(document.querySelector<HTMLElement>('[data-canvas-assistant-anchor-slot]'));
  }, [isMobile, presentation]);
  const isActiveConversationStreaming = Boolean(
    activeConversation && streamingConversationIds.has(activeConversation.id),
  );
  useEffect(() => {
    setEditingMessageId(null);
  }, [activeConversation?.id]);
  const workspace = useAssistantWorkspace(
    JSON.stringify([accountId, projectId, activeConversation?.id]),
    activeConversation?.mode ?? 'agent',
    isActiveConversationStreaming,
    (message, files) => {
      void handleSend({ message, files });
    },
  );
  const openConversationId = windowMode === 'ball' ? undefined : activeConversation?.id;
  const needsSkillNames =
    !!openConversationId &&
    !skills.length &&
    activeConversation?.references.some((ref) => ref.type === 'skill');
  useEffect(() => {
    if (picker?.kind === 'skill' || needsSkillNames) requestSkills.current?.();
  }, [picker?.kind, needsSkillNames]);

  const scrollToLatest = useCallback(() => {
    const messages = messagesRef.current;
    if (messages) messages.scrollTop = messages.scrollHeight;
  }, []);

  const followLatest = () => {
    targetScroll.current = undefined;
    setActiveQuestion(undefined);
    followsLatestRef.current = true;
    setShowLatestButton(false);
    scrollToLatest();
  };

  useLayoutEffect(() => {
    targetScroll.current = undefined;
    setActiveQuestion(undefined);
    followsLatestRef.current = true;
    setShowLatestButton(false);
  }, [openConversationId]);

  useLayoutEffect(() => {
    setFolded(new Set());
  }, [activeConversation?.id]);

  // Reposition before paint so collapsing content above the reader doesn't change their question.
  const foldAnchor = useRef<{ element: HTMLElement; top: number } | null>(null);
  function preserveReadingPosition(element: HTMLElement | undefined) {
    if (!element) return;
    foldAnchor.current = { element, top: element.getBoundingClientRect().top };
    followsLatestRef.current = false;
  }
  useLayoutEffect(() => {
    const saved = foldAnchor.current;
    foldAnchor.current = null;
    const log = messagesRef.current;
    if (!saved || !log || !log.contains(saved.element)) return;
    log.scrollTop += saved.element.getBoundingClientRect().top - saved.top;
    targetScroll.current = log.scrollTop;
    setShowLatestButton(
      log.scrollHeight - log.clientHeight - log.scrollTop > FOLLOW_SCROLL_THRESHOLD,
    );
  }, [folded]);

  function findQuestion(id: string) {
    return Array.from(
      messagesRef.current?.querySelectorAll<HTMLElement>('[data-question]') ?? [],
    ).find((element) => element.dataset.question === id);
  }

  function jumpToQuestion(id: string) {
    const log = messagesRef.current;
    const anchor = findQuestion(id);
    if (!anchor || !log) return;
    setActiveQuestion(id);
    followsLatestRef.current = false;
    const targetTop = Math.max(
      0,
      log.scrollTop + anchor.getBoundingClientRect().top - log.getBoundingClientRect().top - 12,
    );
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reducedMotion && typeof log.scrollTo === 'function') {
      log.scrollTo({ top: targetTop, behavior: 'smooth' });
      targetScroll.current = undefined;
    } else {
      log.scrollTop = targetTop;
      targetScroll.current = log.scrollTop;
    }
    setShowLatestButton(log.scrollHeight - targetTop - log.clientHeight > FOLLOW_SCROLL_THRESHOLD);
    anchor.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (followsLatestRef.current) scrollToLatest();
  }, [activeConversation?.messages, openConversationId, scrollToLatest]);

  useEffect(() => {
    const messages = messagesRef.current;
    if (!messages || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (followsLatestRef.current) {
        scrollToLatest();
      } else if (targetScroll.current !== undefined) {
        setShowLatestButton(
          messages.scrollHeight - messages.clientHeight - messages.scrollTop >
            FOLLOW_SCROLL_THRESHOLD,
        );
      } else if (
        messages.scrollHeight - messages.clientHeight - messages.scrollTop <=
        FOLLOW_SCROLL_THRESHOLD
      ) {
        followsLatestRef.current = true;
        setShowLatestButton(false);
      }
    });
    observer.observe(messages);
    // 展开工具记录和引用只会改变消息内容高度，外层滚动区可能保持不变。
    if (threadRef.current) observer.observe(threadRef.current);
    return () => observer.disconnect();
  }, [openConversationId, scrollToLatest]);

  const persistConversation = useCallback(
    async (record: AssistantConversationRecord) => {
      const result = await storage.saveConversation({
        ...record,
        messages: record.messages.filter((message) => !message.localOnly),
      });
      if (!result.ok) setStorageWarning(result.message);
      else setStorageWarning(undefined);
    },
    [storage],
  );

  const updateConversation = useCallback(
    (
      conversationId: string,
      updater: (current: AssistantConversationRecord) => AssistantConversationRecord,
      shouldPersist = true,
    ) => {
      if (deletingConversationIdsRef.current.has(conversationId)) return;
      setConversations((prev) => {
        let updated: AssistantConversationRecord | undefined;
        const next = prev.map((item) => {
          if (item.id !== conversationId) return item;
          updated = updater(item);
          return updated;
        });
        if (updated && shouldPersist) {
          void persistConversation(updated);
        }
        return next;
      });
    },
    [persistConversation],
  );

  // 初始化当前账号 + 项目作用域内的历史会话与上次模型选择
  useEffect(() => {
    let cancelled = false;
    setHydrated(false);
    hadSavedUnavailableRef.current = false;
    void (async () => {
      const loaded = await storage.listConversations(accountId, projectId);
      const lastModel = await storage.getLastModelSelection(accountId, projectId);
      if (cancelled) return;
      if (lastModel) {
        const check = resolveRestoredModelSelection(lastModel, models);
        if (!check.valid) {
          hadSavedUnavailableRef.current = true;
          setModelWarning('上次选择的对话模型已失效或不可用，请重新选择。');
        } else {
          setModelWarning(undefined);
        }
      }
      if (loaded.length > 0) {
        setConversations(loaded);
        setActiveConversationId(loaded[0]!.id);
      } else {
        const restored = resolveRestoredModelSelection(lastModel, models);
        const defaultModel = restored.valid
          ? restored.selection
          : lastModel
            ? undefined
            : pickDefaultAssistantModelSelection(models);
        const initial = createEmptyConversation({
          accountId,
          projectId,
          id: makeLocalId('conv'),
          ...(defaultModel ? { model: defaultModel } : {}),
        });
        setConversations([initial]);
        setActiveConversationId(initial.id);
        void persistConversation(initial);
      }
      setHydrated(true);
    })();
    return () => {
      cancelled = true;
      for (const controller of streamAbortRef.current.values()) controller.abort();
      streamAbortRef.current.clear();
      streamingConversationIdsRef.current.clear();
      pendingConversationIdsRef.current.clear();
    };
  }, [accountId, projectId, storage]); // eslint-disable-line react-hooks/exhaustive-deps

  // 目录加载后若当前会话尚无模型且没有失效的已保存模型，自动选中 gemini-漫剧专用 · gemini-4-hydrogen-times · high
  useEffect(() => {
    if (!hydrated || !activeConversation || activeConversation.model) return;
    if (hadSavedUnavailableRef.current || textModels.length === 0) return;
    const recommended = pickDefaultAssistantModelSelection(textModels);
    if (!recommended) return;
    updateConversation(activeConversation.id, (current) => ({
      ...current,
      model: recommended,
      updatedAt: new Date().toISOString(),
    }));
  }, [activeConversation, hydrated, textModels, updateConversation]);

  // 目录更新后核验当前会话模型是否仍然有效
  useEffect(() => {
    if (!activeConversation?.model) return;
    if (models.length === 0) return;
    const check = resolveRestoredModelSelection(activeConversation.model, models);
    setModelWarning(check.valid ? undefined : '当前所选分组模型已失效，请刷新目录或重新选择。');
  }, [activeConversation?.model, models]);

  // 处理画布节点拖入悬浮球/助手投放区
  useEffect(() => {
    if (!droppedNode || !activeConversation) return;
    if (lastDropNonceRef.current === droppedNode.nonce) return;
    lastDropNonceRef.current = droppedNode.nonce;
    updateConversation(activeConversation.id, (current) => ({
      ...current,
      references: mergeAssistantReferences(current.references, [
        { type: 'node', nodeId: droppedNode.nodeId },
      ]),
      updatedAt: new Date().toISOString(),
    }));
    const found = nodes.find((n) => n.id === droppedNode.nodeId);
    setNotice(`已添加节点引用：${found?.label?.trim() || droppedNode.nodeId}`);
  }, [activeConversation, droppedNode, nodes, updateConversation]);

  // 点击浮层外部时收起模型/推理/@/斜杠浮层
  useEffect(() => {
    if (!modelPopoverOpen && !reasoningPopoverOpen && !picker) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && composerWrapRef.current?.contains(target)) return;
      setModelPopoverOpen(false);
      setReasoningPopoverOpen(false);
      setPicker(null);
    };
    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [modelPopoverOpen, picker, reasoningPopoverOpen]);

  const mentionCandidates = useMemo(
    () =>
      picker?.kind === 'mention'
        ? searchMentionCandidates({ nodes, assets, query: picker.query })
        : [],
    [assets, nodes, picker],
  );
  const skillCandidates = useMemo(
    () => (picker?.kind === 'skill' ? searchSkillCandidates({ skills, query: picker.query }) : []),
    [picker, skills],
  );

  const selectedNodeSummaries = useMemo(
    () =>
      selectedNodeIds.slice(0, VISIBLE_SELECTION_COUNT).map((id) => {
        const found = nodes.find((n) => n.id === id);
        return { id, label: found?.label?.trim() || id };
      }),
    [nodes, selectedNodeIds],
  );

  const handleModeChange = (nextMode: AssistantDesktopMode | AssistantMobileMode) => {
    setWindowMode(nextMode);
    if (nextMode === 'ball') {
      setLibrary(undefined);
      setModelPopoverOpen(false);
    }
    if (nextMode !== 'ball') setUnreadCompletion(false);
  };

  const handleNetworkToggle = async () => {
    if (!networkStateLoaded || networkStateLoading || workspace.busy) return;
    const nextEnabled = !networkState.enabled;
    setNetworkStateLoading(true);
    setNetworkStateError(undefined);
    try {
      const next = await updateAssistantNetworkState(
        nextEnabled,
        networkState.revision,
        networkFetchImpl,
      );
      setNetworkState(next);
      setNetworkStateLoaded(true);
      setNotice(next.enabled ? '联网已开启。' : '联网已关闭。');
    } catch (error) {
      if (error instanceof AssistantApiError && error.status === 409) {
        try {
          const refreshed = await fetchAssistantNetworkState(networkFetchImpl);
          setNetworkState(refreshed);
          setNetworkStateLoaded(true);
          setNetworkStateError('联网状态已被其他设备修改，已刷新当前状态。');
        } catch (refreshError) {
          setNetworkState({ enabled: false, revision: 0 });
          setNetworkStateLoaded(false);
          setNetworkStateError(describeAssistantNetworkError(refreshError, 'read'));
        }
      } else {
        setNetworkStateError(describeAssistantNetworkError(error, 'update'));
      }
    } finally {
      setNetworkStateLoading(false);
    }
  };

  const collapseCanvasSidebar = (restoreFocus: boolean) => {
    moveConversationSidebarFocus.current = restoreFocus;
    if (isMobile) setMobileConversationDrawerOpen(false);
    else setDesktopConversationSidebarOpen(false);
  };

  const closeConversationOverlay = () => {
    if (presentation === 'page') {
      const historyPanel = document.getElementById(pageHistoryId);
      if (historyOpen && historyPanel?.contains(document.activeElement)) {
        pageHistoryToggle.current?.focus({ preventScroll: true });
      }
      setHistoryOpen(false);
    } else if (showMobileConversationDrawer) {
      collapseCanvasSidebar(Boolean(canvasSidebarRef.current?.contains(document.activeElement)));
    }
  };

  const handleNewConversation = () => {
    const inherited =
      activeConversation?.model &&
      resolveRestoredModelSelection(activeConversation.model, models).valid
        ? activeConversation.model
        : pickDefaultAssistantModelSelection(textModels);
    const created = createEmptyConversation({
      accountId,
      projectId,
      id: makeLocalId('conv'),
      ...(inherited ? { model: inherited } : {}),
    });
    setConversations((prev) => [created, ...prev]);
    setActiveConversationId(created.id);
    closeConversationOverlay();
    setNotice(undefined);
    void persistConversation(created);
  };

  const handleDuplicateConversation = (conversationId: string) => {
    const source = conversations.find((conversation) => conversation.id === conversationId);
    if (
      !source ||
      deletingConversationIdsRef.current.has(conversationId) ||
      streamingConversationIdsRef.current.has(conversationId) ||
      pendingConversationIdsRef.current.has(conversationId) ||
      source.messages.some((message) => message.status === 'streaming')
    ) {
      return;
    }

    const now = new Date().toISOString();
    const turnIds = new Map<string, string>();
    const messages = source.messages
      .filter((message) => !message.localOnly)
      .map((message) => {
        let turnId: string | undefined;
        if (message.turnId) {
          turnId = turnIds.get(message.turnId);
          if (!turnId) {
            turnId = makeLocalId('turn');
            turnIds.set(message.turnId, turnId);
          }
        }
        return {
          ...structuredClone(message),
          id: makeLocalId('message'),
          ...(turnId ? { turnId } : {}),
        };
      });
    const duplicate: AssistantConversationRecord = {
      ...structuredClone(source),
      id: makeLocalId('conv'),
      title: `${source.title.trim() || '未命名对话'}（副本）`,
      references: structuredClone(source.references),
      messages,
      createdAt: now,
      updatedAt: now,
    };

    setConversations((previous) => [duplicate, ...previous]);
    setActiveConversationId(duplicate.id);
    closeConversationOverlay();
    setNotice(undefined);
    void persistConversation(duplicate);
  };

  const handleDeleteConversation = async (conversationId: string) => {
    const target = conversations.find((conversation) => conversation.id === conversationId);
    if (
      !target ||
      deletingConversationIdsRef.current.has(conversationId) ||
      streamingConversationIdsRef.current.has(conversationId) ||
      pendingConversationIdsRef.current.has(conversationId) ||
      target.messages.some((message) => message.status === 'streaming')
    ) {
      return;
    }

    deletingConversationIdsRef.current.add(conversationId);
    try {
      await storage.deleteConversation(accountId, projectId, conversationId);
    } catch {
      deletingConversationIdsRef.current.delete(conversationId);
      setStorageWarning('删除本地会话失败，请稍后重试。');
      return;
    }

    const fallback = createEmptyConversation({
      accountId,
      projectId,
      id: makeLocalId('conv'),
      ...(target.model ? { model: target.model } : {}),
    });
    setConversations((current) => {
      const remaining = current.filter((conversation) => conversation.id !== conversationId);
      if (remaining.length > 0) return remaining;
      void persistConversation(fallback);
      return [fallback];
    });
    setActiveConversationId((current) => (current === conversationId ? '' : current));
    if (presentation === 'page') closeConversationOverlay();
    setNotice(undefined);
  };

  const closeModelPicker = () => {
    setModelPopoverOpen(false);
    modelTriggerRef.current?.focus({ preventScroll: true });
  };

  const handleSelectModelOption = (entry: AssistantCatalogTextModel) => {
    if (!activeConversation || !entry.credentialId || !entry.group) return;
    const nextModel: CanvasAssistantModelSelection = {
      group: entry.group,
      modelAlias: entry.id,
      credentialId: entry.credentialId,
      ...(activeConversation.model?.reasoningEffort
        ? { reasoningEffort: activeConversation.model.reasoningEffort }
        : {}),
    };
    hadSavedUnavailableRef.current = false;
    setModelWarning(undefined);
    closeModelPicker();
    updateConversation(activeConversation.id, (current) => ({
      ...current,
      model: nextModel,
      updatedAt: new Date().toISOString(),
    }));
    void storage.saveLastModelSelection(accountId, projectId, nextModel);
  };

  const handleSelectReasoningEffort = (value: string) => {
    setReasoningPopoverOpen(false);
    if (!activeConversation?.model) return;
    const nextModel: CanvasAssistantModelSelection = {
      group: activeConversation.model.group,
      modelAlias: activeConversation.model.modelAlias,
      credentialId: activeConversation.model.credentialId,
      ...(value ? { reasoningEffort: value as CanvasAssistantReasoningEffort } : {}),
    };
    updateConversation(activeConversation.id, (current) => ({
      ...current,
      model: nextModel,
      updatedAt: new Date().toISOString(),
    }));
    void storage.saveLastModelSelection(accountId, projectId, nextModel);
  };

  const handleDraftChange = (nextDraft: string) => {
    if (!activeConversation) return;
    updateConversation(activeConversation.id, (current) => ({
      ...current,
      draft: nextDraft,
      updatedAt: new Date().toISOString(),
    }));
    const lastAt = nextDraft.lastIndexOf('@');
    const lastSlash = nextDraft.lastIndexOf('/');
    if (lastAt > lastSlash && !/\s/.test(nextDraft.slice(lastAt + 1))) {
      setModelPopoverOpen(false);
      setReasoningPopoverOpen(false);
      setPicker({ kind: 'mention', query: nextDraft.slice(lastAt + 1) });
    } else if (
      lastSlash > lastAt &&
      (lastSlash === 0 || /\s/.test(nextDraft[lastSlash - 1] ?? ''))
    ) {
      const q = nextDraft.slice(lastSlash + 1);
      if (!/\s/.test(q)) {
        setModelPopoverOpen(false);
        setReasoningPopoverOpen(false);
        setPicker({ kind: 'skill', query: q });
      } else {
        setPicker(null);
      }
    } else {
      setPicker(null);
    }
  };

  const copyAssistantMessage = async (message: AssistantMessageRecord, label: string) => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(message.content);
      setNotice(`${label}已复制到剪贴板。`);
    } catch {
      setNotice('当前浏览器无法写入剪贴板，请手动选择内容复制。');
    }
  };

  const editUserMessage = (message: AssistantMessageRecord) => {
    if (!activeConversation || message.role !== 'user' || message.localOnly) return;
    setEditingMessageId(message.id);
    updateConversation(activeConversation.id, (current) => ({
      ...current,
      draft: message.content,
      updatedAt: new Date().toISOString(),
    }));
    setNotice(undefined);
    queueMicrotask(() => textareaRef.current?.focus());
  };

  const handleAddReference = (ref: CanvasAssistantReference, trigger?: '@' | '/') => {
    if (!activeConversation) return;
    updateConversation(activeConversation.id, (current) => ({
      ...current,
      draft: trigger ? stripTrailingTrigger(current.draft, trigger) : current.draft,
      references: mergeAssistantReferences(current.references, [ref]),
      updatedAt: new Date().toISOString(),
    }));
    setPicker(null);
    queueMicrotask(() => textareaRef.current?.focus());
  };

  const handleRemoveReference = (key: string) => {
    if (!activeConversation) return;
    updateConversation(activeConversation.id, (current) => ({
      ...current,
      references: removeAssistantReference(current.references, key),
      updatedAt: new Date().toISOString(),
    }));
  };

  const handleLocateCitation = (citation: CanvasAssistantNodeCitation) => {
    const resolved = resolveNodeCitationTarget(citation, nodes);
    if (!resolved.found) {
      setNotice(resolved.message);
      return;
    }
    setNotice(undefined);
    onLocateNode(resolved.nodeId);
  };

  const handleVerifyInterrupted = async (message: AssistantMessageRecord) => {
    if (!activeConversation || !message.turnId) return;
    try {
      const status = await fetchAssistantTurnStatus(projectId, message.turnId, fetchImpl);
      const requestIds = [...new Set([...message.requestIds, ...status.requestIds])];
      const runIds = [...new Set([...message.runIds, ...status.runIds])];
      let receiptNote = '';
      const credentialId = activeConversation.model?.credentialId;
      if (credentialId && requestIds[0]) {
        const receipt = await fetchAssistantReceipt(
          projectId,
          requestIds[0],
          credentialId,
          fetchImpl,
        ).catch(() => undefined);
        if (receipt) receiptNote = `（回执状态：${receipt.status}）`;
      }
      updateConversation(activeConversation.id, (current) => ({
        ...current,
        messages: current.messages.map((item) =>
          item.id === message.id
            ? {
                ...item,
                status:
                  status.status === 'completed'
                    ? 'completed'
                    : status.status === 'failed'
                      ? 'failed'
                      : status.status === 'aborted'
                        ? 'aborted'
                        : 'interrupted',
                requestIds,
                runIds,
                errorMessage: `已核对服务端状态：${status.status}${receiptNote}`,
              }
            : item,
        ),
        updatedAt: new Date().toISOString(),
      }));
    } catch {
      setNotice('暂时无法读取该轮次的服务端状态，未自动重发。');
    }
  };

  type Continuation = {
    message: string;
    files: AssistantWorkspaceFile[];
    chain?: WorkspaceContinuation;
  };
  const nextTurn = useRef<
    | (Continuation & {
        conversationId: string;
        model: string;
        instructionsRevision?: number;
        references: CanvasAssistantReference[];
      })
    | null
  >(null);

  // Resume after the finished turn releases both locks. Use the latest session and draft.
  useEffect(() => {
    const next = nextTurn.current;
    if (!next || streamingConversationIds.has(next.conversationId) || workspace.busy) return;
    nextTurn.current = null;
    if (next.chain?.signal.aborted || next.conversationId !== activeConversation?.id) return;
    if (
      next.instructionsRevision !== instructionsRevision ||
      JSON.stringify(next.references) !== JSON.stringify(activeConversation.references)
    ) {
      setNotice('前置指令或引用已变化，已停止自动继续。');
      return;
    }
    if (next.model !== JSON.stringify(activeConversation.model)) {
      setNotice('对话模型已变化，已停止自动继续。');
      return;
    }
    void handleSend(next);
  });

  async function handleSend(
    continuation?: Continuation,
    replay?: { messageId: string; content?: string },
  ): Promise<void> {
    const replayId =
      replay?.messageId ?? (!continuation ? (editingMessageId ?? undefined) : undefined);
    const replayIndex = replayId
      ? (activeConversation?.messages.findIndex((item) => item.id === replayId) ?? -1)
      : -1;
    const replayMessage = replayIndex >= 0 ? activeConversation?.messages[replayIndex] : undefined;
    if (
      !hydrated ||
      (!personal && sync.pending) ||
      library ||
      !activeConversation ||
      (activeConversation &&
        (deletingConversationIdsRef.current.has(activeConversation.id) ||
          streamingConversationIdsRef.current.has(activeConversation.id) ||
          pendingConversationIdsRef.current.has(activeConversation.id))) ||
      workspace.busy ||
      (workspace.open && !continuation)
    )
      return;
    if (replayId && (!replayMessage || replayMessage.role !== 'user')) return;
    const content = continuation?.message ?? replay?.content ?? activeConversation.draft.trim();
    if (!content) return;
    const selectedModel = activeConversation.model;
    if (!selectedModel || !resolveRestoredModelSelection(selectedModel, models).valid) {
      setModelWarning('请先选择可用的 New API 分组和文本对话模型。');
      return;
    }

    if (!continuation) followLatest();
    const convId = activeConversation.id;
    const turnId = makeLocalId('turn');
    const useFiles = (!replayId && workspace.hasFiles) || Boolean(continuation);
    pendingConversationIdsRef.current.add(convId);
    let fileTurn: Awaited<ReturnType<typeof workspace.prepare>>;
    try {
      fileTurn = useFiles
        ? await workspace.prepare(turnId, content, continuation?.files, continuation?.chain)
        : undefined;
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '准备本轮工作区失败');
      return;
    } finally {
      pendingConversationIdsRef.current.delete(convId);
    }
    if (useFiles && !fileTurn) return;
    const now = new Date().toISOString();
    const userMsg: AssistantMessageRecord = replayMessage
      ? { ...replayMessage, content, updatedAt: now }
      : {
          localOnly: Boolean(fileTurn),
          id: makeLocalId('msg'),
          role: 'user',
          content,
          status: 'completed',
          createdAt: now,
          updatedAt: now,
          requestIds: [],
          runIds: [],
          toolTraces: [],
          nodeCitations: [],
          usages: [],
        };
    const assistantMsgId = makeLocalId('msg');
    const assistantMsg: AssistantMessageRecord = {
      localOnly: Boolean(fileTurn),
      id: assistantMsgId,
      turnId,
      role: 'assistant',
      content: '',
      status: 'streaming',
      createdAt: now,
      updatedAt: now,
      requestIds: [],
      runIds: [],
      toolTraces: [],
      nodeCitations: [],
      usages: [],
    };

    const historyMessages =
      replayIndex >= 0
        ? activeConversation.messages.slice(0, replayIndex)
        : activeConversation.messages;
    const history = historyMessages
      .filter((m) => !m.localOnly && m.content.trim().length > 0 && m.status !== 'streaming')
      .slice(-40)
      .map((m) => ({ role: m.role, content: m.content }));
    const selection = freezeCanvasSelection(canvasRevision, selectedNodeIds);
    const references = [...activeConversation.references];

    setNotice(undefined);
    setPicker(null);
    setModelPopoverOpen(false);
    setReasoningPopoverOpen(false);
    streamingConversationIdsRef.current.add(convId);
    setStreamingConversationIds((current) => new Set(current).add(convId));
    updateConversation(convId, (current) => ({
      ...current,
      title: !fileTurn && current.messages.length === 0 ? content.slice(0, 24) : current.title,
      draft: continuation ? current.draft : '',
      messages: [
        ...(replayIndex >= 0 ? current.messages.slice(0, replayIndex) : current.messages),
        ...(continuation ? [] : [userMsg]),
        assistantMsg,
      ],
      updatedAt: now,
    }));
    if (replayId) setEditingMessageId(null);

    const controller = new AbortController();
    streamAbortRef.current.set(convId, controller);

    const applyStreamEvent = (event: CanvasAssistantStreamEvent) => {
      fileTurn?.accept(event);
      if (
        event.type === 'file.proposed' ||
        event.type === 'directory.proposed' ||
        event.type === 'command.proposed'
      )
        return;
      updateConversation(
        convId,
        (current) => ({
          ...current,
          messages: current.messages.map((item) => {
            if (item.id !== assistantMsgId) return item;
            const updatedAt = new Date().toISOString();
            switch (event.type) {
              case 'message.delta':
                return { ...item, content: item.content + event.text, updatedAt };
              case 'tool.started':
                return {
                  ...item,
                  toolTraces: [
                    ...item.toolTraces,
                    { callId: event.callId, toolName: event.toolName, status: 'running' },
                  ],
                  updatedAt,
                };
              case 'tool.finished': {
                const traces = item.toolTraces.map((trace) =>
                  trace.callId === event.callId
                    ? {
                        ...trace,
                        status: event.status,
                        summary: event.summary,
                        ...(event.runId ? { runId: event.runId } : {}),
                        ...(event.nodeCitations ? { nodeCitations: event.nodeCitations } : {}),
                      }
                    : trace,
                );
                const runIds = event.runId
                  ? [...new Set([...item.runIds, event.runId])]
                  : item.runIds;
                const citations = event.nodeCitations?.length
                  ? mergeCitations(item.nodeCitations, event.nodeCitations)
                  : item.nodeCitations;
                return {
                  ...item,
                  toolTraces: traces,
                  runIds,
                  nodeCitations: citations,
                  updatedAt,
                };
              }
              case 'canvas.changed':
                onCanvasChanged?.(event.revision);
                return { ...item, updatedAt };
              case 'usage':
                return {
                  ...item,
                  usages: [...item.usages, event.usage],
                  requestIds: event.usage.requestId
                    ? [...new Set([...item.requestIds, event.usage.requestId])]
                    : item.requestIds,
                  updatedAt,
                };
              case 'done':
                return {
                  ...item,
                  status: 'completed',
                  requestIds: [...new Set([...item.requestIds, ...event.requestIds])],
                  runIds: [...new Set([...item.runIds, ...event.runIds])],
                  nodeCitations: event.nodeCitations?.length
                    ? mergeCitations(item.nodeCitations, event.nodeCitations)
                    : item.nodeCitations,
                  updatedAt,
                };
              case 'error':
                return {
                  ...item,
                  status: event.status === 'aborted' ? 'aborted' : 'failed',
                  errorCode: event.code,
                  errorMessage: event.message,
                  requestIds: [...new Set([...item.requestIds, ...event.requestIds])],
                  runIds: [...new Set([...item.runIds, ...event.runIds])],
                  updatedAt,
                };
              default:
                return item;
            }
          }),
          updatedAt: new Date().toISOString(),
        }),
        event.type !== 'message.delta',
      );
    };

    try {
      const outcome = await streamAssistantTurn({
        projectId,
        request: {
          conversationId: convId,
          turnId,
          mode: activeConversation.mode,
          model: selectedModel,
          history,
          message: content,
          context: {
            selection,
            references,
            // 普通提问始终使用服务器的最新设置。涉及本地操作时，续轮需沿用相同版本。
            ...(fileTurn && instructionsRevision !== undefined ? { instructionsRevision } : {}),
            ...(fileTurn?.files.length ? { workspace: fileTurn.files } : {}),
            ...(fileTurn?.directory ? { directory: fileTurn.directory } : {}),
            ...(fileTurn?.executor ? { executor: fileTurn.executor } : {}),
          },
        },
        signal: controller.signal,
        fetchImpl,
        onEvent: applyStreamEvent,
      });
      if (fileTurn && !outcome.duplicate && !outcome.truncated && !controller.signal.aborted) {
        const next = await fileTurn.finish(controller.signal, (result) => {
          updateConversation(convId, (current) => ({
            ...current,
            messages: current.messages.map((item) =>
              item.id === assistantMsgId
                ? { ...item, errorMessage: [item.errorMessage, result].filter(Boolean).join(' · ') }
                : item,
            ),
          }));
        });
        if (next && !next.signal.aborted) {
          nextTurn.current = {
            instructionsRevision,
            references,
            message: content,
            files: next.files,
            chain: next,
            conversationId: convId,
            model: JSON.stringify(selectedModel),
          };
        }
      }

      if (outcome.duplicate) {
        updateConversation(convId, (current) => ({
          ...current,
          messages: current.messages.map((item) =>
            item.id === assistantMsgId
              ? {
                  ...item,
                  status:
                    outcome.turn.status === 'completed'
                      ? 'completed'
                      : outcome.turn.status === 'aborted'
                        ? 'aborted'
                        : 'failed',
                  requestIds: outcome.turn.requestIds,
                  runIds: outcome.turn.runIds,
                }
              : item,
          ),
          updatedAt: new Date().toISOString(),
        }));
      } else if (outcome.truncated) {
        updateConversation(convId, (current) => ({
          ...current,
          messages: current.messages.map((item) =>
            item.id === assistantMsgId
              ? {
                  ...item,
                  status: 'interrupted',
                  errorMessage: '流式连接提前中断，请点击核对状态，未自动重发。',
                }
              : item,
          ),
          updatedAt: new Date().toISOString(),
        }));
      }
      if (windowModeRef.current === 'ball') setUnreadCompletion(true);
    } catch (error) {
      const aborted = controller.signal.aborted;
      if (error instanceof AssistantApiError && error.code === 'instructions_conflict')
        void sync.load();
      const errMsg =
        error instanceof AssistantApiError
          ? error.message
          : aborted
            ? '已停止当前助手回复，已提交的节点任务仍继续执行。'
            : '请求失败，请核对状态后再决定是否重发。';
      updateConversation(convId, (current) => ({
        ...current,
        messages: current.messages.map((item) =>
          item.id === assistantMsgId
            ? {
                ...item,
                status: aborted ? 'aborted' : 'failed',
                errorMessage: errMsg,
              }
            : item,
        ),
        updatedAt: new Date().toISOString(),
      }));
      if (windowModeRef.current === 'ball') setUnreadCompletion(true);
    } finally {
      if (streamAbortRef.current.get(convId) === controller) streamAbortRef.current.delete(convId);
      streamingConversationIdsRef.current.delete(convId);
      setStreamingConversationIds((current) => {
        const next = new Set(current);
        next.delete(convId);
        return next;
      });
    }
  }

  const handleStop = () => {
    const conversationId = activeConversation?.id;
    if (conversationId) streamAbortRef.current.get(conversationId)?.abort();
  };

  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !isImeKeyboardEvent(event)) {
      event.preventDefault();
      void handleSend();
    }
  };

  const selectedModelLabel = activeConversation?.model
    ? `${activeConversation.model.group} · ${activeConversation.model.modelAlias}`
    : '选择模型';
  const currentReasoning = activeConversation?.model?.reasoningEffort;
  const reasoningLabel = currentReasoning ? REASONING_LABELS[currentReasoning] : '默认';
  const currentMode = activeConversation?.mode ?? 'agent';
  const starter = workspace.hasFiles ? '概览所选文件' : MODE_STARTERS[currentMode];
  const hasOpenOverlay = Boolean(
    library ||
    picker ||
    historyOpen ||
    showMobileConversationDrawer ||
    modelPopoverOpen ||
    reasoningPopoverOpen,
  );
  const selectedSkills =
    activeConversation?.references.flatMap((ref) => (ref.type === 'skill' ? [ref.skillId] : [])) ??
    [];
  function openLibrary(kind: 'instructions' | 'skills', trigger: HTMLButtonElement) {
    closeConversationOverlay();
    setPicker(null);
    setModelPopoverOpen(false);
    setReasoningPopoverOpen(false);
    libraryTrigger.current = trigger;
    setLibrary(kind);
  }
  function closeLibrary() {
    setLibrary(undefined);
    requestAnimationFrame(() => libraryTrigger.current?.focus({ preventScroll: true }));
  }
  const reports =
    activeConversation?.messages.filter(
      (msg) =>
        msg.role === 'assistant' && msg.status !== 'streaming' && (msg.content || msg.errorMessage),
    ) ?? [];
  const allFolded = reports.length > 0 && reports.every((msg) => folded.has(msg.id));
  const latestUserMessageId = activeConversation?.messages
    .filter((item) => item.role === 'user')
    .at(-1)?.id;

  const canvasAnchorNav = (
    <AssistantTurnNav
      key={activeConversation?.id ?? 'empty'}
      messages={activeConversation?.messages ?? []}
      currentId={activeQuestion}
      onJump={jumpToQuestion}
      collapsed={allFolded}
      onToggleAll={() => undefined}
      variant="canvas-sidebar"
      railCollapsed={anchorRailCollapsed}
      onToggleRail={() => setAnchorRailCollapsed((current) => !current)}
    />
  );

  const conversationSidebar = (
    <AssistantConversationSidebar
      records={conversations}
      activeConversationId={activeConversation?.id ?? null}
      searchValue={historyQuery}
      streamingConversationIds={streamingConversationIds}
      headerControl={
        presentation === 'canvas' &&
        showCanvasSidebar && (
          <button
            ref={canvasSidebarCollapseButton}
            type="button"
            className="canvas-assistant-conversation-toggle"
            aria-label="收起对话侧栏"
            aria-expanded={true}
            aria-controls={canvasSidebarId}
            title="收起对话侧栏"
            disabled={workspace.open || Boolean(library)}
            onClick={() => collapseCanvasSidebar(true)}
          >
            <PanelLeftClose size={16} aria-hidden="true" />
          </button>
        )
      }
      onSearchChange={setHistoryQuery}
      onNew={handleNewConversation}
      onDuplicate={handleDuplicateConversation}
      onDelete={(id) => void handleDeleteConversation(id)}
      onSelect={(id) => {
        setActiveConversationId(id);
        closeConversationOverlay();
        setNotice(undefined);
      }}
    />
  );

  return (
    <AssistantWindowShell
      isMobile={isMobile}
      title={presentation === 'page' ? 'Agent' : '画布助手'}
      standalone={presentation === 'page'}
      isStreaming={isActiveConversationStreaming}
      hasUnreadCompletion={unreadCompletion}
      dropActive={dropActive}
      hasOpenPicker={hasOpenOverlay || workspace.open}
      ballRef={ballRef}
      onClosePicker={() => {
        if (library) closeLibrary();
        else if (workspace.open) workspace.close();
        else if (modelPopoverOpen) closeModelPicker();
        else if (reasoningPopoverOpen) setReasoningPopoverOpen(false);
        else if (picker) setPicker(null);
        else closeConversationOverlay();
      }}
      onFocusInput={() => textareaRef.current?.focus()}
      onSidebarWidthChange={onSidebarWidthChange}
      onModeChange={handleModeChange}
      headerExtra={
        presentation === 'canvas' && (
          <button
            type="button"
            className="canvas-assistant-icon-btn"
            aria-label="新建会话"
            disabled={workspace.open || Boolean(library)}
            title="新建会话"
            onClick={handleNewConversation}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        )
      }
    >
      {presentation === 'canvas' && canvasAnchorSlot
        ? createPortal(canvasAnchorNav, canvasAnchorSlot)
        : null}
      <div
        ref={presentation === 'canvas' ? setAssistantLayout : undefined}
        className={`canvas-assistant-layout${presentation === 'page' ? ' is-page' : ''}`}
      >
        {presentation === 'page' ? (
          <div className="canvas-assistant-page-conversations">
            <div
              className="canvas-assistant-page-history-actions"
              inert={workspace.open || !!library}
            >
              <button
                ref={pageHistoryToggle}
                type="button"
                className={`canvas-assistant-text-btn${historyOpen ? ' is-primary' : ''}`}
                aria-expanded={historyOpen}
                aria-controls={pageHistoryId}
                onClick={() => setHistoryOpen((prev) => !prev)}
              >
                <History size={14} aria-hidden="true" />
                会话历史
              </button>
              <button
                type="button"
                className="canvas-assistant-text-btn"
                onClick={handleNewConversation}
              >
                <Plus size={14} aria-hidden="true" />
                新建会话
              </button>
            </div>
            <div
              id={pageHistoryId}
              className="canvas-assistant-page-history"
              data-open={historyOpen}
            >
              {conversationSidebar}
            </div>
          </div>
        ) : (
          <div
            ref={canvasSidebarRef}
            id={canvasSidebarId}
            className={`canvas-assistant-conversations${compactSidebar ? ' is-drawer' : ''}`}
            hidden={!showCanvasSidebar}
            inert={workspace.open || !!library}
            tabIndex={showMobileConversationDrawer ? -1 : undefined}
          >
            {conversationSidebar}
          </div>
        )}
        <div
          className="canvas-assistant-container"
          data-testid="canvas-assistant-panel"
          inert={workspace.open || !!library}
          aria-hidden={workspace.open || !!library || undefined}
        >
          <div className="canvas-assistant-mode-bar">
            {presentation === 'canvas' && !showCanvasSidebar && (
              <button
                ref={canvasSidebarExpandButton}
                type="button"
                className="canvas-assistant-conversation-toggle"
                aria-label="展开对话侧栏"
                aria-expanded={false}
                aria-controls={canvasSidebarId}
                title="展开对话侧栏"
                disabled={workspace.open || Boolean(library)}
                onClick={() => {
                  moveConversationSidebarFocus.current = true;
                  if (isMobile) setMobileConversationDrawerOpen(true);
                  else setDesktopConversationSidebarOpen(true);
                }}
              >
                <PanelLeftOpen size={16} aria-hidden="true" />
                <span>对话</span>
              </button>
            )}
            <div className="canvas-assistant-mode-group" role="group" aria-label="助手模式">
              {CANVAS_ASSISTANT_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`canvas-assistant-mode-btn${currentMode === mode ? ' is-active' : ''}`}
                  title={MODE_DESCRIPTIONS[mode]}
                  aria-pressed={currentMode === mode}
                  disabled={workspace.busy || isActiveConversationStreaming}
                  onClick={() => {
                    if (!activeConversation) return;
                    updateConversation(activeConversation.id, (current) => ({
                      ...current,
                      mode,
                      updatedAt: new Date().toISOString(),
                    }));
                  }}
                >
                  {MODE_LABELS[mode]}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="canvas-assistant-fold-all"
              aria-label={allFolded ? '展开全部汇报' : '收起全部汇报'}
              title={allFolded ? '展开全部汇报' : '收起全部汇报'}
              disabled={reports.length === 0}
              onClick={() => {
                if (activeQuestion) preserveReadingPosition(findQuestion(activeQuestion));
                setFolded(allFolded ? new Set() : new Set(reports.map((msg) => msg.id)));
              }}
            >
              {allFolded ? (
                <ChevronsUpDown size={14} aria-hidden="true" />
              ) : (
                <ChevronsDownUp size={14} aria-hidden="true" />
              )}
              <span>{allFolded ? '展开汇报' : '收起汇报'}</span>
            </button>

            <div className="assistant-personal-tools">
              <button
                type="button"
                disabled={
                  !hydrated ||
                  !personal ||
                  sync.pending ||
                  streamingConversationIds.size > 0 ||
                  workspace.busy
                }
                aria-label="AGENTS.md"
                aria-haspopup="dialog"
                className={personal?.enabled ? 'is-enabled' : ''}
                title={
                  sync.pending
                    ? '正在同步账号前置指令'
                    : personal?.enabled
                      ? '账号前置指令已启用'
                      : '编辑账号前置指令'
                }
                onClick={(event) => openLibrary('instructions', event.currentTarget)}
              >
                <FileText size={14} />
                AGENTS.md{personal?.enabled && <i />}
              </button>
              <button
                type="button"
                disabled={!hydrated || streamingConversationIds.size > 0 || workspace.busy}
                aria-label="Skill 库"
                aria-haspopup="dialog"
                title="搜索、上传和多选技能"
                className={selectedSkills.length ? 'is-enabled' : ''}
                onClick={(event) => openLibrary('skills', event.currentTarget)}
              >
                <Library size={14} />
                Skill 库{selectedSkills.length > 0 && <b>{selectedSkills.length}</b>}
              </button>
              <button
                type="button"
                role="switch"
                aria-checked={networkState.enabled}
                aria-busy={networkStateLoading}
                aria-label={networkState.enabled ? '联网已开启' : '联网已关闭'}
                title={
                  networkStateLoading
                    ? '正在同步联网状态'
                    : networkStateLoaded
                      ? networkState.enabled
                        ? '关闭助手联网能力'
                        : '开启助手联网能力'
                      : '联网状态不可用'
                }
                className={`assistant-network-toggle${networkState.enabled ? ' is-enabled' : ''}`}
                disabled={
                  !networkStateLoaded ||
                  networkStateLoading ||
                  streamingConversationIds.size > 0 ||
                  workspace.busy
                }
                onClick={() => void handleNetworkToggle()}
              >
                <span className="assistant-network-toggle-dot" aria-hidden="true" />
                {networkStateLoading
                  ? '联网同步中…'
                  : networkState.enabled
                    ? '联网已开启'
                    : '联网已关闭'}
              </button>
            </div>
            <span
              className={`canvas-assistant-status-pill${currentMode === 'agent' ? ' is-live' : ''}`}
              title={MODE_DESCRIPTIONS[currentMode]}
            >
              <span className="canvas-assistant-status-dot" aria-hidden="true" />
              {workspace.hasFiles
                ? '本轮画布只读'
                : currentMode === 'agent'
                  ? '可编辑画布'
                  : '只读模式'}
            </span>
          </div>

          {sync.error && (
            <div className="canvas-assistant-banner is-error" role="alert">
              {sync.error}
              <button
                type="button"
                className="canvas-assistant-text-btn"
                onClick={() => void sync.load()}
              >
                重试同步
              </button>
            </div>
          )}
          {networkStateError ? (
            <div className="canvas-assistant-banner is-error" role="alert">
              <span>{networkStateError}</span>
              <button
                type="button"
                className="canvas-assistant-text-btn"
                disabled={networkStateLoading}
                onClick={() => {
                  networkReadStartedRef.current = true;
                  void loadNetworkState();
                }}
              >
                重试读取
              </button>
            </div>
          ) : null}
          {storageWarning ? (
            <div className="canvas-assistant-banner is-error" role="alert">
              {storageWarning}
            </div>
          ) : null}
          {modelWarning ? (
            <div className="canvas-assistant-banner" role="status">
              {modelWarning}
            </div>
          ) : null}
          {notice ? (
            <div className="canvas-assistant-banner" role="status">
              {notice}
            </div>
          ) : null}

          <div
            className={`canvas-assistant-transcript-layout${activeConversation?.messages.some((message) => message.role === 'user') ? ' has-questions' : ''}`}
          >
            {presentation === 'page' && activeConversation ? (
              <AssistantTurnNav
                key={activeConversation.id}
                messages={activeConversation.messages}
                currentId={activeQuestion}
                onJump={jumpToQuestion}
                collapsed={allFolded}
                onToggleAll={() => {
                  if (activeQuestion) preserveReadingPosition(findQuestion(activeQuestion));
                  setFolded(allFolded ? new Set() : new Set(reports.map((msg) => msg.id)));
                }}
              />
            ) : null}
            <div className="canvas-assistant-transcript">
              <div
                className="canvas-assistant-messages"
                ref={messagesRef}
                role="log"
                aria-label="对话消息"
                aria-live="polite"
                tabIndex={0}
                onScroll={({ currentTarget }) => {
                  const { scrollHeight, scrollTop, clientHeight } = currentTarget;
                  if (
                    targetScroll.current !== undefined &&
                    Math.abs(scrollTop - targetScroll.current) < 1
                  )
                    return;
                  targetScroll.current = undefined;
                  const gap = scrollHeight - scrollTop - clientHeight;
                  if (gap <= FOLLOW_SCROLL_THRESHOLD || gap > SHOW_LATEST_THRESHOLD) {
                    followsLatestRef.current = gap <= FOLLOW_SCROLL_THRESHOLD;
                    setShowLatestButton(!followsLatestRef.current);
                  }
                  if (followsLatestRef.current) setActiveQuestion(undefined);
                  else {
                    const questions =
                      currentTarget.querySelectorAll<HTMLElement>('[data-question]');
                    const top = currentTarget.getBoundingClientRect().top + 24;
                    let lo = 0,
                      hi = questions.length;
                    while (lo < hi) {
                      const mid = (lo + hi) >>> 1;
                      if (questions[mid]!.getBoundingClientRect().top <= top) lo = mid + 1;
                      else hi = mid;
                    }
                    setActiveQuestion(questions[Math.max(0, lo - 1)]?.dataset.question);
                  }
                }}
              >
                <div className="canvas-assistant-thread" ref={threadRef}>
                  {!hydrated ? (
                    <p className="canvas-assistant-empty" role="status">
                      正在读取会话…
                    </p>
                  ) : !activeConversation?.messages.length ? (
                    <div className="canvas-assistant-empty-state">
                      <Sparkles size={22} aria-hidden="true" />
                      <h2>{workspace.hasFiles ? '本地文件' : '当前画布'}</h2>
                      <p>
                        {workspace.hasFiles
                          ? '本轮临时上下文'
                          : `${nodes.length} 个节点 · ${assets.length} 个素材`}
                      </p>
                      {!activeConversation?.draft.trim() ? (
                        <button
                          type="button"
                          className="canvas-assistant-starter"
                          onClick={() => {
                            handleDraftChange(starter);
                            textareaRef.current?.focus();
                          }}
                        >
                          {starter}
                          <ChevronRight size={13} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    activeConversation.messages.map((msg, messageIndex) => {
                      const collapsed = folded.has(msg.id);
                      const isLatestUserMessage =
                        msg.role === 'user' && msg.id === latestUserMessageId && !msg.localOnly;
                      const followingAssistant =
                        msg.role === 'user' &&
                        activeConversation.messages[messageIndex + 1]?.role === 'assistant'
                          ? activeConversation.messages[messageIndex + 1]
                          : undefined;
                      const canResendMessage =
                        isLatestUserMessage &&
                        followingAssistant?.status === 'failed' &&
                        followingAssistant.runIds.length === 0 &&
                        !followingAssistant.toolTraces.some((trace) => trace.status !== 'failed');
                      const runningTool = msg.toolTraces.find(
                        (trace) => trace.status === 'running',
                      );
                      const hasDetails =
                        msg.toolTraces.length > 0 ||
                        msg.requestIds.length > 0 ||
                        msg.runIds.length > 0;
                      const messageStatus = MESSAGE_STATUS_LABELS[msg.status];
                      const citations = msg.nodeCitations.length ? (
                        <div className="canvas-assistant-citations">
                          {msg.nodeCitations.map((citation) => {
                            const label = citation.label || citation.nodeId;
                            return (
                              <button
                                key={citation.nodeId}
                                type="button"
                                className="canvas-assistant-citation-btn"
                                aria-label={'定位节点：' + label}
                                title={'定位节点：' + label}
                                onClick={() => handleLocateCitation(citation)}
                              >
                                <LocateFixed size={13} aria-hidden="true" />
                                <span>{label}</span>
                              </button>
                            );
                          })}
                        </div>
                      ) : null;
                      return (
                        <article
                          key={msg.id}
                          className={`canvas-assistant-msg is-${msg.role}`}
                          data-question={msg.role === 'user' ? msg.id : undefined}
                          tabIndex={msg.role === 'user' ? -1 : undefined}
                        >
                          {msg.role === 'assistant' && (
                            <header className="canvas-assistant-msg-role">
                              <button
                                type="button"
                                className="assistant-report-toggle"
                                aria-label={collapsed ? '展开汇报' : '收起汇报'}
                                aria-expanded={!collapsed}
                                onClick={(event) => {
                                  preserveReadingPosition(event.currentTarget);
                                  setFolded((current) => {
                                    const next = new Set(current);
                                    if (next.has(msg.id)) next.delete(msg.id);
                                    else next.add(msg.id);
                                    return next;
                                  });
                                }}
                              >
                                <Sparkles size={15} aria-hidden="true" />
                                <span>画布助手</span>
                                <ChevronRight size={14} aria-hidden="true" />
                              </button>
                              {collapsed && (
                                <span className="assistant-folded-preview">
                                  {msg.content.replace(/[*#`]/g, '').trim().slice(0, 80) ||
                                    '汇报已收起'}
                                </span>
                              )}
                              {messageStatus ? (
                                <span className={`canvas-assistant-msg-status is-${msg.status}`}>
                                  {messageStatus}
                                </span>
                              ) : null}
                            </header>
                          )}
                          {msg.content && !collapsed ? (
                            <div className="canvas-assistant-msg-content">
                              {msg.role === 'assistant' ? (
                                <AssistantMessageText text={msg.content} formatCode />
                              ) : (
                                msg.content
                              )}
                            </div>
                          ) : null}
                          {msg.nodeCitations.length > 2 ? (
                            <details className="canvas-assistant-details">
                              <summary role="button">
                                <ChevronRight size={14} aria-hidden="true" />
                                <span>关联节点</span>
                                <span className="canvas-assistant-detail-count">
                                  {msg.nodeCitations.length}
                                </span>
                              </summary>
                              <div className="canvas-assistant-detail-scroll">{citations}</div>
                            </details>
                          ) : (
                            citations
                          )}
                          {msg.errorMessage && (!collapsed || msg.status !== 'completed') ? (
                            <div className={`canvas-assistant-msg-feedback is-${msg.status}`}>
                              {msg.status === 'completed' ? (
                                <Check size={14} aria-hidden="true" />
                              ) : (
                                <CircleAlert size={14} aria-hidden="true" />
                              )}
                              <span>{msg.errorMessage}</span>
                              {msg.status === 'interrupted' && msg.turnId ? (
                                <button
                                  type="button"
                                  className="canvas-assistant-text-btn"
                                  onClick={() => void handleVerifyInterrupted(msg)}
                                >
                                  核对状态
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                          {msg.role === 'user' ? (
                            <div className="canvas-assistant-msg-actions is-user-actions">
                              {canResendMessage ? (
                                <button
                                  type="button"
                                  aria-label="重发本条提问"
                                  title="重发本条提问"
                                  disabled={isActiveConversationStreaming || workspace.busy}
                                  onClick={() =>
                                    void handleSend(undefined, {
                                      messageId: msg.id,
                                      content: msg.content,
                                    })
                                  }
                                >
                                  <RotateCcw size={13} aria-hidden="true" />
                                  <span>重发</span>
                                </button>
                              ) : null}
                              {isLatestUserMessage ? (
                                <button
                                  type="button"
                                  aria-label="编辑本条提问"
                                  title="编辑本条提问"
                                  disabled={isActiveConversationStreaming || workspace.busy}
                                  onClick={() => editUserMessage(msg)}
                                >
                                  <Pencil size={13} aria-hidden="true" />
                                  <span>编辑</span>
                                </button>
                              ) : null}
                              {msg.content ? (
                                <button
                                  type="button"
                                  aria-label="复制提问"
                                  title="复制提问"
                                  onClick={() => void copyAssistantMessage(msg, '提问')}
                                >
                                  <Copy size={13} aria-hidden="true" />
                                  <span>复制</span>
                                </button>
                              ) : null}
                            </div>
                          ) : msg.content ? (
                            <div className="canvas-assistant-msg-actions">
                              <button
                                type="button"
                                aria-label="复制回复"
                                title="复制回复"
                                onClick={() => void copyAssistantMessage(msg, '回复')}
                              >
                                <Copy size={13} aria-hidden="true" />
                                <span>复制</span>
                              </button>
                            </div>
                          ) : null}
                          {hasDetails ? (
                            <details className="canvas-assistant-details">
                              <summary>
                                <ChevronRight size={14} aria-hidden="true" />
                                <span>执行详情</span>
                                {msg.toolTraces.length > 0 && (
                                  <span className="canvas-assistant-detail-count">
                                    {msg.toolTraces.length}
                                  </span>
                                )}
                                {runningTool ? (
                                  <span className="canvas-assistant-current-tool">
                                    {TOOL_LABELS[runningTool.toolName] ?? runningTool.toolName} ·
                                    执行中
                                  </span>
                                ) : null}
                              </summary>
                              <div className="canvas-assistant-detail-scroll">
                                {msg.toolTraces.length > 0 ? (
                                  <ul className="canvas-assistant-traces">
                                    {msg.toolTraces.map((trace) => (
                                      <li
                                        key={trace.callId}
                                        className={`canvas-assistant-trace is-${trace.status}`}
                                      >
                                        <span
                                          className="canvas-assistant-trace-dot"
                                          aria-hidden="true"
                                        />
                                        <div className="canvas-assistant-trace-body">
                                          <span className="canvas-assistant-trace-name">
                                            {TOOL_LABELS[trace.toolName] ?? trace.toolName}
                                          </span>
                                          <span>
                                            {' '}
                                            · {TRACE_STATUS_LABELS[trace.status] ?? trace.status}
                                          </span>
                                          {trace.summary ? <span>：{trace.summary}</span> : null}
                                          {trace.runId ? (
                                            <span>（运行编号：{trace.runId}）</span>
                                          ) : null}
                                        </div>
                                      </li>
                                    ))}
                                  </ul>
                                ) : null}
                                {msg.requestIds.length > 0 || msg.runIds.length > 0 ? (
                                  <dl className="canvas-assistant-identifiers">
                                    {msg.requestIds.length > 0 ? (
                                      <>
                                        <dt>请求编号</dt>
                                        <dd>
                                          <code>{msg.requestIds.join(', ')}</code>
                                        </dd>
                                      </>
                                    ) : null}
                                    {msg.runIds.length > 0 ? (
                                      <>
                                        <dt>运行编号</dt>
                                        <dd>
                                          <code>{msg.runIds.join(', ')}</code>
                                        </dd>
                                      </>
                                    ) : null}
                                  </dl>
                                ) : null}
                              </div>
                            </details>
                          ) : null}
                        </article>
                      );
                    })
                  )}
                </div>
              </div>
              {showLatestButton ? (
                <button
                  type="button"
                  className="canvas-assistant-jump"
                  onClick={() => {
                    messagesRef.current?.focus({ preventScroll: true });
                    followLatest();
                  }}
                >
                  <ArrowDown size={14} aria-hidden="true" />
                  回到最新消息
                </button>
              ) : null}
            </div>
          </div>

          <div className="canvas-assistant-composer-wrap" ref={composerWrapRef}>
            {editingMessageId ? (
              <div className="canvas-assistant-editing-notice" role="status">
                <Pencil size={13} aria-hidden="true" />
                <span>正在编辑最新提问</span>
                <button
                  type="button"
                  aria-label="取消编辑"
                  title="取消编辑"
                  onClick={() => setEditingMessageId(null)}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            ) : null}
            {picker ? (
              <div className="canvas-assistant-popover" role="listbox" aria-label="引用选择器">
                <div className="canvas-assistant-popover-list">
                  {picker.kind === 'mention' ? (
                    mentionCandidates.length > 0 ? (
                      mentionCandidates.map((item) => (
                        <button
                          key={item.key}
                          type="button"
                          className="canvas-assistant-picker-item"
                          onClick={() => handleAddReference(item.reference, '@')}
                        >
                          <span>{item.label}</span>
                          <span className="canvas-assistant-picker-item-sub">{item.subtitle}</span>
                        </button>
                      ))
                    ) : (
                      <div className="canvas-assistant-empty">没有匹配的节点或素材</div>
                    )
                  ) : skillCandidates.length > 0 ? (
                    skillCandidates.map((skill) => (
                      <button
                        key={skill.id}
                        type="button"
                        className="canvas-assistant-picker-item"
                        onClick={() =>
                          handleAddReference({ type: 'skill', skillId: skill.id }, '/')
                        }
                      >
                        <span>{skill.name}</span>
                        <span className="canvas-assistant-picker-item-sub">技能</span>
                      </button>
                    ))
                  ) : (
                    <div className="canvas-assistant-empty">没有匹配的技能</div>
                  )}
                </div>
              </div>
            ) : null}

            {modelPopoverOpen && (
              <AssistantModelPicker
                key={activeConversation?.id}
                models={textModels}
                selected={activeConversation?.model}
                onChoose={handleSelectModelOption}
                onRefresh={onRefreshModels}
                onClose={closeModelPicker}
              />
            )}

            {reasoningPopoverOpen ? (
              <div
                className="canvas-assistant-popover is-narrow"
                role="listbox"
                aria-label="推理强度选项"
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={!currentReasoning}
                  className={`canvas-assistant-picker-item${!currentReasoning ? ' is-selected' : ''}`}
                  onClick={() => handleSelectReasoningEffort('')}
                >
                  <span>默认推理</span>
                  {!currentReasoning ? <Check size={13} aria-hidden="true" /> : null}
                </button>
                {CANVAS_ASSISTANT_REASONING_EFFORTS.map((level) => {
                  const active = currentReasoning === level;
                  return (
                    <button
                      key={level}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`canvas-assistant-picker-item${active ? ' is-selected' : ''}`}
                      onClick={() => handleSelectReasoningEffort(level)}
                    >
                      <span>{REASONING_LABELS[level]}</span>
                      {active ? <Check size={13} aria-hidden="true" /> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div className="canvas-assistant-composer-card">
              {workspace.strip}
              {(selectedNodeSummaries.length > 0 ||
                (activeConversation?.references.length ?? 0) > 0) && (
                <div className="canvas-assistant-refs">
                  {selectedNodeSummaries.map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      className="canvas-assistant-ref-chip is-selection"
                      title="点击定位到画布节点"
                      onClick={() => onLocateNode(node.id)}
                    >
                      <span>选中: {node.label}</span>
                    </button>
                  ))}
                  {selectedNodeIds.length > VISIBLE_SELECTION_COUNT ? (
                    <span className="canvas-assistant-ref-chip">
                      +{selectedNodeIds.length - VISIBLE_SELECTION_COUNT} 个选中
                    </span>
                  ) : null}
                  {activeConversation?.references.map((ref) => {
                    const key = assistantReferenceKey(ref);
                    return (
                      <span key={key} className="canvas-assistant-ref-chip">
                        <span>{describeReference(ref, nodes, assets, skills)}</span>
                        <button
                          type="button"
                          aria-label={`移除引用 ${key}`}
                          onClick={() => handleRemoveReference(key)}
                        >
                          ×
                        </button>
                      </span>
                    );
                  })}
                </div>
              )}

              <textarea
                ref={textareaRef}
                className="canvas-assistant-textarea"
                aria-label="向画布助手提问"
                readOnly={workspace.busy}
                rows={2}
                placeholder={
                  workspace.hasFiles
                    ? '描述本轮文件任务…'
                    : currentMode === 'agent'
                      ? '描述想完成的画布操作…'
                      : '输入想查询或规划的问题…'
                }
                value={activeConversation?.draft ?? ''}
                onChange={(e) => handleDraftChange(e.target.value)}
                onKeyDown={handleTextareaKeyDown}
              />

              <div className="canvas-assistant-composer-footer" role="group" aria-label="消息操作">
                <div className="canvas-assistant-composer-left">
                  <button
                    type="button"
                    className={`canvas-assistant-chip-btn canvas-assistant-composer-icon${picker?.kind === 'mention' ? ' is-active' : ''}`}
                    aria-label="@ 引用"
                    title="引用节点或固定版本素材"
                    onClick={() => {
                      setModelPopoverOpen(false);
                      setReasoningPopoverOpen(false);
                      setPicker((prev) =>
                        prev?.kind === 'mention' ? null : { kind: 'mention', query: '' },
                      );
                    }}
                  >
                    <AtSign size={15} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className={`canvas-assistant-chip-btn canvas-assistant-composer-icon${picker?.kind === 'skill' ? ' is-active' : ''}`}
                    aria-label="/ 技能"
                    title="调用提示词技能"
                    onClick={() => {
                      setModelPopoverOpen(false);
                      setReasoningPopoverOpen(false);
                      setPicker((prev) =>
                        prev?.kind === 'skill' ? null : { kind: 'skill', query: '' },
                      );
                    }}
                  >
                    <Slash size={15} aria-hidden="true" />
                  </button>
                  {workspace.button}

                  <button
                    type="button"
                    className={`canvas-assistant-chip-btn canvas-assistant-model-trigger${modelPopoverOpen ? ' is-active' : ''}`}
                    ref={modelTriggerRef}
                    aria-label="选择对话模型"
                    aria-haspopup="dialog"
                    aria-expanded={modelPopoverOpen}
                    title={selectedModelLabel}
                    disabled={!activeConversation}
                    onClick={() => {
                      setPicker(null);
                      setReasoningPopoverOpen(false);
                      setModelPopoverOpen((prev) => !prev);
                    }}
                  >
                    <span className="canvas-assistant-model-trigger-label">
                      {selectedModelLabel}
                    </span>
                    <ChevronDown size={12} aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    className={`canvas-assistant-chip-btn canvas-assistant-reasoning-trigger${reasoningPopoverOpen ? ' is-active' : ''}`}
                    aria-label="推理强度"
                    aria-expanded={reasoningPopoverOpen}
                    title={`推理强度：${reasoningLabel}`}
                    disabled={!activeConversation?.model}
                    onClick={() => {
                      setPicker(null);
                      setModelPopoverOpen(false);
                      setReasoningPopoverOpen((prev) => !prev);
                    }}
                  >
                    <span className="canvas-assistant-reasoning-trigger-label">
                      {reasoningLabel}
                    </span>
                    <ChevronDown size={12} aria-hidden="true" />
                  </button>
                </div>

                {isActiveConversationStreaming ? (
                  <button
                    type="button"
                    className="canvas-assistant-text-btn canvas-assistant-submit is-danger"
                    aria-label="停止"
                    title="停止"
                    onClick={handleStop}
                  >
                    <Square size={13} aria-hidden="true" />
                    <span>停止</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="canvas-assistant-text-btn canvas-assistant-submit is-primary"
                    aria-label="发送"
                    title="Enter 发送，Shift+Enter 换行"
                    disabled={
                      !activeConversation?.draft.trim() ||
                      workspace.busy ||
                      (!personal && sync.pending)
                    }
                    onClick={() => void handleSend()}
                  >
                    <ArrowUp size={15} aria-hidden="true" />
                    <span>发送</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
      {workspace.overlay}
      {library === 'instructions' && personal && (
        <AssistantInstructionsEditor saved={personal} onClose={closeLibrary} onSave={sync.save} />
      )}
      {library === 'skills' && activeConversation && (
        <AssistantSkills
          accountId={accountId}
          selectedIds={selectedSkills}
          maxSelected={
            CANVAS_ASSISTANT_MAX_REFERENCES -
            activeConversation.references.length +
            selectedSkills.length
          }
          onClose={closeLibrary}
          onLibraryChange={(items) => onLibraryChange?.(items)}
          onApply={(ids) => {
            updateConversation(activeConversation.id, (current) => ({
              ...current,
              references: mergeAssistantReferences(
                current.references.filter((ref) => ref.type !== 'skill'),
                ids.map((skillId) => ({ type: 'skill', skillId })),
              ),
              updatedAt: new Date().toISOString(),
            }));
            closeLibrary();
          }}
        />
      )}
    </AssistantWindowShell>
  );
}

function mergeCitations(
  existing: readonly CanvasAssistantNodeCitation[],
  incoming: readonly CanvasAssistantNodeCitation[],
): CanvasAssistantNodeCitation[] {
  const map = new Map<string, CanvasAssistantNodeCitation>();
  for (const item of [...existing, ...incoming]) {
    map.set(item.nodeId, item);
  }
  return [...map.values()].slice(0, 100);
}
