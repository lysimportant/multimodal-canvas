import '@testing-library/jest-dom/vitest';
import * as edgeAppearance from './canvas-edge-appearance';
import { NodeHandleMotionProvider } from './node-handle-motion';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getBezierPath,
  getSmoothStepPath,
  getStraightPath,
  Position,
  type InternalNode,
} from '@xyflow/react';

import {
  CanvasEdgeAppearanceProvider,
  FLOW_SMOOTH_STEP_RADIUS,
  canvasEdgeAppearanceDefaults,
  canvasEdgePreviewPath,
  edgeEffectOverlayClassName,
  resolveEdgePath,
  type CanvasEdgeEffect,
  type CanvasEdgePathStyle,
} from './canvas-edge-appearance';
import {
  FLOW_HANDLE_SIZE,
  FlowingCanvasEdge,
  FlowingConnectionLine,
  centerHandlePoint,
  getConnectionHandlePoint,
} from './FlowingCanvasEdge';

/** 三种路径形态，顺序与外观面板一致。 */
const pathStyles: CanvasEdgePathStyle[] = ['bezier', 'smoothstep', 'straight'];
/** 三种动态特效加关闭项；`none` 不渲染叠加层。 */
const effects: CanvasEdgeEffect[] = ['meteor', 'marching', 'breathe', 'none'];

/** 同一条边的两端锚点参数，路径求解测试共用。 */
const edgeParams = {
  sourceX: 260,
  sourceY: 40,
  targetX: 20,
  targetY: 200,
  sourcePosition: Position.Left,
  targetPosition: Position.Bottom,
};

/** 本例起点在左侧，静止时从热区向内收 22px，底部终点不横移。 */
function settledPath(pathStyle: CanvasEdgePathStyle) {
  const source = centerHandlePoint(
    edgeParams.sourceX,
    edgeParams.sourceY,
    edgeParams.sourcePosition,
  );
  const target = centerHandlePoint(
    edgeParams.targetX,
    edgeParams.targetY,
    edgeParams.targetPosition,
  );
  return resolveEdgePath(pathStyle, {
    sourceX: source.x + 22,
    sourceY: source.y,
    targetX: target.x,
    targetY: target.y,
    sourcePosition: edgeParams.sourcePosition,
    targetPosition: edgeParams.targetPosition,
  });
}

/** 记录基础边上的指针事件，用于确认叠加层没有抢走命中测试。 */
const onEdgePointerDown = vi.fn();

/** 在真实 Provider 下渲染一条落定边，验证组件确实消费上下文。 */
function renderEdge(pathStyle: CanvasEdgePathStyle, effect: CanvasEdgeEffect, selected = false) {
  const view = render(
    <CanvasEdgeAppearanceProvider appearance={{ pathStyle, effect }}>
      <svg onPointerDown={onEdgePointerDown}>
        <FlowingCanvasEdge
          id="edge-1"
          source="a"
          target="b"
          sourceX={edgeParams.sourceX}
          sourceY={edgeParams.sourceY}
          targetX={edgeParams.targetX}
          targetY={edgeParams.targetY}
          sourcePosition={edgeParams.sourcePosition}
          targetPosition={edgeParams.targetPosition}
          selected={selected}
        />
      </svg>
    </CanvasEdgeAppearanceProvider>,
  );
  return {
    unmount: view.unmount,
    base: view.container.querySelector('.react-flow__edge-path'),
    overlay: view.container.querySelector('[data-testid="edge-effect-overlay"]'),
  };
}

afterEach(() => {
  cleanup();
  onEdgePointerDown.mockClear();
});

describe('FlowingCanvasEdge', () => {
  it('圆心内收与四类节点共用的 18px 锚点直径一致', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    expect(FLOW_HANDLE_SIZE).toBe(18);
    expect(css.replace(/\s+/g, ' ')).toMatch(
      /\.flow-asset-node \.react-flow__handle \{[^}]*height: 18px;[^}]*width: 18px;/,
    );
  });

  it.each([
    [Position.Right, 0, 10, -9, 10],
    [Position.Left, 100, 10, 109, 10],
    [Position.Top, 50, 0, 50, 9],
    [Position.Bottom, 50, 100, 50, 91],
  ] as const)('把 %s 锚点外沿收到圆心', (position, x, y, expectedX, expectedY) => {
    expect(centerHandlePoint(x, y, position)).toEqual({ x: expectedX, y: expectedY });
  });

  it('三种路径形态在同一组端点下几何各不相同', () => {
    const resolved = pathStyles.map((pathStyle) => resolveEdgePath(pathStyle, edgeParams));

    expect(new Set(resolved).size).toBe(pathStyles.length);
    expect(resolveEdgePath('bezier', edgeParams)).toBe(getBezierPath(edgeParams)[0]);
    expect(resolveEdgePath('smoothstep', edgeParams)).toBe(
      getSmoothStepPath({ ...edgeParams, borderRadius: FLOW_SMOOTH_STEP_RADIUS })[0],
    );
    expect(resolveEdgePath('straight', edgeParams)).toBe(getStraightPath(edgeParams)[0]);
  });

  it('外观面板的小预览使用真实几何，三种形态各不相同', () => {
    const previews = pathStyles.map((pathStyle) => canvasEdgePreviewPath(pathStyle));

    expect(new Set(previews).size).toBe(pathStyles.length);
    // 圆角折线自带圆弧半径，直线形态没有曲线段，标准曲线走贝塞尔。
    expect(canvasEdgePreviewPath('smoothstep')).toMatch(/Q [\d.]+,6 /);
    expect(canvasEdgePreviewPath('straight')).toMatch(/^M [\d.]+,[\d.]+L [\d.]+,[\d.]+$/);
    expect(canvasEdgePreviewPath('bezier')).not.toBe(canvasEdgePreviewPath('smoothstep'));
    expect(canvasEdgePreviewPath('smoothstep')).not.toBe(canvasEdgePreviewPath('straight'));
  });

  it.each(pathStyles)('%s 路径形态对准锚点圆心', (pathStyle) => {
    const { base } = renderEdge(pathStyle, 'meteor');

    expect(base).toHaveAttribute('d', settledPath(pathStyle));
  });

  it.each([
    [Position.Right, Position.Left, 0, 10, 100, 10],
    [Position.Bottom, Position.Top, 40, 80, 40, 0],
    [Position.Left, Position.Right, 20, 30, 200, 30],
    [Position.Top, Position.Bottom, 60, 0, 60, 120],
  ] as const)(
    '四类节点 %s->%s 连线都对准锚点圆心',
    (sourcePosition, targetPosition, sourceX, sourceY, targetX, targetY) => {
      const { container } = render(
        <svg>
          <FlowingCanvasEdge
            id="edge-1"
            source="a"
            target="b"
            sourceX={sourceX}
            sourceY={sourceY}
            targetX={targetX}
            targetY={targetY}
            sourcePosition={sourcePosition}
            targetPosition={targetPosition}
          />
        </svg>,
      );
      const source = centerHandlePoint(sourceX, sourceY, sourcePosition);
      const target = centerHandlePoint(targetX, targetY, targetPosition);

      expect(container.querySelector('.react-flow__edge-path')).toHaveAttribute(
        'd',
        resolveEdgePath(canvasEdgeAppearanceDefaults.pathStyle, {
          sourceX: source.x,
          sourceY: source.y,
          targetX: target.x,
          targetY: target.y,
          sourcePosition,
          targetPosition,
        }),
      );
    },
  );
});

describe('连接线路径与特效的独立性', () => {
  const combinations = pathStyles.flatMap((pathStyle) =>
    effects.map((effect) => [pathStyle, effect] as const),
  );

  it('覆盖 3 x 4 共 12 种组合', () => {
    expect(combinations).toHaveLength(12);
  });

  it.each(combinations)(
    '%s + %s：路径只由路径形态决定，叠加层只由特效决定',
    (pathStyle, effect) => {
      const { base, overlay } = renderEdge(pathStyle, effect);
      const expectedOverlayClass = edgeEffectOverlayClassName(effect);

      expect(base).toHaveAttribute('d', settledPath(pathStyle));
      expect(base).toHaveAttribute(
        'class',
        `react-flow__edge-path canvas-flow-edge-path${
          effect === 'marching' ? ' canvas-edge-effect-marching' : ''
        }`,
      );
      if (expectedOverlayClass) {
        expect(overlay).toHaveAttribute('class', expectedOverlayClass);
        if (effect === 'meteor') {
          expect(overlay?.querySelectorAll('.canvas-edge-meteor-head')).toHaveLength(1);
          // 一条渐细光尾 + 一条更宽的辉光尾迹，整条边只有这一束鎏光。
          expect(overlay?.querySelectorAll('.canvas-edge-meteor-trail')).toHaveLength(2);
          expect(overlay?.querySelector('.canvas-edge-meteor-fallback')).toHaveAttribute(
            'd',
            settledPath(pathStyle),
          );
          expect(
            overlay?.querySelector<SVGGElement>('.canvas-edge-meteor-motion')?.style.offsetPath,
          ).toBe('path(' + JSON.stringify(settledPath(pathStyle)) + ')');
        } else {
          expect(overlay).toHaveAttribute('d', settledPath(pathStyle));
        }
      } else {
        expect(overlay).toBeNull();
      }
    },
  );

  it('切换特效不会改变基础路径的 d', () => {
    const paths = new Set<string>();
    for (const effect of effects) {
      const { base, unmount } = renderEdge('smoothstep', effect);
      paths.add(base?.getAttribute('d') ?? '');
      unmount();
    }

    expect(paths.size).toBe(1);
    expect([...paths][0]).toBe(settledPath('smoothstep'));
  });

  it('选中节点的相邻边获得独立强调态，未相邻边保持普通样式', () => {
    const { container } = render(
      <CanvasEdgeAppearanceProvider
        appearance={{ pathStyle: 'bezier', effect: 'meteor' }}
        selectedNodeIds={new Set(['a'])}
      >
        <svg>
          <FlowingCanvasEdge id="connected-edge" source="a" target="b" {...edgeParams} />
          <FlowingCanvasEdge id="unconnected-edge" source="b" target="c" {...edgeParams} />
        </svg>
      </CanvasEdgeAppearanceProvider>,
    );

    const bases = container.querySelectorAll<SVGPathElement>('.canvas-flow-edge-path');
    const overlays = container.querySelectorAll<SVGGElement>('.canvas-edge-effect-meteor');
    expect(bases[0]).toHaveClass('is-connected-selected');
    expect(bases[1]).not.toHaveClass('is-connected-selected');
    expect(overlays[0]).toHaveClass('is-connected-selected');
    expect(overlays[1]).not.toHaveClass('is-connected-selected');
  });

  it('流星鎏光叠加层保留基础边的状态颜色、选中态、终点标记和透明命中区域', () => {
    const { container } = render(
      <CanvasEdgeAppearanceProvider appearance={{ pathStyle: 'smoothstep', effect: 'meteor' }}>
        <svg>
          <FlowingCanvasEdge
            id="state-edge"
            source="a"
            target="b"
            {...edgeParams}
            selected
            style={{ stroke: '#dc2626', strokeWidth: 3 }}
            markerEnd="url(#target-arrow)"
          />
        </svg>
      </CanvasEdgeAppearanceProvider>,
    );
    const base = container.querySelector('.react-flow__edge-path');
    const hitArea = container.querySelector('.react-flow__edge-interaction');
    const overlay = container.querySelector('[data-testid="edge-effect-overlay"]');

    expect(base).toHaveAttribute('id', 'state-edge');
    expect(base).toHaveClass('is-selected');
    expect(base).toHaveStyle({ stroke: '#dc2626', strokeWidth: '3' });
    expect(base).toHaveAttribute('marker-end', 'url(#target-arrow)');
    expect(hitArea).toHaveAttribute('d', settledPath('smoothstep'));
    expect(hitArea).toHaveAttribute('stroke-width', '20');
    expect(overlay).toHaveAttribute('aria-hidden', 'true');
    expect(overlay).toHaveAttribute('pointer-events', 'none');
    expect(overlay).not.toHaveClass('is-selected');
  });

  it('叠加层不接收指针事件，基础边仍是选择命中目标', () => {
    const { base, overlay } = renderEdge('bezier', 'meteor', true);

    expect(overlay).toHaveAttribute('aria-hidden', 'true');
    expect(overlay?.hasAttribute('onclick')).toBe(false);
    expect(base).toHaveClass('is-selected');
    expect(overlay).not.toHaveClass('is-selected');
    // 选择态仍由基础边承担，叠加层不改变基础边的路径。
    expect(base).toHaveAttribute('d', settledPath('bezier'));
    // 叠加层位于基础边之后，但 CSS 只给它 pointer-events: none，也没有任何回调。
    expect(overlay).toHaveAttribute('class', 'canvas-edge-effect-meteor');
    fireEvent.pointerDown(overlay as Element);
    expect(onEdgePointerDown).toHaveBeenCalledTimes(1);

    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\s+/g, ' ');
    const overlayCss = readFileSync(
      resolve(process.cwd(), 'src/workspace/CanvasEdgeEffectOverlay.css'),
      'utf8',
    ).replace(/\s+/g, ' ');
    expect(overlayCss).toMatch(/\.canvas-edge-effect-meteor \{[^}]*pointer-events: none;/);
    expect(css).toMatch(/\.canvas-edge-effect-breathe \{[^}]*pointer-events: none;/);
    expect(css).toMatch(
      /\.canvas-flow-edge-path\.is-selected \{[^}]*stroke: var\(--canvas-edge-stroke-active\);/,
    );
  });

  it('减少动态效果时关闭非必要动画并保留静态线型', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8').replace(/\s+/g, ' ');
    const reducedMotion = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));

    expect(reducedMotion).toMatch(
      /\.canvas-edge-effect-breathe, \.canvas-flow-edge-path\.canvas-edge-effect-marching \{[^}]*animation: none;/,
    );
    expect(reducedMotion).toMatch(/\.canvas-edge-effect-breathe \{[^}]*opacity: 0\.4;/);
    expect(css).not.toContain('.edge-style-pulse');
    expect(css).not.toContain('.edge-style-minimal');
  });
});

describe('主体吸附端点', () => {
  /** 已测量坐标与矩形中心故意不同，验证吸附读取真实端口而非猜测节点边。 */
  const node: InternalNode = {
    id: 'measured-node',
    data: {},
    position: { x: 10, y: 20 },
    measured: { width: 220, height: 180 },
    internals: {
      positionAbsolute: { x: 300, y: 400 },
      z: 0,
      userNode: { id: 'measured-node', data: {}, position: { x: 10, y: 20 } },
      handleBounds: {
        source: [
          {
            id: 'output:image',
            nodeId: 'measured-node',
            type: 'source',
            position: Position.Right,
            x: 211,
            y: 81,
            width: 18,
            height: 18,
          },
        ],
        target: [
          {
            id: 'input:content',
            nodeId: 'measured-node',
            type: 'target',
            position: Position.Left,
            x: -9,
            y: 81,
            width: 18,
            height: 18,
          },
          {
            id: 'input:lastFrame',
            nodeId: 'measured-node',
            type: 'target',
            position: Position.Bottom,
            x: 101,
            y: 171,
            width: 18,
            height: 18,
          },
        ],
      },
    },
  };

  it.each([
    ['source', 'output:image', { x: 520, y: 490, position: Position.Right }],
    ['target', 'input:content', { x: 300, y: 490, position: Position.Left }],
    ['target', 'input:lastFrame', { x: 410, y: 580, position: Position.Bottom }],
  ] as const)('%s 的 %s 与落定边共用端口圆心', (type, id, expected) => {
    expect(getConnectionHandlePoint(node, type, id)).toEqual(expected);
  });

  it('隐藏、不可连接、未测量和不存在的端口不提供吸附点', () => {
    expect(getConnectionHandlePoint(undefined, 'target', 'input:content')).toBeUndefined();
    expect(
      getConnectionHandlePoint({ ...node, hidden: true }, 'target', 'input:content'),
    ).toBeUndefined();
    expect(
      getConnectionHandlePoint({ ...node, connectable: false }, 'target', 'input:content'),
    ).toBeUndefined();
    expect(getConnectionHandlePoint(node, 'target', 'input:missing')).toBeUndefined();
    expect(getConnectionHandlePoint(node, 'target', null)).toBeUndefined();
    expect(
      getConnectionHandlePoint(
        { ...node, internals: { ...node.internals, handleBounds: undefined } },
        'target',
        'input:content',
      ),
    ).toBeUndefined();
  });
});

describe('FlowingConnectionLine', () => {
  it.each(pathStyles)('%s 流星鎏光在正向/反向拖线与落定后共用同一条源到目标路径', (pathStyle) => {
    const source = centerHandlePoint(
      edgeParams.sourceX,
      edgeParams.sourceY,
      edgeParams.sourcePosition,
    );
    const target = centerHandlePoint(
      edgeParams.targetX,
      edgeParams.targetY,
      edgeParams.targetPosition,
    );
    const fromHandle = {
      id: 'input',
      nodeId: 'b',
      type: 'target' as const,
      position: edgeParams.targetPosition,
      x: 0,
      y: 0,
      width: FLOW_HANDLE_SIZE,
      height: FLOW_HANDLE_SIZE,
    };
    const { container } = render(
      <svg>
        <g data-testid="forward">
          <FlowingConnectionLine
            fromNodeId="a"
            toNodeId="b"
            fromX={source.x}
            fromY={source.y}
            toX={target.x}
            toY={target.y}
            fromPosition={edgeParams.sourcePosition}
            toPosition={edgeParams.targetPosition}
            pathStyle={pathStyle}
            effect="meteor"
          />
        </g>
        <g data-testid="reverse">
          <FlowingConnectionLine
            fromNodeId="b"
            toNodeId="a"
            fromX={target.x}
            fromY={target.y}
            toX={source.x}
            toY={source.y}
            fromPosition={edgeParams.targetPosition}
            toPosition={edgeParams.sourcePosition}
            fromHandle={fromHandle}
            pathStyle={pathStyle}
            effect="meteor"
          />
        </g>
      </svg>,
      { wrapper: NodeHandleMotionProvider },
    );

    expect(container.querySelectorAll('.canvas-edge-meteor-head')).toHaveLength(2);
    container
      .querySelectorAll('.canvas-flow-edge-path, .canvas-edge-meteor-fallback')
      .forEach((path) => {
        expect(path).toHaveAttribute('d', settledPath(pathStyle));
      });
    container.querySelectorAll<SVGGElement>('.canvas-edge-meteor-motion').forEach((motion) => {
      expect(motion.style.offsetPath).toBe('path(' + JSON.stringify(settledPath(pathStyle)) + ')');
    });
  });

  it.each(pathStyles)('%s 预览使用 xyflow 已居中的端点，不再二次内收', (pathStyle) => {
    const { container } = render(
      <svg>
        <FlowingConnectionLine
          fromX={0}
          fromY={10}
          toX={100}
          toY={10}
          fromPosition={Position.Right}
          toPosition={Position.Left}
          pathStyle={pathStyle}
          effect="meteor"
        />
      </svg>,
    );
    const preview = {
      sourceX: 0,
      sourceY: 10,
      targetX: 100,
      targetY: 10,
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
    };

    expect(container.querySelector('.canvas-flow-edge-path')).toHaveAttribute(
      'd',
      resolveEdgePath(pathStyle, preview),
    );
    expect(container.querySelector('.canvas-edge-meteor-fallback')).toHaveAttribute(
      'd',
      resolveEdgePath(pathStyle, preview),
    );
  });

  it('预览与落定边对同一条连线给出相同几何', () => {
    expect(resolveEdgePath('straight', edgeParams)).toBe(getStraightPath(edgeParams)[0]);
    expect(settledPath('straight')).not.toBe(resolveEdgePath('straight', edgeParams));
  });

  it('无特效时预览不渲染叠加层', () => {
    const { container } = render(
      <svg>
        <FlowingConnectionLine
          fromX={0}
          fromY={10}
          toX={100}
          toY={10}
          fromPosition={Position.Right}
          toPosition={Position.Left}
          pathStyle="bezier"
          effect="none"
        />
      </svg>,
    );

    expect(container.querySelector('.canvas-flow-edge-path')).toBeInTheDocument();
    expect(container.querySelector('[data-testid="edge-effect-overlay"]')).toBeNull();
  });
});

describe('FlowingCanvasEdge 拖动性能', () => {
  it('12 次位置更新只计算端点变化的边，并保留选择与特效变化', () => {
    const solve = vi.spyOn(edgeAppearance, 'resolveEdgePath');
    /** 十条边中只有第一条随节点移动，其余边仅接收父组件更新。 */
    const frame = (step: number) => (
      <CanvasEdgeAppearanceProvider
        appearance={{ pathStyle: 'bezier', effect: step % 2 ? 'none' : 'meteor' }}
      >
        <svg>
          {Array.from({ length: 10 }, (_, index) => (
            <FlowingCanvasEdge
              key={index}
              id={'perf-' + index}
              source={'a-' + index}
              target={'b-' + index}
              {...edgeParams}
              sourceX={edgeParams.sourceX + (index === 0 ? step : 0)}
              selected={step % 2 === 1}
            />
          ))}
        </svg>
      </CanvasEdgeAppearanceProvider>
    );
    const view = render(frame(0));
    expect(solve).toHaveBeenCalledTimes(10);
    solve.mockClear();
    for (let step = 1; step <= 12; step++) view.rerender(frame(step));
    expect(solve).toHaveBeenCalledTimes(12);
    expect(view.container.querySelectorAll('.canvas-edge-effect-meteor')).toHaveLength(10);
    expect(view.container.querySelectorAll('.is-selected')).toHaveLength(0);
    view.rerender(frame(13));
    expect(view.container.querySelectorAll('.canvas-edge-effect-meteor')).toHaveLength(0);
    expect(view.container.querySelectorAll('.is-selected')).toHaveLength(10);
  });

  it.each([
    { sourceX: 80 },
    { sourceY: 90 },
    { targetX: 160 },
    { targetY: 220 },
    { sourcePosition: Position.Top },
    { targetPosition: Position.Right },
  ])('端点或方向变化 %j 时更新缓存的几何', (change) => {
    /** 与边的实际端点参数共享类型，不使用生成或持久化数据。 */
    const frame = (params: typeof edgeParams, pathStyle: CanvasEdgePathStyle = 'bezier') => (
      <CanvasEdgeAppearanceProvider appearance={{ pathStyle, effect: 'none' }}>
        <svg>
          <FlowingCanvasEdge id="geometry" source="source" target="target" {...params} />
        </svg>
      </CanvasEdgeAppearanceProvider>
    );
    const view = render(frame(edgeParams));
    const original = view.container.querySelector('.react-flow__edge-path')?.getAttribute('d');
    const next = { ...edgeParams, ...change };
    view.rerender(frame(next));
    const changed = view.container.querySelector('.react-flow__edge-path')?.getAttribute('d');
    expect(changed).not.toBe(original);
    view.rerender(frame(next, 'straight'));
    expect(view.container.querySelector('.react-flow__edge-path')?.getAttribute('d')).not.toBe(
      changed,
    );
  });

  it('支持 offset-path 时关闭降级虚线动画，避免后台 60fps 空转', () => {
    const overlayCss = readFileSync(
      resolve(process.cwd(), 'src/workspace/CanvasEdgeEffectOverlay.css'),
      'utf8',
    ).replace(/\s+/g, ' ');
    expect(overlayCss).toMatch(
      /@supports \(offset-path: path\('M 0 0 L 1 0'\)\) and \(offset-anchor: 0px 0px\) \{[^}]*\.canvas-edge-meteor-fallback \{[^}]*animation: none;[^}]*visibility: hidden;/,
    );
  });

  it('切换选中节点只重渲染相邻边，无关边不跟随重渲染', () => {
    const solve = vi.spyOn(edgeAppearance, 'resolveEdgePath');
    const appearance = { pathStyle: 'bezier', effect: 'meteor' } as const;
    const edges = (
      <svg>
        <FlowingCanvasEdge id="e1" source="a" target="b" {...edgeParams} />
        <FlowingCanvasEdge id="e2" source="c" target="d" {...edgeParams} />
      </svg>
    );
    const view = render(
      <CanvasEdgeAppearanceProvider appearance={appearance} selectedNodeIds={new Set()}>
        {edges}
      </CanvasEdgeAppearanceProvider>,
    );
    solve.mockClear();
    view.rerender(
      <CanvasEdgeAppearanceProvider appearance={appearance} selectedNodeIds={new Set(['a'])}>
        {edges}
      </CanvasEdgeAppearanceProvider>,
    );
    const bases = view.container.querySelectorAll('.canvas-flow-edge-path');
    expect(bases[0]).toHaveClass('is-connected-selected');
    expect(bases[1]).not.toHaveClass('is-connected-selected');
    expect(solve).not.toHaveBeenCalled();
  });

  it('effectMode=focus 时默认不挂载特效叠加层，仅在相邻节点选中时显示', () => {
    const appearance = { pathStyle: 'bezier', effect: 'meteor', effectMode: 'focus' } as const;
    const edge = (
      <svg>
        <FlowingCanvasEdge id="e1" source="a" target="b" {...edgeParams} />
      </svg>
    );
    const view = render(
      <CanvasEdgeAppearanceProvider appearance={appearance} selectedNodeIds={new Set()}>
        {edge}
      </CanvasEdgeAppearanceProvider>,
    );
    expect(view.container.querySelector('[data-testid="edge-effect-overlay"]')).toBeNull();

    view.rerender(
      <CanvasEdgeAppearanceProvider appearance={appearance} selectedNodeIds={new Set(['a'])}>
        {edge}
      </CanvasEdgeAppearanceProvider>,
    );
    expect(view.container.querySelector('[data-testid="edge-effect-overlay"]')).not.toBeNull();
  });

  it('effectMode=off 时即使节点选中也不挂载特效叠加层', () => {
    const appearance = { pathStyle: 'bezier', effect: 'meteor', effectMode: 'off' } as const;
    const view = render(
      <CanvasEdgeAppearanceProvider appearance={appearance} selectedNodeIds={new Set(['a'])}>
        <svg>
          <FlowingCanvasEdge id="e1" source="a" target="b" {...edgeParams} />
        </svg>
      </CanvasEdgeAppearanceProvider>,
    );
    expect(view.container.querySelector('[data-testid="edge-effect-overlay"]')).toBeNull();
  });
});
