import type { NodeChange } from '@xyflow/react';

import { DEFAULT_FLOW_NODE_HEIGHT, type AssetFlowNode } from '../canvas-utils';

/** 对齐吸附的屏幕像素阈值；结合缩放换算为画布像素，保证放大缩小时手感一致。 */
export const ALIGNMENT_SNAP_SCREEN_PX = 6;
/** 画布坐标下允许的最小与最大吸附阈值，避免极端缩放时过松或过紧。 */
export const ALIGNMENT_SNAP_MIN_FLOW_PX = 4;
export const ALIGNMENT_SNAP_MAX_FLOW_PX = 14;

/** 兼容旧引用名的常量导出。 */
export const LEFT_ALIGNMENT_SNAP_SCREEN_PX = ALIGNMENT_SNAP_SCREEN_PX;
export const LEFT_ALIGNMENT_SNAP_MIN_FLOW_PX = ALIGNMENT_SNAP_MIN_FLOW_PX;
export const LEFT_ALIGNMENT_SNAP_MAX_FLOW_PX = ALIGNMENT_SNAP_MAX_FLOW_PX;

/**
 * 拖动节点时的全屏对齐虚线状态（画布坐标）：
 * - `verticalX`：左边缘对齐的画布 x 坐标（渲染为全屏纵向虚线）；
 * - `horizontalY`：底边缘对齐的画布 y 坐标（渲染为全屏横向虚线）。
 */
export type AlignmentGuides = {
  verticalX: number | null;
  horizontalY: number | null;
};

/** 计算当前缩放倍率下的吸附阈值（画布像素）。 */
export function resolveAlignmentThreshold(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return ALIGNMENT_SNAP_SCREEN_PX;
  const raw = ALIGNMENT_SNAP_SCREEN_PX / zoom;
  return Math.min(ALIGNMENT_SNAP_MAX_FLOW_PX, Math.max(ALIGNMENT_SNAP_MIN_FLOW_PX, raw));
}

export const resolveLeftAlignmentThreshold = resolveAlignmentThreshold;

function nodeHeight(node: AssetFlowNode): number {
  if (node.height !== undefined && Number.isFinite(node.height) && node.height > 0) {
    return node.height;
  }
  const measuredHeight = node.measured?.height;
  return measuredHeight !== undefined && Number.isFinite(measuredHeight) && measuredHeight > 0
    ? measuredHeight
    : DEFAULT_FLOW_NODE_HEIGHT;
}

function sameCoord(left: number | null, right: number | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return Math.abs(left - right) < 0.01;
}

export function sameAlignmentGuides(
  left: AlignmentGuides | null,
  right: AlignmentGuides | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    sameCoord(left.verticalX, right.verticalX) && sameCoord(left.horizontalY, right.horizontalY)
  );
}

/** 独立于 WorkflowCanvas 状态的外部订阅源，确保拖动对齐虚线更新不触发画布整树重渲染。 */
export type AlignmentGuideStore = {
  getSnapshot: () => AlignmentGuides | null;
  subscribe: (listener: () => void) => () => void;
  set: (next: AlignmentGuides | null) => void;
};

export function createAlignmentGuideStore(): AlignmentGuideStore {
  let current: AlignmentGuides | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (next) => {
      const normalized =
        next && (next.verticalX !== null || next.horizontalY !== null) ? next : null;
      if (sameAlignmentGuides(current, normalized)) return;
      current = normalized;
      for (const listener of listeners) listener();
    },
  };
}

export type AlignmentSnapResult = {
  /** 应用左边缘与底边缘轻微吸附后的变更数组；未命中吸附时原样复用输入引用。 */
  changes: NodeChange<AssetFlowNode>[];
  /**
   * 对齐虚线状态：
   * - `AlignmentGuides`：本次拖动帧命中左边缘和/或底边缘对齐，显示对应全屏虚线；
   * - `null`：拖动中未命中或拖动已结束，隐藏虚线；
   * - `undefined`：本批变更不含位置拖动，保持当前状态不变。
   */
  guides: AlignmentGuides | null | undefined;
};

type AlignmentSnapOptions = {
  zoom?: number;
  hiddenNodeIds?: ReadonlySet<string>;
  trustUnchangedTargets?: boolean;
};

type AlignmentTarget = { coordinate: number; order: number };

type AlignmentGeometry = { x: number; y: number; height: number };

type AlignmentIndex = {
  activeIds: ReadonlySet<string>;
  hiddenIds: ReadonlySet<string> | undefined;
  nodes: Array<{ id: string; geometry: AlignmentGeometry | null }>;
  nodeIndexesById: Map<string, number>;
  leftEdges: AlignmentTarget[];
  bottomEdges: AlignmentTarget[];
};

function isAlignmentTarget(
  node: AssetFlowNode,
  activeIds: ReadonlySet<string>,
  hiddenIds: ReadonlySet<string> | undefined,
): boolean {
  return (
    !activeIds.has(node.id) &&
    !node.hidden &&
    !hiddenIds?.has(node.id) &&
    Number.isFinite(node.position.x) &&
    Number.isFinite(node.position.y)
  );
}

function sortAlignmentTargets(targets: Map<number, AlignmentTarget>): AlignmentTarget[] {
  return [...targets.values()].sort((left, right) => left.coordinate - right.coordinate);
}

function buildAlignmentIndex(
  nodes: readonly AssetFlowNode[],
  activeIds: ReadonlySet<string>,
  hiddenIds: ReadonlySet<string> | undefined,
): AlignmentIndex {
  const nodeIndexesById = new Map<string, number>();
  const leftEdges = new Map<number, AlignmentTarget>();
  const bottomEdges = new Map<number, AlignmentTarget>();
  const snapshots = nodes.map((node, order) => {
    nodeIndexesById.set(node.id, order);
    if (!isAlignmentTarget(node, activeIds, hiddenIds)) return { id: node.id, geometry: null };

    const { x, y } = node.position;
    const height = nodeHeight(node);
    const bottomY = y + height;
    // 同坐标只保留画布中第一个目标，保留原遍历的等距优先级。
    if (!leftEdges.has(x)) leftEdges.set(x, { coordinate: x, order });
    if (Number.isFinite(bottomY) && !bottomEdges.has(bottomY)) {
      bottomEdges.set(bottomY, { coordinate: bottomY, order });
    }
    return { id: node.id, geometry: { x, y, height } };
  });

  return {
    activeIds,
    hiddenIds: hiddenIds,
    nodes: snapshots,
    nodeIndexesById,
    leftEdges: sortAlignmentTargets(leftEdges),
    bottomEdges: sortAlignmentTargets(bottomEdges),
  };
}

function isCurrentAlignmentIndex(
  index: AlignmentIndex,
  nodes: readonly AssetFlowNode[],
  activeIds: ReadonlySet<string>,
  hiddenIds: ReadonlySet<string> | undefined,
): boolean {
  if (index.nodes.length !== nodes.length || index.activeIds.size !== activeIds.size) return false;
  for (const id of activeIds) {
    if (!index.activeIds.has(id)) return false;
  }

  return nodes.every((node, order) => {
    const snapshot = index.nodes[order]!;
    if (snapshot.id !== node.id) return false;
    const geometry = snapshot.geometry;
    if (!isAlignmentTarget(node, activeIds, hiddenIds)) return geometry === null;
    return (
      geometry !== null &&
      Object.is(geometry.x, node.position.x) &&
      Object.is(geometry.y, node.position.y) &&
      geometry.height === nodeHeight(node)
    );
  });
}

type AlignmentMatch = { coordinate: number; distance: number; delta: number };

function nearestAlignmentMatch(
  targets: readonly AlignmentTarget[],
  coordinate: number,
  threshold: number,
  previous: AlignmentMatch | undefined,
): AlignmentMatch | undefined {
  if (!Number.isFinite(coordinate)) return previous;

  let low = 0;
  let high = targets.length;
  while (low < high) {
    const midpoint = Math.floor((low + high) / 2);
    if (targets[midpoint]!.coordinate < coordinate) low = midpoint + 1;
    else high = midpoint;
  }

  const left = targets[low - 1];
  const right = targets[low];
  const distance = Math.min(
    left ? coordinate - left.coordinate : Infinity,
    right ? right.coordinate - coordinate : Infinity,
  );
  if (distance > threshold || (previous && distance >= previous.distance)) return previous;

  // 浮点差值可能让同一侧的不同坐标有相同距离，继续检查这个等距区间。
  let closest: AlignmentTarget | undefined;
  for (let index = low - 1; index >= 0; index--) {
    const target = targets[index]!;
    if (coordinate - target.coordinate !== distance) break;
    if (!closest || target.order < closest.order) closest = target;
  }
  for (let index = low; index < targets.length; index++) {
    const target = targets[index]!;
    if (target.coordinate - coordinate !== distance) break;
    if (!closest || target.order < closest.order) closest = target;
  }
  return closest
    ? { coordinate: closest.coordinate, distance, delta: closest.coordinate - coordinate }
    : previous;
}

type AlignmentIndexCache = { index: AlignmentIndex | undefined };

/** 为画布实例跨帧复用拖动手势的静止目标索引。 */
export function createAlignmentSnapSession() {
  const cache: AlignmentIndexCache = { index: undefined };
  return {
    apply(
      changes: NodeChange<AssetFlowNode>[],
      nodes: readonly AssetFlowNode[],
      options: AlignmentSnapOptions = {},
    ): AlignmentSnapResult {
      return snapAlignmentChanges(changes, nodes, options, cache);
    },
    reset() {
      cache.index = undefined;
    },
  };
}

/**
 * 在 React Flow 的 `onNodesChange` 帧中检测拖拽节点与其它可见节点的左边缘 x、底边缘 y 对齐：
 * 差值落在阈值内时轻微吸附到目标节点的精确左边缘或底边缘，并返回全屏虚线坐标。
 */
export function applyAlignmentSnapToChanges(
  changes: NodeChange<AssetFlowNode>[],
  nodes: readonly AssetFlowNode[],
  options: AlignmentSnapOptions = {},
): AlignmentSnapResult {
  return snapAlignmentChanges(changes, nodes, options);
}

function snapAlignmentChanges(
  changes: NodeChange<AssetFlowNode>[],
  nodes: readonly AssetFlowNode[],
  options: AlignmentSnapOptions,
  cache?: AlignmentIndexCache,
): AlignmentSnapResult {
  type DraggingPositionChange = Extract<NodeChange<AssetFlowNode>, { type: 'position' }> & {
    dragging: true;
    position: { x: number; y: number };
  };

  const draggingChanges: DraggingPositionChange[] = [];
  const dragEndPositionedChanges: Array<
    Extract<NodeChange<AssetFlowNode>, { type: 'position' }> & {
      dragging: false;
      position: { x: number; y: number };
    }
  > = [];
  let hasDragEnd = false;
  for (const change of changes) {
    if (change.type !== 'position') continue;
    if (change.dragging && change.position) {
      draggingChanges.push(change as DraggingPositionChange);
    } else if (change.dragging === false) {
      hasDragEnd = true;
      if (change.position) {
        dragEndPositionedChanges.push(
          change as Extract<NodeChange<AssetFlowNode>, { type: 'position' }> & {
            dragging: false;
            position: { x: number; y: number };
          },
        );
      }
    }
  }

  // 松手瞬间 React Flow 会发出一帧 dragging: false 且带原始未吸附 position 的变更；
  // 必须对它同样执行吸附，才能保证松手后节点稳稳停在对齐线上、不往回弹。
  const activeChanges = draggingChanges.length > 0 ? draggingChanges : dragEndPositionedChanges;
  const isDragEndFrame = draggingChanges.length === 0;
  let index = cache?.index;
  if (cache && isDragEndFrame && hasDragEnd) cache.index = undefined;

  if (activeChanges.length === 0) {
    return { changes, guides: hasDragEnd ? null : undefined };
  }

  const activeIds = new Set(activeChanges.map((change) => change.id));
  const hiddenIds = options.hiddenNodeIds;
  const activeDragOnly =
    Boolean(options.trustUnchangedTargets) &&
    index !== undefined &&
    hiddenIds === index.hiddenIds &&
    draggingChanges.length > 0 &&
    changes.length === draggingChanges.length &&
    draggingChanges.every((change) => index!.activeIds.has(change.id));
  if (!index || (!activeDragOnly && !isCurrentAlignmentIndex(index, nodes, activeIds, hiddenIds))) {
    index = buildAlignmentIndex(nodes, activeIds, hiddenIds);
    if (cache && !isDragEndFrame) cache.index = index;
  }

  const threshold = resolveAlignmentThreshold(options.zoom ?? 1);
  let matchX: AlignmentMatch | undefined;
  let matchY: AlignmentMatch | undefined;

  for (const change of activeChanges) {
    const nodeIndex = index.nodeIndexesById.get(change.id);
    const node = nodeIndex === undefined ? undefined : nodes[nodeIndex];
    const height = node ? nodeHeight(node) : DEFAULT_FLOW_NODE_HEIGHT;
    matchX = nearestAlignmentMatch(index.leftEdges, change.position.x, threshold, matchX);
    matchY = nearestAlignmentMatch(
      index.bottomEdges,
      change.position.y + height,
      threshold,
      matchY,
    );
  }

  if (!matchX && !matchY) {
    return { changes, guides: null };
  }

  const bestDeltaX = matchX?.delta ?? 0;
  const bestDeltaY = matchY?.delta ?? 0;
  const snappedChanges: NodeChange<AssetFlowNode>[] =
    bestDeltaX === 0 && bestDeltaY === 0
      ? changes
      : changes.map((change) => {
          if (change.type !== 'position' || !change.position || !activeIds.has(change.id)) {
            return change;
          }
          return {
            ...change,
            position: {
              x: change.position.x + bestDeltaX,
              y: change.position.y + bestDeltaY,
            },
          };
        });

  return {
    changes: snappedChanges,
    guides: isDragEndFrame
      ? null
      : { verticalX: matchX?.coordinate ?? null, horizontalY: matchY?.coordinate ?? null },
  };
}
