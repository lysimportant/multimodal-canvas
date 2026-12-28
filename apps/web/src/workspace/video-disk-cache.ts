const DATABASE = 'multimodal-canvas-video-cache';
const METADATA = 'metadata';
const VIDEOS = 'videos';
const RECENCY = 'recent';
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
export const MAX_DISK_VIDEO_BYTES = 512 * MIB;
const OPEN_TIMEOUT_MS = 1_500;

type VideoMetadata = { key: string; size: number; expiresAt?: number; recency: number };
type CacheBudget = { limit: number; quota?: number; usage?: number };
type CacheStats = { bytes: number; limit: number };

let connection: Promise<IDBDatabase> | undefined;
let currentCache = new AbortController();
let clearing: Promise<boolean> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (connection) return connection;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    const timeout = setTimeout(() => reject(new Error('无法打开本地视频缓存')), OPEN_TIMEOUT_MS);
    request.onupgradeneeded = () => {
      const metadata = request.result.createObjectStore(METADATA, { keyPath: 'key' });
      metadata.createIndex(RECENCY, 'recency');
      request.result.createObjectStore(VIDEOS);
    };
    request.onerror = request.onblocked = () => {
      clearTimeout(timeout);
      reject(new Error('无法打开本地视频缓存'));
    };
    request.onsuccess = () => {
      clearTimeout(timeout);
      const db = request.result;
      if (connection !== opening) {
        db.close();
        return;
      }
      db.onversionchange = db.onclose = () => {
        if (connection === opening) connection = undefined;
        db.close();
      };
      resolve(db);
    };
  });
  connection = opening;
  void opening.catch(() => {
    if (connection === opening) connection = undefined;
  });
  return opening;
}

/** 预热连接，供后续读写复用。存储不可用时由读写继续按原路径降级。 */
export function prepareDiskVideoCache(): void {
  if (!connection) void openDatabase().catch(() => undefined);
}

type CacheTransaction<Result> = {
  metadata: IDBObjectStore;
  videos: () => IDBObjectStore;
  read: <Value>(request: IDBRequest<Value>, callback: (value: Value) => void) => void;
  result: (value: Result) => void;
};

/** 读、刷新与淘汰共用一个事务范围。只在提交后返回内容或写入结果。 */
function transact<Result = void>(
  db: IDBDatabase,
  signal: AbortSignal | undefined,
  run: (stores: CacheTransaction<Result>) => void,
  scope = [METADATA, VIDEOS],
  mode: IDBTransactionMode = 'readwrite',
): Promise<Result | undefined> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const transaction = db.transaction(scope, mode);
    let result: Result | undefined;
    let failure: unknown;
    const abort = () => {
      try {
        transaction.abort();
      } catch {
        // 提交结束时可能已无法中止，完成回调仍会检查取消信号。
      }
    };
    const runSafely = (callback: () => void) => {
      try {
        callback();
      } catch (error) {
        failure = error;
        abort();
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    transaction.oncomplete = () => {
      signal?.removeEventListener('abort', abort);
      resolve(signal?.aborted ? undefined : result);
    };
    transaction.onerror = (event) => {
      failure ??= (event.target as IDBRequest | null)?.error;
    };
    transaction.onabort = () => {
      signal?.removeEventListener('abort', abort);
      reject(failure ?? transaction.error ?? signal?.reason);
    };
    runSafely(() =>
      run({
        metadata: transaction.objectStore(METADATA),
        videos: () => transaction.objectStore(VIDEOS),
        read: (request, callback) => {
          request.onsuccess = () => runSafely(() => callback(request.result));
        },
        result: (value) => (result = value),
      }),
    );
  });
}

async function cacheBudget(): Promise<CacheBudget> {
  const device = navigator as Navigator & { userAgentData?: { mobile?: boolean } };
  const mobile =
    device.userAgentData?.mobile ||
    /Android|iPhone|iPad|iPod|Mobile/i.test(device.userAgent) ||
    (/Macintosh/i.test(device.userAgent) && device.maxTouchPoints > 1);
  const limit = (mobile ? 2 : 10) * GIB;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const estimate = device.storage?.estimate?.();
    if (!estimate) return { limit };
    const { quota, usage } = await Promise.race([
      estimate,
      new Promise<StorageEstimate>((resolve) => {
        timeout = setTimeout(() => resolve({}), OPEN_TIMEOUT_MS);
      }),
    ]);
    return { limit, quota, usage };
  } catch {
    return { limit };
  } finally {
    clearTimeout(timeout);
  }
}

/** 给同源草稿等数据留出空间。浏览器拒绝实际写入时仍由配额重试兜底。 */
function storageLimit({ limit, quota, usage }: CacheBudget, videoBytes: number): number {
  if (quota === undefined || !Number.isFinite(quota) || quota < 0) return limit;
  const otherBytes =
    usage !== undefined && Number.isFinite(usage) ? Math.max(0, usage - videoBytes) : 0;
  const reserved = Math.min(GIB, quota / 10);
  return Math.floor(Math.max(0, Math.min(limit, quota - otherBytes - reserved)));
}

function expired(entry: VideoMetadata, now: number): boolean {
  return entry.expiresAt !== undefined && entry.expiresAt <= now;
}

function countBytes(entries: VideoMetadata[]): number {
  return entries.reduce((total, entry) => total + entry.size, 0);
}

/** 汇总整个本地缓存的磁盘占用，包括尚未清除的旧期限记录。 */
export async function getDiskVideoCacheStats(): Promise<CacheStats | undefined> {
  try {
    await clearing;
    const [db, budget] = await Promise.all([openDatabase(), cacheBudget()]);
    return await transact<CacheStats>(
      db,
      undefined,
      (stores) => {
        stores.read(stores.metadata.getAll(), (entries: VideoMetadata[]) => {
          const bytes = countBytes(entries);
          stores.result({ bytes, limit: storageLimit(budget, bytes) });
        });
      },
      [METADATA],
      'readonly',
    );
  } catch {
    return undefined;
  }
}

/** 调用方在取用前检查固定版本和授权。磁盘只记录键的摘要。 */
async function diskKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function remove(stores: Pick<CacheTransaction<unknown>, 'metadata' | 'videos'>, key: string) {
  stores.metadata.delete(key);
  stores.videos().delete(key);
}

/** 事务内分配使用顺序，多个标签同毫秒访问也有确定的淘汰次序。 */
function markUsed<Result>(stores: CacheTransaction<Result>, entry: Omit<VideoMetadata, 'recency'>) {
  const newest = stores.metadata.index(RECENCY).openKeyCursor(null, 'prev');
  stores.read(newest, (cursor) => {
    const recency = cursor ? Number(cursor.key) + 1 : 1;
    stores.metadata.put({ ...entry, recency });
  });
}

async function useCache<Result>(
  key: string,
  signal: AbortSignal,
  run: (db: IDBDatabase, id: string, active: AbortSignal) => Promise<Result>,
): Promise<Result | undefined> {
  try {
    const active = AbortSignal.any([signal, currentCache.signal]);
    active.throwIfAborted();
    let stopped!: () => void;
    const canceled = new Promise<undefined>((resolve) => {
      stopped = () => resolve(undefined);
      active.addEventListener('abort', stopped, { once: true });
    });
    const operation = async () => {
      await clearing;
      active.throwIfAborted();
      const id = await diskKey(key);
      active.throwIfAborted();
      const db = await openDatabase();
      active.throwIfAborted();
      return run(db, id, active);
    };
    try {
      return await Promise.race([canceled, operation()]);
    } finally {
      active.removeEventListener('abort', stopped);
    }
  } catch {
    // IndexedDB 关闭、容量不足或操作取消均不影响视频播放。
    return undefined;
  }
}

export function readDiskVideo(key: string, signal: AbortSignal): Promise<Blob | undefined> {
  return useCache(key, signal, (db, id, active) =>
    transact<Blob>(db, active, (stores) => {
      stores.read(stores.metadata.get(id), (entry: VideoMetadata | undefined) => {
        if (!entry) return;
        if (expired(entry, Date.now())) {
          remove(stores, id);
          return;
        }
        stores.read(stores.videos().get(id), (blob: Blob | undefined) => {
          if (!(blob instanceof Blob) || blob.size !== entry.size || expired(entry, Date.now())) {
            remove(stores, id);
            return;
          }
          markUsed(stores, entry);
          stores.result(blob);
        });
      });
    }),
  );
}

/** 播放已在内存中的视频时，仅更新磁盘记录的使用顺序。 */
export async function touchDiskVideo(key: string, signal: AbortSignal): Promise<void> {
  await useCache(key, signal, (db, id, active) =>
    transact(
      db,
      active,
      (stores) => {
        stores.read(stores.metadata.get(id), (entry: VideoMetadata | undefined) => {
          if (entry && !expired(entry, Date.now())) markUsed(stores, entry);
        });
      },
      [METADATA],
    ),
  );
}

export async function writeDiskVideo(key: string, blob: Blob, signal: AbortSignal): Promise<void> {
  if (!blob.size || blob.size > MAX_DISK_VIDEO_BYTES) return;
  await useCache(key, signal, async (db, id, active) => {
    const write = (budget: CacheBudget) =>
      transact(db, active, (stores) => {
        stores.read(stores.metadata.getAll(), (entries: VideoMetadata[]) => {
          const now = Date.now();
          const limit = storageLimit(budget, countBytes(entries));
          let used = blob.size;
          const candidates: VideoMetadata[] = [];
          for (const entry of entries) {
            if (expired(entry, now)) remove(stores, entry.key);
            else if (entry.key !== id) {
              used += entry.size;
              candidates.push(entry);
            }
          }
          if (blob.size > limit) return;
          for (const entry of candidates.sort(byRecentUse)) {
            if (used <= limit) break;
            remove(stores, entry.key);
            used -= entry.size;
          }
          stores.videos().put(blob, id);
          markUsed(stores, { key: id, size: blob.size });
        });
      });
    try {
      await write(await cacheBudget());
    } catch (error) {
      if (
        !error ||
        typeof error !== 'object' ||
        !('name' in error) ||
        error.name !== 'QuotaExceededError'
      )
        return;
      // 写失败会回滚原事务。先提交释放空间的事务，再尝试写入一次。
      const freed = await transact<number>(db, active, (stores) => {
        stores.read(stores.metadata.getAll(), (entries: VideoMetadata[]) => {
          const now = Date.now();
          let freedBytes = 0;
          const candidates = entries.filter((entry) => entry.key !== id);
          for (const entry of candidates) {
            if (!expired(entry, now)) continue;
            remove(stores, entry.key);
            freedBytes += entry.size;
          }
          for (const entry of candidates.sort(byRecentUse)) {
            if (freedBytes >= blob.size) break;
            if (expired(entry, now)) continue;
            remove(stores, entry.key);
            freedBytes += entry.size;
          }
          stores.result(freedBytes);
        });
      });
      if (freed) await write(await cacheBudget());
    }
  });
}

function byRecentUse(left: VideoMetadata, right: VideoMetadata): number {
  return left.recency - right.recency;
}

/** 仅清理本模块的私有记录。取消清空前处于本标签的读写。 */
export function clearDiskVideos(): Promise<boolean> {
  currentCache.abort();
  currentCache = new AbortController();
  if (clearing) return clearing;
  const pending = openDatabase()
    .then((db) =>
      transact(db, undefined, ({ metadata, videos }) => {
        metadata.clear();
        videos().clear();
      }),
    )
    .then(() => true)
    .catch(() => false)
    .finally(() => {
      clearing = undefined;
    });
  clearing = pending;
  return pending;
}
