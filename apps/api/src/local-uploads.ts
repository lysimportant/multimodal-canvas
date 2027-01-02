import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, mkdir, open, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { FileSystemBlobStore, type BlobStore } from './assets';
import { DIRECT_UPLOAD_TTL_MS, LOCAL_SESSION_PREFIX } from './upload-sessions';

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const staging = 'staging';
const pending = 'pending';
const cached = 'cached';
export const UPLOAD_CACHE_MS = 24 * 60 * 60_000;

export function localUploadConfig(env: NodeJS.ProcessEnv, proxy: boolean) {
  const root = env.UPLOAD_LOCAL_ROOT?.trim();
  const enabled = env.UPLOAD_LOCAL_FIRST ?? 'false';
  if (!['true', 'false'].includes(enabled)) throw new Error('invalid UPLOAD_LOCAL_FIRST');
  if (root && !isAbsolute(root)) throw new Error('UPLOAD_LOCAL_ROOT must be absolute');
  if (enabled === 'true' && (!root || !proxy || !env.S3_BUCKET))
    throw new Error('local uploads require UPLOAD_LOCAL_ROOT, S3_BUCKET and proxy upload mode');
  return { root, localFirst: enabled === 'true' };
}

// Linux 上同步目录项，让文件及任务在数据库提交之前持久化。Windows 无目录 fsync。
async function syncDirectory(path: string) {
  if (process.platform === 'win32') return;
  const dir = await open(path, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

/** 临时文件与目标在同一卷。重复 PUT 只替换目录项，不改写已经完成的硬链接。 */
class DurableFiles extends FileSystemBlobStore {
  constructor(
    root: string,
    private readonly temp: string,
  ) {
    super(root);
  }

  private async publish(key: string, write: (target: string) => Promise<void>) {
    const target = this.pathFor(key);
    const directory = dirname(target);
    const firstCreated = await mkdir(directory, { recursive: true, mode: 0o700 });
    await write(target);
    await syncDirectory(directory);
    if (firstCreated && process.platform !== 'win32') {
      let current = directory;
      while (current !== dirname(firstCreated) && current !== dirname(current)) {
        current = dirname(current);
        await syncDirectory(current);
      }
    }
  }

  override async put(key: string, content: Buffer) {
    const temp = join(this.temp, randomUUID());
    const file = await open(temp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(content);
        await file.sync();
      } finally {
        await file.close();
      }
      await this.publish(key, (target) => rename(temp, target));
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async retain(key: string, source: DurableFiles, sourceKey: string) {
    await this.publish(key, (target) => link(source.pathFor(sourceKey), target));
  }

  mediaSource(key: string) {
    return this.pathFor(key);
  }

  override async delete(key: string) {
    try {
      await super.delete(key);
    } catch (error) {
      // 历史 S3 派生键可能以普通文件作为父目录。
      if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
    }
  }
}

export type UploadJob = { id: string; key: string; createdAt: number };

/** 共享卷仅存手动上传。数据库仍持有原 contentKey，旧资源及生成输出继续从原存储读取。 */
export class LocalUploadVolume {
  readonly objects: DurableFiles;
  readonly sessions: DurableFiles;
  constructor(private readonly root: string) {
    const temp = join(root, staging);
    this.objects = new DurableFiles(join(root, 'objects'), temp);
    this.sessions = new DurableFiles(root, temp);
  }

  async initialize() {
    for (const name of [staging, pending, cached, LOCAL_SESSION_PREFIX, 'objects']) {
      const path = join(this.root, name);
      await mkdir(path, { recursive: true, mode: 0o700 });
      await access(path, constants.W_OK | constants.R_OK);
    }
    await syncDirectory(this.root);
  }

  readThrough(remote: BlobStore): BlobStore {
    if (!remote.open || !remote.head || !remote.exists)
      throw new Error('local upload fallback requires ranged storage');
    const local = this.objects;
    return {
      put: remote.put.bind(remote),
      delete: remote.delete.bind(remote),
      deleteBatch: remote.deleteBatch?.bind(remote),
      list: remote.list?.bind(remote),
      createPresignedGetUrl: remote.createPresignedGetUrl?.bind(remote),
      presignUsesStoredContentType: remote.presignUsesStoredContentType,
      get: async (key) => (await local.get(key)) ?? remote.get(key),
      head: async (key, signal) => {
        signal?.throwIfAborted();
        const info = await local.head(key);
        if (info) return info;
        signal?.throwIfAborted();
        return signal ? remote.head!(key, signal) : remote.head!(key);
      },
      exists: async (key) => (await local.exists(key)) || remote.exists!(key),
      open: async (key, range, size, signal) => {
        signal?.throwIfAborted();
        const stream = await (signal
          ? local.open(key, range, size, signal)
          : local.open(key, range));
        if (stream) return stream;
        signal?.throwIfAborted();
        return signal ? remote.open!(key, range, size, signal) : remote.open!(key, range, size);
      },
    };
  }

  /** 先登记任务，再保留已校验的不可变文件。后台仅处理数据库已提交的固定版本。 */
  async stage(id: string, key: string, content: Buffer, uploadId?: string) {
    await this.sessions.put(`${pending}/${id}`, Buffer.from(key));
    if (uploadId) {
      try {
        await this.objects.retain(key, this.sessions, `${LOCAL_SESSION_PREFIX}/${uploadId}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw Object.assign(new Error('upload session unavailable'), { code: 'UPLOAD_CONFLICT' });
        throw error;
      }
    } else {
      await this.objects.put(key, content);
    }
  }

  async releaseSession(uploadId: string) {
    // 已在数据库中消费，残留的硬链接由定时清理兜底。
    await this.sessions.delete(`${LOCAL_SESSION_PREFIX}/${uploadId}`).catch(() => undefined);
  }

  sessionSource(uploadId: string) {
    return this.sessions.mediaSource(`${LOCAL_SESSION_PREFIX}/${uploadId}`);
  }

  async pendingIds() {
    return (await readdir(join(this.root, pending))).filter((id) => uuid.test(id));
  }

  private async job(name: string, id: string): Promise<UploadJob | undefined> {
    const data = await this.sessions.get(name);
    if (!data) return;
    const key = data.toString();
    if (
      !key.endsWith(`/${id}/v1`) ||
      key.split('/').includes('..') ||
      key.includes('\\') ||
      isAbsolute(key)
    )
      throw new Error('invalid upload job key');
    return { id, key, createdAt: (await stat(join(this.root, name))).mtimeMs };
  }

  async load(id: string) {
    return this.job(`${pending}/${id}`, id);
  }

  async markSynced(job: UploadJob, now: number) {
    await rename(join(this.root, pending, job.id), join(this.root, cached, `${now}-${job.id}`));
    await syncDirectory(join(this.root, cached));
    await syncDirectory(join(this.root, pending));
  }

  async discard(job: UploadJob, marker = `${pending}/${job.id}`) {
    for (const suffix of [
      '',
      '.derivatives/thumbnail',
      '.derivatives/poster',
      '.derivatives/waveform',
    ]) {
      await this.objects.delete(job.key + suffix);
    }
    // 只移除这个 UUID 下已经清空的两个目录，保留任何其他版本或未知文件。
    const source = this.objects.mediaSource(job.key);
    for (const path of [source + '.derivatives', dirname(source)]) {
      await rmdir(path).catch((error) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
      });
    }
    await this.sessions.delete(marker);
  }

  /** 按资产 ID 立即清理本地原文件、派生文件、待同步/已缓存标记及已清空目录。 */
  async removeAsset(id: string, key?: string): Promise<void> {
    if (uuid.test(id)) {
      await this.sessions.delete(`${pending}/${id}`).catch(() => undefined);
      const cachedEntries = await readdir(join(this.root, cached)).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[];
        throw error;
      });
      for (const name of cachedEntries) {
        if (name.endsWith(`-${id}`)) {
          await this.sessions.delete(`${cached}/${name}`).catch(() => undefined);
        }
      }
    }
    if (!key || isAbsolute(key) || key.includes('\\') || key.split('/').includes('..')) return;
    for (const suffix of [
      '',
      '.derivatives/thumbnail',
      '.derivatives/poster',
      '.derivatives/waveform',
    ]) {
      await this.objects.delete(key + suffix).catch(() => undefined);
    }
    const source = this.objects.mediaSource(key);
    for (const path of [source + '.derivatives', dirname(source)]) {
      await rmdir(path).catch((error) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
      });
    }
  }

  /** 仅回收已核验的缓存和已过期的会话/临时文件，未同步任务不受缓存期限影响。 */
  async sweep(now: number) {
    for (const name of await readdir(join(this.root, cached))) {
      const id = name.slice(name.indexOf('-') + 1);
      const at = Number(name.split('-')[0]);
      if (!uuid.test(id) || !Number.isSafeInteger(at) || at + UPLOAD_CACHE_MS > now) continue;
      const marker = `${cached}/${name}`;
      const job = await this.job(marker, id);
      if (job) await this.discard(job, marker);
    }
    for (const folder of [staging, LOCAL_SESSION_PREFIX]) {
      for (const name of await readdir(join(this.root, folder))) {
        if (!uuid.test(folder === staging ? name : name.replace(/^upload_/, ''))) continue;
        const info = await stat(join(this.root, folder, name)).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (info && info.mtimeMs + DIRECT_UPLOAD_TTL_MS + 60_000 < now)
          await this.sessions.delete(`${folder}/${name}`);
      }
    }
  }
}
