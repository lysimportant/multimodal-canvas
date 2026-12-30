import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { Model } from '@earendil-works/pi-ai';
import { stream as streamOpenAICompletions } from '@earendil-works/pi-ai/api/openai-completions';
import {
  CANVAS_ASSISTANT_CONTRACT_VERSION,
  canvasAssistantModelSelectionSchema,
  canvasAssistantReceiptResponseSchema,
  canvasAssistantReceiptStatusSchema,
  canvasAssistantRequestIdSchema,
  type CanvasAssistantErrorCode,
  type CanvasAssistantModelSelection,
  type CanvasAssistantReceiptResponse,
  type CanvasAssistantReasoningEffort,
  type NewApiExecutionAuthority,
} from '@multimodal-canvas/domain';
import { newApiExecutionHeaders } from '@multimodal-canvas/providers';
import type { AiSettingsStoreLike } from './settings';

const GLOBALSTORE_GROUP_NAME = 'GlobalStore Model Center';
const DEFAULT_CHAT_TIMEOUT_MS = 120_000;
const DEFAULT_RECEIPT_TIMEOUT_MS = 10_000;

/** 脱敏后的助手上游错误；绝不携带 API Key 或原始上游响应正文。 */
export class AssistantUpstreamError extends Error {
  constructor(
    public readonly code: CanvasAssistantErrorCode,
    message: string,
    public readonly status = 502,
  ) {
    super(message);
    this.name = 'AssistantUpstreamError';
  }
}

/** 服务端已核验归属与目录可用性的对话模型执行目标。 */
export type ResolvedAssistantModelTarget = {
  group: string;
  modelAlias: string;
  credentialId: string;
  credentialVersion?: number;
  executionAuthority?: NewApiExecutionAuthority;
  reasoningEffort?: CanvasAssistantReasoningEffort;
  inputModalities: Array<'text' | 'image'>;
  originBaseUrl: string;
  chatBaseUrl: string;
  apiKey: string;
};

/** 规范化 New API 基础地址：originBaseUrl 不含尾随 `/v1`，chatBaseUrl 确保以版本路径结尾。 */
export function normalizeNewApiAssistantBaseUrls(rawBaseUrl: string): {
  originBaseUrl: string;
  chatBaseUrl: string;
} {
  let url: URL;
  try {
    url = new URL(rawBaseUrl.trim());
  } catch {
    throw new AssistantUpstreamError('upstream_unavailable', '模型服务地址配置无效', 503);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new AssistantUpstreamError('upstream_unavailable', '模型服务地址配置无效', 503);
  }
  url.search = '';
  const trimmed = url.toString().replace(/\/+$/, '');
  if (/\/v\d+$/i.test(url.pathname.replace(/\/+$/, ''))) {
    const originBaseUrl = trimmed.replace(/\/v\d+$/i, '');
    return { originBaseUrl, chatBaseUrl: trimmed };
  }
  return { originBaseUrl: trimmed, chatBaseUrl: `${trimmed}/v1` };
}

function mapSettingsError(error: unknown): AssistantUpstreamError {
  if (error instanceof AssistantUpstreamError) return error;
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : '';
  switch (code) {
    case 'authentication_required':
    case 'authorization_revoked':
      return new AssistantUpstreamError('authentication_required', '请重新登录 New API 账号', 401);
    case 'credential_not_found':
      return new AssistantUpstreamError(
        'credential_not_found',
        '所选分组凭据不存在或无权访问',
        404,
      );
    case 'group_changed':
    case 'credential_changed':
      return new AssistantUpstreamError(
        'group_changed',
        '分组授权已变化，请刷新目录后重新选择',
        409,
      );
    case 'model_unavailable':
    case 'group_unavailable':
    case 'credential_required':
      return new AssistantUpstreamError(
        'model_unavailable',
        '所选对话模型当前不可用，请重新选择',
        409,
      );
    default:
      return new AssistantUpstreamError(
        'model_unavailable',
        '无法核验所选对话模型，请稍后重试',
        409,
      );
  }
}

/**
 * 按当前账号的 `settingsStore` 严格核验分组、精确模型别名与文本可用性，
 * 并仅在服务端解析凭据地址与 Key。
 */
export async function resolveAssistantModelTarget(input: {
  settingsStore: Pick<
    AiSettingsStoreLike,
    'listModels' | 'getCredentialReference' | 'getProviderCredentials'
  >;
  selection: CanvasAssistantModelSelection;
}): Promise<ResolvedAssistantModelTarget> {
  const parsed = canvasAssistantModelSelectionSchema.safeParse(input.selection);
  if (!parsed.success) {
    throw new AssistantUpstreamError('invalid_request', '对话模型选择参数无效', 400);
  }
  const selection = parsed.data;
  if (selection.group === GLOBALSTORE_GROUP_NAME) {
    throw new AssistantUpstreamError(
      'model_unavailable',
      '画布助手仅支持 New API 分组下的文本对话模型',
      409,
    );
  }

  let models;
  try {
    models = await input.settingsStore.listModels('text', selection.credentialId);
  } catch (error) {
    throw mapSettingsError(error);
  }

  const matched = models.find(
    (entry) =>
      entry.id === selection.modelAlias &&
      entry.group === selection.group &&
      entry.credentialId === selection.credentialId &&
      entry.provider !== 'globalstore' &&
      entry.available === true &&
      entry.mediaTypes.includes('text'),
  );
  if (!matched) {
    throw new AssistantUpstreamError(
      'model_unavailable',
      '所选分组或模型已失效，请刷新目录后重新选择',
      409,
    );
  }

  let reference;
  let credentials;
  try {
    reference = await input.settingsStore.getCredentialReference(selection.credentialId);
    credentials = await input.settingsStore.getProviderCredentials?.(reference);
  } catch (error) {
    throw mapSettingsError(error);
  }
  if (!credentials?.baseUrl || !credentials?.apiKey) {
    throw new AssistantUpstreamError('credential_not_found', '无法获取所选分组的服务端凭据', 404);
  }

  const { originBaseUrl, chatBaseUrl } = normalizeNewApiAssistantBaseUrls(credentials.baseUrl);
  const mentionMediaTypes = matched.capabilities?.mentionMediaTypes;
  const supportsImage = Array.isArray(mentionMediaTypes) && mentionMediaTypes.includes('image');
  const executionAuthority = (reference as { newApi?: NewApiExecutionAuthority }).newApi;

  return {
    group: selection.group,
    modelAlias: selection.modelAlias,
    credentialId: selection.credentialId,
    ...(reference.credentialVersion !== undefined
      ? { credentialVersion: reference.credentialVersion }
      : {}),
    ...(executionAuthority ? { executionAuthority } : {}),
    ...(selection.reasoningEffort !== undefined
      ? { reasoningEffort: selection.reasoningEffort }
      : {}),
    inputModalities: supportsImage ? ['text', 'image'] : ['text'],
    originBaseUrl,
    chatBaseUrl,
    apiKey: credentials.apiKey,
  };
}

/** 构造供 pi-ai `openai-completions` 使用的模型描述。 */
export function createNewApiAssistantModel(
  target: ResolvedAssistantModelTarget,
): Model<'openai-completions'> {
  return {
    id: target.modelAlias,
    name: target.modelAlias,
    api: 'openai-completions',
    provider: 'openai',
    baseUrl: target.chatBaseUrl,
    reasoning: true,
    input: target.inputModalities,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      supportsUsageInStreaming: true,
      maxTokensField: 'max_tokens',
      supportsStrictMode: false,
    },
  };
}

export type AssistantStepResponseInfo = {
  step: number;
  status: number;
  requestId?: string;
};

function readHeaderCaseInsensitive(
  headers: Record<string, string>,
  targetName: string,
): string | undefined {
  const lower = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : undefined;
    }
  }
  return undefined;
}

/**
 * 创建面向 New API `/v1/chat/completions` 的 pi-agent-core `StreamFn`。
 * 显式锁定 `maxRetries: 0`，禁止在超时或 429/5xx 后静默重发导致重复计费。
 */
export function createNewApiChatStreamFn(input: {
  target: ResolvedAssistantModelTarget;
  timeoutMs?: number;
  fetchImpl?: typeof globalThis.fetch;
  onStepResponse?: (info: AssistantStepResponseInfo) => void | Promise<void>;
}): StreamFn {
  let stepCounter = 0;
  const timeoutMs = input.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;
  const executionHeaders = newApiExecutionHeaders(input.target.executionAuthority);

  return (model, context, options) => {
    const step = ++stepCounter;
    return streamOpenAICompletions(model as Model<'openai-completions'>, context, {
      apiKey: input.target.apiKey,
      timeoutMs,
      maxRetries: 0,
      ...(Object.keys(executionHeaders).length > 0 ? { headers: executionHeaders } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(input.fetchImpl ? { fetch: input.fetchImpl } : {}),
      onPayload: (payload) => {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return undefined;
        }
        const nextPayload = { ...(payload as Record<string, unknown>) };
        if (input.target.reasoningEffort !== undefined) {
          nextPayload.reasoning_effort = input.target.reasoningEffort;
        } else {
          delete nextPayload.reasoning_effort;
        }
        return nextPayload;
      },
      onResponse: async (response) => {
        const rawRequestId = readHeaderCaseInsensitive(response.headers, 'x-oneapi-request-id');
        const parsedRequestId = rawRequestId
          ? canvasAssistantRequestIdSchema.safeParse(rawRequestId)
          : undefined;
        const requestId = parsedRequestId?.success ? parsedRequestId.data : undefined;
        await input.onStepResponse?.({
          step,
          status: response.status,
          ...(requestId ? { requestId } : {}),
        });
      },
    });
  };
}

export type NewApiReceiptFetchResult =
  | { kind: 'found'; receipt: CanvasAssistantReceiptResponse }
  | { kind: 'not_found' }
  | { kind: 'invalid' }
  | { kind: 'unknown' };

/**
 * 经服务端分组 Key 代查 New API `GET /v1/canvas/receipts/:requestId`。
 * 仅返回公开结算字段；网络故障、异常状态或结构不符一律归为 `unknown`。
 */
export async function fetchNewApiCanvasReceipt(input: {
  baseUrl: string;
  apiKey: string;
  requestId: string;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
}): Promise<NewApiReceiptFetchResult> {
  const validId = canvasAssistantRequestIdSchema.safeParse(input.requestId);
  if (!validId.success) {
    return { kind: 'invalid' };
  }
  let originBaseUrl: string;
  try {
    originBaseUrl = normalizeNewApiAssistantBaseUrls(input.baseUrl).originBaseUrl;
  } catch {
    return { kind: 'unknown' };
  }

  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(
      `${originBaseUrl}/v1/canvas/receipts/${encodeURIComponent(validId.data)}`,
      {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(input.timeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS),
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${input.apiKey}`,
        },
      },
    );
  } catch {
    return { kind: 'unknown' };
  }

  if (response.status === 404) {
    return { kind: 'not_found' };
  }
  if (!response.ok) {
    return { kind: 'unknown' };
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await response.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'unknown' };
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return { kind: 'unknown' };
  }

  const rawStatus =
    typeof body.status === 'string'
      ? canvasAssistantReceiptStatusSchema.safeParse(body.status)
      : null;
  const candidate = {
    version: CANVAS_ASSISTANT_CONTRACT_VERSION,
    requestId: typeof body.request_id === 'string' ? body.request_id : validId.data,
    ...(typeof body.task_id === 'string' && body.task_id.trim() ? { taskId: body.task_id } : {}),
    model: typeof body.model === 'string' ? body.model : '',
    group: typeof body.group === 'string' ? body.group : '',
    status: rawStatus?.success ? rawStatus.data : 'unknown',
    ...(typeof body.quota === 'string' && body.quota.trim() ? { quota: body.quota } : {}),
    ...(typeof body.quota_per_unit === 'string' && body.quota_per_unit.trim()
      ? { quotaPerUnit: body.quota_per_unit }
      : {}),
    ...(typeof body.pricing_version === 'string' && body.pricing_version.trim()
      ? { pricingVersion: body.pricing_version }
      : {}),
    ...(typeof body.settled_at === 'string' && body.settled_at.trim()
      ? { settledAt: body.settled_at }
      : {}),
  };

  const validated = canvasAssistantReceiptResponseSchema.safeParse(candidate);
  return validated.success ? { kind: 'found', receipt: validated.data } : { kind: 'unknown' };
}
