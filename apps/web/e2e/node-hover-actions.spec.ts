import { expect, test } from '@playwright/test';
import { installFixture, project } from './image-thumbnail-cache.helpers';

test('桌面悬停未选中节点不显示操作卡，选中后跨过间隙可查看信息', async ({
  page,
  baseURL,
}, testInfo) => {
  const viewport = { width: 1440, height: 900 };
  await page.setViewportSize(viewport);
  const fixture = await installFixture(page, baseURL, {
    nodes: 1,
    imageNodes: 0,
    sidebarImages: 0,
  });
  const originalCanvas = fixture.canvas();
  await page.addInitScript((projectId) => {
    localStorage.setItem('multimodal-canvas:theme', 'gray');
    localStorage.setItem('multimodal-canvas:background', 'lines');
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
    localStorage.setItem('multimodal-canvas:resource-panel-collapsed', 'true');
    localStorage.setItem('multimodal-canvas:resource-panel-drawer-version', '1');
    localStorage.setItem(
      'multimodal-canvas:viewport:' + JSON.stringify(['thumbnail-fixture-user', projectId]),
      JSON.stringify({ x: 500, y: 250, zoom: 1 }),
    );
  }, project.id);
  await page.goto(`/projects/${project.id}`);

  const node = page.locator('.react-flow__node[data-id="thumb-node-0"]');
  const body = node.locator('.flow-asset-node');
  const controls = body.locator('.flow-node-floating-controls');
  const infoButton = controls.getByRole('button', { name: '查看节点信息', exact: true });
  const info = page.getByRole('dialog', { name: '节点信息', exact: true });
  const editor = page.locator('.node-quick-editor');
  await expect(body).toBeVisible();
  const pane = page.locator('.react-flow__pane');
  const blank = await pane.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x: x + width * 0.8, y: y + height * 0.75 };
  });
  expect(await pane.evaluate((el, { x, y }) => document.elementFromPoint(x, y) === el, blank)).toBe(
    true,
  );
  await page.mouse.move(blank.x, blank.y);
  await expect(controls).toBeHidden();
  await expect(body.locator('.flow-node-side-controls')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('gray-idle.png'), animations: 'disabled' });
  const nodeBox = await node.boundingBox();
  if (!nodeBox) throw new Error('无法读取节点的初始位置和尺寸');

  const expectUnchanged = async () => {
    await expect(page.getByRole('textbox', { name: '编辑节点名称', exact: true })).toHaveCount(0);
    expect(await node.boundingBox()).toEqual(nodeBox);
    expect(fixture.counts()).toEqual({ canvasWrites: 0, blockedRequests: 0 });
    expect(fixture.canvas()).toEqual(originalCanvas);
  };

  const expectUnselected = async () => {
    await expect(node).not.toHaveClass(/\bselected\b/);
    await expect(body).not.toHaveClass(/\bis-selected\b/);
    await expect(controls).toBeHidden();
    await expect(editor).toHaveCount(0);
    await expectUnchanged();
  };

  const hoverThroughGap = async () => {
    await body.hover();
    await expect(node).toHaveClass(/\bselected\b/);
    await expect(body).toHaveClass(/\bis-selected\b/);
    await expect(controls).toBeVisible();
    await expect(controls).toHaveCSS('opacity', '1');
    await expect(infoButton).toBeEnabled();
    await expect(info).toBeHidden();
    await expectUnchanged();

    const cardBox = await controls.boundingBox();
    if (!cardBox) throw new Error('无法读取悬浮操作卡的边界');
    expect(cardBox.x).toBeGreaterThanOrEqual(0);
    expect(cardBox.y).toBeGreaterThanOrEqual(0);
    expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(viewport.width);
    expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(viewport.height);
    const cardBottom = cardBox.y + cardBox.height;
    const gap = nodeBox.y - cardBottom;
    expect(gap).toBeGreaterThan(0);
    const left = Math.max(nodeBox.x, cardBox.x);
    const right = Math.min(nodeBox.x + nodeBox.width, cardBox.x + cardBox.width);
    expect(right).toBeGreaterThan(left);
    const x = (left + right) / 2;
    await page.mouse.move(x, nodeBox.y + 8, { steps: 4 });
    for (const fraction of [0.25, 0.5, 0.75]) {
      await page.mouse.move(x, nodeBox.y - gap * fraction, { steps: 3 });
      expect(await controls.isVisible(), `光标经过间隙 ${fraction * 100}% 时操作卡保持显示`).toBe(
        true,
      );
    }
    await page.mouse.move(x, cardBottom - 8, { steps: 3 });
    await infoButton.hover();
    expect(await infoButton.evaluate((element) => element.matches(':hover'))).toBe(true);
    await expectUnchanged();
  };

  await body.hover();
  await expectUnselected();
  await body.click();
  await expect(editor).toBeVisible();
  await hoverThroughGap();
  await expect(controls.getByRole('button', { name: '停用节点' })).toBeEnabled();
  await expect(body.locator('.flow-node-side-controls')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('gray-selected.png'), animations: 'disabled' });
  await page.mouse.move(blank.x, blank.y, { steps: 6 });
  await expect(controls).toBeVisible();
  await expectUnchanged();

  await hoverThroughGap();
  await infoButton.click();
  await expect(info).toBeVisible();
  await expect(info.getByText(originalCanvas.nodes[0]!.data.label, { exact: true })).toBeVisible();
  await expectUnchanged();
  await info.getByRole('button', { name: '关闭节点信息', exact: true }).click();
  await page.mouse.click(blank.x, blank.y);
  await body.hover();
  await expectUnselected();
  expect(fixture.errors).toEqual([]);
});
