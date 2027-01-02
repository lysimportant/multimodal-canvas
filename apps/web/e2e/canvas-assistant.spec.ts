import { expect, test, type Page, type Route } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import type {
  AssistantDirectoryAction,
  AssistantInstructionSettings,
  CanvasAssistantStreamEvent,
  CanvasAssistantTurnRequest,
  CanvasDocument,
} from '@multimodal-canvas/domain';

test.use({ serviceWorkers: 'block' });

const CREDENTIAL_ID = '00000000-0000-4000-8000-000000000001';
const DEFAULT_MODEL = {
  id: 'gemini-4-hydrogen-times',
  name: 'gemini-4-hydrogen-times',
  group: 'gemini-漫剧专用',
  credentialId: CREDENTIAL_ID,
  mediaTypes: ['text'],
  available: true,
  refreshedAt: '2026-12-29T00:00:00.000Z',
};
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

async function setupMockBackend(
  page: Page,
  unexpected: string[],
  canvas = initialCanvas,
  account = {
    id: 'user-e2e-1',
    settings: { enabled: false, content: '', revision: 0 } as AssistantInstructionSettings,
  },
) {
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
          id: account.id,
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
          { group: '0.2', credentialId: CREDENTIAL_ID, status: 'active', modelCount: 1 },
          {
            group: DEFAULT_MODEL.group,
            credentialId: CREDENTIAL_ID,
            status: 'active',
            modelCount: 1,
          },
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
      await json(route, { canvas, deletedAssetIds: [] });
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
          DEFAULT_MODEL,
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
    if (pathname === '/v1/assistant/network' && method === 'GET') {
      await json(route, { enabled: false, revision: 0 });
      return;
    }
    if (pathname === '/v1/assistant/instructions') {
      if (method === 'PATCH') {
        const { expectedAccountId, settings } = route.request().postDataJSON();
        if (expectedAccountId !== account.id) return json(route, {}, 403);
        if (settings.revision !== account.settings.revision) return json(route, {}, 409);
        account.settings = { ...settings, revision: settings.revision + 1 };
      }
      return json(route, { accountId: account.id, settings: account.settings });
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

test('AGENTS.md migrates legacy IndexedDB preferences once and never restores a cleared cloud value', async ({
  page,
}) => {
  const account = { id: 'user-e2e-1', settings: { enabled: false, content: '', revision: 0 } };
  const unexpected: string[] = [];
  await setupMockBackend(page, unexpected, initialCanvas, account);
  await page.goto(projectPath);
  const enter = page.getByRole('button', { name: /打开画布助手/ });
  await expect(enter).toBeVisible();
  await page.evaluate(async (accountId) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('canvas-assistant-v1', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('preferences', 'readwrite');
        const records = tx.objectStore('preferences');
        for (const id of [accountId, 'other-account'])
          records.put({
            scopeKey: JSON.stringify(['instructions', id]),
            accountId: id,
            instructions: {
              enabled: true,
              content: id === accountId ? '旧版前置指令' : '其他账号指令',
            },
          });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, account.id);
  const open = async () => {
    await enter.click();
    await page.getByRole('button', { name: 'AGENTS.md' }).click();
  };
  const field = page.getByRole('textbox', { name: '前置指令' });
  await open();
  await expect(field).toHaveValue('旧版前置指令');
  expect(account.settings).toEqual({ enabled: true, content: '旧版前置指令', revision: 1 });
  await page.reload();
  await open();
  await expect(field).toHaveValue('旧版前置指令');
  expect(account.settings.revision).toBe(1);
  account.settings = { enabled: false, content: '', revision: 2 };
  await page.reload();
  await open();
  await expect(field).toHaveValue('');
  await expect(page.getByRole('switch', { name: '启用前置指令' })).not.toBeChecked();
  expect(account.settings.revision).toBe(2);
  expect(unexpected).toEqual([]);
});

test('AGENTS.md syncs to a clean browser, keeps conflicting drafts, and preserves disabled or cleared settings', async ({
  page,
  browser,
  baseURL,
}) => {
  const account = { id: 'user-e2e-1', settings: { enabled: false, content: '', revision: 0 } };
  const unexpected: string[] = [];
  const other = await browser.newContext({ baseURL, serviceWorkers: 'block' });
  const second = await other.newPage();
  const editor = (device: Page) => device.getByRole('dialog', { name: 'AGENTS.md' });
  const text = (device: Page) => editor(device).getByRole('textbox', { name: '前置指令' });
  const openEditor = async (device: Page) => {
    await device.goto(projectPath);
    await device.getByRole('button', { name: /打开画布助手/ }).click();
    await device.getByRole('button', { name: 'AGENTS.md' }).click();
    await expect(editor(device)).toBeVisible();
  };
  const save = async (device: Page) => {
    await editor(device).getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor(device)).toBeHidden();
  };
  try {
    for (const device of [page, second])
      await setupMockBackend(device, unexpected, initialCanvas, account);
    await openEditor(page);
    await text(page).fill('来自设备一');
    await save(page);
    expect(account.settings).toEqual({ enabled: true, content: '来自设备一', revision: 1 });
    await openEditor(second);
    await expect(text(second)).toHaveValue('来自设备一');
    await expect(editor(second).getByRole('switch')).toBeChecked();
    await text(second).fill('设备二的未保存草稿');
    await openEditor(page);
    await text(page).fill('来自设备一的新版本');
    await editor(page).getByRole('switch').click();
    await save(page);
    await editor(second).getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor(second).getByRole('alert')).toContainText('另一台设备');
    await expect(text(second)).toHaveValue('设备二的未保存草稿');
    expect(account.settings).toEqual({
      enabled: false,
      content: '来自设备一的新版本',
      revision: 2,
    });
    await editor(second).getByRole('button', { name: '载入服务器版本' }).click();
    await expect(text(second)).toHaveValue('来自设备一的新版本');
    await expect(editor(second).getByRole('switch')).not.toBeChecked();
    await text(second).clear();
    await save(second);
    await openEditor(page);
    await expect(text(page)).toHaveValue('');
    await expect(editor(page).getByRole('switch')).not.toBeChecked();
    expect(account.settings.revision).toBe(3);
    expect(unexpected).toEqual([]);
  } finally {
    await other.close();
  }
});

for (const { device, width, height, theme } of [
  { device: 'desktop', width: 1440, height: 900, theme: 'dark' },
  { device: 'mobile', width: 390, height: 844, theme: 'light' },
  { device: 'compact', width: 320, height: 568, theme: 'dark' },
]) {
  test.describe(`${device} two-column model picker`, () => {
    const touch = device !== 'desktop';
    test.use({ hasTouch: touch, viewport: { width, height } });
    test('keeps groups and models independently scrollable', async ({ page }) => {
      const unexpected: string[] = [];
      page.on('pageerror', (error) => unexpected.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') unexpected.push(message.text());
      });
      await setupMockBackend(page, unexpected);
      const model = (group: string, id: string) => ({
        id,
        name: id,
        group,
        credentialId: CREDENTIAL_ID,
        mediaTypes: ['text'],
        available: true,
        refreshedAt: '2026-12-29T00:00:00.000Z',
      });
      const models = [
        ...[
          '6.3Astra',
          'gpt-6.3-astra',
          'gpt-5.6',
          'gpt-5.5',
          'gpt-5.4-mini',
          'gpt-5.4-nano',
          'o4-mini',
          'o3',
          'o1',
          'gpt-4.1',
          'gpt-4o',
          'gpt-4o-mini',
        ].map((id) => model('0.2', id)),
        ...[
          'claude-fable-5',
          'claude-fable-5-1',
          'claude-opus-4-8',
          'claude-opus-5',
          'claude-opus-5-5',
        ].map((id) => model('claude_MAX', id)),
        model('默认分组', 'gpt-5.6'),
        model('长名称测试分组-创作与多模态', 'long-model-' + 'multimodal'.repeat(5)),
        ...Array.from({ length: 14 }, (_, i) => model(`创作组 ${i + 1}`, 'story-writer')),
      ];
      await page.route('**/v1/models', (route) => json(route, { models }));
      await page.goto(projectPath);
      await page.getByRole('button', { name: /打开画布助手/ }).click();
      const panel = page.getByRole('region', { name: '画布助手' });
      const trigger = panel.getByRole('button', { name: '选择对话模型' });
      const popup = panel.getByRole('dialog', { name: '对话模型列表' });
      const groups = popup.getByRole('group', { name: '模型分组' });
      const list = popup.getByRole('listbox', { name: '模型选项' });
      const search = popup.getByRole('searchbox', { name: '搜索对话模型' });
      const group = (name: string) => groups.getByRole('button', { name, exact: true });
      const option = (name: string) => list.getByRole('option', { name, exact: true });
      await expect(trigger).toHaveText('选择模型');
      await trigger.click();
      await group('0.2').click();
      await option('0.2 · 6.3Astra').click();
      await expect(trigger).toHaveText('0.2 · 6.3Astra');
      await trigger.click();
      await page.evaluate(
        (theme) =>
          document
            .querySelectorAll('[data-theme]')
            .forEach((el) => el.setAttribute('data-theme', theme)),
        theme,
      );
      await expect(group('0.2')).toHaveAttribute('aria-pressed', 'true');
      await expect(option('0.2 · 6.3Astra')).toHaveAttribute('aria-selected', 'true');
      await expect(option('0.2 · 6.3Astra')).toHaveText('6.3Astra');
      if (touch) await expect(search).not.toBeFocused();
      else await expect(search).toBeFocused();
      const outer = (await panel.boundingBox())!;
      const box = (await popup.boundingBox())!;
      const left = (await groups.boundingBox())!;
      const right = (await list.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(outer.y);
      expect(box.y + box.height).toBeLessThanOrEqual(outer.y + outer.height);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(left.x + left.width).toBeCloseTo(right.x, 0);
      expect(left.y).toEqual(right.y);
      for (const pane of [groups, list]) {
        expect(
          await pane.evaluate(
            (el) =>
              el.clientHeight >= 100 &&
              el.scrollHeight > el.clientHeight &&
              el.scrollWidth <= el.clientWidth,
          ),
        ).toBe(true);
      }
      await popup.screenshot({
        path: test.info().outputPath('picker-' + device + '.png'),
        animations: 'disabled',
      });
      await list.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      expect(await groups.evaluate((el) => el.scrollTop)).toBe(0);
      await group('claude_MAX').click();
      await expect(list.getByRole('option')).toHaveCount(5);
      await expect(option('claude_MAX · claude-fable-5')).toHaveText('claude-fable-5');
      expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
      await expect(trigger).toContainText('0.2 · 6.3Astra');
      await search.fill('gpt-5.6');
      await expect(list.getByRole('option')).toHaveCount(2);
      await expect(option('默认分组 · gpt-5.6')).toContainText('默认分组');
      await popup.screenshot({
        path: test.info().outputPath('search-' + device + '.png'),
        animations: 'disabled',
      });
      await search.fill('long-model');
      await expect(list.getByRole('option')).toHaveCount(1);
      expect(await list.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await search.fill('missing-model');
      await expect(popup.getByRole('status')).toHaveText('没有匹配的可用文本模型');
      await search.clear();
      await expect(group('claude_MAX')).toHaveAttribute('aria-pressed', 'true');
      models.push(model('claude_MAX', 'claude-new'));
      await popup.getByRole('button', { name: '刷新模型目录' }).click();
      await expect(option('claude_MAX · claude-new')).toBeAttached();
      await page.keyboard.press('Escape');
      await expect(popup).toBeHidden();
      await expect(trigger).toBeFocused();
      await trigger.click();
      await search.press('ArrowDown');
      await page.keyboard.press('End');
      await expect(option('0.2 · gpt-4o-mini')).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(trigger).toContainText('0.2 · gpt-4o-mini');
      await trigger.click();
      await expect(option('0.2 · gpt-4o-mini')).toBeInViewport({ ratio: 0.95 });
      await popup.getByRole('button', { name: '关闭模型列表' }).click();
      await expect(trigger).toBeFocused();
      expect(unexpected).toEqual([]);
    });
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
  await expect(modelTrigger).toHaveText(`${DEFAULT_MODEL.group} · ${DEFAULT_MODEL.id}`);
  await expect(page.getByRole('button', { name: '推理强度' })).toHaveText('high');
  await modelTrigger.click();
  await page
    .getByRole('group', { name: '模型分组' })
    .getByRole('button', { name: 'default', exact: true })
    .click();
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

for (const { device, viewport, state } of [
  { device: 'desktop', viewport: { width: 1600, height: 960 }, state: 'card' },
  { device: 'mobile', viewport: { width: 390, height: 844 }, state: 'half' },
]) {
  test(`${device} long reply keeps details, node links and latest-message navigation usable`, async ({
    page,
  }) => {
    const unexpected: string[] = [];
    const nodeCitations = Array.from({ length: 20 }, (_, index) => ({
      nodeId: `node-scene-${index + 1}`,
      label: `镜头段落 ${index + 1}`,
    }));
    const canvas: CanvasDocument = {
      ...initialCanvas,
      nodes: nodeCitations.map(({ nodeId, label }, index) => ({
        id: nodeId,
        type: 'text',
        position: { x: (index % 5) * 360, y: Math.floor(index / 5) * 300 },
        data: { label, mediaType: 'text', mode: 'generate', prompt: '合成镜头' },
      })),
    };
    const conclusion = '长消息已核对全部镜头段落。';
    await page.setViewportSize(viewport);
    await setupMockBackend(page, unexpected, canvas);
    await page.route(`**/v1/projects/${projectId}/assistant/turns`, async (route) => {
      const { turnId, conversationId } = route.request().postDataJSON() as {
        turnId: string;
        conversationId: string;
      };
      const events: CanvasAssistantStreamEvent[] = [
        { type: 'turn.started', turnId, seq: 1, conversationId },
      ];
      const tools = ['get_canvas', 'list_assets', 'list_models', 'list_project_runs'] as const;
      tools.forEach((toolName, index) => {
        const callId = `mock-tool-${index + 1}`;
        events.push(
          { type: 'tool.started', turnId, seq: events.length + 1, callId, toolName },
          {
            type: 'tool.finished',
            turnId,
            seq: events.length + 2,
            callId,
            toolName,
            status: 'succeeded',
            summary: `合成检查步骤 ${index + 1}`,
          },
        );
      });
      const body = Array.from(
        { length: 28 },
        (_, index) =>
          `段落 ${index + 1}：镜头先交代空间，再跟随人物移动。检查前后景的方向、光线和动作是否连贯。`,
      );
      events.push(
        {
          type: 'message.delta',
          turnId,
          seq: events.length + 1,
          text: [...body, conclusion].join('\n\n'),
        },
        {
          type: 'done',
          turnId,
          seq: events.length + 2,
          status: 'completed',
          nodeCitations,
          requestIds: ['req-assistant-long'],
          runIds: [],
        },
      );
      await route.fulfill({
        contentType: 'application/x-ndjson; charset=utf-8',
        body: events.map((event) => JSON.stringify(event)).join('\n') + '\n',
      });
    });
    await page.goto(projectPath);

    await page.getByRole('button', { name: /打开画布助手/ }).click();
    const panel = page.getByRole('region', { name: '画布助手' });
    await expect(panel).toHaveAttribute('data-assistant-state', state);
    await panel.getByLabel('向画布助手提问').fill('检查全部镜头段落。');
    await panel.getByRole('button', { name: '发送', exact: true }).click();

    const log = panel.getByRole('log', { name: '对话消息' });
    await expect(log.getByText(conclusion)).toBeVisible();
    const bottomGap = () => log.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    await expect.poll(bottomGap).toBeLessThanOrEqual(2);

    const latest = panel.getByRole('button', { name: '回到最新消息', exact: true });
    await expect(latest).toBeHidden();
    await log.evaluate((el) => el.scrollTo(0, 0));
    await expect(latest).toBeVisible();
    await expect(latest).toBeInViewport();
    await expect
      .poll(async () => {
        const logBounds = (await log.boundingBox())!;
        const buttonBounds = (await latest.boundingBox())!;
        const overlapWidth =
          Math.min(logBounds.x + logBounds.width, buttonBounds.x + buttonBounds.width) -
          Math.max(logBounds.x, buttonBounds.x);
        const overlapHeight =
          Math.min(logBounds.y + logBounds.height, buttonBounds.y + buttonBounds.height) -
          Math.max(logBounds.y, buttonBounds.y);
        return Math.min(overlapWidth, overlapHeight);
      })
      .toBeLessThanOrEqual(1);
    await latest.click();
    await expect(latest).toBeHidden();
    await expect.poll(bottomGap).toBeLessThanOrEqual(2);

    const execution = log.getByText('执行详情', { exact: true });
    const trace = log.getByText(/合成检查步骤 4/);
    const requestId = log.getByText('req-assistant-long', { exact: true });
    await expect(trace).toBeHidden();
    for (let repeat = 0; repeat < 2; repeat += 1) {
      await execution.click();
      await expect(trace).toBeVisible();
      await expect(requestId).toBeVisible();
      await execution.click();
      await expect(trace).toBeHidden();
      await expect(requestId).toBeHidden();
    }

    const citations = log.getByRole('button', { name: /^关联节点/ });
    const lastCitation = log.getByRole('button', { name: '定位节点：镜头段落 20', exact: true });
    await expect(lastCitation).toBeHidden();
    await citations.click();
    await expect(log.getByRole('button', { name: /^定位节点：/ })).toHaveCount(20);
    await expect(lastCitation).toBeVisible();
    await lastCitation.click();
    const target = page.locator('.react-flow__node[data-id="node-scene-20"]');
    await expect
      .poll(async () =>
        target.evaluate((node) => {
          const box = node.getBoundingClientRect();
          const viewport = node.closest('.react-flow')!.getBoundingClientRect();
          return Math.hypot(
            box.x + box.width / 2 - (viewport.x + viewport.width / 2),
            box.y + box.height / 2 - (viewport.y + viewport.height / 2),
          );
        }),
      )
      .toBeLessThan(4);
    expect(unexpected).toEqual([]);
  });
}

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
  await expect(page.locator('.canvas-assistant-ball')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '本地文件夹' })).toBeVisible();
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('mobile.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '展开全屏' }).click();
  await expect(panel).toHaveAttribute('data-assistant-state', 'full');
  await page.getByRole('button', { name: '返回画布' }).click();
  await expect(page.getByRole('button', { name: /打开画布助手/ })).toBeVisible();

  expect(unexpected).toEqual([]);
});

test('waterfall and floating card share an interruptible reveal and collapse', async ({ page }) => {
  const unexpected: string[] = [];
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await setupMockBackend(page, unexpected);
  page.on('pageerror', (error) => unexpected.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' || message.text().includes('Blocked aria-hidden'))
      unexpected.push(message.text());
  });
  await page.goto(projectPath);
  const ball = page.locator('.canvas-assistant-ball');
  const panel = page.locator('.canvas-assistant-panel');
  const flow = page.locator('.canvas-assistant-ball-flow');
  await expect(ball).toBeVisible();

  // 在一帧内切换方向，验证卡片和水流均沿用原动画的进度。
  const sample = await ball.evaluate(async (toggle: HTMLButtonElement) => {
    const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    toggle.click();
    await frame();
    const surface = document.querySelector<HTMLElement>('.canvas-assistant-panel')!;
    const water = document.querySelector<HTMLElement>('.canvas-assistant-ball-flow')!;
    const track = (el: HTMLElement) => el.getAnimations().find((a) => a.constructor === Animation)!;
    const rise = track(surface),
      stream = track(water);
    const duration = Number(rise.effect!.getComputedTiming().duration);
    const seek = (fraction: number) => {
      for (const a of [rise, stream]) {
        a.pause();
        a.currentTime = fraction * duration;
      }
      const bounds = surface.getBoundingClientRect();
      return {
        width: surface.offsetWidth,
        height: surface.offsetHeight,
        visualWidth: bounds.width,
        visualHeight: bounds.height,
      };
    };
    const early = seek(0.04);
    const middle = seek(0.43);
    toggle.click();
    await frame();
    const closing = surface.inert && rise.playbackRate < 0 && stream.playbackRate < 0;
    const streamDirection = getComputedStyle(water.querySelector('path')!).animationDirection;
    const ballCloseAnimation = getComputedStyle(toggle).animationName;
    const ballTransform = getComputedStyle(toggle).transform;
    const panelKeyframes = rise.effect!.getKeyframes();
    const streamKeyframes = stream.effect!.getKeyframes();
    const returning = seek(0.36);
    toggle.click();
    await frame();
    return {
      early,
      middle,
      returning,
      full: { width: surface.offsetWidth, height: surface.offsetHeight },
      closing,
      streamDirection,
      ballCloseAnimation,
      ballTransform,
      panelKeyframes,
      streamKeyframes,
      same: rise === track(surface) && stream === track(water),
      reopened: !surface.inert && rise.playbackRate > 0 && stream.playbackRate > 0,
      resumed: Number(rise.currentTime) / duration,
    };
  });
  expect(sample.early).toMatchObject(sample.full);
  expect(sample.middle).toMatchObject(sample.full);
  expect(sample.returning).toMatchObject(sample.full);
  expect(sample.early.visualWidth).toBe(sample.full.width);
  expect(sample.middle.visualHeight).toBe(sample.full.height);
  expect(sample).toMatchObject({
    closing: true,
    streamDirection: 'normal',
    ballCloseAnimation: 'canvas-assistant-ball-close-glow',
    ballTransform: 'none',
    same: true,
    reopened: true,
  });
  expect(
    sample.panelKeyframes.every(
      (frame) => frame.transform === undefined && frame.clipPath === undefined,
    ),
  ).toBe(true);
  expect(
    sample.streamKeyframes.every((frame) =>
      Object.keys(frame).every((key) =>
        ['opacity', 'offset', 'easing', 'composite', 'computedOffset'].includes(key),
      ),
    ),
  ).toBe(true);
  await expect(panel.locator('.canvas-assistant-water-wash')).toHaveCount(1);
  expect(sample.resumed).toBeGreaterThanOrEqual(0.35);
  expect(sample.resumed).toBeLessThan(0.8);
  await expect(panel).not.toHaveClass(/is-emerging/);
  await expect(flow).toBeVisible();
  await page.getByRole('button', { name: '收起为悬浮球' }).click();
  await expect(ball).toBeFocused();
  await expect(panel).toHaveCount(0);
  await expect(flow).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await ball.click();
  await expect(panel).not.toHaveClass(/is-emerging/);
  await expect(panel.locator('.canvas-assistant-water-wash')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(ball).toBeFocused();
  expect(unexpected).toEqual([]);
});

test('desktop card moves with its ball and resizes from the left edge', async ({ page }) => {
  const unexpected: string[] = [];
  await page.setViewportSize({ width: 1600, height: 960 });
  await setupMockBackend(page, unexpected);
  await page.goto(projectPath);
  await page.getByRole('button', { name: /打开画布助手/ }).click();
  const panel = page.getByRole('region', { name: '画布助手' });
  const ball = page.getByRole('button', { name: '收起画布助手' });
  await expect(panel).not.toHaveClass(/is-emerging/);
  await expect(panel).toHaveCSS('width', '760px');
  await expect(panel).toHaveCSS('height', '760px');
  await expect(page.locator('.canvas-assistant-ball-flow')).toBeVisible();
  const before = (await panel.boundingBox())!;
  const center = async () => ball.evaluate((el) => el.offsetLeft + el.offsetWidth / 2);
  const start = await center();
  const header = (await panel.locator(':scope > .canvas-assistant-header').boundingBox())!;
  await page.mouse.move(header.x + 210, header.y + 18);
  await page.mouse.down();
  await page.mouse.move(header.x + 110, header.y + 18, { steps: 8 });
  await expect.poll(async () => (await panel.boundingBox())!.x).toBe(before.x - 100);
  expect(await center()).toBe(start - 100);
  await page.mouse.up();
  const edge = panel.locator('[data-assistant-resize-edge="w"]');
  const handle = (await edge.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 80);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 - 70, handle.y + 80, { steps: 5 });
  await page.mouse.up();
  await expect(panel).toHaveCSS('width', '830px');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('.canvas-assistant-ball-flow')).toHaveCSS('animation-name', 'none');
  await page.getByLabel('向画布助手提问').fill('请检查第一幕的镜头衔接和角色动作。');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.getByText('已核对镜头一草稿。')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('desktop.png'), animations: 'disabled' });
  expect(unexpected).toEqual([]);
});

test('local files use explicit snapshots and reviewed writes, isolated from the next turn', async ({
  page,
}) => {
  const unexpected: string[] = [];
  await setupMockBackend(page, unexpected);
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showDirectoryPicker', {
      value: async () => {
        const root = await navigator.storage.getDirectory();
        for (const [name, text] of [
          ['AGENTS.md', '合成规则'],
          ['story.md', '旧分镜'],
          ['private.md', '未选文本'],
        ]) {
          const handle = await root.getFileHandle(name, { create: true });
          const writer = await handle.createWritable();
          await writer.write(text);
          await writer.close();
        }
        return root;
      },
    });
  });
  const requests: string[] = [];
  await page.route('**/assistant/turns', async (route) => {
    requests.push(route.request().postData()!);
    const { turnId, conversationId } = route.request().postDataJSON();
    const stream = [
      { type: 'turn.started', turnId, seq: 1, conversationId },
      { type: 'file.proposed', turnId, seq: 2, path: 'story.md', content: '新分镜' },
      { type: 'message.delta', turnId, seq: 3, text: '已准备改稿。' },
      { type: 'done', turnId, seq: 4, status: 'completed', requestIds: [], runIds: [] },
    ];
    await route.fulfill({
      contentType: 'application/x-ndjson',
      body: stream.map((e) => JSON.stringify(e)).join('\n') + '\n',
    });
  });
  await page.goto(projectPath);
  const disk = () =>
    page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      return (await (await root.getFileHandle('story.md')).getFile()).text();
    });
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.getByRole('button', { name: /打开画布助手/ }).click();
  await button('本地文件夹').click();
  await expect(page.getByRole('dialog', { name: '本地文件夹' })).toBeFocused();
  await expect(page.getByRole('textbox', { name: '向画布助手提问' })).toHaveCount(0);
  for (const name of ['AGENTS.md', 'story.md']) {
    await page.getByRole('button', { name: new RegExp('^' + name) }).click();
    await button('加入本轮').click();
  }
  await button('返回对话').click();
  await expect(button('本地文件夹')).toBeFocused();
  expect(requests).toEqual([]);
  const input = page.getByLabel('向画布助手提问');
  await input.fill('按项目约定润色');
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const writer = await (await root.getFileHandle('AGENTS.md')).createWritable();
    await writer.write('合成规则第二版');
    await writer.close();
  });
  await button('发送').click();
  await expect(page.getByText(/AGENTS\.md 已变更/)).toBeVisible();
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: /^AGENTS\.md/ }).click();
  await expect(page.getByText('合成规则第二版')).toBeVisible();
  await button('加入本轮').click();
  await button('返回对话').click();
  await button('发送').click();
  await expect(button('确认写入')).toBeVisible();
  expect(requests[0]).toContain('合成规则第二版');
  expect(requests[0]).toContain('旧分镜');
  expect(requests[0]).not.toContain('未选文本');
  expect(await disk()).toBe('旧分镜');
  await page.screenshot({ path: test.info().outputPath('review.png'), animations: 'disabled' });
  await button('确认写入').click();
  await expect(page.getByText('已写入并核对 story.md')).toBeVisible();
  expect(await disk()).toBe('新分镜');
  await button('断开文件夹').click();
  await input.fill('检查画布');
  await button('发送').click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).not.toMatch(/合成规则|旧分镜|已准备改稿|story\.md|workspace/);
  await expect(button('确认写入')).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

test('full directory permission automatically applies local operations and stops when revoked', async ({
  page,
}) => {
  const unexpected: string[] = [];
  const fixtureName = 'assistant-full-permission-fixture';
  const original = '合成镜头第一版。';
  const updated = '合成镜头第二版，添加人物动作。';
  const readInstruction = '读取 scene.txt 并补充人物动作。';
  const directoryChange = (change: AssistantDirectoryAction) =>
    ({ type: 'directory.proposed', change }) as const;
  const blockedChanges = [
    directoryChange({ action: 'create', path: 'blocked.txt', content: '不应写入。' }),
    directoryChange({ action: 'read', path: 'probe.txt' }),
  ];
  const turns = [
    { message: '检查授权前的目录边界。', reply: '授权前检查结束。', changes: blockedChanges },
    {
      message: '在这里新建 scene.txt，写一段合成镜头。',
      reply: '已准备新建镜头文件。',
      changes: [directoryChange({ action: 'create', path: 'scene.txt', content: original })],
    },
    {
      message: readInstruction,
      reply: '准备读取原文。',
      changes: [directoryChange({ action: 'read', path: 'scene.txt' })],
    },
    {
      message: readInstruction,
      reply: '已准备更新镜头文件。',
      changes: [{ type: 'file.proposed', path: 'scene.txt', content: updated } as const],
    },
    {
      message: '将 scene.txt 改名为 final.txt。',
      reply: '已准备改名。',
      changes: [directoryChange({ action: 'rename', path: 'scene.txt', to: 'final.txt' })],
    },
    {
      message: '在当前目录新建空文件夹 shots。',
      reply: '已准备新建空文件夹。',
      changes: [directoryChange({ action: 'mkdir', path: 'shots' })],
    },
    {
      message: '删除 final.txt 和空文件夹 shots。',
      reply: '已准备删除文件与空文件夹。',
      changes: [
        directoryChange({ action: 'delete', path: 'final.txt' }),
        directoryChange({ action: 'delete', path: 'shots' }),
      ],
    },
    { message: '检查权限关闭后的目录边界。', reply: '权限关闭检查结束。', changes: blockedChanges },
  ];

  await page.setViewportSize({ width: 1600, height: 960 });
  await setupMockBackend(page, unexpected);
  await page.addInitScript((folder) => {
    const access: string[] = [];
    Object.defineProperty(window, 'assistantDirectoryFixtureAccess', { value: access });
    Object.defineProperty(window, 'showDirectoryPicker', {
      value: async () => {
        const storage = await navigator.storage.getDirectory();
        const root = await storage.getDirectoryHandle(folder, { create: true });
        const getFileHandle = root.getFileHandle.bind(root);
        Object.defineProperty(root, 'getFileHandle', {
          value: (name: string, options?: FileSystemGetFileOptions) => {
            access.push(name);
            return getFileHandle(name, options);
          },
        });
        Object.defineProperty(root, 'requestPermission', {
          value: async () => 'granted',
        });
        return root;
      },
    });
  }, fixtureName);
  const requests: CanvasAssistantTurnRequest[] = [];
  await page.route(`**/v1/projects/${projectId}/assistant/turns`, async (route) => {
    const step = turns[requests.length];
    const request = route.request().postDataJSON() as CanvasAssistantTurnRequest;
    requests.push(request);
    if (!step) {
      unexpected.push('多发了助手轮次');
      await route.abort();
      return;
    }
    const { turnId, conversationId } = request;
    const stream: CanvasAssistantStreamEvent[] = [
      { type: 'turn.started', turnId, conversationId, seq: 1 },
      ...step.changes.map((event, index) => ({ ...event, turnId, seq: index + 2 })),
      { type: 'message.delta', turnId, seq: step.changes.length + 2, text: step.reply },
      {
        type: 'done',
        turnId,
        seq: step.changes.length + 3,
        status: 'completed',
        requestIds: [],
        runIds: [],
      },
    ];
    await route.fulfill({
      contentType: 'application/x-ndjson; charset=utf-8',
      body: stream.map((event) => JSON.stringify(event)).join('\n') + '\n',
    });
  });
  await page.goto(projectPath);

  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: '本地文件夹' });
  const input = page.getByRole('textbox', { name: '向画布助手提问' });
  const accessLog = () =>
    page.evaluate(() => Reflect.get(window, 'assistantDirectoryFixtureAccess') as string[]);
  const diskEntries = () =>
    page.evaluate(async (folder) => {
      const storage = await navigator.storage.getDirectory();
      const root = await storage.getDirectoryHandle(folder);
      const entries: Array<{ name: string; kind: string }> = [];
      const handle = root as FileSystemDirectoryHandle & {
        entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
      };
      for await (const [name, entry] of handle.entries()) {
        entries.push({ name, kind: entry.kind });
      }
      return entries.sort((left, right) => left.name.localeCompare(right.name));
    }, fixtureName);
  const diskText = (name: string) =>
    page.evaluate(
      async ({ folder, name }) => {
        const storage = await navigator.storage.getDirectory();
        const root = await storage.getDirectoryHandle(folder);
        try {
          return (await (await root.getFileHandle(name)).getFile()).text();
        } catch (error) {
          if (error instanceof DOMException && error.name === 'NotFoundError') return null;
          throw error;
        }
      },
      { folder: fixtureName, name },
    );
  const returnToChat = async () => {
    await button('返回对话').click();
    await expect(input).toBeVisible();
  };
  const send = async (index: number) => {
    const { message, reply } = turns[index]!;
    await input.fill(message);
    await button('发送').click();
    await expect(page.getByText(reply, { exact: true })).toBeVisible();
  };
  const expectNoReview = async () => {
    await expect(
      page.getByRole('button', { name: /^(确认写入|允许读取并继续|确认改名|确认创建|确认删除)$/ }),
    ).toHaveCount(0);
  };

  await page.getByRole('button', { name: /打开画布助手/ }).click();
  await button('本地文件夹').click();
  await expect(dialog.getByText('当前目录没有可选文件')).toBeVisible();
  expect(await diskEntries()).toEqual([]);
  await returnToChat();
  await send(0);
  expect(requests[0]!.context?.directory).toBeUndefined();
  expect(requests[0]!.context?.workspace).toBeUndefined();
  expect(await accessLog()).toEqual([]);
  expect(await diskEntries()).toEqual([]);
  await expectNoReview();

  await button('本地文件夹').click();
  await button('完全权限').click();
  await expect(dialog).toBeHidden();
  await expect(input).toBeVisible();
  await send(1);
  await expect.poll(() => diskText('scene.txt')).toBe(original);
  expect(requests[1]!.context?.directory).toEqual({ access: 'full', path: '', entries: [] });
  expect(requests[1]!.context?.workspace).toBeUndefined();
  await expectNoReview();

  await send(2);
  await expect(page.getByText(turns[3]!.reply, { exact: true })).toBeVisible();
  await expect.poll(() => diskText('scene.txt')).toBe(updated);
  expect(requests[2]!.context?.directory).toEqual({
    access: 'full',
    path: '',
    entries: [{ path: 'scene.txt', kind: 'file' }],
  });
  expect(requests[2]!.context?.workspace).toBeUndefined();
  expect(requests[3]).toMatchObject({
    conversationId: requests[2]!.conversationId,
    message: readInstruction,
    context: { workspace: [{ path: 'scene.txt', content: original }] },
  });
  expect(requests[3]!.turnId).not.toBe(requests[2]!.turnId);
  await expectNoReview();

  await send(4);
  await expect.poll(diskEntries).toEqual([{ name: 'final.txt', kind: 'file' }]);
  expect(await diskText('final.txt')).toBe(updated);
  await expectNoReview();
  await send(5);
  await expect.poll(diskEntries).toEqual([
    { name: 'final.txt', kind: 'file' },
    { name: 'shots', kind: 'directory' },
  ]);
  await expectNoReview();
  await send(6);
  await expect.poll(diskEntries).toEqual([]);
  await expectNoReview();

  // The test leaves an observable read target in the isolated directory before revoking access.
  await page.evaluate(async (folder) => {
    const storage = await navigator.storage.getDirectory();
    const root = await storage.getDirectoryHandle(folder);
    const file = await root.getFileHandle('probe.txt', { create: true });
    const writer = await file.createWritable();
    await writer.write('权限关闭后不得外发的合成探针。');
    await writer.close();
  }, fixtureName);
  if (!(await button('关闭完全权限').isVisible())) await button('本地文件夹').click();
  await button('关闭完全权限').click();
  await returnToChat();
  await send(7);
  expect(requests[7]!.context?.directory).toBeUndefined();
  expect(requests[7]!.context?.workspace).toBeUndefined();
  expect(requests.map((request) => request.message)).toEqual(turns.map((step) => step.message));
  expect(await diskEntries()).toEqual([{ name: 'probe.txt', kind: 'file' }]);
  const openedFiles = await accessLog();
  expect(openedFiles).not.toContain('probe.txt');
  expect(openedFiles).not.toContain('blocked.txt');
  await expectNoReview();
  expect(unexpected).toEqual([]);
});

test('local executor saves before testing, feeds failures back, and stops when permission changes', async ({
  page,
}) => {
  const unexpected: string[] = [];
  const failures: string[] = [];
  page.on('pageerror', (error) => failures.push(error.message));
  const real = process.env.CANVAS_EXECUTOR_E2E === '1';
  await page.setViewportSize({ width: 1420, height: 900 });
  await setupMockBackend(page, unexpected);
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showDirectoryPicker', {
      value: async () => {
        const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle('test-workspace', { create: true });
        Object.defineProperty(root, 'requestPermission', { value: async () => 'granted' });
        const writer = await (
          await root.getFileHandle('unrelated.txt', { create: true })
        ).createWritable();
        await writer.write('synthetic-private-fixture');
        await writer.close();
        return root;
      },
    });
  });

  const path = 'sum.test.js';
  const broken = "require('node:assert').equal(1 + 1, 3);";
  const fixed = "require('node:assert').equal(1 + 1, 2); console.log('sum-ok');";
  const commands: string[] = [];
  let disconnected = false;
  await page.route('http://127.0.0.1:17862/**', async (route) => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    const { pathname } = new URL(request.url());
    const body = request.postDataJSON();
    if (pathname === '/disconnect') disconnected = true;
    if (pathname === '/run') {
      commands.push(body.task);
      if (body.task === 'node --version') expect(body.files).toEqual([]);
      else
        expect(body.files).toContainEqual({
          path,
          content: commands.length === 2 ? broken : fixed,
        });
    }
    if (real) return route.continue();
    if (pathname === '/connect')
      return json(route, { token: 'mock-local-session', expiresAt: Date.now() + 60000 });
    if (pathname === '/disconnect') return json(route, { ok: true });
    return json(route, {
      task: body.task,
      exitCode: commands.length === 2 ? 1 : 0,
      output: ['v24.12.0', 'AssertionError', 'sum-ok'][commands.length - 1],
      timedOut: false,
      truncated: false,
      durationMs: 10,
    });
  });

  const turns: CanvasAssistantTurnRequest[] = [];
  await page.route('**/v1/projects/' + projectId + '/assistant/turns', async (route) => {
    const request = route.request().postDataJSON() as CanvasAssistantTurnRequest;
    const { turnId, conversationId } = request;
    const i = turns.length;
    turns.push(request);
    const changes =
      i === 0
        ? [{ type: 'directory.proposed', change: { action: 'create', path, content: broken } }]
        : i === 1
          ? [{ type: 'file.proposed', path, content: fixed }]
          : [];
    const stream = [
      { type: 'turn.started', conversationId },
      ...changes,
      { type: 'command.proposed', task: 'node --test' },
      { type: 'message.delta', text: ['开始验证', '修复后复测', '复测已结束', '只读结束'][i] },
      { type: 'done', status: 'completed', requestIds: [], runIds: [] },
    ];
    await route.fulfill({
      contentType: 'application/x-ndjson; charset=utf-8',
      body:
        stream
          .map((event, index) => JSON.stringify({ ...event, turnId, seq: index + 1 }))
          .join('\n') + '\n',
    });
  });
  await page.goto(projectPath);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const input = page.getByRole('textbox', { name: '向画布助手提问' });
  await page.getByRole('button', { name: /打开画布助手/ }).click();
  await button('本地文件夹').click();
  await expect(button('连接本地执行器')).toHaveCount(0);
  await button('完全权限').click();
  await button('本地文件夹').click();
  await button('连接本地执行器').click();
  await button('手动运行').click();
  await expect(page.getByText('v24.12.0')).toBeVisible({ timeout: 10000 });
  expect(turns).toHaveLength(0);
  await page.screenshot({ path: test.info().outputPath('executor.png'), animations: 'disabled' });
  await button('返回对话').click();
  const message = '创建并运行合成测试，失败就修复后再验证';
  await input.fill(message);
  await button('发送').click();
  await expect(page.getByText('复测已结束', { exact: true })).toBeVisible({ timeout: 15000 });
  expect(turns.map((turn) => turn.message)).toEqual([message, message, message]);
  expect(new Set(turns.map((turn) => turn.turnId)).size).toBe(3);
  expect(turns[0].context?.executor?.results).toEqual([]);
  expect(turns[1].context?.executor?.results[0]).toMatchObject({
    exitCode: 1,
    output: expect.stringContaining('AssertionError'),
  });
  expect(turns[2].context?.executor?.results[1]).toMatchObject({
    exitCode: 0,
    output: expect.stringContaining('sum-ok'),
  });
  expect(turns[2].context?.executor?.tasks).toEqual([]);
  expect(JSON.stringify(turns)).not.toMatch(
    /mock-local-session|synthetic-private-fixture|"scope"|"token"/,
  );
  await button('Ask').click();
  await expect.poll(() => disconnected).toBe(true);
  await input.fill('只读检查');
  await button('发送').click();
  await expect(page.getByText('只读结束', { exact: true })).toBeVisible();
  expect(turns[3].context?.executor).toBeUndefined();
  expect(commands).toEqual(['node --version', 'node --test', 'node --test']);
  expect(failures).toEqual([]);
  expect(unexpected).toEqual([]);
});

test('stopping a live local executor task removes its container without another model request', async ({
  page,
}) => {
  test.skip(process.env.CANVAS_EXECUTOR_E2E !== '1', 'Requires the local executor and Docker');
  const containers = () =>
    execFileSync(
      'docker',
      ['ps', '-a', '--filter', 'name=canvas-assistant-check-', '--format', '{{.Names}}'],
      { windowsHide: true, encoding: 'utf8', timeout: 5000 },
    )
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  const before = new Set(containers());
  const unexpected: string[] = [];
  await setupMockBackend(page, unexpected);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showDirectoryPicker', {
      value: async () => {
        const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle('cancel-fixture', { create: true });
        Object.defineProperty(root, 'requestPermission', { value: async () => 'granted' });
        const writer = await (
          await root.getFileHandle('slow.test.js', { create: true })
        ).createWritable();
        await writer.write('setTimeout(() => {}, 30000)');
        await writer.close();
        return root;
      },
    });
  });
  let calls = 0;
  await page.route('**/v1/projects/' + projectId + '/assistant/turns', async (route) => {
    calls++;
    const { turnId, conversationId } = route.request().postDataJSON();
    const events = [
      { type: 'turn.started', conversationId },
      { type: 'command.proposed', task: 'node --test' },
      { type: 'message.delta', text: '准备运行合成慢测试' },
      { type: 'done', status: 'completed', requestIds: [], runIds: [] },
    ];
    await route.fulfill({
      contentType: 'application/x-ndjson',
      body:
        events
          .map((event, index) => JSON.stringify({ ...event, turnId, seq: index + 1 }))
          .join('\n') + '\n',
    });
  });
  await page.goto(projectPath);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await page.getByRole('button', { name: /打开画布助手/ }).click();
  await button('本地文件夹').click();
  await button('完全权限').click();
  await button('本地文件夹').click();
  await button('连接本地执行器').click();
  await expect(button('手动运行')).toBeVisible();
  const dialog = page.getByRole('dialog', { name: '本地文件夹' });
  await expect(dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
  await page.screenshot({
    path: test.info().outputPath('executor-mobile.png'),
    animations: 'disabled',
  });
  await button('返回对话').click();
  await page.getByRole('textbox', { name: '向画布助手提问' }).fill('测试取消操作');
  await button('发送').click();
  const newContainers = () => containers().filter((name) => !before.has(name));
  await expect.poll(newContainers).toHaveLength(1);
  await button('停止').click();
  await expect(page.getByText('已停止本地验证')).toBeVisible();
  await expect.poll(newContainers, { timeout: 8000 }).toHaveLength(0);
  expect(calls).toBe(1);
  expect(unexpected).toEqual([]);
});

for (const [device, viewport] of [
  ['desktop', { width: 1410, height: 916 }],
  ['mobile', { width: 390, height: 844 }],
] as const) {
  test(
    device + ' personal instructions, skill import and question navigation',
    async ({ page }) => {
      const unexpected: string[] = [];
      page.on('pageerror', (error) => unexpected.push(error.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') unexpected.push(msg.text());
      });
      await page.setViewportSize(viewport);
      await setupMockBackend(page, unexpected);
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (text: string) => {
              document.body.dataset.copied = text;
            },
          },
        });
      });
      const skills = [
        {
          id: 'shot-guide',
          name: '分镜指南',
          category: '镜头',
          description: '检查镜头衔接',
          instruction: '内置示例正文',
          enabled: true,
          builtin: true,
          version: '1',
          revision: 1,
        },
      ];
      await page.route('**/v1/prompt-skills', async (route) => {
        if (route.request().method() === 'GET') return json(route, { skills });
        expect(route.request().method()).toBe('POST');
        const skill = {
          ...route.request().postDataJSON(),
          id: 'custom_edit',
          builtin: false,
          revision: 1,
          version: '1',
        };
        skills.push(skill);
        await json(route, { skill }, 201);
      });
      const requests: CanvasAssistantTurnRequest[] = [];
      await page.route('**/v1/projects/' + projectId + '/assistant/turns', async (route) => {
        const payload = route.request().postDataJSON() as CanvasAssistantTurnRequest;
        const { turnId, conversationId } = payload;
        requests.push(payload);
        const text = [
          '**第 ' + requests.length + ' 轮检查**',
          '镜头之间的动作方向一致。建议保留开场的远景。\n'.repeat(10),
          '示例',
          '```js',
          'const shot = ' + requests.length + ';',
          '```',
        ].join('\n');
        const events: CanvasAssistantStreamEvent[] = [
          { type: 'turn.started', turnId, seq: 1, conversationId },
          { type: 'message.delta', turnId, seq: 2, text },
          {
            type: 'done',
            turnId,
            seq: 3,
            status: 'completed',
            requestIds: ['demo-request-' + requests.length],
            runIds: [],
          },
        ];
        await route.fulfill({
          contentType: 'application/x-ndjson; charset=utf-8',
          body: events.map((event) => JSON.stringify(event)).join('\n') + '\n',
        });
      });
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const screenshot = (name: string) =>
        page.screenshot({
          path: test.info().outputPath(name + '-' + device + '.png'),
          animations: 'disabled',
        });
      const open = async () => {
        await page.getByRole('button', { name: /打开画布助手/ }).click();
        await expect(button('AGENTS.md')).toBeEnabled();
        await expect(button('本地文件夹')).toBeVisible();
      };
      await page.goto(projectPath);
      await open();
      const fit = async (selector: string) => {
        await expect
          .poll(() => page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth))
          .toBeLessThanOrEqual(1);
      };
      await fit('.canvas-assistant-mode-bar');
      await button('AGENTS.md').click();
      const instructions = page.getByRole('dialog', { name: 'AGENTS.md' });
      await expect(instructions.getByLabel('前置指令', { exact: true })).toBeFocused();
      await button('保存').focus();
      await page.keyboard.press('Tab');
      await expect(button('关闭前置指令')).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(button('保存')).toBeFocused();
      const preference = '先给结论，附上分镜说明。';
      await instructions.getByLabel('选择指令文件').setInputFiles({
        name: 'AGENTS.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from(preference),
      });
      await expect(instructions.getByLabel('前置指令', { exact: true })).toHaveValue(preference);
      await fit('.assistant-instructions');
      await screenshot('instructions');
      await button('保存').click();
      await expect(instructions).toBeHidden();
      await expect(button('AGENTS.md')).toBeFocused();
      await button('Skill 库').click();
      const library = page.getByRole('dialog', { name: 'Skill 库' });
      const search = library.getByLabel('搜索 Skill');
      await search.fill('镜头');
      await library.getByRole('checkbox', { name: '分镜指南' }).check();
      const skillSource =
        '---\nname: 剪辑记录\ndescription: 个人剪辑偏好\n---\n按镜头序号记录问题。';
      await library.getByLabel('Skill 文件').setInputFiles({
        name: 'SKILL.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from(skillSource),
      });
      await expect(library.getByLabel('名称', { exact: true })).toHaveValue('剪辑记录');
      await button('保存 Skill').click();
      const personal = library.getByRole('checkbox', { name: '剪辑记录' });
      await expect(personal).toBeChecked();
      expect(skills[1].instruction).toEqual(skillSource);
      await search.fill('个人剪辑');
      await expect(personal).toBeChecked();
      await expect(library.getByRole('checkbox', { name: '分镜指南' })).toHaveCount(0);
      await search.clear();
      await expect(library.getByRole('checkbox', { name: '分镜指南' })).toBeChecked();
      await fit('.assistant-skills');
      await screenshot('skills');
      await button('应用选择').click();
      await expect(button('Skill 库')).toContainText('2');
      await page.reload();
      await open();
      await expect(button('Skill 库')).toContainText('2');
      await expect(page.getByText('技能: 剪辑记录', { exact: true })).toBeVisible();
      await expect(page.getByText('技能: 分镜指南', { exact: true })).toBeVisible();
      await button('AGENTS.md').click();
      await expect(instructions.getByLabel('前置指令', { exact: true })).toHaveValue(preference);
      await page.keyboard.press('Escape');
      await expect(instructions).toBeHidden();
      const log = page.getByRole('log', { name: '对话消息' });
      const questions = ['看看开场分镜', '检查转场', '整理成片建议'];
      for (const [i, question] of questions.entries()) {
        await page.getByLabel('向画布助手提问').fill(question);
        await button('发送').click();
        await expect(log.getByText('第 ' + (i + 1) + ' 轮检查')).toBeVisible();
        await expect(button('收起汇报')).toHaveCount(i + 1);
        expect(requests[i]).toMatchObject({
          message: question,
          context: {
            references: [
              { type: 'skill', skillId: 'shot-guide' },
              { type: 'skill', skillId: 'custom_edit' },
            ],
          },
        });
        expect(JSON.stringify(requests[i])).not.toContain(preference);
        expect(JSON.stringify(requests[i])).not.toContain(skillSource);
      }
      await expect(log.getByText('你', { exact: true })).toHaveCount(0);
      await button('复制代码').last().click();
      await expect(page.locator('body')).toHaveAttribute('data-copied', 'const shot = 3;');
      await button('上一问').click();
      await expect(log.getByText(questions[1], { exact: true })).toBeInViewport();
      await button('下一问').click();
      await expect(log.getByText(questions[2], { exact: true })).toBeInViewport();
      await button('提问目录').click();
      await page.getByLabel('搜索提问').fill('开场');
      await screenshot('questions');
      await page.keyboard.press('Enter');
      await expect(log.getByText(questions[0], { exact: true })).toBeInViewport();
      await expect(button('上一问')).toBeDisabled();
      await button('收起汇报').first().click();
      await expect(button('展开汇报')).toHaveCount(1);
      await expect(log.getByText('第 1 轮检查', { exact: true })).toBeHidden();
      const detail = log.getByText('执行详情', { exact: true }).first();
      await detail.click();
      await expect(log.getByText('demo-request-1')).toBeVisible();
      await detail.click();
      await expect(log.getByText('demo-request-1')).toBeHidden();
      await button('收起全部汇报').click();
      await expect(button('展开汇报')).toHaveCount(3);
      await fit('.assistant-turn-nav');
      await screenshot('folded');
      await button('展开全部汇报').click();
      await expect(button('收起汇报')).toHaveCount(3);
      await expect(log.getByText(questions[0], { exact: true })).toBeInViewport();
      await button('提问目录').click();
      await page.keyboard.press('Escape');
      await expect(page.getByLabel('搜索提问')).toBeHidden();
      await expect(button('提问目录')).toBeFocused();
      if (device === 'desktop') {
        const flow = page.locator('.canvas-assistant-ball-flow');
        await expect(flow).toBeVisible();
        expect(await flow.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(48);
        const flowBox = await flow.boundingBox();
        const panelBox = await page.getByRole('region', { name: '画布助手' }).boundingBox();
        expect(flowBox).not.toBeNull();
        expect(panelBox).not.toBeNull();
        expect(flowBox!.y + flowBox!.height).toBeLessThanOrEqual(
          panelBox!.y + panelBox!.height + 1,
        );
        await expect(flow.locator('path')).toHaveCount(7);
        expect(
          await flow
            .locator('path')
            .first()
            .evaluate((el) => getComputedStyle(el).animationName),
        ).toBe('assistant-water-stream');
        for (const theme of ['light', 'dark']) {
          await page.evaluate((theme) => {
            document
              .querySelectorAll('[data-theme]')
              .forEach((el) => el.setAttribute('data-theme', theme));
          }, theme);
          await screenshot('waterfall-' + theme);
        }
        await page.emulateMedia({ reducedMotion: 'reduce' });
        expect(
          await flow
            .locator('path')
            .first()
            .evaluate((el) => getComputedStyle(el).animationName),
        ).toBe('none');
        expect(await flow.evaluate((el) => getComputedStyle(el, '::before').animationName)).toBe(
          'none',
        );
      }
      await page.route('**/v1/auth/me', (route) =>
        json(route, {
          user: {
            id: 'user-e2e-2',
            email: 'other@example.test',
            displayName: 'Other',
            role: 'user',
            status: 'active',
          },
          session: { expiresAt: '2027-01-01T00:00:00.000Z' },
        }),
      );
      await page.route('**/v1/assistant/instructions', (route) =>
        json(route, {
          accountId: 'user-e2e-2',
          settings: { enabled: false, content: '', revision: 0 },
        }),
      );
      await page.route('**/v1/prompt-skills', (route) =>
        json(route, { skills: skills.filter((s) => s.builtin) }),
      );
      await page.reload();
      await open();
      await expect(log.getByText(questions[0])).toHaveCount(0);
      await expect(button('Skill 库')).not.toContainText('2');
      await button('AGENTS.md').click();
      await expect(instructions.getByLabel('前置指令', { exact: true })).toHaveValue('');
      await page.keyboard.press('Escape');
      await button('Skill 库').click();
      await expect(library.getByRole('checkbox', { name: '分镜指南' })).not.toBeChecked();
      await expect(personal).toHaveCount(0);
      if (device === 'mobile') {
        await page.setViewportSize({ width: 320, height: 640 });
        await fit('.assistant-skills');
        await page.keyboard.press('Escape');
        await fit('.canvas-assistant-mode-bar');
      }
      expect(unexpected).toEqual([]);
    },
  );
}
