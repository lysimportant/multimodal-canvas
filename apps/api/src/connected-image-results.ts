import {
  imageEditSourceOf,
  type CanvasDocument,
  type ImageEditSource,
  type RunResultAsset,
} from '@multimodal-canvas/domain';

import {
  assertLatestRunOutputUsable,
  latestRunsByTargetNode,
  RunServiceError,
  type RunService,
} from './runs';

/** 图片编辑和视频图像输入可消费已有图片，不必再次运行其生成链。 */
const imageInputHandles = new Set([
  'input:content',
  'input:imageEdit',
  'input:referenceImage',
  'input:character',
  'input:style',
  'input:firstFrame',
  'input:lastFrame',
]);

/** 仅用于本次提交的来源投影和明确版本，不写入用户画布。 */
type ConnectedImageResults = {
  canvas: CanvasDocument;
  sourceVersions: Record<string, number>;
};

/**
 * 将目标连线中的已有生成图片投影为固定来源，阻断无关上游的再次生成。
 * @param input 已授权项目、目标、持久化画布和只读运行查询。
 * @returns 独立执行画布及结果版本；空图片和非图片输入保留原 DAG 语义。
 * @throws RunServiceError 显式原图不属于该节点，已有结果缺少不可变版本，
 *   或来源节点最新一次生成未成功/尚未完成。
 * @remarks 只采用同项目同节点的成功归档结果，并以全部状态的最新运行判定旧输出是否已解绑；
 *   资产权限、归档及版本有效性仍由提交边界复核。
 */
export async function withConnectedImageResults(input: {
  projectId: string;
  canvas: CanvasDocument;
  targetNodeId: string;
  runService: Pick<RunService, 'listByProject'>;
}): Promise<ConnectedImageResults> {
  const target = input.canvas.nodes.find((node) => node.id === input.targetNodeId);
  const unchanged = { canvas: input.canvas, sourceVersions: {} };
  if (!target || !['image', 'video'].includes(target.data.mediaType)) return unchanged;
  const directSourceIds = new Set(
    input.canvas.edges
      .filter((edge) => edge.targetNodeId === target.id && imageInputHandles.has(edge.targetHandle))
      .map((edge) => edge.sourceNodeId),
  );
  if (directSourceIds.size === 0) return unchanged;
  const nodesById = new Map(input.canvas.nodes.map((node) => [node.id, node]));
  const candidateSourceIds = new Set<string>();
  const pendingIds: string[] = [];
  const enqueue = (nodeId: string): void => {
    if (candidateSourceIds.has(nodeId)) return;
    candidateSourceIds.add(nodeId);
    pendingIds.push(nodeId);
  };
  for (const sourceId of directSourceIds) enqueue(sourceId);
  // 图片编辑节点自身也可能位于目标上游：它的 imageEditSource 来源同样要按固定版本投影，
  // 否则能力预检会看到“编辑来源节点没有 data.assetId”而拒绝整次运行。
  const pinnedBySourceId = new Map<string, ImageEditSource>();
  while (pendingIds.length > 0) {
    const node = nodesById.get(pendingIds.pop()!);
    if (!node) continue;
    const editSource = imageEditSourceOf(node.data);
    if (!editSource || editSource.sourceNodeId === node.id) continue;
    if (!pinnedBySourceId.has(editSource.sourceNodeId))
      pinnedBySourceId.set(editSource.sourceNodeId, editSource);
    enqueue(editSource.sourceNodeId);
  }
  const sources = input.canvas.nodes.filter(
    (node) =>
      candidateSourceIds.has(node.id) &&
      node.id !== target.id &&
      node.data.mediaType === 'image' &&
      node.data.mode === 'generate' &&
      node.data.enabled !== false &&
      !node.data.manualOutput,
  );
  if (sources.length === 0) return unchanged;
  const projectRuns = await input.runService.listByProject(input.projectId);
  const latestRuns = latestRunsByTargetNode(projectRuns, input.projectId);
  const succeededRuns = projectRuns
    .filter((run) => run.projectId === input.projectId && run.status === 'succeeded')
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const pinnedTarget = imageEditSourceOf(target.data);
  const results = new Map<string, RunResultAsset>();
  const sourceVersions: Record<string, number> = {};
  for (const source of sources) {
    // 较新的失败、取消或未完成运行意味着旧结果已解绑，不能继续作为新提交的来源。
    assertLatestRunOutputUsable(latestRuns.get(source.id), source.data.label);
    const pinned =
      pinnedBySourceId.get(source.id) ??
      (pinnedTarget?.sourceNodeId === source.id ? pinnedTarget : undefined);
    const result = succeededRuns.find(
      (run) =>
        run.targetNodeId === source.id &&
        run.result?.targetNodeId === source.id &&
        run.result.mediaType === 'image' &&
        run.result.asset &&
        (!pinned ||
          (run.result.asset.assetId === pinned.assetId &&
            (pinned.version === undefined || run.result.asset.version === pinned.version))),
    )?.result?.asset;
    if (!result) {
      if (pinned?.sourceKind === 'result') {
        throw new RunServiceError(
          'invalid_target',
          `节点「${source.data.label}」的原图生成结果已不可用，请重新选择原图`,
        );
      }
      continue;
    }
    if (result.version === undefined || !Number.isInteger(result.version) || result.version < 1) {
      throw new RunServiceError(
        'invalid_target',
        `节点「${source.data.label}」的图片结果缺少冻结版本，请重新选择原图`,
      );
    }
    results.set(source.id, result);
    sourceVersions[source.id] = result.version;
  }
  if (results.size === 0) return unchanged;
  return {
    sourceVersions,
    canvas: {
      ...input.canvas,
      nodes: input.canvas.nodes.map((node) => {
        const result = results.get(node.id);
        if (!result) return node;
        const data = {
          ...node.data,
          mode: 'source' as const,
          assetId: result.assetId,
          contentUrl: `/v1/assets/${encodeURIComponent(result.assetId)}/versions/${sourceVersions[node.id]}/content`,
          ...(result.mimeType ? { mimeType: result.mimeType } : {}),
        };
        // 旧提示词仅是生成配置；引用已归档图片时不再解析或授权其中的资源。
        delete data.prompt;
        delete data.promptDocument;
        delete data.modelAlias;
        delete data.credentialId;
        delete data.parameters;
        delete data.inferenceStrength;
        return { ...node, data };
      }),
    },
  };
}
