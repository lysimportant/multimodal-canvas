import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryAssetStore } from './assets';
import { signHs256Jwt } from './auth';
import { buildApp } from './fixtures/test-app';
import { VideoDownloadLimiter } from './video-download-limiter';

const secret = 'synthetic-download-test';
const bytes = Buffer.alloc(128 * 1024, 42);
const download = { 'x-canvas-download': '1' };

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('API_AUTH_TOKEN', '');
  vi.stubEnv('API_JWT_SECRET', secret);
  vi.stubEnv('CORS_ORIGIN', 'https://canvas.example.com');
  vi.stubEnv('VIDEO_DOWNLOAD_LIMIT_ENABLED', 'true');
  vi.stubEnv('VIDEO_DOWNLOAD_SLOW_BPS', '4096');
  vi.stubEnv('VIDEO_DOWNLOAD_POOL_BPS', '8192');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture() {
  const store = new MemoryAssetStore();
  const owners = [randomUUID(), randomUUID(), randomUUID()];
  const app = buildApp({
    logger: false,
    assetStore: store,
    userExists: async (id) => owners.some((owner) => owner === id),
  });
  const videos = await Promise.all(
    owners.map(async (ownerId) => {
      const { id, contentUrl } = await store.create({
        ownerId,
        name: 'movie.mp4',
        mediaType: 'video',
        mimeType: 'video/mp4',
        content: bytes,
      });
      const token = signHs256Jwt(
        { sub: ownerId, exp: Math.floor(Date.now() / 1000) + 3600 },
        secret,
      );
      return {
        id,
        ownerId,
        contentUrl,
        path: '/v1/assets/' + id + '/versions/1/content',
        auth: { authorization: 'Bearer ' + token },
      };
    }),
  );
  return { store, app, videos };
}

it('schedules only authorized video downloads and keeps range semantics', async () => {
  const {
    store,
    app,
    videos: [a, b],
  } = await fixture();
  const wrap = vi.spyOn(VideoDownloadLimiter.prototype, 'wrap');
  const headers = { ...a.auth, ...download };
  try {
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: a.path,
      headers: {
        origin: 'https://canvas.example.com',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'x-canvas-download',
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-headers']).toContain('x-canvas-download');
    expect(preflight.headers['access-control-allow-origin']).toBe('https://canvas.example.com');
    const picture = await store.create({
      ownerId: a.ownerId,
      name: 'picture.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: bytes,
    });
    expect((await app.inject({ url: a.path, headers: download })).statusCode).toBe(401);
    expect(
      (await app.inject({ url: a.path, headers: { ...b.auth, ...download } })).statusCode,
    ).toBe(404);
    expect((await app.inject({ url: a.path, method: 'HEAD', headers })).statusCode).toBe(200);
    expect(
      (await app.inject({ url: a.path, headers: { ...headers, range: 'bytes=999999-' } }))
        .statusCode,
    ).toBe(416);
    expect((await app.inject({ url: a.path, headers: a.auth })).statusCode).toBe(200);
    expect((await app.inject({ url: picture.contentUrl, headers })).statusCode).toBe(200);
    const grant = await app.inject({
      method: 'POST',
      url: '/v1/assets/' + a.id + '/access-url',
      headers: a.auth,
      payload: { mode: 'proxy', version: 1 },
    });
    expect(grant.statusCode).toBe(200);
    expect((await app.inject({ url: grant.json().url, headers: download })).statusCode).toBe(200);
    expect(wrap).not.toHaveBeenCalled();
    for (const url of [a.path, a.contentUrl]) {
      const range = await app.inject({ url, headers: { ...headers, range: 'bytes=11-29' } });
      expect(range.statusCode).toBe(206);
      expect(range.headers['content-range']).toBe('bytes 11-29/' + bytes.length);
      expect(range.headers['content-length']).toBe('19');
      expect(range.rawPayload).toEqual(bytes.subarray(11, 30));
    }
    expect(wrap).toHaveBeenCalledTimes(2);
    expect(wrap.mock.calls.map(([owner]) => owner)).toEqual([a.ownerId, a.ownerId]);
  } finally {
    await app.close();
  }
});

it('starts the third HTTP download immediately and promotes it when the first disconnects', async () => {
  const {
    store,
    app,
    videos: [a, b, c],
  } = await fixture();
  const held = new Map([
    [a.id, new PassThrough()],
    [b.id, new PassThrough()],
  ]);
  const realSource = store.getVersionContentSource.bind(store);
  vi.spyOn(store, 'getVersionContentSource').mockImplementation(async (id, version, scope) => {
    const original = await realSource(id, version, scope);
    const stream = held.get(id);
    if (!original || !stream) return original;
    stream.write(bytes.subarray(0, 8192));
    return { sizeBytes: bytes.length, open: async () => stream };
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const stop = new AbortController();
  const start = (video: typeof a) =>
    fetch(origin + video.path, {
      headers: { ...video.auth, ...download },
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
    });
  try {
    const first = await start(a);
    const second = await start(b);
    expect([first.status, second.status]).toEqual([200, 200]);
    const third = await start(c);
    expect(third.status).toBe(200);
    expect(third.headers.get('content-length')).toBe(String(bytes.length));
    const reader = third.body!.getReader();
    const firstPart = await reader.read();
    expect(firstPart.value?.byteLength).toBeGreaterThan(0);
    expect(firstPart.value!.byteLength).toBeLessThan(bytes.length);
    const secondPart = await reader.read();
    expect(secondPart.value?.byteLength).toBeGreaterThan(0);
    // 低速传输已推进且未提前用完下载，前两位仍保持连接。
    expect(firstPart.value!.length + secondPart.value!.length).toBeLessThan(16 * 1024);
    const chunks = [firstPart.value!, secondPart.value!];
    await first.body!.cancel();
    // With the 4 KiB/s test limit this would take 32 s without promotion.
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      chunks.push(part.value);
    }
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    expect(held.get(a.id)?.destroyed).toBe(true);
    await second.body!.cancel();
  } finally {
    stop.abort();
    for (const stream of held.values()) stream.destroy();
    await app.close();
  }
});

it('can disable scheduling without changing video contents', async () => {
  vi.stubEnv('VIDEO_DOWNLOAD_LIMIT_ENABLED', 'false');
  const {
    app,
    videos: [a],
  } = await fixture();
  const wrap = vi.spyOn(VideoDownloadLimiter.prototype, 'wrap');
  try {
    const result = await app.inject({ url: a.path, headers: { ...a.auth, ...download } });
    expect(result.statusCode).toBe(200);
    expect(result.rawPayload.equals(bytes)).toBe(true);
    expect(wrap).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
