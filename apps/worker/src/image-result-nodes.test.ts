import type { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { WorkerPrismaRunPersistence } from './prisma-persistence';

const runId = '10000000-0000-4000-8000-000000000001';
const projectId = '20000000-0000-4000-8000-000000000001';
const targetNodeId = 'image-generator';
const imageAssets = [3, 1, 4, 2].map((version) => ({
  assetId: `30000000-0000-4000-8000-00000000000${version}`,
  version,
}));
const result = {
  targetNodeId,
  mediaType: 'image' as const,
  provider: 'synthetic',
  summary: 'images',
  inputCount: 0,
  asset: imageAssets[0]!,
  imageAssets,
};
const success = { runId, status: 'succeeded' as const, result };

function fixture() {
  const run = {
    projectId,
    result: null as typeof result | null,
    snapshot: {
      projectId,
      targetNodeId,
      canvasRevision: 1,
      modelAlias: 'test',
      parameters: {},
      submittedAt: '2026-01-01T00:00:00.000Z',
      nodes: [
        {
          id: targetNodeId,
          type: 'image',
          position: { x: 0, y: 0 },
          data: { mode: 'generate', mediaType: 'image', label: '旧标题' },
        },
      ],
      edges: [],
      inputs: [],
    },
  };
  const nodes: Prisma.CanvasNodeCreateManyInput[] = [
    {
      id: targetNodeId,
      canvasId: 'canvas',
      type: 'IMAGE',
      mode: 'GENERATE',
      label: '新标题',
      positionX: 120,
      positionY: 80,
      data: { prompt: '编辑中', __canvasWidth: 500, __canvasHeight: 240 },
    },
  ];
  const versions = [...imageAssets].reverse().map((asset) => ({
    ...asset,
    metadata: { mimeType: 'image/png' },
    asset: { mimeType: 'image/webp' },
  }));
  const tx = {
    $queryRaw: vi.fn(),
    run: {
      findUnique: vi.fn(async () => run),
      update: vi.fn(async ({ data }) => Object.assign(run, data)),
    },
    canvas: {
      findUnique: vi.fn(async () => ({ id: 'canvas', nodes })),
      update: vi.fn(),
    },
    canvasNode: {
      createMany: vi.fn(async ({ data }) => nodes.push(...data)),
    },
    assetVersion: { findMany: vi.fn(async () => versions) },
  };
  const prisma = {
    $transaction: vi.fn(async (execute) => execute(tx)),
    run: {
      findUnique: vi.fn(async () => null),
      update: vi.fn(),
    },
  };
  const persistence = new WorkerPrismaRunPersistence(prisma as never, '');
  return { persistence, tx, prisma, run, nodes, versions };
}

describe('Worker 多图结果节点', () => {
  it('同一事务内按原顺序固定四个版本，跟随最新位置排成两行两列，仅递增一次版本', async () => {
    const { persistence, tx, prisma, nodes, run } = fixture();
    const source = structuredClone(nodes[0]);
    await persistence.updateRun(success);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.run.update).not.toHaveBeenCalled();
    expect(run.result).toEqual(result);
    expect(nodes).toHaveLength(5);
    expect(nodes[0]).toEqual(source);
    expect(tx.assetVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          asset: { projectId, mediaType: 'IMAGE', status: 'READY', archivedAt: null },
          OR: imageAssets,
        },
      }),
    );
    const added = nodes.slice(1);
    expect(new Set(added.map((node) => node.id)).size).toBe(4);
    expect(added.map((node) => [node.positionX, node.positionY])).toEqual([
      [660, 80],
      [1076, 80],
      [660, 390],
      [1076, 390],
    ]);
    imageAssets.forEach(({ assetId, version }, i) => {
      const contentUrl = `/v1/assets/${assetId}/versions/${version}/content`;
      expect(added[i]).toMatchObject({
        canvasId: 'canvas',
        type: 'IMAGE',
        mode: 'SOURCE',
        assetId,
        contentUrl,
        data: { mediaType: 'image', mode: 'source', assetId, contentUrl, mimeType: 'image/png' },
      });
      expect(added[i]!.data).not.toHaveProperty('prompt');
    });
    expect(tx.canvas.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'canvas' },
      data: { revision: { increment: 1 } },
    });
    const other = fixture();
    await other.persistence.updateRun(success);
    expect(other.nodes.map((node) => node.id)).toEqual(nodes.map((node) => node.id));
  });

  it('重放不覆盖编辑、不补回用户删除的结果，也不二次递增 revision', async () => {
    const { persistence, nodes, tx } = fixture();
    await persistence.updateRun(success);
    nodes[1]!.label = '用户修改';
    nodes.pop();
    const edited = structuredClone(nodes);
    await persistence.updateRun({ ...success, nodeTimings: {} });
    expect(nodes).toEqual(edited);
    expect(tx.canvas.update).toHaveBeenCalledTimes(1);
    expect(tx.run.update).toHaveBeenCalledTimes(2);
  });

  it('避让原有节点并保留两图顺序', async () => {
    const { persistence, nodes } = fixture();
    const obstacle = { ...nodes[0]!, id: 'existing', positionX: 660 };
    nodes.push(structuredClone(obstacle));
    await persistence.updateRun({
      ...success,
      result: { ...result, imageAssets: imageAssets.slice(0, 2) },
    });
    expect(nodes[1]).toEqual(obstacle);
    expect(nodes).toHaveLength(4);
    expect(nodes[2]!.positionX).toBeGreaterThanOrEqual(1160);
    expect(nodes[3]!.positionX).toBeGreaterThan(nodes[2]!.positionX);
  });

  it('源节点已删除时只保存成功结果', async () => {
    const { persistence, nodes, tx, run } = fixture();
    nodes.pop();
    await persistence.updateRun(success);
    expect(run.result).toEqual(result);
    expect(nodes).toHaveLength(0);
    expect(tx.canvas.update).not.toHaveBeenCalled();
  });

  it('任一固定版本不在当前项目时拒绝整组写入', async () => {
    const { persistence, versions, tx } = fixture();
    versions[0]!.version += 1;
    await expect(persistence.updateRun(success)).rejects.toThrow('unavailable in this project');
    expect(tx.canvasNode.createMany).not.toHaveBeenCalled();
    expect(tx.canvas.update).not.toHaveBeenCalled();
    expect(tx.run.update).not.toHaveBeenCalled();
  });

  it('单图和未成功结果保持直接更新 Run 的路径', async () => {
    const { persistence, prisma } = fixture();
    const { imageAssets: _images, ...single } = result;
    await persistence.updateRun({ ...success, result: single });
    await persistence.updateRun({ ...success, status: 'failed' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.run.update).toHaveBeenCalledTimes(2);
    expect(prisma.run.update).toHaveBeenNthCalledWith(1, {
      where: { id: runId },
      data: expect.objectContaining({ status: 'SUCCEEDED', result: single }),
    });
  });

  it('主资产为四合一拼图时保留主资产并独立追加 4 张单图子节点', async () => {
    const { persistence, nodes, run } = fixture();
    const gridAsset = { assetId: 'asset-grid', version: 1, mimeType: 'image/png' };
    const gridResult = { ...result, asset: gridAsset, imageAssets };
    await persistence.updateRun({ ...success, result: gridResult });
    expect(run.result).toEqual(gridResult);
    expect(nodes).toHaveLength(5);
    expect(nodes.slice(1).map((node) => node.assetId)).toEqual(
      imageAssets.map((item) => item.assetId),
    );
    expect(nodes.slice(1).map((node) => node.label)).toEqual([
      '新标题 · 1',
      '新标题 · 2',
      '新标题 · 3',
      '新标题 · 4',
    ]);
    expect(
      nodes.slice(1).map((node) => (node.data as Record<string, unknown>).derivedFromNodeId),
    ).toEqual([targetNodeId, targetNodeId, targetNodeId, targetNodeId]);
  });
});
