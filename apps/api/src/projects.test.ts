import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import type { CanvasNode } from '@multimodal-canvas/domain';

import {
  deepJsonEqual,
  FileProjectStore,
  MemoryProjectStore,
  PrismaProjectStore,
  type CanvasNodeChangeCounts,
} from './projects';

/** 不含成员的区域组，避免持久化兼容性测试依赖生成或资产数据。 */
const storedGroups = [
  {
    id: 'group_scene',
    name: '场景',
    position: { x: 10, y: 20 },
    width: 480,
    height: 320,
    nodeIds: [],
  },
];

describe('canvas group persistence compatibility', () => {
  it.each(['memory', 'file'] as const)('protects existing groups in the %s store', async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), 'multimodal-groups-'));
    const filePath = join(directory, 'projects.json');
    const store = mode === 'memory' ? new MemoryProjectStore() : new FileProjectStore({ filePath });
    try {
      const project = await store.create({ name: '分组兼容' });
      const saved = await store.updateCanvas(project.id, {
        revision: 0,
        nodes: [],
        edges: [],
        groups: storedGroups,
      });
      const restored = mode === 'file' ? new FileProjectStore({ filePath }) : store;
      await expect(restored.getCanvas(project.id)).resolves.toMatchObject({ groups: storedGroups });
      await expect(
        restored.updateCanvas(project.id, {
          revision: saved.revision,
          nodes: [],
          edges: [],
        }),
      ).rejects.toMatchObject({ code: 'incompatible_canvas' });
      await expect(restored.getCanvas(project.id)).resolves.toEqual(saved);
      await expect(
        restored.updateCanvas(project.id, {
          revision: saved.revision,
          nodes: [],
          edges: [],
          groups: [],
        }),
      ).resolves.toMatchObject({ revision: 2, groups: [] });
      if (restored instanceof FileProjectStore) await restored.close();
    } finally {
      if (store instanceof FileProjectStore) await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects an old client before modifying persisted nodes or groups', async () => {
    const updateMany = vi.fn();
    const transaction = {
      canvas: {
        findUnique: vi.fn(async () => ({ id: 'canvas-1', revision: 4, groups: storedGroups })),
        updateMany,
      },
    };
    const store = new PrismaProjectStore({
      $transaction: async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
    } as never);
    await expect(
      store.updateCanvas('project-1', {
        revision: 4,
        nodes: [],
        edges: [],
      }),
    ).rejects.toMatchObject({ code: 'incompatible_canvas' });
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe('Prisma canvas operations with historical asset references', () => {
  it.each([false, true])(
    'only validates changed bindings (version changed: %s)',
    async (changed) => {
      const assetId = '11111111-1111-4111-8111-111111111111';
      const data = {
        label: 'Historical reference',
        mediaType: 'image',
        mode: 'source',
        assetId,
        contentUrl: `/v1/assets/${assetId}/versions/1/content`,
      } as const;
      const transaction = {
        project: { update: vi.fn() },
        canvas: {
          findUnique: vi.fn().mockResolvedValue({ id: 'canvas-1', revision: 4 }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        asset: { findMany: vi.fn().mockResolvedValue([]) },
        canvasEdge: { deleteMany: vi.fn() },
        canvasNode: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'old-source',
              type: 'IMAGE',
              mode: 'SOURCE',
              label: data.label,
              assetId: null,
              contentUrl: data.contentUrl,
              data,
            },
          ]),
          deleteMany: vi.fn(),
          createMany: vi.fn(),
        },
      };
      const store = new PrismaProjectStore({
        $transaction: async (callback: (client: typeof transaction) => unknown) =>
          callback(transaction),
      } as never);
      const update = store.updateCanvas(
        'project-1',
        {
          revision: 4,
          nodes: [
            {
              id: 'old-source',
              type: 'image',
              position: { x: 0, y: 0 },
              data: {
                ...data,
                contentUrl: changed ? data.contentUrl.replace('/1/', '/2/') : data.contentUrl,
              },
            },
            {
              id: 'independent',
              type: 'image',
              position: { x: 400, y: 0 },
              data: { label: 'Independent', mediaType: 'image', mode: 'generate' },
            },
          ],
          edges: [],
        },
        {},
        undefined,
        { assetValidation: 'changed' },
      );
      if (changed) {
        await expect(update).rejects.toMatchObject({ code: 'invalid_asset' });
        expect(transaction.asset.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ id: { in: [assetId] } }),
          }),
        );
        expect(transaction.canvas.updateMany).not.toHaveBeenCalled();
        expect(transaction.canvasNode.deleteMany).not.toHaveBeenCalled();
        expect(transaction.canvasNode.createMany).not.toHaveBeenCalled();
      } else {
        await expect(update).resolves.toMatchObject({ revision: 5 });
        expect(transaction.asset.findMany).not.toHaveBeenCalled();
        expect(transaction.canvasNode.createMany).toHaveBeenCalledWith({
          data: [
            expect.objectContaining({ id: 'old-source', assetId: null, data }),
            expect.objectContaining({ id: 'independent', assetId: null }),
          ],
        });
      }
    },
  );
});

describe('workflow import persistence', () => {
  it.each(['memory', 'file'] as const)(
    'saves canvas and model defaults together in the %s store',
    async (mode) => {
      const directory = await mkdtemp(join(tmpdir(), 'multimodal-workflow-'));
      const filePath = join(directory, 'projects.json');
      const store =
        mode === 'memory' ? new MemoryProjectStore() : new FileProjectStore({ filePath });
      const owner = { ownerId: 'workflow-owner' };
      try {
        const project = await store.create({ name: 'Workflow target' }, owner);
        await store.updateModelDefaults(project.id, { image: 'preserved-model' }, owner);
        const canvas = await store.updateCanvas(
          project.id,
          { revision: 0, nodes: [], edges: [], groups: storedGroups },
          owner,
          { text: 'imported-model' },
        );
        await expect(
          store.updateCanvas(project.id, { ...canvas, revision: 0 }, owner, {
            text: 'stale-model',
          }),
        ).rejects.toMatchObject({ code: 'revision_conflict' });
        await expect(
          store.updateCanvas(
            project.id,
            canvas,
            { ownerId: 'other-owner' },
            { text: 'foreign-model' },
          ),
        ).rejects.toMatchObject({ code: 'not_found' });
        const restored = mode === 'file' ? new FileProjectStore({ filePath }) : store;
        try {
          expect(await restored.getCanvas(project.id, owner)).toEqual(canvas);
          expect(await restored.getModelDefaults(project.id, owner)).toEqual({
            image: 'preserved-model',
            text: 'imported-model',
          });
        } finally {
          if (restored instanceof FileProjectStore) await restored.close();
        }
      } finally {
        if (store instanceof FileProjectStore) await store.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});

describe('MemoryProjectStore listing', () => {
  it('returns project summaries in updatedAt descending order', async () => {
    const store = new MemoryProjectStore();
    const first = await store.create({ name: 'First' });
    const second = await store.create({ name: 'Second' });

    const projects = await store.list();

    expect(projects).toHaveLength(2);
    expect(projects.map((project) => project.id)).toEqual([second.id, first.id]);
    expect(projects[0]).not.toHaveProperty('canvas');
  });

  it('renames projects and soft archives them without deleting their canvas', async () => {
    const store = new MemoryProjectStore();
    const project = await store.create({ name: 'Draft' });

    await expect(store.update(project.id, { name: 'Final' })).resolves.toMatchObject({
      id: project.id,
      name: 'Final',
    });
    await expect(store.setArchived(project.id, true)).resolves.toMatchObject({
      id: project.id,
      archivedAt: expect.any(String),
    });
    await expect(store.list()).resolves.toEqual([]);
    await expect(store.list({}, { includeArchived: true })).resolves.toMatchObject([
      { id: project.id, name: 'Final', archivedAt: expect.any(String) },
    ]);
    await expect(store.getCanvas(project.id)).resolves.toMatchObject({ revision: 0 });

    await expect(store.setArchived(project.id, false)).resolves.toMatchObject({
      id: project.id,
      name: 'Final',
    });
    await expect(store.list()).resolves.toMatchObject([{ id: project.id, name: 'Final' }]);
  });

  it('hides internal workbench project from default listing and prevents deleting it', async () => {
    const store = new MemoryProjectStore();
    const internal = await store.create({ name: '__lovetv_workbench_internal__' });
    const visible = await store.create({ name: 'My Canvas' });

    await expect(store.list()).resolves.toEqual([expect.objectContaining({ id: visible.id })]);
    await expect(store.list({}, { includeArchived: true })).resolves.toEqual([
      expect.objectContaining({ id: visible.id }),
    ]);
    await expect(store.list({}, { includeInternal: true })).resolves.toHaveLength(2);

    await expect(store.delete(internal.id)).resolves.toBe(false);
    await expect(store.get(internal.id)).resolves.toMatchObject({ id: internal.id });

    await expect(store.delete(visible.id)).resolves.toBe(true);
    await expect(store.get(visible.id)).resolves.toBeUndefined();
    await expect(store.list()).resolves.toEqual([]);
  });
});

describe('FileProjectStore persistence', () => {
  it('recovers projects and canvases after the store is recreated', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'multimodal-projects-'));
    const filePath = join(directory, 'projects.json');
    try {
      const first = new FileProjectStore({ filePath });
      const project = await first.create({ name: 'Persistent project' }, { ownerId: 'user-1' });
      await first.updateCanvas(
        project.id,
        {
          revision: 0,
          nodes: [
            {
              id: 'node_text',
              type: 'text',
              position: { x: 12, y: 24 },
              data: {
                label: 'Prompt',
                mediaType: 'text',
                mode: 'generate',
                manualOutput: true,
                manualOutputRunId: 'run_explicit',
                assetId: 'asset_manual',
                contentUrl: '/v1/assets/asset_manual/content',
                mimeType: 'text/plain',
              },
            },
          ],
          edges: [],
        },
        { ownerId: 'user-1' },
      );
      await first.close();

      const restarted = new FileProjectStore({ filePath });
      await expect(restarted.get(project.id, { ownerId: 'user-1' })).resolves.toMatchObject({
        id: project.id,
        name: 'Persistent project',
      });
      await expect(restarted.getCanvas(project.id, { ownerId: 'user-1' })).resolves.toMatchObject({
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            data: {
              label: 'Prompt',
              mode: 'generate',
              manualOutput: true,
              manualOutputRunId: 'run_explicit',
              assetId: 'asset_manual',
              contentUrl: '/v1/assets/asset_manual/content',
              mimeType: 'text/plain',
            },
          },
        ],
      });
      await expect(restarted.get(project.id, { ownerId: 'other-user' })).resolves.toBeUndefined();
      await restarted.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('PrismaProjectStore canvas mapping', () => {
  it('preserves valid node data fields and strips internal dimensions when loading a persisted canvas', async () => {
    const findUnique = vi.fn().mockResolvedValue({
      revision: 4,
      nodes: [
        {
          id: 'node_image',
          type: 'IMAGE',
          mode: 'GENERATE',
          label: 'Image generator',
          positionX: 10,
          positionY: 20,
          assetId: null,
          contentUrl: null,
          data: {
            label: 'Image generator',
            createdAt: '2026-10-01T10:00:00.000Z',
            mediaType: 'image',
            mode: 'generate',
            enabled: false,
            stale: true,
            manualOutput: true,
            manualOutputRunId: 'run_explicit',
            prompt: 'A detailed mountain landscape',
            promptDocument: {
              version: 1,
              blocks: [{ type: 'text', text: 'A structured prompt' }],
            },
            promptSkillId: 'cinematic',
            generationCount: 2,
            generationBatch: { id: 'batch-1', rootNodeId: 'node_image', index: 0 },
            generationBatchExpanded: true,
            parameters: { quality: '2k', aspectRatio: '16:9' },
            inferenceStrength: 'high',
            modelAlias: 'image-special',
            platformModelId: '123e4567-e89b-42d3-a456-426614174199',
            credentialId: 'credential-1',
            assetId: 'asset-from-data',
            contentUrl: 'https://example.test/image.png',
            mimeType: 'image/png',
            __canvasWidth: 640,
            __canvasHeight: 480,
            internalOnly: 'must not leak',
          },
        },
      ],
      edges: [],
    });
    const store = new PrismaProjectStore({ canvas: { findUnique } } as never);

    const canvas = await store.getCanvas('project-id');

    expect(canvas?.nodes[0]).toMatchObject({
      type: 'image',
      width: 640,
      height: 480,
      data: {
        label: 'Image generator',
        createdAt: '2026-10-01T10:00:00.000Z',
        mediaType: 'image',
        mode: 'generate',
        enabled: false,
        stale: true,
        manualOutput: true,
        manualOutputRunId: 'run_explicit',
        prompt: 'A detailed mountain landscape',
        promptDocument: {
          version: 1,
          blocks: [{ type: 'text', text: 'A structured prompt' }],
        },
        promptSkillId: 'cinematic',
        generationCount: 2,
        generationBatch: { id: 'batch-1', rootNodeId: 'node_image', index: 0 },
        generationBatchExpanded: true,
        parameters: { quality: '2k', aspectRatio: '16:9' },
        inferenceStrength: 'high',
        modelAlias: 'image-special',
        credentialId: 'credential-1',
        assetId: 'asset-from-data',
        contentUrl: 'https://example.test/image.png',
        mimeType: 'image/png',
      },
    });
    expect(canvas?.nodes[0].data).not.toHaveProperty('__canvasWidth');
    expect(canvas?.nodes[0].data).not.toHaveProperty('__canvasHeight');
    expect(canvas?.nodes[0].data).not.toHaveProperty('internalOnly');
    expect(canvas?.nodes[0].data).not.toHaveProperty('platformModelId');
  });

  it('falls back to legacy node columns while retaining valid JSON fields', async () => {
    const findUnique = vi.fn().mockResolvedValue({
      revision: 2,
      nodes: [
        {
          id: 'legacy-node',
          type: 'TEXT',
          mode: 'TRANSFORM',
          label: 'Legacy column label',
          positionX: 1,
          positionY: 2,
          assetId: 'asset-from-column',
          contentUrl: 'https://example.test/legacy.txt',
          data: {
            prompt: 'Keep this prompt',
            stale: true,
            enabled: 'invalid',
            promptMetadata: 'must not leak',
          },
        },
      ],
      edges: [],
    });
    const store = new PrismaProjectStore({ canvas: { findUnique } } as never);

    await expect(store.getCanvas('project-id')).resolves.toMatchObject({
      revision: 2,
      nodes: [
        {
          type: 'text',
          data: {
            label: 'Legacy column label',
            mediaType: 'text',
            mode: 'generate',
            prompt: 'Keep this prompt',
            stale: true,
            assetId: 'asset-from-column',
            contentUrl: 'https://example.test/legacy.txt',
          },
        },
      ],
    });
  });

  it('lists project summaries ordered by most recently updated', async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        id: 'project_2',
        name: 'Second',
        ownerId: 'owner-2',
        createdAt: new Date('2026-08-25T00:00:00.000Z'),
        updatedAt: new Date('2026-08-25T02:00:00.000Z'),
        archivedAt: null,
      },
      {
        id: 'project_1',
        name: 'First',
        ownerId: 'owner-1',
        createdAt: new Date('2026-08-25T00:00:00.000Z'),
        updatedAt: new Date('2026-08-25T01:00:00.000Z'),
        archivedAt: null,
      },
    ]);
    const store = new PrismaProjectStore({ project: { findMany } } as never);

    await expect(store.list()).resolves.toMatchObject([
      { id: 'project_2', name: 'Second', ownerId: 'owner-2' },
      { id: 'project_1', name: 'First', ownerId: 'owner-1' },
    ]);
    expect(findMany).toHaveBeenCalledWith({
      where: { archivedAt: null, name: { not: '__lovetv_workbench_internal__' } },
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        ownerId: true,
        name: true,
        createdAt: true,
        updatedAt: true,
        archivedAt: true,
      },
    });
  });

  it('scopes project and global asset references to the authenticated owner', async () => {
    const assetId = '11111111-1111-4111-8111-111111111111';
    const assetFindMany = vi.fn().mockResolvedValue([{ id: assetId }]);
    const transaction = {
      project: {
        findFirst: vi.fn().mockResolvedValue({ id: 'project-1' }),
        update: vi.fn().mockResolvedValue(undefined),
      },
      canvas: {
        findUnique: vi.fn().mockResolvedValue({ id: 'canvas-1', revision: 0 }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      asset: { findMany: assetFindMany },
      canvasEdge: { deleteMany: vi.fn(), createMany: vi.fn() },
      canvasNode: { deleteMany: vi.fn(), createMany: vi.fn() },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (value: typeof transaction) => unknown) =>
        callback(transaction),
      ),
    };
    const store = new PrismaProjectStore(prisma as never);

    await store.updateCanvas(
      'project-1',
      {
        revision: 0,
        nodes: [
          {
            id: 'node-source',
            type: 'image',
            position: { x: 0, y: 0 },
            data: {
              label: 'Reference',
              mediaType: 'image',
              mode: 'source',
              assetId,
            },
          },
        ],
        edges: [],
      },
      { ownerId: 'user-1' },
    );

    expect(assetFindMany).toHaveBeenCalledWith({
      where: {
        id: { in: [assetId] },
        OR: [
          {
            projectId: 'project-1',
            OR: [{ ownerId: 'user-1' }, { ownerId: null, project: { ownerId: 'user-1' } }],
          },
          { projectId: null, ownerId: 'user-1' },
        ],
      },
      select: { id: true },
    });
  });
});

describe('getCanvasRevision', () => {
  it.each(['memory', 'file'] as const)(
    'returns revision with owner isolation in the %s store',
    async (mode) => {
      const directory = await mkdtemp(join(tmpdir(), 'multimodal-rev-'));
      const filePath = join(directory, 'projects.json');
      const store =
        mode === 'memory' ? new MemoryProjectStore() : new FileProjectStore({ filePath });
      const owner = { ownerId: 'owner-1' };
      try {
        const project = await store.create({ name: 'Rev check' }, owner);
        await expect(store.getCanvasRevision(project.id, owner)).resolves.toBe(0);
        await expect(
          store.getCanvasRevision(project.id, { ownerId: 'other-owner' }),
        ).resolves.toBeUndefined();
        await store.updateCanvas(project.id, { revision: 0, nodes: [], edges: [] }, owner);
        const reader = mode === 'file' ? new FileProjectStore({ filePath }) : store;
        try {
          await expect(reader.getCanvasRevision(project.id, owner)).resolves.toBe(1);
        } finally {
          if (reader instanceof FileProjectStore && reader !== store) await reader.close();
        }
      } finally {
        if (store instanceof FileProjectStore) await store.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('selects only revision without loading nodes or edges in PrismaProjectStore', async () => {
    const findUnique = vi.fn().mockResolvedValue({ revision: 7 });
    const findFirst = vi.fn().mockResolvedValue({ revision: 9 });
    const store = new PrismaProjectStore({
      canvas: { findUnique, findFirst },
    } as never);

    await expect(store.getCanvasRevision('project-1')).resolves.toBe(7);
    expect(findUnique).toHaveBeenCalledWith({
      where: { projectId: 'project-1' },
      select: { revision: true },
    });

    await expect(store.getCanvasRevision('project-1', { ownerId: 'user-1' })).resolves.toBe(9);
    expect(findFirst).toHaveBeenCalledWith({
      where: { projectId: 'project-1', project: { ownerId: 'user-1' } },
      select: { revision: true },
    });
  });

  it('uses incremental diff writes for unchanged nodes and edges and preserves FK order', async () => {
    const ops: string[] = [];
    const existingNodes = [
      {
        id: 'node_keep',
        type: 'TEXT',
        mode: 'GENERATE',
        label: 'Keep',
        positionX: 0,
        positionY: 0,
        assetId: null,
        contentUrl: null,
        data: { label: 'Keep', mediaType: 'text', mode: 'generate' },
      },
      {
        id: 'node_move',
        type: 'TEXT',
        mode: 'GENERATE',
        label: 'Move',
        positionX: 10,
        positionY: 20,
        assetId: null,
        contentUrl: null,
        data: { label: 'Move', mediaType: 'text', mode: 'generate' },
      },
      {
        id: 'node_remove',
        type: 'TEXT',
        mode: 'GENERATE',
        label: 'Remove',
        positionX: 30,
        positionY: 40,
        assetId: null,
        contentUrl: null,
        data: { label: 'Remove', mediaType: 'text', mode: 'generate' },
      },
    ];
    const existingEdges = [
      {
        id: 'edge_keep',
        sourceNodeId: 'node_keep',
        sourceHandle: 'out',
        targetNodeId: 'node_move',
        targetHandle: 'in',
        sortOrder: 0,
      },
      {
        id: 'edge_remove',
        sourceNodeId: 'node_move',
        sourceHandle: 'out',
        targetNodeId: 'node_remove',
        targetHandle: 'in',
        sortOrder: 1,
      },
    ];
    const transaction = {
      project: { update: vi.fn().mockResolvedValue({}) },
      canvas: {
        findUnique: vi.fn().mockResolvedValue({ id: 'canvas-1', revision: 2, groups: [] }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      canvasNode: {
        findMany: vi.fn().mockResolvedValue(existingNodes),
        deleteMany: vi.fn(async (args) => {
          ops.push(`del_nodes:${args.where.id.in.join(',')}`);
          return { count: 1 };
        }),
        createMany: vi.fn(async (args) => {
          ops.push(`create_nodes:${args.data.map((r: { id: string }) => r.id).join(',')}`);
          return { count: 1 };
        }),
        update: vi.fn(async (args) => {
          ops.push(`update_node:${args.where.id}`);
          return {};
        }),
      },
      canvasEdge: {
        findMany: vi.fn().mockResolvedValue(existingEdges),
        deleteMany: vi.fn(async (args) => {
          ops.push(`del_edges:${args.where.id.in.join(',')}`);
          return { count: 1 };
        }),
        createMany: vi.fn(async (args) => {
          ops.push(`create_edges:${args.data.map((r: { id: string }) => r.id).join(',')}`);
          return { count: 1 };
        }),
        update: vi.fn(async (args) => {
          ops.push(`update_edge:${args.where.id}`);
          return {};
        }),
      },
      asset: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const store = new PrismaProjectStore({
      $transaction: async (fn: (tx: typeof transaction) => Promise<unknown>) => fn(transaction),
    } as never);

    const next = await store.updateCanvas(
      'project-1',
      {
        revision: 2,
        groups: [],
        nodes: [
          {
            id: 'node_keep',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Keep', mediaType: 'text', mode: 'generate' },
          },
          {
            id: 'node_move',
            type: 'text',
            position: { x: 100, y: 200 },
            data: { label: 'Move', mediaType: 'text', mode: 'generate' },
          },
          {
            id: 'node_new',
            type: 'text',
            position: { x: 300, y: 400 },
            data: { label: 'New', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [
          {
            id: 'edge_keep',
            sourceNodeId: 'node_keep',
            sourceHandle: 'out',
            targetNodeId: 'node_move',
            targetHandle: 'in',
            order: 0,
          },
          {
            id: 'edge_new',
            sourceNodeId: 'node_move',
            sourceHandle: 'out',
            targetNodeId: 'node_new',
            targetHandle: 'in',
            order: 1,
          },
        ],
      },
      {},
      undefined,
      { assetValidation: 'changed' },
    );

    expect(next.revision).toBe(3);
    expect(ops).toEqual([
      'del_edges:edge_remove',
      'del_nodes:node_remove',
      'create_nodes:node_new',
      'update_node:node_move',
      'create_edges:edge_new',
    ]);
  });

  it.each(['commit', 'rollback'] as const)(
    '仅统计变更的原有节点，并在事务完成后回填计数（%s）',
    async (outcome) => {
      const emptyCounts: CanvasNodeChangeCounts = {
        updated: 0,
        moved: 0,
        resized: 0,
        removedStale: 0,
        parametersPresenceChanged: 0,
      };
      const nodeChanges = { ...emptyCounts };
      const node = (
        id: string,
        data: Partial<CanvasNode['data']> = {},
        dimensions: Pick<CanvasNode, 'height' | 'width'> = {},
      ): CanvasNode => ({
        id,
        type: 'text',
        position: { x: 0, y: 0 },
        data: { label: id, mediaType: 'text', mode: 'generate', ...data },
        ...dimensions,
      });
      const stable = node('unchanged', { stale: true, parameters: {} }, { width: 320 });
      const priorNodes = [
        stable,
        node('overlap', { stale: true }, { width: 320, height: 180 }),
        node('cleanup', { stale: false, parameters: {} }),
        node('content', { stale: true, parameters: { quality: 'draft' } }),
        node('resize', {}, { height: 180 }),
        node('deleted', { stale: true, parameters: {} }, { height: 180 }),
      ];
      const nextNodes = [
        stable,
        { ...node('overlap', { parameters: {} }, { width: 360 }), position: { x: 12, y: 0 } },
        node('cleanup', { stale: undefined }),
        node('content', { stale: false, parameters: { quality: 'final' } }),
        node('resize', {}, { height: 200 }),
        node('added', { stale: true, parameters: {} }, { width: 360 }),
      ];
      const transaction = {
        project: { update: vi.fn() },
        canvas: {
          findUnique: vi.fn().mockResolvedValue({ id: 'canvas-1', revision: 1, groups: [] }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        canvasNode: {
          findMany: vi.fn().mockResolvedValue(
            priorNodes.map(({ id, position, data, width, height }) => ({
              id,
              type: 'TEXT',
              mode: 'GENERATE',
              label: data.label,
              positionX: position.x,
              positionY: position.y,
              assetId: null,
              contentUrl: null,
              data: { ...data, __canvasWidth: width, __canvasHeight: height },
            })),
          ),
          update: vi.fn(async (_args: { where: { id: string } }) => ({})),
          deleteMany: vi.fn(),
          createMany: vi.fn(),
        },
        canvasEdge: { findMany: vi.fn().mockResolvedValue([]), update: vi.fn() },
      };
      const store = new PrismaProjectStore({
        $transaction: async (callback: (client: typeof transaction) => Promise<unknown>) => {
          const result = await callback(transaction);
          expect(nodeChanges).toEqual(emptyCounts);
          if (outcome === 'rollback') throw new Error('synthetic commit failure');
          return result;
        },
      } as never);

      const save = store.updateCanvas(
        'project-1',
        { revision: 1, nodes: nextNodes, edges: [] },
        {},
        undefined,
        { assetValidation: 'changed', nodeChanges },
      );
      if (outcome === 'rollback') {
        await expect(save).rejects.toThrow('synthetic commit failure');
        expect(nodeChanges).toEqual(emptyCounts);
      } else {
        await expect(save).resolves.toMatchObject({ revision: 2 });
        expect(nodeChanges).toEqual({
          updated: 4,
          moved: 1,
          resized: 2,
          removedStale: 2,
          parametersPresenceChanged: 2,
        });
      }
      expect(transaction.canvasNode.findMany).toHaveBeenCalledOnce();
      expect(transaction.canvasNode.update.mock.calls.map(([args]) => args.where.id)).toEqual([
        'overlap',
        'cleanup',
        'content',
        'resize',
      ]);
    },
  );

  it('deepJsonEqual 保持键序无关、忽略 undefined、数组顺序敏感的深度比较', () => {
    expect(
      deepJsonEqual(
        { a: 1, b: { y: 2, x: [1, 2] }, c: undefined },
        { b: { x: [1, 2], y: 2 }, a: 1 },
      ),
    ).toBe(true);
    expect(deepJsonEqual({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
    expect(deepJsonEqual({ a: 1, b: null }, { a: 1 })).toBe(false);
    expect(deepJsonEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(deepJsonEqual(null, {})).toBe(false);
    expect(deepJsonEqual([], {})).toBe(false);
  });

  it('多节点和多边更新优先走单条参数化 $executeRaw 批量 SQL，并设置 15s 事务超时', async () => {
    const projectId = '22222222-2222-4222-8222-222222222222';
    const canvasId = '33333333-3333-4333-8333-333333333333';
    const $executeRaw = vi.fn(async () => 2);
    const nodeUpdate = vi.fn();
    const edgeUpdate = vi.fn();
    let txOptions: unknown;
    const transaction = {
      $executeRaw,
      project: { update: vi.fn(async () => ({})) },
      canvas: {
        findUnique: vi.fn(async () => ({ id: canvasId, revision: 1, groups: [] })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      asset: { findMany: vi.fn(async () => []) },
      canvasNode: {
        findMany: vi.fn(async () => [
          {
            id: 'n1',
            type: 'TEXT',
            mode: 'GENERATE',
            label: 'old-1',
            positionX: 0,
            positionY: 0,
            assetId: null,
            contentUrl: null,
            data: { label: 'old-1', mediaType: 'text', mode: 'generate' },
          },
          {
            id: 'n2',
            type: 'TEXT',
            mode: 'GENERATE',
            label: 'old-2',
            positionX: 10,
            positionY: 10,
            assetId: null,
            contentUrl: null,
            data: { label: 'old-2', mediaType: 'text', mode: 'generate' },
          },
        ]),
        deleteMany: vi.fn(),
        createMany: vi.fn(),
        update: nodeUpdate,
      },
      canvasEdge: {
        findMany: vi.fn(async () => [
          {
            id: 'e1',
            sourceNodeId: 'n1',
            sourceHandle: 'out',
            targetNodeId: 'n2',
            targetHandle: 'in',
            sortOrder: 0,
          },
          {
            id: 'e2',
            sourceNodeId: 'n1',
            sourceHandle: 'out',
            targetNodeId: 'n2',
            targetHandle: 'in',
            sortOrder: 1,
          },
        ]),
        deleteMany: vi.fn(),
        createMany: vi.fn(),
        update: edgeUpdate,
      },
    };
    const store = new PrismaProjectStore({
      $transaction: async (
        callback: (client: typeof transaction) => unknown,
        options?: unknown,
      ) => {
        txOptions = options;
        return callback(transaction);
      },
    } as never);

    await store.updateCanvas(
      projectId,
      {
        revision: 1,
        groups: [],
        nodes: [
          {
            id: 'n1',
            type: 'text',
            position: { x: 100, y: 0 },
            data: { label: 'new-1', mediaType: 'text', mode: 'generate' },
          },
          {
            id: 'n2',
            type: 'text',
            position: { x: 200, y: 0 },
            data: { label: 'new-2', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [
          {
            id: 'e1',
            sourceNodeId: 'n1',
            sourceHandle: 'out',
            targetNodeId: 'n2',
            targetHandle: 'in',
            order: 1,
          },
          {
            id: 'e2',
            sourceNodeId: 'n1',
            sourceHandle: 'out',
            targetNodeId: 'n2',
            targetHandle: 'in',
            order: 2,
          },
        ],
      },
      {},
      undefined,
      { assetValidation: 'changed' },
    );

    expect(txOptions).toEqual({ maxWait: 5_000, timeout: 15_000 });
    expect($executeRaw).toHaveBeenCalledTimes(2);
    expect(nodeUpdate).not.toHaveBeenCalled();
    expect(edgeUpdate).not.toHaveBeenCalled();
  });

  it('仅单节点变更时仍走单条 canvasNode.update，避免不必要的批量 SQL', async () => {
    const $executeRaw = vi.fn();
    const nodeUpdate = vi.fn(async () => ({}));
    const transaction = {
      $executeRaw,
      project: { update: vi.fn(async () => ({})) },
      canvas: {
        findUnique: vi.fn(async () => ({ id: 'canvas-1', revision: 1, groups: [] })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      asset: { findMany: vi.fn(async () => []) },
      canvasNode: {
        findMany: vi.fn(async () => [
          {
            id: 'n1',
            type: 'TEXT',
            mode: 'GENERATE',
            label: 'old-1',
            positionX: 0,
            positionY: 0,
            assetId: null,
            contentUrl: null,
            data: { label: 'old-1', mediaType: 'text', mode: 'generate' },
          },
        ]),
        deleteMany: vi.fn(),
        createMany: vi.fn(),
        update: nodeUpdate,
      },
      canvasEdge: {
        findMany: vi.fn(async () => []),
        deleteMany: vi.fn(),
        createMany: vi.fn(),
        update: vi.fn(),
      },
    };
    const store = new PrismaProjectStore({
      $transaction: async (callback: (client: typeof transaction) => unknown) =>
        callback(transaction),
    } as never);

    await store.updateCanvas(
      'project-1',
      {
        revision: 1,
        groups: [],
        nodes: [
          {
            id: 'n1',
            type: 'text',
            position: { x: 50, y: 0 },
            data: { label: 'old-1', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      {},
      undefined,
      { assetValidation: 'changed' },
    );

    expect($executeRaw).not.toHaveBeenCalled();
    expect(nodeUpdate).toHaveBeenCalledTimes(1);
  });
});
