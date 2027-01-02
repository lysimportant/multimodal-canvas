import { randomUUID } from 'node:crypto';

import { PrismaClient } from '@prisma/client';
import type { MediaType } from '@multimodal-canvas/domain';

import type { BlobStore } from './assets';

export const DIRECT_UPLOAD_TTL_MS = 45 * 60 * 1000;
/** 位置随会话持久化，开关切换不改变已签出的 PUT 目标。 */
export const LOCAL_SESSION_PREFIX = 'local-uploads';

export type UploadSessionInput = {
  name: string;
  mimeType: string;
  mediaType: Exclude<MediaType | undefined, undefined>;
  sizeBytes: number;
  sha256: string;
  tags: string[];
  ownerId?: string;
};

export type UploadSessionScope = {
  ownerId?: string;
};

export type UploadSession = UploadSessionInput & {
  local?: boolean;
  /** 仅在已授权的远端会话读取时提供。键来自数据库，不接受客户端路径。 */
  remote?: {
    contentKey: string;
    usesDatabase(client: PrismaClient): boolean;
    open?(signal: AbortSignal): ReturnType<NonNullable<BlobStore['open']>>;
    putFile?(
      path: string,
      sizeBytes: number,
      signal: AbortSignal,
      contentMD5: string,
    ): Promise<void>;
    release(signal?: AbortSignal): Promise<void>;
  };
  uploadId: string;
  createdAt: number;
  expiresAt: number;
  content?: Buffer;
};

/** Storage boundary for resumable/direct upload metadata and bytes. */
export interface UploadSessionStore {
  create(input: UploadSessionInput): Promise<UploadSession>;
  get(uploadId: string, scope?: UploadSessionScope): Promise<UploadSession | undefined>;
  putContent(uploadId: string, content: Buffer, scope?: UploadSessionScope): Promise<void>;
  getContent(uploadId: string, scope?: UploadSessionScope): Promise<Buffer | undefined>;
  delete(uploadId: string, scope?: UploadSessionScope): Promise<void>;
  /** Returns an external PUT URL when storage supports presigning. */
  getUploadUrl(uploadId: string, scope?: UploadSessionScope): Promise<string | undefined>;
  close?(): Promise<void> | void;
}

/** Volatile implementation used by tests and development without PostgreSQL. */
export class MemoryUploadSessionStore implements UploadSessionStore {
  private readonly sessions = new Map<string, UploadSession>();

  constructor(
    private readonly options: {
      now?: () => number;
      uploadUrl?: (uploadId: string) => string;
    } = {},
  ) {}

  async create(input: UploadSessionInput): Promise<UploadSession> {
    const now = this.options.now?.() ?? Date.now();
    const session: UploadSession = {
      ...input,
      tags: [...input.tags],
      uploadId: `upload_${randomUUID()}`,
      createdAt: now,
      expiresAt: now + DIRECT_UPLOAD_TTL_MS,
    };
    this.sessions.set(session.uploadId, session);
    return cloneSession(session);
  }

  async get(uploadId: string, scope: UploadSessionScope = {}): Promise<UploadSession | undefined> {
    const session = this.sessions.get(uploadId);
    return session && matchesScope(session, scope) ? cloneSession(session) : undefined;
  }

  async putContent(
    uploadId: string,
    content: Buffer,
    scope: UploadSessionScope = {},
  ): Promise<void> {
    const session = this.sessions.get(uploadId);
    if (!session || !matchesScope(session, scope)) throw new Error('upload session not found');
    session.content = Buffer.from(content);
  }

  async getContent(uploadId: string, scope: UploadSessionScope = {}): Promise<Buffer | undefined> {
    const session = this.sessions.get(uploadId);
    return session && matchesScope(session, scope) && session.content
      ? Buffer.from(session.content)
      : undefined;
  }

  async delete(uploadId: string, scope: UploadSessionScope = {}): Promise<void> {
    const session = this.sessions.get(uploadId);
    if (session && matchesScope(session, scope)) this.sessions.delete(uploadId);
  }

  async getUploadUrl(
    uploadId: string,
    scope: UploadSessionScope = {},
  ): Promise<string | undefined> {
    if (!(await this.get(uploadId, scope))) return undefined;
    return this.options.uploadUrl?.(uploadId);
  }

  close(): void {
    this.sessions.clear();
  }
}

export type PrismaUploadSessionStoreOptions = {
  blobStore: BlobStore;
  localStore?: BlobStore;
  localFirst?: boolean;
  keyPrefix?: string;
  uploadUrlForKey?: (contentKey: string, session: UploadSession) => Promise<string>;
  now?: () => number;
};

/** PostgreSQL-backed upload metadata with bytes stored behind BlobStore. */
export class PrismaUploadSessionStore implements UploadSessionStore {
  private readonly keyPrefix: string;
  private readonly now: () => number;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly options: PrismaUploadSessionStoreOptions,
  ) {
    if (options.localFirst && (!options.localStore || options.uploadUrlForKey)) {
      throw new Error('local uploads require a local store and proxy mode');
    }
    this.keyPrefix = options.localFirst
      ? LOCAL_SESSION_PREFIX
      : trimPrefix(options.keyPrefix ?? 'uploads');
    this.now = options.now ?? Date.now;
  }

  private store(key: string): BlobStore {
    if (!key.startsWith(`${LOCAL_SESSION_PREFIX}/`)) return this.options.blobStore;
    if (!this.options.localStore) throw new Error('local upload volume unavailable');
    return this.options.localStore;
  }

  /** 预签名直传和本地归档继续使用各自的完成协议。 */
  get supportsInlineCompletion(): boolean {
    return (
      !this.options.localFirst && !this.options.uploadUrlForKey && !!this.options.blobStore.putFile
    );
  }

  usesDatabase(client: PrismaClient): boolean {
    return client === this.prisma;
  }

  async create(input: UploadSessionInput): Promise<UploadSession> {
    const createdAt = new Date(this.now());
    const expiresAt = new Date(createdAt.getTime() + DIRECT_UPLOAD_TTL_MS);
    const uploadId = `upload_${randomUUID()}`;
    const contentKey = `${this.keyPrefix}/${uploadId}`;
    const row = await this.prisma.uploadSession.create({
      data: {
        uploadId,
        name: input.name,
        mimeType: input.mimeType,
        mediaType: input.mediaType.toUpperCase() as 'TEXT' | 'IMAGE' | 'AUDIO' | 'VIDEO',
        sizeBytes: BigInt(input.sizeBytes),
        sha256: input.sha256,
        tags: [...input.tags],
        ...(input.ownerId ? { ownerId: input.ownerId } : {}),
        contentKey,
        createdAt,
        expiresAt,
      },
    });
    return mapRow(row);
  }

  async get(uploadId: string, scope: UploadSessionScope = {}): Promise<UploadSession | undefined> {
    const row = await this.prisma.uploadSession.findFirst({
      where: { uploadId, ...scopeWhere(scope) },
    });
    if (!row) return undefined;
    const session = mapRow(row);
    if (!session.local) {
      const { contentKey } = row;
      const { blobStore } = this.options;
      session.remote = {
        contentKey,
        usesDatabase: (client) => this.usesDatabase(client),
        ...(blobStore.open
          ? {
              open: (signal: AbortSignal) =>
                blobStore.open!(contentKey, undefined, undefined, signal),
            }
          : {}),
        ...(blobStore.putFile
          ? {
              putFile: async (
                path: string,
                sizeBytes: number,
                signal: AbortSignal,
                contentMD5: string,
              ) => {
                // 接收请求体期间，另一个实例可能已经完成了同一会话。不要跨网络持有事务。
                const active = () =>
                  this.prisma.uploadSession.findFirst({
                    where: { uploadId, ownerId: row.ownerId, contentKey, sha256: row.sha256 },
                    select: { uploadId: true },
                  });
                const conflict = () =>
                  Object.assign(new Error('upload session already consumed'), {
                    code: 'UPLOAD_CONFLICT',
                  });
                signal.throwIfAborted();
                if (!(await active())) throw conflict();
                signal.throwIfAborted();
                await blobStore.putFile!(
                  contentKey,
                  path,
                  sizeBytes,
                  undefined,
                  signal,
                  contentMD5,
                );
                // 每个会话独占一个随机暂存键，正式版本键不同。迟到的 PUT 不能复活已消费的暂存对象。
                if (!(await active())) {
                  await blobStore
                    .delete(contentKey)
                    .catch(() => console.warn('late upload staging cleanup failed'));
                  throw conflict();
                }
              },
            }
          : {}),
        release: (signal) =>
          signal ? blobStore.delete(contentKey, signal) : blobStore.delete(contentKey),
      };
    }
    return session;
  }

  async putContent(
    uploadId: string,
    content: Buffer,
    scope: UploadSessionScope = {},
  ): Promise<void> {
    const row = await this.prisma.uploadSession.findFirst({
      where: { uploadId, ...scopeWhere(scope) },
      select: { contentKey: true },
    });
    if (!row)
      throw Object.assign(new Error('upload session not found'), { code: 'UPLOAD_CONFLICT' });
    await this.store(row.contentKey).put(row.contentKey, content);
    // 缓冲的小文件也可能在写入期间被另一个 API 实例完成。
    if (this.supportsInlineCompletion && !row.contentKey.startsWith(LOCAL_SESSION_PREFIX + '/')) {
      const active = await this.prisma.uploadSession.findFirst({
        where: { uploadId, ...scopeWhere(scope), contentKey: row.contentKey },
        select: { uploadId: true },
      });
      if (!active) {
        await this.options.blobStore
          .delete(row.contentKey)
          .catch(() => console.warn('late upload staging cleanup failed'));
        throw Object.assign(new Error('upload session already consumed'), {
          code: 'UPLOAD_CONFLICT',
        });
      }
    }
  }

  async getContent(uploadId: string, scope: UploadSessionScope = {}): Promise<Buffer | undefined> {
    const row = await this.prisma.uploadSession.findFirst({
      where: { uploadId, ...scopeWhere(scope) },
      select: { contentKey: true },
    });
    return row ? this.store(row.contentKey).get(row.contentKey) : undefined;
  }

  async delete(uploadId: string, scope: UploadSessionScope = {}): Promise<void> {
    // 由数据库同时检查归属并返回刚删除的键。并发完成或清理已消费该行时保持幂等。
    const row = await this.prisma.uploadSession
      .delete({ where: { uploadId, ...scopeWhere(scope) }, select: { contentKey: true } })
      .catch((error: unknown) => {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'P2025')
          return null;
        throw error;
      });
    if (!row) return;
    await this.store(row.contentKey)
      .delete(row.contentKey)
      .catch(() => undefined);
  }

  async getUploadUrl(
    uploadId: string,
    scope: UploadSessionScope = {},
  ): Promise<string | undefined> {
    if (!this.options.uploadUrlForKey) return undefined;
    const session = await this.get(uploadId, scope);
    if (!session || session.local) return undefined;
    const row = await this.prisma.uploadSession.findUnique({
      where: { uploadId },
      select: { contentKey: true },
    });
    return row ? this.options.uploadUrlForKey(row.contentKey, session) : undefined;
  }
}

function mapRow(row: {
  contentKey: string;
  uploadId: string;
  name: string;
  mimeType: string;
  mediaType: string;
  sizeBytes: bigint;
  sha256: string;
  tags: string[];
  createdAt: Date;
  expiresAt: Date;
  ownerId?: string | null;
}): UploadSession {
  return {
    uploadId: row.uploadId,
    ...(row.contentKey.startsWith(`${LOCAL_SESSION_PREFIX}/`) ? { local: true } : {}),
    name: row.name,
    mimeType: row.mimeType,
    mediaType: row.mediaType.toLowerCase() as UploadSession['mediaType'],
    sizeBytes: Number(row.sizeBytes),
    sha256: row.sha256,
    tags: [...row.tags],
    ...(row.ownerId ? { ownerId: row.ownerId } : {}),
    createdAt: row.createdAt.getTime(),
    expiresAt: row.expiresAt.getTime(),
  };
}

function matchesScope(session: UploadSession, scope: UploadSessionScope): boolean {
  return !scope.ownerId || session.ownerId === scope.ownerId;
}

function scopeWhere(scope: UploadSessionScope): { ownerId?: string } {
  return scope.ownerId ? { ownerId: scope.ownerId } : {};
}

function cloneSession(session: UploadSession): UploadSession {
  return {
    ...session,
    tags: [...session.tags],
    ...(session.content ? { content: Buffer.from(session.content) } : {}),
  };
}

function trimPrefix(prefix: string): string {
  const normalized = prefix.replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized.split('/').some((part) => part === '..')) {
    throw new Error('invalid upload key prefix');
  }
  return normalized;
}
