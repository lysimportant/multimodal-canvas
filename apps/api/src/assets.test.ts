import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FileSystemBlobStore,
  MemoryAssetStore,
  MemoryBlobStore,
  PrismaAssetStore,
  S3BlobStore,
} from './assets';
import { LocalUploadVolume } from './local-uploads';

describe('BlobStore implementations', () => {
  it('isolates slow staging deletes from foreground S3 uploads', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let peak = 0;
    let removed = 0;
    const server = createServer(async (request, response) => {
      if (request.method === 'DELETE') {
        active++;
        peak = Math.max(peak, active);
        await gate;
        active--;
        removed++;
        response.writeHead(204).end();
      } else {
        request.resume();
        response.writeHead(200).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test endpoint');
    const store = new S3BlobStore('test-bucket', {
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      accessKeyId: 'fixture-writer',
      secretAccessKey: 'synthetic-writer',
    });
    const pending = Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => store.delete(`uploads/${i}`, AbortSignal.timeout(3000))),
    );
    try {
      await vi.waitFor(() => expect(active).toBe(4));
      await store.put(
        'assets/fixture/v1',
        Buffer.from('fixture'),
        'text/plain',
        AbortSignal.timeout(2000),
      );
      expect(removed).toBe(0);
      release();
      const results = await pending;
      expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
      expect(peak).toBe(4);
      expect(removed).toBe(12);
    } finally {
      release();
      await pending;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('香港主桶分别使用读账户核验、写账户归档并按对象清理', async () => {
    const store = new S3BlobStore('test-bucket', {
      endpoint: 'https://s3.oss-cn-hongkong-internal.aliyuncs.com',
      region: 'cn-hongkong',
      forcePathStyle: false,
      accessKeyId: 'test-reader',
      secretAccessKey: 'synthetic-reader',
      writeCredentials: { accessKeyId: 'test-writer', secretAccessKey: 'synthetic-writer' },
    });
    const read = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error(), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }),
      )
      .mockResolvedValue({ ContentLength: 3, ETag: '"900150983CD24FB0D6963F7D28E17F72"' });
    const write = vi.fn().mockResolvedValue({});
    const clients = store as unknown as { client: object; writer: object };
    expect(clients.writer).toBeDefined();
    expect(clients.writer).not.toBe(clients.client);
    Object.assign(clients.client, { send: read });
    Object.assign(clients.writer, { send: write });
    const bytes = Buffer.from('abc');
    await store.archiveUpload('assets/a/v1', bytes, new AbortController().signal, 'video/mp4');
    await store.archiveUpload('assets/a/v1', bytes, new AbortController().signal, 'video/mp4');
    await store.put('assets/a/v1.derivatives/preview', bytes, 'video/mp4');
    expect(await store.deleteBatch(['assets/a/v1'])).toEqual([]);
    expect(read.mock.calls.map(([cmd]) => cmd.constructor)).toEqual([
      HeadObjectCommand,
      HeadObjectCommand,
      HeadObjectCommand,
    ]);
    expect(write.mock.calls.map(([cmd]) => cmd.constructor)).toEqual([
      PutObjectCommand,
      PutObjectCommand,
      DeleteObjectCommand,
    ]);
    expect(write.mock.calls[0]?.[0].input.ContentMD5).toBe('kAFQmDzST7DWlj99KOF/cg==');
    expect(write.mock.calls.slice(0, 2).map(([command]) => command.input.ContentType)).toEqual([
      'video/mp4',
      'video/mp4',
    ]);

    const key = 'assets/video/fixture/v1.derivatives/preview';
    const signed = new URL(
      await store.createPresignedGetUrl(key, { expiresIn: 60, contentType: 'video/mp4' }),
    );
    expect(signed.origin).toBe('https://test-bucket.s3.oss-cn-hongkong.aliyuncs.com');
    expect(signed.pathname).toBe(`/${key}`);
    expect(signed.searchParams.get('X-Amz-Credential')?.split('/')[0]).toBe('test-reader');
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(signed.searchParams.has('response-content-type')).toBe(false);
  });

  it('keeps response MIME overrides on signatures outside Hong Kong OSS', async () => {
    const store = new S3BlobStore('test-bucket', {
      endpoint: 'https://storage.example.test',
      region: 'us-east-1',
      accessKeyId: 'fixture-access',
      secretAccessKey: 'fixture-secret',
    });
    const signed = new URL(
      await store.createPresignedGetUrl('assets/a/v1', { contentType: 'image/png' }),
    );
    expect(signed.searchParams.get('response-content-type')).toBe('image/png');
  });

  it('uses the exact SDK byte view for full S3 reads without copying the payload', async () => {
    const store = new S3BlobStore('test-bucket');
    const bytes = Uint8Array.of(0, 1, 2, 3, 4, 5).subarray(1, 5);
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Body: { transformToByteArray: async () => bytes } });
    Object.assign(store, { client: { send } });
    const content = await store.get('uploads/test');
    expect(content).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(content?.buffer).toBe(bytes.buffer);
    expect(content?.byteOffset).toBe(bytes.byteOffset);
    send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } });
    expect(await store.get('missing')).toBeUndefined();
    const failure = new Error('object storage unavailable');
    send.mockRejectedValueOnce(failure);
    await expect(store.get('unavailable')).rejects.toBe(failure);
  });

  it('uses S3 HEAD and a ranged GET without collecting the object into memory', async () => {
    const store = new S3BlobStore('test-bucket');
    const send = vi.fn(async (command: unknown) => {
      if (command instanceof HeadObjectCommand) return { ContentLength: 10 };
      if (command instanceof GetObjectCommand)
        return {
          $metadata: { httpStatusCode: 206 },
          ContentRange: 'bytes 2-5/10',
          ContentLength: 4,
          Body: Readable.from([Buffer.from('2345')]),
        };
      throw new Error('unexpected storage command');
    });
    Object.assign(store, { client: { send } });
    expect(await store.head('asset/v1')).toEqual({ sizeBytes: 10 });
    expect(send).toHaveBeenCalledTimes(1);
    const stream = await store.open('asset/v1', { start: 2, end: 5 }, 10);
    expect(stream).toBeInstanceOf(Readable);
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('2345'));
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(HeadObjectCommand);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(GetObjectCommand);
    expect((send.mock.calls[1]?.[0] as GetObjectCommand).input.Range).toBe('bytes=2-5');
  });

  it('rejects mismatched S3 ranges and distinguishes missing objects from storage errors', async () => {
    const store = new S3BlobStore('test-bucket');
    const body = Readable.from([Buffer.from('2345')]);
    const send = vi.fn(async (_command: unknown): Promise<unknown> => ({
      $metadata: { httpStatusCode: 200 },
      ContentRange: 'bytes 2-5/10',
      ContentLength: 4,
      Body: body,
    }));
    Object.assign(store, { client: { send } });
    await expect(store.open('asset/v1', { start: 2, end: 5 }, 10)).rejects.toThrow(
      'does not match',
    );
    expect(body.destroyed).toBe(true);
    send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 404 } });
    expect(await store.head('missing')).toBeUndefined();
    send.mockRejectedValueOnce({ $metadata: { httpStatusCode: 403 } });
    await expect(store.head('denied')).rejects.toMatchObject({
      $metadata: { httpStatusCode: 403 },
    });
  });

  it.each([undefined, { start: 2, end: 5 }])('cancels a pending S3 GET (%j)', async (range) => {
    const store = new S3BlobStore('test-bucket');
    const controller = new AbortController();
    const send = vi.fn(
      (_command: GetObjectCommand, { abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise((_, reject) => {
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        }),
    );
    Object.assign(store, { client: { send } });

    const pending = store.open('asset/v1', range, 10, controller.signal);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(GetObjectCommand), {
      abortSignal: controller.signal,
    });
    expect(send.mock.calls[0]?.[0].input.Range).toBe(range ? 'bytes=2-5' : undefined);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    await expect(store.open('asset/v1', range, 10, controller.signal)).rejects.toBe(
      controller.signal.reason,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('batches S3 deletes by 1,000 keys and reports partial and request failures', async () => {
    const store = new S3BlobStore('test-bucket');
    const keys = Array.from({ length: 2001 }, (_, index) => `asset/${index}`);
    const partialFailure = { Key: keys[12], Code: 'AccessDenied' };
    const requestFailure = new Error('storage unavailable');
    const send = vi.fn<(command: DeleteObjectsCommand) => Promise<unknown>>();
    send
      .mockResolvedValueOnce({ Errors: [partialFailure] })
      .mockRejectedValueOnce(requestFailure)
      .mockResolvedValueOnce({});
    Object.assign(store, { client: { send } });

    expect(await store.deleteBatch(keys)).toEqual([
      { key: keys[12], error: partialFailure },
      ...keys.slice(1000, 2000).map((key) => ({ key, error: requestFailure })),
    ]);
    expect(send.mock.calls.every(([command]) => command instanceof DeleteObjectsCommand)).toBe(
      true,
    );
    expect(send.mock.calls.map(([command]) => command.input)).toEqual(
      [keys.slice(0, 1000), keys.slice(1000, 2000), keys.slice(2000)].map((batch) => ({
        Bucket: 'test-bucket',
        Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
      })),
    );
  });

  it('falls back to bounded single deletes when S3 bulk deletion is unsupported', async () => {
    const store = new S3BlobStore('test-bucket');
    const keys = Array.from({ length: 35 }, (_, index) => `asset/${index}`);
    const denied = new Error('delete denied');
    let active = 0;
    let peak = 0;
    const send = vi.fn(async (command: DeleteObjectCommand | DeleteObjectsCommand) => {
      if (command instanceof DeleteObjectsCommand) throw { $metadata: { httpStatusCode: 501 } };
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      if (command.input.Key === keys[0]) throw denied;
      return {};
    });
    Object.assign(store, { client: { send } });

    expect(await store.deleteBatch(keys)).toEqual([{ key: keys[0], error: denied }]);
    expect(send).toHaveBeenCalledTimes(keys.length + 1);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(DeleteObjectsCommand);
    expect(
      send.mock.calls.slice(1).map(([command]) => (command as DeleteObjectCommand).input.Key),
    ).toEqual(keys);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(keys.length);
  });

  it('copies bytes in memory and persists bytes in a local directory', async () => {
    const memory = new MemoryBlobStore();
    const source = Buffer.from('hello');
    await memory.put('a/b', source);
    source[0] = 0;
    expect(await memory.get('a/b')).toEqual(Buffer.from('hello'));

    const root = await mkdtemp(join(tmpdir(), 'multimodal-assets-'));
    const files = new FileSystemBlobStore(root);
    await files.put('a/b', Buffer.from('hello'));
    expect(await files.get('a/b')).toEqual(Buffer.from('hello'));
    expect(await files.head('a/b')).toEqual({ sizeBytes: 5 });
    const chunks: Buffer[] = [];
    for await (const chunk of (await files.open('a/b', { start: 1, end: 3 }))!) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('ell'));
    expect(await readFile(join(root, 'a', 'b'))).toEqual(Buffer.from('hello'));
    await files.delete('a/b');
    expect(await files.get('a/b')).toBeUndefined();
    expect(await files.head('a/b')).toBeUndefined();
  });

  it('rejects absolute and traversal keys', async () => {
    const root = await mkdtemp(join(tmpdir(), 'multimodal-assets-'));
    const files = new FileSystemBlobStore(root);
    await expect(files.put('../outside', Buffer.from('x'))).rejects.toThrow(/escapes/);
    await expect(files.get(join(root, 'outside'))).rejects.toThrow(/relative/);
  });
});

describe('版本绑定的内存衍生图读取', () => {
  it('校验当前版本后才返回海报，不会把旧版本海报冒充为新版', async () => {
    const store = new MemoryAssetStore();
    const asset = await store.create({
      name: 'poster-source.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('synthetic-video-v1'),
      ownerId: 'owner-a',
      derivatives: {
        poster: { mimeType: 'image/jpeg', content: Buffer.from('synthetic-poster-v1') },
      },
    });
    await store.createVersion(asset.id, { content: Buffer.from('synthetic-video-v2') });

    expect(
      await store.getDerivativeForVersion(asset.id, 'poster', 1, { ownerId: 'owner-a' }),
    ).toBeUndefined();
    expect(
      await store.getDerivativeForVersion(asset.id, 'poster', 2, { ownerId: 'owner-a' }),
    ).toBeUndefined();
    expect(
      (await store.getDerivative(asset.id, 'poster', { ownerId: 'owner-a' }))?.content,
    ).toEqual(Buffer.from('synthetic-poster-v1'));
    expect(
      await store.putDerivative(
        asset.id,
        'poster',
        { mimeType: 'image/jpeg', content: Buffer.from('synthetic-poster-v2') },
        { ownerId: 'owner-a' },
      ),
    ).toBeDefined();
    expect(
      (await store.getDerivativeForVersion(asset.id, 'poster', 2, { ownerId: 'owner-a' }))?.content,
    ).toEqual(Buffer.from('synthetic-poster-v2'));
    expect(
      await store.getDerivativeForVersion(asset.id, 'poster', 3, { ownerId: 'owner-a' }),
    ).toBeUndefined();
  });
});

describe('PrismaAssetStore', () => {
  it('stores the uploaded, revised and derivative MIME on Hong Kong OSS and falls back on legacy metadata', async () => {
    const blobStore = new S3BlobStore('test-bucket', {
      endpoint: 'https://s3.oss-cn-hongkong-internal.aliyuncs.com',
      region: 'cn-hongkong',
      accessKeyId: 'fixture-access',
      secretAccessKey: 'fixture-secret',
    });
    const objects = new Map<string, { ContentLength: number; ContentType?: string }>();
    const send = vi.fn(async (command: PutObjectCommand | HeadObjectCommand) => {
      const { Key } = command.input;
      if (command instanceof PutObjectCommand) {
        objects.set(Key!, {
          ContentLength: (command.input.Body as Buffer).byteLength,
          ContentType: command.input.ContentType,
        });
        return {};
      }
      const object = objects.get(Key!);
      if (!object) throw { $metadata: { httpStatusCode: 404 } };
      return object;
    });
    Object.assign(blobStore, { client: { send } });
    const store = new PrismaAssetStore(createFakePrisma() as never, {
      blobStore,
      mediaKeyLayout: true,
    });
    const bytes = Buffer.from('synthetic image');
    const thumbnail = { mimeType: 'image/jpeg', content: Buffer.from('thumbnail') };
    const asset = await store.create({
      name: 'fixture.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: bytes,
      derivatives: { thumbnail },
    });
    const first = `assets/picture/${asset.id}/v1`;
    const version = await store.createVersion(asset.id, { content: bytes });
    const second = version!.contentKey;
    await store.putDerivative(asset.id, 'thumbnail', thumbnail);
    expect([...objects].map(([key, object]) => [key, object.ContentType])).toEqual([
      [first, 'image/png'],
      [`${first}.derivatives/thumbnail`, 'image/jpeg'],
      [second, 'image/png'],
      [`${second}.derivatives/thumbnail`, 'image/jpeg'],
    ]);

    const sign = (options: { version?: number; derivative?: string }) =>
      store.createPresignedGetUrl(asset.id, { ...options, expiresIn: 60 });
    expect(new URL((await sign({ version: 1 }))!).pathname).toBe(`/${first}`);
    expect(await sign({ derivative: 'thumbnail' })).toContain(`${second}.derivatives/thumbnail`);
    objects.set(first, {
      ContentLength: bytes.byteLength,
      ContentType: 'application/octet-stream',
    });
    expect(await sign({ version: 1 })).toBeUndefined();
    expect(await sign({ version: 2 })).toContain(second);
    objects.set(`${second}.derivatives/thumbnail`, { ContentLength: thumbnail.content.byteLength });
    expect(await sign({ derivative: 'thumbnail' })).toBeUndefined();
  });

  it.each([
    ['image', 'image/png', 'picture'],
    ['video', 'video/mp4', 'video'],
    ['audio', 'audio/wav', 'audio'],
    ['text', 'text/plain', 'text'],
  ] as const)(
    'uses the media directory for new %s uploads and versions',
    async (mediaType, mimeType, directory) => {
      const blobStore = new MemoryBlobStore();
      const prisma = createFakePrisma();
      const store = new PrismaAssetStore(prisma as never, { blobStore, mediaKeyLayout: true });
      const first = Buffer.from('synthetic source');
      const second = Buffer.from('synthetic revision');
      const asset = await store.create({ name: 'fixture', mediaType, mimeType, content: first });
      await store.createVersion(asset.id, { content: second });

      const prefix = `assets/${directory}/${asset.id}`;
      expect((await store.listVersions(asset.id)).map(({ contentKey }) => contentKey)).toEqual([
        `${prefix}/v1`,
        `${prefix}/v2`,
      ]);
      expect(await blobStore.get(`${prefix}/v1`)).toEqual(first);
      expect(await blobStore.get(`${prefix}/v2`)).toEqual(second);
    },
  );

  it('signs the persisted key and size of each version across layouts', async () => {
    const sign = vi.fn(async (key: string) => `https://storage.example/${key}`);
    const blobStore = Object.assign(new MemoryBlobStore(), { createPresignedGetUrl: sign });
    const prisma = createFakePrisma();
    const legacy = new PrismaAssetStore(prisma as never, { blobStore });
    const current = new PrismaAssetStore(prisma as never, { blobStore, mediaKeyLayout: true });
    const first = Buffer.from('legacy source');
    const second = Buffer.from('classified revision');
    const asset = await legacy.create({
      name: 'fixture.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: first,
    });
    const version = await current.createVersion(asset.id, { content: second });
    const legacyKey = `assets/${asset.id}/v1`;
    const currentKey = `assets/picture/${asset.id}/v2`;
    expect(version?.contentKey).toBe(currentKey);
    expect(await current.createPresignedGetUrl(asset.id, { version: 1, expiresIn: 60 })).toBe(
      `https://storage.example/${legacyKey}`,
    );
    expect(await current.createPresignedGetUrl(asset.id, { expiresIn: 60 })).toBe(
      `https://storage.example/${currentKey}`,
    );
    expect(await current.getVersionContent(asset.id, 1)).toEqual(first);
    await blobStore.put(legacyKey, Buffer.from('wrong size'));
    await blobStore.delete(currentKey);
    expect(
      await current.createPresignedGetUrl(asset.id, { version: 1, expiresIn: 60 }),
    ).toBeUndefined();
    expect(await current.createPresignedGetUrl(asset.id, { expiresIn: 60 })).toBeUndefined();
    expect(sign.mock.calls).toEqual([
      [legacyKey, { expiresIn: 60, contentType: 'image/png' }],
      [currentKey, { expiresIn: 60, contentType: 'image/png' }],
    ]);
  });

  it('retains the local fallback for a classified upload until it can be signed remotely', async () => {
    const root = await mkdtemp(join(tmpdir(), 'canvas-classified-upload-'));
    try {
      const localUploads = new LocalUploadVolume(root);
      await localUploads.initialize();
      const sign = vi.fn().mockResolvedValue('signed');
      const blobStore = Object.assign(new MemoryBlobStore(), { createPresignedGetUrl: sign });
      const store = new PrismaAssetStore(createFakePrisma() as never, {
        blobStore,
        localUploads,
        mediaKeyLayout: true,
      });
      const content = Buffer.from('synthetic staged video');
      const asset = await store.create({
        name: 'fixture.mp4',
        mediaType: 'video',
        mimeType: 'video/mp4',
        content,
        localUpload: { verifiedSha256: 'a'.repeat(64) },
      });
      const key = `assets/video/${asset.id}/v1`;
      const job = await localUploads.load(asset.id);
      expect(job?.key).toBe(key);
      expect(await store.getVersionContent(asset.id, 1)).toEqual(content);
      expect(
        await store.createPresignedGetUrl(asset.id, { version: 1, expiresIn: 60 }),
      ).toBeUndefined();
      expect(sign).not.toHaveBeenCalled();
      await blobStore.put(key, content);
      await localUploads.discard(job!);
      expect(await store.createPresignedGetUrl(asset.id, { version: 1, expiresIn: 60 })).toBe(
        'signed',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('signs the authorized generated first version only when its digest, size and MIME match', async () => {
    const sign = vi.fn().mockResolvedValue('signed');
    const blobStore = Object.assign(new MemoryBlobStore(), { createPresignedGetUrl: sign });
    const store = new PrismaAssetStore(createFakePrisma() as never, {
      blobStore,
      mediaKeyLayout: true,
    });
    const content = Buffer.from('synthetic generated video');
    const asset = await store.create({
      name: 'fixture.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content,
      metadata: { generated: true },
    });
    const expectedGeneratedOriginal = { sha256: asset.sha256!, sizeBytes: content.byteLength };
    const request = { version: 1, expiresIn: 60, expectedGeneratedOriginal };
    const object = { sizeBytes: content.byteLength, contentType: 'video/mp4' };
    const head = vi.spyOn(blobStore, 'head').mockResolvedValueOnce(object);
    expect(await store.createPresignedGetUrl(asset.id, request)).toBe('signed');
    expect(sign).toHaveBeenCalledWith(`assets/video/${asset.id}/v1`, {
      expiresIn: 60,
      contentType: 'video/mp4',
    });
    const mismatch = { ...object, contentType: 'text/plain' };
    head.mockResolvedValueOnce(mismatch);
    expect(await store.createPresignedGetUrl(asset.id, request)).toBeUndefined();
    expect(
      await store.createPresignedGetUrl(asset.id, {
        ...request,
        expectedGeneratedOriginal: { ...expectedGeneratedOriginal, sha256: 'b'.repeat(64) },
      }),
    ).toBeUndefined();
    expect(sign).toHaveBeenCalledOnce();
  });

  it('只把确实不存在的数据库 ID 判为已删除，不受权限、归档、大小写和外部 ID 影响', async () => {
    const kept = 'abcdef00-0000-4000-8000-000000000001';
    const deleted = 'abcdef00-0000-4000-8000-000000000002';
    const findMany = vi.fn(async () => [{ id: kept }]);
    const store = new PrismaAssetStore({ asset: { findMany } } as never);
    expect(await store.missingStoredAssetIds(['external-placeholder'])).toEqual([]);
    expect(await store.missingStoredAssetIds([kept.toUpperCase(), deleted, 'legacy'])).toEqual([
      deleted,
    ]);
    expect(findMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: { in: [kept.toUpperCase(), deleted] } },
      select: { id: true },
    });
  });

  it('signs a scoped version preview without buffering either video or trusting metadata paths', async () => {
    const key = 'assets/fixture/v1-' + 'a'.repeat(64);
    const preview = {
      mimeType: 'video/mp4',
      sizeBytes: 5,
      sha256: 'b'.repeat(64),
      contentKey: 'other/asset',
    };
    const findFirst = vi.fn().mockResolvedValue({
      contentKey: key,
      sizeBytes: 100n,
      metadata: { generated: true, derivatives: { preview } },
    });
    const blobStore = Object.assign(new MemoryBlobStore(), {
      createPresignedGetUrl: vi.fn().mockResolvedValue('signed'),
    });
    const store = new PrismaAssetStore({ assetVersion: { findFirst } } as never, { blobStore });
    const get = vi.spyOn(blobStore, 'get');
    const open = vi.spyOn(blobStore, 'open');
    const lookup = () => store.getVideoPreviewSource('fixture', 1, { ownerId: 'owner' });
    expect(await lookup()).toBeUndefined();
    await blobStore.put(`${key}.derivatives/preview`, Buffer.from('small'));
    const source = await lookup();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          assetId: 'fixture',
          version: 1,
          asset: { ownerId: 'owner', mediaType: 'VIDEO', status: 'READY' },
        },
      }),
    );
    expect(await source?.sign?.(60)).toBe('signed');
    expect(blobStore.createPresignedGetUrl).toHaveBeenCalledWith(`${key}.derivatives/preview`, {
      expiresIn: 60,
      contentType: 'video/mp4',
    });
    expect(get).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    await source?.open({ start: 1, end: 2 });
    expect(open).toHaveBeenCalledWith(`${key}.derivatives/preview`, { start: 1, end: 2 }, 5);
    await blobStore.delete(`${key}.derivatives/preview`);
    const legacy = `${key}/derivatives/preview`;
    await blobStore.put(legacy, Buffer.from('small'));
    expect(await (await lookup())?.sign?.(60)).toBe('signed');
    expect(blobStore.createPresignedGetUrl).toHaveBeenLastCalledWith(legacy, {
      expiresIn: 60,
      contentType: 'video/mp4',
    });
    preview.sizeBytes = 6;
    expect(await lookup()).toBeUndefined();
    findFirst.mockResolvedValueOnce(null);
    expect(await lookup()).toBeUndefined();
  });

  it('keeps an incompatible Hong Kong video preview available through the proxy', async () => {
    const key = 'assets/video/fixture/v1';
    const content = Buffer.from('preview');
    const previewKey = `${key}.derivatives/preview`;
    const sign = vi.fn().mockResolvedValue('signed');
    const blobStore = Object.assign(new MemoryBlobStore(), {
      createPresignedGetUrl: sign,
      presignUsesStoredContentType: true,
    });
    await blobStore.put(previewKey, content);
    const store = new PrismaAssetStore(
      {
        assetVersion: {
          findFirst: vi.fn().mockResolvedValue({
            contentKey: key,
            sizeBytes: 100n,
            metadata: {
              generated: true,
              derivatives: {
                preview: {
                  mimeType: 'video/mp4',
                  sizeBytes: content.length,
                  sha256: 'a'.repeat(64),
                },
              },
            },
          }),
        },
      } as never,
      { blobStore },
    );
    const proxy = await store.getVideoPreviewSource('fixture', 1);
    expect(await proxy?.sign?.(60)).toBeUndefined();
    expect((await proxy?.open())?.read()).toEqual(content);
    expect(sign).not.toHaveBeenCalled();
    const head = { sizeBytes: content.length, contentType: 'video/mp4' };
    vi.spyOn(blobStore, 'head').mockResolvedValueOnce(head);
    const direct = await store.getVideoPreviewSource('fixture', 1);
    expect(await direct?.sign?.(60)).toBe('signed');
    expect(sign).toHaveBeenCalledExactlyOnceWith(previewKey, {
      expiresIn: 60,
      contentType: 'video/mp4',
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('reads version length and opens only the selected bytes through BlobStore', async () => {
    const blobStore = new MemoryBlobStore();
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore, projectId: 'project-1' });
    const asset = await store.create({
      name: 'source.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('0123456789'),
    });
    const get = vi.spyOn(blobStore, 'get');
    const head = vi.spyOn(blobStore, 'head');
    const open = vi.spyOn(blobStore, 'open');
    const source = await store.getVersionContentSource(asset.id, 1);
    expect(source?.sizeBytes).toBe(10);
    expect(head).toHaveBeenCalledExactlyOnceWith(`assets/${asset.id}/v1`);
    expect(get).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    const chunks: Buffer[] = [];
    for await (const chunk of (await source!.open({ start: 2, end: 5 }))!) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('2345'));
    expect(open).toHaveBeenCalledExactlyOnceWith(`assets/${asset.id}/v1`, { start: 2, end: 5 }, 10);
    expect(get).not.toHaveBeenCalled();
    expect(
      await store.getVersionContentSource(asset.id, 1, { projectId: 'other-project' }),
    ).toBeUndefined();
  });

  it('opens the current object without buffering and keeps old version content separate', async () => {
    const blobStore = new MemoryBlobStore();
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore, projectId: 'project-1' });
    const asset = await store.create({
      name: 'source.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('old-content'),
    });
    await store.createVersion(asset.id, { content: Buffer.from('new-content') });
    const get = vi.spyOn(blobStore, 'get');
    const head = vi.spyOn(blobStore, 'head');
    const open = vi.spyOn(blobStore, 'open');
    const source = await store.getContentSource(asset.id);
    expect(source?.sizeBytes).toBe(11);
    expect(head).toHaveBeenCalledExactlyOnceWith(`assets/${asset.id}/v2`);
    expect(open).not.toHaveBeenCalled();
    const chunks: Buffer[] = [];
    for await (const chunk of (await source!.open({ start: 0, end: 2 }))!) {
      chunks.push(Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks).toString()).toBe('new');
    expect(open).toHaveBeenCalledExactlyOnceWith(`assets/${asset.id}/v2`, { start: 0, end: 2 }, 11);
    expect(get).not.toHaveBeenCalled();
    expect(await store.getContentSource(asset.id, { projectId: 'other-project' })).toBeUndefined();
    expect(await store.getVersionContent(asset.id, 1)).toEqual(Buffer.from('old-content'));
  });

  it('propagates cancellation from an evicted cache entry to fallback reads', async () => {
    const blobStore = new MemoryBlobStore();
    const cachedOpen = vi.fn().mockResolvedValue(undefined);
    const resultMediaCache = {
      contentSource: vi.fn().mockResolvedValue({ sizeBytes: 10, open: cachedOpen }),
    };
    const store = new PrismaAssetStore(createFakePrisma() as never, {
      blobStore,
      resultMediaCache: resultMediaCache as never,
    });
    const asset = await store.create({
      name: 'source.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('0123456789'),
    });
    const source = (await store.getVersionContentSource(asset.id, 1))!;
    const key = `assets/${asset.id}/v1`;
    const range = { start: 2, end: 5 };
    const head = vi.spyOn(blobStore, 'head');
    const open = vi.spyOn(blobStore, 'open');
    const readable = new AbortController();
    expect((await source.open(range, readable.signal))?.read()).toEqual(Buffer.from('2345'));
    expect(cachedOpen).toHaveBeenCalledWith(range, readable.signal);
    expect(head).toHaveBeenCalledExactlyOnceWith(key, readable.signal);
    expect(open).toHaveBeenCalledExactlyOnceWith(key, range, 10, readable.signal);

    const duringCacheOpen = new AbortController();
    cachedOpen.mockImplementationOnce(async () => {
      duringCacheOpen.abort();
      return undefined;
    });
    await expect(source.open(range, duringCacheOpen.signal)).rejects.toBe(
      duringCacheOpen.signal.reason,
    );
    expect(head).toHaveBeenCalledTimes(1);

    const duringHead = new AbortController();
    head.mockImplementationOnce(async () => {
      duringHead.abort();
      return { sizeBytes: 10 };
    });
    await expect(source.open(range, duringHead.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('checks source and version objects without downloading their bytes', async () => {
    const blobStore = new MemoryBlobStore();
    const exists = vi.spyOn(blobStore, 'exists');
    const get = vi.spyOn(blobStore, 'get');
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore, projectId: 'project-1' });
    const asset = await store.create({
      name: 'source.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('source'),
    });
    exists.mockClear();
    get.mockClear();

    expect(await store.getMetadata(asset.id)).toMatchObject({
      id: asset.id,
      mimeType: 'image/png',
    });
    expect(await store.hasContent(asset.id)).toBe(true);
    expect(await store.hasContent(asset.id, { version: 1 })).toBe(true);
    expect(await store.hasContent(asset.id, { version: 99 })).toBe(false);
    await blobStore.delete(`assets/${asset.id}/v1`);
    expect(await store.hasContent(asset.id)).toBe(false);
    expect(await store.hasContent(asset.id, { version: 1 })).toBe(false);
    expect(exists.mock.calls.map(([key]) => key)).toEqual([
      `assets/${asset.id}/v1`,
      `assets/${asset.id}/v1`,
      `assets/${asset.id}/v1`,
      `assets/${asset.id}/v1`,
    ]);
    expect(get).not.toHaveBeenCalled();
  });

  it('does not turn existence-check failures into missing content', async () => {
    const blobStore = new MemoryBlobStore();
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore });
    const asset = await store.create({
      name: 'source.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('source'),
    });
    const get = vi.spyOn(blobStore, 'get');
    vi.spyOn(blobStore, 'exists').mockRejectedValue(new Error('storage access denied'));

    await expect(store.hasContent(asset.id)).rejects.toThrow('storage access denied');
    await expect(store.hasContent(asset.id, { version: 1 })).rejects.toThrow(
      'storage access denied',
    );
    expect(get).not.toHaveBeenCalled();
  });

  it('prefers new derivative keys, falls back only when missing, and signs the selected key', async () => {
    const blobStore = new MemoryBlobStore();
    const presigner = vi.fn(async (key: string) => `https://storage.example/${key}`);
    Object.assign(blobStore, { createPresignedGetUrl: presigner });
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore });
    const asset = await store.create({
      name: 'image.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('source'),
      metadata: { derivatives: { thumbnail: { mimeType: 'image/jpeg' } } },
    });
    const newKey = `assets/${asset.id}/v1.derivatives/thumbnail`;
    const oldKey = `assets/${asset.id}/v1/derivatives/thumbnail`;
    const get = vi.spyOn(blobStore, 'get');
    const options = { derivative: 'thumbnail', expiresIn: 60 };
    await blobStore.put(oldKey, Buffer.from('legacy-preview'));
    expect((await store.getDerivative(asset.id, 'thumbnail'))?.content).toEqual(
      Buffer.from('legacy-preview'),
    );
    expect(get.mock.calls.map(([key]) => key)).toEqual([newKey, oldKey]);
    expect(await store.createPresignedGetUrl(asset.id, options)).toBe(
      `https://storage.example/${oldKey}`,
    );
    expect(presigner).toHaveBeenLastCalledWith(oldKey, {
      expiresIn: 60,
      contentType: 'image/jpeg',
    });
    expect(await blobStore.get(newKey)).toBeUndefined();
    await blobStore.put(newKey, Buffer.from('current-preview'));
    get.mockClear();
    expect((await store.getDerivative(asset.id, 'thumbnail'))?.content).toEqual(
      Buffer.from('current-preview'),
    );
    expect(get.mock.calls.map(([key]) => key)).toEqual([newKey]);
    expect(await store.createPresignedGetUrl(asset.id, options)).toBe(
      `https://storage.example/${newKey}`,
    );
    expect(await blobStore.get(oldKey)).toEqual(Buffer.from('legacy-preview'));
  });

  it('reads generated video posters using the Worker content hash when metadata lacks a version', async () => {
    const blobStore = new MemoryBlobStore();
    const key = `assets/generated/v1-${'a'.repeat(64)}`;
    const metadata = { generated: true, derivatives: { poster: { mimeType: 'image/jpeg' } } };
    const prisma = {
      asset: { findFirst: vi.fn().mockResolvedValue({ contentKey: key, metadata }) },
    };
    const store = new PrismaAssetStore(prisma as never, { blobStore, projectId: 'project-1' });
    await blobStore.put(`${key}.derivatives/poster`, Buffer.from('poster'));
    expect((await store.getDerivativeForVersion('generated', 'poster', 1))?.content).toEqual(
      Buffer.from('poster'),
    );
    expect(await store.getDerivativeForVersion('generated', 'poster', 2)).toBeUndefined();
  });

  it('binds derivative version validation and object key selection to one asset-row read', async () => {
    const blobStore = new MemoryBlobStore();
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore, projectId: 'project-1' });
    const asset = await store.create({
      name: 'poster.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('synthetic-video-v1'),
      metadata: { derivatives: { poster: { mimeType: 'image/jpeg' } } },
      derivatives: {
        poster: { mimeType: 'image/jpeg', content: Buffer.from('synthetic-poster-v1') },
      },
    });
    await store.createVersion(asset.id, { content: Buffer.from('synthetic-video-v2') });
    await store.putDerivative(asset.id, 'poster', {
      mimeType: 'image/jpeg',
      content: Buffer.from('synthetic-poster-v2'),
    });

    const assetFind = prisma.asset.findFirst;
    const versionFind = prisma.assetVersion.findFirst;
    assetFind.mockClear();
    versionFind.mockClear();
    const blobRead = vi.spyOn(blobStore, 'get');

    expect(await store.getDerivativeForVersion(asset.id, 'poster', 1)).toBeUndefined();
    expect(assetFind).toHaveBeenCalledExactlyOnceWith({
      where: { id: asset.id, projectId: 'project-1' },
      select: { contentKey: true, metadata: true },
    });
    expect(versionFind).not.toHaveBeenCalled();
    expect(blobRead).not.toHaveBeenCalled();

    assetFind.mockClear();
    expect((await store.getDerivativeForVersion(asset.id, 'poster', 2))?.content).toEqual(
      Buffer.from('synthetic-poster-v2'),
    );
    expect(assetFind).toHaveBeenCalledExactlyOnceWith({
      where: { id: asset.id, projectId: 'project-1' },
      select: { contentKey: true, metadata: true },
    });
    expect(versionFind).not.toHaveBeenCalled();
    expect(blobRead.mock.calls.map(([key]) => key)).toEqual([
      `assets/${asset.id}/v2.derivatives/poster`,
    ]);
  });

  it('uses existence checks for presigning and does not hide storage permission failures', async () => {
    const blobStore = new MemoryBlobStore();
    const exists = vi.fn(async (key: string) => key.includes('/derivatives/'));
    const presigner = vi.fn(async (key: string) => `https://storage.example/${key}`);
    Object.assign(blobStore, { exists, createPresignedGetUrl: presigner });
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore, projectId: 'project-1' });
    const asset = await store.create({
      name: 'video.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('source'),
      metadata: { derivatives: { poster: { mimeType: 'image/jpeg' } } },
    });
    const get = vi.spyOn(blobStore, 'get');
    const newKey = `assets/${asset.id}/v1.derivatives/poster`;
    const oldKey = `assets/${asset.id}/v1/derivatives/poster`;
    const options = { derivative: 'poster', expiresIn: 60 };
    expect(await store.createPresignedGetUrl(asset.id, options)).toBe(
      `https://storage.example/${oldKey}`,
    );
    expect(exists.mock.calls.map(([key]) => key)).toEqual([newKey, oldKey]);
    expect(get).not.toHaveBeenCalled();
    exists.mockReset().mockResolvedValue(false);
    presigner.mockClear();
    expect(await store.createPresignedGetUrl(asset.id, options)).toBeUndefined();
    expect(presigner).not.toHaveBeenCalled();
    exists.mockReset().mockRejectedValue(new Error('access denied'));
    await expect(store.createPresignedGetUrl(asset.id, options)).rejects.toThrow('access denied');
    expect(exists.mock.calls.map(([key]) => key)).toEqual([newKey]);
    get.mockRejectedValue(new Error('read denied'));
    await expect(store.getDerivative(asset.id, 'poster')).rejects.toThrow('read denied');
    expect(get.mock.calls.map(([key]) => key)).toEqual([newKey]);
    get.mockClear();
    exists.mockClear();
    expect(
      await store.getDerivative(asset.id, 'poster', { projectId: 'project-2' }),
    ).toBeUndefined();
    expect(
      await store.createPresignedGetUrl(asset.id, options, { projectId: 'project-2' }),
    ).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
  });

  it('cleans only newly written keys if a derivative upload fails before the transaction', async () => {
    const blobStore = new MemoryBlobStore();
    const put = vi.spyOn(blobStore, 'put');
    put
      .mockImplementationOnce(async () => undefined)
      .mockRejectedValueOnce(new Error('preview upload failed'));
    const remove = vi.spyOn(blobStore, 'delete');
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore });
    await expect(
      store.create({
        name: 'image.png',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('source'),
        derivatives: { thumbnail: { mimeType: 'image/jpeg', content: Buffer.from('preview') } },
      }),
    ).rejects.toThrow('preview upload failed');
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(remove.mock.calls.map(([key]) => key)).toEqual(put.mock.calls.map(([key]) => key));
    expect(remove.mock.calls[1][0]).toContain('/v1.derivatives/thumbnail');
    expect(remove.mock.calls.every(([key]) => !key.includes('/derivatives/'))).toBe(true);
  });

  it.each(['thumbnail', 'poster', 'waveform'] as const)(
    'persists %s next to a real source file and reads it after restart',
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), 'multimodal-file-derivative-'));
      try {
        const blobStore = new FileSystemBlobStore(root);
        const prisma = createFakePrisma();
        const store = new PrismaAssetStore(prisma as never, { blobStore });
        const created = await store.create({
          name: 'source.png',
          mediaType: 'image',
          mimeType: 'image/png',
          content: Buffer.from('original'),
          derivatives: { [kind]: { mimeType: 'image/png', content: Buffer.from('preview') } },
        });
        const contentKey = `assets/${created.id}/v1`;
        expect((await stat(join(root, contentKey))).isFile()).toBe(true);
        expect((await stat(join(root, `${contentKey}.derivatives`))).isDirectory()).toBe(true);
        expect(await readFile(join(root, `${contentKey}.derivatives/${kind}`))).toEqual(
          Buffer.from('preview'),
        );
        const restarted = new PrismaAssetStore(prisma as never, {
          blobStore: new FileSystemBlobStore(root),
        });
        expect((await restarted.get(created.id))?.content).toEqual(Buffer.from('original'));
        expect(await restarted.getVersionContent(created.id, 1)).toEqual(Buffer.from('original'));
        expect((await restarted.getDerivative(created.id, kind))?.content).toEqual(
          Buffer.from('preview'),
        );
        await blobStore.delete(`${contentKey}.derivatives/${kind}`);
        expect(await restarted.getDerivative(created.id, kind)).toBeUndefined();
        expect(await blobStore.get(contentKey)).toEqual(Buffer.from('original'));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('stores metadata and version bytes behind a BlobStore', async () => {
    const blobStore = new MemoryBlobStore();
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore, projectId: 'project-1' });

    const created = await store.create({
      name: 'prompt.txt',
      mediaType: 'text',
      mimeType: 'text/plain',
      content: Buffer.from('hello'),
      tags: ['prompt'],
      metadata: { durationSeconds: 4.5 },
    });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.sha256).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
    expect(created).toMatchObject({
      latestVersion: 1,
      metadata: { durationSeconds: 4.5, version: 1 },
    });
    expect(await blobStore.get(`assets/${created.id}/v1`)).toEqual(Buffer.from('hello'));

    expect((await store.list())[0]).toMatchObject({ id: created.id, name: 'prompt.txt' });
    expect((await store.get(created.id))?.content).toEqual(Buffer.from('hello'));

    const version = await store.createVersion(created.id, {
      content: Buffer.from('hello v2'),
      metadata: { sourceRunId: 'run-1' },
    });
    expect(version).toMatchObject({ assetId: created.id, version: 2, sizeBytes: 8 });
    expect(await store.getVersionContent(created.id, 2)).toEqual(Buffer.from('hello v2'));
    expect(await store.listVersions(created.id)).toEqual([
      expect.objectContaining({ version: 1, metadata: { durationSeconds: 4.5 } }),
      expect.objectContaining({ version: 2, metadata: { sourceRunId: 'run-1' } }),
    ]);
    expect(await store.get(created.id)).toMatchObject({
      latestVersion: 2,
      metadata: { durationSeconds: 4.5, version: 2 },
    });
    expect(await store.list()).toEqual([
      expect.objectContaining({
        latestVersion: 2,
        metadata: { durationSeconds: 4.5, version: 2 },
      }),
    ]);

    expect((await store.setArchived(created.id, true))?.status).toBe('archived');
    expect((await store.setArchived(created.id, false))?.status).toBe('ready');
  });

  it('deletes every managed source and derivative key without trusting metadata object keys', async () => {
    const blobStore = new MemoryBlobStore();
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, {
      blobStore,
      projectId: 'project-1',
    });
    const created = await store.create({
      name: 'source.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('version-one'),
      metadata: { objectKey: 'unmanaged/keep-me' },
    });
    await store.createVersion(created.id, { content: Buffer.from('version-two') });

    const sources = [`assets/${created.id}/v1`, `assets/${created.id}/v2`];
    const derivativeKinds = ['thumbnail', 'poster', 'waveform', 'final_frame'];
    const managedKeys = new Set(sources);
    for (const source of sources) {
      managedKeys.add(`${source}.derivatives/preview`);
      await blobStore.put(`${source}.derivatives/preview`, Buffer.from('preview'));
      for (const kind of derivativeKinds) {
        for (const key of [`${source}.derivatives/${kind}`, `${source}/derivatives/${kind}`]) {
          managedKeys.add(key);
          await blobStore.put(key, Buffer.from(key));
        }
      }
    }
    await blobStore.put('unmanaged/keep-me', Buffer.from('keep'));
    const remove = vi.spyOn(blobStore, 'delete');

    expect(await store.delete(created.id, { projectId: 'other-project' })).toBe(false);
    expect(remove).not.toHaveBeenCalled();
    expect(await store.delete(created.id, { projectId: 'project-1' })).toBe(true);

    expect(new Set(remove.mock.calls.map(([key]) => key))).toEqual(managedKeys);
    for (const key of managedKeys) expect(await blobStore.get(key)).toBeUndefined();
    expect(await blobStore.get('unmanaged/keep-me')).toEqual(Buffer.from('keep'));
    expect(prisma.asset.delete).toHaveBeenCalledExactlyOnceWith({ where: { id: created.id } });
  });

  it('deletes only matched rows in one transaction and cleans all managed keys after commit', async () => {
    const projectId = randomUUID();
    const ownerId = randomUUID();
    const firstId = randomUUID();
    const secondId = randomUUID();
    const missingId = randomUUID();
    const firstKey = `assets/${firstId}/v1`;
    const currentKey = `assets/${firstId}/v2`;
    const secondKey = `assets/${secondId}/v1`;
    const firstTarget = {
      id: firstId,
      scope: { projectId },
      verifiedOwnership: { projectId, ownerId: null, projectOwnerId: ownerId },
    };
    const secondTarget = { id: secondId, scope: { projectId: null, ownerId } };
    const missingTarget = { id: missingId, scope: { ownerId } };
    const where = {
      OR: [
        {
          id: firstId,
          projectId,
          AND: { projectId, ownerId: null, project: { is: { ownerId } } },
        },
        { id: secondId, projectId: null, ownerId },
        { id: missingId, ownerId },
      ],
    };
    const findMany = vi.fn().mockResolvedValue([
      {
        id: firstId,
        contentKey: currentKey,
        metadata: null,
        versions: [
          {
            contentKey: firstKey,
            metadata: { objectKey: 'unmanaged', derivatives: { '../unmanaged': {} } },
          },
          { contentKey: currentKey, metadata: null },
        ],
      },
      { id: secondId, contentKey: secondKey, metadata: null, versions: [] },
    ]);
    const deleteMany = vi.fn().mockResolvedValue({ count: 2 });
    const transaction = { asset: { findMany, deleteMany } };
    let committed = false;
    const $transaction = vi.fn(async (callback: (tx: typeof transaction) => Promise<unknown>) => {
      const result = await callback(transaction);
      committed = true;
      return result;
    });
    const primary = new MemoryBlobStore();
    const cleanupError = new Error('primary cleanup failed');
    const deleteBatch = vi.fn(async (_keys: readonly string[]) => {
      expect(committed).toBe(true);
      return [
        { key: currentKey, error: cleanupError },
        { key: firstKey, error: cleanupError },
      ];
    });
    Object.assign(primary, { deleteBatch });
    const secondaryDelete = vi.fn(async (_key: string) => {
      expect(committed).toBe(true);
    });
    const store = new PrismaAssetStore({ $transaction } as never, {
      blobStore: primary,
      secondaryBlobStores: [{ delete: secondaryDelete }],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(
        await store.deleteBatch([
          firstTarget,
          secondTarget,
          missingTarget,
          { id: 'legacy-non-uuid', scope: {} },
        ]),
      ).toEqual([firstId, secondId]);
      expect($transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
        isolationLevel: 'Serializable',
      });
      expect(findMany).toHaveBeenCalledExactlyOnceWith({
        where,
        select: {
          id: true,
          contentKey: true,
          metadata: true,
          versions: { select: { contentKey: true, metadata: true } },
        },
      });
      expect(deleteMany).toHaveBeenCalledExactlyOnceWith({
        where: { ...where, id: { in: [firstId, secondId] } },
      });
      const expectedKeys = [currentKey, firstKey, secondKey].flatMap((key) => [
        key,
        `${key}.derivatives/preview`,
        ...['thumbnail', 'poster', 'waveform', 'final_frame'].flatMap((kind) => [
          `${key}.derivatives/${kind}`,
          `${key}/derivatives/${kind}`,
        ]),
      ]);
      expect(deleteBatch).toHaveBeenCalledTimes(1);
      expect(deleteBatch.mock.calls[0]![0].slice().sort()).toEqual(expectedKeys.sort());
      expect(secondaryDelete.mock.calls.map(([key]) => key).sort()).toEqual(expectedKeys);
      expect(warn).toHaveBeenCalledExactlyOnceWith('[asset] 批量清理未完全确认，可能留下孤立对象', {
        storeIndex: 0,
        failedObjectCount: 2,
        totalObjectCount: expectedKeys.length,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('confirms a database UUID once using the spelling of the first request', async () => {
    const id = 'bcdef012-3456-4789-8abc-def012345678';
    const asset = {
      findMany: vi
        .fn()
        .mockResolvedValue([{ id, contentKey: 'assets/fixture/v1', metadata: null, versions: [] }]),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    };
    const $transaction = (callback: (tx: { asset: typeof asset }) => Promise<unknown>) =>
      callback({ asset });
    const store = new PrismaAssetStore({ $transaction } as never, new MemoryBlobStore());
    await expect(
      store.deleteBatch([
        { id: id.toUpperCase(), scope: {} },
        { id, scope: {} },
      ]),
    ).resolves.toEqual([id.toUpperCase()]);
    expect(asset.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('leaves rows outside the configured scope or verified ownership untouched', async () => {
    const projectId = randomUUID();
    const otherProjectId = randomUUID();
    const ownerId = randomUUID();
    const id = randomUUID();
    const current = {
      ownerId: null as string | null,
      projectOwnerId: randomUUID(),
    };
    type ScopedTarget = {
      id: string;
      projectId: string;
      AND?: { projectId: string; ownerId: string | null; project: { is: { ownerId: string } } };
    };
    const findMany = vi.fn(
      async ({ where }: { where: { projectId: string; OR: ScopedTarget[] } }) => {
        const matches = where.OR.some(({ id: targetId, projectId: targetProjectId, AND }) => {
          if (targetId !== id || targetProjectId !== projectId || where.projectId !== projectId)
            return false;
          return (
            !AND ||
            (AND.projectId === projectId &&
              AND.ownerId === current.ownerId &&
              AND.project.is.ownerId === current.projectOwnerId)
          );
        });
        return matches ? [{ id, contentKey: `assets/${id}/v1`, metadata: null, versions: [] }] : [];
      },
    );
    const deleteMany = vi.fn();
    const transaction = { asset: { findMany, deleteMany } };
    const $transaction = vi.fn((callback: (tx: typeof transaction) => Promise<unknown>) =>
      callback(transaction),
    );
    const blobStore = new MemoryBlobStore();
    const remove = vi.spyOn(blobStore, 'delete');
    const store = new PrismaAssetStore({ $transaction } as never, { blobStore, projectId });

    await expect(store.deleteBatch([])).resolves.toEqual([]);
    await expect(store.deleteBatch([{ id: 'legacy-non-uuid', scope: {} }])).resolves.toEqual([]);
    expect($transaction).not.toHaveBeenCalled();
    const targets = [
      { id, scope: { projectId: otherProjectId } },
      {
        id,
        scope: { projectId },
        verifiedOwnership: { projectId, ownerId: null, projectOwnerId: ownerId },
      },
    ];
    await expect(store.deleteBatch(targets)).resolves.toEqual([]);
    expect(findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          projectId,
          OR: [
            { id, projectId: otherProjectId },
            { id, projectId, AND: { projectId, ownerId: null, project: { is: { ownerId } } } },
          ],
        },
      }),
    );
    current.projectOwnerId = ownerId;
    current.ownerId = randomUUID();
    await expect(store.deleteBatch(targets)).resolves.toEqual([]);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('rejects a partial metadata delete and does not start object cleanup', async () => {
    const id = randomUUID();
    const findMany = vi
      .fn()
      .mockResolvedValue([{ id, contentKey: `assets/${id}/v1`, metadata: null, versions: [] }]);
    const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
    const transaction = { asset: { findMany, deleteMany } };
    const $transaction = vi.fn((callback: (tx: typeof transaction) => Promise<unknown>) =>
      callback(transaction),
    );
    const blobStore = new MemoryBlobStore();
    const remove = vi.spyOn(blobStore, 'delete');
    const store = new PrismaAssetStore({ $transaction } as never, { blobStore });

    await expect(store.deleteBatch([{ id, scope: {} }])).rejects.toThrow(
      'Asset batch deletion conflict',
    );
    expect(deleteMany).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
  });

  it('does not expose assets from another project', async () => {
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, {
      blobStore: new MemoryBlobStore(),
      projectId: 'project-1',
    });
    expect(await store.get('missing')).toBeUndefined();
    expect(await store.update('missing', { name: 'x' })).toBeUndefined();
    expect(await store.setArchived('missing', true)).toBeUndefined();
  });

  it('can explicitly scope global owner assets without widening to other projects', async () => {
    const prisma = createFakePrisma();
    const store = new PrismaAssetStore(prisma as never, { blobStore: new MemoryBlobStore() });

    await store.get('missing', { projectId: null, ownerId: 'owner-1' });

    expect(prisma.asset.findFirst).toHaveBeenLastCalledWith({
      where: { id: 'missing', projectId: null, ownerId: 'owner-1' },
      include: { owner: { select: { role: true } } },
    });
  });
});

describe('asset index queries', () => {
  it('filters by query, media type, tags, status, and paginates without exposing bytes', async () => {
    const store = new MemoryAssetStore();
    await store.create({
      projectId: 'project-1',
      name: '产品图.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('image'),
      tags: ['Product', 'Hero'],
      metadata: { aliases: ['主视觉'] },
    });
    const archived = await store.create({
      projectId: 'project-1',
      name: '旁白.txt',
      mediaType: 'text',
      mimeType: 'text/plain',
      content: Buffer.from('text'),
      tags: ['script'],
    });
    await store.setArchived(archived.id, true, { projectId: 'project-1' });
    await store.create({
      projectId: 'project-1',
      name: '场景.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('scene'),
      tags: ['Scene'],
    });

    const filtered = await store.list(
      { projectId: 'project-1' },
      { query: '主视觉', mediaType: 'image', tags: ['product'], status: 'ready' },
    );
    expect(filtered).toHaveLength(1);
    expect(filtered[0]).toMatchObject({ name: '产品图.png', mediaType: 'image' });
    expect(filtered[0]).not.toHaveProperty('content');

    const page = await store.list(
      { projectId: 'project-1' },
      { mediaType: 'image', page: 2, pageSize: 1 },
    );
    expect(page).toHaveLength(1);
    expect(await store.count({ projectId: 'project-1' }, { mediaType: 'image' })).toBe(2);
  });

  it('derives the latest version from the immutable version index', async () => {
    const store = new MemoryAssetStore();
    const asset = await store.create({
      projectId: 'project-versions',
      name: 'reference.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('v1'),
      metadata: { source: 'test', version: 99 },
    });
    expect(asset).toMatchObject({ latestVersion: 1, metadata: { source: 'test', version: 1 } });

    await store.createVersion(
      asset.id,
      { content: Buffer.from('v2') },
      { projectId: 'project-versions' },
    );
    const listed = await store.list({ projectId: 'project-versions' });
    expect(listed[0]).toMatchObject({ latestVersion: 2, metadata: { source: 'test', version: 2 } });
  });

  it('deletes source, versions, and derivatives from both primary and secondary local stores', async () => {
    const primary = new MemoryBlobStore();
    const localDir = await mkdtemp(join(tmpdir(), 'canvas-secondary-blobs-'));
    try {
      const localStore = new FileSystemBlobStore(localDir);
      const prisma = createFakePrisma();
      const store = new PrismaAssetStore(prisma as never, {
        blobStore: primary,
        secondaryBlobStores: [localStore],
        projectId: 'project-dual-delete',
      });

      const asset = await store.create({
        name: 'scene.png',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('v1-content'),
        derivatives: { thumbnail: { mimeType: 'image/jpeg', content: Buffer.from('thumb-v1') } },
      });
      await store.createVersion(
        asset.id,
        { content: Buffer.from('v2-content') },
        { projectId: 'project-dual-delete' },
      );
      const v1Key = `assets/${asset.id}/v1`;
      const v1ThumbKey = `assets/${asset.id}/v1.derivatives/thumbnail`;
      const v2Key = `assets/${asset.id}/v2`;

      // 模拟切换到对象存储后，本地仍保留一份历史副本。
      await localStore.put(v1Key, Buffer.from('v1-local'));
      await localStore.put(v1ThumbKey, Buffer.from('thumb-local'));
      await localStore.put(v2Key, Buffer.from('v2-local'));

      expect(await store.delete(asset.id, { projectId: 'project-dual-delete' })).toBe(true);
      expect(await primary.exists(v1Key)).toBe(false);
      expect(await primary.exists(v1ThumbKey)).toBe(false);
      expect(await primary.exists(v2Key)).toBe(false);
      expect(await localStore.exists(v1Key)).toBe(false);
      expect(await localStore.exists(v1ThumbKey)).toBe(false);
      expect(await localStore.exists(v2Key)).toBe(false);
    } finally {
      await rm(localDir, { recursive: true, force: true });
    }
  });
});

type FakeAsset = {
  id: string;
  projectId: string | null;
  ownerId: string | null;
  name: string;
  mediaType: string;
  mimeType: string;
  sizeBytes: bigint;
  sha256: string | null;
  status: string;
  contentKey: string;
  tags: string[];
  metadata?: Record<string, unknown> | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type FakeVersion = {
  id: string;
  assetId: string;
  version: number;
  sizeBytes: bigint;
  sha256: string | null;
  contentKey: string;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
};

function createFakePrisma() {
  const assets = new Map<string, FakeAsset>();
  const versions = new Map<string, FakeVersion>();
  const now = () => new Date();
  const asset = {
    create: vi.fn(async ({ data }: { data: Partial<FakeAsset> & { id: string } }) => {
      const row = {
        projectId: null,
        ownerId: null,
        status: 'READY',
        tags: [],
        archivedAt: null,
        createdAt: now(),
        updatedAt: now(),
        ...data,
      } as FakeAsset;
      assets.set(row.id, row);
      return row;
    }),
    findMany: vi.fn(async ({ where }: { where?: { projectId?: string } } = {}) =>
      [...assets.values()].filter((row) => !where?.projectId || row.projectId === where.projectId),
    ),
    findFirst: vi.fn(async ({ where }: { where: { id: string; projectId?: string } }) => {
      const row = assets.get(where.id);
      return row && (!where.projectId || row.projectId === where.projectId) ? row : null;
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<FakeAsset> }) => {
      const row = assets.get(where.id);
      if (!row) throw new Error('not found');
      Object.assign(row, data, { updatedAt: now() });
      return row;
    }),
    delete: vi.fn(async ({ where }: { where: { id: string } }) => {
      const row = assets.get(where.id);
      if (!row) throw new Error('not found');
      assets.delete(where.id);
      for (const [key, version] of versions) {
        if (version.assetId === where.id) versions.delete(key);
      }
      return row;
    }),
  };
  const assetVersion = {
    create: vi.fn(
      async ({ data }: { data: Partial<FakeVersion> & { assetId: string; version: number } }) => {
        const row = {
          id: `${data.assetId}-${data.version}`,
          sizeBytes: 0n,
          sha256: null,
          metadata: null,
          createdAt: now(),
          ...data,
        } as FakeVersion;
        versions.set(`${row.assetId}:${row.version}`, row);
        return row;
      },
    ),
    findFirst: vi.fn(
      async ({
        where,
        orderBy,
      }: {
        where: { assetId: string; version?: number };
        orderBy?: unknown;
      }) => {
        const matching = [...versions.values()].filter(
          (row) =>
            row.assetId === where.assetId &&
            (where.version === undefined || row.version === where.version),
        );
        if (orderBy) return matching.sort((a, b) => b.version - a.version)[0] ?? null;
        return matching[0] ?? null;
      },
    ),
    findMany: vi.fn(async ({ where }: { where: { assetId: string } }) =>
      [...versions.values()]
        .filter((row) => row.assetId === where.assetId)
        .sort((a, b) => a.version - b.version),
    ),
  };
  const prisma = {
    asset,
    assetVersion,
    $transaction: vi.fn(async (callback: (transaction: typeof prisma) => unknown) =>
      callback(prisma),
    ),
  };
  return prisma;
}
