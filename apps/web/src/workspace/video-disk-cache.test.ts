import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDiskVideos,
  getDiskVideoCacheStats,
  MAX_DISK_VIDEO_BYTES,
  prepareDiskVideoCache,
  readDiskVideo,
  touchDiskVideo,
  writeDiskVideo,
} from './video-disk-cache';

type Value = Blob | { key: string; size: number; recency: number; expiresAt?: number };
type Records = Map<string, Map<string, Value>>;
type FakeRequest = {
  result?: unknown;
  error?: unknown;
  onerror?: () => void;
  onsuccess?: () => void;
  onupgradeneeded?: () => void;
};

/** 为单元测试模拟事务提交、回滚和配额。浏览器所用 IndexedDB 由集成测试验证。 */
function fakeIndexedDB() {
  const records: Records = new Map([['other', new Map([['untouched', new Blob(['fixture'])]])]]);
  let previous = Promise.resolve();
  let quota = Infinity;
  let initialized = false;
  let clearFailure: Error | undefined;
  const putBlob = vi.fn();
  const database = {
    onclose: () => {},
    close() {},
    createObjectStore(name: string) {
      records.set(name, new Map());
      return { createIndex() {} };
    },
    transaction(names: string[], mode: IDBTransactionMode) {
      let snapshot: Records;
      let queued = 0;
      let ended = false;
      let finished!: () => void;
      const ready = previous.then(() => {
        snapshot = new Map(names.map((name) => [name, new Map(records.get(name))]));
      });
      const finishedTransaction = new Promise<void>((resolve) => (finished = resolve));
      previous = ready.then(() => finishedTransaction);

      function enqueue(run: () => unknown): FakeRequest {
        const request: FakeRequest = {};
        queued++;
        void ready.then(() => {
          if (ended) return;
          try {
            request.result = run();
            request.onsuccess?.();
          } catch (error) {
            request.error = error;
            transaction.onerror?.({ target: request });
            transaction.abort();
          }
          queued--;
          complete();
        });
        return request;
      }

      function complete() {
        if (ended || queued) return;
        ended = true;
        if (mode === 'readwrite') {
          for (const [name, values] of snapshot) records.set(name, values);
        }
        transaction.oncomplete?.();
        finished();
      }

      const transaction = {
        onabort: undefined as (() => void) | undefined,
        oncomplete: undefined as (() => void) | undefined,
        onerror: undefined as ((event: { target: FakeRequest }) => void) | undefined,
        abort() {
          if (ended) return;
          ended = true;
          queueMicrotask(() => {
            transaction.onabort?.();
            finished();
          });
        },
        objectStore(name: string) {
          const values = () => snapshot.get(name)!;
          return {
            get: (key: string) => enqueue(() => values().get(key)),
            getAll: () => enqueue(() => [...values().values()]),
            delete: (key: string) => enqueue(() => values().delete(key)),
            clear: () =>
              enqueue(() => {
                if (name === 'videos' && clearFailure) throw clearFailure;
                values().clear();
              }),
            index: () => ({
              openKeyCursor: () =>
                enqueue(() => {
                  const recencies = [...values().values()].map((entry) => {
                    if (entry instanceof Blob) throw new Error('Unexpected value in metadata');
                    return entry.recency;
                  });
                  return recencies.length ? { key: Math.max(...recencies) } : null;
                }),
            }),
            put: (value: Value, key?: string) =>
              enqueue(() => {
                if (value instanceof Blob) {
                  putBlob(key);
                  values().set(key!, value);
                  const size = [...values().values()].reduce(
                    (sum, stored) => sum + (stored instanceof Blob ? stored.size : 0),
                    0,
                  );
                  if (size > quota) throw new DOMException('fixture quota', 'QuotaExceededError');
                } else {
                  values().set(value.key, value);
                }
              }),
          };
        },
      };
      void ready.then(complete);
      return transaction;
    },
  };

  return {
    records,
    database,
    putBlob,
    failClear(error: Error) {
      clearFailure = error;
    },
    setQuota(bytes: number) {
      quota = bytes;
    },
    open: vi.fn(() => {
      const request: FakeRequest = { result: database };
      queueMicrotask(() => {
        if (!initialized) {
          initialized = true;
          request.onupgradeneeded?.();
        }
        request.onsuccess?.();
      });
      return request;
    }),
  };
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

function sizedBlob(size: number): Blob {
  // 模拟媒体大小，避免测试为总容量边界实际分配 GiB 级内存。
  return Object.defineProperty(new Blob(['fixture'], { type: 'video/mp4' }), 'size', {
    value: size,
  });
}

describe('固定版本视频磁盘缓存', () => {
  let idb: ReturnType<typeof fakeIndexedDB>;
  const signal = () => new AbortController().signal;

  beforeEach(() => {
    idb = fakeIndexedDB();
    vi.stubGlobal('indexedDB', idb);
    vi.stubGlobal('crypto', webcrypto);
    vi.stubGlobal('navigator', { userAgent: 'Desktop Fixture' });
  });

  afterEach(() => {
    idb.database.onclose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('保留完整视频，只存摘要键，并隔离账号与版本', async () => {
    const video = new Blob(['synthetic original'], { type: 'video/mp4' });
    const key = 'synthetic-account:fixture-v1';
    await writeDiskVideo(key, video, signal());

    expect(await readDiskVideo(key, signal())).toBe(video);
    expect(await readDiskVideo('another-account:fixture-v1', signal())).toBeUndefined();
    expect(await readDiskVideo('synthetic-account:fixture-v2', signal())).toBeUndefined();
    expect([...idb.records.get('videos')!.keys()]).toEqual([
      expect.stringMatching(/^[a-f0-9]{64}$/),
    ]);
  });

  it('并发写入遵循移动端 2 GiB 上限，优先淘汰最久未用的原件', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Android Fixture' });
    const each = sizedBlob(512 * MiB);
    const oldest = 'oldest';
    await writeDiskVideo(oldest, each, signal());
    await writeDiskVideo('second', each, signal());
    await Promise.all([
      writeDiskVideo('third', each, signal()),
      writeDiskVideo('fourth', each, signal()),
    ]);

    await readDiskVideo(oldest, signal());
    await writeDiskVideo('fifth', each, signal());

    expect(await readDiskVideo('second', signal())).toBeUndefined();
    expect(await readDiskVideo(oldest, signal())).toBe(each);
    expect(await readDiskVideo('fifth', signal())).toBe(each);
    expect(idb.records.get('videos')?.size).toBe(4);
  });

  it('单文件超出 512 MiB 或内容为空时跳过存储', async () => {
    expect(MAX_DISK_VIDEO_BYTES).toBe(512 * MiB);
    await writeDiskVideo('large', sizedBlob(512 * MiB + 1), signal());
    await writeDiskVideo('empty', new Blob(), signal());

    expect(idb.open).not.toHaveBeenCalled();
  });

  it('新写完整原画没有时间期限，超过旧 12 小时后仍可复用', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const video = sizedBlob(3);
    await writeDiskVideo('fixture', video, signal());

    now.mockReturnValue(1000 + 30 * 24 * 60 * 60 * 1000);
    expect(await readDiskVideo('fixture', signal())).toBe(video);
    expect([...idb.records.get('metadata')!.values()][0]).not.toHaveProperty('expiresAt');
    expect(idb.records.get('videos')?.size).toBe(1);
  });

  it('内存重播刷新淘汰顺序，事务只访问缓存元数据', async () => {
    vi.stubGlobal('navigator', { userAgentData: { mobile: true } });
    const each = sizedBlob(512 * MiB);
    for (const key of ['first', 'second', 'third', 'fourth']) {
      await writeDiskVideo(key, each, signal());
    }
    const transact = vi.spyOn(idb.database, 'transaction');

    await touchDiskVideo('first', signal());

    expect(transact).toHaveBeenCalledExactlyOnceWith(['metadata'], 'readwrite');
    await writeDiskVideo('fifth', each, signal());
    expect(await readDiskVideo('first', signal())).toBe(each);
    expect(await readDiskVideo('second', signal())).toBeUndefined();
  });

  it('内存重播不延长有效期，过期、缺失或取消的记录保持原状', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    await writeDiskVideo('fixture', sizedBlob(3), signal());
    const metadata = idb.records.get('metadata')!;
    const original = [...metadata.values()][0];
    if (original instanceof Blob) throw new Error('Unexpected value in metadata');
    metadata.set(original.key, { ...original, expiresAt: 1000 + 12 * 60 * 60 * 1000 });

    now.mockReturnValue(1000 + 11 * 60 * 60 * 1000);
    await touchDiskVideo('fixture', signal());
    const touched = [...idb.records.get('metadata')!.values()][0];
    expect(touched).toMatchObject({ recency: 2 });
    expect(touched).toMatchObject({ expiresAt: 1000 + 12 * 60 * 60 * 1000 });
    expect(touched).not.toBe(original);

    await touchDiskVideo('fixture', AbortSignal.abort());
    await touchDiskVideo('missing', signal());
    now.mockReturnValue(1000 + 12 * 60 * 60 * 1000);
    await touchDiskVideo('fixture', signal());

    expect([...idb.records.get('metadata')!.values()]).toEqual([touched]);
    expect(await readDiskVideo('fixture', signal())).toBeUndefined();
    expect(idb.records.get('videos')?.size).toBe(0);
  });

  it('旧记录重新写入完整原画后采用新保留策略', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const blob = sizedBlob(3);
    await writeDiskVideo('fixture', blob, signal());
    const metadata = idb.records.get('metadata')!;
    const original = [...metadata.values()][0];
    if (original instanceof Blob) throw new Error('Unexpected value in metadata');
    metadata.set(original.key, { ...original, expiresAt: 2000 });
    await writeDiskVideo('fixture', blob, signal());

    now.mockReturnValue(2000);
    expect(await readDiskVideo('fixture', signal())).toBe(blob);
    expect([...idb.records.get('metadata')!.values()][0]).not.toHaveProperty('expiresAt');
  });

  it('桌面总容量最多 10 GiB，统计只读元数据', async () => {
    const each = sizedBlob(512 * MiB);
    for (let index = 0; index < 21; index++) {
      await writeDiskVideo(`video-${index}`, each, signal());
    }
    const transact = vi.spyOn(idb.database, 'transaction');

    await expect(getDiskVideoCacheStats()).resolves.toEqual({ bytes: 10 * GiB, limit: 10 * GiB });
    expect(transact).toHaveBeenCalledExactlyOnceWith(['metadata'], 'readonly');
    expect(await readDiskVideo('video-0', signal())).toBeUndefined();
    expect(await readDiskVideo('video-20', signal())).toBe(each);
  });

  it('动态配额扣除同源其他占用和预留，优先淘汰未使用的视频', async () => {
    const estimate = vi.fn().mockResolvedValue({ quota: 2 * GiB, usage: 1400 * MiB });
    const each = sizedBlob(512 * MiB);
    await writeDiskVideo('least-recent', each, signal());
    await writeDiskVideo('recent', each, signal());
    vi.stubGlobal('navigator', { userAgent: 'Desktop Fixture', storage: { estimate } });

    await writeDiskVideo('incoming', each, signal());

    expect(await readDiskVideo('least-recent', signal())).toBeUndefined();
    expect(await readDiskVideo('recent', signal())).toBe(each);
    expect(await readDiskVideo('incoming', signal())).toBe(each);
    await expect(getDiskVideoCacheStats()).resolves.toEqual({
      bytes: GiB,
      limit: Math.floor((2048 - (1400 - 1024) - 204.8) * MiB),
    });
  });

  it('剩余预算小于单片时跳过写入，容量估算失败时回退设备上限', async () => {
    const estimate = vi
      .fn()
      .mockResolvedValueOnce({ quota: 1024 * MiB, usage: 800 * MiB })
      .mockRejectedValue(new Error('Fixture estimate unavailable'));
    vi.stubGlobal('navigator', { userAgent: 'Mobile Fixture', storage: { estimate } });
    await writeDiskVideo('limited', sizedBlob(160 * MiB), signal());
    expect(idb.putBlob).not.toHaveBeenCalled();

    const blob = sizedBlob(3);
    await writeDiskVideo('fallback', blob, signal());
    expect(await readDiskVideo('fallback', signal())).toBe(blob);
    await expect(getDiskVideoCacheStats()).resolves.toEqual({ bytes: 3, limit: 2 * GiB });
  });

  it('5 MiB 的浏览器配额按比例预留，仍可保留两份 2 MiB 原画', async () => {
    const estimate = vi.fn(async () => ({
      quota: 5 * MiB,
      usage: (idb.records.get('videos')?.size ?? 0) * 2 * MiB,
    }));
    vi.stubGlobal('navigator', { userAgent: 'Desktop Fixture', storage: { estimate } });
    const each = sizedBlob(2 * MiB);
    await writeDiskVideo('first', each, signal());
    await writeDiskVideo('second', each, signal());
    await touchDiskVideo('first', signal());

    await writeDiskVideo('third', each, signal());

    await expect(getDiskVideoCacheStats()).resolves.toEqual({ bytes: 4 * MiB, limit: 4.5 * MiB });
    expect(await readDiskVideo('first', signal())).toBe(each);
    expect(await readDiskVideo('second', signal())).toBeUndefined();
    expect(await readDiskVideo('third', signal())).toBe(each);
  });

  it('预热连接不读取账号或媒体，并与后续操作复用一次连接', async () => {
    const transact = vi.spyOn(idb.database, 'transaction');
    vi.stubGlobal('crypto', undefined);

    prepareDiskVideoCache();
    prepareDiskVideoCache();
    await Promise.resolve();

    expect(idb.open).toHaveBeenCalledExactlyOnceWith('multimodal-canvas-video-cache', 1);
    expect(transact).not.toHaveBeenCalled();
    vi.stubGlobal('crypto', webcrypto);
    await writeDiskVideo('fixture', sizedBlob(3), signal());
    prepareDiskVideoCache();
    expect(idb.open).toHaveBeenCalledOnce();
  });

  it('预热连接失败后允许正常打开缓存', async () => {
    idb.open.mockImplementationOnce(() => {
      const request: FakeRequest = {};
      queueMicrotask(() => request.onerror?.());
      return request;
    });
    expect(prepareDiskVideoCache()).toBeUndefined();
    const blob = sizedBlob(3);

    await writeDiskVideo('fixture', blob, signal());

    expect(await readDiskVideo('fixture', signal())).toBe(blob);
    expect(idb.open).toHaveBeenCalledTimes(2);
  });

  it('配额失败先提交一次最久未用条目的清理，再重试写入', async () => {
    idb.setQuota(8);
    await writeDiskVideo('least-recent', sizedBlob(4), signal());
    await writeDiskVideo('recent', sizedBlob(4), signal());
    idb.putBlob.mockClear();

    await writeDiskVideo('incoming', sizedBlob(4), signal());

    expect(idb.putBlob).toHaveBeenCalledTimes(2);
    expect(await readDiskVideo('least-recent', signal())).toBeUndefined();
    expect(await readDiskVideo('recent', signal())).toBeInstanceOf(Blob);
    expect(await readDiskVideo('incoming', signal())).toBeInstanceOf(Blob);
    expect(idb.records.get('other')?.has('untouched')).toBe(true);
  });

  it('配额仍不足时放弃写入', async () => {
    idb.setQuota(1);
    await writeDiskVideo('old', sizedBlob(1), signal());
    idb.putBlob.mockClear();

    await expect(writeDiskVideo('incoming', sizedBlob(2), signal())).resolves.toBeUndefined();

    expect(idb.putBlob).toHaveBeenCalledTimes(2);
    expect(await readDiskVideo('incoming', signal())).toBeUndefined();
  });

  it('取消已发出的写事务，原件不会进入缓存', async () => {
    const abort = new AbortController();
    idb.putBlob.mockImplementationOnce(() => abort.abort());
    await writeDiskVideo('canceled', sizedBlob(3), abort.signal);

    expect(idb.putBlob).toHaveBeenCalledOnce();
    expect(await readDiskVideo('canceled', signal())).toBeUndefined();
  });

  it('数据库仍在打开时取消读取，立即返回未命中', async () => {
    let opening!: (request: FakeRequest) => void;
    const requested = new Promise<FakeRequest>((resolve) => (opening = resolve));
    idb.open.mockImplementationOnce(() => {
      const request: FakeRequest = {};
      opening(request);
      return request;
    });
    const abort = new AbortController();
    const read = readDiskVideo('fixture', abort.signal);
    const pending = await requested;

    abort.abort();

    try {
      await expect(read).resolves.toBeUndefined();
    } finally {
      pending.onerror?.();
    }
  });

  it('预先取消和存储不可用均安全降级', async () => {
    const aborted = AbortSignal.abort();
    await writeDiskVideo('canceled', sizedBlob(3), aborted);
    expect(await readDiskVideo('canceled', aborted)).toBeUndefined();
    expect(idb.open).not.toHaveBeenCalled();

    vi.stubGlobal('indexedDB', undefined);
    expect(prepareDiskVideoCache()).toBeUndefined();
    await expect(writeDiskVideo('fixture', sizedBlob(3), signal())).resolves.toBeUndefined();
    await expect(touchDiskVideo('fixture', signal())).resolves.toBeUndefined();
    expect(await readDiskVideo('fixture', signal())).toBeUndefined();
    await expect(getDiskVideoCacheStats()).resolves.toBeUndefined();
    await expect(clearDiskVideos()).resolves.toBe(false);
  });

  it('清空取消既有写入，后续写入正常，其他存储记录保留', async () => {
    await writeDiskVideo('cached', sizedBlob(3), signal());
    const oldWrite = writeDiskVideo('queued', sizedBlob(3), signal());
    const clear = clearDiskVideos();
    const newWrite = writeDiskVideo('new', sizedBlob(3), signal());
    const [, cleared] = await Promise.all([oldWrite, clear, newWrite]);

    expect(cleared).toBe(true);
    expect(await readDiskVideo('cached', signal())).toBeUndefined();
    expect(await readDiskVideo('queued', signal())).toBeUndefined();
    expect(await readDiskVideo('new', signal())).toBeInstanceOf(Blob);
    expect(idb.records.get('other')?.has('untouched')).toBe(true);
  });

  it('清理事务失败返回 false 并保留原缓存', async () => {
    const blob = sizedBlob(3);
    await writeDiskVideo('fixture', blob, signal());
    idb.failClear(new Error('Fixture clear failure'));

    await expect(clearDiskVideos()).resolves.toBe(false);
    expect(await readDiskVideo('fixture', signal())).toBe(blob);
  });
});
