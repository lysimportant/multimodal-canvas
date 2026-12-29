/** PC 节点主体磁吸只使用既有全网络 Mock 的合成项目，不发送生成或真实保存请求。 */
import { expect, type Locator, type Page } from '@playwright/test';
import { canvasDocumentSchema } from '@multimodal-canvas/domain';
import { connectedIds, connectedLabels, test } from './connected-node-regression.fixture';

test.use({
  connectedEdge: false,
  serviceWorkers: 'block',
  contextOptions: { reducedMotion: 'reduce' },
});
test.describe.configure({ timeout: 45_000, retries: 0 });

/** 返回已测量元素的屏幕圆心，隐藏透明端口仍保留实际几何。 */
async function center(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error('连接端口或节点尚未测量');
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}

/** 从实际渲染的加号读取圆心，透明拖线热区在动画期间保持不动。 */
async function markerCenter(handle: Locator) {
  return handle.evaluate((element: HTMLElement) => {
    const bounds = element.getBoundingClientRect();
    const marker = getComputedStyle(element, '::after');
    const matrix = new DOMMatrixReadOnly(marker.transform);
    const zoom = bounds.width / element.offsetWidth;
    return {
      x: bounds.x + bounds.width / 2 + (matrix.e + parseFloat(marker.width) / 2) * zoom,
      y: bounds.y + bounds.height / 2 + (matrix.f + parseFloat(marker.height) / 2) * zoom,
    };
  });
}

/** 圆标由伪元素绘制，隐藏时仍保留可供连线定位的 DOM 几何。 */
async function expectMarkerVisibility(handle: Locator, visible: boolean) {
  await expect
    .poll(() =>
      handle.evaluate((element) => {
        const host = getComputedStyle(element);
        const marker = getComputedStyle(element, '::after');
        return (
          marker.content !== 'none' &&
          marker.content !== 'normal' &&
          host.display !== 'none' &&
          marker.display !== 'none' &&
          host.visibility === 'visible' &&
          marker.visibility === 'visible' &&
          Number(host.opacity) > 0 &&
          Number(marker.opacity) > 0
        );
      }),
    )
    .toBe(visible);
}

/** 测量外移后的圆标、间隙和扩展热区，确认视觉中心与连线锚点重合。 */
async function expectPortMarker(handle: Locator, hitsExpandedArea = false) {
  await expectMarkerVisibility(handle, true);
  const metrics = await handle.evaluate((element: HTMLElement) => {
    const bounds = element.getBoundingClientRect();
    const marker = getComputedStyle(element, '::after');
    const width = Number.parseFloat(marker.width);
    const height = Number.parseFloat(marker.height);
    const position = (value: string, basis: number) =>
      value.endsWith('%') ? (Number.parseFloat(value) / 100) * basis : Number.parseFloat(value);
    const matrix = new DOMMatrixReadOnly(
      marker.transform === 'none' ? undefined : marker.transform,
    );
    const markerX =
      element.clientLeft +
      position(marker.left, element.clientWidth) +
      Number.parseFloat(marker.marginLeft) +
      matrix.e +
      width / 2;
    const markerY =
      element.clientTop +
      position(marker.top, element.clientHeight) +
      Number.parseFloat(marker.marginTop) +
      matrix.f +
      height / 2;
    const centerX = bounds.x + bounds.width / 2;
    const centerY = bounds.y + bounds.height / 2;
    const zoomX = bounds.width / element.offsetWidth;
    const direction = element.dataset.handleSide === 'left' ? -1 : 1;
    const card = element.closest<HTMLElement>('.flow-asset-node')!;
    const cardBounds = card.getBoundingClientRect();
    const cardStyle = getComputedStyle(card);
    const cardEdgeX = direction === -1 ? cardBounds.left : cardBounds.right;
    const border = Number.parseFloat(
      direction === -1 ? cardStyle.borderLeftWidth : cardStyle.borderRightWidth,
    );
    const innerEdgeX = cardEdgeX - direction * border * zoomX;
    const markerInnerEdgeX = centerX - (direction * width * zoomX) / 2;
    const gapX = (cardEdgeX + markerInnerEdgeX) / 2;
    const outsideMarker = centerX + direction * (width / 2 + 1.5) * zoomX;
    return {
      width,
      height,
      radius: position(marker.borderTopLeftRadius, width),
      distance: Math.hypot(
        (markerX - element.offsetWidth / 2) * zoomX,
        (markerY - element.offsetHeight / 2) * (bounds.height / element.offsetHeight),
      ),
      horizontalOffset: Math.abs(centerX - (innerEdgeX + direction * 22 * zoomX)),
      verticalOffset: Math.abs(centerY - (cardBounds.top + cardBounds.height / 2)),
      gapWidth: direction * (markerInnerEdgeX - cardEdgeX),
      gap: { x: gapX, y: centerY },
      gapHit: document.elementFromPoint(gapX, centerY) === element,
      centerHit: document.elementFromPoint(centerX, centerY) === element,
      expandedHit: document.elementFromPoint(outsideMarker, centerY) === element,
    };
  });
  expect(metrics.width).toBeGreaterThan(0);
  expect(metrics.height).toBeCloseTo(metrics.width);
  expect(metrics.radius).toBeGreaterThanOrEqual(metrics.width / 2);
  expect(metrics.distance).toBeLessThanOrEqual(1.5);
  expect(metrics.horizontalOffset).toBeLessThanOrEqual(1.5);
  expect(metrics.verticalOffset).toBeLessThanOrEqual(1.5);
  expect(metrics.gapWidth).toBeGreaterThan(0);
  if (hitsExpandedArea) {
    expect(metrics.centerHit).toBe(true);
    expect(metrics.expandedHit).toBe(true);
    expect(metrics.gapHit).toBe(true);
  }
  return metrics.gap;
}

/** 将真实 SVG 路径的端点变换到屏幕坐标，避免用 d 字符串推断曲线形态。 */
async function endpoint(path: Locator, end = true) {
  return path.evaluate((element: SVGPathElement, atEnd) => {
    const point = element.getPointAtLength(atEnd ? element.getTotalLength() : 0);
    const matrix = element.getScreenCTM();
    if (!matrix) throw new Error('连接路径缺少屏幕变换');
    const screen = new DOMPoint(point.x, point.y).matrixTransform(matrix);
    return { x: screen.x, y: screen.y };
  }, end);
}

/** 端点必须落在指定端口圆心，误差只容纳 DOM 与 SVG 的小数舍入。 */
async function expectEndpoint(path: Locator, point: { x: number; y: number }, end = true) {
  await expect
    .poll(async () => {
      const actual = await endpoint(path, end);
      return Math.hypot(actual.x - point.x, actual.y - point.y);
    })
    .toBeLessThanOrEqual(1.5);
}

/** 起点由鼠标真实触发库监听，拖动中只读取预览路径。 */
async function beginConnection(page: Page, handle: Locator, start?: { x: number; y: number }) {
  await handle.locator('..').hover();
  await expectMarkerVisibility(handle, true);
  const anchor = await center(handle);
  const point = start ?? anchor;
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 30, point.y, { steps: 3 });
  const preview = page.locator('.react-flow__connectionline .canvas-flow-edge-path');
  await expect(preview).toBeAttached();
  await expectEndpoint(preview, await markerCenter(handle), false);
  return preview;
}

test.describe('端口动画', () => {
  test.use({ connectedEdge: true, contextOptions: { reducedMotion: 'no-preference' } });

  test('两端静止贴边，外移、中途折返与收回时线头紧跟加号', async ({ page, scenario }) => {
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.goto(`/projects/${connectedIds.project}`);
    const path = page.locator('.react-flow__edge .canvas-flow-edge-path');
    const source = page.locator(`.react-flow__node[data-id="${connectedIds.source}"]`);
    const target = page.locator(`.react-flow__node[data-id="${connectedIds.target}"]`);
    await expect(source).toBeVisible({ timeout: 30_000 });
    await expect(path).toHaveCount(1);
    const image = source.locator('.flow-node-preview img').first();
    await expect(image).toBeVisible();
    await page.mouse.move(0, 0);
    await page.clock.pauseAt(new Date(now + 60_000));
    await page.clock.runFor(200);

    for (const [node, side] of [
      [source, 'right'],
      [target, 'left'],
    ] as const) {
      const input = side === 'left';
      const handle = node.locator(`.flow-node-handle--${side}`);
      const frame = (await (input ? node.locator('.flow-asset-node') : image).boundingBox())!;
      const borderX = input ? frame.x : frame.x + frame.width;
      const hot = await center(handle);
      const sample = async () => {
        const point = await markerCenter(handle);
        const tip = await endpoint(path, input);
        expect(Math.hypot(tip.x - point.x, tip.y - point.y)).toBeLessThanOrEqual(1.5);
        expect(Math.abs(point.y - frame.y - frame.height / 2)).toBeLessThanOrEqual(1.5);
        return (point.x - borderX) * (input ? -1 : 1);
      };
      const rest = await sample();
      expect(Math.abs(rest)).toBeLessThanOrEqual(1.5);
      const card = await center(node);
      await page.mouse.move(card.x, card.y);
      await page.clock.runFor(48);
      const part = await sample();
      expect(part).toBeGreaterThan(rest + 1);
      expect(part).toBeLessThan(Math.abs(hot.x - borderX) - 1);
      await page.mouse.move(0, 0);
      await page.clock.runFor(48);
      const returning = await sample();
      expect(returning).toBeLessThan(part);
      expect(returning).toBeGreaterThan(rest);
      await page.mouse.move(card.x, card.y);
      await page.clock.runFor(200);
      expect(await sample()).toBeCloseTo(Math.abs(hot.x - borderX), 1);
      await expectPortMarker(handle, true);
      await page.mouse.move(0, 0);
      await page.clock.runFor(200);
      expect(await sample()).toBeCloseTo(rest, 1);
      await expectMarkerVisibility(handle, false);
    }
    expect(scenario.writes).toHaveLength(0);
    expect(scenario.submissions).toEqual([]);
  });
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
]) {
  test.describe(`主体磁吸 ${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    test('主体内吸附、移出释放、松手端点一致，重复与循环保持拒绝和提示', async ({
      page,
      scenario,
    }, testInfo) => {
      await page.goto(`/projects/${connectedIds.project}`);
      const source = page.locator(`.react-flow__node[data-id="${connectedIds.source}"]`);
      const target = page.locator(`.react-flow__node[data-id="${connectedIds.target}"]`);
      await expect(source).toBeVisible({ timeout: 30_000 });
      await expect(target).toBeVisible();
      await expect
        .poll(() =>
          source
            .locator('img')
            .first()
            .evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0),
        )
        .toBe(true);
      const output = source.locator('.react-flow__handle[data-handleid="output:image"]');
      const input = target.locator('.react-flow__handle[data-handleid="input:referenceImage"]');
      const visualInput = target.locator('.flow-node-handle--left');
      await target.locator('.flow-asset-node').hover();
      await expectPortMarker(visualInput, true);
      await source.locator('.flow-asset-node').hover();
      const outputGap = await expectPortMarker(output, true);
      await expect(input).toHaveCSS('opacity', '0');
      await expect(input).toHaveCSS('pointer-events', 'none');
      const targetPoint = await center(target);
      const inputPoint = await center(input);
      const dimensions = await target.boundingBox();
      const preview = await beginConnection(page, output, outputGap);
      await page.mouse.move(targetPoint.x, targetPoint.y, { steps: 12 });
      await expectEndpoint(preview, inputPoint);
      await expectMarkerVisibility(output, true);
      await expectMarkerVisibility(visualInput, true);
      expect(Math.abs(inputPoint.x - targetPoint.x)).toBeGreaterThan(40);
      await page.screenshot({
        path: testInfo.outputPath('body-magnet-preview.png'),
        fullPage: true,
      });

      const outside = { x: targetPoint.x, y: dimensions!.y + dimensions!.height + 70 };
      await page.mouse.move(outside.x, outside.y, { steps: 4 });
      await expectEndpoint(preview, outside);
      await page.mouse.move(targetPoint.x, targetPoint.y, { steps: 4 });
      await expectEndpoint(preview, inputPoint);
      await page.mouse.up();
      const settled = page.locator('.react-flow__edge .canvas-flow-edge-path');
      await expect(settled).toHaveCount(1);
      await expectEndpoint(settled, await markerCenter(output), false);
      await expectEndpoint(settled, inputPoint);
      expect(await target.boundingBox()).toEqual(dimensions);
      await page.keyboard.press('Control+s');
      await expect.poll(() => scenario.canvas().edges.length).toBe(1);
      expect(scenario.canvas().edges[0]).toMatchObject({
        sourceNodeId: connectedIds.source,
        sourceHandle: 'output:image',
        targetNodeId: connectedIds.target,
        targetHandle: 'input:referenceImage',
      });

      const duplicate = await beginConnection(page, output);
      await page.mouse.move(targetPoint.x, targetPoint.y, { steps: 8 });
      await expectEndpoint(duplicate, targetPoint);
      await page.mouse.up();
      await expect(settled).toHaveCount(1);

      const videoOutput = target.locator('.react-flow__handle[data-handleid="output:video"]');
      const sourcePoint = await center(source);
      const cycle = await beginConnection(page, videoOutput);
      await page.mouse.move(sourcePoint.x, sourcePoint.y, { steps: 10 });
      await expectEndpoint(cycle, sourcePoint);
      await page.mouse.up();
      await expect(page.getByText('不能创建循环依赖', { exact: true })).toBeVisible();
      await expect(settled).toHaveCount(1);
      await page.screenshot({
        path: testInfo.outputPath('body-magnet-settled.png'),
        fullPage: true,
      });
      expect(scenario.submissions).toEqual([]);
      expect(scenario.errors).toEqual([]);
    });

    test.describe('历史首尾帧画布', () => {
      test.use({ initialVideoMode: 'first_last_frame' });
      test('首尾帧共用左侧输入，松手选择尾帧后保留角色并落到同一端口', async ({
        page,
        scenario,
      }, testInfo) => {
        await page.goto(`/projects/${connectedIds.project}`);
        const source = page.locator(`.react-flow__node[data-id="${connectedIds.source}"]`);
        const target = page.locator(`.react-flow__node[data-id="${connectedIds.target}"]`);
        await expect(source).toBeVisible({ timeout: 30_000 });
        await expect(target).toBeVisible();
        await target.click({ position: { x: 140, y: 75 } });
        const editor = page.getByRole('region', {
          name: `${connectedLabels.target}生成设置`,
          exact: true,
        });
        await expect(editor.getByText('首尾帧', { exact: true })).toBeVisible();
        expect(scenario.canvas().nodes[1]!.data.videoMode).toBe('first_last_frame');
        await page.keyboard.press('Escape');
        const first = target.locator('.react-flow__handle[data-handleid="input:firstFrame"]');
        const last = target.locator('.react-flow__handle[data-handleid="input:lastFrame"]');
        await expect(target.locator('.flow-node-handle')).toHaveCount(2);
        await expect(
          target.locator('.flow-node-handle--top, .flow-node-handle--bottom'),
        ).toHaveCount(0);
        const input = target.locator('.flow-node-handle--left');
        await expect(input).toHaveClass(/connectable/);
        const firstPoint = await center(first);
        const lastPoint = await center(last);
        const inputPoint = await center(input);
        expect(firstPoint).toEqual(inputPoint);
        expect(lastPoint).toEqual(inputPoint);
        await target.locator('.flow-asset-node').hover();
        const inputGap = await expectPortMarker(input, true);
        const output = source.locator('.react-flow__handle[data-handleid="output:image"]');
        const preview = await beginConnection(page, output);
        await page.mouse.move(inputGap.x, inputGap.y, { steps: 10 });
        await expectEndpoint(preview, firstPoint);
        await page.screenshot({
          path: testInfo.outputPath('role-magnet-preview.png'),
          fullPage: true,
        });
        await page.mouse.up();
        await expect(page.locator('.react-flow__edge')).toHaveCount(0);
        const picker = page.getByRole('menu', { name: '选择图片在视频中的用途', exact: true });
        await expect(picker).toBeVisible();
        await picker.getByRole('menuitem', { name: /^尾帧/ }).click();
        const settled = page.locator('.react-flow__edge .canvas-flow-edge-path');
        await expect(settled).toHaveCount(1);
        await expectEndpoint(settled, await markerCenter(output), false);
        await expectEndpoint(settled, await markerCenter(input));
        await page.keyboard.press('Control+s');
        await expect.poll(() => scenario.canvas().edges[0]?.targetHandle).toBe('input:lastFrame');
        await page.reload();
        await expect(settled).toHaveCount(1);
        await expectEndpoint(settled, await markerCenter(input));
        await page.screenshot({
          path: testInfo.outputPath('role-magnet-settled.png'),
          fullPage: true,
        });
        expect(scenario.submissions).toEqual([]);
        expect(scenario.errors).toEqual([]);
      });
    });
  });
}

test('悬停仅显示本卡端口，左右端口可穿过高层邻卡的遮挡连续命中', async ({ page, scenario }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const canvas = structuredClone(scenario.canvas());
  const card = canvas.nodes.find((node) => node.id === connectedIds.target)!;
  const leftNeighbor = canvas.nodes.find((node) => node.id === connectedIds.source)!;
  const rightNeighbor = structuredClone(leftNeighbor);
  rightNeighbor.id = 'hover-port-right-neighbor';
  rightNeighbor.data.label = '合成右侧邻卡';
  const gap = 3;
  leftNeighbor.position = { x: card.position.x - leftNeighbor.width! - gap, y: card.position.y };
  rightNeighbor.position = { x: card.position.x + card.width! + gap, y: card.position.y };
  canvas.nodes.push(rightNeighbor);
  await page.route(`**/v1/projects/${connectedIds.project}/canvas`, async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { canvas } });
    await route.fallback();
  });
  await page.goto(`/projects/${connectedIds.project}`);

  const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
  const active = node(card.id);
  const activeCard = active.locator('.flow-asset-node');
  const neighbors = [node(leftNeighbor.id), node(rightNeighbor.id)];
  for (const participant of [active, ...neighbors]) {
    await expect(participant.locator('.flow-asset-node')).toBeVisible({ timeout: 30_000 });
    await expect(participant.locator('.flow-node-handle')).toHaveCount(2);
  }

  // 模拟 React Flow 选中节点的叠放层级，复现两侧圆心和部分间隙被相邻卡片覆盖。
  for (const neighbor of neighbors) {
    await neighbor.evaluate((element: HTMLElement) => {
      element.style.zIndex = '1000';
    });
  }

  const activeHandles = [
    active.locator('.flow-node-handle--left'),
    active.locator('.flow-node-handle--right'),
  ];
  const neighborHandles = await Promise.all(
    neighbors.map((neighbor) => neighbor.locator('.flow-node-handle').all()),
  );
  const allHandles = [...activeHandles, ...neighborHandles.flat()];
  const hitNode = (point: { x: number; y: number }) =>
    page.evaluate(
      ({ x, y }) =>
        document.elementFromPoint(x, y)?.closest('.react-flow__node')?.getAttribute('data-id'),
      point,
    );
  const expectHit = async (handle: Locator, point: { x: number; y: number }) => {
    await expect
      .poll(() =>
        handle.evaluate((element, { x, y }) => document.elementFromPoint(x, y) === element, point),
      )
      .toBe(true);
  };

  for (const [index, handle] of activeHandles.entries()) {
    const neighborId = index === 0 ? leftNeighbor.id : rightNeighbor.id;
    await page.mouse.move(0, 0);
    for (const candidate of allHandles) await expectMarkerVisibility(candidate, false);
    const markerCenter = await center(handle);
    expect(await hitNode(markerCenter)).toBe(neighborId);

    await activeCard.hover();
    for (const candidate of activeHandles) await expectMarkerVisibility(candidate, true);
    for (const neighbor of neighborHandles.flat()) await expectMarkerVisibility(neighbor, false);

    const innerGap = await expectPortMarker(handle, true);
    await page.mouse.move(innerGap.x, innerGap.y, { steps: 12 });
    await expectHit(handle, innerGap);
    await expectMarkerVisibility(handle, true);
    await page.mouse.move(markerCenter.x, markerCenter.y, { steps: 8 });
    await expectHit(handle, markerCenter);
    for (const candidate of activeHandles) await expectMarkerVisibility(candidate, true);
    for (const neighbor of neighborHandles.flat()) await expectMarkerVisibility(neighbor, false);

    await page.mouse.move(0, 0);
    for (const candidate of allHandles) await expectMarkerVisibility(candidate, false);
    expect(await hitNode(markerCenter)).toBe(neighborId);
    expect(await hitNode(innerGap)).toBe(neighborId);
  }

  expect(scenario.submissions).toEqual([]);
  expect(scenario.errors).toEqual([]);
});

test('混合媒体从同一个左侧入口接入并保持各自角色', async ({ page, scenario }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  let canvas = structuredClone(scenario.canvas());
  for (const [index, mediaType] of (['text', 'audio'] as const).entries()) {
    canvas.nodes.push({
      id: `two-handles-${mediaType}`,
      type: mediaType,
      position: { x: 160, y: index === 0 ? -80 : 460 },
      width: 280,
      height: 180,
      data: {
        label: `合成${mediaType}来源`,
        mediaType,
        mode: 'generate',
        enabled: true,
        prompt: 'Synthetic connection fixture; never submitted.',
      },
    });
  }
  const nodeIds = canvas.nodes.map((node) => node.id).sort();
  await page.route(`**/v1/projects/${connectedIds.project}/canvas`, async (route) => {
    const method = route.request().method();
    if (method === 'PATCH') {
      const saved = canvasDocumentSchema.parse(route.request().postDataJSON());
      expect(saved.nodes.map((node) => node.id).sort()).toEqual(nodeIds);
      canvas = { ...saved, revision: canvas.revision + 1 };
    } else if (method !== 'GET') {
      await route.fallback();
      return;
    }
    await route.fulfill({ json: { canvas } });
  });
  await page.goto(`/projects/${connectedIds.project}`);
  const target = page.locator(`.react-flow__node[data-id="${connectedIds.target}"]`);
  await expect(target).toBeVisible({ timeout: 30_000 });
  await page
    .locator('.react-flow__controls')
    .getByRole('button', { name: '自动适配缩放', exact: true })
    .click();
  const input = target.locator('.flow-node-handle--left');
  await expect(target.locator('.react-flow__handle.connectable.target')).toHaveCount(1);
  const sources = [
    { id: 'two-handles-text', mediaType: 'text', role: 'prompt' },
    { id: connectedIds.source, mediaType: 'image', role: 'referenceImage' },
    { id: 'two-handles-audio', mediaType: 'audio', role: 'audioTrack' },
  ];
  for (const [index, source] of sources.entries()) {
    const output = page.locator(
      `.react-flow__node[data-id="${source.id}"] .react-flow__handle[data-handleid="output:${source.mediaType}"]`,
    );
    const preview = await beginConnection(page, output);
    const point = await center(input);
    await page.mouse.move(point.x, point.y, { steps: 8 });
    await expectEndpoint(preview, point);
    await page.mouse.up();
    await expect(page.locator('.react-flow__edge')).toHaveCount(index + 1);
  }
  await page.keyboard.press('Control+s');
  await expect.poll(() => canvas.edges.length).toBe(3);
  for (const source of sources) {
    expect(canvas.edges.find((edge) => edge.sourceNodeId === source.id)).toMatchObject({
      targetNodeId: connectedIds.target,
      targetHandle: `input:${source.role}`,
    });
  }
  await page.screenshot({ path: testInfo.outputPath('two-handles-mixed.png'), fullPage: true });
  expect(scenario.submissions).toEqual([]);
  expect(scenario.errors).toEqual([]);
});

test('悬停显示禁用的左输入圆标并拒绝从上游拖入', async ({ page, scenario }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const canvas = structuredClone(scenario.canvas());
  const video = canvas.nodes.find((node) => node.id === connectedIds.target)!;
  video.data.mode = 'source';
  await page.route(`**/v1/projects/${connectedIds.project}/canvas`, async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { canvas } });
    await route.fallback();
  });
  await page.goto(`/projects/${connectedIds.project}`);
  const source = page.locator(`.react-flow__node[data-id="${connectedIds.source}"]`);
  const target = page.locator(`.react-flow__node[data-id="${connectedIds.target}"]`);
  await expect(source).toBeVisible();
  await expect(target).toBeVisible();
  const input = target.locator('.flow-node-handle--left');
  await expect(input).toHaveAttribute('aria-disabled', 'true');
  await expect(target.locator('.react-flow__handle.connectable.target')).toHaveCount(0);
  await target.locator('.flow-asset-node').hover();
  await expectPortMarker(input);

  const preview = await beginConnection(page, source.locator('.flow-node-handle--right'));
  const bodyPoint = await center(target);
  await page.mouse.move(bodyPoint.x, bodyPoint.y, { steps: 10 });
  await expectEndpoint(preview, bodyPoint);
  const inputPoint = await center(input);
  await page.mouse.move(inputPoint.x, inputPoint.y, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('.react-flow__edge')).toHaveCount(0);
  expect(scenario.submissions).toEqual([]);
  expect(scenario.errors).toEqual([]);
});

test.describe('移动端两个连接位置', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('窄屏鼠标悬停后显示两侧圆标，圆标和间隙均可命中', async ({ page, scenario }, testInfo) => {
    await page.goto(`/projects/${connectedIds.project}`);
    const source = page.locator(`.react-flow__node[data-id="${connectedIds.source}"]`);
    const target = page.locator(`.react-flow__node[data-id="${connectedIds.target}"]`);
    for (const node of [source, target]) {
      await expect(node).toBeVisible({ timeout: 30_000 });
      await expect(node.locator('.flow-node-handle')).toHaveCount(2);
      await expect(node.locator('.react-flow__handle.connectable.target')).toHaveCount(1);
      await expect(node.locator('.react-flow__handle.connectable.source')).toHaveCount(1);
      const inputHandle = node.locator('.flow-node-handle--left');
      const outputHandle = node.locator('.flow-node-handle--right');
      await node.locator('.flow-asset-node').hover();
      await expectPortMarker(inputHandle, true);
      await expectPortMarker(outputHandle, true);
      const input = await center(inputHandle);
      const output = await center(outputHandle);
      expect(Math.abs(output.y - input.y)).toBeLessThanOrEqual(1.5);
    }
    const sourceOutput = source.locator('.flow-node-handle--right');
    const targetInput = target.locator('.flow-node-handle--left');
    const inputPoint = await center(targetInput);
    const inputGap = await expectPortMarker(targetInput, true);
    const preview = await beginConnection(page, sourceOutput);
    await page.mouse.move(inputGap.x, inputGap.y, { steps: 8 });
    await expectEndpoint(preview, inputPoint);
    await page.mouse.up();
    const settled = page.locator('.react-flow__edge .canvas-flow-edge-path');
    await expect(settled).toHaveCount(1);
    await expectEndpoint(settled, await markerCenter(sourceOutput), false);
    await expectEndpoint(settled, inputPoint);
    await page.screenshot({ path: testInfo.outputPath('two-handles-mobile.png'), fullPage: true });
    expect(scenario.submissions).toEqual([]);
    expect(scenario.errors).toEqual([]);
  });
});
