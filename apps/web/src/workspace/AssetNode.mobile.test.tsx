import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { NodeProps } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetFlowNode } from '../canvas-utils';
import {
  AssetNode,
  CanvasSelectionModeContext,
  NodeContentContext,
  NodeDeleteContext,
  NodeEnabledContext,
  NodeImageEditContext,
  NodeLabelChangeContext,
  NodePromptContext,
  NodeSelectionContext,
  NodeVideoRecreationContext,
} from './AssetNode';

const viewport = vi.hoisted(() => ({ mobile: true }));
vi.mock('./MobileWorkspacePanel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./MobileWorkspacePanel')>()),
  useMobileWorkspace: () => viewport.mobile,
}));
vi.mock('@xyflow/react', () => ({
  useStore: (selector: (state: unknown) => unknown) =>
    selector({ transform: [0, 0, 0.5], width: 390, height: 844, nodes: [] }),
  useNodeConnections: () => [],
  useUpdateNodeInternals: () => () => {},
  Handle: () => null,
  Position: { Top: 'top', Right: 'right', Bottom: 'bottom', Left: 'left' },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(() => {
  viewport.mobile = true;
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('禁止真实请求')));
  vi.stubEnv('NODE_ENV', 'development');
});

/** 所有写入都是测试回调；使用合成资产，不加载真实媒体或请求服务。 */
function fixture(overrides: Partial<AssetFlowNode['data']> = {}) {
  const props = {
    id: 'mobile-node',
    data: { label: '手机图片', mediaType: 'image', mode: 'generate', ...overrides },
    selected: false,
  } as NodeProps<AssetFlowNode>;
  const actions = {
    select: vi.fn(),
    rename: vi.fn(),
    enabled: vi.fn(),
    delete: vi.fn(),
    upload: vi.fn().mockResolvedValue(undefined),
    saveText: vi.fn().mockResolvedValue(undefined),
    prompt: vi.fn(),
    edit: vi.fn(),
    recreate: vi.fn(),
  };
  const tree = (selectionMode = false) => (
    <CanvasSelectionModeContext.Provider value={selectionMode}>
      <NodeSelectionContext.Provider value={actions.select}>
        <NodeLabelChangeContext.Provider value={actions.rename}>
          <NodeEnabledContext.Provider value={actions.enabled}>
            <NodeDeleteContext.Provider value={actions.delete}>
              <NodeContentContext.Provider value={actions}>
                <NodePromptContext.Provider value={actions.prompt}>
                  <NodeImageEditContext.Provider value={actions.edit}>
                    <NodeVideoRecreationContext.Provider value={actions.recreate}>
                      <AssetNode {...props} />
                    </NodeVideoRecreationContext.Provider>
                  </NodeImageEditContext.Provider>
                </NodePromptContext.Provider>
              </NodeContentContext.Provider>
            </NodeDeleteContext.Provider>
          </NodeEnabledContext.Provider>
        </NodeLabelChangeContext.Provider>
      </NodeSelectionContext.Provider>
    </CanvasSelectionModeContext.Provider>
  );
  const view = render(tree());
  return { ...view, actions, tree };
}

describe('手机节点操作面板', () => {
  it('默认只保留一个 Antd 入口，悬停和选中不展开按钮条', async () => {
    const view = fixture();
    const node = view.container.querySelector<HTMLElement>('.flow-asset-node')!;
    const trigger = screen.getByRole('button', { name: '节点操作：手机图片' });
    expect(trigger).toHaveClass('ant-btn');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger.style.getPropertyValue('--flow-node-inverse-zoom')).toBe('2');
    const title = within(node).getByRole('button', { name: '重命名：手机图片' });
    const edit = within(node).getByRole('button', { name: '编辑节点名称：手机图片' });
    expect(within(node).getAllByRole('button', { name: /^节点操作：/ })).toEqual([trigger]);
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
    expect(within(node).getAllByRole('button')).toEqual([title, edit, trigger]);
    await userEvent.click(title);
    const draft = within(node).getByRole('textbox', { name: '编辑节点名称' });
    expect(draft).toHaveFocus();
    fireEvent.change(draft, { target: { value: '放弃改名' } });
    fireEvent.keyDown(draft, { key: 'Escape' });
    expect(view.actions.rename).not.toHaveBeenCalled();
    await userEvent.click(within(node).getByRole('button', { name: '编辑节点名称：手机图片' }));
    const input = within(node).getByRole('textbox', { name: '编辑节点名称' });
    expect(input).toHaveValue('手机图片');
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: '行内改名' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(view.actions.rename).toHaveBeenCalledExactlyOnceWith('mobile-node', '行内改名');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.mouseEnter(node);
    expect(node.querySelectorAll('.flow-node-mobile-trigger')).toHaveLength(1);
    expect(node.querySelector('.flow-node-header')).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(trigger);
    const panel = screen.getByRole('dialog', { name: '节点操作：手机图片' });
    expect(within(panel).getByRole('button', { name: '重命名节点：手机图片' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: '查看节点信息' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: '查看生成提示词：手机图片' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: '停用节点' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: '上传到节点：手机图片' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: '下载图片' })).toBeDisabled();
    expect(within(panel).getByRole('button', { name: '删除节点：手机图片' })).toBeEnabled();
    expect(within(panel).queryByRole('button', { name: '拖动移动节点' })).not.toBeInTheDocument();
    expect(within(panel).getByText('关闭面板后，按住卡片即可移动节点')).toBeVisible();
    expect(view.actions.select).not.toHaveBeenCalled();
  });

  it('视频播放按钮独立于唯一的节点菜单，播放不打开面板或选中节点', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const contentUrl = 'https://assets.example/synthetic.mp4';
    const view = fixture({
      mediaType: 'video',
      label: '手机视频',
      runStatus: 'succeeded',
      resultAsset: { assetId: 'synthetic-video', version: 1, mimeType: 'video/mp4', contentUrl },
    });
    const node = within(view.container);
    const trigger = node.getByRole('button', { name: '节点操作：手机视频' });
    expect(node.getAllByRole('button', { name: /^节点操作：/ })).toEqual([trigger]);
    const video = view.container.querySelector('video');
    expect(video).not.toHaveAttribute('src');
    await userEvent.click(node.getByRole('button', { name: '播放视频' }));
    expect(play).toHaveBeenCalledOnce();
    expect(video).toHaveAttribute('src', contentUrl);
    expect(fetch).not.toHaveBeenCalled();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(view.actions.select).not.toHaveBeenCalled();
    expect(view.actions.rename).not.toHaveBeenCalled();
    await userEvent.click(trigger);
    const panel = screen.getByRole('dialog', { name: '节点操作：手机视频' });
    expect(within(panel).getByRole('button', { name: '下载视频' })).toBeEnabled();
    expect(play).toHaveBeenCalledOnce();
  });

  it('键盘打开、Escape 和关闭按钮均可返回入口焦点', async () => {
    fixture();
    const trigger = screen.getByRole('button', { name: '节点操作：手机图片' });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    const panel = screen.getByRole('dialog', { name: '节点操作：手机图片' });
    await waitFor(() =>
      expect(within(panel).getByRole('button', { name: '重命名节点：手机图片' })).toHaveFocus(),
    );
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(trigger);
    await userEvent.click(screen.getByRole('button', { name: '关闭节点操作：手机图片' }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('保留禁用状态，并且切换状态、上传与删除只执行一次', async () => {
    const view = fixture({ runStatus: 'running' });
    await userEvent.click(screen.getByRole('button', { name: '节点操作：手机图片' }));
    const panel = screen.getByRole('dialog', { name: '节点操作：手机图片' });
    const upload = within(panel).getByRole('button', { name: '上传到节点：手机图片' });
    expect(upload).toBeDisabled();
    await userEvent.click(upload);
    expect(view.actions.upload).not.toHaveBeenCalled();
    await userEvent.click(within(panel).getByRole('button', { name: '停用节点' }));
    expect(view.actions.enabled).toHaveBeenCalledExactlyOnceWith('mobile-node', false);
    await userEvent.click(within(panel).getByRole('button', { name: '删除节点：手机图片' }));
    expect(view.actions.delete).toHaveBeenCalledExactlyOnceWith('mobile-node');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '节点操作：手机图片' })).not.toBeInTheDocument(),
    );
  });

  it('已有图片的修改和分享可用，进入编辑前关闭抽屉', async () => {
    const view = fixture({
      runStatus: 'succeeded',
      resultAsset: {
        assetId: 'synthetic-image',
        version: 1,
        contentUrl: '/v1/assets/synthetic-image/versions/1/content',
        mimeType: 'image/png',
      },
    });
    await userEvent.click(screen.getByRole('button', { name: '节点操作：手机图片' }));
    const panel = screen.getByRole('dialog', { name: '节点操作：手机图片' });
    expect(within(panel).getByRole('button', { name: '下载图片' })).toBeEnabled();
    expect(within(panel).getByRole('button', { name: /分享/ })).toBeEnabled();
    await userEvent.click(within(panel).getByRole('button', { name: '修改图片：手机图片' }));
    expect(view.actions.edit).toHaveBeenCalledExactlyOnceWith('mobile-node');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '节点操作：手机图片' })).not.toBeInTheDocument(),
    );
  });

  it('节点信息与重命名仍可打开并保存，面板事件不触发画布选择', async () => {
    const view = fixture();
    await userEvent.click(screen.getByRole('button', { name: '节点操作：手机图片' }));
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: '节点信息' })).toBeVisible());
    await userEvent.click(screen.getByRole('button', { name: '关闭节点信息' }));
    await userEvent.click(screen.getByRole('button', { name: '重命名节点：手机图片' }));
    const input = screen.getByRole('textbox', { name: '编辑节点名称' });
    await userEvent.clear(input);
    await userEvent.type(input, '新的名称');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(view.actions.rename).toHaveBeenCalledExactlyOnceWith('mobile-node', '新的名称');
    expect(view.actions.select).not.toHaveBeenCalled();
  });

  it('桌面恢复原悬浮栏，返回手机以及进入框选均保持收起', async () => {
    const view = fixture();
    await userEvent.click(screen.getByRole('button', { name: '节点操作：手机图片' }));
    viewport.mobile = false;
    view.rerender(view.tree());
    expect(screen.queryByRole('button', { name: '节点操作：手机图片' })).not.toBeInTheDocument();
    expect(
      view.container.querySelector('.flow-node-header.flow-node-floating-controls'),
    ).not.toBeNull();
    expect(screen.getByRole('button', { name: '查看节点信息' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '拖动移动节点' })).toBeNull();
    viewport.mobile = true;
    view.rerender(view.tree());
    expect(screen.getByRole('button', { name: '节点操作：手机图片' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await userEvent.click(screen.getByRole('button', { name: '节点操作：手机图片' }));
    view.rerender(view.tree(true));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '节点操作：手机图片' })).not.toBeInTheDocument();
    view.rerender(view.tree());
    expect(screen.getByRole('button', { name: '节点操作：手机图片' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });
});
