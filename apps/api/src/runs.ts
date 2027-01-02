import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { Job, Queue, type ConnectionOptions } from 'bullmq';
import { ExecutionError, PrismaExecutionService } from '@multimodal-canvas/execution';
import type { PrismaClient } from '@prisma/client';
import {
  canTransitionRunStatus,
  getExecutionPromptDocument,
  createMockPromptOptimizationOutput,
  parsePromptOptimizationOutput,
  parseReversePromptOutput,
  portRoleSchema,
  renderPromptDocument,
  runJobDataSchema,
  runJobResultSchema,
  providerJobSchema,
  requestPromptRecordKey,
  requestPromptRecordSchema,
  runResultAssetSchema,
  runResultSchema,
  runSnapshotSchema,
  type CanvasDocument,
  type CanvasNode,
  type FrozenImageEditCapability,
  type FrozenPromptMention,
  type MediaType,
  type RunJobData,
  type RunResult,
  type RunResultAsset,
  type ProviderJob,
  type RunRecord,
  type RunCredentialReference,
  type RunSnapshot,
  type RunStatus,
  type RequestPromptRecord,
  runSnapshotFingerprintMaterial,
} from '@multimodal-canvas/domain';
import {
  databaseRunId,
  isPrismaUuid,
  requestPromptSummary,
  type AssetRequestPromptRecord,
  type ProjectRunChangeCursor,
  PROJECT_RUN_CHANGE_PAGE_SIZE,
  PrismaRunPersistence,
  type RequestPromptStore,
} from './run-persistence';
import type {
  RequestPromptCapture,
  ResolvedMention,
  VideoProgress,
} from '@multimodal-canvas/providers';

// A tiny 1-second fragmented H.264 MP4 keeps the default provider useful in
// local development without pretending that arbitrary text is a playable
// video. The bytes were generated once with ffmpeg and verified with ffprobe.
const MOCK_VIDEO_MP4_BASE64 =
  'AAAAHGZ0eXBpc281AAACAGlzbzVpc282bXA0MQAAAv5tb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAAPoAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACAXRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAEAAAABAAAAAAAZ1tZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAAEAAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAdmlkZQAAAAAAAAAAAAAAAFZpZGVvSGFuZGxlcgAAAAFIbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABCHN0YmwAAAC8c3RzZAAAAAAAAAABAAAArGF2YzEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAEAAQAEgAAABIAAAAAAAAAAEWTGF2YzYwLjMuMTAwIGxpYm8yNjRydAAAAAAAAAAAAAAY//8AAAAyYXZjQwFkAAv/4QAXZ2QAC6wZGpyEAAADAAQAAAMACjwiEagBAARo7jyA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAw1AAAMNQAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAAKG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjAuMy4xMDAAAABobW9vZgAAABBtZmhkAAAAAAAAAAEAAABQdHJhZwAAABx0ZmhkAAIAOAAAAAEAAEAAAAAAOgEBAAAAAAAUdGZkdAEAAAAAAAAAAAAAAAAAABh0cnVuAAAABQAAAAEAAABwAgAAAAAAAEJtZGF0AAAAF2dkAAusGRqchAAAAwAEAAADAAo8IhGoAAAABGjuPIAAAAATZbgABAAAB3/6eB7n500Yldj/8AAAAENtZnJhAAAAK3RmcmEBAAAAAAAAAQAAAAAAAAABAAAAAAAAAAAAAAAAAAADGgEBAQAAABBtZnJvAAAAAAAAAEM=';

const MOCK_VIDEO_MP4 = Buffer.from(MOCK_VIDEO_MP4_BASE64, 'base64');

export const RUN_QUEUE_NAME = 'multimodal-canvas-runs';
export const DEFAULT_RUN_QUEUE_ATTEMPTS = 3;
export const DEFAULT_RUN_QUEUE_BACKOFF_MS = 2_000;
const ACTIVE_QUEUE_JOB_TYPES = ['waiting', 'active', 'delayed', 'paused'] as const;
const ALL_QUEUE_JOB_TYPES = [
  'waiting',
  'active',
  'completed',
  'failed',
  'delayed',
  'paused',
] as const;
export const DURABLE_RUN_QUEUE_RETENTION = {
  removeOnComplete: { age: 3_600, count: 100 },
  removeOnFail: { age: 86_400, count: 200 },
} as const;
export type RunQueueRetryPolicy = { attempts: number; backoffMs: number };

function resolveQueueInteger(
  raw: string | undefined,
  options: { name: string; fallback: number; min: number; max: number },
): number {
  if (raw === undefined || raw.trim() === '') return options.fallback;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < options.min || value > options.max) {
    throw new Error(`${options.name} 必须是 ${options.min}~${options.max} 之间的整数`);
  }
  return value;
}

/**
 * “生成已完成但结果归档失败”时 Worker 只会重试归档、不会重新生成；队列重试
 * 次数与退避间隔可由部署环境调整，默认保留原先的 3 次 / 2 秒指数退避。
 */
export function resolveRunQueueRetryPolicy(
  environment: NodeJS.ProcessEnv = process.env,
): RunQueueRetryPolicy {
  return {
    attempts: resolveQueueInteger(environment.RUN_QUEUE_ATTEMPTS, {
      name: 'RUN_QUEUE_ATTEMPTS',
      fallback: DEFAULT_RUN_QUEUE_ATTEMPTS,
      min: 1,
      max: 10,
    }),
    backoffMs: resolveQueueInteger(environment.RUN_QUEUE_BACKOFF_MS, {
      name: 'RUN_QUEUE_BACKOFF_MS',
      fallback: DEFAULT_RUN_QUEUE_BACKOFF_MS,
      min: 100,
      max: 60_000,
    }),
  };
}
export type RunProviderName = 'mock' | 'newapi';
export type RunCreateOptions = {
  idempotencyKey?: string;
  userId?: string;
};

/** 原任务恢复选项；不接受新的生成参数。 */
export type RunRecoveryOptions = {
  /** 仅查询已有视频平台任务并归档资源，不创建新的 Provider 请求。 */
  retrieveOnly?: boolean;
};

/**
 * Provider-neutral output that can be archived by the API's local asset
 * adapter. Provider implementations may return a richer output envelope;
 * the memory service only consumes these fields after normalization.
 */
export type RunOutput = {
  content: Buffer;
  mimeType: string;
  format?: string;
};

/** Common output shape accepted from an injected Provider implementation. */
export type RunExecutionOutput = {
  mediaType?: 'text' | 'image' | 'audio' | 'video';
  kind?: string;
  text?: string;
  url?: string;
  base64?: string;
  content?: Buffer;
  mimeType?: string;
  format?: string;
};

export type RunExecution = {
  result: RunResult;
  output?: RunExecutionOutput;
  providerJob?: Partial<ProviderJob> & Pick<ProviderJob, 'provider'>;
};

export type RunProviderJobUpdate = Partial<ProviderJob> & Pick<ProviderJob, 'provider'>;

/**
 * Provider callback normalized by the API webhook boundary. The payload is
 * intentionally provider-neutral; raw webhook fields are retained only as
 * sanitized diagnostics on the local provider-job record.
 */
export type ProviderWebhookUpdate = {
  provider: string;
  platformJobId: string;
  status?: ProviderJob['status'];
  progress?: number;
  videoProgress?: VideoProgress;
  payload?: Record<string, unknown>;
  error?: string;
};

export type RunExecutorRequest = {
  snapshot: RunSnapshot;
  /** 运行提交者，用于本地执行前重新验证个人资源归属；不发给供应商。 */
  userId?: string;
  /** 仅进程内传递的已读取资源内容，不写入运行快照。 */
  resolvedMentions?: readonly ResolvedMention[];
  /** 仅本次视频超分请求使用的冻结版本文件，不进入快照或请求记录。 */
  upscaleFiles?: Map<string, Blob>;
  /** 检查读取资源期间的取消状态，发送前必须停止已取消运行。 */
  isCancelled?: () => boolean;
  /** 由内存运行服务提供的真实运行身份，供 Provider 发送前留存请求。 */
  runId?: string;
  attempt?: number;
  onRequestPrompt?: RequestPromptCapture;
  /** Existing asynchronous task identity; providers must resume it without POSTing again. */
  providerJob?: RunProviderJobUpdate;
  reportProgress?: (progress: number) => Promise<void> | void;
  /** Called as soon as an asynchronous provider creates or updates a platform task. */
  onProviderJob?: (providerJob: RunProviderJobUpdate) => Promise<void> | void;
};

/**
 * A function or Provider-like object can be injected for local New API runs.
 * Keeping this structural means the API does not need to know provider
 * specific request fields or credentials.
 */
export type RunExecutor =
  | ((request: RunExecutorRequest) => Promise<RunResult | RunExecution>)
  | { execute(request: RunExecutorRequest): Promise<RunResult | RunExecution> };

export type RunResultArchiver = (input: {
  run: Readonly<RunRecord>;
  result: RunResult;
  output?: RunOutput;
}) => Promise<RunResultAsset | undefined>;

export class RunServiceError extends Error {
  constructor(
    public readonly code: 'not_found' | 'invalid_target' | 'invalid_state' | 'idempotency_conflict',
    message: string,
  ) {
    super(message);
  }
}

export const FORCE_INTERRUPTED_ERROR_CODE = 'FORCE_INTERRUPTED_BY_USER';
export const FORCE_INTERRUPTED_MESSAGE =
  '已手动强行中断；上游任务不会被取消或自动退款，若上游后续完成可点击「获取资源」找回';
/** 已提交上游的任务超过 8900 秒仍无终态（死任务）才允许强行中断释放卡片。 */
export const FORCE_FAIL_STALE_TIMEOUT_MS = 8900 * 1000;
export const FORCE_FAIL_IN_FLIGHT_ERROR =
  '任务已提交上游，排队或生成中暂不允许中断；超过 8900 秒仍无响应时将开放强行中断';

function canForceFailActiveRun(
  run: Pick<RunRecord, 'status' | 'createdAt' | 'providerJob'>,
  jobState?: string,
  nowMs = Date.now(),
): boolean {
  const hasUpstreamTask = Boolean(run.providerJob?.platformJobId?.trim());
  const isUnsent =
    run.status === 'queued' &&
    !hasUpstreamTask &&
    (!jobState || jobState === 'waiting' || jobState === 'delayed' || jobState === 'prioritized');
  if (isUnsent) return true;
  const createdAtMs = Date.parse(run.createdAt);
  return Number.isFinite(createdAtMs) && nowMs - createdAtMs >= FORCE_FAIL_STALE_TIMEOUT_MS;
}

export interface RunService {
  create(snapshot: RunSnapshot, options?: RunCreateOptions): Promise<RunRecord>;
  get(runId: string): Promise<RunRecord | undefined>;
  listByProject(projectId: string): Promise<RunRecord[]>;
  /** 读取项目内每个节点最新的一条可见运行，顺序按创建时间、尝试次数和运行 ID 判定。 */
  listLatestByProject?(projectId: string): Promise<RunRecord[]>;
  /**
   * 增量列出项目内自 `since` 之后更新的运行身份。
   *
   * 事件推送方按游标轮询时使用，避免每次轮询都全量扫描项目历史；调用方随后用
   * {@link getProjectRunChanges} 或 {@link get} 读取最新状态。未实现该方法的后端（如内存模式）由
   * 调用方回退到 {@link listByProject}。
   */
  listProjectRunChanges?(
    projectId: string,
    since: Date,
    after?: ProjectRunChangeCursor,
  ): Promise<Array<{ id: string; updatedAt: string }>>;
  /** 按输入顺序恢复当前状态，已消失或不属于此项目的运行用 undefined 占位。 */
  getProjectRunChanges?(
    projectId: string,
    ids: readonly string[],
  ): Promise<(RunRecord | undefined)[]>;
  /** 检查当前任务后端连接；内存模式明确报告本地服务可用。 */
  health?(): Promise<void>;
  /** Apply an asynchronous provider callback when the service owns queue state. */
  applyProviderWebhook?(update: ProviderWebhookUpdate): Promise<RunRecord | undefined>;
  retry(runId: string, options?: RunCreateOptions): Promise<RunRecord>;
  /** 重新投递原任务；只读模式也可恢复失败 Job，不接受修改快照或发送身份。 */
  recover?(runId: string, options?: RunRecoveryOptions): Promise<RunRecord>;
  cancel(runId: string): Promise<RunRecord>;
  /** 强行将卡住的活动任务标为失败以解锁卡片；保留原上游任务 ID 以便后续点击「获取资源」找回。 */
  forceFail?(runId: string): Promise<RunRecord>;
  close(): Promise<void>;
}

type ProjectRunCandidate = Pick<
  RunRecord,
  'id' | 'projectId' | 'targetNodeId' | 'createdAt' | 'attempt' | 'snapshot'
>;

export function isVisibleProjectRun(run: ProjectRunCandidate, projectId: string): boolean {
  return (
    run.projectId === projectId && !run.snapshot.reversePrompt && !run.snapshot.promptOptimization
  );
}

/** 为尚未实现最新运行查询的后端复用项目历史，与前端节点恢复使用相同的新旧顺序。 */
export async function listLatestProjectRuns(
  service: RunService,
  projectId: string,
): Promise<RunRecord[]> {
  if (service.listLatestByProject) return service.listLatestByProject(projectId);
  return selectLatestVisibleProjectRuns(await service.listByProject(projectId), projectId);
}

function compareProjectRunRecency(left: ProjectRunCandidate, right: ProjectRunCandidate): number {
  return (
    (Date.parse(left.createdAt) || 0) - (Date.parse(right.createdAt) || 0) ||
    left.attempt - right.attempt ||
    left.id.localeCompare(right.id)
  );
}

function selectLatestVisibleProjectRuns<T extends ProjectRunCandidate>(
  candidates: readonly T[],
  projectId: string,
): T[] {
  const latest = new Map<string, T>();
  for (const run of candidates) {
    if (!isVisibleProjectRun(run, projectId)) continue;
    const current = latest.get(run.targetNodeId);
    if (!current || compareProjectRunRecency(run, current) > 0) {
      latest.set(run.targetNodeId, run);
    }
  }
  return [...latest.values()].sort(compareProjectRunRecency);
}

/**
 * 按目标节点取项目内全部状态中最新的一次运行。
 *
 * 旧结果能否继续作为下游新提交的来源，取决于该节点最新运行是否成功：较新的失败、
 * 取消或未完成运行意味着旧输出已经解绑；已提交运行冻结的快照按原样保留。
 * @param runs 项目运行记录，可包含全部状态。
 * @param projectId 当前项目；其他项目的记录不参与判定。
 * @returns 以目标节点 ID 为键的最新运行；没有任何运行的节点不产生条目。
 */
export function latestRunsByTargetNode(
  runs: readonly RunRecord[],
  projectId: string,
): Map<string, RunRecord> {
  const sorted = [...runs]
    .filter((run) => run.projectId === projectId)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const latest = new Map<string, RunRecord>();
  for (const run of sorted) {
    if (!latest.has(run.targetNodeId)) latest.set(run.targetNodeId, run);
  }
  return latest;
}

/**
 * 校验来源节点最新一次生成是否仍可被新的下游提交引用。
 * @param latestRun 该节点在全部状态中的最新运行；没有任何运行时为 undefined。
 * @param label 节点显示名称，用于给出可定位的中文错误。
 * @throws RunServiceError 最新运行失败/取消（旧输出已解绑）或尚未完成。
 */
export function assertLatestRunOutputUsable(latestRun: RunRecord | undefined, label: string): void {
  if (!latestRun || latestRun.status === 'succeeded') return;
  if (latestRun.status === 'failed' || latestRun.status === 'cancelled') {
    throw new RunServiceError(
      'invalid_target',
      `节点「${label}」的最新生成未成功，旧输出已解绑，请重新生成或手动固定结果后再提交`,
    );
  }
  throw new RunServiceError(
    'invalid_target',
    `节点「${label}」的生成任务尚未完成，暂无可引用输出，请等待完成后再提交`,
  );
}

/** 判断节点是否直接提供已有资产；手动输出作为目标显式重跑时仍执行原模型。 */
export function isRunAssetSource(node: CanvasNode, targetNodeId?: string): boolean {
  return (
    node.data.mode === 'source' || (node.data.manualOutput === true && node.id !== targetNodeId)
  );
}

/** 返回目标及其启用的上游闭包；已有来源资产截断遍历，供模型、提及和资产冻结共同使用。 */
export function getRunSnapshotIncludedNodeIds(
  canvas: CanvasDocument,
  targetNodeId: string,
): ReadonlySet<string> {
  const nodesById = new Map(canvas.nodes.map((node) => [node.id, node]));
  const includedNodeIds = new Set([targetNodeId]);
  const pendingNodeIds = [targetNodeId];

  while (pendingNodeIds.length > 0) {
    const nodeId = pendingNodeIds.pop();
    if (!nodeId) continue;
    const node = nodesById.get(nodeId);
    if (node && isRunAssetSource(node, targetNodeId)) continue;
    for (const edge of canvas.edges) {
      if (edge.targetNodeId !== nodeId || includedNodeIds.has(edge.sourceNodeId)) continue;
      const source = nodesById.get(edge.sourceNodeId);
      if (!source || source.data.enabled === false) continue;
      includedNodeIds.add(edge.sourceNodeId);
      pendingNodeIds.push(edge.sourceNodeId);
    }
  }

  return includedNodeIds;
}

export type FrozenRunAssetRef = {
  assetId: string;
  version: number;
  contentUrl: string;
  /** 选中视频版本的探测时长；缺省时不得从可变资产元数据推断。 */
  durationSeconds?: number;
};

/**
 * 将目标及其依赖冻结成可排队执行的快照，不修改画布。
 * @param projectId 已授权的项目 ID。
 * @param canvas 提交时画布，资产版本和模型由 options 中的服务端解析结果覆盖。
 * @param targetNodeId 要执行的非来源节点 ID。
 * @param options 已验证的模型、凭据、资产、提及及按节点编辑限制。
 * @returns 与后续画布变更隔离的运行快照。
 * @throws 目标不存在、被禁用、是来源节点，或快照不满足领域契约时失败。
 */
export function createRunSnapshot(
  projectId: string,
  canvas: CanvasDocument,
  targetNodeId: string,
  options: {
    modelAlias?: string;
    /** 目标提交参数，按字段覆盖保存参数和节点推理强度；合并后独立深拷贝。 */
    parameters?: Record<string, unknown>;
    credentialId?: string;
    credentialVersion?: number;
    /** Final aliases resolved by the API for included non-source nodes. */
    nodeModelAliases?: Readonly<Record<string, string>>;
    /** Immutable credential selected for each included provider-backed node. */
    nodeCredentialReferences?: Readonly<Record<string, RunCredentialReference>>;
    /** Immutable asset-version references resolved by the API for included nodes. */
    frozenAssetRefs?: Readonly<Record<string, FrozenRunAssetRef>>;
    /** 提交 API 已完成权限和版本校验的内联资源提及。 */
    frozenPromptMentions?: readonly FrozenPromptMention[];
    /** 目标节点的目录编辑限制；缺省时兼容接口不额外收窄输入。 */
    frozenImageEditCapability?: FrozenImageEditCapability;
    /** 按执行节点解析的编辑限制；未声明能力的节点不生成默认条目。 */
    frozenNodeImageEditCapabilities?: Readonly<Record<string, FrozenImageEditCapability>>;
  } = {},
): RunSnapshot {
  const target = canvas.nodes.find((node) => node.id === targetNodeId);
  if (!target) throw new RunServiceError('invalid_target', 'run target node not found');
  if (target.data.mode === 'source') {
    throw new RunServiceError('invalid_target', 'source nodes cannot be run directly');
  }
  if (target.data.enabled === false) {
    throw new RunServiceError('invalid_target', 'disabled nodes cannot be run');
  }

  const targetModelAlias =
    options.nodeModelAliases?.[targetNodeId] ??
    options.modelAlias ??
    target.data.modelAlias ??
    `mock-${target.data.mediaType}`;
  const includedNodeIds = getRunSnapshotIncludedNodeIds(canvas, targetNodeId);
  const nodes = canvas.nodes
    .filter((node) => includedNodeIds.has(node.id))
    .map((node) => {
      const snapshotNode = clone(node);
      if (!isRunAssetSource(node, targetNodeId)) {
        const document = getExecutionPromptDocument(snapshotNode.data);
        if (document) snapshotNode.data.promptDocument = document;
      }
      // 前后段文字已在提交阶段并入 promptDocument，且仅用于画布编辑；
      // 不写入不可变运行快照，避免滚动更新或旧 Worker 校验快照指纹时误报损坏。
      delete snapshotNode.data.videoPromptPrefix;
      delete snapshotNode.data.videoPromptSuffix;
      if (node.data.manualOutput && node.id !== targetNodeId) {
        // 只改不可变执行快照；保存的生成配置保持原样，手动文本不会退回历史提示词。
        snapshotNode.data.mode = 'source';
        delete snapshotNode.data.prompt;
        delete snapshotNode.data.promptDocument;
        delete snapshotNode.data.modelAlias;
        delete snapshotNode.data.credentialId;
        delete snapshotNode.data.parameters;
        delete snapshotNode.data.inferenceStrength;
      }
      const modelAlias = options.nodeModelAliases?.[node.id];
      if (modelAlias !== undefined) {
        snapshotNode.data = { ...snapshotNode.data, modelAlias };
      }
      const frozenAssetRef = options.frozenAssetRefs?.[node.id];
      if (frozenAssetRef !== undefined) {
        snapshotNode.data = {
          ...snapshotNode.data,
          assetId: frozenAssetRef.assetId,
          contentUrl: frozenAssetRef.contentUrl,
        };
      }
      return snapshotNode;
    });
  const snapshotNodesById = new Map(nodes.map((node) => [node.id, node]));
  const edges = canvas.edges.filter(
    (edge) =>
      includedNodeIds.has(edge.sourceNodeId) &&
      includedNodeIds.has(edge.targetNodeId) &&
      snapshotNodesById.get(edge.targetNodeId)?.data.mode !== 'source',
  );
  const inputs = canvas.edges
    .filter((edge) => {
      if (edge.targetNodeId !== targetNodeId) return false;
      return canvas.nodes.find((node) => node.id === edge.sourceNodeId)?.data.enabled !== false;
    })
    .sort((left, right) => left.order - right.order)
    .map((edge) => {
      const source = canvas.nodes.find((node) => node.id === edge.sourceNodeId);
      if (!source) throw new RunServiceError('invalid_target', 'run input node not found');
      const snapshotSource = snapshotNodesById.get(source.id) ?? source;
      return {
        nodeId: source.id,
        role: portRoleSchema.parse(edge.targetHandle.slice('input:'.length)),
        sortOrder: edge.order,
        sourceAssetId: snapshotSource.data.assetId,
        ...(options.frozenAssetRefs?.[source.id]
          ? {
              sourceAssetVersion: options.frozenAssetRefs[source.id]!.version,
              ...(options.frozenAssetRefs[source.id]!.durationSeconds !== undefined
                ? { sourceDurationSeconds: options.frozenAssetRefs[source.id]!.durationSeconds }
                : {}),
            }
          : {}),
        snapshot: clone(snapshotSource),
      };
    });

  return runSnapshotSchema.parse({
    projectId,
    canvasRevision: canvas.revision,
    targetNodeId,
    modelAlias: targetModelAlias,
    ...(options.credentialId ? { credentialId: options.credentialId } : {}),
    ...(options.credentialVersion ? { credentialVersion: options.credentialVersion } : {}),
    ...(options.nodeCredentialReferences
      ? { nodeCredentialReferences: options.nodeCredentialReferences }
      : {}),
    parameters: clone({
      ...(target.data.parameters ?? {}),
      ...(target.data.inferenceStrength
        ? { inferenceStrength: target.data.inferenceStrength }
        : {}),
      ...(options.parameters ?? {}),
    }),
    submittedAt: new Date().toISOString(),
    nodes,
    edges,
    inputs,
    ...(options.frozenPromptMentions
      ? { promptMentions: options.frozenPromptMentions.map((mention) => clone(mention)) }
      : {}),
    ...(options.frozenImageEditCapability
      ? { imageEditCapability: clone(options.frozenImageEditCapability) }
      : {}),
    ...(options.frozenNodeImageEditCapabilities &&
    Object.keys(options.frozenNodeImageEditCapabilities).length > 0
      ? { nodeImageEditCapabilities: clone(options.frozenNodeImageEditCapabilities) }
      : {}),
  });
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** 根据供应商响应证据区分明确拒绝与发送结果未知；与 Worker 使用相同口径，不据此重发。 */
function requestPromptFailureStatus(error: unknown): 'sent' | 'failed' | 'unknown' {
  if (!isRecord(error)) return 'unknown';
  if (typeof error.platformJobId === 'string' && error.platformJobId.trim()) return 'sent';
  const status = error.status;
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 500 &&
    ![408, 425, 429].includes(status)
    ? 'failed'
    : 'unknown';
}

function mergeProviderJob(current: ProviderJob, update: RunProviderJobUpdate): ProviderJob {
  const updatedAt = new Date().toISOString();
  const merged = { ...current, ...update };
  const providerPayload = sanitizeProviderPayload(merged.payload);
  return providerJobSchema.parse({
    ...merged,
    ...(providerPayload ? { payload: providerPayload } : { payload: undefined }),
    // The local provider-job row is immutable in identity; only the platform
    // task fields may be supplied by an executor.
    id: current.id,
    provider: current.provider,
    createdAt: current.createdAt,
    status: update.status ?? current.status,
    progress: Math.max(0, Math.min(100, Math.max(current.progress, update.progress ?? 0))),
    updatedAt,
  });
}

function attachProviderErrorToRun(run: RunRecord, error: unknown) {
  if (!run.providerJob || !isRecord(error)) return;
  const platformJobId = typeof error.platformJobId === 'string' ? error.platformJobId.trim() : '';
  const providerPayload = sanitizeProviderPayload(error.providerPayload);
  if (!platformJobId && !providerPayload) return;
  run.providerJob = {
    ...run.providerJob,
    ...(platformJobId ? { platformJobId } : {}),
    ...(providerPayload
      ? { payload: { ...(run.providerJob.payload ?? {}), statusResponse: providerPayload } }
      : {}),
    updatedAt: new Date().toISOString(),
  };
}

/** Keep provider diagnostics useful without exposing credentials or signed URLs. */
function sanitizeProviderPayload(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!isRecord(value) || depth > 3) return undefined;
  const output: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value).slice(0, 64)) {
    if (
      /(url|uri|base64|data[-_]?url|binary|bytes|secret|authorization|api[-_]?key|password|credential|token)/i.test(
        key,
      )
    ) {
      continue;
    }
    if (typeof raw === 'string') {
      const normalized = raw.trim();
      if (normalized) output[key] = normalized.slice(0, 1_000);
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      if (typeof raw !== 'number' || Number.isFinite(raw)) output[key] = raw;
    } else if (Array.isArray(raw)) {
      const nested = raw
        .slice(0, 32)
        .map((item) => sanitizeProviderPayload(item, depth + 1))
        .filter((item): item is Record<string, unknown> => item !== undefined);
      if (nested.length > 0) output[key] = nested;
    } else if (isRecord(raw)) {
      const nested = sanitizeProviderPayload(raw, depth + 1);
      if (nested) output[key] = nested;
    }
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function sanitizeRunErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string' && error.trim()
        ? error
        : 'run execution failed';
  return (
    raw
      .replace(
        /(\b"?authorization"?\s*[:=]\s*"?)(?:(bearer|basic|token)(\s+))?[^"',;}\s]+/gi,
        '$1$2$3[redacted]',
      )
      .replace(/Bearer\s+[^\s,;)}\]]+/gi, 'Bearer [redacted]')
      .replace(
        /(\b"?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password)"?\s*[:=]\s*"?)[^"',;}\s]+/gi,
        '$1[redacted]',
      )
      .replace(/https?:\/\/[^\s)]+/gi, '[provider-url-redacted]')
      // 供应商错误可能在认证片段后继续回显请求正文或模型输入；只保留可诊断的前缀。
      .replace(
        /(\b(?:provider|upstream)\b.*?\breturned\s+Bearer\s+\[redacted\])(?:\s+.+)?$/i,
        '$1 [provider-error-redacted]',
      )
      .slice(0, 2000)
  );
}

function createProviderJob(
  runId: string,
  provider: RunProviderName,
  now: string,
  previous?: ProviderJob,
): ProviderJob {
  const fresh: ProviderJob = {
    id: `provider_job_${runId}`,
    provider,
    status: 'queued',
    progress: 0,
    createdAt: now,
    updatedAt: now,
  };
  // A platform task is externally billable and must survive a retry. Keep
  // only its provider identity/payload while assigning a new local row ID.
  // A confirmed terminal provider failure/cancellation must instead start a
  // new task; a timeout or transport error keeps the identity resumable.
  if (provider !== 'newapi' || !canResumeProviderJob(previous)) return fresh;
  return {
    ...previous,
    id: fresh.id,
    provider,
    status: 'submitted',
    progress: Math.max(0, Math.min(100, previous.progress)),
    createdAt: previous.createdAt,
    updatedAt: now,
  };
}

function canResumeProviderJob(previous: ProviderJob | undefined): previous is ProviderJob {
  if (!previous?.platformJobId) return false;
  if (previous.payload?.refundStatus) return false;
  if (previous.status !== 'failed' && previous.status !== 'cancelled') return true;
  const payload = previous.payload;
  const statusResponse = isRecord(payload?.statusResponse) ? payload.statusResponse : undefined;
  const providerStatus =
    typeof statusResponse?.providerStatus === 'string'
      ? statusResponse.providerStatus.toLowerCase()
      : typeof payload?.providerStatus === 'string'
        ? payload.providerStatus.toLowerCase()
        : undefined;
  return (
    !providerStatus ||
    !['failed', 'error', 'expired', 'cancelled', 'canceled'].includes(providerStatus)
  );
}

function providerWebhookStatus(update: ProviderWebhookUpdate): ProviderJob['status'] | undefined {
  return update.status;
}

/**
 * Apply a provider callback to a run record while preserving the local run
 * state machine. Webhooks may arrive before the worker has advanced its local
 * lifecycle, so terminal provider states first walk through `processing`.
 */
function applyProviderWebhookToRecord(
  run: RunRecord,
  update: ProviderWebhookUpdate,
): RunRecord | undefined {
  if (
    !run.providerJob ||
    run.providerJob.provider !== update.provider ||
    run.providerJob.platformJobId !== update.platformJobId
  ) {
    return undefined;
  }

  const requestedStatus = providerWebhookStatus(update);
  const currentStatus = run.providerJob.status;
  const terminalProviderStatus = ['succeeded', 'failed', 'cancelled'].includes(currentStatus);
  const status = terminalProviderStatus ? currentStatus : requestedStatus;
  const progress =
    status === 'succeeded' || status === 'failed' || status === 'cancelled' ? 100 : update.progress;
  let payload = sanitizeProviderPayload(update.payload);
  if (
    update.videoProgress &&
    run.snapshot.nodes.some(
      (node) => node.id === run.targetNodeId && node.data.mediaType === 'video',
    )
  ) {
    // 回调不能指定本地节点或覆盖经过解析的进度，保留 Worker 绑定的节点。
    const workflowNodeId = run.providerJob.payload?.workflowNodeId ?? run.targetNodeId;
    payload = { ...payload, workflowNodeId, videoProgress: update.videoProgress };
  }
  run.providerJob = mergeProviderJob(run.providerJob, {
    provider: update.provider,
    platformJobId: update.platformJobId,
    ...(status ? { status } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(payload ? { payload } : {}),
  });

  if (status) applyProviderRunStatus(run, status);
  if (progress !== undefined) run.progress = Math.max(run.progress, progress);
  if (update.error) run.error = sanitizeRunErrorMessage(new Error(update.error));
  run.updatedAt = new Date().toISOString();
  return run;
}

function applyProviderRunStatus(run: RunRecord, status: ProviderJob['status']) {
  if (['succeeded', 'failed', 'cancelled'].includes(run.status)) return;

  if (status === 'cancelled') {
    if (run.status !== 'cancel_requested') {
      if (canTransitionRunStatus(run.status, 'cancel_requested')) {
        run.status = 'cancel_requested';
      }
    }
    if (run.status === 'cancel_requested' && canTransitionRunStatus(run.status, 'cancelled')) {
      run.status = 'cancelled';
      run.progress = 100;
    }
    return;
  }

  if (status === 'succeeded' || status === 'failed') {
    advanceRunToProcessing(run);
    if (canTransitionRunStatus(run.status, status)) {
      run.status = status;
      run.progress = 100;
    }
    return;
  }

  if (status === 'running') {
    if (run.status === 'queued' && canTransitionRunStatus(run.status, 'preparing')) {
      run.status = 'preparing';
      run.progress = Math.max(run.progress, 10);
    }
    if (run.status === 'preparing' && canTransitionRunStatus(run.status, 'running')) {
      run.status = 'running';
      run.progress = Math.max(run.progress, 45);
    }
  } else if (status === 'submitted' && run.status === 'queued') {
    // A submitted external task means preparation has started, but the worker
    // may still be waiting to poll it. Keep the local status monotonic.
    if (canTransitionRunStatus(run.status, 'preparing')) {
      run.status = 'preparing';
      run.progress = Math.max(run.progress, 10);
    }
  }
}

function advanceRunToProcessing(run: RunRecord) {
  if (run.status === 'queued' && canTransitionRunStatus(run.status, 'preparing')) {
    run.status = 'preparing';
    run.progress = Math.max(run.progress, 10);
  }
  if (run.status === 'preparing' && canTransitionRunStatus(run.status, 'running')) {
    run.status = 'running';
    run.progress = Math.max(run.progress, 45);
  }
  if (run.status === 'running' && canTransitionRunStatus(run.status, 'processing')) {
    run.status = 'processing';
    run.progress = Math.max(run.progress, 80);
  }
}

function createQueuedRun(
  snapshot: RunSnapshot,
  attempt: number,
  retryOf?: string,
  provider: RunProviderName = 'mock',
  idempotencyKey?: string,
  userId?: string,
  previousProviderJob?: ProviderJob,
): RunRecord {
  const now = new Date().toISOString();
  const id = `run_${randomUUID()}`;
  return {
    id,
    projectId: snapshot.projectId,
    targetNodeId: snapshot.targetNodeId,
    status: 'queued',
    progress: 0,
    attempt,
    ...(userId ? { userId } : {}),
    provider,
    modelAlias: snapshot.modelAlias,
    snapshot: clone(snapshot),
    providerJob: createProviderJob(id, provider, now, previousProviderJob),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(retryOf ? { retryOf } : {}),
    createdAt: now,
    updatedAt: now,
  };
}

export class MemoryRunService implements RunService, RequestPromptStore {
  /** 内存任务无需外部队列，当前进程即为执行后端。 */
  async health(): Promise<void> {}
  private readonly runs = new Map<string, RunRecord>();
  private readonly requestPrompts = new Map<string, AssetRequestPromptRecord>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly stepDelayMs: number;
  private readonly providerName: RunProviderName;
  private readonly idempotency = new Map<string, { runId: string; fingerprint: string }>();
  private executor: RunExecutor;
  private resultArchiver?: RunResultArchiver;

  constructor(
    options: {
      stepDelayMs?: number;
      providerName?: RunProviderName;
      executor?: RunExecutor;
      resultArchiver?: RunResultArchiver;
    } = {},
  ) {
    this.stepDelayMs = options.stepDelayMs ?? 20;
    this.providerName = options.providerName ?? 'mock';
    this.executor =
      options.executor ??
      (this.providerName === 'mock'
        ? mockRunExecutor
        : () => {
            throw new Error('New API executor is not configured for the memory run service');
          });
    this.resultArchiver = options.resultArchiver;
  }

  /** Allows the API composition root to inject a provider after construction. */
  setExecutor(executor: RunExecutor) {
    this.executor = executor;
  }

  /** 返回实际运行供应商，供 API 预检与进程内资源读取保持同一模式。 */
  getProviderName(): RunProviderName {
    return this.providerName;
  }

  /** Allows the composition root to attach storage after constructing a service. */
  setResultArchiver(resultArchiver: RunResultArchiver | undefined) {
    this.resultArchiver = resultArchiver;
  }

  hasResultArchiver(): boolean {
    return this.resultArchiver !== undefined;
  }

  async create(snapshot: RunSnapshot, options: RunCreateOptions = {}): Promise<RunRecord> {
    const idempotencyKey = normalizeIdempotencyKey(options.idempotencyKey);
    if (idempotencyKey) {
      const existing = this.idempotency.get(idempotencyMapKey(snapshot.projectId, idempotencyKey));
      if (existing) {
        if (existing.fingerprint !== snapshotFingerprint(snapshot)) {
          throw new RunServiceError(
            'idempotency_conflict',
            'idempotency key was already used for a different run request',
          );
        }
        const existingRun = this.runs.get(existing.runId);
        if (existingRun) return clone(existingRun);
      }
    }
    const run = createQueuedRun(
      snapshot,
      1,
      undefined,
      this.providerName,
      idempotencyKey,
      options.userId,
      undefined,
    );
    this.runs.set(run.id, run);
    run.nodeTimings = { [run.targetNodeId]: { nodeId: run.targetNodeId, queuedAt: run.createdAt } };
    if (idempotencyKey) {
      this.idempotency.set(idempotencyMapKey(snapshot.projectId, idempotencyKey), {
        runId: run.id,
        fingerprint: snapshotFingerprint(snapshot),
      });
    }
    this.schedule(run.id);
    return clone(run);
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    const run = this.runs.get(runId);
    return run ? clone(run) : undefined;
  }

  async listByProject(projectId: string): Promise<RunRecord[]> {
    return [...this.runs.values()]
      .filter((run) => run.projectId === projectId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map(clone);
  }

  /** 返回内存运行的记录摘要；请求正文只由详情接口按需返回。 */
  async listRequestPromptRecords(runId: string) {
    return [...this.requestPrompts.values()]
      .filter((record) => record.runId === runId)
      .map((record) => requestPromptSummary(record.id, record));
  }

  /** 按运行与记录身份读取副本，调用方不能修改冻结文本。 */
  async getRequestPromptRecord(
    runId: string,
    recordId: string,
  ): Promise<RequestPromptRecord | undefined> {
    const record = this.requestPrompts.get(recordId);
    return record?.runId === runId ? requestPromptRecordSchema.parse(clone(record)) : undefined;
  }

  /** 按归档版本读取内存请求记录；画布节点删除不影响保留的资产说明。 */
  async listAssetRequestPromptRecords(
    assetId: string,
    assetVersion: number,
  ): Promise<AssetRequestPromptRecord[]> {
    return [...this.requestPrompts.values()]
      .filter((record) => record.assetId === assetId && record.assetVersion === assetVersion)
      .map(clone);
  }

  /** 手动摘要与冻结请求文本分开存储；版本或记录不匹配时拒绝修改。 */
  async updateAssetRequestPromptSummary(
    assetId: string,
    assetVersion: number,
    recordId: string,
    summary: string,
  ): Promise<RequestPromptRecord | undefined> {
    const record = this.requestPrompts.get(recordId);
    if (!record || record.assetId !== assetId || record.assetVersion !== assetVersion)
      return undefined;
    record.summary = requestPromptRecordSchema.shape.summary.unwrap().parse(summary);
    record.summarySource = 'manual';
    return requestPromptRecordSchema.parse(clone(record));
  }

  async applyProviderWebhook(update: ProviderWebhookUpdate): Promise<RunRecord | undefined> {
    const run = [...this.runs.values()]
      .filter(
        (candidate) =>
          candidate.providerJob?.provider === update.provider &&
          candidate.providerJob.platformJobId === update.platformJobId,
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    if (!run) return undefined;
    applyProviderWebhookToRecord(run, update);
    return clone(run);
  }

  async retry(runId: string): Promise<RunRecord> {
    const previous = this.require(runId);
    if (previous.snapshot.promptOptimization) {
      throw new RunServiceError('invalid_state', '请在提示词优化窗口中明确发起新的优化');
    }
    if (previous.snapshot.reversePrompt) {
      throw new RunServiceError('invalid_state', '请在反推提示词窗口中明确发起新的分析');
    }
    if (previous.status !== 'failed' && previous.status !== 'cancelled') {
      throw new RunServiceError('invalid_state', 'only failed or cancelled runs can be retried');
    }
    const idempotencyKey = retryIdempotencyKey(previous.id, previous.attempt + 1);
    const mapKey = idempotencyMapKey(previous.projectId, idempotencyKey);
    const existing = this.idempotency.get(mapKey);
    if (existing) {
      const existingRun = this.runs.get(existing.runId);
      if (existingRun) return clone(existingRun);
    }
    const run = createQueuedRun(
      previous.snapshot,
      previous.attempt + 1,
      previous.id,
      previous.provider === 'newapi' ? 'newapi' : 'mock',
      idempotencyKey,
      previous.userId,
      previous.providerJob,
    );
    this.runs.set(run.id, run);
    run.nodeTimings = { [run.targetNodeId]: { nodeId: run.targetNodeId, queuedAt: run.createdAt } };
    this.idempotency.set(mapKey, {
      runId: run.id,
      fingerprint: snapshotFingerprint(previous.snapshot),
    });
    this.schedule(run.id);
    return clone(run);
  }

  async cancel(runId: string): Promise<RunRecord> {
    const run = this.require(runId);
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) {
      throw new RunServiceError('invalid_state', 'completed runs cannot be cancelled');
    }
    this.transition(run, 'cancel_requested', run.progress);
    this.schedule(run.id, true);
    return clone(run);
  }

  async forceFail(runId: string): Promise<RunRecord> {
    const run = this.require(runId);
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) {
      throw new RunServiceError('invalid_state', '已结束的任务无法强行中断');
    }
    if (!canForceFailActiveRun(run)) {
      throw new RunServiceError('invalid_state', FORCE_FAIL_IN_FLIGHT_ERROR);
    }
    const existingTimer = this.timers.get(runId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.timers.delete(runId);
    }
    run.error = FORCE_INTERRUPTED_MESSAGE;
    this.transition(run, 'failed', run.progress);
    return clone(run);
  }

  async close(): Promise<void> {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private require(runId: string): RunRecord {
    const run = this.runs.get(runId);
    if (!run) throw new RunServiceError('not_found', 'run not found');
    return run;
  }

  private schedule(runId: string, immediate = false) {
    const existing = this.timers.get(runId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(
      () => {
        this.timers.delete(runId);
        void this.execute(runId);
      },
      immediate ? 0 : this.stepDelayMs,
    );
    this.timers.set(runId, timer);
  }

  private async execute(runId: string) {
    const run = this.runs.get(runId);
    if (
      !run ||
      run.status === 'succeeded' ||
      run.status === 'failed' ||
      run.status === 'cancelled'
    ) {
      return;
    }
    if (isCancellationRequested(run)) {
      this.transition(run, 'cancelled', run.progress);
      return;
    }

    try {
      const stages: Array<[RunStatus, number]> = [
        ['preparing', 10],
        ['running', 45],
        ['processing', 80],
      ];
      for (const [status, progress] of stages) {
        if (isCancellationRequested(run)) {
          this.transition(run, 'cancelled', run.progress);
          return;
        }
        this.transition(run, status, progress);
        await new Promise((resolve) => setTimeout(resolve, this.stepDelayMs));
      }
      if (isCancellationRequested(run)) {
        this.transition(run, 'cancelled', run.progress);
        return;
      }

      const execution = normalizeRunExecution(
        await executeRunExecutor(this.executor, {
          snapshot: clone(run.snapshot),
          ...(run.userId ? { userId: run.userId } : {}),
          isCancelled: () => run.status === 'cancel_requested' || run.status === 'cancelled',
          runId: run.id,
          attempt: run.attempt,
          onRequestPrompt: async (input) => {
            const record = requestPromptRecordSchema.parse(input);
            if (
              record.runId !== run.id ||
              record.nodeId !== run.targetNodeId ||
              record.attempt !== run.attempt
            ) {
              throw new Error('request prompt identity does not match the active run');
            }
            const id = createHash('sha256').update(requestPromptRecordKey(record)).digest('hex');
            if (!this.requestPrompts.has(id)) this.requestPrompts.set(id, { ...clone(record), id });
            const timing = run.nodeTimings?.[run.targetNodeId];
            if (timing && !timing.requestStartedAt)
              timing.requestStartedAt = new Date().toISOString();
          },
          providerJob: run.providerJob ? clone(run.providerJob) : undefined,
          reportProgress: (progress) => this.reportProgress(run, progress),
          onProviderJob: (update) => {
            if (!run.providerJob) return;
            run.providerJob = mergeProviderJob(run.providerJob, update);
            run.updatedAt = new Date().toISOString();
          },
        }),
      );
      for (const record of this.requestPrompts.values()) {
        if (record.runId === run.id && record.sendStatus === 'pending') record.sendStatus = 'sent';
      }
      const timing = run.nodeTimings?.[run.targetNodeId];
      if (timing) timing.requestFinishedAt ??= new Date().toISOString();
      if (isCancellationRequested(run)) {
        this.transition(run, 'cancelled', run.progress);
        return;
      }
      if (execution.providerJob && run.providerJob) {
        run.providerJob = mergeProviderJob(run.providerJob, execution.providerJob);
      }

      let result = runResultSchema.parse(execution.result);
      const output = normalizeRunOutput(execution.output, result.mediaType);
      const independent = Boolean(run.snapshot.reversePrompt || run.snapshot.promptOptimization);
      if (run.snapshot.promptOptimization) {
        if (!output || result.mediaType !== 'text' || result.targetNodeId !== run.targetNodeId) {
          throw new Error('提示词优化任务没有返回有效文字内容');
        }
        const { asset: _asset, finalFrame: _finalFrame, ...optimizationResult } = result;
        result = runResultSchema.parse({
          ...optimizationResult,
          ...(run.provider === 'mock' ? { simulated: true } : {}),
          promptOptimization: parsePromptOptimizationOutput(
            output.content.toString('utf8'),
            run.snapshot.promptOptimization.input,
          ),
        });
      }
      if (run.snapshot.reversePrompt) {
        if (!output || result.mediaType !== 'text') {
          throw new Error('反推任务没有返回文字内容');
        }
        const { asset: _asset, ...analysisResult } = result;
        result = runResultSchema.parse({
          ...analysisResult,
          reversePrompt: parseReversePromptOutput(
            output.content.toString('utf8'),
            run.snapshot.reversePrompt?.purpose,
          ),
        });
      }
      const archivedAsset = independent
        ? undefined
        : await this.resultArchiver?.({
            run: clone(run),
            result,
            ...(output ? { output } : {}),
          });
      if (archivedAsset) {
        result = runResultSchema.parse({
          ...result,
          asset: runResultAssetSchema.parse(archivedAsset),
        });
      } else if (!independent && !result.asset && output) {
        // Keep direct MemoryRunService consumers useful even when no storage
        // adapter is supplied (the app composition root provides one).
        result = runResultSchema.parse({ ...result, asset: inlineResultAsset(output) });
      } else if (!independent && !result.asset) {
        const remoteUrl = safeOutputUrl(execution.output);
        if (remoteUrl) {
          const mediaType = execution.output?.mediaType ?? result.mediaType;
          const mimeType =
            typeof execution.output?.mimeType === 'string'
              ? execution.output.mimeType
              : defaultMimeType(mediaType, execution.output?.format);
          result = runResultSchema.parse({
            ...result,
            asset: remoteResultAsset(remoteUrl, mimeType),
          });
        }
      }
      // Expose the terminal provider job alongside the run-level field so
      // consumers that only persist/read the result envelope retain it.
      if (run.providerJob && !result.providerJob) {
        result = runResultSchema.parse({ ...result, providerJob: run.providerJob });
      }
      if (result.asset?.version) {
        for (const record of this.requestPrompts.values()) {
          if (record.runId !== run.id || record.assetId) continue;
          record.assetId = result.asset.assetId;
          record.assetVersion = result.asset.version;
        }
      }
      this.transition(run, 'succeeded', 100, result);
    } catch (error) {
      if (['cancel_requested', 'cancelled'].includes(run.status)) {
        if (!['cancelled'].includes(run.status)) this.transition(run, 'cancelled', run.progress);
        return;
      }
      this.fail(run, error);
    }
  }

  private reportProgress(run: RunRecord, progress: number) {
    if (!Number.isFinite(progress)) return;
    this.updateProgress(run, Math.max(0, Math.min(100, Math.round(progress))));
  }

  private updateProgress(run: RunRecord, progress: number) {
    run.progress = progress;
    run.updatedAt = new Date().toISOString();
    if (run.providerJob) {
      run.providerJob = { ...run.providerJob, progress, updatedAt: run.updatedAt };
    }
  }

  private fail(run: RunRecord, error: unknown) {
    const sendStatus = requestPromptFailureStatus(error);
    for (const record of this.requestPrompts.values()) {
      if (record.runId === run.id && record.sendStatus === 'pending')
        record.sendStatus = sendStatus;
    }
    const message = sanitizeRunErrorMessage(error);
    attachProviderErrorToRun(run, error);
    if (canTransitionRunStatus(run.status, 'failed')) {
      this.transition(run, 'failed', run.progress);
    }
    run.error = message.slice(0, 2000);
  }

  private transition(
    run: RunRecord,
    status: RunStatus,
    progress: number,
    result?: RunRecord['result'],
  ) {
    if (!canTransitionRunStatus(run.status, status)) {
      throw new RunServiceError(
        'invalid_state',
        `cannot transition run from ${run.status} to ${status}`,
      );
    }
    run.status = status;
    run.progress = progress;
    run.updatedAt = new Date().toISOString();
    const timing = run.nodeTimings?.[run.targetNodeId];
    if (timing) {
      if (status === 'preparing') timing.startedAt ??= run.updatedAt;
      if (status === 'succeeded' || status === 'failed' || status === 'cancelled') {
        timing.finishedAt ??= run.updatedAt;
        timing.outcome ??= status;
      }
    }
    if (status === 'cancelled') {
      for (const record of this.requestPrompts.values()) {
        if (record.runId === run.id && record.sendStatus === 'pending')
          record.sendStatus = 'unknown';
      }
    }
    if (run.providerJob) {
      run.providerJob = {
        ...run.providerJob,
        status:
          status === 'succeeded'
            ? 'succeeded'
            : status === 'failed'
              ? 'failed'
              : status === 'cancelled'
                ? 'cancelled'
                : status === 'queued'
                  ? 'queued'
                  : 'running',
        progress,
        updatedAt: run.updatedAt,
      };
    }
    if (result) run.result = result;
  }
}

/**
 * Small deterministic executor used by the in-memory API. It intentionally
 * does not call a model service; the generated bytes make local runs useful
 * for previewing the complete run -> asset -> content URL flow.
 */
async function mockRunExecutor({
  snapshot,
  reportProgress,
  runId,
  attempt,
  onRequestPrompt,
}: RunExecutorRequest): Promise<RunExecution> {
  const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
  if (!target) throw new Error('run target node is missing from snapshot');
  await reportProgress?.(92);

  const mediaType = target.data.mediaType;
  const label = target.data.label.trim() || 'Untitled output';
  const prompt = target.data.promptDocument
    ? renderPromptDocument(target.data.promptDocument).trim()
    : (target.data.prompt?.trim() ?? '');
  if (onRequestPrompt && runId) {
    await onRequestPrompt({
      schemaVersion: 1,
      runId,
      nodeId: snapshot.targetNodeId,
      attempt: attempt ?? 1,
      provider: 'mock',
      modelAlias: snapshot.modelAlias,
      mediaType,
      requestIdentity: 'mock/execute#1',
      format: 'plain',
      parts: [{ order: 0, text: prompt }],
      resources: [],
      sendStatus: 'pending',
      createdAt: new Date().toISOString(),
    });
  }
  let output: RunExecutionOutput;
  if (snapshot.promptOptimization) {
    output = {
      mediaType: 'text',
      kind: 'text',
      text: createMockPromptOptimizationOutput(snapshot.promptOptimization.input),
      mimeType: 'text/plain',
    };
  } else if (mediaType === 'text') {
    const text = prompt ? `Mock output for ${label}\n${prompt}` : `Mock output for ${label}`;
    output = { mediaType, kind: 'text', text, mimeType: 'text/plain', format: 'txt' };
  } else if (mediaType === 'image') {
    const escaped = escapeXml(label);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#172033"/><text x="32" y="190" fill="#f8fafc" font-family="sans-serif" font-size="32">${escaped}</text></svg>`;
    output = {
      mediaType,
      kind: 'base64',
      base64: Buffer.from(svg, 'utf8').toString('base64'),
      mimeType: 'image/svg+xml',
      format: 'svg',
    };
  } else if (mediaType === 'audio') {
    output = {
      mediaType,
      kind: 'base64',
      base64: createMockWav().toString('base64'),
      mimeType: 'audio/wav',
      format: 'wav',
    };
  } else {
    // Keep local video runs playable. A real video provider replaces this
    // fixture when NewApiVideoProvider is configured.
    output = {
      mediaType,
      kind: 'base64',
      base64: MOCK_VIDEO_MP4.toString('base64'),
      mimeType: 'video/mp4',
      format: 'mp4',
    };
  }

  await reportProgress?.(100);
  return {
    result: {
      provider: 'mock',
      summary: `Mock Provider 已完成 ${target.id}`,
      targetNodeId: target.id,
      mediaType,
      inputCount: snapshot.inputs.length,
      ...(snapshot.promptMentions && snapshot.promptMentions.length > 0
        ? {
            simulated: true,
            promptMentions: snapshot.promptMentions.map((mention) => clone(mention)),
          }
        : {}),
    },
    output,
  };
}

function executeRunExecutor(executor: RunExecutor, request: RunExecutorRequest) {
  if (typeof executor === 'function') return executor(request);
  if (executor && typeof executor.execute === 'function') return executor.execute(request);
  throw new Error('run executor is not configured');
}

function normalizeRunExecution(value: RunResult | RunExecution): RunExecution {
  const candidate = value as unknown;
  if (isRecord(candidate) && 'result' in candidate) {
    const parsedResult = runResultSchema.safeParse(candidate.result);
    if (!parsedResult.success) {
      throw new Error(`executor returned an invalid result: ${parsedResult.error.message}`);
    }
    const output = normalizeExecutionOutputEnvelope(candidate.output);
    const result = sanitizeRunResult(parsedResult.data);
    const providerJob =
      normalizeProviderJob(candidate.providerJob) ?? normalizeProviderJob(result.providerJob);
    return {
      result,
      ...(output ? { output } : {}),
      ...(providerJob ? { providerJob } : {}),
    };
  }

  const parsedResult = runResultSchema.safeParse(candidate);
  if (!parsedResult.success) {
    throw new Error(`executor returned an invalid result: ${parsedResult.error.message}`);
  }
  const result = sanitizeRunResult(parsedResult.data);
  return {
    result,
    ...(result.providerJob ? { providerJob: result.providerJob } : {}),
  };
}

function sanitizeRunResult(result: RunResult): RunResult {
  if (!result.providerJob) return result;
  const providerJob = normalizeProviderJob(result.providerJob);
  return runResultSchema.parse({
    ...result,
    ...(providerJob ? { providerJob } : { providerJob: undefined }),
  });
}

function normalizeExecutionOutputEnvelope(value: unknown): RunExecutionOutput | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return { text: value, kind: 'text', mediaType: 'text' };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { content: Buffer.from(value as Uint8Array) };
  }
  if (!isRecord(value)) return undefined;
  return value as RunExecutionOutput;
}

function normalizeProviderJob(value: unknown): RunExecution['providerJob'] | undefined {
  if (!isRecord(value) || typeof value.provider !== 'string' || !value.provider.trim()) {
    return undefined;
  }
  const candidate = {
    provider: value.provider,
    ...(typeof value.id === 'string' ? { id: value.id } : {}),
    ...(typeof value.platformJobId === 'string' ? { platformJobId: value.platformJobId } : {}),
    ...(typeof value.status === 'string' ? { status: value.status } : {}),
    ...(typeof value.progress === 'number' ? { progress: value.progress } : {}),
    ...(isRecord(value.payload)
      ? (() => {
          const payload = sanitizeProviderPayload(value.payload);
          return payload ? { payload } : {};
        })()
      : {}),
    ...(typeof value.createdAt === 'string' ? { createdAt: value.createdAt } : {}),
    ...(typeof value.updatedAt === 'string' ? { updatedAt: value.updatedAt } : {}),
  };
  const complete = providerJobSchema.safeParse(candidate);
  return complete.success
    ? complete.data
    : ({
        provider: value.provider,
        ...(typeof value.id === 'string' ? { id: value.id } : {}),
        ...(typeof value.platformJobId === 'string' ? { platformJobId: value.platformJobId } : {}),
        ...(typeof value.status === 'string'
          ? { status: value.status as ProviderJob['status'] }
          : {}),
        ...(typeof value.progress === 'number' ? { progress: value.progress } : {}),
      } satisfies RunExecution['providerJob']);
}

function normalizeCompleteProviderJob(value: unknown): ProviderJob | undefined {
  const normalized = normalizeProviderJob(value);
  if (!normalized) return undefined;
  const parsed = providerJobSchema.safeParse(normalized);
  return parsed.success ? parsed.data : undefined;
}

function normalizeRunOutput(
  value: RunExecutionOutput | undefined,
  expectedMediaType: MediaType,
): RunOutput | undefined {
  if (value === undefined || value === null) return undefined;
  const record = typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  const declaredMediaType = record?.mediaType;
  const mediaType = isMediaType(declaredMediaType) ? declaredMediaType : expectedMediaType;
  if (declaredMediaType !== undefined && !isMediaType(declaredMediaType)) {
    throw new Error('executor returned an invalid output media type');
  }
  if (mediaType !== expectedMediaType) {
    throw new Error(
      `executor output media type ${mediaType} does not match target ${expectedMediaType}`,
    );
  }

  const rawMimeType = typeof record?.mimeType === 'string' ? record.mimeType.trim() : '';
  const mimeType = rawMimeType || defaultMimeType(mediaType, record?.format);
  if (!mimeMatchesMediaType(mimeType, mediaType)) {
    throw new Error(`executor output MIME type ${mimeType} does not match target ${mediaType}`);
  }
  const format = typeof record?.format === 'string' ? record.format : undefined;
  const content = record?.content;
  if (Buffer.isBuffer(content) || content instanceof Uint8Array) {
    const bytes = Buffer.from(content as Uint8Array);
    if (bytes.byteLength === 0) throw new Error('executor returned empty output');
    return { content: bytes, mimeType, ...(format ? { format } : {}) };
  }

  const text = typeof record?.text === 'string' ? record.text : undefined;
  if (text !== undefined || record?.kind === 'text') {
    if (mediaType !== 'text') throw new Error('text output is only valid for text nodes');
    const textValue = text ?? '';
    if (!textValue.trim()) throw new Error('executor returned empty text output');
    return {
      content: Buffer.from(textValue, 'utf8'),
      mimeType,
      ...(format ? { format } : {}),
    };
  }

  const base64 = typeof record?.base64 === 'string' ? record.base64 : undefined;
  if (base64 !== undefined || record?.kind === 'base64') {
    if (base64 === undefined) throw new Error('executor base64 output is missing data');
    const bytes = decodeBase64(base64);
    if (bytes.byteLength === 0) throw new Error('executor returned empty output');
    return { content: bytes, mimeType, ...(format ? { format } : {}) };
  }

  const url = typeof record?.url === 'string' ? record.url.trim() : undefined;
  if (url) {
    const data = parseDataUrl(url);
    if (data) {
      if (!mimeMatchesMediaType(data.mimeType, mediaType)) {
        throw new Error(
          `executor data URL MIME type ${data.mimeType} does not match target ${mediaType}`,
        );
      }
      return {
        content: data.content,
        mimeType: data.mimeType || mimeType,
        ...(format ? { format } : {}),
      };
    }
    // Remote URLs are intentionally not fetched by the API process. The
    // worker/provider archiver owns that operation and can apply its policy.
    if (!isHttpUrl(url)) throw new Error('executor output URL must use http(s) or data scheme');
  }
  return undefined;
}

function inlineResultAsset(output: RunOutput): RunResultAsset {
  const sha256 = createHash('sha256').update(output.content).digest('hex');
  return {
    assetId: `inline_${sha256.slice(0, 24)}`,
    version: 1,
    contentUrl: `data:${output.mimeType};base64,${output.content.toString('base64')}`,
    mimeType: output.mimeType,
    sizeBytes: output.content.byteLength,
    sha256,
  };
}

function remoteResultAsset(url: string, mimeType: string): RunResultAsset {
  return {
    assetId: `remote_${createHash('sha256').update(url).digest('hex').slice(0, 24)}`,
    contentUrl: url,
    mimeType,
  };
}

function safeOutputUrl(output: RunExecutionOutput | undefined): string | undefined {
  const url = typeof output?.url === 'string' ? output.url.trim() : '';
  if (!url || parseDataUrl(url) || !isHttpUrl(url)) return undefined;
  return url;
}

function parseDataUrl(value: string): { mimeType: string; content: Buffer } | undefined {
  const match = /^data:([^;,\s]+)?((?:;[^,]*)?),([\s\S]*)$/i.exec(value);
  if (!match) return undefined;
  const mimeType = match[1]?.trim() || 'application/octet-stream';
  const metadata = match[2] ?? '';
  const payload = match[3] ?? '';
  if (/;base64(?:;|$)/i.test(metadata)) return { mimeType, content: decodeBase64(payload) };
  try {
    return { mimeType, content: Buffer.from(decodeURIComponent(payload), 'utf8') };
  } catch {
    throw new Error('executor returned an invalid data URL');
  }
}

function decodeBase64(value: string): Buffer {
  const normalized = value.trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!normalized || normalized.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new Error('executor returned invalid base64 output');
  }
  return Buffer.from(normalized, 'base64');
}

function defaultMimeType(mediaType: MediaType, format?: unknown): string {
  if (typeof format === 'string') {
    const normalized = format.toLowerCase().replace(/^\./, '');
    if (mediaType === 'image' && normalized === 'svg') return 'image/svg+xml';
    if (mediaType === 'audio' && normalized === 'wav') return 'audio/wav';
    if (mediaType === 'video' && normalized === 'webm') return 'video/webm';
  }
  return mediaType === 'text'
    ? 'text/plain'
    : mediaType === 'image'
      ? 'image/png'
      : mediaType === 'audio'
        ? 'audio/wav'
        : 'video/mp4';
}

function mimeMatchesMediaType(mimeType: string, mediaType: MediaType): boolean {
  const normalized = mimeType.toLowerCase().split(';', 1)[0]?.trim();
  if (normalized === 'application/octet-stream') return true;
  return normalized?.startsWith(`${mediaType}/`) ?? false;
}

function createMockWav(): Buffer {
  const sampleRate = 8_000;
  const sampleCount = sampleRate / 8;
  const dataSize = sampleCount * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVEfmt ', 8, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

function escapeXml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case "'":
        return '&apos;';
      default:
        return '&quot;';
    }
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isMediaType(value: unknown): value is MediaType {
  return value === 'text' || value === 'image' || value === 'audio' || value === 'video';
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

type RunProgress = {
  status: RunStatus;
  progress: number;
  updatedAt: string;
};

export class BullMqRunService implements RunService {
  /** 查询实际 Redis 队列计数，避免无项目时误报队列健康。 */
  async health(): Promise<void> {
    await this.queue.getJobCounts('active', 'waiting');
  }
  private readonly queue: Queue<RunJobData>;
  private readonly pendingQueueReads = new Map<boolean, Promise<Map<string, Job<RunJobData>[]>>>();
  private readonly providerName: RunProviderName;
  private readonly queueRetryPolicy: RunQueueRetryPolicy;
  private readonly execution?: PrismaExecutionService;
  private readonly persistence?: Pick<PrismaRunPersistence, 'ensureRun'> &
    Partial<
      Pick<
        PrismaRunPersistence,
        | 'getRun'
        | 'getRunsByProjectIds'
        | 'listRunsByProject'
        | 'listLatestRunCandidatesByProject'
        | 'listRunChangesByProject'
        | 'getRunByProviderJob'
        | 'updateRun'
        | 'upsertProviderJob'
      >
    >;

  constructor(options: {
    connection: ConnectionOptions;
    queueName?: string;
    providerName?: RunProviderName;
    execution?: PrismaExecutionService;
    /** 测试可注入的环境变量表；默认读取 process.env。 */
    environment?: NodeJS.ProcessEnv;
    persistence?: Pick<PrismaRunPersistence, 'ensureRun'> &
      Partial<
        Pick<
          PrismaRunPersistence,
          | 'getRun'
          | 'getRunsByProjectIds'
          | 'listRunsByProject'
          | 'listLatestRunCandidatesByProject'
          | 'listRunChangesByProject'
          | 'getRunByProviderJob'
          | 'updateRun'
          | 'upsertProviderJob'
        >
      >;
  }) {
    this.queue = new Queue<RunJobData>(options.queueName ?? RUN_QUEUE_NAME, {
      connection: options.connection,
    });
    this.providerName = options.providerName ?? 'mock';
    this.persistence = options.persistence;
    this.execution = options.execution;
    this.queueRetryPolicy = resolveRunQueueRetryPolicy(options.environment ?? process.env);
  }

  async create(snapshot: RunSnapshot, options: RunCreateOptions = {}): Promise<RunRecord> {
    return this.enqueue(
      snapshot,
      1,
      undefined,
      this.providerName,
      normalizeIdempotencyKey(options.idempotencyKey),
      options.userId,
    );
  }

  async get(runId: string): Promise<RunRecord | undefined> {
    runId = await this.resolveRunId(runId);
    const job = await this.queue.getJob(runId);
    if (!job) return this.persistence?.getRun?.(runId);
    const record = await this.toRunRecord(job);
    // 节点时间只写入 runs.nodeTimings：队列负载里没有该字段，因此读取队列记录时
    // 必须从持久化行补齐，否则界面在运行期间永远看不到节点耗时。
    const durable = record.nodeTimings ? undefined : await this.persistence?.getRun?.(runId);
    return this.withDurableRunFields(record, durable);
  }

  async getProjectRunChanges(
    projectId: string,
    ids: readonly string[],
  ): Promise<(RunRecord | undefined)[]> {
    if (ids.length === 0) return [];
    const persistence = this.persistence;
    const authorizations = this.execution?.prisma?.executionAuthorization;
    if (!persistence?.getRunsByProjectIds || (this.execution && !authorizations?.findMany)) {
      return Promise.all(
        ids.map(async (id) => {
          const run = await this.get(id);
          return run?.projectId === projectId ? run : undefined;
        }),
      );
    }

    const authorizationIds = [...new Set(ids.filter(isPrismaUuid).map((id) => id.toLowerCase()))];
    const mappings =
      authorizations && authorizationIds.length
        ? await authorizations.findMany({
            where: { projectId, databaseRunId: { in: authorizationIds } },
            select: { databaseRunId: true, runId: true },
          })
        : [];
    const externalIds = new Map(mappings.map(({ databaseRunId, runId }) => [databaseRunId, runId]));
    const runIds = ids.map((id) => externalIds.get(id.toLowerCase()) ?? id);
    const jobs = await Promise.all(
      runIds.map(async (id) => {
        const job = await this.queue.getJob(id);
        if (!job) return undefined;
        const data = runJobDataSchema.parse(job.data);
        if (data.snapshot.projectId !== projectId) return undefined;
        return { job, data, state: await job.getState() };
      }),
    );

    const persistedIds = ids.map((id) => databaseRunId(id).toLowerCase());
    const durableById = new Map(
      (await persistence.getRunsByProjectIds(projectId, persistedIds)).map((run) => [
        run.id.toLowerCase(),
        run,
      ]),
    );
    return Promise.all(
      jobs.map(async (entry, index) => {
        const row = durableById.get(persistedIds[index]!);
        const durable = row?.projectId === projectId ? row : undefined;
        // Job 可能在读取快照后过期，此时用本批已读取的持久化行恢复。
        if (!entry || (entry.state === 'unknown' && durable)) {
          return durable && { ...durable, id: runIds[index]! };
        }
        const record = await this.toRunRecord(entry.job, entry.data, {
          state: entry.state,
          durable,
        });
        return this.withDurableRunFields(record, durable);
      }),
    );
  }

  private async listProjectQueueJobs(projectId: string, includeTerminal = false) {
    // 同一轮列表和 SSE 回放共用一次 Redis 扫描。查询发出前移除入口，避免新请求读到旧状态。
    let pending = this.pendingQueueReads.get(includeTerminal);
    if (!pending) {
      pending = nextTurn().then(async () => {
        this.pendingQueueReads.delete(includeTerminal);
        const jobs = await this.queue.getJobs(
          [...(includeTerminal ? ALL_QUEUE_JOB_TYPES : ACTIVE_QUEUE_JOB_TYPES)],
          0,
          -1,
        );
        const byProject = new Map<string, Job<RunJobData>[]>();
        for (const job of jobs) {
          const id = job.data?.snapshot?.projectId;
          if (typeof id !== 'string') continue;
          const group = byProject.get(id);
          if (group) group.push(job);
          else byProject.set(id, [job]);
        }
        return byProject;
      });
      this.pendingQueueReads.set(includeTerminal, pending);
    }
    const jobs = (await pending).get(projectId) ?? [];
    return jobs.flatMap((job) => {
      const parsed = runJobDataSchema.safeParse(job.data);
      return parsed.success && parsed.data.snapshot.projectId === projectId
        ? [{ job, data: parsed.data }]
        : [];
    });
  }

  async listByProject(projectId: string): Promise<RunRecord[]> {
    const includeTerminal = typeof this.persistence?.listRunsByProject !== 'function';
    const jobs = await this.listProjectQueueJobs(projectId, includeTerminal);
    const queueRuns = await Promise.all(jobs.map(({ job, data }) => this.toRunRecord(job, data)));
    const durableRuns = (await this.persistence?.listRunsByProject?.(projectId)) ?? [];
    const durableByDatabaseId = new Map(durableRuns.map((run) => [databaseRunId(run.id), run]));
    // 项目列表与 SSE 都走这里：队列记录是运行中的生命周期真相，但补上持久化行
    // 独有的字段后才能看到节点耗时；补写过的运行不再单独返回持久化行。
    const mergedQueueRuns = queueRuns.map((run) => {
      const durableId = databaseRunId(run.id);
      const durable = durableByDatabaseId.get(durableId);
      if (!durable) return run;
      durableByDatabaseId.delete(durableId);
      return this.withDurableRunFields(run, durable);
    });
    const remainingDurable = await Promise.all(
      [...durableByDatabaseId.values()].map(async (run) => ({
        ...run,
        id: await this.resolveRunId(run.id),
      })),
    );
    return [...remainingDurable, ...mergedQueueRuns].sort((left, right) =>
      left.createdAt === right.createdAt
        ? left.id.localeCompare(right.id)
        : left.createdAt.localeCompare(right.createdAt),
    );
  }

  async listLatestByProject(projectId: string): Promise<RunRecord[]> {
    const persistence = this.persistence;
    if (!persistence?.listLatestRunCandidatesByProject || !persistence.getRun) {
      return selectLatestVisibleProjectRuns(await this.listByProject(projectId), projectId);
    }
    const jobs = await this.listProjectQueueJobs(projectId, false);
    const durable = await persistence.listLatestRunCandidatesByProject(
      projectId,
      jobs.map(({ data }) => databaseRunId(data.runId)),
    );
    if (!durable) {
      return selectLatestVisibleProjectRuns(await this.listByProject(projectId), projectId);
    }

    const queueCandidates = jobs.map(({ job, data }) => ({
      id: data.runId,
      projectId,
      targetNodeId: data.snapshot.targetNodeId,
      createdAt: new Date(job.timestamp).toISOString(),
      attempt: data.attempt,
      snapshot: data.snapshot,
      job,
      data,
    }));
    const durableCandidates = await Promise.all(
      durable.map(async (run) => ({ ...run, id: await this.resolveRunId(run.id) })),
    );
    const latest = selectLatestVisibleProjectRuns(
      [...durableCandidates, ...queueCandidates],
      projectId,
    );
    return Promise.all(
      latest.map(async (candidate) => {
        if (!('job' in candidate)) return candidate;
        const run = await this.toRunRecord(candidate.job, candidate.data);
        return this.withDurableRunFields(run, await persistence.getRun?.(run.id, projectId));
      }),
    );
  }

  async listProjectRunChanges(
    projectId: string,
    since: Date,
    after?: ProjectRunChangeCursor,
  ): Promise<Array<{ id: string; updatedAt: string }>> {
    const persisted = after
      ? await this.persistence?.listRunChangesByProject?.(
          projectId,
          since,
          PROJECT_RUN_CHANGE_PAGE_SIZE,
          after,
        )
      : await this.persistence?.listRunChangesByProject?.(projectId, since);
    if (persisted) {
      return persisted.map((change) => ({
        id: change.id,
        updatedAt: change.updatedAt.toISOString(),
      }));
    }
    // 未接持久化增量查询的后端仍保持正确：全量读取后按游标过滤。
    const runs = await this.listByProject(projectId);
    return runs
      .map((run) => ({ id: run.id, updatedAt: run.updatedAt }))
      .filter((change) => {
        const timestamp = Date.parse(change.updatedAt);
        return (
          timestamp >= since.getTime() &&
          (!after ||
            timestamp > after.updatedAt.getTime() ||
            (timestamp === after.updatedAt.getTime() && change.id > after.id))
        );
      })
      .sort((left, right) => {
        const byTime = Date.parse(left.updatedAt) - Date.parse(right.updatedAt);
        return byTime || (left.id < right.id ? -1 : 1);
      })
      .slice(0, PROJECT_RUN_CHANGE_PAGE_SIZE);
  }

  /**
   * 用持久化行补齐队列记录缺少的只读字段。
   *
   * 队列负载不携带只写入数据库的字段：按节点的 `nodeTimings` 只存在于
   * `runs.nodeTimings`，可选的 `userId` 也可能不在队列数据里。合并只填空缺，
   * 绝不用持久化值覆盖队列值，因此运行中的状态、进度与结果不会被旧行改写。
   * 以后新增同类字段时必须在这里显式补写。
   */
  private withDurableRunFields(record: RunRecord, durable: RunRecord | undefined): RunRecord {
    if (!durable) return record;
    return {
      ...record,
      ...(record.userId === undefined && durable.userId ? { userId: durable.userId } : {}),
      ...(record.nodeTimings === undefined && durable.nodeTimings
        ? { nodeTimings: durable.nodeTimings }
        : {}),
    };
  }

  async applyProviderWebhook(update: ProviderWebhookUpdate): Promise<RunRecord | undefined> {
    const includeTerminal = typeof this.persistence?.getRunByProviderJob !== 'function';
    const jobs = await this.queue.getJobs(
      [...(includeTerminal ? ALL_QUEUE_JOB_TYPES : ACTIVE_QUEUE_JOB_TYPES)],
      0,
      -1,
    );
    for (const job of jobs) {
      const data = runJobDataSchema.safeParse(job.data);
      if (!data.success) continue;
      const providerJob = data.data.providerJob;
      if (
        !providerJob ||
        providerJob.provider !== update.provider ||
        providerJob.platformJobId !== update.platformJobId
      ) {
        continue;
      }

      const current = await this.toRunRecord(job);
      const updated = applyProviderWebhookToRecord(current, update);
      if (!updated || !updated.providerJob) return undefined;

      await job.updateData({ ...data.data, providerJob: updated.providerJob });
      const state = await job.getState();
      if (state !== 'completed' && state !== 'failed') {
        await job.updateProgress({
          status: updated.status,
          progress: updated.progress,
          updatedAt: updated.updatedAt,
        } satisfies RunProgress);
      }
      return updated;
    }
    // BullMQ may remove a completed/failed job before a delayed provider
    // webhook arrives. The provider job row is durable and remains the source
    // of truth for matching the callback in that case.
    const durable = await this.persistence?.getRunByProviderJob?.(
      update.provider,
      update.platformJobId,
    );
    if (durable) {
      const updated = applyProviderWebhookToRecord(durable, update);
      if (!updated?.providerJob) return undefined;
      await this.persistence?.upsertProviderJob?.({
        runId: updated.id,
        providerJob: updated.providerJob,
      });
      await this.persistence?.updateRun?.({
        runId: updated.id,
        status: updated.status,
        ...(updated.error ? { error: updated.error } : {}),
      });
      return updated;
    }
    return undefined;
  }

  async retry(runId: string, options: RunCreateOptions = {}): Promise<RunRecord> {
    const previous = await this.get(runId);
    if (!previous) throw new RunServiceError('not_found', 'run not found');
    if (previous.snapshot.promptOptimization) {
      throw new RunServiceError('invalid_state', '请在提示词优化窗口中明确发起新的优化');
    }
    if (previous.snapshot.reversePrompt) {
      throw new RunServiceError('invalid_state', '请在反推提示词窗口中明确发起新的分析');
    }
    if (previous.status !== 'failed' && previous.status !== 'cancelled') {
      throw new RunServiceError('invalid_state', 'only failed or cancelled runs can be retried');
    }
    const usesExecution = hasExecutionAuthorization(previous.snapshot);
    if (previous.provider === 'newapi' && !usesExecution) {
      throw new ExecutionError(
        'send_requires_review',
        '历史 New API 任务只能恢复原请求或归档结果，禁止创建新的 Provider 请求',
      );
    }
    if (usesExecution) {
      if (!this.execution || !options.userId || options.userId !== previous.userId) {
        throw new ExecutionError('authorization_required', '重试缺少当前用户的持久执行授权');
      }
      if (canResumeProviderJob(previous.providerJob)) {
        throw new ExecutionError('send_requires_review', '历史上游任务仍可恢复，请先核实原调用');
      }
    }
    return this.enqueue(
      previous.snapshot,
      previous.attempt + 1,
      previous.id,
      previous.provider === 'newapi' ? 'newapi' : 'mock',
      retryIdempotencyKey(previous.id, previous.attempt + 1),
      options.userId ?? previous.userId,
      previous.providerJob,
    );
  }

  async cancel(runId: string): Promise<RunRecord> {
    runId = await this.resolveRunId(runId);
    const durableBeforeCancel = await this.persistence?.getRun?.(runId);
    if (durableBeforeCancel) {
      if (['succeeded', 'failed', 'cancelled'].includes(durableBeforeCancel.status)) {
        throw new RunServiceError('invalid_state', 'completed runs cannot be cancelled');
      }
      if (this.execution) {
        // 先持久化取消意图，再读取队列；历史任务无需依赖计费状态即可停止本地投递。
        await this.execution.requestCancellation(runId);
      } else {
        await this.persistence?.updateRun?.({ runId, status: 'cancel_requested' });
      }
    }
    const job = await this.queue.getJob(runId);
    if (!job) {
      const durable = await this.persistence?.getRun?.(runId);
      if (!durable) throw new RunServiceError('not_found', 'run not found');
      if (['succeeded', 'failed', 'cancelled'].includes(durable.status)) {
        throw new RunServiceError('invalid_state', 'completed runs cannot be cancelled');
      }
      const updated = {
        ...durable,
        status: 'cancel_requested' as const,
        updatedAt: new Date().toISOString(),
      };
      await this.persistence?.updateRun?.({ runId, status: updated.status });
      if (this.execution) {
        // Reuse the original frozen outbox with cancelRequested=true. The
        // worker performs cancellation/refund only, without creating a video.
        await this.execution.requestRecovery(runId, this.queue.name);
        await this.dispatchOutbox(runId);
      }
      return updated;
    }
    const current = await this.toRunRecord(job);
    if (['succeeded', 'failed', 'cancelled'].includes(current.status)) {
      throw new RunServiceError('invalid_state', 'completed runs cannot be cancelled');
    }
    const data = runJobDataSchema.parse(job.data);
    await job.updateData({ ...data, cancelRequested: true });
    await job.updateProgress({
      status: 'cancel_requested',
      progress: current.progress,
      updatedAt: new Date().toISOString(),
    } satisfies RunProgress);
    return this.toRunRecord(job);
  }

  /**
   * 强行将未终结的运行标记为失败并解锁卡片，不删除 providerJob/platformJobId，
   * 以便用户后续仍可通过「获取资源」（retrieveOnly: true）找回上游可能完成的结果。
   */
  async forceFail(runId: string): Promise<RunRecord> {
    runId = await this.resolveRunId(runId);
    const dbRunId = databaseRunId(runId);
    const job = await this.queue.getJob(runId);
    const durable = await this.persistence?.getRun?.(runId);
    const current = durable ?? (job ? await this.toRunRecord(job) : undefined);
    if (!current) throw new RunServiceError('not_found', 'run not found');
    if (['succeeded', 'failed', 'cancelled'].includes(current.status)) {
      throw new RunServiceError('invalid_state', '已结束的任务无法强行中断');
    }
    const jobState = job ? await job.getState().catch(() => undefined) : undefined;
    if (!canForceFailActiveRun(current, jobState)) {
      throw new RunServiceError('invalid_state', FORCE_FAIL_IN_FLIGHT_ERROR);
    }
    const updatedAt = new Date().toISOString();
    if (this.execution?.prisma) {
      await this.execution.prisma.run.update({
        where: { id: dbRunId },
        data: {
          status: 'FAILED',
          error: {
            code: FORCE_INTERRUPTED_ERROR_CODE,
            message: FORCE_INTERRUPTED_MESSAGE,
          },
        },
      });
    } else {
      await this.persistence?.updateRun?.({
        runId,
        status: 'failed',
        error: FORCE_INTERRUPTED_MESSAGE,
      });
    }
    if (job && (jobState === 'waiting' || jobState === 'delayed' || jobState === 'prioritized')) {
      await job.remove().catch(() => undefined);
    }
    const updated: RunRecord = {
      ...current,
      status: 'failed',
      error: FORCE_INTERRUPTED_MESSAGE,
      updatedAt,
    };
    return updated;
  }

  /**
   * 仅用只读 retrieveOnly 方式重新入队丢失 BullMQ Job 的孤儿 PROCESSING 任务
   * （例如迁移/清空 Redis 后遗留的已提交任务），绝不发起新的上游生成请求。
   */
  async recoverOrphanProcessingRuns(options?: {
    minAgeMs?: number;
    limit?: number;
  }): Promise<string[]> {
    if (!this.execution?.prisma) return [];
    const minAgeMs = options?.minAgeMs ?? 5 * 60_000;
    const limit = options?.limit ?? 20;
    const cutoff = new Date(Date.now() - minAgeMs);
    const candidates = await this.execution.prisma.run.findMany({
      where: {
        status: 'PROCESSING',
        updatedAt: { lt: cutoff },
        providerJobs: { some: { platformJobId: { not: null } } },
      },
      select: { id: true },
      orderBy: { updatedAt: 'asc' },
      take: limit,
    });
    const recovered: string[] = [];
    for (const candidate of candidates) {
      try {
        const runId = await this.resolveRunId(candidate.id);
        const existing = await this.queue.getJob(runId);
        if (existing) {
          const state = await existing.getState();
          if (['active', 'waiting', 'delayed', 'prioritized'].includes(state)) continue;
        }
        await this.recover(runId, { retrieveOnly: true });
        recovered.push(runId);
      } catch {
        // 跳过不满足只读恢复前置条件的孤儿行，不影响其他任务。
      }
    }
    return recovered;
  }

  async close(): Promise<void> {
    await this.queue.close();
  }

  private async enqueue(
    snapshot: RunSnapshot,
    attempt: number,
    retryOf?: string,
    providerName: RunProviderName = this.providerName,
    idempotencyKey?: string,
    userId?: string,
    previousProviderJob?: ProviderJob,
  ) {
    const usesExecution = hasExecutionAuthorization(snapshot);
    if (providerName === 'newapi' && !usesExecution) {
      throw new ExecutionError('binding_required', 'New API 新任务缺少逐节点持久执行绑定');
    }
    if (usesExecution && (!this.execution || !userId)) {
      throw new ExecutionError('authorization_required', '新任务缺少用户持久执行授权');
    }
    const runId = idempotencyKey
      ? createIdempotentRunId(snapshot.projectId, idempotencyKey)
      : `run_${randomUUID()}`;
    const existing = await this.queue.getJob(runId);
    if (existing) {
      const existingData = runJobDataSchema.parse(existing.data);
      if (usesExecution && existingData.userId !== userId) {
        throw new ExecutionError('authorization_conflict', '请求身份已被另一用户使用');
      }
      if (snapshotFingerprint(existingData.snapshot) !== snapshotFingerprint(snapshot)) {
        throw new RunServiceError(
          'idempotency_conflict',
          'idempotency key was already used for a different run request',
        );
      }
      // The original submission already persisted the immutable snapshot.
      // Do not call ensureRun here: doing so would reset a running/completed
      // database record back to `queued` for a harmless repeated request.
      return this.toRunRecord(existing);
    }
    // Skill 的数据库行可能已提交而 Redis 发布失败；只恢复尚未执行的同一任务。
    const durable =
      snapshot.promptOptimization && idempotencyKey
        ? await this.persistence?.getRun?.(runId)
        : undefined;
    if (durable) {
      if (
        snapshotFingerprint(durable.snapshot) !== snapshotFingerprint(snapshot) ||
        durable.idempotencyKey !== idempotencyKey ||
        durable.userId !== userId
      )
        throw new RunServiceError('idempotency_conflict', 'Skill 任务与已持久化的请求不一致');
      if (
        durable.status !== 'queued' ||
        durable.result ||
        durable.error ||
        durable.attempt !== 1 ||
        (durable.providerJob &&
          (durable.providerJob.status !== 'queued' ||
            durable.providerJob.platformJobId ||
            durable.providerJob.progress > 0 ||
            durable.providerJob.payload)) ||
        Object.values(durable.nodeTimings ?? {}).some((timing) => timing.startedAt)
      )
        return durable;
      snapshot = durable.snapshot;
      // 凭据不代表执行模式；Provider 身份未落库时禁止猜测并发起可能重复的请求。
      if (!durable.providerJob || !['mock', 'newapi'].includes(durable.providerJob.provider))
        throw new RunServiceError(
          'invalid_state',
          '优化任务缺少可靠的 Provider 身份，无法自动补发',
        );
      providerName = durable.providerJob.provider === 'newapi' ? 'newapi' : 'mock';
    }
    const now = new Date().toISOString();
    const data = runJobDataSchema.parse({
      runId,
      snapshot: clone(snapshot),
      attempt,
      provider: providerName,
      ...(userId ? { userId } : {}),
      retryOf,
      idempotencyKey,
      providerJob:
        durable?.providerJob ?? createProviderJob(runId, providerName, now, previousProviderJob),
      cancelRequested: false,
    });
    if (usesExecution && this.execution && userId) {
      await this.execution.createSubmission({
        runId,
        userId,
        snapshot,
        payload: data,
        queueName: this.queue.name,
        attempt,
        ...(retryOf ? { retryOf } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      });
      if (data.providerJob) {
        await this.persistence?.upsertProviderJob?.({
          runId: databaseRunId(runId),
          providerJob: data.providerJob,
          createOnly: true,
        });
      }
      try {
        await this.dispatchOutbox(runId);
      } catch {
        /* 原子受理已完成；保留 outbox 供定时派发器按相同 runId 恢复。 */
      }
      const queued = await this.queue.getJob(runId).catch(() => undefined);
      if (queued) return this.toRunRecord(queued);
      const committed = await this.persistence?.getRun?.(runId);
      if (committed) return { ...committed, id: runId };
      throw new ExecutionError('authorization_conflict', '任务已受理，暂时无法读取');
    }
    // Persist the immutable snapshot before publishing the queue message. If
    // PostgreSQL is unavailable, fail the request instead of creating a job
    // whose run history cannot be recovered after a restart.
    if (!durable) {
      const persisted = await this.persistence?.ensureRun({
        runId,
        snapshot,
        ...(snapshot.promptOptimization ? { createOnly: true } : {}),
        status: 'queued',
        attempt,
        provider: providerName,
        ...(userId ? { userId } : {}),
        retryOf,
        idempotencyKey,
        providerJob: data.providerJob,
      });
      if (snapshot.promptOptimization && persisted) {
        const frozen = runSnapshotSchema.safeParse(persisted.snapshot);
        if (!frozen.success || snapshotFingerprint(frozen.data) !== snapshotFingerprint(snapshot))
          throw new RunServiceError('idempotency_conflict', 'Skill 任务与已持久化的请求不一致');
      }
    }
    if (snapshot.promptOptimization && !durable?.providerJob && data.providerJob) {
      // 在首次发布前持久化 Provider 身份；恢复不得覆写 Worker 已记录的执行状态。
      await this.persistence?.upsertProviderJob?.({
        runId: databaseRunId(runId),
        providerJob: data.providerJob,
        createOnly: true,
      });
    }
    let job: Job<RunJobData>;
    const retention = this.persistence
      ? DURABLE_RUN_QUEUE_RETENTION
      : { removeOnComplete: false, removeOnFail: false };
    try {
      job = await this.queue.add('run', data, {
        jobId: runId,
        attempts: this.queueRetryPolicy.attempts,
        backoff: { type: 'exponential', delay: this.queueRetryPolicy.backoffMs },
        removeOnComplete: retention.removeOnComplete,
        removeOnFail: retention.removeOnFail,
      });
    } catch (error) {
      // Two requests with the same idempotency key can pass the initial read
      // concurrently. BullMQ rejects the second add; recover the already
      // created job and return it as the idempotent result instead of surfacing
      // a spurious 500. Preserve the original error when no job was created.
      if (!idempotencyKey) throw error;
      let concurrent: Job<RunJobData> | undefined;
      try {
        concurrent = await this.queue.getJob(runId);
      } catch {
        throw error;
      }
      if (!concurrent) throw error;
      const concurrentData = runJobDataSchema.parse(concurrent.data);
      if (snapshotFingerprint(concurrentData.snapshot) !== snapshotFingerprint(snapshot)) {
        throw new RunServiceError(
          'idempotency_conflict',
          'idempotency key was already used for a different run request',
        );
      }
      return this.toRunRecord(concurrent);
    }
    if (idempotencyKey) {
      const persisted = runJobDataSchema.parse(job.data);
      if (snapshotFingerprint(persisted.snapshot) !== snapshotFingerprint(snapshot)) {
        throw new RunServiceError(
          'idempotency_conflict',
          'idempotency key was already used for a different run request',
        );
      }
    }
    return this.toRunRecord(job);
  }

  /**
   * 按原身份恢复丢失的队列消息；只读恢复可重新入队已失败的原 Job。
   * @param runId 原任务编号，不创建新的 Run 或 attempt。
   * @param options 只读模式要求已验证的原视频平台任务身份。
   * @returns 原任务当前状态；成功派发只读恢复后可进入 queued。
   * @throws {ExecutionError | RunServiceError} 原授权、归属、快照或发送状态不允许恢复。
   */
  async recover(runId: string, options: RunRecoveryOptions = {}): Promise<RunRecord> {
    runId = await this.resolveRunId(runId);
    if (!this.execution || !this.persistence?.getRun) {
      throw new RunServiceError('invalid_state', '当前执行后端不支持持久任务恢复');
    }
    const durable = await this.persistence.getRun(runId);
    if (!durable) throw new RunServiceError('not_found', 'run not found');
    const existing = await this.queue.getJob(runId);
    if (existing) {
      const data = runJobDataSchema.parse(existing.data);
      if (
        data.runId !== runId ||
        data.userId !== durable.userId ||
        data.attempt !== durable.attempt ||
        data.provider !== durable.provider ||
        snapshotFingerprint(data.snapshot) !== snapshotFingerprint(durable.snapshot)
      ) {
        throw new ExecutionError('authorization_conflict', '队列任务与持久运行记录不一致');
      }
      if (!options.retrieveOnly) {
        return this.withDurableRunFields(await this.toRunRecord(existing), durable);
      }
      const state = await existing.getState();
      if (state === 'completed') {
        // 取消或强行中断后的 Worker 可能以 completed Job 保存终态；只读恢复必须
        // 重新走持久平台任务核对，再把同一 Job 重新入队查询原视频任务。
        if (durable.status !== 'cancelled' && durable.status !== 'failed') {
          return this.withDurableRunFields(await this.toRunRecord(existing), durable);
        }
      }
      if (state !== 'failed' && !(state === 'completed' && durable.status === 'cancelled')) {
        throw new RunServiceError(
          'invalid_state',
          '原任务仍在队列或执行中，请等待状态更新后再获取资源',
        );
      }
    }
    // 失败 Job 和丢失 Job 都先复核冻结授权与发送证据，不能通过队列中的旧数据绕过。
    if (
      !(await this.execution.requestRecovery(runId, this.queue.name, Boolean(options.retrieveOnly)))
    ) {
      return { ...durable, id: runId };
    }
    await this.dispatchOutbox(runId);
    return (await this.get(runId)) ?? { ...durable, id: runId };
  }

  /** 指定 runId 时仅派发该任务；后台扫描本轮已有的待派发记录。 */
  async dispatchOutbox(runId?: string): Promise<void> {
    const outboxStore = this.outboxStore();
    if (!outboxStore) return;
    const batchSize = 50;
    const scanStartedAt = new Date();
    let after: { createdAt: Date; id: string } | undefined;
    let firstFailure: { error: unknown } | undefined;
    for (;;) {
      const pending = await outboxStore.runOutbox.findMany({
        where: {
          publishedAt: null,
          queueName: this.queue.name,
          ...(runId ? { runId } : { createdAt: { lte: scanStartedAt } }),
          ...(after
            ? {
                OR: [
                  { createdAt: { gt: after.createdAt } },
                  { createdAt: after.createdAt, id: { gt: after.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, runId: true, createdAt: true },
        take: runId ? 1 : batchSize,
      });
      for (const candidate of pending) {
        try {
          await this.publishOutboxEntry(outboxStore, candidate);
        } catch (error) {
          await outboxStore.runOutbox
            .updateMany({
              // 发布事务已释放锁，其他派发器可能已完成同一任务。
              where: { id: candidate.id, queueName: this.queue.name, publishedAt: null },
              data: { attempts: { increment: 1 }, lastError: 'queue_publish_failed' },
            })
            .catch(() => undefined);
          if (runId) throw error;
          firstFailure ??= { error };
        }
      }
      if (runId || pending.length < batchSize) break;
      after = pending[batchSize - 1]!;
    }
    // 本轮仍触发定时派发器的告警，失败记录留待下一轮重试。
    if (firstFailure) throw firstFailure.error;
  }

  private async publishOutboxEntry(
    outboxStore: Pick<PrismaClient, 'runOutbox' | '$transaction'>,
    candidate: { id: string; runId: string },
  ): Promise<void> {
    await outboxStore.$transaction(async (transaction) => {
      // 与恢复受理、发送意图共用 Run 锁；旧派发列表不能覆盖新的只读负载。
      await transaction.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${candidate.runId}, 0))`;
      const entry = await transaction.runOutbox.findUniqueOrThrow({
        where: { id: candidate.id },
      });
      if (entry.publishedAt || entry.queueName !== this.queue.name) return;
      const data = runJobDataSchema.parse(entry.payload);
      const existing = await this.queue.getJob(entry.runId);
      let existingData = existing ? runJobDataSchema.parse(existing.data) : undefined;
      if (
        existingData &&
        (existingData.runId !== data.runId ||
          existingData.userId !== data.userId ||
          existingData.attempt !== data.attempt ||
          existingData.provider !== data.provider ||
          existingData.retryOf !== data.retryOf ||
          existingData.idempotencyKey !== data.idempotencyKey ||
          snapshotFingerprint(existingData.snapshot) !== snapshotFingerprint(data.snapshot))
      ) {
        throw new ExecutionError('authorization_conflict', 'outbox 与队列任务身份或快照不一致');
      }
      if (!data.retrieveOnly && !data.cancelRequested && this.persistence?.getRun) {
        // 复用持锁事务的连接，避免在连接池满时等待第二条连接。
        const run = await transaction.run.findUnique({
          where: { id: databaseRunId(entry.runId) },
          select: { status: true },
        });
        if (run?.status === 'CANCEL_REQUESTED' || run?.status === 'CANCELLED')
          data.cancelRequested = true;
      }
      if (existing) {
        const state = await existing.getState();
        // 正在执行或待执行的 Job 可能已经被 Worker 读取，不在此时升级为只读。
        // 保留 outbox 待它失败后再派发，避免恢复请求意外触发新的创建调用。
        if (data.retrieveOnly && state !== 'failed' && state !== 'completed') return;
        existingData ??= runJobDataSchema.parse(existing.data);
        // outbox 中的恢复标志必须传给已经存在的 Job；否则恢复请求和
        // 并发派发相撞时，Worker 仍会按普通生成路径再次 POST。
        const readOnlyRecovery = data.retrieveOnly || existingData.retrieveOnly;
        const mergedData = runJobDataSchema.parse({
          ...existingData,
          ...(readOnlyRecovery
            ? { cancelRequested: false, retrieveOnly: true }
            : data.cancelRequested
              ? { cancelRequested: true }
              : {}),
        });
        if (
          mergedData.cancelRequested !== existingData.cancelRequested ||
          mergedData.retrieveOnly !== existingData.retrieveOnly
        ) {
          await existing.updateData(mergedData);
          existingData = mergedData;
        }
        // 已核验的只读恢复复用同一个 BullMQ ID；普通 outbox 不重试失败 Job。
        if (data.retrieveOnly && (state === 'failed' || state === 'completed')) {
          let retried = false;
          try {
            await existing.retry(state);
            retried = true;
          } catch (error) {
            // 并发派发可能已经先将同一个只读 Job 重新入队；其余失败仍保留 outbox。
            const currentState = await existing.getState();
            if (
              !['waiting', 'active', 'delayed', 'completed'].includes(currentState) ||
              !runJobDataSchema.parse(existing.data).retrieveOnly
            ) {
              throw error;
            }
          }
          if (retried) {
            const resumedState = await existing.getState();
            if (resumedState === 'waiting' || resumedState === 'delayed') {
              await existing.updateProgress({
                status: 'queued',
                progress: 0,
                updatedAt: new Date().toISOString(),
              });
            }
          }
        }
      } else {
        const queueData = data.retrieveOnly ? { ...data, cancelRequested: false } : data;
        const retention = this.persistence
          ? DURABLE_RUN_QUEUE_RETENTION
          : { removeOnComplete: false, removeOnFail: false };
        await this.queue.add('run', queueData, {
          jobId: entry.runId,
          // 使用同一运行恢复已归档结果与发送状态；Worker 的发送意图阻止重复生成。
          attempts: this.queueRetryPolicy.attempts,
          backoff: { type: 'exponential', delay: this.queueRetryPolicy.backoffMs },
          removeOnComplete: retention.removeOnComplete,
          removeOnFail: retention.removeOnFail,
        });
      }
      const latest = await transaction.runOutbox.findUniqueOrThrow({
        where: { id: entry.id },
      });
      const latestPayload = runJobDataSchema.parse(latest.payload);
      if (latestPayload.cancelRequested && !latestPayload.retrieveOnly) {
        const published = await this.queue.getJob(entry.runId);
        if (published)
          await published.updateData({
            ...runJobDataSchema.parse(published.data),
            cancelRequested: true,
          });
      }
      await transaction.runOutbox.update({
        where: { id: entry.id },
        data: { publishedAt: new Date(), attempts: { increment: 1 }, lastError: null },
      });
    });
  }

  /** 从中性执行授权恢复 API 与 BullMQ 共用的运行身份。 */
  private async resolveRunId(runId: string): Promise<string> {
    return (await this.execution?.resolveRunId(runId)) ?? runId;
  }

  /** RunOutbox 是通用运行设施，由中性执行服务提供可靠投递存储。 */
  private outboxStore(): Pick<PrismaClient, 'runOutbox' | '$transaction'> | undefined {
    return this.execution?.prisma;
  }

  /**
   * BullMQ 信封无效时回落到已经落库的成功结果。
   *
   * Worker 在返回结果之前已经原子写入 `succeeded` 运行行：返回值被截断或携带
   * `null` 只说明队列信封不完整，不能反过来否定已经持久化的成功结果。只有持久化
   * 行确实是 `succeeded` 且带结果时才恢复，否则保持原有的失败语义。
   */
  private async recoverDurableRunSuccess(
    runId: string,
    reason: string,
    loaded?: { durable: RunRecord | undefined },
  ): Promise<{ result: RunResult; updatedAt: string } | undefined> {
    const durable = loaded ? loaded.durable : await this.persistence?.getRun?.(runId);
    if (!durable || durable.status !== 'succeeded' || !durable.result) return undefined;
    console.warn(
      `[runs] 队列运行结果信封无效（${reason}）；以已持久化的成功结果为准：run=${runId}`,
    );
    return { result: sanitizeRunResult(durable.result), updatedAt: durable.updatedAt };
  }

  private async toRunRecord(
    job: Job<RunJobData>,
    data = runJobDataSchema.parse(job.data),
    loaded?: { state: string; durable: RunRecord | undefined },
  ): Promise<RunRecord> {
    const state = loaded?.state ?? (await job.getState());
    const progressResult = parseProgress(job.progress);
    const completed =
      state === 'completed' ? runJobResultSchema.safeParse(job.returnvalue) : undefined;
    let status: RunStatus = progressResult?.status ?? 'queued';
    let progress = progressResult?.progress ?? 0;
    let result: RunRecord['result'];
    let error: string | undefined;
    let durableSuccessUpdatedAt: string | undefined;

    // 原 Job 重用同一 ID 后，Worker 首次写入前仍可能读到上一轮失败或取消进度。
    if (
      data.retrieveOnly &&
      state !== 'failed' &&
      state !== 'completed' &&
      progressResult &&
      ['failed', 'cancelled', 'cancel_requested'].includes(progressResult.status)
    ) {
      status = state === 'active' ? 'running' : 'queued';
      progress = 0;
    }

    if (state === 'active' && status !== 'running') status = progressResult?.status ?? 'running';
    if (state === 'completed') {
      if (!completed?.success) {
        // A completed BullMQ job without a valid worker envelope is not a
        // successful run. Reporting success here loses the actual result and
        // makes retries/diagnostics impossible.
        // 但 Worker 在返回前已经原子写入 `succeeded` 行：返回值损坏只说明队列
        // 信封不可信，不能反过来否定已经落库的成功结果。
        const recovered = await this.recoverDurableRunSuccess(
          data.runId,
          'result envelope failed schema validation',
          loaded,
        );
        if (recovered) {
          status = 'succeeded';
          progress = 100;
          error = undefined;
          result = recovered.result;
          durableSuccessUpdatedAt = recovered.updatedAt;
        } else {
          status = 'failed';
          progress = 100;
          error = 'worker returned an invalid run result';
        }
      } else if (completed.data.status === 'succeeded' && !completed.data.result) {
        // The worker contract requires a result for successful runs. A
        // malformed envelope must not be exposed as a successful run.
        const recovered = await this.recoverDurableRunSuccess(
          data.runId,
          'succeeded envelope omitted its result',
          loaded,
        );
        if (recovered) {
          status = 'succeeded';
          progress = 100;
          error = undefined;
          result = recovered.result;
          durableSuccessUpdatedAt = recovered.updatedAt;
        } else {
          status = 'failed';
          progress = 100;
          error = 'worker returned an invalid run result';
        }
      } else {
        const completedResult = completed.data.result;
        status = completed.data.status;
        progress = completed.data.progress;
        error = completed.data.error;
        if (completedResult) {
          result = sanitizeRunResult(completedResult);
        }
      }
    }
    if (state === 'failed') {
      status = 'failed';
      error = sanitizeRunErrorMessage(job.failedReason || 'worker execution failed');
    }
    if (data.cancelRequested && !['succeeded', 'failed', 'cancelled'].includes(status)) {
      status = 'cancel_requested';
    }

    const updatedAt = progressResult?.updatedAt
      ? progressResult.updatedAt
      : new Date(job.finishedOn ?? job.processedOn ?? job.timestamp).toISOString();
    // 队列没有给出任何完成时间时，持久化行的更新时间比入队时间更接近真实完成时刻。
    const reconciledUpdatedAt =
      !progressResult?.updatedAt &&
      job.finishedOn === undefined &&
      job.processedOn === undefined &&
      durableSuccessUpdatedAt
        ? durableSuccessUpdatedAt
        : updatedAt;
    // `RunRecord.providerJob` is the complete durable schema. Normalize the
    // queue/result envelope through the complete parser before exposing it;
    // `normalizeProviderJob` intentionally returns a partial executor shape.
    const providerJob: ProviderJob | undefined = completed?.success
      ? normalizeCompleteProviderJob(completed.data.providerJob)
      : normalizeCompleteProviderJob(data.providerJob);
    // 队列负载里没有 `nodeTimings`（只写入 `runs.nodeTimings`），这里保持纯队列
    // 映射；调用方用 `withDurableRunFields` 从持久化行补齐。
    return {
      id: data.runId,
      ...(data.userId ? { userId: data.userId } : {}),
      projectId: data.snapshot.projectId,
      targetNodeId: data.snapshot.targetNodeId,
      status,
      progress,
      attempt: data.attempt,
      provider: data.provider,
      modelAlias: data.snapshot.modelAlias,
      snapshot: clone(data.snapshot),
      ...(result ? { result } : {}),
      ...(providerJob ? { providerJob } : {}),
      ...(data.idempotencyKey ? { idempotencyKey: data.idempotencyKey } : {}),
      ...(error ? { error } : {}),
      ...(data.retryOf ? { retryOf: data.retryOf } : {}),
      createdAt: new Date(job.timestamp).toISOString(),
      updatedAt: reconciledUpdatedAt,
    };
  }
}

function normalizeIdempotencyKey(key: string | undefined): string | undefined {
  const normalized = key?.trim();
  return normalized ? normalized.slice(0, 200) : undefined;
}

function idempotencyMapKey(projectId: string, key: string): string {
  return `${projectId}\0${key}`;
}

function retryIdempotencyKey(runId: string, attempt: number): string {
  const digest = createHash('sha256').update(runId).digest('hex');
  return `retry:${digest}:${attempt}`;
}

/** 新模式只能由逐节点中性授权进入；空对象不能伪装成已授权运行。 */
function hasExecutionAuthorization(snapshot: RunSnapshot): boolean {
  return Object.keys(snapshot.executionBindings ?? {}).length > 0;
}

export function snapshotFingerprint(snapshot: RunSnapshot): string {
  return createHash('sha256').update(runSnapshotFingerprintMaterial(snapshot)).digest('hex');
}

/**
 * 人工“创建新视频”只比较会改变本次生成或其冻结输入的内容。
 *
 * 运行快照本身还承担审计和恢复职责，因此会保留画布修订、节点布局、显示名称、
 * 结果回显 URL 等信息；这些字段变化不代表用户提交了不同的视频请求。这里单独
 * 建立一份更窄的内容身份，避免复用幂等指纹时把纯 UI 变化误判成新内容，也避免
 * 把临时签名 URL 当作稳定素材身份。
 */
export function submissionContentFingerprint(snapshot: RunSnapshot): string {
  const parsed = runSnapshotSchema.parse(snapshot);
  const material = {
    modelAlias: parsed.modelAlias,
    parameters: parsed.parameters,
    nodes: [...parsed.nodes]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(submissionNodeContent),
    edges: [...parsed.edges]
      .sort((left, right) => submissionEdgeKey(left).localeCompare(submissionEdgeKey(right)))
      .map(({ id: _id, ...edge }) => edge),
    inputs: parsed.inputs.map(({ snapshot: inputSnapshot, ...input }) => ({
      ...input,
      snapshot: submissionNodeContent(inputSnapshot),
    })),
    promptMentions: parsed.promptMentions,
  };
  return createHash('sha256')
    .update(`multimodal-canvas:submission-content:v1:${canonicalSubmissionJson(material)}`)
    .digest('hex');
}

function submissionEdgeKey(edge: RunSnapshot['edges'][number]): string {
  return [
    edge.sourceNodeId,
    edge.sourceHandle,
    edge.targetNodeId,
    edge.targetHandle,
    String(edge.order).padStart(12, '0'),
  ].join('\0');
}

function submissionNodeContent(node: CanvasNode): unknown {
  const { position: _position, width: _width, height: _height, data, ...stableNodeIdentity } = node;
  const {
    label: _label,
    createdAt: _createdAt,
    enabled: _enabled,
    stale: _stale,
    manualOutput: _manualOutput,
    manualOutputRunId: _manualOutputRunId,
    promptSkillId: _promptSkillId,
    generationCount: _generationCount,
    generationBatch: _generationBatch,
    generationBatchExpanded: _generationBatchExpanded,
    credentialId: _credentialId,
    contentUrl: _contentUrl,
    completionAction: _completionAction,
    completionTargetNodeId: _completionTargetNodeId,
    ...generationData
  } = data;
  return { ...stableNodeIdentity, data: generationData };
}

function canonicalSubmissionJson(value: unknown): string {
  return JSON.stringify(canonicalSubmissionValue(value));
}

function canonicalSubmissionValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalSubmissionValue(item)));
  }
  if (typeof value !== 'object') return undefined;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => [key, canonicalSubmissionValue(item)]),
  );
}

export function createIdempotentRunId(projectId: string, idempotencyKey: string): string {
  const digest = createHash('sha256')
    .update(idempotencyMapKey(projectId, idempotencyKey))
    .digest('hex');
  return `run_idem_${digest}`;
}

function parseProgress(progress: Job<RunJobData>['progress']): RunProgress | undefined {
  if (!progress || typeof progress !== 'object') return undefined;
  const candidate = progress as Partial<RunProgress>;
  if (
    typeof candidate.status !== 'string' ||
    typeof candidate.progress !== 'number' ||
    typeof candidate.updatedAt !== 'string'
  ) {
    return undefined;
  }
  return {
    status: candidate.status as RunStatus,
    progress: candidate.progress,
    updatedAt: candidate.updatedAt,
  };
}

function isCancellationRequested(run: RunRecord): boolean {
  return run.status === 'cancel_requested';
}

export function redisConnectionFromUrl(redisUrl: string): ConnectionOptions {
  const url = new URL(redisUrl);
  const database = url.pathname.replace('/', '');
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(database ? { db: Number(database) } : {}),
    ...(url.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}

export async function isBullMqJobCancelled(
  queue: Queue<RunJobData>,
  jobId: string,
): Promise<boolean> {
  const latest = await Job.fromId<RunJobData>(queue, jobId);
  return latest ? runJobDataSchema.parse(latest.data).cancelRequested : false;
}
