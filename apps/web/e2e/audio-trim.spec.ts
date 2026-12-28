import { expect, test } from '@playwright/test';
import { canvasDocumentSchema, type CanvasDocument } from '@multimodal-canvas/domain';
import { installFixture, inspectDownload, project } from './image-thumbnail-cache.helpers';

// 48 kHz、128 kbps 的 MPEG-1 Layer III 静音帧，每帧 24 ms。
const frame = Buffer.alloc(384);
frame.set([0xff, 0xfb, 0x94, 0x00]);
const source = Buffer.concat(Array(100).fill(frame));
const clip = source.subarray(0, 32 * frame.length);

for (const width of [1440, 390]) {
  test(`分离的音频可试听、裁剪、独立保存和按节点名下载（${width}px）`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height: 860 });
    const fixture = await installFixture(page, baseURL, {
      nodes: 0,
      imageNodes: 0,
      sidebarImages: 0,
    });
    const audio = {
      id: 'original-audio',
      name: '片头音频.mp3',
      mediaType: 'audio' as const,
      mimeType: 'audio/mpeg',
      sizeBytes: source.length,
      latestVersion: 3,
      contentUrl: '/v1/assets/original-audio/versions/3/content',
      tags: [],
      status: 'ready' as const,
    };
    const trimmed = {
      ...audio,
      id: 'trimmed-audio',
      name: '片头音频选段.mp3',
      sizeBytes: clip.length,
      latestVersion: 1,
      contentUrl: '/v1/assets/trimmed-audio/versions/1/content',
    };
    let canvas: CanvasDocument = {
      revision: 1,
      nodes: [
        {
          id: 'audio-node',
          type: 'audio',
          position: { x: 64, y: 180 },
          width: 260,
          height: 160,
          data: {
            mode: 'source',
            label: '片头音频',
            mediaType: 'audio',
            assetId: audio.id,
            mimeType: audio.mimeType,
            contentUrl: audio.contentUrl,
            derivedFromNodeId: 'video-node',
          },
        },
      ],
      edges: [],
    };
    const submissions: unknown[] = [];
    await page.addInitScript(() => {
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
      localStorage.setItem('multimodal-canvas:resource-panel-collapsed', 'true');
      localStorage.setItem('multimodal-canvas:resource-panel-drawer-version', '1');
    });
    await page.route('**/v1/**', async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === `/v1/projects/${project.id}/canvas`) {
        if (req.method() === 'PATCH') {
          const update = canvasDocumentSchema.parse(req.postDataJSON());
          expect(update.revision).toBe(canvas.revision);
          canvas = { ...update, revision: canvas.revision + 1 };
        }
        return route.fulfill({ json: { canvas } });
      }
      if (path === '/v1/assets')
        return route.fulfill({ json: { assets: submissions.length ? [audio, trimmed] : [audio] } });
      if (path === '/v1/assets/original-audio/trim-audio' && req.method() === 'POST') {
        submissions.push(req.postDataJSON());
        return route.fulfill({ status: 201, json: { asset: trimmed } });
      }
      for (const asset of [audio, trimmed]) {
        if (path === `/v1/assets/${asset.id}/access-url`)
          return route.fulfill({ json: { url: asset.contentUrl } });
        if (path === asset.contentUrl)
          return route.fulfill({
            contentType: 'audio/mpeg',
            body: asset === audio ? source : clip,
          });
      }
      return route.fallback();
    });
    await page.goto(`/projects/${project.id}`);
    const node = page.locator('.react-flow__node[data-id="audio-node"]');
    await expect(node).toBeVisible();
    const actions = async () => {
      if (width === 390) {
        await node.getByRole('button', { name: '节点操作：片头音频' }).click();
        return page.getByRole('dialog', { name: '节点操作：片头音频' });
      }
      await node.click({ position: { x: 18, y: 22 } });
      return node;
    };
    await (await actions()).getByRole('button', { name: '裁剪音频', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '裁剪音频' });
    const start = dialog.getByLabel('开始（秒）');
    await expect(start).toBeVisible();
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await dialog.getByRole('slider', { name: '选段开始' }).press('ArrowRight');
    await expect(start).toHaveValue('0.001');
    await start.fill('0.432');
    await dialog.getByLabel('结束（秒）').fill('1.2');
    await dialog.getByRole('button', { name: '试听选段' }).click();
    await expect(dialog.getByRole('button', { name: '停止试听' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: '试听选段' })).toBeVisible();
    await dialog.getByRole('button', { name: '保存为新节点' }).click();
    await expect(dialog).toHaveCount(0);
    expect(submissions).toEqual([
      { projectId: project.id, version: 3, name: trimmed.name, startMs: 432, endMs: 1200 },
    ]);
    await expect.poll(() => canvas.nodes.length).toBe(2);
    expect(canvas.nodes[0].data).toMatchObject({ assetId: audio.id, contentUrl: audio.contentUrl });
    expect(canvas.nodes[1].data).toMatchObject({
      label: '片头音频选段',
      assetId: trimmed.id,
      derivedFromNodeId: 'audio-node',
      contentUrl: trimmed.contentUrl,
    });
    await page.reload();
    await expect(page.locator('.react-flow__node')).toHaveCount(2);
    const panel = await actions();
    const download = page.waitForEvent('download');
    await panel.getByRole('button', { name: '下载音频', exact: true }).click();
    await inspectDownload(await download, source, '片头音频.mp3');
    expect(fixture.errors).toEqual([]);
  });
}
