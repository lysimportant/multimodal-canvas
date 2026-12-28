import type { CanvasDocument, RunRecord } from '@multimodal-canvas/domain';
import { NewApiProvider, NewApiVideoProvider } from '@multimodal-canvas/providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryAiSettingsStore } from './fixtures/memory-ai-settings';
import { buildApp } from './fixtures/test-app';
import { MemoryAssetStore } from './assets';
import { MemoryAuthStore } from './auth-store';
import { AuthService } from './auth-service';
import { createNewApiRunExecutor } from './newapi-run-executor';
import { MemoryProjectStore } from './projects';
import { MemoryRunService } from './runs';

/** 只使用内存服务和 stub 供应商的图片参数端到端测试应用。 */
const apps: Array<ReturnType<typeof buildApp>> = [];

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('WORKER_PROVIDER', 'newapi');
  vi.stubEnv('API_JWT_SECRET', 'synthetic-image-size-jwt');
  vi.stubEnv('API_AUTH_TOKEN', '');
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllEnvs();
});

/** 构造已授权节点及可选参考图片；所有凭据和图片内容均为合成测试值。 */
async function setup(
  parameters: Record<string, unknown>,
  edit = false,
  modelAlias = 'gpt-image-2.5-sunburst',
) {
  const projectStore = new MemoryProjectStore();
  const assetStore = new MemoryAssetStore();
  const authStore = new MemoryAuthStore();
  const auth = new AuthService({ store: authStore, jwtSecret: 'synthetic-image-size-jwt' });
  const session = await auth.issueToken(
    await authStore.createUser({ email: 'image-size@example.test' }),
  );
  const ownerId = session.user.id;
  const project = await projectStore.create({ name: 'Image parameter test' }, { ownerId });
  const settingsStore = new MemoryAiSettingsStore('image-output-tests');
  settingsStore.update({
    baseUrl: 'https://newapi.example.test/v1',
    apiKey: 'synthetic-image-size-key',
  });
  const credential = settingsStore.listCredentials()[0]!;
  settingsStore.replaceModels(
    [...new Set(['gpt-image-2.5-sunburst', 'gpt-image-1', modelAlias])].map((id) => ({
      id,
      name: id,
      mediaTypes: ['image'],
      refreshedAt: '2026-09-29T00:00:00.000Z',
    })),
    credential.id,
  );
  const canvas: CanvasDocument = {
    revision: 0,
    nodes: [
      {
        id: 'image-target',
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: 'Synthetic target',
          mediaType: 'image',
          mode: 'generate',
          modelAlias,
          credentialId: credential.id,
          prompt: 'Create a portrait.',
          parameters,
        },
      },
    ],
    edges: [],
  };
  if (edit) {
    const asset = await assetStore.create({
      projectId: project.id,
      ownerId,
      name: 'reference.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('synthetic-reference-image'),
    });
    canvas.nodes.push({
      id: 'image-source',
      type: 'image',
      position: { x: -100, y: 0 },
      data: {
        label: 'Source',
        mode: 'source',
        mediaType: 'image',
        assetId: asset.id,
        mimeType: 'image/png',
      },
    });
    canvas.edges.push({
      id: 'reference-edge',
      sourceNodeId: 'image-source',
      sourceHandle: 'output:image',
      targetNodeId: 'image-target',
      targetHandle: 'input:referenceImage',
      order: 0,
    });
  }
  await projectStore.updateCanvas(project.id, canvas, { ownerId });
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      data: [{ b64_json: Buffer.from('synthetic-result-image').toString('base64') }],
    }),
  );
  const executor = createNewApiRunExecutor({
    settingsStore,
    providerFactory: {
      createStandard: (options) => new NewApiProvider({ ...options, fetchImpl }),
      createVideo: (options) => new NewApiVideoProvider({ ...options, fetchImpl }),
    },
  });
  const runService = new MemoryRunService({ providerName: 'newapi', stepDelayMs: 1 });
  const create = vi.spyOn(runService, 'create');
  const app = buildApp({
    logger: false,
    projectStore,
    assetStore,
    authStore,
    settingsStore,
    runService,
    runExecutor: executor,
  });
  apps.push(app);
  return {
    app,
    project,
    projectStore,
    ownerId,
    canvas,
    runService,
    create,
    fetchImpl,
    headers: { authorization: `Bearer ${session.accessToken}` },
  };
}

/** 只等待本地内存执行器，不会轮询任何外部供应商。 */
async function finished(service: MemoryRunService, id: string): Promise<RunRecord> {
  for (let i = 0; i < 200; i += 1) {
    const run = await service.get(id);
    if (run && ['succeeded', 'failed', 'cancelled'].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Synthetic run did not finish');
}

describe.each([false, true])('image output HTTP to provider (edit=%s)', (edit) => {
  it.each([
    ['1K', '576x1024'],
    ['2K', '1152x2048'],
    ['4K', '2160x3840'],
  ])(
    'keeps unrestricted %s in the canvas and run snapshot and sends exact portrait pixels',
    async (size, pixels) => {
      const parameters = { size, aspectRatio: '9:16' };
      const fixture = await setup(parameters, edit, '完全无限制-Z-Image');
      const saved = await fixture.projectStore.getCanvas(fixture.project.id, {
        ownerId: fixture.ownerId,
      });
      expect(saved?.nodes.find((node) => node.id === 'image-target')?.data.parameters).toEqual(
        parameters,
      );
      const response = await fixture.app.inject({
        method: 'POST',
        url: '/v1/nodes/image-target/runs',
        headers: fixture.headers,
        payload: { projectId: fixture.project.id },
      });
      expect(response.statusCode, response.body).toBe(202);
      const run = await finished(fixture.runService, response.json().run.id);
      expect(run.status, JSON.stringify(run.error)).toBe('succeeded');
      expect(run.snapshot.parameters).toEqual(parameters);
      expect(fixture.fetchImpl).toHaveBeenCalledOnce();
      const init = fixture.fetchImpl.mock.calls[0]![1]!;
      const body = edit
        ? Object.fromEntries((init.body as FormData).entries())
        : JSON.parse(init.body as string);
      expect(body).toMatchObject({ model: '完全无限制-Z-Image', size: pixels });
      for (const key of ['quality', 'resolution', 'aspectRatio', 'aspect_ratio', 'width', 'height'])
        expect(body).not.toHaveProperty(key);
    },
  );

  it.each([
    { quality: '4k', aspectRatio: '9:16' },
    { resolution: '4k', quality: 'xhigh', aspectRatio: '9:16' },
    { size: '2160x3840', quality: 'high' },
  ])('freezes saved parameters and sends their exact pixels once: %j', async (parameters) => {
    const fixture = await setup(parameters, edit);
    const before = await fixture.projectStore.getCanvas(fixture.project.id, {
      ownerId: fixture.ownerId,
    });
    const response = await fixture.app.inject({
      method: 'POST',
      url: '/v1/nodes/image-target/runs',
      headers: fixture.headers,
      payload: { projectId: fixture.project.id },
    });
    expect(response.statusCode, response.body).toBe(202);
    const run = await finished(fixture.runService, response.json().run.id);
    expect(run.status, JSON.stringify(run.error)).toBe('succeeded');
    expect(run.snapshot.parameters).toEqual(parameters);
    expect(fixture.fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fixture.fetchImpl.mock.calls[0]!;
    expect(url).toBe(`https://newapi.example.test/v1/images/${edit ? 'edits' : 'generations'}`);
    const body = edit
      ? Object.fromEntries((init!.body as FormData).entries())
      : JSON.parse(init!.body as string);
    expect(body.size).toBe('2160x3840');
    expect(body.quality).toBe(parameters.quality === '4k' ? undefined : parameters.quality);
    expect(body).not.toHaveProperty('aspect_ratio');
    expect(body).not.toHaveProperty('aspectRatio');
    expect(body).not.toHaveProperty('resolution');
    expect(
      await fixture.projectStore.getCanvas(fixture.project.id, { ownerId: fixture.ownerId }),
    ).toEqual(before);
  });
});
