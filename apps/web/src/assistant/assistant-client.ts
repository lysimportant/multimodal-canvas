import {
  canvasAssistantReceiptResponseSchema,
  canvasAssistantStreamEventSchema,
  canvasAssistantTurnStatusResponseSchema,
  isCanvasAssistantTerminalEvent,
  type CanvasAssistantModelSelection,
  type CanvasAssistantReceiptResponse,
  type CanvasAssistantStreamEvent,
  type CanvasAssistantTurnRequest,
  type CanvasAssistantTurnStatusResponse,
} from '@multimodal-canvas/domain';

export class AssistantApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AssistantApiError';
  }
}

export type AssistantNetworkState = {
  enabled: boolean;
  revision: number;
};

function parseAssistantNetworkState(value: unknown): AssistantNetworkState {
  if (!value || typeof value !== 'object') {
    throw new AssistantApiError(502, 'invalid_response', '联网状态响应格式无效');
  }
  const body = value as { enabled?: unknown; revision?: unknown };
  if (
    typeof body.enabled !== 'boolean' ||
    typeof body.revision !== 'number' ||
    !Number.isInteger(body.revision) ||
    body.revision < 0
  ) {
    throw new AssistantApiError(502, 'invalid_response', '联网状态响应格式无效');
  }
  return { enabled: body.enabled, revision: body.revision };
}

async function readAssistantNetworkResponse(response: Response): Promise<AssistantNetworkState> {
  if (!response.ok) {
    const { code, message } = await readErrorPayload(response);
    throw new AssistantApiError(response.status, code, message);
  }
  return parseAssistantNetworkState(await response.json());
}

/** 读取当前账号的受控联网状态。服务端是状态与权限的唯一来源。 */
export async function fetchAssistantNetworkState(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<AssistantNetworkState> {
  const response = await fetchImpl('/v1/assistant/network', {
    method: 'GET',
    credentials: 'include',
    headers: { accept: 'application/json' },
  });
  return readAssistantNetworkResponse(response);
}

/** 使用服务端 revision 乐观更新受控联网状态。 */
export async function updateAssistantNetworkState(
  enabled: boolean,
  expectedRevision: number,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<AssistantNetworkState> {
  const response = await fetchImpl('/v1/assistant/network', {
    method: 'PATCH',
    credentials: 'include',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ enabled, expectedRevision }),
  });
  return readAssistantNetworkResponse(response);
}

/** 将联网状态请求失败转换成界面可稳定展示的提示。 */
export function describeAssistantNetworkError(
  error: unknown,
  action: 'read' | 'update' = 'read',
): string {
  if (error instanceof AssistantApiError) {
    if (error.status === 401) return '登录状态已失效，请重新登录后重试。';
    if (error.status === 403) {
      return action === 'update'
        ? '当前账号没有修改联网状态的权限。'
        : '当前账号没有读取联网状态的权限。';
    }
    if (error.status === 409) return '联网状态已被其他设备修改，请稍后重试。';
  }
  return '无法连接到助手服务，请检查网络后重试。';
}

/** 支持任意 UTF-8 多字节分块与半行缓冲的 NDJSON 事件解析器。 */
export class NdjsonStreamParser {
  private readonly decoder = new TextDecoder('utf-8');
  private buffer = '';
  private expectedSeq = 1;
  private sawTerminal = false;

  push(chunk: Uint8Array): CanvasAssistantStreamEvent[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drainLines(false);
  }

  flush(): CanvasAssistantStreamEvent[] {
    this.buffer += this.decoder.decode();
    return this.drainLines(true);
  }

  private drainLines(isFlush: boolean): CanvasAssistantStreamEvent[] {
    const events: CanvasAssistantStreamEvent[] = [];
    let newlineIndex = this.buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line) events.push(this.parseLine(line));
      newlineIndex = this.buffer.indexOf('\n');
    }
    if (isFlush) {
      const tail = this.buffer.trim();
      this.buffer = '';
      if (tail) events.push(this.parseLine(tail));
    }
    return events;
  }

  private parseLine(line: string): CanvasAssistantStreamEvent {
    if (this.sawTerminal) {
      throw new AssistantApiError(502, 'stream_protocol_error', '流式响应在终态后继续发送了事件');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new AssistantApiError(502, 'stream_protocol_error', '流式响应包含无效 JSON');
    }
    const parsed = canvasAssistantStreamEventSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AssistantApiError(502, 'stream_protocol_error', '流式事件不符合协议合同');
    }
    const event = parsed.data;
    if (event.seq !== this.expectedSeq) {
      throw new AssistantApiError(502, 'stream_protocol_error', '流式事件序号不连续');
    }
    this.expectedSeq = event.seq + 1;
    if (isCanvasAssistantTerminalEvent(event)) {
      this.sawTerminal = true;
    }
    return event;
  }
}

export type StreamAssistantTurnResult =
  | { duplicate: true; turn: CanvasAssistantTurnStatusResponse }
  | { duplicate: false; truncated: boolean; lastSeq: number; sawTerminal: boolean };

async function readErrorPayload(response: Response): Promise<{ code: string; message: string }> {
  try {
    const body = (await response.json()) as { code?: unknown; error?: unknown; message?: unknown };
    const code = typeof body.code === 'string' && body.code.trim() ? body.code : 'request_failed';
    const message =
      typeof body.error === 'string' && body.error.trim()
        ? body.error
        : typeof body.message === 'string' && body.message.trim()
          ? body.message
          : `请求失败（HTTP ${response.status}）`;
    return { code, message };
  } catch {
    return { code: 'request_failed', message: `请求失败（HTTP ${response.status}）` };
  }
}

/**
 * 发起单轮画布助手流式请求。
 * 重复且已终态的 `turnId` 会以 JSON `{ duplicate: true, turn }` 返回，绝不触发重发。
 */
export async function streamAssistantTurn(input: {
  projectId: string;
  request: CanvasAssistantTurnRequest;
  signal?: AbortSignal;
  fetchImpl?: typeof globalThis.fetch;
  onEvent: (event: CanvasAssistantStreamEvent) => void;
}): Promise<StreamAssistantTurnResult> {
  const fetchFn = input.fetchImpl ?? globalThis.fetch;
  const response = await fetchFn(
    `/v1/projects/${encodeURIComponent(input.projectId)}/assistant/turns`,
    {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        accept: 'application/x-ndjson, application/json',
      },
      body: JSON.stringify(input.request),
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );

  if (!response.ok) {
    const { code, message } = await readErrorPayload(response);
    throw new AssistantApiError(response.status, code, message);
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    const json = (await response.json()) as { duplicate?: boolean; turn?: unknown };
    if (json.duplicate && json.turn) {
      return {
        duplicate: true,
        turn: canvasAssistantTurnStatusResponseSchema.parse(json.turn),
      };
    }
    throw new AssistantApiError(502, 'stream_protocol_error', '意外的 JSON 响应');
  }

  if (!response.body) {
    return { duplicate: false, truncated: true, lastSeq: 0, sawTerminal: false };
  }

  const parser = new NdjsonStreamParser();
  const reader = response.body.getReader();
  let lastSeq = 0;
  let sawTerminal = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        for (const event of parser.push(value)) {
          lastSeq = event.seq;
          if (isCanvasAssistantTerminalEvent(event)) sawTerminal = true;
          input.onEvent(event);
        }
      }
    }
    for (const event of parser.flush()) {
      lastSeq = event.seq;
      if (isCanvasAssistantTerminalEvent(event)) sawTerminal = true;
      input.onEvent(event);
    }
  } finally {
    reader.releaseLock();
  }

  return { duplicate: false, truncated: !sawTerminal, lastSeq, sawTerminal };
}

/** 只读查询已提交轮次的状态、requestIds 与 runIds。 */
export async function fetchAssistantTurnStatus(
  projectId: string,
  turnId: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<CanvasAssistantTurnStatusResponse> {
  const response = await fetchImpl(
    `/v1/projects/${encodeURIComponent(projectId)}/assistant/turns/${encodeURIComponent(turnId)}`,
    { method: 'GET', credentials: 'include' },
  );
  if (!response.ok) {
    const { code, message } = await readErrorPayload(response);
    throw new AssistantApiError(response.status, code, message);
  }
  const body = (await response.json()) as { turn?: unknown };
  return canvasAssistantTurnStatusResponseSchema.parse(body.turn);
}

/** 只读代查单次上游对话请求的公开结算回执。 */
export async function fetchAssistantReceipt(
  projectId: string,
  requestId: string,
  credentialId: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<CanvasAssistantReceiptResponse> {
  const query = new URLSearchParams({ credentialId });
  const response = await fetchImpl(
    `/v1/projects/${encodeURIComponent(projectId)}/assistant/receipts/${encodeURIComponent(requestId)}?${query}`,
    { method: 'GET', credentials: 'include' },
  );
  if (!response.ok) {
    const { code, message } = await readErrorPayload(response);
    throw new AssistantApiError(response.status, code, message);
  }
  const body = (await response.json()) as { receipt?: unknown };
  return canvasAssistantReceiptResponseSchema.parse(body.receipt);
}

export type AssistantCatalogTextModel = {
  id: string;
  name?: string;
  group?: string;
  credentialId?: string;
  provider?: string;
  mediaTypes: string[];
  available?: boolean;
};

/** 筛选当前账号下可用于画布助手的 New API 文本模型（排除 GlobalStore 与不可用条目）。 */
export function filterAssistantTextModels<T extends AssistantCatalogTextModel>(
  catalog: readonly T[],
): T[] {
  return catalog.filter(
    (entry) =>
      entry.available === true &&
      entry.provider !== 'globalstore' &&
      Boolean(entry.credentialId && entry.group && entry.group !== 'GlobalStore Model Center') &&
      entry.mediaTypes.includes('text'),
  );
}

/** 目录刷新后核验上次模型选择是否仍有效；失效时要求重选，不静默替换。 */
export function resolveRestoredModelSelection(
  saved: CanvasAssistantModelSelection | undefined,
  catalog: readonly AssistantCatalogTextModel[],
):
  | { valid: true; selection: CanvasAssistantModelSelection }
  | { valid: false; reason: 'missing' | 'unavailable' } {
  if (!saved) return { valid: false, reason: 'missing' };
  const available = filterAssistantTextModels(catalog);
  const exists = available.some(
    (entry) =>
      entry.id === saved.modelAlias &&
      entry.group === saved.group &&
      entry.credentialId === saved.credentialId,
  );
  if (!exists) return { valid: false, reason: 'unavailable' };
  return { valid: true, selection: saved };
}

function normalizeModelToken(value: string): string {
  return value.toLowerCase().replace(/[\s_-]+/g, '');
}

function isDramaGroupExact(group: string): boolean {
  const normalized = group.trim().toLowerCase();
  return normalized === 'gemini-漫剧专用' || normalized === '漫剧专用';
}

function isDramaGroupMatch(group: string): boolean {
  return group.trim().toLowerCase().includes('漫剧专用');
}

function isGemini4HydrogenTimesExact(entry: AssistantCatalogTextModel): boolean {
  return (
    normalizeModelToken(entry.id) === 'gemini4hydrogentimes' ||
    normalizeModelToken(entry.name ?? '') === 'gemini4hydrogentimes'
  );
}

function isGemini4HydrogenTimesMatch(entry: AssistantCatalogTextModel): boolean {
  const idToken = normalizeModelToken(entry.id);
  const nameToken = normalizeModelToken(entry.name ?? '');
  if (idToken.includes('gemini4hydrogentimes') || nameToken.includes('gemini4hydrogentimes')) {
    return true;
  }
  const combined = `${entry.id} ${entry.name ?? ''}`.toLowerCase();
  return combined.includes('gemini') && combined.includes('hydrogen') && combined.includes('times');
}

/**
 * 默认优先选择 `漫剧专用` 分组（线上为 `gemini-漫剧专用`）下的 `gemini-4-hydrogen-times` 文本模型，
 * 并预设 `reasoningEffort: 'high'`。目录中无匹配项时返回 `undefined`，避免强行选中无关模型。
 */
export function pickDefaultAssistantModelSelection(
  catalog: readonly AssistantCatalogTextModel[],
): CanvasAssistantModelSelection | undefined {
  const available = filterAssistantTextModels(catalog);
  if (available.length === 0) return undefined;

  const matched =
    available.find(
      (entry) => isDramaGroupExact(entry.group!) && isGemini4HydrogenTimesExact(entry),
    ) ??
    available.find(
      (entry) => isDramaGroupExact(entry.group!) && isGemini4HydrogenTimesMatch(entry),
    ) ??
    available.find(
      (entry) => isDramaGroupMatch(entry.group!) && isGemini4HydrogenTimesExact(entry),
    ) ??
    available.find(
      (entry) => isDramaGroupMatch(entry.group!) && isGemini4HydrogenTimesMatch(entry),
    ) ??
    available.find((entry) => isGemini4HydrogenTimesExact(entry)) ??
    available.find((entry) => isGemini4HydrogenTimesMatch(entry));

  if (!matched?.group || !matched.credentialId) return undefined;
  return {
    group: matched.group,
    credentialId: matched.credentialId,
    modelAlias: matched.id,
    reasoningEffort: 'high',
  };
}
