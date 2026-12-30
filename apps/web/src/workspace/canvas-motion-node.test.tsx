import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import type { NodeProps } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetFlowNode } from '../canvas-utils';
import { motionNodeTypes } from './canvas-motion-node';

const flow = vi.hoisted(() => ({ domNode: null as HTMLElement | null }));

vi.mock('@xyflow/react', () => ({ useStoreApi: () => ({ getState: () => flow }) }));
vi.mock('../NodeHandles', () => ({ NodeHandles: () => <button type="button">Port</button> }));
vi.mock('./AssetNode', () => ({
  AssetNode: ({ id }: NodeProps<AssetFlowNode>) => <div data-testid="detail">{id}</div>,
}));

const MotionNode = motionNodeTypes.text;
const pendingFrames = new Map<number, FrameRequestCallback>();

beforeEach(() => {
  pendingFrames.clear();
  let nextFrameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    pendingFrames.set(++nextFrameId, callback);
    return nextFrameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => pendingFrames.delete(id));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function flushFrame(timestamp: number) {
  act(() => {
    const callbacks = [...pendingFrames.values()];
    pendingFrames.clear();
    callbacks.forEach((callback) => callback(timestamp));
  });
}

function nodes(ids: string[], selectedId?: string) {
  return ids.map((id) => (
    <MotionNode
      key={id}
      {...({
        id,
        data: { label: id, mediaType: 'text', mode: 'source' },
        selected: id === selectedId,
      } as NodeProps<AssetFlowNode>)}
    />
  ));
}

function renderCanvas(ids: string[]) {
  const area = document.createElement('div');
  area.className = 'canvas-area is-viewport-moving';
  const container = document.createElement('div');
  area.append(container);
  flow.domNode = container;
  const result = render(nodes(ids), { container });
  return {
    ...result,
    startMoving: () => area.classList.add('is-viewport-moving'),
    stopMoving: () => area.classList.remove('is-viewport-moving'),
    revealed: () =>
      within(container)
        .queryAllByTestId('detail')
        .map((node) => node.textContent),
  };
}

describe('motion node detail recovery', () => {
  it('reveals one node on the first and slow frames and at most two on smooth frames', () => {
    const canvas = renderCanvas(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    expect(pendingFrames.size).toBe(1);
    flushFrame(0);
    expect(canvas.revealed()).toEqual([]);

    canvas.stopMoving();
    flushFrame(16);
    expect(canvas.revealed()).toEqual(['a']);
    flushFrame(32);
    expect(canvas.revealed()).toEqual(['a', 'b', 'c']);
    flushFrame(80);
    expect(canvas.revealed()).toEqual(['a', 'b', 'c', 'd']);
    flushFrame(96);
    expect(canvas.revealed()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    flushFrame(112);
    expect(canvas.revealed()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    expect(pendingFrames.size).toBe(0);
  });

  it('restarts with one node after another gesture and keeps canvas queues independent', () => {
    const first = renderCanvas(['a', 'b', 'c', 'd', 'e', 'f']);
    const second = renderCanvas(['x', 'y', 'z']);
    first.stopMoving();
    flushFrame(8);
    expect(first.revealed()).toEqual(['a']);
    flushFrame(16);
    expect(first.revealed()).toEqual(['a', 'b', 'c']);
    expect(second.revealed()).toEqual([]);

    first.startMoving();
    second.stopMoving();
    flushFrame(24);
    expect(first.revealed()).toEqual(['a', 'b', 'c']);
    expect(second.revealed()).toEqual(['x']);

    first.stopMoving();
    flushFrame(32);
    expect(first.revealed()).toEqual(['a', 'b', 'c', 'd']);
    expect(second.revealed()).toEqual(['x', 'y', 'z']);
    flushFrame(40);
    expect(first.revealed()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(pendingFrames.size).toBe(0);
  });

  it('removes unmounted nodes and cancels the frame when the queue empties', () => {
    const canvas = renderCanvas(['a', 'b', 'c']);
    canvas.rerender(nodes(['b', 'c']));
    canvas.stopMoving();
    flushFrame(16);
    expect(canvas.revealed()).toEqual(['b']);
    expect(pendingFrames.size).toBe(1);

    canvas.unmount();
    expect(pendingFrames.size).toBe(0);
  });

  it('reveals pointer, keyboard focus and selection targets during movement', () => {
    const ids = ['pointer', 'focus', 'selected', 'other'];
    const canvas = renderCanvas(ids);
    const pointer = canvas.getByText('pointer').parentElement!;
    const focus = canvas.getByText('focus').parentElement!;
    fireEvent.pointerEnter(pointer);
    fireEvent.focus(within(focus).getByRole('button'));
    canvas.rerender(nodes(ids, 'selected'));
    expect(canvas.revealed()).toEqual(['pointer', 'focus', 'selected']);

    canvas.stopMoving();
    flushFrame(16);
    expect(canvas.revealed()).toEqual(ids);
    expect(pendingFrames.size).toBe(0);
  });
});
