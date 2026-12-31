import { expect, test, type Page, type Route } from '@playwright/test';
import type { CanvasDocument, RequestPromptRecord } from '@multimodal-canvas/domain';
import { writeFile } from 'node:fs/promises';
import { readCanvasPatch } from './canvas-request.helpers';

/** 固定规模和固定文本，允许同一脚本对历史工作树与当前版本做同机比较。 */
const nodeCount = 100;
/** 项目夹具只接收本地浏览器请求，不连接真实供应商或持久化服务。 */
async function installPerformanceFixture(page: Page, mixedCount?: number) {
  const createdAt = '2026-09-16T10:00:00.000Z';
  const project = {
    id: 'performance-project',
    name: '固定规模性能验收',
    createdAt,
    updatedAt: createdAt,
  };
  let canvas: CanvasDocument = {
    revision: 1,
    nodes: Array.from({ length: nodeCount }, (_, index) => ({
      id: `node-${index}`,
      type: 'text',
      position: { x: 100 + (index % 10) * 260, y: 140 + Math.floor(index / 10) * 210 },
      width: 220,
      height: 170,
      data: {
        label: `文字 ${index}`,
        mediaType: 'text',
        mode: 'generate',
        enabled: true,
        prompt: 'A fixed synthetic prompt for rendering measurement.',
        ...(index === 0
          ? {
              assetId: 'performance-asset',
              contentUrl: '/v1/assets/performance-asset/content',
              mimeType: 'text/plain',
            }
          : {}),
      },
    })),
    edges: Array.from({ length: nodeCount - 1 }, (_, index) => ({
      id: `edge-${index}`,
      sourceNodeId: `node-${index}`,
      sourceHandle: 'output:text',
      targetNodeId: `node-${index + 1}`,
      targetHandle: 'input:content',
      order: 0,
    })),
    groups: [
      {
        id: 'large-group',
        name: '100 个成员',
        position: { x: 70, y: 85 },
        width: 2640,
        height: 2150,
        nodeIds: Array.from({ length: nodeCount }, (_, index) => `node-${index}`),
      },
    ],
  };
  if (mixedCount) {
    // 每五个节点包含三幅合成图、一个文字来源和一个视频生成节点，另有跨组引用。
    canvas.nodes = Array.from({ length: mixedCount }, (_, i) => {
      const type = i % 5 === 4 ? 'video' : i % 5 === 0 ? 'text' : 'image';
      return {
        id: `node-${i}`,
        type,
        position: { x: 100 + (i % 10) * 260, y: 140 + Math.floor(i / 10) * 210 },
        width: 220,
        height: 170,
        data: {
          label: `合成 ${i}`,
          mediaType: type,
          mode: type === 'video' ? 'generate' : 'source',
          enabled: true,
          ...(type === 'image'
            ? {
                assetId: `pic-${i}`,
                mimeType: 'image/png',
                contentUrl: `/v1/assets/pic-${i}/versions/1/content`,
              }
            : { prompt: 'Synthetic prompt' }),
        },
      };
    });
    canvas.edges = [];
    for (let i = 4; i < mixedCount; i += 5) {
      const sources = [i - 4, i - 3, i - 2, i - 1, ...(i > 4 ? [1] : [])];
      for (const [order, source] of sources.entries()) {
        canvas.edges.push({
          id: `e-${source}-${i}`,
          sourceNodeId: `node-${source}`,
          targetNodeId: `node-${i}`,
          sourceHandle: order === 0 ? 'output:text' : 'output:image',
          targetHandle: order === 0 ? 'input:prompt' : 'input:referenceImage',
          order,
        });
      }
    }
    canvas.groups = [];
  }
  const timing = {
    nodeId: 'node-0',
    startedAt: createdAt,
    finishedAt: '2026-09-16T10:00:12.400Z',
    outcome: 'succeeded',
  };
  const record: RequestPromptRecord = {
    schemaVersion: 1,
    runId: 'performance-run',
    nodeId: 'node-0',
    attempt: 1,
    requestIdentity: 'POST /chat/completions#1',
    provider: 'mock',
    modelAlias: 'mock-text',
    mediaType: 'text',
    format: 'messages',
    parts: [{ order: 0, role: 'user', text: 'Long performance prompt. '.repeat(1000) }],
    resources: [],
    sendStatus: 'sent',
    createdAt,
    assetId: 'performance-asset',
    assetVersion: 1,
    summary: '固定规模的长提示词用于比较弹窗打开耗时。',
  };
  const run = {
    id: record.runId,
    projectId: project.id,
    targetNodeId: 'node-0',
    status: 'succeeded',
    progress: 100,
    attempt: 1,
    provider: 'mock',
    modelAlias: 'mock-text',
    snapshot: {
      projectId: project.id,
      canvasRevision: 1,
      targetNodeId: 'node-0',
      modelAlias: 'mock-text',
      parameters: {},
      submittedAt: createdAt,
      nodes: canvas.nodes,
      edges: canvas.edges,
      inputs: [],
    },
    result: {
      provider: 'mock',
      summary: '已归档',
      targetNodeId: 'node-0',
      mediaType: 'text',
      inputCount: 0,
      asset: {
        assetId: 'performance-asset',
        version: 1,
        contentUrl: '/v1/assets/performance-asset/content',
        mimeType: 'text/plain',
        sizeBytes: 100,
      },
    },
    nodeTimings: { 'node-0': timing },
    createdAt,
    updatedAt: timing.finishedAt,
  };
  const running = {
    ...run,
    id: 'performance-running',
    targetNodeId: 'node-1',
    status: 'running',
    result: undefined,
    nodeTimings: {
      'node-1': { nodeId: 'node-1', startedAt: new Date(Date.now() - 30_000).toISOString() },
    },
  };
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.addInitScript(
    ({ mixed, initialFit }) => {
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
      if (mixed && !initialFit)
        localStorage.setItem(
          'multimodal-canvas:viewport:' +
            JSON.stringify(['performance-user', 'performance-project']),
          JSON.stringify({ x: 0, y: 0, zoom: 1 }),
        );
      localStorage.setItem(
        'multimodal-canvas:auth-session',
        JSON.stringify({
          accessToken: 'synthetic-performance',
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          user: {
            id: 'performance-user',
            email: 'performance@example.test',
            role: 'admin',
            createdAt: '2026-09-16T10:00:00.000Z',
          },
        }),
      );
      localStorage.setItem('multimodal-canvas:edge-effect', 'meteor');
    },
    { mixed: Boolean(mixedCount), initialFit: process.env.PERFORMANCE_INITIAL_FIT === '1' },
  );
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
      url.port &&
      url.port !== '8080' &&
      ['GET', 'HEAD'].includes(route.request().method())
    )
      return route.continue();
    return route.abort('blockedbyclient');
  });
  await page.route('**/v1/**', async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    const send = (body: unknown) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/v1/auth/me')
      return send({
        user: {
          id: 'performance-user',
          email: 'performance@example.test',
          role: 'admin',
          createdAt: '2026-09-16T10:00:00.000Z',
        },
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    if (path.endsWith('/events'))
      return route.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    if (path === '/v1/account/newapi')
      return send({ account: { status: 'active', groups: [], credits: 120 } });
    if (path === '/v1/projects') return send({ projects: [project] });
    if (path === `/v1/projects/${project.id}`) return send({ project });
    if (path.endsWith('/canvas')) {
      if (route.request().method() === 'PATCH')
        canvas = { ...readCanvasPatch(route.request()), revision: canvas.revision + 1 };
      return send({ canvas });
    }
    if (path.endsWith('/models/defaults')) return send({ defaults: {} });
    if (path.endsWith('/reverse-prompts')) return send({ analysis: null });
    if (path.endsWith('/request-prompts/prompt-record')) return send({ record });
    if (path.endsWith('/request-prompts'))
      return send({ records: [{ id: 'prompt-record', ...record }], timing });
    if (path.endsWith('/runs')) return send({ runs: mixedCount ? [] : [run, running] });
    if (path.startsWith('/v1/assets/pic-')) {
      if (path.endsWith('/access-url'))
        return send({ url: path.replace('/access-url', '/content') });
      if (path.endsWith('/versions'))
        return send({ versions: [{ version: 1, createdAt, sizeBytes: 68 }] });
      return route.fulfill({
        contentType: 'image/png',
        body: Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64',
        ),
      });
    }
    if (path === `/v1/runs/${run.id}`) return send({ run });
    if (path === `/v1/runs/${running.id}`) return send({ run: running });
    if (path.endsWith('/versions'))
      return send({
        versions: [
          {
            id: 'version-1',
            assetId: record.assetId,
            version: 1,
            sizeBytes: 100,
            createdAt,
            contentUrl: '/v1/assets/performance-asset/content?version=1',
            metadata: { nodeTiming: timing },
          },
        ],
      });
    if (path.endsWith('/access-url')) return send({ url: path.replace('/access-url', '/content') });
    if (path.endsWith('/content'))
      return route.fulfill({ contentType: 'text/plain', body: 'Fixed synthetic result.' });
    if (path === '/v1/assets') return send({ assets: [] });
    if (path === '/v1/settings/ai')
      return send({ settings: { defaultModels: {}, timeoutMs: 900_000 } });
    if (path === '/v1/models') return send({ models: [] });
    if (path === '/v1/prompt-skills') return send({ skills: [] });
    errors.push(`未声明的接口: ${path}`);
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  return { errors, canvas: () => canvas };
}

/** 连续动画帧间隔，反映此环境中的帧调度；不能外推真实 GPU 或生产负载。 */
async function sampleFrames(page: Page) {
  return page.evaluate(
    () =>
      new Promise<number[]>((resolve) => {
        const samples: number[] = [];
        let previous = performance.now();
        const tick = (now: number) => {
          samples.push(now - previous);
          previous = now;
          if (samples.length < 120) requestAnimationFrame(tick);
          else resolve(samples.slice(1));
        };
        requestAnimationFrame(tick);
      }),
  );
}

/** 统一输出中位数与 P95，保留原始样本以免均值掩盖偶发停顿。 */
function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const nearestRank = (percentile: number) =>
    sorted[Math.max(0, Math.ceil(sorted.length * percentile) - 1)] ?? 0;
  return {
    medianMs: nearestRank(0.5),
    p95Ms: nearestRank(0.95),
    p99Ms: nearestRank(0.99),
    maxMs: sorted.at(-1) ?? 0,
    firstFrameMs: values[0] ?? 0,
    frameCount: values.length,
    longFrames: sorted.filter((value) => value > 50).length,
    samplesMs: values,
  };
}

type FanoutFrame = {
  start: string | null;
  canvasPainted: boolean;
  redrawCount: number;
};

/** 用浏览器收到的真实输入划分手势及其后的帧，排除手势前的空闲帧。 */
async function measureGesture(
  page: Page,
  start: 'pointerdown' | 'wheel',
  perform: () => Promise<void>,
  settleWindowMs = 0,
  fanoutEdgeId?: string,
) {
  type GestureProbe = {
    finish(): Promise<{
      startAt: number;
      firstMoveAt: number | undefined;
      endAt: number;
      frames: number[];
      dragStates: boolean[];
      denseHighlightStates: boolean[];
      fanoutDraggingStates: boolean[];
      canvasDrawMs: Array<number | null>;
      canvasRedrawCounts: number[];
      fanoutFrames: Array<FanoutFrame | null>;
      pendingDetails: number;
      detailsReadyMs: number | null;
    }>;
    dispose(): void;
  };
  await page.evaluate(
    ({ start, settleWindowMs, fanoutEdgeId }) => {
      const listeners = new AbortController();
      const end = start === 'pointerdown' ? 'pointerup' : 'wheel';
      const frames: number[] = [];
      const dragStates: boolean[] = [];
      const denseHighlightStates: boolean[] = [];
      const fanoutDraggingStates: boolean[] = [];
      const canvasDrawMs: Array<number | null> = [];
      const canvasRedrawCounts: number[] = [];
      const fanoutFrames: Array<FanoutFrame | null> = [];
      const canvasArea = document.querySelector<HTMLElement>('.canvas-area');
      const fanout = document.querySelector<SVGElement>('.canvas-fanout');
      const edgeCanvas = document.querySelector<HTMLCanvasElement>('.canvas-edge-canvas-prototype');
      const fanoutPath = fanoutEdgeId
        ? document.querySelector(
            `.canvas-fanout .react-flow__edge[data-id="${fanoutEdgeId}"] .canvas-flow-edge-path`,
          )
        : null;
      let startAt: number | undefined;
      let firstMoveAt: number | undefined;
      let endAt: number | undefined;
      let pendingDetails = 0;
      let detailsReadyAt: number | undefined;
      let finishRequested = false;
      let frame = 0;
      const result = new Promise<Awaited<ReturnType<GestureProbe['finish']>>>((resolve) => {
        const tick = () => {
          const now = performance.now();
          const previous = frames.at(-1);
          frames.push(now);
          dragStates.push(canvasArea?.classList.contains('is-node-dragging') ?? false);
          denseHighlightStates.push(canvasArea?.hasAttribute('data-dense-highlight') ?? false);
          fanoutDraggingStates.push(fanout?.hasAttribute('data-dragging') ?? false);
          const drawMs = Number(edgeCanvas?.dataset.drawMs);
          canvasDrawMs.push(Number.isFinite(drawMs) ? drawMs : null);
          const redrawCount = Number(edgeCanvas?.dataset.redrawCount) || 0;
          canvasRedrawCounts.push(redrawCount);
          if (fanoutEdgeId && endAt === undefined)
            fanoutFrames.push(
              fanoutPath?.isConnected
                ? {
                    start: fanoutPath.getAttribute('d')?.split(' ', 1)[0] || null,
                    canvasPainted:
                      edgeCanvas?.dataset.ready === 'true' &&
                      fanoutPath.getAttribute('data-canvas-painted') === 'true',
                    redrawCount,
                  }
                : null,
            );
          if (
            finishRequested &&
            startAt !== undefined &&
            endAt !== undefined &&
            (!settleWindowMs || (previous ?? -1) >= endAt)
          ) {
            // 不把恢复预览的慢帧推到固定窗口之外。保留原 400ms 统计，另测至全部恢复后 100ms。
            if (settleWindowMs && edgeCanvas && canvasArea) {
              pendingDetails = canvasArea.querySelectorAll('.canvas-motion-node').length;
              if (pendingDetails || canvasArea.classList.contains('is-viewport-moving'))
                detailsReadyAt = undefined;
              else detailsReadyAt ??= now;
              if (
                now - endAt < 5000 &&
                (detailsReadyAt === undefined || now - detailsReadyAt < 100)
              ) {
                frame = requestAnimationFrame(tick);
                return;
              }
            }
            if (now < endAt + settleWindowMs) {
              frame = requestAnimationFrame(tick);
              return;
            }
            resolve({
              startAt,
              firstMoveAt,
              endAt,
              frames,
              dragStates,
              denseHighlightStates,
              fanoutDraggingStates,
              canvasDrawMs,
              canvasRedrawCounts,
              fanoutFrames,
              pendingDetails,
              detailsReadyMs: detailsReadyAt === undefined ? null : detailsReadyAt - endAt,
            });
          } else frame = requestAnimationFrame(tick);
        };
        window.addEventListener(
          start,
          (event) => {
            startAt = event.timeStamp;
            frame = requestAnimationFrame(tick);
          },
          { capture: true, once: true, signal: listeners.signal },
        );
        if (start === 'pointerdown') {
          window.addEventListener(
            'pointermove',
            (event) => {
              firstMoveAt ??= event.timeStamp;
            },
            { capture: true, once: true, signal: listeners.signal },
          );
        }
        window.addEventListener(end, (event) => (endAt = event.timeStamp), {
          capture: true,
          signal: listeners.signal,
        });
      });
      const probe: GestureProbe = {
        finish() {
          if (startAt === undefined || endAt === undefined)
            throw new Error('未收到完整的浏览器手势输入');
          finishRequested = true;
          return result;
        },
        dispose() {
          listeners.abort();
          cancelAnimationFrame(frame);
        },
      };
      Object.assign(window, { gestureProbe: probe });
    },
    { start, settleWindowMs, fanoutEdgeId },
  );
  await perform();
  const {
    startAt,
    firstMoveAt,
    endAt,
    frames,
    dragStates,
    denseHighlightStates,
    fanoutDraggingStates,
    canvasDrawMs,
    canvasRedrawCounts,
    fanoutFrames,
    pendingDetails,
    detailsReadyMs,
  } = await page.evaluate(async () => {
    const w = window as typeof window & { gestureProbe?: GestureProbe };
    const probe = w.gestureProbe!;
    try {
      return await probe.finish();
    } finally {
      probe.dispose();
      delete w.gestureProbe;
    }
  });
  const endFrame = frames.findIndex((frame) => frame >= endAt);
  const intervals = frames.map((frame, index) => frame - (frames[index - 1] ?? startAt));
  const values = intervals.slice(0, endFrame + 1);
  expect(values.length).toBeGreaterThan(settleWindowMs ? 1 : 0);
  const gesture = distribution(values);
  const firstDraggingFrame = dragStates.findIndex(Boolean);
  const releaseFrameMs = intervals[endFrame];
  const dragPhases =
    start === 'pointerdown'
      ? {
          firstMoveOffsetMs: firstMoveAt === undefined ? null : firstMoveAt - startAt,
          firstDraggingFrame,
          startTransition: distribution(
            intervals.slice(0, firstDraggingFrame < 0 ? endFrame : firstDraggingFrame),
          ),
          steadyDrag: distribution(
            firstDraggingFrame < 0 ? [] : intervals.slice(firstDraggingFrame, endFrame),
          ),
          releaseFrameMs,
          longFrameSignals: values
            .map((durationMs, index) =>
              durationMs > 50
                ? {
                    index,
                    durationMs,
                    dragging: dragStates[index] ?? false,
                    denseHighlight: denseHighlightStates[index] ?? false,
                    fanoutDragging: fanoutDraggingStates[index] ?? false,
                    canvasDrawMs: canvasDrawMs[index] ?? null,
                    canvasRedrawDelta:
                      (canvasRedrawCounts[index] ?? 0) - (canvasRedrawCounts[index - 1] ?? 0),
                  }
                : null,
            )
            .filter(Boolean),
        }
      : undefined;
  const canvasRedraws = Math.max(
    0,
    (canvasRedrawCounts.at(-1) ?? 0) - (canvasRedrawCounts[0] ?? 0),
  );
  const fanoutWhileHeld = fanoutEdgeId
    ? fanoutFrames.slice(0, endFrame).filter((_, index) => dragStates[index])
    : undefined;
  if (!settleWindowMs) return { ...gesture, dragPhases, canvasRedraws, fanoutWhileHeld };
  // 第二次 rAF 到达时，输入结束后的首个渲染机会已发生。
  const afterPaint = frames[endFrame + 1];
  expect(afterPaint).toBeDefined();
  const windowEnd = frames.findIndex((frame) => frame >= endAt + settleWindowMs);
  return {
    ...gesture,
    dragPhases,
    canvasRedraws,
    fanoutWhileHeld,
    releaseToPaintMs: afterPaint! - endAt,
    settleWindowMs,
    settle: distribution(intervals.slice(endFrame + 1, Math.max(endFrame + 2, windowEnd + 1))),
    recovery: {
      ...distribution(intervals.slice(endFrame + 1)),
      pendingDetails,
      detailsReadyMs,
    },
  };
}

async function waitForVisualIdle(page: Page) {
  await page.waitForTimeout(200);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

const mixedSettleWindowMs = 400;
const mixedZoomPoint = { x: 800, y: 500 };

async function zoomMixedCanvas(page: Page, direction: 1 | -1 = 1) {
  for (let step = 0; step < 24; step++) await page.mouse.wheel(0, 12 * direction);
}

async function mixedPanStart(page: Page) {
  const pane = (await page.locator('.react-flow__pane').boundingBox())!;
  return { x: pane.x + 20, y: pane.y + pane.height - 120 };
}

async function moveMixedPan(page: Page, start: { x: number; y: number }) {
  await page.mouse.move(start.x + 8, start.y - 900, { steps: 45 });
}

const crossBoundaryEdgeId = 'e-1-99';

function fanoutEdge(page: Page, id: string) {
  return page.locator(`.canvas-fanout .react-flow__edge[data-id="${id}"]`);
}

async function readPanNodes(page: Page, fullyVisible = false) {
  return page.locator('.react-flow__node[data-id]').evaluateAll((nodes, fullyVisible) => {
    const bounds = document.querySelector('.react-flow')!.getBoundingClientRect();
    return nodes
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        if (!rect.width || !rect.height) return false;
        return fullyVisible
          ? rect.left >= bounds.left &&
              rect.right <= bounds.right &&
              rect.top >= bounds.top &&
              rect.bottom <= bounds.bottom
          : rect.right > bounds.left &&
              rect.left < bounds.right &&
              rect.bottom > bounds.top &&
              rect.top < bounds.bottom;
      })
      .map((node) => node.getAttribute('data-id')!);
  }, fullyVisible);
}

async function readEdgePaint(page: Page, previouslyMounted: string[], edgeIds?: string[]) {
  return page.evaluate(
    ({ previouslyMounted, edgeIds, crossBoundaryEdgeId }) => {
      const root = document.querySelector('.react-flow')!;
      const rootRect = root.getBoundingClientRect();
      const canvas = root.querySelector<HTMLCanvasElement>('.canvas-edge-canvas-prototype')!;
      const canvasRect = canvas.getBoundingClientRect();
      const visible = (element: Element) => {
        for (let current: Element | null = element; current; current = current.parentElement) {
          const style = getComputedStyle(current);
          if (style.display === 'none' || style.visibility !== 'visible' || +style.opacity === 0)
            return false;
          if (current === root) break;
        }
        return true;
      };
      const pixels =
        canvas.dataset.ready === 'true' && visible(canvas)
          ? canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data
          : undefined;
      const hasCanvasPixel = ({ x, y }: DOMPoint) => {
        if (!pixels) return false;
        const pixelX = Math.floor(((x - canvasRect.left) * canvas.width) / canvasRect.width);
        const pixelY = Math.floor(((y - canvasRect.top) * canvas.height) / canvasRect.height);
        for (
          let row = Math.max(0, pixelY - 1);
          row <= Math.min(canvas.height - 1, pixelY + 1);
          row++
        ) {
          for (
            let col = Math.max(0, pixelX - 1);
            col <= Math.min(canvas.width - 1, pixelX + 1);
            col++
          ) {
            if (pixels[(row * canvas.width + col) * 4 + 3]! > 0) return true;
          }
        }
        return false;
      };
      const initial = new Set(previouslyMounted);
      const required = edgeIds && new Set(edgeIds);
      // 已由 Canvas 接管的 SVG 在平移期间不参与布局，使用世界层的实际变换。
      const matrix = new DOMMatrix()
        .translate(rootRect.left, rootRect.top)
        .multiply(
          new DOMMatrix(getComputedStyle(root.querySelector('.react-flow__viewport')!).transform),
        );
      const edges: { id: string; crossesBoundary: boolean; paint: 'canvas' | 'svg' | 'missing' }[] =
        [];
      for (const edge of root.querySelectorAll<SVGGElement>('.react-flow__edge[data-id]')) {
        const id = edge.dataset.id!;
        if (required ? !required.has(id) : id !== crossBoundaryEdgeId && initial.has(id)) continue;
        const path = edge.querySelector<SVGPathElement>('.canvas-flow-edge-path');
        if (!path || !path.getAttribute('d')) continue;
        const length = path.getTotalLength();
        if (!length) continue;
        const paint = path.dataset.canvasPainted === 'true' ? 'canvas' : 'svg';
        const style = getComputedStyle(path);
        const svgStroke =
          paint === 'svg' &&
          visible(path) &&
          style.stroke !== 'none' &&
          style.stroke !== 'transparent' &&
          !/(?:^rgba\(.*,|\/)\s*0%?\)$/.test(style.stroke) &&
          Number.parseFloat(style.strokeWidth) > 0 &&
          Number.parseFloat(style.strokeOpacity) > 0;
        let outside = false;
        let onScreen = 0;
        let painted = 0;
        const segments = Math.min(512, Math.max(12, Math.ceil((length * matrix.a) / 6)));
        for (let segment = 0; segment <= segments; segment++) {
          const local = path.getPointAtLength((length * segment) / segments);
          const screen = new DOMPoint(local.x, local.y).matrixTransform(matrix);
          if (
            screen.x < rootRect.left ||
            screen.x >= rootRect.right ||
            screen.y < rootRect.top ||
            screen.y >= rootRect.bottom
          ) {
            outside = true;
            continue;
          }
          // 直接读边层像素。透明端口热区可能覆盖整个节点间隙，不能按命中元素跳过。
          if (paint === 'svg') {
            const topmost = document.elementFromPoint(screen.x, screen.y);
            if (
              !topmost ||
              !root.contains(topmost) ||
              topmost.closest('.react-flow__node, .react-flow__panel')
            )
              continue;
          }
          onScreen++;
          if (
            paint === 'canvas' ? hasCanvasPixel(screen) : svgStroke && path.isPointInStroke(local)
          )
            painted++;
        }
        if (onScreen)
          edges.push({
            id,
            crossesBoundary: outside,
            paint: painted === onScreen ? paint : 'missing',
          });
      }
      return edges;
    },
    { previouslyMounted, edgeIds, crossBoundaryEdgeId },
  );
}

/** 在性能采样结束后重放拖动，核对按住时新位置确实画入 Canvas。 */
async function verifyFanoutDragPaint(page: Page, id: string) {
  const bounds = (await page.locator('.react-flow__node[data-id="node-1"]').boundingBox())!;
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + bounds.height / 2;
  const canvas = page.locator('.canvas-edge-canvas-prototype');
  const path = fanoutEdge(page, id).locator('.canvas-flow-edge-path');
  const initialPath = await path.getAttribute('d');
  expect(initialPath).toBeTruthy();
  const initialRedrawCount = Number(await canvas.getAttribute('data-redraw-count'));
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x + 128, y + 90, { steps: 10 });
    await expect(page.locator('.canvas-area')).toHaveClass(/\bis-node-dragging\b/);
    await expect
      .poll(async () => Number(await canvas.getAttribute('data-redraw-count')))
      .toBeGreaterThan(initialRedrawCount);
    const heldPath = await path.getAttribute('d');
    expect(heldPath).toBeTruthy();
    expect(heldPath).not.toBe(initialPath);
    const paint = await readEdgePaint(page, [], [id]);
    expect(paint).toEqual([expect.objectContaining({ id, paint: 'canvas' })]);
    const redrawCount = Number(await canvas.getAttribute('data-redraw-count'));
    await page.mouse.move(x, y, { steps: 10 });
    return { id, initialPath, heldPath, initialRedrawCount, redrawCount, paint };
  } finally {
    await page.mouse.up();
  }
}

/** 重放同一个合成画布的平移，像素读回和逐边检查在性能采样结束后执行。 */
async function verifyMixedPanEdges(
  page: Page,
  fixtureEdges: CanvasDocument['edges'],
  fanoutEdgeId?: string,
) {
  const canvas = page.locator('.canvas-edge-canvas-prototype');
  await page.reload();
  await expect(canvas).toHaveAttribute('data-ready', 'true', { timeout: 60_000 });
  const fanoutPaintWhileHeld = fanoutEdgeId
    ? await verifyFanoutDragPaint(page, fanoutEdgeId)
    : undefined;
  await page.mouse.move(mixedZoomPoint.x, mixedZoomPoint.y);
  await zoomMixedCanvas(page);
  await waitForVisualIdle(page);
  const moving = page.locator('.canvas-area.is-viewport-moving');
  await expect(moving).toHaveCount(0);
  const previouslyMounted = await page
    .locator('.react-flow__edge[data-id]')
    .evaluateAll((edges) => {
      const bounds = document.querySelector('.react-flow')!.getBoundingClientRect();
      return edges
        .filter((edge) => {
          const rect = edge.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.right > bounds.left &&
            rect.left < bounds.right &&
            rect.bottom > bounds.top &&
            rect.top < bounds.bottom
          );
        })
        .map((edge) => edge.getAttribute('data-id')!);
    });
  expect(previouslyMounted).toContain(crossBoundaryEdgeId);
  const previouslyVisibleNodes = new Set(await readPanNodes(page));
  const start = await mixedPanStart(page);
  const redrawsBefore = Number(await canvas.getAttribute('data-redraw-count'));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  const { during, expectedEntered } = await (async () => {
    try {
      await moveMixedPan(page, start);
      expect(await moving.count()).toBe(1);
      const newNodes = new Set(
        (await readPanNodes(page, true)).filter((id) => !previouslyVisibleNodes.has(id)),
      );
      return {
        during: await readEdgePaint(page, previouslyMounted),
        expectedEntered: fixtureEdges
          .filter((edge) => newNodes.has(edge.sourceNodeId) && newNodes.has(edge.targetNodeId))
          .map((edge) => edge.id),
      };
    } finally {
      await page.mouse.up();
    }
  })();
  const assertPaint = (edges: typeof during) => {
    expect(edges.find(({ id }) => id === crossBoundaryEdgeId)).toMatchObject({
      crossesBoundary: true,
    });
    expect(edges.filter(({ paint }) => paint === 'missing')).toEqual([]);
    expect(edges.filter(({ id, paint }) => id !== crossBoundaryEdgeId && paint === 'svg')).toEqual(
      [],
    );
  };
  assertPaint(during);
  const entered = during.filter(({ id }) => id !== crossBoundaryEdgeId);
  expect(entered.length).toBeGreaterThan(0);
  expect(expectedEntered.length).toBeGreaterThan(0);
  expect(entered.map(({ id }) => id)).toEqual(expect.arrayContaining(expectedEntered));
  await expect(moving).toHaveCount(0);
  await waitForVisualIdle(page);
  await expect
    .poll(async () => Number(await canvas.getAttribute('data-redraw-count')))
    .toBeGreaterThan(redrawsBefore);
  const settled = await readEdgePaint(
    page,
    previouslyMounted,
    during.map(({ id }) => id),
  );
  expect(settled.map(({ id }) => id).sort()).toEqual(during.map(({ id }) => id).sort());
  assertPaint(settled);
  return { during, settled, entered, expectedEntered, fanoutPaintWhileHeld };
}

/** 按需导出 Chromium 时间线，用于区分脚本、DOM/布局与光栅阶段。 */
async function captureChromeTrace(page: Page, perform: () => Promise<void>, path: string) {
  const session = await page.context().newCDPSession(page);
  const tracingComplete = new Promise<{ stream?: string }>((resolve) => {
    session.once('Tracing.tracingComplete', resolve);
  });
  await session.send('Tracing.start', {
    categories: ['devtools.timeline', 'blink.user_timing', 'cc', 'gpu', 'viz'].join(','),
    transferMode: 'ReturnAsStream',
  });
  await perform();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await session.send('Tracing.end');
  const { stream } = await tracingComplete;
  if (!stream) throw new Error('Chromium trace 未返回可读取的数据流');

  const chunks: string[] = [];
  try {
    while (true) {
      const result = await session.send('IO.read', { handle: stream });
      chunks.push(result.data);
      if (result.eof) break;
    }
  } finally {
    await session.send('IO.close', { handle: stream });
    await session.detach();
  }
  await writeFile(path, chunks.join(''));
}

/** 按需采集 CPU 调用树，用源码映射定位长任务中的 JavaScript 热点。 */
async function captureChromeCpuProfile(page: Page, perform: () => Promise<void>, path: string) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Profiler.enable');
    await session.send('Profiler.setSamplingInterval', { interval: 500 });
    await session.send('Profiler.start');
    await perform();
    const { profile } = await session.send('Profiler.stop');
    await writeFile(path, JSON.stringify(profile));
  } finally {
    await session.detach();
  }
}

/** 缺省参数验证用户直接进入项目的路径；显式 0 / 1 保留 SVG 对照和强制 Canvas。 */
async function configurePerformanceEdges(page: Page, count: number) {
  const mode = process.env.PERFORMANCE_CANVAS_EDGE_LAYER;
  if (mode !== '0' && mode !== '1') return count >= 1_000;
  await page.addInitScript(
    (renderer) => {
      const url = new URL(window.location.href);
      url.searchParams.set('canvasEdges', renderer);
      window.history.replaceState(null, '', url);
    },
    mode === '1' ? 'canvas' : 'svg',
  );
  return mode === '1';
}

test('大项目自动启用连线层，WebGL 不可用时用二维画布，丢失上下文时恢复 SVG', async ({
  page,
  baseURL,
}) => {
  test.skip(!process.env.PERFORMANCE_LABEL, '独立性能测试需声明版本');
  const origin = new URL(baseURL!);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(origin.hostname);
  expect(origin.port).not.toBe('8080');
  await page.addInitScript(() => {
    Object.defineProperty(window, 'OffscreenCanvas', { value: undefined, configurable: true });
  });
  const fixture = await installPerformanceFixture(page, 1_000);
  await page.goto('/projects/performance-project');
  const layer = page.locator('.canvas-edge-canvas-prototype');
  await expect(layer).toHaveAttribute('data-ready', 'true', { timeout: 10_000 });
  await expect(layer).toHaveAttribute('data-batch-count', '0');
  const painted = page.locator('.canvas-flow-edge-path[data-canvas-painted="true"]');
  await expect(painted.first()).toBeAttached();
  await waitForVisualIdle(page);
  const fallback = await layer.evaluate((canvas) => {
    const edge = document.querySelector('.canvas-flow-edge-path[data-canvas-painted="true"]')!;
    canvas.dispatchEvent(new Event('contextlost'));
    return {
      painted: document.querySelectorAll('[data-canvas-painted]').length,
      opacity: getComputedStyle(edge).opacity,
      visibility: getComputedStyle(canvas).visibility,
    };
  });
  expect(fallback.painted).toBe(0);
  expect(Number(fallback.opacity)).toBeGreaterThan(0);
  expect(fallback.visibility).toBe('hidden');
  await layer.dispatchEvent('contextrestored');
  await expect(layer).toHaveAttribute('data-ready', 'true');
  await expect(painted.first()).toBeAttached();
  expect(fixture.errors).toEqual([]);
});

test('二维画布不可用时保留可见 SVG 连线', async ({ page, baseURL }) => {
  test.skip(!process.env.PERFORMANCE_LABEL, '独立性能测试需声明版本');
  const origin = new URL(baseURL!);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(origin.hostname);
  expect(origin.port).not.toBe('8080');
  await page.addInitScript(() => {
    Object.defineProperty(window, 'OffscreenCanvas', { value: undefined, configurable: true });
    HTMLCanvasElement.prototype.getContext = (() =>
      null) as typeof HTMLCanvasElement.prototype.getContext;
  });
  const fixture = await installPerformanceFixture(page, 1_000);
  await page.goto('/projects/performance-project');
  const layer = page.locator('.canvas-edge-canvas-prototype');
  await expect(layer).toHaveAttribute('data-ready', 'false', { timeout: 10_000 });
  const path = page.locator('.canvas-flow-edge-path').first();
  await expect(path).toBeAttached();
  await expect(path).toHaveAttribute('d', /.+/);
  await expect(path).not.toHaveAttribute('data-canvas-painted', 'true');
  expect(fixture.errors).toEqual([]);
});

test('5,000 节点无已存视口时自动适配并绘制画面内连线', async ({ page }, testInfo) => {
  test.skip(
    !process.env.PERFORMANCE_LABEL ||
      process.env.PERFORMANCE_NODES !== '5000' ||
      process.env.PERFORMANCE_INITIAL_FIT !== '1',
    '无已存视口启动检查需声明 5,000 节点与自动适配',
  );
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const fixture = await installPerformanceFixture(page, 5_000);
  const startedAt = performance.now();
  await page.goto('/projects/performance-project');
  const viewport = page.locator('.react-flow__viewport');
  await expect(viewport).toBeAttached({ timeout: 60_000 });
  const scale = () =>
    viewport.evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a);
  await expect.poll(scale).toBeLessThan(0.9);
  await expect.poll(scale).toBeGreaterThanOrEqual(0.25);
  const layer = page.locator('.canvas-edge-canvas-prototype');
  await expect(layer).toHaveAttribute('data-ready', 'true', { timeout: 10_000 });
  await expect
    .poll(async () => Number(await layer.getAttribute('data-edge-count')))
    .toBeGreaterThan(0);
  expect(await page.locator('.react-flow__node').count()).toBeGreaterThan(0);
  expect(await page.locator('.react-flow__node').count()).toBeLessThan(400);
  expect(fixture.canvas().nodes).toHaveLength(5_000);
  expect(fixture.canvas().edges).toHaveLength(4_999);
  expect(fixture.errors).toEqual([]);
  await testInfo.attach('initial-fit-summary.json', {
    contentType: 'application/json',
    body: JSON.stringify({
      readyMs: performance.now() - startedAt,
      scale: await scale(),
      mountedNodes: await page.locator('.react-flow__node').count(),
      canvasEdges: Number(await layer.getAttribute('data-edge-count')),
    }),
  });
});

test('混合大画布实际拖动和缩放帧间隔', async ({ page, baseURL }, testInfo) => {
  const count = Number(process.env.PERFORMANCE_NODES);
  test.skip(!process.env.PERFORMANCE_LABEL || !count, '独立性能测试需声明规模和版本');
  expect([100, 500, 1000, 3000, 5000]).toContain(count);
  const origin = new URL(baseURL!);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(origin.hostname);
  expect(origin.port).not.toBe('8080');
  test.setTimeout(180_000);
  const canvasEdgePrototype = await configurePerformanceEdges(page, count);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const fixture = await installPerformanceFixture(page, count);
  const start = performance.now();
  await page.goto('/projects/performance-project');
  const initialAutoFit = process.env.PERFORMANCE_INITIAL_FIT === '1';
  const requestedDragNodeId = process.env.PERFORMANCE_DRAG_NODE ?? 'node-1';
  const node = page.locator(`.react-flow__node[data-id="${requestedDragNodeId}"]`);
  const failed = page.getByRole('heading', { name: '页面暂时无法打开' });
  await expect(
    (initialAutoFit ? page.locator('.react-flow__viewport') : node).or(failed).first(),
  ).toBeAttached({ timeout: 60_000 });
  if (await failed.count())
    throw new Error(`合成画布启动失败 ${fixture.errors.join('\n').slice(0, 500)}`);
  expect(fixture.canvas().nodes).toHaveLength(count);
  expect(fixture.canvas().edges).toHaveLength(count - 1);
  if (initialAutoFit) {
    const initialScale = () =>
      page
        .locator('.react-flow__viewport')
        .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a);
    await expect.poll(initialScale).toBeLessThan(0.9);
    await expect.poll(initialScale).toBeGreaterThanOrEqual(0.25);
    await expect(node).toBeAttached();
  }
  const dragNodeId = await node.getAttribute('data-id');
  const dragNodeStartX = fixture.canvas().nodes.find((item) => item.id === dragNodeId)?.position.x;
  expect(dragNodeId).toBeTruthy();
  expect(dragNodeStartX).toBeDefined();
  const mountedNodes = page.locator('.react-flow__node');
  const mountedEdges = page.locator('.react-flow__edge');
  if (count >= 1_000) {
    await expect.poll(() => mountedNodes.count(), { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(() => mountedNodes.count()).toBeLessThan(400);
    await expect.poll(() => mountedEdges.count(), { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(() => mountedEdges.count()).toBeLessThan(1_500);
  } else {
    await expect(mountedNodes).toHaveCount(count, { timeout: 60_000 });
    await expect(mountedEdges).toHaveCount(fixture.canvas().edges.length);
  }
  if (canvasEdgePrototype) {
    const canvas = page.locator('.canvas-edge-canvas-prototype');
    await expect(canvas).toHaveAttribute('data-ready', 'true', { timeout: 10_000 });
    await expect
      .poll(async () => Number(await canvas.getAttribute('data-edge-count')))
      .toBeGreaterThan(0);
  } else {
    await expect(page.locator('.canvas-edge-canvas-prototype')).toHaveCount(0);
  }
  const webglRenderer = canvasEdgePrototype
    ? await page.evaluate(() => {
        const context = new OffscreenCanvas(1, 1).getContext('webgl2');
        if (!context) return null;
        const extension = context.getExtension('WEBGL_debug_renderer_info');
        return extension
          ? String(context.getParameter(extension.UNMASKED_RENDERER_WEBGL))
          : String(context.getParameter(context.RENDERER));
      })
    : null;
  const hideSvgEdges = process.env.PERFORMANCE_HIDE_EDGES === '1';
  if (hideSvgEdges) {
    await page.locator('.react-flow__edges').evaluate((element) => {
      (element as SVGElement).style.visibility = 'hidden';
    });
  }
  await expect(node).toBeVisible();
  if (process.env.PERFORMANCE_PREWARM_AUDIO === '1')
    await page.evaluate(() => window.dispatchEvent(new Event('pointerup')));
  const before = (await node.boundingBox())!;
  const readyMs = performance.now() - start;
  const canvasLayer = page.locator('.canvas-edge-canvas-prototype');
  const canvasRedrawsBeforeDrag = canvasEdgePrototype
    ? Number(await canvasLayer.getAttribute('data-redraw-count'))
    : 0;
  const x = before.x + before.width / 2,
    y = before.y + before.height / 2;
  await page.mouse.move(x, y);
  if (!initialAutoFit) await expect(node.locator('img').first()).toBeVisible();
  await waitForVisualIdle(page);
  let fanoutEdgeBeforeDrag: { id: string; path: string } | undefined;
  if (
    canvasEdgePrototype &&
    !hideSvgEdges &&
    count >= 1_000 &&
    !initialAutoFit &&
    dragNodeId === 'node-1'
  ) {
    const sourceEdgeIds = fixture
      .canvas()
      .edges.filter(({ sourceNodeId }) => sourceNodeId === dragNodeId)
      .map(({ id }) => id);
    fanoutEdgeBeforeDrag = await page
      .locator('.canvas-fanout .canvas-flow-edge-path[data-canvas-painted="true"]')
      .evaluateAll((paths, sourceEdgeIds) => {
        const ids = new Set(sourceEdgeIds);
        for (const path of paths) {
          const id = path.parentElement?.getAttribute('data-id');
          const data = path.getAttribute('d');
          if (id && ids.has(id) && data) return { id, path: data };
        }
      }, sourceEdgeIds);
    expect(fanoutEdgeBeforeDrag).toBeDefined();
  }
  const drag = await measureGesture(
    page,
    'pointerdown',
    async () => {
      await page.mouse.down();
      await page.mouse.move(x + 128, y + 90, { steps: 40 });
      await page.mouse.up();
    },
    mixedSettleWindowMs,
    fanoutEdgeBeforeDrag?.id,
  );
  await expect.poll(async () => (await node.boundingBox())!.x - before.x).toBeGreaterThan(100);
  const canvasRedrawsAfterDrag = canvasEdgePrototype
    ? Number(await canvasLayer.getAttribute('data-redraw-count'))
    : 0;
  let fanoutAfterRelease:
    | { visiblePath: string | null; interactionPath: string | null; canvasPainted: boolean }
    | undefined;
  if (fanoutEdgeBeforeDrag) {
    const frames = drag.fanoutWhileHeld!;
    expect(frames.length).toBeGreaterThanOrEqual(3);
    expect(frames.every((frame) => frame?.start && frame.canvasPainted)).toBe(true);
    expect(new Set(frames.map((frame) => frame?.start)).size).toBeGreaterThanOrEqual(3);
    const repaintedStarts = new Set(
      frames
        .filter((frame, index) => index > 0 && frame!.redrawCount > frames[index - 1]!.redrawCount)
        .map((frame) => frame?.start),
    );
    expect(repaintedStarts.size).toBeGreaterThanOrEqual(2);
    const edge = fanoutEdge(page, fanoutEdgeBeforeDrag.id);
    fanoutAfterRelease = await edge.evaluate((element) => {
      const path = element.querySelector('.canvas-flow-edge-path');
      return {
        visiblePath: path?.getAttribute('d') ?? null,
        interactionPath:
          element.querySelector('.react-flow__edge-interaction')?.getAttribute('d') ?? null,
        canvasPainted: path?.getAttribute('data-canvas-painted') === 'true',
      };
    });
    expect(fanoutAfterRelease.visiblePath).toBeTruthy();
    expect(fanoutAfterRelease.visiblePath).not.toBe(fanoutEdgeBeforeDrag.path);
    expect(fanoutAfterRelease.interactionPath).toBe(fanoutAfterRelease.visiblePath);
    expect(fanoutAfterRelease.canvasPainted).toBe(true);
  }
  await page.keyboard.press('Control+s');
  await expect
    .poll(() => fixture.canvas().nodes.find((item) => item.id === dragNodeId)!.position.x)
    .toBeGreaterThan(dragNodeStartX! + 100);
  const transform = () =>
    page.locator('.react-flow__viewport').evaluate((el) => {
      const { a: zoom, f: y } = new DOMMatrix(getComputedStyle(el).transform);
      return { zoom, y };
    });
  const initial = await transform();
  await page.mouse.move(mixedZoomPoint.x, mixedZoomPoint.y);
  await waitForVisualIdle(page);
  const canvasRedrawsBeforeZoom = canvasEdgePrototype
    ? Number(await canvasLayer.getAttribute('data-redraw-count'))
    : 0;
  const zoom = await measureGesture(
    page,
    'wheel',
    () => zoomMixedCanvas(page, initialAutoFit ? -1 : 1),
    mixedSettleWindowMs,
  );
  if (initialAutoFit)
    await expect.poll(async () => (await transform()).zoom).toBeGreaterThan(initial.zoom);
  else await expect.poll(async () => (await transform()).zoom).toBeLessThan(initial.zoom);
  const canvasRedrawsAfterZoom = canvasEdgePrototype
    ? Number(await canvasLayer.getAttribute('data-redraw-count'))
    : 0;
  let pan: Awaited<ReturnType<typeof measureGesture>> | undefined;
  if (count >= 1_000) {
    const beforePan = await transform();
    const start = await mixedPanStart(page);
    await page.mouse.move(start.x, start.y);
    await waitForVisualIdle(page);
    pan = await measureGesture(
      page,
      'pointerdown',
      async () => {
        await page.mouse.down();
        await moveMixedPan(page, start);
        await page.mouse.up();
      },
      mixedSettleWindowMs,
    );
    await expect.poll(async () => (await transform()).y).toBeLessThan(beforePan.y - 850);
  }
  const result = {
    label: process.env.PERFORMANCE_LABEL,
    count,
    edges: fixture.canvas().edges.length,
    hideSvgEdges,
    canvasEdgePrototype,
    mountedNodes: await mountedNodes.count(),
    mountedEdges: await mountedEdges.count(),
    canvasEdgeCount: canvasEdgePrototype
      ? Number(await canvasLayer.getAttribute('data-edge-count'))
      : 0,
    canvasBatchCount: canvasEdgePrototype
      ? Number(await canvasLayer.getAttribute('data-batch-count'))
      : 0,
    webglRenderer,
    canvasLastDrawMs: canvasEdgePrototype
      ? Number(await canvasLayer.getAttribute('data-draw-ms'))
      : 0,
    canvasZoomRedraws: canvasEdgePrototype ? canvasRedrawsAfterZoom - canvasRedrawsBeforeZoom : 0,
    readyMs,
    drag,
    fanoutEdgeBeforeDrag,
    fanoutAfterRelease,
    zoom,
    pan,
  };
  console.log(
    'TIMINGS',
    JSON.stringify(result, (key, value) => (key === 'samplesMs' ? undefined : value)),
  );
  if (canvasEdgePrototype && !hideSvgEdges) {
    expect(canvasRedrawsAfterDrag).toBeGreaterThan(canvasRedrawsBeforeDrag);
    const clickPoint = await page
      .locator('.react-flow__edge .react-flow__edge-interaction')
      .evaluateAll((paths) => {
        for (const path of paths) {
          const svgPath = path as SVGPathElement;
          const length = svgPath.getTotalLength();
          const matrix = svgPath.getScreenCTM();
          if (!matrix) continue;
          const edge = svgPath.closest('.react-flow__edge');
          for (const ratio of [0.15, 0.3, 0.5, 0.7, 0.85]) {
            const point = svgPath.getPointAtLength(length * ratio);
            const screen = new DOMPoint(point.x, point.y).matrixTransform(matrix);
            const hit = document.elementFromPoint(screen.x, screen.y);
            if (
              screen.x > 0 &&
              screen.x < window.innerWidth &&
              screen.y > 0 &&
              screen.y < window.innerHeight &&
              hit?.closest('.react-flow__edge') === edge
            ) {
              return { x: screen.x, y: screen.y };
            }
          }
        }
        return null;
      });
    expect(clickPoint).not.toBeNull();
    await page.mouse.click(clickPoint!.x, clickPoint!.y);
    await expect(page.locator('.react-flow__edge.selected')).toHaveCount(1);
    if (canvasEdgePrototype && count >= 1_000) {
      const fanoutPoint = await page
        .locator('.canvas-fanout .react-flow__edge-interaction')
        .evaluateAll((paths) => {
          for (const path of paths) {
            const svgPath = path as SVGPathElement;
            const length = svgPath.getTotalLength();
            const matrix = svgPath.getScreenCTM();
            if (!matrix || !length) continue;
            const edge = svgPath.closest('.react-flow__edge');
            for (const ratio of [0.15, 0.3, 0.5, 0.7, 0.85]) {
              const point = svgPath.getPointAtLength(length * ratio);
              const screen = new DOMPoint(point.x, point.y).matrixTransform(matrix);
              const hit = document.elementFromPoint(screen.x, screen.y);
              if (
                screen.x > 0 &&
                screen.x < window.innerWidth &&
                screen.y > 0 &&
                screen.y < window.innerHeight &&
                hit?.closest('.canvas-fanout .react-flow__edge') === edge
              )
                return { x: screen.x, y: screen.y, id: edge?.getAttribute('data-id') };
            }
          }
          return null;
        });
      expect(fanoutPoint).not.toBeNull();
      await page.mouse.click(fanoutPoint!.x, fanoutPoint!.y);
      await expect(
        page.locator(`.react-flow__edge.selected[data-id="${fanoutPoint!.id}"]`),
      ).toBeAttached();
    }
  }
  const edgePaint =
    canvasEdgePrototype && !hideSvgEdges && count >= 1_000 && !initialAutoFit
      ? await verifyMixedPanEdges(page, fixture.canvas().edges, fanoutEdgeBeforeDrag?.id)
      : undefined;
  expect(fixture.errors).toEqual([]);
  const payload = {
    ...result,
    newlyMountedEdges: edgePaint?.entered.length ?? 0,
    newlyMountedEdgeFallbacks:
      edgePaint?.entered.filter(({ paint }) => paint === 'svg').length ?? 0,
    fanoutPaintWhileHeld: edgePaint?.fanoutPaintWhileHeld,
    edgePaint: edgePaint && {
      during: edgePaint.during,
      settled: edgePaint.settled,
      expectedEntered: edgePaint.expectedEntered,
    },
  };
  await writeFile(testInfo.outputPath('mixed.json'), JSON.stringify(payload, null, 2));
  console.log(
    'MIXED',
    JSON.stringify(payload, (key, value) =>
      key === 'samplesMs' || key === 'edgePaint' ? undefined : value,
    ),
  );
  // 诊断、软件光栅和对照组也用这个夹具。仅在明确执行硬件验收时应用门槛。
  if (process.env.PERFORMANCE_ACCEPTANCE === '1') {
    expect(canvasEdgePrototype && !hideSvgEdges && !initialAutoFit).toBe(true);
    expect(count).toBeGreaterThanOrEqual(1_000);
    expect(webglRenderer).toBeTruthy();
    expect(webglRenderer).not.toMatch(/SwiftShader|llvmpipe|software renderer/i);
    expect(result.canvasEdgeCount).toBeGreaterThan(0);
    expect(result.canvasBatchCount).toBe(result.canvasEdgeCount);
    expect(payload.newlyMountedEdgeFallbacks).toBe(0);
    expect(pan).toBeDefined();
    for (const [name, gesture] of Object.entries({ drag, zoom, pan: pan! })) {
      if (!('settle' in gesture)) throw new Error(`${name} 缺少停稳采样`);
      expect(gesture.settle.frameCount, `${name} 停稳采样`).toBeGreaterThan(0);
      expect.soft(gesture.p95Ms, `${name} P95`).toBeLessThanOrEqual(50);
      expect.soft(gesture.p99Ms, `${name} P99`).toBeLessThanOrEqual(80);
      expect.soft(gesture.maxMs, `${name} 最长帧`).toBeLessThanOrEqual(80);
      expect.soft(gesture.releaseToPaintMs, `${name} 结束到绘制`).toBeLessThanOrEqual(80);
      expect.soft(gesture.settle.p95Ms, `${name} 停稳 P95`).toBeLessThanOrEqual(80);
      expect.soft(gesture.settle.maxMs, `${name} 停稳最长帧`).toBeLessThanOrEqual(80);
      expect.soft(gesture.recovery.pendingDetails, `${name} 尚未恢复的节点`).toBe(0);
      expect.soft(gesture.recovery.detailsReadyMs, `${name} 全部恢复`).not.toBeNull();
      expect.soft(gesture.recovery.maxMs, `${name} 完整恢复期间最长帧`).toBeLessThanOrEqual(80);
    }
  }
});

test('可选 Chromium 性能 trace：拖动与缩放', async ({ page, baseURL }, testInfo) => {
  const count = Number(process.env.PERFORMANCE_NODES);
  test.skip(
    !process.env.PERFORMANCE_TRACE || !process.env.PERFORMANCE_LABEL || !count,
    '诊断 trace 需显式启用 PERFORMANCE_TRACE 并声明规模和版本',
  );
  expect([100, 500, 1000, 3000, 5000]).toContain(count);
  const origin = new URL(baseURL!);
  expect(['127.0.0.1', 'localhost', '[::1]']).toContain(origin.hostname);
  expect(origin.port).not.toBe('8080');
  test.setTimeout(180_000);
  const canvasEdgePrototype = await configurePerformanceEdges(page, count);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const fixture = await installPerformanceFixture(page, count);
  await page.goto('/projects/performance-project');
  const node = page.locator('.react-flow__node[data-id="node-1"]');
  const failed = page.getByRole('heading', { name: '页面暂时无法打开' });
  await expect(node.or(failed).first()).toBeAttached({ timeout: 60_000 });
  if (await failed.count())
    throw new Error(`合成画布启动失败 ${fixture.errors.join('\n').slice(0, 500)}`);
  expect(fixture.canvas().nodes).toHaveLength(count);
  expect(fixture.canvas().edges).toHaveLength(count - 1);
  if (canvasEdgePrototype) {
    await expect(page.locator('.canvas-edge-canvas-prototype')).toHaveAttribute(
      'data-ready',
      'true',
      { timeout: 10_000 },
    );
  }

  const before = (await node.boundingBox())!;
  const x = before.x + before.width / 2;
  const y = before.y + before.height / 2;
  await page.mouse.move(x, y);
  const drag = async () => {
    await page.mouse.down();
    await page.mouse.move(x + 128, y + 90, { steps: 40 });
    await page.mouse.up();
  };
  if (process.env.PERFORMANCE_CPU_PROFILE === '1')
    await captureChromeCpuProfile(page, drag, testInfo.outputPath('drag-cpu-profile.json'));
  else await captureChromeTrace(page, drag, testInfo.outputPath('drag-trace.json'));

  await page.mouse.move(800, 500);
  const zoom = async () => {
    for (let j = 0; j < 24; j++) await page.mouse.wheel(0, 12);
  };
  if (process.env.PERFORMANCE_CPU_PROFILE !== '1')
    await captureChromeTrace(page, zoom, testInfo.outputPath('zoom-trace.json'));
  expect(fixture.errors).toEqual([]);
});

test('固定规模性能：100 节点、99 连线、100 成员组及长提示词', async ({ page }, testInfo) => {
  test.skip(!process.env.PERFORMANCE_LABEL, '性能比较需独立执行并明确标注基线或当前版本');
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const fixture = await installPerformanceFixture(page);
  await page.goto('/projects/performance-project');
  await expect(page.locator('.react-flow__node')).toHaveCount(nodeCount, { timeout: 60_000 });
  await expect(page.locator('.react-flow__edge')).toHaveCount(nodeCount - 1);
  await page.getByRole('button', { name: '自动适配缩放', exact: true }).click();
  await expect
    .poll(() =>
      page
        .locator('.react-flow__viewport')
        .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a),
    )
    .toBeLessThan(0.5);
  // 同时支持旧版基线和 IndexedDB；只统计项目草稿落盘，不保存正文。
  await page.evaluate(() => {
    const prefix = 'multimodal-canvas:canvas:';
    const totals = { writes: 0, characters: 0 };
    const pending: Promise<void>[] = [];
    const setItem = Storage.prototype.setItem;
    const store = IDBObjectStore.prototype;
    const { put, add } = store;
    Storage.prototype.setItem = function (key, value) {
      setItem.call(this, key, value);
      if (this === localStorage && key.startsWith(prefix)) {
        totals.writes += 1;
        totals.characters += value.length;
      }
    };
    for (const method of ['put', 'add'] as const) {
      const original = store[method];
      store[method] = function (this: IDBObjectStore, ...args: Parameters<typeof original>) {
        const request = original.apply(this, args);
        const [value, key] = args;
        const tx = this.transaction;
        if (
          tx.db.name === 'multimodal-canvas-drafts' &&
          this.name === 'drafts' &&
          typeof key === 'string' &&
          key.startsWith(prefix) &&
          typeof value === 'string'
        ) {
          const length = value.length;
          pending.push(
            new Promise<void>((resolve) => {
              tx.addEventListener('complete', () => {
                if (!request.error) {
                  totals.writes += 1;
                  totals.characters += length;
                }
                resolve();
              });
              tx.addEventListener('abort', () => resolve());
            }),
          );
        }
        return request;
      };
    }
    Object.assign(window, {
      async finishDraftStats() {
        // 先封闭采样区间，再等待拖动期间已发出的写入提交，不计入后续保存。
        Storage.prototype.setItem = setItem;
        Object.assign(store, { put, add });
        await Promise.all(pending);
        return totals;
      },
    });
  });
  const frames = await sampleFrames(page);
  const movement: number[] = [];
  const dragFrames: number[] = [];
  for (let iteration = 0; iteration < 5; iteration += 1) {
    const header = page.locator('.canvas-group-header');
    const bounds = (await header.boundingBox())!;
    const before = performance.now();
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    const gesture = await measureGesture(page, 'pointerdown', async () => {
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width / 2 + 15, bounds.y + bounds.height / 2 + 10, {
        steps: 12,
      });
      await page.mouse.up();
    });
    dragFrames.push(...gesture.samplesMs);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    movement.push(performance.now() - before);
  }
  const draftWritesDuringDrag = await page.evaluate(() => {
    const probe = window as typeof window & {
      finishDraftStats(): Promise<{ writes: number; characters: number }>;
    };
    return probe.finishDraftStats();
  });
  await page.keyboard.press('Control+s');
  await expect.poll(() => fixture.canvas().nodes[0]!.position.x).toBeGreaterThan(100);
  const node = page.locator('.react-flow__node[data-id="node-0"]');
  await node.click();
  await node.getByRole('button', { name: '查看节点信息' }).click();
  const dialog: number[] = [];
  for (let iteration = 0; iteration < 5; iteration += 1) {
    const before = performance.now();
    await page
      .getByRole('dialog', { name: '节点信息' })
      .getByRole('button', { name: /查看生成提示词/ })
      .click();
    await expect(page.locator('.request-prompt-text')).toContainText('Long performance prompt.');
    dialog.push(performance.now() - before);
    await page.keyboard.press('Escape');
  }
  await page.keyboard.press('Escape');
  await page.locator('.react-flow__pane').click({ position: { x: 12, y: 12 } });
  const activeNode = page.locator('.react-flow__node[data-id="node-1"]');
  await activeNode.click();
  await activeNode.getByRole('button', { name: '查看节点信息' }).click();
  const duration = page.getByRole('dialog', { name: '节点信息' }).locator('.node-duration-badge');
  const beforeDuration = await duration.innerText();
  const clockFrames = await sampleFrames(page);
  await expect(duration).not.toHaveText(beforeDuration);
  const result = {
    label: process.env.PERFORMANCE_LABEL ?? 'current',
    nodeCount,
    edgeCount: nodeCount - 1,
    groupMembers: nodeCount,
    draftWritesDuringDrag,
    viewport: '1920x1080',
    browser: 'Chromium headless',
    animationFrames: distribution(frames),
    groupDrag: distribution(movement),
    groupDragFrames: distribution(dragFrames),
    promptDialog: distribution(dialog),
    activeClockFrames: distribution(clockFrames),
  };
  await writeFile(testInfo.outputPath('performance.json'), JSON.stringify(result, null, 2));
  await testInfo.attach('performance.json', {
    contentType: 'application/json',
    body: JSON.stringify(result, null, 2),
  });
  console.log(`PERFORMANCE ${JSON.stringify(result)}`);
  expect(fixture.errors).toEqual([]);
});
