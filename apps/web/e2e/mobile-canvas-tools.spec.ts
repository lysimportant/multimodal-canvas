import { writeFile } from 'node:fs/promises';
import { expect, test as base, type Locator, type Page, type TestInfo } from '@playwright/test';
import { installFixture, project } from './image-thumbnail-cache.helpers';

/** 运行时将 WEB_PORT 与 VITE_API_BASE_URL 设为同一独立本机端口，避免跨站 mock Cookie。 */
/** 常见与最窄手机视口，单位为 CSS 像素。 */
const phoneViewports = [
  { width: 320, height: 640 },
  { width: 390, height: 844 },
  { width: 600, height: 900 },
];
/** 四种创建入口始终留在底部胶囊，不随更多工具折叠。 */
const createNames = ['文字', '图片', '音频', '视频'].map((name) => `新建${name}生成节点`);
/** 手机平铺两组动作；桌面仅收纳节点动作。 */
const nodeNames = ['上传资产', '新建分组', '整理画布节点', '清空', '画布撤销', '画布重做'];
const systemNames = ['技能工作台', '搜索', '外观', '自动适配缩放'];
const actionNames = [...nodeNames, ...systemNames];
const desktopNames = [...createNames, '节点工具', ...systemNames];
const removedTools = /鼠标选择模式|平移与框选|取消框选|短视频复刻/;
/** 仅对内存项目执行画布写入，不调用真实 API 或 Provider。 */
type WorkspaceFixture = Awaited<ReturnType<typeof installFixture>>;

/** 手机胶囊与画布、右下角缩放控件的实测几何，单位为 CSS 像素。 */
type ToolbarGeometry = {
  viewport: { width: number; height: number };
  canvas: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  capsule: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  controls: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  centerOffset: number;
  bottomGap: number;
  controlsOverlap: { width: number; height: number; area: number };
};

/** 沿用移动工作区的小夹具与资源栏偏好，每例审计未隔离请求和浏览器错误。 */
const test = base.extend<{ workspace: WorkspaceFixture }>({
  workspace: [
    async ({ page, baseURL }, use, testInfo) => {
      const fixture = await installFixture(page, baseURL, {
        nodes: 2,
        imageNodes: 1,
        sidebarImages: 2,
      });
      await page.addInitScript(() => {
        localStorage.setItem('multimodal-canvas:resource-panel-collapsed', 'true');
        localStorage.setItem('multimodal-canvas:resource-panel-drawer-version', '1');
      });
      try {
        await page.goto(`/projects/${project.id}`);
        await expect(page.locator('.react-flow__node')).toHaveCount(2, { timeout: 15_000 });
        await use(fixture);
      } finally {
        const audit = { ...fixture.counts(), errors: fixture.errors };
        await testInfo.attach('api-isolation-audit.json', {
          contentType: 'application/json',
          body: JSON.stringify(audit, null, 2),
        });
        expect.soft(audit.blockedRequests, '不得调用生成或未隔离接口').toBe(0);
        expect.soft(audit.errors, '不得出现浏览器错误或未声明请求').toEqual([]);
      }
    },
    { auto: true },
  ],
});

test.use({ viewport: phoneViewports[0], serviceWorkers: 'block' });
test.setTimeout(60_000);

/** 校验容器没有横向溢出；1px 容差仅用于浏览器像素取整。 */
async function expectNoHorizontalOverflow(container: Locator) {
  await expect
    .poll(() => container.evaluate((element) => element.scrollWidth - element.clientWidth))
    .toBeLessThanOrEqual(1);
}

/** 读取真实布局矩形，避免仅凭 CSS 字符串判断手机定位。 */
async function readToolbarGeometry(page: Page): Promise<ToolbarGeometry> {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLElement>('.canvas-area');
    const capsule = document.querySelector<HTMLElement>('.canvas-node-tools.is-mobile');
    const controls = document.querySelector<HTMLElement>('.react-flow__controls');
    if (!canvas || !capsule || !controls) {
      throw new Error('手机胶囊、画布或缩放控件尚未渲染');
    }
    const canvasRect = canvas.getBoundingClientRect();
    const capsuleRect = capsule.getBoundingClientRect();
    const controlsRect = controls.getBoundingClientRect();
    const round = (value: number) => Math.round(value * 100) / 100;
    const serialize = (rect: DOMRect) => ({
      left: round(rect.left),
      top: round(rect.top),
      right: round(rect.right),
      bottom: round(rect.bottom),
      width: round(rect.width),
      height: round(rect.height),
    });
    const overlapWidth = Math.max(
      0,
      Math.min(capsuleRect.right, controlsRect.right) -
        Math.max(capsuleRect.left, controlsRect.left),
    );
    const overlapHeight = Math.max(
      0,
      Math.min(capsuleRect.bottom, controlsRect.bottom) -
        Math.max(capsuleRect.top, controlsRect.top),
    );
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      canvas: serialize(canvasRect),
      capsule: serialize(capsuleRect),
      controls: serialize(controlsRect),
      centerOffset: round(
        (capsuleRect.left + capsuleRect.right) / 2 - (canvasRect.left + canvasRect.right) / 2,
      ),
      bottomGap: round(canvasRect.bottom - capsuleRect.bottom),
      controlsOverlap: {
        width: round(overlapWidth),
        height: round(overlapHeight),
        area: round(overlapWidth * overlapHeight),
      },
    };
  });
}

/** 验证手机初始胶囊只含四种创建入口和折叠箭头，并完整落在视口内。 */
async function expectClosedPhoneTools(page: Page) {
  const capsule = page.locator('.canvas-node-tools');
  const create = capsule.getByRole('group', { name: '创建节点', exact: true });
  const arrow = capsule.getByRole('button', { name: '更多画布工具', exact: true });
  await expect(capsule.locator('button:visible')).toHaveCount(5);
  await expect(create.getByRole('button')).toHaveCount(4);
  for (const name of createNames) {
    await expect(create.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
  }
  await expect(arrow).toBeInViewport({ ratio: 1 });
  await expect(arrow).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('dialog', { name: '更多画布工具', exact: true })).toBeHidden();
  await expect(capsule).toBeInViewport({ ratio: 1 });
  // 透明提示气泡也计入 scrollWidth；胶囊按可见按钮边界检查，页面仍检查真实横向溢出。
  const contained = await capsule.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return [...element.querySelectorAll('button')].every((button) => {
      const rect = button.getBoundingClientRect();
      return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
    });
  });
  expect(contained, '五个按钮不得溢出胶囊边界').toBe(true);
  await expectNoHorizontalOverflow(page.locator('html'));
}

/** 保存当前视口并附加到报告，避免整页截图掩盖手机裁切。 */
async function screenshot(page: Page, testInfo: TestInfo, name: string) {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, animations: 'disabled' });
  await testInfo.attach(name, { path, contentType: 'image/png' });
}

for (const viewport of phoneViewports) {
  test.describe(`手机胶囊 ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test('相对画布水平居中、下移并避开右下角缩放控件', async ({ page }, testInfo) => {
      await expectClosedPhoneTools(page);
      const geometry = await readToolbarGeometry(page);
      await testInfo.attach('toolbar-geometry.json', {
        contentType: 'application/json',
        body: JSON.stringify(geometry, null, 2),
      });
      await writeFile(
        testInfo.outputPath('toolbar-geometry.json'),
        JSON.stringify(geometry, null, 2) + '\n',
        'utf8',
      );
      await screenshot(page, testInfo, 'phone-tools-placement');
      expect(Math.abs(geometry.centerOffset), '胶囊中心应与画布中心重合').toBeLessThanOrEqual(1);
      expect(geometry.bottomGap, '无 safe-area 时底距应从 18px 下移至 10px').toBe(10);
      expect(geometry.capsule.bottom, '胶囊底边应保留在实际视口内').toBeLessThanOrEqual(
        geometry.viewport.height - 10,
      );
      expect(geometry.controlsOverlap.area, '胶囊不得覆盖右下角缩放控件').toBe(0);
    });

    test('默认五个按钮，更多动作完整显示在箭头上方且无横向溢出', async ({ page }, testInfo) => {
      await expectClosedPhoneTools(page);
      await screenshot(page, testInfo, 'phone-tools-initial');
      const arrow = page.getByRole('button', { name: '更多画布工具', exact: true });
      await arrow.click();
      const popup = page.getByRole('dialog', { name: '更多画布工具', exact: true });
      await expect(arrow).toHaveAttribute('aria-expanded', 'true');
      await expect(popup).toBeVisible();
      await screenshot(page, testInfo, 'phone-tools-open');
      await expect(popup).toBeInViewport({ ratio: 1 });
      await expect(popup.getByRole('button', { name: removedTools })).toHaveCount(0);
      await expect(popup.getByRole('button')).toHaveCount(actionNames.length);
      for (const name of actionNames) {
        const action = popup.getByRole('button', { name, exact: true });
        await expect(action).toBeVisible();
        await expect(action).toBeInViewport({ ratio: 1 });
      }
      for (const name of createNames) {
        await expect(
          page.getByRole('group', { name: '创建节点', exact: true }).getByRole('button', {
            name,
            exact: true,
          }),
        ).toBeInViewport({ ratio: 1 });
      }
      await expect(popup.getByRole('button', { name: '画布撤销', exact: true })).toBeDisabled();
      await expect(popup.getByRole('button', { name: '画布重做', exact: true })).toBeDisabled();
      await expect(popup.getByRole('button', { name: '整理画布节点', exact: true })).toBeEnabled();
      await expectNoHorizontalOverflow(popup);
      await expectNoHorizontalOverflow(page.locator('html'));
      const popupBox = await popup.boundingBox();
      const arrowBox = await arrow.boundingBox();
      expect(popupBox).not.toBeNull();
      expect(arrowBox).not.toBeNull();
      expect(popupBox!.y + popupBox!.height).toBeLessThanOrEqual(arrowBox!.y + 1);
    });
  });
}

test('再次点击箭头、Escape 和画布外部点击均收起更多工具', async ({ page }) => {
  const arrow = page.getByRole('button', { name: '更多画布工具', exact: true });
  const popup = page.getByRole('dialog', { name: '更多画布工具', exact: true });
  await arrow.click();
  await expect(popup).toBeVisible();
  await arrow.click();
  await expectClosedPhoneTools(page);
  await arrow.click();
  await expect(popup).toBeVisible();
  await page.keyboard.press('Escape');
  await expectClosedPhoneTools(page);
  await arrow.click();
  await expect(popup).toBeVisible();
  const paneBox = await page.locator('.react-flow__pane').boundingBox();
  const popupBox = await popup.boundingBox();
  expect(paneBox).not.toBeNull();
  expect(popupBox).not.toBeNull();
  const outsidePoint = { x: paneBox!.x + 8, y: paneBox!.y + 8 };
  expect(
    outsidePoint.x < popupBox!.x ||
      outsidePoint.x > popupBox!.x + popupBox!.width ||
      outsidePoint.y < popupBox!.y ||
      outsidePoint.y > popupBox!.y + popupBox!.height,
    '外部点击坐标应位于更多工具浮层之外',
  ).toBe(true);
  await page.mouse.click(outsidePoint.x, outsidePoint.y);
  await expectClosedPhoneTools(page);
});

test('整理动作真实更新节点并收起，撤销重做保留历史与禁用状态', async ({ page, workspace }) => {
  const original = workspace.canvas().nodes;
  const writes = workspace.counts().canvasWrites;
  const arrow = page.getByRole('button', { name: '更多画布工具', exact: true });
  const popup = page.getByRole('dialog', { name: '更多画布工具', exact: true });
  await arrow.click();
  await popup.getByRole('button', { name: '整理画布节点', exact: true }).click();
  await expectClosedPhoneTools(page);
  await expect.poll(() => workspace.counts().canvasWrites).toBe(writes + 1);
  await expect
    .poll(() => workspace.canvas().nodes.map((node) => node.position))
    .not.toEqual(original.map((node) => node.position));
  const arranged = workspace.canvas().nodes;
  // 保存会补全缺省 mimeType；保留原有字段和尺寸即可，不禁止序列化补充元数据。
  expect(arranged.map(({ position: _position, ...node }) => node)).toMatchObject(
    original.map(({ position: _position, ...node }) => node),
  );
  await arrow.click();
  await expect(popup.getByRole('button', { name: '画布撤销', exact: true })).toBeEnabled();
  await expect(popup.getByRole('button', { name: '画布重做', exact: true })).toBeDisabled();
  await popup.getByRole('button', { name: '画布撤销', exact: true }).click();
  await expectClosedPhoneTools(page);
  await expect.poll(() => workspace.canvas().nodes).toMatchObject(original);
  await arrow.click();
  await expect(popup.getByRole('button', { name: '画布撤销', exact: true })).toBeDisabled();
  await expect(popup.getByRole('button', { name: '画布重做', exact: true })).toBeEnabled();
  await popup.getByRole('button', { name: '画布重做', exact: true }).click();
  await expectClosedPhoneTools(page);
  await expect.poll(() => workspace.canvas().nodes).toEqual(arranged);
});

test('嵌套外观与清空选项可访问，只切换外观而不执行清空', async ({ page, workspace }) => {
  await page.setViewportSize(phoneViewports[1]);
  const original = workspace.canvas();
  const writes = workspace.counts().canvasWrites;
  const arrow = page.getByRole('button', { name: '更多画布工具', exact: true });
  const popup = page.getByRole('dialog', { name: '更多画布工具', exact: true });
  await arrow.click();
  await popup.getByRole('button', { name: '外观', exact: true }).click();
  const appearance = page.getByRole('dialog', { name: '主题、画布背景与连接线', exact: true });
  await expect(appearance).toBeVisible();
  await appearance.getByRole('button', { name: '深色', exact: true }).click();
  await expect(appearance.getByRole('button', { name: '深色', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('multimodal-canvas:theme')))
    .toBe('dark');
  await expect(popup).toBeVisible();
  await arrow.click();
  await expect(appearance).toBeHidden();
  await expectClosedPhoneTools(page);
  await arrow.click();
  await popup.getByRole('button', { name: '清空', exact: true }).click();
  const clearCanvas = page.getByRole('menuitem', { name: /^清空画布/ });
  const clearEmpty = page.getByRole('menuitem', { name: /^清空空节点/ });
  await expect(clearCanvas).toBeVisible();
  await expect(clearCanvas).toBeEnabled();
  await expect(clearEmpty).toBeVisible();
  await expect(clearEmpty).toBeDisabled();
  await expect(popup).toBeVisible();
  await arrow.click();
  await expect(clearCanvas).toBeHidden();
  await expectClosedPhoneTools(page);
  expect(workspace.canvas()).toEqual(original);
  expect(workspace.counts().canvasWrites).toBe(writes);
});

test('桌面节点工具向上展开为一排，跨间隔及清空子菜单不误关，移出或 Escape 收起', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const capsule = page.locator('.canvas-node-tools');
  const system = capsule.getByRole('group', { name: '系统组' });
  const trigger = system.getByRole('button', { name: '节点工具', exact: true });
  const panel = capsule.getByRole('dialog', { name: '节点工具' });
  await expect(system.getByRole('button').first()).toHaveAccessibleName('节点工具');
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toBeHidden();
  await expect(capsule.locator('.canvas-node-tool-divider')).toHaveCount(1);
  const gaps = await capsule.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const [media, divider, actions] = Array.from(element.children, (child) =>
      child.getBoundingClientRect(),
    );
    return [
      media!.left - box.left - element.clientLeft,
      divider!.left - media!.right,
      actions!.left - divider!.right,
      box.right - actions!.right - element.clientLeft,
    ];
  });
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(12);
  expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);

  await trigger.hover();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('button')).toHaveCount(nodeNames.length);
  await expect(panel.getByRole('button', { name: removedTools })).toHaveCount(0);
  for (const name of nodeNames) {
    await expect(panel.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
  }
  const row = await panel
    .getByRole('button')
    .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top));
  expect(Math.max(...row) - Math.min(...row)).toBeLessThanOrEqual(1);
  const buttonBox = (await trigger.boundingBox())!;
  const panelBox = (await panel.boundingBox())!;
  expect(panelBox.y + panelBox.height).toBeLessThan(buttonBox.y);
  await page.mouse.move(buttonBox.x + buttonBox.width / 2, buttonBox.y - 5);
  await expect(panel.getByRole('button', { name: '画布撤销' })).toBeDisabled();
  await panel.getByRole('button', { name: '清空', exact: true }).hover();
  const item = panel.getByRole('menuitem', { name: /^清空画布/ });
  await item.hover();
  await expect(item).toBeEnabled();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  await page.mouse.move(5, 5);
  await expect(panel).toBeHidden();

  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('button', { name: '上传资产' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
});

test('桌面收纳节点工具，600px 及以下折叠，跨断点后重新进入默认关闭', async ({ page }) => {
  const capsule = page.locator('.canvas-node-tools');
  const arrow = page.getByRole('button', { name: '更多画布工具', exact: true });
  const popup = page.getByRole('dialog', { name: '更多画布工具', exact: true });
  await arrow.click();
  await expect(popup).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(popup).toBeHidden();
  await expect(arrow).toBeHidden();
  await expect(capsule.locator('button:visible')).toHaveCount(desktopNames.length);
  await expect(capsule.getByRole('button', { name: removedTools })).toHaveCount(0);
  for (const name of desktopNames) {
    await expect(capsule.getByRole('button', { name, exact: true })).toBeVisible();
  }
  await page.setViewportSize({ width: 600, height: 900 });
  await expectClosedPhoneTools(page);
  await arrow.click();
  await expect(popup).toBeVisible();
  await page.setViewportSize({ width: 601, height: 900 });
  await expect(popup).toBeHidden();
  await expect(arrow).toBeHidden();
  await expect(capsule.locator('button:visible')).toHaveCount(desktopNames.length);
  await page.setViewportSize(phoneViewports[1]);
  await expectClosedPhoneTools(page);
});

test('桌面积分旁只占一个编辑入口，悬停、键盘返回与节点复制文本互不干扰', async ({ page }, info) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  const topbar = page.locator('.topbar');
  const trigger = topbar.getByRole('button', { name: '画布编辑工具', exact: true });
  const panel = topbar.getByRole('dialog', { name: '画布编辑工具' });
  await expect(trigger).toBeVisible();
  await expect(panel).toBeHidden();
  await expect(topbar.locator('.topbar-tool-cluster')).toHaveCount(0);
  await trigger.hover();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('button')).toHaveCount(5);
  await expect(panel.getByRole('button', { name: '整理节点' })).toBeEnabled();
  await expect(panel.getByRole('button', { name: '撤销' })).toBeDisabled();
  await panel.getByRole('button', { name: '外观' }).hover();
  await expect(panel.getByRole('dialog', { name: '主题、画布背景与连接线' })).toBeVisible();
  await page.mouse.move(100, 240);
  await expect(panel).toBeHidden();
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('button', { name: '打开命令面板' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.press('Enter');
  await panel.getByRole('button', { name: '打开命令面板' }).click();
  const palette = page.getByRole('dialog', { name: '命令面板' });
  await expect(palette.getByRole('searchbox')).toBeFocused();
  await expect(panel).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          document.body.dataset.fixtureCopy = text;
        },
      },
    });
  });
  await page.locator('.react-flow__node[data-id="thumb-node-1"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '复制文本', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute(
    'data-fixture-copy',
    'Synthetic isolated thumbnail performance scene.',
  );
  await page.screenshot({ path: info.outputPath('compact-toolbar.png') });
});
