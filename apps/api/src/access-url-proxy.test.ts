import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp, type BuildAppOptions } from './fixtures/test-app';
import { MemoryAssetStore, type AssetContentSource, type AssetStore } from './assets';
import { ResultMediaCache } from './result-media-cache';
import { createVideoMirror } from './video-mirror';
import { signHs256Jwt } from './auth';
import type { S3DownloadMode } from './upload-transport';

/** 只用于内存 HTTP 请求的合成 JWT 密钥，不连接数据库或 Provider。 */
const jwtSecret = 'access-url-proxy-test-secret';
/** 合成用户 ID 遵循生产认证要求的 UUID 格式。 */
const ownerId = '11111111-1111-4111-8111-111111111111';
/** 用于验证跨所有者隔离的第二个合成用户。 */
const otherOwnerId = '22222222-2222-4222-8222-222222222222';
/** 跟踪测试创建的实例，确保失败路径也释放内部计时器。 */
const apps: FastifyInstance[] = [];
/** 覆盖原文件、固定版本及所有派生预览的签名资源边界。 */
const resources = [
  { name: 'content', body: {}, path: '/content', content: 'source-bytes', mimeType: 'image/png' },
  {
    name: 'version',
    body: { version: 1 },
    path: '/versions/1/content',
    content: 'source-bytes',
    mimeType: 'image/png',
  },
  {
    name: 'thumbnail',
    body: { derivative: 'thumbnail' },
    path: '/derivatives/thumbnail',
    content: 'thumbnail-bytes',
    mimeType: 'image/jpeg',
  },
  {
    name: 'poster',
    body: { derivative: 'poster' },
    path: '/derivatives/poster',
    content: 'poster-bytes',
    mimeType: 'image/jpeg',
  },
  {
    name: 'waveform',
    body: { derivative: 'waveform' },
    path: '/derivatives/waveform',
    content: 'waveform-bytes',
    mimeType: 'image/png',
  },
] as const;

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('API_AUTH_TOKEN', '');
  vi.stubEnv('API_JWT_SECRET', jwtSecret);
  vi.stubEnv('CORS_ORIGIN', '');
  vi.stubEnv('API_TRUST_PROXY_HOPS', undefined);
});

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/**
 * 创建保留真实路由和资源授权检查的内存测试实例。
 * @param mode 下载方式；省略时验证默认 direct 契约。
 * @param logger 默认关闭日志；仅日志脱敏测试注入内存输出。
 * @returns 实例、两个不同所有者的资产、合成用户认证头及原生签名替身。
 */
async function createFixture(
  mode?: S3DownloadMode,
  logger: BuildAppOptions['logger'] = false,
  videoMirror?: BuildAppOptions['videoMirror'],
  getVideoPreviewSource?: AssetStore['getVideoPreviewSource'],
  chinaMediaMirror?: BuildAppOptions['chinaMediaMirror'],
  resultMediaCache?: BuildAppOptions['resultMediaCache'],
) {
  const nativeUrl = 'https://storage.example/private-bucket/object?X-Amz-Signature=test';
  const presign = vi
    .fn<NonNullable<AssetStore['createPresignedGetUrl']>>()
    .mockResolvedValue(nativeUrl);
  const store = Object.assign(new MemoryAssetStore(), {
    createPresignedGetUrl: presign,
    getVideoPreviewSource,
  });
  const asset = await store.create({
    name: 'source.png',
    mediaType: 'image',
    mimeType: 'image/png',
    content: Buffer.from('source-bytes'),
    ownerId,
    derivatives: {
      thumbnail: { mimeType: 'image/jpeg', content: Buffer.from('thumbnail-bytes') },
      poster: { mimeType: 'image/jpeg', content: Buffer.from('poster-bytes') },
      waveform: { mimeType: 'image/png', content: Buffer.from('waveform-bytes') },
    },
  });
  const otherAsset = await store.create({
    name: 'private.png',
    mediaType: 'image',
    mimeType: 'image/png',
    content: Buffer.from('other-owner-bytes'),
    ownerId: otherOwnerId,
  });
  const app = buildApp({
    logger,
    assetStore: store,
    videoMirror,
    chinaMediaMirror,
    resultMediaCache,
    ...(mode === undefined ? {} : { s3DownloadMode: mode }),
    userExists: async (userId) => [ownerId, otherOwnerId].includes(userId),
  });
  apps.push(app);
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const ownerHeaders = {
    authorization: `Bearer ${signHs256Jwt({ sub: ownerId, exp: expiresAt }, jwtSecret)}`,
  };
  const otherHeaders = {
    authorization: `Bearer ${signHs256Jwt({ sub: otherOwnerId, exp: expiresAt }, jwtSecret)}`,
  };
  return { app, store, asset, otherAsset, ownerHeaders, otherHeaders, presign, nativeUrl };
}

describe('下载中途取消', () => {
  it.each(['primary', 'mirror'] as const)(
    '%s 等待响应头时断开会取消读取，销毁迟到正文且不触发额外回源',
    async (kind) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const late = Readable.from([Buffer.from('bcd')]);
      let pending: AbortSignal | undefined;
      const slowRead = async (signal?: AbortSignal) => {
        pending = signal;
        await gate;
        if (kind === 'mirror') throw new Error('cancelled mirror');
        return late;
      };
      const mirror: NonNullable<BuildAppOptions['chinaMediaMirror']> = {
        sign: vi.fn(),
        delete: vi.fn(),
        open: (_id, _digest, _size, _type, _range, signal) => slowRead(signal),
      };
      const { app, store, ownerHeaders } = await createFixture(
        'proxy',
        false,
        undefined,
        undefined,
        kind === 'mirror' ? mirror : undefined,
      );
      const asset = await store.create({
        name: 'clip.mp4',
        mediaType: 'video',
        mimeType: 'video/mp4',
        ownerId,
        content: Buffer.from('abcdef'),
        metadata: { generated: true, mediaMirror: 'cn-hangzhou-v1' },
      });
      const primary = vi.fn<AssetContentSource['open']>((_range, signal) => slowRead(signal));
      vi.spyOn(store, 'getVersionContentSource').mockResolvedValue({ sizeBytes: 6, open: primary });
      const origin = await app.listen({ host: '127.0.0.1', port: 0 });
      const controller = new AbortController();
      const cancelled = fetch(`${origin}/v1/assets/${asset.id}/versions/1/content`, {
        headers: { ...ownerHeaders, range: 'bytes=1-3', 'x-canvas-download': '1' },
        signal: controller.signal,
      }).catch((error: Error) => error.name);
      try {
        await vi.waitFor(() => expect(pending?.aborted).toBe(false));
        controller.abort();
        expect(await cancelled).toBe('AbortError');
        await vi.waitFor(() => expect(pending?.aborted).toBe(true));
        release();
        // 让迟到的 open 完成并走完响应交接，再核对是否回源。
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (kind === 'mirror') expect(primary).not.toHaveBeenCalled();
        else {
          expect(primary).toHaveBeenCalledExactlyOnceWith({ start: 1, end: 3 }, pending);
          expect(late.destroyed).toBe(true);
        }
      } finally {
        controller.abort();
        release();
        late.destroy();
      }
    },
  );
});

describe('fixed-version video playback', () => {
  it('isolates proxy tokens by quality, version and owner, and streams only requested bytes', async () => {
    const previewSource = vi.fn<NonNullable<AssetStore['getVideoPreviewSource']>>();
    const { app, store, ownerHeaders, otherHeaders, presign } = await createFixture(
      'direct',
      false,
      undefined,
      previewSource,
    );
    const video = await store.create({
      name: 'clip.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('full-original'),
      ownerId,
    });
    const open = vi.fn<AssetContentSource['open']>(async (range) => {
      const { Readable } = await import('node:stream');
      return Readable.from([
        Buffer.from('light').subarray(range?.start ?? 0, range ? range.end + 1 : undefined),
      ]);
    });
    const sign = vi.fn().mockResolvedValue('https://synthetic.invalid/preview');
    const lookup = vi
      .fn<NonNullable<AssetStore['getVideoPreviewSource']>>()
      .mockResolvedValue({ sizeBytes: 5, open, sign });
    previewSource.mockImplementation(lookup);
    const issue = (payload: Record<string, unknown>, headers = ownerHeaders) =>
      app.inject({ method: 'POST', url: `/v1/assets/${video.id}/access-url`, headers, payload });
    const request = { playback: 'preview', version: 1 };
    expect((await issue(request, otherHeaders)).statusCode).toBe(404);
    expect((await issue({ ...request, version: 2 })).statusCode).toBe(404);
    expect((await issue({ playback: 'preview', derivative: 'poster' })).statusCode).toBe(400);
    expect(lookup).not.toHaveBeenCalled();
    expect((await issue(request)).json()).toMatchObject({
      playback: 'preview',
      url: 'https://synthetic.invalid/preview',
    });
    expect(lookup).toHaveBeenCalledWith(video.id, 1, expect.objectContaining({ ownerId }));
    const { url, playback } = (await issue({ playback: 'preview', mode: 'proxy' })).json();
    expect(playback).toBe('preview');
    expect(url).toContain('/versions/1/preview?');
    expect(sign).toHaveBeenCalledTimes(1);
    expect(presign).not.toHaveBeenCalled();
    for (const path of [url.replace('/preview?', '/content?'), url.replace('/1/', '/2/')]) {
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401);
    }
    const head = await app.inject({ method: 'HEAD', url });
    expect(head.headers['content-length']).toBe('5');
    expect(
      (await app.inject({ method: 'GET', url, headers: { range: 'bytes=5-' } })).statusCode,
    ).toBe(416);
    expect(open).not.toHaveBeenCalled();
    const part = await app.inject({ method: 'GET', url, headers: { range: 'bytes=1-3' } });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 1-3/5');
    expect(part.body).toBe('igh');
    expect(open).toHaveBeenCalledExactlyOnceWith({ start: 1, end: 3 }, expect.any(AbortSignal));
    expect((await issue({ version: 1 })).json()).not.toHaveProperty('playback');
    lookup.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('unavailable'));
    for (let i = 0; i < 2; i++)
      expect((await issue(request)).json()).toMatchObject({ playback: 'original' });
  });
});

describe('proxy asset access URLs', () => {
  it.each([{}, { version: 1 }])('serves signed video ranges over HTTP for %j', async (selector) => {
    const { app, store, ownerHeaders, presign } = await createFixture('direct');
    const content = Buffer.from('video-bytes-for-range');
    const video = await store.create({
      name: 'preview.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content,
      ownerId,
    });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const issued = await fetch(`${origin}/v1/assets/${video.id}/access-url`, {
      method: 'POST',
      headers: { ...ownerHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ ...selector, mode: 'proxy' }),
      signal: AbortSignal.timeout(5_000),
    });
    expect(issued.status).toBe(200);
    const { url } = (await issued.json()) as { url: string };
    const signedUrl = new URL(url, origin);
    const head = await fetch(signedUrl, { method: 'HEAD', signal: AbortSignal.timeout(5_000) });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('video/mp4');
    expect(head.headers.get('content-length')).toBe(String(content.byteLength));
    expect((await head.arrayBuffer()).byteLength).toBe(0);

    const partial = await fetch(signedUrl, {
      headers: { range: 'bytes=6-10' },
      signal: AbortSignal.timeout(5_000),
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(`bytes 6-10/${content.byteLength}`);
    expect(partial.headers.get('content-length')).toBe('5');
    expect(await partial.text()).toBe('bytes');
    const invalidRange = await fetch(signedUrl, {
      headers: { range: 'bytes=99-' },
      signal: AbortSignal.timeout(5_000),
    });
    expect(invalidRange.status).toBe(416);
    expect(invalidRange.headers.get('content-range')).toBe(`bytes */${content.byteLength}`);
    expect((await invalidRange.arrayBuffer()).byteLength).toBe(0);
    expect(presign).not.toHaveBeenCalled();
  });

  it.each(resources.slice(0, 2))('accepts signed HEAD for $name', async ({ body }) => {
    const { app, asset, ownerHeaders } = await createFixture('proxy');
    const issued = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: body,
    });
    const { url } = issued.json<{ url: string }>();
    const response = await app.inject({ method: 'HEAD', url });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('image/png');
    expect(response.headers['content-length']).toBe('12');
    expect(response.rawPayload.byteLength).toBe(0);
  });

  it.each(resources.slice(0, 2))('serves single byte ranges for signed $name', async ({ body }) => {
    const { app, asset, ownerHeaders } = await createFixture('proxy');
    const issued = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: body,
    });
    const { url } = issued.json<{ url: string }>();
    for (const [range, content, contentRange] of [
      ['bytes=2-5', 'urce', 'bytes 2-5/12'],
      ['bytes=6-', '-bytes', 'bytes 6-11/12'],
      ['bytes=-5', 'bytes', 'bytes 7-11/12'],
      ['bytes=0-99', 'source-bytes', 'bytes 0-11/12'],
    ]) {
      const response = await app.inject({ method: 'GET', url, headers: { range } });
      expect(response.statusCode).toBe(206);
      expect(response.headers['accept-ranges']).toBe('bytes');
      expect(response.headers['content-range']).toBe(contentRange);
      expect(response.headers['content-length']).toBe(String(content!.length));
      expect(response.body).toBe(content);
    }
    for (const range of ['bytes=20-30', 'bytes=5-2', 'bytes=-0', 'bytes=0-2,4-6', 'invalid']) {
      const response = await app.inject({ method: 'GET', url, headers: { range } });
      expect(response.statusCode).toBe(416);
      expect(response.headers['content-range']).toBe('bytes */12');
      expect(response.rawPayload.byteLength).toBe(0);
    }
  });

  it.each(resources.slice(0, 2))(
    'does not open $name for HEAD or invalid ranges and streams only selected bytes for GET',
    async ({ name, body }) => {
      const { app, store, asset, ownerHeaders } = await createFixture('proxy');
      const originalContent = store.getContentSource.bind(store);
      const originalVersion = store.getVersionContentSource.bind(store);
      const open = vi.fn((source: AssetContentSource, range?: { start: number; end: number }) =>
        source.open(range),
      );
      const wrap = (source: AssetContentSource | undefined) =>
        source && {
          ...source,
          open: (range?: { start: number; end: number }) => open(source, range),
        };
      vi.spyOn(store, 'getContentSource').mockImplementation(async (id, scope) =>
        wrap(await originalContent(id, scope)),
      );
      vi.spyOn(store, 'getVersionContentSource').mockImplementation(async (id, version, scope) =>
        wrap(await originalVersion(id, version, scope)),
      );
      const bufferedContent = vi.spyOn(store, 'get');
      const bufferedVersion = vi.spyOn(store, 'getVersionContent');
      const issued = await app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: ownerHeaders,
        payload: body,
      });
      const { url } = issued.json<{ url: string }>();
      const head = await app.inject({ method: 'HEAD', url, headers: { range: 'bytes=2-5' } });
      expect(head.statusCode).toBe(206);
      expect(head.headers['content-range']).toBe('bytes 2-5/12');
      expect(head.headers['content-length']).toBe('4');
      expect(head.rawPayload.byteLength).toBe(0);
      expect(
        (await app.inject({ method: 'GET', url, headers: { range: 'bytes=20-30' } })).statusCode,
      ).toBe(416);
      expect(open).not.toHaveBeenCalled();
      const partial = await app.inject({ method: 'GET', url, headers: { range: 'bytes=2-5' } });
      expect(partial.body).toBe('urce');
      expect(open).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { start: 2, end: 5 });
      expect(bufferedContent).not.toHaveBeenCalled();
      expect(bufferedVersion).not.toHaveBeenCalled();
      if (name === 'content')
        expect(store.getContentSource).toHaveBeenCalledWith(asset.id, { ownerId });
      else expect(store.getVersionContentSource).toHaveBeenCalledWith(asset.id, 1, { ownerId });
    },
  );

  it.each([
    {
      method: 'POST' as const,
      payload: { version: 1 },
      error: 'asset not found',
    },
    {
      method: 'GET' as const,
      payload: undefined,
      error: 'asset version not found',
    },
  ])('keeps a missing source object as 404 for $method fixed-version access', async (request) => {
    const { app, store, asset, ownerHeaders, presign } = await createFixture('proxy');
    const get = vi.spyOn(store, 'get');
    const hasContent = vi.spyOn(store, 'hasContent').mockResolvedValue(false);
    const getVersionContent = vi.spyOn(store, 'getVersionContent');

    const response = await app.inject({
      method: request.method,
      url:
        request.method === 'POST'
          ? `/v1/assets/${asset.id}/access-url`
          : `/v1/assets/${asset.id}/versions/1/content`,
      headers: ownerHeaders,
      ...(request.payload ? { payload: request.payload } : {}),
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: request.error });
    expect(hasContent).toHaveBeenCalledExactlyOnceWith(asset.id, {}, { ownerId });
    expect(get).not.toHaveBeenCalled();
    expect(getVersionContent).not.toHaveBeenCalled();
    expect(presign).not.toHaveBeenCalled();
  });

  it('falls back to full reads for an ownership-aware legacy store', async () => {
    const { app: fixtureApp, store, asset, ownerHeaders } = await createFixture('proxy');
    await fixtureApp.close();
    apps.splice(apps.indexOf(fixtureApp), 1);
    const get = vi.spyOn(store, 'get');
    const getVersionContent = vi.spyOn(store, 'getVersionContent');
    const legacyStore: AssetStore = {
      create: store.create.bind(store),
      list: store.list.bind(store),
      getOwnership: store.getOwnership.bind(store),
      get: store.get.bind(store),
      delete: store.delete.bind(store),
      createVersion: store.createVersion.bind(store),
      listVersions: store.listVersions.bind(store),
      getVersionContent: store.getVersionContent.bind(store),
      getDerivative: store.getDerivative.bind(store),
      update: store.update.bind(store),
      setArchived: store.setArchived.bind(store),
    };
    const app = buildApp({
      logger: false,
      assetStore: legacyStore,
      s3DownloadMode: 'proxy',
      userExists: async (userId) => [ownerId, otherOwnerId].includes(userId),
    });
    apps.push(app);

    const issued = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: { version: 1 },
    });

    expect(issued.statusCode).toBe(200);
    expect(get).toHaveBeenCalledExactlyOnceWith(asset.id, { ownerId });
    expect(getVersionContent).toHaveBeenCalledExactlyOnceWith(asset.id, 1, { ownerId });
    const { url } = issued.json<{ url: string }>();
    const range = await app.inject({ method: 'GET', url, headers: { range: 'bytes=2-5' } });
    expect(range.statusCode).toBe(206);
    expect(range.body).toBe('urce');
    const head = await app.inject({ method: 'HEAD', url });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe('12');
    expect(head.body).toBe('');
  });

  it.each(['proxy', 'direct'] as const)(
    'issues a fixed-version URL in %s mode without reading source or version bytes',
    async (mode) => {
      const { app, store, asset, ownerHeaders, presign } = await createFixture(mode);
      const get = vi.spyOn(store, 'get');
      const getMetadata = vi.spyOn(store, 'getMetadata');
      const hasContent = vi.spyOn(store, 'hasContent');
      const getVersionContent = vi.spyOn(store, 'getVersionContent');

      const issued = await app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: ownerHeaders,
        payload: { version: 1 },
      });

      expect(issued.statusCode).toBe(200);
      expect(get).not.toHaveBeenCalled();
      expect(getVersionContent).not.toHaveBeenCalled();
      expect(getMetadata).toHaveBeenCalledExactlyOnceWith(asset.id, { ownerId });
      expect(hasContent.mock.calls).toEqual([
        [asset.id, {}, { ownerId }],
        [asset.id, { version: 1 }, { ownerId }],
      ]);
      expect(presign).toHaveBeenCalledTimes(mode === 'direct' ? 1 : 0);
    },
  );

  it.each(['proxy', 'direct'] as const)(
    'keeps a missing fixed version as 404 in %s mode without reading object bytes',
    async (mode) => {
      const { app, store, asset, ownerHeaders, presign } = await createFixture(mode);
      const get = vi.spyOn(store, 'get');
      const getVersionContent = vi.spyOn(store, 'getVersionContent');

      const issued = await app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: ownerHeaders,
        payload: { version: 99 },
      });

      expect(issued.statusCode).toBe(404);
      expect(issued.json()).toEqual({ error: 'asset version not found' });
      expect(get).not.toHaveBeenCalled();
      expect(getVersionContent).not.toHaveBeenCalled();
      expect(presign).not.toHaveBeenCalled();
    },
  );

  it('reads only the requested object once for fixed-version content', async () => {
    const { app, store, asset, ownerHeaders } = await createFixture('proxy');
    const get = vi.spyOn(store, 'get');
    const getMetadata = vi.spyOn(store, 'getMetadata');
    const hasContent = vi.spyOn(store, 'hasContent');
    const getVersionContent = vi.spyOn(store, 'getVersionContent');
    const getVersionContentSource = vi.spyOn(store, 'getVersionContentSource');

    const response = await app.inject({
      method: 'GET',
      url: `/v1/assets/${asset.id}/versions/1/content`,
      headers: ownerHeaders,
    });

    expect(response.statusCode).toBe(200);
    expect(response.rawPayload).toEqual(Buffer.from('source-bytes'));
    expect(get).not.toHaveBeenCalled();
    expect(getMetadata).toHaveBeenCalledExactlyOnceWith(asset.id, { ownerId });
    expect(hasContent).toHaveBeenCalledExactlyOnceWith(asset.id, {}, { ownerId });
    expect(getVersionContent).not.toHaveBeenCalled();
    expect(getVersionContentSource).toHaveBeenCalledExactlyOnceWith(asset.id, 1, { ownerId });
  });

  it.each(resources)(
    'serves $name without Bearer and rejects expired or tampered URLs',
    async ({ body, path, content, mimeType }) => {
      const { app, store, asset, ownerHeaders, presign } = await createFixture('proxy');
      const getAsset = vi.spyOn(store, 'get');
      const getMetadata = vi.spyOn(store, 'getMetadata');
      const unsignedPath = `/v1/assets/${asset.id}${path}`;
      expect((await app.inject({ method: 'GET', url: unsignedPath })).statusCode).toBe(401);

      const issued = await app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: ownerHeaders,
        payload: { ...body, expiresInSeconds: 30 },
      });
      expect(issued.statusCode).toBe(200);
      const access = issued.json<{ url: string; expiresAt: string }>();
      expect(access.url).toMatch(/^\/v1\/assets\//);
      expect(access.url).not.toContain('storage.example');
      const parsed = new URL(access.url, 'http://localhost:8080');
      expect(parsed.pathname).toBe(unsignedPath);
      expect([...parsed.searchParams.keys()]).toEqual(['access_token']);
      expect(presign).not.toHaveBeenCalled();

      const downloaded = await app.inject({ method: 'GET', url: access.url });
      expect(downloaded.statusCode).toBe(200);
      expect(downloaded.headers['content-type']).toContain(mimeType);
      expect(downloaded.rawPayload).toEqual(Buffer.from(content));
      expect(getAsset).not.toHaveBeenCalled();
      expect(getMetadata).toHaveBeenCalledWith(asset.id, { ownerId });

      parsed.searchParams.set('access_token', `${parsed.searchParams.get('access_token')}x`);
      for (const method of ['GET', 'HEAD'] as const) {
        expect(
          (await app.inject({ method, url: `${parsed.pathname}${parsed.search}` })).statusCode,
        ).toBe(401);
      }

      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(access.expiresAt));
      for (const method of ['GET', 'HEAD'] as const) {
        expect((await app.inject({ method, url: access.url })).statusCode).toBe(401);
      }
    },
  );

  it.each(resources)(
    'rejects unauthorized issuance and cross-asset reuse for $name',
    async ({ body, path }) => {
      const { app, asset, otherAsset, ownerHeaders, otherHeaders, presign } =
        await createFixture('proxy');
      const issueRequest = {
        method: 'POST' as const,
        url: `/v1/assets/${asset.id}/access-url`,
        payload: body,
      };
      expect((await app.inject(issueRequest)).statusCode).toBe(401);
      expect((await app.inject({ ...issueRequest, headers: otherHeaders })).statusCode).toBe(404);
      const issued = await app.inject({ ...issueRequest, headers: ownerHeaders });
      expect(issued.statusCode).toBe(200);
      const { url } = issued.json<{ url: string }>();
      const parsed = new URL(url, 'http://localhost:8080');
      const stolen = `/v1/assets/${otherAsset.id}${path}${parsed.search}`;
      expect((await app.inject({ method: 'GET', url: stolen })).statusCode).toBe(401);
      expect(presign).not.toHaveBeenCalled();
    },
  );

  it('rejects reuse of a content token for a derivative or fixed version', async () => {
    const { app, asset, ownerHeaders } = await createFixture('proxy');
    const issued = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: {},
    });
    expect(issued.statusCode).toBe(200);
    const { search } = new URL(issued.json<{ url: string }>().url, 'http://localhost:8080');
    for (const resource of resources.slice(1)) {
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/v1/assets/${asset.id}${resource.path}${search}`,
          })
        ).statusCode,
      ).toBe(401);
    }
  });

  it('rejects invalid injected download modes before building the app', () => {
    expect(() => buildApp({ s3DownloadMode: 'unsupported' as S3DownloadMode })).toThrow(
      'S3_DOWNLOAD_MODE must be "proxy" or "direct"',
    );
  });

  it('keeps signed access tokens and Bearer credentials out of request logs', async () => {
    const messages: string[] = [];
    const { app, asset, ownerHeaders } = await createFixture('proxy', {
      stream: { write: (message) => messages.push(message) },
    });
    const issued = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: {},
    });
    expect(issued.statusCode).toBe(200);
    const { url } = issued.json<{ url: string }>();
    const accessToken = new URL(url, 'http://localhost:8080').searchParams.get('access_token');
    expect(accessToken).toBeTruthy();
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
    expect(messages.length).toBeGreaterThan(0);
    expect(messages.some((message) => message.includes(accessToken!))).toBe(false);
    expect(messages.some((message) => message.includes(ownerHeaders.authorization))).toBe(false);
    expect(messages.some((message) => message.includes('access_token='))).toBe(false);
  });
});

describe('direct asset access URL compatibility', () => {
  it('allows an authorized caller to use proxy URLs in direct mode', async () => {
    const { app, asset, ownerHeaders, otherHeaders, presign } = await createFixture('direct');
    for (const resource of resources) {
      const request = {
        method: 'POST' as const,
        url: `/v1/assets/${asset.id}/access-url`,
        payload: { ...resource.body, mode: 'proxy' },
      };
      expect((await app.inject(request)).statusCode).toBe(401);
      expect((await app.inject({ ...request, headers: otherHeaders })).statusCode).toBe(404);
      const issued = await app.inject({ ...request, headers: ownerHeaders });
      expect(issued.statusCode).toBe(200);
      expect(issued.json().url).toMatch(/^\/v1\/assets\//);
      expect((await app.inject(issued.json().url)).body).toBe(resource.content);
    }
    expect(presign).not.toHaveBeenCalled();
  });

  it('issues same-origin signed attachment URLs with sanitized Content-Disposition headers', async () => {
    const { app, asset, ownerHeaders, presign } = await createFixture('direct');
    const content = resources[1]!.content;
    const issued = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: {
        version: 1,
        disposition: 'attachment',
        filename: '分镜_01.mp4',
        expiresInSeconds: 30,
      },
    });
    expect(issued.statusCode).toBe(200);
    const access = issued.json<{ url: string; expiresAt: string }>();
    expect(access.url).toMatch(
      new RegExp(`^/v1/assets/${asset.id}/versions/1/content\\?access_token=`),
    );
    expect(presign).not.toHaveBeenCalled();

    const expectedHeader = `attachment; filename="___01.mp4"; filename*=UTF-8''${encodeURIComponent('分镜_01.mp4')}`;
    const full = await app.inject({ method: 'GET', url: access.url });
    expect(full.statusCode).toBe(200);
    expect(full.headers['content-disposition']).toBe(expectedHeader);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['content-length']).toBe(String(Buffer.byteLength(content)));
    expect(full.rawPayload).toEqual(Buffer.from(content));

    const head = await app.inject({ method: 'HEAD', url: access.url });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-disposition']).toBe(expectedHeader);
    expect(head.headers['content-length']).toBe(String(Buffer.byteLength(content)));

    const ranged = await app.inject({
      method: 'GET',
      url: access.url,
      headers: { range: 'bytes=0-3' },
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.headers['content-disposition']).toBe(expectedHeader);
    expect(ranged.rawPayload).toEqual(Buffer.from(content).subarray(0, 4));

    const tampered = access.url.replace(/access_token=([^&])/, 'access_token=x$1');
    expect((await app.inject({ method: 'GET', url: tampered })).statusCode).toBe(401);

    const injected = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: { version: 1, disposition: 'attachment', filename: 'evil"\r\nX-Injected: 1' },
    });
    expect(injected.statusCode).toBe(200);
    const injectedResponse = await app.inject({ method: 'GET', url: injected.json().url });
    expect(injectedResponse.statusCode).toBe(200);
    expect(injectedResponse.headers['x-injected']).toBeUndefined();
    expect(injectedResponse.headers['content-disposition']).not.toMatch(/[\r\n]/);

    for (const invalidPayload of [
      { version: 1, filename: 'only-name.mp4' },
      { version: 1, disposition: 'attachment', playback: 'preview' },
      { derivative: 'thumbnail', disposition: 'attachment' },
    ]) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/v1/assets/${asset.id}/access-url`,
            headers: ownerHeaders,
            payload: invalidPayload,
          })
        ).statusCode,
      ).toBe(400);
    }

    const nonAttachment = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: { version: 1, mode: 'proxy' },
    });
    const inlineResp = await app.inject({ method: 'GET', url: nonAttachment.json().url });
    expect(inlineResp.statusCode).toBe(200);
    expect(inlineResp.headers['content-disposition']).toBeUndefined();
  });

  it.each(['direct', 'unsupported'])('rejects unsupported access mode %s', async (mode) => {
    const { app, asset, ownerHeaders, presign } = await createFixture('proxy');
    const response = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: { mode },
    });
    expect(response.statusCode).toBe(400);
    expect(presign).not.toHaveBeenCalled();
  });

  it.each([undefined, 'direct'] as const)('prefers native URLs for mode %s', async (mode) => {
    const { app, asset, ownerHeaders, presign, nativeUrl } = await createFixture(mode);
    for (const resource of resources) {
      presign.mockClear();
      const issued = await app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: ownerHeaders,
        payload: { ...resource.body, expiresInSeconds: 60 },
      });
      expect(issued.statusCode).toBe(200);
      expect(issued.json()).toMatchObject({ url: nativeUrl });
      expect(presign).toHaveBeenCalledExactlyOnceWith(
        asset.id,
        { ...resource.body, expiresIn: 60 },
        { ownerId },
      );
    }
  });

  it('retains API signed fallback when the store has no native URL', async () => {
    const { app, asset, ownerHeaders, presign } = await createFixture();
    presign.mockResolvedValue(undefined);
    const issued = await app.inject({
      method: 'POST',
      url: `/v1/assets/${asset.id}/access-url`,
      headers: ownerHeaders,
      payload: {},
    });
    expect(issued.statusCode).toBe(200);
    const { url } = issued.json<{ url: string }>();
    expect(url).toMatch(/^\/v1\/assets\//);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(200);
    expect(presign).toHaveBeenCalledOnce();
  });
});

describe('香港 OSS 主桶直签', () => {
  it.each(['CN', 'US', undefined])('对 %s 地区按授权固定版本签发预览和原件', async (country) => {
    const oldHongKongSigner = vi.fn();
    const oldChinaSigner = vi.fn();
    const previewSource = vi.fn<NonNullable<AssetStore['getVideoPreviewSource']>>();
    const { app, store, ownerHeaders, otherHeaders, presign } = await createFixture(
      'direct',
      false,
      { primary: true, sign: oldHongKongSigner },
      previewSource,
      { sign: oldChinaSigner, open: vi.fn(), delete: vi.fn() },
    );
    const asset = await store.create({
      name: 'scene.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('synthetic original'),
      ownerId,
      metadata: { generated: true, mediaMirror: 'cn-hangzhou-v1' },
    });
    const original = `https://canvas-fixture.s3.oss-cn-hongkong.aliyuncs.com/assets/video/${asset.id}/v1-fixture`;
    const preview = `${original}.derivatives/preview`;
    const sign = vi.fn().mockResolvedValue(preview);
    previewSource.mockResolvedValue({ sizeBytes: 5, open: vi.fn(), sign });
    presign.mockResolvedValue(original);
    const issue = (payload: Record<string, unknown>, headers = ownerHeaders) =>
      app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: { ...headers, ...(country ? { 'cf-ipcountry': country } : {}) },
        payload,
      });

    expect((await issue({ version: 1 }, otherHeaders)).statusCode).toBe(404);
    expect((await issue({ version: 2 })).statusCode).toBe(404);
    expect(presign).not.toHaveBeenCalled();
    expect((await issue({ version: 1, playback: 'preview' })).json()).toMatchObject({
      playback: 'preview',
      url: preview,
    });
    expect(previewSource).toHaveBeenCalledExactlyOnceWith(asset.id, 1, { ownerId });
    expect(sign).toHaveBeenCalledExactlyOnceWith(300);
    expect((await issue({ version: 1 })).json().url).toBe(original);
    expect(presign).toHaveBeenCalledExactlyOnceWith(
      asset.id,
      { version: 1, expiresIn: 300 },
      { ownerId },
    );
    expect(oldHongKongSigner).not.toHaveBeenCalled();
    expect(oldChinaSigner).not.toHaveBeenCalled();
  });

  it('优先为生成视频固定首版使用上游链接，失效后签发主桶链接', async () => {
    const cache = new ResultMediaCache(tmpdir());
    const mirror = vi.fn();
    const { app, store, ownerHeaders, presign, nativeUrl } = await createFixture(
      'direct',
      false,
      { primary: true, sign: mirror },
      undefined,
      undefined,
      cache,
    );
    const asset = await store.create({
      name: 'scene.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('synthetic original'),
      ownerId,
      metadata: { generated: true },
    });
    const url = 'https://upstream.example/video/fixture.mp4';
    const expiresAt = Date.now() + 60_000;
    const upstream = vi
      .spyOn(cache, 'upstreamVideo')
      .mockImplementationOnce(async (id, readDigest) => {
        expect(id).toBe(asset.id);
        expect(await readDigest()).toBe(asset.sha256);
        return { url, expiresAt };
      });
    const issue = (payload: Record<string, unknown> = {}) =>
      app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: { ...ownerHeaders, 'cf-ipcountry': 'CN' },
        payload: { version: 1, ...payload },
      });

    expect((await issue()).json()).toMatchObject({
      url,
      source: 'upstream',
      expiresAt: new Date(expiresAt).toISOString(),
    });
    expect(presign).not.toHaveBeenCalled();
    expect((await issue({ mode: 'proxy' })).json().url).toMatch(/^\/v1\/assets\//);
    expect(upstream).toHaveBeenCalledOnce();
    upstream.mockRejectedValueOnce(new Error('synthetic upstream ticket unavailable'));
    expect((await issue()).json()).toMatchObject({ url: nativeUrl });
    expect(presign).toHaveBeenCalledOnce();
    expect(mirror).not.toHaveBeenCalled();
  });

  it('签名失败、尚在本地暂存和显式代理时返回可用的同版 API 链接', async () => {
    const mirror = vi.fn();
    const sign = vi.fn().mockRejectedValue(new Error('synthetic signing failure'));
    const previewSource = vi.fn().mockResolvedValue({
      sizeBytes: 5,
      open: async () => Readable.from([Buffer.from('light')]),
      sign,
    });
    const { app, store, ownerHeaders, presign } = await createFixture(
      'direct',
      false,
      { primary: true, sign: mirror },
      previewSource,
    );
    const asset = await store.create({
      name: 'scene.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('synthetic original'),
      ownerId,
      metadata: { generated: true },
    });
    const issue = (payload: Record<string, unknown> = {}) =>
      app.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: { ...ownerHeaders, 'cf-ipcountry': 'CN' },
        payload: { version: 1, ...payload },
      });

    const preview = (await issue({ playback: 'preview' })).json();
    expect(preview.url).toMatch(/^\/v1\/assets\/[^/]+\/versions\/1\/preview\?access_token=/);
    expect(preview.playback).toBe('preview');
    expect((await app.inject(preview.url)).body).toBe('light');
    expect(presign).not.toHaveBeenCalled();

    presign
      .mockRejectedValueOnce(new Error('synthetic signing failure'))
      .mockResolvedValueOnce(undefined);
    for (const payload of [{}, {}, { mode: 'proxy' }]) {
      const { url } = (await issue(payload)).json();
      expect(url).toMatch(/^\/v1\/assets\/[^/]+\/versions\/1\/content\?access_token=/);
      expect((await app.inject({ method: 'GET', url, headers: { range: 'bytes=0-8' } })).body).toBe(
        'synthetic',
      );
    }
    expect(presign).toHaveBeenCalledTimes(2);
    expect(mirror).not.toHaveBeenCalled();
  });
});

describe('杭州生成原件副本', () => {
  it.each(['image', 'video'] as const)(
    '只签发获准且已同步的首版 %s，保留强制代理和失败回退',
    async (type) => {
      const sign = vi.fn().mockResolvedValue('https://mirror.example/asset');
      const mirror = { sign, open: vi.fn(), delete: vi.fn() };
      const { app, store, ownerHeaders, otherHeaders } = await createFixture(
        'proxy',
        false,
        undefined,
        undefined,
        mirror,
      );
      const input = {
        name: 'original',
        mediaType: type,
        mimeType: type === 'image' ? 'image/png' : 'video/mp4',
        content: Buffer.from('original-bytes'),
        ownerId,
      };
      const asset = await store.create({
        ...input,
        metadata: { generated: true, mediaMirror: 'cn-hangzhou-v1' },
      });
      const other = await store.create({
        ...input,
        metadata: { generated: true, videoMirror: 'hk-v1' },
      });
      const issue = (payload: Record<string, unknown>, headers = ownerHeaders, id = asset.id) =>
        app.inject({ method: 'POST', url: `/v1/assets/${id}/access-url`, headers, payload });
      expect((await issue({ version: 1 }, otherHeaders)).statusCode).toBe(404);
      expect((await issue({ version: 2 })).statusCode).toBe(404);
      expect((await issue({ version: 1 }, ownerHeaders, other.id)).json().url).toMatch(/^\/v1\//);
      expect((await issue({ mode: 'proxy' })).json().url).toMatch(/^\/v1\//);
      const foreign = { ...ownerHeaders, 'cf-ipcountry': 'US' };
      expect((await issue({ version: 1 }, foreign)).json().url).toMatch(/^\/v1\//);
      expect(sign).not.toHaveBeenCalled();
      expect((await issue({ version: 1 })).json().url).toBe('https://mirror.example/asset');
      expect(sign).toHaveBeenCalledWith(asset.id, asset.sha256, asset.sizeBytes, 300, type);
      sign.mockRejectedValueOnce(new Error('offline'));
      const china = { ...ownerHeaders, 'cf-ipcountry': 'CN' };
      expect((await issue({ version: 1 }, china)).json().url).toMatch(/^\/v1\//);
      expect(sign).toHaveBeenCalledTimes(2);
    },
  );

  it('浏览器回退只打开已授权的同版流，HEAD 和错误 Range 不读正文，首次读取失败走原存储', async () => {
    const open = vi.fn().mockResolvedValueOnce(Readable.from([Buffer.from('bcd')]));
    const mirror = { sign: vi.fn(), open, delete: vi.fn() };
    const { app, store, ownerHeaders, otherHeaders } = await createFixture(
      'proxy',
      false,
      undefined,
      undefined,
      mirror,
    );
    const asset = await store.create({
      name: 'sample',
      mediaType: 'video',
      mimeType: 'video/mp4',
      ownerId,
      content: Buffer.from('abcdef'),
      metadata: { generated: true, mediaMirror: 'cn-hangzhou-v1' },
    });
    const url = `/v1/assets/${asset.id}/versions/1/content`;
    expect((await app.inject({ method: 'GET', url, headers: otherHeaders })).statusCode).toBe(404);
    expect((await app.inject({ method: 'HEAD', url, headers: ownerHeaders })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url, headers: { ...ownerHeaders, range: 'bytes=7-9' } }))
        .statusCode,
    ).toBe(416);
    expect(open).not.toHaveBeenCalled();
    const response = await app.inject({
      method: 'GET',
      url,
      headers: { ...ownerHeaders, range: 'bytes=1-3' },
    });
    expect(response.statusCode).toBe(206);
    expect(response.body).toBe('bcd');
    expect(open).toHaveBeenCalledWith(
      asset.id,
      asset.sha256,
      6,
      'video',
      { start: 1, end: 3 },
      expect.any(AbortSignal),
    );
    open.mockRejectedValueOnce(new Error('offline'));
    expect((await app.inject({ method: 'GET', url, headers: ownerHeaders })).body).toBe('abcdef');
    expect(open).toHaveBeenCalledTimes(2);
  });
});

describe('香港媒体副本', () => {
  it.each(['image', 'video'] as const)(
    '香港主桶可签发无副本标记的生成 %s 原件',
    async (mediaType) => {
      const sign = vi.fn().mockResolvedValue('https://primary.example/file');
      const { app, store, ownerHeaders, otherHeaders } = await createFixture('proxy', false, {
        primary: true,
        sign,
      });
      const input = {
        name: 'generated',
        mediaType,
        mimeType: mediaType === 'video' ? 'video/mp4' : 'image/png',
        content: Buffer.from('synthetic media'),
        ownerId,
      };
      const asset = await store.create({ ...input, metadata: { generated: true } });
      const upload = await store.create(input);
      const issue = (id: string, country: string, headers = ownerHeaders, proxy = false) =>
        app.inject({
          method: 'POST',
          url: `/v1/assets/${id}/access-url`,
          headers: { ...headers, 'cf-ipcountry': country },
          payload: { version: 1, ...(proxy ? { mode: 'proxy' } : {}) },
        });
      expect((await issue(asset.id, 'CN', otherHeaders)).statusCode).toBe(404);
      expect((await issue(upload.id, 'CN')).json().url).toMatch(/^\/v1\//);
      expect((await issue(asset.id, 'US')).json().url).toMatch(/^\/v1\//);
      expect((await issue(asset.id, 'CN', ownerHeaders, true)).json().url).toMatch(/^\/v1\//);
      expect(sign).not.toHaveBeenCalled();
      expect((await issue(asset.id, 'CN')).json().url).toBe('https://primary.example/file');
      sign.mockRejectedValueOnce(new Error('unavailable'));
      expect((await issue(asset.id, 'CN')).json().url).toMatch(/^\/v1\//);
    },
  );

  it('默认关闭，缺少独立配置时拒绝启用', () => {
    expect(createVideoMirror({})).toBeUndefined();
    expect(() => createVideoMirror({ OSS_VIDEO_ENABLED: 'true' })).toThrow('香港视频副本');
  });
  it('只在有权限的大陆视频命中时签发，强制代理、缺失和故障保持原路径', async () => {
    const sign = vi.fn().mockResolvedValue('https://mirror.example/clip.mp4');
    const { app, store, ownerHeaders, otherHeaders } = await createFixture('proxy', false, {
      sign,
    });
    const input = {
      name: 'video.mp4',
      mediaType: 'video' as const,
      mimeType: 'video/mp4',
      content: Buffer.from('synthetic video'),
      ownerId,
    };
    const video = await store.create({
      ...input,
      metadata: { generated: true, videoMirror: 'hk-v1' },
    });
    const legacy = await store.create(input);
    const issue = (
      country: string,
      headers = ownerHeaders,
      id = video.id,
      payload: Record<string, unknown> = { version: 1 },
    ) =>
      app.inject({
        method: 'POST',
        url: `/v1/assets/${id}/access-url`,
        headers: { ...headers, 'cf-ipcountry': country },
        payload,
      });
    expect((await issue('CN', otherHeaders)).statusCode).toBe(404);
    expect((await issue('CN', ownerHeaders, video.id, { version: 2 })).statusCode).toBe(404);
    expect((await issue('CN', ownerHeaders, legacy.id)).json().url).toMatch(/^\/v1\//);
    expect((await issue('US')).json().url).toMatch(/^\/v1\//);
    expect(
      (await issue('CN', ownerHeaders, video.id, { version: 1, mode: 'proxy' })).json().url,
    ).toMatch(/^\/v1\//);
    expect(sign).not.toHaveBeenCalled();
    expect((await issue('CN')).json().url).toBe('https://mirror.example/clip.mp4');
    expect(sign).toHaveBeenCalledWith(video.id, video.sha256, video.sizeBytes, 300);
    sign.mockRejectedValueOnce(new Error('unavailable'));
    expect((await issue('CN')).json().url).toMatch(/^\/v1\//);
    sign.mockResolvedValueOnce(undefined);
    expect((await issue('CN')).json().url).toMatch(/^\/v1\//);
  });

  it('识别只在已核验首版记录香港标记的旧视频', async () => {
    const sign = vi.fn().mockResolvedValue('https://mirror.example/legacy.mp4');
    const { app, store, ownerHeaders } = await createFixture('proxy', false, { sign });
    const video = await store.create({
      name: 'legacy.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      content: Buffer.from('synthetic legacy video'),
      ownerId,
      metadata: { generated: true, videoMirror: 'hk-v1' },
    });
    const getMetadata = store.getMetadata.bind(store);
    vi.spyOn(store, 'getMetadata').mockImplementation(async (id, scope) => {
      const asset = await getMetadata(id, scope);
      return asset?.id === video.id ? { ...asset, metadata: { generated: true } } : asset;
    });
    const issue = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: `/v1/assets/${video.id}/access-url`,
        headers: { ...ownerHeaders, 'cf-ipcountry': 'CN' },
        payload,
      });
    expect((await issue({ version: 1 })).json().url).toBe('https://mirror.example/legacy.mp4');
    expect((await issue({})).json().url).toBe('https://mirror.example/legacy.mp4');
    expect(sign).toHaveBeenCalledWith(video.id, video.sha256, video.sizeBytes, 300);
    const versions = await store.listVersions(video.id, { ownerId });
    vi.spyOn(store, 'listVersions').mockResolvedValueOnce([
      { ...versions[0]!, sha256: 'a'.repeat(64) },
    ]);
    expect((await issue({})).json().url).toMatch(/^\/v1\//);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it('签发已同步的安全图片首版，并保留原代理和故障回退', async () => {
    const sign = vi.fn().mockResolvedValue('https://mirror.example/asset.png');
    const { app, store, ownerHeaders, otherHeaders } = await createFixture('proxy', false, {
      sign,
    });
    const input = {
      name: 'image.png',
      mediaType: 'image' as const,
      mimeType: 'image/png',
      content: Buffer.from('synthetic image'),
      ownerId,
      derivatives: { thumbnail: { mimeType: 'image/jpeg', content: Buffer.from('thumb') } },
    };
    const hk = { generated: true, imageMirror: 'hk-v1' };
    const image = await store.create({ ...input, metadata: hk });
    const unsafe = await store.create({ ...input, mimeType: 'image/svg+xml', metadata: hk });
    const replaced = await store.create({ ...input, metadata: hk });
    await store.createVersion(replaced.id, { content: Buffer.from('replacement') }, { ownerId });
    const hangzhou = await store.create({
      ...input,
      metadata: { generated: true, mediaMirror: 'cn-hangzhou-v1' },
    });
    const issue = (
      payload: Record<string, unknown>,
      headers: Record<string, string> = ownerHeaders,
      id = image.id,
    ) => app.inject({ method: 'POST', url: `/v1/assets/${id}/access-url`, headers, payload });

    expect((await issue({ version: 1 }, {})).statusCode).toBe(401);
    expect((await issue({ version: 1 }, otherHeaders)).statusCode).toBe(404);
    expect((await issue({ version: 2 })).statusCode).toBe(404);
    expect((await issue({ version: 1 }, ownerHeaders, unsafe.id)).json().url).toMatch(/^\/v1\//);
    expect((await issue({ version: 1 }, ownerHeaders, replaced.id)).json().url).toMatch(/^\/v1\//);
    expect((await issue({ version: 1 }, ownerHeaders, hangzhou.id)).json().url).toMatch(/^\/v1\//);
    const foreign = { ...ownerHeaders, 'cf-ipcountry': 'US' };
    expect((await issue({ version: 1 }, foreign)).json().url).toMatch(/^\/v1\//);
    expect((await issue({ version: 1, mode: 'proxy' })).json().url).toMatch(/^\/v1\//);
    expect((await issue({ derivative: 'thumbnail' })).json().url).toMatch(/^\/v1\//);
    const hasContent = vi.spyOn(store, 'hasContent').mockResolvedValueOnce(false);
    expect((await issue({ version: 1 })).statusCode).toBe(404);
    hasContent.mockRestore();
    expect(sign).not.toHaveBeenCalled();

    expect((await issue({ version: 1 })).json().url).toBe('https://mirror.example/asset.png');
    expect(sign).toHaveBeenCalledWith(image.id, image.sha256, image.sizeBytes, 300, 'image/png');
    const china = { ...ownerHeaders, 'cf-ipcountry': 'CN' };
    expect((await issue({}, china)).json().url).toBe('https://mirror.example/asset.png');
    sign.mockRejectedValueOnce(new Error('offline'));
    const url = (await issue({ version: 1 }, china)).json().url;
    expect(url).toMatch(/^\/v1\/assets\/[^/]+\/versions\/1\/content\?access_token=/);
    expect((await app.inject({ method: 'GET', url })).body).toBe('synthetic image');
  });
});
