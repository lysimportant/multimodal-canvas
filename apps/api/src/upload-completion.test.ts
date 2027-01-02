import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBlobStore, PrismaAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { PrismaUploadSessionStore } from './upload-sessions';

type App = ReturnType<typeof buildApp>;
type Row = Record<string, unknown>;
type SessionIdentity = {
  uploadId: string;
  ownerId: string | null;
  sha256: string;
  contentKey: string;
};
type SessionRow = SessionIdentity & Row;
type SessionInput = Omit<SessionIdentity, 'ownerId'> & { ownerId?: string } & Row;
type SessionLookup = { uploadId: string; ownerId?: string };

const content = Buffer.from('synthetic upload');
const metadata = {
  name: 'fixture.txt',
  mimeType: 'text/plain',
  sizeBytes: content.length,
  sha256: createHash('sha256').update(content).digest('hex'),
};
const apps: App[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture({ loseCommitResponse = false, spool = false } = {}) {
  vi.stubEnv('API_JWT_SECRET', 'synthetic-test-secret');
  const auth = new TestAuthContext();
  const owner = await auth.session({ email: 'upload-owner@example.test' });
  const headers = { authorization: `Bearer ${owner.accessToken}` };
  const blobStore = new MemoryBlobStore();
  const directory = spool ? await mkdtemp(join(tmpdir(), 'upload-receipt-')) : undefined;
  if (directory) {
    directories.push(directory);
    // 小文件仍在内存校验，文件流能力仅用于协商。
    Object.assign(blobStore, { putFile: vi.fn().mockRejectedValue(new Error('unexpected file')) });
  }
  const sessions = new Map<string, SessionRow>();
  const assets: Row[] = [];
  const versions: Row[] = [];
  const consumed: SessionIdentity[] = [];

  const uploadSession = {
    create: async ({ data }: { data: SessionInput }) => {
      const row = { ...data, ownerId: data.ownerId ?? null };
      sessions.set(row.uploadId, row);
      return row;
    },
    findFirst: async ({ where }: { where: SessionLookup }) => {
      const row = sessions.get(where.uploadId);
      return row && (where.ownerId === undefined || row.ownerId === where.ownerId) ? row : null;
    },
    findUnique: async ({ where }: { where: SessionLookup }) => sessions.get(where.uploadId) ?? null,
    delete: async ({ where }: { where: SessionLookup }) => {
      const row = sessions.get(where.uploadId);
      if (!row || (where.ownerId !== undefined && row.ownerId !== where.ownerId))
        throw Object.assign(new Error('session missing'), { code: 'P2025' });
      sessions.delete(where.uploadId);
      return row;
    },
  };

  function transactionClient() {
    const pendingAssets: Row[] = [];
    const pendingVersions: Row[] = [];
    let deletedSession: string | undefined;
    return {
      uploadSession: {
        deleteMany: async ({ where }: { where: SessionIdentity }) => {
          consumed.push(where);
          const row = sessions.get(where.uploadId);
          if (
            !row ||
            row.ownerId !== where.ownerId ||
            row.sha256 !== where.sha256 ||
            row.contentKey !== where.contentKey
          ) {
            return { count: 0 };
          }
          deletedSession = row.uploadId;
          return { count: 1 };
        },
      },
      asset: {
        create: async ({ data }: { data: Row }) => {
          const row = { status: 'READY', archivedAt: null, createdAt: new Date(), ...data };
          pendingAssets.push(row);
          return row;
        },
      },
      assetVersion: {
        create: async ({ data }: { data: Row }) => pendingVersions.push(data),
      },
      commit() {
        assets.push(...pendingAssets);
        versions.push(...pendingVersions);
        if (deletedSession) sessions.delete(deletedSession);
      },
    };
  }

  // Serialize callbacks on the synthetic database and publish changes only after callback success.
  let lastTransaction: Promise<unknown> = Promise.resolve();
  const prisma = {
    uploadSession,
    $transaction(
      callback: (transaction: ReturnType<typeof transactionClient>) => Promise<unknown>,
    ) {
      const current = lastTransaction.then(async () => {
        const transaction = transactionClient();
        const result = await callback(transaction);
        transaction.commit();
        if (loseCommitResponse) throw new Error('synthetic lost commit response');
        return result;
      });
      lastTransaction = current.catch(() => undefined);
      return current;
    },
  } as unknown as PrismaClient;

  function makeApp({
    separateSessionClient = false,
    presigned = false,
    localFirst = false,
    disableSpool = false,
  } = {}) {
    const sessionClient = separateSessionClient
      ? ({ uploadSession } as unknown as PrismaClient)
      : prisma;
    const app = buildApp({
      ...auth.appOptions,
      logger: false,
      assetStore: new PrismaAssetStore(prisma, { blobStore }),
      ...(directory && !disableSpool ? { uploadSpoolDirectory: directory } : {}),
      uploadSessionStore: new PrismaUploadSessionStore(sessionClient, {
        blobStore,
        ...(localFirst ? { localFirst, localStore: blobStore } : {}),
        ...(presigned
          ? { uploadUrlForKey: async (key: string) => `https://storage.test/${key}` }
          : {}),
      }),
    });
    apps.push(app);
    return app;
  }

  async function initialize(app: App) {
    const init = await app.inject({
      method: 'POST',
      url: '/v1/assets/uploads/init',
      headers,
      payload: metadata,
    });
    expect(init.statusCode, init.body).toBe(201);
    const session = init.json<{
      uploadId: string;
      uploadUrl: string;
      completeUrl: string;
      inlineCompletion?: boolean;
    }>();
    const { uploadId, uploadUrl, completeUrl } = session;
    return {
      ...session,
      put: (target: App, query = '') =>
        target.inject({
          method: 'PUT',
          url: uploadUrl + query,
          headers: { ...headers, 'content-type': 'application/octet-stream' },
          payload: content,
        }),
      contentKey: `uploads/${uploadId}`,
      complete: (target: App) =>
        target.inject({
          method: 'POST',
          url: completeUrl,
          headers,
          payload: { uploadId, ...metadata },
        }),
    };
  }

  async function prepare(app: App) {
    const session = await initialize(app);
    const staged = await session.put(app);
    expect(staged.statusCode, staged.body).toBe(204);
    return session;
  }

  return {
    makeApp,
    initialize,
    prepare,
    blobStore,
    sessions,
    assets,
    versions,
    consumed,
    ownerId: owner.user.id,
  };
}

describe('durable upload completion', () => {
  it('only advertises inline completion on compatible transactional proxies', async () => {
    const f = await fixture({ spool: true });
    for (const options of [
      { separateSessionClient: true },
      { presigned: true },
      { localFirst: true },
      { disableSpool: true },
    ]) {
      const upload = await f.initialize(f.makeApp(options));
      expect(upload).not.toHaveProperty('inlineCompletion');
    }
  });

  it('can complete once after a proxy without the capability responds with 204', async () => {
    const f = await fixture({ spool: true });
    const app = f.makeApp();
    const upload = await f.initialize(app);
    expect(upload.inlineCompletion).toBe(true);
    const staged = await upload.put(f.makeApp({ disableSpool: true }), '?complete=personal');
    expect(staged.statusCode, staged.body).toBe(204);
    expect(f.assets).toHaveLength(0);
    const reply = await upload.complete(app);
    expect(reply.statusCode, reply.body).toBe(201);
    expect(f.versions).toHaveLength(1);
    expect(f.sessions.size).toBe(0);
  });

  it('acknowledges inline commits before slow cleanup and drains it on shutdown', async () => {
    const f = await fixture({ spool: true });
    const app = f.makeApp();
    const upload = await f.initialize(app);
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => {
      fail = reject;
    });
    const deleted = vi.spyOn(f.blobStore, 'delete').mockReturnValue(pending);
    try {
      const reply = await upload.put(app, '?complete=personal');
      expect(reply.statusCode, reply.body).toBe(201);
      expect(deleted).toHaveBeenCalledExactlyOnceWith(upload.contentKey, expect.any(AbortSignal));
      let closed = false;
      const closing = app.close().then(() => {
        closed = true;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      fail(new Error('synthetic cleanup failure'));
      await closing;
      expect(await f.blobStore.get(String(f.versions[0]?.contentKey))).toEqual(content);
      expect(f.sessions.size).toBe(0);
    } finally {
      fail(new Error('synthetic cleanup failure'));
    }
  });

  it('preserves the inline asset after losing the commit response', async () => {
    const f = await fixture({ spool: true, loseCommitResponse: true });
    const app = f.makeApp();
    const upload = await f.initialize(app);
    const deleted = vi.spyOn(f.blobStore, 'delete');
    const reply = await upload.put(app, '?complete=personal');
    expect(reply.statusCode).toBe(500);
    expect(f.sessions.size).toBe(0);
    expect(f.versions).toHaveLength(1);
    expect(await f.blobStore.get(String(f.versions[0]?.contentKey))).toEqual(content);
    expect(deleted).not.toHaveBeenCalled();
  });

  it('leaves session cleanup to the session store when the Prisma clients differ', async () => {
    const f = await fixture();
    const app = f.makeApp({ separateSessionClient: true });
    const upload = await f.prepare(app);
    const reply = await upload.complete(app);

    expect(reply.statusCode, reply.body).toBe(201);
    expect(f.consumed).toEqual([]);
    expect(f.sessions.has(upload.uploadId)).toBe(false);
    expect(await f.blobStore.get(upload.contentKey)).toBeUndefined();
    expect(f.versions).toHaveLength(1);
    expect(await f.blobStore.get(String(f.versions[0]?.contentKey))).toEqual(content);
  });

  it('allows only one of two API instances to finish the same session', async () => {
    const f = await fixture();
    const first = f.makeApp();
    const second = f.makeApp();
    const upload = await f.prepare(first);
    const read = vi.spyOn(f.blobStore, 'get');
    const originalPut = f.blobStore.put.bind(f.blobStore);
    const candidateKeys: string[] = [];
    let allowWrites!: () => void;
    const releaseWrites = new Promise<void>((resolve) => {
      allowWrites = resolve;
    });
    vi.spyOn(f.blobStore, 'put').mockImplementation(async (key, bytes) => {
      candidateKeys.push(key);
      await releaseWrites;
      return originalPut(key, bytes);
    });

    const requests = [upload.complete(first), upload.complete(second)];
    try {
      await vi.waitFor(() => expect(candidateKeys).toHaveLength(2));
      expect(read).toHaveBeenCalledTimes(2);
      expect(f.sessions.has(upload.uploadId)).toBe(true);
      allowWrites();
      const replies = await Promise.all(requests);
      expect(replies.map((reply) => reply.statusCode).sort()).toEqual([201, 409]);
      const winner = replies.find((reply) => reply.statusCode === 201)!;
      const loser = replies.find((reply) => reply.statusCode === 409)!;
      expect(loser.json()).toMatchObject({ code: 'upload_conflict' });
      const { asset } = winner.json<{ asset: { id: string } }>();
      const winnerKey = `assets/${asset.id}/v1`;
      expect(candidateKeys).toContain(winnerKey);
      expect(new Set(candidateKeys).size).toBe(2);
      expect(f.assets).toEqual([expect.objectContaining({ id: asset.id, ownerId: f.ownerId })]);
      expect(f.versions).toEqual([
        expect.objectContaining({ assetId: asset.id, version: 1, contentKey: winnerKey }),
      ]);
      expect(f.consumed).toEqual(
        Array.from({ length: 2 }, () => ({
          uploadId: upload.uploadId,
          ownerId: f.ownerId,
          sha256: metadata.sha256,
          contentKey: upload.contentKey,
        })),
      );
      expect(f.sessions.has(upload.uploadId)).toBe(false);
      expect(await f.blobStore.get(winnerKey)).toEqual(content);
      expect(
        await f.blobStore.get(candidateKeys.find((key) => key !== winnerKey)!),
      ).toBeUndefined();
      expect(await f.blobStore.get(upload.contentKey)).toBeUndefined();
    } finally {
      allowWrites();
      await Promise.allSettled(requests);
    }
  });

  it('preserves both objects if the transaction commits but the response is lost', async () => {
    const f = await fixture({ loseCommitResponse: true });
    const app = f.makeApp();
    const upload = await f.prepare(app);
    const deleted = vi.spyOn(f.blobStore, 'delete');

    const reply = await upload.complete(app);
    expect(reply.statusCode, reply.body).toBe(500);
    expect(f.sessions.has(upload.uploadId)).toBe(false);
    expect(f.assets).toHaveLength(1);
    expect(f.versions).toHaveLength(1);
    const key = String(f.versions[0]?.contentKey);
    expect(await f.blobStore.get(key)).toEqual(content);
    expect(await f.blobStore.get(upload.contentKey)).toEqual(content);
    expect(deleted).not.toHaveBeenCalled();
  });

  it('returns the created asset when best-effort staged object cleanup fails', async () => {
    const f = await fixture();
    const app = f.makeApp();
    const upload = await f.prepare(app);
    const deleted = vi
      .spyOn(f.blobStore, 'delete')
      .mockRejectedValue(new Error('synthetic cleanup failure'));

    const reply = await upload.complete(app);
    expect(reply.statusCode, reply.body).toBe(201);
    const { asset } = reply.json<{ asset: { id: string } }>();
    const key = `assets/${asset.id}/v1`;
    expect(f.sessions.has(upload.uploadId)).toBe(false);
    expect(f.assets).toHaveLength(1);
    expect(f.versions).toEqual([expect.objectContaining({ contentKey: key, version: 1 })]);
    expect(await f.blobStore.get(key)).toEqual(content);
    expect(await f.blobStore.get(upload.contentKey)).toEqual(content);
    expect(deleted).toHaveBeenCalledExactlyOnceWith(upload.contentKey);
  });
});
