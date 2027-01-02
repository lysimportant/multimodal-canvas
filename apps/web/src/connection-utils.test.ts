import { describe, expect, it, vi } from 'vitest';
import type { Connection } from '@xyflow/react';

import {
  buildConnectedGenerateNodeConnection,
  createCanvasConnectionPreviewSession,
  getConnectionDropCreateGroups,
  getConnectionDropNodePosition,
  needsVideoImageRoleChoice,
  resolveCanvasConnectionPreview,
  resolveCanvasConnectionTargetHandle,
  resolveSelectionSourceConnection,
  validateCanvasConnection,
  validateResolvedCanvasConnection,
} from './connection-utils';
import type { AssetFlowNode, FlowEdge } from './canvas-utils';

function node(id: string, mediaType: AssetFlowNode['data']['mediaType']): AssetFlowNode {
  return {
    id,
    type: mediaType,
    position: { x: 0, y: 0 },
    data: { label: id, mediaType, mode: 'generate' },
  } as AssetFlowNode;
}

function connection(
  source: string,
  target: string,
  targetHandle = 'input:content',
  sourceHandle = 'output:image',
): Connection {
  return { source, target, sourceHandle, targetHandle };
}

function edge(source: string, target: string, targetHandle = 'input:content'): FlowEdge {
  return { id: `${source}-${target}-${targetHandle}`, source, target, targetHandle };
}

describe('canvas connection validation', () => {
  it('does not silently assign an image dropped on a video node body', () => {
    const nodes = [node('source', 'image'), node('target', 'video')];
    const connection = {
      source: 'source',
      target: 'target',
      sourceHandle: 'output:image',
      targetHandle: null,
    };

    expect(needsVideoImageRoleChoice(connection, nodes)).toBe(true);
    expect(resolveCanvasConnectionTargetHandle(connection, nodes)).toBeUndefined();
    expect(validateResolvedCanvasConnection(connection, nodes, [])).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('falls back to the source media output when React Flow omits sourceHandle', () => {
    const nodes = [node('source', 'text'), node('target', 'video')];
    expect(
      resolveCanvasConnectionTargetHandle(
        { source: 'source', target: 'target', sourceHandle: null, targetHandle: null },
        nodes,
      ),
    ).toMatchObject({ sourceHandle: 'output:text', targetHandle: 'input:prompt' });
  });

  it('treats visual perimeter drops as role choices and preserves explicit semantic handles', () => {
    const nodes = [node('source', 'image'), node('target', 'video')];
    expect(
      needsVideoImageRoleChoice(
        {
          source: 'source',
          target: 'target',
          sourceHandle: 'output:image',
          targetHandle: 'visual:left',
        },
        nodes,
      ),
    ).toBe(true);
    expect(
      resolveCanvasConnectionTargetHandle(
        {
          source: 'source',
          target: 'target',
          sourceHandle: 'output:image',
          targetHandle: 'visual:left',
        },
        nodes,
      ),
    ).toBeUndefined();

    expect(
      resolveCanvasConnectionTargetHandle(
        {
          source: 'source',
          target: 'target',
          sourceHandle: 'output:image',
          targetHandle: 'input:character',
        },
        nodes,
      ),
    ).toMatchObject({ targetHandle: 'input:character' });
    expect(
      resolveCanvasConnectionTargetHandle(
        {
          source: 'source',
          target: 'target',
          sourceHandle: 'output:image',
          targetHandle: 'input:referenceImage',
        },
        nodes,
      ),
    ).toMatchObject({ targetHandle: 'input:referenceImage' });
  });

  it.each([
    ['text', 'image', 'input:prompt'],
    ['text', 'audio', 'input:prompt'],
    ['text', 'video', 'input:prompt'],
    ['image', 'image', 'input:content'],
    ['image', 'text', 'input:content'],
    ['audio', 'text', 'input:transcript'],
    ['audio', 'video', 'input:audioTrack'],
    ['video', 'text', 'input:content'],
    ['video', 'image', 'input:content'],
  ] as const)('uses the recommended role for %s -> %s', (sourceType, targetType, targetHandle) => {
    const nodes = [node('source', sourceType), node('target', targetType)];
    const resolved = resolveCanvasConnectionTargetHandle(
      { source: 'source', target: 'target', sourceHandle: null, targetHandle: null },
      nodes,
    );

    expect(resolved).toMatchObject({
      sourceHandle: `output:${sourceType}`,
      targetHandle,
    });
  });

  it('returns undefined when no target role can accept the source media', () => {
    const target = node('target', 'image');
    target.data = { ...target.data, mode: 'source' };
    const nodes = [node('source', 'audio'), target];
    expect(
      resolveCanvasConnectionTargetHandle(
        { source: 'source', target: 'target', sourceHandle: 'output:audio', targetHandle: null },
        nodes,
      ),
    ).toBeUndefined();
  });

  it('accepts compatible references to the same target port in insertion order', () => {
    const nodes = [node('source-a', 'image'), node('source-b', 'image'), node('target', 'video')];

    expect(
      validateCanvasConnection(connection('source-a', 'target', 'input:character'), nodes, []),
    ).toEqual({
      ok: true,
    });
    expect(
      validateCanvasConnection(connection('source-b', 'target', 'input:character'), nodes, [
        edge('source-a', 'target', 'input:character'),
      ]),
    ).toEqual({ ok: true });
  });

  it('rejects incompatible port types and missing endpoints', () => {
    const nodes = [node('text', 'text'), node('target', 'video')];

    expect(
      validateCanvasConnection(connection('text', 'target', 'input:character'), nodes, []),
    ).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(
      validateCanvasConnection(
        {
          source: 'missing',
          target: 'target',
          sourceHandle: 'output:image',
          targetHandle: 'input:content',
        },
        nodes,
        [],
      ),
    ).toEqual({ ok: false, reason: 'invalid' });
  });

  it('rejects cycles and duplicate references without mutating existing edges', () => {
    const nodes = [node('a', 'image'), node('b', 'video'), node('c', 'video')];
    const edges = [edge('a', 'b'), edge('b', 'c')];

    expect(
      validateCanvasConnection(connection('c', 'a', 'input:content', 'output:video'), nodes, edges),
    ).toEqual({
      ok: false,
      reason: 'cycle',
    });
    expect(validateCanvasConnection(connection('a', 'b'), nodes, edges)).toEqual({
      ok: false,
      reason: 'duplicate',
    });
    expect(edges).toHaveLength(2);
  });
});

describe('connection preview session', () => {
  it('caches valid and rejected handles and shares the graph index between them', () => {
    const nodes = [node('source', 'image'), node('target', 'video')];
    const readSource = vi.fn(() => 'source');
    const edges = [
      {
        ...edge('source', 'target', 'input:firstFrame'),
        get source() {
          return readSource();
        },
      },
    ];
    const hiddenIds = new Set<string>();
    const first = connection('source', 'target', 'input:firstFrame');
    const last = connection('source', 'target', 'input:lastFrame');
    const resolve = createCanvasConnectionPreviewSession();

    expect(resolve(first, nodes, edges, hiddenIds)).toBeUndefined();
    expect(readSource).toHaveBeenCalled();
    readSource.mockClear();
    const result = resolve(last, nodes, edges, hiddenIds);
    expect(result).toEqual(last);
    expect(resolve(last, nodes, edges, hiddenIds)).toBe(result);
    const movedNodes = nodes.map((node) => ({ ...node, position: { x: 20, y: 80 } }));
    expect(resolve(last, movedNodes, edges, hiddenIds)).toBe(result);
    expect(resolve(first, nodes, edges, hiddenIds)).toBeUndefined();
    expect(readSource).not.toHaveBeenCalled();
  });

  it('matches full validation after graph, visibility and port updates', () => {
    const source = node('source', 'image');
    const video = node('target', 'video');
    const nodes = [source, video, node('relay', 'video')];
    const edges = [edge('source', 'target', 'input:firstFrame')];
    const hiddenIds = new Set<string>();
    const body = { ...connection('source', 'target'), targetHandle: null };
    const resolve = createCanvasConnectionPreviewSession();

    expect(resolve(body, nodes, edges, hiddenIds)?.targetHandle).toBe('input:lastFrame');

    const updatedNodes = [
      source,
      { ...video, data: { ...video.data, videoMode: 'first_frame' as const } },
    ];
    const cycle = [edge('target', 'relay'), edge('relay', 'source')];
    const snapshots: Array<[AssetFlowNode[], FlowEdge[], ReadonlySet<string>]> = [
      [updatedNodes, edges, hiddenIds],
      [updatedNodes, [], hiddenIds],
      [nodes, edges, new Set(['target'])],
      [[source, { ...video, hidden: true }], edges, hiddenIds],
      [[source, { ...video, connectable: false }], edges, hiddenIds],
      [nodes, cycle, hiddenIds],
      [nodes, edges, hiddenIds],
    ];
    for (const [currentNodes, currentEdges, currentHiddenIds] of snapshots) {
      for (const candidate of [body, connection('source', 'target', 'input:firstFrame')]) {
        expect(resolve(candidate, currentNodes, currentEdges, currentHiddenIds)).toEqual(
          resolveCanvasConnectionPreview(candidate, currentNodes, currentEdges, currentHiddenIds),
        );
      }
    }
    expect(resolve(body, nodes, cycle, hiddenIds)).toBeUndefined();
    expect(resolve(body, nodes, edges, hiddenIds)?.targetHandle).toBe('input:lastFrame');
  });
});

describe('connection drop create options', () => {
  it.each([
    ['image', 'referenceImage', ['全能参考', '视频首帧', '视频尾帧']],
    ['text', 'prompt', ['全能参考', '文生视频']],
    ['video', 'content', ['全能参考']],
    ['audio', 'audioTrack', ['全能参考']],
  ] as const)(
    'puts omni-reference first and keeps single-source shortcuts for a %s output',
    (mediaType, expectedRole, expectedLabels) => {
      const groups = getConnectionDropCreateGroups({
        node: node(`source-${mediaType}`, mediaType),
        handleType: 'source',
        handleId: `output:${mediaType}`,
      });
      const videoOptions = groups.flatMap((group) =>
        group.options.filter((option) => option.mediaType === 'video'),
      );

      expect(videoOptions.map((option) => option.label)).toEqual(expectedLabels);
      expect(videoOptions[0]).toEqual(
        expect.objectContaining({
          id: `downstream:video:${expectedRole}`,
          role: expectedRole,
          label: '全能参考',
          videoMode: 'omni_reference',
        }),
      );
      if (mediaType === 'image') {
        expect(videoOptions[1]).toEqual(
          expect.objectContaining({
            id: 'downstream:video:firstFrame',
            role: 'firstFrame',
            label: '视频首帧',
            videoMode: 'first_frame',
          }),
        );
        expect(videoOptions[2]).toEqual(
          expect.objectContaining({
            id: 'downstream:video:lastFrame',
            role: 'lastFrame',
            label: '视频尾帧',
            videoMode: 'first_last_frame',
          }),
        );
      } else if (mediaType === 'text') {
        expect(videoOptions[1]).toEqual(
          expect.objectContaining({
            id: 'downstream:video:text_to_video',
            role: 'prompt',
            label: '文生视频',
            videoMode: 'text_to_video',
          }),
        );
      }
    },
  );

  it('keeps non-video prompt-driven media options from a text output', () => {
    const groups = getConnectionDropCreateGroups({
      node: node('prompt', 'text'),
      handleType: 'source',
      handleId: 'output:text',
    });

    expect(groups.flatMap((group) => group.options.map((option) => option.label))).toEqual([
      '文生文',
      '文生图',
      '文生音频',
      '全能参考',
      '文生视频',
    ]);
  });

  it('puts one selection-wide omni-reference video option first for mixed media, including text starts', () => {
    const imageSource = node('image-source', 'image');
    const textSource = node('text-source', 'text');
    const groups = getConnectionDropCreateGroups({
      node: textSource,
      handleType: 'source',
      handleId: 'output:text',
      selectedSources: [imageSource, textSource],
    });

    expect(groups[0]?.mediaType).toBe('video');
    expect(groups[0]?.options).toEqual([
      expect.objectContaining({
        id: 'downstream:video:omni_reference_selection',
        role: 'prompt',
        label: '全能参考（2 个来源）',
        videoMode: 'omni_reference',
      }),
    ]);
  });

  it('keeps ordinary downstream options that can receive every selected medium', () => {
    const textSource = node('text-source', 'text');
    const imageSource = node('probe_image_generate', 'image');
    const groups = getConnectionDropCreateGroups({
      node: textSource,
      handleType: 'source',
      handleId: 'output:text',
      selectedSources: [imageSource, textSource],
    });

    expect(groups.flatMap((group) => group.options.map((option) => option.label))).toEqual([
      '全能参考（2 个来源）',
      '文生文',
      '文生图',
      '文生音频',
    ]);
    expect(groups.find((group) => group.mediaType === 'image')?.options[0]).toMatchObject({
      role: 'prompt',
      description: '创建图片节点，并以这段文字作为提示词。同时连接其余 1 个来源',
    });
  });

  it('omits a selected workflow when the initiating output cannot connect', () => {
    const textSource = node('text-source', 'text');
    expect(
      getConnectionDropCreateGroups({
        node: textSource,
        handleType: 'source',
        handleId: 'output:image',
        selectedSources: [textSource, node('image-source', 'image')],
      }),
    ).toEqual([]);
  });

  it('reuses the chosen role for the same media and resolves different media on the body', () => {
    const start = node('start', 'image');
    const target = node('target', 'image');
    expect(
      resolveSelectionSourceConnection(
        node('peer', 'image'),
        target,
        start,
        'style',
        'output:image',
      ),
    ).toEqual(connection('peer', 'target', 'input:style', 'output:image'));
    expect(
      resolveSelectionSourceConnection(
        node('text', 'text'),
        target,
        start,
        'style',
        'output:image',
      ),
    ).toEqual(connection('text', 'target', 'input:prompt', 'output:text'));
    expect(
      resolveSelectionSourceConnection(start, target, start, 'transcript', 'output:image'),
    ).toBeUndefined();
  });

  it('does not pass a selection when dragging an unselected output', () => {
    const unselectedStart = node('unselected-start', 'image');
    const selectedImage = node('selected-image', 'image');
    const selectedText = node('selected-text', 'text');
    const groups = getConnectionDropCreateGroups({
      node: unselectedStart,
      handleType: 'source',
      handleId: 'output:image',
      selectedSources: [selectedImage, selectedText],
    });

    expect(groups.find((group) => group.mediaType === 'video')?.options).toEqual([
      expect.objectContaining({
        id: 'downstream:video:referenceImage',
        role: 'referenceImage',
        label: '全能参考',
        videoMode: 'omni_reference',
      }),
      expect.objectContaining({
        id: 'downstream:video:firstFrame',
        role: 'firstFrame',
        label: '视频首帧',
        videoMode: 'first_frame',
      }),
      expect.objectContaining({
        id: 'downstream:video:lastFrame',
        role: 'lastFrame',
        label: '视频尾帧',
        videoMode: 'first_last_frame',
      }),
    ]);
  });

  it('uses only the selection-wide video item for a multi-selection', () => {
    const imageSource = node('image-source', 'image');
    const textSource = node('text-source', 'text');
    const groups = getConnectionDropCreateGroups({
      node: imageSource,
      handleType: 'source',
      handleId: 'output:image',
      selectedSources: [imageSource, textSource],
    });
    const videoOptions = groups.flatMap((group) =>
      group.options.filter((option) => option.mediaType === 'video'),
    );

    expect(videoOptions).toEqual([
      expect.objectContaining({
        id: 'downstream:video:omni_reference_selection',
        role: 'referenceImage',
        label: '全能参考（2 个来源）',
        videoMode: 'omni_reference',
      }),
    ]);
  });

  it('creates an upstream video as omni reference while preserving the target input role', () => {
    const target = node('target', 'video');
    target.data = { ...target.data, videoMode: 'omni_reference' };
    const groups = getConnectionDropCreateGroups({
      node: target,
      handleType: 'target',
      handleId: 'input:content',
    });
    const videoOptions = groups.flatMap((group) =>
      group.options.filter((option) => option.mediaType === 'video'),
    );

    expect(videoOptions).toEqual([
      expect.objectContaining({
        id: 'upstream:video:content',
        role: 'content',
        label: '全能参考',
        videoMode: 'omni_reference',
      }),
    ]);
  });

  it('only offers image nodes when dragging out of a video first-frame input', () => {
    const groups = getConnectionDropCreateGroups({
      node: node('target', 'video'),
      handleType: 'target',
      handleId: 'input:firstFrame',
    });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.options).toEqual([
      expect.objectContaining({
        mediaType: 'image',
        role: 'firstFrame',
        label: '创建图片节点',
      }),
    ]);
  });

  it('places downstream nodes at the drop x and upstream nodes to the left', () => {
    expect(getConnectionDropNodePosition({ x: 220, y: 160 }, 'image', 'source')).toEqual({
      x: 220,
      y: 27,
    });
    expect(getConnectionDropNodePosition({ x: 220, y: 160 }, 'image', 'target')).toEqual({
      x: -180,
      y: 27,
    });
  });

  it('auto-assigns first frame and omni reference without a role picker', () => {
    const firstFrameTarget = node('target', 'video');
    firstFrameTarget.data = { ...firstFrameTarget.data, videoMode: 'first_frame' };
    const omniTarget = node('omni', 'video');
    omniTarget.data = { ...omniTarget.data, videoMode: 'omni_reference' };
    const lastTarget = node('last', 'video');
    lastTarget.data = { ...lastTarget.data, videoMode: 'first_last_frame' };
    const connection = {
      source: 'source',
      target: 'target',
      sourceHandle: 'output:image',
      targetHandle: null,
    };

    expect(needsVideoImageRoleChoice(connection, [node('source', 'image'), firstFrameTarget])).toBe(
      false,
    );
    expect(
      resolveCanvasConnectionTargetHandle(connection, [node('source', 'image'), firstFrameTarget]),
    ).toMatchObject({ targetHandle: 'input:firstFrame' });
    expect(
      resolveCanvasConnectionTargetHandle({ ...connection, target: 'omni' }, [
        node('source', 'image'),
        omniTarget,
      ]),
    ).toMatchObject({ targetHandle: 'input:referenceImage' });
    expect(
      needsVideoImageRoleChoice({ ...connection, target: 'last' }, [
        node('source', 'image'),
        lastTarget,
      ]),
    ).toBe(false);
    expect(
      resolveCanvasConnectionTargetHandle({ ...connection, target: 'last' }, [
        node('source', 'image'),
        lastTarget,
      ]),
    ).toMatchObject({ targetHandle: 'input:firstFrame' });
    expect(
      resolveCanvasConnectionTargetHandle(
        { ...connection, target: 'last' },
        [node('source', 'image'), lastTarget],
        [edge('first', 'last', 'input:firstFrame')],
      ),
    ).toMatchObject({ targetHandle: 'input:lastFrame' });
  });

  it('builds downstream and upstream connections from a drop-create request', () => {
    const existing = node('image-1', 'image');
    expect(
      buildConnectedGenerateNodeConnection(
        {
          mediaType: 'video',
          position: { x: 10, y: 20 },
          existingNodeId: existing.id,
          handleType: 'source',
          handleId: 'output:image',
          role: 'firstFrame',
          label: '视频首帧',
        },
        'video-1',
        existing,
      ),
    ).toEqual({
      source: 'image-1',
      sourceHandle: 'output:image',
      target: 'video-1',
      targetHandle: 'input:firstFrame',
    });

    const video = node('video-1', 'video');
    expect(
      buildConnectedGenerateNodeConnection(
        {
          mediaType: 'image',
          position: { x: 10, y: 20 },
          existingNodeId: video.id,
          handleType: 'target',
          handleId: 'input:firstFrame',
          role: 'firstFrame',
          label: '创建图片节点',
        },
        'image-2',
        video,
      ),
    ).toEqual({
      source: 'image-2',
      sourceHandle: 'output:image',
      target: 'video-1',
      targetHandle: 'input:firstFrame',
    });
  });
});
