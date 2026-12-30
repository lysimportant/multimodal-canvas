import { expect, test, type Page, type Route } from '@playwright/test';
import type { CanvasDocument } from '@multimodal-canvas/domain';

test.use({ serviceWorkers: 'block' });

const CREDENTIAL_ID = '00000000-0000-4000-8000-000000000001';
const projectId = 'project-assistant-e2e';
const projectPath = `/projects/${projectId}`;

const initialCanvas: CanvasDocument = {
  revision: 3,
  nodes: [
    {
      id: 'node-shot-1',
      type: 'text',
      position: { x: 180, y: 180 },
      data: { label: '镜头一草稿', mediaType: 'text', mode: 'generate', prompt: '测试脚本' },
    },
  ],
  edges: [],
};

async function json(route: Route, body: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

async function setupMockBackend(page: Page, unexpected: string[]) {
  await page.addInitScript(() => {
    window.localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (
      !url.pathname.startsWith('/v1/') &&
      url.hostname !== '127.0.0.1' &&
      url.hostname !== 'localhost'
    ) {
      unexpected.push(`${route.request().method()} ${url.toString()}`);
      await route.abort();
      return;
    }
    if (!url.pathname.startsWith('/v1/')) {
      await route.continue();
      return;
    }
    const { pathname } = url;
    const method = route.request().method();

    if (pathname === '/v1/auth/me') {
      await json(route, {
        user: {
          id: 'user-e2e-1',
          email: 'e2e@example.test',
          displayName: 'E2E User',
          role: 'user',
          status: 'active',
        },
        session: { expiresAt: '2027-01-01T00:00:00.000Z' },
      });
      return;
    }
    if (
      pathname === '/v1/account/newapi' ||
      (pathname === '/v1/account/newapi/sync' && method === 'POST')
    ) {
      await json(route, {
        issuer: 'https://newapi.example.test',
        externalUserId: '1',
        status: 'active',
        groups: [
          { group: 'default', credentialId: CREDENTIAL_ID, status: 'active', modelCount: 1 },
        ],
      });
      return;
    }
    if (pathname === '/v1/projects' && method === 'GET') {
      await json(route, {
        projects: [
          {
            id: projectId,
            name: '助手 E2E 项目',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      });
      return;
    }
    if (pathname === `/v1/projects/${projectId}` && method === 'GET') {
      await json(route, {
        project: {
          id: projectId,
          name: '助手 E2E 项目',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      });
      return;
    }
    if (pathname === `/v1/projects/${projectId}/canvas` && method === 'GET') {
      await json(route, { canvas: initialCanvas, deletedAssetIds: [] });
      return;
    }
    if (pathname === `/v1/projects/${projectId}/runs`) {
      await json(route, { runs: [], hasMore: false });
      return;
    }
    if (pathname === `/v1/projects/${projectId}/events`) {
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': ok\n\n' });
      return;
    }
    if (pathname === '/v1/assets') {
      await json(route, {
        assets: [],
        pagination: { page: 1, pageSize: 24, total: 0, totalPages: 1 },
      });
      return;
    }
    if (pathname === '/v1/models') {
      await json(route, {
        models: [
          {
            id: 'gpt-5.6',
            name: 'GPT 5.6',
            group: 'default',
            credentialId: CREDENTIAL_ID,
            mediaTypes: ['text'],
            available: true,
            refreshedAt: '2026-12-29T00:00:00.000Z',
          },
          {
            id: '6.3Astra',
            name: '6.3Astra',
            group: '0.2',
            credentialId: CREDENTIAL_ID,
            mediaTypes: ['text'],
            available: true,
            refreshedAt: '2026-12-29T00:00:00.000Z',
          },
        ],
      });
      return;
    }
    if (pathname === '/v1/prompt-skills') {
      await json(route, { skills: [] });
      return;
    }
    if (
      pathname === '/v1/settings/ai' ||
      pathname === `/v1/projects/${projectId}/models/defaults`
    ) {
      await json(route, { configured: true, defaultModels: {}, timeoutMs: 30000 });
      return;
    }
    if (pathname === `/v1/projects/${projectId}/assistant/turns` && method === 'POST') {
      const payload = route.request().postDataJSON() as { turnId: string; conversationId: string };
      const lines = [
        {
          type: 'turn.started',
          turnId: payload.turnId,
          seq: 1,
          conversationId: payload.conversationId,
        },
        { type: 'message.delta', turnId: payload.turnId, seq: 2, text: '已核对镜头一草稿。' },
        {
          type: 'done',
          turnId: payload.turnId,
          seq: 3,
          status: 'completed',
          requestIds: ['req-e2e-1'],
          runIds: [],
          nodeCitations: [{ nodeId: 'node-shot-1', label: '镜头一草稿' }],
        },
      ]
        .map((item) => JSON.stringify(item))
        .join('\n');
      await route.fulfill({
        status: 200,
        contentType: 'application/x-ndjson; charset=utf-8',
        body: `${lines}\n`,
      });
      return;
    }
    unexpected.push(`${method} ${pathname}`);
    await route.abort();
  });
}

test('desktop five modes, Alt+A/Esc cascade, streaming reply, and node locate', async ({
  page,
}) => {
  const unexpected: string[] = [];
  const consoleErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  await setupMockBackend(page, unexpected);
  await page.goto(projectPath);

  const ball = page.getByRole('button', { name: /打开画布助手/ });
  await expect(ball).toBeVisible({ timeout: 15_000 });

  await page.keyboard.press('Alt+a');
  const panel = page.getByRole('region', { name: '画布助手' });
  await expect(panel).toHaveAttribute('data-assistant-state', 'card');
  const toggleBall = page.getByRole('button', { name: '收起画布助手' });
  await expect(toggleBall).toBeVisible();

  const modelTrigger = page.getByRole('button', { name: '选择对话模型' });
  await expect(modelTrigger).toContainText('0.2 · 6.3Astra');
  await expect(page.getByRole('button', { name: '推理强度' })).toContainText('Xhigh');
  await modelTrigger.click();
  await page.getByRole('option', { name: 'default · gpt-5.6' }).click();
  await expect(modelTrigger).toContainText('default · gpt-5.6');
  await page.getByLabel('向画布助手提问').fill('看看镜头一');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.getByText('已核对镜头一草稿。')).toBeVisible();
  await page.getByRole('button', { name: '定位节点：镜头一草稿' }).click();

  const header = page.getByText('画布助手').first();
  await header.dblclick();
  await expect(panel).toHaveAttribute('data-assistant-state', 'window');
  await header.dblclick();
  await expect(panel).toHaveAttribute('data-assistant-state', 'maximized');

  await page.getByRole('button', { name: '固定为侧栏' }).click();
  await expect(panel).toHaveAttribute('data-assistant-state', 'sidebar');
  await page.keyboard.press('Escape');
  await expect(panel).toHaveAttribute('data-assistant-state', 'maximized');
  await page.keyboard.press('Escape');
  await expect(panel).toHaveAttribute('data-assistant-state', 'window');
  await page.keyboard.press('Escape');
  await expect(panel).toHaveAttribute('data-assistant-state', 'card');
  await page.keyboard.press('Escape');
  await expect(ball).toBeVisible();

  expect(unexpected).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('mobile three modes: ball -> half -> full -> back to canvas', async ({ page }) => {
  const unexpected: string[] = [];
  await page.setViewportSize({ width: 390, height: 844 });
  await setupMockBackend(page, unexpected);
  await page.goto(projectPath);

  const ball = page.getByRole('button', { name: /打开画布助手/ });
  await expect(ball).toBeVisible({ timeout: 15_000 });
  await ball.click();
  const panel = page.getByRole('region', { name: '画布助手' });
  await expect(panel).toHaveAttribute('data-assistant-state', 'half');
  await page.getByRole('button', { name: '展开全屏' }).click();
  await expect(panel).toHaveAttribute('data-assistant-state', 'full');
  await page.getByRole('button', { name: '返回画布' }).click();
  await expect(page.getByRole('button', { name: /打开画布助手/ })).toBeVisible();

  expect(unexpected).toEqual([]);
});
