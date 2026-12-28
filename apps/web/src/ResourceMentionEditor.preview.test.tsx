import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@multimodal-canvas/domain';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import * as auth from './auth-client';
import { INLINE_REFERENCE, readInlinePrompt } from './InlinePromptInput';
import { ResourceMentionEditor } from './ResourceMentionEditor';
import { clearOriginalImageCache } from './workspace/image-original-cache';
import { clearImageThumbnailCache } from './workspace/image-thumbnail-cache';

/** 直接读取样式源文件，避免 Vitest 将 CSS 导入替换为空模块。 */
const hoverCss = readFileSync(resolve(process.cwd(), 'src/resource-mention-hover.css'), 'utf8');
const controlsCss = readFileSync(
  resolve(process.cwd(), 'src/resource-mention-controls.css'),
  'utf8',
);

/** 合成图片目录故意比正文冻结版本更新，避免预览误用最新版。 */
const imageAsset: Asset = {
  id: 'mention-preview-image',
  name: '参考图',
  mediaType: 'image',
  mimeType: 'image/png',
  sizeBytes: 1024,
  status: 'ready',
  contentUrl: '/v1/assets/mention-preview-image/content',
  latestVersion: 9,
  tags: [],
};
const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
let previewStyles: HTMLStyleElement;

beforeEach(() => {
  clearImageThumbnailCache();
  auth.clearAuthSession();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:mention-preview-thumbnail'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  vi.spyOn(auth, 'apiFetch').mockImplementation(async (url) =>
    String(url).endsWith('/access-url')
      ? Response.json({
          url: '/v1/assets/mention-preview-image/versions/1/content?access_token=synthetic',
        })
      : new Response('synthetic thumbnail', { headers: { 'content-type': 'image/png' } }),
  );
  previewStyles = document.createElement('style');
  previewStyles.textContent = hoverCss + controlsCss;
  document.head.append(previewStyles);
});

afterEach(() => {
  cleanup();
  clearImageThumbnailCache();
  clearOriginalImageCache();
  auth.clearAuthSession();
  previewStyles.remove();
  vi.restoreAllMocks();
  if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate);
  else Reflect.deleteProperty(URL, 'createObjectURL');
  if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke);
  else Reflect.deleteProperty(URL, 'revokeObjectURL');
});

describe('资源引用的悬浮展示与版本缩略图', () => {
  it('旧副本没有入边时，五项固定资料和重复提及按原顺序显示，目录外首项复用同版画布素材', async () => {
    const images = [
      imageAsset,
      ...[2, 3, 4, 5].map((i) => ({ ...imageAsset, id: `ref-${i}`, name: `图片${i}` })),
    ];
    const refs = images.map(({ id, name }) => ({
      id: `connected:source:source-${id}:${id}`,
      assetId: id,
      name,
      assetVersion: 1,
      mediaType: 'image' as const,
      attached: true,
    }));
    const onDocumentChange = vi.fn();
    render(
      <ResourceMentionEditor
        nodeId="node_copy_detached"
        assets={images.slice(1)}
        canvasAssets={[
          { ...imageAsset, assetVersion: 2, name: '同一素材的其他版本' },
          { ...imageAsset, assetVersion: 1, sourceNodeId: 'image-source' },
        ]}
        resourceRefs={refs}
        onDocumentChange={onDocumentChange}
        promptDocument={{
          version: 1,
          blocks: [...refs, refs[0]!].map((ref, index) => ({
            type: 'mention',
            mentionId: `mention_copy_${index}`,
            assetId: ref.assetId,
            assetVersion: ref.assetVersion,
            mediaType: ref.mediaType,
            label: ref.name,
            inline: true,
          })),
        }}
      />,
    );
    const editor = screen.getByRole('textbox');
    const cards = screen.getAllByRole('article');
    expect(cards.map((card) => card.dataset.resourceKey)).toEqual(
      refs.map((ref) => JSON.stringify([ref.assetId, ref.assetVersion])),
    );
    await waitFor(() => expect(editor.querySelectorAll('img[src^="blob:"]')).toHaveLength(6));
    for (const card of cards) {
      expect(card.querySelector('img')).toHaveAttribute('src', 'blob:mention-preview-thumbnail');
    }
    expect(
      vi
        .mocked(auth.apiFetch)
        .mock.calls.map(([url]) => String(url))
        .sort(),
    ).toEqual(
      images
        .map(({ id }) => `http://localhost:3000/v1/assets/${id}/versions/1/derivatives/thumbnail`)
        .sort(),
    );
    await userEvent.click(screen.getByRole('button', { name: '预览并命名 参考图' }));
    const dialog = await screen.findByRole('dialog', { name: '资源预览' });
    await waitFor(() => expect(within(dialog).getByRole('img')).toBeInTheDocument());
    expect(onDocumentChange).not.toHaveBeenCalled();
  });

  it('无连线和同版元数据的独立资料只请求固定版缩略图，不能用新版填充原图详情', async () => {
    const reference = {
      id: 'attached-first',
      assetId: imageAsset.id,
      assetVersion: 3,
      name: imageAsset.name,
      mediaType: imageAsset.mediaType,
      attached: true,
    };
    render(
      <ResourceMentionEditor
        nodeId="node_copy_frozen"
        assets={[]}
        canvasAssets={[{ ...imageAsset, assetVersion: 9 }]}
        resourceRefs={[reference]}
        promptDocument={{
          version: 1,
          blocks: [
            {
              type: 'mention',
              mentionId: 'first',
              assetId: imageAsset.id,
              assetVersion: 3,
              label: imageAsset.name,
              mediaType: 'image',
              inline: true,
            },
          ],
        }}
      />,
    );
    for (const container of [screen.getByRole('textbox'), screen.getByRole('article')]) {
      await waitFor(() =>
        expect(container.querySelector('img')).toHaveAttribute(
          'src',
          'blob:mention-preview-thumbnail',
        ),
      );
    }
    await userEvent.click(screen.getByRole('button', { name: '预览并命名 参考图' }));
    const dialog = await screen.findByRole('dialog', { name: '资源预览' });
    expect(dialog.querySelector('.resource-mention-media-icon')).toBeInTheDocument();
    expect(auth.apiFetch).toHaveBeenCalledTimes(1);
    expect(auth.apiFetch).toHaveBeenCalledWith(
      'http://localhost:3000/v1/assets/mention-preview-image/versions/3/derivatives/thumbnail',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each([403, 404])('独立资料小图返回 %i 时不请求最新版或原图', async (status) => {
    vi.mocked(auth.apiFetch).mockResolvedValue(new Response(null, { status }));
    render(
      <ResourceMentionEditor
        nodeId="detached-only"
        resourceRefs={[
          {
            id: 'attached',
            assetId: imageAsset.id,
            assetVersion: 4,
            mediaType: 'image',
            name: imageAsset.name,
            attached: true,
          },
        ]}
      />,
    );
    await screen.findByText(new RegExp(`缩略图读取失败.*${status}`));
    expect(auth.apiFetch).toHaveBeenCalledTimes(1);
    expect(auth.apiFetch).toHaveBeenCalledWith(
      'http://localhost:3000/v1/assets/mention-preview-image/versions/4/derivatives/thumbnail',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('归档和明确无权访问的引用不能通过画布同版来源恢复预览', async () => {
    const refs = ['archived', 'forbidden'].map((id) => ({
      id,
      assetId: id,
      name: id,
      mediaType: 'image' as const,
      attached: true,
      assetVersion: 1,
    }));
    render(
      <ResourceMentionEditor
        nodeId="unavailable"
        assets={[{ ...imageAsset, id: 'archived', status: 'archived' }]}
        canvasAssets={refs.map((ref) => ({ ...imageAsset, id: ref.assetId, assetVersion: 1 }))}
        resourceRefs={refs}
        promptDocument={{
          version: 1,
          blocks: refs.map((ref) => ({
            type: 'mention',
            mentionId: ref.id,
            assetId: ref.assetId,
            assetVersion: 1,
            label: ref.name,
            mediaType: 'image',
            inline: true,
            ...(ref.id === 'forbidden'
              ? { placeholder: true, placeholderReason: 'forbidden' as const }
              : {}),
          })),
        }}
      />,
    );
    expect(screen.getAllByRole('article')).toHaveLength(2);
    for (const card of screen.getAllByRole('article')) expect(card).toHaveClass('is-missing');
    expect(
      screen.getByRole('textbox').querySelectorAll('.resource-mention-media-icon'),
    ).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: '预览并命名 forbidden' }));
    const dialog = await screen.findByRole('dialog', { name: '资源预览' });
    expect(dialog.querySelector('.resource-mention-media-icon')).toBeInTheDocument();
    expect(auth.apiFetch).not.toHaveBeenCalled();
  });

  it.each([
    { mediaType: 'image', mimeType: 'image/png', tag: 'img' },
    { mediaType: 'video', mimeType: 'video/mp4', tag: 'video' },
  ] as const)('$mediaType 悬浮媒体命中满框样式，行内引用仍保持小尺寸', async (media) => {
    render(
      <ResourceMentionEditor
        nodeId="hover-layout"
        assets={[{ ...imageAsset, ...media, contentUrl: 'https://media.example.test/reference' }]}
        promptDocument={{
          version: 1,
          blocks: [
            {
              type: 'mention',
              mentionId: 'reference',
              assetId: imageAsset.id,
              label: imageAsset.name,
              mediaType: media.mediaType,
              inline: true,
            },
          ],
        }}
      />,
    );
    const editor = screen.getByRole('textbox');
    const token = editor.querySelector('.resource-mention-token')!;
    const inline = token.closest('.resource-mention-inline')!;
    expect(controlsCss).toMatch(
      /\.resource-mention-inline\s*\{[\s\S]*?width:\s*34px;[\s\S]*?height:\s*30px;/,
    );
    expect(token.querySelector('.resource-mention-preview')).toBeInTheDocument();
    expect(getComputedStyle(inline).borderWidth).toBe('0px');
    if (media.mediaType === 'image') fireEvent.load(token.querySelector('img')!);
    else fireEvent.loadedMetadata(token.querySelector('video')!);
    expect(token.textContent).toBe('');
    if (media.mediaType === 'video') {
      const play = within(token as HTMLElement).getByRole('img', { name: '视频' });
      expect(play).toHaveClass('resource-mention-video-play');
      expect(getComputedStyle(play).left).toBe('4px');
      expect(getComputedStyle(play).bottom).toBe('4px');
      expect(getComputedStyle(play).pointerEvents).toBe('none');
    }
    fireEvent.mouseMove(token);
    const hover = await screen.findByRole('region', { name: '预览 参考图' });
    const shell = hover.querySelector('.artifact-preview-media-shell')!;
    const element = hover.querySelector(media.tag)!;
    expect(shell).toHaveClass('resource-mention-hover-preview');
    expect(shell).not.toHaveClass('resource-mention-preview');
    expect(getComputedStyle(shell).width).toBe('100%');
    expect(getComputedStyle(shell).height).toBe('100%');
    expect(getComputedStyle(element).objectFit).toBe('contain');
    expect(getComputedStyle(element).width).toBe('100%');
    expect(getComputedStyle(element).height).toBe('100%');
    expect(editor.closest('.resource-mention-composer')).not.toContainElement(hover);
    expect(controlsCss).toMatch(
      /\.resource-mention-inline\s*\{[\s\S]*?width:\s*34px;[\s\S]*?height:\s*30px;/,
    );
  });

  it('音频资料条和正文显示音频图标，顺序与删除保留独立入口', () => {
    const audio = {
      ...imageAsset,
      id: 'audio',
      name: '声音',
      mediaType: 'audio' as const,
      mimeType: 'audio/mpeg',
    };
    render(
      <ResourceMentionEditor
        nodeId="audio-icons"
        assets={[audio]}
        referenceLabels={new Map([[JSON.stringify([audio.id, 1]), ['Audio1']]])}
        promptDocument={{
          version: 1,
          blocks: [
            {
              type: 'mention',
              inline: true,
              mentionId: 'audio-inline',
              assetId: audio.id,
              assetVersion: 1,
              label: audio.name,
              mediaType: 'audio',
            },
          ],
        }}
      />,
    );
    const editor = screen.getByRole('textbox');
    const card = screen.getByRole('article');
    const audioIcon = within(card).getByRole('img', { name: '音频' });
    expect(audioIcon).toHaveClass('resource-mention-media-icon', 'is-audio');
    expect(getComputedStyle(audioIcon).left).toBe('4px');
    expect(getComputedStyle(audioIcon).bottom).toBe('4px');
    expect(within(card).getByLabelText('引用顺序 1')).toHaveTextContent('1');
    expect(within(card).getByRole('button', { name: '删除 声音' })).toBeEnabled();
    expect(within(editor).getByRole('img', { name: '音频' })).toBeInTheDocument();
    // 原子末尾有输入法保护字符，正文中只能读到一个引用，不能混入编号文字。
    expect(editor.textContent).toBe('\u200B');
    expect(readInlinePrompt(editor)).toBe(INLINE_REFERENCE);
    expect(screen.queryByText('Audio1')).not.toBeInTheDocument();
    expect(auth.apiFetch).not.toHaveBeenCalled();
  });

  it('正文、悬浮、资料条和节点选择器复用冻结版本缩略图，完整详情才申请原图', async () => {
    const user = userEvent.setup();
    auth.persistAuthSession({
      accessToken: 'synthetic-mention-preview',
      tokenType: 'Bearer',
      expiresIn: 3600,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      user: {
        id: 'mention-preview-user',
        email: 'mention-preview@example.test',
        role: 'user',
        createdAt: '2026-10-07',
      },
    });
    render(
      <ResourceMentionEditor
        nodeId="frozen-thumbnail"
        assets={[imageAsset]}
        promptDocument={{
          version: 1,
          blocks: [
            { type: 'text', text: '参考 ' },
            {
              type: 'mention',
              mentionId: 'frozen-reference',
              assetId: imageAsset.id,
              assetVersion: 1,
              label: imageAsset.name,
              mediaType: 'image',
              inline: true,
            },
          ],
        }}
      />,
    );
    const editor = screen.getByRole('textbox');
    await waitFor(() =>
      expect(editor.querySelector('img')).toHaveAttribute('src', 'blob:mention-preview-thumbnail'),
    );
    const card = screen.getByRole('article');
    expect(card.querySelector('img')).toHaveAttribute('src', 'blob:mention-preview-thumbnail');
    fireEvent.mouseMove(editor.querySelector('.resource-mention-token')!);
    const hover = await screen.findByRole('region', { name: '预览 参考图' });
    await waitFor(() =>
      expect(hover.querySelector('img')).toHaveAttribute('src', 'blob:mention-preview-thumbnail'),
    );
    expect(auth.apiFetch).toHaveBeenCalledTimes(1);
    expect(auth.apiFetch).toHaveBeenCalledWith(
      'http://localhost:3000/v1/assets/mention-preview-image/versions/1/derivatives/thumbnail',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    // 合并选择器同时展示节点的 v1 和目录的 v9；仅新增一次 v9 小图请求。
    await user.type(editor, ' @');
    const option = await screen.findByRole('option', { name: /参考图.*v1\b/ });
    expect(option.querySelector('img')).toHaveAttribute('src', 'blob:mention-preview-thumbnail');
    const latest = await screen.findByRole('option', { name: /参考图.*v9\b/ });
    await waitFor(() =>
      expect(latest.querySelector('img')).toHaveAttribute('src', 'blob:mention-preview-thumbnail'),
    );
    expect(auth.apiFetch).toHaveBeenCalledTimes(2);
    expect(auth.apiFetch).toHaveBeenLastCalledWith(
      'http://localhost:3000/v1/assets/mention-preview-image/versions/9/derivatives/thumbnail',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: '预览并命名 参考图' }));
    const dialog = await screen.findByRole('dialog', { name: '资源预览' });
    await waitFor(() =>
      expect(within(dialog).getByRole('img')).toHaveAttribute(
        'src',
        'http://localhost:3000/v1/assets/mention-preview-image/versions/1/content?access_token=synthetic',
      ),
    );
    // 详情只申请冻结版本的展示地址，打开大图后才读取原图字节。
    expect(auth.apiFetch).toHaveBeenCalledTimes(3);
    expect(auth.apiFetch).toHaveBeenNthCalledWith(
      3,
      'http://localhost:3000/v1/assets/mention-preview-image/access-url',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ version: 1 }) }),
    );
    const originalUrl = 'http://localhost:3000/v1/assets/mention-preview-image/versions/1/content';
    vi.mocked(auth.apiFetch).mockImplementationOnce(async (url) => {
      expect(url).toBe(originalUrl);
      return new Response('synthetic original', { headers: { 'content-type': 'image/png' } });
    });
    vi.mocked(URL.createObjectURL).mockReturnValueOnce('blob:mention-preview-original');
    fireEvent.click(within(dialog).getByRole('button', { name: '预览图片：参考图' }));
    const viewer = await screen.findByRole('dialog', { name: '参考图' });
    const original = await within(viewer).findByAltText('参考图');
    expect(original).toHaveAttribute('src', 'blob:mention-preview-original');
    expect(auth.apiFetch).toHaveBeenCalledTimes(4);
    expect(auth.apiFetch).toHaveBeenLastCalledWith(
      originalUrl,
      expect.objectContaining({ cache: 'force-cache', signal: expect.any(AbortSignal) }),
    );
  });

  it.each([
    {
      latestVersion: 7,
      metadata: { version: 3 },
      contentUrl: imageAsset.contentUrl,
      version: 7,
    },
    {
      latestVersion: undefined,
      metadata: { version: 3 },
      contentUrl: imageAsset.contentUrl,
      version: 3,
    },
    {
      latestVersion: 2,
      metadata: { version: 1 },
      contentUrl: '/v1/assets/mention-preview-image/versions/2/content',
      version: 2,
    },
  ])('项目选择器按索引版本 $version 读取缩略图，兼容旧 metadata.version', async (index) => {
    render(
      <ResourceMentionEditor nodeId="project-thumbnail" assets={[{ ...imageAsset, ...index }]} />,
    );
    await userEvent.type(screen.getByRole('textbox'), '@');
    const option = await screen.findByRole('option', { name: /参考图/ });
    await waitFor(() =>
      expect(option.querySelector('img')).toHaveAttribute('src', 'blob:mention-preview-thumbnail'),
    );
    expect(auth.apiFetch).toHaveBeenCalledTimes(1);
    expect(auth.apiFetch).toHaveBeenCalledWith(
      `http://localhost:3000/v1/assets/mention-preview-image/versions/${index.version}/derivatives/thumbnail`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(imageAsset.contentUrl).toBe('/v1/assets/mention-preview-image/content');
  });

  it('项目选择器保留外部图片地址，不把目录版本拼接到第三方 URL', async () => {
    render(
      <ResourceMentionEditor
        nodeId="external-thumbnail"
        assets={[
          {
            ...imageAsset,
            contentUrl: 'https://assets.example.test/reference.png',
            latestVersion: 7,
          },
        ]}
      />,
    );
    await userEvent.type(screen.getByRole('textbox'), '@');
    const option = await screen.findByRole('option', { name: /参考图/ });
    expect(option.querySelector('img')).toHaveAttribute(
      'src',
      'https://assets.example.test/reference.png',
    );
    expect(auth.apiFetch).not.toHaveBeenCalled();
  });
});
