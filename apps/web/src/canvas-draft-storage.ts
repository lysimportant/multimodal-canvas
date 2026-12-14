const DATABASE = 'multimodal-canvas-drafts';
const STORE = 'drafts';
let connection: Promise<IDBDatabase> | undefined;

/** 复用已打开的连接，让同一页面的事务按调用顺序排队，包括切项目和 pagehide。 */
function openDatabase(): Promise<IDBDatabase> {
  if (connection) return connection;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('请关闭其他画布标签页后重试'));
    request.onsuccess = () => {
      const db = request.result;
      if (opening !== connection) {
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

/** 单次 put 成功不等于事务完成；备份正文与指针必须一起提交或一起回滚。 */
async function transact(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => void,
): Promise<void> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('本地草稿事务已中止'));
    try {
      run(tx.objectStore(STORE));
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

/** 只迁移本次打开的用户/项目。原文回读一致并提交后，才释放未被其他标签改写的旧键。 */
export async function readCanvasDraft(key: string): Promise<string | null> {
  if (typeof indexedDB === 'undefined') return localStorage.getItem(key);
  let legacy: string | null = null;
  try {
    legacy = localStorage.getItem(key);
  } catch {
    // 浏览器可能单独限制 Web Storage，仍可读取 IndexedDB。
  }
  let value: string | undefined;
  let migrating = false;
  try {
    await transact(legacy === null ? 'readonly' : 'readwrite', (store) => {
      const request = store.get(key);
      request.onsuccess = () => {
        value = request.result;
        if (value !== undefined || legacy === null) return;
        migrating = true;
        store.add(legacy, key);
        const verify = store.get(key);
        verify.onsuccess = () => {
          value = verify.result;
          if (value !== legacy) store.transaction.abort();
        };
      };
    });
  } catch (error) {
    // 已确认库中没有新稿时，即使迁移因磁盘配额失败也能恢复旧稿。
    if (migrating) return legacy;
    throw error;
  }
  if (value !== undefined && typeof value !== 'string') throw new Error('草稿格式无效');
  if (legacy !== null && value === legacy) {
    try {
      if (localStorage.getItem(key) === legacy) localStorage.removeItem(key);
    } catch {
      // 新副本已经提交，清理失败时保留旧副本。
    }
  }
  return value ?? null;
}

export function writeCanvasDraft(key: string, encoded: string): Promise<void> {
  if (typeof indexedDB === 'undefined') {
    localStorage.setItem(key, encoded);
    return Promise.resolve();
  }
  return transact('readwrite', (store) => store.put(encoded, key));
}

export async function backupCanvasDraft(key: string, encoded: string): Promise<void> {
  const pointer = key + ':conflict-backup';
  const backupKey = pointer + ':' + crypto.randomUUID();
  if (typeof indexedDB === 'undefined') {
    localStorage.setItem(backupKey, encoded);
    localStorage.setItem(pointer, backupKey);
    return;
  }
  await transact('readwrite', (store) => {
    store.add(encoded, backupKey);
    store.put(backupKey, pointer);
  });
}
