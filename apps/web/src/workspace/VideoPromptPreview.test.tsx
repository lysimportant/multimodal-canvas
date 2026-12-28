import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfigProvider } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset, PromptDocument } from '@multimodal-canvas/domain';
import { useState } from 'react';
import type { ConnectedPromptAsset } from './connected-prompt-assets';
import { NodeQuickEditor, type NodeQuickEditorProps } from './NodeQuickEditor';
import type { VideoPromptReferenceContext } from './video-prompt-reference-labels';
import { VideoPromptPreview } from './VideoPromptPreview';
import { readInlinePrompt, selectInlinePrompt } from '../InlinePromptInput';

function PreviewEditor({
  nodeId,
  value,
  promptDocument,
  videoReferenceContext,
  onDocumentChange,
  onApplyAutoMatchReferences,
  onResolveCanvasAssetVersions,
  connectedAssets,
  canvasAssets,
  models = [],
  credentialId,
}: {
  nodeId: string;
  value: string;
  promptDocument?: PromptDocument;
  videoReferenceContext?: VideoPromptReferenceContext;
  onDocumentChange?: (document: PromptDocument) => void;
  onApplyAutoMatchReferences?: NodeQuickEditorProps['onApplyAutoMatchReferences'];
  onResolveCanvasAssetVersions?: NodeQuickEditorProps['onResolveCanvasAssetVersions'];
  connectedAssets?: ConnectedPromptAsset[];
  canvasAssets?: ConnectedPromptAsset[];
  ariaLabel?: string;
  models?: NodeQuickEditorProps['models'];
  credentialId?: string;
}) {
  return (
    <NodeQuickEditor
      node={{
        id: nodeId,
        type: videoReferenceContext ? 'video' : 'image',
        position: { x: 0, y: 0 },
        data: {
          label: '预览测试',
          mediaType: videoReferenceContext ? 'video' : 'image',
          mode: 'generate',
          prompt: value,
          promptDocument,
          modelAlias: videoReferenceContext?.modelAlias,
          videoMode: videoReferenceContext?.videoMode,
          credentialId,
        },
      }}
      models={models}
      connectedAssets={connectedAssets}
      canvasAssets={canvasAssets}
      busy={false}
      onPromptDocumentChange={onDocumentChange}
      onApplyAutoMatchReferences={onApplyAutoMatchReferences}
      onResolveCanvasAssetVersions={onResolveCanvasAssetVersions}
      onModelChange={vi.fn()}
      onInferenceStrengthChange={vi.fn()}
      onRun={vi.fn()}
    />
  );
}

beforeEach(() => vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('禁止网络'))));
afterEach(() => {
  cleanup();
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe('视频真实提示词入口', () => {
  it.each([
    [
      'matched',
      'selected',
      {
        version: 1,
        adapter: 'seedance-video',
        tokenSyntax: 'numbered-media',
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
      },
      true,
    ],
    [
      'different credential',
      'other',
      {
        version: 1,
        adapter: 'seedance-video',
        tokenSyntax: 'numbered-media',
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
      },
      false,
    ],
    [
      'invalid contract',
      'selected',
      {
        version: 1,
        adapter: 'seedance-video',
        tokenSyntax: 'numbered-media',
        maxImages: 30,
        maxVideos: 10,
        maxAudios: 10,
        unrecognized: true,
      },
      false,
    ],
  ])('仅采用相同凭据的有效能力声明：%s', (_name, credentialId, videoReferences, accepted) => {
    render(
      <PreviewEditor
        nodeId="video"
        value=""
        credentialId="selected"
        videoReferenceContext={{
          modelAlias: 'arbitrary-channel-alias',
          videoMode: 'omni_reference',
        }}
        models={[
          {
            id: 'arbitrary-channel-alias',
            name: '渠道模型',
            mediaTypes: ['video'],
            credentialId,
            capabilities: { videoReferences },
          },
        ]}
        promptDocument={{
          version: 1,
          blocks: [
            {
              type: 'mention',
              mentionId: 'hero',
              assetId: 'hero',
              assetVersion: 1,
              mediaType: 'image',
              label: 'hero',
              inline: true,
            },
          ],
        }}
      />,
    );
    expect(typeof accepted).toBe('boolean');
    fireEvent.click(screen.getByRole('button', { name: '真提示词' }));
    // 能力声明不再拦截预览：无论声明是否可用都按通用编号展示，与真实提交一致。
    expect(screen.getByLabelText('真实提示词正文')).toHaveTextContent('Image 1');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('读取未回写父层的最新输入，可通过键盘打开关闭且不提交', async () => {
    const user = userEvent.setup();
    const onDocumentChange = vi.fn();
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <PreviewEditor
          nodeId="video"
          value=""
          ariaLabel="提示词"
          videoReferenceContext={{ modelAlias: 'wan3.0-video', videoMode: 'omni_reference' }}
          onDocumentChange={onDocumentChange}
          promptDocument={{
            version: 1,
            blocks: [
              {
                type: 'mention',
                mentionId: 'hero',
                assetId: 'hero',
                assetVersion: 1,
                mediaType: 'image',
                label: 'hero',
                inline: true,
              },
              { type: 'text', text: '走进房间👩🏽‍🚀' },
            ],
          }}
        />
      </ConfigProvider>,
    );
    const input = screen.getByRole('textbox', { name: '提示词' });
    input.focus();
    selectInlinePrompt(input, readInlinePrompt(input).length);
    await user.keyboard('。转身');
    const edits = onDocumentChange.mock.calls.length;
    const trigger = screen.getByRole('button', { name: '真提示词' });
    expect(trigger.closest('.node-quick-editor-run-group')).not.toBeNull();
    expect(trigger).toHaveAttribute('title', '真提示词');
    expect(trigger).toHaveTextContent('真提示词');
    // 内联缩略图的隐藏标签 hero 不在正文里，组合表情只占一个字。
    expect(screen.getByText('8 字')).toHaveClass('node-quick-editor-prompt-count');
    trigger.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: '真实提示词' });
    expect(within(dialog).getByLabelText('真实提示词正文')).toHaveTextContent(
      '图1走进房间👩🏽‍🚀。转身',
    );
    expect(onDocumentChange).toHaveBeenCalledTimes(edits);
    await user.click(within(dialog).getByRole('button', { name: '关闭真实提示词' }));
    expect(screen.queryByRole('dialog', { name: '真实提示词' })).not.toBeInTheDocument();
  });

  it('空输入显示空状态，其他类型的输入框不显示入口', () => {
    const { rerender } = render(
      <PreviewEditor nodeId="video" value="" videoReferenceContext={{}} />,
    );
    expect(screen.getByText('0 字')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '真提示词' }));
    expect(screen.getByRole('status')).toHaveTextContent('输入框中暂无提示词');
    expect(screen.queryByRole('button', { name: '复制完整提示词' })).not.toBeInTheDocument();
    rerender(<PreviewEditor nodeId="image" value="图片提示词" />);
    expect(screen.queryByRole('button', { name: '真提示词' })).not.toBeInTheDocument();
    expect(screen.getByText('5 字')).toBeInTheDocument();
  });

  it('版本缺失时展示错误且不显示猜测的正文', () => {
    render(
      <PreviewEditor
        nodeId="video"
        value=""
        videoReferenceContext={{ modelAlias: 'wan3.0-video' }}
        promptDocument={{
          version: 1,
          blocks: [
            {
              type: 'mention',
              mentionId: 'missing',
              assetId: 'missing',
              label: 'missing',
              mediaType: 'image',
              inline: true,
            },
          ],
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '真提示词' }));
    expect(screen.getByRole('alert')).toHaveTextContent('版本尚未确定');
    expect(screen.queryByLabelText('真实提示词正文')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '复制完整提示词' })).not.toBeInTheDocument();
  });
});

describe('复制完整提示词', () => {
  const draft: PromptDocument = {
    version: 1,
    blocks: [
      { type: 'text', text: '镜头一\n\n' },
      {
        type: 'mention',
        mentionId: 'hero',
        assetId: 'hero',
        assetVersion: 1,
        mediaType: 'image',
        label: 'hero',
        inline: true,
      },
      { type: 'text', text: '转身\n镜头二' },
    ],
  };
  const expected = '镜头一\n\n图1转身\n镜头二';

  function openPreview(clipboard?: Clipboard['writeText']) {
    vi.stubGlobal(
      'navigator',
      new Proxy(window.navigator, {
        get(target, key) {
          if (key === 'clipboard') return clipboard ? { writeText: clipboard } : undefined;
          return Reflect.get(target, key, target);
        },
      }),
    );
    render(
      <ConfigProvider theme={{ token: { motion: false } }}>
        <VideoPromptPreview document={draft} context={{ modelAlias: 'wan3.0-video' }} />
      </ConfigProvider>,
    );
    const trigger = screen.getByRole('button', { name: '真提示词' });
    fireEvent.click(trigger);
    const dialog = within(screen.getByRole('dialog', { name: '真实提示词' }));
    const body = dialog.getByLabelText('真实提示词正文');
    expect(body.textContent).toBe(expected);
    return { trigger, dialog, body };
  }

  it('精确复制多行正文和引用编号，关闭后清除反馈', async () => {
    const clipboard = vi.fn<Clipboard['writeText']>().mockResolvedValue();
    const { trigger, dialog } = openPreview(clipboard);
    fireEvent.click(dialog.getByRole('button', { name: '复制完整提示词' }));
    expect(clipboard).toHaveBeenCalledExactlyOnceWith(expected);
    expect(await dialog.findByText('已复制完整提示词。')).toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: '关闭真实提示词' }));
    fireEvent.click(trigger);
    const reopened = within(screen.getByRole('dialog', { name: '真实提示词' }));
    expect(reopened.queryByText('已复制完整提示词。')).not.toBeInTheDocument();
    expect(reopened.getByLabelText('真实提示词正文').textContent).toBe(expected);
  });

  it.each(['不可用', '拒绝'] as const)('剪贴板%s时选中正文并提示手动复制', async (state) => {
    const clipboard =
      state === '拒绝'
        ? vi.fn<Clipboard['writeText']>().mockRejectedValue(new Error('剪贴板权限被拒绝'))
        : undefined;
    const { dialog, body } = openPreview(clipboard);
    fireEvent.click(dialog.getByRole('button', { name: '复制完整提示词' }));
    expect(await dialog.findByText(/已选中正文.*手动复制/)).toBeInTheDocument();
    expect(dialog.queryByText('已复制完整提示词。')).not.toBeInTheDocument();
    expect(body).toHaveFocus();
    expect(window.getSelection()?.toString()).toBe(expected);
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])('正文聚焦时全选仅包含正文 %o', (modifiers) => {
    const { body } = openPreview();
    body.focus();
    expect(fireEvent.keyDown(body, { key: 'a', ...modifiers })).toBe(false);
    const selection = window.getSelection()!;
    expect(selection.toString()).toBe(expected);
    expect(selection.getRangeAt(0).commonAncestorContainer).toBe(body);
  });
});

describe('视频自动引用入口', () => {
  function openPendingAutoMatch() {
    let resolveVersions!: (assets: readonly Asset[]) => void;
    const versions = new Promise<readonly Asset[]>((resolve) => {
      resolveVersions = resolve;
    });
    const onResolveCanvasAssetVersions = vi.fn(() => versions);
    const onDocumentChange = vi.fn<(document: PromptDocument) => void>();
    const onApplyAutoMatchReferences = vi.fn();
    const editor = render(
      <PreviewEditor
        nodeId="video"
        value=""
        promptDocument={{ version: 1, blocks: [{ type: 'text', text: '镜头切到玄关。' }] }}
        canvasAssets={[
          {
            id: 'hall-asset',
            sourceNodeId: 'node-hall',
            name: 'hall.png',
            referenceName: '玄关',
            mediaType: 'image',
            status: 'ready',
          },
        ]}
        connectedAssets={[
          {
            id: 'overhead-asset',
            name: '俯拍参考',
            mediaType: 'image',
            assetVersion: 7,
            status: 'ready',
          },
        ]}
        videoReferenceContext={{ modelAlias: 'wan3.0-video', videoMode: 'omni_reference' }}
        onDocumentChange={onDocumentChange}
        onApplyAutoMatchReferences={onApplyAutoMatchReferences}
        onResolveCanvasAssetVersions={onResolveCanvasAssetVersions}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '自动引用' }));
    expect(onResolveCanvasAssetVersions).toHaveBeenCalledExactlyOnceWith(['node-hall']);
    async function finishVersionLookup() {
      await act(async () =>
        resolveVersions([
          {
            id: 'hall-asset',
            name: 'hall.png',
            mediaType: 'image',
            mimeType: 'image/png',
            sizeBytes: 128,
            status: 'ready',
            tags: [],
            contentUrl: '/v1/assets/hall-asset/content',
            latestVersion: 2,
          },
        ]),
      );
    }
    return { ...editor, onDocumentChange, onApplyAutoMatchReferences, finishVersionLookup };
  }

  it('仅在视频节点显示自动引用，并提示匹配提示词与关联画布节点的用途', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <PreviewEditor
        nodeId="video"
        value="江迟走进房间"
        videoReferenceContext={{ modelAlias: 'wan3.0-video' }}
        onDocumentChange={vi.fn()}
      />,
    );
    const autoMatch = screen.getByRole('button', { name: '自动引用' });
    const preview = screen.getByRole('button', { name: '真提示词' });
    expect(autoMatch).toHaveTextContent(/^自动引用$/);
    expect(autoMatch.closest('.node-quick-editor-run-group')).not.toBeNull();
    expect(autoMatch.nextElementSibling).toBe(preview);
    await user.hover(autoMatch);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      '按当前节点与画布节点名称自动匹配提示词，插入引用并关联对应画布节点',
    );

    rerender(<PreviewEditor nodeId="image" value="图片提示词" onDocumentChange={vi.fn()} />);
    expect(screen.queryByRole('button', { name: '自动引用' })).not.toBeInTheDocument();
  });

  it('点击自动引用后为图片、视频和音频插入引用，跳过台词引号且支持真实提示词预览与幂等', async () => {
    const user = userEvent.setup();
    const onDocumentChange = vi.fn();
    const connectedAssets: ConnectedPromptAsset[] = [
      { id: 'hero', name: '江迟.png', mediaType: 'image', assetVersion: 1, status: 'ready' },
      { id: 'scene', name: '雨夜走廊.mp4', mediaType: 'video', assetVersion: 1, status: 'ready' },
      { id: 'bgm', name: '心跳声.mp3', mediaType: 'audio', assetVersion: 1, status: 'ready' },
    ];

    function ControlledVideoEditor() {
      const [promptDocument, setPromptDocument] = useState<PromptDocument>({
        version: 1,
        blocks: [
          {
            type: 'text',
            text: '江迟走过雨夜走廊，低声说：「江迟在这里等心跳声」。声音：心跳声渐强。',
          },
        ],
      });
      return (
        <PreviewEditor
          nodeId="video"
          value=""
          promptDocument={promptDocument}
          connectedAssets={connectedAssets}
          videoReferenceContext={{ modelAlias: 'wan3.0-video', videoMode: 'omni_reference' }}
          onDocumentChange={(next) => {
            onDocumentChange(next);
            setPromptDocument(next);
          }}
        />
      );
    }

    render(<ControlledVideoEditor />);

    await user.click(screen.getByRole('button', { name: '自动引用' }));
    expect(onDocumentChange).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('已自动匹配并添加 3 处资源引用');

    await user.click(screen.getByRole('button', { name: '真提示词' }));
    const dialog = screen.getByRole('dialog', { name: '真实提示词' });
    expect(within(dialog).getByLabelText('真实提示词正文')).toHaveTextContent(
      '图1 江迟走过视频1 雨夜走廊，低声说：「江迟在这里等心跳声」。声音：音频1 心跳声渐强。',
    );
    await user.click(within(dialog).getByRole('button', { name: '关闭真实提示词' }));

    await user.click(screen.getByRole('button', { name: '自动引用' }));
    expect(onDocumentChange).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('未找到需要补充匹配的提示词名称');
  });

  it('点击自动引用时同时提交固定版本引用和匹配到的画布节点', async () => {
    const user = userEvent.setup();
    const onDocumentChange = vi.fn();
    const onApplyAutoMatchReferences = vi.fn();
    render(
      <PreviewEditor
        nodeId="video"
        value=""
        promptDocument={{
          version: 1,
          blocks: [{ type: 'text', text: '主角走进玄关，再看向餐桌。' }],
        }}
        canvasAssets={[
          {
            id: 'hall-asset',
            sourceNodeId: 'node-hall',
            name: 'hall.png',
            referenceName: '玄关',
            mediaType: 'image',
            assetVersion: 2,
            status: 'ready',
          },
          {
            id: 'table-asset',
            sourceNodeId: 'node-table',
            name: 'table.png',
            referenceName: '餐桌',
            mediaType: 'image',
            assetVersion: 1,
            status: 'ready',
          },
        ]}
        videoReferenceContext={{ modelAlias: 'wan3.0-video', videoMode: 'omni_reference' }}
        onDocumentChange={onDocumentChange}
        onApplyAutoMatchReferences={onApplyAutoMatchReferences}
      />,
    );

    await user.click(screen.getByRole('button', { name: '自动引用' }));
    expect(onDocumentChange).not.toHaveBeenCalled();
    expect(onApplyAutoMatchReferences).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        blocks: expect.arrayContaining([
          expect.objectContaining({ type: 'mention', assetId: 'hall-asset', assetVersion: 2 }),
          expect.objectContaining({ type: 'mention', assetId: 'table-asset', assetVersion: 1 }),
        ]),
      }),
      ['node-hall', 'node-table'],
    );
    expect(screen.getByRole('status')).toHaveTextContent(
      '已自动匹配并添加 2 处资源引用（并关联 2 个画布节点）',
    );
  });

  it('页外画布来源缺少版本时按需补齐后自动完成引用插入与节点关联', async () => {
    const user = userEvent.setup();
    const onDocumentChange = vi.fn();
    const onApplyAutoMatchReferences = vi.fn();
    const onResolveCanvasAssetVersions = vi.fn(async () => [
      {
        id: 'hall-asset',
        name: 'hall.png',
        mediaType: 'image' as const,
        mimeType: 'image/png',
        sizeBytes: 128,
        status: 'ready' as const,
        tags: [],
        contentUrl: '/v1/assets/hall-asset/content',
        latestVersion: 2,
      },
    ]);
    render(
      <PreviewEditor
        nodeId="video"
        value=""
        promptDocument={{
          version: 1,
          blocks: [{ type: 'text', text: '镜头切到玄关。' }],
        }}
        canvasAssets={[
          {
            id: 'hall-asset',
            sourceNodeId: 'node-hall',
            name: 'hall.png',
            referenceName: '玄关',
            mediaType: 'image',
            status: 'ready',
          },
        ]}
        videoReferenceContext={{ modelAlias: 'wan3.0-video', videoMode: 'omni_reference' }}
        onDocumentChange={onDocumentChange}
        onApplyAutoMatchReferences={onApplyAutoMatchReferences}
        onResolveCanvasAssetVersions={onResolveCanvasAssetVersions}
      />,
    );

    await user.click(screen.getByRole('button', { name: '自动引用' }));
    await screen.findByText('已自动匹配并添加 1 处资源引用（并关联 1 个画布节点）');
    expect(onResolveCanvasAssetVersions).toHaveBeenCalledWith(['node-hall']);
    expect(onApplyAutoMatchReferences).toHaveBeenCalledTimes(1);
    expect(onApplyAutoMatchReferences.mock.calls[0]?.[1]).toEqual(['node-hall']);
    expect(onDocumentChange).not.toHaveBeenCalled();
  });

  it('等待自动引用版本时同一节点改写正文并插入固定版本图片，迟到响应保留本地编辑', async () => {
    const user = userEvent.setup();
    const { onDocumentChange, onApplyAutoMatchReferences, finishVersionLookup } =
      openPendingAutoMatch();
    const input = screen.getByRole('textbox', { name: '提示词' });
    input.focus();
    selectInlinePrompt(input, 0, readInlinePrompt(input).length);
    await user.keyboard('镜头改为俯拍 @');
    await user.click(screen.getByRole('option', { name: /俯拍参考.*v7/ }));
    expect(onDocumentChange.mock.lastCall?.[0].blocks).toEqual([
      { type: 'text', text: '镜头改为俯拍 ' },
      expect.objectContaining({ type: 'mention', assetId: 'overhead-asset', assetVersion: 7 }),
    ]);
    const editedInput = readInlinePrompt(input);
    const edits = onDocumentChange.mock.calls.length;

    await finishVersionLookup();

    expect(onApplyAutoMatchReferences).not.toHaveBeenCalled();
    expect(onDocumentChange).toHaveBeenCalledTimes(edits);
    expect(readInlinePrompt(input)).toBe(editedInput);
    fireEvent.click(screen.getByRole('button', { name: '真提示词' }));
    expect(screen.getByLabelText('真实提示词正文')).toHaveTextContent(/镜头改为俯拍\s*图1/);
  });

  it('编辑器卸载后丢弃迟到的自动引用版本响应', async () => {
    const { unmount, onDocumentChange, onApplyAutoMatchReferences, finishVersionLookup } =
      openPendingAutoMatch();
    unmount();

    await finishVersionLookup();

    expect(onDocumentChange).not.toHaveBeenCalled();
    expect(onApplyAutoMatchReferences).not.toHaveBeenCalled();
  });
});
