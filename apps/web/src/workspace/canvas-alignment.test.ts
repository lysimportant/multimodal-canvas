import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { NodeChange } from '@xyflow/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_FLOW_NODE_HEIGHT, type AssetFlowNode } from '../canvas-utils';
import {
  ALIGNMENT_SNAP_MAX_FLOW_PX,
  ALIGNMENT_SNAP_MIN_FLOW_PX,
  applyAlignmentSnapToChanges,
  createAlignmentSnapSession,
  resolveAlignmentThreshold,
} from './canvas-alignment';

function flowNode(id: string, x: number, y: number, height = 266, hidden = false): AssetFlowNode {
  return {
    id,
    type: 'image',
    position: { x, y },
    width: 400,
    height,
    hidden,
    data: {
      label: id,
      mediaType: 'image',
      mode: 'generate',
      mimeType: 'image/png',
    },
  };
}

describe('节点拖拽左侧 x 与底部 y 对齐吸附与全屏虚线', () => {
  it('等距目标按原画布顺序选中，而不是按排序后的坐标顺序', () => {
    const first = flowNode('first', 14, 40);
    const second = flowNode('second', 6, 40);
    const dragged = flowNode('dragged', 10, 420);
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 10, y: 420 } },
    ];

    const result = applyAlignmentSnapToChanges(changes, [first, second, dragged]);
    expect(result.changes[0]).toMatchObject({ position: { x: 14, y: 420 } });
    expect(result.guides?.verticalX).toBe(14);
  });

  it('在同一手势的多帧复用索引，并在静止目标几何变化后重建', () => {
    const target = flowNode('target', 120, 40);
    const dragged = flowNode('dragged', 124, 420);
    const nodes = [target, dragged];
    const session = createAlignmentSnapSession();
    const sort = vi.spyOn(Array.prototype, 'sort');
    const change: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 124, y: 420 } },
    ];

    try {
      expect(session.apply(change, nodes).guides?.verticalX).toBe(120);
      expect(
        session.apply(change, [target, { ...dragged, position: { x: 120, y: 420 } }]).guides,
      ).toEqual({ verticalX: 120, horizontalY: null });
      expect(sort).toHaveBeenCalledTimes(2);

      target.position = { x: 131, y: 40 };
      expect(session.apply(change, nodes).guides).toBeNull();
      expect(sort).toHaveBeenCalledTimes(4);
    } finally {
      sort.mockRestore();
    }
  });

  it('仅含活动拖动节点的位置变更时复用索引', () => {
    const target = flowNode('target', 120, 40);
    const dragged = flowNode('dragged', 124, 420);
    const session = createAlignmentSnapSession();
    const sort = vi.spyOn(Array.prototype, 'sort');
    const options = { trustUnchangedTargets: true };
    const first = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 124, y: 420 } },
    ] as const satisfies NodeChange<AssetFlowNode>[];
    const next = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 130, y: 420 } },
    ] as const satisfies NodeChange<AssetFlowNode>[];

    try {
      session.apply([...first], [target, dragged], options);
      session.apply([...next], [target, { ...dragged, position: { x: 130, y: 420 } }], options);
      expect(sort).toHaveBeenCalledTimes(2);
    } finally {
      sort.mockRestore();
    }
  });

  it('索引会在可见性和多选拖动成员变化后更新', () => {
    const target = flowNode('target', 120, 40);
    const first = flowNode('first', 124, 420);
    const second = flowNode('second', 500, 620);
    const nodes = [target, first, second];
    const session = createAlignmentSnapSession();
    const firstChange: NodeChange<AssetFlowNode>[] = [
      { id: 'first', type: 'position', dragging: true, position: { x: 124, y: 420 } },
    ];
    expect(session.apply(firstChange, nodes).guides?.verticalX).toBe(120);

    target.hidden = true;
    expect(session.apply(firstChange, nodes).guides).toBeNull();

    target.hidden = false;
    const hiddenNodeIds = new Set([target.id]);
    expect(session.apply(firstChange, nodes, { hiddenNodeIds }).guides).toBeNull();
    hiddenNodeIds.clear();
    expect(session.apply(firstChange, nodes, { hiddenNodeIds }).guides?.verticalX).toBe(120);

    const twoNodeChanges: NodeChange<AssetFlowNode>[] = [
      { id: 'first', type: 'position', dragging: true, position: { x: 124, y: 420 } },
      { id: 'target', type: 'position', dragging: true, position: { x: 116, y: 40 } },
    ];
    expect(session.apply(twoNodeChanges, nodes).guides).toBeNull();
  });

  it('动静节点使用最新高度，松手帧沿用吸附并清除导线', () => {
    const target = { ...flowNode('target', 120, 40, 0), measured: { height: 266 } };
    const dragged = flowNode('dragged', 124, 110, 200);
    const session = createAlignmentSnapSession();
    const change = {
      id: 'dragged',
      type: 'position' as const,
      dragging: true,
      position: { x: 124, y: 110 },
    };
    expect(session.apply([change], [target, dragged]).guides?.horizontalY).toBe(306);
    expect(
      session.apply([change], [target, { ...dragged, height: 210 }]).guides?.horizontalY,
    ).toBeNull();

    target.measured.height = 274;
    expect(session.apply([change], [target, { ...dragged, height: 210 }]).guides?.horizontalY).toBe(
      314,
    );

    const final = session.apply(
      [{ ...change, dragging: false }],
      [target, { ...dragged, height: 210 }],
    );
    expect(final.changes[0]).toMatchObject({ position: { x: 120, y: 104 } });
    expect(final.guides).toBeNull();
  });

  it('索引结果与逐对比较算法对合成坐标保持一致', () => {
    let seed = 1789;
    const nextInt = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    const session = createAlignmentSnapSession();

    for (let trial = 0; trial < 80; trial += 1) {
      const count = 3 + nextInt(12);
      const nodes = Array.from({ length: count }, (_, index) =>
        flowNode(
          `node-${trial}-${index}`,
          nextInt(80),
          nextInt(100),
          150 + nextInt(30),
          nextInt(8) === 0,
        ),
      );
      const activeCount = 1 + nextInt(Math.min(4, count - 1));
      const changes: NodeChange<AssetFlowNode>[] = [];
      for (let index = 0; index < activeCount; index += 1) {
        const node = nodes[index]!;
        changes.push({
          id: node.id,
          type: 'position',
          dragging: true,
          position: { x: nextInt(80), y: nextInt(100) },
        });
      }
      const hiddenNodeIds = new Set(
        nodes
          .slice(activeCount)
          .filter(() => nextInt(5) === 0)
          .map((node) => node.id),
      );
      const options = { zoom: [0.5, 1, 2][nextInt(3)]!, hiddenNodeIds };

      expect(session.apply(changes, nodes, options)).toEqual(
        referenceSnap(changes, nodes, options),
      );
    }
  });

  it('左边缘进入阈值范围时轻微吸附到目标节点 x 并输出纵向虚线', () => {
    const target = flowNode('target', 120, 40, 266);
    const dragged = flowNode('dragged', 125, 420, 200);
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 124, y: 420 } },
    ];

    const result = applyAlignmentSnapToChanges(changes, [target, dragged], { zoom: 1 });
    expect(result.changes[0]).toMatchObject({
      id: 'dragged',
      type: 'position',
      position: { x: 120, y: 420 },
    });
    expect(result.guides).toEqual({
      verticalX: 120,
      horizontalY: null,
    });
  });

  it('底边缘进入阈值范围时轻微吸附到目标节点底边（兼容不同高度）并输出横向虚线', () => {
    // target 底边为 40 + 266 = 306；dragged 高度 200，期望吸附到 y = 106（106 + 200 = 306）。
    const target = flowNode('target', 120, 40, 266);
    const dragged = flowNode('dragged', 600, 110, 200);
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 600, y: 110 } },
    ];

    const result = applyAlignmentSnapToChanges(changes, [target, dragged], { zoom: 1 });
    expect(result.changes[0]).toMatchObject({
      id: 'dragged',
      type: 'position',
      position: { x: 600, y: 106 },
    });
    expect(result.guides).toEqual({
      verticalX: null,
      horizontalY: 306,
    });
  });

  it('同时命中左边缘与底边缘时双轴独立吸附并同时返回两条虚线坐标', () => {
    const leftAnchor = flowNode('left-anchor', 120, 0, 266);
    const bottomAnchor = flowNode('bottom-anchor', 600, 200, 300); // bottomY = 500
    const dragged = flowNode('dragged', 123, 297, 200); // rawBottomY = 497 -> 吸附到 500 -> y = 300
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 123, y: 297 } },
    ];

    const result = applyAlignmentSnapToChanges(changes, [leftAnchor, bottomAnchor, dragged], {
      zoom: 1,
    });
    expect(result.changes[0]).toMatchObject({
      id: 'dragged',
      type: 'position',
      position: { x: 120, y: 300 },
    });
    expect(result.guides).toEqual({
      verticalX: 120,
      horizontalY: 500,
    });
  });

  it('超过阈值时不吸附且不显示虚线', () => {
    const target = flowNode('target', 120, 40, 266);
    const dragged = flowNode('dragged', 140, 420, 266);
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 135, y: 420 } },
    ];

    const result = applyAlignmentSnapToChanges(changes, [target, dragged], { zoom: 1 });
    expect(result.changes).toBe(changes);
    expect(result.guides).toBeNull();
  });

  it('忽略隐藏节点与批次收起节点，不会吸附到不可见节点', () => {
    const hidden = flowNode('hidden', 120, 40, 266, true);
    const collapsed = flowNode('collapsed', 122, 40, 266, false);
    const dragged = flowNode('dragged', 123, 42, 266);
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 123, y: 42 } },
    ];

    const result = applyAlignmentSnapToChanges(changes, [hidden, collapsed, dragged], {
      zoom: 1,
      hiddenNodeIds: new Set(['collapsed']),
    });
    expect(result.guides).toBeNull();
    expect(result.changes).toBe(changes);
  });

  it('多选同时拖动时整组按相同增量吸附，不破坏节点间相对位置', () => {
    const anchor = flowNode('anchor', 100, 0, 266); // x=100, bottomY=266
    const first = flowNode('first', 104, 350, 266);
    const second = flowNode('second', 520, 4, 266); // rawBottomY=270 -> deltaY=-4
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'first', type: 'position', dragging: true, position: { x: 104, y: 350 } },
      { id: 'second', type: 'position', dragging: true, position: { x: 520, y: 4 } },
    ];

    const result = applyAlignmentSnapToChanges(changes, [anchor, first, second], { zoom: 1 });
    expect(result.changes).toEqual([
      { id: 'first', type: 'position', dragging: true, position: { x: 100, y: 346 } },
      { id: 'second', type: 'position', dragging: true, position: { x: 516, y: 0 } },
    ]);
    expect(result.guides).toEqual({ verticalX: 100, horizontalY: 266 });
  });

  it('拖动结束帧携带原始未吸附坐标时仍精确吸附，防止松手回弹偏移，同时清除虚线', () => {
    const target = flowNode('target', 120, 40, 266); // x=120, bottomY=306
    const dragged = flowNode('dragged', 120, 106, 200);
    // 松手帧 React Flow 可能发回未吸附的原始鼠标坐标 (124, 110) 且 dragging: false。
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: false, position: { x: 124, y: 110 } },
    ];
    const result = applyAlignmentSnapToChanges(changes, [target, dragged], { zoom: 1 });
    expect(result.changes[0]).toMatchObject({
      id: 'dragged',
      type: 'position',
      dragging: false,
      position: { x: 120, y: 106 },
    });
    expect(result.guides).toBeNull();
  });

  it('拖动结束时返回 null 清除虚线，非位置变更保持现有状态', () => {
    const node = flowNode('a', 100, 0);
    expect(
      applyAlignmentSnapToChanges([{ id: 'a', type: 'position', dragging: false }], [node]).guides,
    ).toBeNull();
    expect(
      applyAlignmentSnapToChanges([{ id: 'a', type: 'select', selected: true }], [node]).guides,
    ).toBeUndefined();
  });

  it('吸附阈值按画布缩放倍率自适应并限幅', () => {
    expect(resolveAlignmentThreshold(1)).toBe(6);
    expect(resolveAlignmentThreshold(0.25)).toBe(ALIGNMENT_SNAP_MAX_FLOW_PX);
    expect(resolveAlignmentThreshold(3)).toBe(ALIGNMENT_SNAP_MIN_FLOW_PX);
  });

  it('纵向与横向虚线均全屏贯穿整个画布视口', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'src/workspace/canvas-alignment-guide.css'),
      'utf8',
    ).replace(/\s+/g, ' ');
    expect(css).toMatch(/\.canvas-alignment-guide-line\.is-vertical \{[^}]*bottom: 0;[^}]*top: 0;/);
    expect(css).toMatch(
      /\.canvas-alignment-guide-line\.is-horizontal \{[^}]*left: 0;[^}]*right: 0;/,
    );
  });
});

function referenceSnap(
  changes: NodeChange<AssetFlowNode>[],
  nodes: readonly AssetFlowNode[],
  options: { zoom: number; hiddenNodeIds: ReadonlySet<string> },
) {
  const active = changes.filter(
    (
      change,
    ): change is Extract<NodeChange<AssetFlowNode>, { type: 'position' }> & {
      dragging: true;
      position: { x: number; y: number };
    } => change.type === 'position' && change.dragging === true && Boolean(change.position),
  );
  const activeIds = new Set(active.map((change) => change.id));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const targets = nodes
    .filter(
      (node) => !activeIds.has(node.id) && !node.hidden && !options.hiddenNodeIds.has(node.id),
    )
    .filter((node) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y))
    .map((node) => ({
      x: node.position.x,
      bottomY: node.position.y + (node.height ?? DEFAULT_FLOW_NODE_HEIGHT),
    }));
  let bestDistanceX = Infinity;
  let bestDeltaX = 0;
  let verticalX: number | null = null;
  let bestDistanceY = Infinity;
  let bestDeltaY = 0;
  let horizontalY: number | null = null;
  const threshold = Math.min(14, Math.max(4, 6 / options.zoom));

  for (const change of active) {
    const height = byId.get(change.id)?.height ?? DEFAULT_FLOW_NODE_HEIGHT;
    const rawBottomY = change.position.y + height;
    for (const target of targets) {
      const distanceX = Math.abs(target.x - change.position.x);
      if (distanceX <= threshold && distanceX < bestDistanceX) {
        bestDistanceX = distanceX;
        bestDeltaX = target.x - change.position.x;
        verticalX = target.x;
      }
      const distanceY = Math.abs(target.bottomY - rawBottomY);
      if (distanceY <= threshold && distanceY < bestDistanceY) {
        bestDistanceY = distanceY;
        bestDeltaY = target.bottomY - rawBottomY;
        horizontalY = target.bottomY;
      }
    }
  }
  if (verticalX === null && horizontalY === null) return { changes, guides: null };
  return {
    changes:
      bestDeltaX === 0 && bestDeltaY === 0
        ? changes
        : changes.map((change) =>
            change.type === 'position' && change.position && activeIds.has(change.id)
              ? {
                  ...change,
                  position: {
                    x: change.position.x + bestDeltaX,
                    y: change.position.y + bestDeltaY,
                  },
                }
              : change,
          ),
    guides: { verticalX, horizontalY },
  };
}
