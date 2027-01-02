import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  createProviderAssetAccessToken,
  createProviderAssetUrlSignerFromEnvironment,
  providerAssetAccessPath,
} from '@multimodal-canvas/credential-crypto';
import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBlobStore, PrismaAssetStore, S3BlobStore, uploadDigest } from './assets';
import { buildApp } from './fixtures/test-app';
import { TestAuthContext } from './fixtures/auth-session';
import { MemoryAuthStore } from './auth-store';
import { MemoryProjectStore } from './projects';
import { FfmpegMediaDerivativeGenerator, FfprobeMediaMetadataExtractor } from './media';
import { LocalUploadVolume, UPLOAD_CACHE_MS, localUploadConfig } from './local-uploads';
import { UploadArchiver } from './upload-archiver';
import { LOCAL_SESSION_PREFIX, PrismaUploadSessionStore } from './upload-sessions';

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const metadata = {
  name: 'test.png',
  mimeType: 'image/png',
  sizeBytes: png.length,
  sha256: createHash('sha256').update(png).digest('hex'),
};
const input = { ...metadata, mediaType: 'image' as const, content: png, localUpload: {} };
const temporary: string[] = [];

function multipartPart({
  name = '项目图.png',
  field = 'file',
  mimeType = 'image/png',
  content = png,
}: { name?: string; field?: string; mimeType?: string; content?: Buffer } = {}) {
  return Buffer.concat([
    Buffer.from(
      `--sample\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    ),
    content,
    Buffer.from('\r\n'),
  ]);
}

const multipartContentType = 'multipart/form-data; boundary=sample';
const multipartEnd = Buffer.from('--sample--\r\n');

afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 单个合成上传的会话、固定版本与当前资产。存储走真实文件系统，远端仅用内存。
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'upload-volume-'));
  temporary.push(root);
  const volume = new LocalUploadVolume(root);
  await volume.initialize();
  const sessions = new Map<string, Record<string, unknown>>();
  type Row = Record<string, unknown>;
  let asset: Row | undefined;
  let version: Row | undefined;
  const findAsset = async ({ where }: { where: Row }) =>
    asset && where.id === asset.id && (!where.ownerId || where.ownerId === asset.ownerId)
      ? asset
      : null;
  const client = {
    uploadSession: {
      create: async ({ data }: { data: Row }) => {
        const row = { ownerId: null, ...data };
        sessions.set(String(data.uploadId), row);
        return row;
      },
      findFirst: async ({ where }: { where: Row }) => {
        const row = sessions.get(String(where.uploadId));
        return row && (!where.ownerId || row.ownerId === where.ownerId) ? row : null;
      },
      findUnique: async ({ where }: { where: Row }) => sessions.get(String(where.uploadId)),
      deleteMany: async ({ where }: { where: Row }) => {
        const id = String(where.uploadId);
        const row = sessions.get(id);
        if (!row || row.ownerId !== where.ownerId || row.sha256 !== where.sha256)
          return { count: 0 };
        return { count: Number(sessions.delete(id)) };
      },
    },
    asset: {
      create: async ({ data }: { data: Row }) =>
        (asset = {
          ownerId: null,
          projectId: null,
          status: 'READY',
          archivedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        }),
      findFirst: findAsset,
      findUnique: findAsset,
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        if (!asset || where.contentKey !== asset.contentKey || where.updatedAt !== asset.updatedAt)
          return { count: 0 };
        Object.assign(asset, data);
        return { count: 1 };
      },
    },
    assetVersion: {
      create: async ({ data }: { data: Row }) => (version = { id: randomUUID(), ...data }),
      findFirst: async ({ where }: { where: Row }) =>
        version && Object.entries(where).every(([key, value]) => version?.[key] === value)
          ? { ...version, asset }
          : null,
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
  };
  const prisma = client as unknown as PrismaClient;
  const remote = Object.assign(new MemoryBlobStore(), {
    createPresignedGetUrl: vi.fn(async () => 'https://storage.invalid/file'),
  });
  const put = vi.spyOn(remote, 'put');
  const get = vi.spyOn(remote, 'get');
  const head = vi.spyOn(remote, 'head');
  const archiveUpload = vi.fn(
    (key: string, data: Buffer, _signal?: AbortSignal, _mimeType?: string) => remote.put(key, data),
  );
  const generator = {
    generate: vi.fn(async () => [
      { kind: 'thumbnail' as const, mimeType: 'image/jpeg', content: Buffer.from('thumb') },
    ]),
  };
  const warn = vi.fn();
  const options = {
    volume,
    prisma,
    remote: { archiveUpload, delete: remote.delete.bind(remote) },
    generator,
    warn,
  };
  const assets = new PrismaAssetStore(prisma, {
    blobStore: remote,
    localUploads: volume,
    keyPrefix: 'fixtures/uploads',
  });
  const uploads = new PrismaUploadSessionStore(prisma, {
    blobStore: remote,
    localStore: volume.sessions,
    localFirst: true,
  });
  return {
    volume,
    root,
    assets,
    uploads,
    prisma,
    remote,
    put,
    get,
    head,
    archiveUpload,
    warn,
    options,
    generator,
    remove: () => {
      asset = undefined;
      version = undefined;
    },
    replace: () => {
      if (asset) asset.contentKey = 'other/v2';
    },
  };
}

describe('local upload lifecycle', () => {
  it('forwards ranged reads to remote storage only while the local miss is still needed', async () => {
    const f = await fixture();
    const key = 'fixture/v1';
    const range = { start: 2, end: 4 };
    await f.remote.put(key, png);
    const store = f.volume.readThrough(f.remote);
    const remoteOpen = vi.spyOn(f.remote, 'open');
    const active = new AbortController();
    expect((await store.open!(key, range, png.length, active.signal))?.read()).toEqual(
      png.subarray(2, 5),
    );
    expect(remoteOpen).toHaveBeenCalledExactlyOnceWith(key, range, png.length, active.signal);

    const cancelled = new AbortController();
    vi.spyOn(f.volume.objects, 'open').mockImplementationOnce(async () => {
      cancelled.abort();
      return undefined;
    });
    await expect(store.open!(key, range, png.length, cancelled.signal)).rejects.toBe(
      cancelled.signal.reason,
    );
    expect(remoteOpen).toHaveBeenCalledTimes(1);

    const headCancelled = new AbortController();
    vi.spyOn(f.volume.objects, 'head').mockImplementationOnce(async () => {
      headCancelled.abort();
      return undefined;
    });
    await expect(store.head!(key, headCancelled.signal)).rejects.toBe(headCancelled.signal.reason);
    expect(f.head).not.toHaveBeenCalled();
  });

  it('keeps a freshly uploaded project image readable to the provider during a stalled and failed storage PUT', async () => {
    const f = await fixture();
    vi.stubEnv('API_JWT_SECRET', randomUUID());
    const secret = randomUUID();
    vi.stubEnv('ASSET_ACCESS_URL_SECRET', secret);
    const sign = createProviderAssetUrlSignerFromEnvironment({
      CANVAS_WEB_URL: 'https://canvas.example.com',
      ASSET_ACCESS_URL_SECRET: secret,
    })!;
    const auth = new TestAuthContext();
    const owner = await auth.session({ email: 'fixture@example.test' });
    const projectStore = new MemoryProjectStore();
    const project = await projectStore.create({ name: 'fixture' }, { ownerId: owner.user.id });
    const app = buildApp({
      ...auth.appOptions,
      logger: false,
      assetStore: f.assets,
      projectStore,
      localFirstUploads: true,
    });
    let startPut!: () => void;
    let failPut!: () => void;
    const started = new Promise<void>((resolve) => (startPut = resolve));
    const stalled = new Promise<void>((resolve) => (failPut = resolve));
    f.archiveUpload.mockImplementationOnce(async () => {
      startPut();
      await stalled;
      throw new Error('offline');
    });
    const archiver = new UploadArchiver(f.options);
    try {
      const upload = await app.inject({
        method: 'POST',
        url: `/v1/assets/uploads/project/${project.id}`,
        headers: {
          authorization: `Bearer ${owner.accessToken}`,
          'content-type': multipartContentType,
        },
        payload: Buffer.concat([multipartPart(), multipartEnd]),
      });
      expect(upload.statusCode).toBe(201);
      const { asset } = upload.json();
      const signed = new URL(
        sign({
          ownerId: owner.user.id,
          projectId: project.id,
          assetId: asset.id,
          version: asset.latestVersion,
        }),
      );
      const url = signed.pathname + signed.search;
      const scan = archiver.run();
      await Promise.race([
        started,
        scan.then(() => {
          throw new Error('archive did not start');
        }),
      ]);
      const first = await app.inject({ url, headers: { range: 'bytes=0-0' } });
      expect(first.statusCode).toBe(206);
      expect(first.headers['content-range']).toBe(`bytes 0-0/${png.length}`);
      expect(first.rawPayload).toEqual(png.subarray(0, 1));
      failPut();
      await scan;
      expect(f.warn).toHaveBeenCalledWith('upload_archive_pending');
      expect(await f.volume.pendingIds()).toEqual([asset.id]);
      const full = await app.inject({ url });
      expect(full.statusCode).toBe(200);
      expect(full.headers['content-type']).toMatch(/^image\/png/);
      expect(full.rawPayload).toEqual(png);
      expect(f.head).not.toHaveBeenCalled();
      expect(f.get).not.toHaveBeenCalled();
      expect(f.remote.createPresignedGetUrl).not.toHaveBeenCalled();
    } finally {
      failPut();
      await archiver.close();
      await app.close();
    }
  });

  it('serves the same frozen provider reference before object storage archival and after cache eviction', async () => {
    const f = await fixture();
    const secret = randomUUID();
    vi.stubEnv('ASSET_ACCESS_URL_SECRET', secret);
    const authStore = new MemoryAuthStore();
    const owner = await authStore.createUser({
      email: 'fixture@example.test',
      displayName: 'Owner',
    });
    const projectStore = new MemoryProjectStore();
    const project = await projectStore.create({ name: 'fixture' }, { ownerId: owner.id });
    const { id } = await f.assets.create({ ...input, ownerId: owner.id, projectId: project.id });
    const app = buildApp({ logger: false, assetStore: f.assets, authStore, projectStore });
    try {
      const token = createProviderAssetAccessToken(
        {
          ownerId: owner.id,
          projectId: project.id,
          assetId: id,
          version: 1,
          expiresAt: Date.now() + 60_000,
        },
        secret,
      );
      const url = providerAssetAccessPath(id, 1) + '?access_token=' + encodeURIComponent(token);
      const first = await app.inject({ method: 'GET', url, headers: { range: 'bytes=2-4' } });
      expect(first.statusCode).toBe(206);
      expect(first.rawPayload).toEqual(png.subarray(2, 5));
      expect(f.head).not.toHaveBeenCalled();
      expect(f.put).not.toHaveBeenCalled();
      await new UploadArchiver(f.options).run();
      await f.volume.sweep(Date.now() + UPLOAD_CACHE_MS + 1_000);
      const second = await app.inject({ method: 'GET', url });
      expect(second.statusCode).toBe(200);
      expect(second.rawPayload).toEqual(png);
      expect(f.head).toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('probes and generates a poster from the original volume path without copying it to tmp', async () => {
    const f = await fixture();
    const { id } = await f.assets.create(input);
    const job = (await f.volume.load(id))!;
    const localSource = f.volume.objects.mediaSource(job.key);
    const media = { content: png, mediaType: 'video' as const, mimeType: 'video/mp4', localSource };
    const probe = new FfprobeMediaMetadataExtractor({
      runner: async (_, args) => {
        expect(args.at(-1)).toBe(localSource);
        return JSON.stringify({ format: { duration: '12.5' } });
      },
    });
    expect(await probe.extract(media)).toMatchObject({ durationSeconds: 12.5 });
    const generator = new FfmpegMediaDerivativeGenerator({
      runner: async (_, args) => {
        expect(args[args.indexOf('-i') + 1]).toBe(localSource);
        return Buffer.from('poster');
      },
    });
    expect(await generator.generate(media)).toMatchObject([{ kind: 'poster' }]);
    expect(await f.volume.objects.get(job.key)).toEqual(png);
  });

  it('checks large files across chunk boundaries without changing the upload digest', async () => {
    const content = Buffer.alloc(4 * 1024 * 1024 + 1, 23);
    for (const algorithm of ['sha256', 'md5'] as const) {
      expect(await uploadDigest(content, algorithm)).toEqual(
        createHash(algorithm).update(content).digest(),
      );
    }
  });

  it('consumes a session once even when complete requests overlap', async () => {
    const f = await fixture();
    const { uploadId } = await f.uploads.create({ ...input, tags: [] });
    await f.uploads.putContent(uploadId, png);
    const complete = () => f.assets.create({ ...input, localUpload: { uploadId } });
    const results = await Promise.allSettled([complete(), complete()]);
    expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((item) => item.status === 'rejected')).toMatchObject({
      reason: { code: 'UPLOAD_CONFLICT' },
    });
    expect(f.put).not.toHaveBeenCalled();
  });

  it('archives the original even if the local preview write fails, retaining the pending task', async () => {
    const f = await fixture();
    const { id } = await f.assets.create(input);
    const job = (await f.volume.load(id))!;
    vi.spyOn(f.volume.objects, 'put').mockRejectedValueOnce(new Error('disk full'));
    await new UploadArchiver(f.options).run();
    expect(await f.remote.get(job.key)).toEqual(png);
    expect(await f.volume.pendingIds()).toEqual([id]);
    expect(await f.volume.objects.get(job.key)).toEqual(png);
  });

  it('completes locally, serves the signed fixed version and reopens after restart', async () => {
    const f = await fixture();
    const app = buildApp({
      logger: false,
      assetStore: f.assets,
      uploadSessionStore: f.uploads,
      localFirstUploads: true,
      s3DownloadMode: 'direct',
      mediaDerivativeGenerator: f.generator,
      mediaMetadataExtractor: { extract: async () => ({ width: 128 }) },
    });
    try {
      const init = await app.inject({
        method: 'POST',
        url: '/v1/assets/uploads/init',
        payload: metadata,
      });
      expect(init.statusCode).toBe(201);
      const { uploadId, uploadUrl, completeUrl } = init.json();
      const put = (payload: Buffer) =>
        app.inject({
          method: 'PUT',
          url: uploadUrl,
          headers: { 'content-type': 'application/octet-stream' },
          payload,
        });
      expect((await put(Buffer.alloc(png.length))).statusCode).toBe(400);
      expect((await put(png)).statusCode).toBe(204);
      const file = join(f.root, LOCAL_SESSION_PREFIX, uploadId);
      const before = await stat(file);
      const complete = () =>
        app.inject({ method: 'POST', url: completeUrl, payload: { ...metadata, uploadId } });
      const response = await complete();
      expect(response.statusCode).toBe(201);
      const { asset } = response.json();
      expect(asset).toMatchObject({
        latestVersion: 1,
        sha256: metadata.sha256,
        metadata: { width: 128 },
      });
      expect(asset).not.toHaveProperty('contentKey');
      expect((await complete()).statusCode).toBe(404);
      expect(await f.volume.sessions.get(`${LOCAL_SESSION_PREFIX}/${uploadId}`)).toBeUndefined();
      const job = (await f.volume.load(asset.id))!;
      expect((await stat(join(f.root, 'objects', job.key))).ino).toBe(before.ino);
      const signed = await app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        payload: { version: 1 },
      });
      expect(signed.statusCode).toBe(200);
      const url = signed.json().url;
      expect(url).toContain('/versions/1/content?');
      const streamed = await app.inject({ method: 'GET', url, headers: { range: 'bytes=2-4' } });
      expect(streamed.statusCode).toBe(206);
      expect(streamed.rawPayload).toEqual(png.subarray(2, 5));
      expect(
        (await app.inject({ method: 'HEAD', url: asset.contentUrl })).headers['content-length'],
      ).toBe('8');
      expect(await f.assets.hasContent(asset.id, { version: 1 })).toBe(true);
      expect(await f.assets.getVersionContent(asset.id, 1, { ownerId: 'other' })).toBeUndefined();
      expect(f.remote.createPresignedGetUrl).not.toHaveBeenCalled();
      expect(f.put).not.toHaveBeenCalled();
      expect(f.get).not.toHaveBeenCalled();
      expect(f.head).not.toHaveBeenCalled();
      expect(f.generator.generate).not.toHaveBeenCalled();

      const restarted = new LocalUploadVolume(f.root);
      await restarted.initialize();
      const reopened = new PrismaAssetStore(f.prisma, {
        blobStore: f.remote,
        localUploads: restarted,
      });
      expect(await reopened.getVersionContent(asset.id, 1)).toEqual(png);
      await new UploadArchiver({ ...f.options, volume: restarted }).run();
      expect(f.warn).not.toHaveBeenCalled();
      expect(await restarted.pendingIds()).toEqual([]);
      expect(f.archiveUpload.mock.calls.map(([key, , , mimeType]) => [key, mimeType])).toEqual([
        [job.key, 'image/png'],
        [job.key + '.derivatives/thumbnail', 'image/jpeg'],
      ]);
      expect((await reopened.getDerivative(asset.id, 'thumbnail'))?.content.toString()).toBe(
        'thumb',
      );
      const source = await reopened.getContentSource(asset.id);
      await restarted.sweep(Date.now() + UPLOAD_CACHE_MS + 10_000);
      expect(await restarted.objects.exists(job.key)).toBe(false);
      expect(await reopened.getVersionContent(asset.id, 1)).toEqual(png);
      expect(await reopened.createPresignedGetUrl(asset.id, { expiresIn: 60 })).toBe(
        'https://storage.invalid/file',
      );
      expect((await source!.open())?.read()).toEqual(png);
    } finally {
      await app.close();
    }
  });

  it('uses local storage for multipart manual uploads and preserves the ordinary create path', async () => {
    const f = await fixture();
    const app = buildApp({
      logger: false,
      assetStore: f.assets,
      localFirstUploads: true,
      mediaDerivativeGenerator: f.generator,
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/assets/uploads',
        headers: { 'content-type': 'multipart/form-data; boundary=sample' },
        payload: Buffer.concat([
          Buffer.from(
            '--sample\r\nContent-Disposition: form-data; name="file"; filename="test.png"\r\nContent-Type: image/png\r\n\r\n',
          ),
          png,
          Buffer.from('\r\n--sample--\r\n'),
        ]),
      });
      expect(response.statusCode).toBe(201);
      expect(f.put).not.toHaveBeenCalled();
      expect(f.generator.generate).not.toHaveBeenCalled();
      await f.assets.create({ ...input, localUpload: undefined });
      expect(f.put).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('uploads a UTF-8 image into its project and serves its fixed version before archival', async () => {
    const f = await fixture();
    vi.stubEnv('API_JWT_SECRET', 'synthetic-test-secret');
    const auth = new TestAuthContext();
    const owner = await auth.session({ email: 'owner@example.test' });
    const headers = { authorization: `Bearer ${owner.accessToken}` };
    const projectStore = new MemoryProjectStore();
    const project = await projectStore.create(
      { name: 'Upload fixture' },
      { ownerId: owner.user.id },
    );
    const app = buildApp({
      ...auth.appOptions,
      projectStore,
      logger: false,
      assetStore: f.assets,
      localFirstUploads: true,
      mediaDerivativeGenerator: f.generator,
    });
    try {
      const canvas = await app.inject({ url: `/v1/projects/${project.id}/canvas`, headers });
      expect(canvas.statusCode).toBe(200);
      expect(canvas.json()).toMatchObject({ imageUploadMode: 'project-multipart' });

      const response = await app.inject({
        method: 'POST',
        url: `/v1/assets/uploads/project/${project.id}`,
        headers: { ...headers, 'content-type': multipartContentType },
        payload: Buffer.concat([multipartPart(), multipartEnd]),
      });
      expect(response.statusCode).toBe(201);
      const { asset } = response.json();
      expect(asset).toMatchObject({
        name: '项目图.png',
        mediaType: 'image',
        mimeType: 'image/png',
        latestVersion: 1,
        sha256: metadata.sha256,
      });
      expect(asset).not.toHaveProperty('content');
      expect(asset).not.toHaveProperty('contentKey');
      const row = await f.prisma.asset.findFirst({ where: { id: asset.id } });
      expect(row).toMatchObject({ projectId: project.id, ownerId: owner.user.id });
      const job = (await f.volume.load(asset.id))!;
      expect(await f.volume.pendingIds()).toEqual([asset.id]);
      expect(await f.volume.objects.get(job.key)).toEqual(png);
      const read = await app.inject({ url: `/v1/assets/${asset.id}/versions/1/content`, headers });
      expect(read.statusCode).toBe(200);
      expect(read.rawPayload).toEqual(png);
      expect(f.put).not.toHaveBeenCalled();
      expect(f.get).not.toHaveBeenCalled();
      expect(f.head).not.toHaveBeenCalled();
      expect(f.generator.generate).not.toHaveBeenCalled();

      await new UploadArchiver(f.options).run();
      expect(await f.volume.pendingIds()).toEqual([]);
      expect(await f.remote.get(job.key)).toEqual(png);
    } finally {
      await app.close();
    }
  });

  it('rejects project uploads without ownership and invalid multipart inputs before storage', async () => {
    const f = await fixture();
    vi.stubEnv('API_JWT_SECRET', 'synthetic-test-secret');
    const auth = new TestAuthContext();
    const owner = await auth.session({ email: 'owner@example.test' });
    const other = await auth.session({ email: 'other@example.test' });
    const projectStore = new MemoryProjectStore();
    const project = await projectStore.create(
      { name: 'Upload fixture' },
      { ownerId: owner.user.id },
    );
    const create = vi.spyOn(f.assets, 'create');
    const app = buildApp({
      ...auth.appOptions,
      projectStore,
      logger: false,
      assetStore: f.assets,
      localFirstUploads: true,
    });
    const upload = (parts: Buffer[], token?: string, requestHeaders: Record<string, string> = {}) =>
      app.inject({
        method: 'POST',
        url: `/v1/assets/uploads/project/${project.id}`,
        headers: {
          'content-type': multipartContentType,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...requestHeaders,
        },
        payload: Buffer.concat([...parts, multipartEnd]),
      });
    try {
      expect((await upload([multipartPart()])).statusCode).toBe(401);
      expect((await upload([multipartPart()], other.accessToken)).statusCode).toBe(404);
      const invalid = [
        [multipartPart({ field: 'wrong' })],
        [multipartPart({ content: Buffer.alloc(0) })],
        [multipartPart({ name: 'x'.repeat(241) })],
        [multipartPart(), multipartPart()],
      ];
      for (const parts of invalid)
        expect((await upload(parts, owner.accessToken)).statusCode).toBe(400);
      expect(
        (await upload([multipartPart({ mimeType: 'video/mp4' })], owner.accessToken)).statusCode,
      ).toBe(415);
      const malformed = await upload([multipartPart()], owner.accessToken, {
        'content-type': 'multipart/form-data',
      });
      expect(malformed.statusCode).toBe(400);
      const tooLarge = await upload([multipartPart()], owner.accessToken, {
        'content-length': String(513 * 1024 * 1024 + 1),
      });
      expect(tooLarge.statusCode).toBe(413);
      expect(tooLarge.json()).toMatchObject({ code: 'upload_too_large' });
      expect(create).not.toHaveBeenCalled();
      expect(await f.volume.pendingIds()).toEqual([]);

      vi.spyOn(f.volume.objects, 'put').mockRejectedValueOnce(
        Object.assign(new Error('full'), { code: 'ENOSPC' }),
      );
      const full = await upload([multipartPart()], owner.accessToken);
      expect(full.statusCode).toBe(507);
      expect(full.json()).toMatchObject({ code: 'upload_storage_full' });
      const pending = await f.volume.pendingIds();
      expect(pending).toHaveLength(1);
      expect(await f.prisma.asset.findFirst({ where: { id: pending[0] } })).toBeNull();
      await new UploadArchiver({
        ...f.options,
        now: () => Date.now() + UPLOAD_CACHE_MS + 60_000,
      }).run();
      expect(f.put).not.toHaveBeenCalled();
      expect(await f.volume.pendingIds()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('omits the capability and rejects project multipart when local-first is disabled', async () => {
    const projectStore = new MemoryProjectStore();
    const project = await projectStore.create({ name: 'Upload fixture' });
    const app = buildApp({ logger: false, projectStore, localFirstUploads: false });
    try {
      const canvas = await app.inject({ url: `/v1/projects/${project.id}/canvas` });
      expect(canvas.statusCode).toBe(200);
      expect(canvas.json()).not.toHaveProperty('imageUploadMode');
      const upload = await app.inject({
        method: 'POST',
        url: `/v1/assets/uploads/project/${project.id}`,
        headers: { 'content-type': multipartContentType },
        payload: Buffer.concat([multipartPart(), multipartEnd]),
      });
      expect(upload.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('survives outages and only evicts verified copies after the retention period', async () => {
    const f = await fixture();
    let now = Date.now();
    const { id } = await f.assets.create(input);
    const job = (await f.volume.load(id))!;
    f.archiveUpload.mockRejectedValueOnce(new Error('offline'));
    const archiver = new UploadArchiver({ ...f.options, now: () => now });
    await Promise.all([archiver.run(), archiver.run()]);
    expect(f.warn).toHaveBeenCalledWith('upload_archive_pending');
    await archiver.run();
    expect(f.archiveUpload).toHaveBeenCalledTimes(1);
    now += 2 * UPLOAD_CACHE_MS;
    await f.volume.sweep(now);
    expect(await f.assets.getVersionContent(id, 1)).toEqual(png);
    expect(await f.volume.pendingIds()).toEqual([id]);
    await archiver.run();
    expect(f.generator.generate).toHaveBeenCalledTimes(1);
    expect(f.archiveUpload.mock.calls.map(([key, , , mimeType]) => [key, mimeType])).toEqual([
      [job.key, 'image/png'],
      [job.key, 'image/png'],
      [job.key + '.derivatives/thumbnail', 'image/jpeg'],
    ]);
    expect(await f.volume.pendingIds()).toEqual([]);
    await f.volume.sweep(now + UPLOAD_CACHE_MS - 1);
    expect(await f.volume.objects.exists(job.key)).toBe(true);
    await f.volume.sweep(now + UPLOAD_CACHE_MS);
    expect(await f.volume.objects.exists(job.key)).toBe(false);
    expect(await f.assets.getVersionContent(id, 1)).toEqual(png);
  });

  it('never sends corrupt local bytes or discards their pending marker', async () => {
    const f = await fixture();
    const { id } = await f.assets.create(input);
    const job = (await f.volume.load(id))!;
    await f.volume.objects.put(job.key, Buffer.alloc(png.length));
    await new UploadArchiver(f.options).run();
    expect(f.archiveUpload).not.toHaveBeenCalled();
    expect(await f.volume.pendingIds()).toEqual([id]);
    expect(f.warn).toHaveBeenCalledWith('upload_archive_pending');
  });

  it('does not upload uncommitted objects or overwrite the next version with an old preview', async () => {
    const f = await fixture();
    const orphan = randomUUID();
    await f.volume.stage(orphan, `fixture/${orphan}/v1`, png);
    await new UploadArchiver(f.options).run();
    expect(f.archiveUpload).not.toHaveBeenCalled();
    const { id } = await f.assets.create(input);
    f.replace();
    await new UploadArchiver(f.options).run();
    expect(f.generator.generate).not.toHaveBeenCalled();
    expect(f.archiveUpload).toHaveBeenCalledTimes(1);
    expect(await f.assets.getVersionContent(id, 1)).toEqual(png);
  });

  it('undoes an in-flight archive after permanent deletion', async () => {
    const f = await fixture();
    const { id } = await f.assets.create(input);
    const job = (await f.volume.load(id))!;
    f.archiveUpload.mockImplementationOnce(async (key, data) => {
      f.remove();
      await f.remote.put(key, data);
    });
    await new UploadArchiver(f.options).run();
    expect(await f.remote.exists(job.key)).toBe(false);
    expect(await f.volume.objects.exists(job.key)).toBe(false);
    expect(await f.volume.pendingIds()).toEqual([]);
  });

  it('resumes existing local sessions after disabling local-first and checks ownership', async () => {
    const f = await fixture();
    const session = await f.uploads.create({ ...input, tags: [], ownerId: 'owner' });
    await f.uploads.putContent(session.uploadId, png, { ownerId: 'owner' });
    const other = new PrismaUploadSessionStore(f.prisma, {
      blobStore: f.remote,
      localStore: f.volume.sessions,
      uploadUrlForKey: async () => 'https://storage.invalid/put',
    });
    expect(await other.getContent(session.uploadId, { ownerId: 'other' })).toBeUndefined();
    expect(await other.getContent(session.uploadId, { ownerId: 'owner' })).toEqual(png);
    expect(await other.getUploadUrl(session.uploadId, { ownerId: 'owner' })).toBeUndefined();
    const newSession = await other.create({ ...input, tags: [] });
    expect(await other.getUploadUrl(newSession.uploadId)).toBe('https://storage.invalid/put');
    await other.putContent(newSession.uploadId, png);
    expect(await f.uploads.getContent(newSession.uploadId)).toEqual(png);
  });

  it('checks proxy mode, volume configuration and disk failures', async () => {
    expect(localUploadConfig({}, false).localFirst).toBe(false);
    expect(() => localUploadConfig({ UPLOAD_LOCAL_FIRST: 'true' }, true)).toThrow();
    const f = await fixture();
    const config = { UPLOAD_LOCAL_FIRST: 'true', UPLOAD_LOCAL_ROOT: f.root, S3_BUCKET: 'test' };
    expect(() => localUploadConfig(config, false)).toThrow();
    expect(localUploadConfig(config, true).localFirst).toBe(true);
    vi.spyOn(f.volume.sessions, 'put').mockRejectedValueOnce(
      Object.assign(new Error('full'), { code: 'ENOSPC' }),
    );
    const app = buildApp({ logger: false, assetStore: f.assets, uploadSessionStore: f.uploads });
    try {
      const init = await app.inject({
        method: 'POST',
        url: '/v1/assets/uploads/init',
        payload: metadata,
      });
      const put = await app.inject({
        method: 'PUT',
        url: init.json().uploadUrl,
        headers: { 'content-type': 'application/octet-stream' },
        payload: png,
      });
      expect(put.statusCode).toBe(507);
      expect(put.json().code).toBe('upload_storage_full');
      expect(f.put).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('validates single-part stored objects without a full GET or a second PUT after restart', async () => {
    const remote = new S3BlobStore('test');
    const missing = { $metadata: { httpStatusCode: 404 } };
    const verified = {
      ContentLength: png.length,
      ETag: '"' + createHash('md5').update(png).digest('hex') + '"',
    };
    const send = vi
      .fn()
      .mockRejectedValueOnce(missing)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(verified)
      .mockResolvedValueOnce(verified);
    (remote as unknown as { client: { send: unknown } }).client.send = send;
    const signal = new AbortController().signal;
    await remote.archiveUpload('test', png, signal);
    await remote.archiveUpload('test', png, signal);
    expect(send.mock.calls.map(([command]) => command.constructor)).toEqual([
      HeadObjectCommand,
      PutObjectCommand,
      HeadObjectCommand,
      HeadObjectCommand,
    ]);
    expect(send.mock.calls[1]?.[0].input.ContentMD5).toBe(
      createHash('md5').update(png).digest('base64'),
    );
    send
      .mockRejectedValueOnce(missing)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ ...verified, ETag: '"bad"' });
    await expect(remote.archiveUpload('test', png, signal)).rejects.toThrow('verification failed');
  });
});
