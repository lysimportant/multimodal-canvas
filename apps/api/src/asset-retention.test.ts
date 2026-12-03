import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryAssetStore, MemoryBlobStore, PrismaAssetStore, type BlobObjectInfo } from './assets';
import { registerAssetExpiration } from './asset-expiration';
import { buildApp } from './fixtures/test-app';
import { TestAuthContext } from './fixtures/auth-session';

const legacyGeneratedAt = '2026-10-23T00:00:00.000Z';
const legacyExpiresAt = '2026-10-26T00:00:00.000Z';
const legacyMetadata = {
  source: 'run',
  runId: 'run-test',
  generated: true,
  generatedAt: legacyGeneratedAt,
  expiresAt: legacyExpiresAt,
  retentionHours: 72,
};

/** 模拟支持列举的对象存储，让孤儿回收单测不依赖真实 S3。 */
function listableBlobStore(entries: Array<[string, number, number | undefined]>) {
  const objects = new Map(
    entries.map(([key, sizeBytes, lastModifiedMs]) => [key, { sizeBytes, lastModifiedMs }]),
  );
  return {
    keys: () => objects.keys(),
    async put(key: string, content: Buffer) {
      objects.set(key, { sizeBytes: content.byteLength, lastModifiedMs: Date.now() });
    },
    async get() {
      return undefined;
    },
    async delete(key: string) {
      objects.delete(key);
    },
    async *list(prefix: string): AsyncIterable<BlobObjectInfo> {
      for (const [key, info] of objects) {
        if (!key.startsWith(prefix)) continue;
        yield {
          key,
          sizeBytes: info.sizeBytes,
          ...(info.lastModifiedMs === undefined ? {} : { lastModifiedMs: info.lastModifiedMs }),
        };
      }
    },
  };
}

describe('asset retention removal and optional orphan pruning', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps generated assets readable even when legacy expiresAt or retentionHours metadata exists', async () => {
    const auth = new TestAuthContext();
    const session = await auth.session({ email: 'retention-owner@example.com' });
    const store = new MemoryAssetStore();
    const asset = await store.create({
      name: 'generated.png',
      mediaType: 'image',
      mimeType: 'image/png',
      ownerId: session.user.id,
      content: Buffer.from('png-bytes'),
      metadata: legacyMetadata,
      derivatives: { thumbnail: { mimeType: 'image/jpeg', content: Buffer.from('thumb') } },
    });

    const app = buildApp({
      assetStore: store,
      logger: false,
      ...auth.appOptions,
    });
    await app.ready();
    try {
      const headers = { authorization: `Bearer ${session.accessToken}` };
      const read = await app.inject({
        method: 'GET',
        url: `/v1/assets/${asset.id}/content`,
        headers,
      });
      expect(read.statusCode).toBe(200);
      expect(read.rawPayload).toEqual(Buffer.from('png-bytes'));

      const version = await app.inject({
        method: 'GET',
        url: `/v1/assets/${asset.id}/versions/1/content`,
        headers,
      });
      expect(version.statusCode).toBe(200);

      const thumb = await app.inject({
        method: 'GET',
        url: `/v1/assets/${asset.id}/derivatives/thumbnail`,
        headers,
      });
      expect(thumb.statusCode).toBe(200);

      const access = await app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers,
        payload: { version: 1 },
      });
      expect(access.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('preserves full presigned URL TTL even when legacy expiresAt metadata exists in PrismaAssetStore', async () => {
    const blobStore = new MemoryBlobStore();
    const presign = vi.fn(async () => 'https://objects.example/signed');
    Object.assign(blobStore, { createPresignedGetUrl: presign });
    const prisma = {
      asset: {
        findFirst: vi.fn(async () => ({
          id: 'asset-1',
          contentKey: 'assets/asset-1/v1',
          mimeType: 'image/png',
          metadata: legacyMetadata,
        })),
      },
    };
    const store = new PrismaAssetStore(prisma as never, { blobStore });
    await expect(store.createPresignedGetUrl('asset-1', { expiresIn: 300 })).resolves.toBe(
      'https://objects.example/signed',
    );
    expect(presign).toHaveBeenCalledWith('assets/asset-1/v1', {
      expiresIn: 300,
      contentType: 'image/png',
    });
  });

  it('deletes only unreferenced orphan objects older than grace period when pruneOrphanAssets is invoked directly', async () => {
    const now = Date.parse('2026-11-05T12:00:00.000Z');
    const old = now - 25 * 60 * 60 * 1000;
    const blobs = listableBlobStore([
      ['assets/keep/v1', 10, old],
      ['assets/keep/v1.derivatives/thumbnail', 5, old],
      ['assets/ver/v2', 10, old],
      ['assets/legacy/v1', 10, old],
      ['assets/orphan/v1', 10, old],
      // 宽限期内的新对象不动，避免删掉「写完字节但事务未提交」的资源。
      ['assets/fresh/v1', 10, now - 60 * 60 * 1000],
    ]);
    const prisma = {
      asset: {
        findMany: vi.fn(async ({ where }: { where?: { id?: { gt?: string } } } = {}) => {
          const rows = [
            { id: 'a-keep', contentKey: 'assets/keep/v1' },
            { id: 'a-legacy', contentKey: 'assets/legacy/v1' },
          ];
          return where?.id?.gt ? rows.filter((row) => row.id > where.id!.gt!) : rows;
        }),
      },
      assetVersion: {
        findMany: vi.fn(async ({ where }: { where?: { id?: { gt?: string } } } = {}) => {
          const rows = [{ id: 'v-2', contentKey: 'assets/ver/v2' }];
          return where?.id?.gt ? rows.filter((row) => row.id > where.id!.gt!) : rows;
        }),
      },
    };
    const store = new PrismaAssetStore(prisma as never, { blobStore: blobs });
    expect(await store.pruneOrphanAssets(now)).toEqual({ evicted: 1, bytes: 10 });
    expect([...blobs.keys()].sort()).toEqual([
      'assets/fresh/v1',
      'assets/keep/v1',
      'assets/keep/v1.derivatives/thumbnail',
      'assets/legacy/v1',
      'assets/ver/v2',
    ]);
    expect(await store.pruneOrphanAssets(now)).toEqual({ evicted: 0, bytes: 0 });
  });

  it('skips orphan pruning when the blob store cannot list objects', async () => {
    const store = new PrismaAssetStore(
      { asset: { findMany: vi.fn() }, assetVersion: { findMany: vi.fn() } } as never,
      { blobStore: new MemoryBlobStore() },
    );
    expect(await store.pruneOrphanAssets()).toEqual({ evicted: 0, bytes: 0 });
  });

  it('does not schedule any background asset deletion by default', async () => {
    vi.useFakeTimers();
    const store = new MemoryAssetStore();
    const prune = vi.fn(async () => ({ evicted: 0, bytes: 0 }));
    Object.assign(store, { pruneOrphanAssets: prune });
    const app = Fastify();
    registerAssetExpiration(app, store);
    await app.ready();
    expect(prune).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(prune).not.toHaveBeenCalled();
    await app.close();
  });

  it('prunes orphans on startup and periodically only when explicitly enabled', async () => {
    vi.useFakeTimers();
    const store = new MemoryAssetStore();
    const prune = vi.fn(async () => ({ evicted: 0, bytes: 0 }));
    Object.assign(store, { pruneOrphanAssets: prune });
    const app = Fastify();
    registerAssetExpiration(app, store, { orphanPruneEnabled: true });
    await app.ready();
    expect(prune).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(prune).toHaveBeenCalledTimes(2);
    await app.close();
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(prune).toHaveBeenCalledTimes(2);
  });
});
