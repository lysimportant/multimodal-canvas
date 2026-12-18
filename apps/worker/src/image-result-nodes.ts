import type { Prisma, Run } from '@prisma/client';
import {
  CANVAS_NODE_CARD_GAP,
  CANVAS_NODE_MINDMAP_HORIZONTAL_GAP,
  CANVAS_NODE_VERTICAL_GAP,
  DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE,
  placeCanvasNodeCard,
  runSnapshotSchema,
  type RunResult,
} from '@multimodal-canvas/domain';

function jsonObject(value: Prisma.JsonValue): Prisma.JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/** 调用方已锁定 Run；按 API 保存画布的锁顺序，先锁定画布再读取最新位置并追加整组。 */
export async function appendImageResultNodes(
  tx: Prisma.TransactionClient,
  runId: string,
  run: Pick<Run, 'projectId' | 'snapshot' | 'result'>,
  result: RunResult,
) {
  // Run 和节点原子落库。即使重放先将状态改回 queued，也不能补回用户已删的结果节点。
  if (Array.isArray(jsonObject(run.result).imageAssets)) return;
  const images = result.imageAssets;
  if (!images || images.length < 2) return;
  const snapshot = runSnapshotSchema.parse(run.snapshot);
  const primaryAsset = result.asset;
  const primaryMatchesFirst =
    primaryAsset !== undefined &&
    images[0]!.assetId === primaryAsset.assetId &&
    images[0]!.version === primaryAsset.version;
  const primaryIsSeparateGrid =
    primaryAsset !== undefined &&
    typeof primaryAsset.version === 'number' &&
    images.every((item) => item.assetId !== primaryAsset.assetId);
  if (
    snapshot.projectId !== run.projectId ||
    snapshot.targetNodeId !== result.targetNodeId ||
    images.length > 4 ||
    (!primaryMatchesFirst && !primaryIsSeparateGrid)
  ) {
    throw new Error('Image result does not match the run target or primary asset');
  }

  await tx.$queryRaw`SELECT "id" FROM "canvases" WHERE "projectId" = ${run.projectId}::uuid FOR UPDATE`;
  const canvas = await tx.canvas.findUnique({
    where: { projectId: run.projectId },
    select: {
      id: true,
      nodes: {
        select: {
          id: true,
          type: true,
          mode: true,
          label: true,
          positionX: true,
          positionY: true,
          data: true,
        },
      },
    },
  });
  if (!canvas) return;
  const { width, height } = DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE;
  const existing = canvas.nodes.map((node) => {
    const data = jsonObject(node.data);
    return {
      ...node,
      position: { x: node.positionX, y: node.positionY },
      width: typeof data.__canvasWidth === 'number' ? data.__canvasWidth : width,
      height: typeof data.__canvasHeight === 'number' ? data.__canvasHeight : height,
    };
  });
  const source = existing.find((node) => node.id === result.targetNodeId);
  if (!source || source.type !== 'IMAGE' || source.mode !== 'GENERATE') return;
  const original = snapshot.nodes.find((node) => node.id === result.targetNodeId);
  const createdAt = jsonObject(source.data).createdAt;
  if (!original || (original.data.createdAt && createdAt && original.data.createdAt !== createdAt))
    return;

  const bindings = images.map(({ assetId, version }) => {
    if (!version || !Number.isSafeInteger(version) || version < 1)
      throw new Error('Image result requires a fixed asset version');
    return { assetId, version };
  });
  const versions = await tx.assetVersion.findMany({
    where: {
      asset: { projectId: run.projectId, mediaType: 'IMAGE', status: 'READY', archivedAt: null },
      OR: bindings,
    },
    select: { assetId: true, version: true, metadata: true, asset: { select: { mimeType: true } } },
  });

  // 按整组占位避让已有节点，移位不改变供应商顺序或组内相对位置。
  const stepX = width + CANVAS_NODE_CARD_GAP;
  const stepY = height + CANVAS_NODE_VERTICAL_GAP;
  const origin = placeCanvasNodeCard({
    existing,
    position: {
      x: source.positionX + source.width + CANVAS_NODE_MINDMAP_HORIZONTAL_GAP,
      y: source.positionY,
    },
    width: width + stepX,
    height: images.length > 2 ? height + stepY : height,
  });
  const now = new Date().toISOString();
  const rows = bindings.map(({ assetId, version }, index): Prisma.CanvasNodeCreateManyInput => {
    const stored = versions.find((row) => row.assetId === assetId && row.version === version);
    if (!stored) throw new Error('Image result asset version is unavailable in this project');
    const versionMime = jsonObject(stored.metadata).mimeType;
    const contentUrl = `/v1/assets/${encodeURIComponent(assetId)}/versions/${version}/content`;
    const label = `${source.label} · ${index + 1}`;
    return {
      id: `image-result-${runId}-${index + 1}`,
      canvasId: canvas.id,
      type: 'IMAGE',
      mode: 'SOURCE',
      label,
      positionX: origin.x + (index % 2) * stepX,
      positionY: origin.y + Math.floor(index / 2) * stepY,
      assetId,
      contentUrl,
      data: {
        label,
        createdAt: now,
        mediaType: 'image',
        mode: 'source',
        derivedFromNodeId: source.id,
        assetId,
        contentUrl,
        mimeType: typeof versionMime === 'string' ? versionMime : stored.asset.mimeType,
        __canvasWidth: width,
        __canvasHeight: height,
      },
    };
  });
  const ids = new Set(existing.map((node) => node.id));
  const pending = rows.filter((row) => !ids.has(row.id));
  if (!pending.length) return;
  await tx.canvasNode.createMany({ data: pending });
  await tx.canvas.update({ where: { id: canvas.id }, data: { revision: { increment: 1 } } });
}
