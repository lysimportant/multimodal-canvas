import { expect, test } from '@playwright/test';

test('跨多次 2 MiB 分块保存时保留原始字节、尾段和类型', async ({ page }) => {
  await page.route('**/blob-fixture', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  await page.goto('/blob-fixture');
  const ok = await page.evaluate(async () => {
    const { MediaBlob } = await import('/src/workspace/media-blob.ts');
    const builder = new MediaBlob();
    const size = 5 * 1024 * 1024 + 17;
    const chunk = new Uint8Array(63 * 1024);
    for (let offset = 0; offset < size; offset += chunk.length) {
      const view = chunk.subarray(0, size - offset);
      for (let i = 0; i < view.length; i++) view[i] = (offset + i) % 251;
      builder.append(view);
      chunk.fill(0);
    }
    const blob = builder.finish('video/mp4');
    const data = new Uint8Array(await blob.arrayBuffer());
    return (
      blob.type === 'video/mp4' &&
      data.length === size &&
      data.every((byte, index) => byte === index % 251)
    );
  });
  expect(ok).toBe(true);
});

// 用浏览器生成无声的颜色帧，只有本地内存响应，不访问真实账号、存储或模型。
test('重播和原画下载复用已授权的完整视频，换号和换画质不复用', async ({ page }) => {
  const requests: string[] = [];
  await page.route('**/replay-fixture', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><body></body>',
    }),
  );
  await page.goto('/replay-fixture');
  const bytes = Buffer.from(
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 96;
      canvas.height = 64;
      const ctx = canvas.getContext('2d')!;
      const stream = canvas.captureStream(20);
      const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => chunks.push(e.data);
      const stopped = new Promise<void>((done) => {
        recorder.onstop = () => done();
      });
      recorder.start();
      for (let i = 0; i < 12; i++) {
        ctx.fillStyle = i % 2 ? 'green' : 'blue';
        ctx.fillRect(0, 0, 96, 64);
        await new Promise((done) => setTimeout(done, 50));
      }
      recorder.stop();
      await stopped;
      stream.getTracks().forEach((track) => track.stop());
      return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
    }),
  );
  expect(bytes.length).toBeGreaterThan(100);
  let cdnReads = 0;
  let storageReads = 0;
  let grants = 0;
  let denied = false;
  await page.route('**/v1/assets/replay/access-url', async (route) => {
    const request = route.request();
    const headers = {
      'access-control-allow-origin': new URL(page.url()).origin,
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (denied) return route.fulfill({ status: 403, headers, json: { error: 'denied' } });
    grants++;
    expect(request.postDataJSON()).toEqual({ version: 1 });
    return route.fulfill({
      headers,
      json: {
        url: '/v1/assets/replay/versions/1/content?access_token=synthetic',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      },
    });
  });
  // 临时预览由 Service Worker 取视频，正式原画由页面读取。两者都使用同一个测试响应。
  await page.context().route('https://media.example.com/fixture.webm', async (route) => {
    const request = route.request();
    for (const header of ['cookie', 'authorization', 'referer'])
      expect(await request.headerValue(header)).toBeNull();
    cdnReads++;
    return route.fulfill({
      headers: {
        'access-control-allow-origin': '*',
        'content-type': 'video/webm',
        'cache-control': 'no-store',
      },
      body: bytes,
    });
  });
  await page.route('https://fixture-bucket.s3.oss-cn-hongkong.aliyuncs.com/**', async (route) => {
    const request = route.request();
    for (const header of ['cookie', 'authorization', 'referer'])
      expect(await request.headerValue(header)).toBeNull();
    storageReads++;
    return route.fulfill({
      status: 206,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'Content-Range',
        'content-range': 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length,
        'content-type': 'video/webm',
        'cache-control': 'no-store',
      },
      body: bytes,
    });
  });
  await page.route('**/v1/assets/replay/versions/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    requests.push(path);
    const range = request.headers().range;
    const start = Number(range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
    const end = Math.min(
      Number(range?.match(/-(\d+)$/)?.[1] ?? bytes.length - 1),
      bytes.length - 1,
    );
    await route.fulfill({
      status: range ? 206 : 200,
      headers: {
        'cache-control': 'private, no-store',
        'content-type': 'video/webm',
        'accept-ranges': 'bytes',
        ...(range ? { 'content-range': 'bytes ' + start + '-' + end + '/' + bytes.length } : {}),
      },
      body: bytes.subarray(start, end + 1),
    });
  });
  const load = async (
    quality: 'original' | 'preview',
    version: number,
    account?: string,
    source: 'upstream' | 'storage' | 'proxy' = 'proxy',
  ) =>
    page.evaluate(
      async ({ quality, version, account, size, source }) => {
        const auth = await import('/src/auth-client.ts');
        if (account)
          auth.persistAuthSession({ user: { id: account, role: 'user', createdAt: '2026-01-01' } });
        const replay = await import('/src/workspace/video-replay.ts');
        if (!(await replay.prepareVideoReplay())) {
          await navigator.serviceWorker.ready;
          if (!(await replay.prepareVideoReplay())) throw new Error('视频服务未就绪');
        }
        const signedAt = new Date(Date.now() - 2_000).toISOString().replace(/[:-]|\.\d{3}/g, '');
        const storageUrl = new URL(
          'https://fixture-bucket.s3.oss-cn-hongkong.aliyuncs.com/fixture.webm',
        );
        storageUrl.search = new URLSearchParams({
          'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
          'X-Amz-Credential': `SyntheticAccess2026/${signedAt.slice(0, 8)}/cn-hongkong/s3/aws4_request`,
          'X-Amz-Date': signedAt,
          'X-Amz-Expires': '300',
          'X-Amz-SignedHeaders': 'host',
          'X-Amz-Signature': crypto.randomUUID().replaceAll('-', '').repeat(2),
        }).toString();
        const url = replay.videoReplayUrl({
          assetId: 'replay',
          version,
          quality,
          expiresAt: Date.now() + 60_000,
          upstream: source === 'upstream',
          sizeBytes: size,
          url:
            source === 'storage'
              ? storageUrl.href
              : source === 'upstream'
                ? 'https://media.example.com/fixture.webm'
                : '/v1/assets/replay/versions/' +
                  version +
                  '/' +
                  (quality === 'preview' ? 'preview' : 'content') +
                  '?access_token=' +
                  crypto.randomUUID(),
        });
        const video = document.createElement('video');
        video.muted = true;
        document.body.appendChild(video);
        const ended = new Promise<void>((resolve, reject) => {
          video.onended = () => resolve();
          video.onerror = () => reject(new Error('播放失败 ' + video.error?.code));
        });
        video.src = url;
        await video.play();
        await ended;
        video.remove();
        return replay.authorizedOriginal('replay', version)?.size ?? 0;
      },
      { quality, version, account, size: bytes.length, source },
    );
  expect(await load('original', 1, 'first')).toBe(bytes.length);
  expect(requests).toHaveLength(1);
  expect(await load('original', 1)).toBe(bytes.length);
  const download = () =>
    page.evaluate(async () => {
      const { fetchNodeAssetDownload } = await import('/src/workspace/node-asset-download.ts');
      const result = await fetchNodeAssetDownload({
        id: 'replay',
        mediaType: 'video',
        name: 'fixture.webm',
        mimeType: 'video/webm',
        contentUrl: '/v1/assets/replay/versions/1/content',
        latestVersion: 1,
        status: 'ready',
        tags: [],
      });
      return Array.from(new Uint8Array(await result.blob.arrayBuffer()));
    });
  const downloaded = await download();
  expect(grants).toBe(1);
  expect(Buffer.from(downloaded).equals(bytes)).toBe(true);
  expect(requests).toHaveLength(1);
  await page.reload();
  expect(Buffer.from(await download()).equals(bytes)).toBe(true);
  expect(grants).toBe(2);
  expect(requests).toHaveLength(1);
  denied = true;
  await expect(download()).rejects.toThrow('403');
  expect(requests).toHaveLength(1);
  await load('preview', 1);
  await load('preview', 1);
  expect(requests).toHaveLength(2);
  expect(await load('preview', 2)).toBe(0);
  expect(requests).toHaveLength(3);
  expect(await load('original', 1, 'second')).toBe(bytes.length);
  expect(requests).toHaveLength(4);
  // 临时地址必须可播放，但不能填充任何正式资产的缓存。
  const early = await page.evaluate(async () => {
    const replay = await import('/src/workspace/video-replay.ts');
    const controller = new AbortController();
    const path = replay.registerRunPreview(
      'https://media.example.com/fixture.webm',
      Date.now() + 60000,
      controller.signal,
    );
    if (!path) throw new Error('未获得临时入口');
    const video = document.createElement('video');
    video.src = path;
    video.muted = true;
    document.body.appendChild(video);
    const ended = new Promise<void>((resolve, reject) => {
      video.onended = () => resolve();
      video.onerror = () => reject(new Error('临时视频播放失败'));
    });
    await video.play();
    await ended;
    video.remove();
    controller.abort();
    return {
      opaque: path.startsWith('/_canvas-video/'),
      cached: replay.hasReplayOriginal(path, 1),
    };
  });
  expect(early).toEqual({ opaque: true, cached: false });
  expect(cdnReads).toBe(1);
  cdnReads = 0;
  expect(await load('original', 1, 'third', 'upstream')).toBe(bytes.length);
  expect(await load('original', 1, undefined, 'upstream')).toBe(bytes.length);
  expect(cdnReads).toBe(1);
  expect(await load('original', 1, 'fourth', 'storage')).toBe(bytes.length);
  expect(await load('original', 1, undefined, 'storage')).toBe(bytes.length);
  expect(storageReads).toBe(1);
  expect(requests).toHaveLength(4);
  // 只读取中段时禁止填满原画缓存。页面与 worker 使用的同一消息合同可检查 Range 返回的真实字节。
  const slice = await page.evaluate(async (size) => {
    const replay = await import('/src/workspace/video-replay.ts');
    const path = replay.videoReplayUrl({
      assetId: 'replay',
      version: 3,
      quality: 'original',
      expiresAt: Date.now() + 60_000,
      upstream: false,
      sizeBytes: size,
      url: '/v1/assets/replay/versions/3/content?access_token=synthetic',
    });
    const readRange = async (range: string) => {
      const channel = new MessageChannel();
      const result = new Promise<{ status: number; body: ReadableStream }>((resolve) => {
        channel.port1.onmessage = (event) => resolve(event.data);
      });
      navigator.serviceWorker.dispatchEvent(
        new MessageEvent('message', {
          source: navigator.serviceWorker.controller,
          ports: [channel.port2],
          data: { type: 'canvas-video-read', path, range },
        }),
      );
      const { body, status } = await result;
      const data = Array.from(new Uint8Array(await new Response(body).arrayBuffer()));
      return { data, status, cached: replay.hasReplayOriginal('replay', 3) };
    };
    const partial = await readRange('bytes=4-19');
    const beginning = await readRange('bytes=0-49');
    const rest = await readRange('bytes=50-');
    const repeated = await readRange('bytes=4-19');
    return { partial, beginning, rest, repeated };
  }, bytes.length);
  expect(slice.partial).toEqual({ status: 206, data: [...bytes.subarray(4, 20)], cached: false });
  expect(slice.beginning.cached).toBe(false);
  expect(slice.rest.cached).toBe(true);
  expect(slice.repeated).toEqual({ ...slice.partial, cached: true });
  expect(requests).toHaveLength(7);
});

test('浏览器配额低于应用上限时仅淘汰最久没看的原画', async ({ playwright, baseURL }) => {
  // 使用 Playwright 分配的临时磁盘配置。隐身上下文的内存数据库可能不归还已删除的 Blob 配额。
  const context = await playwright.chromium.launchPersistentContext('', {
    headless: true,
    baseURL,
  });
  try {
    const page = await context.newPage();
    await page.route('**/quota-fixture', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
    );
    await page.goto('/quota-fixture');
    const session = await context.newCDPSession(page);
    const origin = new URL(page.url()).origin;
    // 仅限制这个隔离测试源，合成 3 份 2 MiB 视频数据，最多能容纳两份。
    await session.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 5 * 1024 * 1024 });
    const result = await page.evaluate(async () => {
      const { writeDiskVideo, readDiskVideo } = await import('/src/workspace/video-disk-cache.ts');
      const signal = new AbortController().signal;
      const save = (id: string, value: number) =>
        writeDiskVideo(
          id,
          new Blob([new Uint8Array(2 * 1024 * 1024).fill(value)], { type: 'video/mp4' }),
          signal,
        );
      const read = async (id: string) => {
        const file = await readDiskVideo(id, signal);
        return file ? new Uint8Array(await file.slice(0, 1).arrayBuffer())[0] : null;
      };
      await save('one', 1);
      await save('two', 2);
      const touched = await read('one');
      await save('three', 3);
      return [touched, await read('one'), await read('two'), await read('three')];
    });
    expect(result).toEqual([1, 1, null, 3]);
  } finally {
    await context.close();
  }
});
