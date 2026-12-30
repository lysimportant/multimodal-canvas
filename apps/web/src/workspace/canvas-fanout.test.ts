import { act, cleanup, render } from '@testing-library/react';
import { Position, ReactFlowProvider, useStoreApi } from '@xyflow/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowEdge, AssetFlowNode } from '../canvas-utils';
import { CanvasFanout, createFanoutProjector } from './canvas-fanout';
import { NodeHandleMotionProvider } from './node-handle-motion';

function source(): AssetFlowNode {
  return {
    id: 'source',
    type: 'text',
    position: { x: 0, y: 0 },
    measured: { width: 200, height: 120 },
    data: { label: 'source', mediaType: 'text', mode: 'source' },
    handles: [
      {
        id: 'output:text',
        type: 'source',
        position: Position.Right,
        x: 213,
        y: 51,
        width: 18,
        height: 18,
      },
    ],
  };
}

function edges(): FlowEdge[] {
  return Array.from({ length: 80 }, (_, i) => ({
    id: `edge-${i}`,
    source: 'source',
    sourceHandle: 'output:text',
    target: `target-${i}`,
    targetHandle: 'input:prompt',
  }));
}

describe('canvas remote fanout projection', () => {
  it('keeps graph topology while projecting only unmeasured remote targets', () => {
    const input = edges();
    const nodes = [
      source(),
      ...input.map((edge, i): AssetFlowNode => ({
        id: edge.target,
        type: 'text',
        position: { x: i * 220, y: 400 },
        data: { label: edge.target, mediaType: 'text', mode: 'generate' },
        handles: [
          {
            id: 'input:prompt',
            type: 'target',
            position: Position.Left,
            x: -31,
            y: 51,
            width: 18,
            height: 18,
          },
        ],
      })),
    ];
    const view = createFanoutProjector()(nodes, input);
    expect(view.native).toEqual([]);
    expect(view.groups.get('source')).toEqual(input);
    expect(view.groups.get('source')).toHaveLength(80);
  });

  it('returns measured, selected, animated and unsupported edges to React Flow', () => {
    const input = edges();
    const nodes = [
      source(),
      ...input.map((edge, i): AssetFlowNode => ({
        id: edge.target,
        type: 'text',
        position: { x: i * 220, y: 400 },
        measured: i === 0 ? { width: 200, height: 120 } : undefined,
        selected: i === 1,
        data: { label: edge.target, mediaType: 'text', mode: 'generate' },
        handles: [
          {
            id: 'input:prompt',
            type: 'target',
            position: Position.Left,
            x: -31,
            y: 51,
            width: 18,
            height: 18,
          },
        ],
      })),
    ];
    input[2]!.animated = true;
    const view = createFanoutProjector()(nodes, input);
    expect(view.groups.get('source')).toHaveLength(77);
    expect(view.native.map((edge) => edge.id)).toEqual(['edge-0', 'edge-1', 'edge-2']);
  });

  it('reuses its projection when node positions change without endpoint or edge changes', () => {
    const input = edges();
    const nodes = [
      source(),
      ...input.map((edge, i): AssetFlowNode => ({
        id: edge.target,
        type: 'text',
        position: { x: i * 220, y: 400 },
        data: { label: edge.target, mediaType: 'text', mode: 'generate' },
        handles: [
          {
            id: 'input:prompt',
            type: 'target',
            position: Position.Left,
            x: -31,
            y: 51,
            width: 18,
            height: 18,
          },
        ],
      })),
    ];
    const project = createFanoutProjector();
    const first = project(nodes, input);
    const next = project([{ ...nodes[0]!, position: { x: 12, y: 8 } }, ...nodes.slice(1)], input);
    expect(next).toBe(first);
  });

  it('源节点的选择与拖动不重建入边分类，但目标节点状态变化会重建', () => {
    const input = edges();
    const nodes = [
      source(),
      ...input.map((edge, i): AssetFlowNode => ({
        id: edge.target,
        type: 'text',
        position: { x: i * 220, y: 400 },
        data: { label: edge.target, mediaType: 'text', mode: 'generate' },
        handles: [
          {
            id: 'input:prompt',
            type: 'target',
            position: Position.Left,
            x: -31,
            y: 51,
            width: 18,
            height: 18,
          },
        ],
      })),
    ];
    const project = createFanoutProjector();
    const first = project(nodes, input);
    const sourceSelected = project([{ ...nodes[0]!, selected: true }, ...nodes.slice(1)], input);
    const sourceDragging = project(
      [{ ...nodes[0]!, selected: true, dragging: true }, ...nodes.slice(1)],
      input,
    );
    const targetSelected = project(
      [source(), { ...nodes[1]!, selected: true }, ...nodes.slice(2)],
      input,
    );

    expect(sourceSelected).toBe(first);
    expect(sourceDragging).toBe(first);
    expect(targetSelected).not.toBe(first);
    expect(targetSelected.native.map((edge) => edge.id)).toContain('edge-0');
  });
});

describe('canvas remote fanout geometry', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('follows the source port during consecutive drags and synchronizes the hit path on release', () => {
    vi.useFakeTimers();
    const from = source();
    const input = [edges()[0]!];
    const to: AssetFlowNode = {
      id: input[0]!.target,
      type: 'text',
      position: { x: 700, y: 400 },
      data: { label: 'target', mediaType: 'text', mode: 'generate' },
      handles: [
        {
          id: 'input:prompt',
          type: 'target',
          position: Position.Left,
          x: -31,
          y: 51,
          width: 18,
          height: 18,
        },
      ],
    };
    let store: ReturnType<typeof useStoreApi>;
    function CaptureStore() {
      store = useStoreApi();
      return null;
    }
    const selected = new Set<string>();
    const tree = (dragging: boolean) =>
      createElement(ReactFlowProvider, {
        initialNodes: [from, to],
        children: createElement(NodeHandleMotionProvider, {
          children: [
            createElement(CaptureStore, { key: 'store' }),
            createElement(CanvasFanout, {
              key: 'fanout',
              source: from.id,
              edges: input,
              emphasized: false,
              dragging,
              enabled: true,
              selected,
            }),
          ],
        }),
      });
    const { container, rerender, unmount } = render(tree(false));
    const fanout = container.querySelector<SVGSVGElement>('.canvas-fanout')!;
    const visible = fanout.querySelector('.canvas-flow-edge-path')!;
    const hit = fanout.querySelector('.react-flow__edge-interaction')!;
    const initial = visible.getAttribute('d');
    expect(initial).toMatch(/^M200,60 .* 700,460$/);
    expect(hit.getAttribute('d')).toBe(initial);

    const move = (x: number, y: number) =>
      act(() => store.getState().setNodes([{ ...from, position: { x, y } }, to]));
    rerender(tree(true));
    move(100, 30);
    expect(visible.getAttribute('d')).toMatch(/^M300,90 .* 700,460$/);
    move(140, 55);
    expect(visible.getAttribute('d')).toMatch(/^M340,115 .* 700,460$/);
    expect(hit.getAttribute('d')).toBe(initial);

    rerender(tree(false));
    expect(hit.getAttribute('d')).toBe(visible.getAttribute('d'));
    expect(fanout.getAttribute('data-updating')).toBe('true');
    rerender(tree(true));
    expect(fanout.hasAttribute('data-updating')).toBe(false);
    move(220, 75);
    expect(visible.getAttribute('d')).toMatch(/^M420,135 .* 700,460$/);
    expect(hit.getAttribute('d')).toMatch(/^M340,115 /);

    act(() => store.getState().setNodes([to]));
    expect(visible.hasAttribute('d')).toBe(false);
    rerender(tree(false));
    expect(hit.hasAttribute('d')).toBe(false);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
