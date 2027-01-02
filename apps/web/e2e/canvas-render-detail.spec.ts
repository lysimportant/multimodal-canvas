import { expect, test } from '@playwright/test';
import {
  assetId,
  contentUrl,
  installFixture,
  inspectDownload,
  project,
  settleFrames,
} from './image-thumbnail-cache.helpers';
import { openNodeMedia } from './node-media.helpers';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
  });
});

/** 只使用独立本地夹具，禁止访问真实 8080 项目或执行生成。 */
test('大画布按需内容保留端口、原图与下载，拖动后保存撤销正确', async ({
  page,
  baseURL,
}, testInfo) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1600, height: 900 });
  const fixture = await installFixture(page, baseURL, {
    nodes: 180,
    imageNodes: 180,
    withEdges: true,
    nativeDownloads: true,
    positions: true,
  });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${fixture.pageOrigin}/projects/${project.id}`);
  await expect(page.locator('.react-flow__node')).toHaveCount(180, { timeout: 90_000 });
  const controls = page.getByTestId('rf__controls');
  await controls.getByRole('button', { name: '自动适配缩放', exact: true }).click();
  await expect(page.locator('[data-render-detail="compact"]')).not.toHaveCount(0);
  await expect(page.locator('.react-flow__edge')).toHaveCount(173);
  const handles = await page.locator('.react-flow__handle').count();
  const readZoom = () =>
    page
      .locator('.react-flow__viewport')
      .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a);
  for (let step = 0; step < 20; step++) {
    const zoom = await readZoom();
    if (zoom >= 0.85) break;
    await controls.getByRole('button', { name: '放大画布', exact: true }).click();
    await expect.poll(readZoom).toBeGreaterThan(zoom * 1.18);
  }
  await expect(page.locator('[data-render-detail="offscreen"]')).not.toHaveCount(0);
  expect(await page.locator('.react-flow__node img').count()).toBeLessThan(80);
  await expect(page.locator('.react-flow__handle')).toHaveCount(handles);
  await expect(page.locator('.react-flow__edge')).toHaveCount(173);
  const id = await page.locator('.react-flow__node').evaluateAll((nodes) => {
    const visible = nodes.find((node) => {
      const rect = node.getBoundingClientRect();
      return (
        !['thumb-node-44', 'thumb-node-45'].includes((node as HTMLElement).dataset.id ?? '') &&
        rect.left > 350 &&
        rect.right < 1400 &&
        rect.top > 230 &&
        rect.bottom < 700
      );
    });
    if (!visible) throw new Error('夹具没有可交互的固定版本节点');
    return (visible as HTMLElement).dataset.id!;
  });
  const node = page.locator(`.react-flow__node[data-id="${id}"]`);
  await node.hover();
  // 桌面端大画布仅在选中节点或焦点进入节点后挂载操作栏。
  await node.getByRole('button', { name: /^编辑节点名称/ }).focus();
  await expect(node.locator('.flow-node-floating-controls')).toBeVisible();
  const image = node.locator('.flow-node-preview img');
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth))
    .toBe(640);
  const before = fixture.canvas().nodes.find((item) => item.id === id)!;
  // 默认仅聚焦的连线有动画。拖动节点会卸载相邻边，另选一条静止边验证动画暂停和恢复。
  const stationaryEdge = fixture
    .canvas()
    .edges.find((edge) => edge.sourceNodeId !== id && edge.targetNodeId !== id)!;
  const stationary = page.locator(`.react-flow__edge[data-id="${stationaryEdge.id}"]`);
  await stationary.dispatchEvent('click');
  const effect = stationary.locator('.canvas-edge-effect-meteor');
  await expect(effect).toHaveCSS('visibility', 'visible');
  const bounds = (await node.boundingBox())!;
  await page.mouse.move(bounds.x + 15, bounds.y + 15);
  await page.keyboard.down('Shift');
  await page.mouse.down();
  await page.mouse.move(bounds.x + 75, bounds.y + 35, { steps: 12 });
  expect(await page.locator('.react-flow__edge').count()).toBeLessThan(173);
  await expect(page.getByRole('region', { name: '工作流画布' })).toHaveClass(/is-node-dragging/);
  await expect(effect).toHaveCSS('animation-play-state', 'paused');
  await expect(effect).toHaveCSS('visibility', 'hidden');
  await expect(effect).toHaveCSS('filter', 'none');
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(page.locator('.react-flow__edge')).toHaveCount(173);
  await expect(page.getByRole('region', { name: '工作流画布' })).not.toHaveClass(
    /is-node-dragging/,
  );
  await expect(effect).toHaveCSS('animation-play-state', 'running');
  await expect(effect).toHaveCSS('visibility', 'visible');
  await page.keyboard.press('Control+s');
  await expect
    .poll(() => fixture.canvas().nodes.find((item) => item.id === id)!.position.x)
    .not.toBe(before.position.x);
  expect(fixture.canvas().edges).toHaveLength(173);
  const moved = fixture.canvas().nodes.find((item) => item.id === id)!.position;
  expect(fixture.positionWrites).toEqual([{ revision: 1, positions: [{ id, ...moved }] }]);
  expect(fixture.canvas().edges.every((edge) => !('hidden' in edge))).toBe(true);
  expect(fixture.canvas().nodes.find((item) => item.id === id)).toMatchObject({
    width: 220,
    height: 160,
  });
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+s');
  await expect
    .poll(() => fixture.canvas().nodes.find((item) => item.id === id)!.position)
    .toEqual(before.position);
  expect(fixture.positionWrites).toEqual([
    { revision: 1, positions: [{ id, ...moved }] },
    { revision: 2, positions: [{ id, ...before.position }] },
  ]);
  await page.keyboard.press('Control+Shift+z');
  await page.keyboard.press('Control+s');
  await expect
    .poll(() => fixture.canvas().nodes.find((item) => item.id === id)!.position)
    .toEqual(moved);
  expect(fixture.positionWrites).toEqual([
    { revision: 1, positions: [{ id, ...moved }] },
    { revision: 2, positions: [{ id, ...before.position }] },
    { revision: 3, positions: [{ id, ...moved }] },
  ]);
  expect(fixture.counts().canvasWrites).toBe(0);
  // 先在卡片角落选中节点，再单击画面，避免把同一位置的连续点击识别为画布双击。
  await node.click({ position: { x: 15, y: 15 } });
  const preview = node.getByRole('button', { name: `预览图片：${before.data.label}`, exact: true });
  await expect(preview).toBeVisible();
  const originals = () => fixture.requests.filter((request) => request.kind === 'original');
  const grants = () => fixture.requests.filter((request) => request.kind === 'sign');
  expect(originals()).toEqual([]);
  expect(grants()).toEqual([]);
  await openNodeMedia(node);
  const dialog = page.getByRole('dialog', { name: before.data.label, exact: true });
  await expect(dialog).toBeVisible();
  const original = dialog.locator('.artifact-preview-image-content > img');
  await expect(original).toHaveJSProperty('naturalWidth', 3840);
  await expect(original).toHaveJSProperty('naturalHeight', 2160);
  const asset = before.data.assetId!;
  const originalRequest = {
    assetId: asset,
    version: 1,
    path: `/v1/assets/${asset}/versions/1/content`,
  };
  const previewRequest = expect.objectContaining({
    ...originalRequest,
    cookie: true,
    signed: false,
  });
  expect(originals()).toEqual([previewRequest]);
  expect(grants()).toEqual([]);
  const downloadName = `${before.data.label}.png`;
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: '下载原文件' }).click();
  await inspectDownload(await downloadPromise, fixture.images[0]!.original, downloadName, {
    width: 3840,
    height: 2160,
  });
  expect(originals()).toEqual([
    previewRequest,
    expect.objectContaining({ ...originalRequest, signed: true }),
  ]);
  expect(grants()).toEqual([
    expect.objectContaining({
      assetId: asset,
      path: `/v1/assets/${asset}/access-url`,
      version: 1,
      cookie: true,
      signed: false,
      authorization: { version: 1, disposition: 'attachment', filename: downloadName },
    }),
  ]);
  await dialog.getByRole('button', { name: '关闭预览' }).click();
  await expect(dialog).toBeHidden();
  await preview.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(original).toHaveJSProperty('naturalWidth', 3840);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await settleFrames(page);
  await page.screenshot({ path: testInfo.outputPath('large-canvas-normal.png') });
  expect(errors).toEqual([]);
  expect(fixture.errors).toEqual([]);
  expect(fixture.counts().blockedRequests).toBe(0);
});

test('千节点长提示词画布松手自动保存单个坐标，刷新后位置和连线保留', async ({ page, baseURL }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1600, height: 900 });
  const fixture = await installFixture(page, baseURL, {
    nodes: 1033,
    imageNodes: 1033,
    withEdges: true,
    positions: true,
    prompt: 'Synthetic input. '.repeat(240),
  });
  await page.addInitScript((projectId) => {
    const viewportKey = JSON.stringify(['thumbnail-fixture-user', projectId]);
    localStorage.setItem(
      `multimodal-canvas:viewport:${viewportKey}`,
      JSON.stringify({ x: 0, y: 0, zoom: 1 }),
    );
  }, project.id);
  await page.goto(`/projects/${project.id}`);
  const id = 'thumb-node-16';
  const node = page.locator(`.react-flow__node[data-id="${id}"]`);
  await expect(node).toBeVisible({ timeout: 30_000 });
  await settleFrames(page);
  const before = (await node.boundingBox())!;
  const initial = fixture.canvas();
  expect(Buffer.byteLength(JSON.stringify(initial))).toBeGreaterThan(4 * 1024 * 1024);
  const original = initial.nodes.find((item) => item.id === id)!;
  await page.mouse.move(before.x + 15, before.y + 15);
  await page.keyboard.down('Shift');
  await page.mouse.down();
  await page.mouse.move(before.x + 75, before.y + 35, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect.poll(() => fixture.positionWrites.length).toBe(1);
  const moved = fixture.canvas().nodes.find((item) => item.id === id)!;
  expect(moved.position.x).not.toBe(original.position.x);
  expect(fixture.positionWrites).toEqual([{ revision: 1, positions: [{ id, ...moved.position }] }]);
  await expect(page.getByRole('status', { name: '已保存到项目' })).toBeVisible();
  await page.reload();
  await expect(node).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(async () => (await node.boundingBox())!.x)
    .toBeCloseTo(before.x + moved.position.x - original.position.x, 0);
  const restored = fixture.canvas();
  expect(restored.nodes).toHaveLength(1033);
  expect(restored.edges).toEqual(initial.edges);
  expect(restored.nodes.find((item) => item.id === id)?.data).toEqual(original.data);
  expect(fixture.positionWrites).toHaveLength(1);
  expect(fixture.counts()).toEqual({ canvasWrites: 0, blockedRequests: 0 });
  expect(fixture.errors).toEqual([]);
});

test('资源栏多选永久删除跨过大画布阈值时保留未删预览', async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1600, height: 900 });
  const fixture = await installFixture(page, baseURL, { nodes: 148, imageNodes: 148 });
  await page.addInitScript((projectId) => {
    const viewportKey = JSON.stringify(['thumbnail-fixture-user', projectId]);
    localStorage.setItem(
      `multimodal-canvas:viewport:${viewportKey}`,
      JSON.stringify({ x: 0, y: 0, zoom: 1 }),
    );
  }, project.id);

  const selected = Array.from({ length: 50 }, (_, index) => index).filter((index) => index !== 2);
  const deletedIds = selected.map((index) => assetId(index));
  const deletedNodeIds = new Set(selected.map((index) => `thumb-node-${index}`));
  const expectedNodeIds = fixture
    .canvas()
    .nodes.map(({ id }) => id)
    .filter((id) => !deletedNodeIds.has(id));
  const assets = Array.from({ length: 99 }, (_, index) => ({
    id: assetId(index),
    name: `素材 ${String(index).padStart(2, '0')}`,
    mediaType: 'image',
    mimeType: 'image/png',
    sizeBytes: fixture.images[0]!.original.byteLength,
    status: 'ready',
    latestVersion: 1,
    contentUrl: contentUrl(index),
    tags: [],
  }));
  let releaseDeletion!: () => void;
  const deletionGate = new Promise<void>((resolve) => {
    releaseDeletion = resolve;
  });
  let releasePage!: () => void;
  const pageGate = new Promise<void>((resolve) => {
    releasePage = resolve;
  });
  const deleteRequests: unknown[] = [];
  const reloadedPages: number[] = [];
  let deleteConfirmed = false;
  const allowedOrigins = new Set([
    new URL(baseURL!).origin,
    new URL(process.env.VITE_API_BASE_URL ?? 'http://localhost:3000').origin,
  ]);
  await page.route(
    (url) =>
      allowedOrigins.has(url.origin) &&
      ['/v1/assets', '/v1/assets/batch-delete'].includes(url.pathname),
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'POST' && url.pathname === '/v1/assets/batch-delete') {
        deleteRequests.push(request.postDataJSON());
        await deletionGate;
        deleteConfirmed = true;
        return route.fulfill({ json: { deletedAssetIds: deletedIds, missingAssetIds: [] } });
      }
      if (request.method() !== 'GET' || url.pathname !== '/v1/assets') return route.fallback();

      const pageNumber = Number(url.searchParams.get('page'));
      const pageSize = 50;
      const catalog = deleteConfirmed
        ? assets.filter(({ id }) => !deletedIds.includes(id))
        : assets;
      if (deleteConfirmed) {
        reloadedPages.push(pageNumber);
        await pageGate;
      }
      return route.fulfill({
        json: {
          assets: catalog.slice((pageNumber - 1) * pageSize, pageNumber * pageSize),
          total: catalog.length,
          page: pageNumber,
          pageSize,
        },
      });
    },
  );

  try {
    await page.goto(`/projects/${project.id}`);
    const nodes = page.locator('.react-flow__node');
    const cards = page.locator('.asset-card');
    const assetCard = (name: string) =>
      cards.filter({ has: page.locator(`[aria-label="预览 ${name}"]`) });
    const retainedCard = assetCard('素材 02');
    const retainedCardImage = retainedCard.locator('img');
    const retainedNodeImage = page.locator(
      '.react-flow__node[data-id="thumb-node-2"] .flow-node-preview img',
    );
    const offscreenNode = page.locator('[data-id="thumb-node-100"] .flow-asset-node');
    await expect(nodes).toHaveCount(148, { timeout: 90_000 });
    const expand = page.getByRole('button', { name: '展开资源栏', exact: true });
    if (await expand.isVisible()) await expand.click();
    await expect(cards).toHaveCount(50);
    await expect(retainedCardImage).toBeInViewport();
    await expect(retainedNodeImage).toBeInViewport();
    await expect(offscreenNode).toHaveAttribute('data-render-detail', 'offscreen');
    const retainedCardBefore = await retainedCard.elementHandle();
    const retainedCardImageBefore = await retainedCardImage.elementHandle();
    const retainedNodeImageBefore = await retainedNodeImage.elementHandle();
    const expectRetainedPreviews = async () => {
      for (const [locator, before] of [
        [retainedCard, retainedCardBefore],
        [retainedCardImage, retainedCardImageBefore],
        [retainedNodeImage, retainedNodeImageBefore],
      ] as const) {
        expect(await locator.evaluate((element, original) => element === original, before)).toBe(
          true,
        );
      }
    };

    await page.getByRole('checkbox', { name: '全选本页资源', exact: true }).check();
    await page.getByRole('checkbox', { name: '选择 素材 02', exact: true }).uncheck();
    await page.getByRole('button', { name: '永久删除所选（49）', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '永久删除所选资源' });
    const writesBefore = fixture.counts().canvasWrites;
    await confirm.getByRole('button', { name: '永久删除 49 项', exact: true }).click();
    await expect.poll(() => deleteRequests).toEqual([{ assetIds: deletedIds }]);
    await settleFrames(page);
    await expect(confirm).toBeVisible();
    await expect(nodes).toHaveCount(148);
    await expect(assetCard('素材 00')).toBeAttached();
    await expect(assetCard('素材 01')).toBeAttached();
    expect(fixture.counts().canvasWrites).toBe(writesBefore);

    releaseDeletion();
    await expect.poll(() => reloadedPages).toEqual([1]);
    await expect(nodes).toHaveCount(99);
    await expect(confirm).not.toBeVisible();
    await expect(cards).toHaveCount(1);
    await expect(assetCard('素材 00')).toHaveCount(0);
    await expect(assetCard('素材 01')).toHaveCount(0);
    await expect(assetCard('素材 50')).toHaveCount(0);
    await expect(offscreenNode).toHaveAttribute('data-render-detail', 'offscreen');
    await expect(offscreenNode.locator('img')).toHaveCount(0);
    await expectRetainedPreviews();

    releasePage();
    await expect(cards).toHaveCount(50);
    await expect(assetCard('素材 50')).toBeAttached();
    await expect(assetCard('素材 51')).toBeAttached();
    await expectRetainedPreviews();
    await expect.poll(() => fixture.canvas().nodes.map(({ id }) => id)).toEqual(expectedNodeIds);
    expect(fixture.counts().canvasWrites).toBe(writesBefore + 1);
    expect(deleteRequests).toHaveLength(1);
    expect(reloadedPages).toEqual([1]);
    expect(fixture.errors).toEqual([]);
    expect(fixture.counts().blockedRequests).toBe(0);
  } finally {
    releaseDeletion();
    releasePage();
  }
});
