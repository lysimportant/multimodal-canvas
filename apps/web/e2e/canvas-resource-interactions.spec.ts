import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import {
  canvasDocumentSchema,
  PROMPT_SKILLS,
  runRecordSchema,
  type Asset,
  type CanvasDocument,
} from '@multimodal-canvas/domain';

test.use({ serviceWorkers: 'block' });

/** 本规格只使用合成账号、项目、资料和固定版本，不连接真实生成服务。 */
const project = {
  id: 'canvas-resource-interactions',
  name: 'PC 资源交互隔离验收',
  createdAt: '2026-10-08T00:00:00.000Z',
  updatedAt: '2026-10-08T00:00:00.000Z',
};
const nodeId = 'reference-editor-target';
const successNodeId = 'successful-share-target';
const promptText = '保留这段正文，选择文字只建立选区，明确引用才能插入。';
const poster = readFileSync(new URL('../public/demo/field-study-poster.jpg', import.meta.url));
const localReference = { name: 'local-reference.jpg', mimeType: 'image/jpeg', buffer: poster };

/** 生成 Chromium 可解码的静音、轻声、重音、静音四段 WAV，保证音频控件走真实媒体布局。 */
function dynamicWav() {
  const sampleCount = 80_000;
  const bytes = Buffer.alloc(44 + sampleCount * 2);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8, 'ascii');
  bytes.write('fmt ', 12, 'ascii');
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8_000, 24);
  bytes.writeUInt32LE(16_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii');
  bytes.writeUInt32LE(sampleCount * 2, 40);
  for (let i = 20_000; i < 60_000; i++) {
    const amplitude = i < 40_000 ? 2_000 : 24_000;
    bytes.writeInt16LE(Math.round(amplitude * Math.sin((i * Math.PI) / 10)), 44 + i * 2);
  }
  return bytes;
}

const audioBytes = dynamicWav();
const audioAsset: Asset = {
  id: 'synthetic-audio',
  name: '拖动验收音频.wav',
  mediaType: 'audio',
  mimeType: 'audio/wav',
  sizeBytes: audioBytes.length,
  status: 'ready',
  latestVersion: 1,
  contentUrl: '/v1/assets/synthetic-audio/versions/1/content',
  tags: [],
};
const batchImages: Asset[] = Array.from({ length: 12 }, (_, index) => ({
  id: `reference-image-${index + 1}`,
  name: `项目参考图${index + 1}.jpg`,
  mediaType: 'image',
  mimeType: 'image/jpeg',
  sizeBytes: poster.length,
  status: 'ready',
  latestVersion: 2,
  contentUrl: `/v1/assets/reference-image-${index + 1}/versions/2/content`,
  tags: [],
}));
const images = batchImages.slice(0, 4);
const successAsset: Asset = {
  ...images[0]!,
  id: 'successful-artifact',
  name: '成功产物.jpg',
  latestVersion: 5,
  contentUrl: '/v1/assets/successful-artifact/versions/5/content',
};

/** 根据交互场景建立最小画布；分享节点固定显示 v3，目录最新版本为 v5。 */
type Scenario =
  'audio' | 'prompt' | 'share' | 'group' | 'selection' | 'large-group' | 'large-selection';

function initialCanvas(scenario: Scenario): CanvasDocument {
  const large = scenario === 'large-group' || scenario === 'large-selection';
  if (scenario === 'group' || scenario === 'selection' || large) {
    const columns = large ? 4 : 3;
    const sources = (large ? batchImages : images.slice(0, 3)).map((asset, index) => ({
      id: asset.id,
      type: 'image',
      position: { x: 100 + (index % columns) * 400, y: 90 + Math.floor(index / columns) * 320 },
      width: 320,
      height: 240,
      data: {
        label: asset.name,
        mediaType: 'image',
        mode: 'source',
        assetId: asset.id,
        mimeType: asset.mimeType,
        contentUrl: asset.contentUrl,
      },
    }));
    const video = {
      id: nodeId,
      type: 'video',
      position: { x: 520, y: 560 },
      width: 320,
      height: 240,
      data: {
        label: '目标视频',
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
        modelAlias: 'mock-video',
      },
    };
    return canvasDocumentSchema.parse({
      revision: 1,
      nodes: scenario === 'group' ? [...sources, video] : sources,
      edges: [],
      groups:
        scenario === 'group' || scenario === 'large-group'
          ? [
              {
                id: 'group-1',
                name: '组 1',
                position: { x: 64, y: 46 },
                width: large ? 1592 : 1192,
                height: large ? 960 : 320,
                nodeIds: sources.map((node) => node.id),
              },
            ]
          : [],
    });
  }
  const promptNode = {
    id: nodeId,
    type: 'image',
    position: { x: 260, y: 200 },
    width: 320,
    height: 240,
    data: {
      label: '参考资料验收节点',
      mediaType: 'image',
      mode: 'generate',
      enabled: true,
      modelAlias: 'mock-image',
      promptDocument: { version: 1, blocks: [{ type: 'text', text: promptText }] },
    },
  };
  return canvasDocumentSchema.parse({
    revision: 1,
    nodes:
      scenario === 'audio'
        ? []
        : scenario === 'prompt'
          ? [promptNode]
          : [
              promptNode,
              {
                id: successNodeId,
                type: 'image',
                position: { x: 690, y: 200 },
                width: 320,
                height: 240,
                data: {
                  label: '成功产物',
                  mediaType: 'image',
                  mode: 'generate',
                  enabled: true,
                  modelAlias: 'mock-image',
                  assetId: successAsset.id,
                  mimeType: 'image/jpeg',
                  contentUrl: '/v1/assets/successful-artifact/versions/3/content',
                },
              },
            ],
    edges: [],
  });
}

/** 运行态由 GET runs 恢复，不能塞入会被持久画布校验剔除的运行字段。 */
function successfulRun() {
  const canvas = initialCanvas('share');
  return runRecordSchema.parse({
    id: 'synthetic-successful-run',
    projectId: project.id,
    targetNodeId: successNodeId,
    status: 'succeeded',
    progress: 100,
    attempt: 1,
    provider: 'mock',
    modelAlias: 'mock-image',
    snapshot: {
      projectId: project.id,
      canvasRevision: canvas.revision,
      targetNodeId: successNodeId,
      modelAlias: 'mock-image',
      parameters: {},
      submittedAt: project.createdAt,
      nodes: canvas.nodes.filter((node) => node.id === successNodeId),
      edges: [],
      inputs: [],
    },
    result: {
      provider: 'mock',
      summary: '本地合成固定版本成功产物',
      simulated: true,
      targetNodeId: successNodeId,
      mediaType: 'image',
      inputCount: 0,
      asset: {
        assetId: successAsset.id,
        version: 3,
        mimeType: 'image/jpeg',
        sizeBytes: poster.length,
        contentUrl: '/v1/assets/successful-artifact/versions/3/content',
      },
    },
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  });
}

/** 保留接口 JSON 结构及状态码。 */
async function json(route: Route, body: unknown, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

/** 记录完整上传三阶段，断言只传本规格图片内容。 */
type Upload = {
  id: string;
  metadata: { name: string; mimeType: string; sizeBytes: number; sha256: string };
  buffer: Buffer;
  stages: string[];
  asset?: Asset;
};

/** 安装严格本机 Mock；未声明网络、真实媒体设备和 Run 请求均会导致验收失败。 */
async function installFixture(
  page: Page,
  baseURL: string | undefined,
  scenario: Scenario,
  uploadFiles = [localReference],
  projectMultipart = false,
) {
  if (!baseURL || !['127.0.0.1', 'localhost'].includes(new URL(baseURL).hostname)) {
    throw new Error('PC 资源验收只允许本机隔离 Web');
  }
  const webOrigin = new URL(baseURL).origin;
  const errors: string[] = [];
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const uploads: Upload[] = [];
  let canvas = initialCanvas(scenario);
  const large = scenario === 'large-group' || scenario === 'large-selection';
  let resultDeleted = false;
  const assets = () => [
    audioAsset,
    ...(large ? batchImages : images),
    ...(resultDeleted ? [] : [successAsset]),
    ...uploads.flatMap((u) => u.asset ?? []),
  ];
  const user = {
    id: 'canvas-resource-browser-user',
    email: 'canvas-resource-browser@example.test',
    role: 'user',
    createdAt: project.createdAt,
  };
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.addInitScript((sessionUser) => {
    localStorage.setItem('multimodal-canvas:auth-session', JSON.stringify({ user: sessionUser }));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => undefined },
    });
    for (const name of ['getUserMedia', 'getDisplayMedia'] as const) {
      Object.defineProperty(navigator.mediaDevices, name, {
        configurable: true,
        value: () => Promise.reject(new Error('隔离验收禁止真实媒体设备')),
      });
    }
  }, user);
  await page.context().routeWebSocket('**/*', (socket) => {
    if (
      socket
        .url()
        .replace(/^ws:/, 'http:')
        .startsWith(webOrigin + '/')
    ) {
      socket.connectToServer();
      return;
    }
    errors.push('未声明 WebSocket：' + socket.url());
    socket.close();
  });
  await page.context().route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname;
    if (!path.startsWith('/v1/')) {
      if (
        url.origin === webOrigin &&
        method === 'GET' &&
        !['fetch', 'xhr', 'eventsource'].includes(request.resourceType())
      ) {
        return route.continue();
      }
      errors.push('未声明网络：' + method + ' ' + url.origin + path);
      return route.abort('blockedbyclient');
    }
    if (![webOrigin, 'http://localhost:3000'].includes(url.origin)) {
      errors.push('非 Mock API：' + method + ' ' + url.origin + path);
      return route.abort('blockedbyclient');
    }
    const body = request.headers()['content-type']?.includes('application/json')
      ? request.postDataJSON()
      : undefined;
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/v1/account/newapi')
      return json(route, { account: { status: 'active', groups: [], credits: 120 } });
    if (method === 'GET' && path === '/v1/auth/me') {
      return json(route, { user, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (method === 'GET' && path === '/v1/projects') return json(route, { projects: [project] });
    if (method === 'GET' && path === `/v1/projects/${project.id}`) return json(route, { project });
    if (method === 'GET' && path === `/v1/projects/${project.id}/events`) {
      return route.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    }
    if (path === `/v1/projects/${project.id}/canvas` && ['GET', 'PATCH'].includes(method)) {
      if (method === 'PATCH')
        canvas = canvasDocumentSchema.parse({ ...body!, revision: canvas.revision + 1 });
      return json(route, {
        canvas,
        ...(projectMultipart && method === 'GET' ? { imageUploadMode: 'project-multipart' } : {}),
      });
    }
    if (method === 'GET' && path === `/v1/projects/${project.id}/models/defaults`) {
      return json(route, { defaults: {}, resolvedDefaults: {} });
    }
    if (method === 'GET' && path === `/v1/projects/${project.id}/runs`)
      return json(route, { runs: scenario === 'share' ? [successfulRun()] : [] });
    if (method === 'GET' && path === '/v1/runs/synthetic-successful-run' && scenario === 'share') {
      return json(route, { run: successfulRun() });
    }
    if (method === 'GET' && path === '/v1/prompt-skills')
      return json(route, { skills: [PROMPT_SKILLS[0]!] });
    if (method === 'GET' && path === '/v1/settings/ai') {
      return json(route, {
        settings: { defaultModels: { image: 'mock-image' }, timeoutMs: 900_000 },
        resolvedDefaults: { image: 'mock-image' },
      });
    }
    if (method === 'GET' && path === '/v1/models') {
      return json(route, {
        models: [
          'text',
          'image',
          'audio',
          ...(scenario === 'group' || scenario === 'selection' || large ? ['video'] : []),
        ].map((type) => ({
          id: `mock-${type}`,
          name: `Mock ${type}`,
          mediaTypes: [type],
          mentionMediaTypes: ['image', 'audio'],
          group: 'alpha',
          credentialId: 'synthetic-credential',
          available: true,
        })),
      });
    }
    if (scenario === 'share' && method === 'DELETE' && path === `/v1/assets/${successAsset.id}`) {
      resultDeleted = true;
      return route.fulfill({ status: 204 });
    }
    if (scenario === 'share' && method === 'POST' && path === '/v1/assets/batch-delete') {
      expect(body).toEqual({ assetIds: [successAsset.id] });
      resultDeleted = true;
      return json(route, { deletedAssetIds: [successAsset.id], missingAssetIds: [] });
    }
    if (method === 'GET' && path === '/v1/assets') {
      const type = url.searchParams.get('mediaType');
      const query = (url.searchParams.get('query') ?? '').toLowerCase();
      const catalog = assets().filter(
        (asset) =>
          (!type || type === 'all' || asset.mediaType === type) &&
          asset.name.toLowerCase().includes(query),
      );
      return json(route, { assets: catalog, total: catalog.length, page: 1, pageSize: 50 });
    }
    if (method === 'POST' && path === '/v1/assets/uploads/init') {
      const metadata = body as Upload['metadata'];
      const file = uploadFiles.find((entry) => entry.name === metadata.name);
      expect(file, '只上传测试提供的合成文件').toBeDefined();
      const { name, mimeType, buffer } = file!;
      expect(metadata).toMatchObject({
        name,
        mimeType,
        sizeBytes: buffer.length,
      });
      expect(metadata.sha256).toBe(createHash('sha256').update(buffer).digest('hex'));
      const id = 'synthetic-upload-' + (uploads.length + 1);
      uploads.push({ id, metadata, buffer, stages: ['init'] });
      return json(route, {
        uploadId: id,
        uploadUrl: `/v1/assets/uploads/${id}/bytes`,
        completeUrl: '/v1/assets/uploads/complete',
      });
    }
    const bytesMatch = path.match(/^\/v1\/assets\/uploads\/([^/]+)\/bytes$/);
    if (method === 'PUT' && bytesMatch) {
      const upload = uploads.find((entry) => entry.id === bytesMatch[1])!;
      expect(upload.stages).toEqual(['init']);
      expect(request.postDataBuffer()).toEqual(upload.buffer);
      upload.stages.push('PUT');
      return route.fulfill({ status: 204 });
    }
    if (method === 'POST' && path === '/v1/assets/uploads/complete') {
      const upload = uploads.find((entry) => entry.id === (body as { uploadId: string }).uploadId)!;
      expect(upload.stages).toEqual(['init', 'PUT']);
      expect(body).toMatchObject(upload.metadata);
      upload.asset = {
        ...images[0]!,
        id: upload.id,
        name: upload.metadata.name,
        mimeType: upload.metadata.mimeType,
        sizeBytes: upload.metadata.sizeBytes,
        latestVersion: 1,
        contentUrl: `/v1/assets/${upload.id}/versions/1/content`,
      };
      upload.stages.push('complete');
      return json(route, { asset: upload.asset }, 201);
    }
    const access = path.match(/^\/v1\/assets\/([^/]+)\/access-url$/);
    if (method === 'POST' && access) {
      const asset = assets().find((entry) => entry.id === access[1])!;
      expect(asset).toBeTruthy();
      const version = (body as { version?: number } | undefined)?.version ?? asset.latestVersion;
      return json(route, { url: `/v1/assets/${asset.id}/versions/${version}/content` });
    }
    if (method === 'POST' && path === `/v1/assets/${successAsset.id}/share`) {
      expect(body).toEqual({ version: 3 });
      return json(route, {
        token: 'synthetic-node-share.signature',
        version: 3,
        expiresAt: '2030-10-08T00:00:00.000Z',
      });
    }
    const content = path.match(
      /^\/v1\/assets\/([^/]+)\/versions\/(\d+)\/(content|derivatives\/thumbnail)$/,
    );
    if (['GET', 'HEAD'].includes(method) && content) {
      const asset = assets().find((entry) => entry.id === content[1])!;
      expect(asset).toBeTruthy();
      const upload = uploads.find((entry) => entry.id === asset.id);
      // 和本地媒体接口一样，允许浏览器定位到音频中间位置。
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers().range ?? '');
      if (asset.mediaType === 'audio' && range) {
        const start = Number(range[1]);
        const end = range[2]
          ? Math.min(Number(range[2]), audioBytes.length - 1)
          : audioBytes.length - 1;
        return route.fulfill({
          status: 206,
          contentType: asset.mimeType,
          headers: {
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${audioBytes.length}`,
          },
          body: audioBytes.subarray(start, end + 1),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: asset.mimeType,
        body:
          method === 'HEAD'
            ? undefined
            : (upload?.buffer ?? (asset.mediaType === 'audio' ? audioBytes : poster)),
      });
    }
    if (method === 'GET' && /^\/v1\/assets\/[^/]+\/versions\/\d+\/reverse-prompts$/.test(path))
      return json(route, { analysis: null });
    if (method === 'GET' && /^\/v1\/nodes\/[^/]+\/request-prompts$/.test(path))
      return json(route, { records: [] });
    errors.push('未声明 Mock 接口：' + method + ' ' + path);
    return json(route, { error: '隔离验收拒绝未声明请求' }, 404);
  });
  return { errors, requests, uploads, canvas: () => structuredClone(canvas) };
}

/** 审计浏览器错误与写请求，明确拒绝真实生成。 */
async function expectIsolation(fixture: Awaited<ReturnType<typeof installFixture>>) {
  await test.info().attach('pc-resource-network-audit', {
    body: JSON.stringify({ errors: fixture.errors, requests: fixture.requests }, null, 2),
    contentType: 'application/json',
  });
  expect(fixture.errors).toEqual([]);
  expect(
    fixture.requests.filter(
      ({ method, path }) =>
        method === 'POST' &&
        !path.endsWith('/access-url') &&
        ![
          '/v1/assets/uploads/init',
          '/v1/assets/uploads/complete',
          `/v1/assets/${successAsset.id}/share`,
        ].includes(path),
    ),
  ).toEqual([]);
}

/** 读取 textarea 正文，兼容产品后续切换 contenteditable 的展示方式。 */
async function readPrompt(prompt: Locator) {
  return prompt.evaluate((element) =>
    element instanceof HTMLTextAreaElement ? element.value : (element as HTMLElement).innerText,
  );
}

/** 从真实节点预览打开快捷输入面板。 */
async function openEditor(page: Page) {
  const node = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
  await expect(node).toBeVisible();
  await node.getByText('尚未生成', { exact: true }).click();
  const editor = page.locator('.node-quick-editor');
  await expect(editor).toBeVisible();
  return { node, editor, prompt: editor.getByRole('textbox', { name: '提示词', exact: true }) };
}

/** 点击实际空白画布关闭浮层，避免资源栏、节点或工具栏拦截。 */
async function closeEditor(page: Page) {
  const point = await page.locator('.react-flow__pane').evaluate((pane) => {
    const bounds = pane.getBoundingClientRect();
    for (let y = bounds.top + 48; y < bounds.bottom - 48; y += 48) {
      for (let x = bounds.left + 48; x < bounds.right - 48; x += 48) {
        if (document.elementFromPoint(x, y) === pane) return { x, y };
      }
    }
    throw new Error('未找到可点击的空白画布');
  });
  await page.mouse.click(point.x, point.y);
  await expect(page.locator('.node-quick-editor')).toBeHidden();
}

/** 用鼠标越过 React Flow 阈值再拖动，断言外框尺寸始终不变。 */
async function dragNode(
  page: Page,
  node: Locator,
  point: { x: number; y: number },
  delta: { x: number; y: number },
) {
  const before = (await node.boundingBox())!;
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + 8, point.y);
  // React Flow 在越过阈值的这一点记录拖动起点，因此目标坐标也从此点偏移。
  await page.mouse.move(point.x + 8 + delta.x, point.y + delta.y, { steps: 10 });
  await page.mouse.up();
  await expect
    .poll(async () => Math.abs((await node.boundingBox())!.x - before.x - delta.x))
    .toBeLessThanOrEqual(2);
  await expect
    .poll(async () => Math.abs((await node.boundingBox())!.y - before.y - delta.y))
    .toBeLessThanOrEqual(2);
  const after = (await node.boundingBox())!;
  expect(after.width).toBeCloseTo(before.width, 2);
  expect(after.height).toBeCloseTo(before.height, 2);
}

const batchScenarios = ['group', 'selection', 'large-group', 'large-selection'] as const;
for (const { scenario, entry } of batchScenarios.flatMap((scenario) =>
  ['member', 'frame'].map((entry) => ({ scenario, entry })),
)) {
  test(`批量连线 ${scenario} ${entry} 真实拖动时按顺序写入所有来源并可一次撤销`, async ({
    page,
    baseURL,
  }) => {
    const large = scenario.startsWith('large');
    const inputs = large ? batchImages : images.slice(0, 3);
    const count = inputs.length;
    await page.setViewportSize(
      large ? { width: 1728, height: 1200 } : { width: 1440, height: 920 },
    );
    const fixture = await installFixture(page, baseURL, scenario);
    await page.addInitScript(() =>
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
    );
    await page.goto(`/projects/${project.id}`);
    const source = page.locator(`.react-flow__node[data-id="reference-image-${count}"]`);
    const target = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
    const image = source.locator('.flow-node-preview img');
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
    for (const layer of [
      '.flow-asset-node',
      '.flow-node-preview',
      '.artifact-preview-media-shell',
    ]) {
      await expect(source.locator(layer)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    await expect(source.locator('.flow-asset-node')).toHaveCSS('box-shadow', 'none');
    await expect(image).toHaveCSS('object-fit', 'contain');
    if (scenario.endsWith('selection')) {
      await page.keyboard.press('Control+a');
      await expect(page.locator('.react-flow__node.selected')).toHaveCount(count);
    } else if (scenario === 'group') {
      await expect(target.locator('.flow-asset-node')).not.toHaveCSS(
        'background-color',
        'rgba(0, 0, 0, 0)',
      );
    }
    const selection = scenario.endsWith('selection');
    const frame = page.locator(`[data-batch-output="${selection ? 'selection' : 'group'}"]`);
    await expect(frame).toBeVisible();
    await expect(frame).toHaveAccessibleName(new RegExp(`${count} 个节点$`));
    const handle = entry === 'frame' ? frame : source.locator('.flow-node-handle--right');
    await handle.hover();
    const box = await handle.boundingBox();
    const end = scenario === 'group' ? await target.boundingBox() : undefined;
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width + 30, box!.y + box!.height / 2, { steps: 4 });
    await expect(page.locator('.react-flow__connection .canvas-flow-edge-path')).toHaveCount(count);
    const drop = end
      ? { x: end.x + end.width / 2, y: end.y + end.height / 2 }
      : { x: 650, y: large ? 1100 : 740 };
    if (!end)
      expect(
        await page.evaluate(
          ({ x, y }) =>
            document
              .elementsFromPoint(x, y)
              .some((element) => element.closest('.react-flow__node')),
          drop,
        ),
      ).toBe(false);
    await page.mouse.move(drop.x, drop.y, { steps: 12 });
    await expect(page.locator('.react-flow__connection .canvas-flow-edge-path')).toHaveCount(count);
    if (scenario === 'large-group') {
      await page.screenshot({ path: test.info().outputPath('twelve-source-preview.png') });
    }
    await page.mouse.up();
    if (scenario === 'selection') await page.getByRole('menuitem', { name: '图生图' }).click();
    if (large) await page.getByRole('menuitem', { name: '全能参考（12 个来源）' }).click();
    await expect(page.locator('.react-flow__edge')).toHaveCount(count);
    await expect.poll(() => fixture.canvas().edges.length).toBe(count);
    const saved = fixture.canvas();
    expect(saved.nodes).toHaveLength(count + 1);
    expect(
      saved.edges.map((edge) => [edge.sourceNodeId, edge.targetNodeId, edge.targetHandle]),
    ).toEqual(
      inputs.map((asset) => [
        asset.id,
        scenario === 'group' ? nodeId : saved.nodes[count]!.id,
        scenario === 'selection' ? 'input:content' : 'input:referenceImage',
      ]),
    );
    if (large) {
      const output = saved.nodes[count]!;
      expect(output.data.videoMode).toBe('omni_reference');
      expect(
        output.data.promptDocument?.blocks.flatMap((block) =>
          block.type === 'mention' ? [[block.assetId, block.assetVersion]] : [],
        ),
      ).toEqual(inputs.map((asset) => [asset.id, asset.latestVersion]));
    }
    if (scenario === 'group') {
      await page.screenshot({ path: test.info().outputPath('group-connected.png') });
    }
    await page.keyboard.press('Control+z');
    await expect(page.locator('.react-flow__edge')).toHaveCount(0);
    await expect(page.locator('.react-flow__node')).toHaveCount(
      scenario === 'group' ? count + 1 : count,
    );
    await expect.poll(() => fixture.canvas().edges.length).toBe(0);
    if (scenario === 'group') {
      await handle.click();
      await target.locator('.flow-node-handle--left').click();
      await expect(page.locator('.react-flow__edge')).toHaveCount(3);
      await expect.poll(() => fixture.canvas().edges.length).toBe(3);
    }
    await expectIsolation(fixture);
  });
}

test('分组内多选部分图片时，两个独立加号分别只连接选区和全组', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  const fixture = await installFixture(page, baseURL, 'group');
  await page.addInitScript(() =>
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
  );
  await page.goto(`/projects/${project.id}`);
  const group = page.locator('[data-batch-output="group"]');
  const selection = page.locator('[data-batch-output="selection"]');
  await expect(group).toBeVisible();
  await expect(selection).toHaveCount(0);
  const imagesInGroup = page.locator('.react-flow__node-image');
  await imagesInGroup.first().click({ modifiers: ['Control'] });
  await imagesInGroup.last().click({ modifiers: ['Control'] });
  await expect(selection).toHaveAccessibleName('连接选中的 2 个节点');
  await expect(group).toHaveAccessibleName(/3 个节点/);
  const target = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
  for (const [port, indices] of [
    [selection, [0, 2]],
    [group, [0, 1, 2]],
  ] as const) {
    await expect(page.locator('.react-flow__node.selected')).toHaveCount(2);
    await port.dragTo(target, { steps: 12 });
    await expect
      .poll(() => fixture.canvas().edges.map((edge) => [edge.sourceNodeId, edge.targetNodeId]))
      .toEqual(indices.map((i) => [images[i]!.id, nodeId]));
    await page.keyboard.press('Control+z');
    await expect.poll(() => fixture.canvas().edges).toEqual([]);
  }
  await expectIsolation(fixture);
});

test('双击已选图片打开节点菜单，重新聚焦后仍可单击预览', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  const fixture = await installFixture(page, baseURL, 'group');
  await page.addInitScript(() =>
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
  );
  await page.goto(`/projects/${project.id}`);
  const node = page.locator('.react-flow__node-image').first();
  const image = node.locator('.flow-node-preview img');
  await image.click();
  await expect(node).toHaveClass(/\bselected\b/);
  await image.dblclick();
  const menu = page.getByRole('menu', { name: /节点操作$/ });
  await expect(menu).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(page.locator('.node-quick-editor')).toBeHidden();
  await image.click();
  await expect(page.locator('.node-quick-editor')).toBeVisible();
  await image.click();
  await expect(page.getByRole('dialog').locator('.artifact-preview-image-stage')).toBeVisible();
  await expectIsolation(fixture);
});

test('多选成员双击打开选区菜单，退出后键盘启动选区连线', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  const fixture = await installFixture(page, baseURL, 'group');
  await page.addInitScript(() =>
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
  );
  await page.goto(`/projects/${project.id}`);
  const members = page.locator('.react-flow__node-image');
  await members.first().click({ modifiers: ['Control'] });
  await members.last().click({ modifiers: ['Control'] });
  await members.first().dblclick();
  const menu = page.getByRole('menu', { name: '引用选中节点新建' });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(page.locator('.node-quick-editor')).toBeHidden();
  const port = page.getByRole('button', { name: '连接选中的 2 个节点' });
  await port.press('Enter');
  await page.locator(`.react-flow__node[data-id="${nodeId}"] .flow-node-handle--left`).click();
  await expect
    .poll(() => fixture.canvas().edges.map((edge) => edge.sourceNodeId))
    .toEqual([images[0]!.id, images[2]!.id]);
  await expectIsolation(fixture);
});

test('窄屏全选时分组和选区连接点均可见且能独立命中', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await installFixture(page, baseURL, 'group');
  await page.addInitScript(() =>
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
  );
  await page.goto(`/projects/${project.id}`);
  const group = page.locator('[data-batch-output="group"]');
  await expect(group).toBeVisible();
  await page.keyboard.press('Control+a');
  const selection = page.locator('[data-batch-output="selection"]');
  await expect(selection).toHaveAccessibleName('连接选中的 4 个节点');
  for (const count of [4, 3]) {
    if (count === 3) {
      await page
        .locator(`.react-flow__node[data-id="${nodeId}"]`)
        .click({ modifiers: ['Control'] });
    }
    await expect(selection).toHaveAccessibleName(`连接选中的 ${count} 个节点`);
    for (const port of [group, selection]) {
      await expect(port).toBeInViewport({ ratio: 1 });
      await port.click({ trial: true });
    }
    const a = (await group.boundingBox())!;
    const b = (await selection.boundingBox())!;
    expect(Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y))).toBeGreaterThanOrEqual(a.width);
  }
  await expectIsolation(fixture);
});

test('手动缩放超过 200% 后刷新仍恢复自选视口', async ({ page, baseURL }) => {
  const fixture = await installFixture(page, baseURL, 'group');
  await page.addInitScript(() =>
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
  );
  await page.goto(`/projects/${project.id}`);
  const badge = page.locator('.canvas-zoom-badge');
  await expect(badge).toBeVisible();
  await expect(page.locator('.flow-node-preview img').first()).toBeVisible();
  await page.mouse.move(650, 480);
  await page.mouse.wheel(0, -1400);
  await expect.poll(async () => parseInt(await badge.innerText())).toBeGreaterThan(200);
  const zoom = await badge.innerText();
  await page.reload();
  await expect(badge).toHaveText(zoom);
  await badge.click();
  await expect(badge).toHaveText('100%');
  await expectIsolation(fixture);
});

/** Server completion stays blocked while two real pointer moves verify the viewport and preview. */
async function panDuringUpload(page: Page, preview: Locator) {
  const viewport = page.locator('.react-flow__viewport');
  const pane = page.locator('.react-flow__pane');
  const start = await pane.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    for (const row of [0.68, 0.44, 0.24, 0.8]) {
      for (const column of [0.68, 0.48, 0.28, 0.78]) {
        const x = bounds.left + bounds.width * column;
        const y = bounds.top + bounds.height * row;
        if (document.elementFromPoint(x, y) === element) return { x, y };
      }
    }
    throw new Error('找不到可拖动的画布留白');
  });
  const viewportState = () =>
    viewport.evaluate((element) => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(element).transform);
      return { x: matrix.e, y: matrix.f, zoom: matrix.a };
    });
  const before = await viewportState();
  const previewBefore = (await preview.boundingBox())!;
  const delta = previewBefore.x >= page.viewportSize()!.width / 2 ? -48 : 48;

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  try {
    for (const distance of [delta / 2, delta]) {
      await page.mouse.move(start.x + distance, start.y, { steps: 4 });
      await expect
        .poll(async () => Math.abs((await viewportState()).x - before.x - distance))
        .toBeLessThan(2);
      await expect
        .poll(async () => Math.abs((await preview.boundingBox())!.x - previewBefore.x - distance))
        .toBeLessThan(2);
      expect(await viewportState()).toMatchObject({ y: before.y, zoom: before.zoom });
      await expect(preview).toBeVisible();
    }
  } finally {
    await page.mouse.up();
  }
  const dragged = await viewportState();
  return async () => expect(await viewportState()).toEqual(dragged);
}

for (const width of [1440, 390]) {
  test(`${width} 项目图片单次上传，等待服务器时可见，确认后复用本地预览`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const file = { ...localReference, name: '本地参考.jpg' };
    const workers: string[] = [];
    if (width === 1440) {
      // 4K 纯色图压缩后体积很小，仍然需要按像素尺寸缩图。
      const jpeg = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 3840;
        canvas.height = 2160;
        const context = canvas.getContext('2d')!;
        context.fillStyle = '#18794e';
        context.fillRect(0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg').split(',')[1];
      });
      file.buffer = Buffer.from(jpeg, 'base64');
      page.on('worker', (worker) => workers.push(worker.url()));
    }
    const fixture = await installFixture(page, baseURL, 'prompt', [file], true);
    await page.addInitScript(() =>
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
    );
    const release = Promise.withResolvers<void>();
    const assetId = 'project-single-image';
    let uploads = 0;
    await page.route(`**/v1/assets/uploads/project/${project.id}`, async (route) => {
      const request = route.request();
      uploads++;
      expect(request.method()).toBe('POST');
      expect(request.headers()['content-type']).toMatch(/^multipart\/form-data; boundary=/);
      const data = request.postDataBuffer()!;
      expect(data.includes(Buffer.from(`name="file"; filename="${file.name}"`))).toBe(true);
      expect(data.includes(file.buffer)).toBe(true);
      await release.promise;
      return json(
        route,
        {
          asset: {
            ...images[0]!,
            id: assetId,
            name: file.name,
            sizeBytes: file.buffer.length,
            latestVersion: 1,
            contentUrl: `/v1/assets/${assetId}/content`,
          },
        },
        201,
      );
    });
    await page.goto(`/projects/${project.id}`);
    const original = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
    await expect(original).toBeVisible();
    const originalPosition = { ...fixture.canvas().nodes[0]!.position };
    const input = page.locator('input[type=file][multiple][accept*="text/"]').first();
    let expectViewportPreserved: (() => Promise<void>) | undefined;
    try {
      await input.setInputFiles(file);
      const preview = page.locator('.canvas-upload-preview');
      await expect(preview).toContainText(file.name);
      await expect(preview.locator('img')).toHaveJSProperty('complete', true);
      await expect
        .poll(() => preview.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0);
      await expect.poll(() => uploads).toBe(1);
      await expect(page.locator('.react-flow__node')).toHaveCount(1);
      expect(fixture.canvas().nodes).toHaveLength(1);
      if (width === 1440) {
        expect(workers.some((url) => url.includes('upload-image-preview.worker'))).toBe(true);
        await expect(preview.locator('img')).toHaveJSProperty('naturalWidth', 640);
        await expect(preview.locator('img')).toHaveJSProperty('naturalHeight', 360);
        expectViewportPreserved = await panDuringUpload(page, preview);
      }
    } finally {
      release.resolve();
    }
    await expect(page.locator('.canvas-upload-preview')).toHaveCount(0);
    const node = page.locator(`.react-flow__node[data-id^="node_${assetId}_"]`);
    await expect(node).toBeVisible();
    await expect(node.locator('.flow-node-preview img').first()).toHaveAttribute('src', /^blob:/);
    if (width === 1440)
      await expect(node.locator('.flow-node-preview img').first()).toHaveJSProperty(
        'naturalWidth',
        640,
      );
    await expect
      .poll(() => fixture.canvas().nodes[1]?.data.contentUrl)
      .toBe(`/v1/assets/${assetId}/versions/1/content`);
    await expect(page.locator('.react-flow__node')).toHaveCount(2);
    await expect(original).toBeAttached();
    expect(fixture.canvas().nodes[0]).toMatchObject({ id: nodeId, position: originalPosition });
    await expectViewportPreserved?.();
    expect(JSON.stringify(fixture.canvas())).not.toContain('blob:');
    expect(
      fixture.requests.filter(
        ({ path }) => path.includes('/uploads/') || path.includes(`/assets/${assetId}/`),
      ),
    ).toEqual([]);
    expect(uploads).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await expectIsolation(fixture);
  });
}

test('画布批量上传并行完成，来源节点按选择顺序加入', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const files = [
    { ...localReference, name: 'batch-first.jpg' },
    {
      name: 'batch-second.webp',
      mimeType: 'image/webp',
      buffer: readFileSync(new URL('../public/demo/vista-moon.webp', import.meta.url)),
    },
  ];
  const fixture = await installFixture(page, baseURL, 'prompt', files);
  await page.addInitScript(() =>
    localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
  );
  const releaseFirst = Promise.withResolvers<void>();
  await page.route('**/v1/assets/uploads/complete', async (route) => {
    if (route.request().postDataJSON().name === files[0].name) await releaseFirst.promise;
    await route.fallback();
  });
  await page.goto(`/projects/${project.id}`);
  const original = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
  await expect(original).toBeVisible();
  const originalPosition = { ...fixture.canvas().nodes[0]!.position };
  const upload = page
    .locator('.canvas-node-tools')
    .getByRole('button', { name: '上传资产', exact: true });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), upload.click()]);

  let expectViewportPreserved: (() => Promise<void>) | undefined;
  try {
    await chooser.setFiles(files);
    await expect
      .poll(() => fixture.uploads.find((entry) => entry.metadata.name === files[1].name)?.stages)
      .toEqual(['init', 'PUT', 'complete']);
    await expect
      .poll(() => fixture.uploads.find((entry) => entry.metadata.name === files[0].name)?.stages)
      .toEqual(['init', 'PUT']);
    const preview = page.locator('.canvas-upload-preview');
    await expect(preview).toContainText(files[0].name);
    await expect(page.locator('.react-flow__node')).toHaveCount(2);
    await expect.poll(() => fixture.canvas().nodes[1]?.data.label).toBe(files[1].name);
    expectViewportPreserved = await panDuringUpload(page, preview);
  } finally {
    releaseFirst.resolve();
  }

  await expect(page.locator('.react-flow__node')).toHaveCount(3);
  await expect
    .poll(() => fixture.canvas().nodes.map(({ data }) => [data.label, data.mode]))
    .toEqual([['参考资料验收节点', 'generate'], ...files.map(({ name }) => [name, 'source'])]);
  await expect(page.locator('.canvas-upload-preview')).toHaveCount(0);
  await expect(original).toBeAttached();
  expect(fixture.canvas().nodes[0]).toMatchObject({ id: nodeId, position: originalPosition });
  await expectViewportPreserved?.();
  expect(fixture.uploads.map(({ stages }) => stages)).toEqual([
    ['init', 'PUT', 'complete'],
    ['init', 'PUT', 'complete'],
  ]);
  await expectIsolation(fixture);
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`${viewport.width} 左栏单个文件取消后仍可用，确认后直接永久删除并保存`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize(viewport);
    const fixture = await installFixture(page, baseURL, 'share');
    await page.addInitScript(() =>
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
    );
    await page.goto(`/projects/${project.id}`);
    const success = page.locator(`.react-flow__node[data-id="${successNodeId}"]`);
    await expect(success).toBeAttached();
    if (viewport.width < 600) await page.getByRole('button', { name: '打开全部资源' }).click();
    const card = page.getByRole('checkbox', { name: `选择 ${successAsset.name}` });
    const open = page.getByRole('button', { name: `永久删除 ${successAsset.name}`, exact: true });
    const confirm = page.getByRole('dialog', { name: '永久删除资源', exact: true });
    const deletes = () => fixture.requests.filter(({ method }) => method === 'DELETE');
    for (const cancel of [true, false]) {
      if (viewport.width >= 600) await page.locator('.resource-panel').hover();
      await card.hover();
      await open.click();
      await expect(confirm).toContainText(successAsset.name);
      await expect(confirm).toContainText('删除后无法找回');
      if (cancel) {
        await confirm.getByRole('button', { name: /^取\s*消$/ }).click();
        await expect(confirm).toBeHidden();
        await expect(success).toBeAttached();
        expect(deletes()).toEqual([]);
      } else {
        await confirm.getByRole('button', { name: '永久删除', exact: true }).click();
      }
    }
    await expect(confirm).toBeHidden();
    await expect(card).toHaveCount(0);
    await expect(success).toHaveCount(0);
    await expect.poll(() => fixture.canvas().nodes.map((node) => node.id)).toEqual([nodeId]);
    expect(deletes().map(({ path }) => path)).toEqual([`/v1/assets/${successAsset.id}`]);
    await expectIsolation(fixture);
  });

  test(`${viewport.width} 永久删除资源同步移除当前结果节点并保存`, async ({ page, baseURL }) => {
    await page.setViewportSize(viewport);
    const fixture = await installFixture(page, baseURL, 'share');
    await page.addInitScript(() =>
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
    );
    await page.goto(`/projects/${project.id}`);
    const success = page.locator(`.react-flow__node[data-id="${successNodeId}"]`);
    await expect(success).toBeAttached();
    if (viewport.width < 600) await page.getByRole('button', { name: '打开全部资源' }).click();
    else await page.locator('.resource-panel').hover();
    await page.getByRole('checkbox', { name: `选择 ${successAsset.name}` }).check();
    const open = page.getByRole('button', { name: /永久删除所选（1）/ });
    await open.click();
    const confirm = page.getByRole('dialog', { name: '永久删除所选资源' });
    await expect(confirm).toContainText('画布节点及其连线也会移除');
    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();
    await expect(success).toBeAttached();
    await open.click();
    const submit = confirm.getByRole('button', { name: '永久删除 1 项' });
    await expect(submit).toBeInViewport();
    expect(
      await confirm.evaluate((element) => element.scrollWidth - element.clientWidth),
    ).toBeLessThanOrEqual(1);
    await submit.click();
    await expect(success).toHaveCount(0);
    await expect.poll(() => fixture.canvas().nodes.map((node) => node.id)).toEqual([nodeId]);
    expect(fixture.canvas().nodes[0].data.promptDocument?.blocks).toEqual([
      { type: 'text', text: promptText },
    ]);
    expect(
      fixture.requests
        .filter(({ method, path }) => method === 'POST' && !path.endsWith('/access-url'))
        .map(({ path }) => path),
    ).toEqual(['/v1/assets/batch-delete']);
    expect(fixture.errors).toEqual([]);
  });
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1366, height: 768 },
]) {
  test(`${viewport.width}x${viewport.height} 资源栏音频在非控件区与移动入口都能拖动`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize(viewport);
    const fixture = await installFixture(page, baseURL, 'audio');
    await page.goto(`/projects/${project.id}`);
    await page.locator('.resource-panel').hover();
    await page.getByRole('button', { name: `添加 ${audioAsset.name} 到画布`, exact: true }).click();
    const node = page.locator('.react-flow__node').filter({ has: page.locator('audio') });
    await expect(node).toHaveCount(1);
    await expect(node.locator('audio')).toHaveJSProperty('readyState', 4);
    await closeEditor(page);
    const point = await node.locator('.artifact-preview-audio-shell').evaluate((shell) => {
      const bounds = shell.getBoundingClientRect();
      for (let y = bounds.top + 10; y < bounds.bottom - 10; y += 10) {
        for (let x = bounds.left + 10; x < bounds.right - 10; x += 10) {
          if (document.elementFromPoint(x, y) === shell) return { x, y };
        }
      }
      throw new Error('音频预览没有非控件留白');
    });
    const hit = await page.evaluate(({ x, y }) => {
      const element = document.elementFromPoint(x, y);
      return {
        className: element?.className,
        nodragAncestor: element?.closest('.nodrag')?.className ?? null,
      };
    }, point);
    await test
      .info()
      .attach('audio-drag-hit', { body: JSON.stringify(hit), contentType: 'application/json' });
    await page.screenshot({
      path: test.info().outputPath('audio-drag-start.png'),
      animations: 'disabled',
    });
    await dragNode(page, node, point, { x: -90, y: 45 });
    await closeEditor(page);
    const player = node.locator('audio');
    const play = node.getByRole('button', { name: '播放音频' });
    await expect(play).toHaveClass(/nodrag/);
    const slider = node.getByRole('slider', { name: '音频播放进度' });
    await expect(slider).toHaveClass(/nodrag/);
    await expect(node.locator('.flow-asset-node')).toHaveCSS('border-top-width', '0px');
    await expect(node.locator('.flow-asset-node')).toHaveCSS('box-shadow', 'none');
    await expect(node.locator('.audio-waveform')).toHaveCSS('border-top-width', '1px');
    const bars = node.locator('.audio-waveform-shape path').first();
    await expect(bars).toBeAttached();
    const heights = (await bars.getAttribute('d'))!
      .split('M')
      .slice(1)
      .map((part) => Number(part.split('v')[1]));
    expect(heights).toHaveLength(64);
    expect(heights[0]).toBeLessThan(heights[20]!);
    expect(heights[20]).toBeLessThan(heights[40]!);
    expect(heights[63]).toBe(heights[0]);
    const beforePlayback = await node.boundingBox();
    await page.screenshot({
      path: test.info().outputPath('audio-controls-before-playback.png'),
      animations: 'disabled',
    });
    await play.click();
    await expect(player).toHaveJSProperty('paused', false);
    expect(await node.boundingBox()).toEqual(beforePlayback);
    await closeEditor(page);
    await node.getByRole('button', { name: '暂停音频' }).click();
    await expect(player).toHaveJSProperty('paused', true);
    await slider.click();
    await expect
      .poll(() => player.evaluate((el: HTMLAudioElement) => el.currentTime))
      .toBeCloseTo(5, 0);
    await slider.press('End');
    await expect(player).toHaveJSProperty('currentTime', 10);
    expect(await node.boundingBox()).toEqual(beforePlayback);
    await closeEditor(page);
    // 播放与定位不会选中节点；点击播放器留白选中后才展示移动手柄。
    await node.locator('.audio-waveform').click({ position: { x: 24, y: 12 } });
    await expect(node).toHaveClass(/selected/);
    const handle = node.getByRole('button', { name: '拖动移动节点', exact: true });
    await expect(handle).toBeVisible();
    const box = (await handle.boundingBox())!;
    await dragNode(
      page,
      node,
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      { x: 70, y: -35 },
    );
    await page.screenshot({
      path: test.info().outputPath('audio-drag-complete.png'),
      animations: 'disabled',
    });
    await expectIsolation(fixture);
  });

  test(`${viewport.width}x${viewport.height} 引用窗口两列且选用和上传不改正文，选区不搜索而 @ 可引用`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize(viewport);
    const fixture = await installFixture(page, baseURL, 'prompt');
    await page.addInitScript(() =>
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
    );
    await page.goto(`/projects/${project.id}`);
    const node = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
    await expect(node).toBeVisible();
    const originalSize = await node.evaluate((element) => ({
      width: (element as HTMLElement).offsetWidth,
      height: (element as HTMLElement).offsetHeight,
    }));
    const { editor, prompt } = await openEditor(page);
    await expect(node).toHaveClass(/selected/);
    await expect(node.locator('.flow-asset-node')).toHaveCSS(
      'border-top-color',
      'rgba(0, 0, 0, 0)',
    );
    const border = await node.locator('.flow-asset-node').evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        widths: [
          style.borderTopWidth,
          style.borderRightWidth,
          style.borderBottomWidth,
          style.borderLeftWidth,
        ],
        colors: [
          style.borderTopColor,
          style.borderRightColor,
          style.borderBottomColor,
          style.borderLeftColor,
        ],
      };
    });
    expect(border.widths).toEqual(['1px', '1px', '1px', '1px']);
    expect(border.colors).toEqual(Array(4).fill('rgba(0, 0, 0, 0)'));
    expect(
      await node.evaluate((element) => ({
        width: (element as HTMLElement).offsetWidth,
        height: (element as HTMLElement).offsetHeight,
      })),
    ).toEqual(originalSize);
    expect(await readPrompt(prompt)).toBe(promptText);
    let chooserCount = 0;
    page.on('filechooser', () => {
      chooserCount += 1;
    });
    await editor.getByRole('button', { name: '上传引用资源', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '选择参考资料', exact: true });
    await expect(dialog).toBeVisible();
    const grid = dialog.getByRole('list', { name: '项目参考资料', exact: true });
    await expect(grid).toBeVisible();
    const cards = grid.locator('li');
    await expect(cards).toHaveCount(6);
    const boxes = await cards.evaluateAll((elements) =>
      elements.slice(0, 4).map((element) => {
        const r = element.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      }),
    );
    expect(boxes[0]!.y).toBeCloseTo(boxes[1]!.y, 1);
    expect(boxes[0]!.x).toBeLessThan(boxes[1]!.x);
    expect(boxes[2]!.y).toBeCloseTo(boxes[3]!.y, 1);
    expect(boxes[2]!.y).toBeGreaterThan(boxes[0]!.y);
    expect(boxes[2]!.x).toBeCloseTo(boxes[0]!.x, 1);
    await expect(dialog.getByRole('button', { name: '上传本地文件', exact: true })).toBeVisible();
    expect(chooserCount).toBe(0);
    expect(fixture.uploads).toHaveLength(0);
    await page.screenshot({
      path: test.info().outputPath('reference-dialog-two-columns.png'),
      animations: 'disabled',
    });
    await dialog
      .getByRole('button', { name: `添加参考资料 ${images[0]!.name} v2`, exact: true })
      .click();
    await expect
      .poll(() => fixture.canvas().nodes[0]!.data.resourceRefs)
      .toContainEqual(
        expect.objectContaining({ assetId: images[0]!.id, assetVersion: 2, attached: true }),
      );
    expect(await readPrompt(prompt)).toBe(promptText);
    expect(fixture.canvas().nodes[0]!.data.promptDocument).toEqual(
      initialCanvas('prompt').nodes[0]!.data.promptDocument,
    );
    if (await dialog.isVisible()) await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await editor.getByRole('button', { name: '上传引用资源', exact: true }).click();
    await expect(dialog).toBeVisible();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      dialog.getByRole('button', { name: '上传本地文件', exact: true }).click(),
    ]);
    await chooser.setFiles(localReference);
    await expect
      .poll(() => fixture.uploads.map((upload) => upload.stages))
      .toEqual([['init', 'PUT', 'complete']]);
    await expect
      .poll(() => fixture.canvas().nodes[0]!.data.resourceRefs)
      .toContainEqual(
        expect.objectContaining({
          assetId: fixture.uploads[0]!.asset!.id,
          assetVersion: 1,
          attached: true,
        }),
      );
    if (await dialog.isVisible()) await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    expect(chooserCount).toBe(1);
    expect(await readPrompt(prompt)).toBe(promptText);
    expect(fixture.canvas().nodes[0]!.data.promptDocument).toEqual(
      initialCanvas('prompt').nodes[0]!.data.promptDocument,
    );
    await expect(editor.getByRole('article', { name: /^参考资源 1：项目参考图1/ })).toBeVisible();
    await expect(
      editor.getByRole('article', { name: /^参考资源 2：local-reference/ }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath('reference-pool-preserves-prompt.png'),
      animations: 'disabled',
    });
    const textPoint = await prompt.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        x: bounds.left + parseFloat(style.paddingLeft) + 2,
        y: bounds.top + parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2,
      };
    });
    await page.mouse.move(textPoint.x, textPoint.y);
    await page.mouse.down();
    await page.mouse.move(textPoint.x + 120, textPoint.y, { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(() =>
        prompt.evaluate((element) =>
          element instanceof HTMLTextAreaElement
            ? element.selectionEnd - element.selectionStart
            : (document.getSelection()?.toString().length ?? 0),
        ),
      )
      .toBeGreaterThan(0);
    await expect(page.getByRole('searchbox', { name: '搜索资源', exact: true })).toBeHidden();
    await page.keyboard.press('Control+c');
    expect(await readPrompt(prompt)).toBe(promptText);
    await page.screenshot({
      path: test.info().outputPath('text-selection-without-search.png'),
      animations: 'disabled',
    });
    await prompt.focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.insertText('@');
    await expect(page.getByRole('searchbox', { name: '搜索资源', exact: true })).toBeVisible();
    await page.getByRole('option').filter({ hasText: '项目参考图1' }).click();
    await expect
      .poll(() => fixture.canvas().nodes[0]!.data.promptDocument?.blocks)
      .toContainEqual(
        expect.objectContaining({ type: 'mention', assetId: images[0]!.id, assetVersion: 2 }),
      );
    await page.screenshot({
      path: test.info().outputPath('explicit-at-reference.png'),
      animations: 'disabled',
    });
    expect(
      await node.evaluate((element) => ({
        width: (element as HTMLElement).offsetWidth,
        height: (element as HTMLElement).offsetHeight,
      })),
    ).toEqual(originalSize);
    await expectIsolation(fixture);
  });

  test(`${viewport.width}x${viewport.height} 成功产物浮栏显式无密码分享并冻结回显版本，未成功无入口`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize(viewport);
    const fixture = await installFixture(page, baseURL, 'share');
    await page.addInitScript(() =>
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done'),
    );
    await page.goto(`/projects/${project.id}`);
    const success = page.locator(`.react-flow__node[data-id="${successNodeId}"]`);
    await expect(success).toBeVisible();
    await expect(success.locator('img')).toBeVisible();
    await success.click({ position: { x: 40, y: 40 } });
    const controls = success.getByRole('group', { name: '节点操作：成功产物', exact: true });
    const share = controls.getByRole('button', { name: '分享当前版本', exact: true });
    await expect(share).toBeVisible();
    await expect(page.getByLabel('分享查看密码', { exact: true })).toHaveCount(0);
    expect(fixture.requests.filter(({ path }) => path.endsWith('/share'))).toHaveLength(0);
    const nodeSize = await success.boundingBox();
    await page.screenshot({
      path: test.info().outputPath('successful-node-share-toolbar.png'),
      animations: 'disabled',
    });
    await share.click();
    const sharePanel = page.getByRole('group', { name: '资源分享链接', exact: true });
    await expect(sharePanel).toBeVisible();
    await expect(page.getByRole('textbox', { name: '分享链接', exact: true })).toHaveValue(
      /\/share#token=synthetic-node-share\.signature$/,
    );
    expect(fixture.requests.filter(({ path }) => path.endsWith('/share'))).toEqual([
      { method: 'POST', path: `/v1/assets/${successAsset.id}/share`, body: { version: 3 } },
    ]);
    await expect(page.getByLabel('分享查看密码', { exact: true })).toHaveCount(0);
    const panelBounds = (await sharePanel.boundingBox())!;
    expect(panelBounds.x).toBeGreaterThanOrEqual(0);
    expect(panelBounds.y).toBeGreaterThanOrEqual(0);
    expect(panelBounds.x + panelBounds.width).toBeLessThanOrEqual(viewport.width);
    expect(panelBounds.y + panelBounds.height).toBeLessThanOrEqual(viewport.height);
    expect(await success.boundingBox()).toEqual(nodeSize);
    await page.screenshot({
      path: test.info().outputPath('node-share-fixed-version.png'),
      animations: 'disabled',
    });
    await page.getByRole('button', { name: '关闭分享面板', exact: true }).click();
    await expect(sharePanel).toBeHidden();
    await share.click();
    await expect(sharePanel).toBeVisible();
    expect(fixture.requests.filter(({ path }) => path.endsWith('/share'))).toHaveLength(1);
    await page.getByRole('button', { name: '关闭分享面板', exact: true }).click();
    const empty = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
    await empty.getByRole('button', { name: '重命名：参考资料验收节点', exact: true }).focus();
    await expect(
      empty.getByRole('group', { name: '节点操作：参考资料验收节点', exact: true }),
    ).toBeVisible();
    await expect(empty.getByRole('button', { name: '分享当前版本', exact: true })).toHaveCount(0);
    await expectIsolation(fixture);
  });
}
