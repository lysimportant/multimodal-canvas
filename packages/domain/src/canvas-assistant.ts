import { z } from 'zod';

/** 画布内置助手合同版本。 */
export const CANVAS_ASSISTANT_CONTRACT_VERSION = 1;

/** 助手运行模式：默认 agent，ask/plan 严格只读。 */
export const CANVAS_ASSISTANT_MODES = ['ask', 'plan', 'agent'] as const;
export const canvasAssistantModeSchema = z.enum(CANVAS_ASSISTANT_MODES);
export type CanvasAssistantMode = z.infer<typeof canvasAssistantModeSchema>;

/** 推理强度预设档位；是否接受仍由上游判定。 */
export const CANVAS_ASSISTANT_REASONING_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const;
export const canvasAssistantReasoningEffortSchema = z.enum(CANVAS_ASSISTANT_REASONING_EFFORTS);
export type CanvasAssistantReasoningEffort = z.infer<typeof canvasAssistantReasoningEffortSchema>;

/** ask 与 plan 模式允许派发的只读画布工具清单。 */
export const CANVAS_ASSISTANT_READ_ONLY_TOOLS = [
  'get_canvas',
  'list_assets',
  'list_models',
  'get_image',
  'list_project_runs',
  'get_run',
  'list_prompt_skills',
  'get_prompt_skill',
] as const;

/** 仅 agent 模式允许派发的写入、分享与运行工具清单。 */
export const CANVAS_ASSISTANT_AGENT_ONLY_TOOLS = [
  'create_asset_share_link',
  'apply_canvas_operations',
  'run_node',
  'cancel_run',
] as const;

/** 受控联网只读工具。只有服务端确认账号已启用联网时才会暴露。 */
export const CANVAS_ASSISTANT_NETWORK_TOOLS = ['web_search', 'web_fetch'] as const;

/** 内置助手全部受控工具清单。 */
export const CANVAS_ASSISTANT_ALL_TOOLS = [
  ...CANVAS_ASSISTANT_READ_ONLY_TOOLS,
  ...CANVAS_ASSISTANT_AGENT_ONLY_TOOLS,
  ...CANVAS_ASSISTANT_NETWORK_TOOLS,
] as const;

export type CanvasAssistantReadOnlyTool = (typeof CANVAS_ASSISTANT_READ_ONLY_TOOLS)[number];
export type CanvasAssistantAgentOnlyTool = (typeof CANVAS_ASSISTANT_AGENT_ONLY_TOOLS)[number];
export type CanvasAssistantNetworkTool = (typeof CANVAS_ASSISTANT_NETWORK_TOOLS)[number];
export type CanvasAssistantToolName = (typeof CANVAS_ASSISTANT_ALL_TOOLS)[number];

const READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(CANVAS_ASSISTANT_READ_ONLY_TOOLS);
const NETWORK_TOOL_SET: ReadonlySet<string> = new Set(CANVAS_ASSISTANT_NETWORK_TOOLS);
const ALL_TOOL_SET: ReadonlySet<string> = new Set(CANVAS_ASSISTANT_ALL_TOOLS);

/**
 * 判断指定模式是否允许派发目标工具。
 * 未知工具名在任何模式下均拒绝，防止历史消息或模型输出越权。
 */
export function isCanvasAssistantToolAllowed(
  mode: CanvasAssistantMode,
  toolName: string,
  networkEnabled = false,
): boolean {
  if (!ALL_TOOL_SET.has(toolName)) return false;
  if (NETWORK_TOOL_SET.has(toolName)) return networkEnabled;
  if (mode === 'agent') return true;
  return READ_ONLY_TOOL_SET.has(toolName);
}

/** 合同体积、长度与循环熔断上限。 */
export const CANVAS_ASSISTANT_MAX_ID_LENGTH = 128;
export const CANVAS_ASSISTANT_MAX_MESSAGE_LENGTH = 32_000;
export const CANVAS_ASSISTANT_MAX_HISTORY_MESSAGES = 40;
export const CANVAS_ASSISTANT_MAX_HISTORY_MESSAGE_LENGTH = 16_000;
export const CANVAS_ASSISTANT_MAX_HISTORY_TOTAL_CHARS = 120_000;
export const CANVAS_ASSISTANT_MAX_SELECTION_NODES = 100;
export const CANVAS_ASSISTANT_MAX_REFERENCES = 40;
export const CANVAS_ASSISTANT_DEFAULT_MAX_STEPS = 12;
export const CANVAS_ASSISTANT_MAX_TURN_TIMEOUT_MS = 180_000;
export const CANVAS_ASSISTANT_MAX_SUMMARY_LENGTH = 500;
export const CANVAS_ASSISTANT_MAX_NODE_IDS_PER_EVENT = 100;
export const CANVAS_ASSISTANT_MAX_TRACKED_IDS = 64;

/** 与 New API CanvasReceipt 对齐的请求编号格式。 */
export const CANVAS_ASSISTANT_REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** 可公开错误码清单；服务端错误响应统一收敛到此集合。 */
export const CANVAS_ASSISTANT_ERROR_CODES = [
  'authentication_required',
  'project_access_denied',
  'origin_rejected',
  'model_unavailable',
  'credential_not_found',
  'group_changed',
  'invalid_request',
  'turn_conflict',
  'turn_already_active',
  'dedupe_unavailable',
  'rate_limited',
  'tool_forbidden',
  'max_steps_exceeded',
  'turn_timeout',
  'client_disconnected',
  'upstream_error',
  'upstream_unavailable',
  'receipt_not_found',
  'turn_not_found',
  'internal_error',
  'unknown_error',
] as const;
export const canvasAssistantErrorCodeSchema = z.enum(CANVAS_ASSISTANT_ERROR_CODES);
export type CanvasAssistantErrorCode = z.infer<typeof canvasAssistantErrorCodeSchema>;

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

/** 安全标识符：禁止空串、路径段 `.`/`..` 及控制字符。 */
export const canvasAssistantIdentifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(CANVAS_ASSISTANT_MAX_ID_LENGTH)
  .refine((value) => value !== '.' && value !== '..' && !CONTROL_CHAR_PATTERN.test(value), {
    message: '标识符包含非法字符或保留路径段',
  });

/** 上游请求编号：与 New API 回执接口保持相同字符集和长度限制。 */
export const canvasAssistantRequestIdSchema = z
  .string()
  .refine(
    (value) => value !== '.' && value !== '..' && CANVAS_ASSISTANT_REQUEST_ID_PATTERN.test(value),
    { message: '请求编号格式无效' },
  );

/** 对话模型选择：与现网 `/v1/models` 合同一致，使用 group + credentialId + modelAlias。 */
export const canvasAssistantModelSelectionSchema = z
  .object({
    group: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), { message: '分组名称包含非法字符' }),
    modelAlias: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .refine((value) => !CONTROL_CHAR_PATTERN.test(value), { message: '模型别名包含非法字符' }),
    credentialId: z.string().uuid(),
    reasoningEffort: canvasAssistantReasoningEffortSchema.optional(),
  })
  .strict();
export type CanvasAssistantModelSelection = z.infer<typeof canvasAssistantModelSelectionSchema>;

/** 客户端历史消息：仅允许 user/assistant 纯文本，拒绝伪造 system 或 tool 消息。 */
export const canvasAssistantHistoryMessageSchema = z
  .object({
    role: z.enum(['user', 'assistant']),
    content: z.string().trim().min(1).max(CANVAS_ASSISTANT_MAX_HISTORY_MESSAGE_LENGTH),
  })
  .strict();
export type CanvasAssistantHistoryMessage = z.infer<typeof canvasAssistantHistoryMessageSchema>;

/** 显式结构化引用：服务端一律按 ID 与固定版本重查权威数据，不信任客户端附带正文。 */
export const canvasAssistantReferenceSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('node'),
      nodeId: canvasAssistantIdentifierSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('asset'),
      assetId: canvasAssistantIdentifierSchema,
      version: z.number().int().positive().safe(),
      mediaType: z.enum(['text', 'image', 'audio', 'video']),
    })
    .strict(),
  z
    .object({
      type: z.literal('skill'),
      skillId: canvasAssistantIdentifierSchema,
    })
    .strict(),
]);
export type CanvasAssistantReference = z.infer<typeof canvasAssistantReferenceSchema>;

/** 发送时冻结的画布选区快照。 */
export const canvasAssistantSelectionSchema = z
  .object({
    revision: z.number().int().nonnegative().safe(),
    nodeIds: z.array(canvasAssistantIdentifierSchema).max(CANVAS_ASSISTANT_MAX_SELECTION_NODES),
  })
  .strict();
export type CanvasAssistantSelection = z.infer<typeof canvasAssistantSelectionSchema>;

export const ASSISTANT_FILE_BYTES = 64 * 1024;
export const ASSISTANT_WORKSPACE_BYTES = 128 * 1024;

/** 文件句柄只留在浏览器。浏览器与 API 使用相同的相对路径与文本边界。 */
export function isAssistantPathSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 160 &&
    name === name.trim() &&
    !name.startsWith('.') &&
    !name.endsWith('.') &&
    !CONTROL_CHAR_PATTERN.test(name) &&
    !/[\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) &&
    !/^(?:node_modules|dist|build|vendor|coverage|target)$/i.test(name) &&
    !/(?:^|[._-])(?:env|secrets?|credentials?|tokens?|passwords?|private[._-]?key|id_rsa|id_ed25519|api[._-]?key)(?:[._-]|$)/i.test(
      name,
    )
  );
}

export const assistantFilePathSchema = z
  .string()
  .max(512)
  .refine((path) => {
    const parts = path.split('/');
    return (
      parts.length <= 16 &&
      parts.every(isAssistantPathSegment) &&
      /\.(?:txt|md|mdx|srt|vtt|csv|json|ya?ml|toml|xml|html|css|scss|[cm]?[jt]sx?|py|go|rs|java|vue|sql)$/i.test(
        path,
      )
    );
  }, '请选择目录内支持的文本文件');

export function isAssistantTextSafe(text: string) {
  return (
    !text.includes('\0') &&
    !/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|password|secret)["']?\s*[:=]\s*["']?[^\s"']{8,}|\bsk-[\w-]{20,}/i.test(
      text,
    )
  );
}

export const assistantFileTextSchema = z
  .string()
  .max(ASSISTANT_FILE_BYTES)
  .refine(
    (text) =>
      isAssistantTextSafe(text) && new TextEncoder().encode(text).length <= ASSISTANT_FILE_BYTES,
    '仅支持 64 KB 内、不含明显密钥的 UTF-8 文本',
  );

/** null 表示用户指定的新文件名，空字符串则表示已存在的空文件。 */
export const assistantWorkspaceSchema = z
  .array(
    z
      .object({ path: assistantFilePathSchema, content: assistantFileTextSchema.nullable() })
      .strict(),
  )
  .min(1)
  .max(8)
  .refine((files) => {
    const paths = new Set(files.map((file) => file.path.normalize('NFC').toLowerCase()));
    return (
      paths.size === files.length &&
      files.reduce((sum, file) => sum + new TextEncoder().encode(file.content ?? '').length, 0) <=
        ASSISTANT_WORKSPACE_BYTES
    );
  }, '请去除重复路径，并将本轮文件控制在 128 KB 以内');
export type AssistantWorkspaceFile = z.infer<typeof assistantWorkspaceSchema>[number];

const folderPath = z
  .string()
  .max(512)
  .refine((path) => path.split('/').length < 16 && path.split('/').every(isAssistantPathSegment));
const entryPath = z.union([folderPath, assistantFilePathSchema]);
const parentPath = (path: string) => path.slice(0, Math.max(path.lastIndexOf('/'), 0));
const comparable = (path: string) => path.normalize('NFC').toLowerCase();
const directoryEntry = z
  .object({
    path: entryPath,
    kind: z.enum(['file', 'directory']),
  })
  .strict();

export const assistantDirectorySchema = z
  .object({
    access: z.enum(['review', 'full']).optional(),
    path: z.union([z.literal(''), folderPath]),
    entries: z.array(directoryEntry).max(200),
  })
  .strict()
  .refine(
    ({ path, entries }) =>
      new Set(entries.map((entry) => comparable(entry.path))).size === entries.length &&
      entries.every(
        (entry) =>
          parentPath(entry.path) === path &&
          (entry.kind === 'file' ? assistantFilePathSchema : folderPath).safeParse(entry.path)
            .success,
      ),
    '清单必须是当前授权层级内不重复的条目',
  );
export type AssistantDirectory = z.infer<typeof assistantDirectorySchema>;

export const assistantDirectoryActionSchema = z
  .object({
    action: z.enum(['create', 'mkdir', 'read', 'rename', 'delete']),
    path: entryPath,
    to: entryPath.optional(),
    content: assistantFileTextSchema.optional(),
  })
  .strict()
  .refine(
    ({ action, content, to }) =>
      (action === 'rename') === (to !== undefined) &&
      (action === 'create' || content === undefined),
  );
export type AssistantDirectoryAction = z.infer<typeof assistantDirectoryActionSchema>;

/** Browser and runner both enforce the same turn-scoped, single-level capability. */
export function isAssistantDirectoryActionAllowed(
  directory: AssistantDirectory,
  change: AssistantDirectoryAction,
  mode: CanvasAssistantMode,
): boolean {
  if (!assistantDirectoryActionSchema.safeParse(change).success) return false;
  const { action, path, to } = change;
  if (parentPath(path) !== directory.path || (mode !== 'agent' && action !== 'read')) return false;
  const source = directory.entries.find((entry) => entry.path === path);
  if (action === 'read') return source?.kind === 'file';
  if (/(^|\/)AGENTS\.md$/i.test(path) || (to && /(^|\/)AGENTS\.md$/i.test(to))) return false;
  const available = (name: string) =>
    !directory.entries.some((entry) => comparable(entry.path) === comparable(name));
  if (action === 'create')
    return assistantFilePathSchema.safeParse(path).success && available(path);
  if (action === 'mkdir') return folderPath.safeParse(path).success && available(path);
  if (!source) return false;
  if (action === 'delete') return true;
  return Boolean(
    to &&
    parentPath(to) === directory.path &&
    available(to) &&
    (source.kind === 'file' ? assistantFilePathSchema : folderPath).safeParse(to).success,
  );
}

/** 本地验证任务只接受枚举值。连接凭据、目录句柄和执行用快照不属于助手协议。 */
export const ASSISTANT_LOCAL_TASKS = [
  'node --version',
  'node --test',
  'npm test',
  'npm run build',
  'npm run lint',
  'npm run typecheck',
] as const;
export const assistantLocalTaskSchema = z.enum(ASSISTANT_LOCAL_TASKS);
export type AssistantLocalTask = z.infer<typeof assistantLocalTaskSchema>;
export const assistantLocalResultSchema = z
  .object({
    task: assistantLocalTaskSchema,
    exitCode: z.number().int().safe(),
    output: z.string().max(8000),
    timedOut: z.boolean(),
    truncated: z.boolean(),
    durationMs: z.number().int().nonnegative().safe(),
  })
  .strict();
export type AssistantLocalResult = z.infer<typeof assistantLocalResultSchema>;
const assistantExecutorSchema = z
  .object({
    tasks: z.array(assistantLocalTaskSchema).max(ASSISTANT_LOCAL_TASKS.length),
    results: z.array(assistantLocalResultSchema).max(2),
  })
  .strict();

/** 多选技能按 ID 去重后累计的正文长度上限。 */
export const ASSISTANT_SKILL_TEXT_LIMIT = 48_000;
/** 个人前置指令独立于对话历史，不授予工具权限。 */
export const ASSISTANT_INSTRUCTIONS_LIMIT = 12000;
export const assistantInstructionsSchema = z
  .string()
  .max(ASSISTANT_INSTRUCTIONS_LIMIT)
  .trim()
  .min(1)
  .refine(isAssistantTextSafe, '前置指令不能含二进制内容或明显凭据');

/** revision 0 表示账号还未保存过。清空也会递增版本，避免旧浏览器重新导入。 */
const instructionRevision = z.number().int().nonnegative().safe();
export const assistantInstructionSettingsSchema = z
  .object({
    enabled: z.boolean(),
    content: z.union([z.literal(''), assistantInstructionsSchema]),
    revision: instructionRevision,
  })
  .strict()
  .refine((value) => !value.enabled || !!value.content, '启用前请填写指令');
export type AssistantInstructionSettings = z.infer<typeof assistantInstructionSettingsSchema>;
export const assistantInstructionResponseSchema = z
  .object({ accountId: z.string().min(1), settings: assistantInstructionSettingsSchema })
  .strict();

/** 助手轮次上下文。 */
export const canvasAssistantContextSchema = z
  .object({
    instructions: assistantInstructionsSchema.optional(),
    instructionsRevision: instructionRevision.optional(),
    selection: canvasAssistantSelectionSchema.optional(),
    workspace: assistantWorkspaceSchema.optional(),
    directory: assistantDirectorySchema.optional(),
    executor: assistantExecutorSchema.optional(),
    references: z
      .array(canvasAssistantReferenceSchema)
      .max(CANVAS_ASSISTANT_MAX_REFERENCES)
      .default([]),
  })
  .strict();
export type CanvasAssistantContext = z.infer<typeof canvasAssistantContextSchema>;

/** `POST /v1/projects/:projectId/assistant/turns` 请求体合同。 */
export const canvasAssistantTurnRequestSchema = z
  .object({
    conversationId: canvasAssistantIdentifierSchema,
    turnId: canvasAssistantIdentifierSchema,
    mode: canvasAssistantModeSchema,
    model: canvasAssistantModelSelectionSchema,
    history: z
      .array(canvasAssistantHistoryMessageSchema)
      .max(CANVAS_ASSISTANT_MAX_HISTORY_MESSAGES)
      .default([]),
    message: z.string().trim().min(1).max(CANVAS_ASSISTANT_MAX_MESSAGE_LENGTH),
    context: canvasAssistantContextSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.context?.executor &&
      (value.mode !== 'agent' || value.context.directory?.access !== 'full')
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: '仅完全权限目录下的 Agent 可使用本地验证',
        path: ['context', 'executor'],
      });
    }
    let totalChars = 0;
    for (const item of value.history) {
      totalChars += item.content.length;
    }
    if (totalChars > CANVAS_ASSISTANT_MAX_HISTORY_TOTAL_CHARS) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `历史消息总长度超过上限（${CANVAS_ASSISTANT_MAX_HISTORY_TOTAL_CHARS} 字符）`,
        path: ['history'],
      });
    }
  });
export type CanvasAssistantTurnRequest = z.infer<typeof canvasAssistantTurnRequestSchema>;

function canonicalAssistantJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalAssistantJsonValue(item)));
  }
  if (typeof value !== 'object') return undefined;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => [key, canonicalAssistantJsonValue(item)]),
  );
}

/** 规范化助手轮次请求 JSON（对象键递归排序，数组顺序保持有意义）。 */
export function canonicalAssistantTurnRequestJson(request: CanvasAssistantTurnRequest): string {
  const normalized = canvasAssistantTurnRequestSchema.parse(request);
  return JSON.stringify(canonicalAssistantJsonValue(normalized));
}

/** 生成带版本命名空间与账号/项目范围的请求指纹原文。 */
export function assistantTurnRequestFingerprintMaterial(input: {
  accountId: string;
  projectId: string;
  request: CanvasAssistantTurnRequest;
}): string {
  const accountId = canvasAssistantIdentifierSchema.parse(input.accountId);
  const projectId = canvasAssistantIdentifierSchema.parse(input.projectId);
  return `multimodal-canvas:assistant-turn:v${CANVAS_ASSISTANT_CONTRACT_VERSION}:${JSON.stringify([
    accountId,
    projectId,
  ])}:${canonicalAssistantTurnRequestJson(input.request)}`;
}

/** 上游回执状态。 */
export const canvasAssistantReceiptStatusSchema = z.enum([
  'pending',
  'settled',
  'refunded',
  'unknown',
]);
export type CanvasAssistantReceiptStatus = z.infer<typeof canvasAssistantReceiptStatusSchema>;

/** 轮次生命周期状态。 */
export const canvasAssistantTurnStatusSchema = z.enum([
  'active',
  'completed',
  'failed',
  'aborted',
  'unknown',
]);
export type CanvasAssistantTurnStatus = z.infer<typeof canvasAssistantTurnStatusSchema>;

/** 消息与工具事件中的可点击节点引用。 */
export const canvasAssistantNodeCitationSchema = z
  .object({
    nodeId: canvasAssistantIdentifierSchema,
    label: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type CanvasAssistantNodeCitation = z.infer<typeof canvasAssistantNodeCitationSchema>;

/** 单步上游模型调用的公开用量与回执摘要。 */
export const canvasAssistantUsageSchema = z
  .object({
    step: z.number().int().min(1).safe(),
    requestId: canvasAssistantRequestIdSchema.optional(),
    inputTokens: z.number().int().nonnegative().safe().optional(),
    outputTokens: z.number().int().nonnegative().safe().optional(),
    totalTokens: z.number().int().nonnegative().safe().optional(),
    receiptStatus: canvasAssistantReceiptStatusSchema,
    quota: z.string().trim().min(1).max(64).optional(),
    quotaPerUnit: z.string().trim().min(1).max(64).optional(),
    settledAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
export type CanvasAssistantUsage = z.infer<typeof canvasAssistantUsageSchema>;

const baseEventFields = {
  turnId: canvasAssistantIdentifierSchema,
  seq: z.number().int().min(1).safe(),
};

const trackedRequestIdsField = z
  .array(canvasAssistantRequestIdSchema)
  .max(CANVAS_ASSISTANT_MAX_TRACKED_IDS)
  .default([]);

const trackedRunIdsField = z
  .array(canvasAssistantIdentifierSchema)
  .max(CANVAS_ASSISTANT_MAX_TRACKED_IDS)
  .default([]);

const canvasAssistantToolNameSchema = z.enum(CANVAS_ASSISTANT_ALL_TOOLS);

/** NDJSON 流式事件合同：排除隐藏推理、原始工具输入输出、凭据、媒体字节与签名 URL。 */
export const canvasAssistantStreamEventSchema = z.discriminatedUnion('type', [
  z
    .object({
      ...baseEventFields,
      type: z.literal('turn.started'),
      conversationId: canvasAssistantIdentifierSchema,
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('message.delta'),
      text: z.string().min(1).max(CANVAS_ASSISTANT_MAX_MESSAGE_LENGTH),
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('file.proposed'),
      path: assistantFilePathSchema,
      content: assistantFileTextSchema,
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('directory.proposed'),
      change: assistantDirectoryActionSchema,
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('command.proposed'),
      task: assistantLocalTaskSchema,
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('tool.started'),
      callId: canvasAssistantIdentifierSchema,
      toolName: canvasAssistantToolNameSchema,
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('tool.finished'),
      callId: canvasAssistantIdentifierSchema,
      toolName: canvasAssistantToolNameSchema,
      status: z.enum(['succeeded', 'failed', 'blocked']),
      summary: z.string().trim().min(1).max(CANVAS_ASSISTANT_MAX_SUMMARY_LENGTH),
      nodeCitations: z
        .array(canvasAssistantNodeCitationSchema)
        .max(CANVAS_ASSISTANT_MAX_NODE_IDS_PER_EVENT)
        .optional(),
      runId: canvasAssistantIdentifierSchema.optional(),
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('canvas.changed'),
      revision: z.number().int().nonnegative().safe(),
      affectedNodeIds: z
        .array(canvasAssistantIdentifierSchema)
        .max(CANVAS_ASSISTANT_MAX_NODE_IDS_PER_EVENT),
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('usage'),
      usage: canvasAssistantUsageSchema,
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('done'),
      status: z.literal('completed'),
      requestIds: trackedRequestIdsField,
      runIds: trackedRunIdsField,
      nodeCitations: z
        .array(canvasAssistantNodeCitationSchema)
        .max(CANVAS_ASSISTANT_MAX_NODE_IDS_PER_EVENT)
        .optional(),
    })
    .strict(),
  z
    .object({
      ...baseEventFields,
      type: z.literal('error'),
      status: z.enum(['failed', 'unknown', 'aborted']),
      code: canvasAssistantErrorCodeSchema,
      message: z.string().trim().min(1).max(CANVAS_ASSISTANT_MAX_SUMMARY_LENGTH),
      requestIds: trackedRequestIdsField,
      runIds: trackedRunIdsField,
    })
    .strict(),
]);
export type CanvasAssistantStreamEvent = z.infer<typeof canvasAssistantStreamEventSchema>;

/** 判断事件是否为流式终态事件。 */
export function isCanvasAssistantTerminalEvent(
  event: CanvasAssistantStreamEvent,
): event is Extract<CanvasAssistantStreamEvent, { type: 'done' | 'error' }> {
  return event.type === 'done' || event.type === 'error';
}

export type CanvasAssistantEventSequenceValidation =
  | {
      ok: true;
      turnId: string;
      status: CanvasAssistantTurnStatus;
      lastSeq: number;
      requestIds: string[];
      runIds: string[];
    }
  | {
      ok: false;
      reason:
        | 'empty_sequence'
        | 'invalid_event'
        | 'missing_turn_started'
        | 'turn_id_mismatch'
        | 'non_sequential_seq'
        | 'event_after_terminal';
      index: number;
    };

/**
 * 校验单轮 NDJSON 事件序列的完整性、序号连续性与终态唯一性，
 * 并汇总多步调用中的去重 requestIds 与 runIds。
 */
export function validateCanvasAssistantEventSequence(
  events: readonly unknown[],
): CanvasAssistantEventSequenceValidation {
  if (events.length === 0) {
    return { ok: false, reason: 'empty_sequence', index: 0 };
  }
  let turnId = '';
  let expectedSeq = 1;
  let lastSeq = 0;
  let status: CanvasAssistantTurnStatus = 'active';
  let sawTerminal = false;
  const requestIds = new Set<string>();
  const runIds = new Set<string>();

  for (let index = 0; index < events.length; index += 1) {
    if (sawTerminal) {
      return { ok: false, reason: 'event_after_terminal', index };
    }
    const parsed = canvasAssistantStreamEventSchema.safeParse(events[index]);
    if (!parsed.success) {
      return { ok: false, reason: 'invalid_event', index };
    }
    const event = parsed.data;
    if (index === 0) {
      if (event.type !== 'turn.started' || event.seq !== 1) {
        return { ok: false, reason: 'missing_turn_started', index };
      }
      turnId = event.turnId;
    } else {
      if (event.turnId !== turnId) {
        return { ok: false, reason: 'turn_id_mismatch', index };
      }
      if (event.seq !== expectedSeq) {
        return { ok: false, reason: 'non_sequential_seq', index };
      }
    }
    lastSeq = event.seq;
    expectedSeq = event.seq + 1;

    if (event.type === 'usage' && event.usage.requestId) {
      requestIds.add(event.usage.requestId);
    } else if (event.type === 'tool.finished' && event.runId) {
      runIds.add(event.runId);
    } else if (event.type === 'done') {
      for (const reqId of event.requestIds) requestIds.add(reqId);
      for (const runId of event.runIds) runIds.add(runId);
      status = 'completed';
      sawTerminal = true;
    } else if (event.type === 'error') {
      for (const reqId of event.requestIds) requestIds.add(reqId);
      for (const runId of event.runIds) runIds.add(runId);
      status = event.status;
      sawTerminal = true;
    }
  }

  return {
    ok: true,
    turnId,
    status,
    lastSeq,
    requestIds: [...requestIds],
    runIds: [...runIds],
  };
}

/** `GET /v1/projects/:projectId/assistant/turns/:turnId` 响应合同。 */
export const canvasAssistantTurnStatusResponseSchema = z
  .object({
    version: z.literal(CANVAS_ASSISTANT_CONTRACT_VERSION),
    conversationId: canvasAssistantIdentifierSchema,
    turnId: canvasAssistantIdentifierSchema,
    status: canvasAssistantTurnStatusSchema,
    requestIds: z.array(canvasAssistantRequestIdSchema).max(CANVAS_ASSISTANT_MAX_TRACKED_IDS),
    runIds: z.array(canvasAssistantIdentifierSchema).max(CANVAS_ASSISTANT_MAX_TRACKED_IDS),
    lastSeq: z.number().int().nonnegative().safe(),
    usages: z.array(canvasAssistantUsageSchema).max(CANVAS_ASSISTANT_MAX_TRACKED_IDS).optional(),
    error: z
      .object({
        code: canvasAssistantErrorCodeSchema,
        message: z.string().trim().min(1).max(CANVAS_ASSISTANT_MAX_SUMMARY_LENGTH),
      })
      .strict()
      .optional(),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type CanvasAssistantTurnStatusResponse = z.infer<
  typeof canvasAssistantTurnStatusResponseSchema
>;

/** `GET /v1/projects/:projectId/assistant/receipts/:requestId` 响应合同。 */
export const canvasAssistantReceiptResponseSchema = z
  .object({
    version: z.literal(CANVAS_ASSISTANT_CONTRACT_VERSION),
    requestId: canvasAssistantRequestIdSchema,
    taskId: canvasAssistantIdentifierSchema.optional(),
    model: z.string().trim().min(1).max(512),
    group: z.string().trim().min(1).max(256),
    status: canvasAssistantReceiptStatusSchema,
    quota: z.string().trim().min(1).max(64).optional(),
    quotaPerUnit: z.string().trim().min(1).max(64).optional(),
    pricingVersion: z.string().trim().min(1).max(128).optional(),
    settledAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
export type CanvasAssistantReceiptResponse = z.infer<typeof canvasAssistantReceiptResponseSchema>;
