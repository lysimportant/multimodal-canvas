import type { CanvasDocument, CanvasGroup, CanvasNode } from '@multimodal-canvas/domain';
import { describe, expect, it } from 'vitest';
import {
  confirmsCanvasPositionPatch,
  isCanvasPositionPatchUnsupported,
  planCanvasPositionPatch,
} from './canvas-position-patch';
import type { CanvasSnapshot } from './canvas-persistence';
import { fromCanvasDocument } from './canvas-utils';

function createNode(index: number): CanvasNode {
  return {
    id: `node-${index}`,
    type: 'text',
    position: { x: index, y: 0 },
    data: { label: `Node ${index}`, mediaType: 'text', mode: 'generate', prompt: 'prompt' },
  };
}

function fixture(size = 3): CanvasDocument {
  const edge = {
    sourceHandle: 'output:content',
    targetHandle: 'input:content',
    targetNodeId: 'node-2',
  };
  return {
    revision: 9,
    nodes: Array.from({ length: size }, (_, index) => createNode(index)),
    edges: [
      { ...edge, id: 'edge-1', sourceNodeId: 'node-0', order: 2 },
      { ...edge, id: 'edge-2', sourceNodeId: 'node-1', order: 0 },
    ],
    groups: [
      {
        id: 'group',
        name: 'Group',
        position: { x: 0, y: 0 },
        width: 200,
        height: 200,
        nodeIds: ['node-0', 'node-1'],
      },
    ],
  };
}

function moveNodes(base: CanvasDocument): CanvasSnapshot {
  const snapshot = fromCanvasDocument(base);
  snapshot.nodes[1] = {
    ...snapshot.nodes[1]!,
    position: { x: -3.5, y: 60 },
    selected: true,
    data: { ...snapshot.nodes[1]!.data, runStatus: 'succeeded', stale: true },
  };
  return snapshot;
}

describe('planCanvasPositionPatch', () => {
  it('sends only moved coordinates in a thousand-node canvas and preserves old fields', () => {
    const base = fixture(1_000);
    base.nodes[1]!.data.stale = true;
    const snapshot = moveNodes(base);
    const last = snapshot.nodes[999]!;
    snapshot.nodes[999] = { ...last, position: { x: 27, y: 123.5 } };
    const patch = planCanvasPositionPatch(base, snapshot, base.revision)!;

    expect(patch.payload).toEqual({
      revision: 9,
      positions: [
        { id: 'node-1', x: -3.5, y: 60 },
        { id: 'node-999', x: 27, y: 123.5 },
      ],
    });
    expect(patch.document.revision).toBe(10);
    expect(patch.document.nodes[0]).toBe(base.nodes[0]);
    expect(patch.document.nodes[1]).toEqual({ ...base.nodes[1], position: { x: -3.5, y: 60 } });
    expect(patch.document.nodes[1]!.width).toBeUndefined();
    expect(patch.document.nodes[1]!.data.mimeType).toBeUndefined();
    expect(patch.document.edges).toBe(base.edges);
    expect(patch.document.groups).toBe(base.groups);
    expect(snapshot.edges.map(({ id }) => id)).toEqual(['edge-2', 'edge-1']);
    expect(base.nodes[1]!.position).toEqual({ x: 1, y: 0 });
    snapshot.nodes[1] = { ...snapshot.nodes[1]!, position: { x: 99, y: 99 } };
    expect(patch.document.nodes[1]!.position).toEqual({ x: -3.5, y: 60 });
  });

  it.each([
    ['prompt', (s: CanvasSnapshot) => (s.nodes[1]!.data.prompt = 'edit')],
    ['MIME type', (s: CanvasSnapshot) => (s.nodes[1]!.data.mimeType = 'text/plain')],
    ['size', (s: CanvasSnapshot) => (s.nodes[1]!.width = 391)],
    ['node order', (s: CanvasSnapshot) => s.nodes.reverse()],
    ['added node', (s: CanvasSnapshot) => s.nodes.push(fromCanvasDocument(fixture(4)).nodes[3]!)],
    ['edge order', (s: CanvasSnapshot) => s.edges.reverse()],
    ['edge socket', (s: CanvasSnapshot) => (s.edges[0]!.targetHandle = 'input:prompt')],
    ['group position', (s: CanvasSnapshot) => (s.groups[0]!.position.x = 10)],
    ['group membership', (s: CanvasSnapshot) => s.groups[0]!.nodeIds.reverse()],
    ['invalid coordinate', (s: CanvasSnapshot) => (s.nodes[1]!.position.y = Infinity)],
  ])('falls back to a full save with a mixed %s change', (_name, edit) => {
    const base = fixture();
    const snapshot = moveNodes(base);
    edit(snapshot);
    expect(planCanvasPositionPatch(base, snapshot, base.revision)).toBeUndefined();
  });

  it('patches a moved empty group with an empty node position list', () => {
    const base = fixture();
    base.groups = [{ ...base.groups![0]!, nodeIds: [] }];
    const snapshot = fromCanvasDocument(base);
    snapshot.groups[0]!.position = { x: 42, y: -13 };

    const patch = planCanvasPositionPatch(base, snapshot, base.revision, {
      positions: false,
      layout: true,
    })!;

    expect(patch.payload).toEqual({
      revision: 9,
      positions: [],
      groupPositions: [{ id: 'group', x: 42, y: -13 }],
    });
    expect(patch.document.groups).toEqual([{ ...base.groups[0]!, position: { x: 42, y: -13 } }]);
    expect(patch.document.nodes).toBe(base.nodes);
  });

  it('patches group and member positions without changing their persisted fields', () => {
    const base = fixture();
    const snapshot = fromCanvasDocument(base);
    snapshot.groups[0]!.position = { x: 80, y: 90 };
    snapshot.nodes[0]!.position = { x: 100, y: 110 };
    snapshot.nodes[1]!.position = { x: 440, y: 110 };

    const patch = planCanvasPositionPatch(base, snapshot, base.revision, {
      positions: false,
      layout: true,
    })!;

    expect(patch.payload).toEqual({
      revision: 9,
      positions: [
        { id: 'node-0', x: 100, y: 110 },
        { id: 'node-1', x: 440, y: 110 },
      ],
      groupPositions: [{ id: 'group', x: 80, y: 90 }],
    });
    expect(patch.document.nodes[0]!.data).toEqual(base.nodes[0]!.data);
    expect(patch.document.nodes[1]!.position).toEqual({ x: 440, y: 110 });
    expect(patch.document.groups![0]!.nodeIds).toEqual(['node-0', 'node-1']);
    expect(patch.document.groups![0]!.width).toBe(base.groups![0]!.width);
  });

  it.each(['name', 'membership', 'size', 'order'] as const)(
    'uses a full save when a group has a mixed %s change',
    (change) => {
      const base = fixture();
      if (change === 'order')
        base.groups!.push({ ...base.groups![0]!, id: 'group-2', name: 'Group 2', nodeIds: [] });
      const snapshot = fromCanvasDocument(base);
      snapshot.groups[0]!.position = { x: 10, y: 20 };
      if (change === 'name') snapshot.groups[0]!.name = 'renamed';
      if (change === 'membership') snapshot.groups[0]!.nodeIds = ['node-1'];
      if (change === 'size') snapshot.groups[0]!.width += 20;
      if (change === 'order') snapshot.groups.reverse();

      expect(
        planCanvasPositionPatch(base, snapshot, base.revision, {
          positions: false,
          layout: true,
        }),
      ).toBeUndefined();
    },
  );

  it('requires a matching revision and at least one moved node', () => {
    const base = fixture();
    const moved = moveNodes(base);
    expect(planCanvasPositionPatch(null, moved, 9)).toBeUndefined();
    expect(planCanvasPositionPatch(base, moved, 8)).toBeUndefined();
    expect(planCanvasPositionPatch(base, fromCanvasDocument(base), 9)).toBeUndefined();
    expect(planCanvasPositionPatch({ ...base, revision: -1 }, moved, -1)).toBeUndefined();
    expect(
      planCanvasPositionPatch({ ...base, revision: 2_147_483_646 }, moved, 2_147_483_646),
    ).toBeDefined();
    expect(
      planCanvasPositionPatch({ ...base, revision: 2_147_483_647 }, moved, 2_147_483_647),
    ).toBeUndefined();
  });

  it.each(['nodes', 'edges', 'groups'] as const)('rejects duplicate %s IDs', (key) => {
    const base = fixture();
    const items = base[key]! as (CanvasNode | CanvasDocument['edges'][number] | CanvasGroup)[];
    items.push(items[0]!);
    expect(planCanvasPositionPatch(base, moveNodes(base), base.revision)).toBeUndefined();
  });
});

describe('position save responses', () => {
  it('requires an exact numeric next revision and changed node count', () => {
    const base = fixture();
    const patch = planCanvasPositionPatch(base, moveNodes(base), 9)!;
    expect(confirmsCanvasPositionPatch({ revision: 10, updatedCount: 1 }, patch)).toBe(true);
    expect(planCanvasPositionPatch(base, moveNodes(base), 9, { layout: true })!.payload).toEqual(
      patch.payload,
    );
    expect(
      planCanvasPositionPatch(base, moveNodes(base), 9, { layout: true, positions: false }),
    ).toBeUndefined();
    const movedGroup = fromCanvasDocument(base);
    movedGroup.groups[0]!.position.x += 10;
    const groupPatch = planCanvasPositionPatch(base, movedGroup, 9, {
      positions: false,
      layout: true,
    })!;
    expect(
      confirmsCanvasPositionPatch(
        { revision: 10, updatedCount: 0, updatedGroupCount: 1 },
        groupPatch,
      ),
    ).toBe(true);
    expect(confirmsCanvasPositionPatch({ revision: 10, updatedCount: 0 }, groupPatch)).toBe(false);
    expect(
      confirmsCanvasPositionPatch(
        { revision: 10, updatedCount: 0, updatedGroupCount: '1' },
        groupPatch,
      ),
    ).toBe(false);
    expect(confirmsCanvasPositionPatch({ revision: 9, updatedCount: 1 }, patch)).toBe(false);
    expect(confirmsCanvasPositionPatch({ revision: 10, updatedCount: 0 }, patch)).toBe(false);
    expect(confirmsCanvasPositionPatch({ revision: '10', updatedCount: 1 }, patch)).toBe(false);
    expect(confirmsCanvasPositionPatch({ revision: 10, updatedCount: '1' }, patch)).toBe(false);
    expect(confirmsCanvasPositionPatch(null, patch)).toBe(false);
  });

  it('recognizes only explicit unsupported responses for the requested route', () => {
    const path = '/v1/projects/demo/canvas/positions';
    const paths = [`/proxy${path}`, path];
    const response = {
      statusCode: 404,
      error: 'Not Found',
      message: `Route PATCH:${path} not found`,
    };
    expect(isCanvasPositionPatchUnsupported(404, response, paths)).toBe(true);
    expect(
      isCanvasPositionPatchUnsupported(
        404,
        { ...response, message: `Route PATCH:/proxy${path} not found` },
        paths,
      ),
    ).toBe(true);
    expect(
      isCanvasPositionPatchUnsupported(501, { code: 'canvas_positions_unsupported' }, paths),
    ).toBe(true);
    const layoutPath = '/v1/projects/demo/canvas/layout';
    expect(
      isCanvasPositionPatchUnsupported(
        501,
        { code: 'canvas_layout_unsupported' },
        [layoutPath],
        'layout',
      ),
    ).toBe(true);
    expect(
      isCanvasPositionPatchUnsupported(
        501,
        { code: 'canvas_positions_unsupported' },
        [layoutPath],
        'layout',
      ),
    ).toBe(false);
    expect(isCanvasPositionPatchUnsupported(404, { error: 'project_not_found' }, paths)).toBe(
      false,
    );
    expect(isCanvasPositionPatchUnsupported(404, response, ['/different/project/positions'])).toBe(
      false,
    );
    expect(isCanvasPositionPatchUnsupported(409, response, paths)).toBe(false);
    expect(isCanvasPositionPatchUnsupported(501, {}, paths)).toBe(false);
  });
});
