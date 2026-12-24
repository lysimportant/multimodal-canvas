import { expect, test } from '@playwright/test';

/** 匿名页面验收不接触真实账号、资源或生成接口。 */
test.beforeEach(async ({ page }) => {
  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/v1/auth/me' || path === '/v1/auth/refresh') {
      await route.fulfill({ status: 401, json: { error: 'unauthorized' } });
      return;
    }
    throw new Error(`公开页不应调用业务接口：${path}`);
  });
});

test('公开入口首响应包含 LoveTV、正式域名与星鲸图标', async ({ request }) => {
  for (const path of ['/', '/contact']) {
    const response = await request.get(path);
    expect(response.ok()).toBe(true);
    const html = await response.text();
    expect(html).toContain(`href="https://love.lolicon.beer${path}"`);
    expect(html).toContain('name="description"');
    expect(html).toMatch(/AI (?:生成|图片生成)/);
    expect(html).toContain('application/ld+json');
    expect(html).toContain('/brand/favicon.ico');
    expect(html).toContain('LoveTV 星鲸品牌图标');
    if (path === '/contact') {
      expect(html).toContain('href="/brand/starwhale.html"');
      expect(html).toContain('datetime="2026-12-24"');
    }
    expect(html).not.toMatch(/Multimodal Canvas|MULTIMODAL CANVAS/);
  }
  const icon = await request.get('/brand/favicon.ico');
  expect(icon.ok()).toBe(true);
  expect((await icon.body()).byteLength).toBeGreaterThan(100);
});

test('分享入口首响应提供通用卡片且明确禁止收录', async ({ request }) => {
  const response = await request.get('/share');
  expect(response.ok()).toBe(true);
  const html = await response.text();
  expect(html).toContain('<title>共享资源 · LoveTV</title>');
  expect(html).toContain('content="noindex, nofollow"');
  expect(html).toContain('property="og:image:type" content="image/jpeg"');
  expect(html).not.toMatch(/<link\s+rel="canonical"/);
  expect(html).toContain('property="og:url" content="https://love.lolicon.beer/share"');
  expect(html).not.toContain('id="lovetv-structured-data"');
});

test('通用卡片的品牌 JPEG 无需登录即可解码且尺寸匹配声明', async ({ page }) => {
  const response = await page.goto('/brand/lovetv-social.jpg');
  expect(response?.status()).toBe(200);
  expect(response?.headers()['content-type']).toContain('image/jpeg');
  const image = page.locator('img');
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBe(1200);
  expect(await image.evaluate((element: HTMLImageElement) => element.naturalHeight)).toBe(630);
});

test('星鲸静态页公开创作日期、高清设计图、原始截图和下载包', async ({ page, request }) => {
  const response = await page.goto('/brand/starwhale.html');
  expect(response?.status()).toBe(200);
  await expect(page.getByRole('heading', { level: 1, name: '星鲸 Starwhale' })).toBeVisible();
  await expect(page.locator('time')).toHaveAttribute('datetime', '2026-12-24');
  await expect(page.locator('time')).toHaveText('2026 年 12 月 24 日');
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute(
    'href',
    'https://love.lolicon.beer/brand/starwhale.html',
  );

  const preview = page.getByRole('img', { name: /蓝色星鲸/ });
  await expect(preview).toBeVisible();
  await expect
    .poll(() =>
      preview.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]),
    )
    .toEqual([1600, 1060]);

  const screenshot = page.getByRole('img', { name: /星鲸创作对话原始截图/ });
  await expect(screenshot).toBeVisible();
  await expect
    .poll(() =>
      screenshot.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]),
    )
    .toEqual([1755, 1359]);
  await expect(page.getByRole('link', { name: /打开完整对话截图/ })).toHaveAttribute(
    'href',
    'starwhale/screenshot.png',
  );
  const original = await request.get('/brand/starwhale/screenshot.png');
  expect(original.ok()).toBe(true);
  expect(original.headers()['content-type']).toContain('image/png');
  expect((await original.body()).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

  const download = page.getByRole('link', { name: /下载设计包/ });
  await expect(download).toHaveAttribute('href', 'starwhale/starwhale.zip');
  await expect(download).toHaveAttribute('download', 'Starwhale-LoveTV-ManSuiAI-2026-12-24.zip');
  const zip = await request.get('/brand/starwhale/starwhale.zip');
  expect(zip.ok()).toBe(true);
  expect(zip.headers()['content-type']).toContain('application/zip');
  const archive = await zip.body();
  expect(archive.subarray(0, 4).toString('hex')).toBe('504b0304');
  expect(archive.lastIndexOf(Buffer.from('504b0506', 'hex'))).toBeGreaterThan(0);
});

test('站内跳转同步标题及 canonical，工作台不收录', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page).toHaveTitle('LoveTV - AI 图片与视频多模态创作画布 · 漫剧分镜工作台');
  await expect(page.getByRole('heading', { level: 1, name: '使用 New API 登录' })).toBeVisible();
  const loginBrand = page.getByRole('link', { name: 'LoveTV 主页', exact: true });
  await expect(loginBrand).toBeVisible();
  await expect(loginBrand.locator('img')).toHaveAttribute('src', '/brand/lovetv-icon-48.png');
  await expect
    .poll(() => loginBrand.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBe(48);
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute(
    'href',
    'https://love.lolicon.beer/',
  );
  await page.goto('/contact');
  await expect(page).toHaveTitle(/关于 LoveTV/);
  await expect(page.getByRole('heading', { level: 1, name: '联系我们' })).toBeVisible();
  const brand = page.getByRole('link', { name: 'LoveTV 主页', exact: true }).locator('img');
  await expect(brand).toBeVisible();
  await expect(brand).toHaveAttribute('src', '/brand/lovetv-icon-32.png');
  await expect.poll(() => brand.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(32);
  await expect(brand).toHaveCSS('filter', 'none');
  await expect(page.getByRole('link', { name: '查看星鲸品牌资源' })).toHaveAttribute(
    'href',
    '/brand/starwhale.html',
  );
  await expect(page.locator('link[rel=canonical]')).toHaveAttribute(
    'href',
    'https://love.lolicon.beer/contact',
  );
  await page.evaluate(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    await Promise.all(
      document.getAnimations().map((animation) => animation.finished.catch(() => undefined)),
    );
  });
  await page.screenshot({ path: info.outputPath('lovetv-contact-desktop.png'), fullPage: true });
  await page.getByRole('link', { name: '进入工作台', exact: true }).click();
  await expect(page).toHaveURL('/workspace');
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex, nofollow');
  await expect(page.locator('link[rel=canonical]')).toHaveCount(0);
  await expect(page.locator('#lovetv-structured-data')).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveTitle(/关于 LoveTV/);
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /index, follow/);
  expect(errors).toEqual([]);
});

test('离开分享页不会恢复旧标题或将令牌写入搜索标签', async ({ page }) => {
  await page.goto('/share#invalid-private-token');
  await expect(page).toHaveTitle('共享资源 · LoveTV');
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex, nofollow');
  await expect(page.locator('meta[property="og:url"]')).toHaveAttribute(
    'content',
    'https://love.lolicon.beer/share',
  );
  expect(await page.locator('head').innerHTML()).not.toContain('invalid-private-token');
  await page.evaluate(() => {
    history.pushState(null, '', '/contact');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.getByRole('heading', { name: '联系我们', level: 1 })).toBeVisible();
  await expect(page).toHaveTitle(/关于 LoveTV/);
  await expect(page.locator('link[rel=canonical]')).toHaveCount(1);
});
