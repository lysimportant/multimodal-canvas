import { Job, Queue, UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import { PrismaExecutionService } from '@multimodal-canvas/execution';
import { randomUUID } from 'node:crypto';

import { startWorkerConcurrencySync } from './generation-concurrency';
import {
  createCredentialEncryptionKeyringFromEnvironment,
  type CredentialEncryptionKeyring,
} from '@multimodal-canvas/credential-crypto';
import {
  createRedisResultStagingStore,
  createResultStagingRedisAdapter,
  type ResultStagingStore,
  type ResultStagingIdentity,
} from './result-staging';
import {
  GLOBALSTORE_IMAGE_CONTRACT,
  GLOBALSTORE_VIDEO_CONTRACT,
  IMAGE2PRO_IMAGE_TASK_CONTRACT,
  isVideoUpscaleModel,
  requestPromptRecordSchema,
  parseReversePromptOutput,
  createMockPromptOptimizationOutput,
  parsePromptOptimizationOutput,
  PromptOptimizationOutputError,
  promptDocumentSchema,
  reversePromptResultSchema,
  runJobDataSchema,
  runJobResultSchema,
  runResultSchema,
  frozenPromptMentionSchema,
  newApiRequestIdSchema,
  type NodeTiming,
  type ProviderJob,
  type RequestPromptRecord,
  type RequestPromptSendStatus,
  type RunResult,
  type RunResultAsset,
  type RunSnapshot,
  type RunJobData,
  type RunJobResult,
  type RunStatus,
  type WorkflowState,
} from '@multimodal-canvas/domain';
import {
  MockProvider,
  NewApiProvider,
  NewApiProviderError,
  NewApiVideoProvider,
  GlobalStoreImageProvider,
  GlobalStoreVideoProvider,
  requestNewApiVideoRefund,
  videoRefundMessage,
  type VideoRefundReason,
  type VideoRefundStatus,
  resolveProviderMentions,
  isNewApiVideoContract,
  isDefiniteNewApiCreationRejection,
  type NewApiProviderRequest,
  type NewApiVideoContract,
} from '@multimodal-canvas/providers';
import {
  createNoopWorkerLogger,
  createWorkerLogger,
  serializeWorkerError,
  type WorkerLogger,
} from './logger';
import {
  createEnvironmentObservability,
  sanitizeExceptionForObservability,
  type Observability,
  type ObservabilitySpan,
} from '@multimodal-canvas/observability';
import { createWorkerPersistenceFromEnvironment, databaseRunId } from './prisma-persistence';
import {
  createResultAssetArchiverFromEnvironment,
  describeArchiveFailureStage,
  ResultUrlUnavailableError,
} from './result-archiver';
import { createInternalNewApiFetch, parseTrustedNewApiInternalOrigin } from './internal-newapi-url';
import { mergeNodeTimings } from './node-timings';
import {
  createAssetReferenceResolverFromEnvironment,
  type AssetReferenceResolver,
} from './asset-reference-resolver';
import {
  normalizeProviderOutput,
  providerOutputToArchiveInput,
  type ProviderOutput,
  type ResultAssetArchiveInput,
} from './result-output';
import { resolveWorkerConcurrency, shouldStartWorkerProcess } from './startup-config';
import { PrismaWorkerExecutionAuthorization } from './execution-authorization';
import { createMockWorkerOutput } from './mock-output';
import { acquireVideoUpscaleUpload } from './video-upscale-upload-limit';
import { VideoUpscaleTemporaryFiles } from './video-upscale-temporary-files';
import {
  cachedWorkflowResult,
  assertWorkflowModelAliases,
  createInitialWorkflowState,
  createNodeRunSnapshot,
  createWorkflowProviderJobRecord,
  replaceWorkflowNodeState,
  workflowExecutionOrder,
  workflowFinalResult,
  workflowNodeIdFromProviderJob,
  workflowNodeState,
  workflowSnapshotFingerprint,
  workflowSnapshotFingerprintV1,
  WorkflowNodeConfigurationError,
} from './workflow-dag';

const workerName = 'multimodal-canvas-worker';
const queueName = 'multimodal-canvas-runs';

type WorkerProgress = {
  status: RunStatus;
  progress: number;
  updatedAt: string;
};

export type ProviderExecution = {
  result: RunResult;
  /** Normalized text/image/audio payload returned by a provider. */
  output?: ProviderOutput;
  /** 同一次同步图片请求返回的其余图片，仅进入加密暂存和归档。 */
  additionalImages?: ProviderOutput[];
  primaryImageIsGrid?: boolean;
  providerJob?: Partial<ProviderJob> & Pick<ProviderJob, 'provider'>;
  usage?: ProviderUsage;
};

export type ProviderUsage = {
  /** 供应商返回的调用元数据；费用由 New API 管理。 */
  metadata?: Record<string, unknown>;
};

export type WorkerCredentialReference = {
  credentialId?: string;
  credentialVersion?: number;
};

/** 一次请求记录的身份；与 `requestPromptRecordKey` 的输入一致。 */
export type RequestPromptRecordIdentity = Pick<
  RequestPromptRecord,
  'runId' | 'nodeId' | 'attempt' | 'requestIdentity'
>;

/** 可持久化的请求身份；队列和供应商任务中不携带提示词正文。 */
const requestPromptIdentitySchema = requestPromptRecordSchema.pick({
  runId: true,
  nodeId: true,
  attempt: true,
  requestIdentity: true,
});

/** 请求提示词记录可观测的发送终态；`pending` 由 Provider 在发送前写入。 */
export type ObservableRequestPromptSendStatus = Exclude<RequestPromptSendStatus, 'pending'>;

/** 归档完成后绑定到请求记录上的结果身份。 */
export type RequestPromptResultBinding = {
  assetId: string;
  assetVersion: number;
};

export type WorkerProviderCredentials = {
  baseUrl: string;
  apiKey: string;
  provider?: string;
};

/**
 * Persistence is injected by the process that owns Prisma. The worker keeps
 * this structural boundary so the default BullMQ/Mock setup has no database
 * dependency and can still run in tests or local development.
 */
export type RunPersistence = {
  /** 查询持久取消意图；只读恢复需核对 outbox，不能把历史取消终态当作新取消。 */
  isCancellationRequested?(runId: string, retrieveOnly?: boolean): Promise<boolean>;
  /** 查询是否已被用户手动强行中断；只读恢复期间返回 false，允许继续查询原上游任务。 */
  isForceInterrupted?(runId: string, retrieveOnly?: boolean): Promise<boolean>;
  /** 读取当前平台节点超时（毫秒）；在开始执行节点时读取，不改写冻结凭据。 */
  getProviderTimeoutMs?(reference: WorkerCredentialReference): Promise<number | undefined>;
  /** Resolve the exact encrypted credential captured in a run snapshot. */
  getProviderCredentials?(
    reference: WorkerCredentialReference,
  ): Promise<WorkerProviderCredentials | undefined>;
  ensureRun?(input: {
    runId: string;
    snapshot: RunSnapshot;
    status?: RunStatus;
    attempt?: number;
    provider?: string;
    providerJob?: ProviderJob;
    retryOf?: string;
    idempotencyKey?: string;
    error?: string;
  }): Promise<unknown>;
  updateRun?(input: {
    runId: string;
    status: RunStatus;
    providerJob?: ProviderJob;
    result?: RunResult;
    error?: string;
    /**
     * 本次执行累计的节点生命周期时间。写入必须单调：同一字段只保留最早时刻，
     * 迟到的重复事件既不能让时间倒退，也不能延长已经结束的耗时。
     */
    nodeTimings?: Record<string, NodeTiming>;
  }): Promise<unknown>;
  upsertProviderJob(input: { runId: string; providerJob: ProviderJob }): Promise<unknown>;
  /**
   * 请求发送前以 `requestPromptRecordKey` 幂等落库最终请求文本。
   *
   * 同一键重放不新增行，也不用旧数据覆盖已落库的状态；结果身份只在归档完成后
   * 通过 `recordRequestPromptOutcome` 补写。写入失败必须让调用方放弃本次请求，
   * 避免出现已发送却无法追溯的结果。
   */
  upsertRequestPromptRecord?(input: { record: RequestPromptRecord }): Promise<unknown>;
  /**
   * 写入本次请求可观测的终态：发送状态，以及归档后的结果身份。
   *
   * 只允许 `pending` → 终态；已落库的终态不会被迟到或重复的事件改写，结果身份
   * 只在缺失时补写一次。`unknown` 表示发送结果不确定，不得据此自动重发创建请求。
   */
  recordRequestPromptOutcome?(input: {
    identity: RequestPromptRecordIdentity;
    sendStatus: ObservableRequestPromptSendStatus;
    assetId?: string;
    assetVersion?: number;
  }): Promise<unknown>;
  /** Resolve the last durable provider job for a failed/cancelled retry source. */
  findProviderJobByRunId?(runId: string): Promise<ProviderJob | undefined>;
  /** 读取当前运行或恢复来源的持久任务；包含已归档的同步结果，避免恢复时重新生成。 */
  findProviderJobsByRunId?(runId: string): Promise<ProviderJob[]>;
};

/** 新模式 Worker 的持久授权边界；实现必须从数据库读取，不能信任队列字段。 */
export interface WorkerExecutionAuthorization {
  /** 核对整份快照与持久授权，并在返回前确认授权仍为 active。 */
  authorizeRun(runId: string, snapshot: RunSnapshot, userId?: string): Promise<void>;
  /** 首次发送前复核当前凭据、分组、模型、合同与权限修订。 */
  authorizeNode(runId: string, nodeId: string, snapshot: RunSnapshot): Promise<void>;
  /** 新建重试发送前核对原 Run 的持久证据；暂存缺失不能解释为未发送。 */
  assertRetrySafe?(input: {
    runId: string;
    nodeId: string;
    snapshot: RunSnapshot;
    userId?: string;
  }): Promise<void>;
  /** 已验证暂存回执只补记原请求 sent，不领取新的发送身份，取消也不抹去送达事实。 */
  reconcileReceived?(input: {
    runId: string;
    nodeId: string;
    attempt: number;
    requestIdentity: string;
    platformJobId?: string;
    snapshot: RunSnapshot;
    userId?: string;
  }): Promise<void>;
  /** 创建或领取持久发送意图；unknown/sending 必须拒绝再次创建。 */
  beginSend(input: {
    runId: string;
    nodeId: string;
    attempt: number;
    requestIdentity: string;
    resumePlatformJobId?: string;
  }): Promise<void>;
  /** 保存供应商创建结果；unknown 是终态并阻止自动重发。 */
  finishSend(input: {
    runId: string;
    nodeId: string;
    attempt: number;
    status: 'sent' | 'unknown' | 'failed';
    providerRequestId?: string;
    platformJobId?: string;
    error?: string;
  }): Promise<void>;
}

export type WorkerProviderRequest = NewApiProviderRequest & {
  /** Worker-local cooperative cancellation; built-in providers are also given an abortable fetch. */
  signal?: AbortSignal;
};

type WorkerCancellationMonitor = {
  controller: AbortController;
  stop: () => void;
};

type ProviderExecutor = {
  execute(request: WorkerProviderRequest): Promise<RunResult | ProviderExecution>;
  /** 受保护的结果地址需要 Provider 凭据；仅内置 Provider 实现，归档下载时短暂使用。 */
  archiveContentHeaders?(url: string): Record<string, string> | undefined;
};

export type DatabaseRunIdResolver = (
  runId: string,
  snapshot: RunSnapshot,
) => string | undefined | Promise<string | undefined>;

export type ResultAssetArchiver = (input: {
  runId: string;
  videoPreview?: { attempt: number; archiveId: string };
  userId?: string;
  snapshot: RunSnapshot;
  result: RunResult;
  providerJob: ProviderJob;
  output?: ProviderOutput;
  archiveInput?: ResultAssetArchiveInput;
  archiveKey?: string;
  signal?: AbortSignal;
}) => Promise<(RunResultAsset & { finalFrame?: RunResult['finalFrame'] }) | undefined>;

export function createProviderJobRecord(
  runId: string,
  provider: string,
  status: ProviderJob['status'] = 'queued',
  progress = 0,
  now = new Date().toISOString(),
): ProviderJob {
  return {
    id: `provider_job_${runId}`,
    provider,
    status,
    progress,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Whether a provider task can be queried again without creating a new task.
 * Terminal upstream status is accepted only for explicit read-only recovery;
 * automatic retries must keep the fail-closed behavior.
 */
export function canResumeProviderJob(
  providerJob: ProviderJob | undefined,
  options: { allowTerminalStatus?: boolean } = {},
): providerJob is ProviderJob {
  if (!providerJob?.platformJobId) return false;
  if (providerJob.payload?.refundStatus) return false;
  if (providerJob.status !== 'failed' && providerJob.status !== 'cancelled') return true;
  const payload = providerJob.payload;
  const statusResponse =
    payload && typeof payload.statusResponse === 'object' && payload.statusResponse !== null
      ? (payload.statusResponse as Record<string, unknown>)
      : undefined;
  const providerStatus =
    typeof statusResponse?.providerStatus === 'string'
      ? statusResponse.providerStatus.toLowerCase()
      : typeof payload?.providerStatus === 'string'
        ? payload.providerStatus.toLowerCase()
        : undefined;
  return (
    options.allowTerminalStatus === true ||
    !providerStatus ||
    !['failed', 'error', 'expired', 'cancelled', 'canceled'].includes(providerStatus)
  );
}

export function normalizeProviderExecution(
  value: RunResult | ProviderExecution,
): ProviderExecution {
  if ('result' in value && value.result && typeof value.result === 'object') {
    const output =
      'output' in value && value.output !== undefined
        ? normalizeProviderOutput(value.output, value.result.mediaType)
        : undefined;
    return { ...value, ...(output ? { output } : {}) };
  }
  return { result: value as RunResult };
}

/** 网关可能已经收到请求的可重试状态：不构成“明确拒绝”。 */
const RETRYABLE_REJECTION_STATUSES = new Set([408, 425, 429]);

/** Skill 输出合同校验失败的内部持久代码；恢复时不依赖可变错误文案。 */
const PROMPT_OPTIMIZATION_OUTPUT_INVALID = 'PROMPT_OPTIMIZATION_OUTPUT_INVALID';

/** 只接受可用的 HTTP 状态码；缺失或非法值按“无法判定”处理。 */
function usableHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

/**
 * 判定一次已留存请求可观测的发送终态。
 *
 * Provider 调用返回后请求确定为 `sent`；抛错时只有拿到明确证据才判定终态：
 * 携带平台任务 ID 说明创建请求已经送达并成功；只有网关明确拒绝本次请求
 * （4xx，或可信 Provider 的无渠道/参数拒绝响应，排除 408/425/429）才判定为
 * `failed`。普通 5xx 与 408/425/429 都可能是网关在 POST 之后才失败，超时、
 * 网络中断、本地取消和无法识别的错误形态同理，一律记为 `unknown`；不确定状态绝不允许触发自动重发创建
 * 请求（本函数只产出诊断状态，没有任何调用方据此重试）。
 *
 * 可信 Provider 的明确拒绝与 providers 包共享判定口径。
 * 不带可用 HTTP 状态码的错误即使携带 `model_not_found`、
 * `invalid_request_error` 之类的代码也不判为失败，因为没有响应证据就无法排除
 * 请求可能已经被接受，而 `unknown` 是唯一不会引发重发的结论。
 *
 * @param error Provider 调用抛出的错误。
 * @returns `sent`、`failed` 或 `unknown`。
 */
export function requestPromptSendStatusForFailure(
  error: unknown,
): ObservableRequestPromptSendStatus {
  if (!isRecord(error)) return 'unknown';
  if (typeof error.platformJobId === 'string' && error.platformJobId.trim()) return 'sent';
  if (isDefiniteNewApiCreationRejection(error)) return 'failed';
  const status = usableHttpStatus(error.status);
  if (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    !RETRYABLE_REJECTION_STATUSES.has(status)
  ) {
    return 'failed';
  }
  return 'unknown';
}

function snapshotForProvider(snapshot: RunSnapshot, provider: string): RunSnapshot {
  if (
    provider !== 'mock' ||
    snapshot.nodeCredentialReferences === undefined ||
    Object.keys(snapshot.nodeCredentialReferences).length > 0
  ) {
    return snapshot;
  }
  const withoutCredentialReferences = { ...snapshot };
  delete withoutCredentialReferences.nodeCredentialReferences;
  return withoutCredentialReferences;
}

/**
 * 创建处理独立 Run 的有界并发 Worker；单 Run DAG、发送授权和请求边界保持不变。
 * @param options 队列连接与按 Run 隔离的执行、持久化适配器。
 * @returns 同一命名空间的队列与 Worker；调用方负责关闭资源。
 * @throws StartupConfigurationError WORKER_CONCURRENCY 非法时在连接 Redis 前失败。
 */
export function createRunWorker(options: {
  connection: ConnectionOptions;
  queueName?: string;
  /** 进程入口先加载全局并发再显式 run；默认保留测试及嵌入调用的自动启动。 */
  autorun?: boolean;
  stepDelayMs?: number;
  cancellationPollMs?: number;
  provider?: ProviderExecutor;
  /** Dedicated asynchronous provider used only when the target media type is video. */
  videoProvider?: ProviderExecutor;
  providerName?: 'mock' | 'newapi';
  resultArchiver?: ResultAssetArchiver;
  /** 成功输出的受控暂存；仅用于恢复归档，不授权新的 Provider 请求。 */
  resultStagingStore?: ResultStagingStore;
  /** 进程入口复用凭据密钥环，使用当前队列连接建立加密暂存。 */
  resultStagingKeyring?: CredentialEncryptionKeyring;
  /** Resolves durable asset IDs to provider-readable values in memory only. */
  assetReferenceResolver?: AssetReferenceResolver;
  persistence?: RunPersistence;
  /** New API 账号路径的中性执行授权；新请求必须从数据库读取该授权。 */
  execution?: WorkerExecutionAuthorization;
  resolveDatabaseRunId?: DatabaseRunIdResolver;
  onPersistenceError?: (error: unknown) => void;
  logger?: WorkerLogger;
  observability?: Observability;
}) {
  const concurrency = resolveWorkerConcurrency();
  const name = options.queueName ?? queueName;
  const queue = new Queue<RunJobData>(name, { connection: options.connection });
  const resultStagingStore =
    options.resultStagingStore ??
    (options.resultStagingKeyring
      ? createRedisResultStagingStore({
          namespace: name,
          keyring: options.resultStagingKeyring,
          client: createResultStagingRedisAdapter(queue.client),
          maxBytes: Number(process.env.RESULT_ASSET_MAX_BYTES ?? 50 * 1024 * 1024),
        })
      : undefined);
  const logger = options.logger ?? createNoopWorkerLogger();
  const observability =
    options.observability ??
    createEnvironmentObservability({ logger, service: 'multimodal-canvas-worker' });
  const mockProvider = new MockProvider();
  const getNewApiProvider = async (
    video: boolean,
    snapshot: RunSnapshot,
    cancellationSignal: AbortSignal,
    frozenVideoContract?: string,
  ): Promise<ProviderExecutor | undefined> => {
    if (options.providerName !== 'newapi') return undefined;
    const credentialReference: WorkerCredentialReference = {
      ...(snapshot.credentialId ? { credentialId: snapshot.credentialId } : {}),
      ...(snapshot.credentialVersion ? { credentialVersion: snapshot.credentialVersion } : {}),
    };
    let persistedCredentials: WorkerProviderCredentials | undefined;
    if (options.persistence) {
      // A persisted worker must never silently fall back to its process
      // environment: that key may have changed after this run was queued.
      if (!options.persistence.getProviderCredentials) {
        throw new Error('persistent New API worker requires a credential snapshot resolver');
      }
      if (!credentialReference.credentialId || !credentialReference.credentialVersion) {
        throw new Error('run snapshot is missing an immutable New API credential reference');
      }
      const credentials = await options.persistence.getProviderCredentials(credentialReference);
      if (!credentials) {
        throw new Error(
          `New API credential snapshot ${credentialReference.credentialId}@${credentialReference.credentialVersion} is unavailable`,
        );
      }
      persistedCredentials = credentials;
    }
    const binding = snapshot.executionBindings?.[snapshot.targetNodeId];
    const globalstore = binding?.provider === 'globalstore';
    if (globalstore && !isGlobalStoreNode(snapshot, snapshot.targetNodeId)) {
      throw new Error('GlobalStore execution requires a frozen image or video task contract');
    }
    if (
      persistedCredentials &&
      (persistedCredentials.provider ?? 'newapi') !== (globalstore ? 'globalstore' : 'newapi')
    ) {
      throw new Error('persisted credential provider differs from frozen execution binding');
    }
    // Credential validation is deliberately before injected providers too:
    // tests and process adapters must not bypass the durable snapshot boundary.
    if (video && options.videoProvider) return options.videoProvider;
    if (options.provider) return options.provider;
    if (persistedCredentials) {
      if (globalstore) {
        const providerOptions = {
          baseUrl: persistedCredentials.baseUrl,
          apiKey: persistedCredentials.apiKey,
          timeoutMs: 900_000,
          maxResponseBytes: 50 * 1024 * 1024,
          maxContentBytes: 50 * 1024 * 1024,
          requireHttps: process.env.NODE_ENV === 'production',
        };
        return binding?.mediaType === 'video'
          ? new GlobalStoreVideoProvider(providerOptions)
          : new GlobalStoreImageProvider(providerOptions);
      }
      const configuredTimeout =
        await options.persistence?.getProviderTimeoutMs?.(credentialReference);
      const providers = createNewApiProviders(
        persistedCredentials,
        cancellationSignal,
        configuredTimeout,
        video ? frozenVideoContract : undefined,
      );
      return video ? providers.video : providers.standard;
    }
    throw new Error('New API worker requires persistent account credential references');
  };
  const stepDelayMs = options.stepDelayMs ?? 20;
  const cancellationPollMs = positiveCancellationPollMs(options.cancellationPollMs ?? 100);
  const worker = new Worker<RunJobData, RunJobResult>(
    name,
    async (job) => {
      const initialData = runJobDataSchema.parse(job.data);
      // BullMQ job data is mutable while a provider is running. Detach the
      // submitted workflow snapshot once, then only merge the explicitly
      // mutable lifecycle fields back into it on subsequent reads.
      const immutableData = structuredClone(initialData);
      const executionSnapshot = immutableData.snapshot;
      let retrieveOnlyObserved = immutableData.retrieveOnly === true;
      const usesExecutionAuthorization =
        Object.keys(executionSnapshot.executionBindings ?? {}).length > 0;
      const runExecution = usesExecutionAuthorization ? options.execution : undefined;
      const legacyNewApiRecovery = initialData.provider === 'newapi' && !usesExecutionAuthorization;
      let durableCancellationRequested = false;
      /** 用户手动强行中断时即使视频已提交也停止本轮轮询，且不得覆盖 DB 中的 FAILED 记录或清空平台任务 ID。 */
      let forceInterruptedObserved = false;
      /** 上游视频 POST 开始后锁住本地取消，继续等待供应商终态。 */
      let videoSubmissionProtected = hasSubmittedAsyncWork(initialData);
      /** Image2Pro POST 开始后先等任务 ID 持久化，再允许协作取消中断轮询。 */
      let image2proSubmissionProtected = false;
      /** 取消一经观察永久生效，后续 Worker 状态写入不能抹去该意图。 */
      const cancellationRequested = async () => {
        if (forceInterruptedObserved) return true;
        if (!retrieveOnlyObserved && options.persistence?.isForceInterrupted) {
          const forceInterrupted = await options.persistence.isForceInterrupted(
            initialData.runId,
            retrieveOnlyObserved,
          );
          if (forceInterrupted) {
            forceInterruptedObserved = true;
            return true;
          }
        }
        if (videoSubmissionProtected || image2proSubmissionProtected) return false;
        if (!durableCancellationRequested) {
          const persistedCancellation =
            (await options.persistence?.isCancellationRequested?.(
              initialData.runId,
              retrieveOnlyObserved,
            )) ?? false;
          if (videoSubmissionProtected || image2proSubmissionProtected) return false;
          durableCancellationRequested = persistedCancellation;
        }
        if (durableCancellationRequested) return !videoSubmissionProtected;
        const queuedCancellation = await isCancellationRequested(queue, job.id);
        return videoSubmissionProtected || image2proSubmissionProtected
          ? false
          : queuedCancellation;
      };
      await cancellationRequested();
      const readJobData = () => {
        const mutableData: Record<string, unknown> = isRecord(job.data) ? job.data : {};
        return runJobDataSchema.parse({
          ...immutableData,
          workflowState:
            'workflowState' in mutableData
              ? mutableData.workflowState
              : immutableData.workflowState,
          providerJob:
            'providerJob' in mutableData ? mutableData.providerJob : immutableData.providerJob,
          cancelRequested:
            typeof mutableData.cancelRequested === 'boolean'
              ? mutableData.cancelRequested
              : immutableData.cancelRequested,
          retrieveOnly: retrieveOnlyObserved || mutableData.retrieveOnly === true,
        });
      };
      /**
       * 从队列复核另一份 Job 实例写入的只读限制，观察后不允许退回可创建状态。
       * @returns 当前任务是否只能获取原结果；队列身份丢失或错配时拒绝继续执行。
       */
      const refreshRetrieveOnly = async () => {
        if (retrieveOnlyObserved || !job.id) return retrieveOnlyObserved;
        const queuedJob = await Job.fromId<RunJobData>(queue, job.id);
        if (!queuedJob) throw new Error('原队列任务身份丢失；禁止继续创建 Provider 请求');
        const queuedData = runJobDataSchema.parse(queuedJob.data);
        if (queuedData.runId !== initialData.runId) {
          throw new Error('原队列任务身份不匹配；禁止继续创建 Provider 请求');
        }
        retrieveOnlyObserved = queuedData.retrieveOnly === true;
        return retrieveOnlyObserved;
      };
      const snapshotFingerprints = {
        current: workflowSnapshotFingerprint(executionSnapshot),
        legacy: workflowSnapshotFingerprintV1(executionSnapshot),
      };
      const snapshotFingerprint = snapshotFingerprints.current;
      // The queue payload may contain a stale or cross-provider platform task
      // identity. Only carry it into the immutable workflow state when its
      // provider and snapshot provenance are trusted. A retry must recover a
      // missing identity from the predecessor instead of trusting an
      // unscoped platformJobId supplied on the new job.
      const immutableProviderJob =
        immutableData.providerJob &&
        immutableData.providerJob.provider ===
          nodeProviderName(
            executionSnapshot,
            executionSnapshot.targetNodeId,
            initialData.provider,
          ) &&
        providerJobMatchesSnapshot(
          immutableData.providerJob,
          snapshotFingerprints,
          !initialData.retryOf,
        )
          ? immutableData.providerJob
          : undefined;
      const runSpan: ObservabilitySpan = observability.startSpan('run.process', {
        'run.id': initialData.runId,
        'worker.job_id': String(job.id ?? ''),
        'run.provider': initialData.provider,
        'run.attempt': initialData.attempt,
        'service.name': process.env.OTEL_SERVICE_NAME ?? 'multimodal-canvas-worker',
      });
      const finishRunSpan = (status: 'ok' | 'error', runStatus: RunStatus) => {
        runSpan.setAttribute('run.status', runStatus);
        runSpan.end(status);
      };
      const runLogger = logger.child({
        runId: initialData.runId,
        bullmqJobId: job.id,
        provider: initialData.provider,
        attempt: initialData.attempt,
      });
      runLogger.info({ status: 'preparing' }, 'run started');
      const databaseRunId = await resolveDatabaseRunId(
        options.resolveDatabaseRunId,
        initialData.runId,
        executionSnapshot,
        options.onPersistenceError,
      );
      if (usesExecutionAuthorization && !runExecution) {
        throw new Error('真实 Provider 执行必须配置持久执行授权');
      }
      await runExecution?.authorizeRun(initialData.runId, executionSnapshot, initialData.userId);
      if (options.persistence?.ensureRun && !databaseRunId) {
        // A persistence adapter with run snapshots must resolve a durable ID
        // before any provider work can begin. Never treat resolver failure as
        // an opt-out from the durable idempotency boundary.
        const error = new Error('durable run persistence requires a resolvable database run id');
        runLogger.error(serializeWorkerError(error), 'run snapshot persistence is unavailable');
        options.onPersistenceError?.(error);
        throw error;
      }
      // Retries inherit completed node results and any still-live asynchronous
      // platform tasks from the predecessor. Both sources are immutable: the
      // worker never reads the current canvas while this run is executing.
      let recoveredProviderJob: ProviderJob | undefined;
      let recoveredWorkflowState: WorkflowState | undefined;
      const recoveredWorkflowProviderJobs = new Map<string, ProviderJob>();
      if (initialData.retryOf || options.persistence?.findProviderJobsByRunId) {
        try {
          // Prefer the predecessor BullMQ payload because it includes archived
          // intermediate results even when database persistence is disabled.
          const predecessor = initialData.retryOf
            ? await Job.fromId<RunJobData>(queue, initialData.retryOf)
            : undefined;
          const predecessorData = predecessor
            ? runJobDataSchema.safeParse(predecessor.data)
            : undefined;
          const predecessorMatchesSnapshot =
            predecessorData?.success &&
            workflowSnapshotsMatch(predecessorData.data.snapshot, executionSnapshot);
          if (predecessorMatchesSnapshot && predecessorData?.success) {
            recoveredWorkflowState = predecessorData.data.workflowState;
            for (const state of recoveredWorkflowState?.nodes ?? []) {
              if (
                state.providerJob?.provider ===
                  nodeProviderName(executionSnapshot, state.nodeId, initialData.provider) &&
                providerJobMatchesSnapshot(state.providerJob, snapshotFingerprints, true)
              ) {
                recoveredWorkflowProviderJobs.set(state.nodeId, state.providerJob);
              }
            }
            const predecessorProviderJob = predecessorData.data.providerJob;
            if (
              !immutableProviderJob?.platformJobId &&
              canResumeProviderJob(predecessorProviderJob) &&
              predecessorProviderJob.provider ===
                nodeProviderName(
                  executionSnapshot,
                  executionSnapshot.targetNodeId,
                  initialData.provider,
                ) &&
              providerJobMatchesSnapshot(predecessorProviderJob, snapshotFingerprints, true)
            ) {
              recoveredProviderJob = predecessorProviderJob;
              recoveredWorkflowProviderJobs.set(
                executionSnapshot.targetNodeId,
                predecessorProviderJob,
              );
            }
          } else if (predecessorData?.success) {
            runLogger.warn(
              { retryOf: initialData.retryOf },
              'predecessor workflow snapshot fingerprint does not match retry snapshot',
            );
          }

          if (options.persistence?.findProviderJobsByRunId) {
            // 队列数据可能落后于数据库；同一 Run 重投也必须先恢复已归档结果。
            const recoveryRunIds = initialData.retryOf
              ? [initialData.runId, initialData.retryOf]
              : [initialData.runId];
            const persistedJobs: ProviderJob[] = [];
            for (const recoveryRunId of recoveryRunIds) {
              persistedJobs.push(
                ...(await options.persistence.findProviderJobsByRunId(recoveryRunId)),
              );
            }
            const snapshotNodeIds = new Set(executionSnapshot.nodes.map((node) => node.id));
            for (const persistedJob of persistedJobs) {
              if (!providerJobMatchesSnapshot(persistedJob, snapshotFingerprints)) continue;
              const nodeId =
                workflowNodeIdFromProviderJob(persistedJob) ?? executionSnapshot.targetNodeId;
              if (!snapshotNodeIds.has(nodeId)) continue;
              if (
                persistedJob.provider !==
                nodeProviderName(executionSnapshot, nodeId, initialData.provider)
              )
                continue;
              const queuedCandidate = recoveredWorkflowProviderJobs.get(nodeId);
              if (
                queuedCandidate &&
                (cachedWorkflowResult(queuedCandidate) ||
                  (!cachedWorkflowResult(persistedJob) && canResumeProviderJob(queuedCandidate)))
              ) {
                continue;
              }
              recoveredWorkflowProviderJobs.set(nodeId, persistedJob);
            }
            const targetProviderJob = recoveredWorkflowProviderJobs.get(
              executionSnapshot.targetNodeId,
            );
            if (
              !immutableProviderJob?.platformJobId &&
              !recoveredProviderJob &&
              canResumeProviderJob(targetProviderJob)
            ) {
              recoveredProviderJob = targetProviderJob;
            }
          } else if (
            initialData.retryOf &&
            !immutableProviderJob?.platformJobId &&
            !recoveredProviderJob &&
            options.persistence?.findProviderJobByRunId
          ) {
            const persistedProviderJob = await options.persistence.findProviderJobByRunId(
              initialData.retryOf,
            );
            if (
              canResumeProviderJob(persistedProviderJob) &&
              persistedProviderJob.provider ===
                nodeProviderName(
                  executionSnapshot,
                  executionSnapshot.targetNodeId,
                  initialData.provider,
                ) &&
              providerJobMatchesSnapshot(persistedProviderJob, snapshotFingerprints)
            ) {
              recoveredProviderJob = persistedProviderJob;
              recoveredWorkflowProviderJobs.set(
                executionSnapshot.targetNodeId,
                persistedProviderJob,
              );
            }
          }
        } catch (error) {
          runLogger.warn(serializeWorkerError(error), 'workflow recovery failed');
          options.onPersistenceError?.(error);
          // 恢复证据不可读不代表请求未发生，不能继续执行可能再次发送的创建请求。
          finishRunSpan('error', 'failed');
          throw error;
        }
      }
      const persistProviderJob = async (providerJob: ProviderJob) => {
        if (!options.persistence || !databaseRunId) return;
        try {
          await options.persistence.upsertProviderJob({
            runId: databaseRunId,
            providerJob: sanitizeProviderJobRecord(providerJob),
          });
        } catch (error) {
          runLogger.warn(
            { ...serializeWorkerError(error), providerJobStatus: providerJob.status },
            'provider job persistence failed',
          );
          options.onPersistenceError?.(error);
        }
      };
      const persistProviderJobStrict = async (providerJob: ProviderJob) => {
        if (!options.persistence || !databaseRunId) return;
        try {
          await options.persistence.upsertProviderJob({
            runId: databaseRunId,
            providerJob: sanitizeProviderJobRecord(providerJob),
          });
        } catch (error) {
          runLogger.error(
            { ...serializeWorkerError(error), providerJobStatus: providerJob.status },
            'provider job persistence failed',
          );
          options.onPersistenceError?.(error);
          throw error;
        }
      };
      const persistRun = async (
        status: RunStatus,
        providerJob?: ProviderJob,
        result?: RunResult,
        error?: string,
        strict = false,
        nodeTimingsForRun?: Record<string, NodeTiming>,
      ) => {
        if (!options.persistence?.updateRun || !databaseRunId) return;
        try {
          await options.persistence.updateRun({
            runId: databaseRunId,
            status,
            ...(providerJob ? { providerJob } : {}),
            ...(result ? { result } : {}),
            ...(error ? { error } : {}),
            ...(nodeTimingsForRun ? { nodeTimings: nodeTimingsForRun } : {}),
          });
        } catch (persistenceError) {
          runLogger.warn(
            { ...serializeWorkerError(persistenceError), runStatus: status },
            'run persistence failed',
          );
          options.onPersistenceError?.(persistenceError);
          if (strict) throw persistenceError;
        }
      };
      if (options.persistence?.ensureRun && databaseRunId) {
        try {
          await options.persistence.ensureRun({
            runId: databaseRunId,
            snapshot: executionSnapshot,
            status: 'queued',
            attempt: initialData.attempt,
            provider: initialData.provider,
            providerJob: immutableProviderJob,
            retryOf: initialData.retryOf,
            idempotencyKey: initialData.idempotencyKey,
          });
        } catch (error) {
          runLogger.warn(serializeWorkerError(error), 'run snapshot persistence failed');
          options.onPersistenceError?.(error);
          // A durable snapshot is the source of truth for recovery and
          // idempotency. Do not submit a provider request without it.
          throw error;
        }
      }

      /** 留存已收到响应的原发送身份；取消或归档失败后也不得重新创建。 */
      const persistReceivedProviderJob = async (nodeId: string, providerJob: ProviderJob) => {
        const receipt = {
          ...providerJob,
          id: createWorkflowProviderJobRecord(
            initialData.runId,
            executionSnapshot.targetNodeId,
            nodeId,
            initialData.provider,
          ).id,
        };
        await persistProviderJobStrict(receipt);
        const recorded = receipt;
        const current = readJobData();
        const currentWorkflow =
          current.workflowState ??
          createInitialWorkflowState(executionSnapshot, current.providerJob);
        await job.updateData({
          ...current,
          workflowState: replaceWorkflowNodeState(currentWorkflow, {
            ...(workflowNodeState(currentWorkflow, nodeId) ?? { nodeId, status: 'failed' }),
            providerJob: recorded,
          }),
          ...(nodeId === executionSnapshot.targetNodeId ? { providerJob: recorded } : {}),
        });
        return recorded;
      };
      /**
       * 请求发送前留存最终请求文本。真实请求必须可追溯：留存失败时放弃发送，
       * 由调用方抛出并让节点失败，避免产生无法核对的调用。
       */
      const persistRequestPromptRecordStrict = async (record: RequestPromptRecord) => {
        const persistence = options.persistence;
        if (!persistence?.upsertRequestPromptRecord) {
          throw new Error('request prompt persistence is not configured for this worker');
        }
        try {
          await persistence.upsertRequestPromptRecord({ record });
        } catch (error) {
          runLogger.error(
            {
              ...serializeWorkerError(error),
              workflowNodeId: record.nodeId,
              requestIdentity: record.requestIdentity,
            },
            'request prompt persistence failed',
          );
          options.onPersistenceError?.(error);
          throw error;
        }
      };
      /**
       * 写入请求可观测的发送终态。此处只在返回后记录真实状态，不阻止已经发生的
       * 请求；失败时保留 Provider 已写入的 `pending`，表示发送结果尚未确认。
       */
      const recordRequestPromptOutcome = async (
        identity: RequestPromptRecordIdentity,
        sendStatus: ObservableRequestPromptSendStatus,
      ) => {
        const persistence = options.persistence;
        if (!persistence?.recordRequestPromptOutcome) return;
        try {
          await persistence.recordRequestPromptOutcome({ identity, sendStatus });
        } catch (error) {
          runLogger.warn(
            {
              ...serializeWorkerError(error),
              workflowNodeId: identity.nodeId,
              requestIdentity: identity.requestIdentity,
            },
            'request prompt send status persistence failed',
          );
          options.onPersistenceError?.(error);
        }
      };
      /**
       * 归档完成后把结果身份绑定到本次节点执行的请求记录。绑定失败会阻止把
       * 结果标记为成功，避免出现没有生成说明的可展示结果。
       */
      const bindRequestPromptResultStrict = async (
        identity: RequestPromptRecordIdentity,
        binding: RequestPromptResultBinding,
      ) => {
        const persistence = options.persistence;
        if (!persistence?.recordRequestPromptOutcome) return;
        try {
          await persistence.recordRequestPromptOutcome({
            identity,
            sendStatus: 'sent',
            assetId: binding.assetId,
            assetVersion: binding.assetVersion,
          });
        } catch (error) {
          runLogger.error(
            {
              ...serializeWorkerError(error),
              workflowNodeId: identity.nodeId,
              requestIdentity: identity.requestIdentity,
            },
            'request prompt result binding failed',
          );
          options.onPersistenceError?.(error);
          throw error;
        }
      };
      const targetIsVideo = executionSnapshot.nodes.some(
        (node) =>
          node.id === executionSnapshot.targetNodeId &&
          node.data.mode !== 'source' &&
          node.data.mediaType === 'video',
      );
      const initialProviderJobBase = sanitizeProviderJobRecord({
        ...(immutableProviderJob ??
          createProviderJobRecord(initialData.runId, initialData.provider)),
        ...(recoveredProviderJob?.platformJobId && !immutableProviderJob?.platformJobId
          ? {
              platformJobId: recoveredProviderJob.platformJobId,
              ...(targetIsVideo ? { progress: recoveredProviderJob.progress } : {}),
              payload: recoveredProviderJob.payload,
            }
          : {}),
      });
      const initialProviderJob: ProviderJob = {
        ...initialProviderJobBase,
        payload: workflowProviderPayload(
          executionSnapshot.targetNodeId,
          initialProviderJobBase.payload,
          snapshotFingerprint,
        ),
      };
      let workflowState = createInitialWorkflowState(
        executionSnapshot,
        initialProviderJob,
        (initialData.retryOf ? undefined : immutableData.workflowState) ?? recoveredWorkflowState,
      );
      const executionOrder = workflowExecutionOrder(executionSnapshot);
      const executableNodes = executionOrder.filter((node) => node.data.mode !== 'source');
      const videoWorkflow = executableNodes.some((node) => node.data.mediaType === 'video');
      const maxNodeProgress = videoWorkflow ? 99 : 100;
      const providerNodeCount = Math.max(1, executableNodes.length);
      // 视频工作流从 0 开始按节点均分进度。归档完成后才发布 100。
      const workflowProgressAt = (nodeIndex: number, nodeProgress: number) => {
        const fraction = (nodeIndex + nodeProgress / 100) / providerNodeCount;
        return Math.min(
          99,
          videoWorkflow ? Math.round(fraction * 100) : 80 + Math.round(fraction * 19),
        );
      };
      // 节点进入待执行状态的时刻只在本进程记录，等它真正开始执行时再落库：
      // 从未执行的节点不会留下任何时间条目，界面显示「未记录」。
      const queuedAtByNode = new Map<string, string>();
      /** 反推请求结果不确定时只允许显式新建，队列重放不能再次发送。 */
      const uncertainReversePromptNodes = new Set<string>();
      /** 已持久化的 Skill 输出校验错误；重放同一回执不能把它改写成归档故障。 */
      const promptOptimizationOutputErrors = new Map<string, string>();
      /** 返回或归档证据已存在但结果不可恢复时，只能核实原请求，不能自动重新生成。 */
      const unrecoverableDeliveryNodes = new Set<string>();
      /** 同一 Run 无法重发的创建请求保留原错；不拦截新 Run 的显式重试。 */
      const terminalCreationErrors = new Map<string, string>();
      /** 只在进程内持有解密结果；队列中始终仅保留恢复身份。 */
      const stagedResults = new Map<
        string,
        { identity: ResultStagingIdentity; execution: ProviderExecution }
      >();
      for (const node of executionOrder) {
        if (node.data.mode === 'source') continue;
        try {
          const currentState = workflowNodeState(workflowState, node.id);
          if (
            currentState?.status === 'succeeded' &&
            isCompletedWorkflowResultForNode(currentState.result, node, executionSnapshot)
          ) {
            continue;
          }

          const recoveredForNode = recoveredWorkflowProviderJobs.get(node.id);
          const providerCandidates = [
            currentState?.providerJob,
            recoveredForNode,
            node.id === executionSnapshot.targetNodeId ? initialProviderJob : undefined,
          ].filter(
            (candidate): candidate is ProviderJob =>
              candidate !== undefined &&
              candidate.provider ===
                nodeProviderName(executionSnapshot, node.id, initialData.provider) &&
              !(initialData.retryOf && candidate.payload?.refundStatus) &&
              providerJobMatchesSnapshot(candidate, snapshotFingerprints, !initialData.retryOf),
          );
          const refundedCandidate = providerCandidates.find(
            (candidate) => candidate.payload?.refundStatus,
          );
          if (refundedCandidate) {
            terminalCreationErrors.set(
              node.id,
              String(
                refundedCandidate.payload?.error ?? '视频任务已终止，禁止恢复已取消或退款的任务',
              ),
            );
            workflowState = replaceWorkflowNodeState(workflowState, {
              nodeId: node.id,
              status: 'failed',
              providerJob: refundedCandidate,
            });
            continue;
          }
          const cachedCandidate = providerCandidates.find((candidate) =>
            cachedWorkflowResult(candidate),
          );
          // A process may fail while writing the terminal Run row after the
          // provider output and workflow result are already durable. The catch
          // path marks the node failed but intentionally retains that result;
          // replay it instead of issuing another paid request.
          const cachedResult =
            (currentState?.result &&
            currentState.providerJob &&
            providerJobMatchesSnapshot(currentState.providerJob, snapshotFingerprints, false)
              ? currentState.result
              : undefined) ?? cachedWorkflowResult(cachedCandidate);
          const localProviderJob = createWorkflowProviderJobRecord(
            initialData.runId,
            executionSnapshot.targetNodeId,
            node.id,
            nodeProviderName(executionSnapshot, node.id, initialData.provider),
          );
          const requestProviderJobId = resolveWorkflowRequestProviderJobId({
            retryOf: initialData.retryOf,
            targetNodeId: executionSnapshot.targetNodeId,
            nodeId: node.id,
            provider: nodeProviderName(executionSnapshot, node.id, initialData.provider),
            current: currentState?.providerJob,
            recovered: recoveredForNode,
            fallback: localProviderJob,
          });
          if (isCompletedWorkflowResultForNode(cachedResult, node, executionSnapshot)) {
            const cachedProviderJob = cachedCandidate ?? currentState?.providerJob;
            for (const identity of cachedResult.asset?.version
              ? storedRequestPromptIdentities(cachedProviderJob, node.id)
              : []) {
              await bindRequestPromptResultStrict(identity, {
                assetId: cachedResult.asset!.assetId,
                assetVersion: cachedResult.asset!.version!,
              });
            }
            const completedProviderJob: ProviderJob = {
              ...localProviderJob,
              ...(cachedProviderJob?.platformJobId
                ? { platformJobId: cachedProviderJob.platformJobId }
                : {}),
              status: 'succeeded',
              progress: 100,
              payload: workflowProviderPayload(
                node.id,
                {
                  ...(cachedProviderJob?.payload ?? {}),
                  requestProviderJobId,
                },
                snapshotFingerprint,
              ),
              createdAt: cachedProviderJob?.createdAt ?? localProviderJob.createdAt,
              updatedAt: new Date().toISOString(),
            };
            await persistProviderJobStrict(completedProviderJob);
            // 缓存恢复不再进入执行循环；先严格补写成功终态，失败时仍保留缓存供重放。
            await persistRun('processing', completedProviderJob, undefined, undefined, true, {
              [node.id]: {
                nodeId: node.id,
                finishedAt: completedProviderJob.updatedAt,
                outcome: 'succeeded',
              },
            });
            workflowState = replaceWorkflowNodeState(workflowState, {
              nodeId: node.id,
              status: 'succeeded',
              providerJob: completedProviderJob,
              result: cachedResult,
            });
            continue;
          }

          if (resultStagingStore) {
            const stagingRunIds = new Set(
              [
                ...providerCandidates.map((candidate) => candidate.payload?.resultStagingRunId),
                initialData.runId,
                initialData.retryOf,
              ].filter((value): value is string => typeof value === 'string' && value.length > 0),
            );
            for (const runId of stagingRunIds) {
              const identity: ResultStagingIdentity = {
                runId,
                ...(initialData.userId ? { userId: initialData.userId } : {}),
                projectId: executionSnapshot.projectId,
                nodeId: node.id,
                snapshotFingerprint,
                requestProviderJobId,
              };
              const staged = await resultStagingStore.load(identity);
              if (!staged) continue;
              if (
                staged.result.targetNodeId !== node.id ||
                staged.result.mediaType !== node.data.mediaType
              )
                throw new Error('暂存结果与冻结节点不匹配；禁止重新生成');
              if (runExecution) {
                const attempt = staged.providerJob?.payload?.resultStagingAttempt;
                if (
                  !runExecution.reconcileReceived ||
                  typeof attempt !== 'number' ||
                  !Number.isSafeInteger(attempt) ||
                  attempt < 1
                )
                  throw new Error('原结果缺少可核对的发送身份；禁止重新生成');
                await runExecution.reconcileReceived({
                  runId,
                  nodeId: node.id,
                  attempt,
                  requestIdentity: requestProviderJobId,
                  snapshot: executionSnapshot,
                  ...(initialData.userId ? { userId: initialData.userId } : {}),
                  ...(staged.providerJob?.platformJobId
                    ? { platformJobId: staged.providerJob.platformJobId }
                    : {}),
                });
              }
              stagedResults.set(node.id, { identity, execution: staged });
              const retained =
                providerCandidates.find(
                  (candidate) => candidate.payload?.deliveryState === 'received',
                ) ??
                currentState?.providerJob ??
                recoveredForNode ??
                localProviderJob;
              // 按同一请求的持久证据保留首个归档错误，旧队列回执不能覆盖它。
              const matchingReceipts = [recoveredForNode, ...providerCandidates].filter(
                (candidate): candidate is ProviderJob =>
                  Boolean(
                    candidate &&
                    providerJobMatchesSnapshot(candidate, snapshotFingerprints, false) &&
                    workflowRequestProviderJobId(candidate) === requestProviderJobId,
                  ),
              );
              const firstArchiveError = matchingReceipts
                .map((candidate) => candidate.payload?.firstArchiveError)
                .find((value): value is string => typeof value === 'string' && value.length > 0);

              const received: ProviderJob = {
                ...retained,
                ...(staged.providerJob?.platformJobId
                  ? { platformJobId: staged.providerJob.platformJobId }
                  : {}),
                id: localProviderJob.id,
                payload: workflowProviderPayload(
                  node.id,
                  {
                    ...(sanitizeProviderJobPayload(staged.providerJob?.payload) ?? {}),
                    ...(retained.payload ?? {}),
                    requestProviderJobId,
                    resultStagingRunId: runId,
                    deliveryState: 'received',
                    ...(firstArchiveError ? { firstArchiveError } : {}),
                  },
                  snapshotFingerprint,
                ),
              };
              const reconciled = await persistReceivedProviderJob(node.id, received);
              workflowState = replaceWorkflowNodeState(workflowState, {
                nodeId: node.id,
                status: 'pending',
                providerJob: reconciled,
              });
              break;
            }
            if (stagedResults.has(node.id)) continue;
          }

          const receiptIndex = providerCandidates.findIndex(
            (candidate) => candidate.payload?.deliveryState === 'received',
          );
          if (receiptIndex !== -1)
            providerCandidates[receiptIndex] = await persistReceivedProviderJob(
              node.id,
              providerCandidates[receiptIndex]!,
            );
          const receivedProviderJob = providerCandidates.find(
            (candidate) =>
              candidate.payload?.deliveryState === 'archived' ||
              (candidate.payload?.deliveryState === 'received' && !canResumeProviderJob(candidate)),
          );
          if (receivedProviderJob) {
            if (executionSnapshot.promptOptimization) {
              const outputError = receivedProviderJob.payload?.error;
              if (
                receivedProviderJob.payload?.code === PROMPT_OPTIMIZATION_OUTPUT_INVALID &&
                typeof outputError === 'string' &&
                outputError.trim()
              )
                promptOptimizationOutputErrors.set(node.id, outputError);
              else uncertainReversePromptNodes.add(node.id);
            } else if (executionSnapshot.reversePrompt) uncertainReversePromptNodes.add(node.id);
            else unrecoverableDeliveryNodes.add(node.id);
            workflowState = replaceWorkflowNodeState(workflowState, {
              nodeId: node.id,
              status: 'failed',
              providerJob: receivedProviderJob,
            });
            continue;
          }

          // 送达未知的图片创建没有可查询任务或可恢复响应；同 Run 重放只保留
          // 首次错误，不重新领取发送，也不把 unknown 改成允许显式重发的 failed。
          const uncertainImageCreation =
            node.data.mediaType === 'image'
              ? providerCandidates.find(
                  (candidate) =>
                    candidate.id === localProviderJob.id &&
                    candidate.status === 'failed' &&
                    !candidate.platformJobId &&
                    candidate.payload?.sendStatus === 'unknown' &&
                    typeof candidate.payload.error === 'string',
                )
              : undefined;
          const uncertainImageCreationMessage = uncertainImageCreation?.payload?.error;
          if (uncertainImageCreation && typeof uncertainImageCreationMessage === 'string') {
            terminalCreationErrors.set(node.id, uncertainImageCreationMessage);
            workflowState = replaceWorkflowNodeState(workflowState, {
              nodeId: node.id,
              status: 'failed',
              providerJob: uncertainImageCreation,
            });
            continue;
          }

          const image2proNode = isImage2proImageNode(executionSnapshot, node.id);
          const uncertainImage2proTask = image2proNode
            ? providerCandidates.find(hasImage2proTaskEvidence)
            : undefined;
          if (
            uncertainImage2proTask &&
            !canResumeImage2proProviderJob(uncertainImage2proTask, retrieveOnlyObserved)
          ) {
            terminalCreationErrors.set(
              node.id,
              'Image2Pro 图片任务缺少匹配的冻结合同、可查询任务 ID 或已知任务阶段；禁止重新提交',
            );
            workflowState = replaceWorkflowNodeState(workflowState, {
              nodeId: node.id,
              status: 'failed',
              providerJob: uncertainImage2proTask,
            });
            continue;
          }

          const resumableProviderJob = providerCandidates.find(
            (candidate) =>
              candidate.provider ===
                nodeProviderName(executionSnapshot, node.id, initialData.provider) &&
              (image2proNode
                ? canResumeImage2proProviderJob(candidate, retrieveOnlyObserved)
                : canResumeProviderJob(candidate, {
                    allowTerminalStatus: retrieveOnlyObserved,
                  })),
          );
          const rejectedCreation = !resumableProviderJob
            ? providerCandidates.find(
                (candidate) =>
                  candidate.id === localProviderJob.id &&
                  candidate.provider ===
                    nodeProviderName(executionSnapshot, node.id, initialData.provider) &&
                  candidate.status === 'failed' &&
                  !candidate.platformJobId &&
                  candidate.payload?.sendStatus === 'failed',
              )
            : undefined;
          const rejectionMessage = rejectedCreation?.payload?.error;
          if (rejectedCreation && typeof rejectionMessage === 'string') {
            terminalCreationErrors.set(node.id, rejectionMessage);
            workflowState = replaceWorkflowNodeState(workflowState, {
              nodeId: node.id,
              status: 'failed',
              providerJob: rejectedCreation,
            });
            continue;
          }

          if (
            (executionSnapshot.reversePrompt || executionSnapshot.promptOptimization) &&
            ((currentState && currentState.status !== 'pending') ||
              providerCandidates.some(
                (candidate) =>
                  storedRequestPromptIdentities(candidate, node.id).length > 0 ||
                  ['submitted', 'running', 'succeeded', 'failed', 'cancelled'].includes(
                    candidate.status,
                  ),
              ))
          ) {
            uncertainReversePromptNodes.add(node.id);
            continue;
          }

          const providerJob: ProviderJob = resumableProviderJob
            ? {
                ...localProviderJob,
                platformJobId: resumableProviderJob.platformJobId,
                status: 'submitted',
                progress: Math.max(localProviderJob.progress, resumableProviderJob.progress),
                payload: workflowProviderPayload(
                  node.id,
                  {
                    ...(resumableProviderJob.payload ?? {}),
                    requestProviderJobId,
                  },
                  snapshotFingerprint,
                ),
                createdAt: resumableProviderJob.createdAt,
                updatedAt: new Date().toISOString(),
              }
            : {
                ...localProviderJob,
                payload: workflowProviderPayload(
                  node.id,
                  { requestProviderJobId },
                  snapshotFingerprint,
                ),
              };
          workflowState = replaceWorkflowNodeState(workflowState, {
            nodeId: node.id,
            status: 'pending',
            providerJob,
          });
          queuedAtByNode.set(node.id, new Date().toISOString());
        } catch (error) {
          throw error;
        }
      }
      /**
       * 任一节点缺少原结果或原视频任务时，整条 DAG 均不得调用 Provider。
       * @param state 已合并队列、数据库和加密暂存证据的工作流状态。
       * @throws 缺少只读恢复证据或冻结视频合同冲突时终止任务。
       */
      const assertRetrieveOnlyWorkflow = (state: WorkflowState) => {
        for (const node of executionOrder) {
          if (node.data.mode === 'source') continue;
          const nodeState = workflowNodeState(state, node.id);
          if (
            nodeState?.status === 'succeeded' &&
            isCompletedWorkflowResultForNode(nodeState.result, node, executionSnapshot)
          )
            continue;
          if (stagedResults.has(node.id)) continue;
          const providerJob = nodeState?.providerJob;
          const retainedContract = providerJob?.payload?.contract;
          const boundContract = executionSnapshot.executionBindings?.[node.id]?.contract;
          const frozenContract = retainedContract ?? boundContract;
          const image2proTask =
            isImage2proImageNode(executionSnapshot, node.id) &&
            canResumeImage2proProviderJob(providerJob, true);
          if (
            initialData.provider === 'newapi' &&
            (((node.data.mediaType === 'video' || isGlobalStoreNode(executionSnapshot, node.id)) &&
              canResumeProviderJob(providerJob, { allowTerminalStatus: true }) &&
              providerJob.provider ===
                nodeProviderName(executionSnapshot, node.id, initialData.provider) &&
              (isNewApiVideoContract(frozenContract) ||
                (isGlobalStoreNode(executionSnapshot, node.id) &&
                  frozenContract === boundContract)) &&
              (!retainedContract || !boundContract || retainedContract === boundContract)) ||
              image2proTask) &&
            !unrecoverableDeliveryNodes.has(node.id)
          )
            continue;
          throw new UnrecoverableError(
            `节点 ${node.id} 缺少可只读恢复的原结果或${node.data.mediaType === 'image' ? '图片' : '视频'}平台任务；请使用“重试生成”`,
          );
        }
      };
      const targetWorkflowState = workflowNodeState(workflowState, executionSnapshot.targetNodeId);
      let targetWorkflowProviderJob = targetWorkflowState?.providerJob ?? initialProviderJob;
      if (
        targetIsVideo &&
        targetWorkflowState &&
        targetWorkflowProviderJob.status !== 'succeeded'
      ) {
        targetWorkflowProviderJob = {
          ...targetWorkflowProviderJob,
          progress: targetWorkflowProviderJob.platformJobId?.trim()
            ? Math.min(99, targetWorkflowProviderJob.progress)
            : 0,
        };
        workflowState = replaceWorkflowNodeState(workflowState, {
          ...targetWorkflowState,
          providerJob: targetWorkflowProviderJob,
        });
      }
      const initializedData = readJobData();
      await job.updateData({
        ...initializedData,
        providerJob: targetWorkflowProviderJob,
        workflowState,
      });
      await persistProviderJob(targetWorkflowProviderJob);
      let currentOverallProgress = videoWorkflow
        ? workflowProgressAt(
            0,
            executableNodes.reduce((progress, node) => {
              const state = workflowNodeState(workflowState, node.id);
              if (state?.status === 'succeeded') return progress + 100;
              if (state?.providerJob?.platformJobId?.trim())
                return progress + Math.min(99, state.providerJob.progress);
              return progress;
            }, 0),
          )
        : 80;

      // 本次进程累计的节点生命周期时间：只保留每个字段最早的时刻，重放、轮询和
      // Worker 重启都不会重置开始时间，也不会移动已经写入的终态时间。
      let nodeTimings: Record<string, NodeTiming> = {};
      const recordNodeTiming = (event: NodeTiming) => {
        nodeTimings = mergeNodeTimings(nodeTimings, { [event.nodeId]: event });
      };
      const flushNodeTimings = () =>
        Object.keys(nodeTimings).length > 0 ? nodeTimings : undefined;
      // 本次节点执行已留存的请求记录；结果归档后只绑定这些记录，绝不把目标节点
      // 的提示词附给上游结果。
      let activeRequestPrompts: RequestPromptRecordIdentity[] = [];
      const update = async (status: RunStatus, progress: number) => {
        if (await cancellationRequested()) {
          return false;
        }
        const data = readJobData();
        const updatedAt = new Date().toISOString();
        const currentProviderJob =
          data.providerJob ?? createProviderJobRecord(data.runId, data.provider);
        const providerJob: ProviderJob =
          currentProviderJob.status === 'succeeded'
            ? currentProviderJob
            : {
                ...currentProviderJob,
                status: status === 'queued' ? 'queued' : 'running',
                progress: videoWorkflow ? currentProviderJob.progress : progress,
                payload: workflowProviderPayload(
                  executionSnapshot.targetNodeId,
                  currentProviderJob.payload,
                  snapshotFingerprint,
                ),
                updatedAt,
              };
        let nextWorkflowState = data.workflowState;
        const targetState = nextWorkflowState
          ? workflowNodeState(nextWorkflowState, executionSnapshot.targetNodeId)
          : undefined;
        if (nextWorkflowState && targetState && targetState.status !== 'succeeded') {
          nextWorkflowState = replaceWorkflowNodeState(nextWorkflowState, {
            ...targetState,
            providerJob,
          });
        }
        await job.updateData({
          ...data,
          providerJob,
          ...(nextWorkflowState ? { workflowState: nextWorkflowState } : {}),
        });
        await persistProviderJob(providerJob);
        await persistRun(status, providerJob);
        await job.updateProgress({
          status,
          progress,
          updatedAt,
        } satisfies WorkerProgress);
        runLogger.info({ status, progress }, 'run progress updated');
        return true;
      };

      let activeNodeId: string | undefined;
      let activeSendIntent = false;
      const refundVideoJob = async (
        nodeId: string,
        providerJob: ProviderJob | undefined,
        reason: VideoRefundReason,
      ): Promise<VideoRefundStatus> => {
        if (providerJob?.payload?.refundStatus === 'refunded') return 'refunded';
        if (isGlobalStoreNode(executionSnapshot, nodeId)) return 'not_charged';
        if (initialData.provider !== 'newapi') return 'not_charged';
        if (!providerJob?.platformJobId) {
          return providerJob?.payload?.phase === 'submitting' ||
            providerJob?.payload?.sendStatus === 'unknown' ||
            providerJob?.payload?.newApiRequestId ||
            (activeSendIntent && activeNodeId === nodeId)
            ? 'pending'
            : 'not_charged';
        }
        try {
          const binding = executionSnapshot.executionBindings?.[nodeId];
          const credentials = await options.persistence?.getProviderCredentials?.({
            credentialId: binding?.credentialId ?? executionSnapshot.credentialId,
            credentialVersion: binding?.credentialVersion ?? executionSnapshot.credentialVersion,
          });
          if (!credentials) return 'pending';
          return await requestNewApiVideoRefund({
            ...credentials,
            platformJobId: providerJob.platformJobId,
            reason,
          });
        } catch {
          return 'pending';
        }
      };
      let cancellationFinalized = false;
      const markCancelled = async (
        progress: number,
        activeNodeId?: string,
        activeNodeProviderJob?: ProviderJob,
      ): Promise<RunJobResult> => {
        cancellationFinalized = true;
        if (forceInterruptedObserved) {
          const forceError =
            '已手动强行中断；上游任务不会被取消或自动退款，若上游后续完成可点击「获取资源」找回';
          runLogger.info(
            { status: 'failed', progress, workflowNodeId: activeNodeId },
            'run stopped after manual force interrupt',
          );
          finishRunSpan('error', 'failed');
          // 抛出 UnrecoverableError 让 BullMQ 任务落入 failed 态，确保后续「获取资源」可通过 retrieveOnly 正常重新入队。
          throw new UnrecoverableError(forceError);
        }
        const data = readJobData();
        const updatedAt = new Date().toISOString();
        const terminalStatus = 'cancelled' as const;
        const providerJob: ProviderJob = {
          ...(data.providerJob ?? createProviderJobRecord(data.runId, data.provider)),
          status: terminalStatus,
          progress: videoWorkflow ? (data.providerJob?.progress ?? 0) : progress,
          payload: workflowProviderPayload(
            executionSnapshot.targetNodeId,
            data.providerJob?.payload,
            snapshotFingerprint,
          ),
          updatedAt,
        };
        let nextWorkflowState =
          data.workflowState ?? createInitialWorkflowState(executionSnapshot, providerJob);
        // 取消前仍处于执行中的节点必须有取消终态，否则界面会一直按运行中累计时间。
        const cancelledNodeIds = new Set(
          nextWorkflowState.nodes
            .filter((state) => state.status === 'running')
            .map((state) => state.nodeId),
        );
        if (activeNodeId) cancelledNodeIds.add(activeNodeId);
        for (const nodeId of cancelledNodeIds) {
          recordNodeTiming({ nodeId, finishedAt: updatedAt, outcome: terminalStatus });
        }
        const targetState = workflowNodeState(nextWorkflowState, executionSnapshot.targetNodeId);
        if (targetState) {
          nextWorkflowState = replaceWorkflowNodeState(nextWorkflowState, {
            ...targetState,
            status: terminalStatus,
            providerJob,
          });
        }
        let cancelledActiveProviderJob: ProviderJob | undefined;
        if (activeNodeId && activeNodeId !== executionSnapshot.targetNodeId) {
          const activeState = workflowNodeState(nextWorkflowState, activeNodeId);
          const currentActiveProviderJob =
            activeNodeProviderJob ??
            activeState?.providerJob ??
            createWorkflowProviderJobRecord(
              data.runId,
              executionSnapshot.targetNodeId,
              activeNodeId,
              data.provider,
            );
          cancelledActiveProviderJob = {
            ...currentActiveProviderJob,
            status: terminalStatus,
            progress: videoWorkflow ? currentActiveProviderJob.progress : progress,
            payload: workflowProviderPayload(
              activeNodeId,
              currentActiveProviderJob.payload,
              snapshotFingerprint,
            ),
            updatedAt,
          };
          nextWorkflowState = replaceWorkflowNodeState(nextWorkflowState, {
            ...(activeState ?? { nodeId: activeNodeId }),
            status: terminalStatus,
            providerJob: cancelledActiveProviderJob,
          });
        }
        await job.updateData({ ...data, providerJob, workflowState: nextWorkflowState });
        if (cancelledActiveProviderJob) await persistProviderJob(cancelledActiveProviderJob);
        await persistProviderJob(providerJob);
        await persistRun(
          terminalStatus,
          providerJob,
          undefined,
          undefined,
          false,
          flushNodeTimings(),
        );
        await job.updateProgress({
          status: terminalStatus,
          progress,
          updatedAt,
        } satisfies WorkerProgress);
        runLogger.info({ status: terminalStatus, progress }, 'run cancelled');
        finishRunSpan('ok', terminalStatus);
        return {
          status: terminalStatus,
          progress,
          providerJob,
        };
      };

      for (const [status, lifecycleProgress] of [
        ['preparing', 10],
        ['running', 45],
        ['processing', 80],
      ] as const) {
        const progress = videoWorkflow ? currentOverallProgress : lifecycleProgress;
        if (!(await update(status, progress))) {
          return markCancelled(progress);
        }
        await new Promise((resolve) => setTimeout(resolve, stepDelayMs));
      }

      if (await cancellationRequested()) {
        return markCancelled(currentOverallProgress);
      }

      const executionData = readJobData();
      const cancellationMonitor = startCancellationMonitor(
        cancellationRequested,
        cancellationPollMs,
      );
      const cancellationSignal = cancellationMonitor.controller.signal;
      let releaseActiveUpscaleUpload: (() => Promise<void>) | undefined;
      let activeProviderJob: ProviderJob | undefined;
      let activeArchiveFinalizationPending = false;
      let activeArchivePhase = false;
      try {
        assertWorkflowModelAliases(executionSnapshot);
        if (await refreshRetrieveOnly())
          assertRetrieveOnlyWorkflow(readJobData().workflowState ?? workflowState);
        for (let nodeIndex = 0; nodeIndex < executableNodes.length; nodeIndex += 1) {
          const node = executableNodes[nodeIndex];
          if (!node) continue;
          if (await refreshRetrieveOnly())
            assertRetrieveOnlyWorkflow(readJobData().workflowState ?? workflowState);
          const currentData = readJobData();
          let currentWorkflowState =
            currentData.workflowState ??
            createInitialWorkflowState(executionSnapshot, currentData.providerJob);
          const nodeState = workflowNodeState(currentWorkflowState, node.id);
          if (!nodeState) throw new Error(`workflow state is missing node: ${node.id}`);
          if (await cancellationRequested()) {
            return markCancelled(currentOverallProgress, node.id, nodeState.providerJob);
          }
          if (
            nodeState.status === 'succeeded' &&
            isCompletedWorkflowResultForNode(nodeState.result, node, executionSnapshot)
          ) {
            continue;
          }
          const terminalCreationError = terminalCreationErrors.get(node.id);
          if (terminalCreationError !== undefined) {
            activeNodeId = node.id;
            activeProviderJob = nodeState.providerJob;
            throw new UnrecoverableError(terminalCreationError);
          }
          const promptOptimizationOutputError = promptOptimizationOutputErrors.get(node.id);
          if (promptOptimizationOutputError !== undefined) {
            activeNodeId = node.id;
            activeProviderJob = nodeState.providerJob;
            throw new UnrecoverableError(promptOptimizationOutputError);
          }
          if (uncertainReversePromptNodes.has(node.id)) {
            if (executionSnapshot.promptOptimization)
              throw new Error('优化请求已发送或发送状态不确定，请在提示词优化窗口明确发起新的优化');
            throw new Error('反推请求已发送或发送状态不确定，请在反推提示词窗口明确发起新的分析');
          }
          if (unrecoverableDeliveryNodes.has(node.id)) {
            activeNodeId = node.id;
            activeProviderJob = nodeState.providerJob;
            const reason = nodeState.providerJob?.payload?.firstArchiveError;
            throw new Error(
              `节点 ${node.id} 已收到生成结果但无法恢复归档，等待核实；禁止重新生成${typeof reason === 'string' ? `。首次归档错误：${reason}` : ''}`,
            );
          }

          for (const edge of executionSnapshot.edges.filter(
            (candidate) => candidate.targetNodeId === node.id,
          )) {
            const source = executionSnapshot.nodes.find(
              (candidate) => candidate.id === edge.sourceNodeId,
            );
            if (source?.data.enabled === false) continue;
            if (
              workflowNodeState(currentWorkflowState, edge.sourceNodeId)?.status !== 'succeeded'
            ) {
              throw new Error(
                `workflow dependency ${edge.sourceNodeId} is not ready for ${node.id}`,
              );
            }
          }

          const nodeSnapshot = createNodeRunSnapshot(
            snapshotForProvider(executionSnapshot, currentData.provider),
            currentWorkflowState,
            node.id,
          );
          const nodeStartProgress = workflowProgressAt(nodeIndex, 0);
          currentOverallProgress = Math.max(currentOverallProgress, nodeStartProgress);
          const localProviderJob = createWorkflowProviderJobRecord(
            currentData.runId,
            executionSnapshot.targetNodeId,
            node.id,
            nodeProviderName(executionSnapshot, node.id, currentData.provider),
          );
          const existingNodeProviderJob = nodeState.providerJob;
          const stagedResult = stagedResults.get(node.id);
          const videoNode = node.data.mediaType === 'video';
          const existingProgress =
            videoNode && !existingNodeProviderJob?.platformJobId?.trim()
              ? 0
              : (existingNodeProviderJob?.progress ?? 0);
          const executionContract = executionSnapshot.executionBindings?.[node.id]?.contract;
          const image2proNode = isImage2proImageNode(executionSnapshot, node.id);
          const now = new Date().toISOString();
          const providerJob: ProviderJob = {
            ...localProviderJob,
            ...(existingNodeProviderJob?.platformJobId
              ? { platformJobId: existingNodeProviderJob.platformJobId }
              : {}),
            status: 'running',
            progress: videoWorkflow
              ? Math.min(99, existingProgress)
              : Math.max(nodeStartProgress, existingProgress),
            payload: workflowProviderPayload(
              node.id,
              {
                ...(existingNodeProviderJob?.payload ?? {}),
                ...(executionContract ? { contract: executionContract } : {}),
              },
              snapshotFingerprint,
            ),
            createdAt: existingNodeProviderJob?.createdAt ?? localProviderJob.createdAt,
            updatedAt: now,
          };
          activeNodeId = node.id;
          activeProviderJob = providerJob;
          activeArchiveFinalizationPending = false;
          activeArchivePhase = false;
          // 节点真正开始执行：开始时间只写一次，重放与轮询不会重置它；排队时间
          // 取自节点进入待执行状态的时刻。
          const queuedAt = queuedAtByNode.get(node.id);
          recordNodeTiming({
            nodeId: node.id,
            ...(queuedAt ? { queuedAt } : {}),
            startedAt: now,
          });
          currentWorkflowState = replaceWorkflowNodeState(currentWorkflowState, {
            nodeId: node.id,
            status: 'running',
            providerJob,
          });
          await job.updateData({
            ...currentData,
            workflowState: currentWorkflowState,
            ...(node.id === executionSnapshot.targetNodeId
              ? { providerJob }
              : { providerJob: currentData.providerJob }),
          });
          // This row carries the stable request identity used by synchronous
          // New API calls. Losing it before a paid request would make a retry
          // unable to prove idempotency, so this boundary is fail-closed.
          await persistProviderJobStrict(providerJob);
          await persistRun(
            'processing',
            providerJob,
            undefined,
            undefined,
            false,
            flushNodeTimings(),
          );

          if (legacyNewApiRecovery && !stagedResult) {
            const frozenLegacyContract = existingNodeProviderJob?.payload?.contract;
            if (
              node.data.mediaType !== 'video' ||
              !canResumeProviderJob(existingNodeProviderJob, {
                allowTerminalStatus: retrieveOnlyObserved,
              }) ||
              typeof frozenLegacyContract !== 'string' ||
              !frozenLegacyContract.trim()
            ) {
              throw new Error(
                `历史任务节点 ${node.id} 缺少可安全恢复的平台任务身份或冻结协议；禁止创建 Provider 请求`,
              );
            }
          }

          const provider: ProviderExecutor | undefined = stagedResult
            ? undefined
            : currentData.provider === 'newapi'
              ? await getNewApiProvider(
                  node.data.mediaType === 'video',
                  nodeSnapshot,
                  cancellationSignal,
                  executionContract,
                )
              : (options.provider ?? mockProvider);
          if (!stagedResult && !provider)
            throw new Error('New API provider is not configured for this worker');
          const assetResolver =
            stagedResult ||
            (nodeSnapshot.promptOptimization && (nodeSnapshot.promptMentions?.length ?? 0) === 0)
              ? undefined
              : options.assetReferenceResolver;
          // 已提交的视频任务只按已验证的平台 ID 继续查询；原素材水合与可访问性
          // 复核仅服务创建 POST，恢复时重复执行会让已付费任务因素材变化而无法收尾。
          const resumeSubmittedVideo =
            (node.data.mediaType === 'video' || isGlobalStoreNode(executionSnapshot, node.id)) &&
            canResumeProviderJob(existingNodeProviderJob, {
              allowTerminalStatus: retrieveOnlyObserved,
            });
          const resumeSubmittedImage2pro =
            image2proNode &&
            canResumeImage2proProviderJob(existingNodeProviderJob, retrieveOnlyObserved);
          const resumeSubmittedTask = resumeSubmittedVideo || resumeSubmittedImage2pro;
          const requestAssetResolver = resumeSubmittedTask ? undefined : assetResolver;
          const upscaleFiles =
            !stagedResult &&
            !resumeSubmittedTask &&
            currentData.provider === 'newapi' &&
            !isGlobalStoreNode(executionSnapshot, node.id) &&
            node.data.mediaType === 'video' &&
            isVideoUpscaleModel(nodeSnapshot.modelAlias)
              ? new Map<string, Blob>()
              : undefined;
          const temporaryFiles = upscaleFiles
            ? new VideoUpscaleTemporaryFiles(
                process.env.VIDEO_UPSCALE_TEMP_DIR?.trim() || undefined,
              )
            : undefined;
          if (upscaleFiles && temporaryFiles) {
            const release = await acquireVideoUpscaleUpload(cancellationSignal);
            let cleanup: Promise<void> | undefined;
            releaseActiveUpscaleUpload = () => {
              upscaleFiles.clear();
              cleanup ??= temporaryFiles
                .close()
                .catch(() => {
                  runLogger.warn({ workflowNodeId: node.id }, '视频超分临时文件清理失败');
                })
                .finally(release);
              return cleanup;
            };
            cancellationSignal.throwIfAborted();
          }
          const releaseNodeUpscaleUpload = releaseActiveUpscaleUpload;
          const versionedNodeSnapshot = assetResolver
            ? withWorkflowAssetVersions(nodeSnapshot, currentWorkflowState)
            : nodeSnapshot;
          const providerSnapshot = requestAssetResolver
            ? await requestAssetResolver.resolve(
                versionedNodeSnapshot,
                upscaleFiles
                  ? {
                      userId: currentData.userId,
                      upscaleFiles,
                      signal: cancellationSignal,
                      temporaryFiles,
                    }
                  : currentData.userId
                    ? { userId: currentData.userId }
                    : undefined,
              )
            : versionedNodeSnapshot;
          const resolvedMentions =
            requestAssetResolver && providerSnapshot.promptMentions?.length
              ? resolveProviderMentions(providerSnapshot, upscaleFiles)
              : undefined;
          const requestProviderJobId = workflowRequestProviderJobId(providerJob);
          const providerRequestJob =
            node.data.mediaType === 'video' || !requestProviderJobId
              ? providerJob
              : { ...providerJob, id: requestProviderJobId };
          activeRequestPrompts =
            stagedResult ||
            (image2proNode
              ? canResumeImage2proProviderJob(existingNodeProviderJob, retrieveOnlyObserved)
              : canResumeProviderJob(existingNodeProviderJob, {
                  allowTerminalStatus: retrieveOnlyObserved,
                }))
              ? storedRequestPromptIdentities(existingNodeProviderJob, node.id)
              : [];
          /** 在最终请求准备完成后领取发送身份；本地参数拒绝不得留下未知发送记录。 */
          const beginNodeSend = async () => {
            if (await refreshRetrieveOnly()) {
              assertRetrieveOnlyWorkflow(readJobData().workflowState ?? currentWorkflowState);
              if (!resumeSubmittedTask)
                throw new UnrecoverableError('只读获取禁止创建新的 Provider 请求');
            }
            const protectVideoSubmission =
              currentData.provider === 'newapi' &&
              (node.data.mediaType === 'video' || isGlobalStoreNode(executionSnapshot, node.id));
            if (protectVideoSubmission) videoSubmissionProtected = true;
            if (!runExecution) return;
            if (!resumeSubmittedTask && currentData.retryOf) {
              if (!runExecution.assertRetrySafe)
                throw new Error('缺少原请求发送证据核对；禁止重新生成');
              await runExecution.assertRetrySafe({
                runId: currentData.retryOf,
                nodeId: node.id,
                snapshot: executionSnapshot,
                ...(currentData.userId ? { userId: currentData.userId } : {}),
              });
            }
            // 已受理视频沿用原任务；权限修订只约束新的创建请求。
            if (!resumeSubmittedTask)
              await runExecution.authorizeNode(currentData.runId, node.id, executionSnapshot);
            await runExecution.beginSend({
              runId: currentData.runId,
              nodeId: node.id,
              attempt: currentData.attempt,
              requestIdentity: requestProviderJobId ?? providerRequestJob.id,
              ...(existingNodeProviderJob?.platformJobId
                ? { resumePlatformJobId: existingNodeProviderJob.platformJobId }
                : {}),
            });
            activeSendIntent = true;
            if (currentData.provider === 'newapi' && image2proNode && !resumeSubmittedImage2pro)
              image2proSubmissionProtected = true;
          };
          // 有持久化边界时，Provider 必须在真正发送前把最终请求文本交给 Worker
          // 落库；回调抛错会阻止本次请求，避免已发送但无法追溯。没有持久化适配器
          // 的本地运行（未配置 DATABASE_URL，例如 mock 或本地 newapi 调试）不传
          // 该回调，Provider 按其合同跳过记录：这是有意的兼容行为，不是留存失败。
          const captureRequestPrompt =
            !stagedResult && options.persistence
              ? async (record: RequestPromptRecord) => {
                  const parsed = requestPromptRecordSchema.safeParse(record);
                  if (!parsed.success) {
                    throw new Error(
                      `provider returned an invalid request prompt record for node ${node.id}`,
                    );
                  }
                  if (
                    parsed.data.nodeId !== node.id ||
                    parsed.data.runId !== currentData.runId ||
                    parsed.data.attempt !== currentData.attempt
                  ) {
                    throw new Error(
                      `request prompt record does not belong to workflow node ${node.id}`,
                    );
                  }
                  await persistRequestPromptRecordStrict(parsed.data);
                  activeRequestPrompts.push(requestPromptIdentitySchema.parse(parsed.data));
                  // 恢复异步任务时不会再次组装创建请求，因此必须在发送前保存原请求身份。
                  const retainedProviderJob: ProviderJob = {
                    ...(activeProviderJob ?? providerJob),
                    payload: workflowProviderPayload(
                      node.id,
                      {
                        ...((activeProviderJob ?? providerJob).payload ?? {}),
                        requestPromptRecords: activeRequestPrompts,
                      },
                      snapshotFingerprint,
                    ),
                  };
                  activeProviderJob = retainedProviderJob;
                  const retainedData = readJobData();
                  const retainedWorkflowState = replaceWorkflowNodeState(
                    retainedData.workflowState ?? currentWorkflowState,
                    { nodeId: node.id, status: 'running', providerJob: retainedProviderJob },
                  );
                  await job.updateData({
                    ...retainedData,
                    workflowState: retainedWorkflowState,
                    ...(node.id === executionSnapshot.targetNodeId
                      ? { providerJob: retainedProviderJob }
                      : {}),
                  });
                  await persistProviderJobStrict(retainedProviderJob);
                  // 提示词落库期间资源可能已撤销；发送前只复核权限与归档，不重复读取内容。
                  await requestAssetResolver?.assertAccessible?.(
                    providerSnapshot,
                    currentData.userId ? { userId: currentData.userId } : undefined,
                  );
                  await beginNodeSend();
                }
              : undefined;
          if (!stagedResult)
            recordNodeTiming({ nodeId: node.id, requestStartedAt: new Date().toISOString() });
          await persistRun(
            'processing',
            activeProviderJob ?? providerJob,
            undefined,
            undefined,
            false,
            flushNodeTimings(),
          );
          await requestAssetResolver?.assertAccessible?.(
            providerSnapshot,
            currentData.userId ? { userId: currentData.userId } : undefined,
          );
          if (await cancellationRequested())
            return markCancelled(currentOverallProgress, node.id, activeProviderJob);
          if (!stagedResult && (!captureRequestPrompt || resumeSubmittedTask))
            await beginNodeSend();
          const resumeOnly =
            !stagedResult && ((await refreshRetrieveOnly()) || resumeSubmittedImage2pro);
          if (resumeOnly)
            assertRetrieveOnlyWorkflow(readJobData().workflowState ?? currentWorkflowState);
          const publishNodeProgress = async (
            nodeProgress: number,
            updatedAt: string,
            videoProgressChanged = false,
          ) => {
            const progress = Math.max(
              currentOverallProgress,
              workflowProgressAt(nodeIndex, nodeProgress),
            );
            if (videoWorkflow && progress === currentOverallProgress && !videoProgressChanged)
              return;
            await job.updateProgress({
              status: 'processing',
              progress,
              updatedAt,
            } satisfies WorkerProgress);
            currentOverallProgress = progress;
          };
          const returned =
            stagedResult?.execution ??
            (await executeProviderWithCancellation(
              provider!,
              {
                snapshot: providerSnapshot,
                // 只有目标图片节点有多图落点；中间节点继续遵守单输出合同。
                acceptImageBatch:
                  node.id === executionSnapshot.targetNodeId && node.data.mediaType === 'image',
                ...(resolvedMentions?.length ? { resolvedMentions } : {}),
                ...(upscaleFiles ? { upscaleFiles } : {}),
                providerJob: providerRequestJob,
                signal: cancellationSignal,
                ...(resumeOnly ? { resumeOnly: true } : {}),
                ...(captureRequestPrompt
                  ? {
                      onRequestPrompt: captureRequestPrompt,
                      runId: currentData.runId,
                      attempt: currentData.attempt,
                    }
                  : {}),
                onProviderJob: async (update) => {
                  // 先启动清理，同时写入已受理的平台任务号，避免文件系统延迟阻断回执持久化。
                  const uploadCleanup = update.platformJobId?.trim()
                    ? releaseNodeUpscaleUpload?.()
                    : undefined;
                  if (
                    cancellationSignal.aborted &&
                    node.data.mediaType !== 'video' &&
                    !isGlobalStoreNode(executionSnapshot, node.id)
                  )
                    return;
                  if (cancellationFinalized) {
                    // 只有发送前取消才能来到这里；绝不把迟到的上游身份用于用户取消退款。
                    return;
                  }
                  const callbackData = readJobData();
                  let callbackWorkflowState =
                    callbackData.workflowState ??
                    createInitialWorkflowState(executionSnapshot, callbackData.providerJob);
                  const callbackState = workflowNodeState(callbackWorkflowState, node.id);
                  const currentNodeProviderJob = callbackState?.providerJob ?? providerJob;
                  const { payload: rawPayload, ...safeUpdate } = update;
                  const updateProgress =
                    typeof update.progress === 'number' && Number.isFinite(update.progress)
                      ? Math.max(0, Math.min(maxNodeProgress, Math.round(update.progress)))
                      : currentNodeProviderJob.progress;
                  const merged: ProviderJob = {
                    ...currentNodeProviderJob,
                    ...safeUpdate,
                    // Local identity belongs to this workflow node; providers
                    // may only change their external task fields.
                    id: currentNodeProviderJob.id,
                    provider: currentNodeProviderJob.provider,
                    createdAt: currentNodeProviderJob.createdAt,
                    status: update.status ?? currentNodeProviderJob.status,
                    progress:
                      videoNode &&
                      !update.platformJobId?.trim() &&
                      !currentNodeProviderJob.platformJobId?.trim()
                        ? 0
                        : Math.max(currentNodeProviderJob.progress, updateProgress),
                    payload: workflowProviderPayload(
                      node.id,
                      rawPayload === undefined
                        ? currentNodeProviderJob.payload
                        : {
                            ...(currentNodeProviderJob.payload ?? {}),
                            ...rawPayload,
                            ...(executionContract ? { contract: executionContract } : {}),
                            requestPromptRecords: activeRequestPrompts,
                            ...(workflowRequestProviderJobId(currentNodeProviderJob)
                              ? {
                                  requestProviderJobId:
                                    workflowRequestProviderJobId(currentNodeProviderJob),
                                }
                              : {}),
                          },
                      snapshotFingerprint,
                    ),
                    updatedAt: new Date().toISOString(),
                  };
                  const callbackNodeStatus =
                    merged.status === 'failed'
                      ? 'failed'
                      : merged.status === 'cancelled'
                        ? 'cancelled'
                        : 'running';
                  if (callbackNodeStatus !== 'running') {
                    // 供应商回调已经把节点带到终态：终态时间与标签只在这里写一次。
                    recordNodeTiming({
                      nodeId: node.id,
                      finishedAt: merged.updatedAt,
                      outcome: callbackNodeStatus,
                    });
                  }
                  callbackWorkflowState = replaceWorkflowNodeState(callbackWorkflowState, {
                    nodeId: node.id,
                    status: callbackNodeStatus,
                    providerJob: merged,
                  });
                  activeProviderJob = merged;
                  await job.updateData({
                    ...callbackData,
                    workflowState: callbackWorkflowState,
                    ...(node.id === executionSnapshot.targetNodeId
                      ? { providerJob: merged }
                      : { providerJob: callbackData.providerJob }),
                  });
                  await persistProviderJobStrict(merged);
                  if (uploadCleanup) await uploadCleanup;
                  if (
                    image2proNode &&
                    merged.payload?.contract === IMAGE2PRO_IMAGE_TASK_CONTRACT &&
                    merged.platformJobId?.trim()
                  )
                    image2proSubmissionProtected = false;
                  if (merged.platformJobId)
                    await runExecution?.finishSend({
                      runId: currentData.runId,
                      nodeId: node.id,
                      attempt: currentData.attempt,
                      status: 'sent',
                      platformJobId: merged.platformJobId,
                    });
                  // 上游视频受理后取消被锁住；此分支只兼容非视频 Provider 的协作取消。
                  if (cancellationSignal.aborted) {
                    Object.assign(providerJob, merged);
                    return;
                  }
                  await persistRun(
                    node.data.mediaType === 'video'
                      ? 'processing'
                      : merged.status === 'failed'
                        ? 'failed'
                        : merged.status === 'cancelled'
                          ? 'cancelled'
                          : 'processing',
                    merged,
                    undefined,
                    undefined,
                    false,
                    flushNodeTimings(),
                  );
                  const previousVideoProgress = sanitizeVideoProgress(
                    currentNodeProviderJob.payload?.videoProgress,
                  );
                  Object.assign(providerJob, merged);
                  if (videoWorkflow) {
                    const videoProgress = sanitizeVideoProgress(merged.payload?.videoProgress);
                    const videoProgressChanged =
                      previousVideoProgress?.stage !== videoProgress?.stage ||
                      previousVideoProgress?.percent !== videoProgress?.percent;
                    try {
                      await publishNodeProgress(
                        merged.progress,
                        merged.updatedAt,
                        videoProgressChanged,
                      );
                    } catch {
                      runLogger.warn('供应商进度未同步到队列，继续保留已持久化的任务状态');
                    }
                  }
                },
                reportProgress: async (progress) => {
                  if (cancellationSignal.aborted || !Number.isFinite(progress)) return;
                  const providerProgress = Math.max(
                    0,
                    Math.min(maxNodeProgress, Math.round(progress)),
                  );
                  const progressData = readJobData();
                  let progressWorkflowState =
                    progressData.workflowState ??
                    createInitialWorkflowState(executionSnapshot, progressData.providerJob);
                  const progressState = workflowNodeState(progressWorkflowState, node.id);
                  const currentNodeProviderJob = progressState?.providerJob ?? providerJob;
                  if (
                    videoNode &&
                    currentData.provider === 'newapi' &&
                    !currentNodeProviderJob.platformJobId?.trim()
                  )
                    return;
                  const progressedProviderJob: ProviderJob = {
                    ...currentNodeProviderJob,
                    progress: Math.max(
                      currentNodeProviderJob.progress,
                      videoWorkflow
                        ? providerProgress
                        : workflowProgressAt(nodeIndex, providerProgress),
                    ),
                    payload: workflowProviderPayload(
                      node.id,
                      currentNodeProviderJob.payload,
                      snapshotFingerprint,
                    ),
                    updatedAt: new Date().toISOString(),
                  };
                  activeProviderJob = progressedProviderJob;
                  Object.assign(providerJob, progressedProviderJob);
                  progressWorkflowState = replaceWorkflowNodeState(progressWorkflowState, {
                    ...(progressState ?? { nodeId: node.id }),
                    status:
                      progressState?.status === 'failed' || progressState?.status === 'cancelled'
                        ? progressState.status
                        : 'running',
                    providerJob: progressedProviderJob,
                  });
                  await job.updateData({
                    ...progressData,
                    workflowState: progressWorkflowState,
                    ...(node.id === executionSnapshot.targetNodeId
                      ? { providerJob: progressedProviderJob }
                      : { providerJob: progressData.providerJob }),
                  });
                  await publishNodeProgress(
                    videoWorkflow ? progressedProviderJob.progress : providerProgress,
                    progressedProviderJob.updatedAt,
                  );
                  await persistProviderJob(progressedProviderJob);
                  await persistRun('processing', progressedProviderJob);
                },
              },
              cancellationSignal,
              currentData.provider === 'newapi' && node.data.mediaType === 'video',
            ));
          if (releaseNodeUpscaleUpload) await releaseNodeUpscaleUpload();
          releaseActiveUpscaleUpload = undefined;
          const execution = 'result' in returned ? returned : { result: returned };

          // 先留存脱敏响应回执和供应商 usage 元数据，取消、校验或归档失败均可按原身份恢复。
          const rawProviderMetadata: Partial<ProviderJob> = execution.providerJob ?? {};
          const { payload: rawProviderMetadataPayload, ...providerMetadata } = rawProviderMetadata;
          const safeProviderMetadataPayload = rawProviderMetadataPayload
            ? sanitizeProviderJobPayload(rawProviderMetadataPayload)
            : undefined;
          const safeUsage = execution.usage?.metadata
            ? sanitizeProviderJobPayload({ usage: execution.usage.metadata })
            : undefined;
          let executionProviderJob: ProviderJob = {
            ...(activeProviderJob ?? providerJob),
            ...providerMetadata,
            id: providerJob.id,
            provider: providerJob.provider,
            status: 'running',
            progress: Math.min(
              maxNodeProgress,
              Math.max(
                activeProviderJob?.progress ?? providerJob.progress,
                providerMetadata.progress ?? 0,
              ),
            ),
            payload: workflowProviderPayload(
              node.id,
              {
                ...((activeProviderJob ?? providerJob).payload ?? {}),
                ...(safeProviderMetadataPayload ?? {}),
                ...(safeUsage ?? {}),
                ...(executionContract ? { contract: executionContract } : {}),
                deliveryState: 'received',
                ...(resultStagingStore
                  ? {
                      resultStagingRunId: stagedResult?.identity.runId ?? currentData.runId,
                      resultStagingAttempt:
                        stagedResult?.execution.providerJob?.payload?.resultStagingAttempt ??
                        currentData.attempt,
                    }
                  : {}),
                requestPromptRecords: activeRequestPrompts,
                ...(requestProviderJobId ? { requestProviderJobId } : {}),
              },
              snapshotFingerprint,
            ),
            createdAt: providerJob.createdAt,
            updatedAt: new Date().toISOString(),
          };
          activeProviderJob = executionProviderJob;
          const stagingIdentity: ResultStagingIdentity = stagedResult?.identity ?? {
            runId: currentData.runId,
            ...(currentData.userId ? { userId: currentData.userId } : {}),
            projectId: executionSnapshot.projectId,
            nodeId: node.id,
            snapshotFingerprint,
            requestProviderJobId: requestProviderJobId ?? providerJob.id,
          };
          // 收到输出后先保护原结果，再落库回执；任何后续失败都不能再次创建生成请求。
          if (resultStagingStore && execution.output && !stagedResult) {
            await resultStagingStore.save(stagingIdentity, {
              ...execution,
              providerJob: executionProviderJob,
            });
          }
          if (!stagedResult) {
            await runExecution?.finishSend({
              runId: currentData.runId,
              nodeId: node.id,
              attempt: currentData.attempt,
              status: 'sent',
              ...(execution.providerJob?.platformJobId
                ? { platformJobId: execution.providerJob.platformJobId }
                : {}),
            });
            activeSendIntent = false;
          }
          const videoPreview =
            node.id === executionSnapshot.targetNodeId && node.data.mediaType === 'video'
              ? { attempt: currentData.attempt, archiveId: randomUUID() }
              : undefined;
          const latestData = readJobData();
          let latestWorkflowState =
            latestData.workflowState ??
            createInitialWorkflowState(executionSnapshot, latestData.providerJob);
          latestWorkflowState = replaceWorkflowNodeState(latestWorkflowState, {
            nodeId: node.id,
            status: 'running',
            providerJob: executionProviderJob,
          });
          await job.updateData({
            ...latestData,
            workflowState: latestWorkflowState,
            providerJob: videoPreview
              ? {
                  ...executionProviderJob,
                  payload: {
                    ...executionProviderJob.payload,
                    videoPreviewArchiveId: videoPreview.archiveId,
                  },
                }
              : node.id === executionSnapshot.targetNodeId
                ? executionProviderJob
                : latestData.providerJob,
          });
          await persistProviderJobStrict(executionProviderJob);

          // 供应商调用已经返回：本次请求确定为已发送，请求阶段到此结束。该结论
          // 与随后的取消判断无关，因此先如实写入发送终态。
          for (const prompt of activeRequestPrompts) {
            await recordRequestPromptOutcome(prompt, 'sent');
          }
          if (!stagedResult)
            recordNodeTiming({ nodeId: node.id, requestFinishedAt: new Date().toISOString() });
          await persistRun(
            'processing',
            activeProviderJob ?? providerJob,
            undefined,
            undefined,
            false,
            flushNodeTimings(),
          );
          // Provider calls can outlive cancellation requests. Never archive a
          // late response over a cancelled workflow.
          if (await cancellationRequested()) {
            throw workerCancellationError();
          }
          activeArchivePhase = true;
          const executionResult = runResultSchema.parse({
            ...execution.result,
            ...(provider === mockProvider ? { simulated: true } : {}),
          });
          if (
            executionResult.targetNodeId !== node.id ||
            executionResult.mediaType !== node.data.mediaType
          ) {
            throw new Error(`provider returned a result for the wrong workflow node: ${node.id}`);
          }
          const additionalImages = execution.additionalImages;
          const primaryImageIsGrid = execution.primaryImageIsGrid === true;
          const minAdditionalImages = primaryImageIsGrid ? 2 : 1;
          const maxAdditionalImages = primaryImageIsGrid ? 4 : 3;
          if (
            (primaryImageIsGrid && !additionalImages) ||
            (additionalImages !== undefined &&
              (executionResult.mediaType !== 'image' ||
                node.id !== executionSnapshot.targetNodeId ||
                !Array.isArray(additionalImages) ||
                additionalImages.length < minAdditionalImages ||
                additionalImages.length > maxAdditionalImages))
          )
            throw new Error('图片批次与当前目标不匹配');
          const effectiveOutput =
            executionSnapshot.promptOptimization && currentData.provider === 'mock'
              ? {
                  kind: 'text' as const,
                  mediaType: 'text' as const,
                  text: createMockPromptOptimizationOutput(
                    executionSnapshot.promptOptimization.input,
                  ),
                  mimeType: 'text/plain',
                }
              : (execution.output ??
                (provider === mockProvider ? createMockWorkerOutput(providerSnapshot) : undefined));
          let output = effectiveOutput
            ? normalizeProviderOutput(effectiveOutput, executionResult.mediaType)
            : undefined;
          let archiveInput = output
            ? providerOutputToArchiveInput(output, executionResult.mediaType)
            : undefined;
          /**
           * 受保护的视频内容地址需要 Provider 凭据：归档器流式下载时附上 Bearer。
           * 请求头只在本次归档调用内使用，不写入任何持久记录。
           */
          const addArchiveContentHeaders = async (
            currentArchiveInput: ResultAssetArchiveInput | undefined,
            currentOutput: ProviderOutput | undefined,
          ): Promise<ResultAssetArchiveInput | undefined> => {
            if (
              !currentArchiveInput ||
              !currentOutput ||
              currentOutput.kind !== 'url' ||
              node.data.mediaType !== 'video' ||
              currentData.provider !== 'newapi'
            ) {
              return currentArchiveInput;
            }
            let headerProvider = provider;
            if (!headerProvider) {
              try {
                headerProvider = await getNewApiProvider(
                  true,
                  nodeSnapshot,
                  cancellationSignal,
                  executionContract,
                );
              } catch {
                headerProvider = undefined;
              }
            }
            const headers = headerProvider?.archiveContentHeaders?.(currentOutput.url);
            return headers
              ? { ...currentArchiveInput, contentHeaders: headers }
              : currentArchiveInput;
          };
          archiveInput = await addArchiveContentHeaders(archiveInput, output);
          if (!output || !archiveInput) {
            throw new Error(`provider returned no archivable output for workflow node ${node.id}`);
          }
          const reversePrompt = executionSnapshot.reversePrompt
            ? parseReversePromptOutput(
                output.kind === 'text' ? output.text : '',
                executionSnapshot.reversePrompt?.purpose,
              )
            : undefined;
          const promptOptimization = executionSnapshot.promptOptimization
            ? parsePromptOptimizationOutput(
                output.kind === 'text' ? output.text : '',
                executionSnapshot.promptOptimization.input,
              )
            : undefined;
          const independent = Boolean(reversePrompt || promptOptimization);
          if (!independent && !options.resultArchiver) {
            throw new Error(`result archiver is required for workflow node ${node.id}`);
          }
          // 供应商已返回、结果尚未落存储：目标节点单独标记归档阶段，
          // 让界面在生成完成到资产可用之间显示“归档中”而不是停在“处理中”。
          if (videoPreview) {
            try {
              await job.updateProgress({
                status: 'archiving',
                progress: currentOverallProgress,
                updatedAt: new Date().toISOString(),
              } satisfies WorkerProgress);
            } catch {
              runLogger.warn('归档阶段未同步到队列，继续归档原件');
            }
          }
          if (node.id === executionSnapshot.targetNodeId) {
            await persistRun('archiving', executionProviderJob);
          } else {
            await persistRun('processing', executionProviderJob);
          }
          /** 只重试原输出归档；恢复 URL 不改变资产键、供应商回执和请求提示词身份。 */
          const archiveKey = createArchiveKey(
            executionSnapshot,
            node.id,
            requestProviderJobId,
            executionProviderJob,
          );
          const archiveCurrentOutput = (imageIndex = 0) =>
            executeWithCancellation(
              () =>
                options.resultArchiver!({
                  runId: currentData.runId,
                  ...(videoPreview ? { videoPreview } : {}),
                  ...(currentData.userId ? { userId: currentData.userId } : {}),
                  snapshot: nodeSnapshot,
                  result: executionResult,
                  providerJob: executionProviderJob,
                  output,
                  archiveInput,
                  signal: cancellationSignal,
                  // 首图沿用既有归档身份；恢复任意一张都不会生成第二份资产。
                  archiveKey: imageIndex === 0 ? archiveKey : `${archiveKey}:image:${imageIndex}`,
                }),
              cancellationSignal,
            );
          let asset: Awaited<ReturnType<ResultAssetArchiver>>;
          if (!independent) {
            try {
              asset = await archiveCurrentOutput();
            } catch (error) {
              // 只允许过期/不可取的视频 URL 触发一次原任务查询，安全检查或存储错误不重试。
              const frozenContract = executionProviderJob.payload?.contract;
              if (
                !(error instanceof ResultUrlUnavailableError) ||
                output.kind !== 'url' ||
                node.data.mediaType !== 'video' ||
                currentData.provider !== 'newapi' ||
                !executionProviderJob.platformJobId ||
                !isNewApiVideoContract(frozenContract)
              )
                throw error;
              if (await cancellationRequested()) throw workerCancellationError();
              executionProviderJob = {
                ...executionProviderJob,
                payload: {
                  ...executionProviderJob.payload,
                  firstArchiveError:
                    executionProviderJob.payload?.firstArchiveError ?? safeArchiveError(error),
                },
              };
              activeProviderJob = executionProviderJob;
              const recoveryProvider =
                provider ??
                (await getNewApiProvider(true, nodeSnapshot, cancellationSignal, frozenContract));
              if (!recoveryProvider) throw new Error('原视频结果缺少只读恢复执行器；禁止重新生成');
              const refreshed = await executeProviderWithCancellation(
                recoveryProvider,
                {
                  snapshot: nodeSnapshot,
                  providerJob: executionProviderJob,
                  signal: cancellationSignal,
                  resumeOnly: true,
                },
                cancellationSignal,
              );
              if (
                !('result' in refreshed) ||
                refreshed.result.targetNodeId !== node.id ||
                refreshed.result.mediaType !== 'video' ||
                refreshed.providerJob?.provider !== 'newapi' ||
                refreshed.providerJob.platformJobId !== executionProviderJob.platformJobId ||
                refreshed.providerJob.payload?.contract !== frozenContract
              ) {
                throw new Error('原视频只读恢复返回不匹配的任务身份；禁止重新生成');
              }
              output = normalizeProviderOutput(refreshed.output, 'video');
              archiveInput = output ? providerOutputToArchiveInput(output, 'video') : undefined;
              archiveInput = await addArchiveContentHeaders(archiveInput, output);
              if (!output || !archiveInput) throw new Error('原视频只读恢复未返回可归档内容');
              if (await cancellationRequested()) throw workerCancellationError();
              asset = await archiveCurrentOutput();
            }
          }
          if (await cancellationRequested()) {
            throw workerCancellationError();
          }
          if (!independent && (!asset || !asset.version)) {
            throw new Error(`result archiver did not return a versioned asset for ${node.id}`);
          }
          // 串行复用单图的下载、媒体校验和取消边界。全部成功后才发布整组结果。
          let imageAssets: RunResult['imageAssets'];
          if (additionalImages && asset?.version) {
            imageAssets = primaryImageIsGrid
              ? []
              : [{ assetId: asset.assetId, version: asset.version, mimeType: asset.mimeType }];
            for (const [index, image] of additionalImages.entries()) {
              if (await cancellationRequested()) throw workerCancellationError();
              output = normalizeProviderOutput(image, 'image');
              archiveInput = output && providerOutputToArchiveInput(output, 'image');
              if (!output || !archiveInput) throw new Error('图片批次存在无效输出');
              const next = await archiveCurrentOutput(index + 1);
              if (
                !next?.version ||
                next.assetId === asset.assetId ||
                imageAssets.some((item) => item.assetId === next.assetId)
              )
                throw new Error('图片批次归档缺少独立的版本资产');
              imageAssets.push({
                assetId: next.assetId,
                version: next.version,
                mimeType: next.mimeType,
              });
            }
            if (await cancellationRequested()) throw workerCancellationError();
          }
          activeArchivePhase = false;
          const completedAt = new Date().toISOString();
          const { finalFrame, ...resultAsset } = (asset ?? {}) as RunResultAsset & {
            finalFrame?: RunResult['finalFrame'];
          };
          const archivedResult = {
            ...executionResult,
            ...(reversePrompt ? { asset: undefined, reversePrompt } : {}),
            ...(promptOptimization
              ? {
                  asset: undefined,
                  finalFrame: undefined,
                  promptOptimization,
                  ...(currentData.provider === 'mock' ? { simulated: true } : {}),
                }
              : {}),
            ...(asset ? { asset: resultAsset.assetId ? resultAsset : asset } : {}),
            ...(imageAssets ? { imageAssets } : {}),
            ...(finalFrame ? { finalFrame } : {}),
          } satisfies RunResult;
          const safeArchivedResult = sanitizeProviderJobPayload({ result: archivedResult })?.result;
          // 先保留已归档结果、原请求身份和供应商元数据；后续补写失败只恢复原结果。
          let archivedProviderJob: ProviderJob = {
            ...executionProviderJob,
            payload: workflowProviderPayload(
              node.id,
              {
                ...(executionProviderJob.payload ?? {}),
                ...(safeArchivedResult ? { result: safeArchivedResult } : {}),
                deliveryState: 'archived',
                requestPromptRecords: activeRequestPrompts,
              },
              snapshotFingerprint,
            ),
          };
          activeProviderJob = archivedProviderJob;
          activeArchiveFinalizationPending = true;
          const archivedData = readJobData();
          await job.updateData({
            ...archivedData,
            workflowState: replaceWorkflowNodeState(
              archivedData.workflowState ?? latestWorkflowState,
              {
                nodeId: node.id,
                status: 'running',
                providerJob: archivedProviderJob,
                result: archivedResult,
              },
            ),
            ...(node.id === executionSnapshot.targetNodeId
              ? { providerJob: archivedProviderJob }
              : {}),
          });
          await persistProviderJobStrict(archivedProviderJob);
          activeProviderJob = archivedProviderJob;
          for (const prompt of asset?.version ? activeRequestPrompts : []) {
            await bindRequestPromptResultStrict(prompt, {
              assetId: asset!.assetId,
              assetVersion: asset!.version!,
            });
          }
          const completedProviderJob: ProviderJob = {
            ...archivedProviderJob,
            status: 'succeeded',
            progress: 100,
            updatedAt: completedAt,
          };
          activeProviderJob = completedProviderJob;
          const completedData = readJobData();
          let completedWorkflowState =
            completedData.workflowState ??
            createInitialWorkflowState(executionSnapshot, completedData.providerJob);
          completedWorkflowState = replaceWorkflowNodeState(completedWorkflowState, {
            nodeId: node.id,
            status: 'succeeded',
            providerJob: completedProviderJob,
            result: archivedResult,
          });
          await job.updateData({
            ...completedData,
            workflowState: completedWorkflowState,
            ...(node.id === executionSnapshot.targetNodeId
              ? { providerJob: completedProviderJob }
              : { providerJob: completedData.providerJob }),
          });
          await persistProviderJob(completedProviderJob);
          recordNodeTiming({ nodeId: node.id, finishedAt: completedAt, outcome: 'succeeded' });
          await persistRun(
            'processing',
            completedProviderJob,
            undefined,
            undefined,
            false,
            flushNodeTimings(),
          );
          currentOverallProgress = Math.max(
            currentOverallProgress,
            workflowProgressAt(nodeIndex, 100),
          );
          await job.updateProgress({
            status: 'processing',
            progress: currentOverallProgress,
            updatedAt: completedAt,
          } satisfies WorkerProgress);
          runLogger.info(
            { status: 'succeeded', workflowNodeId: node.id, progress: currentOverallProgress },
            'workflow node succeeded',
          );
          activeArchiveFinalizationPending = false;
          if (resultStagingStore) {
            try {
              await resultStagingStore.remove(stagingIdentity);
            } catch {
              // 资产已持久化，清理故障不回滚成功结果；密文由固定 TTL 兜底过期。
              runLogger.warn({ workflowNodeId: node.id }, '已归档结果暂存清理失败，等待到期清理');
            }
          }
        }

        const completedData = readJobData();
        let completedWorkflowState =
          completedData.workflowState ??
          createInitialWorkflowState(executionSnapshot, completedData.providerJob);
        const finalResult = workflowFinalResult(
          completedWorkflowState,
          executionSnapshot.targetNodeId,
        );
        if (!finalResult) throw new Error('workflow target completed without a result');
        const finalTarget = executionSnapshot.nodes.find(
          (node) => node.id === executionSnapshot.targetNodeId,
        );
        if (
          !finalTarget ||
          (finalTarget.data.mode !== 'source' &&
            !isCompletedWorkflowResultForNode(finalResult, finalTarget, executionSnapshot))
        ) {
          throw new Error('workflow target completed without a versioned result asset');
        }
        const targetState = workflowNodeState(
          completedWorkflowState,
          executionSnapshot.targetNodeId,
        );
        const finalProviderJobBase =
          targetState?.providerJob ?? completedData.providerJob ?? initialProviderJob;
        const safeFinalResult = sanitizeProviderJobPayload({ result: finalResult })?.result;
        const finalProviderJob: ProviderJob = {
          ...finalProviderJobBase,
          status: 'succeeded',
          progress: 100,
          payload: workflowProviderPayload(
            executionSnapshot.targetNodeId,
            {
              ...(finalProviderJobBase.payload ?? {}),
              ...(safeFinalResult ? { result: safeFinalResult } : {}),
            },
            snapshotFingerprint,
          ),
          updatedAt: new Date().toISOString(),
        };
        if (targetState) {
          completedWorkflowState = replaceWorkflowNodeState(completedWorkflowState, {
            ...targetState,
            status: 'succeeded',
            providerJob: finalProviderJob,
            result: finalResult,
          });
        }
        await job.updateData({
          ...completedData,
          providerJob: finalProviderJob,
          workflowState: completedWorkflowState,
        });
        await persistProviderJob(finalProviderJob);
        if (!videoWorkflow) {
          await job.updateProgress({
            status: 'processing',
            progress: 100,
            updatedAt: finalProviderJob.updatedAt,
          } satisfies WorkerProgress);
        }
        // A successful result is externally visible only after its final run
        // state and result have been durably persisted.
        await persistRun('succeeded', finalProviderJob, finalResult, undefined, true);
        runLogger.info({ status: 'succeeded', progress: 100 }, 'run succeeded');
        finishRunSpan('ok', 'succeeded');
        // 队列返回值只是读取端信封：`null` 或缺失的可选字段会让读取端的 zod
        // 合同校验失败。运行状态此时已经落库，因此这里只做归一化与自检，绝不
        // 因为信封不合格把一次成功的运行改写成失败。
        const envelope = normalizeRunResultEnvelope({
          status: 'succeeded',
          progress: 100,
          providerJob: finalProviderJob,
          result: {
            ...finalResult,
            providerJob: finalProviderJob,
          },
        });
        const envelopeCheck = runJobResultSchema.safeParse(envelope);
        if (!envelopeCheck.success) {
          runLogger.warn(
            {
              issues: envelopeCheck.error.issues.map((issue) => ({
                path: issue.path.join('.'),
                message: issue.message,
              })),
            },
            'run result envelope failed validation',
          );
        }
        return envelope;
      } catch (rawError) {
        if (releaseActiveUpscaleUpload) await releaseActiveUpscaleUpload();
        if (forceInterruptedObserved) {
          const forceError =
            '已手动强行中断；上游任务不会被取消或自动退款，若上游后续完成可点击「获取资源」找回';
          runLogger.info({ status: 'failed' }, 'worker exited cleanly after manual force interrupt');
          finishRunSpan('error', 'failed');
          throw rawError instanceof UnrecoverableError
            ? rawError
            : new UnrecoverableError(forceError);
        }
        if (activeProviderJob)
          activeProviderJob = attachProviderErrorMetadata(activeProviderJob, rawError);
        // Skill 输出已经收到但不符合输出合同；这不是归档失败，也不能通过
        // 重放同一份暂存结果修复。先记录错误类型，再做脱敏，避免错误对象
        // 被包装后无法终止 BullMQ 的无意义重试。
        const promptOptimizationOutputError = rawError instanceof PromptOptimizationOutputError;
        // 图片响应无法解析时重投不能恢复同步输出；保留首个错误及请求身份。
        // 已收到或归档的结果仍走本地恢复流程，不受 Provider 的重试标记影响。
        const terminalImageFailure =
          rawError instanceof NewApiProviderError &&
          !rawError.retryable &&
          (rawError.code === 'PROVIDER_IMAGE_OUTPUT_MISSING' ||
            rawError.code?.startsWith('PROVIDER_OUTPUT_') === true) &&
          executionSnapshot.nodes.find((node) => node.id === activeNodeId)?.data.mediaType ===
            'image' &&
          !activeProviderJob?.platformJobId &&
          activeProviderJob?.payload?.deliveryState !== 'received' &&
          activeProviderJob?.payload?.deliveryState !== 'archived';
        let error = redactTransientAssetData(rawError);
        const unrecoverableCreation =
          activeSendIntent &&
          !activeProviderJob?.platformJobId &&
          activeProviderJob?.payload?.deliveryState !== 'received' &&
          activeProviderJob?.payload?.deliveryState !== 'archived';
        const creationSendStatus = requestPromptSendStatusForFailure(rawError);
        const rejectedCreation = unrecoverableCreation && creationSendStatus === 'failed';
        // 图片 POST 送达未知时重投无法取回同步响应，发送栅栏也禁止再次创建。
        // 终止队列重试并持久化原错；unknown 发送终态继续阻止新 Run 重发。
        const terminalImageCreationFailure =
          unrecoverableCreation &&
          executionSnapshot.nodes.find((node) => node.id === activeNodeId)?.data.mediaType ===
            'image';
        // 视频创建 POST 的 5xx、超时或 VIDEO_SUBMISSION_UNKNOWN 都表示请求可能
        // 已被上游受理。发送终态必须保留为 unknown，并在首次失败后终止 BullMQ
        // 自动重试；明确 4xx 拒绝仍由 rejectedCreation 记录为 failed，允许新 Run。
        const terminalVideoCreationFailure =
          unrecoverableCreation &&
          creationSendStatus === 'unknown' &&
          initialData.provider === 'newapi' &&
          executionSnapshot.nodes.find((node) => node.id === activeNodeId)?.data.mediaType ===
            'video';
        if (
          !promptOptimizationOutputError &&
          activeArchivePhase &&
          activeProviderJob?.payload?.deliveryState === 'received'
        ) {
          // BullMQ 的 attemptsMade 是已完成次数：首次执行为 0，展示时换算成 1-based 次数。
          const archiveAttempt = Math.max(1, (job.attemptsMade ?? 0) + 1);
          const lastArchiveError = safeArchiveError(error);
          const previousFirstError = activeProviderJob.payload.firstArchiveError;
          const firstArchiveError =
            typeof previousFirstError === 'string' && previousFirstError.length > 0
              ? previousFirstError
              : lastArchiveError;
          const archiveStage = describeArchiveFailureStage(error);
          activeProviderJob = {
            ...activeProviderJob,
            payload: {
              ...activeProviderJob.payload,
              firstArchiveError,
              lastArchiveError,
              archiveAttempt,
              archiveStage,
              archiveFailures: appendArchiveFailure(activeProviderJob.payload.archiveFailures, {
                attempt: archiveAttempt,
                message: lastArchiveError,
                at: new Date().toISOString(),
              }),
            },
          };
          const retryLabel = archiveAttempt > 1 ? `（第 ${archiveAttempt} 次尝试）` : '';
          // 最近一次失败在前，便于直接定位本次原因；首次失败不同时附在后面，保留根因线索。
          const firstErrorSuffix =
            firstArchiveError !== lastArchiveError ? `（首次失败：${firstArchiveError}）` : '';
          error = new Error(
            `生成已完成，归档失败${retryLabel}：${lastArchiveError}${firstErrorSuffix}。仅重试归档，不会重新生成`,
          );
        }
        if (activeSendIntent && activeNodeId) {
          const sendStatus =
            activeProviderJob?.payload?.deliveryState === 'received'
              ? 'sent'
              : requestPromptSendStatusForFailure(rawError);
          await runExecution?.finishSend({
            runId: initialData.runId,
            nodeId: activeNodeId,
            attempt: initialData.attempt,
            status: sendStatus === 'failed' ? 'failed' : sendStatus === 'sent' ? 'sent' : 'unknown',
            ...(isRecord(rawError) && typeof rawError.platformJobId === 'string'
              ? { platformJobId: rawError.platformJobId }
              : {}),
            error: serializeWorkerError(error).errorMessage,
          });
          activeSendIntent = false;
        }
        if (
          !activeArchiveFinalizationPending &&
          activeNodeId &&
          activeProviderJob?.payload?.deliveryState === 'received'
        ) {
          // 回执写入失败保持原响应并抛给队列；并发取消不能吞掉这次补写失败。
          activeProviderJob = await persistReceivedProviderJob(activeNodeId, activeProviderJob);
        }
        // 已归档后的本地补写失败仍需重试；并发取消不能吞掉原 Run 的恢复。
        if (
          !activeArchiveFinalizationPending &&
          (cancellationSignal.aborted || (await cancellationRequested()))
        ) {
          // 取消可能发生在创建请求的 POST 之后：发送结果不确定，绝不据此自动重发。
          if (activeProviderJob?.payload?.deliveryState !== 'received')
            for (const prompt of activeRequestPrompts) {
              await recordRequestPromptOutcome(prompt, 'unknown');
            }
          return markCancelled(currentOverallProgress, activeNodeId, activeProviderJob);
        }
        const failedAt = new Date().toISOString();
        const failedData = readJobData();
        const failedNodeId =
          activeNodeId ??
          (error instanceof WorkflowNodeConfigurationError ? error.nodeId : undefined) ??
          executionSnapshot.targetNodeId;
        let failedWorkflowState =
          failedData.workflowState ??
          createInitialWorkflowState(executionSnapshot, failedData.providerJob);
        const failedNodeState = workflowNodeState(failedWorkflowState, failedNodeId);
        // 已经进入执行（工作流状态为 running）的节点失败时同样要有终态时间与
        // 标签；从未执行的节点不会留下任何时间条目。
        if (failedNodeState?.status === 'running') {
          recordNodeTiming({ nodeId: failedNodeId, finishedAt: failedAt, outcome: 'failed' });
        }
        // 供应商调用本身失败时如实记录可观测的发送终态。已经写入终态的记录不会
        // 被改写（归档或用量失败不影响请求已经送达的事实）。
        const failedSendStatus = requestPromptSendStatusForFailure(error);
        for (const prompt of activeRequestPrompts) {
          await recordRequestPromptOutcome(prompt, failedSendStatus);
        }
        const failedNodeProviderJobBase =
          activeProviderJob ??
          failedNodeState?.providerJob ??
          createWorkflowProviderJobRecord(
            failedData.runId,
            executionSnapshot.targetNodeId,
            failedNodeId,
            failedData.provider,
          );
        const failedNodeWithMetadata = attachProviderErrorMetadata(
          failedNodeProviderJobBase,
          error,
        );
        let errorMessage = serializeWorkerError(error).errorMessage;
        // LL 已受理但有限查询后仍无法确认：停止队列重投，保留原 ID 供只读获取，不能退款。
        const unconfirmedVideoTask =
          rawError instanceof NewApiProviderError &&
          rawError.code === 'VIDEO_TASK_UNCONFIRMED' &&
          Boolean(failedNodeWithMetadata.platformJobId);
        const terminalVideoFailure =
          executionSnapshot.nodes.find((node) => node.id === failedNodeId)?.data.mediaType ===
            'video' &&
          error instanceof NewApiProviderError &&
          [
            'VIDEO_GENERATION_FAILED',
            'VIDEO_GENERATION_CANCELLED',
            'VIDEO_TASK_NOT_FOUND',
          ].includes(error.code ?? '');
        if (terminalVideoFailure && error instanceof NewApiProviderError) {
          const refundStatus = await refundVideoJob(
            failedNodeId,
            failedNodeWithMetadata,
            error.code === 'VIDEO_TASK_NOT_FOUND' ? 'task_not_found' : 'task_failed',
          );
          failedNodeWithMetadata.payload = { ...failedNodeWithMetadata.payload, refundStatus };
          errorMessage = `${errorMessage}；${videoRefundMessage(refundStatus)}`;
          failedNodeWithMetadata.payload.error = errorMessage;
        }
        // 发送前协议校验失败（例如内联素材编号映射未声明）时，重投必然重复同一
        // 失败；直接终止 BullMQ 重试，避免用户白等多轮无效重试。这里只收窄到
        // 发送前能力校验错误：轮询/提交阶段的 retryable:false 仍可恢复，不能一概终止。
        const unrecoverableProviderFailure =
          rawError instanceof NewApiProviderError &&
          rawError.retryable === false &&
          (rawError.code === 'VIDEO_REFERENCE_MAPPING_UNSUPPORTED' ||
            rawError.code === 'VIDEO_REFERENCE_ORDER_AMBIGUOUS' ||
            rawError.code === 'VIDEO_METADATA_INVALID');
        const failedProviderJob: ProviderJob = {
          ...failedNodeWithMetadata,
          status: 'failed' as const,
          payload: workflowProviderPayload(
            failedNodeId,
            {
              ...(failedNodeWithMetadata.payload ?? {}),
              ...((terminalImageFailure || unconfirmedVideoTask) &&
              rawError instanceof NewApiProviderError
                ? { code: rawError.code, retryable: false, error: errorMessage }
                : {}),
              ...(rejectedCreation || terminalImageCreationFailure || terminalVideoCreationFailure
                ? {
                    sendStatus: creationSendStatus,
                    error: errorMessage,
                    ...(rawError instanceof NewApiProviderError
                      ? {
                          status: rawError.status,
                          code: rawError.code,
                          retryable: rawError.retryable,
                        }
                      : {}),
                  }
                : promptOptimizationOutputError
                  ? { code: PROMPT_OPTIMIZATION_OUTPUT_INVALID, error: errorMessage }
                  : {}),
            },
            snapshotFingerprint,
          ),
          updatedAt: failedAt,
        };
        failedWorkflowState = replaceWorkflowNodeState(failedWorkflowState, {
          ...(failedNodeState ?? { nodeId: failedNodeId }),
          status: 'failed',
          providerJob: failedProviderJob,
        });
        const rootProviderJob: ProviderJob =
          failedNodeId === executionSnapshot.targetNodeId
            ? failedProviderJob
            : {
                ...(failedData.providerJob ?? initialProviderJob),
                status: 'failed',
                progress: videoWorkflow
                  ? (failedData.providerJob?.progress ?? 0)
                  : Math.max(failedData.providerJob?.progress ?? 0, currentOverallProgress),
                payload: workflowProviderPayload(
                  executionSnapshot.targetNodeId,
                  {
                    ...(failedData.providerJob?.payload ?? {}),
                    error: errorMessage,
                    ...(terminalVideoFailure
                      ? { refundStatus: failedNodeWithMetadata.payload?.refundStatus }
                      : {}),
                  },
                  snapshotFingerprint,
                ),
                updatedAt: failedAt,
              };
        await job.updateData({
          ...failedData,
          providerJob: rootProviderJob,
          workflowState: failedWorkflowState,
        });
        await persistProviderJob(failedProviderJob);
        if (rootProviderJob.id !== failedProviderJob.id) {
          await persistProviderJob(rootProviderJob);
        }
        await persistRun(
          'failed',
          rootProviderJob,
          undefined,
          errorMessage,
          false,
          flushNodeTimings(),
        );
        runLogger.error(
          { ...serializeWorkerError(error), status: 'failed', workflowNodeId: failedNodeId },
          'workflow run failed',
        );
        const telemetryError = sanitizeExceptionForObservability(error);
        runSpan.recordException(telemetryError);
        observability.captureException(telemetryError, {
          component: 'worker',
          'run.id': executionData.runId,
          'run.provider': executionData.provider,
          'workflow.node_id': failedNodeId,
        });
        finishRunSpan('error', 'failed');
        if (
          rejectedCreation ||
          terminalImageCreationFailure ||
          terminalVideoCreationFailure ||
          terminalImageFailure ||
          promptOptimizationOutputError ||
          terminalVideoFailure ||
          unconfirmedVideoTask ||
          unrecoverableProviderFailure
        ) {
          const terminalError = new UnrecoverableError(errorMessage);
          terminalError.cause = error;
          throw terminalError;
        }
        throw error;
      } finally {
        if (releaseActiveUpscaleUpload) await releaseActiveUpscaleUpload();
        cancellationMonitor.stop();
      }
    },
    {
      connection: options.connection,
      concurrency,
      drainDelay: 1,
      autorun: options.autorun ?? true,
    },
  );

  return { queue, worker };
}

/** 错误持久化保留原调用身份；网关 ID 只认 Provider 校验过的属性，正文不能提升为关联身份。 */
export function attachProviderErrorMetadata(providerJob: ProviderJob, error: unknown): ProviderJob {
  if (!error || typeof error !== 'object') return providerJob;
  const candidate = error as { platformJobId?: unknown; providerPayload?: unknown };
  const platformJobId =
    typeof candidate.platformJobId === 'string' && candidate.platformJobId.trim()
      ? candidate.platformJobId.trim()
      : undefined;
  const providerPayload =
    candidate.providerPayload &&
    typeof candidate.providerPayload === 'object' &&
    !Array.isArray(candidate.providerPayload)
      ? (candidate.providerPayload as Record<string, unknown>)
      : undefined;
  const requestMetadata =
    error instanceof NewApiProviderError
      ? sanitizeProviderJobPayload({
          requestId: providerJob.payload?.requestId ?? error.requestId,
          newApiRequestId: newApiRequestIdSchema.safeParse(
            providerJob.payload?.newApiRequestId ?? error.newApiRequestId,
          ).success
            ? (providerJob.payload?.newApiRequestId ?? error.newApiRequestId)
            : undefined,
          pollRequestId: error.pollRequestId,
          pollNewApiRequestId: newApiRequestIdSchema.safeParse(error.pollNewApiRequestId).success
            ? error.pollNewApiRequestId
            : undefined,
        })
      : undefined;
  if (!platformJobId && !providerPayload && !requestMetadata) return providerJob;
  return {
    ...providerJob,
    ...(platformJobId ? { platformJobId } : {}),
    ...(providerPayload || requestMetadata
      ? {
          payload: {
            ...(providerJob.payload ?? {}),
            ...(sanitizeProviderJobPayload({ statusResponse: providerPayload }) ?? {}),
            ...(requestMetadata ?? {}),
          },
        }
      : {}),
  };
}

/**
 * Keep provider-job JSON useful for reconciliation without persisting a raw
 * gateway response. In particular, signed media URLs, data URLs, base64
 * bodies, authorization material, and arbitrary nested response fields are
 * deliberately discarded.
 */
export function sanitizeProviderJobPayload(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const output: Record<string, unknown> = {};
  const allowed = new Set([
    'contract',
    'phase',
    'modelAlias',
    'providerStatus',
    'progress',
    'videoProgress',
    'status',
    'code',
    'errorCode',
    'requestId',
    'newApiRequestId',
    'pollRequestId',
    'pollNewApiRequestId',
    'retryable',
    'attempt',
    'workflowNodeId',
    'requestProviderJobId',
    'requestPromptRecords',
    'sendStatus',
    'refundStatus',
    'snapshotFingerprint',
    'error',
    'statusResponse',
    'usage',
    'deliveryState',
    'resultStagingRunId',
    'resultStagingAttempt',
    'firstArchiveError',
    'lastArchiveError',
    'archiveAttempt',
    'archiveStage',
    'archiveFailures',
    'result',
  ]);
  for (const [key, raw] of Object.entries(value)) {
    if (!allowed.has(key)) continue;
    if (key === 'requestPromptRecords') {
      const identities = requestPromptIdentitySchema.array().safeParse(raw);
      if (identities.success) output.requestPromptRecords = identities.data;
      continue;
    }
    if (key === 'result') {
      const result = sanitizeProviderResult(raw);
      if (result) output.result = result;
      continue;
    }
    if (key === 'statusResponse') {
      const statusResponse = sanitizeProviderStatusResponse(raw);
      if (statusResponse) output.statusResponse = statusResponse;
      continue;
    }
    if (key === 'videoProgress') {
      const progress = sanitizeVideoProgress(raw);
      if (progress) output.videoProgress = progress;
      continue;
    }
    if (key === 'usage') {
      const usage = sanitizeProviderUsage(raw);
      if (usage) output.usage = usage;
      continue;
    }
    if (key === 'archiveAttempt') {
      if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
        output.archiveAttempt = raw;
      }
      continue;
    }
    if (key === 'archiveStage') {
      if (raw === 'download' || raw === 'storage' || raw === 'archive') {
        output.archiveStage = raw;
      }
      continue;
    }
    if (key === 'archiveFailures') {
      const failures = sanitizeArchiveFailures(raw);
      if (failures) output.archiveFailures = failures;
      continue;
    }

    const scalar = sanitizeProviderScalar(key, raw);
    if (scalar !== undefined) output[key] = scalar;
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function sanitizeVideoProgress(value: unknown) {
  if (!isRecord(value)) return undefined;
  const { stage, percent } = value;
  if (stage !== 'submitted' && stage !== 'queued' && stage !== 'running' && stage !== 'completed')
    return undefined;
  return {
    stage,
    ...(typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100
      ? { percent }
      : {}),
  };
}

/** 归档失败历史只接受 ISO-8601 UTC 毫秒时间戳（与 `Date#toISOString` 输出一致）。 */
const ARCHIVE_FAILURE_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type ArchiveFailureRecord = { attempt: number; message: string; at: string };

/** 隐藏归档错误里的短期地址、内联内容与凭据，并限制长度。 */
function sanitizeArchiveErrorText(message: string): string {
  return message
    .replace(/(?:https?:|data:|blob:)[^\s"'<>]+/gi, '[资源内容已隐藏]')
    .replace(/[A-Za-z0-9+/_=-]{128,}/g, '[资源内容已隐藏]')
    .slice(0, 500);
}

/** 保留首个归档原因，但不把短期地址、内联内容或凭据写入可见错误。 */
function safeArchiveError(error: unknown): string {
  return sanitizeArchiveErrorText(serializeWorkerError(error).errorMessage);
}

/**
 * 校验归档失败历史：只保留最近 5 条，逐条要求 attempt 为正整数、message 非空、
 * at 为可解析的 ISO 时间；任何不符合形状的条目都静默丢弃。
 */
function sanitizeArchiveFailures(value: unknown): ArchiveFailureRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const failures: ArchiveFailureRecord[] = [];
  for (const raw of value.slice(-5)) {
    if (!isRecord(raw)) continue;
    const attempt = raw.attempt;
    const message = raw.message;
    const at = raw.at;
    if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt <= 0) continue;
    if (typeof message !== 'string' || message.trim().length === 0) continue;
    if (typeof at !== 'string' || !ARCHIVE_FAILURE_TIMESTAMP_PATTERN.test(at)) continue;
    const parsed = new Date(at);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== at) continue;
    failures.push({ attempt, message: sanitizeArchiveErrorText(message.trim()), at });
  }
  return failures.length > 0 ? failures : undefined;
}

/** 追加一条归档失败记录并只保留最近 5 条。 */
function appendArchiveFailure(
  previous: unknown,
  failure: ArchiveFailureRecord,
): ArchiveFailureRecord[] {
  return [...(sanitizeArchiveFailures(previous) ?? []), failure].slice(-5);
}

/** 上游回显临时素材时，在写入任务错误或重新抛出前隐藏内联字节与签名地址。 */
function redactTransientAssetData(error: unknown): unknown {
  const redact = (value: string) =>
    value
      .replace(
        /data:[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+;base64,[a-z0-9+/=_-]+/gi,
        '[REDACTED_ASSET_DATA]',
      )
      .replace(
        /https:\/\/[^\s"'<>]*[?&](?:X-Amz-Signature|access_token)=[^&\s"'<>]+[^\s"'<>]*/gi,
        '[REDACTED_ASSET_URL]',
      );
  if (error instanceof Error) {
    error.message = redact(error.message);
    if (error.stack) error.stack = redact(error.stack);
    return error;
  }
  return typeof error === 'string' ? redact(error) : error;
}

function withWorkflowAssetVersions(
  snapshot: RunSnapshot,
  workflowState: WorkflowState,
): RunSnapshot {
  const hydratedNodes = new Map<string, RunSnapshot['nodes'][number]>();
  let changed = false;
  const inputs = snapshot.inputs.map((input) => {
    const asset = workflowNodeState(workflowState, input.nodeId)?.result?.asset;
    if (!asset?.version) return input;
    const referencedAssetId = input.sourceAssetId ?? input.snapshot.data.assetId;
    if (referencedAssetId && referencedAssetId !== asset.assetId) {
      throw new Error(`workflow asset reference does not match node ${input.nodeId}`);
    }
    const node = {
      ...input.snapshot,
      data: {
        ...input.snapshot.data,
        assetId: asset.assetId,
        contentUrl: `/v1/assets/${encodeURIComponent(asset.assetId)}/versions/${asset.version}/content`,
      },
    };
    changed = true;
    hydratedNodes.set(input.nodeId, node);
    const versionedInput = {
      ...input,
      sourceAssetId: asset.assetId,
      sourceAssetVersion: asset.version,
      snapshot: node,
    };
    // 新归档版本的时长只能由该 AssetVersion 元数据补齐，不能沿用上游旧版本。
    delete versionedInput.sourceDurationSeconds;
    return versionedInput;
  });
  if (!changed) return snapshot;
  return {
    ...snapshot,
    nodes: snapshot.nodes.map((node) => hydratedNodes.get(node.id) ?? node),
    inputs,
  };
}

/** 普通生成要求版本化资产，独立分析或优化要求已解析结果，均必须匹配当前节点。 */
function isCompletedWorkflowResultForNode(
  result: RunResult | undefined,
  node: RunSnapshot['nodes'][number],
  snapshot: RunSnapshot,
): result is RunResult {
  return Boolean(
    result &&
    result.targetNodeId === node.id &&
    result.mediaType === node.data.mediaType &&
    (snapshot.promptOptimization
      ? result.promptOptimization
      : snapshot.reversePrompt
        ? result.reversePrompt
        : result.asset?.assetId && result.asset.version),
  );
}

function workflowProviderPayload(
  nodeId: string,
  payload?: unknown,
  snapshotFingerprint?: string,
): Record<string, unknown> {
  const sanitized = sanitizeProviderJobPayload(payload) ?? {};
  const inheritedFingerprint = providerJobSnapshotFingerprintValue(sanitized);
  return {
    ...sanitized,
    workflowNodeId: nodeId,
    ...(snapshotFingerprint || inheritedFingerprint
      ? { snapshotFingerprint: snapshotFingerprint ?? inheritedFingerprint }
      : {}),
  };
}

/** 读取恢复任务保存的原请求身份；跨节点记录拒绝绑定，旧任务缺省返回空列表。 */
function storedRequestPromptIdentities(
  providerJob: ProviderJob | undefined,
  nodeId: string,
): RequestPromptRecordIdentity[] {
  const identities = requestPromptIdentitySchema
    .array()
    .parse(providerJob?.payload?.requestPromptRecords ?? []);
  if (identities.some((identity) => identity.nodeId !== nodeId)) {
    throw new Error(`request prompt recovery does not belong to workflow node ${nodeId}`);
  }
  return identities;
}

type SnapshotFingerprints = {
  current: string;
  legacy: string;
};

function workflowSnapshotsMatch(left: RunSnapshot, right: RunSnapshot): boolean {
  const leftFingerprints = {
    current: workflowSnapshotFingerprint(left),
    legacy: workflowSnapshotFingerprintV1(left),
  };
  const rightFingerprints = {
    current: workflowSnapshotFingerprint(right),
    legacy: workflowSnapshotFingerprintV1(right),
  };
  return (
    leftFingerprints.current === rightFingerprints.current ||
    leftFingerprints.legacy === rightFingerprints.legacy
  );
}

function providerJobMatchesSnapshot(
  providerJob: ProviderJob | undefined,
  fingerprints: SnapshotFingerprints,
  allowLegacy = false,
): providerJob is ProviderJob {
  if (!providerJob) return false;
  const stored = providerJobSnapshotFingerprintValue(providerJob.payload);
  if (stored) return stored === fingerprints.current || stored === fingerprints.legacy;
  // A malformed fingerprint is provenance evidence, not an old payload. The
  // legacy compatibility path is reserved for jobs that predate fingerprints
  // and therefore have no fingerprint field at all.
  return !hasSnapshotFingerprint(providerJob.payload) && allowLegacy;
}

function hasSnapshotFingerprint(value: unknown): boolean {
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, 'snapshotFingerprint');
}

function providerJobSnapshotFingerprintValue(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.snapshotFingerprint !== 'string') return undefined;
  const fingerprint = value.snapshotFingerprint.trim().toLowerCase();
  return /^[a-f0-9]{64}$/.test(fingerprint) ? fingerprint : undefined;
}

function createArchiveKey(
  snapshot: RunSnapshot,
  nodeId: string,
  requestProviderJobId: string | undefined,
  providerJob: ProviderJob,
): string {
  const identity = requestProviderJobId ?? providerJob.platformJobId ?? providerJob.id;
  return `workflow-archive:v1:${workflowSnapshotFingerprint(snapshot)}:${nodeId}:${identity}`;
}

/** 已有平台 ID、创建中的视频回执都表示上游可能已经开始计费，不能再本地取消。 */
function isGlobalStoreNode(snapshot: RunSnapshot, nodeId: string): boolean {
  const binding = snapshot.executionBindings?.[nodeId];
  if (binding?.provider !== 'globalstore') return false;
  return binding.mediaType === 'image'
    ? binding.contract === GLOBALSTORE_IMAGE_CONTRACT
    : binding.mediaType === 'video' && binding.contract === GLOBALSTORE_VIDEO_CONTRACT;
}

function isImage2proImageNode(snapshot: RunSnapshot, nodeId: string): boolean {
  const binding = snapshot.executionBindings?.[nodeId];
  return (
    binding?.provider === 'newapi' &&
    binding.mediaType === 'image' &&
    binding.contract === IMAGE2PRO_IMAGE_TASK_CONTRACT
  );
}

const IMAGE2PRO_QUERYABLE_PHASES = new Set(['submitted', 'polling', 'completed', 'failed']);

function canResumeImage2proProviderJob(
  providerJob: ProviderJob | undefined,
  allowTerminalStatus = false,
): providerJob is ProviderJob {
  const phase = providerJob?.payload?.phase;
  return (
    providerJob?.provider === 'newapi' &&
    providerJob.platformJobId?.trim() !== undefined &&
    providerJob.payload?.contract === IMAGE2PRO_IMAGE_TASK_CONTRACT &&
    typeof phase === 'string' &&
    IMAGE2PRO_QUERYABLE_PHASES.has(phase) &&
    canResumeProviderJob(providerJob, { allowTerminalStatus })
  );
}

function hasImage2proTaskEvidence(providerJob: ProviderJob): boolean {
  // submitting 只是 POST 前留存的意图；明确拒绝后按原错恢复，不能当作已创建任务。
  if (
    !providerJob.platformJobId?.trim() &&
    providerJob.status === 'failed' &&
    providerJob.payload?.sendStatus === 'failed'
  )
    return false;
  const phase = providerJob.payload?.phase;
  return Boolean(
    providerJob.platformJobId?.trim() ||
    typeof phase === 'string' ||
    providerJob.payload?.sendStatus === 'unknown' ||
    ['submitted', 'running', 'succeeded', 'cancelled'].includes(providerJob.status) ||
    (providerJob.status === 'failed' && providerJob.payload?.sendStatus !== 'failed'),
  );
}

function nodeProviderName(snapshot: RunSnapshot, nodeId: string, fallback: string): string {
  return snapshot.executionBindings?.[nodeId]?.provider ?? fallback;
}

function hasSubmittedAsyncWork(data: RunJobData): boolean {
  if (data.provider !== 'newapi') return false;
  const videoNodeIds = new Set(
    data.snapshot.nodes
      .filter(
        (node) =>
          node.data.mode !== 'source' &&
          (node.data.mediaType === 'video' || isGlobalStoreNode(data.snapshot, node.id)),
      )
      .map((node) => node.id),
  );
  const submitted = (providerJob: ProviderJob | undefined) =>
    Boolean(
      providerJob?.platformJobId?.trim() ||
      providerJob?.payload?.phase === 'submitting' ||
      providerJob?.payload?.sendStatus === 'unknown',
    );
  if (videoNodeIds.has(data.snapshot.targetNodeId) && submitted(data.providerJob)) return true;
  return Boolean(
    data.workflowState?.nodes.some(
      (state) => videoNodeIds.has(state.nodeId) && submitted(state.providerJob),
    ),
  );
}

async function executeProviderWithCancellation(
  provider: ProviderExecutor,
  request: WorkerProviderRequest,
  signal: AbortSignal,
  awaitVideoSubmission = false,
): Promise<RunResult | ProviderExecution> {
  // Built-in video GETs abort promptly before submission. Keep an already-started
  // POST alive until its task identity is received; accepted video work is not cancellable.
  if (
    awaitVideoSubmission &&
    (provider instanceof NewApiVideoProvider || provider instanceof GlobalStoreVideoProvider)
  ) {
    if (signal.aborted) throw workerCancellationError();
    return provider.execute(request);
  }
  // Keep the submission response attached until its paid task ID is durable.
  // The provider itself honours cancellation before POST and during polling.
  if (
    provider instanceof GlobalStoreImageProvider ||
    provider instanceof GlobalStoreVideoProvider
  ) {
    if (signal.aborted) throw workerCancellationError();
    return provider.execute(request);
  }
  return executeWithCancellation(() => provider.execute(request), signal);
}

async function executeWithCancellation<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw workerCancellationError();
  const operationPromise = Promise.resolve().then(operation);
  // A provider/archiver supplied by an extension may not understand AbortSignal.
  // Still detach its eventual rejection so cancellation never creates an
  // unhandled promise, while the worker returns promptly.
  void operationPromise.catch(() => undefined);
  let onAbort: (() => void) | undefined;
  const cancellationPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(workerCancellationError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operationPromise, cancellationPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function workerCancellationError(): Error {
  const error = new Error('worker cancellation requested');
  error.name = 'WorkerCancellationError';
  return error;
}

function startCancellationMonitor(
  isRequested: () => Promise<boolean>,
  pollMs: number,
): WorkerCancellationMonitor {
  const controller = new AbortController();
  let stopped = false;
  let checkInFlight = false;
  const check = async () => {
    if (stopped || controller.signal.aborted || checkInFlight) return;
    checkInFlight = true;
    try {
      const requested = await isRequested();
      if (!stopped && requested) controller.abort();
    } catch {
      // A transient queue read failure must not turn into an implicit cancel.
    } finally {
      checkInFlight = false;
    }
  };
  const timer = setInterval(() => void check(), pollMs);
  timer.unref?.();
  void check();
  return {
    controller,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

function positiveCancellationPollMs(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('cancellation poll interval must be a positive safe integer');
  }
  return value;
}

function workflowRequestProviderJobId(providerJob: ProviderJob | undefined): string | undefined {
  const value = providerJob?.payload?.requestProviderJobId;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return /^[A-Za-z0-9._:-]{1,200}$/.test(normalized) ? normalized : undefined;
}

function resolveWorkflowRequestProviderJobId(input: {
  retryOf?: string;
  targetNodeId: string;
  nodeId: string;
  provider: string;
  current?: ProviderJob;
  recovered?: ProviderJob;
  fallback: ProviderJob;
}): string {
  const persisted =
    workflowRequestProviderJobId(input.current) ?? workflowRequestProviderJobId(input.recovered);
  if (persisted) return persisted;

  // Older predecessor rows did not store requestProviderJobId. Their request
  // key was the deterministic local per-node ID, which can be reconstructed
  // from retryOf without reading mutable canvas state.
  if (input.retryOf && input.recovered) {
    return createWorkflowProviderJobRecord(
      input.retryOf,
      input.targetNodeId,
      input.nodeId,
      input.provider,
    ).id;
  }
  return input.current?.id ?? input.recovered?.id ?? input.fallback.id;
}

function sanitizeProviderJobRecord(providerJob: ProviderJob): ProviderJob {
  const payload = sanitizeProviderJobPayload(providerJob.payload);
  return {
    ...providerJob,
    ...(payload ? { payload } : {}),
    ...(providerJob.payload && !payload ? { payload: undefined } : {}),
  };
}

/**
 * 把读取端信封里“只接受 `undefined`、不接受 `null`”的可选字段收敛为缺失键。
 *
 * BullMQ 的 JSON 往返会原样保留 `null`，而 zod 的 `.optional()` 只接受
 * `undefined`，读取端因此可能拿到一个合同校验失败的返回值。这里**只**处理
 * `providerJob.platformJobId` 与 `providerJob.payload`：结果正文里的业务对象必须
 * 原样保留 —— 业务数据里合法的 `null`（例如资源提及绑定的前向兼容字段）一旦被
 * 删掉，读取端会判定“结果被改写过”而拒绝这份成功结果。
 */
export function normalizeRunResultEnvelope(envelope: RunJobResult): RunJobResult {
  const providerJob = normalizeEnvelopeProviderJob(envelope.providerJob);
  const result = envelope.result
    ? {
        ...envelope.result,
        providerJob: normalizeEnvelopeProviderJob(envelope.result.providerJob),
      }
    : envelope.result;
  return {
    ...envelope,
    ...(isNullish(providerJob) ? {} : { providerJob }),
    ...(isNullish(result) ? {} : { result }),
  };
}

function normalizeEnvelopeProviderJob(
  providerJob: RunJobResult['providerJob'],
): RunJobResult['providerJob'] {
  // 整个 providerJob 缺失或为 null 时交给调用方删除该键，不在这里伪造对象。
  if (!providerJob) return providerJob;
  const { platformJobId, payload, ...rest } = providerJob;
  return {
    ...rest,
    ...(isNullish(platformJobId) ? {} : { platformJobId }),
    ...(isNullish(payload) ? {} : { payload }),
  };
}

function isNullish(value: unknown): boolean {
  return value === null || value === undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeProviderStatusResponse(value: unknown): Record<string, unknown> | undefined {
  return sanitizeProviderRecord(
    value,
    new Set([
      'status',
      'phase',
      'providerStatus',
      'progress',
      'code',
      'errorCode',
      'requestId',
      'retryable',
      'error',
      'choiceCount',
      'contentType',
      'textLength',
      'contentPartCount',
      'imageEntryCount',
      'finishReason',
      'hasRefusal',
    ]),
  );
}

function sanitizeProviderUsage(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const output: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    // Usage metadata is provider-defined, so retain only scalar counters and
    // identifiers while rejecting URL/body/credential-shaped fields.
    if (/(url|uri|base64|secret|authorization|api[-_]?key|content)/i.test(key)) continue;
    const scalar = sanitizeProviderScalar(key, raw);
    if (scalar !== undefined) output[key] = scalar;
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function sanitizeProviderResult(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const output: Record<string, unknown> = {};
  for (const key of ['provider', 'summary', 'targetNodeId', 'mediaType', 'inputCount'] as const) {
    const scalar = sanitizeProviderScalar(key, value[key]);
    if (scalar !== undefined) output[key] = scalar;
  }
  const assetKeys = new Set(['assetId', 'version', 'mimeType', 'sizeBytes', 'sha256']);
  const asset = sanitizeProviderRecord(value.asset, assetKeys);
  if (asset) output.asset = asset;
  if (
    value.mediaType === 'image' &&
    Array.isArray(value.imageAssets) &&
    value.imageAssets.length <= 4
  ) {
    const images = value.imageAssets.map((image) => sanitizeProviderRecord(image, assetKeys));
    const parsed = runResultSchema.shape.imageAssets.safeParse(images);
    if (parsed.success) output.imageAssets = parsed.data;
  }
  const parsedMjAction = runResultSchema.shape.midjourneyAction.safeParse(value.midjourneyAction);
  if (parsedMjAction.success && parsedMjAction.data !== undefined) {
    output.midjourneyAction = parsedMjAction.data;
  }
  if (Array.isArray(value.promptMentions)) {
    const mentions = value.promptMentions
      .slice(0, 2_000)
      .map((mention) => frozenPromptMentionSchema.safeParse(mention))
      .filter((parsed) => parsed.success)
      .map((parsed) => (parsed.success ? parsed.data : undefined))
      .filter((mention): mention is NonNullable<typeof mention> => mention !== undefined);
    if (mentions.length > 0) output.promptMentions = mentions;
  }
  // 反推文字本身是持久结果，保留完整字段以便恢复时跳过已发送的分析请求。
  const reversePrompt = reversePromptResultSchema.safeParse(value.reversePrompt);
  if (reversePrompt.success) output.reversePrompt = reversePrompt.data;
  // 保留完整优化文档，队列恢复时复用已持久化结果，不重发模型请求。
  if (isRecord(value.promptOptimization)) {
    const prompt = promptDocumentSchema.safeParse(value.promptOptimization.promptDocument);
    if (prompt.success) output.promptOptimization = { promptDocument: prompt.data };
  }
  if (typeof value.simulated === 'boolean') output.simulated = value.simulated;
  return Object.keys(output).length > 0 ? output : undefined;
}

function sanitizeProviderRecord(
  value: unknown,
  allowed: Set<string>,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const output: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!allowed.has(key)) continue;
    const scalar = sanitizeProviderScalar(key, raw);
    if (scalar !== undefined) output[key] = scalar;
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function sanitizeProviderScalar(
  key: string,
  value: unknown,
): string | number | boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  if (
    /(url|uri|base64|secret|authorization|api[-_]?key)/i.test(key) ||
    /^(?:access|refresh|id)?token$/i.test(key)
  ) {
    return undefined;
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > 2000) return undefined;
  if (/(?:https?:|data:|blob:)/i.test(normalized)) return undefined;
  return normalized;
}

async function isCancellationRequested(queue: Queue<RunJobData>, jobId: string | undefined) {
  if (!jobId) return false;
  const job = await Job.fromId<RunJobData>(queue, jobId);
  return Boolean(job && isRecord(job.data) && job.data.cancelRequested === true);
}

function redisConnectionFromUrl(redisUrl: string): ConnectionOptions {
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

const UNDICI_GLOBAL_DISPATCHER_SYMBOL = Symbol.for('undici.globalDispatcher.1');

/**
 * 提升 Node 内置 fetch（undici）的 headersTimeout 与 bodyTimeout，
 * 避免同步图片生成（如 Midjourney relax 队列超过 5 分钟）在业务超时前被默认 300s 掐断。
 */
export async function configureWorkerFetchTimeouts(timeoutMs: number): Promise<boolean> {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 300_000 ? Math.floor(timeoutMs) : 900_000;
  try {
    const store = globalThis as Record<symbol, unknown>;
    if (!store[UNDICI_GLOBAL_DISPATCHER_SYMBOL]) {
      await fetch('data:,').catch(() => undefined);
    }
    const current = store[UNDICI_GLOBAL_DISPATCHER_SYMBOL] as
      | { constructor?: new (options: { headersTimeout: number; bodyTimeout: number }) => unknown }
      | undefined;
    const AgentCtor = current?.constructor;
    if (typeof AgentCtor !== 'function') return false;
    store[UNDICI_GLOBAL_DISPATCHER_SYMBOL] = new AgentCtor({
      headersTimeout: effectiveTimeoutMs,
      bodyTimeout: effectiveTimeoutMs,
    });
    return true;
  } catch {
    return false;
  }
}

if (shouldStartWorkerProcess()) {
  const configuredTimeoutMs = Number(process.env.NEW_API_TIMEOUT_MS?.trim() || 900_000);
  void configureWorkerFetchTimeouts(configuredTimeoutMs);
  const connection = redisConnectionFromUrl(process.env.REDIS_URL ?? 'redis://localhost:6379');
  const configuredQueueName = process.env.RUN_QUEUE_NAME?.trim();
  const processLogger = createWorkerLogger();
  const processPersistence = createProcessPersistence();
  const processArchiver = createResultAssetArchiverFromEnvironment();
  const processAssetReferences =
    process.env.WORKER_PROVIDER === 'newapi' ? createAssetReferenceResolverFromEnvironment() : {};
  const { queue, worker } = createRunWorker({
    connection,
    autorun: false,
    ...(configuredQueueName ? { queueName: configuredQueueName } : {}),
    providerName: process.env.WORKER_PROVIDER === 'mock' ? 'mock' : 'newapi',
    logger: processLogger,
    ...processPersistence,
    ...(process.env.DATABASE_URL && process.env.WORKER_PROVIDER !== 'mock'
      ? { resultStagingKeyring: createCredentialEncryptionKeyringFromEnvironment() }
      : {}),
    ...(processArchiver.resultArchiver ? { resultArchiver: processArchiver.resultArchiver } : {}),
    ...(processAssetReferences.assetReferenceResolver
      ? { assetReferenceResolver: processAssetReferences.assetReferenceResolver }
      : {}),
  });
  worker.on('error', (error) => {
    processLogger.error(serializeWorkerError(error), 'worker connection failed');
  });
  worker.on('failed', (job, error) => {
    processLogger.error(
      { bullmqJobId: job?.id, ...serializeWorkerError(error) },
      'worker job failed',
    );
  });
  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    processLogger.info({ signal }, 'worker shutting down');
    await worker.close();
    await queue.close();
    const resourceClosers = [
      processPersistence.close,
      processArchiver.close,
      processAssetReferences.close,
    ].filter((close): close is () => Promise<void> => close !== undefined);
    const closeResults = await Promise.allSettled(resourceClosers.map((close) => close()));
    const closeFailures = closeResults.filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    for (const failure of closeFailures) {
      processLogger.error(serializeWorkerError(failure.reason), 'worker resource shutdown failed');
    }
    process.exit(closeFailures.length > 0 ? 1 : exitCode);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  try {
    await startWorkerConcurrencySync({
      queue,
      worker,
      initialConcurrency: resolveWorkerConcurrency(),
      onError: (error) =>
        processLogger.error(serializeWorkerError(error), 'worker concurrency sync failed'),
    });
    if (!shuttingDown) {
      processLogger.info({ worker: workerName }, 'worker ready');
      void worker.run().catch((error: unknown) => {
        processLogger.error(serializeWorkerError(error), 'worker processing failed');
        void shutdown('worker_failure', 1);
      });
    }
  } catch (error) {
    processLogger.error(serializeWorkerError(error), 'worker concurrency startup failed');
    await shutdown('startup_failure', 1);
  }
}

/**
 * The worker owns its Prisma client in production. Keep the adapter optional
 * so Mock/local development still works without DATABASE_URL.
 */
function createProcessPersistence(): {
  persistence?: RunPersistence;
  execution?: WorkerExecutionAuthorization;
  resolveDatabaseRunId?: DatabaseRunIdResolver;
  onPersistenceError?: (error: unknown) => never;
  close?: () => Promise<void>;
} {
  const persistence = createWorkerPersistenceFromEnvironment();
  if (!persistence) return {};
  return {
    persistence,
    execution: new PrismaWorkerExecutionAuthorization(
      new PrismaExecutionService(persistence.prisma),
      persistence.prisma,
    ),
    resolveDatabaseRunId: (runId) => databaseRunId(runId),
    // A production run must not be reported as successful when its durable
    // lifecycle record could not be written.
    onPersistenceError: (error) => {
      throw error;
    },
    close: () => persistence.close?.() ?? Promise.resolve(),
  };
}

/** 按任务冻结的本人凭据和协议创建执行器，禁止共享环境 Key 回退。 */
function createNewApiProviders(
  credentials: WorkerProviderCredentials,
  cancellationSignal?: AbortSignal,
  configuredTimeoutMs?: number,
  frozenVideoContract?: string,
): {
  standard: ProviderExecutor;
  video: ProviderExecutor;
} {
  const { baseUrl, apiKey } = credentials;
  const timeoutMs = Number(
    process.env.NEW_API_TIMEOUT_MS?.trim() || configuredTimeoutMs || 900_000,
  );
  const responseMaxBytes = Number(process.env.NEW_API_MAX_RESPONSE_BYTES ?? 50 * 1024 * 1024);
  const configuredVideoContentMaxBytes = process.env.NEW_API_VIDEO_MAX_CONTENT_BYTES;
  const internalOrigin = parseTrustedNewApiInternalOrigin(process.env);
  const baseFetch = createInternalNewApiFetch(fetch, internalOrigin);
  const fetchImpl = cancellationSignal
    ? abortableFetch(cancellationSignal, baseFetch)
    : internalOrigin
      ? baseFetch
      : undefined;
  const standard = new NewApiProvider({
    baseUrl,
    apiKey,
    timeoutMs,
    maxResponseBytes: responseMaxBytes,
    ...(fetchImpl ? { fetchImpl } : {}),
    requireHttps: process.env.NODE_ENV === 'production',
  });
  const video = new NewApiVideoProvider({
    baseUrl,
    apiKey,
    videoContract: (frozenVideoContract ??
      process.env.NEW_API_VIDEO_CONTRACT ??
      'newapi-video-v1') as NewApiVideoContract,
    timeoutMs,
    maxResponseBytes: responseMaxBytes,
    pollIntervalMs: Number(process.env.NEW_API_VIDEO_POLL_INTERVAL_MS ?? 2_000),
    maxContentBytes:
      configuredVideoContentMaxBytes === undefined
        ? undefined
        : Number(configuredVideoContentMaxBytes),
    videoContentDelivery: 'url',
    awaitSubmissionOnCancel: true,
    ...(internalOrigin ? { fetchImpl: baseFetch } : {}),
    requireHttps: process.env.NODE_ENV === 'production',
  });
  return { standard, video };
}

function abortableFetch(
  cancellationSignal: AbortSignal,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  return async (input, init = {}) => {
    if (cancellationSignal.aborted) return workerCancellationResponse();
    const controller = new AbortController();
    const signals = [cancellationSignal, init.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined && signal !== null,
    );
    const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
    for (const signal of signals) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      const listener = () => controller.abort(signal.reason);
      signal.addEventListener('abort', listener, { once: true });
      listeners.push({ signal, listener });
    }
    try {
      return await baseFetch(input, { ...init, signal: controller.signal });
    } catch (error) {
      if (cancellationSignal.aborted) return workerCancellationResponse();
      throw error;
    } finally {
      for (const { signal, listener } of listeners) {
        signal.removeEventListener('abort', listener);
      }
    }
  };
}

function workerCancellationResponse(): Response {
  return new Response(
    JSON.stringify({
      error: { message: 'worker cancellation requested', code: 'WORKER_CANCELLED' },
    }),
    { status: 499, headers: { 'content-type': 'application/json' } },
  );
}

const DATABASE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function resolveDatabaseRunId(
  resolver: DatabaseRunIdResolver | undefined,
  runId: string,
  snapshot: RunSnapshot,
  onError?: (error: unknown) => void,
): Promise<string | undefined> {
  try {
    const resolved = resolver ? await resolver(runId, snapshot) : runId;
    return resolved && DATABASE_UUID_PATTERN.test(resolved) ? resolved : undefined;
  } catch (error) {
    onError?.(error);
    return undefined;
  }
}
