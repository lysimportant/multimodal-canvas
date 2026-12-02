import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Asset } from '@multimodal-canvas/domain';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectResourceSearch } from '../project-resource-search';
import { ImageComparisonPicker } from './ImageComparisonPicker';
import { API_BASE_URL } from './contracts';
import {
  ImageComparisonCatalogContext,
  type ImageComparisonCatalog,
} from './image-comparison-context';

// 选择器测试只核对合成目录，不读取媒体字节或调用预览签名接口。
vi.mock('./AssetPreview', () => ({
  AssetPreview: ({ asset }: { asset: Asset }) => (
    <div data-testid={`preview-${asset.id}`} data-url={asset.contentUrl} />
  ),
}));

afterEach(cleanup);

function image(id: string, patch: Partial<Asset> = {}): Asset {
  return {
    id,
    name: id,
    mediaType: 'image',
    mimeType: 'image/png',
    status: 'ready',
    sizeBytes: 100,
    tags: [],
    latestVersion: 7,
    contentUrl: `/v1/assets/${id}/content`,
    ...patch,
  };
}
const current = image('current');

function fixture(assets: Asset[], onSearchProjectResources?: ProjectResourceSearch) {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  const catalog: ImageComparisonCatalog = {
    scopeKey: 'synthetic-project',
    assets,
    onSearchProjectResources,
  };
  const view = render(
    <ImageComparisonCatalogContext.Provider value={catalog}>
      <ImageComparisonPicker currentAsset={current} onSelect={onSelect} onClose={onClose} />
    </ImageComparisonCatalogContext.Provider>,
  );
  return { ...view, onSelect, onClose, catalog };
}

describe('ImageComparisonPicker', () => {
  it('仅列就绪图片、禁选当前图及未知版本，隐藏上传，并固定所选版本', async () => {
    const target = image('target', { metadata: { note: 'retained' } });
    const before = structuredClone(target);
    const f = fixture([
      current,
      target,
      image('unknown', { latestVersion: undefined }),
      image('video', { mediaType: 'video' }),
      image('archived', { archivedAt: '2026-11-16T00:00:00Z' }),
      image('not-ready', { status: 'archived' }),
    ]);
    const dialog = screen.getByRole('dialog', { name: '选择对比图片' });
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(3);
    expect(screen.queryByRole('button', { name: '上传本地文件' })).not.toBeInTheDocument();
    const disabled = screen.getByRole('button', { name: '添加参考资料 current v7' });
    expect(disabled).toBeDisabled();
    fireEvent.click(disabled);
    expect(f.onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '添加参考资料 unknown 版本未确认' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '添加参考资料 target v7' }));
    expect(f.onSelect).toHaveBeenCalledExactlyOnceWith({
      ...target,
      latestVersion: 7,
      metadata: { note: 'retained', version: 7 },
      contentUrl: `${API_BASE_URL}/v1/assets/target/versions/7/content`,
    });
    expect(f.onClose).toHaveBeenCalledTimes(1);
    expect(target).toEqual(before);
  });

  it.each([
    [
      'legacy',
      { latestVersion: undefined, metadata: { version: 4 } },
      4,
      `${API_BASE_URL}/v1/assets/legacy/versions/4/content`,
    ],
    [
      'historical',
      { latestVersion: 9, contentUrl: '/v1/assets/historical/versions/2/content' },
      2,
      '/v1/assets/historical/versions/2/content',
    ],
    [
      'url-only',
      { latestVersion: undefined, contentUrl: '/v1/assets/url-only/versions/3/content' },
      3,
      '/v1/assets/url-only/versions/3/content',
    ],
    [
      'external',
      {
        latestVersion: 5,
        contentUrl: 'https://media.example.test/signed-image.png?signature=synthetic',
      },
      5,
      'https://media.example.test/signed-image.png?signature=synthetic',
    ],
  ] as const)(
    '候选%s只采用已知版本且保留外部或已固定地址',
    async (id, patch, version, contentUrl) => {
      const f = fixture([image(id, patch)]);
      await userEvent.click(screen.getByRole('button', { name: `添加参考资料 ${id} v${version}` }));
      expect(f.onSelect).toHaveBeenCalledWith(
        expect.objectContaining({
          id,
          latestVersion: version,
          metadata: expect.objectContaining({ version }),
          contentUrl,
        }),
      );
    },
  );

  it('远程搜索限定image，保留当前图及服务端总数和分页，不退回本地目录', async () => {
    const search = vi.fn<ProjectResourceSearch>(async ({ page }) => ({
      assets: page === 1 ? [current, image('remote')] : [image('second-page')],
      total: 101,
      page,
      pageSize: 50,
    }));
    const f = fixture([image('local-cache')], search);
    await screen.findByRole('button', { name: '添加参考资料 remote v7' });
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        query: '',
        mediaType: 'image',
        page: 1,
        signal: expect.any(AbortSignal),
      }),
    );
    expect(screen.getByRole('button', { name: '添加参考资料 current v7' })).toBeDisabled();
    expect(screen.getByText('第 1 / 3 页 · 共 101 项')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /local-cache/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '下一页项目资料' }));
    await screen.findByRole('button', { name: '添加参考资料 second-page v7' });
    expect(search).toHaveBeenLastCalledWith(
      expect.objectContaining({ mediaType: 'image', page: 2 }),
    );
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索项目资料' }), {
      target: { value: '远程图' },
    });
    await waitFor(() =>
      expect(search).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: '远程图', mediaType: 'image', page: 1 }),
      ),
    );
    expect(f.onSelect).not.toHaveBeenCalled();
  });

  it('项目范围切换取消旧查询，迟到结果不得出现', async () => {
    let resolveFirst: ((value: Awaited<ReturnType<ProjectResourceSearch>>) => void) | undefined;
    const search = vi
      .fn<ProjectResourceSearch>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValue({ assets: [image('new-project')], total: 1, page: 1, pageSize: 50 });
    const f = fixture([], search);
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    const firstSignal = search.mock.calls[0]![0].signal;
    f.rerender(
      <ImageComparisonCatalogContext.Provider value={{ ...f.catalog, scopeKey: 'next-project' }}>
        <ImageComparisonPicker currentAsset={current} onSelect={f.onSelect} onClose={f.onClose} />
      </ImageComparisonCatalogContext.Provider>,
    );
    expect(firstSignal.aborted).toBe(true);
    resolveFirst!({ assets: [image('old-project')], total: 1, page: 1, pageSize: 50 });
    await screen.findByRole('button', { name: '添加参考资料 new-project v7' });
    expect(screen.queryByRole('button', { name: /old-project/ })).not.toBeInTheDocument();
  });

  it('缺少目录上下文时安全显示空状态，仍可关闭', async () => {
    const onClose = vi.fn();
    render(<ImageComparisonPicker currentAsset={current} onSelect={vi.fn()} onClose={onClose} />);
    expect(screen.getByText('当前项目暂无可用资料')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '关闭参考资料选择' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
