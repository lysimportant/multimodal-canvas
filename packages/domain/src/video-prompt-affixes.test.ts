import { describe, expect, it } from 'vitest';

import {
  canvasDocumentSchema,
  getEffectivePromptDocument,
  nodeDataSchema,
  renderPromptDocument,
  withVideoPromptAffixes,
  type PromptDocument,
} from './index';

const videoNodeData = { label: '视频节点', mediaType: 'video', mode: 'generate' } as const;

describe('视频提示词首尾字段', () => {
  it('通过画布 JSON 往返独立保存首尾文字和正文', () => {
    const data = {
      ...videoNodeData,
      videoPromptPrefix: ' 前置第一行\n前置第二行 ',
      videoPromptSuffix: '\n后置文字\n',
      promptDocument: getEffectivePromptDocument({ prompt: '正文' }),
    };
    const document = canvasDocumentSchema.parse({
      revision: 1,
      nodes: [{ id: 'node-1', type: 'video', position: { x: 0, y: 0 }, data }],
      edges: [],
    });

    expect(canvasDocumentSchema.parse(JSON.parse(JSON.stringify(document))).nodes[0].data).toEqual(
      data,
    );
  });

  it('旧节点无需首尾字段', () => {
    expect(nodeDataSchema.parse(videoNodeData)).toEqual(videoNodeData);
  });
});

describe('withVideoPromptAffixes', () => {
  const document = getEffectivePromptDocument({ prompt: '正文第一行\n正文第二行' });

  it.each([
    [{}, document],
    [{ videoPromptPrefix: ' \n\t', videoPromptSuffix: '' }, document],
  ])('没有有效的首尾文字时复用原文档', (data, original) => {
    expect(withVideoPromptAffixes(original, data)).toBe(original);
  });

  it.each([
    [{ videoPromptPrefix: ' 前置 ' }, '前置\n正文第一行\n正文第二行'],
    [{ videoPromptSuffix: '\n后置\n' }, '正文第一行\n正文第二行\n后置'],
    [
      { videoPromptPrefix: ' 前置一\n前置二 ', videoPromptSuffix: ' 后置一\n后置二 ' },
      '前置一\n前置二\n正文第一行\n正文第二行\n后置一\n后置二',
    ],
  ])('按位置拼接文字并保留各段内的换行', (data, expected) => {
    expect(renderPromptDocument(withVideoPromptAffixes(document, data))).toBe(expected);
  });

  it.each([
    [{ videoPromptPrefix: '前置' }, '前置'],
    [{ videoPromptSuffix: '后置' }, '后置'],
    [{ videoPromptPrefix: '前置', videoPromptSuffix: '后置' }, '前置\n后置'],
  ])('正文只有空白时只分隔实际参与的文字', (data, expected) => {
    const empty = getEffectivePromptDocument({ prompt: ' \n\t' });
    expect(renderPromptDocument(withVideoPromptAffixes(empty, data))).toBe(expected);
    expect(empty.blocks).toEqual([{ type: 'text', text: ' \n\t' }]);
  });

  it('仅有执行专用提及时仍保留提及并按空正文分隔', () => {
    const reference = {
      type: 'mention',
      mentionId: 'reference',
      assetId: 'video-1',
      assetVersion: 3,
      label: '运镜参考',
      mediaType: 'video',
      inline: true,
      executionOnly: true,
    } as const;
    const result = withVideoPromptAffixes(
      { version: 1, blocks: [reference] },
      { videoPromptPrefix: '前置', videoPromptSuffix: '后置' },
    );

    expect(renderPromptDocument(result)).toBe('前置\n后置');
    expect(result.blocks[1]).toBe(reference);
  });

  it('接近文档上限时合并相邻文本，保留所有文字和原文档', () => {
    const body: PromptDocument = {
      version: 1,
      blocks: Array.from({ length: 2_000 }, () => ({ type: 'text', text: '字' })),
    };
    const result = withVideoPromptAffixes(body, {
      videoPromptPrefix: '前',
      videoPromptSuffix: '后',
    });
    expect(renderPromptDocument(result)).toBe(`前\n${'字'.repeat(2_000)}\n后`);
    expect(body.blocks).toHaveLength(2_000);
    expect(body.blocks[0]).toEqual({ type: 'text', text: '字' });
  });

  it('引用无法合并时明确报错，不截断资源', () => {
    const body: PromptDocument = {
      version: 1,
      blocks: Array.from({ length: 2_000 }, (_, index) => ({
        type: 'mention',
        mentionId: `m${index}`,
        label: '图',
        assetId: 'image',
        mediaType: 'image',
      })),
    };
    expect(() => withVideoPromptAffixes(body, { videoPromptSuffix: '后' })).toThrow('超过 2000');
    expect(body.blocks).toHaveLength(2_000);
  });

  it('保留正文块、固定版本、内联与执行专用提及以及原有顺序', () => {
    const original: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '镜头对准' },
        {
          type: 'mention',
          mentionId: 'actor',
          assetId: 'portrait-1',
          assetVersion: 2,
          label: '角色',
          mediaType: 'image',
          inline: true,
          semanticRole: 'character',
        },
        { type: 'text', text: '，采用' },
        {
          type: 'mention',
          mentionId: 'reference',
          assetId: 'video-1',
          assetVersion: 3,
          label: '运镜参考',
          mediaType: 'video',
          inline: true,
          executionOnly: true,
        },
      ],
    };
    const savedBlocks = [...original.blocks];

    const result = withVideoPromptAffixes(original, {
      videoPromptPrefix: '前置',
      videoPromptSuffix: '后置',
    });

    expect(result.blocks).toEqual([
      { type: 'text', text: '前置\n' },
      ...savedBlocks,
      { type: 'text', text: '\n后置' },
    ]);
    savedBlocks.forEach((block, index) => expect(result.blocks[index + 1]).toBe(block));
    expect(original.blocks).toEqual(savedBlocks);
  });
});
