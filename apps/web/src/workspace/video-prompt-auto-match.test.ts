import { describe, expect, it } from 'vitest';
import type { Asset, NodeResourceRef, PromptDocument } from '@multimodal-canvas/domain';
import { renderPromptDocument } from '@multimodal-canvas/domain';

import type { ConnectedPromptAsset } from './connected-prompt-assets';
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
});
