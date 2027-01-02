import type { CanvasDocument } from '@multimodal-canvas/domain';
import type { CanvasSnapshot } from './canvas-persistence';
import { sameJsonValue } from './canvas-remote-sync';
import {
  fromCanvasDocument,
  getPersistableNodeDimension,
  getPersistableNodeMimeType,
  type AssetFlowNode,
} from './canvas-utils';

const MAX_POSITION_PATCH_REVISION = 2_147_483_646;
const RUNTIME_NODE_DATA = new Set([
  'runStatus',
  'runId',
  'runProgress',
  'runError',
  'upstreamTaskId',
  'nodeTiming',
  'resultTiming',
  'resultAsset',
  'stale',
]);

function sameNodeData(left: AssetFlowNode, right: AssetFlowNode): boolean {
  if (getPersistableNodeMimeType(left) !== getPersistableNodeMimeType(right)) return false;
  const a = left.data;
  const b = right.data;
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as (keyof typeof a)[]);
  for (const key of keys) {
    if (key === 'mimeType' || RUNTIME_NODE_DATA.has(key)) continue;
    if (!sameJsonValue(a[key], b[key])) return false;
  }
  return true;
}

function hasUniqueIds(items: readonly { id: string }[]): boolean {
  return new Set(items.map(({ id }) => id)).size === items.length;
}

type CanvasPosition = { id: string; x: number; y: number };

export type CanvasPositionPatch = {
  payload: { revision: number; positions: CanvasPosition[]; groupPositions?: CanvasPosition[] };
  document: CanvasDocument;
};

/** Compare the restored canvas without encoding a full save. Keep the original server fields. */
export function planCanvasPositionPatch(
  base: CanvasDocument | null,
  snapshot: CanvasSnapshot,
  revision: number,
  { layout = false, positions: nodePositions = true } = {},
): CanvasPositionPatch | undefined {
  if (
    !base ||
    base.revision !== revision ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    revision > MAX_POSITION_PATCH_REVISION ||
    base.nodes.length !== snapshot.nodes.length ||
    !hasUniqueIds(base.edges) ||
    !hasUniqueIds(base.groups ?? [])
  )
    return undefined;

  const restored = fromCanvasDocument(base);
  if (
    restored.groups.length !== snapshot.groups.length ||
    restored.edges.length !== snapshot.edges.length
  )
    return undefined;
  for (const [index, edge] of restored.edges.entries()) {
    const current = snapshot.edges[index]!;
    if (
      edge.id !== current.id ||
      edge.source !== current.source ||
      edge.target !== current.target ||
      edge.sourceHandle !== current.sourceHandle ||
      edge.targetHandle !== current.targetHandle
    )
      return undefined;
  }

  const groupPositions = new Map<string, CanvasPosition>();
  for (const [index, before] of restored.groups.entries()) {
    const { position, ...group } = snapshot.groups[index]!;
    const { position: previous, ...previousGroup } = before;
    if (!sameJsonValue(previousGroup, group)) return undefined;
    const { x, y } = position;
    if (x === previous.x && y === previous.y) continue;
    if (!layout || !group.id.length || !Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    groupPositions.set(group.id, { id: group.id, x, y });
  }

  const positions = new Map<string, CanvasPosition>();
  const ids = new Set<string>();
  for (const [index, before] of restored.nodes.entries()) {
    const node = snapshot.nodes[index]!;
    if (
      before.id !== node.id ||
      node.id.length === 0 ||
      ids.has(node.id) ||
      before.type !== node.type ||
      getPersistableNodeDimension(before, 'width') !== getPersistableNodeDimension(node, 'width') ||
      getPersistableNodeDimension(before, 'height') !==
        getPersistableNodeDimension(node, 'height') ||
      !sameNodeData(before, node)
    )
      return undefined;
    ids.add(node.id);
    const { x, y } = node.position;
    if (x === before.position.x && y === before.position.y) continue;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    positions.set(node.id, { id: node.id, x, y });
  }
  if (groupPositions.size === 0 && (!nodePositions || positions.size === 0)) return undefined;

  return {
    payload: {
      revision,
      positions: [...positions.values()],
      ...(groupPositions.size > 0 ? { groupPositions: [...groupPositions.values()] } : {}),
    },
    document: {
      ...base,
      revision: revision + 1,
      nodes: positions.size ? applyPatchedPositions(base.nodes, positions) : base.nodes,
      ...(groupPositions.size > 0 && base.groups
        ? { groups: applyPatchedPositions(base.groups, groupPositions) }
        : {}),
    },
  };
}

function applyPatchedPositions<T extends { id: string; position: { x: number; y: number } }>(
  items: T[],
  positions: ReadonlyMap<string, CanvasPosition>,
): T[] {
  return items.map((item) => {
    const position = positions.get(item.id);
    return position ? { ...item, position: { x: position.x, y: position.y } } : item;
  });
}

export function confirmsCanvasPositionPatch(result: unknown, patch: CanvasPositionPatch): boolean {
  if (!result || typeof result !== 'object') return false;
  const { revision, updatedCount, updatedGroupCount } = result as Record<string, unknown>;
  return (
    revision === patch.document.revision &&
    updatedCount === patch.payload.positions.length &&
    (!patch.payload.groupPositions || updatedGroupCount === patch.payload.groupPositions.length)
  );
}

/** A business 404 can refer to a missing project or node and cannot authorize a full write. */
export function isCanvasPositionPatchUnsupported(
  status: number,
  result: unknown,
  paths: readonly string[],
  endpoint: 'positions' | 'layout' = 'positions',
): boolean {
  if (!result || typeof result !== 'object') return false;
  const { code, error, message, statusCode } = result as Record<string, unknown>;
  return (
    (status === 501 && code === `canvas_${endpoint}_unsupported`) ||
    (status === 404 &&
      statusCode === 404 &&
      error === 'Not Found' &&
      code === undefined &&
      paths.some((path) => message === `Route PATCH:${path} not found`))
  );
}
