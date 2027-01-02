import {
  canvasDocumentSchema,
  type CanvasDocument,
  type CanvasNode,
  type RunRecord,
} from '@multimodal-canvas/domain';
import type { CanvasSnapshot } from './canvas-persistence';
import { fromCanvasDocument, toCanvasDocument } from './canvas-utils';
import { getNextElevatedNodeZIndex } from './workspace/canvas-position';

/** JSON 文档结构判等：忽略对象键顺序与未写入 JSON 的 undefined，不忽略数组顺序。 */
export function sameJsonValue(left: unknown, right: unknown): boolean {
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
export function remoteCanvasMatches(
  document: CanvasDocument,
  snapshot: CanvasSnapshot,
  options?: { preserveNodeOrder?: boolean },
): boolean {
  const remote = fromCanvasDocument(document);
  const {
    nodes: remoteNodes,
    edges: remoteEdges,
    groups: remoteGroups,
  } = toCanvasDocument(remote.nodes, remote.edges, 0, remote.groups);
  const { nodes, edges, groups } = toCanvasDocument(
    snapshot.nodes,
    snapshot.edges,
    0,
    snapshot.groups,
  );
  if (
    remoteNodes.length !== nodes.length ||
    !sameJsonValue(remoteEdges, edges) ||
    !sameJsonValue(remoteGroups, groups)
  )
    return false;

  // 坐标写入可改变数据库返回的节点行序，冻结提交仍须逐个核对节点完整内容。
  const remoteById = new Map(remoteNodes.map((node) => [node.id, node]));
  if (remoteById.size !== remoteNodes.length) return false;
  return nodes.every((node, index) => {
    if (options?.preserveNodeOrder && node.id !== remoteNodes[index]!.id) return false;
    const match = sameJsonValue(remoteById.get(node.id), node);
    remoteById.delete(node.id);
    return match;
  });
}

function indexGenerationInputs(canvas: CanvasDocument) {
  const nodes = new Map(canvas.nodes.map((node) => [node.id, node]));
  const incoming = new Map<string, CanvasDocument['edges']>();
  for (const edge of canvas.edges) {
    const edges = incoming.get(edge.targetNodeId);
    if (edges) edges.push(edge);
    else incoming.set(edge.targetNodeId, [edge]);
  }
  return { nodes, incoming };
}

type GenerationInputIndex = ReturnType<typeof indexGenerationInputs>;

function sameIndexedGenerationInputs(
  before: GenerationInputIndex,
  after: GenerationInputIndex,
  targets: string | readonly string[],
): boolean {
  const seen = new Set(typeof targets === 'string' ? [targets] : targets);
  for (const id of seen) {
    const a = before.nodes.get(id);
    const b = after.nodes.get(id);
    if (!a || !b || a.type !== b.type || !sameJsonValue(a.data, b.data)) return false;
    const edges = before.incoming.get(id) ?? [];
    if (!sameJsonValue(edges, after.incoming.get(id) ?? [])) return false;
    for (const edge of edges) seen.add(edge.sourceNodeId);
  }
  return true;
}

/** 仅在创建前的明确版本拒绝后使用。比较目标、全部上游及其有序入边，忽略布局与无关节点。 */
export function sameGenerationInputs(
  base: CanvasDocument,
  latest: CanvasDocument,
  targets: string | readonly string[],
): boolean {
  return sameIndexedGenerationInputs(
    indexGenerationInputs(base),
    indexGenerationInputs(latest),
    targets,
  );
}

/** 每批生成按需核对服务端修订；同批请求共享读取及索引。 */
export function createGenerationRevisionReader(
  base: CanvasDocument,
  read: () => Promise<CanvasDocument | undefined>,
  isCurrent: () => boolean,
): (targetId: string, minRevision: number) => Promise<number | undefined> {
  let minimum = base.revision + 1;
  let baseIndex: GenerationInputIndex | undefined;
  let latest: { revision: number; index: GenerationInputIndex } | undefined;
  let pending: Promise<void> | undefined;

  const load = async (requestedAtStart: number) => {
    try {
      if (!isCurrent()) return;
      let document = await read();
      if (
        isCurrent() &&
        document &&
        Number.isSafeInteger(document.revision) &&
        document.revision >= 0 &&
        minimum > requestedAtStart &&
        document.revision < minimum
      ) {
        // 读取期间得知有更高修订，同一批等待者共用一次补读。
        document = await read();
      }
      if (
        isCurrent() &&
        document &&
        Number.isSafeInteger(document.revision) &&
        document.revision >= minimum
      )
        latest = { revision: document.revision, index: indexGenerationInputs(document) };
    } finally {
      pending = undefined;
    }
  };

  return async (targetId, minRevision) => {
    if (
      !isCurrent() ||
      !Number.isSafeInteger(minRevision) ||
      minRevision < 0 ||
      !Number.isSafeInteger(minimum)
    )
      return undefined;
    minimum = Math.max(minimum, minRevision);
    if (!latest || latest.revision < minimum) {
      const requestedAtStart = minimum;
      pending ??= Promise.resolve().then(() => load(requestedAtStart));
      await pending;
    }
    if (!isCurrent() || !latest || latest.revision < minimum) return undefined;
    baseIndex ??= indexGenerationInputs(base);
    if (sameIndexedGenerationInputs(baseIndex, latest.index, targetId)) return latest.revision;
    return undefined;
  };
}

/** 边和组的顺序与身份在同一次编辑中保存，无法确定优先级时交给调用方处理。 */
function mergeCanvasList<T>(base: T[], local: T[], remote: T[]): T[] | undefined {
  if (sameJsonValue(base, local) || sameJsonValue(local, remote)) return remote;
  if (sameJsonValue(base, remote)) return local;
  return undefined;
}

/** 提示词或素材身份与改动的端点有关，不能仅凭拓扑通过校验就独立采用。 */
function hasChangedEdgeWithDifferentNodeData(
  original: CanvasDocument['edges'],
  edited: CanvasDocument['edges'],
  sideNodes: ReadonlyMap<string, CanvasNode>,
  mergedNodes: ReadonlyMap<string, CanvasNode>,
): boolean {
  const originalById = new Map(original.map((edge) => [edge.id, edge]));
  const editedById = new Map(edited.map((edge) => [edge.id, edge]));
  return [...original, ...edited].some(
    ({ id, sourceNodeId, targetNodeId }) =>
      !sameJsonValue(originalById.get(id), editedById.get(id)) &&
      (!sameJsonValue(sideNodes.get(sourceNodeId)?.data, mergedNodes.get(sourceNodeId)?.data) ||
        !sameJsonValue(sideNodes.get(targetNodeId)?.data, mergedNodes.get(targetNodeId)?.data)),
  );
}

/** 基于已确认的服务端内容合并独立编辑，保留每个节点的完整持久化数据。 */
export function mergeIndependentCanvasEdits(
  base: CanvasDocument,
  local: CanvasSnapshot,
  remote: CanvasDocument,
): CanvasDocument | undefined {
  if (remote.revision <= base.revision) return undefined;

  const baseFlow = fromCanvasDocument(base);
  const remoteFlow = fromCanvasDocument(remote);
  const baseContent = toCanvasDocument(baseFlow.nodes, baseFlow.edges, 0, baseFlow.groups);
  const localContent = toCanvasDocument(local.nodes, local.edges, 0, local.groups);
  const remoteContent = toCanvasDocument(remoteFlow.nodes, remoteFlow.edges, 0, remoteFlow.groups);
  if (sameJsonValue(baseContent, localContent)) return undefined;
  // 规范化会修剪无效成员和连线。合并时遇到这类快照须保留完整草稿。
  if (
    !sameJsonValue(base.groups ?? [], baseContent.groups) ||
    !sameJsonValue(local.groups, localContent.groups) ||
    !sameJsonValue(remote.groups ?? [], remoteContent.groups) ||
    local.edges.length !== localContent.edges.length
  )
    return undefined;

  const edges = mergeCanvasList(baseContent.edges, localContent.edges, remoteContent.edges);
  const groups = mergeCanvasList(
    baseContent.groups ?? [],
    localContent.groups ?? [],
    remoteContent.groups ?? [],
  );
  if (!edges || !groups) return undefined;

  const baseNodes = new Map(baseContent.nodes.map((node) => [node.id, node]));
  const localNodes = new Map(localContent.nodes.map((node) => [node.id, node]));
  const remoteNodes = new Map(remoteContent.nodes.map((node) => [node.id, node]));
  if (
    baseNodes.size !== baseContent.nodes.length ||
    localNodes.size !== localContent.nodes.length ||
    remoteNodes.size !== remoteContent.nodes.length
  )
    return undefined;

  // Map 保持远端既有节点顺序，本地独有节点按本地顺序追加。
  const mergedNodes = new Map(remoteNodes);
  for (const id of new Set([...baseNodes.keys(), ...localNodes.keys()])) {
    const original = baseNodes.get(id);
    const edited = localNodes.get(id);
    if (sameJsonValue(original, edited)) continue;
    const latest = remoteNodes.get(id);
    if (sameJsonValue(latest, edited)) continue;
    if (!sameJsonValue(latest, original)) return undefined;
    if (edited) mergedNodes.set(id, edited);
    else mergedNodes.delete(id);
  }

  if (
    !sameJsonValue(localContent.edges, remoteContent.edges) &&
    hasChangedEdgeWithDifferentNodeData(
      baseContent.edges,
      edges,
      edges === localContent.edges ? localNodes : remoteNodes,
      mergedNodes,
    )
  )
    return undefined;

  const merged = { revision: 0, nodes: [...mergedNodes.values()], edges, groups };
  if (sameJsonValue(remoteContent, merged)) return undefined;
  const document = { ...merged, revision: remote.revision };
  return canvasDocumentSchema.safeParse(document).success ? document : undefined;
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
