/**
 * MCP 新建画布卡片的落点排布。
 *
 * 画布是二维自由布局，服务端没有视口信息；如果一批 create_node 都落在同一个坐标，
 * 卡片会完全叠在一起，只剩最上面一张可见，用户必须逐个拖开。这里给新建卡片一个
 * 确定性的落点：显式坐标与已有卡片不冲突时原样保留；冲突或未给坐标时按行向右、
 * 换行向下寻找空位，保证卡片之间至少留出 `CANVAS_NODE_CARD_GAP`。
 */

import { DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE } from './canvas-node-size.js';

/** 旧节点缺少尺寸时使用的兜底尺寸。 */
export interface CanvasNodePlacementFallback {
  width?: number | undefined;
  height?: number | undefined;
}

/** 新建卡片之间的最小间距，单位为画布像素。 */
export const CANVAS_NODE_CARD_GAP = 10;

/** 自动换行前的最大列数；超过后从下一行继续，避免横向无限延伸。 */
export const CANVAS_NODE_LAYOUT_MAX_COLUMNS = 4;

/** 向下寻找空位的最大行数；画布异常拥挤时兜底返回最后一行，不无限扫描。 */
const CANVAS_NODE_LAYOUT_MAX_ROWS = 200;

/** 参与排布判断的既有卡片；尺寸缺失的旧节点按当前卡片尺寸兜底。 */
export interface CanvasNodePlacementNode {
  position: { x: number; y: number };
  width?: number | undefined;
  height?: number | undefined;
}

export interface CanvasNodePlacementInput {
  /** 调用方显式给出的落点；与已有卡片保持间距时原样保留。 */
  position?: { x: number; y: number } | undefined;
  width: number;
  height: number;
  /** 画布上已经存在的卡片，包含本批次先前新建的卡片。 */
  existing: readonly CanvasNodePlacementNode[];
  /** 省略 position 时的排布起点；一批操作应传入同一个起点，才能排成一行。 */
  origin?: { x: number; y: number } | undefined;
  gap?: number | undefined;
}

type PlacementBox = { x: number; y: number; width: number; height: number };

/** 旧节点可能没有尺寸；用当前卡片尺寸兜底，避免把缺失尺寸当成 0 宽 0 高。 */
function placementBoxSize(
  node: CanvasNodePlacementNode,
  fallbackWidth: number,
  fallbackHeight: number,
): { width: number; height: number } {
  const width = node.width;
  const height = node.height;
  return {
    width: typeof width === 'number' && Number.isFinite(width) && width > 0 ? width : fallbackWidth,
    height:
      typeof height === 'number' && Number.isFinite(height) && height > 0 ? height : fallbackHeight,
  };
}

/** 坐标不可用的卡片不参与碰撞判断，但不能因此丢掉其它卡片。 */
function toPlacementBoxes(
  nodes: readonly CanvasNodePlacementNode[],
  fallbackWidth: number,
  fallbackHeight: number,
): PlacementBox[] {
  const boxes: PlacementBox[] = [];
  for (const node of nodes) {
    const { x, y } = node.position;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const size = placementBoxSize(node, fallbackWidth, fallbackHeight);
    boxes.push({ x, y, width: size.width, height: size.height });
  }
  return boxes;
}

/**
 * 两张卡片在水平或垂直方向至少拉开 gap 才算不重叠。
 * 恰好等于 gap 时视为合格，排布结果可以稳定地正好隔 10px。
 */
function hasCardClearance(candidate: PlacementBox, other: PlacementBox, gap: number): boolean {
  return (
    candidate.x >= other.x + other.width + gap ||
    other.x >= candidate.x + candidate.width + gap ||
    candidate.y >= other.y + other.height + gap ||
    other.y >= candidate.y + candidate.height + gap
  );
}

function isPositionFree(
  boxes: readonly PlacementBox[],
  x: number,
  y: number,
  width: number,
  height: number,
  gap: number,
): boolean {
  const candidate = { x, y, width, height };
  return boxes.every((box) => hasCardClearance(candidate, box, gap));
}

/** 只接受正的有限尺寸；调用方给出 0/NaN 时退回媒体默认值，保证排布有意义。 */
function positiveDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 间距必须是有限非负数；非法调用退回默认 10px，而不是形成重叠。 */
function resolveGap(gap: number | undefined): number {
  return typeof gap === 'number' && Number.isFinite(gap) && gap >= 0 ? gap : CANVAS_NODE_CARD_GAP;
}

/**
 * 新建卡片默认落点：空画布从原点开始；已有内容时排到所有卡片下方并与最左侧对齐，
 * 让整批新卡片自成一排，而不是压住旧内容。
 *
 * @param nodes 当前画布上的卡片。
 * @param fallback 旧节点缺少尺寸时使用的兜底尺寸。
 * @param gap 卡片间距。
 */
export function defaultCanvasNodeLayoutOrigin(
  nodes: readonly CanvasNodePlacementNode[],
  fallback: CanvasNodePlacementFallback = DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE,
  gap: number = CANVAS_NODE_CARD_GAP,
): { x: number; y: number } {
  const boxes = toPlacementBoxes(
    nodes,
    positiveDimension(fallback.width ?? 0, DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE.width),
    positiveDimension(fallback.height ?? 0, DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE.height),
  );
  const first = boxes[0];
  if (!first) return { x: 0, y: 0 };
  let left = first.x;
  let bottom = first.y + first.height;
  for (const box of boxes) {
    left = Math.min(left, box.x);
    bottom = Math.max(bottom, box.y + box.height);
  }
  return { x: left, y: bottom + resolveGap(gap) };
}

/**
 * 计算一张新建卡片的落点。
 *
 * 1. 显式坐标与已有卡片保持 `gap` 时原样返回，不移动用户指定的位置；
 * 2. 否则从该坐标开始按行向右、换行向下扫描，最多 `CANVAS_NODE_LAYOUT_MAX_COLUMNS` 列；
 * 3. 没有显式坐标时从 `origin` 开始，`origin` 也缺省时取既有内容的左下方。
 *
 * @example placeCanvasNodeCard({ width: 400, height: 266, existing: [] }) // { x: 0, y: 0 }
 * @example 已有同尺寸卡片时依次得到 { x: 410, y: 0 }、{ x: 820, y: 0 }。
 */
export function placeCanvasNodeCard(input: CanvasNodePlacementInput): { x: number; y: number } {
  const width = positiveDimension(input.width, DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE.width);
  const height = positiveDimension(input.height, DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE.height);
  const gap = resolveGap(input.gap);
  const boxes = toPlacementBoxes(input.existing, width, height);
  const start =
    input.position ??
    input.origin ??
    defaultCanvasNodeLayoutOrigin(input.existing, { width, height }, gap);
  if (isPositionFree(boxes, start.x, start.y, width, height, gap))
    return { x: start.x, y: start.y };
  const stepX = width + gap;
  const stepY = height + gap;
  for (let row = 0; row < CANVAS_NODE_LAYOUT_MAX_ROWS; row += 1) {
    const y = start.y + row * stepY;
    for (let column = 0; column < CANVAS_NODE_LAYOUT_MAX_COLUMNS; column += 1) {
      const x = start.x + column * stepX;
      if (isPositionFree(boxes, x, y, width, height, gap)) return { x, y };
    }
  }
  // 画布过于拥挤时返回最后一行起点：仍可落点，由用户手动调整，不抛出合同错误。
  return { x: start.x, y: start.y + CANVAS_NODE_LAYOUT_MAX_ROWS * stepY };
}
