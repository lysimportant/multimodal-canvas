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
  const candidates = [node.height, node.measured?.height];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return DEFAULT_FLOW_NODE_HEIGHT;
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

/**
 * 在 React Flow 的 `onNodesChange` 帧中检测拖拽节点与其它可见节点的左边缘 x、底边缘 y 对齐：
 * 差值落在阈值内时轻微吸附到目标节点的精确左边缘或底边缘，并返回全屏虚线坐标。
 */
export function applyAlignmentSnapToChanges(
  changes: NodeChange<AssetFlowNode>[],
  nodes: readonly AssetFlowNode[],
  options: { zoom?: number; hiddenNodeIds?: ReadonlySet<string> } = {},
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

  if (activeChanges.length === 0) {
    return { changes, guides: hasDragEnd ? null : undefined };
  }

  const activeIds = new Set(activeChanges.map((change) => change.id));
  const hiddenIds = options.hiddenNodeIds;
  const nodesById = new Map<string, AssetFlowNode>();
  const targets: Array<{ x: number; bottomY: number }> = [];
  for (const node of nodes) {
    nodesById.set(node.id, node);
    if (activeIds.has(node.id)) continue;
    if (node.hidden || hiddenIds?.has(node.id)) continue;
    if (!Number.isFinite(node.position.x) || !Number.isFinite(node.position.y)) continue;
    targets.push({ x: node.position.x, bottomY: node.position.y + nodeHeight(node) });
  }

  if (targets.length === 0) {
    return { changes, guides: null };
  }

  const threshold = resolveAlignmentThreshold(options.zoom ?? 1);
  let bestDistanceX = Number.POSITIVE_INFINITY;
  let bestDeltaX = 0;
  let verticalX: number | null = null;

  let bestDistanceY = Number.POSITIVE_INFINITY;
  let bestDeltaY = 0;
  let horizontalY: number | null = null;

  for (const change of activeChanges) {
    const rawX = change.position.x;
    const rawY = change.position.y;
    const node = nodesById.get(change.id);
    const height = node ? nodeHeight(node) : DEFAULT_FLOW_NODE_HEIGHT;
    const rawBottomY = rawY + height;

    for (const target of targets) {
      if (Number.isFinite(rawX)) {
        const distX = Math.abs(target.x - rawX);
        if (distX <= threshold && distX < bestDistanceX) {
          bestDistanceX = distX;
          bestDeltaX = target.x - rawX;
          verticalX = target.x;
        }
      }
      if (Number.isFinite(rawBottomY)) {
        const distY = Math.abs(target.bottomY - rawBottomY);
        if (distY <= threshold && distY < bestDistanceY) {
          bestDistanceY = distY;
          bestDeltaY = target.bottomY - rawBottomY;
          horizontalY = target.bottomY;
        }
      }
    }
  }

  if (verticalX === null && horizontalY === null) {
    return { changes, guides: null };
  }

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
    guides: isDragEndFrame ? null : { verticalX, horizontalY },
  };
}
