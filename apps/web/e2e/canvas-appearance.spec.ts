import { expect, test } from '@playwright/test';
import { installFixture, project } from './image-thumbnail-cache.helpers';

test.use({ serviceWorkers: 'block' });

test('节点形状默认圆角，可切换直角并在刷新后还原选择', async ({ page, baseURL }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await installFixture(page, baseURL, {
    nodes: 2,
    imageNodes: 1,
    sidebarImages: 1,
  });
  await page.addInitScript(() =>
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
  );
  await page.goto('/projects/' + project.id);
  const nodes = page.locator('.react-flow__node .flow-asset-node');
  const media = nodes.locator('.flow-node-preview img').first();
  const expectCorners = async (radius: string) => {
    await expect(nodes).toHaveCount(2);
    for (const node of await nodes.all()) await expect(node).toHaveCSS('border-radius', radius);
    await expect(media).toHaveCSS('border-radius', radius);
  };
  const setShape = async (name: string) => {
    await page.getByRole('button', { name: '账户菜单' }).hover();
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    const settings = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('tab', { name: '画布外观' }) });
    await settings.getByRole('tab', { name: '画布外观' }).click();
    await settings.getByRole('combobox', { name: '节点形状' }).click();
    await settings.getByRole('option', { name, exact: true }).click();
    await settings.getByRole('button', { name: '关闭设置' }).click();
    await expect(settings).toBeHidden();
  };
  await expectCorners('14px');
  await page.screenshot({ path: info.outputPath('nodes-rounded.png'), animations: 'disabled' });
  await setShape('直角');
  await expectCorners('0px');
  await page.reload();
  await expectCorners('0px');
  await setShape('圆角');
  await expectCorners('14px');
  expect(fixture.counts()).toEqual({ canvasWrites: 0, blockedRequests: 0 });
  expect(fixture.errors).toEqual([]);
});

test('账户二级卡片可悬停进入，背景图片只留本机，刷新和移除后状态正确', async ({
  page,
  baseURL,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 740 });
  const fixture = await installFixture(page, baseURL, {
    nodes: 1,
    imageNodes: 0,
    sidebarImages: 0,
  });
  await page.addInitScript(() =>
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
  );
  await page.goto('/projects/' + project.id);
  const avatar = page.getByRole('button', { name: '账户菜单' });
  const theme = page.getByRole('menuitem', { name: '切换主题' });
  const background = page.getByRole('menuitem', { name: '画布背景' });
  const card = page.locator('.appearance-choices.is-flyout:visible');
  const choice = (name: string) => card.getByRole('menuitemradio', { name, exact: true });
  const openBackground = async () => {
    await avatar.hover();
    await background.hover();
    await expect(card.getByRole('heading', { name: '画布背景' })).toBeVisible();
    await expect(card).toHaveCount(1);
    await expect(card).toBeInViewport({ ratio: 1 });
  };
  await avatar.hover();
  await theme.hover();
  await expect(card.getByRole('heading', { name: '界面主题' })).toBeVisible();
  await expect(card).toBeInViewport({ ratio: 1 });
  await expect(choice('深色')).toHaveAttribute('aria-checked', 'true');
  await choice('灰色').hover();
  expect((await card.boundingBox())!.width).toBeGreaterThanOrEqual(280);
  await page.screenshot({ path: info.outputPath('theme-flyout.png'), animations: 'disabled' });
  await card.getByRole('slider', { name: '主题曝光' }).press('ArrowRight');
  await expect(card.getByRole('slider')).toHaveValue('1');
  await choice('灰色').click();
  await expect(card).toHaveCount(0);
  await expect(page.locator('.app-shell')).toHaveAttribute('data-theme', 'gray');
  await openBackground();
  await expect(choice('点')).toHaveAttribute('aria-checked', 'true');
  await choice('纯色').click();
  await expect(card).toHaveCount(0);
  await expect(page.locator('.react-flow__background')).toHaveCount(0);
  await openBackground();
  await expect(choice('纯色')).toHaveAttribute('aria-checked', 'true');
  await page.screenshot({ path: info.outputPath('background-flyout.png'), animations: 'disabled' });
  const chooser = page.waitForEvent('filechooser');
  await card.getByRole('button', { name: '选择图片' }).click();
  const picker = await chooser;
  await page.mouse.move(10, 530);
  await expect(card).toHaveCount(0);
  await picker.setFiles({
    name: 'scene.png',
    mimeType: 'image/png',
    buffer: fixture.images[0]!.original,
  });
  const image = page.getByTestId('canvas-background-image');
  await expect(image).toBeVisible();
  await expect(image).toHaveCSS('pointer-events', 'none');
  await expect.poll(() => image.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(2560);
  await page.reload();
  await expect(image).toBeVisible();
  await expect(page.locator('.react-flow__background')).toHaveCount(0);
  await openBackground();
  await expect(card.getByRole('button', { name: '图片背景' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.screenshot({ path: info.outputPath('image-background.png'), animations: 'disabled' });
  await card.getByRole('button', { name: '移除图片' }).click();
  await expect(image).toHaveCount(0);
  await expect(page.locator('.react-flow__background-pattern.dots')).toHaveCount(1);
  await page.reload();
  await openBackground();
  await expect(card.getByRole('button', { name: '选择图片' })).toBeVisible();
  await expect(image).toHaveCount(0);
  expect(fixture.counts()).toEqual({ canvasWrites: 0, blockedRequests: 0 });
  expect(fixture.errors).toEqual([]);
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 320, height: 640 },
]) {
  test(`画布外观 ${viewport.width}：背景可见，曝光可调、记忆并重置`, async ({
    page,
    baseURL,
  }, info) => {
    await page.setViewportSize(viewport);
    const mobile = viewport.width <= 600;
    const fixture = await installFixture(page, baseURL, {
      nodes: 1,
      imageNodes: 0,
      sidebarImages: 0,
    });
    await page.addInitScript(() => {
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
    });
    await page.goto('/projects/' + project.id);
    const canvas = page.locator('.canvas-area');
    const background = canvas.locator('.react-flow__background');
    const appearance = page.getByRole('dialog', { name: '主题、画布背景与连接线' });
    const grayTheme = appearance.getByRole('button', { name: '灰色', exact: true });
    const slider = appearance.getByRole('slider', { name: '主题曝光' });
    const color = () =>
      canvas.evaluate(async (element) => {
        // 在底色过渡结束后取样，避免把中途的插值当作持久化颜色。
        const transitions = element
          .getAnimations()
          .filter(
            (effect) =>
              effect instanceof CSSTransition && effect.transitionProperty === 'background-color',
          );
        await Promise.allSettled(transitions.map((effect) => effect.finished));
        return getComputedStyle(element).backgroundColor;
      });
    const open = async () => {
      const parent = mobile
        ? page.getByRole('dialog', { name: '画布菜单', exact: true })
        : page.locator('.app-shell > .topbar');
      if (mobile) await page.getByRole('button', { name: '打开画布菜单' }).click();
      await parent.getByRole('button', { name: '外观', exact: true }).click();
      await expect(slider).toBeInViewport({ ratio: 1 });
      await expect(appearance.getByRole('button', { name: '重置主题曝光' })).toBeInViewport({
        ratio: 1,
      });
    };
    await open();
    await grayTheme.click();
    await expect(grayTheme).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.app-shell')).toHaveAttribute('data-theme', 'gray');
    const initial = await color();
    await expect(slider).toHaveValue('0');
    expect(
      await canvas.evaluate((el) => {
        const ctx = document.createElement('canvas').getContext('2d')!;
        ctx.fillStyle = getComputedStyle(el).backgroundColor;
        ctx.fillRect(0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data);
      }),
    ).toEqual([66, 69, 76, 255]);
    await expect(canvas).toHaveCSS('color-scheme', 'dark');
    await slider.press('ArrowRight');
    await expect(slider).toHaveValue('1');
    await slider.press('End');
    await expect(slider).toHaveAttribute('aria-valuetext', '+15%');
    await expect.poll(color).not.toBe(initial);
    const exposed = await color();
    await page.screenshot({ path: info.outputPath('exposure.png'), animations: 'disabled' });
    await appearance.getByRole('tab', { name: '背景', exact: true }).click();
    const samples = new Set<string>();
    for (const [label, variant] of [
      ['空白', 'blank'],
      ['点', 'dots'],
      ['线条', 'lines'],
      ['十字', 'cross'],
    ] as const) {
      const option = appearance.getByRole('button', { name: label, exact: true });
      await expect(option).toBeInViewport({ ratio: 1 });
      await option.click();
      await expect(option).toHaveAttribute('aria-pressed', 'true');
      if (variant === 'blank') await expect(background).toHaveCount(0);
      else {
        await expect(background.locator('.react-flow__background-pattern.' + variant)).toHaveCount(
          1,
        );
        await expect(background).toHaveCSS('pointer-events', 'none');
        const gridSpacing = await background.locator('pattern').evaluate((pattern) => {
          const viewport = document.querySelector('.react-flow__viewport')!;
          const zoom = new DOMMatrixReadOnly(getComputedStyle(viewport).transform).a;
          return Number(pattern.getAttribute('width')) / zoom;
        });
        expect(gridSpacing).toBeCloseTo(variant === 'lines' ? 56 : 24, 1);
      }
      // 比较同一块空画布的实际像素，避免 SVG 已挂载却被底色盖住。
      if (!mobile) {
        const sample = await page.screenshot({
          clip: { x: 1050, y: 550, width: 128, height: 128 },
          animations: 'disabled',
        });
        samples.add(sample.toString('base64'));
      }
    }
    if (!mobile) expect(samples.size).toBe(4);
    await page.screenshot({ path: info.outputPath('background.png'), animations: 'disabled' });
    await page.reload();
    await expect(background.locator('.react-flow__background-pattern.cross')).toHaveCount(1);
    await open();
    await expect(grayTheme).toHaveAttribute('aria-pressed', 'true');
    await expect(slider).toHaveValue('15');
    await expect.poll(color).toBe(exposed);
    await appearance.getByRole('button', { name: '重置主题曝光' }).click();
    await expect(slider).toHaveValue('0');
    await expect.poll(color).toBe(initial);
    if (!mobile) {
      // 仅替换应用模块，验证内联启动页直接读取刚保存的灰色主题。
      const entry = await page
        .locator('script[type="module"][src]')
        .last()
        .evaluate((script: HTMLScriptElement) => script.src);
      await page.route(entry, (route) =>
        route.fulfill({ contentType: 'text/javascript', body: '' }),
      );
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'gray');
      const startup = page.locator('#app-startup');
      await expect(startup).toHaveCSS('background-color', 'rgb(66, 69, 76)');
      await expect(startup).toHaveCSS('color', 'rgb(232, 234, 240)');
    }
    expect(fixture.counts()).toEqual({ canvasWrites: 0, blockedRequests: 0 });
    expect(fixture.errors).toEqual([]);
  });
}
