import { CANVAS_NODE_EXTERNAL_HEADER_HEIGHT } from '@multimodal-canvas/domain';
import type { NodeChange } from '@xyflow/react';

import { DEFAULT_FLOW_NODE_HEIGHT, type AssetFlowNode } from '../canvas-utils';

/** 左侧对齐吸附的屏幕像素阈值；结合缩放换算为画布像素，保证放大缩小时手感一致。 */
export const LEFT_ALIGNMENT_SNAP_SCREEN_PX = 6;
/** 画布坐标下允许的最小与最大吸附阈值，避免极端缩放时过松或过紧。 */
export const LEFT_ALIGNMENT_SNAP_MIN_FLOW_PX = 4;
export const LEFT_ALIGNMENT_SNAP_MAX_FLOW_PX = 14;
/** 虚线在对齐节点最上/最下边缘之外多延伸的长度，单位为画布像素。 */
export const LEFT_ALIGNMENT_GUIDE_OVERHANG = 24;

/** 判定两个节点左边缘已经对齐的浮点容差。 */
const ALIGNED_X_EPSILON = 0.5;

/** 左侧 x 对齐虚线在画布坐标系中的几何描述。 */
export type LeftAlignmentGuide = {
  /** 对齐的左边缘 x 坐标（画布像素）。 */
  x: number;
  /** 虚线上端 y 坐标（画布像素，已包含节点外置标题栏高度与延伸量）。 */
  startY: number;
  /** 虚线下端 y 坐标（画布像素，已包含延伸量）。 */
  endY: number;
};

/** 计算当前缩放倍率下的左边缘吸附阈值（画布像素）。 */
export function resolveLeftAlignmentThreshold(zoom: number): number {
  if (!Number.isFinite(zoom) || zoom <= 0) return LEFT_ALIGNMENT_SNAP_SCREEN_PX;
  const raw = LEFT_ALIGNMENT_SNAP_SCREEN_PX / zoom;
  return Math.min(LEFT_ALIGNMENT_SNAP_MAX_FLOW_PX, Math.max(LEFT_ALIGNMENT_SNAP_MIN_FLOW_PX, raw));
}

function nodeHeight(node: AssetFlowNode): number {
  const candidates = [node.height, node.measured?.height];
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return DEFAULT_FLOW_NODE_HEIGHT;
}

export function sameLeftAlignmentGuide(
  left: LeftAlignmentGuide | null,
  right: LeftAlignmentGuide | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    Math.abs(left.x - right.x) < 0.01 &&
    Math.abs(left.startY - right.startY) < 0.01 &&
    Math.abs(left.endY - right.endY) < 0.01
  );
}

/** 独立于 WorkflowCanvas 状态的外部订阅源，确保拖动对齐虚线更新不触发画布整树重渲染。 */
export type LeftAlignmentGuideStore = {
  getSnapshot: () => LeftAlignmentGuide | null;
  subscribe: (listener: () => void) => () => void;
  set: (next: LeftAlignmentGuide | null) => void;
};

export function createLeftAlignmentGuideStore(): LeftAlignmentGuideStore {
  let current: LeftAlignmentGuide | null = null;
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
      if (sameLeftAlignmentGuide(current, next)) return;
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

export type LeftAlignmentSnapResult = {
  /** 应用左边缘轻微吸附后的变更数组；未命中吸附时原样复用输入引用。 */
  changes: NodeChange<AssetFlowNode>[];
  /**
   * 左侧对齐虚线状态：
   * - `LeftAlignmentGuide`：本次拖动帧命中左边缘对齐，显示虚线；
   * - `null`：拖动中未命中或拖动已结束，隐藏虚线；
   * - `undefined`：本批变更不含位置拖动，保持当前状态不变。
   */
  guide: LeftAlignmentGuide | null | undefined;
};

/**
 * 在 React Flow 的 `onNodesChange` 帧中检测拖拽节点与其它可见节点的左边缘 x 对齐：
 * 差值落在阈值内时轻微吸附到目标节点的精确 x，并返回覆盖所有对齐节点的纵向虚线几何。
 */
export function applyLeftAlignmentSnapToChanges(
  changes: NodeChange<AssetFlowNode>[],
  nodes: readonly AssetFlowNode[],
  options: { zoom?: number; hiddenNodeIds?: ReadonlySet<string> } = {},
): LeftAlignmentSnapResult {
  type DraggingPositionChange = Extract<NodeChange<AssetFlowNode>, { type: 'position' }> & {
    dragging: true;
    position: { x: number; y: number };
  };

  const draggingChanges: DraggingPositionChange[] = [];
  let hasDragEnd = false;
  for (const change of changes) {
    if (change.type !== 'position') continue;
    if (change.dragging && change.position) {
      draggingChanges.push(change as DraggingPositionChange);
    } else if (change.dragging === false) {
      hasDragEnd = true;
    }
  }

  if (draggingChanges.length === 0) {
    return { changes, guide: hasDragEnd ? null : undefined };
  }

  const draggingIds = new Set(draggingChanges.map((change) => change.id));
  const hiddenIds = options.hiddenNodeIds;
  const nodesById = new Map<string, AssetFlowNode>();
  const targets: AssetFlowNode[] = [];
  for (const node of nodes) {
    nodesById.set(node.id, node);
    if (draggingIds.has(node.id)) continue;
    if (node.hidden || hiddenIds?.has(node.id)) continue;
    if (!Number.isFinite(node.position.x) || !Number.isFinite(node.position.y)) continue;
    targets.push(node);
  }

  if (targets.length === 0) {
    return { changes, guide: null };
  }

  const threshold = resolveLeftAlignmentThreshold(options.zoom ?? 1);
  let bestDistance = Number.POSITIVE_INFINITY;
  let bestDeltaX = 0;
  let bestAlignedX: number | undefined;

  for (const change of draggingChanges) {
    const rawX = change.position.x;
    if (!Number.isFinite(rawX)) continue;
    for (const target of targets) {
      const distance = Math.abs(target.position.x - rawX);
      if (distance <= threshold && distance < bestDistance) {
        bestDistance = distance;
        bestDeltaX = target.position.x - rawX;
        bestAlignedX = target.position.x;
      }
    }
  }

  if (bestAlignedX === undefined) {
    return { changes, guide: null };
  }

  const snappedChanges: NodeChange<AssetFlowNode>[] =
    bestDeltaX === 0
      ? changes
      : changes.map((change) => {
          if (change.type !== 'position' || !change.dragging || !change.position) return change;
          return {
            ...change,
            position: {
              x: change.position.x + bestDeltaX,
              y: change.position.y,
            },
          };
        });

  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const target of targets) {
    if (Math.abs(target.position.x - bestAlignedX) > ALIGNED_X_EPSILON) continue;
    minY = Math.min(minY, target.position.y);
    maxY = Math.max(maxY, target.position.y + nodeHeight(target));
  }
  for (const change of draggingChanges) {
    const snappedX = change.position.x + bestDeltaX;
    if (Math.abs(snappedX - bestAlignedX) > ALIGNED_X_EPSILON) continue;
    const node = nodesById.get(change.id);
    const height = node ? nodeHeight(node) : DEFAULT_FLOW_NODE_HEIGHT;
    minY = Math.min(minY, change.position.y);
    maxY = Math.max(maxY, change.position.y + height);
  }

  if (!Number.isFinite(minY) || !Number.isFinite(maxY)) {
    return { changes: snappedChanges, guide: null };
  }

  return {
    changes: snappedChanges,
    guide: {
      x: bestAlignedX,
      startY: minY - CANVAS_NODE_EXTERNAL_HEADER_HEIGHT - LEFT_ALIGNMENT_GUIDE_OVERHANG,
      endY: maxY + LEFT_ALIGNMENT_GUIDE_OVERHANG,
    },
  };
}
