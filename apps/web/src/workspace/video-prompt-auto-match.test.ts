import { describe, expect, it } from 'vitest';
import type { Asset, NodeResourceRef, PromptDocument } from '@multimodal-canvas/domain';
import { renderPromptDocument } from '@multimodal-canvas/domain';

import type { AssetFlowNode } from '../canvas-utils';
import {
  collectConnectedPromptAssets,
  createConnectedResourceReferenceId,
  type ConnectedPromptAsset,
} from './connected-prompt-assets';
import { autoMatchVideoPromptReferences } from './video-prompt-auto-match';
import { previewVideoPrompt } from './video-prompt-preview';

function makeConnectedAsset(
  overrides: Partial<ConnectedPromptAsset> &
    Pick<ConnectedPromptAsset, 'id' | 'name' | 'mediaType'>,
): ConnectedPromptAsset {
  return {
    assetVersion: 1,
    status: 'ready',
    ...overrides,
  };
}

function makeAsset(overrides: Partial<Asset> & Pick<Asset, 'id' | 'name' | 'mediaType'>): Asset {
  return {
    latestVersion: 1,
    contentUrl: `/api/assets/${overrides.id}/content?version=1`,
    mimeType:
      overrides.mediaType === 'image'
        ? 'image/png'
        : overrides.mediaType === 'video'
          ? 'video/mp4'
          : overrides.mediaType === 'audio'
            ? 'audio/mpeg'
            : 'text/plain',
    sizeBytes: 128,
    status: 'ready',
    tags: [],
    ...overrides,
  };
}

const sourceName = '城门来源';
const referenceAlias = '雨夜替身';
const fileNamedImage = makeAsset({
  id: 'gate-image',
  name: '2.png',
  mediaType: 'image',
  latestVersion: 9,
  contentUrl: '/v1/assets/gate-image/versions/9/content',
});

function manualVideoConnections(assets: Asset[], savedName?: string) {
  const sources: AssetFlowNode[] = assets.map((asset) => ({
    id: `source-${asset.id}`,
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: sourceName,
      mediaType: 'image',
      mode: 'source',
      assetId: asset.id,
      mimeType: asset.mimeType,
      contentUrl: `/v1/assets/${asset.id}/versions/2/content`,
    },
  }));
  const resourceRefs: NodeResourceRef[] = [];
  if (savedName) {
    resourceRefs.push({
      id: `ordered:${createConnectedResourceReferenceId(sources[0]!.id, fileNamedImage.id)}`,
      assetId: fileNamedImage.id,
      assetVersion: 2,
      mediaType: 'image',
      name: savedName,
    });
  }
  const target: AssetFlowNode = {
    id: 'video-target',
    type: 'video',
    position: { x: 120, y: 0 },
    data: {
      label: '视频目标',
      mediaType: 'video',
      mode: 'generate',
      videoMode: 'omni_reference',
      resourceRefs,
    },
  };
  const edges = sources.map(({ id }) => ({
    id: `edge-${id}`,
    source: id,
    target: target.id,
    sourceHandle: 'output:image',
    targetHandle: 'input:referenceImage',
  }));
  return {
    assets,
    resourceRefs,
    connectedAssets: collectConnectedPromptAssets(target.id, [...sources, target], edges, assets),
  };
}

describe('autoMatchVideoPromptReferences', () => {
  it('一并匹配资源栏中的图片、视频和音频，排除文本资源并保留纯文本原名', () => {
    const connectedAssets: ConnectedPromptAsset[] = [
      makeConnectedAsset({ id: 'img-hero', name: '江迟.png', mediaType: 'image', assetVersion: 2 }),
      makeConnectedAsset({
        id: 'vid-bg',
        name: '雨夜街景.mp4',
        mediaType: 'video',
        assetVersion: 3,
      }),
      makeConnectedAsset({
        id: 'aud-bgm',
        name: '紧张弦乐.mp3',
        mediaType: 'audio',
        assetVersion: 1,
      }),
      makeConnectedAsset({
        id: 'txt-script',
        name: '剧本备注.txt',
        mediaType: 'text',
        assetVersion: 1,
      }),
    ];
    const resourceRefs: NodeResourceRef[] = [
      { id: 'r1', assetId: 'img-hero', assetVersion: 2, mediaType: 'image', name: '江迟' },
      { id: 'r2', assetId: 'vid-bg', assetVersion: 3, mediaType: 'video', name: '雨夜街景' },
      { id: 'r3', assetId: 'aud-bgm', assetVersion: 1, mediaType: 'audio', name: '紧张弦乐' },
      { id: 'r4', assetId: 'txt-script', assetVersion: 1, mediaType: 'text', name: '剧本备注' },
    ];
    const document: PromptDocument = {
      version: 1,
      blocks: [
        {
          type: 'text',
          text: '江迟走进雨夜街景，江迟回头看了一眼。参考剧本备注。\n声音：紧张弦乐响起。',
        },
      ],
    };

    const result = autoMatchVideoPromptReferences({
      document,
      connectedAssets,
      resourceRefs,
    });

    expect(result.insertedCount).toBe(4);
    expect(result.skippedAmbiguousNames).toEqual([]);
    expect(result.skippedUnavailableNames).toEqual([]);
    const mentions = result.document.blocks.filter((block) => block.type === 'mention');
    expect(mentions).toHaveLength(4);
    expect(mentions.map((mention) => [mention.assetId, mention.mediaType, mention.inline])).toEqual(
      [
        ['img-hero', 'image', true],
        ['vid-bg', 'video', true],
        ['img-hero', 'image', true],
        ['aud-bgm', 'audio', true],
      ],
    );
    for (const mention of mentions) {
      expect(mention.entityName).toBeUndefined();
    }
    expect(renderPromptDocument(result.document)).toBe(
      ' 江迟走进 雨夜街景， 江迟回头看了一眼。参考剧本备注。\n声音： 紧张弦乐响起。',
    );

    const preview = previewVideoPrompt(
      result.document,
      { modelAlias: 'wan3.0-video', videoMode: 'omni_reference' },
      connectedAssets,
      resourceRefs,
    );
    expect(preview).toBe(
      '图1 江迟走进视频1 雨夜街景，图1 江迟回头看了一眼。参考剧本备注。\n声音：音频1 紧张弦乐响起。',
    );
  });

  it('跳过台词对白引号内的内容，支持「…」、『…』和“…”以及未闭合引号容错', () => {
    const connectedAssets = [
      makeConnectedAsset({ id: 'img-a', name: '江迟.png', mediaType: 'image' }),
      makeConnectedAsset({ id: 'img-b', name: '客厅.png', mediaType: 'image' }),
    ];
    const document: PromptDocument = {
      version: 1,
      blocks: [
        {
          type: 'text',
          text: '江迟站在客厅里，低声说：「江迟不在客厅」，又喊『客厅的江迟』，旁边写着“江迟”。',
        },
      ],
    };

    const result = autoMatchVideoPromptReferences({ document, connectedAssets });
    expect(result.insertedCount).toBe(2);
    expect(renderPromptDocument(result.document)).toBe(
      ' 江迟站在 客厅里，低声说：「江迟不在客厅」，又喊『客厅的江迟』，旁边写着“江迟”。',
    );

    const unclosed: PromptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: '「江迟\n客厅出现江迟' }],
    };
    const unclosedResult = autoMatchVideoPromptReferences({
      document: unclosed,
      connectedAssets,
    });
    expect(unclosedResult.insertedCount).toBe(3);
  });

  it('长名优先匹配、英文按词边界匹配', () => {
    const connectedAssets = [
      makeConnectedAsset({ id: 'img-short', name: '林薇.png', mediaType: 'image' }),
      makeConnectedAsset({ id: 'img-long', name: '林薇礼服.png', mediaType: 'image' }),
      makeConnectedAsset({ id: 'img-en', name: 'Hero.png', mediaType: 'image' }),
    ];
    const document: PromptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: '林薇礼服穿在林薇身上，SuperHero 与 Hero 同框。' }],
    };

    const result = autoMatchVideoPromptReferences({ document, connectedAssets });
    expect(result.insertedCount).toBe(3);
    const mentions = result.document.blocks.filter((block) => block.type === 'mention');
    expect(mentions.map((mention) => mention.assetId)).toEqual(['img-long', 'img-short', 'img-en']);
    expect(renderPromptDocument(result.document)).toBe(
      ' 林薇礼服穿在 林薇身上，SuperHero 与  Hero 同框。',
    );
  });

  it('重复点击幂等，不重复叠插已有前置或兼容后置引用', () => {
    const connectedAssets = [
      makeConnectedAsset({ id: 'img-a', name: '江迟.png', mediaType: 'image' }),
      makeConnectedAsset({ id: 'img-b', name: '陈念.png', mediaType: 'image' }),
    ];
    const initial: PromptDocument = {
      version: 1,
      blocks: [
        {
          type: 'mention',
          mentionId: 'existing-1',
          assetId: 'img-a',
          assetVersion: 1,
          mediaType: 'image',
          label: '江迟',
          inline: true,
        },
        { type: 'text', text: ' 江迟看着陈念，陈念转身，陈念 ' },
        {
          type: 'mention',
          mentionId: 'existing-2',
          assetId: 'img-b',
          assetVersion: 1,
          mediaType: 'image',
          label: '陈念',
          inline: true,
        },
      ],
    };

    const first = autoMatchVideoPromptReferences({ document: initial, connectedAssets });
    expect(first.insertedCount).toBe(2);
    expect(renderPromptDocument(first.document)).toBe(' 江迟看着 陈念， 陈念转身，陈念 ');

    const second = autoMatchVideoPromptReferences({ document: first.document, connectedAssets });
    expect(second.insertedCount).toBe(0);
    expect(second.document).toBe(first.document);
  });

  it.each([
    ['裸连线', undefined, false, sourceName],
    ['旧文件名引用', '2.png', false, sourceName],
    ['旧文件名提及', undefined, true, sourceName],
    ['独立别名', referenceAlias, true, referenceAlias],
  ] as const)(
    '%s：只匹配当前可见连线名，固定 v2 且重复匹配幂等',
    (_case, savedName, hasLegacyMention, expectedName) => {
      const input = manualVideoConnections([fileNamedImage], savedName);
      const connected = input.connectedAssets[0]!;
      expect(connected).toMatchObject({
        id: fileNamedImage.id,
        name: '2.png',
        assetVersion: 2,
        contentUrl: '/v1/assets/gate-image/versions/2/content',
      });
      if (savedName === referenceAlias) {
        expect(connected).toMatchObject({ referenceName: referenceAlias });
        expect(connected).not.toHaveProperty('sourceDisplayName');
      } else {
        expect(connected).toMatchObject({ sourceDisplayName: sourceName });
        if (savedName) expect(connected).toHaveProperty('referenceName', '2.png');
      }
      const identity = { assetId: fileNamedImage.id, assetVersion: 2, mediaType: 'image' } as const;
      const legacyMentions: PromptDocument['blocks'] = hasLegacyMention
        ? [{ type: 'mention', mentionId: 'legacy', ...identity, label: '2.png', inline: true }]
        : [];
      const text = `记录：${sourceName}、${referenceAlias}、2.png。`;
      const document: PromptDocument = {
        version: 1,
        blocks: [...legacyMentions, { type: 'text', text }],
      };

      const first = autoMatchVideoPromptReferences({ ...input, document });

      expect(first.insertedCount).toBe(1);
      expect(first.skippedAmbiguousNames).toEqual([]);
      expect(first.document.blocks.filter((block) => block.type === 'mention')).toMatchObject([
        ...legacyMentions,
        { ...identity, label: expectedName, inline: true },
      ]);
      const expectedText = text.replace(expectedName, ` ${expectedName}`);
      expect(renderPromptDocument(first.document)).toBe(expectedText);

      const second = autoMatchVideoPromptReferences({ ...input, document: first.document });
      expect(second.insertedCount).toBe(0);
      expect(second.document).toBe(first.document);
    },
  );

  it('不同文件的手动来源节点同名时跳过，并且不回退匹配隐藏文件名', () => {
    const otherImage = makeAsset({ id: 'other-image', name: '3.png', mediaType: 'image' });
    const input = manualVideoConnections([fileNamedImage, otherImage]);
    const document: PromptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: `记录：${sourceName}、2.png、3.png。` }],
    };

    const result = autoMatchVideoPromptReferences({ ...input, document });

    expect(result.skippedAmbiguousNames).toEqual([sourceName]);
    expect(result.insertedCount).toBe(0);
    expect(result.document).toBe(document);
  });

  it('跳过重名和版本缺失或已归档的不可用资源，并支持独立挂载资料池与别名', () => {
    const assets: Asset[] = [
      makeAsset({
        id: 'archived-asset',
        name: '旧背景.png',
        mediaType: 'image',
        status: 'archived',
      }),
      makeAsset({
        id: 'attached-asset',
        name: '道具原始名.png',
        mediaType: 'image',
        latestVersion: 4,
      }),
    ];
    const resourceRefs: NodeResourceRef[] = [
      {
        id: 'ref-attached',
        assetId: 'attached-asset',
        assetVersion: 4,
        mediaType: 'image',
        name: '折扇',
        attached: true,
      },
    ];
    const connectedAssets: ConnectedPromptAsset[] = [
      makeConnectedAsset({ id: 'dup-1', name: '重名角.png', mediaType: 'image', assetVersion: 1 }),
      makeConnectedAsset({ id: 'dup-2', name: '重名角.png', mediaType: 'image', assetVersion: 2 }),
      makeConnectedAsset({
        id: 'no-ver',
        name: '未确认图.png',
        mediaType: 'image',
        assetVersion: undefined,
        versionUnavailable: true,
      }),
      makeConnectedAsset({
        id: 'archived-asset',
        name: '旧背景.png',
        mediaType: 'image',
        assetVersion: 1,
      }),
    ];
    const document: PromptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: '重名角拿着折扇站在未确认图和旧背景前。' }],
    };

    const result = autoMatchVideoPromptReferences({
      document,
      assets,
      connectedAssets,
      resourceRefs,
    });

    expect(result.insertedCount).toBe(1);
    expect(result.skippedAmbiguousNames).toEqual(['重名角']);
    expect(result.skippedUnavailableNames).toEqual(['未确认图', '旧背景']);
    expect(renderPromptDocument(result.document)).toBe('重名角拿着 折扇站在未确认图和旧背景前。');
  });

  it('自动匹配未连线的画布节点名称，返回首次命中顺序的来源节点 ID 并跳过对白引号', () => {
    const canvasAssets: ConnectedPromptAsset[] = [
      makeConnectedAsset({
        id: 'canvas-hall',
        sourceNodeId: 'node-hall',
        name: 'hall_v2.png',
        referenceName: '玄关',
        mediaType: 'image',
        assetVersion: 3,
      }),
      makeConnectedAsset({
        id: 'canvas-dining',
        sourceNodeId: 'node-dining',
        name: 'dining.png',
        referenceName: '餐桌与客厅角',
        mediaType: 'image',
        assetVersion: 2,
      }),
      makeConnectedAsset({
        id: 'canvas-note',
        sourceNodeId: 'node-note',
        name: '备注.txt',
        referenceName: '分镜备注',
        mediaType: 'text',
        assetVersion: 1,
      }),
    ];
    const document: PromptDocument = {
      version: 1,
      blocks: [
        {
          type: 'text',
          text: '晨曦在餐桌与客厅角起身，走进玄关并低声说：「玄关真安静」。玄关灯亮起，参考分镜备注。',
        },
      ],
    };

    const first = autoMatchVideoPromptReferences({ document, canvasAssets });
    expect(first.insertedCount).toBe(3);
    expect(first.matchedCanvasSourceNodeIds).toEqual(['node-dining', 'node-hall']);
    expect(first.skippedAmbiguousNames).toEqual([]);
    expect(first.skippedUnavailableNames).toEqual([]);
    expect(renderPromptDocument(first.document)).toBe(
      '晨曦在 餐桌与客厅角起身，走进 玄关并低声说：「玄关真安静」。 玄关灯亮起，参考分镜备注。',
    );

    const second = autoMatchVideoPromptReferences({ document: first.document, canvasAssets });
    expect(second.insertedCount).toBe(0);
    expect(second.matchedCanvasSourceNodeIds).toEqual([]);
  });

  it('当前节点资源优先于同名画布节点，不会用画布节点覆盖当前节点别名或版本', () => {
    const connectedAssets: ConnectedPromptAsset[] = [
      makeConnectedAsset({
        id: 'node-bound-hall',
        sourceNodeId: 'node-bound',
        name: 'hall.png',
        referenceName: '玄关',
        mediaType: 'image',
        assetVersion: 1,
      }),
    ];
    const canvasAssets: ConnectedPromptAsset[] = [
      makeConnectedAsset({
        id: 'canvas-other-hall',
        sourceNodeId: 'node-other',
        name: 'other-hall.png',
        referenceName: '玄关',
        mediaType: 'image',
        assetVersion: 5,
      }),
    ];
    const document: PromptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: '镜头推向玄关。' }],
    };

    const result = autoMatchVideoPromptReferences({ document, connectedAssets, canvasAssets });
    expect(result.insertedCount).toBe(1);
    expect(result.matchedCanvasSourceNodeIds).toEqual([]);
    expect(result.document.blocks.filter((block) => block.type === 'mention')).toMatchObject([
      { assetId: 'node-bound-hall', assetVersion: 1, label: '玄关', inline: true },
    ]);
  });

  it('画布重名或无版本节点仅在正文被提及时跳过并汇报，未提及不污染提示', () => {
    const canvasAssets: ConnectedPromptAsset[] = [
      makeConnectedAsset({
        id: 'dup-canvas-1',
        sourceNodeId: 'n1',
        name: 'a.png',
        referenceName: '图片生成节点 1',
        mediaType: 'image',
        assetVersion: 1,
      }),
      makeConnectedAsset({
        id: 'dup-canvas-2',
        sourceNodeId: 'n2',
        name: 'b.png',
        referenceName: '图片生成节点 1',
        mediaType: 'image',
        assetVersion: 2,
      }),
      makeConnectedAsset({
        id: 'no-ver-canvas',
        sourceNodeId: 'n3',
        name: 'c.png',
        referenceName: '待生成空节点',
        mediaType: 'image',
        assetVersion: undefined,
      }),
      makeConnectedAsset({
        id: 'good-canvas',
        sourceNodeId: 'n4',
        name: 'd.png',
        referenceName: '玄关',
        mediaType: 'image',
        assetVersion: 2,
      }),
    ];

    const unmentioned = autoMatchVideoPromptReferences({
      document: { version: 1, blocks: [{ type: 'text', text: '镜头切到玄关。' }] },
      canvasAssets,
    });
    expect(unmentioned.insertedCount).toBe(1);
    expect(unmentioned.skippedAmbiguousNames).toEqual([]);
    expect(unmentioned.skippedUnavailableNames).toEqual([]);

    const mentioned = autoMatchVideoPromptReferences({
      document: {
        version: 1,
        blocks: [{ type: 'text', text: '图片生成节点 1 和待生成空节点出现在玄关。' }],
      },
      canvasAssets,
    });
    expect(mentioned.insertedCount).toBe(1);
    expect(mentioned.matchedCanvasSourceNodeIds).toEqual(['n4']);
    expect(mentioned.skippedAmbiguousNames).toEqual(['图片生成节点 1']);
    expect(mentioned.skippedUnavailableNames).toEqual(['待生成空节点']);
    expect(mentioned.unavailableCanvasSourceNodeIds).toEqual(['n3']);
  });

  it('已连线来源节点改名后，即使正文已有旧名称提及也按最新节点标题匹配', () => {
    const connectedAssets: ConnectedPromptAsset[] = [
      makeConnectedAsset({
        id: 'hero-img',
        sourceNodeId: 'source-hero',
        name: '2.png',
        sourceDisplayName: '新玄关',
        mediaType: 'image',
        assetVersion: 2,
      }),
    ];
    const document: PromptDocument = {
      version: 1,
      blocks: [
        {
          type: 'mention',
          mentionId: 'legacy-hero',
          assetId: 'hero-img',
          assetVersion: 2,
          mediaType: 'image',
          label: '旧玄关',
          inline: true,
        },
        { type: 'text', text: ' 镜头回到新玄关，不匹配旧玄关。' },
      ],
    };

    const result = autoMatchVideoPromptReferences({ document, connectedAssets });
    expect(result.insertedCount).toBe(1);
    expect(result.document.blocks.filter((block) => block.type === 'mention')).toMatchObject([
      { assetId: 'hero-img', assetVersion: 2, label: '旧玄关' },
      { assetId: 'hero-img', assetVersion: 2, label: '新玄关', inline: true },
    ]);
  });

  it('带媒体扩展名的画布节点标题在唯一安全时匹配去后缀正文，且忽略纯数字短名', () => {
    const canvasAssets: ConnectedPromptAsset[] = [
      makeConnectedAsset({
        id: 'girl',
        sourceNodeId: 'node-girl',
        name: '大肥鱼女主.png',
        referenceName: '大肥鱼女主.png',
        mediaType: 'image',
        assetVersion: 1,
      }),
      makeConnectedAsset({
        id: 'num',
        sourceNodeId: 'node-num',
        name: '2.png',
        referenceName: '2.png',
        mediaType: 'image',
        assetVersion: 1,
      }),
    ];
    const document: PromptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: '大肥鱼女主看向大肥鱼女主.png，持续 2 秒。' }],
    };

    const result = autoMatchVideoPromptReferences({ document, canvasAssets });
    expect(result.insertedCount).toBe(2);
    expect(result.matchedCanvasSourceNodeIds).toEqual(['node-girl']);
    expect(renderPromptDocument(result.document)).toBe(
      ' 大肥鱼女主看向 大肥鱼女主.png，持续 2 秒。',
    );
  });
});
