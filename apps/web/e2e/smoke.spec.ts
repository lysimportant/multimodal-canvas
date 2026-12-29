import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { readFileSync } from 'node:fs';
import type {
  Asset,
  CanvasDocument,
  ModelSelection,
  RunRecord,
  RunResultAsset,
} from '@multimodal-canvas/domain';
import { openNodeMedia } from './node-media.helpers';

test.use({ serviceWorkers: 'block' });

/** 每页记录未声明请求；测试结束时必须为空，业务请求一律不能透传。 */
const unexpectedRequests = new WeakMap<Page, string[]>();

type Project = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
};

type BrowserAsset = Asset & { projectId?: string };

type AiSettings = {
  defaultModels: Record<string, string | ModelSelection | null>;
  timeoutMs: number;
};

const project: Project = {
  id: 'project-smoke',
  name: 'Smoke 项目',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

/** 合成分组凭据只作为模型路由身份，不包含或模拟可用密钥。 */
const fixtureCredentialId = 'credential-initial';

/** 新视频只显示全能参考标识，不提供其他生成模式的操作入口。 */
async function expectOmniOnly(editor: Locator) {
  await expect(editor.getByRole('status', { name: '全能参考', exact: true })).toBeVisible();
  await expect(editor.getByRole('combobox', { name: /^生成模式：/ })).toHaveCount(0);
  await expect(editor.getByRole('button', { name: '切换到全能参考' })).toHaveCount(0);
  await expect(editor.getByText(/^(文生视频|首帧|首尾帧|视频编辑|视频延长)$/)).toHaveCount(0);
}

const projectPath = `/projects/${project.id}`;
const validPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const personalAsset: BrowserAsset = {
  id: 'asset-personal-library',
  name: 'personal.png',
  mediaType: 'image',
  mimeType: 'image/png',
  contentUrl: '/v1/assets/asset-personal-library/content',
  sizeBytes: validPng.byteLength,
  latestVersion: 1,
  status: 'ready',
  tags: [],
};
const validWebm = Buffer.from(
  'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwEAAAAAAAHLEU2bdLlNu4tTq4QVSalmU6yBbk27i1OrhBZUrmtTrIGTTbuLU6uEH0O2dVOsgcFNu4xTq4QcU7trU6yCAbnsrgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBEiYRDVcMSTYCGQ2hyb21lV0GGQ2hyb21lFlSua6mup9eBAXPFh2qkl4hJb02DgQFV7oEBhoVWX1ZQOOCKsIEQuoEQU8CBAR9DtnUBAAAAAAAA7OeBAKDdobKBAAAAcAIAnQEqEAAQAAAHCIWFiJmEiAEkEBOtUBBl8CT+/znG/3BmfV2OH9zY5xbIYHWhpqak7oEBpZ8QAgCdASoQABAAAAcIhYWImYSIASQQAGBrAP7/uoMAoLehloEAjgDRAQAAEAkgAMAAwsF/oABAAAB1oZmml+6BAaWS0QEAABAJIADAAMLBf6AAQAAA+4EAoM+hroEA1QARAgAAEAkgAMA6QEGfMZ+YACAA/v2BkP/PzO7cX9Vv/0TX9E1/RNf/Q3B1oZmml+6BAaWS0QEAABAJIADAAMLBf6AAQAAA+4GOHFO7a427i7OBALeG94EB8YHB',
  'base64',
);

function createSilentWav() {
  const sampleCount = 800;
  const buffer = Buffer.alloc(44 + sampleCount * 2);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(8_000, 24);
  buffer.writeUInt32LE(16_000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(sampleCount * 2, 40);
  return buffer;
}

const validWav = createSilentWav();
/** 仓库内真实示例封面用于视觉验收，不访问外部图片服务。 */
const reviewPoster = readFileSync(
  new URL('../public/demo/field-study-poster.jpg', import.meta.url),
);

const emptyCanvas: CanvasDocument = {
  revision: 0,
  nodes: [],
  edges: [],
};

async function json(route: Route, body: unknown, status = 200) {
  await route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

/** 内存 Mock 覆盖业务读写；未声明接口立即 abort，并记入调用方的错误列表。 */
async function mockApi(
  target: Pick<Page, 'route'>,
  errors: string[] = [],
  initialAssets: BrowserAsset[] = [],
) {
  let settings: AiSettings = {
    defaultModels: {},
    timeoutMs: 900_000,
  };
  const models = [
    { id: 'mock-text', name: 'Mock Text', mediaTypes: ['text'] },
    { id: 'mock-text-v2', name: 'Mock Text v2', mediaTypes: ['text'] },
    {
      id: 'mock-image',
      name: 'Mock Image',
      mediaTypes: ['image'],
      capabilities: {
        qualities: ['1k', '2k', '3k', '4k'],
        aspectRatios: ['1:1', '16:9', '9:16'],
        // 已声明的格式约束继续参与图片编辑校验。
        imageEdit: { supported: true, mimeTypes: ['image/png', 'image/jpeg'] },
      },
    },
    { id: 'mock-audio', name: 'Mock Audio', mediaTypes: ['audio'] },
    {
      id: 'mock-video',
      name: 'Mock Video',
      mediaTypes: ['video'],
      capabilities: {
        resolutions: ['360p', '480p', '720p', '1080p'],
        aspectRatios: ['1:1', '16:9', '9:16'],
        durations: [4, 8, 12],
      },
    },
  ];

  const assets = [...initialAssets];
  const accountModels = models.map((model) => ({
    ...model,
    group: 'alpha',
    credentialId: fixtureCredentialId,
    available: true,
  }));
  const generatedContent = new Map<string, { contentType: string; body: Buffer | string }>();
  let projectDefaults: Record<string, string | ModelSelection> = {};
  const pendingUploads = new Map<
    string,
    { name: string; mimeType: string; sizeBytes: number; sha256: string }
  >();
  /** 上传字节在隔离 Mock 中按会话保存，验证文本修改刷新后的实际内容。 */
  const uploadedBytes = new Map<string, Buffer>();
  const runs = new Map<string, RunRecord>();
  let currentCanvas: CanvasDocument = structuredClone(emptyCanvas);
  let uploadSequence = 0;

  const assetMediaType = (mimeType: string): Asset['mediaType'] => {
    if (mimeType.startsWith('image/')) return 'image';
    if (mimeType.startsWith('audio/')) return 'audio';
    if (mimeType.startsWith('video/')) return 'video';
    return 'text';
  };

  const createRun = (nodeId: string, body: Record<string, unknown>): RunRecord => {
    const node = currentCanvas.nodes.find((item) => item.id === nodeId);
    const mediaType = node?.data.mediaType ?? 'text';
    const parameters =
      body.parameters && typeof body.parameters === 'object'
        ? (body.parameters as Record<string, unknown>)
        : {};
    const prompt = typeof parameters.prompt === 'string' ? parameters.prompt : '未提供提示词';
    const requestedModelAlias =
      typeof body.modelAlias === 'string' && body.modelAlias.length > 0
        ? body.modelAlias
        : (settings.defaultModels[mediaType] ?? `mock-${mediaType}`);
    const modelAlias =
      typeof requestedModelAlias === 'string'
        ? requestedModelAlias
        : requestedModelAlias.modelAlias;
    const resultAssetId = `result-${nodeId}`;
    const contentUrl = `/v1/assets/${resultAssetId}/content`;
    const output =
      mediaType === 'image'
        ? { contentType: 'image/png', body: validPng, extension: 'png' }
        : mediaType === 'audio'
          ? { contentType: 'audio/wav', body: validWav, extension: 'wav' }
          : mediaType === 'video'
            ? { contentType: 'video/webm', body: validWebm, extension: 'webm' }
            : {
                contentType: 'text/plain; charset=utf-8',
                body: `这是根据“${prompt}”生成的真实文本结果。\n支持换行、复制和滚动查看。`,
                extension: 'txt',
              };
    const sizeBytes = Buffer.isBuffer(output.body)
      ? output.body.byteLength
      : Buffer.byteLength(output.body, 'utf8');
    generatedContent.set(contentUrl, { contentType: output.contentType, body: output.body });
    const resultAsset: BrowserAsset = {
      id: resultAssetId,
      latestVersion: 1,
      name: `generated-${mediaType}.${output.extension}`,
      mediaType,
      mimeType: output.contentType.split(';')[0]!,
      sizeBytes,
      status: 'ready',
      contentUrl,
      tags: ['generated'],
      projectId: project.id,
    };
    const existingAssetIndex = assets.findIndex((asset) => asset.id === resultAssetId);
    if (existingAssetIndex >= 0) assets.splice(existingAssetIndex, 1);
    assets.unshift(resultAsset);
    const now = new Date().toISOString();
    const run: RunRecord = {
      id: `run-${nodeId}`,
      projectId: project.id,
      targetNodeId: nodeId,
      status: 'succeeded',
      progress: 100,
      attempt: 1,
      provider: 'mock',
      modelAlias,
      snapshot: {
        projectId: project.id,
        canvasRevision: currentCanvas.revision,
        targetNodeId: nodeId,
        modelAlias,
        parameters: {},
        submittedAt: now,
        nodes: node ? [node] : [],
        edges: [],
        inputs: [],
      },
      result: {
        provider: 'mock',
        summary: 'Mock 结果已归档',
        targetNodeId: nodeId,
        mediaType,
        inputCount: 0,
        asset: {
          assetId: resultAssetId,
          version: 1,
          contentUrl,
          mimeType: resultAsset.mimeType,
          sizeBytes,
        },
      },
      createdAt: now,
      updatedAt: now,
    };
    runs.set(run.id, run);
    return run;
  };

  await target.route('**/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;

    if (request.method() === 'GET' && path === '/v1/auth/me') {
      await json(route, {
        user: {
          id: 'e2e-user',
          displayName: 'E2E 用户',
          role: 'admin',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
      return;
    }

    if (request.method() === 'POST' && path === '/v1/auth/logout') {
      await json(route, { ok: true });
      return;
    }

    if (request.method() === 'GET' && path === `/v1/projects/${project.id}/events`) {
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: ': ready\n\n',
      });
      return;
    }

    if (request.method() === 'GET' && path === '/v1/assets') {
      const visibleAssets =
        url.searchParams.get('scope') === 'project'
          ? assets.filter((asset) => asset.projectId === url.searchParams.get('projectId'))
          : assets;
      await json(route, { assets: visibleAssets });
      return;
    }
    if (request.method() === 'POST' && path === '/v1/assets/uploads/init') {
      const body = request.postDataJSON() as {
        name: string;
        mimeType: string;
        sizeBytes: number;
        sha256: string;
      };
      const uploadId = `upload-${++uploadSequence}`;
      pendingUploads.set(uploadId, body);
      await json(route, {
        uploadId,
        uploadUrl: `/v1/assets/uploads/${uploadId}/content`,
        completeUrl: `/v1/assets/uploads/${uploadId}/complete`,
      });
      return;
    }
    if (request.method() === 'PUT' && /^\/v1\/assets\/uploads\/[^/]+\/content$/.test(path)) {
      uploadedBytes.set(path.split('/')[4], request.postDataBuffer() ?? Buffer.alloc(0));
      await route.fulfill({ status: 200, body: '' });
      return;
    }
    if (request.method() === 'POST' && /^\/v1\/assets\/uploads\/[^/]+\/complete$/.test(path)) {
      const uploadId = path.split('/')[4];
      const metadata = pendingUploads.get(uploadId);
      const body = request.postDataJSON() as {
        name?: string;
        mimeType?: string;
        sizeBytes?: number;
        sha256?: string;
        projectId?: string;
      };
      if (!metadata) {
        await json(route, { error: '上传会话不存在' }, 404);
        return;
      }
      const assetId = `asset-${uploadSequence}-${assets.length + 1}`;
      const asset: BrowserAsset = {
        id: assetId,
        name: body.name ?? metadata.name,
        mediaType: assetMediaType(body.mimeType ?? metadata.mimeType),
        mimeType: body.mimeType ?? metadata.mimeType,
        sizeBytes: body.sizeBytes ?? metadata.sizeBytes,
        sha256: body.sha256 ?? metadata.sha256,
        latestVersion: 1,
        status: 'ready',
        contentUrl: `/v1/assets/${assetId}/content`,
        tags: [],
        projectId: body.projectId,
      };
      pendingUploads.delete(uploadId);
      const bytes = uploadedBytes.get(uploadId);
      if (bytes)
        generatedContent.set(asset.contentUrl, { contentType: asset.mimeType, body: bytes });
      assets.unshift(asset);
      await json(route, { asset }, 201);
      return;
    }
    if (request.method() === 'POST' && /^\/v1\/assets\/[^/]+\/access-url$/.test(path)) {
      return json(route, {
        url: `${path.replace('/access-url', '/content')}?access_token=synthetic-preview`,
      });
    }
    const assetPath =
      /^\/v1\/assets\/([^/]+)(?:\/versions\/([1-9]\d*))?\/(?:content|derivatives\/thumbnail)$/.exec(
        path,
      );
    const asset = assetPath ? assets.find((item) => item.id === assetPath[1]) : undefined;
    if (
      request.method() === 'GET' &&
      assetPath &&
      (!assetPath[2] || asset?.latestVersion === Number(assetPath[2]))
    ) {
      const contentPath = `/v1/assets/${assetPath[1]}/content`;
      const generated = generatedContent.get(contentPath);
      if (generated) {
        await route.fulfill({
          status: 200,
          contentType: generated.contentType,
          body: generated.body,
        });
        return;
      }
      const body =
        asset?.mediaType === 'image'
          ? validPng
          : asset?.mediaType === 'audio'
            ? validWav
            : asset?.mediaType === 'video'
              ? validWebm
              : 'mock content';
      await route.fulfill({
        status: 200,
        contentType: asset?.mimeType ?? 'text/plain',
        body,
      });
      return;
    }
    if (request.method() === 'GET' && path === '/v1/projects') {
      await json(route, { projects: [project] });
      return;
    }
    if (request.method() === 'POST' && path === '/v1/projects') {
      await json(route, { project }, 201);
      return;
    }
    if (request.method() === 'GET' && path === `/v1/projects/${project.id}`) {
      await json(route, { project });
      return;
    }
    if (request.method() === 'GET' && path === `/v1/projects/${project.id}/canvas`) {
      await json(route, { canvas: currentCanvas });
      return;
    }
    if (request.method() === 'GET' && path === `/v1/projects/${project.id}/runs`) {
      await json(route, { runs: [...runs.values()] });
      return;
    }
    if (request.method() === 'GET' && path === `/v1/projects/${project.id}/models/defaults`) {
      await json(route, { defaults: projectDefaults });
      return;
    }
    if (request.method() === 'PATCH' && path === `/v1/projects/${project.id}/models/defaults`) {
      const body = request.postDataJSON() as Record<string, string | ModelSelection | null>;
      for (const [mediaType, selection] of Object.entries(body)) {
        if (selection) projectDefaults[mediaType] = selection;
        else delete projectDefaults[mediaType];
      }
      await json(route, { defaults: projectDefaults });
      return;
    }
    if (request.method() === 'GET' && path === `/v1/projects/${project.id}/export/workflow`) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: {
          'content-disposition': 'attachment; filename="Smoke.workflow.json"',
          'access-control-expose-headers': 'content-disposition, content-length',
        },
        body: JSON.stringify({
          schemaVersion: 1,
          project,
          canvas: currentCanvas,
          runs: [],
          results: [],
        }),
      });
      return;
    }
    if (request.method() === 'GET' && path === `/v1/projects/${project.id}/export/results`) {
      await route.fulfill({
        status: 200,
        contentType: 'application/zip',
        headers: {
          'content-disposition': 'attachment; filename="Smoke.results.zip"',
          'access-control-expose-headers': 'content-disposition, content-length',
        },
        // The UI only needs a non-empty response to trigger a browser download;
        // the API suite validates the archive structure and contents.
        body: Buffer.from('mock-results-archive'),
      });
      return;
    }
    if (request.method() === 'PATCH' && path === `/v1/projects/${project.id}/canvas`) {
      const body = request.postDataJSON() as CanvasDocument;
      currentCanvas = { ...body, revision: currentCanvas.revision + 1 };
      await json(route, { canvas: currentCanvas });
      return;
    }
    if (request.method() === 'GET' && /^\/v1\/projects\/[^/]+$/.test(path)) {
      await json(route, { error: '项目不存在' }, 404);
      return;
    }
    if (request.method() === 'GET' && path === '/v1/prompt-skills') {
      await json(route, { skills: [] });
      return;
    }
    if (request.method() === 'GET' && path === '/v1/models') {
      await json(route, { models: accountModels });
      return;
    }
    if (
      (request.method() === 'GET' && path === '/v1/account/newapi') ||
      (request.method() === 'POST' && path === '/v1/account/newapi/sync')
    ) {
      await json(route, {
        account: {
          issuer: 'https://newapi.example.test',
          externalUserId: 'e2e-external-user',
          displayName: 'E2E 用户',
          status: 'active',
          syncedAt: project.updatedAt,
          groups: [
            {
              group: 'alpha',
              credentialId: fixtureCredentialId,
              status: 'active',
              modelCount: accountModels.length,
            },
          ],
          links: { models: 'https://newapi.example.test/pricing' },
        },
      });
      return;
    }
    if (request.method() === 'GET' && path === '/v1/settings/ai') {
      await json(route, { settings });
      return;
    }
    if (request.method() === 'PATCH' && path === '/v1/settings/ai') {
      const body = request.postDataJSON() as {
        defaultModels?: Record<string, string | ModelSelection | null>;
        timeoutMs?: number;
      };
      settings = {
        ...settings,
        ...(typeof body.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
        ...(body.defaultModels
          ? {
              defaultModels: {
                ...settings.defaultModels,
                ...Object.fromEntries(
                  Object.entries(body.defaultModels).filter(([, value]) => value),
                ),
              },
            }
          : {}),
      };
      await json(route, { settings });
      return;
    }

    if (request.method() === 'POST' && /^\/v1\/nodes\/[^/]+\/runs$/.test(path)) {
      const nodeId = path.split('/')[3];
      const body = (request.postDataJSON() ?? {}) as Record<string, unknown>;
      await json(route, { run: createRun(nodeId, body) }, 201);
      return;
    }
    if (request.method() === 'GET' && /^\/v1\/runs\/[^/]+$/.test(path)) {
      const run = runs.get(path.split('/')[3]);
      if (!run) {
        await json(route, { error: '运行不存在' }, 404);
        return;
      }
      await json(route, { run });
      return;
    }

    errors.push(`未声明的 Mock 接口：${request.method()} ${path}`);
    await route.abort('blockedbyclient');
  });
}

/** 覆盖图片目录，分别模拟没有扩展声明及明确不支持 edits 的兼容模型。 */
async function installImageCompatibilityModels(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.route('**/v1/models**', async (route) => {
    if (new URL(route.request().url()).pathname !== '/v1/models') return route.fallback();
    return json(route, {
      models: [
        {
          id: 'gpt-image-2.5-sunburst',
          name: 'gpt-image-2.5-sunburst',
          mediaTypes: ['image'],
          credentialId: fixtureCredentialId,
        },
        {
          id: 'image-edit-disabled',
          name: 'image-edit-disabled',
          mediaTypes: ['image'],
          credentialId: fixtureCredentialId,
          capabilities: { imageEdit: { supported: false } },
        },
      ],
    });
  });
  return errors;
}

test('图片引用兼容：无能力声明时提交一次并在刷新后保留资源身份', async ({ page }, testInfo) => {
  const errors = await installImageCompatibilityModels(page);
  const reference: Asset = {
    id: 'compatibility-reference',
    name: 'kitten-reference.png',
    mediaType: 'image',
    mimeType: 'image/png',
    sizeBytes: validPng.byteLength,
    latestVersion: 3,
    status: 'ready',
    contentUrl: '/v1/assets/compatibility-reference/content',
    tags: [],
  };
  await page.route(/\/v1\/assets(?:\?.*)?$/, (route) => json(route, { assets: [reference] }));
  await page.route('**/v1/assets/compatibility-reference/content**', (route) =>
    route.fulfill({ contentType: 'image/png', body: validPng }),
  );
  const requests: Array<Record<string, unknown>> = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/v1\/nodes\/[^/]+\/runs$/.test(request.url())) {
      requests.push(request.postDataJSON());
    }
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建图片生成节点' }).click();
  const editor = page.getByRole('region', { name: '图片生成节点生成设置' });
  const model = editor.getByRole('combobox', { name: /^模型：/ });
  await model.click();
  await page.getByRole('option', { name: 'gpt-image-2.5-sunburst', exact: true }).click();
  const prompt = editor.getByRole('textbox', { name: '提示词' });
  await prompt.fill('Change the background to a sunny garden. @kitten');
  await page.getByRole('option', { name: /kitten-reference.png/ }).click();
  await expect(editor.getByRole('button', { name: '预览并命名 kitten-reference' })).toBeVisible();

  // 明确否定仍拦截资源引用；切回缺声明的模型后可直接提交。
  await model.click();
  await page.getByRole('option', { name: 'image-edit-disabled', exact: true }).click();
  const generate = editor.getByRole('button', { name: '生成', exact: true });
  await expect(generate).toBeDisabled();
  await expect(generate).toHaveAttribute('title', '当前模型明确不支持图片编辑，请更换模型后再运行');
  await model.click();
  await page.getByRole('option', { name: 'gpt-image-2.5-sunburst', exact: true }).click();
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(page.getByText('图片生成节点 已完成', { exact: true })).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    modelAlias: 'gpt-image-2.5-sunburst',
    promptDocument: {
      version: 1,
      blocks: [
        { type: 'text', text: 'Change the background to a sunny garden. ' },
        {
          type: 'mention',
          mentionId: expect.any(String),
          assetId: reference.id,
          assetVersion: 3,
          label: reference.name,
          mediaType: 'image',
        },
      ],
    },
  });

  const restoredCanvas = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/v1/projects/project-smoke/canvas',
  );
  await page.reload();
  const node = nodeByLabel(page, '图片生成节点');
  await expect(node.locator('img').first()).toHaveAttribute('src', /\/v1\/assets\/result-/);
  await node.click({ position: { x: 5, y: 5 } });
  await expect(prompt).toHaveValue('Change the background to a sunny garden. kitten-reference');
  await expect(editor.getByRole('button', { name: '预览并命名 kitten-reference' })).toBeVisible();
  const saved = ((await (await restoredCanvas).json()) as { canvas: CanvasDocument }).canvas;
  expect(saved.nodes[0]?.data.promptDocument).toEqual(requests[0]?.promptDocument);
  expect(requests).toHaveLength(1);
  await expect
    .poll(() =>
      editor
        .locator('.resource-mention-preview img')
        .first()
        .evaluate((element: HTMLImageElement) => ({
          complete: element.complete,
          naturalWidth: element.naturalWidth,
        })),
    )
    .toEqual({ complete: true, naturalWidth: 1 });
  await expect(editor.locator('.artifact-preview-loading')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('image-mention-restored.png') });
  expect(errors).toEqual([]);
});

test('图片引用兼容：修改入口和编辑节点允许缺声明模型并保留明确禁用', async ({ page }, testInfo) => {
  const errors = await installImageCompatibilityModels(page);
  await installImageEditFixture(page);
  const requests: Array<Record<string, unknown>> = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/v1\/nodes\/[^/]+\/runs$/.test(request.url())) {
      requests.push(request.postDataJSON());
    }
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(projectPath);
  const source = page.locator('.react-flow__node[data-id="node-image-source"]');
  await source.click();
  const sourceEditor = page.getByRole('region', { name: '原始图片生成设置' });
  const sourceModel = sourceEditor.getByRole('combobox', { name: /^模型：/ });
  await sourceModel.click();
  await page.getByRole('option', { name: 'image-edit-disabled', exact: true }).click();
  await expect(sourceEditor.getByRole('button', { name: '新节点', exact: true })).toBeDisabled();
  await sourceModel.click();
  await page.getByRole('option', { name: 'gpt-image-2.5-sunburst', exact: true }).click();
  const newNode = sourceEditor.getByRole('button', { name: '新节点', exact: true });
  await expect(newNode).toBeEnabled();
  await newNode.click();
  await expect(page.getByText('修改 原始图片 已完成', { exact: true })).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ modelAlias: 'gpt-image-2.5-sunburst' });
  await expect(source.locator('img').first()).toHaveAttribute('src', /image-edit-source-asset/);

  const editor = page.getByRole('region', { name: '修改 原始图片图片修改设置' });
  await editor.getByRole('textbox', { name: '图片修改要求' }).fill('Make the light softer.');
  const model = editor.getByRole('combobox', { name: /^模型：/ });
  await model.click();
  await page.getByRole('option', { name: 'image-edit-disabled', exact: true }).click();
  const generate = editor.getByRole('button', { name: '生成', exact: true });
  await expect(generate).toBeDisabled();
  await expect(generate).toHaveAttribute('title', '当前模型明确不支持图片编辑，请更换模型后再运行');
  await model.click();
  await page.getByRole('option', { name: 'gpt-image-2.5-sunburst', exact: true }).click();
  await expect(generate).toBeEnabled();
  expect(requests).toHaveLength(1);
  await expect
    .poll(() =>
      editor
        .getByRole('group', { name: '来源图（只读）' })
        .getByRole('img')
        .evaluate((element: HTMLImageElement) => ({
          complete: element.complete,
          naturalWidth: element.naturalWidth,
        })),
    )
    .toEqual({ complete: true, naturalWidth: 1 });
  await expect(editor.locator('.artifact-preview-loading')).toHaveCount(0);
  await editor.screenshot({ path: testInfo.outputPath('image-edit-optional-capabilities.png') });
  expect(errors).toEqual([]);
});

/** 文字模型不提供自定义提及声明，图片内容与运行结果均由隔离路由返回。 */
async function installTextImageCompatibilityFixture(page: Page) {
  const errors: string[] = [];
  const requests: Array<Record<string, unknown>> = [];
  const savedCanvases: CanvasDocument[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && /^\/v1\/nodes\/[^/]+\/runs$/.test(path)) {
      requests.push(request.postDataJSON());
    }
    if (request.method() === 'PATCH' && path === `/v1/projects/${project.id}/canvas`) {
      savedCanvases.push(request.postDataJSON() as CanvasDocument);
    }
  });
  const reference: Asset = {
    id: 'text-image-reference',
    name: 'kitten-reference.png',
    mediaType: 'image',
    mimeType: 'image/png',
    sizeBytes: validPng.byteLength,
    latestVersion: 3,
    status: 'ready',
    contentUrl: '/v1/assets/text-image-reference/content',
    tags: [],
  };
  await page.route('**/v1/models**', (route) =>
    json(route, {
      models: [
        {
          id: 'gpt-5.5',
          name: 'gpt-5.5',
          mediaTypes: ['text'],
          credentialId: fixtureCredentialId,
        },
      ],
    }),
  );
  await page.route(/\/v1\/assets(?:\?.*)?$/, (route) => json(route, { assets: [reference] }));
  await page.route('**/v1/assets/text-image-reference/content**', (route) =>
    route.fulfill({ contentType: reference.mimeType, body: validPng }),
  );
  return { errors, requests, savedCanvases, reference };
}

test('文字图片兼容：无能力声明时提交图片提及并恢复冻结资源身份', async ({ page }, testInfo) => {
  const { errors, requests, reference } = await installTextImageCompatibilityFixture(page);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  const editor = page.getByRole('region', { name: '文字生成节点生成设置' });
  await editor.getByRole('combobox', { name: /^模型：/ }).click();
  await page.getByRole('option', { name: 'gpt-5.5', exact: true }).click();
  const prompt = editor.getByRole('textbox', { name: '提示词' });
  await prompt.fill('Describe this image. @kitten');
  await page.getByRole('option', { name: /kitten-reference.png/ }).click();
  await expect(editor.getByRole('button', { name: '预览并命名 kitten-reference' })).toBeVisible();
  const generate = editor.getByRole('button', { name: '生成', exact: true });
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(page.getByText('文字生成节点 已完成', { exact: true })).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    modelAlias: 'gpt-5.5',
    credentialId: fixtureCredentialId,
    promptDocument: {
      version: 1,
      blocks: [
        { type: 'text', text: 'Describe this image. ' },
        {
          type: 'mention',
          mentionId: expect.any(String),
          assetId: reference.id,
          assetVersion: 3,
          mediaType: 'image',
          label: reference.name,
        },
      ],
    },
  });
  const restoredCanvas = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === `/v1/projects/${project.id}/canvas`,
  );
  await page.reload();
  const node = nodeByLabel(page, '文字生成节点');
  await expect(node.locator('.artifact-preview-text-body')).toBeVisible();
  await node.click({ position: { x: 5, y: 5 } });
  await expect(prompt).toHaveValue('Describe this image. kitten-reference');
  const saved = ((await (await restoredCanvas).json()) as { canvas: CanvasDocument }).canvas;
  expect(saved.nodes[0]?.data.promptDocument).toEqual(requests[0]?.promptDocument);
  expect(requests).toHaveLength(1);
  await page.screenshot({ path: testInfo.outputPath('text-image-mention-restored.png') });
  expect(errors).toEqual([]);
});

test('文字图片兼容：拖拽图片到文字内容口后单次提交并保留原图', async ({ page }, testInfo) => {
  const { errors, requests, savedCanvases, reference } =
    await installTextImageCompatibilityFixture(page);
  await page.setViewportSize({ width: 1800, height: 1100 });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  const target = nodeByLabel(page, '文字生成节点');
  const targetId = await target.locator('xpath=..').getAttribute('data-id');
  const editor = page.getByRole('region', { name: '文字生成节点生成设置' });
  await editor.getByRole('combobox', { name: /^模型：/ }).click();
  await page.getByRole('option', { name: 'gpt-5.5', exact: true }).click();
  await editor.getByRole('textbox', { name: '提示词' }).fill('Describe the connected image.');
  await page.getByRole('button', { name: `添加 ${reference.name} 到画布` }).click();
  const source = nodeByLabel(page, reference.name);
  await expect
    .poll(() => source.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBe(1);
  await moveNode(page, source, 180, 170);
  await focusCanvas(page);
  const sourceHandle = source.locator('.react-flow__handle.source');
  const targetHandle = target.locator('.react-flow__handle[data-handleid="input:content"]');
  await sourceHandle.hover();
  const sourceBox = (await sourceHandle.boundingBox())!;
  const targetBox = (await targetHandle.boundingBox())!;
  expect(sourceBox).not.toBeNull();
  expect(targetBox).not.toBeNull();
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {
    steps: 20,
  });
  await page.mouse.up();
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);
  await target.click();
  await expect(editor.getByRole('button', { name: '预览并命名 kitten-reference' })).toBeVisible();
  const generate = editor.getByRole('button', { name: '生成', exact: true });
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect(page.getByText('文字生成节点 已完成', { exact: true })).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    modelAlias: 'gpt-5.5',
    credentialId: fixtureCredentialId,
    parameters: { prompt: 'Describe the connected image.' },
  });
  const saved = savedCanvases.at(-1)!;
  const sourceNode = saved.nodes.find((node) => node.data.assetId === reference.id)!;
  expect(sourceNode.data).toMatchObject({
    assetId: reference.id,
    mediaType: 'image',
    mode: 'source',
  });
  expect(saved.edges).toEqual([
    expect.objectContaining({
      sourceNodeId: sourceNode.id,
      sourceHandle: 'output:image',
      targetNodeId: targetId,
      targetHandle: 'input:content',
    }),
  ]);
  await expect(source.locator('img')).toHaveAttribute(
    'src',
    /\/v1\/assets\/text-image-reference\/content/,
  );
  await expect(target.locator('.artifact-preview-text-body')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('text-image-connected.png') });
  expect(errors).toEqual([]);
});

const clipboardPermissions = ['clipboard-read', 'clipboard-write'] as const;

async function grantClipboardPermissions(page: Page) {
  await page.context().grantPermissions([...clipboardPermissions], {
    origin: new URL(page.url()).origin,
  });
}

async function setClipboardPermission(
  page: Page,
  permission: (typeof clipboardPermissions)[number],
  setting: 'granted' | 'denied' | 'prompt',
) {
  const client = await page.context().newCDPSession(page);
  await client.send('Browser.setPermission', {
    permission: { name: permission },
    setting,
    origin: new URL(page.url()).origin,
  });
}

async function readSystemClipboard(page: Page) {
  return page.evaluate(async () => navigator.clipboard.readText());
}

async function focusCanvas(page: Page) {
  await page.locator('.react-flow__pane').click({ position: { x: 12, y: 12 } });
}

/** 使用常驻名称按钮定位节点，操作卡收起时也能定位。 */
function nodeByLabel(page: Page, label: string) {
  return page.locator('.flow-asset-node').filter({
    has: page.getByRole('button', { name: `编辑节点名称：${label}`, exact: true }),
  });
}

function waitForCanvasResponse(page: Page, method: 'GET' | 'PATCH') {
  return page.waitForResponse(
    (response) =>
      response.request().method() === method &&
      new URL(response.url()).pathname === `/v1/projects/${project.id}/canvas` &&
      response.ok(),
  );
}

async function openCanvasResourcePanel(page: Page, mobile = false) {
  const loaded = waitForCanvasResponse(page, 'GET');
  await page.goto(projectPath);
  await loaded;
  await expect(page.getByRole('region', { name: '工作流画布' })).toBeVisible();
  await expect(nodeByLabel(page, '图片生成节点')).toBeVisible();
  await page
    .getByRole('button', { name: mobile ? '打开全部资源' : '展开资源栏', exact: true })
    .click();
  await expect(page.getByRole('button', { name: '上传资源', exact: true })).toBeEnabled();
}

/** 使用当前外观入口切换主题，并关闭浮层以恢复画布操作。 */
async function selectTheme(page: Page, theme: string) {
  await page.getByRole('button', { name: '外观', exact: true }).first().click();
  const appearance = page.getByRole('dialog', { name: '主题、画布背景与连接线' });
  await appearance.getByRole('tab', { name: '主题', exact: true }).click();
  await appearance.getByRole('button', { name: theme, exact: true }).click();
  await page.keyboard.press('Escape');
}

/** 显式拖动缩放点，使后续结果回显遵守用户已固定的尺寸。 */
async function resizeNode(page: Page, node: Locator) {
  const initialWidth = await node.evaluate((element) => (element as HTMLElement).offsetWidth);
  const handle = node.locator('.react-flow__resize-control.bottom.right');
  await expect(handle).toBeVisible();
  await handle.hover();
  const bounds = (await handle.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(bounds.x + 40, bounds.y + 30, { steps: 12 });
  await page.mouse.up();
  await expect
    .poll(() => node.evaluate((element) => (element as HTMLElement).offsetWidth))
    .toBeGreaterThan(initialWidth);
}

/** 从节点画面开始拖动，使用连续指针事件越过 React Flow 的拖动阈值。 */
async function moveNode(page: Page, node: Locator, x: number, y: number) {
  const surface = node.locator(':scope > :is(.flow-node-preview, .flow-node-placeholder)');
  await surface.hover();
  const canvas = (await page.locator('.canvas-area').boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(canvas.x + x, canvas.y + y, { steps: 20 });
  await page.mouse.up();
}

test.beforeEach(async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('缺少隔离的 Playwright baseURL');
  const webUrl = new URL(baseURL);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(webUrl.hostname) ||
    !webUrl.port ||
    webUrl.port === '8080'
  )
    throw new Error('冒烟回归只允许独立本地 Web 端口，禁止使用真实 8080 项目');
  const errors: string[] = [];
  unexpectedRequests.set(page, errors);
  await page.context().routeWebSocket('**/*', (socket) => {
    const url = new URL(socket.url());
    // 只模拟 Vite 握手，不建立真实 WebSocket 或转发业务消息。
    if (url.host === webUrl.host && url.pathname === '/' && url.searchParams.has('token')) {
      socket.send(JSON.stringify({ type: 'connected' }));
      return;
    }
    errors.push(`已阻断未声明 WebSocket：${url.origin}${url.pathname}`);
    socket.close({ code: 1008, reason: 'Only the isolated Vite handshake is allowed' });
  });
  // page 级业务 Mock 优先；仅允许已知页面和静态资源进入独立 Vite。
  await page.context().route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      url.origin === webUrl.origin &&
      request.method() === 'GET' &&
      !['fetch', 'xhr', 'eventsource'].includes(request.resourceType()) &&
      (['/', '/workspace', projectPath, '/not-a-real-page', '/projects/missing-project'].includes(
        url.pathname,
      ) ||
        /^\/(?:@vite\/|@id\/|@fs\/|@react-refresh$|src\/|node_modules\/|assets\/|brand\/|demo\/|favicon\.)/.test(
          url.pathname,
        ))
    )
      return route.continue();
    errors.push(`已阻断未声明网络请求：${request.method()} ${url.origin}${url.pathname}`);
    return route.abort('blockedbyclient');
  });
  await page.context().addInitScript(() => {
    // Playwright 为每个测试创建独立上下文；刷新时保留模型记忆等真实持久化行为。
    // 这些用例模拟已完成引导的用户，避免首次访问的遮罩拦截画布操作。
    window.localStorage.setItem('multimodal-canvas:onboarding-tour:v1', 'done');
    // 私有画布验收使用模拟会话；所有 API 均由本文件拦截，不访问真实账户。
    window.localStorage.setItem(
      'multimodal-canvas:auth-session',
      JSON.stringify({
        user: {
          id: 'e2e-user',
          displayName: 'E2E 用户',
          role: 'admin',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    );
  });
  await mockApi(page, errors);
});

test.afterEach(async ({ page }) => {
  expect(unexpectedRequests.get(page), '不能出现未声明业务请求或外部网络连接').toEqual([]);
});

/** 安装单节点媒体夹具，所有读写均由既有 Mock 接管，不访问真实账户或供应商。 */
async function installPreviewControlsFixture(
  page: Page,
  mediaType: 'text' | 'image' | 'video',
  width = 640,
  height = 360,
) {
  const mimeType =
    mediaType === 'image' ? 'image/svg+xml' : mediaType === 'video' ? 'video/mp4' : 'text/plain';
  const body =
    mediaType === 'image'
      ? Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#518575"/><circle cx="${width / 2}" cy="${height / 2}" r="${Math.min(width, height) / 4}" fill="#f6deb0"/></svg>`,
        )
      : mediaType === 'video'
        ? readFileSync(new URL('../public/demo/field-study.mp4', import.meta.url))
        : Buffer.from('独立的文本节点验收内容');
  const assetPath = '/v1/assets/preview-controls-asset';
  const versionPath = `${assetPath}/versions/1`;
  const asset: Asset = {
    id: 'preview-controls-asset',
    name: `${mediaType}-original`,
    mediaType,
    mimeType,
    sizeBytes: body.length,
    status: 'ready',
    tags: [],
    contentUrl: `${assetPath}/content`,
  };
  const canvas: CanvasDocument = {
    revision: 0,
    edges: [],
    nodes: [
      {
        id: 'preview-controls-node',
        type: mediaType,
        position: { x: 100, y: 120 },
        width: 180,
        height: 180,
        data: {
          label: '预览验收节点',
          mediaType,
          mode: 'generate',
          enabled: true,
          assetId: asset.id,
          contentUrl: asset.contentUrl,
          mimeType,
          manualOutput: true,
        },
      },
    ],
  };
  await page.route('**/v1/projects/project-smoke/canvas', async (route) => {
    if (route.request().method() === 'GET') await json(route, { canvas });
    else await route.fallback();
  });
  await page.route(
    (url) => url.pathname === '/v1/assets',
    async (route) => {
      if (route.request().method() === 'GET') await json(route, { assets: [asset] });
      else await route.fallback();
    },
  );
  await page.route(`**${assetPath}/versions`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    await json(route, {
      versions: [
        {
          id: `${asset.id}-1`,
          assetId: asset.id,
          version: 1,
          contentUrl: `${versionPath}/content`,
          createdAt: project.createdAt,
          sizeBytes: asset.sizeBytes,
        },
      ],
    });
  });
  const contentPaths = [asset.contentUrl, `${versionPath}/content`];
  await page.route(
    (url) => contentPaths.includes(url.pathname),
    async (route) => {
      if (route.request().method() === 'GET') await route.fulfill({ contentType: mimeType, body });
      else await route.fallback();
    },
  );
  if (mediaType === 'image') {
    const thumbnails = [
      `${assetPath}/derivatives/thumbnail`,
      `${versionPath}/derivatives/thumbnail`,
    ];
    await page.route(
      (url) => thumbnails.includes(url.pathname),
      async (route) => {
        if (route.request().method() === 'GET')
          await route.fulfill({ contentType: mimeType, body });
        else await route.fallback();
      },
    );
  } else if (mediaType === 'video') {
    await page.route(
      (url) => url.pathname === `${assetPath}/derivatives/poster`,
      async (route) => {
        if (route.request().method() === 'GET')
          await route.fulfill({ contentType: 'image/jpeg', body: reviewPoster });
        else await route.fallback();
      },
    );
  }
  return { asset, body, contentPaths };
}

test('节点操作改进：文本悬浮卡片随图标收缩并允许超出节点', async ({ page }, testInfo) => {
  await installPreviewControlsFixture(page, 'text');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(projectPath);
  const node = page.locator('.flow-generate-node');
  await expect(node.locator('pre')).toBeVisible();
  const zoomOut = page.getByRole('button', { name: '缩小画布', exact: true });
  // 缩放以节点为中心逐次动画，等待每步生效再继续。
  for (let step = 0; step < 8; step++) {
    const width = (await node.boundingBox())!.width;
    if (width < 180) break;
    await zoomOut.click();
    await expect.poll(async () => (await node.boundingBox())!.width).toBeLessThan(width * 0.9);
  }
  await expect
    .poll(() => node.evaluate((element) => element.getBoundingClientRect().width))
    .toBeLessThan(180);
  const name = node.getByRole('button', { name: '编辑节点名称：预览验收节点', exact: true });
  await name.focus();
  const controls = node.locator('.flow-node-floating-controls');
  await expect(controls).toBeVisible();
  await expect(name).toBeVisible();
  await expect(controls.getByRole('button', { name: '查看节点信息' })).toBeVisible();
  await expect(controls.locator('.flow-node-label')).toHaveCount(0);
  await expect(controls.locator('.flow-node-actions')).toHaveCount(0);
  const sizes = { node: await node.boundingBox(), controls: await controls.boundingBox() };
  expect(sizes.controls!.width).toBeGreaterThan(sizes.node!.width);
  await page.screenshot({ path: testInfo.outputPath('text-controls-zoomed-out.png') });
  const beforeDrag = (await node.boundingBox())!;
  // 从卡片下方空白处拖动，先越过 React Flow 的拖动阈值。
  const start = { x: beforeDrag.x + 16, y: beforeDrag.y + beforeDrag.height - 22 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 8, start.y);
  await page.mouse.move(start.x + 88, start.y + 40, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await node.boundingBox())!.x - beforeDrag.x).toBeGreaterThan(50);
});

for (const size of [
  { width: 1600, height: 900, name: '横图' },
  { width: 900, height: 1600, name: '竖图' },
  { width: 1200, height: 1200, name: '方图' },
  { width: 120, height: 80, name: '小图' },
]) {
  test(`节点操作改进：${size.name}首击输入再次预览且适配原始比例`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installPreviewControlsFixture(page, 'image', size.width, size.height);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(projectPath);
    const node = page.locator('.flow-generate-node');
    const inlineImage = node.locator('img');
    await expect
      .poll(() => inlineImage.evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBe(size.width);
    const originalBounds = await node.boundingBox();
    await inlineImage.click();
    await expect(page.getByRole('textbox', { name: '提示词', exact: true })).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await inlineImage.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const image = dialog.locator('img');
    await expect
      .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBe(size.width);
    // 等待 Modal 入场完成，避免跨帧测量混入不同的缩放比例。
    await expect(dialog).toHaveCSS('opacity', '1');
    await expect(dialog).toHaveCSS('transform', 'none');
    await expect
      .poll(async () => {
        const box = await image.boundingBox();
        return Math.abs(box!.width / box!.height - size.width / size.height);
      })
      .toBeLessThan(0.02);
    const imageBounds = await image.boundingBox();
    expect(imageBounds!.width).toBeLessThanOrEqual(size.width + 1);
    expect(imageBounds!.height).toBeLessThanOrEqual(size.height + 1);
    const bounds = await dialog.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.y).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(1441);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(901);
    const stageBounds = await dialog.locator('.artifact-preview-image-content').boundingBox();
    expect(Math.abs(stageBounds!.width - imageBounds!.width)).toBeLessThan(2);
    expect(Math.abs(stageBounds!.height - imageBounds!.height)).toBeLessThan(2);
    await page.screenshot({
      path: testInfo.outputPath(`preview-${size.width}x${size.height}.png`),
    });
    await page.setViewportSize({ width: 1024, height: 640 });
    await expect
      .poll(async () => {
        const b = await dialog.boundingBox();
        return b!.y + b!.height;
      })
      .toBeLessThanOrEqual(641);
    await page.screenshot({ path: testInfo.outputPath('preview-desktop-compact.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(async () => {
        const b = await dialog.boundingBox();
        return b!.x + b!.width;
      })
      .toBeLessThanOrEqual(391);
    await page.screenshot({ path: testInfo.outputPath('preview-narrow.png') });
    await page.getByRole('button', { name: '关闭预览' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: '提示词', exact: true })).toBeVisible();
    await page.setViewportSize({ width: 1440, height: 900 });
    expect((await node.boundingBox())!.width).toBeCloseTo(originalBounds!.width, 1);
    expect((await node.boundingBox())!.height).toBeCloseTo(originalBounds!.height, 1);
    expect(errors).toEqual([]);
  });
}

test('节点操作改进：全选后图片仍先打开输入框再预览', async ({ page }) => {
  await installPreviewControlsFixture(page, 'image');
  await page.goto(projectPath);
  const node = page.locator('.flow-generate-node');
  await expect(node.locator('img')).toBeVisible();
  await focusCanvas(page);
  await page.keyboard.press('ControlOrMeta+a');
  await expect(page.locator('.react-flow__node.selected')).toHaveCount(1);
  await expect(page.getByRole('textbox', { name: '提示词', exact: true })).toHaveCount(0);
  await node.locator('img').click();
  await expect(page.getByRole('textbox', { name: '提示词', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await node.locator('img').click();
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('节点操作改进：资源图片节点首击输入再次预览', async ({ page }) => {
  await installPreviewControlsFixture(page, 'image');
  await page.goto(projectPath);
  const node = page.locator('.flow-generate-node');
  await expect(node.locator('img')).toBeVisible();
  await node.locator('img').click();
  await expect(page.getByRole('textbox', { name: '提示词', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await node.locator('img').click();
  await expect(page.getByRole('dialog')).toBeVisible();
});

for (const mediaType of ['image', 'video'] as const) {
  test(`节点操作改进：${mediaType}操作卡下载保存原始字节且不打开预览`, async ({
    page,
  }, testInfo) => {
    const { body, contentPaths } = await installPreviewControlsFixture(page, mediaType);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(projectPath);
    const node = page.locator('.flow-generate-node');
    await expect(node.locator(mediaType === 'image' ? 'img' : 'video')).toBeVisible();
    await node.getByRole('button', { name: '编辑节点名称：预览验收节点', exact: true }).focus();
    const originalDownloadHeaders: (string | undefined)[] = [];
    if (mediaType === 'video') {
      page.on('request', (request) => {
        const { pathname, search } = new URL(request.url());
        if (request.method() === 'GET' && !search && contentPaths.includes(pathname))
          originalDownloadHeaders.push(request.headers()['x-canvas-download']);
      });
    }
    const downloadEvent = page.waitForEvent('download');
    await node.getByRole('button', { name: /^下载/ }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toMatch(mediaType === 'image' ? /\.svg$/ : /\.mp4$/);
    const saved = testInfo.outputPath(download.suggestedFilename());
    await download.saveAs(saved);
    expect(readFileSync(saved).equals(body)).toBe(true);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    if (mediaType === 'video') {
      expect(originalDownloadHeaders).toEqual(['1']);
      await node.getByRole('button', { name: '播放视频', exact: true }).click();
      await expect
        .poll(() => node.locator('video').evaluate((video: HTMLVideoElement) => video.paused))
        .toBe(false);
      await openNodeMedia(node);
      const dialog = page.getByRole('dialog');
      const video = dialog.locator('video');
      await expect
        .poll(() => video.evaluate((element: HTMLVideoElement) => element.videoWidth))
        .toBeGreaterThan(0);
      const ratio = await video.evaluate(
        (element: HTMLVideoElement) => element.videoWidth / element.videoHeight,
      );
      await expect
        .poll(async () => {
          const box = await video.boundingBox();
          return Math.abs(box!.width / box!.height - ratio);
        })
        .toBeLessThan(0.02);
      await page.screenshot({ path: testInfo.outputPath('video-preview-original-ratio.png') });
    }
  });
}

test('相对签名产物地址在 API origin 加载且回显保留手动节点尺寸', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const requests: string[] = [];
  await page.route('**/v1/assets/*/access-url', async (route) => {
    const assetId = new URL(route.request().url()).pathname.split('/')[3];
    await json(route, { url: `/v1/assets/${assetId}/content?access_token=synthetic-preview` });
  });
  page.on('request', (request) => {
    if (request.url().includes('access_token=synthetic-preview')) requests.push(request.url());
  });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建图片生成节点' }).click();
  await page.getByRole('textbox', { name: '提示词', exact: true }).fill('签名地址回显验收');
  const node = page.locator('.flow-generate-node').last();
  await resizeNode(page, node);
  const initial = await node.evaluate((element) => ({
    width: (element as HTMLElement).offsetWidth,
    height: (element as HTMLElement).offsetHeight,
  }));
  await page.getByRole('button', { name: '生成', exact: true }).click();
  await expect.poll(() => requests.length).toBeGreaterThan(0);
  await testInfo.attach('signed-preview-requests', {
    body: JSON.stringify(
      requests.map((url) => url.replace(/access_token=[^&]+/, 'access_token=REDACTED')),
    ),
    contentType: 'application/json',
  });
  expect(new URL(requests.at(-1)!).origin).toBe('http://localhost:3000');
  await expect
    .poll(() => node.locator('img').evaluate((element: HTMLImageElement) => element.naturalWidth))
    .toBe(1);
  // 画布自动居中会改变缩放比例；比较布局尺寸以验证内容没有撑大节点。
  expect(
    await node.evaluate((element) => ({
      width: (element as HTMLElement).offsetWidth,
      height: (element as HTMLElement).offsetHeight,
    })),
  ).toEqual(initial);
});

test('当前节点上传、文字双击保存、刷新与重新生成保持输出优先级', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await page.getByRole('textbox', { name: '提示词', exact: true }).fill('原生成任务');
  await page.getByRole('button', { name: '生成', exact: true }).click();
  const node = page.locator('.flow-generate-node');
  await expect(node.locator('pre')).toContainText('原生成任务');
  const originalBounds = await node.boundingBox();
  await node.locator('input[type="file"]').setInputFiles({
    name: 'manual.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('手动上传正文'),
  });
  await expect(node.locator('pre')).toHaveText('手动上传正文');
  await expect(page.getByText('已保存到项目', { exact: true })).toBeVisible();
  await page.reload();
  await expect(node.locator('pre')).toHaveText('手动上传正文');
  await node.locator('pre').dblclick();
  const editor = node.getByRole('textbox', { name: '编辑文字结果' });
  await editor.fill('修改后的第一行\n修改后的第二行');
  await page.locator('.react-flow__pane').click({ position: { x: 10, y: 10 } });
  await expect(node.locator('pre')).toHaveText('修改后的第一行\n修改后的第二行');
  await expect(page.getByText('已保存到项目', { exact: true })).toBeVisible();
  await page.reload();
  await expect(node.locator('pre')).toHaveText('修改后的第一行\n修改后的第二行');
  await expect(node).toHaveCount(1);
  const stored = await page.evaluate(async () => {
    const response = await fetch('http://localhost:3000/v1/projects/project-smoke/canvas');
    return (await response.json()).canvas as CanvasDocument;
  });
  expect(stored.nodes[0].data).toMatchObject({
    mode: 'generate',
    manualOutput: true,
    prompt: '原生成任务',
  });
  expect(stored.nodes[0]).toMatchObject({ width: 270, height: 246 });
  expect(originalBounds).not.toBeNull();
  await node.locator('pre').click();
  await page.getByRole('button', { name: '生成', exact: true }).click();
  await expect(node.locator('pre')).toContainText('原生成任务');
  await expect(page.getByText('已保存到项目', { exact: true })).toBeVisible();
  await page.reload();
  await expect(node.locator('pre')).toContainText('原生成任务');
  expect(errors).toEqual([]);
});

test('文字保存失败保留草稿且重试不重复上传', async ({ page }) => {
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  const node = page.locator('.flow-generate-node');
  await node
    .locator('input[type="file"]')
    .setInputFiles({ name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('原始文本') });
  await expect(node.locator('pre')).toHaveText('原始文本');
  await expect(page.getByText('已保存到项目', { exact: true })).toBeVisible();
  let failSave = true;
  let uploads = 0;
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/uploads/init')) uploads++;
  });
  await page.route('**/v1/projects/project-smoke/canvas', async (route) => {
    if (failSave && route.request().method() === 'PATCH')
      await json(route, { error: '隔离保存失败' }, 503);
    else await route.fallback();
  });
  await node.locator('pre').dblclick();
  await node.getByRole('textbox', { name: '编辑文字结果' }).fill('失败后保留的正文');
  await page.locator('.react-flow__pane').click({ position: { x: 10, y: 10 } });
  await expect(node.getByRole('textbox', { name: '编辑文字结果' })).toHaveValue('失败后保留的正文');
  await expect(node.getByRole('button', { name: '重试保存' })).toBeVisible();
  failSave = false;
  await node.getByRole('button', { name: '重试保存' }).click();
  await expect(node.locator('pre')).toHaveText('失败后保留的正文');
  expect(uploads).toBe(1);
  await page.reload();
  await expect(node.locator('pre')).toHaveText('失败后保留的正文');
});

test('上传中禁止生成且删除节点后不会被晚到上传复活', async ({ page }) => {
  let releaseUpload!: () => void;
  const delayed = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  await page.route('**/v1/assets/uploads/*/content', async (route) => {
    await delayed;
    await route.fallback();
  });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建图片生成节点' }).click();
  const node = page.locator('.flow-generate-node');
  await page.getByRole('textbox', { name: '提示词', exact: true }).fill('上传期间不可生成');
  const pending = page.waitForRequest(
    (request) => request.method() === 'PUT' && request.url().includes('/uploads/'),
  );
  await node
    .locator('input[type="file"]')
    .setInputFiles({ name: 'late.png', mimeType: 'image/png', buffer: validPng });
  await pending;
  // 上传会让生成按钮进入“生成中”状态；两种状态都必须保持不可点击。
  await expect(page.getByRole('button', { name: /^(生成|生成中)$/ })).toBeDisabled();
  await node.getByRole('button', { name: /^删除节点：/ }).click();
  releaseUpload();
  await expect(
    page
      .locator('.asset-card')
      .filter({ has: page.getByRole('button', { name: '预览 late.png', exact: true }) }),
  ).toBeVisible();
  await expect(node).toHaveCount(0);
});

test('画布保存失败时账户菜单导航停留原项目', async ({ page }) => {
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await page.route('**/v1/projects/project-smoke/canvas', async (route) => {
    if (route.request().method() === 'PATCH') await json(route, { error: '隔离导航保存失败' }, 503);
    else await route.fallback();
  });
  await page.getByRole('textbox', { name: '提示词', exact: true }).fill('不能丢失的导航前草稿');
  await page.getByRole('button', { name: '账户菜单' }).click();
  await page.getByRole('menuitem', { name: '我的资源', exact: true }).click();
  await expect(page).toHaveURL(projectPath);
  await expect(page.getByRole('alert')).toContainText('隔离导航保存失败');
  await expect(page.getByRole('textbox', { name: '提示词', exact: true })).toHaveValue(
    '不能丢失的导航前草稿',
  );
});

test('桌面六主题节点外壳与短枚举菜单保持尺寸和可点击布局', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建图片生成节点' }).click();
  const node = page.locator('.flow-generate-node');
  await node
    .locator('input[type="file"]')
    .setInputFiles({ name: 'review.jpg', mimeType: 'image/jpeg', buffer: reviewPoster });
  await expect
    .poll(() => node.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(1);
  const initial = await node.boundingBox();
  await page.getByRole('button', { name: '媒体参数', exact: true }).click();
  await page.getByRole('combobox', { name: /^图片清晰度：/ }).click();
  await expect(page.getByRole('option', { name: '1K', exact: true })).toBeVisible();
  const qualityOptions = page.getByRole('listbox', { name: '图片清晰度选项', exact: true });
  await expect(qualityOptions).toBeVisible();
  const columns = await qualityOptions.evaluate(
    (element) => getComputedStyle(element).gridTemplateColumns,
  );
  expect(columns.split(' ')).toHaveLength(3);
  const chrome = await node.evaluate((element) => {
    const style = getComputedStyle(element);
    return { shadow: style.boxShadow };
  });
  expect(chrome.shadow).not.toMatch(/0px 0px 0px 2px/);
  expect(chrome.shadow).not.toMatch(/0px 0px 0px 3px/);
  expect(chrome.shadow).not.toMatch(/8px 22px/);
  for (const theme of ['default', 'light', 'eye-care', 'dark', 'sepia', 'contrast']) {
    await page.evaluate((value) => {
      for (const element of [document.documentElement, document.querySelector('.app-shell')!]) {
        if (value === 'default') element.removeAttribute('data-theme');
        else element.setAttribute('data-theme', value);
      }
    }, theme);
    await page.screenshot({
      path: `../../.data/canvas-optimization-review/theme-${theme}.png`,
      animations: 'disabled',
    });
    const bounds = await node.boundingBox();
    expect(bounds!.height).toBeCloseTo(initial!.height, 1);
    expect(bounds!.width).toBeCloseTo(initial!.width, 1);
  }
  expect(errors).toEqual([]);
});

test('资源预览按衍生图加载，筛选不改变返回项目且跨页前保存', async ({ page }) => {
  const resourceAssets = (['image', 'video', 'audio', 'text'] as const).map((mediaType) => ({
    id: `review-${mediaType}`,
    name: `${mediaType}-review`,
    mediaType,
    mimeType:
      mediaType === 'text'
        ? 'text/plain'
        : `${mediaType}/${mediaType === 'image' ? 'jpeg' : mediaType === 'video' ? 'webm' : 'wav'}`,
    contentUrl: `/v1/assets/review-${mediaType}/content`,
    sizeBytes: 2048,
    status: 'ready',
    tags: [],
    ownerId: 'e2e-user',
    projectId: project.id,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    source: 'upload',
    metadata: { width: mediaType === 'image' ? 800 : 1200, height: 600 },
  }));
  const contentRequests: string[] = [];
  await mockApi(page.context());
  await page.context().route('**/v1/assets/*/content**', async (route) => {
    const url = new URL(route.request().url());
    contentRequests.push(url.pathname + url.search);
    const asset = resourceAssets.find((candidate) => url.pathname.includes(candidate.id))!;
    if (asset.mediaType === 'text')
      return route.fulfill({ contentType: 'text/plain', body: '这是一段可检查的文本摘录。' });
    if (url.searchParams.has('derivative') || asset.mediaType === 'image')
      return route.fulfill({ contentType: 'image/jpeg', body: reviewPoster });
    return route.fulfill({
      contentType: asset.mimeType,
      body: asset.mediaType === 'video' ? validWebm : validWav,
    });
  });
  await page.context().route('**/v1/account/resources**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/content')) {
      contentRequests.push(url.pathname + url.search);
      const asset = resourceAssets.find((candidate) => url.pathname.includes(candidate.id))!;
      if (asset.mediaType === 'text')
        return route.fulfill({ contentType: 'text/plain', body: '这是一段可检查的文本摘录。' });
      if (url.searchParams.has('derivative') || asset.mediaType === 'image')
        return route.fulfill({ contentType: 'image/jpeg', body: reviewPoster });
      return route.fulfill({
        contentType: asset.mimeType,
        body: asset.mediaType === 'video' ? validWebm : validWav,
      });
    }
    const selected = resourceAssets.find((candidate) => url.pathname.endsWith(candidate.id));
    await json(
      route,
      selected
        ? { asset: selected, versions: [] }
        : { assets: resourceAssets, total: 4, page: 1, pageSize: 24 },
    );
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await page.getByRole('textbox', { name: '提示词', exact: true }).fill('离开前必须保存');
  await page.getByRole('button', { name: '账户菜单' }).click();
  const resourcesPagePromise = page.waitForEvent('popup');
  await page.getByRole('menuitem', { name: '我的资源', exact: true }).click();
  const resourcesPage = await resourcesPagePromise;
  await expect(page).toHaveURL(projectPath);
  await expect(resourcesPage).toHaveURL(/resources\?returnProjectId=project-smoke/);
  await expect(resourcesPage.locator('.mg-resource-item')).toHaveCount(4);
  await expect(resourcesPage.getByText('这是一段可检查的文本摘录。')).toBeVisible();
  await expect
    .poll(() =>
      resourcesPage
        .locator('.mg-thumbnail img')
        .evaluateAll((images) =>
          images.every((image) => (image as HTMLImageElement).naturalWidth > 0),
        ),
    )
    .toBe(true);
  expect(contentRequests.some((url) => url.includes('derivative=poster'))).toBe(true);
  expect(contentRequests.some((url) => url.includes('derivative=waveform'))).toBe(true);
  expect(contentRequests.some((url) => /review-(video|audio)\/content$/.test(url))).toBe(false);
  await resourcesPage.getByRole('combobox', { name: '所属项目' }).click();
  await resourcesPage.getByRole('option', { name: project.name, exact: true }).click();
  await resourcesPage.getByRole('combobox', { name: '所属项目' }).click();
  await resourcesPage.getByRole('option', { name: '全部项目', exact: true }).click();
  const back = resourcesPage.getByRole('link', { name: /返回项目/ });
  await expect(back).toHaveAttribute('href', projectPath);
  await resourcesPage.screenshot({ path: '../../.data/canvas-optimization-review/resources.png' });
  await resourcesPage.locator('.mg-resource-item').filter({ hasText: 'image-review' }).click();
  await expect(resourcesPage.getByRole('dialog')).toBeVisible();
  await resourcesPage.getByRole('button', { name: '下一个资源' }).click();
  await expect(resourcesPage.getByRole('dialog').locator('video')).toBeVisible();
  await resourcesPage.keyboard.press('Escape');
  await expect(resourcesPage.getByRole('dialog')).toHaveCount(0);
  await back.click();
  await expect(resourcesPage).toHaveURL(projectPath);
  await page.locator('.flow-generate-node').click();
  await expect(page.getByRole('textbox', { name: '提示词', exact: true })).toHaveValue(
    '离开前必须保存',
  );
});

test('主页进入工作台和项目深链，并在刷新后恢复画布', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByRole('heading', { level: 1, name: 'LoveTV' })).toBeVisible();
  await expect(page.getByLabel('多模态生成工作流预览')).toBeVisible();
  await expect(page.getByRole('paragraph').filter({ hasText: '连接已授权的 API' })).toContainText(
    '连接已授权的 API，在同一张画布组织提示词与参考资料。',
  );

  await page.getByRole('link', { name: '进入工作台', exact: true }).click();
  await expect(page).toHaveURL('/workspace');
  await expect(page.getByRole('heading', { name: '项目工作台' })).toBeVisible();
  await expect(page.getByRole('link', { name: project.name, exact: true })).toBeVisible();
  const projectSearch = page.getByRole('searchbox', { name: '搜索项目' });
  await projectSearch.focus();
  await expect
    .poll(() => projectSearch.evaluate((element) => getComputedStyle(element).outlineStyle))
    .toBe('none');

  await page.getByRole('link', { name: project.name, exact: true }).click();
  await expect(page).toHaveURL(projectPath);
  await expect(page.getByRole('region', { name: '工作流画布' })).toBeVisible();

  await page.reload();
  await expect(page).toHaveURL(projectPath);
  await expect(page.getByRole('region', { name: '工作流画布' })).toBeVisible();
});

test('主菜单支持键盘关闭、当前页高亮，并可进入设置和错误页面', async ({ page }) => {
  await page.goto('/');

  const menuTrigger = page.getByRole('button', { name: '打开主菜单' });
  await menuTrigger.click();
  let menu = page.getByRole('dialog', { name: 'LoveTV' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('link', { name: /主页/ })).toHaveAttribute('aria-current', 'page');
  await expect(menu.getByRole('link', { name: /主页/ })).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(menuTrigger).toBeFocused();

  await menuTrigger.click();
  menu = page.getByRole('dialog', { name: 'LoveTV' });
  await menu.getByRole('link', { name: /设置/ }).click();
  await expect(page).toHaveURL('/settings');
  await expect(page.getByRole('heading', { name: 'New API 与模型设置' })).toBeVisible();

  await page.goto('/not-a-real-page');
  await expect(page.getByRole('heading', { name: '页面不存在' })).toBeVisible();
  await expect(page.getByText('/not-a-real-page')).toBeVisible();

  await page.goto('/projects/missing-project');
  await expect(page.getByRole('heading', { name: '项目不存在' })).toBeVisible();
  await expect(page.getByText('无法访问项目 missing-project。')).toBeVisible();
});

test('starts with the resource library and workflow canvas visible', async ({ page }) => {
  await page.goto(projectPath);

  await expect(page.getByRole('button', { name: '打开主菜单' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: '资源类型' })).toBeVisible();
  await expect(page.getByRole('region', { name: '工作流画布' })).toBeVisible();
  await expect(page.getByText('从一个节点开始')).toBeVisible();
  const resourceSearch = page.locator('.search-field input');
  await resourceSearch.focus();
  await expect(resourceSearch).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(resourceSearch).toHaveCSS('box-shadow', 'none');
  const resourceSearchStyle = await resourceSearch.evaluate((element) => ({
    background: getComputedStyle(element).backgroundColor,
    outline: getComputedStyle(element).outlineStyle,
    parentShadow: getComputedStyle(element.parentElement!).boxShadow,
  }));
  expect(resourceSearchStyle).toMatchObject({
    background: 'rgba(0, 0, 0, 0)',
    outline: 'none',
  });
  expect(resourceSearchStyle.parentShadow).not.toBe('none');
});

test('keeps mobile header and node tools inside the viewport', async ({ page }) => {
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(projectPath);

    await expect(page.getByRole('region', { name: '工作流画布' })).toBeVisible();
    const layout = await page.evaluate(() => ({
      viewportWidth: window.innerWidth,
      clientWidth: document.documentElement.clientWidth,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
    }));
    expect(layout.documentWidth, `document overflow at ${width}px`).toBeLessThanOrEqual(
      layout.clientWidth,
    );
    expect(layout.bodyWidth, `body overflow at ${width}px`).toBeLessThanOrEqual(layout.clientWidth);

    const chrome = [
      page.locator('.resource-filter-field'),
      page.getByRole('button', { name: '画布编辑工具' }),
      page.locator('.canvas-node-tools'),
    ];
    for (const container of chrome) {
      await expect(container).toBeVisible();
      const bounds = await container.boundingBox();
      expect(bounds).not.toBeNull();
      expect(
        bounds!.x,
        `left overflow for ${await container.getAttribute('class')}`,
      ).toBeGreaterThanOrEqual(0);
      expect(
        bounds!.x + bounds!.width,
        `right overflow for ${await container.getAttribute('class')}`,
      ).toBeLessThanOrEqual(layout.clientWidth);
    }

    const resourceFilter = page.locator('.resource-filter-field');
    await resourceFilter.getByRole('combobox', { name: '资源类型' }).focus();
    await expect(resourceFilter).toHaveCSS('box-shadow', /0px 0px 0px 3px/);
    const resourceFilterBounds = await resourceFilter.boundingBox();
    const resourceSelectBounds = await resourceFilter
      .getByRole('combobox', { name: '资源类型' })
      .boundingBox();
    expect(resourceFilterBounds).not.toBeNull();
    expect(resourceSelectBounds).not.toBeNull();
    if (resourceFilterBounds && resourceSelectBounds) {
      expect(resourceSelectBounds.x).toBeGreaterThanOrEqual(resourceFilterBounds.x);
      expect(resourceSelectBounds.x + resourceSelectBounds.width).toBeLessThanOrEqual(
        resourceFilterBounds.x + resourceFilterBounds.width,
      );
    }

    await page.getByRole('button', { name: '画布编辑工具' }).hover();
    const toolCluster = page.locator('.topbar-tool-cluster');
    const commandButton = toolCluster.getByRole('button', { name: '打开命令面板' });
    await commandButton.focus();
    await expect(commandButton).toBeFocused();

    const nodeTools = page.locator('.canvas-node-tools');
    await expect(nodeTools).toHaveCSS('overflow-x', 'auto');
    const firstNodeButton = nodeTools.getByRole('button').first();
    const lastNodeButton = nodeTools.getByRole('button').last();
    await expect(firstNodeButton).toBeVisible();
    await nodeTools.evaluate((element) => {
      element.scrollLeft = element.scrollWidth - element.clientWidth;
    });
    await expect(lastNodeButton).toBeVisible();
    const lastButtonBounds = await lastNodeButton.boundingBox();
    const toolsBounds = await nodeTools.boundingBox();
    expect(lastButtonBounds).not.toBeNull();
    expect(toolsBounds).not.toBeNull();
    expect(lastButtonBounds!.x).toBeGreaterThanOrEqual(toolsBounds!.x);
    expect(lastButtonBounds!.x + lastButtonBounds!.width).toBeLessThanOrEqual(
      toolsBounds!.x + toolsBounds!.width,
    );
  }
});

test('keeps the narrow project menu visible inside the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(projectPath);

  await page.getByRole('button', { name: '打开项目集合' }).click();
  const menu = page.getByRole('menu', { name: '项目集合' });
  await expect(menu).toBeVisible();
  const menuBounds = await menu.boundingBox();
  expect(menuBounds).not.toBeNull();
  expect(menuBounds!.x).toBeGreaterThanOrEqual(0);
  expect(menuBounds!.x + menuBounds!.width).toBeLessThanOrEqual(320);
});

test('独立登录页支持键盘和浏览器返回，不锁住工作台焦点', async ({ page }) => {
  await page.goto(projectPath);

  await page.getByRole('button', { name: '账户菜单' }).click();
  await page.getByRole('menuitem', { name: '退出登录' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'LoveTV' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('link', { name: '进入工作台', exact: true }).click();
  const trigger = page.locator('.mc-workspace-heading').getByRole('button', { name: '新建项目' });
  await trigger.click();
  await expect(page.getByRole('heading', { name: '使用 New API 登录' })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/auth/login');
  expect(new URL(page.url()).searchParams.get('next')).toBe('/workspace?create=1');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('密码', { exact: true })).toHaveCount(0);
  const loginAction = page.getByRole('button', { name: '使用 New API 登录' });
  await loginAction.focus();
  await expect(loginAction).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: '使用 New API 登录' })).toBeVisible();
  await expect(loginAction).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL('/workspace');
  await expect(page.getByRole('heading', { name: '项目工作台' })).toBeVisible();
  await expect(trigger).toBeEnabled();
  await expect(page.locator('.mc-page-shell')).not.toHaveAttribute('inert');
});

test('匿名新建项目在登录后恢复表单，显式提交才创建并进入画布', async ({ page }) => {
  // 认证回跳和创建均使用本地夹具，不访问真实 New API 或创建真实项目。
  await page.goto(projectPath);
  await page.getByRole('button', { name: '账户菜单' }).click();
  await page.getByRole('menuitem', { name: '退出登录' }).click();
  await expect(page).toHaveURL('/');
  /** 记录创建调用，验证认证成功不会自动重放用户写入。 */
  const projectPosts: Array<{ authorization?: string; body: unknown }> = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/v1/projects' && request.method() === 'POST') {
      projectPosts.push({
        authorization: request.headers().authorization,
        body: request.postDataJSON(),
      });
    }
  });
  await page.getByRole('link', { name: '进入工作台', exact: true }).click();
  await page.locator('.mc-workspace-heading').getByRole('button', { name: '新建项目' }).click();
  const loginHeading = page.getByRole('heading', { name: '使用 New API 登录' });
  await expect(loginHeading).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/auth/login');
  expect(new URL(page.url()).searchParams.get('next')).toBe('/workspace?create=1');
  expect(projectPosts).toHaveLength(0);
  await expect(page.getByRole('button', { name: '使用 New API 登录' })).toBeEnabled();
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('密码', { exact: true })).toHaveCount(0);
  await page.evaluate(() => {
    window.localStorage.setItem(
      'multimodal-canvas:auth-session',
      JSON.stringify({
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        user: {
          id: 'e2e-user',
          email: 'e2e@example.com',
          role: 'user',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    );
  });
  await page.goto('/workspace?create=1');
  const createDialog = page.getByRole('dialog', { name: '新建项目' });
  await expect(createDialog).toBeVisible();
  await expect(loginHeading).toHaveCount(0);
  await expect(page).toHaveURL('/workspace');
  expect(projectPosts).toHaveLength(0);
  await createDialog.getByLabel('项目名称').fill(project.name);
  await createDialog.getByRole('button', { name: '创建项目', exact: true }).click();
  await expect(page).toHaveURL(projectPath);
  await expect(page.locator('.react-flow')).toBeVisible();
  expect(projectPosts).toEqual([{ authorization: undefined, body: { name: project.name } }]);
});

test('exports the workflow JSON and result ZIP from the header menu', async ({ page }) => {
  await page.goto(projectPath);

  const exportButton = page.getByRole('button', { name: /^导出$/ });
  await expect(exportButton).toBeEnabled();
  await exportButton.click();
  await expect(page.getByRole('menu', { name: '导出选项' })).toBeVisible();

  const workflowDownload = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: /工作流 JSON/ }).click();
  const workflow = await workflowDownload;
  expect(workflow.suggestedFilename()).toBe('Smoke.workflow.json');

  await exportButton.click();
  const resultsDownload = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: /结果 ZIP/ }).click();
  const results = await resultsDownload;
  expect(results.suggestedFilename()).toBe('Smoke.results.zip');
});

test('adds a generate node from the canvas toolbar', async ({ page }) => {
  await page.goto(projectPath);

  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  const generatedNode = page.locator('.flow-generate-node');
  await expect(generatedNode).toHaveCount(1);
  await expect(generatedNode.getByRole('group', { name: '节点操作：文字生成节点' })).toBeVisible();
  await expect(page.getByRole('region', { name: '文字生成节点生成设置' })).toBeVisible();
});

test('supports theme/sidebar controls, node body connections, and stable node dimensions', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 1000 });
  await openCanvasResourcePanel(page);

  await page.getByRole('button', { name: '新建图片生成节点' }).click();
  await page.locator('.resource-panel input[type="file"]').setInputFiles({
    name: 'body-reference.png',
    mimeType: 'image/png',
    buffer: validPng,
  });
  const assetCard = page
    .locator('.asset-card')
    .filter({ has: page.getByRole('button', { name: '预览 body-reference.png', exact: true }) });
  await expect(assetCard).toBeVisible();
  await expect
    .poll(() =>
      nodeByLabel(page, 'body-reference.png')
        .locator('img')
        .evaluate((image: HTMLImageElement) => image.naturalWidth),
    )
    .toBe(1);
  await moveNode(page, nodeByLabel(page, 'body-reference.png'), 180, 170);

  const source = nodeByLabel(page, 'body-reference.png');
  const target = nodeByLabel(page, '图片生成节点');
  await focusCanvas(page);
  const sourceHandle = source.locator('.react-flow__handle.source');
  await sourceHandle.hover();
  const sourceBox = await sourceHandle.boundingBox();
  const targetBox = await target.boundingBox();
  expect(sourceBox).not.toBeNull();
  expect(targetBox).not.toBeNull();
  if (!sourceBox || !targetBox) return;
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {
    steps: 20,
  });
  await page.mouse.up();
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);

  const before = await target.evaluate((node: HTMLElement) => ({
    width: node.offsetWidth,
    height: node.offsetHeight,
  }));
  await target.click();
  await expect(page.locator('.node-quick-editor')).toBeVisible();
  await expect(page.locator('.inspector-panel textarea')).toHaveCount(0);
  // 节点已取消四角缩放；选中和打开编辑器必须保留节点尺寸及连线。
  await expect(page.locator('.react-flow__resize-control')).toHaveCount(0);
  await expect(target.locator('.flow-node-handle')).toHaveCount(2);
  await expect(target.locator('.flow-node-handle--left')).toHaveCount(1);
  await expect(target.locator('.flow-node-handle--right')).toHaveCount(1);
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);
  await expect
    .poll(() =>
      target.evaluate((node: HTMLElement) => ({
        width: node.offsetWidth,
        height: node.offsetHeight,
      })),
    )
    .toEqual(before);

  await page.getByRole('button', { name: '外观', exact: true }).first().click();
  const appearance = page.getByRole('dialog', { name: '主题、画布背景与连接线' });
  await appearance.getByRole('tab', { name: '背景', exact: true }).click();
  await appearance.getByRole('button', { name: '空白', exact: true }).click();
  await expect(page.locator('.react-flow__background')).toHaveCount(0);
  await appearance.getByRole('button', { name: '点', exact: true }).click();
  await expect(page.locator('.react-flow__background')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await selectTheme(page, '深色');
  await expect(page.locator('.app-shell')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('button', { name: '折叠资源栏' }).click();
  await expect(page.locator('.resource-panel')).toHaveClass(/is-collapsed/);
});

for (const width of [1440, 1024, 390]) {
  test(`生成节点选中描边与顶部悬浮操作 ${width}`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto(projectPath);
    await page.getByRole('button', { name: '新建图片生成节点' }).click();
    const node = page.locator('.flow-generate-node');
    const placeholder = node.locator('.flow-node-placeholder');
    await expect(placeholder).toBeVisible();
    const appearance = await node.evaluate((element) => {
      const style = getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      const controls = element
        .querySelector('.flow-node-floating-controls')!
        .getBoundingClientRect();
      return {
        border: style.borderTopWidth,
        shadow: style.boxShadow,
        padding: style.paddingTop,
        controlsAbove: controls.bottom <= bounds.top + 1,
        fillsWidth:
          Math.abs(
            (element.querySelector('.flow-node-placeholder') as HTMLElement).offsetWidth -
              element.clientWidth,
          ) <= 1,
        fillsHeight:
          Math.abs(
            (element.querySelector('.flow-node-placeholder') as HTMLElement).offsetHeight -
              element.clientHeight,
          ) <= 1,
      };
    });
    expect(appearance).toMatchObject({
      border: '3px',
      padding: '0px',
      controlsAbove: true,
      fillsWidth: true,
      fillsHeight: true,
    });
    expect(appearance.shadow).not.toBe('none');
    await page.screenshot({ path: testInfo.outputPath('node-floating-controls.png') });
    await node.getByRole('button', { name: '停用节点' }).click();
    await expect(node).toHaveAttribute('aria-disabled', 'true');
    await node.getByRole('button', { name: '启用节点' }).click();
    await expect(node).toHaveAttribute('aria-disabled', 'false');
    await node.getByRole('button', { name: /^删除节点：/ }).click();
    await expect(page.locator('.flow-generate-node')).toHaveCount(0);
    await page.getByRole('button', { name: '节点工具', exact: true }).hover();
    await page.getByRole('button', { name: '画布撤销', exact: true }).click();
    await expect(page.locator('.flow-generate-node')).toHaveCount(1);
    expect(errors).toEqual([]);
  });
}

async function openSettingsFromAccountMenu(page: Page) {
  const trigger = page.getByRole('button', { name: '账户菜单', exact: true });
  await trigger.hover();
  const menu = page.getByRole('menu', { name: '账户操作', exact: true });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: '设置', exact: true }).click();
  return trigger;
}

test('settings are truly modal and contained on desktop and narrow viewports', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto(projectPath);
  await selectTheme(page, '深色');

  const trigger = await openSettingsFromAccountMenu(page);
  let dialog = page.getByRole('dialog', { name: 'New API 与模型' });
  let overlay = page.locator('.settings-backdrop');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(overlay).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(dialog.getByRole('button', { name: '关闭设置' })).toBeFocused();

  const desktopModalState = await page.evaluate(() => {
    const panel = document.querySelector<HTMLElement>('.settings-panel');
    const backdrop = document.querySelector<HTMLElement>('.settings-backdrop');
    return {
      bodyOverflow: getComputedStyle(document.body).overflow,
      htmlOverflow: getComputedStyle(document.documentElement).overflow,
      panelBackground: panel ? getComputedStyle(panel).backgroundColor : '',
      panelZIndex: panel ? Number(getComputedStyle(panel).zIndex) : 0,
      backdropZIndex: backdrop ? Number(getComputedStyle(backdrop).zIndex) : 0,
    };
  });
  expect(desktopModalState).toMatchObject({
    bodyOverflow: 'hidden',
    htmlOverflow: 'hidden',
    panelBackground: 'rgb(26, 32, 40)',
  });
  expect(desktopModalState.panelZIndex).toBeGreaterThan(desktopModalState.backdropZIndex);

  await page.evaluate(() => {
    (window as Window & { backgroundPointerDown?: boolean }).backgroundPointerDown = false;
    document.querySelector('.react-flow__pane')?.addEventListener(
      'pointerdown',
      () => {
        (window as Window & { backgroundPointerDown?: boolean }).backgroundPointerDown = true;
      },
      { once: true },
    );
  });
  await overlay.click({ position: { x: 12, y: 12 } });
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(
    await page.evaluate(
      () => (window as Window & { backgroundPointerDown?: boolean }).backgroundPointerDown,
    ),
  ).toBe(false);

  await openSettingsFromAccountMenu(page);
  dialog = page.getByRole('dialog', { name: 'New API 与模型' });
  const defaultsTab = dialog.getByRole('tab', { name: '节点默认' });
  await defaultsTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('tab', { name: '画布外观' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(defaultsTab).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 640 });
    await page.goto(projectPath);
    const canvasMenuTrigger = page.getByRole('button', { name: '打开画布菜单', exact: true });
    await canvasMenuTrigger.click();
    const canvasMenu = page.getByRole('dialog', { name: '画布菜单', exact: true });
    await canvasMenu.getByRole('button', { name: '打开设置', exact: true }).click();
    dialog = page.getByRole('dialog', { name: 'New API 与模型' });
    overlay = page.locator('.settings-backdrop');
    await expect(dialog).toBeVisible();
    await expect(overlay).toBeVisible();
    await expect(dialog.getByRole('button', { name: '关闭设置' })).toBeFocused();

    const metrics = await dialog.evaluate((panel) => {
      const rect = panel.getBoundingClientRect();
      const style = getComputedStyle(panel);
      return {
        bodyOverflow: getComputedStyle(document.body).overflow,
        htmlOverflow: getComputedStyle(document.documentElement).overflow,
        clientHeight: panel.clientHeight,
        clientWidth: panel.clientWidth,
        height: rect.height,
        left: rect.left,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        right: rect.right,
        scrollHeight: panel.scrollHeight,
        scrollWidth: panel.scrollWidth,
        viewportHeight: window.innerHeight,
        viewportWidth: window.innerWidth,
      };
    });
    expect(metrics.bodyOverflow).toBe('hidden');
    expect(metrics.htmlOverflow).toBe('hidden');
    // 居中设置对话框在窄屏保留上下各 12px 的边距。
    expect(metrics.height).toBeLessThanOrEqual(metrics.viewportHeight - 24);
    expect(metrics.left).toBeGreaterThanOrEqual(0);
    expect(metrics.right).toBeLessThanOrEqual(metrics.viewportWidth);
    expect(metrics.clientWidth).toBeGreaterThanOrEqual(metrics.scrollWidth);
    expect(metrics.overflowX).toBe('hidden');
    expect(metrics.overflowY).toBe('hidden');
    await dialog.getByRole('tab', { name: '节点默认' }).click();
    const content = dialog.getByRole('tabpanel', { name: '节点默认' });
    await expect(content).toHaveCSS('overflow-y', 'auto');
    const headerBefore = await dialog.locator('.settings-header').boundingBox();
    const scrollTop = await content.evaluate((panel) => {
      panel.scrollTop = 120;
      return panel.scrollTop;
    });
    expect(scrollTop).toBeGreaterThan(0);
    expect(await dialog.locator('.settings-header').boundingBox()).toEqual(headerBefore);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(canvasMenuTrigger).toBeFocused();
  }
});

for (const [device, width] of [
  ['桌面', 1440],
  ['手机', 390],
] as const) {
  test(`项目内上传自动添加来源节点并在刷新后恢复（${device}）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await mockApi(page, unexpectedRequests.get(page), [personalAsset]);
    const mobile = device === '手机';
    await openCanvasResourcePanel(page, mobile);

    const projectOnly = page.getByRole('checkbox', { name: '仅显示当前项目资源' });
    const personalPreview = page.getByRole('button', { name: `预览 ${personalAsset.name}` });
    await expect(projectOnly).toBeChecked();
    await expect(personalPreview).toHaveCount(0);

    const files = [
      {
        name: 'story.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('A short story reference.'),
      },
      { name: 'reference.png', mimeType: 'image/png', buffer: validPng },
    ];
    const sourceNodes = page.locator('.flow-asset-node:not(.flow-generate-node)');
    await expect(page.locator('.flow-generate-node')).toHaveCount(1);
    await expect(sourceNodes).toHaveCount(0);
    const viewport = page.locator('.react-flow__viewport');
    const transformBeforeUpload = await viewport.evaluate(
      (element) => getComputedStyle(element).transform,
    );

    const saved = waitForCanvasResponse(page, 'PATCH');
    await page.locator('.resource-panel input[type="file"]').setInputFiles(files);
    await expect(
      page.getByText(`${files.length} 个资源已加入项目并添加到画布`, { exact: true }),
    ).toBeVisible();
    await expect(sourceNodes).toHaveCount(files.length);
    if (mobile) {
      await expect(page.getByRole('dialog', { name: '全部资源' })).toBeHidden();
    }
    const { canvas } = (await (await saved).json()) as { canvas: CanvasDocument };
    await expect(viewport).toHaveCSS('transform', transformBeforeUpload);
    await expect(page.locator('.node-quick-editor')).toHaveCount(0);
    for (const { name } of files) await expect(nodeByLabel(page, name)).toBeInViewport();
    if (mobile) {
      await page.getByRole('button', { name: '打开全部资源', exact: true }).click();
    }
    for (const { name } of files) {
      await expect(page.getByRole('button', { name: `预览 ${name}`, exact: true })).toBeVisible();
    }
    const savedSources = canvas.nodes.filter((node) => node.data.mode === 'source');
    expect(savedSources.map((node) => node.data.label)).toEqual(files.map((file) => file.name));

    await expect(personalPreview).toHaveCount(0);
    await projectOnly.uncheck();
    await expect(personalPreview).toBeVisible();
    await projectOnly.check();
    await expect(personalPreview).toHaveCount(0);
    if (mobile) {
      await page.getByRole('button', { name: '关闭全部资源', exact: true }).click();
      await expect(page.getByRole('dialog', { name: '全部资源' })).toBeHidden();
    } else {
      const undoSaved = waitForCanvasResponse(page, 'PATCH');
      await page.getByRole('button', { name: '节点工具', exact: true }).hover();
      await page.getByRole('button', { name: '画布撤销', exact: true }).click();
      await expect(sourceNodes).toHaveCount(0);
      await expect(page.locator('.flow-generate-node')).toHaveCount(1);
      for (const { name } of files) {
        await expect(page.getByRole('button', { name: `预览 ${name}`, exact: true })).toBeVisible();
      }
      await undoSaved;

      const redoSaved = waitForCanvasResponse(page, 'PATCH');
      await page.getByRole('button', { name: '节点工具', exact: true }).hover();
      await page.getByRole('button', { name: '画布重做', exact: true }).click();
      await expect(sourceNodes).toHaveCount(files.length);
      await redoSaved;
    }

    const restored = waitForCanvasResponse(page, 'GET');
    await page.reload();
    const { canvas: restoredCanvas } = (await (await restored).json()) as {
      canvas: CanvasDocument;
    };
    expect(
      restoredCanvas.nodes.filter((node) => node.data.mode === 'source').map((node) => node.id),
    ).toEqual(savedSources.map((node) => node.id));
    await expect(sourceNodes).toHaveCount(files.length);
    for (const { name } of files) await expect(nodeByLabel(page, name)).toBeVisible();
  });
}

test('资源卡片拖入画布不复制来源节点，仍可手动添加', async ({ page }) => {
  await mockApi(page, unexpectedRequests.get(page), [{ ...personalAsset, projectId: project.id }]);
  await openCanvasResourcePanel(page);
  const sourceNodes = page.locator('.flow-asset-node:not(.flow-generate-node)');
  const assetCard = page
    .locator('.asset-card')
    .filter({ has: page.getByRole('button', { name: `预览 ${personalAsset.name}`, exact: true }) });
  await expect(assetCard).toBeVisible();
  await expect(sourceNodes).toHaveCount(0);
  await assetCard.dragTo(page.locator('.canvas-area'));
  await expect(sourceNodes).toHaveCount(0);
  await assetCard.getByRole('button', { name: `添加 ${personalAsset.name} 到画布` }).click();
  await expect(sourceNodes).toHaveCount(1);
  await expect(nodeByLabel(page, personalAsset.name)).toBeVisible();
});

test('connects three image references to one video generation node', async ({ page }) => {
  await page.setViewportSize({ width: 1800, height: 1400 });
  await openCanvasResourcePanel(page);

  const names = ['character.png', 'style.png', 'frame.png'];
  const sourceNodes = page.locator('.flow-asset-node:not(.flow-generate-node)');
  for (const [index, name] of names.entries()) {
    await page.locator('.resource-panel input[type="file"]').setInputFiles({
      name,
      mimeType: 'image/png',
      buffer: validPng,
    });
    await expect(
      page
        .locator('.asset-card')
        .filter({ has: page.getByRole('button', { name: `预览 ${name}`, exact: true }) }),
    ).toBeVisible();
    await expect(sourceNodes).toHaveCount(index + 1);
  }

  await page.getByRole('button', { name: '新建视频生成节点' }).click();
  await expectOmniOnly(page.locator('.node-quick-editor'));
  const videoNode = nodeByLabel(page, '视频生成节点');
  await expect(videoNode).toHaveCount(1);
  await moveNode(page, videoNode, 1100, 500);
  for (const [index, name] of names.entries()) {
    await expect
      .poll(() =>
        nodeByLabel(page, name)
          .locator('img')
          .evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBe(1);
    await moveNode(page, nodeByLabel(page, name), 180, 120 + index * 400);
  }

  await focusCanvas(page);
  await expect(page.locator('.node-quick-editor')).toHaveCount(0);
  await page.getByRole('button', { name: '自动适配缩放' }).click();

  const sourceHandle = (index: number) =>
    sourceNodes.nth(index).locator('.react-flow__handle.source');
  const targetHandle = () => videoNode.locator('.flow-node-handle--left');

  const connect = async (
    source: ReturnType<typeof sourceHandle>,
    target: ReturnType<typeof targetHandle>,
  ) => {
    await focusCanvas(page);
    await expect(page.locator('.node-quick-editor')).toHaveCount(0);
    await source.hover();
    const sourceBox = await source.boundingBox();
    const targetBox = await target.boundingBox();
    expect(sourceBox).not.toBeNull();
    expect(targetBox).not.toBeNull();
    if (!sourceBox || !targetBox) return;
    const sourcePoint = {
      x: sourceBox.x + sourceBox.width / 2,
      y: sourceBox.y + sourceBox.height / 2,
    };
    const targetPoint = {
      x: targetBox.x + targetBox.width / 2,
      y: targetBox.y + targetBox.height / 2,
    };
    await page.mouse.move(sourcePoint.x, sourcePoint.y);
    await page.mouse.down();
    await page.mouse.move(targetPoint.x, targetPoint.y, { steps: 24 });
    await page.mouse.up();
  };

  await connect(sourceHandle(0), targetHandle());
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);
  await connect(sourceHandle(1), targetHandle());
  await expect(page.locator('.react-flow__edge')).toHaveCount(2);
  await connect(sourceHandle(2), targetHandle());

  await expect(page.locator('.react-flow__edge')).toHaveCount(3);

  const selectedEdge = page.locator('.react-flow__edge').first();
  const edgeEffect = selectedEdge.locator('.canvas-edge-effect-meteor');
  await expect(edgeEffect).toHaveCount(1);
  await expect(edgeEffect).toHaveCSS('pointer-events', 'none');
  const effectGeometry = await selectedEdge.evaluate((edge) => {
    const basePath = edge.querySelector('.react-flow__edge-path')!.getAttribute('d');
    // 浏览器会规范化 path() 的数字与空白；用同一 CSS 解析器比较真实运动路径。
    const expected = document.createElement('div');
    expected.style.offsetPath = `path(${JSON.stringify(basePath)})`;
    return {
      basePath,
      fallbackPath: edge.querySelector('.canvas-edge-meteor-fallback')?.getAttribute('d'),
      motionPath: edge.querySelector<SVGGElement>('.canvas-edge-meteor-motion')?.style.offsetPath,
      expectedMotionPath: expected.style.offsetPath,
    };
  });
  expect(effectGeometry.basePath).toBeTruthy();
  expect(effectGeometry.fallbackPath).toBe(effectGeometry.basePath);
  expect(effectGeometry.expectedMotionPath).not.toBe('');
  expect(effectGeometry.motionPath).toBe(effectGeometry.expectedMotionPath);
  // 多条曲线在目标端交叠，点击靠近来源的可见线段，避免命中其他连接。
  const edgePoint = await selectedEdge
    .locator('.react-flow__edge-interaction')
    .evaluate((element) => {
      const path = element as SVGPathElement;
      for (let index = 1; index < 20; index++) {
        const point = path.getPointAtLength((path.getTotalLength() * index) / 20);
        const transformed = new DOMPoint(point.x, point.y).matrixTransform(path.getScreenCTM()!);
        if (
          document.elementFromPoint(transformed.x, transformed.y)?.closest('.react-flow__edge') ===
          path.closest('.react-flow__edge')
        )
          return { x: transformed.x, y: transformed.y };
      }
      throw new Error('没有可点击的未遮挡连接线段');
    });
  await page.mouse.click(edgePoint.x, edgePoint.y);
  await expect(selectedEdge).toHaveClass(/selected/);

  const selectedEdgeStyles = await selectedEdge.evaluate((edge) => {
    const path = edge.querySelector<SVGPathElement>('.react-flow__edge-path');
    const effect = edge.querySelector<SVGGElement>('.canvas-edge-meteor-motion');
    const shell = document.querySelector<HTMLElement>('.app-shell');
    if (!path || !effect || !shell) return null;

    const colorProbe = document.createElement('span');
    colorProbe.style.color = 'var(--mc-accent-strong)';
    shell.append(colorProbe);
    const accentStrong = getComputedStyle(colorProbe).color;
    colorProbe.remove();

    const style = getComputedStyle(path);
    return {
      accentStrong,
      animationDuration: getComputedStyle(effect).animationDuration,
      animationName: getComputedStyle(effect).animationName,
      stroke: style.stroke,
      strokeWidth: style.strokeWidth,
    };
  });
  expect(selectedEdgeStyles).not.toBeNull();
  if (!selectedEdgeStyles) return;
  expect(Number.parseFloat(selectedEdgeStyles.animationDuration)).toBeGreaterThan(0);
  expect(selectedEdgeStyles.animationName).not.toBe('none');
  expect(selectedEdgeStyles.stroke).toBe(selectedEdgeStyles.accentStrong);
  await expect(selectedEdge.locator('.react-flow__edge-path')).toHaveCSS('stroke-width', '4px');
});

test('connects mixed text, image, and audio references to one video generation node', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 1400 });
  await openCanvasResourcePanel(page);

  const references = [
    {
      name: 'scene-notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('A spoken scene description.'),
      role: 'prompt',
    },
    { name: 'reference-style.png', mimeType: 'image/png', buffer: validPng, role: 'style' },
    { name: 'voice-track.wav', mimeType: 'audio/wav', buffer: validWav, role: 'audioTrack' },
  ] as const;

  const sourceNodes = page.locator('.flow-asset-node:not(.flow-generate-node)');
  for (const [index, reference] of references.entries()) {
    await page.locator('.resource-panel input[type="file"]').setInputFiles(reference);
    await expect(
      page
        .locator('.asset-card')
        .filter({ has: page.getByRole('button', { name: `预览 ${reference.name}`, exact: true }) }),
    ).toBeVisible();
    await expect(sourceNodes).toHaveCount(index + 1);
  }

  await page.getByRole('button', { name: '新建视频生成节点' }).click();
  await expectOmniOnly(page.locator('.node-quick-editor'));
  const videoNode = nodeByLabel(page, '视频生成节点');
  await expect(videoNode).toHaveCount(1);
  // 视频节点放在来源右侧，避免图片卡片遮挡统一左侧输入口。
  await moveNode(page, videoNode, 1100, 500);

  for (const [index, reference] of references.entries()) {
    await moveNode(page, nodeByLabel(page, reference.name), 180, 120 + index * 400);
  }

  await focusCanvas(page);
  await page.getByRole('button', { name: '自动适配缩放' }).click();
  const sourceHandle = (index: number) =>
    sourceNodes.nth(index).locator('.react-flow__handle.source');
  const targetHandle = videoNode.locator('.flow-node-handle--left');

  const connect = async (sourceIndex: number) => {
    await sourceHandle(sourceIndex).hover();
    const sourceBox = await sourceHandle(sourceIndex).boundingBox();
    const targetBox = await targetHandle.boundingBox();
    expect(sourceBox).not.toBeNull();
    expect(targetBox).not.toBeNull();
    if (!sourceBox || !targetBox) return;
    await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + targetBox.height / 2, {
      steps: 24,
    });
    await page.mouse.up();
  };

  for (const index of references.keys()) {
    await connect(index);
    await expect(page.locator('.react-flow__edge')).toHaveCount(index + 1);
  }
  await focusCanvas(page);
  await page.getByRole('button', { name: '自动适配缩放' }).click();
  await expect(page.locator('.react-flow__edge')).toHaveCount(3);
});

test('overrides a node model and displays the completed run result', async ({ page }) => {
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();

  const modelSelect = page.getByRole('combobox', { name: /^模型：/ });
  await expect(modelSelect).toBeVisible();
  await modelSelect.click();
  await page.getByRole('option', { name: 'Mock Text v2' }).click();
  await expect(page.getByRole('combobox', { name: '模型：Mock Text v2' })).toBeVisible();

  const prompt = page.getByRole('textbox', { name: '提示词', exact: true });
  await expect(prompt).toBeVisible();
  await prompt.fill('验证模型覆盖后的生成结果');
  const runResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(response.url()).pathname),
  );
  await page.getByRole('button', { name: '生成', exact: true }).click();
  const completedRun = ((await (await runResponse).json()) as { run: RunRecord }).run;
  expect(completedRun).toMatchObject({
    modelAlias: 'mock-text-v2',
    status: 'succeeded',
    result: { summary: 'Mock 结果已归档', asset: { version: 1 } },
  });
  const resultNode = page.locator('.flow-generate-node');
  await expect(resultNode.locator('.flow-node-preview')).toBeVisible();
  await expect(resultNode.locator('.artifact-preview-text-body')).toContainText(
    '这是根据“验证模型覆盖后的生成结果”生成的真实文本结果。',
  );
  await expect(resultNode.getByRole('img', { name: '运行成功' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: '文字生成节点 已完成' })).toBeVisible();
});

test('未设类型默认时新节点沿用同类模型及凭据，刷新后保留', async ({ page }) => {
  /** 记录浏览器运行错误；业务请求全部由合成 API 响应。 */
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await page.getByRole('combobox', { name: /^模型：/ }).click();
  await page.getByRole('option', { name: 'Mock Text v2', exact: true }).click();
  await expect(page.getByRole('combobox', { name: '模型：Mock Text v2' })).toBeVisible();

  await focusCanvas(page);
  await page.getByRole('button', { name: '新建图片生成节点' }).click();
  await expect(page.getByRole('combobox', { name: /^模型：/ })).not.toHaveAccessibleName(
    '模型：Mock Text v2',
  );
  await page.getByRole('combobox', { name: /^模型：/ }).click();
  await page.getByRole('option', { name: 'Mock Image', exact: true }).click();
  await focusCanvas(page);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await expect(page.getByRole('combobox', { name: '模型：Mock Text v2' })).toBeVisible();

  /** 先等待包含模型和来源凭据的画布成功保存，再刷新验证持久化。 */
  const saved = page.waitForResponse((response) => {
    if (
      response.request().method() !== 'PATCH' ||
      new URL(response.url()).pathname !== `/v1/projects/${project.id}/canvas`
    )
      return false;
    const canvas = response.request().postDataJSON() as CanvasDocument;
    return (
      canvas.nodes.filter((node) => node.data.modelAlias === 'mock-text-v2').length === 2 &&
      canvas.nodes
        .filter((node) => node.data.mediaType === 'text')
        .every((node) => node.data.credentialId === fixtureCredentialId)
    );
  });
  await page.getByRole('textbox', { name: '提示词', exact: true }).fill('刷新后新建仍沿用同类模型');
  await saved;
  await page.reload();
  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await expect(page.getByRole('combobox', { name: '模型：Mock Text v2' })).toBeVisible();
  await page
    .getByRole('textbox', { name: '提示词', exact: true })
    .fill('复用的模型用于真实运行参数');
  const submitted = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(request.url()).pathname),
  );
  await page.getByRole('button', { name: '生成', exact: true }).click();
  expect((await submitted).postDataJSON()).toMatchObject({
    modelAlias: 'mock-text-v2',
    credentialId: fixtureCredentialId,
  });
  await focusCanvas(page);
  await page.getByRole('button', { name: '新建图片生成节点' }).click();
  await expect(page.getByRole('combobox', { name: '模型：Mock Image' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('模型目录首个有效清晰度比例和默认 10 秒写入新节点，保存刷新与生成提交保持一致', async ({
  page,
}) => {
  /** 清晰度跳过目录旧档后采用首项，比例采用目录首项，时长默认 10 秒。 */
  await page.route('**/v1/models*', (route) =>
    json(route, {
      models: [
        {
          id: 'mock-video',
          name: 'Mock Video',
          credentialId: fixtureCredentialId,
          mediaTypes: ['video'],
          capabilities: {
            resolutions: ['1440p', '2160p', '720p'],
            aspectRatios: ['1:1', '4:3', '16:9'],
            durations: [2, 6, 10],
          },
        },
      ],
    }),
  );
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建视频生成节点' }).click();
  await page.getByRole('combobox', { name: /^模型：/ }).click();
  await page
    .getByRole('listbox', { name: '模型选项', exact: true })
    .getByRole('option')
    .filter({ has: page.getByText('Mock Video', { exact: true }) })
    .click();
  await focusCanvas(page);
  await page.getByRole('button', { name: '新建视频生成节点' }).click();
  const editor = page.locator('.node-quick-editor');
  const summary = editor.getByRole('button', { name: '媒体参数', exact: true });
  const panel = page.getByRole('region', { name: '生成参数', exact: true });
  const resolutions = panel.getByRole('group', { name: '视频清晰度', exact: true });
  const defaultResolution = resolutions.getByRole('button', { name: '720p', exact: true });
  const defaultRatio = panel
    .getByRole('group', { name: '视频比例', exact: true })
    .getByRole('button', { name: '1:1', exact: true });
  await expect(summary).toHaveText('720p · 1:1 · 10s');
  await summary.click();
  await expect(resolutions.getByRole('button', { name: /^\d+[pk]$/i })).toHaveText([
    '360p',
    '480p',
    '720p',
    '768p',
    '1080p',
    '2K',
    '4K',
  ]);
  await expect(defaultResolution).toHaveAttribute('aria-pressed', 'true');
  await expect(defaultRatio).toHaveAttribute('aria-pressed', 'true');
  await panel.getByRole('button', { name: '收起媒体参数', exact: true }).click();
  await expect(panel).toBeHidden();
  const saved = page.waitForResponse((response) => {
    if (
      response.request().method() !== 'PATCH' ||
      new URL(response.url()).pathname !== `/v1/projects/${project.id}/canvas`
    )
      return false;
    const canvas = response.request().postDataJSON() as CanvasDocument;
    return canvas.nodes.some((node) => node.data.prompt === '目录参数必须保存并用于生成');
  });
  await editor
    .getByRole('textbox', { name: '提示词', exact: true })
    .fill('目录参数必须保存并用于生成');
  const savedCanvas = ((await (await saved).json()) as { canvas: CanvasDocument }).canvas;
  const savedNode = savedCanvas.nodes.at(-1)!;
  expect(savedNode.data.parameters).toEqual({
    resolution: '720p',
    aspectRatio: '1:1',
    duration: 10,
  });
  await page.reload();
  await page.locator('.flow-generate-node').last().click();
  await expect(summary).toHaveText('720p · 1:1 · 10s');
  await summary.click();
  await expect(defaultResolution).toHaveAttribute('aria-pressed', 'true');
  await expect(defaultRatio).toHaveAttribute('aria-pressed', 'true');
  await panel.getByRole('button', { name: '收起媒体参数', exact: true }).click();
  await expect(panel).toBeHidden();
  const submitted = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(request.url()).pathname),
  );
  await editor.getByRole('button', { name: '生成', exact: true }).click();
  expect((await submitted).postDataJSON().parameters).toEqual({
    prompt: '目录参数必须保存并用于生成',
    ...savedNode.data.parameters,
  });
});

test('生成按钮在创建中与运行中都能停止，停止后可重新生成', async ({ page }, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  let releaseCreate!: () => void;
  const creationGate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const runs = new Map<string, RunRecord>();
  const cancellations: string[] = [];
  let created = 0;
  await page.route('**/v1/nodes/*/runs', async (route) => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    const targetNodeId = new URL(request.url()).pathname.split('/')[3]!;
    const body = request.postDataJSON();
    const now = new Date().toISOString();
    created += 1;
    const run: RunRecord = {
      id: `synthetic-stop-${created}`,
      projectId: project.id,
      targetNodeId,
      status: 'running',
      progress: 10,
      attempt: 1,
      provider: 'mock',
      modelAlias: 'mock-image',
      snapshot: {
        projectId: project.id,
        canvasRevision: 1,
        targetNodeId,
        modelAlias: 'mock-image',
        parameters: body.parameters,
        submittedAt: now,
        nodes: [],
        edges: [],
        inputs: [],
      },
      createdAt: now,
      updatedAt: now,
    };
    runs.set(run.id, run);
    if (created === 1) await creationGate;
    await json(route, { run }, 202);
  });
  await page.route('**/v1/runs/synthetic-stop-**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const id = path.split('/')[3]!;
    const run = runs.get(id)!;
    if (path.endsWith('/cancel')) {
      expect(route.request().method()).toBe('POST');
      cancellations.push(id);
      runs.set(id, { ...run, status: 'cancelled', updatedAt: new Date().toISOString() });
    }
    await json(route, { run: runs.get(id) });
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建图片生成节点' }).click();
  const editor = page.locator('.node-quick-editor');
  await editor
    .getByRole('textbox', { name: '提示词', exact: true })
    .fill('Synthetic cancellation smoke test');
  await editor.getByRole('button', { name: '生成', exact: true }).click();
  await expect.poll(() => created).toBe(1);
  const stop = editor.getByRole('button', { name: '停止生成', exact: true });
  await expect(stop).toBeEnabled();
  await stop.click();
  let confirmation = page.getByRole('dialog', { name: '取消当前生成？' });
  await expect(confirmation).toBeVisible();
  await expect(confirmation).toContainText('视频任务一旦被上游受理，将继续等待成功回传或明确失败');
  await page.waitForTimeout(350);
  await page.screenshot({
    path: info.outputPath('node-stop-confirmation.png'),
    animations: 'disabled',
  });
  await confirmation.getByRole('button', { name: '继续生成' }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(stop).toBeEnabled();
  expect(cancellations).toEqual([]);
  await stop.click();
  confirmation = page.getByRole('dialog', { name: '取消当前生成？' });
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: '确认取消' }).click();
  await expect(editor.getByRole('button', { name: '停止中', exact: true })).toBeDisabled();
  expect(cancellations).toEqual([]);
  releaseCreate();
  await expect.poll(() => cancellations).toEqual(['synthetic-stop-1']);
  const generate = editor.getByRole('button', { name: '生成', exact: true });
  await expect(generate).toBeEnabled();
  await generate.click();
  await expect.poll(() => created).toBe(2);
  await expect(stop).toBeEnabled();
  await stop.click();
  confirmation = page.getByRole('dialog', { name: '取消当前生成？' });
  await confirmation.getByRole('button', { name: '确认取消' }).click();
  await expect.poll(() => cancellations).toEqual(['synthetic-stop-1', 'synthetic-stop-2']);
  await expect(generate).toBeEnabled();
  expect(created).toBe(2);
  expect(errors).toEqual([]);
});

test('退出登录在确认前保持当前会话，确认后只提交一次', async ({ page }, info) => {
  const errors: string[] = [];
  let logoutRequests = 0;
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/v1/auth/logout') {
      logoutRequests += 1;
    }
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(projectPath);
  const accountMenu = page.getByRole('button', { name: '账户菜单' });
  await accountMenu.click();
  await page.getByRole('menuitem', { name: '退出登录' }).click();
  let confirmation = page.getByRole('dialog', { name: '退出登录？' });
  await expect(confirmation).toBeVisible();
  await page.waitForTimeout(350);
  await page.screenshot({
    path: info.outputPath('logout-confirmation.png'),
    animations: 'disabled',
  });
  await confirmation.getByRole('button', { name: '继续使用' }).click();
  await expect(confirmation).toHaveCount(0);
  expect(logoutRequests).toBe(0);
  await expect(page).toHaveURL(projectPath);

  await accountMenu.click();
  await page.getByRole('menuitem', { name: '退出登录' }).click();
  confirmation = page.getByRole('dialog', { name: '退出登录？' });
  await confirmation.getByRole('button', { name: '退出登录' }).click();
  await expect.poll(() => logoutRequests).toBe(1);
  await expect(page).toHaveURL('/');
  await expect(page.getByRole('button', { name: '登录账户' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('四类节点都可以填写提示词、运行并显示对应结果预览', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(projectPath);

  const mediaCases = [
    { mediaType: '文字', resultSelector: '.flow-node-preview .artifact-preview-text-body' },
    { mediaType: '图片', resultSelector: '.flow-node-preview img' },
    { mediaType: '音频', resultSelector: '.flow-node-preview audio' },
    { mediaType: '视频', resultSelector: '.flow-node-preview video' },
  ] as const;

  for (const [index, { mediaType, resultSelector }] of mediaCases.entries()) {
    if (index > 0) {
      await focusCanvas(page);
      await expect(page.locator('.node-quick-editor')).toHaveCount(0);
    }
    await page.getByRole('button', { name: `新建${mediaType}生成节点` }).click();

    const node = nodeByLabel(page, `${mediaType}生成节点`).last();
    await expect(node).toBeVisible();
    await expect(page.getByRole('region', { name: `${mediaType}生成节点生成设置` })).toBeVisible();
    await resizeNode(page, node);
    /** 内容回显不能改变节点外框；只有用户拖拽允许修改尺寸。 */
    const initialNodeBounds = await node.evaluate((element) => ({
      width: (element as HTMLElement).offsetWidth,
      height: (element as HTMLElement).offsetHeight,
    }));

    const prompt = page.getByRole('textbox', { name: '提示词', exact: true });
    await expect(prompt).toBeVisible();
    await prompt.fill(`Playwright ${mediaType} 生成测试`);
    await expect(prompt).toHaveValue(`Playwright ${mediaType} 生成测试`);

    const audioRunRequest =
      mediaType === '音频'
        ? page.waitForRequest(
            (request) =>
              request.method() === 'POST' &&
              /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(request.url()).pathname),
          )
        : undefined;
    if (mediaType === '音频') {
      await page.getByRole('combobox', { name: /^模型：/ }).click();
      await page
        .getByRole('listbox', { name: '模型选项', exact: true })
        .getByRole('option')
        .filter({ has: page.getByText('Mock Audio', { exact: true }) })
        .click();
      await expect(page.getByRole('button', { name: '生成', exact: true })).toBeDisabled();
      await page.getByRole('button', { name: '媒体参数', exact: true }).click();
      await page.getByRole('textbox', { name: '音色', exact: true }).fill('alloy');
    }
    if (mediaType === '视频') {
      await page.getByRole('button', { name: '媒体参数', exact: true }).click();
      const durationPanel = page.getByRole('region', { name: '生成参数', exact: true });
      const slider = durationPanel
        .getByRole('group', { name: '视频时长', exact: true })
        .getByRole('slider', { name: '视频时长（秒）', exact: true });
      await expect(slider).toHaveAttribute('aria-valuenow', '10');
      await expect(slider).toHaveAttribute('aria-invalid', 'false');
      await slider.press('Home');
      for (let second = 5; second < 8; second++) await slider.press('ArrowRight');
      await expect(slider).toHaveAttribute('aria-valuenow', '8');
      await expect(slider).toHaveAttribute('aria-invalid', 'false');
      await slider.press('Escape');
      await expect(durationPanel).toBeHidden();
    }
    await page.getByRole('button', { name: '生成', exact: true }).click();
    if (audioRunRequest) {
      const body = (await audioRunRequest).postDataJSON();
      expect(body.parameters).toMatchObject({
        voice: 'alloy',
        prompt: 'Playwright 音频 生成测试',
      });
      expect(body.parameters.response_format).toBe('mp3');
      expect(body.parameters).not.toHaveProperty('speed');
    }

    await expect(node.getByRole('img', { name: '运行成功' })).toBeVisible();
    await expect(
      page.getByRole('status').filter({ hasText: `${mediaType}生成节点 已完成` }),
    ).toBeVisible();
    const result = node.locator(resultSelector);
    await expect(result).toHaveCount(1);
    await expect(node.locator('.flow-node-preview')).toBeVisible();
    const completedNodeBounds = await node.evaluate((element) => ({
      width: (element as HTMLElement).offsetWidth,
      height: (element as HTMLElement).offsetHeight,
    }));
    expect(completedNodeBounds).toEqual(initialNodeBounds);

    if (mediaType === '文字') {
      await expect(result).toContainText('生成的真实文本结果');
      await expect(node.locator('.artifact-preview-text-content')).toContainText(
        '生成的真实文本结果',
      );
    } else if (mediaType === '图片') {
      await expect
        .poll(() => result.evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBe(1);
      await expect
        .poll(() => node.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBe(1);
    } else {
      if (mediaType === '音频') await expect(result).toHaveAttribute('controls', '');
      else await expect(node.getByRole('button', { name: '播放视频', exact: true })).toBeVisible();
      await expect
        .poll(() =>
          result.evaluate((media: HTMLMediaElement) => ({
            readyState: media.readyState,
            networkState: media.networkState,
          })),
        )
        .toMatchObject({ readyState: expect.any(Number), networkState: expect.any(Number) });
      await expect
        .poll(() => result.evaluate((media: HTMLMediaElement) => media.readyState))
        .toBeGreaterThanOrEqual(1);
    }
  }
});

test('PC 音频参数显式输入、保存恢复并提交，桌面截图无布局或控制台错误', async ({
  page,
}, testInfo) => {
  /** 收集本用例错误及意外外部地址；所有 v1 请求仍由 beforeEach 的 Mock 路由响应。 */
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const blockedOrigins: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (
      ['http:', 'https:'].includes(url.protocol) &&
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    ) {
      blockedOrigins.push(url.origin);
      await route.abort('blockedbyclient');
      return;
    }
    await route.fallback();
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建音频生成节点' }).click();
  await page.getByRole('combobox', { name: /^模型：/ }).click();
  await page
    .getByRole('listbox', { name: '模型选项', exact: true })
    .getByRole('option')
    .filter({ has: page.getByText('Mock Audio', { exact: true }) })
    .click();

  const editor = page.locator('.node-quick-editor');
  const voice = editor.getByRole('textbox', { name: '音色', exact: true });
  const speed = editor.getByRole('spinbutton', { name: '语速', exact: true });
  const run = editor.getByRole('button', { name: '生成', exact: true });
  const syntheticVoice = 'synthetic/custom Voice-42';
  await editor.locator('textarea').fill('Playwright 音频参数保存恢复');
  await editor.getByRole('button', { name: '媒体参数', exact: true }).click();
  await expect(voice).toHaveValue('');
  await expect(voice).not.toHaveAttribute('required');
  await expect(speed).toHaveValue('');
  const panel = editor.getByRole('region', { name: '生成参数', exact: true });
  const formats = panel.getByRole('group', { name: '音频格式', exact: true });
  const mp3 = formats.getByRole('button', { name: 'MP3', exact: true });
  const wav = formats.getByRole('button', { name: 'WAV', exact: true });
  await expect(mp3).toHaveAttribute('aria-pressed', 'true');
  await expect(run).toBeEnabled();
  await voice.fill(syntheticVoice);
  await wav.click();
  await expect(wav).toHaveAttribute('aria-pressed', 'true');
  await expect(mp3).toHaveAttribute('aria-pressed', 'false');
  await speed.fill('4.001');
  await expect(speed).toHaveValue('4.001');
  await expect(speed).toHaveAttribute('aria-invalid', 'false');
  await expect(run).toBeEnabled();
  await speed.fill('0.25');
  await expect(run).toBeEnabled();
  await speed.fill('4');
  await expect(run).toBeEnabled();

  const savedResponse = page.waitForResponse((response) => {
    if (
      response.request().method() !== 'PATCH' ||
      new URL(response.url()).pathname !== `/v1/projects/${project.id}/canvas` ||
      response.status() !== 200
    )
      return false;
    const canvas = response.request().postDataJSON() as CanvasDocument;
    return canvas.nodes.some((node) => {
      const parameters = node.data.parameters;
      return (
        node.data.mediaType === 'audio' &&
        parameters?.voice === syntheticVoice &&
        parameters.response_format === 'wav' &&
        parameters.speed === 1.25
      );
    });
  });
  await speed.fill('1.25');
  await savedResponse;
  await page.reload();
  await nodeByLabel(page, '音频生成节点').click();
  await editor.getByRole('button', { name: '媒体参数', exact: true }).click();
  await expect(voice).toHaveValue(syntheticVoice);
  await expect(wav).toHaveAttribute('aria-pressed', 'true');
  await expect(mp3).toHaveAttribute('aria-pressed', 'false');
  await expect(speed).toHaveValue('1.25');
  await expect(run).toBeEnabled();

  /** 音色、格式组和语速各占一行，按钮保留在参数面板宽度内。 */
  const boxes = [];
  for (const control of [voice, formats, speed]) {
    await control.scrollIntoViewIfNeeded();
    const box = await control.boundingBox();
    const panelBox = await panel.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(panelBox!.x);
    expect(box!.x + box!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width);
    expect(box!.width).toBeGreaterThan(60);
    boxes.push(box!);
  }
  expect(boxes[0].width).toBeCloseTo(boxes[1].width, 0);
  expect(boxes[2].width).toBeCloseTo(boxes[1].width, 0);
  expect(boxes[1].y).toBeGreaterThan(boxes[0].y + boxes[0].height);
  expect(boxes[2].y).toBeGreaterThan(boxes[1].y + boxes[1].height);
  expect(boxes[0].x).toBeCloseTo(boxes[1].x, 0);
  expect(boxes[2].x).toBeCloseTo(boxes[1].x, 0);
  /** 保留可直接查看的 PNG 文件，附件引用文件而不内嵌截图字节。 */
  const audioScreenshotPath = testInfo.outputPath('audio-desktop.png');
  await page.screenshot({ path: audioScreenshotPath, fullPage: false, animations: 'disabled' });
  await testInfo.attach('audio-editor-desktop-1440x1000', {
    path: audioScreenshotPath,
    contentType: 'image/png',
  });

  await voice.fill('   ');
  await expect(voice).toHaveValue('');
  await expect(run).toBeEnabled();
  await voice.fill(syntheticVoice);
  const submittedRequest = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(request.url()).pathname),
  );
  await run.click();
  expect((await submittedRequest).postDataJSON().parameters).toEqual({
    prompt: 'Playwright 音频参数保存恢复',
    voice: syntheticVoice,
    response_format: 'wav',
    speed: 1.25,
  });
  await expect(page.getByRole('status').filter({ hasText: '音频生成节点 已完成' })).toBeVisible();
  await expect(page.locator('.flow-generate-node .flow-node-preview audio')).toHaveAttribute(
    'controls',
    '',
  );
  expect(blockedOrigins).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

for (const model of [
  'MiniMax-H3',
  'minimax-h3',
  'wan3.0-video',
  'doubao-seedance-2-0-260128',
  'doubao-seedance-2-5-260628',
  'seedance-2-0-mini-official',
  'seedance-2-0-fast-official',
  'seedance-2-0-official',
]) {
  test(`新建视频 ${model} 保存全能参考，切换模型不新增模式入口`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    const runRequests: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(request.url()).pathname)
      ) {
        runRequests.push(request.url());
      }
    });
    await page.route('**/v1/models*', (route) =>
      json(route, {
        models: [
          {
            id: model,
            name: model,
            credentialId: fixtureCredentialId,
            mediaTypes: ['video'],
          },
        ],
      }),
    );
    await page.setViewportSize({ width: 1440, height: 1000 });
    const savedVideos: CanvasDocument['nodes'][number]['data'][] = [];
    page.on('request', (request) => {
      if (
        request.method() !== 'PATCH' ||
        new URL(request.url()).pathname !== `/v1/projects/${project.id}/canvas`
      )
        return;
      const canvas = request.postDataJSON() as CanvasDocument;
      savedVideos.push(
        ...canvas.nodes.filter((node) => node.data.mediaType === 'video').map((node) => node.data),
      );
    });
    await page.goto(projectPath);
    await page.getByRole('button', { name: '新建视频生成节点' }).click();
    await page.getByRole('combobox', { name: /^模型：/ }).click();
    await page
      .getByRole('listbox', { name: '模型选项', exact: true })
      .getByRole('option')
      .filter({ has: page.getByText(model, { exact: true }) })
      .click();
    const editor = page.locator('.node-quick-editor');
    await editor.getByRole('button', { name: '媒体参数', exact: true }).click();
    const panel = page.getByRole('region', { name: '生成参数', exact: true });
    if (model === 'minimax-h3' || model === 'MiniMax-H3') {
      // 合成目录没有声明能力，两个别名都展示通用参数，模式不由模型名决定。
      const resolutions = panel.getByRole('group', { name: '视频清晰度', exact: true });
      const commonResolutions = ['360p', '480p', '720p', '768p', '1080p', '2K', '4K'];
      const shortcuts = resolutions.getByRole('button', { name: /^\d+[pk]$/i });
      await expect(shortcuts).toHaveText(commonResolutions);
      for (const label of commonResolutions) {
        await expect(resolutions.getByRole('button', { name: label, exact: true })).toBeEnabled();
      }
      const highDefinition = resolutions.getByRole('button', { name: '4K', exact: true });
      await highDefinition.click();
      await expect(highDefinition).toHaveAttribute('aria-pressed', 'true');
      await expect(panel).toBeVisible();
      const ratios = panel.getByRole('group', { name: '视频比例', exact: true });
      for (const name of ['16:9', '9:16', '1:1', '2:3', '3:2', '3:4', '4:3', '21:9', '自动比例']) {
        const ratio = ratios.getByRole('button', { name, exact: true });
        await expect(ratio).toBeVisible();
        await expect(ratio).toBeEnabled();
      }
      await expect(page.getByRole('listbox', { name: '视频比例选项', exact: true })).toHaveCount(0);
      await expect.poll(() => savedVideos.at(-1)?.parameters?.resolution).toBe('4k');
    } else if (model === 'wan3.0-video') {
      const duration = panel.getByRole('group', { name: '视频时长', exact: true });
      const input = duration.getByRole('spinbutton', { name: '自定义时长（秒）', exact: true });
      await expect(input).toHaveValue('10');
      const slider = duration.getByRole('slider', { name: '视频时长（秒）', exact: true });
      await expect(slider).toBeVisible();
      await expect(slider).toHaveAttribute('aria-valuemin', '5');
      await expect(slider).toHaveAttribute('aria-valuemax', '45');
      await expect(slider).toHaveAttribute('aria-orientation', 'horizontal');
      const savedAutomaticDuration = page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname === `/v1/projects/${project.id}/canvas` &&
          (response.request().postDataJSON() as CanvasDocument).nodes.some(
            (node) => node.data.parameters?.duration === -1,
          ),
      );
      const automatic = duration.getByRole('button', { name: '自动时长', exact: true });
      await automatic.click();
      const automaticCanvas = (
        (await (await savedAutomaticDuration).json()) as { canvas: CanvasDocument }
      ).canvas;
      expect(automaticCanvas.nodes.at(-1)?.data.parameters?.duration).toBe(-1);
      await expect(input).toHaveValue('-1');
      await expect(automatic).toHaveAttribute('aria-pressed', 'true');
      await expect(panel).toBeVisible();
    }

    await expectOmniOnly(editor);
    await expect.poll(() => savedVideos.at(-1)?.modelAlias).toBe(model);
    expect(savedVideos.every((data) => data.videoMode === 'omni_reference')).toBe(true);
    const savedParameters = savedVideos.at(-1)?.parameters;
    if (model === 'wan3.0-video') expect(savedParameters?.duration).toBe(-1);
    const restored = page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname === `/v1/projects/${project.id}/canvas`,
    );
    await page.reload();
    const restoredCanvas = (await (await restored).json()) as { canvas: CanvasDocument };
    const restoredVideo = restoredCanvas.canvas.nodes.at(-1)!.data;
    expect(restoredVideo.videoMode).toBe('omni_reference');
    expect(restoredVideo.modelAlias).toBe(model);
    expect(restoredVideo.parameters).toEqual(savedParameters);
    await nodeByLabel(page, '视频生成节点').click();
    await expectOmniOnly(editor);
    const screenshotPath = testInfo.outputPath('official-video-mode.png');
    await page.screenshot({ path: screenshotPath, animations: 'disabled' });
    await testInfo.attach('official-video-mode', {
      path: screenshotPath,
      contentType: 'image/png',
    });
    expect(runRequests).toEqual([]);
    expect(errors).toEqual([]);
  });
}

test('Moon 视频合同只允许已映射模式提交 Mock 生成', async ({ page }) => {
  const errors: string[] = [];
  const runRequests: Record<string, unknown>[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(request.url()).pathname)
    ) {
      runRequests.push(request.postDataJSON() as Record<string, unknown>);
    }
  });
  await page.route('**/v1/models*', (route) =>
    json(route, {
      models: ['sd2-930-fast', 'grok-v1.5-video', 'unverified-video-model'].map((id) => ({
        id,
        name: id,
        credentialId: fixtureCredentialId,
        mediaTypes: ['video'],
      })),
    }),
  );

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(projectPath);

  const createVideoNode = async (modelAlias: string) => {
    await page.getByRole('button', { name: '新建视频生成节点' }).click();
    const editor = page.locator('.node-quick-editor');
    await editor.getByRole('combobox', { name: /^模型：/ }).click();
    await page.getByRole('option', { name: modelAlias, exact: true }).click();
    await editor.getByRole('textbox', { name: '提示词' }).fill(`Mock preview for ${modelAlias}`);
    await expectOmniOnly(editor);
    return editor;
  };

  const budgetEditor = await createVideoNode('sd2-930-fast');
  const budgetRun = budgetEditor.getByRole('button', { name: '生成', exact: true });
  await expect(budgetRun).toBeEnabled();
  const budgetResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(response.url()).pathname),
  );
  await budgetRun.click();
  const budgetRequest = (await budgetResponse).request().postDataJSON() as Record<string, unknown>;
  expect(budgetRequest.modelAlias).toBe('sd2-930-fast');
  expect(runRequests).toHaveLength(1);
  await expect(page.getByRole('status').filter({ hasText: '视频生成节点 已完成' })).toBeVisible();
  await focusCanvas(page);

  const grokEditor = await createVideoNode('grok-v1.5-video');
  await grokEditor.getByRole('button', { name: '媒体参数', exact: true }).click();
  const settings = page.getByRole('region', { name: '生成参数', exact: true });
  const fullHd = settings
    .getByRole('group', { name: '视频清晰度', exact: true })
    .getByRole('button', { name: '1080p', exact: true });
  await fullHd.click();
  await expect(fullHd).toHaveAttribute('aria-pressed', 'true');
  const grokRun = grokEditor.getByRole('button', { name: '生成', exact: true });
  await expect(grokRun).toBeEnabled();
  const grokResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(response.url()).pathname),
  );
  await grokRun.click();
  const grokRequest = (await grokResponse).request().postDataJSON() as Record<string, unknown>;
  expect(grokRequest).toMatchObject({
    modelAlias: 'grok-v1.5-video',
    parameters: { resolution: '1080p' },
  });
  expect(runRequests).toHaveLength(2);

  const model = grokEditor.getByRole('combobox', { name: /^模型：/ });
  await model.click();
  await page.getByRole('option', { name: 'unverified-video-model', exact: true }).click();
  await expectOmniOnly(grokEditor);
  await expect(grokEditor.getByRole('button', { name: '生成', exact: true })).toBeDisabled();
  expect(runRequests).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('PC 视频仅显示清晰度比例时长，新建保存刷新与提交不填像素尺寸', async ({ page }, testInfo) => {
  /** 仅使用 beforeEach 的本地 Mock API，保存与运行请求不访问真实 Provider。 */
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建视频生成节点' }).click();
  await page.getByRole('combobox', { name: /^模型：/ }).click();
  await page
    .getByRole('listbox', { name: '模型选项', exact: true })
    .getByRole('option')
    .filter({ has: page.getByText('Mock Video', { exact: true }) })
    .click();
  const editor = page.locator('.node-quick-editor');
  const panel = page.getByRole('region', { name: '生成参数', exact: true });
  const width = panel.getByRole('spinbutton', { name: '宽度（像素）', exact: true });
  const height = panel.getByRole('spinbutton', { name: '高度（像素）', exact: true });
  const run = editor.getByRole('button', { name: '生成', exact: true });
  await editor.locator('textarea').fill('Playwright 视频像素尺寸');
  await editor.getByRole('button', { name: '媒体参数', exact: true }).click();
  await expect(width).toHaveCount(0);
  await expect(height).toHaveCount(0);
  await expect(run).toBeEnabled();
  const duration = panel.getByRole('group', { name: '视频时长', exact: true });
  const input = duration.getByRole('spinbutton', { name: '自定义时长（秒）', exact: true });
  const slider = duration.getByRole('slider', { name: '视频时长（秒）', exact: true });
  await expect(slider).toHaveAttribute('aria-valuenow', '10');
  await expect(slider).toHaveAttribute('aria-invalid', 'false');
  await page.screenshot({ path: testInfo.outputPath('video-default-10.png') });
  await slider.press('Home');
  for (let second = 5; second < 8; second++) await slider.press('ArrowRight');
  await expect(slider).toHaveAttribute('aria-valuenow', '8');
  await expect(slider).toHaveAttribute('aria-invalid', 'false');
  await expect(run).toBeEnabled();
  await slider.press('Escape');
  await expect(panel).toBeHidden();
  const savedDimensions = page.waitForResponse((response) => {
    if (
      response.request().method() !== 'PATCH' ||
      new URL(response.url()).pathname !== `/v1/projects/${project.id}/canvas` ||
      response.status() !== 200
    )
      return false;
    const canvas = response.request().postDataJSON() as CanvasDocument;
    return canvas.nodes.some(
      (node) =>
        node.data.mediaType === 'video' &&
        node.data.parameters?.duration === 8 &&
        node.data.parameters?.width === undefined &&
        node.data.parameters?.height === undefined,
    );
  });
  await editor.locator('textarea').fill('Playwright 视频参数');
  await savedDimensions;
  await page.reload();
  await nodeByLabel(page, '视频生成节点').click();
  await editor.getByRole('button', { name: '媒体参数', exact: true }).click();
  await expect(width).toHaveCount(0);
  await expect(height).toHaveCount(0);
  await expect(input).toHaveValue('8');
  await expect(
    panel
      .getByRole('group', { name: '视频清晰度', exact: true })
      .getByRole('button', { name: '480p', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(
    panel
      .getByRole('group', { name: '视频比例', exact: true })
      .getByRole('button', { name: '1:1', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await testInfo.attach('video-dimensions-desktop-1440x1000', {
    body: await page.screenshot({ fullPage: false, animations: 'disabled' }),
    contentType: 'image/png',
  });

  await expect(input).toHaveValue('8');
  await expect(run).toBeEnabled();
  const submittedRequest = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      /^\/v1\/nodes\/[^/]+\/runs$/.test(new URL(request.url()).pathname),
  );
  await run.click();
  expect((await submittedRequest).postDataJSON().parameters).toEqual({
    prompt: 'Playwright 视频参数',
    duration: 8,
    resolution: '480p',
    aspectRatio: '1:1',
  });
  await expect(page.getByRole('status').filter({ hasText: '视频生成节点 已完成' })).toBeVisible();
  await expect(
    page.locator('.flow-generate-node').getByRole('button', { name: '播放视频', exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
  { width: 390, height: 844 },
]) {
  test(`编辑器参数浮层和放大对话框 ${viewport.width}`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.setViewportSize(viewport);
    await page.goto(projectPath);
    await page.getByRole('button', { name: '新建视频生成节点' }).click();
    await page.getByRole('combobox', { name: /^模型：/ }).click();
    await page
      .getByRole('listbox', { name: '模型选项', exact: true })
      .getByRole('option')
      .filter({ has: page.getByText('Mock Video', { exact: true }) })
      .click();
    const editor = page.locator('.node-quick-editor');
    await editor.getByRole('textbox', { name: '提示词' }).fill('镜头缓缓掠过山间，晨光照亮林梢。');
    const summary = editor.getByRole('button', { name: '媒体参数', exact: true });
    await expect(summary).toHaveText('480p · 1:1 · 10s');
    const panel = page.getByRole('region', { name: '生成参数', exact: true });
    await expect(panel).toBeHidden();
    const before = await editor.boundingBox();
    await summary.click();
    await expect(panel).toBeVisible();
    expect((await editor.boundingBox())!.height).toBeCloseTo(before!.height, 0);
    const ratios = panel.getByRole('group', { name: '视频比例', exact: true });
    await expect(ratios.getByRole('button', { name: '1:1', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const resolution = panel.getByRole('group', { name: '视频清晰度', exact: true });
    const duration = panel.getByRole('group', { name: '视频时长', exact: true });
    const hd = resolution.getByRole('button', { name: '720p', exact: true });
    const slider = duration.getByRole('slider', { name: '视频时长（秒）', exact: true });
    /** 三组直接显示在参数卡内，纵向排列且横向不溢出。 */
    await expect(async () => {
      const [panelBox, ratioBox, resolutionBox, durationBox] = await Promise.all(
        [panel, ratios, resolution, duration].map((control) => control.boundingBox()),
      );
      expect(ratioBox!.y + ratioBox!.height).toBeLessThanOrEqual(resolutionBox!.y + 1);
      expect(resolutionBox!.y + resolutionBox!.height).toBeLessThanOrEqual(durationBox!.y + 1);
      for (const box of [ratioBox!, resolutionBox!, durationBox!]) {
        expect(box.x).toBeGreaterThanOrEqual(Math.max(panelBox!.x - 1, 0));
        expect(box.x + box.width).toBeLessThanOrEqual(
          Math.min(panelBox!.x + panelBox!.width + 1, viewport.width),
        );
      }
    }).toPass({ timeout: 5_000 });
    await hd.click();
    await expect(hd).toHaveAttribute('aria-pressed', 'true');
    await expect(panel).toBeVisible();
    await expect(page.getByRole('listbox', { name: '视频清晰度选项', exact: true })).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath('parameters-inline-video.png'),
      animations: 'disabled',
    });
    const wideRatio = ratios.getByRole('button', { name: '16:9', exact: true });
    await wideRatio.click();
    await expect(wideRatio).toHaveAttribute('aria-pressed', 'true');
    await expect(panel).toBeVisible();
    await expect(page.getByRole('listbox', { name: '视频比例选项', exact: true })).toHaveCount(0);
    await slider.press('Home');
    for (let second = 5; second < 8; second++) await slider.press('ArrowRight');
    await expect(slider).toHaveAttribute('aria-valuenow', '8');
    await slider.press('Escape');
    await expect(panel).toBeHidden();
    await expect(summary).toBeFocused();
    await page.mouse.move(1, 1);
    await expect(summary).toHaveText('720p · 16:9 · 8s');
    for (const theme of ['明亮', '深色']) {
      await selectTheme(page, theme);
      await expect
        .poll(() =>
          editor.evaluate(
            (el) =>
              getComputedStyle(el.querySelector('textarea')!).backgroundColor ===
              'rgba(0, 0, 0, 0)',
          ),
        )
        .toBe(true);
      await editor.getByRole('textbox', { name: '提示词' }).focus();
      /** 鼠标及键盘聚焦不产生提示词输入边框、描边或阴影。 */
      const promptFrame = await editor.getByRole('textbox', { name: '提示词' }).evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          border: style.borderTopColor,
          outline: style.outlineStyle,
          shadow: style.boxShadow,
        };
      });
      expect(promptFrame).toEqual({ border: 'rgba(0, 0, 0, 0)', outline: 'none', shadow: 'none' });
      await page.screenshot({
        path: testInfo.outputPath(`compact-${theme}.png`),
        animations: 'disabled',
      });
      await editor.getByRole('button', { name: '打开完整编辑器' }).click();
      const dialog = page.getByRole('dialog', { name: /视频生成节点 · 编辑设置/ });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('textbox', { name: '提示词' })).toBeFocused();
      expect(
        await dialog.getByRole('textbox', { name: '提示词' }).evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            border: style.borderTopColor,
            outline: style.outlineStyle,
            shadow: style.boxShadow,
          };
        }),
      ).toEqual({ border: 'rgba(0, 0, 0, 0)', outline: 'none', shadow: 'none' });
      const geometry = await dialog.evaluate((el) => ({
        left: el.getBoundingClientRect().left,
        right: el.getBoundingClientRect().right,
        top: el.getBoundingClientRect().top,
        bottom: el.getBoundingClientRect().bottom,
        width: el.clientWidth,
        contentWidth: el.scrollWidth,
        background: getComputedStyle(el).backgroundColor,
        inputBackground: getComputedStyle(el.querySelector('textarea')!).backgroundColor,
        wrapOverflow: getComputedStyle(el.closest('.ant-modal-wrap')!).overflowY,
        wrapScrollHeight: el.closest('.ant-modal-wrap')!.scrollHeight,
        wrapHeight: el.closest('.ant-modal-wrap')!.clientHeight,
        dialogScrollHeight: el.scrollHeight,
        dialogHeight: el.clientHeight,
        bodyOverflow: getComputedStyle(el.querySelector('.node-quick-editor-dialog-body')!)
          .overflowY,
      }));
      expect(geometry.left).toBeGreaterThanOrEqual(0);
      expect(geometry.right).toBeLessThanOrEqual(viewport.width);
      expect(geometry.top).toBeGreaterThanOrEqual(0);
      expect(geometry.bottom).toBeLessThanOrEqual(viewport.height);
      expect(geometry.contentWidth).toBeLessThanOrEqual(geometry.width);
      expect(geometry.inputBackground).toBe('rgba(0, 0, 0, 0)');
      expect(geometry.wrapOverflow).toBe('hidden');
      expect(geometry.wrapScrollHeight).toBeLessThanOrEqual(geometry.wrapHeight);
      expect(geometry.dialogScrollHeight).toBeLessThanOrEqual(geometry.dialogHeight);
      expect(geometry.bodyOverflow).toBe('auto');
      await dialog.getByRole('textbox', { name: '提示词' }).fill('Dialog 编辑后仍保留最新提示词。');
      await page.screenshot({
        path: testInfo.outputPath(`dialog-${theme}.png`),
        animations: 'disabled',
      });
      await dialog.getByRole('button', { name: '关闭编辑器' }).click();
      await expect(editor.getByRole('textbox', { name: '提示词' })).toHaveValue(
        'Dialog 编辑后仍保留最新提示词。',
      );
      await expect(editor.getByRole('button', { name: '打开完整编辑器' })).toBeFocused();
    }
    expect(errors).toEqual([]);
  });
}

test('普通输入节点放大编辑器将滚动限制在窗口内部', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(projectPath);
  await page.getByRole('button', { name: '新建文字生成节点' }).click();

  const editor = page.locator('.node-quick-editor');
  await editor
    .getByRole('textbox', { name: '提示词' })
    .fill('一段足够长的提示词，用于确认普通输入节点的放大窗口不会把滚动传递给外层。'.repeat(20));
  await editor.getByRole('button', { name: '打开完整编辑器' }).click();

  const dialog = page.getByRole('dialog', { name: /文字生成节点 · 编辑设置/ });
  await expect(dialog).toBeVisible();
  const geometry = await dialog.evaluate((element) => {
    const wrap = element.closest('.ant-modal-wrap')!;
    const body = element.querySelector('.node-quick-editor-dialog-body')!;
    const rect = element.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      dialogHeight: element.clientHeight,
      dialogScrollHeight: element.scrollHeight,
      wrapHeight: wrap.clientHeight,
      wrapScrollHeight: wrap.scrollHeight,
      wrapOverflow: getComputedStyle(wrap).overflowY,
      bodyOverflow: getComputedStyle(body).overflowY,
      bodyScrollHeight: body.scrollHeight,
      bodyHeight: body.clientHeight,
    };
  });
  expect(geometry.left).toBeGreaterThanOrEqual(0);
  expect(geometry.right).toBeLessThanOrEqual(1440);
  expect(geometry.top).toBeGreaterThanOrEqual(0);
  expect(geometry.bottom).toBeLessThanOrEqual(900);
  expect(geometry.wrapOverflow).toBe('hidden');
  expect(geometry.wrapScrollHeight).toBeLessThanOrEqual(geometry.wrapHeight);
  expect(geometry.dialogScrollHeight).toBeLessThanOrEqual(geometry.dialogHeight);
  // 窗口高度跟随内容，提示词自身是唯一滚动层，整窗不应再出现第二条滚动条。
  expect(geometry.bodyOverflow).toBe('auto');
  expect(geometry.bodyScrollHeight - geometry.bodyHeight).toBeLessThanOrEqual(1);
});

test('设置展示 New API 分组和四类默认模型，节点按显式所选模型运行', async ({ page }) => {
  await page.goto(projectPath);
  await openSettingsFromAccountMenu(page);

  const dialog = page.getByRole('dialog', { name: 'New API 与模型' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('cell', { name: 'alpha' })).toBeVisible();
  await expect(dialog.getByText(/Base URL|API Key|连接与 Key/)).toHaveCount(0);
  await dialog.getByRole('tab', { name: '节点默认' }).click();
  for (const mediaType of ['文字', '图片', '音频', '视频']) {
    await expect(dialog.getByRole('combobox', { name: mediaType })).toBeVisible();
  }
  await dialog.getByRole('button', { name: '关闭设置' }).click();

  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await page.getByRole('combobox', { name: /^模型：/ }).click();
  await page.getByRole('option', { name: 'Mock Text v2', exact: true }).first().click();
  const runResponse = page.waitForResponse(
    (response) =>
      /\/v1\/nodes\/[^/]+\/runs$/.test(new URL(response.url()).pathname) &&
      response.request().method() === 'POST',
  );
  const prompt = page.getByRole('textbox', { name: '提示词', exact: true });
  await expect(prompt).toBeVisible();
  await prompt.fill('验证默认模型切换后的新运行');
  await page.getByRole('button', { name: '生成', exact: true }).click();
  const run = (await (await runResponse).json()).run as RunRecord;

  expect(run.modelAlias).toBe('mock-text-v2');
  const resultNode = page.locator('.flow-generate-node');
  await expect(resultNode.locator('.flow-node-preview')).toBeVisible();
  await expect(resultNode.locator('.artifact-preview-text-body')).toContainText(
    '这是根据“验证默认模型切换后的新运行”生成的真实文本结果。',
  );
  await expect(page.getByRole('status').filter({ hasText: '文字生成节点 已完成' })).toBeVisible();
});

test('允许 Clipboard 权限时可以跨画布页面复制粘贴', async ({ page }) => {
  await page.goto(projectPath);
  await grantClipboardPermissions(page);

  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await expect(page.getByRole('region', { name: '文字生成节点生成设置' })).toBeVisible();
  await page.bringToFront();
  await page.keyboard.press('Control+c');
  await expect.poll(() => readSystemClipboard(page)).toContain('multimodal-canvas/clipboard');

  const secondPage = await page.context().newPage();
  try {
    await mockApi(secondPage);
    await secondPage.goto(projectPath);
    await expect(secondPage.getByText('从一个节点开始')).toBeVisible();
    await focusCanvas(secondPage);
    await secondPage.bringToFront();
    await secondPage.keyboard.press('Control+v');

    await expect(secondPage.locator('.flow-generate-node')).toHaveCount(1);
    await expect(nodeByLabel(secondPage, '文字生成节点')).toBeVisible();
  } finally {
    await secondPage.close();
  }
});

test('Clipboard 读取权限被拒绝时回退到内存剪贴板', async ({ page }) => {
  await page.goto(projectPath);
  await setClipboardPermission(page, 'clipboard-read', 'denied');
  await setClipboardPermission(page, 'clipboard-write', 'denied');

  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await expect(page.getByRole('region', { name: '文字生成节点生成设置' })).toBeVisible();
  await page.bringToFront();
  await page.keyboard.press('Control+c');
  await expect(page.locator('.flow-generate-node')).toHaveCount(1);

  await expect
    .poll(async () => {
      try {
        await readSystemClipboard(page);
        return 'granted';
      } catch {
        return 'denied';
      }
    })
    .toBe('denied');

  await page.keyboard.press('Control+v');
  await expect(page.locator('.flow-generate-node')).toHaveCount(2);
});

test('系统剪贴板是非法文本时回退到内存剪贴板', async ({ page }) => {
  await page.goto(projectPath);
  await grantClipboardPermissions(page);

  await page.getByRole('button', { name: '新建文字生成节点' }).click();
  await expect(page.getByRole('region', { name: '文字生成节点生成设置' })).toBeVisible();
  await page.bringToFront();
  await page.keyboard.press('Control+c');
  await expect.poll(() => readSystemClipboard(page)).toContain('multimodal-canvas/clipboard');

  await page.evaluate(async () => navigator.clipboard.writeText('plain text from outside the app'));
  await page.keyboard.press('Control+v');

  await expect(page.locator('.flow-generate-node')).toHaveCount(2);
});

/**
 * 安装“修改图片”验收夹具：一个已有回显的图片节点，以及一个正好占住其右侧
 * 首选位置的空图片节点，用于验证碰撞定位不会重叠。
 */
async function installImageEditFixture(page: Page, prompt = '换成夜景') {
  const mimeType = 'image/png';
  const asset: Asset = {
    id: 'image-edit-source-asset',
    name: 'source-photo.png',
    mediaType: 'image',
    mimeType,
    sizeBytes: validPng.byteLength,
    latestVersion: 1,
    status: 'ready',
    contentUrl: '/v1/assets/image-edit-source-asset/content',
    tags: [],
  };
  const blockerAsset: Asset = {
    id: 'image-edit-blocker-asset',
    name: 'blocker-photo.png',
    mediaType: 'image',
    mimeType,
    sizeBytes: validPng.byteLength,
    latestVersion: 1,
    status: 'ready',
    contentUrl: '/v1/assets/image-edit-blocker-asset/content',
    tags: [],
  };
  /** 兼容旧响应的运行态回显；扩展夹具不把 resultAsset 声明为持久化画布字段。 */
  const sourceData: CanvasDocument['nodes'][number]['data'] & { resultAsset: RunResultAsset } = {
    label: '原始图片',
    mediaType: 'image',
    mode: 'generate',
    prompt,
    assetId: asset.id,
    contentUrl: asset.contentUrl,
    mimeType,
    manualOutput: true,
    // 来源是已归档的生成结果时，编辑节点在创建时就能冻结明确的资产版本。
    resultAsset: {
      assetId: asset.id,
      version: 1,
      contentUrl: asset.contentUrl,
      mimeType,
      sizeBytes: asset.sizeBytes,
    },
  };
  const canvas: CanvasDocument = {
    revision: 0,
    edges: [],
    nodes: [
      {
        id: 'node-image-source',
        type: 'image',
        position: { x: 80, y: 140 },
        width: 400,
        height: 266,
        data: sourceData,
      },
      {
        id: 'node-image-blocker',
        type: 'image',
        position: { x: 528, y: 140 },
        width: 400,
        height: 266,
        data: {
          label: '占位图片',
          mediaType: 'image',
          mode: 'generate',
          assetId: blockerAsset.id,
          contentUrl: blockerAsset.contentUrl,
          mimeType,
          manualOutput: true,
        },
      },
    ],
  };
  await page.route('**/v1/projects/project-smoke/canvas', async (route) => {
    if (route.request().method() === 'GET') await json(route, { canvas });
    else await route.fallback();
  });
  const assets = [asset, blockerAsset];
  await page.route(/\/v1\/assets(?:\?.*)?$/, (route) =>
    json(route, { assets, total: assets.length, page: 1, pageSize: 48 }),
  );
  for (const item of assets) {
    const path = `/v1/assets/${item.id}`;
    await page.route(`**${path}/versions`, (route) =>
      json(route, {
        versions: [
          {
            id: `${item.id}-1`,
            assetId: item.id,
            version: 1,
            contentUrl: `${path}/versions/1/content`,
            createdAt: project.createdAt,
            sizeBytes: item.sizeBytes,
          },
        ],
      }),
    );
    for (const suffix of [
      'content',
      'derivatives/thumbnail',
      'versions/1/content',
      'versions/1/derivatives/thumbnail',
    ]) {
      await page.route(`**${path}/${suffix}**`, (route) =>
        route.fulfill({ contentType: mimeType, body: validPng }),
      );
    }
  }
  return { asset, blockerAsset, canvas };
}

for (const viewport of [
  { width: 1600, height: 900, name: '桌面宽屏', prompt: '' },
  { width: 1100, height: 1100, name: '方形画布', prompt: '换成夜景' },
]) {
  test(`修改图片：${viewport.name}新建节点并只把结果写入新节点`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    const runRequests: string[] = [];
    const thumbnails: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'GET' && path.endsWith('/derivatives/thumbnail'))
        thumbnails.push(path);
      if (request.method() === 'POST' && /\/v1\/nodes\/[^/]+\/runs$/.test(request.url())) {
        runRequests.push(request.url());
      }
    });
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await installImageEditFixture(page, viewport.prompt);
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(projectPath);

    const sourceNode = page.locator('.react-flow__node[data-id="node-image-source"]');
    const blockerNode = page.locator('.react-flow__node[data-id="node-image-blocker"]');
    await expect(sourceNode).toBeVisible();
    const original = sourceNode.locator('.flow-node-preview img').first();
    await expect(original).toHaveJSProperty('naturalWidth', 1);
    expect(thumbnails).toContain('/v1/assets/image-edit-source-asset/derivatives/thumbnail');
    const originalUrl = await original.getAttribute('src');
    expect(originalUrl).toMatch(/^blob:/);
    const sourceBoxBefore = await sourceNode.boundingBox();
    const blockerBoxBefore = await blockerNode.boundingBox();

    await sourceNode.click({ button: 'right' });
    const edit = page.getByRole('menuitem', { name: '修改图片' });
    await expect(edit).toBeVisible();
    await expect(edit).toBeEnabled();
    await edit.click();

    // 新节点使用全新 ID，画布节点数与显式来源边各增加一项。
    const editNode = page.locator('.react-flow__node[data-id^="node_image_generate"]');
    await expect(editNode).toHaveCount(1);
    await expect(editNode.getByRole('group', { name: '节点操作：修改 原始图片' })).toBeVisible();
    await expect(editNode).not.toHaveAttribute('data-id', 'node-image-source');
    await expect(page.locator('.react-flow__node')).toHaveCount(3);
    await expect(page.locator('.react-flow__edge')).toHaveCount(1);

    const editor = page.getByRole('region', { name: '修改 原始图片图片修改设置' });
    await expect(editor).toBeVisible();
    await expect(editor.getByRole('textbox', { name: '图片修改要求' })).toHaveValue('');
    await expect(editor.getByRole('button', { name: '生成', exact: true })).toBeDisabled();
    const readOnlySource = editor.getByRole('group', { name: '来源图（只读）' });
    await expect(readOnlySource).toContainText('原始图片');
    await expect(readOnlySource).toContainText('来源图固定版本：v1');
    await expect(readOnlySource.getByRole('img')).toHaveAttribute(
      'src',
      /\/v1\/assets\/image-edit-source-asset\/content/,
    );

    // 原节点位置与尺寸都不变，新节点避开已有节点。
    expect(await sourceNode.boundingBox()).toEqual(sourceBoxBefore);
    expect(await blockerNode.boundingBox()).toEqual(blockerBoxBefore);
    const editBox = await editNode.boundingBox();
    expect(editBox).not.toBeNull();
    expect(sourceBoxBefore).not.toBeNull();
    expect(blockerBoxBefore).not.toBeNull();
    if (editBox && sourceBoxBefore && blockerBoxBefore) {
      expect(editBox.x).toBeGreaterThan(sourceBoxBefore.x);
      const overlaps =
        editBox.x < blockerBoxBefore.x + blockerBoxBefore.width &&
        blockerBoxBefore.x < editBox.x + editBox.width &&
        editBox.y < blockerBoxBefore.y + blockerBoxBefore.height &&
        blockerBoxBefore.y < editBox.y + editBox.height;
      expect(overlaps).toBe(false);
    }

    expect(runRequests).toHaveLength(0);
    await editor.getByRole('textbox', { name: '图片修改要求' }).fill('换成夜景');
    await editor.getByRole('button', { name: '生成', exact: true }).click();
    await expect(page.getByText('修改 原始图片 已完成')).toBeVisible();
    expect(runRequests).toHaveLength(1);
    const result = editNode.locator('.flow-node-preview img').first();
    await expect(result).toHaveJSProperty('naturalWidth', 1);
    const editId = await editNode.getAttribute('data-id');
    expect(new URL(runRequests[0]!).pathname).toBe(`/v1/nodes/${editId}/runs`);
    expect(thumbnails).toContain(`/v1/assets/result-${editId}/versions/1/derivatives/thumbnail`);
    await expect(result).toHaveAttribute('src', /^blob:/);
    expect(await result.getAttribute('src')).not.toBe(originalUrl);
    await expect(original).toHaveAttribute('src', originalUrl!);
    expect(await sourceNode.boundingBox()).toEqual(sourceBoxBefore);

    await page.screenshot({ path: testInfo.outputPath(`image-edit-${viewport.name}.png`) });
    expect(errors).toEqual([]);
  });
}
