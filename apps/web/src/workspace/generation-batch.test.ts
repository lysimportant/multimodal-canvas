import { describe, expect, it, vi } from 'vitest';
import { CANVAS_GROUP_NODE_LIMIT, canvasDocumentSchema } from '@multimodal-canvas/domain';
import {
  fromCanvasDocument,
  pasteCanvasClipboard,
  toCanvasDocument,
  type AssetFlowNode,
} from '../canvas-utils';
import { collectConnectedPromptAssets } from './connected-prompt-assets';
import {
  createBatchAssetReader,
  createGenerationBatch,
  groupsForGenerationBatch,
} from './generation-batch';

/** 带旧结果与输入引用的生成节点，用于检查每份结果的数据边界。 */
function sourceNode(count = 3): AssetFlowNode {
  return {
    id: 'source',
    type: 'image',
    position: { x: 0, y: 0 },
    width: 400,
    height: 266,
    data: {
      label: '样图',
      mediaType: 'image',
      mode: 'generate',
      generationCount: count,
      parameters: { size: '1024x1024' },
      prompt: 'Draw a new design.',
      modelAlias: 'image-model',
      credentialId: 'synthetic-credential',
      imageEditSource: { sourceNodeId: 'input', assetId: 'input-image', sourceKind: 'asset' },
      assetId: 'old-result',
      contentUrl: '/old.png',
      manualOutput: true,
      resultAsset: {
        assetId: 'old-result',
        version: 1,
        contentUrl: '/old.png',
        mimeType: 'image/png',
      },
    },
  };
}

describe('批量生成画布', () => {
  it('组容量只约束布局，溢出的目标仍全部保存，重新加载后组成员和范围不变', () => {
    const count = CANVAS_GROUP_NODE_LIMIT + 2;
    const source = sourceNode(count);
    const original = {
      id: 'group',
      name: '素材组',
      position: { x: 0, y: 0 },
      width: 480,
      height: 320,
      nodeIds: [source.id],
    };
    const batch = createGenerationBatch(source, [source], []);
    const groups = groupsForGenerationBatch([original], batch);
    const saved = toCanvasDocument(batch.nodes, batch.edges, 1, groups);
    expect(saved.nodes).toHaveLength(count);
    expect(saved.groups).toEqual(groups);
    expect(fromCanvasDocument(saved).groups).toEqual(groups);
    expect(groups[0]!.nodeIds).toEqual(
      batch.targets.slice(0, CANVAS_GROUP_NODE_LIMIT).map((t) => t.id),
    );
    expect(original.nodeIds).toEqual([source.id]);
    expect(original.width).toBe(480);
  });

  it('批次输入索引保留各自的入边顺序、重复角色和来源版本，不混入其它目标', () => {
    const a = { ...sourceNode(), id: 'a' };
    a.data.contentUrl = '/v1/assets/old-result/versions/7/content';
    const b = { ...sourceNode(), id: 'b', data: { ...a.data, assetId: 'second' } };
    const target = {
      ...sourceNode(),
      type: 'video' as const,
      data: { ...a.data, mediaType: 'video' as const },
    };
    const other = { ...target, id: 'other' };
    const nodes = [a, b, target, other];
    const edges = [
      { id: 'e1', source: 'a', target: target.id, targetHandle: 'input:firstFrame' },
      { id: 'e2', source: 'b', target: other.id, targetHandle: 'input:referenceImage' },
      { id: 'e3', source: 'a', target: target.id, targetHandle: 'input:referenceImage' },
    ];
    const read = createBatchAssetReader([target, other], nodes, edges, []);
    for (const id of [target.id, other.id]) {
      expect(read(id)).toEqual(collectConnectedPromptAssets(id, nodes, edges));
    }
    expect(read(target.id)[0]?.assetVersion).toBe(7);
    expect(read(target.id)[0]?.videoInputBindings?.map((item) => item.role)).toEqual([
      'firstFrame',
      'referenceImage',
    ]);
    expect(read(other.id).map((item) => item.id)).toEqual(['second']);
  });

  it('一次展开 100 份，保持所有独立身份、位置和输入顺序', () => {
    const source = sourceNode(100);
    const inputs = ['a', 'b'].map((id) => ({ id, source: id, target: source.id }));
    const result = createGenerationBatch(source, [source], inputs);
    expect(result.targets).toHaveLength(100);
    expect(new Set(result.targets.map((target) => target.id)).size).toBe(100);
    expect(result.edges).toHaveLength(200);
    for (const [index, target] of result.targets.entries()) {
      expect(target.data.generationBatch?.index).toBe(index);
      expect(target.position).toEqual({ x: index * 480, y: 0 });
      expect(
        result.edges.filter((edge) => edge.target === target.id).map((edge) => edge.source),
      ).toEqual(['a', 'b']);
    }
  });

  it('按文档字节数预检，巨大输入和大段中文均在建立批次前报错', () => {
    const source = sourceNode(Number.MAX_SAFE_INTEGER);
    expect(() => createGenerationBatch(source, [source], [])).toThrow(/保存大小/);
    const large = sourceNode(3);
    large.data.prompt = '画'.repeat(5000);
    expect(() => createGenerationBatch(large, [large], [], 25000)).toThrow(/保存大小/);
    expect(createGenerationBatch(large, [large], [], 60000).targets).toHaveLength(3);
    expect(large.data.generationBatch).toBeUndefined();
  });

  it('视频超分一次只提交原节点，保留普通生成时的批量次数', () => {
    const source: AssetFlowNode = {
      ...sourceNode(3),
      type: 'video',
      data: {
        label: '清晰化片段',
        mediaType: 'video',
        mode: 'generate',
        modelAlias: '视频超分',
        generationCount: 3,
      },
    };
    const nodes = [source];
    const result = createGenerationBatch(source, nodes, []);
    expect(result.nodes).toBe(nodes);
    expect(result.targets).toEqual([source]);
    expect(source.data.generationCount).toBe(3);
  });

  it('批量图片的新成员保存官方 size，不回写原节点的 K 档或共享嵌套参数', () => {
    const source = sourceNode();
    source.data.parameters = {
      resolution: '4k',
      aspectRatio: '9:16',
      quality: 'high',
      providerOptions: { enabled: false },
    };
    const original = structuredClone(source);
    const result = createGenerationBatch(source, [source], []);
    expect(result.targets[0]!.data.parameters).toEqual(original.data.parameters);
    for (const sibling of result.targets.slice(1)) {
      expect(sibling.data.parameters).toEqual({
        size: '2160x3840',
        quality: 'high',
        providerOptions: { enabled: false },
      });
      expect(sibling.data.parameters?.providerOptions).not.toBe(
        source.data.parameters.providerOptions,
      );
    }
    expect(source).toEqual(original);
  });

  it.each(['2026-09-01T08:00:00.000Z', undefined])(
    '批量子节点记录本次创建时间且不修改原节点：%s',
    (createdAt) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const now = '2026-10-01T08:00:00.000Z';
        vi.setSystemTime(new Date(now));
        const source = sourceNode();
        if (createdAt !== undefined) source.data.createdAt = createdAt;
        const original = structuredClone(source);
        const result = createGenerationBatch(source, [source], []);
        const saved = canvasDocumentSchema.parse(toCanvasDocument(result.nodes, result.edges, 1));

        expect(result.targets).toHaveLength(3);
        expect(new Set(result.targets.map((node) => node.id)).size).toBe(3);
        expect(result.targets[0]!.id).toBe(source.id);
        expect(result.targets[0]!.data.createdAt).toBe(createdAt);
        expect(saved.nodes[0]!.data.createdAt).toBe(createdAt);
        if (createdAt === undefined) {
          expect(result.targets[0]!.data).not.toHaveProperty('createdAt');
          expect(saved.nodes[0]!.data).not.toHaveProperty('createdAt');
        }
        expect(result.targets.slice(1).map((node) => node.data.createdAt)).toEqual([now, now]);
        expect(saved.nodes.slice(1).map((node) => node.data.createdAt)).toEqual([now, now]);
        expect(source).toEqual(original);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('每份继承输入参数和边，但不继承产物或扩散生成数量', () => {
    const source = sourceNode();
    const input: AssetFlowNode = {
      id: 'input',
      type: 'image',
      position: { x: -500, y: 0 },
      data: { label: '原图', mediaType: 'image', mode: 'source', assetId: 'input-image' },
    };
    const edge = {
      id: 'edge',
      source: 'input',
      target: 'source',
      sourceHandle: 'output:image',
      targetHandle: 'input:content',
    };
    const result = createGenerationBatch(source, [input, source], [edge]);
    expect(result.targets).toHaveLength(3);
    expect(new Set(result.targets.map((node) => node.id)).size).toBe(3);
    expect(result.edges).toHaveLength(3);
    for (const sibling of result.targets.slice(1)) {
      expect(sibling.data).toMatchObject({
        parameters: source.data.parameters,
        imageEditSource: source.data.imageEditSource,
        generationCount: 1,
        modelAlias: 'image-model',
        credentialId: 'synthetic-credential',
      });
      expect(sibling.data.assetId).toBeUndefined();
      expect(sibling.data.resultAsset).toBeUndefined();
      expect(sibling.data.manualOutput).toBeUndefined();
      expect(sibling.width).toBe(400);
    }
    expect(
      canvasDocumentSchema.safeParse(toCanvasDocument(result.nodes, result.edges, 0)).success,
    ).toBe(true);
    expect(source.data.generationBatch).toBeUndefined();
  });

  it('再次批量生成保留旧成员，旧结果只留在根节点；新成员不继承产物', () => {
    const source = sourceNode();
    const first = createGenerationBatch(source, [source], []);
    const next = createGenerationBatch(first.targets[0]!, first.nodes, first.edges);
    expect(next.nodes).toHaveLength(5);
    expect(
      next.nodes.find((node) => node.id === first.targets[1]!.id)?.data.generationBatch,
    ).toBeUndefined();
    // 批量生成只是扩展画布，运行归属不变：根节点在服务端受理新运行前仍展示旧结果，
    // 提交被拒绝时也保持不变；真正解绑发生在 updateNodeRunState 受理新运行之后。
    expect(next.targets[0]!.data.resultAsset?.assetId).toBe('old-result');
    for (const sibling of next.targets.slice(1)) {
      expect(sibling.data.resultAsset).toBeUndefined();
      expect(sibling.data.assetId).toBeUndefined();
      expect(sibling.data.manualOutput).toBeUndefined();
    }
  });

  it('历史节点只运行一次，非法数量不建立额外节点', () => {
    const source = sourceNode();
    delete source.data.generationCount;
    expect(createGenerationBatch(source, [source], []).targets).toEqual([source]);
    expect(() => createGenerationBatch(sourceNode(1.5), [source], [])).toThrow(RangeError);
  });

  it('粘贴整批重建归属，粘贴单个后方成员解除原批次关系', () => {
    const source = sourceNode();
    const batch = createGenerationBatch(source, [source], []);
    const copied = pasteCanvasClipboard({ nodes: batch.nodes, edges: [] });
    expect(copied.nodes[0]!.data.generationBatch?.id).not.toBe(
      batch.targets[0]!.data.generationBatch?.id,
    );
    expect(
      copied.nodes.every((node) => node.data.generationBatch?.rootNodeId === copied.nodes[0]!.id),
    ).toBe(true);
    const partial = pasteCanvasClipboard({ nodes: [batch.targets[1]!], edges: [] });
    expect(partial.nodes[0]!.data.generationBatch).toBeUndefined();
  });
});
