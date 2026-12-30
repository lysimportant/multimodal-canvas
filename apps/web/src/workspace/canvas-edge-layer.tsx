import { memo, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useStore, useStoreApi } from '@xyflow/react';
import type { FlowEdge } from '../canvas-utils';
import { CanvasFanout } from './canvas-fanout';
import { createEdgeBatch, parseEdgeCurve } from './canvas-edge-batch';

import './canvas-edge-layer.css';

export type CanvasEdgeLayerViewport = {
  x: number;
  y: number;
  zoom: number;
  width: number;
  height: number;
  devicePixelRatio: number;
};

export type CanvasEdgeLayerLayout = {
  left: number;
  top: number;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
};

type CanvasEdgePathCache = {
  data: string;
  className: string;
  parentClassName: string;
  inlineStyle: string;
  styleRevision: unknown;
  shape?: Path2D | undefined;
  stroke: string;
  strokeWidth: number;
  curve?: number[] | undefined;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  lineDash: number[];
  lineDashOffset: number;
  alpha: number;
  markerAttributes: string;
};

const canvasEdgePathCache = new WeakMap<SVGPathElement, CanvasEdgePathCache>();
type CanvasEdgeCurveBounds = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};
type CanvasEdgeCurveGeometry = {
  data: string;
  curve?: number[];
  bounds?: CanvasEdgeCurveBounds;
};
const canvasEdgeCurveGeometryCache = new WeakMap<SVGPathElement, CanvasEdgeCurveGeometry>();

function getCanvasEdgeCurveGeometry(path: SVGPathElement, data: string): CanvasEdgeCurveGeometry {
  const previous = canvasEdgeCurveGeometryCache.get(path);
  if (previous?.data === data) return previous;
  const curve = parseEdgeCurve(data);
  const bounds = curve
    ? {
        left: Math.min(curve[0]!, curve[2]!, curve[4]!, curve[6]!),
        top: Math.min(curve[1]!, curve[3]!, curve[5]!, curve[7]!),
        right: Math.max(curve[0]!, curve[2]!, curve[4]!, curve[6]!),
        bottom: Math.max(curve[1]!, curve[3]!, curve[5]!, curve[7]!),
      }
    : undefined;
  const geometry = { data, curve, bounds };
  canvasEdgeCurveGeometryCache.set(path, geometry);
  return geometry;
}

function curveIntersectsCanvas(bounds: CanvasEdgeCurveBounds, layout: CanvasEdgeLayerLayout) {
  // Cubic curves remain inside their control-point hull. A small world-space pad keeps thick
  // strokes visible at the overscan boundary without sending distant fanout curves to the GPU.
  const padding = 8;
  return !(
    bounds.right < layout.left - padding ||
    bounds.left > layout.left + layout.width + padding ||
    bounds.bottom < layout.top - padding ||
    bounds.top > layout.top + layout.height + padding
  );
}

/** Map a viewport-sized canvas into React Flow's transformed world coordinates. */
export function getCanvasEdgeLayerLayout(
  viewport: CanvasEdgeLayerViewport,
): CanvasEdgeLayerLayout | null {
  const { x, y, zoom, width, height, devicePixelRatio } = viewport;
  if (
    ![x, y, zoom, width, height, devicePixelRatio].every(Number.isFinite) ||
    zoom <= 0 ||
    width <= 0 ||
    height <= 0 ||
    devicePixelRatio <= 0
  ) {
    return null;
  }
  return {
    left: -x / zoom,
    top: -y / zoom,
    width: width / zoom,
    height: height / zoom,
    pixelWidth: Math.max(1, Math.round(width * devicePixelRatio)),
    pixelHeight: Math.max(1, Math.round(height * devicePixelRatio)),
  };
}

/** Draw the existing visible edge paths into one high-DPI canvas for the prototype. */
export function drawCanvasEdgePaths(
  canvas: HTMLCanvasElement,
  edgeLayer: ParentNode,
  viewport: CanvasEdgeLayerViewport,
  styleRevision?: unknown,
  batch?: ReturnType<typeof createEdgeBatch>,
): number {
  const paths = Array.from(edgeLayer.querySelectorAll<SVGPathElement>('.canvas-flow-edge-path'));
  const layout = getCanvasEdgeLayerLayout(viewport);
  const context = canvas.getContext('2d');
  if (!layout || !context || context.isContextLost?.()) {
    canvas.dataset.batchCount = '0';
    for (const path of paths) path.removeAttribute('data-canvas-painted');
    return 0;
  }

  canvas.style.left = `${layout.left}px`;
  canvas.style.top = `${layout.top}px`;
  canvas.style.width = `${layout.width}px`;
  canvas.style.height = `${layout.height}px`;
  if (canvas.width !== layout.pixelWidth) canvas.width = layout.pixelWidth;
  if (canvas.height !== layout.pixelHeight) canvas.height = layout.pixelHeight;

  const ratio = viewport.devicePixelRatio;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.setTransform(
    ratio * viewport.zoom,
    0,
    0,
    ratio * viewport.zoom,
    ratio * viewport.x,
    ratio * viewport.y,
  );
  const painted = new Map<SVGPathElement, CanvasEdgePathCache>();
  try {
    const fanoutStyles = new Map<Element, Map<string, CSSStyleDeclaration>>();
    for (const path of paths) {
      const data = path.getAttribute('d');
      const edge = path.parentElement;
      if (!data || !edge?.classList.contains('react-flow__edge')) continue;
      const fan = edge.parentElement?.classList.contains('canvas-fanout')
        ? edge.parentElement
        : null;
      const geometry = getCanvasEdgeCurveGeometry(path, data);
      if (geometry.bounds && !curveIntersectsCanvas(geometry.bounds, layout)) continue;
      const className =
        (path.getAttribute('class') ?? '') +
        (fan?.hasAttribute('data-emphasized') ? ' emphasized' : '');
      const parentClassName = edge.getAttribute('class') ?? '';
      const inlineStyle = path.getAttribute('style') ?? '';
      const markerAttributes = ['marker-start', 'marker-mid', 'marker-end']
        .map((attribute) => path.getAttribute(attribute) ?? '')
        .join('|');
      let cached = canvasEdgePathCache.get(path);
      const styleChanged =
        !cached ||
        cached.className !== className ||
        cached.parentClassName !== parentClassName ||
        cached.inlineStyle !== inlineStyle ||
        cached.markerAttributes !== markerAttributes ||
        cached.styleRevision !== styleRevision;
      if (styleChanged) {
        const styleCache = fan && fanoutStyles.get(fan);
        let style = styleCache?.get(className);
        if (!style) {
          style = getComputedStyle(path);
          if (fan) {
            const cache = styleCache ?? new Map<string, CSSStyleDeclaration>();
            cache.set(className, style);
            fanoutStyles.set(fan, cache);
          }
        }
        const hasMarkers = ['marker-start', 'marker-mid', 'marker-end'].some((name) => {
          const marker = path.getAttribute(name) || style.getPropertyValue(name);
          return marker && marker !== 'none';
        });
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.stroke === 'none' ||
          style.stroke.startsWith('url(') ||
          style.animationName !== 'none' ||
          path.classList.contains('canvas-edge-effect-marching') ||
          hasMarkers
        ) {
          canvasEdgePathCache.delete(path);
          continue;
        }
        const lineDash = style.strokeDasharray
          .split(/[ ,]+/)
          .map((entry) => Number.parseFloat(entry))
          .filter(Number.isFinite);
        const alpha = Number(style.strokeOpacity || 1);
        cached = {
          data,
          className,
          parentClassName,
          inlineStyle,
          styleRevision,
          shape: cached?.data === data ? cached.shape : undefined,
          curve: !lineDash.length && alpha === 1 ? geometry.curve : undefined,
          stroke: style.stroke,
          strokeWidth: Number.parseFloat(style.strokeWidth) || 1,
          lineCap: style.strokeLinecap as CanvasLineCap,
          lineJoin: style.strokeLinejoin as CanvasLineJoin,
          lineDash,
          lineDashOffset: Number.parseFloat(style.strokeDashoffset) || 0,
          alpha,
          markerAttributes,
        };
        canvasEdgePathCache.set(path, cached);
      } else if (cached && cached.data !== data) {
        cached = {
          ...cached,
          data,
          shape: undefined,
          curve: !cached.lineDash.length && cached.alpha === 1 ? geometry.curve : undefined,
        };
        canvasEdgePathCache.set(path, cached);
      }
      if (!cached) continue;
      painted.set(path, cached);
    }
    // 合并相邻连续曲线，颜色与宽度按实例传入，保持 SVG 画序。
    const entries = Array.from(painted.values());
    let batched = 0;
    for (let i = 0; i < entries.length;) {
      const entry = entries[i]!;
      let end = i + 1;
      if (batch && entry.curve) {
        while (end < entries.length && entries[end]!.curve) end++;
      }
      if (batch && end - i >= 32) {
        const group = entries.slice(i, end);
        if (
          batch.draw(
            context,
            group.map((e) => e.curve!),
            group.map((e) => e.stroke),
            group.map((e) => e.strokeWidth),
            ratio * viewport.x,
            ratio * viewport.y,
            ratio * viewport.zoom,
          )
        ) {
          batched += group.length;
          i = end;
          continue;
        }
      }
      for (; i < end; i++) {
        const cached = entries[i]!;
        const shape = (cached.shape ??= new Path2D(cached.data));
        context.globalAlpha = cached.alpha;
        context.strokeStyle = cached.stroke;
        context.lineWidth = cached.strokeWidth;
        context.lineCap = cached.lineCap;
        context.lineJoin = cached.lineJoin;
        context.setLineDash(cached.lineDash);
        context.lineDashOffset = cached.lineDashOffset;
        context.stroke(shape);
      }
      context.globalAlpha = 1;
    }
    canvas.dataset.batchCount = String(batched);
  } catch {
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    canvas.dataset.batchCount = '0';
    painted.clear();
  }
  // 所有样式读取结束后再提交标记。新边在接管前仍有 SVG。
  for (const path of paths) {
    if (painted.has(path)) {
      if (!path.hasAttribute('data-canvas-painted'))
        path.setAttribute('data-canvas-painted', 'true');
    } else path.removeAttribute('data-canvas-painted');
  }
  return painted.size;
}

export function shouldScheduleCanvasEdgePaint(
  records: readonly MutationRecord[],
  canvas: HTMLCanvasElement,
  viewportMoving: boolean,
): boolean {
  for (const record of records) {
    if (record.target === canvas) continue;
    // 透明命中区在松手时同步，不影响基础路径的绘制。
    if (
      record.attributeName === 'd' &&
      record.target instanceof Element &&
      !record.target.classList.contains('canvas-flow-edge-path')
    )
      continue;
    if (!viewportMoving) return true;
    if (record.type === 'childList') {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        const paths = node.matches('.canvas-flow-edge-path')
          ? [node]
          : Array.from(node.querySelectorAll('.canvas-flow-edge-path'));
        if (paths.some((path) => Boolean(path.getAttribute('d')))) return true;
      }
      continue;
    }
    if (record.type === 'attributes' && record.attributeName === 'd') {
      if (record.target instanceof Element && record.target.getAttribute('d')) return true;
      continue;
    }
    return true;
  }
  return false;
}

type CanvasEdgeLayerPrototypeProps = {
  renderRevision: unknown;
  fanout?: Map<string, FlowEdge[]> | undefined;
  selected: ReadonlySet<string>;
  dragging: string[];
  selectionRevision: string;
  appearanceRevision: unknown;
};

export const CanvasEdgeLayerPrototype = memo(function CanvasEdgeLayerPrototype(
  props: CanvasEdgeLayerPrototypeProps,
) {
  const flowStore = useStoreApi();
  const domNode = useStore((state) => state.domNode);
  const edgeLayer = domNode?.querySelector<HTMLElement>('.react-flow__edges');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const revision = useRef(props.appearanceRevision);
  const refresh = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !edgeLayer) return;
    let frame = 0;
    let batch: ReturnType<typeof createEdgeBatch>;
    let triedBatch = false;
    const restore = () => {
      canvas.dataset.ready = 'false';
      canvas.dataset.edgeCount = '0';
      canvas.dataset.batchCount = '0';
      edgeLayer
        .querySelectorAll('[data-canvas-painted]')
        .forEach((path) => path.removeAttribute('data-canvas-painted'));
    };
    let coverage: CanvasEdgeLayerLayout | null = null;
    let scale = 0;
    let zoomRefreshTimer: number | undefined;
    const cancelZoomRefresh = () => {
      if (zoomRefreshTimer !== undefined) window.clearTimeout(zoomRefreshTimer);
      zoomRefreshTimer = undefined;
    };
    const paint = () => {
      frame = 0;
      const startedAt = performance.now();
      const {
        transform: [x, y, zoom],
        width,
        height,
      } = flowStore.getState();
      if (
        !triedBatch &&
        (edgeLayer.childElementCount >= 64 || edgeLayer.querySelector('.canvas-fanout')) &&
        typeof OffscreenCanvas !== 'undefined'
      ) {
        triedBatch = true;
        try {
          batch = createEdgeBatch();
        } catch {
          /* 不支持 WebGL 时继续使用二维路径。 */
        }
      }
      try {
        const margin = 192;
        const viewport = {
          x: x + margin,
          y: y + margin,
          zoom,
          width: width + margin * 2,
          height: height + margin * 2,
          devicePixelRatio: window.devicePixelRatio || 1,
        };
        const count = drawCanvasEdgePaths(canvas, edgeLayer, viewport, revision.current, batch);
        coverage = count ? getCanvasEdgeLayerLayout(viewport) : null;
        scale = zoom;
        canvas.dataset.ready = String(count > 0);
        canvas.dataset.edgeCount = String(count);
        canvas.dataset.redrawCount = String((Number(canvas.dataset.redrawCount) || 0) + 1);
        canvas.dataset.drawMs = (performance.now() - startedAt).toFixed(2);
      } catch {
        restore();
      }
    };
    const schedule = () => {
      // 已安排的绘制会读取最新视口，旧缩放定时器不应再挡住平移或拖动。
      cancelZoomRefresh();
      if (!frame) frame = requestAnimationFrame(paint);
    };
    refresh.current = schedule;
    const area = edgeLayer.closest('.canvas-area');
    const unsubscribe = flowStore.subscribe((state, prev) => {
      if (state.width !== prev.width || state.height !== prev.height) return schedule();
      if (state.transform === prev.transform || frame) return;
      const [x, y, zoom] = state.transform;
      const outsideCoverage =
        !coverage ||
        coverage.left * zoom + x > -32 ||
        coverage.top * zoom + y > -32 ||
        (coverage.left + coverage.width) * zoom + x < state.width + 32 ||
        (coverage.top + coverage.height) * zoom + y < state.height + 32;
      if (outsideCoverage) {
        schedule();
      } else if (zoom !== scale) {
        cancelZoomRefresh();
        zoomRefreshTimer = window.setTimeout(() => {
          zoomRefreshTimer = undefined;
          if (!area?.classList.contains('is-viewport-moving')) schedule();
        }, 120);
      }
    });
    const observer = new MutationObserver((records) => {
      if (
        (zoomRefreshTimer === undefined || area?.classList.contains('is-node-dragging')) &&
        shouldScheduleCanvasEdgePaint(
          records,
          canvas,
          Boolean(area?.classList.contains('is-viewport-moving')),
        )
      )
        schedule();
    });
    observer.observe(edgeLayer, {
      attributes: true,
      attributeFilter: [
        'data-emphasized',
        'data-dragging',
        'class',
        'd',
        'marker-end',
        'marker-mid',
        'marker-start',
        'style',
      ],
      childList: true,
      subtree: true,
    });
    const movement = new MutationObserver(() => {
      if (
        !area?.classList.contains('is-viewport-moving') &&
        (zoomRefreshTimer !== undefined || scale !== flowStore.getState().transform[2])
      )
        schedule();
    });
    if (area) movement.observe(area, { attributes: true, attributeFilter: ['class'] });
    canvas.addEventListener('contextlost', restore);
    canvas.addEventListener('contextrestored', schedule);
    window.addEventListener('resize', schedule);
    schedule();
    return () => {
      refresh.current = undefined;
      unsubscribe();
      observer.disconnect();
      movement.disconnect();
      cancelAnimationFrame(frame);
      cancelZoomRefresh();
      canvas.removeEventListener('contextlost', restore);
      canvas.removeEventListener('contextrestored', schedule);
      window.removeEventListener('resize', schedule);
      batch?.dispose();
      restore();
    };
  }, [edgeLayer, flowStore]);
  useLayoutEffect(() => {
    revision.current = props.appearanceRevision;
    refresh.current?.();
  }, [props.appearanceRevision, props.selectionRevision, props.renderRevision]);
  if (!edgeLayer) return null;
  return createPortal(
    <>
      {props.fanout &&
        Array.from(props.fanout, ([id, edges]) => (
          <CanvasFanout
            key={id}
            source={id}
            edges={edges}
            emphasized={props.selected.has(id)}
            selected={props.selected}
            enabled={true}
            dragging={props.dragging.includes(id)}
          />
        ))}
      <canvas
        ref={canvasRef}
        className="canvas-edge-canvas-prototype"
        aria-hidden="true"
        data-ready="false"
      />
    </>,
    edgeLayer,
  );
});
