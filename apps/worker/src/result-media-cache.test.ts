import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CredentialEncryptionKeyring } from '@multimodal-canvas/credential-crypto';
import type { ProviderJob, RunResult, RunSnapshot } from '@multimodal-canvas/domain';
import type { PrismaClient } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaResultAssetArchiver, type ResultBlobStore } from './result-archiver';
import { createResultMediaCacheFromEnvironment, ResultMediaCache } from './result-media-cache';

const TTL_MS = 12 * 60 * 60 * 1000;
const SHORT_LEAD_MS = 60_000;
const keyring = new CredentialEncryptionKeyring({ currentSecret: 'synthetic-test-material' });
const assetId = '123e4567-e89b-12d3-a456-426614174001';
const projectId = '123e4567-e89b-12d3-a456-426614174000';
const previewArchiveId = '123e4567-e89b-42d3-a456-426614174002';
const mediaKey = 'environment/assets/result/v1-123';
const sourceContent = Buffer.from('synthetic-provider-result');
const providerJob: ProviderJob = {
  id: 'synthetic-job',
  provider: 'newapi',
  status: 'succeeded',
  progress: 100,
  createdAt: '2026-08-26T00:00:00.000Z',
  updatedAt: '2026-08-26T00:00:00.000Z',
};

let workspace: string;
let cacheRoot: string;

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'canvas-result-cache-test-'));
  cacheRoot = join(workspace, 'cache');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(workspace, { recursive: true, force: true });
});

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

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function ticketPath(id: string): string {
  return join(cacheRoot, 'tickets', `${digest(id)}.cdn`);
}

function archiveRequest(mediaType: 'image' | 'video', runId = 'synthetic-run') {
  const snapshot: RunSnapshot = {
    projectId,
    canvasRevision: 1,
    targetNodeId: 'synthetic-node',
    modelAlias: 'synthetic-model',
    parameters: {},
    submittedAt: '2026-08-26T00:00:00.000Z',
    nodes: [],
    edges: [],
    inputs: [],
  };
  const result: RunResult = {
    provider: 'newapi',
    summary: 'synthetic result',
    targetNodeId: snapshot.targetNodeId,
    mediaType,
    inputCount: 0,
  };
  return { runId, snapshot, result, providerJob };
}

function mockPrisma(writeVersion = vi.fn()): PrismaClient {
  return {
    asset: { findUnique: vi.fn().mockResolvedValue(null) },
    $transaction: async (callback: (tx: unknown) => unknown) =>
      callback({ asset: { create: vi.fn() }, assetVersion: { create: writeVersion } }),
  } as unknown as PrismaClient;
}

function mockBlobStore(): Required<ResultBlobStore> {
  return { put: vi.fn(), putFile: vi.fn(), delete: vi.fn().mockResolvedValue(undefined) };
}

describe('ResultMediaCache', () => {
  it('publishes complete bytes at the hash of the full key and skips oversized files', async () => {
    const cache = new ResultMediaCache(cacheRoot);
    const source = join(workspace, 'download');
    await writeFile(source, sourceContent);
    await cache.writeMedia({ key: mediaKey, filePath: source, sizeBytes: sourceContent.length });
    await cache.writeMedia({
      key: 'too-large',
      filePath: source,
      sizeBytes: 256 * 1024 * 1024 + 1,
    });
    await cache.writeMedia({ key: 'wrong-length', filePath: source, sizeBytes: 1 });
    expect(await readdir(cacheRoot)).toEqual([`${digest(mediaKey)}.media`]);
    expect(await readFile(join(cacheRoot, `${digest(mediaKey)}.media`))).toEqual(sourceContent);
  });

  it('evicts expired and oldest cache files within quota and preserves unrelated files', async () => {
    const cache = new ResultMediaCache(cacheRoot, { maxBytes: 10 });
    await cache.writeMedia({ key: 'expired', content: Buffer.from('aaaa') });
    const expired = join(cacheRoot, `${digest('expired')}.media`);
    const expiredAt = new Date(Date.now() - TTL_MS - 2000);
    await utimes(expired, expiredAt, expiredAt);
    await cache.writeMedia({ key: 'oldest', content: Buffer.from('bbbb') });
    const oldest = join(cacheRoot, `${digest('oldest')}.media`);
    const old = new Date(Date.now() - 2000);
    await utimes(oldest, old, old);
    await writeFile(join(cacheRoot, 'other.data'), Buffer.from('anything'));
    await cache.writeMedia({ key: 'recent', content: Buffer.from('cccc') });
    await cache.writeMedia({ key: 'newest', content: Buffer.from('dddd') });
    expect((await readdir(cacheRoot)).sort()).toEqual(
      [`${digest('recent')}.media`, `${digest('newest')}.media`, 'other.data'].sort(),
    );
  });

  it('writes only encrypted tickets and evicts them at the earlier provider expiration', async () => {
    const cache = new ResultMediaCache(cacheRoot, { keyring, maxTickets: 2 });
    const createdAt = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(createdAt);
    const expiresAt = createdAt + 30_000;
    const url = new URL(
      `https://cdn.media.com/video.mp4?expiresAt=${expiresAt}&expiration=${createdAt + 2 * TTL_MS}`,
    );
    const alive = cache.cdnCandidate(new URL('https://cdn.media.com/alive.mp4'))!;
    await cache.writeCdnTicket('alive', digest(sourceContent), alive);
    const candidate = cache.cdnCandidate(url)!;
    await cache.writeCdnTicket(assetId, digest(sourceContent), candidate);
    const file = ticketPath(assetId);
    const ciphertext = await readFile(file, 'utf8');
    expect(ciphertext).toMatch(/^mc:v2:/);
    expect(ciphertext).not.toContain(url.hostname);
    expect(JSON.parse(keyring.decrypt(ciphertext).plaintext)).toEqual({
      purpose: 'canvas-video-cdn-v2',
      assetId,
      version: 1,
      sha256: digest(sourceContent),
      url: url.href,
      createdAt,
      expiresAt,
    });
    now.mockReturnValue(expiresAt + 1);
    const replacement = cache.cdnCandidate(new URL('https://cdn.media.com/replacement.mp4'))!;
    await cache.writeCdnTicket('replacement', digest(sourceContent), replacement);
    await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(ticketPath('alive'))).resolves.toBeUndefined();
    expect(cache.cdnCandidate(url)).toBeUndefined();
  });

  it('retains finite provider deadlines and limits signatures and indefinite URLs to the exact host list', () => {
    const createdAt = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(createdAt);
    const cache = new ResultMediaCache(cacheRoot, { keyring, cdnHosts: ' CDN.Media.com ' });
    const withoutAllowlist = new ResultMediaCache(cacheRoot, { keyring });
    const url = new URL('https://cdn.media.com/video.mp4');
    expect(cache.cdnCandidate(url)?.expiresAt).toBeNull();
    expect(withoutAllowlist.cdnCandidate(url)?.expiresAt).toBe(createdAt + TTL_MS);
    expect(cache.cdnCandidate(new URL(`${url.href}?`))?.expiresAt).toBe(createdAt + TTL_MS);
    const longExpiry = createdAt + 20 * TTL_MS;
    url.searchParams.set('Expire', new Date(longExpiry).toISOString());
    expect(withoutAllowlist.cdnCandidate(url)?.expiresAt).toBe(longExpiry);
    url.search = '';
    url.searchParams.set('SIGN', 'synthetic-signature');
    expect(cache.cdnCandidate(url)).toBeUndefined();
    url.searchParams.set('Expire', new Date(longExpiry).toISOString());
    expect(cache.cdnCandidate(url)?.expiresAt).toBe(longExpiry);
    const expirySeconds = Math.floor((createdAt + SHORT_LEAD_MS) / 1000);
    url.searchParams.set('expires', String(expirySeconds));
    expect(cache.cdnCandidate(url)?.expiresAt).toBe(expirySeconds * 1000);
    expect(withoutAllowlist.cdnCandidate(url)).toBeUndefined();
    url.hostname = 'sub.cdn.media.com';
    expect(cache.cdnCandidate(url)).toBeUndefined();
  });

  it('accepts signed GETs from new public hosts by default and respects explicit restrictions', () => {
    const base = 'https://cdn.media.com/video.mp4';
    const url = new URL(signedVideoUrl(base));
    for (const options of [
      { cdnHosts: 'media.com' },
      { cdnHosts: 'off' },
      { cdnHosts: 'other.media.com' },
      { storageUrls: ['https://media.com'] },
      { excludedUrls: [base] },
    ]) {
      expect(
        new ResultMediaCache(cacheRoot, { keyring, ...options }).cdnCandidate(url),
      ).toBeUndefined();
    }
    const cache = new ResultMediaCache(cacheRoot, { keyring });
    const listed = new ResultMediaCache(cacheRoot, {
      keyring,
      cdnHosts: ' CDN.media.com, second.media.com ',
    });
    expect(listed.cdnCandidate(url)?.url).toBe(url.href);
    expect(cache.cdnCandidate(url)?.url).toBe(url.href);
    const other = new URL('https://unrelated.media.com/video.mp4');
    const plain = cache.cdnCandidate(other)!;
    expect(plain.expiresAt).toBe(plain.createdAt + TTL_MS);
    const otherSigned = new URL(signedVideoUrl(other.href) + '&x-id=GetObject');
    expect(cache.cdnCandidate(otherSigned)?.url).toBe(otherSigned.href);
    expect(listed.cdnCandidate(otherSigned)).toBeUndefined();
    expect(cache.cdnCandidate(new URL(base + '?access=synthetic'))).toBeUndefined();
    expect(cache.cdnCandidate(new URL(base + '?sig=synthetic'))).toBeUndefined();
    expect(
      cache.cdnCandidate(new URL(signedVideoUrl(base, Date.now() - 70_000, 60))),
    ).toBeUndefined();
    expect(cache.cdnCandidate(new URL(url.href + '&other=value'))).toBeUndefined();
  });

  it('retains long-lived and indefinite tickets through media TTL and quota eviction', async () => {
    const createdAt = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(createdAt);
    const cache = new ResultMediaCache(cacheRoot, {
      keyring,
      cdnHosts: 'cdn.media.com',
      maxBytes: 4,
    });
    const longExpiry = createdAt + 20 * TTL_MS;
    const long = cache.cdnCandidate(
      new URL(`https://cdn.media.com/video.mp4?expires=${longExpiry}`),
    )!;
    const indefinite = cache.cdnCandidate(new URL('https://cdn.media.com/video.mp4'))!;
    await cache.writeCdnTicket('long', digest(sourceContent), long);
    await cache.writeCdnTicket('indefinite', digest(sourceContent), indefinite);
    await cache.writeMedia({ key: 'old', content: Buffer.from('old') });
    await cache.writeMedia({ key: 'next', content: Buffer.from('next') });
    const old = new Date(createdAt - TTL_MS - 2000);
    const stale = join(cacheRoot, `${digest('next')}.media`);
    await utimes(stale, old, old);
    await cache.writeMedia({ key: 'last', content: Buffer.from('last') });
    await expect(access(stale)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      JSON.parse(keyring.decrypt(await readFile(ticketPath('long'), 'utf8')).plaintext),
    ).toMatchObject({ expiresAt: longExpiry });
    expect(
      JSON.parse(keyring.decrypt(await readFile(ticketPath('indefinite'), 'utf8')).plaintext),
    ).toMatchObject({ expiresAt: null });
  });

  it('enforces the independent ticket limit after restart and preserves unrelated files', async () => {
    const first = new ResultMediaCache(cacheRoot, {
      keyring,
      cdnHosts: 'cdn.media.com',
      maxTickets: 2,
    });
    const permanent = first.cdnCandidate(new URL('https://cdn.media.com/video.mp4'))!;
    await first.writeCdnTicket('oldest', digest(sourceContent), permanent);
    await first.writeMedia({ key: mediaKey, content: sourceContent });
    await first.writeCdnTicket('current', digest(sourceContent), permanent);
    const directory = dirname(ticketPath('oldest'));
    const orphan = `${ticketPath('current')}.00000000-0000-0000-0000-000000000000.tmp`;
    const unrelated = join(directory, 'other.data');
    await writeFile(orphan, 'partial');
    await writeFile(unrelated, 'synthetic-other');
    const restarted = new ResultMediaCache(cacheRoot, { keyring, maxTickets: 2 });
    const next = restarted.cdnCandidate(new URL('https://cdn.media.com/video.mp4'))!;
    await restarted.writeCdnTicket('next', digest(sourceContent), next);
    await expect(access(ticketPath('oldest'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(orphan)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(ticketPath('current'))).resolves.toBeUndefined();
    await expect(access(ticketPath('next'))).resolves.toBeUndefined();
    expect(await readFile(unrelated, 'utf8')).toBe('synthetic-other');
    expect(await readFile(join(cacheRoot, `${digest(mediaKey)}.media`))).toEqual(sourceContent);
  });

  it.each([
    'https://cdn.media.com/video.mp4?token=fixture',
    'https://cdn.media.com/video.mp4?X-Amz-Signature=fixture',
    'https://cdn.media.com/video.mp4?AccessKeyId=fixture',
    'https://cdn.media.com/video.mp4?unknown=fixture',
    'https://cdn.media.com/video.mp4?expires=invalid',
    'https://cdn.media.com/video.mp4#fragment',
    'https://fixture@cdn.media.com/video.mp4',
    'https://cdn.media.com/token/fixture/video.mp4',
    'https://canvas.media.com/video.mp4',
    'https://new-api.media.com/video.mp4',
    'https://storage.media.com/video.mp4',
    'https://bucket.storage.media.com/video.mp4',
    'https://bucket.s3.oss-cn-hongkong.aliyuncs.com/video.mp4',
    'https://localhost/video.mp4',
    'https://service.internal/video.mp4',
    'https://192.168.0.1/video.mp4',
    'http://cdn.media.com/video.mp4',
  ])('rejects sensitive or nonpublic candidate %s', (value) => {
    const cache = new ResultMediaCache(cacheRoot, {
      keyring,
      excludedUrls: ['https://canvas.media.com', 'https://new-api.media.com'],
      storageUrls: ['https://storage.media.com'],
    });
    expect(cache.cdnCandidate(new URL(value))).toBeUndefined();
    expect(cache.cdnCandidate(new URL(value), 'preview')).toBeUndefined();
  });

  it('isolates temporary query permissions from permanent tickets and respects host policy', () => {
    const url = new URL('https://other.media.com/clip.mp4?sig=fixture&quality=hd');
    const cache = new ResultMediaCache(cacheRoot, { keyring });
    expect(cache.cdnCandidate(url, 'preview')?.url).toBe(url.href);
    expect(cache.cdnCandidate(url)).toBeUndefined();
    for (const options of [
      { cdnHosts: 'off' },
      { cdnHosts: 'cdn.media.com' },
      { storageUrls: ['https://media.com'] },
      { excludedUrls: [url.href] },
    ]) {
      expect(
        new ResultMediaCache(cacheRoot, { keyring, ...options }).cdnCandidate(url, 'preview'),
      ).toBeUndefined();
    }
  });

  it('disables unconfigured caching and supports turning off only tickets', async () => {
    expect(createResultMediaCacheFromEnvironment({})).toBeUndefined();
    expect(
      createResultMediaCacheFromEnvironment({ RESULT_MEDIA_CACHE_ROOT: 'relative' }),
    ).toBeUndefined();
    const cache = new ResultMediaCache(cacheRoot, { keyring, cdnHosts: ' off ' });
    expect(cache.cdnCandidate(new URL('https://cdn.media.com/video.mp4'))).toBeUndefined();
    await cache.writeMedia({ key: mediaKey, content: sourceContent });
    expect(await readdir(cacheRoot)).toEqual([`${digest(mediaKey)}.media`]);
  });
});

describe('result archiving cache integration', () => {
  it.each(['plain', 'presigned', 'temporary'])(
    'publishes an encrypted %s run preview while the original transfer is still open',
    async (sourceType) => {
      const blobStore = mockBlobStore();
      const writeVersion = vi.fn();
      const presigned = sourceType === 'presigned';
      const cache = new ResultMediaCache(cacheRoot, { keyring });
      const base = 'https://cdn.media.com/video.mp4';
      const url = presigned
        ? signedVideoUrl(base)
        : sourceType === 'temporary'
          ? 'https://new-cdn.media.com/clip.mp4?sig=synthetic&format=mp4'
          : base;
      let finishTransfer!: () => void;
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(sourceContent.subarray(0, 8));
          finishTransfer = () => {
            controller.enqueue(sourceContent.subarray(8));
            controller.close();
          };
        },
      });
      const fetchImpl = vi.fn().mockResolvedValue(
        new Response(source, {
          headers: { 'content-type': 'video/mp4', 'content-length': String(sourceContent.length) },
        }),
      );
      const archiver = new PrismaResultAssetArchiver(mockPrisma(writeVersion), {
        blobStore,
        resultMediaCache: cache,
        archiveDirectory: workspace,
        strictDns: true,
        lookupHost: async () => [{ address: '8.8.8.8', family: 4 }],
        fetchImpl,
      });
      const request = archiveRequest('video');
      const videoPreview = { attempt: 2, archiveId: previewArchiveId };
      const publish = vi.spyOn(cache, 'writeRunVideoPreview');
      const archive = archiver.archive({
        ...request,
        videoPreview,
        archiveInput: { mediaType: 'video', mimeType: 'video/mp4', contentUrl: url },
      });
      try {
        await expect.poll(() => publish.mock.calls.length).toBe(1);
        await publish.mock.results[0]?.value;
        const ticketKey = JSON.stringify([
          'run-video-preview',
          request.runId,
          videoPreview.attempt,
          videoPreview.archiveId,
        ]);
        const ciphertext = await readFile(ticketPath(ticketKey), 'utf8');
        expect(ciphertext).not.toContain(url);
        const ticket = JSON.parse(keyring.decrypt(ciphertext).plaintext);
        expect(ticket).toMatchObject({
          purpose: 'canvas-run-video-preview-v1',
          runId: request.runId,
          ...videoPreview,
          url,
        });
        expect(ticket.expiresAt - ticket.createdAt).toBe(presigned ? 1_800_000 : 120_000);
        expect(blobStore.putFile).not.toHaveBeenCalled();
        expect(writeVersion).not.toHaveBeenCalled();
      } finally {
        finishTransfer();
        await archive;
        await archiver.waitForBackgroundTasks();
      }
      expect(await archive).toMatchObject({ version: 1, sha256: digest(sourceContent) });
      expect(fetchImpl).toHaveBeenCalledOnce();
      const saved = await archive;
      if (sourceType === 'temporary') {
        await expect(access(ticketPath(saved!.assetId))).rejects.toMatchObject({ code: 'ENOENT' });
        return;
      }
      const encrypted = await readFile(ticketPath(saved!.assetId), 'utf8');
      expect(JSON.parse(keyring.decrypt(encrypted).plaintext)).toMatchObject({
        purpose: 'canvas-video-cdn-v2',
        version: 1,
        sha256: digest(sourceContent),
        url,
      });
    },
  );

  it('caches the full original key and thumbnail after primary archive commit', async () => {
    const blobStore = mockBlobStore();
    const cache = new ResultMediaCache(cacheRoot);
    const writeMedia = vi.spyOn(cache, 'writeMedia');
    const thumbnail = Buffer.from('thumbnail');
    const writeVersion = vi.fn(() => expect(writeMedia).not.toHaveBeenCalled());
    const archiver = new PrismaResultAssetArchiver(mockPrisma(writeVersion), {
      blobStore,
      resultMediaCache: cache,
      keyPrefix: 'environment/assets',
      derivativeGenerator: {
        generate: async () => [{ kind: 'thumbnail', mimeType: 'image/jpeg', content: thumbnail }],
      },
    });
    const result = await archiver.archive({
      ...archiveRequest('image'),
      archiveInput: { mediaType: 'image', mimeType: 'image/png', content: sourceContent },
    });
    await archiver.waitForBackgroundTasks();
    const key = `environment/assets/${result!.assetId}/v1-${digest(sourceContent)}`;
    expect(await readFile(join(cacheRoot, `${digest(key)}.media`))).toEqual(sourceContent);
    expect(
      await readFile(join(cacheRoot, `${digest(`${key}.derivatives/thumbnail`)}.media`)),
    ).toEqual(thumbnail);
  });

  it('keeps downloaded files alive for background caching and writes a ticket from the same transfer', async () => {
    const blobStore = mockBlobStore();
    const cache = new ResultMediaCache(cacheRoot, { keyring });
    const writeMedia = cache.writeMedia.bind(cache);
    const url = 'https://cdn.media.com/video.mp4';
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(sourceContent, { headers: { 'content-type': 'video/mp4' } }));
    const archiver = new PrismaResultAssetArchiver(mockPrisma(), {
      blobStore,
      resultMediaCache: cache,
      archiveDirectory: workspace,
      strictDns: true,
      lookupHost: async () => [{ address: '8.8.8.8', family: 4 }],
      fetchImpl,
    });
    let unblock!: () => void;
    const untilReleased = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    vi.spyOn(cache, 'writeMedia').mockImplementation(async (input) => {
      await untilReleased;
      return writeMedia(input);
    });
    const result = await archiver.archive({
      ...archiveRequest('video'),
      archiveInput: { mediaType: 'video', mimeType: 'video/mp4', contentUrl: url },
    });
    const [key, source] = vi.mocked(blobStore.putFile).mock.calls[0]!;
    try {
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).not.toContain(url);
      expect(await readFile(source)).toEqual(sourceContent);
    } finally {
      unblock();
      await archiver.waitForBackgroundTasks();
    }
    expect(await readFile(join(cacheRoot, `${digest(key)}.media`))).toEqual(sourceContent);
    await expect(access(dirname(source))).rejects.toMatchObject({ code: 'ENOENT' });
    const ciphertext = await readFile(ticketPath(result!.assetId), 'utf8');
    expect(JSON.parse(keyring.decrypt(ciphertext).plaintext)).toMatchObject({ url });
  });

  it('publishes poster and deferred video preview after their respective metadata commits', async () => {
    const blobStore = mockBlobStore();
    const resultMediaCache = new ResultMediaCache(cacheRoot);
    const writeMedia = vi.spyOn(resultMediaCache, 'writeMedia');
    const poster = Buffer.from('synthetic-poster');
    const preview = Buffer.from('synthetic-preview');
    const update = vi.fn(() => {
      expect(writeMedia.mock.calls.map(([entry]) => entry.key)).not.toContainEqual(
        expect.stringMatching(/\.derivatives\/preview$/),
      );
    });
    const prisma = {
      asset: { findUnique: vi.fn().mockResolvedValue(null) },
      $transaction: async (callback: (tx: unknown) => unknown) =>
        callback({
          asset: {
            create: vi.fn(),
            findUnique: vi.fn().mockResolvedValue({ metadata: {}, archivedAt: null }),
            update,
          },
          assetVersion: { create: vi.fn(), updateMany: vi.fn() },
        }),
    } as unknown as PrismaClient;
    const archiver = new PrismaResultAssetArchiver(prisma, {
      blobStore,
      resultMediaCache,
      backgroundVideoPostProcess: true,
      metadataExtractor: {
        extract: async () => ({}),
        extractWithVideoPreviewProbe: async () => ({
          metadata: {},
          videoProbe: { durationSeconds: 1, width: 1920, height: 1080, audioStreamCount: 0 },
        }),
      },
      derivativeGenerator: {
        generate: async () => [{ kind: 'poster', mimeType: 'image/jpeg', content: poster }],
      },
      videoPreviewGenerator: {
        generate: async () => ({ mimeType: 'video/mp4', content: preview }),
      },
    });
    const result = await archiver.archive({
      ...archiveRequest('video'),
      archiveInput: { mediaType: 'video', mimeType: 'video/mp4', content: sourceContent },
    });
    await archiver.waitForBackgroundTasks();
    const key = `assets/${result!.assetId}/v1-${digest(sourceContent)}`;
    expect(update).toHaveBeenCalledOnce();
    expect(await readFile(join(cacheRoot, `${digest(`${key}.derivatives/poster`)}.media`))).toEqual(
      poster,
    );
    expect(
      await readFile(join(cacheRoot, `${digest(`${key}.derivatives/preview`)}.media`)),
    ).toEqual(preview);
  });

  it('leaves the cache empty when the primary asset transaction fails', async () => {
    const writes = vi.fn(() => {
      throw new Error('synthetic-commit-failure');
    });
    const archiver = new PrismaResultAssetArchiver(mockPrisma(writes), {
      blobStore: mockBlobStore(),
      resultMediaCache: new ResultMediaCache(cacheRoot),
    });
    await expect(
      archiver.archive({
        ...archiveRequest('image'),
        archiveInput: { mediaType: 'image', mimeType: 'image/png', content: sourceContent },
      }),
    ).rejects.toThrow('synthetic-commit-failure');
    await archiver.waitForBackgroundTasks();
    await expect(access(cacheRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['header', 'internal', 'rewritten', 'unchecked', 'octet-stream'])(
    'does not issue tickets for %s sources',
    async (reason) => {
      const blobStore = mockBlobStore();
      const resultMediaCache = new ResultMediaCache(cacheRoot, { keyring });
      const writeRunPreview = vi.spyOn(resultMediaCache, 'writeRunVideoPreview');
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(sourceContent, {
          headers: {
            'content-type': reason === 'octet-stream' ? 'application/octet-stream' : 'video/mp4',
          },
        }),
      );
      const archiver = new PrismaResultAssetArchiver(mockPrisma(), {
        blobStore,
        resultMediaCache,
        archiveDirectory: workspace,
        strictDns: reason !== 'unchecked',
        allowHttp: false,
        ...(reason === 'internal'
          ? {
              trustedInternalOrigins: {
                publicOrigin: 'https://cdn.media.com',
                internalOrigin: 'http://upstream:3000',
              },
            }
          : {}),
        lookupHost: async () => [{ address: '8.8.8.8', family: 4 }],
        fetchImpl,
      });
      await archiver.archive({
        ...archiveRequest('video'),
        videoPreview: { attempt: 1, archiveId: previewArchiveId },
        archiveInput: {
          mediaType: 'video',
          mimeType: 'video/mp4',
          contentUrl: `${reason === 'rewritten' ? 'http' : 'https'}://cdn.media.com/video.mp4`,
          ...(reason === 'header' ? { contentHeaders: { Accept: 'video/mp4' } } : {}),
        },
      });
      await archiver.waitForBackgroundTasks();
      expect(writeRunPreview).not.toHaveBeenCalled();
      if (reason !== 'octet-stream') {
        expect(await readdir(cacheRoot)).toEqual([expect.stringMatching(/\.media$/)]);
      }
    },
  );

  it('keeps successful primary archives when the cache is unwritable', async () => {
    await writeFile(cacheRoot, 'synthetic-nondirectory');
    const blobStore = mockBlobStore();
    const archiver = new PrismaResultAssetArchiver(mockPrisma(), {
      blobStore,
      resultMediaCache: new ResultMediaCache(cacheRoot),
    });
    const archived = await archiver.archive({
      ...archiveRequest('image'),
      archiveInput: { mediaType: 'image', mimeType: 'image/png', content: sourceContent },
    });
    await archiver.waitForBackgroundTasks();
    expect(archived?.sha256).toBe(digest(sourceContent));
    expect(blobStore.put).toHaveBeenCalledTimes(1);
    expect(blobStore.delete).not.toHaveBeenCalled();
    expect(await readFile(cacheRoot, 'utf8')).toBe('synthetic-nondirectory');
  });
});
