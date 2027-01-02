import '@testing-library/jest-dom/vitest';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ConnectionLineType,
  Position,
  SelectionMode,
  type ConnectionLineComponentProps,
  type Handle,
  type InternalNode,
  type IsValidConnection,
  type OnMove,
  type Viewport,
} from '@xyflow/react';
import { memo, useContext } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AssetFlowNode } from '../canvas-utils';
import { getNodeHandleLayout } from '../NodeHandles';
import { NodeHandleMotionProvider } from './node-handle-motion';
import { FlowingCanvasEdge } from './FlowingCanvasEdge';
import { CANVAS_MAX_ZOOM } from './canvas-click-focus';
import { CanvasEdgeAppearanceProvider } from './canvas-edge-appearance';
import {
  NodeDeleteContext,
  NodePromptContext,
  NodeRecoverContext,
  NodeSelectionContext,
  NodeVideoRecreationContext,
} from './AssetNode';
import { GenerationBatchViewContext } from './generation-batch-view';
import {
  createNodeRunControlStore,
  NodeRunControlStoreContext,
  NodeStopContext,
  useNodeRunControl,
} from './node-run-control';

/** 记录参数编辑器真正进入渲染的次数，几何拖动不应重新构造整套表单。 */
const quickEditorRender = vi.hoisted(() => vi.fn());
vi.mock('./NodeQuickEditor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./NodeQuickEditor')>();
  return {
    ...actual,
    NodeQuickEditor: (props: import('./NodeQuickEditor').NodeQuickEditorProps) => {
      quickEditorRender(props);
      return <actual.NodeQuickEditor {...props} />;
    },
  };
});

const reactFlowMock = vi.hoisted(() => ({
  getNodesBounds: vi.fn(() => ({ x: 0, y: 0, width: 180, height: 120 })),
  getZoom: vi.fn(() => 1),
  screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({ x: x - 100, y: y - 50 }),
  viewportZoom: 1,
  viewportX: 0,
  viewportY: 0,
  domNode: null as HTMLElement | null,
  snapToGrid: false,
  snapGrid: [15, 15] as [number, number],
  nodeProbe: undefined as React.ElementType | undefined,
  edges: [] as WorkflowCanvasProps['edges'],
  nodes: [] as AssetFlowNode[],
  nodeLookup: new Map<string, InternalNode<AssetFlowNode>>(),
  connectionLineComponent: undefined as
    React.ComponentType<ConnectionLineComponentProps> | undefined,
  isValidConnection: undefined as IsValidConnection | undefined,
  setState: vi.fn(),
  storeProps: {} as Record<string, unknown>,
  onNodesChange: undefined as WorkflowCanvasProps['onNodesChange'] | undefined,
  setCenter: vi.fn<(x: number, y: number, options: { zoom: number; duration: number }) => void>(),
  fitView: vi.fn(() => Promise.resolve(true)),
  onMoveStart: undefined as (() => void) | undefined,
  onMove: undefined as OnMove | undefined,
  onMoveEnd: undefined as ((event?: null, viewport?: Viewport) => void) | undefined,
  publishViewport: undefined as ((viewport: Viewport) => void) | undefined,
  onConnectStart: undefined as
    ((event: MouseEvent, params: Record<string, unknown>) => void) | undefined,
  onConnectEnd: undefined as
    | ((
        event: MouseEvent,
        state: {
          toHandle?: Pick<Handle, 'nodeId' | 'id' | 'type'> | null;
          toNode?: { id?: string } | null;
          isValid?: boolean | null;
        },
      ) => void)
    | undefined,
}));

vi.mock('@xyflow/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@xyflow/react')>();
  const React = await import('react');
  const getState = () => ({
    transform: [reactFlowMock.viewportX, reactFlowMock.viewportY, reactFlowMock.viewportZoom] as [
      number,
      number,
      number,
    ],
    domNode: reactFlowMock.domNode,
    snapToGrid: reactFlowMock.snapToGrid,
    snapGrid: reactFlowMock.snapGrid,
    nodes: reactFlowMock.nodes,
    nodeLookup: reactFlowMock.nodeLookup,
    panZoom: true,
    fitViewQueued: false,
  });
  type StoreState = ReturnType<typeof getState>;
  const listeners = new Set<(state: StoreState, previous: StoreState) => void>();
  const storeApi = {
    setState: reactFlowMock.setState,
    getState,
    subscribe: (listener: (state: StoreState, previous: StoreState) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  reactFlowMock.publishViewport = ({ x, y, zoom }) => {
    const previous = getState();
    reactFlowMock.viewportX = x;
    reactFlowMock.viewportY = y;
    reactFlowMock.viewportZoom = zoom;
    const next = getState();
    listeners.forEach((listener) => listener(next, previous));
  };

  function ReactFlow({
    nodes,
    edges,
    onNodesChange,
    onConnect,
    onNodeDrag,
    onNodeDragStop,
    nodeTypes,
    onNodeClick,
    onNodeMouseEnter,
    onNodeMouseLeave,
    onNodeContextMenu,
    onNodeDoubleClick,
    onDoubleClick,
    onPaneClick,
    onMoveStart,
    onMove,
    onMoveEnd,
    onPaneContextMenu,
    onSelectionContextMenu,
    selectionOnDrag,
    selectionMode,
    selectionKeyCode,
    onSelectionEnd,
    nodesDraggable,
    nodesConnectable,
    onlyRenderVisibleElements,
    panOnDrag,
    multiSelectionKeyCode,
    onConnectStart,
    onConnectEnd,
    connectionLineComponent,
    isValidConnection,
    defaultEdgeOptions,
    edgeTypes,
    minZoom,
    maxZoom,
    zoomOnDoubleClick,
    fitView,
    defaultViewport,
    fitViewOptions,
    deleteKeyCode,
    children,
  }: {
    nodes: AssetFlowNode[];
    edges: WorkflowCanvasProps['edges'];
    onNodesChange?: WorkflowCanvasProps['onNodesChange'];
    onConnect?: WorkflowCanvasProps['onConnect'];
    onNodeDrag?: WorkflowCanvasProps['onNodeDrag'];
    onNodeDragStop?: WorkflowCanvasProps['onNodeDragStop'];
    nodeTypes?: Record<string, React.ElementType>;
    edgeTypes?: Record<string, React.ElementType>;
    defaultEdgeOptions?: { animated?: boolean; type?: string; style?: Record<string, unknown> };
    onNodeClick?: (event: React.MouseEvent, node: AssetFlowNode) => void;
    onNodeMouseEnter?: (event: React.MouseEvent, node: AssetFlowNode) => void;
    onNodeMouseLeave?: (event: React.MouseEvent, node: AssetFlowNode) => void;
    onNodeContextMenu?: (event: React.MouseEvent, node: AssetFlowNode) => void;
    onNodeDoubleClick?: (event: React.MouseEvent, node: AssetFlowNode) => void;
    onDoubleClick?: React.MouseEventHandler<HTMLDivElement>;
    onPaneClick?: () => void;
    onMoveStart?: () => void;
    onMove?: OnMove;
    onMoveEnd?: (event?: null, viewport?: Viewport) => void;
    onPaneContextMenu?: React.MouseEventHandler<HTMLDivElement>;
    onSelectionContextMenu?: React.MouseEventHandler<HTMLDivElement>;
    selectionOnDrag?: boolean;
    selectionMode?: SelectionMode;
    selectionKeyCode?: string | null;
    onSelectionEnd?: React.MouseEventHandler;
    nodesDraggable?: boolean;
    nodesConnectable?: boolean;
    onlyRenderVisibleElements?: boolean;
    panOnDrag?: boolean | number[];
    multiSelectionKeyCode?: string[];
    onConnectStart?: (event: MouseEvent, params: Record<string, unknown>) => void;
    onConnectEnd?: (
      event: MouseEvent,
      state: {
        toHandle?: Pick<Handle, 'nodeId' | 'id' | 'type'> | null;
        toNode?: { id?: string } | null;
        isValid?: boolean | null;
      },
    ) => void;
    connectionLineComponent?: React.ComponentType<ConnectionLineComponentProps>;
    isValidConnection?: IsValidConnection;
    minZoom?: number;
    maxZoom?: number;
    zoomOnDoubleClick?: boolean;
    fitView?: boolean;
    defaultViewport?: Viewport;
    fitViewOptions?: { minZoom?: number };
    deleteKeyCode?: string | null;
    children?: React.ReactNode;
  }) {
    reactFlowMock.storeProps = {
      maxZoom,
      zoomOnDoubleClick,
      onNodesChange,
      onConnect,
      onConnectEnd,
      onNodeDrag,
      onNodeDragStop,
      onConnectStart,
      defaultEdgeOptions,
      fitViewOptions,
      selectionOnDrag,
      selectionMode,
      selectionKeyCode,
      onSelectionEnd,
      nodesDraggable,
      nodesConnectable,
      onlyRenderVisibleElements,
      panOnDrag,
      multiSelectionKeyCode,
      connectionLineComponent,
      isValidConnection,
    };
    reactFlowMock.nodes = nodes;
    reactFlowMock.edges = edges;
    reactFlowMock.onMoveStart = onMoveStart;
    reactFlowMock.onMove = onMove;
    reactFlowMock.onMoveEnd = onMoveEnd;
    reactFlowMock.onNodesChange = onNodesChange;
    reactFlowMock.onConnectStart = onConnectStart;
    reactFlowMock.onConnectEnd = onConnectEnd;
    reactFlowMock.connectionLineComponent = connectionLineComponent;
    reactFlowMock.isValidConnection = isValidConnection;
    return (
      <div
        ref={(element) => {
          reactFlowMock.domNode = element;
        }}
        data-testid="react-flow"
        className="react-flow"
        onDoubleClick={onDoubleClick}
        data-default-edge-animated={String(Boolean(defaultEdgeOptions?.animated))}
        data-default-edge-type={defaultEdgeOptions?.type ?? ''}
        data-edge-types={Object.keys(edgeTypes ?? {}).join(',')}
        data-default-edge-style={JSON.stringify(defaultEdgeOptions?.style ?? null)}
        data-fit-view-min-zoom={String(minZoom)}
        data-auto-fit-view={String(fitView)}
        data-default-viewport={JSON.stringify(defaultViewport)}
        data-fit-view-options={JSON.stringify(fitViewOptions ?? null)}
        data-library-delete-key={String(deleteKeyCode)}
      >
        <div
          data-testid="canvas-pane"
          className="react-flow__pane"
          tabIndex={0}
          onClick={(event) => {
            if (event.target === event.currentTarget) onPaneClick?.();
          }}
          onContextMenu={(event) => {
            if (event.target !== event.currentTarget) return;
            if (Array.isArray(panOnDrag) && panOnDrag.includes(2)) event.preventDefault();
            else onPaneContextMenu?.(event);
          }}
        >
          <div className="react-flow__viewport">
            <div className="react-flow__nodes">
              {nodes.map((node) => {
                const NodeComponent =
                  reactFlowMock.nodeProbe ?? (node.type ? nodeTypes?.[node.type] : undefined);
                return (
                  <div
                    key={node.id}
                    data-testid={`canvas-node-${node.id}`}
                    data-id={node.id}
                    className={`react-flow__node${(node.draggable ?? nodesDraggable ?? true) ? ' nopan' : ''}`}
                    tabIndex={0}
                    onClick={(event) => onNodeClick?.(event, node)}
                    onMouseEnter={(event) => onNodeMouseEnter?.(event, node)}
                    onMouseLeave={(event) => onNodeMouseLeave?.(event, node)}
                    onContextMenu={(event) => onNodeContextMenu?.(event, node)}
                    onDoubleClick={(event) => onNodeDoubleClick?.(event, node)}
                  >
                    {NodeComponent ? (
                      <NodeComponent
                        id={node.id}
                        data={node.data}
                        selected={node.selected}
                        {...(reactFlowMock.nodeProbe ? { node, onNodeClick } : {})}
                      />
                    ) : (
                      node.data.label
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          {nodes.some((node) => node.selected) && (
            <div className="react-flow__nodesselection react-flow__container nopan">
              <div
                data-testid="canvas-selection"
                className="react-flow__nodesselection-rect"
                tabIndex={-1}
                onContextMenu={onSelectionContextMenu}
              />
            </div>
          )}
        </div>
        {children}
      </div>
    );
  }

  return {
    ...actual,
    Background: () => null,
    BackgroundVariant: { Dots: 'dots', Lines: 'lines', Cross: 'cross' },
    Controls: ({ children }: { children?: React.ReactNode }) => (
      <div className="react-flow__controls">{children}</div>
    ),
    Handle: () => null,
    NodeResizer: () => null,
    NodeToolbar: ({ children }: { children?: React.ReactNode }) => (
      <div className="react-flow__node-toolbar">{children}</div>
    ),
    Position: actual.Position,
    ReactFlow,
    useViewport: () => ({ x: 0, y: 0, zoom: reactFlowMock.viewportZoom }),
    useStore: (selector: (state: ReturnType<typeof storeApi.getState>) => unknown) =>
      selector(storeApi.getState()),
    useStoreApi: () => storeApi,
    useEdges: () => [],
    useNodeConnections: () => [],
    useUpdateNodeInternals: () => React.useCallback(() => {}, []),
    useReactFlow: () => ({
      screenToFlowPosition: reactFlowMock.screenToFlowPosition,
      getNodesBounds: reactFlowMock.getNodesBounds,
      getZoom: reactFlowMock.getZoom,
      setCenter: reactFlowMock.setCenter,
      fitView: reactFlowMock.fitView,
    }),
  };
});

import { WorkflowCanvas, type WorkflowCanvasProps } from './WorkflowCanvas';
import { readCanvasViewport, writeCanvasViewport } from './canvas-viewport-memory';

const generateNode = {
  id: 'node-generate',
  type: 'image',
  position: { x: 0, y: 0 },
  selected: true,
  data: {
    label: '图片生成节点',
    mediaType: 'image',
    mode: 'generate',
    enabled: true,
    prompt: '',
  },
} as AssetFlowNode;

const sourceNode = {
  id: 'node-source',
  type: 'image',
  position: { x: 40, y: 60 },
  data: {
    label: '图片来源节点',
    mediaType: 'image',
    mode: 'source',
    enabled: true,
  },
} as AssetFlowNode;

/** 创建供 jsdom 布局断言使用的矩形。 */
function createMockRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    top,
    right: left + width,
    bottom: top + height,
    left,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

/** 校验真实 Dropdown 的屏幕锚点；jsdom 不负责推断浮层最终布局坐标。 */
function expectContextMenuAnchor(menu: HTMLElement, position: { x: number; y: number }) {
  expect(menu.closest('.canvas-context-dropdown')).toHaveClass('ant-dropdown');
  const anchor = document.querySelector('body > .ant-dropdown-trigger[aria-hidden="true"]');
  expect(anchor).toHaveStyle({
    position: 'fixed',
    left: `${Math.min(position.x, window.innerWidth - 1)}px`,
    top: `${Math.min(position.y, window.innerHeight - 1)}px`,
    width: '1px',
    height: '1px',
  });
}

function createProps(overrides: Partial<WorkflowCanvasProps> = {}): WorkflowCanvasProps {
  return {
    nodes: [],
    edges: [],
    selectedNode: null,
    models: [],
    busyNodeIds: new Set(),
    background: 'dots',
    onNodesChange: vi.fn(),
    onEdgesChange: vi.fn(),
    onConnect: vi.fn(),
    onNodeDragStart: vi.fn(),
    onCanvasDrop: vi.fn(),
    onNodeSelect: vi.fn(),
    onClearNodeSelection: vi.fn(),
    onResizeNode: vi.fn(),
    onNodeEnabledChange: vi.fn(),
    onRetryNode: vi.fn(),
    onPromptChange: vi.fn(),
    onModelChange: vi.fn(),
    onInferenceStrengthChange: vi.fn(),
    onRunNode: vi.fn(),
    onDeleteNode: vi.fn(),
    onAddGenerateNode: vi.fn(),
    onAddConnectedGenerateNode: vi.fn(),
    onCanvasCenterChange: vi.fn(),
    onRequestUpload: vi.fn(),
    onOpenProjectHub: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  reactFlowMock.getNodesBounds.mockClear();
  reactFlowMock.getZoom.mockClear().mockReturnValue(1);
  reactFlowMock.viewportZoom = 1;
  reactFlowMock.viewportX = 0;
  reactFlowMock.viewportY = 0;
  reactFlowMock.domNode = null;
  reactFlowMock.snapToGrid = false;
  reactFlowMock.snapGrid = [15, 15];
  reactFlowMock.nodeProbe = undefined;
  reactFlowMock.edges = [];
  reactFlowMock.nodes = [];
  reactFlowMock.nodeLookup.clear();
  reactFlowMock.connectionLineComponent = undefined;
  reactFlowMock.isValidConnection = undefined;
  reactFlowMock.setState.mockClear();
  reactFlowMock.onNodesChange = undefined;
  reactFlowMock.setCenter.mockClear();
  reactFlowMock.fitView.mockClear();
  reactFlowMock.onConnectStart = undefined;
  reactFlowMock.onConnectEnd = undefined;
  vi.restoreAllMocks();
});

describe('WorkflowCanvas 视口记忆', () => {
  it('优先恢复视口，无记录的项目自动适配，切回时恢复切出前的值', () => {
    const initial = { x: -310, y: 40, zoom: 0.35 };
    const latest = { x: 220, y: -80, zoom: 1.1 };
    writeCanvasViewport('viewport-project-a', initial);
    const props = createProps({ viewportMemoryKey: 'viewport-project-a' });
    const view = render(<WorkflowCanvas {...props} />);
    expect(screen.getByTestId('react-flow')).toHaveAttribute('data-auto-fit-view', 'false');
    expect(screen.getByTestId('react-flow')).toHaveAttribute(
      'data-default-viewport',
      JSON.stringify(initial),
    );
    act(() => reactFlowMock.publishViewport?.(latest));
    view.rerender(<WorkflowCanvas {...props} viewportMemoryKey="viewport-project-b" />);
    expect(readCanvasViewport('viewport-project-a')).toEqual(latest);
    expect(screen.getByTestId('react-flow')).toHaveAttribute('data-auto-fit-view', 'true');
    expect(screen.getByTestId('react-flow')).not.toHaveAttribute('data-default-viewport');
    const other = { x: 11, y: 22, zoom: 0.75 };
    act(() => reactFlowMock.publishViewport?.(other));
    view.rerender(<WorkflowCanvas {...props} />);
    expect(readCanvasViewport('viewport-project-b')).toEqual(other);
    expect(screen.getByTestId('react-flow')).toHaveAttribute('data-auto-fit-view', 'false');
    expect(screen.getByTestId('react-flow')).toHaveAttribute(
      'data-default-viewport',
      JSON.stringify(latest),
    );
  });

  it('移动结束、隐藏、失焦、pagehide 和卸载时保存最后有效视口', () => {
    const key = 'viewport-lifecycle';
    const props = createProps({ viewportMemoryKey: key });
    const view = render(<WorkflowCanvas {...props} />);
    const first = { x: 30, y: -50, zoom: 0.6 };
    act(() => reactFlowMock.onMoveEnd?.(null, first));
    expect(readCanvasViewport(key)).toEqual(first);

    const next = { x: 31, y: -51, zoom: 0.7 };
    act(() => reactFlowMock.publishViewport?.(next));
    expect(readCanvasViewport(key)).toEqual(first);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    expect(readCanvasViewport(key)).toEqual(next);

    const blurred = { x: 32, y: -52, zoom: 0.8 };
    act(() => reactFlowMock.publishViewport?.(blurred));
    fireEvent(window, new Event('blur'));
    expect(readCanvasViewport(key)).toEqual(blurred);

    const hidden = { x: 33, y: -53, zoom: 1.1 };
    act(() => reactFlowMock.publishViewport?.(hidden));
    fireEvent(window, new Event('pagehide'));
    expect(readCanvasViewport(key)).toEqual(hidden);

    const beforeUnmount = { x: 34, y: -54, zoom: 3.5 };
    act(() => reactFlowMock.publishViewport?.(beforeUnmount));
    act(() => reactFlowMock.publishViewport?.({ x: Infinity, y: 0, zoom: 1 }));
    act(() => reactFlowMock.publishViewport?.({ x: 10, y: 10, zoom: Infinity }));
    view.unmount();
    expect(readCanvasViewport(key)).toEqual(beforeUnmount);
  });
});

describe('WorkflowCanvas 节点点击不自动聚焦与空格键聚焦', () => {
  function setupFocus({
    zoom = 0.25,
    width = 1000,
    height = 720,
    nodes = [sourceNode],
    selectedNode = null as AssetFlowNode | null,
  } = {}) {
    reactFlowMock.getZoom.mockReturnValue(zoom);
    reactFlowMock.getNodesBounds.mockReturnValue({ x: 100, y: 200, width: 300, height: 200 });
    reactFlowMock.nodeProbe = () => (
      <>
        <div>
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path data-testid="node-body-icon" d="M0 0h20v20H0z" />
          </svg>
          <span>节点正文</span>
        </div>
        <button type="button">节点内控件</button>
        <div className="nodrag nopan nowheel">
          <span>节点内交互区域</span>
        </div>
        <span className="react-flow__handle">连接点</span>
      </>
    );
    const props = createProps({ nodes, selectedNode });
    const user = userEvent.setup();
    const view = render(<WorkflowCanvas {...props} />);
    vi.spyOn(screen.getByTestId('react-flow'), 'getBoundingClientRect').mockReturnValue(
      createMockRect(40, 70, width, height),
    );
    const node = screen.getByTestId(`canvas-node-${nodes[0].id}`);
    return { props, user, view, node, body: within(node).getByText('节点正文') };
  }

  it.each([0.25, 0.5, 1, 1.2])(
    '缩放为 %s 时单击节点只选中不自动聚焦，可打开快捷编辑器',
    async (zoom) => {
      const { props, user, view, node } = setupFocus({ zoom, nodes: [generateNode] });
      expect(node).toHaveClass('react-flow__node', 'nopan');
      await user.click(within(node).getByTestId('node-body-icon'));
      expect(props.onNodeSelect).toHaveBeenCalledExactlyOnceWith(generateNode);
      expect(reactFlowMock.setCenter).not.toHaveBeenCalled();
      expect(reactFlowMock.fitView).not.toHaveBeenCalled();

      view.rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
      await waitFor(() => expect(document.querySelector('.quick-editor-overlay')).toBeVisible());
      expect(reactFlowMock.setCenter).not.toHaveBeenCalled();
    },
  );

  it('节点按下期间等待点击确认后再挂载快捷编辑器', async () => {
    const { user, node } = setupFocus({ nodes: [generateNode], selectedNode: generateNode });
    await waitFor(() => expect(document.querySelector('.quick-editor-overlay')).toBeVisible());

    fireEvent(
      node,
      new MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 120,
        clientY: 160,
      }),
    );
    expect(document.querySelector('.quick-editor-overlay')).toBeNull();
    fireEvent(
      node,
      new MouseEvent('pointerup', {
        bubbles: true,
        button: 0,
        clientX: 120,
        clientY: 160,
      }),
    );
    expect(document.querySelector('.quick-editor-overlay')).toBeNull();

    await user.click(within(node).getByTestId('node-body-icon'));
    await waitFor(() => expect(document.querySelector('.quick-editor-overlay')).toBeVisible());
  });

  it('当前节点按下可预览媒体时保留编辑状态，实际起拖后关闭', async () => {
    const { props, node, view } = setupFocus({ nodes: [generateNode], selectedNode: generateNode });
    const media = document.createElement('img');
    media.className = 'artifact-preview-node-media';
    media.setAttribute('aria-haspopup', 'dialog');
    node.append(media);
    const editor = () => document.querySelector('.quick-editor-overlay');
    await waitFor(() => expect(editor()).toBeVisible());
    for (const type of ['pointerdown', 'pointerup', 'pointerdown']) {
      fireEvent(media, new MouseEvent(type, { bubbles: true, button: 0 }));
      expect(editor()).toBeVisible();
    }
    view.rerender(<WorkflowCanvas {...props} nodes={[{ ...generateNode, dragging: true }]} />);
    expect(editor()).toBeNull();
  });

  it('画布滚轮不设人为上限，放大按钮可继续放大超过 200% 的视口', async () => {
    const { user } = setupFocus({ zoom: 2.5, nodes: [generateNode] });
    expect(CANVAS_MAX_ZOOM).toBe(Infinity);
    expect(reactFlowMock.storeProps.maxZoom).toBe(Infinity);
    await user.click(screen.getByRole('button', { name: '放大画布' }));
    expect(reactFlowMock.setCenter).toHaveBeenLastCalledWith(
      expect.any(Number),
      expect.any(Number),
      { zoom: 3, duration: 200 },
    );
  });

  it('选中节点且提示词框未聚焦时随时按空格自动聚焦，缩放最高不超过 90%', async () => {
    const { props, user, view, node } = setupFocus({ zoom: 0.25, nodes: [generateNode] });
    await user.click(within(node).getByTestId('node-body-icon'));
    view.rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    expect(reactFlowMock.setCenter).not.toHaveBeenCalled();

    await user.keyboard(' ');
    expect(reactFlowMock.setCenter).toHaveBeenCalledTimes(1);
    const [x, y, options] = reactFlowMock.setCenter.mock.calls[0];
    expect(x).toBe(250);
    expect(y).toBeCloseTo(459.11, 2);
    expect(options).toEqual({ zoom: 0.9, duration: 220 });
    expect(options.zoom).toBeLessThanOrEqual(0.9);

    // 同一节点只要提示词框未聚焦，再次按空格或二次点击后再按空格仍可聚焦。
    await user.keyboard(' ');
    expect(reactFlowMock.setCenter).toHaveBeenCalledTimes(2);
    await user.click(within(node).getByTestId('node-body-icon'));
    await user.keyboard(' ');
    expect(reactFlowMock.setCenter).toHaveBeenCalledTimes(3);
  });

  it('小屏幕大节点在减少动态效果时按空格聚焦无过渡动画且缩放限制在 90% 以内', async () => {
    const { user, body } = setupFocus({ width: 320, height: 360 });
    reactFlowMock.getNodesBounds.mockReturnValue({ x: 100, y: 200, width: 900, height: 700 });
    const previousMatchMedia = window.matchMedia;
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
    }));
    try {
      await user.click(body);
      expect(reactFlowMock.setCenter).not.toHaveBeenCalled();
      await user.keyboard(' ');
    } finally {
      vi.stubGlobal('matchMedia', previousMatchMedia);
    }
    expect(reactFlowMock.setCenter).toHaveBeenCalledOnce();
    const [x, y, options] = reactFlowMock.setCenter.mock.calls[0];
    expect(x).toBe(550);
    expect(y).toBe(554);
    expect(options.duration).toBe(0);
    expect(options.zoom).toBe(0.5);
    expect(options.zoom).toBeLessThanOrEqual(0.9);
  });

  it('聚焦提示词输入框时按空格保持输入，失焦或点回节点后无需取消选择即可再次聚焦', async () => {
    const { props, user, view, body } = setupFocus({ nodes: [generateNode] });
    await user.click(body);
    view.rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    const promptInput = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(
        '.quick-editor-overlay textarea, .quick-editor-overlay [contenteditable="true"]',
      );
      expect(el).not.toBeNull();
      return el!;
    });

    fireEvent.focusIn(promptInput);
    promptInput.focus();
    fireEvent.keyDown(promptInput, { key: ' ', code: 'Space' });
    expect(reactFlowMock.setCenter).not.toHaveBeenCalled();

    promptInput.blur();
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(reactFlowMock.setCenter).toHaveBeenCalledTimes(1);

    // 重新聚焦输入框后点回节点正文，输入框自动失焦，按空格立即聚焦。
    promptInput.focus();
    await user.click(body);
    expect(document.activeElement).not.toBe(promptInput);
    await user.keyboard(' ');
    expect(reactFlowMock.setCenter).toHaveBeenCalledTimes(2);
  });

  it('视口或节点尚未测量、或未选中任何节点时按空格不移动视口', async () => {
    const { props, user, body } = setupFocus({ width: 0 });
    await user.click(body);
    expect(props.onNodeSelect).toHaveBeenCalledExactlyOnceWith(sourceNode);
    await user.keyboard(' ');
    expect(reactFlowMock.setCenter).not.toHaveBeenCalled();
  });

  it('未选中节点且焦点在节点内按钮上时按空格不触发聚焦', async () => {
    const { user, node } = setupFocus();
    const button = within(node).getByRole('button', { name: '节点内控件' });
    button.focus();
    await user.keyboard(' ');
    expect(reactFlowMock.setCenter).not.toHaveBeenCalled();
  });

  it('已有多选且无当前主节点时按空格不移动视口', async () => {
    const selectedA = { ...sourceNode, selected: true };
    const selectedB = { ...generateNode, selected: true };
    const { user } = setupFocus({ nodes: [selectedA, selectedB], selectedNode: null });
    await user.keyboard(' ');
    expect(reactFlowMock.setCenter).not.toHaveBeenCalled();
  });

  it('进入框选或连线状态时按空格不触发聚焦', async () => {
    const { user, body } = setupFocus({ nodes: [generateNode], selectedNode: generateNode });
    const pane = screen.getByTestId('canvas-pane');
    fireEvent.pointerEnter(screen.getByRole('region', { name: '工作流画布' }));
    fireEvent.keyDown(pane, { key: 'Tab' });
    await user.keyboard(' ');
    expect(reactFlowMock.setCenter).not.toHaveBeenCalled();
    fireEvent.keyDown(pane, { key: 'Escape' });

    act(() => {
      reactFlowMock.onConnectStart?.(new MouseEvent('mousedown'), {
        nodeId: generateNode.id,
        handleType: 'source',
      });
    });
    expect(body).toBeInTheDocument();
  });
});

describe('WorkflowCanvas context menu', () => {
  it('快捷编辑器和节点菜单都把停止动作交回当前节点', async () => {
    const user = userEvent.setup();
    const onStopNode = vi.fn();
    const nodeRunControlStore = createNodeRunControlStore();
    nodeRunControlStore.set(generateNode.id, { stoppable: true, stopRequested: false });
    const node = {
      ...generateNode,
      data: { ...generateNode.data, prompt: 'Draw a boat.', runStatus: 'processing' as const },
    };
    const props = createProps({
      nodes: [node],
      selectedNode: node,
      busyNodeIds: new Set([node.id]),
      nodeRunControlStore,
      onStopNode,
    });
    render(<WorkflowCanvas {...props} />);

    await user.click(screen.getByRole('button', { name: '停止生成' }));
    expect(onStopNode).toHaveBeenCalledExactlyOnceWith(node.id);
    fireEvent.doubleClick(screen.getByTestId(`canvas-node-${node.id}`), {
      clientX: 160,
      clientY: 130,
    });
    await user.click(screen.getByRole('menuitem', { name: '停止生成' }));
    expect(onStopNode).toHaveBeenCalledTimes(2);
    expect(onStopNode).toHaveBeenLastCalledWith(node.id);
    expect(props.onRunNode).not.toHaveBeenCalled();
  });

  it('双击空白处打开画布菜单，不显示新建短视频复刻节点', () => {
    const props = createProps({ onRecreateVideo: vi.fn() });
    render(<WorkflowCanvas {...props} />);
    expect(screen.queryByRole('button', { name: '短视频复刻' })).not.toBeInTheDocument();
    fireEvent.doubleClick(screen.getByTestId('canvas-pane'), { clientX: 460, clientY: 280 });
    expect(screen.queryByRole('menuitem', { name: '新建短视频复刻节点' })).not.toBeInTheDocument();
    expect(props.onRecreateVideo).not.toHaveBeenCalled();
    expect(props.onRunNode).not.toHaveBeenCalled();
    expect(props.onAddGenerateNode).not.toHaveBeenCalled();
  });

  it('复刻节点首次点击聚焦、再次点击打开独立 Dialog，关闭后仍需两次点击', async () => {
    const recreation = {
      ...generateNode,
      id: 'recreation-draft',
      type: 'video',
      selected: false,
      data: {
        ...generateNode.data,
        label: '短视频复刻',
        mediaType: 'video',
        videoRecreationDraft: true,
      },
    } as AssetFlowNode;
    const props = createProps({ nodes: [recreation], onVideoRecreationChange: vi.fn() });
    const view = render(<WorkflowCanvas {...props} />);
    const node = screen.getByTestId(`canvas-node-${recreation.id}`);
    expect(screen.queryByRole('dialog', { name: /短视频复刻/ })).not.toBeInTheDocument();

    fireEvent.click(node);
    expect(props.onNodeSelect).toHaveBeenCalledWith(recreation);
    view.rerender(<WorkflowCanvas {...props} selectedNode={recreation} />);
    expect(screen.queryByRole('dialog', { name: /短视频复刻/ })).not.toBeInTheDocument();
    fireEvent.click(node);
    const dialog = await screen.findByRole('dialog', { name: /短视频复刻/ });
    await waitFor(() => expect(dialog).toBeVisible());
    expect(dialog).toHaveClass('node-quick-editor-recreation-dialog');
    expect(within(dialog).getByRole('combobox', { name: '参考视频' })).toBeVisible();
    expect(screen.queryByRole('combobox', { name: '参考视频节点' })).not.toBeInTheDocument();
    expect(document.querySelector('.quick-editor-overlay')).not.toBeInTheDocument();
    expect(props.onVideoRecreationChange).not.toHaveBeenCalled();
    expect(props.onRunNode).not.toHaveBeenCalled();

    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /短视频复刻/ })).not.toBeInTheDocument(),
    );
    fireEvent.click(node);
    expect(screen.queryByRole('dialog', { name: /短视频复刻/ })).not.toBeInTheDocument();
    fireEvent.click(node);
    await waitFor(() => expect(screen.getByRole('dialog', { name: /短视频复刻/ })).toBeVisible());
    expect(props.onRunNode).not.toHaveBeenCalled();
    expect(props.onVideoRecreationChange).not.toHaveBeenCalled();
  });

  it('普通视频节点点击仍使用现有生成编辑器', async () => {
    const video = {
      ...generateNode,
      id: 'ordinary-video',
      type: 'video',
      selected: false,
      data: { ...generateNode.data, label: '普通视频', mediaType: 'video' },
    } as AssetFlowNode;
    const props = createProps({ nodes: [video] });
    const view = render(<WorkflowCanvas {...props} />);
    fireEvent.click(screen.getByTestId(`canvas-node-${video.id}`));
    expect(props.onNodeSelect).toHaveBeenCalledWith(video);
    view.rerender(<WorkflowCanvas {...props} selectedNode={video} />);
    expect(await screen.findByRole('region', { name: '普通视频生成设置' })).toBeVisible();
    expect(screen.queryByRole('dialog', { name: /短视频复刻/ })).not.toBeInTheDocument();
  });

  it('视口缩放或平移只暂停装饰层，结束后恢复且不改变节点或连线', () => {
    const props = createProps({ nodes: [generateNode] });
    const view = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const beforeEdges = reactFlowMock.edges;
    act(() => reactFlowMock.onMoveStart?.());
    expect(canvas).toHaveClass('is-viewport-moving');
    view.rerender(<WorkflowCanvas {...props} selectedGroupId="group-1" />);
    expect(canvas).toHaveClass('is-viewport-moving');
    act(() => reactFlowMock.onMoveEnd?.());
    expect(canvas).not.toHaveClass('is-viewport-moving');
    expect(reactFlowMock.edges).toBe(beforeEdges);
    expect(props.onNodesChange).not.toHaveBeenCalled();
    act(() => reactFlowMock.onMoveStart?.());
    fireEvent(window, new Event('blur'));
    expect(canvas).not.toHaveClass('is-viewport-moving');
  });

  it('移动未结束时新建所用中心已是最新，逐次移动不读取 DOM，结束和窗口变化校准边界', () => {
    reactFlowMock.nodeProbe = () => null;
    let transform = { x: 0, y: 0, zoom: 1 };
    let flowRect = createMockRect(100, 50, 900, 650);
    const convert = vi
      .spyOn(reactFlowMock, 'screenToFlowPosition')
      .mockImplementation(({ x, y }) => ({
        x: (x - flowRect.left - transform.x) / transform.zoom,
        y: (y - flowRect.top - transform.y) / transform.zoom,
      }));
    const props = createProps({ nodes: [generateNode] });
    const view = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const bounds = vi
      .spyOn(canvas, 'getBoundingClientRect')
      .mockReturnValue(createMockRect(80, 90, 1000, 720));
    const flowBounds = vi
      .spyOn(screen.getByTestId('react-flow'), 'getBoundingClientRect')
      .mockImplementation(() => flowRect);
    act(() => reactFlowMock.onMoveStart?.());
    bounds.mockClear();
    flowBounds.mockClear();
    vi.mocked(props.onCanvasCenterChange).mockClear();
    convert.mockClear();
    for (const { next, expected } of [
      { next: { x: 20, y: -10, zoom: 0.5 }, expected: { x: 805, y: 712 } },
      { next: { x: 40, y: -20, zoom: 1 }, expected: { x: 325, y: 312 } },
      { next: { x: 60, y: -40, zoom: 2 }, expected: { x: 95, y: 112 } },
    ]) {
      transform = next;
      // 不更新 store，证明该事件即刻发布传入的 viewport，而非上一帧或移动结束的缓存。
      act(() => reactFlowMock.onMove?.(null, next));
      expect(props.onCanvasCenterChange).toHaveBeenLastCalledWith(expected);
      expect(canvas).toHaveClass('is-viewport-moving');
    }
    expect(bounds).not.toHaveBeenCalled();
    expect(flowBounds).not.toHaveBeenCalled();
    expect(convert).not.toHaveBeenCalled();
    expect(props.onCanvasCenterChange).toHaveBeenCalledTimes(3);
    reactFlowMock.viewportX = transform.x;
    reactFlowMock.viewportY = transform.y;
    reactFlowMock.viewportZoom = transform.zoom;
    flowBounds.mockImplementationOnce(() => {
      expect(canvas).toHaveClass('is-viewport-moving');
      return flowRect;
    });
    act(() => reactFlowMock.onMoveEnd?.());
    expect(canvas).not.toHaveClass('is-viewport-moving');
    expect(bounds).toHaveBeenCalledTimes(1);
    expect(flowBounds).toHaveBeenCalledTimes(1);
    expect(props.onCanvasCenterChange).toHaveBeenLastCalledWith({ x: 95, y: 112 });

    bounds.mockReturnValue(createMockRect(100, 50, 1200, 600));
    flowRect = createMockRect(140, 70, 1160, 580);
    fireEvent.resize(window);
    expect(props.onCanvasCenterChange).toHaveBeenLastCalledWith({ x: 135, y: 52 });
    fireEvent.click(screen.getByRole('button', { name: '新建图片生成节点' }));
    expect(props.onAddGenerateNode).toHaveBeenLastCalledWith('image', { x: 50, y: 42 });

    bounds.mockClear();
    flowBounds.mockClear();
    convert.mockClear();
    act(() => reactFlowMock.onMove?.(null, { x: -20, y: 80, zoom: 0.5 }));
    expect(props.onCanvasCenterChange).toHaveBeenLastCalledWith({ x: 1045, y: 292 });
    expect(bounds).not.toHaveBeenCalled();
    expect(flowBounds).not.toHaveBeenCalled();
    expect(convert).not.toHaveBeenCalled();

    act(() => reactFlowMock.onMoveStart?.());
    transform = { x: 160, y: 60, zoom: 2 };
    reactFlowMock.viewportX = transform.x;
    reactFlowMock.viewportY = transform.y;
    fireEvent(window, new Event('blur'));
    expect(props.onCanvasCenterChange).toHaveBeenLastCalledWith({ x: 85, y: 2 });
    expect(canvas).not.toHaveClass('is-viewport-moving');

    // 保持原 screenToFlowPosition 的可选网格吸附，再减默认节点半宽/半高。
    reactFlowMock.snapToGrid = true;
    reactFlowMock.snapGrid = [20, 10];
    act(() => reactFlowMock.onMove?.(null, { x: 155, y: 55, zoom: 2 }));
    expect(props.onCanvasCenterChange).toHaveBeenLastCalledWith({ x: 85, y: 2 });
    view.unmount();
    bounds.mockClear();
    fireEvent.resize(window);
    expect(bounds).not.toHaveBeenCalled();
  });
  it('禁用 React Flow 默认删除键，由 App 统一检查菜单边界和撤销历史', () => {
    render(<WorkflowCanvas {...createProps()} />);
    expect(screen.getByTestId('react-flow')).toHaveAttribute('data-library-delete-key', 'null');
  });
  it.each(['textarea', 'input', 'select', 'button', 'a', 'video', '真实提示词正文'] as const)(
    '保留节点内部 %s 的原生双击和右键行为',
    (tagName) => {
      const props = createProps({ nodes: [generateNode] });
      render(<WorkflowCanvas {...props} />);
      const node = screen.getByTestId(`canvas-node-${generateNode.id}`);
      const interactiveControl = document.createElement(
        tagName === '真实提示词正文' ? 'pre' : tagName,
      );
      if (tagName === '真实提示词正文') {
        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'dialog');
        interactiveControl.className = 'video-prompt-preview-text';
        dialog.append(interactiveControl);
        node.append(dialog);
      } else {
        node.append(interactiveControl);
      }
      expect(fireEvent.contextMenu(interactiveControl, { button: 2 })).toBe(true);
      expect(fireEvent.doubleClick(interactiveControl, { button: 0, detail: 2 })).toBe(true);
      expect(props.onNodeSelect).not.toHaveBeenCalled();
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    },
  );

  it.each(['canvas-pane', 'canvas-node-node-source', 'canvas-selection'])(
    '%s 保留原生右键行为，且仅左键双击能打开画布菜单',
    (entry) => {
      const nodes = [sourceNode, generateNode].map((node) => ({ ...node, selected: true }));
      const props = createProps({ nodes, onAddSelectionGenerateNode: vi.fn() });
      render(<WorkflowCanvas {...props} />);
      const target = screen.getByTestId(entry);

      expect(fireEvent.contextMenu(target, { button: 2 })).toBe(true);
      expect(fireEvent.doubleClick(target, { button: 1, detail: 2 })).toBe(true);
      expect(fireEvent.doubleClick(target, { button: 2, detail: 2 })).toBe(true);
      expect(props.onNodeSelect).not.toHaveBeenCalled();
      expect(props.onClearNodeSelection).not.toHaveBeenCalled();
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    },
  );

  it('opens at the double-click position without zooming and uses converted flow positions', async () => {
    const user = userEvent.setup();
    const props = createProps();
    render(<WorkflowCanvas {...props} />);
    const pane = screen.getByTestId('canvas-pane');
    fireEvent.click(pane, { button: 0, detail: 1 });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(reactFlowMock.storeProps.zoomOnDoubleClick).toBe(false);
    await user.pointer([
      { target: pane, coords: { clientX: 320, clientY: 210 } },
      '[MouseLeft][MouseLeft]',
    ]);

    const menu = await screen.findByRole('menu', { name: '画布操作' });
    expectContextMenuAnchor(menu, { x: 320, y: 210 });
    const createImage = within(menu).getByRole('menuitem', { name: '创建图片生成节点' });
    expect(fireEvent.contextMenu(createImage, { button: 2 })).toBe(true);
    expect(props.onAddGenerateNode).not.toHaveBeenCalled();
    await user.click(createImage);
    expect(props.onAddGenerateNode).toHaveBeenCalledWith('image', { x: 220, y: 160 });
    expect(screen.queryByRole('menu', { name: '画布操作' })).not.toBeInTheDocument();

    fireEvent.doubleClick(pane, { clientX: 260, clientY: 180 });
    expect(screen.queryByRole('menuitem', { name: '创建视频转换节点' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('menuitem', { name: '创建视频生成节点' }));
    expect(props.onAddGenerateNode).toHaveBeenCalledWith('video', { x: 160, y: 130 });

    fireEvent.doubleClick(pane, { clientX: 260, clientY: 180 });
    await user.click(screen.getByRole('menuitem', { name: '上传资源' }));
    expect(props.onRequestUpload).toHaveBeenCalledTimes(1);
  });

  it('selects a double-clicked node and exposes run, enable and delete actions', async () => {
    const user = userEvent.setup();
    const props = createProps({ nodes: [sourceNode, generateNode] });
    render(<WorkflowCanvas {...props} />);
    const source = screen.getByTestId(`canvas-node-${sourceNode.id}`);

    await user.dblClick(source);

    expect(props.onNodeSelect).toHaveBeenCalledWith(sourceNode);
    expect(screen.getByRole('menuitem', { name: '开始生成' })).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.click(screen.getByRole('menuitem', { name: '开始生成' }));
    expect(props.onRunNode).toHaveBeenCalledWith(sourceNode);
    fireEvent.doubleClick(source, { clientX: 140, clientY: 120 });
    await user.click(screen.getByRole('menuitem', { name: '停用节点' }));
    expect(props.onNodeEnabledChange).toHaveBeenCalledWith(sourceNode.id, false);

    const generate = screen.getByTestId(`canvas-node-${generateNode.id}`);
    fireEvent.doubleClick(generate, { clientX: 160, clientY: 130 });
    await user.click(screen.getByRole('menuitem', { name: '开始生成' }));
    expect(props.onRunNode).toHaveBeenCalledWith(generateNode);

    fireEvent.doubleClick(generate, { clientX: 160, clientY: 130 });
    await user.click(screen.getByRole('menuitem', { name: '删除节点' }));
    expect(props.onDeleteNode).toHaveBeenCalledWith(generateNode.id);
  });

  it('uses the selected node bounds and current zoom to center it in the viewport', async () => {
    const user = userEvent.setup();
    reactFlowMock.getNodesBounds.mockReturnValue({ x: 240, y: 160, width: 320, height: 180 });
    reactFlowMock.getZoom.mockReturnValue(0.75);
    const props = createProps({ nodes: [generateNode], selectedNode: generateNode });
    render(<WorkflowCanvas {...props} />);

    fireEvent.doubleClick(screen.getByTestId(`canvas-node-${generateNode.id}`), {
      clientX: 140,
      clientY: 120,
    });
    await user.click(screen.getByRole('menuitem', { name: '定位并居中节点' }));

    expect(reactFlowMock.getNodesBounds).toHaveBeenCalledWith([generateNode.id]);
    expect(reactFlowMock.getZoom).toHaveBeenCalledTimes(1);
    expect(reactFlowMock.setCenter).toHaveBeenCalledWith(400, 250, {
      zoom: 0.75,
      duration: 220,
    });

    reactFlowMock.setCenter.mockClear();
    reactFlowMock.getZoom.mockReturnValue(1.5);
    fireEvent.doubleClick(screen.getByTestId(`canvas-node-${generateNode.id}`), {
      clientX: 140,
      clientY: 120,
    });
    await user.click(screen.getByRole('menuitem', { name: '定位并居中节点' }));
    expect(reactFlowMock.setCenter).toHaveBeenCalledWith(400, 250, {
      zoom: 0.9,
      duration: 220,
    });
  });

  it('supports keyboard navigation, Escape focus restoration and outside dismissal', async () => {
    const user = userEvent.setup();
    const props = createProps();
    render(
      <>
        <button type="button">画布外部</button>
        <WorkflowCanvas {...props} />
      </>,
    );
    const pane = screen.getByTestId('canvas-pane');
    pane.focus();
    fireEvent.doubleClick(pane, { clientX: 180, clientY: 140 });

    const textItem = await screen.findByRole('menuitem', { name: '创建文字生成节点' });
    // Menu 按 offsetParent 判断可见性；只补布局输入，不手动设置焦点。
    for (const item of screen.getAllByRole('menuitem')) {
      Object.defineProperty(item, 'offsetParent', { configurable: true, value: document.body });
    }
    await waitFor(() => expect(textItem).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown', keyCode: 40, which: 40 });
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: '创建图片生成节点' })).toHaveFocus(),
    );
    fireEvent.keyDown(document.activeElement!, { key: 'End', keyCode: 35, which: 35 });
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: '在新标签页打开' })).toHaveFocus(),
    );
    fireEvent.keyDown(document.activeElement!, { key: 'Escape', keyCode: 27, which: 27 });
    expect(screen.queryByRole('menu', { name: '画布操作' })).not.toBeInTheDocument();
    await waitFor(() => expect(pane).toHaveFocus());

    fireEvent.doubleClick(pane, { clientX: 180, clientY: 140 });
    await user.click(screen.getByRole('button', { name: '画布外部' }));
    expect(screen.queryByRole('menu', { name: '画布操作' })).not.toBeInTheDocument();
  });

  it('hands the selected-node toolbar delete action back to the app', async () => {
    const user = userEvent.setup();
    const props = createProps({ nodes: [generateNode], selectedNode: generateNode });
    render(<WorkflowCanvas {...props} />);

    await user.click(screen.getByRole('button', { name: '删除节点：图片生成节点' }));

    expect(props.onDeleteNode).toHaveBeenCalledWith(generateNode.id);
  });

  it('将新节点生成、提示词和图片编辑交回现有画布操作', async () => {
    const user = userEvent.setup();
    const node = {
      ...generateNode,
      data: {
        ...generateNode.data,
        prompt: '编辑原图',
        assetId: 'image-1',
        contentUrl: '/image.png',
      },
    };
    const props = createProps({
      nodes: [node],
      onOpenRequestPrompt: vi.fn(),
      onEditImage: vi.fn(),
      onCreateGroup: vi.fn(),
    });
    render(<WorkflowCanvas {...props} />);
    const target = screen.getByTestId(`canvas-node-${node.id}`);
    fireEvent.doubleClick(target);
    await user.click(screen.getByRole('menuitem', { name: '创建新节点' }));
    expect(props.onRunNode).toHaveBeenCalledWith(node, 'newNode');
    fireEvent.doubleClick(target);
    await user.click(screen.getByRole('menuitem', { name: '修改图片' }));
    expect(props.onEditImage).toHaveBeenCalledWith(node.id);
    fireEvent.doubleClick(target);
    await user.click(screen.getByRole('menuitem', { name: '为选中节点创建分组' }));
    expect(props.onCreateGroup).toHaveBeenCalledTimes(1);
    await user.click(within(target).getByRole('button', { name: '查看节点信息' }));
    const info = await screen.findByRole('dialog', { name: '节点信息' });
    await user.click(
      within(info).getByRole('button', { name: `查看生成提示词：${node.data.label}` }),
    );
    expect(props.onOpenRequestPrompt).toHaveBeenCalledExactlyOnceWith(node.id);
  });

  it('A 的本地锁不禁用 B 的快捷编辑器或菜单生成，同节点两个入口保持一致', async () => {
    const a: AssetFlowNode = {
      ...generateNode,
      id: 'a',
      data: {
        ...generateNode.data,
        label: '节点 A',
        prompt: '编辑原图',
        modelAlias: 'image-model',
        credentialId: 'credential',
        resultAsset: {
          assetId: 'image-a',
          contentUrl: 'https://assets.example/image.png',
          mimeType: 'image/png',
        },
      },
    };
    const b: AssetFlowNode = { ...a, id: 'b', data: { ...a.data, label: '节点 B' } };
    const props = createProps({
      nodes: [a, b],
      selectedNode: b,
      busyNodeIds: new Set(['a']),
      models: [
        {
          id: 'image-model',
          name: '图片模型',
          mediaTypes: ['image'],
          credentialId: 'credential',
          group: '测试分组',
        },
      ],
    });
    const view = render(<WorkflowCanvas {...props} />);
    expect(screen.getByRole('button', { name: '生成' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '新节点' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: '生成' }));
    expect(props.onRunNode).toHaveBeenLastCalledWith(b, 'sameNode');
    fireEvent.doubleClick(screen.getByTestId('canvas-node-b'));
    for (const name of ['开始生成', '创建新节点']) {
      expect(screen.getByRole('menuitem', { name })).not.toHaveAttribute('aria-disabled', 'true');
    }
    await userEvent.click(screen.getByRole('menuitem', { name: '开始生成' }));
    expect(props.onRunNode).toHaveBeenLastCalledWith(b);
    view.rerender(<WorkflowCanvas {...props} selectedNode={a} />);
    expect(screen.getByRole('button', { name: '生成中' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '新节点' })).toBeDisabled();
    fireEvent.doubleClick(screen.getByTestId('canvas-node-a'));
    for (const name of ['开始生成', '创建新节点']) {
      expect(screen.getByRole('menuitem', { name })).toHaveAttribute('aria-disabled', 'true');
    }
    expect(props.onRunNode).toHaveBeenCalledTimes(2);
  });

  it.each(['queued', 'preparing', 'running', 'processing', 'cancel_requested'] as const)(
    '恢复 %s 时同步更新节点菜单和左键唤起的快捷编辑器，终态恢复生成',
    async (status) => {
      const node: AssetFlowNode = {
        ...generateNode,
        data: {
          ...generateNode.data,
          prompt: '编辑原图',
          modelAlias: 'image-model',
          credentialId: 'credential',
          resultAsset: {
            assetId: 'image-a',
            contentUrl: 'https://assets.example/image.png',
            mimeType: 'image/png',
          },
        },
      };
      const nodeRunControlStore = createNodeRunControlStore();
      const props = createProps({
        nodes: [node],
        selectedNode: node,
        nodeRunControlStore,
        onStopNode: vi.fn(),
        models: [
          {
            id: 'image-model',
            name: '图片模型',
            mediaTypes: ['image'],
            credentialId: 'credential',
            group: '测试分组',
          },
        ],
      });
      const view = render(<WorkflowCanvas {...props} />);
      const target = screen.getByTestId('canvas-node-' + node.id);
      const settingsName = `${node.data.label}生成设置`;
      const menuName = `${node.data.label}节点操作`;
      expect(
        within(screen.getByRole('region', { name: settingsName })).getByRole('button', {
          name: '生成',
        }),
      ).toBeEnabled();
      fireEvent.doubleClick(target);
      expect(screen.queryByRole('region', { name: settingsName })).not.toBeInTheDocument();
      const active = { ...node, data: { ...node.data, runStatus: status } };
      act(() =>
        nodeRunControlStore.set(node.id, {
          stoppable: true,
          stopRequested: status === 'cancel_requested',
        }),
      );
      view.rerender(<WorkflowCanvas {...props} nodes={[active]} selectedNode={active} />);
      const stopName = status === 'cancel_requested' ? '停止中' : '停止生成';
      const menu = screen.getByRole('menu', { name: menuName });
      const stopMenu = within(menu).getByRole('menuitem', { name: stopName });
      if (status === 'cancel_requested') {
        expect(stopMenu).toHaveAttribute('aria-disabled', 'true');
      } else {
        expect(stopMenu).toHaveAttribute('aria-disabled', 'false');
      }
      expect(within(menu).queryByRole('menuitem', { name: '开始生成' })).not.toBeInTheDocument();
      expect(within(menu).queryByRole('menuitem', { name: '创建新节点' })).not.toBeInTheDocument();
      fireEvent.keyDown(menu, { key: 'Escape' });
      expect(screen.queryByRole('menu', { name: menuName })).not.toBeInTheDocument();
      expect(screen.queryByRole('region', { name: settingsName })).not.toBeInTheDocument();

      fireEvent.click(target);
      const settings = within(await screen.findByRole('region', { name: settingsName }));
      const stopButton = settings.getByRole('button', { name: stopName });
      if (status === 'cancel_requested') expect(stopButton).toBeDisabled();
      else expect(stopButton).toBeEnabled();
      expect(settings.queryByRole('button', { name: '新节点' })).not.toBeInTheDocument();

      fireEvent.doubleClick(target);
      const completed = { ...node, data: { ...node.data, runStatus: 'succeeded' as const } };
      act(() => nodeRunControlStore.clear(node.id));
      view.rerender(<WorkflowCanvas {...props} nodes={[completed]} selectedNode={completed} />);
      const completedMenu = screen.getByRole('menu', { name: menuName });
      expect(within(completedMenu).getByRole('menuitem', { name: '开始生成' })).toHaveAttribute(
        'aria-disabled',
        'false',
      );
      fireEvent.keyDown(completedMenu, { key: 'Escape' });
      fireEvent.click(target);
      expect(
        within(await screen.findByRole('region', { name: settingsName })).getByRole('button', {
          name: '生成',
        }),
      ).toBeEnabled();
      expect(props.onRunNode).not.toHaveBeenCalled();
      expect(props.onStopNode).not.toHaveBeenCalled();
    },
  );

  it('Flash-MAX 历史画布的文字 content 连线允许生成，保留缺失 videoMode', () => {
    const source: AssetFlowNode = {
      ...sourceNode,
      type: 'text',
      data: { ...sourceNode.data, mediaType: 'text', prompt: 'A boat crosses a quiet lake.' },
    };
    const target: AssetFlowNode = {
      ...generateNode,
      type: 'video',
      data: {
        ...generateNode.data,
        mediaType: 'video',
        modelAlias: '无限制-Flash-MAX-Video',
        credentialId: 'credential',
        parameters: { duration: 5, resolution: '720p', aspectRatio: '16:9' },
      },
    };
    const props = createProps({
      nodes: [source, target],
      selectedNode: target,
      edges: [
        {
          id: 'legacy-text-content',
          source: source.id,
          sourceHandle: 'output:text',
          target: target.id,
          targetHandle: 'input:content',
        },
      ],
      models: [
        {
          id: '无限制-Flash-MAX-Video',
          name: 'Flash-MAX',
          mediaTypes: ['video'],
          credentialId: 'credential',
          group: '测试分组',
        },
      ],
    });
    render(<WorkflowCanvas {...props} />);

    const run = screen.getByRole('button', { name: '生成' });
    expect(run).toBeEnabled();
    const editor = quickEditorRender.mock
      .lastCall![0] as import('./NodeQuickEditor').NodeQuickEditorProps;
    expect(editor.hasConnectedTextPromptInput).toBe(true);
    expect(editor.connectedInputRoles).toEqual(['content']);
    fireEvent.click(run);
    expect(props.onRunNode).toHaveBeenCalledExactlyOnceWith(target, 'sameNode');
    expect(target.data).not.toHaveProperty('videoMode');
  });

  it.each([
    ['无限制-Flash-MAX-Video', 'text', 'prompt', true, true],
    ['无限制-Flash-MAX-Video', 'video', 'content', false, true],
    ['无限制-Flash-MAX-Video', 'audio', 'audioTrack', false, true],
    ['无限制-Flash-MAX-Video', 'text', 'audioTrack', false, true],
    ['Seedance2.0 0.9r', 'video', 'content', false, true],
  ] as const)(
    '%s 的 %s→%s 连线按来源媒体派生文字输入 %s，生成许可 %s',
    (modelAlias, mediaType, role, hasConnectedTextPromptInput, canRun) => {
      const source: AssetFlowNode = {
        ...sourceNode,
        type: mediaType,
        data: { ...sourceNode.data, mediaType, prompt: 'A boat crosses a quiet lake.' },
      };
      const target: AssetFlowNode = {
        ...generateNode,
        type: 'video',
        data: {
          ...generateNode.data,
          mediaType: 'video',
          modelAlias,
          credentialId: 'credential',
          parameters: { duration: 5, resolution: '720p', aspectRatio: '16:9' },
        },
      };
      const props = createProps({
        nodes: [source, target],
        selectedNode: target,
        edges: [
          {
            id: 'connected-input',
            source: source.id,
            sourceHandle: `output:${mediaType}`,
            target: target.id,
            targetHandle: `input:${role}`,
          },
        ],
        models: [
          {
            id: modelAlias,
            name: modelAlias,
            mediaTypes: ['video'],
            credentialId: 'credential',
            group: '测试分组',
          },
        ],
      });
      render(<WorkflowCanvas {...props} />);

      const editor = quickEditorRender.mock
        .lastCall![0] as import('./NodeQuickEditor').NodeQuickEditorProps;
      expect(editor.hasConnectedTextPromptInput).toBe(hasConnectedTextPromptInput);
      const run = screen.getByRole('button', { name: '生成' });
      if (canRun) expect(run).toBeEnabled();
      else expect(run).toBeDisabled();
      expect(props.onRunNode).not.toHaveBeenCalled();
    },
  );

  it('连线资源命名带上实际编辑节点 ID，不调用提示词或视频模式回调', async () => {
    const source: AssetFlowNode = {
      ...sourceNode,
      data: {
        ...sourceNode.data,
        assetId: 'connected-image',
        contentUrl: 'https://assets.example/image.png',
        mimeType: 'image/png',
      },
    };
    const target: AssetFlowNode = {
      ...generateNode,
      data: { ...generateNode.data, prompt: '保持原提示词' },
    };
    const props = createProps({
      nodes: [source, target],
      selectedNode: target,
      edges: [
        { id: 'connected', source: source.id, target: target.id, targetHandle: 'input:content' },
      ],
      onConnectedResourceRename: vi.fn(),
      onPromptDocumentChange: vi.fn(),
      onVideoModeChange: vi.fn(),
    });
    render(<WorkflowCanvas {...props} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '预览并命名 图片来源节点' }));
    const dialog = screen.getByRole('dialog', { name: '资源预览' });
    const name = within(dialog).getByRole('textbox', { name: '资源名称' });
    await user.clear(name);
    await user.type(name, '主角');
    await user.click(within(dialog).getByRole('button', { name: '保存名称' }));
    expect(props.onConnectedResourceRename).toHaveBeenCalledExactlyOnceWith(
      'connected-image',
      '主角',
      target.id,
    );
    expect(props.onPromptDocumentChange).not.toHaveBeenCalled();
    expect(props.onVideoModeChange).not.toHaveBeenCalled();
    expect(source.data.label).toBe('图片来源节点');
  });

  it.each(['text', 'image', 'audio', 'video'] as const)(
    '%s 节点资源移除带上实际编辑节点 ID，并保留编辑器返回的完整文字文档',
    (mediaType) => {
      const node: AssetFlowNode = {
        ...generateNode,
        type: mediaType,
        data: {
          ...generateNode.data,
          label: mediaType + ' 节点',
          mediaType,
          prompt: '开场 引用名称 收尾',
        },
      };
      const onResourceRemove = vi.fn();
      const props = createProps({ nodes: [node], selectedNode: node, onResourceRemove });
      render(<WorkflowCanvas {...props} />);
      const editor = quickEditorRender.mock
        .lastCall![0] as import('./NodeQuickEditor').NodeQuickEditorProps;
      const resource = { assetId: mediaType + '-asset', assetVersion: 4 };
      const document = {
        version: 1 as const,
        blocks: [{ type: 'text' as const, text: '开场 引用名称 收尾' }],
      };

      editor.onResourceRemove?.(resource, document);

      expect(onResourceRemove).toHaveBeenCalledExactlyOnceWith(resource, document, node.id);
      expect(props.onPromptDocumentChange).toBeUndefined();
    },
  );

  it('未接入停止回调时运行节点禁用停止和图片编辑，仍可查看提示词', async () => {
    const user = userEvent.setup();
    const node = {
      ...generateNode,
      data: {
        ...generateNode.data,
        prompt: '编辑原图',
        resultAsset: { assetId: 'image-1' },
        runStatus: 'running',
      },
    } as AssetFlowNode;
    const props = createProps({
      nodes: [node],
      onOpenRequestPrompt: vi.fn(),
      onEditImage: vi.fn(),
    });
    render(<WorkflowCanvas {...props} />);
    const target = screen.getByTestId(`canvas-node-${node.id}`);
    fireEvent.doubleClick(target);
    expect(screen.queryByRole('menuitem', { name: '开始生成' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '创建新节点' })).not.toBeInTheDocument();
    for (const name of ['停止生成', '修改图片']) {
      const item = screen.getByRole('menuitem', { name });
      expect(item).toHaveAttribute('aria-disabled', 'true');
      await user.click(item);
    }
    expect(props.onRunNode).not.toHaveBeenCalled();
    expect(props.onEditImage).not.toHaveBeenCalled();
    const menu = screen.getByRole('menu', { name: `${node.data.label}节点操作` });
    fireEvent.keyDown(menu, { key: 'Escape' });
    await user.click(within(target).getByRole('button', { name: '查看节点信息' }));
    const info = await screen.findByRole('dialog', { name: '节点信息' });
    const prompt = within(info).getByRole('button', {
      name: `查看生成提示词：${node.data.label}`,
    });
    expect(prompt).toBeEnabled();
    await user.click(prompt);
    expect(props.onOpenRequestPrompt).toHaveBeenCalledExactlyOnceWith(node.id);
  });

  it('画布菜单包含分组、历史、视图和清理操作，遵循现有可用状态', async () => {
    const user = userEvent.setup();
    const props = createProps({
      onCreateGroup: vi.fn(),
      onUndoCanvas: vi.fn(),
      onRedoCanvas: vi.fn(),
      onOpenSearch: vi.fn(),
      onClearCanvas: vi.fn(),
      onClearEmptyNodes: vi.fn(),
      canUndo: true,
      canRedo: false,
      canClearCanvas: true,
      clearCounts: { nodes: 2, edges: 0, groups: 1, emptyNodes: 1, emptyNodeEdges: 0 },
    });
    render(<WorkflowCanvas {...props} />);
    const pane = screen.getByTestId('canvas-pane');
    fireEvent.doubleClick(pane);
    expect(screen.getByRole('menuitem', { name: '重做' })).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('menuitem', { name: '重做' }));
    expect(props.onRedoCanvas).not.toHaveBeenCalled();
    for (const [name, callback] of [
      ['新建分组', props.onCreateGroup],
      ['撤销', props.onUndoCanvas],
      ['搜索', props.onOpenSearch],
      ['清理空节点', props.onClearEmptyNodes],
      ['清空画布', props.onClearCanvas],
    ] as const) {
      fireEvent.doubleClick(pane);
      await user.click(screen.getByRole('menuitem', { name }));
      expect(callback).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('menu', { name: '画布操作' })).not.toBeInTheDocument();
    }
  });

  it('窗口缩放时锚点约束到视口，新节点仍使用原双击坐标', async () => {
    const user = userEvent.setup();
    const props = createProps();
    const clickPosition = { x: window.innerWidth, y: window.innerHeight };
    render(<WorkflowCanvas {...props} />);
    fireEvent.doubleClick(screen.getByTestId('canvas-pane'), {
      clientX: clickPosition.x,
      clientY: clickPosition.y,
    });
    const menu = await screen.findByRole('menu', { name: '画布操作' });
    expect(menu.closest('.canvas-context-dropdown')).toHaveClass('ant-dropdown');
    expectContextMenuAnchor(menu, clickPosition);
    try {
      vi.stubGlobal('innerWidth', 900);
      vi.stubGlobal('innerHeight', 700);
      fireEvent(window, new Event('resize'));
      // 屏幕锚点跟随视口约束，库浮层的真实避让在 Playwright 中测量。
      expectContextMenuAnchor(menu, clickPosition);
      await user.click(screen.getByRole('menuitem', { name: '创建图片生成节点' }));
      expect(props.onAddGenerateNode).toHaveBeenCalledWith('image', {
        x: clickPosition.x - 100,
        y: clickPosition.y - 50,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows the quick editor after clicking a node and scopes edits to the selected node', async () => {
    const user = userEvent.setup();
    const otherNode = {
      ...generateNode,
      id: 'node-other-generate',
      selected: true,
      data: { ...generateNode.data, label: '另一个图片生成节点', prompt: '旧提示词' },
    } as AssetFlowNode;
    const props = createProps({
      nodes: [generateNode, otherNode],
      selectedNode: otherNode,
      onPromptChange: vi.fn(),
      onParametersChange: vi.fn(),
      onModelChange: vi.fn(),
      onInferenceStrengthChange: vi.fn(),
    });
    const { rerender } = render(<WorkflowCanvas {...props} />);

    const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
    fireEvent.mouseEnter(canvasNode);

    expect(props.onNodeSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: '图片生成节点生成设置' })).not.toBeInTheDocument();

    await user.click(canvasNode);
    expect(props.onNodeSelect).toHaveBeenCalledWith(generateNode);
    rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    expect(await screen.findByRole('region', { name: '图片生成节点生成设置' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成' })).toBeInTheDocument();

    const prompt = screen.getByRole('textbox', { name: '提示词' });
    await user.clear(prompt);
    await user.type(prompt, '悬停编辑');
    expect(props.onPromptChange).toHaveBeenLastCalledWith('悬停编辑', generateNode.id);

    fireEvent.mouseLeave(canvasNode);
  });

  it.each([false, true])(
    '全选图片的预览依据实际编辑器，其他编辑器打开：%s',
    async (otherEditorOpen) => {
      const imageNode: AssetFlowNode = {
        ...generateNode,
        selected: true,
        data: {
          ...generateNode.data,
          assetId: 'selected-image',
          contentUrl: 'https://assets.example/selected.png',
          mimeType: 'image/png',
        },
      };
      const otherNode: AssetFlowNode = {
        ...generateNode,
        id: 'another-selected-node',
        data: { ...generateNode.data, label: '另一个图片节点' },
      };
      const props = createProps({
        nodes: [imageNode, otherNode],
        selectedNode: otherEditorOpen ? otherNode : null,
      });
      const view = render(<WorkflowCanvas {...props} />);
      const image = screen.getByRole('img', { name: imageNode.data.label });
      await userEvent.click(image);
      expect(props.onNodeSelect).toHaveBeenCalledWith(imageNode);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      view.rerender(<WorkflowCanvas {...props} selectedNode={imageNode} />);
      expect(screen.getByRole('region', { name: '图片生成节点生成设置' })).toBeInTheDocument();
      await userEvent.click(image);
      expect(await screen.findByRole('dialog', { name: imageNode.data.label })).toBeInTheDocument();
    },
  );

  it('只在节点上下布局双倍宽编辑器，不能向上挤进节点或超出画布', async () => {
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    const { rerender } = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
    let nodeRect = createMockRect(380, 620, 180, 80);

    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(80, 90, 720, 620));
    vi.spyOn(canvasNode, 'getBoundingClientRect').mockImplementation(() => nodeRect);
    rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);

    const editor = await screen.findByRole('region', { name: '图片生成节点生成设置' });
    const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay');

    expect(overlay).not.toBeNull();
    await waitFor(() => expect(overlay).toHaveAttribute('data-placement', 'above'));
    expect(overlay).toHaveStyle({ visibility: 'visible', width: '570px', left: '185px' });
    expect(overlay?.closest('.react-flow__node')).toBeNull();
    expect(
      Number.parseInt(overlay?.style.top ?? '', 10) +
        Number.parseInt(overlay?.style.getPropertyValue('--quick-editor-max-height') ?? '', 10),
    ).toBeLessThanOrEqual(620 - 106);

    nodeRect = createMockRect(380, 150, 180, 80);
    canvasNode.style.transform = 'translate(1px)';
    await waitFor(() => expect(overlay).toHaveAttribute('data-placement', 'below'));
    expect(overlay).toHaveStyle({ width: '570px', left: '185px' });
    expect(Number.parseInt(overlay?.style.top ?? '', 10)).toBeGreaterThan(230);

    nodeRect = createMockRect(600, 350, 180, 80);
    canvasNode.style.transform = 'translate(2px)';
    await waitFor(() => {
      expect(overlay).toHaveAttribute('data-placement', 'below');
      expect(overlay).toHaveStyle({ width: '570px', left: '222px' });
    });
    expect(Number.parseInt(overlay?.style.top ?? '', 10)).toBeGreaterThanOrEqual(90);
    expect(
      Number.parseInt(overlay?.style.top ?? '', 10) +
        Number.parseInt(overlay?.style.getPropertyValue('--quick-editor-max-height') ?? '', 10),
    ).toBeLessThanOrEqual(90 + 620);

    nodeRect = createMockRect(600, 612, 180, 80);
    canvasNode.style.transform = 'translate(3px)';
    await waitFor(() => {
      expect(overlay).toHaveAttribute('data-placement', 'above');
      expect(overlay).toHaveStyle({ left: '222px', width: '570px' });
    });
    expect(Number.parseInt(overlay?.style.top ?? '', 10)).toBeLessThanOrEqual(nodeRect.top - 106);
  });

  it('按真实面板高度连续拖动：触边前不换向，超过节点四分之三才换向且不缩成细条', async () => {
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    // scrollHeight 取整为 219，布局预留 1px 后允许 220px 内容，不能使用固定 400px 来提前换边。
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('node-quick-editor') ? 219 : 0;
    });
    const { rerender } = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
    let nodeRect = createMockRect(380, 150, 180, 80);

    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(80, 90, 720, 620));
    vi.spyOn(canvasNode, 'getBoundingClientRect').mockImplementation(() => nodeRect);
    rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);

    const editor = await screen.findByRole('region', { name: '图片生成节点生成设置' });
    const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay')!;
    await waitFor(() => expect(overlay).toHaveAttribute('data-placement', 'below'));
    const path = [
      150, 190, 220, 260, 300, 340, 380, 385, 386, 387, 400, 380, 386, 445, 446, 447, 446, 445, 447,
    ];
    for (const [frame, top] of path.entries()) {
      await act(async () => {
        nodeRect = createMockRect(380, top, 180, 80);
        canvasNode.style.transform = 'translate(' + frame + 'px)';
      });
      const switched = frame >= path.indexOf(447);
      await waitFor(() =>
        expect(overlay).toHaveStyle({
          top: `${switched ? top - 106 - 220 : Math.min(top + 80 + 16, 482)}px`,
        }),
      );
      expect(overlay).toHaveAttribute('data-placement', switched ? 'above' : 'below');
      expect(overlay).toHaveStyle({ visibility: 'visible', width: '570px', left: '185px' });
      const maxHeight = Number.parseFloat(
        overlay.style.getPropertyValue('--quick-editor-max-height'),
      );
      const overlayTop = Number.parseFloat(overlay.style.top);
      expect(maxHeight).toBe(220);
      expect(overlayTop).toBe(switched ? top - 106 - 220 : Math.min(top + 80 + 16, 482));
      expect(overlayTop).toBeGreaterThanOrEqual(98);
      expect(overlayTop + maxHeight).toBeLessThanOrEqual(702);
    }
    expect(props.onResizeNode).not.toHaveBeenCalled();
    expect(props.onNodesChange).not.toHaveBeenCalled();
  });

  it('内容增高后重新测量自然高度，不保留过小初始高度制造常态滚动条', async () => {
    let contentHeight = 199;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('node-quick-editor') ? contentHeight : 0;
    });
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    const { rerender } = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(80, 90, 720, 620));
    vi.spyOn(canvasNode, 'getBoundingClientRect').mockReturnValue(
      createMockRect(380, 150, 180, 80),
    );
    rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    const editor = await screen.findByRole('region', { name: '图片生成节点生成设置' });
    const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay')!;
    expect(overlay.style.getPropertyValue('--quick-editor-max-height')).toBe('200px');
    await act(async () => {
      contentHeight = 449;
      // DOM 子树变化模拟参数/资源内容增加，必须唤醒自然高度测量而非依赖外框变大。
      editor.append(document.createElement('span'));
    });
    expect(overlay).toHaveAttribute('data-placement', 'below');
    await waitFor(() =>
      expect(overlay.style.getPropertyValue('--quick-editor-max-height')).toBe('450px'),
    );
    expect(overlay).toHaveStyle({ top: '246px', width: '570px' });
  });

  it.each([
    { name: '窄画布', viewportWidth: 1024, canvasLeft: 120, canvasWidth: 480, width: 464 },
    { name: '窄视口', viewportWidth: 560, canvasLeft: 0, canvasWidth: 900, width: 544 },
  ])(
    '在$name内约束双倍宽编辑器，空间恢复后还原节点两倍宽度',
    async ({ viewportWidth, canvasLeft, canvasWidth, width }) => {
      const innerWidth = vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(viewportWidth);
      vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(viewportWidth);
      const props = createProps({ nodes: [generateNode], selectedNode: null });
      const { rerender } = render(<WorkflowCanvas {...props} />);
      const canvas = screen.getByRole('region', { name: '工作流画布' });
      const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
      const bounds = vi
        .spyOn(canvas, 'getBoundingClientRect')
        .mockReturnValue(createMockRect(canvasLeft, 90, canvasWidth, 620));
      vi.spyOn(canvasNode, 'getBoundingClientRect').mockReturnValue(
        createMockRect(200, 150, 570, 80),
      );
      rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);

      const editor = await screen.findByRole('region', { name: '图片生成节点生成设置' });
      const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay');
      expect(overlay).toHaveAttribute('data-placement', 'below');
      expect(overlay).toHaveStyle({ visibility: 'visible', width: `${width}px` });
      const left = Number.parseInt(overlay?.style.left ?? '', 10);
      expect(left).toBeGreaterThanOrEqual(canvasLeft + 8);
      expect(left + width).toBeLessThanOrEqual(
        Math.min(viewportWidth, canvasLeft + canvasWidth) - 8,
      );
      expect(Number.parseInt(overlay?.style.top ?? '', 10)).toBeGreaterThanOrEqual(230 + 16);

      innerWidth.mockReturnValue(1600);
      bounds.mockReturnValue(createMockRect(0, 90, 1600, 620));
      fireEvent(window, new Event('resize'));
      await waitFor(() => expect(overlay).toHaveStyle({ width: '1140px' }));
    },
  );

  it.each([0.25, 0.5, 1, 1.5])(
    '输入面板跟随画布倍率 %s 缩放，屏幕宽度保持节点两倍且定位有界',
    async (zoom) => {
      reactFlowMock.viewportZoom = zoom;
      vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1600);
      vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(1000);
      const props = createProps({ nodes: [generateNode], selectedNode: null });
      const { rerender } = render(<WorkflowCanvas {...props} />);
      const canvas = screen.getByRole('region', { name: '工作流画布' });
      const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
      vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(0, 80, 1600, 920));
      const nodeRect = createMockRect(500, 200, 400 * zoom, 266 * zoom);
      vi.spyOn(canvasNode, 'getBoundingClientRect').mockReturnValue(nodeRect);
      rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);

      const editor = await screen.findByRole('region', { name: '图片生成节点生成设置' });
      const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay')!;
      expect(overlay).toHaveStyle({
        visibility: 'visible',
        width: '800px',
        transform: `scale(${zoom})`,
        transformOrigin: 'top left',
      });
      const left = Number.parseFloat(overlay.style.left);
      const top = Number.parseFloat(overlay.style.top);
      const height = Number.parseFloat(overlay.style.getPropertyValue('--quick-editor-max-height'));
      const screenWidth = Number.parseFloat(overlay.style.width) * zoom;
      expect(screenWidth).toBe(nodeRect.width * 2);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + screenWidth).toBeLessThanOrEqual(1592);
      expect(top).toBe(Math.max(88, Math.min(nodeRect.bottom + 16 * zoom, 992 - height * zoom)));
      expect(top + height * zoom).toBeLessThanOrEqual(992);
      expect(overlay.closest('.react-flow__node')).toBeNull();
      expect(props.onResizeNode).not.toHaveBeenCalled();
    },
  );

  it('画布缩放及手动缩放节点后保持双倍宽度，节点过窄时按设计宽度保底', async () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1600);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(1000);
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    const { rerender } = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
    let nodeRect = createMockRect(400, 160, 400, 266);
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(0, 80, 1600, 920));
    vi.spyOn(canvasNode, 'getBoundingClientRect').mockImplementation(() => nodeRect);
    rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    const editor = await screen.findByRole('region', { name: '图片生成节点生成设置' });
    const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay')!;
    expect(overlay).toHaveStyle({ width: '800px', transform: 'scale(1)' });

    reactFlowMock.viewportZoom = 0.5;
    nodeRect = createMockRect(400, 160, 200, 133);
    rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    // 替身不包含 React Flow 的视口 DOM，显式发出几何变化通知。
    fireEvent.resize(window);
    await waitFor(() => expect(overlay).toHaveStyle({ width: '800px', transform: 'scale(0.5)' }));
    expect(Number.parseFloat(overlay.style.width) * 0.5).toBe(nodeRect.width * 2);

    nodeRect = createMockRect(400, 160, 120, 133);
    canvasNode.style.width = '240px';
    // 节点只有 240 画布像素宽时，两倍宽度放不下提示词和底部按钮，按 570 的设计宽度保底。
    await waitFor(() => expect(overlay).toHaveStyle({ width: '570px', transform: 'scale(0.5)' }));
    expect(Number.parseFloat(overlay.style.width) * 0.5).toBe(570 * 0.5);

    nodeRect = createMockRect(400, 160, 320, 133);
    canvasNode.style.width = '640px';
    await waitFor(() => expect(overlay).toHaveStyle({ width: '1280px', transform: 'scale(0.5)' }));
    expect(Number.parseFloat(overlay.style.width) * 0.5).toBe(nodeRect.width * 2);

    const editedNode: AssetFlowNode = {
      ...generateNode,
      data: { ...generateNode.data, prompt: '不会撑大节点的长提示词'.repeat(100) },
    };
    rerender(<WorkflowCanvas {...props} nodes={[editedNode]} selectedNode={editedNode} />);
    fireEvent.scroll(window);
    expect(overlay).toHaveStyle({ width: '1280px', transform: 'scale(0.5)' });
    expect(overlay.closest('.react-flow__node')).toBeNull();
    expect(canvasNode).toHaveStyle({ width: '640px' });
    expect(props.onNodesChange).not.toHaveBeenCalled();
    expect(props.onResizeNode).not.toHaveBeenCalled();
    expect(generateNode).not.toHaveProperty('width');
  });

  it('缩放不重建编辑器观察器，同帧视口、滚动及尺寸通知只测量一次', async () => {
    vi.useFakeTimers();
    // 隔离节点装饰层，只统计真实编辑器的几何读取和监听器生命周期。
    reactFlowMock.nodeProbe = () => null;
    const resizeObserve = vi.spyOn(ResizeObserver.prototype, 'observe');
    const mutationObserve = vi.spyOn(MutationObserver.prototype, 'observe');
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    const view = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
    const viewport = canvasNode.closest<HTMLElement>('.react-flow__viewport')!;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(0, 80, 1024, 680));
    const nodeBounds = vi
      .spyOn(canvasNode, 'getBoundingClientRect')
      .mockImplementation(() =>
        createMockRect(380, 150, 180 * reactFlowMock.viewportZoom, 80 * reactFlowMock.viewportZoom),
      );
    view.rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    const editor = screen.getByRole('region', { name: '图片生成节点生成设置' });
    const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay')!;
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    nodeBounds.mockClear();
    resizeObserve.mockClear();
    mutationObserve.mockClear();
    quickEditorRender.mockClear();

    for (const zoom of [0.75, 1.25, 1.5]) {
      reactFlowMock.viewportZoom = zoom;
      view.rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
      await act(async () => {
        viewport.style.transform = `translate(0px, 0px) scale(${zoom})`;
        canvasNode.style.transform = `translateX(${zoom}px)`;
        fireEvent.resize(window);
        fireEvent.scroll(window);
      });
    }
    const beforeFrame = nodeBounds.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    expect({
      resizeSubscriptions: resizeObserve.mock.calls.filter(([target]) => target === overlay).length,
      mutationSubscriptions: mutationObserve.mock.calls.filter(([target]) => target === editor)
        .length,
      beforeFrame,
      nodeMeasurements: nodeBounds.mock.calls.length,
    }).toEqual({
      resizeSubscriptions: 0,
      mutationSubscriptions: 0,
      beforeFrame: 0,
      nodeMeasurements: 1,
    });
    expect(overlay).toHaveStyle({
      visibility: 'visible',
      width: '570px',
      transform: 'scale(1.5)',
      top: '152px',
    });
    expect(quickEditorRender).not.toHaveBeenCalled();
    expect(props.onResizeNode).not.toHaveBeenCalled();
  });

  it('视口直接更新 DOM 时读取最新倍率，保留草稿光标并在关闭后取消待测量帧', async () => {
    vi.useFakeTimers();
    reactFlowMock.nodeProbe = () => null;
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    const view = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
    const viewport = canvasNode.closest<HTMLElement>('.react-flow__viewport')!;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(0, 80, 1024, 680));
    const nodeBounds = vi
      .spyOn(canvasNode, 'getBoundingClientRect')
      .mockImplementation(() =>
        createMockRect(380, 150, 180 * reactFlowMock.viewportZoom, 80 * reactFlowMock.viewportZoom),
      );
    view.rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    const editor = screen.getByRole('region', { name: '图片生成节点生成设置' });
    const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay')!;
    const textarea = within(editor).getByLabelText<HTMLTextAreaElement>('提示词');
    fireEvent.change(textarea, { target: { value: '还未保存的提示词' } });
    textarea.focus();
    textarea.setSelectionRange(2, 5, 'backward');
    editor.scrollTop = 17;
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    quickEditorRender.mockClear();

    // React Flow 12.11.3 的 Viewport 直接改写 transform，不需要父组件重新渲染。
    for (const zoom of [0.5, 1.5]) {
      await act(async () => {
        reactFlowMock.viewportZoom = zoom;
        viewport.style.transform = `translate(0px, 0px) scale(${zoom})`;
      });
      await act(async () => {
        vi.advanceTimersByTime(16);
      });
      expect(overlay).toHaveStyle({
        visibility: 'visible',
        width: '570px',
        transform: `scale(${zoom})`,
      });
      expect(Number.parseFloat(overlay.style.top)).toBe(
        Math.min(150 + 96 * zoom, 752 - 400 * zoom),
      );
      expect(within(editor).getByLabelText('提示词')).toBe(textarea);
      expect(document.activeElement).toBe(textarea);
      expect(textarea).toHaveValue('还未保存的提示词');
      expect([textarea.selectionStart, textarea.selectionEnd, textarea.selectionDirection]).toEqual(
        [2, 5, 'backward'],
      );
      expect(editor.scrollTop).toBe(17);
    }
    expect(quickEditorRender).not.toHaveBeenCalled();
    expect(props.onResizeNode).not.toHaveBeenCalled();
    nodeBounds.mockClear();
    await act(async () => {
      viewport.style.transform = 'translateX(10px) scale(1.5)';
    });
    view.rerender(<WorkflowCanvas {...props} selectedNode={null} />);
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    expect(document.querySelector('.quick-editor-overlay')).not.toBeInTheDocument();
    expect(nodeBounds).not.toHaveBeenCalled();
  });

  it.each(['鼠标', '键盘'])('放大后通过%s聚焦不移位，也不锁定滚动和后续测量', async (method) => {
    reactFlowMock.viewportZoom = 1.5;
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1600);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(1000);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('node-quick-editor') ? 269 : 0;
    });
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    const { rerender } = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId('canvas-node-' + generateNode.id);
    let nodeRect = createMockRect(500, 200, 300, 180);
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(0, 80, 1600, 920));
    vi.spyOn(canvasNode, 'getBoundingClientRect').mockImplementation(() => nodeRect);
    rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);

    const editor = await screen.findByRole('region', { name: '图片生成节点生成设置' });
    const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay')!;
    const textarea = within(editor).getByLabelText<HTMLTextAreaElement>('提示词');
    const before = {
      left: overlay.style.left,
      top: overlay.style.top,
      width: overlay.style.width,
      transform: overlay.style.transform,
      placement: overlay.dataset.placement,
    };
    editor.scrollTop = 17;

    await act(async () => {
      // 原生点击必须能放置光标和开始拖选，不能用 preventDefault 消除表面上的跳动。
      if (method === '鼠标') expect(fireEvent.pointerDown(textarea)).toBe(true);
      textarea.focus();
      fireEvent.scroll(window);
      fireEvent.resize(window);
    });

    expect(overlay).toHaveStyle({
      left: before.left,
      top: before.top,
      width: before.width,
      transform: before.transform,
    });
    expect(overlay.dataset.placement).toBe(before.placement);
    expect(document.activeElement).toBe(textarea);
    expect(editor.scrollTop).toBe(17);
    expect(editor.style.overflowY).toBe('');

    editor.scrollTop = 42;
    fireEvent.scroll(editor);
    expect(editor.scrollTop).toBe(42);
    expect(document.activeElement).toBe(textarea);

    nodeRect = createMockRect(500, 240, 300, 180);
    canvasNode.style.transform = 'translateY(40px)';
    await waitFor(() =>
      expect(overlay).toHaveStyle({ top: Number.parseFloat(before.top) + 40 + 'px' }),
    );
    expect(document.activeElement).toBe(textarea);
  });

  it('完整面板高于画布时限制显示倍率，正文固定高度且整体可见', async () => {
    reactFlowMock.viewportZoom = 2;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('node-quick-editor') ? 499 : 0;
    });
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    const { rerender } = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(80, 90, 720, 620));
    vi.spyOn(canvasNode, 'getBoundingClientRect').mockReturnValue(createMockRect(110, 0, 520, 710));
    rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);

    const overlay = document.querySelector<HTMLDivElement>('.quick-editor-overlay')!;
    await waitFor(() => expect(overlay).toHaveStyle({ visibility: 'visible' }));
    expect(overlay.style.transform).toBe('scale(1.208)');
    expect(overlay.style.getPropertyValue('--quick-editor-max-height')).toBe('500px');
    expect(overlay.style.width).toBe('352px');
    expect(Number.parseFloat(overlay.style.width) * 1.208).toBeLessThan(704);
    expect(overlay).toHaveStyle({ top: '98px' });
    expect(props.onResizeNode).not.toHaveBeenCalled();
  });

  it('限高缩放保留逻辑宽度，工具栏换行高度不反向改变布局宽度', async () => {
    reactFlowMock.viewportZoom = 1;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (!this.classList.contains('node-quick-editor')) return 0;
      const overlay = this.closest<HTMLElement>('.quick-editor-overlay');
      // 宽度超过 600px 会少一行；用两种自然高度复现旧计算的宽度/倍率交替。
      return Number.parseFloat(overlay?.style.width ?? '0') > 600 ? 399 : 449;
    });
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    const { rerender } = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(0, 80, 800, 416));
    vi.spyOn(canvasNode, 'getBoundingClientRect').mockReturnValue(
      createMockRect(200, 150, 250, 80),
    );
    rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    const overlay = document.querySelector<HTMLDivElement>('.quick-editor-overlay')!;
    for (let frame = 0; frame < 4; frame += 1) {
      fireEvent.resize(window);
      // 节点只有 250 画布像素宽，按 570 的设计宽度保底，不再随工具栏换行反复抖动。
      await waitFor(() => expect(Number.parseFloat(overlay.style.width)).toBeCloseTo(570));
    }
    await waitFor(() =>
      expect(Number.parseFloat(overlay.style.transform.slice(6))).toBeCloseTo(400 / 450),
    );
    expect(props.onResizeNode).not.toHaveBeenCalled();
  });

  it('贴边输入避开浮动资源栏，资源栏隐藏后恢复可用画布宽度', async () => {
    const props = createProps({ nodes: [generateNode], selectedNode: null });
    const view = (selectedNode: AssetFlowNode | null) => (
      <div className="app-shell">
        <div className="workspace">
          <aside className="resource-panel" data-testid="floating-resources" />
          <WorkflowCanvas {...props} selectedNode={selectedNode} />
        </div>
      </div>
    );
    const { rerender } = render(view(null));
    const panel = screen.getByTestId('floating-resources');
    const panelBounds = vi
      .spyOn(panel, 'getBoundingClientRect')
      .mockReturnValue(createMockRect(92, 102, 248, 104));
    vi.spyOn(
      screen.getByRole('region', { name: '工作流画布' }),
      'getBoundingClientRect',
    ).mockReturnValue(createMockRect(80, 90, 720, 620));
    vi.spyOn(
      screen.getByTestId(`canvas-node-${generateNode.id}`),
      'getBoundingClientRect',
    ).mockReturnValue(createMockRect(170, 150, 180, 80));
    rerender(view(generateNode));
    const overlay = document.querySelector<HTMLDivElement>('.quick-editor-overlay')!;
    // 资源栏占位后只剩 444px 可用宽度，仍按设计宽度保底但被可用空间截断。
    await waitFor(() => expect(overlay).toHaveStyle({ left: '348px', width: '444px' }));
    panelBounds.mockReturnValue(createMockRect(0, 0, 0, 0));
    fireEvent.resize(window);
    await waitFor(() => expect(overlay).toHaveStyle({ left: '88px', width: '570px' }));
    expect(props.onResizeNode).not.toHaveBeenCalled();
  });

  it.each([0.5, 1, 1.5])(
    '倍率 %s 下节点占满画布仍完整贴边，空间恢复后还原双倍宽度',
    async (zoom) => {
      reactFlowMock.viewportZoom = zoom;
      const props = createProps({ nodes: [generateNode], selectedNode: null });
      const { rerender } = render(<WorkflowCanvas {...props} />);
      const canvas = screen.getByRole('region', { name: '工作流画布' });
      const canvasNode = screen.getByTestId(`canvas-node-${generateNode.id}`);
      let nodeRect = createMockRect(110, 0, 520, 710);
      vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(80, 90, 720, 620));
      vi.spyOn(canvasNode, 'getBoundingClientRect').mockImplementation(() => nodeRect);
      rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);

      await waitFor(() => expect(document.querySelector('.quick-editor-overlay')).not.toBeNull());
      const overlay = document.querySelector<HTMLDivElement>('.quick-editor-overlay')!;
      expect(overlay).toHaveAttribute('data-placement', 'below');
      await waitFor(() => expect(overlay).toHaveStyle({ visibility: 'visible' }));
      const height = Number.parseFloat(overlay.style.getPropertyValue('--quick-editor-max-height'));
      expect(height).toBe(400);
      expect(Number.parseFloat(overlay.style.top) + height * zoom).toBeLessThanOrEqual(702);

      nodeRect = createMockRect(70, 80, 740, 640);
      canvasNode.style.transform = 'translate(1px)';
      const availableWidth = 792 - 88;
      await waitFor(() => {
        expect(overlay).toHaveStyle({ visibility: 'visible', transform: `scale(${zoom})` });
        expect(Number.parseFloat(overlay.style.width) * zoom).toBeCloseTo(availableWidth);
      });

      nodeRect = createMockRect(380, 150, 180 * zoom, 80 * zoom);
      canvasNode.style.transform = 'translate(2px)';
      // 节点 180 画布像素宽时按 570 设计宽度保底；画布只剩 704px 可用宽度时被截断。
      const expectedScreenWidth = Math.min(570 * zoom, availableWidth);
      await waitFor(() => {
        expect(overlay).toHaveStyle({ visibility: 'visible', transform: `scale(${zoom})` });
        expect(Number.parseFloat(overlay.style.width)).toBeCloseTo(expectedScreenWidth / zoom);
        expect(overlay).toHaveAttribute('data-placement', 'below');
        expect(Number.parseFloat(overlay.style.width) * zoom).toBeCloseTo(expectedScreenWidth);
        expect(Number.parseFloat(overlay.style.top)).toBe(
          Math.min(nodeRect.bottom + 16 * zoom, 702 - height * zoom),
        );
      });
      expect(overlay.closest('.react-flow__node')).toBeNull();
      expect(props.onNodesChange).not.toHaveBeenCalled();
      expect(props.onResizeNode).not.toHaveBeenCalled();
    },
  );

  it('uses the appearance-driven default edge without forcing animation', () => {
    render(<WorkflowCanvas {...createProps()} />);

    const flow = screen.getByTestId('react-flow');
    expect(flow).toHaveAttribute('data-edge-types', 'default');
    expect(flow).toHaveAttribute('data-default-edge-type', 'default');
    expect(flow).toHaveAttribute('data-default-edge-animated', 'false');
    expect(flow).toHaveAttribute('data-default-edge-style', 'null');
  });

  it('把连接线路径形态与动态特效分别标记在画布区域上', () => {
    const props = createProps({ edgePathStyle: 'smoothstep', edgeEffect: 'breathe' });
    const { rerender } = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });

    expect(canvas).toHaveAttribute('data-edge-path-style', 'smoothstep');
    expect(canvas).toHaveAttribute('data-edge-effect', 'breathe');

    rerender(<WorkflowCanvas {...props} edgePathStyle="straight" />);

    // 只改路径形态不能重置特效。
    expect(canvas).toHaveAttribute('data-edge-path-style', 'straight');
    expect(canvas).toHaveAttribute('data-edge-effect', 'breathe');
  });

  it('按选区实际高亮边数简化装饰，拖动中不反复切换，退出后保留原偏好', () => {
    const targets = Array.from({ length: 24 }, (_, i) => ({ ...sourceNode, id: 'target-' + i }));
    const edges = targets.map(({ id }) => ({ id, source: generateNode.id, target: id }));
    const props = createProps({ nodes: [generateNode, ...targets], edges, edgeEffect: 'meteor' });
    const { rerender } = render(<WorkflowCanvas {...props} edges={edges.slice(1)} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    expect(canvas).not.toHaveAttribute('data-dense-highlight');
    rerender(<WorkflowCanvas {...props} />);
    expect(canvas).toHaveAttribute('data-dense-highlight', 'true');
    rerender(
      <WorkflowCanvas {...props} nodes={[{ ...generateNode, dragging: true }, ...targets]} />,
    );
    expect(canvas).toHaveAttribute('data-dense-highlight', 'true');
    rerender(
      <WorkflowCanvas {...props} nodes={[{ ...generateNode, selected: false }, ...targets]} />,
    );
    expect(canvas).not.toHaveAttribute('data-dense-highlight');
    expect(canvas).toHaveAttribute('data-edge-effect', 'meteor');
  });

  it('prevents browser page zoom for Ctrl+wheel events on the canvas', () => {
    render(<WorkflowCanvas {...createProps()} />);

    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const child = document.createElement('div');
    child.addEventListener('wheel', (event) => event.stopPropagation());
    canvas.append(child);
    const event = new WheelEvent('wheel', {
      ctrlKey: true,
      deltaY: -120,
      bubbles: true,
      cancelable: true,
    });
    child.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it('allows Fit View to zoom out far enough for large persisted canvases', () => {
    render(<WorkflowCanvas {...createProps()} />);

    const flow = screen.getByTestId('react-flow');
    expect(flow).toHaveAttribute('data-fit-view-min-zoom', '0.25');
    expect(JSON.parse(flow.getAttribute('data-fit-view-options') ?? 'null')).toMatchObject({
      minZoom: 0.25,
    });
  });

  it('provides a bottom toolbar action that fits the viewport around all nodes', async () => {
    const user = userEvent.setup();
    render(<WorkflowCanvas {...createProps({ nodes: [generateNode] })} />);

    const toolbar = screen.getByLabelText('画布工具');
    await user.click(within(toolbar).getByRole('button', { name: '自动适配缩放' }));

    expect(reactFlowMock.fitView).toHaveBeenCalledWith({
      nodes: [{ id: generateNode.id }],
      padding: 0.16,
      maxZoom: 0.9,
      minZoom: 0.25,
      duration: 220,
    });
  });
});

describe('WorkflowCanvas 主体磁吸连接', () => {
  const source: AssetFlowNode = {
    ...sourceNode,
    id: 'magnet-source',
    position: { x: 0, y: 0 },
    width: 220,
    height: 160,
  };
  const target: AssetFlowNode = {
    ...generateNode,
    id: 'magnet-target',
    position: { x: 400, y: 100 },
    width: 220,
    height: 160,
    selected: false,
  };

  /** 采用实际 NodeHandles 的语义布局，替身只补 jsdom 无法测量的几何。 */
  function measuredNode(node: AssetFlowNode, z = 0): InternalNode<AssetFlowNode> {
    const width = node.width ?? 220;
    const height = node.height ?? 160;
    const layout = getNodeHandleLayout(node.data.mediaType, node.data.mode, {
      videoMode: node.data.videoMode,
      modelAlias: node.data.modelAlias,
    });
    // React Flow 测量固定热区，静止时圆标与线头从热区向内收 22px。
    const positions = {
      right: { x: width + 22 - 9, y: height / 2 - 9, position: Position.Right },
      left: { x: -22 - 9, y: height / 2 - 9, position: Position.Left },
    };
    const handles: Handle[] = [
      ...layout.visible.map((handle) => ({
        ...positions[handle.side],
        id: handle.id,
        type: handle.type,
        nodeId: node.id,
        width: 18,
        height: 18,
      })),
      ...layout.semanticInputRoles.map((role) => ({
        ...positions.left,
        id: `input:${role}`,
        type: 'target' as const,
        nodeId: node.id,
        width: 18,
        height: 18,
      })),
    ];
    const internal = {
      ...node,
      measured: { width, height },
      internals: {
        userNode: node,
        z,
        positionAbsolute: node.position,
        handleBounds: {
          source: handles.filter((handle) => handle.type === 'source'),
          target: handles.filter((handle) => handle.type === 'target'),
        },
      },
    };
    reactFlowMock.nodeLookup.set(node.id, internal);
    return internal;
  }

  /** 指针来自容器坐标；起点与预览路径来自画布坐标，不依赖网格吸附。 */
  function previewProps(
    fromNode: InternalNode<AssetFlowNode>,
    pointer = { x: 510, y: 180 },
    handleType: 'source' | 'target' = 'source',
    handleId?: string,
  ): ConnectionLineComponentProps {
    const fromHandle = fromNode.internals.handleBounds![handleType]!.find(
      (handle) => handle.id === (handleId ?? `output:${fromNode.data.mediaType}`),
    )!;
    return {
      connectionLineType: ConnectionLineType.Bezier,
      fromNode,
      fromHandle,
      fromX: fromNode.position.x + fromHandle.x + 9,
      fromY: fromNode.position.y + fromHandle.y + 9,
      fromPosition: fromHandle.position,
      toX: pointer.x,
      toY: pointer.y,
      toPosition: handleType === 'source' ? Position.Left : Position.Right,
      toNode: null,
      toHandle: null,
      connectionStatus: null,
      pointer: {
        x: pointer.x * reactFlowMock.viewportZoom + reactFlowMock.viewportX,
        y: pointer.y * reactFlowMock.viewportZoom + reactFlowMock.viewportY,
      },
    };
  }

  /** 直接渲染传给 React Flow 的真实预览组件，未插桩生产函数或修改节点状态。 */
  function renderPreview(props: ConnectionLineComponentProps) {
    const Preview = reactFlowMock.connectionLineComponent!;
    return render(
      <svg>
        <Preview {...props} />
      </svg>,
      { wrapper: NodeHandleMotionProvider },
    );
  }

  /** 释放坐标与 screenToFlowPosition 替身的容器偏移一致。 */
  function releaseOnBody(
    node: AssetFlowNode,
    pointer: { x: number; y: number },
    handleType: 'source' | 'target' = 'source',
    handleId = `output:${node.data.mediaType}`,
  ) {
    const event = new MouseEvent('mouseup', {
      clientX: pointer.x + 100,
      clientY: pointer.y + 50,
    });
    act(() => {
      reactFlowMock.onConnectStart?.(event, { nodeId: node.id, handleType, handleId });
      reactFlowMock.onConnectEnd?.(event, { toNode: null, toHandle: null });
    });
  }

  it('鼠标位于主体内即可吸附隐藏输入的边侧圆心，松手与落定边几何一致', () => {
    const props = createProps({
      nodes: [source, target],
      edgePathStyle: 'straight',
      edgeEffect: 'none',
    });
    render(<WorkflowCanvas {...props} />);
    const from = measuredNode(source);
    measuredNode(target);
    const preview = renderPreview(previewProps(from));
    expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      'M 220,80L 400,180',
    );
    releaseOnBody(source, { x: 510, y: 180 });
    expect(props.onConnect).toHaveBeenCalledWith({
      source: source.id,
      sourceHandle: 'output:image',
      target: target.id,
      targetHandle: 'input:content',
    });
    const settled = render(
      <CanvasEdgeAppearanceProvider appearance={{ pathStyle: 'straight', effect: 'none' }}>
        <svg>
          <FlowingCanvasEdge
            id="settled-magnet"
            source={source.id}
            target={target.id}
            sourceX={251}
            sourceY={80}
            targetX={369}
            targetY={180}
            sourcePosition={Position.Right}
            targetPosition={Position.Left}
          />
        </svg>
      </CanvasEdgeAppearanceProvider>,
    );
    expect(settled.container.querySelector('.react-flow__edge-path')?.getAttribute('d')).toBe(
      preview.container.querySelector('.canvas-flow-edge-path')?.getAttribute('d'),
    );
  });

  it('缩放和平移后用未取整指针命中主体，移出后预览立即回到鼠标', () => {
    reactFlowMock.viewportX = 70;
    reactFlowMock.viewportY = -30;
    reactFlowMock.viewportZoom = 0.8;
    render(
      <WorkflowCanvas {...createProps({ nodes: [source, target], edgePathStyle: 'straight' })} />,
    );
    const from = measuredNode(source);
    measuredNode(target);
    const Preview = reactFlowMock.connectionLineComponent!;
    const preview = renderPreview(previewProps(from));
    expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      'M 220,80L 400,180',
    );
    preview.rerender(
      <svg>
        <Preview {...previewProps(from, { x: 650.25, y: 180.5 })} />
      </svg>,
    );
    expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      'M 220,80L 650.25,180.5',
    );
  });

  it('从输入反向拖线吸附来源输出圆心，松手仍保存原来的源到目标方向', () => {
    const props = createProps({ nodes: [source, target], edgePathStyle: 'straight' });
    render(<WorkflowCanvas {...props} />);
    measuredNode(source);
    const from = measuredNode(target);
    const preview = renderPreview(previewProps(from, { x: 100, y: 80 }, 'target', 'visual:left'));
    expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      'M 220,80L 400,180',
    );
    releaseOnBody(target, { x: 100, y: 80 }, 'target', 'visual:left');
    expect(props.onConnect).toHaveBeenCalledWith({
      source: source.id,
      sourceHandle: 'output:image',
      target: target.id,
      targetHandle: 'input:content',
    });
  });

  it.each(['hidden', 'non-connectable', 'source-only', 'self', 'cycle', 'duplicate'] as const)(
    '%s 不吸附且预览随指针，图错误仍交回 App 校验',
    (reason) => {
      const candidate: AssetFlowNode =
        reason === 'self'
          ? source
          : {
              ...target,
              hidden: reason === 'hidden',
              connectable: reason !== 'non-connectable',
              data: { ...target.data, mode: reason === 'source-only' ? 'source' : 'generate' },
            };
      const edges =
        reason === 'cycle'
          ? [{ id: 'reverse', source: target.id, target: source.id }]
          : reason === 'duplicate'
            ? [
                {
                  id: 'duplicate',
                  source: source.id,
                  target: target.id,
                  targetHandle: 'input:content',
                },
              ]
            : [];
      const props = createProps({
        nodes: reason === 'self' ? [source] : [source, candidate],
        edges,
        edgePathStyle: 'straight',
      });
      render(<WorkflowCanvas {...props} />);
      const from = measuredNode(source);
      measuredNode(candidate);
      const pointer = reason === 'self' ? { x: 100, y: 80 } : { x: 510, y: 180 };
      const preview = renderPreview(previewProps(from, pointer));
      expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
        'd',
        `M 220,80L ${pointer.x},${pointer.y}`,
      );
      expect(
        reactFlowMock.isValidConnection?.({
          source: source.id,
          sourceHandle: 'output:image',
          target: candidate.id,
          targetHandle: null,
        }),
      ).toBe(false);
      releaseOnBody(source, pointer);
      if (reason === 'cycle' || reason === 'duplicate' || reason === 'source-only')
        expect(props.onConnect).toHaveBeenCalledTimes(1);
      else expect(props.onConnect).not.toHaveBeenCalled();
    },
  );

  it('直接命中不兼容的语义端口时不会偷换角色或吸附', () => {
    render(
      <WorkflowCanvas {...createProps({ nodes: [source, target], edgePathStyle: 'straight' })} />,
    );
    const from = measuredNode(source);
    const destination = measuredNode(target);
    const toHandle = destination.internals.handleBounds!.target!.find(
      (handle) => handle.id === 'input:prompt',
    )!;
    const preview = renderPreview({
      ...previewProps(from),
      toNode: destination,
      toHandle,
      toX: 510,
      toY: 100,
    });
    expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      'M 220,80L 510,180',
    );
    expect(
      reactFlowMock.isValidConnection?.({
        source: source.id,
        sourceHandle: 'output:image',
        target: target.id,
        targetHandle: 'input:prompt',
      }),
    ).toBe(false);
  });

  it('旧无模式视频预览合法首个端口，松手仍先选择角色', async () => {
    const user = userEvent.setup();
    const video: AssetFlowNode = {
      ...target,
      type: 'video',
      data: { ...target.data, mediaType: 'video' },
    };
    const props = createProps({ nodes: [source, video], edgePathStyle: 'straight' });
    render(<WorkflowCanvas {...props} />);
    const from = measuredNode(source);
    measuredNode(video);
    const preview = renderPreview(previewProps(from));
    expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      'M 220,80L 400,180',
    );
    releaseOnBody(source, { x: 510, y: 180 });
    expect(props.onConnect).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('menuitem', { name: /^尾帧/ }));
    expect(props.onConnect).toHaveBeenCalledWith({
      source: source.id,
      sourceHandle: 'output:image',
      target: target.id,
      targetHandle: 'input:lastFrame',
    });
  });

  it('first_last_frame 视频主体连线按次序自动填入首帧与尾帧，不弹出角色菜单', () => {
    const video: AssetFlowNode = {
      ...target,
      type: 'video',
      data: { ...target.data, mediaType: 'video', videoMode: 'first_last_frame' },
    };
    const props = createProps({ nodes: [source, video], edgePathStyle: 'straight' });
    const canvas = render(<WorkflowCanvas {...props} />);
    measuredNode(source);
    measuredNode(video);
    releaseOnBody(source, { x: 510, y: 180 });
    expect(props.onConnect).toHaveBeenCalledWith({
      source: source.id,
      sourceHandle: 'output:image',
      target: target.id,
      targetHandle: 'input:firstFrame',
    });
    expect(screen.queryByRole('menu', { name: '选择图片在视频中的用途' })).not.toBeInTheDocument();

    const secondSource: AssetFlowNode = { ...source, id: 'source-2' };
    const nextProps = createProps({
      nodes: [source, secondSource, video],
      edges: [
        { id: 'first', source: source.id, target: video.id, targetHandle: 'input:firstFrame' },
      ],
      edgePathStyle: 'straight',
    });
    canvas.rerender(<WorkflowCanvas {...nextProps} />);
    measuredNode(secondSource);
    measuredNode(video);
    releaseOnBody(secondSource, { x: 510, y: 180 });
    expect(nextProps.onConnect).toHaveBeenCalledWith({
      source: secondSource.id,
      sourceHandle: 'output:image',
      target: target.id,
      targetHandle: 'input:lastFrame',
    });
  });

  it('库判无效的连接不吸附，松手不能转换为其它语义角色', () => {
    const text: AssetFlowNode = {
      ...source,
      type: 'text',
      data: { ...source.data, mediaType: 'text' },
    };
    const video: AssetFlowNode = {
      ...target,
      type: 'video',
      data: { ...target.data, mediaType: 'video', videoMode: 'text_to_video' },
    };
    const props = createProps({ nodes: [text, video], edgePathStyle: 'straight' });
    render(<WorkflowCanvas {...props} />);
    const from = measuredNode(text);
    const destination = measuredNode(video);
    const toHandle = destination.internals.handleBounds!.target!.find(
      (handle) => handle.id === 'visual:left',
    )!;
    const preview = renderPreview({
      ...previewProps(from, { x: 410, y: 180 }),
      toNode: destination,
      toHandle,
      connectionStatus: 'invalid',
      toX: 400,
      toY: 180,
    });
    expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      'M 220,80L 410,180',
    );
    const event = new MouseEvent('mouseup');
    act(() => {
      reactFlowMock.onConnectStart?.(event, {
        nodeId: text.id,
        handleId: 'output:text',
        handleType: 'source',
      });
      reactFlowMock.onConnectEnd?.(event, {
        isValid: false,
        toNode: destination,
        toHandle: { id: 'visual:left', nodeId: video.id, type: 'target' },
      });
    });
    expect(props.onConnect).not.toHaveBeenCalled();
  });

  it('首帧已有重复连线时预览自动切到尾帧', () => {
    const video: AssetFlowNode = {
      ...target,
      type: 'video',
      data: { ...target.data, mediaType: 'video', videoMode: 'first_last_frame' },
    };
    render(
      <WorkflowCanvas
        {...createProps({
          nodes: [source, video],
          edges: [
            { id: 'first', source: source.id, target: video.id, targetHandle: 'input:firstFrame' },
          ],
          edgePathStyle: 'straight',
        })}
      />,
    );
    const from = measuredNode(source);
    measuredNode(video);
    const preview = renderPreview(previewProps(from));
    expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      'M 220,80L 400,180',
    );
  });

  it('handle循环被库拒绝时，松手仍调用原校验以保留通知', () => {
    const props = createProps({
      nodes: [source, target],
      edges: [{ id: 'reverse', source: target.id, target: source.id }],
    });
    render(<WorkflowCanvas {...props} />);
    const event = new MouseEvent('mouseup');
    act(() => {
      reactFlowMock.onConnectStart?.(event, {
        nodeId: source.id,
        handleType: 'source',
        handleId: 'output:image',
      });
      reactFlowMock.onConnectEnd?.(event, {
        isValid: false,
        toHandle: { nodeId: target.id, id: 'input:content', type: 'target' },
      });
    });
    expect(props.onConnect).toHaveBeenCalledWith({
      source: source.id,
      sourceHandle: 'output:image',
      target: target.id,
      targetHandle: 'input:content',
    });
  });

  it('多角色视频的所有角色均循环时不吸附，松手仍将具体错误交回 App', () => {
    const video: AssetFlowNode = {
      ...target,
      type: 'video',
      data: { ...target.data, mediaType: 'video', videoMode: 'first_last_frame' },
    };
    const props = createProps({
      nodes: [source, video],
      edges: [{ id: 'reverse', source: video.id, target: source.id }],
      edgePathStyle: 'straight',
    });
    render(<WorkflowCanvas {...props} />);
    const from = measuredNode(source);
    measuredNode(video);
    const preview = renderPreview(previewProps(from));
    expect(preview.container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      'M 220,80L 510,180',
    );
    releaseOnBody(source, { x: 510, y: 180 });
    expect(props.onConnect).toHaveBeenCalledWith({
      source: source.id,
      sourceHandle: 'output:image',
      target: video.id,
      targetHandle: 'input:firstFrame',
    });
    expect(screen.queryByRole('menu', { name: '选择图片在视频中的用途' })).not.toBeInTheDocument();
  });

  it.each(['hidden', 'non-connectable'] as const)(
    '角色菜单打开后目标变为 %s，迟到选择不创建连线',
    async (reason) => {
      const user = userEvent.setup();
      const video: AssetFlowNode = {
        ...target,
        type: 'video',
        data: {
          ...target.data,
          mediaType: 'video',
        },
      };
      const props = createProps({ nodes: [source, video] });
      const canvas = render(<WorkflowCanvas {...props} />);
      measuredNode(source);
      measuredNode(video);
      releaseOnBody(source, { x: 510, y: 180 });
      await screen.findByRole('menuitem', { name: /^尾帧/ });
      canvas.rerender(
        <WorkflowCanvas
          {...props}
          nodes={[
            source,
            {
              ...video,
              hidden: reason === 'hidden',
              connectable: reason !== 'non-connectable',
            },
          ]}
        />,
      );
      await user.click(await screen.findByRole('menuitem', { name: /^尾帧/ }));
      expect(props.onConnect).not.toHaveBeenCalled();
    },
  );

  it('连接预览20帧不更新节点或store，父级位置更新保持预览和校验回调身份', () => {
    reactFlowMock.nodeProbe = DragRenderProbe;
    const props = createProps({ nodes: [source, target], edgePathStyle: 'straight' });
    const canvas = render(<WorkflowCanvas {...props} />);
    const from = measuredNode(source);
    measuredNode(target);
    const Preview = reactFlowMock.connectionLineComponent!;
    const isValid = reactFlowMock.isValidConnection;
    act(() => {
      reactFlowMock.onConnectStart?.(new MouseEvent('mousedown'), {
        nodeId: source.id,
        handleId: 'output:image',
        handleType: 'source',
      });
    });
    const preview = renderPreview(previewProps(from));
    dragNodeRender.mockClear();
    reactFlowMock.setState.mockClear();
    for (let index = 0; index < 20; index++) {
      preview.rerender(
        <svg>
          <Preview {...previewProps(from, { x: 430 + index, y: 180 })} />
        </svg>,
      );
    }
    expect(dragNodeRender).not.toHaveBeenCalled();
    expect(reactFlowMock.setState).not.toHaveBeenCalled();
    expect(props.onNodesChange).not.toHaveBeenCalled();
    canvas.rerender(
      <WorkflowCanvas {...props} nodes={[{ ...source, position: { x: 1, y: 0 } }, target]} />,
    );
    expect(reactFlowMock.connectionLineComponent).toBe(Preview);
    expect(reactFlowMock.isValidConnection).toBe(isValid);
  });

  it('已预览的可用端口在目标隐藏后失效，旧的库松手结果不建立连线', () => {
    const props = createProps({ nodes: [source, target] });
    const canvas = render(<WorkflowCanvas {...props} />);
    const destination = {
      source: source.id,
      sourceHandle: 'output:image',
      target: target.id,
      targetHandle: 'input:content',
    };
    act(() => {
      reactFlowMock.onConnectStart?.(new MouseEvent('mousedown'), {
        nodeId: source.id,
        handleId: destination.sourceHandle,
        handleType: 'source',
      });
    });
    expect(reactFlowMock.isValidConnection?.(destination)).toBe(true);

    canvas.rerender(<WorkflowCanvas {...props} nodes={[source, { ...target, hidden: true }]} />);
    act(() => {
      (reactFlowMock.storeProps.onConnect as WorkflowCanvasProps['onConnect'])(destination);
      reactFlowMock.onConnectEnd?.(new MouseEvent('mouseup'), {
        isValid: true,
        toHandle: { nodeId: target.id, id: destination.targetHandle, type: 'target' },
      });
    });
    expect(reactFlowMock.isValidConnection?.(destination)).toBe(false);
    expect(props.onConnect).not.toHaveBeenCalled();
  });

  it('视频端口松手时以最新连线复核循环，转交图错误且不打开角色菜单', () => {
    const video: AssetFlowNode = {
      ...target,
      type: 'video',
      data: { ...target.data, mediaType: 'video', videoMode: 'first_last_frame' },
    };
    const props = createProps({ nodes: [source, video] });
    const canvas = render(<WorkflowCanvas {...props} />);
    const destination = {
      source: source.id,
      sourceHandle: 'output:image',
      target: video.id,
      targetHandle: 'visual:left',
    };
    act(() => {
      reactFlowMock.onConnectStart?.(new MouseEvent('mousedown'), {
        nodeId: source.id,
        handleId: destination.sourceHandle,
        handleType: 'source',
      });
    });
    expect(reactFlowMock.isValidConnection?.(destination)).toBe(true);

    const edges = [{ id: 'reverse', source: video.id, target: source.id }];
    canvas.rerender(<WorkflowCanvas {...props} edges={edges} />);
    act(() => {
      (reactFlowMock.storeProps.onConnect as WorkflowCanvasProps['onConnect'])(destination);
      reactFlowMock.onConnectEnd?.(new MouseEvent('mouseup'), {
        isValid: true,
        toHandle: { nodeId: video.id, id: destination.targetHandle, type: 'target' },
      });
    });
    expect(props.onConnect).toHaveBeenCalledExactlyOnceWith({
      ...destination,
      targetHandle: 'input:firstFrame',
    });
    expect(screen.queryByRole('menu', { name: '选择图片在视频中的用途' })).not.toBeInTheDocument();
  });

  it('派生连线在纯位移帧复用，来源内容变化后更新', () => {
    const derived = {
      ...source,
      data: { ...source.data, derivedFromNodeId: target.id },
    };
    const props = createProps({ nodes: [target, derived] });
    const canvas = render(<WorkflowCanvas {...props} />);
    const displayedEdges = reactFlowMock.edges;
    expect(displayedEdges).toMatchObject([{ source: target.id, target: derived.id }]);

    const moved = { ...derived, position: { x: 25, y: 30 } };
    canvas.rerender(<WorkflowCanvas {...props} nodes={[target, moved]} />);
    expect(reactFlowMock.edges).toBe(displayedEdges);

    canvas.rerender(
      <WorkflowCanvas {...props} nodes={[target, { ...moved, data: source.data }]} />,
    );
    expect(reactFlowMock.edges).toHaveLength(0);
  });
});

describe('WorkflowCanvas multi-selection connection handles', () => {
  it('keeps node handles above XYFlow selection-drag overlay without intercepting empty-space drags', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/workspace/asset-node.css'), 'utf8');

    expect(css).toMatch(
      /\.canvas-area\.is-selection-mode \.react-flow__viewport\s*\{\s*z-index:\s*4;/,
    );
  });
});

describe('WorkflowCanvas connection drop create', () => {
  const sibling = { ...sourceNode, id: 'sibling' };
  const group = {
    id: 'g',
    name: '组 1',
    position: { x: 0, y: 0 },
    width: 820,
    height: 340,
    nodeIds: [sibling.id, sourceNode.id],
  };

  it('已成组时从任一成员拖到空白处新建图片，按画布顺序携带整组', async () => {
    const user = userEvent.setup();
    const props = createProps({ nodes: [sourceNode, sibling], groups: [group] });
    render(<WorkflowCanvas {...props} />);
    dropConnectionOnPane(sibling);
    await user.click(await screen.findByRole('menuitem', { name: '图生图' }));
    expect(props.onAddConnectedGenerateNode).toHaveBeenCalledWith(
      expect.objectContaining({
        existingNodeId: sibling.id,
        selectedSourceIds: [sourceNode.id, sibling.id],
        role: 'content',
      }),
    );
  });

  it('节点主体投放使用起拖时的多选，优先于起点所在组，忽略隐藏节点', () => {
    const other = { ...sourceNode, id: 'other', selected: true };
    const props = createProps({
      nodes: [
        { ...sourceNode, selected: true },
        sibling,
        other,
        { ...other, id: 'hidden', hidden: true },
        { ...generateNode, selected: false },
      ],
      groups: [group],
    });
    const view = render(<WorkflowCanvas {...props} />);
    const event = new MouseEvent('mouseup');
    reactFlowMock.onConnectStart?.(event, {
      nodeId: sourceNode.id,
      handleId: 'output:image',
      handleType: 'source',
    });
    view.rerender(
      <WorkflowCanvas
        {...props}
        nodes={props.nodes.map((node) => ({ ...node, selected: false }))}
      />,
    );
    reactFlowMock.onConnectEnd?.(event, { toNode: { id: generateNode.id } });
    expect(props.onConnect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        target: generateNode.id,
        selectedSourceIds: [sourceNode.id, other.id],
      }),
    );
  });

  it('组内起拖放到视频端口，选择角色后仍带上其他成员', async () => {
    const user = userEvent.setup();
    const video: AssetFlowNode = {
      ...generateNode,
      type: 'video',
      selected: false,
      data: { ...generateNode.data, mediaType: 'video' },
    };
    const props = createProps({ nodes: [sourceNode, sibling, video], groups: [group] });
    render(<WorkflowCanvas {...props} />);
    const event = new MouseEvent('mouseup');
    act(() => {
      reactFlowMock.onConnectStart?.(event, {
        nodeId: sibling.id,
        handleId: 'output:image',
        handleType: 'source',
      });
      (reactFlowMock.storeProps.onConnect as WorkflowCanvasProps['onConnect'])({
        source: sibling.id,
        sourceHandle: 'output:image',
        target: video.id,
        targetHandle: 'visual:left',
      });
      reactFlowMock.onConnectEnd?.(event, {
        toHandle: { nodeId: video.id, id: 'visual:left', type: 'target' },
        isValid: true,
      });
    });
    expect(props.onConnect).not.toHaveBeenCalled();
    await user.click(await screen.findByRole('menuitem', { name: /^尾帧/ }));
    expect(props.onConnect).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        targetHandle: 'input:lastFrame',
        selectedSourceIds: [sourceNode.id, sibling.id],
      }),
    );
  });

  function dropConnectionOnPane(
    node: AssetFlowNode,
    client = { x: 320, y: 210 },
    handleType: 'source' | 'target' = 'source',
    handleId?: string,
  ) {
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      writable: true,
      value: () => [],
    });
    const event = new MouseEvent('mouseup', {
      bubbles: true,
      clientX: client.x,
      clientY: client.y,
    });
    reactFlowMock.onConnectStart?.(event, {
      nodeId: node.id,
      handleId: handleId ?? `output:${node.data.mediaType}`,
      handleType,
    });
    reactFlowMock.onConnectEnd?.(event, { toHandle: null, toNode: null });
  }

  it('opens a create menu at the drop point when a line is released on empty canvas', async () => {
    const user = userEvent.setup();
    const props = createProps({ nodes: [generateNode] });
    render(<WorkflowCanvas {...props} />);

    dropConnectionOnPane(generateNode);
    fireEvent.click(screen.getByTestId('canvas-pane'));

    const menu = await screen.findByRole('menu', { name: '选择要创建的节点' });
    expectContextMenuAnchor(menu, { x: 320, y: 210 });
    expect(screen.getByRole('menuitem', { name: '图生图' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '全能参考' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '视频首帧' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '视频尾帧' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /文生视频/ })).not.toBeInTheDocument();
    expect(props.onConnect).not.toHaveBeenCalled();
    expect(props.onClearNodeSelection).not.toHaveBeenCalled();

    await user.click(screen.getByRole('menuitem', { name: '图生图' }));
    expect(props.onAddConnectedGenerateNode).toHaveBeenCalledWith({
      mediaType: 'image',
      position: { x: 220, y: 27 },
      existingNodeId: generateNode.id,
      handleType: 'source',
      handleId: 'output:image',
      role: 'content',
      label: '图生图',
    });
    expect(screen.queryByRole('menu', { name: '选择要创建的节点' })).not.toBeInTheDocument();
  });

  it.each([
    ['image', 'referenceImage'],
    ['text', 'prompt'],
    ['video', 'content'],
    ['audio', 'audioTrack'],
  ] as const)(
    'puts omni-reference first and keeps single-source shortcuts for a %s output drop',
    async (mediaType, role) => {
      const user = userEvent.setup();
      const source: AssetFlowNode = {
        ...sourceNode,
        type: mediaType,
        data: { ...sourceNode.data, label: `${mediaType} source`, mediaType },
      };
      const props = createProps({ nodes: [source] });
      render(<WorkflowCanvas {...props} />);

      dropConnectionOnPane(source, { x: 260, y: 180 });
      const menu = await screen.findByRole('menu', { name: '选择要创建的节点' });
      const videoItems = within(menu).getAllByRole('menuitem', { name: '全能参考' });
      expect(videoItems).toHaveLength(1);
      if (mediaType === 'image') {
        expect(within(menu).getByRole('menuitem', { name: '视频首帧' })).toBeInTheDocument();
        expect(within(menu).getByRole('menuitem', { name: '视频尾帧' })).toBeInTheDocument();
        expect(within(menu).queryByRole('menuitem', { name: /文生视频/ })).not.toBeInTheDocument();
      } else if (mediaType === 'text') {
        expect(within(menu).getByRole('menuitem', { name: '文生视频' })).toBeInTheDocument();
        expect(
          within(menu).queryByRole('menuitem', { name: /视频首帧|视频尾帧/ }),
        ).not.toBeInTheDocument();
      } else {
        expect(
          within(menu).queryByRole('menuitem', { name: /视频首帧|视频尾帧|文生视频/ }),
        ).not.toBeInTheDocument();
      }
      await user.click(videoItems[0]!);

      expect(props.onAddConnectedGenerateNode).toHaveBeenCalledWith({
        mediaType: 'video',
        position: { x: 160, y: -3 },
        existingNodeId: source.id,
        handleType: 'source',
        handleId: `output:${mediaType}`,
        role,
        label: '全能参考',
        videoMode: 'omni_reference',
      });
    },
  );

  it('从输入反向拖线新建的视频也使用全能参考，并保留目标输入角色', async () => {
    const user = userEvent.setup();
    const target: AssetFlowNode = {
      ...sourceNode,
      type: 'video',
      data: {
        ...sourceNode.data,
        mediaType: 'video',
        mode: 'generate',
        videoMode: 'omni_reference',
      },
    };
    const props = createProps({ nodes: [target] });
    render(<WorkflowCanvas {...props} />);

    dropConnectionOnPane(target, { x: 260, y: 180 }, 'target', 'input:content');
    const menu = await screen.findByRole('menu', { name: '选择要创建的节点' });
    const videoItems = within(menu).getAllByRole('menuitem', { name: '全能参考' });
    expect(videoItems).toHaveLength(1);
    await user.click(videoItems[0]!);

    expect(props.onAddConnectedGenerateNode).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaType: 'video',
        existingNodeId: target.id,
        handleType: 'target',
        handleId: 'input:content',
        role: 'content',
        label: '全能参考',
        videoMode: 'omni_reference',
      }),
    );
  });

  it('多选输出端拖线传递画布顺序的可见选区，并置顶唯一的多选全能参考', async () => {
    const user = userEvent.setup();
    const selectedImage: AssetFlowNode = {
      ...sourceNode,
      id: 'selected-image',
      selected: true,
    };
    const selectedText: AssetFlowNode = {
      ...sourceNode,
      id: 'selected-text',
      type: 'text',
      selected: true,
      data: { ...sourceNode.data, label: '文字来源', mediaType: 'text' },
    };
    const hiddenSelected: AssetFlowNode = {
      ...sourceNode,
      id: 'hidden-selected',
      selected: true,
      hidden: true,
    };
    const props = createProps({ nodes: [selectedImage, selectedText, hiddenSelected] });
    render(<WorkflowCanvas {...props} />);

    expect(reactFlowMock.storeProps).toMatchObject({
      nodesDraggable: true,
      nodesConnectable: true,
    });
    dropConnectionOnPane(selectedText);

    const menu = await screen.findByRole('menu', { name: '选择要创建的节点' });
    const videoMenuItems = within(menu).getAllByRole('menuitem', { name: /全能参考/ });
    expect(videoMenuItems).toHaveLength(1);
    expect(videoMenuItems[0]).toHaveAccessibleName('全能参考（2 个来源）');
    expect(menu.querySelector('[role="menuitem"]')).toBe(videoMenuItems[0]);

    await user.click(videoMenuItems[0]!);
    expect(props.onAddConnectedGenerateNode).toHaveBeenCalledWith({
      mediaType: 'video',
      position: { x: 220, y: 27 },
      existingNodeId: selectedText.id,
      handleType: 'source',
      handleId: 'output:text',
      selectedSourceIds: [selectedImage.id, selectedText.id],
      role: 'prompt',
      label: '全能参考（2 个来源）',
      videoMode: 'omni_reference',
    });
  });

  it('多选视频菜单不再展示首尾帧或文生视频等旧单来源入口', async () => {
    const firstImage: AssetFlowNode = { ...sourceNode, id: 'first-image', selected: true };
    const secondImage: AssetFlowNode = { ...sourceNode, id: 'second-image', selected: true };
    const props = createProps({ nodes: [firstImage, secondImage] });
    render(<WorkflowCanvas {...props} />);

    dropConnectionOnPane(firstImage);
    const menu = await screen.findByRole('menu', { name: '选择要创建的节点' });
    const videoItems = within(menu).getAllByRole('menuitem', { name: /全能参考/ });
    expect(videoItems).toHaveLength(1);
    expect(videoItems[0]).toHaveAccessibleName('全能参考（2 个来源）');
    expect(
      within(menu).queryByRole('menuitem', { name: /视频首帧|视频尾帧|文生视频/ }),
    ).not.toBeInTheDocument();
  });

  it('still connects when the line is released on another node body', () => {
    const props = createProps({ nodes: [generateNode, sourceNode] });
    render(<WorkflowCanvas {...props} />);
    const target = screen.getByTestId(`canvas-node-${sourceNode.id}`);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      writable: true,
      value: () => [target],
    });

    const event = new MouseEvent('mouseup', { bubbles: true, clientX: 140, clientY: 120 });
    reactFlowMock.onConnectStart?.(event, {
      nodeId: generateNode.id,
      handleId: 'output:image',
      handleType: 'source',
    });
    reactFlowMock.onConnectEnd?.(event, { toHandle: null, toNode: null });

    expect(props.onConnect).toHaveBeenCalledWith({
      source: generateNode.id,
      sourceHandle: 'output:image',
      target: sourceNode.id,
      targetHandle: null,
    });
    expect(screen.queryByRole('menu', { name: '选择要创建的节点' })).not.toBeInTheDocument();
  });
});

/** 节点探针保留包括视频复刻在内的真实 Context 订阅，隔离媒体解码和 jsdom 布局耗时。 */
const DragRenderProbe = memo(function DragRenderProbe({ node }: { node: AssetFlowNode }) {
  const select = useContext(NodeSelectionContext);
  const batch = useContext(GenerationBatchViewContext);
  const remove = useContext(NodeDeleteContext);
  const prompt = useContext(NodePromptContext);
  const recreateVideo = useContext(NodeVideoRecreationContext);
  dragNodeRender(node.id);
  return (
    <>
      <button
        onClick={() => select?.(node.data)}
        data-batch-count={batch.views.get(node.id)?.count}
        data-batch-expanded={String(batch.views.get(node.id)?.expanded)}
        data-batch-hidden={String(batch.views.get(node.id)?.hidden)}
        data-x={node.position.x}
        data-y={node.position.y}
      >
        {node.data.label}
      </button>
      {remove && <button onClick={() => remove(node.id)}>{'删除 ' + node.data.label}</button>}
      {prompt && <button onClick={() => prompt(node.id)}>{'提示词 ' + node.data.label}</button>}
      {recreateVideo && (
        <button onClick={() => recreateVideo(node.id)}>{'复刻 ' + node.data.label}</button>
      )}
    </>
  );
});

/** 每次节点内容提交的计数器；测试不触发项目保存或真实生成。 */
const dragNodeRender = vi.fn();
const runControlProbeRender = vi.fn();
const recoverProbeRender = vi.fn();

/** 真实订阅恢复 Context，验证拖动帧不会把未变化节点重新广播。 */
const RecoveryProbe = memo(function RecoveryProbe({ node }: { node: AssetFlowNode }) {
  const recover = useContext(NodeRecoverContext);
  recoverProbeRender(node.id, recover);
  return (
    <button type="button" onClick={() => void recover?.(node.id)}>
      {'获取 ' + node.data.label}
    </button>
  );
});

/** 订阅单节点停止状态，验证外部存储更新不会广播到其它节点。 */
const RunControlProbe = memo(function RunControlProbe({
  id,
  data,
}: {
  id: string;
  data: AssetFlowNode['data'];
}) {
  const store = useContext(NodeRunControlStoreContext);
  const stop = useContext(NodeStopContext);
  const runControl = useNodeRunControl(store, id);
  runControlProbeRender(id, runControl, store, stop);
  return (
    <button type="button" onClick={() => stop?.(id)}>
      {'停止 ' + data.label}
    </button>
  );
});

describe('WorkflowCanvas 拖动性能', () => {
  it('恢复 Context 由真实节点订阅，拖动只重渲染变化节点并传递节点 ID', () => {
    reactFlowMock.nodeProbe = RecoveryProbe;
    const onRecoverNode = vi.fn();
    const props = createProps({
      nodes: [generateNode, sourceNode],
      onRecoverNode,
    });
    const view = render(<WorkflowCanvas {...props} />);
    recoverProbeRender.mockClear();

    for (let frame = 1; frame <= 10; frame += 1) {
      view.rerender(
        <WorkflowCanvas
          {...props}
          nodes={[
            {
              ...generateNode,
              position: { x: frame * 10, y: frame * 5 },
              dragging: true,
            },
            sourceNode,
          ]}
        />,
      );
    }

    expect(recoverProbeRender.mock.calls.filter(([id]) => id === generateNode.id)).toHaveLength(10);
    expect(recoverProbeRender.mock.calls.filter(([id]) => id === sourceNode.id)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '获取 图片来源节点' }));
    expect(onRecoverNode).toHaveBeenCalledExactlyOnceWith(sourceNode.id);
  });

  it('坐标变化保持 onStopNode 和 nodeRunControlStore 引用稳定，状态只更新目标节点', () => {
    reactFlowMock.nodeProbe = RunControlProbe;
    const nodeRunControlStore = createNodeRunControlStore();
    const onStopNode = vi.fn();
    const nodes = [
      generateNode,
      { ...sourceNode, id: 'node-unrelated', data: { ...sourceNode.data, label: '未运行节点' } },
    ];
    const props = createProps({ nodes, nodeRunControlStore, onStopNode });
    const view = render(<WorkflowCanvas {...props} />);
    runControlProbeRender.mockClear();

    for (let frame = 1; frame <= 12; frame += 1) {
      view.rerender(
        <WorkflowCanvas
          {...props}
          nodes={[
            {
              ...generateNode,
              position: { x: frame * 10, y: frame * 5 },
              dragging: true,
            },
            nodes[1],
          ]}
        />,
      );
    }
    const coordinateCalls = runControlProbeRender.mock.calls.filter(
      ([id]) => id === generateNode.id,
    );
    expect(coordinateCalls).toHaveLength(12);
    for (const [, , observedStore, observedStop] of coordinateCalls) {
      expect(observedStore).toBe(nodeRunControlStore);
      expect(observedStop).toBe(onStopNode);
    }
    expect(runControlProbeRender.mock.calls.filter(([id]) => id === 'node-unrelated')).toHaveLength(
      0,
    );
    fireEvent.click(screen.getByRole('button', { name: '停止 图片生成节点' }));
    expect(onStopNode).toHaveBeenCalledExactlyOnceWith(generateNode.id);

    runControlProbeRender.mockClear();
    act(() => nodeRunControlStore.set(generateNode.id, { stoppable: true, stopRequested: false }));
    expect(runControlProbeRender).toHaveBeenCalledTimes(1);
    expect(runControlProbeRender).toHaveBeenLastCalledWith(
      generateNode.id,
      expect.objectContaining({ stoppable: true, stopRequested: false }),
      nodeRunControlStore,
      onStopNode,
    );
    expect(runControlProbeRender.mock.calls.filter(([id]) => id === 'node-unrelated')).toHaveLength(
      0,
    );
  });

  it('位置帧不更换 store 配置和事件引用，稳定入口仍读取最新节点变化回调', () => {
    reactFlowMock.nodeProbe = DragRenderProbe;
    const props = createProps({
      nodes: [generateNode],
      onNodeDrag: vi.fn(),
      onNodeDragStop: vi.fn(),
    });
    const view = render(<WorkflowCanvas {...props} />);
    const initial = reactFlowMock.storeProps;
    for (let frame = 1; frame <= 20; frame++) {
      view.rerender(
        <WorkflowCanvas
          {...props}
          nodes={[
            {
              ...generateNode,
              position: { x: frame * 10, y: 20 },
              dragging: true,
            },
          ]}
        />,
      );
      for (const key of Object.keys(initial))
        expect(reactFlowMock.storeProps[key], key).toBe(initial[key]);
    }
    const replacement = vi.fn();
    view.rerender(<WorkflowCanvas {...props} onNodesChange={replacement} />);
    expect(reactFlowMock.onNodesChange).toBe(initial.onNodesChange);
    const changes = [
      { id: generateNode.id, type: 'position' as const, position: { x: 50, y: 70 } },
    ];
    act(() => reactFlowMock.onNodesChange!(changes));
    expect(replacement).toHaveBeenCalledWith(changes);
    expect(props.onNodesChange).not.toHaveBeenCalled();
  });
  it('参数表单仍响应内容、上游资源、连线、目录和忙碌状态，并使用替换后的回调', () => {
    reactFlowMock.nodeProbe = DragRenderProbe;
    const node = { ...generateNode, data: { ...generateNode.data, prompt: 'Draw a boat.' } };
    let props = createProps({ nodes: [node, sourceNode], selectedNode: node });
    const view = render(<WorkflowCanvas {...props} />);
    const currentEditor = () =>
      quickEditorRender.mock.lastCall![0] as import('./NodeQuickEditor').NodeQuickEditorProps;
    quickEditorRender.mockClear();
    props = { ...props, busyNodeIds: new Set() };
    view.rerender(<WorkflowCanvas {...props} />);
    expect(quickEditorRender).not.toHaveBeenCalled();
    const changed = { ...node, data: { ...node.data, prompt: 'Draw a red boat.' } };
    props = { ...props, nodes: [changed, sourceNode], selectedNode: changed };
    view.rerender(<WorkflowCanvas {...props} />);
    expect(currentEditor().node.data.prompt).toBe('Draw a red boat.');
    const input = {
      ...sourceNode,
      data: {
        ...sourceNode.data,
        label: '新来源',
        assetId: 'upstream',
        contentUrl: '/v1/assets/upstream/content',
      },
    };
    props = {
      ...props,
      nodes: [changed, input],
      edges: [
        {
          id: 'edge',
          source: input.id,
          target: changed.id,
          sourceHandle: 'output:image',
          targetHandle: 'input:reference',
        },
      ],
    };
    view.rerender(<WorkflowCanvas {...props} />);
    expect(currentEditor().connectedAssets?.[0]?.name).toBe('新来源');
    expect(currentEditor().hasConnectedInput).toBe(true);
    props = { ...props, busyNodeIds: new Set([changed.id]) };
    view.rerender(<WorkflowCanvas {...props} />);
    expect(currentEditor().busy).toBe(true);
    const replacement = vi.fn();
    props = {
      ...props,
      busyNodeIds: new Set(),
      onPromptChange: replacement,
      assets: [
        {
          id: 'catalog',
          contentUrl: '/v1/assets/catalog/content',
          name: '目录资源',
          mediaType: 'text',
          mimeType: 'text/plain',
          status: 'ready',
          sizeBytes: 1,
          tags: [],
        },
      ],
    };
    view.rerender(<WorkflowCanvas {...props} />);
    expect(currentEditor().busy).toBe(false);
    expect(currentEditor().assets?.[0]?.name).toBe('目录资源');
    currentEditor().onPromptChange?.('更新');
    expect(replacement).toHaveBeenLastCalledWith('更新', changed.id);
    const removed = vi.fn();
    props = { ...props, onResourceRemove: removed };
    view.rerender(<WorkflowCanvas {...props} />);
    const unlinkedDocument = {
      version: 1 as const,
      blocks: [{ type: 'text' as const, text: '保留引用文字' }],
    };
    currentEditor().onResourceRemove?.({ assetId: 'upstream' }, unlinkedDocument);
    expect(removed).toHaveBeenLastCalledWith({ assetId: 'upstream' }, unlinkedDocument, changed.id);
    props = { ...props, nodes: [input], selectedNode: null };
    view.rerender(<WorkflowCanvas {...props} />);
    expect(document.querySelector('.quick-editor-overlay')).not.toBeInTheDocument();
  });

  it('参数编辑器在 30 次位置更新中不重渲染，松手生成时仍读取最新坐标', () => {
    reactFlowMock.nodeProbe = DragRenderProbe;
    let node = { ...generateNode, data: { ...generateNode.data, prompt: 'Draw a boat.' } };
    const props = createProps({ nodes: [node, sourceNode], selectedNode: node });
    const view = render(<WorkflowCanvas {...props} />);
    quickEditorRender.mockClear();
    for (let step = 1; step <= 30; step++) {
      node = { ...node, position: { x: step * 5, y: step * 3 }, dragging: true };
      view.rerender(<WorkflowCanvas {...props} nodes={[node, sourceNode]} selectedNode={node} />);
    }
    expect(quickEditorRender).toHaveBeenCalledTimes(0);
    node = { ...node, dragging: false };
    view.rerender(<WorkflowCanvas {...props} nodes={[node, sourceNode]} selectedNode={node} />);
    expect(quickEditorRender).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /^生成$/ })).toBeNull();
    // 再次点击节点聚焦后重新打开编辑器，生成时读取拖动后的最新坐标。
    fireEvent.click(screen.getByRole('button', { name: node.data.label }));
    fireEvent.click(screen.getByRole('button', { name: /^生成$/ }));
    expect(props.onRunNode).toHaveBeenLastCalledWith(node, 'sameNode');
  });

  it('48 节点连续 12 次位置更新的节点渲染计数，并使用最新选择回调和坐标', () => {
    reactFlowMock.nodeProbe = DragRenderProbe;
    let nodes = Array.from({ length: 48 }, (_, index) => ({
      ...sourceNode,
      id: 'drag-' + index,
      position: { x: index * 100, y: 0 },
      data: { ...sourceNode.data, label: '拖动节点 ' + index },
    }));
    const recreateVideo = vi.fn();
    const props = createProps({ nodes, onRecreateVideo: recreateVideo });
    const selected = vi.fn();
    const deleted = vi.fn();
    const prompted = vi.fn();
    const view = render(<WorkflowCanvas {...props} onOpenRequestPrompt={() => {}} />);
    dragNodeRender.mockClear();
    for (let step = 1; step <= 12; step++) {
      nodes = nodes.map((node, index) =>
        index === 0 ? { ...node, position: { x: step * 10, y: step * 5 }, dragging: true } : node,
      );
      view.rerender(
        <WorkflowCanvas
          {...props}
          nodes={nodes}
          onNodeSelect={(node) => selected(step, node)}
          onDeleteNode={(id) => deleted(step, id)}
          onOpenRequestPrompt={(id) => prompted(step, id)}
        />,
      );
    }
    expect(dragNodeRender).toHaveBeenCalledTimes(12);
    expect(dragNodeRender.mock.calls.filter(([id]) => id !== 'drag-0')).toHaveLength(0);
    expect(recreateVideo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '复刻 拖动节点 1' }));
    expect(recreateVideo).toHaveBeenCalledExactlyOnceWith('drag-1');
    fireEvent.click(screen.getByRole('button', { name: '拖动节点 0' }));
    expect(selected).toHaveBeenCalledWith(12, nodes[0]);
    fireEvent.click(screen.getByRole('button', { name: '删除 拖动节点 0' }));
    fireEvent.click(screen.getByRole('button', { name: '提示词 拖动节点 0' }));
    expect(deleted).toHaveBeenCalledWith(12, 'drag-0');
    expect(prompted).toHaveBeenCalledWith(12, 'drag-0');
    expect(props.onDeleteNode).not.toHaveBeenCalled();
    view.rerender(
      <WorkflowCanvas
        {...props}
        nodes={nodes}
        onDeleteNode={undefined}
        onOpenRequestPrompt={undefined}
      />,
    );
    expect(screen.queryByRole('button', { name: '删除 拖动节点 0' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提示词 拖动节点 0' })).not.toBeInTheDocument();
    expect(props.onNodeSelect).not.toHaveBeenCalled();
    expect(props.onNodesChange).not.toHaveBeenCalled();
  });

  it('批次拖动保留最新真实坐标，展开和成员移除仍发布显示状态', () => {
    reactFlowMock.nodeProbe = DragRenderProbe;
    let nodes: AssetFlowNode[] = [0, 1].map((index) => ({
      ...sourceNode,
      id: 'batch-' + index,
      position: { x: 100 + index * 300, y: 100 },
      data: {
        ...sourceNode.data,
        label: '批次节点 ' + index,
        generationBatch: { id: 'batch', rootNodeId: 'batch-0', index },
      },
    }));
    nodes.push({ ...sourceNode, id: 'unrelated' });
    const props = createProps({ nodes });
    const view = render(<WorkflowCanvas {...props} />);
    dragNodeRender.mockClear();
    nodes = nodes.map((node, index) =>
      index < 2 ? { ...node, position: { x: node.position.x + 20, y: 110 }, dragging: true } : node,
    );
    view.rerender(<WorkflowCanvas {...props} nodes={nodes} />);
    expect(dragNodeRender.mock.calls.filter(([id]) => id === 'unrelated')).toHaveLength(0);
    expect(screen.getByRole('button', { name: '批次节点 1' })).toHaveAttribute('data-x', '130');
    reactFlowMock.onNodesChange?.([
      { id: 'batch-0', type: 'position', position: { x: 150, y: 140 }, dragging: false },
      { id: 'batch-1', type: 'select', selected: true },
    ]);
    expect(props.onNodesChange).toHaveBeenLastCalledWith([
      { id: 'batch-0', type: 'position', position: { x: 150, y: 140 }, dragging: false },
      { id: 'batch-1', type: 'position', position: { x: 450, y: 140 }, dragging: false },
    ]);
    nodes = nodes.map((node, index) =>
      index === 0 ? { ...node, data: { ...node.data, generationBatchExpanded: true } } : node,
    );
    view.rerender(<WorkflowCanvas {...props} nodes={nodes} />);
    expect(screen.getByRole('button', { name: '批次节点 1' })).toHaveAttribute(
      'data-batch-expanded',
      'true',
    );
    expect(screen.getByRole('button', { name: '批次节点 1' })).toHaveAttribute(
      'data-batch-hidden',
      'false',
    );
    expect(screen.getByRole('button', { name: '批次节点 1' })).toHaveAttribute('data-x', '420');
    const independentMove = [
      { id: 'batch-1', type: 'position' as const, position: { x: 500, y: 200 } },
    ];
    reactFlowMock.onNodesChange?.(independentMove);
    expect(props.onNodesChange).toHaveBeenLastCalledWith(independentMove);
    view.rerender(
      <WorkflowCanvas {...props} nodes={nodes.filter((node) => node.id !== 'batch-1')} />,
    );
    expect(screen.getByRole('button', { name: '批次节点 0' })).not.toHaveAttribute(
      'data-batch-count',
    );
  });
});

describe('WorkflowCanvas 拖动时关闭编辑器', () => {
  it.each(['单节点', '多选', '多成员共享状态'])(
    '%s拖动时立即关闭提示词输入框，松手不再自动弹出，再次点击节点聚焦才重新打开',
    (mode) => {
      reactFlowMock.nodeProbe = DragRenderProbe;
      let nodes: AssetFlowNode[] = [generateNode, { ...sourceNode, selected: mode === '多选' }];
      const props = createProps({
        nodes,
        // 选中快照不携带 dragging，不能用它判断实时拖动态。
        selectedNode: generateNode,
      });
      const view = render(<WorkflowCanvas {...props} />);
      expect(screen.getByRole('region', { name: '图片生成节点生成设置' })).toBeInTheDocument();
      quickEditorRender.mockClear();

      for (let frame = 1; frame <= 12; frame++) {
        nodes = nodes.map((node, index) =>
          index === 0 || mode !== '单节点'
            ? { ...node, position: { x: frame * 10 + index * 40, y: frame * 5 }, dragging: true }
            : node,
        );
        view.rerender(<WorkflowCanvas {...props} nodes={nodes} />);
        expect(screen.queryByRole('region', { name: '图片生成节点生成设置' })).toBeNull();
        expect(screen.queryByRole('button', { name: /^生成$/ })).toBeNull();
        expect(document.querySelector('.quick-editor-overlay')).toBeNull();
        expect(quickEditorRender).not.toHaveBeenCalled();
      }

      if (mode !== '单节点') {
        nodes = nodes.map((node, index) => (index === 0 ? { ...node, dragging: false } : node));
        view.rerender(<WorkflowCanvas {...props} nodes={nodes} />);
        expect(screen.queryByRole('region', { name: '图片生成节点生成设置' })).toBeNull();
      }

      // 全部松手后，提示词输入框仍保持关闭，绝不自动弹出。
      nodes = nodes.map((node) => ({ ...node, dragging: false }));
      view.rerender(<WorkflowCanvas {...props} nodes={nodes} />);
      expect(props.selectedNode).not.toHaveProperty('dragging');
      expect(screen.queryByRole('region', { name: '图片生成节点生成设置' })).toBeNull();
      expect(document.querySelector('.quick-editor-overlay')).toBeNull();
      expect(quickEditorRender).not.toHaveBeenCalled();

      // 再次点击节点聚焦后才重新打开提示词输入框。
      fireEvent.click(screen.getByRole('button', { name: generateNode.data.label }));
      expect(screen.getByRole('region', { name: '图片生成节点生成设置' })).toBeVisible();
      expect(props.onResizeNode).not.toHaveBeenCalled();
      expect(props.onNodesChange).not.toHaveBeenCalled();
      expect(props.onRunNode).not.toHaveBeenCalled();
      expect(props.onAddGenerateNode).not.toHaveBeenCalled();
    },
  );

  it('拖动关闭时断开几何观察并取消待测量帧，再次点击打开后按最新位置测量', async () => {
    vi.useFakeTimers();
    reactFlowMock.nodeProbe = () => null;
    const resizeObserve = vi.spyOn(ResizeObserver.prototype, 'observe');
    const resizeDisconnect = vi.spyOn(ResizeObserver.prototype, 'disconnect');
    const mutationObserve = vi.spyOn(MutationObserver.prototype, 'observe');
    const mutationDisconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    const props = createProps({ nodes: [generateNode] });
    const view = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const canvasNode = screen.getByTestId('canvas-node-' + generateNode.id);
    const viewport = canvasNode.closest<HTMLElement>('.react-flow__viewport')!;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(0, 80, 1024, 680));
    let nodeRect = createMockRect(380, 150, 180, 80);
    const nodeBounds = vi
      .spyOn(canvasNode, 'getBoundingClientRect')
      .mockImplementation(() => nodeRect);
    view.rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    const editor = screen.getByRole('region', { name: '图片生成节点生成设置' });
    const overlay = editor.closest<HTMLDivElement>('.quick-editor-overlay')!;
    const resizeIndex = resizeObserve.mock.calls.findIndex(([target]) => target === overlay);
    const mutationIndex = mutationObserve.mock.calls.findIndex(([target]) => target === editor);
    expect(resizeIndex).toBeGreaterThanOrEqual(0);
    expect(mutationIndex).toBeGreaterThanOrEqual(0);
    const overlayResizeObserver = resizeObserve.mock.contexts[resizeIndex];
    const overlayMutationObserver = mutationObserve.mock.contexts[mutationIndex];
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    nodeBounds.mockClear();
    resizeObserve.mockClear();
    mutationObserve.mockClear();
    quickEditorRender.mockClear();

    // 先排队一帧但不执行，进入拖动立即关闭编辑器并清理观察器。
    fireEvent.scroll(window);
    let node = { ...generateNode, dragging: true };
    view.rerender(<WorkflowCanvas {...props} nodes={[node]} selectedNode={generateNode} />);
    expect(resizeDisconnect.mock.contexts).toContain(overlayResizeObserver);
    expect(mutationDisconnect.mock.contexts).toContain(overlayMutationObserver);
    for (let frame = 1; frame <= 3; frame++) {
      nodeRect = createMockRect(380 + frame * 10, 150 + frame * 10, 180, 80);
      node = { ...node, position: { x: frame * 10, y: frame * 10 } };
      view.rerender(<WorkflowCanvas {...props} nodes={[node]} selectedNode={generateNode} />);
      await act(async () => {
        canvasNode.style.transform = 'translate(' + frame * 10 + 'px, ' + frame * 10 + 'px)';
        viewport.style.transform = 'translateX(' + frame + 'px)';
        fireEvent.resize(window);
        fireEvent.scroll(window);
      });
      await act(async () => {
        vi.advanceTimersByTime(16);
      });
    }
    expect(nodeBounds).not.toHaveBeenCalled();

    // 松手后依然不弹出编辑器，也不会触发测量。
    node = { ...node, dragging: false };
    view.rerender(<WorkflowCanvas {...props} nodes={[node]} selectedNode={generateNode} />);
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    expect(screen.queryByRole('region', { name: '图片生成节点生成设置' })).toBeNull();
    expect(nodeBounds).not.toHaveBeenCalled();

    // 再次点击节点聚焦后重新打开并按最新位置测量。
    fireEvent.click(canvasNode);
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    const reopenedEditor = screen.getByRole('region', { name: '图片生成节点生成设置' });
    const reopenedOverlay = reopenedEditor.closest<HTMLDivElement>('.quick-editor-overlay')!;
    expect(nodeBounds).toHaveBeenCalled();
    expect(reopenedOverlay).toHaveStyle({ top: '276px', left: '215px' });

    nodeBounds.mockClear();
    await act(async () => {
      nodeRect = createMockRect(420, 190, 180, 80);
      canvasNode.style.transform = 'translate(40px, 40px)';
      viewport.style.transform = 'translateX(4px)';
      fireEvent.resize(window);
      fireEvent.scroll(window);
    });
    await act(async () => {
      vi.advanceTimersByTime(16);
    });
    expect(nodeBounds).toHaveBeenCalledTimes(1);
    expect(reopenedOverlay).toHaveStyle({ top: '286px', left: '225px' });
    expect(quickEditorRender).toHaveBeenCalledTimes(1);
    expect(props.onResizeNode).not.toHaveBeenCalled();
    expect(props.onRunNode).not.toHaveBeenCalled();
  });
});

describe('WorkflowCanvas 拖动时暂隐连线', () => {
  it('持续拖动复用隐藏边，松手恢复原边，不发布删除或新增事件', () => {
    const nodes = [sourceNode, { ...sourceNode, id: 'target' }, { ...sourceNode, id: 'other' }];
    const edge = { id: 'drag-edge', source: sourceNode.id, target: 'target' };
    const unrelated = { id: 'other-edge', source: 'target', target: 'other' };
    const props = createProps({ nodes, edges: [edge, unrelated] });
    const view = render(<WorkflowCanvas {...props} />);
    expect(reactFlowMock.edges[0]).toBe(edge);
    view.rerender(
      <WorkflowCanvas
        {...props}
        nodes={nodes.map((node, index) => (index === 0 ? { ...node, dragging: true } : node))}
      />,
    );
    expect(screen.getByRole('region', { name: '工作流画布' })).toHaveClass('is-node-dragging');
    const hiddenEdges = reactFlowMock.edges;
    const hidden = hiddenEdges[0];
    expect(hidden).toEqual({ ...edge, hidden: true });
    expect(reactFlowMock.edges[1]).toBe(unrelated);
    for (let step = 1; step <= 20; step++) {
      view.rerender(
        <WorkflowCanvas
          {...props}
          nodes={nodes.map((node, index) =>
            index === 0 ? { ...node, dragging: true, position: { x: step * 10, y: 0 } } : node,
          )}
        />,
      );
      expect(reactFlowMock.edges).toBe(hiddenEdges);
      expect(reactFlowMock.edges[0]).toBe(hidden);
    }
    view.rerender(
      <WorkflowCanvas {...props} nodes={nodes.map((node) => ({ ...node, dragging: false }))} />,
    );
    expect(reactFlowMock.edges[0]).toBe(edge);
    expect(reactFlowMock.edges[1]).toBe(unrelated);
    expect(screen.getByRole('region', { name: '工作流画布' })).not.toHaveClass('is-node-dragging');
    expect(props.onNodesChange).not.toHaveBeenCalled();
    expect(props.onEdgesChange).not.toHaveBeenCalled();
    expect(props.onConnect).not.toHaveBeenCalled();
  });

  it('多选拖动与中途连线更新读取最新数据，结束不恢复已删除边', () => {
    const nodes = [sourceNode, { ...sourceNode, id: 'second' }, { ...sourceNode, id: 'target' }];
    const edges = [
      { id: 'first', source: sourceNode.id, target: 'target' },
      { id: 'second', source: 'second', target: 'target' },
    ];
    const props = createProps({ nodes, edges });
    const view = render(
      <WorkflowCanvas
        {...props}
        nodes={nodes.map((node) => ({ ...node, dragging: node.id !== 'target' }))}
      />,
    );
    expect(reactFlowMock.edges.every((edge) => edge.hidden)).toBe(true);
    const latestEdges = [{ ...edges[1]!, selected: true }];
    view.rerender(
      <WorkflowCanvas
        {...props}
        edges={latestEdges}
        nodes={nodes.map((node) => ({ ...node, dragging: node.id === 'second' }))}
      />,
    );
    expect(reactFlowMock.edges).toEqual([{ ...latestEdges[0], hidden: true }]);
    view.rerender(<WorkflowCanvas {...props} edges={latestEdges} />);
    expect(reactFlowMock.edges).toEqual(latestEdges);
    expect(reactFlowMock.edges[0]).toBe(latestEdges[0]);
    expect(props.onEdgesChange).not.toHaveBeenCalled();
  });

  it('批次收起时的隐藏状态不会被松手恢复覆盖', () => {
    const nodes = [0, 1].map((index) => ({
      ...sourceNode,
      id: 'batch-' + index,
      data: { ...sourceNode.data, generationBatch: { id: 'batch', rootNodeId: 'batch-0', index } },
    }));
    nodes.push({ ...sourceNode, id: 'target' } as (typeof nodes)[number]);
    const edges = [
      { id: 'root-edge', source: 'batch-0', target: 'target' },
      { id: 'child-edge', source: 'batch-1', target: 'target' },
    ];
    const props = createProps({ nodes, edges });
    const view = render(
      <WorkflowCanvas
        {...props}
        nodes={nodes.map((node) => ({ ...node, dragging: node.id !== 'target' }))}
      />,
    );
    expect(reactFlowMock.edges.every((edge) => edge.hidden)).toBe(true);
    view.rerender(<WorkflowCanvas {...props} />);
    expect(reactFlowMock.edges[0]).toBe(edges[0]);
    expect(reactFlowMock.edges[1]).toEqual({ ...edges[1], hidden: true });
    expect(edges.some((edge) => 'hidden' in edge)).toBe(false);
  });
});

/** 覆盖真实节点捕获回调与画布冒泡回调，不改编辑器和工具栏测试。 */
describe('WorkflowCanvas 选区资源入口', () => {
  it('默认左键平移，按一次 Tab 锁存框选，再按取消且忽略自动重复', () => {
    render(<WorkflowCanvas {...createProps()} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    expect(reactFlowMock.storeProps).toMatchObject({
      selectionOnDrag: false,
      selectionKeyCode: null,
      panOnDrag: [0, 1],
      multiSelectionKeyCode: ['Control', 'Meta', 'Shift'],
    });
    expect(fireEvent.keyDown(canvas, { key: 'Tab', code: 'Tab' })).toBe(false);
    expect(fireEvent.keyDown(canvas, { key: 'Tab', repeat: true })).toBe(false);
    expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: true, panOnDrag: [1] });
    fireEvent.keyUp(window, { key: 'Tab', code: 'Tab' });
    expect(canvas).toHaveClass('is-tab-selecting', 'is-selection-mode');
    expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: true, panOnDrag: [1] });
    expect(fireEvent.keyDown(canvas, { key: 'Tab', code: 'Tab' })).toBe(false);
    expect(fireEvent.keyDown(canvas, { key: 'Tab', repeat: true })).toBe(false);
    fireEvent.keyUp(window, { key: 'Tab', code: 'Tab' });
    expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: false, panOnDrag: [0, 1] });
    expect(canvas).not.toHaveClass('is-tab-selecting', 'is-selection-mode');
  });

  it('松开 Tab 后等待框选时仍禁止节点悬浮操作卡片，不改变节点尺寸', () => {
    const props = createProps({ nodes: [sourceNode] });
    render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const node = screen
      .getByTestId('canvas-node-' + sourceNode.id)
      .querySelector('.flow-asset-node')!;
    fireEvent.keyDown(canvas, { key: 'Tab' });
    fireEvent.keyUp(window, { key: 'Tab' });
    fireEvent.pointerMove(node, { clientX: 400, clientY: 250 });
    fireEvent.mouseEnter(node);
    expect(node).toHaveAttribute('data-selection-mode', 'true');
    expect(
      within(node as HTMLElement).queryByRole('group', {
        name: '节点操作：' + sourceNode.data.label,
      }),
    ).not.toBeInTheDocument();
    expect(props.onResizeNode).not.toHaveBeenCalled();
    expect(props.onNodeSelect).not.toHaveBeenCalled();
  });

  it('输入、按钮、菜单及带修饰键的 Tab 保留原生焦点导航', async () => {
    render(
      <WorkflowCanvas {...createProps({ nodes: [generateNode], selectedNode: generateNode })} />,
    );
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    for (const target of [
      screen.getByLabelText('提示词'),
      screen.getByRole('button', { name: '新建图片生成节点' }),
    ]) {
      expect(fireEvent.keyDown(target, { key: 'Tab', code: 'Tab' })).toBe(true);
      expect(canvas).not.toHaveClass('is-tab-selecting');
    }
    for (const modifier of ['shiftKey', 'ctrlKey', 'metaKey', 'altKey', 'isComposing'])
      expect(fireEvent.keyDown(canvas, { key: 'Tab', [modifier]: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'Tab' })).toBe(true);
    fireEvent.doubleClick(screen.getByTestId('canvas-pane'));
    const menu = await screen.findByRole('menu');
    expect(fireEvent.keyDown(menu, { key: 'Tab' })).toBe(true);
    expect(canvas).not.toHaveClass('is-tab-selecting');
  });

  it.each(['先松键再拖动', '拖动中再次按 Tab', '松鼠标时仍按住 Tab'])(
    '%s：一次框选松手即退出模式并弹出四项引用创建菜单',
    async (sequence) => {
      const nodes = [sourceNode, generateNode].map((node) => ({ ...node, selected: true }));
      const props = createProps({ nodes, onAddSelectionGenerateNode: vi.fn() });
      render(<WorkflowCanvas {...props} />);
      const canvas = screen.getByRole('region', { name: '工作流画布' });
      const pane = screen.getByTestId('canvas-pane');
      fireEvent.keyDown(canvas, { key: 'Tab' });
      if (sequence !== '松鼠标时仍按住 Tab') fireEvent.keyUp(window, { key: 'Tab' });
      // jsdom 没有原生 PointerEvent，测试保留指针事件需要的按钮和坐标语义。
      fireEvent(pane, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      if (sequence === '拖动中再次按 Tab') {
        expect(fireEvent.keyDown(canvas, { key: 'Tab' })).toBe(false);
        fireEvent.keyUp(window, { key: 'Tab' });
      }
      expect(canvas).toHaveClass('is-tab-selecting');
      const end = reactFlowMock.storeProps.onSelectionEnd as React.MouseEventHandler;
      act(() => end({ clientX: 720, clientY: 410 } as React.MouseEvent));
      fireEvent(pane, new MouseEvent('pointerup', { bubbles: true, button: 0 }));
      expect(await screen.findByRole('menu', { name: '引用选中节点新建' })).toBeInTheDocument();
      expect(canvas).not.toHaveClass('is-tab-selecting');
      expect(canvas).toHaveClass('is-selection-mode');
      expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: false, panOnDrag: [0, 1] });
      fireEvent.keyUp(window, { key: 'Tab' });
      expect(screen.getAllByRole('menuitem')).toHaveLength(4);
      for (const label of ['文字', '图片', '音频', '视频'])
        expect(
          screen.getByRole('menuitem', { name: '引用选区新建' + label + '节点' }),
        ).toBeEnabled();
      fireEvent.click(screen.getByRole('menuitem', { name: '引用选区新建图片节点' }));
      expect(props.onAddSelectionGenerateNode).toHaveBeenCalledWith('image', { x: 620, y: 360 });
      expect(props.onClearNodeSelection).not.toHaveBeenCalled();
      expect(props.onRunNode).not.toHaveBeenCalled();
      expect(props.onAddGenerateNode).not.toHaveBeenCalled();
    },
  );

  it('一次 Tab 只隐藏原编辑器，松键后仍冻结，取消后恢复草稿光标与尺寸', () => {
    const props = createProps({ nodes: [sourceNode, generateNode], selectedNode: generateNode });
    const view = render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const textarea = screen.getByLabelText<HTMLTextAreaElement>('提示词');
    fireEvent.change(textarea, { target: { value: '尚未提交的长文本草稿 🙂' } });
    textarea.setSelectionRange(3, 7);
    const overlay = textarea.closest<HTMLElement>('.quick-editor-overlay')!;
    fireEvent.keyDown(canvas, { key: 'Tab' });
    fireEvent.keyUp(window, { key: 'Tab' });
    expect(overlay.hidden).toBe(true);
    view.rerender(<WorkflowCanvas {...props} selectedNode={sourceNode} />);
    expect(document.querySelectorAll('.node-quick-editor')).toHaveLength(1);
    expect(document.querySelector('.node-quick-editor textarea')).toBe(textarea);
    view.rerender(<WorkflowCanvas {...props} selectedNode={generateNode} />);
    fireEvent.keyDown(canvas, { key: 'Escape' });
    expect(overlay.hidden).toBe(false);
    expect(screen.getByLabelText('提示词')).toBe(textarea);
    expect(textarea).toHaveValue('尚未提交的长文本草稿 🙂');
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([3, 7]);
    expect(props.onResizeNode).not.toHaveBeenCalled();
  });

  it.each(['空选区', '只按下松开未拖动'])(
    '%s也在松鼠标后恢复默认平移，不弹菜单或沿用旧选区',
    (selection) => {
      const props = createProps({
        nodes: selection === '空选区' ? [] : [{ ...sourceNode, selected: true }],
        onAddSelectionGenerateNode: vi.fn(),
      });
      render(<WorkflowCanvas {...props} />);
      const canvas = screen.getByRole('region', { name: '工作流画布' });
      const pane = screen.getByTestId('canvas-pane');
      fireEvent.keyDown(canvas, { key: 'Tab' });
      fireEvent(pane, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      const end = reactFlowMock.storeProps.onSelectionEnd as React.MouseEventHandler;
      if (selection === '空选区')
        act(() => end({ clientX: 700, clientY: 400 } as React.MouseEvent));
      fireEvent(pane, new MouseEvent('pointerup', { bubbles: true, button: 0 }));
      expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: false, panOnDrag: [0, 1] });
      expect(canvas).not.toHaveClass('is-tab-selecting');
      fireEvent.keyUp(window, { key: 'Tab' });
      // 下一次普通拖动不能沿用已经消费的一次框选。
      fireEvent(pane, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
      act(() => end({ clientX: 700, clientY: 400 } as React.MouseEvent));
      fireEvent(pane, new MouseEvent('pointerup', { bubbles: true, button: 0 }));
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(props.onAddSelectionGenerateNode).not.toHaveBeenCalled();
    },
  );

  it('框选等待和拖动中均可用 Escape、失焦、pointercancel 取消，不弹旧选区菜单', () => {
    vi.stubGlobal('PointerEvent', MouseEvent);
    try {
      const props = createProps({
        nodes: [{ ...sourceNode, selected: true }],
        onAddSelectionGenerateNode: vi.fn(),
      });
      render(<WorkflowCanvas {...props} />);
      const canvas = screen.getByRole('region', { name: '工作流画布' });
      const pane = screen.getByTestId('canvas-pane');
      const end = () =>
        act(() =>
          (reactFlowMock.storeProps.onSelectionEnd as React.MouseEventHandler)({
            clientX: 700,
            clientY: 400,
          } as React.MouseEvent),
        );
      end();
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      for (const dragging of [false, true]) {
        for (const cancel of ['escape', 'blur', 'pointercancel']) {
          fireEvent.keyDown(canvas, { key: 'Tab' });
          fireEvent.keyUp(window, { key: 'Tab' });
          if (dragging) fireEvent.pointerDown(pane, { button: 0 });
          expect(canvas).toHaveClass('is-tab-selecting');
          if (cancel === 'escape') fireEvent.keyDown(canvas, { key: 'Escape' });
          if (cancel === 'blur') fireEvent(window, new Event('blur'));
          if (cancel === 'pointercancel') fireEvent.pointerCancel(pane);
          end();
          expect(screen.queryByRole('menu')).not.toBeInTheDocument();
          expect(canvas).not.toHaveClass('is-tab-selecting');
          expect(reactFlowMock.storeProps).toMatchObject({
            selectionOnDrag: false,
            panOnDrag: [0, 1],
          });
          expect(reactFlowMock.setState).toHaveBeenLastCalledWith({
            userSelectionActive: false,
            userSelectionRect: null,
          });
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['ctrlKey', 'metaKey', 'shiftKey'])('%s 点击节点本体不触发独占选择', (modifier) => {
    const props = createProps({ nodes: [sourceNode, generateNode] });
    render(<WorkflowCanvas {...props} />);
    const body = screen
      .getByTestId('canvas-node-' + sourceNode.id)
      .querySelector('.flow-asset-node')!;
    fireEvent.click(body, { [modifier]: true });
    expect(props.onNodeSelect).not.toHaveBeenCalled();
  });

  it.each(['canvas-selection', 'canvas-pane', 'canvas-node-node-source'])(
    '从 %s 双击新建保留多选，并使用菜单的画布坐标',
    async (entry) => {
      const nodes = [sourceNode, generateNode].map((node) => ({ ...node, selected: true }));
      const props = createProps({ nodes, onAddSelectionGenerateNode: vi.fn() });
      render(<WorkflowCanvas {...props} />);
      const target = screen.getByTestId(entry);
      if (entry === 'canvas-selection') {
        await userEvent.pointer([
          { target, coords: { clientX: 720, clientY: 410 } },
          '[MouseLeft][MouseLeft]',
        ]);
      } else {
        fireEvent.doubleClick(target, { clientX: 720, clientY: 410 });
      }
      expect(await screen.findByRole('menu', { name: '引用选中节点新建' })).toBeInTheDocument();
      expect(screen.getByText('引用选中的 2 个节点新建（保留选区）')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('menuitem', { name: '引用选区新建图片节点' }));
      expect(props.onAddSelectionGenerateNode).toHaveBeenCalledWith('image', { x: 620, y: 360 });
      expect(props.onNodeSelect).not.toHaveBeenCalled();
      expect(props.onClearNodeSelection).not.toHaveBeenCalled();
      expect(props.onRunNode).not.toHaveBeenCalled();
      expect(props.onAddGenerateNode).not.toHaveBeenCalled();
      expect(screen.queryByRole('menu', { name: '引用选中节点新建' })).not.toBeInTheDocument();
    },
  );

  it('点击已有多选成员保留选区，双击其他节点按单节点菜单选择', async () => {
    const nodes = [
      { ...sourceNode, selected: true },
      { ...generateNode, selected: true },
      { ...sourceNode, id: 'other' },
    ];
    const props = createProps({ nodes, onAddSelectionGenerateNode: vi.fn() });
    render(<WorkflowCanvas {...props} />);
    fireEvent.click(
      screen.getByTestId('canvas-node-' + sourceNode.id).querySelector('.flow-asset-node')!,
    );
    expect(props.onNodeSelect).toHaveBeenCalledWith(nodes[0]);
    fireEvent.doubleClick(screen.getByTestId('canvas-node-other'));
    expect(
      await screen.findByRole('menu', { name: sourceNode.data.label + '节点操作' }),
    ).toBeInTheDocument();
    expect(props.onNodeSelect).toHaveBeenCalledWith(nodes[2]);
  });

  it('菜单按实时可见选区计数，收起批次隐藏成员不计入，清空后禁止旧菜单创建', async () => {
    const nodes = [sourceNode, generateNode].map((node, index) => ({
      ...node,
      selected: true,
      data: { ...node.data, generationBatch: { id: 'batch', rootNodeId: sourceNode.id, index } },
    }));
    const props = createProps({ nodes, onAddSelectionGenerateNode: vi.fn() });
    const view = render(<WorkflowCanvas {...props} />);
    fireEvent.doubleClick(screen.getByTestId('canvas-pane'));
    expect(await screen.findByText('引用选中的 1 个节点新建（保留选区）')).toBeInTheDocument();
    view.rerender(
      <WorkflowCanvas {...props} nodes={nodes.map((node) => ({ ...node, selected: false }))} />,
    );
    const create = screen.getByRole('menuitem', { name: '引用选区新建图片节点' });
    expect(create).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(create);
    expect(props.onAddSelectionGenerateNode).not.toHaveBeenCalled();
  });
});

describe('当前节点连续添加参考资源', () => {
  it.each(['text', 'image', 'audio', 'video'] as const)(
    '%s 节点桌面端提供参考资料入口，并将来源交回锁定目标',
    async (mediaType) => {
      const node: AssetFlowNode = {
        ...generateNode,
        type: mediaType,
        data: { ...generateNode.data, mediaType },
      };
      const props = createProps({
        nodes: [node, sourceNode],
        selectedNode: node,
        onAddNodeReference: vi.fn(),
        onUploadResource: vi.fn(),
      });
      render(<WorkflowCanvas {...props} />);
      const picker = await screen.findByRole('button', { name: '添加参考资料' });
      expect(screen.queryByRole('button', { name: '拍照引用' })).not.toBeInTheDocument();
      fireEvent.click(picker);
      fireEvent.click(screen.getByTestId('canvas-node-' + sourceNode.id));
      expect(props.onAddNodeReference).toHaveBeenCalledExactlyOnceWith(sourceNode.id, node.id);
      expect(props.onNodeSelect).not.toHaveBeenCalled();
    },
  );

  it.each(['text', 'image', 'audio', 'video'] as const)(
    '%s 节点手机端可打开拍照权限提示，关闭后仍可添加参考资料',
    async (mediaType) => {
      vi.stubGlobal('matchMedia', (media: string) => ({
        matches: media === '(max-width: 600px)',
        media,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      }));
      vi.stubGlobal('isSecureContext', false);
      const user = userEvent.setup();
      const node: AssetFlowNode = {
        ...generateNode,
        type: mediaType,
        data: { ...generateNode.data, mediaType },
      };
      const props = createProps({
        nodes: [node, sourceNode],
        selectedNode: node,
        onAddNodeReference: vi.fn(),
        onUploadResource: vi.fn(),
      });
      render(<WorkflowCanvas {...props} />);
      const camera = await screen.findByRole('button', { name: '拍照引用' });
      expect(camera).toBeEnabled();
      await user.click(camera);
      const permission = await screen.findByRole('dialog', { name: '相机权限提示' });
      expect(screen.queryByRole('dialog', { name: '拍照' })).not.toBeInTheDocument();
      expect(props.onUploadResource).not.toHaveBeenCalled();
      await user.click(within(permission).getByRole('button', { name: '确认打开' }));
      const photo = await screen.findByRole('dialog', { name: '拍照' });
      await user.click(within(photo).getByRole('button', { name: '关闭拍照' }));
      expect(props.onUploadResource).not.toHaveBeenCalled();
      expect(props.onAddNodeReference).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole('button', { name: '添加参考资料' }));
      fireEvent.click(screen.getByTestId('canvas-node-' + sourceNode.id));
      expect(props.onAddNodeReference).toHaveBeenCalledExactlyOnceWith(sourceNode.id, node.id);
      expect(props.onNodeSelect).not.toHaveBeenCalled();
    },
  );

  it('连续点击来源不切换选中节点，进入添加模式时关闭提示词输入框，Esc 后恢复显示与普通选择', async () => {
    const props = createProps({
      nodes: [generateNode, sourceNode],
      selectedNode: generateNode,
      onAddNodeReference: vi.fn(),
    });
    render(<WorkflowCanvas {...props} />);
    const button = await screen.findByRole('button', { name: '添加参考资料' });
    const overlay = document.querySelector('.quick-editor-overlay');
    expect(overlay).not.toBeNull();
    expect(overlay).not.toHaveAttribute('hidden');
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(overlay).toHaveAttribute('hidden');
    expect(document.querySelector('.node-reference-pick-backdrop')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`canvas-node-${sourceNode.id}`));
    expect(await screen.findByText('已添加参考资料')).toBeVisible();
    expect(overlay).toHaveAttribute('hidden');
    fireEvent.click(screen.getByTestId(`canvas-node-${sourceNode.id}`));
    expect(props.onAddNodeReference).toHaveBeenCalledTimes(2);
    expect(props.onAddNodeReference).toHaveBeenLastCalledWith(sourceNode.id, generateNode.id);
    expect(props.onNodeSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '完成添加' })).toBeVisible();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(overlay).not.toHaveAttribute('hidden');
    expect(button).toHaveAttribute('aria-pressed', 'false');
    expect(document.querySelector('.node-reference-pick-backdrop')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`canvas-node-${sourceNode.id}`));
    expect(props.onNodeSelect).toHaveBeenCalledWith(sourceNode);
  });

  it('进入添加模式立即显示退出说明，完成添加会清理 Ant Design Message', async () => {
    const props = createProps({
      nodes: [generateNode, sourceNode],
      selectedNode: generateNode,
      onAddNodeReference: vi.fn(),
    });
    render(<WorkflowCanvas {...props} />);
    const picker = await screen.findByRole('button', { name: '添加参考资料' });

    fireEvent.click(picker);

    const notice = await screen.findByText(
      '当前处于添加参考资料模式；连续点击画布中的图片、视频、音频或文字，按 Esc 或点击“完成添加”退出',
    );
    expect(notice).toBeVisible();
    expect(notice.closest('.ant-message')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByText(notice.textContent ?? '')).not.toBeInTheDocument(),
    );
    expect(picker).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(picker);
    const secondNotice = await screen.findByText(notice.textContent ?? '');
    expect(secondNotice).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    await waitFor(() =>
      expect(screen.queryByText(secondNotice.textContent ?? '')).not.toBeInTheDocument(),
    );
  });

  it('添加错误保留模式和目标，可继续点击其它资源或主动退出', async () => {
    const props = createProps({
      nodes: [generateNode, sourceNode],
      selectedNode: generateNode,
      onAddNodeReference: vi.fn(() => {
        throw new Error('来源尚无资源');
      }),
    });
    render(<WorkflowCanvas {...props} />);
    const overlay = document.querySelector('.quick-editor-overlay');
    fireEvent.click(await screen.findByRole('button', { name: '添加参考资料' }));
    expect(overlay).toHaveAttribute('hidden');
    fireEvent.click(screen.getByTestId(`canvas-node-${sourceNode.id}`));
    expect(screen.getByRole('status')).toHaveTextContent('来源尚无资源');
    expect(screen.queryByText('已添加参考资料')).not.toBeInTheDocument();
    expect(overlay).toHaveAttribute('hidden');
    fireEvent.click(screen.getByRole('button', { name: '完成添加' }));
    await waitFor(() => expect(screen.queryByText('来源尚无资源')).not.toBeInTheDocument());
    expect(overlay).not.toHaveAttribute('hidden');
    expect(screen.getByRole('button', { name: '添加参考资料' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(props.onNodeSelect).not.toHaveBeenCalled();
  });

  it('连续添加的成功提示从最近一次操作重新计时', async () => {
    render(
      <WorkflowCanvas
        {...createProps({
          nodes: [generateNode, sourceNode],
          selectedNode: generateNode,
          onAddNodeReference: vi.fn(),
        })}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: '添加参考资料' }));
    fireEvent.click(screen.getByTestId(`canvas-node-${sourceNode.id}`));
    expect(await screen.findByText('已添加参考资料')).toBeVisible();
    // 用真实时间同时验证 RAF 倒计时与消息离场，避免分离两套时钟。
    await act(() => new Promise((resolve) => setTimeout(resolve, 1_800)));
    fireEvent.click(screen.getByTestId(`canvas-node-${sourceNode.id}`));
    await act(() => new Promise((resolve) => setTimeout(resolve, 1_800)));
    expect(screen.getByText('已添加参考资料')).toBeVisible();
    await waitFor(() => expect(screen.queryByText('已添加参考资料')).not.toBeInTheDocument(), {
      timeout: 3_000,
    });
  }, 10_000);

  it('连续添加期间点击画布空白不清除目标，切换节点后退出模式', async () => {
    const props = createProps({
      nodes: [generateNode, sourceNode],
      selectedNode: generateNode,
      onAddNodeReference: vi.fn(),
    });
    const view = render(<WorkflowCanvas {...props} />);
    fireEvent.click(await screen.findByRole('button', { name: '添加参考资料' }));
    fireEvent.click(document.querySelector('.react-flow__pane')!);
    expect(props.onClearNodeSelection).not.toHaveBeenCalled();
    expect(await screen.findByText('当前处于添加参考资料模式')).toBeVisible();
    view.rerender(<WorkflowCanvas {...props} selectedNode={sourceNode} />);
    expect(screen.queryByRole('button', { name: '完成添加' })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByText('当前处于添加参考资料模式')).not.toBeInTheDocument(),
    );
  });

  it('空白点击的提示可继续添加或退出，重复点击不会叠加提示', async () => {
    const props = createProps({
      nodes: [generateNode, sourceNode],
      selectedNode: generateNode,
      onAddNodeReference: vi.fn(),
    });
    render(<WorkflowCanvas {...props} />);
    const picker = await screen.findByRole('button', { name: '添加参考资料' });
    fireEvent.click(picker);
    fireEvent.click(screen.getByTestId('canvas-pane'));
    fireEvent.click(screen.getByTestId('canvas-pane'));
    expect(await screen.findAllByText('当前处于添加参考资料模式')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '继续添加资料' }));
    expect(picker).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() =>
      expect(screen.queryByText('当前处于添加参考资料模式')).not.toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId(`canvas-node-${sourceNode.id}`));
    expect(props.onAddNodeReference).toHaveBeenCalledExactlyOnceWith(
      sourceNode.id,
      generateNode.id,
    );
    expect(await screen.findByText('已添加参考资料')).toBeVisible();
    fireEvent.click(screen.getByTestId('canvas-pane'));
    fireEvent.click(await screen.findByRole('button', { name: '退出模式' }));
    expect(picker).toHaveAttribute('aria-pressed', 'false');
    expect(document.querySelector('.node-reference-pick-backdrop')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByText('当前处于添加参考资料模式')).not.toBeInTheDocument(),
    );
    expect(props.onClearNodeSelection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('canvas-pane'));
    expect(props.onClearNodeSelection).toHaveBeenCalledOnce();
  });

  it('提示待选择时按 Esc 同时关闭提示与蒙版', async () => {
    render(
      <WorkflowCanvas
        {...createProps({
          nodes: [generateNode, sourceNode],
          selectedNode: generateNode,
          onAddNodeReference: vi.fn(),
        })}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: '添加参考资料' }));
    fireEvent.click(screen.getByTestId('canvas-pane'));
    expect(await screen.findByRole('button', { name: '退出模式' })).toBeVisible();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.querySelector('.node-reference-pick-backdrop')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '退出模式' })).not.toBeInTheDocument(),
    );
  });

  it('异步添加期间同来源去重，连续点击第二个素材进入队列并自动补添加', async () => {
    const secondSource: AssetFlowNode = {
      ...sourceNode,
      id: 'node_source_b',
      position: { x: 0, y: 240 },
      data: { ...sourceNode.data, label: '第二素材', assetId: 'asset_b' },
    };
    const resolvers = new Map<string, () => void>();
    const onAddNodeReference = vi.fn(
      (sourceId: string) =>
        new Promise<void>((resolve) => {
          resolvers.set(sourceId, resolve);
        }),
    );
    render(
      <WorkflowCanvas
        {...createProps({
          nodes: [generateNode, sourceNode, secondSource],
          selectedNode: generateNode,
          onAddNodeReference,
        })}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: '添加参考资料' }));
    fireEvent.click(screen.getByTestId(`canvas-node-${sourceNode.id}`));
    expect(screen.getByRole('status')).toHaveTextContent('正在添加参考资料…');
    // 重复点击正在添加的同一来源不会重复入队或调用。
    fireEvent.click(screen.getByTestId(`canvas-node-${sourceNode.id}`));
    // 连续点击第二个来源应排队，待第一个完成后自动执行。
    fireEvent.click(screen.getByTestId(`canvas-node-${secondSource.id}`));
    fireEvent.click(screen.getByTestId(`canvas-node-${secondSource.id}`));
    expect(onAddNodeReference).toHaveBeenCalledTimes(1);
    expect(onAddNodeReference).toHaveBeenLastCalledWith(sourceNode.id, generateNode.id);

    await act(async () => {
      resolvers.get(sourceNode.id)?.();
    });
    await waitFor(() => expect(onAddNodeReference).toHaveBeenCalledTimes(2));
    expect(onAddNodeReference).toHaveBeenLastCalledWith(secondSource.id, generateNode.id);

    await act(async () => {
      resolvers.get(secondSource.id)?.();
    });
    expect(await screen.findByText('已添加参考资料')).toBeVisible();
  });
});

describe('WorkflowCanvas 新增节点自动聚焦', () => {
  it('按聚焦请求把视口拟合到新节点，同一请求只执行一次', async () => {
    const props = createProps({
      nodes: [generateNode],
      revealNodesRequest: { nodeIds: [generateNode.id], requestId: 1 },
    });
    const view = render(<WorkflowCanvas {...props} />);

    await waitFor(() => expect(reactFlowMock.fitView).toHaveBeenCalledTimes(1));
    expect(reactFlowMock.fitView).toHaveBeenCalledWith(
      expect.objectContaining({
        nodes: [{ id: generateNode.id }],
        padding: 0.18,
        maxZoom: 0.9,
        duration: 220,
      }),
    );

    // 同一 requestId 重渲染不应重复移动视口。
    view.rerender(<WorkflowCanvas {...props} nodes={[generateNode]} />);
    await waitFor(() => expect(reactFlowMock.fitView).toHaveBeenCalledTimes(1));
  });

  it('目标节点已不在画布中时不移动视口', async () => {
    const props = createProps({
      nodes: [],
      revealNodesRequest: { nodeIds: ['missing-node'], requestId: 1 },
    });
    render(<WorkflowCanvas {...props} />);
    await waitFor(() => expect(reactFlowMock.fitView).not.toHaveBeenCalled());
  });
});

describe('WorkflowCanvas 完成节点视口判断', () => {
  const VIEWPORT = { width: 800, height: 600 };

  function installViewportSize() {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => VIEWPORT.width,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => VIEWPORT.height,
    });
  }

  function removeViewportSize() {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
  }

  function setNodeBox(nodeId: string, x: number, y: number) {
    reactFlowMock.nodeLookup.set(nodeId, {
      id: nodeId,
      position: { x, y },
      measured: { width: 180, height: 120 },
    } as unknown as InternalNode<AssetFlowNode>);
  }

  it('完成节点不在视口内时通知 App 弹出聚焦提示', async () => {
    installViewportSize();
    try {
      setNodeBox(generateNode.id, 3000, 3000);
      const onCompletedNodeOffscreen = vi.fn();
      const props = createProps({
        nodes: [generateNode],
        focusOfferRequest: { nodeId: generateNode.id, label: '图片生成节点', requestId: 1 },
        onCompletedNodeOffscreen,
      });
      render(<WorkflowCanvas {...props} />);

      await waitFor(() =>
        expect(onCompletedNodeOffscreen).toHaveBeenCalledWith(generateNode.id, '图片生成节点'),
      );
    } finally {
      removeViewportSize();
    }
  });

  it('完成节点已经在视口内时不打扰用户', async () => {
    installViewportSize();
    try {
      setNodeBox(generateNode.id, 0, 0);
      const onCompletedNodeOffscreen = vi.fn();
      const props = createProps({
        nodes: [generateNode],
        focusOfferRequest: { nodeId: generateNode.id, label: '图片生成节点', requestId: 1 },
        onCompletedNodeOffscreen,
      });
      render(<WorkflowCanvas {...props} />);

      // 等一帧让可见性判断执行完，再确认没有回调。
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(onCompletedNodeOffscreen).not.toHaveBeenCalled();
    } finally {
      removeViewportSize();
    }
  });
});

describe('WorkflowCanvas 拖动左侧 x 与底部 y 全屏对齐虚线', () => {
  it('拖动节点靠近另一节点左边缘或底边缘时轻微吸附并显示全屏虚线，松手后自动消失', () => {
    const leftAnchor: AssetFlowNode = {
      ...sourceNode,
      id: 'align-left-anchor',
      position: { x: 160, y: 40 },
      width: 400,
      height: 266,
    };
    const bottomAnchor: AssetFlowNode = {
      ...sourceNode,
      id: 'align-bottom-anchor',
      position: { x: 700, y: 386 }, // bottomY = 652
      width: 400,
      height: 266,
    };
    const moving: AssetFlowNode = {
      ...generateNode,
      id: 'align-moving',
      position: { x: 400, y: 420 },
      width: 400,
      height: 200,
    };
    const props = createProps({ nodes: [leftAnchor, bottomAnchor, moving] });
    render(<WorkflowCanvas {...props} />);

    expect(screen.queryByTestId('canvas-left-alignment-guide')).not.toBeInTheDocument();
    expect(screen.queryByTestId('canvas-bottom-alignment-guide')).not.toBeInTheDocument();

    // 拖动节点到 x=164（靠近 160）、y=455（底边 655 靠近 652 -> 吸附到 y=452）。
    act(() => {
      reactFlowMock.onNodesChange?.([
        { id: moving.id, type: 'position', dragging: true, position: { x: 164, y: 455 } },
      ]);
    });

    expect(props.onNodesChange).toHaveBeenLastCalledWith([
      { id: moving.id, type: 'position', dragging: true, position: { x: 160, y: 452 } },
    ]);
    const verticalGuide = screen.getByTestId('canvas-left-alignment-guide');
    expect(verticalGuide).toHaveClass('is-vertical');
    expect(verticalGuide).toHaveStyle({ left: '160px' });
    const horizontalGuide = screen.getByTestId('canvas-bottom-alignment-guide');
    expect(horizontalGuide).toHaveClass('is-horizontal');
    expect(horizontalGuide).toHaveStyle({ top: '652px' });

    act(() => {
      reactFlowMock.onNodesChange?.([{ id: moving.id, type: 'position', dragging: false }]);
    });
    expect(screen.queryByTestId('canvas-left-alignment-guide')).not.toBeInTheDocument();
    expect(screen.queryByTestId('canvas-bottom-alignment-guide')).not.toBeInTheDocument();
  });

  it.each(['Control', 'Meta'])('%s 临时框选，提前松键不截断拖动，松鼠标恢复平移', (key) => {
    render(<WorkflowCanvas {...createProps()} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const pane = screen.getByTestId('canvas-pane');
    const down = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    down.preventDefault(); // React Flow 的 multiSelectionKeyCode 已处理修饰键。
    fireEvent(canvas, down);
    expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: true, panOnDrag: [1] });
    fireEvent(pane, new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    fireEvent.keyUp(window, { key });
    expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: true, panOnDrag: [1] });
    fireEvent(pane, new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: false, panOnDrag: [0, 1] });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.keyDown(canvas, { key });
    fireEvent(window, new Event('blur'));
    expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: false, panOnDrag: [0, 1] });
  });

  it('提示词中按 Ctrl 不切换编辑器或画布手势，画布按住 Ctrl 可连续框选', () => {
    render(
      <WorkflowCanvas {...createProps({ nodes: [generateNode], selectedNode: generateNode })} />,
    );
    const editor = screen.getByLabelText('提示词');
    fireEvent.keyDown(editor, { key: 'Control', ctrlKey: true });
    expect(editor).toBeVisible();
    expect(reactFlowMock.storeProps.selectionOnDrag).toBe(false);
    fireEvent.keyUp(editor, { key: 'Control' });
    const pane = screen.getByTestId('canvas-pane');
    fireEvent.keyDown(pane, { key: 'Control', ctrlKey: true });
    for (let i = 0; i < 2; i++) {
      fireEvent(pane, new MouseEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: true }));
      fireEvent(pane, new MouseEvent('pointerup', { bubbles: true, button: 0, ctrlKey: true }));
      expect(reactFlowMock.storeProps.selectionOnDrag).toBe(true);
    }
    fireEvent.keyUp(window, { key: 'Control' });
    expect(reactFlowMock.storeProps.selectionOnDrag).toBe(false);
  });

  it('无胶囊选择按钮，Ctrl 框选后恢复平移，多选节点时展示批量操作条并可一键删除', async () => {
    const user = userEvent.setup();
    const onDeleteSelection = vi.fn();
    const nodes = [sourceNode, generateNode].map((node) => ({ ...node, selected: true }));
    const props = createProps({
      nodes,
      onDeleteSelection,
      onAddSelectionGenerateNode: vi.fn(),
    });
    render(<WorkflowCanvas {...props} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const pane = screen.getByTestId('canvas-pane');

    expect(screen.queryByRole('button', { name: '平移与框选' })).not.toBeInTheDocument();
    fireEvent.keyDown(pane, { key: 'Control', ctrlKey: true });
    expect(canvas).toHaveClass('is-pointer-selecting');
    expect(reactFlowMock.storeProps).toMatchObject({
      selectionOnDrag: true,
      selectionMode: SelectionMode.Partial,
      panOnDrag: [1],
    });

    // 不弹出 Tab 的引用菜单；恢复平移时保留已经选中的节点。
    fireEvent(pane, new MouseEvent('pointerdown', { bubbles: true, button: 0, ctrlKey: true }));
    fireEvent.keyUp(window, { key: 'Control' });
    expect(canvas).toHaveClass('is-pointer-selecting', 'is-selection-mode');
    const end = reactFlowMock.storeProps.onSelectionEnd as React.MouseEventHandler;
    act(() => end({ clientX: 720, clientY: 410 } as React.MouseEvent));
    fireEvent(pane, new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    expect(screen.queryByRole('menu', { name: '引用选中节点新建' })).not.toBeInTheDocument();
    expect(canvas).not.toHaveClass('is-pointer-selecting');
    expect(reactFlowMock.storeProps).toMatchObject({ selectionOnDrag: false, panOnDrag: [0, 1] });

    // 多选操作条直接显示选中数量并可一键触发批量删除
    const toolbar = screen.getByRole('toolbar', { name: '多选节点操作' });
    expect(toolbar).toHaveTextContent('已选中 2 个节点');
    await user.click(within(toolbar).getByRole('button', { name: '删除选中的 2 个节点' }));
    expect(onDeleteSelection).toHaveBeenCalledOnce();

    // 再次按住 Ctrl 可重新进入，也可按 Esc 取消。
    fireEvent.keyDown(pane, { key: 'Control', ctrlKey: true });
    expect(canvas).toHaveClass('is-pointer-selecting');
    fireEvent.keyDown(canvas, { key: 'Escape' });
    expect(canvas).not.toHaveClass('is-pointer-selecting');
    expect(reactFlowMock.storeProps).toMatchObject({
      selectionOnDrag: false,
      panOnDrag: [0, 1],
    });
  });

  it('多选操作条依次提供横向、纵向和五宫格排列，五宫格支持键盘触发', async () => {
    const user = userEvent.setup();
    const onArrangeSelection = vi.fn();
    const nodes = [
      { ...generateNode, id: 'sel-a', selected: true },
      { ...generateNode, id: 'sel-b', selected: true, position: { x: 400, y: 200 } },
    ];
    render(
      <WorkflowCanvas
        {...createProps({
          nodes,
          onArrangeSelection,
        })}
      />,
    );

    const toolbar = screen.getByRole('toolbar', { name: '多选节点操作' });
    const buttons = within(toolbar);
    const horizontal = buttons.getByRole('button', { name: '横向排列' });
    const vertical = buttons.getByRole('button', { name: '纵向排列' });
    const grid = buttons.getByRole('button', { name: '五宫格排列' });
    expect(buttons.getAllByRole('button')).toEqual([horizontal, vertical, grid]);
    expect(grid).toHaveAccessibleDescription('每行最多 5 个节点（可撤销）');
    expect(grid.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');

    await user.click(horizontal);
    await user.click(vertical);
    grid.focus();
    await user.keyboard('{Enter}');
    expect(onArrangeSelection).toHaveBeenCalledTimes(3);
    expect(onArrangeSelection).toHaveBeenNthCalledWith(1, 'horizontal');
    expect(onArrangeSelection).toHaveBeenNthCalledWith(2, 'vertical');
    expect(onArrangeSelection).toHaveBeenNthCalledWith(3, 'grid');
  });

  it('手动适配多选节点时按工具条底边预留顶部空间', async () => {
    const user = userEvent.setup();
    const nodes = [
      { ...generateNode, id: 'sel-a', selected: true },
      { ...generateNode, id: 'sel-b', selected: true },
      { ...generateNode, id: 'sel-c', selected: false },
    ];
    render(<WorkflowCanvas {...createProps({ nodes, onArrangeSelection: vi.fn() })} />);
    const canvas = screen.getByRole('region', { name: '工作流画布' });
    const toolbar = screen.getByRole('toolbar', { name: '多选节点操作' });
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(createMockRect(0, 64, 1440, 1136));
    vi.spyOn(toolbar, 'getBoundingClientRect').mockReturnValue(createMockRect(400, 140, 400, 40));

    const controls = document.querySelector<HTMLElement>('.react-flow__controls')!;
    await user.click(within(controls).getByRole('button', { name: '自动适配缩放' }));

    expect(reactFlowMock.fitView).toHaveBeenCalledExactlyOnceWith({
      nodes: [{ id: 'sel-a' }, { id: 'sel-b' }],
      padding: { x: 0.16, y: 0.16, top: '128px' },
      maxZoom: 0.9,
      minZoom: 0.25,
      duration: 220,
    });
  });

  it('自动适配缩放与重置 100% 优先以选中节点为中心，未选中时以全部可见节点为中心', async () => {
    const user = userEvent.setup();
    const nodeA = { ...generateNode, id: 'zoom-a', selected: true, position: { x: 100, y: 200 } };
    const nodeB = { ...generateNode, id: 'zoom-b', selected: false, position: { x: 600, y: 300 } };
    reactFlowMock.getNodesBounds.mockReturnValue({ x: 100, y: 200, width: 200, height: 100 });

    const view = render(<WorkflowCanvas {...createProps({ nodes: [nodeA, nodeB] })} />);
    const controls = document.querySelector<HTMLElement>('.react-flow__controls')!;
    await user.click(within(controls).getByRole('button', { name: '自动适配缩放' }));
    expect(reactFlowMock.fitView).toHaveBeenLastCalledWith(
      expect.objectContaining({
        nodes: [{ id: 'zoom-a' }],
      }),
    );

    await user.click(screen.getByRole('button', { name: /点击以节点为中心重置为 100%/ }));
    expect(reactFlowMock.getNodesBounds).toHaveBeenLastCalledWith(['zoom-a']);
    expect(reactFlowMock.setCenter).toHaveBeenLastCalledWith(200, 250, { zoom: 1, duration: 200 });

    reactFlowMock.fitView.mockClear();
    view.rerender(
      <WorkflowCanvas
        {...createProps({
          nodes: [
            { ...nodeA, selected: false },
            { ...nodeB, selected: false },
          ],
        })}
      />,
    );
    await user.click(within(controls).getByRole('button', { name: '自动适配缩放' }));
    expect(reactFlowMock.fitView).toHaveBeenLastCalledWith(
      expect.objectContaining({
        nodes: [{ id: 'zoom-a' }, { id: 'zoom-b' }],
      }),
    );
  });

  it('canvasLoading 为 true 时显示居中画布加载遮罩，false 时隐藏', () => {
    const view = render(<WorkflowCanvas {...createProps({ canvasLoading: true })} />);
    expect(screen.getByRole('status')).toHaveTextContent('正在加载画布…');
    view.rerender(<WorkflowCanvas {...createProps({ canvasLoading: false })} />);
    expect(screen.queryByText('正在加载画布…')).not.toBeInTheDocument();
  });
});
