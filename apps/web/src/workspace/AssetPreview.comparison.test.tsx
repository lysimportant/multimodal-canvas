import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '@multimodal-canvas/domain';
import { clearAuthSession, persistAuthSession } from '../auth-client';
import { AssetViewerDialog } from './AssetPreview';
import { ImageComparisonCatalogContext } from './image-comparison-context';

vi.mock('./use-image-thumbnail', () => ({
  useImageThumbnail: () => ({ url: 'data:image/png;base64,synthetic', loading: false }),
}));

/** 全部资源为合成数据，测试不接触用户项目或图片。 */
function image(id: string): Asset {
  return {
    id,
    name: id,
    mediaType: 'image',
    mimeType: 'image/png',
    sizeBytes: 1024,
    status: 'ready',
    latestVersion: 2,
    contentUrl: `https://images.example/${id}.png`,
    tags: [],
  };
}
const primary = image('当前原图');
const secondary = image('候选图片');
const replacement = image('另一张图片');

/** 多个舞台各自注册和清理观察器，模拟两张原图独立布局。 */
class PreviewResizeObserver implements ResizeObserver {
  constructor(_callback: ResizeObserverCallback) {}
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', PreviewResizeObserver);
  vi.stubGlobal('devicePixelRatio', 1);
  const readWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!.get!;
  const readHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!.get!;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains('artifact-preview-image-stage') ? 600 : readWidth.call(this);
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains('artifact-preview-image-stage') ? 480 : readHeight.call(this);
  });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected test network request')));
});

afterEach(() => {
  cleanup();
  clearAuthSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** 保持同一个弹窗实例，覆盖关闭、账号、项目和原图切换的隔离。 */
function setup(asset = primary, assets = [primary, secondary, replacement]) {
  const onOpenChange = vi.fn();
  const props = { asset, open: true, scopeKey: 'synthetic-project' };
  const element = () => (
    <ImageComparisonCatalogContext.Provider value={{ scopeKey: props.scopeKey, assets }}>
      <AssetViewerDialog asset={props.asset} open={props.open} onOpenChange={onOpenChange} />
    </ImageComparisonCatalogContext.Provider>
  );
  const view = render(element());
  return {
    onOpenChange,
    update: (next: Partial<typeof props>) => {
      Object.assign(props, next);
      view.rerender(element());
    },
  };
}

/** 通过真实选择器操作，覆盖其嵌套弹窗的开闭。 */
async function choose(asset = secondary) {
  await userEvent.click(screen.getByRole('button', { name: /^(对比|更换对比图片)$/ }));
  const picker = await screen.findByRole('dialog', { name: '选择对比图片' });
  await userEvent.click(
    within(picker).getByRole('button', {
      name: `添加参考资料 ${asset.name} v${asset.latestVersion}`,
    }),
  );
  await waitFor(() =>
    expect(document.querySelector('.artifact-preview-comparison')).not.toBeNull(),
  );
  document.querySelectorAll<HTMLImageElement>('.artifact-preview-comparison img').forEach(decode);
}

/** 显式模拟原图解码，不用缩略图像素替代。 */
function decode(img: HTMLImageElement) {
  Object.defineProperties(img, {
    naturalWidth: { value: 1600, configurable: true },
    naturalHeight: { value: 900, configurable: true },
  });
  fireEvent.load(img);
}

describe('图片对比预览', () => {
  it('工作区以外的预览保留原有单图入口', () => {
    render(<AssetViewerDialog asset={primary} open onOpenChange={vi.fn()} />);
    expect(screen.queryByRole('button', { name: '对比' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '铺满窗口' })).toBeInTheDocument();
  });

  it('选择另一图片后铺满弹窗，双图操作独立，退出恢复单图大小', async () => {
    setup();
    await choose();
    const dialog = screen.getByRole('dialog', { name: primary.name });
    expect(dialog).toHaveClass('is-expanded', 'is-comparing');
    const left = within(screen.getByRole('region', { name: `当前图片：${primary.name}` }));
    const right = within(screen.getByRole('region', { name: `对比图片：${secondary.name}` }));
    const leftImage = left.getByRole('img') as HTMLImageElement;
    const rightImage = right.getByRole('img') as HTMLImageElement;
    decode(leftImage);
    decode(rightImage);
    expect(leftImage).toHaveAttribute('src', primary.contentUrl);
    expect(rightImage).toHaveAttribute('src', secondary.contentUrl);
    expect(screen.queryByRole('button', { name: '退出铺满窗口' })).not.toBeInTheDocument();
    const rightScale = right.getByLabelText('图片缩放比例').textContent;
    await userEvent.click(left.getByRole('button', { name: '放大预览' }));
    expect(right.getByLabelText('图片缩放比例')).toHaveTextContent(rightScale!);
    await userEvent.click(right.getByRole('button', { name: '向右旋转90度' }));
    expect(rightImage.style.transform).toContain('rotate(90deg)');
    expect(leftImage.style.transform).toContain('rotate(0deg)');
    await userEvent.click(screen.getByRole('button', { name: '退出对比' }));
    expect(dialog).not.toHaveClass('is-comparing', 'is-expanded');
    expect(screen.getByAltText(primary.name)).toBeInTheDocument();
  });

  it('取消选择不改变当前预览；更换对比图时保持左图', async () => {
    const { onOpenChange } = setup();
    await userEvent.click(screen.getByRole('button', { name: '对比' }));
    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(document.querySelector('.is-comparing')).toBeNull();
    await choose();
    await choose(replacement);
    expect(screen.getByRole('img', { name: primary.name })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: replacement.name })).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: `对比图片：${secondary.name}` }),
    ).not.toBeInTheDocument();
  });

  it('Esc退出对比并保留原先单图的铺满状态', async () => {
    const { onOpenChange } = setup();
    await userEvent.click(screen.getByRole('button', { name: '铺满窗口' }));
    await choose();
    const stage = screen.getAllByRole('region', { name: '图片预览画布' })[0];
    stage.focus();
    await userEvent.keyboard('{Escape}');
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: primary.name })).toHaveClass('is-expanded');
    expect(document.querySelector('.is-comparing')).toBeNull();
    expect(screen.getByRole('button', { name: '退出铺满窗口' })).toBeInTheDocument();
  });

  it.each(['关闭重开', '换原图', '换项目', '换账号'] as const)(
    '%s 后清除对比图片',
    async (change) => {
      const view = setup();
      await choose();
      if (change === '关闭重开') {
        view.update({ open: false });
        view.update({ open: true });
      } else if (change === '换原图') view.update({ asset: replacement });
      else if (change === '换项目') view.update({ scopeKey: 'another-synthetic-project' });
      else
        act(() =>
          persistAuthSession({
            user: { id: 'new-synthetic-user', role: 'user', createdAt: '2026-01-01' },
          }),
        );
      expect(document.querySelector('.is-comparing')).toBeNull();
      expect(
        screen.queryByRole('region', { name: `对比图片：${secondary.name}` }),
      ).not.toBeInTheDocument();
    },
  );

  it('右图授权失败仅在右侧报错，重试保持选中版本且不重载左图', async () => {
    persistAuthSession({ user: { id: 'synthetic-user', role: 'user', createdAt: '2026-01-01' } });
    const protectedAsset = {
      ...secondary,
      id: 'comparison-private',
      contentUrl: '/v1/assets/comparison-private/versions/2/content',
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ url: 'https://images.example/private-v2.png' }));
    vi.stubGlobal('fetch', fetchMock);
    setup(primary, [primary, protectedAsset]);
    await choose(protectedAsset);
    const left = screen.getByRole('img', { name: primary.name });
    const right = within(screen.getByRole('region', { name: `对比图片：${protectedAsset.name}` }));
    expect(await right.findByRole('alert')).toHaveTextContent('503');
    expect(left).toBeInTheDocument();
    await userEvent.click(right.getByRole('button', { name: '重新加载预览' }));
    expect(await right.findByAltText(protectedAsset.name)).toHaveAttribute(
      'src',
      'https://images.example/private-v2.png',
    );
    expect(screen.getByRole('img', { name: primary.name })).toBe(left);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls)
      expect(JSON.parse(call[1].body)).toEqual({ version: 2 });
  });
});
