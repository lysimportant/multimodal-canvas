import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { NodeChange } from '@xyflow/react';
import { describe, expect, it } from 'vitest';

import type { AssetFlowNode } from '../canvas-utils';
import {
  ALIGNMENT_SNAP_MAX_FLOW_PX,
  ALIGNMENT_SNAP_MIN_FLOW_PX,
  applyAlignmentSnapToChanges,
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
