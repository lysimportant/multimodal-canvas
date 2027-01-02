import type { Asset } from '@multimodal-canvas/domain';
import type { ResourceMentionSelection } from '../ResourceMentionEditor';
import { getNewNodeDimensions, type AssetFlowNode, type FlowEdge } from '../canvas-utils';
import { getNodePlacementRightOf } from './canvas-position';
import { collectCanvasPromptAssets } from './connected-prompt-assets';
import { resultAssetContentUrl } from './node-echo-text';
import { addNodeResourceReference } from './node-resource-actions';

/** 从目标左侧向外排布输入，沿用下游节点的间距和避让规则。 */
function placeSource(target: AssetFlowNode, nodes: readonly AssetFlowNode[], asset: Asset) {
  const dimensions = getNewNodeDimensions(asset.mediaType);
  const mirror = (node: AssetFlowNode) => {
    const width = node.width ?? getNewNodeDimensions(node.data.mediaType).width;
    return {
      width,
      height: node.height,
      position: { x: -node.position.x - width, y: node.position.y },
    };
  };
  const position = getNodePlacementRightOf(mirror(target), nodes.map(mirror), dimensions);
  return { x: -position.x - dimensions.width, y: position.y };
}

/**
 * 仅处理本次明确选择的 @。目标已包含编辑器新文档和引用池，整张图验证通过后才交给画布。
 * 画布条目必须仍指向选择时的版本；项目条目优先复用同版本来源，确实缺少时才创建。
 */
export function connectSelectedMention(
  target: AssetFlowNode,
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
  selection: ResourceMentionSelection,
  createSource: (asset: Asset, position: { x: number; y: number }) => AssetFlowNode,
) {
  const { mention, sourceNodeId, projectAsset } = selection;
  const { assetId, assetVersion, mediaType } = mention;
  if (!assetVersion || !Number.isInteger(assetVersion) || assetVersion < 1)
    throw new Error('素材版本尚未确定，请重新选择');
  const catalog = assets.find((asset) => asset.id === assetId);
  for (const asset of [catalog, projectAsset]) {
    if (
      asset &&
      (asset.id !== assetId ||
        asset.status !== 'ready' ||
        asset.archivedAt ||
        asset.mediaType !== mediaType)
    )
      throw new Error('该素材已不可用');
  }
  const candidates = nodes.filter(
    (node) =>
      (!sourceNodeId || node.id === sourceNodeId) &&
      !node.hidden &&
      node.connectable !== false &&
      node.data.mediaType === mediaType &&
      (node.data.assetId === assetId || node.data.resultAsset?.assetId === assetId),
  );
  const source = collectCanvasPromptAssets(target.id, candidates, assets).find(
    (item) => item.id === assetId && item.assetVersion === assetVersion,
  );
  const nextNodes = nodes.map((node) => (node.id === target.id ? target : node));
  let sourceId = source?.sourceNodeId;
  if (!sourceId) {
    if (sourceNodeId) throw new Error('所选来源已变化，请重新选择');
    // 搜索结果与目录缓存可能是同一素材的不同版本，不能借用其他版本的元数据。
    const asset = projectAsset ?? catalog;
    if (!asset?.mimeType || (asset.latestVersion ?? asset.metadata?.version) !== assetVersion)
      throw new Error('未找到对应版本的来源素材');
    const created = createSource(
      { ...asset, contentUrl: resultAssetContentUrl(assetId, assetVersion) },
      placeSource(target, nodes, asset),
    );
    nextNodes.push(created);
    sourceId = created.id;
  }
  if (edges.some((edge) => edge.source === sourceId && edge.target === target.id))
    throw new Error('该来源已连接其他版本，请先确认原连线');
  return addNodeResourceReference(nextNodes, edges, assets, target.id, sourceId, {
    autoFillVideoFrames: false,
  });
}
