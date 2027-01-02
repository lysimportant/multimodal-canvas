import { createHash, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBlobStore, PrismaAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { PrismaUploadSessionStore } from './upload-sessions';

/** 仅接受显式确认的本机测试库，不回退到应用 DATABASE_URL。 */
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

const databaseUrl = testDatabaseUrl();
const content = Buffer.from('synthetic upload completion');
const metadata = {
  name: 'fixture.txt',
  mimeType: 'text/plain',
  sizeBytes: content.length,
  sha256: createHash('sha256').update(content).digest('hex'),
};

type App = ReturnType<typeof buildApp>;

describe.skipIf(!databaseUrl)('durable upload completion in PostgreSQL', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    try {
      for (const cleanup of cleanups.splice(0)) await cleanup();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  async function fixture() {
    vi.stubEnv('API_JWT_SECRET', 'synthetic-test-secret');
    const auth = new TestAuthContext();
    const email = `upload-completion-${randomUUID()}@example.test`;
    const owner = await auth.session({ email });
    const ownerId = owner.user.id;
    const headers = { authorization: `Bearer ${owner.accessToken}` };
    const createClient = () => new PrismaClient({ datasources: { db: { url: databaseUrl! } } });
    const firstClient = createClient();
    const secondClient = createClient();
    const apps: App[] = [];
    let userCreated = false;

    cleanups.push(async () => {
      try {
        await Promise.all(apps.map((app) => app.close()));
      } finally {
        try {
          if (userCreated) {
            await firstClient.$transaction([
              firstClient.uploadSession.deleteMany({ where: { ownerId } }),
              firstClient.asset.deleteMany({ where: { ownerId } }),
              firstClient.user.delete({ where: { id: ownerId } }),
            ]);
          }
        } finally {
          await Promise.all([firstClient.$disconnect(), secondClient.$disconnect()]);
        }
      }
    });
    await firstClient.user.create({ data: { id: ownerId, email } });
    userCreated = true;

    const blobStore = new MemoryBlobStore();
    const appFor = (client: PrismaClient) => {
      const app = buildApp({
        ...auth.appOptions,
        logger: false,
        assetStore: new PrismaAssetStore(client, { blobStore }),
        uploadSessionStore: new PrismaUploadSessionStore(client, { blobStore }),
      });
      apps.push(app);
      return app;
    };
    const first = appFor(firstClient);
    const second = appFor(secondClient);

    async function prepare(app: App) {
      const init = await app.inject({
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
      const session = await firstClient.uploadSession.findUniqueOrThrow({ where: { uploadId } });
      const staged = await app.inject({
        method: 'PUT',
        url: uploadUrl,
        headers: { ...headers, 'content-type': 'application/octet-stream' },
        payload: content,
      });
      expect(staged.statusCode, staged.body).toBe(204);
      expect(await blobStore.get(session.contentKey)).toEqual(content);
      return {
        uploadId,
        contentKey: session.contentKey,
        complete: (target: App) =>
          target.inject({
            method: 'POST',
            url: completeUrl,
            headers,
            payload: { uploadId, ...metadata },
          }),
      };
    }

    return {
      first,
      second,
      prepare,
      blobStore,
      ownerAssets: () =>
        firstClient.asset.findMany({ where: { ownerId }, include: { versions: true } }),
      sessionCount: (uploadIds: string[]) =>
        firstClient.uploadSession.count({ where: { ownerId, uploadId: { in: uploadIds } } }),
    };
  }

  it('commits only one asset when two API instances complete the same session', async () => {
    const f = await fixture();
    const upload = await f.prepare(f.first);
    const write = f.blobStore.put.bind(f.blobStore);
    const candidates: string[] = [];
    let allowWrites!: () => void;
    const releaseWrites = new Promise<void>((resolve) => {
      allowWrites = resolve;
    });
    vi.spyOn(f.blobStore, 'put').mockImplementation(async (key, bytes) => {
      candidates.push(key);
      await releaseWrites;
      await write(key, bytes);
    });

    const requests = [upload.complete(f.first), upload.complete(f.second)];
    try {
      await vi.waitFor(() => expect(new Set(candidates).size).toBe(2));
      expect(await f.sessionCount([upload.uploadId])).toBe(1);
      allowWrites();
      const replies = await Promise.all(requests);
      expect(replies.map((reply) => reply.statusCode).sort()).toEqual([201, 409]);
      const winner = replies.find((reply) => reply.statusCode === 201)!;
      const loser = replies.find((reply) => reply.statusCode === 409)!;
      expect(loser.json()).toMatchObject({ code: 'upload_conflict' });
      const { asset } = winner.json<{ asset: { id: string } }>();
      const assets = await f.ownerAssets();
      expect(assets).toEqual([
        expect.objectContaining({
          id: asset.id,
          sha256: metadata.sha256,
          versions: [expect.objectContaining({ version: 1, sha256: metadata.sha256 })],
        }),
      ]);
      const key = assets[0]!.contentKey;
      expect(assets[0]!.versions[0]!.contentKey).toBe(key);
      expect(candidates).toContain(key);
      expect(await f.blobStore.get(key)).toEqual(content);
      expect(
        await f.blobStore.get(candidates.find((candidate) => candidate !== key)!),
      ).toBeUndefined();
      expect(await f.blobStore.get(upload.contentKey)).toBeUndefined();
      expect(await f.sessionCount([upload.uploadId])).toBe(0);
    } finally {
      allowWrites();
      await Promise.allSettled(requests);
    }
  });

  it('commits both independent sessions when their contents have the same digest', async () => {
    const f = await fixture();
    const firstUpload = await f.prepare(f.first);
    const secondUpload = await f.prepare(f.second);
    expect(firstUpload.uploadId).not.toBe(secondUpload.uploadId);

    const replies = await Promise.all([
      firstUpload.complete(f.first),
      secondUpload.complete(f.second),
    ]);
    expect(replies.map((reply) => reply.statusCode)).toEqual([201, 201]);
    const ids = replies.map((reply) => reply.json<{ asset: { id: string } }>().asset.id);
    const assets = await f.ownerAssets();
    expect(assets.map((asset) => asset.id).sort()).toEqual(ids.sort());
    expect(new Set(assets.map((asset) => asset.contentKey)).size).toBe(2);
    for (const asset of assets) {
      expect(asset.sha256).toBe(metadata.sha256);
      expect(asset.versions).toEqual([
        expect.objectContaining({
          version: 1,
          sha256: metadata.sha256,
          contentKey: asset.contentKey,
        }),
      ]);
      expect(await f.blobStore.get(asset.contentKey)).toEqual(content);
    }
    expect(await f.sessionCount([firstUpload.uploadId, secondUpload.uploadId])).toBe(0);
    expect(await f.blobStore.get(firstUpload.contentKey)).toBeUndefined();
    expect(await f.blobStore.get(secondUpload.contentKey)).toBeUndefined();
  });
});
