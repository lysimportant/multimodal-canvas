import { describe, expect, it } from 'vitest';

import type { Asset } from '@multimodal-canvas/domain';
import type { AssetFlowNode, FlowEdge } from '../canvas-utils';
import {
  collectCanvasPromptAssets,
  collectConnectedPromptAssets,
  createSelectedNodesPromptDocument,
  missingReferenceAssetVersions,
} from './connected-prompt-assets';

const parent = {
  id: 'node_parent',
  type: 'image',
  position: { x: 0, y: 0 },
  data: {
    label: '原图',
    mediaType: 'image',
    mode: 'generate',
    resultAsset: {
      assetId: 'asset_result',
      version: 2,
      contentUrl: '/v1/assets/asset_result/versions/2/content',
      mimeType: 'image/png',
    },
  },
} as AssetFlowNode;

const child = {
  id: 'node_child',
  type: 'image',
  position: { x: 120, y: 0 },
  data: {
    label: '修改 原图',
    mediaType: 'image',
    mode: 'generate',
    imageEditSource: { sourceNodeId: 'node_parent', assetId: 'asset_result', version: 2 },
  },
} as AssetFlowNode;

describe('missingReferenceAssetVersions', () => {
  function source(nodeId: string, assetId: string): AssetFlowNode {
    return {
      ...parent,
      id: nodeId,
      data: {
        label: nodeId,
        mediaType: 'image',
        mode: 'source',
        assetId,
        contentUrl: `/v1/assets/${assetId}/content`,
      },
    };
  }

  function catalogAsset(id: string, latestVersion?: number): Asset {
    return {
      id,
      name: id,
      mediaType: 'image',
      mimeType: 'image/png',
      status: 'ready',
      sizeBytes: 1,
      tags: [],
      latestVersion,
      contentUrl: `/v1/assets/${id}/content`,
    };
  }

  it('保留资产首次出现顺序、最后一个可补齐来源和目录首条记录', () => {
    const unknownResult: AssetFlowNode = {
      ...parent,
      id: 'unknown-result',
      data: { ...parent.data, resultAsset: { assetId: 'unversioned-result' } },
    };
    expect(
      missingReferenceAssetVersions(
        [
          source('first-a', 'a'),
          source('first-b', 'b'),
          source('first-c', 'c'),
          source('last-a', 'a'),
          parent,
          unknownResult,
        ],
        [catalogAsset('a'), catalogAsset('a', 7), catalogAsset('c', 3), catalogAsset('c')],
      ),
    ).toEqual([
      { sourceNodeId: 'last-a', assetId: 'a', label: 'last-a' },
      { sourceNodeId: 'first-b', assetId: 'b', label: 'first-b' },
    ]);
  });

  it('没有待检查来源时跳过目录，单一目标命中即停止查找', () => {
    let reads = 0;
    const catalog = [catalogAsset('a', 7), catalogAsset('b')].map((asset) => ({
      ...asset,
      get id() {
        reads += 1;
        return asset.id;
      },
    }));

    expect(missingReferenceAssetVersions([parent], catalog)).toEqual([]);
    expect(reads).toBe(0);
    expect(missingReferenceAssetVersions([source('first-a', 'a')], catalog)).toEqual([]);
    expect(reads).toBe(1);
  });

  it('为 1,000 个待检查来源仅扫描目录一次', () => {
    let reads = 0;
    const sources = Array.from({ length: 1_000 }, (_, index) =>
      source(`node-${index}`, `asset-${index}`),
    );
    const catalog = sources
      .map((_, index) => catalogAsset(`asset-${index}`, index % 2 === 0 ? 1 : undefined))
      .reverse()
      .map((asset) => ({
        ...asset,
        get id() {
          reads += 1;
          return asset.id;
        },
      }));

    const missing = missingReferenceAssetVersions(sources, catalog);

    expect(reads).toBe(catalog.length);
    expect(missing.map((target) => target.sourceNodeId)).toEqual(
      sources.filter((_, index) => index % 2 === 1).map((candidate) => candidate.id),
    );
  });
});

describe('collectConnectedPromptAssets', () => {
  it('停用来源不进入资源条，重复有效图片仍保留独立角色绑定', () => {
    const target = { ...child, data: { ...child.data, mediaType: 'video' as const } };
    const disabled = { ...parent, id: 'disabled', data: { ...parent.data, enabled: false } };
    const edges = [
      {
        id: 'disabled',
        source: disabled.id,
        target: child.id,
        targetHandle: 'input:referenceImage',
      },
      {
        id: 'reference',
        source: parent.id,
        target: child.id,
        targetHandle: 'input:referenceImage',
      },
      { id: 'first', source: parent.id, target: child.id, targetHandle: 'input:firstFrame' },
    ];
    const items = collectConnectedPromptAssets(child.id, [disabled, parent, target], edges);
    expect(items).toHaveLength(1);
    expect(items[0].sourceNodeId).toBe(parent.id);
    expect(items[0].videoInputBindings).toEqual([
      { nodeId: parent.id, role: 'referenceImage', sortOrder: 1 },
      { nodeId: parent.id, role: 'firstFrame', sortOrder: 2 },
    ]);
    expect(collectConnectedPromptAssets(child.id, [disabled, target], [edges[0]])).toEqual([]);
  });

  it('同资产但版本未知的不同来源不会合并或借用目录最新版', () => {
    const sources = ['unknown-a', 'unknown-b'].map((id) => ({
      ...parent,
      id,
      data: { ...parent.data, resultAsset: { assetId: 'asset_result' } },
    }));
    const items = collectConnectedPromptAssets(
      child.id,
      [...sources, child],
      sources.map((source) => ({
        id: source.id,
        source: source.id,
        target: child.id,
        targetHandle: 'input:referenceImage',
      })),
    );
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.versionUnavailable && item.contentUrl === undefined)).toBe(
      true,
    );
  });

  it('生成结果缺少版本时不借用目录最新版本来伪造冻结身份', () => {
    const source = {
      ...parent,
      data: {
        ...parent.data,
        resultAsset: { assetId: 'asset_result', contentUrl: '/v1/assets/asset_result/content' },
      },
    };
    const catalog = {
      id: 'asset_result',
      name: 'generated',
      mediaType: 'image',
      mimeType: 'image/png',
      status: 'ready',
      sizeBytes: 1,
      tags: [],
      latestVersion: 9,
      contentUrl: '/v1/assets/asset_result/versions/9/content',
    } as Asset;
    const result = collectConnectedPromptAssets(
      child.id,
      [source, child],
      [{ id: 'input', source: parent.id, target: child.id, targetHandle: 'input:referenceImage' }],
      [catalog],
    );
    expect(result[0].assetVersion).toBeUndefined();
  });

  it('同名来源按节点连线和资产版本解析，冻结版本的预览不读取目录最新内容', () => {
    const second = {
      ...parent,
      id: 'other-source',
      data: { ...parent.data, resultAsset: { assetId: 'other-asset', version: 1 } },
    };
    const historical = {
      ...parent,
      id: 'historical-source',
      data: { ...parent.data, resultAsset: { assetId: 'asset_result', version: 1 } },
    };
    const sources = [parent, second, historical];
    const edges = sources.map((source) => ({
      id: source.id,
      source: source.id,
      target: child.id,
      targetHandle: 'input:referenceImage',
    }));
    const assets = [
      {
        id: 'asset_result',
        name: '同名',
        mediaType: 'image',
        mimeType: 'image/png',
        status: 'ready',
        sizeBytes: 1,
        tags: [],
        latestVersion: 9,
        contentUrl: '/v1/assets/asset_result/versions/9/content',
      },
    ] as Asset[];
    const result = collectConnectedPromptAssets(child.id, [...sources, child], edges, assets);
    expect(result.map((asset) => [asset.id, asset.assetVersion])).toEqual([
      ['asset_result', 2],
      ['other-asset', 1],
      ['asset_result', 1],
    ]);
    expect(result[0].contentUrl).toBe('/v1/assets/asset_result/versions/2/content');
    expect(result[2].contentUrl).toBe('/v1/assets/asset_result/versions/1/content');
  });

  it('目标引用已冻结的历史版本不被更新后的来源节点或目录覆盖', () => {
    const target = {
      ...child,
      data: {
        ...child.data,
        resourceRefs: [
          {
            id: 'connected:asset_result',
            assetId: 'asset_result',
            mediaType: 'image' as const,
            name: '良',
            assetVersion: 1,
          },
        ],
      },
    };
    const result = collectConnectedPromptAssets(
      child.id,
      [parent, target],
      [{ id: 'input', source: parent.id, target: child.id, targetHandle: 'input:referenceImage' }],
    );
    expect(result[0]).toMatchObject({
      id: 'asset_result',
      assetVersion: 1,
      referenceName: '良',
      contentUrl: '/v1/assets/asset_result/versions/1/content',
    });
  });

  it('目标节点的连线别名独立于源名称，断开连线后不留下资源', () => {
    const namedChild = {
      ...child,
      data: {
        ...child.data,
        resourceRefs: [
          {
            id: 'connected:asset_result',
            assetId: 'asset_result',
            mediaType: 'image' as const,
            name: '主角',
          },
        ],
      },
    };
    const edges = [
      { id: 'ref', source: parent.id, target: child.id, targetHandle: 'input:content' },
    ] as FlowEdge[];
    expect(collectConnectedPromptAssets(child.id, [parent, namedChild], edges)[0]).toMatchObject({
      id: 'asset_result',
      name: '原图',
      referenceName: '主角',
    });
    expect(collectConnectedPromptAssets(child.id, [parent, namedChild], [])).toEqual([]);
    expect(parent.data.label).toBe('原图');
  });
  it('兼容导入的引用身份，同时优先读取连线别名', () => {
    const legacyReference = {
      id: 'imported-reference',
      assetId: 'asset_result',
      mediaType: 'image' as const,
      name: '旧别名',
      assetVersion: 2,
    };
    const namedChild = {
      ...child,
      data: { ...child.data, resourceRefs: [legacyReference] },
    };
    const edges = [
      { id: 'ref', source: parent.id, target: child.id, targetHandle: 'input:content' },
    ] as FlowEdge[];
    expect(
      collectConnectedPromptAssets(child.id, [parent, namedChild], edges)[0]?.referenceName,
    ).toBe('旧别名');
    namedChild.data.resourceRefs.push({
      ...legacyReference,
      id: 'connected:asset_result',
      name: '主角',
    });
    expect(
      collectConnectedPromptAssets(child.id, [parent, namedChild], edges)[0]?.referenceName,
    ).toBe('主角');
  });

  it('does not put imageEdit originals into the prompt resource strip', () => {
    const edges = [
      {
        id: 'edge_edit',
        source: 'node_parent',
        target: 'node_child',
        targetHandle: 'input:imageEdit',
      },
    ] as FlowEdge[];
    expect(collectConnectedPromptAssets('node_child', [parent, child], edges)).toEqual([]);
  });

  it('fills generated result URLs so connected prompt inputs can preview', () => {
    const ref = {
      ...parent,
      id: 'node_ref',
      data: { ...parent.data, label: '参考图' },
    } as AssetFlowNode;
    const edges = [
      {
        id: 'edge_ref',
        source: 'node_ref',
        target: 'node_child',
        targetHandle: 'input:content',
      },
    ] as FlowEdge[];
    expect(collectConnectedPromptAssets('node_child', [ref, child], edges)).toEqual([
      {
        id: 'asset_result',
        sourceNodeId: 'node_ref',
        name: '参考图',
        assetVersion: 2,
        mediaType: 'image',
        contentUrl: '/v1/assets/asset_result/versions/2/content',
        mimeType: 'image/png',
        status: 'ready',
        sizeBytes: 0,
        tags: [],
      },
    ]);
  });

  it('prefers catalog identity when the connected result is a project asset', () => {
    const assets = [
      {
        id: 'asset_upload',
        name: 'catalog.png',
        mediaType: 'image',
        mimeType: 'image/png',
        sizeBytes: 12,
        status: 'ready',
        contentUrl: '/v1/assets/asset_upload/content',
        tags: ['ref'],
      },
    ] as Asset[];
    const source = {
      id: 'node_upload',
      type: 'image',
      position: { x: 0, y: 0 },
      data: {
        label: '上传图',
        mediaType: 'image',
        mode: 'source',
        assetId: 'asset_upload',
        contentUrl: '/v1/assets/asset_upload/content',
        mimeType: 'image/png',
      },
    } as AssetFlowNode;
    const edges = [
      {
        id: 'edge_content',
        source: 'node_upload',
        target: 'node_child',
        targetHandle: 'input:content',
      },
    ] as FlowEdge[];
    expect(
      collectConnectedPromptAssets('node_child', [source, child], edges, assets)[0],
    ).toMatchObject({
      id: 'asset_upload',
      name: 'catalog.png',
      status: 'ready',
      contentUrl: '/v1/assets/asset_upload/content',
    });
  });
});

/** 选区创建只绑定真实资产，正文、版本和来源节点都不可被替换。 */
describe('createSelectedNodesPromptDocument', () => {
  it('按资产和版本去重，同名不同身份及不同历史版本都保留', () => {
    const sources: AssetFlowNode[] = [
      parent,
      { ...parent, id: 'duplicate' },
      {
        ...parent,
        id: 'historical',
        data: { ...parent.data, resultAsset: { assetId: 'asset_result', version: 1 } },
      },
      {
        ...parent,
        id: 'another',
        data: { ...parent.data, resultAsset: { assetId: 'different-asset', version: 2 } },
      },
    ];
    const before = structuredClone(sources);
    const document = createSelectedNodesPromptDocument(sources, []);
    const mentions = document.blocks.filter((block) => block.type === 'mention');
    expect(mentions.map(({ assetId, assetVersion }) => [assetId, assetVersion])).toEqual([
      ['asset_result', 2],
      ['asset_result', 1],
      ['different-asset', 2],
    ]);
    expect(new Set(mentions.map((mention) => mention.mentionId)).size).toBe(3);
    expect(mentions.every((mention) => mention.label === parent.data.label)).toBe(true);
    expect(sources).toEqual(before);
  });

  it('四种媒体均保留结构化身份，不将来源提示词当成已生成素材', () => {
    const sources = (['text', 'image', 'audio', 'video'] as const).map((mediaType) => ({
      ...parent,
      id: mediaType,
      type: mediaType,
      data: {
        ...parent.data,
        mediaType,
        prompt: '不能复制的来源指令',
        resultAsset: { assetId: mediaType + '-asset', version: 3 },
      },
    }));
    const document = createSelectedNodesPromptDocument(sources, []);
    expect(
      document.blocks.filter((block) => block.type === 'mention').map((block) => block.mediaType),
    ).toEqual(['text', 'image', 'audio', 'video']);
    expect(JSON.stringify(document)).not.toContain('不能复制');
  });

  it('上传来源采用当前展示版本，没有版本 URL 时才用目录明确版本', () => {
    const catalog = {
      id: 'uploaded',
      name: '上传',
      mediaType: 'image',
      status: 'ready',
      latestVersion: 9,
    } as Asset;
    const source: AssetFlowNode = {
      ...parent,
      data: {
        label: '上传图片',
        mediaType: 'image',
        mode: 'source',
        assetId: 'uploaded',
        contentUrl: '/v1/assets/uploaded/versions/4/content',
      },
    };
    expect(createSelectedNodesPromptDocument([source], [catalog]).blocks[0]).toMatchObject({
      assetVersion: 4,
    });
    expect(
      createSelectedNodesPromptDocument(
        [{ ...source, data: { ...source.data, contentUrl: undefined } }],
        [catalog],
      ).blocks[0],
    ).toMatchObject({ assetVersion: 9 });
  });

  it('手动保存后的资源身份不被旧生成结果替代', () => {
    const source = {
      ...parent,
      data: {
        ...parent.data,
        manualOutput: true,
        assetId: 'manual',
        contentUrl: '/v1/assets/manual/versions/5/content',
      },
    };
    expect(createSelectedNodesPromptDocument([source], []).blocks[0]).toMatchObject({
      assetId: 'manual',
      assetVersion: 5,
    });
  });

  it('空素材、未归档文字和版本不明均整次拒绝，不返回部分引用或借用生成结果最新版', () => {
    const empty: AssetFlowNode = {
      ...parent,
      data: {
        label: '空节点',
        mediaType: 'text',
        mode: 'generate',
        prompt: '只有文字，没有真实素材',
      },
    };
    expect(() => createSelectedNodesPromptDocument([], [])).toThrow('请先选择');
    expect(() => createSelectedNodesPromptDocument([parent, empty], [])).toThrow('空节点');
    const unknown = {
      ...parent,
      data: { ...parent.data, resultAsset: { assetId: 'asset_result' } },
    };
    expect(() =>
      createSelectedNodesPromptDocument(
        [unknown],
        [{ id: 'asset_result', mediaType: 'image', status: 'ready', latestVersion: 99 } as Asset],
      ),
    ).toThrow('版本未知');
  });

  it.each([
    { status: 'failed' },
    { status: 'ready', archivedAt: '2026-10-01T00:00:00.000Z' },
    { status: 'ready', mediaType: 'audio' },
  ])('不使用不可用或类型不符的资源：%j', (override) => {
    const asset = { id: 'asset_result', mediaType: 'image', ...override } as Asset;
    expect(() => createSelectedNodesPromptDocument([parent], [asset])).toThrow('资源不可用');
  });

  it('manualOutput 上传且保存未版本化 contentUrl 的图片节点连向图生图节点时可从目录解析版本并带出预览地址', () => {
    const uploadedNode: AssetFlowNode = {
      ...parent,
      id: 'uploaded-generate-node',
      data: {
        label: '图片生成节点 24',
        mediaType: 'image',
        mode: 'generate',
        manualOutput: true,
        assetId: 'asset_uploaded_manual',
        contentUrl: '/v1/assets/asset_uploaded_manual/content',
        mimeType: 'image/png',
      },
    };
    const img2imgNode: AssetFlowNode = {
      id: 'img2img-node',
      type: 'image',
      position: { x: 240, y: 0 },
      data: { label: '图片生成节点 25', mediaType: 'image', mode: 'generate' },
    };
    const catalog: Asset = {
      id: 'asset_uploaded_manual',
      name: '角色上传图.png',
      mediaType: 'image',
      mimeType: 'image/png',
      sizeBytes: 2048,
      status: 'ready',
      contentUrl: '/v1/assets/asset_uploaded_manual/content',
      latestVersion: 2,
      tags: [],
    };
    const items = collectConnectedPromptAssets(
      img2imgNode.id,
      [uploadedNode, img2imgNode],
      [
        {
          id: 'edge-img2img',
          source: uploadedNode.id,
          target: img2imgNode.id,
          sourceHandle: 'output:image',
          targetHandle: 'input:content',
        },
      ],
      [catalog],
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'asset_uploaded_manual',
      assetVersion: 2,
      contentUrl: '/v1/assets/asset_uploaded_manual/versions/2/content',
    });
    expect(items[0].versionUnavailable).toBeUndefined();
    expect(createSelectedNodesPromptDocument([uploadedNode], [catalog]).blocks[0]).toMatchObject({
      assetId: 'asset_uploaded_manual',
      assetVersion: 2,
    });
  });
});

describe('collectCanvasPromptAssets', () => {
  it('排除当前节点、停用节点、归档资源和未知版本生成节点，并按资产和版本去重保留不同版本', () => {
    const activeV2: AssetFlowNode = {
      id: 'node_v2',
      type: 'image',
      position: { x: 0, y: 0 },
      data: {
        label: '角色 v2',
        mediaType: 'image',
        mode: 'generate',
        resultAsset: {
          assetId: 'asset_char',
          version: 2,
          contentUrl: '/v1/assets/asset_char/versions/2/content',
          mimeType: 'image/png',
        },
      },
    };
    const duplicateV2: AssetFlowNode = {
      ...activeV2,
      id: 'node_v2_dup',
      data: { ...activeV2.data, label: '角色 v2 副本' },
    };
    const activeV1: AssetFlowNode = {
      ...activeV2,
      id: 'node_v1',
      data: {
        ...activeV2.data,
        label: '角色 v1',
        resultAsset: {
          assetId: 'asset_char',
          version: 1,
          contentUrl: '/v1/assets/asset_char/versions/1/content',
          mimeType: 'image/png',
        },
      },
    };
    const disabledNode: AssetFlowNode = {
      ...activeV2,
      id: 'node_disabled',
      data: {
        ...activeV2.data,
        label: '已停用',
        enabled: false,
        resultAsset: { assetId: 'asset_disabled', version: 1 },
      },
    };
    const archivedNode: AssetFlowNode = {
      ...activeV2,
      id: 'node_archived',
      data: {
        ...activeV2.data,
        label: '已归档',
        resultAsset: { assetId: 'asset_archived', version: 1 },
      },
    };
    const unknownGenNode: AssetFlowNode = {
      ...activeV2,
      id: 'node_unknown_gen',
      data: {
        ...activeV2.data,
        label: '未知版本生成节点',
        resultAsset: { assetId: 'asset_unknown' },
      },
    };
    const selfNode: AssetFlowNode = {
      ...activeV2,
      id: 'node_self',
      data: {
        ...activeV2.data,
        label: '当前节点',
        resultAsset: { assetId: 'asset_self', version: 1 },
      },
    };
    const sourceNode: AssetFlowNode = {
      id: 'node_source',
      type: 'image',
      position: { x: 100, y: 0 },
      data: {
        label: '上传场景图',
        mediaType: 'image',
        mode: 'source',
        assetId: 'asset_source',
      },
    };
    const catalog: Asset[] = [
      {
        id: 'asset_archived',
        name: '归档图',
        mediaType: 'image',
        mimeType: 'image/png',
        sizeBytes: 10,
        status: 'archived',
        tags: [],
        contentUrl: '/v1/assets/asset_archived/versions/1/content',
        latestVersion: 1,
      },
      {
        id: 'asset_source',
        name: 'scene.png',
        mediaType: 'image',
        mimeType: 'image/png',
        sizeBytes: 2048,
        status: 'ready',
        tags: ['场景'],
        contentUrl: '/v1/assets/asset_source/content',
        latestVersion: 3,
      },
      {
        id: 'asset_unknown',
        name: 'unknown.png',
        mediaType: 'image',
        mimeType: 'image/png',
        sizeBytes: 10,
        status: 'ready',
        tags: [],
        contentUrl: '/v1/assets/asset_unknown/content',
        latestVersion: 9,
      },
    ];

    const result = collectCanvasPromptAssets(
      selfNode.id,
      [
        selfNode,
        activeV2,
        duplicateV2,
        activeV1,
        disabledNode,
        archivedNode,
        unknownGenNode,
        sourceNode,
      ],
      catalog,
    );
    expect(result.map((item) => [item.id, item.assetVersion, item.referenceName])).toEqual([
      ['asset_char', 2, '角色 v2'],
      ['asset_char', 1, '角色 v1'],
      ['asset_source', 3, '上传场景图'],
    ]);
    expect(result[2].contentUrl).toBe('/v1/assets/asset_source/versions/3/content');
  });
});
