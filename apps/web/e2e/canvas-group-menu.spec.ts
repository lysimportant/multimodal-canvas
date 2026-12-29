import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import type { Asset, CanvasDocument } from '@multimodal-canvas/domain';

/** 专用画布使用隔离接口，不连接供应商。 */
const project = {
  id: 'canvas-group-menu',
  name: '分组与菜单验收',
  createdAt: '2026-09-17T10:00:00.000Z',
  updatedAt: '2026-09-17T10:00:00.000Z',
};
const referenceImageVersion = 2;
const referenceImagePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
/** 媒体类型不同的两个组成员以及一个组外节点。 */
const initialCanvas: CanvasDocument = {
  revision: 1,
  nodes: [
    {
      id: 'text-member',
      type: 'text',
      position: { x: 160, y: 180 },
      width: 220,
      height: 170,
      data: {
        label: '文字成员',
        mediaType: 'text',
        mode: 'generate',
        enabled: true,
        prompt: 'A desk beside a window.',
      },
    },
    {
      id: 'image-member',
      type: 'image',
      position: { x: 460, y: 180 },
      width: 220,
      height: 170,
      data: { label: '图片成员', mediaType: 'image', mode: 'generate', enabled: true },
    },
    {
      id: 'video-outside',
      type: 'video',
      position: { x: 820, y: 180 },
      width: 220,
      height: 170,
      data: { label: '组外视频', mediaType: 'video', mode: 'generate', enabled: true },
    },
  ],
  edges: [],
  groups: [
    {
      id: 'example-group',
      name: '素材组',
      position: { x: 130, y: 120 },
      width: 580,
      height: 270,
      nodeIds: ['text-member', 'image-member'],
    },
  ],
};

/** 返回 JSON，所有 API 都由当前测试处理。 */
async function json(route: Route, body: unknown) {
  await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
}

/** 安装可保存并刷新恢复的隔离画布，记录未声明请求与页面错误。 */
async function installFixture(
  page: Page,
  source: CanvasDocument = initialCanvas,
  assets: Asset[] = [],
) {
  const baseURL = test.info().project.use.baseURL;
  if (
    !baseURL ||
    new URL(baseURL).port === '8080' ||
    !['127.0.0.1', 'localhost'].includes(new URL(baseURL).hostname)
  )
    throw new Error('组验收只允许隔离本地端口');
  const origin = new URL(baseURL).origin;
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === 'data:' || url.protocol === 'blob:' || url.origin === origin)
      return route.fallback();
    throw new Error('组验收阻断外部访问：' + url.origin);
  });
  let canvas = structuredClone(source);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.addInitScript(() => {
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
    localStorage.setItem(
      'multimodal-canvas:auth-session',
      JSON.stringify({
        accessToken: 'synthetic-canvas-interactions',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        user: {
          id: 'canvas-user',
          email: 'canvas@example.test',
          role: 'admin',
          createdAt: '2026-09-17T10:00:00.000Z',
        },
      }),
    );
  });
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const requestUrl = new URL(request.url());
    // Vite 默认 API 地址和同源模式都由本路由完整模拟，不向本机 API 透传。
    if (requestUrl.origin !== origin && requestUrl.origin !== 'http://localhost:3000') {
      errors.push('组验收拒绝外部 API：' + requestUrl.origin);
      return route.fulfill({ status: 403, body: '仅允许隔离模拟接口' });
    }
    const path = requestUrl.pathname;
    if (path === '/v1/auth/me')
      return json(route, {
        user: {
          id: 'canvas-user',
          email: 'canvas@example.test',
          role: 'admin',
          createdAt: '2026-09-17T10:00:00.000Z',
        },
      });
    if (path === '/v1/prompt-skills') return json(route, { skills: [] });
    for (const asset of assets) {
      const assetPath = `/v1/assets/${asset.id}`;
      const versions = [referenceImageVersion, asset.latestVersion];
      if (request.method() === 'POST' && path === `${assetPath}/access-url`) {
        const version = request.postDataJSON()?.version ?? asset.latestVersion;
        if (versions.includes(version))
          return json(route, { url: `${assetPath}/versions/${version}/content` });
      }
      if (
        request.method() === 'GET' &&
        versions.some((version) =>
          [
            `${assetPath}/versions/${version}/content`,
            `${assetPath}/versions/${version}/derivatives/thumbnail`,
          ].includes(path),
        )
      )
        return route.fulfill({ contentType: 'image/png', body: referenceImagePng });
    }
    if (
      !['GET', 'HEAD'].includes(request.method()) &&
      !(request.method() === 'PATCH' && path === `/v1/projects/${project.id}/canvas`)
    ) {
      errors.push('组验收拒绝未声明写入：' + request.method() + ' ' + path);
      return route.fulfill({ status: 403, body: '禁止验收之外的写入' });
    }
    if (request.method() === 'GET' && path === '/v1/account/newapi')
      return json(route, { account: { status: 'unlinked', groups: [], links: {} } });
    if (path.endsWith('/events'))
      return route.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    if (path === '/v1/projects') return json(route, { projects: [project] });
    if (path === `/v1/projects/${project.id}`) return json(route, { project });
    if (path.endsWith('/canvas')) {
      if (request.method() === 'PATCH')
        canvas = { ...request.postDataJSON(), revision: canvas.revision + 1 };
      return json(route, { canvas });
    }
    if (path.endsWith('/models/defaults')) return json(route, { defaults: {} });
    if (path.endsWith('/runs')) return json(route, { runs: [] });
    if (path === '/v1/assets') return json(route, { assets });
    if (path === '/v1/settings/ai')
      return json(route, {
        settings: { defaultModels: {}, timeoutMs: 900_000 },
      });
    if (path === '/v1/models') return json(route, { models: [] });
    errors.push(`未声明的 Mock 接口：${request.method()} ${path}`);
    return route.fulfill({ status: 404, body: '未声明的验收接口' });
  });
  await page.goto(`/projects/${project.id}`);
  await expect(page.locator('.react-flow__node')).toHaveCount(source.nodes.length, {
    timeout: 60_000,
  });
  return { errors, canvas: () => canvas };
}

/** 使用真实鼠标从目标中心拖动，位移单位为屏幕像素。 */
async function drag(page: Page, target: Locator, dx: number, dy: number) {
  const bounds = (await target.boundingBox())!;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy, { steps: 8 });
  await page.mouse.up();
}

/** 等待正式保存接口完成，便于检查成员和外框坐标。 */
async function save(page: Page) {
  await page.keyboard.press('Control+s');
  await expect(page.getByRole('status', { name: /已保存/ })).toBeVisible();
}

for (const zoom of [0.5, 1, 2]) {
  test(`组名拖动 ${zoom * 100}%：成员同步移动、卡片统计、撤销和刷新`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    const fixture = await installFixture(page);
    const group = page.locator('.canvas-group[data-group-id="example-group"]');
    const bounds = (await group.boundingBox())!;
    const currentZoom = await page
      .locator('.react-flow__viewport')
      .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a);
    await page.locator('.react-flow__pane').dispatchEvent('wheel', {
      deltaY: -Math.log2(zoom / currentZoom) / 0.002,
      deltaMode: 0,
      clientX: bounds.x,
      clientY: bounds.y,
      bubbles: true,
      cancelable: true,
    });
    await expect
      .poll(() =>
        page
          .locator('.react-flow__viewport')
          .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a),
      )
      .toBeCloseTo(zoom, 2);
    const name = group.locator('.canvas-group-name');
    await name.hover();
    const card = page.getByRole('region', { name: '素材组分组信息' });
    await expect(card).toBeVisible();
    await expect(card).toContainText('2 个节点');
    await expect(card.locator('.canvas-group-hover-members')).toHaveText('文字1图片1音频0视频0');
    await page.screenshot({ path: testInfo.outputPath(`group-card-${zoom}.png`) });
    await drag(page, name, 40, 30);
    await save(page);
    const moved = structuredClone(fixture.canvas());
    for (const id of ['text-member', 'image-member']) {
      const initial = initialCanvas.nodes.find((node) => node.id === id)!;
      const node = moved.nodes.find((node) => node.id === id)!;
      expect(node.position.x).toBeCloseTo(initial.position.x + 40 / zoom, 1);
      expect(node.position.y).toBeCloseTo(initial.position.y + 30 / zoom, 1);
    }
    expect(moved.nodes[2]!.position).toEqual(initialCanvas.nodes[2]!.position);
    expect(moved.groups![0]!.position.x).toBeCloseTo(130 + 40 / zoom, 1);
    await page.getByRole('button', { name: '画布编辑工具', exact: true }).hover();
    await page.getByRole('button', { name: '撤销', exact: true }).click();
    await save(page);
    expect(fixture.canvas().nodes.map((node) => node.position)).toEqual(
      initialCanvas.nodes.map((node) => node.position),
    );
    await page.getByRole('button', { name: '画布编辑工具', exact: true }).hover();
    await page.getByRole('button', { name: '重做', exact: true }).click();
    await save(page);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('.canvas-group')).toHaveCount(1);
    expect(fixture.canvas().groups).toEqual(moved.groups);
    await name.dblclick();
    await page.getByRole('textbox', { name: '组名称' }).fill('场景素材');
    await page.getByRole('textbox', { name: '组名称' }).press('Enter');
    await expect(name).toContainText('场景素材');
    expect(fixture.errors).toEqual([]);
  });
}

test('组内空白与悬浮栏可拖动，成员和端口仍可交互，解散保留成员', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const fixture = await installFixture(page);
  const group = page.locator('.canvas-group[data-group-id="example-group"]');
  const before = (await group.boundingBox())!;
  const zoom = await page
    .locator('.react-flow__viewport')
    .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a);
  const point = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
  const hit = await page.evaluate(
    ({ x, y }) =>
      document.elementFromPoint(x, y)?.closest('.canvas-group')?.getAttribute('data-group-id'),
    point,
  );
  expect(hit).toBe('example-group');
  await drag(page, group, 40, 30);
  await expect(group).toHaveClass(/is-selected/);
  await expect(group.locator('.canvas-group-name')).toHaveAttribute('aria-pressed', 'true');
  const card = page.getByRole('region', { name: '素材组分组信息' });
  await expect(card).toBeVisible();
  await page.mouse.move(1870, 960);
  await expect(card).toBeVisible();
  await drag(page, card.getByRole('button', { name: '拖动组 素材组' }), 20, 10);
  await save(page);
  const moved = fixture.canvas();
  expect(moved.groups![0]!.position.x).toBeCloseTo(130 + 60 / zoom, 1);
  expect(moved.groups![0]!.position.y).toBeCloseTo(120 + 40 / zoom, 1);
  for (const id of ['text-member', 'image-member']) {
    const initial = initialCanvas.nodes.find((node) => node.id === id)!;
    const node = moved.nodes.find((node) => node.id === id)!;
    expect(node.position.x).toBeCloseTo(initial.position.x + 60 / zoom, 1);
    expect(node.position.y).toBeCloseTo(initial.position.y + 40 / zoom, 1);
  }
  const text = page.locator('.react-flow__node[data-id="text-member"]');
  await text.click();
  await expect(text).toHaveClass(/selected/);
  await expect(group).not.toHaveClass(/is-selected/);
  await expect(group.locator('.canvas-group-name')).toHaveAttribute('aria-pressed', 'false');
  const port = text.locator('.react-flow__handle').first();
  const portHit = await port.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const target = document.elementFromPoint(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    return {
      isHandle: Boolean(target?.closest('.react-flow__handle')),
      target: target?.className,
      layers: [
        '.react-flow',
        '.react-flow__renderer',
        '.react-flow__pane',
        '.react-flow__viewport',
      ].map((selector) => {
        const layer = document.querySelector(selector)!;
        return { selector, zIndex: getComputedStyle(layer).zIndex };
      }),
    };
  });
  expect(portHit.isHandle, JSON.stringify(portHit)).toBe(true);
  const output = (await text.locator('.react-flow__handle.source').boundingBox())!;
  const input = (await page
    .locator('.react-flow__node[data-id="image-member"] .flow-node-handle--left')
    .boundingBox())!;
  await page.mouse.move(output.x + output.width / 2, output.y + output.height / 2);
  await page.mouse.down();
  await page.mouse.move(input.x + input.width / 2, input.y + input.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);
  await save(page);
  expect(fixture.canvas().edges[0]).toMatchObject({
    sourceNodeId: 'text-member',
    targetNodeId: 'image-member',
    targetHandle: 'input:prompt',
  });
  const selectableArea = (await group.boundingBox())!;
  await group.click({
    position: { x: selectableArea.width - 14, y: selectableArea.height - 14 },
  });
  await expect(group).toHaveClass(/is-selected/);
  await expect(text).not.toHaveClass(/selected/);
  await expect(page.getByRole('region', { name: '文字成员生成设置' })).toHaveCount(0);
  await drag(page, group.locator('.canvas-group-handle-se'), 35, 25);
  await save(page);
  expect(fixture.canvas().groups![0]!.width).toBeCloseTo(580 + 35 / zoom, 1);
  expect(fixture.canvas().groups![0]!.height).toBeCloseTo(270 + 25 / zoom, 1);
  expect(fixture.canvas().nodes.map((node) => node.position)).toEqual(
    moved.nodes.map((node) => node.position),
  );
  await page.screenshot({ path: testInfo.outputPath('group-blank-drag-and-toolbar.png') });
  await card.getByRole('button', { name: '解散组 素材组' }).click();
  await expect(group).toHaveCount(0);
  await expect(page.locator('.react-flow__node')).toHaveCount(3);
  await save(page);
  expect(fixture.canvas().groups).toEqual([]);
  expect(fixture.canvas().edges).toHaveLength(1);
  expect(fixture.errors).toEqual([]);
});

test('画布和节点保留浏览器右键菜单，双击空白处打开操作菜单且不缩放', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  const fixture = await installFixture(page);
  const canvas = page.locator('.react-flow__pane');
  const canvasBounds = (await canvas.boundingBox())!;
  const blank = { x: canvasBounds.width - 32, y: canvasBounds.height - 120 };
  const node = page.locator('.react-flow__node[data-id="text-member"]');
  const menus = await page.evaluateHandle(() => {
    const events: { defaultPrevented: boolean; isTrusted: boolean; target: string | null }[] = [];
    window.addEventListener('contextmenu', (event) => {
      const target = event.target as Element;
      events.push({
        defaultPrevented: event.defaultPrevented,
        isTrusted: event.isTrusted,
        target:
          target.closest('.react-flow__node')?.getAttribute('data-id') ??
          (target.matches('.react-flow__pane') ? 'pane' : null),
      });
      // 先记录应用处理后的状态，再阻止浏览器自身的菜单弹出。
      event.preventDefault();
    });
    return events;
  });

  await canvas.click({ button: 'right', position: blank });
  await node.click({ button: 'right' });
  expect(await menus.jsonValue()).toEqual([
    { defaultPrevented: false, isTrusted: true, target: 'pane' },
    { defaultPrevented: false, isTrusted: true, target: 'text-member' },
  ]);
  const menu = page.getByRole('menu', { name: '画布操作', exact: true });
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('menu', { name: '文字成员节点操作', exact: true })).toHaveCount(0);

  const viewport = page.locator('.react-flow__viewport');
  const transform = await viewport.evaluate((element) => getComputedStyle(element).transform);
  await canvas.dblclick({ position: blank });
  await expect(menu).toBeVisible();
  // React Flow 的双击缩放在动画帧中更新视口。
  const transformAfterClick = await viewport.evaluate(async (element) => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    return getComputedStyle(element).transform;
  });
  expect(transformAfterClick).toBe(transform);
  expect(fixture.errors).toEqual([]);
});

for (const viewport of [
  { width: 1366, height: 900 },
  { width: 1920, height: 1080 },
]) {
  test(`${viewport.width} 双击打开竖向菜单、键盘关闭、新建空组可拖动`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const fixture = await installFixture(page);
    await page.mouse.dblclick(viewport.width - 32, viewport.height - 120);
    const menu = page.getByRole('menu', { name: '画布操作' });
    await expect(menu).toBeVisible();
    // 同一帧读取所有矩形，避免菜单入场动画让相邻边界取自不同帧。
    const positions = await menu.getByRole('menuitem').evaluateAll((items) =>
      items.map((item) => {
        const { x, y, width, height } = item.getBoundingClientRect();
        return { x, y, width, height };
      }),
    );
    expect(positions).toHaveLength(14);
    await expect(menu.getByRole('menuitem', { name: '新建短视频复刻节点' })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: '在新标签页打开' })).toBeVisible();
    for (let i = 1; i < positions.length; i++) {
      // 创建分组有菜单库自带的缩进，两组各自保持竖向对齐。
      expect(positions[i]!.x).toBeCloseTo(positions[i < 4 ? 0 : 4]!.x, 1);
      expect(positions[i]!.y).toBeGreaterThanOrEqual(
        positions[i - 1]!.y + positions[i - 1]!.height,
      );
    }
    const menuBounds = (await menu.boundingBox())!;
    expect(menuBounds.x).toBeGreaterThanOrEqual(8);
    expect(menuBounds.y).toBeGreaterThanOrEqual(8);
    expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(menuBounds.y + menuBounds.height).toBeLessThanOrEqual(viewport.height - 8);
    await expect(menu.getByRole('menuitem', { name: '撤销', exact: true })).toBeDisabled();
    await expect(menu.getByRole('menuitem', { name: '清空画布', exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('vertical-context-menu.png') });
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await page.getByRole('button', { name: '节点工具', exact: true }).hover();
    await page.getByRole('button', { name: '新建分组', exact: true }).click();
    await expect(page.locator('.canvas-group')).toHaveCount(2);
    const newGroup = page.locator('.canvas-group').last();
    const before = (await newGroup.boundingBox())!;
    // 较窄窗口中组标题可能位于资源侧栏下方，使用始终可见的分组浮栏拖柄。
    const handle = page.getByRole('button', { name: '拖动组 组 2', exact: true });
    await handle.click({ trial: true });
    await drag(page, handle, 35, 20);
    const after = (await newGroup.boundingBox())!;
    expect(after.x - before.x).toBeCloseTo(35, 0);
    expect(after.y - before.y).toBeCloseTo(20, 0);
    await save(page);
    expect(fixture.canvas().groups).toHaveLength(2);
    expect(fixture.errors).toEqual([]);
  });
}

for (const viewport of [
  { width: 1920, height: 1080 },
  { width: 768, height: 950 },
]) {
  test(`${viewport.width} 双击打开菜单复制节点后可单次撤销`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const fixture = await installFixture(page);
    const original = initialCanvas.nodes[0]!;
    const nodes = page.locator('.react-flow__node');
    const selected = page.locator('.react-flow__node.selected');
    await nodes.filter({ hasText: original.data.label }).dblclick();

    const menu = page.getByRole('menu', { name: `${original.data.label}节点操作` });
    await menu.getByRole('menuitem', { name: '复制节点', exact: true }).click();
    await expect(menu).toHaveCount(0);
    await expect(nodes).toHaveCount(initialCanvas.nodes.length + 1);
    await expect(selected).toHaveCount(1);

    await save(page);
    const initialIds = initialCanvas.nodes.map((node) => node.id);
    const copiedNodes = fixture.canvas().nodes.filter((node) => !initialIds.includes(node.id));
    expect(copiedNodes).toHaveLength(1);
    const [copy] = copiedNodes;
    expect(copy).toMatchObject({
      type: 'text',
      data: { prompt: original.data.prompt },
      position: { x: original.position.x + 48, y: original.position.y + 48 },
    });
    await expect(selected).toHaveAttribute('data-id', copy!.id);

    await page.locator('.canvas-area').focus();
    await page.keyboard.press('Control+z');
    await expect(nodes).toHaveCount(initialCanvas.nodes.length);
    await save(page);
    expect(fixture.canvas().nodes.map((node) => node.id)).toEqual(initialIds);
    expect(fixture.errors).toEqual([]);
  });
}

test('双击打开菜单复制节点，保留有序入边和固定引用，保存后单次撤销恢复原图', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const source = structuredClone(initialCanvas);
  const textNode = source.nodes[0]!;
  const imageNode = source.nodes[1]!;
  const original = source.nodes[2]!;
  const downstream = {
    ...structuredClone(textNode),
    id: 'duplicate-downstream',
    position: { x: 1180, y: 180 },
  };
  source.nodes.push(downstream);
  const asset: Asset = {
    id: 'duplicate-reference-image',
    name: '合成参考图.png',
    mediaType: 'image',
    mimeType: 'image/png',
    sizeBytes: referenceImagePng.byteLength,
    status: 'ready',
    latestVersion: 5,
    contentUrl: '/v1/assets/duplicate-reference-image/versions/5/content',
    tags: [],
  };
  Object.assign(imageNode.data, {
    mode: 'source',
    assetId: asset.id,
    mimeType: asset.mimeType,
    contentUrl: `/v1/assets/${asset.id}/versions/${referenceImageVersion}/content`,
  });
  const mention = {
    type: 'mention',
    mentionId: 'duplicate-reference-before-copy',
    assetId: asset.id,
    assetVersion: referenceImageVersion,
    mediaType: 'image',
    label: '固定参考图',
    inline: true,
  } as const;
  original.data.promptDocument = { version: 1, blocks: [mention] };
  original.data.resourceRefs = [
    {
      id: `connected:source:${imageNode.id}:${asset.id}`,
      assetId: asset.id,
      assetVersion: referenceImageVersion,
      mediaType: 'image',
      name: mention.label,
    },
  ];
  const inboundEdges = [
    {
      id: 'duplicate-image-input',
      sourceNodeId: imageNode.id,
      sourceHandle: 'output:image',
      targetNodeId: original.id,
      targetHandle: 'input:referenceImage',
      order: 0,
    },
    {
      id: 'duplicate-text-input',
      sourceNodeId: textNode.id,
      sourceHandle: 'output:text',
      targetNodeId: original.id,
      targetHandle: 'input:prompt',
      order: 1,
    },
  ];
  source.edges = [
    ...inboundEdges,
    {
      id: 'duplicate-video-output',
      sourceNodeId: original.id,
      sourceHandle: 'output:video',
      targetNodeId: downstream.id,
      targetHandle: 'input:content',
      order: 0,
    },
  ];

  const fixture = await installFixture(page, source, [asset]);
  const nodes = page.locator('.react-flow__node');
  await nodes.filter({ hasText: original.data.label }).dblclick();
  const menu = page.getByRole('menu', { name: `${original.data.label}节点操作` });
  await menu.getByRole('menuitem', { name: '复制节点', exact: true }).click();
  await expect(nodes).toHaveCount(source.nodes.length + 1);
  await save(page);

  const saved = fixture.canvas();
  const initialIds = source.nodes.map((node) => node.id);
  const [copy] = saved.nodes.filter((node) => !initialIds.includes(node.id));
  expect(copy).toBeDefined();
  expect(saved.edges.slice(0, source.edges.length)).toEqual(source.edges);
  expect(saved.edges.slice(source.edges.length)).toEqual(
    inboundEdges.map((edge) => ({ ...edge, id: expect.any(String), targetNodeId: copy!.id })),
  );
  expect(new Set(saved.edges.map((edge) => edge.id)).size).toBe(saved.edges.length);
  expect(copy!.data.resourceRefs).toEqual(original.data.resourceRefs);
  expect(copy!.data.promptDocument?.blocks).toEqual([
    { ...mention, mentionId: expect.any(String) },
  ]);
  expect(copy!.data.promptDocument?.blocks[0]).not.toMatchObject({ mentionId: mention.mentionId });

  await page.locator('.canvas-area').focus();
  await page.keyboard.press('Control+z');
  await expect(nodes).toHaveCount(source.nodes.length);
  await save(page);
  await expect.poll(() => fixture.canvas().revision).toBeGreaterThan(saved.revision);
  const restored = fixture.canvas();
  expect(restored.nodes.map(({ id, position }) => ({ id, position }))).toEqual(
    source.nodes.map(({ id, position }) => ({ id, position })),
  );
  expect(restored.edges).toEqual(source.edges);
  expect(restored.groups).toEqual(source.groups);
  expect(restored.nodes.find((node) => node.id === original.id)?.data).toMatchObject({
    promptDocument: original.data.promptDocument,
    resourceRefs: original.data.resourceRefs,
  });
  expect(fixture.errors).toEqual([]);
});

/** 隔离重叠场景：前景标题不被组外节点遮挡，正文仍交给节点交互。 */
test('组标题在节点重叠时保持可见可拖动', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  const source = structuredClone(initialCanvas);
  source.nodes[2]!.position = { x: 130, y: 120 };
  const fixture = await installFixture(page, source);
  const name = page.locator('.canvas-group-name');
  await expect(name).toBeVisible();
  const hit = await name.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return Boolean(
      document
        .elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        ?.closest('.canvas-group-header'),
    );
  });
  await page.screenshot({ path: testInfo.outputPath('group-title-overlap.png') });
  expect(hit).toBe(true);
  expect(fixture.errors).toEqual([]);
});

for (const batch of [false, true]) {
  /** 逐帧记录外框与成员的相对距离，覆盖批量卡牌的 transform 过渡。 */
  test('组拖动逐帧同步：' + (batch ? '批量节点' : '普通节点'), async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1600, height: 1000 });
    const source = structuredClone(initialCanvas);
    if (batch) {
      for (const [index, node] of source.nodes.slice(0, 2).entries()) {
        node.data.generationBatch = { id: 'drag-batch', rootNodeId: 'text-member', index };
        node.data.generationBatchExpanded = true;
      }
    }
    const fixture = await installFixture(page, source);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    const name = page.locator('.canvas-group-name');
    const box = (await name.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.evaluate(() => {
      const group = document.querySelector('.canvas-group')!;
      const member = document.querySelector('.react-flow__node[data-id="text-member"]')!;
      const offset = () => {
        const a = group.getBoundingClientRect();
        const b = member.getBoundingClientRect();
        return { x: b.x - a.x, y: b.y - a.y };
      };
      const origin = offset();
      const state = { running: true, samples: [] as number[] };
      Object.assign(window, { groupDragSample: state });
      const sample = () => {
        const value = offset();
        state.samples.push(Math.hypot(value.x - origin.x, value.y - origin.y));
        if (state.running) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await page.mouse.move(box.x + box.width / 2 + 160, box.y + box.height / 2 + 80, { steps: 28 });
    await expect(page.locator('.canvas-group-popover.is-interacting')).toBeHidden();
    await page.mouse.up();
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          let remaining = 18;
          const tick = () => {
            if (--remaining === 0) resolve();
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
    );
    const measurement = await page.evaluate(() => {
      const state = (
        window as typeof window & { groupDragSample: { running: boolean; samples: number[] } }
      ).groupDragSample;
      state.running = false;
      return { count: state.samples.length, maxDrift: Math.max(...state.samples) };
    });
    await page.screenshot({ path: testInfo.outputPath('group-drag-active.png') });
    await page.mouse.up();
    await testInfo.attach('frame-drift', {
      body: JSON.stringify(measurement),
      contentType: 'application/json',
    });
    expect(measurement.count).toBeGreaterThan(5);
    expect(measurement.maxDrift).toBeLessThanOrEqual(1);
    expect(fixture.errors).toEqual([]);
  });
}
