import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Profiler } from 'react';
import { CanvasPerformanceContext } from './canvas-render-detail';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 模拟视口外部存储，真实触发订阅更新而不是依赖父组件重新渲染。 */
const viewportMock = vi.hoisted(() => ({
  x: 0,
  y: 0,
  zoom: 1,
  nodeLookup: new Map<string, { internals: { userNode: AssetFlowNode } }>(),
  listeners: new Set<() => void>(),
  /** 注册视口变更监听，返回卸载清理函数。 */
  subscribe(listener: () => void) {
    viewportMock.listeners.add(listener);
    return () => {
      viewportMock.listeners.delete(listener);
    };
  },
}));
const updateNodeInternalsMock = vi.hoisted(() => vi.fn());
const nodeConnectionsMock = vi.hoisted(() => vi.fn((): FlowEdge[] => []));

vi.mock('@xyflow/react', async () => {
  const { useRef, useSyncExternalStore } = await import('react');
  /** 按 selector 与 equalityFn 缓存快照，复现 React Flow 的订阅语义。 */
  function useStoreMock<T>(
    selector: (state: {
      transform: [number, number, number];
      width: number;
      height: number;
      nodeLookup: typeof viewportMock.nodeLookup;
    }) => T,
    equalityFn: (previous: T, next: T) => boolean = Object.is,
  ): T {
    const selected = useRef({
      value: selector({
        transform: [viewportMock.x, viewportMock.y, viewportMock.zoom],
        width: 1280,
        height: 720,
        nodeLookup: viewportMock.nodeLookup,
      }),
    });
    const getSnapshot = () => {
      const value = selector({
        transform: [viewportMock.x, viewportMock.y, viewportMock.zoom],
        width: 1280,
        height: 720,
        nodeLookup: viewportMock.nodeLookup,
      });
      if (!equalityFn(selected.current.value, value)) selected.current.value = value;
      return selected.current.value;
    };
    return useSyncExternalStore(viewportMock.subscribe, getSnapshot, getSnapshot);
  }
  return {
    useStore: useStoreMock,
    useViewport: () => {
      const [x, y, zoom] = useStoreMock(
        (state) => state.transform,
        (previous, next) => previous.every((value, index) => value === next[index]),
      );
      return { x, y, zoom };
    },
    useEdges: () => [],
    useNodeConnections: nodeConnectionsMock,
    useUpdateNodeInternals: () => updateNodeInternalsMock,
    Handle: ({
      id,
      type,
      position,
      className,
    }: {
      id: string;
      type: string;
      position: string;
      className?: string;
    }) => (
      <span
        className={'react-flow__handle ' + (className ?? '')}
        data-handleid={id}
        data-handletype={type}
        data-handlepos={position}
      />
    ),
    NodeResizer: ({
      isVisible,
      onResizeStart,
    }: {
      isVisible?: boolean;
      onResizeStart?: () => void;
    }) =>
      isVisible ? (
        <button type="button" onClick={onResizeStart}>
          开始调整尺寸
        </button>
      ) : null,
    Position: { Top: 'top', Right: 'right', Bottom: 'bottom', Left: 'left' },
  };
});

vi.mock('./node-asset-download', () => ({
  fetchNodeAssetDownload: vi.fn(),
  downloadNodeAsset: vi.fn(),
}));
vi.mock('../export-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../export-utils')>()),
  downloadProjectExport: vi.fn(),
}));

import type { NodeProps } from '@xyflow/react';
import type { Asset, RunRecord } from '@multimodal-canvas/domain';
import type { AssetFlowNode, FlowEdge } from '../canvas-utils';
import type { ClientRunRecord } from '../run-update-utils';
import { downloadNodeAsset, fetchNodeAssetDownload } from './node-asset-download';
import * as auth from '../auth-client';
import * as thumbnails from './image-thumbnail-cache';
import * as videoInputSummary from './video-input-summary';
import {
  AssetNode,
  CanvasSelectionModeContext,
  NodeContentContext,
  NodeImageEditContext,
  NodeMidjourneyActionContext,
  NodeMediaDerivationContext,
  NodeDeleteContext,
  NodeEnabledContext,
  NodeLabelChangeContext,
  NodePromptContext,
  NodeQuickEditorIdContext,
  NodeRecoverContext,
  NodeResizeStartContext,
  NodeRetryContext,
  NodeSelectionContext,
  type NodeContentHandlers,
  type NodeImageEditHandler,
  type NodeAudioTrimHandler,
  type NodeMidjourneyActionContextValue,
  type NodeMediaDerivationHandler,
  type NodePromptHandler,
  type NodeVideoFrameHandler,
} from './AssetNode';
import { AssetRetentionContext } from './asset-retention';
import {
  createNodeRunControlStore,
  NodeRunControlStoreContext,
  NodeStopContext,
} from './node-run-control';
import { NodeRunContext } from './node-run-context';

/** 更新测试视口并广播一次变更；调用返回前完成由订阅触发的 React 更新。 */
function updateViewport(patch: Partial<Pick<typeof viewportMock, 'x' | 'y' | 'zoom'>>) {
  act(() => {
    Object.assign(viewportMock, patch);
    viewportMock.listeners.forEach((listener) => listener());
  });
}

/** React Flow 持有同一个节点索引，位置变化可能换掉节点对象。 */
function setFlowNodes(nodes: AssetFlowNode[]) {
  viewportMock.nodeLookup.clear();
  for (const node of nodes) {
    viewportMock.nodeLookup.set(node.id, { internals: { userNode: node } });
  }
}

function mockCanvasVisibility() {
  const observers: TestIntersectionObserver[] = [];
  class TestIntersectionObserver {
    private targets = new Set<Element>();

    constructor(
      private callback: IntersectionObserverCallback,
      readonly options?: IntersectionObserverInit,
    ) {
      observers.push(this);
    }

    observe(target: Element) {
      this.targets.add(target);
      if (!this.options?.root) {
        queueMicrotask(() => this.notify(target, true, new DOMRect(0, 0, 220, 160)));
      }
    }

    unobserve(target: Element) {
      this.targets.delete(target);
    }

    disconnect() {
      this.targets.clear();
    }

    notify(target: Element, isIntersecting: boolean, boundingClientRect: DOMRect) {
      if (!this.targets.has(target)) return;
      this.callback(
        [{ target, isIntersecting, boundingClientRect } as IntersectionObserverEntry],
        this as unknown as IntersectionObserver,
      );
    }
  }
  vi.stubGlobal('IntersectionObserver', TestIntersectionObserver);
  return () => observers.filter((observer) => observer.options?.root);
}

/** 模拟浏览器返回的已平移边界；输入为未避让的屏幕坐标，不执行真实布局。 */
function toolbarRect(toolbar: HTMLElement, left: number, top: number, width = 800, height = 46) {
  const shiftX =
    Number.parseFloat(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-x')) || 0;
  const shiftY =
    Number.parseFloat(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')) || 0;
  return new DOMRect(left + shiftX, top + shiftY, width, height);
}

/** 记录观察器生命周期；notify 显式模拟尺寸通知，不把 jsdom 当作布局引擎。 */
function mockToolbarResizeObserver() {
  const observe = vi.fn();
  const disconnect = vi.fn();
  let notify = () => {};
  const create = vi.fn(function (callback: ResizeObserverCallback) {
    const observer = { observe, disconnect, unobserve: vi.fn() };
    notify = () => callback([], observer);
    return observer;
  });
  vi.stubGlobal('ResizeObserver', create);
  return { create, observe, disconnect, notify: () => act(notify) };
}

/** 构造节点数据；未覆盖的字段保持现有文字生成节点契约。 */
function makeNode(overrides: Partial<AssetFlowNode['data']> = {}): AssetFlowNode {
  return {
    id: 'node_1',
    type: 'text',
    position: { x: 0, y: 0 },
    data: {
      label: '文案生成',
      mediaType: 'text',
      mode: 'generate',
      enabled: true,
      ...overrides,
    },
  } as AssetFlowNode;
}

/** 挂载真实节点控件与按需提供的动作，网络能力由测试回调替代。 */
function renderNode(
  node: AssetFlowNode,
  onRetry?: (nodeId: string) => void | Promise<void>,
  onEnabled?: (nodeId: string, enabled: boolean) => void,
  onResizeStart?: (nodeId: string) => void,
  selected = false,
  onLabelChange?: (nodeId: string, label: string) => void,
  onDelete?: (nodeId: string) => void,
  actions: {
    content?: NodeContentHandlers;
    editImage?: NodeImageEditHandler;
    splitImage?: NodeMediaDerivationHandler;
    captureFrame?: NodeVideoFrameHandler;
    extractAudio?: NodeMediaDerivationHandler;
    trimAudio?: NodeAudioTrimHandler;
    midjourneyActions?: NodeMidjourneyActionContextValue;
    assets?: ReadonlyMap<string, Asset>;
    openPrompt?: NodePromptHandler;
    /** 最近一次运行记录；用于归档失败诊断等只读展示。 */
    runs?: Readonly<Record<string, RunRecord>>;
  } = {},
  onRecover?: (nodeId: string) => void | Promise<void>,
) {
  const props = {
    id: node.id,
    data: node.data,
    selected,
  } as NodeProps<AssetFlowNode>;
  return render(
    <AssetRetentionContext.Provider value={actions.assets ?? new Map()}>
      <NodeMidjourneyActionContext.Provider value={actions.midjourneyActions ?? null}>
        <NodeMediaDerivationContext.Provider
          value={{
            splitImage: actions.splitImage,
            captureFrame: actions.captureFrame,
            extractAudio: actions.extractAudio,
            trimAudio: actions.trimAudio,
          }}
        >
          <NodeResizeStartContext.Provider value={onResizeStart ?? null}>
            <NodeLabelChangeContext.Provider value={onLabelChange ?? null}>
              <NodeEnabledContext.Provider value={onEnabled ?? null}>
                <NodeRetryContext.Provider value={onRetry ?? null}>
                  <NodeRecoverContext.Provider value={onRecover ?? null}>
                    <NodeDeleteContext.Provider value={onDelete ?? null}>
                      <NodeContentContext.Provider value={actions.content ?? null}>
                        <NodeImageEditContext.Provider value={actions.editImage ?? null}>
                          <NodePromptContext.Provider value={actions.openPrompt ?? null}>
                            <NodeRunContext.Provider value={actions.runs ?? null}>
                              <AssetNode {...props} />
                            </NodeRunContext.Provider>
                          </NodePromptContext.Provider>
                        </NodeImageEditContext.Provider>
                      </NodeContentContext.Provider>
                    </NodeDeleteContext.Provider>
                  </NodeRecoverContext.Provider>
                </NodeRetryContext.Provider>
              </NodeEnabledContext.Provider>
            </NodeLabelChangeContext.Provider>
          </NodeResizeStartContext.Provider>
        </NodeMediaDerivationContext.Provider>
      </NodeMidjourneyActionContext.Provider>
    </AssetRetentionContext.Provider>,
  );
}

/** 节点测试隔离网络，像素来自缩略图响应的原文件尺寸头。 */
function mockThumbnail(width: number, height: number) {
  vi.spyOn(thumbnails, 'acquireImageThumbnail').mockReturnValue({
    promise: Promise.resolve({
      url: 'blob:node-thumbnail',
      originalWidth: width,
      originalHeight: height,
    }),
    release: vi.fn(),
  });
}

function mockRecreationPlayback() {
  const previewUrl = 'https://assets.example/clip-v2-preview.mp4';
  mockThumbnail(640, 360);
  vi.spyOn(auth, 'readAuthSession').mockReturnValue({
    user: { id: 'synthetic-recreation', role: 'user', createdAt: '2026-01-01T00:00:00Z' },
  });
  const access = vi
    .spyOn(auth, 'apiFetch')
    .mockImplementation(async () => Response.json({ url: previewUrl, playback: 'preview' }));
  const directFetch = vi.fn().mockRejectedValue(new Error('不应直接下载视频'));
  vi.stubGlobal('fetch', directFetch);
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

  return async (container: HTMLElement) => {
    const video = container.querySelector<HTMLVideoElement>('.flow-node-preview video')!;
    await waitFor(() => expect(video).toHaveAttribute('poster', 'blob:node-thumbnail'));
    expect(vi.mocked(thumbnails.acquireImageThumbnail).mock.calls[0]?.[0].url).toBe(
      'http://localhost:3000/v1/assets/clip/derivatives/poster?version=2',
    );
    expect(video).toHaveAttribute('preload', 'none');
    expect(video).not.toHaveAttribute('src');
    expect(access).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();

    fireEvent.click(within(container).getByRole('button', { name: '播放视频' }));
    await waitFor(() => expect(play).toHaveBeenCalledOnce());
    expect(video).toHaveAttribute('src', previewUrl);
    expect(access).toHaveBeenCalledOnce();
    const [url, init] = access.mock.calls[0]!;
    expect(url).toBe('http://localhost:3000/v1/assets/clip/access-url');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ version: 2, playback: 'preview' });

    fireEvent.loadedMetadata(video);
    fireEvent.play(video);
    fireEvent.pause(video);
    fireEvent.click(within(container).getByRole('button', { name: '播放视频' }));
    expect(play).toHaveBeenCalledTimes(2);
    expect(video).toHaveAttribute('src', previewUrl);
    expect(thumbnails.acquireImageThumbnail).toHaveBeenCalledOnce();
    expect(access).toHaveBeenCalledOnce();
    expect(directFetch).not.toHaveBeenCalled();
    expect(fetchNodeAssetDownload).not.toHaveBeenCalled();
  };
}

describe('非管理员生成资源过期时间展示', () => {
  it('结果携带 expiresAt 时在节点底部展示倒计时并在悬浮卡片与信息弹窗显示过期时间', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const expiresAt = new Date(now + 2 * dayMs).toISOString();
    renderNode(
      makeNode({
        mediaType: 'image',
        runStatus: 'succeeded',
        resultAsset: {
          assetId: 'expiring-image',
          version: 1,
          mimeType: 'image/png',
          metadata: {
            generated: true,
            generatedAt: new Date(now - 19 * dayMs).toISOString(),
            expiresAt,
            retentionHours: 504,
          },
        },
      }),
    );
    const expiryButton = screen.getByRole('button', { name: /资源过期时间：/ });
    expect(expiryButton).toHaveTextContent('2天后过期');
    expect(expiryButton.querySelector('time')).toHaveAttribute('datetime', expiresAt);
    await user.hover(expiryButton);
    expect(await screen.findByText(/非管理员生成资源将在 21 天后自动清除/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '查看节点信息' }));
    expect(await screen.findByText('过期时间')).toBeInTheDocument();
  });

  it('无 expiresAt 的管理员或上传资源不展示过期时间条', () => {
    renderNode(
      makeNode({
        mediaType: 'image',
        runStatus: 'succeeded',
        resultAsset: {
          assetId: 'admin-image',
          version: 1,
          mimeType: 'image/png',
          metadata: { generated: true },
        },
      }),
    );
    expect(screen.queryByRole('button', { name: /资源过期时间：/ })).not.toBeInTheDocument();
  });
});

beforeEach(() => {
  /** rc-util 测试环境固定 Portal ID；恢复唯一 ID，避免 Tooltip 卸载清掉 Modal 的 Escape 注册。 */
  vi.stubEnv('NODE_ENV', 'development');
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  viewportMock.x = 0;
  viewportMock.y = 0;
  viewportMock.zoom = 1;
  viewportMock.nodeLookup.clear();
  nodeConnectionsMock.mockReturnValue([]);
});

describe('AssetNode result presentation', () => {
  it('选中节点不渲染四角缩放控件，保留原节点和连接端口', () => {
    const node = makeNode();
    const onResizeStart = vi.fn();
    const scene = (selected: boolean) => (
      <NodeResizeStartContext.Provider value={onResizeStart}>
        <div className="react-flow__node" style={{ width: 400, height: 266 }}>
          <AssetNode
            {...({ id: node.id, data: node.data, selected } as NodeProps<AssetFlowNode>)}
          />
        </div>
      </NodeResizeStartContext.Provider>
    );
    const view = render(scene(false));
    const shell = view.container.querySelector('.flow-asset-node');
    const handles = Array.from(view.container.querySelectorAll('.react-flow__handle'));

    view.rerender(scene(true));
    expect(view.container.querySelector('.flow-asset-node')).toBe(shell);
    expect(shell).toHaveClass('is-selected');
    expect(Array.from(view.container.querySelectorAll('.react-flow__handle'))).toEqual(handles);
    expect(screen.queryByRole('button', { name: '开始调整尺寸' })).not.toBeInTheDocument();
    expect(view.container.querySelector('.react-flow__node')).toHaveStyle({
      width: '400px',
      height: '266px',
    });
    expect(onResizeStart).not.toHaveBeenCalled();
  });

  it('复刻节点未选中且未悬浮时保留独立标识与下一步提示，普通视频不显示', async () => {
    const node = makeNode({
      mediaType: 'video',
      label: '短视频复刻',
      videoMode: 'omni_reference',
      videoRecreation: {
        version: 1,
        source: { assetId: 'clip', assetVersion: 2, name: '原视频' },
        bindings: [],
      },
    });
    const checkPlayback = mockRecreationPlayback();
    const view = renderNode(node);
    const badge = view.container.querySelector('.flow-node-recreation-badge');
    expect(badge).toHaveTextContent('短视频复刻');
    expect(badge?.querySelector('.lucide-clapperboard')).not.toBeNull();
    expect(badge?.closest('.flow-node-floating-controls')).toBeNull();
    expect(view.container.querySelector('.flow-asset-node')).not.toHaveClass('is-selected');
    await checkPlayback(view.container);
    view.unmount();
    const ordinary = renderNode(makeNode({ mediaType: 'video' }));
    expect(ordinary.container.querySelector('.flow-node-recreation-badge')).toBeNull();
    expect(screen.queryByText('再次点击节点，打开复刻编辑器')).not.toBeInTheDocument();
  });

  it('复刻节点已有结果仍显示专属标识，不把空态引导盖在视频上', () => {
    const view = renderNode(
      makeNode({
        mediaType: 'video',
        label: '短视频复刻',
        manualOutput: true,
        assetId: 'result',
        contentUrl: '/demo/video.mp4',
        mimeType: 'video/mp4',
        videoRecreation: {
          version: 1,
          source: { assetId: 'clip', assetVersion: 2, name: '原视频' },
          bindings: [],
        },
      }),
    );
    expect(view.container.querySelector('.flow-node-recreation-badge')).toHaveTextContent(
      '短视频复刻',
    );
    expect(view.container.querySelector('video')).not.toBeNull();
    expect(screen.queryByText('点击节点，按流程开始复刻')).not.toBeInTheDocument();
  });

  it.each([
    { label: '图片', mimeType: 'image/png', element: 'img', extension: 'png' },
    { label: '视频', mimeType: 'video/mp4', element: 'video', extension: 'mp4' },
  ])(
    '复刻生成成功后在原节点回显$label，媒体加载不改变用户尺寸',
    async ({ mimeType, element, extension }) => {
      const node = makeNode({
        mediaType: 'video',
        label: '短视频复刻',
        runStatus: 'running',
        videoRecreation: {
          version: 1,
          source: { assetId: 'clip', assetVersion: 2, name: '参考视频' },
          bindings: [],
        },
      });
      node.width = 400;
      node.height = 266;
      const onResizeStart = vi.fn();
      const scene = (data: AssetFlowNode['data']) => (
        <NodeResizeStartContext.Provider value={onResizeStart}>
          <div className="react-flow__node" style={{ width: node.width, height: node.height }}>
            <AssetNode
              {...({
                id: node.id,
                data,
                width: node.width,
                height: node.height,
              } as NodeProps<AssetFlowNode>)}
            />
          </div>
        </NodeResizeStartContext.Provider>
      );
      const checkPlayback = mockRecreationPlayback();
      const view = render(scene(node.data));
      await checkPlayback(view.container);
      const resultAsset = {
        assetId: 'generated-result',
        version: 3,
        mimeType,
        contentUrl: `https://assets.example/generated-result/versions/3/result.${extension}`,
      };

      view.rerender(scene({ ...node.data, runStatus: 'succeeded', resultAsset }));

      const surface = view.container.querySelector<HTMLElement>('.flow-asset-node')!;
      const frameInset = () => surface.style.getPropertyValue('--flow-node-preview-inset-y');
      const horizontalInset = () => surface.style.getPropertyValue('--flow-node-preview-inset-x');
      expect(frameInset()).toBe('');
      expect(horizontalInset()).toBe('');
      const media = view.container.querySelector(`.flow-node-preview ${element}`)!;
      if (element === 'video') {
        expect(media).not.toHaveAttribute('src');
        fireEvent.click(screen.getByRole('button', { name: '播放视频' }));
      }
      expect(media).toHaveAttribute('src', resultAsset.contentUrl);
      if (element === 'img') {
        Object.defineProperties(media, {
          naturalWidth: { value: 3840 },
          naturalHeight: { value: 2160 },
        });
        fireEvent.load(media);
      } else {
        Object.defineProperties(media, {
          videoWidth: { value: 3840 },
          videoHeight: { value: 2160 },
        });
        fireEvent.loadedMetadata(media);
      }
      expect(Number.parseFloat(frameInset())).toBeCloseTo(20.0625);
      expect(horizontalInset()).toBe('');
      expect(surface).not.toHaveAttribute('data-preview-compact-controls');
      expect(surface.style.width).toBe('');
      expect(surface.style.height).toBe('');
      expect(screen.getByLabelText('运行成功')).toBeInTheDocument();
      expect(view.container.querySelector('.flow-node-recreation-badge')).toHaveTextContent(
        '短视频复刻',
      );
      expect(screen.queryByText('点击节点，按流程开始复刻')).not.toBeInTheDocument();
      expect(view.container.querySelector('.react-flow__node')).toHaveStyle({
        width: '400px',
        height: '266px',
      });
      expect(onResizeStart).not.toHaveBeenCalled();
      expect(node.data.mediaType).toBe('video');
      expect(node).toMatchObject({ width: 400, height: 266 });
      view.rerender(
        scene({
          ...node.data,
          runStatus: 'succeeded',
          resultAsset: {
            ...resultAsset,
            version: 4,
            contentUrl: resultAsset.contentUrl.replace('/versions/3/', '/versions/4/'),
          },
        }),
      );
      expect(frameInset()).toBe('');
    },
  );

  it('使用已加载的视频封面尺寸贴近画面，无需预载原视频', async () => {
    viewportMock.zoom = 0.9;
    const checkPlayback = mockRecreationPlayback();
    const posterImage = document.createElement('img');
    Object.defineProperties(posterImage, {
      naturalWidth: { value: 640 },
      naturalHeight: { value: 360 },
    });
    vi.stubGlobal('Image', function () {
      return posterImage;
    });
    const node = makeNode({
      mediaType: 'video',
      videoRecreation: {
        version: 1,
        source: { assetId: 'clip', assetVersion: 2, name: '参考视频' },
        bindings: [],
      },
    });
    const scene = (data: AssetFlowNode['data']) => (
      <AssetNode
        {...({ id: node.id, data, width: 400, height: 266 } as NodeProps<AssetFlowNode>)}
      />
    );
    const { container, rerender } = render(scene(node.data));
    const surface = container.querySelector<HTMLElement>('.flow-asset-node')!;
    const frameInset = () => surface.style.getPropertyValue('--flow-node-preview-inset-y');
    const horizontalInset = () => surface.style.getPropertyValue('--flow-node-preview-inset-x');
    await waitFor(() => expect(posterImage).toHaveAttribute('src', 'blob:node-thumbnail'));
    expect(frameInset()).toBe('');
    expect(horizontalInset()).toBe('');
    fireEvent.load(posterImage);
    expect(Number.parseFloat(frameInset())).toBeCloseTo(20.0625);
    expect(horizontalInset()).toBe('');
    expect(updateNodeInternalsMock).not.toHaveBeenCalled();
    await checkPlayback(container);
    const video = container.querySelector('video')!;
    Object.defineProperties(video, {
      videoWidth: { value: 360 },
      videoHeight: { value: 640 },
    });
    fireEvent.loadedMetadata(video);
    expect(frameInset()).toBe('');
    expect(Number.parseFloat(horizontalInset())).toBeCloseTo(124.75);
    expect(updateNodeInternalsMock).toHaveBeenCalledExactlyOnceWith(node.id);
    fireEvent.loadedMetadata(video);
    expect(updateNodeInternalsMock).toHaveBeenCalledTimes(1);
    expect(surface).toHaveAttribute('data-preview-compact-controls', 'true');
    const controls = container.querySelector<HTMLElement>('.node-video-controls')!;
    expect(within(controls).getByRole('slider', { name: '视频播放进度' })).toBeInTheDocument();
    expect(within(controls).getByText('0:00 / 0:00')).toBeInTheDocument();
    expect(within(controls).getByRole('button', { name: /静音/ })).toBeInTheDocument();
    expect(within(controls).getByRole('button', { name: '切换原画' })).toBeInTheDocument();
    expect(surface.querySelector('.artifact-preview-open-button')).toBeNull();
    expect(surface.style.width).toBe('');
    expect(surface.style.height).toBe('');

    rerender(
      scene({
        ...node.data,
        videoRecreation: {
          version: 1,
          source: { assetId: 'clip', assetVersion: 3, name: '参考视频' },
          bindings: [],
        },
      }),
    );
    expect(horizontalInset()).toBe('');
    expect(frameInset()).toBe('');
    expect(updateNodeInternalsMock).toHaveBeenCalledTimes(2);
    expect(surface).not.toHaveAttribute('data-preview-compact-controls');
  });

  it('大画布缩放时保持预览挂载且不挂载未选中悬浮操作栏，保留场记板标识', () => {
    viewportMock.zoom = 0.2;
    const node = makeNode({
      mediaType: 'video',
      label: '短视频复刻',
      videoRecreation: {
        version: 1,
        source: { assetId: 'clip', assetVersion: 2, name: '原视频' },
        bindings: [],
      },
    });
    const view = render(
      <CanvasPerformanceContext.Provider value={true}>
        <AssetNode
          {...({
            id: node.id,
            data: node.data,
            selected: false,
            positionAbsoluteX: 100,
            positionAbsoluteY: 100,
            width: 400,
            height: 266,
          } as NodeProps<AssetFlowNode>)}
        />
      </CanvasPerformanceContext.Provider>,
    );
    expect(view.container.querySelector('.flow-asset-node')).toHaveAttribute(
      'data-render-detail',
      'full',
    );
    expect(view.container.querySelector('.flow-node-floating-controls')).toBeNull();
    expect(view.container.querySelector('.flow-node-recreation-badge')).toHaveTextContent(
      '短视频复刻',
    );
  });

  it('悬浮按钮整项 hover 显示简述，仍直接位于操作栏且不继承描边按钮', async () => {
    const user = userEvent.setup();
    renderNode(
      makeNode({
        label: '产品图',
        mediaType: 'image',
        assetId: 'asset-1',
        contentUrl: '/assets/1',
      }),
      undefined,
      vi.fn(),
      undefined,
      false,
      vi.fn(),
      vi.fn(),
      {
        content: { upload: vi.fn(), saveText: vi.fn() },
        editImage: vi.fn(),
        openPrompt: vi.fn(),
      },
    );
    const toolbar = screen.getByRole('group', { name: '节点操作：产品图' });
    for (const removedName of [
      '重命名节点：产品图',
      '拖动移动节点',
      '查看生成提示词：产品图',
      '修改图片：产品图',
    ]) {
      expect(within(toolbar).queryByRole('button', { name: removedName })).toBeNull();
    }
    for (const [name, hint] of [
      ['查看节点信息', '查看节点类型、运行状态与资源信息'],
      ['停用节点', '停用后不参与生成，保留已有内容'],
      ['上传到节点：产品图', '上传本地文件并替换当前节点内容'],
      ['下载图片', '下载当前回显的图片文件'],
      ['删除节点：产品图', '删除当前节点及关联连线（支持撤销）'],
    ]) {
      const button = within(toolbar).getByRole('button', { name });
      expect(button.parentElement).toBe(toolbar);
      expect(button).toHaveClass('ant-btn-variant-text');
      expect(button).not.toHaveAttribute('title');
      await user.hover(button);
      const tooltip = await screen.findByRole('tooltip');
      expect(tooltip).toHaveTextContent(hint!);
      expect(button).toHaveAccessibleDescription(hint);
      expect(toolbar).not.toContainElement(tooltip);
      await user.unhover(button);
      await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    }
  });

  it('悬浮按钮键盘 focus 显示简述，不触发动作；耗时保持只读', async () => {
    const user = userEvent.setup();
    const onLabelChange = vi.fn();
    renderNode(makeNode(), undefined, undefined, undefined, false, onLabelChange);
    await user.tab();
    expect(screen.getByRole('button', { name: '重命名：文案生成' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: '编辑节点名称：文案生成' })).toHaveFocus();
    await user.tab();
    const infoButton = screen.getByRole('button', { name: '查看节点信息' });
    expect(infoButton).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      '查看节点类型、运行状态与资源信息',
    );
    expect(onLabelChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const duration = screen.getByLabelText('节点生成耗时');
    expect(duration.tagName).toBe('SPAN');
    expect(duration).toHaveAttribute('tabindex', '0');
    expect(screen.queryByRole('button', { name: '节点生成耗时' })).not.toBeInTheDocument();
    act(() => duration.focus());
    await waitFor(() =>
      expect(screen.getByRole('tooltip')).toHaveTextContent('查看节点本次生成的耗时'),
    );
    expect(duration).toHaveAccessibleDescription('查看节点本次生成的耗时');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    expect(duration).toHaveFocus();
  });

  it.each([false, true])('悬浮栏只执行按钮动作，不聚焦节点（大画布=%s）', async (largeCanvas) => {
    const user = userEvent.setup();
    const node = makeNode();
    const select = vi.fn();
    const wrapperClick = vi.fn();
    const toggle = vi.fn();
    const { container } = render(
      <div onClick={wrapperClick}>
        <CanvasPerformanceContext.Provider value={largeCanvas}>
          <NodeSelectionContext.Provider value={select}>
            <NodeEnabledContext.Provider value={toggle}>
              <NodeContentContext.Provider value={{ upload: vi.fn(), saveText: vi.fn() }}>
                <AssetNode
                  {...({
                    id: node.id,
                    data: node.data,
                    selected: false,
                  } as NodeProps<AssetFlowNode>)}
                />
              </NodeContentContext.Provider>
            </NodeEnabledContext.Provider>
          </NodeSelectionContext.Provider>
        </CanvasPerformanceContext.Provider>
      </div>,
    );

    fireEvent.focus(container.querySelector('.flow-asset-node')!);
    const toolbar = within(screen.getByRole('group', { name: '节点操作：文案生成' }));
    const toggleButton = toolbar.getByRole('button', { name: '停用节点' });
    expect(toggleButton).toHaveTextContent('停用');
    await user.click(toggleButton.querySelector('svg')!);
    expect(toggle).toHaveBeenCalledExactlyOnceWith(node.id, false);
    expect(toolbar.queryByText('移动')).toBeNull();
    await user.click(toolbar.getByText('上传'));
    expect(select).not.toHaveBeenCalled();
    expect(wrapperClick).not.toHaveBeenCalled();

    await user.click(container.querySelector('.flow-asset-node')!);
    expect(select).toHaveBeenCalledOnce();
    expect(wrapperClick).toHaveBeenCalledOnce();
  });

  it('桌面端去掉顶部移动按钮后直接通过节点卡片冒泡拖动，工具栏按钮仍阻止节点拖动', () => {
    const { container } = renderNode(makeNode());
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    expect(within(toolbar).queryByRole('button', { name: '拖动移动节点' })).toBeNull();
    const pointerDown = vi.fn();
    const mouseDown = vi.fn();
    const parent = container.parentElement!;
    parent.addEventListener('pointerdown', pointerDown);
    parent.addEventListener('mousedown', mouseDown);
    try {
      const nodeSurface = container.querySelector('.flow-asset-node')!;
      expect(nodeSurface.closest('.nodrag, .nopan')).toBeNull();
      expect(
        fireEvent.pointerDown(nodeSurface, { button: 0, pointerId: 1, pointerType: 'mouse' }),
      ).toBe(true);
      expect(fireEvent.mouseDown(nodeSurface, { button: 0 })).toBe(true);
      expect(pointerDown).toHaveBeenCalledOnce();
      expect(mouseDown).toHaveBeenCalledOnce();
      fireEvent.pointerDown(screen.getByRole('button', { name: '查看节点信息' }));
      expect(pointerDown).toHaveBeenCalledOnce();
    } finally {
      parent.removeEventListener('pointerdown', pointerDown);
      parent.removeEventListener('mousedown', mouseDown);
    }
  });

  it('运行中上传保持原生禁用且可悬停读原因，桌面悬浮栏隐藏修改图片入口', async () => {
    const user = userEvent.setup();
    const upload = vi.fn();
    const editImage = vi.fn();
    renderNode(
      makeNode({
        mediaType: 'image',
        assetId: 'asset-1',
        contentUrl: '/assets/1',
        runStatus: 'running',
      }),
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      { content: { upload, saveText: vi.fn() }, editImage },
    );
    expect(screen.queryByRole('button', { name: '修改图片：文案生成' })).toBeNull();
    const button = screen.getByRole('button', { name: '上传到节点：文案生成' });
    expect(button).toBeDisabled();
    await user.hover(button);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      '节点正在运行或保存，请稍后再上传',
    );
    await user.click(button);
    fireEvent.keyDown(button, { key: 'Enter', keyCode: 13, which: 13 });
    await user.unhover(button);
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    expect(upload).not.toHaveBeenCalled();
    expect(editImage).not.toHaveBeenCalled();
  });

  it('受理新运行后旧结果与旧耗时不再回显，手动版本不继承旧生成耗时', async () => {
    const base = makeNode({
      createdAt: '2026-09-15T09:30:00.000Z',
      assetId: 'asset-1',
      contentUrl: '/v1/assets/asset-1/versions/1/content',
      runStatus: 'running',
      nodeTiming: { nodeId: 'node_1', startedAt: new Date(Date.now() - 2_000).toISOString() },
      // 防御性断言：即使运行时字段残留旧成功结果的展示关联，受理新运行后也不能当作当前输出。
      resultAsset: {
        assetId: 'old-bound-result',
        version: 1,
        contentUrl: 'https://example.test/old-bound.png',
        mimeType: 'image/png',
      },
      resultTiming: {
        nodeId: 'node_1',
        startedAt: '2026-09-16T10:00:00.000Z',
        finishedAt: '2026-09-16T10:00:12.400Z',
        outcome: 'succeeded',
      },
    });
    const view = renderNode(base);
    expect(document.querySelector('.flow-node-preview img')).toBeNull();
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    expect(within(toolbar).queryByText('12秒')).not.toBeInTheDocument();
    expect(within(toolbar).getByText('耗时')).toBeInTheDocument();
    expect(within(toolbar).getByText('当前执行')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    const info = within(screen.getByRole('dialog', { name: '节点信息' }));
    expect(info.getByText('当前执行')).toBeInTheDocument();
    expect(info.queryByText('12秒')).not.toBeInTheDocument();
    expect(info.getByText('耗时', { selector: 'dt' }).nextElementSibling).toHaveTextContent(
      '未记录',
    );
    expect(info.getByText('结果回显时间').nextElementSibling).toHaveTextContent('未记录');
    expect(
      info.getByText('节点创建时间').nextElementSibling?.querySelector('time'),
    ).toHaveAttribute('datetime', '2026-09-15T09:30:00.000Z');
    view.rerender(
      <AssetNode
        {...({
          id: base.id,
          data: { ...base.data, manualOutput: true },
          selected: false,
        } as NodeProps<AssetFlowNode>)}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    expect(screen.queryByText('12秒')).not.toBeInTheDocument();
    const manualInfo = within(screen.getByRole('dialog', { name: '节点信息' }));
    expect(manualInfo.getByText('耗时', { selector: 'dt' }).nextElementSibling).toHaveTextContent(
      '未记录',
    );
    expect(manualInfo.getByText('结果回显时间').nextElementSibling).toHaveTextContent('未记录');
    expect(
      manualInfo.getByText('节点创建时间').nextElementSibling?.querySelector('time'),
    ).toHaveAttribute('datetime', '2026-09-15T09:30:00.000Z');
  });

  it('新生成失败不再回显旧结果，失败原因与本次耗时仍可见', async () => {
    const { container } = renderNode(
      makeNode({
        mediaType: 'image',
        runStatus: 'failed',
        runError: '供应商超时，未重发请求',
        nodeTiming: {
          nodeId: 'node_1',
          startedAt: '2026-09-17T00:00:00.000Z',
          finishedAt: '2026-09-17T00:00:03.000Z',
          outcome: 'failed',
        },
        resultAsset: {
          assetId: 'old-image',
          version: 1,
          contentUrl: 'https://example.test/old.png',
          mimeType: 'image/png',
        },
        resultTiming: {
          nodeId: 'node_1',
          startedAt: '2026-09-17T00:00:00.000Z',
          finishedAt: '2026-09-17T00:00:12.400Z',
          outcome: 'succeeded',
        },
      }),
    );
    // 受理新运行后旧结果已解绑：失败节点不把旧资产当作当前输出，旧版本仍可在运行记录中查看。
    expect(container.querySelector('.flow-node-preview img')).toBeNull();
    expect(screen.getByLabelText('运行失败')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    const info = within(screen.getByRole('dialog', { name: '节点信息' }));
    expect(info.getByRole('alert')).toHaveTextContent('供应商超时，未重发请求');
    expect(info.queryByText('12秒')).not.toBeInTheDocument();
    expect(info.getByText('耗时', { selector: 'dt' }).nextElementSibling).toHaveTextContent('3秒');
    expect(info.getByText('结果回显时间').nextElementSibling).toHaveTextContent('未记录');
  });

  it('失败视频不再保留旧预览，仍并排显示获取资源和重试生成', async () => {
    const onRecover = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const { container } = renderNode(
      makeNode({
        mediaType: 'video',
        runStatus: 'failed',
        upstreamTaskId: 'platform-original',
        runError: '供应商超时，未重发请求',
        resultAsset: {
          assetId: 'old-video',
          version: 1,
          contentUrl: 'https://example.test/old.mp4',
          mimeType: 'video/mp4',
        },
      }),
      onRetry,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {},
      onRecover,
    );

    expect(container.querySelector('video')).toBeNull();
    expect(screen.getByRole('button', { name: '获取资源' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试生成' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '获取资源' }));
    await waitFor(() => expect(onRecover).toHaveBeenCalledExactlyOnceWith('node_1'));
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('节点信息显示上游任务 ID，并允许失败视频按原任务查询资源', async () => {
    const onRecover = vi.fn().mockResolvedValue(undefined);
    renderNode(
      makeNode({
        mediaType: 'video',
        runStatus: 'failed',
        upstreamTaskId: 'platform-original',
      }),
      vi.fn(),
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {},
      onRecover,
    );

    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    const dialog = within(screen.getByRole('dialog', { name: '节点信息' }));
    expect(dialog.getByText('上游任务 ID').nextElementSibling).toHaveTextContent(
      'platform-original',
    );
    await userEvent.click(dialog.getByRole('button', { name: '查询上游任务' }));
    await waitFor(() => expect(onRecover).toHaveBeenCalledExactlyOnceWith('node_1'));
  });

  it('取消视频任务后不保留旧预览，只显示重试生成', () => {
    const onRecover = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const { container } = renderNode(
      makeNode({
        mediaType: 'video',
        runStatus: 'cancelled',
        resultAsset: {
          assetId: 'old-video',
          version: 1,
          contentUrl: 'https://example.test/old.mp4',
          mimeType: 'video/mp4',
        },
      }),
      onRetry,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {},
      onRecover,
    );

    expect(container.querySelector('video')).toBeNull();
    expect(screen.queryByRole('button', { name: '获取资源' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试生成' })).toBeInTheDocument();
  });

  it('成功视频即使产物缺失也不承诺只读获取', () => {
    const onRecover = vi.fn();
    const onRetry = vi.fn();
    renderNode(
      makeNode({
        mediaType: 'video',
        runStatus: 'succeeded',
        resultAsset: {
          assetId: 'remote_missing',
          mimeType: 'video/mp4',
        },
      }),
      onRetry,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {},
      onRecover,
    );

    expect(screen.queryByRole('button', { name: '获取资源' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试生成' })).toBeInTheDocument();
  });

  it.each([
    ['无产物', { runStatus: 'failed' as const, runError: '运行失败' }],
    [
      '无可用预览',
      {
        runStatus: 'failed' as const,
        resultAsset: { assetId: 'remote_missing', mimeType: 'video/mp4' },
      },
    ],
  ])('%s状态的获取与重试在进行中互斥且完成后恢复', async (_label, overrides) => {
    let resolveRecover!: () => void;
    const onRecover = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRecover = resolve;
        }),
    );
    const onRetry = vi.fn();
    renderNode(
      makeNode({ mediaType: 'video', upstreamTaskId: 'platform-original', ...overrides }),
      onRetry,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {},
      onRecover,
    );

    const recover = screen.getByRole('button', { name: '获取资源' });
    const retry = screen.getByRole('button', { name: '重试生成' });
    await userEvent.click(recover);
    expect(recover).toBeDisabled();
    expect(retry).toBeDisabled();
    expect(onRetry).not.toHaveBeenCalled();
    resolveRecover();
    await waitFor(() => expect(recover).toBeEnabled());
    expect(retry).toBeEnabled();
  });

  it('获取原资源失败时显示错误且不触发重试生成', async () => {
    const onRecover = vi.fn().mockRejectedValue(new Error('原任务查询失败'));
    const onRetry = vi.fn();
    renderNode(
      makeNode({
        mediaType: 'video',
        runStatus: 'failed',
        upstreamTaskId: 'platform-original',
        resultAsset: {
          assetId: 'old-video',
          version: 1,
          contentUrl: 'https://example.test/old.mp4',
          mimeType: 'video/mp4',
        },
      }),
      onRetry,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {},
      onRecover,
    );
    await userEvent.click(screen.getByRole('button', { name: '获取资源' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('原任务查询失败'));
    expect(onRecover).toHaveBeenCalledExactlyOnceWith('node_1');
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('图片任务失败时不提供视频专用获取入口', () => {
    renderNode(
      makeNode({ mediaType: 'image', runStatus: 'failed' }),
      vi.fn(),
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {},
      vi.fn(),
    );
    expect(screen.queryByRole('button', { name: '获取资源' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试生成' })).toBeInTheDocument();
  });

  it('运行节点卡片共享单个执行时钟，悬停与聚焦不重复创建定时器，卸载时释放', () => {
    const interval = vi.spyOn(window, 'setInterval');
    const clearInterval = vi.spyOn(window, 'clearInterval');
    const { container, unmount } = renderNode(
      makeNode({
        runStatus: 'running',
        nodeTiming: { nodeId: 'node_1', startedAt: new Date().toISOString() },
      }),
    );
    const asset = container.querySelector('.flow-asset-node')!;
    expect(interval).toHaveBeenCalledTimes(1);
    fireEvent.mouseEnter(asset);
    fireEvent.mouseLeave(asset);
    fireEvent.focus(screen.getByRole('button', { name: '查看节点信息' }));
    fireEvent.blur(screen.getByRole('button', { name: '查看节点信息' }), {
      relatedTarget: document.body,
    });
    expect(interval).toHaveBeenCalledTimes(1);
    expect(clearInterval).not.toHaveBeenCalled();
    unmount();
    expect(clearInterval).toHaveBeenCalledTimes(1);
    interval.mockRestore();
    clearInterval.mockRestore();
  });

  it('桌面悬浮栏隐藏提示词按钮，信息面板保留查看生成提示词入口', async () => {
    const openPrompt = vi.fn();
    const selectNode = vi.fn();
    const node = makeNode();
    render(
      <NodePromptContext.Provider value={openPrompt}>
        <NodeSelectionContext.Provider value={selectNode}>
          <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />
        </NodeSelectionContext.Provider>
      </NodePromptContext.Provider>,
    );
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    expect(within(toolbar).queryByRole('button', { name: '查看生成提示词：文案生成' })).toBeNull();
    expect(within(toolbar).getByLabelText('节点生成耗时')).toHaveTextContent('未记录');

    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    await userEvent.click(
      within(screen.getByRole('dialog', { name: '节点信息' })).getByRole('button', {
        name: '查看生成提示词：文案生成',
      }),
    );
    expect(openPrompt).toHaveBeenCalledExactlyOnceWith(node.id);
    expect(selectNode).not.toHaveBeenCalled();
  });

  it.each([0.25, 0.5, 1, 2])('文本悬浮卡片抵消 %s 倍画布缩放', (zoom) => {
    viewportMock.zoom = zoom;
    renderNode(makeNode());
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    fireEvent.focus(within(toolbar).getByRole('button', { name: '查看节点信息' }));
    expect(toolbar.style.getPropertyValue('--flow-node-zoom')).toBe(String(zoom));
    expect(toolbar.style.getPropertyValue('--flow-node-inverse-zoom')).toBe(String(1 / zoom));
  });

  it('悬浮栏超出画布左上角时只平移操作栏，不写入节点尺寸', () => {
    const node = makeNode();
    const view = render(
      <div className="react-flow">
        <div className="react-flow__node">
          <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />
        </div>
      </div>,
    );
    const canvas = view.container.querySelector('.react-flow')!;
    const asset = view.container.querySelector<HTMLElement>('.flow-asset-node')!;
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 260,
      top: 50,
      right: 1366,
      bottom: 900,
      width: 1106,
      height: 850,
    } as DOMRect);
    vi.spyOn(toolbar, 'getBoundingClientRect').mockReturnValue({
      left: 140,
      top: 30,
      right: 940,
      bottom: 76,
      width: 800,
      height: 46,
    } as DOMRect);
    fireEvent.focus(within(toolbar).getByRole('button', { name: '查看节点信息' }));
    expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-x')).toBe('128px');
    expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')).toBe('28px');
    expect(toolbar.style.getPropertyValue('--flow-node-toolbar-max-width')).toBe('1090px');
    expect(asset.style.width).toBe('');
    expect(asset.style.height).toBe('');
  });

  it('工具栏连续移动 60 次只保留一个观察器，每次先读边界再写改变的偏移', () => {
    const observer = mockToolbarResizeObserver();
    const node = makeNode();
    let x = 140;
    const scene = (selected: boolean) => (
      <div className="react-flow">
        <div className="react-flow__node" style={{ width: 210, height: 160 }}>
          <AssetNode
            {...({
              id: node.id,
              data: node.data,
              selected,
              positionAbsoluteX: x,
              positionAbsoluteY: 30,
            } as NodeProps<AssetFlowNode>)}
          />
        </div>
      </div>
    );
    const view = render(scene(false));
    const canvas = view.container.querySelector('.react-flow')!;
    const wrapper = view.container.querySelector<HTMLElement>('.react-flow__node')!;
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    const events: string[] = [];
    vi.spyOn(canvas, 'getBoundingClientRect').mockImplementation(() => {
      events.push('canvas');
      return new DOMRect(260, 50, 1106, 850);
    });
    const measure = vi.spyOn(toolbar, 'getBoundingClientRect').mockImplementation(() => {
      events.push('toolbar');
      return toolbarRect(toolbar, x, 30);
    });
    const setProperty = toolbar.style.setProperty.bind(toolbar.style);
    const write = vi
      .spyOn(toolbar.style, 'setProperty')
      .mockImplementation((name, value, priority) => {
        events.push('write:' + name + ':' + value);
        setProperty(name, value, priority);
      });
    view.rerender(scene(true));
    observer.notify();
    measure.mockClear();
    write.mockClear();
    events.length = 0;

    for (let frame = 1; frame <= 60; frame++) {
      x = 140 + frame;
      view.rerender(scene(true));
      expect(events.splice(0)).toEqual([
        'canvas',
        'toolbar',
        'write:--flow-node-toolbar-shift-x:' + (128 - frame) + 'px',
      ]);
    }
    expect(measure).toHaveBeenCalledTimes(60);
    expect(write).toHaveBeenCalledTimes(60);
    expect(observer.create).toHaveBeenCalledTimes(1);
    expect(observer.observe).toHaveBeenCalledTimes(3);
    expect(observer.disconnect).not.toHaveBeenCalled();
    expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')).toBe('28px');

    view.rerender(scene(true));
    expect(measure).toHaveBeenCalledTimes(60);
    observer.notify();
    fireEvent.transitionEnd(wrapper);
    expect(measure).toHaveBeenCalledTimes(62);
    expect(write).toHaveBeenCalledTimes(60);
    expect(wrapper.style.width).toBe('210px');
    expect(wrapper.style.height).toBe('160px');

    view.rerender(scene(false));
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
    const hiddenMeasureCount = measure.mock.calls.length;
    fireEvent.transitionEnd(wrapper);
    expect(measure).toHaveBeenCalledTimes(hiddenMeasureCount);
    view.rerender(scene(true));
    expect(observer.create).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(60);
    view.unmount();
    expect(observer.disconnect).toHaveBeenCalledTimes(2);
  });

  it('工具栏扣除已有屏幕偏移后可从四边回到内部，重复尺寸通知不累加避让', () => {
    const observer = mockToolbarResizeObserver();
    const node = makeNode();
    let left = 140;
    let top = 30;
    const view = render(
      <div className="react-flow">
        <div className="react-flow__node">
          <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />
        </div>
      </div>,
    );
    const canvas = view.container.querySelector('.react-flow')!;
    const asset = view.container.querySelector<HTMLElement>('.flow-asset-node')!;
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(260, 50, 1106, 850));
    vi.spyOn(toolbar, 'getBoundingClientRect').mockImplementation(() =>
      toolbarRect(toolbar, left, top),
    );
    fireEvent.focus(within(toolbar).getByRole('button', { name: '查看节点信息' }));
    const write = vi.spyOn(toolbar.style, 'setProperty');
    for (const [nextLeft, nextTop, shiftX, shiftY] of [
      [140, 30, 128, 28],
      [1300, 980, -742, -134],
      [300, 80, 0, 0],
      [140.25, 30.5, 127.75, 27.5],
    ]) {
      left = nextLeft;
      top = nextTop;
      observer.notify();
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-x')).toBe(shiftX + 'px');
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')).toBe(shiftY + 'px');
      write.mockClear();
      observer.notify();
      expect(write).not.toHaveBeenCalled();
    }
    expect(asset.style.width).toBe('');
    expect(asset.style.height).toBe('');
  });

  it('画布限宽变化先应用新宽度，再按工具栏换行后的高度约束边界', () => {
    const observer = mockToolbarResizeObserver();
    const node = makeNode();
    let canvasWidth = 1106;
    const view = render(
      <div className="react-flow">
        <div className="react-flow__node">
          <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />
        </div>
      </div>,
    );
    const canvas = view.container.querySelector('.react-flow')!;
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    vi.spyOn(canvas, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(260, 50, canvasWidth, 850),
    );
    vi.spyOn(toolbar, 'getBoundingClientRect').mockImplementation(() => {
      const width = Math.min(
        800,
        Number.parseFloat(toolbar.style.getPropertyValue('--flow-node-toolbar-max-width')),
      );
      const height = width < 800 ? 92 : 46;
      return toolbarRect(toolbar, 140, 76 - height, width, height);
    });
    fireEvent.focus(within(toolbar).getByRole('button', { name: '查看节点信息' }));
    const write = vi.spyOn(toolbar.style, 'setProperty');
    canvasWidth = 600;
    observer.notify();
    expect(toolbar.style.getPropertyValue('--flow-node-toolbar-max-width')).toBe('584px');
    expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')).toBe('74px');
    expect(write.mock.calls.map(([name]) => name)).toEqual([
      '--flow-node-toolbar-max-width',
      '--flow-node-toolbar-shift-y',
    ]);
    write.mockClear();
    observer.notify();
    expect(write).not.toHaveBeenCalled();
    canvasWidth = 1106;
    observer.notify();
    expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')).toBe('28px');
    expect(observer.create).toHaveBeenCalledTimes(1);
  });

  it('41 个隐藏悬浮栏节点不因平移或缩放重渲染，显示时读取当前倍率', () => {
    const onRender = vi.fn();
    const view = render(
      <>
        {Array.from({ length: 41 }, (_, index) => {
          const node = makeNode({ label: '节点 ' + index });
          const id = 'node-' + index;
          return (
            <Profiler key={id} id={id} onRender={onRender}>
              <AssetNode
                {...({ id, data: node.data, selected: false } as NodeProps<AssetFlowNode>)}
              />
            </Profiler>
          );
        })}
      </>,
    );
    onRender.mockClear();
    updateViewport({ x: 120, y: -40 });
    expect(onRender).not.toHaveBeenCalled();
    updateViewport({ zoom: 0.5 });
    expect(onRender).not.toHaveBeenCalled();
    const nodes = view.container.querySelectorAll<HTMLElement>('.flow-asset-node');
    fireEvent.focus(within(nodes[0]).getByRole('button', { name: '查看节点信息' }));
    const toolbar = nodes[0].querySelector<HTMLElement>('.flow-node-floating-controls');
    expect(toolbar?.style.getPropertyValue('--flow-node-inverse-zoom')).toBe('2');
    onRender.mockClear();
    updateViewport({ zoom: 0.25 });
    expect(onRender).toHaveBeenCalledTimes(1);
    expect(toolbar?.style.getPropertyValue('--flow-node-inverse-zoom')).toBe('4');
  });

  it('悬停未选中节点时不会启动操作卡测量或观察视口变化', () => {
    const observer = mockToolbarResizeObserver();
    const node = makeNode();
    const view = render(
      <div className="react-flow">
        <div className="react-flow__node">
          <AssetNode
            {...({ id: node.id, data: node.data, selected: false } as NodeProps<AssetFlowNode>)}
          />
        </div>
      </div>,
    );
    const asset = view.container.querySelector<HTMLElement>('.flow-asset-node')!;
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    const measure = vi
      .spyOn(toolbar, 'getBoundingClientRect')
      .mockImplementation(() => toolbarRect(toolbar, 300, 80));
    fireEvent.mouseEnter(asset);
    expect(asset).not.toHaveAttribute('data-toolbar-hovered');
    expect(measure).not.toHaveBeenCalled();
    expect(observer.create).not.toHaveBeenCalled();
    updateViewport({ x: -180, y: -50, zoom: 0.5 });
    expect(measure).not.toHaveBeenCalled();
    expect(observer.create).not.toHaveBeenCalled();
    fireEvent.mouseLeave(asset);
    updateViewport({ x: -200, y: -60 });
    expect(measure).not.toHaveBeenCalled();
    expect(observer.create).not.toHaveBeenCalled();
  });

  it.each(['focusWithin', 'selected'] as const)(
    '%s 可见悬浮栏随视口平移重新约束，隐藏后停止平移订阅',
    (visibility) => {
      const node = makeNode();
      /** 只切换选中状态，不重建节点或更改尺寸。 */
      const scene = (selected: boolean) => (
        <div className="react-flow">
          <div className="react-flow__node">
            <AssetNode
              {...({ id: node.id, data: node.data, selected } as NodeProps<AssetFlowNode>)}
            />
          </div>
        </div>
      );
      const view = render(scene(false));
      const canvas = view.container.querySelector('.react-flow')!;
      const asset = view.container.querySelector<HTMLElement>('.flow-asset-node')!;
      const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
      const button = within(toolbar).getByRole('button', { name: '查看节点信息' });
      vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
        left: 260,
        top: 50,
        right: 1366,
        bottom: 900,
        width: 1106,
        height: 850,
      } as DOMRect);
      const measure = vi
        .spyOn(toolbar, 'getBoundingClientRect')
        .mockImplementation(() =>
          toolbarRect(
            toolbar,
            300 * viewportMock.zoom + viewportMock.x,
            80 * viewportMock.zoom + viewportMock.y,
          ),
        );
      if (visibility === 'focusWithin') fireEvent.focus(button);
      else view.rerender(scene(true));
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-x')).toBe('0px');
      updateViewport({ x: -180, y: -50 });
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-x')).toBe('148px');
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')).toBe('28px');
      updateViewport({ x: 1000, y: 900 });
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-x')).toBe('-742px');
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')).toBe('-134px');
      updateViewport({ x: 0, y: 0, zoom: 0.5 });
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-x')).toBe('118px');
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')).toBe('18px');
      updateViewport({ zoom: 2 });
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-x')).toBe('-42px');
      expect(toolbar.style.getPropertyValue('--flow-node-toolbar-shift-y')).toBe('0px');
      expect(asset.style.width).toBe('');
      expect(asset.style.height).toBe('');
      if (visibility === 'focusWithin') fireEvent.blur(button, { relatedTarget: document.body });
      else view.rerender(scene(false));
      const count = measure.mock.calls.length;
      updateViewport({ x: 1100, y: 1000 });
      expect(measure).toHaveBeenCalledTimes(count);
    },
  );

  it('悬浮栏一开始就同时显示图标和功能简述', () => {
    renderNode(makeNode(), undefined, vi.fn(), undefined, false, vi.fn(), vi.fn());
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    expect(toolbar).not.toHaveClass('is-spacious');
    expect(within(toolbar).queryByRole('button', { name: '重命名节点：文案生成' })).toBeNull();
    expect(within(toolbar).queryByRole('button', { name: '拖动移动节点' })).toBeNull();
    expect(screen.getByRole('button', { name: '查看节点信息' })).toHaveTextContent('信息');
    expect(screen.getByRole('button', { name: '删除节点：文案生成' })).toHaveTextContent('删除');
  });

  it.each([
    ['image', '下载图片'],
    ['video', '下载视频'],
    ['text', '下载文字'],
    ['audio', '下载音频'],
  ] as const)('没有内容的 %s 节点禁用下载按钮', async (mediaType, name) => {
    const user = userEvent.setup();
    renderNode(makeNode({ mediaType }));
    const button = screen.getByRole('button', { name });
    expect(button).toBeDisabled();
    await user.hover(button);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('暂无可下载内容');
    expect(button).toHaveAccessibleDescription('暂无可下载内容');
    await user.click(button);
    expect(fetchNodeAssetDownload).not.toHaveBeenCalled();
  });

  it('视频回显后节点预览不拦截拖拽', () => {
    const { container } = renderNode(
      makeNode({
        mediaType: 'video',
        mimeType: 'video/mp4',
        assetId: 'video',
        contentUrl: 'https://assets.example/video.mp4',
      }),
    );
    expect(container.querySelector('.artifact-preview-video-shell')).not.toHaveClass('nodrag');
    expect(container.querySelector('video')).not.toHaveAttribute('controls');
  });

  it('来源音频节点仅播放器带边框，波形和播放控件隔离操作，留白可拖动', () => {
    const { container } = renderNode(
      makeNode({
        mediaType: 'audio',
        mode: 'source',
        mimeType: 'audio/mpeg',
        assetId: 'source_audio',
        contentUrl: 'https://assets.example/audio.mp3',
      }),
    );
    const shell = container.querySelector('.artifact-preview-audio-shell')!;
    const audio = shell.querySelector('audio')!;
    expect(shell.closest('.nodrag, .nopan')).toBeNull();
    expect(shell.closest('.flow-asset-node')).toHaveAttribute('data-media-type', 'audio');
    expect(audio).not.toHaveAttribute('controls');
    const play = screen.getByRole('button', { name: '播放音频' });
    const slider = screen.getByRole('slider', { name: '音频播放进度' });
    for (const control of [play, slider]) expect(control).toHaveClass('nodrag', 'nopan', 'nowheel');
    const pointerDown = vi.fn();
    const parent = container.parentElement!;
    parent.addEventListener('pointerdown', pointerDown);
    try {
      fireEvent.pointerDown(play);
      fireEvent.pointerDown(slider);
      expect(pointerDown).not.toHaveBeenCalled();
      fireEvent.pointerDown(shell, { button: 0, pointerId: 1, pointerType: 'mouse' });
      expect(pointerDown).toHaveBeenCalledOnce();
      expect(screen.queryByRole('button', { name: '拖动移动节点' })).toBeNull();
    } finally {
      parent.removeEventListener('pointerdown', pointerDown);
    }
  });

  it('在音频节点波形内裁剪冻结版本，操作隔离画布且保存为新节点', async () => {
    const trimAudio = vi.fn<NodeAudioTrimHandler>().mockResolvedValue(undefined);
    const node = makeNode({
      mediaType: 'audio',
      mode: 'source',
      mimeType: 'audio/mpeg',
      assetId: 'source_audio',
      contentUrl: '/v1/assets/source_audio/versions/3/content',
    });
    const { container } = renderNode(
      node,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      {
        trimAudio,
      },
    );
    const action = screen.getByRole('button', { name: '裁剪音频' });
    expect(action).toHaveAttribute('aria-expanded', 'false');
    const originalAudio = container.querySelector('audio')!;
    const originalWave = container.querySelector('.audio-waveform-body')!;
    Object.defineProperty(originalAudio, 'duration', { value: 12.345, configurable: true });
    fireEvent.loadedMetadata(originalAudio);
    originalAudio.currentTime = 2;
    fireEvent.timeUpdate(originalAudio);
    fireEvent.click(action);
    const group = screen.getByRole('group', { name: '裁剪音频' });
    expect(container.querySelector('.flow-asset-node')).toContainElement(group);
    expect(group).toHaveClass('nodrag', 'nopan', 'nowheel');
    expect(group).toHaveFocus();
    expect(action).toHaveAttribute('aria-expanded', 'true');
    expect(action).toHaveAccessibleName('退出裁剪');
    expect(screen.queryByRole('dialog', { name: '裁剪音频' })).not.toBeInTheDocument();

    const audio = group.querySelector('audio')!;
    expect(audio.src).toMatch(/\/source_audio\/versions\/3\/content$/);
    expect(audio).toBe(originalAudio);
    expect(audio.currentTime).toBe(2);
    expect(group.querySelector('.audio-waveform-body')).toBe(originalWave);
    expect(group.querySelector('.audio-trim-header')).toBeNull();
    expect(within(group).getByRole('button', { name: '关闭音频裁剪' })).toBeEnabled();
    const wave = within(group.querySelector<HTMLElement>('.audio-waveform-body')!);
    const start = wave.getByRole('slider', { name: '选段开始' });
    expect(wave.getByRole('slider', { name: '选段结束' })).toBeInTheDocument();
    const pointerDown = vi.fn();
    const parent = container.parentElement!;
    parent.addEventListener('pointerdown', pointerDown);
    try {
      fireEvent.pointerDown(start);
      expect(pointerDown).not.toHaveBeenCalled();
    } finally {
      parent.removeEventListener('pointerdown', pointerDown);
    }

    fireEvent.change(within(group).getByRole('spinbutton', { name: '开始（秒）' }), {
      target: { value: '1.234' },
    });
    fireEvent.change(within(group).getByRole('spinbutton', { name: '结束（秒）' }), {
      target: { value: '3.567' },
    });
    fireEvent.click(within(group).getByRole('button', { name: '保存为新节点' }));
    expect(trimAudio).toHaveBeenCalledExactlyOnceWith(
      node.id,
      expect.objectContaining({ id: 'source_audio', latestVersion: 3 }),
      expect.any(AbortSignal),
      { startMs: 1234, endMs: 3567 },
    );
    await waitFor(() => expect(group).not.toHaveAttribute('aria-label', '裁剪音频'));
    expect(action).toHaveAccessibleName('裁剪音频');
    expect(container.querySelector('audio')).toBe(originalAudio);
    expect(container.querySelector('.audio-waveform-body')).toBe(originalWave);
    expect(screen.getByRole('button', { name: '播放音频' })).toBeEnabled();
  });

  it('成功产物在悬浮栏提供无密码分享，点击才创建当前冻结版本', async () => {
    const apiFetch = vi.spyOn(auth, 'apiFetch').mockResolvedValue(
      Response.json({
        token: 'node-share-token',
        version: 3,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    );
    renderNode(
      makeNode({
        mediaType: 'video',
        runStatus: 'succeeded',
        resultAsset: {
          assetId: 'generated_video',
          version: 3,
          mimeType: 'video/mp4',
          contentUrl: 'https://assets.example/versions/3/content',
        },
      }),
    );
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    const share = within(toolbar).getByRole('button', { name: '分享当前版本' });
    expect(share).toHaveClass('flow-node-action-button', 'flow-node-share-button', 'nodrag');
    expect(share.parentElement).toBe(toolbar);
    expect(share).toHaveTextContent('分享');
    expect(screen.queryByLabelText('分享查看密码')).not.toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalled();
    await userEvent.click(share);
    expect(
      (await screen.findByRole('textbox', { name: '分享链接' })).getAttribute('value'),
    ).toContain('/share#token=node-share-token');
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch.mock.calls[0]?.[0]).toBe(
      'http://localhost:3000/v1/assets/generated_video/share',
    );
    expect(apiFetch.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ version: 3 }));
    expect(screen.getByText('查看保护：未设置密码')).toBeInTheDocument();
  });

  it.each([
    'draft',
    'queued',
    'preparing',
    'running',
    'processing',
    'archiving',
    'cancel_requested',
    'failed',
    'cancelled',
  ] as const)('%s 状态即使保留旧产物也不显示悬浮分享', (runStatus) => {
    renderNode(
      makeNode({
        mediaType: 'video',
        runStatus,
        resultAsset: {
          assetId: 'old_video',
          version: 1,
          mimeType: 'video/mp4',
          contentUrl: 'https://assets.example/versions/1/content',
        },
      }),
    );
    expect(screen.queryByRole('button', { name: '分享当前版本' })).not.toBeInTheDocument();
  });

  it('来源的冻结版本可分享，缺少版本或成功但缺少内容时隐藏入口', () => {
    const node = makeNode({
      mediaType: 'audio',
      mode: 'source',
      mimeType: 'audio/mpeg',
      assetId: 'source_audio',
      contentUrl: 'https://assets.example/versions/2/content',
    });
    const view = renderNode(node);
    expect(screen.getByRole('button', { name: '分享当前版本' })).toBeInTheDocument();
    view.rerender(
      <AssetNode
        {...({
          id: node.id,
          data: { ...node.data, contentUrl: 'https://assets.example/audio.mp3' },
        } as NodeProps<AssetFlowNode>)}
      />,
    );
    expect(screen.queryByRole('button', { name: '分享当前版本' })).not.toBeInTheDocument();
    view.rerender(
      <AssetNode
        {...({
          id: node.id,
          data: { ...node.data, contentUrl: undefined, runStatus: 'succeeded' },
        } as NodeProps<AssetFlowNode>)}
      />,
    );
    expect(screen.queryByRole('button', { name: '分享当前版本' })).not.toBeInTheDocument();
  });

  it.each(['inline_result', 'remote_result'])('%s 不是持久化资源，不显示悬浮分享', (assetId) => {
    renderNode(
      makeNode({
        mediaType: 'video',
        runStatus: 'succeeded',
        resultAsset: {
          assetId,
          version: 1,
          mimeType: 'video/mp4',
          contentUrl: 'https://assets.example/video.mp4',
        },
      }),
    );
    expect(screen.queryByRole('button', { name: '分享当前版本' })).not.toBeInTheDocument();
  });

  it('图片节点输入编辑器打开前点击不预览，打开后再次点击才预览', async () => {
    const node = makeNode({
      mediaType: 'image',
      mode: 'generate',
      assetId: 'image',
      mimeType: 'image/png',
      contentUrl: 'https://assets.example/image.png',
    });
    const view = renderNode(node);
    await userEvent.click(screen.getByRole('img'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    view.rerender(
      <NodeQuickEditorIdContext.Provider value={node.id}>
        <AssetNode
          {...({ id: node.id, data: node.data, selected: true } as NodeProps<AssetFlowNode>)}
        />
      </NodeQuickEditorIdContext.Provider>,
    );
    expect(view.container.querySelector('.artifact-preview-open-button')).toBeNull();
    await userEvent.click(view.container.querySelector('img')!);
    expect(await screen.findByRole('dialog', { name: '文案生成' })).toBeInTheDocument();
  });

  it.each([null, 'another-node'])(
    '多选中的图片不能通过选中状态绕过编辑器：%s',
    async (editorId) => {
      const node = makeNode({
        mediaType: 'image',
        assetId: 'image',
        mimeType: 'image/png',
        contentUrl: 'https://assets.example/image.png',
      });
      render(
        <NodeQuickEditorIdContext.Provider value={editorId}>
          <AssetNode
            {...({ id: node.id, data: node.data, selected: true } as NodeProps<AssetFlowNode>)}
          />
        </NodeQuickEditorIdContext.Provider>,
      );
      await userEvent.click(screen.getByRole('img'));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    },
  );

  it('来源图片首击打开输入编辑器，再次点击才预览', async () => {
    const node = {
      ...makeNode({
        mediaType: 'image',
        mode: 'source',
        assetId: 'image',
        mimeType: 'image/png',
        contentUrl: 'https://assets.example/image.png',
      }),
      id: 'source-image',
    };
    const view = renderNode(node);
    await userEvent.click(screen.getByRole('img'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    view.rerender(
      <NodeQuickEditorIdContext.Provider value={node.id}>
        <AssetNode
          {...({ id: node.id, data: node.data, selected: true } as NodeProps<AssetFlowNode>)}
        />
      </NodeQuickEditorIdContext.Provider>,
    );
    await userEvent.click(view.container.querySelector('img')!);
    expect(await screen.findByRole('dialog', { name: '文案生成' })).toBeInTheDocument();
  });

  it('来源视频首击选中，编辑器打开后再点画面预览，播放按钮独立工作', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const node = makeNode({
      mediaType: 'video',
      mode: 'source',
      assetId: 'video',
      mimeType: 'video/mp4',
      contentUrl: 'https://assets.example/video.mp4',
    });
    const select = vi.fn();
    const scene = (editorId: string | null) => (
      <NodeSelectionContext.Provider value={select}>
        <NodeQuickEditorIdContext.Provider value={editorId}>
          <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />
        </NodeQuickEditorIdContext.Provider>
      </NodeSelectionContext.Provider>
    );
    const view = render(scene(null));
    const video = view.container.querySelector('video')!;
    expect(view.container.querySelector('.artifact-preview-open-button')).toBeNull();
    await userEvent.click(video);
    expect(select).toHaveBeenCalledOnce();
    expect(video).not.toHaveAttribute('src');
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(scene(node.id));
    await userEvent.click(screen.getByRole('button', { name: '播放视频' }));
    expect(select).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(video);
    expect(await screen.findByRole('dialog', { name: '文案生成' })).toBeInTheDocument();
  });

  it.each([
    {
      label: '来源图片',
      data: {
        mode: 'source' as const,
        mediaType: 'image' as const,
        assetId: 'source-image',
        contentUrl: '/v1/assets/source-image/content',
      },
      assetId: 'source-image',
      url: '/v1/assets/source-image/content',
      buttonName: '下载图片',
    },
    {
      label: '指定结果版本',
      data: {
        mediaType: 'video' as const,
        resultAsset: { assetId: 'result-video', version: 3, mimeType: 'video/mp4' },
      },
      assetId: 'result-video',
      url: '/v1/assets/result-video/versions/3/content',
      buttonName: '下载视频',
    },
    {
      label: '文字来源',
      data: {
        mode: 'source' as const,
        mediaType: 'text' as const,
        mimeType: 'text/plain',
        assetId: 'source-text',
        contentUrl: '/v1/assets/source-text/content',
      },
      assetId: 'source-text',
      url: '/v1/assets/source-text/content',
      buttonName: '下载文字',
    },
    {
      label: '固定版本音频结果',
      data: {
        mediaType: 'audio' as const,
        resultAsset: { assetId: 'result-audio', version: 4, mimeType: 'audio/mpeg' },
      },
      assetId: 'result-audio',
      url: '/v1/assets/result-audio/versions/4/content',
      buttonName: '下载音频',
    },
    {
      label: '手动替换内容',
      data: {
        mediaType: 'image' as const,
        manualOutput: true,
        assetId: 'manual-image',
        contentUrl: '/v1/assets/manual-image/content',
        resultAsset: { assetId: 'old-image', version: 1 },
      },
      assetId: 'manual-image',
      url: '/v1/assets/manual-image/content',
      buttonName: '下载图片',
    },
  ])('下载 $label 与当前回显使用相同资产地址', async ({ data, assetId, url, buttonName }) => {
    vi.mocked(downloadNodeAsset).mockResolvedValueOnce(undefined);
    const node = makeNode(data);
    renderNode(node);

    await userEvent.click(screen.getByRole('button', { name: buttonName }));
    await waitFor(() =>
      expect(downloadNodeAsset).toHaveBeenCalledWith(
        expect.objectContaining({ id: assetId, contentUrl: url }),
        expect.objectContaining({
          node: { label: node.data.label },
          signal: expect.any(AbortSignal),
          ...(data.mediaType === 'video' ? { onProgress: expect.any(Function) } : {}),
        }),
      ),
    );
  });

  it('节点改名后快捷下载和预览下载都使用新名称和固定版本原件', async () => {
    const user = userEvent.setup();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const result = {
      assetId: 'video-result',
      version: 3,
      mimeType: 'video/mp4',
      contentUrl: 'https://assets.example/video-result.mp4',
    };
    const node = makeNode({
      mediaType: 'video',
      runStatus: 'succeeded',
      resultAsset: result,
    });
    const scene = (label: string) => (
      <NodeQuickEditorIdContext.Provider value={node.id}>
        <AssetNode
          {...({ id: node.id, data: { ...node.data, label } } as NodeProps<AssetFlowNode>)}
        />
      </NodeQuickEditorIdContext.Provider>
    );
    vi.mocked(downloadNodeAsset).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    const view = render(scene('旧名称'));
    view.rerender(scene('当前名称'));

    await user.click(screen.getByRole('button', { name: '下载视频' }));
    await user.click(view.container.querySelector('video')!);
    const viewer = await screen.findByRole('dialog', { name: '当前名称结果' });
    await user.click(within(viewer).getByRole('button', { name: '下载原文件' }));

    await waitFor(() => expect(downloadNodeAsset).toHaveBeenCalledTimes(2));
    for (const [asset, options] of vi.mocked(downloadNodeAsset).mock.calls) {
      expect(asset).toMatchObject({ id: result.assetId, latestVersion: result.version });
      expect(options?.node).toEqual({ label: '当前名称' });
    }
  });

  it.each([
    { label: '不同版本', history: { assetId: 'result-image', version: 1 } },
    { label: '缺少版本的旧记录', history: { assetId: 'result-image' } },
    { label: '无运行记录的旧结果', history: undefined },
    { label: '待更新的结果', history: undefined, stale: true },
    { label: '手动替换内容', history: { assetId: 'result-image', version: 3 }, manualOutput: true },
  ])('下载 $label 时使用当前节点名和回显版本', async ({ history, stale, manualOutput }) => {
    const node = makeNode({
      mediaType: 'image',
      mimeType: 'image/png',
      runStatus: 'succeeded',
      resultAsset: { assetId: 'result-image', version: 3, mimeType: 'image/png' },
      stale,
      ...(manualOutput && {
        manualOutput,
        assetId: 'result-image',
        contentUrl: '/v1/assets/result-image/versions/3/content',
      }),
    });
    const run = history
      ? ({
          status: 'succeeded',
          result: { asset: history },
        } as unknown as RunRecord)
      : undefined;
    mockThumbnail(640, 360);
    vi.mocked(downloadNodeAsset).mockResolvedValueOnce(undefined);
    render(
      <NodeRunContext.Provider value={run ? { [node.id]: run } : null}>
        <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />
      </NodeRunContext.Provider>,
    );

    await userEvent.click(screen.getByRole('button', { name: '下载图片' }));
    await waitFor(() =>
      expect(downloadNodeAsset).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: 'result-image',
          contentUrl: '/v1/assets/result-image/versions/3/content',
        }),
        expect.objectContaining({
          node: { label: node.data.label },
          signal: expect.any(AbortSignal),
        }),
      ),
    );
  });

  it('下载失败显示错误并允许重试', async () => {
    vi.mocked(downloadNodeAsset).mockRejectedValueOnce(new Error('下载失败（403），请重试'));
    renderNode(
      makeNode({
        mediaType: 'image',
        assetId: 'image',
        contentUrl: 'https://assets.example/image.png',
      }),
    );
    const button = screen.getByRole('button', { name: '下载图片' });
    await userEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('下载失败（403），请重试');
    expect(button).toBeEnabled();

    vi.mocked(downloadNodeAsset).mockResolvedValueOnce(undefined);
    await userEvent.click(button);
    await waitFor(() => expect(downloadNodeAsset).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('下载期间防止重复请求，切换结果取消旧下载', async () => {
    let resolveDownload!: () => void;
    vi.mocked(downloadNodeAsset).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDownload = resolve;
        }),
    );
    const node = makeNode({
      mediaType: 'video',
      assetId: 'video',
      contentUrl: 'https://assets.example/old.mp4',
    });
    const view = renderNode(node);
    const button = screen.getByRole('button', { name: '下载视频' });
    await userEvent.click(button);
    expect(button).toBeDisabled();
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('正在准备下载');
    expect(status).toHaveClass('flow-node-download-overlay');
    expect(status.querySelector('.flow-node-download-spinner.spin')).not.toBeNull();
    await userEvent.click(button);
    expect(downloadNodeAsset).toHaveBeenCalledTimes(1);
    const signal = vi.mocked(downloadNodeAsset).mock.calls[0][1]?.signal;

    view.rerender(
      <AssetNode
        {...({
          id: node.id,
          data: { ...node.data, contentUrl: 'https://assets.example/new.mp4' },
          selected: true,
        } as NodeProps<AssetFlowNode>)}
      />,
    );
    expect(signal?.aborted).toBe(true);
    resolveDownload();
    await waitFor(() => expect(screen.getByRole('button', { name: '下载视频' })).toBeEnabled());
  });

  it('桌面悬浮栏不再渲染重命名按钮，改由左上角编辑入口行内重命名且 Escape 取消草稿', async () => {
    const onLabelChange = vi.fn();
    const user = userEvent.setup();
    renderNode(makeNode(), undefined, undefined, undefined, false, onLabelChange);

    expect(screen.queryByRole('button', { name: '重命名节点：文案生成' })).toBeNull();
    await user.click(screen.getByRole('button', { name: '编辑节点名称：文案生成' }));
    const input = screen.getByRole('textbox', { name: '编辑节点名称' });
    await user.clear(input);
    await user.type(input, '尚未保存的名称');
    await user.keyboard('{Escape}');

    expect(onLabelChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '重命名节点' })).not.toBeInTheDocument();
  });

  it('将生成节点精简后的核心操作集中在唯一顶部栏', async () => {
    const onDelete = vi.fn();
    const user = userEvent.setup();
    const { container } = renderNode(
      makeNode({ mode: 'generate' }),
      undefined,
      vi.fn(),
      undefined,
      false,
      vi.fn(),
      onDelete,
    );

    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    expect(toolbar).toHaveClass('flow-node-floating-controls');
    expect(toolbar.querySelector('.flow-node-label')).toBeNull();
    expect(toolbar.querySelector('.flow-node-actions')).toBeNull();
    expect(within(toolbar).queryByRole('button', { name: '重命名节点：文案生成' })).toBeNull();
    expect(within(toolbar).queryByRole('button', { name: '拖动移动节点' })).toBeNull();
    expect(within(toolbar).getByRole('button', { name: '停用节点' })).toBeEnabled();
    expect(toolbar).toContainElement(screen.getByRole('button', { name: '查看节点信息' }));
    expect(screen.getByRole('button', { name: '查看节点信息' })).toHaveTextContent('信息');
    expect(screen.getByRole('button', { name: '删除节点：文案生成' })).toHaveTextContent('删除');
    for (const button of within(toolbar).getAllByRole('button')) {
      expect(button.parentElement).toBe(toolbar);
      expect(button).not.toHaveAttribute('title');
    }
    expect(container.querySelector('.flow-node-placeholder')).not.toContainElement(toolbar);
    expect(screen.getAllByRole('button', { name: '删除节点：文案生成' })).toHaveLength(1);
    expect(
      screen.getByRole('button', { name: '删除节点：文案生成' }).querySelector('svg'),
    ).toHaveAttribute('width', '18');
    await user.click(screen.getByRole('button', { name: '删除节点：文案生成' }));
    expect(onDelete).toHaveBeenCalledExactlyOnceWith('node_1');
  });

  it('通过左上角编辑入口保存新节点名称', async () => {
    const onLabelChange = vi.fn();
    const user = userEvent.setup();
    renderNode(makeNode(), undefined, undefined, undefined, false, onLabelChange);

    await user.click(screen.getByRole('button', { name: '编辑节点名称：文案生成' }));
    const input = screen.getByRole('textbox', { name: '编辑节点名称' });
    await user.clear(input);
    await user.type(input, '新的节点名称{Enter}');

    expect(onLabelChange).toHaveBeenCalledWith('node_1', '新的节点名称');
  });

  it('单击节点名称和后置铅笔都在左上角进入同一个重命名输入框', async () => {
    const onLabelChange = vi.fn();
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const { container } = renderNode(
      makeNode(),
      undefined,
      undefined,
      undefined,
      false,
      onLabelChange,
    );

    const label = container.querySelector<HTMLDivElement>('.flow-node-external-label')!;
    expect(label.parentElement).toHaveClass('flow-asset-node');
    expect(label).toHaveClass('nodrag', 'nopan', 'nokey');
    expect(label).toHaveAttribute('title', '点击重命名：文案生成');
    expect(label).toHaveTextContent('文案生成');
    const name = within(label).getByRole('button', { name: '重命名：文案生成' });
    expect(name).toHaveTextContent('文案生成');
    expect(label.children[1]).toHaveClass('flow-node-external-label-edit');
    expect(label.children[1].querySelector('svg')).toBeInTheDocument();

    await user.click(name);
    expect(writeText).not.toHaveBeenCalled();
    // 左上角编辑直接在名称位置替换为行内输入框，不再弹出重命名对话框。
    expect(screen.queryByRole('dialog', { name: '重命名节点' })).not.toBeInTheDocument();
    const inlineInput = screen.getByRole('textbox', { name: '编辑节点名称' });
    expect(label).toContainElement(inlineInput);
    expect(inlineInput).toHaveFocus();
    expect(inlineInput).toHaveValue('文案生成');

    // Escape 取消行内编辑，不保存修改。
    await user.clear(inlineInput);
    await user.type(inlineInput, '放弃的名称');
    await user.keyboard('{Escape}');
    expect(onLabelChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: '编辑节点名称' })).not.toBeInTheDocument();

    // 再次点击编辑并按 Enter 原地保存。
    await user.click(within(label).getByRole('button', { name: '编辑节点名称：文案生成' }));
    const nextInput = screen.getByRole('textbox', { name: '编辑节点名称' });
    await user.clear(nextInput);
    await user.type(nextInput, '行内保存名称{Enter}');
    expect(onLabelChange).toHaveBeenCalledExactlyOnceWith('node_1', '行内保存名称');
    expect(screen.queryByRole('textbox', { name: '编辑节点名称' })).not.toBeInTheDocument();
  });

  it('名称支持键盘进入和失焦保存，名称与铅笔均隔离卡片操作', async () => {
    const user = userEvent.setup();
    const onLabelChange = vi.fn();
    const onSelect = vi.fn();
    const onWrapperClick = vi.fn();
    const node = makeNode();
    const { container } = render(
      <div onClick={onWrapperClick}>
        <NodeSelectionContext.Provider value={onSelect}>
          <NodeLabelChangeContext.Provider value={onLabelChange}>
            <AssetNode
              {...({
                id: node.id,
                data: node.data,
                selected: false,
              } as NodeProps<AssetFlowNode>)}
            />
          </NodeLabelChangeContext.Provider>
        </NodeSelectionContext.Provider>
      </div>,
    );
    const label = container.querySelector<HTMLDivElement>('.flow-node-external-label')!;
    // 标题是第一个可聚焦控件，Enter 会在原地打开编辑框。
    await user.tab();
    expect(within(label).getByRole('button', { name: '重命名：文案生成' })).toHaveFocus();
    await user.keyboard('{Enter}');
    const editInput = screen.getByRole('textbox', { name: '编辑节点名称' });
    await user.click(editInput);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onWrapperClick).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');

    await user.click(within(label).getByRole('button', { name: '编辑节点名称：文案生成' }));
    const input = screen.getByRole('textbox', { name: '编辑节点名称' });
    expect(label).toContainElement(input);
    expect(screen.queryByRole('dialog', { name: '重命名节点' })).not.toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onWrapperClick).not.toHaveBeenCalled();

    await user.clear(input);
    await user.type(input, '失焦保存名称');
    fireEvent.blur(input);
    expect(onLabelChange).toHaveBeenCalledExactlyOnceWith('node_1', '失焦保存名称');
    expect(screen.queryByRole('textbox', { name: '编辑节点名称' })).not.toBeInTheDocument();
  });

  it.each(['SC001-梨园公示栏与土渠', 'PROP001-EP001关键道具参考板'])(
    '只读节点的长名称“%s”保持完整复制，并为视觉省略保留完整标题',
    async (nodeLabel) => {
      const user = userEvent.setup();
      const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
      const { container } = renderNode(makeNode({ label: nodeLabel }));
      const label = container.querySelector<HTMLDivElement>('.flow-node-external-label')!;

      expect(label).toHaveAttribute('title', `点击复制节点名称：${nodeLabel}`);
      expect(label.querySelector('.flow-node-external-label-text')).toHaveTextContent(nodeLabel);
      expect(within(label).queryByRole('button')).not.toBeInTheDocument();
      await user.click(label.querySelector('.flow-node-external-label-text')!);
      expect(writeText).toHaveBeenCalledExactlyOnceWith(nodeLabel);
    },
  );

  it('为可重命名节点保留完整长标题和编辑初值', async () => {
    const nodeLabel = 'PROP001-EP001关键道具参考板';
    const { container } = renderNode(
      makeNode({ label: nodeLabel }),
      undefined,
      undefined,
      undefined,
      false,
      vi.fn(),
    );
    const label = container.querySelector<HTMLDivElement>('.flow-node-external-label')!;
    expect(label).toHaveAttribute('title', `点击重命名：${nodeLabel}`);
    await userEvent.click(within(label).getByRole('button', { name: `重命名：${nodeLabel}` }));
    expect(screen.getByRole('textbox', { name: '编辑节点名称' })).toHaveValue(nodeLabel);
  });

  it('节点外不重复显示快捷按钮，六项操作均保留在悬浮栏并支持信息与下载', async () => {
    const user = userEvent.setup();
    vi.mocked(downloadNodeAsset).mockResolvedValueOnce(undefined);
    const content = {
      upload: vi.fn().mockResolvedValue(undefined),
      saveText: vi.fn().mockResolvedValue(undefined),
    };
    const node = makeNode({
      mediaType: 'video',
      runStatus: 'succeeded',
      resultAsset: {
        assetId: 'side-actions-video',
        version: 1,
        mimeType: 'video/mp4',
        contentUrl: 'https://assets.example/versions/1/content',
      },
    });
    const { container } = renderNode(
      node,
      undefined,
      vi.fn(),
      undefined,
      false,
      undefined,
      vi.fn(),
      { content },
    );

    expect(container.querySelector('.flow-node-side-controls')).toBeNull();
    await user.hover(container.querySelector('.flow-asset-node')!);
    const toolbar = within(screen.getByRole('group', { name: '节点操作：文案生成' }));
    for (const name of [
      '查看节点信息',
      '停用节点',
      '上传到节点：文案生成',
      '分享当前版本',
      '删除节点：文案生成',
      '下载视频',
    ]) {
      expect(toolbar.getByRole('button', { name })).toBeEnabled();
    }
    expect(toolbar.queryByRole('button', { name: '放大预览' })).not.toBeInTheDocument();
    await user.click(toolbar.getByRole('button', { name: '查看节点信息' }));
    expect(await screen.findByRole('dialog', { name: '节点信息' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '关闭节点信息' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.click(toolbar.getByRole('button', { name: '下载视频' }));
    await waitFor(() =>
      expect(downloadNodeAsset).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'side-actions-video',
          latestVersion: 1,
          contentUrl: 'https://assets.example/versions/1/content',
        }),
        expect.objectContaining({
          node: { label: node.data.label },
          signal: expect.any(AbortSignal),
          onProgress: expect.any(Function),
        }),
      ),
    );
  });

  it('原生 K 档显示当前设置，不把档位当作固定像素比较', async () => {
    mockThumbnail(1672, 941);
    renderNode(
      makeNode({
        mediaType: 'image',
        modelAlias: '完全无限制-Z-Image',
        parameters: { size: '2K', aspectRatio: '16:9' },
        resultAsset: { assetId: 'result-image', version: 1, mimeType: 'image/png' },
        runStatus: 'succeeded',
      }),
    );
    await screen.findByRole('img');
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    const dialog = await screen.findByRole('dialog', { name: '节点信息' });
    expect(dialog).toHaveTextContent('当前设置2K');
    expect(dialog).not.toHaveTextContent('未达到所选');
  });

  it('缺少原图尺寸时按竖版缩略图定位端口，信息面板仍标明原图尺寸未知', async () => {
    vi.spyOn(thumbnails, 'acquireImageThumbnail').mockReturnValue({
      promise: Promise.resolve({ url: 'blob:portrait' }),
      release: vi.fn(),
    });
    const node = makeNode({
      mediaType: 'image',
      resultAsset: { assetId: 'portrait', version: 1, mimeType: 'image/png' },
      runStatus: 'succeeded',
    });
    const { container } = render(
      <AssetNode
        {...({ id: node.id, data: node.data, width: 400, height: 266 } as NodeProps<AssetFlowNode>)}
      />,
    );
    const image = await screen.findByRole('img');
    Object.defineProperties(image, {
      naturalWidth: { value: 360 },
      naturalHeight: { value: 640 },
    });
    fireEvent.load(image);
    const surface = container.querySelector<HTMLElement>('.flow-asset-node')!;
    expect(surface.style.getPropertyValue('--flow-node-preview-inset-x')).toBe('124.75px');
    expect(updateNodeInternalsMock).toHaveBeenCalledExactlyOnceWith(node.id);
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    expect(await screen.findByRole('dialog', { name: '节点信息' })).toHaveTextContent(
      '实际像素原图尺寸待获取',
    );
  });

  it('图片显示实际像素，低于所选尺寸时提示但仍下载原文件', async () => {
    mockThumbnail(1672, 941);
    vi.mocked(downloadNodeAsset).mockResolvedValueOnce(undefined);
    renderNode(
      makeNode({
        mediaType: 'image',
        modelAlias: 'gpt-image-2.5-sunburst',
        parameters: { resolution: '4k', aspectRatio: '16:9' },
        resultAsset: { assetId: 'result-image', version: 1, mimeType: 'image/png' },
        runStatus: 'succeeded',
      }),
    );
    const image = await screen.findByRole('img');
    Object.defineProperties(image, {
      naturalWidth: { value: 640 },
      naturalHeight: { value: 360 },
    });
    fireEvent.load(image);
    expect(screen.queryByText(/未达到所选/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    const dialog = await screen.findByRole('dialog', { name: '节点信息' });
    expect(dialog).toHaveTextContent('实际像素1672×941');
    expect(dialog).toHaveTextContent('当前设置3840×2160');
    expect(dialog).toHaveTextContent('像素提示实际 1672×941，未达到所选 3840×2160');
    await userEvent.click(screen.getByRole('button', { name: '关闭节点信息' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: '下载图片' }));
    await waitFor(() =>
      expect(downloadNodeAsset).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'result-image' }),
        expect.objectContaining({
          node: { label: '文案生成' },
          signal: expect.any(AbortSignal),
        }),
      ),
    );
  });

  it.each([
    { label: '已达到尺寸', width: 3840, height: 2160, stale: false, manualOutput: false },
    { label: '修改参数后的旧结果', width: 1672, height: 941, stale: true, manualOutput: false },
    { label: '手动替换的图片', width: 1672, height: 941, stale: false, manualOutput: true },
  ])('$label 不误报生成尺寸不足', async ({ width, height, stale, manualOutput }) => {
    mockThumbnail(width, height);
    renderNode(
      makeNode({
        mediaType: 'image',
        parameters: { resolution: '4k', aspectRatio: '16:9' },
        assetId: 'manual-image',
        mimeType: 'image/png',
        contentUrl: '/v1/assets/manual-image/content',
        resultAsset: { assetId: 'result-image', version: 1, mimeType: 'image/png' },
        runStatus: 'succeeded',
        stale,
        manualOutput,
      }),
    );
    const image = await screen.findByRole('img');
    Object.defineProperties(image, {
      naturalWidth: { value: 640 },
      naturalHeight: { value: 360 },
    });
    fireEvent.load(image);
    expect(screen.queryByText(/未达到所选/)).not.toBeInTheDocument();
    expect(screen.queryByText(/当前原图/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    const dialog = await screen.findByRole('dialog', { name: '节点信息' });
    expect(dialog).toHaveTextContent(`实际像素${width}×${height}`);
    expect(dialog).toHaveTextContent('当前设置3840×2160');
    expect(dialog).toHaveTextContent('原始文件（不缩放）');
    expect(within(dialog).queryByText(/未达到所选|当前原图/)).not.toBeInTheDocument();
  });

  it('信息面板显示当前生成版本的文件大小', async () => {
    renderNode(
      makeNode({
        resultAsset: { assetId: 'sized-result', version: 1, sizeBytes: 1536 },
      }),
    );
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    const dialog = await screen.findByRole('dialog', { name: '节点信息' });
    expect(within(dialog).getByText('文件大小').nextElementSibling).toHaveTextContent('1.5 KB');
  });

  it('信息按钮打开介绍对话框', async () => {
    const user = userEvent.setup();
    renderNode(makeNode({ stale: true }), undefined, vi.fn(), undefined, false, vi.fn(), vi.fn());

    await user.click(screen.getByRole('button', { name: '查看节点信息' }));
    const dialog = await screen.findByRole('dialog', { name: '节点信息' });
    expect(dialog).toHaveTextContent('生成文字节点，根据提示词和上游输入生成文字。');
    expect(dialog).toHaveTextContent('文案生成');
    expect(dialog).toHaveTextContent('上游已变更，节点待更新');
    expect(within(dialog).getByText('节点创建时间').nextElementSibling).toHaveTextContent('未记录');
    expect(within(dialog).getByText('文件大小').nextElementSibling).toHaveTextContent('未知');
    expect(within(dialog).getByText('结果回显时间').nextElementSibling).toHaveTextContent('未记录');
    await user.click(screen.getByRole('button', { name: '关闭节点信息' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('exposes a visible enable toggle and reports the next state', async () => {
    const onEnabled = vi.fn();
    const user = userEvent.setup();
    renderNode(makeNode(), undefined, onEnabled);

    const toggle = screen.getByRole('button', { name: '停用节点' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await user.click(toggle);
    expect(onEnabled).toHaveBeenCalledWith('node_1', false);
  });

  it('labels an already disabled node as ready to enable', () => {
    renderNode(makeNode({ enabled: false }), undefined, vi.fn());

    expect(screen.getByRole('button', { name: '启用节点' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });

  it('renders a real text result inside a succeeded node', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('真实生成文案\n第二行', { status: 200 })),
    );
    renderNode(
      makeNode({
        runStatus: 'succeeded',
        runProgress: 100,
        resultAsset: {
          assetId: 'asset_text',
          contentUrl: 'https://assets.example/result.txt',
          mimeType: 'text/plain',
          sizeBytes: 30,
        },
      }),
    );

    const content = await screen.findByText((_, element) => element?.tagName === 'PRE');
    expect(content.textContent).toBe('真实生成文案\n第二行');
    await waitFor(() => expect(screen.getByLabelText('运行成功')).toBeInTheDocument());
  });

  it.each([
    ['text', 'queued'],
    ['image', 'preparing'],
    ['audio', 'running'],
    ['video', 'processing'],
  ] as const)('%s 节点在 %s 阶段显示静态生成卡片和真实进度', (mediaType, runStatus) => {
    const videoRun =
      mediaType === 'video'
        ? ({
            id: 'run-video',
            status: runStatus,
            progress: 48,
            platformJobId: 'upstream-video',
            videoProgress: { stage: 'running', percent: 48 },
          } as ClientRunRecord)
        : undefined;
    const node = makeNode({ mediaType, runStatus, runProgress: 48, runId: videoRun?.id });
    renderNode(node, undefined, undefined, undefined, false, undefined, undefined, {
      runs: videoRun ? { [node.id]: videoRun } : undefined,
    });

    const card = screen.getByRole('status');
    expect(card).toHaveClass('flow-node-generation-card');
    expect(card).toHaveAttribute('aria-live', 'polite');
    expect(within(card).getByText('生成中')).toHaveClass('flow-node-generation-label');
    expect(card.querySelector('.spin, .audio-waveform')).not.toBeInTheDocument();
    expect(card.querySelector('.flow-node-generation-panel')).toBeInTheDocument();
    expect(card.querySelector('.flow-node-generation-emblem')).toBeInTheDocument();
    expect(card.querySelector('.flow-node-generation-stage')).toBeInTheDocument();
    expect(within(card).getByLabelText(/^已耗时 \d+:\d{2}(?::\d{2})?$/)).toBeInTheDocument();
    expect(within(card).getByLabelText('运行进度 48%')).toHaveTextContent('48%');
    expect(within(card).getByRole('progressbar', { name: '运行进度' })).toHaveAttribute(
      'aria-valuenow',
      '48',
    );
    expect(card.querySelector('.flow-node-progress-fill')).toHaveStyle({ width: '48%' });
    expect(screen.queryByLabelText('运行成功')).not.toBeInTheDocument();
  });

  it('生成中卡片的已耗时计时器独立递增，基于 startedAt / createdAt 计算且不触发兄弟节点重渲染', () => {
    vi.useFakeTimers();
    const baseNow = Date.parse('2027-01-01T02:00:00.000Z');
    vi.setSystemTime(baseNow);
    const siblingRenders = vi.fn();
    const Sibling = () => {
      siblingRenders();
      return <div data-testid="static-sibling">静态节点</div>;
    };
    const runningNode = makeNode({
      mediaType: 'video',
      runId: 'run-timer-video',
      runStatus: 'queued',
      nodeTiming: {
        nodeId: 'node-timer-video',
        startedAt: new Date(baseNow - 65_000).toISOString(),
      },
    });
    const run = {
      id: 'run-timer-video',
      status: 'queued',
      progress: 0,
      platformJobId: 'upstream-timer-video',
      videoProgress: { stage: 'queued', percent: 0 },
      createdAt: new Date(baseNow - 125_000).toISOString(),
    } as ClientRunRecord;

    try {
      render(
        <NodeRunContext.Provider value={{ [runningNode.id]: run }}>
          <AssetNode
            {...({ id: runningNode.id, data: runningNode.data } as NodeProps<AssetFlowNode>)}
          />
          <Sibling />
        </NodeRunContext.Provider>,
      );

      expect(screen.getByLabelText('已耗时 01:05')).toBeInTheDocument();
      expect(siblingRenders).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.getByLabelText('已耗时 01:06')).toBeInTheDocument();
      expect(siblingRenders).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('重新提交卡片时不闪现旧耗时，服务端返回新 runId 和较晚 startedAt 时也不倒跳回 00:00', () => {
    vi.useFakeTimers();
    const baseNow = Date.parse('2027-01-01T05:00:00.000Z');
    vi.setSystemTime(baseNow);
    const runControlStore = createNodeRunControlStore();
    const oldNode = makeNode({
      mediaType: 'video',
      runId: 'old-elapsed-run',
      runStatus: 'failed',
      nodeTiming: {
        nodeId: 'node-elapsed-retry',
        startedAt: new Date(baseNow - 300_000).toISOString(),
      },
    });
    const oldRun = {
      id: 'old-elapsed-run',
      status: 'failed',
      progress: 0,
      createdAt: new Date(baseNow - 300_000).toISOString(),
    } as ClientRunRecord;
    const renderScene = (data: AssetFlowNode['data'], run?: ClientRunRecord) => (
      <NodeRunControlStoreContext.Provider value={runControlStore}>
        <NodeRunContext.Provider value={run ? { [oldNode.id]: run } : {}}>
          <AssetNode {...({ id: oldNode.id, data } as NodeProps<AssetFlowNode>)} />
        </NodeRunContext.Provider>
      </NodeRunControlStoreContext.Provider>
    );

    try {
      act(() => {
        runControlStore.set(oldNode.id, {
          stoppable: true,
          stopRequested: false,
          submitting: true,
        });
      });
      const view = render(renderScene(oldNode.data, oldRun));
      expect(screen.getByLabelText('已耗时 00:00')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(screen.getByLabelText('已耗时 00:02')).toBeInTheDocument();

      const newRunCreatedAt = new Date(baseNow + 1_500).toISOString();
      const newRun = {
        id: 'new-elapsed-run',
        status: 'queued',
        progress: 0,
        createdAt: newRunCreatedAt,
      } as ClientRunRecord;
      const newNodeData = {
        ...oldNode.data,
        runId: 'new-elapsed-run',
        runStatus: 'queued' as const,
        nodeTiming: undefined,
      };
      act(() => {
        runControlStore.clear(oldNode.id);
        view.rerender(renderScene(newNodeData, newRun));
      });
      expect(screen.getByLabelText('已耗时 00:02')).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(1_000);
        view.rerender(
          renderScene(
            {
              ...newNodeData,
              runStatus: 'running',
              nodeTiming: {
                nodeId: oldNode.id,
                startedAt: new Date(baseNow + 3_000).toISOString(),
              },
            },
            { ...newRun, status: 'running' },
          ),
        );
      });
      expect(screen.getByLabelText('已耗时 00:03')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('视频只在本次运行获得任务号后显示已受理及有效进度', async () => {
    const node = makeNode({ mediaType: 'video' });
    const oldRun = {
      id: 'old-video-run',
      status: 'failed',
      progress: 95,
      platformJobId: 'old-video-task',
    } as ClientRunRecord;
    const runControlStore = createNodeRunControlStore();
    const onStop = vi.fn();
    const scene = (data: AssetFlowNode['data'], run?: ClientRunRecord) => (
      <NodeRunControlStoreContext.Provider value={runControlStore}>
        <NodeStopContext.Provider value={onStop}>
          <NodeRunContext.Provider value={run ? { [node.id]: run } : null}>
            <AssetNode {...({ id: node.id, data } as NodeProps<AssetFlowNode>)} />
          </NodeRunContext.Provider>
        </NodeStopContext.Provider>
      </NodeRunControlStoreContext.Provider>
    );
    const expectIndeterminateStage = (stage: string) => {
      const card = within(screen.getByRole('status'));
      expect(card.getByText(stage)).toHaveClass('flow-node-generation-label');
      expect(screen.getByLabelText(stage)).toBeInTheDocument();
      expect(card.queryByLabelText(/^运行进度 \d+%$/)).not.toBeInTheDocument();
      const progress = card.getByRole('progressbar', { name: '运行进度' });
      expect(progress).not.toHaveAttribute('aria-valuenow');
      expect(progress).toHaveAttribute('aria-valuetext', `${stage}，具体进度暂不可用`);
      expect(progress).toHaveClass('is-indeterminate');
    };

    runControlStore.set(node.id, { stoppable: true, stopRequested: false, submitting: true });
    const oldData = {
      ...node.data,
      runId: oldRun.id,
      runStatus: oldRun.status,
      runProgress: oldRun.progress,
      upstreamTaskId: oldRun.platformJobId,
    };
    const view = render(scene(oldData, oldRun));
    expectIndeterminateStage('准备中');
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();

    const queuedRun = { id: 'current-video-run', status: 'queued', progress: 0 } as ClientRunRecord;
    const currentData = { ...oldData, runId: queuedRun.id };
    view.rerender(scene({ ...currentData, runStatus: 'queued' }, queuedRun));
    expectIndeterminateStage('排队中');

    const preparingRun = { ...queuedRun, status: 'preparing' } as const;
    view.rerender(scene({ ...currentData, runStatus: 'preparing' }, preparingRun));
    expectIndeterminateStage('准备中');

    const waitingData = { ...currentData, runStatus: 'running' } as const;
    view.rerender(scene(waitingData, oldRun));
    expectIndeterminateStage('等待上游返回任务号');
    const waitingRun = {
      ...queuedRun,
      status: 'running',
      progress: 95,
      videoProgress: { stage: 'running', percent: 95 },
    } as const;
    view.rerender(scene(waitingData, waitingRun));
    expectIndeterminateStage('等待上游返回任务号');
    expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    const info = within(screen.getByRole('dialog', { name: '节点信息' }));
    expect(info.getByText('上游任务 ID').nextElementSibling).toHaveTextContent('尚未返回');
    expect(info.getByText('运行', { selector: 'dt' }).nextElementSibling).toHaveTextContent(
      '等待上游返回任务号',
    );

    const { videoProgress: _unconfirmedProgress, ...legacyRun } = waitingRun;
    const acceptedRun = { ...legacyRun, platformJobId: 'current-video-task' };
    view.rerender(scene(waitingData, acceptedRun));
    expectIndeterminateStage('上游已受理');
    expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
    expect(info.getByText('上游任务 ID').nextElementSibling).toHaveTextContent(
      'current-video-task',
    );

    const processingRun = {
      ...waitingRun,
      status: 'processing',
      progress: 48,
      videoProgress: { stage: 'running', percent: 48 },
      providerJob: {
        id: 'video-provider-job',
        provider: 'video-provider',
        platformJobId: 'current-video-task',
        status: 'running',
        progress: 48,
        createdAt: '2026-12-28T00:00:00.000Z',
        updatedAt: '2026-12-28T00:00:00.000Z',
      },
    } as const;
    view.rerender(scene({ ...currentData, runStatus: 'processing' }, processingRun));
    const card = within(screen.getByRole('status'));
    expect(card.getByText('生成中')).toHaveClass('flow-node-generation-label');
    expect(screen.getByLabelText('生成中')).toBeInTheDocument();
    expect(card.getByRole('progressbar', { name: '运行进度' })).toHaveAttribute(
      'aria-valuenow',
      '48',
    );
    expect(card.getByLabelText('运行进度 48%')).toHaveTextContent('48%');
  });

  it('视频以实时阶段和原始百分比为准，进度回落、缺失和归档都会更新', () => {
    const node = makeNode({ mediaType: 'video', runProgress: 95 });
    const base = {
      id: 'run-video-progress',
      status: 'processing',
      progress: 95,
      platformJobId: 'video-task',
    } as ClientRunRecord;
    const scene = (run: ClientRunRecord) => (
      <NodeRunContext.Provider value={{ [node.id]: run }}>
        <AssetNode
          {...({
            id: node.id,
            data: { ...node.data, runId: run.id, runStatus: run.status },
          } as NodeProps<AssetFlowNode>)}
        />
      </NodeRunContext.Provider>
    );
    const check = (label: string, percent?: number) => {
      const card = within(screen.getByRole('status'));
      expect(card.getByText(label)).toHaveClass('flow-node-generation-label');
      expect(screen.getByLabelText(label)).toBeInTheDocument();
      expect(screen.queryByLabelText('运行成功')).not.toBeInTheDocument();
      const progress = card.getByRole('progressbar', { name: '运行进度' });
      if (percent === undefined) {
        expect(progress).not.toHaveAttribute('aria-valuenow');
        expect(progress).toHaveClass('is-indeterminate');
        expect(card.queryByLabelText(/^运行进度 \d+%$/)).not.toBeInTheDocument();
      } else {
        expect(progress).toHaveAttribute('aria-valuenow', String(percent));
        expect(card.getByLabelText(`运行进度 ${percent}%`)).toHaveTextContent(`${percent}%`);
      }
    };

    const view = render(scene({ ...base, videoProgress: { stage: 'submitted' } }));
    check('上游已受理');
    view.rerender(
      scene({ ...base, status: 'queued', videoProgress: { stage: 'queued', percent: 0 } }),
    );
    check('上游排队中', 0);
    for (const percent of [0, 1, 95, 98, 1]) {
      view.rerender(scene({ ...base, videoProgress: { stage: 'running', percent } }));
      check('生成中', percent);
    }
    view.rerender(scene({ ...base, videoProgress: { stage: 'running' } }));
    check('生成中');
    view.rerender(scene(base));
    check('上游已受理');

    view.rerender(scene({ ...base, videoProgress: { stage: 'running', percent: 100 } }));
    check('等待生成结果', 100);
    view.rerender(scene({ ...base, videoProgress: { stage: 'completed', percent: 100 } }));
    check('归档中');
    view.rerender(
      scene({ ...base, status: 'archiving', videoProgress: { stage: 'completed', percent: 100 } }),
    );
    check('归档中');
    view.rerender(scene({ ...base, status: 'archiving' }));
    check('归档中');
    view.rerender(
      scene({
        ...base,
        status: 'cancel_requested',
        videoProgress: { stage: 'running', percent: 95 },
      }),
    );
    check('取消中');
  });

  it('视频查找原资源时隐藏百分比，恢复操作结束后再次显示实时进度', async () => {
    const node = makeNode({ mediaType: 'video', runId: 'run-recover-video', runProgress: 95 });
    const record = {
      id: node.data.runId,
      platformJobId: 'upstream-recover-video',
      videoProgress: { stage: 'running', percent: 98 },
    } as ClientRunRecord;
    let finishRecovery: () => void = () => {};
    const onRecover = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRecovery = resolve;
        }),
    );
    const scene = (status: 'failed' | 'processing') => (
      <NodeRecoverContext.Provider value={onRecover}>
        <NodeRunContext.Provider value={{ [node.id]: { ...record, status } }}>
          <AssetNode
            {...({
              id: node.id,
              data: { ...node.data, runStatus: status, upstreamTaskId: record.platformJobId },
            } as NodeProps<AssetFlowNode>)}
          />
        </NodeRunContext.Provider>
      </NodeRecoverContext.Provider>
    );
    const view = render(scene('failed'));
    await userEvent.click(screen.getByRole('button', { name: '获取资源' }));
    expect(onRecover).toHaveBeenCalledExactlyOnceWith(node.id);

    view.rerender(scene('processing'));
    const card = within(screen.getByRole('status'));
    expect(card.getByText('获取原任务资源中…')).toBeInTheDocument();
    expect(card.getByRole('progressbar', { name: '运行进度' })).not.toHaveAttribute(
      'aria-valuenow',
    );
    await act(async () => finishRecovery());
    expect(card.getByLabelText('运行进度 98%')).toBeInTheDocument();
  });

  it('取消请求保持独立状态，未提供百分比时显示不确定加载条', () => {
    renderNode(makeNode({ runStatus: 'cancel_requested' }));
    expect(screen.getByRole('status')).toHaveTextContent(/^取消中/);
    expect(screen.queryByLabelText(/^运行进度 \d+%$/)).not.toBeInTheDocument();

    const progress = screen.getByRole('progressbar', { name: '运行进度' });
    expect(progress).not.toHaveAttribute('aria-valuenow');
    expect(progress).toHaveAttribute('aria-valuetext', '处理中，具体进度暂不可用');
    expect(progress).toHaveClass('is-indeterminate');
  });

  it('供应商结果归档期间显示归档中而不是停留在请求中', () => {
    renderNode(makeNode({ runStatus: 'archiving', runProgress: 95 }));

    expect(screen.getByRole('status')).toHaveTextContent('归档中');
    expect(screen.getByRole('status')).not.toHaveTextContent('生成中');
    expect(screen.getByLabelText('归档中')).toBeInTheDocument();
    expect(screen.queryByText('请求中')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('运行成功')).not.toBeInTheDocument();
  });

  it('创建请求返回前立即显示准备态，提交清理后恢复原服务端状态', () => {
    const node = makeNode({ runStatus: 'failed', runError: '上一次运行失败' });
    const runControlStore = createNodeRunControlStore();
    runControlStore.set(node.id, {
      stoppable: true,
      stopRequested: false,
      submitting: true,
    });
    render(
      <NodeRunControlStoreContext.Provider value={runControlStore}>
        <AssetNode
          {...({ id: node.id, data: node.data, selected: false } as NodeProps<AssetFlowNode>)}
        />
      </NodeRunControlStoreContext.Provider>,
    );

    expect(screen.getByRole('status')).toHaveTextContent('生成中');
    expect(screen.queryByText('上一次运行失败')).not.toBeInTheDocument();

    act(() => runControlStore.clear(node.id));
    expect(screen.getByRole('alert')).toHaveTextContent('上一次运行失败');
    expect(screen.getByRole('alert')).not.toHaveClass('flow-node-generation-card');
  });

  it('运行占位的停止按钮只调用当前节点处理器，并在停止意图提交后禁用', async () => {
    const node = makeNode({ runStatus: 'processing', runProgress: 48 });
    const onStop = vi.fn();
    const runControlStore = createNodeRunControlStore();
    runControlStore.set(node.id, { stoppable: true, stopRequested: false });
    render(
      <NodeRunControlStoreContext.Provider value={runControlStore}>
        <NodeStopContext.Provider value={onStop}>
          <AssetNode
            {...({ id: node.id, data: node.data, selected: false } as NodeProps<AssetFlowNode>)}
          />
        </NodeStopContext.Provider>
      </NodeRunControlStoreContext.Provider>,
    );

    const stop = screen.getByRole('button', { name: '停止' });
    expect(stop).toBeEnabled();
    expect(stop).toHaveAttribute('title', '仅在请求尚未发送到上游时停止');
    await userEvent.click(stop);
    expect(onStop).toHaveBeenCalledExactlyOnceWith(node.id);

    act(() => runControlStore.set(node.id, { stoppable: true, stopRequested: true }));
    expect(screen.getByRole('button', { name: '停止中' })).toBeDisabled();
    expect(screen.getByLabelText('运行进度 48%')).toHaveTextContent('48%');
    expect(screen.getByRole('status').querySelector('.spin')).not.toBeInTheDocument();
  });

  it('shows the generation error and invokes the optional retry callback', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderNode(makeNode({ runStatus: 'failed', runError: '上游模型拒绝了请求' }), onRetry);

    expect(screen.getByRole('alert')).toHaveTextContent('上游模型拒绝了请求');
    expect(screen.getByLabelText('运行失败')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重试生成' }));
    await waitFor(() => expect(onRetry).toHaveBeenCalledWith('node_1'));
  });

  it('将状态未知的失败视频人工操作标为创建新视频，普通失败仍保留重试生成', async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const originalError = '视频提交结果未知';
    const hint = '上游是否受理尚未确认，请先核对原任务，避免重复计费。';
    const node = makeNode({
      mediaType: 'video',
      runId: 'run_unknown_video',
      runStatus: 'failed',
      runError: originalError,
    });
    const run = {
      id: node.data.runId,
      status: 'failed',
      errorCode: 'api_error',
      providerJob: {
        payload: { sendStatus: 'unknown' },
      },
    } as unknown as RunRecord;
    const view = renderNode(node, onRetry, undefined, undefined, false, undefined, undefined, {
      runs: { [node.id]: run },
    });
    const scene = (record: RunRecord) => (
      <NodeRetryContext.Provider value={onRetry}>
        <NodeRunContext.Provider value={{ [node.id]: record }}>
          <AssetNode
            {...({ id: node.id, data: node.data, selected: false } as NodeProps<AssetFlowNode>)}
          />
        </NodeRunContext.Provider>
      </NodeRetryContext.Provider>
    );

    expect(screen.getByRole('alert')).toHaveTextContent(`${hint}${originalError}`);
    expect(screen.getByTitle(originalError)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '创建新视频' }));
    await waitFor(() => expect(onRetry).toHaveBeenCalledExactlyOnceWith(node.id));

    view.rerender(scene({ ...run, id: 'previous-run' }));
    expect(screen.getByRole('alert')).toHaveTextContent(originalError);
    expect(screen.getByRole('alert')).not.toHaveTextContent(hint);

    view.rerender(
      scene({
        ...run,
        errorCode: 'rate_limit',
        providerJob: {
          ...run.providerJob,
          platformJobId: 'platform-known-task',
        },
      } as RunRecord),
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent(hint);
    expect(screen.getByRole('button', { name: '重试生成' })).toBeInTheDocument();
  });

  it('旧失败记录仅含固定送达提示时显示创建新视频', () => {
    const node = makeNode({
      mediaType: 'video',
      runStatus: 'failed',
      runError: '原请求可能已经送达，禁止重复创建',
    });
    const run = {
      id: 'run_legacy_unknown_video',
      status: 'failed',
      error: '原请求可能已经送达，禁止重复创建',
    } as unknown as RunRecord;

    renderNode(node, vi.fn(), undefined, undefined, false, undefined, undefined, {
      runs: { [node.id]: run },
    });

    expect(screen.getByRole('button', { name: '创建新视频' })).toBeInTheDocument();
  });

  it('does not mask a succeeded run whose artifact URL is missing', async () => {
    const onRetry = vi.fn();
    const user = userEvent.setup();
    renderNode(
      makeNode({
        runStatus: 'succeeded',
        resultAsset: { assetId: 'remote_missing', mimeType: 'text/plain' },
      }),
      onRetry,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('产物不存在或已失效');
    expect(screen.getByLabelText('产物不可用')).toBeInTheDocument();
    expect(screen.queryByLabelText('运行成功')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重试生成' }));
    expect(onRetry).toHaveBeenCalledWith('node_1');
  });

  it('reconstructs the protected version URL when public run data omits contentUrl', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('已回显的结果', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    renderNode(
      makeNode({
        runStatus: 'succeeded',
        resultAsset: {
          assetId: 'asset_archived',
          version: 2,
          mimeType: 'text/plain',
        },
      }),
    );

    expect(await screen.findByText((_, element) => element?.tagName === 'PRE')).toHaveTextContent(
      '已回显的结果',
    );
    expect(fetchMock).toHaveBeenCalled();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      '/v1/assets/asset_archived/versions/2/content',
    );
  });

  it('replaces the success indicator when a media artifact fails to load', async () => {
    const { container } = renderNode(
      makeNode({
        mediaType: 'image',
        runStatus: 'succeeded',
        resultAsset: {
          assetId: 'asset_image',
          contentUrl: 'https://assets.example/missing.png',
          mimeType: 'image/png',
          sizeBytes: 1024,
        },
      }),
    );

    const image = container.querySelector('img');
    expect(image).not.toBeNull();
    fireEvent.error(image!);

    expect(await screen.findByRole('alert')).toHaveTextContent('图片加载失败');
    await waitFor(() => expect(screen.getByLabelText('产物加载失败')).toBeInTheDocument());
    expect(screen.queryByLabelText('运行成功')).not.toBeInTheDocument();
  });

  it('keeps media result previews inside the user-controlled node size', () => {
    const { container } = renderNode(
      makeNode({
        mediaType: 'image',
        runStatus: 'succeeded',
        resultAsset: {
          assetId: 'asset_image',
          contentUrl: 'https://assets.example/result.png',
          mimeType: 'image/png',
        },
      }),
      undefined,
      undefined,
      undefined,
      true,
    );

    const preview = container.querySelector('.flow-node-preview');
    expect(preview).not.toHaveClass('is-initial-size-limited');

    expect(preview).not.toHaveClass('is-initial-size-limited');
  });

  it('does not change preview sizing when a new result arrives', () => {
    const first = makeNode({
      mediaType: 'image',
      runStatus: 'succeeded',
      resultAsset: {
        assetId: 'asset_image_1',
        contentUrl: 'https://assets.example/result-1.png',
        mimeType: 'image/png',
      },
    });
    const view = renderNode(first, undefined, undefined, undefined, true);
    const preview = view.container.querySelector('.flow-node-preview');
    expect(preview).not.toHaveClass('is-initial-size-limited');

    expect(preview).not.toHaveClass('is-initial-size-limited');

    const next = makeNode({
      mediaType: 'image',
      runStatus: 'succeeded',
      resultAsset: {
        assetId: 'asset_image_2',
        contentUrl: 'https://assets.example/result-2.png',
        mimeType: 'image/png',
      },
    });
    const nextProps = {
      id: next.id,
      data: next.data,
      selected: true,
    } as NodeProps<AssetFlowNode>;
    view.rerender(
      <NodeRetryContext.Provider value={null}>
        <AssetNode {...nextProps} />
      </NodeRetryContext.Provider>,
    );
    expect(view.container.querySelector('.flow-node-preview')).not.toHaveClass(
      'is-initial-size-limited',
    );
  });

  it('keeps the ungenerated state distinct from missing source content', () => {
    const { rerender } = renderNode(makeNode());
    expect(screen.getByText('尚未生成')).toBeInTheDocument();

    const sourceNode = makeNode({ mode: 'source' });
    const props = {
      id: sourceNode.id,
      data: sourceNode.data,
      selected: false,
    } as NodeProps<AssetFlowNode>;
    rerender(
      <NodeRetryContext.Provider value={null}>
        <AssetNode {...props} />
      </NodeRetryContext.Provider>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('产物不存在或已失效');
  });
});

describe('视频节点截图', () => {
  function makeVideoResult(version = 3) {
    return makeNode({
      label: '视频节点',
      mediaType: 'video',
      runStatus: 'succeeded',
      resultAsset: { assetId: 'video-result', version, mimeType: 'video/mp4' },
    });
  }

  it('未播放时直接截取零秒的当前帧', async () => {
    const node = makeVideoResult();
    const captureFrame = vi.fn<NodeVideoFrameHandler>().mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderNode(node, undefined, undefined, undefined, true, undefined, undefined, { captureFrame });

    await user.click(screen.getByRole('button', { name: '截图' }));
    const menu = screen.getByRole('menu', { name: '视频截图' });
    expect(captureFrame).not.toHaveBeenCalled();
    await user.click(within(menu).getByRole('menuitem', { name: '当前帧' }));

    expect(captureFrame).toHaveBeenCalledExactlyOnceWith(
      node.id,
      expect.objectContaining({ id: 'video-result', latestVersion: 3 }),
      expect.any(AbortSignal),
      { kind: 'current', timeSeconds: 0 },
    );
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
  });

  it('手机操作面板可直接截取首帧', async () => {
    vi.stubGlobal('matchMedia', (media: string) => ({
      matches: media === '(max-width: 600px)',
      media,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const node = makeVideoResult();
    const captureFrame = vi.fn<NodeVideoFrameHandler>().mockResolvedValue(undefined);
    const extractAudio = vi.fn<NodeMediaDerivationHandler>().mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderNode(node, undefined, undefined, undefined, false, undefined, undefined, {
      captureFrame,
      extractAudio,
    });

    await user.click(screen.getByRole('button', { name: '节点操作：视频节点' }));
    const panel = await screen.findByRole('dialog', { name: '节点操作：视频节点' });
    await user.click(within(panel).getByRole('button', { name: '截图' }));
    await user.click(within(panel).getByRole('menuitem', { name: '首帧' }));

    expect(captureFrame).toHaveBeenCalledExactlyOnceWith(
      node.id,
      expect.objectContaining({ id: 'video-result', latestVersion: 3 }),
      expect.any(AbortSignal),
      { kind: 'first' },
    );
    await user.click(within(panel).getByRole('button', { name: '分离音频' }));
    expect(extractAudio).toHaveBeenCalledExactlyOnceWith(
      node.id,
      expect.objectContaining({ id: 'video-result', latestVersion: 3 }),
      expect.any(AbortSignal),
    );
  });

  it('选择时读取本节点播放器的最新时间，保留播放位置', async () => {
    mockThumbnail(640, 360);
    const node = makeVideoResult();
    const captureFrame = vi.fn<NodeVideoFrameHandler>().mockResolvedValue(undefined);
    const user = userEvent.setup();
    const { container } = renderNode(
      node,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      {
        captureFrame,
      },
    );
    const video = container.querySelector<HTMLVideoElement>('.flow-node-preview video')!;
    video.currentTime = 1.5;
    const button = screen.getByRole('button', { name: '截图' });
    act(() => button.focus());

    await user.keyboard('{Enter}');
    video.currentTime = 4.25;
    await user.click(screen.getByRole('menuitem', { name: '当前帧' }));

    expect(captureFrame).toHaveBeenCalledExactlyOnceWith(
      node.id,
      expect.objectContaining({ id: 'video-result', latestVersion: 3 }),
      expect.any(AbortSignal),
      { kind: 'current', timeSeconds: 4.25 },
    );
    expect(video.currentTime).toBe(4.25);
  });

  it('截图菜单可以用 Escape 关闭，恢复焦点且不提交', async () => {
    const captureFrame = vi.fn<NodeVideoFrameHandler>().mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderNode(makeVideoResult(), undefined, undefined, undefined, true, undefined, undefined, {
      captureFrame,
    });
    const button = screen.getByRole('button', { name: '截图' });
    await user.click(button);

    const item = screen.getByRole('menuitem', { name: '当前帧' });
    act(() => item.focus());
    await user.keyboard('{Escape}');

    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(captureFrame).not.toHaveBeenCalled();
  });

  it('截取尾帧期间禁用重复提交，失败后恢复并展示错误', async () => {
    const node = makeVideoResult();
    const extractAudio = vi.fn<NodeMediaDerivationHandler>().mockResolvedValue(undefined);
    let rejectCapture!: (reason: Error) => void;
    const captureFrame = vi.fn<NodeVideoFrameHandler>(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectCapture = reject;
        }),
    );
    const user = userEvent.setup();
    renderNode(node, undefined, undefined, undefined, true, undefined, undefined, {
      captureFrame,
      extractAudio,
    });

    const button = screen.getByRole('button', { name: '截图' });
    await user.click(button);
    await user.click(screen.getByRole('menuitem', { name: '尾帧' }));
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    const audioButton = screen.getByRole('button', { name: '分离音频' });
    expect(audioButton).toBeDisabled();
    expect(audioButton).toHaveAttribute('aria-busy', 'false');
    await user.click(audioButton);
    expect(extractAudio).not.toHaveBeenCalled();
    await user.click(button);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('正在截图');
    expect(status).toHaveClass('flow-node-download-overlay');
    expect(status.querySelector('.flow-node-download-spinner.spin')).not.toBeNull();
    expect(captureFrame).toHaveBeenCalledExactlyOnceWith(
      node.id,
      expect.objectContaining({
        id: 'video-result',
        latestVersion: 3,
        contentUrl: '/v1/assets/video-result/versions/3/content',
      }),
      expect.any(AbortSignal),
      { kind: 'last' },
    );

    rejectCapture(new Error('视频尾帧定位超时，请重试'));
    expect(await screen.findByText('视频尾帧定位超时，请重试')).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    expect(button).toBeEnabled();
    expect(audioButton).toBeEnabled();
  });

  it('分离固定版本音频期间互斥禁用截图，失败后可重新执行', async () => {
    const node = makeVideoResult();
    const captureFrame = vi.fn<NodeVideoFrameHandler>().mockResolvedValue(undefined);
    let rejectAudio!: (error: Error) => void;
    const extractAudio = vi
      .fn<NodeMediaDerivationHandler>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectAudio = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderNode(node, undefined, undefined, undefined, true, undefined, undefined, {
      captureFrame,
      extractAudio,
    });

    const audioButton = screen.getByRole('button', { name: '分离音频' });
    const frameButton = screen.getByRole('button', { name: '截图' });
    await user.click(audioButton);
    expect(extractAudio).toHaveBeenCalledExactlyOnceWith(
      node.id,
      expect.objectContaining({
        id: 'video-result',
        latestVersion: 3,
        contentUrl: '/v1/assets/video-result/versions/3/content',
      }),
      expect.any(AbortSignal),
    );
    expect(audioButton).toBeDisabled();
    expect(audioButton).toHaveAttribute('aria-busy', 'true');
    expect(frameButton).toBeDisabled();
    expect(frameButton).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByRole('status')).toHaveTextContent('正在分离音频');
    await user.click(audioButton);
    await user.click(frameButton);
    expect(extractAudio).toHaveBeenCalledOnce();
    expect(captureFrame).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    rejectAudio(new Error('视频不包含可分离音轨'));
    expect(await screen.findByRole('alert')).toHaveTextContent('视频不包含可分离音轨');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(audioButton).toBeEnabled();
    expect(frameButton).toBeEnabled();
    await user.click(audioButton);
    expect(extractAudio).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('视频版本变化时取消音频分离并允许对新版本执行', async () => {
    const node = makeVideoResult();
    let rejectAudio!: (error: Error) => void;
    const extractAudio = vi
      .fn<NodeMediaDerivationHandler>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectAudio = reject;
          }),
      )
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    const renderVideo = (version: number) => (
      <NodeMediaDerivationContext.Provider value={{ extractAudio }}>
        <AssetNode
          {...({
            id: node.id,
            selected: true,
            data: makeVideoResult(version).data,
          } as NodeProps<AssetFlowNode>)}
        />
      </NodeMediaDerivationContext.Provider>
    );
    const { rerender } = render(renderVideo(3));
    const audioButton = screen.getByRole('button', { name: '分离音频' });
    await user.click(audioButton);
    const signal = extractAudio.mock.calls[0]![2];

    rerender(renderVideo(4));
    expect(signal.aborted).toBe(true);
    expect(screen.getByRole('alert')).toHaveTextContent('原视频已变化，请重新分离音频');
    expect(audioButton).toBeEnabled();

    await user.click(audioButton);
    expect(extractAudio).toHaveBeenLastCalledWith(
      node.id,
      expect.objectContaining({ id: 'video-result', latestVersion: 4 }),
      expect.any(AbortSignal),
    );
    await act(async () => rejectAudio(new Error('旧请求已取消')));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('Midjourney 四宫格拆图', () => {
  function makeMidjourneyResult() {
    return makeNode({
      label: 'MJ 四宫格',
      mediaType: 'image',
      modelAlias: 'midjourney-v7',
      runStatus: 'succeeded',
      resultAsset: {
        assetId: 'mj-grid-result',
        version: 3,
        mimeType: 'image/jpeg',
      },
    });
  }

  it('提供拆图入口并始终传入当前回显的固定版本', async () => {
    mockThumbnail(1024, 1024);
    const node = makeMidjourneyResult();
    const splitImage = vi.fn().mockResolvedValue(undefined);
    const newerAsset: Asset = {
      id: 'mj-grid-result',
      name: 'MJ 四宫格结果',
      mediaType: 'image',
      mimeType: 'image/jpeg',
      sizeBytes: 12,
      latestVersion: 8,
      status: 'ready',
      contentUrl: '/v1/assets/mj-grid-result/versions/8/content',
      tags: [],
    };
    const user = userEvent.setup();

    renderNode(node, undefined, undefined, undefined, false, undefined, undefined, {
      splitImage,
      assets: new Map([[newerAsset.id, newerAsset]]),
    });

    const button = screen.getByRole('button', { name: '拆成四图' });
    expect(button).toBeEnabled();
    await user.click(button);
    await waitFor(() => expect(splitImage).toHaveBeenCalledOnce());
    expect(splitImage).toHaveBeenCalledWith(
      node.id,
      expect.objectContaining({
        id: 'mj-grid-result',
        latestVersion: 3,
        contentUrl: '/v1/assets/mj-grid-result/versions/3/content',
      }),
      expect.any(AbortSignal),
    );
  });

  it('移动端操作面板提供同一拆图入口', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(
        (media: string) =>
          ({
            matches: true,
            media,
            onchange: null,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
            dispatchEvent: vi.fn(),
          }) as unknown as MediaQueryList,
      ),
    );
    const splitImage = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderNode(
      makeMidjourneyResult(),
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {
        splitImage,
      },
    );

    await user.click(screen.getByRole('button', { name: '节点操作：MJ 四宫格' }));
    const panel = await screen.findByRole('dialog', { name: '节点操作：MJ 四宫格' });
    expect(within(panel).getByRole('button', { name: '拆成四图' })).toBeEnabled();
  });

  it('防止连点，并在失败时显示反馈', async () => {
    let rejectSplit!: (error: Error) => void;
    const splitImage = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSplit = reject;
        }),
    );
    const user = userEvent.setup();
    renderNode(
      makeMidjourneyResult(),
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      {
        splitImage,
      },
    );

    const button = screen.getByRole('button', { name: '拆成四图' });
    await user.click(button);
    await user.click(button);
    expect(splitImage).toHaveBeenCalledOnce();
    expect(button).toBeDisabled();
    await act(async () => rejectSplit(new Error('合成上传失败')));
    expect(await screen.findByText('合成上传失败')).toBeVisible();
  });
});

describe('画布选区模式', () => {
  it.each([
    [false, 'selected'],
    [false, 'focusWithin'],
    [true, 'selected'],
    [true, 'focusWithin'],
  ] as const)('大画布=%s，%s 不激活隐藏悬浮栏，退出后恢复视口响应', (largeCanvas, visibility) => {
    const observer = mockToolbarResizeObserver();
    const onRender = vi.fn();
    const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    const node = makeNode();
    const scene = (selectionMode: boolean) => (
      <CanvasSelectionModeContext.Provider value={selectionMode}>
        <CanvasPerformanceContext.Provider value={largeCanvas}>
          <div className="react-flow">
            <div className="react-flow__node" style={{ width: 220, height: 160 }}>
              <Profiler id="selection-node" onRender={onRender}>
                <AssetNode
                  {...({
                    id: node.id,
                    data: node.data,
                    selected: visibility === 'selected',
                  } as NodeProps<AssetFlowNode>)}
                />
              </Profiler>
            </div>
          </div>
        </CanvasPerformanceContext.Provider>
      </CanvasSelectionModeContext.Provider>
    );
    const view = render(scene(true));
    const shell = view.container.querySelector<HTMLElement>('.flow-asset-node')!;
    const wrapper = view.container.querySelector<HTMLElement>('.react-flow__node')!;
    if (visibility === 'focusWithin') fireEvent.focus(shell);
    const initialReads = measure.mock.calls.length;
    measure.mockClear();
    onRender.mockClear();
    updateViewport({ x: 120, y: -40, zoom: 0.5 });
    updateViewport({ x: 140, y: -60, zoom: 0.6 });
    expect(initialReads).toBe(0);
    expect(shell).toHaveAttribute('data-selection-mode', 'true');
    expect(screen.queryByRole('group', { name: '节点操作：文案生成' })).not.toBeInTheDocument();
    expect(observer.create).not.toHaveBeenCalled();
    fireEvent.transitionEnd(wrapper);
    expect(onRender).not.toHaveBeenCalled();
    expect(measure).not.toHaveBeenCalled();

    view.rerender(scene(false));
    const toolbar = screen.getByRole('group', { name: '节点操作：文案生成' });
    expect(observer.create).toHaveBeenCalledTimes(1);
    expect(observer.observe).toHaveBeenCalledTimes(3);
    expect(measure).toHaveBeenCalled();
    expect(toolbar.style.getPropertyValue('--flow-node-zoom')).toBe('0.6');
    measure.mockClear();
    onRender.mockClear();
    updateViewport({ x: 160, zoom: 0.25 });
    expect(onRender).toHaveBeenCalled();
    expect(measure).toHaveBeenCalled();
    expect(toolbar.style.getPropertyValue('--flow-node-inverse-zoom')).toBe('4');

    view.rerender(scene(true));
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
    expect(toolbar).not.toBeInTheDocument();
    measure.mockClear();
    onRender.mockClear();
    // 已排队的尺寸通知和过渡事件也不能继续测量已卸载的操作栏。
    observer.notify();
    fireEvent.transitionEnd(wrapper);
    updateViewport({ x: 180, zoom: 0.3 });
    expect(onRender).not.toHaveBeenCalled();
    expect(measure).not.toHaveBeenCalled();
    expect(wrapper).toHaveStyle({ width: '220px', height: '160px' });
    expect(updateNodeInternalsMock).not.toHaveBeenCalled();
  });

  it('进入选区模式关闭已打开的 Tooltip，退出后可再次悬浮', async () => {
    const user = userEvent.setup();
    const node = makeNode();
    const scene = (selectionMode: boolean) => (
      <CanvasSelectionModeContext.Provider value={selectionMode}>
        <AssetNode
          {...({ id: node.id, data: node.data, selected: true } as NodeProps<AssetFlowNode>)}
        />
      </CanvasSelectionModeContext.Provider>
    );
    const view = render(scene(false));
    await user.hover(screen.getByRole('button', { name: '查看节点信息' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      '查看节点类型、运行状态与资源信息',
    );
    view.rerender(scene(true));
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    view.rerender(scene(false));
    await user.hover(screen.getByRole('button', { name: '查看节点信息' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      '查看节点类型、运行状态与资源信息',
    );
  });

  it.each([
    ['offscreen', 2400, 1],
    ['compact', 100, 0.3],
  ] as const)(
    '选区经过 %s 节点时保持 full 不闪烁且不挂载悬浮操作栏，聚焦后显示操作',
    async (_detail, x, zoom) => {
      mockThumbnail(640, 480);
      viewportMock.zoom = zoom;
      const node = makeNode({
        mediaType: 'image',
        assetId: 'source-image',
        mimeType: 'image/png',
        contentUrl: '/v1/assets/source-image/versions/1/content',
      });
      const scene = (selectionMode: boolean, selected: boolean) => (
        <CanvasSelectionModeContext.Provider value={selectionMode}>
          <CanvasPerformanceContext.Provider value={true}>
            <AssetNode
              {...({
                id: node.id,
                data: node.data,
                selected,
                positionAbsoluteX: x,
                positionAbsoluteY: 100,
                width: 220,
                height: 160,
              } as NodeProps<AssetFlowNode>)}
            />
          </CanvasPerformanceContext.Provider>
        </CanvasSelectionModeContext.Provider>
      );
      const view = render(scene(true, false));
      const shell = view.container.querySelector('.flow-asset-node')!;
      const handles = Array.from(shell.querySelectorAll('.react-flow__handle'));
      expect(handles.length).toBeGreaterThan(0);
      view.rerender(scene(true, true));
      fireEvent.mouseEnter(shell);
      expect(shell).toHaveAttribute('data-render-detail', 'full');
      expect(screen.queryByRole('group', { name: '节点操作：文案生成' })).toBeNull();
      view.rerender(scene(true, false));
      expect(shell).toHaveAttribute('data-render-detail', 'full');
      expect(Array.from(shell.querySelectorAll('.react-flow__handle'))).toEqual(handles);
      expect(updateNodeInternalsMock).not.toHaveBeenCalled();
      view.rerender(scene(false, false));
      await waitFor(() =>
        expect(shell.querySelector('img')).toHaveAttribute('src', 'blob:node-thumbnail'),
      );
      expect(shell).toHaveAttribute('data-render-detail', 'full');
      expect(screen.queryByRole('group', { name: '节点操作：文案生成' })).toBeNull();
      fireEvent.focus(shell);
      expect(screen.getByRole('button', { name: '查看节点信息' })).toBeVisible();
      fireEvent.mouseLeave(shell);
      expect(screen.getByRole('button', { name: '查看节点信息' })).toBeInTheDocument();
    },
  );

  it('选区切换保留视口内同一张图片、端口与用户尺寸，不重复加载缩略图', async () => {
    mockThumbnail(640, 480);
    const node = makeNode({
      mediaType: 'image',
      assetId: 'source-image',
      mimeType: 'image/png',
      contentUrl: '/v1/assets/source-image/versions/1/content',
    });
    const scene = (selectionMode: boolean) => (
      <CanvasSelectionModeContext.Provider value={selectionMode}>
        <CanvasPerformanceContext.Provider value={true}>
          <div className="react-flow__node" style={{ width: 320, height: 240 }}>
            <AssetNode
              {...({
                id: node.id,
                data: node.data,
                selected: true,
                positionAbsoluteX: 100,
                positionAbsoluteY: 100,
                width: 320,
                height: 240,
              } as NodeProps<AssetFlowNode>)}
            />
          </div>
        </CanvasPerformanceContext.Provider>
      </CanvasSelectionModeContext.Provider>
    );
    const view = render(scene(false));
    const shell = view.container.querySelector('.flow-asset-node')!;
    const wrapper = view.container.querySelector('.react-flow__node')!;
    await waitFor(() =>
      expect(shell.querySelector('img')).toHaveAttribute('src', 'blob:node-thumbnail'),
    );
    const image = shell.querySelector('img');
    const handles = Array.from(shell.querySelectorAll('.react-flow__handle'));
    const ports = handles.map((handle) => handle.outerHTML);
    expect(handles.length).toBeGreaterThan(0);
    for (const mode of [true, false, true]) {
      view.rerender(scene(mode));
      expect(view.container.querySelector('.flow-asset-node')).toBe(shell);
      expect(shell).toHaveAttribute('data-render-detail', 'full');
      expect(shell.querySelector('img')).toBe(image);
      expect(Array.from(shell.querySelectorAll('.react-flow__handle'))).toEqual(handles);
      expect(handles.map((handle) => handle.outerHTML)).toEqual(ports);
      expect(wrapper).toHaveStyle({ width: '320px', height: '240px' });
    }
    expect(thumbnails.acquireImageThumbnail).toHaveBeenCalledTimes(1);
    expect(updateNodeInternalsMock).not.toHaveBeenCalled();
  });

  it('选区模式和平移保留文字编辑草稿，不触发保存或重新读取正文', async () => {
    const fetchText = vi.fn().mockResolvedValue(new Response('原始正文', { status: 200 }));
    vi.stubGlobal('fetch', fetchText);
    const content = { upload: vi.fn(), saveText: vi.fn().mockResolvedValue(undefined) };
    const node = makeNode({
      assetId: 'source-text',
      mimeType: 'text/plain',
      contentUrl: 'https://example.test/text.txt',
    });
    const scene = (selectionMode: boolean) => (
      <CanvasSelectionModeContext.Provider value={selectionMode}>
        <CanvasPerformanceContext.Provider value={true}>
          <NodeContentContext.Provider value={content}>
            <AssetNode
              {...({
                id: node.id,
                data: node.data,
                selected: true,
                width: 220,
                height: 160,
              } as NodeProps<AssetFlowNode>)}
            />
          </NodeContentContext.Provider>
        </CanvasPerformanceContext.Provider>
      </CanvasSelectionModeContext.Provider>
    );
    const view = render(scene(false));
    fireEvent.doubleClick(await screen.findByText('原始正文'));
    const editor = screen.getByRole('textbox', { name: '编辑文字结果' });
    fireEvent.change(editor, { target: { value: '尚未提交的草稿' } });
    view.rerender(scene(true));
    updateViewport({ x: -2400, zoom: 0.3 });
    expect(screen.getByRole('textbox', { name: '编辑文字结果' })).toBe(editor);
    expect(editor).toHaveValue('尚未提交的草稿');
    expect(view.container.querySelector('.flow-asset-node')).toHaveAttribute(
      'data-render-detail',
      'full',
    );
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
    expect(content.saveText).not.toHaveBeenCalled();
    view.rerender(scene(false));
    expect(editor).toHaveValue('尚未提交的草稿');
    expect(fetchText).toHaveBeenCalledTimes(1);
  });

  it('选区模式保留已打开的编辑名称草稿和信息面板，信息面板继续显示执行计时', async () => {
    const interval = vi.spyOn(window, 'setInterval');
    const clearInterval = vi.spyOn(window, 'clearInterval');
    const onLabelChange = vi.fn();
    const node = makeNode({
      runStatus: 'running',
      runId: 'run-node-1',
      nodeTiming: { nodeId: 'node_1', startedAt: new Date().toISOString() },
    });
    const scene = (selectionMode: boolean) => (
      <CanvasSelectionModeContext.Provider value={selectionMode}>
        <NodeLabelChangeContext.Provider value={onLabelChange}>
          <AssetNode
            {...({ id: node.id, data: node.data, selected: true } as NodeProps<AssetFlowNode>)}
          />
        </NodeLabelChangeContext.Provider>
      </CanvasSelectionModeContext.Provider>
    );
    const view = render(scene(false));
    await userEvent.click(screen.getByRole('button', { name: '编辑节点名称：文案生成' }));
    const labelInput = screen.getByRole('textbox', { name: '编辑节点名称' });
    fireEvent.change(labelInput, { target: { value: '未提交的新名称' } });
    view.rerender(scene(true));
    expect(screen.getByRole('textbox', { name: '编辑节点名称' })).toBe(labelInput);
    expect(labelInput).toHaveValue('未提交的新名称');
    expect(onLabelChange).not.toHaveBeenCalled();
    view.rerender(scene(false));
    fireEvent.keyDown(labelInput, { key: 'Escape' });
    await userEvent.click(screen.getByRole('button', { name: '查看节点信息' }));
    const info = screen.getByRole('dialog', { name: '节点信息' });
    interval.mockClear();
    clearInterval.mockClear();
    view.rerender(scene(true));
    expect(screen.getByRole('dialog', { name: '节点信息' })).toBe(info);
    expect(within(info).getByText('运行', { selector: 'dt' }).nextElementSibling).toHaveTextContent(
      '运行中',
    );
    expect(
      within(info).getByText('任务 ID', { selector: 'dt' }).nextElementSibling,
    ).toHaveTextContent('run-node-1');
    expect(interval).not.toHaveBeenCalled();
    expect(clearInterval).not.toHaveBeenCalled();
    expect(screen.queryByRole('group')).not.toBeInTheDocument();
  });

  it('暂停隐藏悬浮卡片的计时，但运行进度继续更新且退出后恢复计时', () => {
    const interval = vi.spyOn(window, 'setInterval');
    const clearInterval = vi.spyOn(window, 'clearInterval');
    const node = makeNode({
      runStatus: 'running',
      nodeTiming: { nodeId: 'node_1', startedAt: new Date().toISOString() },
    });
    const scene = (selectionMode: boolean, runProgress: number) => (
      <CanvasSelectionModeContext.Provider value={selectionMode}>
        <AssetNode
          {...({
            id: node.id,
            data: { ...node.data, runProgress },
            selected: true,
          } as NodeProps<AssetFlowNode>)}
        />
      </CanvasSelectionModeContext.Provider>
    );
    const view = render(scene(false, 12));
    expect(interval).toHaveBeenCalledTimes(1);
    view.rerender(scene(true, 48));
    expect(clearInterval).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('运行进度 48%')).toHaveTextContent('48%');
    view.rerender(scene(false, 60));
    expect(interval).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('运行进度 60%')).toHaveTextContent('60%');
  });
});

describe('大画布按需显示', () => {
  it('共享视口观察，连续缩放保留已加载图片，远离后释放并在预热区恢复', async () => {
    const canvasObservers = mockCanvasVisibility();
    mockThumbnail(640, 480);
    const asset = makeNode({
      mediaType: 'image',
      assetId: 'viewport-image',
      mimeType: 'image/png',
      contentUrl: '/v1/assets/viewport-image/versions/1/content',
    });
    const text = { ...makeNode(), id: 'outside-node' };
    const scene = (selected: boolean) => (
      <CanvasPerformanceContext.Provider value>
        <div className="react-flow">
          <div className="react-flow__viewport">
            <AssetNode
              {...({ id: asset.id, data: asset.data, selected } as NodeProps<AssetFlowNode>)}
            />
            <AssetNode {...({ id: text.id, data: text.data } as NodeProps<AssetFlowNode>)} />
          </div>
        </div>
      </CanvasPerformanceContext.Provider>
    );
    const view = render(scene(false));
    const [imageShell, outsideShell] = view.container.querySelectorAll('.flow-asset-node');
    const viewport = view.container.querySelector<HTMLElement>('.react-flow__viewport')!;
    const handles = Array.from(imageShell.querySelectorAll('.react-flow__handle'));
    const fullSize = new DOMRect(0, 0, 220, 160);
    const compactSize = new DOMRect(0, 0, 66, 48);
    expect(canvasObservers()).toHaveLength(1);
    const [observer] = canvasObservers();
    expect(observer.options?.rootMargin).toBe('300px');
    act(() => {
      observer.notify(imageShell, true, fullSize);
      observer.notify(outsideShell, false, fullSize);
    });
    expect(imageShell).toHaveAttribute('data-render-detail', 'full');
    expect(outsideShell).toHaveAttribute('data-render-detail', 'offscreen');
    await waitFor(() =>
      expect(imageShell.querySelector('img')).toHaveAttribute('src', 'blob:node-thumbnail'),
    );
    const image = imageShell.querySelector('img')!;
    fireEvent.load(image);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const measure = vi.spyOn(imageShell, 'getBoundingClientRect').mockReturnValue(compactSize);
      await act(async () => {
        for (const zoom of [0.8, 0.6, 0.4, 0.3]) viewport.style.transform = `scale(${zoom})`;
      });
      expect(measure).not.toHaveBeenCalled();
      expect(imageShell).toHaveAttribute('data-render-detail', 'full');
      act(() => vi.advanceTimersByTime(150));
      expect(measure).toHaveBeenCalledOnce();
      expect(imageShell).toHaveAttribute('data-render-detail', 'compact');
      expect(imageShell.querySelector('img')).toBe(image);
      expect(Array.from(imageShell.querySelectorAll('.react-flow__handle'))).toEqual(handles);

      act(() => observer.notify(imageShell, false, compactSize));
      act(() => vi.advanceTimersByTime(500));
      expect(imageShell.querySelector('img')).toBe(image);
      act(() => observer.notify(imageShell, true, compactSize));
      act(() => vi.advanceTimersByTime(750));
      expect(imageShell.querySelector('img')).toBe(image);
      expect(thumbnails.acquireImageThumbnail).toHaveBeenCalledOnce();

      view.rerender(scene(true));
      act(() => observer.notify(imageShell, false, compactSize));
      act(() => vi.advanceTimersByTime(750));
      expect(imageShell).toHaveAttribute('data-render-detail', 'full');
      expect(imageShell.querySelector('img')).toBe(image);
      view.rerender(scene(false));
      expect(imageShell).toHaveAttribute('data-render-detail', 'offscreen');
      expect(imageShell.querySelector('img')).toBeNull();
      expect(Array.from(imageShell.querySelectorAll('.react-flow__handle'))).toEqual(handles);
      act(() => observer.notify(imageShell, true, fullSize));
      expect(imageShell).toHaveAttribute('data-render-detail', 'full');
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() =>
      expect(imageShell.querySelector('img')).toHaveAttribute('src', 'blob:node-thumbnail'),
    );
    expect(imageShell.querySelector('img')).not.toBe(image);
    expect(thumbnails.acquireImageThumbnail).toHaveBeenCalledTimes(2);
  });

  it('视频摘要排除停用来源，缺素材来源显示名称和待补齐原因', () => {
    const source = {
      ...makeNode({
        label: '有效图片',
        mediaType: 'image',
        resultAsset: { assetId: 'valid-image', version: 1 },
      }),
      id: 'valid',
    };
    const disabled = {
      ...source,
      id: 'disabled',
      data: { ...source.data, enabled: false },
    };
    const missing = {
      ...makeNode({ label: '缺失图片', mediaType: 'image' }),
      id: 'missing',
    };
    const sources = [source, disabled, missing];
    setFlowNodes(sources);
    nodeConnectionsMock.mockReturnValue(
      sources.map((node) => ({
        id: node.id,
        source: node.id,
        target: 'node_1',
        targetHandle: 'input:referenceImage',
      })),
    );
    renderNode(makeNode({ mediaType: 'video' }));
    expect(screen.getByLabelText('视频输入 1 项，1 项待补齐')).toHaveTextContent('待补齐 ×1');
    expect(screen.getByTitle('缺失图片：尚无素材')).toBeInTheDocument();
    act(() => {
      setFlowNodes([{ ...source, data: { ...source.data, enabled: false } }, disabled, missing]);
      viewportMock.listeners.forEach((listener) => listener());
    });
    expect(screen.getByLabelText('视频输入 0 项，1 项待补齐')).toBeInTheDocument();
  });

  it('视频摘要按 ID 查询来源和素材，节点移动不重算，冻结版本变化时更新', () => {
    const target = makeNode({ mediaType: 'video' });
    const source = {
      ...makeNode({ mediaType: 'image', mode: 'source', assetId: 'image-off-page' }),
      id: 'source',
    };
    const unrelatedNodes = Array.from({ length: 200 }, (_, index) => ({
      ...makeNode(),
      id: `unrelated-${index}`,
    }));
    setFlowNodes([target, source, ...unrelatedNodes]);
    nodeConnectionsMock.mockReturnValue([
      { id: 'ref', source: source.id, target: target.id, targetHandle: 'input:referenceImage' },
    ]);
    const asset: Asset = {
      id: 'unrelated-asset',
      name: '未连接的素材',
      mediaType: 'image',
      mimeType: 'image/png',
      status: 'ready',
      sizeBytes: 1,
      contentUrl: '/v1/assets/unrelated-asset/content',
      tags: [],
      latestVersion: 1,
    };
    const assets = new Map(unrelatedNodes.map(({ id }) => [id, { ...asset, id }]));
    const getNode = vi.spyOn(viewportMock.nodeLookup, 'get');
    const iterateNodes = vi.spyOn(viewportMock.nodeLookup, Symbol.iterator);
    const iterateAssets = vi.spyOn(assets, Symbol.iterator);
    const assetValues = vi.spyOn(assets, 'values');
    const summarize = vi.spyOn(videoInputSummary, 'summarizeConnectedVideoInputs');
    const scene = (node: AssetFlowNode) => (
      <AssetRetentionContext.Provider value={assets}>
        <AssetNode
          {...({
            id: node.id,
            data: node.data,
            positionAbsoluteX: node.position.x,
          } as NodeProps<AssetFlowNode>)}
        />
      </AssetRetentionContext.Provider>
    );
    const view = render(scene(target));
    expect(screen.getByTitle(`${source.data.label}：素材版本未知`)).toBeInTheDocument();
    expect(summarize).toHaveBeenCalledOnce();
    expect(summarize.mock.calls[0]?.[3]).toBe(assets);

    const movedTarget = { ...target, position: { x: 30, y: 50 } };
    const movedSource = { ...source, position: { x: 40, y: 60 } };
    act(() => {
      setFlowNodes([movedTarget, movedSource, ...unrelatedNodes]);
      viewportMock.listeners.forEach((listener) => listener());
    });
    view.rerender(scene(movedTarget));
    expect(summarize).toHaveBeenCalledOnce();
    expect(new Set(getNode.mock.calls.flat())).toEqual(new Set([source.id]));
    expect(iterateNodes).not.toHaveBeenCalled();
    expect(iterateAssets).not.toHaveBeenCalled();
    expect(assetValues).not.toHaveBeenCalled();

    view.rerender(
      scene({
        ...movedTarget,
        data: {
          ...movedTarget.data,
          resourceRefs: [
            {
              id: 'connected:source:source:image-off-page',
              assetId: 'image-off-page',
              assetVersion: 2,
              mediaType: 'image',
              name: source.data.label,
            },
          ],
        },
      }),
    );
    expect(screen.getByLabelText('视频输入 1 项')).toBeInTheDocument();
    expect(summarize).toHaveBeenCalledTimes(2);
  });

  it('图片节点不订阅全图连线；视频仅订阅自身入边', () => {
    renderNode(makeNode({ mediaType: 'image' }));
    expect(nodeConnectionsMock).not.toHaveBeenCalled();
    renderNode(makeNode({ mediaType: 'video' }));
    expect(nodeConnectionsMock).toHaveBeenCalledWith({ id: makeNode().id, handleType: 'target' });
  });

  it('视口外只留摘要和外壳；选中与移入视口恢复，尺寸不由内容改变', () => {
    const node = makeNode();
    const scene = (selected: boolean) => (
      <CanvasPerformanceContext.Provider value={true}>
        <AssetNode
          {...({
            id: node.id,
            data: node.data,
            selected,
            positionAbsoluteX: 2200,
            positionAbsoluteY: 100,
            width: 220,
            height: 160,
          } as NodeProps<AssetFlowNode>)}
        />
      </CanvasPerformanceContext.Provider>
    );
    const view = render(scene(false));
    const shell = view.container.querySelector('.flow-asset-node')!;
    expect(shell).toHaveAttribute('data-render-detail', 'full');
    expect(view.container.querySelector('.flow-node-floating-controls')).toBeNull();
    view.rerender(scene(true));
    expect(shell).toHaveAttribute('data-render-detail', 'full');
    expect(screen.getByRole('button', { name: '查看节点信息' })).toBeVisible();
    view.rerender(scene(false));
    updateViewport({ x: -1700 });
    expect(shell).toHaveAttribute('data-render-detail', 'full');
    expect(shell).not.toHaveStyle({ width: '220px' });
    expect(view.container.querySelector('.flow-node-floating-controls')).toBeNull();
  });

  it('大画布缩放不卸载预览且不触发未聚焦节点重渲染，聚焦才显示完整操作', () => {
    const node = makeNode();
    const onRender = vi.fn();
    const view = render(
      <CanvasPerformanceContext.Provider value={true}>
        <Profiler id="large-node" onRender={onRender}>
          <AssetNode
            {...({
              id: node.id,
              data: node.data,
              positionAbsoluteX: 100,
              positionAbsoluteY: 100,
              width: 220,
              height: 160,
            } as NodeProps<AssetFlowNode>)}
          />
        </Profiler>
      </CanvasPerformanceContext.Provider>,
    );
    const shell = view.container.querySelector('.flow-asset-node')!;
    updateViewport({ zoom: 0.3 });
    expect(shell).toHaveAttribute('data-render-detail', 'full');
    onRender.mockClear();
    updateViewport({ zoom: 0.31 });
    expect(onRender).not.toHaveBeenCalled();
    fireEvent.mouseEnter(shell);
    expect(shell).toHaveAttribute('data-render-detail', 'full');
    expect(screen.queryByRole('group', { name: '节点操作：文案生成' })).toBeNull();
    onRender.mockClear();
    updateViewport({ zoom: 0.32 });
    expect(onRender).not.toHaveBeenCalled();
    fireEvent.focus(shell);
    expect(screen.getByRole('button', { name: '查看节点信息' })).toBeVisible();
    fireEvent.mouseLeave(shell);
    expect(screen.getByRole('button', { name: '查看节点信息' })).toBeVisible();
    fireEvent.blur(shell, { relatedTarget: document.body });
    expect(shell).toHaveAttribute('data-render-detail', 'full');
    expect(screen.queryByRole('button', { name: '查看节点信息' })).not.toBeInTheDocument();
  });
});

it('已提交上游且未满 8900 秒的运行中节点不展示「强行中断」和「停止」按钮', async () => {
  const onForceFail = vi.fn();
  const node = makeNode({
    mediaType: 'video',
    runId: 'run_inflight_1',
    runStatus: 'processing',
    upstreamTaskId: 'task_upstream_1',
  });
  const { NodeForceFailContext } = await import('./AssetNode');
  const { NodeStopContext } = await import('./node-run-control');
  const { NodeRunContext } = await import('./node-run-context');
  const records = {
    [node.id]: {
      id: 'run_inflight_1',
      projectId: 'project-1',
      targetNodeId: node.id,
      status: 'processing',
      progress: 30,
      attempt: 1,
      platformJobId: 'task_upstream_1',
      createdAt: new Date(Date.now() - 7500 * 1000).toISOString(),
      updatedAt: new Date().toISOString(),
    } as never,
  };
  render(
    <NodeRunContext.Provider value={records}>
      <NodeStopContext.Provider value={vi.fn()}>
        <NodeForceFailContext.Provider value={onForceFail}>
          <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />
        </NodeForceFailContext.Provider>
      </NodeStopContext.Provider>
    </NodeRunContext.Provider>,
  );
  expect(screen.queryByRole('button', { name: '强行中断' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '停止' })).not.toBeInTheDocument();
});

it('超过 8900 秒仍无响应的死任务节点展示「强行中断」按钮并回调节点 ID', async () => {
  const user = userEvent.setup();
  const onForceFail = vi.fn();
  const node = makeNode({
    mediaType: 'video',
    runId: 'run_stuck_1',
    runStatus: 'processing',
    upstreamTaskId: 'task_upstream_1',
  });
  const { NodeForceFailContext } = await import('./AssetNode');
  const { NodeRunContext } = await import('./node-run-context');
  const records = {
    [node.id]: {
      id: 'run_stuck_1',
      projectId: 'project-1',
      targetNodeId: node.id,
      status: 'processing',
      progress: 10,
      attempt: 1,
      platformJobId: 'task_upstream_1',
      createdAt: new Date(Date.now() - 8905 * 1000).toISOString(),
      updatedAt: new Date().toISOString(),
    } as never,
  };
  render(
    <NodeRunContext.Provider value={records}>
      <NodeForceFailContext.Provider value={onForceFail}>
        <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />
      </NodeForceFailContext.Provider>
    </NodeRunContext.Provider>,
  );
  const button = screen.getByRole('button', { name: '强行中断' });
  await user.click(button);
  expect(onForceFail).toHaveBeenCalledExactlyOnceWith(node.id);
});

it('尚未发送到上游的 queued 节点展示「强行中断」按钮并回调节点 ID', async () => {
  const user = userEvent.setup();
  const onForceFail = vi.fn();
  const node = makeNode({
    mediaType: 'video',
    runId: 'run_unsent_1',
    runStatus: 'queued',
  });
  const { NodeForceFailContext } = await import('./AssetNode');
  const { NodeRunContext } = await import('./node-run-context');
  const records = {
    [node.id]: {
      id: 'run_unsent_1',
      projectId: 'project-1',
      targetNodeId: node.id,
      status: 'queued',
      progress: 0,
      attempt: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never,
  };
  render(
    <NodeRunContext.Provider value={records}>
      <NodeForceFailContext.Provider value={onForceFail}>
        <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />
      </NodeForceFailContext.Provider>
    </NodeRunContext.Provider>,
  );
  const button = screen.getByRole('button', { name: '强行中断' });
  await user.click(button);
  expect(onForceFail).toHaveBeenCalledExactlyOnceWith(node.id);
});

it('大画布图片节点在连续放大缩小时仅渲染一次，复用同一 img 节点且不重复拉取缩略图', async () => {
  mockThumbnail(640, 480);
  const onRender = vi.fn();
  const node = makeNode({
    mediaType: 'image',
    assetId: 'zoom-once-image',
    mimeType: 'image/png',
    contentUrl: '/v1/assets/zoom-once-image/versions/1/content',
  });
  const view = render(
    <CanvasPerformanceContext.Provider value={true}>
      <Profiler id="zoom-once-node" onRender={onRender}>
        <AssetNode
          {...({
            id: node.id,
            data: node.data,
            selected: false,
            positionAbsoluteX: 100,
            positionAbsoluteY: 100,
            width: 220,
            height: 160,
          } as NodeProps<AssetFlowNode>)}
        />
      </Profiler>
    </CanvasPerformanceContext.Provider>,
  );
  await waitFor(() =>
    expect(view.container.querySelector('img')).toHaveAttribute('src', 'blob:node-thumbnail'),
  );
  const initialImg = view.container.querySelector('img');
  expect(initialImg).not.toBeNull();
  expect(thumbnails.acquireImageThumbnail).toHaveBeenCalledTimes(1);
  onRender.mockClear();

  for (const zoom of [0.25, 1.5, 0.3, 1.0]) {
    updateViewport({ zoom });
    expect(view.container.querySelector('img')).toBe(initialImg);
  }
  expect(onRender).not.toHaveBeenCalled();
  expect(thumbnails.acquireImageThumbnail).toHaveBeenCalledTimes(1);
});

it('首次挂载沿用共享端口测量，只有语义端口布局改变才强制重测', () => {
  const node = makeNode({ mediaType: 'video' });
  const scene = (data: AssetFlowNode['data']) => (
    <AssetNode {...({ id: node.id, data } as NodeProps<AssetFlowNode>)} />
  );
  const view = render(scene(node.data));
  expect(updateNodeInternalsMock).not.toHaveBeenCalled();
  view.rerender(scene({ ...node.data, prompt: '仅提示词变化' }));
  expect(updateNodeInternalsMock).not.toHaveBeenCalled();
  view.rerender(scene({ ...node.data, videoMode: 'first_last_frame' }));
  expect(updateNodeInternalsMock).toHaveBeenCalledExactlyOnceWith(node.id);
});

describe('归档失败诊断', () => {
  /** 服务端 providerJob.payload 中的归档诊断字段，经运行记录传到节点信息。 */
  const archiveRun = {
    id: 'run_archive_failed',
    projectId: 'project_1',
    targetNodeId: 'node_1',
    status: 'failed',
    error:
      '生成已完成，归档失败（第 2 次尝试）：上游结果传输中断（已接收 1024 字节，Error：aborted，code ECONNRESET）。仅重试归档，不会重新生成',
    snapshot: { inputs: [] },
    providerJob: {
      payload: {
        firstArchiveError: 'provider result download cancelled or timed out',
        lastArchiveError: '上游结果传输中断（已接收 1024 字节，Error：aborted，code ECONNRESET）',
        archiveAttempt: 2,
        archiveStage: 'download',
        archiveFailures: [
          {
            attempt: 1,
            message: 'provider result download cancelled or timed out',
            at: '2026-11-02T15:40:47.790Z',
          },
          {
            attempt: 2,
            message: '上游结果传输中断（已接收 1024 字节，Error：aborted，code ECONNRESET）',
            at: '2026-11-02T15:42:14.786Z',
          },
        ],
      },
    },
  } as unknown as RunRecord;

  it('节点信息展示归档阶段、尝试次数与首末错误', async () => {
    renderNode(
      makeNode({
        runStatus: 'failed',
        runError: '生成已完成，归档失败（第 2 次尝试）：上游结果传输中断（已接收 1024 字节）',
      }),
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      { runs: { node_1: archiveRun } },
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '查看节点信息' }));
    const info = within(screen.getByRole('dialog', { name: '节点信息' }));
    expect(info.getByTestId('failure-diagnostics')).toBeInTheDocument();
    expect(info.getByText('归档阶段')).toBeInTheDocument();
    expect(info.getByTestId('failure-diagnostics-archive-stage')).toHaveTextContent('结果下载');
    expect(info.getByTestId('failure-diagnostics-archive-attempt')).toHaveTextContent(
      '第 2 次尝试',
    );
    expect(info.getByTestId('failure-diagnostics-archive-last-error')).toHaveTextContent(
      '上游结果传输中断（已接收 1024 字节，Error：aborted，code ECONNRESET）',
    );
    expect(info.getByTestId('failure-diagnostics-archive-first-error')).toHaveTextContent(
      'provider result download cancelled or timed out',
    );
    const attempts = info.getByTestId('failure-diagnostics-archive-attempts');
    expect(attempts).toBeInTheDocument();
    expect(within(attempts).getAllByRole('listitem')).toHaveLength(2);
  });

  it('缺少运行记录或仅普通失败时不渲染归档诊断', async () => {
    renderNode(makeNode({ runStatus: 'failed', runError: '上游生成失败' }));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '查看节点信息' }));
    const info = within(screen.getByRole('dialog', { name: '节点信息' }));
    expect(info.getByText('错误', { selector: 'dt' })).toBeInTheDocument();
    expect(info.queryByTestId('failure-diagnostics')).toBeNull();
  });

  it('Midjourney 四宫格节点展示拆图与左右放大/变体卡片并触发并发操作，已放大单图隐藏拆图与卡片', async () => {
    const onAction = vi.fn();
    const models = [
      {
        id: 'mj_imagine',
        name: 'mj_imagine',
        mediaTypes: ['image' as const],
        credentialId: 'cred-1',
      },
      {
        id: 'mj_upscale',
        name: 'mj_upscale',
        mediaTypes: ['image' as const],
        credentialId: 'cred-1',
      },
      {
        id: 'mj_variation',
        name: 'mj_variation',
        mediaTypes: ['image' as const],
        credentialId: 'cred-1',
      },
    ];
    const gridNode = makeNode({
      mediaType: 'image',
      mode: 'generate',
      modelAlias: 'mj_imagine',
      credentialId: 'cred-1',
      runStatus: 'succeeded',
      upstreamTaskId: 'task_mj_grid_1',
      resultAsset: {
        assetId: 'asset_grid_1',
        version: 1,
        contentUrl: 'https://assets.example/grid.png',
        mimeType: 'image/png',
      },
    });
    const gridRun = {
      id: 'run_grid_1',
      status: 'succeeded',
      modelAlias: 'mj_imagine',
      platformJobId: 'task_mj_grid_1',
      snapshot: { credentialId: 'cred-1' },
      result: {
        asset: { assetId: 'asset_grid_1', version: 1 },
        midjourneyAction: 'IMAGINE',
      },
    } as unknown as RunRecord;

    const { rerender } = renderNode(
      gridNode,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      {
        splitImage: vi.fn(),
        midjourneyActions: { models, onAction },
        runs: { node_1: gridRun },
      },
    );

    const user = userEvent.setup();
    expect(screen.getByRole('button', { name: '拆成四图' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'U/V 放大与变体' })).toBeNull();

    const upscaleCard = screen.getByRole('region', { name: 'Midjourney 放大卡片' });
    const variationCard = screen.getByRole('region', { name: 'Midjourney 变体卡片' });
    const emptySubmit = within(upscaleCard).getByRole('button', { name: '生成放大' });
    expect(emptySubmit).toBeDisabled();

    const u1Btn = within(upscaleCard).getByRole('button', { name: '卡片放大 U1' });
    const u3Btn = within(upscaleCard).getByRole('button', { name: '卡片放大 U3' });
    await user.click(u1Btn);
    await user.click(u3Btn);
    expect(u1Btn).toHaveAttribute('aria-pressed', 'true');
    expect(u3Btn).toHaveAttribute('aria-pressed', 'true');
    expect(onAction).not.toHaveBeenCalled();

    await user.click(within(upscaleCard).getByRole('button', { name: '生成放大' }));
    expect(onAction).toHaveBeenCalledExactlyOnceWith({
      sourceNodeId: 'node_1',
      items: [
        { action: 'upscale', index: 1, modelAlias: 'mj_upscale', credentialId: 'cred-1' },
        { action: 'upscale', index: 3, modelAlias: 'mj_upscale', credentialId: 'cred-1' },
      ],
      originTaskId: 'task_mj_grid_1',
      credentialId: 'cred-1',
      sourceAssetId: 'asset_grid_1',
      sourceAssetVersion: 1,
    });

    // 全选 / 取消全选
    await user.click(within(variationCard).getByRole('button', { name: '全选卡片变体 V1-V4' }));
    expect(within(variationCard).getByRole('button', { name: '生成变体' })).toHaveTextContent(
      '生成 (4)',
    );
    await user.click(within(variationCard).getByRole('button', { name: '取消全选卡片变体' }));
    expect(within(variationCard).getByRole('button', { name: '生成变体' })).toBeDisabled();

    // 节点信息对携带上游任务 ID 的图片节点也展示该字段
    await user.click(screen.getByRole('button', { name: '查看节点信息' }));
    const info = within(screen.getByRole('dialog', { name: '节点信息' }));
    expect(info.getByText('上游任务 ID')).toBeInTheDocument();
    expect(info.getByText('task_mj_grid_1')).toBeInTheDocument();

    // 已放大单图隐藏「拆成四图」和左右卡片
    const upscaledRun = {
      ...gridRun,
      modelAlias: 'mj_upscale',
      result: { asset: { assetId: 'asset_grid_1', version: 1 }, midjourneyAction: 'UPSCALE' },
    } as unknown as RunRecord;
    rerender(
      <AssetRetentionContext.Provider value={new Map()}>
        <NodeMidjourneyActionContext.Provider value={{ models, onAction }}>
          <NodeMediaDerivationContext.Provider value={{ splitImage: vi.fn() }}>
            <NodeRunContext.Provider value={{ node_1: upscaledRun }}>
              <AssetNode
                {...({
                  id: 'node_1',
                  data: { ...gridNode.data, modelAlias: 'mj_upscale' },
                  selected: true,
                } as NodeProps<AssetFlowNode>)}
              />
            </NodeRunContext.Provider>
          </NodeMediaDerivationContext.Provider>
        </NodeMidjourneyActionContext.Provider>
      </AssetRetentionContext.Provider>,
    );
    expect(screen.queryByRole('button', { name: '拆成四图' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Midjourney 放大卡片' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Midjourney 变体卡片' })).toBeNull();
  });

  it('已返回多张成图的 midjourney-v8.2 节点不显示「拆成四图」和 U/V 卡片', () => {
    const multiNode = makeNode({
      mediaType: 'image',
      mode: 'generate',
      modelAlias: 'midjourney-v8.2',
      runStatus: 'succeeded',
      resultAsset: { assetId: 'asset_mj_1', version: 1 },
    });
    const multiRun = {
      id: 'run_mj_multi',
      status: 'succeeded',
      modelAlias: 'midjourney-v8.2',
      snapshot: { credentialId: 'cred-1' },
      result: {
        asset: { assetId: 'asset_mj_1', version: 1 },
        imageAssets: [
          { assetId: 'asset_mj_1', version: 1 },
          { assetId: 'asset_mj_2', version: 1 },
          { assetId: 'asset_mj_3', version: 1 },
          { assetId: 'asset_mj_4', version: 1 },
        ],
      },
    } as unknown as RunRecord;

    renderNode(multiNode, undefined, undefined, undefined, true, undefined, undefined, {
      splitImage: vi.fn(),
      midjourneyActions: {
        models: [
          { id: 'mj_upscale', name: 'mj_upscale', mediaTypes: ['image'], credentialId: 'cred-1' },
        ],
        onAction: vi.fn(),
      },
      runs: { node_1: multiRun },
    });

    expect(screen.queryByRole('button', { name: '拆成四图' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'U/V 放大与变体' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Midjourney 放大卡片' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Midjourney 变体卡片' })).toBeNull();
  });

  it('拆图后的单个子图节点直接显示对应象限的放大/变体按钮，未配置模型时禁用提示', async () => {
    const onAction = vi.fn();
    const quadrantNode = makeNode({
      mediaType: 'image',
      mode: 'source',
      assetId: 'asset_q3',
      contentUrl: 'https://assets.example/q3.png',
      mimeType: 'image/png',
      midjourneySource: {
        originTaskId: 'task_mj_grid_9',
        index: 3,
        sourceNodeId: 'node_grid',
        credentialId: 'cred-1',
      },
    });
    const { rerender } = renderNode(
      quadrantNode,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      {
        midjourneyActions: {
          models: [
            {
              id: 'MJ放大',
              name: 'MJ放大',
              mediaTypes: ['image'],
              credentialId: 'cred-1',
              capabilities: { midjourneyAction: 'upscale' },
            },
          ],
          onAction,
        },
      },
    );

    const upscaleBtn = screen.getByRole('button', { name: '放大 U3' });
    const variationBtn = screen.getByRole('button', { name: '变体 V3' });
    expect(upscaleBtn).toBeEnabled();
    expect(variationBtn).toBeDisabled();

    const user = userEvent.setup();
    await user.hover(variationBtn);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('未配置 mj_variation 模型');
    await user.unhover(variationBtn);

    await user.click(upscaleBtn);
    expect(onAction).toHaveBeenCalledWith({
      sourceNodeId: 'node_1',
      items: [{ action: 'upscale', index: 3 }],
      originTaskId: 'task_mj_grid_9',
      credentialId: 'cred-1',
      sourceAssetId: 'asset_q3',
    });

    // 确保无模型时两个按钮均禁用
    rerender(
      <AssetRetentionContext.Provider value={new Map()}>
        <NodeMidjourneyActionContext.Provider value={{ models: [], onAction }}>
          <AssetNode
            {...({
              id: 'node_1',
              data: quadrantNode.data,
              selected: true,
            } as NodeProps<AssetFlowNode>)}
          />
        </NodeMidjourneyActionContext.Provider>
      </AssetRetentionContext.Provider>,
    );
    expect(screen.getByRole('button', { name: '放大 U3' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '变体 V3' })).toBeDisabled();
  });

  it('右侧放大与变体卡片由聚焦或选中显示，生成按钮与象限同行，复用节点模型选择器', async () => {
    window.localStorage.removeItem('mc_mj_action_model_upscale');
    window.localStorage.removeItem('mc_mj_action_model_variation');
    try {
      const onAction = vi.fn();
      const models = [
        {
          id: 'mj_upscale',
          name: 'mj_upscale',
          mediaTypes: ['image' as const],
          credentialId: 'cred-1',
          group: 'NB生图',
          available: false,
          unavailableReason: 'missing_profile',
        },
        {
          id: 'custom_upscale_pro',
          name: 'custom_upscale_pro',
          mediaTypes: ['image' as const],
          credentialId: 'cred-2',
          group: 'VIP',
          available: true,
        },
        {
          id: 'custom_var_model',
          name: 'custom_var_model',
          mediaTypes: ['image' as const],
          credentialId: 'cred-1',
          group: 'NB生图',
          available: true,
        },
      ];
      const gridNode = makeNode({
        mediaType: 'image',
        mode: 'generate',
        modelAlias: 'mj_imagine',
        credentialId: 'cred-1',
        runStatus: 'succeeded',
        upstreamTaskId: 'task_mj_grid_card_1',
        resultAsset: {
          assetId: 'asset_grid_card_1',
          version: 1,
          contentUrl: 'https://assets.example/grid-card.png',
          mimeType: 'image/png',
        },
      });
      const gridRun = {
        id: 'run_grid_card_1',
        status: 'succeeded',
        modelAlias: 'mj_imagine',
        platformJobId: 'task_mj_grid_card_1',
        snapshot: { credentialId: 'cred-1' },
        result: {
          asset: { assetId: 'asset_grid_card_1', version: 1 },
          midjourneyAction: 'IMAGINE',
        },
      } as unknown as RunRecord;

      const { container, rerender } = renderNode(
        gridNode,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        {
          midjourneyActions: { models, onAction },
          runs: { node_1: gridRun },
        },
      );

      expect(screen.queryByRole('region', { name: 'Midjourney 放大卡片' })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Midjourney 变体卡片' })).toBeNull();

      const user = userEvent.setup();
      const assetNodeEl = container.querySelector('.flow-asset-node')!;
      await user.hover(assetNodeEl);
      expect(screen.queryByRole('group', { name: 'Midjourney 放大与变体悬浮卡片' })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Midjourney 放大卡片' })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Midjourney 变体卡片' })).toBeNull();

      fireEvent.focus(assetNodeEl);
      const focusDock = screen.getByRole('group', { name: 'Midjourney 放大与变体悬浮卡片' });
      expect(focusDock).toHaveClass('flow-node-mj-floating-dock');
      expect(focusDock).toContainElement(
        screen.getByRole('region', { name: 'Midjourney 放大卡片' }),
      );
      expect(focusDock).toContainElement(
        screen.getByRole('region', { name: 'Midjourney 变体卡片' }),
      );
      await user.unhover(assetNodeEl);
      expect(focusDock).toBeInTheDocument();
      fireEvent.blur(assetNodeEl, { relatedTarget: document.body });
      expect(screen.queryByRole('region', { name: 'Midjourney 放大卡片' })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Midjourney 变体卡片' })).toBeNull();

      rerender(
        <AssetRetentionContext.Provider value={new Map()}>
          <NodeMidjourneyActionContext.Provider value={{ models, onAction }}>
            <NodeRunContext.Provider value={{ node_1: gridRun }}>
              <AssetNode
                {...({
                  id: 'node_1',
                  data: gridNode.data,
                  selected: true,
                } as NodeProps<AssetFlowNode>)}
              />
            </NodeRunContext.Provider>
          </NodeMidjourneyActionContext.Provider>
        </AssetRetentionContext.Provider>,
      );

      const upscaleCard = screen.getByRole('region', { name: 'Midjourney 放大卡片' });
      const variationCard = screen.getByRole('region', { name: 'Midjourney 变体卡片' });
      expect(upscaleCard).toBeInTheDocument();
      expect(variationCard).toBeInTheDocument();

      // 复用 NodeParameterSelect：触发器不再误导拼写（待定价），下拉中展示真实 unavailableReason
      const upscaleTrigger = within(upscaleCard).getByRole('combobox', {
        name: '放大模型：mj_upscale · NB生图',
      });
      expect(upscaleCard).not.toHaveTextContent('待定价');
      await user.click(upscaleTrigger);
      const upscaleListbox = await screen.findByRole('listbox', { name: '放大模型选项' });
      expect(within(upscaleListbox).getByText('未声明图片端点')).toBeInTheDocument();
      const upscaleCategoryTabs = screen.getByRole('tablist', { name: '放大模型分类' });
      await user.click(within(upscaleCategoryTabs).getByRole('tab', { name: /VIP/ }));
      const vipUpscaleListbox = await screen.findByRole('listbox', { name: '放大模型选项' });
      await user.click(
        within(vipUpscaleListbox).getByRole('option', { name: 'custom_upscale_pro VIP' }),
      );

      // 放大卡片不显示份数下拉，生成按钮与 U1-U4 同处一行
      expect(within(upscaleCard).queryByRole('combobox', { name: '放大份数' })).toBeNull();
      const u1Button = within(upscaleCard).getByRole('button', { name: '卡片放大 U1' });
      const submitUpscale = within(upscaleCard).getByRole('button', { name: '生成放大' });
      expect(u1Button.closest('.flow-node-mj-card-action-row')).toBe(
        submitUpscale.closest('.flow-node-mj-card-action-row'),
      );
      await user.click(u1Button);
      await user.click(within(upscaleCard).getByRole('button', { name: '卡片放大 U3' }));
      expect(submitUpscale).toHaveTextContent('生成 (2)');
      await user.click(submitUpscale);
      expect(onAction).toHaveBeenLastCalledWith({
        sourceNodeId: 'node_1',
        items: [
          {
            action: 'upscale',
            index: 1,
            modelAlias: 'custom_upscale_pro',
            credentialId: 'cred-2',
          },
          {
            action: 'upscale',
            index: 3,
            modelAlias: 'custom_upscale_pro',
            credentialId: 'cred-2',
          },
        ],
        originTaskId: 'task_mj_grid_card_1',
        credentialId: 'cred-1',
        sourceAssetId: 'asset_grid_card_1',
        sourceAssetVersion: 1,
      });

      // 变体卡片未命中命名约定时可手动从同款下拉选出变体模型并选择每项生成份数
      const submitVariation = within(variationCard).getByRole('button', { name: '生成变体' });
      expect(submitVariation).toBeDisabled();
      await user.click(within(variationCard).getByRole('combobox', { name: '变体模型：未设置' }));
      const variationListbox = await screen.findByRole('listbox', { name: '变体模型选项' });
      await user.click(
        within(variationListbox).getByRole('option', { name: 'custom_var_model NB生图' }),
      );
      await user.click(within(variationCard).getByRole('button', { name: '卡片变体 V2' }));
      await user.selectOptions(
        within(variationCard).getByRole('combobox', { name: '变体份数' }),
        '每项 2 份',
      );
      expect(submitVariation).toBeEnabled();
      expect(submitVariation).toHaveTextContent('生成 (2)');
      await user.click(submitVariation);
      expect(onAction).toHaveBeenLastCalledWith({
        sourceNodeId: 'node_1',
        items: [
          {
            action: 'variation',
            index: 2,
            modelAlias: 'custom_var_model',
            credentialId: 'cred-1',
          },
        ],
        repeatCount: 2,
        originTaskId: 'task_mj_grid_card_1',
        credentialId: 'cred-1',
        sourceAssetId: 'asset_grid_card_1',
        sourceAssetVersion: 1,
      });

      // 拆图后的单图节点聚焦时锁死对应象限并可直接在右侧卡片选模型生成
      const quadrantNode = makeNode({
        mediaType: 'image',
        mode: 'source',
        assetId: 'asset_q4',
        contentUrl: 'https://assets.example/q4.png',
        mimeType: 'image/png',
        midjourneySource: {
          originTaskId: 'task_mj_grid_card_1',
          index: 4,
          sourceNodeId: 'node_grid',
          credentialId: 'cred-1',
        },
      });
      rerender(
        <AssetRetentionContext.Provider value={new Map()}>
          <NodeMidjourneyActionContext.Provider value={{ models, onAction }}>
            <AssetNode
              {...({
                id: 'node_q4',
                data: quadrantNode.data,
                selected: true,
              } as NodeProps<AssetFlowNode>)}
            />
          </NodeMidjourneyActionContext.Provider>
        </AssetRetentionContext.Provider>,
      );
      const qUpscaleCard = screen.getByRole('region', { name: 'Midjourney 放大卡片' });
      expect(within(qUpscaleCard).getByText('当前图片：U4')).toBeInTheDocument();
      const qVariationCard = screen.getByRole('region', { name: 'Midjourney 变体卡片' });
      expect(within(qVariationCard).getByText('当前图片：V4')).toBeInTheDocument();
      await user.click(within(qVariationCard).getByRole('button', { name: '生成变体' }));
      expect(onAction).toHaveBeenLastCalledWith({
        sourceNodeId: 'node_q4',
        items: [
          {
            action: 'variation',
            index: 4,
            modelAlias: 'custom_var_model',
            credentialId: 'cred-1',
          },
        ],
        originTaskId: 'task_mj_grid_card_1',
        credentialId: 'cred-1',
        sourceAssetId: 'asset_q4',
      });
    } finally {
      window.localStorage.removeItem('mc_mj_action_model_upscale');
      window.localStorage.removeItem('mc_mj_action_model_variation');
    }
  });

  it('视频超分节点展示专属徽标、空态引导和源视频状态摘要', () => {
    const node = makeNode({
      mediaType: 'video',
      mode: 'generate',
      modelAlias: '视频超分',
    });
    const view = render(
      <AssetNode {...({ id: node.id, data: node.data } as NodeProps<AssetFlowNode>)} />,
    );
    expect(screen.getByText('视频超分 2×')).toBeVisible();
    expect(screen.getByText('待超分视频')).toBeVisible();
    expect(screen.getByText('连入视频节点，或点击上传 / 选择源视频')).toBeVisible();
    expect(screen.getByText('视频超分 · 2×')).toBeVisible();
    expect(screen.getByText('未选源视频')).toBeVisible();
    expect(screen.queryByText('全能参考')).not.toBeInTheDocument();

    const withVideo = makeNode({
      mediaType: 'video',
      mode: 'generate',
      modelAlias: '视频超分',
      resourceRefs: [
        {
          id: 'attached-video',
          assetId: 'asset-v1',
          assetVersion: 1,
          mediaType: 'video',
          name: '测试视频.mp4',
          attached: true,
        },
      ],
    });
    view.rerender(
      <AssetNode {...({ id: withVideo.id, data: withVideo.data } as NodeProps<AssetFlowNode>)} />,
    );
    expect(screen.getByText('已选源视频')).toBeVisible();
  });
});
