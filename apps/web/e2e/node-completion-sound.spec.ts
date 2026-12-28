import { expect, test } from '@playwright/test';
import { installFixture, project } from './image-thumbnail-cache.helpers';

test('同一运行完成只响一次，忽略历史回放和重复事件', async ({ page, baseURL }) => {
  const fixture = await installFixture(page, baseURL, {
    nodes: 1,
    imageNodes: 0,
    sidebarImages: 0,
  });
  await page.addInitScript(() => {
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
    // 保留真实 Web Audio 定时和结束事件，断开输出，验收时不打扰用户。
    const start = OscillatorNode.prototype.start;
    OscillatorNode.prototype.start = function (when) {
      this.disconnect();
      const root = document.documentElement;
      root.dataset.tones = String(Number(root.dataset.tones ?? 0) + 1);
      this.addEventListener('ended', () => {
        root.dataset.toneEnded = 'yes';
      });
      start.call(this, when);
    };
  });
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const canvas = fixture.canvas();
  const targetNodeId = canvas.nodes[0]!.id;
  const event = (id: string, status: 'running' | 'succeeded', createdAt: string) => {
    const run = {
      id,
      status,
      projectId: project.id,
      targetNodeId,
      attempt: 1,
      createdAt,
      updatedAt: createdAt,
      progress: status === 'running' ? 50 : 100,
      modelAlias: 'mock-text',
      provider: 'newapi',
      snapshot: {
        ...canvas,
        targetNodeId,
        inputs: [],
        parameters: {},
        modelAlias: 'mock-text',
        projectId: project.id,
        canvasRevision: canvas.revision,
        submittedAt: createdAt,
      },
    };
    return 'event: run.updated\ndata: ' + JSON.stringify(run) + '\n\n';
  };
  const now = '2026-10-02T10:00:00.000Z';
  await page.route(
    '**/v1/projects/' + project.id + '/events',
    async (route) => {
      await ready;
      await route.fulfill({
        contentType: 'text/event-stream',
        body:
          event('history', 'succeeded', project.createdAt) +
          event('new', 'running', now) +
          event('new', 'succeeded', now).repeat(2),
      });
    },
    { times: 1 },
  );
  await page.goto('/projects/' + project.id);
  await expect(page.locator('.react-flow__node')).toBeVisible();
  await page.keyboard.press('ArrowRight');
  release();
  await expect(page.locator('html')).toHaveAttribute('data-tone-ended', 'yes');
  await expect(page.locator('html')).toHaveAttribute('data-tones', '1');
  expect(fixture.counts()).toEqual({ canvasWrites: 0, blockedRequests: 0 });
  expect(fixture.errors).toEqual([]);
});
