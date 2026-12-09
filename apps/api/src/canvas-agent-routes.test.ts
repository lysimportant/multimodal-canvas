import type { FastifyInstance } from 'fastify';
import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import type { CanvasDocument, CanvasOperations, RunRecord } from '@multimodal-canvas/domain';

import { MemoryAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { MemoryAiSettingsStore } from './fixtures/memory-ai-settings';
import { buildApp, type BuildAppOptions } from './fixtures/test-app';
import type { MediaDerivative, MediaDerivativeGenerator } from './media';
import { MemoryProjectStore } from './projects';
import { MemoryRunService } from './runs';
import { createHash, randomUUID } from 'node:crypto';

const apps: FastifyInstance[] = [];
const clients: Client[] = [];
const modelAlias = 'synthetic-text-model';
const edge = {
  id: 'source-to-target',
  sourceNodeId: 'source',
  sourceHandle: 'output:text',
  targetNodeId: 'target',
  targetHandle: 'input:content',
  order: 0,
};

function generatedNode(id = 'target'): CanvasOperations['operations'][number] {
  return {
    type: 'create_node',
    node: {
      id,
      type: 'text',
      position: { x: 300, y: 0 },
      data: {
        label: '合成生成节点',
        mediaType: 'text',
        mode: 'generate',
        modelAlias,
        prompt: '概括输入内容',
        parameters: { temperature: 0.1 },
      },
    },
  };
}

function sourceNode(
  assetId: string,
  assetVersion = 1,
  nodeId = 'source',
): CanvasOperations['operations'][number] {
  return {
    type: 'create_node',
    assetVersion,
    node: {
      id: nodeId,
      type: 'text',
      position: { x: 0, y: 0 },
      data: { label: '合成输入', mediaType: 'text', mode: 'source', assetId },
    },
  };
}

function rawLocalPost(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: 'POST', headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () =>
        resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString() }),
      );
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end();
  });
}

async function call<T>(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toBeDefined();
  return result.structuredContent as T;
}

async function expectToolError(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  status: number,
  code: string,
) {
  const result = await client.callTool({ name, arguments: args });
  expect(result).toMatchObject({
    isError: true,
    structuredContent: { error: { status, code } },
  });
  return result;
}

/** 合成登录和业务数据只驻留内存；官方 SDK 连接每例独立的随机本机端口。 */
type FixtureOptions = Pick<
  BuildAppOptions,
  'logger' | 'observability' | 'mediaDerivativeGenerator' | 'newApiAccount'
>;
async function fixture(allowGeneration = true, extra: FixtureOptions = {}) {
  const context = new TestAuthContext();
  const session = await context.session({ email: 'canvas-agent@example.test', role: 'admin' });
  const headers = { authorization: `Bearer ${session.accessToken}` };
  const projectStore = new MemoryProjectStore();
  const assetStore = new MemoryAssetStore();
  const runService = new MemoryRunService({ stepDelayMs: 0 });
  const settingsStore = new MemoryAiSettingsStore();
  settingsStore.replaceModels([
    {
      id: modelAlias,
      name: 'Synthetic text',
      mediaTypes: ['text'],
      refreshedAt: new Date().toISOString(),
    },
  ]);
  const app = buildApp({
    logger: false,
    ...context.appOptions,
    projectStore,
    assetStore,
    runService,
    settingsStore,
    ...extra,
  });
  apps.push(app);
  async function createProject(name: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      headers,
      payload: { name },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ project: { id: string } }>().project.id;
  }
  const projectId = await createProject('合成 Agent 项目');
  const projectPath = `/v1/projects/${projectId}`;
  const issued = await app.inject({
    method: 'POST',
    url: `${projectPath}/agent-connections`,
    headers,
    payload: { allowGeneration, expiresInHours: 1 },
  });
  expect(issued.statusCode).toBe(201);
  expect(issued.headers['cache-control']).toBe('no-store');
  const connection = issued.json<{ token: string; connection: { id: string }; mcpPath: string }>();
  expect(connection.mcpPath).toBe(`${projectPath}/mcp`);
  const agentHeaders = { authorization: `Bearer ${connection.token}` };
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new Client({ name: 'canvas-integration-test', version: '1.0.0' });
  clients.push(client);
  const transport = new StreamableHTTPClientTransport(new URL(connection.mcpPath, address), {
    requestInit: { headers: agentHeaders },
  });
  await client.connect(transport);
  return {
    app,
    context,
    session,
    headers,
    agentHeaders,
    connection,
    client,
    transport,
    address,
    projectStore,
    assetStore,
    runService,
    projectId,
    projectPath,
    createProject,
    async asset(project = projectId) {
      return assetStore.create({
        name: 'synthetic-input.txt',
        mediaType: 'text',
        mimeType: 'text/plain',
        content: Buffer.from('synthetic input version one'),
        projectId: project,
        ownerId: session.user.id,
      });
    },
    async mcp(headersOverride: Record<string, string> = {}, project = projectId) {
      return app.inject({
        method: 'POST',
        url: `/v1/projects/${project}/mcp`,
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
          ...agentHeaders,
          ...headersOverride,
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'get_canvas', arguments: {} },
        },
      });
    },
  };
}

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('API_JWT_SECRET', 'synthetic-canvas-agent-integration-secret');
  vi.stubEnv('API_AUTH_TOKEN', '');
  vi.stubEnv('WORKER_PROVIDER', 'mock');
  vi.stubEnv('CORS_ORIGIN', 'http://localhost:5173');
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('项目 Agent 路由与官方 MCP Client 集成', () => {
  it('官方 SDK 在媒体提交前要求女主风格记录，跨项目和不存在版本均拒绝且不消耗生成', async () => {
    const f = await fixture();
    const foreignProject = await f.createProject('合成风格隔离项目');
    const makeImage = (projectId: string) =>
      f.assetStore.create({
        name: 'synthetic-style.png',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('synthetic image fixture'),
        projectId,
        ownerId: f.session.user.id,
      });
    const current = await makeImage(f.projectId);
    const foreign = await makeImage(foreignProject);
    await call(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [
        {
          type: 'create_node',
          node: {
            id: 'character',
            type: 'image',
            position: { x: 0, y: 0 },
            data: {
              label: '合成人物',
              mediaType: 'image',
              mode: 'generate',
              prompt: '国漫写实向 3D CG',
            },
          },
        },
      ],
    });
    const beforeApprovals = await f.app.inject({
      method: 'GET',
      url: `${f.projectPath}/agent-generation-approvals`,
      headers: f.headers,
    });
    const readImageBytes = vi.spyOn(f.assetStore, 'getVersionContent');
    const listAssets = vi.spyOn(f.assetStore, 'list');
    const args = { nodeId: 'character', revision: 1, idempotencyKey: 'style-must-not-generate' };
    await expectToolError(f.client, 'run_node', args, 400, 'character_style_review_required');
    for (const baseline of [
      { assetId: foreign.id, version: 1 },
      { assetId: current.id, version: 2 },
    ]) {
      await expectToolError(
        f.client,
        'run_node',
        {
          ...args,
          visualStyleReview: {
            baseline,
            style: {
              rendering: '国漫写实向 3D CG',
              facialStylization: '柔和骨相与清透眼神',
              skinAndMakeup: '柔润皮肤与轻妆',
              hairAndFabric: '细密发丝织物',
              materialAndLighting: '细腻材质与柔顺光影',
            },
            nodes: [
              {
                nodeId: 'character',
                scope: 'characters',
                matchesBaseline: true,
                preservesIdentity: true,
              },
            ],
          },
        },
        400,
        'character_style_baseline_unavailable',
      );
    }
    const afterApprovals = await f.app.inject({
      method: 'GET',
      url: `${f.projectPath}/agent-generation-approvals`,
      headers: f.headers,
    });
    expect(afterApprovals.json()).toEqual(beforeApprovals.json());
    expect(await f.runService.listByProject(f.projectId)).toEqual([]);
    expect((await f.projectStore.getCanvas(f.projectId))?.revision).toBe(1);
    expect(readImageBytes).not.toHaveBeenCalled();
    expect(listAssets).not.toHaveBeenCalled();
  });

  it('读取目录、原子建图、冻结素材版本、mock 生成及查询，重试幂等键只保留一次运行', async () => {
    const f = await fixture();
    expect(f.transport.sessionId).toBeUndefined();
    expect((await f.client.listTools()).tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        'get_canvas',
        'list_assets',
        'list_models',
        'apply_canvas_operations',
        'run_node',
        'get_run',
        'cancel_run',
      ]),
    );
    const initial = await call<{ canvas: CanvasDocument; projectId: string }>(
      f.client,
      'get_canvas',
    );
    expect(initial).toMatchObject({
      projectId: f.projectId,
      canvas: { revision: 0, nodes: [], edges: [] },
    });
    const asset = await f.asset();
    const assets = await call<{
      assets: Array<{ id: string; versions: Array<{ version: number; contentUrl: string }> }>;
    }>(f.client, 'list_assets');
    expect(assets.assets).toEqual([]);
    const models = await call<{ models: Array<{ id: string }> }>(f.client, 'list_models', {
      mediaType: 'text',
    });
    expect(models.models.map((model) => model.id)).toContain(modelAlias);
    const changed = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [
        sourceNode(asset.id),
        generatedNode(),
        { type: 'connect_nodes', edge },
        {
          type: 'update_node',
          nodeId: 'target',
          data: { prompt: '输出合成内容摘要', parameters: { temperature: 0.4, max_tokens: 128 } },
        },
        { type: 'move_node', nodeId: 'target', position: { x: 420, y: 80 } },
      ],
    });
    const bound = await call<{ assets: typeof assets.assets }>(f.client, 'list_assets');
    expect(bound.assets).toEqual([
      expect.objectContaining({
        id: asset.id,
        nodes: [{ nodeId: 'source', label: '合成输入', version: 1 }],
        versions: [
          expect.objectContaining({
            version: 1,
            contentUrl: `/v1/assets/${asset.id}/versions/1/content`,
          }),
        ],
      }),
    ]);
    expect(changed.canvas).toMatchObject({ revision: 1, edges: [edge] });
    expect(changed.canvas.nodes.find((node) => node.id === 'source')?.data.mimeType).toBe(
      'text/plain',
    );
    expect(changed.canvas.nodes.find((node) => node.id === 'target')).toMatchObject({
      position: { x: 420, y: 80 },
      // create_node 未给尺寸时按媒体类型补齐卡片尺寸（文字节点 320×200），不再是近方形默认卡。
      width: 320,
      height: 200,
      data: { prompt: '输出合成内容摘要', parameters: { temperature: 0.4, max_tokens: 128 } },
    });
    // 添加更新的素材版本后仍须按建图时明确选中的旧版执行。
    await f.assetStore.createVersion(
      asset.id,
      { content: Buffer.from('synthetic input version two') },
      { projectId: f.projectId },
    );
    const refreshed = await call<{ canvas: CanvasDocument; ports: unknown[] }>(
      f.client,
      'get_canvas',
    );
    expect(refreshed.canvas).toEqual(changed.canvas);
    expect(refreshed.ports).toContainEqual(
      expect.objectContaining({
        nodeId: 'target',
        inputs: expect.arrayContaining(['input:content']),
      }),
    );
    const args = { nodeId: 'target', revision: 1, idempotencyKey: 'synthetic-complete-run' };
    const submitted = await call<{ run: RunRecord }>(f.client, 'run_node', args);
    const repeated = await call<{ run: RunRecord }>(f.client, 'run_node', args);
    expect(repeated.run.id).toBe(submitted.run.id);
    await expect
      .poll(async () => (await f.runService.get(submitted.run.id))?.status, { timeout: 2_000 })
      .toBe('succeeded');
    const queried = await call<{ run: RunRecord }>(f.client, 'get_run', {
      runId: submitted.run.id,
    });
    expect(queried.run).toMatchObject({
      id: submitted.run.id,
      projectId: f.projectId,
      status: 'succeeded',
      result: {
        provider: 'mock',
        targetNodeId: 'target',
        asset: { assetId: expect.any(String), version: 1 },
      },
    });
    const saved = await f.runService.get(submitted.run.id);
    expect(saved?.snapshot.nodes.find((node) => node.id === 'source')?.data).toMatchObject({
      assetId: asset.id,
      contentUrl: `/v1/assets/${asset.id}/versions/1/content`,
    });
    expect(saved?.snapshot.nodes.find((node) => node.id === 'target')?.data).toMatchObject({
      prompt: '输出合成内容摘要',
      parameters: { temperature: 0.4, max_tokens: 128 },
      modelAlias,
    });
    expect(saved?.snapshot.edges).toEqual([edge]);
    expect(await f.runService.listByProject(f.projectId)).toHaveLength(1);
    expect(
      await f.assetStore.get(queried.run.result!.asset!.assetId, { projectId: f.projectId }),
    ).toBeDefined();
    const generatedAssetId = queried.run.result!.asset!.assetId;
    const outputs = await call<{ assets: Array<{ id: string; nodes: unknown[] }> }>(
      f.client,
      'list_assets',
    );
    expect(outputs.assets).toContainEqual(
      expect.objectContaining({
        id: generatedAssetId,
        nodes: [{ nodeId: 'target', label: '合成生成节点', version: 1 }],
      }),
    );
    const runs = vi.spyOn(f.runService, 'listByProject');
    for (const status of ['failed', 'running', 'cancelled'] as const) {
      runs.mockResolvedValue([
        { ...queried.run, id: 'newer-run', createdAt: '2099-01-01T00:00:00.000Z', status },
        queried.run,
      ]);
      expect(
        (await call<typeof outputs>(f.client, 'list_assets')).assets.map((entry) => entry.id),
      ).not.toContain(generatedAssetId);
    }
    runs.mockRestore();
    await call(f.client, 'apply_canvas_operations', {
      revision: 1,
      operations: [{ type: 'delete_node', nodeId: 'target' }],
    });
    expect(
      (await call<typeof outputs>(f.client, 'list_assets')).assets.map((entry) => entry.id),
    ).not.toContain(generatedAssetId);
  });

  it('create_node 省略坐标时自动排开卡片，不再堆在同一位置', async () => {
    const f = await fixture();
    const { canvas } = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [
        {
          type: 'create_node',
          node: {
            id: 'first',
            type: 'text',
            data: { label: '第一张', mediaType: 'text', mode: 'generate', prompt: '第一段' },
          },
        },
        {
          type: 'create_node',
          node: {
            id: 'second',
            type: 'text',
            data: { label: '第二张', mediaType: 'text', mode: 'generate', prompt: '第二段' },
          },
        },
      ],
    });
    const [first, second] = canvas.nodes;
    // 文字卡片默认 320×200：第二张排在第一张右侧，水平间距正好 16px。
    expect(first).toMatchObject({ position: { x: 0, y: 0 }, width: 320, height: 200 });
    expect(second).toMatchObject({ position: { x: 336, y: 0 }, width: 320, height: 200 });
    expect(second!.position.x - (first!.position.x + first!.width!)).toBe(16);
  });

  it('MCP 文件复用只分页列出画布绑定，去重文件并保留各节点固定版本，不查侧栏', async () => {
    const f = await fixture();
    const first = await f.asset();
    const second = await f.asset();
    const third = await f.asset();
    const sidebarOnly = await f.asset();
    await f.assetStore.createVersion(first.id, { content: Buffer.from('version two') });
    await f.assetStore.createVersion(first.id, { content: Buffer.from('not on canvas') });
    await call(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [
        sourceNode(first.id),
        sourceNode(second.id, 1, 'second'),
        sourceNode(first.id, 2, 'same-file-second-version'),
        sourceNode(third.id, 1, 'third'),
      ],
    });
    const listLibrary = vi.spyOn(f.assetStore, 'list');
    const readContent = vi.spyOn(f.assetStore, 'getVersionContent');
    type Page = {
      assets: Array<{ id: string; nodes: unknown[]; versions: Array<{ version: number }> }>;
      hasMore: boolean;
    };
    const firstPage = await call<Page>(f.client, 'list_assets', { pageSize: 2 });
    expect(firstPage.assets.map((entry) => entry.id)).toEqual([first.id, second.id]);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.assets[0]!.nodes).toEqual([
      { nodeId: 'source', label: '合成输入', version: 1 },
      { nodeId: 'same-file-second-version', label: '合成输入', version: 2 },
    ]);
    expect(firstPage.assets[0]!.versions.map((entry) => entry.version).sort()).toEqual([1, 2]);
    const secondPage = await call<Page>(f.client, 'list_assets', { page: 2, pageSize: 2 });
    expect(secondPage.assets.map((entry) => entry.id)).toEqual([third.id]);
    expect(secondPage.hasMore).toBe(false);
    expect(await call<Page>(f.client, 'list_assets', { page: 3, pageSize: 2 })).toMatchObject({
      assets: [],
      hasMore: false,
    });
    expect(await call<Page>(f.client, 'list_assets', { pageSize: 3 })).toMatchObject({
      hasMore: false,
    });
    expect(firstPage.assets.map((entry) => entry.id)).not.toContain(sidebarOnly.id);
    expect(listLibrary).not.toHaveBeenCalled();
    expect(readContent).not.toHaveBeenCalled();
  });

  it('空画布不回退查询资源库，删除来源节点后即不再作为搜索候选', async () => {
    const f = await fixture();
    const asset = await f.asset();
    const listLibrary = vi.spyOn(f.assetStore, 'list');
    const readMetadata = vi.spyOn(f.assetStore, 'getMetadata');
    expect(await call(f.client, 'list_assets')).toMatchObject({ assets: [], hasMore: false });
    expect(readMetadata).not.toHaveBeenCalled();
    await call(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [sourceNode(asset.id)],
    });
    await call(f.client, 'apply_canvas_operations', {
      revision: 1,
      operations: [{ type: 'delete_node', nodeId: 'source' }],
    });
    readMetadata.mockClear();
    expect(await call(f.client, 'list_assets')).toMatchObject({ assets: [], hasMore: false });
    expect(readMetadata).not.toHaveBeenCalled();
    expect(listLibrary).not.toHaveBeenCalled();
    expect(await f.runService.listByProject(f.projectId)).toEqual([]);
  });

  it('画布已绑定的本人私人文件可定点复用，仅在提示词提及或无权读取的文件不入候选', async () => {
    const f = await fixture();
    const personal = await f.assetStore.create({
      name: 'bound-private.txt',
      mediaType: 'text',
      mimeType: 'text/plain',
      content: Buffer.from('synthetic private file'),
      ownerId: f.session.user.id,
    });
    const mentionedOnly = await f.asset();
    const foreign = await f.asset(await f.createProject('其他合成项目'));
    const privateOther = await f.assetStore.create({
      name: 'foreign-private.txt',
      mediaType: 'text',
      mimeType: 'text/plain',
      content: Buffer.from('synthetic other owner'),
      ownerId: randomUUID(),
    });
    const node = (assetId: string): CanvasDocument['nodes'][number] => ({
      id: assetId,
      type: 'text',
      position: { x: 0, y: 0 },
      data: {
        label: '合成来源',
        mode: 'source',
        mediaType: 'text',
        assetId,
        contentUrl: `/v1/assets/${assetId}/versions/1/content`,
      },
    });
    const promptOnly: CanvasDocument['nodes'][number] = {
      id: 'prompt-only',
      type: 'text',
      position: { x: 300, y: 0 },
      data: {
        label: '只提及资源',
        mode: 'generate',
        mediaType: 'text',
        promptDocument: {
          version: 1,
          blocks: [
            {
              type: 'mention',
              mentionId: 'reference',
              assetId: mentionedOnly.id,
              assetVersion: 1,
              label: '侧栏文件',
              mediaType: 'text',
            },
          ],
        },
      },
    };
    await f.projectStore.updateCanvas(f.projectId, {
      revision: 0,
      nodes: [
        node(personal.id),
        promptOnly,
        node(foreign.id),
        node(privateOther.id),
        node(randomUUID()),
      ],
      edges: [],
    });
    const listLibrary = vi.spyOn(f.assetStore, 'list');
    const results = await call<{ assets: Array<{ id: string }> }>(f.client, 'list_assets');
    expect(results.assets.map((entry) => entry.id)).toEqual([personal.id]);
    expect(listLibrary).not.toHaveBeenCalled();
  });

  it('旧 revision 既不能覆盖画布，也不能执行已经变化的节点', async () => {
    const f = await fixture();
    const changed = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [generatedNode()],
    });
    const stale = await expectToolError(
      f.client,
      'apply_canvas_operations',
      {
        revision: 0,
        operations: [{ type: 'move_node', nodeId: 'target', position: { x: 9, y: 9 } }],
      },
      409,
      'revision_conflict',
    );
    expect(stale.structuredContent).toMatchObject({ error: { details: { revision: 1 } } });
    await expectToolError(
      f.client,
      'run_node',
      { nodeId: 'target', revision: 0, idempotencyKey: 'stale-run' },
      409,
      'revision_conflict',
    );
    expect(await f.projectStore.getCanvas(f.projectId)).toEqual(changed.canvas);
    expect(await f.runService.listByProject(f.projectId)).toEqual([]);
  });

  it('批次后段语义非法时不保存前段新建节点，也不推进 revision', async () => {
    const f = await fixture();
    const before = structuredClone(await f.projectStore.getCanvas(f.projectId));
    await expectToolError(
      f.client,
      'apply_canvas_operations',
      {
        revision: 0,
        operations: [
          generatedNode(),
          {
            type: 'connect_nodes',
            edge: { ...edge, sourceNodeId: 'target', targetNodeId: 'missing-target' },
          },
        ],
      },
      400,
      'invalid_operation',
    );
    expect(await f.projectStore.getCanvas(f.projectId)).toEqual(before);
  });

  it.each(['missing-version', 'other-project', 'private-library'] as const)(
    '来源素材 %s 不可引入当前画布，整个批次不写入',
    async (kind) => {
      const f = await fixture();
      const asset =
        kind === 'private-library'
          ? await f.assetStore.create({
              name: 'private.txt',
              mediaType: 'text',
              mimeType: 'text/plain',
              content: Buffer.from('private synthetic data'),
              ownerId: f.session.user.id,
            })
          : await f.asset(
              kind === 'other-project' ? await f.createProject('另一个合成项目') : f.projectId,
            );
      const before = structuredClone(await f.projectStore.getCanvas(f.projectId));
      await expectToolError(
        f.client,
        'apply_canvas_operations',
        {
          revision: 0,
          operations: [generatedNode(), sourceNode(asset.id, kind === 'missing-version' ? 99 : 1)],
        },
        400,
        'invalid_asset',
      );
      expect(await f.projectStore.getCanvas(f.projectId)).toEqual(before);
      if (kind !== 'missing-version') {
        const listed = await call<{ assets: unknown[] }>(f.client, 'list_assets');
        expect(listed.assets).toEqual([]);
      }
    },
  );

  it('独立图片节点的保存不查询旧坏来源、图片编辑、mention 或 resourceRefs', async () => {
    const f = await fixture();
    const missingIds = Array.from({ length: 4 }, () => randomUUID());
    const oldNodes: CanvasDocument['nodes'] = [
      {
        id: 'old-source',
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: '旧来源',
          mediaType: 'image',
          mode: 'source',
          assetId: missingIds[0],
          contentUrl: `/v1/assets/${missingIds[0]}/versions/1/content`,
        },
      },
      {
        id: 'old-edit',
        type: 'image',
        position: { x: 400, y: 0 },
        data: {
          label: '旧编辑',
          mediaType: 'image',
          mode: 'generate',
          imageEditSource: { sourceNodeId: 'old-source', assetId: missingIds[1]!, version: 1 },
          promptDocument: {
            version: 1,
            blocks: [
              {
                type: 'mention',
                mentionId: 'old-mention',
                assetId: missingIds[2]!,
                assetVersion: 1,
                label: '旧引用',
                mediaType: 'image',
              },
            ],
          },
          resourceRefs: [
            {
              id: 'old-ref',
              assetId: missingIds[3]!,
              assetVersion: 1,
              name: '旧附件',
              mediaType: 'image',
              attached: true,
            },
          ],
        },
      },
    ];
    const before = await f.projectStore.updateCanvas(f.projectId, {
      revision: 0,
      nodes: oldNodes,
      edges: [],
    });
    const lookupOwnership = vi.spyOn(f.assetStore, 'getOwnership');
    const listVersions = vi.spyOn(f.assetStore, 'listVersions');
    const listAssets = vi.spyOn(f.assetStore, 'list');
    const operations: CanvasOperations['operations'] = [
      {
        type: 'create_node',
        node: {
          id: 'new-image',
          type: 'image',
          position: { x: 800, y: 0 },
          data: { label: '新图片', mediaType: 'image', mode: 'generate', prompt: '国漫 3D CG' },
        },
      },
      { type: 'update_node', nodeId: 'old-edit', data: { label: '旧编辑改名' } },
    ];
    const { canvas } = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: before.revision,
      operations,
    });
    expect(canvas.revision).toBe(before.revision + 1);
    expect(canvas.nodes.map((node) => node.id)).toEqual(['old-source', 'old-edit', 'new-image']);
    expect(canvas.nodes[0]).toEqual(oldNodes[0]);
    expect(canvas.nodes[1]?.data).toEqual({ ...oldNodes[1]?.data, label: '旧编辑改名' });
    expect(lookupOwnership).not.toHaveBeenCalled();
    expect(listVersions).not.toHaveBeenCalled();
    expect(listAssets).not.toHaveBeenCalled();
    await expectToolError(
      f.client,
      'apply_canvas_operations',
      {
        revision: canvas.revision,
        operations: [
          {
            type: 'connect_nodes',
            edge: {
              id: 'rebound-old',
              sourceNodeId: 'old-source',
              sourceHandle: 'output:image',
              targetNodeId: 'new-image',
              targetHandle: 'input:referenceImage',
              order: 0,
            },
          },
        ],
      },
      400,
      'invalid_asset',
    );
    expect(new Set(lookupOwnership.mock.calls.map(([assetId]) => assetId))).toEqual(
      new Set([missingIds[0]]),
    );
    expect(await f.projectStore.getCanvas(f.projectId)).toEqual(canvas);
    expect(await f.runService.listByProject(f.projectId)).toEqual([]);
  });

  it('固定 ID 换错版本、类型不符或新增错误附件时不保存批次', async () => {
    const f = await fixture();
    const asset = await f.asset();
    const { canvas } = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [sourceNode(asset.id), generatedNode()],
    });
    const invalidBindings: CanvasOperations['operations'][] = [
      [{ type: 'delete_node', nodeId: 'source' }, sourceNode(asset.id, 99)],
      [
        {
          type: 'create_node',
          assetVersion: 1,
          node: {
            id: 'bad-type',
            type: 'image',
            position: { x: 0, y: 0 },
            data: { label: '类型错误', mediaType: 'image', mode: 'source', assetId: asset.id },
          },
        },
      ],
      [
        {
          type: 'update_node',
          nodeId: 'target',
          data: {
            resourceRefs: [
              {
                id: 'bad-ref',
                assetId: asset.id,
                assetVersion: 99,
                mediaType: 'text',
                name: '错误版本',
                attached: true,
              },
            ],
          },
        },
      ],
      [
        {
          type: 'update_node',
          nodeId: 'target',
          data: {
            promptDocument: {
              version: 1,
              blocks: [
                {
                  type: 'mention',
                  mentionId: 'new-mention',
                  assetId: asset.id,
                  assetVersion: 1,
                  mediaType: 'image',
                  label: '错误类型',
                },
              ],
            },
          },
        },
      ],
    ];
    for (const operations of invalidBindings) {
      await expectToolError(
        f.client,
        'apply_canvas_operations',
        {
          revision: canvas.revision,
          operations: [generatedNode('must-not-persist'), ...operations],
        },
        400,
        'invalid_asset',
      );
      expect(await f.projectStore.getCanvas(f.projectId)).toEqual(canvas);
    }
  });

  it('MCP 精确替换和断开连线，重复添加幂等，错误批次不保存', async () => {
    const f = await fixture();
    const asset = await f.asset();
    await call(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [sourceNode(asset.id), generatedNode(), { type: 'connect_nodes', edge }],
    });
    const duplicate = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 1,
      operations: [{ type: 'connect_nodes', edge: { ...edge, id: 'retry-edge' } }],
    });
    expect(duplicate.canvas.edges).toEqual([edge]);
    const replacement = { ...edge, targetHandle: 'input:prompt' };
    const replaced = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 2,
      operations: [{ type: 'replace_edge', edgeId: edge.id, edge: replacement }],
    });
    expect(replaced.canvas.edges).toEqual([replacement]);
    await expectToolError(
      f.client,
      'apply_canvas_operations',
      {
        revision: 3,
        operations: [
          { type: 'disconnect_edge', edgeId: edge.id },
          { type: 'disconnect_edge', edgeId: 'missing' },
        ],
      },
      400,
      'invalid_operation',
    );
    const unchanged = await call<{ canvas: CanvasDocument }>(f.client, 'get_canvas');
    expect(unchanged.canvas).toEqual(replaced.canvas);
    const disconnected = await call<{ canvas: CanvasDocument }>(
      f.client,
      'apply_canvas_operations',
      {
        revision: 3,
        operations: [{ type: 'disconnect_edge', edgeId: edge.id }],
      },
    );
    expect(disconnected.canvas.edges).toEqual([]);
    expect(disconnected.canvas.nodes).toEqual(replaced.canvas.nodes);
    expect(await f.runService.listByProject(f.projectId)).toEqual([]);
  });

  it('视频节点写入或修改入边时，媒体 mention 必须对应有效固定版本来源入边', async () => {
    const f = await fixture();
    const createImage = async (name: string) =>
      f.assetStore.create({
        projectId: f.projectId,
        ownerId: f.session.user.id,
        name,
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from(`synthetic-${name}`),
      });
    const heroine = await createImage('heroine.png');
    const hero = await createImage('hero.png');
    const blocking = await createImage('blocking.png');
    const imageSource = (nodeId: string, assetId: string, label: string) =>
      ({
        type: 'create_node',
        assetVersion: 1,
        node: {
          id: nodeId,
          type: 'image',
          position: { x: 0, y: 0 },
          data: { label, mediaType: 'image', mode: 'source', assetId },
        },
      }) as const;
    const videoNode = (
      blocks: NonNullable<CanvasDocument['nodes'][number]['data']['promptDocument']>['blocks'],
    ) =>
      ({
        type: 'create_node',
        node: {
          id: 'video-1',
          type: 'video',
          position: { x: 420, y: 0 },
          data: {
            label: 'EP001 段1-1',
            mediaType: 'video',
            mode: 'generate',
            prompt: '陈念 江迟',
            promptDocument: { version: 1, blocks },
          },
        },
      }) as const;
    const mention = (mentionId: string, assetId: string, label: string, assetVersion = 1) =>
      ({
        type: 'mention',
        mentionId,
        assetId,
        assetVersion,
        label,
        mediaType: 'image',
        inline: true,
      }) as const;

    // 1. 正文引用了男主但未连边 → 拒绝且不保存
    await expectToolError(
      f.client,
      'apply_canvas_operations',
      {
        revision: 0,
        operations: [
          imageSource('src-heroine', heroine.id, '女主'),
          imageSource('src-hero', hero.id, '男主'),
          videoNode([
            mention('m-1', heroine.id, '女主'),
            { type: 'text', text: ' 女主\n正文：' },
            mention('m-2', hero.id, '男主'),
            { type: 'text', text: ' 男主出场' },
          ]),
          {
            type: 'connect_nodes',
            edge: {
              id: 'e-heroine',
              sourceNodeId: 'src-heroine',
              sourceHandle: 'output:image',
              targetNodeId: 'video-1',
              targetHandle: 'input:referenceImage',
              order: 0,
            },
          },
        ],
      },
      400,
      'invalid_operation',
    );
    expect((await f.projectStore.getCanvas(f.projectId))?.nodes).toEqual([]);

    // 2. 入边连的是 blocking，但 mention 写错成 hero → 拒绝且不保存
    await expectToolError(
      f.client,
      'apply_canvas_operations',
      {
        revision: 0,
        operations: [
          imageSource('src-blocking', blocking.id, '占位图'),
          videoNode([mention('m-wrong', hero.id, '占位图'), { type: 'text', text: ' 人物占位图' }]),
          {
            type: 'connect_nodes',
            edge: {
              id: 'e-blocking',
              sourceNodeId: 'src-blocking',
              sourceHandle: 'output:image',
              targetNodeId: 'video-1',
              targetHandle: 'input:referenceImage',
              order: 0,
            },
          },
        ],
      },
      400,
      'invalid_operation',
    );
    expect((await f.projectStore.getCanvas(f.projectId))?.nodes).toEqual([]);

    // 3. 同一批次原子双写对应入边与 mention（含正文重复 inline mention）→ 通过
    const saved = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [
        imageSource('src-heroine', heroine.id, '女主'),
        imageSource('src-hero', hero.id, '男主'),
        videoNode([
          mention('m-1', heroine.id, '女主'),
          { type: 'text', text: ' 女主\n' },
          mention('m-2', hero.id, '男主'),
          { type: 'text', text: ' 男主\n正文：' },
          mention('m-3', hero.id, '男主'),
          { type: 'text', text: ' 男主推门进来' },
        ]),
        {
          type: 'connect_nodes',
          edge: {
            id: 'e-heroine',
            sourceNodeId: 'src-heroine',
            sourceHandle: 'output:image',
            targetNodeId: 'video-1',
            targetHandle: 'input:referenceImage',
            order: 0,
          },
        },
        {
          type: 'connect_nodes',
          edge: {
            id: 'e-hero',
            sourceNodeId: 'src-hero',
            sourceHandle: 'output:image',
            targetNodeId: 'video-1',
            targetHandle: 'input:referenceImage',
            order: 1,
          },
        },
      ],
    });
    expect(saved.canvas.edges).toHaveLength(2);

    // 4. 断开男主入边但未移除视频节点里的男主 mention → 拒绝且不推进 revision
    await expectToolError(
      f.client,
      'apply_canvas_operations',
      {
        revision: saved.canvas.revision,
        operations: [{ type: 'disconnect_edge', edgeId: 'e-hero' }],
      },
      400,
      'invalid_operation',
    );
    expect(await f.projectStore.getCanvas(f.projectId)).toEqual(saved.canvas);

    // 5. 修改无关节点不误拦历史上已存在缺边的旧视频节点
    const legacy = await f.projectStore.updateCanvas(f.projectId, {
      revision: saved.canvas.revision,
      nodes: saved.canvas.nodes,
      edges: saved.canvas.edges.filter((entry) => entry.id !== 'e-hero'),
    });
    const unrelated = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: legacy.revision,
      operations: [generatedNode('unrelated-text')],
    });
    expect(unrelated.canvas.nodes.some((entry) => entry.id === 'unrelated-text')).toBe(true);
  });

  it('视频节点可直接连接已成功生成的图片节点，无需另建重复 mode=source 节点', async () => {
    const f = await fixture();
    const base = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [
        {
          type: 'create_node',
          node: {
            id: 'gen-heroine',
            type: 'image',
            data: {
              label: '女主参考页',
              mediaType: 'image',
              mode: 'generate',
              prompt: '纯白底人物参考图',
            },
          },
        },
        {
          type: 'create_node',
          node: {
            id: 'video-direct',
            type: 'video',
            data: {
              label: '直连生成节点的视频',
              mediaType: 'video',
              mode: 'generate',
              prompt: '【固定资产】\n 陈念',
            },
          },
        },
      ],
    });
    const submitted = await call<{ run: RunRecord }>(f.client, 'run_node', {
      nodeId: 'gen-heroine',
      revision: base.canvas.revision,
      idempotencyKey: 'direct-heroine-run',
      visualStyleReview: {
        style: {
          rendering: '国漫写实向 3D CG',
          facialStylization: '柔和骨相与清透眼神',
          skinAndMakeup: '柔润皮肤与轻妆',
          hairAndFabric: '细密发丝织物',
          materialAndLighting: '细腻材质与柔顺光影',
        },
        nodes: [
          {
            nodeId: 'gen-heroine',
            scope: 'baseline-design',
            establishesProjectBaseline: true,
          },
        ],
      },
    });
    await expect
      .poll(async () => (await f.runService.get(submitted.run.id))?.status, { timeout: 2_000 })
      .toBe('succeeded');
    const finished = await f.runService.get(submitted.run.id);
    const generated = finished?.result?.asset;
    expect(generated).toBeDefined();

    const saved = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: base.canvas.revision,
      operations: [
        {
          type: 'connect_nodes',
          edge: {
            id: 'e-direct-heroine',
            sourceNodeId: 'gen-heroine',
            sourceHandle: 'output:image',
            targetNodeId: 'video-direct',
            targetHandle: 'input:referenceImage',
            order: 0,
          },
        },
        {
          type: 'update_node',
          nodeId: 'video-direct',
          data: {
            prompt: '【固定资产】\n 陈念',
            promptDocument: {
              version: 1,
              blocks: [
                { type: 'text', text: '【固定资产】\n' },
                {
                  type: 'mention',
                  mentionId: 'm-direct-heroine',
                  assetId: generated!.assetId,
                  assetVersion: generated!.version,
                  label: '陈念',
                  mediaType: 'image',
                  inline: true,
                },
                { type: 'text', text: ' 陈念' },
              ],
            },
          },
        },
      ],
    });
    expect(saved.canvas.edges).toHaveLength(1);
    expect(saved.canvas.edges[0]?.sourceNodeId).toBe('gen-heroine');
  });

  it('分时间段视频提示词漏插同段其他出镜角色或场景的 inline mention 时拒绝保存，补齐后放行且不误报占位图与对白引号', async () => {
    const f = await fixture();
    const mkImg = (name: string) =>
      f.assetStore.create({
        projectId: f.projectId,
        ownerId: f.session.user.id,
        name,
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('synthetic png bytes'),
      });
    const chennian = await mkImg('chennian.png');
    const jiangchi = await mkImg('jiangchi.png');
    const livingroom = await mkImg('livingroom.png');
    const blocking = await mkImg('blocking.png');

    const base = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [
        {
          type: 'create_node',
          assetVersion: 1,
          node: {
            id: 'src-chennian',
            type: 'image',
            data: { label: '陈念', mediaType: 'image', mode: 'source', assetId: chennian.id },
          },
        },
        {
          type: 'create_node',
          assetVersion: 1,
          node: {
            id: 'src-jiangchi',
            type: 'image',
            data: { label: '江迟', mediaType: 'image', mode: 'source', assetId: jiangchi.id },
          },
        },
        {
          type: 'create_node',
          assetVersion: 1,
          node: {
            id: 'src-livingroom',
            type: 'image',
            data: { label: '客厅', mediaType: 'image', mode: 'source', assetId: livingroom.id },
          },
        },
        {
          type: 'create_node',
          assetVersion: 1,
          node: {
            id: 'src-blocking',
            type: 'image',
            data: { label: '人物占位图', mediaType: 'image', mode: 'source', assetId: blocking.id },
          },
        },
        {
          type: 'create_node',
          node: {
            id: 'video-seg',
            type: 'video',
            data: { label: '分镜视频', mediaType: 'video', mode: 'generate', prompt: '' },
          },
        },
        {
          type: 'connect_nodes',
          edge: {
            id: 'e-c',
            sourceNodeId: 'src-chennian',
            sourceHandle: 'output:image',
            targetNodeId: 'video-seg',
            targetHandle: 'input:referenceImage',
            order: 0,
          },
        },
        {
          type: 'connect_nodes',
          edge: {
            id: 'e-j',
            sourceNodeId: 'src-jiangchi',
            sourceHandle: 'output:image',
            targetNodeId: 'video-seg',
            targetHandle: 'input:referenceImage',
            order: 1,
          },
        },
        {
          type: 'connect_nodes',
          edge: {
            id: 'e-l',
            sourceNodeId: 'src-livingroom',
            sourceHandle: 'output:image',
            targetNodeId: 'video-seg',
            targetHandle: 'input:referenceImage',
            order: 2,
          },
        },
        {
          type: 'connect_nodes',
          edge: {
            id: 'e-b',
            sourceNodeId: 'src-blocking',
            sourceHandle: 'output:image',
            targetNodeId: 'video-seg',
            targetHandle: 'input:referenceImage',
            order: 3,
          },
        },
      ],
    });

    const m = (id: string, assetId: string, label: string) => ({
      type: 'mention' as const,
      mentionId: id,
      assetId,
      assetVersion: 1,
      label,
      mediaType: 'image' as const,
      inline: true,
    });
    const fixedHeader = [
      { type: 'text' as const, text: '【固定资产】\n' },
      m('m-c0', chennian.id, '陈念'),
      { type: 'text' as const, text: ' 陈念，女主\n' },
      m('m-j0', jiangchi.id, '江迟'),
      { type: 'text' as const, text: ' 江迟，男主\n' },
      m('m-l0', livingroom.id, '客厅'),
      { type: 'text' as const, text: ' 客厅，主场景\n' },
      m('m-b0', blocking.id, '人物占位图'),
      {
        type: 'text' as const,
        text: ' 人物占位图，空间站位参考\n\n【视频生成风格类型】\n国漫审美 3D CG。\n\n',
      },
    ];

    // 1) 00:00–00:05 秒同段中第二次出现（如说话人标注“江迟（公事公办）：”）漏插 inline mention -> 必须 400 invalid_operation 拒绝
    const badRes = await f.app.inject({
      method: 'POST',
      url: `${f.projectPath}/canvas/operations`,
      headers: f.headers,
      payload: {
        revision: base.canvas.revision,
        operations: [
          {
            type: 'update_node',
            nodeId: 'video-seg',
            data: {
              parameters: { duration: 30 },
              prompt:
                '00:00–00:05 秒 中景，朝客厅。\n江迟打开门，陈念抬头。江迟（公事公办）：「走了。」',
              promptDocument: {
                version: 1,
                blocks: [
                  ...fixedHeader,
                  { type: 'text', text: '00:00–00:05 秒 中景，35mm，玄关侧，朝' },
                  m('m-l1', livingroom.id, '客厅'),
                  { type: 'text', text: ' 客厅，浅景深，平视。\n' },
                  m('m-j1', jiangchi.id, '江迟'),
                  { type: 'text', text: ' 江迟打开门，' },
                  m('m-c1', chennian.id, '陈念'),
                  {
                    type: 'text',
                    text: ' 陈念抬头。江迟（公事公办）：「走了。」\n声音：开门轻响。',
                  },
                ],
              },
            },
          },
        ],
      },
    });
    expect(badRes.statusCode).toBe(400);
    expect(badRes.json().code).toBe('invalid_operation');
    expect(badRes.json().error).toContain('00:00–00:05 秒');
    expect(badRes.json().error).toContain('江迟');

    // 2) 非零起点（如整集累计时间码 01:30–01:35 秒）-> 必须 400 invalid_operation 拒绝
    const badNonZeroStart = await f.app.inject({
      method: 'POST',
      url: `${f.projectPath}/canvas/operations`,
      headers: f.headers,
      payload: {
        revision: base.canvas.revision,
        operations: [
          {
            type: 'update_node',
            nodeId: 'video-seg',
            data: {
              parameters: { duration: 30 },
              prompt: '01:30–01:35 秒 近景。\n陈念抬头。',
              promptDocument: {
                version: 1,
                blocks: [
                  ...fixedHeader,
                  { type: 'text', text: '01:30–01:35 秒 近景。\n' },
                  m('m-c1', chennian.id, '陈念'),
                  { type: 'text', text: ' 陈念抬头。' },
                ],
              },
            },
          },
        ],
      },
    });
    expect(badNonZeroStart.statusCode).toBe(400);
    expect(badNonZeroStart.json().code).toBe('invalid_operation');
    expect(badNonZeroStart.json().error).toContain('00:00');

    // 3) 末段超过节点 duration（30 秒节点写了 00:25–00:35 秒）-> 必须 400 invalid_operation 拒绝
    const badOverDuration = await f.app.inject({
      method: 'POST',
      url: `${f.projectPath}/canvas/operations`,
      headers: f.headers,
      payload: {
        revision: base.canvas.revision,
        operations: [
          {
            type: 'update_node',
            nodeId: 'video-seg',
            data: {
              parameters: { duration: 30 },
              prompt: '00:00–00:25 秒 近景。\n陈念抬头。\n\n00:25–00:35 秒 近景。\n陈念点头。',
              promptDocument: {
                version: 1,
                blocks: [
                  ...fixedHeader,
                  { type: 'text', text: '00:00–00:25 秒 近景。\n' },
                  m('m-c1', chennian.id, '陈念'),
                  { type: 'text', text: ' 陈念抬头。\n\n00:25–00:35 秒 近景。\n' },
                  m('m-c2', chennian.id, '陈念'),
                  { type: 'text', text: ' 陈念点头。' },
                ],
              },
            },
          },
        ],
      },
    });
    expect(badOverDuration.statusCode).toBe(400);
    expect(badOverDuration.json().code).toBe('invalid_operation');
    expect(badOverDuration.json().error).toContain('30 秒');

    // 4) 时间轴从 00:00 起算且不超节点 duration、正文中对白引号「…」之外每一次出现均紧贴前置 inline mention，对白引号「江迟在客厅吗」与人物占位图不误报 -> 放行
    const okSaved = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: base.canvas.revision,
      operations: [
        {
          type: 'update_node',
          nodeId: 'video-seg',
          data: {
            parameters: { duration: 30 },
            prompt:
              '00:00–00:05 秒 中景，朝客厅。\n江迟打开门看见陈念。江迟（公事公办）：「走了。」\n\n00:05–00:10 秒 近景。\n陈念轻声说：「江迟在客厅吗？」',
            promptDocument: {
              version: 1,
              blocks: [
                ...fixedHeader,
                { type: 'text', text: '00:00–00:05 秒 中景，35mm，玄关侧，朝' },
                m('m-l1', livingroom.id, '客厅'),
                { type: 'text', text: ' 客厅，浅景深，平视。\n' },
                m('m-j1', jiangchi.id, '江迟'),
                { type: 'text', text: ' 江迟打开门，目光落向' },
                m('m-l2', livingroom.id, '客厅'),
                { type: 'text', text: ' 客厅里的' },
                m('m-c1', chennian.id, '陈念'),
                { type: 'text', text: ' 陈念。' },
                m('m-j2', jiangchi.id, '江迟'),
                { type: 'text', text: ' 江迟（公事公办）：「走了。」\n【连续性】承接：' },
                m('m-j3', jiangchi.id, '江迟'),
                { type: 'text', text: ' 江迟与' },
                m('m-c2', chennian.id, '陈念'),
                { type: 'text', text: ' 陈念对视；切出：切向' },
                m('m-c3', chennian.id, '陈念'),
                { type: 'text', text: ' 陈念近景。\n声音：开门轻响。\n\n00:05–00:10 秒 近景。\n' },
                m('m-c4', chennian.id, '陈念'),
                { type: 'text', text: ' 陈念低声问：「江迟在客厅吗？」\n声音：' },
                m('m-l3', livingroom.id, '客厅'),
                { type: 'text', text: ' 客厅钟表轻响。' },
              ],
            },
          },
        },
      ],
    });
    expect(okSaved.canvas.revision).toBe(base.canvas.revision + 1);
  });

  it('来源图片从可信素材补齐 MIME，保留选定版本而不接受 Agent 写 MIME', async () => {
    const f = await fixture();
    const asset = await f.assetStore.create({
      projectId: f.projectId,
      ownerId: f.session.user.id,
      name: 'synthetic-reference.jpg',
      mediaType: 'image',
      mimeType: 'image/jpeg',
      content: Buffer.from('synthetic image bytes'),
    });
    const operation = {
      type: 'create_node',
      assetVersion: 1,
      node: {
        id: 'image-source',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: '图片来源', mediaType: 'image', mode: 'source', assetId: asset.id },
      },
    };
    const result = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [operation],
    });
    expect(result.canvas.nodes[0]?.data).toMatchObject({
      assetId: asset.id,
      mimeType: 'image/jpeg',
      contentUrl: `/v1/assets/${asset.id}/versions/1/content`,
    });
    const invalid = await f.app.inject({
      method: 'POST',
      url: `${f.projectPath}/canvas/operations`,
      headers: f.headers,
      payload: {
        revision: 1,
        operations: [
          {
            ...operation,
            node: {
              ...operation.node,
              id: 'spoof',
              data: { ...operation.node.data, mimeType: 'text/plain' },
            },
          },
        ],
      },
    });
    expect(invalid.statusCode).toBe(400);
    expect(
      (await f.projectStore.getCanvas(f.projectId, { ownerId: f.session.user.id }))?.nodes,
    ).toHaveLength(1);
  });

  it('项目令牌不能通过直接运行请求覆盖提示词并读取未绑定的个人素材', async () => {
    const f = await fixture();
    await call(f.client, 'apply_canvas_operations', { revision: 0, operations: [generatedNode()] });
    const asset = await f.assetStore.create({
      name: 'unbound-private.txt',
      mediaType: 'text',
      mimeType: 'text/plain',
      content: Buffer.from('synthetic private content outside the project'),
      ownerId: f.session.user.id,
    });
    const response = await f.app.inject({
      method: 'POST',
      url: '/v1/nodes/target/runs',
      headers: f.agentHeaders,
      payload: {
        projectId: f.projectId,
        canvasRevision: 1,
        idempotencyKey: 'synthetic-run-override',
        promptDocument: {
          version: 1,
          blocks: [
            { type: 'text', text: 'Summarize the reference.' },
            {
              type: 'mention',
              mentionId: 'private-reference',
              assetId: asset.id,
              assetVersion: 1,
              label: 'Private reference',
              mediaType: 'text',
            },
          ],
        },
      },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('agent_scope_denied');
    expect(await f.runService.listByProject(f.projectId)).toEqual([]);
  });

  it('未授予生成权限的连接仍可编辑，但不能创建运行', async () => {
    const f = await fixture(false);
    await call(f.client, 'apply_canvas_operations', { revision: 0, operations: [generatedNode()] });
    await expectToolError(
      f.client,
      'run_node',
      { nodeId: 'target', revision: 1, idempotencyKey: 'disallowed-run' },
      403,
      'agent_scope_denied',
    );
    expect(await f.runService.listByProject(f.projectId)).toEqual([]);
  });

  it('项目令牌不能访问同一用户的其他项目，其他用户不能签发本项目连接', async () => {
    const f = await fixture();
    const anotherProject = await f.createProject('同账号另一个项目');
    const wrongProject = await f.mcp({}, anotherProject);
    expect(wrongProject.statusCode).toBe(403);
    expect(wrongProject.json().code).toBe('agent_scope_denied');
    const read = await f.app.inject({
      method: 'GET',
      url: `/v1/projects/${anotherProject}/canvas`,
      headers: f.agentHeaders,
    });
    expect(read.statusCode).toBe(403);
    const otherSession = await f.context.session({ email: 'different-owner@example.test' });
    const issued = await f.app.inject({
      method: 'POST',
      url: `${f.projectPath}/agent-connections`,
      headers: { authorization: `Bearer ${otherSession.accessToken}` },
      payload: {},
    });
    expect(issued.statusCode).toBe(404);
  });

  it('撤销后已连接 SDK 的后续调用立即拒绝，普通登录 JWT 不能用于 MCP', async () => {
    const f = await fixture();
    const normalSession = await f.mcp(f.headers);
    expect(normalSession.statusCode).toBe(401);
    expect(normalSession.json().code).toBe('agent_token_required');
    const revoked = await f.app.inject({
      method: 'DELETE',
      url: `${f.projectPath}/agent-connections/${f.connection.connection.id}`,
      headers: f.headers,
    });
    expect(revoked.statusCode).toBe(204);
    const rejected = await f.mcp();
    expect(rejected.statusCode).toBe(401);
    expect(rejected.json().code).toBe('invalid_agent_token');
    await expect(f.client.callTool({ name: 'get_canvas', arguments: {} })).rejects.toMatchObject({
      code: 401,
    });
  });

  it.each<Record<string, string>>([
    { origin: 'https://untrusted.example.test' },
    { origin: 'http://localhost:5173', 'sec-fetch-site': 'cross-site' },
  ])('拒绝错误 Origin 或浏览器跨站请求 %j', async (originHeaders) => {
    const f = await fixture();
    const response = await f.mcp(originHeaders);
    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('origin_rejected');
  });

  it('连接不能管理账户或再签令牌，普通会话可见的连接列表只返回脱敏元数据', async () => {
    const f = await fixture();
    const profile = await f.app.inject({
      method: 'GET',
      url: '/v1/account/profile',
      headers: f.agentHeaders,
    });
    expect(profile.statusCode).toBe(403);
    expect(profile.json().code).toBe('agent_scope_denied');
    const revokeOthers = await f.app.inject({
      method: 'POST',
      url: '/v1/account/sessions/revoke-others',
      headers: f.agentHeaders,
      payload: {},
    });
    expect(revokeOthers.statusCode).toBe(403);
    const reissue = await f.app.inject({
      method: 'POST',
      url: `${f.projectPath}/agent-connections`,
      headers: f.agentHeaders,
      payload: { allowGeneration: true },
    });
    expect(reissue.statusCode).toBe(403);
    expect(reissue.json().code).toBe('agent_scope_denied');
    const listed = await f.app.inject({
      method: 'GET',
      url: `${f.projectPath}/agent-connections`,
      headers: f.headers,
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(listed.json().connections).toEqual([
      expect.objectContaining({
        id: f.connection.connection.id,
        projectId: f.projectId,
        allowGeneration: true,
      }),
    ]);
    expect(listed.body.includes(f.connection.token)).toBe(false);
    for (const entry of listed.json().connections) {
      expect(entry).not.toHaveProperty('token');
      expect(entry).not.toHaveProperty('tokenHash');
    }
    expect(
      (await f.app.inject({ method: 'GET', url: '/v1/account/profile', headers: f.headers }))
        .statusCode,
    ).toBe(200);
  });

  it('Agent 有生成权限即可提交，同键幂等且没有额外审批接口', async () => {
    const f = await fixture();
    await call(f.client, 'apply_canvas_operations', { revision: 0, operations: [generatedNode()] });
    const run = { nodeId: 'target', revision: 1, idempotencyKey: 'explicit-command' };
    const endpoint = `${f.projectPath}/agent-generation-approvals`;
    const first = await call<{ run: RunRecord }>(f.client, 'run_node', run);
    const repeat = await call<{ run: RunRecord }>(f.client, 'run_node', run);
    expect(repeat.run.id).toBe(first.run.id);
    expect(await f.runService.listByProject(f.projectId)).toHaveLength(1);
    for (const method of ['GET', 'POST'] as const) {
      const removed = await f.app.inject({
        method,
        url: endpoint,
        headers: f.headers,
        ...(method === 'POST' ? { payload: {} } : {}),
      });
      expect(removed.statusCode).toBe(404);
    }
    // 另一条已授权连接重复发送同一逻辑请求，仍返回原 run。
    const issued = await f.app.inject({
      method: 'POST',
      url: `${f.projectPath}/agent-connections`,
      headers: f.headers,
      payload: { allowGeneration: true },
    });
    const other = await f.app.inject({
      method: 'POST',
      url: '/v1/nodes/target/runs',
      headers: { authorization: `Bearer ${issued.json<{ token: string }>().token}` },
      payload: { projectId: f.projectId, canvasRevision: 1, idempotencyKey: run.idempotencyKey },
    });
    expect(other.statusCode).toBe(202);
    expect(other.json().run.id).toBe(first.run.id);
    await call(f.client, 'apply_canvas_operations', {
      revision: 1,
      operations: [generatedNode('replacement')],
    });
    const nextCommand = await call<{ run: RunRecord }>(f.client, 'run_node', {
      nodeId: 'replacement',
      revision: 2,
      idempotencyKey: 'separate-explicit-command',
    });
    expect(nextCommand.run.id).not.toBe(first.run.id);
    expect(await f.runService.listByProject(f.projectId)).toHaveLength(2);
  });

  it('get_image 返回指定版本的原生 MCP image block，不能读取其他项目或未绑定私人图片', async () => {
    const f = await fixture();
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7WQAAAAASUVORK5CYII=',
      'base64',
    );
    const image = {
      name: 'synthetic-pixel.png',
      mediaType: 'image' as const,
      mimeType: 'image/png',
      content: png,
      ownerId: f.session.user.id,
    };
    const local = await f.assetStore.create({ ...image, projectId: f.projectId });
    const foreign = await f.assetStore.create({
      ...image,
      projectId: await f.createProject('图片隔离项目'),
    });
    const privateImage = await f.assetStore.create(image);
    expect((await f.client.listTools()).tools.map((tool) => tool.name)).toContain('get_image');
    const listAssets = vi.spyOn(f.assetStore, 'list');
    const readCanvas = vi.spyOn(f.projectStore, 'getCanvas');
    const result = await f.client.callTool({
      name: 'get_image',
      arguments: { assetId: local.id, version: 1 },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ assetId: local.id, version: 1 });
    expect(result.content).toContainEqual({
      type: 'image',
      data: png.toString('base64'),
      mimeType: 'image/png',
    });
    expect(listAssets).not.toHaveBeenCalled();
    expect(readCanvas).not.toHaveBeenCalled();
    for (const asset of [foreign, privateImage]) {
      await expectToolError(
        f.client,
        'get_image',
        { assetId: asset.id, version: 1 },
        404,
        'canvas_request_failed',
      );
    }
    await expectToolError(
      f.client,
      'get_image',
      { assetId: local.id, version: 99 },
      404,
      'canvas_request_failed',
    );
  });

  it('get_image 不再因体积拒绝：超限返回缩略图预览，无预览时仍返回原图', async () => {
    const f = await fixture();
    const text = await f.asset();
    await expectToolError(
      f.client,
      'get_image',
      { assetId: text.id, version: 1 },
      400,
      'unsupported_image',
    );
    const thumbnail = Buffer.from('synthetic-thumbnail');
    const withPreview = await f.assetStore.create({
      name: 'synthetic-preview.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.alloc(2048, 1),
      projectId: f.projectId,
      ownerId: f.session.user.id,
    });
    await f.assetStore.putDerivative(
      withPreview.id,
      'thumbnail',
      { mimeType: 'image/jpeg', content: thumbnail },
      { projectId: f.projectId },
    );
    const withoutPreview = await f.assetStore.create({
      name: 'synthetic-no-preview.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.alloc(2048, 2),
      projectId: f.projectId,
      ownerId: f.session.user.id,
    });
    const previousLimit = process.env.AGENT_IMAGE_READ_LIMIT_BYTES;
    const readContent = vi.spyOn(f.assetStore, 'getVersionContent');
    process.env.AGENT_IMAGE_READ_LIMIT_BYTES = '1024';
    try {
      const preview = await f.client.callTool({
        name: 'get_image',
        arguments: { assetId: withPreview.id, version: 1 },
      });
      expect(preview.isError).not.toBe(true);
      expect(preview.structuredContent).toEqual({
        assetId: withPreview.id,
        version: 1,
        derivative: 'thumbnail',
      });
      expect(preview.content).toContainEqual({
        type: 'image',
        data: thumbnail.toString('base64'),
        mimeType: 'image/jpeg',
      });
      expect(readContent).not.toHaveBeenCalled();
      const original = await f.client.callTool({
        name: 'get_image',
        arguments: { assetId: withoutPreview.id, version: 1 },
      });
      expect(original.isError).not.toBe(true);
      expect(original.structuredContent).toEqual({ assetId: withoutPreview.id, version: 1 });
      expect(original.content).toContainEqual({
        type: 'image',
        data: Buffer.alloc(2048, 2).toString('base64'),
        mimeType: 'image/png',
      });
      expect(readContent).toHaveBeenCalled();
    } finally {
      readContent.mockRestore();
      if (previousLimit === undefined) delete process.env.AGENT_IMAGE_READ_LIMIT_BYTES;
      else process.env.AGENT_IMAGE_READ_LIMIT_BYTES = previousLimit;
    }
  });

  it('get_image 多版本素材不会用当前缩略图冒充指定历史版本', async () => {
    const f = await fixture();
    const first = Buffer.alloc(2048, 1);
    const asset = await f.assetStore.create({
      name: 'versioned.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: first,
      projectId: f.projectId,
      ownerId: f.session.user.id,
    });
    await f.assetStore.createVersion(
      asset.id,
      { content: Buffer.alloc(2048, 2) },
      { projectId: f.projectId },
    );
    await f.assetStore.putDerivative(
      asset.id,
      'thumbnail',
      { mimeType: 'image/jpeg', content: Buffer.from('wrong-current-preview') },
      { projectId: f.projectId },
    );
    const before = process.env.AGENT_IMAGE_READ_LIMIT_BYTES;
    process.env.AGENT_IMAGE_READ_LIMIT_BYTES = '1024';
    try {
      const result = await f.client.callTool({
        name: 'get_image',
        arguments: { assetId: asset.id, version: 1 },
      });
      expect(result.isError).not.toBe(true);
      expect(result.content).toContainEqual({
        type: 'image',
        mimeType: 'image/png',
        data: first.toString('base64'),
      });
      expect(result.structuredContent).not.toHaveProperty('derivative');
    } finally {
      if (before === undefined) delete process.env.AGENT_IMAGE_READ_LIMIT_BYTES;
      else process.env.AGENT_IMAGE_READ_LIMIT_BYTES = before;
    }
  });

  it('get_image 显式原图请求不降级，返回完整字节与实测摘要且保持项目隔离', async () => {
    const f = await fixture();
    const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 7);
    const asset = await f.assetStore.create({
      name: 'synthetic-original.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: bytes,
      projectId: f.projectId,
      ownerId: f.session.user.id,
    });
    await f.assetStore.putDerivative(
      asset.id,
      'thumbnail',
      {
        mimeType: 'image/jpeg',
        content: Buffer.from('small-preview'),
      },
      { projectId: f.projectId },
    );
    const derivative = vi.spyOn(f.assetStore, 'getDerivative');
    const result = await f.client.callTool({
      name: 'get_image',
      arguments: {
        assetId: asset.id,
        version: 1,
        variant: 'original',
      },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      assetId: asset.id,
      version: 1,
      sourceSizeBytes: bytes.length,
      sourceSha256: createHash('sha256').update(bytes).digest('hex'),
    });
    expect(result.content).toContainEqual({
      type: 'image',
      mimeType: 'image/png',
      data: bytes.toString('base64'),
    });
    expect(derivative).not.toHaveBeenCalled();
    const other = await f.assetStore.create({
      name: 'foreign-original.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: bytes,
      projectId: await f.createProject('原图权限隔离'),
      ownerId: f.session.user.id,
    });
    await expectToolError(
      f.client,
      'get_image',
      { assetId: other.id, version: 1, variant: 'original' },
      404,
      'canvas_request_failed',
    );
  });

  it('get_image 超限且无持久化缩略图时，按需生成缩略图预览', async () => {
    const thumbnail = Buffer.from('generated-thumbnail');
    const generate = vi.fn(async (): Promise<MediaDerivative[]> => [
      { kind: 'thumbnail', mimeType: 'image/jpeg', content: thumbnail },
    ]);
    const generator: MediaDerivativeGenerator = { generate };
    const f = await fixture(true, { mediaDerivativeGenerator: generator });
    const image = await f.assetStore.create({
      name: 'synthetic-generated-preview.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.alloc(2048, 3),
      projectId: f.projectId,
      ownerId: f.session.user.id,
    });
    const previousLimit = process.env.AGENT_IMAGE_READ_LIMIT_BYTES;
    process.env.AGENT_IMAGE_READ_LIMIT_BYTES = '1024';
    try {
      const result = await f.client.callTool({
        name: 'get_image',
        arguments: { assetId: image.id, version: 1 },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        assetId: image.id,
        version: 1,
        derivative: 'thumbnail',
      });
      expect(result.content).toContainEqual({
        type: 'image',
        data: thumbnail.toString('base64'),
        mimeType: 'image/jpeg',
      });
      expect(generate).toHaveBeenCalledTimes(1);
      // 生成后写回持久化衍生图：第二次读图不再重新解码原图。
      const stored = await f.assetStore.getDerivative(image.id, 'thumbnail', {
        projectId: f.projectId,
      });
      expect(stored?.content.equals(thumbnail)).toBe(true);
    } finally {
      if (previousLimit === undefined) delete process.env.AGENT_IMAGE_READ_LIMIT_BYTES;
      else process.env.AGENT_IMAGE_READ_LIMIT_BYTES = previousLimit;
    }
  });

  it('即使拥有其他项目，当前连接仍不能读取或取消其他项目的运行', async () => {
    const f = await fixture();
    const otherProject = await f.createProject('另一个运行项目');
    const canvasResponse = await f.app.inject({
      method: 'POST',
      url: `/v1/projects/${otherProject}/canvas/operations`,
      headers: f.headers,
      payload: { revision: 0, operations: [generatedNode('other-target')] },
    });
    expect(canvasResponse.statusCode).toBe(200);
    const submitted = await f.app.inject({
      method: 'POST',
      url: '/v1/nodes/other-target/runs',
      headers: f.headers,
      payload: { projectId: otherProject, canvasRevision: 1, idempotencyKey: 'other-project-run' },
    });
    expect(submitted.statusCode).toBe(202);
    const runId = submitted.json<{ run: { id: string } }>().run.id;
    const cancel = vi.spyOn(f.runService, 'cancel');
    await expectToolError(f.client, 'get_run', { runId }, 403, 'agent_scope_denied');
    await expectToolError(f.client, 'cancel_run', { runId }, 403, 'agent_scope_denied');
    expect(cancel).not.toHaveBeenCalled();
    await expect.poll(async () => (await f.runService.get(runId))?.status).toBe('succeeded');
  });
});

describe('服务器 MCP 连接地址', () => {
  async function urlFixture(
    payload: Record<string, unknown> = {},
    extra: Pick<BuildAppOptions, 'logger' | 'observability'> = {},
  ) {
    const f = await fixture(true, extra);
    const path = `${f.projectPath}/agent-url-connections`;
    const remote = {
      remoteAddress: '192.0.2.10',
      headers: { ...f.headers, host: 'canvas.example.test', 'x-forwarded-for': '198.51.100.10' },
    };
    const created = await f.app.inject({ method: 'POST', url: path, payload, ...remote });
    expect(created.statusCode).toBe(201);
    const { connection } = created.json<{
      connection: {
        id: string;
        projectId: string;
        allowGeneration: boolean;
        expiresAt: string | null;
        mcpPath: string;
      };
    }>();
    expect(connection.mcpPath).toMatch(
      new RegExp(`^${f.projectPath}/mcp\\?connection=[\\da-f-]{36}\\.[A-Za-z0-9_-]{43}$`),
    );
    expect(connection.expiresAt).toBeNull();
    expect(created.json()).not.toHaveProperty('token');
    expect(created.body).not.toContain('cva1.');
    const client = new Client({ name: 'synthetic-url-agent', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(connection.mcpPath, f.address)));
    const mcp = (url = connection.mcpPath, headers: Record<string, string> = {}, app = f.app) =>
      app.inject({
        method: 'POST',
        url,
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
          ...headers,
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'get_canvas', arguments: {} },
        },
      });
    return { ...f, path, remote, urlConnection: connection, urlClient: client, urlMcp: mcp };
  }

  it('远程登录可创建列出撤销；官方SDK仅复制URL就默认完成读取、连线调参和mock生成', async () => {
    const f = await urlFixture();
    expect(f.urlConnection.allowGeneration).toBe(true);
    const initial = await call<{ canvas: CanvasDocument }>(f.urlClient, 'get_canvas');
    const asset = await f.asset();
    const edited = await call<{ canvas: CanvasDocument }>(f.urlClient, 'apply_canvas_operations', {
      revision: initial.canvas.revision,
      operations: [
        sourceNode(asset.id),
        generatedNode(),
        { type: 'connect_nodes', edge },
        { type: 'update_node', nodeId: 'target', data: { parameters: { temperature: 0.6 } } },
      ],
    });
    const submitted = await call<{ run: RunRecord }>(f.urlClient, 'run_node', {
      nodeId: 'target',
      revision: edited.canvas.revision,
      idempotencyKey: 'default-url-generation',
    });
    await expect
      .poll(async () => (await f.runService.get(submitted.run.id))?.status)
      .toBe('succeeded');
    expect(edited.canvas.edges).toEqual([edge]);
    const listed = await f.app.inject({ method: 'GET', url: f.path, ...f.remote });
    expect(listed.json()).toEqual({
      available: true,
      connections: expect.arrayContaining([f.urlConnection]),
    });
    expect(listed.body).not.toContain('cva1.');
    const revoked = await f.app.inject({
      method: 'DELETE',
      url: `${f.path}/${f.urlConnection.id}`,
      ...f.remote,
    });
    expect(revoked.statusCode).toBe(204);
    expect((await f.urlMcp()).statusCode).toBe(401);
    expect(
      (await f.app.inject({ method: 'GET', url: f.path, ...f.remote }))
        .json<{ connections: Array<{ id: string }> }>()
        .connections.map((connection) => connection.id),
    ).toEqual([f.connection.connection.id]);
  });

  it('显式false的既有受限语义保留，其他账号或项目不能管理地址', async () => {
    const f = await urlFixture({ allowGeneration: false });
    await call(f.urlClient, 'apply_canvas_operations', {
      revision: 0,
      operations: [generatedNode()],
    });
    await expectToolError(
      f.urlClient,
      'run_node',
      { nodeId: 'target', revision: 1, idempotencyKey: 'url-read-edit-only' },
      403,
      'agent_scope_denied',
    );
    const other = await f.context.session({ email: 'foreign-url-manager@example.test' });
    const inaccessible = await f.app.inject({
      method: 'GET',
      url: f.path,
      headers: { authorization: `Bearer ${other.accessToken}` },
    });
    expect(inaccessible.statusCode).toBe(404);
    const otherProject = await f.createProject('URL隔离项目');
    const listed = await f.app.inject({
      method: 'GET',
      url: `/v1/projects/${otherProject}/agent-url-connections`,
      headers: f.headers,
    });
    expect(listed.json()).toEqual({ available: true, connections: [] });
    const wrongRevoke = await f.app.inject({
      method: 'DELETE',
      url: `/v1/projects/${otherProject}/agent-url-connections/${f.urlConnection.id}`,
      headers: f.headers,
    });
    expect(wrongRevoke.statusCode).toBe(404);
  });

  it('拒绝错误键、跨项目、重复/额外参数和混合认证，不允许其他API使用查询键', async () => {
    const f = await urlFixture();
    const other = await f.createProject('另一个URL项目');
    const key = new URL(f.urlConnection.mcpPath, f.address).searchParams.get('connection')!;
    const bad = await f.urlMcp(`${f.projectPath}/mcp?connection=${'x'.repeat(43)}`);
    expect(bad.statusCode).toBe(401);
    expect((await f.urlMcp(f.urlConnection.mcpPath.replace(f.projectId, other))).statusCode).toBe(
      401,
    );
    for (const url of [
      `${f.urlConnection.mcpPath}&connection=${key}`,
      `${f.urlConnection.mcpPath}&other=1`,
    ])
      expect((await f.urlMcp(url)).statusCode).toBe(400);
    for (const headers of [f.headers, f.agentHeaders, { cookie: 'synthetic=value' }])
      expect((await f.urlMcp(undefined, headers)).statusCode).toBe(400);
    expect(
      (await f.app.inject({ method: 'GET', url: `/v1/models?connection=${key}` })).statusCode,
    ).toBe(401);
  });

  it.each<Record<string, string>>([
    { origin: 'http://localhost:5173' },
    { origin: 'https://untrusted.example.test' },
    { 'sec-fetch-site': 'cross-site' },
  ])('拒绝浏览器来源 %j', async (headers) => {
    const f = await urlFixture();
    expect((await f.urlMcp(undefined, headers)).statusCode).toBe(403);
  });

  it.each(['disabled', 'revoked'] as const)('账户%s后连接立即失效并清理映射', async (state) => {
    const f = await urlFixture();
    if (state === 'disabled')
      await f.context.store.updateUser(f.session.user.id, { status: 'disabled' });
    else {
      const revoked = await f.app.inject({
        method: 'DELETE',
        url: `${f.projectPath}/agent-connections/${f.urlConnection.id}`,
        headers: f.headers,
      });
      expect(revoked.statusCode).toBe(204);
    }
    expect((await f.urlMcp()).statusCode).toBe(401);
    if (state === 'revoked')
      expect(
        (await f.app.inject({ method: 'GET', url: f.path, headers: f.headers }))
          .json<{ connections: Array<{ id: string }> }>()
          .connections.map((connection) => connection.id),
      ).not.toContain(f.urlConnection.id);
  });

  it('本地、URL、旧Bearer并发签发共用每项目20上限', async () => {
    const f = await fixture();
    const requests = Array.from({ length: 24 }, (_, index) => {
      const endpoint = ['agent-connections', 'local-agent-connections', 'agent-url-connections'][
        index % 3
      ];
      return f.app.inject({
        method: 'POST',
        url: `${f.projectPath}/${endpoint}`,
        headers: { ...f.headers, host: new URL(f.address).host },
        remoteAddress: '127.0.0.1',
        payload: {},
      });
    });
    const results = await Promise.all(requests);
    expect(results.filter((result) => result.statusCode === 201)).toHaveLength(19);
    expect(results.filter((result) => result.statusCode === 409)).toHaveLength(5);
    const listed = await f.app.inject({
      method: 'GET',
      url: `${f.projectPath}/agent-connections`,
      headers: f.headers,
    });
    expect(listed.json().connections).toHaveLength(20);
  });

  it('主服务关闭只撤销本地授权并保留URL连接，重启后原地址继续可用', async () => {
    const f = await urlFixture();
    const local = await f.app.inject({
      method: 'POST',
      url: `${f.projectPath}/local-agent-connections`,
      headers: { ...f.headers, host: new URL(f.address).host },
      remoteAddress: '127.0.0.1',
      payload: {},
    });
    expect(local.statusCode).toBe(201);
    let storeClosed = false;
    vi.spyOn(f.context.store, 'close').mockImplementation(async () => {
      storeClosed = true;
    });
    const revoke = f.context.store.revokeSession.bind(f.context.store);
    const revoked: string[] = [];
    vi.spyOn(f.context.store, 'revokeSession').mockImplementation(async (id, time) => {
      expect(storeClosed).toBe(false);
      revoked.push(id);
      await revoke(id, time);
    });
    await f.app.close();
    expect(storeClosed).toBe(true);
    expect(revoked).toContain(local.json().connection.id);
    expect(revoked).not.toContain(f.urlConnection.id);
    const restarted = buildApp({
      logger: false,
      ...f.context.appOptions,
      projectStore: f.projectStore,
      assetStore: f.assetStore,
      runService: f.runService,
    });
    apps.push(restarted);
    const reconnected = await f.urlMcp(undefined, {}, restarted);
    expect(reconnected.statusCode).toBe(200);
    expect(reconnected.body).toContain('"revision"');
    expect(reconnected.body).not.toContain('"isError":true');
  });

  it('URL键不会进入请求日志或遥测', async () => {
    const logs: string[] = [];
    const attributes: unknown[] = [];
    const f = await urlFixture(
      {},
      {
        logger: {
          level: 'info',
          stream: {
            write: (line) => {
              logs.push(line);
            },
          },
        },
        observability: {
          startSpan: (_name, attrs) => {
            attributes.push(attrs);
            return {
              setAttribute: (name, value) => {
                attributes.push({ [name]: value });
              },
              recordException: () => undefined,
              end: () => undefined,
            };
          },
          captureException: () => undefined,
        },
      },
    );
    expect((await f.urlMcp()).statusCode).toBe(200);
    const key = new URL(f.urlConnection.mcpPath, f.address).searchParams.get('connection')!;
    expect(logs.join('')).not.toContain(key);
    expect(JSON.stringify(attributes)).not.toContain(key);
  });
});

describe('本机免令牌 MCP 连接', () => {
  async function localFixture(allowGeneration = false) {
    const f = await fixture();
    const localHeaders = { ...f.headers, host: new URL(f.address).host };
    const path = `${f.projectPath}/local-agent-connections`;
    const created = await f.app.inject({
      method: 'POST',
      url: path,
      headers: localHeaders,
      remoteAddress: '127.0.0.1',
      payload: { allowGeneration, expiresInHours: 1 },
    });
    expect(created.statusCode).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const { connection } = created.json<{
      connection: { id: string; projectId: string; mcpUrl: string; allowGeneration: boolean };
    }>();
    expect(Object.keys(created.json())).toEqual(['connection']);
    expect(connection.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(connection).not.toHaveProperty('token');
    expect(created.body).not.toContain('cva1.');
    const client = new Client({ name: 'synthetic-local-agent', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(connection.mcpUrl)));
    return { ...f, connection, localHeaders, path, localClient: client };
  }

  it('官方 SDK 只用本地 URL 建图调参，保留 revision 和生成权限约束', async () => {
    const f = await localFixture();
    const initial = await call<{ canvas: CanvasDocument }>(f.localClient, 'get_canvas');
    expect(initial.canvas.revision).toBe(0);
    const changed = await call<{ canvas: CanvasDocument }>(
      f.localClient,
      'apply_canvas_operations',
      { revision: 0, operations: [generatedNode()] },
    );
    expect(changed.canvas.revision).toBe(1);
    await expectToolError(
      f.localClient,
      'apply_canvas_operations',
      { revision: 0, operations: [generatedNode('stale')] },
      409,
      'revision_conflict',
    );
    await expectToolError(
      f.localClient,
      'run_node',
      { nodeId: 'target', revision: 1, idempotencyKey: 'local-disallowed-run' },
      403,
      'agent_scope_denied',
    );
    expect(await f.runService.listByProject(f.projectId)).toEqual([]);
    const listed = await f.app.inject({
      method: 'GET',
      url: f.path,
      headers: f.localHeaders,
      remoteAddress: '127.0.0.1',
    });
    expect(listed.json()).toMatchObject({ available: true, connections: [f.connection] });
    expect(listed.body).not.toContain('cva1.');
    expect(listed.body).not.toContain('tokenHash');
    const account = await fetch(new URL('/v1/account/profile', f.connection.mcpUrl));
    expect(account.status).toBe(404);
    const another = await f.createProject('本地连接隔离项目');
    const foreign = await f.app.inject({
      method: 'GET',
      url: `/v1/projects/${another}/local-agent-connections`,
      headers: f.localHeaders,
      remoteAddress: '127.0.0.1',
    });
    expect(foreign.json().connections).toEqual([]);
  });

  it.each([
    { remoteAddress: '192.0.2.10', headers: {} },
    { remoteAddress: '127.0.0.1', headers: { host: 'canvas.example.test' } },
    { remoteAddress: '127.0.0.1', headers: { forwarded: 'for=127.0.0.1' } },
    { remoteAddress: '127.0.0.1', headers: { 'x-forwarded-for': '127.0.0.1' } },
    { remoteAddress: '127.0.0.1', headers: { 'x-forwarded-host': 'localhost' } },
  ])('管理接口拒绝非直接本机来源 %j', async (source) => {
    const f = await fixture();
    const request = {
      url: `${f.projectPath}/local-agent-connections`,
      headers: { ...f.headers, host: new URL(f.address).host, ...source.headers },
      remoteAddress: source.remoteAddress,
    };
    const listed = await f.app.inject({ ...request, method: 'GET' });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({
      available: false,
      reason: 'local_api_required',
      connections: [],
    });
    const created = await f.app.inject({ ...request, method: 'POST', payload: {} });
    expect(created.statusCode).toBe(403);
  });

  it('即使本机请求也必须登录且拥有当前项目，其他账号无法枚举或撤销连接', async () => {
    const f = await localFixture();
    const other = await f.context.session({ email: 'local-foreign-owner@example.test' });
    const local = { host: new URL(f.address).host };
    for (const headers of [local, { ...local, authorization: `Bearer ${other.accessToken}` }]) {
      const result = await f.app.inject({
        method: 'GET',
        url: f.path,
        headers,
        remoteAddress: '127.0.0.1',
      });
      expect(result.statusCode).toBe('authorization' in headers ? 404 : 401);
    }
    const otherProject = await f.createProject('不可撤销其他项目连接');
    const wrongProject = await f.app.inject({
      method: 'DELETE',
      url: `/v1/projects/${otherProject}/local-agent-connections/${f.connection.id}`,
      headers: f.localHeaders,
      remoteAddress: '127.0.0.1',
    });
    expect(wrongProject.statusCode).toBe(404);
    await call(f.localClient, 'get_canvas');
  });

  it.each<Record<string, string>>([
    { origin: 'http://localhost:5173' },
    { 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-mode': 'navigate' },
    { forwarded: 'for=127.0.0.1' },
    { 'x-forwarded-for': '127.0.0.1' },
    { host: 'localhost:80' },
  ])('本地 MCP 端口拒绝浏览器或代理来源 %j', async (headers) => {
    const f = await localFixture();
    const result = await rawLocalPost(f.connection.mcpUrl, headers);
    expect(result.status).toBe(403);
    expect(JSON.parse(result.body)).toMatchObject({ code: 'local_origin_rejected' });
    await call(f.localClient, 'get_canvas');
  });

  it('撤销即关闭端口；主 API 关闭同时释放已连接客户端的本地端口', async () => {
    const f = await localFixture();
    const revoked = await f.app.inject({
      method: 'DELETE',
      url: `${f.path}/${f.connection.id}`,
      headers: f.localHeaders,
      remoteAddress: '127.0.0.1',
    });
    expect(revoked.statusCode).toBe(204);
    await expect(fetch(f.connection.mcpUrl)).rejects.toThrow();
    const other = await localFixture();
    await call(other.localClient, 'get_canvas');
    await other.app.close();
    await expect(fetch(other.connection.mcpUrl)).rejects.toThrow();
    await expect(other.localClient.listTools()).rejects.toThrow();
  });

  it.each(['disabled', 'revoked'] as const)(
    '账户%s后每次调用重新校验并停用本地连接',
    async (state) => {
      const f = await localFixture();
      if (state === 'disabled')
        await f.context.store.updateUser(f.session.user.id, { status: 'disabled' });
      else await f.context.auth.logoutAll(f.session.user.id);
      // SDK 的后台 GET 也会立即触发校验，可能已经先关闭失效端口。
      await expect(f.localClient.listTools()).rejects.toThrow();
      await expect
        .poll(async () => {
          try {
            await fetch(f.connection.mcpUrl);
            return false;
          } catch {
            return true;
          }
        })
        .toBe(true);
    },
  );

  it('MCP 写操作遇到上游只读 503 时透传安全提示并在恢复后自动放行', async () => {
    let status: 'active' | 'unavailable' = 'active';
    let upstreamHealthy = false;
    const newApiAccount = {
      options: {
        webUrl: 'http://localhost:8080',
        client: { options: { redirectUri: 'http://localhost:8080/v1/auth/newapi/callback' } },
      },
      identity: vi.fn(async () => ({ status })),
      recoverUnavailableIdentity: vi.fn(async () => {
        if (!upstreamHealthy) return { status: 'unavailable' };
        status = 'active';
        return { status: 'active' };
      }),
    } as unknown as NonNullable<BuildAppOptions['newApiAccount']>;
    const f = await fixture(true, { newApiAccount });
    status = 'unavailable';

    const blocked = await expectToolError(
      f.client,
      'apply_canvas_operations',
      { revision: 0, operations: [generatedNode('node-blocked')] },
      503,
      'upstream_unavailable',
    );
    expect(blocked.structuredContent).toMatchObject({
      error: {
        status: 503,
        code: 'upstream_unavailable',
        message: 'New API 暂不可用，当前作品只读',
      },
    });

    upstreamHealthy = true;
    const recovered = await call<{ canvas: CanvasDocument }>(f.client, 'apply_canvas_operations', {
      revision: 0,
      operations: [generatedNode('node-recovered')],
    });
    expect(recovered.canvas.revision).toBe(1);
  });
});
