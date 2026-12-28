import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { canvasDocumentSchema } from '@multimodal-canvas/domain';
import type { ModelEntry } from '../src/workspace/contracts';

/** 参数回归仅操作内存项目；登录、目录和画布接口全部由浏览器拦截。 */
const project = {
  id: 'node-parameter-overlays-browser',
  name: '节点参数浮层回归',
  createdAt: '2026-09-27T00:00:00.000Z',
  updatedAt: '2026-09-27T00:00:00.000Z',
};
/** 不建立真实资源或生成任务，长模型名用于检查非枚举列表仍可正常换行。 */
const longModelName = '用于验证模型说明保留完整内容的合成视频模型'.repeat(4);

test.use({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });

/** 返回合成 JSON，不允许未声明请求进入真实 API。 */
async function json(route: Route, body: unknown) {
  await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
}

/**
 * 提供有效 Cookie 会话和合成参数目录；PATCH 只更新本用例的内存画布。
 * modelAlias 选择视频合同或合成图片模型；mediaType 决定节点与模型目录类型，不请求供应商。
 * initialParameters 可覆盖初始参数，用于区分未设置占位与已保存选择。
 * modelMenu 可用独立长目录和预选凭据覆盖默认模型夹具。
 * referenceCount 用于为视频节点填充合成素材登记表。
 * @returns 错误、请求及当前参数读取器，用于核实交互没有产生任何生成请求。
 */
async function installFixture(
  page: Page,
  baseURL: string | undefined,
  modelAlias = 'wan3.0-video',
  mediaType: 'image' | 'video' = 'video',
  initialParameters?: Record<string, unknown>,
  modelMenu?: { models: ModelEntry[]; credentialId: string },
  referenceCount = 0,
) {
  if (!baseURL) throw new Error('缺少隔离的 Playwright baseURL');
  const webUrl = new URL(baseURL);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(webUrl.hostname) ||
    !webUrl.port ||
    webUrl.port === '8080'
  )
    throw new Error('参数回归只允许独立本地 Web 端口，禁止使用真实 8080 项目');
  const webOrigin = webUrl.origin;
  const errors: string[] = [];
  const requests: Array<{ method: string; path: string }> = [];
  const user = {
    id: 'parameter-user',
    email: 'parameter@example.test',
    role: 'user',
    createdAt: project.createdAt,
  };
  const references = Array.from({ length: referenceCount }, (_, index) => ({
    id: `synthetic-reference-${index + 1}`,
    name: `合成参考 ${index + 1}`,
    mediaType: 'image' as const,
    mimeType: 'image/png',
    sizeBytes: 68,
    status: 'ready' as const,
    latestVersion: 1,
    contentUrl: `/v1/assets/synthetic-reference-${index + 1}/versions/1/content`,
    tags: [],
  }));
  let canvas = canvasDocumentSchema.parse({
    revision: 1,
    nodes: [
      {
        id: 'parameter-node',
        type: mediaType,
        position: { x: 390, y: 220 },
        width: 320,
        height: 180,
        data: {
          label: '参数浮层验收节点',
          mediaType,
          mode: 'generate',
          ...(mediaType === 'video'
            ? { videoMode: referenceCount ? 'omni_reference' : 'text_to_video' }
            : {}),
          enabled: true,
          modelAlias,
          credentialId: modelMenu?.credentialId ?? 'synthetic-parameter-credential',
          prompt: 'A quiet room with soft daylight.',
          ...(referenceCount > 0 && {
            resourceRefs: references.map((reference) => ({
              id: `attached-${reference.id}`,
              assetId: reference.id,
              assetVersion: reference.latestVersion,
              mediaType: reference.mediaType,
              name: reference.name,
              attached: true,
            })),
          }),
          parameters: initialParameters ?? {
            resolution:
              mediaType === 'image' ? '1k' : modelAlias === 'minimax-h3' ? '768p' : '720p',
            aspectRatio: '16:9',
            duration: 5,
          },
        },
      },
    ],
    edges: [],
  });
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.addInitScript((user) => {
    localStorage.setItem('multimodal-canvas:auth-session', JSON.stringify({ user }));
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
  }, user);
  await page.context().routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url());
    // 只模拟 Vite 握手，不建立真实 WebSocket 或转发业务消息。
    if (url.host === webUrl.host && url.pathname === '/' && url.searchParams.has('token')) {
      socket.send(JSON.stringify({ type: 'connected' }));
      return;
    }
    errors.push(`已阻断未声明 WebSocket：${url.origin}${url.pathname}`);
    socket.close({ code: 1008, reason: 'Only the isolated Vite handshake is allowed' });
  });
  await page.context().route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (!path.startsWith('/v1/')) {
      if (
        url.origin === webOrigin &&
        method === 'GET' &&
        !['fetch', 'xhr', 'eventsource'].includes(request.resourceType()) &&
        (path === `/projects/${project.id}` ||
          /^\/(?:@vite\/|@id\/|@fs\/|@react-refresh$|src\/|node_modules\/|assets\/|brand\/|favicon\.)/.test(
            path,
          ))
      )
        return route.continue();
      errors.push(`已阻断未声明网络请求：${method} ${url.origin}${path}`);
      return route.abort('blockedbyclient');
    }
    requests.push({ method, path });
    if (method === 'GET' && path === '/v1/account/newapi')
      return json(route, { account: { status: 'active', groups: [], credits: 120 } });
    if (method === 'GET' && path === '/v1/auth/me')
      return json(route, { user, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    if (method === 'GET' && path === '/v1/projects') return json(route, { projects: [project] });
    if (method === 'GET' && path === `/v1/projects/${project.id}`) return json(route, { project });
    if (path === `/v1/projects/${project.id}/canvas`) {
      if (method === 'PATCH')
        canvas = canvasDocumentSchema.parse({
          ...request.postDataJSON(),
          revision: canvas.revision + 1,
        });
      if (method === 'GET' || method === 'PATCH') return json(route, { canvas });
    }
    if (method === 'GET' && path === `/v1/projects/${project.id}/events`)
      return route.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    if (method === 'GET' && path === `/v1/projects/${project.id}/runs`)
      return json(route, { runs: [] });
    if (method === 'GET' && path === `/v1/projects/${project.id}/models/defaults`)
      return json(route, { defaults: {}, resolvedDefaults: {} });
    if (method === 'GET' && path === '/v1/settings/ai')
      return json(route, { settings: { defaultModels: {}, timeoutMs: 900_000 } });
    if (method === 'GET' && path === '/v1/prompt-skills') return json(route, { skills: [] });
    if (method === 'GET' && path === '/v1/assets') return json(route, { assets: references });
    if (
      method === 'GET' &&
      references.some(
        ({ contentUrl }) =>
          path === contentUrl || path === contentUrl.replace('/content', '/derivatives/thumbnail'),
      )
    )
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=',
          'base64',
        ),
      });
    if (method === 'GET' && path === '/v1/models')
      return json(route, {
        models: modelMenu?.models ?? [
          {
            id: modelAlias,
            name: '参数回归模型',
            mediaTypes: [mediaType],
            credentialId: 'synthetic-parameter-credential',
            group: 'synthetic',
            available: true,
            capabilities: {
              video: {
                resolutions: ['480p', '720p', '768p', '1080p'],
                aspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
              },
            },
          },
          {
            id: 'synthetic-long-model',
            name: longModelName,
            mediaTypes: ['video'],
            credentialId: 'synthetic-parameter-credential',
            group: 'synthetic',
            available: true,
          },
        ],
      });
    // 未提供生成路由；误点或新增未知请求都会失败，不会到达真实服务。
    errors.push(`未声明的 Mock 接口：${method} ${path}`);
    return route.abort('blockedbyclient');
  });
  await page.goto(`/projects/${project.id}`);
  await selectParameterNode(page);
  return {
    errors,
    requests,
    parameters: () => canvas.nodes[0]!.data.parameters,
    node: () => canvas.nodes[0]!,
  };
}

/** 选择合成节点并等缩放收敛；刷新回读仍沿用同一内存画布。 */
async function selectParameterNode(page: Page) {
  const node = page.locator('.react-flow__node[data-id="parameter-node"]');
  await expect(node).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() =>
      page
        .locator('.react-flow__viewport')
        .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a),
    )
    .toBeCloseTo(0.9, 3);
  const box = (await node.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator('.quick-editor-overlay')).toBeVisible();
}

/** 按用户路径进入快捷或完整编辑器，再打开共享的媒体参数页。 */
async function openParameters(page: Page, presentation: '快捷' | '完整') {
  if (presentation === '完整') await page.getByRole('button', { name: '打开完整编辑器' }).click();
  await page.getByRole('button', { name: '媒体参数', exact: true }).click();
  const panel = page.getByRole('region', { name: '生成参数' });
  await expect(panel).toBeVisible();
  return panel;
}

/** 检查真实绘制层级；仅存在于 DOM 或 boundingBox 可见不能证明控件没被覆盖。 */
async function expectUnobstructed(target: Locator) {
  await expect(target).toBeVisible();
  await expect
    .poll(() =>
      target.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return Boolean(hit && element.contains(hit));
      }),
    )
    .toBe(true);
}

/** 短枚举须单行完整显示；自动比例的完整说明允许换行，但不能裁切或省略。 */
async function expectSingleLineOptions(list: Locator, wrappingDescriptions: string[] = []) {
  const text = list.locator('.node-quick-editor-option-copy').locator('strong, small');
  await expect(text.first()).toBeVisible();
  const measurements = await text.evaluateAll((elements) =>
    elements.map((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return {
        text: element.textContent,
        lines: range.getClientRects().length,
        clipped: element.scrollWidth > element.clientWidth + 1,
      };
    }),
  );
  expect(
    measurements.filter(
      (item) =>
        (item.lines !== 1 && !wrappingDescriptions.includes(item.text ?? '')) || item.clipped,
    ),
  ).toEqual([]);
}

/** 量实际绘制的边界，确认比例按钮在参数卡内完整铺开。 */
async function expectAspectLayout(group: Locator) {
  await expect(group).toBeInViewport({ ratio: 1 });
  const buttons = group.getByRole('button');
  const measurements = await buttons.evaluateAll((elements) => {
    const groupBounds = elements[0]!
      .parentElement!.closest('[role="group"]')!
      .getBoundingClientRect();
    return elements.map((element) => {
      const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
      const label = element.getAttribute('aria-label') ?? element.textContent ?? '';
      const text = document.createRange();
      text.selectNodeContents(element);
      return {
        label,
        left,
        right,
        top,
        bottom,
        width,
        height,
        withinGroup:
          left >= groupBounds.left - 1 &&
          right <= groupBounds.right + 1 &&
          top >= groupBounds.top - 1 &&
          bottom <= groupBounds.bottom + 1,
        clipsLabel: Array.from(text.getClientRects()).some(
          (rect) => rect.left < left - 1 || rect.right > right + 1 || rect.bottom > bottom + 1,
        ),
      };
    });
  });
  expect(measurements.length).toBeGreaterThanOrEqual(6);
  for (const [index, button] of measurements.entries()) {
    expect(button.width, button.label).toBeGreaterThan(0);
    expect(button.height, button.label).toBeGreaterThan(0);
    expect(button.withinGroup, button.label).toBe(true);
    expect(button.clipsLabel, button.label).toBe(false);
    for (const other of measurements.slice(index + 1)) {
      const overlaps =
        Math.min(button.right, other.right) - Math.max(button.left, other.left) > 1 &&
        Math.min(button.bottom, other.bottom) - Math.max(button.top, other.top) > 1;
      expect(overlaps, `${button.label} / ${other.label}`).toBe(false);
    }
  }
}

async function expectAspectPreview(button: Locator, expectedRatio: number) {
  const drawing = button.locator('.node-quick-editor-aspect-preview rect');
  await expect(drawing).toBeVisible();
  const ratio = await drawing.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return bounds.width / bounds.height;
  });
  expect(ratio).toBeCloseTo(expectedRatio, 2);
}

async function expectAspectSelected(group: Locator, name: string) {
  await expect(group.getByRole('button', { name, exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(group.locator('button[aria-pressed="true"]')).toHaveCount(1);
}

test.afterEach(async ({ page }, testInfo) => {
  await page.screenshot({ path: testInfo.outputPath('parameter-overlays.png'), fullPage: true });
});

for (const presentation of ['快捷', '完整'] as const) {
  test(`${presentation}参数页内嵌时长支持键盘、自动和清除，Escape 关闭参数页`, async ({
    page,
    baseURL,
  }, testInfo) => {
    const fixture = await installFixture(page, baseURL);
    const panel = await openParameters(page, presentation);
    const card = panel.getByRole('group', { name: '视频时长', exact: true });
    const input = card.getByRole('spinbutton', { name: '自定义时长（秒）', exact: true });
    const slider = card.getByRole('slider', { name: '视频时长（秒）', exact: true });
    const automatic = card.getByRole('button', { name: '自动时长', exact: true });
    const clear = card.getByRole('button', { name: '清除时长', exact: true });
    await expect(slider).toHaveClass(/ant-slider-handle/);
    await expect(slider).toHaveAttribute('aria-valuemin', '5');
    await expect(slider).toHaveAttribute('aria-valuemax', '45');
    await expect(slider).toHaveAttribute('aria-orientation', 'horizontal');
    await expect(slider).toHaveAttribute('aria-valuenow', '5');
    await expect(card).toBeInViewport({ ratio: 1 });
    for (const seconds of [12, 15, 30, 45]) {
      const mark = card.getByRole('button', { name: `选择 ${seconds} 秒`, exact: true });
      await expect(mark).toHaveText(String(seconds));
      await expect(mark).toBeInViewport({ ratio: 1 });
    }
    for (const control of [slider, input, automatic, clear]) await expectUnobstructed(control);
    await page.screenshot({ path: testInfo.outputPath('duration-open.png'), fullPage: true });
    await slider.press('End');
    await expect(slider).toHaveAttribute('aria-valuenow', '45');
    await expect.poll(() => fixture.parameters()?.duration).toBe(45);
    await expect(panel).toBeVisible();
    await slider.press('Home');
    await expect(slider).toHaveAttribute('aria-valuenow', '5');
    for (let second = 5; second < 12; second++) {
      await slider.press('ArrowRight');
      await expect(slider).toHaveAttribute('aria-valuenow', String(second + 1));
    }
    await expect(slider).toHaveAttribute('aria-valuenow', '12');
    await expect.poll(() => fixture.parameters()?.duration).toBe(12);
    await automatic.click();
    await expect.poll(() => fixture.parameters()?.duration).toBe(-1);
    await expect(input).toHaveValue('-1');
    await expect(panel).toBeVisible();
    await expect(slider).toHaveAttribute('aria-valuenow', '10');
    await expect(automatic).toHaveAttribute('aria-pressed', 'true');
    await clear.click();
    await expect.poll(() => fixture.parameters()?.duration).toBeUndefined();
    await expect(input).toHaveValue('');
    await expect(panel).toBeVisible();
    await expect(slider).toHaveAttribute('aria-valuenow', '10');
    await expect(clear).toBeDisabled();
    await slider.press('Home');
    for (let second = 5; second < 12; second++) await slider.press('ArrowRight');
    await expect.poll(() => fixture.parameters()?.duration).toBe(12);
    await slider.press('Escape');
    await expect(panel).toBeHidden();
    await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
    if (presentation === '完整')
      await expect(page.locator('.node-quick-editor-dialog')).toBeVisible();
    expect(fixture.errors).toEqual([]);
    expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
  });

  for (const modelAlias of ['wan3.0-video', 'minimax-h3']) {
    test(`${presentation} ${modelAlias} 参数卡内直接选择比例，清晰度仍紧凑排列`, async ({
      page,
      baseURL,
    }, testInfo) => {
      const fixture = await installFixture(page, baseURL, modelAlias);
      const panel = await openParameters(page, presentation);
      const ratios = panel.getByRole('group', { name: '视频比例', exact: true });
      await expectAspectSelected(ratios, '16:9');
      if (modelAlias === 'minimax-h3') {
        for (const name of ['16:9', '21:9', '3:2', '4:3'])
          await expect(ratios.getByRole('button', { name, exact: true })).toBeVisible();
      }
      await page.screenshot({ path: testInfo.outputPath('ratios-open.png'), fullPage: true });
      const name = modelAlias === 'minimax-h3' ? '21:9' : '自动比例';
      const target = ratios.getByRole('button', { name, exact: true });
      await expectUnobstructed(target);
      await target.click();
      await expectAspectSelected(ratios, name);
      await expect(panel).toBeVisible();
      await expect(page.getByRole('listbox', { name: '视频比例选项', exact: true })).toHaveCount(0);
      await expect
        .poll(() => fixture.parameters()?.aspectRatio)
        .toBe(modelAlias === 'minimax-h3' ? '21:9' : 'adaptive');
      const resolutions = panel.getByRole('group', { name: '视频清晰度', exact: true });
      const options = resolutions.getByRole('button', { name: /^\d+[pk]$/i });
      await expect(options).toHaveText(['360p', '480p', '720p', '768p', '1080p', '2K', '4K']);
      await expect(resolutions).toBeInViewport({ ratio: 1 });
      const optionsFit = await options.evaluateAll((buttons) =>
        buttons.every((button) => button.scrollWidth <= button.clientWidth + 1),
      );
      expect(optionsFit).toBe(true);
      const initialResolution = resolutions.getByRole('button', {
        name: modelAlias === 'minimax-h3' ? '768p' : '720p',
        exact: true,
      });
      const highDefinition = resolutions.getByRole('button', { name: '1080p', exact: true });
      await expect(initialResolution).toHaveAttribute('aria-pressed', 'true');
      await expectUnobstructed(highDefinition);
      await highDefinition.press('Enter');
      await expect(highDefinition).toBeFocused();
      await expect(highDefinition).toHaveAttribute('aria-pressed', 'true');
      await expect(initialResolution).toHaveAttribute('aria-pressed', 'false');
      await expect(panel).toBeVisible();
      await expect(page.getByRole('listbox', { name: '视频清晰度选项', exact: true })).toHaveCount(
        0,
      );
      await expect.poll(() => fixture.parameters()?.resolution).toBe('1080p');
      await highDefinition.press('Escape');
      await expect(panel).toBeHidden();
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
      if (presentation === '完整')
        await expect(page.locator('.node-quick-editor-dialog')).toBeVisible();
      expect(fixture.errors).toEqual([]);
      expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
    });
  }
}

test('历史 2160p 视频保留摘要和保存值，修改比例并刷新后仍为旧档', async ({ page, baseURL }) => {
  const initial = { resolution: '2160p', aspectRatio: '16:9', duration: 5 };
  const fixture = await installFixture(page, baseURL, 'wan3.0-video', 'video', initial);
  const summary = page.getByRole('button', { name: '媒体参数', exact: true });
  await expect(summary).toHaveText('2160p · 16:9 · 5s');
  const panel = await openParameters(page, '快捷');
  const resolutions = panel.getByRole('group', { name: '视频清晰度', exact: true });
  await expect(resolutions.getByRole('button', { name: '2160p', exact: true })).toHaveCount(0);
  await expect(resolutions.getByRole('button', { name: '4K', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(fixture.parameters()).toStrictEqual(initial);
  expect(fixture.requests.filter((request) => request.method === 'PATCH')).toEqual([]);

  const ratios = panel.getByRole('group', { name: '视频比例', exact: true });
  await ratios.getByRole('button', { name: '9:16', exact: true }).click();
  await expectAspectSelected(ratios, '9:16');
  const saved = { ...initial, aspectRatio: '9:16' };
  await expect.poll(() => fixture.parameters()).toStrictEqual(saved);
  await expect(summary).toHaveText('2160p · 9:16 · 5s');

  await page.reload();
  await selectParameterNode(page);
  await expect(summary).toHaveText('2160p · 9:16 · 5s');
  expect(fixture.parameters()).toStrictEqual(saved);
  expect(fixture.errors).toEqual([]);
  expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
});

for (const presentation of ['快捷', '完整'] as const) {
  test(`${presentation}模型搜索逐字刷新，不依赖失焦，回车只选中匹配模型`, async ({
    page,
    baseURL,
  }) => {
    const fixture = await installFixture(page, baseURL);
    if (presentation === '完整') await page.getByRole('button', { name: '打开完整编辑器' }).click();
    const trigger = page.getByRole('combobox', { name: /^模型：/ });
    await trigger.click();
    const search = page.getByRole('textbox', { name: '搜索模型', exact: true });
    const options = page
      .getByRole('listbox', { name: '模型选项', exact: true })
      .getByRole('option');
    await expect(options).toHaveCount(2);
    await search.click();
    await page.keyboard.insertText('验证');
    await expect(search).toBeFocused();
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText(longModelName);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await expect(options).toHaveCount(2);
    await search.pressSequentially('SYNTHETIC');
    await expect(options).toHaveCount(2);
    await search.pressSequentially('-l');
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText(longModelName);
    await search.pressSequentially('x');
    await expect(page.getByText('未找到匹配模型')).toBeVisible();
    await search.press('Enter');
    await expect(search).toBeFocused();
    await expect(trigger).toHaveAttribute('aria-label', '模型：参数回归模型 · synthetic');
    await search.press('Backspace');
    await expect(options).toHaveCount(1);
    await search.press('Enter');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toHaveAttribute('aria-label', `模型：${longModelName} · synthetic`);
    await trigger.click();
    await expect(search).toHaveValue('');
    await expect(options).toHaveCount(2);
    await search.click();
    await search.press('Escape');
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toBeVisible();
    expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
    expect(fixture.errors).toEqual([]);
  });

  test(`${presentation}模型列表分组只显示一次，切换模型不触发生成`, async ({
    page,
    baseURL,
  }, info) => {
    const fixture = await installFixture(page, baseURL);
    if (presentation === '完整') {
      await page.getByRole('button', { name: '打开完整编辑器' }).click();
    }
    const trigger = page.getByRole('combobox', { name: /^模型：/ });
    await expect(trigger).toHaveAttribute('aria-label', '模型：参数回归模型 · synthetic');
    await trigger.click();
    const models = page.getByRole('listbox', { name: '模型选项', exact: true });
    await expect(models.getByText('synthetic', { exact: true })).toHaveCount(1);
    await expect(models.getByRole('option')).toHaveCount(2);
    await expect(models.locator('small')).toHaveCount(0);
    const target = models.getByRole('option', { name: `${longModelName} synthetic`, exact: true });
    await page.screenshot({ path: info.outputPath('model-groups.png'), fullPage: true });
    await target.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(trigger).toHaveAttribute('aria-label', `模型：${longModelName} · synthetic`);
    expect(fixture.errors).toEqual([]);
    expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
  });
}

for (const { presentation, viewport } of [
  { presentation: '快捷', viewport: { width: 1366, height: 768 } },
  { presentation: '完整', viewport: { width: 1024, height: 600 } },
] as const) {
  test(`${presentation}视频参数页在视口内滚动至素材登记表，Escape 归还焦点`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize(viewport);
    const fixture = await installFixture(
      page,
      baseURL,
      'wan3.0-video',
      'video',
      undefined,
      undefined,
      8,
    );
    const panel = await openParameters(page, presentation);
    const scrollMetrics = () =>
      panel.evaluate((element) => ({
        top: element.scrollTop,
        max: element.scrollHeight - element.clientHeight,
        height: element.getBoundingClientRect().height,
      }));
    await expect(panel).toBeInViewport({ ratio: 1 });
    expect((await scrollMetrics()).height).toBeLessThanOrEqual(
      Math.min(460, viewport.height * 0.72),
    );
    expect((await scrollMetrics()).top).toBe(0);

    const moreSettings = panel.getByRole('button', { name: /更多设置/, expanded: false });
    await moreSettings.press('Enter');
    await expect(panel.getByRole('button', { name: /更多设置/, expanded: true })).toBeFocused();
    await expect(panel.getByRole('group', { name: '素材编号语法' })).toBeAttached();

    const registry = panel.locator('[aria-label="素材登记表"]');
    await expect(registry.getByRole('listitem')).toHaveCount(8);
    const lastReference = registry.getByText('合成参考 8', { exact: true });
    await expect(lastReference).not.toBeInViewport();
    expect((await scrollMetrics()).max).toBeGreaterThan(0);
    await panel.press('End');
    await expect
      .poll(async () => {
        const { top, max } = await scrollMetrics();
        return Math.abs(max - top);
      })
      .toBeLessThanOrEqual(1);
    await expect(lastReference).toBeInViewport({ ratio: 1 });
    await expect(panel).toBeInViewport({ ratio: 1 });

    await panel.press('Escape');
    await expect(panel).toBeHidden();
    await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
    expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
    expect(fixture.errors).toEqual([]);
  });
}

/** 浮层的选中行可能已挂载但被滚动容器裁切，直接比较当前绘制边界。 */
async function modelOptionInScrollport(option: Locator) {
  return option.evaluate((element) => {
    const scrollport = element.closest('.ant-select-dropdown-list-holder');
    if (!scrollport) throw new Error('缺少模型滚动容器');
    const row = element.getBoundingClientRect();
    const bounds = scrollport.getBoundingClientRect();
    return (
      row.top >= bounds.top - 1 &&
      row.bottom <= bounds.bottom + 1 &&
      row.left >= bounds.left - 1 &&
      row.right <= bounds.right + 1
    );
  });
}

for (const presentation of ['桌面快捷', '窄屏完整'] as const) {
  test(`${presentation}当前模型定位使用分组凭据并保留手动滚动`, async ({ page, baseURL }) => {
    const theme = presentation === '桌面快捷' ? 'dark' : 'light';
    await page.addInitScript(
      (theme) => localStorage.setItem('multimodal-canvas:theme', theme),
      theme,
    );
    const modelAlias = 'synthetic-shared-model';
    const commonName = '同名合成模型';
    const groups = ['合成甲组', '合成中间组', '合成乙组'];
    const credentials = ['synthetic-first', 'synthetic-middle', 'synthetic-last'];
    const models = groups.flatMap((group, groupIndex) =>
      Array.from({ length: 24 }, (_, index): ModelEntry => {
        const duplicate = (groupIndex === 0 && index === 16) || (groupIndex === 2 && index === 5);
        return {
          id: duplicate ? modelAlias : `synthetic-${groupIndex}-${index}`,
          name: duplicate ? commonName : `${group}模型 ${index + 1}`,
          group,
          credentialId: credentials[groupIndex],
          ...(groupIndex === 0 ? { recommended: true, recommendedOrder: index } : {}),
          mediaTypes: ['video'],
          available: true,
        };
      }),
    );
    const fixture = await installFixture(
      page,
      baseURL,
      modelAlias,
      'video',
      {},
      {
        models,
        credentialId: credentials[2]!,
      },
    );
    if (presentation === '窄屏完整') {
      await page.getByRole('button', { name: '打开完整编辑器' }).click();
      await page.setViewportSize({ width: 390, height: 844 });
    }
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

    const trigger = page.getByRole('combobox', { name: /^模型：/ });
    const list = page.getByRole('listbox', { name: '模型选项', exact: true });
    const scrollport = page
      .locator('.node-parameter-popup-shell')
      .filter({ has: list })
      .locator('.ant-select-dropdown-list-holder');
    const earlier = list.getByRole('option', { name: `${commonName} ${groups[0]}` });
    const later = list.getByRole('option', { name: `${commonName} ${groups[2]}`, exact: true });
    const scrollTop = () => scrollport.evaluate((element) => element.scrollTop);
    const expectLocated = async (selected: Locator, unselected: Locator) => {
      await expect(selected).toHaveAttribute('aria-selected', 'true');
      await expect(unselected).toHaveAttribute('aria-selected', 'false');
      await expect(list.getByRole('option', { selected: true })).toHaveCount(1);
      await expect.poll(() => modelOptionInScrollport(selected)).toBe(true);
      await expectUnobstructed(selected);
      const unselectedBackground = await unselected.evaluate(
        (element) => getComputedStyle(element).backgroundColor,
      );
      const unselectedNameColor = await unselected
        .locator('strong')
        .evaluate((element) => getComputedStyle(element).color);
      await expect(selected).not.toHaveCSS('background-color', unselectedBackground);
      await expect(selected.locator('strong')).not.toHaveCSS('color', unselectedNameColor);
      await expect(selected.locator('strong')).toHaveCSS(
        'color',
        await selected.evaluate((element) => getComputedStyle(element).color),
      );
    };

    await expect(trigger).toHaveAttribute('aria-label', `模型：${commonName} · ${groups[2]}`);
    await trigger.click();
    await expect(list.getByRole('option')).toHaveCount(models.length);
    expect(await scrollport.evaluate((element) => element.scrollHeight)).toBeGreaterThan(
      await scrollport.evaluate((element) => element.clientHeight),
    );
    await expectLocated(later, earlier);
    const laterScroll = await scrollTop();
    expect(laterScroll).toBeGreaterThan(0);

    await scrollport.hover();
    await page.mouse.wheel(0, -10_000);
    await expect.poll(scrollTop).toBe(0);
    await page.getByRole('textbox', { name: '搜索模型', exact: true }).focus();
    await expect.poll(() => modelOptionInScrollport(later)).toBe(false);
    expect(await scrollTop()).toBe(0);
    await expect(later).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Escape');
    await expect(list).toBeHidden();

    await trigger.click();
    await expectLocated(later, earlier);
    await earlier.click();
    await expect(list).toBeHidden();
    await expect(trigger).toHaveAttribute('aria-label', `模型：${commonName} · ${groups[0]}`);
    await expect
      .poll(() => fixture.node().data)
      .toMatchObject({
        modelAlias,
        credentialId: credentials[0],
      });

    await trigger.press('Enter');
    await expectLocated(earlier, later);
    await expect(earlier.getByText('优先推荐')).toBeVisible();
    expect(await scrollTop()).toBeGreaterThan(0);
    expect(await scrollTop()).toBeLessThan(laterScroll);
    expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
    expect(fixture.errors).toEqual([]);
  });
}

test('模型长名称保持单列完整换行，不受短枚举排版影响', async ({ page, baseURL }) => {
  const fixture = await installFixture(page, baseURL);
  await page.getByRole('combobox', { name: /^模型：/ }).click();
  const models = page.getByRole('listbox', { name: '模型选项', exact: true });
  const option = models.getByRole('option', { name: new RegExp(`^${longModelName}`) });
  const label = option.locator('strong');
  await expect(label).toHaveText(longModelName);
  const layout = await label.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return {
      lines: range.getClientRects().length,
      clipped: element.scrollWidth > element.clientWidth + 1,
    };
  });
  expect(layout.lines).toBeGreaterThan(1);
  expect(layout.clipped).toBe(false);
  expect(fixture.errors).toEqual([]);
  expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
});

for (const width of [1440, 1366]) {
  for (const presentation of ['快捷', '完整'] as const) {
    test(`${width} PC ${presentation}图片三档分辨率直接选择并按档位保存`, async ({
      page,
      baseURL,
    }, info) => {
      await page.setViewportSize({ width, height: 900 });
      const fixture = await installFixture(page, baseURL, 'synthetic-image', 'image', {
        aspectRatio: '16:9',
      });
      const panel = await openParameters(page, presentation);
      const group = panel.getByRole('group', { name: '图片分辨率', exact: true });
      const tiers = ['1K', '2K', '4K'];
      const buttons = group.getByRole('button');
      await expect(buttons).toHaveText(tiers);
      await expect(group.getByText('未设置', { exact: true })).toBeVisible();
      await expect(group.locator('button[aria-pressed="true"]')).toHaveCount(0);
      expect(fixture.requests.filter((request) => request.method === 'PATCH')).toEqual([]);
      await expect(group).toBeInViewport({ ratio: 1 });
      const bounds = await buttons.evaluateAll((elements) =>
        elements.map((element) => {
          const { x, y, width } = element.getBoundingClientRect();
          return { x, y, width };
        }),
      );
      expect(new Set(bounds.map(({ y }) => Math.round(y))).size).toBe(1);
      const widths = bounds.map(({ width }) => width);
      expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
      expect(bounds[1]!.x).toBeGreaterThan(bounds[0]!.x + bounds[0]!.width);
      expect(bounds[2]!.x).toBeGreaterThan(bounds[1]!.x + bounds[1]!.width);
      await page.screenshot({
        path: info.outputPath('image-resolution-three-tiers.png'),
        animations: 'disabled',
      });
      for (const tier of tiers) {
        const button = group.getByRole('button', { name: tier, exact: true });
        await expectUnobstructed(button);
        await button.click();
        await expect(button).toHaveAttribute('aria-pressed', 'true');
        await expect(group.locator('button[aria-pressed="true"]')).toHaveCount(1);
        await expect(panel.getByLabel('请求尺寸')).toHaveText(tier);
        await expect(panel).toBeVisible();
        await expect(
          page.getByRole('listbox', { name: '图片分辨率选项', exact: true }),
        ).toHaveCount(0);
        await expect
          .poll(() => fixture.parameters())
          .toStrictEqual({ size: tier, aspectRatio: '16:9' });
      }
      expect(fixture.errors).toEqual([]);
      expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
    });
  }
}

test('固定图片的历史尺寸在打开参数卡和键盘浏览比例时保持原样', async ({ page, baseURL }) => {
  const fixture = await installFixture(page, baseURL, 'gpt-image-1', 'image', {
    size: '1024x1024',
  });
  const panel = await openParameters(page, '快捷');
  const ratios = panel.getByRole('group', { name: '图片比例', exact: true });
  await expectAspectSelected(ratios, '1:1');
  await ratios.getByRole('button', { name: '1:1', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(ratios.locator('button:focus')).toHaveCount(1);
  await expectAspectSelected(ratios, '1:1');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
  expect(fixture.parameters()).toEqual({ size: '1024x1024' });
  expect(fixture.requests.filter((request) => request.method === 'PATCH')).toEqual([]);
  expect(fixture.errors).toEqual([]);
  expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
});

test('完整图片编辑器按已有像素尺寸换算比例，键盘选择后保存并刷新回显', async ({
  page,
  baseURL,
}) => {
  const fixture = await installFixture(page, baseURL, 'synthetic-image', 'image', {
    size: '1024x1024',
  });
  const panel = await openParameters(page, '完整');
  const ratios = panel.getByRole('group', { name: '图片比例', exact: true });
  await expectAspectSelected(ratios, '1:1');
  expect(fixture.requests.filter((request) => request.method === 'PATCH')).toEqual([]);

  await ratios.getByRole('button', { name: '16:9', exact: true }).click();
  await expectAspectSelected(ratios, '16:9');
  await expect(panel).toBeVisible();
  await expect.poll(() => fixture.parameters()).toStrictEqual({ size: '1024x576' });

  const portrait = ratios.getByRole('button', { name: '9:16', exact: true });
  await portrait.press('Enter');
  await expect(portrait).toBeFocused();
  await expectAspectSelected(ratios, '9:16');
  await expect(panel).toBeVisible();
  await expect.poll(() => fixture.parameters()).toStrictEqual({ size: '576x1024' });

  await page.reload();
  await selectParameterNode(page);
  await openParameters(page, '完整');
  await expectAspectSelected(ratios, '9:16');
  expect(fixture.parameters()).toStrictEqual({ size: '576x1024' });
  expect(fixture.errors).toEqual([]);
  expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
});

test('Midjourney 参数卡顶部直接选择比例并在刷新后保留独立 MJ 参数', async ({ page, baseURL }) => {
  const midjourney = { stylize: 150, chaos: 10 };
  const fixture = await installFixture(page, baseURL, 'Midjourney v8.2-2K', 'image', {
    size: '2K',
    aspectRatio: '16:9',
    midjourney,
  });
  const panel = await openParameters(page, '快捷');
  const ratios = panel.getByRole('group', { name: '图片比例', exact: true });
  await expectAspectSelected(ratios, '16:9');
  await ratios.getByRole('button', { name: '9:16', exact: true }).click();
  await expectAspectSelected(ratios, '9:16');
  await expect(panel).toBeVisible();
  await expect(page.getByRole('listbox', { name: '图片比例选项', exact: true })).toHaveCount(0);
  await expect
    .poll(() => fixture.parameters())
    .toEqual({ size: '2K', aspectRatio: '9:16', midjourney });
  await page.reload();
  await selectParameterNode(page);
  await openParameters(page, '快捷');
  await expectAspectSelected(ratios, '9:16');
  expect(fixture.parameters()?.midjourney).toEqual(midjourney);
  expect(fixture.errors).toEqual([]);
  expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1366, height: 768 },
]) {
  for (const presentation of ['快捷', '完整'] as const) {
    for (const mediaType of ['image', 'video'] as const) {
      const mediaLabel = mediaType === 'image' ? '图片' : '视频';
      test(`${viewport.width}×${viewport.height} ${presentation}${mediaLabel}比例按钮布局完整，保存及键盘不改变节点尺寸`, async ({
        page,
        baseURL,
      }, info) => {
        await page.setViewportSize(viewport);
        const fixture = await installFixture(
          page,
          baseURL,
          mediaType === 'image' ? 'synthetic-image' : 'wan3.0-video',
          mediaType,
          {},
        );
        const node = page.locator('.react-flow__node[data-id="parameter-node"]');
        const initialBounds = (await node.boundingBox())!;
        const panel = await openParameters(page, presentation);
        const ratios = panel.getByRole('group', { name: `${mediaLabel}比例`, exact: true });
        const landscape = ratios.getByRole('button', { name: '16:9', exact: true });
        const portrait = ratios.getByRole('button', { name: '9:16', exact: true });
        await expect(ratios.locator('button[aria-pressed="true"]')).toHaveCount(0);
        expect(fixture.requests.filter((request) => request.method === 'PATCH')).toEqual([]);
        await expectAspectLayout(ratios);
        if (mediaType === 'video') {
          const automatic = ratios.getByRole('button', { name: '自动比例', exact: true });
          await expect(automatic).toBeVisible();
          await expect(automatic.locator('.node-quick-editor-aspect-preview rect')).not.toHaveCSS(
            'stroke-dasharray',
            'none',
          );
        }
        await page.screenshot({
          path: info.outputPath('aspect-buttons.png'),
          animations: 'disabled',
          fullPage: true,
        });
        await expectUnobstructed(landscape);
        await landscape.click();
        await expectAspectSelected(ratios, '16:9');
        await expectAspectPreview(landscape, 16 / 9);
        await expect(panel).toBeVisible();
        await expect(
          page.getByRole('listbox', { name: `${mediaLabel}比例选项`, exact: true }),
        ).toHaveCount(0);
        await expect.poll(() => fixture.parameters()).toStrictEqual({ aspectRatio: '16:9' });
        await portrait.focus();
        await expect(portrait).toBeFocused();
        await page.keyboard.press('Enter');
        await expectAspectSelected(ratios, '9:16');
        await expectAspectPreview(portrait, 9 / 16);
        await expect(landscape).toHaveAttribute('aria-pressed', 'false');
        await expect(panel).toBeVisible();
        await expect(portrait).toBeFocused();
        await expect.poll(() => fixture.parameters()).toStrictEqual({ aspectRatio: '9:16' });
        await page.keyboard.press('Escape');
        await expect(panel).toBeHidden();
        await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
        await page.reload();
        await selectParameterNode(page);
        await openParameters(page, presentation);
        await expectAspectSelected(ratios, '9:16');
        expect(fixture.parameters()).toStrictEqual({ aspectRatio: '9:16' });
        await expectAspectPreview(portrait, 9 / 16);
        await page.screenshot({
          path: info.outputPath('aspect-selected-restored.png'),
          animations: 'disabled',
          fullPage: true,
        });
        const updatedBounds = (await node.boundingBox())!;
        expect(updatedBounds.width).toBeCloseTo(initialBounds.width, 2);
        expect(updatedBounds.height).toBeCloseTo(initialBounds.height, 2);
        expect(fixture.node()).toMatchObject({ width: 320, height: 180 });
        expect(fixture.errors).toEqual([]);
        expect(fixture.requests.filter((request) => request.method === 'POST')).toEqual([]);
      });
    }
  }
}
