import { expect, test } from '@playwright/test';
import { installFixture, project, settleFrames } from './image-thumbnail-cache.helpers';

/** 整理、保存和刷新只写合成画布；所有生成请求由夹具拒绝，不接触真实项目。 */
for (const { name, withEdges, expectedRows } of [
  {
    name: '无连线节点按五列网格排列',
    withEdges: false,
    expectedRows: [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 1].map((size, row) =>
      Array.from({ length: size }, (_, column) => row * 5 + column),
    ),
  },
  {
    name: '七条连接链各自按依赖层级从左到右排列',
    withEdges: true,
    expectedRows: [9, 9, 9, 9, 9, 8, 8].map((size, component) =>
      Array.from({ length: size }, (_, depth) => component + depth * 7),
    ),
  },
]) {
  test(
    '整理61个节点：' + name + '，保留尺寸连线并支持撤销重做和刷新',
    async ({ page, baseURL }, testInfo) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width: 1600, height: 900 });
      const fixture = await installFixture(page, baseURL, {
        nodes: 61,
        imageNodes: 61,
        withEdges,
      });
      const original = fixture.canvas();
      expect(original.edges).toHaveLength(withEdges ? 54 : 0);
      // 夹具每隔七个节点连接一次：每条链按依赖深度从左到右，后一条链在下方另起区块。
      const positionsById = new Map(
        expectedRows.flatMap((members, row) =>
          members.map(
            (index, column) =>
              ['thumb-node-' + index, { x: 90 + column * 280, y: 110 + row * 240 }] as const,
          ),
        ),
      );
      const positions = original.nodes.map((node) => positionsById.get(node.id)!);
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.addInitScript(() => {
        localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
      });
      await page.goto('/projects/' + project.id);
      await expect(page.locator('.react-flow__node')).toHaveCount(61, { timeout: 60_000 });
      const tools = page.getByRole('button', { name: '节点工具', exact: true });
      const arrange = page.getByRole('button', { name: '整理画布节点', exact: true });
      const checkArrange = async (button: typeof arrange) => {
        await expect(button).toBeVisible();
        await expect(button).toBeEnabled();
        await expect(button).toHaveAttribute('title', /每行最多 5 个/);
        await expect(button).toHaveAttribute('title', /相连节点按层级排列/);
      };
      await tools.hover();
      await checkArrange(arrange);
      await arrange.click();
      await expect
        .poll(() => fixture.canvas().nodes.map((node) => node.position))
        .toEqual(positions);
      const arranged = fixture.canvas();
      const rows = new Map<number, string[]>();
      for (const node of arranged.nodes) {
        const members = rows.get(node.position.y) ?? [];
        members.push(node.id);
        rows.set(node.position.y, members);
      }
      expect([...rows.entries()].sort(([left], [right]) => left - right)).toEqual(
        expectedRows.map((members, row) => [
          110 + row * 240,
          members.map((index) => 'thumb-node-' + index),
        ]),
      );
      expect(arranged.nodes.map(({ position: _position, ...node }) => node)).toEqual(
        original.nodes.map(({ position: _position, ...node }) => node),
      );
      expect(arranged.edges).toEqual(original.edges);
      expect(arranged.groups ?? []).toEqual(original.groups ?? []);
      await expect(page.locator('.react-flow__node').first()).toHaveCSS('width', '220px');
      await expect(page.locator('.react-flow__node').first()).toHaveCSS('height', '160px');
      const writes = fixture.counts().canvasWrites;
      // 第二个整理入口在手机画布菜单，跨断点重复操作也不应写入或产生撤销步骤。
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('button', { name: '打开画布菜单', exact: true }).click();
      const topArrange = page.getByRole('button', { name: '整理节点', exact: true });
      await checkArrange(topArrange);
      await topArrange.click();
      await settleFrames(page);
      expect(fixture.canvas().nodes).toEqual(arranged.nodes);
      expect(fixture.counts().canvasWrites).toBe(writes);
      await page.setViewportSize({ width: 1600, height: 900 });
      await tools.hover();
      const undo = page.getByRole('button', { name: '画布撤销', exact: true });
      await undo.click();
      await expect.poll(() => fixture.canvas().nodes).toEqual(original.nodes);
      expect(fixture.canvas().edges).toEqual(original.edges);
      expect(fixture.canvas().groups ?? []).toEqual(original.groups ?? []);
      await tools.hover();
      await expect(undo).toBeDisabled();
      await page.getByRole('button', { name: '画布重做', exact: true }).click();
      await expect.poll(() => fixture.canvas().nodes).toEqual(arranged.nodes);
      expect(fixture.canvas().edges).toEqual(original.edges);
      expect(fixture.counts().canvasWrites).toBe(writes + 2);
      await page.reload();
      await expect(page.locator('.react-flow__node')).toHaveCount(61, { timeout: 60_000 });
      for (const index of [0, 4, 5, 10, 30, 60]) {
        const position = positions[index]!;
        await expect(
          page.locator('.react-flow__node[data-id="thumb-node-' + index + '"]'),
        ).toHaveCSS('transform', 'matrix(1, 0, 0, 1, ' + position.x + ', ' + position.y + ')');
      }
      expect(fixture.canvas().nodes).toEqual(arranged.nodes);
      expect(fixture.canvas().edges).toEqual(original.edges);
      expect(fixture.canvas().groups ?? []).toEqual(original.groups ?? []);
      await page.screenshot({ path: testInfo.outputPath('canvas-auto-arrange.png') });
      expect(fixture.counts().blockedRequests).toBe(0);
      expect(fixture.errors).toEqual([]);
      expect(errors).toEqual([]);
    },
  );
}

test.describe('手机画布菜单', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('无需鼠标悬停，直接轻触整理节点并保存一次', async ({ page, baseURL }) => {
    const fixture = await installFixture(page, baseURL, {
      nodes: 3,
      imageNodes: 0,
      sidebarImages: 0,
    });
    await page.addInitScript(() => {
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
    });
    await page.goto('/projects/' + project.id);
    await expect(page.locator('.react-flow__node')).toHaveCount(3);
    await page.getByRole('button', { name: '打开画布菜单', exact: true }).tap();
    const menu = page.getByRole('dialog', { name: '画布菜单', exact: true });
    await menu.getByRole('button', { name: '整理节点', exact: true }).tap();
    await expect.poll(() => fixture.counts().canvasWrites).toBe(1);
    expect(fixture.canvas().nodes.map((node) => node.position)).toEqual([
      { x: 90, y: 110 },
      { x: 370, y: 110 },
      { x: 650, y: 110 },
    ]);
    expect(fixture.counts().blockedRequests).toBe(0);
    expect(fixture.errors).toEqual([]);
  });
});

/** 以真实节点 DOM 外框验证 0→1、0→2 的横向层级及父节点居中，只写合成画布。 */
test('整理三节点分叉将父节点放在第一列并居中于第二列的两个子节点', async ({
  page,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1600, height: 900 });
  const fixture = await installFixture(page, baseURL, {
    nodes: 3,
    imageNodes: 3,
    sidebarImages: 0,
    edges: [1, 2].map((index) => ({
      id: 'tree-edge-' + index,
      sourceNodeId: 'thumb-node-0',
      targetNodeId: 'thumb-node-' + index,
      sourceHandle: 'output:image',
      targetHandle: 'input:content',
      order: 0,
    })),
  });
  const original = fixture.canvas();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
  });
  await page.goto('/projects/' + project.id);
  await expect(page.locator('.react-flow__node')).toHaveCount(3, { timeout: 60_000 });
  await expect(page.locator('.react-flow__edge')).toHaveCount(2);
  const writes = fixture.counts().canvasWrites;
  await page.getByRole('button', { name: '节点工具', exact: true }).hover();
  const arrange = page.getByRole('button', { name: '整理画布节点', exact: true });
  await expect(arrange).toBeEnabled();
  await arrange.click();
  await expect.poll(() => fixture.counts().canvasWrites).toBe(writes + 1);
  const arranged = fixture.canvas();
  expect(arranged.nodes.map((node) => node.position)).not.toEqual(
    original.nodes.map((node) => node.position),
  );
  expect(arranged.nodes.map(({ position: _position, ...node }) => node)).toEqual(
    original.nodes.map(({ position: _position, ...node }) => node),
  );
  expect(arranged.edges).toEqual(original.edges);
  expect(arranged.groups ?? []).toEqual(original.groups ?? []);
  await settleFrames(page);
  await expect(async () => {
    const parent = await page.locator('.react-flow__node[data-id="thumb-node-0"]').boundingBox();
    const first = await page.locator('.react-flow__node[data-id="thumb-node-1"]').boundingBox();
    const second = await page.locator('.react-flow__node[data-id="thumb-node-2"]').boundingBox();
    expect(parent).not.toBeNull();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.x).toBeGreaterThan(parent!.x + parent!.width);
    expect(first!.x).toBeCloseTo(second!.x, 1);
    expect(first!.y + first!.height).toBeLessThan(second!.y);
    const parentCenter = parent!.y + parent!.height / 2;
    const childrenCenter = (first!.y + first!.height / 2 + second!.y + second!.height / 2) / 2;
    expect(Math.abs(parentCenter - childrenCenter)).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 10_000 });
  await expect(page.locator('.react-flow__edge')).toHaveCount(2);
  await page.mouse.move(1500, 100);
  await page.screenshot({ path: testInfo.outputPath('tree-parent-centered.png') });
  expect(fixture.counts().blockedRequests).toBe(0);
  expect(fixture.errors).toEqual([]);
  expect(errors).toEqual([]);
});

test('多选横竖排列保存全部节点位置，并能撤销回横向排列', async ({ page, baseURL }) => {
  const nodeCount = 12;
  const fixture = await installFixture(page, baseURL, {
    nodes: nodeCount,
    imageNodes: 0,
    sidebarImages: 0,
  });
  await page.addInitScript(() => {
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
  });
  await page.goto('/projects/' + project.id);
  await expect(page.locator('.react-flow__node')).toHaveCount(nodeCount);

  const canvas = page.locator('.canvas-area');
  await canvas.focus();
  await page.keyboard.press('Control+a');
  const toolbar = page.getByRole('toolbar', { name: '多选节点操作' });
  await expect(toolbar).toContainText(`已选中 ${nodeCount} 个节点`);

  const savedPositions = () => fixture.canvas().nodes.map((node) => node.position);
  const savedLayout = () => {
    const positions = savedPositions();
    return {
      nodes: positions.length,
      columns: new Set(positions.map(({ x }) => x)).size,
      rows: new Set(positions.map(({ y }) => y)).size,
    };
  };
  await toolbar.getByRole('button', { name: '横向排列', exact: true }).click();
  await expect.poll(savedLayout).toEqual({ nodes: nodeCount, columns: nodeCount, rows: 1 });
  const horizontalPositions = savedPositions();

  await toolbar.getByRole('button', { name: '纵向排列', exact: true }).click();
  await expect.poll(savedLayout).toEqual({ nodes: nodeCount, columns: 1, rows: nodeCount });

  await canvas.focus();
  await page.keyboard.press('Control+z');
  await expect.poll(savedPositions).toEqual(horizontalPositions);
  expect(fixture.counts().blockedRequests).toBe(0);
  expect(fixture.errors).toEqual([]);
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  test(`五宫格排列在 ${viewport.width}px 下将 12 张图排成 5、5、2，支持撤销、重做和刷新`, async ({
    page,
    baseURL,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const fixture = await installFixture(page, baseURL, {
      nodes: 12,
      imageNodes: 12,
      sidebarImages: 0,
      withEdges: true,
    });
    const original = fixture.canvas();
    const positions = original.nodes.map((_, index) => ({
      x: 90 + (index % 5) * 280,
      y: 110 + Math.floor(index / 5) * 240,
    }));
    const savedPositions = () => fixture.canvas().nodes.map((node) => node.position);
    await page.addInitScript(() => {
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
    });
    await page.goto('/projects/' + project.id);
    await expect(page.locator('.react-flow__node')).toHaveCount(12);
    const canvas = page.locator('.canvas-area');
    await canvas.focus();
    await page.keyboard.press('Control+a');
    const toolbar = page.getByRole('toolbar', { name: '多选节点操作' });
    const grid = toolbar.getByRole('button', { name: '五宫格排列', exact: true });
    await expect(toolbar).toBeInViewport({ ratio: 1 });
    expect(await toolbar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const count = toolbar.locator('.canvas-selection-bar-count');
    await expect(count).toContainText('已选中 12 个节点');
    expect(await count.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await grid.click();
    await expect.poll(savedPositions).toEqual(positions);
    expect(fixture.canvas().edges).toEqual(original.edges);
    await page.screenshot({ path: testInfo.outputPath('selection-grid.png') });

    // 重复排列不应增加撤销步骤。
    await grid.focus();
    await expect(grid).toBeFocused();
    await grid.press('Enter');
    await canvas.focus();
    await page.keyboard.press('Control+z');
    await expect.poll(savedPositions).toEqual(original.nodes.map((node) => node.position));
    await page.keyboard.press('Control+Shift+z');
    await expect.poll(savedPositions).toEqual(positions);
    await page.reload();
    await expect(page.locator('.react-flow__node')).toHaveCount(12);
    for (const index of [0, 4, 5, 10, 11]) {
      const { x, y } = positions[index]!;
      await expect(page.locator(`.react-flow__node[data-id="thumb-node-${index}"]`)).toHaveCSS(
        'transform',
        `matrix(1, 0, 0, 1, ${x}, ${y})`,
      );
    }
    expect(fixture.canvas().edges).toEqual(original.edges);
    expect(fixture.counts().blockedRequests).toBe(0);
    expect(fixture.errors).toEqual([]);
  });
}
