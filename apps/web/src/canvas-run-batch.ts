import type { RunRecord } from '@multimodal-canvas/domain';
import type { AssetFlowNode, FlowEdge } from './canvas-utils';
import { shouldClearNodeStale } from './run-update-utils';

export type CanvasRunChange = {
  nodeId: string;
  run: RunRecord;
  upstreamTaskId: string | undefined;
  isNewRun: boolean;
};

/**
 * 按已接受的事件顺序回填显示结果。先记下每次传播和清除的顺序，再从最后一次
 * 上游变化反向处理事件，每条出边只需展开一次。后完成的节点仍可清除较早的标记。
 */
export function applyCanvasRunBatch(
  nodes: AssetFlowNode[],
  edges: FlowEdge[],
  changes: readonly CanvasRunChange[],
  dirty: boolean,
) {
  if (!changes.length) return { nodes, dirty };
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const cleared = new Map<string, number>();
  const changed: [string, number][] = [];
  for (const [order, { nodeId, run, upstreamTaskId, isNewRun }] of changes.entries()) {
    const node = byId.get(nodeId);
    if (node?.data.manualOutput && node.data.manualOutputRunId !== run.id) continue;
    const succeeded = run.status === 'succeeded';
    if (isNewRun || succeeded) changed.push([nodeId, order]);
    if (!node) continue;
    const resultAsset = succeeded ? run.result?.asset : undefined;
    const replaceManual = node.data.manualOutput && resultAsset;
    const clear = shouldClearNodeStale(run, dirty);
    if (clear) cleared.set(nodeId, order);
    if (replaceManual) dirty = true;
    byId.set(nodeId, {
      ...node,
      data: {
        ...node.data,
        runStatus: run.status,
        runId: run.id,
        runProgress: run.progress,
        runError: run.error,
        upstreamTaskId,
        nodeTiming: run.nodeTimings?.[nodeId],
        resultAsset,
        resultTiming: succeeded ? run.nodeTimings?.[nodeId] : undefined,
        ...(replaceManual ? { manualOutput: undefined, manualOutputRunId: undefined } : {}),
        ...(clear ? { stale: false } : {}),
      },
    });
  }
  if (changed.length && edges.length) {
    const outgoing = new Map<string, string[]>();
    for (const { source, target } of edges) {
      if (!source || !target) continue;
      const list = outgoing.get(source);
      if (list) list.push(target);
      else outgoing.set(source, [target]);
    }
    const visited = new Set<string>();
    for (const [source, order] of changed.reverse()) {
      const pending = [source];
      while (pending.length) {
        const id = pending.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        for (const target of outgoing.get(id) ?? []) {
          pending.push(target);
          const node = byId.get(target);
          if (node && !node.data.stale && (cleared.get(target) ?? -1) < order) {
            byId.set(target, { ...node, data: { ...node.data, stale: true } });
          }
        }
      }
    }
  }
  return { nodes: nodes.map((node) => byId.get(node.id)!), dirty };
}
