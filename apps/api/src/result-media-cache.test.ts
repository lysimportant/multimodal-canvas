import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, rmdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CredentialEncryptionKeyring } from '@multimodal-canvas/credential-crypto';
import type { RunRecord } from '@multimodal-canvas/domain';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryBlobStore, PrismaAssetStore } from './assets';
import { signHs256Jwt } from './auth';
import { queryRow } from './fixtures/asset-query';
import { buildApp } from './fixtures/test-app';
import { MemoryProjectStore } from './projects';
import { ResultMediaCache } from './result-media-cache';
import { MemoryRunService } from './runs';

const keyring = new CredentialEncryptionKeyring({ currentSecret: 'synthetic-cdn-keyring' });
const jwtSecret = 'synthetic-result-media-jwt';
const ownerId = '11111111-1111-4111-8111-111111111111';
const otherOwnerId = '22222222-2222-4222-8222-222222222222';
const assetId = '33333333-3333-4333-8333-333333333333';
const key = `some-prefix/generated/${assetId}/v1`;
const original = Buffer.from('original-bytes');
const primary = Buffer.from('fallback-bytes');
const preview = Buffer.from('light');
const upstreamUrl = 'https://media.example.com/generated.mp4';
const nativeUrl = 'https://storage.example.com/private-object';
const ttl = 12 * 60 * 60 * 1000;
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
let root: string;
let app: FastifyInstance | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'canvas-result-media-'));
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('API_AUTH_TOKEN', '');
  vi.stubEnv('API_JWT_SECRET', jwtSecret);
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function entry(object: string, extension: 'media' | 'cdn') {
  return join(root, `${sha256(object)}.${extension}`);
}

async function writeTicket(
  overrides: Record<string, unknown> = {},
  format: 'v1' | 'v2' = 'v1',
  directory = format === 'v2' ? join(root, 'tickets') : root,
) {
  await mkdir(directory, { recursive: true });
  const now = Date.now();
  return writeFile(
    join(directory, `${sha256(assetId)}.cdn`),
    keyring.encrypt(
      JSON.stringify({
        purpose: `canvas-video-cdn-${format}`,
        assetId,
        version: 1,
        sha256: sha256(original),
        url: upstreamUrl,
        createdAt: now - 1000,
        expiresAt: now + 120_000,
        ...overrides,
      }),
    ),
  );
}

function signedVideoUrl(base: string, signedAt = Date.now() - 10_000, lifetime = 86500) {
  const date = new Date(signedAt)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  return (
    base +
    '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=' +
    'ab'.repeat(16) +
    '%2F' +
    date.slice(0, 8) +
    '%2Fauto%2Fs3%2Faws4_request' +
    '&X-Amz-Date=' +
    date +
    '&X-Amz-Expires=' +
    lifetime +
    '&X-Amz-SignedHeaders=host' +
    '&X-Amz-Signature=' +
    'c'.repeat(64) +
    '&response-content-disposition=inline%3B%20filename%3D%22clip.mp4%22'
  );
}

function authorization(id = ownerId) {
  return {
    authorization: `Bearer ${signHs256Jwt({ sub: id, exp: Math.floor(Date.now() / 1000) + 3600 }, jwtSecret)}`,
  };
}

async function fixture(
  environment: Record<string, string> = {},
  generated = true,
  secondVersionWithoutPreview = false,
  projectOwnerId?: string,
) {
  const projectStore = new MemoryProjectStore();
  const project = projectOwnerId
    ? await projectStore.create({ name: 'Synthetic access test' }, { ownerId: projectOwnerId })
    : undefined;
  const poster = Buffer.from('poster-jpeg');
  const thumbnail = Buffer.from('thumbnail-jpeg');
  const derivatives = Object.fromEntries(
    Object.entries({ preview, poster, thumbnail }).map(([kind, bytes]) => [
      kind,
      {
        mimeType: kind === 'preview' ? 'video/mp4' : 'image/jpeg',
        sizeBytes: bytes.byteLength,
        sha256: sha256(bytes),
      },
    ]),
  );
  const asset = {
    ...queryRow(1, {
      id: assetId,
      ownerId,
      projectId: project?.id ?? null,
      mediaType: 'VIDEO',
      mimeType: 'video/mp4',
      status: 'READY',
      sha256: sha256(original),
      sizeBytes: BigInt(original.byteLength),
      contentKey: key,
      metadata: { generated, derivatives },
      versions: [{ version: 1 }],
    }),
    owner: { role: 'ADMIN' },
  };
  const version = { ...asset, assetId, version: 1 };
  const versions = [version];
  if (secondVersionWithoutPreview) {
    asset.contentKey = `${key}/v2`;
    versions.push({ ...asset, assetId, version: 2, metadata: { generated } });
  }
  const prisma = {
    asset: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === asset.id ? asset : null,
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string; ownerId?: string } }) =>
        where.id === asset.id && (!where.ownerId || where.ownerId === ownerId) ? asset : null,
      ),
    },
    assetVersion: {
      findMany: vi.fn(async ({ where }: { where: { assetId: string } }) =>
        where.assetId === asset.id ? versions : [],
      ),
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: {
            assetId: string;
            version?: number;
            asset?: { ownerId?: string; projectId?: string | null };
          };
        }) =>
          where.assetId === asset.id &&
          (!where.asset?.ownerId || where.asset.ownerId === ownerId) &&
          (where.asset?.projectId === undefined || where.asset.projectId === asset.projectId)
            ? ((where.version === undefined
                ? versions.at(-1)
                : versions.find((candidate) => candidate.version === where.version)) ?? null)
            : null,
      ),
    },
  };
  const blobStore = Object.assign(new MemoryBlobStore(), {
    createPresignedGetUrl: vi.fn().mockResolvedValue(nativeUrl),
  });
  await blobStore.put(key, primary);
  if (secondVersionWithoutPreview) await blobStore.put(asset.contentKey, primary);
  const read = vi.spyOn(blobStore, 'get');
  const open = vi.spyOn(blobStore, 'open');
  const head = vi.spyOn(blobStore, 'head');
  const exists = vi.spyOn(blobStore, 'exists');
  const resultMediaCache = new ResultMediaCache(root, { keyring, environment });
  const store = new PrismaAssetStore(prisma as unknown as PrismaClient, {
    blobStore,
    resultMediaCache,
  });
  const application = buildApp({
    logger: false,
    assetStore: store,
    projectStore,
    resultMediaCache,
    userExists: async (id) => id === ownerId || id === otherOwnerId,
  });
  app = application;
  const assetPath = `/v1/assets/${assetId}`;
  const issue = (payload: Record<string, unknown>, headers = authorization()) =>
    application.inject({ method: 'POST', url: `${assetPath}/access-url`, headers, payload });
  return {
    application,
    assetPath,
    issue,
    store,
    blobStore,
    read,
    open,
    head,
    exists,
    poster,
    thumbnail,
    prisma,
  };
}

async function runPreviewFixture() {
  const projectStore = new MemoryProjectStore();
  const project = await projectStore.create({ name: 'Synthetic video run' }, { ownerId });
  const runId = '44444444-4444-4444-8444-444444444444';
  const archiveId = '55555555-5555-4555-8555-555555555555';
  const targetNodeId = 'video-node';
  const timestamp = new Date().toISOString();
  const run: RunRecord = {
    id: runId,
    userId: ownerId,
    projectId: project.id,
    targetNodeId,
    status: 'archiving',
    progress: 99,
    attempt: 2,
    provider: 'newapi',
    modelAlias: 'video-fixture',
    createdAt: timestamp,
    updatedAt: timestamp,
    snapshot: {
      projectId: project.id,
      targetNodeId,
      canvasRevision: 1,
      modelAlias: 'video-fixture',
      parameters: {},
      submittedAt: timestamp,
      nodes: [
        {
          id: targetNodeId,
          type: 'video',
          position: { x: 0, y: 0 },
          data: { mediaType: 'video', mode: 'generate', label: 'Video' },
        },
      ],
      inputs: [],
      edges: [],
    },
    providerJob: {
      id: 'provider-video-fixture',
      provider: 'newapi',
      status: 'running',
      progress: 99,
      createdAt: timestamp,
      updatedAt: timestamp,
      payload: { videoPreviewArchiveId: archiveId },
    },
  };
  const runService = new MemoryRunService();
  const getRun = vi
    .spyOn(runService, 'get')
    .mockImplementation(async (id) => (id === runId ? structuredClone(run) : undefined));
  const cache = new ResultMediaCache(root, {
    keyring,
    environment: {},
  });
  const application = buildApp({
    logger: false,
    projectStore,
    runService,
    resultMediaCache: cache,
    userExists: async (id) => id === ownerId || id === otherOwnerId,
  });
  app = application;
  const runPath = `/v1/runs/${runId}`;
  const issue = (headers = authorization()) =>
    application.inject({ method: 'POST', url: `${runPath}/video-preview`, headers });
  const writeRunTicket = async (overrides: Record<string, unknown> = {}) => {
    const directory = join(root, 'tickets');
    const key = JSON.stringify(['run-video-preview', runId, run.attempt, archiveId]);
    await mkdir(directory, { recursive: true });
    const createdAt = Date.now() - 1000;
    const expiresAt = createdAt + 60_000;
    await writeFile(
      join(directory, `${sha256(key)}.cdn`),
      keyring.encrypt(
        JSON.stringify({
          purpose: 'canvas-run-video-preview-v1',
          runId,
          attempt: run.attempt,
          archiveId,
          url: upstreamUrl,
          createdAt,
          expiresAt,
          ...overrides,
        }),
      ),
    );
    return expiresAt;
  };
  return { application, issue, writeRunTicket, run, runPath, getRun };
}

describe('archiving run video preview', () => {
  it('accepts common temporary signatures without host registration and filters credentials', async () => {
    const { issue, writeRunTicket } = await runPreviewFixture();
    const expiry = Date.now() + 30_000;
    for (const name of ['sign', 'Signature', 'sig']) {
      const url =
        'https://' +
        name.toLowerCase() +
        '.example.com/clip.mp4?' +
        name +
        '=fixture%2Bvalue&expires=' +
        expiry +
        '&quality=hd';
      await writeRunTicket({ url });
      expect((await issue()).json()).toEqual({
        source: 'upstream',
        url,
        expiresAt: new Date(expiry).toISOString(),
      });
    }
    for (const query of [
      'sig=x&session=y',
      'sig=x&api_key=y',
      'sig=x&authorization=y',
      'sig=x&access_token=y',
      'sig=x&cookie=y',
      'sig=x&sign=y',
      'sig=x&expires=1000000000',
      'sig=x&X-Amz-Signature=x',
      'sig=x&sig=y',
      'sig=x&expires=invalid',
      'token=x',
      'unknown=x',
    ]) {
      await writeRunTicket({ url: upstreamUrl + '?' + query });
      expect((await issue()).statusCode).toBe(404);
    }
  });

  it('grants an exact S3-style URL after two minutes and bounds it by both deadlines', async () => {
    const { issue, writeRunTicket } = await runPreviewFixture();
    const signedAt = Math.floor(Date.now() / 1000) * 1000 - 360_000;
    const createdAt = signedAt + 10_000;
    const expiresAt = createdAt + 1_800_000;
    const url = signedVideoUrl(upstreamUrl, signedAt, 420);
    await writeRunTicket({ url, createdAt, expiresAt });
    const allowed = await issue();
    expect(allowed.headers['cache-control']).toBe('private, no-store');
    expect(allowed.json()).toEqual({
      source: 'upstream',
      url,
      expiresAt: new Date(signedAt + 420_000).toISOString(),
    });
    expect((await issue(authorization(otherOwnerId))).statusCode).toBe(404);
    for (const overrides of [
      { url: signedVideoUrl(upstreamUrl, signedAt, 300) },
      { url: url + '&X-Amz-Security-Token=synthetic' },
      { url: url.replace('media.example.com', 'media.internal') },
      { expiresAt: expiresAt + 1 },
    ]) {
      await writeRunTicket({ url, createdAt, expiresAt, ...overrides });
      expect((await issue()).statusCode).toBe(404);
    }
  });

  it('issues only for the signed-in project owner before an asset exists', async () => {
    const { application, issue, writeRunTicket, run, runPath } = await runPreviewFixture();
    const expiredOrMissing = await issue();
    expect(expiredOrMissing.statusCode).toBe(404);
    expect(expiredOrMissing.headers['cache-control']).toBe('private, no-store');
    const expiresAt = await writeRunTicket();
    const allowed = await issue();
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers['cache-control']).toBe('private, no-store');
    expect(allowed.json()).toEqual({
      url: upstreamUrl,
      expiresAt: new Date(expiresAt).toISOString(),
      source: 'upstream',
    });
    expect((await issue(authorization(otherOwnerId))).statusCode).toBe(404);
    run.userId = otherOwnerId;
    expect((await issue(authorization(otherOwnerId))).statusCode).toBe(404);
    run.userId = ownerId;
    expect(
      (await application.inject({ method: 'POST', url: `${runPath}/video-preview` })).statusCode,
    ).toBe(401);

    const publicRun = await application.inject({ url: runPath, headers: authorization() });
    expect(publicRun.json().run).toMatchObject({ status: 'archiving', attempt: 2 });
    expect(publicRun.json().run).not.toHaveProperty('result');
    expect(publicRun.body).not.toContain(upstreamUrl);
    expect(publicRun.body).not.toContain('videoPreviewArchiveId');
  });

  it('rejects elapsed, mismatched, restricted and replaced archive tickets', async () => {
    const { issue, writeRunTicket, run, getRun } = await runPreviewFixture();
    const now = Date.now();
    for (const overridden of [
      { createdAt: now - 120_000, expiresAt: now - 1 },
      { expiresAt: now + 300_000 },
      { archiveId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      { attempt: 1 },
      { url: 'http://media.example.com/generated.mp4' },
      { url: 'https://127.0.0.1/generated.mp4' },
      { url: `${upstreamUrl}?access_token=synthetic` },
    ]) {
      await writeRunTicket(overridden);
      expect((await issue()).statusCode).toBe(404);
    }

    await writeRunTicket();
    const current = structuredClone(run);
    current.providerJob!.payload = {
      videoPreviewArchiveId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    };
    getRun.mockResolvedValueOnce(run).mockResolvedValueOnce(current);
    expect((await issue()).statusCode).toBe(404);

    run.attempt += 1;
    expect((await issue()).statusCode).toBe(404);
    run.attempt -= 1;
    run.providerJob!.payload = current.providerJob!.payload;
    expect((await issue()).statusCode).toBe(404);
    run.status = 'succeeded';
    expect((await issue()).statusCode).toBe(404);
  });
});

describe('result media cache', () => {
  it('serves authorized originals, derivatives and video preview from the published files', async () => {
    const { application, assetPath, store, read, open, head, poster, thumbnail } = await fixture();
    await writeFile(entry(key, 'media'), original);
    await writeFile(entry(`${key}.derivatives/preview`, 'media'), preview);
    await writeFile(entry(`${key}.derivatives/poster`, 'media'), poster);
    await writeFile(entry(`${key}.derivatives/thumbnail`, 'media'), thumbnail);
    const headers = authorization();
    const current = await application.inject({ url: `${assetPath}/content`, headers });
    expect(current.statusCode).toBe(200);
    expect(current.rawPayload).toEqual(original);
    const partial = await application.inject({
      url: `${assetPath}/versions/1/content`,
      headers: { ...headers, range: 'bytes=2-5' },
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers['content-range']).toBe(`bytes 2-5/${original.byteLength}`);
    expect(partial.rawPayload).toEqual(original.subarray(2, 6));
    const previewHeaders = await application.inject({
      method: 'HEAD',
      url: `${assetPath}/versions/1/preview`,
      headers,
    });
    expect(previewHeaders.statusCode).toBe(200);
    expect(previewHeaders.headers['content-length']).toBe(String(preview.byteLength));
    expect(previewHeaders.rawPayload).toHaveLength(0);
    const previewRange = await application.inject({
      url: `${assetPath}/versions/1/preview`,
      headers: { ...headers, range: 'bytes=-2' },
    });
    expect(previewRange.statusCode).toBe(206);
    expect(previewRange.rawPayload).toEqual(preview.subarray(-2));
    expect(
      (await store.getDerivativeForVersion(assetId, 'poster', 1, { ownerId }))?.content,
    ).toEqual(poster);
    expect((await store.getDerivative(assetId, 'thumbnail', { ownerId }))?.content).toEqual(
      thumbnail,
    );
    expect(
      (
        await application.inject({
          url: `${assetPath}/content`,
          headers: authorization(otherOwnerId),
        })
      ).statusCode,
    ).toBe(404);
    expect(await store.getDerivativeForVersion(assetId, 'poster', 2, { ownerId })).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
  });

  it('uses the existing storage when the cache is missing, expired, invalid or removed', async () => {
    const { store, open, blobStore, poster } = await fixture();
    const path = entry(key, 'media');
    const read = async () => {
      const source = await store.getVersionContentSource(assetId, 1, { ownerId });
      const stream = await source?.open({ start: 0, end: 7 });
      expect(stream).toBeDefined();
      const chunks: Buffer[] = [];
      for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString();
    };
    expect(await read()).toBe('fallback');
    await mkdir(path);
    expect(await read()).toBe('fallback');
    await rmdir(path);
    await writeFile(path, Buffer.from('short'));
    expect(await read()).toBe('fallback');
    await writeFile(path, original);
    const old = new Date(Date.now() - ttl - 1000);
    await utimes(path, old, old);
    expect(await read()).toBe('fallback');
    await writeFile(path, original);
    const published = new Date();
    await utimes(path, published, published);
    const selected = await store.getVersionContentSource(assetId, 1, { ownerId });
    expect(selected?.cached).toBe(true);
    await rm(path);
    const fallback = await selected?.open({ start: 0, end: 7 });
    expect(fallback).toBeDefined();
    fallback?.destroy();
    expect(open).toHaveBeenCalledTimes(5);
    const posterKey = `${key}.derivatives/poster`;
    await writeFile(entry(posterKey, 'media'), Buffer.alloc(poster.byteLength, 8));
    await blobStore.put(posterKey, poster);
    expect((await store.getDerivative(assetId, 'poster', { ownerId }))?.content).toEqual(poster);
  });

  it('limits upstream to authorized fixed originals and preserves preview and proxy priority', async () => {
    const { issue, blobStore } = await fixture();
    await writeTicket();
    expect((await issue({ version: 1 }, authorization(otherOwnerId))).statusCode).toBe(404);
    expect((await issue({ version: 2 })).statusCode).toBe(404);
    expect((await issue({})).json()).toMatchObject({ url: nativeUrl });
    const upstream = (await issue({ version: 1, playback: 'preview' })).json();
    expect(upstream).toMatchObject({ url: upstreamUrl, source: 'upstream', playback: 'original' });
    expect(Date.parse(upstream.expiresAt)).toBeLessThanOrEqual(Date.now() + 120_000);
    const short = (await issue({ version: 1, expiresInSeconds: 30 })).json();
    expect(Date.parse(short.expiresAt)).toBeLessThanOrEqual(Date.now() + 30_000);
    const proxy = (await issue({ version: 1, mode: 'proxy' })).json();
    expect(proxy.url).toMatch(/^\/v1\/assets\/.*\/versions\/1\/content\?/);
    expect(proxy).not.toHaveProperty('source');
    expect((await issue({ derivative: 'poster' })).statusCode).toBe(404);
    await writeFile(entry(`${key}.derivatives/preview`, 'media'), preview);
    const cachedPreview = (await issue({ version: 1, playback: 'preview' })).json();
    expect(cachedPreview.playback).toBe('preview');
    expect(cachedPreview.url).toMatch(/^\/v1\/assets\/.*\/versions\/1\/preview\?/);
    expect(cachedPreview).not.toHaveProperty('source');
    expect(blobStore.createPresignedGetUrl).not.toHaveBeenCalledWith(
      `${key}.derivatives/preview`,
      expect.anything(),
    );
    await blobStore.put(`${key}.derivatives/preview`, preview);
    expect((await issue({ version: 1, playback: 'preview' })).json()).toMatchObject({
      url: nativeUrl,
      playback: 'preview',
    });
    await blobStore.delete(key);
    expect((await issue({ version: 1 })).statusCode).toBe(404);
  });

  it('returns upstream by default with a same-version preview hint and keeps manual playback', async () => {
    const { application, issue, blobStore, head, open, read, exists, prisma } = await fixture();
    const previewKey = `${key}.derivatives/preview`;
    await blobStore.put(previewKey, preview);
    await writeTicket();

    const upstream = (await issue({ version: 1 })).json();
    expect(upstream).toMatchObject({
      url: upstreamUrl,
      source: 'upstream',
      previewAvailable: true,
    });
    expect(upstream).not.toHaveProperty('playback');
    expect(head).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(exists.mock.calls).toEqual([[key]]);
    // 元数据、当前原件和固定版各走原有归属核验；CDN 和提示复用固定版结果。
    expect(prisma.asset.findUnique).toHaveBeenCalledTimes(3);
    expect(prisma.asset.findFirst).toHaveBeenCalledTimes(2);
    expect(prisma.assetVersion.findMany).not.toHaveBeenCalled();
    expect(
      prisma.assetVersion.findFirst.mock.calls.filter(([{ where }]) => where.version !== undefined),
    ).toEqual([[{ where: { assetId, version: 1, asset: { ownerId } } }]]);
    expect(blobStore.createPresignedGetUrl).not.toHaveBeenCalled();

    const originalProxy = (await issue({ version: 1, mode: 'proxy' })).json();
    expect(originalProxy.url).toMatch(/^\/v1\/assets\/.*\/versions\/1\/content\?/);
    expect(originalProxy).toHaveProperty('previewAvailable', true);
    expect(originalProxy).not.toHaveProperty('source');
    expect(head).not.toHaveBeenCalled();
    expect((await application.inject({ url: originalProxy.url })).rawPayload).toEqual(primary);

    const manual = (await issue({ version: 1, playback: 'preview' })).json();
    expect(manual).toMatchObject({ url: nativeUrl, playback: 'preview' });
    expect(manual).not.toHaveProperty('source');
    expect(head).toHaveBeenCalledWith(previewKey);
    const manualProxy = (await issue({ version: 1, playback: 'preview', mode: 'proxy' })).json();
    expect(manualProxy.url).toMatch(/^\/v1\/assets\/.*\/versions\/1\/preview\?/);
    expect(manualProxy.playback).toBe('preview');
    expect((await application.inject({ url: manualProxy.url })).rawPayload).toEqual(preview);

    await writeFile(entry(assetId, 'cdn'), 'invalid ciphertext');
    head.mockClear();
    expect((await issue({ version: 1 })).json()).toMatchObject({
      url: nativeUrl,
      previewAvailable: true,
    });
    expect(head).toHaveBeenCalledExactlyOnceWith(key, undefined);
  });

  it('stops before a version lookup on an ownership conflict', async () => {
    const { issue, prisma, exists } = await fixture({}, true, false, otherOwnerId);
    await writeTicket();
    const response = await issue({ version: 1 });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'asset not found' });
    expect(prisma.assetVersion.findFirst).not.toHaveBeenCalled();
    expect(prisma.assetVersion.findMany).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
  });

  it('keeps distinct errors for a missing version and a missing current or fixed object', async () => {
    const { issue, prisma, exists, blobStore } = await fixture({}, true, true);
    await writeTicket();
    const missingVersion = await issue({ version: 3 });
    expect(missingVersion.statusCode).toBe(404);
    expect(missingVersion.json()).toEqual({ error: 'asset version not found' });
    expect(exists.mock.calls).toEqual([[`${key}/v2`]]);

    exists.mockClear();
    await blobStore.delete(key);
    const missingVersionObject = await issue({ version: 1 });
    expect(missingVersionObject.statusCode).toBe(404);
    expect(missingVersionObject.json()).toEqual({ error: 'asset version not found' });
    expect(exists.mock.calls).toEqual([[`${key}/v2`], [key]]);

    exists.mockClear();
    await blobStore.delete(`${key}/v2`);
    const missingAssetObject = await issue({ version: 1 });
    expect(missingAssetObject.statusCode).toBe(404);
    expect(missingAssetObject.json()).toEqual({ error: 'asset not found' });
    expect(exists.mock.calls).toEqual([[`${key}/v2`]]);

    exists.mockClear();
    await blobStore.put(`${key}/v2`, primary);
    exists.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('storage unreachable'));
    const unavailableVersion = await issue({ version: 1 });
    expect(unavailableVersion.statusCode).toBe(500);
    expect(unavailableVersion.json()).toMatchObject({ code: 'internal_error' });
    expect(exists.mock.calls).toEqual([[`${key}/v2`], [key]]);
    expect(prisma.assetVersion.findMany).not.toHaveBeenCalled();
    expect(blobStore.createPresignedGetUrl).not.toHaveBeenCalled();
  });

  it('omits the preview hint for an unspecified version or a version without a preview', async () => {
    const { issue } = await fixture({}, true, true);
    await writeTicket();
    expect((await issue({ version: 1 })).json()).toMatchObject({
      url: upstreamUrl,
      previewAvailable: true,
    });
    for (const request of [{}, { version: 2 }]) {
      const response = (await issue(request)).json();
      expect(response.url).toBe(nativeUrl);
      expect(response).not.toHaveProperty('previewAvailable');
    }
  });

  it('ignores unreadable, expired or mismatched tickets and rejects unsafe URLs', async () => {
    const { issue } = await fixture({
      CANVAS_WEB_URL: 'https://canvas.example.com',
      S3_ENDPOINT: 'https://storage.example.com',
    });
    const now = Date.now();
    for (const invalid of [
      { expiresAt: now - 1 },
      { createdAt: now + 60000 },
      { expiresAt: now + ttl + 1000 },
      { purpose: 'unrelated' },
      { version: 2 },
      { assetId: otherOwnerId },
      { sha256: sha256('another-source') },
      { url: 'http://media.example.com/generated.mp4' },
      { url: 'https://127.0.0.1/generated.mp4' },
      { url: 'https://canvas.example.com/generated.mp4' },
      { url: 'https://bucket.storage.example.com/generated.mp4' },
      { url: 'https://bucket.s3.oss-cn-hangzhou.aliyuncs.com/generated.mp4' },
      { url: 'https://user@media.example.com/generated.mp4' },
      { url: 'https://media.example.com/token/encoded/generated.mp4' },
      { url: `${upstreamUrl}?api_token=synthetic` },
      { url: `${upstreamUrl}?expires=${now - 1}` },
      { url: `${upstreamUrl}?Expires=${now + 120_000}&expires=${now + 120_000}` },
      { url: `${upstreamUrl}?expires=${now + 120_000}&signature=synthetic` },
    ]) {
      await writeTicket(invalid);
      expect((await issue({ version: 1 })).json()).toMatchObject({ url: nativeUrl });
    }
    await writeFile(entry(assetId, 'cdn'), 'invalid ciphertext');
    expect((await issue({ version: 1 })).json()).toMatchObject({ url: nativeUrl });
  });

  it('applies the exact host list and earliest expiry to an allowed temporary signature', async () => {
    const { issue } = await fixture({ RESULT_CDN_HOSTS: 'media.example.com' });
    const expires = Date.now() + 45_000;
    const url = `${upstreamUrl}?ExpiresAt=${expires}&Expiration=${expires + 30_000}&signature=synthetic`;
    await writeTicket({ url });
    expect((await issue({ version: 1 })).json()).toMatchObject({
      url,
      source: 'upstream',
      expiresAt: new Date(expires).toISOString(),
    });
    for (const wrong of [
      url.replace('media.example.com', 'sub.media.example.com'),
      `${upstreamUrl}?signature=synthetic`,
      `${upstreamUrl}?expires=${Date.now() + ttl + 5000}&signature=synthetic`,
      `${upstreamUrl}?exp=${expires}&expires=${Date.now() + ttl + 5000}&signature=synthetic`,
    ]) {
      await writeTicket({ url: wrong });
      expect((await issue({ version: 1 })).json()).toMatchObject({ url: nativeUrl });
    }
  });

  it('prefers a v2 ticket with a long, explicit expiry while keeping the short API grant', async () => {
    const environment = { RESULT_CDN_HOSTS: 'media.example.com' };
    const { issue } = await fixture(environment);
    const cache = new ResultMediaCache(root, { keyring, environment });
    const readDigest = async () => sha256(original);
    const now = Date.now();
    const longExpiry = now + 7 * 24 * 60 * 60 * 1000;
    const earlierExpiry = now + 6 * 24 * 60 * 60 * 1000;
    const longUrl = `${upstreamUrl}?expires=${longExpiry}&exp=${earlierExpiry}&sign=synthetic`;
    await writeTicket();
    await writeTicket({ url: longUrl, expiresAt: longExpiry }, 'v2');
    expect(await cache.upstreamVideo(assetId, readDigest)).toEqual({
      url: longUrl,
      expiresAt: earlierExpiry,
    });
    const result = (await issue({ version: 1, expiresInSeconds: 30 })).json();
    expect(result).toMatchObject({ url: longUrl, source: 'upstream' });
    expect(Date.parse(result.expiresAt)).toBeLessThanOrEqual(Date.now() + 30_000);

    const shortExpiry = Date.now() + 20_000;
    const shortUrl = `${upstreamUrl}?expiration=${encodeURIComponent(new Date(shortExpiry).toISOString())}`;
    await writeTicket({ url: shortUrl, expiresAt: shortExpiry }, 'v2');
    expect((await issue({ version: 1 })).json()).toMatchObject({
      url: shortUrl,
      source: 'upstream',
      expiresAt: new Date(shortExpiry).toISOString(),
    });
  });

  it('limits presigned asset access to verified v2 tickets and falls back on mismatch', async () => {
    const { issue } = await fixture();
    const url = signedVideoUrl(upstreamUrl);
    await writeTicket({ url });
    expect((await issue({ version: 1 })).json()).toMatchObject({ url: nativeUrl });
    const other = 'https://second.example.com/output.mp4';
    await writeTicket({ url: other }, 'v2');
    expect((await issue({ version: 1 })).json()).toMatchObject({ url: other, source: 'upstream' });
    const otherSigned = signedVideoUrl(other) + '&x-id=GetObject';
    await writeTicket({ url: otherSigned }, 'v2');
    expect((await issue({ version: 1 })).json()).toMatchObject({
      url: otherSigned,
      source: 'upstream',
    });
    await writeTicket({ url }, 'v2');
    expect((await issue({ version: 1 })).json()).toMatchObject({ url, source: 'upstream' });
    for (const environment of [
      { RESULT_CDN_HOSTS: 'off' },
      { RESULT_CDN_HOSTS: 'other.example.com' },
      { S3_ENDPOINT: upstreamUrl },
      { NEW_API_ISSUER: upstreamUrl },
    ]) {
      const cache = new ResultMediaCache(root, { keyring, environment });
      expect(await cache.upstreamVideo(assetId, async () => sha256(original))).toBeUndefined();
    }
    await writeTicket({ url, sha256: sha256('different') }, 'v2');
    expect((await issue({ version: 1 })).json()).toMatchObject({ url: nativeUrl });
  });

  it('accepts an unlimited plain URL only for an explicitly allowed host', async () => {
    const environment = { RESULT_CDN_HOSTS: 'media.example.com' };
    const { issue } = await fixture(environment);
    const listed = new ResultMediaCache(root, { keyring, environment });
    const unlisted = new ResultMediaCache(root, { keyring, environment: {} });
    const readDigest = async () => sha256(original);
    await writeTicket({ createdAt: Date.now() - 2 * ttl, expiresAt: null }, 'v2');
    expect(await listed.upstreamVideo(assetId, readDigest)).toEqual({
      url: upstreamUrl,
      expiresAt: Infinity,
    });
    expect(await unlisted.upstreamVideo(assetId, readDigest)).toBeUndefined();
    const result = (await issue({ version: 1, expiresInSeconds: 30 })).json();
    expect(result).toMatchObject({ url: upstreamUrl, source: 'upstream' });
    expect(Date.parse(result.expiresAt)).toBeLessThanOrEqual(Date.now() + 30_000);

    const createdAt = Date.now() - 1000;
    await writeTicket({ createdAt, expiresAt: createdAt + ttl }, 'v2');
    expect(await unlisted.upstreamVideo(assetId, readDigest)).toEqual({
      url: upstreamUrl,
      expiresAt: createdAt + ttl,
    });
    await writeTicket({ createdAt, expiresAt: createdAt + ttl + 1 }, 'v2');
    expect(await unlisted.upstreamVideo(assetId, readDigest)).toBeUndefined();
  });

  it('rejects unsafe v2 tickets and falls back to a valid legacy ticket', async () => {
    const { issue } = await fixture({ RESULT_CDN_HOSTS: 'media.example.com' });
    const now = Date.now();
    const legacyUrl = `${upstreamUrl}?expires=${now + 60_000}`;
    await writeTicket({ url: legacyUrl });
    for (const rejected of [
      { purpose: 'canvas-video-cdn-v1', url: upstreamUrl },
      { createdAt: now + 60_000 },
      { expiresAt: now - 1 },
      { sha256: sha256('another-source') },
      { assetId: otherOwnerId },
      { version: 2 },
      { expiresAt: null, url: `${upstreamUrl}?expires=${now + 60_000}` },
      { expiresAt: null, url: `${upstreamUrl}?` },
      { expiresAt: null, url: 'https://sub.media.example.com/generated.mp4' },
      { expiresAt: null, url: 'https://media.example.com/auth/generated.mp4' },
      { expiresAt: null, url: 'https://user@media.example.com/generated.mp4' },
      { url: `${upstreamUrl}?sign=synthetic` },
    ]) {
      await writeTicket(rejected, 'v2');
      expect((await issue({ version: 1 })).json()).toMatchObject({
        url: legacyUrl,
        source: 'upstream',
      });
    }
    await writeTicket({ expiresAt: null }, 'v2', root);
    expect((await issue({ version: 1 })).json()).toMatchObject({ url: nativeUrl });
  });

  it('rejects a linked ticket directory or a linked cache root', async () => {
    const alternate = join(root, 'alternate');
    await writeTicket({}, 'v2', alternate);
    await symlink(alternate, join(root, 'tickets'), 'junction');
    const { issue } = await fixture();
    expect((await issue({ version: 1 })).json()).toMatchObject({ url: nativeUrl });
    await writeTicket({}, 'v1', alternate);
    const throughLink = new ResultMediaCache(join(root, 'tickets'), {
      keyring,
      environment: {},
    });
    expect(await throughLink.upstreamVideo(assetId, async () => sha256(original))).toBeUndefined();
  });

  it.each([
    [{ RESULT_CDN_HOSTS: 'off' }, true],
    [{}, false],
  ])(
    'keeps the original source for disabled CDN or uploaded video',
    async (environment, generated) => {
      const { issue } = await fixture(environment, generated);
      await writeTicket();
      const response = (await issue({ version: 1 })).json();
      expect(response).toMatchObject({ url: nativeUrl });
      if (!generated) expect(response).not.toHaveProperty('previewAvailable');
    },
  );
});
