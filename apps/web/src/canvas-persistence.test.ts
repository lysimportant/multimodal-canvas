import { applyNodeChanges } from '@xyflow/react';
import { describe, expect, it, vi } from 'vitest';
import { fromCanvasDocument, toCanvasDocument } from './canvas-utils';
import { CanvasPersistence, sameCanvasContent, type CanvasSnapshot } from './canvas-persistence';

/** 含运行字段、默认端口及待裁剪成员的合成画布，用于对照既有文档格式。 */
function canvas(): CanvasSnapshot {
  return {
    nodes: ['a', 'b'].map((id, index) => ({
      id,
      type: 'text',
      position: { x: index * 300, y: 100 },
      width: 230,
      height: 216,
      selected: true,
      data: {
        label: id,
        mode: 'generate',
        mediaType: 'text',
        prompt: '合成提示词',
        parameters: { temperature: 0.7 },
        runStatus: 'running',
        runProgress: 25,
      },
    })),
    edges: [
      { id: 'ab', source: 'a', target: 'b' },
      { id: 'ab-2', source: 'a', target: 'b' },
    ],
    groups: [
      {
        id: 'g',
        name: '组',
        position: { x: 0, y: 0 },
        width: 900,
        height: 500,
        nodeIds: ['a', 'missing', 'b'],
      },
    ],
  };
}

describe('画布持久化快照复用', () => {
  it('114 节点中 60 个旧缺省值在移动另一个节点时只产生 1 个节点变化，并可再次保存', () => {
    const legacyDocument = {
      revision: 4,
      nodes: Array.from({ length: 114 }, (_, index) => ({
        id: `node-${index}`,
        type: 'image' as const,
        position: { x: index * 10, y: index * 5 },
        ...(index < 54 ? { width: 512, height: 288 } : {}),
        data: {
          label: `节点 ${index}`,
          mediaType: 'image' as const,
          mode: 'generate' as const,
          ...(index < 54 ? { mimeType: 'image/webp' } : {}),
        },
      })),
      edges: [],
    };
    const restored = fromCanvasDocument(legacyDocument);
    expect(restored.nodes).toHaveLength(114);
    expect(restored.nodes.slice(54).every((node) => node.width === 230)).toBe(true);
    expect(restored.nodes.slice(54).every((node) => node.height === 216)).toBe(true);
    expect(
      restored.nodes.slice(54).every((node) => node.data.mimeType === 'application/octet-stream'),
    ).toBe(true);

    const cache = new CanvasPersistence();
    const source = restored;
    const before = cache.capture(source).document(4);
    expect(before.nodes).toEqual(legacyDocument.nodes);
    const moved = {
      ...source,
      nodes: applyNodeChanges(
        [{ type: 'position', id: 'node-0', position: { x: 2_000, y: 1_000 } }],
        source.nodes,
      ),
    };
    const after = JSON.parse(cache.capture(moved).serialize(5)) as typeof before;
    const changedNodeIds = after.nodes
      .filter((node, index) => JSON.stringify(node) !== JSON.stringify(legacyDocument.nodes[index]))
      .map((node) => node.id);

    expect(changedNodeIds).toEqual(['node-0']);
    expect(after.nodes.slice(54).every((node) => !('width' in node) && !('height' in node))).toBe(
      true,
    );
    expect(after.nodes.slice(54).every((node) => !('mimeType' in node.data))).toBe(true);
    expect(after.nodes[0]).toMatchObject({ width: 512, height: 288 });
    expect(after.nodes[0].data.mimeType).toBe('image/webp');

    const reloaded = fromCanvasDocument(after);
    const resaved = toCanvasDocument(reloaded.nodes, reloaded.edges, 6, reloaded.groups);
    expect(resaved.nodes).toEqual(after.nodes);
  });

  it.each([{ width: 230 }, { height: 216 }, { mimeType: 'application/octet-stream' }])(
    '显式保存为展示回退值的字段仍与缺失字段区分 %j',
    ({ width, height, mimeType }) => {
      const basic = { ...canvas().nodes[0]!, width: undefined, height: undefined };
      const implicit = fromCanvasDocument(toCanvasDocument([basic], [], 1));
      const explicit = fromCanvasDocument(
        toCanvasDocument([{ ...basic, width, height, data: { ...basic.data, mimeType } }], [], 1),
      );
      const cache = new CanvasPersistence();
      const original = cache.capture(implicit);

      expect(original.matches(explicit)).toBe(false);
      const saved = cache.capture(explicit).document(2).nodes[0]!;
      expect(saved.width).toBe(width);
      expect(saved.height).toBe(height);
      expect(saved.data.mimeType).toBe(mimeType);
    },
  );

  it('大画布只编码有变化的节点块，文档、草稿和请求逐字一致，换序和跨块增删不漏改', () => {
    const cache = new CanvasPersistence();
    const original = canvas();
    const nodes = Array.from({ length: 1025 }, (_, i) => ({
      ...original.nodes[0]!,
      id: i < 2 ? ['a', 'b'][i]! : `n${i}`,
      data: { ...original.nodes[0]!.data, prompt: `换行\n"${i}🙂` },
    }));
    const source = { ...original, nodes };
    const first = cache.capture(source);
    const initial = first.serialize(2);
    const edited = nodes.slice();
    edited[64] = { ...edited[64]!, position: { x: -7, y: 42 } };
    const second = cache.capture({ ...source, nodes: edited });
    const stringify = vi.spyOn(JSON, 'stringify');
    const request = second.serialize(3);
    const changedSizes = stringify.mock.calls
      .map(([value]) => value)
      .filter(Array.isArray)
      .map((list) => list.length);
    stringify.mockRestore();
    expect(changedSizes).toEqual([64, 1]);
    expect(request).toBe(JSON.stringify(toCanvasDocument(edited, source.edges, 3, source.groups)));
    expect(JSON.stringify(second.document(3))).toBe(request);
    expect(second.document(3).nodes[0]).toBe(first.document(2).nodes[0]);
    expect(first.serialize(2)).toBe(initial);
    const reversed = [...source.edges].reverse();
    for (const items of [edited.slice(1), edited.slice(0, 80), edited, [...edited].reverse()]) {
      const next = cache.capture({ ...source, nodes: items, edges: reversed });
      const expected = JSON.stringify(toCanvasDocument(items, reversed, 4, source.groups));
      expect(JSON.stringify(next.document(4))).toBe(expected);
      expect(next.serialize(4)).toBe(expected);
    }
  });

  it('与既有编码逐字段兼容，保留端口顺序和组清理，不持久化 UI 或运行字段', () => {
    const source = canvas();
    source.nodes[0] = { ...source.nodes[0], width: Number.NaN };
    const snapshot = new CanvasPersistence().capture(source);
    expect(JSON.parse(snapshot.serialize(9))).toEqual(
      toCanvasDocument(source.nodes, source.edges, 9, source.groups),
    );
    expect(snapshot.source).toBe(source);
  });

  it('草稿、保存、409 重试和保存回执复用同一次整图编码', () => {
    const cache = new CanvasPersistence();
    const source = canvas();
    const encode = vi.spyOn(JSON, 'stringify');
    const clone = vi.spyOn(globalThis, 'structuredClone');
    const draft = cache.capture(source).serialize(1);
    const request = cache.capture(source).serialize(1);
    const retry = cache.capture(source).serialize(5);
    const acknowledged = cache.capture(source).serialize(6);
    expect(encode.mock.calls.filter(([value]) => typeof value === 'object')).toHaveLength(1);
    expect(clone).not.toHaveBeenCalled();
    expect(draft).toBe(request);
    expect(JSON.parse(retry)).toEqual({ ...JSON.parse(request), revision: 5 });
    expect(JSON.parse(acknowledged).revision).toBe(6);
  });

  it('保存期间继续编辑不会修改冻结请求，也不能把新内容标成已保存', () => {
    const source = canvas();
    const cache = new CanvasPersistence();
    const first = cache.capture(source);
    const edited = {
      ...source,
      nodes: source.nodes.map((node, i) =>
        i ? node : { ...node, data: { ...node.data, prompt: '新提示词' } },
      ),
    };
    const second = cache.capture(edited);
    expect(first.matches(edited)).toBe(false);
    expect(second).not.toBe(first);
    expect(JSON.parse(first.serialize(2)).nodes[0].data.prompt).toBe('合成提示词');
    expect(JSON.parse(second.serialize(3)).nodes[0].data.prompt).toBe('新提示词');
    expect(source.nodes[0].data.prompt).toBe('合成提示词');
  });

  it('选中、测量、运行进度与 stale 复用内容，但节点编辑、边顺序与组变化仍判脏', () => {
    const source = canvas();
    const cache = new CanvasPersistence();
    const first = cache.capture(source);
    const runtime = {
      ...source,
      nodes: source.nodes.map((node) => ({
        ...node,
        selected: false,
        measured: { width: 999, height: 999 },
        data: { ...node.data, runProgress: 80, stale: true },
      })),
    };
    expect(cache.capture(runtime)).toBe(first);
    expect(first.matches(runtime)).toBe(true);
    // stale 只是运行时派生提示：既不判脏，也不会被写进文档随同步永久留存。
    expect(JSON.parse(first.serialize(1)).nodes[0].data).not.toHaveProperty('stale');
    for (const changed of [
      { ...source, nodes: source.nodes.slice(1) },
      { ...source, nodes: source.nodes.map((node) => ({ ...node, width: 400 })) },
      { ...source, nodes: source.nodes.map((node) => ({ ...node, position: { x: 2, y: 3 } })) },
      {
        ...source,
        nodes: source.nodes.map((node) => ({ ...node, data: { ...node.data, enabled: false } })),
      },
      { ...source, edges: [...source.edges].reverse() },
      { ...source, groups: source.groups.map((group) => ({ ...group, name: '新组名' })) },
      { ...source, groups: source.groups.map((group) => ({ ...group, nodeIds: ['a'] })) },
    ]) {
      expect(sameCanvasContent(source, changed)).toBe(false);
    }
  });
});
