import { expect, test, type Locator, type Page } from '@playwright/test';
import type { CanvasDocument } from '@multimodal-canvas/domain';
import { assetId, installFixture, project } from './image-thumbnail-cache.helpers';

test.use({ serviceWorkers: 'block' });

for (const width of [1440, 390]) {
  test(`资源慢加载仅显示图标和文字，完成后节点尺寸不变（${width}）`, async ({
    page,
    baseURL,
  }, info) => {
    await page.setViewportSize({ width, height: 860 });
    const fixture = await installFixture(page, baseURL, {
      nodes: 1,
      imageNodes: 0,
      sidebarImages: 0,
    });
    const canvas = fixture.canvas();
    const contentUrl = '/v1/assets/slow-text/versions/1/content';
    Object.assign(canvas.nodes[0]!.data, {
      mode: 'source',
      label: '文字资料',
      assetId: 'slow-text',
      mimeType: 'text/plain',
      contentUrl,
    });
    await page.addInitScript(() => {
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
      localStorage.setItem('multimodal-canvas:resource-panel-collapsed', 'true');
      localStorage.setItem('multimodal-canvas:resource-panel-drawer-version', '1');
    });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/v1/**', async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (req.method() !== 'GET' || !['localhost', '127.0.0.1'].includes(url.hostname))
        return route.fallback();
      if (url.pathname === `/v1/projects/${project.id}/canvas`)
        return route.fulfill({ json: { canvas } });
      if (url.pathname !== contentUrl) return route.fallback();
      await pending;
      await route.fulfill({ contentType: 'text/plain; charset=utf-8', body: '文字读取完成' });
    });
    const node = page.locator('.react-flow__node[data-id="thumb-node-0"]');
    const loading = node.locator('.artifact-preview-text-pending');
    const spinner = loading.locator('svg.spin');
    try {
      await page.goto(`/projects/${project.id}`);
      await expect(loading).toHaveText('正在读取文字结果…');
      await expect(spinner).toBeVisible();
      await expect(spinner).toHaveCSS('animation-name', 'spin');
      expect(
        await loading.evaluate((el) =>
          ['::before', '::after'].map((pseudo) => getComputedStyle(el, pseudo).content),
        ),
      ).toEqual(['none', 'none']);
      await node.screenshot({ path: info.outputPath('loading.png') });
      const before = await node.boundingBox();
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(spinner).toHaveCSS('animation-name', 'none');
      await expect(spinner).toBeVisible();
      release();
      await expect(node.getByText('文字读取完成', { exact: true })).toBeVisible();
      await expect(loading).toHaveCount(0);
      expect(await node.boundingBox()).toEqual(before);
      expect(fixture.counts()).toEqual({ canvasWrites: 0, blockedRequests: 0 });
      expect(fixture.errors).toEqual([]);
    } finally {
      release();
    }
  });
}

/** 检查 Chromium 实际合成的像素，避免只验证仍挂载的空媒体外框。 */
async function countPaintedPixels(media: Locator, color: 'magenta' | 'green') {
  const page = media.page();
  const pane = await page.locator('.react-flow__pane').boundingBox();
  const box = await media.boundingBox();
  if (!pane || !box) return 0;
  const viewport = page.viewportSize()!;
  const x = Math.max(0, Math.ceil(Math.max(box.x, pane.x)));
  const y = Math.max(0, Math.ceil(Math.max(box.y, pane.y)));
  const right = Math.floor(Math.min(box.x + box.width, pane.x + pane.width, viewport.width));
  const bottom = Math.floor(Math.min(box.y + box.height, pane.y + pane.height, viewport.height));
  if (right <= x || bottom <= y) return 0;
  const screenshot = await page.screenshot({
    clip: { x, y, width: right - x, height: bottom - y },
    scale: 'css',
  });
  return page.evaluate(
    async ({ encoded, color }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${encoded}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(image, 0, 0);
      const bytes = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let count = 0;
      for (let i = 0; i < bytes.length; i += 4) {
        const [r, g, b] = [bytes[i], bytes[i + 1], bytes[i + 2]];
        if (color === 'magenta' ? r > 205 && g < 45 && b > 145 : r < 50 && g > 200 && b < 80)
          count++;
      }
      return count;
    },
    { encoded: screenshot.toString('base64'), color },
  );
}

async function canvasBlankPoint(page: Page, dx = 0, dy = 0) {
  const pane = page.locator('.react-flow__pane');
  return pane.evaluate(
    (element, { dx, dy }) => {
      const box = element.getBoundingClientRect();
      const left = Math.max(box.left, 0);
      const right = Math.min(box.right, window.innerWidth);
      for (const vertical of [0.28, 0.42, 0.66, 0.76]) {
        for (const horizontal of [0.4, 0.32, 0.24, 0.16, 0.5, 0.6, 0.7, 0.8]) {
          const x = left + (right - left) * horizontal;
          const y = box.top + box.height * vertical;
          if (x + dx <= left || x + dx >= right || y + dy <= box.top || y + dy >= box.bottom)
            continue;
          if (document.elementFromPoint(x, y) === element) return { x, y };
        }
      }
      throw new Error('找不到可平移至目标位置的画布留白');
    },
    { dx, dy },
  );
}

async function pan(page: Page, dx: number, dy = 0) {
  const start = await canvasBlankPoint(page, dx, dy);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down({ button: 'middle' });
  try {
    await page.mouse.move(start.x + dx, start.y + dy, { steps: 8 });
  } finally {
    await page.mouse.up({ button: 'middle' });
  }
}

for (const percent of [38, 76]) {
  test(`${percent}% 超宽视频与竖图在缩放和切换背景后仍绘制，视频半露时封面与请求保持稳定`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const fixture = await installFixture(page, baseURL, {
      nodes: 0,
      imageNodes: 0,
      sidebarImages: 0,
    });
    const imageId = assetId(0);
    const videoId = assetId(1);
    const assets = [
      { id: imageId, mediaType: 'image' as const, width: 120, height: 960, color: '#f010cf' },
      { id: videoId, mediaType: 'video' as const, width: 960, height: 120, color: '#12ed37' },
    ];
    const canvas: CanvasDocument = {
      revision: 1,
      nodes: assets.map((asset, index) => ({
        id: asset.mediaType,
        type: asset.mediaType,
        position: { x: 250 + index * 365, y: 210 },
        width: 320,
        height: 320,
        data: {
          label: `合成 ${asset.mediaType}`,
          mediaType: asset.mediaType,
          mode: 'source',
          assetId: asset.id,
          mimeType: asset.mediaType === 'image' ? 'image/png' : 'video/mp4',
          contentUrl: `/v1/assets/${asset.id}/versions/1/content`,
        },
      })),
      edges: [],
    };
    const encoded = await page.evaluate(
      (fixtures) =>
        fixtures.map(({ width, height, color }) => {
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d')!;
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, width, height);
          return canvas.toDataURL('image/png').split(',')[1]!;
        }),
      assets,
    );
    await page.addInitScript(
      ({ projectId, zoom }) => {
        localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
        localStorage.setItem('multimodal-canvas:resource-panel-collapsed', 'true');
        localStorage.setItem('multimodal-canvas:resource-panel-drawer-version', '1');
        localStorage.setItem(
          'multimodal-canvas:viewport:' + JSON.stringify(['thumbnail-fixture-user', projectId]),
          JSON.stringify({ x: 720 - 590 * zoom, y: 420 - 370 * zoom, zoom }),
        );
      },
      { projectId: project.id, zoom: percent / 100 },
    );
    const apiOrigins = new Set([
      new URL(baseURL!).origin,
      new URL(process.env.VITE_API_BASE_URL ?? 'http://localhost:3000').origin,
    ]);
    const reads = { image: 0, video: 0 };
    await page.route('**/v1/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (!apiOrigins.has(url.origin) || request.method() !== 'GET') return route.fallback();
      if (url.pathname === `/v1/projects/${project.id}/canvas`)
        return route.fulfill({ json: { canvas } });
      const index =
        url.pathname === `/v1/assets/${imageId}/versions/1/derivatives/thumbnail` && !url.search
          ? 0
          : url.pathname === `/v1/assets/${videoId}/derivatives/poster` &&
              url.search === '?version=1'
            ? 1
            : -1;
      if (index < 0) return route.fallback();
      const { width, height, mediaType } = assets[index]!;
      reads[mediaType]++;
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(encoded[index]!, 'base64'),
        headers: { 'x-original-width': String(width), 'x-original-height': String(height) },
      });
    });

    await page.goto(`/projects/${project.id}`);
    const image = page.locator('.react-flow__node[data-id="image"] .flow-node-preview img');
    const video = page.locator('.react-flow__node[data-id="video"] .flow-node-preview video');
    await expect(image).toHaveJSProperty('naturalHeight', 960);
    await expect(video).toHaveAttribute('poster', /^blob:/);
    const videoElement = (await video.elementHandle())!;
    const poster = (await video.getAttribute('poster'))!;
    const imageSrc = (await image.getAttribute('src'))!;
    // 命中浏览器缓存也可能闪烁，记录拖动期间的短暂卸载，不能只看最终地址和网络请求数。
    const changes = await video.evaluateHandle((element) => {
      let count = 0;
      const observer = new MutationObserver((records) => {
        count += records.length;
      });
      observer.observe(element, { attributeFilter: ['poster', 'src'] });
      return () => {
        observer.disconnect();
        return count;
      };
    });
    const expectMedia = async () => {
      await expect.poll(() => countPaintedPixels(image, 'magenta')).toBeGreaterThan(150);
      await expect.poll(() => countPaintedPixels(video, 'green')).toBeGreaterThan(150);
      await expect(image).toHaveAttribute('src', imageSrc);
      await expect(video).toHaveAttribute('poster', poster);
      expect(await video.evaluate((element, original) => element === original, videoElement)).toBe(
        true,
      );
    };
    await expectMedia();

    const appearance = page.getByRole('dialog', { name: '主题、画布背景与连接线' });
    const open = page
      .locator('.app-shell > .topbar')
      .getByRole('button', { name: '外观', exact: true });
    const zoom = page.locator('.canvas-zoom-badge');
    await expect(zoom).toHaveText(percent + '%');
    const controls = page.getByTestId('rf__controls');
    for (const [background, zoomAction] of [
      ['空白', '放大画布'],
      ['点', '缩小画布'],
    ] as const) {
      await open.click();
      if (background === '空白') {
        await appearance.getByRole('button', { name: '深色', exact: true }).click();
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      }
      await appearance.getByRole('tab', { name: '背景', exact: true }).click();
      await appearance.getByRole('button', { name: background, exact: true }).click();
      const blank = await canvasBlankPoint(page);
      await page.mouse.click(blank.x, blank.y);
      await expect(appearance).toBeHidden();
      const pattern = page.locator('.react-flow__background-pattern.dots');
      await expect(pattern).toHaveCount(background === '空白' ? 0 : 1);
      await expectMedia();
      const oldZoom = await zoom.innerText();
      await controls.getByRole('button', { name: zoomAction, exact: true }).press('Enter');
      await expect(zoom).not.toHaveText(oldZoom);
      await expectMedia();
    }

    const paneBox = (await page.locator('.react-flow__pane').boundingBox())!;
    const paneRight = Math.min(paneBox.x + paneBox.width, page.viewportSize()!.width);
    const videoBox = (await video.boundingBox())!;
    const baseline = { ...reads };
    const dx = paneRight - (videoBox.x + videoBox.width / 2);
    await pan(page, dx);
    const visiblePortion = async () => {
      const box = (await video.boundingBox())!;
      return (paneRight - box.x) / box.width;
    };
    await expect.poll(visiblePortion).toBeLessThan(0.65);
    await expect.poll(visiblePortion).toBeGreaterThan(0.35);
    for (const delta of [0, -16, 24, -8]) {
      if (delta) await pan(page, delta);
      await expect.poll(() => countPaintedPixels(video, 'green')).toBeGreaterThan(150);
      await expect(video).toHaveAttribute('poster', poster);
      await expect(video).not.toHaveAttribute('src');
      expect(await video.evaluate((element, original) => element === original, videoElement)).toBe(
        true,
      );
      expect(reads).toEqual(baseline);
    }
    // 当宽屏封面刚好缩入节点内的留白时，节点仍有近一半可见，不能卸载封面再反复测量。
    const paneBottom = Math.min(paneBox.y + paneBox.height, page.viewportSize()!.height);
    const dy = paneBottom - videoBox.y - videoBox.height / 2;
    await pan(page, -dx, dy);
    await expect
      .poll(async () => {
        const box = (await video.boundingBox())!;
        return Math.abs(paneBottom - box.y - box.height / 2);
      })
      .toBeLessThan(2);
    await expect.poll(() => countPaintedPixels(image, 'magenta')).toBeGreaterThan(150);
    await expect(image).toHaveAttribute('src', imageSrc);
    for (const offset of [videoBox.height * 0.7, -videoBox.height * 0.7, -dy]) {
      await pan(page, 0, offset);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await expect(video).toHaveAttribute('poster', poster);
      await expect(video).not.toHaveAttribute('src');
      expect(reads).toEqual(baseline);
    }
    await expectMedia();
    expect(await changes.evaluate((finish) => finish())).toBe(0);
    expect(baseline).toEqual({ image: 1, video: 1 });
    expect(fixture.requests).toEqual([]);
    expect(fixture.counts()).toEqual({ canvasWrites: 0, blockedRequests: 0 });
    expect(fixture.errors).toEqual([]);
  });
}
