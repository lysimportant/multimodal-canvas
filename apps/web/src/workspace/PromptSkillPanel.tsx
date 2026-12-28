import {
  createPromptOptimizationCanvas,
  mentionDisplayName,
  PROMPT_SKILLS,
  promptDocumentSchema,
  renderPromptDocument,
  type MediaType,
  type PromptDocument,
  type PromptSkill,
} from '@multimodal-canvas/domain';
import { Button, Textarea } from '@multimodal-canvas/ui';
import { Dropdown, Select, Tooltip, Typography, type SelectProps } from 'antd';
import {
  Check,
  ChevronDown,
  LoaderCircle,
  RotateCw,
  Settings2,
  Square,
  Undo2,
  WandSparkles,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';

import { readStoredAuthSession, subscribeAuthSession } from '../auth-client';
import { isImeKeyboardEvent } from '../ime';
import { SKILL_FIELD_LIMITS } from '../skill-library';
import {
  clearPendingPromptOptimization,
  fetchPromptOptimization,
  pendingPromptOptimizationKey,
  PromptOptimizationRequestError,
  PromptOptimizationResultError,
  readPendingPromptOptimization,
  savePendingPromptOptimization,
  submitPromptOptimization,
  validateOptimizedPromptDocument,
  type PendingPromptOptimization,
  type PromptOptimizationRequest,
} from '../prompt-skills';
import { API_BASE_URL, type ModelEntry } from './contracts';
import './prompt-skill-panel.css';

/** 所有媒体节点共用的优化面板；父层负责持久化技能和显式应用后的文档。 */
export type PromptSkillPanelProps = {
  /** 来源身份；画布节点用 nodeId，工作台用独立命名空间，不修改画布。 */
  nodeId: string;
  /**
   * 节点使用悬浮配置；完整编辑器只内联展示已有优化任务；工作台内联展示完整升级表单。
   */
  presentation?: 'popover' | 'inline' | 'skill-authoring';
  /** 已保存的项目身份；缺省时禁止提交。 */
  projectId?: string;
  /** 目标媒体仅作为优化上下文，不影响技能目录。 */
  mediaType: MediaType;
  /** 当前原文；生成预览和编辑预览均不改写此值。 */
  promptDocument: PromptDocument;
  /** 未设置时不默认选择技能。 */
  skillId?: string;
  /** 可选模型目录；不按媒体能力过滤，缺省使用服务端默认值。 */
  models?: ModelEntry[];
  /** 共享内置与自定义技能目录；缺省使用内置目录。 */
  skills?: readonly PromptSkill[];
  /** 目录尚未确认时保留节点选择，禁止更改、提交和应用；不阻止查询已有任务。 */
  skillsLoading?: boolean;
  /** 技能目录请求失败的信息，在浮卡中展示；父层同时禁止提交和应用。 */
  skillsError?: string;
  /** 打开父层提供的技能工作台；缺省时隐藏入口。 */
  onOpenWorkbench?: () => void;
  /** 禁止提交与应用，但保留恢复记录。 */
  disabled?: boolean;
  /** 节点结果直接写回输入框；Skill 工作台继续使用可编辑预览。 */
  applyMode?: 'preview' | 'direct';
  /** 保存用户选择；undefined 表示取消技能。 */
  onSkillChange: (id: string | undefined) => void;
  /** 将已验证的文档回填到父层；不得在此回调中自动生成媒体。 */
  onApply: (document: PromptDocument) => void;
  /** 撤销最近一次直接回填的 Skill 文档；不得触发媒体生成。 */
  onUndo?: (document: PromptDocument) => void;
};

/** 当前账户身份用于恢复隔离，令牌不进入恢复记录。 */
function currentUserId(): string {
  return readStoredAuthSession()?.user.id ?? 'anonymous';
}

/**
 * 节点渲染紧凑 Skill 悬浮卡片，工作台内联复用同一优化与恢复流程。
 * 收起卡片不停止轮询或清除预览，工作台采用也不会直接保存 Skill。
 * 节点或账户切换时释放旧轮询并从对应会话记录恢复。
 * 父组件在紧凑和展开编辑器中传入相同参数即可，预览和未知请求跨重挂载保留。
 */
export function PromptSkillPanel(props: PromptSkillPanelProps) {
  const userId = useSyncExternalStore(subscribeAuthSession, currentUserId, currentUserId);
  const storageKey = pendingPromptOptimizationKey(
    userId,
    API_BASE_URL,
    props.projectId ?? '',
    props.nodeId,
  );
  return <PromptSkillPanelSession key={storageKey} {...props} storageKey={storageKey} />;
}

/** 一次节点编辑会话，独立保存原始快照、待确认请求和可编辑预览。 */
function PromptSkillPanelSession({
  nodeId,
  projectId,
  mediaType,
  promptDocument,
  skillId,
  models = [],
  presentation = 'popover',
  skills = PROMPT_SKILLS,
  skillsLoading = false,
  skillsError,
  onOpenWorkbench,
  disabled = false,
  applyMode = 'preview',
  onSkillChange,
  onApply,
  onUndo,
  storageKey,
}: PromptSkillPanelProps & { storageKey: string }) {
  const isInline = presentation === 'inline';
  const isAuthoring = presentation === 'skill-authoring';
  const directApply = applyMode === 'direct' && !isAuthoring;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPinned, setSettingsPinned] = useState(false);
  const [lastApplied, setLastApplied] = useState<
    { before: PromptDocument; after: PromptDocument } | undefined
  >();

  /** 最近一次打开浮卡前的焦点；悬停打开时 Escape 应回到原输入控件，而非抢到 Skill 按钮。 */
  const settingsFocusReturnRef = useRef<HTMLElement | null>(null);
  /** 浏览器端 Ant Design 浮层关闭时有时不会回焦；仅在 Escape 后按打开方式恢复焦点。 */
  useEffect(() => {
    if (isAuthoring || !settingsOpen) return;
    const restoreFocusAfterEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeKeyboardEvent(event)) return;
      queueMicrotask(() => {
        const listbox = document.querySelector<HTMLElement>('[role="listbox"]');
        if (listbox && listbox.getClientRects().length > 0) return;
        const target = settingsPinned ? triggerRef.current : settingsFocusReturnRef.current;
        if (target?.isConnected) target.focus({ preventScroll: true });
      });
    };
    document.addEventListener('keydown', restoreFocusAfterEscape, true);
    return () => document.removeEventListener('keydown', restoreFocusAfterEscape, true);
  }, [isAuthoring, settingsOpen, settingsPinned]);
  const selectId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [modelKey, setModelKey] = useState('default');
  /** 本次优化的额外方向；只进入当前请求，不修改已保存的 Skill。 */
  const [guidance, setGuidance] = useState('');
  const [pending, setPending] = useState<PendingPromptOptimization>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [storageBlocked, setStorageBlocked] = useState(false);
  const requestRef = useRef<AbortController | undefined>(undefined);
  const pendingRef = useRef<PendingPromptOptimization | undefined>(undefined);
  const skill = skills.find((entry) => entry.id === skillId);
  // 创作型技能（kind=text）不参与提示词优化，只能在技能工作台用于新建文本节点。
  const optimizationSkills = skills.filter((entry) => entry.kind !== 'text');
  const skillOptions: NonNullable<SelectProps<string>['options']> = [
    { value: '', label: '不使用 Skill' },
    ...Array.from(new Set(optimizationSkills.map((entry) => entry.category))).flatMap((category) =>
      optimizationSkills
        .filter((entry) => entry.category === category)
        .map((entry) => ({
          value: entry.id,
          label: entry.name,
          groupLabel: category,
          tooltip: entry.description,
          'aria-description': entry.description,
          disabled: entry.enabled === false,
        })),
    ),
  ];
  const skillAvailable = skill !== undefined && skill.enabled !== false && skill.kind !== 'text';
  const textModels = models;
  const selectedModel = textModels.find((model) => modelIdentity(model) === modelKey);
  const modelOptions = [
    { value: 'default', label: '默认文字模型' },
    ...textModels.map((model) => ({
      value: modelIdentity(model),
      label: [model.name, model.group ?? model.credentialLabel].filter(Boolean).join(' · '),
      description: model.group ?? model.credentialLabel,
      trailingLabel: model.group ?? model.credentialLabel,
      groupLabel: model.group ?? model.credentialLabel ?? '文字模型',
    })),
  ];
  const draft = pending?.draft;
  const canUndoAppliedPrompt =
    directApply &&
    onUndo !== undefined &&
    lastApplied !== undefined &&
    samePromptDocument(promptDocument, lastApplied.after);

  /** 编辑中的输入可能超出文档上限，保留已有预览而不是在渲染期间抛错。 */
  const inputDocument = promptDocumentSchema.safeParse(promptDocument);
  // 工作台草稿还会转义并嵌入优化指令。按服务端同一规则校验组装后的长度。
  let inputInvalid = !inputDocument.success;
  if (isAuthoring && inputDocument.success && skill && skillAvailable) {
    try {
      createPromptOptimizationCanvas({
        skillId: skill.id,
        skill,
        mediaType,
        input: inputDocument.data,
        guidance,
      });
    } catch {
      inputInvalid = true;
    }
  }
  const inputIssue = !inputInvalid
    ? undefined
    : isAuthoring
      ? '草稿和升级要求超出输入限制，请精简后再生成预览'
      : '当前提示词格式无效或超出输入限制，请检查后再优化';
  const stale =
    pending !== undefined &&
    ((!skillsLoading && (!skillAvailable || pending.request.skillVersion !== skill?.version)) ||
      !!inputIssue ||
      !inputDocument.success ||
      requestBaseline(pending.request) !==
        JSON.stringify([
          projectId,
          nodeId,
          mediaType,
          skillId,
          guidance.trim() || undefined,
          inputDocument.data,
        ]));
  let draftIssue: string | undefined;
  if (draft && pending) {
    try {
      validateOptimizedPromptDocument(draft, pending.request.promptDocument);
      if (isAuthoring && renderPromptDocument(draft).length > SKILL_FIELD_LIMITS.instruction) {
        draftIssue = `升级后的 Skill 指令不能超过 ${SKILL_FIELD_LIMITS.instruction} 字符，请精简预览后采用`;
      }
    } catch (cause) {
      draftIssue = errorMessage(cause);
    }
  }

  /** 先保存快照再更新界面，失败会保留内存身份以避免重复创建。 */
  const persist = useCallback(
    (value: PendingPromptOptimization) => {
      pendingRef.current = value;
      setPending(value);
      savePendingPromptOptimization(storageKey, value);
    },
    [storageKey],
  );

  /** 只清理已确认结果；正在提交和响应未知的任务没有丢弃入口。 */
  const release = useCallback(
    (value: PendingPromptOptimization) => {
      clearPendingPromptOptimization(storageKey, value.request.idempotencyKey);
      pendingRef.current = undefined;
      setPending(undefined);
    },
    [storageKey],
  );

  /** 同一次任务串行轮询；中止仅停止本地查询，不声称服务端任务已取消。 */
  const execute = useCallback(
    async (initial: PendingPromptOptimization) => {
      if (requestRef.current) return;
      const controller = new AbortController();
      requestRef.current = controller;
      setBusy(true);
      setError(undefined);
      let current = initial;
      try {
        if (!current.runId) current = { ...current, submitted: true };
        persist(current);
        while (!controller.signal.aborted) {
          const result = current.runId
            ? await fetchPromptOptimization({ ...current, runId: current.runId }, API_BASE_URL, {
                signal: controller.signal,
              })
            : await submitPromptOptimization(current.request, API_BASE_URL, {
                signal: controller.signal,
              });
          if (controller.signal.aborted) return;
          current = {
            ...current,
            runId: result.runId,
            model: {
              modelAlias: result.modelAlias,
              // 公共响应可能省略凭据 ID，恢复记录仍保留提交时选择的连接身份。
              credentialId: result.credentialId ?? current.request.credentialId,
            },
            result,
            draft: result.status === 'succeeded' ? result.promptDocument : undefined,
          };
          if (result.status === 'succeeded') {
            persist(current);
            if (directApply) {
              try {
                if (!current.draft) throw new Error('优化结果缺少提示词文档');
                const document = validateOptimizedPromptDocument(
                  current.draft,
                  current.request.promptDocument,
                );
                onApply(document);
                setLastApplied({ before: current.request.promptDocument, after: document });
                release(current);
                setError(undefined);
              } catch (cause) {
                setError(errorMessage(cause));
              }
            }
            return;
          }
          persist(current);
          if (result.status === 'failed' || result.status === 'cancelled') {
            release(current);
            setError(
              result.error || (result.status === 'failed' ? '提示词优化失败' : '提示词优化已取消'),
            );
            return;
          }
          await waitForPoll(controller.signal);
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (
          cause instanceof PromptOptimizationResultError ||
          (!current.runId &&
            cause instanceof PromptOptimizationRequestError &&
            cause.rejected &&
            (!initial.submitted || cause.code === 'PROMPT_SKILL_VERSION_CONFLICT'))
        ) {
          try {
            release(current);
          } catch (storageError) {
            setStorageBlocked(true);
            setError(errorMessage(storageError));
            return;
          }
        }
        setError(errorMessage(cause));
      } finally {
        if (requestRef.current === controller) {
          requestRef.current = undefined;
          setBusy(false);
        }
      }
    },
    [directApply, onApply, persist, release],
  );

  useEffect(() => {
    try {
      const saved = readPendingPromptOptimization(storageKey);
      if (saved && (saved.request.projectId !== projectId || saved.request.nodeId !== nodeId))
        throw new Error('待确认优化记录与当前节点不一致');
      pendingRef.current = saved;
      setPending(saved);
      setGuidance(saved?.request.guidance ?? '');
      if (saved?.runId && saved.result?.status !== 'succeeded') void execute(saved);
    } catch (cause) {
      setStorageBlocked(true);
      setError(errorMessage(cause));
    }
    return () => {
      const controller = requestRef.current;
      requestRef.current = undefined;
      controller?.abort();
    };
  }, [execute, nodeId, projectId, storageKey]);

  /** 新提交必须先落盘；再次点击或同时显示两个编辑器时沿用现有身份。 */
  const optimize = () => {
    if (
      disabled ||
      skillsLoading ||
      busy ||
      storageBlocked ||
      !projectId ||
      !skill ||
      !skillAvailable ||
      inputIssue ||
      !inputDocument.success
    )
      return;
    try {
      const saved = pendingRef.current ?? readPendingPromptOptimization(storageKey);
      if (saved && !saved.draft) {
        void execute(saved);
        return;
      }
      // 成功预览只是一次结果；点击再次优化时释放旧结果，创建新的幂等身份。
      if (saved?.draft) release(saved);
      const modelIdentity = modelKey === 'default' ? undefined : (JSON.parse(modelKey) as unknown);
      if (
        modelIdentity !== undefined &&
        (!Array.isArray(modelIdentity) ||
          typeof modelIdentity[0] !== 'string' ||
          (modelIdentity[1] !== null && typeof modelIdentity[1] !== 'string'))
      )
        throw new Error('模型身份格式无效');
      const chosenModel = modelIdentity as [string, string | null] | undefined;
      const request: PromptOptimizationRequest = {
        projectId,
        nodeId,
        mediaType,
        skillId: skill.id,
        skillVersion: skill.version,
        ...(guidance.trim() ? { guidance: guidance.trim() } : {}),
        promptDocument: inputDocument.data,
        idempotencyKey: crypto.randomUUID(),
        ...(chosenModel
          ? {
              modelAlias: chosenModel[0],
              ...(chosenModel[1] ? { credentialId: chosenModel[1] } : {}),
            }
          : {}),
      };
      savePendingPromptOptimization(storageKey, { request });
      void execute({ request });
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  /** 编辑只替换普通文字块；资源提及没有可修改入口。 */
  const editText = (index: number, text: string) => {
    if (!pending || !draft) return;
    const edited: PromptDocument = {
      ...draft,
      blocks: draft.blocks.map((block, at) =>
        at === index && block.type === 'text' ? { ...block, text } : block,
      ),
    };
    try {
      persist({ ...pending, draft: edited });
      setError(undefined);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  /** 应用前再次校验原文和提及身份；父层仅在此刻收到替换文档。 */
  const apply = () => {
    if (!pending || !draft || stale || disabled || skillsLoading || draftIssue) return;
    try {
      const document = validateOptimizedPromptDocument(draft, pending.request.promptDocument);
      clearPendingPromptOptimization(storageKey, pending.request.idempotencyKey);
      onApply(document);
      pendingRef.current = undefined;
      setPending(undefined);
      setError(undefined);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  /** 收起浮卡时仍提示进度、待应用结果或错误，不占用工具栏以外的布局。 */
  const statusLabel =
    skillsError ??
    error ??
    (skillsLoading
      ? 'Skill 目录加载中'
      : busy
        ? '正在优化提示词'
        : draft
          ? '优化预览待应用'
          : canUndoAppliedPrompt
            ? '最近一次 Skill 优化已回填，可撤销'
            : pending
              ? '优化任务待确认'
              : '悬停配置 Skill');

  /** 待确认任务和可编辑预览与配置入口分离，完整编辑器可以复用而不打开悬浮卡片。 */
  const pendingContent = (
    <>
      {pending && !draft && (
        <div className="prompt-skill-progress">
          <p role="status">
            {busy
              ? pending.result?.status === 'queued'
                ? '等待优化'
                : isAuthoring
                  ? '正在生成 Skill 升级预览'
                  : '正在优化提示词'
              : pending.runId
                ? '优化任务待确认'
                : '提交结果尚未确认，将沿用原请求查询'}
          </p>
          {busy ? (
            <Button
              type="button"
              className="button button-secondary"
              onClick={() => {
                const controller = requestRef.current;
                requestRef.current = undefined;
                controller?.abort();
                setBusy(false);
                setError('已停止查询，服务端任务可能仍在运行');
              }}
            >
              <Square size={13} aria-hidden="true" />
              停止查询
            </Button>
          ) : (
            <Button
              type="button"
              className="button button-secondary"
              disabled={disabled || storageBlocked}
              onClick={() => void execute(pending)}
            >
              <RotateCw size={13} aria-hidden="true" />
              {pending.runId ? '继续查询' : '确认原请求'}
            </Button>
          )}
        </div>
      )}
      {pending && draft && (
        <div
          className="prompt-skill-preview"
          role="group"
          aria-label={isAuthoring ? 'Skill 升级预览' : '优化预览'}
        >
          <div className="prompt-skill-preview-heading">
            <strong>{isAuthoring ? 'Skill 升级预览' : '优化预览'}</strong>
            {pending.result?.simulated && <span>模拟结果</span>}
          </div>
          <div className="prompt-skill-preview-document">
            {draft.blocks.map((block, index) =>
              block.type === 'text' ? (
                <Textarea
                  key={index}
                  aria-label={
                    isAuthoring ? `升级后的 Skill 指令 ${index + 1}` : `优化文字 ${index + 1}`
                  }
                  value={block.text}
                  rows={isAuthoring ? 12 : Math.max(2, Math.min(8, block.text.split('\n').length))}
                  maxLength={20_000}
                  disabled={disabled}
                  onChange={(event) => editText(index, event.target.value)}
                />
              ) : (
                <span
                  key={block.mentionId}
                  className="prompt-skill-mention"
                  title={block.assetVersion ? `资源版本 ${block.assetVersion}` : '当前资源版本'}
                >
                  @{mentionDisplayName(block)}
                </span>
              ),
            )}
          </div>
          {stale && !skillsLoading && (
            <p className="prompt-skill-error" role="status">
              {!skillAvailable
                ? '此 Skill 已删除或停用，已保留优化结果，但无法应用此预览；请恢复 Skill 或丢弃结果'
                : isAuthoring
                  ? '草稿或升级要求已改变，不能覆盖当前内容；恢复原内容后可采用，或丢弃此预览'
                  : '原提示词、节点或 Skill 版本已改变，无法应用此预览；请丢弃后重新优化'}
            </p>
          )}
          {draftIssue && (
            <Typography.Text type="danger" className="prompt-skill-error" role="alert">
              {draftIssue}
            </Typography.Text>
          )}
          <div className="prompt-skill-actions">
            <Button
              type="button"
              className="button button-secondary"
              onClick={() => {
                try {
                  release(pending);
                  setError(undefined);
                } catch (cause) {
                  setError(errorMessage(cause));
                }
              }}
            >
              <X size={14} aria-hidden="true" />
              丢弃
            </Button>
            <Button
              type="button"
              className="button button-primary"
              disabled={disabled || skillsLoading || stale || !!draftIssue}
              onClick={apply}
            >
              <Check size={14} aria-hidden="true" />
              {isAuthoring ? '采用到草稿' : '应用'}
            </Button>
          </div>
        </div>
      )}
    </>
  );

  const settingsContent = (
    <div
      className={`prompt-skill-settings-content${isAuthoring ? ' prompt-skill-authoring-content' : ''}`}
      tabIndex={-1}
      role="group"
      aria-label={isAuthoring ? 'Skill 升级设置' : 'Skill 配置'}
      onPointerDown={isAuthoring ? undefined : () => setSettingsPinned(true)}
      onKeyDown={(event) => {
        // 卡片内是表单，不让 Dropdown 的菜单式 Tab 处理打断预览编辑。
        if (event.key === 'Tab') event.stopPropagation();
      }}
      onBlur={(event) => {
        if (isAuthoring) return;
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget) &&
          !triggerRef.current?.contains(event.relatedTarget)
        ) {
          setSettingsOpen(false);
          setSettingsPinned(false);
        }
      }}
    >
      {!isAuthoring && (
        <div className="prompt-skill-controls">
          <label className="prompt-skill-select">
            <span>Skill</span>
            <Select
              id={selectId + '-skill'}
              aria-label="提示词 Skill"
              value={skillId && !skillAvailable ? undefined : (skillId ?? '')}
              options={[
                skillOptions[0]!,
                ...Array.from(new Set(optimizationSkills.map((entry) => entry.category))).map(
                  (category) => ({
                    label: category,
                    options: skillOptions.filter(
                      (entry) => 'groupLabel' in entry && entry.groupLabel === category,
                    ),
                  }),
                ),
              ]}
              optionRender={(option) => (
                <Tooltip
                  title={'tooltip' in option.data ? option.data.tooltip : undefined}
                  mouseEnterDelay={0}
                  classNames={{ container: 'prompt-skill-option-tooltip' }}
                  getPopupContainer={(trigger: HTMLElement) =>
                    trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
                  }
                >
                  <span>{option.label}</span>
                </Tooltip>
              )}
              onChange={(id) => onSkillChange(id || undefined)}
              placeholder={
                skillsLoading ? 'Skill 目录加载中' : skillId ? 'Skill 不可用' : '不使用 Skill'
              }
              disabled={disabled || skillsLoading}
              virtual={false}
              styles={{ popup: { root: { pointerEvents: 'auto' } } }}
              placement="topLeft"
              getPopupContainer={(trigger: HTMLElement) =>
                trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
              }
              popupMatchSelectWidth={false}
            />
          </label>
          {onOpenWorkbench && (
            <Tooltip
              title="技能工作台"
              trigger={['hover']}
              getPopupContainer={(trigger: HTMLElement) =>
                trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
              }
            >
              <Button
                type="button"
                className="button button-secondary"
                aria-label="技能工作台"
                title="技能工作台"
                onClick={onOpenWorkbench}
              >
                <Settings2 size={15} aria-hidden="true" />
              </Button>
            </Tooltip>
          )}
        </div>
      )}
      {!isAuthoring && (
        <label className="prompt-skill-guidance">
          <span>优化方向</span>
          <Textarea
            aria-label="Skill 优化方向"
            value={guidance}
            rows={3}
            maxLength={4_000}
            placeholder="补充这次优化想强调的风格、受众或约束（可选）"
            disabled={disabled || busy}
            onChange={(event) => setGuidance(event.target.value)}
          />
        </label>
      )}
      {(textModels.length > 0 || isAuthoring) && (
        <label className="prompt-skill-select">
          <span>优化模型</span>
          <Select
            id={selectId + '-model'}
            aria-label="优化模型"
            value={modelKey}
            options={[
              modelOptions[0]!,
              ...[
                ...new Set(
                  textModels.map((model) => model.group ?? model.credentialLabel ?? '文字模型'),
                ),
              ].map((group) => ({
                label: group,
                options: modelOptions.filter(
                  (option) => 'groupLabel' in option && option.groupLabel === group,
                ),
              })),
            ]}
            onChange={setModelKey}
            disabled={disabled || busy || Boolean(pending && !draft)}
            virtual={false}
            styles={{ popup: { root: { pointerEvents: 'auto' } } }}
            placement="topLeft"
            getPopupContainer={(trigger: HTMLElement) =>
              trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
            }
            popupMatchSelectWidth={false}
          />
        </label>
      )}
      <Button
        type="button"
        className="button button-secondary prompt-skill-optimize"
        onClick={optimize}
        disabled={
          disabled ||
          skillsLoading ||
          busy ||
          Boolean(pending && !draft) ||
          storageBlocked ||
          !projectId ||
          !skillAvailable ||
          !!inputIssue ||
          !promptDocument.blocks.some((block) => block.type === 'text' && block.text.trim())
        }
      >
        {busy ? (
          <LoaderCircle size={14} aria-hidden="true" />
        ) : (
          <WandSparkles size={14} aria-hidden="true" />
        )}
        {busy
          ? isAuthoring
            ? '升级中'
            : '优化中'
          : isAuthoring
            ? draft
              ? '再次生成升级预览'
              : '生成升级预览'
            : draft
              ? '再次优化提示词'
              : '优化提示词'}
      </Button>
      {canUndoAppliedPrompt && lastApplied && onUndo && (
        <Button
          type="button"
          className="button button-secondary prompt-skill-undo"
          disabled={disabled || busy || skillsLoading}
          onClick={() => {
            try {
              onUndo(lastApplied.before);
              setLastApplied(undefined);
              setError(undefined);
            } catch (cause) {
              setError(errorMessage(cause));
            }
          }}
        >
          <Undo2 size={14} aria-hidden="true" />
          撤销提示词
        </Button>
      )}
      {!projectId && (
        <p className="prompt-skill-status">
          {isAuthoring ? '打开已保存项目后可调用文字模型升级 Skill' : '保存项目后可优化提示词'}
        </p>
      )}
      {skillsLoading && (
        <p className="prompt-skill-status" role="status">
          Skill 目录加载中
        </p>
      )}
      {!skillsLoading && skillId && !skillAvailable && (
        <Typography.Text
          className="prompt-skill-hint"
          type={isAuthoring ? 'warning' : 'danger'}
          role={isAuthoring ? undefined : 'alert'}
        >
          {isAuthoring
            ? '请先在左侧启用内置「技能升级助手」，或重新加载技能库。'
            : '所选 Skill 已不可用或已停用，请在技能工作台修复或重新选择'}
        </Typography.Text>
      )}
      {inputIssue && (
        <Typography.Text type="danger" className="prompt-skill-error" role="alert">
          {inputIssue}
        </Typography.Text>
      )}
      {skillsError && (
        <Typography.Text type="danger" className="prompt-skill-error" role="alert">
          {skillsError}
        </Typography.Text>
      )}
      {error && (
        <Typography.Text type="danger" className="prompt-skill-error" role="alert">
          {error}
        </Typography.Text>
      )}
      {pendingContent}
    </div>
  );

  if (isInline) {
    return pending ? (
      <section
        className="prompt-skill-panel prompt-skill-inline-panel nodrag nowheel"
        aria-label="提示词优化预览"
        onKeyDownCapture={(event) => {
          if (isImeKeyboardEvent(event)) event.stopPropagation();
        }}
        onKeyDown={(event) => {
          if (['Escape', 'Tab'].includes(event.key) && !isImeKeyboardEvent(event)) return;
          if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's')
            return;
          event.stopPropagation();
        }}
      >
        {pendingContent}
      </section>
    ) : null;
  }

  return (
    <section
      className={`prompt-skill-panel nodrag nowheel${isAuthoring ? ' prompt-skill-authoring-panel' : ''}`}
      aria-label={isAuthoring ? 'Skill 模型辅助升级' : '提示词 Skill'}
      onKeyDownCapture={(event) => {
        // 输入法组合期间保留输入，不让库浮层把候选操作解释为关闭。
        if (isImeKeyboardEvent(event)) event.stopPropagation();
      }}
      onKeyDown={(event) => {
        // Escape 留给 Ant Design 浮层；IME 按键仍留在当前输入中。
        if (['Escape', 'Tab'].includes(event.key) && !isImeKeyboardEvent(event)) return;
        // 保存属于全局画布命令，其他按键留在预览中，避免误触画布操作。
        if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's')
          return;
        event.stopPropagation();
      }}
    >
      {isAuthoring ? (
        settingsContent
      ) : (
        <Dropdown
          trigger={settingsPinned ? ['click'] : ['hover', 'click']}
          placement="topLeft"
          mouseLeaveDelay={0.18}
          open={settingsOpen}
          onOpenChange={(open) => {
            if (open) {
              settingsFocusReturnRef.current =
                document.activeElement instanceof HTMLElement
                  ? document.activeElement
                  : triggerRef.current;
            }
            setSettingsOpen(open);
            if (!open) setSettingsPinned(false);
          }}
          styles={{ root: { pointerEvents: 'auto' } }}
          getPopupContainer={(trigger: HTMLElement) =>
            trigger.closest<HTMLElement>('[role="dialog"]') ?? document.body
          }
          classNames={{ root: 'prompt-skill-settings-overlay' }}
          destroyOnHidden
          popupRender={() => settingsContent}
        >
          <Button
            type="button"
            ref={triggerRef}
            className="prompt-skill-trigger"
            aria-label="Skill 配置"
            aria-expanded={settingsOpen}
            aria-description={statusLabel}
            title={statusLabel}
            data-error={!!(error || skillsError) || undefined}
            onClick={() => setSettingsPinned(true)}
            data-selected={!!skillId || undefined}
          >
            {busy || skillsLoading ? (
              <LoaderCircle size={14} aria-hidden="true" />
            ) : draft ? (
              <Check size={14} aria-hidden="true" />
            ) : (
              <WandSparkles size={14} aria-hidden="true" />
            )}
            <span>Skill</span>
            <ChevronDown size={12} aria-hidden="true" />
          </Button>
        </Dropdown>
      )}
    </section>
  );
}

/** 模型与凭据共同构成选项身份，同名模型不会串连接。 */
function modelIdentity(model: ModelEntry): string {
  return JSON.stringify([model.id, model.credentialId ?? null]);
}

/** 比较冻结原文与当前输入；模型选择不改变原始文档身份。 */
function requestBaseline(request: PromptOptimizationRequest): string {
  return JSON.stringify([
    request.projectId,
    request.nodeId,
    request.mediaType,
    request.skillId,
    request.guidance?.trim() || undefined,
    request.promptDocument,
  ]);
}

/** 只在当前输入仍等于最近一次 Skill 回填结果时允许撤销，避免覆盖后续手工编辑。 */
function samePromptDocument(left: PromptDocument, right: PromptDocument): boolean {
  const leftParsed = promptDocumentSchema.safeParse(left);
  const rightParsed = promptDocumentSchema.safeParse(right);
  return (
    leftParsed.success &&
    rightParsed.success &&
    JSON.stringify(leftParsed.data) === JSON.stringify(rightParsed.data)
  );
}

/** 保留可读错误上下文，非 Error 异常使用稳定兜底。 */
function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : '提示词优化失败';
}

/** 轮询间隔为 1 秒；中止时同时清理定时器与监听器。 */
function waitForPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, 1_000);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  });
}
