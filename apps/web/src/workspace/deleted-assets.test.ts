import { describe, expect, it } from 'vitest';
import { renderPromptDocument } from '@multimodal-canvas/domain';
import type { CanvasSnapshot } from '../canvas-persistence';
import { toCanvasDocument, type AssetFlowNode } from '../canvas-utils';
import { pruneDeletedAssets } from './deleted-assets';

const deleted = new Set(['removed']);
const idle = new Set<string>();

function graph(): CanvasSnapshot {
  const source: AssetFlowNode = {
    id: 'source',
    type: 'image',
    position: { x: 0, y: 0 },
    data: { label: '来源', mediaType: 'image', mode: 'source', assetId: 'removed' },
  };
  const target: AssetFlowNode = {
    id: 'target',
    type: 'image',
    position: { x: 300, y: 0 },
    data: {
      label: '下游',
      mediaType: 'image',
      mode: 'generate',
      resultAsset: { assetId: 'kept', version: 3 },
      promptDocument: {
        version: 1,
        blocks: [
          { type: 'text', text: '参考' },
          {
            type: 'mention',
            mentionId: 'first',
            assetId: 'removed',
            label: '构图',
            mediaType: 'image',
            assetVersion: 1,
          },
          {
            type: 'mention',
            mentionId: 'second',
            assetId: 'removed',
            label: '人物',
            mediaType: 'image',
            assetVersion: 2,
            inline: true,
          },
          {
            type: 'mention',
            mentionId: 'third',
            assetId: 'another',
            label: '背景',
            mediaType: 'image',
            assetVersion: 1,
          },
        ],
      },
      resourceRefs: [
        { id: 'one', name: '人物', assetId: 'removed', mediaType: 'image', attached: true },
        { id: 'two', name: '背景', assetId: 'another', mediaType: 'image', assetVersion: 1 },
      ],
    },
  };
  return {
    nodes: [source, target],
    edges: [{ id: 'edge', source: source.id, target: target.id }],
    groups: [],
  };
}

describe('永久删除资源后同步画布', () => {
  it('清除所有已删版本，保留可见正文、其他绑定和下游结果，重复处理无变化', () => {
    const before = graph();
    const original = before.nodes[1].data;
    const { snapshot, removed } = pruneDeletedAssets(before, deleted, idle)!;
    expect(removed).toEqual(new Set(['source']));
    expect(snapshot.edges).toEqual([]);
    expect(snapshot.nodes).toHaveLength(1);
    const remaining = snapshot.nodes[0].data;
    expect(remaining.resultAsset).toBe(original.resultAsset);
    expect(remaining.prompt).toBe(renderPromptDocument(original.promptDocument!));
    expect(remaining.resourceRefs).toEqual([original.resourceRefs![1]]);
    expect(remaining.promptDocument!.blocks.filter((block) => block.type === 'mention')).toEqual([
      original.promptDocument!.blocks[3],
    ]);
    expect(JSON.stringify(toCanvasDocument(snapshot.nodes, snapshot.edges, 1))).not.toContain(
      'removed',
    );
    expect(pruneDeletedAssets(snapshot, deleted, idle)).toBeUndefined();
    expect(before.nodes).toHaveLength(2);
    expect(original.resourceRefs).toHaveLength(2);
  });

  it('手动固定的当前资源优先于旧结果，新结果优先于过期的旧来源', () => {
    const before = graph();
    const node = before.nodes[1];
    node.data.assetId = 'removed';
    node.data.contentUrl = '/v1/assets/removed/content';
    const next = pruneDeletedAssets(before, deleted, idle)!.snapshot;
    expect(next.nodes[0].data.resultAsset?.assetId).toBe('kept');
    expect(next.nodes[0].data.assetId).toBeUndefined();
    expect(next.nodes[0].data.contentUrl).toBeUndefined();
    node.data.manualOutput = true;
    expect(pruneDeletedAssets(before, deleted, idle)!.snapshot.nodes).toEqual([]);
    expect(pruneDeletedAssets(before, new Set(['kept']), idle)).toBeUndefined();
    node.data.manualOutput = false;
    expect(pruneDeletedAssets(before, new Set(['kept']), idle)!.removed).toEqual(
      new Set(['target']),
    );
  });

  it('没有连线时也解绑已删除的独立资料，不删仅引用该资料的节点', () => {
    const before = graph();
    const snapshot = { ...before, nodes: [before.nodes[1]], edges: [] };
    expect(pruneDeletedAssets(snapshot, deleted, idle)!.snapshot.nodes).toMatchObject([
      { id: 'target', data: { resourceRefs: [{ assetId: 'another' }] } },
    ]);
  });

  it.each(['source', 'target'])('遇到运行或上传中的 %s 先保留，解锁后才同步', (id) => {
    const before = graph();
    expect(pruneDeletedAssets(before, deleted, new Set([id]))).toBeUndefined();
    expect(pruneDeletedAssets(before, deleted, idle)!.removed).toEqual(new Set(['source']));
  });
});
