import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';
import { canvasDocumentSchema, type CanvasDocument } from '@multimodal-canvas/domain';
import { installFixture, inspectDownload, project } from './image-thumbnail-cache.helpers';

// 48 kHz、128 kbps 的 MPEG-1 Layer III 静音帧，每帧 24 ms。
const frame = Buffer.alloc(384);
frame.set([0xff, 0xfb, 0x94, 0x00]);
const source = Buffer.concat(Array(100).fill(frame));
const clip = source.subarray(0, 32 * frame.length);

async function visibleBox(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`元素不可见：${locator}`);
  return box;
}

async function dragHandle(page: Page, handle: Locator, deltaX: number, touch?: CDPSession) {
  const box = await visibleBox(handle);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (touch) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (const fraction of [0.25, 0.5, 0.75, 1]) {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + deltaX * fraction, y }],
      });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return;
  }
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + deltaX, y, { steps: 6 });
  await page.mouse.up();
}

for (const width of [1440, 390]) {
  test(`分离的音频可在节点内拖动裁剪、试听、独立保存和按节点名下载（${width}px）`, async ({
    page,
    baseURL,
  }, info) => {
    const viewport = { width, height: 860 };
    await page.setViewportSize(viewport);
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
    const waveform = node.locator('.audio-waveform');
    const track = waveform.locator('.audio-waveform-body');
    const player = waveform.locator('audio');
    await expect(waveform).toBeVisible();
    await expect
      .poll(() => player.evaluate((element) => (element as HTMLAudioElement).readyState))
      .toBeGreaterThanOrEqual(1);
    const originalPlayer = await player.elementHandle();
    const originalTransform = await node.evaluate((el) => el.style.transform);
    const originalPosition = { ...canvas.nodes[0]!.position };
    const originalGeometry = await Promise.all(
      [
        node,
        waveform,
        track,
        waveform.locator('.audio-waveform-play'),
        node.locator('.flow-node-handle--left'),
        node.locator('.flow-node-handle--right'),
      ].map(async (locator) => ({ locator, box: await visibleBox(locator) })),
    );
    const expectOriginalGeometry = async (stage: string) => {
      for (const { locator, box } of originalGeometry) {
        const current = await visibleBox(locator);
        for (const dimension of ['x', 'y', 'width', 'height'] as const) {
          expect(current[dimension], `${stage}后 ${locator} 的 ${dimension}`).toBeCloseTo(
            box[dimension],
            0,
          );
        }
      }
      expect(
        await player.evaluate((current, original) => current === original, originalPlayer),
        `${stage}后继续使用原音频元素`,
      ).toBe(true);
      await expect.poll(() => node.evaluate((el) => el.style.transform)).toBe(originalTransform);
    };
    const actions = async () => {
      if (width === 390) {
        await node.getByRole('button', { name: '节点操作：片头音频' }).click();
        return page.getByRole('dialog', { name: '节点操作：片头音频' });
      }
      await node.click({ position: { x: 18, y: 22 } });
      return node;
    };
    const trim = node.getByRole('group', { name: '裁剪音频', exact: true });
    const start = trim.getByLabel('开始（秒）');
    const end = trim.getByLabel('结束（秒）');
    const startHandle = trim.getByRole('slider', { name: '选段开始' });
    const endHandle = trim.getByRole('slider', { name: '选段结束' });
    const toolbar = trim.locator('.audio-trim-selection');
    const closeTrim = trim.getByRole('button', { name: '关闭音频裁剪', exact: true });
    const openTrim = async () => {
      await (await actions()).getByRole('button', { name: '裁剪音频', exact: true }).click();
      await expect(start).toBeVisible();
      await expect(page.getByRole('dialog', { name: '裁剪音频', exact: true })).toHaveCount(0);
      await expect(trim).toBeInViewport();
      expect(await trim.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(toolbar).toBeVisible();
      expect(await toolbar.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      const [toolbarBox, waveformBox, trackBox] = await Promise.all([
        visibleBox(toolbar),
        visibleBox(waveform),
        visibleBox(track),
      ]);
      expect(toolbarBox.x, '工具条左边界').toBeGreaterThanOrEqual(0);
      expect(toolbarBox.y, '工具条上边界').toBeGreaterThanOrEqual(0);
      expect(toolbarBox.x + toolbarBox.width, '工具条右边界').toBeLessThanOrEqual(viewport.width);
      expect(toolbarBox.y + toolbarBox.height, '工具条下边界').toBeLessThanOrEqual(viewport.height);
      const missedPoints = await toolbar.evaluate((element, { x, y, width, height }) => {
        const inset = 8;
        const left = x + inset;
        const right = x + width - inset;
        const top = y + inset;
        const bottom = y + height - inset;
        const points = [
          { name: '左上', x: left, y: top },
          { name: '右上', x: right, y: top },
          { name: '左下', x: left, y: bottom },
          { name: '右下', x: right, y: bottom },
          { name: '中心', x: x + width / 2, y: y + height / 2 },
        ];
        return points.filter(
          (point) => !element.contains(document.elementFromPoint(point.x, point.y)),
        );
      }, toolbarBox);
      expect(missedPoints, '工具条四角内侧及中心均可命中').toEqual([]);
      expect(toolbarBox.y).toBeGreaterThanOrEqual(waveformBox.y + waveformBox.height - 1);
      expect(toolbarBox.x).toBeCloseTo(waveformBox.x, 0);
      expect(toolbarBox.width).toBeCloseTo(waveformBox.width, 0);
      for (const handle of [startHandle, endHandle]) {
        const box = await visibleBox(handle);
        const centerX = box.x + box.width / 2;
        const centerY = box.y + box.height / 2;
        expect(centerX).toBeGreaterThanOrEqual(trackBox.x - 1);
        expect(centerX).toBeLessThanOrEqual(trackBox.x + trackBox.width + 1);
        expect(centerY).toBeGreaterThanOrEqual(trackBox.y);
        expect(centerY).toBeLessThanOrEqual(trackBox.y + trackBox.height);
      }
      await closeTrim.click({ trial: true });
    };
    await page.screenshot({ path: info.outputPath('waveform-before.png'), animations: 'disabled' });
    await openTrim();
    await expectOriginalGeometry('首次打开裁剪');
    await expect(startHandle).toHaveAttribute('aria-valuenow', '0');
    const originalEnd = Number(await endHandle.getAttribute('aria-valuenow'));
    expect(originalEnd).toBeGreaterThan(1200);
    const rangeWidth = (await visibleBox(endHandle)).x - (await visibleBox(startHandle)).x;
    expect(rangeWidth).toBeGreaterThan(0);
    const touch = width === 390 ? await page.context().newCDPSession(page) : undefined;
    if (touch) await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await dragHandle(page, startHandle, rangeWidth / 5, touch);
    await expect
      .poll(async () => Number(await startHandle.getAttribute('aria-valuenow')))
      .toBeGreaterThan(0);
    await expect(endHandle).toHaveAttribute('aria-valuenow', String(originalEnd));
    await expectOriginalGeometry('拖动开始括号');
    await dragHandle(page, endHandle, -rangeWidth / 5, touch);
    await expect
      .poll(async () => Number(await endHandle.getAttribute('aria-valuenow')))
      .toBeLessThan(originalEnd);
    await expectOriginalGeometry('拖动结束括号');
    await page.screenshot({ path: info.outputPath('waveform-range.png'), animations: 'disabled' });
    await touch?.detach();

    await closeTrim.click();
    await expect(trim).toHaveCount(0);
    await expect(page.locator('.react-flow__node')).toHaveCount(1);
    await expectOriginalGeometry('关闭裁剪');
    expect(submissions).toEqual([]);
    expect(canvas.nodes[0]!.position).toEqual(originalPosition);

    await openTrim();
    await expectOriginalGeometry('重新打开裁剪');
    await expect(startHandle).toHaveAttribute('aria-valuenow', '0');
    await expect(endHandle).toHaveAttribute('aria-valuenow', String(originalEnd));
    await startHandle.press('ArrowRight');
    await expect(start).toHaveValue('0.001');
    await endHandle.press('ArrowLeft');
    await expect(endHandle).toHaveAttribute('aria-valuenow', String(originalEnd - 1));
    await start.fill('0.432');
    await end.fill('1.2');
    await expect(startHandle).toHaveAttribute('aria-valuenow', '432');
    await expect(endHandle).toHaveAttribute('aria-valuenow', '1200');
    await trim.getByRole('button', { name: '试听选段' }).click();
    await expect(trim.getByRole('button', { name: '停止试听' })).toBeVisible();
    await expect(trim.getByRole('button', { name: '试听选段' })).toBeVisible();
    await trim.getByRole('button', { name: '保存为新节点' }).click();
    await expect(trim).toHaveCount(0);
    expect(submissions).toEqual([
      { projectId: project.id, version: 3, name: trimmed.name, startMs: 432, endMs: 1200 },
    ]);
    await expect.poll(() => canvas.nodes.length).toBe(2);
    expect(canvas.nodes[0]!.position).toEqual(originalPosition);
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
