import { describe, expect, it } from 'vitest';
import type { AssetFlowNode } from '../canvas-utils';
import { collectCanvasReferencedAssetIds, collectDeletableNodeAssets } from './node-delete-assets';

function node(id: string, data: Partial<AssetFlowNode['data']> = {}): AssetFlowNode {
  return {
    id,
    type: data.mediaType ?? 'image',
    position: { x: 0, y: 0 },
    data: {
      label: id,
      mediaType: 'image',
      mode: 'generate',
      ...data,
    },
  } as AssetFlowNode;
}

describe('collectDeletableNodeAssets', () => {
  it('将上传源资产归入 deletableAssetIds，生成产物归入 retainedGeneratedAssetIds', () => {
    const n1 = node('n1', { mode: 'source', assetId: 'asset-src-1' });
    const n2 = node('n2', {
      resultAsset: {
        assetId: 'asset-gen-2',
        version: 1,
        contentUrl: '/v1/assets/asset-gen-2/content',
        mimeType: 'image/png',
      },
    });
    const result = collectDeletableNodeAssets([n1, n2], [n1, n2]);
    expect(result).toEqual({
      deletableAssetIds: ['asset-src-1'],
      sharedAssetIds: [],
      retainedGeneratedAssetIds: ['asset-gen-2'],
    });
  });

  it('源节点指向已知生成资源（metadata.generated === true）时也保留不删', () => {
    const generatedSource = node('n-gen-src', { mode: 'source', assetId: 'asset-gen-src' });
    const uploadSource = node('n-up-src', { mode: 'source', assetId: 'asset-up-src' });
    const knownAssets = [
      { id: 'asset-gen-src', metadata: { generated: true } },
      { id: 'asset-up-src', metadata: {} },
    ];
    expect(
      collectDeletableNodeAssets(
        [generatedSource, uploadSource],
        [generatedSource, uploadSource],
        undefined,
        knownAssets,
      ),
    ).toEqual({
      deletableAssetIds: ['asset-up-src'],
      sharedAssetIds: [],
      retainedGeneratedAssetIds: ['asset-gen-src'],
    });
  });

  it('保留被其他未删除节点通过 resourceRefs、promptDocument、imageEditSource 引用的上传素材', () => {
    const sharedByRef = node('del-1', { mode: 'source', assetId: 'asset-ref' });
    const sharedByMention = node('del-2', {
      resultAsset: {
        assetId: 'asset-mention',
        version: 1,
        contentUrl: '/v1/assets/asset-mention/content',
        mimeType: 'image/png',
      },
    });
    const sharedByEdit = node('del-3', { mode: 'source', assetId: 'asset-edit' });
    const exclusiveUpload = node('del-4', { mode: 'source', assetId: 'asset-exclusive-upload' });
    const exclusiveGenerated = node('del-5', {
      resultAsset: {
        assetId: 'asset-exclusive-gen',
        version: 1,
        contentUrl: '/v1/assets/asset-exclusive-gen/content',
        mimeType: 'image/png',
      },
    });

    const keepRef = node('keep-1', {
      resourceRefs: [{ id: 'ref-1', name: '参考图', assetId: 'asset-ref', mediaType: 'image' }],
    });
    const keepMention = node('keep-2', {
      promptDocument: {
        version: 1,
        blocks: [
          {
            type: 'mention',
            mentionId: 'mention-1',
            assetId: 'asset-mention',
            mediaType: 'image',
            label: '参考',
          },
        ],
      },
    });
    const keepEdit = node('keep-3', {
      imageEditSource: { sourceNodeId: 'del-3', assetId: 'asset-edit', version: 1 },
    });

    const result = collectDeletableNodeAssets(
      [sharedByRef, sharedByMention, sharedByEdit, exclusiveUpload, exclusiveGenerated],
      [
        sharedByRef,
        sharedByMention,
        sharedByEdit,
        exclusiveUpload,
        exclusiveGenerated,
        keepRef,
        keepMention,
        keepEdit,
      ],
    );

    expect(result).toEqual({
      deletableAssetIds: ['asset-exclusive-upload'],
      sharedAssetIds: ['asset-ref', 'asset-edit'],
      retainedGeneratedAssetIds: ['asset-mention', 'asset-exclusive-gen'],
    });
  });

  it('历史运行产物统一放入 retainedGeneratedAssetIds，不会随节点删除被销毁', () => {
    const failedLatest = node('n-failed-latest', {
      runStatus: 'failed',
      resultAsset: undefined,
    });
    const rerunNode = node('n-rerun', {
      resultAsset: {
        assetId: 'asset-latest',
        version: 1,
        contentUrl: '/v1/assets/asset-latest/content',
        mimeType: 'image/png',
      },
    });
    const survivingNode = node('keep-ref', {
      resourceRefs: [
        { id: 'ref-old', name: '旧图引用', assetId: 'asset-old-shared', mediaType: 'image' },
      ],
    });
    const historical = new Map<string, ReadonlySet<string>>([
      ['n-failed-latest', new Set(['asset-prev-success'])],
      ['n-rerun', new Set(['asset-old-exclusive', 'asset-old-shared', 'asset-latest'])],
    ]);

    expect([...collectCanvasReferencedAssetIds([failedLatest, rerunNode, survivingNode])]).toEqual([
      'asset-latest',
      'asset-old-shared',
    ]);
    expect(
      collectDeletableNodeAssets(
        [failedLatest, rerunNode],
        [failedLatest, rerunNode, survivingNode],
        historical,
      ),
    ).toEqual({
      deletableAssetIds: [],
      sharedAssetIds: [],
      retainedGeneratedAssetIds: [
        'asset-prev-success',
        'asset-latest',
        'asset-old-exclusive',
        'asset-old-shared',
      ],
    });
  });
});
