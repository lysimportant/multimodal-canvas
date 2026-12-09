/**
 * 画布新建卡片的落点排布（供 MCP 与前端共用）。
 *
 * 画布是二维自由布局，服务端没有视口信息；如果一批 create_node 都落在同一个坐标，
 * 卡片会完全叠在一起。这里提供两套确定性落点：
 * 1. 有源节点时采用思维导图式就近排布：1 对 1 正对源节点右侧，1 对 N（如 1 对 3）
 *    在源节点右侧上下对称展开（第 1 个在上、第 2 个正对源节点、第 3 个在下）；
 *    若附近槽位全被占满，不把节点踢远，而是在源节点附近轻微错位叠加（配合前端提高新节点层级）。
 * 2. 无源节点时按行向右、换行向下寻找空位。
 *
 * 垂直间距显式计入卡片外置标题/操作栏高度（`CANVAS_NODE_EXTERNAL_HEADER_HEIGHT`）与
 * 上下视觉净边距（`CANVAS_NODE_VERTICAL_CLEARANCE`），避免下方节点标题栏压住上方卡片底边。
 */

import { DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE } from './canvas-node-size.js';

/** 旧节点缺少尺寸时使用的兜底尺寸。 */
export interface CanvasNodePlacementFallback {
  width?: number | undefined;
  height?: number | undefined;
}

/** 卡片水平方向的最小净距，单位为画布像素。 */
export const CANVAS_NODE_CARD_GAP = 16;

/** 节点顶部外置标题栏与右上角操作栏占用的上方空间（CSS top: -23px / -26px，预留 28px）。 */
export const CANVAS_NODE_EXTERNAL_HEADER_HEIGHT = 28;

/** 上下两张卡片之间的视觉净边距（上方卡片底边到下方卡片外置顶栏顶部），单位为画布像素。 */
export const CANVAS_NODE_VERTICAL_CLEARANCE = 16;

/**
 * 卡片矩形框之间的最小垂直间距（外置顶栏高度 + 上下净边距 = 44px）。
 * 保证上下排列的节点包含标题栏在内仍有 16px 的清晰留白，不会叠在一起。
 */
export const CANVAS_NODE_VERTICAL_GAP =
  CANVAS_NODE_EXTERNAL_HEADER_HEIGHT + CANVAS_NODE_VERTICAL_CLEARANCE;

/** 思维导图模式下子节点与源节点右边缘的水平间距，贴近源节点并留出连线可视空间。 */
export const CANVAS_NODE_MINDMAP_HORIZONTAL_GAP = 40;

/** 附近槽位均被占满时，就近错位叠加的 X/Y 偏移步长，单位为画布像素。 */
export const CANVAS_NODE_STACK_OFFSET_X = 24;
export const CANVAS_NODE_STACK_OFFSET_Y = 24;

/** 判定两张卡片“几乎完全重合”的坐标阈值；小于此值视为需要错位偏移。 */
const EXACT_OVERLAP_EPSILON = 18;

/** 单节点思维导图展开时，在源节点右侧上下最多探测的偏移档位（0、-1、+1、-2、+2）。 */
const MINDMAP_SINGLE_SLOT_OFFSETS = [0, -1, 1, -2, 2] as const;

/** 错位叠加时最多尝试的偏移步数，防止极端拥挤画布无限循环。 */
const MAX_STACK_OFFSET_STEPS = 24;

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
  /** 水平最小间距，默认 `CANVAS_NODE_CARD_GAP`。 */
  gap?: number | undefined;
  /** 垂直最小间距，默认 `CANVAS_NODE_VERTICAL_GAP`（含外置顶栏与上下净边距）。 */
  verticalGap?: number | undefined;
}

export interface CanvasNodeMindMapPlacementInput {
  /** 关联的一个或多个源节点。 */
  sources: readonly CanvasNodePlacementNode[];
  /** 待排布的一个或多个新卡片尺寸（按分支顺序排列）。 */
  cards: readonly { width: number; height: number }[];
  /** 画布上已有的全部节点（可以包含源节点自身）。 */
  existing: readonly CanvasNodePlacementNode[];
  /** 源节点右边缘到子节点的水平间距，默认 `CANVAS_NODE_MINDMAP_HORIZONTAL_GAP`。 */
  horizontalGap?: number | undefined;
  /** 子节点之间及防重叠检查使用的垂直间距，默认 `CANVAS_NODE_VERTICAL_GAP`。 */
  verticalGap?: number | undefined;
  /** 碰撞检查使用的水平净距，默认 `CANVAS_NODE_CARD_GAP`。 */
  clearanceGap?: number | undefined;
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
 * 两张卡片在水平方向至少拉开 horizontalGap、或在垂直方向至少拉开 verticalGap 才算不重叠。
 * 垂直间距默认包含外置标题栏高度与净边距，避免下方标题栏压住上方卡片底部。
 */
function hasCardClearance(
  candidate: PlacementBox,
  other: PlacementBox,
  horizontalGap: number,
  verticalGap: number,
): boolean {
  return (
    candidate.x >= other.x + other.width + horizontalGap ||
    other.x >= candidate.x + candidate.width + horizontalGap ||
    candidate.y >= other.y + other.height + verticalGap ||
    other.y >= candidate.y + candidate.height + verticalGap
  );
}

function isPositionFree(
  boxes: readonly PlacementBox[],
  x: number,
  y: number,
  width: number,
  height: number,
  horizontalGap: number,
  verticalGap: number,
): boolean {
  const candidate = { x, y, width, height };
  return boxes.every((box) => hasCardClearance(candidate, box, horizontalGap, verticalGap));
}

function isNearlyCoincident(x: number, y: number, boxes: readonly PlacementBox[]): boolean {
  return boxes.some(
    (box) =>
      Math.abs(box.x - x) < EXACT_OVERLAP_EPSILON && Math.abs(box.y - y) < EXACT_OVERLAP_EPSILON,
  );
}

/** 只接受正的有限尺寸；调用方给出 0/NaN 时退回媒体默认值，保证排布有意义。 */
function positiveDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 间距必须是有限非负数；非法调用退回默认值，而不是形成重叠。 */
function resolveGap(gap: number | undefined, fallback: number): number {
  return typeof gap === 'number' && Number.isFinite(gap) && gap >= 0 ? gap : fallback;
}

/**
 * 无源节点时的新建卡片默认落点：空画布从原点开始；已有内容时排到所有卡片下方并与最左侧对齐，
 * 垂直间距默认包含外置顶栏与上下净边距，不压住旧卡片底边。
 */
export function defaultCanvasNodeLayoutOrigin(
  nodes: readonly CanvasNodePlacementNode[],
  fallback: CanvasNodePlacementFallback = DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE,
  verticalGap: number = CANVAS_NODE_VERTICAL_GAP,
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
  return { x: left, y: bottom + resolveGap(verticalGap, CANVAS_NODE_VERTICAL_GAP) };
}

/**
 * 思维导图式就近排布：把一个或多个新建子节点放在源节点右侧附近。
 *
 * - 批量 1 对 N（如 1 对 3）：纵向按 `verticalGap`（含外置顶栏与上下净边距）排成一列，
 *   整体垂直居中对齐源节点中心（1 对 3 时：第 1 个在上、第 2 个正对源节点、第 3 个在下）。
 *   若目标区域与已有节点完全重合，则整批就近轻微错位叠加，不踢到远处，且同批节点仍保持清晰上下边距。
 * - 单节点 1 对 1：优先在源节点右侧近处思维导图槽位（正对 → 上 → 下 → 上2 → 下2）找空位；
 *   若近处槽位全被占满，则返回正对位置并做轻微错位叠加（配合前端抬高新节点层级避免遮挡）。
 */
export function placeCanvasNodesNearSources(
  input: CanvasNodeMindMapPlacementInput,
): Array<{ x: number; y: number }> {
  if (input.cards.length === 0) return [];
  const horizontalGap = resolveGap(input.horizontalGap, CANVAS_NODE_MINDMAP_HORIZONTAL_GAP);
  const verticalGap = resolveGap(input.verticalGap, CANVAS_NODE_VERTICAL_GAP);
  const clearanceGap = resolveGap(input.clearanceGap, CANVAS_NODE_CARD_GAP);
  const cards = input.cards.map((card) => ({
    width: positiveDimension(card.width, DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE.width),
    height: positiveDimension(card.height, DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE.height),
  }));
  const fallbackWidth = cards[0]!.width;
  const fallbackHeight = cards[0]!.height;
  const sourceBoxes = toPlacementBoxes(input.sources, fallbackWidth, fallbackHeight);
  const existingBoxes = toPlacementBoxes(input.existing, fallbackWidth, fallbackHeight);

  if (sourceBoxes.length === 0) {
    const origin = defaultCanvasNodeLayoutOrigin(input.existing, cards[0], verticalGap);
    const placedBoxes = [...existingBoxes];
    return cards.map((card) => {
      const pos = placeCanvasNodeCard({
        width: card.width,
        height: card.height,
        existing: placedBoxes.map((b) => ({
          position: { x: b.x, y: b.y },
          width: b.width,
          height: b.height,
        })),
        origin,
        gap: clearanceGap,
        verticalGap,
      });
      placedBoxes.push({ x: pos.x, y: pos.y, width: card.width, height: card.height });
      return pos;
    });
  }

  let anchorRight = sourceBoxes[0]!.x + sourceBoxes[0]!.width;
  let anchorTop = sourceBoxes[0]!.y;
  let anchorBottom = sourceBoxes[0]!.y + sourceBoxes[0]!.height;
  for (const box of sourceBoxes) {
    anchorRight = Math.max(anchorRight, box.x + box.width);
    anchorTop = Math.min(anchorTop, box.y);
    anchorBottom = Math.max(anchorBottom, box.y + box.height);
  }
  const anchorCenterY = (anchorTop + anchorBottom) / 2;
  const baseX = Math.round(anchorRight + horizontalGap);

  if (cards.length === 1) {
    const card = cards[0]!;
    const centerY = Math.round(anchorCenterY - card.height / 2);
    const stepY = card.height + verticalGap;
    for (const slotOffset of MINDMAP_SINGLE_SLOT_OFFSETS) {
      const candidateY = centerY + slotOffset * stepY;
      if (
        isPositionFree(
          existingBoxes,
          baseX,
          candidateY,
          card.width,
          card.height,
          clearanceGap,
          verticalGap,
        )
      ) {
        return [{ x: baseX, y: candidateY }];
      }
    }
    // 近处思维导图槽位均已占用：不踢到远处，直接在正对位置附近轻微错位叠加。
    for (let step = 1; step <= MAX_STACK_OFFSET_STEPS; step += 1) {
      const stackedX = baseX + step * CANVAS_NODE_STACK_OFFSET_X;
      const stackedY = centerY + step * CANVAS_NODE_STACK_OFFSET_Y;
      if (!isNearlyCoincident(stackedX, stackedY, existingBoxes)) {
        return [{ x: stackedX, y: stackedY }];
      }
    }
    return [{ x: baseX + CANVAS_NODE_STACK_OFFSET_X, y: centerY + CANVAS_NODE_STACK_OFFSET_Y }];
  }

  const totalHeight =
    cards.reduce((sum, card) => sum + card.height, 0) + (cards.length - 1) * verticalGap;
  let cursorY = Math.round(anchorCenterY - totalHeight / 2);
  const idealPositions = cards.map((card) => {
    const pos = { x: baseX, y: cursorY };
    cursorY += card.height + verticalGap;
    return pos;
  });

  const allFree = idealPositions.every((pos, index) =>
    isPositionFree(
      existingBoxes,
      pos.x,
      pos.y,
      cards[index]!.width,
      cards[index]!.height,
      clearanceGap,
      verticalGap,
    ),
  );
  if (allFree) return idealPositions;

  // 有既有节点占住部分位置时，整批在源节点附近保持思维导图队形并做轻微错位叠加，避免完全重合。
  for (let step = 0; step <= MAX_STACK_OFFSET_STEPS; step += 1) {
    const dx = step * CANVAS_NODE_STACK_OFFSET_X;
    const dy = step * CANVAS_NODE_STACK_OFFSET_Y;
    const shifted = idealPositions.map((pos) => ({ x: pos.x + dx, y: pos.y + dy }));
    if (shifted.every((pos) => !isNearlyCoincident(pos.x, pos.y, existingBoxes))) {
      return shifted;
    }
  }
  return idealPositions.map((pos) => ({
    x: pos.x + CANVAS_NODE_STACK_OFFSET_X,
    y: pos.y + CANVAS_NODE_STACK_OFFSET_Y,
  }));
}

/**
 * 计算一张无源新建卡片的落点。
 *
 * 1. 显式坐标与已有卡片保持水平 `gap` 与垂直 `verticalGap` 时原样返回，不移动用户指定的位置；
 * 2. 否则从该坐标开始按行向右、换行向下扫描，最多 `CANVAS_NODE_LAYOUT_MAX_COLUMNS` 列；
 * 3. 没有显式坐标时从 `origin` 开始，`origin` 也缺省时取既有内容的左下方。
 */
export function placeCanvasNodeCard(input: CanvasNodePlacementInput): { x: number; y: number } {
  const width = positiveDimension(input.width, DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE.width);
  const height = positiveDimension(input.height, DEFAULT_IMAGE_VIDEO_NODE_CARD_SIZE.height);
  const horizontalGap = resolveGap(input.gap, CANVAS_NODE_CARD_GAP);
  const verticalGap = resolveGap(input.verticalGap, CANVAS_NODE_VERTICAL_GAP);
  const boxes = toPlacementBoxes(input.existing, width, height);
  const start =
    input.position ??
    input.origin ??
    defaultCanvasNodeLayoutOrigin(input.existing, { width, height }, verticalGap);
  if (isPositionFree(boxes, start.x, start.y, width, height, horizontalGap, verticalGap))
    return { x: start.x, y: start.y };
  const stepX = width + horizontalGap;
  const stepY = height + verticalGap;
  for (let row = 0; row < CANVAS_NODE_LAYOUT_MAX_ROWS; row += 1) {
    const y = start.y + row * stepY;
    for (let column = 0; column < CANVAS_NODE_LAYOUT_MAX_COLUMNS; column += 1) {
      const x = start.x + column * stepX;
      if (isPositionFree(boxes, x, y, width, height, horizontalGap, verticalGap)) return { x, y };
    }
  }
  // 画布过于拥挤时返回最后一行起点：仍可落点，由用户手动调整，不抛出合同错误。
  return { x: start.x, y: start.y + CANVAS_NODE_LAYOUT_MAX_ROWS * stepY };
}
