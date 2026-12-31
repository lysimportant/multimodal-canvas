import type {
  CanvasAssistantMode,
  CanvasAssistantModelSelection,
  CanvasAssistantNodeCitation,
  CanvasAssistantReference,
  CanvasAssistantUsage,
} from '@multimodal-canvas/domain';

export const ASSISTANT_STORAGE_VERSION = 1;
const DB_NAME = 'canvas-assistant-v1';
const CONVERSATIONS_STORE = 'conversations';
const PREFERENCES_STORE = 'preferences';

export type AssistantToolTrace = {
  callId: string;
  toolName: string;
  status: 'running' | 'succeeded' | 'failed' | 'blocked';
  summary?: string;
  runId?: string;
  nodeCitations?: CanvasAssistantNodeCitation[];
};

export type AssistantMessageStatus =
  'streaming' | 'completed' | 'failed' | 'aborted' | 'interrupted';

export type AssistantMessageRecord = {
  /** Memory-only file turns must not be replayed or persisted. */
  localOnly?: boolean;
  id: string;
  turnId?: string;
  role: 'user' | 'assistant';
  content: string;
  status: AssistantMessageStatus;
  createdAt: string;
  updatedAt: string;
  requestIds: string[];
  runIds: string[];
  toolTraces: AssistantToolTrace[];
  nodeCitations: CanvasAssistantNodeCitation[];
  usages: CanvasAssistantUsage[];
  errorCode?: string;
  errorMessage?: string;
};

export type AssistantConversationRecord = {
  version: number;
  scopeKey: string;
  accountId: string;
  projectId: string;
  id: string;
  title: string;
  mode: CanvasAssistantMode;
  model?: CanvasAssistantModelSelection;
  draft: string;
  references: CanvasAssistantReference[];
  messages: AssistantMessageRecord[];
  createdAt: string;
  updatedAt: string;
};

export type AssistantStorageSaveResult =
  { ok: true } | { ok: false; quotaExceeded: boolean; message: string };

export type AssistantInstructions = { enabled: boolean; content: string };
const instructionKey = (accountId: string) => JSON.stringify(['instructions', accountId]);

export interface AssistantStorage {
  getInstructions(accountId: string): Promise<AssistantInstructions | undefined>;
  saveInstructions(
    accountId: string,
    instructions: AssistantInstructions,
  ): Promise<AssistantStorageSaveResult>;
  listConversations(accountId: string, projectId: string): Promise<AssistantConversationRecord[]>;
  saveConversation(record: AssistantConversationRecord): Promise<AssistantStorageSaveResult>;
  deleteConversation(accountId: string, projectId: string, conversationId: string): Promise<void>;
  searchConversations(
    accountId: string,
    projectId: string,
    query: string,
  ): Promise<AssistantConversationRecord[]>;
  getLastModelSelection(
    accountId: string,
    projectId: string,
  ): Promise<CanvasAssistantModelSelection | undefined>;
  saveLastModelSelection(
    accountId: string,
    projectId: string,
    selection: CanvasAssistantModelSelection,
  ): Promise<AssistantStorageSaveResult>;
}

/** 构造账号 + 项目隔离键，禁止跨账号或跨项目串读历史。 */
export function assistantScopeKey(accountId: string, projectId: string): string {
  return `${accountId}::${projectId}`;
}

function conversationRecordKey(
  accountId: string,
  projectId: string,
  conversationId: string,
): string {
  return `${assistantScopeKey(accountId, projectId)}::${conversationId}`;
}

/** 创建默认采用 Agent 模式的新会话记录。 */
export function createEmptyConversation(input: {
  accountId: string;
  projectId: string;
  id: string;
  title?: string;
  model?: CanvasAssistantModelSelection;
}): AssistantConversationRecord {
  const now = new Date().toISOString();
  return {
    version: ASSISTANT_STORAGE_VERSION,
    scopeKey: assistantScopeKey(input.accountId, input.projectId),
    accountId: input.accountId,
    projectId: input.projectId,
    id: input.id,
    title: input.title?.trim() || '新会话',
    mode: 'agent',
    ...(input.model ? { model: input.model } : {}),
    draft: '',
    references: [],
    messages: [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 页面重开恢复时，将缺少终态的 `streaming` 消息标为 `interrupted`，
 * 保留已接收文本、`requestIds` 与 `runIds`，供只读查询核对，绝不自动重发。
 */
export function reconcileInterruptedConversations(
  conversations: readonly AssistantConversationRecord[],
): AssistantConversationRecord[] {
  return conversations.map((conversation) => {
    let changed = false;
    const messages = conversation.messages.map((message) => {
      if (message.status !== 'streaming') return message;
      changed = true;
      return {
        ...message,
        status: 'interrupted' as const,
        errorMessage:
          message.errorMessage ?? '页面曾刷新或断开，请按原请求编号核对结果，未自动重发。',
      };
    });
    return changed ? { ...conversation, messages } : conversation;
  });
}

function matchesSearch(record: AssistantConversationRecord, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  if (record.title.toLowerCase().includes(normalizedQuery)) return true;
  return record.messages.some((message) => message.content.toLowerCase().includes(normalizedQuery));
}

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { name?: unknown; code?: unknown };
  return (
    record.name === 'QuotaExceededError' ||
    record.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    record.code === 22
  );
}

function formatWriteError(error: unknown): { ok: false; quotaExceeded: boolean; message: string } {
  const quotaExceeded = isQuotaError(error);
  return {
    ok: false,
    quotaExceeded,
    message: quotaExceeded
      ? '浏览器本地存储空间不足，本次会话未能保存，当前视图仍可继续查看。'
      : '浏览器本地存储写入失败，当前视图仍可继续查看。',
  };
}

/** 内存实现：供无 IndexedDB 的测试环境或降级使用。 */
export class MemoryAssistantStorage implements AssistantStorage {
  private readonly conversations = new Map<string, AssistantConversationRecord>();
  private readonly instructions = new Map<string, AssistantInstructions>();
  private readonly preferences = new Map<string, CanvasAssistantModelSelection>();

  constructor(private readonly failWith?: unknown) {}

  async getInstructions(accountId: string) {
    const saved = this.instructions.get(accountId);
    return saved && { ...saved };
  }

  async saveInstructions(
    accountId: string,
    instructions: AssistantInstructions,
  ): Promise<AssistantStorageSaveResult> {
    if (this.failWith !== undefined) return formatWriteError(this.failWith);
    this.instructions.set(accountId, { ...instructions });
    return { ok: true };
  }

  async listConversations(
    accountId: string,
    projectId: string,
  ): Promise<AssistantConversationRecord[]> {
    const scope = assistantScopeKey(accountId, projectId);
    const items = [...this.conversations.values()]
      .filter((record) => record.scopeKey === scope)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    return reconcileInterruptedConversations(items);
  }

  async saveConversation(record: AssistantConversationRecord): Promise<AssistantStorageSaveResult> {
    if (this.failWith !== undefined) {
      return formatWriteError(this.failWith);
    }
    const key = conversationRecordKey(record.accountId, record.projectId, record.id);
    this.conversations.set(key, structuredClone(record));
    return { ok: true };
  }

  async deleteConversation(
    accountId: string,
    projectId: string,
    conversationId: string,
  ): Promise<void> {
    this.conversations.delete(conversationRecordKey(accountId, projectId, conversationId));
  }

  async searchConversations(
    accountId: string,
    projectId: string,
    query: string,
  ): Promise<AssistantConversationRecord[]> {
    const normalized = query.trim().toLowerCase();
    const list = await this.listConversations(accountId, projectId);
    return list.filter((record) => matchesSearch(record, normalized));
  }

  async getLastModelSelection(
    accountId: string,
    projectId: string,
  ): Promise<CanvasAssistantModelSelection | undefined> {
    const saved = this.preferences.get(assistantScopeKey(accountId, projectId));
    return saved ? { ...saved } : undefined;
  }

  async saveLastModelSelection(
    accountId: string,
    projectId: string,
    selection: CanvasAssistantModelSelection,
  ): Promise<AssistantStorageSaveResult> {
    if (this.failWith !== undefined) {
      return formatWriteError(this.failWith);
    }
    this.preferences.set(assistantScopeKey(accountId, projectId), { ...selection });
    return { ok: true };
  }
}

/** 浏览器 IndexedDB 实现：按账号与项目严格隔离本地会话与偏好。 */
export class IndexedDbAssistantStorage implements AssistantStorage {
  async getInstructions(accountId: string): Promise<AssistantInstructions | undefined> {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const request = db
        .transaction(PREFERENCES_STORE, 'readonly')
        .objectStore(PREFERENCES_STORE)
        .get(instructionKey(accountId));
      request.onsuccess = () => {
        const row = request.result;
        resolve(row?.accountId === accountId ? row.instructions : undefined);
      };
      request.onerror = () => reject(request.error);
    });
  }

  async saveInstructions(
    accountId: string,
    instructions: AssistantInstructions,
  ): Promise<AssistantStorageSaveResult> {
    try {
      const db = await this.openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(PREFERENCES_STORE, 'readwrite');
        tx.objectStore(PREFERENCES_STORE).put({
          scopeKey: instructionKey(accountId),
          accountId,
          instructions,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
      return { ok: true };
    } catch (error) {
      return formatWriteError(error);
    }
  }

  private dbPromise: Promise<IDBDatabase> | undefined;

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const request = window.indexedDB.open(DB_NAME, ASSISTANT_STORAGE_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(CONVERSATIONS_STORE)) {
          const store = db.createObjectStore(CONVERSATIONS_STORE, { keyPath: 'storageKey' });
          store.createIndex('scopeKey', 'scopeKey', { unique: false });
        }
        if (!db.objectStoreNames.contains(PREFERENCES_STORE)) {
          db.createObjectStore(PREFERENCES_STORE, { keyPath: 'scopeKey' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('无法打开本地会话数据库'));
    });
    return this.dbPromise;
  }

  async listConversations(
    accountId: string,
    projectId: string,
  ): Promise<AssistantConversationRecord[]> {
    const scope = assistantScopeKey(accountId, projectId);
    const db = await this.openDb();
    const records = await new Promise<AssistantConversationRecord[]>((resolve, reject) => {
      const tx = db.transaction(CONVERSATIONS_STORE, 'readonly');
      const index = tx.objectStore(CONVERSATIONS_STORE).index('scopeKey');
      const request = index.getAll(IDBKeyRange.only(scope));
      request.onsuccess = () => {
        const rows =
          (request.result as Array<AssistantConversationRecord & { storageKey?: string }>) ?? [];
        resolve(
          rows.map(({ storageKey: _storageKey, ...rest }) => rest as AssistantConversationRecord),
        );
      };
      request.onerror = () => reject(request.error ?? new Error('读取本地会话失败'));
    });
    records.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    return reconcileInterruptedConversations(records);
  }

  async saveConversation(record: AssistantConversationRecord): Promise<AssistantStorageSaveResult> {
    try {
      const db = await this.openDb();
      const storageKey = conversationRecordKey(record.accountId, record.projectId, record.id);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(CONVERSATIONS_STORE, 'readwrite');
        tx.objectStore(CONVERSATIONS_STORE).put({ ...record, storageKey });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('写入本地会话失败'));
        tx.onabort = () => reject(tx.error ?? new Error('写入本地会话被中止'));
      });
      return { ok: true };
    } catch (error) {
      return formatWriteError(error);
    }
  }

  async deleteConversation(
    accountId: string,
    projectId: string,
    conversationId: string,
  ): Promise<void> {
    const db = await this.openDb();
    const storageKey = conversationRecordKey(accountId, projectId, conversationId);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CONVERSATIONS_STORE, 'readwrite');
      tx.objectStore(CONVERSATIONS_STORE).delete(storageKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('删除本地会话失败'));
    });
  }

  async searchConversations(
    accountId: string,
    projectId: string,
    query: string,
  ): Promise<AssistantConversationRecord[]> {
    const normalized = query.trim().toLowerCase();
    const list = await this.listConversations(accountId, projectId);
    return list.filter((record) => matchesSearch(record, normalized));
  }

  async getLastModelSelection(
    accountId: string,
    projectId: string,
  ): Promise<CanvasAssistantModelSelection | undefined> {
    const db = await this.openDb();
    const scopeKey = assistantScopeKey(accountId, projectId);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(PREFERENCES_STORE, 'readonly');
      const request = tx.objectStore(PREFERENCES_STORE).get(scopeKey);
      request.onsuccess = () => {
        const row = request.result as { selection?: CanvasAssistantModelSelection } | undefined;
        resolve(row?.selection);
      };
      request.onerror = () => reject(request.error ?? new Error('读取模型偏好失败'));
    });
  }

  async saveLastModelSelection(
    accountId: string,
    projectId: string,
    selection: CanvasAssistantModelSelection,
  ): Promise<AssistantStorageSaveResult> {
    try {
      const db = await this.openDb();
      const scopeKey = assistantScopeKey(accountId, projectId);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(PREFERENCES_STORE, 'readwrite');
        tx.objectStore(PREFERENCES_STORE).put({ scopeKey, selection });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('写入模型偏好失败'));
        tx.onabort = () => reject(tx.error ?? new Error('写入模型偏好被中止'));
      });
      return { ok: true };
    } catch (error) {
      return formatWriteError(error);
    }
  }
}

/** 创建默认本地会话存储；浏览器缺少 IndexedDB 时回退到内存实现。 */
export function createAssistantStorage(): AssistantStorage {
  if (typeof window !== 'undefined' && 'indexedDB' in window && window.indexedDB) {
    return new IndexedDbAssistantStorage();
  }
  return new MemoryAssistantStorage();
}
