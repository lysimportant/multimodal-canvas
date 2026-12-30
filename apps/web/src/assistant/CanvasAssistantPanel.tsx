import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import {
  Check,
  ChevronDown,
  History,
  LocateFixed,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
} from 'lucide-react';
import {
  CANVAS_ASSISTANT_MODES,
  CANVAS_ASSISTANT_REASONING_EFFORTS,
  type CanvasAssistantMode,
  type CanvasAssistantModelSelection,
  type CanvasAssistantNodeCitation,
  type CanvasAssistantReasoningEffort,
  type CanvasAssistantReference,
  type CanvasAssistantStreamEvent,
} from '@multimodal-canvas/domain';
import { isImeKeyboardEvent } from '../ime';
import {
  AssistantWindowShell,
  type AssistantDesktopMode,
  type AssistantMobileMode,
} from './AssistantWindowShell';
import {
  AssistantApiError,
  fetchAssistantReceipt,
  fetchAssistantTurnStatus,
  filterAssistantTextModels,
  pickDefaultAssistantModelSelection,
  resolveRestoredModelSelection,
  streamAssistantTurn,
  type AssistantCatalogTextModel,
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

function modelOptionKey(model: {
  group: string;
  credentialId: string;
  modelAlias: string;
}): string {
  return JSON.stringify([model.credentialId, model.group, model.modelAlias]);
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
  isMobile?: boolean;
  canvasRevision: number;
  nodes: readonly AssistantCanvasNodeSummary[];
  selectedNodeIds: readonly string[];
  assets: readonly AssistantAssetCandidate[];
  skills: readonly AssistantSkillCandidate[];
  models: readonly AssistantCatalogTextModel[];
  dropActive?: boolean;
  droppedNode?: { nonce: number; nodeId: string } | null;
  ballRef?: RefObject<HTMLButtonElement | null>;
  storage?: AssistantStorage;
  fetchImpl?: typeof globalThis.fetch;
  onRefreshModels?: () => Promise<unknown> | void;
  onLocateNode: (nodeId: string) => void;
  onCanvasChanged?: (revision: number) => void;
  onSidebarWidthChange?: (width: number) => void;
};

/**
 * 画布内置助手完整组件：
 * 整合自由拖动悬浮球/窗口壳、主题自适应 UI、底部模型与推理强度浮层、
 * 默认 0.2 · 6.3Astra · Xhigh 选型、直接画布交互、IndexedDB 多会话存储与只读恢复。
 */
export function CanvasAssistantPanel({
  accountId,
  projectId,
  isMobile = false,
  canvasRevision,
  nodes,
  selectedNodeIds,
  assets,
  skills,
  models,
  dropActive = false,
  droppedNode = null,
  ballRef,
  storage: injectedStorage,
  fetchImpl,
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
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [reasoningPopoverOpen, setReasoningPopoverOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [modelGroupFilter, setModelGroupFilter] = useState<string>('all');
  const [modelWarning, setModelWarning] = useState<string | undefined>();
  const [storageWarning, setStorageWarning] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [unreadCompletion, setUnreadCompletion] = useState(false);
  const [activeStreamingConvId, setActiveStreamingConvId] = useState<string | null>(null);
  const [picker, setPicker] = useState<{ kind: 'mention' | 'skill'; query: string } | null>(null);
  const [refreshingModels, setRefreshingModels] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const windowModeRef = useRef(windowMode);
  windowModeRef.current = windowMode;
  const lastDropNonceRef = useRef<number | null>(null);
  const hadSavedUnavailableRef = useRef(false);

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeConversationId) ?? conversations[0],
    [activeConversationId, conversations],
  );

  const persistConversation = useCallback(
    async (record: AssistantConversationRecord) => {
      const result = await storage.saveConversation(record);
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
      streamAbortRef.current?.abort();
    };
  }, [accountId, projectId, storage]); // eslint-disable-line react-hooks/exhaustive-deps

  // 目录加载后若当前会话尚无模型且没有失效的已保存模型，自动选中 0.2 · 6.3Astra · Xhigh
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

  const modelGroups = useMemo(() => {
    const seen = new Set<string>();
    const groups: string[] = [];
    for (const entry of textModels) {
      const group = entry.group ?? 'default';
      if (!seen.has(group)) {
        seen.add(group);
        groups.push(group);
      }
    }
    return groups;
  }, [textModels]);

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return textModels.filter((entry) => {
      const group = entry.group ?? 'default';
      if (modelGroupFilter !== 'all' && group !== modelGroupFilter) return false;
      if (!q) return true;
      return (
        entry.id.toLowerCase().includes(q) ||
        (entry.name ?? '').toLowerCase().includes(q) ||
        group.toLowerCase().includes(q)
      );
    });
  }, [modelGroupFilter, modelSearch, textModels]);

  const groupedModels = useMemo(() => {
    const map = new Map<string, AssistantCatalogTextModel[]>();
    for (const entry of filteredModels) {
      const group = entry.group ?? 'default';
      const list = map.get(group) ?? [];
      list.push(entry);
      map.set(group, list);
    }
    return [...map.entries()];
  }, [filteredModels]);

  const filteredConversations = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter(
      (conv) =>
        conv.title.toLowerCase().includes(q) ||
        conv.messages.some((m) => m.content.toLowerCase().includes(q)),
    );
  }, [conversations, historyQuery]);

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
      selectedNodeIds.map((id) => {
        const found = nodes.find((n) => n.id === id);
        return { id, label: found?.label?.trim() || id };
      }),
    [nodes, selectedNodeIds],
  );

  const handleModeChange = (nextMode: AssistantDesktopMode | AssistantMobileMode) => {
    setWindowMode(nextMode);
    if (nextMode !== 'ball') setUnreadCompletion(false);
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
    setHistoryOpen(false);
    setNotice(undefined);
    void persistConversation(created);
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
    setModelPopoverOpen(false);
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

  const handleRefreshModelsClick = async () => {
    if (!onRefreshModels || refreshingModels) return;
    setRefreshingModels(true);
    try {
      await onRefreshModels();
    } finally {
      setRefreshingModels(false);
    }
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

  const handleSend = async () => {
    if (!activeConversation || activeStreamingConvId) return;
    const content = activeConversation.draft.trim();
    if (!content) return;
    const selectedModel = activeConversation.model;
    if (!selectedModel || !resolveRestoredModelSelection(selectedModel, models).valid) {
      setModelWarning('请先选择可用的 New API 分组和文本对话模型。');
      return;
    }

    const convId = activeConversation.id;
    const turnId = makeLocalId('turn');
    const now = new Date().toISOString();
    const userMsg: AssistantMessageRecord = {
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

    const history = activeConversation.messages
      .filter((m) => m.content.trim().length > 0 && m.status !== 'streaming')
      .slice(-40)
      .map((m) => ({ role: m.role, content: m.content }));
    const selection = freezeCanvasSelection(canvasRevision, selectedNodeIds);
    const references = [...activeConversation.references];

    setNotice(undefined);
    setPicker(null);
    setModelPopoverOpen(false);
    setReasoningPopoverOpen(false);
    setActiveStreamingConvId(convId);
    updateConversation(convId, (current) => ({
      ...current,
      title: current.messages.length === 0 ? content.slice(0, 24) : current.title,
      draft: '',
      messages: [...current.messages, userMsg, assistantMsg],
      updatedAt: now,
    }));

    const controller = new AbortController();
    streamAbortRef.current = controller;

    const applyStreamEvent = (event: CanvasAssistantStreamEvent) => {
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
          context: { selection, references },
        },
        signal: controller.signal,
        fetchImpl,
        onEvent: applyStreamEvent,
      });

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
      if (streamAbortRef.current === controller) streamAbortRef.current = null;
      setActiveStreamingConvId(null);
    }
  };

  const handleStop = () => {
    streamAbortRef.current?.abort();
  };

  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !isImeKeyboardEvent(event)) {
      event.preventDefault();
      void handleSend();
    }
  };

  const selectedModelKey = activeConversation?.model
    ? modelOptionKey(activeConversation.model)
    : '';
  const selectedModelLabel = activeConversation?.model
    ? `${activeConversation.model.group} · ${activeConversation.model.modelAlias}`
    : '选择模型';
  const currentReasoning = activeConversation?.model?.reasoningEffort;
  const reasoningLabel = currentReasoning ? REASONING_LABELS[currentReasoning] : '默认';
  const currentMode = activeConversation?.mode ?? 'agent';
  const hasOpenOverlay = Boolean(picker || historyOpen || modelPopoverOpen || reasoningPopoverOpen);

  return (
    <AssistantWindowShell
      isMobile={isMobile}
      title="画布助手"
      isStreaming={Boolean(activeStreamingConvId)}
      hasUnreadCompletion={unreadCompletion}
      dropActive={dropActive}
      hasOpenPicker={hasOpenOverlay}
      ballRef={ballRef}
      onClosePicker={() => {
        if (modelPopoverOpen) setModelPopoverOpen(false);
        else if (reasoningPopoverOpen) setReasoningPopoverOpen(false);
        else if (picker) setPicker(null);
        else setHistoryOpen(false);
      }}
      onFocusInput={() => textareaRef.current?.focus()}
      onSidebarWidthChange={onSidebarWidthChange}
      onModeChange={handleModeChange}
      headerExtra={
        <>
          <button
            type="button"
            className="canvas-assistant-icon-btn"
            aria-label="新建会话"
            title="新建会话"
            onClick={handleNewConversation}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className={`canvas-assistant-icon-btn${historyOpen ? ' is-active' : ''}`}
            aria-label="会话历史"
            title="会话历史"
            aria-pressed={historyOpen}
            onClick={() => setHistoryOpen((prev) => !prev)}
          >
            <History size={14} />
          </button>
        </>
      }
    >
      <div className="canvas-assistant-container" data-testid="canvas-assistant-panel">
        <div className="canvas-assistant-mode-bar">
          <div className="canvas-assistant-mode-group" role="group" aria-label="助手模式">
            {CANVAS_ASSISTANT_MODES.map((mode) => (
              <button
                key={mode}
                type="button"
                className={`canvas-assistant-mode-btn${currentMode === mode ? ' is-active' : ''}`}
                title={MODE_DESCRIPTIONS[mode]}
                aria-pressed={currentMode === mode}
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

          <span
            className={`canvas-assistant-status-pill${currentMode === 'agent' ? ' is-live' : ''}`}
            title={MODE_DESCRIPTIONS[currentMode]}
          >
            <span className="canvas-assistant-status-dot" aria-hidden="true" />
            {currentMode === 'agent' ? `MCP 直连 · ${nodes.length} 节点` : '只读模式'}
          </span>
        </div>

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

        {historyOpen ? (
          <>
            <div className="canvas-assistant-history-bar">
              <input
                type="search"
                className="canvas-assistant-search-input"
                style={{ flex: 1 }}
                aria-label="搜索历史会话"
                placeholder="搜索会话标题或消息…"
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
              />
            </div>
            <div className="canvas-assistant-history-list">
              {filteredConversations.map((conv) => (
                <button
                  key={conv.id}
                  type="button"
                  className={`canvas-assistant-history-item${conv.id === activeConversation?.id ? ' is-active' : ''}`}
                  onClick={() => {
                    setActiveConversationId(conv.id);
                    setHistoryOpen(false);
                  }}
                >
                  <span>{conv.title}</span>
                  <span className="canvas-assistant-history-mode">{MODE_LABELS[conv.mode]}</span>
                </button>
              ))}
            </div>
          </>
        ) : null}

        <div className="canvas-assistant-messages" role="log" aria-live="polite">
          {!activeConversation?.messages.length ? (
            <div className="canvas-assistant-empty-card">
              <div className="canvas-assistant-empty-title">
                <Sparkles size={15} aria-hidden="true" />
                <span>已直连当前画布</span>
              </div>
              <p className="canvas-assistant-empty-desc">
                {currentMode === 'agent'
                  ? 'Agent 模式具备与画布 MCP 一致的工具能力，无需手动引用即可直接读取画布、创建/修改/连线节点或提交运行。'
                  : currentMode === 'plan'
                    ? 'Plan 模式为只读规划，会先分析画布与缺少的素材，给出方案后再交由你切回 Agent 执行。'
                    : 'Ask 模式为只读问答，用于查询画布状态、素材版本和运行报错，不会修改画布。'}
              </p>
              <div className="canvas-assistant-empty-tips">
                <span>• 直接说「帮我看看当前画布」或「新建一个 16:9 视频节点」</span>
                <span>
                  • 也可以直接点击/拖入画布节点，或输入 <code>@</code> 指定引用、<code>/</code>{' '}
                  调用技能
                </span>
              </div>
            </div>
          ) : (
            activeConversation.messages.map((msg) => (
              <div key={msg.id} className={`canvas-assistant-msg is-${msg.role}`}>
                <div className="canvas-assistant-msg-role">
                  <span>{msg.role === 'user' ? '你' : '画布助手'}</span>
                  <span>
                    {msg.status === 'streaming'
                      ? '生成中…'
                      : msg.status === 'interrupted'
                        ? '已中断'
                        : msg.status === 'aborted'
                          ? '已停止'
                          : msg.status === 'failed'
                            ? '失败'
                            : ''}
                  </span>
                </div>
                {msg.content ? (
                  <div className="canvas-assistant-msg-content">{msg.content}</div>
                ) : null}
                {msg.toolTraces.length > 0 ? (
                  <div className="canvas-assistant-traces">
                    {msg.toolTraces.map((trace) => (
                      <div
                        key={trace.callId}
                        className={`canvas-assistant-trace is-${trace.status}`}
                      >
                        <span className="canvas-assistant-trace-dot" aria-hidden="true" />
                        <div className="canvas-assistant-trace-body">
                          <span className="canvas-assistant-trace-name">
                            {TOOL_LABELS[trace.toolName] ?? trace.toolName}
                          </span>
                          <span> · {TRACE_STATUS_LABELS[trace.status] ?? trace.status}</span>
                          {trace.summary ? <span>：{trace.summary}</span> : null}
                          {trace.runId ? <span>（runId: {trace.runId}）</span> : null}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
                {msg.nodeCitations.length > 0 ? (
                  <div className="canvas-assistant-citations">
                    {msg.nodeCitations.map((citation) => (
                      <button
                        key={citation.nodeId}
                        type="button"
                        className="canvas-assistant-citation-btn"
                        onClick={() => handleLocateCitation(citation)}
                      >
                        <LocateFixed size={11} aria-hidden="true" />
                        定位节点：{citation.label || citation.nodeId}
                      </button>
                    ))}
                  </div>
                ) : null}
                {msg.errorMessage ? (
                  <div className="canvas-assistant-meta">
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
                {msg.requestIds.length > 0 ? (
                  <div className="canvas-assistant-meta">
                    <span>请求编号：{msg.requestIds.join(', ')}</span>
                  </div>
                ) : null}
              </div>
            ))
          )}
        </div>

        <div className="canvas-assistant-composer-wrap" ref={composerWrapRef}>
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
                      onClick={() => handleAddReference({ type: 'skill', skillId: skill.id }, '/')}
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

          {modelPopoverOpen ? (
            <div className="canvas-assistant-popover" role="dialog" aria-label="对话模型列表">
              <div className="canvas-assistant-popover-head">
                <label className="canvas-assistant-popover-search">
                  <Search size={13} aria-hidden="true" />
                  <input
                    type="search"
                    aria-label="搜索对话模型"
                    placeholder="搜索模型或分组…"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    autoFocus
                  />
                </label>
                <button
                  type="button"
                  className="canvas-assistant-icon-btn"
                  aria-label="刷新模型目录"
                  title="刷新模型目录"
                  disabled={refreshingModels}
                  onClick={() => void handleRefreshModelsClick()}
                >
                  <RefreshCw
                    size={13}
                    className={refreshingModels ? 'canvas-assistant-ball-spinner' : undefined}
                  />
                </button>
              </div>

              {modelGroups.length >= 2 ? (
                <div className="canvas-assistant-group-pills" role="group" aria-label="模型分组">
                  <button
                    type="button"
                    className={`canvas-assistant-group-pill${modelGroupFilter === 'all' ? ' is-active' : ''}`}
                    aria-pressed={modelGroupFilter === 'all'}
                    onClick={() => setModelGroupFilter('all')}
                  >
                    全部
                  </button>
                  {modelGroups.map((group) => (
                    <button
                      key={group}
                      type="button"
                      className={`canvas-assistant-group-pill${modelGroupFilter === group ? ' is-active' : ''}`}
                      aria-pressed={modelGroupFilter === group}
                      onClick={() => setModelGroupFilter(group)}
                    >
                      {group}
                    </button>
                  ))}
                </div>
              ) : null}

              <div className="canvas-assistant-popover-list" role="listbox" aria-label="模型选项">
                {groupedModels.length === 0 ? (
                  <div className="canvas-assistant-empty">没有匹配的可用文本模型</div>
                ) : (
                  groupedModels.map(([group, entries]) => (
                    <div key={group}>
                      <div className="canvas-assistant-popover-group-label">{group}</div>
                      {entries.map((entry) => {
                        const key = modelOptionKey({
                          credentialId: entry.credentialId!,
                          group,
                          modelAlias: entry.id,
                        });
                        const active = key === selectedModelKey;
                        return (
                          <button
                            key={key}
                            type="button"
                            role="option"
                            aria-selected={active}
                            className={`canvas-assistant-picker-item${active ? ' is-selected' : ''}`}
                            onClick={() => handleSelectModelOption(entry)}
                          >
                            <span>
                              {group} · {entry.id}
                            </span>
                            {active ? <Check size={13} aria-hidden="true" /> : null}
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : null}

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
            {(selectedNodeSummaries.length > 0 ||
              (activeConversation?.references.length ?? 0) > 0) && (
              <div className="canvas-assistant-refs">
                {selectedNodeSummaries.slice(0, 3).map((node) => (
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
                {selectedNodeSummaries.length > 3 ? (
                  <span className="canvas-assistant-ref-chip">
                    +{selectedNodeSummaries.length - 3} 个选中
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
              placeholder={
                currentMode === 'agent'
                  ? '直接告诉助手要看什么、改什么或创建什么节点（Enter 发送，Shift+Enter 换行）'
                  : '输入想查询或规划的问题（Enter 发送，Shift+Enter 换行）'
              }
              value={activeConversation?.draft ?? ''}
              onChange={(e) => handleDraftChange(e.target.value)}
              onKeyDown={handleTextareaKeyDown}
            />

            <div className="canvas-assistant-composer-footer">
              <div className="canvas-assistant-composer-left">
                <button
                  type="button"
                  className={`canvas-assistant-chip-btn${picker?.kind === 'mention' ? ' is-active' : ''}`}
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
                  @
                </button>
                <button
                  type="button"
                  className={`canvas-assistant-chip-btn${picker?.kind === 'skill' ? ' is-active' : ''}`}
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
                  /
                </button>

                <button
                  type="button"
                  className={`canvas-assistant-chip-btn canvas-assistant-model-trigger${modelPopoverOpen ? ' is-active' : ''}`}
                  aria-label="选择对话模型"
                  aria-expanded={modelPopoverOpen}
                  title={selectedModelLabel}
                  disabled={!activeConversation}
                  onClick={() => {
                    setPicker(null);
                    setReasoningPopoverOpen(false);
                    setModelPopoverOpen((prev) => !prev);
                  }}
                >
                  <span className="canvas-assistant-model-trigger-label">{selectedModelLabel}</span>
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
                  <span className="canvas-assistant-reasoning-trigger-label">{reasoningLabel}</span>
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
              </div>

              {activeStreamingConvId ? (
                <button
                  type="button"
                  className="canvas-assistant-text-btn is-danger"
                  onClick={handleStop}
                >
                  <Square size={12} />
                  停止
                </button>
              ) : (
                <button
                  type="button"
                  className="canvas-assistant-text-btn is-primary"
                  disabled={!activeConversation?.draft.trim()}
                  onClick={() => void handleSend()}
                >
                  <Send size={12} />
                  发送
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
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
