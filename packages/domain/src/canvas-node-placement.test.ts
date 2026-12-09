import { describe, expect, it } from 'vitest';

import {
  CANVAS_NODE_CARD_GAP,
  CANVAS_NODE_EXTERNAL_HEADER_HEIGHT,
  CANVAS_NODE_MINDMAP_HORIZONTAL_GAP,
  CANVAS_NODE_STACK_OFFSET_X,
  CANVAS_NODE_STACK_OFFSET_Y,
  CANVAS_NODE_VERTICAL_CLEARANCE,
  CANVAS_NODE_VERTICAL_GAP,
  defaultCanvasNodeLayoutOrigin,
  placeCanvasNodeCard,
  placeCanvasNodesNearSources,
  type CanvasNodePlacementNode,
} from './canvas-node-placement.js';

const card = (x: number, y: number, width = 400, height = 266): CanvasNodePlacementNode => ({
  position: { x, y },
  width,
  height,
});

/** 依次为新卡片选点并累加到已有卡片，模拟一批无源 create_node。 */
function placeSequentially(count: number, width = 400, height = 266) {
  const existing: CanvasNodePlacementNode[] = [];
  const positions: Array<{ x: number; y: number }> = [];
  const origin = defaultCanvasNodeLayoutOrigin(existing, { width, height });
  for (let index = 0; index < count; index += 1) {
    const position = placeCanvasNodeCard({ width, height, existing, origin });
    positions.push(position);
    existing.push({ position, width, height });
  }
  return positions;
}

describe('新建卡片落点排布', () => {
  it('空画布从原点开始，同批卡片向右排开且水平间距为 16px', () => {
    expect(CANVAS_NODE_CARD_GAP).toBe(16);
    expect(CANVAS_NODE_VERTICAL_GAP).toBe(
      CANVAS_NODE_EXTERNAL_HEADER_HEIGHT + CANVAS_NODE_VERTICAL_CLEARANCE,
    );
    expect(CANVAS_NODE_VERTICAL_GAP).toBe(44);
    expect(placeSequentially(1)).toEqual([{ x: 0, y: 0 }]);
    expect(placeSequentially(3)).toEqual([
      { x: 0, y: 0 },
      { x: 416, y: 0 },
      { x: 832, y: 0 },
    ]);
  });

  it('一行排满后换到下一行，垂直间距计入外置顶栏与 16px 上下净边距', () => {
    const positions = placeSequentially(5);
    expect(positions.slice(0, 4)).toEqual([
      { x: 0, y: 0 },
      { x: 416, y: 0 },
      { x: 832, y: 0 },
      { x: 1248, y: 0 },
    ]);
    expect(positions[4]).toEqual({ x: 0, y: 266 + CANVAS_NODE_VERTICAL_GAP });
  });

  it('默认落点排在既有内容下方并与最左卡片对齐，不压住旧卡片底边', () => {
    expect(defaultCanvasNodeLayoutOrigin([])).toEqual({ x: 0, y: 0 });
    expect(defaultCanvasNodeLayoutOrigin([card(120, 40), card(560, 300, 320, 200)])).toEqual({
      x: 120,
      y: 500 + CANVAS_NODE_VERTICAL_GAP,
    });
    // 负坐标同样参与边界计算，新卡片不会压到左上方的旧卡片。
    expect(defaultCanvasNodeLayoutOrigin([card(-500, -100)])).toEqual({
      x: -500,
      y: 166 + CANVAS_NODE_VERTICAL_GAP,
    });
  });

  it('旧节点缺少尺寸时使用兜底尺寸判断边界', () => {
    expect(
      defaultCanvasNodeLayoutOrigin([{ position: { x: 0, y: 0 } }], { width: 320, height: 200 }),
    ).toEqual({ x: 0, y: 200 + CANVAS_NODE_VERTICAL_GAP });
  });

  it('显式坐标不与已有卡片冲突时原样保留', () => {
    const existing = [card(0, 0)];
    expect(
      placeCanvasNodeCard({ position: { x: 416, y: 0 }, width: 400, height: 266, existing }),
    ).toEqual({ x: 416, y: 0 });
    expect(
      placeCanvasNodeCard({ position: { x: -1200, y: 900 }, width: 400, height: 266, existing }),
    ).toEqual({ x: -1200, y: 900 });
  });

  it('显式坐标重叠或上下间距不足时从该点向右、向下寻找空位', () => {
    const existing = [card(0, 0), card(300, 0, 320, 240)];
    expect(
      placeCanvasNodeCard({ position: { x: 300, y: 0 }, width: 400, height: 266, existing }),
    ).toEqual({ x: 716, y: 0 });
    // 上下只隔 10px 时外置标题栏会压住上方卡片，自动避让。
    expect(
      placeCanvasNodeCard({
        position: { x: 0, y: 276 },
        width: 400,
        height: 266,
        existing: [card(0, 0)],
      }),
    ).toEqual({ x: 416, y: 276 });
    // 右侧排满时换到下一行，保持完整垂直净距。
    const row = [card(0, 0), card(416, 0), card(832, 0), card(1248, 0)];
    expect(
      placeCanvasNodeCard({ position: { x: 0, y: 0 }, width: 400, height: 266, existing: row }),
    ).toEqual({ x: 0, y: 266 + CANVAS_NODE_VERTICAL_GAP });
  });

  it('间距按自身尺寸计算，竖屏卡片不会互相压住', () => {
    const existing = [card(0, 0, 236, 420)];
    expect(
      placeCanvasNodeCard({ width: 236, height: 420, existing, origin: { x: 0, y: 0 } }),
    ).toEqual({ x: 252, y: 0 });
  });
});

describe('思维导图式就近源节点排布', () => {
  const source = card(200, 300, 400, 266);
  const childSize = { width: 400, height: 266 };
  const baseX = 200 + 400 + CANVAS_NODE_MINDMAP_HORIZONTAL_GAP;
  const stepY = 266 + CANVAS_NODE_VERTICAL_GAP;

  it('1 对 1 直接正对着源节点右侧创建', () => {
    expect(
      placeCanvasNodesNearSources({
        sources: [source],
        cards: [childSize],
        existing: [source],
      }),
    ).toEqual([{ x: baseX, y: 300 }]);
  });

  it('1 对 3 像思维导图那样分布：第 1 个在上、第 2 个正对源节点、第 3 个在下且留足上下净距', () => {
    const positions = placeCanvasNodesNearSources({
      sources: [source],
      cards: [childSize, childSize, childSize],
      existing: [source],
    });
    expect(positions).toEqual([
      { x: baseX, y: 300 - stepY },
      { x: baseX, y: 300 },
      { x: baseX, y: 300 + stepY },
    ]);
    // 任意相邻两张卡片矩形间距正好为 44px（含 28px 外置顶栏 + 16px 上下视觉净距）。
    expect(positions[1]!.y - (positions[0]!.y + childSize.height)).toBe(CANVAS_NODE_VERTICAL_GAP);
    expect(positions[2]!.y - (positions[1]!.y + childSize.height)).toBe(CANVAS_NODE_VERTICAL_GAP);
  });

  it('1 对 2 在源节点右侧上下对称展开', () => {
    const positions = placeCanvasNodesNearSources({
      sources: [source],
      cards: [childSize, childSize],
      existing: [source],
    });
    expect(positions[0]!.x).toBe(baseX);
    expect(positions[1]!.x).toBe(baseX);
    expect(positions[1]!.y - (positions[0]!.y + childSize.height)).toBe(CANVAS_NODE_VERTICAL_GAP);
    const groupCenter = (positions[0]!.y + positions[1]!.y + childSize.height) / 2;
    expect(groupCenter).toBe(source.position.y + source.height! / 2);
  });

  it('对同一源节点逐次创建 3 个子节点时依次正对、往上、往下形成思维导图', () => {
    const existing: CanvasNodePlacementNode[] = [source];
    const first = placeCanvasNodesNearSources({
      sources: [source],
      cards: [childSize],
      existing,
    })[0]!;
    existing.push({ position: first, ...childSize });
    const second = placeCanvasNodesNearSources({
      sources: [source],
      cards: [childSize],
      existing,
    })[0]!;
    existing.push({ position: second, ...childSize });
    const third = placeCanvasNodesNearSources({
      sources: [source],
      cards: [childSize],
      existing,
    })[0]!;

    expect(first).toEqual({ x: baseX, y: 300 });
    expect(second).toEqual({ x: baseX, y: 300 - stepY });
    expect(third).toEqual({ x: baseX, y: 300 + stepY });
  });

  it('源节点右侧近处槽位全被占满时就近错位叠加，不踢到画布远处', () => {
    const blockers = [0, -1, 1, -2, 2].map((offset) => card(baseX, 300 + offset * stepY));
    const stacked = placeCanvasNodesNearSources({
      sources: [source],
      cards: [childSize],
      existing: [source, ...blockers],
    })[0]!;
    expect(stacked).toEqual({
      x: baseX + CANVAS_NODE_STACK_OFFSET_X,
      y: 300 + CANVAS_NODE_STACK_OFFSET_Y,
    });
  });

  it('1 对 3 目标位置被既有卡片重合占用时整批就近错位叠加且队形不乱', () => {
    const existing = [source, card(baseX, 300)];
    const positions = placeCanvasNodesNearSources({
      sources: [source],
      cards: [childSize, childSize, childSize],
      existing,
    });
    expect(positions).toEqual([
      { x: baseX + CANVAS_NODE_STACK_OFFSET_X, y: 300 - stepY + CANVAS_NODE_STACK_OFFSET_Y },
      { x: baseX + CANVAS_NODE_STACK_OFFSET_X, y: 300 + CANVAS_NODE_STACK_OFFSET_Y },
      { x: baseX + CANVAS_NODE_STACK_OFFSET_X, y: 300 + stepY + CANVAS_NODE_STACK_OFFSET_Y },
    ]);
  });
});
