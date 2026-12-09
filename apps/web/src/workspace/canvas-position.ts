import {
  CANVAS_NODE_MINDMAP_HORIZONTAL_GAP,
  CANVAS_NODE_VERTICAL_GAP,
  placeCanvasNodesNearSources,
} from '@multimodal-canvas/domain';
import { DEFAULT_FLOW_NODE_WIDTH, DEFAULT_FLOW_NODE_HEIGHT } from '../canvas-utils';

export type CanvasViewportBounds = {
  left: number;
  top: number;
  width: number;
  height: number;
};

export type FlowPosition = { x: number; y: number };
export type ScreenToFlowPosition = (position: FlowPosition) => FlowPosition;

/** 创建位置与节点实际默认尺寸共用常量，保持几何中心一致。 */
export const DEFAULT_NODE_FLOW_WIDTH = DEFAULT_FLOW_NODE_WIDTH;
/** 创建位置计算使用的默认高度，单位为画布像素。 */
export const DEFAULT_NODE_FLOW_HEIGHT = DEFAULT_FLOW_NODE_HEIGHT;

export function getCenteredCanvasNodePosition(
  bounds: CanvasViewportBounds,
  screenToFlowPosition: ScreenToFlowPosition,
  dimensions = { width: DEFAULT_NODE_FLOW_WIDTH, height: DEFAULT_NODE_FLOW_HEIGHT },
): FlowPosition | undefined {
  if (bounds.width <= 0 || bounds.height <= 0) return undefined;

  const center = screenToFlowPosition({
    x: bounds.left + bounds.width / 2,
    y: bounds.top + bounds.height / 2,
  });

  return {
    x: center.x - dimensions.width / 2,
    y: center.y - dimensions.height / 2,
  };
}

/**
 * 胶囊创建的节点水平居中、顶部留出操作栏，下方为参数编辑器保留空间。
 * @param bounds 画布的屏幕边界，单位为 CSS 像素。
 * @param screenToFlowPosition 将屏幕坐标转换为当前缩放下的画布坐标。
 * @param dimensions 新节点的画布尺寸；不改变节点本身大小。
 * @returns 节点左上角；画布不可见时返回 undefined。
 */
export function getToolbarCanvasNodePosition(
  bounds: CanvasViewportBounds,
  screenToFlowPosition: ScreenToFlowPosition,
  dimensions = { width: DEFAULT_NODE_FLOW_WIDTH, height: DEFAULT_NODE_FLOW_HEIGHT },
): FlowPosition | undefined {
  if (bounds.width <= 0 || bounds.height <= 0) return undefined;
  const topInset = Math.min(96, Math.max(64, bounds.height * 0.1));
  const anchor = screenToFlowPosition({
    x: bounds.left + bounds.width / 2,
    y: bounds.top + Math.min(topInset, bounds.height / 4),
  });
  return { x: anchor.x - dimensions.width / 2, y: anchor.y };
}

/** 新节点与源节点右边缘的水平间距，单位为画布像素（与思维导图就近排布一致）。 */
export const NEW_NODE_PLACEMENT_GAP = CANVAS_NODE_MINDMAP_HORIZONTAL_GAP;
/** 上下卡片之间的垂直间距（含外置标题栏高度与 16px 上下视觉净距）。 */
export const NEW_NODE_VERTICAL_GAP = CANVAS_NODE_VERTICAL_GAP;

/** 新建节点抬升层级的起始基准，确保新节点压在默认层级（0）的旧节点上方。 */
export const NEW_NODE_BASE_Z_INDEX = 10;

export type PlacedNodeBox = {
  position: FlowPosition;
  width?: number;
  height?: number;
};

/**
 * 计算下一批新建节点应分配的起始 zIndex（严格高于现有全部节点）。
 * 不写入持久化文档，仅控制 React Flow 节点层内的堆叠优先级。
 */
export function getNextElevatedNodeZIndex(
  existing: readonly { zIndex?: number | undefined }[],
): number {
  let highest = NEW_NODE_BASE_Z_INDEX - 1;
  for (const node of existing) {
    if (typeof node.zIndex === 'number' && Number.isFinite(node.zIndex)) {
      highest = Math.max(highest, node.zIndex);
    }
  }
  return highest + 1;
}

/**
 * 为源节点右侧的新建/编辑/分叉节点计算就近落点：
 * - 优先像思维导图一样在源节点右侧近处槽位（正对 → 上 → 下 → 上2 → 下2）展开，
 *   上下保持含外置顶栏与 16px 视觉净距的间距，避免标题栏压住上方卡片；
 * - 若近处槽位全被占满，不把节点推到远处，而是在源节点右侧正对位置轻微错位叠加
 *   （配合更高 zIndex 保证不被旧节点遮挡）。
 */
export function getNodePlacementRightOf(
  source: { position: FlowPosition; width?: number; height?: number },
  existing: readonly PlacedNodeBox[],
  dimensions: { width: number; height: number },
  gap: number = NEW_NODE_PLACEMENT_GAP,
): FlowPosition {
  const [placed] = placeCanvasNodesNearSources({
    sources: [source],
    cards: [dimensions],
    existing,
    horizontalGap: gap,
    verticalGap: NEW_NODE_VERTICAL_GAP,
  });
  return (
    placed ?? {
      x: source.position.x + (source.width ?? dimensions.width) + gap,
      y: source.position.y,
    }
  );
}
