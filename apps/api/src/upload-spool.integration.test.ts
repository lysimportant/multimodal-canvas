import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { PrismaClient } from '@prisma/client';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { MemoryBlobStore, PrismaAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import type { MediaDerivative, MediaProbeInput } from './media';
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

/** 2 MiB 的静音 PCM 数据及 WAV 文件头。 */
function syntheticWav() {
  const dataSize = 2 * 1024 * 1024;
  const content = Buffer.alloc(44 + dataSize);
  content.write('RIFF', 0);
  content.writeUInt32LE(content.length - 8, 4);
  content.write('WAVEfmt ', 8);
  content.writeUInt32LE(16, 16);
  content.writeUInt16LE(1, 20);
  content.writeUInt16LE(1, 22);
  content.writeUInt32LE(48_000, 24);
  content.writeUInt32LE(96_000, 28);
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

class UploadBlobStore extends MemoryBlobStore {
  readonly putFile = vi.fn(
    async (
      key: string,
      filePath: string,
      sizeBytes: number,
      _contentType?: string,
      signal?: AbortSignal,
    ) => {
      const bytes = await readFile(filePath, { signal });
      expect(bytes.byteLength).toBe(sizeBytes);
      await super.put(key, bytes);
    },
  );
}

const databaseUrl = testDatabaseUrl();
const content = syntheticWav();
const metadata = {
  name: 'synthetic-silence.wav',
  mimeType: 'audio/wav',
  sizeBytes: content.length,
  sha256: createHash('sha256').update(content).digest('hex'),
};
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
    let userCreated = false;
    onTestFinished(async () => {
      try {
        await app?.close();
      } finally {
        try {
          if (userCreated) {
            await prisma.$transaction([
              prisma.uploadSession.deleteMany({ where: { ownerId } }),
              prisma.asset.deleteMany({ where: { ownerId } }),
              prisma.user.delete({ where: { id: ownerId } }),
            ]);
          }
        } finally {
          await Promise.all([prisma.$disconnect(), rm(root, { recursive: true, force: true })]);
        }
      }
    });
    await prisma.user.create({ data: { id: ownerId, email } });
    userCreated = true;

    const blobStore = new UploadBlobStore();
    const getBlob = vi.spyOn(blobStore, 'get');
    const openBlob = vi.spyOn(blobStore, 'open');
    const extract = vi.fn(async (input: MediaProbeInput) => ({
      durationSeconds: ((await stat(input.localSource!)).size - 44) / 96_000,
    }));
    const generate = vi.fn(async (input: MediaProbeInput): Promise<MediaDerivative[]> => {
      await stat(input.localSource!);
      return [{ kind: 'waveform', mimeType: 'image/png', content: waveform }];
    });
    const server = buildApp({
      ...auth.appOptions,
      logger: false,
      uploadSpoolDirectory: root,
      assetStore: new PrismaAssetStore(prisma, { blobStore }),
      uploadSessionStore: new PrismaUploadSessionStore(prisma, { blobStore }),
      mediaMetadataExtractor: { extract },
      mediaDerivativeGenerator: { generate },
    });
    app = server;

    async function stage() {
      const init = await server.inject({
        method: 'POST',
        url: '/v1/assets/uploads/init',
        headers,
        payload: metadata,
      });
      expect(init.statusCode, init.body).toBe(201);
      const { uploadId, uploadUrl, completeUrl } = init.json<{
        uploadId: string;
        uploadUrl: string;
        completeUrl: string;
      }>();
      const session = await prisma.uploadSession.findUniqueOrThrow({
        where: { uploadId, ownerId },
      });
      const staged = await server.inject({
        method: 'PUT',
        url: uploadUrl,
        headers: {
          ...headers,
          'content-type': 'application/octet-stream',
          'content-length': content.length,
        },
        payload: Readable.from(uploadChunks(content)),
      });
      expect(staged.statusCode, staged.body).toBe(204);
      expect(blobStore.putFile).toHaveBeenCalledTimes(1);
      expect(blobStore.putFile).toHaveBeenCalledWith(
        session.contentKey,
        expect.any(String),
        content.length,
        undefined,
        expect.any(AbortSignal),
      );
      expect(await readdir(root)).toEqual([]);

      return {
        contentKey: session.contentKey,
        session: () => prisma.uploadSession.findUnique({ where: { uploadId, ownerId } }),
        complete: () =>
          server.inject({
            method: 'POST',
            url: completeUrl,
            headers,
            payload: { uploadId, ...metadata },
          }),
      };
    }

    return {
      blobStore,
      getBlob,
      openBlob,
      extract,
      generate,
      stage,
      root,
      ownerAssets: () => prisma.asset.findMany({ where: { ownerId }, include: { versions: true } }),
    };
  }

  it('streams the source through proxy PUT and completion into the first asset version', async () => {
    const f = await fixture();
    const upload = await f.stage();

    const result = await upload.complete();

    expect(result.statusCode, result.body).toBe(201);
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
        durationSeconds: (content.length - 44) / 96_000,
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
