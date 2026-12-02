import type { FastifyInstance } from 'fastify';
import type { CanvasDocument, CanvasNode } from '@multimodal-canvas/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { MemoryAiSettingsStore } from './fixtures/memory-ai-settings';
import { buildApp } from './fixtures/test-app';
import { MemoryProjectStore } from './projects';
import { MemoryRunService } from './runs';

const apps: FastifyInstance[] = [];
beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('API_JWT_SECRET', 'synthetic-agent-submission-secret');
  vi.stubEnv('API_AUTH_TOKEN', '');
  vi.stubEnv('WORKER_PROVIDER', 'mock');
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const node = (id: string, prompt: string): CanvasNode => ({
  id,
  type: 'text',
  position: { x: 0, y: 0 },
  data: { label: id, mode: 'generate', mediaType: 'text', modelAlias: 'synthetic-text', prompt },
});

async function fixture(
  input: { allowGeneration?: boolean; upstream?: string; manual?: boolean } = {},
) {
  const context = new TestAuthContext();
  const session = await context.session({ email: 'agent-submission@example.test', role: 'admin' });
  const headers = { authorization: `Bearer ${session.accessToken}` };
  const projectStore = new MemoryProjectStore();
  const assetStore = new MemoryAssetStore();
  const runService = new MemoryRunService({ stepDelayMs: 0 });
  const create = vi.spyOn(runService, 'create');
  const settingsStore = new MemoryAiSettingsStore();
  settingsStore.replaceModels([
    {
      id: 'synthetic-text',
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
  });
  apps.push(app);
  const project = await projectStore.create(
    { name: 'synthetic agent submission fixture' },
    { ownerId: session.user.id },
  );
  const nodes = [node('target', '合成内容')];
  const edges: CanvasDocument['edges'] = [];
  if (input.upstream !== undefined) {
    const upstream = node('upstream', input.upstream);
    if (input.manual) {
      const asset = await assetStore.create({
        name: 'synthetic-manual-output.txt',
        mediaType: 'text',
        mimeType: 'text/plain',
        content: Buffer.from(input.upstream),
        projectId: project.id,
        ownerId: session.user.id,
      });
      upstream.data.manualOutput = true;
      upstream.data.assetId = asset.id;
      upstream.data.contentUrl = `/v1/assets/${asset.id}/versions/1/content`;
    }
    nodes.push(upstream);
    edges.push({
      id: 'upstream-target',
      sourceNodeId: 'upstream',
      sourceHandle: 'output:text',
      targetNodeId: 'target',
      targetHandle: 'input:content',
      order: 0,
    });
  }
  const canvas = await projectStore.updateCanvas(project.id, { revision: 0, nodes, edges });
  const issue = await app.inject({
    method: 'POST',
    url: `/v1/projects/${project.id}/agent-connections`,
    headers,
    payload: { allowGeneration: input.allowGeneration ?? true },
  });
  expect(issue.statusCode).toBe(201);
  const agentHeaders = { authorization: `Bearer ${issue.json<{ token: string }>().token}` };
  return {
    app,
    create,
    runService,
    projectStore,
    projectId: project.id,
    canvas,
    headers,
    agentHeaders,
    async run(key = 'explicit-command', human = false, revision = canvas.revision) {
      return app.inject({
        method: 'POST',
        url: '/v1/nodes/target/runs',
        headers: human ? headers : agentHeaders,
        payload: { projectId: project.id, canvasRevision: revision, idempotencyKey: key },
      });
    },
  };
}

describe('Agent 直接提交与幂等边界', () => {
  it('授权连接无需额外批准即可提交，同键并发只创建一个运行', async () => {
    const f = await fixture();
    const results = await Promise.all([f.run(), f.run(), f.run()]);
    expect(results.map((result) => result.statusCode)).toEqual([202, 202, 202]);
    expect(new Set(results.map((result) => result.json().run.id)).size).toBe(1);
    expect(await f.runService.listByProject(f.projectId)).toHaveLength(1);
  });

  it('独立的新命令使用独立幂等键，没有旧审批轮次或次数配额', async () => {
    const f = await fixture();
    for (const key of ['command-one', 'command-two', 'command-three']) {
      expect((await f.run(key)).statusCode).toBe(202);
    }
    expect(await f.runService.listByProject(f.projectId)).toHaveLength(3);
  });

  it('同键变更冻结配置仍拒绝，保留原运行', async () => {
    const f = await fixture();
    const first = await f.run();
    expect(first.statusCode).toBe(202);
    const updated = await f.projectStore.updateCanvas(f.projectId, {
      ...f.canvas,
      nodes: [node('target', '变更的合成内容')],
    });
    const conflicting = await f.run('explicit-command', false, updated.revision);
    expect(conflicting.statusCode).toBe(409);
    expect(conflicting.json()).toEqual({
      error: 'idempotency key was already used for a different run request',
    });
    const records = await f.runService.listByProject(f.projectId);
    expect(records).toHaveLength(1);
    expect(records[0]!.id).toBe(first.json().run.id);
  });

  it('认证、连接生成权限和画布版本检查仍生效', async () => {
    const f = await fixture({ allowGeneration: false });
    const denied = await f.run();
    expect(denied.statusCode).toBe(403);
    expect(denied.json().code).toBe('agent_scope_denied');
    const unauthenticated = await f.app.inject({
      method: 'POST',
      url: '/v1/nodes/target/runs',
      payload: { projectId: f.projectId, canvasRevision: f.canvas.revision },
    });
    expect(unauthenticated.statusCode).toBe(401);
    expect(f.create).not.toHaveBeenCalled();
    const stale = await f.run('manual-stale', true, f.canvas.revision - 1);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe('revision_conflict');
    expect(f.create).not.toHaveBeenCalled();
  });

  it('审批 GET/POST 路由不再存在', async () => {
    const f = await fixture();
    for (const method of ['GET', 'POST'] as const) {
      const response = await f.app.inject({
        method,
        url: `/v1/projects/${f.projectId}/agent-generation-approvals`,
        headers: f.headers,
        ...(method === 'POST' ? { payload: {} } : {}),
      });
      expect(response.statusCode).toBe(404);
    }
    expect(await f.runService.listByProject(f.projectId)).toEqual([]);
  });

  it('冻结 DAG 可直接提交，不要求额外的逐上游批准记录', async () => {
    const f = await fixture({ upstream: '' });
    const result = await f.run();
    expect(result.statusCode).toBe(202);
    expect(f.create.mock.calls[0]![0].nodes.map((candidate) => candidate.id)).toEqual([
      'target',
      'upstream',
    ]);
    expect(await f.runService.listByProject(f.projectId)).toHaveLength(1);
  });

  it.each([false, true])('已有文本上游 manualOutput=%s 正常使用', async (manual) => {
    const f = await fixture({ upstream: '已填写的合成内容', manual });
    const result = await f.run();
    expect(result.statusCode).toBe(202);
    expect(await f.runService.listByProject(f.projectId)).toHaveLength(1);
  });

  it('提交结果未知时沿用原幂等键查询，不产生第二条运行', async () => {
    const f = await fixture();
    const originalCreate = f.runService.create.bind(f.runService);
    f.create.mockImplementationOnce(async (...args) => {
      await originalCreate(...args);
      throw new Error('synthetic lost submission response');
    });
    expect((await f.run()).statusCode).toBe(500);
    const original = (await f.runService.listByProject(f.projectId))[0]!;
    const repeated = await f.run();
    expect(repeated.statusCode).toBe(202);
    expect(repeated.json().run.id).toBe(original.id);
    expect(await f.runService.listByProject(f.projectId)).toHaveLength(1);
  });

  it('Agent不能借retry或recover入口创建新attempt', async () => {
    const f = await fixture();
    const manual = await f.run('manual', true);
    expect(manual.statusCode).toBe(202);
    const runId = manual.json<{ run: { id: string } }>().run.id;
    for (const action of ['retry', 'recover']) {
      const result = await f.app.inject({
        method: 'POST',
        url: `/v1/runs/${runId}/${action}`,
        headers: f.agentHeaders,
        payload: {},
      });
      expect(result.statusCode).toBe(403);
      expect(result.json().code).toBe('agent_scope_denied');
    }
    expect(f.create).toHaveBeenCalledTimes(1);
  });
});
