import { expect, test } from '@playwright/test';
import { installFixture, project } from './image-thumbnail-cache.helpers';

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  test.describe('整数积分 ' + viewport.width, () => {
    test.use({ viewport });

    test('余额默认元，可切换为整数积分，余额变化时自动更新', async ({
      page,
      baseURL,
    }, testInfo) => {
      const fixture = await installFixture(page, baseURL, {
        nodes: 1,
        imageNodes: 1,
        sidebarImages: 1,
      });
      await page.addInitScript(() => {
        localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
      });
      const initialCredits = 9999999340410.55;
      let credits = initialCredits;
      let updatedBalanceReads = 0;
      const allowedOrigins = new Set([
        new URL(baseURL!).origin,
        new URL(process.env.VITE_API_BASE_URL ?? 'http://localhost:3000').origin,
      ]);
      await page.route(/\/v1\/account\/newapi(?:\?|\/|$)/, async (route) => {
        const url = new URL(route.request().url());
        const method = route.request().method();
        const isStatus = url.pathname === '/v1/account/newapi' && method === 'GET';
        const isSync = url.pathname === '/v1/account/newapi/sync' && method === 'POST';
        if (!allowedOrigins.has(url.origin) || (!isStatus && !isSync)) {
          return route.fallback();
        }
        if (isStatus && credits !== initialCredits) updatedBalanceReads += 1;
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            account: {
              issuer: 'https://newapi.example.test',
              externalUserId: 'integer-credits-fixture',
              displayName: '整数积分测试用户',
              status: 'active',
              credits: isSync ? initialCredits : credits,
              groups: [],
              links: {},
            },
          }),
        });
      });
      await page.goto('/projects/' + project.id);
      await expect(page.locator('.react-flow__node')).toHaveCount(1);
      const mobile = viewport.width <= 600;
      if (mobile) {
        await page.getByRole('button', { name: '打开画布菜单', exact: true }).click();
      }
      const tools = mobile
        ? page.getByRole('dialog', { name: '画布菜单', exact: true })
        : page.locator('.app-shell > .topbar');
      const switchUnit = tools.getByRole('button', { name: /余额 .*切换为/ });
      await expect(switchUnit).toHaveText('99,999,993,404.11 元');
      await expect(switchUnit).toBeInViewport({ ratio: 1 });
      if (!mobile) {
        const topup = tools.getByRole('button', { name: '积分充值' });
        const layout = () =>
          topup.evaluate((button) => {
            const cluster = button.closest('.topbar-right-cluster')!;
            return [button, cluster, ...cluster.children].map((el) => {
              const { x, y, width, height } = el.getBoundingClientRect();
              return { x, y, width, height, border: getComputedStyle(el).borderWidth };
            });
          });
        const before = await layout();
        expect(before[0].border).toBe('0px');
        await topup.hover();
        await expect(page.getByRole('menu', { name: '账户操作' })).toBeVisible();
        await topup.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)));
        expect(await layout()).toEqual(before);
        await page.mouse.move(600, 390);
        await expect(page.getByRole('menu', { name: '账户操作' })).toHaveCount(0);
        expect(await layout()).toEqual(before);
      }
      await switchUnit.click();
      if (mobile) await expect(page.getByRole('menu', { name: '账户操作' })).toHaveCount(0);
      const badge = tools.getByRole('status', { name: '当前积分', exact: true });
      await expect(badge).toBeVisible();
      await expect(badge).toHaveText('9,999,999,340,411 积分');
      await expect(badge).toHaveJSProperty('tabIndex', -1);
      await expect(page.getByRole('button', { name: /当前积分|刷新积分/ })).toHaveCount(0);
      // 手机抽屉含入场动画，等待最终布局后检查边界。
      await expect
        .poll(async () => {
          const bounds = await badge.boundingBox();
          return bounds !== null && bounds.x >= 0 && bounds.x + bounds.width <= viewport.width;
        })
        .toBe(true);
      await expect
        .poll(() => badge.evaluate((element) => element.scrollWidth <= element.clientWidth))
        .toBe(true);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        .toBe(true);
      const accountActions = ['积分充值', '新手引导', '连接 Agent', '账户菜单'];
      const mobileActions = [
        '打开命令面板',
        '撤销',
        '重做',
        '整理节点',
        '外观',
        '打开设置',
        '导出',
        '运行',
      ];
      for (const name of mobile ? [...accountActions, ...mobileActions] : accountActions) {
        const button = tools.getByRole('button', { name, exact: true });
        await expect(button).toBeVisible();
        await expect(button).toBeInViewport({ ratio: 1 });
        if (mobile && accountActions.includes(name)) {
          await expect
            .poll(async () => {
              const bounds = await button.boundingBox();
              const badgeBounds = await badge.boundingBox();
              return (
                bounds !== null &&
                badgeBounds !== null &&
                bounds.width >= 44 &&
                bounds.height >= 44 &&
                bounds.y >= badgeBounds.y + badgeBounds.height
              );
            })
            .toBe(true);
        }
      }
      await page.screenshot({ path: testInfo.outputPath('integer-credits.png') });
      credits = 532;
      await expect(badge).toHaveText('532 积分', { timeout: 15_000 });
      expect(updatedBalanceReads).toBeGreaterThan(0);
      await switchUnit.press('Enter');
      await expect(switchUnit).toHaveText('5.32 元');
      if (mobile) {
        const account = tools.getByRole('button', { name: '账户菜单' });
        const menu = page.getByRole('menu', { name: '账户操作' });
        await expect(menu).toHaveCount(0);
        await account.click();
        await expect(menu).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(menu).toHaveCount(0);
        await expect(tools).toBeVisible();
      }
      expect(fixture.errors).toEqual([]);
      expect(fixture.counts().blockedRequests).toBe(0);
    });
  });
}
