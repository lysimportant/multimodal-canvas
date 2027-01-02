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
  payload: { revision: number; positions: CanvasPosition[] };
  document: CanvasDocument;
};

/** Compare the restored canvas without encoding a full save. Keep the original server fields. */
export function planCanvasPositionPatch(
  base: CanvasDocument | null,
  snapshot: CanvasSnapshot,
  revision: number,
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
    !sameJsonValue(restored.groups, snapshot.groups) ||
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
  if (positions.size === 0) return undefined;

  return {
    payload: { revision, positions: [...positions.values()] },
    document: {
      ...base,
      revision: revision + 1,
      nodes: base.nodes.map((node) => {
        const position = positions.get(node.id);
        return position ? { ...node, position: { x: position.x, y: position.y } } : node;
      }),
    },
  };
}

export function confirmsCanvasPositionPatch(result: unknown, patch: CanvasPositionPatch): boolean {
  if (!result || typeof result !== 'object') return false;
  const { revision, updatedCount } = result as Record<string, unknown>;
  return revision === patch.document.revision && updatedCount === patch.payload.positions.length;
}

/** A business 404 can refer to a missing project or node and cannot authorize a full write. */
export function isCanvasPositionPatchUnsupported(
  status: number,
  result: unknown,
  paths: readonly string[],
): boolean {
  if (!result || typeof result !== 'object') return false;
  const { code, error, message, statusCode } = result as Record<string, unknown>;
  return (
    (status === 501 && code === 'canvas_positions_unsupported') ||
    (status === 404 &&
      statusCode === 404 &&
      error === 'Not Found' &&
      code === undefined &&
      paths.some((path) => message === `Route PATCH:${path} not found`))
  );
}
