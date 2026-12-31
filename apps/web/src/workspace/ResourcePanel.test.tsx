import '@testing-library/jest-dom/vitest';

import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Profiler, useState, type ComponentProps } from 'react';
import { createStore } from 'zustand';

import type { Asset } from '@multimodal-canvas/domain';
import { RESOURCE_PANEL_DOCKED_KEY, useWorkspacePreferences } from '../state/workspace-preferences';
import type { ProjectAssetPagination } from '../use-project-assets';
import type { CanvasUploadProgress } from '../upload-utils';
import * as assetDownload from './node-asset-download';
import * as exportDownload from '../export-utils';
import { ResourcePanel } from './ResourcePanel';

beforeEach(() => {
  useWorkspacePreferences.setState({ isResourcePanelDocked: false });
});

/** 将 Profiler 放在资源预览内部，仅统计侧栏实际更新的子树，不统计外层父级提交。 */
const previewProfiler = vi.hoisted(() => ({ onRender: vi.fn() }));
vi.mock('./AssetPreview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./AssetPreview')>();
  return {
    ...actual,
    AssetPreview: (props: ComponentProps<typeof actual.AssetPreview>) => (
      <Profiler id={props.asset.id} onRender={previewProfiler.onRender}>
        <actual.AssetPreview {...props} />
      </Profiler>
    ),
  };
});

/** 为受控更新提供独立回调；单个用例复用返回对象时所有 props 引用保持不变。 */
function panelProps(
  overrides: Partial<ComponentProps<typeof ResourcePanel>> = {},
): ComponentProps<typeof ResourcePanel> {
  return {
    assets,
    collapsed: false,
    showArchived: false,
    activeFilter: 'all',
    query: '',
    uploadProgress: createStore<CanvasUploadProgress | null>(() => null),
    onToggleArchived: vi.fn(),
    onFilterChange: vi.fn(),
    canvasShowEdges: true,
    canvasEdgeEffectMode: 'focus',
    onShowEdgesChange: vi.fn(),
    onEdgeEffectModeChange: vi.fn(),
    onOpenSearch: vi.fn(),
    onQueryChange: vi.fn(),
    onFilesSelected: vi.fn(),
    onAssetDragStart: vi.fn(),
    onAddAsset: vi.fn(),
    onRenameAsset: vi.fn(),
    onArchiveAsset: vi.fn(),
    onDeleteAsset: vi.fn(),
    onDeleteAssets: vi.fn().mockResolvedValue(undefined),
    onDrop: vi.fn(),
    onToggleCollapsed: vi.fn(),
    ...overrides,
  };
}

describe('历史过期元数据兼容', () => {
  afterEach(cleanup);
  it('携带历史 expiresAt 的资源卡片仍可正常预览、拖拽和加入画布', async () => {
    const props = panelProps({
      assets: [{ ...assets[2], metadata: { expiresAt: '2020-10-26T00:00:00Z' } }],
    });
    render(<ResourcePanel {...props} />);
    expect(screen.queryByText('生成资源已到期，请重新生成')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '添加 图片参考 到画布' })).toBeEnabled();
    const preview = screen.getByRole('button', { name: '预览 图片参考' });
    expect(preview.closest('article')).toHaveAttribute('draggable', 'true');
  });
});

const assets: Asset[] = [
  {
    id: 'asset-cn',
    name: '中文参考素材',
    mediaType: 'text',
    mimeType: 'text/plain',
    sizeBytes: 12,
    status: 'ready',
    contentUrl: 'https://assets.example/chinese.txt',
    tags: [],
  },
  {
    id: 'asset-en',
    name: 'English reference',
    mediaType: 'text',
    mimeType: 'text/plain',
    sizeBytes: 18,
    status: 'ready',
    contentUrl: 'https://assets.example/english.txt',
    tags: [],
  },
  {
    id: 'asset-image',
    name: '图片参考',
    mediaType: 'image',
    mimeType: 'image/png',
    sizeBytes: 24,
    status: 'ready',
    contentUrl: 'https://assets.example/image.png',
    tags: [],
  },
];

/** 使用受控折叠与搜索状态，所有资源操作都是测试回调，不访问真实服务。 */
function ResourcePanelHarness({
  onQueryCommit,
  onArchive = vi.fn(),
  onDelete = vi.fn(),
  showArchived = false,
  initiallyCollapsed = false,
  isRenameDialogOpen = false,
  onToggle = vi.fn(),
  onRename = vi.fn(),
  onDrag = vi.fn(),
  onFiles = vi.fn(),
  onDrop = vi.fn(),
  uploading = false,
  pagination,
}: {
  onQueryCommit: (value: string) => void;
  onArchive?: (asset: Asset) => void;
  onDelete?: (asset: Asset) => void | Promise<void>;
  showArchived?: boolean;
  initiallyCollapsed?: boolean;
  isRenameDialogOpen?: boolean;
  onToggle?: () => void;
  onRename?: (asset: Asset) => void;
  onDrag?: (event: React.DragEvent, asset: Asset) => void;
  onFiles?: (files: FileList | File[]) => void;
  onDrop?: (event: React.DragEvent) => void;
  uploading?: boolean;
  pagination?: ProjectAssetPagination;
}) {
  const [collapsed, setCollapsed] = useState(initiallyCollapsed);
  const [query, setQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<'all' | 'text' | 'image' | 'audio' | 'video'>(
    'all',
  );
  const [renderVersion, setRenderVersion] = useState(0);

  return (
    <>
      <button type="button" onClick={() => setRenderVersion((value) => value + 1)}>
        触发父级重渲染
      </button>
      <output data-testid="render-version">{renderVersion}</output>
      <ResourcePanel
        assets={showArchived ? assets.map((asset) => ({ ...asset, status: 'archived' })) : assets}
        pagination={pagination}
        collapsed={collapsed}
        isRenameDialogOpen={isRenameDialogOpen}
        showArchived={showArchived}
        activeFilter={activeFilter}
        query={query}
        uploadProgress={createStore<CanvasUploadProgress | null>(() =>
          uploading
            ? { phase: 'transferring', percent: 35, confirmed: 0, failed: 0, total: 1 }
            : null,
        )}
        onToggleArchived={vi.fn()}
        onFilterChange={setActiveFilter}
        canvasShowEdges={true}
        canvasEdgeEffectMode="focus"
        onShowEdgesChange={vi.fn()}
        onEdgeEffectModeChange={vi.fn()}
        onOpenSearch={vi.fn()}
        onQueryChange={(value) => {
          onQueryCommit(value);
          setQuery(value);
        }}
        onFilesSelected={onFiles}
        onAssetDragStart={onDrag}
        onAddAsset={vi.fn()}
        onRenameAsset={onRename}
        onArchiveAsset={onArchive}
        onDeleteAsset={onDelete}
        onDrop={onDrop}
        onToggleCollapsed={() => {
          setCollapsed((value) => !value);
          onToggle();
        }}
      />
    </>
  );
}

describe('ResourcePanel 拖拽渲染边界', () => {
  afterEach(() => cleanup());

  it('50 个资源的相同 props 连续更新 20 次不重渲染预览', () => {
    const props = panelProps({
      assets: Array.from({ length: 50 }, (_, index) => ({
        ...assets[2],
        id: 'drag-image-' + index,
      })),
    });
    previewProfiler.onRender.mockClear();
    const view = render(<ResourcePanel {...props} />);
    expect(previewProfiler.onRender).toHaveBeenCalledTimes(50);
    previewProfiler.onRender.mockClear();

    for (let frame = 0; frame < 20; frame += 1) view.rerender(<ResourcePanel {...props} />);

    expect(previewProfiler.onRender.mock.calls.length).toBe(0);
    expect(screen.getAllByRole('article')).toHaveLength(50);
  });
});

describe('ResourcePanel 受控更新', () => {
  afterEach(() => cleanup());

  it('资源、搜索、分类、归档和上传进度变化仍更新可见内容', () => {
    let props = panelProps();
    const view = render(<ResourcePanel {...props} />);
    expect(screen.getAllByRole('article')).toHaveLength(3);
    props = {
      ...props,
      assets: [
        { ...assets[0], name: '更新后的素材' },
        assets[1],
        assets[2],
        { ...assets[2], id: 'archived-image', name: '归档图片', status: 'archived' },
      ],
    };
    view.rerender(<ResourcePanel {...props} />);
    expect(screen.getByRole('button', { name: '预览 更新后的素材' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览 中文参考素材' })).not.toBeInTheDocument();

    props = { ...props, query: 'English' };
    view.rerender(<ResourcePanel {...props} />);
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '预览 English reference' })).toBeInTheDocument();
    props = { ...props, activeFilter: 'image' };
    view.rerender(<ResourcePanel {...props} />);
    expect(screen.queryAllByRole('article')).toHaveLength(0);
    props = { ...props, query: '' };
    view.rerender(<ResourcePanel {...props} />);
    expect(screen.getByRole('button', { name: '预览 图片参考' })).toBeInTheDocument();
    props = { ...props, showArchived: true };
    view.rerender(<ResourcePanel {...props} />);
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '恢复 归档图片' })).toBeInTheDocument();

    const batch = { confirmed: 0, failed: 0, total: 3 };
    act(() => props.uploadProgress.setState({ ...batch, phase: 'preparing', percent: null }));
    expect(screen.getByRole('button', { name: '上传资源' })).toBeEnabled();
    expect(screen.getByRole('status')).toHaveTextContent('正在准备上传');
    previewProfiler.onRender.mockClear();
    act(() => props.uploadProgress.setState({ ...batch, phase: 'transferring', percent: 68 }));
    expect(screen.getByRole('status')).toHaveTextContent('正在传输');
    expect(screen.getByRole('status')).toHaveTextContent('68%');
    act(() =>
      props.uploadProgress.setState({
        ...batch,
        phase: 'confirming',
        percent: null,
        confirmed: 1,
        failed: 1,
      }),
    );
    expect(screen.getByRole('status')).toHaveTextContent('正在确认资源');
    expect(screen.getByRole('status')).toHaveTextContent('已确认 1/3 · 1 个失败');
    expect(screen.getByRole('status')).not.toHaveTextContent('%');
    expect(previewProfiler.onRender).not.toHaveBeenCalled();
    act(() => props.uploadProgress.setState(null));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上传资源' })).toBeEnabled();
  });

  it.each([
    ['onAddAsset', '添加 中文参考素材 到画布'],
    ['onRenameAsset', '重命名 中文参考素材'],
    ['onArchiveAsset', '恢复 中文参考素材'],
    ['onDeleteAsset', '永久删除 中文参考素材'],
  ] as const)('只替换 %s 也调用最新回调，不能在 memo 比较中忽略函数', async (key, label) => {
    const archived = key === 'onArchiveAsset' || key === 'onDeleteAsset';
    const currentAsset = {
      ...assets[0],
      status: archived ? ('archived' as const) : ('ready' as const),
    };
    const props = panelProps({ assets: [currentAsset], showArchived: archived });
    const view = render(<ResourcePanel {...props} />);
    const currentAction = vi.fn();
    view.rerender(<ResourcePanel {...props} {...{ [key]: currentAction }} />);
    fireEvent.click(screen.getByRole('button', { name: label }));
    if (key === 'onDeleteAsset') {
      const dialog = await screen.findByRole('dialog', { name: '永久删除资源' });
      fireEvent.click(within(dialog).getByRole('button', { name: '永久删除' }));
    }
    await waitFor(() => expect(currentAction).toHaveBeenCalledExactlyOnceWith(currentAsset));
    expect(props[key]).not.toHaveBeenCalled();
  });
});

describe('ResourcePanel search input', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    '资源卡片只显示缩略图和操作，保留名称提示与无障碍名称（归档：%s）',
    (showArchived) => {
      render(<ResourcePanelHarness onQueryCommit={vi.fn()} showArchived={showArchived} />);

      for (const asset of assets) {
        const preview = screen.getByRole('button', { name: `预览 ${asset.name}` });
        if (asset.mediaType === 'image') fireEvent.load(within(preview).getByRole('img'));
        expect(preview).toHaveAttribute('title', asset.name);
        expect(within(preview).queryByText(asset.name)).not.toBeInTheDocument();
        expect(preview.querySelector('.asset-card-copy')).not.toBeInTheDocument();
        expect(preview.textContent).toBe('');
        expect(preview.querySelector('.asset-card-preview')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: `重命名 ${asset.name}` })).toBeEnabled();
      }
    },
  );

  it.each([false, true])(
    '单个资源的永久删除等待确认，取消不提交（归档：%s）',
    async (showArchived) => {
      const archive = vi.fn();
      let finishDeletion!: () => void;
      const deletion = new Promise<void>((resolve) => {
        finishDeletion = resolve;
      });
      const remove = vi.fn(() => deletion);
      const user = userEvent.setup();
      const nativeConfirm = vi.spyOn(window, 'confirm');
      render(
        <ResourcePanelHarness
          onQueryCommit={vi.fn()}
          onArchive={archive}
          onDelete={remove}
          showArchived={showArchived}
        />,
      );
      const deleteButton = screen.getByRole('button', { name: '永久删除 中文参考素材' });
      await user.click(deleteButton);
      let confirmation = await screen.findByRole('dialog', { name: '永久删除资源' });
      expect(confirmation).toHaveTextContent('删除后无法找回');
      expect(confirmation).toHaveTextContent('以该资源为当前内容的画布节点及其连线也会移除');
      expect(remove).not.toHaveBeenCalled();
      await user.click(within(confirmation).getByRole('button', { name: /^取\s*消$/ }));
      await waitFor(() => expect(confirmation).not.toBeInTheDocument());
      expect(remove).not.toHaveBeenCalled();
      expect(archive).not.toHaveBeenCalled();

      await user.click(deleteButton);
      confirmation = await screen.findByRole('dialog', { name: '永久删除资源' });
      const confirmButton = within(confirmation).getByRole('button', { name: '永久删除' });
      await user.click(confirmButton);
      await user.click(confirmButton);
      const target = showArchived ? { ...assets[0], status: 'archived' } : assets[0];
      expect(remove).toHaveBeenCalledExactlyOnceWith(target);
      expect(confirmation).toBeVisible();
      await act(async () => finishDeletion());
      await waitFor(() => expect(confirmation).not.toBeInTheDocument());
      expect(archive).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog', { name: '归档资源' })).not.toBeInTheDocument();
      expect(nativeConfirm).not.toHaveBeenCalled();
    },
  );

  it('点击卡片预览打开对话框，添加和删除按钮不会打开', async () => {
    const user = userEvent.setup();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: '预览 图片参考' }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: '图片参考' })).toBeVisible());
    expect(screen.getByRole('dialog').querySelector('img')).toHaveAttribute(
      'src',
      'https://assets.example/image.png',
    );
    await user.click(screen.getByRole('button', { name: '关闭预览' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: '添加 图片参考 到画布' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.dragStart(screen.getByRole('button', { name: '预览 图片参考' }).closest('article')!);
    fireEvent.click(screen.getByRole('button', { name: '预览 图片参考' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('标题区保留资源类型、上传和折叠，不显示归档入口', () => {
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} />);

    const heading = document.querySelector('.resource-panel-heading');
    const filter = screen.getByRole('combobox', { name: '资源类型' });
    expect(heading).toContainElement(filter);
    expect(filter.closest('.ant-select')).toHaveClass('ant-select-borderless');
    expect(heading).toContainElement(screen.getByRole('button', { name: '上传资源' }));
    expect(screen.queryByRole('button', { name: '查看已归档资源' })).not.toBeInTheDocument();
    expect(heading).toContainElement(screen.getByRole('button', { name: '折叠资源栏' }));
    expect(
      heading!.querySelectorAll(':scope > .compact-select, :scope > .icon-button'),
    ).toHaveLength(3);
    expect(screen.queryByText('资源库')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '项目资源' })).not.toBeInTheDocument();
  });

  it('快捷分类按全部、图片、视频、音频、文字排列，仅由父级筛选状态决定按下项', async () => {
    const user = userEvent.setup();
    const props = panelProps({
      activeFilter: 'video',
      query: '参考',
      pagination: paginationProps({ page: 2, total: 61 }),
    });
    const { rerender } = render(<ResourcePanel {...props} />);
    const filters = within(screen.getByRole('group', { name: '资源分类' }));
    expect(filters.getAllByRole('button')).toEqual(
      ['全部', '图片', '视频', '音频', '文字'].map((name) => filters.getByRole('button', { name })),
    );
    expect(filters.getAllByRole('button', { pressed: true })).toEqual([
      filters.getByRole('button', { name: '视频' }),
    ]);

    await user.click(filters.getByRole('button', { name: '视频' }));
    expect(props.onFilterChange).not.toHaveBeenCalled();
    await user.tab();
    expect(filters.getByRole('button', { name: '音频' })).toHaveFocus();
    await user.keyboard(' ');
    expect(props.onFilterChange).toHaveBeenCalledExactlyOnceWith('audio');
    expect(filters.getByRole('button', { name: '视频', pressed: true })).toBeInTheDocument();
    expect(filters.getByRole('button', { name: '音频', pressed: false })).toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toHaveValue('参考');
    expect(props.onQueryChange).not.toHaveBeenCalled();
    expect(props.pagination?.onPageChange).not.toHaveBeenCalled();

    rerender(<ResourcePanel {...props} activeFilter="audio" />);
    expect(filters.getAllByRole('button', { pressed: true })).toEqual([
      filters.getByRole('button', { name: '音频' }),
    ]);
  });

  it('无边框分类入口仍可通过键盘打开、切换并返回焦点', async () => {
    const user = userEvent.setup();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed />);
    const filter = screen.getByRole('combobox', { name: '资源类型' });
    await user.tab();
    await user.tab();
    expect(filter).toHaveFocus();
    // jsdom 不填充 keyCode，补齐库控件依赖的原生键盘字段。
    fireEvent.keyDown(filter, { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40 });
    fireEvent.keyUp(filter, { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40 });
    await screen.findByRole('option', { name: '全部资源（3）' });
    expect(filter).toHaveAttribute('aria-expanded', 'true');
    fireEvent.keyDown(filter, { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40 });
    fireEvent.keyUp(filter, { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40 });
    fireEvent.keyDown(filter, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 });
    fireEvent.keyUp(filter, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 });
    await waitFor(() => expect(filter).toHaveAttribute('aria-expanded', 'false'));
    expect(filter).toHaveFocus();
    expect(screen.getByRole('button', { name: '预览 中文参考素材' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览 图片参考' })).not.toBeInTheDocument();
  });

  it('keeps a Chinese composition draft across a parent render and commits once', () => {
    const onQueryCommit = vi.fn();
    render(<ResourcePanelHarness onQueryCommit={onQueryCommit} />);
    const input = screen.getByPlaceholderText('搜索资源');

    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'zhong wen' } });
    fireEvent.compositionUpdate(input, { target: { value: '中文' } });
    fireEvent.click(screen.getByRole('button', { name: '触发父级重渲染' }));

    expect(input).toHaveValue('中文');
    expect(onQueryCommit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '预览 中文参考素材' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '预览 English reference' })).toBeInTheDocument();

    fireEvent.compositionEnd(input, { target: { value: '中文' } });
    fireEvent.change(input, { target: { value: '中文' } });

    expect(input).toHaveValue('中文');
    expect(onQueryCommit).toHaveBeenCalledTimes(1);
    expect(onQueryCommit).toHaveBeenCalledWith('中文');
    expect(screen.getByRole('button', { name: '预览 中文参考素材' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: '预览 English reference' }),
    ).not.toBeInTheDocument();
  });

  it('supports ordinary English input, paste updates, and deletion', async () => {
    const user = userEvent.setup();
    const onQueryCommit = vi.fn();
    render(<ResourcePanelHarness onQueryCommit={onQueryCommit} />);
    const input = screen.getByPlaceholderText('搜索资源');

    await user.type(input, 'English');
    expect(input).toHaveValue('English');
    expect(screen.getByRole('button', { name: '预览 English reference' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览 中文参考素材' })).not.toBeInTheDocument();

    fireEvent.paste(input, {
      clipboardData: { getData: () => ' reference' },
    });
    fireEvent.change(input, { target: { value: 'English reference' } });
    expect(input).toHaveValue('English reference');
    expect(onQueryCommit).toHaveBeenLastCalledWith('English reference');

    await user.clear(input);
    expect(input).toHaveValue('');
    expect(screen.getByRole('button', { name: '预览 中文参考素材' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '预览 English reference' })).toBeInTheDocument();
  });

  it('filters assets from the sidebar and keeps archive as a separate view', async () => {
    const user = userEvent.setup();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} />);

    await user.click(screen.getByRole('combobox', { name: '资源类型' }));
    await user.click(screen.getByRole('option', { name: '图片（1）' }));
    const filters = within(screen.getByRole('group', { name: '资源分类' }));
    expect(filters.getByRole('button', { name: '图片', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '预览 图片参考' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览 中文参考素材' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '归档 图片参考' })).not.toBeInTheDocument();

    await user.click(filters.getByRole('button', { name: '文字' }));
    expect(filters.getByRole('button', { name: '文字', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '预览 中文参考素材' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览 图片参考' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('combobox', { name: '资源类型' }));
    expect(screen.getByRole('option', { name: '文字（2）', selected: true })).toBeInTheDocument();
  });
});

describe('ResourcePanel 左侧贴边工具栏', () => {
  afterEach(() => {
    cleanup();
    useWorkspacePreferences.getState().setResourcePanelDocked(false);
    localStorage.removeItem(RESOURCE_PANEL_DOCKED_KEY);
    vi.restoreAllMocks();
  });

  it('显式贴边后忽略悬停和焦点，只显示打开按钮，键盘可恢复原折叠设置', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed onToggle={onToggle} />);
    const panel = screen.getByRole('complementary', { name: '项目资源' });
    await user.click(screen.getByRole('button', { name: '收至左侧' }));
    const restore = screen.getByRole('button', { name: '打开资源栏' });
    expect(restore).toHaveFocus();
    expect(panel).toHaveClass('is-docked', 'is-collapsed');
    expect(localStorage.getItem(RESOURCE_PANEL_DOCKED_KEY)).toBe('true');
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '资源列表' })).not.toBeInTheDocument();

    await user.unhover(panel);
    await user.hover(panel);
    expect(panel).toHaveClass('is-docked');
    expect(within(panel).getAllByRole('button')).toHaveLength(9);
    expect(screen.getByRole('navigation', { name: '资源类型' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: '画布操作' })).toBeInTheDocument();
    expect(restore).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(panel).toHaveClass('is-collapsed');
    expect(panel).not.toHaveClass('is-docked');
    expect(screen.getByRole('button', { name: '展开资源栏' })).toBeInTheDocument();
    expect(localStorage.getItem(RESOURCE_PANEL_DOCKED_KEY)).toBe('false');
    expect(onToggle).not.toHaveBeenCalled();
    const filters = within(screen.getByRole('group', { name: '资源分类' }));
    expect(filters.getAllByRole('button')).toHaveLength(5);
    const image = filters.getByRole('button', { name: '图片' });
    act(() => image.focus());
    await user.keyboard('{Enter}');
    expect(filters.getByRole('button', { name: '图片', pressed: true })).toHaveFocus();
    expect(screen.getByRole('button', { name: '预览 图片参考' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览 中文参考素材' })).not.toBeInTheDocument();
  });

  it('窄侧栏媒体图标点选后展开相应资源列表', async () => {
    const user = userEvent.setup();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed />);
    await user.click(screen.getByRole('button', { name: '收至左侧' }));
    await user.click(screen.getByRole('button', { name: '图片' }));
    expect(screen.getByRole('combobox', { name: '资源类型' })).toBeVisible();
    expect(screen.getByRole('button', { name: '预览 图片参考' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看已归档资源' })).not.toBeInTheDocument();
  });

  it('窄侧栏中部操作分别控制连线、连线流光和搜索', async () => {
    const user = userEvent.setup();
    const props = panelProps({ collapsed: true });
    useWorkspacePreferences.getState().setResourcePanelDocked(true);
    render(<ResourcePanel {...props} />);
    const actions = within(screen.getByRole('navigation', { name: '画布操作' }));

    await user.click(actions.getByRole('button', { name: '隐藏连线' }));
    expect(props.onShowEdgesChange).toHaveBeenCalledExactlyOnceWith(false);
    await user.click(actions.getByRole('button', { name: '关闭连线流光' }));
    expect(props.onEdgeEffectModeChange).toHaveBeenCalledExactlyOnceWith('off');
    await user.click(actions.getByRole('button', { name: '搜索' }));
    expect(props.onOpenSearch).toHaveBeenCalledExactlyOnceWith();
  });

  it('刷新后恢复贴边，移动抽屉保持原布局和桌面偏好', async () => {
    localStorage.setItem(RESOURCE_PANEL_DOCKED_KEY, 'true');
    await useWorkspacePreferences.persist.rehydrate();
    const props = panelProps();
    const view = render(<ResourcePanel {...props} />);
    expect(screen.getByRole('complementary')).toHaveClass('is-docked');
    view.unmount();

    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, 'matchMedia').mockImplementation((query) =>
      query === '(max-width: 600px)' ? { ...matchMedia(query), matches: true } : matchMedia(query),
    );
    render(<ResourcePanel {...props} />);
    expect(screen.getByRole('complementary')).toHaveClass('is-expanded');
    expect(screen.queryByRole('button', { name: '收至左侧' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '打开资源栏' })).not.toBeInTheDocument();
    expect(localStorage.getItem(RESOURCE_PANEL_DOCKED_KEY)).toBe('true');
  });
});

describe('ResourcePanel 自动收起抽屉', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('紧凑时保留筛选、上传和搜索，移除归档入口并让资源列表退出交互', () => {
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed />);
    const panel = screen.getByRole('complementary', { name: '项目资源' });
    const toggle = screen.getByRole('button', { name: '展开资源栏' });
    expect(panel).toHaveClass('is-collapsed');
    expect(screen.getByRole('combobox', { name: '资源类型' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上传资源' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '查看已归档资源' })).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('搜索资源')).toBeInTheDocument();
    expect(
      within(screen.getByRole('group', { name: '资源分类' })).getAllByRole('button'),
    ).toHaveLength(5);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(toggle.querySelector('.lucide-chevron-down')).toBeInTheDocument();
    const list = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(list).toHaveAttribute('inert');
    expect(list).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('button', { name: '预览 图片参考' })).not.toBeInTheDocument();
  });

  it('悬停和移开只临时展开/收起，不调用持久化回调', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed onToggle={onToggle} />);
    const panel = screen.getByRole('complementary');
    await user.hover(panel);
    expect(panel).toHaveClass('is-expanded');
    expect(screen.getByRole('region', { name: '资源列表' })).not.toHaveAttribute('inert');
    await user.unhover(panel);
    expect(panel).toHaveClass('is-collapsed');
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('点击箭头固定展开，再次点击立即收起，不被残留悬停或焦点重新撑开', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed onToggle={onToggle} />);
    const panel = screen.getByRole('complementary');
    await user.click(screen.getByRole('button', { name: '展开资源栏' }));
    const toggle = screen.getByRole('button', { name: '折叠资源栏' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByRole('button', { name: '触发父级重渲染' }));
    expect(panel).toHaveClass('is-expanded');
    await user.click(toggle);
    expect(panel).toHaveClass('is-collapsed');
    expect(toggle).toHaveFocus();
    expect(onToggle).toHaveBeenCalledTimes(2);
    const upload = screen.getByRole('button', { name: '上传资源' });
    // user-event 不提供 relatedTarget；显式模拟栏内移动，不能误认为离开后重进。
    fireEvent.mouseOut(toggle, { relatedTarget: upload });
    fireEvent.mouseOver(upload, { relatedTarget: toggle });
    expect(panel).toHaveClass('is-collapsed');
    await user.unhover(panel);
    await user.hover(panel);
    expect(panel).toHaveClass('is-expanded');
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it('搜索输入含 IME 草稿时移开鼠标不收起，点击画布侧才结束临时展开', async () => {
    const user = userEvent.setup();
    const onQueryCommit = vi.fn();
    render(<ResourcePanelHarness onQueryCommit={onQueryCommit} initiallyCollapsed />);
    const panel = screen.getByRole('complementary');
    const input = screen.getByPlaceholderText('搜索资源');
    await user.click(input);
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'zhong wen' } });
    await user.hover(screen.getByRole('button', { name: '触发父级重渲染' }));
    expect(panel).toHaveClass('is-expanded');
    expect(input).toHaveFocus();
    expect(onQueryCommit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(panel).toHaveClass('is-expanded');
    fireEvent.compositionEnd(input, { target: { value: '中文' } });
    expect(onQueryCommit).toHaveBeenCalledExactlyOnceWith('中文');
    expect(screen.getByRole('button', { name: '预览 中文参考素材' })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(panel).toHaveClass('is-collapsed');
    expect(input).not.toHaveFocus();
    expect(input).toHaveValue('中文');
  });

  it('键盘聚焦可临时展开，Escape 收起并返回箭头，重新聚焦搜索可再次展开', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed onToggle={onToggle} />);
    await user.tab();
    await user.tab();
    const panel = screen.getByRole('complementary');
    expect(screen.getByRole('combobox', { name: '资源类型' })).toHaveFocus();
    expect(panel).toHaveClass('is-expanded');
    await user.keyboard('{Escape}');
    expect(panel).toHaveClass('is-collapsed');
    expect(screen.getByRole('button', { name: '展开资源栏' })).toHaveFocus();
    await user.tab();
    expect(screen.getByPlaceholderText('搜索资源')).toHaveFocus();
    expect(panel).toHaveClass('is-expanded');
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('仅悬停、焦点仍在画布侧时 Escape 也收起，但不抢焦点或写入偏好', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed onToggle={onToggle} />);
    const outside = screen.getByRole('button', { name: '触发父级重渲染' });
    await user.click(outside);
    const panel = screen.getByRole('complementary');
    await user.hover(panel);
    expect(panel).toHaveClass('is-expanded');
    expect(outside).toHaveFocus();
    fireEvent.keyDown(outside, { key: 'Escape', isComposing: true });
    expect(panel).toHaveClass('is-expanded');
    const handledEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    handledEscape.preventDefault();
    fireEvent(outside, handledEscape);
    expect(panel).toHaveClass('is-expanded');
    await user.keyboard('{Escape}');
    expect(panel).toHaveClass('is-collapsed');
    expect(outside).toHaveFocus();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('触屏点击箭头也能固定和收起，不依赖 hover', async () => {
    const user = userEvent.setup();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed />);
    const toggle = screen.getByRole('button', { name: '展开资源栏' });
    await user.pointer([{ keys: '[TouchA>]', target: toggle }, { keys: '[/TouchA]' }]);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await user.pointer([{ keys: '[TouchA>]', target: toggle }, { keys: '[/TouchA]' }]);
    expect(screen.getByRole('complementary')).toHaveClass('is-collapsed');
  });

  it('Select 浮层保持在抽屉交互范围，跨入选项不收起，选择后保留筛选', async () => {
    const user = userEvent.setup();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed />);
    const panel = screen.getByRole('complementary');
    const select = screen.getByRole('combobox', { name: '资源类型' });
    await user.click(select);
    const option = await screen.findByRole('option', { name: '图片（1）' });
    expect(panel).toContainElement(option);
    await user.hover(option);
    expect(panel).toHaveClass('is-expanded');
    await user.click(option);
    expect(screen.getByRole('button', { name: '预览 图片参考' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览 中文参考素材' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '触发父级重渲染' }));
    expect(panel).toHaveClass('is-collapsed');
    await user.hover(panel);
    expect(screen.getByRole('button', { name: '预览 图片参考' })).toBeInTheDocument();
  });

  it('预览和确认弹窗在 portal 中交互时保持列表及其返回焦点', async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed onDelete={onDelete} />);
    const panel = screen.getByRole('complementary');
    await user.hover(panel);
    const preview = screen.getByRole('button', { name: '预览 图片参考' });
    await user.click(preview);
    const dialog = await screen.findByRole('dialog', { name: '图片参考' });
    await user.hover(within(dialog).getByRole('button', { name: '关闭预览' }));
    expect(panel).not.toContainElement(dialog);
    expect(panel).toHaveClass('is-expanded');
    expect(preview).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '关闭预览' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await user.hover(panel);
    await user.click(screen.getByRole('button', { name: '永久删除 图片参考' }));
    const confirm = await screen.findByRole('dialog', { name: '永久删除资源' });
    await user.hover(within(confirm).getByRole('button', { name: '永久删除' }));
    expect(panel).toHaveClass('is-expanded');
    await user.click(within(confirm).getByRole('button', { name: /^取\s*消$/ }));
    await waitFor(() => expect(confirm).not.toBeInTheDocument());
    expect(onDelete).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '触发父级重渲染' }));
    expect(panel).toHaveClass('is-collapsed');
  });

  it('父级重命名弹窗单独锁定展开，关闭后恢复自动收起且不写固定偏好', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const view = render(
      <ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed onToggle={onToggle} />,
    );
    const panel = screen.getByRole('complementary');
    view.rerender(
      <ResourcePanelHarness
        onQueryCommit={vi.fn()}
        initiallyCollapsed
        onToggle={onToggle}
        isRenameDialogOpen
      />,
    );
    await user.click(screen.getByRole('button', { name: '触发父级重渲染' }));
    expect(panel).toHaveClass('is-expanded');
    view.rerender(
      <ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed onToggle={onToggle} />,
    );
    expect(panel).toHaveClass('is-collapsed');
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('拖出资源后收起但保留原卡片 DOM，拖拽结束不误打开预览或固定抽屉', async () => {
    const user = userEvent.setup();
    const onDrag = vi.fn();
    const onToggle = vi.fn();
    render(
      <ResourcePanelHarness
        onQueryCommit={vi.fn()}
        initiallyCollapsed
        onDrag={onDrag}
        onToggle={onToggle}
      />,
    );
    const panel = screen.getByRole('complementary');
    await user.hover(panel);
    const preview = screen.getByRole('button', { name: '预览 图片参考' });
    const card = preview.closest('article')!;
    fireEvent.dragStart(card);
    expect(onDrag).toHaveBeenCalledWith(expect.anything(), assets[2]);
    fireEvent.dragLeave(panel, { relatedTarget: document.body, clientX: 500, clientY: 500 });
    expect(panel).toHaveClass('is-collapsed');
    expect(card).toBeInTheDocument();
    expect(panel.querySelectorAll('article')).toHaveLength(assets.length);
    fireEvent.dragEnd(card);
    fireEvent.click(preview);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(panel).toHaveClass('is-collapsed');
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('原生拖拽没有外部 mouseout 或 dragleave 时仍按落点清除残留悬停', async () => {
    const user = userEvent.setup();
    render(<ResourcePanelHarness onQueryCommit={vi.fn()} initiallyCollapsed />);
    const panel = screen.getByRole('complementary');
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 248, 340));
    await user.hover(panel);
    const card = screen.getByRole('button', { name: '预览 图片参考' }).closest('article')!;
    fireEvent.dragStart(card);
    expect(panel).toHaveClass('is-expanded');
    const end = createEvent.dragEnd(card);
    Object.defineProperties(end, { clientX: { value: 500 }, clientY: { value: 500 } });
    fireEvent(card, end);
    expect(panel).toHaveClass('is-collapsed');
    expect(card).toBeInTheDocument();
  });

  it('紧凑状态仍支持文件选择、拖入上传和进度提示', () => {
    const onFiles = vi.fn();
    const onDrop = vi.fn();
    const view = render(
      <ResourcePanelHarness
        onQueryCommit={vi.fn()}
        initiallyCollapsed
        onFiles={onFiles}
        onDrop={onDrop}
      />,
    );
    const panel = screen.getByRole('complementary');
    const file = new File(['demo'], 'sample.txt', { type: 'text/plain' });
    const input = panel.querySelector('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [file] } });
    expect(onFiles).toHaveBeenCalledExactlyOnceWith([file]);
    fireEvent.drop(panel, { dataTransfer: { files: [file] } });
    expect(onDrop).toHaveBeenCalledTimes(1);
    view.rerender(
      <ResourcePanelHarness
        onQueryCommit={vi.fn()}
        onFiles={onFiles}
        initiallyCollapsed
        uploading
      />,
    );
    expect(within(panel).getByRole('status')).toHaveTextContent('35%');
    expect(screen.getByRole('button', { name: '上传资源' })).toBeEnabled();
    const nextInput = panel.querySelector('input[type="file"]')!;
    expect(nextInput).toBeEnabled();
    const nextFile = new File(['another'], 'another.txt', { type: 'text/plain' });
    fireEvent.change(nextInput, { target: { files: [nextFile] } });
    expect(onFiles).toHaveBeenCalledTimes(2);
    expect(onFiles).toHaveBeenLastCalledWith([nextFile]);
    expect(panel).toHaveClass('is-collapsed');
  });
});

/** 页控件只接受服务端当前页总数，不把夹具中的三条资源当作完整目录。 */
function paginationProps(patch: Partial<ProjectAssetPagination> = {}): ProjectAssetPagination {
  return {
    page: 1,
    pageSize: 50,
    total: 101,
    loading: false,
    error: null,
    onPageChange: vi.fn(),
    onRetry: vi.fn(),
    ...patch,
  };
}

describe('ResourcePanel 服务端分页', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('显示服务端总数和显式上一页/下一页，滚动不追加资源', () => {
    const pagination = paginationProps();
    const props = panelProps({ pagination });
    const view = render(<ResourcePanel {...props} />);
    expect(screen.getByText('共 101 项')).toBeInTheDocument();
    expect(screen.getByText('第 1 / 3 页')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上一页资源' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '下一页资源' }));
    expect(pagination.onPageChange).toHaveBeenCalledExactlyOnceWith(2);
    const list = screen.getByRole('region', { name: '资源列表' });
    list.scrollTop = 500;
    fireEvent.scroll(list);
    expect(pagination.onPageChange).toHaveBeenCalledTimes(1);
    view.rerender(
      <ResourcePanel {...props} assets={[assets[0]]} pagination={{ ...pagination, page: 3 }} />,
    );
    expect(list.scrollTop).toBe(0);
    expect(screen.getByText('第 3 / 3 页')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下一页资源' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '上一页资源' }));
    expect(pagination.onPageChange).toHaveBeenLastCalledWith(2);
  });

  it('不对服务端命中结果再次做名称搜索，也不使用当前页数量冒充分类统计', async () => {
    const props = panelProps({
      assets: [assets[2]],
      activeFilter: 'image',
      query: '元数据别名',
      pagination: paginationProps({ total: 4001 }),
    });
    render(<ResourcePanel {...props} />);
    const preview = screen.getByRole('button', { name: '预览 图片参考' });
    fireEvent.load(within(preview).getByRole('img'));
    expect(preview.textContent).toBe('');
    expect(preview).toHaveAttribute('title', '图片参考');
    expect(screen.getByText('共 4001 项')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: '资源类型' }));
    expect(await screen.findByRole('option', { name: '全部资源' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '图片' })).toBeInTheDocument();
    expect(screen.queryByText(/全部资源（/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('option', { name: '音频' }));
    expect(props.onFilterChange).toHaveBeenCalledExactlyOnceWith('audio', {
      value: 'audio',
      label: '音频',
    });
    expect(screen.queryByRole('button', { name: /查看已归档资源|查看可用资源/ })).toBeNull();
    expect(props.onToggleArchived).not.toHaveBeenCalled();
  });

  it('加载和失败不同于空数据，错误可以重试且不展示过期卡片', () => {
    const pagination = paginationProps({ loading: true, total: null });
    const props = panelProps({ pagination });
    const view = render(<ResourcePanel {...props} />);
    expect(screen.getByRole('region', { name: '资源列表' })).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('正在加载资源');
    expect(screen.queryByText('还没有资源')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '预览 图片参考' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下一页资源' })).toBeDisabled();
    expect(screen.getByText('总数待查询')).toBeInTheDocument();
    view.rerender(
      <ResourcePanel
        {...props}
        pagination={{ ...pagination, loading: false, error: '连接中断' }}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('连接中断');
    expect(screen.queryByText('没有匹配资源')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重试加载资源' }));
    expect(pagination.onRetry).toHaveBeenCalledTimes(1);
    view.rerender(
      <ResourcePanel {...props} pagination={{ ...pagination, loading: false, total: 101 }} />,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '预览 图片参考' })).toBeInTheDocument();
  });

  it.each([
    { query: '', showArchived: false, title: '还没有资源' },
    { query: '无结果', showArchived: false, title: '没有匹配资源' },
    { query: '', showArchived: true, title: '暂无已归档资源' },
  ])('空列表保留筛选语义：$title', ({ query, showArchived, title }) => {
    render(
      <ResourcePanel
        {...panelProps({
          assets: [],
          query,
          showArchived,
          pagination: paginationProps({ total: 0 }),
        })}
      />,
    );
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.getByText('共 0 项')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上一页资源' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '下一页资源' })).toBeDisabled();
  });

  it('分页控制仍随 hover 展开并退出收起态交互，IME 草稿只在提交后回调', async () => {
    const onQueryCommit = vi.fn();
    const pagination = paginationProps();
    render(
      <ResourcePanelHarness
        onQueryCommit={onQueryCommit}
        pagination={pagination}
        initiallyCollapsed
      />,
    );
    const panel = screen.getByRole('complementary');
    const nav = panel.querySelector('.resource-pagination');
    expect(nav).toHaveAttribute('inert');
    const user = userEvent.setup();
    await user.hover(panel);
    expect(nav).not.toHaveAttribute('inert');
    const input = screen.getByPlaceholderText('搜索资源');
    await user.click(input);
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '中文查询' } });
    fireEvent.click(screen.getByRole('button', { name: '触发父级重渲染' }));
    expect(input).toHaveValue('中文查询');
    expect(onQueryCommit).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input, { data: '中文查询' });
    expect(onQueryCommit).toHaveBeenCalledExactlyOnceWith('中文查询');
    await user.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(onQueryCommit).toHaveBeenLastCalledWith('');
    await user.click(screen.getByRole('button', { name: '下一页资源' }));
    expect(pagination.onPageChange).toHaveBeenCalledExactlyOnceWith(2);
  });

  it('选择使用完整资源；翻页不替换已打开预览和原文件下载目标', async () => {
    const runDownload = vi.spyOn(assetDownload, 'downloadNodeAsset').mockResolvedValue(undefined);
    const props = panelProps({ assets: [assets[2]], pagination: paginationProps() });
    const view = render(<ResourcePanel {...props} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '添加 图片参考 到画布' }));
    expect(props.onAddAsset).toHaveBeenCalledExactlyOnceWith(assets[2]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '预览 图片参考' }));
    const dialog = await screen.findByRole('dialog', { name: '图片参考' });
    view.rerender(
      <ResourcePanel
        {...props}
        assets={[assets[0]]}
        pagination={{ ...props.pagination!, page: 2 }}
      />,
    );
    expect(dialog).toBeInTheDocument();
    expect(dialog.querySelector('img')).toHaveAttribute('src', assets[2].contentUrl);
    await user.click(within(dialog).getByRole('button', { name: '下载原文件' }));
    await waitFor(() => expect(runDownload).toHaveBeenCalledOnce());
    expect(runDownload).toHaveBeenCalledWith(assets[2], { signal: expect.any(AbortSignal) });
  });

  it('归档页禁止拖拽和添加，仍支持恢复、预览与永久删除确认', async () => {
    const archived = { ...assets[0], status: 'archived' as const };
    const props = panelProps({
      assets: [archived],
      showArchived: true,
      pagination: paginationProps({ total: 1 }),
    });
    render(<ResourcePanel {...props} />);
    expect(screen.getByRole('article')).toHaveAttribute('draggable', 'false');
    expect(screen.queryByRole('button', { name: /添加.*到画布/ })).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: `恢复 ${archived.name}` }));
    expect(props.onArchiveAsset).toHaveBeenCalledExactlyOnceWith(archived);
    await user.click(screen.getByRole('button', { name: `永久删除 ${archived.name}` }));
    const dialog = await screen.findByRole('dialog', { name: '永久删除资源' });
    expect(props.onDeleteAsset).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: '永久删除' }));
    await waitFor(() => expect(props.onDeleteAsset).toHaveBeenCalledExactlyOnceWith(archived));
  });

  it('支持本页半选、全选和批量永久删除，成功后清空选择', async () => {
    const onDeleteAssets = vi.fn().mockResolvedValue(undefined);
    const props = panelProps({
      assets,
      pagination: paginationProps({ total: assets.length }),
      onDeleteAssets,
    });
    render(<ResourcePanel {...props} />);
    const user = userEvent.setup();
    const selectAll = screen.getByRole('checkbox', { name: '全选本页资源' });
    await user.click(screen.getByRole('checkbox', { name: `选择 ${assets[0].name}` }));
    expect(selectAll).toBePartiallyChecked();
    expect(screen.getByRole('button', { name: /永久删除所选（1）/ })).toBeEnabled();
    await user.click(selectAll);
    expect(selectAll).toBeChecked();
    for (const asset of assets)
      expect(screen.getByRole('checkbox', { name: `选择 ${asset.name}` })).toBeChecked();
    await user.click(screen.getByRole('button', { name: /永久删除所选（3）/ }));
    const dialog = await screen.findByRole('dialog', { name: '永久删除所选资源' });
    expect(dialog).toHaveTextContent(
      '将永久删除所选 3 项资源，删除后无法找回。以这些资源为当前内容的画布节点及其连线也会移除。确定继续吗？',
    );
    await user.click(within(dialog).getByRole('button', { name: '永久删除 3 项' }));
    await waitFor(() => expect(onDeleteAssets).toHaveBeenCalledExactlyOnceWith(assets));
    await waitFor(() => expect(selectAll).not.toBeChecked());
    expect(screen.getByRole('button', { name: /永久删除所选（0）/ })).toBeDisabled();
  });

  it('翻页会清理不可见选择，批量删除失败则保留选择供重试', async () => {
    const onDeleteAssets = vi.fn().mockRejectedValue(new Error('合成删除失败'));
    const props = panelProps({
      assets: [assets[0]],
      pagination: paginationProps({ total: 2 }),
      onDeleteAssets,
    });
    const view = render(<ResourcePanel {...props} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: `选择 ${assets[0].name}` }));
    await user.click(screen.getByRole('button', { name: /永久删除所选（1）/ }));
    const dialog = await screen.findByRole('dialog', { name: '永久删除所选资源' });
    await user.click(within(dialog).getByRole('button', { name: '永久删除 1 项' }));
    await waitFor(() => expect(onDeleteAssets).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('checkbox', { name: `选择 ${assets[0].name}` })).toBeChecked();
    view.rerender(
      <ResourcePanel
        {...props}
        assets={[assets[1]]}
        pagination={{ ...props.pagination!, page: 2 }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /永久删除所选（0）/ })).toBeDisabled(),
    );
    expect(screen.getByRole('checkbox', { name: `选择 ${assets[1].name}` })).not.toBeChecked();
  });

  it('支持切换「仅当前项目」且不渲染「清理未引用」按钮，并仅对有过期时间的资源展示倒计时', async () => {
    const onToggleProjectOnly = vi.fn();
    const expiringAssets = [
      {
        ...assets[0],
        metadata: {
          generated: true,
          expiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
          retentionHours: 504,
        },
      },
      { ...assets[1], metadata: { generated: true } },
    ];
    const props = panelProps({
      assets: expiringAssets,
      pagination: paginationProps({ total: expiringAssets.length }),
      projectOnly: true,
      onToggleProjectOnly,
    });
    render(<ResourcePanel {...props} />);
    const user = userEvent.setup();

    const scopeToggle = screen.getByRole('checkbox', { name: '仅显示当前项目资源' });
    expect(scopeToggle).toBeChecked();
    await user.click(scopeToggle);
    expect(onToggleProjectOnly).toHaveBeenCalledTimes(1);

    expect(screen.queryByRole('button', { name: /清理未引用/ })).not.toBeInTheDocument();
    expect(screen.getAllByText(/后过期/)).toHaveLength(1);
    expect(screen.getByText('2天后过期')).toBeInTheDocument();
  });
});
