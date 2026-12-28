import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
  canvasDocumentSchema,
  type MediaType,
  type RunRecord,
  type VideoMode,
} from '@multimodal-canvas/domain';
import { openNodeMedia } from './node-media.helpers';

/** 每个用例只使用本文件的内存项目，所有业务网络均由路由拦截。 */
const project = {
  id: 'node-parameter-submission-browser',
  name: '生成参数隔离回归',
  createdAt: '2026-09-29T00:00:00.000Z',
  updatedAt: '2026-09-29T00:00:00.000Z',
};
/** 仅测试字段身份，不包含真实凭据或可访问外部服务的密钥。 */
const credentialId = 'synthetic-parameter-credential';
/** 可独立恢复旧参数并选择媒体类型；未给出目录质量枚举时不展示原生质量控件。 */
type ParameterScenario = {
  mediaType?: MediaType;
  modelAlias?: string;
  parameters: Record<string, unknown>;
  inferenceStrength?: string;
  nativeQuality?: boolean;
  emptyCanvas?: boolean;
  capabilities?: Record<string, unknown>;
  videoMode?: VideoMode;
  /** 保留旧无 videoMode 画布的文字 content 连线，目标节点不填写正文。 */
  legacyTextContent?: boolean;
  /** 合同冒烟附带固定版本的合成本地素材，不使用真实项目资源。 */
  referenceImage?: boolean;
  referenceAudio?: boolean;
  referenceVideo?: boolean;
  videoSourceNode?: boolean;
  completionImageTarget?: boolean;
  additionalModels?: {
    id: string;
    name: string;
    capabilities?: Record<string, unknown>;
  }[];
};

test.use({ serviceWorkers: 'block' });

/** 返回合成 JSON；终态任务仅用于断言请求体，绝不请求 Provider。 */
async function json(route: Route, body: unknown, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

/**
 * 启动隔离画布、目录和一次性提交记录；不认识的网络请求立即阻断并纳入错误断言。
 * @returns 当前内存画布、原始 POST 参数和控制台错误，供刷新及零请求校验。
 */
async function installFixture(
  page: Page,
  baseURL: string | undefined,
  scenario: ParameterScenario,
) {
  if (!baseURL) throw new Error('缺少隔离浏览器地址');
  const webUrl = new URL(baseURL);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(webUrl.hostname) ||
    !webUrl.port ||
    webUrl.port === '8080'
  )
    throw new Error('参数回归只允许独立本地 Web 端口，禁止使用真实 8080 项目');
  const origin = webUrl.origin;
  const mediaType = scenario.mediaType ?? 'image';
  const modelAlias = scenario.modelAlias ?? 'gpt-image-2.5-sunburst';
  const frameRoles =
    scenario.videoMode === 'first_frame'
      ? ['firstFrame']
      : scenario.videoMode === 'first_last_frame'
        ? ['firstFrame', 'lastFrame']
        : [];
  const hasReferenceAsset = Boolean(
    scenario.videoSourceNode ||
    scenario.referenceImage ||
    scenario.referenceAudio ||
    scenario.referenceVideo ||
    frameRoles.length,
  );
  const video = scenario.referenceVideo || scenario.videoSourceNode;
  const referenceType = scenario.referenceAudio ? 'audio' : video ? 'video' : 'image';
  const referenceLabel = scenario.referenceAudio ? '参考音频' : video ? '参考视频' : '参考图';
  const referenceMimeType = scenario.referenceAudio
    ? 'audio/wav'
    : video
      ? 'video/mp4'
      : 'image/jpeg';
  const referenceId = `fixture-${referenceType}`;
  const user = {
    id: 'parameter-user',
    email: 'parameter@example.test',
    role: 'user',
    createdAt: project.createdAt,
  };
  const errors: string[] = [];
  const submissions: Record<string, unknown>[] = [];
  const patches: Record<string, unknown>[] = [];
  const runs = new Map<string, RunRecord>();
  let canvas = canvasDocumentSchema.parse({
    revision: 1,
    nodes: scenario.emptyCanvas
      ? []
      : [
          {
            id: 'parameter-node',
            type: mediaType,
            position: { x: 380, y: 220 },
            width: 320,
            height: 180,
            data: {
              label: '参数验收节点',
              mediaType,
              mode: 'generate',
              enabled: true,
              modelAlias,
              credentialId,
              prompt: scenario.legacyTextContent ? '' : 'Create a scene with soft light.',
              parameters: scenario.parameters,
              ...(scenario.inferenceStrength
                ? { inferenceStrength: scenario.inferenceStrength }
                : {}),
              ...(mediaType === 'video' && !scenario.legacyTextContent
                ? { videoMode: scenario.videoMode ?? 'text_to_video' }
                : {}),
              ...(scenario.referenceImage || scenario.referenceAudio || scenario.referenceVideo
                ? {
                    promptDocument: {
                      version: 1,
                      blocks: [
                        { type: 'text', text: 'Create a scene with soft light.' },
                        {
                          type: 'mention',
                          mentionId: 'fixture-reference',
                          assetId: referenceId,
                          assetVersion: 3,
                          label: referenceLabel,
                          mediaType: referenceType,
                          inline: true,
                        },
                      ],
                    },
                  }
                : {}),
            },
          },
          ...(scenario.videoSourceNode
            ? [
                {
                  id: 'video-source',
                  type: 'video',
                  position: { x: 20, y: 220 },
                  width: 240,
                  height: 180,
                  data: {
                    label: referenceLabel,
                    mediaType: 'video',
                    mode: 'source',
                    enabled: true,
                    assetId: referenceId,
                    mimeType: referenceMimeType,
                    contentUrl: `/v1/assets/${referenceId}/versions/3/content`,
                  },
                },
              ]
            : []),
          ...(scenario.completionImageTarget
            ? [
                {
                  id: 'completion-image-target',
                  type: 'image',
                  position: { x: 20, y: 220 },
                  width: 240,
                  height: 180,
                  data: {
                    label: '末帧空图片节点',
                    mediaType: 'image',
                    mode: 'generate',
                    enabled: true,
                  },
                },
              ]
            : []),
          ...frameRoles.map((role, index) => ({
            id: `fixture-${role}`,
            type: 'image',
            position: { x: 20, y: 130 + index * 250 },
            width: 240,
            height: 180,
            data: {
              label: role === 'firstFrame' ? '首帧素材' : '尾帧素材',
              mediaType: 'image',
              mode: 'source',
              enabled: true,
              assetId: 'fixture-image',
              mimeType: 'image/jpeg',
              contentUrl: '/v1/assets/fixture-image/versions/3/content',
            },
          })),
          ...(scenario.legacyTextContent
            ? [
                {
                  id: 'fixture-text-content',
                  type: 'text',
                  position: { x: 20, y: 220 },
                  width: 240,
                  height: 180,
                  data: {
                    label: '历史文字来源',
                    mediaType: 'text',
                    mode: 'source',
                    enabled: true,
                    assetId: 'fixture-text',
                    mimeType: 'text/plain',
                    contentUrl: '/v1/assets/fixture-text/versions/3/content',
                  },
                },
              ]
            : []),
        ],
    edges: [
      ...frameRoles.map((role, order) => ({
        id: `fixture-edge-${role}`,
        sourceNodeId: `fixture-${role}`,
        sourceHandle: 'output:image',
        targetNodeId: 'parameter-node',
        targetHandle: `input:${role}`,
        order,
      })),
      ...(scenario.legacyTextContent
        ? [
            {
              id: 'fixture-edge-text-content',
              sourceNodeId: 'fixture-text-content',
              sourceHandle: 'output:text',
              targetNodeId: 'parameter-node',
              targetHandle: 'input:content',
              order: 0,
            },
          ]
        : []),
    ],
  });
  const referenceAssets = [
    ...(hasReferenceAsset
      ? [
          {
            id: referenceId,
            name: referenceLabel,
            mediaType: referenceType,
            mimeType: referenceMimeType,
            latestVersion: 3,
            sizeBytes: 1,
            status: 'ready',
            tags: [],
            contentUrl: `/v1/assets/${referenceId}/versions/3/content`,
            ...(scenario.referenceAudio || scenario.referenceVideo
              ? { metadata: { durationSeconds: 3 } }
              : {}),
          },
        ]
      : []),
    ...(scenario.legacyTextContent
      ? [
          {
            id: 'fixture-text',
            name: '历史文字来源',
            mediaType: 'text',
            mimeType: 'text/plain',
            latestVersion: 3,
            sizeBytes: 28,
            status: 'ready',
            tags: [],
            contentUrl: '/v1/assets/fixture-text/versions/3/content',
          },
        ]
      : []),
  ];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.addInitScript((user) => {
    localStorage.setItem('multimodal-canvas:auth-session', JSON.stringify({ user }));
  }, user);
  await page.context().routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url());
    // 只模拟 Vite 的连接确认，不连接 WebSocket 服务或转发业务消息。
    if (url.host === webUrl.host && url.pathname === '/' && url.searchParams.has('token')) {
      socket.send(JSON.stringify({ type: 'connected' }));
      return;
    }
    errors.push(`已阻断未声明 WebSocket：${url.origin}${url.pathname}`);
    socket.close({ code: 1008, reason: 'Only the isolated Vite handshake is allowed' });
  });
  await page.context().route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (!path.startsWith('/v1/')) {
      if (
        url.origin === origin &&
        method === 'GET' &&
        !['fetch', 'xhr', 'eventsource'].includes(request.resourceType()) &&
        (path === `/projects/${project.id}` ||
          /^\/(?:@vite\/|@id\/|@fs\/|@react-refresh$|src\/|node_modules\/|assets\/|brand\/|favicon\.)/.test(
            path,
          ))
      )
        return route.continue();
      errors.push(`已阻断未声明网络请求：${method} ${url.origin}${path}`);
      return route.abort('blockedbyclient');
    }
    if (method === 'GET' && path === '/v1/auth/me')
      return json(route, { user, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    if (
      (method === 'GET' && path === '/v1/account/newapi') ||
      (method === 'POST' && path === '/v1/account/newapi/sync')
    )
      return json(route, {
        account: {
          issuer: 'https://newapi.example.test',
          externalUserId: user.id,
          status: 'active',
          groups: [{ group: 'synthetic', credentialId, status: 'ready' }],
          links: {},
        },
      });
    if (method === 'GET' && path === '/v1/projects') return json(route, { projects: [project] });
    if (method === 'GET' && path === `/v1/projects/${project.id}`) return json(route, { project });
    if (path === `/v1/projects/${project.id}/canvas` && (method === 'GET' || method === 'PATCH')) {
      if (method === 'PATCH') {
        patches.push(request.postDataJSON());
        canvas = canvasDocumentSchema.parse({
          ...request.postDataJSON(),
          revision: canvas.revision + 1,
        });
      }
      return json(route, { canvas });
    }
    if (method === 'GET' && path === `/v1/projects/${project.id}/events`)
      return route.fulfill({ contentType: 'text/event-stream', body: ': ready\n\n' });
    if (method === 'GET' && path === `/v1/projects/${project.id}/runs`)
      return json(route, { runs: [...runs.values()] });
    if (method === 'GET' && path === `/v1/projects/${project.id}/models/defaults`)
      return json(route, { defaults: {}, resolvedDefaults: {} });
    if (method === 'GET' && path === '/v1/settings/ai')
      return json(route, { settings: { defaultModels: {} } });
    if (method === 'GET' && path === '/v1/prompt-skills') return json(route, { skills: [] });
    if (method === 'GET' && path === '/v1/assets') return json(route, { assets: referenceAssets });
    if (
      scenario.legacyTextContent &&
      method === 'POST' &&
      path === '/v1/assets/fixture-text/access-url'
    )
      return json(route, { url: origin + '/v1/assets/fixture-text/versions/3/content' });
    if (
      scenario.legacyTextContent &&
      method === 'GET' &&
      path === '/v1/assets/fixture-text/versions/3/content'
    )
      return route.fulfill({
        contentType: 'text/plain',
        body: 'A boat crosses a quiet lake.',
      });
    if (video && method === 'GET' && path === '/v1/assets/fixture-video/derivatives/poster') {
      if (url.searchParams.get('version') !== '3') errors.push('视频封面版本不匹配');
      return route.fulfill({
        contentType: 'image/jpeg',
        body: readFileSync(new URL('../public/demo/field-study-poster.jpg', import.meta.url)),
      });
    }
    if (
      scenario.videoSourceNode &&
      method === 'GET' &&
      path === '/v1/assets/fixture-video/versions/3/content'
    ) {
      const body = readFileSync(new URL('../public/demo/field-study.mp4', import.meta.url));
      const offset = Number(request.headers().range?.match(/^bytes=(\d+)-/)?.[1] ?? 0);
      return route.fulfill({
        status: 206,
        contentType: 'video/mp4',
        body: body.subarray(offset),
        headers: {
          'accept-ranges': 'bytes',
          'cache-control': 'private, no-store',
          'content-range': `bytes ${offset}-${body.length - 1}/${body.length}`,
        },
      });
    }
    if (hasReferenceAsset && method === 'POST' && path === `/v1/assets/${referenceId}/access-url`)
      return json(route, { url: origin + `/v1/assets/${referenceId}/versions/3/content` });
    if (
      hasReferenceAsset &&
      method === 'GET' &&
      (path === `/v1/assets/${referenceId}/versions/3/content` ||
        path === `/v1/assets/${referenceId}/versions/3/derivatives/thumbnail`)
    )
      return route.fulfill({
        contentType: path.endsWith('/thumbnail') ? 'image/jpeg' : referenceMimeType,
        body: path.endsWith('/thumbnail')
          ? readFileSync(new URL('../public/demo/field-study-poster.jpg', import.meta.url))
          : scenario.referenceAudio
            ? Buffer.from(
                'RIFF$\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\0\0\0\0',
                'binary',
              )
            : readFileSync(
                new URL(
                  scenario.referenceVideo
                    ? '../public/demo/field-study.mp4'
                    : '../public/demo/field-study-poster.jpg',
                  import.meta.url,
                ),
              ),
      });
    if (method === 'GET' && path === '/v1/models')
      return json(route, {
        models: [
          {
            id: modelAlias,
            name: '参数验收模型',
            mediaTypes: [mediaType],
            credentialId,
            group: 'synthetic',
            availability: 'available',
            capabilities: {
              ...(scenario.nativeQuality
                ? { quality: ['low', 'medium', 'high', 'xhigh', 'max', 'auto'] }
                : {}),
              ...(mediaType === 'audio' ? { voices: ['custom-voice'] } : {}),
              ...(mediaType === 'text' ? { reasoning_effort: ['low', 'high'] } : {}),
              ...scenario.capabilities,
            },
          },
          ...(scenario.additionalModels ?? []).map((model) => ({
            ...model,
            mediaTypes: [mediaType],
            credentialId,
            group: 'synthetic',
            availability: 'available',
          })),
        ],
      });
    const targetNode = canvas.nodes.find((node) => path === `/v1/nodes/${node.id}/runs`);
    if (method === 'POST' && targetNode) {
      const submittedModel = targetNode.data.modelAlias;
      if (!submittedModel) {
        errors.push('未选择模型的合成节点不得提交生成');
        return route.abort('blockedbyclient');
      }
      const body = request.postDataJSON() as Record<string, unknown>;
      submissions.push(body);
      const timestamp = new Date().toISOString();
      const run: RunRecord = {
        id: 'parameter-run-' + submissions.length,
        projectId: project.id,
        targetNodeId: targetNode.id,
        status: 'succeeded',
        progress: 100,
        attempt: 1,
        provider: 'newapi',
        modelAlias: submittedModel,
        createdAt: timestamp,
        updatedAt: timestamp,
        snapshot: {
          projectId: project.id,
          canvasRevision: canvas.revision,
          targetNodeId: targetNode.id,
          modelAlias: submittedModel,
          parameters: body.parameters as Record<string, unknown>,
          submittedAt: timestamp,
          nodes: canvas.nodes,
          edges: canvas.edges,
          inputs: [],
        },
      };
      runs.set(run.id, run);
      return json(route, { run }, 202);
    }
    if (method === 'GET' && /^\/v1\/runs\/parameter-run-\d+$/.test(path)) {
      const run = runs.get(path.split('/').at(-1)!);
      if (run) return json(route, { run });
    }
    errors.push(`未声明的合成接口：${method} ${path}`);
    return route.abort('blockedbyclient');
  });
  const catalogLoaded = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/v1/models',
  );
  await page.goto(`/projects/${project.id}`);
  await catalogLoaded;
  if (scenario.emptyCanvas)
    await expect(page.getByRole('button', { name: '新建视频生成节点', exact: true })).toBeEnabled();
  else if (!scenario.videoSourceNode) await selectNode(page);
  return { errors, submissions, patches, canvas: () => structuredClone(canvas) };
}

/** 等待画布完成定位再点击节点，避免入场缩放动画造成命中漂移。 */
async function selectNode(page: Page, nodeId = 'parameter-node') {
  const node = page.locator(`.react-flow__node[data-id="${nodeId}"]`);
  await expect(node).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() =>
      page
        .locator('.react-flow__viewport')
        .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a),
    )
    .toBeCloseTo(1.1, 3);
  const box = (await node.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator('.quick-editor-overlay')).toBeVisible();
}

/** 参数页与 Select 均使用真实 portal；按可访问名称操作，不使用 DOM 修改。 */
async function openParameters(page: Page) {
  await page.getByRole('button', { name: '媒体参数', exact: true }).click();
  await expect(page.getByRole('region', { name: '生成参数' })).toBeVisible();
}

/** 选择一个明确的字段选项，保持父参数页开启。 */
async function choose(page: Page, label: string, option: RegExp) {
  await page.getByRole('combobox', { name: new RegExp('^' + label + '：') }).click();
  await page.getByRole('option', { name: option }).click();
}

function aspectRatioButton(page: Page, label: '图片比例' | '视频比例', name: string) {
  return page
    .getByRole('region', { name: '生成参数', exact: true })
    .getByRole('group', { name: label, exact: true })
    .getByRole('button', { name, exact: true });
}

/** 直接在参数卡中选择比例，保持参数卡开启。 */
async function chooseAspectRatio(page: Page, label: '图片比例' | '视频比例', name: string) {
  const button = aspectRatioButton(page, label, name);
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('region', { name: '生成参数', exact: true })).toBeVisible();
  await expect(page.getByRole('listbox', { name: `${label}选项`, exact: true })).toHaveCount(0);
}

function imageResolutionGroup(page: Page) {
  return page
    .getByRole('region', { name: '生成参数', exact: true })
    .getByRole('group', { name: '图片分辨率', exact: true });
}

async function chooseImageResolution(page: Page, tier: '1K' | '2K' | '4K') {
  const button = imageResolutionGroup(page).getByRole('button', { name: tier, exact: true });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('请求尺寸')).toHaveText(tier);
}

function parameterGroup(page: Page, name: string) {
  return page
    .getByRole('region', { name: '生成参数', exact: true })
    .getByRole('group', { name, exact: true });
}

function parameterButton(page: Page, group: string, name: string) {
  return parameterGroup(page, group).getByRole('button', { name, exact: true });
}

async function chooseParameterButton(page: Page, group: string, name: string) {
  const button = parameterButton(page, group, name);
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
}

/** 校验参数面板内的固定滑轨合同，读取控件时不触发保存。 */
async function readDuration(page: Page) {
  const card = parameterGroup(page, '视频时长');
  const output = card.locator('output');
  const input = card.getByRole('spinbutton', { name: '自定义时长（秒）', exact: true });
  const slider = card.getByRole('slider', { name: '视频时长（秒）', exact: true });
  await expect(card).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeInViewport({ ratio: 1 });
  await expect(slider).toHaveClass(/ant-slider-handle/);
  await expect(slider).toHaveAttribute('aria-valuemin', '5');
  await expect(slider).toHaveAttribute('aria-valuemax', '45');
  await expect(slider).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(slider).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      slider.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        return (
          document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2) ===
          element
        );
      }),
    )
    .toBe(true);
  return { output, input, card, slider };
}

/** 从 Slider 手柄拖至轨道内侧，返回实际产生的整数秒数；不注入 value 或事件。 */
async function dragDuration(page: Page, slider: Locator) {
  const before = Number(await slider.getAttribute('aria-valuenow'));
  const bounds = await slider.boundingBox();
  const rail = await slider.locator('..').locator('.ant-slider-rail').boundingBox();
  if (!bounds || !rail) throw new Error('视频时长滑块没有可拖动的屏幕区域');
  const trackLeft = rail.x;
  const trackWidth = rail.width;
  const centerY = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + bounds.width / 2, centerY);
  await page.mouse.down();
  try {
    await page.mouse.move(trackLeft + trackWidth * 0.5, centerY, { steps: 16 });
  } finally {
    await page.mouse.up();
  }
  const seconds = Number(await slider.getAttribute('aria-valuenow'));
  expect(Number.isSafeInteger(seconds)).toBe(true);
  expect(seconds).toBeGreaterThan(5);
  expect(seconds).toBeLessThan(30);
  expect(seconds).not.toBe(before);
  return seconds;
}

test.describe('节点参数保存回显', () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  test.describe.configure({ timeout: 90_000 });

  for (const presentation of ['快捷', '完整'] as const) {
    test(`${presentation}图片历史像素比例与三档分辨率连续选择后保存刷新提交`, async ({
      page,
      baseURL,
    }, testInfo) => {
      const fixture = await installFixture(page, baseURL, {
        parameters: { size: '1024x1024', quality: 'high', seed: 0 },
      });
      const node = page.locator('.react-flow__node[data-id="parameter-node"]');
      const initialBounds = (await node.boundingBox())!;
      if (presentation === '完整')
        await page.getByRole('button', { name: '打开完整编辑器' }).click();
      await openParameters(page);

      for (const [ratio, size] of [
        ['1:1', '1024x1024'],
        ['16:9', '1024x576'],
        ['9:16', '576x1024'],
        ['4:3', '1024x768'],
        ['3:4', '768x1024'],
        ['3:2', '1024x688'],
        ['2:3', '688x1024'],
        ['21:9', '1024x432'],
      ]) {
        await chooseAspectRatio(page, '图片比例', ratio!);
        await expect
          .poll(() => fixture.canvas().nodes[0]!.data.parameters)
          .toEqual({ size, quality: 'high', seed: 0 });
        await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toHaveAttribute(
          'title',
          `分辨率：1K · 比例：${ratio}`,
        );
      }
      await expect(imageResolutionGroup(page).getByRole('button')).toHaveText(['1K', '2K', '4K']);
      for (const tier of ['2K', '1K', '4K'] as const) {
        await chooseImageResolution(page, tier);
        await expect(aspectRatioButton(page, '图片比例', '21:9')).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        await expect
          .poll(() => fixture.canvas().nodes[0]!.data.parameters)
          .toStrictEqual({
            size: tier,
            aspectRatio: '21:9',
            quality: 'high',
            seed: 0,
          });
      }
      await page.screenshot({
        path: testInfo.outputPath(`image-ratio-${presentation}.png`),
        animations: 'disabled',
      });
      const updatedBounds = (await node.boundingBox())!;
      expect(updatedBounds.width).toBeCloseTo(initialBounds.width, 2);
      expect(updatedBounds.height).toBeCloseTo(initialBounds.height, 2);
      await page.reload();
      await selectNode(page);
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toHaveAttribute(
        'title',
        '分辨率：4K · 比例：21:9',
      );
      await openParameters(page);
      await expect(aspectRatioButton(page, '图片比例', '21:9')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(
        imageResolutionGroup(page).getByRole('button', { name: '4K', exact: true }),
      ).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByLabel('请求尺寸')).toHaveText('4K');
      expect(fixture.submissions).toHaveLength(0);
      await page.getByRole('button', { name: '媒体参数', exact: true }).click();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        size: '4K',
        aspectRatio: '21:9',
        quality: 'high',
        seed: 0,
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });
  }

  test('视频完成后直接选动作，指定填充目标保存刷新并在切换动作后清除', async ({
    page,
    baseURL,
  }) => {
    const parameters = { resolution: '720p', aspectRatio: '16:9', duration: 10 };
    const fixture = await installFixture(page, baseURL, {
      mediaType: 'video',
      modelAlias: 'wan3.0-video',
      videoMode: 'omni_reference',
      parameters,
      completionImageTarget: true,
    });
    await openParameters(page);
    const panel = page.getByRole('region', { name: '生成参数', exact: true });
    const actions = panel.getByRole('group', { name: '完成后', exact: true });
    const target = panel.getByRole('group', { name: '填充目标', exact: true });
    const unspecified = target.getByRole('button', { name: '未指定', exact: true });
    const imageTarget = target.getByRole('button', { name: '末帧空图片节点', exact: true });
    const videoData = () =>
      fixture.canvas().nodes.find((node) => node.id === 'parameter-node')!.data;
    const action = (name: string) => actions.getByRole('button', { name, exact: true });
    const fillTarget = action('填入指定空节点');
    await expect(actions.getByRole('button')).toHaveText([
      '不提取末帧',
      '预览末帧',
      '创建末帧图片',
      '追加图片节点',
      '填入指定空节点',
    ]);
    await expect(action('不提取末帧')).toHaveAttribute('aria-pressed', 'true');
    await expect(target).toHaveCount(0);
    expect(fixture.patches).toHaveLength(0);

    const preview = action('预览末帧');
    await preview.press('Enter');
    await expect(preview).toBeFocused();
    await expect(preview).toHaveAttribute('aria-pressed', 'true');
    await expect(panel).toBeVisible();
    await expect(page.getByRole('listbox', { name: '完成后选项', exact: true })).toHaveCount(0);
    await expect(target).toHaveCount(0);
    await expect.poll(() => videoData().completionAction).toBe('preview_final_frame');

    await fillTarget.click();
    await expect(fillTarget).toHaveAttribute('aria-pressed', 'true');
    await expect(preview).toHaveAttribute('aria-pressed', 'false');
    await expect(unspecified).toHaveAttribute('aria-pressed', 'true');
    await expect(imageTarget).toHaveAttribute('aria-pressed', 'false');
    await imageTarget.click();
    await expect(imageTarget).toHaveAttribute('aria-pressed', 'true');
    await expect(unspecified).toHaveAttribute('aria-pressed', 'false');
    await expect(panel).toBeVisible();
    await expect.poll(videoData).toMatchObject({
      completionAction: 'fill_designated_image_node',
      completionTargetNodeId: 'completion-image-target',
    });

    await page.reload();
    await selectNode(page);
    await openParameters(page);
    await expect(fillTarget).toHaveAttribute('aria-pressed', 'true');
    await expect(imageTarget).toHaveAttribute('aria-pressed', 'true');

    const append = action('追加图片节点');
    await append.click();
    await expect(append).toHaveAttribute('aria-pressed', 'true');
    await expect(fillTarget).toHaveAttribute('aria-pressed', 'false');
    await expect(panel).toBeVisible();
    await expect(target).toHaveCount(0);
    await expect.poll(() => videoData().completionAction).toBe('append_image_node');
    expect(videoData()).not.toHaveProperty('completionTargetNodeId');

    await fillTarget.click();
    await expect(unspecified).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => videoData().completionAction).toBe('fill_designated_image_node');
    expect(videoData()).not.toHaveProperty('completionTargetNodeId');
    expect(videoData().parameters).toStrictEqual(parameters);
    expect(fixture.submissions).toHaveLength(0);
    expect(fixture.errors).toEqual([]);
  });

  test('视频素材编号语法按钮保存手动选择，刷新回显，恢复自动时清除覆盖', async ({
    page,
    baseURL,
  }) => {
    const parameters = { resolution: '720p', aspectRatio: '16:9', duration: 10 };
    const fixture = await installFixture(page, baseURL, {
      mediaType: 'video',
      modelAlias: 'mt-h3',
      referenceImage: true,
      parameters,
    });
    const data = () => fixture.canvas().nodes[0]!.data;
    const panel = page.getByRole('region', { name: '生成参数', exact: true });
    const group = panel.getByRole('group', { name: '素材编号语法', exact: true });
    const automatic = group.getByRole('button', { name: '自动（H3：<Picture 1>）', exact: true });
    const seedance = group.getByRole('button', { name: 'Seedance：图片1', exact: true });
    await openParameters(page);
    await expect(automatic).toHaveAttribute('aria-pressed', 'true');
    await expect(seedance).toHaveAttribute('aria-pressed', 'false');
    expect(fixture.patches).toHaveLength(0);

    await seedance.click();
    await expect(seedance).toHaveAttribute('aria-pressed', 'true');
    await expect(automatic).toHaveAttribute('aria-pressed', 'false');
    await expect(panel).toBeVisible();
    await expect.poll(() => data().videoReferenceSyntax).toBe('seedance');

    await page.reload();
    await selectNode(page);
    await openParameters(page);
    await expect(seedance).toHaveAttribute('aria-pressed', 'true');
    await automatic.click();
    await expect(automatic).toHaveAttribute('aria-pressed', 'true');
    await expect(seedance).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(data).not.toHaveProperty('videoReferenceSyntax');

    await page.reload();
    await selectNode(page);
    await openParameters(page);
    await expect(automatic).toHaveAttribute('aria-pressed', 'true');
    expect(data().parameters).toStrictEqual(parameters);
    expect(fixture.submissions).toHaveLength(0);
    expect(fixture.errors).toEqual([]);
  });

  for (const alias of ['video_resolution', 'videoResolution']) {
    test(`视频 ${alias} 与字符串自动时长打开刷新不改原值`, async ({ page, baseURL }) => {
      const parameters = { [alias]: '1080p', aspect_ratio: '21:9', seconds: '-1', seed: 0 };
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'video',
        modelAlias: 'parameter-video-fixture',
        parameters,
      });
      for (const refresh of [false, true]) {
        if (refresh) {
          await page.reload();
          await selectNode(page);
        }
        await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toHaveAttribute(
          'title',
          /清晰度：1080p · 比例：21:9 · 时长：自动/i,
        );
        await openParameters(page);
        await expect(aspectRatioButton(page, '视频比例', '21:9')).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        await expect(parameterButton(page, '视频清晰度', '1080p')).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        await expect(parameterGroup(page, '视频时长').locator('output')).toHaveText('自动');
        await page.getByRole('button', { name: '媒体参数', exact: true }).click();
      }
      expect(fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
      expect(fixture.patches).toHaveLength(0);
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        ...parameters,
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });
  }

  test('视频零时长摘要与控件保持一致，刷新不改写参数', async ({ page, baseURL }, testInfo) => {
    const parameters = { durationSeconds: 0, resolution: '720p', aspect_ratio: '21:9' };
    const fixture = await installFixture(page, baseURL, {
      mediaType: 'video',
      modelAlias: 'parameter-video-fixture',
      parameters,
    });
    for (const refresh of [false, true]) {
      if (refresh) {
        await page.reload();
        await selectNode(page);
      }
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toHaveAttribute(
        'title',
        '清晰度：720p · 比例：21:9 · 时长：0s',
      );
      await openParameters(page);
      await expect(parameterGroup(page, '视频时长').locator('output')).toHaveText('0 秒');
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: '媒体参数', exact: true }).click();
    }
    expect(fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
    expect(fixture.patches).toHaveLength(0);
    expect(fixture.submissions).toHaveLength(0);
    expect(fixture.errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('zero-video-duration.png') });
  });

  test('音频全部格式与零语速选择后保存刷新提交', async ({ page, baseURL }) => {
    const fixture = await installFixture(page, baseURL, {
      mediaType: 'audio',
      modelAlias: 'parameter-audio-fixture',
      parameters: { voice: 'custom-voice', speed: 1.25 },
    });
    await openParameters(page);
    for (const format of ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm']) {
      await chooseParameterButton(page, '音频格式', format.toUpperCase());
      await expect
        .poll(() => fixture.canvas().nodes[0]!.data.parameters?.response_format)
        .toBe(format);
    }
    await chooseParameterButton(page, '音频格式', '未设置');
    await expect
      .poll(() => fixture.canvas().nodes[0]!.data.parameters)
      .not.toHaveProperty('response_format');
    await chooseParameterButton(page, '音频格式', 'PCM');
    await page.getByRole('spinbutton', { name: '语速', exact: true }).fill('0');
    await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters?.speed).toBe(0);
    await page.getByRole('button', { name: '媒体参数', exact: true }).click();
    await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toHaveAttribute(
      'title',
      '音色：custom-voice · 格式：PCM · 语速：0x',
    );
    await page.reload();
    await selectNode(page);
    await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toHaveAttribute(
      'title',
      '音色：custom-voice · 格式：PCM · 语速：0x',
    );
    await openParameters(page);
    await expect(parameterButton(page, '音频格式', 'PCM')).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '媒体参数', exact: true }).click();
    await page.getByRole('button', { name: '生成', exact: true }).click();
    await expect.poll(() => fixture.submissions.length).toBe(1);
    expect(fixture.submissions[0]!.parameters).toEqual({
      voice: 'custom-voice',
      response_format: 'pcm',
      speed: 0,
      prompt: 'Create a scene with soft light.',
    });
    expect(fixture.errors).toEqual([]);
  });

  test('文字全部推理强度选择后保存刷新提交', async ({ page, baseURL }) => {
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const fixture = await installFixture(page, baseURL, {
      mediaType: 'text',
      modelAlias: 'parameter-text-fixture',
      parameters: { seed: 0 },
      capabilities: { reasoning_effort: efforts },
    });
    await expect(page.getByRole('combobox', { name: '推理强度：未设置' })).toBeVisible();
    for (const [index, effort] of efforts.entries()) {
      const label = ['轻度', '中', '高', '极高', '最高', 'Ultra'][index]!;
      await choose(page, '推理强度', new RegExp(`^${label}(?:\\s|$)`, 'i'));
      await expect.poll(() => fixture.canvas().nodes[0]!.data.inferenceStrength).toBe(effort);
    }
    await page.reload();
    await selectNode(page);
    await expect(page.getByRole('combobox', { name: /^推理强度：ultra$/i })).toBeVisible();
    expect(fixture.submissions).toHaveLength(0);
    await page.getByRole('button', { name: '生成', exact: true }).click();
    await expect.poll(() => fixture.submissions.length).toBe(1);
    expect(fixture.submissions[0]!.parameters).toEqual({
      seed: 0,
      inferenceStrength: 'ultra',
      prompt: 'Create a scene with soft light.',
    });
    expect(fixture.errors).toEqual([]);
  });

  for (const alias of ['inferenceStrength', 'reasoning_effort']) {
    test(`文字 ${alias} 显示已存值，重新选择只保存一份推理强度`, async ({ page, baseURL }) => {
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'text',
        modelAlias: 'parameter-text-fixture',
        parameters: { [alias]: 'low', seed: 0 },
      });
      await expect(page.getByRole('combobox', { name: '推理强度：轻度' })).toBeVisible();
      expect(fixture.patches).toHaveLength(0);
      await choose(page, '推理强度', /^高(?:\s|$)/);
      await expect.poll(() => fixture.canvas().nodes[0]!.data.inferenceStrength).toBe('high');
      expect(fixture.canvas().nodes[0]!.data.parameters).toEqual({ seed: 0 });
      await page.reload();
      await selectNode(page);
      await expect(page.getByRole('combobox', { name: '推理强度：高' })).toBeVisible();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        seed: 0,
        inferenceStrength: 'high',
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });
  }

  test('图片未知清晰度与比例打开刷新及修改质量不改写尺寸', async ({ page, baseURL }) => {
    const fixture = await installFixture(page, baseURL, {
      parameters: { resolution: '8k', aspect_ratio: 'panorama', seed: 0 },
      capabilities: { quality: ['high'] },
    });
    await openParameters(page);
    await expect(aspectRatioButton(page, '图片比例', 'panorama')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(imageResolutionGroup(page).getByText('其他', { exact: true })).toBeVisible();
    await expect(imageResolutionGroup(page).locator('button[aria-pressed="true"]')).toHaveCount(0);
    expect(fixture.patches).toHaveLength(0);
    await expect(parameterButton(page, '生成质量', '未设置')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await chooseParameterButton(page, '生成质量', 'HIGH');
    const parameters = { resolution: '8k', aspect_ratio: 'panorama', seed: 0, quality: 'high' };
    await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
    await chooseParameterButton(page, '生成质量', '未设置');
    await expect
      .poll(() => fixture.canvas().nodes[0]!.data.parameters)
      .toStrictEqual({
        resolution: '8k',
        aspect_ratio: 'panorama',
        seed: 0,
      });
    await chooseParameterButton(page, '生成质量', 'HIGH');
    await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters).toStrictEqual(parameters);
    await page.reload();
    await selectNode(page);
    await openParameters(page);
    await expect(aspectRatioButton(page, '图片比例', 'panorama')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(imageResolutionGroup(page).getByText('其他', { exact: true })).toBeVisible();
    await expect(imageResolutionGroup(page).locator('button[aria-pressed="true"]')).toHaveCount(0);
    await expect(parameterButton(page, '生成质量', 'HIGH')).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '媒体参数', exact: true }).click();
    await page.getByRole('button', { name: '生成', exact: true }).click();
    await expect.poll(() => fixture.submissions.length).toBe(1);
    expect(fixture.submissions[0]!.parameters).toEqual({
      ...parameters,
      prompt: 'Create a scene with soft light.',
    });
    expect(fixture.errors).toEqual([]);
  });
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1366, height: 768 },
]) {
  test.describe(`Yuan ${viewport.width}×${viewport.height} 参数与全能参考`, () => {
    test.use({ viewport });
    test.describe.configure({ timeout: 60_000 });

    for (const scenario of [
      {
        modelAlias: 'Yuan-Seedance-2.5-Official',
        referenceImage: true,
        referenceType: 'image',
        resolution: '1080p',
        ratio: '9:16',
      },
      {
        modelAlias: 'Yuan-Seedance-2.5-LJ-Full',
        referenceVideo: true,
        referenceType: 'video',
        resolution: '720p',
        ratio: 'auto',
      },
      {
        modelAlias: 'Yuan-Seedance-2.5-YS-Full',
        referenceAudio: true,
        referenceType: 'audio',
        resolution: '720p',
        ratio: '16:9',
      },
    ] as const) {
      test(`${scenario.modelAlias} 全能参考保存和提交固定版本的${scenario.referenceType}素材`, async ({
        page,
        baseURL,
      }, testInfo) => {
        const fixture = await installFixture(page, baseURL, {
          ...scenario,
          mediaType: 'video',
          videoMode: 'text_to_video',
          parameters: { seconds: 7.25, size: '720p', ratio: '16:9', quality: 'high' },
          capabilities: {
            resolution: ['2k'],
            duration: [60],
            ...(scenario.ratio === 'auto' ? { aspectRatios: ['auto'] } : {}),
            mentionMediaTypes: ['image', 'video', 'audio'],
          },
        });
        const node = page.locator('.react-flow__node[data-id="parameter-node"]');
        const originalBounds = (await node.boundingBox())!;
        expect(fixture.canvas().nodes[0]!.data.videoMode).toBe('text_to_video');
        expect(fixture.patches).toHaveLength(0);
        expect(fixture.submissions).toHaveLength(0);
        await page.getByRole('button', { name: '切换到全能参考', exact: true }).click();
        await expect.poll(() => fixture.canvas().nodes[0]!.data.videoMode).toBe('omni_reference');
        await openParameters(page);
        const { slider, card, output } = await readDuration(page);
        await expect(output).toHaveText('7.25 秒');
        await expect(card.getByRole('button', { name: '自动时长', exact: true })).toBeEnabled();
        await slider.press('Home');
        for (let step = 5; step < 8; step += 1) await slider.press('ArrowRight');
        await expect(slider).toHaveAttribute('aria-valuenow', '8');
        await chooseParameterButton(page, '视频清晰度', scenario.resolution);
        await chooseAspectRatio(page, '视频比例', scenario.ratio);
        const parameters = {
          duration: 8,
          resolution: scenario.resolution,
          aspectRatio: scenario.ratio,
          size: '720p',
          quality: 'high',
        };
        await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
        await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
        const bounds = (await node.boundingBox())!;
        expect(bounds.width).toBeCloseTo(originalBounds.width, 2);
        expect(bounds.height).toBeCloseTo(originalBounds.height, 2);
        await page.screenshot({
          path: testInfo.outputPath(`yuan-${scenario.referenceType}-parameters.png`),
          animations: 'disabled',
        });
        await page.reload();
        await selectNode(page);
        await openParameters(page);
        await expect(output).toHaveText('8 秒');
        await expect(parameterButton(page, '视频清晰度', scenario.resolution)).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        await expect(aspectRatioButton(page, '视频比例', scenario.ratio)).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        expect(fixture.canvas().nodes[0]!.data.videoMode).toBe('omni_reference');
        expect(fixture.submissions).toHaveLength(0);
        await page.getByRole('button', { name: '媒体参数', exact: true }).click();
        await page.getByRole('button', { name: '生成', exact: true }).click();
        await expect.poll(() => fixture.submissions.length).toBe(1);
        expect(fixture.submissions[0]).toMatchObject({
          modelAlias: scenario.modelAlias,
          credentialId,
          parameters: { ...parameters, prompt: 'Create a scene with soft light.' },
        });
        expect(fixture.submissions[0]!.promptDocument).toMatchObject({
          blocks: expect.arrayContaining([
            expect.objectContaining({
              type: 'mention',
              assetId: `fixture-${scenario.referenceType}`,
              assetVersion: 3,
              mediaType: scenario.referenceType,
            }),
          ]),
        });
        expect(fixture.errors).toEqual([]);
      });
    }

    for (const scenario of [
      { modelAlias: 'Yuan-Seedance-2.0-HD', seconds: 10 },
      { modelAlias: 'Yuan-Seedance-2.5-YL1', seconds: 30 },
    ]) {
      test(`${scenario.modelAlias} 保留历史秒数，直接输入新时长后刷新并提交`, async ({
        page,
        baseURL,
      }, testInfo) => {
        const fixture = await installFixture(page, baseURL, {
          mediaType: 'video',
          modelAlias: scenario.modelAlias,
          parameters: { resolution: '720p', aspectRatio: '16:9', seconds: 7 },
        });
        await openParameters(page);
        const { input, slider } = await readDuration(page);
        await expect(input).toHaveValue('7');
        await expect(slider).toHaveAttribute('aria-valuenow', '7');
        await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
        expect(fixture.patches).toHaveLength(0);
        await input.fill(String(scenario.seconds));
        await expect(slider).toHaveAttribute('aria-valuenow', String(scenario.seconds));
        const parameters = { resolution: '720p', aspectRatio: '16:9', duration: scenario.seconds };
        await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
        await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
        await page.screenshot({
          path: testInfo.outputPath('yuan-inline-duration.png'),
          animations: 'disabled',
        });
        await page.reload();
        await selectNode(page);
        await openParameters(page);
        await expect(input).toHaveValue(String(scenario.seconds));
        expect(fixture.submissions).toHaveLength(0);
        await page.getByRole('button', { name: '媒体参数', exact: true }).click();
        await page.getByRole('button', { name: '生成', exact: true }).click();
        await expect.poll(() => fixture.submissions.length).toBe(1);
        expect(fixture.submissions[0]).toMatchObject({
          modelAlias: scenario.modelAlias,
          credentialId,
          parameters: { ...parameters, prompt: 'Create a scene with soft light.' },
        });
        expect(fixture.errors).toEqual([]);
      });
    }
  });
}

for (const viewport of [
  { width: 1920, height: 1080 },
  { width: 1366, height: 768 },
]) {
  test.describe(viewport.width + '×' + viewport.height + ' 桌面参数', () => {
    test.use({ viewport });
    test.describe.configure({ timeout: 60_000 });

    for (const presentation of ['快捷', '完整'] as const) {
      test(`${presentation}编辑器显示历史像素档位，改比例后保存官方 size 并保持刷新`, async ({
        page,
        baseURL,
      }, testInfo) => {
        const fixture = await installFixture(page, baseURL, {
          parameters: { size: '3840x1648' },
        });
        const node = page.locator('.react-flow__node[data-id="parameter-node"]');
        const initialBounds = (await node.boundingBox())!;
        if (presentation === '完整')
          await page.getByRole('button', { name: '打开完整编辑器' }).click();
        await openParameters(page);
        await expect(page.getByLabel('请求尺寸')).toHaveText('4K');
        await expect(
          imageResolutionGroup(page).getByRole('button', { name: '4K', exact: true }),
        ).toHaveAttribute('aria-pressed', 'true');
        expect(fixture.patches).toHaveLength(0);
        expect(fixture.submissions).toHaveLength(0);
        await expect(aspectRatioButton(page, '图片比例', '21:9')).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        await chooseAspectRatio(page, '图片比例', '9:16');
        await expect(page.getByLabel('请求尺寸')).toHaveText('4K');
        await expect
          .poll(() => fixture.canvas().nodes[0]!.data.parameters)
          .toEqual({ size: '2160x3840' });
        const updatedBounds = (await node.boundingBox())!;
        expect(updatedBounds.width).toBeCloseTo(initialBounds.width, 2);
        expect(updatedBounds.height).toBeCloseTo(initialBounds.height, 2);
        await page.screenshot({
          path: testInfo.outputPath('request-pixels.png'),
          animations: 'disabled',
        });
        await page.getByRole('button', { name: '媒体参数', exact: true }).click();
        await page.getByRole('button', { name: '生成', exact: true }).click();
        await expect.poll(() => fixture.submissions.length).toBe(1);
        expect(fixture.submissions[0]).toMatchObject({
          modelAlias: 'gpt-image-2.5-sunburst',
          credentialId,
          parameters: {
            size: '2160x3840',
            prompt: 'Create a scene with soft light.',
          },
        });
        expect(fixture.submissions[0]!.parameters).not.toHaveProperty('quality');
        expect(fixture.submissions[0]!.parameters).not.toHaveProperty('resolution');
        expect(fixture.submissions[0]!.parameters).not.toHaveProperty('aspectRatio');
        await page.reload();
        await selectNode(page);
        await openParameters(page);
        await expect(page.getByLabel('请求尺寸')).toHaveText('4K');
        await expect(
          imageResolutionGroup(page).getByRole('button', { name: '4K', exact: true }),
        ).toHaveAttribute('aria-pressed', 'true');
        await expect(aspectRatioButton(page, '图片比例', '9:16')).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        expect(fixture.submissions).toHaveLength(1);
        expect(fixture.errors).toEqual([]);
      });
    }

    test('旧 K 档画布保持原值，新生成提交只使用明确 size', async ({ page, baseURL }) => {
      const parameters = { resolution: '4k', aspectRatio: '9:16', quality: 'high' };
      const fixture = await installFixture(page, baseURL, { parameters, nativeQuality: true });
      await openParameters(page);
      await expect(
        imageResolutionGroup(page).getByRole('button', { name: '4K', exact: true }),
      ).toHaveAttribute('aria-pressed', 'true');
      expect(fixture.patches).toHaveLength(0);
      await page.getByRole('button', { name: '媒体参数', exact: true }).click();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        size: '2160x3840',
        quality: 'high',
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
      expect(fixture.errors).toEqual([]);
    });

    test('无法换算像素的历史比例不静默改写，用户改比例后才可生成', async ({
      page,
      baseURL,
    }, testInfo) => {
      const parameters = { quality: '4k', aspectRatio: '1:10000' };
      const fixture = await installFixture(page, baseURL, { parameters });
      await openParameters(page);
      await expect(page.getByText(/比例过于极端/)).toBeVisible();
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeDisabled();
      expect(fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
      expect(fixture.patches).toHaveLength(0);
      expect(fixture.submissions).toHaveLength(0);
      await page.screenshot({
        path: testInfo.outputPath('unsupported-image-parameters.png'),
        animations: 'disabled',
      });
      await chooseAspectRatio(page, '图片比例', '21:9');
      await expect(page.getByLabel('请求尺寸')).toHaveText('4K');
      await expect
        .poll(() => fixture.canvas().nodes[0]!.data.parameters)
        .toStrictEqual({ size: '3840x1648' });
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
      expect(fixture.errors).toEqual([]);
    });

    test('分辨率档位清除旧像素别名，真实质量保持独立且目录 max 原值提交', async ({
      page,
      baseURL,
    }) => {
      const fixture = await installFixture(page, baseURL, {
        parameters: {
          size: '1024x1024',
          image_size: '1024x1024',
          quality: 'high',
          aspectRatio: '1:1',
        },
        nativeQuality: true,
      });
      await openParameters(page);
      await chooseImageResolution(page, '2K');
      await expect
        .poll(() => fixture.canvas().nodes[0]!.data.parameters)
        .toStrictEqual({
          size: '2K',
          aspectRatio: '1:1',
          quality: 'high',
        });
      await chooseAspectRatio(page, '图片比例', '9:16');
      await chooseImageResolution(page, '4K');
      await chooseParameterButton(page, '生成质量', 'MAX');
      await expect
        .poll(() => fixture.canvas().nodes[0]!.data.parameters)
        .toStrictEqual({
          size: '4K',
          aspectRatio: '9:16',
          quality: 'max',
        });
      await page.getByRole('button', { name: '媒体参数', exact: true }).click();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        size: '4K',
        aspectRatio: '9:16',
        quality: 'max',
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });

    test('音频自定义旧音色保持可见，改成支持音色后格式和小数语速原值提交', async ({
      page,
      baseURL,
    }) => {
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'audio',
        modelAlias: 'test-tts',
        parameters: { voice: 'custom-voice', response_format: 'wav', speed: 1.25 },
      });
      await openParameters(page);
      await expect(page.getByRole('textbox', { name: '音色', exact: true })).toHaveValue(
        'custom-voice',
      );
      await expect(page.getByText(/当前接口不支持此音色/)).toBeVisible();
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeDisabled();
      expect(fixture.submissions).toHaveLength(0);
      expect(fixture.patches).toHaveLength(0);
      await page.getByRole('textbox', { name: '音色', exact: true }).fill('alloy');
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: '媒体参数', exact: true }).click();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        voice: 'alloy',
        response_format: 'wav',
        speed: 1.25,
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });

    test('文字节点显示未设置的推理强度不在提交时补 high', async ({ page, baseURL }) => {
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'text',
        modelAlias: 'text-model',
        parameters: {},
      });
      await expect(page.getByRole('combobox', { name: '推理强度：未设置' })).toBeVisible();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });

    for (const presentation of ['快捷', '完整'] as const) {
      test(`${presentation}时长滑块真实拖拽、键盘和 5/45 秒边界保存刷新提交`, async ({
        page,
        baseURL,
      }, testInfo) => {
        const fixture = await installFixture(page, baseURL, {
          mediaType: 'video',
          modelAlias: 'wan3.0-video',
          parameters: { resolution: '720p', aspectRatio: '16:9', duration: 10 },
        });
        if (presentation === '完整')
          await page.getByRole('button', { name: '打开完整编辑器' }).click();
        await openParameters(page);
        const { output, card, slider } = await readDuration(page);
        await expect(output).toHaveText('10 秒');
        await expect(slider).toHaveAttribute('aria-valuenow', '10');
        await expect(slider).toHaveAttribute('aria-invalid', 'false');
        expect(fixture.patches).toHaveLength(0);
        await page.screenshot({
          path: testInfo.outputPath('video-duration-slider.png'),
          animations: 'disabled',
        });

        const draggedSeconds = await dragDuration(page, slider);
        await expect
          .poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration)
          .toBe(draggedSeconds);
        await expect(output).toHaveText(`${draggedSeconds} 秒`);
        await slider.press('Home');
        await expect(slider).toHaveAttribute('aria-valuenow', '5');
        await slider.press('ArrowRight');
        await expect(slider).toHaveAttribute('aria-valuenow', '6');
        await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration).toBe(6);

        for (const seconds of [5, 45]) {
          await slider.press(seconds === 5 ? 'Home' : 'End');
          await slider.press(seconds === 5 ? 'ArrowLeft' : 'ArrowRight');
          await expect(slider).toHaveAttribute('aria-valuenow', String(seconds));
          await expect(output).toHaveText(`${seconds} 秒`);
          await expect
            .poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration)
            .toBe(seconds);
          await slider.press('Escape');
          await expect(card).toBeHidden();
          await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
          await expect(page.getByRole('region', { name: '生成参数' })).toBeHidden();
          if (presentation === '完整')
            await expect(page.locator('.node-quick-editor-dialog')).toBeVisible();
          await page.getByRole('button', { name: '生成', exact: true }).click();
          await expect.poll(() => fixture.submissions.length).toBe(seconds === 5 ? 1 : 2);
          expect(fixture.submissions.at(-1)).toMatchObject({
            modelAlias: 'wan3.0-video',
            credentialId,
            parameters: { resolution: '720p', aspectRatio: '16:9', duration: seconds },
          });
          expect(fixture.submissions.at(-1)!.parameters).not.toHaveProperty('quality');
          await openParameters(page);
          await readDuration(page);
        }

        await page.reload();
        await selectNode(page);
        await openParameters(page);
        await readDuration(page);
        await expect(slider).toHaveAttribute('aria-valuenow', '45');
        await expect(output).toHaveText('45 秒');
        expect(fixture.submissions).toHaveLength(2);
        expect(fixture.errors).toEqual([]);
      });
    }

    test('MiniMax 时长保存刷新后，零秒草稿阻止提交，键盘修正后可生成', async ({
      page,
      baseURL,
    }, testInfo) => {
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'video',
        modelAlias: 'MiniMax-H3',
        parameters: { resolution: '768p', aspectRatio: '16:9', duration: 10 },
      });
      await openParameters(page);
      const { output, input, slider } = await readDuration(page);
      await slider.press('End');
      await expect(slider).toHaveAttribute('aria-valuenow', '45');
      await expect(output).toHaveText('45 秒');
      await expect(slider).toHaveAttribute('aria-invalid', 'false');
      await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration).toBe(45);
      expect(fixture.submissions).toHaveLength(0);

      await page.reload();
      await selectNode(page);
      await openParameters(page);
      await readDuration(page);
      await expect(slider).toHaveAttribute('aria-valuenow', '45');
      await expect(input).toHaveValue('45');
      await input.fill('0');
      await expect(input).toHaveAttribute('aria-invalid', 'true');
      await expect(slider).toHaveAttribute('aria-invalid', 'true');
      await expect(slider).toHaveAccessibleDescription(/视频时长必须为正数秒/);
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeDisabled();
      expect(fixture.canvas().nodes[0]!.data.parameters?.duration).toBe(45);
      await page.screenshot({
        path: testInfo.outputPath('video-duration-invalid-draft.png'),
        animations: 'disabled',
      });
      expect(fixture.submissions).toHaveLength(0);
      await slider.press('Home');
      for (let step = 0; step < 10; step++) await slider.press('ArrowRight');
      await expect(slider).toHaveAttribute('aria-valuenow', '15');
      await expect(slider).toHaveAttribute('aria-invalid', 'false');
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
      await slider.press('Escape');
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        resolution: '768p',
        aspectRatio: '16:9',
        duration: 15,
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });

    for (const duration of [undefined, 2, 4]) {
      test(`历史${duration === undefined ? '缺省' : duration + ' 秒'}只显示参考起点，打开刷新提交不写成 10 或 5`, async ({
        page,
        baseURL,
      }, testInfo) => {
        const parameters = {
          resolution: '720p',
          aspectRatio: '16:9',
          ...(duration === undefined ? {} : { duration }),
        };
        const fixture = await installFixture(page, baseURL, {
          mediaType: 'video',
          modelAlias: 'wan3.0-video',
          parameters,
        });
        const label = duration === undefined ? '未设置' : `${duration} 秒`;
        const reference = duration === undefined ? '10' : '5';
        await openParameters(page);
        const { output, card, slider } = await readDuration(page);
        await expect(output).toHaveText(`${label}`);
        await expect(slider).toHaveAttribute('aria-valuenow', reference);
        await expect(slider).toHaveAttribute(
          'aria-valuetext',
          `${label}，滑块参考起点 ${reference} 秒`,
        );
        await expect(slider).toHaveAttribute('aria-invalid', 'false');
        await expect(slider).toHaveAccessibleDescription(
          duration === undefined ? /未设置.*拖动后才保存/ : /保留原值.*拖动后才修改/,
        );
        expect(fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
        expect(fixture.patches).toHaveLength(0);
        expect(fixture.submissions).toHaveLength(0);
        await page.screenshot({
          path: testInfo.outputPath(`video-duration-historical-${duration ?? 'unset'}.png`),
          animations: 'disabled',
        });
        await slider.press('Escape');
        await expect(card).toBeHidden();
        await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();

        await page.reload();
        await selectNode(page);
        await openParameters(page);
        await readDuration(page);
        await expect(output).toHaveText(`${label}`);
        await expect(slider).toHaveAttribute('aria-valuenow', reference);
        expect(fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
        expect(fixture.patches).toHaveLength(0);
        await slider.press('Escape');
        await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
        await page.getByRole('button', { name: '生成', exact: true }).click();
        await expect.poll(() => fixture.submissions.length).toBe(1);
        expect(fixture.submissions[0]!.parameters).toEqual({
          ...parameters,
          prompt: 'Create a scene with soft light.',
        });
        expect(fixture.errors).toEqual([]);
      });
    }

    test('历史 -1 刷新提交仍为自动，独立自动按钮与滑块可显式切换固定秒数', async ({
      page,
      baseURL,
    }) => {
      const parameters = { resolution: '720p', aspectRatio: '16:9', duration: -1 };
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'video',
        modelAlias: 'wan3.0-video',
        parameters,
      });
      await openParameters(page);
      const { output, card, slider } = await readDuration(page);
      const automatic = card.getByRole('button', { name: '自动时长', exact: true });
      await expect(output).toHaveText('自动');
      await expect(slider).toHaveAttribute('aria-valuenow', '10');
      await expect(slider).toHaveAttribute('aria-valuetext', '自动，滑块参考起点 10 秒');
      await expect(slider).toHaveAccessibleDescription(/当前为自动时长.*拖动后改用固定秒数/);
      await expect(automatic).toHaveAttribute('aria-pressed', 'true');
      expect(fixture.canvas().nodes[0]!.data.parameters).toEqual(parameters);
      expect(fixture.patches).toHaveLength(0);
      await page.reload();
      await selectNode(page);
      expect(fixture.patches).toHaveLength(0);
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        ...parameters,
        prompt: 'Create a scene with soft light.',
      });

      await openParameters(page);
      await readDuration(page);
      await slider.press('Home');
      await slider.press('ArrowRight');
      await expect(slider).toHaveAttribute('aria-valuenow', '6');
      await expect(automatic).toHaveAttribute('aria-pressed', 'false');
      await expect(output).toHaveText('6 秒');
      await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration).toBe(6);
      await automatic.click();
      await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration).toBe(-1);
      await expect(output).toHaveText('自动');
      await readDuration(page);
      await expect(automatic).toHaveAttribute('aria-pressed', 'true');
      await slider.press('Home');
      await slider.press('ArrowRight');
      await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration).toBe(6);
      await slider.press('Escape');
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(2);
      expect(fixture.submissions[1]!.parameters).toEqual({
        ...parameters,
        duration: 6,
        prompt: 'Create a scene with soft light.',
      });
      await page.reload();
      await selectNode(page);
      await openParameters(page);
      await readDuration(page);
      await expect(slider).toHaveAttribute('aria-valuenow', '6');
      await expect(automatic).toHaveAttribute('aria-pressed', 'false');
      expect(fixture.errors).toEqual([]);
    });

    test('清除时长显式删除保存值，刷新与提交不得重新填入默认 10', async ({ page, baseURL }) => {
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'video',
        modelAlias: 'wan3.0-video',
        parameters: { resolution: '720p', aspectRatio: '16:9', duration: 10 },
      });
      await openParameters(page);
      const { output, card, slider } = await readDuration(page);
      expect(fixture.patches).toHaveLength(0);
      await card.getByRole('button', { name: '清除时长', exact: true }).click();
      await expect(output).toHaveText('未设置');
      await expect
        .poll(() => fixture.canvas().nodes[0]!.data.parameters)
        .toEqual({
          resolution: '720p',
          aspectRatio: '16:9',
        });
      const savedPatches = fixture.patches.length;
      expect(savedPatches).toBeGreaterThan(0);
      await page.reload();
      await selectNode(page);
      await openParameters(page);
      await readDuration(page);
      await expect(slider).toHaveAttribute('aria-valuenow', '10');
      await expect(slider).toHaveAttribute('aria-valuetext', '未设置，滑块参考起点 10 秒');
      await expect(card.getByRole('button', { name: '清除时长', exact: true })).toBeDisabled();
      expect(fixture.patches).toHaveLength(savedPatches);
      expect(fixture.canvas().nodes[0]!.data.parameters).not.toHaveProperty('duration');
      await slider.press('Escape');
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        resolution: '720p',
        aspectRatio: '16:9',
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });

    for (const directory of [
      { id: 'supported', label: '目录支持 10', durations: [5, 10, 30] },
      {
        id: 'restricted',
        label: '目录仅支持 4/8/12',
        durations: [4, 8, 12],
      },
      {
        id: 'empty',
        label: '目录时长枚举为空',
        durations: [],
      },
    ]) {
      for (const operation of ['新建', '明确切换模型'] as const) {
        test(`${operation}在${directory.label}时仍保存数字 10，刷新后按原值提交`, async ({
          page,
          baseURL,
        }, testInfo) => {
          const targetModel = `isolated-${directory.id}-video`;
          const capabilities = {
            resolutions: ['720p'],
            aspectRatios: ['16:9'],
            durations: directory.durations,
          };
          const fixture = await installFixture(page, baseURL, {
            mediaType: 'video',
            modelAlias: operation === '新建' ? targetModel : 'isolated-previous-video',
            parameters: operation === '新建' ? {} : { resolution: '720p', aspectRatio: '16:9' },
            emptyCanvas: operation === '新建',
            capabilities,
            additionalModels:
              operation === '新建'
                ? []
                : [
                    {
                      id: targetModel,
                      name: '切换时长验收模型',
                      capabilities,
                    },
                  ],
          });
          if (operation === '新建') {
            expect(fixture.canvas().nodes).toHaveLength(0);
            await page.getByRole('button', { name: '新建视频生成节点', exact: true }).click();
            await expect.poll(() => fixture.canvas().nodes.length).toBe(1);
          } else {
            expect(fixture.canvas().nodes[0]!.data.parameters).not.toHaveProperty('duration');
            expect(fixture.patches).toHaveLength(0);
            await choose(page, '模型', /^切换时长验收模型(?:\s|$)/);
          }
          await expect
            .poll(() => fixture.canvas().nodes[0]!.data.parameters)
            .toEqual({
              resolution: '720p',
              aspectRatio: '16:9',
              duration: 10,
            });
          await expect.poll(() => fixture.canvas().nodes[0]!.data.modelAlias).toBe(targetModel);
          await page
            .getByRole('textbox', { name: '提示词', exact: true })
            .fill('Create a scene with soft light.');
          await expect
            .poll(() => fixture.canvas().nodes[0]!.data.prompt)
            .toBe('Create a scene with soft light.');
          const savedNode = fixture.canvas().nodes[0]!;
          const savedPatches = fixture.patches.length;
          expect(savedPatches).toBeGreaterThan(0);
          expect(typeof savedNode.data.parameters!.duration).toBe('number');
          await openParameters(page);
          const { output, slider } = await readDuration(page);
          await expect(output).toHaveText('10 秒');
          await expect(slider).toHaveAttribute('aria-valuenow', '10');
          await expect(slider).toHaveAttribute('aria-invalid', 'false');
          expect(fixture.submissions).toHaveLength(0);

          await page.reload();
          await selectNode(page, savedNode.id);
          await openParameters(page);
          await readDuration(page);
          await expect(output).toHaveText('10 秒');
          await expect(slider).toHaveAttribute('aria-valuenow', '10');
          await expect(slider).toHaveAttribute('aria-invalid', 'false');
          expect(fixture.canvas().nodes[0]!.data.parameters).toEqual(savedNode.data.parameters);
          expect(fixture.patches).toHaveLength(savedPatches);
          await page.screenshot({
            path: testInfo.outputPath(
              `video-duration-default-${operation === '新建' ? 'new' : 'switch'}-${directory.id}.png`,
            ),
            animations: 'disabled',
          });
          await slider.press('Escape');
          await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
          await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
          await page.getByRole('button', { name: '生成', exact: true }).click();
          await expect.poll(() => fixture.submissions.length).toBe(1);
          expect(fixture.submissions[0]).toMatchObject({ modelAlias: targetModel, credentialId });
          expect(fixture.submissions[0]!.parameters).toEqual({
            resolution: '720p',
            aspectRatio: '16:9',
            duration: 10,
            prompt: 'Create a scene with soft light.',
          });
          expect(fixture.errors).toEqual([]);
        });
      }
    }

    test('历史视频编辑打开和刷新保留自动时长与比例，切到全能参考后可手动设置时长', async ({
      page,
      baseURL,
    }, testInfo) => {
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'video',
        modelAlias: 'seedance-2-0-official',
        videoMode: 'video_edit',
        parameters: { resolution: '720p', aspectRatio: 'adaptive', duration: -1 },
      });
      await expect(page.getByRole('group', { name: '生成模式' })).toContainText('视频编辑');
      expect(fixture.patches).toHaveLength(0);
      await expect
        .poll(() => fixture.canvas().nodes[0]!.data)
        .toMatchObject({
          videoMode: 'video_edit',
          parameters: { duration: -1, aspectRatio: 'adaptive' },
        });
      const savedPatches = fixture.patches.length;
      await openParameters(page);
      const { output, card, slider } = await readDuration(page);
      await expect(output).toHaveText('自动');
      await expect(slider).toHaveAttribute('aria-valuenow', '10');
      await expect(slider).toHaveAttribute('aria-valuetext', '自动，滑块参考起点 10 秒');
      await expect(card.getByRole('button', { name: '自动时长', exact: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(fixture.patches).toHaveLength(savedPatches);
      await page.reload();
      await selectNode(page);
      await openParameters(page);
      await readDuration(page);
      await expect(output).toHaveText('自动');
      expect(fixture.canvas().nodes[0]!.data.parameters?.duration).toBe(-1);
      expect(fixture.patches).toHaveLength(savedPatches);
      expect(fixture.submissions).toHaveLength(0);
      await slider.press('Escape');
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
      await page.getByRole('button', { name: '切换到全能参考', exact: true }).click();
      await expect
        .poll(() => fixture.canvas().nodes[0]!.data)
        .toMatchObject({
          videoMode: 'omni_reference',
          parameters: { duration: -1, aspectRatio: 'adaptive' },
        });
      await expect(page.getByRole('combobox', { name: /^生成模式：/ })).toHaveCount(0);
      await openParameters(page);
      await readDuration(page);
      await slider.press('Home');
      for (let step = 0; step < 5; step++) await slider.press('ArrowRight');
      await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration).toBe(10);
      await expect(output).toHaveText('10 秒');
      await expect(card.getByRole('button', { name: '自动时长', exact: true })).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await page.screenshot({
        path: testInfo.outputPath('video-duration-exit-edit-auto.png'),
        animations: 'disabled',
      });
      await slider.press('Escape');
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]).toMatchObject({
        modelAlias: 'seedance-2-0-official',
        credentialId,
        parameters: { duration: 10 },
      });
      expect(fixture.errors).toEqual([]);
    });

    test('小写 minimax-h3 清除时长后保存空值，刷新后提交不补默认时长', async ({
      page,
      baseURL,
    }, testInfo) => {
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'video',
        modelAlias: 'minimax-h3',
        parameters: { resolution: '768p', aspectRatio: '16:9', duration: 10 },
      });
      await openParameters(page);
      const { output, card, slider } = await readDuration(page);
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
      expect(fixture.patches).toHaveLength(0);
      await card.getByRole('button', { name: '清除时长', exact: true }).click();
      await expect
        .poll(() => fixture.canvas().nodes[0]!.data.parameters)
        .toEqual({
          resolution: '768p',
          aspectRatio: '16:9',
        });
      const savedPatches = fixture.patches.length;
      expect(savedPatches).toBeGreaterThan(0);
      await readDuration(page);
      await expect(output).toHaveText('未设置');
      await expect(slider).toHaveAttribute('aria-valuenow', '10');
      await expect(slider).toHaveAttribute('aria-invalid', 'false');
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
      expect(fixture.submissions).toHaveLength(0);

      await page.reload();
      await selectNode(page);
      await openParameters(page);
      await readDuration(page);
      await expect(output).toHaveText('未设置');
      await expect(slider).toHaveAttribute('aria-invalid', 'false');
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeEnabled();
      expect(fixture.canvas().nodes[0]!.data.parameters).not.toHaveProperty('duration');
      expect(fixture.patches).toHaveLength(savedPatches);
      expect(fixture.submissions).toHaveLength(0);
      await page.screenshot({
        path: testInfo.outputPath('video-duration-minimax-cleared.png'),
        animations: 'disabled',
      });
      await slider.press('Escape');
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        resolution: '768p',
        aspectRatio: '16:9',
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });

    for (const legacy of [
      { label: '历史 4 秒', duration: 4, action: 'Home', seconds: 5 },
      { label: '自动 -1', duration: -1, action: '点击', seconds: 10 },
      { label: '历史未设置', duration: undefined, action: '点击', seconds: 10 },
    ]) {
      test(`${legacy.label}的同值参考点通过${legacy.action}显式保存 ${legacy.seconds} 秒`, async ({
        page,
        baseURL,
      }) => {
        const fixture = await installFixture(page, baseURL, {
          mediaType: 'video',
          modelAlias: 'wan3.0-video',
          parameters: {
            resolution: '720p',
            aspectRatio: '16:9',
            ...(legacy.duration === undefined ? {} : { duration: legacy.duration }),
          },
        });
        await openParameters(page);
        const { output, slider } = await readDuration(page);
        await expect(slider).toHaveAttribute('aria-valuenow', String(legacy.seconds));
        await expect(slider).toHaveAttribute('aria-valuetext', /滑块参考起点/);
        expect(fixture.patches).toHaveLength(0);
        if (legacy.action === 'Home') {
          await slider.press('Home');
        } else {
          await slider.click();
        }
        await expect(slider).toHaveAttribute('aria-valuenow', String(legacy.seconds));
        await expect(output).toHaveText(`${legacy.seconds} 秒`);
        await expect(slider).toHaveAttribute('aria-valuetext', `${legacy.seconds} 秒`);
        await expect
          .poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration)
          .toBe(legacy.seconds);
        const savedPatches = fixture.patches.length;
        expect(savedPatches).toBeGreaterThan(0);
        await page.reload();
        await selectNode(page);
        await openParameters(page);
        await readDuration(page);
        await expect(output).toHaveText(`${legacy.seconds} 秒`);
        await expect(slider).toHaveAttribute('aria-valuenow', String(legacy.seconds));
        expect(fixture.patches).toHaveLength(savedPatches);
        await slider.press('Escape');
        await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
        await page.getByRole('button', { name: '生成', exact: true }).click();
        await expect.poll(() => fixture.submissions.length).toBe(1);
        expect(fixture.submissions[0]!.parameters).toEqual({
          resolution: '720p',
          aspectRatio: '16:9',
          duration: legacy.seconds,
          prompt: 'Create a scene with soft light.',
        });
        expect(fixture.errors).toEqual([]);
      });
    }

    test('视频清晰度、比例和整数秒数保持各自字段，不混入图片质量', async ({ page, baseURL }) => {
      const fixture = await installFixture(page, baseURL, {
        mediaType: 'video',
        modelAlias: 'wan3.0-video',
        parameters: { resolution: '720p', aspectRatio: '16:9', duration: 5 },
      });
      await openParameters(page);
      await chooseParameterButton(page, '视频清晰度', '1080p');
      await chooseAspectRatio(page, '视频比例', '9:16');
      const { slider, output } = await readDuration(page);
      await slider.press('Home');
      for (let step = 0; step < 5; step++) await slider.press('ArrowRight');
      await expect(slider).toHaveAttribute('aria-valuenow', '10');
      await expect(output).toHaveText('10 秒');
      await expect.poll(() => fixture.canvas().nodes[0]!.data.parameters?.duration).toBe(10);
      await slider.press('Escape');
      await expect(page.getByRole('button', { name: '媒体参数', exact: true })).toBeFocused();
      await page.getByRole('button', { name: '生成', exact: true }).click();
      await expect.poll(() => fixture.submissions.length).toBe(1);
      expect(fixture.submissions[0]!.parameters).toEqual({
        resolution: '1080p',
        aspectRatio: '9:16',
        duration: 10,
        prompt: 'Create a scene with soft light.',
      });
      expect(fixture.errors).toEqual([]);
    });
  });
}

for (const inlineFirst of [true, false]) {
  test(`视频节点按需读取并复用播放器（${inlineFirst ? '先播放' : '直接放大'}）`, async ({
    page,
    baseURL,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
    });
    const reads: string[] = [];
    const signatures: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (!url.pathname.startsWith('/v1/assets/fixture-video/')) return;
      if (url.pathname.endsWith('/content'))
        reads.push(`${request.resourceType()} ${request.headers().range}`);
      if (url.pathname.endsWith('/access-url')) signatures.push(request.method());
    });
    await page.setViewportSize({ width: 1540, height: 965 });
    const fixture = await installFixture(page, baseURL, { parameters: {}, videoSourceNode: true });
    const target = page.locator('.react-flow__node[data-id="video-source"]');
    const inline = target.locator('video');
    await expect(inline).toHaveAttribute('poster', /^blob:/);
    await expect(inline).not.toHaveAttribute('src', /.+/);
    expect(reads).toEqual([]);
    expect(signatures).toEqual([]);
    const initial = await inline.elementHandle();
    if (inlineFirst) {
      await target.getByRole('button', { name: '播放视频', exact: true }).click();
      await expect.poll(() => inline.evaluate((video) => video.currentTime)).toBeGreaterThan(0);
      // 播放视频不能选中节点并弹出遮挡播放器的快捷编辑器。
      await expect(page.locator('.quick-editor-overlay')).toHaveCount(0);
    }
    for (let i = 0; i < 2; i++) {
      await target.hover();
      await expect(target.locator('.artifact-preview-open-button')).toHaveCount(0);
      await openNodeMedia(target);
      const player = page.getByRole('dialog').locator('video');
      await expect(player).toBeVisible();
      expect(await player.evaluate((video, original) => video === original, initial)).toBe(true);
      await expect.poll(() => player.evaluate((video) => video.readyState)).toBeGreaterThan(1);
      if (i === 0) await page.getByRole('button', { name: '关闭预览', exact: true }).click();
      else await page.keyboard.press('Escape');
      await expect(inline).toBeVisible();
      await expect(page.locator('.quick-editor-overlay')).toHaveCount(1);
    }
    expect(reads).toEqual(['media bytes=0-']);
    expect(signatures).toEqual(['POST']);
    expect(fixture.errors).toEqual([]);
  });
}
