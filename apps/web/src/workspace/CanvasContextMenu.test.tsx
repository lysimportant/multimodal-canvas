import '@testing-library/jest-dom/vitest';

import { App as AntApp } from 'antd';
import {
  act,
  cleanup,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, type ComponentProps, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AssetFlowNode } from '../canvas-utils';
import { getConnectionDropCreateGroups, getConnectionDropNodePosition } from '../connection-utils';
import { CanvasContextMenu } from './CanvasContextMenu';
import { createNodeRunControlStore } from './node-run-control';

const { fetchNodeEchoText } = vi.hoisted(() => ({ fetchNodeEchoText: vi.fn() }));

vi.mock('./node-echo-text', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./node-echo-text')>();
  return { ...actual, fetchNodeEchoText };
});

function render(element: ReactNode) {
  return renderComponent(element, {
    wrapper: ({ children }) => {
      const messageContainer = useRef<HTMLDivElement>(null);
      return (
        <AntApp component={false} message={{ getContainer: () => messageContainer.current! }}>
          <div ref={messageContainer} data-testid="context-menu-messages" />
          {children}
        </AntApp>
      );
    },
  });
}

/** 使用实际画布命令契约，未设置的回调保持缺省。 */
function props(
  overrides: Partial<ComponentProps<typeof CanvasContextMenu>> = {},
): ComponentProps<typeof CanvasContextMenu> {
  return {
    target: {
      kind: 'canvas',
      clientPosition: { x: 40, y: 80 },
      flowPosition: { x: 200, y: 100 },
      returnFocusTo: null,
    },
    busy: false,
    canDeleteNode: true,
    onRunNode: vi.fn(),
    onCenterNode: vi.fn(),
    onNodeEnabledChange: vi.fn(),
    onDeleteNode: vi.fn(),
    onAddGenerateNode: vi.fn(),
    onAddConnectedGenerateNode: vi.fn(),
    onRequestUpload: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

/** 有提示词与可编辑图片的测试节点。 */
function node(data: Partial<AssetFlowNode['data']> = {}): AssetFlowNode {
  return {
    id: 'image-1',
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: '产品图',
      mediaType: 'image',
      mode: 'generate',
      prompt: '白色背景',
      assetId: 'asset-1',
      contentUrl: '/assets/1',
      ...data,
    },
  };
}

/** 补齐 jsdom 的布局属性，让真实 Menu 识别可聚焦的可见项。 */
function exposeMenuItems() {
  for (const item of screen.getAllByRole('menuitem')) {
    Object.defineProperty(item, 'offsetParent', { configurable: true, value: document.body });
  }
}

/** userEvent.setup 会替换 clipboard；安装 spy 必须在它初始化之后。 */
function setupUserWithClipboard() {
  const user = userEvent.setup();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return { user, writeText };
}

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard');

beforeEach(() => {
  fetchNodeEchoText.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalClipboardDescriptor)
    Object.defineProperty(window.navigator, 'clipboard', originalClipboardDescriptor);
  else Reflect.deleteProperty(window.navigator, 'clipboard');
});

describe('CanvasContextMenu', () => {
  it('运行节点菜单调用节点停止，并在取消意图提交后显示停止中且禁止重复触发', async () => {
    const user = userEvent.setup();
    const asset = node({ runStatus: 'running' });
    const onStopNode = vi.fn();
    const runControlStore = createNodeRunControlStore();
    runControlStore.set(asset.id, { stoppable: true, stopRequested: false });
    const inputs = props({
      target: { kind: 'node', node: asset, clientPosition: { x: 40, y: 80 }, returnFocusTo: null },
      onStopNode,
      runControlStore,
    });
    render(<CanvasContextMenu {...inputs} />);

    const stop = screen.getByRole('menuitem', { name: '停止生成' });
    expect(stop).not.toHaveAttribute('aria-disabled', 'true');
    await user.click(stop);
    expect(onStopNode).toHaveBeenCalledExactlyOnceWith(asset.id);
    expect(inputs.onRunNode).not.toHaveBeenCalled();
    expect(inputs.onClose).toHaveBeenCalledExactlyOnceWith('action');

    act(() => runControlStore.set(asset.id, { stoppable: true, stopRequested: true }));
    const stopping = screen.getByRole('menuitem', { name: '停止中' });
    expect(stopping).toHaveAttribute('aria-disabled', 'true');
    await user.click(stopping);
    fireEvent.keyDown(stopping, { key: 'Enter', keyCode: 13, which: 13 });
    expect(onStopNode).toHaveBeenCalledOnce();
  });

  it('上游已受理的视频任务只显示禁用的运行中状态，不再提供停止入口', () => {
    const asset = node({
      mediaType: 'video',
      runStatus: 'running',
      upstreamTaskId: 'platform-original',
    });
    const onStopNode = vi.fn();
    const runControlStore = createNodeRunControlStore();
    runControlStore.set(asset.id, { stoppable: false, stopRequested: false });
    render(
      <CanvasContextMenu
        {...props({
          target: {
            kind: 'node',
            node: asset,
            clientPosition: { x: 40, y: 80 },
            returnFocusTo: null,
          },
          onStopNode,
          runControlStore,
        })}
      />,
    );

    expect(screen.queryByRole('menuitem', { name: '停止生成' })).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '运行中' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(onStopNode).not.toHaveBeenCalled();
  });

  it('整行悬停显示功能简述，移开后关闭且不触发动作', async () => {
    const user = userEvent.setup();
    const inputs = props();
    render(<CanvasContextMenu {...inputs} />);
    exposeMenuItems();
    const first = screen.getByRole('menuitem', { name: '创建文字生成节点' });
    await waitFor(() => expect(first).toHaveFocus());
    act(() => first.blur());
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    const item = screen.getByRole('menuitem', { name: '上传资源' });
    await user.hover(item);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('选择本地文件并加入项目资源');
    expect(item).toHaveAccessibleDescription('选择本地文件并加入项目资源');
    expect(item).not.toHaveAttribute('title');
    expect(tooltip.closest('.canvas-context-dropdown')).toBeNull();
    await user.unhover(item);
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    expect(inputs.onRequestUpload).not.toHaveBeenCalled();
    expect(inputs.onClose).not.toHaveBeenCalled();
  });

  it('方向键聚焦时显示对应简述，Enter 仍调用原创建动作', async () => {
    const user = userEvent.setup();
    const inputs = props();
    render(<CanvasContextMenu {...inputs} />);
    exposeMenuItems();
    const first = screen.getByRole('menuitem', { name: '创建文字生成节点' });
    await waitFor(() => expect(first).toHaveFocus());
    await waitFor(() => expect(first).toHaveAccessibleDescription('在此处添加文字生成节点'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('在此处添加文字生成节点');

    await user.hover(first);
    fireEvent.keyDown(first, { key: 'ArrowDown', keyCode: 40, which: 40 });
    const next = screen.getByRole('menuitem', { name: '创建图片生成节点' });
    await waitFor(() => expect(next).toHaveFocus());
    await waitFor(() => expect(next).toHaveAccessibleDescription('在此处添加图片生成节点'));
    await waitFor(() =>
      expect(screen.getByRole('tooltip')).toHaveTextContent('在此处添加图片生成节点'),
    );
    expect(first).not.toHaveAttribute('aria-describedby');
    expect(next.querySelector('[tabindex], button, a')).toBeNull();

    fireEvent.keyDown(next, { key: 'Enter', keyCode: 13, which: 13 });
    expect(inputs.onAddGenerateNode).toHaveBeenCalledExactlyOnceWith('image', { x: 200, y: 100 });
    expect(inputs.onClose).toHaveBeenCalledExactlyOnceWith('action');
  });

  it('鼠标离开仍保留键盘焦点说明，失焦后才关闭', async () => {
    const user = userEvent.setup();
    const inputs = props();
    render(<CanvasContextMenu {...inputs} />);
    exposeMenuItems();
    const item = screen.getByRole('menuitem', { name: '创建文字生成节点' });
    await waitFor(() => expect(item).toHaveFocus());
    await user.hover(item);
    await user.unhover(item);
    expect(item).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('在此处添加文字生成节点');
    act(() => item.blur());
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    expect(item).not.toHaveAttribute('aria-describedby');
    expect(inputs.onAddGenerateNode).not.toHaveBeenCalled();
  });

  it('禁用项可悬停阅读说明，但不能被点击或 Enter 激活', async () => {
    const user = userEvent.setup();
    const inputs = props({ onUndoCanvas: vi.fn(), canUndo: false });
    render(<CanvasContextMenu {...inputs} />);
    const item = screen.getByRole('menuitem', { name: '撤销' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).not.toHaveAttribute('tabindex');
    await user.hover(item);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      '撤销上一步画布操作（当前不可用）',
    );
    expect(item).toHaveAccessibleDescription('撤销上一步画布操作（当前不可用）');
    await user.click(item);
    fireEvent.keyDown(item, { key: 'Enter', keyCode: 13, which: 13 });
    fireEvent.keyDown(item, { key: ' ', keyCode: 32, which: 32 });
    expect(inputs.onUndoCanvas).not.toHaveBeenCalled();
    expect(inputs.onClose).not.toHaveBeenCalled();
  });

  it('键盘跳过禁用项，移除提示词项并提供新标签页打开与复制选中文字', async () => {
    const asset = node({ runStatus: 'running' });
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const { user, writeText } = setupUserWithClipboard();
    const inputs = props({
      target: {
        kind: 'node',
        node: asset,
        clientPosition: { x: 40, y: 80 },
        returnFocusTo: null,
        selectedText: '选中的一段文字',
      },
      onOpenRequestPrompt: vi.fn(),
      onEditImage: vi.fn(),
    });
    render(<CanvasContextMenu {...inputs} />);
    exposeMenuItems();
    expect(screen.queryByRole('menuitem', { name: '提示词' })).not.toBeInTheDocument();
    const openNewTab = screen.getByRole('menuitem', { name: '在新标签页打开' });
    await waitFor(() => expect(openNewTab).toHaveFocus());
    fireEvent.keyDown(openNewTab, { key: 'ArrowDown', keyCode: 40, which: 40 });
    const copySelection = screen.getByRole('menuitem', { name: '复制选中文字' });
    await waitFor(() => expect(copySelection).toHaveFocus());
    fireEvent.keyDown(copySelection, { key: 'ArrowDown', keyCode: 40, which: 40 });
    const center = screen.getByRole('menuitem', { name: '定位并居中节点' });
    await waitFor(() => expect(center).toHaveFocus());
    expect(screen.getByRole('menuitem', { name: '修改图片' })).not.toHaveAttribute('tabindex');
    await user.click(openNewTab);
    expect(openSpy).toHaveBeenCalledWith(
      expect.stringContaining('/assets/1'),
      '_blank',
      'noopener,noreferrer',
    );
    await user.click(copySelection);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('选中的一段文字'));
    expect(
      await within(screen.getByTestId('context-menu-messages')).findByText('已复制选中文字'),
    ).toBeVisible();
    expect(inputs.onRunNode).not.toHaveBeenCalled();
    expect(inputs.onEditImage).not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  it('创建命令保留画布坐标，点击只调用对应动作并以 action 关闭', async () => {
    const user = userEvent.setup();
    const inputs = props();
    render(<CanvasContextMenu {...inputs} />);
    const menu = await screen.findByRole('menu', { name: '画布操作' });
    expect(menu).toHaveClass('ant-dropdown-menu');
    await user.click(screen.getByRole('menuitem', { name: '创建视频生成节点' }));
    expect(inputs.onAddGenerateNode).toHaveBeenCalledExactlyOnceWith('video', { x: 200, y: 100 });
    expect(inputs.onClose).toHaveBeenCalledExactlyOnceWith('action');
    expect(inputs.onRequestUpload).not.toHaveBeenCalled();
  });

  it('空白画布短视频复刻使用原始画布坐标，选区菜单不提供该命令', async () => {
    const user = userEvent.setup();
    const onCreateVideoRecreation = vi.fn();
    const inputs = props({ onCreateVideoRecreation });
    render(<CanvasContextMenu {...inputs} />);
    await user.click(screen.getByRole('menuitem', { name: '新建短视频复刻节点' }));
    expect(onCreateVideoRecreation).toHaveBeenCalledExactlyOnceWith({ x: 200, y: 100 });
    expect(inputs.onClose).toHaveBeenCalledExactlyOnceWith('action');

    cleanup();
    render(
      <CanvasContextMenu
        {...props({
          target: {
            kind: 'selection',
            count: 2,
            clientPosition: { x: 40, y: 80 },
            flowPosition: { x: 200, y: 100 },
            returnFocusTo: null,
          },
          onCreateVideoRecreation,
          onAddSelectionGenerateNode: vi.fn(),
        })}
      />,
    );
    expect(screen.queryByRole('menuitem', { name: '新建短视频复刻节点' })).not.toBeInTheDocument();
  });

  it('复制文本优先读取文本结果的固定版本，不复制提示词或资源地址', async () => {
    const { user, writeText } = setupUserWithClipboard();
    fetchNodeEchoText.mockResolvedValue('最终可见文本');
    const asset = node({
      mediaType: 'text',
      prompt: '备用提示词',
      resultAsset: { assetId: 'text-result', version: 3, contentUrl: '/latest-text' },
    });
    render(
      <CanvasContextMenu
        {...props({
          target: {
            kind: 'node',
            node: asset,
            clientPosition: { x: 40, y: 80 },
            returnFocusTo: null,
          },
        })}
      />,
    );

    await user.click(screen.getByRole('menuitem', { name: '复制文本' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('最终可见文本'));
    expect(fetchNodeEchoText).toHaveBeenCalledOnce();
    expect(fetchNodeEchoText.mock.calls[0]?.[0].data.resultAsset?.contentUrl).toBe(
      '/v1/assets/text-result/versions/3/content',
    );
    expect(writeText).not.toHaveBeenCalledWith('备用提示词');
    expect(
      await within(screen.getByTestId('context-menu-messages')).findByText('文本已复制'),
    ).toBeVisible();
  });

  it('文本结果读取失败明确报错且不降级复制提示词', async () => {
    const { user, writeText } = setupUserWithClipboard();
    fetchNodeEchoText.mockRejectedValue(new Error('无法读取当前回显正文'));
    const asset = node({
      mediaType: 'text',
      prompt: '不能降级复制',
      resultAsset: { assetId: 'text-result', version: 2 },
    });
    render(
      <CanvasContextMenu
        {...props({
          target: {
            kind: 'node',
            node: asset,
            clientPosition: { x: 40, y: 80 },
            returnFocusTo: null,
          },
        })}
      />,
    );

    await user.click(screen.getByRole('menuitem', { name: '复制文本' }));
    expect(
      await within(screen.getByTestId('context-menu-messages')).findByText('无法读取当前回显正文'),
    ).toBeVisible();
    expect(writeText).not.toHaveBeenCalled();
  });

  it('手动输出优先读取手动正文，并从读取对象中排除旧生成结果', async () => {
    const { user, writeText } = setupUserWithClipboard();
    fetchNodeEchoText.mockResolvedValue('手动正文');
    const asset = node({
      mediaType: 'text',
      manualOutput: true,
      assetId: 'manual-body',
      contentUrl: '/manual-body',
      resultAsset: { assetId: 'stale-generated-body', version: 8, contentUrl: '/old-result' },
    });
    render(
      <CanvasContextMenu
        {...props({
          target: {
            kind: 'node',
            node: asset,
            clientPosition: { x: 40, y: 80 },
            returnFocusTo: null,
          },
        })}
      />,
    );

    await user.click(screen.getByRole('menuitem', { name: '复制文本' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('手动正文'));
    const readNode = fetchNodeEchoText.mock.calls[0]?.[0];
    expect(readNode?.data.assetId).toBe('manual-body');
    expect(readNode?.data.contentUrl).toBe('/manual-body');
    expect(readNode?.data.resultAsset).toBeUndefined();
  });

  it.each(['running', 'failed', 'cancelled'] as const)(
    '%s 运行状态不读取失效旧结果，改复制可见提示词',
    async (runStatus) => {
      const { user, writeText } = setupUserWithClipboard();
      const asset = node({
        mediaType: 'text',
        runStatus,
        prompt: '当前提示词',
        assetId: undefined,
        contentUrl: undefined,
        resultAsset: { assetId: 'stale-result', version: 4 },
      });
      render(
        <CanvasContextMenu
          {...props({
            target: {
              kind: 'node',
              node: asset,
              clientPosition: { x: 40, y: 80 },
              returnFocusTo: null,
            },
          })}
        />,
      );

      await user.click(screen.getByRole('menuitem', { name: '复制文本' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('当前提示词'));
      expect(fetchNodeEchoText).not.toHaveBeenCalled();
    },
  );

  it('没有旧版 prompt 时将 promptDocument 渲染为菜单可复制文本', async () => {
    const { user, writeText } = setupUserWithClipboard();
    const asset = node({
      prompt: undefined,
      promptDocument: { version: 1, blocks: [{ type: 'text', text: '文档中的可见提示词' }] },
      assetId: undefined,
      contentUrl: undefined,
    });
    render(
      <CanvasContextMenu
        {...props({
          target: {
            kind: 'node',
            node: asset,
            clientPosition: { x: 40, y: 80 },
            returnFocusTo: null,
          },
        })}
      />,
    );

    await user.click(screen.getByRole('menuitem', { name: '复制文本' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('文档中的可见提示词'));
    expect(fetchNodeEchoText).not.toHaveBeenCalled();
  });

  it('无文本回显时复制非空提示词，剪贴板失败明确反馈；空节点不显示复制文本', async () => {
    const { user, writeText } = setupUserWithClipboard();
    writeText.mockRejectedValueOnce(new Error('denied'));
    const promptNode = node({
      prompt: '  用户提示词  ',
      assetId: undefined,
      contentUrl: undefined,
    });
    render(
      <CanvasContextMenu
        {...props({
          target: {
            kind: 'node',
            node: promptNode,
            clientPosition: { x: 40, y: 80 },
            returnFocusTo: null,
          },
        })}
      />,
    );
    await user.click(screen.getByRole('menuitem', { name: '复制文本' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('用户提示词'));
    expect(fetchNodeEchoText).not.toHaveBeenCalled();
    expect(
      await within(screen.getByTestId('context-menu-messages')).findByText('denied'),
    ).toBeVisible();

    cleanup();
    render(
      <CanvasContextMenu
        {...props({
          target: {
            kind: 'node',
            node: node({ prompt: '   ', assetId: undefined, contentUrl: undefined }),
            clientPosition: { x: 40, y: 80 },
            returnFocusTo: null,
          },
        })}
      />,
    );
    expect(screen.queryByRole('menuitem', { name: '复制文本' })).not.toBeInTheDocument();
  });

  it('保留历史、清理候选的禁用条件，不调用未接入的可选命令', async () => {
    const user = userEvent.setup();
    const inputs = props({
      onUndoCanvas: vi.fn(),
      onRedoCanvas: vi.fn(),
      onClearCanvas: vi.fn(),
      onClearEmptyNodes: vi.fn(),
      canUndo: false,
      canRedo: true,
      canClearCanvas: false,
      clearCounts: { nodes: 0, edges: 0, groups: 0, emptyNodes: 0, emptyNodeEdges: 0 },
    });
    render(<CanvasContextMenu {...inputs} />);
    for (const name of ['撤销', '清理空节点', '清空画布']) {
      const item = screen.getByRole('menuitem', { name });
      expect(item).toHaveAttribute('aria-disabled', 'true');
      await user.click(item);
    }
    expect(inputs.onUndoCanvas).not.toHaveBeenCalled();
    expect(inputs.onClearCanvas).not.toHaveBeenCalled();
    expect(inputs.onClearEmptyNodes).not.toHaveBeenCalled();
    expect(inputs.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('menuitem', { name: '搜索' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: '重做' }));
    expect(inputs.onRedoCanvas).toHaveBeenCalledOnce();
  });

  it.each(['queued', 'preparing', 'running', 'processing', 'cancel_requested'] as const)(
    '%s 节点提供停止入口且防止重复停止，同时仍能查看提示词记录',
    async (runStatus) => {
      const asset = node({ runStatus });
      const runControlStore = createNodeRunControlStore();
      runControlStore.set(asset.id, {
        stoppable: true,
        stopRequested: runStatus === 'cancel_requested',
      });
      const onStopNode = vi.fn((nodeId: string) => {
        runControlStore.set(nodeId, { stoppable: true, stopRequested: true });
      });
      const inputs = props({
        target: {
          kind: 'node',
          node: asset,
          clientPosition: { x: 40, y: 80 },
          returnFocusTo: null,
        },
        onOpenRequestPrompt: vi.fn(),
        onEditImage: vi.fn(),
        canDeleteNode: false,
        runControlStore,
      });
      const view = render(<CanvasContextMenu {...inputs} />);
      expect(screen.getByRole('menu', { name: '产品图节点操作' })).toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: '开始生成' })).not.toBeInTheDocument();
      expect(screen.queryByRole('menuitem', { name: '生成到新节点' })).not.toBeInTheDocument();

      const stopName = runStatus === 'cancel_requested' ? '停止中' : '停止生成';
      const stopWithoutHandler = screen.getByRole('menuitem', { name: stopName });
      expect(stopWithoutHandler).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(stopWithoutHandler);
      fireEvent.keyDown(stopWithoutHandler, { key: 'Enter', keyCode: 13, which: 13 });
      expect(onStopNode).not.toHaveBeenCalled();
      expect(inputs.onClose).not.toHaveBeenCalled();

      for (const name of ['修改图片', '删除节点']) {
        const item = screen.getByRole('menuitem', { name });
        expect(item).toHaveAttribute('aria-disabled', 'true');
        if (name === '删除节点') {
          fireEvent.pointerEnter(item);
          await waitFor(() =>
            expect(item).toHaveAccessibleDescription(
              '弹出确认框删除节点，可一并清理关联素材（当前不可用）',
            ),
          );
        }
        fireEvent.click(item);
        fireEvent.keyDown(item, { key: 'Enter', keyCode: 13, which: 13 });
      }
      expect(inputs.onRunNode).not.toHaveBeenCalled();
      expect(inputs.onEditImage).not.toHaveBeenCalled();
      expect(inputs.onDeleteNode).not.toHaveBeenCalled();

      view.rerender(<CanvasContextMenu {...inputs} onStopNode={onStopNode} />);
      const stopWithHandler = screen.getByRole('menuitem', { name: stopName });
      if (runStatus === 'cancel_requested') {
        expect(stopWithHandler).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(stopWithHandler);
        fireEvent.keyDown(stopWithHandler, { key: 'Enter', keyCode: 13, which: 13 });
        expect(onStopNode).not.toHaveBeenCalled();
      } else {
        expect(stopWithHandler).not.toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(stopWithHandler);
        expect(onStopNode).toHaveBeenCalledExactlyOnceWith(asset.id);
        expect(inputs.onClose).toHaveBeenCalledExactlyOnceWith('action');

        const stopping = screen.getByRole('menuitem', { name: '停止中' });
        expect(stopping).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(stopping);
        fireEvent.keyDown(stopping, { key: 'Enter', keyCode: 13, which: 13 });
        expect(onStopNode).toHaveBeenCalledOnce();
      }

      expect(screen.queryByRole('menuitem', { name: '提示词' })).not.toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: '在新标签页打开' })).toBeInTheDocument();
    },
  );

  it('生成到新节点、启停及图片编辑仍按原契约返回参数', async () => {
    const user = userEvent.setup();
    const asset = node();
    const inputs = props({
      target: { kind: 'node', node: asset, clientPosition: { x: 40, y: 80 }, returnFocusTo: null },
      onEditImage: vi.fn(),
    });
    render(<CanvasContextMenu {...inputs} />);
    await user.click(screen.getByRole('menuitem', { name: '生成到新节点' }));
    expect(inputs.onRunNode).toHaveBeenCalledWith(asset, 'newNode');
    await user.click(screen.getByRole('menuitem', { name: '停用节点' }));
    expect(inputs.onNodeEnabledChange).toHaveBeenCalledWith(asset.id, false);
    await user.click(screen.getByRole('menuitem', { name: '修改图片' }));
    expect(inputs.onEditImage).toHaveBeenCalledWith(asset.id);
  });

  it.each(['source', 'target'] as const)(
    '悬空 %s 连线的全能参考视频入口保留角色、模式及创建偏移',
    async (handleType) => {
      const user = userEvent.setup();
      const sourceNode = node();
      const flowPosition = { x: 500, y: 300 };
      const role = handleType === 'source' ? 'referenceImage' : 'firstFrame';
      const description =
        handleType === 'source'
          ? '创建全能参考视频节点，并以当前输出作为参考图'
          : '创建全能参考视频节点，并连接到首帧';
      const inputs = props({
        target: {
          kind: 'connection-drop',
          sourceNode,
          handleType,
          handleId: handleType === 'source' ? 'output:image' : 'input:firstFrame',
          flowPosition,
          clientPosition: { x: 70, y: 90 },
          returnFocusTo: null,
          groups: [
            {
              mediaType: 'video',
              label: '视频节点',
              options: [
                {
                  id: `video-omni-${handleType}`,
                  mediaType: 'video',
                  role,
                  label: '全能参考',
                  description,
                  videoMode: 'omni_reference',
                },
              ],
            },
          ],
        },
      });
      render(<CanvasContextMenu {...inputs} />);
      expect(screen.getByText('视频节点')).toBeInTheDocument();
      const items = screen.getAllByRole('menuitem', { name: '全能参考' });
      expect(items).toHaveLength(1);
      const item = items[0]!;
      expect(item).toHaveTextContent(description);
      await user.hover(item);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(description);
      expect(item).toHaveAccessibleDescription(description);
      await user.click(item);
      expect(inputs.onAddConnectedGenerateNode).toHaveBeenCalledWith({
        mediaType: 'video',
        position: getConnectionDropNodePosition(flowPosition, 'video', handleType),
        existingNodeId: sourceNode.id,
        handleType,
        handleId: handleType === 'source' ? 'output:image' : 'input:firstFrame',
        role,
        label: '全能参考',
        videoMode: 'omni_reference',
      });
      expect(inputs.onClose).toHaveBeenCalledExactlyOnceWith('action');
    },
  );

  it.each([
    ['图生图', 'image', 'content', undefined],
    ['全能参考（2 个来源）', 'video', 'referenceImage', 'omni_reference'],
  ] as const)('创建%s时传递全部来源，保留快照顺序', async (label, mediaType, role, videoMode) => {
    const user = userEvent.setup();
    const sourceNode = node();
    const textNode = { ...node({ mediaType: 'text' }), id: 'text-source' };
    const selectedSources = [textNode, sourceNode];
    const flowPosition = { x: 500, y: 300 };
    const inputs = props({
      target: {
        kind: 'connection-drop',
        sourceNode,
        handleType: 'source',
        handleId: 'output:image',
        flowPosition,
        clientPosition: { x: 70, y: 90 },
        returnFocusTo: null,
        selectedSourceIds: selectedSources.map(({ id }) => id),
        groups: getConnectionDropCreateGroups({
          node: sourceNode,
          handleType: 'source',
          handleId: 'output:image',
          selectedSources,
        }),
      },
    });

    render(<CanvasContextMenu {...inputs} />);
    await user.click(screen.getByRole('menuitem', { name: label }));
    expect(inputs.onAddConnectedGenerateNode).toHaveBeenCalledExactlyOnceWith({
      mediaType,
      position: getConnectionDropNodePosition(flowPosition, mediaType, 'source'),
      existingNodeId: sourceNode.id,
      handleType: 'source',
      handleId: 'output:image',
      selectedSourceIds: [textNode.id, sourceNode.id],
      role,
      label,
      videoMode,
    });
    expect(inputs.onClose).toHaveBeenCalledExactlyOnceWith('action');
  });

  it('Escape 和外部点击使用不同关闭原因，不触发业务动作', async () => {
    const user = userEvent.setup();
    const inputs = props();
    const view = render(<CanvasContextMenu {...inputs} />);
    exposeMenuItems();
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: '创建文字生成节点' })).toHaveFocus(),
    );
    fireEvent.keyDown(document.activeElement!, { key: 'Escape', keyCode: 27, which: 27 });
    expect(inputs.onClose).toHaveBeenCalledWith('escape');
    expect(inputs.onAddGenerateNode).not.toHaveBeenCalled();
    view.unmount();
    inputs.onClose = vi.fn();
    render(<CanvasContextMenu {...inputs} />);
    await user.click(document.body);
    expect(inputs.onClose).toHaveBeenCalledExactlyOnceWith('outside');
    expect(inputs.onRequestUpload).not.toHaveBeenCalled();
  });
});

/** 选区入口复用现有菜单、键盘导航和四种媒体创建动作。 */
describe('CanvasContextMenu selection', () => {
  it.each([
    ['text', '文字'],
    ['image', '图片'],
    ['audio', '音频'],
    ['video', '视频'],
  ] as const)('引用选区创建 %s，不调用普通创建或运行', (mediaType, label) => {
    const inputs = props({
      target: {
        kind: 'selection',
        count: 2,
        clientPosition: { x: 40, y: 80 },
        flowPosition: { x: 200, y: 100 },
        returnFocusTo: null,
      },
      onAddSelectionGenerateNode: vi.fn(),
    });
    render(<CanvasContextMenu {...inputs} />);
    expect(screen.getAllByRole('menuitem')).toHaveLength(4);
    expect(screen.queryByRole('menuitem', { name: '上传资源' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: '引用选区新建' + label + '节点' }));
    expect(inputs.onAddSelectionGenerateNode).toHaveBeenCalledWith(mediaType, { x: 200, y: 100 });
    expect(inputs.onAddGenerateNode).not.toHaveBeenCalled();
    expect(inputs.onRunNode).not.toHaveBeenCalled();
    expect(inputs.onClose).toHaveBeenCalledWith('action');
  });
});
