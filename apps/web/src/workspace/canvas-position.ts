import {
  CANVAS_NODE_EXTERNAL_HEADER_HEIGHT,
  CANVAS_NODE_VERTICAL_GAP,
  placeCanvasNodeCard,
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

/** 每侧连接点占约 33px，自动排布预留 80 个画布像素供两侧端口使用。 */
export const NEW_NODE_PLACEMENT_GAP = 80;
/** 上下卡片之间的垂直间距（含外置标题栏高度与 16px 上下视觉净距）。 */
export const NEW_NODE_VERTICAL_GAP = CANVAS_NODE_VERTICAL_GAP;

/** 新建节点抬升层级的起始基准，确保新节点压在默认层级（0）的旧节点上方。 */
export const NEW_NODE_BASE_Z_INDEX = 10;

export type PlacedNodeBox = {
  position: FlowPosition;
  width?: number;
  height?: number;
};

/** 上传优先使用当前视口内的近处空位。手机优先试上、下方，再回退到普通画布排布。 */
export function placeUploadedCanvasNode({
  dimensions,
  existing,
  viewport,
  fallback,
  verticalFirst,
  dropPosition,
}: {
  dimensions: { width: number; height: number };
  existing: readonly PlacedNodeBox[];
  viewport?: CanvasViewportBounds;
  fallback: FlowPosition;
  verticalFirst: boolean;
  dropPosition?: FlowPosition;
}): FlowPosition {
  const { width, height } = dimensions;
  if (!viewport || dropPosition)
    return placeCanvasNodeCard({
      width,
      height,
      existing,
      origin: dropPosition ?? fallback,
      gap: NEW_NODE_PLACEMENT_GAP,
    });

  const left = viewport.left;
  const right = left + viewport.width - width;
  const top = viewport.top + CANVAS_NODE_EXTERNAL_HEADER_HEIGHT;
  const bottom = viewport.top + viewport.height - height;
  const center = {
    x: left + (viewport.width - width) / 2,
    y: viewport.top + (viewport.height - height) / 2,
  };
  const stepX = width + NEW_NODE_PLACEMENT_GAP;
  const stepY = height + CANVAS_NODE_VERTICAL_GAP;
  // 中心两侧都放不下第二张时，略偏向一侧，留出完整的行或列。
  const fitsTwoColumns = right - left >= stepX;
  const useTwoRows = bottom - top >= stepY && (verticalFirst || !fitsTwoColumns);
  const centerX = fitsTwoColumns && !useTwoRows ? Math.min(center.x, right - stepX) : center.x;
  const centerY = useTwoRows ? Math.min(center.y, bottom - stepY) : center.y;
  const clampX = (x: number) => (left <= right ? Math.max(left, Math.min(x, right)) : center.x);
  const clampY = (y: number) => (top <= bottom ? Math.max(top, Math.min(y, bottom)) : center.y);
  const anchor = { x: clampX(centerX), y: clampY(centerY) };
  const occupied = existing.map((node) => ({
    position: node.position,
    width: node.width ?? DEFAULT_FLOW_NODE_WIDTH,
    height: node.height ?? DEFAULT_FLOW_NODE_HEIGHT,
  }));
  const nearby = occupied.filter(
    ({ position, width: cardWidth, height: cardHeight }) =>
      position.x + cardWidth >= left - NEW_NODE_PLACEMENT_GAP &&
      position.x <= right + width + NEW_NODE_PLACEMENT_GAP &&
      position.y + cardHeight >= top - CANVAS_NODE_VERTICAL_GAP &&
      position.y <= bottom + height + CANVAS_NODE_VERTICAL_GAP,
  );
  const rows = [clampY(anchor.y - stepY), clampY(anchor.y + stepY)];
  const columns = [clampX(anchor.x + stepX), clampX(anchor.x - stepX)];
  const vertical = [
    ...rows.map((y) => ({ x: anchor.x, y })),
    ...nearby.flatMap((card) => [
      { x: anchor.x, y: card.position.y - height - CANVAS_NODE_VERTICAL_GAP },
      { x: anchor.x, y: card.position.y + card.height + CANVAS_NODE_VERTICAL_GAP },
    ]),
  ];
  const horizontal = [
    { x: columns[0], y: anchor.y },
    ...nearby.map((card) => ({
      x: card.position.x + card.width + NEW_NODE_PLACEMENT_GAP,
      y: anchor.y,
    })),
    { x: columns[1], y: anchor.y },
    ...nearby.map((card) => ({ x: card.position.x - width - NEW_NODE_PLACEMENT_GAP, y: anchor.y })),
  ];
  const candidates = [
    anchor,
    ...(verticalFirst ? [...vertical, ...horizontal] : [...horizontal, ...vertical]),
    ...rows.flatMap((y) => columns.map((x) => ({ x, y }))),
  ];
  let visible: FlowPosition | undefined;
  let bestArea = 0;
  for (const position of candidates) {
    const { x, y } = position;
    const visibleWidth = Math.min(x + width, right + width) - Math.max(x, left);
    const visibleHeight = Math.min(y + height, bottom + height) - Math.max(y, top);
    if (visibleWidth <= 0 || visibleHeight <= 0) continue;
    const area = visibleWidth * visibleHeight;
    if (area <= bestArea) continue;
    if (
      occupied.some(
        (card) =>
          x < card.position.x + card.width + NEW_NODE_PLACEMENT_GAP &&
          card.position.x < x + width + NEW_NODE_PLACEMENT_GAP &&
          y < card.position.y + card.height + CANVAS_NODE_VERTICAL_GAP &&
          card.position.y < y + height + CANVAS_NODE_VERTICAL_GAP,
      )
    )
      continue;
    if (x >= left && x <= right && y >= top && y <= bottom) return position;
    visible = position;
    bestArea = area;
  }
  const origin = verticalFirst ? { x: center.x, y: anchor.y + stepY } : center;
  return (
    visible ??
    placeCanvasNodeCard({ width, height, existing: occupied, origin, gap: NEW_NODE_PLACEMENT_GAP })
  );
}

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
  gap?: number,
): FlowPosition {
  const horizontalGap = gap ?? NEW_NODE_PLACEMENT_GAP;
  const [placed] = placeCanvasNodesNearSources({
    sources: [source],
    cards: [dimensions],
    existing,
    horizontalGap,
    clearanceGap: gap === undefined ? NEW_NODE_PLACEMENT_GAP : undefined,
    verticalGap: NEW_NODE_VERTICAL_GAP,
  });
  return (
    placed ?? {
      x: source.position.x + (source.width ?? dimensions.width) + horizontalGap,
      y: source.position.y,
    }
  );
}
