import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryAssetStore, MemoryBlobStore, PrismaAssetStore, type BlobObjectInfo } from './assets';
import {
  GENERATED_ASSET_RETENTION_HOURS,
  GENERATED_ASSET_RETENTION_MS,
  isGeneratedAssetExpired,
  projectAssetRetentionMetadata,
} from './asset-retention-policy';
import { registerAssetExpiration } from './asset-expiration';
import { buildApp } from './fixtures/test-app';
import { TestAuthContext } from './fixtures/auth-session';

const nowMs = Date.parse('2026-10-26T12:00:00.000Z');
const dayMs = 24 * 60 * 60 * 1000;
const expiredGeneratedAt = new Date(nowMs - GENERATED_ASSET_RETENTION_MS - 60_000).toISOString();
const expiredExpiresAt = new Date(nowMs - 60_000).toISOString();
const activeGeneratedAt = new Date(nowMs - 3 * dayMs).toISOString();
const activeExpiresAt = new Date(nowMs + 18 * dayMs).toISOString();

const expiredGeneratedMetadata = {
  source: 'run',
  runId: 'run-expired',
  generated: true,
  generatedAt: expiredGeneratedAt,
  expiresAt: expiredExpiresAt,
  retentionHours: GENERATED_ASSET_RETENTION_HOURS,
};

const activeGeneratedMetadata = {
  source: 'run',
  runId: 'run-active',
  generated: true,
  generatedAt: activeGeneratedAt,
  expiresAt: new Date(nowMs).toISOString(),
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

describe('non-admin 21-day generated asset expiration and admin exemption', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps legacy assets readable at day 3 and expires them at day 21', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const auth = new TestAuthContext();
    const userSession = await auth.session({ email: 'member@example.com', role: 'user' });
    const store = new MemoryAssetStore();
    const activeAsset = await store.create({
      name: 'active-generated.png',
      mediaType: 'image',
      mimeType: 'image/png',
      ownerId: userSession.user.id,
      content: Buffer.from('active-png'),
      metadata: activeGeneratedMetadata,
    });
    const expiredAsset = await store.create({
      name: 'expired-generated.png',
      mediaType: 'image',
      mimeType: 'image/png',
      ownerId: userSession.user.id,
      content: Buffer.from('expired-png'),
      metadata: expiredGeneratedMetadata,
      derivatives: { thumbnail: { mimeType: 'image/jpeg', content: Buffer.from('thumb') } },
    });
    const uploadedAsset = await store.create({
      name: 'uploaded.png',
      mediaType: 'image',
      mimeType: 'image/png',
      ownerId: userSession.user.id,
      content: Buffer.from('uploaded-png'),
      metadata: { expiresAt: expiredExpiresAt },
    });

    const app = buildApp({
      assetStore: store,
      logger: false,
      ...auth.appOptions,
    });
    await app.ready();
    try {
      const headers = { authorization: `Bearer ${userSession.accessToken}` };

      const listResponse = await app.inject({
        method: 'GET',
        url: '/v1/assets',
        headers,
      });
      expect(listResponse.statusCode).toBe(200);
      const listed = listResponse.json().assets as Array<{
        id: string;
        metadata?: Record<string, unknown>;
      }>;
      expect(listed.map((entry) => entry.id)).toContain(activeAsset.id);
      expect(listed.map((entry) => entry.id)).toContain(uploadedAsset.id);
      expect(listed.map((entry) => entry.id)).not.toContain(expiredAsset.id);
      expect(listed.find((entry) => entry.id === activeAsset.id)?.metadata).toMatchObject({
        generated: true,
        expiresAt: activeExpiresAt,
        retentionHours: 504,
      });

      const activeRead = await app.inject({
        method: 'GET',
        url: `/v1/assets/${activeAsset.id}/content`,
        headers,
      });
      expect(activeRead.statusCode).toBe(200);
      expect(activeRead.rawPayload).toEqual(Buffer.from('active-png'));

      const expiredRead = await app.inject({
        method: 'GET',
        url: `/v1/assets/${expiredAsset.id}/content`,
        headers,
      });
      expect(expiredRead.statusCode).toBe(404);

      const uploadedRead = await app.inject({
        method: 'GET',
        url: `/v1/assets/${uploadedAsset.id}/content`,
        headers,
      });
      expect(uploadedRead.statusCode).toBe(200);
      expect(uploadedRead.rawPayload).toEqual(Buffer.from('uploaded-png'));

      // 启动时的自动清理任务已删除 expiredAsset，再次执行保持幂等。
      expect(await store.expireGeneratedAssets(nowMs)).toEqual({ deleted: 0, failed: 0 });
      expect(await store.get(expiredAsset.id)).toBeUndefined();
      expect(await store.get(activeAsset.id)).toBeDefined();
      expect(await store.get(uploadedAsset.id)).toBeDefined();

      // 以原始生成时间为起点，满 21 天时清理。
      const retentionBoundary = Date.parse(activeExpiresAt);
      expect(await store.expireGeneratedAssets(retentionBoundary - 1)).toEqual({
        deleted: 0,
        failed: 0,
      });
      expect(await store.expireGeneratedAssets(retentionBoundary)).toEqual({
        deleted: 1,
        failed: 0,
      });
      expect(await store.get(activeAsset.id)).toBeUndefined();
      expect(await store.get(uploadedAsset.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it.each([{ generated: true }, { generated: true, expiresAt: new Date(nowMs).toISOString() }])(
    'uses createdAt as the retention origin when generatedAt is unavailable (%j)',
    (metadata) => {
      const input = { metadata, createdAt: activeGeneratedAt };
      expect(projectAssetRetentionMetadata(input)).toMatchObject({
        expiresAt: activeExpiresAt,
        retentionHours: 504,
      });
      expect(isGeneratedAssetExpired({ ...input, now: nowMs })).toBe(false);
      expect(isGeneratedAssetExpired({ ...input, now: Date.parse(activeExpiresAt) })).toBe(true);
    },
  );

  it('preserves explicit custom expiration and retention hours', () => {
    const expiresAt = new Date(nowMs + dayMs).toISOString();
    const metadata = { ...activeGeneratedMetadata, retentionHours: 96, expiresAt };
    const input = { metadata, createdAt: new Date(nowMs) };
    expect(projectAssetRetentionMetadata(input)).toEqual(metadata);
    expect(isGeneratedAssetExpired({ ...input, now: Date.parse(expiresAt) - 1 })).toBe(false);
    expect(isGeneratedAssetExpired({ ...input, now: Date.parse(expiresAt) })).toBe(true);
  });

  it('never expires admin generated assets and strips expiry metadata', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const auth = new TestAuthContext();
    const adminSession = await auth.session({ email: 'admin@example.com', role: 'admin' });
    const store = new MemoryAssetStore();
    const adminAsset = await store.create({
      name: 'admin-generated.png',
      mediaType: 'image',
      mimeType: 'image/png',
      ownerId: adminSession.user.id,
      content: Buffer.from('admin-png'),
      metadata: expiredGeneratedMetadata,
    });

    const app = buildApp({
      assetStore: store,
      logger: false,
      ...auth.appOptions,
    });
    await app.ready();
    try {
      const headers = { authorization: `Bearer ${adminSession.accessToken}` };

      const read = await app.inject({
        method: 'GET',
        url: `/v1/assets/${adminAsset.id}/content`,
        headers,
      });
      expect(read.statusCode).toBe(200);
      expect(read.rawPayload).toEqual(Buffer.from('admin-png'));

      const listResponse = await app.inject({
        method: 'GET',
        url: '/v1/assets',
        headers,
      });
      expect(listResponse.statusCode).toBe(200);
      const listed = listResponse.json().assets as Array<{
        id: string;
        metadata?: Record<string, unknown>;
      }>;
      const adminEntry = listed.find((entry) => entry.id === adminAsset.id);
      expect(adminEntry).toBeDefined();
      expect(adminEntry?.metadata?.expiresAt).toBeUndefined();
      expect(adminEntry?.metadata?.retentionHours).toBeUndefined();

      expect(await store.expireGeneratedAssets(nowMs)).toEqual({ deleted: 0, failed: 0 });
      expect(await store.get(adminAsset.id)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('preserves full presigned URL TTL for admin/ownerless rows and blocks expired non-admin rows in PrismaAssetStore', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(nowMs);
    const blobStore = new MemoryBlobStore();
    const bytes = Buffer.from('synthetic image');
    for (const id of ['asset-1', 'asset-legacy', 'asset-expired', 'asset-admin']) {
      await blobStore.put(`assets/${id}/v1`, bytes);
    }
    const presign = vi.fn(async () => 'https://objects.example/signed');
    Object.assign(blobStore, { createPresignedGetUrl: presign });
    const findFirst = vi.fn(async () => ({
      id: 'asset-1',
      contentKey: 'assets/asset-1/v1',
      mimeType: 'image/png',
      sizeBytes: BigInt(bytes.byteLength),
      metadata: expiredGeneratedMetadata,
    }));
    const store = new PrismaAssetStore({ asset: { findFirst } } as never, { blobStore });

    await expect(store.createPresignedGetUrl('asset-1', { expiresIn: 300 })).resolves.toBe(
      'https://objects.example/signed',
    );
    expect(presign).toHaveBeenCalledWith('assets/asset-1/v1', {
      expiresIn: 300,
      contentType: 'image/png',
    });

    findFirst.mockResolvedValueOnce({
      id: 'asset-legacy',
      contentKey: 'assets/asset-legacy/v1',
      mimeType: 'image/png',
      sizeBytes: BigInt(bytes.byteLength),
      metadata: activeGeneratedMetadata,
      createdAt: new Date(activeGeneratedAt),
      owner: { role: 'USER' },
    } as never);
    await expect(store.createPresignedGetUrl('asset-legacy', { expiresIn: 300 })).resolves.toBe(
      'https://objects.example/signed',
    );

    findFirst.mockResolvedValueOnce({
      id: 'asset-expired',
      contentKey: 'assets/asset-expired/v1',
      mimeType: 'image/png',
      sizeBytes: BigInt(bytes.byteLength),
      metadata: expiredGeneratedMetadata,
      createdAt: new Date(expiredGeneratedAt),
      owner: { role: 'USER' },
    } as never);
    await expect(
      store.createPresignedGetUrl('asset-expired', { expiresIn: 300 }),
    ).resolves.toBeUndefined();

    findFirst.mockResolvedValueOnce({
      id: 'asset-admin',
      contentKey: 'assets/asset-admin/v1',
      mimeType: 'image/png',
      sizeBytes: BigInt(bytes.byteLength),
      metadata: expiredGeneratedMetadata,
      createdAt: new Date(expiredGeneratedAt),
      owner: { role: 'ADMIN' },
    } as never);
    await expect(store.createPresignedGetUrl('asset-admin', { expiresIn: 300 })).resolves.toBe(
      'https://objects.example/signed',
    );
  });

  it('deletes only expired non-admin generated rows in PrismaAssetStore.expireGeneratedAssets', async () => {
    const deletedKeys: string[] = [];
    const blobStore = {
      async put() {},
      async get() {
        return undefined;
      },
      async delete(key: string) {
        deletedKeys.push(key);
      },
    };
    const rows = [
      {
        id: 'a-expired',
        contentKey: 'assets/a-expired/v1',
        createdAt: new Date(expiredGeneratedAt),
        metadata: expiredGeneratedMetadata,
        owner: { role: 'USER' },
        versions: [{ contentKey: 'assets/a-expired/v1', metadata: expiredGeneratedMetadata }],
      },
      {
        id: 'a-active',
        contentKey: 'assets/a-active/v1',
        createdAt: new Date(activeGeneratedAt),
        metadata: activeGeneratedMetadata,
        owner: { role: 'USER' },
        versions: [{ contentKey: 'assets/a-active/v1', metadata: activeGeneratedMetadata }],
      },
      {
        id: 'a-admin',
        contentKey: 'assets/a-admin/v1',
        createdAt: new Date(expiredGeneratedAt),
        metadata: expiredGeneratedMetadata,
        owner: { role: 'ADMIN' },
        versions: [{ contentKey: 'assets/a-admin/v1', metadata: expiredGeneratedMetadata }],
      },
    ];
    const deleteRow = vi.fn(async () => ({}));
    const prisma = {
      asset: {
        findMany: vi.fn(async ({ where }: { where?: { id?: { gt?: string } } } = {}) => {
          const filtered = rows.filter((row) => row.owner.role !== 'ADMIN');
          return where?.id?.gt ? filtered.filter((row) => row.id > where.id!.gt!) : filtered;
        }),
        delete: deleteRow,
      },
      assetVersion: {
        findMany: vi.fn(async ({ where }: { where?: { assetId?: string } } = {}) => {
          const target = rows.find((row) => row.id === where?.assetId);
          return target?.versions ?? [];
        }),
      },
    };
    const store = new PrismaAssetStore(prisma as never, { blobStore });
    expect(await store.expireGeneratedAssets(nowMs)).toEqual({ deleted: 1, failed: 0 });
    expect(prisma.asset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          metadata: { path: ['generated'], equals: true },
          owner: { is: { role: { not: 'ADMIN' } } },
        },
      }),
    );
    expect(deleteRow).toHaveBeenCalledTimes(1);
    expect(deleteRow).toHaveBeenCalledWith({ where: { id: 'a-expired' } });
    expect(deletedKeys).toContain('assets/a-expired/v1');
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

  it('runs expiration sweep on startup and every minute while keeping orphan pruning off by default', async () => {
    vi.useFakeTimers();
    const store = new MemoryAssetStore();
    const expire = vi.fn(async () => ({ deleted: 0, failed: 0 }));
    const prune = vi.fn(async () => ({ evicted: 0, bytes: 0 }));
    Object.assign(store, { expireGeneratedAssets: expire, pruneOrphanAssets: prune });
    const app = Fastify();
    registerAssetExpiration(app, store);
    await app.ready();
    expect(expire).toHaveBeenCalledTimes(1);
    expect(prune).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(expire).toHaveBeenCalledTimes(2);
    expect(prune).not.toHaveBeenCalled();
    await app.close();
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(expire).toHaveBeenCalledTimes(2);
  });

  it('prunes orphans on startup and periodically only when explicitly enabled', async () => {
    vi.useFakeTimers();
    const store = new MemoryAssetStore();
    const expire = vi.fn(async () => ({ deleted: 0, failed: 0 }));
    const prune = vi.fn(async () => ({ evicted: 0, bytes: 0 }));
    Object.assign(store, { expireGeneratedAssets: expire, pruneOrphanAssets: prune });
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
