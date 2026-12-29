import { expect, test, type Locator, type Page, type Route, type TestInfo } from '@playwright/test';
import { readFileSync } from 'node:fs';

import type { Asset, CanvasDocument } from '@multimodal-canvas/domain';
import { openNodeMedia } from './node-media.helpers';

test.use({ serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
test.setTimeout(60_000);

/** 验收只读本仓库已有的演示字节，不访问供应商或真实素材。 */
const video = readFileSync(new URL('../public/demo/field-study.mp4', import.meta.url));
const poster = readFileSync(new URL('../public/demo/field-study-poster.jpg', import.meta.url));
const project = {
  id: 'resource-preview-recovery',
  name: '资源回显恢复验收',
  createdAt: '2026-10-11T08:00:00.000Z',
  updatedAt: '2026-10-11T08:01:00.000Z',
};
const frozenVersion = 2;
const directOrigin = 'https://private-preview.example.test';

/** 生成两秒 PCM 静音 WAV，浏览器实际读取元数据而非模拟 loadedmetadata。 */
function createSilentWav(): Buffer {
  const samples = 16_000;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8, 'ascii');
  bytes.write('fmt ', 12, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8_000, 24);
  bytes.writeUInt32LE(16_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(samples * 2, 40);
  return bytes;
}

const audio = createSilentWav();

/** 保存读取与授权请求，便于核验冻结版本、代理模式和媒体 Range 合同。 */
type RequestRecord = {
  method: string;
  path: string;
  url: string;
  range?: string;
  body?: Record<string, unknown>;
  status?: number;
};

/** 隔离夹具的证据；失败次数按授权 URL 计，不按浏览器内部的 Range 次数计。 */
type PreviewFixture = {
  asset: Asset;
  requests: RequestRecord[];
  authorizations: RequestRecord[];
  errors: string[];
  expectedNetworkErrors: string[];
};

/**
 * 返回当前媒体的原始字节；不创建本地素材或写入资源索引。
 * @param kind 夹具的媒体类型。
 * @returns 可由 Chromium 解码的图片、视频或 PCM 音频。
 */
function mediaBytes(kind: 'image' | 'video' | 'audio'): Buffer {
  return kind === 'image' ? poster : kind === 'video' ? video : audio;
}

/**
 * 按实际 Range 请求返回 206；无 Range 的图片读取保持 200。
 * @param route 已拦截且不会访问网络的媒体请求。
 * @param asset 当前冻结资源，仅使用其 MIME 信息。
 * @param bytes 本仓库演示字节或内存 WAV。
 * @param record 用于记录响应状态的请求证据。
 * @param cors 当前 PC Web 的跨端口响应头。
 */
async function fulfillMedia(
  route: Route,
  asset: Asset,
  bytes: Buffer,
  record: RequestRecord,
  cors: Record<string, string>,
): Promise<void> {
  const headers = { ...cors, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
  const range = record.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (!range) {
    record.status = 200;
    await route.fulfill({
      status: 200,
      contentType: asset.mimeType,
      headers: { ...headers, 'content-length': String(bytes.length) },
      body: record.method === 'HEAD' ? undefined : bytes,
    });
    return;
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, bytes.length - Number(range[2]));
  const end = Math.min(
    bytes.length - 1,
    range[1] && range[2] ? Number(range[2]) : bytes.length - 1,
  );
  expect(start).toBeLessThanOrEqual(end);
  const body = bytes.subarray(start, end + 1);
  record.status = 206;
  await route.fulfill({
    status: 206,
    contentType: asset.mimeType,
    headers: {
      ...headers,
      'content-range': `bytes ${start}-${end}/${bytes.length}`,
      'content-length': String(body.length),
    },
    body: record.method === 'HEAD' ? undefined : body,
  });
}

/**
 * 安装登录、画布和私有资源 Mock；未声明的写请求及外部地址一律拒绝并记为错误。
 * @param page 只用于本次 Web 验收的独立页面。
 * @param kind 要展示的媒体类型。
 * @param failedAttempts 哪些授权代次返回 503；同一代次的 Range 请求保持相同结果。
 * @param withPreview 是否为冻结视频签发轻量播放地址。
 * @param nodeWidth 画布节点的初始宽度。
 * @returns 请求、授权和错误证据，不产生真实 API、生成或素材写入。
 */
async function installFixture(
  page: Page,
  kind: 'image' | 'video' | 'audio',
  failedAttempts: number[],
  withPreview = false,
  nodeWidth = 360,
  upstream = false,
  videoPoster = poster,
  previewAvailable = (_attempt: number) => true,
): Promise<PreviewFixture> {
  const frozenVersion = upstream ? 1 : 2;
  const asset: Asset = {
    id: `recovery-${kind}`,
    name: `冻结版本${kind === 'image' ? '图片' : kind === 'video' ? '视频' : '音频'}`,
    mediaType: kind,
    mimeType: kind === 'image' ? 'image/jpeg' : kind === 'video' ? 'video/mp4' : 'audio/wav',
    sizeBytes: mediaBytes(kind).length,
    latestVersion: 7,
    status: 'ready',
    contentUrl: `/v1/assets/recovery-${kind}/versions/${frozenVersion}/content`,
    tags: [],
  };
  const previewPath =
    kind === 'video' && withPreview
      ? asset.contentUrl.replace(/\/content$/, '/preview')
      : undefined;
  const canvas: CanvasDocument = {
    revision: 1,
    nodes: [
      {
        id: 'recovery-node',
        type: kind,
        position: { x: 320, y: 220 },
        width: nodeWidth,
        height: 260,
        data: {
          createdAt: project.createdAt,
          label: asset.name,
          mediaType: kind,
          mode: 'generate',
          enabled: true,
          assetId: asset.id,
          mimeType: asset.mimeType,
          contentUrl: asset.contentUrl,
          ...(upstream
            ? {
                runStatus: 'succeeded' as const,
                resultAsset: {
                  assetId: asset.id,
                  version: frozenVersion,
                  contentUrl: asset.contentUrl,
                  sizeBytes: asset.sizeBytes,
                  mimeType: asset.mimeType,
                },
              }
            : {}),
        },
      },
    ],
    edges: [],
  };
  const fixture: PreviewFixture = {
    asset,
    requests: [],
    authorizations: [],
    errors: [],
    expectedNetworkErrors: [],
  };
  const failedUrls = new Set<string>();
  const issuedMediaUrls = new Map<string, number>();
  page.on('pageerror', (error) => fixture.errors.push('pageerror: ' + error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const location = message.location().url;
    if (
      failedUrls.has(location) &&
      message.text().includes('Failed to load resource') &&
      message.text().includes('503')
    ) {
      fixture.expectedNetworkErrors.push(message.text());
      return;
    }
    fixture.errors.push('console: ' + message.text());
  });
  await page.addInitScript(() => {
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
    localStorage.setItem(
      'multimodal-canvas:auth-session',
      JSON.stringify({
        accessToken: 'synthetic-preview-recovery',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        user: {
          id: 'preview-recovery-user',
          email: 'preview-recovery@example.test',
          role: 'user',
          createdAt: '2026-10-11T08:00:00.000Z',
        },
      }),
    );
  });
  const webOrigin = new URL(test.info().project.use.baseURL!).origin;
  const apiOrigin = new URL(process.env.VITE_API_BASE_URL ?? 'http://localhost:3000', webOrigin)
    .origin;
  const cors = {
    'access-control-allow-origin': webOrigin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'authorization, content-type, range',
    'access-control-allow-methods': 'GET, HEAD, POST, PATCH, OPTIONS',
    'access-control-expose-headers': 'content-range, accept-ranges, content-length',
  };
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === webOrigin && !url.pathname.startsWith('/v1/')) return route.continue();
    fixture.errors.push(`阻止未声明的请求：${url.origin}${url.pathname}`);
    return route.abort('blockedbyclient');
  });

  /** 只为本次签发的完整媒体地址返回字节，校验路径、签名与授权代次。 */
  const signedContent = async (route: Route, record: RequestRecord) => {
    const url = new URL(record.url);
    const attempt = Number(url.searchParams.get('attempt'));
    expect(attempt).toBeGreaterThan(0);
    expect(url.pathname).toContain(`/versions/${frozenVersion}/`);
    expect(issuedMediaUrls.get(url.href)).toBe(attempt);
    if (failedAttempts.includes(attempt)) {
      failedUrls.add(record.url);
      record.status = 503;
      return route.fulfill({
        status: 503,
        contentType: 'text/plain',
        headers: { ...cors, 'cache-control': 'no-store' },
        body: '隔离夹具：签名媒体暂不可达',
      });
    }
    return fulfillMedia(route, asset, mediaBytes(kind), record, cors);
  };
  await page.route(`${apiOrigin}/v1/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const record: RequestRecord = {
      method: request.method(),
      path: url.pathname,
      url: request.url(),
      range: request.headers().range,
      ...(request.postData() ? { body: request.postDataJSON() } : {}),
    };
    fixture.requests.push(record);
    const json = (body: unknown) =>
      route.fulfill({
        contentType: 'application/json',
        headers: cors,
        body: JSON.stringify(body),
      });
    if (record.method === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (record.path === `/v1/assets/${asset.id}/access-url` && record.method === 'POST') {
      expect(record.body?.version).toBe(frozenVersion);
      fixture.authorizations.push(record);
      const attempt = fixture.authorizations.length;
      const source = record.body?.mode === 'proxy' ? '' : directOrigin;
      const playbackPath =
        record.body?.playback === 'preview' && previewAvailable(attempt) ? previewPath : undefined;
      if (upstream && source && !playbackPath)
        return json({
          source: 'upstream',
          ...(withPreview ? { previewAvailable: true } : {}),
          url: 'https://media.example.com/preview.mp4',
          expiresAt: new Date((await page.evaluate(() => Date.now())) + 60_000).toISOString(),
        });
      const signedUrl = `${source}${playbackPath ?? asset.contentUrl}?attempt=${attempt}&${upstream ? 'access_token' : 'token'}=synthetic-preview-signature`;
      issuedMediaUrls.set(new URL(signedUrl, apiOrigin).href, attempt);
      return json({
        url: signedUrl,
        ...(playbackPath ? { playback: 'preview' } : {}),
        // 签发时间与页面的模拟时钟保持一致，快进后新签的地址仍有完整有效期。
        expiresAt: new Date((await page.evaluate(() => Date.now())) + 60_000).toISOString(),
      });
    }
    if (
      kind === 'video' &&
      record.path === `/v1/assets/${asset.id}/derivatives/poster` &&
      record.method === 'GET'
    ) {
      expect(url.searchParams.get('version')).toBe(String(frozenVersion));
      return route.fulfill({ contentType: 'image/jpeg', headers: cors, body: videoPoster });
    }
    if (record.path === '/v1/account/newapi' || record.path === '/v1/account/newapi/sync')
      return json({
        account: {
          issuer: 'https://example.test',
          externalUserId: 'fixture',
          status: 'active',
          groups: [],
          links: {},
        },
      });
    // 模拟固定版本原图的会话读取失败，让后续两个签名地址分别走直连和代理失败路径。
    if (
      kind === 'image' &&
      record.path === asset.contentUrl &&
      !url.search &&
      record.method === 'GET'
    ) {
      failedUrls.add(record.url);
      return route.fulfill({ status: 503, headers: cors, body: 'fixture original unavailable' });
    }
    if (
      (record.path === asset.contentUrl || record.path === previewPath) &&
      ['GET', 'HEAD'].includes(record.method)
    )
      return signedContent(route, record);
    if (
      record.path === `/v1/assets/${asset.id}/versions/${frozenVersion}/derivatives/thumbnail` &&
      kind === 'image' &&
      record.method === 'GET'
    )
      return route.fulfill({
        contentType: 'image/jpeg',
        headers: { ...cors, 'x-original-width': '960', 'x-original-height': '540' },
        body: poster,
      });
    if (record.path === `/v1/projects/${project.id}/canvas` && record.method === 'PATCH')
      return json({ canvas });
    if (record.method !== 'GET') {
      fixture.errors.push(`阻止未声明的写请求：${record.method} ${record.path}`);
      return route.fulfill({ status: 405, headers: cors, body: '隔离验收禁止生成或上传' });
    }
    if (record.path === '/v1/auth/me')
      return json({
        user: {
          id: 'preview-recovery-user',
          email: 'preview-recovery@example.test',
          role: 'user',
          createdAt: project.createdAt,
        },
      });
    if (record.path === '/v1/projects') return json({ projects: [project] });
    if (record.path === `/v1/projects/${project.id}`) return json({ project });
    if (record.path === `/v1/projects/${project.id}/canvas`) return json({ canvas });
    if (record.path === `/v1/projects/${project.id}/models/defaults`) return json({ defaults: {} });
    if (record.path === `/v1/projects/${project.id}/runs`) return json({ runs: [] });
    if (record.path === `/v1/projects/${project.id}/events`)
      return route.fulfill({
        contentType: 'text/event-stream',
        headers: cors,
        body: ': ready\n\n',
      });
    if (record.path === '/v1/assets') return json({ assets: [asset] });
    if (record.path === '/v1/prompt-skills') return json({ skills: [] });
    if (record.path === '/v1/settings/ai')
      return json({ settings: { defaultModels: {}, timeoutMs: 900_000 } });
    if (record.path === '/v1/models') return json({ models: [] });
    if (record.path.endsWith('/reverse-prompts')) return json({ analysis: null });
    if (record.path.endsWith('/request-prompts')) return json({ records: [] });
    fixture.errors.push(`未声明的 Mock 接口：${record.method} ${record.path}`);
    return route.fulfill({ status: 418, headers: cors, body: '未声明的验收接口' });
  });
  await page.route(`${directOrigin}/**`, async (route) => {
    const request = route.request();
    const record: RequestRecord = {
      method: request.method(),
      url: request.url(),
      path: new URL(request.url()).pathname,
      range: request.headers().range,
    };
    fixture.requests.push(record);
    expect(['GET', 'HEAD']).toContain(record.method);
    return signedContent(route, record);
  });
  return fixture;
}

/** 读取逻辑节点外框；避开画布 fitView 的视觉缩放动画，不改变节点或媒体状态。 */
async function nodeSize(node: Locator): Promise<{ width: number; height: number }> {
  return node.evaluate((element: HTMLElement) => ({
    width: element.offsetWidth,
    height: element.offsetHeight,
  }));
}

/** 元数据由浏览器真实解码；视频同时校验原始宽高和可用时长。 */
async function expectDecodedMedia(media: Locator, kind: 'video' | 'audio'): Promise<void> {
  await expect
    .poll(() => media.evaluate((element: HTMLMediaElement) => element.readyState))
    .toBeGreaterThan(0);
  expect(await media.evaluate((element: HTMLMediaElement) => element.duration)).toBeGreaterThan(0);
  if (kind === 'video') {
    expect(await media.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBeGreaterThan(
      0,
    );
    expect(
      await media.evaluate((element: HTMLVideoElement) => element.videoHeight),
    ).toBeGreaterThan(0);
  }
}

/** 仅忽略已登记夹具 URL 的 503 控制台记录；生成、上传和其他页面异常必须为空。 */
function expectIsolated(fixture: PreviewFixture): void {
  expect(fixture.errors).toEqual([]);
  expect(
    fixture.requests.filter(
      ({ method, path }) =>
        method === 'POST' && !path.endsWith('/access-url') && path !== '/v1/account/newapi/sync',
    ),
  ).toEqual([]);
  expect(fixture.authorizations.every(({ body }) => body?.version === frozenVersion)).toBe(true);
}

for (const width of [1440, 390]) {
  test(`视频缓存设置可查看长期原画并单独清理（${width}）`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const fixture = await installFixture(page, 'video', [], true, 360, true);
    await page.addInitScript((mobile) => {
      // 固定浏览器预算，验证设备上限，不依赖测试机器的真实磁盘空间。
      Object.defineProperty(navigator, 'userAgentData', { value: { mobile }, configurable: true });
      Object.defineProperty(navigator.storage, 'estimate', {
        value: async () => ({ quota: 32 * 1024 ** 3, usage: 0 }),
        configurable: true,
      });
    }, width === 390);
    await page.goto('/settings');
    const cacheTab = page.getByRole('tab', { name: '视频缓存' });
    await expect(cacheTab).toBeVisible({ timeout: 30_000 });
    const cacheModule = '/src/workspace/video-disk-cache.ts';
    await page.evaluate(async (path) => {
      const cache: typeof import('../src/workspace/video-disk-cache') = await import(path);
      const signal = new AbortController().signal;
      const blob = new Blob([new Uint8Array(1024 * 1024)], { type: 'video/mp4' });
      await cache.writeDiskVideo('synthetic-video', blob, signal);
      localStorage.setItem('synthetic-draft', 'retained');
    }, cacheModule);
    await page.reload();
    const size = await page.evaluate(async (path) => {
      const cache: typeof import('../src/workspace/video-disk-cache') = await import(path);
      const now = Date.now;
      try {
        Date.now = () => now() + 30 * 86400_000;
        return (await cache.readDiskVideo('synthetic-video', new AbortController().signal))?.size;
      } finally {
        Date.now = now;
      }
    }, cacheModule);
    expect(size).toBe(1024 * 1024);
    await cacheTab.click();
    const section = page.getByRole('region', { name: '本机视频缓存' });
    await expect(section).toContainText(`已使用 1 MB · 当前上限 ${width === 390 ? 2 : 10} GB`);
    await section.getByRole('button', { name: '清理视频缓存' }).click();
    await expect(section.getByRole('button', { name: '确认清理' })).toBeVisible();
    await page.screenshot({ path: info.outputPath('video-cache.png') });
    expect(
      await section.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    ).toBe(true);
    await section.getByRole('button', { name: '取消' }).click();
    const clear = section.getByRole('button', { name: '清理视频缓存' });
    await clear.focus();
    await clear.press('Enter');
    await section.getByRole('button', { name: '确认清理' }).press('Enter');
    await expect(section).toContainText('已清理本机视频缓存');
    await expect(section).toContainText('已使用 0 B');
    expect(await page.evaluate(() => localStorage.getItem('synthetic-draft'))).toBe('retained');
    expect(fixture.authorizations).toHaveLength(0);
    expect(fixture.errors).toEqual([]);
  });
}

test('单击节点名称和铅笔均原地编辑，不选择节点或打开预览', async ({ page }) => {
  const fixture = await installFixture(page, 'video', []);
  await page.goto(`/projects/${project.id}`);
  const node = page.locator('.react-flow__node[data-id="recovery-node"]');
  await expect(node).toBeVisible({ timeout: 30_000 });
  for (const selector of ['.flow-node-external-label-text', '.flow-node-external-label-edit']) {
    await node.locator(selector).click();
    const input = node.getByRole('textbox', { name: '编辑节点名称' });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(fixture.asset.name);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.quick-editor-overlay')).toHaveCount(0);
    await input.press('Escape');
    await expect(input).toHaveCount(0);
  }
  expect(fixture.authorizations).toHaveLength(0);
  expectIsolated(fixture);
});

test('竖屏封面两侧端口贴近画面，首击选择、再点放大且不提前加载视频', async ({ page }, info) => {
  const portrait = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 360;
    canvas.height = 640;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#53798a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg').split(',')[1]!;
  });
  const fixture = await installFixture(
    page,
    'video',
    [],
    true,
    400,
    false,
    Buffer.from(portrait, 'base64'),
  );
  const projectPath = `/projects/${project.id}`;
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.ok() && new URL(response.url()).pathname === `/v1${projectPath}/canvas`,
    ),
    page.goto(projectPath),
  ]);
  const node = page.locator('.react-flow__node[data-id="recovery-node"]');
  const media = node.locator('video');
  await expect(media).toHaveAttribute('poster', /^blob:/);
  await expect(node.locator('.flow-asset-node')).toHaveAttribute('data-preview-fitted', 'true');
  await media.hover({ position: { x: 20, y: 30 } });
  await expect(node.locator('.artifact-preview-open-button')).toHaveCount(0);
  const box = (await media.boundingBox())!;
  const before = (await node.boundingBox())!;
  expect(box.width / box.height).toBeCloseTo(9 / 16, 2);
  const zoom = before.width / 400;
  for (const side of ['left', 'right'] as const) {
    const handle = (await node.locator(`.flow-node-handle--${side}`).boundingBox())!;
    const x = handle.x + handle.width / 2;
    const gap = side === 'left' ? box.x - x : x - (box.x + box.width);
    expect(gap / zoom).toBeCloseTo(22, 0);
    expect(handle.y + handle.height / 2).toBeCloseTo(box.y + box.height / 2, 0);
  }
  await node.screenshot({ path: info.outputPath('portrait-node.png'), animations: 'disabled' });
  await media.click({ position: { x: 20, y: 30 } });
  await expect(node.locator('.is-selected')).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(media).not.toHaveAttribute('src');
  expect(fixture.authorizations).toHaveLength(0);
  await media.click({ position: { x: 20, y: 30 } });
  const viewer = page.getByRole('dialog', { name: fixture.asset.name, exact: true });
  await expectDecodedMedia(viewer.locator('video'), 'video');
  await viewer.getByRole('button', { name: '关闭预览' }).click();
  await expect(media).toBeVisible();
  expect(await node.boundingBox()).toEqual(before);
  expect(fixture.authorizations).toHaveLength(1);
  expectIsolated(fixture);
});

test('视频只收到前半段时缓冲条保留未加载区，续传完成才填满', async ({ page }, info) => {
  const fixture = await installFixture(page, 'video', []);
  const split = Math.floor(video.length / 2);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let continued = false;
  await page.route(`${directOrigin}/**`, async (route) => {
    const request = route.request();
    const start = Number(request.headers().range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
    if (start >= split) {
      continued = true;
      await hold;
      return route.fallback();
    }
    await fulfillMedia(
      route,
      fixture.asset,
      video,
      {
        method: request.method(),
        path: fixture.asset.contentUrl,
        url: request.url(),
        range: `bytes=${start}-${split - 1}`,
      },
      { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'Content-Range' },
    );
  });
  await page.goto('/projects/' + project.id);
  const node = page.locator('.react-flow__node[data-id="recovery-node"]');
  const seek = node.getByRole('slider', { name: '视频播放进度' });
  const media = node.locator('video');
  const bufferedPercent = () =>
    media.evaluate((el: HTMLVideoElement) =>
      el.buffered.length ? (el.buffered.end(0) / el.duration) * 100 : 0,
    );
  const track = () => seek.evaluate((el) => getComputedStyle(el).getPropertyValue('--buffered'));
  try {
    await node.getByRole('button', { name: '播放视频', exact: true }).click();
    await expect.poll(bufferedPercent).toBeGreaterThan(20);
    const end = await bufferedPercent();
    expect(end).toBeLessThan(80);
    await expect.poll(track).toContain(`transparent ${end}%`);
    await node.screenshot({ path: info.outputPath('video-partial.png') });
  } finally {
    release();
  }
  await expect.poll(bufferedPercent).toBeCloseTo(100, 1);
  await expect.poll(track).toContain('transparent 100%');
  expect(continued).toBe(true);
  expect(fixture.errors).toEqual([]);
});

test.describe('生成视频上游直连', () => {
  test.use({ serviceWorkers: 'allow' });
  for (const width of [1440, 390]) {
    test(`归档中视频按需提前播放，收到正式结果后不打断临时流（${width}）`, async ({
      page,
    }, info) => {
      await page.setViewportSize({ width, height: 844 });
      await verifyArchivingPlayback(page, info);
    });
  }
  for (const host of ['media-edge.example.com', 'another-cdn.example.com']) {
    test(`上游签名视频仅允许原生播放时也能提前观看，不向外发送凭据（${host}）`, async ({
      page,
    }, info) => {
      await verifyArchivingPlayback(page, info, host);
    });
  }
  async function verifyArchivingPlayback(page: Page, info: TestInfo, signedHost?: string) {
    const fixture = await installFixture(page, 'video', [], false, 360, true);
    const targetNodeId = 'recovery-node';
    const asset = fixture.asset;
    const canvas = {
      revision: 1,
      edges: [],
      nodes: [
        {
          id: targetNodeId,
          type: 'video',
          position: { x: 320, y: 220 },
          width: 360,
          height: 260,
          data: {
            label: asset.name,
            mediaType: 'video',
            mode: 'generate',
            modelAlias: 'fixture-video',
            enabled: true,
          },
        },
      ],
    };
    const run = {
      id: 'early-video',
      projectId: project.id,
      targetNodeId,
      attempt: 1,
      provider: 'newapi',
      modelAlias: 'fixture-video',
      status: 'archiving',
      progress: 96,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      snapshot: {
        ...canvas,
        projectId: project.id,
        targetNodeId,
        modelAlias: 'fixture-video',
        canvasRevision: 1,
        inputs: [],
        parameters: {},
        submittedAt: project.createdAt,
      },
    };
    const finished = {
      ...run,
      status: 'succeeded',
      progress: 100,
      updatedAt: '2026-10-11T08:02:00.000Z',
      result: {
        provider: 'newapi',
        targetNodeId,
        mediaType: 'video',
        summary: '正式视频',
        inputCount: 0,
        asset: {
          assetId: asset.id,
          version: 1,
          contentUrl: asset.contentUrl,
          mimeType: asset.mimeType,
          sizeBytes: asset.sizeBytes,
        },
      },
    };
    let complete!: () => void;
    const ready = new Promise<void>((resolve) => {
      complete = resolve;
    });
    let done = false;
    let reads = 0;
    let grants = 0;
    const projectBase = '**/v1/projects/' + project.id;
    await page.route(projectBase + '/canvas', (route) => route.fulfill({ json: { canvas } }));
    await page.route(projectBase + '/runs', (route) =>
      route.fulfill({ json: { runs: [done ? finished : run] } }),
    );
    await page.route('**/v1/runs/early-video', (route) =>
      route.fulfill({ json: { run: done ? finished : run } }),
    );
    await page.route(
      projectBase + '/events',
      async (route) => {
        await ready;
        await route.fulfill({
          contentType: 'text/event-stream',
          body: 'event: run.updated\ndata: ' + JSON.stringify(finished) + '\n\n',
        });
      },
      { times: 1 },
    );
    const base = 'https://' + (signedHost ?? 'media.example.com') + '/early.mp4';
    const date = new Date(Date.now() - 5000)
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z');
    const upstream = signedHost
      ? base +
        '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=' +
        'ab'.repeat(16) +
        '%2F' +
        date.slice(0, 8) +
        '%2Fauto%2Fs3%2Faws4_request' +
        '&X-Amz-Date=' +
        date +
        '&X-Amz-Expires=86500&X-Amz-SignedHeaders=host&X-Amz-Signature=' +
        'c'.repeat(64) +
        '&response-content-disposition=inline%3B%20filename%3D%22clip.mp4%22'
      : base;
    await page.route('**/v1/runs/early-video/video-preview', (route) => {
      expect(route.request().method()).toBe('POST');
      grants++;
      return route.fulfill({
        json: {
          source: 'upstream',
          url: upstream,
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        },
      });
    });
    const serve = async (route: Route) => {
      reads++;
      const req = route.request();
      expect(req.url()).toBe(upstream);
      for (const header of ['cookie', 'authorization', 'referer'])
        expect(await req.headerValue(header)).toBeNull();
      await fulfillMedia(
        route,
        asset,
        video,
        { method: req.method(), path: '/early.mp4', url: upstream, range: req.headers().range },
        signedHost
          ? {}
          : {
              'access-control-allow-origin': '*',
              'access-control-expose-headers': 'Content-Range',
            },
      );
    };
    await page.route(base + '**', serve);
    if (signedHost) {
      await page
        .context()
        .addCookies([
          { name: 'test', value: 'synthetic', url: base, sameSite: 'None', secure: true },
        ]);
    }
    await page.context().route(base + '**', serve);
    await page.goto('/projects/' + project.id);
    const node = page.locator('.react-flow__node[data-id="recovery-node"]');
    await expect(node).toBeVisible({ timeout: 30_000 });
    const play = node.getByRole('button', { name: '提前播放' });
    await expect(play).toBeVisible();
    expect(reads).toBe(0);
    expect(fixture.authorizations).toHaveLength(0);
    await node.screenshot({ path: info.outputPath('archive-button.png') });
    await play.click();
    const early = node.getByLabel('视频临时预览');
    await expect(early).toHaveAttribute('src', /^\/_canvas-video\//);
    expect(await node.innerHTML()).not.toContain('X-Amz-');
    await expectDecodedMedia(early, 'video');
    await expect
      .poll(() => early.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeGreaterThan(0);
    if (!signedHost) {
      // 短视频可能已经完全缓冲，用播放器的同一条临时路由模拟一次非零起点的定位。
      const worker = page.context().serviceWorkers()[0];
      const segment = await worker.evaluate(
        async (path) => {
          const scope = globalThis as unknown as {
            clients: {
              matchAll(options: {
                type: 'window';
              }): Promise<Array<Pick<MessagePort, 'postMessage'>>>;
            };
          };
          const [client] = await scope.clients.matchAll({ type: 'window' });
          const { port1, port2 } = new MessageChannel();
          try {
            const ready = new Promise<{ status: number; body: ReadableStream<Uint8Array> }>(
              (resolve) => {
                port1.onmessage = ({ data }) => resolve(data);
              },
            );
            client.postMessage(
              { type: 'canvas-video-read', nativePreview: true, path, range: 'bytes=8-23' },
              [port2],
            );
            const result = await ready;
            return {
              status: result.status,
              bytes: Array.from(new Uint8Array(await new Response(result.body).arrayBuffer())),
            };
          } finally {
            port1.close();
          }
        },
        await early.getAttribute('src'),
      );
      expect(segment).toEqual({ status: 206, bytes: Array.from(video.subarray(8, 24)) });
    }
    const original = await early.elementHandle();
    done = true;
    complete();
    const close = node.getByRole('button', { name: '关闭临时预览' });
    await expect(close).toHaveText('已归档');
    expect(await early.evaluate((el, prev) => el === prev, original)).toBe(true);
    await expect(early).toHaveJSProperty('paused', false);
    await node.screenshot({ path: info.outputPath('archive-playing.png') });
    await close.click();
    await expect(early).toHaveCount(0);
    await expect(node.getByRole('button', { name: '播放视频', exact: true })).toBeVisible();
    expect(grants).toBe(1);
    expect(reads).toBeGreaterThan(0);
    expect(fixture.errors).toEqual([]);
  }
  test('悬停只预授权，点击后立即反馈，实际开始播放才撤下提示', async ({ page }, info) => {
    const fixture = await installFixture(page, 'video', [], false, 240, true);
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    await page.route('https://media.example.com/preview.mp4', async (route) => {
      reads++;
      await hold;
      const request = route.request();
      await fulfillMedia(
        route,
        fixture.asset,
        video,
        {
          method: request.method(),
          path: '/preview.mp4',
          url: request.url(),
          range: request.headers().range,
        },
        {
          'access-control-allow-origin': '*',
          'access-control-expose-headers': 'Content-Range',
        },
      );
    });
    await page.goto(`/projects/${project.id}`);
    const node = page.locator('.react-flow__node[data-id="recovery-node"]');
    const media = node.locator('video');
    const play = node.getByRole('button', { name: '播放视频', exact: true });
    const status = node.locator('.artifact-video-wait[role="status"]');
    await expect(node).toBeVisible({ timeout: 30_000 });
    await expect(media).toHaveAttribute('poster', /^blob:/);
    expect(fixture.authorizations).toHaveLength(0);
    await play.hover();
    await expect.poll(() => fixture.authorizations.length).toBe(1);
    await expect(media).not.toHaveAttribute('src');
    expect(reads).toBe(0);
    await play.evaluate((button) => {
      button.addEventListener(
        'click',
        () => {
          const start = performance.now();
          const observer = new MutationObserver(() => {
            if (!document.querySelector('.artifact-video-wait')) return;
            performance.measure('test.click-to-feedback', { start });
            observer.disconnect();
          });
          observer.observe(document.body, { childList: true, subtree: true });
        },
        { once: true },
      );
    });
    try {
      await play.click();
      await expect(status).toBeVisible();
      await expect.poll(() => reads).toBe(1);
      await expect(media).toHaveAttribute('src', /^\/_canvas-video\//);
      await expect(status).toBeVisible();
      const controls = node.locator('.node-video-controls');
      await expect(controls).toBeVisible();
      const tip = await status.boundingBox();
      expect(tip!.y + tip!.height).toBeLessThanOrEqual((await controls.boundingBox())!.y);
      expect(fixture.authorizations.map(({ body }) => body)).toEqual([
        { version: 1, playback: 'preview' },
      ]);
      await node.screenshot({ path: info.outputPath('loading-video.png') });
    } finally {
      release();
    }
    await expect
      .poll(() => media.evaluate((player: HTMLVideoElement) => player.currentTime))
      .toBeGreaterThan(0);
    await expect(status).toHaveCount(0);
    const timing = await page.evaluate(() => ({
      feedback: performance.getEntriesByName('test.click-to-feedback')[0]?.duration,
      playing: performance.getEntriesByName('canvas.video.click-to-playing')[0]?.duration,
    }));
    expect(timing.feedback).toBeLessThan(timing.playing);
    console.log('视频点击至提示和实际播放耗时（毫秒，含夹具等待）', timing);
    expect(reads).toBe(1);
    expect(fixture.requests.filter(({ path }) => path === fixture.asset.contentUrl)).toHaveLength(
      0,
    );
    expect(fixture.errors).toEqual([]);
  });

  test('原画在两个位置耗尽缓冲后只切一次轻量版，从停顿处继续播放', async ({ page }) => {
    const fixture = await installFixture(
      page,
      'video',
      [],
      true,
      360,
      true,
      poster,
      (attempt) => attempt > 1,
    );
    const cdn = 'https://media.example.com/preview.mp4';
    await page.route(cdn, (route) =>
      route.fulfill({
        contentType: 'video/mp4',
        headers: { 'access-control-allow-origin': '*' },
        body: video,
      }),
    );
    // 仅控制原画的到达节奏，解码、缓冲区、waiting 和 playing 都由浏览器驱动。
    await page.addInitScript((cdn) => {
      const fetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const response = await fetch(input, init);
        if (input !== cdn) return response;
        const bytes = new Uint8Array(await response.arrayBuffer());
        const cut = Math.floor(bytes.length * 0.3);
        const player = document.querySelector<HTMLVideoElement>('.flow-asset-node video')!;
        const body = new ReadableStream({
          start(sink) {
            sink.enqueue(bytes.subarray(0, cut));
            const waiting = () => {
              if (player.seeking || player.currentTime === 0) return;
              performance.mark('test.starved', { detail: player.currentTime });
              if (performance.getEntriesByName('test.starved').length === 1) {
                sink.enqueue(bytes.subarray(cut, cut * 2));
                return;
              }
              player.removeEventListener('waiting', waiting);
              player.addEventListener(
                'playing',
                () => {
                  performance.mark('test.resumed', { detail: player.currentTime });
                },
                { once: true },
              );
            };
            player.addEventListener('waiting', waiting, { signal: init?.signal ?? undefined });
          },
        });
        return new Response(body, { headers: response.headers });
      };
    }, cdn);
    await page.goto('/projects/' + project.id);
    const node = page.locator('.react-flow__node[data-id="recovery-node"]');
    const media = node.locator('video');
    await node.getByRole('button', { name: '播放视频', exact: true }).click();
    await expect(media).toHaveAttribute('src', /^\/_canvas-video\//);
    const times = (name: string) =>
      page.evaluate(
        (n) =>
          performance.getEntriesByName(n).map((mark) => (mark as PerformanceMark).detail as number),
        name,
      );
    await expect.poll(() => times('test.starved')).toHaveLength(2);
    const [first, second] = await times('test.starved');
    expect(first).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(first);
    await expect(node.getByRole('button', { name: '切换原画' })).toBeVisible();
    await expect.poll(() => times('test.resumed')).toHaveLength(1);
    expect((await times('test.resumed'))[0]).toBeCloseTo(second, 1);
    await expect
      .poll(() => media.evaluate((player: HTMLVideoElement) => player.currentTime))
      .toBeGreaterThan(second);
    expect(fixture.authorizations.map(({ body }) => body)).toEqual([
      { version: 1, playback: 'preview' },
      { version: 1, playback: 'preview' },
    ]);
    expect(fixture.errors).toEqual([]);
  });

  for (const stall of ['响应头', '首个数据块']) {
    test(`上游迟迟不返回${stall}时先取消原请求，再回退到同版代理继续播放`, async ({ page }) => {
      const fixture = await installFixture(page, 'video', [], false, 360, true);
      let reads = 0;
      const cdn = 'https://media.example.com/preview.mp4';
      await page.route(cdn, async (route) => {
        reads++;
        if (stall === '响应头') return;
        await route.fulfill({
          status: 200,
          contentType: 'video/mp4',
          headers: { 'access-control-allow-origin': '*' },
          body: '',
        });
      });
      // 拦截模拟 CDN 的正文，保留正常的跨域请求与所有本站请求。
      await page.addInitScript(
        ({ cdn, stall }) => {
          const fetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            if (input !== cdn) return fetch(input, init);
            const signal = init!.signal!;
            const start = performance.now();
            signal.addEventListener(
              'abort',
              () => performance.measure('test.cdn-cancel', { start }),
              { once: true },
            );
            const response = await fetch(input, init);
            if (stall !== '首个数据块') return response;
            await new Promise((resolve) => setTimeout(resolve, 1200));
            return new Response(
              new ReadableStream({
                start(sink) {
                  signal.addEventListener('abort', () => sink.error(signal.reason), { once: true });
                },
              }),
              { headers: { 'content-type': response.headers.get('content-type')! } },
            );
          };
        },
        { cdn, stall },
      );
      await page.goto(`/projects/${project.id}`);
      const node = page.locator('.react-flow__node[data-id="recovery-node"]');
      const media = node.locator('video');
      await expect(node).toBeVisible({ timeout: 30_000 });
      await expect(media).toHaveAttribute('poster', /^blob:/);
      await node.getByRole('button', { name: '播放视频', exact: true }).click();
      await expect(node.locator('.artifact-video-wait')).toBeVisible();
      await expect
        .poll(() => media.evaluate((player: HTMLVideoElement) => player.currentTime))
        .toBeGreaterThan(0);
      await expect(node.locator('.artifact-video-wait')).toHaveCount(0);
      expect(reads).toBe(1);
      const cancel = await page.evaluate(() =>
        performance.getEntriesByName('test.cdn-cancel').map((entry) => entry.duration),
      );
      expect(cancel).toHaveLength(1);
      expect(cancel[0]).toBeGreaterThan(2200);
      expect(cancel[0]).toBeLessThan(3500);
      expect(fixture.authorizations.map(({ body }) => body)).toEqual([
        { version: 1, playback: 'preview' },
        { version: 1, playback: 'preview', mode: 'proxy' },
      ]);
      expect(
        fixture.requests.filter(
          ({ path, status }) => path === fixture.asset.contentUrl && status === 206,
        ),
      ).toHaveLength(1);
      expect(
        fixture.errors.filter(
          (message) =>
            !/^console: Failed to load resource: the server responded with a status of 502\b/.test(
              message,
            ),
        ),
      ).toEqual([]);
    });
  }

  test('画布播完后授权过期，重新点击播放只续签、不重传视频', async ({ page }) => {
    const fixture = await installFixture(
      page,
      'video',
      [],
      true,
      360,
      true,
      poster,
      (attempt) => attempt > 3,
    );
    const reads: RequestRecord[] = [];
    await page.route('https://media.example.com/preview.mp4', async (route) => {
      const request = route.request();
      const record = {
        method: request.method(),
        path: '/preview.mp4',
        url: request.url(),
        range: request.headers().range,
      };
      reads.push(record);
      await fulfillMedia(route, fixture.asset, video, record, {
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'Content-Range',
      });
    });
    await page.goto(`/projects/${project.id}`);
    const node = page.locator('.react-flow__node[data-id="recovery-node"]');
    const media = node.locator('video');
    const play = node.getByRole('button', { name: '播放视频', exact: true });
    await expect(node).toBeVisible({ timeout: 30_000 });
    await expect(media).toHaveAttribute('poster', /^blob:/);
    expect(reads).toHaveLength(0);
    await play.click();
    await expectDecodedMedia(media, 'video');
    await expect(node.getByRole('button', { name: '切换轻量预览' })).toBeVisible();
    await expect(media).toHaveJSProperty('ended', true, { timeout: 20_000 });
    const firstPath = await media.getAttribute('src');
    expect(firstPath).toMatch(/^\/_canvas-video\//);
    expect(reads).toHaveLength(1);
    expect(fixture.authorizations).toHaveLength(1);
    // 只快进授权使用的墙上时间，保留浏览器原生 performance 时间线来验证命中。
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 65_000;
    });
    await play.click();
    await expect(media).toHaveJSProperty('paused', false);
    await expect
      .poll(() => media.evaluate((player: HTMLVideoElement) => player.currentTime))
      .toBeGreaterThan(0);
    expect(await media.getAttribute('src')).not.toEqual(firstPath);
    expect(fixture.authorizations.map(({ body }) => body)).toEqual([
      { version: 1, playback: 'preview' },
      { version: 1, playback: 'preview' },
    ]);
    expect(reads).toHaveLength(1);
    expect(fixture.requests.filter(({ path }) => path === fixture.asset.contentUrl)).toHaveLength(
      0,
    );
    expect(
      await page.evaluate(() => performance.getEntriesByName('canvas.video.memory').length),
    ).toBe(1);
    // 新文档没有原来的播放器和内存缓存，仍应先向 API 申请同版授权，再从 IndexedDB 读取。
    await page.reload();
    await expect(node).toBeVisible({ timeout: 30_000 });
    await expect(media).toHaveAttribute('poster', /^blob:/);
    await play.click();
    await expectDecodedMedia(media, 'video');
    await expect(media).toHaveJSProperty('paused', false);
    expect(fixture.authorizations).toHaveLength(3);
    expect(fixture.authorizations[2].body).toEqual({ version: 1, playback: 'preview' });
    expect(reads).toHaveLength(1);
    expect(
      await page.evaluate(() => performance.getEntriesByName('canvas.video.disk').length),
    ).toBe(1);
    await node.getByRole('button', { name: '切换轻量预览' }).click();
    await expect(node.getByRole('button', { name: '切换原画' })).toBeVisible();
    await expectDecodedMedia(media, 'video');
    expect(fixture.authorizations[3].body).toEqual({ version: 1, playback: 'preview' });
    expect(fixture.requests.some(({ path }) => path.endsWith('/preview'))).toBe(true);
    expect(reads).toHaveLength(1);
    expect(fixture.errors).toEqual([]);
  });

  test('上游提前失效时节点只申请一次同版代理并恢复实际播放', async ({ page }) => {
    const fixture = await installFixture(page, 'video', [], false, 360, true);
    let attempts = 0;
    await page.route('https://media.example.com/preview.mp4', async (route) => {
      attempts++;
      const request = route.request();
      for (const key of ['cookie', 'authorization', 'referer'])
        expect(await request.headerValue(key)).toBeNull();
      await route.fulfill({ status: 403, headers: { 'access-control-allow-origin': '*' } });
    });
    await page.goto(`/projects/${project.id}`);
    const node = page.locator('.react-flow__node[data-id="recovery-node"]');
    await expect(node).toBeVisible({ timeout: 30_000 });
    await expect(node.locator('video')).toHaveAttribute('poster', /^blob:/);
    await node.getByRole('button', { name: '播放视频', exact: true }).click();
    await expectDecodedMedia(node.locator('video'), 'video');
    await expect
      .poll(() => node.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime))
      .toBeGreaterThan(0);
    expect(attempts).toBe(1);
    expect(fixture.authorizations.map(({ body }) => body)).toEqual([
      { version: 1, playback: 'preview' },
      { version: 1, playback: 'preview', mode: 'proxy' },
    ]);
    expect(
      fixture.requests.some(
        ({ path, status }) => path === fixture.asset.contentUrl && status === 206,
      ),
    ).toBe(true);
    expect(
      fixture.errors.filter(
        (message) =>
          !/^console: Failed to load resource: the server responded with a status of (403|502)\b/.test(
            message,
          ),
      ),
    ).toEqual([]);
  });
});

for (const width of [1440, 390]) {
  test(`节点播放栏可暂停、定位和切换画质，操作不拖动画布（${width}）`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 844 });
    const fixture = await installFixture(page, 'video', [], true);
    await page.goto(`/projects/${project.id}`);
    const node = page.locator('.react-flow__node[data-id="recovery-node"]');
    const media = node.locator('video');
    const play = node.getByRole('button', { name: '播放视频', exact: true });
    const pause = node.getByRole('button', { name: '暂停视频', exact: true });
    const seek = node.getByRole('slider', { name: '视频播放进度' });
    const bar = node.locator('.node-video-controls');
    await expect(node).toBeVisible({ timeout: 30_000 });
    await expect(media).toHaveAttribute('poster', /^blob:/);
    await expect(bar).toHaveCount(0);
    expect(fixture.authorizations).toHaveLength(0);
    await play.click();
    await expectDecodedMedia(media, 'video');
    await expect(seek).toBeEnabled();
    await expect(seek).toHaveAttribute('title', /^当前位置已连续缓冲 \d+\.\d 秒$/);
    await expect
      .poll(() =>
        seek.evaluate((s) =>
          getComputedStyle(s).getPropertyValue('--buffered').includes('linear-gradient'),
        ),
      )
      .toBe(true);
    await expect
      .poll(() => seek.evaluate((s: HTMLInputElement) => s.valueAsNumber))
      .toBeGreaterThan(0);
    await pause.click();
    await expect(media).toHaveJSProperty('paused', true);
    await expect(bar.locator('.node-video-time')).toHaveText(/\d+:\d\d\s*\/\s*\d+:\d\d/);
    const before = await node.boundingBox();
    await bar.locator('.node-video-time').click();
    await expect(page.locator('.node-quick-editor:visible')).toHaveCount(0);
    const rect = (await seek.boundingBox())!;
    const duration = await media.evaluate((el: HTMLVideoElement) => el.duration);
    const at = (fraction: number) => rect.x + rect.width * fraction;
    const center = rect.y + rect.height / 2;
    await page.mouse.click(at(0.25), center);
    await expect
      .poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime / el.duration))
      .toBeCloseTo(0.25, 1);
    await page.mouse.move(at(0.25), center);
    await page.mouse.down();
    await page.mouse.move(at(0.7), center, { steps: 8 });
    await page.mouse.up();
    const position = await media.evaluate((el: HTMLVideoElement) => el.currentTime);
    expect(position / duration).toBeCloseTo(0.7, 1);
    await seek.press('ArrowLeft');
    await expect
      .poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeLessThan(position);
    const pausedAt = await media.evaluate((el: HTMLVideoElement) => el.currentTime);
    await node.getByRole('button', { name: '取消静音', exact: true }).click();
    await expect(media).toHaveJSProperty('muted', false);
    await node.getByRole('button', { name: '静音', exact: true }).click();
    await expect(media).toHaveJSProperty('muted', true);
    const bounds = (await bar.boundingBox())!;
    const summary = await node.locator('.flow-node-input-summary').boundingBox();
    if (summary) expect(summary.y + summary.height).toBeLessThanOrEqual(bounds.y + 1);
    expect(await bar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await node.screenshot({ path: info.outputPath('node-controls.png'), animations: 'disabled' });
    await node.getByRole('button', { name: '切换原画', exact: true }).click();
    await expect(media).toHaveAttribute('src', /\/content\?/);
    await expectDecodedMedia(media, 'video');
    await expect
      .poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeCloseTo(pausedAt, 1);
    await expect(media).toHaveJSProperty('paused', true);
    expect(await node.boundingBox()).toEqual(before);
    await expect(page.locator('.node-quick-editor:visible')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await play.click();
    await expect(media).toHaveJSProperty('paused', false);
    await expect
      .poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeGreaterThan(pausedAt);
    await expect(media).toHaveJSProperty('ended', true);
    await play.click();
    await expect(media).toHaveJSProperty('paused', false);
    await expect
      .poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeLessThan(pausedAt);
    expect(fixture.authorizations).toHaveLength(2);
    expectIsolated(fixture);
  });

  test(`轻量视频仅在手动切换后请求原画，保留进度（${width}）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const fixture = await installFixture(page, 'video', [], true);
    const projectPath = `/projects/${project.id}`;
    await Promise.all([
      page.waitForResponse(
        (response) =>
          response.ok() &&
          response.request().method() === 'GET' &&
          new URL(response.url()).pathname === `/v1${projectPath}/canvas`,
      ),
      page.goto(projectPath),
    ]);
    const node = page.locator('.react-flow__node[data-id="recovery-node"]');
    const reads = (kind: string) =>
      fixture.requests.filter((r) => r.method === 'GET' && r.path.endsWith('/' + kind));
    await expect(node.locator('video')).toHaveAttribute('poster', /^blob:/);
    expect(fixture.authorizations).toHaveLength(0);
    await node.getByRole('button', { name: '播放视频', exact: true }).click();
    await expectDecodedMedia(node.locator('video'), 'video');
    await node.hover();
    await openNodeMedia(node);
    const viewer = page.getByRole('dialog', { name: fixture.asset.name, exact: true });
    const video = viewer.locator('video');
    await expect(video).toHaveAttribute('src', /\/preview\?/);
    const position = await video.evaluate((el: HTMLVideoElement) => {
      el.pause();
      el.currentTime = el.duration / 2;
      return el.currentTime;
    });
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.seeking)).toBe(false);
    expect(reads('preview')).toHaveLength(1);
    expect(reads('content')).toHaveLength(0);
    const original = viewer.getByRole('button', { name: /原画/ }).first();
    await expect(original).toBeInViewport();
    await original.focus();
    await original.press('Enter');
    await expect(video).toHaveAttribute('src', /\/content\?/);
    await expectDecodedMedia(video, 'video');
    await expect
      .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
      .toBeCloseTo(position, 1);
    expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
    await viewer.getByRole('button', { name: '关闭预览', exact: true }).click();
    await expect(node.locator('video')).toHaveAttribute('src', /\/content\?/);
    const slider = node.getByRole('slider', { name: '视频播放进度' });
    await expect
      .poll(() => slider.evaluate((el: HTMLInputElement) => el.valueAsNumber))
      .toBeCloseTo(position, 1);
    await expect(node.getByRole('button', { name: '播放视频', exact: true })).toBeVisible();
    expect(fixture.authorizations.map((r) => r.body)).toEqual([
      { version: frozenVersion, playback: 'preview' },
      { version: frozenVersion },
    ]);
    expect(reads('content')).toHaveLength(1);
    expect(reads('preview')).toHaveLength(1);
    expect(new URL(reads('preview')[0]!.url).origin).toBe(directOrigin);
    expect(new URL(reads('content')[0]!.url).origin).toBe(directOrigin);
    expectIsolated(fixture);
  });
}

test.describe('触屏视频节点', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('窄节点可触控定位、展开和返回', async ({ page }, info) => {
    const fixture = await installFixture(page, 'video', [], true, 240);
    await page.goto(`/projects/${project.id}`);
    const node = page.locator('.react-flow__node[data-id="recovery-node"]');
    const media = node.locator('video');
    await node.getByRole('button', { name: '播放视频', exact: true }).tap();
    await expectDecodedMedia(media, 'video');
    await node.getByRole('button', { name: '暂停视频', exact: true }).tap();
    await expect(media).toHaveJSProperty('paused', true);
    const seek = node.getByRole('slider', { name: '视频播放进度' });
    const rect = (await seek.boundingBox())!;
    await page.touchscreen.tap(rect.x + rect.width * 0.6, rect.y + rect.height / 2);
    await expect
      .poll(() => media.evaluate((el: HTMLVideoElement) => el.currentTime / el.duration))
      .toBeCloseTo(0.6, 1);
    const bar = node.locator('.node-video-controls');
    expect(await bar.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await node.screenshot({ path: info.outputPath('touch-controls.png'), animations: 'disabled' });
    await expect(page.locator('.node-quick-editor:visible')).toHaveCount(0);
    await openNodeMedia(node, true);
    const viewer = page.getByRole('dialog', { name: fixture.asset.name, exact: true });
    await expect(bar).toHaveCount(0);
    await viewer.getByRole('button', { name: '关闭预览', exact: true }).tap();
    await expect(seek).toBeEnabled();
    await expect(page.locator('.node-quick-editor:visible')).toHaveCount(1);
    expect(fixture.authorizations).toHaveLength(1);
    expectIsolated(fixture);
  });
});

test('PC 视频签名失败后代理恢复，过期后弹窗复用缓冲并实际播放与定位，不撑大节点', async ({
  page,
}) => {
  const fixture = await installFixture(page, 'video', [1], true);
  await page.goto(`/projects/${project.id}`);
  const node = page.locator('.react-flow__node[data-id="recovery-node"]');
  await expect(node).toBeVisible({ timeout: 30_000 });
  const before = await nodeSize(node);
  const nodeMedia = node.locator('video');
  await expect(nodeMedia).toHaveAttribute('poster', /^blob:/);
  expect(fixture.authorizations).toHaveLength(0);
  await node.getByRole('button', { name: '播放视频', exact: true }).click();
  await expectDecodedMedia(nodeMedia, 'video');
  await expect
    .poll(() => nodeMedia.evaluate((element: HTMLVideoElement) => element.readyState))
    .toBeGreaterThanOrEqual(2);
  await expect(node.locator('.artifact-preview-loading')).toHaveCount(0);
  expect(fixture.authorizations.map(({ body }) => body)).toEqual([
    { version: frozenVersion, playback: 'preview' },
    { version: frozenVersion, mode: 'proxy', playback: 'preview' },
  ]);
  const nodeSrc = await nodeMedia.getAttribute('src');
  expect(nodeSrc).toMatch(/\/preview\?/);
  expect(nodeSrc).toContain('attempt=2');
  expect(new URL(nodeSrc!).origin).toBe(new URL(fixture.authorizations[1]!.url).origin);
  const failedDirect = fixture.requests.find(
    ({ path, status }) => path.endsWith('/preview') && status === 503,
  );
  expect(failedDirect).toBeDefined();
  expect(new URL(failedDirect!.url).origin).toBe(directOrigin);
  expect(
    fixture.requests.some(({ range, status, url }) => range && status === 206 && url === nodeSrc),
  ).toBe(true);
  expect(await nodeSize(node)).toEqual(before);
  await page.screenshot({
    path: test.info().outputPath('1440x900-video-node-recovered.png'),
    animations: 'disabled',
  });
  await page.clock.install();
  await page.clock.fastForward(65_000);
  await node.hover();
  await openNodeMedia(node);
  const viewer = page.getByRole('dialog', { name: fixture.asset.name, exact: true });
  await expect(viewer).toBeVisible();
  const media = viewer.locator('video');
  await expectDecodedMedia(media, 'video');
  expect(await media.getAttribute('src')).toBe(nodeSrc);
  expect(fixture.authorizations).toHaveLength(2);
  const pause = viewer.getByRole('button', { name: '暂停视频', exact: true });
  if (!(await pause.isVisible()))
    await viewer.getByRole('button', { name: '播放视频', exact: true }).first().click();
  await expect
    .poll(() => media.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(0);
  await pause.click();
  const target = await media.evaluate((element: HTMLVideoElement) => {
    element.currentTime = element.duration / 2;
    return element.duration / 2;
  });
  await expect
    .poll(() => media.evaluate((element: HTMLVideoElement) => element.seeking))
    .toBe(false);
  expect(await media.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(
    target,
    1,
  );
  await viewer.getByRole('button', { name: '播放视频', exact: true }).first().click();
  await expect
    .poll(() => media.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(target);
  await pause.click();
  await page.screenshot({
    path: test.info().outputPath('1440x900-video-dialog-playing-and-seek.png'),
    animations: 'disabled',
  });
  await viewer.getByRole('button', { name: '关闭预览', exact: true }).click();
  await expect(viewer).toBeHidden();
  expect(await nodeSize(node)).toEqual(before);
  expectIsolated(fixture);
});

for (const kind of ['video', 'audio'] as const) {
  test(`PC ${kind} 两次失败停止自动授权，手动重载重新授权同一版本`, async ({ page }) => {
    const fixture = await installFixture(page, kind, [1, 2]);
    await page.goto(`/projects/${project.id}`);
    const node = page.locator('.react-flow__node[data-id="recovery-node"]');
    await expect(node).toBeVisible({ timeout: 30_000 });
    const before = await nodeSize(node);
    if (kind === 'video') {
      await node.getByRole('button', { name: '播放视频', exact: true }).click();
    }
    await expect(node.getByRole('alert')).toContainText(
      kind === 'video' ? '视频加载失败' : '音频加载失败',
    );
    await expect(node.getByRole('button', { name: '重新加载', exact: true })).toBeVisible();
    await page.waitForTimeout(400);
    const preference = kind === 'video' ? { playback: 'preview' } : {};
    expect(fixture.authorizations.map(({ body }) => body)).toEqual([
      { version: frozenVersion, ...preference },
      { version: frozenVersion, mode: 'proxy', ...preference },
    ]);
    await node.getByRole('button', { name: '重新加载', exact: true }).click();
    const media = node.locator(kind);
    await expectDecodedMedia(media, kind);
    await expect(media).toHaveAttribute('src', /attempt=3/);
    expect(fixture.authorizations).toHaveLength(3);
    expect(await nodeSize(node)).toEqual(before);
    await expect(node.getByRole('alert')).toHaveCount(0);
    expectIsolated(fixture);
  });
}

test('PC 图片原图弹窗失败后重试重新授权，过期后关闭再开也刷新签名', async ({ page }) => {
  const fixture = await installFixture(page, 'image', [1, 2]);
  await page.goto(`/projects/${project.id}`);
  const node = page.locator('.react-flow__node[data-id="recovery-node"]');
  await expect(node).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => node.locator('img').evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
  const before = await nodeSize(node);
  await node.hover();
  await openNodeMedia(node);
  const viewer = page.getByRole('dialog', { name: fixture.asset.name, exact: true });
  await expect(viewer.getByRole('alert')).toContainText('图片加载失败');
  expect(
    fixture.requests.some(
      ({ method, url }) =>
        method === 'GET' &&
        new URL(url).pathname === fixture.asset.contentUrl &&
        !new URL(url).search,
    ),
  ).toBe(true);
  expect(fixture.authorizations.map(({ body }) => body)).toEqual([
    { version: frozenVersion },
    { version: frozenVersion, mode: 'proxy' },
  ]);
  await viewer.getByRole('button', { name: '重新加载预览', exact: true }).click();
  const image = viewer.getByRole('img', { name: fixture.asset.name, exact: true });
  await expect(image).toHaveAttribute('src', /attempt=3/);
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
  expect(fixture.authorizations).toHaveLength(3);
  await viewer.getByRole('button', { name: '关闭预览', exact: true }).click();
  await expect(viewer).toBeHidden();
  await page.locator('.react-flow__pane').click({ position: { x: 80, y: 280 } });
  await expect(page.locator('.node-quick-editor')).toBeHidden();
  await page.clock.install();
  await page.clock.fastForward(65_000);
  await node.hover();
  await openNodeMedia(node);
  await expect(image).toHaveAttribute('src', /attempt=4/);
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBeGreaterThan(0);
  expect(fixture.authorizations).toHaveLength(4);
  await page.screenshot({
    path: test.info().outputPath('1440x900-image-dialog-recovered.png'),
    animations: 'disabled',
  });
  await viewer.getByRole('button', { name: '关闭预览', exact: true }).click();
  expect(await nodeSize(node)).toEqual(before);
  expectIsolated(fixture);
});

test('PC 视频弹窗两次失败后，播放器手动重试重新授权而非复用失败地址', async ({ page }) => {
  const fixture = await installFixture(page, 'video', [1, 2]);
  await page.goto(`/projects/${project.id}`);
  const node = page.locator('.react-flow__node[data-id="recovery-node"]');
  await expect(node).toBeVisible({ timeout: 30_000 });
  await expect(node.locator('video')).toHaveAttribute('poster', /^blob:/);
  expect(fixture.authorizations).toHaveLength(0);
  const before = await nodeSize(node);
  await page.clock.install();
  await page.clock.fastForward(65_000);
  // 从画面上缘直接打开，避免先悬停中央播放键触发独立的预授权。
  await openNodeMedia(node);
  const viewer = page.getByRole('dialog', { name: fixture.asset.name, exact: true });
  await expect(viewer.getByRole('alert')).toContainText('视频加载失败');
  expect(fixture.authorizations).toHaveLength(2);
  expect(fixture.authorizations[1]!.body).toEqual({
    version: frozenVersion,
    mode: 'proxy',
    playback: 'preview',
  });
  await viewer.getByRole('button', { name: '重新加载预览', exact: true }).click();
  const media = viewer.locator('video');
  await expectDecodedMedia(media, 'video');
  await expect(media).toHaveAttribute('src', /attempt=3/);
  expect(fixture.authorizations).toHaveLength(3);
  await expect(viewer.getByRole('alert')).toHaveCount(0);
  const pause = viewer.getByRole('button', { name: '暂停视频', exact: true });
  if (!(await pause.isVisible()))
    await viewer.getByRole('button', { name: '播放视频', exact: true }).first().click();
  await expect
    .poll(() => media.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(0);
  await pause.click();
  await expect(viewer.locator('.media-preview-player-tools [role="status"]')).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath('1440x900-video-dialog-manual-retry.png'),
    animations: 'disabled',
  });
  await viewer.getByRole('button', { name: '关闭预览', exact: true }).click();
  expect(await nodeSize(node)).toEqual(before);
  expectIsolated(fixture);
});
