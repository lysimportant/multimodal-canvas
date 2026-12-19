import type { AssetFlowNode } from '../canvas-utils';

export type DeletableNodeAssetsResult = {
  /** 仅归属待删除节点、且未被画布上其他保留节点引用的资产 ID。 */
  deletableAssetIds: string[];
  /** 待删除节点有关联，但仍被画布上其他保留节点引用的资产 ID。 */
  sharedAssetIds: string[];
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
 * - 收集待删除节点的直接绑定资产（`assetId`）、当前生成产物（`resultAsset.assetId`）
 *   以及可选的节点历史运行产物（`extraNodeAssetIds`）；
 * - 若仍被画布上任意未删除的保留节点（含其主绑定、生成产物、图生编辑来源、`resourceRefs` 或 `promptDocument` 引用芯片）引用，则放入 `sharedAssetIds` 予以保留。
 */
export function collectDeletableNodeAssets(
  nodesToDelete: readonly AssetFlowNode[],
  allNodes: readonly AssetFlowNode[],
  extraNodeAssetIds?: ReadonlyMap<string, ReadonlySet<string>>,
): DeletableNodeAssetsResult {
  const deletingIds = new Set(nodesToDelete.map((node) => node.id));
  const candidateAssetIds = new Set<string>();
  for (const node of nodesToDelete) {
    addAssetId(candidateAssetIds, node.data.assetId);
    addAssetId(candidateAssetIds, node.data.resultAsset?.assetId);
    const historicalIds = extraNodeAssetIds?.get(node.id);
    if (historicalIds) {
      for (const assetId of historicalIds) addAssetId(candidateAssetIds, assetId);
    }
  }
  if (candidateAssetIds.size === 0) {
    return { deletableAssetIds: [], sharedAssetIds: [] };
  }

  const retainedReferenceIds = collectCanvasReferencedAssetIds(
    allNodes.filter((node) => !deletingIds.has(node.id)),
  );

  const deletableAssetIds: string[] = [];
  const sharedAssetIds: string[] = [];
  for (const assetId of candidateAssetIds) {
    if (retainedReferenceIds.has(assetId)) sharedAssetIds.push(assetId);
    else deletableAssetIds.push(assetId);
  }
  return { deletableAssetIds, sharedAssetIds };
}
