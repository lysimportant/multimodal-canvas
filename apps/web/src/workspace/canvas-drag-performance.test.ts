import { describe, expect, it } from 'vitest';
import { applyNodeChanges as applyReactFlowNodeChanges } from '@xyflow/react';
import type { GenerationBatchView } from './generation-batch-view';
import type { AssetFlowNode, FlowEdge } from '../canvas-utils';
import {
  applyIndexedNodePositionChanges,
  projectDraggingEdges,
  reuseGenerationBatchViews,
  reuseNodeContentSnapshot,
  reuseNodeStateIds,
} from './canvas-drag-performance';

it('拖动复用助手选区，取消、替换、重排和清空时发布最新有序 ID', () => {
  const previous = ['a', 'b'];
  const a = { id: 'a', selected: true, position: { x: 10, y: 20 } };
  const b = { id: 'b', selected: true };
  expect(reuseNodeStateIds(previous, [a, { id: 'c' }, b], 'selected')).toBe(previous);
  expect(reuseNodeStateIds(previous, [a, { ...b, selected: false }], 'selected')).toEqual(['a']);
  expect(reuseNodeStateIds(previous, [a, { id: 'c', selected: true }], 'selected')).toEqual([
    'a',
    'c',
  ]);
  expect(reuseNodeStateIds(previous, [b, a], 'selected')).toEqual(['b', 'a']);
  expect(reuseNodeStateIds(previous, [], 'selected')).toEqual([]);
  expect(reuseNodeStateIds([], [a, b], 'selected')).toEqual(previous);
});

it('大选区仅坐标变化时复用 ID，隐藏只影响可见选区，拖动独立于选择', () => {
  const nodes = Array.from({ length: 5000 }, (_, index) => ({
    id: String(index),
    selected: true,
    hidden: index === 1,
    dragging: index === 2,
  }));
  const selected = reuseNodeStateIds([], nodes, 'selected');
  const visible = reuseNodeStateIds([], nodes, 'visibleSelected');
  const dragging = reuseNodeStateIds([], nodes, 'dragging');
  expect(selected).toHaveLength(5000);
  expect(visible).toHaveLength(4999);
  expect(visible).not.toContain('1');
  expect(dragging).toEqual(['2']);
  const moved = nodes.map((node) => ({ ...node, position: { x: 200, y: 10 } }));
  expect(reuseNodeStateIds(selected, moved, 'selected')).toBe(selected);
  expect(reuseNodeStateIds(visible, moved, 'visibleSelected')).toBe(visible);
  expect(reuseNodeStateIds(dragging, moved, 'dragging')).toBe(dragging);
  moved[1]!.hidden = false;
  moved[2]!.dragging = false;
  expect(reuseNodeStateIds(visible, moved, 'visibleSelected')).toEqual(selected);
  expect(reuseNodeStateIds(dragging, moved, 'dragging')).toEqual([]);
});

/** 不含几何坐标的批次状态；位置变化不能改变这些节点交互语义。 */
const collapsed: GenerationBatchView = {
  rootNodeId: 'root',
  count: 3,
  expanded: false,
  hidden: true,
};

describe('reuseGenerationBatchViews', () => {
  it('普通节点和等值批次投影复用旧映射，不依赖成员遍历顺序', () => {
    const empty = new Map<string, GenerationBatchView>();
    expect(reuseGenerationBatchViews(empty, new Map())).toBe(empty);
    const previous = new Map([
      ['a', collapsed],
      ['b', { ...collapsed }],
    ]);
    const next = new Map([
      ['b', { ...collapsed }],
      ['a', { ...collapsed }],
    ]);
    expect(reuseGenerationBatchViews(previous, next)).toBe(previous);
    expect([...previous.keys()]).toEqual(['a', 'b']);
    expect([...next.keys()]).toEqual(['b', 'a']);
  });

  it.each<Partial<GenerationBatchView>>([
    { rootNodeId: 'new-root' },
    { count: 2 },
    { expanded: true },
    { hidden: false },
  ])('交互字段变化 %j 时发布新状态', (change) => {
    const previous = new Map([['a', collapsed]]);
    const next = new Map([['a', { ...collapsed, ...change }]]);
    expect(reuseGenerationBatchViews(previous, next)).toBe(next);
    expect(previous.get('a')).toBe(collapsed);
  });

  it('新增、删除或等量替换成员都不沿用旧状态', () => {
    const previous = new Map([['a', collapsed]]);
    for (const next of [
      new Map<string, GenerationBatchView>(),
      new Map([['b', collapsed]]),
      new Map([
        ['a', collapsed],
        ['b', collapsed],
      ]),
    ]) {
      expect(reuseGenerationBatchViews(previous, next)).toBe(next);
    }
  });
});

/** 内容快照的节点夹具；位置、尺寸和选择态只属于画布几何。 */
const contentNode: AssetFlowNode = {
  id: 'content',
  type: 'image',
  position: { x: 0, y: 0 },
  data: { label: '内容', mediaType: 'image', mode: 'generate' },
};

describe('applyIndexedNodePositionChanges', () => {
  it('只复制数组和变更节点，按顺序应用位置与 dragging 状态', () => {
    const untouched = { ...contentNode, id: 'untouched' };
    const moving = { ...contentNode, id: 'moving' };
    const nodes = [untouched, moving];
    const indexById = new Map([
      ['untouched', 0],
      ['moving', 1],
    ]);
    const changes = [
      { id: 'moving', type: 'position' as const, position: { x: 100, y: 40 }, dragging: true },
      { id: 'moving', type: 'position' as const, position: { x: 120, y: 60 }, dragging: false },
    ];
    const result = applyIndexedNodePositionChanges(nodes, changes, indexById);

    expect(result.nodes).not.toBe(nodes);
    expect(result.nodes).toEqual(applyReactFlowNodeChanges(changes, nodes));
    expect(result.nodes[0]).toBe(untouched);
    expect(result.nodes[1]).not.toBe(moving);
    expect(result.nodes[1]).toMatchObject({ position: { x: 120, y: 60 }, dragging: false });
    expect(moving).toEqual({ ...contentNode, id: 'moving' });
    expect(result.indexById).toBe(indexById);
  });

  it('检测拓扑重排后的旧索引并重建，不写入原数组', () => {
    const first = { ...contentNode, id: 'first' };
    const second = { ...contentNode, id: 'second' };
    const nodes = [second, first];
    const staleIndex = new Map([
      ['first', 0],
      ['second', 1],
    ]);
    const result = applyIndexedNodePositionChanges(
      nodes,
      [{ id: 'first', type: 'position', position: { x: 5, y: 9 } }],
      staleIndex,
    );

    expect(result.nodes[0]).toBe(second);
    expect(result.nodes[1]).toMatchObject({ id: 'first', position: { x: 5, y: 9 } });
    expect(first.position).toEqual({ x: 0, y: 0 });
    expect(result.indexById.get('first')).toBe(1);
  });

  it('忽略已不存在的节点并复用原数组', () => {
    const nodes = [{ ...contentNode, id: 'remaining' }];
    const result = applyIndexedNodePositionChanges(
      nodes,
      [{ id: 'removed', type: 'position', position: { x: 5, y: 9 } }],
      new Map([['removed', 0]]),
    );
    expect(result.nodes).toBe(nodes);
    expect(result.indexById.get('remaining')).toBe(0);
  });
});

describe('reuseNodeContentSnapshot', () => {
  it('位置、尺寸、拖动和选择态变化复用内容快照，但不修改实时节点', () => {
    const previous = [contentNode];
    const next = [
      {
        ...contentNode,
        position: { x: 300, y: 200 },
        width: 600,
        height: 400,
        selected: true,
        dragging: true,
      },
    ];
    expect(reuseNodeContentSnapshot(previous, next)).toBe(previous);
    expect(next[0]?.position).toEqual({ x: 300, y: 200 });
  });
  it('内容、引用、成员和顺序变化都发布新快照', () => {
    const other = { ...contentNode, id: 'other' };
    const previous = [contentNode, other];
    for (const next of [
      [{ ...contentNode, data: { ...contentNode.data, prompt: '新内容' } }, other],
      [contentNode, { ...other, data: { ...other.data, contentUrl: '/v1/assets/new/content' } }],
      [other, contentNode],
      [contentNode],
      [contentNode, other, { ...contentNode, id: 'added' }],
      [contentNode, { ...other, id: 'replaced' }],
    ]) {
      expect(reuseNodeContentSnapshot(previous, next)).toBe(next);
    }
  });
});

describe('projectDraggingEdges', () => {
  /** 同时包含入边、出边、自环、无关边和原本隐藏的边。 */
  const edges: FlowEdge[] = [
    {
      id: 'incoming',
      source: 'a',
      target: 'moving',
      sourceHandle: 'output:image',
      targetHandle: 'input:content',
      selected: true,
      data: { order: 2 },
    },
    { id: 'outgoing', source: 'moving', target: 'b' },
    { id: 'loop', source: 'moving', target: 'moving' },
    { id: 'other', source: 'c', target: 'd' },
    { id: 'hidden', source: 'moving', target: 'd', hidden: true },
  ];

  it('仅暂隐拖动节点的入边、出边和自环，保留连接数据与原对象', () => {
    const before = structuredClone(edges);
    const projected = projectDraggingEdges(edges, ['moving']);
    expect(projected.map((edge) => edge.hidden === true)).toEqual([true, true, true, false, true]);
    expect(projected[0]).toEqual({ ...edges[0], hidden: true });
    expect(projected[3]).toBe(edges[3]);
    expect(projected[4]).toBe(edges[4]);
    expect(edges).toEqual(before);
  });

  it('多选拖动只隐藏各移动节点的相邻边，空闲或孤立节点不复制连线', () => {
    expect(projectDraggingEdges(edges, ['a', 'b']).map((edge) => edge.hidden === true)).toEqual([
      true,
      true,
      false,
      false,
      true,
    ]);
    expect(projectDraggingEdges(edges, [])).toBe(edges);
    expect(projectDraggingEdges(edges, ['isolated'])).toBe(edges);
  });

  it('停止拖动恢复最新连线，不复活拖动期间删除的边，也不取消原有隐藏状态', () => {
    projectDraggingEdges(edges, ['moving']);
    const latest = edges.slice(1);
    expect(projectDraggingEdges(latest, [])).toBe(latest);
    expect(latest[0]?.hidden).toBeUndefined();
    expect(latest.at(-1)?.hidden).toBe(true);
  });
});
