import { portRoles } from '@multimodal-canvas/domain';
import type { Connection } from '@xyflow/react';
import type { AssetFlowNode, FlowEdge } from './canvas-utils';
import {
  resolveCanvasConnectionTargetHandle,
  resolveSelectionSourceConnection,
  validateCanvasConnection,
} from './connection-utils';
import { projectGenerationBatches } from './workspace/generation-batch-view';

/** 仅在拖线和提交之间携带，来源快照不进入持久化边。 */
export type CanvasConnection = Connection & { selectedSourceIds?: readonly string[] };

/** 先在最新图上规划完整增量。任何来源失效都不写图，已有同用途连线只需跳过。 */
export function planCanvasConnections(
  { selectedSourceIds, ...connection }: CanvasConnection,
  nodes: AssetFlowNode[],
  edges: FlowEdge[],
): FlowEdge[] {
  const resolved = resolveCanvasConnectionTargetHandle(connection, nodes, edges);
  if (!resolved) {
    if (selectedSourceIds) throw new Error('所选来源无法连接到此输入，请检查目标节点的模式');
    return [];
  }
  const additions: FlowEdge[] = [];
  const add = (candidate: Connection, source?: AssetFlowNode) => {
    // 所有新增边都指向同一目标，彼此不会产生新环，来源 ID 在下方统一去重检查。
    const validation = validateCanvasConnection(candidate, nodes, edges);
    if (!validation.ok) {
      if (validation.reason === 'cycle') throw new Error('不能创建循环依赖');
      if (validation.reason !== 'duplicate' && source)
        throw new Error(`「${source.data.label}」无法连接到此输入，请检查目标节点的模式`);
      return;
    }
    additions.push({
      ...candidate,
      id: `edge_${candidate.source}_${candidate.target}_${Date.now()}`,
      animated: true,
    });
  };
  if (!selectedSourceIds) {
    add(resolved);
    return additions;
  }

  const role = portRoles.find((role) => resolved.targetHandle === `input:${role}`);
  const visible = new Map(
    projectGenerationBatches(nodes, [])
      .nodes.filter((node) => !node.hidden && node.connectable !== false)
      .map((node) => [node.id, node]),
  );
  const anchor = visible.get(resolved.source);
  const target = visible.get(resolved.target);
  if (
    !role ||
    !anchor ||
    !target ||
    selectedSourceIds.length < 2 ||
    new Set(selectedSourceIds).size !== selectedSourceIds.length ||
    !selectedSourceIds.includes(anchor.id)
  )
    throw new Error('连线来源或目标已变化，请重新选择后重试');

  for (const id of selectedSourceIds) {
    // 目标本身也可能处于组内或多选中，不能接回自己。
    if (id === target.id) continue;
    const source = visible.get(id);
    if (!source) throw new Error('选区中的来源已不存在或不可见，请重新选择后重试');
    if (source.data.enabled === false)
      throw new Error(`「${source.data.label}」已停用，请先启用后再连线`);
    const candidate =
      target.data.mediaType === 'video' &&
      target.data.videoMode === 'first_last_frame' &&
      source.data.mediaType === 'image' &&
      anchor.data.mediaType === 'image'
        ? resolveCanvasConnectionTargetHandle(
            {
              source: source.id,
              target: target.id,
              sourceHandle: source.id === anchor.id ? resolved.sourceHandle : null,
              targetHandle: null,
            },
            [source, target],
            [...edges, ...additions],
          )
        : resolveSelectionSourceConnection(source, target, anchor, role, resolved.sourceHandle);
    if (!candidate)
      throw new Error(`「${source.data.label}」无法连接到此输入，请检查目标节点的模式`);
    add(candidate, source);
  }
  return additions;
}
