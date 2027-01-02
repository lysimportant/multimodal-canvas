import { describe, expect, it, vi } from 'vitest';
import { canvasDocumentSchema, type CanvasDocument } from '@multimodal-canvas/domain';

import {
  DEFAULT_FLOW_NODE_HEIGHT,
  DEFAULT_FLOW_NODE_WIDTH,
  getNewNodeDimensions,
  fitNodeSizeToContent,
  fromCanvasDocument,
  markDownstreamNodesStale,
  copyCanvasSelection,
  parseCanvasClipboard,
  pasteCanvasClipboard,
  serializeCanvasClipboard,
  toCanvasDocument,
  withNodeAutoGrowthLimit,
  wouldCreateCycle,
  type AssetFlowNode,
  type FlowEdge,
} from './canvas-utils';
import { collectConnectedPromptAssets } from './workspace/connected-prompt-assets';

function flowNode(
  id: string,
  mediaType: 'text' | 'image' | 'audio' | 'video' = 'image',
  extraData: Record<string, unknown> = {},
): AssetFlowNode {
  return {
    id,
    type: mediaType,
    position: { x: 10, y: 20 },
    data: {
      label: id,
      mediaType,
      mode: 'generate',
      ...extraData,
    },
  } as AssetFlowNode;
}

function flowEdge(id: string, source: string, target: string, targetHandle?: string): FlowEdge {
  return {
    id,
    source,
    target,
    ...(targetHandle ? { targetHandle } : {}),
  };
}

describe('stale propagation', () => {
  it('新建媒体尺寸与旧画布恢复分离，手动资源引用可保存和粘贴', () => {
    expect(getNewNodeDimensions('image')).toEqual({ width: 400, height: 266 });
    expect(getNewNodeDimensions('video')).toEqual({ width: 400, height: 266 });
    expect(getNewNodeDimensions('text')).toEqual({ width: 320, height: 200 });
    expect(getNewNodeDimensions('audio')).toEqual({ width: 320, height: 200 });
    expect(fitNodeSizeToContent(1920, 1080)).toEqual({ width: 520, height: 293 });
    expect(fitNodeSizeToContent(100, 80).width).toBeGreaterThanOrEqual(180);
    const legacy = flowNode('legacy', 'image');
    expect(withNodeAutoGrowthLimit(legacy)).toMatchObject({ width: 230, height: 216 });
    expect(withNodeAutoGrowthLimit({ ...legacy, width: 315, height: 195 })).toMatchObject({
      width: 315,
      height: 195,
    });
    const manual = {
      ...flowNode('manual', 'text', {
        manualOutput: true,
        assetId: 'manual-asset',
        contentUrl: '/v1/assets/manual-asset/content',
      }),
      width: 315,
      height: 195,
    };
    const restored = fromCanvasDocument(toCanvasDocument([manual], [], 2)).nodes[0];
    expect(restored).toMatchObject({
      width: 315,
      height: 195,
      data: { manualOutput: true, assetId: 'manual-asset', mode: 'generate' },
    });
  });
  it('keeps stale out of the canvas document and drops legacy persisted values', () => {
    const nodes = [flowNode('a', 'text', { stale: true }), flowNode('b', 'text')];
    const saved = toCanvasDocument(nodes, [], 3);
    expect(saved.nodes[0].data).not.toHaveProperty('stale');
    // 旧文档里已经存下来的 stale 不应在读取时复活成徽标。
    const legacy = canvasDocumentSchema.parse({
      ...saved,
      nodes: saved.nodes.map((node, index) =>
        index ? node : { ...node, data: { ...node.data, stale: true } },
      ),
    });
    expect(fromCanvasDocument(legacy).nodes[0].data).not.toHaveProperty('stale');
  });
  it('marks all downstream nodes without clearing existing results', () => {
    const nodes = [
      flowNode('source'),
      flowNode('middle', 'text', { resultAsset: { assetId: 'asset-old' } }),
      flowNode('target', 'text'),
      flowNode('unrelated', 'text'),
    ];
    const edges = [flowEdge('e1', 'source', 'middle'), flowEdge('e2', 'middle', 'target')];

    const updated = markDownstreamNodesStale(nodes, edges, ['source']);

    expect(updated.find((node) => node.id === 'source')?.data.stale).toBeUndefined();
    expect(updated.find((node) => node.id === 'middle')?.data.stale).toBe(true);
    expect(updated.find((node) => node.id === 'middle')?.data.resultAsset).toEqual({
      assetId: 'asset-old',
    });
    expect(updated.find((node) => node.id === 'target')?.data.stale).toBe(true);
    expect(updated.find((node) => node.id === 'unrelated')?.data.stale).toBeUndefined();
  });
});

describe('canvas document conversion', () => {
  it('新节点创建时间经过保存和恢复保持不变，历史节点不会被补写', () => {
    const createdAt = '2026-10-01T08:00:00.000Z';
    const nodes = [flowNode('new', 'image', { createdAt }), flowNode('legacy')];
    const saved = canvasDocumentSchema.parse(toCanvasDocument(nodes, [], 1));
    const restored = fromCanvasDocument(JSON.parse(JSON.stringify(saved)));
    expect(restored.nodes[0].data.createdAt).toBe(createdAt);
    expect(restored.nodes[1].data).not.toHaveProperty('createdAt');
    expect(toCanvasDocument(restored.nodes, [], 2).nodes[0].data.createdAt).toBe(createdAt);
    expect(toCanvasDocument(restored.nodes, [], 2).nodes[1].data).not.toHaveProperty('createdAt');
  });

  it('maps API edges and supplies a safe MIME type for nodes without one', () => {
    const document: CanvasDocument = {
      revision: 4,
      nodes: [
        {
          id: 'source',
          type: 'image',
          position: { x: 1, y: 2 },
          width: 280,
          height: 190,
          data: { label: 'Source', mediaType: 'image', mode: 'source' },
        },
        {
          id: 'target',
          type: 'video',
          position: { x: 3, y: 4 },
          data: { label: 'Target', mediaType: 'video', mode: 'generate', mimeType: 'video/mp4' },
        },
      ],
      edges: [
        {
          id: 'edge-1',
          sourceNodeId: 'source',
          sourceHandle: 'output:image',
          targetNodeId: 'target',
          targetHandle: 'input:firstFrame',
          order: 0,
        },
      ],
    };

    const flow = fromCanvasDocument(document);

    expect(flow.nodes[0].data.mimeType).toBe('application/octet-stream');
    expect(flow.nodes[0].width).toBe(280);
    expect(flow.nodes[0].height).toBe(190);
    expect(flow.nodes[0].style).toBeUndefined();
    expect(flow.nodes[1].data.mimeType).toBe('video/mp4');
    expect(flow.nodes[1].style).toBeUndefined();
    expect(flow.edges).toEqual([
      {
        id: 'edge-1',
        source: 'source',
        sourceHandle: 'output:image',
        target: 'target',
        targetHandle: 'input:firstFrame',
      },
    ]);
    expect(document.nodes[0].data.mimeType).toBeUndefined();
  });

  it('恢复旧文档时保留展示回退，未编辑回退不落盘，显式尺寸和 MIME 变化可再保存', () => {
    const document: CanvasDocument = {
      revision: 6,
      nodes: [
        {
          id: 'legacy',
          type: 'image',
          position: { x: 1, y: 2 },
          data: { label: '旧节点', mediaType: 'image', mode: 'generate' },
        },
        {
          id: 'sized',
          type: 'image',
          position: { x: 3, y: 4 },
          width: 512,
          height: 288,
          data: {
            label: '旧尺寸',
            mediaType: 'image',
            mode: 'generate',
            mimeType: 'image/webp',
          },
        },
      ],
      edges: [],
    };

    const flow = fromCanvasDocument(document);
    expect(flow.nodes[0]).toMatchObject({
      width: DEFAULT_FLOW_NODE_WIDTH,
      height: DEFAULT_FLOW_NODE_HEIGHT,
      data: { mimeType: 'application/octet-stream' },
    });
    expect(flow.nodes[1]).toMatchObject({
      width: 512,
      height: 288,
      data: { mimeType: 'image/webp' },
    });

    const untouched = toCanvasDocument(flow.nodes, flow.edges, 7);
    expect(untouched.nodes[0]).not.toHaveProperty('width');
    expect(untouched.nodes[0]).not.toHaveProperty('height');
    expect(untouched.nodes[0].data).not.toHaveProperty('mimeType');
    expect(untouched.nodes[1]).toMatchObject({ width: 512, height: 288 });
    expect(untouched.nodes[1].data.mimeType).toBe('image/webp');

    const explicitlyResized = withNodeAutoGrowthLimit({
      ...flow.nodes[0]!,
      width: DEFAULT_FLOW_NODE_WIDTH,
      height: DEFAULT_FLOW_NODE_HEIGHT,
    });
    const savedFallbackSize = toCanvasDocument([explicitlyResized], [], 7);
    expect(savedFallbackSize.nodes[0]).toMatchObject({
      width: DEFAULT_FLOW_NODE_WIDTH,
      height: DEFAULT_FLOW_NODE_HEIGHT,
    });

    const edited = flow.nodes.map((node) =>
      node.id === 'legacy'
        ? {
            ...node,
            width: 480,
            height: 300,
            data: { ...node.data, mimeType: 'image/jpeg' },
          }
        : node,
    );
    const saved = toCanvasDocument(edited, flow.edges, 8);
    expect(saved.nodes[0]).toMatchObject({ width: 480, height: 300 });
    expect(saved.nodes[0].data.mimeType).toBe('image/jpeg');

    const restored = fromCanvasDocument(saved);
    const resaved = toCanvasDocument(restored.nodes, restored.edges, 9);
    expect(resaved.nodes).toEqual(saved.nodes);
  });

  it('按持久化 order 恢复乱序入边，使编辑器编号与再次保存顺序一致', () => {
    const sources = ['first', 'second', 'third'].map((id) =>
      flowNode(id, 'image', {
        mode: 'source',
        assetId: `asset-${id}`,
        contentUrl: `/v1/assets/asset-${id}/versions/1/content`,
      }),
    );
    const target = flowNode('target', 'video');
    const document = canvasDocumentSchema.parse({
      revision: 7,
      nodes: [...sources, target],
      edges: [
        {
          id: 'edge-third',
          sourceNodeId: 'third',
          sourceHandle: 'output:image',
          targetNodeId: 'target',
          targetHandle: 'input:referenceImage',
          order: 2,
        },
        {
          id: 'edge-first',
          sourceNodeId: 'first',
          sourceHandle: 'output:image',
          targetNodeId: 'target',
          targetHandle: 'input:referenceImage',
          order: 0,
        },
        {
          id: 'edge-second',
          sourceNodeId: 'second',
          sourceHandle: 'output:image',
          targetNodeId: 'target',
          targetHandle: 'input:referenceImage',
          order: 1,
        },
      ],
    });

    const restored = fromCanvasDocument(document);
    expect(restored.edges.map((edge) => edge.source)).toEqual(['first', 'second', 'third']);
    expect(
      collectConnectedPromptAssets('target', restored.nodes, restored.edges).map((item) => [
        item.sourceNodeId,
        item.videoInputBindings?.[0]?.sortOrder,
      ]),
    ).toEqual([
      ['first', 0],
      ['second', 1],
      ['third', 2],
    ]);
    expect(
      toCanvasDocument(restored.nodes, restored.edges, document.revision).edges.map((edge) => [
        edge.sourceNodeId,
        edge.order,
      ]),
    ).toEqual([
      ['first', 0],
      ['second', 1],
      ['third', 2],
    ]);
  });

  it('恢复顺序时不移动其他输入槽位，并稳定保留缺失或相同 order 的旧边', () => {
    const nodes = [
      flowNode('first'),
      flowNode('second'),
      flowNode('other'),
      flowNode('target', 'video'),
      flowNode('other-target', 'video'),
    ];
    const edges: CanvasDocument['edges'] = [
      {
        id: 'second',
        sourceNodeId: 'second',
        sourceHandle: 'output:image',
        targetNodeId: 'target',
        targetHandle: 'input:referenceImage',
        order: 1,
      },
      {
        id: 'other-target',
        sourceNodeId: 'other',
        sourceHandle: 'output:image',
        targetNodeId: 'other-target',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
      {
        id: 'first',
        sourceNodeId: 'first',
        sourceHandle: 'output:image',
        targetNodeId: 'target',
        targetHandle: 'input:referenceImage',
        order: 0,
      },
    ];
    const document = canvasDocumentSchema.parse({ revision: 1, nodes, edges });
    expect(fromCanvasDocument(document).edges.map((edge) => edge.id)).toEqual([
      'first',
      'other-target',
      'second',
    ]);

    const sameOrder = { ...document, edges: edges.map((edge) => ({ ...edge, order: 0 })) };
    expect(fromCanvasDocument(sameOrder).edges.map((edge) => edge.id)).toEqual([
      'second',
      'other-target',
      'first',
    ]);
    const missingOrder = {
      ...document,
      edges: edges.map(({ order: _order, ...edge }) => edge),
    } as unknown as CanvasDocument;
    expect(fromCanvasDocument(missingOrder).edges.map((edge) => edge.id)).toEqual([
      'second',
      'other-target',
      'first',
    ]);
  });

  it('keeps node styles unchanged after content or manual size updates', () => {
    const node = flowNode('resized');
    node.width = 480;
    node.height = 300;
    node.style = { borderColor: '#18794e' };

    const limited = withNodeAutoGrowthLimit(node);

    expect(limited).toBe(node);
    expect(node.style).toEqual({ borderColor: '#18794e' });
  });

  it('为所有媒体的新节点补齐固定尺寸，运行结果不参与尺寸计算', () => {
    expect(DEFAULT_FLOW_NODE_WIDTH).toBe(230);
    expect(DEFAULT_FLOW_NODE_HEIGHT).toBe(216);

    for (const mediaType of ['text', 'image', 'audio', 'video'] as const) {
      const input = flowNode(`new-${mediaType}`, mediaType);
      const initialized = withNodeAutoGrowthLimit(input);
      expect(initialized).toMatchObject({
        width: DEFAULT_FLOW_NODE_WIDTH,
        height: DEFAULT_FLOW_NODE_HEIGHT,
      });
      expect(input).not.toHaveProperty('width');
      expect(input).not.toHaveProperty('height');
      const completed = {
        ...initialized,
        data: {
          ...initialized.data,
          prompt: '长文本'.repeat(2_000),
          resultAsset: { assetId: 'synthetic-result', version: 1 },
        },
      };
      expect(withNodeAutoGrowthLimit(completed)).toBe(completed);
      expect(completed.width).toBe(DEFAULT_FLOW_NODE_WIDTH);
      expect(completed.height).toBe(DEFAULT_FLOW_NODE_HEIGHT);
      expect(completed.style).toBeUndefined();
    }
  });

  it('恢复旧节点时逐项补齐缺失尺寸，并原样保留用户拖拽值和输入文档', () => {
    const document: CanvasDocument = {
      revision: 2,
      edges: [],
      nodes: [
        {
          id: 'legacy',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: '旧节点', mediaType: 'text', mode: 'source' },
        },
        {
          id: 'width-only',
          type: 'image',
          position: { x: 10, y: 10 },
          width: 487.5,
          data: { label: '宽度已保存', mediaType: 'image', mode: 'generate' },
        },
        {
          id: 'height-only',
          type: 'video',
          position: { x: 20, y: 20 },
          height: 297.25,
          data: { label: '高度已保存', mediaType: 'video', mode: 'generate' },
        },
      ],
    };
    const before = structuredClone(document);
    const recovered = fromCanvasDocument(document);
    expect(recovered.nodes.map(({ width, height }) => ({ width, height }))).toEqual([
      { width: DEFAULT_FLOW_NODE_WIDTH, height: DEFAULT_FLOW_NODE_HEIGHT },
      { width: 487.5, height: DEFAULT_FLOW_NODE_HEIGHT },
      { width: DEFAULT_FLOW_NODE_WIDTH, height: 297.25 },
    ]);
    const saved = toCanvasDocument(recovered.nodes, recovered.edges, document.revision);
    expect(saved.nodes).toEqual(document.nodes);
    expect(fromCanvasDocument(saved).nodes).toEqual(recovered.nodes);
    expect(document).toEqual(before);
  });

  it('persists node data and assigns independent input order per target port', () => {
    const document = toCanvasDocument(
      [
        flowNode('source-1', 'image', { runStatus: 'running', runProgress: 42 }),
        flowNode('source-2', 'image'),
        flowNode('target', 'video', {
          enabled: false,
          modelAlias: 'video-model',
          prompt: 'Animate the reference with a slow camera move',
          inferenceStrength: 'low',
        }),
      ],
      [
        flowEdge('edge-1', 'source-1', 'target', 'input:character'),
        flowEdge('edge-2', 'source-2', 'target', 'input:character'),
        flowEdge('edge-3', 'source-1', 'target', 'input:style'),
        flowEdge('edge-4', '', 'target'),
      ],
      8,
    );

    expect(document.revision).toBe(8);
    expect(document.nodes[0].data).not.toHaveProperty('runStatus');
    expect(document.nodes[0].data).not.toHaveProperty('runProgress');
    expect(document.nodes[2].data.modelAlias).toBe('video-model');
    expect(document.nodes[2].data.enabled).toBe(false);
    expect(document.nodes[2].data.prompt).toBe('Animate the reference with a slow camera move');
    expect(document.nodes[2].data.inferenceStrength).toBe('low');
    expect(document.edges).toEqual([
      {
        id: 'edge-1',
        sourceNodeId: 'source-1',
        sourceHandle: 'output:content',
        targetNodeId: 'target',
        targetHandle: 'input:character',
        order: 0,
      },
      {
        id: 'edge-2',
        sourceNodeId: 'source-2',
        sourceHandle: 'output:content',
        targetNodeId: 'target',
        targetHandle: 'input:character',
        order: 1,
      },
      {
        id: 'edge-3',
        sourceNodeId: 'source-1',
        sourceHandle: 'output:content',
        targetNodeId: 'target',
        targetHandle: 'input:style',
        order: 2,
      },
    ]);
  });

  it('跨输入口的入边按目标节点全局顺序编号，编号与固定资产行序一致', () => {
    const nodes = [
      flowNode('character-1', 'image', {
        mode: 'source',
        assetId: 'asset-c1',
        contentUrl: '/v1/assets/asset-c1/versions/1/content',
      }),
      flowNode('character-2', 'image', {
        mode: 'source',
        assetId: 'asset-c2',
        contentUrl: '/v1/assets/asset-c2/versions/1/content',
      }),
      flowNode('reference-1', 'image', {
        mode: 'source',
        assetId: 'asset-r1',
        contentUrl: '/v1/assets/asset-r1/versions/1/content',
      }),
      flowNode('target', 'video'),
    ];
    const edges = [
      flowEdge('edge-character-2', 'character-2', 'target', 'input:character'),
      flowEdge('edge-reference-1', 'reference-1', 'target', 'input:referenceImage'),
      flowEdge('edge-character-1', 'character-1', 'target', 'input:character'),
    ];

    const saved = toCanvasDocument(nodes, edges, 11);
    expect(saved.edges.map((edge) => [edge.targetHandle, edge.order])).toEqual([
      ['input:character', 0],
      ['input:referenceImage', 1],
      ['input:character', 2],
    ]);

    const restored = fromCanvasDocument(saved);
    expect(restored.edges.map((edge) => edge.id)).toEqual([
      'edge-character-2',
      'edge-reference-1',
      'edge-character-1',
    ]);
    expect(
      collectConnectedPromptAssets('target', restored.nodes, restored.edges).map(
        (item) => item.videoInputBindings?.[0]?.sortOrder,
      ),
    ).toEqual([0, 1, 2]);
  });

  it('persists React Flow node dimensions while omitting invalid runtime values', () => {
    const resized = flowNode('resized');
    resized.width = 360;
    resized.height = 260;
    const invalid = flowNode('invalid');
    invalid.width = Number.NaN;
    invalid.height = 0;

    const document = toCanvasDocument([resized, invalid], [], 1);

    expect(document.nodes[0]).toMatchObject({ width: 360, height: 260 });
    expect(document.nodes[1]).not.toHaveProperty('width');
    expect(document.nodes[1]).not.toHaveProperty('height');
  });

  it('keeps generated result metadata runtime-only', () => {
    const document = toCanvasDocument(
      [
        flowNode('target', 'image', {
          runStatus: 'succeeded',
          resultAsset: {
            assetId: 'asset-result',
            version: 2,
            contentUrl: '/v1/assets/asset-result/content',
          },
        }),
      ],
      [],
      9,
    );

    expect(document.nodes[0].data).not.toHaveProperty('resultAsset');
    expect(document.nodes[0].data).not.toHaveProperty('runStatus');
  });
});

describe('cycle detection', () => {
  it('detects an existing path from the proposed target back to the source', () => {
    const edges = [flowEdge('edge-1', 'a', 'b'), flowEdge('edge-2', 'b', 'c')];

    expect(wouldCreateCycle(edges, 'c', 'a')).toBe(true);
    expect(wouldCreateCycle(edges, 'a', 'c')).toBe(false);
    expect(wouldCreateCycle(edges, 'a', 'a')).toBe(true);
  });

  it('handles branching graphs without revisiting nodes', () => {
    const edges = [
      flowEdge('edge-1', 'a', 'b'),
      flowEdge('edge-2', 'a', 'c'),
      flowEdge('edge-3', 'c', 'd'),
    ];

    expect(wouldCreateCycle(edges, 'd', 'b')).toBe(false);
    expect(wouldCreateCycle(edges, 'd', 'a')).toBe(true);
  });
});

describe('clipboard graph transformations', () => {
  it('复制不改变原创建时间，粘贴为新节点时统一记录本次时间并可落盘', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-01T08:00:00.000Z'));
      const original = flowNode('source', 'image', { createdAt: '2026-09-01T08:00:00.000Z' });
      const legacy = flowNode('legacy');
      const clipboard = copyCanvasSelection(
        [
          { ...original, selected: true },
          { ...legacy, selected: true },
        ],
        [],
      );
      expect(clipboard.nodes[0].data.createdAt).toBe(original.data.createdAt);
      expect(clipboard.nodes[1].data).not.toHaveProperty('createdAt');
      let id = 0;
      const pasted = pasteCanvasClipboard(clipboard, () => String(++id));
      expect(pasted.nodes.map((node) => node.data.createdAt)).toEqual([
        '2026-10-01T08:00:00.000Z',
        '2026-10-01T08:00:00.000Z',
      ]);
      expect(pasted.nodes.map((node) => node.id)).toEqual(['node_copy_1', 'node_copy_2']);
      expect(original.data.createdAt).toBe('2026-09-01T08:00:00.000Z');
      expect(legacy.data).not.toHaveProperty('createdAt');
      expect(clipboard.nodes[0].data.createdAt).toBe(original.data.createdAt);
      expect(clipboard.nodes[1].data).not.toHaveProperty('createdAt');
      const restored = fromCanvasDocument(
        canvasDocumentSchema.parse(toCanvasDocument(pasted.nodes, [], 1)),
      );
      expect(restored.nodes[0].data.createdAt).toBe('2026-10-01T08:00:00.000Z');
      vi.setSystemTime(new Date('2026-10-01T08:01:00.000Z'));
      const pastedAgain = pasteCanvasClipboard(clipboard, () => String(++id));
      expect(pastedAgain.nodes[0].data.createdAt).toBe('2026-10-01T08:01:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('copies selected nodes and contained edges only', () => {
    const nodes = [flowNode('a'), flowNode('b'), flowNode('c')];
    nodes[1].selected = true;
    const clipboard = copyCanvasSelection(
      nodes,
      [flowEdge('inside', 'b', 'c'), flowEdge('outside', 'a', 'c')],
      'c',
    );

    expect(clipboard.nodes.map((node) => node.id)).toEqual(['b', 'c']);
    expect(clipboard.edges.map((edge) => edge.id)).toEqual(['inside']);
    expect(nodes[1].selected).toBe(true);
  });

  it('remaps pasted node and edge IDs while preserving graph links', () => {
    const clipboard = {
      nodes: [flowNode('a'), flowNode('b')],
      edges: [flowEdge('edge', 'a', 'b')],
    };
    const pasted = pasteCanvasClipboard(
      clipboard,
      (() => {
        let index = 0;
        return () => `id-${++index}`;
      })(),
      10,
    );

    expect(pasted.nodes.map((node) => node.id)).toEqual(['node_copy_id-1', 'node_copy_id-2']);
    expect(pasted.nodes.map((node) => node.position)).toEqual([
      { x: 20, y: 30 },
      { x: 20, y: 30 },
    ]);
    expect(pasted.edges).toEqual([
      expect.objectContaining({
        id: 'edge_copy_id-3',
        source: 'node_copy_id-1',
        target: 'node_copy_id-2',
      }),
    ]);
    expect(pasted.nodes.every((node) => node.selected)).toBe(true);
    expect(
      pasted.nodes.every(
        (node) =>
          node.width === DEFAULT_FLOW_NODE_WIDTH && node.height === DEFAULT_FLOW_NODE_HEIGHT,
      ),
    ).toBe(true);
  });

  it('粘贴保留用户手动尺寸，不回退到新节点尺寸', () => {
    const source = { ...flowNode('resized'), width: 620.5, height: 410.25 };
    const pasted = pasteCanvasClipboard({ nodes: [source], edges: [] }, () => 'copy');
    expect(pasted.nodes[0]).toMatchObject({ width: 620.5, height: 410.25 });
    expect(toCanvasDocument(pasted.nodes, [], 1).nodes[0]).toMatchObject({
      width: 620.5,
      height: 410.25,
    });
  });

  it('生成粘贴节点的新提及 ID，并保留资源身份与绑定', () => {
    const source = flowNode('source', 'text', {
      prompt: '@产品图',
      promptDocument: {
        version: 1,
        blocks: [
          { type: 'text', text: '参考 ' },
          {
            type: 'mention',
            mentionId: 'mention-original',
            assetId: 'asset-product',
            label: '产品图',
            mediaType: 'image',
            assetVersion: 3,
            binding: { entityName: '产品', semanticRole: 'style', scope: 'node' },
          },
        ],
      },
    });

    const pasted = pasteCanvasClipboard(
      { nodes: [source], edges: [] },
      (() => {
        let index = 0;
        return () => `stable-${++index}`;
      })(),
    );
    const document = pasted.nodes[0].data.promptDocument;
    expect(document?.blocks[1]).toMatchObject({
      type: 'mention',
      mentionId: 'mention_copy_stable-2',
      assetId: 'asset-product',
      assetVersion: 3,
      binding: { entityName: '产品', semanticRole: 'style', scope: 'node' },
    });
    expect(document?.blocks[1]).not.toMatchObject({ mentionId: 'mention-original' });
  });

  it('不会把提及绑定、参数中的凭据或临时路径带入剪贴板', () => {
    const source = flowNode('sensitive', 'text', {
      parameters: {
        apiKey: 'provider-secret',
        temperature: 0.2,
        signedUrl: 'https://signed.example.invalid/input',
      },
      promptDocument: {
        version: 1,
        blocks: [
          {
            type: 'mention',
            mentionId: 'mention-sensitive',
            assetId: 'asset-safe',
            label: '安全资源',
            mediaType: 'image',
            binding: {
              entityName: '角色',
              futureRole: 'appearance',
              apiKey: 'binding-secret',
              contentUrl: 'https://signed.example.invalid/binding',
              localPath: 'C:\\private\\binding.png',
            },
          },
        ],
      },
    });

    const serialized = serializeCanvasClipboard({ nodes: [source], edges: [] });
    expect(serialized).not.toContain('provider-secret');
    expect(serialized).not.toContain('binding-secret');
    expect(serialized).not.toContain('signed.example.invalid');
    expect(serialized).not.toContain('C:\\private\\binding.png');

    const parsed = parseCanvasClipboard(serialized);
    const data = parsed?.nodes[0]?.data as Record<string, any> | undefined;
    expect(data?.parameters).toEqual({ temperature: 0.2 });
    expect(data?.promptDocument?.blocks[0]).toMatchObject({
      binding: { entityName: '角色', futureRole: 'appearance' },
    });
    expect(data?.promptDocument?.blocks[0].binding).not.toHaveProperty('apiKey');
    expect(data?.promptDocument?.blocks[0].binding).not.toHaveProperty('contentUrl');
    expect(data?.promptDocument?.blocks[0].binding).not.toHaveProperty('localPath');
  });

  it('serializes a versioned browser payload and rejects unrelated text', () => {
    const clipboard = {
      nodes: [flowNode('a')],
      edges: [],
    };
    const serialized = serializeCanvasClipboard(clipboard);

    expect(parseCanvasClipboard(serialized)).toEqual(clipboard);
    expect(parseCanvasClipboard('plain text')).toBeUndefined();
    expect(
      parseCanvasClipboard(
        JSON.stringify({
          format: 'multimodal-canvas/clipboard',
          version: 99,
          nodes: [],
          edges: [],
        }),
      ),
    ).toBeUndefined();
  });

  it('rejects clipboard edges that reference nodes outside the snapshot', () => {
    const serialized = serializeCanvasClipboard({
      nodes: [flowNode('a')],
      edges: [flowEdge('edge', 'a', 'missing')],
    });

    expect(parseCanvasClipboard(serialized)).toBeUndefined();
  });

  it('removes runtime output metadata before copying or serializing', () => {
    const node = flowNode('result', 'image', {
      runStatus: 'succeeded',
      runProgress: 100,
      runError: 'old error',
      resultAsset: {
        assetId: 'asset-result',
        version: 3,
        contentUrl: '/v1/assets/asset-result/content',
      },
    });
    node.selected = true;

    const clipboard = copyCanvasSelection([node], []);
    expect(clipboard.nodes[0].data).not.toHaveProperty('runStatus');
    expect(clipboard.nodes[0].data).not.toHaveProperty('runProgress');
    expect(clipboard.nodes[0].data).not.toHaveProperty('runError');
    expect(clipboard.nodes[0].data).not.toHaveProperty('resultAsset');

    const parsed = parseCanvasClipboard(serializeCanvasClipboard(clipboard));
    expect(parsed?.nodes[0].data).not.toHaveProperty('resultAsset');
  });

  it('rejects duplicate IDs and mismatched node type/media type payloads', () => {
    const duplicateNodes = serializeCanvasClipboard({
      nodes: [flowNode('same'), flowNode('same')],
      edges: [],
    });
    expect(parseCanvasClipboard(duplicateNodes)).toBeUndefined();

    const mismatchedNode = flowNode('mismatch', 'image');
    mismatchedNode.type = 'video';
    expect(
      parseCanvasClipboard(serializeCanvasClipboard({ nodes: [mismatchedNode], edges: [] })),
    ).toBeUndefined();
  });

  it('rejects malformed enabled and dimension fields in clipboard payloads', () => {
    const node = flowNode('malformed');
    const payload = JSON.parse(serializeCanvasClipboard({ nodes: [node], edges: [] })) as {
      nodes: Array<Record<string, unknown>>;
    };
    payload.nodes[0].width = 20_001;
    expect(parseCanvasClipboard(JSON.stringify(payload))).toBeUndefined();

    payload.nodes[0].width = 200;
    (payload.nodes[0].data as Record<string, unknown>).enabled = 'yes';
    expect(parseCanvasClipboard(JSON.stringify(payload))).toBeUndefined();
  });
});
