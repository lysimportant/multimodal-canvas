import type { CanvasDocument, RunRecord } from '@multimodal-canvas/domain';
import type { CanvasSnapshot } from './canvas-persistence';
import { fromCanvasDocument, toCanvasDocument } from './canvas-utils';
import { getNextElevatedNodeZIndex } from './workspace/canvas-position';

/** JSON 文档结构判等：忽略对象键顺序与未写入 JSON 的 undefined，不忽略数组顺序。 */
function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameJsonValue(value, right[index]))
    );
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a).filter((key) => a[key] !== undefined);
  return (
    keys.length === Object.keys(b).filter((key) => b[key] !== undefined).length &&
    keys.every((key) => sameJsonValue(a[key], b[key]))
  );
}

/** 仅在新修订或 409 边界比较持久化内容，不在拖动帧或相同修订轮询中编码整图。 */
export function remoteCanvasMatches(document: CanvasDocument, snapshot: CanvasSnapshot): boolean {
  const remote = fromCanvasDocument(document);
  return sameJsonValue(
    toCanvasDocument(remote.nodes, remote.edges, 0, remote.groups),
    toCanvasDocument(snapshot.nodes, snapshot.edges, 0, snapshot.groups),
  );
}

/** 新文档只替换持久化数据；仍存在节点的运行状态与结果由当前会话继续回显。 */
export function mergeRemoteCanvasRuntime(
  document: CanvasDocument,
  current: CanvasSnapshot,
  runs: Record<string, RunRecord>,
): CanvasSnapshot {
  const next = fromCanvasDocument(document);
  const previous = new Map(current.nodes.map((node) => [node.id, node]));
  const shouldElevateAdded = current.nodes.length > 0;
  let nextAddedZIndex = shouldElevateAdded ? getNextElevatedNodeZIndex(current.nodes) : undefined;
  next.nodes = next.nodes.map((node) => {
    const old = previous.get(node.id);
    const run = runs[node.id];
    const zIndex = old
      ? old.zIndex
      : nextAddedZIndex !== undefined
        ? nextAddedZIndex++
        : node.zIndex;
    const withZIndex = zIndex !== undefined ? { ...node, zIndex } : node;
    if (node.data.manualOutput) return withZIndex;
    const data = old?.data;
    return {
      ...withZIndex,
      selected: old?.selected,
      data: {
        ...node.data,
        runStatus: run?.status ?? data?.runStatus,
        runId: run?.id ?? data?.runId,
        runProgress: run?.progress ?? data?.runProgress,
        runError: run ? run.error : data?.runError,
        upstreamTaskId: data?.upstreamTaskId,
        nodeTiming: run ? run.nodeTimings?.[node.id] : data?.nodeTiming,
        // 有运行记录时以最新运行为准：只有成功的运行绑定展示结果；
        // 失败、取消、进行中都表示旧结果已解绑，不能被当前会话的旧字段重新挂回。
        resultAsset: run
          ? run.status === 'succeeded'
            ? run.result?.asset
            : undefined
          : data?.resultAsset,
        resultTiming: run
          ? run.status === 'succeeded'
            ? run.nodeTimings?.[node.id]
            : undefined
          : data?.resultTiming,
      },
    };
  });
  return next;
}
