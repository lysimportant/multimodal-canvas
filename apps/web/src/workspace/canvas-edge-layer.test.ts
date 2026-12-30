import '@testing-library/jest-dom/vitest';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  drawCanvasEdgePaths,
  getCanvasEdgeLayerLayout,
  shouldScheduleCanvasEdgePaint,
} from './canvas-edge-layer';
import { getCanvasEdgeBatchSegmentCount } from './canvas-edge-batch';

describe('Canvas edge layer prototype geometry', () => {
  it('maps a high-DPI canvas into the current React Flow viewport', () => {
    expect(
      getCanvasEdgeLayerLayout({
        x: -120,
        y: 45,
        zoom: 0.75,
        width: 1280,
        height: 720,
        devicePixelRatio: 2,
      }),
    ).toEqual({
      left: 160,
      top: -60,
      width: 1280 / 0.75,
      height: 720 / 0.75,
      pixelWidth: 2560,
      pixelHeight: 1440,
    });
  });

  it('rejects invalid viewport dimensions and scale', () => {
    expect(
      getCanvasEdgeLayerLayout({
        x: 0,
        y: 0,
        zoom: 0,
        width: 800,
        height: 600,
        devicePixelRatio: 1,
      }),
    ).toBeNull();
  });

  it('limits tessellation at normal zoom and adds detail when zoomed in', () => {
    expect(getCanvasEdgeBatchSegmentCount(0.5)).toBe(40);
    expect(getCanvasEdgeBatchSegmentCount(1)).toBe(40);
    expect(getCanvasEdgeBatchSegmentCount(4)).toBe(80);
    expect(getCanvasEdgeBatchSegmentCount(16)).toBe(160);
    expect(getCanvasEdgeBatchSegmentCount(100)).toBe(192);
  });

  it('ignores empty edge mounts and removals while panning but paints new edge geometry', () => {
    const canvas = document.createElement('canvas');
    const edgeLayer = document.createElement('div');
    const edge = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.classList.add('canvas-flow-edge-path');
    edge.append(path);
    const mutation = (record: Partial<MutationRecord>) => record as MutationRecord;

    expect(
      shouldScheduleCanvasEdgePaint(
        [
          mutation({
            type: 'childList',
            target: edgeLayer,
            addedNodes: [] as unknown as NodeList,
            removedNodes: [edge] as unknown as NodeList,
          }),
          mutation({
            type: 'childList',
            target: edgeLayer,
            addedNodes: [edge] as unknown as NodeList,
          }),
        ],
        canvas,
        true,
      ),
    ).toBe(false);

    path.setAttribute('d', 'M10,20 C20,20 30,40 40,40');
    expect(
      shouldScheduleCanvasEdgePaint(
        [mutation({ type: 'attributes', target: path, attributeName: 'd' })],
        canvas,
        true,
      ),
    ).toBe(true);
    const hitPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    hitPath.classList.add('react-flow__edge-interaction');
    hitPath.setAttribute('d', path.getAttribute('d')!);
    const hitMutation = mutation({ type: 'attributes', target: hitPath, attributeName: 'd' });
    expect(shouldScheduleCanvasEdgePaint([hitMutation], canvas, false)).toBe(false);
    expect(shouldScheduleCanvasEdgePaint([hitMutation], canvas, true)).toBe(false);
    expect(
      shouldScheduleCanvasEdgePaint(
        [hitMutation, mutation({ type: 'attributes', target: path, attributeName: 'd' })],
        canvas,
        false,
      ),
    ).toBe(true);
  });
});

describe('Canvas edge layer prototype drawing', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reuses SVG path geometry while preserving current computed stroke styles', () => {
    const calls: unknown[][] = [];
    const context = {
      setTransform: (...args: unknown[]) => calls.push(['setTransform', ...args]),
      clearRect: (...args: unknown[]) => calls.push(['clearRect', ...args]),
      setLineDash: (...args: unknown[]) => calls.push(['setLineDash', ...args]),
      stroke: (...args: unknown[]) => calls.push(['stroke', ...args]),
      strokeStyle: '',
      lineWidth: 0,
      lineCap: 'butt',
      lineJoin: 'miter',
      lineDashOffset: 0,
    } as unknown as CanvasRenderingContext2D;
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(context);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.classList.add('canvas-flow-edge-path');
    path.setAttribute('d', 'M 10 20 L 30 40');
    path.style.stroke = 'rgb(1, 2, 3)';
    path.style.strokeWidth = '3px';
    path.style.strokeDasharray = '5 2';
    const edgeLayer = document.createElement('div');
    const edge = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    edge.classList.add('react-flow__edge');
    edge.append(path);
    edgeLayer.append(edge);
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      display: 'block',
      visibility: 'visible',
      stroke: 'rgb(1, 2, 3)',
      strokeWidth: '3px',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      strokeDasharray: '5 2',
      strokeDashoffset: '0px',
      animationName: 'none',
      opacity: '1',
      strokeOpacity: '1',
      getPropertyValue: () => '',
    } as unknown as CSSStyleDeclaration);
    const pathsCreated: string[] = [];
    class MockPath2D {
      constructor(readonly value: string) {
        pathsCreated.push(value);
      }
    }
    vi.stubGlobal('Path2D', MockPath2D);

    const drawn = drawCanvasEdgePaths(canvas, edgeLayer, {
      x: 12,
      y: -8,
      zoom: 1.5,
      width: 800,
      height: 600,
      devicePixelRatio: 2,
    });
    const drawnAgain = drawCanvasEdgePaths(canvas, edgeLayer, {
      x: 12,
      y: -8,
      zoom: 1.5,
      width: 800,
      height: 600,
      devicePixelRatio: 2,
    });

    expect(drawn).toBe(1);
    expect(drawnAgain).toBe(1);
    expect(pathsCreated).toEqual(['M 10 20 L 30 40']);
    expect(canvas.width).toBe(1600);
    expect(canvas.height).toBe(1200);
    expect(canvas.style.left).toBe('-8px');
    expect(canvas.style.top).toBe(`${8 / 1.5}px`);
    expect(context.strokeStyle).toBe('rgb(1, 2, 3)');
    expect(context.lineWidth).toBe(3);
    expect(path).toHaveAttribute('data-canvas-painted', 'true');
    expect(calls.find(([name]) => name === 'setLineDash')).toEqual(['setLineDash', [5, 2]]);
    expect(calls.some(([name]) => name === 'stroke')).toBe(true);
  });

  it('reuses computed styles when only an edge path geometry changes', () => {
    const context = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      setLineDash: vi.fn(),
      stroke: vi.fn(),
      strokeStyle: '',
      lineWidth: 0,
      lineCap: 'butt',
      lineJoin: 'miter',
      lineDashOffset: 0,
      globalAlpha: 1,
    } as unknown as CanvasRenderingContext2D;
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(context);
    const edgeLayer = document.createElement('div');
    const edge = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    edge.classList.add('react-flow__edge');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.classList.add('canvas-flow-edge-path');
    path.setAttribute('d', 'M10,20 C20,20 30,40 40,40');
    edge.append(path);
    edgeLayer.append(edge);
    const getComputedStyle = vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      display: 'block',
      visibility: 'visible',
      stroke: 'rgb(1, 2, 3)',
      strokeWidth: '2px',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      strokeDasharray: 'none',
      strokeDashoffset: '0px',
      animationName: 'none',
      opacity: '1',
      strokeOpacity: '1',
      getPropertyValue: () => '',
    } as unknown as CSSStyleDeclaration);
    const pathsCreated: string[] = [];
    vi.stubGlobal(
      'Path2D',
      class {
        constructor(value: string) {
          pathsCreated.push(value);
        }
      },
    );
    const viewport = {
      x: 0,
      y: 0,
      zoom: 1,
      width: 800,
      height: 600,
      devicePixelRatio: 1,
    };

    expect(drawCanvasEdgePaths(canvas, edgeLayer, viewport)).toBe(1);
    path.setAttribute('d', 'M15,25 C25,25 35,45 45,45');
    expect(drawCanvasEdgePaths(canvas, edgeLayer, viewport)).toBe(1);

    expect(getComputedStyle).toHaveBeenCalledTimes(1);
    expect(pathsCreated).toEqual(['M10,20 C20,20 30,40 40,40', 'M15,25 C25,25 35,45 45,45']);
  });

  it('拖动中的扇出边参与绘制，绘制失败后清除接管标记并恢复 SVG', () => {
    const canvas = document.createElement('canvas');
    const context = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      setLineDash: vi.fn(),
      stroke: vi.fn(),
    };
    vi.spyOn(canvas, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    const layer = document.createElement('div');
    layer.innerHTML = `<svg class="canvas-fanout" data-dragging="true">
      <g class="react-flow__edge">
        <path class="canvas-flow-edge-path" d="M10,20 C20,20 30,40 40,40" />
      </g></svg>`;
    const path = layer.querySelector('path')!;
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      display: 'block',
      visibility: 'visible',
      stroke: 'black',
      strokeDasharray: 'none',
      animationName: 'none',
      getPropertyValue: () => '',
    } as unknown as CSSStyleDeclaration);
    vi.stubGlobal('Path2D', class {});
    const viewport = { x: 0, y: 0, zoom: 1, width: 800, height: 600, devicePixelRatio: 1 };
    expect(drawCanvasEdgePaths(canvas, layer, viewport)).toBe(1);
    expect(path).toHaveAttribute('data-canvas-painted', 'true');
    context.stroke.mockImplementationOnce(() => {
      throw new Error('draw failed');
    });
    expect(drawCanvasEdgePaths(canvas, layer, viewport)).toBe(0);
    expect(path).not.toHaveAttribute('data-canvas-painted');
    expect(canvas.dataset.batchCount).toBe('0');
    expect(drawCanvasEdgePaths(canvas, layer, viewport)).toBe(1);
    expect(path).toHaveAttribute('data-canvas-painted', 'true');
  });

  it('WebGL 批绘接管密集曲线时不创建仅供二维回退使用的 Path2D', () => {
    const context = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      setLineDash: vi.fn(),
      stroke: vi.fn(),
      strokeStyle: '',
      lineWidth: 0,
      lineCap: 'butt',
      lineJoin: 'miter',
      lineDashOffset: 0,
      globalAlpha: 1,
    } as unknown as CanvasRenderingContext2D;
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(context);
    const edgeLayer = document.createElement('div');
    const data = 'M10,20 C20,20 30,40 40,40';
    for (let index = 0; index < 32; index += 1) {
      const edge = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      edge.classList.add('react-flow__edge');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.classList.add('canvas-flow-edge-path');
      path.setAttribute('d', data);
      edge.append(path);
      edgeLayer.append(edge);
    }
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      display: 'block',
      visibility: 'visible',
      stroke: 'rgb(1, 2, 3)',
      strokeWidth: '2px',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      strokeDasharray: 'none',
      strokeDashoffset: '0px',
      animationName: 'none',
      opacity: '1',
      strokeOpacity: '1',
      getPropertyValue: () => '',
    } as unknown as CSSStyleDeclaration);
    const pathsCreated: string[] = [];
    vi.stubGlobal(
      'Path2D',
      class {
        constructor(value: string) {
          pathsCreated.push(value);
        }
      },
    );
    const batch = {
      draw: vi.fn(
        (
          _context: CanvasRenderingContext2D,
          _curves: number[][],
          _strokes: string[],
          _widths: number[],
          _x: number,
          _y: number,
          _zoom: number,
        ) => true,
      ),
    };

    const drawn = drawCanvasEdgePaths(
      canvas,
      edgeLayer,
      { x: 0, y: 0, zoom: 1, width: 800, height: 600, devicePixelRatio: 1 },
      undefined,
      batch as never,
    );

    expect(drawn).toBe(32);
    expect(batch.draw).toHaveBeenCalledTimes(1);
    expect(pathsCreated).toEqual([]);
    expect(context.stroke).not.toHaveBeenCalled();
    expect(edgeLayer.querySelectorAll('[data-canvas-painted="true"]')).toHaveLength(32);
  });

  it('batches adjacent curves with mixed strokes and widths without changing SVG order', () => {
    const context = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      setLineDash: vi.fn(),
      stroke: vi.fn(),
      strokeStyle: '',
      lineWidth: 0,
      lineCap: 'butt',
      lineJoin: 'miter',
      lineDashOffset: 0,
      globalAlpha: 1,
    } as unknown as CanvasRenderingContext2D;
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(context);
    const edgeLayer = document.createElement('div');
    for (let index = 0; index < 32; index += 1) {
      const edge = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      edge.classList.add('react-flow__edge');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.classList.add('canvas-flow-edge-path');
      path.setAttribute('d', `M10,${index} C20,${index} 30,${index + 1} 40,${index + 1}`);
      path.style.stroke = index % 2 ? 'rgb(2, 3, 4)' : 'rgb(1, 2, 3)';
      path.style.strokeWidth = index % 2 ? '4px' : '2px';
      edge.append(path);
      edgeLayer.append(edge);
    }
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const path = element as SVGPathElement;
      return {
        display: 'block',
        visibility: 'visible',
        stroke: path.style.stroke,
        strokeWidth: path.style.strokeWidth,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        strokeDasharray: 'none',
        strokeDashoffset: '0px',
        animationName: 'none',
        opacity: '1',
        strokeOpacity: '1',
        getPropertyValue: () => '',
      } as unknown as CSSStyleDeclaration;
    });
    const batch = { draw: vi.fn((..._args: unknown[]) => true) };

    const drawn = drawCanvasEdgePaths(
      canvas,
      edgeLayer,
      { x: 0, y: 0, zoom: 1, width: 800, height: 600, devicePixelRatio: 1 },
      undefined,
      batch as never,
    );

    expect(drawn).toBe(32);
    expect(batch.draw).toHaveBeenCalledTimes(1);
    expect(batch.draw.mock.calls[0]?.[2]).toEqual(
      Array.from({ length: 32 }, (_, index) => (index % 2 ? 'rgb(2, 3, 4)' : 'rgb(1, 2, 3)')),
    );
    expect(batch.draw.mock.calls[0]?.[3]).toEqual(
      Array.from({ length: 32 }, (_, index) => (index % 2 ? 4 : 2)),
    );
    expect(canvas.dataset.batchCount).toBe('32');
    expect(context.stroke).not.toHaveBeenCalled();
  });

  it('leaves paths outside edge groups and marker edges available as SVG fallbacks', () => {
    const context = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      setLineDash: vi.fn(),
      stroke: vi.fn(),
      strokeStyle: '',
      lineWidth: 0,
      lineCap: 'butt',
      lineJoin: 'miter',
      lineDashOffset: 0,
      globalAlpha: 1,
    } as unknown as CanvasRenderingContext2D;
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(context);
    const edgeLayer = document.createElement('div');
    const makePath = (edge: boolean, markerEnd = false) => {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.classList.add('canvas-flow-edge-path');
      path.setAttribute('d', 'M 10 20 L 30 40');
      if (markerEnd) path.setAttribute('marker-end', 'url(#arrow)');
      if (edge) {
        const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
        group.classList.add('react-flow__edge');
        group.append(path);
        edgeLayer.append(group);
      } else {
        edgeLayer.append(path);
      }
      return path;
    };
    const paintable = makePath(true);
    const connectionPreview = makePath(false);
    const arrowEdge = makePath(true, true);
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      display: 'block',
      visibility: 'visible',
      stroke: 'rgb(1, 2, 3)',
      strokeWidth: '2px',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      strokeDasharray: 'none',
      strokeDashoffset: '0px',
      animationName: 'none',
      opacity: '1',
      strokeOpacity: '1',
      getPropertyValue: () => '',
    } as unknown as CSSStyleDeclaration);
    vi.stubGlobal(
      'Path2D',
      class {
        constructor(_value: string) {}
      },
    );

    const drawn = drawCanvasEdgePaths(canvas, edgeLayer, {
      x: 0,
      y: 0,
      zoom: 1,
      width: 800,
      height: 600,
      devicePixelRatio: 1,
    });

    expect(drawn).toBe(1);
    expect(paintable).toHaveAttribute('data-canvas-painted', 'true');
    expect(connectionPreview).not.toHaveAttribute('data-canvas-painted');
    expect(arrowEdge).not.toHaveAttribute('data-canvas-painted');
  });

  it('skips cubic edges outside the overscan viewport and leaves their SVG path available', () => {
    const context = {
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      setLineDash: vi.fn(),
      stroke: vi.fn(),
      strokeStyle: '',
      lineWidth: 0,
      lineCap: 'butt',
      lineJoin: 'miter',
      lineDashOffset: 0,
      globalAlpha: 1,
    } as unknown as CanvasRenderingContext2D;
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getContext').mockReturnValue(context);
    const edgeLayer = document.createElement('div');
    const addCurve = (data: string) => {
      const edge = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      edge.classList.add('react-flow__edge');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.classList.add('canvas-flow-edge-path');
      path.setAttribute('d', data);
      edge.append(path);
      edgeLayer.append(edge);
      return path;
    };
    const visible = addCurve('M10,20 C20,20 30,40 40,40');
    const offscreen = addCurve('M1000,1000 C1020,1000 1030,1040 1040,1040');
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      display: 'block',
      visibility: 'visible',
      stroke: 'rgb(1, 2, 3)',
      strokeWidth: '2px',
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      strokeDasharray: 'none',
      strokeDashoffset: '0px',
      animationName: 'none',
      opacity: '1',
      strokeOpacity: '1',
      getPropertyValue: () => '',
    } as unknown as CSSStyleDeclaration);
    const pathsCreated: string[] = [];
    vi.stubGlobal(
      'Path2D',
      class {
        constructor(value: string) {
          pathsCreated.push(value);
        }
      },
    );

    const drawn = drawCanvasEdgePaths(canvas, edgeLayer, {
      x: 0,
      y: 0,
      zoom: 1,
      width: 800,
      height: 600,
      devicePixelRatio: 1,
    });

    expect(drawn).toBe(1);
    expect(pathsCreated).toEqual(['M10,20 C20,20 30,40 40,40']);
    expect(visible).toHaveAttribute('data-canvas-painted', 'true');
    expect(offscreen).not.toHaveAttribute('data-canvas-painted');
  });
});
