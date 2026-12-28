import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@multimodal-canvas/domain';
import * as auth from '../auth-client';
import * as uploadPreview from './upload-image-preview';
import {
  acquireImageThumbnail,
  clearImageThumbnailCache,
  evictImageThumbnailAsset,
  getImageThumbnailSource,
  primeUploadedImageThumbnail,
  resolveOriginalImageAsset,
} from './image-thumbnail-cache';

/** 合成版本资源；不访问真实用户文件或供应商。 */
const asset: Asset = {
  id: 'thumbnail-test',
  name: '原图.png',
  mediaType: 'image',
  mimeType: 'image/png',
  sizeBytes: 30,
  status: 'ready',
  contentUrl: '/v1/assets/thumbnail-test/content',
  latestVersion: 2,
  tags: [],
};
const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
let serial = 0;
/** 返回最小图片响应，原图尺寸只从专用响应头取得。 */
function thumbnailResponse() {
  return new Response('thumbnail', {
    headers: {
      'content-type': 'image/jpeg',
      'x-original-width': '3840',
      'x-original-height': '2160',
    },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => `blob:thumbnail-${++serial}`),
  });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  vi.spyOn(auth, 'apiFetch').mockImplementation(async () => thumbnailResponse());
});
afterEach(() => {
  clearImageThumbnailCache();
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate);
  else Reflect.deleteProperty(URL, 'createObjectURL');
  if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke);
  else Reflect.deleteProperty(URL, 'revokeObjectURL');
});

describe('已确认上传图片的本地预览', () => {
  const file = new File(['synthetic image'], '本地.png', { type: 'image/png' });
  const uploaded = { ...asset, sizeBytes: file.size, metadata: { width: 1920, height: 1080 } };
  const fixed = { ...uploaded, contentUrl: '/v1/assets/thumbnail-test/versions/2/content' };

  it('固定版本和资源栏共用本地 Blob 与真实尺寸，首次挂载无需请求', async () => {
    primeUploadedImageThumbnail(uploaded, file, auth.getAuthSessionGeneration());
    primeUploadedImageThumbnail(fixed, file, auth.getAuthSessionGeneration());
    const node = acquireImageThumbnail(getImageThumbnailSource(fixed)!);
    const resource = acquireImageThumbnail(getImageThumbnailSource(uploaded)!);
    expect(node.promise).toBe(resource.promise);
    expect(await node.promise).toMatchObject({ originalWidth: 1920, originalHeight: 1080 });
    expect(URL.createObjectURL).toHaveBeenCalledExactlyOnceWith(file);
    expect(auth.apiFetch).not.toHaveBeenCalled();
    node.release();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    resource.release();
  });

  it('大图确认后复用有界本机缩图，不将缩图尺寸当作原图尺寸', async () => {
    const large = new File([new Uint8Array(8 * 1024 * 1024 + 1)], '大图.png', { type: file.type });
    const reduced = new Blob(['synthetic preview'], { type: 'image/webp' });
    const confirmed = { ...fixed, sizeBytes: large.size, metadata: undefined };
    const generation = auth.getAuthSessionGeneration();
    vi.spyOn(uploadPreview, 'getPreparedUploadImage').mockReturnValue({
      blob: reduced,
      originalWidth: 4000,
      originalHeight: 3000,
    });

    primeUploadedImageThumbnail(confirmed, large, generation);
    const lease = acquireImageThumbnail(getImageThumbnailSource(confirmed)!);
    expect(await lease.promise).toMatchObject({ originalWidth: 4000, originalHeight: 3000 });
    expect(uploadPreview.getPreparedUploadImage).toHaveBeenCalledExactlyOnceWith(large, generation);
    expect(URL.createObjectURL).toHaveBeenCalledExactlyOnceWith(reduced);
    expect(auth.apiFetch).not.toHaveBeenCalled();
    lease.release();
  });

  it('未就绪的大像素原图使用服务端缩图', async () => {
    const large = { ...fixed, metadata: { width: 4000, height: 3000 } };
    primeUploadedImageThumbnail(large, file, auth.getAuthSessionGeneration());
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    const source = getImageThumbnailSource(large)!;
    const lease = acquireImageThumbnail(source);
    await expect(lease.promise).resolves.toMatchObject({ originalWidth: 3840 });
    expect(auth.apiFetch).toHaveBeenCalledExactlyOnceWith(source.url, expect.any(Object));
    lease.release();
  });

  it('相邻版本和显式重试仍从服务端请求，缺失或无效的本地尺寸保持未知', async () => {
    primeUploadedImageThumbnail(
      { ...uploaded, metadata: { height: -1 } },
      file,
      auth.getAuthSessionGeneration(),
    );
    const source = getImageThumbnailSource(fixed)!;
    const local = acquireImageThumbnail(source);
    expect(await local.promise).toMatchObject({
      originalWidth: undefined,
      originalHeight: undefined,
    });
    expect(auth.apiFetch).not.toHaveBeenCalled();
    const anotherVersion = getImageThumbnailSource({ ...uploaded, latestVersion: 3 })!;
    const next = acquireImageThumbnail(anotherVersion);
    const retry = acquireImageThumbnail(source, 1);
    await Promise.all([next.promise, retry.promise]);
    expect(auth.apiFetch).toHaveBeenCalledTimes(2);
    expect(auth.apiFetch).toHaveBeenCalledWith(anotherVersion.url, expect.any(Object));
    expect(auth.apiFetch).toHaveBeenCalledWith(
      source.url,
      expect.objectContaining({ cache: 'reload' }),
    );
    [local, next, retry].forEach((lease) => lease.release());
  });

  it('删除清除仍在显示的过期本地 URL 和同版本替换条目', async () => {
    vi.useFakeTimers();
    primeUploadedImageThumbnail(fixed, file, auth.getAuthSessionGeneration());
    const source = getImageThumbnailSource(fixed)!;
    const local = acquireImageThumbnail(source);
    const localUrl = (await local.promise).url;
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    const next = acquireImageThumbnail(source);
    const nextUrl = (await next.promise).url;
    expect(nextUrl).not.toBe(localUrl);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    evictImageThumbnailAsset(fixed.id);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(localUrl);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(nextUrl);
    local.release();
    next.release();
  });

  it('切换账号立即撤销本地 URL，并丢弃旧账号确认的预热', async () => {
    const oldGeneration = auth.getAuthSessionGeneration();
    primeUploadedImageThumbnail(fixed, file, oldGeneration);
    const source = getImageThumbnailSource(fixed)!;
    const local = acquireImageThumbnail(source);
    const localUrl = (await local.promise).url;
    auth.clearAuthSession();
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith(localUrl);

    primeUploadedImageThumbnail(fixed, file, oldGeneration);
    const fresh = acquireImageThumbnail(source);
    expect((await fresh.promise).url).not.toBe(localUrl);
    expect(auth.apiFetch).toHaveBeenCalledExactlyOnceWith(source.url, expect.any(Object));
    local.release();
    fresh.release();
  });

  it('非同源、无版本、版本冲突、大小或类型不符时跳过预热', async () => {
    const svg = new File(['<svg/>'], '图片.svg', { type: 'image/svg+xml' });
    const tooLarge = new File([new Uint8Array(8 * 1024 * 1024 + 1)], '大图.png', {
      type: 'image/png',
    });
    const invalid: [Asset, File][] = [
      [{ ...fixed, contentUrl: `https://example.test${fixed.contentUrl}` }, file],
      [{ ...uploaded, latestVersion: undefined }, file],
      [{ ...fixed, latestVersion: 3 }, file],
      [{ ...fixed, sizeBytes: file.size + 1 }, file],
      [{ ...fixed, mimeType: 'image/jpeg' }, file],
      [{ ...fixed, mimeType: svg.type, sizeBytes: svg.size }, svg],
      [{ ...fixed, sizeBytes: tooLarge.size }, tooLarge],
    ];
    for (const [completed, local] of invalid)
      primeUploadedImageThumbnail(completed, local, auth.getAuthSessionGeneration());
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(auth.apiFetch).not.toHaveBeenCalled();
    const fallback = acquireImageThumbnail(getImageThumbnailSource(fixed)!);
    await expect(fallback.promise).resolves.toMatchObject({ originalWidth: 3840 });
    expect(auth.apiFetch).toHaveBeenCalledOnce();
    fallback.release();
  });

  it('创建本地 URL 失败后仍能读取服务端缩略图', async () => {
    vi.mocked(URL.createObjectURL).mockImplementationOnce(() => {
      throw new Error('对象 URL 不可用');
    });
    expect(() =>
      primeUploadedImageThumbnail(fixed, file, auth.getAuthSessionGeneration()),
    ).not.toThrow();
    const fallback = acquireImageThumbnail(getImageThumbnailSource(fixed)!);
    await expect(fallback.promise).resolves.toMatchObject({ originalWidth: 3840 });
    expect(auth.apiFetch).toHaveBeenCalledOnce();
    fallback.release();
  });

  it('预热计入内存预算，按使用顺序回收闲置对象 URL', async () => {
    const image = new File([new Uint8Array(8 * 1024 * 1024)], '足额.png', { type: 'image/png' });
    const uploads = Array.from({ length: 5 }, (_, index) => ({
      ...uploaded,
      id: `upload-${index}`,
      contentUrl: `/v1/assets/upload-${index}/versions/2/content`,
      sizeBytes: image.size,
    }));
    const generation = auth.getAuthSessionGeneration();
    primeUploadedImageThumbnail(uploads[0], image, generation);
    const firstSource = getImageThumbnailSource(uploads[0])!;
    const first = acquireImageThumbnail(firstSource);
    const firstUrl = (await first.promise).url;
    first.release();
    for (const entry of uploads.slice(1)) primeUploadedImageThumbnail(entry, image, generation);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith(firstUrl);
    const latest = acquireImageThumbnail(getImageThumbnailSource(uploads[4])!);
    await latest.promise;
    expect(auth.apiFetch).not.toHaveBeenCalled();
    latest.release();
    const reloaded = acquireImageThumbnail(firstSource);
    await reloaded.promise;
    expect(auth.apiFetch).toHaveBeenCalledOnce();
    reloaded.release();
  });
});

describe('image thumbnail cache', () => {
  it('仅从同一素材版本补全图片 MIME，保留历史地址和输入对象', () => {
    const source = {
      ...asset,
      mimeType: 'application/octet-stream',
      latestVersion: undefined,
      contentUrl: '/v1/assets/thumbnail-test/versions/2/content',
    };
    expect(resolveOriginalImageAsset(source, asset)).toMatchObject({
      mimeType: 'image/png',
      contentUrl: source.contentUrl,
    });
    expect(source.mimeType).toBe('application/octet-stream');
    expect(resolveOriginalImageAsset(source, { ...asset, latestVersion: 3 })).toBe(source);
    expect(resolveOriginalImageAsset(source, { ...asset, id: 'another-asset' })).toBe(source);
    expect(
      resolveOriginalImageAsset(source, {
        ...asset,
        latestVersion: 3,
        contentUrl: source.contentUrl,
      }).mimeType,
    ).toBe('image/png');
  });
  it('资源栏最新版与节点冻结版本归一到同一个缩略图源', () => {
    const latest = getImageThumbnailSource(asset);
    expect(latest).toEqual({
      url: 'http://localhost:3000/v1/assets/thumbnail-test/versions/2/derivatives/thumbnail',
      immutable: true,
    });
    expect(
      getImageThumbnailSource({
        ...asset,
        latestVersion: 9,
        contentUrl: '/v1/assets/thumbnail-test/versions/2/content',
      }),
    ).toEqual(latest);
  });
  it('外部图片、非图片、衍生图和不匹配的资源ID不转换', () => {
    for (const contentUrl of [
      'https://example.test/image.png',
      'data:image/png;base64,a',
      '/v1/assets/another/content',
      '/v1/assets/thumbnail-test/derivatives/thumbnail',
    ])
      expect(getImageThumbnailSource({ ...asset, contentUrl })).toBeNull();
    expect(getImageThumbnailSource({ ...asset, mediaType: 'video' })).toBeNull();
    expect(getImageThumbnailSource({ ...asset, latestVersion: undefined })?.immutable).toBe(false);
  });
  it('并发消费者只请求一次，卸载一个不撤销其他节点在用的URL', async () => {
    const source = getImageThumbnailSource(asset)!;
    const a = acquireImageThumbnail(source);
    const b = acquireImageThumbnail(source);
    expect(a.promise).toBe(b.promise);
    const result = await a.promise;
    expect(result).toMatchObject({ originalWidth: 3840, originalHeight: 2160 });
    a.release();
    a.release();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    b.release();
    const c = acquireImageThumbnail(source);
    expect(await c.promise).toEqual(result);
    expect(auth.apiFetch).toHaveBeenCalledTimes(1);
    c.release();
  });
  it('新版本与用户重试使用独立请求，不命中旧图', async () => {
    const source = getImageThumbnailSource(asset)!;
    const a = acquireImageThumbnail(source);
    await a.promise;
    a.release();
    const b = acquireImageThumbnail(getImageThumbnailSource({ ...asset, latestVersion: 3 })!);
    await b.promise;
    b.release();
    const c = acquireImageThumbnail(source, 1);
    await c.promise;
    c.release();
    expect(auth.apiFetch).toHaveBeenCalledTimes(3);
    expect(auth.apiFetch).toHaveBeenLastCalledWith(
      source.url,
      expect.objectContaining({ cache: 'reload' }),
    );
  });
  it('错误不缓存且不请求原文件；下一次能恢复', async () => {
    vi.mocked(auth.apiFetch).mockResolvedValueOnce(new Response('{}', { status: 503 }));
    const source = getImageThumbnailSource(asset)!;
    const a = acquireImageThumbnail(source);
    await expect(a.promise).rejects.toThrow('503');
    a.release();
    const b = acquireImageThumbnail(source);
    await expect(b.promise).resolves.toMatchObject({ originalWidth: 3840 });
    b.release();
    expect(auth.apiFetch).toHaveBeenCalledTimes(2);
    expect(
      vi
        .mocked(auth.apiFetch)
        .mock.calls.every(([url]) => String(url).includes('/derivatives/thumbnail')),
    ).toBe(true);
  });
  it('账户切换撤销缓存并拒绝旧请求迟到的内容', async () => {
    const source = getImageThumbnailSource(asset)!;
    const first = acquireImageThumbnail(source);
    const original = await first.promise;
    clearImageThumbnailCache();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(original.url);
    let resolve!: (response: Response) => void;
    vi.mocked(auth.apiFetch).mockImplementationOnce(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    const pending = acquireImageThumbnail(source);
    const rejected = expect(pending.promise).rejects.toThrow();
    await Promise.resolve();
    auth.clearAuthSession();
    resolve(thumbnailResponse());
    await rejected;
    first.release();
    pending.release();
    const next = acquireImageThumbnail(source);
    await next.promise;
    next.release();
    expect(auth.apiFetch).toHaveBeenCalledTimes(3);
  });
  it('最后一个消费者离开后取消未完成请求', async () => {
    let signal: AbortSignal | null | undefined;
    vi.mocked(auth.apiFetch).mockImplementationOnce((_url, options) => {
      signal = options?.signal;
      return new Promise((_resolve, reject) =>
        signal?.addEventListener('abort', () => reject(new DOMException('取消', 'AbortError'))),
      );
    });
    const lease = acquireImageThumbnail(getImageThumbnailSource(asset)!);
    const rejected = expect(lease.promise).rejects.toThrow('取消');
    lease.release();
    await rejected;
    expect(signal?.aborted).toBe(true);
  });
  it('超过128个闲置条目按最近使用顺序回收，已释放对象URL可重新请求', async () => {
    for (let index = 0; index < 130; index++) {
      const lease = acquireImageThumbnail({ url: `/thumb/${index}`, immutable: true });
      await lease.promise;
      lease.release();
    }
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    const lease = acquireImageThumbnail({ url: '/thumb/0', immutable: true });
    await lease.promise;
    lease.release();
    expect(auth.apiFetch).toHaveBeenCalledTimes(131);
  });
  it('无版本地址只缓存30秒，后续挂载会重新验证', async () => {
    vi.useFakeTimers();
    const source = getImageThumbnailSource({ ...asset, latestVersion: undefined })!;
    const a = acquireImageThumbnail(source);
    await a.promise;
    a.release();
    vi.setSystemTime(Date.now() + 31_000);
    const b = acquireImageThumbnail(source);
    await b.promise;
    b.release();
    expect(auth.apiFetch).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });
  it('请求最多八路并发，排队任务取消不占用网络请求', async () => {
    const resolvers: Array<(response: Response) => void> = [];
    vi.mocked(auth.apiFetch).mockImplementation(
      () => new Promise<Response>((resolve) => resolvers.push(resolve)),
    );
    const leases = Array.from({ length: 10 }, (_, index) =>
      acquireImageThumbnail({ url: '/queued/' + index, immutable: true }),
    );
    await Promise.resolve();
    expect(auth.apiFetch).toHaveBeenCalledTimes(8);
    const cancelled = expect(leases[9].promise).rejects.toThrow();
    leases[9].release();
    await cancelled;
    resolvers[0](thumbnailResponse());
    await leases[0].promise;
    await Promise.resolve();
    expect(auth.apiFetch).toHaveBeenCalledTimes(9);
    resolvers.slice(1).forEach((resolve) => resolve(thumbnailResponse()));
    await Promise.all(leases.slice(0, 9).map((lease) => lease.promise));
    leases.forEach((lease) => lease.release());
  });

  it('繁忙转码按 Retry-After 退避，不立刻冲刷队列且不重试其他503', async () => {
    vi.useFakeTimers();
    vi.mocked(auth.apiFetch).mockResolvedValueOnce(
      Response.json({ code: 'thumbnail_busy' }, { status: 503, headers: { 'retry-after': '1' } }),
    );
    const lease = acquireImageThumbnail(getImageThumbnailSource(asset)!);
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2));
    expect(auth.apiFetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(lease.promise).resolves.toMatchObject({ originalWidth: 3840 });
    lease.release();
    expect(auth.apiFetch).toHaveBeenCalledTimes(2);
  });

  it.each(['请求', '响应体'] as const)(
    '%s超时后腾出并发槽，允许重新加载且丢弃迟到内容',
    async (phase) => {
      vi.useFakeTimers();
      const lateResponse = deferred<Response>();
      const lateBody = deferred<Blob>();
      const blocked = thumbnailResponse();
      const readBody = vi.spyOn(blocked, 'blob').mockReturnValue(lateBody.promise);
      const activeFetch = deferred<void>();
      const source = { url: '/stalled', immutable: true };
      let signal: AbortSignal | null | undefined;
      const fetch = vi.mocked(auth.apiFetch).mockImplementation(async (url, options) => {
        if (url === source.url && options?.cache !== 'reload') {
          signal = options?.signal;
          return phase === '请求' ? lateResponse.promise : blocked;
        }
        if (String(url).startsWith('/active/')) await activeFetch.promise;
        return thumbnailResponse();
      });
      const stalled = acquireImageThumbnail(source);
      const timeout = expect(stalled.promise).rejects.toThrow('缩略图读取超时，请重新加载');
      await vi.advanceTimersByTimeAsync(1000);
      const active = Array.from({ length: 7 }, (_, index) =>
        acquireImageThumbnail({ url: `/active/${index}`, immutable: true }),
      );
      const queuedSource = { url: '/queued-after-stall', immutable: true };
      const queued = acquireImageThumbnail(queuedSource);
      await vi.advanceTimersByTimeAsync(43_999);
      expect(fetch).toHaveBeenCalledTimes(8);
      if (phase === '响应体') expect(readBody).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1);
      await timeout;
      expect(signal?.aborted).toBe(true);
      await expect(queued.promise).resolves.toMatchObject({ originalWidth: 3840 });
      expect(fetch).toHaveBeenLastCalledWith(queuedSource.url, expect.any(Object));

      const retry = acquireImageThumbnail(source, 1);
      await expect(retry.promise).resolves.toMatchObject({ originalWidth: 3840 });
      expect(fetch).toHaveBeenLastCalledWith(
        source.url,
        expect.objectContaining({ cache: 'reload' }),
      );
      lateResponse.resolve(blocked);
      lateBody.resolve(new Blob(['late'], { type: 'image/jpeg' }));
      await vi.advanceTimersByTimeAsync(0);
      if (phase === '请求') expect(readBody).not.toHaveBeenCalled();
      expect(URL.createObjectURL).toHaveBeenCalledTimes(2);

      activeFetch.resolve();
      await Promise.all(active.map((lease) => lease.promise));
      [stalled, ...active, queued, retry].forEach((lease) => lease.release());
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('TTL替换后仍显示的旧URL也会在账户切换时撤销', async () => {
    vi.useFakeTimers();
    const source = getImageThumbnailSource(asset)!;
    const first = acquireImageThumbnail(source);
    const before = await first.promise;
    vi.setSystemTime(Date.now() + 11 * 60_000);
    const second = acquireImageThumbnail(source);
    const after = await second.promise;
    expect(after.url).not.toBe(before.url);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    clearImageThumbnailCache();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(before.url);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(after.url);
    first.release();
    second.release();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it('无效或空的图片响应不会创建Blob URL', async () => {
    for (const response of [
      new Response('not-image'),
      new Response('', { headers: { 'content-type': 'image/jpeg' } }),
    ]) {
      vi.mocked(auth.apiFetch).mockResolvedValueOnce(response);
      const lease = acquireImageThumbnail(getImageThumbnailSource(asset)!);
      await expect(lease.promise).rejects.toThrow('内容无效');
      lease.release();
    }
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});
