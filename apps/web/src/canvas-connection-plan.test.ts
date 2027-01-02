import { describe, expect, it } from 'vitest';
import { planCanvasConnections } from './canvas-connection-plan';
import type { AssetFlowNode } from './canvas-utils';

function node(id: string, mediaType: 'image' | 'text' = 'image'): AssetFlowNode {
  return {
    id,
    type: mediaType,
    position: { x: 0, y: 0 },
    data: { label: id, mediaType, mode: 'generate' },
  };
}

const group = [node('one'), node('two'), node('text', 'text'), node('target')];
const request = {
  source: 'two',
  target: 'target',
  sourceHandle: 'output:image',
  targetHandle: 'input:style',
  selectedSourceIds: group.map((node) => node.id),
};

describe('多来源连线', () => {
  it('同类来源沿用用途，异类独立选口，跳过同组目标且不持久化手势数据', () => {
    const added = planCanvasConnections(request, group, []);
    expect(added.map((edge) => [edge.source, edge.sourceHandle, edge.targetHandle])).toEqual([
      ['one', 'output:image', 'input:style'],
      ['two', 'output:image', 'input:style'],
      ['text', 'output:text', 'input:prompt'],
    ]);
    expect(added.every((edge) => edge.target === 'target' && !('selectedSourceIds' in edge))).toBe(
      true,
    );
  });

  it('起点已经连接时只补齐缺少的来源，整批重放不重复', () => {
    const connected = planCanvasConnections(
      { ...request, selectedSourceIds: undefined },
      group,
      [],
    );
    const added = planCanvasConnections(request, group, connected);
    expect(added.map((edge) => edge.source)).toEqual(['one', 'text']);
    expect(planCanvasConnections(request, group, [...connected, ...added])).toEqual([]);
  });

  it('后一个来源形成循环时拒绝整批，原图不变', () => {
    const current = [{ id: 'existing', source: 'target', target: 'text' }];
    expect(() => planCanvasConnections(request, group, current)).toThrow('循环依赖');
    expect(current).toEqual([{ id: 'existing', source: 'target', target: 'text' }]);
  });

  it.each([
    { hidden: true },
    { connectable: false },
    { data: { ...group[2].data, enabled: false } },
  ])('起拖后出现不可用来源时整批拒绝 %j', (patch) => {
    const changed = group.map((item) => (item.id === 'text' ? { ...item, ...patch } : item));
    expect(() => planCanvasConnections(request, changed, [])).toThrow(/不可见|已停用/);
  });

  it('删除来源或其他图片需要指定首尾帧用途时不能只连接部分来源', () => {
    expect(() =>
      planCanvasConnections(
        request,
        group.filter((item) => item.id !== 'text'),
        [],
      ),
    ).toThrow('已不存在');
    const target: AssetFlowNode = {
      ...node('target'),
      type: 'video',
      data: { label: '视频', mediaType: 'video', mode: 'generate' },
    };
    expect(() =>
      planCanvasConnections(
        { ...request, source: 'text', sourceHandle: 'output:text', targetHandle: 'visual:left' },
        [...group.slice(0, 3), target],
        [],
      ),
    ).toThrow('无法连接');
  });

  it('多选图片连入首尾帧视频时按次序自动填入首帧与尾帧', () => {
    const img1 = node('img1');
    const img2 = node('img2');
    const video: AssetFlowNode = {
      ...node('video'),
      type: 'video',
      data: { label: '视频', mediaType: 'video', mode: 'generate', videoMode: 'first_last_frame' },
    };
    const added = planCanvasConnections(
      {
        source: 'img1',
        target: 'video',
        sourceHandle: 'output:image',
        targetHandle: null,
        selectedSourceIds: ['img1', 'img2'],
      },
      [img1, img2, video],
      [],
    );
    expect(added.map((edge) => [edge.source, edge.targetHandle])).toEqual([
      ['img1', 'input:firstFrame'],
      ['img2', 'input:lastFrame'],
    ]);
  });

  it('原有视频协议允许的输入仍然全部连线，不按模式名称或图片数量拦截', () => {
    const sources = Array.from({ length: 48 }, (_, index) => node(`source-${index}`));
    const target: AssetFlowNode = {
      ...node('target'),
      type: 'video',
      data: { label: '视频', mediaType: 'video', mode: 'generate', videoMode: 'text_to_video' },
    };
    const selectedSourceIds = sources.map(({ id }) => id);
    const edges = planCanvasConnections(
      {
        ...request,
        source: sources[0].id,
        targetHandle: 'visual:left',
        selectedSourceIds,
      },
      [...sources, target],
      [],
    );
    expect(edges.map((edge) => edge.source)).toEqual(selectedSourceIds);
    expect(edges.every((edge) => edge.target === target.id)).toBe(true);
  });
});
