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
