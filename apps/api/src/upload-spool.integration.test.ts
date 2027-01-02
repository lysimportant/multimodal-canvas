import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { MemoryBlobStore, PrismaAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import type { MediaDerivative, MediaProbeInput } from './media';
import { PrismaProjectStore } from './projects';
import { PrismaUploadSessionStore } from './upload-sessions';

/** 仅接受显式确认的本机测试库。 */
function testDatabaseUrl() {
  const value = process.env.TEST_DATABASE_URL?.trim();
  if (!value) return undefined;
  const url = URL.parse(value);
  if (
    !url ||
    process.env.TEST_DATABASE_CONFIRMED_ISOLATED !== 'true' ||
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/(?:^|[_-])(?:test|ci)(?:$|[_-])/i.test(url.pathname.slice(1)) ||
    url.searchParams.has('host')
  ) {
    throw new Error('TEST_DATABASE_URL requires a confirmed, isolated loopback test database');
  }
  return value;
}

const wavHeaderSize = 44;
const sampleRate = 48_000;
const bytesPerSecond = sampleRate * 2;
const silenceDurationSeconds = 23;

/** WAV 文件头及指定时长的静音 PCM 数据。 */
function syntheticWav(durationSeconds = silenceDurationSeconds) {
  const dataSize = durationSeconds * bytesPerSecond;
  const content = Buffer.alloc(wavHeaderSize + dataSize);
  content.write('RIFF', 0);
  content.writeUInt32LE(content.length - 8, 4);
  content.write('WAVEfmt ', 8);
  content.writeUInt32LE(16, 16);
  content.writeUInt16LE(1, 20);
  content.writeUInt16LE(1, 22);
  content.writeUInt32LE(sampleRate, 24);
  content.writeUInt32LE(bytesPerSecond, 28);
  content.writeUInt16LE(2, 32);
  content.writeUInt16LE(16, 34);
  content.write('data', 36);
  content.writeUInt32LE(dataSize, 40);
  return content;
}

function* uploadChunks(content: Buffer) {
  const chunkSize = 64 * 1024;
  for (let offset = 0; offset < content.length; offset += chunkSize) {
    yield content.subarray(offset, offset + chunkSize);
  }
}

function wavMetadata(bytes: Buffer) {
  return {
    name: 'synthetic-silence.wav',
    mimeType: 'audio/wav',
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

class UploadBlobStore extends MemoryBlobStore {
  override async put(key: string, content: Buffer, _contentType?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await super.put(key, content);
  }

  readonly putFile = vi.fn(
    async (
      key: string,
      filePath: string,
      sizeBytes: number,
      _contentType?: string,
      signal?: AbortSignal,
      contentMD5?: string,
    ) => {
      const bytes = await readFile(filePath, { signal });
      expect(bytes.byteLength).toBe(sizeBytes);
      expect(contentMD5).toBe(createHash('md5').update(bytes).digest('base64'));
      await super.put(key, bytes);
    },
  );
}

const databaseUrl = testDatabaseUrl();
const content = syntheticWav();
const smallContent = syntheticWav(1);
const metadata = wavMetadata(content);
const waveform = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9kAAAAASUVORK5CYII=',
  'base64',
);

describe.skipIf(!databaseUrl)('spooled upload in PostgreSQL', () => {
  async function fixture() {
    vi.stubEnv('API_JWT_SECRET', 'synthetic-test-secret');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const auth = new TestAuthContext();
    const email = `upload-spool-${randomUUID()}@example.test`;
    const owner = await auth.session({ email });
    const ownerId = owner.user.id;
    const headers = { authorization: `Bearer ${owner.accessToken}` };
    const root = await mkdtemp(join(tmpdir(), 'canvas-upload-spool-'));
    const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
    let app: ReturnType<typeof buildApp> | undefined;
    const createdUserIds: string[] = [];
    onTestFinished(async () => {
      try {
        await app?.close();
      } finally {
        try {
          if (createdUserIds.length) {
            const owners = { ownerId: { in: createdUserIds } };
            await prisma.$transaction([
              prisma.uploadSession.deleteMany({ where: owners }),
              prisma.asset.deleteMany({ where: owners }),
              prisma.project.deleteMany({ where: owners }),
              prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }),
            ]);
          }
        } finally {
          await Promise.all([prisma.$disconnect(), rm(root, { recursive: true, force: true })]);
        }
      }
    });
    await prisma.user.create({ data: { id: ownerId, email } });
    createdUserIds.push(ownerId);

    const projectStore = new PrismaProjectStore(prisma);
    const blobStore = new UploadBlobStore();
    const getBlob = vi.spyOn(blobStore, 'get');
    const openBlob = vi.spyOn(blobStore, 'open');
    const extract = vi.fn(async (input: MediaProbeInput) => ({
      durationSeconds:
        ((input.content?.length ?? (await stat(input.localSource!)).size) - wavHeaderSize) /
        bytesPerSecond,
    }));
    const generate = vi.fn(async (input: MediaProbeInput): Promise<MediaDerivative[]> => {
      if (!input.content) await stat(input.localSource!);
      return [{ kind: 'waveform', mimeType: 'image/png', content: waveform }];
    });
    const server = buildApp({
      ...auth.appOptions,
      logger: false,
      uploadSpoolDirectory: root,
      projectStore,
      assetStore: new PrismaAssetStore(prisma, { blobStore }),
      uploadSessionStore: new PrismaUploadSessionStore(prisma, { blobStore }),
      mediaMetadataExtractor: { extract },
      mediaDerivativeGenerator: { generate },
    });
    app = server;

    async function createProject(ownership: 'own' | 'other') {
      let projectOwnerId = ownerId;
      if (ownership === 'other') {
        const user = await prisma.user.create({
          data: { email: `upload-spool-project-${randomUUID()}@example.test` },
        });
        projectOwnerId = user.id;
        createdUserIds.push(projectOwnerId);
      }
      return projectStore.create({ name: 'Synthetic upload project' }, { ownerId: projectOwnerId });
    }

    async function initialize(initialContent = content) {
      const uploadMetadata = wavMetadata(initialContent);
      const init = await server.inject({
        method: 'POST',
        url: '/v1/assets/uploads/init',
        headers,
        payload: uploadMetadata,
      });
      expect(init.statusCode, init.body).toBe(201);
      const { uploadId, uploadUrl, completeUrl, inlineCompletion } = init.json<{
        uploadId: string;
        uploadUrl: string;
        completeUrl: string;
        inlineCompletion?: boolean;
      }>();
      const session = await prisma.uploadSession.findUniqueOrThrow({
        where: { uploadId, ownerId },
      });
      const uploadHeaders = (bytes: Buffer) => ({
        ...headers,
        'content-type': 'application/octet-stream',
        'content-length': bytes.length,
      });

      return {
        contentKey: session.contentKey,
        inlineCompletion,
        put: (query = '', bytes = initialContent) =>
          server.inject({
            method: 'PUT',
            url: `${uploadUrl}${query}`,
            headers: uploadHeaders(bytes),
            payload: Readable.from(uploadChunks(bytes)),
          }),
        startHttpPut: async (query: string) => {
          const origin = await server.listen({ host: '127.0.0.1', port: 0 });
          return request(new URL(`${uploadUrl}${query}`, origin), {
            method: 'PUT',
            headers: uploadHeaders(initialContent),
            agent: false,
          });
        },
        discard: (requestedOwner = ownerId) =>
          new PrismaUploadSessionStore(prisma, { blobStore }).delete(uploadId, {
            ownerId: requestedOwner,
          }),
        getRemote: async () =>
          (await new PrismaUploadSessionStore(prisma, { blobStore }).get(uploadId, { ownerId }))!
            .remote!,
        session: () => prisma.uploadSession.findUnique({ where: { uploadId, ownerId } }),
        complete: () =>
          server.inject({
            method: 'POST',
            url: completeUrl,
            headers,
            payload: { uploadId, ...uploadMetadata },
          }),
      };
    }

    async function stage() {
      const upload = await initialize();
      const staged = await upload.put();
      expect(staged.statusCode, staged.body).toBe(204);
      expect(blobStore.putFile).toHaveBeenCalledTimes(1);
      expect(blobStore.putFile).toHaveBeenCalledWith(
        upload.contentKey,
        expect.any(String),
        content.length,
        undefined,
        expect.any(AbortSignal),
        createHash('md5').update(content).digest('base64'),
      );
      expect(await readdir(root)).toEqual([]);
      return upload;
    }

    return {
      blobStore,
      getBlob,
      openBlob,
      extract,
      generate,
      createProject,
      initialize,
      stage,
      root,
      ownerAssets: () => prisma.asset.findMany({ where: { ownerId }, include: { versions: true } }),
    };
  }

  it('completes a personal proxy upload without writing or reading a remote staging object', async () => {
    const f = await fixture();
    const upload = await f.initialize();
    const putBlob = vi.spyOn(f.blobStore, 'put');
    expect(upload.inlineCompletion).toBe(true);

    const result = await upload.put('?complete=personal');

    expect(result.statusCode, result.body).toBe(201);
    const { asset } = result.json<{ asset: { id: string; latestVersion: number } }>();
    expect(asset).toMatchObject({ ...metadata, latestVersion: 1 });
    const assets = await f.ownerAssets();
    expect(assets).toHaveLength(1);
    const stored = assets[0]!;
    expect(stored).toMatchObject({
      id: asset.id,
      projectId: null,
      versions: [
        expect.objectContaining({
          version: 1,
          sha256: metadata.sha256,
          sizeBytes: BigInt(content.length),
          contentKey: stored.contentKey,
        }),
      ],
    });
    expect(stored.contentKey).not.toBe(upload.contentKey);
    expect(f.extract).toHaveBeenCalledTimes(1);
    expect(f.generate).toHaveBeenCalledTimes(1);
    const [media] = f.extract.mock.calls[0]!;
    expect(dirname(media.localSource!)).toBe(f.root);
    expect(f.generate.mock.calls[0]?.[0].localSource).toBe(media.localSource);
    expect(f.blobStore.putFile).toHaveBeenCalledExactlyOnceWith(
      stored.contentKey,
      media.localSource,
      content.length,
      metadata.mimeType,
      expect.any(AbortSignal),
      createHash('md5').update(content).digest('base64'),
    );
    expect(putBlob.mock.calls.map(([key]) => key)).toEqual([
      `${stored.contentKey}.derivatives/waveform`,
    ]);
    expect(f.getBlob).not.toHaveBeenCalled();
    expect(f.openBlob).not.toHaveBeenCalled();
    expect((await f.blobStore.get(stored.contentKey))?.equals(content)).toBe(true);
    expect(await f.blobStore.get(`${stored.contentKey}.derivatives/waveform`)).toEqual(waveform);
    expect(await f.blobStore.exists(upload.contentKey)).toBe(false);
    expect(await upload.session()).toBeNull();
    expect(await readdir(f.root)).toEqual([]);
  });

  it.each([
    { name: 'a new session', staged: false },
    { name: 'a session with a legacy staging object', staged: true },
  ])('completes a small proxy upload for $name', async ({ staged }) => {
    const f = await fixture();
    const upload = await f.initialize(smallContent);
    if (staged) {
      const result = await upload.put();
      expect(result.statusCode, result.body).toBe(204);
      expect(await f.blobStore.exists(upload.contentKey)).toBe(true);
    }
    const putBlob = vi.spyOn(f.blobStore, 'put');
    const remove = vi.spyOn(f.blobStore, 'delete');

    const result = await upload.put('?complete=personal');

    expect(result.statusCode, result.body).toBe(201);
    const { asset } = result.json<{ asset: { id: string; latestVersion: number } }>();
    expect(asset).toMatchObject({
      ...wavMetadata(smallContent),
      latestVersion: 1,
      metadata: { durationSeconds: 1 },
    });
    const assets = await f.ownerAssets();
    expect(assets).toHaveLength(1);
    const stored = assets[0]!;
    expect(stored.id).toBe(asset.id);
    expect(stored.versions).toHaveLength(1);
    expect(stored.contentKey).not.toBe(upload.contentKey);
    expect(f.blobStore.putFile).not.toHaveBeenCalled();
    expect(putBlob.mock.calls.map(([key]) => key)).toEqual([
      stored.contentKey,
      `${stored.contentKey}.derivatives/waveform`,
    ]);
    expect(f.getBlob).not.toHaveBeenCalled();
    expect(f.openBlob).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledExactlyOnceWith(upload.contentKey, expect.any(AbortSignal));
    expect(await f.blobStore.exists(upload.contentKey)).toBe(false);
    expect((await f.blobStore.get(stored.contentKey))?.equals(smallContent)).toBe(true);
    expect(await upload.session()).toBeNull();
    expect(await readdir(f.root)).toEqual([]);
  });

  it('rolls back a buffered upload when the HTTP client disconnects during the final object write', async () => {
    const f = await fixture();
    const upload = await f.initialize(smallContent);
    let releaseWrite!: () => void;
    const finishWrite = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const write = f.blobStore.put.bind(f.blobStore);
    const putBlob = vi.spyOn(f.blobStore, 'put').mockImplementationOnce(async (...args) => {
      await write(...args);
      // Hold the write response once storage has the bytes, before the DB transaction starts.
      await finishWrite;
    });
    const client = await upload.startHttpPut('?complete=personal');
    client.on('error', () => {});
    try {
      client.end(smallContent);
      const [key, bytes, mimeType, signal] = await vi.waitFor(async () => {
        expect(putBlob).toHaveBeenCalledTimes(1);
        const call = putBlob.mock.calls[0]!;
        expect(await f.blobStore.exists(call[0])).toBe(true);
        return call;
      });
      expect(key).not.toBe(upload.contentKey);
      expect(bytes.equals(smallContent)).toBe(true);
      expect(mimeType).toBe('audio/wav');
      expect(signal?.aborted).toBe(false);

      client.destroy();
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      releaseWrite();

      await vi.waitFor(async () => expect(await f.blobStore.exists(key)).toBe(false));
      expect(putBlob).toHaveBeenCalledTimes(1);
      expect(f.blobStore.putFile).not.toHaveBeenCalled();
      expect(await f.blobStore.exists(`${key}.derivatives/waveform`)).toBe(false);
      expect(await f.blobStore.exists(upload.contentKey)).toBe(false);
      expect(await upload.session()).toMatchObject({ contentKey: upload.contentKey });
      expect(await f.ownerAssets()).toEqual([]);
      expect(await readdir(f.root)).toEqual([]);
    } finally {
      client.destroy();
      releaseWrite();
    }
  });

  it('rejects a foreign project and can complete the same upload into an owned project', async () => {
    const f = await fixture();
    const upload = await f.initialize();
    const foreign = await f.createProject('other');
    const own = await f.createProject('own');

    const denied = await upload.put(
      `?complete=project&projectId=${encodeURIComponent(foreign.id)}`,
    );

    expect(denied.statusCode, denied.body).toBe(404);
    expect(await upload.session()).not.toBeNull();
    expect(await f.ownerAssets()).toEqual([]);
    expect(f.blobStore.putFile).not.toHaveBeenCalled();

    const result = await upload.put(`?complete=project&projectId=${encodeURIComponent(own.id)}`);

    expect(result.statusCode, result.body).toBe(201);
    const { asset } = result.json<{ asset: { id: string; latestVersion: number } }>();
    expect(asset.latestVersion).toBe(1);
    const assets = await f.ownerAssets();
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ id: asset.id, projectId: own.id });
    expect(await upload.session()).toBeNull();
  });

  it('rejects missing or contradictory completion parameters before writing an object', async () => {
    const f = await fixture();
    const upload = await f.initialize();
    const projectId = randomUUID();

    for (const query of [
      '?complete=project',
      '?complete=project&projectId=',
      `?projectId=${projectId}`,
      `?complete=personal&projectId=${projectId}`,
      `?complete=personal&complete=project&projectId=${projectId}`,
    ]) {
      const result = await upload.put(query);
      expect(result.statusCode, `${query} ${result.body}`).toBe(400);
    }
    expect(await upload.session()).not.toBeNull();
    expect(await f.ownerAssets()).toEqual([]);
    expect(f.blobStore.putFile).not.toHaveBeenCalled();
    expect(await readdir(f.root)).toEqual([]);
  });

  it('keeps the session retryable when inline upload bytes have the wrong digest', async () => {
    const f = await fixture();
    const upload = await f.initialize();
    const modified = Buffer.from(content);
    modified[modified.length - 1] = 1;

    const result = await upload.put('?complete=personal', modified);

    expect(result.statusCode, result.body).toBe(400);
    expect(await upload.session()).not.toBeNull();
    expect(await f.ownerAssets()).toEqual([]);
    expect(f.extract).not.toHaveBeenCalled();
    expect(f.blobStore.putFile).not.toHaveBeenCalled();
    expect(await readdir(f.root)).toEqual([]);
    expect((await upload.put('?complete=personal')).statusCode).toBe(201);
  });

  it('keeps the session retryable and removes an uncommitted object after a storage failure', async () => {
    const f = await fixture();
    const upload = await f.initialize();
    const write = f.blobStore.putFile.getMockImplementation()!;
    f.blobStore.putFile.mockImplementationOnce(async (...args) => {
      await write(...args);
      throw new Error('synthetic final object write failure');
    });

    const result = await upload.put('?complete=personal');

    expect(result.statusCode, result.body).toBeGreaterThanOrEqual(500);
    expect(result.statusCode).toBeLessThan(600);
    expect(await upload.session()).not.toBeNull();
    expect(await f.ownerAssets()).toEqual([]);
    expect(f.blobStore.putFile).toHaveBeenCalledTimes(1);
    const [attemptedKey] = f.blobStore.putFile.mock.calls[0]!;
    expect(attemptedKey).not.toBe(upload.contentKey);
    expect(await f.blobStore.exists(attemptedKey)).toBe(false);
    expect(await readdir(f.root)).toEqual([]);
    expect((await upload.put('?complete=personal')).statusCode).toBe(201);
  });

  it.each(['inline PUT', 'legacy completion'] as const)(
    'keeps one asset version when an inline PUT races with %s',
    async (competitor) => {
      const f = await fixture();
      const upload = await (competitor === 'inline PUT' ? f.initialize() : f.stage());
      const completeInline = () => upload.put('?complete=personal');
      const completeCompeting = competitor === 'inline PUT' ? completeInline : upload.complete;
      const write = f.blobStore.putFile.getMockImplementation()!;
      f.blobStore.putFile.mockClear();
      f.blobStore.putFile.mockImplementationOnce(async (...args) => {
        // Keep the first PUT in flight while the competing request consumes its session.
        const winner = await completeCompeting();
        expect(winner.statusCode, winner.body).toBe(201);
        await write(...args);
      });

      const loser = await completeInline();

      expect(loser.statusCode, loser.body).toBe(409);
      const assets = await f.ownerAssets();
      expect(assets).toHaveLength(1);
      const stored = assets[0]!;
      expect(stored.versions).toHaveLength(1);
      expect(stored.versions[0]).toMatchObject({ version: 1, contentKey: stored.contentKey });
      const keys = f.blobStore.putFile.mock.calls.map(([key]) => key);
      expect(keys).toHaveLength(2);
      expect(keys).toContain(stored.contentKey);
      const losingKey = keys.find((key) => key !== stored.contentKey)!;
      expect(await f.blobStore.exists(losingKey)).toBe(false);
      expect(await f.blobStore.exists(`${losingKey}.derivatives/waveform`)).toBe(false);
      expect((await f.blobStore.get(stored.contentKey))?.equals(content)).toBe(true);
      expect(await f.blobStore.exists(upload.contentKey)).toBe(false);
      expect(await upload.session()).toBeNull();
      expect(await readdir(f.root)).toEqual([]);
    },
  );

  it('streams the source through proxy PUT and completion into the first asset version', async () => {
    const f = await fixture();
    const upload = await f.stage();
    const replacement = Buffer.from(content);
    replacement[replacement.length - 1] = 1;
    let overwritten = false;
    async function* overwriteAfterDownload(source: Readable) {
      yield* source;
      await f.blobStore.put(upload.contentKey, replacement);
      expect(f.extract).not.toHaveBeenCalled();
      overwritten = true;
    }
    f.openBlob.mockImplementationOnce(async (...args) => {
      const source = await MemoryBlobStore.prototype.open.call(f.blobStore, ...args);
      return source ? Readable.from(overwriteAfterDownload(source)) : undefined;
    });

    const result = await upload.complete();

    expect(result.statusCode, result.body).toBe(201);
    expect(overwritten).toBe(true);
    const { asset } = result.json<{ asset: { id: string; latestVersion: number } }>();
    expect(asset.latestVersion).toBe(1);
    expect(f.getBlob).not.toHaveBeenCalled();
    expect(f.openBlob).toHaveBeenCalledTimes(1);
    expect(f.openBlob.mock.calls[0]?.[0]).toBe(upload.contentKey);
    expect(f.extract).toHaveBeenCalledTimes(1);
    expect(f.generate).toHaveBeenCalledTimes(1);
    const [probe] = f.extract.mock.calls[0]!;
    const [derivative] = f.generate.mock.calls[0]!;
    expect(dirname(probe.localSource!)).toBe(f.root);
    expect(derivative.localSource).toBe(probe.localSource);
    expect(probe.content).toBeUndefined();
    expect(derivative.content).toBeUndefined();

    const assets = await f.ownerAssets();
    const stored = assets[0]!;
    expect(assets).toHaveLength(1);
    expect(stored).toMatchObject({
      id: asset.id,
      sha256: metadata.sha256,
      sizeBytes: BigInt(content.length),
      metadata: {
        durationSeconds: silenceDurationSeconds,
        derivatives: { waveform: { mimeType: 'image/png' } },
      },
      versions: [
        expect.objectContaining({
          version: 1,
          sha256: metadata.sha256,
          sizeBytes: BigInt(content.length),
          contentKey: stored.contentKey,
        }),
      ],
    });
    expect(stored.contentKey).not.toBe(upload.contentKey);
    expect(f.blobStore.putFile).toHaveBeenCalledTimes(2);
    const [key, path, size, type] = f.blobStore.putFile.mock.calls[1]!;
    expect([key, path, size, type]).toEqual([
      stored.contentKey,
      probe.localSource,
      content.length,
      metadata.mimeType,
    ]);
    expect((await f.blobStore.get(stored.contentKey))?.equals(content)).toBe(true);
    expect(await f.blobStore.get(`${stored.contentKey}.derivatives/waveform`)).toEqual(waveform);
    expect(await f.blobStore.get(upload.contentKey)).toBeUndefined();
    expect(await upload.session()).toBeNull();
    expect(await readdir(f.root)).toEqual([]);
  });

  it('allows only the owner to discard a session, even when two cleanup requests race', async () => {
    const f = await fixture();
    const upload = await f.stage();
    const remove = vi.spyOn(f.blobStore, 'delete');
    await upload.discard(randomUUID());
    expect(await upload.session()).not.toBeNull();
    expect(remove).not.toHaveBeenCalled();
    await Promise.all([upload.discard(), upload.discard()]);
    expect(await upload.session()).toBeNull();
    expect(remove).toHaveBeenCalledExactlyOnceWith(upload.contentKey);
    expect(await f.blobStore.exists(upload.contentKey)).toBe(false);
  });

  it('keeps exactly one version when two file-backed completions race', async () => {
    const f = await fixture();
    const upload = await f.stage();
    let release!: () => void;
    const bothReading = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = f.extract.getMockImplementation()!;
    f.extract.mockImplementation(async (input) => {
      if (f.extract.mock.calls.length === 2) release();
      await bothReading;
      return original(input);
    });
    const results = await Promise.all([upload.complete(), upload.complete()]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const assets = await f.ownerAssets();
    expect(assets).toHaveLength(1);
    expect(assets[0]!.versions).toHaveLength(1);
    const keys = f.blobStore.putFile.mock.calls.slice(1).map(([key]) => key);
    expect(keys).toHaveLength(2);
    const winner = assets[0]!.contentKey;
    expect(keys).toContain(winner);
    expect((await f.blobStore.get(winner))?.equals(content)).toBe(true);
    expect(await f.blobStore.exists(keys.find((key) => key !== winner)!)).toBe(false);
    expect(await f.blobStore.exists(upload.contentKey)).toBe(false);
    expect(await readdir(f.root)).toEqual([]);
  });

  it('does not start an obsolete PUT after another instance consumed the session', async () => {
    const f = await fixture();
    const upload = await f.stage();
    const remote = await upload.getRemote();
    expect((await upload.complete()).statusCode).toBe(201);
    await expect(
      remote.putFile!(
        join(f.root, 'unused'),
        content.length,
        new AbortController().signal,
        createHash('md5').update(content).digest('base64'),
      ),
    ).rejects.toMatchObject({ code: 'UPLOAD_CONFLICT' });
    expect(f.blobStore.putFile).toHaveBeenCalledTimes(2);
    expect(await f.blobStore.exists(upload.contentKey)).toBe(false);
    expect(await f.ownerAssets()).toHaveLength(1);
  });

  it('cleans up a PUT that finishes after a concurrent completion without deleting the version', async () => {
    const f = await fixture();
    const upload = await f.stage();
    const remote = await upload.getRemote();
    f.blobStore.putFile.mockImplementationOnce(async (key) => {
      expect(key).toBe(upload.contentKey);
      expect((await upload.complete()).statusCode).toBe(201);
      await f.blobStore.put(key, content);
    });
    await expect(
      remote.putFile!(
        join(f.root, 'unused'),
        content.length,
        new AbortController().signal,
        createHash('md5').update(content).digest('base64'),
      ),
    ).rejects.toMatchObject({ code: 'UPLOAD_CONFLICT' });
    expect(await f.blobStore.exists(upload.contentKey)).toBe(false);
    const assets = await f.ownerAssets();
    expect(assets).toHaveLength(1);
    expect((await f.blobStore.get(assets[0]!.contentKey))?.equals(content)).toBe(true);
  });

  it('keeps the session and remote staging object when the source stream fails', async () => {
    const f = await fixture();
    const upload = await f.stage();
    async function* interrupted() {
      yield content.subarray(0, 64 * 1024);
      throw new Error('synthetic remote stream interruption');
    }
    f.openBlob.mockResolvedValueOnce(Readable.from(interrupted()));

    const result = await upload.complete();

    expect(result.statusCode, result.body).toBeGreaterThanOrEqual(500);
    expect(result.statusCode).toBeLessThan(600);
    expect(await upload.session()).toMatchObject({ contentKey: upload.contentKey });
    expect(await f.blobStore.exists(upload.contentKey)).toBe(true);
    expect(await f.ownerAssets()).toEqual([]);
    expect(f.extract).not.toHaveBeenCalled();
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.blobStore.putFile).toHaveBeenCalledTimes(1);
    expect(await readdir(f.root)).toEqual([]);
  });

  it('rejects a complete stream with the wrong digest before creating an asset', async () => {
    const f = await fixture();
    const upload = await f.stage();
    const modified = Buffer.from(content);
    modified[modified.length - 1] = 1;
    await f.blobStore.put(upload.contentKey, modified);

    const result = await upload.complete();

    expect(result.statusCode, result.body).toBe(400);
    expect(result.json()).toMatchObject({
      error: 'uploaded content failed integrity validation',
    });
    expect(await upload.session()).toBeNull();
    expect(await f.blobStore.exists(upload.contentKey)).toBe(false);
    expect(await f.ownerAssets()).toEqual([]);
    expect(f.extract).not.toHaveBeenCalled();
    expect(f.generate).not.toHaveBeenCalled();
    expect(f.blobStore.putFile).toHaveBeenCalledTimes(1);
    expect(await readdir(f.root)).toEqual([]);
  });
});
