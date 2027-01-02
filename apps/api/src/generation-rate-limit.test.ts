import { PROMPT_SKILLS } from '@multimodal-canvas/domain';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MemoryAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { MemoryProjectStore } from './projects';
import { MemoryRunService, type RunService } from './runs';

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('API_AUTH_TOKEN', 'synthetic-service-token');
  vi.stubEnv('API_JWT_SECRET', 'synthetic-generation-rate-limit-secret');
  vi.stubEnv('API_RATE_LIMIT_PER_MINUTE', '1');
});

afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const auth = new TestAuthContext();
  const owner = await auth.session({ email: 'owner@example.test' });
  const ownerScope = { ownerId: owner.user.id };
  const projectStore = new MemoryProjectStore();
  const project = await projectStore.create({ name: 'Generation rate limit' }, ownerScope);
  const nodeId = 'generation-target';
  await projectStore.updateCanvas(
    project.id,
    {
      revision: 0,
      nodes: [
        {
          id: nodeId,
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'Generation target', mediaType: 'text', mode: 'generate' },
        },
      ],
      edges: [],
    },
    ownerScope,
  );
  const assetStore = new MemoryAssetStore();
  const asset = await assetStore.create({
    ...ownerScope,
    projectId: project.id,
    name: 'Reference image',
    mediaType: 'image',
    mimeType: 'image/png',
    content: Buffer.from('synthetic image'),
  });
  const runService = new MemoryRunService({ stepDelayMs: 60_000 });
  const recover = vi.fn<NonNullable<RunService['recover']>>(async (runId) => {
    const run = await runService.get(runId);
    if (!run) throw new Error('Unknown run in recovery fixture');
    return run;
  });
  const app = buildApp({
    ...auth.appOptions,
    logger: false,
    projectStore,
    assetStore,
    runService: Object.assign(runService, { recover }),
  });
  return {
    app,
    auth,
    projectStore,
    ownerScope,
    ownerHeaders: { authorization: `Bearer ${owner.accessToken}` },
    projectId: project.id,
    runUrl: `/v1/nodes/${nodeId}/runs`,
    reverseUrl: `/v1/assets/${asset.id}/versions/1/reverse-prompts`,
    nodeId,
    recover,
    runService,
  };
}

it('同修订 32 份只读一次整图，按各自的参数提交，不跨账号或延用已完成的读取', async () => {
  const { app, auth, projectStore, ownerHeaders, projectId, runUrl, runService } = await fixture();
  const other = await auth.session({ email: 'foreign@example.test' });
  const read = projectStore.getCanvas.bind(projectStore);
  const check = vi.spyOn(projectStore, 'getCanvasRevision');
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fullRead = vi.spyOn(projectStore, 'getCanvas').mockImplementationOnce(async (...args) => {
    const canvas = await read(...args);
    await barrier;
    return canvas;
  });
  const submit = (index: number, headers = ownerHeaders) =>
    app.inject({
      method: 'POST',
      url: runUrl,
      headers,
      payload: {
        projectId,
        canvasRevision: 1,
        idempotencyKey: `parallel-${index}`,
        parameters: { prompt: `Draft ${index}` },
      },
    });
  try {
    const submissions = Promise.all(Array.from({ length: 32 }, (_, index) => submit(index)));
    await vi.waitFor(() => expect(fullRead).toHaveBeenCalledOnce());
    const foreign = await submit(0, { authorization: `Bearer ${other.accessToken}` });
    expect(foreign.statusCode).toBe(404);
    release();
    const responses = await submissions;
    expect(responses.map((response) => response.statusCode)).toEqual(Array(32).fill(202));
    expect(new Set(responses.map((response) => response.json().run.id)).size).toBe(32);
    expect(fullRead).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalledOnce();
    for (const [index, response] of responses.entries()) {
      const run = await runService.get(response.json().run.id);
      expect(run?.snapshot.parameters.prompt).toBe(`Draft ${index}`);
    }
    expect((await submit(32)).statusCode).toBe(202);
    expect(fullRead).toHaveBeenCalledTimes(3);
    expect(check).toHaveBeenCalledOnce();
  } finally {
    release();
    await app.close();
  }
});

it('合并读取期间另一个标签页保存时，旧修订仍被拒绝，失败后可以重新读取', async () => {
  const { app, projectStore, ownerScope, ownerHeaders, projectId, runUrl, runService } =
    await fixture();
  const initial = (await projectStore.getCanvas(projectId, ownerScope))!;
  const submit = (canvasRevision: number, key: string) =>
    app.inject({
      method: 'POST',
      url: runUrl,
      headers: ownerHeaders,
      payload: { projectId, canvasRevision, idempotencyKey: key },
    });
  const fullRead = vi.spyOn(projectStore, 'getCanvas').mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await projectStore.updateCanvas(projectId, initial, ownerScope);
    return initial;
  });
  try {
    const stale = await Promise.all([submit(1, 'old-one'), submit(1, 'old-two')]);
    for (const response of stale) {
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'revision_conflict', revision: 2 });
    }
    expect(await runService.listByProject(projectId)).toHaveLength(0);
    fullRead.mockRejectedValueOnce(new Error('synthetic read failure'));
    expect((await submit(2, 'failing-read')).statusCode).toBe(500);
    expect((await submit(2, 'new')).statusCode).toBe(202);
    expect(await runService.listByProject(projectId)).toHaveLength(1);
  } finally {
    await app.close();
  }
});

it('让已认证用户在通用额度耗尽前后继续提交各类生成请求', async () => {
  const {
    app,
    ownerHeaders: headers,
    projectId,
    runUrl,
    reverseUrl,
    nodeId,
    recover,
    runService,
  } = await fixture();
  try {
    const submit = (idempotencyKey: string) =>
      app.inject({ method: 'POST', url: runUrl, headers, payload: { projectId, idempotencyKey } });
    const initial = await submit('first');
    expect(initial.statusCode, initial.body).toBe(202);
    const initialId = initial.json().run.id as string;

    const list = await app.inject({ method: 'GET', url: '/v1/projects', headers });
    expect(list.statusCode).toBe(200);
    expect(list.headers['x-ratelimit-remaining']).toBe('0');
    const limitedRead = await app.inject({
      method: 'GET',
      url: `${reverseUrl}?projectId=${projectId}`,
      headers,
    });
    expect(limitedRead.statusCode).toBe(429);
    expect(limitedRead.json()).toMatchObject({ code: 'rate_limit_exceeded' });
    const limitedWrite = await app.inject({
      method: 'POST',
      url: `/v1/runs/${initialId}/cancel`,
      headers,
    });
    expect(limitedWrite.statusCode).toBe(429);
    expect(limitedWrite.json()).toMatchObject({ code: 'rate_limit_exceeded' });

    const responses = await Promise.all(['second', 'third', 'fourth'].map(submit));
    for (const response of responses) {
      expect(response.statusCode, response.body).toBe(202);
      expect(response.headers['x-ratelimit-limit']).toBeUndefined();
      expect(response.json().run.status).toBe('queued');
    }
    const repeated = await submit('first');
    expect(repeated.statusCode, repeated.body).toBe(202);
    expect(repeated.json().run.id).toBe(initialId);
    expect(await runService.listByProject(projectId)).toHaveLength(4);

    const reverse = await app.inject({
      method: 'POST',
      url: reverseUrl,
      headers,
      payload: { projectId, modelAlias: 'mock-text', idempotencyKey: 'reverse' },
    });
    expect(reverse.statusCode, reverse.body).toBe(202);
    const optimize = await app.inject({
      method: 'POST',
      url: `/v1/projects/${projectId}/prompt-optimizations`,
      headers,
      payload: {
        nodeId,
        skillId: PROMPT_SKILLS[0]!.id,
        mediaType: 'text',
        modelAlias: 'mock-text',
        idempotencyKey: 'optimize',
        promptDocument: { version: 1, blocks: [{ type: 'text', text: 'Synthetic prompt' }] },
      },
    });
    expect(optimize.statusCode, optimize.body).toBe(202);

    await runService.cancel(initialId);
    await vi.waitFor(async () => {
      expect((await runService.get(initialId))?.status).toBe('cancelled');
    });
    const retry = await app.inject({ method: 'POST', url: `/v1/runs/${initialId}/retry`, headers });
    expect(retry.statusCode, retry.body).toBe(202);
    expect(retry.json().run.id).not.toBe(initialId);
    const recovery = await app.inject({
      method: 'POST',
      url: `/v1/runs/${initialId}/recover`,
      headers,
      payload: { retrieveOnly: true },
    });
    expect(recovery.statusCode, recovery.body).toBe(202);
    expect(recovery.json().run.id).toBe(initialId);
    expect(recover).toHaveBeenCalledExactlyOnceWith(initialId, { retrieveOnly: true });
  } finally {
    await app.close();
  }
});

it('维持生成入口的用户校验、项目归属校验和服务令牌限流', async () => {
  const { app, auth, projectId, runUrl, runService } = await fixture();
  try {
    const request = {
      method: 'POST' as const,
      url: runUrl,
      payload: { projectId, idempotencyKey: 'blocked' },
    };
    const anonymous = await app.inject(request);
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json()).toMatchObject({ code: 'authentication_missing' });

    const unknown = await new TestAuthContext().session({ email: 'unknown@example.test' });
    const unknownResponse = await app.inject({
      ...request,
      headers: { authorization: `Bearer ${unknown.accessToken}` },
    });
    expect(unknownResponse.statusCode).toBe(401);
    expect(unknownResponse.json()).toMatchObject({ code: 'invalid_token' });

    const other = await auth.session({ email: 'other@example.test' });
    const otherHeaders = { authorization: `Bearer ${other.accessToken}` };
    expect(
      (await app.inject({ method: 'GET', url: '/v1/projects', headers: otherHeaders })).statusCode,
    ).toBe(200);
    const unauthorized = await app.inject({ ...request, headers: otherHeaders });
    expect(unauthorized.statusCode).toBe(404);
    expect(unauthorized.json()).toMatchObject({ error: 'project not found' });

    const serviceHeaders = { authorization: 'Bearer synthetic-service-token' };
    expect(
      (await app.inject({ method: 'GET', url: '/v1/projects', headers: serviceHeaders }))
        .statusCode,
    ).toBe(200);
    const limitedService = await app.inject({ ...request, headers: serviceHeaders });
    expect(limitedService.statusCode).toBe(429);
    expect(limitedService.json()).toMatchObject({ code: 'rate_limit_exceeded' });
    expect(await runService.listByProject(projectId)).toHaveLength(0);
  } finally {
    await app.close();
  }
});
