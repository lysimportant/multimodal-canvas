import { createContext, useLayoutEffect, useRef, useState } from 'react';
import type { ReactFlowState } from '@xyflow/react';

/** 达到此规模才启用内容按需挂载，小画布保持既有展示。 */
export const LARGE_CANVAS_NODE_COUNT = 100;
/** 预热屏幕四周 300px，平移时提前请求缩略图，单位为屏幕像素。 */
const PREVIEW_OVERSCAN = 300;
/** 小于 90px 的节点详情不可读，改为类型、名称和状态摘要。 */
const COMPACT_NODE_PIXELS = 90;
/** 缩放停止后更新摘要，回到边缘时保留预览一个短窗口。 */
const VIEWPORT_SETTLE_MS = 120;
const PREVIEW_RELEASE_MS = 700;
/** 仅控制节点内部内容，不卸载外框、端口或修改真实画布。 */
export const CanvasPerformanceContext = createContext(false);
type PortUpdates = Parameters<ReactFlowState['updateNodeInternals']>[0];
export const CanvasPortContext = createContext<ReturnType<typeof createCanvasPortQueue> | null>(
  null,
);

/** 图片解码可能在同一帧改变多处锚点。每张画布每帧只测量一次，避免逐图通知全部订阅者。 */
export function createCanvasPortQueue(flush: (updates: PortUpdates) => void) {
  let pending: PortUpdates = new Map();
  let frame: number | undefined;
  function cancel() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    pending.clear();
  }
  return {
    cancel,
    schedule(id: string, nodeElement: HTMLDivElement) {
      const update = { id, nodeElement, force: true };
      pending.set(id, update);
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        const updates = pending;
        pending = new Map();
        if (updates.size) flush(updates);
      });
      return () => {
        if (pending.get(id) !== update) return;
        pending.delete(id);
        if (!pending.size) cancel();
      };
    },
  };
}
/** 节点内容级别；完整、缩放摘要或视口外占位。 */
export type NodeRenderDetail = 'full' | 'compact' | 'offscreen';

function visibleNodeDetail(
  width: number,
  height: number,
  previous?: NodeRenderDetail,
): NodeRenderDetail {
  const threshold = previous === 'compact' ? COMPACT_NODE_PIXELS + 10 : COMPACT_NODE_PIXELS;
  return Math.max(width, height) < threshold ? 'compact' : 'full';
}

/**
 * 根据屏幕占用决定内容级别；调用方须为正在编辑、播放或预览的节点强制 full。
 * @param viewport 当前画布变换及尺寸，平移和尺寸单位为屏幕像素。
 * @param node 节点绝对位置及用户设置的宽高，单位为画布坐标。
 * @returns 不影响节点几何或连线的显示级别；画布尚未测量时返回 full。
 */
export function getNodeRenderDetail(
  viewport: { transform: readonly [number, number, number]; width: number; height: number },
  node: { x: number; y: number; width: number; height: number },
): NodeRenderDetail {
  if (!viewport.width || !viewport.height) return 'full';
  const [panX, panY, zoom] = viewport.transform;
  const left = node.x * zoom + panX;
  const top = node.y * zoom + panY;
  if (
    left + node.width * zoom < -PREVIEW_OVERSCAN ||
    top + node.height * zoom < -PREVIEW_OVERSCAN ||
    left > viewport.width + PREVIEW_OVERSCAN ||
    top > viewport.height + PREVIEW_OVERSCAN
  )
    return 'offscreen';
  return visibleNodeDetail(node.width * zoom, node.height * zoom);
}

type ObservedNode = {
  near: boolean;
  detail?: NodeRenderDetail;
  release?: ReturnType<typeof setTimeout>;
  report: (detail: NodeRenderDetail) => void;
};

const observers = new WeakMap<HTMLElement, ReturnType<typeof observeCanvas>>();

/** 一张画布共享进入预热区、尺寸变化和缩放结束的观察。 */
function observeCanvas(canvas: HTMLElement, viewport: HTMLElement) {
  const nodes = new Map<Element, ObservedNode>();
  let settle: ReturnType<typeof setTimeout> | undefined;
  const report = (node: ObservedNode, detail: NodeRenderDetail) => {
    if (node.detail === detail) return;
    node.detail = detail;
    node.report(detail);
  };
  const measure = (element: Element, node = nodes.get(element)) => {
    if (!node?.near) return;
    const { width, height } = element.getBoundingClientRect();
    report(node, visibleNodeDetail(width, height, node.detail));
  };
  const intersection = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const node = nodes.get(entry.target);
        if (!node) continue;
        node.near = entry.isIntersecting;
        clearTimeout(node.release);
        if (node.near) {
          const { width, height } = entry.boundingClientRect;
          report(node, visibleNodeDetail(width, height, node.detail));
        } else if (node.detail === undefined) {
          report(node, 'offscreen');
        } else if (node.detail !== 'offscreen') {
          node.release = setTimeout(() => report(node, 'offscreen'), PREVIEW_RELEASE_MS);
        }
      }
    },
    { root: canvas, rootMargin: `${PREVIEW_OVERSCAN}px` },
  );
  const resize =
    typeof ResizeObserver === 'undefined'
      ? undefined
      : new ResizeObserver((entries) => {
          for (const { target } of entries) measure(target);
        });
  const transform = new MutationObserver(() => {
    clearTimeout(settle);
    settle = setTimeout(
      () => nodes.forEach((node, element) => measure(element, node)),
      VIEWPORT_SETTLE_MS,
    );
  });
  transform.observe(viewport, { attributes: true, attributeFilter: ['style'] });

  return (element: HTMLElement, onDetail: ObservedNode['report']) => {
    const node: ObservedNode = { near: false, report: onDetail };
    nodes.set(element, node);
    intersection.observe(element);
    resize?.observe(element);
    return () => {
      intersection.unobserve(element);
      resize?.unobserve(element);
      clearTimeout(node.release);
      nodes.delete(element);
      if (nodes.size === 0) {
        clearTimeout(settle);
        intersection.disconnect();
        resize?.disconnect();
        transform.disconnect();
        observers.delete(viewport);
      }
    };
  };
}

export function useNodeRenderDetail(enabled: boolean, keepFull: boolean) {
  const nodeShell = useRef<HTMLDivElement>(null);
  const canObserve =
    enabled &&
    typeof IntersectionObserver !== 'undefined' &&
    typeof MutationObserver !== 'undefined';
  const [detail, setDetail] = useState<NodeRenderDetail>(() => (canObserve ? 'offscreen' : 'full'));

  useLayoutEffect(() => {
    const element = nodeShell.current;
    const viewport = element?.closest<HTMLElement>('.react-flow__viewport');
    const canvas = viewport?.closest<HTMLElement>('.react-flow');
    if (!canObserve || !element || !viewport || !canvas) {
      setDetail('full');
      return;
    }
    let observe = observers.get(viewport);
    if (!observe) {
      observe = observeCanvas(canvas, viewport);
      observers.set(viewport, observe);
    }
    return observe(element, setDetail);
  }, [canObserve]);

  return { nodeShell, renderDetail: !canObserve || keepFull ? 'full' : detail };
}
