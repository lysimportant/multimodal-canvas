import type { RunRecord } from '@multimodal-canvas/domain';
import { describe, expect, it } from 'vitest';
import type { AssetFlowNode, FlowEdge } from '../canvas-utils';
import { DERIVED_LINEAGE_EDGE_PREFIX, buildDerivedLineageEdges } from './derived-lineage-edges';

function makeImageNode(
  id: string,
  options: {
    mode?: 'generate' | 'source';
    label?: string;
    derivedFromNodeId?: string;
    midjourneySourceNodeId?: string;
  } = {},
): AssetFlowNode {
  return {
    id,
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: options.label ?? id,
      mediaType: 'image',
      mode: options.mode ?? 'source',
      mimeType: 'image/png',
      ...(options.derivedFromNodeId ? { derivedFromNodeId: options.derivedFromNodeId } : {}),
      ...(options.midjourneySourceNodeId
        ? {
            midjourneySource: {
              originTaskId: 'mj-task-1',
              index: 1,
              sourceNodeId: options.midjourneySourceNodeId,
            },
          }
        : {}),
    },
  };
}

describe('buildDerivedLineageEdges', () => {
  it('为 2x2 主节点与 4 个带 derivedFromNodeId 的子节点各自生成一条独立衍生连线', () => {
    const main = makeImageNode('node-main', { mode: 'generate', label: '主图' });
    const children = [1, 2, 3, 4].map((index) =>
      makeImageNode(`image-result-run1-${index}`, {
        mode: 'source',
        label: `主图 · ${index}`,
        derivedFromNodeId: 'node-main',
      }),
    );

    const baseEdges: FlowEdge[] = [];
    const result = buildDerivedLineageEdges([main, ...children], baseEdges);

    expect(result).toHaveLength(4);
    expect(result).toEqual(
      children.map((child) => ({
        id: `${DERIVED_LINEAGE_EDGE_PREFIX}node-main->${child.id}`,
        source: 'node-main',
        sourceHandle: 'output:image',
        target: child.id,
        targetHandle: 'visual:left',
        selectable: false,
        deletable: false,
        focusable: false,
        data: { order: 0 },
      })),
    );
  });

  it('兼容已有 midjourneySource.sourceNodeId 和历史无 derivedFromNodeId 的 image-result 节点', () => {
    const mainViaRun = makeImageNode('node-run-parent', { mode: 'generate', label: '重复名' });
    const mainViaLabel = makeImageNode('node-label-parent', {
      mode: 'generate',
      label: '唯一网格图',
    });
    const mjParent = makeImageNode('node-mj-parent', { mode: 'generate', label: '重复名' });

    const mjChild = makeImageNode('node-mj-1', {
      mode: 'source',
      midjourneySourceNodeId: 'node-mj-parent',
    });
    const legacyRunChild = makeImageNode('image-result-run-legacy-1', {
      mode: 'source',
      label: '重复名 · 1',
    });
    const legacyLabelChild = makeImageNode('image-result-run-missing-2', {
      mode: 'source',
      label: '唯一网格图 · 2',
    });

    const runRecords: Record<string, RunRecord> = {
      'node-run-parent': {
        id: 'run-legacy',
        projectId: 'project-1',
        targetNodeId: 'node-run-parent',
        status: 'succeeded',
        progress: 100,
        attempt: 1,
        provider: 'klong',
        modelAlias: 'midjourney-v8.2',
        snapshot: {
          projectId: 'project-1',
          canvasRevision: 1,
          targetNodeId: 'node-run-parent',
          modelAlias: 'midjourney-v8.2',
          parameters: {},
          submittedAt: '2026-12-18T00:00:00.000Z',
          nodes: [
            {
              id: 'node-run-parent',
              type: 'image',
              position: { x: 0, y: 0 },
              data: {
                label: '重复名',
                mediaType: 'image',
                mode: 'generate',
                mimeType: 'image/png',
              },
            },
          ],
          edges: [],
          inputs: [],
        },
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    };

    const result = buildDerivedLineageEdges(
      [mainViaRun, mainViaLabel, mjParent, mjChild, legacyRunChild, legacyLabelChild],
      [],
      runRecords,
    );

    expect(result.map((edge) => `${edge.source}->${edge.target}`)).toEqual([
      'node-mj-parent->node-mj-1',
      'node-run-parent->image-result-run-legacy-1',
      'node-label-parent->image-result-run-missing-2',
    ]);
  });

  it('跳过已有同端点连线、自环和缺失父节点，无衍生边时复用原数组引用', () => {
    const main = makeImageNode('node-main', { mode: 'generate', derivedFromNodeId: 'node-main' });
    const existingChild = makeImageNode('child-existing', { derivedFromNodeId: 'node-main' });
    const orphanChild = makeImageNode('child-orphan', { derivedFromNodeId: 'missing-parent' });
    const normalNode = makeImageNode('normal', { mode: 'generate' });

    const existingEdges: FlowEdge[] = [
      {
        id: 'edge-1',
        source: 'node-main',
        sourceHandle: 'output:image',
        target: 'child-existing',
        targetHandle: 'visual:left',
      },
    ];

    expect(
      buildDerivedLineageEdges([main, existingChild, orphanChild, normalNode], existingEdges),
    ).toBe(existingEdges);
  });
});
