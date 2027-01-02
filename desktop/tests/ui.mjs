import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startLicenseService } from '../service/server.mjs';

const require = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { chromium } = require('@playwright/test');
const adminKey = randomBytes(32).toString('hex');
const service = await startLicenseService({
  adminKey,
  databasePath: ':memory:',
  publicPort: 0,
  adminPort: 0,
});
let browser;
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1320, height: 800 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.name));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.type());
  });
  await page.route('**/*', (route) => {
    const url = route.request().url();
    return url.startsWith(service.adminUrl + '/') || url.startsWith('file:///')
      ? route.continue()
      : route.abort();
  });
  await page.goto(service.adminUrl + '/admin/');
  await page.locator('#adminKey').fill(adminKey);
  await page.locator('#adminKey').press('Enter');
  await page.getByText('暂无激活码', { exact: true }).waitFor();
  assert.equal(await page.locator('#adminKey').inputValue(), '');
  await page.locator('#generateButton').click();
  await page.locator('#licenseCount').fill('2');
  await page.locator('#durationSelect').selectOption('30');
  await page.locator('#submitGenerate').click();
  await page.locator('#codesModal[open]').waitFor();
  assert.equal((await page.locator('#codesText').inputValue()).split('\n').length, 2);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#codesText').value === '');
  await page.locator('#licenseRows tr').nth(1).waitFor();
  for (const [action, status] of [
    ['freeze', '冻结'],
    ['unfreeze', '未使用'],
    ['extend', '60 天'],
  ]) {
    await page
      .locator('[data-action="' + action + '"]')
      .first()
      .click();
    await page.locator('#submitAction').click();
    await page.locator('#actionModal').waitFor({ state: 'hidden' });
    await page.locator('#licenseRows tr').first().getByText(status).first().waitFor();
  }
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  assert.ok(await fits(), 'desktop admin horizontal overflow');
  await page.setViewportSize({ width: 380, height: 760 });
  assert.ok(await fits(), 'mobile admin horizontal overflow');
  await page.locator('#searchInput').fill('nothing-matches');
  await page.getByText('没有匹配的授权', { exact: true }).waitFor();
  await page.addInitScript(() => {
    window.__TAURI__ = {
      core: {
        invoke: async (_, { code }) => {
          if (!code) throw 'unavailable';
          if (code.length !== 40) throw 'format';
        },
      },
    };
  });
  await page.goto(
    pathToFileURL(fileURLToPath(new URL('../activation/index.html', import.meta.url))).href,
  );
  await page.locator('#code').fill('short');
  await page.locator('#code').press('Enter');
  await page.getByText('激活码格式不正确', { exact: false }).waitFor();
  assert.ok(await fits(), 'activation window horizontal overflow');
  await page.locator('#code').fill('ABCD0-'.repeat(7) + 'ABCD0');
  await page.locator('#submit').click();
  await page.getByText('验证成功', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS 管理页鉴权、批量发码、清除、冻结、解冻、延期、搜索、宽窄屏及激活页格式/提交');
} finally {
  await browser?.close();
  await service.close();
}
