import type { AssetFlowNode } from '../canvas-utils';

export type DeletableNodeAssetsResult = {
  /** 仅归属待删除节点、非生成资产且未被画布上其他保留节点引用的本地上传资产 ID。 */
  deletableAssetIds: string[];
  /** 待删除节点有关联，但仍被画布上其他保留节点引用的资产 ID。 */
  sharedAssetIds: string[];
  /** 属于生成产物（含 resultAsset、历史运行产物或 metadata.generated === true）的资产 ID，保留至 21 天过期。 */
  retainedGeneratedAssetIds: string[];
};

function addAssetId(target: Set<string>, assetId: unknown): void {
  if (typeof assetId !== 'string') return;
  const trimmed = assetId.trim();
  if (trimmed) target.add(trimmed);
}

/**
 * 收集画布节点集当前引用的全部资产 ID（主绑定、生成产物、图生编辑来源、
 * resourceRefs 以及 promptDocument 提及芯片）。
 */
export function collectCanvasReferencedAssetIds(nodes: readonly AssetFlowNode[]): Set<string> {
  const referencedIds = new Set<string>();
  for (const node of nodes) {
    addAssetId(referencedIds, node.data.assetId);
    addAssetId(referencedIds, node.data.resultAsset?.assetId);
    addAssetId(referencedIds, node.data.imageEditSource?.assetId);
    for (const ref of node.data.resourceRefs ?? []) {
      addAssetId(referencedIds, ref.assetId);
    }
    for (const block of node.data.promptDocument?.blocks ?? []) {
      if (block.type === 'mention') {
        addAssetId(referencedIds, block.assetId);
      }
    }
  }
  return referencedIds;
}

/**
 * 汇总批量/单节点/分组删除时可安全永久销毁的关联素材：
 * - 生成产物（`resultAsset.assetId`、`extraNodeAssetIds` 以及在 `knownAssets` 中标记 `metadata.generated === true` 的资产）
 *   一律放入 `retainedGeneratedAssetIds`，保留至 21 天自动过期，用户可在素材库找回；
 * - 其余待删除节点的上传资产（`node.data.assetId`），若仍被画布上未删除节点引用则放入 `sharedAssetIds` 保留，
 *   否则放入 `deletableAssetIds` 立即从资源库和本地存储删除。
 */
export function collectDeletableNodeAssets(
  nodesToDelete: readonly AssetFlowNode[],
  allNodes: readonly AssetFlowNode[],
  extraNodeAssetIds?: ReadonlyMap<string, ReadonlySet<string>>,
  knownAssets?: ReadonlyArray<{ id: string; metadata?: Record<string, unknown> }>,
): DeletableNodeAssetsResult {
  const deletingIds = new Set(nodesToDelete.map((node) => node.id));
  const knownGeneratedIds = new Set<string>();
  for (const asset of knownAssets ?? []) {
    if (asset.metadata?.generated === true) addAssetId(knownGeneratedIds, asset.id);
  }

  const generatedCandidateIds = new Set<string>();
  const sourceAssetIds = new Set<string>();
  for (const node of nodesToDelete) {
    addAssetId(generatedCandidateIds, node.data.resultAsset?.assetId);
    const historicalIds = extraNodeAssetIds?.get(node.id);
    if (historicalIds) {
      for (const assetId of historicalIds) addAssetId(generatedCandidateIds, assetId);
    }
    addAssetId(sourceAssetIds, node.data.assetId);
  }

  const uploadCandidateIds = new Set<string>();
  for (const assetId of sourceAssetIds) {
    if (generatedCandidateIds.has(assetId) || knownGeneratedIds.has(assetId)) {
      generatedCandidateIds.add(assetId);
    } else {
      uploadCandidateIds.add(assetId);
    }
  }

  if (uploadCandidateIds.size === 0 && generatedCandidateIds.size === 0) {
    return { deletableAssetIds: [], sharedAssetIds: [], retainedGeneratedAssetIds: [] };
  }

  const retainedReferenceIds = collectCanvasReferencedAssetIds(
    allNodes.filter((node) => !deletingIds.has(node.id)),
  );

  const deletableAssetIds: string[] = [];
  const sharedAssetIds: string[] = [];
  for (const assetId of uploadCandidateIds) {
    if (retainedReferenceIds.has(assetId)) sharedAssetIds.push(assetId);
    else deletableAssetIds.push(assetId);
  }
  return {
    deletableAssetIds,
    sharedAssetIds,
    retainedGeneratedAssetIds: [...generatedCandidateIds],
  };
}
