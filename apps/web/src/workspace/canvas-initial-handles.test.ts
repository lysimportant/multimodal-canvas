import { Position } from '@xyflow/react';
import { describe, expect, it } from 'vitest';

import type { AssetFlowNode } from '../canvas-utils';
import { createInitialHandleProjector } from './canvas-initial-handles';

function imageNode(id = 'image'): AssetFlowNode {
  return {
    id,
    type: 'image',
    position: { x: 120, y: 80 },
    width: 300,
    height: 240,
    data: { label: 'Image', mediaType: 'image', mode: 'source' },
  };
}

describe('createInitialHandleProjector', () => {
  it('uses node-relative handle bounds for source nodes and keeps the original unmeasured', () => {
    const project = createInitialHandleProjector();
    const source = imageNode();

    expect(project([source])[0]).toEqual({
      ...source,
      handles: [
        {
          id: 'visual:left',
          type: 'target',
          position: Position.Left,
          x: -31,
          y: 111,
          width: 18,
          height: 18,
        },
        {
          id: 'output:image',
          type: 'source',
          position: Position.Right,
          x: 313,
          y: 8,
          width: 18,
          height: 224,
        },
      ],
    });
    expect(source.handles).toBeUndefined();
    expect(source.measured).toBeUndefined();
  });

  it('puts semantic video inputs at the visual input center and follows mode changes', () => {
    const project = createInitialHandleProjector();
    const video: AssetFlowNode = {
      ...imageNode('video'),
      type: 'video',
      data: { label: 'Video', mediaType: 'video', mode: 'generate', videoMode: 'first_last_frame' },
    };
    const initial = project([video])[0]?.handles;

    expect(initial?.[0]).toMatchObject({ id: 'visual:left', x: -31, y: 8, height: 224 });
    for (const id of ['input:firstFrame', 'input:lastFrame']) {
      expect(initial?.find((handle) => handle.id === id)).toEqual({
        id,
        type: 'target',
        position: Position.Left,
        x: -31,
        y: 111,
        width: 18,
        height: 18,
      });
    }

    const next = project([{ ...video, data: { ...video.data, videoMode: 'omni_reference' } }])[0]
      ?.handles;
    expect(next?.[0]).toEqual(initial?.[0]);
    expect(next?.some((handle) => handle.id === 'input:audioTrack')).toBe(true);
  });

  it('reuses untouched projected nodes and relinquishes handles when a measurement arrives', () => {
    const project = createInitialHandleProjector();
    const first = imageNode('first');
    const second = imageNode('second');
    const inputs = [first, second];
    const initial = project(inputs);
    expect(project(inputs)).toBe(initial);

    const measured = { ...first, measured: { width: 304, height: 245 } };
    const next = project([measured, second]);
    expect(next[0]).toBe(measured);
    expect(next[0]?.handles).toBeUndefined();
    expect(next[1]).toBe(initial[1]);
  });

  it('passes through explicit handles, hidden nodes and nodes without usable fixed dimensions', () => {
    const project = createInitialHandleProjector();
    const originals = [
      { ...imageNode('explicit'), handles: [] },
      { ...imageNode('hidden'), hidden: true },
      { ...imageNode('unknown'), width: undefined },
      { ...imageNode('invalid'), height: Number.NaN },
      { ...imageNode('initial'), height: undefined, initialHeight: 240 },
    ];

    expect(project(originals)).toBe(originals);
  });
});
