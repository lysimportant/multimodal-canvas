export { requestNewApiVideoRefund, videoRefundMessage } from './video-refund.js';
export type { VideoRefundReason, VideoRefundStatus } from './video-refund.js';

import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type {
  FrozenPromptMention,
  ImageEditCapability,
  PromptDocument,
  MediaType,
  PortRole,
  ProviderJob,
  RequestPromptFormat,
  RequestPromptPart,
  RequestPromptRecord,
  RequestPromptResource,
  RunInputSnapshot,
  RunResult,
  RunSnapshot,
  NewApiExecutionAuthority,
} from '@multimodal-canvas/domain';
import {
  ImageOutputParameterError,
  imageEditReferencesRequirePublicUrl,
  imageEditSourceSchema,
  normalizeImageOutputParameters,
  portRoles,
  resolveImageOutputParameters,
  precheckVideoGenerationInputs,
  parseVideoReferenceCapability,
  degradeInlinePromptMentions,
  imagePromptReferenceLabel,
  mentionDisplayName,
  promptDocumentSchema,
  renderPromptDocument,
  buildVideoPromptReferences,
  renderVideoPromptReferenceDocument,
  VideoPromptReferenceMappingError,
  videoPromptTokenFamilyForNode,
  MANJU_SEEDANCE_MODEL,
  orderVideoPromptMedia,
  videoPromptReferenceIdentity,
  resolveImageEditMaxImages,
  REQUEST_PROMPT_SCHEMA_VERSION,
  IMAGE2PRO_IMAGE_TASK_CONTRACT,
  IMAGE2PRO_IMAGE_EDIT_CONTRACT,
  videoInputRoleForPromptMention,
  videoFamilyForModel,
  videoModeForPromptMentions,
  VIDEO_FILE_MAX_BYTES,
  isVideoUpscaleModel,
  isGeminiChatImageModel,
  isMidjourneyModel,
  applyMidjourneyPrompt,
  readMidjourneyOperation,
  yuanliuVideoContractForModel,
  resolveYuanliuVideoParameters,
  moonVideoContractForModel,
  parseVideoExpiration,
  type MoonVideoModelContract,
} from '@multimodal-canvas/domain';
import { isGlobalStoreVideoModel } from './globalstore-video.js';
import { parseVideoProgress, videoProgressSnapshot } from './video-progress.js';

export type ProviderName = 'mock' | 'newapi' | 'globalstore';
export { GlobalStoreImageProvider, normalizeGlobalStoreBaseUrl } from './globalstore-image.js';
export type { GlobalStoreImageProviderOptions } from './globalstore-image.js';
export { GlobalStoreVideoProvider } from './globalstore-video.js';
export { verifyNewApiExecutionAuthority } from './newapi-authority';
export { parseVideoProgress, videoProgressSnapshot };
export type { VideoProgress } from './video-progress.js';

/** 服务端冻结权限按 New API 受理合同传递；上游在预扣与供应商 POST 前比对。 */
export function newApiExecutionHeaders(
  authority?: NewApiExecutionAuthority,
): Record<string, string> {
  if (!authority) return {};
  const payload = {
    version: 1,
    issuer: authority.issuer,
    user_id: authority.externalUserId,
    instance_id: authority.instanceId,
    grant_id: authority.grantId,
    token_id: authority.tokenId,
    expected_group: authority.group,
    permission_revision: authority.permissionRevision,
    auto_groups: authority.autoGroups,
  };
  return {
    'x-canvas-execution': Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'),
  };
}

/**
 * Provider-neutral 的已解析资源提及。
 *
 * 冻结字段来自不可变运行快照，`source` 只存在于 Worker 到 Provider 的
 * 进程内调用中，不得写回队列、运行记录或公开 API。
 */
export type ResolvedMention = FrozenPromptMention & {
  /** 新快照始终提供明确节点 ID；旧快照在解析时补为目标节点。 */
  nodeId: string;
  /** 当前 Worker 已读取并校验的不可变资产版本内容。 */
  source:
    | { kind: 'data-url'; mimeType: string; dataUrl: string }
    | { kind: 'remote-url'; mimeType: string; url: string }
    | { kind: 'upscale-file'; mimeType: string; path: string };
};

export type ProviderCapability = {
  mediaType: MediaType;
  supportsAsync: boolean;
};

export const mockProviderCapabilities: ProviderCapability[] = [
  { mediaType: 'text', supportsAsync: false },
  { mediaType: 'image', supportsAsync: false },
  { mediaType: 'audio', supportsAsync: false },
  { mediaType: 'video', supportsAsync: true },
];

/**
 * Worker 在真正发送请求前持久化最终请求文本；抛错必须阻止请求。
 *
 * Provider 只按即将发送的请求体构造记录，并把 `sendStatus` 置为 `pending`
 * （已留存、尚未确认发送结果）；发送结果与结果资产绑定由 Worker 写入，
 * Provider 不回写已落库记录。
 */
export type RequestPromptCapture = (record: RequestPromptRecord) => Promise<void> | void;

export type MockProviderRequest = {
  snapshot: RunSnapshot;
  /** Worker 在进程内解析的资源内容；真实适配器只能按正式供应商契约消费。 */
  resolvedMentions?: readonly ResolvedMention[];
  reportProgress?: (progress: number) => Promise<void> | void;
  /** 本次运行的持久化身份；提供 onRequestPrompt 时必填，Provider 不伪造。 */
  runId?: string;
  /** 本次节点执行次数，从 1 开始；缺省按 1 记录。 */
  attempt?: number;
  /** Worker 在真正发送请求前持久化最终请求文本；抛错必须阻止请求。 */
  onRequestPrompt?: RequestPromptCapture;
};

export class MockProvider {
  async execute({ snapshot, reportProgress }: MockProviderRequest): Promise<RunResult> {
    await reportProgress?.(100);
    const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
    if (!target) throw new Error('run target node is missing from snapshot');

    return {
      provider: 'mock',
      summary: `Mock Provider 已完成 ${target.data.label}`,
      targetNodeId: target.id,
      mediaType: target.data.mediaType,
      inputCount: snapshot.inputs.length,
      ...(snapshot.promptMentions && snapshot.promptMentions.length > 0
        ? {
            simulated: true,
            promptMentions: snapshot.promptMentions.map((mention) => ({ ...mention })),
          }
        : {}),
    };
  }
}

export type NewApiProviderOptions = {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  /** Maximum response body buffered from the provider. */
  maxResponseBytes?: number;
  /** Image2Pro 异步图片任务的轮询间隔，默认遵循文档建议的 5 秒。 */
  imageTaskPollIntervalMs?: number;
  /** 测试或受控环境可限制图片任务轮询次数；缺省持续查询至结束或取消。 */
  imageTaskMaxPollAttempts?: number;
  fetchImpl?: typeof fetch;
  /**
   * Reject plaintext HTTP endpoints. Production also enforces this when the
   * option is omitted; set true explicitly for staging-like environments.
   */
  requireHttps?: boolean;
};

/**
 * Normalize a gateway origin to the OpenAI-compatible API prefix used by
 * New API. Users commonly paste the site origin (for example
 * `https://gateway.example.com`) instead of the documented `/v1` URL. Keep
 * explicit path prefixes untouched while making the origin form safe for all
 * provider endpoints.
 */
export function normalizeNewApiBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '');
  if (!trimmed) throw new TypeError('New API Base URL 不能为空');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError('New API Base URL 必须是有效 URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new TypeError('New API Base URL 必须使用 HTTP(S)');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TypeError('New API Base URL 不得包含用户信息、查询参数或片段');
  }
  if (parsed.pathname === '' || parsed.pathname === '/') parsed.pathname = '/v1';
  parsed.hash = '';
  return parsed.toString().replace(/\/$/, '');
}

/** Provider 返回的持久化增量，普通关联 ID 不占用异步平台任务身份。 */
export type ProviderJobUpdate = Partial<ProviderJob> & Pick<ProviderJob, 'provider'>;

/** New API 执行输入，包含已有任务恢复与本地持久化回调。 */
export type NewApiProviderRequest = MockProviderRequest & {
  /** 仅本次视频超分使用，键为核验后的冻结版本地址；清空时不影响已构造的 multipart。 */
  upscaleFiles?: Map<string, Blob>;
  /** 调用方可逐张归档标准同步 Images 响应；不改变请求中的 n。 */
  acceptImageBatch?: boolean;
  /**
   * 调用方的协作取消信号。信号只终止本地请求、轮询和下载，不会猜测
   * 或伪造供应商的远程取消接口；已提交的视频任务仍通过 `providerJob`
   * 保留平台任务 ID 供后续恢复或人工核对。
   */
  signal?: AbortSignal;
  /** 已冻结合同及异步平台身份，用于恢复查询，避免重复发送创建请求。 */
  providerJob?: ProviderJobUpdate;
  /** 视频只读恢复：仅按已存在且冻结合同明确的 platformJobId 查询/取内容，绝不创建 POST。 */
  resumeOnly?: boolean;
  /** 新视频 POST 前必须持久化合同，创建后持久化平台 ID；失败时停止执行，不自动重试。 */
  onProviderJob?: (providerJob: ProviderJobUpdate) => Promise<void> | void;
};

/** 一次请求真正发送的文本内容；由各组装的请求体直接派生，不重新渲染提示词。 */
type RequestPromptPayload = {
  format: RequestPromptFormat;
  /** 按发送顺序排列的文本块；纯文本请求只有一项。 */
  parts: RequestPromptPart[];
  resources: RequestPromptResource[];
  /** 真正写入请求体的负向内容；未发送时省略。 */
  negativeText?: string;
};

/** 请求记录输入：请求身份、媒体类型和从请求体派生的文本。 */
export type RequestPromptCaptureInput = RequestPromptPayload & {
  snapshot: RunSnapshot;
  /** 实际发起请求的 Provider 标识。 */
  provider: 'newapi' | 'globalstore';
  mediaType: MediaType;
  /** 同一 attempt 内的请求身份，由请求路径与序号组成。 */
  requestIdentity: string;
  /** Worker 提供的持久化回调；缺省时不产生记录。 */
  onRequestPrompt?: RequestPromptCapture;
  /** Worker 提供的运行身份；提供回调时必填，Provider 不伪造。 */
  runId?: string;
  /** Worker 提供的节点执行次数，从 1 开始；缺省按 1 记录。 */
  attempt?: number;
};

/**
 * 在真正发送前把最终请求文本交给 Worker 持久化。
 *
 * 记录直接来自即将发送的请求体：`sendStatus` 固定为 `pending`，表示“已留存、
 * 尚未确认发送结果”。发送后的终态与结果资产绑定由 Worker 按自身持久化结果
 * 写入，Provider 不提供发送后的回写入口。
 *
 * @param input 请求身份与已派生的文本块；未提供 `onRequestPrompt` 时不产生记录。
 * @throws {TypeError} 提供了持久化回调却缺少 `runId`，或 `attempt` 不是正整数。
 * @throws 持久化回调自身的错误原样向上抛出，调用方必须放弃本次请求。
 */
export async function reportRequestPrompt(input: RequestPromptCaptureInput): Promise<void> {
  const onRequestPrompt = input.onRequestPrompt;
  if (!onRequestPrompt) return;
  const runId = input.runId?.trim();
  if (!runId) throw new TypeError('请求提示词记录缺少运行身份：需要 Worker 提供 runId');
  const attempt = input.attempt ?? 1;
  if (!Number.isSafeInteger(attempt) || attempt <= 0) {
    throw new TypeError('请求提示词记录的 attempt 必须为正整数');
  }
  await onRequestPrompt({
    schemaVersion: REQUEST_PROMPT_SCHEMA_VERSION,
    runId,
    nodeId: input.snapshot.targetNodeId,
    attempt,
    requestIdentity: input.requestIdentity,
    provider: input.provider,
    modelAlias: input.snapshot.modelAlias,
    ...frozenCredentialReference(input.snapshot),
    mediaType: input.mediaType,
    format: input.format,
    parts: input.parts,
    ...(input.negativeText ? { negativeText: input.negativeText } : {}),
    resources: input.resources,
    sendStatus: 'pending',
    createdAt: new Date().toISOString(),
  });
}

/**
 * 读取目标节点冻结的凭据引用。
 *
 * 单节点引用优先：快照为每个 provider 节点冻结 `nodeCredentialReferences`；
 * 只有旧快照缺少该字段时才退回根级引用。两个字段始终取自同一来源，
 * 不混合成“凭证 A + 版本 B”的组合。
 */
function frozenCredentialReference(snapshot: RunSnapshot): {
  credentialId?: string;
  credentialVersion?: number;
} {
  const nodeReference = snapshot.nodeCredentialReferences?.[snapshot.targetNodeId];
  if (nodeReference) {
    return {
      credentialId: nodeReference.credentialId,
      credentialVersion: nodeReference.credentialVersion,
    };
  }
  if (!snapshot.credentialId) return {};
  return {
    credentialId: snapshot.credentialId,
    ...(snapshot.credentialVersion ? { credentialVersion: snapshot.credentialVersion } : {}),
  };
}

/**
 * Provider-neutral representation of a generated payload.
 *
 * Providers may return a remote URL or inline base64 data for binary media;
 * the worker owns persistence and turns either representation into an asset.
 * Text is kept as UTF-8 text so it does not need a data URL round trip.
 */
type StandardProviderOutput =
  | {
      mediaType: 'text';
      kind: 'text';
      text: string;
      mimeType: 'text/plain';
      format: 'txt';
    }
  | {
      mediaType: 'image' | 'audio';
      kind: 'url';
      url: string;
      mimeType: string;
      format?: string;
    }
  | {
      mediaType: 'image' | 'audio';
      kind: 'base64';
      base64: string;
      mimeType: string;
      format?: string;
    };

export type VideoProviderOutput =
  | {
      mediaType: 'video';
      kind: 'url';
      url: string;
      mimeType: string;
      format?: string;
    }
  | {
      mediaType: 'video';
      kind: 'base64';
      base64: string;
      mimeType: string;
      format?: string;
    };

export type ProviderOutput = StandardProviderOutput | VideoProviderOutput;

export type ImageProviderOutput = Extract<ProviderOutput, { kind: 'url' | 'base64' }> & {
  mediaType: 'image';
};

type AudioProviderOutput = Extract<ProviderOutput, { kind: 'url' | 'base64' }> & {
  mediaType: 'audio';
};

/** 供应商返回的调用元数据；费用和账单由 New API 管理，Canvas 不解析金额。 */
export type ProviderUsage = {
  metadata?: Record<string, unknown>;
};

/**
 * Result envelope used by providers that return material generated content.
 * The `result` remains compatible with the domain RunResult contract while
 * `output` carries the bytes/text before the worker archives an asset.
 */
export type ProviderExecution<Output extends ProviderOutput = ProviderOutput> = {
  result: RunResult;
  output: Output;
  /** 首张仍在 output，后续图片按上游顺序排列；单图不返回此字段。 */
  additionalImages?: ImageProviderOutput[];
  /** 上游同时返回拼图（grid_image_url）与多张单图时，output 为拼图，additionalImages 为全部单图。 */
  primaryImageIsGrid?: boolean;
  providerJob?: ProviderJobUpdate;
  usage?: ProviderUsage;
};

/** 创建调用的关联身份与最近一次轮询身份分别保存，不能用 GET 身份替换创建请求。 */
type NewApiRequestIds = {
  /** 普通响应头或响应正文提供的关联 ID，不证明来自 New API 网关。 */
  requestId?: string;
  /** 仅来自创建响应 X-Oneapi-Request-Id 的网关 ID，按原文保存用于关联记录。 */
  newApiRequestId?: string;
  /** 最近一次查询的普通关联 ID，仅用于诊断。 */
  pollRequestId?: string;
  /** 最近一次查询的 New API 网关 ID，不可用于创建账单结算。 */
  pollNewApiRequestId?: string;
};

const NEW_API_SUBMISSION_OUTCOME_HEADER = 'x-newapi-submission-outcome';
const NEW_API_SUBMISSION_REFUNDED_NOT_ACCEPTED = 'refunded_not_accepted';
export type NewApiSubmissionOutcome = typeof NEW_API_SUBMISSION_REFUNDED_NOT_ACCEPTED;

export type NewApiProviderErrorDetails = NewApiRequestIds & {
  /** HTTP status returned by New API, when a response was received. */
  status?: number;
  /** Provider error code or type, if one was supplied. */
  code?: string;
  /** 仅表示错误可能是临时的；重试前必须确认供应商幂等，不能据此认定请求未被接受。 */
  retryable?: boolean;
  /** 仅来自网关响应头 X-NewAPI-Submission-Outcome，不从错误正文推断。 */
  submissionOutcome?: NewApiSubmissionOutcome;
  /** Asynchronous platform job identity, when task creation already succeeded. */
  platformJobId?: string;
  /** Last provider task payload, suitable for durable reconciliation. */
  providerPayload?: Record<string, unknown>;
};

/**
 * A structured, non-retrying provider error.
 *
 * The worker/API decide whether and how often to retry. Keeping this class
 * descriptive (rather than retrying here) avoids accidentally creating a
 * second paid generation request when a provider response is ambiguous.
 */
export class NewApiProviderError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly retryable: boolean;
  readonly submissionOutcome?: NewApiSubmissionOutcome;
  readonly requestId?: string;
  /** 原调用的 New API 网关身份；不从错误正文推断。 */
  readonly newApiRequestId?: string;
  /** 后续查询的诊断身份，与创建请求分开。 */
  readonly pollRequestId?: string;
  readonly pollNewApiRequestId?: string;
  readonly platformJobId?: string;
  readonly providerPayload?: Record<string, unknown>;

  constructor(
    message: string,
    statusOrDetails?: number | NewApiProviderErrorDetails,
    legacyDetails?: NewApiProviderErrorDetails,
  ) {
    super(sanitizeProviderErrorMessage(message));
    this.name = 'NewApiProviderError';

    const details: NewApiProviderErrorDetails =
      typeof statusOrDetails === 'number' || statusOrDetails === undefined
        ? { ...legacyDetails, status: statusOrDetails ?? legacyDetails?.status }
        : statusOrDetails;
    this.status = details.status;
    this.code = sanitizeProviderDiagnosticField(details.code);
    this.requestId = sanitizeProviderDiagnosticField(details.requestId);
    this.newApiRequestId = verifiedNewApiRequestId(details.newApiRequestId);
    this.pollRequestId = sanitizeProviderDiagnosticField(details.pollRequestId);
    this.pollNewApiRequestId = verifiedNewApiRequestId(details.pollNewApiRequestId);
    this.platformJobId = normalizeErrorField(details.platformJobId);
    this.submissionOutcome =
      details.submissionOutcome === NEW_API_SUBMISSION_REFUNDED_NOT_ACCEPTED
        ? NEW_API_SUBMISSION_REFUNDED_NOT_ACCEPTED
        : undefined;
    this.providerPayload = sanitizeProviderPayload({
      ...details.providerPayload,
      // 响应正文中的同名字段不能冒充网关响应头。
      newApiRequestId: this.newApiRequestId,
      pollRequestId: this.pollRequestId,
      pollNewApiRequestId: this.pollNewApiRequestId,
    });
    this.retryable = details.retryable ?? isRetryableStatus(this.status);

    // Required when extending Error while targeting both Node and browsers.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * 图片请求的组装结果。
 *
 * `sourceImages` 是作为原图实际写入请求体的冻结输入，只用于记录资产身份，
 * 不含任何媒体内容。
 */
type ImageProviderRequest = {
  path: string;
  body: Record<string, unknown> | FormData;
  sourceImages: ImageSourceInput[];
};

type ImageChatProviderRequest = {
  body: Record<string, unknown>;
  prompt: string;
  sourceImages: ImageSourceInput[];
};

/** Honor the frozen protocol; repair the old Images default for known Gemini image models. */
function imageRequestContract(
  snapshot: RunSnapshot,
):
  | 'openai-images'
  | 'openai-chat-completions'
  | typeof IMAGE2PRO_IMAGE_TASK_CONTRACT
  | typeof IMAGE2PRO_IMAGE_EDIT_CONTRACT {
  const contract = snapshot.executionBindings?.[snapshot.targetNodeId]?.contract;
  if (contract === IMAGE2PRO_IMAGE_TASK_CONTRACT) return contract;
  if (contract === IMAGE2PRO_IMAGE_EDIT_CONTRACT) return contract;
  if (contract === 'openai-chat-completions') return contract;
  if (contract === undefined || contract === 'openai-images')
    return isGeminiChatImageModel(snapshot.modelAlias)
      ? 'openai-chat-completions'
      : 'openai-images';
  throw new NewApiProviderError('当前图片模型使用了未接通的执行协议', {
    code: 'IMAGE_CONTRACT_UNSUPPORTED',
    retryable: false,
  });
}

/**
 * 将通用快照映射为 New API 文本、图片或音频请求。
 * 视频由 NewApiVideoProvider 按显式冻结合同独立处理。
 */
export class NewApiProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly imageTaskPollIntervalMs: number;
  private readonly imageTaskMaxPollAttempts?: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: NewApiProviderOptions) {
    this.baseUrl = normalizeNewApiBaseUrl(options.baseUrl);
    if (shouldRequireHttps(options.requireHttps) && !this.baseUrl.startsWith('https://')) {
      throw new TypeError('生产环境 New API Base URL 必须使用 HTTPS');
    }
    this.apiKey = options.apiKey;
    this.timeoutMs = positiveInteger(options.timeoutMs, 900_000, 'timeoutMs');
    this.maxResponseBytes = positiveInteger(
      options.maxResponseBytes,
      defaultResponseContentLimit,
      'maxResponseBytes',
    );
    this.imageTaskPollIntervalMs = nonNegativeInteger(
      options.imageTaskPollIntervalMs,
      5_000,
      'imageTaskPollIntervalMs',
    );
    this.imageTaskMaxPollAttempts =
      options.imageTaskMaxPollAttempts === undefined
        ? undefined
        : positiveInteger(options.imageTaskMaxPollAttempts, 1, 'imageTaskMaxPollAttempts');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async execute({
    snapshot,
    reportProgress,
    providerJob,
    resumeOnly,
    onProviderJob,
    resolvedMentions,
    signal,
    runId,
    attempt,
    onRequestPrompt,
    acceptImageBatch,
  }: NewApiProviderRequest): Promise<ProviderExecution<StandardProviderOutput>> {
    throwIfProviderSignalAborted(signal);
    const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
    if (!target) throw new NewApiProviderError('run target node is missing from snapshot');
    if (target.data.mediaType === 'video') {
      throw new NewApiProviderError('video generation requires NewApiVideoProvider');
    }
    if (providerJob && providerJob.provider !== 'newapi') {
      throw new NewApiProviderError('已有平台任务与 New API Provider 不匹配', {
        code: 'PROVIDER_MISMATCH',
        retryable: false,
      });
    }

    const selectedImageContract =
      target.data.mediaType === 'image' ? imageRequestContract(snapshot) : undefined;
    if (selectedImageContract === IMAGE2PRO_IMAGE_TASK_CONTRACT) {
      return this.executeImageTask({
        snapshot,
        reportProgress,
        providerJob,
        resumeOnly,
        onProviderJob,
        resolvedMentions,
        signal,
        runId,
        attempt,
        onRequestPrompt,
      });
    }

    // Worker 在请求前持久化本地任务身份，重放时仅保证发送相同的幂等键。
    // 供应商是否识别该键、如何去重尚需契约确认，不能据此自动重试。
    const idempotencyKey = standardRequestIdempotencyKey(snapshot, providerJob);

    // 只在官方端点或显式合同下启用，不能按同名模型改变其他供应商的编辑请求。
    let image2proEditRequest: ImageProviderRequest | undefined;
    if (
      target.data.mediaType === 'image' &&
      (selectedImageContract === IMAGE2PRO_IMAGE_EDIT_CONTRACT ||
        new URL(this.baseUrl).origin === 'https://api.image2pro.top')
    ) {
      const mapping = mapImageGenerationInputs(
        snapshot,
        target.data.label,
        target.data.prompt,
        target.data.promptDocument,
        resolvedMentions,
        'separate-mask',
      );
      if (mapping.images.length)
        image2proEditRequest = this.image2proEditRequest(snapshot, mapping);
    }
    const mjOperation =
      target.data.mediaType === 'image' ? readMidjourneyOperation(snapshot.parameters) : undefined;
    if (
      target.data.mediaType === 'image' &&
      snapshot.parameters.midjourneyOperation !== undefined &&
      !mjOperation
    ) {
      throw invalidProviderParameter(
        'image',
        'midjourneyOperation',
        'Midjourney 放大或变体参数无效',
      );
    }
    if (mjOperation && snapshot.parameters.n !== undefined && snapshot.parameters.n !== 1) {
      throw invalidProviderParameter('image', 'n', 'Midjourney 放大或变体仅支持 n=1');
    }
    const imageBatch =
      acceptImageBatch === true &&
      selectedImageContract === 'openai-images' &&
      !image2proEditRequest &&
      !mjOperation &&
      (snapshot.parameters.stream === undefined || snapshot.parameters.stream === false);
    if (imageBatch) {
      const { n = 1 } = snapshot.parameters;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 4) {
        throw invalidProviderParameter('image', 'n', '同步图片批量输出仅支持 1–4 的整数');
      }
    }
    const imageChatRequest =
      target.data.mediaType === 'image' &&
      !image2proEditRequest &&
      selectedImageContract === 'openai-chat-completions'
        ? this.imageChatRequest(
            snapshot,
            target.data.label,
            target.data.prompt,
            target.data.promptDocument,
            resolvedMentions,
          )
        : undefined;
    const imageRequest =
      image2proEditRequest ??
      (target.data.mediaType === 'image' && !imageChatRequest
        ? this.imageRequest(
            snapshot,
            target.data.label,
            target.data.prompt,
            target.data.promptDocument,
            resolvedMentions,
          )
        : undefined);
    // 请求体只组装一次：请求记录与真实发送必须取自同一份结果，不重新渲染提示词。
    let plan: {
      path: string;
      body: Record<string, unknown> | FormData;
      prompt: RequestPromptPayload;
    };
    if (target.data.mediaType === 'text') {
      const body = this.textPayload(
        snapshot,
        target.data.label,
        target.data.prompt,
        target.data.promptDocument,
        resolvedMentions,
      );
      plan = {
        path: '/chat/completions',
        body,
        prompt: {
          format: 'messages',
          ...textRequestPromptCapture(snapshot, body.messages, [this.apiKey]),
        },
      };
    } else if (imageChatRequest) {
      plan = {
        path: '/chat/completions',
        body: imageChatRequest.body,
        prompt: {
          format: 'messages',
          parts: [{ order: 0, role: 'user', text: imageChatRequest.prompt }],
          resources: imagePromptResources(imageChatRequest.sourceImages, [this.apiKey]),
        },
      };
    } else if (imageRequest) {
      const mjChangeText =
        !(imageRequest.body instanceof FormData) &&
        typeof imageRequest.body.task_id === 'string' &&
        typeof imageRequest.body.index === 'number' &&
        typeof imageRequest.body.action === 'string'
          ? `${imageRequest.body.action === 'UPSCALE' ? 'U' : 'V'}${String(imageRequest.body.index)} (task_id: ${String(imageRequest.body.task_id)})`
          : undefined;
      plan = {
        path: imageRequest.path,
        body: imageRequest.body,
        prompt: {
          format: 'plain',
          parts: [{ order: 0, text: mjChangeText ?? sentPromptText(imageRequest.body) }],
          resources: imagePromptResources(imageRequest.sourceImages, [this.apiKey]),
        },
      };
    } else {
      const body = this.audioPayload(
        snapshot,
        target.data.label,
        target.data.prompt,
        target.data.promptDocument,
        resolvedMentions,
      );
      plan = {
        path: '/audio/speech',
        body,
        prompt: { format: 'plain', parts: [{ order: 0, text: body.input }], resources: [] },
      };
    }
    // 未接线时不增加等待点，保持原有的同步推进到时序。
    if (onRequestPrompt) {
      await reportRequestPrompt({
        snapshot,
        provider: 'newapi',
        mediaType: target.data.mediaType,
        requestIdentity: `POST ${plan.path}#1`,
        onRequestPrompt,
        runId,
        attempt,
        ...plan.prompt,
      });
    }
    const response = await this.request(
      plan.path,
      plan.body,
      idempotencyKey,
      signal,
      snapshot.executionBindings?.[snapshot.targetNodeId]?.authority,
    );
    let output: StandardProviderOutput;
    let additionalImages: ImageProviderOutput[] | undefined;
    let primaryImageIsGrid: boolean | undefined;
    try {
      if (imageBatch) {
        ({ output, additionalImages, primaryImageIsGrid } = parseImageBatch(
          response.payload,
          snapshot,
        ));
      } else if (target.data.mediaType === 'text') {
        output = parseTextOutput(response.payload);
      } else if (target.data.mediaType === 'image') {
        output = imageChatRequest
          ? parseChatImageOutput(response.payload, snapshot)
          : parseImageOutput(
              response.payload,
              image2proEditRequest ? { ...snapshot, parameters: {} } : snapshot,
            );
      } else {
        output = parseAudioOutput(response.payload, snapshot);
      }
      await reportProgress?.(100);
      throwIfProviderSignalAborted(signal);
    } catch (error) {
      throw withNewApiRequestIds(error, response, [this.apiKey]);
    }
    const usage = parseProviderUsage(response.payload);
    const responseTaskId =
      target.data.mediaType === 'image' &&
      isRecord(response.payload) &&
      typeof response.payload.task_id === 'string' &&
      response.payload.task_id.trim()
        ? response.payload.task_id.trim()
        : undefined;
    const rawMjAction =
      target.data.mediaType === 'image' &&
      isRecord(response.payload) &&
      typeof response.payload.midjourney_action === 'string'
        ? response.payload.midjourney_action.trim().toUpperCase()
        : undefined;
    const midjourneyAction =
      rawMjAction === 'IMAGINE' || rawMjAction === 'UPSCALE' || rawMjAction === 'VARIATION'
        ? rawMjAction
        : undefined;
    const hasProviderJob = Boolean(
      responseTaskId || response.requestId || response.newApiRequestId,
    );

    return {
      result: {
        provider: 'newapi',
        summary: `New API 已完成 ${target.data.label}`,
        targetNodeId: target.id,
        mediaType: target.data.mediaType,
        inputCount: snapshot.inputs.length,
        ...(midjourneyAction ? { midjourneyAction } : {}),
      },
      output,
      ...(additionalImages ? { additionalImages } : {}),
      ...(primaryImageIsGrid ? { primaryImageIsGrid } : {}),
      ...(hasProviderJob
        ? {
            providerJob: {
              provider: 'newapi' as const,
              ...(responseTaskId ? { platformJobId: responseTaskId } : {}),
              ...(response.requestId || response.newApiRequestId
                ? {
                    payload: {
                      ...(response.requestId ? { requestId: response.requestId } : {}),
                      ...(response.newApiRequestId
                        ? { newApiRequestId: response.newApiRequestId }
                        : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(usage ? { usage } : {}),
    };
  }

  private textPayload(
    snapshot: RunSnapshot,
    label: string,
    nodePrompt?: string,
    nodePromptDocument?: PromptDocument,
    resolvedMentions?: readonly ResolvedMention[],
  ) {
    const prompt = resolvePromptSource(snapshot, label, nodePrompt, 'text', nodePromptDocument);
    if (!nodePromptDocument) {
      const targetNodeId = snapshot.targetNodeId;
      const orphanedMention =
        (snapshot.promptMentions ?? []).find(
          (mention) => (mention.nodeId ?? targetNodeId) === targetNodeId,
        ) ?? (resolvedMentions ?? []).find((mention) => mention.nodeId === targetNodeId);
      if (orphanedMention) {
        throw promptMentionMappingError(
          snapshot,
          orphanedMention,
          'RESOURCE_MENTION_RESOLUTION_INVALID',
          '目标节点缺少 promptDocument',
        );
      }
    }
    const inputMessages = orderedRunInputs(snapshot).map((input) => {
      const name = chatInputName(input.role) ?? input.role;

      return {
        role: 'user' as const,
        name,
        content: chatInputContent(input),
      };
    });

    const promptMessage = nodePromptDocument
      ? (() => {
          const contentParts = promptDocumentContentParts(
            snapshot,
            nodePromptDocument,
            resolvedMentions,
          );
          return {
            role: 'user' as const,
            content: nodePromptDocument.blocks.every((block) => block.type === 'text')
              ? contentParts.map((part) => (part.type === 'text' ? part.text : '')).join('')
              : contentParts,
          };
        })()
      : { role: 'user' as const, content: prompt.value };

    return {
      ...providerParameters(snapshot.parameters, 'text'),
      model: snapshot.modelAlias,
      messages: [
        ...(prompt.explicit || inputMessages.length === 0 ? [promptMessage] : []),
        // `name` is part of the Chat Completions message contract. It keeps
        // the canvas role visible at the provider boundary without turning
        // separate inputs into one concatenated prompt string.
        ...inputMessages,
      ],
    };
  }

  /**
   * 文生图走 `/images/generations`；带原图的图生图走官方 `/images/edits`。
   * @param snapshot 当前运行快照。
   * @param label 目标节点显示名，提示词缺失时作为回退。
   * @param nodePrompt 节点上填写的提示词。
   * @param nodePromptDocument 结构化提示词文档。
   * @param resolvedMentions Worker 水合的冻结图片提及，作为 edits 原图上传。
   * @returns 请求路径、JSON 或 multipart 请求体，以及作为原图发送的输入。
   */
  private imageRequest(
    snapshot: RunSnapshot,
    label: string,
    nodePrompt?: string,
    nodePromptDocument?: PromptDocument,
    resolvedMentions?: readonly ResolvedMention[],
  ): ImageProviderRequest {
    const mjOperation = readMidjourneyOperation(snapshot.parameters);
    if (mjOperation) {
      return {
        path: '/images/generations',
        body: {
          model: snapshot.modelAlias,
          task_id: mjOperation.originTaskId,
          index: mjOperation.index,
          action: mjOperation.action.toUpperCase(),
          n: 1,
        },
        sourceImages: [],
      };
    }
    const mapping = mapImageGenerationInputs(
      snapshot,
      label,
      nodePrompt,
      nodePromptDocument,
      resolvedMentions,
    );
    const parameters = imagesApiParameters(snapshot.parameters, snapshot.modelAlias);
    const content = endpointReferenceContent(snapshot, resolvedMentions).filter(
      (item) => item.type !== 'image_url',
    );
    if (content.length)
      parameters.metadata = {
        ...(isRecord(parameters.metadata) ? parameters.metadata : {}),
        content,
      };
    if (mapping.images.length === 0) {
      // 声明了图片编辑语义却没有可用原图时，绝不静默退回文生图。
      assertImageEditSourceInput(snapshot, mapping);
      return {
        path: '/images/generations',
        body: {
          ...parameters,
          model: snapshot.modelAlias,
          prompt: mapping.prompt,
          ...(parameters.n === undefined ? { n: 1 } : {}),
        },
        sourceImages: mapping.images,
      };
    }
    // 上游声明只接受服务端可达的公网参考图时改用 JSON edits；否则维持既有 multipart 合同。
    if (imageEditReferencesRequirePublicUrl(snapshot, snapshot.targetNodeId)) {
      const reference = imageEditReferenceUrls(mapping.images);
      return {
        path: '/images/edits',
        body: {
          ...parameters,
          model: snapshot.modelAlias,
          prompt: mapping.prompt,
          ...(parameters.n === undefined ? { n: 1 } : {}),
          [reference.field]: reference.url,
        },
        sourceImages: mapping.images,
      };
    }
    const form = new FormData();
    form.append('model', snapshot.modelAlias);
    form.append('prompt', mapping.prompt);
    if (parameters.n === undefined) form.append('n', '1');
    for (const [parameter, value] of Object.entries(parameters)) {
      const serialized = imageEditFormValue(value);
      if (serialized !== undefined) form.append(parameter, serialized);
    }
    // 单图保留既有字段；多图按官方 edits 合同重复提交 image[]，不改变输出数量 n。
    const field = mapping.images.length === 1 ? 'image' : 'image[]';
    for (const input of mapping.images) {
      const image = imageFormFile(input);
      form.append(field, image.file, image.filename);
    }
    return { path: '/images/edits', body: form, sourceImages: mapping.images };
  }

  /** Image2Pro 的同步编辑独立映射 JSON 参考图，不复用其他渠道的 multipart/像素约束。 */
  private image2proEditRequest(
    snapshot: RunSnapshot,
    mapping: ImageGenerationMapping,
  ): ImageProviderRequest {
    const references = mapping.images.filter((input) => input.role !== 'mask');
    const masks = mapping.images.filter((input) => input.role === 'mask');
    if (!references.length || references.length > 16 || masks.length > 1) {
      throw new NewApiProviderError('Image2Pro 图生图需要 1–16 张参考图，最多一张蒙版', {
        code: 'INVALID_PROVIDER_PARAMETER',
        retryable: false,
      });
    }
    const parameters = snapshot.parameters;
    const n = parameters.n ?? 1;
    if (!Number.isSafeInteger(n) || Number(n) < 1 || Number(n) > 4) {
      throw invalidProviderParameter('image', 'n', 'Image2Pro 仅支持 1–4 的整数');
    }
    // 画布一次执行只接收一个结果，不发送会产生无法保存的额外付费图片的请求。
    if (n !== 1) {
      throw invalidProviderParameter('image', 'n', '画布当前单次仅接收一张图片，请使用 1');
    }
    const body: Record<string, unknown> = {
      model: snapshot.modelAlias,
      prompt: mapping.prompt,
      n,
      input_image: references.map((input) => imageTaskImageValue(input, [this.apiKey])),
    };
    // 官方文档分别接收像素 size、比例和分辨率档位，不套用同名 OpenAI 模型的限制。
    const ratio = parameters.aspect_ratio ?? parameters.aspectRatio ?? parameters.ratio;
    if (ratio !== undefined) body.aspect_ratio = ratio;
    const imageSize = parameters.image_size ?? parameters.imageSize;
    if (imageSize !== undefined) body.image_size = imageSize;
    const resolution = parameters.resolution;
    const pixelResolution = typeof resolution === 'string' && /^\d+\s*[x×]\s*\d+$/.test(resolution);
    const size = parameters.size ?? (pixelResolution ? resolution : undefined);
    if (typeof size === 'string' && /^[1-4]k$/i.test(size)) {
      body.resolution = size.toUpperCase();
    } else if (size !== undefined) {
      body.size = typeof size === 'string' ? size.replace(/\s*[x×]\s*/i, 'x') : size;
    }
    if (resolution !== undefined && !pixelResolution) body.resolution = resolution;
    if (
      body.resolution === undefined &&
      typeof parameters.quality === 'string' &&
      /^[1-4]k$/i.test(parameters.quality)
    ) {
      body.resolution = parameters.quality.toUpperCase();
    }
    if (parameters.response_format !== undefined) body.response_format = parameters.response_format;
    if (masks[0]) {
      const mask = imageTaskImageValue(masks[0], [this.apiKey]);
      const mimeType =
        parseDataUrl(mask)?.mimeType ?? normalizedMimeType(masks[0].snapshot.data.mimeType);
      if (mimeType && mimeType !== 'image/png') {
        throw invalidProviderParameter('image', 'mask', 'Image2Pro 蒙版必须是 PNG');
      }
      body.mask = mask;
    }
    return {
      path: '/images/edits',
      body,
      sourceImages: [...references, ...masks],
    };
  }

  private imageChatRequest(
    snapshot: RunSnapshot,
    label: string,
    nodePrompt?: string,
    nodePromptDocument?: PromptDocument,
    resolvedMentions?: readonly ResolvedMention[],
  ): ImageChatProviderRequest {
    const mapping = mapImageGenerationInputs(
      snapshot,
      label,
      nodePrompt,
      nodePromptDocument,
      resolvedMentions,
    );
    assertImageEditSourceInput(snapshot, mapping);
    const parts: ChatContentPart[] = [{ type: 'text', text: mapping.prompt }];
    for (const image of mapping.images)
      parts.push({ type: 'image_url', image_url: { url: imageChatContentUrl(image) } });
    const parameters = isGeminiChatImageModel(snapshot.modelAlias)
      ? geminiChatImageParameters(snapshot.parameters, snapshot.modelAlias)
      : providerParameters(snapshot.parameters, 'image', snapshot.modelAlias);
    return {
      body: {
        ...parameters,
        model: snapshot.modelAlias,
        messages: [{ role: 'user', content: mapping.images.length ? parts : mapping.prompt }],
      },
      prompt: mapping.prompt,
      sourceImages: mapping.images,
    };
  }

  /** Image2Pro 图片任务使用独立白名单协议；参考图只从冻结输入映射。 */
  private imageTaskRequest(
    snapshot: RunSnapshot,
    label: string,
    nodePrompt?: string,
    nodePromptDocument?: PromptDocument,
    resolvedMentions?: readonly ResolvedMention[],
  ): { body: Record<string, unknown>; prompt: string; sourceImages: ImageSourceInput[] } {
    const mapping = mapImageGenerationInputs(
      snapshot,
      label,
      nodePrompt,
      nodePromptDocument,
      resolvedMentions,
      'separate-mask',
    );
    const references = mapping.images.filter((input) => input.role !== 'mask');
    const masks = mapping.images.filter((input) => input.role === 'mask');
    if (masks.length > 1) {
      throw new NewApiProviderError('Image2Pro 图片任务只接受一张蒙版图片', {
        code: 'IMAGE_TASK_MASK_UNSUPPORTED',
        retryable: false,
      });
    }
    if (references.length > 16) {
      throw new NewApiProviderError('Image2Pro 图片任务最多接受 16 张参考图', {
        code: 'IMAGE_TASK_TOO_MANY_REFERENCES',
        retryable: false,
      });
    }
    assertImageEditSourceInput(snapshot, { ...mapping, images: references });

    const parameters = providerParameters(snapshot.parameters, 'image', snapshot.modelAlias);
    const n = parameters.n ?? 1;
    if (!Number.isSafeInteger(n) || Number(n) < 1 || Number(n) > 4) {
      throw new NewApiProviderError('Image2Pro 图片任务参数 n 必须是 1–4 的整数', {
        code: 'INVALID_PROVIDER_PARAMETER',
        retryable: false,
      });
    }
    if (parameters.response_format !== undefined && parameters.response_format !== 'url') {
      throw new NewApiProviderError('Image2Pro 图片任务 response_format 仅支持 url 或省略', {
        code: 'INVALID_PROVIDER_PARAMETER',
        retryable: false,
      });
    }
    const body: Record<string, unknown> = {
      model: snapshot.modelAlias,
      prompt: mapping.prompt,
      n,
    };
    for (const key of [
      'size',
      'aspect_ratio',
      'ratio',
      'resolution',
      'image_size',
      'response_format',
    ]) {
      if (parameters[key] !== undefined) body[key] = parameters[key];
    }
    // Canvas camelCase aliases are not part of the remote task schema.
    if (body.aspect_ratio === undefined && parameters.aspectRatio !== undefined)
      body.aspect_ratio = parameters.aspectRatio;
    if (body.image_size === undefined && parameters.imageSize !== undefined)
      body.image_size = parameters.imageSize;
    if (references.length > 0) {
      const values = references.map((input) => imageTaskImageValue(input, [this.apiKey]));
      body.input_image = values.length === 1 ? values[0] : values;
    }
    if (masks[0]) body.mask = imageTaskImageValue(masks[0], [this.apiKey]);
    return { body, prompt: mapping.prompt, sourceImages: [...references, ...masks] };
  }

  /** 提交或查询 Image2Pro 图片任务；恢复路径只读取已有任务，不会重发 POST。 */
  private async executeImageTask({
    snapshot,
    reportProgress,
    providerJob: existingProviderJob,
    resumeOnly,
    onProviderJob,
    resolvedMentions,
    signal,
    runId,
    attempt,
    onRequestPrompt,
  }: NewApiProviderRequest): Promise<ProviderExecution<StandardProviderOutput>> {
    const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
    if (!target || target.data.mediaType !== 'image')
      throw new NewApiProviderError('Image2Pro 图片任务缺少有效图片节点', {
        code: 'IMAGE_TASK_TARGET_INVALID',
        retryable: false,
      });
    if (existingProviderJob && existingProviderJob.provider !== 'newapi')
      throw new NewApiProviderError('已有平台任务与 New API Provider 不匹配', {
        code: 'PROVIDER_MISMATCH',
        retryable: false,
      });

    const existingContract = existingProviderJob?.payload?.contract;
    if (
      existingProviderJob &&
      existingContract !== IMAGE2PRO_IMAGE_TASK_CONTRACT &&
      (existingContract !== undefined ||
        existingProviderJob.platformJobId !== undefined ||
        resumeOnly ||
        isImageTaskPhase(existingProviderJob.payload?.phase))
    ) {
      throw new NewApiProviderError('已有图片任务的冻结合同无法识别', {
        code: 'IMAGE_TASK_CONTRACT_UNSUPPORTED',
        retryable: false,
      });
    }
    let platformJobId = normalizeErrorField(existingProviderJob?.platformJobId);
    const existingPhase = existingProviderJob?.payload?.phase;
    if (resumeOnly && (!platformJobId || !isImageTaskPhase(existingPhase))) {
      throw new NewApiProviderError('图片任务只读恢复必须提供有效平台任务 ID 与冻结阶段', {
        code: 'IMAGE_TASK_RESUME_JOB_REQUIRED',
        retryable: false,
      });
    }
    if (platformJobId && !isImageTaskPhase(existingPhase)) {
      throw new NewApiProviderError('已有图片任务阶段无法识别，已阻止重新提交', {
        code: 'IMAGE_TASK_PHASE_UNSUPPORTED',
        platformJobId,
        retryable: false,
      });
    }

    const requestIds = imageTaskRequestIds(existingProviderJob);
    let creationPayload: Record<string, unknown> | undefined;
    if (!platformJobId) {
      if (resumeOnly) {
        throw new NewApiProviderError('图片任务只读恢复禁止创建新任务', {
          code: 'IMAGE_TASK_RESUME_ONLY',
          retryable: false,
        });
      }
      const plan = this.imageTaskRequest(
        snapshot,
        target.data.label,
        target.data.prompt,
        target.data.promptDocument,
        resolvedMentions,
      );
      const requestFingerprint = imageTaskRequestFingerprint(plan.body);
      if (
        existingPhase === 'submitting' ||
        existingProviderJob?.payload?.sendStatus === 'unknown'
      ) {
        if (existingProviderJob?.payload?.requestFingerprint !== requestFingerprint) {
          throw new NewApiProviderError(
            'Image2Pro 图片创建结果未知，当前请求与原提交不一致；请先核对平台任务状态，不要重发。',
            {
              code: 'IMAGE_TASK_SUBMISSION_UNKNOWN',
              providerPayload: imageTaskPayloadSummary(
                'submitting',
                snapshot.modelAlias,
                undefined,
                undefined,
                requestIds,
              ),
              retryable: false,
            },
          );
        }
      }
      if (Buffer.byteLength(JSON.stringify(plan.body), 'utf8') > 8 * 1024 * 1024) {
        throw new NewApiProviderError('Image2Pro 图片任务请求体超过 8 MiB 限制', {
          code: 'IMAGE_TASK_REQUEST_TOO_LARGE',
          retryable: false,
        });
      }
      if (onRequestPrompt) {
        await reportRequestPrompt({
          snapshot,
          provider: 'newapi',
          mediaType: 'image',
          requestIdentity: 'POST /images/tasks#1',
          onRequestPrompt,
          runId,
          attempt,
          format: 'plain',
          parts: [{ order: 0, text: plan.prompt }],
          resources: imagePromptResources(plan.sourceImages, [this.apiKey]),
        });
      }
      const pendingPayload = imageTaskPayloadSummary(
        'submitting',
        snapshot.modelAlias,
        undefined,
        undefined,
        requestIds,
        requestFingerprint,
      );
      if (!onProviderJob) {
        throw new NewApiProviderError('创建图片任务前必须提供任务状态持久化回调', {
          code: 'IMAGE_TASK_PERSISTENCE_REQUIRED',
          providerPayload: pendingPayload,
          retryable: false,
        });
      }
      try {
        await onProviderJob({
          provider: 'newapi',
          status: 'submitted',
          progress: 0,
          payload: pendingPayload,
        });
      } catch {
        throw new NewApiProviderError('图片任务提交意图持久化失败', {
          code: 'IMAGE_TASK_PERSISTENCE_FAILED',
          providerPayload: pendingPayload,
          retryable: false,
        });
      }
      throwIfProviderSignalAborted(signal);

      let submission: { payload: Record<string, unknown> } & NewApiRequestIds;
      try {
        submission = await this.requestImageTaskJson(
          `${this.baseUrl}/images/tasks`,
          'POST',
          plan.body,
          imageTaskIdempotencyKey(snapshot, existingProviderJob),
          signal,
          snapshot.executionBindings?.[snapshot.targetNodeId]?.authority,
        );
      } catch (error) {
        if (error instanceof NewApiProviderError && !error.retryable) throw error;
        throw new NewApiProviderError(
          `${error instanceof Error ? error.message : 'Image2Pro 图片任务创建请求失败'} Image2Pro 图片任务创建结果未知，请先核对平台任务状态；因无法确认任务是否已创建，不要立即重复提交。`,
          {
            status: error instanceof NewApiProviderError ? error.status : undefined,
            code: 'IMAGE_TASK_SUBMISSION_UNKNOWN',
            requestId: error instanceof NewApiProviderError ? error.requestId : undefined,
            newApiRequestId:
              error instanceof NewApiProviderError ? error.newApiRequestId : undefined,
            providerPayload: pendingPayload,
            retryable: true,
          },
        );
      }
      requestIds.requestId = submission.requestId;
      requestIds.newApiRequestId = submission.newApiRequestId;
      platformJobId = imageTaskPlatformId(submission.payload);
      if (!platformJobId) {
        throw new NewApiProviderError('Image2Pro 图片创建响应缺少平台任务 ID；不要重复提交。', {
          code: 'IMAGE_TASK_ID_MISSING',
          ...requestIds,
          providerPayload: pendingPayload,
          retryable: true,
        });
      }
      creationPayload = submission.payload;
    }

    const submittedPayload = imageTaskPayloadSummary(
      'submitted',
      snapshot.modelAlias,
      creationPayload ? imageTaskStatus(creationPayload) : undefined,
      creationPayload ? imageTaskProgressValue(creationPayload) : undefined,
      requestIds,
    );
    try {
      await onProviderJob?.({
        provider: 'newapi',
        platformJobId,
        status: 'submitted',
        progress: Math.max(5, existingProviderJob?.progress ?? 0),
        payload: submittedPayload,
      });
    } catch {
      throw new NewApiProviderError('图片平台任务 ID 持久化失败', {
        code: 'IMAGE_TASK_JOB_PERSISTENCE_FAILED',
        ...requestIds,
        platformJobId,
        providerPayload: submittedPayload,
        retryable: false,
      });
    }
    try {
      await reportProgress?.(Math.max(5, existingProviderJob?.progress ?? 0));
    } catch {
      throw new NewApiProviderError('图片任务进度回调失败', {
        code: 'IMAGE_TASK_PROGRESS_FAILED',
        ...requestIds,
        platformJobId,
        providerPayload: submittedPayload,
        retryable: false,
      });
    }
    throwIfProviderSignalAborted(signal, platformJobId);

    let lastStatus: string | undefined;
    for (
      let pollAttempt = 1;
      this.imageTaskMaxPollAttempts === undefined || pollAttempt <= this.imageTaskMaxPollAttempts;
      pollAttempt += 1
    ) {
      if (this.imageTaskPollIntervalMs > 0)
        await delay(this.imageTaskPollIntervalMs, signal, platformJobId);
      try {
        const response = await this.requestImageTaskJson(
          `${this.baseUrl}/images/tasks/${encodeURIComponent(platformJobId)}`,
          'GET',
          undefined,
          undefined,
          signal,
        );
        requestIds.pollRequestId = response.requestId ?? requestIds.pollRequestId;
        requestIds.pollNewApiRequestId = response.newApiRequestId ?? requestIds.pollNewApiRequestId;
        if (
          imageTaskPlatformId(response.payload) &&
          imageTaskPlatformId(response.payload) !== platformJobId
        )
          throw new NewApiProviderError('Image2Pro 图片查询返回了不同的平台任务身份', {
            code: 'IMAGE_TASK_ID_MISMATCH',
            retryable: false,
          });
        lastStatus = imageTaskStatus(response.payload);
        const progress = imageTaskProgressValue(response.payload);
        const accountingStatus = imageTaskAccountingStatus(response.payload);
        if (
          (lastStatus === 'failed' && accountingStatus !== 'refund_pending') ||
          lastStatus === 'cancelled'
        ) {
          const summary = imageTaskPayloadSummary(
            'failed',
            snapshot.modelAlias,
            lastStatus,
            progress,
            requestIds,
          );
          try {
            await onProviderJob?.({
              provider: 'newapi',
              platformJobId,
              status: lastStatus,
              progress: progress ?? existingProviderJob?.progress ?? 5,
              payload: summary,
            });
          } catch {
            throw new NewApiProviderError('图片任务终态持久化失败', {
              code: 'IMAGE_TASK_JOB_PERSISTENCE_FAILED',
              ...requestIds,
              platformJobId,
              providerPayload: summary,
              retryable: false,
            });
          }
          const providerError = extractProviderError(response.payload, [this.apiKey]);
          throw new NewApiProviderError(
            formatDetailedProviderError({
              action: 'Image2Pro 图片生成',
              code:
                providerError.code ??
                (lastStatus === 'cancelled' ? 'IMAGE_TASK_CANCELLED' : 'IMAGE_TASK_FAILED'),
              requestId: providerError.requestId ?? response.requestId,
              providerMessage: providerError.message ?? `供应商任务状态为 ${lastStatus}`,
            }),
            {
              code:
                providerError.code ??
                (lastStatus === 'cancelled' ? 'IMAGE_TASK_CANCELLED' : 'IMAGE_TASK_FAILED'),
              ...requestIds,
              platformJobId,
              providerPayload: summary,
              retryable: false,
            },
          );
        }
        if (lastStatus === 'completed') {
          let output: ImageProviderOutput;
          try {
            output = parseImageOutput(imageTaskOutputPayload(response.payload), {
              ...snapshot,
              // The async task whitelist drops unsupported output-format options.
              parameters: {},
            });
          } catch (error) {
            throw imageTaskJobError(
              error,
              platformJobId,
              imageTaskPayloadSummary(
                'completed',
                snapshot.modelAlias,
                lastStatus,
                100,
                requestIds,
              ),
              [this.apiKey],
            );
          }
          const completedPayload = imageTaskPayloadSummary(
            'completed',
            snapshot.modelAlias,
            lastStatus,
            100,
            requestIds,
          );
          try {
            await onProviderJob?.({
              provider: 'newapi',
              platformJobId,
              status: 'succeeded',
              progress: 100,
              payload: completedPayload,
            });
          } catch {
            throw new NewApiProviderError('图片任务完成状态持久化失败', {
              code: 'IMAGE_TASK_JOB_PERSISTENCE_FAILED',
              ...requestIds,
              platformJobId,
              providerPayload: completedPayload,
              retryable: false,
            });
          }
          try {
            await reportProgress?.(100);
          } catch {
            throw new NewApiProviderError('图片任务进度回调失败', {
              code: 'IMAGE_TASK_PROGRESS_FAILED',
              ...requestIds,
              platformJobId,
              providerPayload: completedPayload,
              retryable: false,
            });
          }
          throwIfProviderSignalAborted(signal, platformJobId);
          const usage =
            parseProviderUsage(response.payload) ??
            (creationPayload ? parseProviderUsage(creationPayload) : undefined);
          return {
            result: {
              provider: 'newapi',
              summary: `New API 已完成 ${target.data.label}`,
              targetNodeId: target.id,
              mediaType: 'image',
              inputCount: snapshot.inputs.length,
            },
            output,
            providerJob: {
              provider: 'newapi',
              platformJobId,
              status: 'succeeded',
              progress: 100,
              payload: completedPayload,
            },
            ...(usage ? { usage } : {}),
          };
        }
        if (!isImageTaskInProgress(lastStatus) && accountingStatus !== 'refund_pending') {
          throw new NewApiProviderError('Image2Pro 图片查询返回了无法识别的任务状态', {
            code: 'IMAGE_TASK_STATUS_UNKNOWN',
            ...requestIds,
            platformJobId,
            providerPayload: imageTaskPayloadSummary(
              'polling',
              snapshot.modelAlias,
              lastStatus,
              progress,
              requestIds,
            ),
            retryable: false,
          });
        }
        const pollPayload = imageTaskPayloadSummary(
          'polling',
          snapshot.modelAlias,
          lastStatus,
          progress,
          requestIds,
          undefined,
          accountingStatus,
        );
        try {
          await onProviderJob?.({
            provider: 'newapi',
            platformJobId,
            status: 'running',
            progress: Math.min(99, Math.max(5, progress ?? existingProviderJob?.progress ?? 5)),
            payload: pollPayload,
          });
        } catch {
          throw new NewApiProviderError('图片任务状态持久化失败', {
            code: 'IMAGE_TASK_JOB_PERSISTENCE_FAILED',
            ...requestIds,
            platformJobId,
            providerPayload: pollPayload,
            retryable: false,
          });
        }
        try {
          await reportProgress?.(Math.min(99, Math.max(5, progress ?? 5)));
        } catch {
          throw new NewApiProviderError('图片任务进度回调失败', {
            code: 'IMAGE_TASK_PROGRESS_FAILED',
            ...requestIds,
            platformJobId,
            providerPayload: pollPayload,
            retryable: false,
          });
        }
        throwIfProviderSignalAborted(signal, platformJobId);
      } catch (error) {
        if (
          error instanceof NewApiProviderError &&
          error.retryable &&
          (this.imageTaskMaxPollAttempts === undefined ||
            pollAttempt < this.imageTaskMaxPollAttempts)
        )
          continue;
        throw imageTaskJobError(
          error,
          platformJobId,
          imageTaskPayloadSummary(
            'polling',
            snapshot.modelAlias,
            lastStatus,
            undefined,
            requestIds,
          ),
          [this.apiKey],
        );
      }
    }
    throw new NewApiProviderError('Image2Pro 图片任务仍在处理中，已保留平台任务供后续恢复查询。', {
      code: 'IMAGE_TASK_POLL_LIMIT',
      ...requestIds,
      platformJobId,
      providerPayload: imageTaskPayloadSummary(
        'polling',
        snapshot.modelAlias,
        lastStatus,
        undefined,
        requestIds,
      ),
      retryable: true,
    });
  }

  /** Image2Pro 任务端点仅使用 JSON，并按现有 Provider 超时/取消边界读取响应。 */
  private async requestImageTaskJson(
    url: string,
    method: 'GET' | 'POST',
    body?: Record<string, unknown>,
    idempotencyKey?: string,
    externalSignal?: AbortSignal,
    authority?: NewApiExecutionAuthority,
  ): Promise<{ payload: Record<string, unknown> } & NewApiRequestIds> {
    const abortContext = createProviderAbortContext(this.timeoutMs, externalSignal);
    let requestIds: NewApiRequestIds = {};
    try {
      throwIfProviderSignalAborted(externalSignal);
      const response = await this.fetchImpl(url, {
        method,
        redirect: 'error',
        ...(body ? { body: JSON.stringify(body) } : {}),
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          accept: 'application/json',
          ...(method === 'POST' ? newApiExecutionHeaders(authority) : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...(method === 'POST' && idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        signal: abortContext.signal,
      });
      requestIds = responseRequestIds(response, [this.apiKey]);
      const payload = await readResponsePayload(
        response,
        this.maxResponseBytes,
        abortContext.signal,
      );
      throwIfProviderSignalAborted(externalSignal);
      if (!response.ok)
        throw providerResponseError(
          response,
          payload,
          [this.apiKey],
          method === 'POST' ? '图片任务创建' : '图片任务查询',
        );
      if (!isRecord(payload) || isBinaryResponsePayload(payload))
        throw new NewApiProviderError('Image2Pro 图片任务响应不是有效 JSON', {
          ...requestIds,
          retryable: false,
        });
      const bodyRequestId = [payload.request_id, payload.requestId]
        .map((value) => sanitizeProviderDiagnosticField(value, [this.apiKey]))
        .find((value) => value !== undefined);
      return {
        payload,
        ...requestIds,
        ...(requestIds.requestId || bodyRequestId
          ? { requestId: requestIds.requestId ?? bodyRequestId }
          : {}),
      };
    } catch (error) {
      if (error instanceof NewApiProviderError)
        throw withNewApiRequestIds(error, requestIds, [this.apiKey]);
      if (abortContext.wasExternallyAborted())
        throw withNewApiRequestIds(providerCancellationError(), requestIds, [this.apiKey]);
      const causeCode = readNetworkErrorCauseCode(error);
      const isTimeout =
        getErrorName(error) === 'AbortError' ||
        causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
        causeCode === 'UND_ERR_BODY_TIMEOUT';
      throw new NewApiProviderError(
        isTimeout
          ? causeCode
            ? `New API 请求超时（${causeCode}）`
            : 'New API 请求超时'
          : formatProviderNetworkError(error, [this.apiKey]),
        { code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR', retryable: true, ...requestIds },
      );
    } finally {
      abortContext.cleanup();
    }
  }

  private audioPayload(
    snapshot: RunSnapshot,
    label: string,
    nodePrompt?: string,
    nodePromptDocument?: PromptDocument,
    resolvedMentions?: readonly ResolvedMention[],
  ) {
    const input = resolveSinglePromptInput(
      snapshot,
      label,
      nodePrompt,
      'audio',
      nodePromptDocument,
    );
    const content = endpointReferenceContent(snapshot, resolvedMentions);
    return {
      ...providerParameters(snapshot.parameters, 'audio'),
      model: snapshot.modelAlias,
      input,
      ...(content.length ? { metadata: { content } } : {}),
    };
  }

  /** 返回内容及脱敏请求关联 ID；同步 completion ID 不属于视频平台任务身份。 */
  private async request(
    path: string,
    body: Record<string, unknown> | FormData,
    idempotencyKey: string,
    externalSignal?: AbortSignal,
    authority?: NewApiExecutionAuthority,
  ): Promise<{ payload: unknown } & NewApiRequestIds> {
    const abortContext = createProviderAbortContext(this.timeoutMs, externalSignal);
    let requestIds: NewApiRequestIds = {};
    try {
      throwIfProviderSignalAborted(externalSignal);
      const isForm = body instanceof FormData;
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          ...newApiExecutionHeaders(authority),
          'idempotency-key': idempotencyKey,
          ...(isForm ? {} : { 'content-type': 'application/json' }),
        },
        body: isForm ? body : JSON.stringify(body),
        signal: abortContext.signal,
      });
      requestIds = responseRequestIds(response, [this.apiKey]);
      if (externalSignal?.aborted) discardResponseBody(response);
      throwIfProviderSignalAborted(externalSignal);
      const payload = await readResponsePayload(
        response,
        this.maxResponseBytes,
        abortContext.signal,
      );
      throwIfProviderSignalAborted(externalSignal);
      if (!response.ok) {
        throw providerResponseError(response, payload, [this.apiKey], '模型调用');
      }
      const bodyRequestId = isRecord(payload)
        ? [payload.request_id, payload.requestId, payload.id]
            .map((value) => sanitizeProviderDiagnosticField(value, [this.apiKey]))
            .find((value) => value !== undefined)
        : undefined;
      const requestId = requestIds.requestId ?? bodyRequestId;
      return { payload, ...requestIds, ...(requestId ? { requestId } : {}) };
    } catch (error) {
      if (error instanceof NewApiProviderError)
        throw withNewApiRequestIds(error, requestIds, [this.apiKey]);
      if (abortContext.wasExternallyAborted()) {
        throw withNewApiRequestIds(providerCancellationError(), requestIds, [this.apiKey]);
      }
      const causeCode = readNetworkErrorCauseCode(error);
      const isTimeout =
        getErrorName(error) === 'AbortError' ||
        causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
        causeCode === 'UND_ERR_BODY_TIMEOUT';
      throw new NewApiProviderError(
        isTimeout
          ? causeCode
            ? `New API 请求超时（${causeCode}）`
            : 'New API 请求超时'
          : formatProviderNetworkError(error, [this.apiKey]),
        {
          code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
          retryable: true,
          ...requestIds,
        },
      );
    } finally {
      abortContext.cleanup();
    }
  }
}

/** 已实现的新建视频合同；Sora multipart 尚未实现，禁止隐式兼容。 */
export const NEW_API_VIDEO_CONTRACTS = [
  'newapi-video-v1',
  'newapi-unified-v1',
  'legacy-v1',
] as const;

/** 新建视频任务可选择的契约；默认由 API/Worker 配置，构造器未指定时仍为 legacy-v1。 */
export type NewApiVideoContract = (typeof NEW_API_VIDEO_CONTRACTS)[number];

/** 历史冻结标识与新建合同相同，避免把已提交任务迁到另一条路径。 */
type FrozenVideoContract = NewApiVideoContract;

/** 判断环境变量或冻结合同是否属于已实现的视频协议。 */
export function isNewApiVideoContract(value: unknown): value is NewApiVideoContract {
  return (NEW_API_VIDEO_CONTRACTS as readonly string[]).includes(String(value));
}

/** 视频执行选项；构造器默认 legacy，新任务可显式选官方统一协议。 */
export type NewApiVideoProviderOptions = NewApiProviderOptions & {
  /** Retain an in-flight create response so Worker cancellation can refund its task. */
  awaitSubmissionOnCancel?: boolean;
  /** 仅用于尚未冻结合同的新任务；恢复优先使用 providerJob.payload.contract。 */
  videoContract?: NewApiVideoContract;
  /** 查询等待基数，单位毫秒；允许 0 供隔离测试使用。 */
  pollIntervalMs?: number;
  /** 仅供隔离测试显式限制查询次数；生产默认持续查询，直到任务终态或主动取消。 */
  maxPollAttempts?: number;
  /** 内联交付的显式字节上限；默认受保护视频文件 200 MiB，其他内容 50 MiB。 */
  maxContentBytes?: number;
  /**
   * 受保护视频的交付方式：`inline` 下载到内存并返回 base64（默认，兼容内存执行器）；
   * `url` 只返回受保护的源地址，由归档器带凭据流式下载，避免大视频受内存上限限制。
   */
  videoContentDelivery?: 'inline' | 'url';
};

/** 已解析的视频查询结果；媒体元数据只保留已确认的数值字段。 */
type VideoPollResult = {
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  providerStatus?: string;
  progress?: number;
  payload: Record<string, unknown>;
  outputUrl?: string;
  error?: string;
  usage?: ProviderUsage;
  outputFormat?: string;
  mediaMetadata?: Record<string, number>;
};

const defaultResponseContentLimit = 50 * 1024 * 1024;
const defaultVideoContentLimit = 50 * 1024 * 1024;
const newApiVideoJobsPath = '/videos';
const newApiVideoCreatePath = `${newApiVideoJobsPath}/generations`;
const maxUnexplainedVideoFailureRechecks = 3;
// LL 网关创建成功后，短时间内可能还查不到上游任务。只复核同一个平台 ID。
const llFullReferenceModel = 'LL- 2.5 满参（满血）';
const maxMissingTaskPolls = 6;

function isMissingUpstreamTask(poll: VideoPollResult): boolean {
  return (
    poll.status === 'failed' &&
    poll.providerStatus !== 'expired' &&
    /^upstream task not found(?:\s*\(request id:[^)]*\))?$/i.test(poll.error ?? '')
  );
}

/**
 * 按冻结契约执行官方统一视频或历史网关任务，不混入 Sora multipart 字段。
 * 新建任务必须先通过 onProviderJob 持久化合同；已有 ID 不重新 POST。
 */
export class NewApiVideoProvider {
  private readonly awaitSubmissionOnCancel: boolean;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly pollIntervalMs: number;
  private readonly maxPollAttempts?: number;
  private readonly maxContentBytes: number;
  private readonly maxVideoDownloadBytes: number;
  private readonly maxResponseBytes: number;
  private readonly videoContentDelivery: 'inline' | 'url';
  /** 新任务默认合同，不覆盖历史任务的冻结合同。 */
  private readonly videoContract: NewApiVideoContract;

  /** 校验连接与轮询配置；不发请求，未知合同直接抛出 TypeError。 */
  constructor(options: NewApiVideoProviderOptions) {
    this.awaitSubmissionOnCancel = options.awaitSubmissionOnCancel === true;
    this.videoContract = options.videoContract ?? 'legacy-v1';
    if (!isNewApiVideoContract(this.videoContract)) {
      throw new TypeError(
        '不支持的视频合同；仅允许 newapi-video-v1、newapi-unified-v1 或 legacy-v1',
      );
    }
    this.baseUrl = normalizeNewApiBaseUrl(options.baseUrl);
    if (shouldRequireHttps(options.requireHttps) && !this.baseUrl.startsWith('https://')) {
      throw new TypeError('生产环境 New API Base URL 必须使用 HTTPS');
    }
    this.apiKey = options.apiKey;
    this.timeoutMs = positiveInteger(options.timeoutMs, 900_000, 'timeoutMs');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.pollIntervalMs = nonNegativeInteger(options.pollIntervalMs, 2_000, 'pollIntervalMs');
    this.maxPollAttempts =
      options.maxPollAttempts === undefined
        ? undefined
        : positiveInteger(options.maxPollAttempts, 1, 'maxPollAttempts');
    this.maxContentBytes = positiveInteger(
      options.maxContentBytes,
      defaultVideoContentLimit,
      'maxContentBytes',
    );
    this.maxVideoDownloadBytes =
      options.maxContentBytes === undefined ? VIDEO_FILE_MAX_BYTES : this.maxContentBytes;
    this.maxResponseBytes = positiveInteger(
      options.maxResponseBytes,
      defaultResponseContentLimit,
      'maxResponseBytes',
    );
    this.videoContentDelivery = options.videoContentDelivery ?? 'inline';
  }

  /**
   * 执行或恢复视频任务；新建要求先落盘合同，返回媒体、usage 与脱敏任务摘要。
   * @throws 只读恢复缺少有效平台身份或显式冻结合同时，在请求和回调前抛出不可重试的脱敏错误。
   */
  execute(request: NewApiProviderRequest): Promise<ProviderExecution<VideoProviderOutput>> {
    const files = request.upscaleFiles;
    const execution = this.executeVideo(request);
    return files ? execution.finally(() => files.clear()) : execution;
  }

  private async executeVideo({
    snapshot,
    reportProgress,
    providerJob: existingProviderJob,
    resumeOnly,
    onProviderJob,
    resolvedMentions,
    upscaleFiles,
    signal,
    runId,
    attempt,
    onRequestPrompt,
  }: NewApiProviderRequest): Promise<ProviderExecution<VideoProviderOutput>> {
    if (resumeOnly) {
      if (existingProviderJob && existingProviderJob.provider !== 'newapi') {
        throw new NewApiProviderError('已有平台任务与 New API Provider 不匹配', {
          code: 'VIDEO_PROVIDER_MISMATCH',
          retryable: false,
        });
      }
      if (!existingProviderJob || !normalizeErrorField(existingProviderJob.platformJobId)) {
        throw new NewApiProviderError('视频只读恢复必须提供已有平台任务 ID', {
          code: 'VIDEO_RESUME_JOB_REQUIRED',
          retryable: false,
        });
      }
      const frozenContract = existingProviderJob.payload?.contract;
      if (typeof frozenContract !== 'string' || !isNewApiVideoContract(frozenContract)) {
        throw new NewApiProviderError('视频只读恢复必须提供有效的显式冻结合同', {
          code: 'VIDEO_CONTRACT_UNSUPPORTED',
          platformJobId: sanitizeProviderDiagnosticField(existingProviderJob.platformJobId, [
            this.apiKey,
          ]),
          retryable: false,
        });
      }
    }
    throwIfProviderSignalAborted(
      signal,
      existingProviderJob?.provider === 'newapi' ? existingProviderJob.platformJobId : undefined,
    );
    const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
    if (!target) throw new NewApiProviderError('run target node is missing from snapshot');
    if (target.data.mediaType !== 'video') {
      throw new NewApiProviderError('NewApiVideoProvider 只能执行视频节点');
    }
    if (target.data.mode !== 'generate') {
      throw new NewApiProviderError('当前视频接口仅支持 generate 模式');
    }
    if (existingProviderJob && existingProviderJob.provider !== 'newapi') {
      throw new NewApiProviderError('已有平台任务与 New API Provider 不匹配', {
        code: 'VIDEO_PROVIDER_MISMATCH',
        retryable: false,
      });
    }
    const upscale = isVideoUpscaleModel(snapshot.modelAlias);
    const contract = resolveVideoContract(
      existingProviderJob,
      upscale ? 'newapi-video-v1' : this.videoContract,
    );
    const unified = contract === 'newapi-unified-v1';
    const openaiVideo = contract === 'newapi-video-v1';
    const manju = openaiVideo && snapshot.modelAlias === MANJU_SEEDANCE_MODEL;
    const confirmMissingTask = openaiVideo && snapshot.modelAlias === llFullReferenceModel;
    const yuanliu = Boolean(yuanliuVideoContractForModel(snapshot.modelAlias));
    let platformJobId = normalizeErrorField(existingProviderJob?.platformJobId);
    const jobsPath = videoJobsPath(contract);
    if (platformJobId) upscaleFiles?.clear();
    const requestIds: NewApiRequestIds = {
      requestId: sanitizeProviderDiagnosticField(existingProviderJob?.payload?.requestId, [
        this.apiKey,
      ]),
      newApiRequestId: verifiedNewApiRequestId(existingProviderJob?.payload?.newApiRequestId, [
        this.apiKey,
      ]),
      pollRequestId: sanitizeProviderDiagnosticField(existingProviderJob?.payload?.pollRequestId, [
        this.apiKey,
      ]),
      pollNewApiRequestId: verifiedNewApiRequestId(
        existingProviderJob?.payload?.pollNewApiRequestId,
        [this.apiKey],
      ),
    };
    let submissionUsage: ProviderUsage | undefined;
    let creationPayload: Record<string, unknown> | undefined;
    let initialPhase: 'submitted' | 'resumed' = 'resumed';
    if (!platformJobId) {
      if (existingProviderJob?.payload?.phase === 'submitting') {
        throw new NewApiProviderError('New API 视频创建结果未知，请先核对平台任务状态', {
          code: 'VIDEO_SUBMISSION_UNKNOWN',
          ...requestIds,
          providerPayload: videoJobPayloadSummary(
            contract,
            'submitting',
            snapshot.modelAlias,
            undefined,
            undefined,
            undefined,
            requestIds,
          ),
          retryable: false,
        });
      }
      // 已受理任务只按冻结合同查询；原素材失效或新增参数校验不得阻断取回结果。
      if (upscale && !openaiVideo) {
        throw new NewApiProviderError('视频超分需要 newapi-video-v1 合同', {
          code: 'VIDEO_CONTRACT_UNSUPPORTED',
          retryable: false,
        });
      }
      const { inputs: absorbedMentionInputs, absorbedMentionIds } =
        collectAbsorbedVideoMentionInputs(snapshot, resolvedMentions);
      assertPromptMentionsUnsupported(
        'video',
        snapshot,
        target.data.promptDocument,
        resolvedMentions,
        absorbedMentionIds,
      );
      const idempotencyKey = standardRequestIdempotencyKey(snapshot, existingProviderJob);
      let body: Record<string, unknown> | FormData;
      let promptCapture: RequestPromptPayload | undefined;
      if (upscale) {
        const upload = videoUpscaleRequest(
          snapshot,
          absorbedMentionInputs,
          [this.apiKey],
          upscaleFiles,
        );
        body = upload.body;
        if (onRequestPrompt) {
          promptCapture = { format: 'plain', parts: [], resources: upload.resources };
        }
      } else {
        const inputs = mapVideoInputs(snapshot, absorbedMentionInputs);
        const videoPromptDocument = renderVideoPromptReferences(
          snapshot,
          target.data.promptDocument,
          inputs,
          contract,
        );
        const mapPayload = manju
          ? manjuVideoPayload
          : unified
            ? unifiedVideoPayload
            : openaiVideo
              ? openaiVideoPayload
              : videoPayload;
        const mappedBody = mapPayload(
          snapshot,
          target.data.label,
          target.data.prompt,
          inputs,
          videoPromptDocument,
        );
        // Manju 的 metadata 只回显用户数据，不能经过通用 content 合并或被当成素材记录。
        body = manju ? mappedBody : openVideoRequestBody(snapshot, mappedBody, inputs);
        if (onRequestPrompt) {
          promptCapture = {
            format: 'plain',
            parts: [{ order: 0, text: sentPromptText(body) }],
            resources: videoPromptResources(snapshot, body, inputs, [this.apiKey], manju),
            // 只有真正写入创建体的负向字段才进入记录，画布上的编辑值不参与。
            negativeText: normalizeErrorField(
              body.negative_prompt ??
                body.negativePrompt ??
                (!manju && isRecord(body.metadata) && isRecord(body.metadata.input)
                  ? body.metadata.input.negative_prompt
                  : undefined),
            ),
          };
        }
      }
      const pendingPayload = videoJobPayloadSummary(contract, 'submitting', snapshot.modelAlias);
      // 记录必须先于合同落盘：记录失败时不写 submitting 标记，避免留下
      // 与供应商无法核对的任务状态。两者都在创建 POST 之前完成。
      // 未接线时不增加等待点，保持原有的同步推进到时序。
      if (promptCapture) {
        await reportRequestPrompt({
          snapshot,
          provider: 'newapi',
          mediaType: 'video',
          requestIdentity: `POST ${videoCreatePath(contract)}#1`,
          onRequestPrompt,
          runId,
          attempt,
          ...promptCapture,
        });
      }
      if (!onProviderJob) {
        throw new NewApiProviderError('创建视频前必须提供合同持久化回调', {
          code: 'VIDEO_CONTRACT_PERSISTENCE_REQUIRED',
          providerPayload: pendingPayload,
          retryable: false,
        });
      }
      try {
        await onProviderJob({
          provider: 'newapi',
          status: 'queued',
          progress: 0,
          payload: pendingPayload,
        });
      } catch {
        throw new NewApiProviderError('视频合同持久化失败', {
          code: 'VIDEO_CONTRACT_PERSISTENCE_FAILED',
          providerPayload: pendingPayload,
          retryable: false,
        });
      }
      throwIfProviderSignalAborted(signal);
      // 创建可能已经被接受，响应丢失时不重发；稳定 key 不证明供应商支持去重。
      let submission: { payload: Record<string, unknown> } & NewApiRequestIds;
      try {
        submission = await this.requestJson(
          `${this.baseUrl}${videoCreatePath(contract)}`,
          'POST',
          body,
          idempotencyKey,
          this.awaitSubmissionOnCancel ? undefined : signal,
          contract,
          snapshot.executionBindings?.[snapshot.targetNodeId]?.authority,
        );
      } catch (error) {
        // 已收到明确拒绝（无渠道、参数错误等）时任务未创建，直接展示供应商诊断。
        if (error instanceof NewApiProviderError && isDefiniteProviderRejection(error)) {
          throw error;
        }
        // 超时/网络/5xx 等可能已受理，禁止自动重建，但仍保留原始失败细节。
        if (!(error instanceof NewApiProviderError) || error.retryable) {
          const original =
            error instanceof NewApiProviderError
              ? error.message
              : error instanceof Error
                ? sanitizeProviderErrorMessage(error.message, [this.apiKey])
                : '供应商未返回具体错误说明。';
          throw new NewApiProviderError(
            `${original} New API 视频创建结果未知，请先核对平台任务状态；因无法确认任务是否已创建，不要立即重复提交。`,
            {
              status: error instanceof NewApiProviderError ? error.status : undefined,
              code: 'VIDEO_SUBMISSION_UNKNOWN',
              requestId: error instanceof NewApiProviderError ? error.requestId : undefined,
              newApiRequestId:
                error instanceof NewApiProviderError ? error.newApiRequestId : undefined,
              providerPayload: pendingPayload,
              retryable: false,
            },
          );
        }
        throw error;
      } finally {
        upscaleFiles?.clear();
      }
      platformJobId = videoPlatformId(submission.payload, contract, snapshot.modelAlias);
      requestIds.requestId = submission.requestId;
      requestIds.newApiRequestId = submission.newApiRequestId;
      if (!platformJobId) {
        throw new NewApiProviderError(
          `New API 视频创建响应缺少 ${unified ? 'task_id' : openaiVideo ? 'id' : 'request_id'}`,
          {
            code: 'VIDEO_REQUEST_ID_MISSING',
            ...requestIds,
            providerPayload: pendingPayload,
            retryable: false,
          },
        );
      }
      creationPayload = submission.payload;
      initialPhase = 'submitted';
    }
    const creationState = creationPayload
      ? readNewApiVideoState(creationPayload, unified)
      : undefined;
    const initialPayload = videoJobPayloadSummary(
      contract,
      initialPhase,
      snapshot.modelAlias,
      creationState?.providerStatus,
      creationState?.progress,
      undefined,
      requestIds,
    );
    const submittedProviderJob: ProviderJobUpdate = {
      provider: 'newapi',
      platformJobId,
      status: 'submitted',
      ...(creationState?.progress !== undefined ? { progress: creationState.progress } : {}),
      payload: initialPayload,
    };
    try {
      await onProviderJob?.(submittedProviderJob);
    } catch (error) {
      throw new NewApiProviderError('视频平台任务 ID 持久化失败', {
        code: 'VIDEO_JOB_PERSISTENCE_FAILED',
        ...requestIds,
        platformJobId,
        providerPayload: initialPayload,
        retryable: false,
      });
    }
    throwIfProviderSignalAborted(signal, platformJobId);

    if (creationPayload && creationState) {
      submissionUsage = parseProviderUsage(creationPayload);
      let unifiedCreation: VideoPollResult | undefined;
      if (unified) {
        try {
          unifiedCreation = parseUnifiedVideoPollResult(creationPayload, [this.apiKey], true);
        } catch (error) {
          throw videoJobError(error, platformJobId, initialPayload, [this.apiKey]);
        }
      }
      const creationStatus = creationState.providerStatus;
      if (
        creationStatus &&
        ['failed', 'error', 'expired', 'cancelled', 'canceled'].includes(creationStatus)
      ) {
        const terminal = unifiedCreation ?? parseVideoPollResult(creationPayload, [this.apiKey]);
        if (
          !needsVideoFailureConfirmation(terminal) &&
          !(confirmMissingTask && isMissingUpstreamTask(terminal))
        ) {
          const providerPayload = videoJobPayloadSummary(
            contract,
            'failed',
            snapshot.modelAlias,
            terminal.providerStatus,
            terminal.progress,
            undefined,
            requestIds,
          );
          throw new NewApiProviderError(
            videoTerminalFailureMessage(terminal, platformJobId, snapshot.modelAlias),
            {
              code:
                terminal.status === 'cancelled'
                  ? 'VIDEO_GENERATION_CANCELLED'
                  : 'VIDEO_GENERATION_FAILED',
              ...requestIds,
              platformJobId,
              providerPayload,
              retryable: false,
            },
          );
        }
      } else {
        await reportVideoProgress(reportProgress, creationState.progress, platformJobId);
        throwIfProviderSignalAborted(signal, platformJobId);
      }
    }

    let lastPoll: VideoPollResult | undefined;
    let unexplainedFailureRechecks = 0;
    let missingPolls = 0;
    // 0 仅供隔离测试。避免用默认的两秒间隔过早查询新建任务。
    const pollInterval =
      (manju || confirmMissingTask) && this.pollIntervalMs > 0
        ? Math.max(10_000, this.pollIntervalMs)
        : this.pollIntervalMs;
    for (
      let attempt = 1;
      this.maxPollAttempts === undefined || attempt <= this.maxPollAttempts;
      attempt += 1
    ) {
      const waitMs =
        manju || confirmMissingTask ? pollInterval : videoPollDelay(pollInterval, attempt);
      if (waitMs > 0) await delay(waitMs, signal, platformJobId);
      let recheckFailure = false;
      try {
        const statusResponse = await this.requestJson(
          `${this.baseUrl}${jobsPath}/${encodeURIComponent(platformJobId)}`,
          'GET',
          undefined,
          undefined,
          signal,
        );
        requestIds.pollRequestId = statusResponse.requestId ?? requestIds.pollRequestId;
        requestIds.pollNewApiRequestId =
          statusResponse.newApiRequestId ?? requestIds.pollNewApiRequestId;
        const polledId = videoPlatformId(statusResponse.payload, contract, snapshot.modelAlias);
        if ((unified || (openaiVideo && (yuanliu || upscale))) && polledId !== platformJobId) {
          throw new NewApiProviderError('New API 视频查询返回了不同的平台任务身份', {
            code: 'VIDEO_TASK_ID_MISMATCH',
            retryable: false,
          });
        }
        if (
          (openaiVideo || (resumeOnly && contract === 'legacy-v1')) &&
          polledId &&
          polledId !== platformJobId
        ) {
          throw new NewApiProviderError('New API 视频查询返回了不同的平台任务身份', {
            code: 'VIDEO_TASK_ID_MISMATCH',
            retryable: false,
          });
        }
        lastPoll = unified
          ? parseUnifiedVideoPollResult(statusResponse.payload, [this.apiKey])
          : parseVideoPollResult(statusResponse.payload, [this.apiKey]);
        throwIfProviderSignalAborted(signal, platformJobId);
        if (confirmMissingTask && isMissingUpstreamTask(lastPoll)) {
          // 与 HTTP 404 共用预算；不要把网关暂时查无记录的 failed 发布为终态。
          throw new NewApiProviderError(lastPoll.error!, {
            code: 'VIDEO_TASK_NOT_FOUND',
            retryable: false,
          });
        }
        // 部分网关会短暂回报 failed + 100% 且没有原因。只读复核同一任务，
        // 在有限次数内等待明确完成状态，不能仅凭进度认定成功或重新创建。
        recheckFailure =
          needsVideoFailureConfirmation(lastPoll) &&
          unexplainedFailureRechecks < maxUnexplainedVideoFailureRechecks &&
          (this.maxPollAttempts === undefined || attempt < this.maxPollAttempts);
        if (recheckFailure) unexplainedFailureRechecks += 1;
        const statusPayload = videoJobPayloadSummary(
          contract,
          lastPoll.status === 'succeeded' ? 'completed' : 'polling',
          snapshot.modelAlias,
          lastPoll.providerStatus,
          lastPoll.progress,
          lastPoll.mediaMetadata,
          requestIds,
        );
        try {
          await onProviderJob?.({
            provider: 'newapi',
            platformJobId,
            status: recheckFailure
              ? 'running'
              : lastPoll.status === 'failed'
                ? 'failed'
                : lastPoll.status === 'cancelled'
                  ? 'cancelled'
                  : lastPoll.status === 'pending'
                    ? 'submitted'
                    : 'running',
            ...(lastPoll.status === 'succeeded' || recheckFailure
              ? { progress: 99 }
              : lastPoll.progress !== undefined
                ? { progress: lastPoll.progress }
                : {}),
            payload: statusPayload,
          });
        } catch {
          throw new NewApiProviderError('视频任务状态持久化失败', {
            code: 'VIDEO_JOB_PERSISTENCE_FAILED',
            ...requestIds,
            platformJobId,
            providerPayload: statusPayload,
            retryable: false,
          });
        }
      } catch (error) {
        if (error instanceof NewApiProviderError && !error.platformJobId) {
          requestIds.pollRequestId = error.requestId ?? requestIds.pollRequestId;
          requestIds.pollNewApiRequestId = error.newApiRequestId ?? requestIds.pollNewApiRequestId;
        }
        if (
          confirmMissingTask &&
          error instanceof NewApiProviderError &&
          error.code === 'VIDEO_TASK_NOT_FOUND' &&
          (error.status === 404 || error.status === undefined)
        ) {
          throwIfProviderSignalAborted(signal, platformJobId);
          if (
            ++missingPolls < maxMissingTaskPolls &&
            (this.maxPollAttempts === undefined || attempt < this.maxPollAttempts)
          )
            continue;
          // 查不到不能证明生成失败。保留平台 ID 供手动获取，绝不走终态退款或重建。
          throw new NewApiProviderError(
            '上游任务状态未确认（Upstream task not found），请稍后获取原任务资源，不要重复生成。',
            {
              code: 'VIDEO_TASK_UNCONFIRMED',
              status: error.status,
              platformJobId,
              ...requestIds,
              providerPayload: videoJobPayloadSummary(
                contract,
                'polling',
                snapshot.modelAlias,
                undefined,
                undefined,
                undefined,
                requestIds,
              ),
              retryable: false,
            },
          );
        }
        if (
          error instanceof NewApiProviderError &&
          error.retryable &&
          (this.maxPollAttempts === undefined || attempt < this.maxPollAttempts)
        ) {
          continue;
        }
        throw videoJobError(
          error,
          platformJobId,
          videoJobPayloadSummary(
            contract,
            'polling',
            snapshot.modelAlias,
            lastPoll?.providerStatus,
            lastPoll?.progress,
            undefined,
            requestIds,
          ),
          [this.apiKey],
        );
      }

      if (recheckFailure) continue;

      if (lastPoll.status === 'failed' || lastPoll.status === 'cancelled') {
        throw new NewApiProviderError(
          videoTerminalFailureMessage(lastPoll, platformJobId, snapshot.modelAlias),
          {
            code:
              lastPoll.status === 'cancelled'
                ? 'VIDEO_GENERATION_CANCELLED'
                : 'VIDEO_GENERATION_FAILED',
            ...requestIds,
            platformJobId,
            providerPayload: videoJobPayloadSummary(
              contract,
              'failed',
              snapshot.modelAlias,
              lastPoll.providerStatus,
              lastPoll.progress,
              undefined,
              requestIds,
            ),
            retryable: false,
          },
        );
      }

      if (lastPoll.status === 'succeeded') {
        let output: VideoProviderOutput;
        try {
          output = await this.videoOutput(platformJobId, lastPoll, signal, contract);
        } catch (error) {
          throw videoJobError(
            error,
            platformJobId,
            videoJobPayloadSummary(
              contract,
              'completed',
              snapshot.modelAlias,
              lastPoll.providerStatus,
              lastPoll.progress,
              undefined,
              requestIds,
            ),
            [this.apiKey],
          );
        }
        const usage = lastPoll.usage ?? submissionUsage;
        await reportVideoProgress(reportProgress, 100, platformJobId);
        throwIfProviderSignalAborted(signal, platformJobId);
        return {
          result: {
            provider: 'newapi',
            summary: `New API 已完成 ${target.data.label}`,
            targetNodeId: target.id,
            mediaType: 'video',
            inputCount: snapshot.inputs.length,
          },
          output,
          providerJob: {
            ...submittedProviderJob,
            status: 'succeeded',
            progress: 100,
            payload: videoJobPayloadSummary(
              contract,
              'completed',
              snapshot.modelAlias,
              lastPoll.providerStatus,
              lastPoll.progress,
              lastPoll.mediaMetadata,
              requestIds,
            ),
          },
          ...(usage ? { usage } : {}),
        };
      }

      await reportVideoProgress(reportProgress, lastPoll.progress, platformJobId);
      throwIfProviderSignalAborted(signal, platformJobId);
    }

    // 只可能由隔离测试显式配置的查询次数触发；单次 HTTP 超时不会结束已知任务。
    throw new NewApiProviderError('New API 视频任务轮询超时', {
      code: 'VIDEO_POLL_TIMEOUT',
      ...requestIds,
      platformJobId,
      providerPayload: videoJobPayloadSummary(
        contract,
        'polling',
        snapshot.modelAlias,
        lastPoll?.providerStatus,
        lastPoll?.progress,
        undefined,
        requestIds,
      ),
      retryable: true,
    });
  }

  private async videoOutput(
    platformJobId: string,
    poll: VideoPollResult,
    signal?: AbortSignal,
    contract: FrozenVideoContract = 'legacy-v1',
  ): Promise<VideoProviderOutput> {
    throwIfProviderSignalAborted(signal, platformJobId);
    let rawUrl = poll.outputUrl;
    if (contract === 'newapi-video-v1' && Object.hasOwn(poll.payload, 'video_access')) {
      rawUrl = this.directVideoAccessUrl(poll);
    } else if (contract === 'newapi-video-v1' && !rawUrl) {
      // 兼容仅返回 output.url 的完成响应。不能据此向新的同源路径发送凭据。
      const data = isRecord(poll.payload.data) ? poll.payload.data : undefined;
      const output = isRecord(poll.payload.output) ? poll.payload.output : data?.output;
      const candidate = isRecord(output) ? normalizeErrorField(output.url) : undefined;
      if (candidate && /^https:\/\//i.test(candidate) && !this.isProtectedProviderUrl(candidate)) {
        rawUrl = providerRemoteUrl(candidate);
      }
    }
    if (contract === 'newapi-unified-v1' && (!rawUrl || !providerRemoteUrl(rawUrl))) {
      throw new NewApiProviderError('New API 统一视频完成响应缺少有效资源 URL', {
        code: 'VIDEO_OUTPUT_URL_INVALID',
        retryable: false,
      });
    }
    if (rawUrl) {
      const dataUrl = parseDataUrl(rawUrl);
      if (dataUrl?.mimeType.startsWith('video/')) {
        if (this.videoContentDelivery === 'url') {
          // 统一走平台受保护内容地址，由归档器流式下载，避免大体积结果进入内存。
          return {
            mediaType: 'video',
            kind: 'url',
            url: this.protectedContentUrl(platformJobId),
            mimeType: dataUrl.mimeType,
            format: formatFromMimeType(dataUrl.mimeType),
          };
        }
        // Data URL 内容已经在轮询响应里读到内存（受 maxResponseBytes 约束），按内联处理。
        const base64 = validatedMediaBase64(dataUrl.base64);
        if (atob(base64).length > this.maxContentBytes) {
          throw new NewApiProviderError('New API 视频内容超过归档大小限制', {
            code: 'VIDEO_CONTENT_TOO_LARGE',
            retryable: false,
          });
        }
        return {
          mediaType: 'video',
          kind: 'base64',
          base64,
          mimeType: dataUrl.mimeType,
          format: formatFromMimeType(dataUrl.mimeType),
        };
      }

      const remoteUrl = providerRemoteUrl(rawUrl);
      if (remoteUrl && !this.isProtectedProviderUrl(remoteUrl)) {
        const mimeType = poll.outputFormat
          ? videoMimeTypeFromFormat(poll.outputFormat)
          : videoMimeTypeFromUrl(remoteUrl);
        return {
          mediaType: 'video',
          kind: 'url',
          url: remoteUrl,
          mimeType,
          format: poll.outputFormat ?? formatFromMimeType(mimeType),
        };
      }
    }

    if (this.videoContentDelivery === 'url') {
      const mimeType = poll.outputFormat ? videoMimeTypeFromFormat(poll.outputFormat) : 'video/mp4';
      return {
        mediaType: 'video',
        kind: 'url',
        url: this.protectedContentUrl(platformJobId, rawUrl),
        mimeType,
        format: poll.outputFormat ?? formatFromMimeType(mimeType),
      };
    }

    const contentUrl = this.protectedContentUrl(platformJobId, rawUrl);
    const content = await this.requestBinary(contentUrl, signal, platformJobId);
    return {
      mediaType: 'video',
      kind: 'base64',
      base64: bytesToBase64(content.bytes),
      mimeType: content.mimeType,
      format: formatFromMimeType(content.mimeType) ?? 'mp4',
    };
  }

  /** 直链提示只能选择当前查询已有的外部地址。否则使用固定任务的鉴权内容路由。 */
  private directVideoAccessUrl(poll: VideoPollResult): string | undefined {
    const access = poll.payload.video_access;
    if (!isRecord(access) || access.mode !== 'direct' || !nonEmptyString(access.url)) return;
    const candidate = access.url;
    const existingUrls = [poll.payload.url, poll.payload.video_url].filter(nonEmptyString);
    if (
      existingUrls.length === 0 ||
      existingUrls.some((url) => url !== candidate) ||
      poll.outputUrl !== candidate ||
      !/^https:\/\/[^/@?#]+(?:[/?#]|$)/i.test(candidate) ||
      /[\s\\#]/.test(candidate) ||
      candidate.endsWith('?')
    ) {
      return;
    }

    const remoteUrl = providerRemoteUrl(candidate);
    if (!remoteUrl || this.isProtectedProviderUrl(remoteUrl)) return;
    const url = new URL(remoteUrl);
    const hostname = url.hostname.replace(/\.$/, '').replace(/^\[|\]$/g, '');
    if (
      url.port ||
      !hostname.includes('.') ||
      isIP(hostname) ||
      /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa)$/i.test(hostname)
    ) {
      return;
    }
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return;
    }
    if (/\/v1\/(?:videos|tasks)\//i.test(path)) return;

    const now = Date.now();
    if (
      access.expires_at !== undefined &&
      (typeof access.expires_at !== 'string' ||
        !access.expires_at.includes('T') ||
        (parseVideoExpiration(access.expires_at) ?? 0) <= now)
    ) {
      return;
    }
    const query = [...url.searchParams];
    if (
      query.length > 1 ||
      query.some(
        ([key, value]) =>
          !['exp', 'Expires', 'expires_at'].includes(key) ||
          (parseVideoExpiration(value) ?? 0) <= now,
      )
    ) {
      return;
    }
    return remoteUrl;
  }

  private protectedContentUrl(platformJobId: string, rawUrl?: string): string {
    if (rawUrl) {
      try {
        const resolved = new URL(rawUrl, `${this.baseUrl}/`);
        if (resolved.origin === new URL(this.baseUrl).origin) return resolved.toString();
      } catch {
        // Fall through to the canonical authenticated content endpoint.
      }
    }
    return `${this.baseUrl}${newApiVideoJobsPath}/${encodeURIComponent(platformJobId)}/content`;
  }

  private isProtectedProviderUrl(rawUrl: string): boolean {
    try {
      return new URL(rawUrl).origin === new URL(this.baseUrl).origin;
    } catch {
      return true;
    }
  }

  /**
   * 归档器下载受保护内容时所需的请求头；跨源地址不返回凭据，避免泄露 Bearer Token。
   */
  archiveContentHeaders(url: string): Record<string, string> | undefined {
    try {
      if (new URL(url).origin !== new URL(this.baseUrl).origin) return undefined;
    } catch {
      return undefined;
    }
    return { authorization: `Bearer ${this.apiKey}` };
  }

  /** 在响应体读取完成前保留超时与取消监听，返回已解析的平台响应及请求 ID。 */
  private async requestJson(
    url: string,
    method: 'GET' | 'POST',
    body?: Record<string, unknown> | FormData,
    idempotencyKey?: string,
    externalSignal?: AbortSignal,
    contract: FrozenVideoContract = 'legacy-v1',
    authority?: NewApiExecutionAuthority,
  ): Promise<{ payload: Record<string, unknown> } & NewApiRequestIds> {
    throwIfProviderSignalAborted(externalSignal);
    const isForm = body instanceof FormData;
    return this.fetchResponse(
      url,
      {
        method,
        redirect: 'error',
        ...(body ? { body: isForm ? body : JSON.stringify(body) } : {}),
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          accept: 'application/json',
          ...(method === 'POST' ? newApiExecutionHeaders(authority) : {}),
          ...(body && !isForm ? { 'content-type': 'application/json' } : {}),
          ...(method === 'POST' && idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
      },
      async (response, requestSignal) => {
        const payload = await readResponsePayload(response, this.maxResponseBytes, requestSignal);
        throwIfProviderSignalAborted(
          externalSignal,
          method === 'POST' && isRecord(payload)
            ? videoPlatformId(
                payload,
                contract,
                normalizeErrorField(isForm ? body.get('model') : body?.model),
              )
            : undefined,
        );
        if (!response.ok)
          throw providerResponseError(
            response,
            payload,
            [this.apiKey],
            method === 'POST' ? '视频创建' : '视频查询',
            isForm,
          );
        if (!isRecord(payload) || isBinaryResponsePayload(payload)) {
          throw new NewApiProviderError('New API 视频响应不是有效 JSON', {
            ...responseRequestIds(response, [this.apiKey]),
            retryable: false,
          });
        }
        return { payload, ...responseRequestIds(response, [this.apiKey]) };
      },
      externalSignal,
    );
  }

  /** 在同一取消生命周期内下载受保护内容，禁止将明确的非视频 MIME 伪装为视频。 */
  private async requestBinary(
    url: string,
    externalSignal?: AbortSignal,
    platformJobId?: string,
  ): Promise<{ bytes: Uint8Array; mimeType: string }> {
    throwIfProviderSignalAborted(externalSignal, platformJobId);
    return this.fetchResponse(
      url,
      {
        method: 'GET',
        redirect: 'error',
        headers: { authorization: `Bearer ${this.apiKey}`, accept: 'video/*,*/*' },
      },
      async (response, requestSignal) => {
        const declaredLength = Number(response.headers.get('content-length'));
        const mimeType = normalizedMimeType(response.headers.get('content-type'));
        const maxBytes =
          response.ok &&
          (!mimeType || mimeType === 'application/octet-stream' || mimeType.startsWith('video/'))
            ? this.maxVideoDownloadBytes
            : this.maxContentBytes;
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          discardResponseBody(response);
          throw new NewApiProviderError('New API 视频内容超过归档大小限制', {
            code: 'VIDEO_CONTENT_TOO_LARGE',
            retryable: false,
          });
        }
        const payload = await readResponsePayload(response, maxBytes, requestSignal);
        throwIfProviderSignalAborted(externalSignal, platformJobId);
        if (!response.ok) throw providerResponseError(response, payload, [this.apiKey], '视频下载');
        if (!isBinaryResponsePayload(payload) || payload.bytes.byteLength === 0) {
          throw new NewApiProviderError('New API 视频下载响应不包含二进制内容', {
            requestId: responseRequestId(response, [this.apiKey]),
            retryable: false,
          });
        }
        if (mimeType && mimeType !== 'application/octet-stream' && !mimeType.startsWith('video/')) {
          throw new NewApiProviderError('New API 视频下载响应 MIME 类型不匹配', {
            code: 'VIDEO_CONTENT_TYPE_INVALID',
            retryable: false,
          });
        }
        return {
          bytes: payload.bytes,
          mimeType: mimeType?.startsWith('video/') ? mimeType : 'video/mp4',
        };
      },
      externalSignal,
    );
  }

  /** 覆盖响应头及消费响应体的完整 I/O 生命周期，统一脱敏传输异常。 */
  private async fetchResponse<Result>(
    url: string,
    init: RequestInit,
    consume: (response: Response, signal: AbortSignal) => Promise<Result>,
    externalSignal?: AbortSignal,
  ): Promise<Result> {
    const abortContext = createProviderAbortContext(this.timeoutMs, externalSignal);
    let requestIds: NewApiRequestIds = {};
    try {
      throwIfProviderSignalAborted(externalSignal);
      const response = await this.fetchImpl(url, {
        ...init,
        redirect: 'error',
        signal: abortContext.signal,
      });
      requestIds = responseRequestIds(response, [this.apiKey]);
      return await consume(response, abortContext.signal);
    } catch (error) {
      if (error instanceof NewApiProviderError)
        throw withNewApiRequestIds(error, requestIds, [this.apiKey]);
      const causeCode = readNetworkErrorCauseCode(error);
      const isTimeout =
        getErrorName(error) === 'AbortError' ||
        causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
        causeCode === 'UND_ERR_BODY_TIMEOUT';
      if (abortContext.wasExternallyAborted()) {
        throw withNewApiRequestIds(providerCancellationError(), requestIds, [this.apiKey]);
      }
      throw new NewApiProviderError(
        isTimeout
          ? causeCode
            ? `New API 请求超时（${causeCode}）`
            : 'New API 请求超时'
          : formatProviderNetworkError(error, [this.apiKey]),
        { code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR', retryable: true, ...requestIds },
      );
    } finally {
      abortContext.cleanup();
    }
  }
}

/**
 * Keep local HTTP gateways usable in development/tests, but make production
 * secure by default even when a caller forgets to forward `requireHttps`.
 * An explicit `true` remains useful for staging and other non-production
 * environments; production cannot opt out of TLS through this option.
 */
/** 读取 Node/undici 底层网络异常的安全错误码，避免仅剩泛化的 fetch failed。 */
function readNetworkErrorCauseCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const cause = (error as Error & { cause?: unknown }).cause;
  const raw =
    isRecord(cause) && typeof cause.code === 'string'
      ? cause.code.trim()
      : isRecord(error) && typeof (error as Record<string, unknown>).code === 'string'
        ? String((error as Record<string, unknown>).code).trim()
        : '';
  return /^[A-Z0-9_]{3,64}$/.test(raw) ? raw : undefined;
}

/** 格式化可公开的网络错误摘要，附加安全的底层传输错误码便于区分超时与连接断开。 */
function formatProviderNetworkError(error: unknown, secrets: readonly string[]): string {
  if (!(error instanceof Error)) return 'New API 请求失败';
  const base = sanitizeProviderErrorMessage(error.message, secrets);
  const causeCode = readNetworkErrorCauseCode(error);
  if (causeCode && !base.includes(causeCode)) {
    return `${base} (${causeCode})`;
  }
  return base;
}

function shouldRequireHttps(explicit: boolean | undefined): boolean {
  const processLike = (
    globalThis as {
      process?: { env?: Record<string, string | undefined> };
    }
  ).process;
  return explicit === true || processLike?.env?.NODE_ENV === 'production';
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new TypeError(`${name} 必须是正整数`);
  }
  return resolved;
}

/**
 * 优先使用 Worker 已持久化的节点任务身份，回退键不包含提示词、凭据或媒体。
 * 这里只保证同一输入得到稳定请求键，不能证明供应商支持幂等或不会重复接受请求。
 */
function standardRequestIdempotencyKey(
  snapshot: RunSnapshot,
  providerJob: ProviderJobUpdate | undefined,
): string {
  const localJobId = providerJob?.id?.trim();
  if (localJobId && /^[A-Za-z0-9._:-]{1,200}$/.test(localJobId)) return localJobId;
  return `newapi-${stableIdempotencyHash(
    `${snapshot.projectId}\u0000${snapshot.targetNodeId}\u0000${snapshot.submittedAt}`,
  )}`;
}

/** Image2Pro requires 1–100 ASCII characters and an alphanumeric first character. */
function imageTaskIdempotencyKey(
  snapshot: RunSnapshot,
  providerJob: ProviderJobUpdate | undefined,
): string {
  const localJobId = providerJob?.id?.trim();
  if (localJobId && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(localJobId)) return localJobId;
  const identity =
    localJobId || `${snapshot.projectId}\0${snapshot.targetNodeId}\0${snapshot.submittedAt}`;
  return `canvas-${createHash('sha256').update(identity).digest('hex')}`;
}

function imageTaskRequestFingerprint(body: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

type ImageTaskPhase = 'submitting' | 'submitted' | 'polling' | 'completed' | 'failed';

function isImageTaskPhase(value: unknown): value is ImageTaskPhase {
  return (
    value === 'submitting' ||
    value === 'submitted' ||
    value === 'polling' ||
    value === 'completed' ||
    value === 'failed'
  );
}

function imageTaskRequestIds(providerJob: ProviderJobUpdate | undefined): NewApiRequestIds {
  const payload = providerJob?.payload;
  if (!payload) return {};
  return {
    requestId: sanitizeProviderDiagnosticField(payload.requestId),
    newApiRequestId: verifiedNewApiRequestId(payload.newApiRequestId),
    pollRequestId: sanitizeProviderDiagnosticField(payload.pollRequestId),
    pollNewApiRequestId: verifiedNewApiRequestId(payload.pollNewApiRequestId),
  };
}

function imageTaskPayloadSummary(
  phase: ImageTaskPhase,
  model: string,
  status?: string,
  progress?: number,
  requestIds: NewApiRequestIds = {},
  requestFingerprint?: string,
  accountingStatus?: string,
): Record<string, unknown> {
  const safeStatus =
    status && ['queued', 'processing', 'completed', 'failed', 'cancelled'].includes(status)
      ? status
      : undefined;
  const safeAccountingStatus =
    accountingStatus &&
    ['not_charged', 'reserved', 'settled', 'refunded', 'refund_pending'].includes(accountingStatus)
      ? accountingStatus
      : undefined;
  return {
    contract: IMAGE2PRO_IMAGE_TASK_CONTRACT,
    phase,
    model,
    ...(safeStatus ? { status: safeStatus } : {}),
    ...(typeof progress === 'number' && Number.isFinite(progress)
      ? { progress: Math.max(0, Math.min(100, Math.round(progress))) }
      : {}),
    ...(safeAccountingStatus ? { accountingStatus: safeAccountingStatus } : {}),
    ...(requestFingerprint ? { requestFingerprint } : {}),
    ...(requestIds.requestId ? { requestId: requestIds.requestId } : {}),
    ...(requestIds.newApiRequestId ? { newApiRequestId: requestIds.newApiRequestId } : {}),
    ...(requestIds.pollRequestId ? { pollRequestId: requestIds.pollRequestId } : {}),
    ...(requestIds.pollNewApiRequestId
      ? { pollNewApiRequestId: requestIds.pollNewApiRequestId }
      : {}),
  };
}

function imageTaskPlatformId(payload: Record<string, unknown>): string | undefined {
  const data = isRecord(payload.data) ? payload.data : undefined;
  for (const value of [payload.id, payload.task_id, data?.id, data?.task_id]) {
    const id = normalizeErrorField(value);
    if (id) return id;
  }
  return undefined;
}

function imageTaskStatus(payload: Record<string, unknown>): string | undefined {
  const status = normalizeErrorField(payload.status)?.toLowerCase();
  if (status) return status;
  const data = isRecord(payload.data) ? payload.data : undefined;
  return normalizeErrorField(data?.status)?.toLowerCase();
}

function imageTaskProgressValue(payload: Record<string, unknown>): number | undefined {
  const value = payload.progress ?? (isRecord(payload.data) ? payload.data.progress : undefined);
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(0, Math.min(100, Math.round(parsed)));
}

function imageTaskAccountingStatus(payload: Record<string, unknown>): string | undefined {
  return normalizeErrorField(payload.accounting_status ?? payload.accountingStatus)?.toLowerCase();
}

function imageTaskOutputPayload(payload: Record<string, unknown>): unknown {
  if (payload.data !== undefined) return payload;
  if (isRecord(payload.output)) return payload.output;
  if (isRecord(payload.result)) return payload.result;
  return payload;
}

function isImageTaskInProgress(status: string | undefined): boolean {
  return (
    status === 'queued' || status === 'processing' || status === 'pending' || status === 'running'
  );
}

function imageTaskJobError(
  error: unknown,
  platformJobId: string,
  providerPayload: Record<string, unknown>,
  sensitiveValues: readonly string[],
): NewApiProviderError {
  if (error instanceof NewApiProviderError) {
    return new NewApiProviderError(error.message, {
      status: error.status,
      code: error.code,
      requestId: error.requestId,
      newApiRequestId: error.newApiRequestId,
      pollRequestId: error.pollRequestId,
      pollNewApiRequestId: error.pollNewApiRequestId,
      platformJobId,
      providerPayload,
      retryable: error.retryable,
    });
  }
  return new NewApiProviderError(
    error instanceof Error
      ? sanitizeProviderErrorMessage(error.message, sensitiveValues)
      : 'Image2Pro 图片结果解析失败',
    { code: 'IMAGE_TASK_OUTPUT_INVALID', platformJobId, providerPayload, retryable: false },
  );
}

/** Enforce the documented HTTPS URL / image Data URL input contract. */
function imageTaskImageValue(input: ImageSourceInput, sensitiveValues: readonly string[]): string {
  const contentUrl = input.snapshot.data.contentUrl;
  if (!nonEmptyString(contentUrl))
    throw inputRoleValueError('image', input.role, '可发送的图片内容');
  const value = contentUrl.trim();
  const parsed = parseDataUrl(value);
  const declaredMimeType = normalizedMimeType(input.snapshot.data.mimeType);
  if (parsed) {
    const mimeType = validatedMediaMimeType(parsed.mimeType, 'image');
    if (
      !mimeType ||
      !isValidBase64(parsed.base64) ||
      (declaredMimeType && declaredMimeType !== mimeType)
    ) {
      throw inputRoleValueError('image', input.role, '有效且 MIME 匹配的图片内容');
    }
    return `data:${mimeType};base64,${validatedMediaBase64(parsed.base64)}`;
  }
  let remote: URL;
  try {
    remote = new URL(value);
  } catch {
    throw inputRoleValueError('image', input.role, 'HTTPS 图片地址或 Data URL');
  }
  if (
    remote.protocol !== 'https:' ||
    remote.username ||
    remote.password ||
    remote.hash ||
    (declaredMimeType && !declaredMimeType.startsWith('image/'))
  ) {
    throw inputRoleValueError('image', input.role, 'HTTPS 图片地址或 Data URL');
  }
  if (sanitizeProviderErrorMessage(value, sensitiveValues) !== value) {
    throw inputRoleValueError('image', input.role, '不包含凭据的 HTTPS 图片地址');
  }
  return value;
}

function stableIdempotencyHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function nonNegativeInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new TypeError(`${name} 必须是非负整数`);
  }
  return resolved;
}

/** Provider 请求的超时和调用方取消状态。 */
type ProviderAbortContext = {
  signal: AbortSignal;
  wasExternallyAborted: () => boolean;
  cleanup: () => void;
};

/**
 * 将调用方取消信号与 Provider 超时合并为一次请求生命周期。
 *
 * `AbortSignal.timeout()` 在部分 Node/浏览器版本中不可用，因此这里保留
 * 显式计时器；`wasExternallyAborted` 用于把用户取消与请求超时区分诊断。
 */
function createProviderAbortContext(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): ProviderAbortContext {
  const controller = new AbortController();
  let externallyAborted = false;
  const onExternalAbort = () => {
    if (controller.signal.aborted) return;
    externallyAborted = true;
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    wasExternallyAborted: () => externallyAborted,
    cleanup: () => {
      clearTimeout(timeout);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

/** Provider 请求在调用方主动取消后使用的稳定、不可重试诊断。 */
function providerCancellationError(platformJobId?: string): NewApiProviderError {
  return new NewApiProviderError('New API 请求已取消', {
    code: 'ABORTED',
    ...(platformJobId ? { platformJobId } : {}),
    retryable: false,
  });
}

/** 在开始本地 I/O 前将调用方取消转为 Provider 可诊断错误。 */
function throwIfProviderSignalAborted(
  signal: AbortSignal | undefined,
  platformJobId?: string,
): void {
  if (signal?.aborted) throw providerCancellationError(platformJobId);
}

/** 本地进度回调失败必须保留已知平台身份，且不能触发重新创建上游任务。 */
async function reportVideoProgress(
  reportProgress: MockProviderRequest['reportProgress'],
  progress: number | undefined,
  platformJobId: string,
): Promise<void> {
  if (progress === undefined) return;
  try {
    await reportProgress?.(progress);
  } catch {
    throw new NewApiProviderError('视频任务进度回调失败', {
      code: 'VIDEO_PROGRESS_FAILED',
      platformJobId,
      retryable: false,
    });
  }
}

/** 可由调用方取消的轮询等待，取消后不会开始下一次状态查询。 */
function delay(milliseconds: number, signal?: AbortSignal, platformJobId?: string): Promise<void> {
  throwIfProviderSignalAborted(signal, platformJobId);
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(providerCancellationError(platformJobId));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** 每 30 次轮询递增等待间隔，最多为基础间隔的四倍。 */
function videoPollDelay(baseMilliseconds: number, attempt: number): number {
  if (baseMilliseconds === 0) return 0;
  const multiplier = Math.min(4, 1 + Math.floor((Math.max(1, attempt) - 1) / 30));
  return baseMilliseconds * multiplier;
}

/** 只保存明确合同、状态及数值型媒体元数据，不存储签名 URL 或原始响应。 */
function videoJobPayloadSummary(
  contract: FrozenVideoContract,
  phase: 'submitting' | 'submitted' | 'resumed' | 'polling' | 'completed' | 'failed',
  modelAlias: string,
  providerStatus?: string,
  progress?: number,
  mediaMetadata?: Record<string, number>,
  requestIds: NewApiRequestIds = {},
): Record<string, unknown> {
  const statuses = contract === 'newapi-unified-v1' ? unifiedVideoStatuses : legacyVideoStatuses;
  const knownStatus =
    providerStatus && Object.prototype.hasOwnProperty.call(statuses, providerStatus)
      ? providerStatus
      : undefined;
  const videoProgress = videoProgressSnapshot(knownStatus, progress);
  return {
    contract,
    phase,
    modelAlias,
    ...(knownStatus ? { providerStatus: knownStatus } : {}),
    ...(phase === 'completed' ? { progress: 100 } : progress !== undefined ? { progress } : {}),
    ...(phase !== 'submitting' ? { videoProgress } : {}),
    ...(mediaMetadata ? { mediaMetadata } : {}),
    ...(requestIds.requestId ? { requestId: requestIds.requestId } : {}),
    ...(requestIds.newApiRequestId ? { newApiRequestId: requestIds.newApiRequestId } : {}),
    ...(requestIds.pollRequestId ? { pollRequestId: requestIds.pollRequestId } : {}),
    ...(requestIds.pollNewApiRequestId
      ? { pollNewApiRequestId: requestIds.pollNewApiRequestId }
      : {}),
  };
}

/** 返回合同对应的查询/下载路径；统一协议使用单数 video/generations。 */
function videoJobsPath(contract: FrozenVideoContract): string {
  return contract === 'newapi-unified-v1' ? '/video/generations' : newApiVideoJobsPath;
}

/** 返回合同对应的创建路径；OpenAI 视频是 POST /videos，Sub2 才是 /videos/generations。 */
function videoCreatePath(contract: FrozenVideoContract): string {
  if (contract === 'newapi-unified-v1') return '/video/generations';
  if (contract === 'newapi-video-v1') return newApiVideoJobsPath;
  return newApiVideoCreatePath;
}

/** 按合同读取平台任务 ID；精确插件只认宿主顶层 id，不误用上游任务或关联请求身份。 */
function videoPlatformId(
  payload: Record<string, unknown>,
  contract: FrozenVideoContract,
  modelAlias?: string,
): string | undefined {
  if (contract === 'newapi-unified-v1') return normalizeErrorField(payload.task_id);
  if (contract === 'newapi-video-v1') {
    return isVideoUpscaleModel(modelAlias) || yuanliuVideoContractForModel(modelAlias)
      ? normalizeErrorField(payload.id)
      : extractOpenAiVideoId(payload);
  }
  return extractVideoRequestId(payload);
}

/** 优先使用冻结合同；无合同老平台 ID 只能沿旧查询路径恢复，未知合同失败关闭。 */
function resolveVideoContract(
  job: ProviderJobUpdate | undefined,
  selected: NewApiVideoContract,
): FrozenVideoContract {
  const frozen = job?.payload?.contract;
  if (isNewApiVideoContract(frozen)) return frozen;
  if (frozen !== undefined)
    throw new NewApiProviderError('已有视频任务的合同无法识别', {
      code: 'VIDEO_CONTRACT_UNSUPPORTED',
      platformJobId: job?.platformJobId,
      retryable: false,
    });
  return normalizeErrorField(job?.platformJobId) ? 'legacy-v1' : selected;
}

/** 根据公开通用视频合同创建请求，首帧 image 是字符串，不能使用 Sora 的文件字段。 */
function unifiedVideoPayload(
  snapshot: RunSnapshot,
  label: string,
  prompt: string | undefined,
  inputs: VideoInputMapping,
  document?: PromptDocument,
): Record<string, unknown> {
  const resolvedPrompt = resolveRequiredVideoPrompt(
    snapshot,
    label,
    prompt,
    inputs.prompt,
    document,
  );
  const payload: Record<string, unknown> = { model: snapshot.modelAlias, prompt: resolvedPrompt };
  for (const parameter of [
    'duration',
    'width',
    'height',
    'fps',
    'seed',
    'n',
    'response_format',
    'user',
  ]) {
    if (snapshot.parameters[parameter] !== undefined)
      payload[parameter] = snapshot.parameters[parameter];
  }
  if (inputs.firstFrame) payload.image = inputImageUrl(inputs.firstFrame, 'video');
  applyGrokImagineVideo15References(payload, inputs, 'string');
  return payload;
}

const unifiedVideoStatuses = {
  queued: 'pending',
  in_progress: 'running',
  completed: 'succeeded',
  failed: 'failed',
} as const;

const legacyVideoStatuses = {
  ...unifiedVideoStatuses,
  pending: 'pending',
  submitted: 'pending',
  running: 'running',
  processing: 'running',
  done: 'succeeded',
  succeeded: 'succeeded',
  error: 'failed',
  expired: 'failed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
} as const;

function readNewApiVideoState(payload: Record<string, unknown>, unified: boolean) {
  const data = !unified && isRecord(payload.data) ? payload.data : undefined;
  const status = normalizeErrorField(payload.status ?? data?.status);
  return {
    providerStatus: unified ? status : status?.toLowerCase(),
    progress: parseVideoProgress(payload.progress ?? data?.progress, true),
  };
}

/** 严格读取官方通用视频状态、URL、格式与数值元数据，拒绝混入其他协议的状态别名。 */
function parseUnifiedVideoPollResult(
  payload: Record<string, unknown>,
  sensitiveValues: readonly string[],
  allowMissingStatus = false,
): VideoPollResult {
  const { providerStatus, progress } = readNewApiVideoState(payload, true);
  if (
    providerStatus
      ? !Object.prototype.hasOwnProperty.call(unifiedVideoStatuses, providerStatus)
      : !(allowMissingStatus && payload.status == null)
  ) {
    throw new NewApiProviderError('New API 统一视频响应状态无法识别', {
      code: 'VIDEO_STATUS_UNKNOWN',
      retryable: false,
    });
  }
  const status = providerStatus
    ? unifiedVideoStatuses[providerStatus as keyof typeof unifiedVideoStatuses]
    : 'pending';
  const outputFormat = normalizeErrorField(payload.format);
  if (payload.format !== undefined && !outputFormat)
    throw new NewApiProviderError('New API 统一视频输出格式无效', {
      code: 'VIDEO_OUTPUT_FORMAT_UNSUPPORTED',
      retryable: false,
    });
  if (outputFormat && !['mp4', 'webm', 'mov', 'm4v'].includes(outputFormat))
    throw new NewApiProviderError('New API 统一视频输出格式不受支持', {
      code: 'VIDEO_OUTPUT_FORMAT_UNSUPPORTED',
      retryable: false,
    });
  const mediaMetadata: Record<string, number> = {};
  if (isRecord(payload.metadata)) {
    for (const field of ['duration', 'width', 'height', 'fps', 'seed']) {
      const value = payload.metadata[field];
      if (typeof value === 'number' && Number.isFinite(value)) mediaMetadata[field] = value;
    }
  }
  const usage = parseProviderUsage(payload);
  const error = extractProviderError(payload, sensitiveValues).message;
  return {
    status,
    providerStatus,
    progress,
    payload,
    ...(nonEmptyString(payload.url) ? { outputUrl: payload.url.trim() } : {}),
    ...(outputFormat ? { outputFormat } : {}),
    ...(Object.keys(mediaMetadata).length ? { mediaMetadata } : {}),
    ...(usage ? { usage } : {}),
    ...(error ? { error } : {}),
  };
}

function videoPayload(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt?: string,
  inputs: VideoInputMapping = mapVideoInputs(snapshot),
  nodePromptDocument?: PromptDocument,
): Record<string, unknown> {
  const prompt = resolveRequiredVideoPrompt(
    snapshot,
    label,
    nodePrompt,
    inputs.prompt,
    nodePromptDocument,
  );
  const payload: Record<string, unknown> = {
    model: snapshot.modelAlias,
    prompt,
  };
  const firstFrameUrl = inputs.firstFrame ? inputImageUrl(inputs.firstFrame, 'video') : undefined;
  const parameters = snapshot.parameters;
  const duration = videoParameterValue(
    parameters.duration ?? parameters.seconds ?? parameters.durationSeconds,
  );
  if (duration !== undefined) payload.duration = duration;
  const resolution =
    parameters.resolution ?? parameters.video_resolution ?? parameters.videoResolution;
  if (resolution !== undefined) payload.resolution = resolution;
  const size = parameters.size ?? parameters.video_size ?? parameters.videoSize;
  if (size !== undefined) payload.size = size;
  const quality = parameters.quality ?? parameters.video_quality ?? parameters.videoQuality;
  if (quality !== undefined) payload.quality = quality;
  const aspectRatio = parameters.aspect_ratio ?? parameters.aspectRatio;
  if (aspectRatio !== undefined) payload.aspect_ratio = aspectRatio;
  if (firstFrameUrl) payload.image = { url: firstFrameUrl };
  applyGrokImagineVideo15References(payload, inputs, 'object');
  return payload;
}

/** 紧急回滚开关：设为 degrade 时恢复“未声明能力的模型把参考引用退化为文本”的旧行为。 */
function videoReferenceFallbackEnabled(): boolean {
  return process.env.NEW_API_VIDEO_REFERENCE_FALLBACK === 'degrade';
}

/** 是否包含首尾帧之外的参考媒体；画布不再按目录声明决定是否发送这些素材。 */
function hasVideoReferenceMedia(inputs: VideoInputMapping): boolean {
  return (
    inputs.referenceImages.length > 0 ||
    inputs.referenceVideos.length > 0 ||
    inputs.referenceAudios.length > 0
  );
}

/**
 * 组装渠道通用参考素材创建体：正文编号 + metadata.content。
 * 只发送受授权输入；参考素材数量是否可用由上游判断，不按目录数量截断或拒绝。
 */
function videoReferenceContentPayload(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt: string | undefined,
  inputs: VideoInputMapping,
  nodePromptDocument?: PromptDocument,
): Record<string, unknown> {
  const prompt = resolveRequiredVideoPrompt(
    snapshot,
    label,
    nodePrompt,
    inputs.prompt,
    nodePromptDocument,
  );
  const metadata = isRecord(snapshot.parameters.metadata) ? snapshot.parameters.metadata : {};
  const hasUntrackedMedia = [
    'images',
    'image',
    'input_reference',
    'first_frame',
    'start_frame',
    'end_frame',
    'last_frame',
    'reference_images',
    'videos',
    'audios',
    'reference_videos',
    'reference_audios',
    'content',
    'input',
  ].some((key) => snapshot.parameters[key] !== undefined || metadata[key] !== undefined);
  if (hasUntrackedMedia)
    throw new NewApiProviderError(
      '内联视频引用不能与缺少资产身份的媒体参数混用，请通过资源条或连线提供素材',
      { code: 'VIDEO_REFERENCE_ORDER_AMBIGUOUS', retryable: false },
    );
  return {
    model: snapshot.modelAlias,
    prompt,
    ...(inputs.negativePrompt
      ? { negative_prompt: inputTextValue(inputs.negativePrompt, 'video') }
      : {}),
    metadata: {
      content: [
        { type: 'text', text: prompt },
        ...orderedVideoMedia(snapshot, inputs).map((input) => {
          const mediaType = input.snapshot.data.mediaType;
          const url = officialVideoReferenceUrl(input, 'seedance-video', snapshot.modelAlias);
          if (!url.startsWith('https://'))
            throw new NewApiProviderError('该渠道参考素材需要公网 HTTPS 地址，请配置素材访问域名', {
              code: 'VIDEO_REFERENCE_PUBLIC_URL_REQUIRED',
              retryable: false,
            });
          return {
            type: `${mediaType}_url`,
            role: providerVideoMediaRole(mediaType, input.role),
            [`${mediaType}_url`]: { url },
          };
        }),
      ],
    },
  };
}

/** Manju /v1/videos：提示词只传一次，三类素材分别按正文编号顺序发送。 */
function manjuVideoPayload(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt: string | undefined,
  inputs: VideoInputMapping,
  document?: PromptDocument,
): Record<string, unknown> {
  const {
    metadata,
    duration,
    seconds,
    durationSeconds,
    ratio,
    aspectRatio,
    aspect_ratio,
    resolution,
    videoResolution,
    video_resolution,
    inferenceStrength: _strength,
    prompt: _prompt,
    ...extra
  } = snapshot.parameters;
  if (
    metadata !== undefined &&
    (!isRecord(metadata) || Buffer.byteLength(JSON.stringify(metadata), 'utf8') > 2048)
  ) {
    throw new NewApiProviderError('Manju metadata 必须是 JSON 对象且不能超过 2048 字节', {
      code: 'VIDEO_METADATA_INVALID',
      retryable: false,
    });
  }
  // 未绑定固定身份的原始媒体参数会破坏类型内编号，不能覆盖、追加或悄悄丢弃。
  if (
    [
      'image_refs',
      'video_refs',
      'audio_refs',
      'input_reference',
      'reference_images',
      'reference_videos',
      'reference_audios',
      'content',
      'input',
    ].some((key) => extra[key] !== undefined) ||
    collectVideoRequestMedia(extra).length
  ) {
    throw new NewApiProviderError('Manju 参考素材请通过资源条或连线提供，不能混用原始媒体参数', {
      code: 'VIDEO_REFERENCE_ORDER_AMBIGUOUS',
      retryable: false,
    });
  }
  const references: Record<'image' | 'video' | 'audio', string[]> = {
    image: [],
    video: [],
    audio: [],
  };
  const ordered = orderedVideoMedia(snapshot, inputs);
  const mapped = new Set([inputs.prompt, inputs.negativePrompt, ...ordered]);
  if (inputs.allInputs?.some((input) => !mapped.has(input))) {
    throw new NewApiProviderError('Manju 存在未映射的输入，请检查素材用途', {
      code: 'VIDEO_REFERENCE_MAPPING_UNSUPPORTED',
      retryable: false,
    });
  }
  const requireHttps = Boolean(frozenVideoReferences(snapshot));
  for (const input of ordered) {
    const type = input.snapshot.data.mediaType;
    if (type === 'text') throw inputRoleValueError('video', input.role, '图片、视频或音频');
    const url = officialVideoReferenceUrl(input, 'manju', snapshot.modelAlias);
    if (
      (requireHttps && !url.startsWith('https://')) ||
      (type !== 'image' && !providerRemoteUrl(url))
    ) {
      throw new NewApiProviderError(
        'Manju 参考视频和音频需要公网地址；已声明 HTTPS 的渠道须使用 HTTPS 素材链接',
        {
          code: 'VIDEO_REFERENCE_PUBLIC_URL_REQUIRED',
          retryable: false,
        },
      );
    }
    references[type].push(url);
  }
  const outputResolution = resolution ?? videoResolution ?? video_resolution;
  return {
    ...extra,
    model: snapshot.modelAlias,
    prompt: resolveRequiredVideoPrompt(snapshot, label, nodePrompt, inputs.prompt, document),
    ...(inputs.negativePrompt
      ? { negative_prompt: inputTextValue(inputs.negativePrompt, 'video') }
      : {}),
    duration: videoParameterValue(duration ?? seconds ?? durationSeconds),
    ratio: ratio ?? aspect_ratio ?? aspectRatio,
    resolution:
      typeof outputResolution === 'string' ? outputResolution.toLowerCase() : outputResolution,
    ...(references.image.length ? { reference_images: references.image } : {}),
    ...(references.video.length ? { reference_videos: references.video } : {}),
    ...(references.audio.length ? { reference_audios: references.audio } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

/**
 * New API OpenAI 视频创建体：路径为 POST /videos。
 * 声明了素材编号能力的渠道按 metadata.content 发送；H3 仍使用其既有专用字段映射，
 * 未声明的模型同样按通用结构发送。画布不把参考素材退化为文本；素材数量由上游判断。
 * GlobalStore 已知型号只传数字 duration，避免渠道拒绝重复的 seconds；其他型号保留既有映射。
 * seconds 使用字符串以兼容 Go 请求结构；图生视频 image 为 URL 字符串。
 */
function openaiVideoPayload(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt?: string,
  inputs: VideoInputMapping = mapVideoInputs(snapshot),
  nodePromptDocument?: PromptDocument,
): Record<string, unknown> {
  const family = videoFamilyForModel(snapshot.modelAlias);
  const videoReferences = frozenVideoReferences(snapshot);
  const h3Family = family === 'moon-minimax-h3' || family === 'minimax-h3';
  if (videoReferences && !h3Family)
    return videoReferenceContentPayload(snapshot, label, nodePrompt, inputs, nodePromptDocument);
  if (yuanliuVideoContractForModel(snapshot.modelAlias)) {
    return yuanliuVideoPayload(snapshot, label, nodePrompt, inputs, nodePromptDocument);
  }
  const moonContract = moonVideoContractForModel(snapshot.modelAlias);
  if (moonContract) {
    return moonVideoPayload(snapshot, label, nodePrompt, inputs, nodePromptDocument, moonContract);
  }
  // GlobalStore 已知型号仍走旧映射（只发数字 duration，避免渠道拒绝重复的 seconds）；
  // 家族启发式只用于编号写法，不改变这些型号的请求体结构。
  if (
    !isGlobalStoreVideoModel(snapshot.modelAlias) &&
    ['moon-minimax-h3', 'minimax-h3', 'wan3', 'seedance-2', 'seedance-2.5'].includes(family)
  ) {
    return officialVideoPayload(snapshot, label, nodePrompt, inputs, nodePromptDocument);
  }
  // 目录没有声明素材编号能力时，正文内联引用仍按渠道通用 content 发送：
  // 已知家族走上面的官方字段，其余模型交给渠道判断能否处理；普通连线输入保留旧映射。
  const targetNodeData = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId)?.data;
  const hasInlineReferenceDocument =
    targetNodeData?.promptDocument?.blocks.some(
      (block) =>
        block.type === 'mention' &&
        block.inline &&
        !block.executionOnly &&
        block.mediaType !== 'text',
    ) ?? false;
  if (
    !videoReferenceFallbackEnabled() &&
    hasInlineReferenceDocument &&
    hasVideoReferenceMedia(inputs)
  )
    return videoReferenceContentPayload(snapshot, label, nodePrompt, inputs, nodePromptDocument);
  const payload = videoPayload(snapshot, label, nodePrompt, inputs, nodePromptDocument);
  const duration = payload.duration;
  if (typeof duration === 'number' && !isGlobalStoreVideoModel(snapshot.modelAlias))
    payload.seconds = String(duration);
  if (isRecord(payload.image) && nonEmptyString(payload.image.url)) {
    payload.image = payload.image.url.trim();
  }
  if (isRecord(payload.last_frame) && nonEmptyString(payload.last_frame.url)) {
    payload.last_frame = payload.last_frame.url.trim();
  }
  return payload;
}

/** 将已水合的视频引用按资源顺序编码为 multipart 文件，网关决定接受的文件数量。 */
function videoUpscaleRequest(
  snapshot: RunSnapshot,
  extraInputs: readonly RunInputSnapshot[],
  sensitiveValues: readonly string[],
  upscaleFiles?: ReadonlyMap<string, Blob>,
): { body: FormData; resources: RequestPromptResource[] } {
  const body = new FormData();
  body.append('model', snapshot.modelAlias);
  const resources: RequestPromptResource[] = [];
  const seen = new Set<string>();
  const inputs = orderResourceReferenceInputs(snapshot, [
    ...orderedRunInputs(snapshot),
    ...extraInputs,
  ]);
  for (const input of inputs) {
    const data = input.snapshot.data;
    if (data.mediaType === 'text') continue;
    if (data.mediaType !== 'video') {
      throw new NewApiProviderError('视频超分只接收视频素材作为文件输入', {
        code: 'UNSUPPORTED_INPUT_ROLE',
        retryable: false,
      });
    }
    const assetId = input.sourceAssetId ?? data.assetId;
    const assetVersion = input.sourceAssetVersion;
    const path = frozenVideoUploadPath(assetId, assetVersion);
    const suppliedFile = path ? upscaleFiles?.get(path) : undefined;
    const parsed =
      suppliedFile === undefined && data.contentUrl ? parseDataUrl(data.contentUrl) : undefined;
    const declaredMimeType = normalizedMimeType(data.mimeType);
    const mimeType = suppliedFile?.type ?? parsed?.mimeType;
    const invalidFile = () => inputRoleValueError('video', input.role, '已读取的有效冻结视频文件');
    if (
      (data.assetId !== undefined && data.assetId !== assetId) ||
      (assetVersion !== undefined && !path) ||
      !mimeType ||
      !/^video\/[a-z0-9][a-z0-9+.-]*$/.test(mimeType) ||
      (declaredMimeType !== undefined && declaredMimeType !== mimeType)
    ) {
      throw invalidFile();
    }

    let file: Blob;
    if (suppliedFile !== undefined) {
      if (
        !(suppliedFile instanceof Blob) ||
        data.contentUrl !== path ||
        !Number.isSafeInteger(suppliedFile.size) ||
        suppliedFile.size <= 0
      ) {
        throw invalidFile();
      }
      assertVideoUpscaleFileSize(suppliedFile.size);
      file = suppliedFile;
    } else if (parsed) {
      const base64 = parsed.base64.replace(/[\t\n\f\r ]/g, '');
      const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
      assertVideoUpscaleFileSize(Math.floor((base64.length * 3) / 4) - padding);
      let binary: string;
      try {
        binary = atob(base64);
      } catch {
        throw invalidFile();
      }
      if (!binary.length) throw invalidFile();
      file = new Blob([Buffer.from(binary, 'latin1')], { type: mimeType });
    } else {
      throw invalidFile();
    }
    if (assetId && assetVersion !== undefined) {
      const identity = videoPromptReferenceIdentity({
        assetId,
        assetVersion,
        mediaType: 'video',
        role: input.role,
      });
      // 每条绑定先校验内容，再去重，避免有效绑定掩盖坏引用。
      if (seen.has(identity)) continue;
      seen.add(identity);
    }
    const sortOrder = resources.length;
    const filename = `video-${sortOrder + 1}.${formatFromMimeType(mimeType) ?? 'video'}`;
    body.append('video', file, filename);

    const protectedValues = [
      ...sensitiveValues,
      ...(path ? [path] : []),
      ...(parsed ? [parsed.base64] : []),
    ];
    const publicAssetId = requestResourceName(assetId, protectedValues, 512);
    const name = requestResourceName(data.label, protectedValues);
    resources.push({
      ...(publicAssetId ? { assetId: publicAssetId } : {}),
      ...(publicAssetId && assetVersion !== undefined ? { assetVersion } : {}),
      ...(name ? { name } : {}),
      role: input.role,
      sortOrder,
      mediaType: 'video',
    });
  }
  return { body, resources };
}

/** 内存文件身份使用与素材端点一致的规范化固定版本路径。 */
function frozenVideoUploadPath(assetId?: string, version?: number): string | undefined {
  if (!assetId || version === undefined || !Number.isSafeInteger(version) || version <= 0) {
    return undefined;
  }
  return `/v1/assets/${encodeURIComponent(assetId)}/versions/${version}/content`;
}

function assertVideoUpscaleFileSize(size: number): void {
  if (size > VIDEO_FILE_MAX_BYTES) {
    throw new NewApiProviderError('视频超分文件超过 200 MiB 大小限制', {
      code: 'VIDEO_CONTENT_TOO_LARGE',
      retryable: false,
    });
  }
}

/** 只消费服务端冻结的匹配节点契约，不从用户参数或模型名称推断渠道。 */
function frozenVideoReferences(snapshot: RunSnapshot) {
  const binding = snapshot.executionBindings?.[snapshot.targetNodeId];
  if (
    !binding ||
    binding.provider === 'globalstore' ||
    binding.mediaType !== 'video' ||
    binding.modelAlias !== snapshot.modelAlias ||
    binding.contract !== 'newapi-video-v1'
  )
    return undefined;
  return parseVideoReferenceCapability(binding.videoReferences);
}

/** 最终请求体中一项实际媒体；原值仅供内部匹配，不得直接进入日志或公开诊断。 */
type VideoRequestMedia = {
  mediaType: 'image' | 'video' | 'audio';
  value: unknown;
  field: string;
  role?: string;
};

/**
 * 只遍历请求协议的媒体入口，保留最终发送顺序与重复项，供实际请求素材记录匹配。
 * 不扫描任意 metadata 配置，也不把输出音频开关或图片尺寸算作输入媒体。
 */
function collectVideoRequestMedia(body: Record<string, unknown>): VideoRequestMedia[] {
  const media: VideoRequestMedia[] = [];
  const mediaFieldType = (key: unknown): VideoRequestMedia['mediaType'] | undefined => {
    if (typeof key !== 'string') return undefined;
    const normalized = key.replaceAll('_', '').toLowerCase();
    if (
      [
        'image',
        'images',
        'imageurl',
        'imageurls',
        'referenceimage',
        'referenceimages',
        'inputimage',
        'inputimages',
        'inputreference',
        'firstframe',
        'startframe',
        'endframe',
        'lastframe',
      ].includes(normalized)
    )
      return 'image';
    if (
      [
        'video',
        'videos',
        'videourl',
        'videourls',
        'referencevideo',
        'referencevideos',
        'inputvideo',
        'inputvideos',
      ].includes(normalized)
    )
      return 'video';
    if (
      [
        'audio',
        'audios',
        'audiourl',
        'audiourls',
        'referenceaudio',
        'referenceaudios',
        'inputaudio',
        'inputaudios',
      ].includes(normalized)
    )
      return 'audio';
    return undefined;
  };
  const append = (
    value: unknown,
    mediaType: VideoRequestMedia['mediaType'],
    field: string,
    role?: string,
  ): void => {
    if (Array.isArray(value)) {
      for (const item of value) append(item, mediaType, field, role);
      return;
    }
    // 音频开关、图片尺寸等输出配置不是输入素材；对象必须带可发送的媒体位置或内容。
    if (
      nonEmptyString(value) ||
      (isRecord(value) &&
        ['url', 'data', 'dataUrl', 'base64', 'b64_json', 'file_id', 'asset_id'].some((key) =>
          nonEmptyString(value[key]),
        ))
    )
      media.push({
        mediaType,
        value,
        field,
        ...(isRecord(value) && typeof value.role === 'string'
          ? { role: value.role }
          : role
            ? { role }
            : {}),
      });
  };
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    const declaredType = mediaFieldType(value.type);
    const role = typeof value.role === 'string' ? value.role : undefined;
    let hasDeclaredPayload = false;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'type') continue;
      const mediaType = mediaFieldType(key);
      if (mediaType) {
        append(child, mediaType, key, role);
        if (mediaType === declaredType) hasDeclaredPayload = true;
      } else if (['metadata', 'input', 'content', 'media'].includes(key)) {
        // 与请求素材记录相同，只进入已支持的媒体容器，不扫描任意 metadata 配置。
        visit(child);
      }
    }
    // 兼容 {type:'image', url:'…'}，已通过 image_url 等字段计数的项不能重复算。
    if (declaredType && !hasDeclaredPayload)
      media.push({ mediaType: declaredType, value, field: 'type', ...(role ? { role } : {}) });
  };
  visit(body);
  return media;
}

/**
 * 组装源流插件的普通参考 JSON，媒体只来自受授权输入，不赋予首尾帧语义。
 * @param snapshot 冻结精确型号与参数；时长必须显式指定。
 * @param label 目标节点名称，仅供现有提示词来源解析。
 * @param nodePrompt 目标节点提示词；正文仍遵守文字 content 连线覆盖规则。
 * @param inputs 已按固定身份去重的普通参考，保留资源条顺序和不同用途。
 * @param nodePromptDocument 冻结提示词文档，包括提及标签。
 * @returns POST /v1/videos 的 JSON；元数据 content 使用 reference_* 角色。
 * @throws 参数、引用编号或非 HTTP(S) 素材错误在持久化提交意图之前失败。
 */
function yuanliuVideoPayload(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt: string | undefined,
  inputs: VideoInputMapping,
  nodePromptDocument: PromptDocument | undefined,
): Record<string, unknown> {
  let source = resolvePromptSource(snapshot, label, nodePrompt, 'video', nodePromptDocument);
  if (!source.value.trim()) source = { value: '', explicit: false };
  const prompt =
    source.explicit || inputs.prompt
      ? resolveMappedPromptInput(source, inputs.prompt, 'video')
      : '';
  const parameters = resolveYuanliuVideoParameters(
    { ...snapshot.parameters, prompt },
    snapshot.modelAlias,
  );
  const media = orderedVideoMedia(snapshot, inputs).map((input) => {
    const type = input.snapshot.data.mediaType;
    return {
      type: `${type}_url`,
      role: `reference_${type}`,
      [`${type}_url`]: {
        url: officialVideoReferenceUrl(input, 'yuanliu', snapshot.modelAlias),
      },
    };
  });
  return {
    model: snapshot.modelAlias,
    prompt,
    ...(parameters.seconds !== undefined ? { duration: parameters.seconds } : {}),
    resolution: parameters.resolution ?? '720p',
    aspect_ratio: parameters.aspectRatio ?? '16:9',
    metadata: {
      content: [{ type: 'text', text: prompt }, ...media],
      ...(media.length ? { omni_reference_task_type: 'reference' } : {}),
    },
  };
}

/** 将新增 Moon 型号桥接成插件 decodeRequest 能消费的 metadata.content。 */
function moonVideoPayload(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt: string | undefined,
  inputs: VideoInputMapping,
  nodePromptDocument: PromptDocument | undefined,
  contract: MoonVideoModelContract,
): Record<string, unknown> {
  const resolvedPrompt = resolveRequiredVideoPrompt(
    snapshot,
    label,
    nodePrompt,
    inputs.prompt,
    nodePromptDocument,
  );
  const parameters = snapshot.parameters;
  const rawDuration = parameters.duration ?? parameters.seconds ?? parameters.durationSeconds;
  const duration =
    rawDuration === undefined
      ? undefined
      : Number.isFinite(Number(rawDuration))
        ? Number(rawDuration)
        : rawDuration;
  const resolution = String(
    parameters.resolution ??
      parameters.video_resolution ??
      parameters.videoResolution ??
      contract.defaultResolution,
  );
  const ratio = String(
    parameters.aspect_ratio ?? parameters.aspectRatio ?? parameters.ratio ?? '16:9',
  );
  const mode = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId)?.data.videoMode;
  const orderedMedia = orderedVideoMedia(snapshot, inputs);
  const media = orderedMedia.map((input) => {
    const mediaType = input.snapshot.data.mediaType;
    const role =
      input.role === 'firstFrame'
        ? 'first_frame'
        : input.role === 'lastFrame'
          ? 'last_frame'
          : `reference_${mediaType}`;
    const url = officialVideoReferenceUrl(input, contract.family, snapshot.modelAlias);
    const contentType = `${mediaType}_url`;
    const item: Record<string, unknown> = {
      type: contentType,
      role,
      [contentType]: { url },
    };
    if (
      contract.family === 'moon-pt' &&
      mediaType !== 'image' &&
      typeof input.sourceDurationSeconds === 'number'
    ) {
      item.durationSeconds = input.sourceDurationSeconds;
    }
    return item;
  });

  const payload: Record<string, unknown> = {
    model: snapshot.modelAlias,
    prompt: resolvedPrompt,
    seconds: String(duration),
    duration,
    metadata: {
      content: [{ type: 'text', text: resolvedPrompt }, ...media],
      resolution,
      ratio,
    },
  };
  if (
    (contract.family === 'moon-seedance-2' || contract.family === 'moon-seedance-2.5-official') &&
    ['omni_reference', 'video_edit', 'video_extend'].includes(mode ?? '')
  ) {
    (payload.metadata as Record<string, unknown>).omni_reference_task_type =
      mode === 'video_edit' ? 'edit' : mode === 'video_extend' ? 'extend' : 'reference';
  }
  return payload;
}

/** 将画布媒体角色归一为视频供应商 content 合同中的角色。 */
function providerVideoMediaRole(mediaType: MediaType, role: string): string {
  if (mediaType === 'image' && (role === 'firstFrame' || role === 'first_frame'))
    return 'first_frame';
  if (mediaType === 'image' && (role === 'lastFrame' || role === 'last_frame')) return 'last_frame';
  return `reference_${mediaType}`;
}

/**
 * 将官方供应商与 Moon 已确认的视频输入映射到 New API 任务插件协议；未知参数和不合法组合在 POST 前失败。
 * H3/Seedance 使用 metadata.content，Wan3 使用 metadata.input.media；角色不会互相降级。
 * Moon H3 必须显式提供时长；其他模型保留各自的缺省合同。
 */
function officialVideoPayload(
  snapshot: RunSnapshot,
  label: string,
  prompt: string | undefined,
  inputs: VideoInputMapping,
  document?: PromptDocument,
): Record<string, unknown> {
  const family = videoFamilyForModel(snapshot.modelAlias);
  const moonSeedance = snapshot.modelAlias.startsWith('seedance-2-0-');
  const parameters = snapshot.parameters;
  const resolvedPrompt = resolveRequiredVideoPrompt(
    snapshot,
    label,
    prompt,
    inputs.prompt,
    document,
  );
  const rawDuration = parameters.duration ?? parameters.seconds ?? parameters.durationSeconds;
  const duration =
    rawDuration === undefined
      ? undefined
      : Number.isFinite(Number(rawDuration))
        ? Number(rawDuration)
        : rawDuration;
  const h3Family = family === 'moon-minimax-h3' || family === 'minimax-h3';
  const resolution = String(
    parameters.resolution ??
      parameters.video_resolution ??
      parameters.videoResolution ??
      (h3Family ? '768P' : '720P'),
  ).toUpperCase();
  const ratio = String(
    parameters.aspect_ratio ??
      parameters.aspectRatio ??
      parameters.ratio ??
      ((inputs.firstFrame || inputs.referenceImages.length || inputs.referenceVideos.length) &&
      family !== 'moon-minimax-h3'
        ? 'adaptive'
        : '16:9'),
  );
  const mode = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId)?.data.videoMode;
  const orderedMedia = orderedVideoMedia(snapshot, inputs);
  const media = orderedMedia.map((input) => {
    const mediaType = input.snapshot.data.mediaType;
    const role = providerVideoMediaRole(mediaType, input.role);
    const url = officialVideoReferenceUrl(input, family, snapshot.modelAlias);
    return family === 'wan3'
      ? { type: role, url }
      : { type: `${mediaType}_url`, role, [`${mediaType}_url`]: { url } };
  });
  const payload: Record<string, unknown> = { model: snapshot.modelAlias, prompt: resolvedPrompt };
  if (duration !== undefined) {
    payload.seconds = String(duration);
    payload.duration = duration;
  }
  if (family === 'wan3') {
    const input: Record<string, unknown> = { media };
    if (inputs.negativePrompt)
      input.negative_prompt = inputTextValue(inputs.negativePrompt, 'video');
    const referenceVideos = orderedMedia.filter((item) => item.snapshot.data.mediaType === 'video');
    const referenceVideoDurations = referenceVideos.flatMap((item) =>
      typeof item.sourceDurationSeconds === 'number' &&
      Number.isFinite(item.sourceDurationSeconds) &&
      item.sourceDurationSeconds > 0
        ? [item.sourceDurationSeconds]
        : [],
    );
    payload.metadata = {
      input,
      ...(referenceVideos.length > 0 && referenceVideoDurations.length === referenceVideos.length
        ? { reference_video_durations: referenceVideoDurations }
        : {}),
    };
    payload.resolution = resolution;
    payload.ratio = ratio;
  } else {
    const metadata: Record<string, unknown> = {
      content: [{ type: 'text', text: resolvedPrompt }, ...media],
      resolution: h3Family ? resolution : resolution.toLowerCase(),
      ratio,
    };
    if (
      (family === 'seedance-2.5' || moonSeedance) &&
      ['omni_reference', 'video_edit', 'video_extend'].includes(mode ?? '')
    ) {
      metadata.omni_reference_task_type =
        mode === 'video_edit' ? 'edit' : mode === 'video_extend' ? 'extend' : 'reference';
    }
    payload.metadata = metadata;
  }
  return payload;
}

/**
 * 按最终请求顺序收集媒体，供请求与脱敏记录共用。
 * @param snapshot 目标节点的冻结快照，仅读取 resourceRefs 显式顺序。
 * @param inputs 已通过模式/角色预检的输入；首尾帧保持原槽位和身份。
 * @returns 参考媒体按资源条排序、未列项沿旧顺序追加的新数组，不改写输入或角色。
 */
function orderedVideoMedia(snapshot: RunSnapshot, inputs: VideoInputMapping): RunInputSnapshot[] {
  const media = [
    inputs.firstFrame,
    inputs.lastFrame,
    ...inputs.referenceImages,
    ...inputs.referenceVideos,
    ...inputs.referenceAudios,
  ].filter((input): input is RunInputSnapshot => input !== undefined);
  return orderVideoPromptMedia(
    media.map((input) => ({
      input,
      nodeId: input.nodeId,
      sortOrder: input.sortOrder,
      assetId: input.sourceAssetId ?? input.snapshot.data.assetId ?? input.nodeId,
      assetVersion: input.sourceAssetVersion,
      mediaType: input.snapshot.data.mediaType as 'image' | 'video' | 'audio',
      role:
        input === inputs.firstFrame
          ? 'firstFrame'
          : input === inputs.lastFrame
            ? 'lastFrame'
            : input.role,
    })),
    snapshot.nodes.find((node) => node.id === snapshot.targetNodeId)?.data.resourceRefs,
  ).map((item) => item.input);
}

/**
 * 判断冻结视频快照的提示词正文内联素材编号映射是否按编号发送。
 * 视频合同或已知参考家族一律按编号发送，画布不再依据目录能力声明拒绝或退化；
 * 仅 `NEW_API_VIDEO_REFERENCE_FALLBACK=degrade` 时退回旧行为（由调用方按文本退化）。
 * @param snapshot 已冻结执行绑定的运行快照；能力以其中 videoReferences 为准。
 * @param document 目标节点冻结的提示词文档。
 * @param contract 已冻结的视频协议合同。
 * @returns `hasInlineReferences` 表示正文含内联媒体引用；`supported` 为 false 时按文本退化。
 */
export function videoPromptInlineReferenceSupport(
  snapshot: RunSnapshot,
  document: PromptDocument | undefined,
  contract: string,
): {
  hasInlineReferences: boolean;
  supported: boolean;
  family: ReturnType<typeof videoFamilyForModel>;
} {
  const hasInlineReferences = Boolean(
    document?.blocks.some(
      (block) =>
        block.type === 'mention' &&
        block.inline &&
        !block.executionOnly &&
        block.mediaType !== 'text',
    ),
  );
  const family = videoFamilyForModel(snapshot.modelAlias);
  if (!hasInlineReferences) return { hasInlineReferences, supported: true, family };
  const supported =
    !videoReferenceFallbackEnabled() &&
    (contract === 'newapi-video-v1' || family === 'grok-imagine-video-1.5');
  return { hasInlineReferences, supported, family };
}

/** 仅视频把真实正文提及替换为发送素材编号，附加资料仍只占媒体槽位。 */
function renderVideoPromptReferences(
  snapshot: RunSnapshot,
  document: PromptDocument | undefined,
  inputs: VideoInputMapping,
  contract: NewApiVideoContract,
): PromptDocument | undefined {
  if (!document) return document;
  const { hasInlineReferences, supported } = videoPromptInlineReferenceSupport(
    snapshot,
    document,
    contract,
  );
  if (hasInlineReferences) {
    // Manju 的 metadata 只是回显数据；同名字段并不参与媒体编号。
    const customMetadata =
      contract === 'newapi-video-v1' && snapshot.modelAlias === MANJU_SEEDANCE_MODEL;
    const metadata =
      !customMetadata && isRecord(snapshot.parameters.metadata) ? snapshot.parameters.metadata : {};
    const hasUntrackedMedia = [
      'images',
      'image',
      'input_reference',
      'first_frame',
      'start_frame',
      'end_frame',
      'last_frame',
      'reference_images',
      'videos',
      'audios',
      'reference_videos',
      'reference_audios',
      'content',
      'input',
    ].some((key) => snapshot.parameters[key] !== undefined || metadata[key] !== undefined);
    if (hasUntrackedMedia)
      throw new NewApiProviderError(
        '内联视频引用不能与缺少资产身份的媒体参数混用，请通过资源条或连线提供素材',
        { code: 'VIDEO_REFERENCE_ORDER_AMBIGUOUS', retryable: false },
      );
  }
  if (!supported) {
    // 画布不代替上游判断模型能力：未声明编号映射的模型把正文内联引用退化为普通文本，
    // 请求照常发出；能力不足时由渠道返回它自己的错误。
    return degradeInlinePromptMentions(document);
  }
  const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
  // 节点级“转换语法器”优先：显式覆盖值大于按模型自动匹配的默认语法；
  // 冻结 videoReferences 只声明请求媒体能力，不能覆盖 Seedance / Wan / H3 的编号语法。
  const tokenFamily = videoPromptTokenFamilyForNode(
    snapshot.modelAlias,
    target?.data.videoReferenceSyntax,
  );
  const references = buildVideoPromptReferences(
    orderedVideoMedia(snapshot, inputs).map((input) => ({
      assetId: input.sourceAssetId ?? input.snapshot.data.assetId ?? input.nodeId,
      assetVersion: input.sourceAssetVersion,
      mediaType: input.snapshot.data.mediaType as 'image' | 'video' | 'audio',
      role: input.role,
    })),
    tokenFamily,
  );
  try {
    return renderVideoPromptReferenceDocument(document, references, {
      modelAlias: snapshot.modelAlias,
      videoMode: target?.data.videoMode,
      resolveAssetVersion: (block) =>
        snapshot.promptMentions?.find(
          (mention) =>
            (mention.nodeId ?? snapshot.targetNodeId) === snapshot.targetNodeId &&
            mention.mentionId === block.mentionId,
        )?.assetVersion,
    });
  } catch (error) {
    if (error instanceof VideoPromptReferenceMappingError)
      throw promptMentionMappingError(
        snapshot,
        error.mention,
        'RESOURCE_MENTION_RESOLUTION_INVALID',
        error.message,
      );
    throw error;
  }
}

/** 校验已确认视频模型参考素材的媒体类型与传输方式；URL 由 Worker 按冻结版本提供。 */
function officialVideoReferenceUrl(
  input: RunInputSnapshot,
  family: string,
  modelAlias: string,
): string {
  const data = input.snapshot.data;
  if (family === 'yuanliu') {
    const value = data.contentUrl;
    const mimeType = normalizedMimeType(data.mimeType);
    if (
      typeof value !== 'string' ||
      !/^https?:\/\/[^/?#@]+(?:[/?][^#]*)?$/.test(value) ||
      /[\s\\\u0000-\u001f\u007f#]/.test(value) ||
      !providerRemoteUrl(value) ||
      (mimeType && !mimeType.startsWith(`${data.mediaType}/`))
    ) {
      throw new NewApiProviderError('源流参考素材需要与媒体类型匹配的 HTTP(S) 公网地址', {
        code: 'VIDEO_REFERENCE_PUBLIC_URL_REQUIRED',
        retryable: false,
      });
    }
    return value;
  }
  const value = normalizeErrorField(data.contentUrl);
  const parsed = value ? parseDataUrl(value) : undefined;
  const mimeType = normalizedMimeType(data.mimeType);
  if (parsed) {
    if (
      !parsed.mimeType.startsWith(`${data.mediaType}/`) ||
      !isValidBase64(parsed.base64) ||
      (mimeType && mimeType !== parsed.mimeType)
    ) {
      throw inputRoleValueError('video', input.role, '与媒体类型匹配的有效内容');
    }
    return value!;
  }
  const remote = value ? providerRemoteUrl(value) : undefined;
  if (!remote || (mimeType && !mimeType.startsWith(`${data.mediaType}/`))) {
    throw inputRoleValueError('video', input.role, '与媒体类型匹配的有效地址');
  }
  return remote;
}

function providerVideoReferenceUrl(value: unknown): string | undefined {
  if (!nonEmptyString(value)) return undefined;
  const candidate = value.trim();
  const dataUrl = parseDataUrl(candidate);
  if (dataUrl?.mimeType.startsWith('image/') && isValidBase64(dataUrl.base64)) return candidate;
  return providerRemoteUrl(candidate);
}

/** 保留未知参数，同时把传统数字字符串规范成供应商常用的数字类型。 */
function videoParameterValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return /^[-+]?\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : value;
}

/** OpenAI /v1/videos 创建与查询以顶层 id 为任务身份，其次才兼容 task_id / request_id。 */
function extractOpenAiVideoId(payload: Record<string, unknown>): string | undefined {
  const data = isRecord(payload.data) ? payload.data : undefined;
  for (const candidate of [
    payload.id,
    payload.task_id,
    data?.id,
    data?.task_id,
    payload.request_id,
    data?.request_id,
  ]) {
    const id = normalizeErrorField(candidate);
    if (id) return id;
  }
  return undefined;
}

function extractVideoRequestId(payload: Record<string, unknown>): string | undefined {
  const data = isRecord(payload.data) ? payload.data : undefined;
  const video = isRecord(payload.video) ? payload.video : undefined;
  for (const candidate of [
    payload.request_id,
    payload.id,
    data?.request_id,
    data?.id,
    video?.request_id,
    video?.id,
    payload.task_id,
    data?.task_id,
    video?.task_id,
  ]) {
    const id = normalizeErrorField(candidate);
    if (id) return id;
  }
  return undefined;
}

function videoTerminalFailureMessage(
  terminal: { error?: string; status: string; providerStatus?: string; progress?: number },
  platformJobId: string | undefined,
  modelAlias: string,
): string {
  if (terminal.error) return terminal.error;
  const kind = terminal.status === 'cancelled' ? '已取消' : '失败';
  const details = [
    terminal.providerStatus ? `status=${terminal.providerStatus}` : undefined,
    terminal.progress !== undefined ? `progress=${terminal.progress}` : undefined,
    modelAlias ? `model=${modelAlias}` : undefined,
    platformJobId ? `task=${platformJobId}` : undefined,
  ].filter((item): item is string => Boolean(item));
  return details.length > 0
    ? `New API 视频任务${kind}（${details.join(', ')}）。供应商未返回失败原因。`
    : `New API 视频任务${kind}`;
}

function needsVideoFailureConfirmation(poll: VideoPollResult): boolean {
  return poll.status === 'failed' && poll.progress === 100 && !poll.error;
}

function parseVideoPollResult(
  payload: Record<string, unknown>,
  sensitiveValues: readonly string[] = [],
): VideoPollResult {
  const data = isRecord(payload.data) ? payload.data : undefined;
  const video = isRecord(payload.video)
    ? payload.video
    : data && isRecord(data.video)
      ? data.video
      : undefined;
  const { providerStatus, progress } = readNewApiVideoState(payload, false);
  if (!providerStatus) {
    throw new NewApiProviderError('New API 视频状态响应缺少 status', {
      code: 'VIDEO_STATUS_MISSING',
      retryable: true,
    });
  }

  const outputUrl = normalizeErrorField(
    video?.url ??
      payload.video_url ??
      payload.download_url ??
      payload.url ??
      data?.video_url ??
      data?.download_url ??
      data?.url,
  );
  const errorDetails = extractProviderError(payload, sensitiveValues);
  const error =
    errorDetails.message ??
    sanitizeOptionalProviderErrorMessage(
      payload.failure_reason ?? data?.failure_reason ?? payload.reason,
      sensitiveValues,
    );
  const usage = parseProviderUsage(payload);

  if (!Object.prototype.hasOwnProperty.call(legacyVideoStatuses, providerStatus)) {
    throw new NewApiProviderError(`New API 返回未知视频状态：${providerStatus}`, {
      code: 'VIDEO_STATUS_UNKNOWN',
      retryable: true,
    });
  }
  const status = legacyVideoStatuses[providerStatus as keyof typeof legacyVideoStatuses];
  return {
    status,
    providerStatus,
    progress,
    payload,
    ...(status === 'succeeded' && outputUrl ? { outputUrl } : {}),
    ...((status === 'failed' || status === 'cancelled') && error ? { error } : {}),
    ...(usage ? { usage } : {}),
  };
}

function responseSubmissionOutcome(response: Response): NewApiSubmissionOutcome | undefined {
  const value = response.headers.get(NEW_API_SUBMISSION_OUTCOME_HEADER)?.trim().toLowerCase();
  return value === NEW_API_SUBMISSION_REFUNDED_NOT_ACCEPTED
    ? NEW_API_SUBMISSION_REFUNDED_NOT_ACCEPTED
    : undefined;
}

/**
 * 把 HTTP 失败整理成可展示的中文诊断，保留状态码、错误代码、请求 ID 和供应商原文。
 */
function providerResponseError(
  response: Response,
  payload: unknown,
  sensitiveValues: readonly string[] = [],
  action = 'New API 请求',
  videoFileUpload = false,
): NewApiProviderError {
  const providerError = extractProviderError(payload, sensitiveValues);
  const requestId = providerError.requestId ?? responseRequestId(response, sensitiveValues);
  const newApiRequestId = responseRequestIds(response, sensitiveValues).newApiRequestId;
  const submissionOutcome = responseSubmissionOutcome(response);
  const definite = isDefiniteProviderRejection({
    status: response.status,
    code: providerError.code,
    message: providerError.message,
    submissionOutcome,
  });
  const extra = isNoAvailableChannel(providerError.code, providerError.message)
    ? '当前分组没有可用渠道，请在网关中为该模型配置渠道或更换分组/密钥。'
    : action === '视频创建' && !videoFileUpload && isInvalidVideoReference(providerError)
      ? '上游未接受参考素材地址。请检查本站素材链接是否可在不登录的情况下返回媒体内容，以及线上 Worker、API 与网关插件是否使用一致的版本和配置；本地检查通过也不代表供应商网络可访问。修正前不要重复提交生成。'
      : undefined;
  return new NewApiProviderError(
    formatDetailedProviderError({
      action,
      status: response.status,
      code:
        action === '视频查询' && [404, 410].includes(response.status)
          ? 'VIDEO_TASK_NOT_FOUND'
          : providerError.code,
      requestId,
      providerMessage: providerError.message,
      extra,
    }),
    {
      status: response.status,
      code:
        action === '视频查询' && [404, 410].includes(response.status)
          ? 'VIDEO_TASK_NOT_FOUND'
          : providerError.code,
      requestId,
      newApiRequestId,
      submissionOutcome,
      providerPayload: sanitizeProviderPayload(isRecord(payload) ? payload : { body: payload }),
      retryable: definite ? false : isRetryableStatus(response.status),
    },
  );
}

/** 识别原始或被网关封装进 message 的素材错误，保留外层错误码与原始诊断。 */
function isInvalidVideoReference(error: { code?: string; message?: string }): boolean {
  if (error.code === 'invalid_reference') return true;
  if (error.code !== 'fail_to_fetch_task' || !error.message) return false;
  try {
    const nested: unknown = JSON.parse(error.message);
    return (
      isRecord(nested) &&
      (nested.code === 'invalid_reference' ||
        (isRecord(nested.error) && nested.error.code === 'invalid_reference'))
    );
  } catch {
    return false;
  }
}

/**
 * 网关已明确拒绝请求（无渠道、参数错误、4xx、或已确认未受理并退费的响应头），可以认定任务未创建。
 */
function isDefiniteProviderRejection(error: {
  status?: number;
  code?: string;
  message?: string;
  submissionOutcome?: string;
}): boolean {
  if (error.submissionOutcome === NEW_API_SUBMISSION_REFUNDED_NOT_ACCEPTED) return true;
  if (isNoAvailableChannel(error.code, error.message)) return true;
  if (error.code === 'invalid_request_error' || error.code === 'invalid_request') return true;
  return (
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 425 &&
    error.status !== 429
  );
}

/**
 * 创建请求收到可信 HTTP 拒绝响应，且没有已创建的平台任务。
 * 不以 retryable 标记推断是否送达；缺少响应、临时状态和普通 5xx 均保持未知，
 * 除非网关响应头明确声明 refunded_not_accepted。
 */
export function isDefiniteNewApiCreationRejection(error: unknown): error is NewApiProviderError {
  if (!(error instanceof NewApiProviderError) || error.platformJobId) return false;
  if (
    error.status === undefined ||
    !Number.isInteger(error.status) ||
    error.status < 400 ||
    error.status > 599
  ) {
    return false;
  }
  if (error.submissionOutcome === NEW_API_SUBMISSION_REFUNDED_NOT_ACCEPTED) return true;
  return (
    error.status !== 408 &&
    error.status !== 425 &&
    error.status !== 429 &&
    isDefiniteProviderRejection(error)
  );
}

/** 识别 New API “当前分组无渠道”诊断，避免被当成可重试的临时故障。 */
function isNoAvailableChannel(code?: string, message?: string): boolean {
  const haystack = `${code ?? ''} ${message ?? ''}`;
  return /model_not_found/i.test(haystack) || /no available channel/i.test(haystack);
}

/**
 * 组装给用户看的失败说明：动作、HTTP 状态、错误代码、供应商原文和请求 ID。
 */
function formatDetailedProviderError(options: {
  action: string;
  status?: number;
  code?: string;
  requestId?: string;
  providerMessage?: string;
  extra?: string;
}): string {
  const parts = [
    `${options.action}失败${options.status !== undefined ? `（HTTP ${options.status}）` : ''}。`,
  ];
  if (options.code) parts.push(`错误代码：${options.code}。`);
  parts.push(
    options.providerMessage
      ? `供应商返回：${options.providerMessage}`
      : '供应商未返回具体错误说明。',
  );
  if (options.requestId) parts.push(`请求 ID：${options.requestId}。`);
  if (options.extra) parts.push(options.extra);
  return parts.join(' ');
}

function videoJobError(
  error: unknown,
  platformJobId: string,
  providerPayload: Record<string, unknown>,
  sensitiveValues: readonly string[] = [],
): NewApiProviderError {
  const requestIds: NewApiRequestIds = {
    requestId: sanitizeProviderDiagnosticField(providerPayload.requestId, sensitiveValues),
    newApiRequestId: verifiedNewApiRequestId(providerPayload.newApiRequestId, sensitiveValues),
    pollRequestId: sanitizeProviderDiagnosticField(providerPayload.pollRequestId, sensitiveValues),
    pollNewApiRequestId: verifiedNewApiRequestId(
      providerPayload.pollNewApiRequestId,
      sensitiveValues,
    ),
  };
  if (error instanceof NewApiProviderError) {
    return new NewApiProviderError(sanitizeProviderErrorMessage(error.message, sensitiveValues), {
      status: error.status,
      code: error.code,
      ...requestIds,
      platformJobId,
      providerPayload,
      retryable: error.retryable,
    });
  }
  return new NewApiProviderError(
    error instanceof Error
      ? sanitizeProviderErrorMessage(error.message, sensitiveValues)
      : 'New API 视频任务处理失败',
    {
      code: 'VIDEO_JOB_ERROR',
      ...requestIds,
      platformJobId,
      providerPayload,
      retryable: false,
    },
  );
}

/** 将已验证的视频格式映射为 MIME，不依赖资源 URL 的扩展名或签名参数。 */
function videoMimeTypeFromFormat(format: string): string {
  if (format === 'webm') return 'video/webm';
  if (format === 'mov') return 'video/quicktime';
  if (format === 'm4v') return 'video/x-m4v';
  return 'video/mp4';
}

function videoMimeTypeFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith('.webm')) return 'video/webm';
    if (pathname.endsWith('.mov')) return 'video/quicktime';
    if (pathname.endsWith('.m4v')) return 'video/x-m4v';
  } catch {
    // The URL was already validated; use the interoperable default below.
  }
  return 'video/mp4';
}

type BinaryResponsePayload = {
  __newApiBinary: true;
  bytes: Uint8Array;
  mimeType?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeErrorField(value: unknown): string | undefined {
  return nonEmptyString(value) ? value.trim() : undefined;
}

/** 记录冻结资源的安全显示名；凭据或 URL 片段不能进入请求审计记录。 */
function requestResourceName(
  value: unknown,
  sensitiveValues: readonly string[],
  maxLength = 160,
): string | undefined {
  const name = normalizeErrorField(value);
  if (!name || name.length > maxLength || /(?:https?:\/\/|data:|blob:|\?)/i.test(name))
    return undefined;
  return sanitizeProviderErrorMessage(name, sensitiveValues, maxLength) === name ? name : undefined;
}

const maxProviderErrorMessageLength = 2_000;
const redactedProviderErrorValue = '[REDACTED]';
const maxProviderPayloadDepth = 4;
const maxProviderPayloadKeys = 64;
const maxProviderPayloadItems = 32;
const maxProviderPayloadStringLength = 1_000;
const sensitiveProviderPayloadKey =
  /(?:authorization|proxy[-_ ]?authorization|x[-_ ]?api[-_ ]?key|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|token|secret|password|credential|cookie|session)/i;
const urlProviderPayloadKey = /(?:url|uri|href|location|download)/i;

/** Keep provider diagnostics bounded and free of credentials or signed URLs. */
function sanitizeProviderPayload(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): Record<string, unknown> | undefined {
  if (!isRecord(value) || depth > maxProviderPayloadDepth) return undefined;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    const output: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value).slice(0, maxProviderPayloadKeys)) {
      if (sensitiveProviderPayloadKey.test(key) || urlProviderPayloadKey.test(key)) continue;
      const sanitized = sanitizeProviderPayloadValue(raw, depth + 1, seen);
      if (sanitized !== undefined) output[key] = sanitized;
    }
    return Object.keys(output).length > 0 ? output : undefined;
  } finally {
    seen.delete(value);
  }
}

function sanitizeProviderPayloadValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (depth > maxProviderPayloadDepth) return undefined;
  if (typeof value === 'string') {
    const normalized = value.trim();
    if (!normalized || /^data:[^,]+,/i.test(normalized)) return undefined;
    return sanitizeProviderErrorMessage(normalized, [], maxProviderPayloadStringLength);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const items = value
      .slice(0, maxProviderPayloadItems)
      .map((item) => sanitizeProviderPayloadValue(item, depth + 1, seen))
      .filter((item): item is string | number | boolean | Record<string, unknown> => {
        return item !== undefined;
      });
    return items.length > 0 ? items : undefined;
  }
  if (isRecord(value)) return sanitizeProviderPayload(value, depth, seen);
  return undefined;
}

/**
 * Provider and transport errors are untrusted input. Keep their useful text,
 * but never allow credentials, URL query strings, control characters, or an
 * unbounded response body to cross the Provider boundary.
 */
function sanitizeProviderErrorMessage(
  value: string,
  sensitiveValues: readonly string[] = [],
  maxLength = maxProviderErrorMessageLength,
): string {
  let message = value.trim() || 'New API 请求失败';

  message = redactUrlQueryAndFragment(message);
  for (const sensitiveValue of sensitiveValues) {
    if (sensitiveValue) message = message.split(sensitiveValue).join(redactedProviderErrorValue);
  }

  message = message
    .replace(
      /(\b(?:authorization|proxy-authorization|x-api-key|api[_ -]?key|access[_ -]?token)\b\s*["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s,;}\]"']+/gi,
      `$1${redactedProviderErrorValue}`,
    )
    .replace(/\bBearer\s+[^\s,;}\]"']+/gi, `Bearer ${redactedProviderErrorValue}`)
    .replace(/\bsk[-_][A-Za-z0-9._-]{6,}\b/gi, redactedProviderErrorValue)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const truncationSuffix = '... [truncated]';
  if (message.length <= maxLength) return message;
  return `${message.slice(0, maxLength - truncationSuffix.length)}${truncationSuffix}`;
}

function sanitizeOptionalProviderErrorMessage(
  value: unknown,
  sensitiveValues: readonly string[] = [],
): string | undefined {
  return sanitizeProviderDiagnosticField(value, sensitiveValues);
}

function sanitizeProviderDiagnosticField(
  value: unknown,
  sensitiveValues: readonly string[] = [],
): string | undefined {
  const field = normalizeErrorField(value);
  if (!field) return undefined;
  return sanitizeProviderErrorMessage(field, sensitiveValues, 512) || undefined;
}

function redactUrlQueryAndFragment(message: string): string {
  return message.replace(/\bhttps?:\/\/[^\s<>"']+/gi, (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      if (!parsed.search && !parsed.hash && !parsed.username && !parsed.password) return rawUrl;
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch {
      const queryIndex = rawUrl.search(/[?#]/);
      return queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
    }
  });
}

/**
 * These statuses describe a transient transport/provider condition. This is
 * deliberately only classification: NewApiProvider never retries itself.
 */
function isRetryableStatus(status: number | undefined): boolean {
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    (status !== undefined && status >= 500 && status <= 599)
  );
}

type ExtractedProviderError = {
  message?: string;
  code?: string;
  requestId?: string;
};

function extractProviderError(
  payload: unknown,
  sensitiveValues: readonly string[] = [],
): ExtractedProviderError {
  if (!isRecord(payload)) return {};
  const nested = isRecord(payload.error) ? payload.error : undefined;
  const rawMessage =
    normalizeErrorField(nested?.message) ??
    (typeof payload.error === 'string' ? normalizeErrorField(payload.error) : undefined) ??
    normalizeErrorField(payload.message);
  const message = rawMessage
    ? sanitizeProviderErrorMessage(rawMessage, sensitiveValues)
    : undefined;
  const rawCode =
    normalizeErrorField(nested?.code) ??
    normalizeErrorField(nested?.type) ??
    normalizeErrorField(payload.code) ??
    normalizeErrorField(payload.type);
  const code = sanitizeProviderDiagnosticField(rawCode, sensitiveValues);
  const rawRequestId =
    normalizeErrorField(nested?.request_id) ??
    normalizeErrorField(nested?.requestId) ??
    normalizeErrorField(payload.request_id) ??
    normalizeErrorField(payload.requestId);
  const requestId = sanitizeProviderDiagnosticField(rawRequestId, sensitiveValues);
  return { message, code, requestId };
}

function responseRequestId(
  response: Response,
  sensitiveValues: readonly string[] = [],
): string | undefined {
  const headers = (response as Response & { headers?: Headers }).headers;
  for (const name of ['x-request-id', 'x-requestid', 'request-id', 'openai-request-id']) {
    const value = headers?.get?.(name);
    const requestId = sanitizeProviderDiagnosticField(value, sensitiveValues);
    if (requestId) return requestId;
  }
  return undefined;
}

/** 网关关联 ID 必须完整可用；拒绝敏感、超长或需改写的值，不截断后冒充原身份。 */
function verifiedNewApiRequestId(
  value: unknown,
  sensitiveValues: readonly string[] = [],
): string | undefined {
  return typeof value === 'string' &&
    /^[A-Za-z0-9._:-]{1,64}$/.test(value) &&
    sanitizeProviderDiagnosticField(value, sensitiveValues) === value
    ? value
    : undefined;
}

/** 网关身份只认专用响应头，普通关联头和正文 ID 保持各自语义。 */
function responseRequestIds(
  response: Response,
  sensitiveValues: readonly string[] = [],
): NewApiRequestIds {
  const headers = (response as Response & { headers?: Headers }).headers;
  const requestId = responseRequestId(response, sensitiveValues);
  const newApiRequestId = verifiedNewApiRequestId(
    headers?.get?.('x-oneapi-request-id'),
    sensitiveValues,
  );
  return {
    ...(requestId ? { requestId } : {}),
    ...(newApiRequestId ? { newApiRequestId } : {}),
  };
}

/** 读取或解析正文失败时仍保留已收到的响应头身份，便于查询原调用且不重发。 */
function withNewApiRequestIds(
  error: unknown,
  requestIds: NewApiRequestIds,
  sensitiveValues: readonly string[] = [],
): NewApiProviderError {
  return new NewApiProviderError(
    error instanceof Error
      ? sanitizeProviderErrorMessage(error.message, sensitiveValues)
      : 'New API 响应处理失败',
    {
      ...(error instanceof NewApiProviderError
        ? {
            status: error.status,
            code: error.code,
            retryable: error.retryable,
            submissionOutcome: error.submissionOutcome,
            platformJobId: error.platformJobId,
            providerPayload: error.providerPayload,
            pollRequestId: error.pollRequestId,
            pollNewApiRequestId: error.pollNewApiRequestId,
          }
        : { retryable: false }),
      requestId:
        (error instanceof NewApiProviderError ? error.requestId : undefined) ??
        requestIds.requestId,
      newApiRequestId:
        requestIds.newApiRequestId ??
        (error instanceof NewApiProviderError ? error.newApiRequestId : undefined),
    },
  );
}

function getErrorName(error: unknown): string | undefined {
  return isRecord(error) && typeof error.name === 'string' ? error.name : undefined;
}

function normalizedMimeType(value: unknown): string | undefined {
  if (!nonEmptyString(value)) return undefined;
  const mimeType = value.split(';', 1)[0]?.trim().toLowerCase();
  return mimeType || undefined;
}

/**
 * 校验供应商声明的媒体 MIME 类型。
 *
 * 未声明或通用的 `application/octet-stream` 交由请求格式推断；一旦供应商
 * 明确声明了其他媒体类型，则必须与目标类型一致，避免错误内容被归档为图片
 * 或音频。发现跨媒体声明时抛出不可重试错误，让调用方保留诊断上下文。
 */
function validatedMediaMimeType(value: unknown, mediaType: 'image' | 'audio'): string | undefined {
  const mimeType = normalizedMimeType(value);
  if (!mimeType || mimeType === 'application/octet-stream') return undefined;
  if (!mimeType.startsWith(`${mediaType}/`)) {
    const label = mediaType === 'image' ? '图片' : '音频';
    throw new NewApiProviderError(`New API ${label}响应 MIME 类型与媒体类型不匹配`, {
      code: 'PROVIDER_OUTPUT_MIME_MISMATCH',
      retryable: false,
    });
  }
  return mimeType;
}

/** 解析内嵌数据地址；内容仍需由调用方执行 MIME 和 base64 校验。 */
function parseDataUrl(value: string): { base64: string; mimeType: string } | undefined {
  const match = /^data:([^;,\s]+)?;base64,([\s\S]*)$/i.exec(value.trim());
  if (!match || !match[2]) return undefined;
  return {
    base64: match[2],
    mimeType: normalizedMimeType(match[1]) ?? 'application/octet-stream',
  };
}

/** 判断是否包含非空且可解码的标准 base64，禁止把 URL 或错误文本当作媒体归档。 */
function isValidBase64(value: string): boolean {
  try {
    return atob(value).length > 0;
  } catch {
    return false;
  }
}

/** 返回合法的内嵌媒体编码，否则在归档前给出不含原始内容的明确诊断。 */
function validatedMediaBase64(value: string): string {
  const normalized = value.trim();
  if (!isValidBase64(normalized)) {
    throw new NewApiProviderError('New API 媒体响应不包含有效 base64', {
      code: 'PROVIDER_OUTPUT_BASE64_INVALID',
      retryable: false,
    });
  }
  return normalized;
}

function providerRemoteUrl(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
      return undefined;
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

function outputFormat(
  parameters: RunSnapshot['parameters'],
  ...values: unknown[]
): string | undefined {
  const candidate = [
    ...values,
    parameters.output_format,
    parameters.response_format,
    parameters.format,
  ]
    .filter((value): value is string => nonEmptyString(value))
    .map((value) => value.trim().toLowerCase())
    .find((value) => !['url', 'b64_json', 'base64', 'json'].includes(value));
  return candidate;
}

function imageMimeType(format?: string): string {
  switch (format?.toLowerCase()) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'avif':
      return 'image/avif';
    case 'png':
    default:
      return 'image/png';
  }
}

function audioMimeType(format?: string): string {
  switch (format?.toLowerCase()) {
    case 'wav':
      return 'audio/wav';
    case 'opus':
      return 'audio/opus';
    case 'aac':
      return 'audio/aac';
    case 'flac':
      return 'audio/flac';
    case 'ogg':
    case 'oga':
      return 'audio/ogg';
    case 'webm':
      return 'audio/webm';
    case 'pcm':
      return 'audio/pcm';
    case 'm4a':
    case 'mp4':
      return 'audio/mp4';
    case 'mp3':
    default:
      return 'audio/mpeg';
  }
}

function formatFromMimeType(mimeType: string | undefined): string | undefined {
  switch (mimeType) {
    case 'image/jpeg':
      return 'jpeg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    case 'image/avif':
      return 'avif';
    case 'audio/mpeg':
      return 'mp3';
    case 'audio/wav':
    case 'audio/x-wav':
      return 'wav';
    case 'audio/opus':
      return 'opus';
    case 'audio/aac':
      return 'aac';
    case 'audio/flac':
      return 'flac';
    case 'audio/ogg':
      return 'ogg';
    case 'audio/webm':
      return 'webm';
    case 'audio/mp4':
      return 'm4a';
    case 'audio/pcm':
      return 'pcm';
    case 'video/mp4':
      return 'mp4';
    case 'video/webm':
      return 'webm';
    case 'video/quicktime':
      return 'mov';
    case 'video/x-m4v':
      return 'm4v';
    default:
      return undefined;
  }
}

function mimeTypeFromUrl(url: string, mediaType: 'image' | 'audio'): string | undefined {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    const filename = pathname.slice(pathname.lastIndexOf('/') + 1);
    const dot = filename.lastIndexOf('.');
    if (dot <= 0 || dot === filename.length - 1) return undefined;
    const extension = filename.slice(dot + 1);
    if (mediaType === 'image') {
      if (!['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'].includes(extension)) return undefined;
      return imageMimeType(extension);
    }
    if (
      !['mp3', 'wav', 'opus', 'aac', 'flac', 'ogg', 'oga', 'webm', 'pcm', 'm4a', 'mp4'].includes(
        extension,
      )
    ) {
      return undefined;
    }
    return audioMimeType(extension);
  } catch {
    return undefined;
  }
}

/** 将供应商 usage 原样放入元数据，不在 Canvas 内推算或持久化费用。 */
function parseProviderUsage(payload: unknown): ProviderUsage | undefined {
  if (!isRecord(payload) || !Object.hasOwn(payload, 'usage')) return undefined;
  return { metadata: isRecord(payload.usage) ? { ...payload.usage } : { raw: payload.usage } };
}

/**
 * 解析单项文本结果；保留 Chat Completions 优先级，不能静默舍弃额外候选。
 * @param payload 供应商返回并解码后的 JSON 内容。
 * @returns 可归档的单项纯文本结果。
 * @throws {NewApiProviderError} 响应无有效文本或包含多个候选；多候选错误不可重试。
 */
function parseTextOutput(payload: unknown): Extract<ProviderOutput, { kind: 'text' }> {
  if (!isRecord(payload)) {
    throw new NewApiProviderError('New API 文本响应缺少 choices[0] 内容');
  }

  // 仅在缺少 choices 时读取 Responses 兼容字段，不能把损坏的标准响应重新解释为成功。
  let content: string | undefined;
  if ('choices' in payload) {
    if (!Array.isArray(payload.choices) || payload.choices.length === 0) {
      throw new NewApiProviderError('New API 文本响应缺少 choices[0] 内容');
    }
    if (payload.choices.length > 1) {
      throw new NewApiProviderError('New API 返回多个文本候选，当前运行仅支持单项归档', {
        code: 'PROVIDER_OUTPUT_CARDINALITY_UNSUPPORTED',
        retryable: false,
      });
    }
    const choice = payload.choices[0];
    if (!isRecord(choice)) throw new NewApiProviderError('New API 文本响应格式无效');
    const message = isRecord(choice.message) ? choice.message.content : undefined;
    content =
      extractTextContent(message) ?? (nonEmptyString(choice.text) ? choice.text : undefined);
  } else {
    content = nonEmptyString(payload.output_text)
      ? payload.output_text
      : extractResponsesText(payload.output);
  }

  if (content === undefined || content.trim().length === 0) {
    throw new NewApiProviderError('New API 文本响应内容为空');
  }
  return {
    mediaType: 'text',
    kind: 'text',
    text: content,
    mimeType: 'text/plain',
    format: 'txt',
  };
}

function extractResponsesText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (item.type === 'output_text' && nonEmptyString(item.text)) {
      parts.push(item.text);
      continue;
    }
    if (!Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isRecord(part) && part.type === 'output_text' && nonEmptyString(part.text)) {
        parts.push(part.text);
      }
    }
  }
  return parts.length > 0 ? parts.join('') : undefined;
}

function extractTextContent(value: unknown): string | undefined {
  if (nonEmptyString(value)) return value;
  if (isRecord(value) && nonEmptyString(value.text)) return value.text;
  if (!Array.isArray(value)) return undefined;
  const parts = value
    .map((part) => {
      if (nonEmptyString(part)) return part;
      if (isRecord(part) && nonEmptyString(part.text)) return part.text;
      return undefined;
    })
    .filter((part): part is string => part !== undefined);
  return parts.length > 0 ? parts.join('') : undefined;
}

const mediaCollectionKeys = ['data', 'images', 'output', 'results'] as const;

/** 一次响应只解析一个结果集合，逐项校验通过后才交给调用方，不补发或截断。 */
function parseImageBatch(
  payload: unknown,
  snapshot: RunSnapshot,
): {
  output: ImageProviderOutput;
  additionalImages?: ImageProviderOutput[];
  primaryImageIsGrid?: boolean;
} {
  const items = Array.isArray(payload)
    ? payload
    : isRecord(payload)
      ? mediaCollectionKeys.map((key) => payload[key]).find(Array.isArray)
      : undefined;
  if (!items) return { output: parseImageOutput(payload, snapshot) };
  if (items.length < 1 || items.length > 4) {
    throw new NewApiProviderError('New API 同步图片响应必须包含 1–4 张图片', {
      code: 'PROVIDER_OUTPUT_CARDINALITY_UNSUPPORTED',
      retryable: false,
    });
  }
  const parse = (item: unknown) =>
    parseImageOutput(payload, snapshot, isRecord(item) ? item : { data: item });
  const rawGridUrl = isRecord(payload)
    ? nonEmptyString(payload.grid_image_url)
      ? payload.grid_image_url
      : nonEmptyString(payload.gridImageUrl)
        ? payload.gridImageUrl
        : undefined
    : undefined;
  const gridUrl = rawGridUrl ? providerRemoteUrl(rawGridUrl) : undefined;
  if (gridUrl && items.length >= 2) {
    return {
      output: parseImageOutput(payload, snapshot, { url: gridUrl }),
      additionalImages: items.map(parse),
      primaryImageIsGrid: true,
    };
  }
  const [first, ...rest] = items;
  return { output: parse(first), ...(rest.length ? { additionalImages: rest.map(parse) } : {}) };
}

/**
 * 解析同步图片响应，优先返回已收到的内联字节，避免额外下载。
 * @param payload 供应商响应；空内联字段可回退 URL，data 中的远程 URL 不视作编码。
 * @param snapshot 用于沿用请求中的图片格式。
 * @param item 批量响应中的当前项；省略时仍强制单项归档。
 * @returns 已校验的内联图片或远程 URL。
 * @throws 内联内容损坏或 MIME 不匹配时抛出不可重试错误，不回退 URL。
 */
function parseImageOutput(
  payload: unknown,
  snapshot: RunSnapshot,
  item = firstMediaItem(payload),
): ImageProviderOutput {
  if (!item) throw new NewApiProviderError('New API 图片响应缺少 data[0] 内容');

  // New API's image gateway returns `output_format` alongside `data`, while
  // other OpenAI-compatible gateways put the same metadata on data[0]. Keep
  // the response-level value first so the persisted MIME type matches the
  // bytes actually returned by the provider.
  const response = isRecord(payload) ? payload : undefined;
  const format = outputFormat(
    snapshot.parameters,
    response?.output_format,
    response?.outputFormat,
    response?.format,
    item.format,
    item.output_format,
    item.outputFormat,
  );
  const explicitMimeType = validatedMediaMimeType(
    response?.mime_type ??
      response?.mimeType ??
      response?.content_type ??
      response?.contentType ??
      item.mime_type ??
      item.mimeType ??
      item.content_type ??
      item.contentType,
    'image',
  );
  const mimeType = explicitMimeType ?? imageMimeType(format);
  const imageUrlValue = item.url ?? item.image_url ?? item.imageUrl;
  const imageDataValue = item.data;
  const imageDataUrl =
    typeof imageDataValue === 'string' && /^https?:\/\//i.test(imageDataValue.trim())
      ? imageDataValue
      : undefined;
  const base64 =
    item.b64_json ??
    item.b64Json ??
    item.base64 ??
    (imageDataUrl && providerRemoteUrl(imageDataUrl) ? undefined : imageDataValue);
  if (nonEmptyString(base64)) {
    const dataUrl = parseDataUrl(base64);
    const dataUrlMimeType = dataUrl ? validatedMediaMimeType(dataUrl.mimeType, 'image') : undefined;
    return {
      mediaType: 'image',
      kind: 'base64',
      base64: validatedMediaBase64(dataUrl?.base64 ?? base64),
      mimeType: dataUrlMimeType ?? mimeType,
      format: format ?? formatFromMimeType(dataUrl?.mimeType),
    };
  }

  const url =
    (isRecord(imageUrlValue) ? imageUrlValue.url : imageUrlValue) ?? imageDataUrl ?? undefined;
  if (nonEmptyString(url)) {
    const dataUrl = parseDataUrl(url);
    if (dataUrl) {
      const dataUrlMimeType = validatedMediaMimeType(dataUrl.mimeType, 'image');
      return {
        mediaType: 'image',
        kind: 'base64',
        base64: validatedMediaBase64(dataUrl.base64),
        mimeType: dataUrlMimeType ?? mimeType,
        format: format ?? formatFromMimeType(dataUrl.mimeType),
      };
    }
    const safeUrl = providerRemoteUrl(url);
    if (safeUrl) {
      const urlMimeType = mimeTypeFromUrl(safeUrl, 'image');
      return {
        mediaType: 'image',
        kind: 'url',
        url: safeUrl,
        mimeType: explicitMimeType ?? (format ? imageMimeType(format) : (urlMimeType ?? mimeType)),
        format: format ?? formatFromMimeType(urlMimeType),
      };
    }
  }

  throw new NewApiProviderError('New API 图片响应缺少 url 或 base64 内容');
}

const chatImageDataUrl = /^data:image\/[^;,\s]+;base64,/i;

/** 跳过供应商明确标记为思考过程的内容。 */
function isChatReasoningPart(part: unknown): boolean {
  return (
    isRecord(part) &&
    (part.thought === true ||
      (typeof part.type === 'string' &&
        /^(?:reasoning|thinking|thought|analysis)(?:_|$)/i.test(part.type)))
  );
}

function chatImagePart(value: unknown, declared: boolean): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    if (declared && /^(?:data:image\/|https?:\/\/)/i.test(value.trim())) return { url: value };
    return undefined;
  }
  if (!isRecord(value) || isChatReasoningPart(value)) return undefined;
  const type = typeof value.type === 'string' ? value.type : '';
  if (/^(?:input|text|output_text|refusal|audio|video)(?:_|$)/i.test(type)) return undefined;
  const mime = value.mime_type ?? value.mimeType ?? value.content_type ?? value.contentType;
  const imageTyped =
    /^(?:image|output_image|image_url|image_base64|image_data)$/i.test(type) ||
    normalizedMimeType(mime)?.startsWith('image/');
  const inline = value.inline_data ?? value.inlineData;
  if (isRecord(inline) && nonEmptyString(inline.data)) {
    return { b64_json: inline.data, mime_type: inline.mime_type ?? inline.mimeType ?? mime };
  }
  const imageUrl = value.image_url ?? value.imageUrl;
  const url = isRecord(imageUrl) ? imageUrl.url : (imageUrl ?? value.url);
  if (
    nonEmptyString(url) &&
    (imageUrl !== undefined ||
      declared ||
      imageTyped ||
      chatImageDataUrl.test(url.trim()) ||
      (!type && /^https?:\/\//i.test(url.trim()) && mimeTypeFromUrl(url.trim(), 'image')))
  ) {
    return {
      url,
      mime_type:
        mime ?? (isRecord(imageUrl) ? (imageUrl.mime_type ?? imageUrl.mimeType) : undefined),
    };
  }
  const base64 = value.b64_json ?? value.b64Json;
  if (nonEmptyString(base64)) return { b64_json: base64, mime_type: mime };
  const data = value.base64 ?? value.data;
  if (!nonEmptyString(data)) return undefined;
  if (declared || imageTyped || chatImageDataUrl.test(data.trim())) {
    return { data, mime_type: mime };
  }
  return undefined;
}

/** 兼容明确的 Markdown 图片和原先支持的独立图片链接。 */
function chatImageTextParts(text: string): Record<string, unknown>[] {
  const standalone = text.trim();
  if (
    chatImageDataUrl.test(standalone) ||
    (/^https?:\/\/\S+$/i.test(standalone) && mimeTypeFromUrl(standalone, 'image'))
  )
    return [{ url: standalone }];
  const images: Record<string, unknown>[] = [];
  const markdown = text.replace(/```[\s\S]*?(?:```|$)|`[^`\r\n]+`/g, '');
  for (const match of markdown.matchAll(/(?<!\\)!\[[^\]]*\]\(([^)]*)\)/g)) {
    const target = match[1]?.trim() ?? '';
    const withoutTitle = target.replace(/\s+(?:"[^"\r\n]*"|'[^'\r\n]*')$/, '');
    const url = /^<[^>]+>$/.test(withoutTitle) ? withoutTitle.slice(1, -1) : withoutTitle;
    if (chatImageDataUrl.test(url) || /^https?:\/\/\S+$/i.test(url)) images.push({ url });
  }
  return images;
}

function parseChatImageOutput(payload: unknown, snapshot: RunSnapshot): ImageProviderOutput {
  const response = isRecord(payload) ? payload : undefined;
  const choices = Array.isArray(response?.choices) ? response.choices : [];
  const candidates = Array.isArray(response?.candidates) ? response.candidates : [];
  assertSingleMediaResult(choices);
  assertSingleMediaResult(candidates);
  const choice = choices[0] ?? candidates[0];
  const answer = isRecord(choice) ? choice : undefined;
  const reply = isRecord(answer?.message) ? answer.message : undefined;
  const content = reply ? reply.content : answer?.content;
  const nestedParts = Array.isArray(content)
    ? content
    : isRecord(content)
      ? content.parts
      : undefined;
  const parts =
    Array.isArray(nestedParts) && nestedParts.length > 0
      ? nestedParts
      : Array.isArray(reply?.parts)
        ? reply.parts
        : [];
  const imageEntries = Array.isArray(reply?.images) ? reply.images : [];
  assertSingleMediaResult(imageEntries);
  const contentParts = isChatReasoningPart(content)
    ? []
    : parts.filter((part) => !isChatReasoningPart(part));
  const declared = imageEntries.length > 0;
  const imageParts = declared ? imageEntries : [...contentParts, content];
  let images = imageParts
    .map((part) => chatImagePart(part, declared))
    .filter((part) => part !== undefined);
  const textParts = contentParts.filter(
    (part) =>
      !isRecord(part) ||
      part.type === undefined ||
      part.type === 'text' ||
      part.type === 'output_text',
  );
  const replyText =
    (isRecord(content) &&
    content.type !== undefined &&
    content.type !== 'text' &&
    content.type !== 'output_text'
      ? undefined
      : extractTextContent(Array.isArray(content) ? undefined : content)) ??
    extractTextContent(textParts);
  const text = (isChatReasoningPart(content) ? '' : (replyText ?? '')).replace(
    /<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi,
    '',
  );
  if (!declared && images.length === 0) images = chatImageTextParts(text);
  if (images.length > 0) {
    assertSingleMediaResult(images);
    return parseImageOutput({ data: images }, snapshot);
  }

  // 仅保留已知状态和响应形态，正文、地址和图片字节均不上报。
  const rawFinishReason = answer?.finish_reason ?? answer?.finishReason;
  const filterReasons = [
    'content_filter',
    'SAFETY',
    'IMAGE_SAFETY',
    'IMAGE_PROHIBITED_CONTENT',
    'RECITATION',
    'IMAGE_RECITATION',
    'BLOCKLIST',
    'PROHIBITED_CONTENT',
    'SPII',
  ];
  const lengthReasons = ['length', 'MAX_TOKENS'];
  const knownFinishReasons = [
    'stop',
    'STOP',
    'tool_calls',
    'function_call',
    'NO_IMAGE',
    ...filterReasons,
    ...lengthReasons,
  ];
  const finishReason =
    typeof rawFinishReason === 'string' && knownFinishReasons.includes(rawFinishReason)
      ? rawFinishReason
      : 'unknown';
  const feedback = response?.promptFeedback ?? response?.prompt_feedback;
  const blockReason = isRecord(feedback)
    ? (feedback.blockReason ?? feedback.block_reason)
    : undefined;
  const hasRefusal =
    nonEmptyString(reply?.refusal) ||
    nonEmptyString(answer?.refusal) ||
    [content, ...contentParts].some((part) => isRecord(part) && part.type === 'refusal');
  const reason = hasRefusal
    ? '上游明确拒绝了请求'
    : filterReasons.includes(finishReason) ||
        (nonEmptyString(blockReason) && blockReason !== 'BLOCK_REASON_UNSPECIFIED')
      ? '上游内容被过滤'
      : lengthReasons.includes(finishReason)
        ? '上游响应达到长度限制，已截断'
        : text.trim()
          ? '上游仅返回文字'
          : '上游未返回可用结果';
  throw new NewApiProviderError(`New API 聊天生图响应缺少图片内容（${reason}）`, {
    code: 'PROVIDER_IMAGE_OUTPUT_MISSING',
    retryable: false,
    providerPayload: {
      choiceCount: choices.length || candidates.length,
      contentType: content === null ? 'null' : Array.isArray(content) ? 'array' : typeof content,
      textLength: text.length,
      contentPartCount: parts.length,
      imageEntryCount: imageEntries.length,
      finishReason,
      hasRefusal,
    },
  });
}

function parseAudioOutput(payload: unknown, snapshot: RunSnapshot): AudioProviderOutput {
  const requestedFormat = outputFormat(snapshot.parameters);
  if (isBinaryResponsePayload(payload)) {
    if (payload.bytes.byteLength === 0) {
      throw new NewApiProviderError('New API 音频响应内容为空');
    }
    const detectedMimeType = validatedMediaMimeType(payload.mimeType, 'audio');
    const mimeType =
      detectedMimeType && detectedMimeType !== 'application/octet-stream'
        ? detectedMimeType
        : audioMimeType(requestedFormat);
    return {
      mediaType: 'audio',
      kind: 'base64',
      base64: bytesToBase64(payload.bytes),
      mimeType,
      format: formatFromMimeType(mimeType) ?? requestedFormat,
    };
  }

  const item = firstMediaItem(payload) ?? (isRecord(payload) ? payload : undefined);
  if (!item) throw new NewApiProviderError('New API 音频响应格式无效');
  const format = outputFormat(snapshot.parameters, item.format, item.output_format);
  const mimeType =
    validatedMediaMimeType(
      item.mime_type ?? item.mimeType ?? item.content_type ?? item.contentType,
      'audio',
    ) ?? audioMimeType(format);
  const audioUrlValue = item.url ?? item.audio_url ?? item.audioUrl;
  const audioDataValue = item.data;
  const audioDataUrl =
    typeof audioDataValue === 'string' && /^https?:\/\//i.test(audioDataValue.trim())
      ? audioDataValue
      : undefined;
  const url =
    (isRecord(audioUrlValue) ? audioUrlValue.url : audioUrlValue) ?? audioDataUrl ?? undefined;
  if (nonEmptyString(url)) {
    const dataUrl = parseDataUrl(url);
    if (dataUrl) {
      const dataUrlMimeType = validatedMediaMimeType(dataUrl.mimeType, 'audio');
      return {
        mediaType: 'audio',
        kind: 'base64',
        base64: validatedMediaBase64(dataUrl.base64),
        mimeType: dataUrlMimeType ?? mimeType,
        format: format ?? formatFromMimeType(dataUrl.mimeType),
      };
    }
    const safeUrl = providerRemoteUrl(url);
    if (safeUrl) {
      return {
        mediaType: 'audio',
        kind: 'url',
        url: safeUrl,
        mimeType:
          validatedMediaMimeType(
            item.mime_type ?? item.mimeType ?? item.content_type ?? item.contentType,
            'audio',
          ) ??
          mimeTypeFromUrl(safeUrl, 'audio') ??
          mimeType,
        format: format ?? formatFromMimeType(mimeTypeFromUrl(safeUrl, 'audio')),
      };
    }
  }

  const base64 = item.b64_json ?? item.b64Json ?? item.base64 ?? item.audio ?? item.data;
  if (nonEmptyString(base64)) {
    const dataUrl = parseDataUrl(base64);
    const dataUrlMimeType = dataUrl ? validatedMediaMimeType(dataUrl.mimeType, 'audio') : undefined;
    return {
      mediaType: 'audio',
      kind: 'base64',
      base64: validatedMediaBase64(dataUrl?.base64 ?? base64),
      mimeType: dataUrlMimeType ?? mimeType,
      format: format ?? formatFromMimeType(dataUrl?.mimeType),
    };
  }
  throw new NewApiProviderError('New API 音频响应缺少 url 或 base64 内容');
}

/** 单输出运行不允许静默丢弃供应商返回的多项媒体。 */
function firstMediaItem(payload: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(payload)) {
    assertSingleMediaResult(payload);
    const first = payload[0];
    if (isRecord(first)) return first;
    if (nonEmptyString(first)) return { data: first };
    return undefined;
  }
  if (!isRecord(payload)) return undefined;
  for (const key of mediaCollectionKeys) {
    const collection = payload[key];
    if (Array.isArray(collection)) {
      assertSingleMediaResult(collection);
      const first = collection[0];
      if (isRecord(first)) return first;
      if (nonEmptyString(first)) return { data: first };
    }
  }
  return payload;
}

/** 生成结果目前只有一个归档槽位，多项响应必须交由调用方明确处理。 */
function assertSingleMediaResult(items: unknown[]): void {
  if (items.length > 1) {
    throw new NewApiProviderError('New API 返回多个媒体结果，当前运行仅支持单项归档', {
      code: 'PROVIDER_OUTPUT_CARDINALITY_UNSUPPORTED',
      retryable: false,
    });
  }
}

function isBinaryResponsePayload(value: unknown): value is BinaryResponsePayload {
  return isRecord(value) && value.__newApiBinary === true && value.bytes instanceof Uint8Array;
}

function bytesToBase64(bytes: Uint8Array): string {
  // `btoa` is available in browsers but not in all Node runtimes. Buffer is
  // intentionally accessed through the global value to keep this package
  // usable in both environments without a Node-only import.
  const bufferCtor = (
    globalThis as { Buffer?: { from(value: Uint8Array): { toString(encoding: string): string } } }
  ).Buffer;
  if (bufferCtor) return bufferCtor.from(bytes).toString('base64');
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** 有界读取 JSON 或媒体内容；取消信号涵盖响应体，不仅涵盖响应头。 */
async function readResponsePayload(
  response: Response,
  maxBytes = defaultResponseContentLimit,
  signal?: AbortSignal,
): Promise<unknown> {
  const headers = (response as Response & { headers?: Headers }).headers;
  const mimeType = normalizedMimeType(headers?.get?.('content-type'));
  const declaredLength = Number(headers?.get?.('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    discardResponseBody(response);
    throw new NewApiProviderError('New API 响应超过大小限制', {
      code: 'RESPONSE_TOO_LARGE',
      retryable: false,
    });
  }
  if (typeof response.arrayBuffer !== 'function') {
    return withResponseAbort(() => response.json(), signal);
  }
  const bytes = await readResponseBytes(response, maxBytes, signal);
  const text = new TextDecoder().decode(bytes);
  const looksLikeJson =
    mimeType?.includes('json') || /^[\s]*[\[{]/.test(text) || text.trim() === '';
  if (looksLikeJson) {
    try {
      if (text.trim() === '') return {};
      const parsed = JSON.parse(text) as unknown;
      return typeof parsed === 'string' ? { data: parsed } : parsed;
    } catch {
      if (mimeType?.includes('json')) return {};
    }
  }
  return { __newApiBinary: true, bytes, mimeType } satisfies BinaryResponsePayload;
}

/**
 * 清理已经拒绝的响应；底层取消失败不得覆盖原始诊断或阻塞错误返回。
 * 此操作只释放本地流，不代表远程任务已取消。
 */
function discardResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

/**
 * 将读取操作绑定到请求信号；使用稳定 AbortError，避免泄露调用方的取消原因。
 * 无论操作还是取消先完成，均移除监听，底层操作晚到的异常也有处理器。
 */
async function withResponseAbort<Value>(
  operation: () => Promise<Value>,
  signal?: AbortSignal,
): Promise<Value> {
  if (!signal) return operation();
  if (signal.aborted) throw new DOMException('Provider response aborted', 'AbortError');
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException('Provider response aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([operation(), aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** 逐块执行大小限制及取消检查；失败时释放读取锁并异步关闭底层流。 */
async function readResponseBytes(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await withResponseAbort(() => reader.read(), signal);
        if (next.done) break;
        const chunk = next.value;
        total += chunk.byteLength;
        if (total > maxBytes) {
          throw new NewApiProviderError('New API 响应超过大小限制', {
            code: 'RESPONSE_TOO_LARGE',
            retryable: false,
          });
        }
        chunks.push(chunk);
      }
    } catch (error) {
      void reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  const bytes = new Uint8Array(await withResponseAbort(() => response.arrayBuffer(), signal));
  if (bytes.byteLength > maxBytes) {
    throw new NewApiProviderError('New API 响应超过大小限制', {
      code: 'RESPONSE_TOO_LARGE',
      retryable: false,
    });
  }
  return bytes;
}

/**
 * 读取即将发送的请求体里的主提示词字段。
 *
 * 兼容顶层 prompt 与 Seedance content 文本块；纯视觉参考记录空文本。
 * 缺失已知结构时明确失败，不用节点标签推测实际请求。
 */
function sentPromptText(body: Record<string, unknown> | FormData): string {
  if (!(body instanceof FormData) && Array.isArray(body.content)) {
    return body.content
      .filter((part) => isRecord(part) && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text as string)
      .join('\n');
  }
  const value = body instanceof FormData ? body.get('prompt') : body.prompt;
  if (typeof value !== 'string') throw new TypeError('New API 请求体缺少可记录的提示词字段');
  return value;
}

/** 聊天消息里的内联媒体；文本块不占用资源身份。 */
type ChatMediaPart = Exclude<ChatContentPart, { type: 'text' }>;

/**
 * 聊天消息里的内联媒体在端口语义上最接近的引用角色。
 * 消息本身没有画布端口，这里只按供应商内容类型归类，不改变实际发送字段。
 */
function chatMediaPartRole(part: ChatMediaPart): PortRole {
  if (part.type === 'image_url') return 'referenceImage';
  if (part.type === 'input_audio') return 'audioTrack';
  return 'content';
}

/**
 * 从实际发送的 Chat Completions 消息派生请求文本。
 *
 * 一条消息对应一个文本块，顺序即消息顺序；数组内容只拼接 `type: 'text'` 块，
 * 提示词媒体与连线媒体分别按实际发送顺序对应冻结输入，只保留脱敏名称与资产身份、版本。
 */
function textRequestPromptCapture(
  snapshot: RunSnapshot,
  messages: readonly {
    role: 'user';
    name?: string;
    content: string | ChatContentPart[];
  }[],
  sensitiveValues: readonly string[],
): { parts: RequestPromptPart[]; resources: RequestPromptResource[] } {
  const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
  const mentions =
    target?.data.promptDocument?.blocks.filter(
      (block) => block.type === 'mention' && block.mediaType !== 'text',
    ) ?? [];
  const inputs = orderedRunInputs(snapshot);
  const parts: RequestPromptPart[] = [];
  const resources: RequestPromptResource[] = [];
  let mentionIndex = 0;
  let inputIndex = 0;
  messages.forEach((message, order) => {
    const input = message.name ? inputs[inputIndex++] : undefined;
    const content = message.content;
    parts.push({
      order,
      role: message.role,
      ...(message.name ? { name: message.name } : {}),
      text: Array.isArray(content)
        ? content.map((part) => (part.type === 'text' ? part.text : '')).join('')
        : content,
    });
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (part.type === 'text') continue;
      if (input) {
        const assetId = input.sourceAssetId ?? input.snapshot.data.assetId;
        const name = requestResourceName(input.snapshot.data.label, sensitiveValues);
        resources.push({
          ...(assetId ? { assetId } : {}),
          ...(input.sourceAssetVersion ? { assetVersion: input.sourceAssetVersion } : {}),
          ...(name ? { name } : {}),
          role: input.role,
          sortOrder: resources.length,
          mediaType: input.snapshot.data.mediaType,
        });
        continue;
      }
      const mention = mentions[mentionIndex];
      mentionIndex += 1;
      if (!mention || mention.type !== 'mention') continue;
      const frozen = snapshot.promptMentions?.find(
        (candidate) =>
          (candidate.nodeId ?? snapshot.targetNodeId) === snapshot.targetNodeId &&
          candidate.mentionId === mention.mentionId,
      );
      const assetVersion = frozen?.assetVersion ?? mention.assetVersion;
      const name = requestResourceName(mention.label, sensitiveValues);
      resources.push({
        assetId: mention.assetId,
        ...(assetVersion ? { assetVersion } : {}),
        ...(name ? { name } : {}),
        role: chatMediaPartRole(part),
        sortOrder: resources.length,
        mediaType: mention.mediaType,
      });
    }
  });
  return { parts, resources };
}

/**
 * 把实际发送的原图记录为参考资源身份。
 *
 * 保存快照里已冻结的脱敏显示名、资产 ID 与版本；输入缺少资产身份时保留角色与顺序，
 * 绝不从 data URL、文件名或节点当前编辑状态推断身份。
 */
function imagePromptResources(
  images: readonly ImageSourceInput[],
  sensitiveValues: readonly string[],
): RequestPromptResource[] {
  return images.map((input, sortOrder) => {
    const assetId = input.sourceAssetId ?? input.snapshot.data.assetId;
    const assetVersion = input.assetVersion;
    const name = requestResourceName(input.snapshot.data.label, sensitiveValues);
    return {
      ...(assetId ? { assetId } : {}),
      ...(assetVersion ? { assetVersion } : {}),
      ...(name ? { name } : {}),
      role: input.role,
      sortOrder,
      mediaType: 'image',
    };
  });
}

/**
 * 把视频创建体里真正携带的媒体记录为参考资源身份。
 *
 * 只记录请求体实际出现的帧、参考图片、视频和音频及其冻结脱敏名称；被预检丢弃或
 * 未映射的输入不会因为出现在快照里就被写进记录。
 * @param snapshot 用于与实际请求共享目标节点的显式资源顺序。
 * @param body 已组装的创建体，只记录其中实际发送的媒体字段。
 * @param inputs 已校验角色和冻结身份的视频输入。
 * @returns 与发送顺序一致的脱敏资源记录，不保存 URL 或媒体字节。
 */
function videoPromptResources(
  snapshot: RunSnapshot,
  body: Record<string, unknown>,
  inputs: VideoInputMapping,
  sensitiveValues: readonly string[],
  manju: boolean,
): RequestPromptResource[] {
  const candidates = [
    ...new Set([...orderedVideoMedia(snapshot, inputs), ...(inputs.allInputs ?? [])]),
  ].filter((input) => input.snapshot.data.mediaType !== 'text');
  const used = new Set<RunInputSnapshot>();
  const sentMedia = collectVideoRequestMedia(manju ? { ...body, metadata: undefined } : body);
  return sentMedia.map((media, sortOrder) => {
    const role = videoRequestMediaRole(media);
    const content = videoRequestMediaContent(media.value);
    const matches = candidates.filter((input) => {
      if (used.has(input) || input.snapshot.data.mediaType !== media.mediaType || !content)
        return false;
      const source = input.snapshot.data.contentUrl?.trim();
      if (!source || (source !== content && providerRemoteUrl(source) !== content)) return false;
      // Manju 的三个数组不带 role；按已验证的类型和 URL 对应回冻结用途。
      if (manju) return true;
      const inputRole =
        input === inputs.firstFrame
          ? 'firstFrame'
          : input === inputs.lastFrame
            ? 'lastFrame'
            : input.role;
      return (
        providerVideoMediaRole(media.mediaType, inputRole) ===
        providerVideoMediaRole(media.mediaType, role)
      );
    });
    // 相同内容若对应不同资产/版本，URL 本身不足以确定身份，不能按数组位置猜测。
    const identities = new Set(
      matches.map((input) =>
        JSON.stringify([
          input.sourceAssetId ?? input.snapshot.data.assetId ?? input.nodeId,
          input.sourceAssetVersion,
        ]),
      ),
    );
    const input = identities.size === 1 ? matches[0] : undefined;
    if (input) used.add(input);
    const protectedValues = [
      ...sensitiveValues,
      ...(content ? [content, parseDataUrl(content)?.base64 ?? ''] : []),
    ];
    if (content && /^https?:\/\//i.test(content)) {
      try {
        for (const [key, value] of new URL(content).searchParams) {
          if (/(?:signature|sig|token|secret|key|credential|authorization)/i.test(key))
            protectedValues.push(value);
        }
      } catch {
        /* 无效地址不会被用来推断或保存身份。 */
      }
    }
    const assetId = input
      ? requestResourceName(
          input.sourceAssetId ?? input.snapshot.data.assetId,
          protectedValues,
          512,
        )
      : undefined;
    const name = input
      ? requestResourceName(input.snapshot.data.label, protectedValues)
      : undefined;
    return {
      ...(assetId ? { assetId } : {}),
      ...(assetId && input?.sourceAssetVersion ? { assetVersion: input.sourceAssetVersion } : {}),
      ...(name ? { name } : {}),
      role: input?.role ?? role,
      sortOrder,
      mediaType: media.mediaType,
    };
  });
}

/** 仅在内存中提取可与已授权素材对应的完整地址/内容；忽略参数伪造的 asset_id。 */
function videoRequestMediaContent(value: unknown): string | undefined {
  if (nonEmptyString(value)) return value.trim();
  if (!isRecord(value)) return undefined;
  return normalizeErrorField(value.url ?? value.dataUrl ?? value.data);
}

/** 将实际协议用途收成现有记录枚举；不保存供应商自定义角色或任意参数文本。 */
function videoRequestMediaRole(media: VideoRequestMedia): PortRole {
  const valueType = isRecord(media.value) ? media.value.type : undefined;
  const raw = media.role ?? (typeof valueType === 'string' ? valueType : media.field);
  if (portRoles.includes(raw as PortRole)) return raw as PortRole;
  const role = raw.replaceAll('_', '').toLowerCase();
  if (
    ['firstframe', 'startframe', 'inputreference'].includes(role) ||
    (role === 'image' && media.field === 'image')
  )
    return 'firstFrame';
  if (['lastframe', 'endframe'].includes(role)) return 'lastFrame';
  return media.mediaType === 'image'
    ? 'referenceImage'
    : media.mediaType === 'audio'
      ? 'audioTrack'
      : 'content';
}

/**
 * 从冻结参数复制 Provider 字段，不修改快照；推理强度只映射到文本请求。
 * @param parameters 目标节点的冻结参数，包括画布别名和供应商字段。
 * @param mediaType 目标媒体类型，决定参数校验与别名映射规则。
 * @param modelAlias 图片模型的精确 ID，仅对已知模型应用公开尺寸边界。
 * @returns 移除画布专用字段后的请求参数。
 * @throws {NewApiProviderError} 参数冲突，或请求当前无法归档的多项、流式输出。
 */
function providerParameters(
  parameters: Record<string, unknown>,
  mediaType: 'text' | 'image' | 'audio',
  modelAlias?: string,
): Record<string, unknown> {
  const {
    inferenceStrength,
    prompt: _prompt,
    // `input` 是 provider-neutral 的音频提示词别名，会在下方映射到接口字段，不能重复透传。
    input: _input,
    // Midjourney 使用最终提示词承载画布参数，不发送内部对象。
    midjourney: _midjourney,
    midjourneyOperation: _midjourneyOperation,
    ...providerParameters
  } = parameters;
  if (
    mediaType === 'text' &&
    typeof inferenceStrength === 'string' &&
    inferenceStrength.trim().length > 0
  ) {
    if (
      Object.hasOwn(parameters, 'reasoning_effort') &&
      parameters.reasoning_effort !== undefined &&
      typeof parameters.reasoning_effort !== 'string'
    ) {
      throw invalidProviderParameter(
        mediaType,
        'inferenceStrength/reasoning_effort',
        '显式原生值不能被推理强度覆盖',
      );
    }
    const reasoningEffort = normalizeErrorField(parameters.reasoning_effort);
    if (reasoningEffort !== undefined && reasoningEffort !== inferenceStrength.trim()) {
      throw invalidProviderParameter(mediaType, 'inferenceStrength/reasoning_effort', '别名值冲突');
    }
    providerParameters.reasoning_effort = inferenceStrength.trim();
  }
  if (mediaType === 'image') {
    try {
      const normalized = normalizeImageOutputParameters(providerParameters, modelAlias);
      if (
        /^(?:[1-4]K|auto)$/.test(String(normalized.size ?? '')) ||
        normalized.size === undefined
      ) {
        const ratio = normalized.aspect_ratio ?? normalized.aspectRatio ?? normalized.ratio;
        if (ratio !== undefined) {
          delete normalized.aspectRatio;
          delete normalized.ratio;
          normalized.aspect_ratio = ratio;
        }
      }
      return normalized;
    } catch (error) {
      if (!(error instanceof ImageOutputParameterError)) throw error;
      throw new NewApiProviderError(error.message, {
        code: 'INVALID_PROVIDER_PARAMETER',
        retryable: false,
      });
    }
  }
  return providerParameters;
}

/** 标准 Images API 的 size 需要像素尺寸；画布保存的 K 档只在发送时换算。 */
function imagesApiParameters(
  parameters: Record<string, unknown>,
  modelAlias: string,
): Record<string, unknown> {
  const sizeAliases = ['size', 'image_size', 'imageSize'] as const;
  const sizeValues = sizeAliases
    .map((key) => parameters[key])
    .filter((value) => value !== undefined && value !== null)
    .map((value) => (typeof value === 'string' ? value.trim() : String(value)));
  const sizeTier = sizeValues.find((value) => /^[1-4]k$/i.test(value));
  if (!sizeTier) return providerParameters(parameters, 'image', modelAlias);

  const canonicalTier = sizeTier.toLowerCase();
  if (sizeValues.some((value) => value.toLowerCase() !== canonicalTier))
    throw invalidProviderParameter('image', 'size', '档位别名冲突');

  const resolution =
    parameters.resolution ?? parameters.image_resolution ?? parameters.imageResolution;
  if (
    resolution !== undefined &&
    resolution !== null &&
    String(resolution).trim().toLowerCase() !== canonicalTier
  )
    throw invalidProviderParameter('image', 'size/resolution', '档位冲突');

  const qualityAliases = ['quality', 'image_quality', 'imageQuality'] as const;
  const qualityValues = qualityAliases
    .map((key) => parameters[key])
    .filter((value) => value !== undefined && value !== null)
    .map((value) => (typeof value === 'string' ? value.trim() : String(value)));
  if (
    qualityValues.some((value) => /^[1-4]k$/i.test(value) && value.toLowerCase() !== canonicalTier)
  )
    throw invalidProviderParameter('image', 'size/quality', '档位冲突');

  const converted = { ...parameters };
  for (const key of sizeAliases) delete converted[key];
  for (const key of ['resolution', 'image_resolution', 'imageResolution']) delete converted[key];
  for (const key of qualityAliases) {
    const value = converted[key];
    if (typeof value === 'string' && /^[1-4]k$/i.test(value.trim())) delete converted[key];
  }
  converted.resolution = canonicalTier;

  const normalized = providerParameters(converted, 'image', modelAlias);
  if (typeof normalized.size !== 'string' || !/^\d+x\d+$/i.test(normalized.size))
    throw invalidProviderParameter('image', 'size', 'K 档需要可转换为像素尺寸的比例');
  return normalized;
}

/** New API 的 Gemini Chat 兼容层仅从 extra_body.google.image_config 读取图片配置。 */
function geminiChatImageParameters(
  parameters: Record<string, unknown>,
  modelAlias: string,
): Record<string, unknown> {
  const normalized = providerParameters(parameters, 'image', modelAlias);
  const imageConfig = geminiImageConfig(normalized);
  const result = { ...normalized };
  // These are Images API aliases. Sending them to Chat Completions either has no effect or is ambiguous.
  for (const key of [
    'size',
    'image_size',
    'imageSize',
    'resolution',
    'aspectRatio',
    'aspect_ratio',
    'ratio',
    'quality',
    'image_quality',
    'imageQuality',
  ])
    delete result[key];
  if (!imageConfig) return result;

  const extraBody = result.extra_body;
  if (extraBody !== undefined && !isRecord(extraBody))
    throw invalidProviderParameter('image', 'extra_body', '必须是对象，才能写入 Gemini 图片配置');
  const google = extraBody?.google;
  if (google !== undefined && !isRecord(google))
    throw invalidProviderParameter(
      'image',
      'extra_body.google',
      '必须是对象，才能写入 Gemini 图片配置',
    );
  const existingImageConfig = google?.image_config;
  if (existingImageConfig !== undefined && !isRecord(existingImageConfig))
    throw invalidProviderParameter(
      'image',
      'extra_body.google.image_config',
      '必须是对象，才能写入 Gemini 图片配置',
    );
  result.extra_body = {
    ...(extraBody ?? {}),
    google: {
      ...(google ?? {}),
      image_config: { ...(existingImageConfig ?? {}), ...imageConfig },
    },
  };
  return result;
}

const geminiImageResolutionForLongEdge: Readonly<Record<number, '1K' | '2K' | '4K'>> = {
  1024: '1K',
  2048: '2K',
  3840: '4K',
};

const geminiImageAspectRatios = [
  '1:1',
  '16:9',
  '9:16',
  '4:3',
  '3:4',
  '3:2',
  '2:3',
  '21:9',
] as const;

/** Native tiers go directly to Gemini; legacy pixels remain compatible. */
function geminiImageConfig(
  parameters: Record<string, unknown>,
):
  | { aspect_ratio?: (typeof geminiImageAspectRatios)[number]; image_size?: '1K' | '2K' | '4K' }
  | undefined {
  const size = parameters.size;
  if (size === undefined || (typeof size === 'string' && /^[1-4]k$/i.test(size))) {
    const tier = typeof size === 'string' ? size.toUpperCase() : undefined;
    if (tier && !['1K', '2K', '4K'].includes(tier))
      throw invalidProviderParameter('image', 'size', 'Gemini 图片清晰度仅支持 1K、2K、4K');
    const ratio = parameters.aspect_ratio ?? parameters.aspectRatio ?? parameters.ratio;
    if (ratio !== undefined && !geminiImageAspectRatios.some((candidate) => candidate === ratio))
      throw invalidProviderParameter(
        'image',
        'aspect_ratio',
        'Gemini 图片比例不受支持，请选择标准比例',
      );
    return tier || ratio
      ? {
          ...(tier ? { image_size: tier as '1K' | '2K' | '4K' } : {}),
          ...(ratio ? { aspect_ratio: ratio as (typeof geminiImageAspectRatios)[number] } : {}),
        }
      : undefined;
  }
  if (size === undefined || (typeof size === 'string' && size.trim().toLowerCase() === 'auto'))
    return undefined;
  if (typeof size !== 'string')
    throw invalidProviderParameter('image', 'size', 'Gemini 图片尺寸必须是 WIDTHxHEIGHT');
  const dimensions = /^(\d+)x(\d+)$/i.exec(size.trim());
  if (!dimensions)
    throw invalidProviderParameter('image', 'size', 'Gemini 图片尺寸必须是 WIDTHxHEIGHT');
  const width = Number(dimensions[1]);
  const height = Number(dimensions[2]);
  const imageSize = geminiImageResolutionForLongEdge[Math.max(width, height)];
  if (!imageSize)
    throw invalidProviderParameter('image', 'size', 'Gemini 图片清晰度仅支持 1K、2K、4K');
  const resolution = imageSize.toLowerCase();
  const aspectRatio = geminiImageAspectRatios.find(
    (candidate) =>
      resolveImageOutputParameters({ resolution, aspectRatio: candidate }).size ===
      `${width}x${height}`,
  );
  if (!aspectRatio)
    throw invalidProviderParameter('image', 'size', 'Gemini 图片比例不受支持，请选择标准比例');
  return { aspect_ratio: aspectRatio, image_size: imageSize };
}

/** 返回字段范围或类型错误；约束描述由本地代码提供，不拼接不可信输入值。 */
function invalidProviderParameter(
  mediaType: MediaType,
  parameter: string,
  constraint: string,
): NewApiProviderError {
  return new NewApiProviderError(`New API ${mediaType} 参数 ${parameter} ${constraint}`, {
    code: 'INVALID_PROVIDER_PARAMETER',
    retryable: false,
  });
}

type PromptSource = {
  value: string;
  /** A configured node/parameter prompt, as opposed to a display-label fallback. */
  explicit: boolean;
};

type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'input_audio'; input_audio: { data: string; format: string } }
  | { type: 'video_url'; video_url: string };

type ParsedProviderDataUrl = {
  mimeType: string;
  payload: string;
  isBase64: boolean;
};

type VideoInputMapping = {
  allInputs?: RunInputSnapshot[];
  prompt?: RunInputSnapshot;
  negativePrompt?: RunInputSnapshot;
  firstFrame?: RunInputSnapshot;
  lastFrame?: RunInputSnapshot;
  referenceImages: RunInputSnapshot[];
  referenceVideos: RunInputSnapshot[];
  referenceAudios: RunInputSnapshot[];
};

/**
 * The OpenAI-compatible endpoints do not share a reference-input schema. Keep
 * the mapping at this provider boundary and fail before an outbound request
 * whenever a canvas role has no documented field for the selected endpoint.
 */
function orderedRunInputs(snapshot: RunSnapshot): RunInputSnapshot[] {
  return snapshot.inputs
    .map((input, index) => ({ input, index }))
    .sort((left, right) => left.input.sortOrder - right.input.sortOrder || left.index - right.index)
    .map(({ input }) => input);
}

/**
 * 在既有去重、角色分组之后应用目标节点的参考资源顺序，不参与正文或冻结提及校验。
 * @param snapshot 目标 resourceRefs 含 attached:true 或 ordered: ID 时按保存顺序排序；旧别名保持原输入顺序，名称不参与身份匹配。
 * @param inputs 已按旧规则排序的参考数组，不包含需要固定槽位的首尾帧。
 * @param versionOf 运行输入的冻结版本；source-bound refs 不替换连线版本，也不据此新增原图。
 * @returns 按资产 ID 和明确版本精确匹配的新数组；重复排序项取首次，未列项稳定追加。
 */
function orderResourceReferenceInputs<T extends RunInputSnapshot>(
  snapshot: RunSnapshot,
  inputs: readonly T[],
  versionOf: (input: T) => number | undefined = (input) => input.sourceAssetVersion,
): T[] {
  const refs = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId)?.data.resourceRefs;
  if (!refs?.some((ref) => ref.attached || ref.id.startsWith('ordered:'))) return [...inputs];
  const orderByVersion = new Map<string, number>();
  refs.forEach((ref, index) => {
    // 缺少版本不能视为通配符，否则会把同一资产的不同冻结版本一起前置。
    if (ref.assetVersion === undefined) return;
    const key = `${ref.assetId}:${ref.assetVersion}`;
    if (!orderByVersion.has(key)) orderByVersion.set(key, index);
  });
  return inputs
    .map((input, index) => {
      const assetId = input.sourceAssetId ?? input.snapshot.data.assetId;
      const version = versionOf(input);
      const order =
        assetId && version !== undefined ? orderByVersion.get(`${assetId}:${version}`) : undefined;
      return { input, index, order: order ?? refs.length };
    })
    .sort((left, right) => left.order - right.order || left.index - right.index)
    .map(({ input }) => input);
}

function resolvePromptSource(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt: string | undefined,
  mediaType: 'text' | 'image' | 'audio' | 'video',
  nodePromptDocument?: PromptDocument,
): PromptSource {
  if (nodePromptDocument !== undefined) {
    return { value: renderPromptDocument(nodePromptDocument), explicit: true };
  }
  const parameterPrompt = normalizeErrorField(snapshot.parameters.prompt);
  // The TTS endpoint names its primary text field `input`. Treat it as the
  // same provider-neutral prompt source while removing it from raw parameters.
  const audioInput =
    mediaType === 'audio' ? normalizeErrorField(snapshot.parameters.input) : undefined;
  const configuredPrompt = parameterPrompt ?? audioInput ?? normalizeErrorField(nodePrompt);
  return configuredPrompt
    ? { value: configuredPrompt, explicit: true }
    : { value: label, explicit: false };
}

/**
 * 从 Worker 临时水合的运行快照构造 Provider-neutral 提及列表。
 *
 * 函数严格核对冻结身份与文档块，防止 Provider 收到“标签看似正确、实际
 * 资产或版本不一致”的输入。返回列表保持快照中的提及顺序和重复项。
 *
 * @throws 当冻结提及没有对应文档块、媒体身份不一致或内容尚未解析时抛错。
 */
export function resolveProviderMentions(
  snapshot: RunSnapshot,
  upscaleFiles?: ReadonlyMap<string, Blob>,
): ResolvedMention[] {
  return (snapshot.promptMentions ?? []).map((frozen) => {
    const nodeId = frozen.nodeId ?? snapshot.targetNodeId;
    const node = snapshot.nodes.find((candidate) => candidate.id === nodeId);
    const block = node?.data.promptDocument?.blocks.find(
      (candidate) => candidate.type === 'mention' && candidate.mentionId === frozen.mentionId,
    );
    if (!node || !block || block.type !== 'mention') {
      throw new Error(`resolved prompt mention ${frozen.mentionId} is missing from node ${nodeId}`);
    }
    if (block.assetId !== frozen.assetId || block.mediaType !== frozen.mediaType) {
      throw new Error(
        `resolved prompt mention ${frozen.mentionId} does not match its frozen identity`,
      );
    }
    // Worker 只在 Provider 进程内注入素材地址、类型和版本时长；它们不属于
    // PromptMention 持久化协议，因此通过受控记录读取而不扩展领域类型。
    const hydratedBlock = block as unknown as Record<string, unknown>;
    const mimeType = nonEmptyString(hydratedBlock.mimeType)
      ? hydratedBlock.mimeType.trim()
      : undefined;
    const yuanliuReference =
      nodeId === snapshot.targetNodeId &&
      Boolean(yuanliuVideoContractForModel(snapshot.modelAlias));
    const dataUrl = nonEmptyString(hydratedBlock.contentUrl)
      ? yuanliuReference
        ? hydratedBlock.contentUrl
        : hydratedBlock.contentUrl.trim()
      : undefined;
    const remoteUrl = dataUrl ? providerRemoteUrl(dataUrl) : undefined;
    const upscalePath =
      nodeId === snapshot.targetNodeId &&
      node.data.mediaType === 'video' &&
      frozen.mediaType === 'video' &&
      isVideoUpscaleModel(snapshot.modelAlias)
        ? frozenVideoUploadPath(frozen.assetId, frozen.assetVersion)
        : undefined;
    const upscaleFile = upscalePath ? upscaleFiles?.get(upscalePath) : undefined;
    const hasHydratedDuration =
      Object.prototype.hasOwnProperty.call(hydratedBlock, 'sourceDurationSeconds') ||
      Object.prototype.hasOwnProperty.call(hydratedBlock, 'durationSeconds');
    const rawHydratedDuration = Object.prototype.hasOwnProperty.call(
      hydratedBlock,
      'sourceDurationSeconds',
    )
      ? hydratedBlock.sourceDurationSeconds
      : hydratedBlock.durationSeconds;
    const hydratedDuration =
      typeof rawHydratedDuration === 'number' &&
      Number.isFinite(rawHydratedDuration) &&
      rawHydratedDuration > 0
        ? rawHydratedDuration
        : undefined;
    const videoMediaReference = node.data.mediaType === 'video' && frozen.mediaType !== 'text';
    let source: ResolvedMention['source'];
    if (upscalePath && upscaleFile !== undefined) {
      if (
        !(upscaleFile instanceof Blob) ||
        (block.assetVersion !== undefined && block.assetVersion !== frozen.assetVersion) ||
        (hydratedBlock.contentUrl !== undefined && hydratedBlock.contentUrl !== upscalePath) ||
        (mimeType !== undefined && normalizedMimeType(mimeType) !== upscaleFile.type)
      ) {
        throw new Error(
          `resolved prompt mention ${frozen.mentionId} does not match its frozen video file`,
        );
      }
      source = { kind: 'upscale-file', mimeType: upscaleFile.type, path: upscalePath };
    } else if (mimeType && remoteUrl && videoMediaReference) {
      source = { kind: 'remote-url', mimeType, url: yuanliuReference ? dataUrl! : remoteUrl };
    } else if (mimeType && dataUrl?.startsWith('data:')) {
      source = { kind: 'data-url', mimeType, dataUrl };
    } else {
      throw new Error(
        `resolved prompt mention ${frozen.mentionId} has no provider-readable content`,
      );
    }
    return {
      ...frozen,
      nodeId,
      ...(hasHydratedDuration
        ? { durationSeconds: hydratedDuration }
        : frozen.durationSeconds !== undefined
          ? { durationSeconds: frozen.durationSeconds }
          : {}),
      source,
    };
  });
}

/** 不含资产地址或身份的输入描述，供视频请求记录复用实际角色映射。 */

/**
 * 根据单节点快照计算实际发送的媒体描述，沿用 Provider 的版本去重及模式预检。
 * @param snapshot 含直接连线和冻结提及的节点快照；无需水合资产内容。
 * @returns 按请求顺序排列的类型/角色，不包含 URL、资产 ID 或二进制内容。
 * @throws 提及身份缺失、模式不支持或输入组合不合法时拒绝生成请求；不读取资产或发送请求。
 */

/**
 * 将目标节点的结构化提示词转换为 New API Chat Completions 内容块。
 *
 * 文字块和提及块均保留原始顺序；提及必须来自 Worker 根据冻结资产版本
 * 水合的 `resolvedMentions`，缺失时 fail-closed，避免把显示标签误当成媒体内容。
 */
function promptDocumentContentParts(
  snapshot: RunSnapshot,
  document: PromptDocument,
  resolvedMentions: readonly ResolvedMention[] | undefined,
): ChatContentPart[] {
  const targetNodeId = snapshot.targetNodeId;
  const targetResolved = (resolvedMentions ?? []).filter(
    (mention) => mention.nodeId === targetNodeId,
  );
  const mentionsById = new Map<string, ResolvedMention>();
  for (const mention of targetResolved) {
    if (mentionsById.has(mention.mentionId)) {
      throw promptMentionMappingError(
        snapshot,
        mention,
        'RESOURCE_MENTION_RESOLUTION_INVALID',
        '同一提及被解析了多个内容',
      );
    }
    mentionsById.set(mention.mentionId, mention);
  }

  const referencedMentionIds = new Set<string>();
  const parts = document.blocks.map((block): ChatContentPart => {
    if (block.type === 'text') return { type: 'text', text: block.text };

    referencedMentionIds.add(block.mentionId);
    const mention = mentionsById.get(block.mentionId);
    if (!mention) {
      throw promptMentionMappingError(
        snapshot,
        block,
        'RESOURCE_MENTION_RESOLUTION_MISSING',
        'Worker 未提供冻结版本内容',
      );
    }
    if (
      mention.assetId !== block.assetId ||
      mention.mediaType !== block.mediaType ||
      (block.assetVersion !== undefined && mention.assetVersion !== block.assetVersion)
    ) {
      throw promptMentionMappingError(
        snapshot,
        mention,
        'RESOURCE_MENTION_RESOLUTION_INVALID',
        '冻结身份与提示词块不一致',
      );
    }
    return mentionContentPart(snapshot, mention);
  });

  const orphaned = targetResolved.find((mention) => !referencedMentionIds.has(mention.mentionId));
  if (orphaned) {
    throw promptMentionMappingError(
      snapshot,
      orphaned,
      'RESOURCE_MENTION_RESOLUTION_INVALID',
      '冻结提及不在目标节点提示词文档中',
    );
  }
  return parts;
}

/**
 * 把全能参考提示词提及收成视频输入。
 * 同一资产版本和角色重复出现时只发送一次，每次提及都算已吸收。
 * 不同版本保持独立，不能把旧版本参考误换成当前版本。
 * @param snapshot 运行快照。
 * @param resolvedMentions Worker 水合后的冻结提及。
 * @returns 去重后的参考输入，以及全部已吸收的 mentionId。
 */
function collectAbsorbedVideoMentionInputs(
  snapshot: RunSnapshot,
  resolvedMentions: readonly ResolvedMention[] | undefined,
): { inputs: RunInputSnapshot[]; absorbedMentionIds: Set<string> } {
  const empty = { inputs: [] as RunInputSnapshot[], absorbedMentionIds: new Set<string>() };
  const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
  if (!target || target.data.mediaType !== 'video') return empty;
  const documentMentions =
    target.data.promptDocument?.blocks.flatMap((block) =>
      block.type === 'mention' ? [block] : [],
    ) ?? [];
  const resolvedById = new Map(
    (resolvedMentions ?? [])
      .filter((mention) => mention.nodeId === snapshot.targetNodeId)
      .map((mention) => [mention.mentionId, mention]),
  );
  const existingReferences = new Set(
    snapshot.inputs
      .filter((input) => input.sourceAssetId)
      .map((input) => `${input.sourceAssetId}:${input.sourceAssetVersion ?? ''}:${input.role}`),
  );
  const inputs: RunInputSnapshot[] = [];
  const absorbedMentionIds = new Set<string>();
  const upscale = isVideoUpscaleModel(snapshot.modelAlias);
  for (const [blockOrder, block] of documentMentions.entries()) {
    const role = videoInputRoleForPromptMention(
      block.mediaType,
      target.data.videoMode,
      snapshot.modelAlias,
      block,
    );
    if (!role) continue;
    absorbedMentionIds.add(block.mentionId);
    const resolved = resolvedById.get(block.mentionId);
    if (!resolved) {
      throw promptMentionMappingError(
        snapshot,
        {
          mentionId: block.mentionId,
          assetId: block.assetId,
          mediaType: block.mediaType,
        },
        'RESOURCE_MENTION_RESOLUTION_MISSING',
        'Worker 未提供冻结版本内容',
      );
    }
    if (
      resolved.assetId !== block.assetId ||
      resolved.mediaType !== block.mediaType ||
      (block.assetVersion !== undefined && resolved.assetVersion !== block.assetVersion)
    ) {
      throw promptMentionMappingError(
        snapshot,
        resolved,
        'RESOURCE_MENTION_RESOLUTION_INVALID',
        '冻结身份与提示词块不一致',
      );
    }
    if (resolved.source.kind === 'upscale-file') {
      const frozen = snapshot.promptMentions?.find(
        (mention) =>
          (mention.nodeId ?? snapshot.targetNodeId) === target.id &&
          mention.mentionId === resolved.mentionId,
      );
      if (
        !upscale ||
        frozen?.mediaType !== 'video' ||
        frozen.assetId !== resolved.assetId ||
        frozen.assetVersion !== resolved.assetVersion ||
        resolved.source.path !== frozenVideoUploadPath(frozen.assetId, frozen.assetVersion)
      ) {
        throw promptMentionMappingError(
          snapshot,
          resolved,
          'RESOURCE_MENTION_RESOLUTION_INVALID',
          '没有匹配的冻结视频文件',
        );
      }
    }
    const referenceKey = `${resolved.assetId}:${resolved.assetVersion}:${role}`;
    // 视频超分在验证文件内容后才合并重复的连线和提及。
    if (!upscale && existingReferences.has(referenceKey)) continue;
    existingReferences.add(referenceKey);
    inputs.push({
      nodeId: `mention:${resolved.mentionId}`,
      role,
      sortOrder: 10_000 + (resolved.blockOrder ?? blockOrder),
      sourceAssetId: resolved.assetId,
      sourceAssetVersion: resolved.assetVersion,
      ...(resolved.durationSeconds !== undefined
        ? { sourceDurationSeconds: resolved.durationSeconds }
        : {}),
      snapshot: {
        id: `mention:${resolved.mentionId}`,
        type: resolved.mediaType,
        position: { x: 0, y: 0 },
        data: {
          label: resolved.label,
          mediaType: resolved.mediaType,
          mode: 'source',
          contentUrl:
            resolved.source.kind === 'upscale-file'
              ? resolved.source.path
              : resolved.source.kind === 'data-url'
                ? resolved.source.dataUrl
                : resolved.source.url,
          mimeType: resolved.source.mimeType,
          assetId: resolved.assetId,
        },
      },
    });
  }
  return { inputs, absorbedMentionIds };
}

function assertPromptMentionsUnsupported(
  mediaType: 'image' | 'audio' | 'video',
  snapshot: RunSnapshot,
  document: PromptDocument | undefined,
  resolvedMentions: readonly ResolvedMention[] | undefined,
  absorbedMentionIds: ReadonlySet<string> = new Set(),
): void {
  const nodeId = snapshot.targetNodeId;
  for (const mention of (snapshot.promptMentions ?? []).filter(
    (mention) => (mention.nodeId ?? nodeId) === nodeId,
  )) {
    if (
      !(resolvedMentions ?? []).some(
        (resolved) => resolved.nodeId === nodeId && resolved.mentionId === mention.mentionId,
      )
    )
      throw promptMentionMappingError(
        snapshot,
        mention,
        'RESOURCE_MENTION_RESOLUTION_MISSING',
        'Worker 未提供冻结版本内容',
      );
  }
}

function mentionContentPart(snapshot: RunSnapshot, mention: ResolvedMention): ChatContentPart {
  if (mention.source.kind !== 'data-url') {
    throw promptMentionMappingError(
      snapshot,
      mention,
      'RESOURCE_MENTION_PROVIDER_MAPPING_UNSUPPORTED',
      '该接口需要 Worker 提供媒体内容，不能使用视频专用临时地址',
    );
  }
  const dataUrl = parseProviderDataUrl(mention.source.dataUrl);
  const declaredMimeType = normalizedMimeType(mention.source.mimeType);
  const providerTextMime =
    dataUrl?.mimeType === 'text/plain' &&
    declaredMimeType !== undefined &&
    isTextMentionMimeType(declaredMimeType);
  const mimeType = providerTextMime ? declaredMimeType : (dataUrl?.mimeType ?? declaredMimeType);
  if (!dataUrl || !mimeType || !declaredMimeType) {
    throw promptMentionMappingError(
      snapshot,
      mention,
      'RESOURCE_MENTION_PROVIDER_MAPPING_INVALID',
      '缺少有效的 Provider 数据 URL 或 MIME 类型',
    );
  }
  if (
    !providerTextMime &&
    dataUrl.mimeType !== 'application/octet-stream' &&
    declaredMimeType !== 'application/octet-stream' &&
    dataUrl.mimeType !== declaredMimeType
  ) {
    throw promptMentionMappingError(
      snapshot,
      mention,
      'RESOURCE_MENTION_PROVIDER_MAPPING_INVALID',
      '数据 URL 的 MIME 类型与冻结资源不一致',
    );
  }
  const mediaTypeMatchesMime =
    mention.mediaType === 'text'
      ? isTextMentionMimeType(mimeType)
      : mimeType.startsWith(`${mention.mediaType}/`);
  if (!mediaTypeMatchesMime) {
    throw promptMentionMappingError(
      snapshot,
      mention,
      'RESOURCE_MENTION_PROVIDER_MAPPING_INVALID',
      `MIME 类型 ${mimeType} 与资源媒体类型不一致`,
    );
  }

  switch (mention.mediaType) {
    case 'text': {
      const text = decodeTextMention(dataUrl, mimeType);
      if (text === undefined) {
        throw promptMentionMappingError(
          snapshot,
          mention,
          'RESOURCE_MENTION_PROVIDER_MAPPING_INVALID',
          '文本资源不是可解码的 UTF-8 数据',
        );
      }
      return { type: 'text', text };
    }
    case 'image':
      return { type: 'image_url', image_url: { url: mention.source.dataUrl.trim() } };
    case 'audio': {
      if (!dataUrl.isBase64) {
        throw promptMentionMappingError(
          snapshot,
          mention,
          'RESOURCE_MENTION_PROVIDER_MAPPING_UNSUPPORTED',
          'New API input_audio 要求 base64 音频数据',
        );
      }
      const format = formatFromMimeType(mimeType);
      return {
        type: 'input_audio',
        input_audio: { data: dataUrl.payload, format: format ?? mimeType.split('/')[1]! },
      };
    }
    case 'video':
      return { type: 'video_url', video_url: mention.source.dataUrl.trim() };
    default:
      return assertNeverMediaType(mention.mediaType);
  }
}

function promptMentionMappingError(
  snapshot: RunSnapshot,
  mention: {
    mentionId: string;
    assetId: string;
    mediaType: MediaType;
  },
  code:
    | 'RESOURCE_MENTION_RESOLUTION_MISSING'
    | 'RESOURCE_MENTION_RESOLUTION_INVALID'
    | 'RESOURCE_MENTION_PROVIDER_MAPPING_UNSUPPORTED'
    | 'RESOURCE_MENTION_PROVIDER_MAPPING_INVALID',
  detail: string,
): NewApiProviderError {
  return new NewApiProviderError(
    `New API ${snapshot.modelAlias} 无法映射资源提及 ${mention.mentionId}（资产 ${mention.assetId}，媒体类型 ${mention.mediaType}）：${detail}`,
    { code, retryable: false },
  );
}

function parseProviderDataUrl(value: string): ParsedProviderDataUrl | undefined {
  const match = /^data:([^,]*),([\s\S]*)$/i.exec(value.trim());
  if (!match) return undefined;
  const metadata = (match[1] ?? '').split(';');
  const mimeType = normalizedMimeType(metadata.shift()) ?? 'application/octet-stream';
  const isBase64 = metadata.some((item) => item.trim().toLowerCase() === 'base64');
  return { mimeType, payload: match[2] ?? '', isBase64 };
}

function decodeTextMention(dataUrl: ParsedProviderDataUrl, mimeType: string): string | undefined {
  if (!isTextMentionMimeType(mimeType)) return undefined;
  try {
    if (!dataUrl.isBase64) return decodeURIComponent(dataUrl.payload);
    const binary = atob(dataUrl.payload);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function isTextMentionMimeType(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/xml'
  );
}

function assertNeverMediaType(value: never): never {
  throw new Error(`unsupported provider mention media type: ${String(value)}`);
}

function chatInputName(
  role: PortRole,
): 'canvas_prompt' | 'canvas_content' | 'canvas_transcript' | undefined {
  switch (role) {
    case 'prompt':
      return 'canvas_prompt';
    case 'content':
      return 'canvas_content';
    case 'transcript':
      return 'canvas_transcript';
    default:
      return undefined;
  }
}

function resolveSinglePromptInput(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt: string | undefined,
  mediaType: 'image' | 'audio',
  nodePromptDocument?: PromptDocument,
): string {
  const texts = orderedRunInputs(snapshot)
    .filter((input) => input.snapshot.data.mediaType === 'text')
    .map((input) => inputTextValue(input, mediaType));
  const source = resolvePromptSource(snapshot, label, nodePrompt, mediaType, nodePromptDocument);
  return [...(source.explicit || texts.length === 0 ? [source.value] : []), ...texts].join('\n');
}

const imageEditSourceRoles = new Set<PortRole>(['imageEdit', 'content', 'referenceImage']);

/**
 * 规范化 multipart 表单值。图片编辑接口只接受标量和已声明的字符串枚举，
 * 对象或数组无法表达为单个表单字段，必须在请求前明确失败而不是静默丢弃。
 * @param value 已通过参数校验的取值。
 * @returns 可直接写入 FormData 的字符串；显式空值返回 undefined。
 */
function imageEditFormValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string'
    ? value
    : typeof value === 'object'
      ? JSON.stringify(value)
      : String(value);
}

/**
 * 请求前校验图片编辑能力。
 *
 * 能力声明可省略；已冻结的格式和参数约束仍然生效。
 *
 * @param snapshot 当前运行快照；图片编辑能力随快照冻结。
 * @param input 作为原图的输入。
 * @returns 已冻结能力，未声明时返回 undefined；格式不符合声明时抛错。
 */

/**
 * 节点声明了图片编辑来源却没有可用的原图输入时拒绝请求。
 * 这条边界保证编辑语义不会被静默降级为文生图。
 * @param snapshot 当前运行快照。
 * @param mapping 已分组的图片输入。
 */
function assertImageEditSourceInput(snapshot: RunSnapshot, mapping: ImageGenerationMapping): void {
  const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
  const source = imageEditSourceSchema.safeParse(target?.data.imageEditSource);
  if (!source.success) return;
  const wired = snapshot.inputs.some(
    (input) => input.role === 'imageEdit' && input.snapshot.data.mediaType === 'image',
  );
  const hasImageInput = wired || mapping.images.length > 0;
  if (hasImageInput) return;
  throw new NewApiProviderError('图片编辑节点缺少来源原图输入，已阻止请求而不是退回文生图', {
    code: 'IMAGE_EDIT_SOURCE_INPUT_MISSING',
    retryable: false,
  });
}

/** Provider 内部原图输入；版本只来自冻结快照，不增加持久化字段。 */
type ImageSourceInput = RunInputSnapshot & {
  /** 已冻结的资产版本；旧连线快照可能没有版本，不据此推断为当前版本。 */
  assetVersion?: number;
};

function frozenImageVersionKey(input: ImageSourceInput): string | undefined {
  const assetId = input.sourceAssetId ?? input.snapshot.data.assetId;
  return assetId && input.assetVersion ? `${assetId}\0${input.assetVersion}` : undefined;
}

/** 图片接口发送的文字和已按资产版本去重的原图。 */
type ImageGenerationMapping = {
  /** 发送给图片接口的主提示词。 */
  prompt: string;
  /** 去重后按显式资源顺序上传，未列项沿连线、提及顺序追加；素材数量是否可用由上游决定。 */
  images: ImageSourceInput[];
};

/**
 * 把图片节点的连线和资源提及分成提示词、原图。
 * 图片连线和图片提及共同作为 edits 原图，按冻结资产版本去重后应用 resourceRefs 顺序。
 * @param snapshot 当前运行快照。
 * @param label 目标节点显示名。
 * @param nodePrompt 节点提示词。
 * @param nodePromptDocument 结构化提示词文档。
 * @param resolvedMentions Worker 水合的冻结资源内容。
 * @param layout 独立蒙版字段不占参考图编号；其余协议沿用实际图片数组。
 * @returns 已按官方图像契约分组的输入。
 */
function mapImageGenerationInputs(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt: string | undefined,
  nodePromptDocument?: PromptDocument,
  resolvedMentions?: readonly ResolvedMention[],
  layout: 'image-array' | 'separate-mask' = 'image-array',
): ImageGenerationMapping {
  const promptInputs: RunInputSnapshot[] = [];
  const images: ImageSourceInput[] = [];
  const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
  const editSource = imageEditSourceSchema.safeParse(target?.data.imageEditSource);

  for (const input of orderedRunInputs(snapshot)) {
    const sourceType = input.snapshot.data.mediaType;
    if (input.role === 'prompt' || (input.role === 'content' && sourceType === 'text')) {
      promptInputs.push(input);
      continue;
    }
    if (sourceType === 'image') {
      const assetId = input.sourceAssetId ?? input.snapshot.data.assetId;
      const editVersion =
        assetId &&
        editSource.success &&
        editSource.data.assetId === assetId &&
        editSource.data.sourceNodeId === input.nodeId
          ? editSource.data.version
          : undefined;
      if (
        input.sourceAssetVersion !== undefined &&
        editVersion !== undefined &&
        input.sourceAssetVersion !== editVersion
      ) {
        throw new NewApiProviderError('图片编辑来源版本与连线冻结版本不一致', {
          code: 'INPUT_ROLE_VALUE_MISSING',
          retryable: false,
        });
      }
      // 只使用实际读取的冻结版本；资源池展示版本不能用于推断连线内容。
      images.push({ ...input, assetVersion: input.sourceAssetVersion ?? editVersion });
      continue;
    }
  }

  const mentionInputs = imageMentionInputs(snapshot, nodePromptDocument, resolvedMentions);
  images.push(...mentionInputs.values());
  const uniqueImages: ImageSourceInput[] = [];
  const imagesByVersion = new Map<string, ImageSourceInput>();
  for (const input of images) {
    const key = frozenImageVersionKey(input);
    const previous = key ? imagesByVersion.get(key) : undefined;
    if (previous) {
      if (
        previous.snapshot.data.contentUrl !== input.snapshot.data.contentUrl ||
        previous.snapshot.data.mimeType !== input.snapshot.data.mimeType
      ) {
        throw new NewApiProviderError('图片编辑的同一冻结资产版本包含不一致的原图内容', {
          code: 'INPUT_ROLE_VALUE_MISSING',
          retryable: false,
        });
      }
      continue;
    }
    if (key) imagesByVersion.set(key, input);
    uniqueImages.push(input);
  }

  const orderedImages = orderResourceReferenceInputs(
    snapshot,
    uniqueImages,
    (input) => input.assetVersion,
  );
  const references =
    layout === 'separate-mask'
      ? orderedImages.filter((input) => input.role !== 'mask')
      : orderedImages;
  const promptSource =
    nodePromptDocument !== undefined
      ? {
          value: renderImagePrompt(snapshot, nodePromptDocument, mentionInputs, references),
          explicit: true,
        }
      : resolvePromptSource(snapshot, label, nodePrompt, 'image');
  const connectedPrompt = promptInputs.map((input) => inputTextValue(input, 'image')).join('\n');
  const prompt =
    promptSource.explicit && connectedPrompt
      ? `${promptSource.value}\n${connectedPrompt}`
      : connectedPrompt || promptSource.value;
  return {
    prompt: isMidjourneyModel(snapshot.modelAlias)
      ? applyMidjourneyPrompt(
          prompt,
          snapshot.parameters.midjourney,
          snapshot.parameters.aspectRatio ??
            snapshot.parameters.aspect_ratio ??
            snapshot.parameters.ratio,
        )
      : prompt,
    images: orderedImages,
  };
}

/** 只为正文内联块编号；用已验证的冻结版本匹配实际发送位置。 */
function renderImagePrompt(
  snapshot: RunSnapshot,
  document: PromptDocument,
  mentionInputs: ReadonlyMap<number, ImageSourceInput>,
  references: readonly ImageSourceInput[],
): string {
  const indices = new Map<string, number>();
  references.forEach((input, index) => {
    const key = frozenImageVersionKey(input);
    if (key) indices.set(key, index + 1);
  });
  // 校验原文档，不把生成的编号计入用户正文长度上限。
  const { blocks } = promptDocumentSchema.parse(document);
  return blocks
    .map((block, blockOrder) => {
      if (block.type === 'text') return block.text;
      if (block.executionOnly) return '';
      if (!block.inline) return mentionDisplayName(block);
      const input = mentionInputs.get(blockOrder);
      const key = input && frozenImageVersionKey(input);
      const index = key ? indices.get(key) : undefined;
      if (index === undefined) {
        throw promptMentionMappingError(
          snapshot,
          block,
          'RESOURCE_MENTION_RESOLUTION_INVALID',
          '内联提及没有对应的实际发送图片',
        );
      }
      const token = imagePromptReferenceLabel(snapshot.modelAlias, index);
      const nextBlock = blocks
        .slice(blockOrder + 1)
        .find((next) => (next.type === 'text' ? next.text.length > 0 : !next.executionOnly));
      // 避免“图1”紧邻“2人”时变成“图12人”，不改写用户文本块。
      return nextBlock?.type === 'text' && /^\p{Decimal_Number}/u.test(nextBlock.text)
        ? `${token} `
        : token;
    })
    .join('');
}

/**
 * 将目标节点的图片提及转换为 edits 原图，保持冻结身份与文档一一对应。
 * @param snapshot 含冻结提及身份的运行快照。
 * @param document 目标节点的结构化提示词；文字顺序仍由原文档渲染。
 * @param resolvedMentions Worker 按冻结版本读取的进程内内容。
 * @returns 以正文块位置为键的图片输入，按提及顺序与连线统一去重。
 * @throws 非图片提及、缺失水合、重复身份、孤儿内容或冻结身份不一致时阻止请求。
 */
function imageMentionInputs(
  snapshot: RunSnapshot,
  document: PromptDocument | undefined,
  resolvedMentions: readonly ResolvedMention[] | undefined,
): Map<number, ImageSourceInput> {
  const targetNodeId = snapshot.targetNodeId;
  const frozenById = new Map<string, FrozenPromptMention>();
  const resolvedById = new Map<string, ResolvedMention>();
  for (const frozen of snapshot.promptMentions ?? []) {
    if ((frozen.nodeId ?? targetNodeId) !== targetNodeId) continue;
    if (frozenById.has(frozen.mentionId)) {
      throw promptMentionMappingError(
        snapshot,
        frozen,
        'RESOURCE_MENTION_RESOLUTION_INVALID',
        '同一提及包含多个冻结身份',
      );
    }
    frozenById.set(frozen.mentionId, frozen);
  }
  for (const resolved of resolvedMentions ?? []) {
    if (resolved.nodeId !== targetNodeId) continue;
    if (resolvedById.has(resolved.mentionId)) {
      throw promptMentionMappingError(
        snapshot,
        resolved,
        'RESOURCE_MENTION_RESOLUTION_INVALID',
        '同一提及被解析了多个内容',
      );
    }
    resolvedById.set(resolved.mentionId, resolved);
  }
  const seen = new Set<string>();
  const inputs = new Map<number, ImageSourceInput>();
  for (const [blockOrder, block] of (document?.blocks ?? []).entries()) {
    if (block.type === 'text') continue;
    if (seen.has(block.mentionId)) {
      throw promptMentionMappingError(
        snapshot,
        block,
        'RESOURCE_MENTION_RESOLUTION_INVALID',
        '提示词包含重复的提及身份',
      );
    }
    seen.add(block.mentionId);
    const frozen = frozenById.get(block.mentionId);
    const resolved = resolvedById.get(block.mentionId);
    if (!frozen || !resolved) {
      throw promptMentionMappingError(
        snapshot,
        block,
        'RESOURCE_MENTION_RESOLUTION_MISSING',
        'Worker 未提供冻结版本内容',
      );
    }
    if (
      frozen.assetId !== block.assetId ||
      frozen.mediaType !== block.mediaType ||
      (block.assetVersion !== undefined && frozen.assetVersion !== block.assetVersion) ||
      resolved.assetId !== frozen.assetId ||
      resolved.assetVersion !== frozen.assetVersion ||
      resolved.mediaType !== frozen.mediaType ||
      (frozen.blockOrder !== undefined && frozen.blockOrder !== blockOrder) ||
      (resolved.blockOrder !== undefined && resolved.blockOrder !== blockOrder)
    ) {
      throw promptMentionMappingError(
        snapshot,
        resolved,
        'RESOURCE_MENTION_RESOLUTION_INVALID',
        '冻结身份与提示词块或水合内容不一致',
      );
    }
    if (resolved.mediaType !== 'image') {
      throw promptMentionMappingError(
        snapshot,
        resolved,
        'RESOURCE_MENTION_PROVIDER_MAPPING_UNSUPPORTED',
        `当前项目尚未接通 New API image 的 ${block.mediaType} 资源提及输入映射`,
      );
    }
    // 复用媒体 URL/MIME 校验，标签仅供提示词引用，不替代二进制图片。
    mentionContentPart(snapshot, resolved);
    const nodeId = `mention:${resolved.mentionId}`;
    inputs.set(blockOrder, {
      nodeId,
      role: 'imageEdit',
      sortOrder: blockOrder,
      sourceAssetId: frozen.assetId,
      assetVersion: frozen.assetVersion,
      snapshot: {
        id: nodeId,
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: frozen.label,
          mediaType: 'image',
          mode: 'source',
          assetId: frozen.assetId,
          contentUrl: resolved.source.kind === 'data-url' ? resolved.source.dataUrl : undefined,
          mimeType: resolved.source.mimeType,
        },
      },
    });
  }
  const orphaned = [...frozenById.values(), ...resolvedById.values()].find(
    (mention) => !seen.has(mention.mentionId),
  );
  if (orphaned) {
    throw promptMentionMappingError(
      snapshot,
      orphaned,
      'RESOURCE_MENTION_RESOLUTION_INVALID',
      '冻结提及不在目标节点提示词文档中',
    );
  }
  return inputs;
}

/**
 * 把 Worker 水合后的图片 data URL 编成 edits 接口需要的文件字段。
 * @param input 原图或遮罩输入。
 * @param allowedMimeTypes 目录声明的原图格式；缺省时不额外收窄。
 * @returns 带文件名的 File，便于 multipart 带上扩展名。
 */
function imageFormFile(
  input: RunInputSnapshot,
  allowedMimeTypes?: readonly string[],
): { file: File; filename: string } {
  const contentUrl = input.snapshot.data.contentUrl;
  if (!nonEmptyString(contentUrl)) {
    throw inputRoleValueError('image', input.role, '可发送的图片内容');
  }
  const parsed = parseDataUrl(contentUrl.trim());
  if (!parsed) {
    throw inputRoleValueError('image', input.role, '可发送的图片内容');
  }
  const mimeType = validatedMediaMimeType(parsed.mimeType, 'image') ?? 'image/png';
  if (
    allowedMimeTypes &&
    allowedMimeTypes.length > 0 &&
    !allowedMimeTypes.some((allowed) => allowed.toLowerCase() === mimeType.toLowerCase())
  ) {
    throw inputRoleValueError(
      'image',
      input.role,
      `模型仅声明支持 ${allowedMimeTypes.join('、')} 格式的原图`,
    );
  }
  const binary = atob(validatedMediaBase64(parsed.base64));
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const filename = `${input.nodeId}.${formatFromMimeType(mimeType) ?? 'png'}`;
  return {
    file: new File([bytes], filename, { type: mimeType }),
    filename,
  };
}

/** Chat Completions image parts require a hydrated, validated inline source. */
function imageChatContentUrl(input: RunInputSnapshot): string {
  const contentUrl = input.snapshot.data.contentUrl;
  const parsed = nonEmptyString(contentUrl) ? parseDataUrl(contentUrl) : undefined;
  if (!parsed) throw inputRoleValueError('image', input.role, '可发送的图片内容');
  const mimeType = validatedMediaMimeType(parsed.mimeType, 'image') ?? 'image/png';
  return `data:${mimeType};base64,${validatedMediaBase64(parsed.base64)}`;
}

/**
 * 上游只接受服务端可达的公网地址时，把水合的参考图整理成 edits 的 JSON 字段。
 *
 * Worker 与 API 在该模型上会签发短期地址，所以这里收到 data URL 只可能是
 * 签发缺失；此时必须失败，绝不能把 base64 或文件字节发给上游。
 *
 * @param images 已映射的参考图输入。
 * @returns 单图用官方 `image` 字段，多图用 `images` 数组，值为公网 URL。
 * @throws 参考图不是绝对 HTTP(S) 地址。
 */
function imageEditReferenceUrls(images: readonly RunInputSnapshot[]): {
  field: string;
  url: string | string[];
} {
  const urls = images.map((input) => {
    const contentUrl = input.snapshot.data.contentUrl;
    const url = nonEmptyString(contentUrl) ? contentUrl.trim() : '';
    if (!/^https?:\/\//i.test(url)) {
      throw inputRoleValueError(
        'image',
        input.role,
        '模型只接受服务端可访问的公网参考图，本机文件与内联图片无法转发',
      );
    }
    return url;
  });
  // JSON edits 只认 `image` 与 `images`；multipart 的 `image[]` 键会被丢弃。
  return images.length === 1 ? { field: 'image', url: urls[0]! } : { field: 'images', url: urls };
}

function resolveMappedPromptInput(
  prompt: PromptSource,
  input: RunInputSnapshot | undefined,
  mediaType: 'image' | 'audio' | 'video',
): string {
  if (!input) return prompt.value;
  // 文本节点接入默认 content 端口时，连接内容就是用户明确选择的提示词；
  // 它应覆盖目标节点上遗留的提示词，避免再次触发角色冲突。
  const connected = inputTextValue(input, mediaType);
  if (input.role === 'content') return connected;
  return prompt.explicit ? `${prompt.value}\n${connected}` : connected;
}

function resolveRequiredVideoPrompt(
  snapshot: RunSnapshot,
  label: string,
  nodePrompt: string | undefined,
  input: RunInputSnapshot | undefined,
  nodePromptDocument?: PromptDocument,
): string {
  const prompt = resolvePromptSource(snapshot, label, nodePrompt, 'video', nodePromptDocument);
  if (!prompt.explicit && !input) return prompt.value;
  return resolveMappedPromptInput(prompt, input, 'video');
}

/**
 * 把画布输入和全能参考吸收的提示词提及收成视频规范输入。
 * 文生视频节点上的图片提及会按全能参考预检，避免参考图被文生视频规则误拦。
 * @param snapshot 运行快照。
 * @param extraInputs 提示词提及吸收出的额外输入。
 * @returns 同一固定资产版本、媒体类型和角色只保留首次输入；未知版本保持独立，参考图应用显式顺序。
 */
function mapVideoInputs(
  snapshot: RunSnapshot,
  extraInputs: readonly RunInputSnapshot[] = [],
): VideoInputMapping {
  const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
  const seenMedia = new Set<string>();
  const allInputs = [...snapshot.inputs, ...extraInputs].filter((input) => {
    const mediaType = input.snapshot.data.mediaType;
    const assetId = input.sourceAssetId ?? input.snapshot.data.assetId;
    // 素材身份与正文是否内联提及无关；没有固定版本时不能推断两条输入相同。
    if (mediaType === 'text' || !assetId || input.sourceAssetVersion === undefined) return true;
    const identity = videoPromptReferenceIdentity({
      assetId,
      assetVersion: input.sourceAssetVersion,
      mediaType,
      role: input.role,
    });
    if (seenMedia.has(identity)) {
      // 重复绑定也不能掩盖明显不可发送的内容，校验失败须在创建付费任务前暴露。
      officialVideoReferenceUrl(
        input,
        videoFamilyForModel(snapshot.modelAlias),
        snapshot.modelAlias,
      );
      return false;
    }
    seenMedia.add(identity);
    return true;
  });
  let parameters = snapshot.parameters;
  if (yuanliuVideoContractForModel(snapshot.modelAlias)) {
    let source = resolvePromptSource(
      snapshot,
      target?.data.label ?? '',
      target?.data.prompt,
      'video',
      target?.data.promptDocument,
    );
    if (!source.value.trim()) source = { value: '', explicit: false };
    const textInput = allInputs.find(
      (input) =>
        input.snapshot.data.mediaType === 'text' &&
        (input.role === 'prompt' || input.role === 'content'),
    );
    const prompt =
      source.explicit || textInput ? resolveMappedPromptInput(source, textInput, 'video') : '';
    parameters = { ...parameters, prompt };
  }
  const absorbedOmni = extraInputs.some((input) =>
    ['referenceImage', 'character', 'style', 'content', 'audioTrack'].includes(input.role),
  );
  const precheck = precheckVideoGenerationInputs(allInputs, {
    modelAlias: snapshot.modelAlias,
    parameters,
    videoMode: videoModeForPromptMentions(target?.data.videoMode, absorbedOmni),
  });
  const issue = precheck.issues[0];
  if (issue) {
    throw new NewApiProviderError(issue.message, {
      code: issue.code,
      retryable: false,
    });
  }
  if (precheck.inputSet.firstFrame) {
    inputImageUrl(precheck.inputSet.firstFrame, 'video');
  }
  if (precheck.inputSet.lastFrame) {
    inputImageUrl(precheck.inputSet.lastFrame, 'video');
  }
  const referenceImages = [
    ...precheck.inputSet.character,
    ...precheck.inputSet.style,
    ...precheck.inputSet.referenceImage,
  ].sort(
    (left, right) => left.sortOrder - right.sortOrder || left.nodeId.localeCompare(right.nodeId),
  );
  for (const input of referenceImages) {
    inputImageUrl(input, 'video');
  }
  return {
    allInputs,
    prompt: precheck.inputSet.prompt,
    negativePrompt: precheck.inputSet.negativePrompt,
    firstFrame: precheck.inputSet.firstFrame,
    lastFrame: precheck.inputSet.lastFrame,
    referenceImages: orderResourceReferenceInputs(snapshot, referenceImages),
    referenceVideos: precheck.inputSet.content,
    referenceAudios: precheck.inputSet.audioTrack,
  };
}

/**
 * 按 xAI grok-imagine-video-1.5 官方 REST 写入 last_frame 与 reference_images。
 * @param payload 即将发送的创建体。
 * @param inputs 已预检的规范输入。
 * @param imageShape 与该合同首帧字段相同：legacy 用 {url}，OpenAI/统一路径用 URL 字符串；参考图始终用官方 {url}[]。
 */
function applyGrokImagineVideo15References(
  payload: Record<string, unknown>,
  inputs: VideoInputMapping,
  imageShape: 'string' | 'object',
): void {
  if (inputs.lastFrame) {
    const url = inputImageUrl(inputs.lastFrame, 'video');
    payload.last_frame = imageShape === 'string' ? url : { url };
  }
  if (inputs.referenceImages.length > 0) {
    payload.reference_images = inputs.referenceImages.map((input) => ({
      url: inputImageUrl(input, 'video'),
    }));
  }
}

function inputTextValue(
  input: RunInputSnapshot,
  targetMediaType: 'text' | 'image' | 'audio' | 'video',
): string {
  if (input.snapshot.data.mediaType !== 'text') {
    throw unsupportedInputRoleError(
      targetMediaType,
      input.role,
      `上游媒体类型 ${input.snapshot.data.mediaType} 无法映射为文字`,
    );
  }
  const prompt = normalizeErrorField(input.snapshot.data.prompt);
  if (prompt) return prompt;
  const inlineText = inlineTextContent(input.snapshot.data.contentUrl);
  if (inlineText) return inlineText;
  throw inputRoleValueError(targetMediaType, input.role, '可发送的文字内容');
}

/**
 * 将文字节点的连线内容映射为聊天消息，图片只能来自执行器已水合的数据。
 * @param input 保留画布角色和顺序的运行输入；图片仅允许连接 content 端口。
 * @returns 纯文本字符串或携带真实图片数据的 image_url 内容块。
 * @throws 未接通的媒体/角色或无效图片在发出请求前失败，不获取外部 URL。
 */
function chatInputContent(input: RunInputSnapshot): string | ChatContentPart[] {
  const data = input.snapshot.data;
  if (data.mediaType === 'text') return inputTextValue(input, 'text');
  const url = data.contentUrl;
  const parsed = typeof url === 'string' ? parseDataUrl(url) : undefined;
  const mimeType = normalizedMimeType(data.mimeType);
  if (
    !url ||
    !parsed ||
    !mimeType?.startsWith(data.mediaType + '/') ||
    parsed.mimeType !== mimeType ||
    !isValidBase64(parsed.base64)
  )
    throw new NewApiProviderError('连线媒体缺少有效的已水合内容或 MIME 类型不匹配', {
      code: 'INPUT_MEDIA_INVALID',
      retryable: false,
    });
  if (data.mediaType === 'image') return [{ type: 'image_url', image_url: { url } }];
  if (data.mediaType === 'video') return [{ type: 'video_url', video_url: url }];
  return [
    {
      type: 'input_audio',
      input_audio: {
        data: parsed.base64,
        format: formatFromMimeType(mimeType) ?? mimeType.split('/')[1]!,
      },
    },
  ];
}

function inputImageUrl(input: RunInputSnapshot, targetMediaType: 'video'): string {
  const url = providerVideoReferenceUrl(input.snapshot.data.contentUrl);
  if (!url) throw inputRoleValueError(targetMediaType, input.role, '可发送的图片 URL');
  return url;
}

function inlineTextContent(value: unknown): string | undefined {
  if (!nonEmptyString(value)) return undefined;
  const match = /^data:text\/plain(?:;charset=[^;,]+)?(?:;(base64))?,([\s\S]*)$/i.exec(
    value.trim(),
  );
  if (!match) return undefined;
  try {
    const decoded = match[1]
      ? new TextDecoder().decode(
          Uint8Array.from(atob(match[2] ?? ''), (character) => character.charCodeAt(0)),
        )
      : decodeURIComponent(match[2] ?? '');
    return normalizeErrorField(decoded);
  } catch {
    return undefined;
  }
}

function unsupportedInputRoleError(
  mediaType: MediaType,
  role: PortRole,
  detail?: string,
): NewApiProviderError {
  const roleHint =
    mediaType === 'video' && detail && (role === 'content' || role === 'firstFrame')
      ? ' 图生视频请把图片连到「首帧」口；提示词请连到「提示词」口或在节点中填写。'
      : mediaType === 'image' && detail && role === 'content'
        ? ' 图生图请把图片连到「内容」或「通用参考」口；提示词请连到「提示词」口或在节点中填写。'
        : '';
  return new NewApiProviderError(
    `New API ${mediaType} 不支持该输入角色：${role}${detail ? `（${detail}）` : ''}${roleHint}`,
    { code: 'UNSUPPORTED_INPUT_ROLE', retryable: false },
  );
}

function inputRoleCardinalityError(mediaType: MediaType, role: PortRole): NewApiProviderError {
  return new NewApiProviderError(`New API ${mediaType} 不支持该输入角色的多个值：${role}`, {
    code: 'INPUT_ROLE_CARDINALITY_UNSUPPORTED',
    retryable: false,
  });
}

function inputRoleConflictError(mediaType: MediaType, role: PortRole): NewApiProviderError {
  return new NewApiProviderError(
    `New API ${mediaType} 不支持该输入角色与节点提示词同时传入：${role}`,
    { code: 'INPUT_ROLE_CONFLICT', retryable: false },
  );
}

function inputRoleValueError(
  mediaType: MediaType,
  role: PortRole,
  expectedValue: string,
): NewApiProviderError {
  return new NewApiProviderError(`New API ${mediaType} 输入角色 ${role} 缺少${expectedValue}`, {
    code: 'INPUT_ROLE_VALUE_MISSING',
    retryable: false,
  });
}

/** 将已冻结连线和提及保序映射到开放媒体内容，缺失内容仍明确失败。 */
function endpointReferenceContent(
  snapshot: RunSnapshot,
  mentions?: readonly ResolvedMention[],
): Record<string, unknown>[] {
  const entries: Array<{ mediaType: MediaType; role: string; url: string | undefined }> =
    orderedRunInputs(snapshot)
      .filter((input) => input.snapshot.data.mediaType !== 'text')
      .map((input) => ({
        mediaType: input.snapshot.data.mediaType,
        role: input.role,
        url: input.snapshot.data.contentUrl,
      }));
  for (const mention of mentions ?? []) {
    if (mention.nodeId !== snapshot.targetNodeId) continue;
    const url =
      mention.source.kind === 'data-url'
        ? mention.source.dataUrl
        : mention.source.kind === 'remote-url'
          ? mention.source.url
          : undefined;
    if (mention.mediaType === 'text')
      entries.push({
        mediaType: 'text',
        role: mention.semanticRole ?? 'content',
        url: JSON.stringify(mentionContentPart(snapshot, mention)),
      });
    else
      entries.push({ mediaType: mention.mediaType, role: mention.semanticRole ?? 'content', url });
  }
  return entries.map(({ mediaType, role, url }) => {
    if (typeof url !== 'string' || !url)
      throw new NewApiProviderError('引用缺少已冻结素材内容', {
        code: 'INPUT_MEDIA_INVALID',
        retryable: false,
      });
    if (mediaType === 'text') return { ...JSON.parse(url), role };
    return { type: mediaType + '_url', role, [mediaType + '_url']: { url } };
  });
}

/** Moon 官方家族来自精确合同，通用 Seedance 家族还需匹配标准型号命名。 */
function usesLowercaseSeedanceKResolution(
  modelAlias: string,
  family: ReturnType<typeof videoFamilyForModel>,
): boolean {
  if (family === 'moon-seedance-2' || family === 'moon-seedance-2.5-official') return true;
  if (family !== 'seedance-2' && family !== 'seedance-2.5') return false;
  // 家族解析也接受第三方别名供素材编号使用，协议转换仅覆盖官方命名。
  return /^(?:doubao-seedance-2-[05](?:-(?:fast|mini))?-\d{6}|seedance-2-0(?:-(?:fast|mini))?-official)$/i.test(
    modelAlias.trim(),
  );
}

/** 合并开放参数与既有视频协议映射，用户扩展字段、假值及额外媒体不被丢弃。 */
function openVideoRequestBody(
  snapshot: RunSnapshot,
  mapped: Record<string, unknown>,
  inputs: VideoInputMapping,
): Record<string, unknown> {
  const parameters = { ...snapshot.parameters };
  delete parameters.inferenceStrength;
  delete parameters.prompt;
  for (const [alias, key] of [
    ['durationSeconds', 'duration'],
    ['video_resolution', 'resolution'],
    ['videoResolution', 'resolution'],
    ['video_size', 'size'],
    ['videoSize', 'size'],
    ['video_quality', 'quality'],
    ['videoQuality', 'quality'],
    ['aspectRatio', 'aspect_ratio'],
  ] as const) {
    if (parameters[alias] !== undefined) parameters[key] = videoParameterValue(parameters[alias]);
    delete parameters[alias];
  }
  const body: Record<string, unknown> = { ...mapped, model: snapshot.modelAlias };
  for (const [key, value] of Object.entries(parameters)) {
    if (key === 'metadata') continue;
    const mappedMetadata = isRecord(mapped.metadata) ? mapped.metadata : {};
    if (
      key === 'resolution' &&
      (mapped.resolution !== undefined || mappedMetadata.resolution !== undefined)
    )
      continue;
    if (
      (key === 'aspect_ratio' || key === 'ratio') &&
      (mapped.ratio !== undefined ||
        mapped.aspect_ratio !== undefined ||
        mappedMetadata.ratio !== undefined)
    )
      continue;
    if ((key === 'duration' || key === 'seconds') && mapped.duration !== undefined) continue;
    if (Array.isArray(value) && Array.isArray(mapped[key]))
      body[key] = [...(mapped[key] as unknown[]), ...value];
    else body[key] = value;
  }
  const mappedMetadata = isRecord(mapped.metadata) ? mapped.metadata : {};
  const parameterMetadata = isRecord(parameters.metadata) ? parameters.metadata : {};
  const metadata = { ...mappedMetadata, ...parameterMetadata };
  const family = videoFamilyForModel(snapshot.modelAlias);
  const strictMetadataRoles = family === 'moon-minimax-h3' || family === 'minimax-h3';
  const mappedContent = Array.isArray(mappedMetadata.content)
    ? normalizeVideoMetadataContent(mappedMetadata.content, strictMetadataRoles)
    : [];
  const parameterContent = Array.isArray(parameterMetadata.content)
    ? normalizeVideoMetadataContent(parameterMetadata.content, strictMetadataRoles)
    : [];
  if (mappedContent.length || parameterContent.length)
    metadata.content = [...mappedContent, ...parameterContent];
  const mode = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId)?.data.videoMode;
  if (
    !isRecord(mapped.metadata) &&
    !Array.isArray(mapped.content) &&
    (mode === 'video_edit' || mode === 'video_extend')
  )
    metadata.omni_reference_task_type = mode === 'video_edit' ? 'edit' : 'extend';
  const mappedInputs = new Set([
    inputs.prompt,
    inputs.negativePrompt,
    ...orderedVideoMedia(snapshot, inputs),
  ]);
  const additional = (inputs.allInputs ?? []).filter((input) => !mappedInputs.has(input));
  const extra = additional.map((input) =>
    input.snapshot.data.mediaType === 'text'
      ? { type: 'text', role: input.role, text: inputTextValue(input, 'video') }
      : {
          type: input.snapshot.data.mediaType + '_url',
          role: providerVideoMediaRole(input.snapshot.data.mediaType, input.role),
          [input.snapshot.data.mediaType + '_url']: {
            url: officialVideoReferenceUrl(input, 'open', snapshot.modelAlias),
          },
        },
  );
  const generic = !isRecord(mapped.metadata) && !Array.isArray(mapped.content);
  if (generic) {
    for (const input of [...inputs.referenceVideos, ...inputs.referenceAudios])
      extra.push({
        type: input.snapshot.data.mediaType + '_url',
        role: providerVideoMediaRole(input.snapshot.data.mediaType, input.role),
        [input.snapshot.data.mediaType + '_url']: {
          url: officialVideoReferenceUrl(input, 'open', snapshot.modelAlias),
        },
      });
    if (inputs.negativePrompt)
      body.negative_prompt = inputTextValue(inputs.negativePrompt, 'video');
  }
  if (extra.length)
    metadata.content = [...(Array.isArray(metadata.content) ? metadata.content : []), ...extra];
  // 对最终出站对象的两个协议位置应用相同的大小写约定。
  if (usesLowercaseSeedanceKResolution(snapshot.modelAlias, family)) {
    for (const fields of [body, metadata]) {
      if (fields.resolution === '2K' || fields.resolution === '4K')
        fields.resolution = fields.resolution.toLowerCase();
    }
  }
  if (Object.keys(metadata).length) body.metadata = metadata;
  return body;
}

/** 规范化开放 metadata.content 中的画布角色；未知模型保留显式供应商扩展角色。 */
function normalizeVideoMetadataContent(
  content: readonly unknown[],
  strictProviderRoles: boolean,
): unknown[] {
  return content.map((item) => {
    if (!isRecord(item)) return item;
    const mediaType =
      item.type === 'image_url'
        ? 'image'
        : item.type === 'video_url'
          ? 'video'
          : item.type === 'audio_url'
            ? 'audio'
            : undefined;
    if (!mediaType) return item;
    const role = normalizeErrorField(item.role);
    if (!strictProviderRoles && role && !portRoles.includes(role as PortRole)) return item;
    return {
      ...item,
      role: providerVideoMediaRole(mediaType, role ?? ''),
    };
  });
}
