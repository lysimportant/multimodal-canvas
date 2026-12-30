import type { RunRecord } from '@multimodal-canvas/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { MemoryAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { MemoryProjectStore } from './projects';
import { MemoryRunService } from './runs';
import { InvalidProjectRunCursorError, listProjectRunsPage } from './project-run-pagination';

function run(index: number, projectId = 'project', nodeId = 'target'): RunRecord {
  const createdAt = new Date(Date.UTC(2026, 10, 6, 0, 0, index)).toISOString();
  return {
    id: `run-${String(index).padStart(3, '0')}`,
    projectId,
    targetNodeId: nodeId,
    status: 'failed',
    progress: 0,
    attempt: 1,
    provider: 'mock',
    modelAlias: 'synthetic-video',
    createdAt,
    updatedAt: createdAt,
    snapshot: {
      projectId,
      targetNodeId: nodeId,
      modelAlias: 'synthetic-video',
      canvasRevision: 0,
      parameters: {},
      submittedAt: createdAt,
      nodes: [
        {
          id: nodeId,
          type: 'video',
          position: { x: 0, y: 0 },
          data: { label: 'Synthetic video', mediaType: 'video', mode: 'generate' },
        },
      ],
      edges: [],
      inputs: [],
    },
  };
}

function withVideoResult(record: RunRecord, assetId: string): RunRecord {
  return {
    ...record,
    status: 'succeeded',
    result: {
      provider: 'mock',
      summary: 'Synthetic video result',
      mediaType: 'video',
      targetNodeId: record.targetNodeId,
      inputCount: 0,
      asset: { assetId, contentUrl: `/v1/assets/${assetId}/content`, mimeType: 'video/mp4' },
    },
  };
}

describe('project run keyset pagination', () => {
  it('reads the newest records from unordered history and traverses over 50 without loss', () => {
    const history = Array.from({ length: 73 }, (_, index) => run(index));
    const shuffled = [...history.filter((_, i) => i % 2), ...history.filter((_, i) => !(i % 2))];
    const first = listProjectRunsPage(shuffled, 'project', { limit: 50 });
    expect(first.runs.map((entry) => entry.id)).toEqual(
      history
        .slice(23)
        .reverse()
        .map((entry) => entry.id),
    );
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toEqual(expect.any(String));
    // 插入最新运行、删除上一页边界记录均不改变下一页已有记录。
    const second = listProjectRunsPage(
      [...shuffled.filter((entry) => entry.id !== 'run-023'), run(100)],
      'project',
      { limit: 50, cursor: first.nextCursor! },
    );
    expect(second.runs.map((entry) => entry.id)).toEqual(
      history
        .slice(0, 23)
        .reverse()
        .map((entry) => entry.id),
    );
    expect(second).toMatchObject({ hasMore: false, nextCursor: null });
    expect(new Set([...first.runs, ...second.runs].map((entry) => entry.id)).size).toBe(73);
  });

  it('uses a stable ID order for equal timestamps and filters node and project before paging', () => {
    const history = Array.from({ length: 7 }, (_, index) => ({
      ...run(index, 'project', index % 2 ? 'other' : 'target'),
      createdAt: run(0).createdAt,
    }));
    history.unshift(run(99, 'foreign-project'));
    const first = listProjectRunsPage(history, 'project', { limit: 2, nodeId: 'target' });
    expect(first.runs.map((entry) => entry.id)).toEqual(['run-006', 'run-004']);
    const second = listProjectRunsPage(history.reverse(), 'project', {
      limit: 2,
      nodeId: 'target',
      cursor: first.nextCursor!,
    });
    expect(second.runs.map((entry) => entry.id)).toEqual(['run-002', 'run-000']);
    expect(second).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it('keeps the unpaged legacy response and defaults filtered pages to 20', () => {
    const history = Array.from({ length: 55 }, (_, index) => run(index));
    expect(listProjectRunsPage(history, 'project', {})).toEqual({ runs: history });
    const filtered = listProjectRunsPage(history, 'project', { nodeId: 'target' });
    expect(filtered.runs).toHaveLength(20);
    expect(filtered.runs[0]!.id).toBe('run-054');
    expect(filtered.hasMore).toBe(true);
    expect(listProjectRunsPage(history, 'project', { nodeId: 'missing' })).toEqual({
      runs: [],
      hasMore: false,
      nextCursor: null,
    });
  });

  it('rejects invalid cursors and cursors borrowed from another project or filter', () => {
    const history = [run(0), run(1)];
    const cursor = listProjectRunsPage(history, 'project', {
      limit: 1,
      nodeId: 'target',
    }).nextCursor!;
    for (const query of [
      { limit: 1, cursor: 'invalid!cursor' },
      { limit: 1, cursor: Buffer.from('{}').toString('base64url') },
      { limit: 1, cursor },
      { limit: 1, nodeId: 'other', cursor },
    ])
      expect(() => listProjectRunsPage(history, 'project', query)).toThrow(
        InvalidProjectRunCursorError,
      );
    expect(() =>
      listProjectRunsPage(history, 'other-project', { limit: 1, nodeId: 'target', cursor }),
    ).toThrow(InvalidProjectRunCursorError);
  });
});

const applications: FastifyInstance[] = [];
beforeEach(() => {
  vi.stubEnv('API_AUTH_TOKEN', '');
  vi.stubEnv('API_JWT_SECRET', 'synthetic-project-run-pagination-secret');
});
afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixture() {
  const auth = new TestAuthContext();
  const owner = await auth.session({ email: 'run-page-owner@example.test' });
  const other = await auth.session({ email: 'run-page-other@example.test' });
  const projectStore = new MemoryProjectStore();
  const project = await projectStore.create({ name: 'Runs' }, { ownerId: owner.user.id });
  const foreign = await projectStore.create({ name: 'Foreign' }, { ownerId: other.user.id });
  const assetStore = new MemoryAssetStore();
  const runService = new MemoryRunService();
  const history = Array.from({ length: 55 }, (_, index) =>
    run(index, project.id, index % 2 ? 'other' : 'target'),
  );
  const list = vi
    .spyOn(runService, 'listByProject')
    .mockResolvedValue([...history, run(99, foreign.id)]);
  const app = buildApp({
    logger: false,
    assetStore,
    projectStore,
    runService,
    ...auth.appOptions,
  });
  applications.push(app);
  return {
    app,
    assetStore,
    runService,
    list,
    project,
    foreign,
    headers: { authorization: `Bearer ${owner.accessToken}` },
  };
}

describe('GET project runs pagination', () => {
  it('preserves the full legacy list, exposes filtered pages, and redacts snapshots', async () => {
    const { app, project, headers } = await fixture();
    const url = `/v1/projects/${project.id}/runs`;
    const legacy = await app.inject({ method: 'GET', url, headers });
    expect(legacy.statusCode).toBe(200);
    expect(Object.keys(legacy.json())).toEqual(['runs']);
    expect(legacy.json().runs).toHaveLength(55);
    const first = await app.inject({
      method: 'GET',
      url: `${url}?nodeId=target&limit=20`,
      headers,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ hasMore: true, nextCursor: expect.any(String) });
    expect(first.json().runs).toHaveLength(20);
    expect(first.json().runs[0]).toMatchObject({ id: 'run-054', targetNodeId: 'target' });
    expect(first.json().runs[0].snapshot).not.toHaveProperty('nodes');
    const cursor = first.json().nextCursor as string;
    const second = await app.inject({
      method: 'GET',
      url: `${url}?nodeId=target&limit=20&cursor=${encodeURIComponent(cursor)}`,
      headers,
    });
    expect(second.json()).toMatchObject({ hasMore: false, nextCursor: null });
    expect(second.json().runs).toHaveLength(8);
    expect(second.json().runs[0].id).toBe('run-014');
  });

  it('validates pagination and keeps project authorization before history lookup', async () => {
    const { app, list, project, foreign, headers } = await fixture();
    for (const query of ['limit=51', 'limit=0', 'limit=no', 'nodeId=', 'cursor=bad!']) {
      const response = await app.inject({
        method: 'GET',
        url: `/v1/projects/${project.id}/runs?${query}`,
        headers,
      });
      expect(response.statusCode).toBe(400);
    }
    list.mockClear();
    const denied = await app.inject({
      method: 'GET',
      url: `/v1/projects/${foreign.id}/runs?limit=20`,
      headers,
    });
    expect(denied.statusCode).toBe(404);
    expect(list).not.toHaveBeenCalled();
  });
});

describe('latest project run view', () => {
  it('uses creation time, attempt, and ID, then checks deletion only for the chosen outputs', async () => {
    const { app, assetStore, list, project, foreign, headers } = await fixture();
    const older = {
      ...withVideoResult(run(1, project.id), 'older-result'),
      updatedAt: run(50).updatedAt,
    };
    const createdAt = run(2).createdAt;
    const lowerAttempt = {
      ...withVideoResult(run(9, project.id), 'lower-attempt-result'),
      createdAt,
    };
    const tied = { ...withVideoResult(run(3, project.id), 'tied-result'), createdAt, attempt: 2 };
    const latest = {
      ...withVideoResult(run(4, project.id), 'missing-output'),
      createdAt,
      attempt: 2,
    };
    const failed = run(6, project.id, 'other');
    const reverse = run(10, project.id);
    reverse.snapshot.reversePrompt = { assetId: 'reverse-asset', assetVersion: 1, automatic: true };
    const optimization = run(11, project.id);
    optimization.snapshot.promptOptimization = {
      nodeId: 'target',
      skillId: 'synthetic-skill',
      skillVersion: '1',
      input: { version: 1, blocks: [{ type: 'text', text: 'Synthetic prompt' }] },
    };
    list.mockResolvedValue([
      lowerAttempt,
      older,
      latest,
      tied,
      withVideoResult(run(5, project.id, 'other'), 'stale-other-result'),
      failed,
      reverse,
      optimization,
      run(99, foreign.id),
    ]);
    const missing = vi
      .spyOn(assetStore, 'missingStoredAssetIds')
      .mockResolvedValue(['missing-output']);
    const response = await app.inject({
      method: 'GET',
      url: `/v1/projects/${project.id}/runs`,
      headers: { ...headers, 'x-canvas-run-view': 'latest', origin: 'http://localhost:5173' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers.vary).toContain('Origin');
    expect(response.headers.vary).toContain('x-canvas-run-view');
    expect(response.json()).toEqual({
      runs: [
        expect.objectContaining({ id: latest.id, status: 'succeeded' }),
        expect.objectContaining({ id: failed.id, status: 'failed' }),
      ],
      deletedAssetIds: ['missing-output'],
    });
    expect(response.json().runs[0].snapshot).not.toHaveProperty('nodes');
    expect(missing).toHaveBeenCalledExactlyOnceWith(['missing-output']);
  });

  it('uses the optional query only for the unpaged view and retains pagination and error boundaries', async () => {
    const { app, list, runService, project, foreign, headers } = await fixture();
    const latest = vi.fn(async () => [run(54, project.id)]);
    Object.assign(runService, { listLatestByProject: latest });
    const url = `/v1/projects/${project.id}/runs`;
    const latestHeaders = { ...headers, 'x-canvas-run-view': 'latest' };

    const legacy = await app.inject({ method: 'GET', url, headers });
    expect(legacy.json().runs).toHaveLength(55);
    expect(legacy.headers.vary).toContain('x-canvas-run-view');
    const first = await app.inject({
      method: 'GET',
      url: `${url}?limit=2`,
      headers: latestHeaders,
    });
    expect(first.json().runs.map((entry: RunRecord) => entry.id)).toEqual(['run-054', 'run-053']);
    const cursor = first.json().nextCursor as string;
    const second = await app.inject({
      method: 'GET',
      url: `${url}?cursor=${cursor}`,
      headers: latestHeaders,
    });
    expect(second.json().runs[0].id).toBe('run-052');
    const filtered = await app.inject({
      method: 'GET',
      url: `${url}?nodeId=target`,
      headers: latestHeaders,
    });
    expect(filtered.json().runs).toHaveLength(20);
    const invalid = await app.inject({
      method: 'GET',
      url: `${url}?cursor=bad!`,
      headers: latestHeaders,
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().code).toBe('invalid_run_cursor');
    const denied = await app.inject({
      method: 'GET',
      url: `/v1/projects/${foreign.id}/runs`,
      headers: latestHeaders,
    });
    expect(denied.statusCode).toBe(404);
    expect(latest).not.toHaveBeenCalled();

    list.mockClear();
    const response = await app.inject({ method: 'GET', url, headers: latestHeaders });
    expect(response.statusCode).toBe(200);
    expect(response.json().runs.map((entry: RunRecord) => entry.id)).toEqual(['run-054']);
    expect(latest).toHaveBeenCalledExactlyOnceWith(project.id);
    latest.mockRejectedValueOnce(new Error('synthetic latest lookup diagnostic'));
    const error = await app.inject({ method: 'GET', url, headers: latestHeaders });
    expect(error.statusCode).toBe(500);
    expect(error.json()).toMatchObject({ code: 'internal_error', requestId: expect.any(String) });
    expect(error.body).not.toContain('synthetic latest lookup diagnostic');
    expect(list).not.toHaveBeenCalled();
  });

  it.each([
    { mode: 'latest', query: '', header: 'latest', includeOlder: false },
    { mode: 'filtered', query: '?nodeId=target', header: 'latest', includeOlder: true },
    { mode: 'legacy', query: '', header: undefined, includeOlder: true },
  ])(
    'publishes the $mode SSE replay and changes arriving during replay',
    async ({ query, header, includeOlder }) => {
      const { app, list, runService, project, headers } = await fixture();
      const older = { ...run(1, project.id), updatedAt: '2020-01-01T00:00:20.000Z' };
      const current = { ...run(2, project.id), updatedAt: '2020-01-01T00:00:02.000Z' };
      const incoming = run(3, project.id, 'other');
      list.mockImplementation(async () => {
        incoming.updatedAt = new Date().toISOString();
        return [older, current];
      });
      const changes = vi.fn(async (_projectId: string, since: Date) =>
        [older, incoming].filter((record) => new Date(record.updatedAt) >= since),
      );
      Object.assign(runService, { listProjectRunChanges: changes });
      const get = vi
        .spyOn(runService, 'get')
        .mockImplementation(async (id) => [older, incoming].find((record) => record.id === id));
      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${address}/v1/projects/${project.id}/events${query}`, {
        headers: header ? { ...headers, 'x-canvas-run-view': header } : headers,
        signal: AbortSignal.timeout(3_000),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('vary')).toContain('x-canvas-run-view');
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let stream = '';
      try {
        while (!stream.includes(`"id":"${incoming.id}"`) || !stream.endsWith('\n\n')) {
          const chunk = await reader.read();
          if (chunk.done) break;
          stream += decoder.decode(chunk.value, { stream: true });
        }
      } finally {
        await reader.cancel();
      }
      const eventRuns = stream
        .split('\n\n')
        .filter((block) => block.startsWith('event: run.updated\n'))
        .map((block) => JSON.parse(block.split('\ndata: ')[1]!));
      expect(eventRuns.map((record: RunRecord) => record.id)).toEqual(
        includeOlder ? [older.id, current.id, incoming.id] : [current.id, incoming.id],
      );
      expect(eventRuns[0].snapshot).not.toHaveProperty('nodes');
      expect(list).toHaveBeenCalledExactlyOnceWith(project.id);
      expect(changes).toHaveBeenCalledWith(project.id, expect.any(Date));
      expect(get).toHaveBeenCalledWith(incoming.id);
    },
  );
});
