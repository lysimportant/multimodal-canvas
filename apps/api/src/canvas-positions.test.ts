import { afterEach, describe, expect, it, vi } from 'vitest';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { MemoryProjectStore } from './projects';

const apps: ReturnType<typeof buildApp>[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllEnvs();
});

async function fixture() {
  vi.stubEnv('API_JWT_SECRET', 'synthetic-positions-test');
  const auth = new TestAuthContext();
  const store = new MemoryProjectStore();
  const app = buildApp({ logger: false, projectStore: store, ...auth.appOptions });
  apps.push(app);
  const owner = await auth.session({ email: 'positions@example.test' });
  const scope = { ownerId: owner.user.id };
  const headers = { authorization: `Bearer ${owner.accessToken}` };
  const project = await store.create({ name: 'Positions' }, scope);
  const url = `/v1/projects/${project.id}/canvas`;
  const document = await store.updateCanvas(
    project.id,
    {
      revision: 0,
      nodes: [
        {
          id: 'n',
          type: 'text',
          position: { x: 1, y: 2 },
          data: { label: 'Source', mediaType: 'text', mode: 'source', prompt: 'unchanged' },
        },
      ],
      edges: [],
    },
    scope,
  );
  const patch = (payload: object, credentials = headers) =>
    app.inject({ method: 'PATCH', url: url + '/positions', headers: credentials, payload });
  return { app, store, auth, url, headers, document, patch };
}

const move = { id: 'n', x: -1.25, y: 1000.125 };
const body = { revision: 1, positions: [move] };

describe('PATCH canvas/positions', () => {
  it('按能力启用，成功只回新修订和数量，重放及旧全图均不能覆盖新位置', async () => {
    const { app, store, url, headers, document, patch } = await fixture();
    const get = () => app.inject({ method: 'GET', url, headers });
    expect((await get()).headers['x-canvas-positions']).toBe('1');
    const read = vi.spyOn(store, 'getCanvas');
    const results = await Promise.all([patch(body), patch(body)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.statusCode === 200)!.json()).toEqual({
      revision: 2,
      updatedCount: 1,
    });
    expect(results.find((r) => r.statusCode === 409)!.json().revision).toBe(2);
    expect(read).not.toHaveBeenCalled();
    expect(
      (await app.inject({ method: 'PATCH', url, headers, payload: document })).statusCode,
    ).toBe(409);
    expect((await get()).json().canvas).toEqual({
      ...document,
      revision: 2,
      nodes: [{ ...document.nodes[0], position: { x: move.x, y: move.y } }],
    });
  });

  it('拒绝空批、重复 ID、混合内容、无效坐标和缺失节点，整批不改变画布', async () => {
    const { app, headers, url, document, patch } = await fixture();
    for (const invalid of [
      { ...body, revision: 0.1 },
      { ...body, positions: [] },
      { ...body, positions: [move, move] },
      { ...body, groups: [] },
      { ...body, positions: [{ ...move, data: { prompt: 'ignored?' } }] },
      { ...body, positions: [{ ...move, y: null }] },
      { ...body, positions: [move, { ...move, id: 'missing' }] },
    ]) {
      const response = await patch(invalid);
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe('invalid_positions');
    }
    expect((await app.inject({ method: 'GET', url, headers })).json().canvas).toEqual(document);
  });

  it('沿用项目归属，其他用户不能修改或获取修订号', async () => {
    const { auth, patch } = await fixture();
    const other = await auth.session({ email: 'other-positions@example.test' });
    const denied = await patch(body, { authorization: `Bearer ${other.accessToken}` });
    expect(denied.statusCode).toBe(404);
    expect(denied.json()).not.toHaveProperty('revision');
    expect((await patch(body)).statusCode).toBe(200);
  });

  it('旧存储不声明坐标能力，完整 PATCH 仍可用', async () => {
    const { app, headers, store, url, document, patch } = await fixture();
    Object.defineProperty(store, 'updateCanvasPositions', { value: undefined });
    const read = await app.inject({ method: 'GET', url, headers });
    expect(read.headers['x-canvas-positions']).toBeUndefined();
    const unsupported = await patch(body);
    expect(unsupported.statusCode).toBe(501);
    expect(unsupported.json().code).toBe('canvas_positions_unsupported');
    expect(
      (await app.inject({ method: 'PATCH', url, headers, payload: document })).statusCode,
    ).toBe(200);
  });
});
