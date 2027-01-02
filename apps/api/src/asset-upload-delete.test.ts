import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { buildApp } from './app';
import { MemoryAssetStore, MemoryBlobStore, PrismaAssetStore } from './assets';
import { MemoryAiSettingsStore } from './fixtures/memory-ai-settings';
import { LocalUploadVolume } from './local-uploads';

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

describe('uploadsOnly batch deletion and local upload volume cleanup', () => {
  it('LocalUploadVolume.removeAsset deletes object, derivatives, pending and cached markers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mc-local-remove-'));
    try {
      const volume = new LocalUploadVolume(root);
      await volume.initialize();
      const id = '11111111-1111-4111-8111-111111111111';
      const key = `assets/${id}/v1`;
      await volume.stage(id, key, Buffer.from('user-upload'));
      await volume.objects.put(`${key}.derivatives/thumbnail`, Buffer.from('thumb'));
      const pendingJob = await volume.load(id);
      expect(pendingJob).toBeDefined();
      await volume.markSynced(pendingJob!, 1700000000000);

      await volume.removeAsset(id, key);

      expect(await volume.objects.exists(key)).toBe(false);
      expect(await volume.objects.exists(`${key}.derivatives/thumbnail`)).toBe(false);
      expect(await exists(join(root, 'pending', id))).toBe(false);
      expect(await exists(join(root, 'cached', `1700000000000-${id}`))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('PrismaAssetStore.deleteBatch with uploadsOnly deletes uploads and retains generated assets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mc-batch-upload-only-'));
    try {
      const localUploads = new LocalUploadVolume(root);
      await localUploads.initialize();
      const uploadId = '22222222-2222-4222-8222-222222222222';
      const generatedId = '33333333-3333-4333-8333-333333333333';
      const uploadKey = `assets/${uploadId}/v1`;
      const generatedKey = `assets/${generatedId}/v1`;

      const primary = new MemoryBlobStore();
      await primary.put(uploadKey, Buffer.from('upload-bytes'));
      await primary.put(generatedKey, Buffer.from('gen-bytes'));
      await localUploads.stage(uploadId, uploadKey, Buffer.from('upload-bytes'));

      const rows = [
        { id: uploadId, contentKey: uploadKey, metadata: null, versions: [] },
        {
          id: generatedId,
          contentKey: generatedKey,
          metadata: { generated: true },
          versions: [],
        },
      ];
      const deleteMany = vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => ({
        count: where.id.in.length,
      }));
      const findMany = vi.fn(async () => rows);
      const prisma = {
        $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
          fn({ asset: { findMany, deleteMany } }),
      } as unknown as PrismaClient;

      const store = new PrismaAssetStore(prisma, { blobStore: primary, localUploads });
      const retained: string[] = [];
      const deleted = await store.deleteBatch(
        [
          { id: uploadId, scope: {} },
          { id: generatedId, scope: {} },
        ],
        { uploadsOnly: true, onRetained: (id) => retained.push(id) },
      );

      expect(deleted).toEqual([uploadId]);
      expect(retained).toEqual([generatedId]);
      expect(deleteMany).toHaveBeenCalledTimes(1);
      expect(deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: { in: [uploadId] } }),
      });
      expect(await primary.exists(uploadKey)).toBe(false);
      expect(await primary.exists(generatedKey)).toBe(true);
      expect(await localUploads.objects.exists(uploadKey)).toBe(false);
      expect(await exists(join(root, 'pending', uploadId))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('POST /v1/assets/batch-delete with uploadsOnly retains generated assets and deletes uploads', async () => {
    const assetStore = new MemoryAssetStore();
    const upload = await assetStore.create({
      name: 'user-photo.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('photo'),
    });
    const generated = await assetStore.create({
      name: 'ai-result.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('ai'),
      metadata: { generated: true },
    });

    const app = buildApp({
      logger: false,
      assetStore,
      settingsStore: new MemoryAiSettingsStore('asset-upload-delete-test'),
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/assets/batch-delete',
        payload: { assetIds: [upload.id, generated.id], uploadsOnly: true },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        deletedAssetIds: [upload.id],
        retainedAssetIds: [generated.id],
        missingAssetIds: [],
      });

      const listResponse = await app.inject({ method: 'GET', url: '/v1/assets' });
      expect(listResponse.statusCode).toBe(200);
      const ids = listResponse.json<{ assets: Array<{ id: string }> }>().assets.map((a) => a.id);
      expect(ids).toEqual([generated.id]);
    } finally {
      await app.close();
    }
  });
});
