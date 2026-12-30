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

function isGroup02Exact(group: string): boolean {
  return group.trim().toLowerCase() === '0.2';
}

function isGroup02Match(group: string): boolean {
  return /(?:^|[^\d.])0\.2(?:[^\d.]|$)/.test(group.trim().toLowerCase());
}

function is63AstraExact(entry: AssistantCatalogTextModel): boolean {
  return (
    normalizeModelToken(entry.id) === '6.3astra' ||
    normalizeModelToken(entry.name ?? '') === '6.3astra'
  );
}

function is63AstraMatch(entry: AssistantCatalogTextModel): boolean {
  const idToken = normalizeModelToken(entry.id);
  const nameToken = normalizeModelToken(entry.name ?? '');
  if (idToken.includes('6.3astra') || nameToken.includes('6.3astra')) return true;
  const combined = `${entry.id} ${entry.name ?? ''}`.toLowerCase();
  return combined.includes('6.3') && combined.includes('astra');
}

/**
 * 默认优先选择 `0.2` 分组下的 `6.3Astra` 文本模型，并预设 `reasoningEffort: 'xhigh'`。
 * 目录中无匹配项时返回 `undefined`，避免强行选中无关模型。
 */
export function pickDefaultAssistantModelSelection(
  catalog: readonly AssistantCatalogTextModel[],
): CanvasAssistantModelSelection | undefined {
  const available = filterAssistantTextModels(catalog);
  if (available.length === 0) return undefined;

  const matched =
    available.find((entry) => isGroup02Exact(entry.group!) && is63AstraExact(entry)) ??
    available.find((entry) => isGroup02Exact(entry.group!) && is63AstraMatch(entry)) ??
    available.find((entry) => isGroup02Match(entry.group!) && is63AstraExact(entry)) ??
    available.find((entry) => isGroup02Match(entry.group!) && is63AstraMatch(entry)) ??
    available.find((entry) => is63AstraMatch(entry));

  if (!matched?.group || !matched.credentialId) return undefined;
  return {
    group: matched.group,
    credentialId: matched.credentialId,
    modelAlias: matched.id,
    reasoningEffort: 'xhigh',
  };
}
