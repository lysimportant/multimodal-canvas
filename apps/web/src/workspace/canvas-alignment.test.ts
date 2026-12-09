import { CANVAS_NODE_EXTERNAL_HEADER_HEIGHT } from '@multimodal-canvas/domain';
import type { NodeChange } from '@xyflow/react';
import { describe, expect, it } from 'vitest';

import type { AssetFlowNode } from '../canvas-utils';
import {
  LEFT_ALIGNMENT_GUIDE_OVERHANG,
  LEFT_ALIGNMENT_SNAP_MAX_FLOW_PX,
  LEFT_ALIGNMENT_SNAP_MIN_FLOW_PX,
  applyLeftAlignmentSnapToChanges,
  resolveLeftAlignmentThreshold,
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

describe('节点拖拽左侧 x 对齐吸附与虚线', () => {
  it('左边缘进入阈值范围时轻微吸附到目标节点 x 并生成覆盖两节点的虚线', () => {
    const target = flowNode('target', 120, 40, 266);
    const dragged = flowNode('dragged', 125, 420, 200);
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 124, y: 420 } },
    ];

    const result = applyLeftAlignmentSnapToChanges(changes, [target, dragged], { zoom: 1 });
    expect(result.changes[0]).toMatchObject({
      id: 'dragged',
      type: 'position',
      position: { x: 120, y: 420 },
    });
    expect(result.guide).toEqual({
      x: 120,
      startY: 40 - CANVAS_NODE_EXTERNAL_HEADER_HEIGHT - LEFT_ALIGNMENT_GUIDE_OVERHANG,
      endY: 420 + 200 + LEFT_ALIGNMENT_GUIDE_OVERHANG,
    });
  });

  it('超过阈值时不吸附且不显示虚线', () => {
    const target = flowNode('target', 120, 40);
    const dragged = flowNode('dragged', 140, 420);
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 135, y: 420 } },
    ];

    const result = applyLeftAlignmentSnapToChanges(changes, [target, dragged], { zoom: 1 });
    expect(result.changes).toBe(changes);
    expect(result.guide).toBeNull();
  });

  it('忽略隐藏节点与批次收起节点，不会吸附到不可见节点', () => {
    const hidden = flowNode('hidden', 120, 40, 266, true);
    const collapsed = flowNode('collapsed', 122, 40, 266, false);
    const dragged = flowNode('dragged', 123, 420);
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'dragged', type: 'position', dragging: true, position: { x: 123, y: 420 } },
    ];

    const result = applyLeftAlignmentSnapToChanges(changes, [hidden, collapsed, dragged], {
      zoom: 1,
      hiddenNodeIds: new Set(['collapsed']),
    });
    expect(result.guide).toBeNull();
    expect(result.changes).toBe(changes);
  });

  it('多选同时拖动时整组按相同水平增量吸附，不破坏节点间相对位置', () => {
    const anchor = flowNode('anchor', 100, 0);
    const first = flowNode('first', 104, 350);
    const second = flowNode('second', 520, 350);
    const changes: NodeChange<AssetFlowNode>[] = [
      { id: 'first', type: 'position', dragging: true, position: { x: 104, y: 350 } },
      { id: 'second', type: 'position', dragging: true, position: { x: 520, y: 350 } },
    ];

    const result = applyLeftAlignmentSnapToChanges(changes, [anchor, first, second], { zoom: 1 });
    expect(result.changes).toEqual([
      { id: 'first', type: 'position', dragging: true, position: { x: 100, y: 350 } },
      { id: 'second', type: 'position', dragging: true, position: { x: 516, y: 350 } },
    ]);
    expect(result.guide?.x).toBe(100);
  });

  it('拖动结束时返回 null 清除虚线，非位置变更保持现有状态', () => {
    const node = flowNode('a', 100, 0);
    expect(
      applyLeftAlignmentSnapToChanges([{ id: 'a', type: 'position', dragging: false }], [node])
        .guide,
    ).toBeNull();
    expect(
      applyLeftAlignmentSnapToChanges([{ id: 'a', type: 'select', selected: true }], [node]).guide,
    ).toBeUndefined();
  });

  it('吸附阈值按画布缩放倍率自适应并限幅', () => {
    expect(resolveLeftAlignmentThreshold(1)).toBe(6);
    expect(resolveLeftAlignmentThreshold(0.25)).toBe(LEFT_ALIGNMENT_SNAP_MAX_FLOW_PX);
    expect(resolveLeftAlignmentThreshold(3)).toBe(LEFT_ALIGNMENT_SNAP_MIN_FLOW_PX);
  });
});
