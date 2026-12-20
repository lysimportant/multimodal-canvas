import '@testing-library/jest-dom/vitest';

import type { Asset } from '@multimodal-canvas/domain';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  apiFetch,
  clearAuthSession,
  getAuthSessionGeneration,
  persistAuthSession,
} from '../auth-client';
import { HomeGallery, selectHomeGalleryAssets, useHomeGeneratedGallery } from './HomeGallery';

vi.mock('../auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth-client')>()),
  apiFetch: vi.fn(),
}));
vi.mock('../workspace/use-image-thumbnail', () => ({
  useImageThumbnail: (source: { url: string } | null) => ({
    url: source ? 'blob:preview/' + encodeURIComponent(source.url) : '',
    loading: false,
  }),
}));

type PendingRequest = {
  url: URL;
  signal: AbortSignal;
  generation: number | undefined;
  resolve: (response: Response) => void;
};

const requests: PendingRequest[] = [];

/** 创建符合首页筛选合同的合成资源，不访问真实用户数据。 */
function asset(id: string, patch: Partial<Asset> = {}): Asset {
  return {
    id,
    name: id,
    mediaType: 'image',
    mimeType: 'image/png',
    sizeBytes: 10,
    status: 'ready',
    contentUrl: `/v1/assets/${id}/content`,
    tags: [],
    metadata: { generated: true, runId: 'run-' + id },
    ...patch,
  };
}

/** 写入一个有效测试会话，触发真实认证代次通知。 */
function login(id: string) {
  persistAuthSession({ user: { id, role: 'user', createdAt: '2026-10-05T00:00:00Z' } });
}

/** 同时呈现 hook 状态与画廊，覆盖认证变化后的同步隐藏。 */
function GalleryHarness() {
  const state = useHomeGeneratedGallery();
  return <HomeGallery state={state} />;
}

/** 返回指定请求的一页资源；响应可故意晚于账号切换。 */
async function respond(index: number, assets: Asset[]) {
  await act(async () =>
    requests[index]!.resolve(
      Response.json({ assets, total: assets.length, page: 1, pageSize: 48 }),
    ),
  );
}

beforeEach(() => {
  window.localStorage.clear();
  clearAuthSession();
  requests.length = 0;
  vi.mocked(apiFetch).mockImplementation(
    (input, init, context) =>
      new Promise((resolve) => {
        requests.push({
          url: new URL(String(input), window.location.href),
          signal: init!.signal as AbortSignal,
          generation: context?.expectedAuthGeneration,
          resolve,
        });
      }),
  );
});

afterEach(() => {
  cleanup();
  clearAuthSession();
  vi.restoreAllMocks();
});

describe('HomeGallery', () => {
  it('只选择就绪且带生成运行来源的图片和视频，保留原顺序且不截断为 8 项', () => {
    const many = Array.from({ length: 10 }, (_, index) => asset('generated-' + index));
    const selected = selectHomeGalleryAssets(
      [
        ...many,
        asset('generated-video', { mediaType: 'video', mimeType: 'video/mp4' }),
        asset('generated-0'),
        asset('uploaded', { metadata: { source: 'upload' } }),
        asset('legacy-source-only', { metadata: { source: 'run', runId: 'legacy-run' } }),
        asset('missing-run', { metadata: { generated: true } }),
        asset('run-id-only', { metadata: { runId: 'untrusted-run-id' } }),
        asset('shared-link', { metadata: { shareId: 'share-only', visibility: 'link' } }),
        asset('archived', { status: 'archived' }),
        asset('text', { mediaType: 'text', mimeType: 'text/plain' }),
      ],
      () => 0.999,
    );

    expect(selected.map(({ id }) => id)).toEqual([...many.map(({ id }) => id), 'generated-video']);
  });

  it('直接展示全部用户生成结果，hover 和 focus 不重复读取列表或切换槽位', async () => {
    const user = userEvent.setup();
    login('account-a');
    render(<GalleryHarness />);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.url.pathname).toBe('/v1/assets');
    expect(requests[0]!.url.searchParams.get('pageSize')).toBe('48');
    expect(requests[0]!.generation).toBe(getAuthSessionGeneration());
    await respond(
      0,
      Array.from({ length: 8 }, (_, index) => asset('generated-' + index)),
    );

    const tiles = await screen.findAllByRole('img', {
      name: /生成预览：generated-/,
    });
    expect(tiles).toHaveLength(8);
    expect(screen.getByText('共 8 项 · 仅当前账户可见')).toBeVisible();
    expect(screen.queryByText(/悬停或聚焦切换/)).not.toBeInTheDocument();

    const firstTile = tiles[0]!;
    firstTile.focus();
    await user.hover(firstTile);

    expect(firstTile).toHaveFocus();
    expect(requests).toHaveLength(1);
    expect(vi.mocked(apiFetch)).toHaveBeenCalledTimes(1);
  });

  it('没有符合生成合同的资源时保留四个固定预览占位', () => {
    const { container } = render(<HomeGallery state={{ status: 'empty', assets: [] }} />);

    expect(screen.getAllByRole('img', { name: '生成预览占位' })).toHaveLength(4);
    expect(container.querySelectorAll('.mc-home-gallery-placeholder')).toHaveLength(4);
    expect(container.querySelectorAll('.mc-home-gallery-preview > img')).toHaveLength(0);
  });

  it('换号立即清空旧缩略图，并拒绝迟到的旧账户正文', async () => {
    login('account-a');
    render(<GalleryHarness />);
    expect(requests).toHaveLength(1);

    act(() => login('account-b'));
    expect(requests[0]!.signal.aborted).toBe(true);
    expect(requests).toHaveLength(2);
    expect(screen.getByText('正在读取当前账户的生成缩略图')).toBeVisible();

    await respond(0, [asset('old-account-private')]);
    expect(screen.queryByLabelText(/old-account-private/)).not.toBeInTheDocument();

    await respond(1, [asset('new-account-private')]);
    expect(await screen.findByRole('img', { name: /new-account-private/ })).toBeVisible();

    act(() => clearAuthSession());
    await waitFor(() => expect(screen.getByText('登录后可显示你自己的生成缩略图')).toBeVisible());
    expect(screen.queryByLabelText(/new-account-private/)).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: '公开自然观察演示画面' })).toBeVisible();
  });

  it('卸载首页会中断仍在等待的资源列表请求', () => {
    login('account-a');
    const view = render(<GalleryHarness />);
    expect(requests).toHaveLength(1);

    view.unmount();

    expect(requests[0]!.signal.aborted).toBe(true);
  });

  it('卡片右下角提供分享和下载按钮，点击不会误开预览弹窗', async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn(() => 'blob:download-url');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const sample = asset('card-action-img', { name: '封面图' });
    const mockFetch = vi.mocked(apiFetch);
    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/share') && init?.method === 'POST') {
        return Response.json({
          token: 'test-share-token',
          expiresAt: null,
          version: 1,
        });
      }
      return new Response(new Blob(['png-bytes'], { type: 'image/png' }), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    });

    login('account-a');
    render(<HomeGallery state={{ status: 'ready', assets: [sample] }} />);

    const shareBtn = screen.getByRole('button', { name: '分享当前版本' });
    const downloadBtn = screen.getByRole('button', { name: '下载 封面图' });
    expect(shareBtn).toBeVisible();
    expect(downloadBtn).toBeVisible();

    await user.click(downloadBtn);
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(
      mockFetch.mock.calls.some(([url]) =>
        String(url).includes('/v1/assets/card-action-img/content'),
      ),
    ).toBe(true);

    await user.click(shareBtn);
    const sharePanel = await screen.findByRole('group', { name: '资源分享链接' });
    expect(within(sharePanel).getByRole('textbox', { name: '分享链接' })).toHaveValue(
      `${window.location.origin}/share#token=test-share-token`,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(
      mockFetch.mock.calls.some(
        ([url, init]) =>
          String(url).includes('/v1/assets/card-action-img/share') && init?.method === 'POST',
      ),
    ).toBe(true);
  });

  it('打开图片预览弹窗支持缩放控制，并展示分享与下载按钮', async () => {
    const user = userEvent.setup();
    const sample = asset('zoom-img', { name: '校园插画' });

    login('account-a');
    render(<HomeGallery state={{ status: 'ready', assets: [sample] }} />);

    await user.click(screen.getByRole('img', { name: '生成预览：校园插画' }));
    const dialog = await screen.findByRole('dialog');

    const scaleBtn = within(dialog).getByRole('button', { name: '重置图片缩放' });
    const zoomInBtn = within(dialog).getByRole('button', { name: '放大图片' });
    const zoomOutBtn = within(dialog).getByRole('button', { name: '缩小图片' });
    const resetBtn = within(dialog).getByRole('button', { name: '恢复原始大小' });

    expect(scaleBtn).toHaveTextContent('100%');
    expect(resetBtn).toBeDisabled();

    await user.click(zoomInBtn);
    expect(scaleBtn).toHaveTextContent('125%');
    expect(resetBtn).toBeEnabled();

    await user.click(zoomOutBtn);
    expect(scaleBtn).toHaveTextContent('100%');

    await user.click(zoomInBtn);
    await user.click(resetBtn);
    expect(scaleBtn).toHaveTextContent('100%');
    expect(resetBtn).toBeDisabled();

    expect(within(dialog).getByRole('button', { name: '分享当前版本' })).toBeVisible();
    expect(within(dialog).getByRole('button', { name: '下载 校园插画' })).toBeVisible();
  });

  it('打开视频预览弹窗可播放视频，并展示分享与下载按钮', async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn(() => 'blob:video-preview-url');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });

    const sample = asset('play-vid', {
      name: '短剧片段',
      mediaType: 'video',
      mimeType: 'video/mp4',
    });
    vi.mocked(apiFetch).mockResolvedValueOnce(
      new Response(new Blob(['mp4-bytes'], { type: 'video/mp4' }), {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      }),
    );

    login('account-a');
    render(<HomeGallery state={{ status: 'ready', assets: [sample] }} />);

    await user.click(screen.getByRole('img', { name: '生成预览：短剧片段' }));
    const dialog = await screen.findByRole('dialog');

    const video = await within(dialog).findByLabelText('视频预览 短剧片段');
    expect(video.tagName).toBe('VIDEO');
    expect(video).toHaveAttribute('controls');
    expect(video).toHaveAttribute('src', 'blob:video-preview-url');
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: '分享当前版本' })).toBeVisible();
      expect(within(dialog).getByRole('button', { name: '下载 短剧片段' })).toBeVisible();
    });
  });

  it('卡片右下角删除按钮经确认后调用 DELETE 接口移除作品且不打开预览弹窗', async () => {
    const user = userEvent.setup();
    const onAssetsDeleted = vi.fn();
    const sample = asset('del-card-1', { name: '待删卡片' });
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));

    login('account-a');
    render(
      <HomeGallery
        state={{ status: 'ready', assets: [sample] }}
        onAssetsDeleted={onAssetsDeleted}
      />,
    );

    await user.click(screen.getByRole('button', { name: '删除 待删卡片' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const confirmBtn = await screen.findByRole('button', { name: /^删\s*除$/ });
    await user.click(confirmBtn);

    await waitFor(() => expect(onAssetsDeleted).toHaveBeenCalledWith(['del-card-1']));
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith(
      expect.stringContaining('/v1/assets/del-card-1'),
      expect.objectContaining({ method: 'DELETE' }),
      expect.anything(),
    );
    expect(screen.queryByRole('img', { name: '生成预览：待删卡片' })).not.toBeInTheDocument();
  });

  it('预览弹窗内删除按钮经确认后删除作品并关闭弹窗', async () => {
    const user = userEvent.setup();
    const onAssetsDeleted = vi.fn();
    const sample = asset('del-dialog-1', { name: '弹窗待删图' });
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response(null, { status: 204 }));

    login('account-a');
    render(
      <HomeGallery
        state={{ status: 'ready', assets: [sample] }}
        onAssetsDeleted={onAssetsDeleted}
      />,
    );

    await user.click(screen.getByRole('img', { name: '生成预览：弹窗待删图' }));
    const dialog = await screen.findByRole('dialog');

    await user.click(within(dialog).getByRole('button', { name: '删除 弹窗待删图' }));
    const confirmBtns = await screen.findAllByRole('button', { name: /^删\s*除$/ });
    await user.click(confirmBtns[confirmBtns.length - 1]!);

    await waitFor(() => expect(onAssetsDeleted).toHaveBeenCalledWith(['del-dialog-1']));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.queryByRole('img', { name: '生成预览：弹窗待删图' })).not.toBeInTheDocument();
  });

  it('鼠标左键按住拖曳可框选多个卡片并执行批量删除', async () => {
    const user = userEvent.setup();
    const onAssetsDeleted = vi.fn();
    const items = [
      asset('marquee-1', { name: '作品一' }),
      asset('marquee-2', { name: '作品二' }),
      asset('marquee-3', { name: '作品三' }),
    ];
    vi.mocked(apiFetch).mockResolvedValueOnce(
      Response.json({
        deletedAssetIds: ['marquee-1', 'marquee-2'],
        missingAssetIds: [],
      }),
    );

    login('account-a');
    const { container } = render(
      <HomeGallery state={{ status: 'ready', assets: items }} onAssetsDeleted={onAssetsDeleted} />,
    );

    const area = container.querySelector('.mc-home-gallery-selectable-area') as HTMLDivElement;
    const tile1 = container.querySelector('[data-asset-id="marquee-1"]') as HTMLDivElement;
    const tile2 = container.querySelector('[data-asset-id="marquee-2"]') as HTMLDivElement;
    const tile3 = container.querySelector('[data-asset-id="marquee-3"]') as HTMLDivElement;

    const makeRect = (left: number, top: number, width: number, height: number): DOMRect => ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({}),
    });

    area.getBoundingClientRect = () => makeRect(0, 0, 800, 300);
    tile1.getBoundingClientRect = () => makeRect(20, 20, 180, 140);
    tile2.getBoundingClientRect = () => makeRect(220, 20, 180, 140);
    tile3.getBoundingClientRect = () => makeRect(420, 20, 180, 140);

    const dispatchPointer = (
      target: Element | Node | Document | Window,
      type: 'pointerdown' | 'pointermove' | 'pointerup',
      init: { button?: number; pointerId: number; clientX: number; clientY: number },
    ) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: init.button ?? 0,
        clientX: init.clientX,
        clientY: init.clientY,
      });
      Object.defineProperty(event, 'pointerId', { value: init.pointerId });
      fireEvent(target, event);
    };

    dispatchPointer(area, 'pointerdown', { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    dispatchPointer(window, 'pointermove', { pointerId: 1, clientX: 350, clientY: 120 });
    dispatchPointer(window, 'pointerup', { pointerId: 1, clientX: 350, clientY: 120 });

    const bar = await screen.findByRole('region', { name: '多选操作栏' });
    expect(within(bar).getByText('已选 2 / 3 项')).toBeVisible();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '取消选择 作品一' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('checkbox', { name: '取消选择 作品二' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('checkbox', { name: '选择 作品三' })).toHaveAttribute(
      'aria-checked',
      'false',
    );

    await user.click(within(bar).getByRole('button', { name: '批量删除已选作品' }));
    const confirmBtn = await screen.findByRole('button', { name: /^删\s*除$/ });
    await user.click(confirmBtn);

    await waitFor(() => expect(onAssetsDeleted).toHaveBeenCalledWith(['marquee-1', 'marquee-2']));
    expect(vi.mocked(apiFetch)).toHaveBeenCalledWith(
      expect.stringContaining('/v1/assets/batch-delete'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ assetIds: ['marquee-1', 'marquee-2'] }),
      }),
      expect.anything(),
    );
    expect(screen.queryByRole('img', { name: '生成预览：作品一' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: '生成预览：作品二' })).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: '生成预览：作品三' })).toBeVisible();
  });
});
