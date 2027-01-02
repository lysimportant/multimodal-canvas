import {
  CANVAS_GROUP_NODE_LIMIT,
  getNodeGenerationCount,
  isVideoUpscaleModel,
  normalizeImageOutputParameters,
  type Asset,
  type CanvasGroup,
} from '@multimodal-canvas/domain';
import type { AssetFlowNode, FlowEdge } from '../canvas-utils';
import {
  expandGroupToFitNode,
  normalizeCanvasGroups,
  toCanvasDocument,
  withNodeAutoGrowthLimit,
} from '../canvas-utils';
import { getNodePlacementRightOf } from './canvas-position';
import { collectConnectedPromptAssets } from './connected-prompt-assets';

/** 旧版 API 未公布解压后的请求大小时，沿用它的默认值。 */
export const DEFAULT_CANVAS_BODY_LIMIT_BYTES = 16 * 1024 * 1024;

export function checkBatchSize(bytes: number, limit: number) {
  if (bytes > limit) {
    throw new RangeError('本批生成后的画布超过服务允许的保存大小，请拆分到其他画布，尚未提交生成');
  }
}

/** 一次生成的独立运行目标与需要加入画布的连线。 */
export type GenerationBatch = {
  /** 完整画布节点，旧批次产物保留，当前目标默认折叠。 */
  nodes: AssetFlowNode[];
  /** 完整连线，每份输出继承相同的上游输入和顺序。 */
  edges: FlowEdge[];
  /** 本次需要提交的节点，首项是用户选择的节点。 */
  targets: AssetFlowNode[];
};

/** 一次索引整图。每份只把自己的目标、直接来源和有序入边交给现有引用解析逻辑。 */
export function createBatchAssetReader(
  targets: readonly AssetFlowNode[],
  nodes: readonly AssetFlowNode[],
  edges: readonly FlowEdge[],
  assets: readonly Asset[],
) {
  if (targets.length === 1)
    return (id: string) => collectConnectedPromptAssets(id, nodes, edges, assets);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const incoming = new Map(targets.map((node) => [node.id, [] as FlowEdge[]]));
  for (const edge of edges) incoming.get(edge.target)?.push(edge);
  return (id: string) => {
    const target = byId.get(id);
    const inputs = incoming.get(id) ?? [];
    const relevant = target ? [target] : [];
    for (const edge of inputs) {
      const source = byId.get(edge.source);
      if (source) relevant.push(source);
    }
    return collectConnectedPromptAssets(id, relevant, inputs, assets);
  };
}

/** 只扩展原组一次。布局超出旧文档的组容量时，剩余目标仍留在画布与生成批次中。 */
export function groupsForGenerationBatch(groups: CanvasGroup[], batch: GenerationBatch) {
  const [root] = batch.targets;
  if (!root || batch.targets.length === 1) return groups;
  const source = groups.find((group) => group.nodeIds.includes(root.id));
  if (!source || source.nodeIds.length >= CANVAS_GROUP_NODE_LIMIT) return groups;
  const additions = batch.targets.slice(1, 1 + CANVAS_GROUP_NODE_LIMIT - source.nodeIds.length);
  const expanded = additions.reduce(expandGroupToFitNode, source);
  const updated = {
    ...expanded,
    nodeIds: source.nodeIds.concat(additions.map((member) => member.id)),
  };
  return normalizeCanvasGroups(
    groups.map((group) => (group === source ? updated : group)),
    batch.nodes.map((node) => node.id),
  );
}

/**
 * 为批量生成创建独立节点身份，避免同一节点的后续结果覆盖前一份输出。
 * @param source 本次运行的节点；数量缺省为 1。
 * @param nodes 当前画布节点，不会原地修改。
 * @param edges 当前画布连线，复制输入边，不复制输出边。
 * @param bodyLimitBytes 服务端实际可接收的未压缩画布字节数。
 * @returns 新画布与运行目标；新子节点记录本次创建时间，原节点时间不变；数量为 1 时保持原图。
 * @throws RangeError 数量不在允许的整数范围内。
 * @throws ImageOutputParameterError 图片子节点的尺寸参数非法或不符合已知模型合同。
 */
export function createGenerationBatch(
  source: AssetFlowNode,
  nodes: AssetFlowNode[],
  edges: FlowEdge[],
  bodyLimitBytes = DEFAULT_CANVAS_BODY_LIMIT_BYTES,
): GenerationBatch {
  if (source.data.mediaType === 'video' && isVideoUpscaleModel(source.data.modelAlias)) {
    return { nodes, edges, targets: [source] };
  }
  const count = getNodeGenerationCount(source.data);
  if (count === 1) return { nodes, edges, targets: [source] };
  const batchId = `batch_${crypto.randomUUID()}`;
  const previousBatch = source.data.generationBatch;
  const root: AssetFlowNode = {
    ...source,
    data: {
      ...source.data,
      generationBatch: { id: batchId, rootNodeId: source.id, index: 0 },
      generationBatchExpanded: false,
    },
  };
  const nextNodes = nodes.map((node) => {
    if (node.id === source.id) return root;
    if (
      previousBatch?.rootNodeId === source.id &&
      node.data.generationBatch?.id === previousBatch.id
    ) {
      const { generationBatch: _batch, generationBatchExpanded: _expanded, ...data } = node.data;
      return { ...node, data };
    }
    return node;
  });
  const nextEdges = [...edges];
  const targets = [root];
  const saved = toCanvasDocument([source], [], 0).nodes[0]!.data;
  const {
    assetId: _assetId,
    contentUrl: _contentUrl,
    mimeType: _mimeType,
    manualOutput: _manualOutput,
    manualOutputRunId: _manualOutputRunId,
    generationBatch: _batch,
    generationBatchExpanded: _expanded,
    ...configuration
  } = saved;
  if (configuration.mediaType === 'image' && configuration.parameters) {
    configuration.parameters = normalizeImageOutputParameters(
      configuration.parameters,
      configuration.modelAlias,
    );
  }
  const inputs = edges.filter((edge) => edge.target === source.id);
  const dimensions = { width: source.width ?? 400, height: source.height ?? 266 };
  // 后续成员只会继续向右移动。超过旧图右边界后，只需考虑上一张卡片。
  let rightEdge = -Infinity;
  for (const node of nodes) {
    const width = node.width && node.width > 0 ? node.width : dimensions.width;
    rightEdge = Math.max(rightEdge, node.position.x + width);
  }
  for (let index = 1; index < count; index += 1) {
    const previous = targets[index - 1]!;
    const sibling = withNodeAutoGrowthLimit({
      id: `node_${source.data.mediaType}_batch_${crypto.randomUUID()}`,
      type: source.type,
      position: getNodePlacementRightOf(
        previous,
        previous.position.x >= rightEdge ? [previous] : nextNodes,
        dimensions,
      ),
      width: source.width,
      height: source.height,
      data: {
        ...structuredClone(configuration),
        createdAt: new Date().toISOString(),
        label: `${source.data.label} ${index + 1}`,
        mode: 'generate',
        generationCount: 1,
        generationBatch: { id: batchId, rootNodeId: source.id, index },
      },
    } as AssetFlowNode);
    const siblingEdges = inputs.map((edge) => ({
      ...structuredClone(edge),
      id: `edge_batch_${crypto.randomUUID()}`,
      target: sibling.id,
      selected: false,
    }));
    if (index === 1) {
      // UUID 等长，后续序号只会变长。用最短坐标估算下界，避免先分配巨量节点。
      const sample = toCanvasDocument([{ ...sibling, position: { x: 0, y: 0 } }], siblingEdges, 0);
      const encode = new TextEncoder();
      const minBytes =
        encode.encode(JSON.stringify(sample.nodes[0])).length +
        encode.encode(JSON.stringify(sample.edges)).length -
        2;
      checkBatchSize(minBytes * (count - 1), bodyLimitBytes);
    }
    targets.push(sibling);
    nextNodes.push(sibling);
    for (const edge of siblingEdges) nextEdges.push(edge);
  }
  return { nodes: nextNodes, edges: nextEdges, targets };
}
