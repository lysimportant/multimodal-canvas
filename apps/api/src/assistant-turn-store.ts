import Redis from 'ioredis';
import {
  CANVAS_ASSISTANT_CONTRACT_VERSION,
  CANVAS_ASSISTANT_MAX_TRACKED_IDS,
  canvasAssistantTurnStatusResponseSchema,
  type CanvasAssistantErrorCode,
  type CanvasAssistantTurnStatus,
  type CanvasAssistantTurnStatusResponse,
  type CanvasAssistantUsage,
} from '@multimodal-canvas/domain';

const TURN_TTL_SECONDS = 24 * 60 * 60;
const CONVERSATION_LOCK_TTL_SECONDS = 5 * 60;
const MAX_MEMORY_TURNS = 2_000;

/** 防重存储不可用错误；必须在发送上游请求前 fail-closed。 */
export class AssistantTurnStoreUnavailableError extends Error {
  constructor(message = '助手防重服务暂不可用，请稍后重试') {
    super(message);
    this.name = 'AssistantTurnStoreUnavailableError';
  }
}

export type AssistantTurnScope = {
  accountId: string;
  projectId: string;
  conversationId: string;
  turnId: string;
};

export type AssistantTurnRecord = CanvasAssistantTurnStatusResponse & {
  fingerprint: string;
};

export type BeginAssistantTurnResult =
  | { kind: 'acquired'; record: AssistantTurnRecord }
  | { kind: 'duplicate'; record: AssistantTurnRecord }
  | { kind: 'conflict'; record: AssistantTurnRecord }
  | { kind: 'conversation_busy'; activeTurnId: string };

export interface AssistantTurnStore {
  beginTurn(input: {
    scope: AssistantTurnScope;
    fingerprint: string;
  }): Promise<BeginAssistantTurnResult>;
  updateTurn(input: {
    scope: AssistantTurnScope;
    lastSeq: number;
    requestIds: string[];
    runIds: string[];
    usages: CanvasAssistantUsage[];
  }): Promise<void>;
  completeTurn(input: {
    scope: AssistantTurnScope;
    status: Exclude<CanvasAssistantTurnStatus, 'active'>;
    lastSeq: number;
    requestIds: string[];
    runIds: string[];
    usages: CanvasAssistantUsage[];
    error?: { code: CanvasAssistantErrorCode; message: string };
  }): Promise<AssistantTurnRecord>;
  getTurn(scope: AssistantTurnScope): Promise<AssistantTurnRecord | undefined>;
  close?(): Promise<void> | void;
}

function turnKey(scope: AssistantTurnScope): string {
  return `canvas:assistant:turn:v1:${encodeURIComponent(scope.accountId)}:${encodeURIComponent(scope.projectId)}:${encodeURIComponent(scope.turnId)}`;
}

function lockKey(scope: AssistantTurnScope): string {
  return `canvas:assistant:lock:v1:${encodeURIComponent(scope.accountId)}:${encodeURIComponent(scope.projectId)}:${encodeURIComponent(scope.conversationId)}`;
}

function toPublicRecord(record: AssistantTurnRecord): CanvasAssistantTurnStatusResponse {
  return canvasAssistantTurnStatusResponseSchema.parse({
    version: record.version,
    conversationId: record.conversationId,
    turnId: record.turnId,
    status: record.status,
    requestIds: record.requestIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
    runIds: record.runIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
    lastSeq: record.lastSeq,
    ...(record.usages?.length
      ? { usages: record.usages.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS) }
      : {}),
    ...(record.error ? { error: record.error } : {}),
    updatedAt: record.updatedAt,
  });
}

export { toPublicRecord as toPublicAssistantTurnStatus };

/** 内存版轮次防重存储：仅供单机开发与单元测试使用。 */
export class MemoryAssistantTurnStore implements AssistantTurnStore {
  private readonly turns = new Map<string, AssistantTurnRecord>();
  private readonly activeLocks = new Map<string, { turnId: string; expiresAt: number }>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  private pruneExpiredLocks(nowMs: number): void {
    for (const [key, lock] of this.activeLocks) {
      if (lock.expiresAt <= nowMs) this.activeLocks.delete(key);
    }
  }

  async beginTurn(input: {
    scope: AssistantTurnScope;
    fingerprint: string;
  }): Promise<BeginAssistantTurnResult> {
    const nowMs = this.now();
    this.pruneExpiredLocks(nowMs);
    const tKey = turnKey(input.scope);
    const existing = this.turns.get(tKey);
    if (existing) {
      if (existing.fingerprint !== input.fingerprint) {
        return { kind: 'conflict', record: { ...existing } };
      }
      return { kind: 'duplicate', record: { ...existing } };
    }

    const lKey = lockKey(input.scope);
    const activeLock = this.activeLocks.get(lKey);
    if (activeLock && activeLock.turnId !== input.scope.turnId) {
      return { kind: 'conversation_busy', activeTurnId: activeLock.turnId };
    }

    if (this.turns.size >= MAX_MEMORY_TURNS) {
      const oldestKey = this.turns.keys().next().value;
      if (oldestKey) this.turns.delete(oldestKey);
    }

    const record: AssistantTurnRecord = {
      version: CANVAS_ASSISTANT_CONTRACT_VERSION,
      conversationId: input.scope.conversationId,
      turnId: input.scope.turnId,
      status: 'active',
      requestIds: [],
      runIds: [],
      lastSeq: 0,
      updatedAt: new Date(nowMs).toISOString(),
      fingerprint: input.fingerprint,
    };
    this.turns.set(tKey, record);
    this.activeLocks.set(lKey, {
      turnId: input.scope.turnId,
      expiresAt: nowMs + CONVERSATION_LOCK_TTL_SECONDS * 1000,
    });
    return { kind: 'acquired', record: { ...record } };
  }

  async updateTurn(input: {
    scope: AssistantTurnScope;
    lastSeq: number;
    requestIds: string[];
    runIds: string[];
    usages: CanvasAssistantUsage[];
  }): Promise<void> {
    const tKey = turnKey(input.scope);
    const current = this.turns.get(tKey);
    if (!current) return;
    this.turns.set(tKey, {
      ...current,
      lastSeq: Math.max(current.lastSeq, input.lastSeq),
      requestIds: input.requestIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
      runIds: input.runIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
      usages: input.usages.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
      updatedAt: new Date(this.now()).toISOString(),
    });
    const lKey = lockKey(input.scope);
    const lock = this.activeLocks.get(lKey);
    if (lock?.turnId === input.scope.turnId) {
      lock.expiresAt = this.now() + CONVERSATION_LOCK_TTL_SECONDS * 1000;
    }
  }

  async completeTurn(input: {
    scope: AssistantTurnScope;
    status: Exclude<CanvasAssistantTurnStatus, 'active'>;
    lastSeq: number;
    requestIds: string[];
    runIds: string[];
    usages: CanvasAssistantUsage[];
    error?: { code: CanvasAssistantErrorCode; message: string };
  }): Promise<AssistantTurnRecord> {
    const tKey = turnKey(input.scope);
    const current = this.turns.get(tKey);
    const updated: AssistantTurnRecord = {
      version: CANVAS_ASSISTANT_CONTRACT_VERSION,
      conversationId: input.scope.conversationId,
      turnId: input.scope.turnId,
      status: input.status,
      lastSeq: Math.max(current?.lastSeq ?? 0, input.lastSeq),
      requestIds: input.requestIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
      runIds: input.runIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
      ...(input.usages.length
        ? { usages: input.usages.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS) }
        : {}),
      ...(input.error ? { error: input.error } : {}),
      updatedAt: new Date(this.now()).toISOString(),
      fingerprint: current?.fingerprint ?? '',
    };
    this.turns.set(tKey, updated);
    const lKey = lockKey(input.scope);
    if (this.activeLocks.get(lKey)?.turnId === input.scope.turnId) {
      this.activeLocks.delete(lKey);
    }
    return { ...updated };
  }

  async getTurn(scope: AssistantTurnScope): Promise<AssistantTurnRecord | undefined> {
    const record = this.turns.get(turnKey(scope));
    return record ? { ...record } : undefined;
  }
}

const BEGIN_TURN_LUA = `
local existing = redis.call('GET', KEYS[1])
if existing then
  return {'EXISTS', existing}
end
local active = redis.call('GET', KEYS[2])
if active and active ~= ARGV[2] then
  return {'BUSY', active}
end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[3]))
redis.call('SET', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[4]))
return {'OK', ARGV[1]}
`;

const RELEASE_LOCK_LUA = `
local active = redis.call('GET', KEYS[1])
if active == ARGV[1] then
  redis.call('DEL', KEYS[1])
end
return 1
`;

/** Redis 原子轮次防重存储：支持多实例并发与 API 进程重启，异常一律 fail-closed。 */
export class RedisAssistantTurnStore implements AssistantTurnStore {
  constructor(private readonly client: Redis) {}

  async beginTurn(input: {
    scope: AssistantTurnScope;
    fingerprint: string;
  }): Promise<BeginAssistantTurnResult> {
    const record: AssistantTurnRecord = {
      version: CANVAS_ASSISTANT_CONTRACT_VERSION,
      conversationId: input.scope.conversationId,
      turnId: input.scope.turnId,
      status: 'active',
      requestIds: [],
      runIds: [],
      lastSeq: 0,
      updatedAt: new Date().toISOString(),
      fingerprint: input.fingerprint,
    };
    let reply: unknown;
    try {
      reply = await this.client.eval(
        BEGIN_TURN_LUA,
        2,
        turnKey(input.scope),
        lockKey(input.scope),
        JSON.stringify(record),
        input.scope.turnId,
        String(TURN_TTL_SECONDS),
        String(CONVERSATION_LOCK_TTL_SECONDS),
      );
    } catch {
      throw new AssistantTurnStoreUnavailableError();
    }
    if (!Array.isArray(reply) || reply.length < 2) {
      throw new AssistantTurnStoreUnavailableError();
    }
    const [status, payload] = reply as [string, string];
    if (status === 'OK') {
      return { kind: 'acquired', record };
    }
    if (status === 'BUSY') {
      return { kind: 'conversation_busy', activeTurnId: String(payload) };
    }
    if (status === 'EXISTS') {
      try {
        const existing = JSON.parse(payload) as AssistantTurnRecord;
        if (existing.fingerprint !== input.fingerprint) {
          return { kind: 'conflict', record: existing };
        }
        return { kind: 'duplicate', record: existing };
      } catch {
        throw new AssistantTurnStoreUnavailableError();
      }
    }
    throw new AssistantTurnStoreUnavailableError();
  }

  async updateTurn(input: {
    scope: AssistantTurnScope;
    lastSeq: number;
    requestIds: string[];
    runIds: string[];
    usages: CanvasAssistantUsage[];
  }): Promise<void> {
    try {
      const tKey = turnKey(input.scope);
      const raw = await this.client.get(tKey);
      if (!raw) return;
      const current = JSON.parse(raw) as AssistantTurnRecord;
      const next: AssistantTurnRecord = {
        ...current,
        lastSeq: Math.max(current.lastSeq, input.lastSeq),
        requestIds: input.requestIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
        runIds: input.runIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
        usages: input.usages.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
        updatedAt: new Date().toISOString(),
      };
      await this.client.set(tKey, JSON.stringify(next), 'EX', TURN_TTL_SECONDS);
      await this.client.expire(lockKey(input.scope), CONVERSATION_LOCK_TTL_SECONDS);
    } catch {
      throw new AssistantTurnStoreUnavailableError();
    }
  }

  async completeTurn(input: {
    scope: AssistantTurnScope;
    status: Exclude<CanvasAssistantTurnStatus, 'active'>;
    lastSeq: number;
    requestIds: string[];
    runIds: string[];
    usages: CanvasAssistantUsage[];
    error?: { code: CanvasAssistantErrorCode; message: string };
  }): Promise<AssistantTurnRecord> {
    try {
      const tKey = turnKey(input.scope);
      const raw = await this.client.get(tKey);
      const current = raw ? (JSON.parse(raw) as AssistantTurnRecord) : undefined;
      const updated: AssistantTurnRecord = {
        version: CANVAS_ASSISTANT_CONTRACT_VERSION,
        conversationId: input.scope.conversationId,
        turnId: input.scope.turnId,
        status: input.status,
        lastSeq: Math.max(current?.lastSeq ?? 0, input.lastSeq),
        requestIds: input.requestIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
        runIds: input.runIds.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS),
        ...(input.usages.length
          ? { usages: input.usages.slice(0, CANVAS_ASSISTANT_MAX_TRACKED_IDS) }
          : {}),
        ...(input.error ? { error: input.error } : {}),
        updatedAt: new Date().toISOString(),
        fingerprint: current?.fingerprint ?? '',
      };
      await this.client.set(tKey, JSON.stringify(updated), 'EX', TURN_TTL_SECONDS);
      await this.client.eval(RELEASE_LOCK_LUA, 1, lockKey(input.scope), input.scope.turnId);
      return updated;
    } catch {
      throw new AssistantTurnStoreUnavailableError();
    }
  }

  async getTurn(scope: AssistantTurnScope): Promise<AssistantTurnRecord | undefined> {
    try {
      const raw = await this.client.get(turnKey(scope));
      if (!raw) return undefined;
      return JSON.parse(raw) as AssistantTurnRecord;
    } catch {
      throw new AssistantTurnStoreUnavailableError();
    }
  }

  async close(): Promise<void> {
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }
}

/**
 * 创建运行时助手防重存储。
 * 生产环境强制使用 Redis 并 fail-closed；本地开发无 REDIS_URL 时允许使用内存实现。
 */
export async function createRuntimeAssistantTurnStore(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<AssistantTurnStore> {
  const production = environment.NODE_ENV === 'production';
  const redisUrl = environment.REDIS_URL?.trim();
  if (!redisUrl) {
    if (production) {
      throw new AssistantTurnStoreUnavailableError('生产环境必须配置 REDIS_URL 以启用助手防重');
    }
    return new MemoryAssistantTurnStore();
  }

  const client = new Redis(redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 1_000,
    commandTimeout: 1_500,
    retryStrategy: (attempt) => Math.min(1_000, Math.max(100, attempt * 100)),
  });
  client.on('error', () => {
    console.warn('Redis 助手防重服务暂不可用，请检查连接状态');
  });
  try {
    await client.connect();
  } catch {
    client.disconnect();
    if (production) {
      throw new AssistantTurnStoreUnavailableError('生产环境无法连接 Redis 助手防重服务');
    }
    return new MemoryAssistantTurnStore();
  }
  return new RedisAssistantTurnStore(client);
}
