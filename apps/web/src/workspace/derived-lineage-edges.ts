import type { RunRecord } from '@multimodal-canvas/domain';
import type { AssetFlowNode, FlowEdge } from '../canvas-utils';

/** 画布衍生连线虚拟边 ID 前缀；只用于显示，不持久化，也不参与提示词输入。 */
export const DERIVED_LINEAGE_EDGE_PREFIX = 'derived-lineage:';

const IMAGE_RESULT_NODE_ID_PATTERN = /^image-result-(.+)-(\d+)$/;

function buildRunRecordNodeIndex(
  runRecords?: Readonly<Record<string, RunRecord>>,
): ReadonlyMap<string, string> {
  const nodeIdByRunId = new Map<string, string>();
  if (!runRecords) return nodeIdByRunId;
  for (const [nodeId, record] of Object.entries(runRecords)) {
    if (record?.id) nodeIdByRunId.set(record.id, nodeId);
  }
  return nodeIdByRunId;
}

function buildUniqueImageLabelIndex(
  nodes: readonly AssetFlowNode[],
): ReadonlyMap<string, string | null> {
  const nodeIdByLabel = new Map<string, string | null>();
  for (const node of nodes) {
    if (node.data.mediaType !== 'image' || node.data.mode === 'source') continue;
    const label = node.data.label;
    nodeIdByLabel.set(label, nodeIdByLabel.has(label) ? null : node.id);
  }
  return nodeIdByLabel;
}

function resolveDerivedParentNodeId(
  node: AssetFlowNode,
  nodeIdByRunId: ReadonlyMap<string, string>,
  uniqueImageNodeIdByLabel: ReadonlyMap<string, string | null>,
): string | undefined {
  if (node.data.derivedFromNodeId) return node.data.derivedFromNodeId;
  if (node.data.midjourneySource?.sourceNodeId) return node.data.midjourneySource.sourceNodeId;
  if (node.data.mode !== 'source') return undefined;

  const match = IMAGE_RESULT_NODE_ID_PATTERN.exec(node.id);
  if (!match) return undefined;
  const [, runId, indexText] = match;
  if (runId) {
    const matchedByRun = nodeIdByRunId.get(runId);
    if (matchedByRun) return matchedByRun;
  }
  if (!indexText) return undefined;
  const suffix = ` · ${indexText}`;
  if (!node.data.label.endsWith(suffix)) return undefined;
  const baseLabel = node.data.label.slice(0, -suffix.length);
  return uniqueImageNodeIdByLabel.get(baseLabel) ?? undefined;
}

/**
 * 为主节点（如 MJ 四宫格主节点或批量多图主节点）与拆出的子节点投影只读的一对多连线。
 * @param nodes 当前画布节点。
 * @param edges 当前持久化连线。
 * @param runRecords 可选节点最近运行记录，用于兼容历史无 derivedFromNodeId 的多图结果节点。
 * @returns 附带衍生展示边的连线数组；无新增衍生边时保持原数组引用不变。
 */
export function buildDerivedLineageEdges(
  nodes: readonly AssetFlowNode[],
  edges: FlowEdge[],
  runRecords?: Readonly<Record<string, RunRecord>>,
): FlowEdge[] {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const existingPairs = new Set(edges.map((edge) => `${edge.source}->${edge.target}`));
  const nodeIdByRunId = buildRunRecordNodeIndex(runRecords);
  const uniqueImageNodeIdByLabel = buildUniqueImageLabelIndex(nodes);
  const derivedEdges: FlowEdge[] = [];

  for (const node of nodes) {
    const parentId = resolveDerivedParentNodeId(node, nodeIdByRunId, uniqueImageNodeIdByLabel);
    if (!parentId || parentId === node.id) continue;
    const parent = nodesById.get(parentId);
    if (!parent) continue;
    const pairKey = `${parentId}->${node.id}`;
    if (existingPairs.has(pairKey)) continue;
    existingPairs.add(pairKey);
    derivedEdges.push({
      id: `${DERIVED_LINEAGE_EDGE_PREFIX}${parentId}->${node.id}`,
      source: parentId,
      sourceHandle: `output:${parent.data.mediaType}`,
      target: node.id,
      targetHandle: 'visual:left',
      selectable: false,
      deletable: false,
      focusable: false,
      data: { order: 0 },
    });
  }

  return derivedEdges.length > 0 ? [...edges, ...derivedEdges] : edges;
}
