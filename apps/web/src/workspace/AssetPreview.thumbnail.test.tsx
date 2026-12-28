import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@multimodal-canvas/domain';
import * as auth from '../auth-client';
import * as exports from '../export-utils';
import { AssetPreview } from './AssetPreview';
import { clearOriginalImageCache } from './image-original-cache';
import { clearImageThumbnailCache } from './image-thumbnail-cache';

/** 独立合成的原文件版本，避免测试读取真实项目。 */
const asset: Asset = {
  id: 'thumbnail-view',
  name: '原文件',
  mediaType: 'image',
  mimeType: 'image/png',
  sizeBytes: 5000,
  status: 'ready',
  latestVersion: 2,
  contentUrl: '/v1/assets/thumbnail-view/versions/2/content',
  tags: [],
};
const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
async function readBlobText(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}
/** 合成展示图响应；像素头描述原文件而不是展示图。 */
function thumb() {
  return new Response('small-jpeg', {
    headers: {
      'content-type': 'image/jpeg',
      'x-original-width': '3840',
      'x-original-height': '2160',
    },
  });
}
beforeEach(() => {
  auth.persistAuthSession({
    user: {
      id: 'thumbnail-user',
      email: 'thumbnail@example.test',
      role: 'user',
      createdAt: '2026-01-01',
    },
  });
  let serial = 0;
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => `blob:preview-${++serial}`),
  });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
});
afterEach(() => {
  cleanup();
  clearOriginalImageCache();
  auth.clearAuthSession();
  clearImageThumbnailCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (createDescriptor) Object.defineProperty(URL, 'createObjectURL', createDescriptor);
  else Reflect.deleteProperty(URL, 'createObjectURL');
  if (revokeDescriptor) Object.defineProperty(URL, 'revokeObjectURL', revokeDescriptor);
  else Reflect.deleteProperty(URL, 'revokeObjectURL');
});

describe('缩略图展示与原文件隔离', () => {
  it('离屏不请求小图或原图，首次进入可视区后复用同一版本', async () => {
    let notify!: (isIntersecting: boolean) => void;
    const disconnect = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
          notify = (isIntersecting) => callback([{ isIntersecting }]);
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    const fetch = vi.spyOn(auth, 'apiFetch').mockImplementation(async () => thumb());
    const view = render(<AssetPreview asset={asset} thumbnail mode="content" />);
    act(() => notify(false));
    expect(fetch).not.toHaveBeenCalled();
    act(() => notify(true));
    await screen.findByRole('img', { name: asset.name });
    expect(disconnect).toHaveBeenCalled();
    view.rerender(<AssetPreview asset={{ ...asset }} thumbnail mode="content" />);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toContain('/versions/2/derivatives/thumbnail');
    view.rerender(
      <AssetPreview
        asset={{ ...asset, contentUrl: '/v1/assets/thumbnail-view/versions/3/content' }}
        thumbnail
        mode="content"
      />,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    act(() => notify(true));
    await screen.findByRole('img', { name: asset.name });
    expect(String(fetch.mock.calls[1]?.[0])).toContain('/versions/3/derivatives/thumbnail');
  });

  it('卡片只请求小图，首次Dialog预览与下载使用同一版本原文件', async () => {
    const originalUrl = `http://localhost:3000${asset.contentUrl}`;
    const fetch = vi.spyOn(auth, 'apiFetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/derivatives/thumbnail')) return thumb();
      if (url === originalUrl)
        return new Response('original-png-bytes', {
          headers: {
            'content-type': 'image/png',
            'content-disposition': 'attachment; filename="original.png"',
          },
        });
      throw new Error(`非预期测试请求 ${url}`);
    });
    const save = vi.spyOn(exports, 'downloadProjectExport').mockImplementation(() => {});
    const natural = vi.fn();
    render(
      <AssetPreview
        asset={{ ...asset, contentUrl: '/v1/assets/thumbnail-view/content' }}
        thumbnail
        mode="content"
        onNaturalSize={natural}
      />,
    );
    const image = await screen.findByRole('img', { name: asset.name });
    expect(image).toHaveAttribute('src', 'blob:preview-1');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'http://localhost:3000/v1/assets/thumbnail-view/versions/2/derivatives/thumbnail',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(natural).toHaveBeenCalledWith(3840, 2160);
    Object.defineProperties(image, { naturalWidth: { value: 640 }, naturalHeight: { value: 360 } });
    fireEvent.load(image);
    expect(natural).not.toHaveBeenCalledWith(640, 360);
    fireEvent.click(screen.getByRole('button', { name: `预览图片：${asset.name}` }));
    const dialog = await screen.findByRole('dialog');
    const original = await within(dialog).findByAltText(asset.name);
    expect(original).toHaveAttribute('src', 'blob:preview-2');
    expect(fetch).toHaveBeenCalledTimes(2);
    const fixedOriginalRequest = expect.objectContaining({
      cache: 'force-cache',
      signal: expect.any(AbortSignal),
    });
    expect(fetch).toHaveBeenNthCalledWith(2, originalUrl, fixedOriginalRequest);
    const [previewBlob] = vi.mocked(URL.createObjectURL).mock.calls[1] as [Blob];
    expect(previewBlob.type).toBe('image/png');
    fireEvent.click(within(dialog).getByRole('button', { name: '下载原文件' }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenNthCalledWith(3, originalUrl, fixedOriginalRequest, {
      expectedAuthGeneration: undefined,
    });
    expect(save.mock.calls[0][0].filename).toBe('original.png');
    expect(save.mock.calls[0][0].blob.type).toBe('image/png');
    await expect(readBlobText(save.mock.calls[0][0].blob)).resolves.toBe('original-png-bytes');
  });
  it('同版本节点和资源栏共享展示图，卸载其中一个保留另一张', async () => {
    const fetch = vi.spyOn(auth, 'apiFetch').mockImplementation(async () => thumb());
    const view = render(
      <>
        <AssetPreview key="node" asset={asset} thumbnail mode="content" />
        <AssetPreview
          key="sidebar"
          asset={{ ...asset, contentUrl: '/v1/assets/thumbnail-view/content' }}
          thumbnail
        />
      </>,
    );
    const images = await screen.findAllByRole('img', { name: asset.name });
    expect(images).toHaveLength(2);
    expect(images[0].getAttribute('src')).toBe(images[1].getAttribute('src'));
    expect(fetch).toHaveBeenCalledTimes(1);
    view.rerender(
      <AssetPreview
        key="sidebar"
        asset={{ ...asset, contentUrl: '/v1/assets/thumbnail-view/content' }}
        thumbnail
      />,
    );
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });
  it('切换版本立即移除旧图，迟到的旧响应不能覆盖新图', async () => {
    let resolve!: (response: Response) => void;
    const fetch = vi
      .spyOn(auth, 'apiFetch')
      .mockImplementationOnce(
        () =>
          new Promise<Response>((done) => {
            resolve = done;
          }),
      )
      .mockImplementation(async () => thumb());
    const view = render(<AssetPreview asset={asset} thumbnail mode="content" />);
    view.rerender(
      <AssetPreview
        asset={{
          ...asset,
          latestVersion: 3,
          contentUrl: '/v1/assets/thumbnail-view/versions/3/content',
        }}
        thumbnail
        mode="content"
      />,
    );
    await screen.findByRole('img', { name: asset.name });
    await act(async () => {
      resolve(thumb());
    });
    expect(fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/versions/3/derivatives/thumbnail'),
      expect.anything(),
    );
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });
  it('缩略图失败显示原因且不偷偷加载原文件；显式重试恢复', async () => {
    const fetch = vi
      .spyOn(auth, 'apiFetch')
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockImplementation(async () => thumb());
    render(<AssetPreview asset={asset} thumbnail mode="content" />);
    await screen.findByText('缩略图读取失败（503），原文件未受影响');
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    expect(await screen.findByRole('img', { name: asset.name })).toHaveAttribute(
      'src',
      'blob:preview-1',
    );
    expect(fetch.mock.calls.every(([url]) => String(url).endsWith('/derivatives/thumbnail'))).toBe(
      true,
    );
  });
});
