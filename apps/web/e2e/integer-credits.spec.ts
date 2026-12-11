import { expect, test } from '@playwright/test';
import { installFixture, project } from './image-thumbnail-cache.helpers';

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
  { width: 320, height: 640 },
]) {
  test.describe('整数积分 ' + viewport.width, () => {
    test.use({ viewport });

    test('旧 API 小数显示为整数，键盘刷新保持 1 元 100 积分', async ({
      page,
      baseURL,
    }, testInfo) => {
      const fixture = await installFixture(page, baseURL, {
        nodes: 1,
        imageNodes: 1,
        sidebarImages: 1,
      });
      let refreshes = 0;
      let credits = 9999999340410.55;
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
        const refreshed = url.searchParams.get('refresh') === '1';
        if (refreshed) {
          refreshes += 1;
          credits = 532;
        }
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            account: {
              issuer: 'https://newapi.example.test',
              externalUserId: 'integer-credits-fixture',
              displayName: '整数积分测试用户',
              status: 'active',
              credits,
              groups: [],
              links: {},
            },
          }),
        });
      });
      await page.goto('/projects/' + project.id);
      await expect(page.locator('.react-flow__node')).toHaveCount(1);
      if (viewport.width <= 600) {
        await page.getByRole('button', { name: '打开画布菜单', exact: true }).click();
      }
      const badge = page.getByRole('button', {
        name: '当前积分 9,999,999,340,411 积分，点击刷新',
        exact: true,
      });
      await expect(badge).toBeVisible();
      await expect(badge).toBeEnabled();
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
      await page.screenshot({ path: testInfo.outputPath('integer-credits.png') });
      await badge.focus();
      await expect(badge).toBeFocused();
      await badge.press('Enter');
      await expect(
        page.getByRole('button', { name: '当前积分 532 积分，点击刷新', exact: true }),
      ).toBeEnabled();
      expect(refreshes).toBe(1);
      expect(fixture.errors).toEqual([]);
      expect(fixture.counts().blockedRequests).toBe(0);
    });
  });
}
