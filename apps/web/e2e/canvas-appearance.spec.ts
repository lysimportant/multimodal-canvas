import { expect, test } from '@playwright/test';
import { installFixture, project } from './image-thumbnail-cache.helpers';

test.use({ serviceWorkers: 'block' });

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
    const initial = await color();
    await expect(slider).toHaveValue('0');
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
    await expect(slider).toHaveValue('15');
    await expect.poll(color).toBe(exposed);
    await appearance.getByRole('button', { name: '重置主题曝光' }).click();
    await expect(slider).toHaveValue('0');
    await expect.poll(color).toBe(initial);
    expect(fixture.counts()).toEqual({ canvasWrites: 0, blockedRequests: 0 });
    expect(fixture.errors).toEqual([]);
  });
}
