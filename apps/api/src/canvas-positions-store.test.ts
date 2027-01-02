import type { CanvasDocument } from '@multimodal-canvas/domain';
import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { MemoryProjectStore, PrismaProjectStore, type CanvasPositionsPatch } from './projects';

const owner = { ownerId: 'owner-a' };
const projectId = '22222222-2222-4222-8222-222222222222';
const canvasId = '33333333-3333-4333-8333-333333333333';
const otherCanvasId = '44444444-4444-4444-8444-444444444444';
const moved = { id: 'node-0', x: -12.5, y: 42.25 };

const originalCanvas: CanvasDocument = {
  revision: 0,
  nodes: ['node-0', 'node-1'].map((id) => ({
    id,
    type: 'text',
    position: { x: 0, y: 0 },
    width: 240,
    data: { label: id, mediaType: 'text', mode: 'generate' },
  })),
  edges: [
    {
      id: 'edge-1',
      sourceNodeId: 'node-0',
      sourceHandle: 'out',
      targetNodeId: 'node-1',
      targetHandle: 'in',
      order: 0,
    },
  ],
  groups: [
    {
      id: 'group-1',
      name: 'Group',
      position: { x: 0, y: 0 },
      width: 480,
      height: 320,
      nodeIds: ['node-0', 'node-1'],
    },
  ],
};

async function createMemoryFixture() {
  const store = new MemoryProjectStore();
  const project = await store.create({ name: 'Synthetic canvas' }, owner);
  const canvas = await store.updateCanvas(project.id, originalCanvas, owner);
  return { store, id: project.id, canvas };
}

function createPrismaFixture(nodeCount = 1) {
  const initialUpdatedAt = new Date(0);
  const availableNodes = Array.from({ length: nodeCount }, (_, index) => ({
    id: `node-${index}`,
    canvasId,
    x: 0,
    y: 0,
    label: 'original',
  }));
  const state = {
    revision: 1,
    updatedAt: initialUpdatedAt,
    groups: structuredClone(originalCanvas.groups ?? []),
    nodes: new Map(
      [
        ...availableNodes,
        { ...availableNodes[0]!, id: 'foreign-node', canvasId: otherCanvasId },
      ].map((node) => [node.id, node]),
    ),
  };
  let draft = structuredClone(state);

  type CanvasWhere = { projectId: string; project?: { ownerId: string } };
  function matchesCanvas(where: CanvasWhere): boolean {
    return (
      where.projectId === projectId && (!where.project || where.project.ownerId === owner.ownerId)
    );
  }

  const transaction = {
    canvas: {
      updateManyAndReturn: vi.fn(
        async ({ where }: { where: CanvasWhere & { revision: number } }) => {
          if (!matchesCanvas(where) || where.revision !== draft.revision) return [];
          return [
            { id: canvasId, revision: ++draft.revision, groups: structuredClone(draft.groups) },
          ];
        },
      ),
      update: vi.fn(async ({ data }: { data: { groups: typeof state.groups } }) => {
        draft.groups = structuredClone(data.groups);
        return { id: canvasId };
      }),
      findFirst: vi.fn(async ({ where }: { where: CanvasWhere }) =>
        matchesCanvas(where) ? { revision: draft.revision } : null,
      ),
    },
    project: {
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string; ownerId?: string };
          data: { updatedAt: Date };
        }) => {
          if (where.id !== projectId || (where.ownerId && where.ownerId !== owner.ownerId)) {
            return { count: 0 };
          }
          draft.updatedAt = data.updatedAt;
          return { count: 1 };
        },
      ),
    },
    $executeRaw: vi.fn(async (sql: Prisma.Sql) => {
      const [serialized, targetCanvas] = sql.values as [string, string];
      const positions: CanvasPositionsPatch['positions'] = JSON.parse(serialized);
      let count = 0;
      for (const { id, x, y } of positions) {
        const node = draft.nodes.get(id);
        if (node?.canvasId !== targetCanvas) continue;
        draft.nodes.set(id, { ...node, x, y });
        count += 1;
      }
      return count;
    }),
  };
  const $transaction = vi.fn(async (callback: (client: typeof transaction) => Promise<unknown>) => {
    draft = structuredClone(state);
    const result = await callback(transaction);
    Object.assign(state, draft);
    return result;
  });
  const store = new PrismaProjectStore({ $transaction } as never);
  return { store, transaction, $transaction, state, initialUpdatedAt };
}

describe('MemoryProjectStore position patches', () => {
  it('changes positions and project time while preserving canvas content', async () => {
    const { store, id, canvas } = await createMemoryFixture();
    const before = await store.get(id, owner);

    await expect(
      store.updateCanvasPositions(id, { revision: 1, positions: [moved] }, owner),
    ).resolves.toBe(2);
    await expect(store.getCanvas(id, owner)).resolves.toEqual({
      ...canvas,
      revision: 2,
      nodes: [{ ...canvas.nodes[0], position: { x: moved.x, y: moved.y } }, canvas.nodes[1]],
    });
    const after = await store.get(id, owner);
    expect(after!.updatedAt > before!.updatedAt).toBe(true);
    expect(canvas.nodes[0]?.position).toEqual({ x: 0, y: 0 });
  });

  it('updates groups and nodes atomically and rejects a missing group without advancing revision', async () => {
    const { store, id, canvas } = await createMemoryFixture();
    await expect(
      store.updateCanvasLayout(
        id,
        {
          revision: 1,
          positions: [moved],
          groupPositions: [{ id: 'group-1', x: 99, y: 101 }],
        },
        owner,
      ),
    ).resolves.toBe(2);
    await expect(store.getCanvas(id, owner)).resolves.toMatchObject({
      groups: [{ ...canvas.groups![0], position: { x: 99, y: 101 } }],
      nodes: [{ ...canvas.nodes[0], position: { x: moved.x, y: moved.y } }, canvas.nodes[1]],
    });
    await expect(
      store.updateCanvasLayout(
        id,
        { revision: 2, positions: [], groupPositions: [{ id: 'missing', x: 0, y: 0 }] },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'invalid_positions' });
    await expect(store.getCanvas(id, owner)).resolves.toMatchObject({
      revision: 2,
      groups: [{ id: 'group-1', position: { x: 99, y: 101 } }],
    });
  });

  it('checks ownership and conflicts and preserves the canvas when a node is missing', async () => {
    const { store, id, canvas } = await createMemoryFixture();
    const originalProject = await store.get(id, owner);
    const patch = { revision: 1, positions: [moved] };

    await expect(
      store.updateCanvasPositions(id, patch, { ownerId: 'owner-b' }),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      store.updateCanvasPositions(id, { ...patch, revision: 0 }, owner),
    ).rejects.toMatchObject({
      code: 'revision_conflict',
      revision: 1,
    });
    await expect(
      store.updateCanvasPositions(
        id,
        { revision: 1, positions: [moved, { ...moved, id: 'missing' }] },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'invalid_positions' });
    await expect(store.getCanvas(id, owner)).resolves.toEqual(canvas);
    await expect(store.get(id, owner)).resolves.toEqual(originalProject);
  });
});

describe('PrismaProjectStore position patches', () => {
  it('writes only positions and timestamps without reading canvas contents', async () => {
    const { store, transaction, state, initialUpdatedAt } = createPrismaFixture();

    await expect(
      store.updateCanvasPositions(projectId, { revision: 1, positions: [moved] }, owner),
    ).resolves.toBe(2);

    expect(transaction.canvas.updateManyAndReturn).toHaveBeenCalledWith({
      where: { projectId, project: owner, revision: 1 },
      data: { revision: { increment: 1 } },
      select: { id: true, revision: true },
    });
    expect(transaction.canvas.findFirst).not.toHaveBeenCalled();
    expect(transaction.$executeRaw).toHaveBeenCalledTimes(1);
    const sql = transaction.$executeRaw.mock.calls[0]![0];
    expect(sql.text.replace(/\s+/g, ' ').trim()).toBe(
      'UPDATE "nodes" AS n SET "positionX" = v.x, "positionY" = v.y, "updatedAt" = NOW()::timestamp(3) ' +
        'FROM jsonb_to_recordset($1::jsonb) AS v( id text, x double precision, y double precision ) ' +
        'WHERE n."id" = v.id AND n."canvasId" = $2::uuid',
    );
    expect(sql.values).toEqual([JSON.stringify([moved]), canvasId]);
    expect(transaction.project.updateMany).toHaveBeenCalledWith({
      where: { id: projectId, ...owner },
      data: { updatedAt: expect.any(Date) },
    });
    expect(state.nodes.get(moved.id)).toMatchObject({ ...moved, label: 'original' });
    expect(state.updatedAt.getTime()).toBeGreaterThan(initialUpdatedAt.getTime());
  });

  it('locks and updates stored groups with the node batch in one revision', async () => {
    const { store, transaction, state } = createPrismaFixture();
    await expect(
      store.updateCanvasLayout(
        projectId,
        {
          revision: 1,
          positions: [moved],
          groupPositions: [{ id: 'group-1', x: 300, y: 400 }],
        },
        owner,
      ),
    ).resolves.toBe(2);
    expect(transaction.canvas.updateManyAndReturn).toHaveBeenCalledWith({
      where: { projectId, project: owner, revision: 1 },
      data: { revision: { increment: 1 } },
      select: { id: true, revision: true, groups: true },
    });
    expect(transaction.canvas.update).toHaveBeenCalledWith({
      where: { id: canvasId },
      data: {
        groups: [{ ...originalCanvas.groups![0], position: { x: 300, y: 400 } }],
      },
      select: { id: true },
    });
    expect(transaction.$executeRaw).toHaveBeenCalledTimes(1);
    expect(state.revision).toBe(2);
    expect(state.groups[0]).toMatchObject({
      ...originalCanvas.groups![0],
      position: { x: 300, y: 400 },
    });
    expect(state.nodes.get(moved.id)).toMatchObject({ ...moved, label: 'original' });
  });

  it('rolls back a layout batch when a later group ID is missing', async () => {
    const { store, transaction, state, initialUpdatedAt } = createPrismaFixture();
    await expect(
      store.updateCanvasLayout(
        projectId,
        {
          revision: 1,
          positions: [moved],
          groupPositions: [{ id: 'deleted-group', x: 300, y: 400 }],
        },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'invalid_positions' });
    expect(transaction.$executeRaw).not.toHaveBeenCalled();
    expect(transaction.canvas.update).not.toHaveBeenCalled();
    expect(transaction.project.updateMany).not.toHaveBeenCalled();
    expect(state.revision).toBe(1);
    expect(state.groups).toEqual(originalCanvas.groups);
    expect(state.nodes.get(moved.id)).toMatchObject({ x: 0, y: 0 });
    expect(state.updatedAt).toEqual(initialUpdatedAt);
  });

  it('applies more than 500 positions in one revision across parameterized batches', async () => {
    const { store, transaction, $transaction, state } = createPrismaFixture(501);
    const positions = Array.from({ length: 501 }, (_, index) => ({
      id: `node-${index}`,
      x: index,
      y: -index,
    }));

    await expect(
      store.updateCanvasPositions(projectId, { revision: 1, positions }, owner),
    ).resolves.toBe(2);
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(state.revision).toBe(2);
    expect(
      transaction.$executeRaw.mock.calls.map(([sql]) => JSON.parse(sql.values[0] as string).length),
    ).toEqual([500, 1]);
    expect(state.nodes.get('node-0')).toMatchObject({ x: 0, y: 0 });
    expect(state.nodes.get('node-500')).toMatchObject({ x: 500, y: -500 });
  });

  it('rolls back coordinates and revision if a later batch references a node outside the canvas', async () => {
    const { store, transaction, state, initialUpdatedAt } = createPrismaFixture(500);
    const positions = Array.from({ length: 500 }, (_, index) => ({
      id: `node-${index}`,
      x: 8,
      y: 9,
    }));
    positions.push({ ...moved, id: 'foreign-node' });

    await expect(
      store.updateCanvasPositions(projectId, { revision: 1, positions }, owner),
    ).rejects.toMatchObject({
      code: 'invalid_positions',
    });
    expect(transaction.$executeRaw).toHaveBeenCalledTimes(2);
    expect(transaction.project.updateMany).not.toHaveBeenCalled();
    expect(state.revision).toBe(1);
    expect(state.updatedAt).toEqual(initialUpdatedAt);
    expect(state.nodes.get('node-0')).toMatchObject({ x: 0, y: 0 });
    expect(state.nodes.get('foreign-node')).toMatchObject({ x: 0, y: 0 });
  });

  it('distinguishes a stale revision from a missing project or a different owner', async () => {
    const { store, transaction, state } = createPrismaFixture();
    const patch = { revision: 0, positions: [moved] };

    await expect(store.updateCanvasPositions(projectId, patch, owner)).rejects.toMatchObject({
      code: 'revision_conflict',
      revision: 1,
    });
    await expect(
      store.updateCanvasPositions(projectId, patch, { ownerId: 'owner-b' }),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      store.updateCanvasPositions('55555555-5555-4555-8555-555555555555', patch, owner),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(transaction.canvas.findFirst).toHaveBeenCalledWith({
      where: { projectId, project: owner },
      select: { revision: true },
    });
    expect(transaction.$executeRaw).not.toHaveBeenCalled();
    expect(state.revision).toBe(1);
  });

  it('returns not_found when Prisma rejects an invalid project UUID', async () => {
    const { store, transaction } = createPrismaFixture();
    transaction.canvas.updateManyAndReturn.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Malformed UUID', {
        code: 'P2023',
        clientVersion: Prisma.prismaVersion.client,
      }),
    );

    await expect(
      store.updateCanvasPositions('invalid-project-id', { revision: 1, positions: [moved] }, owner),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(transaction.$executeRaw).not.toHaveBeenCalled();
  });
});

it.each<{ name: string; positions: CanvasPositionsPatch['positions'] }>([
  { name: 'empty', positions: [] },
  { name: 'duplicate ID', positions: [moved, { ...moved, x: 100 }] },
  { name: 'infinite X', positions: [{ ...moved, x: Infinity }] },
  { name: 'NaN Y', positions: [{ ...moved, y: NaN }] },
])('rejects $name position patches without changing either store', async ({ positions }) => {
  const memory = await createMemoryFixture();
  const prisma = createPrismaFixture();
  const patch = { revision: 1, positions };

  await expect(memory.store.updateCanvasPositions(memory.id, patch, owner)).rejects.toMatchObject({
    code: 'invalid_positions',
  });
  await expect(prisma.store.updateCanvasPositions(projectId, patch, owner)).rejects.toMatchObject({
    code: 'invalid_positions',
  });
  await expect(memory.store.getCanvas(memory.id, owner)).resolves.toEqual(memory.canvas);
  expect(prisma.$transaction).not.toHaveBeenCalled();
});
