import { describe, expect, it } from 'vitest';

import {
  CANVAS_NODE_CARD_GAP,
  defaultCanvasNodeLayoutOrigin,
  placeCanvasNodeCard,
  type CanvasNodePlacementNode,
} from './canvas-node-placement.js';

const card = (x: number, y: number, width = 400, height = 266): CanvasNodePlacementNode => ({
  position: { x, y },
  width,
  height,
});

/** 依次为新卡片选点并累加到已有卡片，模拟一批 create_node。 */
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
  it('空画布从原点开始，同批卡片向右排开且间距正好 10px', () => {
    expect(CANVAS_NODE_CARD_GAP).toBe(10);
    expect(placeSequentially(1)).toEqual([{ x: 0, y: 0 }]);
    expect(placeSequentially(3)).toEqual([
      { x: 0, y: 0 },
      { x: 410, y: 0 },
      { x: 820, y: 0 },
    ]);
  });

  it('一行排满后换到下一行，不越过最大列数', () => {
    const positions = placeSequentially(5);
    expect(positions.slice(0, 4)).toEqual([
      { x: 0, y: 0 },
      { x: 410, y: 0 },
      { x: 820, y: 0 },
      { x: 1230, y: 0 },
    ]);
    expect(positions[4]).toEqual({ x: 0, y: 276 });
  });

  it('默认落点排在既有内容下方并与最左卡片对齐', () => {
    expect(defaultCanvasNodeLayoutOrigin([])).toEqual({ x: 0, y: 0 });
    expect(defaultCanvasNodeLayoutOrigin([card(120, 40), card(560, 300, 320, 200)])).toEqual({
      x: 120,
      y: 510,
    });
    // 负坐标同样参与边界计算，新卡片不会压到左上方的旧卡片。
    expect(defaultCanvasNodeLayoutOrigin([card(-500, -100)])).toEqual({ x: -500, y: 176 });
  });

  it('旧节点缺少尺寸时使用兜底尺寸判断边界', () => {
    expect(
      defaultCanvasNodeLayoutOrigin([{ position: { x: 0, y: 0 } }], { width: 320, height: 200 }),
    ).toEqual({ x: 0, y: 210 });
  });

  it('显式坐标不与已有卡片冲突时原样保留', () => {
    const existing = [card(0, 0)];
    expect(
      placeCanvasNodeCard({ position: { x: 410, y: 0 }, width: 400, height: 266, existing }),
    ).toEqual({ x: 410, y: 0 });
    expect(
      placeCanvasNodeCard({ position: { x: -1200, y: 900 }, width: 400, height: 266, existing }),
    ).toEqual({ x: -1200, y: 900 });
  });

  it('显式坐标重叠时从该点向右、向下寻找空位', () => {
    // 起点 (300,0) 被 320×240 的生成节点占用；右侧 710 处与旧卡片相距 90px。
    const existing = [card(0, 0), card(300, 0, 320, 240)];
    expect(
      placeCanvasNodeCard({ position: { x: 300, y: 0 }, width: 400, height: 266, existing }),
    ).toEqual({ x: 710, y: 0 });
    // 右侧排满时换到下一行，仍保持 10px 间距。
    const row = [card(0, 0), card(410, 0), card(820, 0), card(1230, 0)];
    expect(
      placeCanvasNodeCard({ position: { x: 0, y: 0 }, width: 400, height: 266, existing: row }),
    ).toEqual({ x: 0, y: 276 });
  });

  it('间距按自身尺寸计算，竖屏卡片不会互相压住', () => {
    const existing = [card(0, 0, 236, 420)];
    expect(
      placeCanvasNodeCard({ width: 236, height: 420, existing, origin: { x: 0, y: 0 } }),
    ).toEqual({ x: 246, y: 0 });
  });
});
