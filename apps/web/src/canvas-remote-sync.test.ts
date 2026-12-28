import { describe, expect, it, vi } from 'vitest';
import {
  renderPromptDocument,
  type CanvasDocument,
  type NodeResourceRef,
  type PromptDocument,
  type RunRecord,
} from '@multimodal-canvas/domain';
import { fromCanvasDocument } from './canvas-utils';
import {
  mergeIndependentCanvasEdits,
  mergeRemoteCanvasRuntime,
  remoteCanvasMatches,
} from './canvas-remote-sync';

/** 最新一次运行失败：用于确认远端同步不复活旧结果的展示关联。 */
function failedRun(): RunRecord {
  return {
    id: 'run-new',
    projectId: 'synthetic',
    targetNodeId: 'a',
    status: 'failed',
    progress: 100,
    attempt: 1,
    provider: 'fixture',
    modelAlias: 'fixture',
    error: '上游任务失败',
    createdAt: '2026-10-03T00:00:00Z',
    updatedAt: '2026-10-03T00:00:05Z',
    snapshot: {
      projectId: 'synthetic',
      canvasRevision: 1,
      targetNodeId: 'a',
      modelAlias: 'fixture',
      parameters: {},
      submittedAt: '2026-10-03T00:00:00Z',
      nodes: [],
      edges: [],
      inputs: [],
    },
  };
}

function document(): CanvasDocument {
  return {
    revision: 1,
    nodes: [
      {
        id: 'a',
        type: 'text',
        position: { x: 0, y: 0 },
        data: {
          label: 'a',
          mode: 'generate',
          mediaType: 'text',
          parameters: { temperature: 0.5, maxTokens: 100 },
        },
      },
    ],
    edges: [],
  };
}

function textNode(id: string): CanvasDocument['nodes'][number] {
  return {
    id,
    type: 'text',
    position: { x: 40, y: 40 },
    data: { label: id, mode: 'generate', mediaType: 'text' },
  };
}

describe('基于同一修订合并画布改动', () => {
  it('保留本地正文、固定版本引用和资料顺序，同时纳入远端修改与新增节点', () => {
    const base = document();
    const existingReference: NodeResourceRef = {
      id: 'ordered:reference:z',
      assetId: 'existing-image',
      assetVersion: 4,
      mediaType: 'image',
      name: '既有参考图',
      attached: true,
    };
    base.nodes[0].data.prompt = '原始提示词';
    base.nodes[0].data.resourceRefs = [existingReference];
    base.nodes.push(textNode('b'));

    const local = fromCanvasDocument(structuredClone(base));
    const promptDocument: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '将场景换成夜景，参考' },
        {
          type: 'mention',
          inline: true,
          mentionId: 'night-reference',
          assetId: 'night-image',
          assetVersion: 2,
          mediaType: 'image',
          label: '夜景参考图',
        },
        { type: 'text', text: '，保留前景。' },
      ],
    };
    const resourceRefs: NodeResourceRef[] = [
      { ...existingReference },
      {
        id: 'ordered:reference:a',
        assetId: 'night-image',
        assetVersion: 2,
        mediaType: 'image',
        name: '夜景参考图',
        attached: true,
      },
    ];
    const prompt = renderPromptDocument(promptDocument);
    local.nodes[0].data = { ...local.nodes[0].data, prompt, promptDocument, resourceRefs };

    const remote = structuredClone(base);
    remote.revision = 5;
    remote.nodes[1].data.prompt = '远端修改了另一个节点';
    remote.nodes.push(textNode('c'));
    const originalInputs = structuredClone({ base, local, remote });

    const merged = mergeIndependentCanvasEdits(base, local, remote);

    expect(merged?.revision).toBe(5);
    expect(merged?.nodes).toHaveLength(3);
    const localNode = merged?.nodes.find((node) => node.id === 'a');
    expect(localNode?.data.prompt).toBe(prompt);
    expect(localNode?.data.promptDocument).toEqual(promptDocument);
    expect(localNode?.data.resourceRefs).toEqual(resourceRefs);
    expect(merged?.nodes.find((node) => node.id === 'b')?.data.prompt).toBe('远端修改了另一个节点');
    expect(merged?.nodes.find((node) => node.id === 'c')).toMatchObject(remote.nodes[2]);
    expect({ base, local, remote }).toStrictEqual(originalInputs);
  });

  it('同一节点的不同字段都被改动时保留冲突', () => {
    const base = document();
    const local = fromCanvasDocument(base);
    local.nodes[0].data.prompt = '本地正文';
    const remote = structuredClone(base);
    remote.revision = 2;
    remote.nodes[0].position = { x: 120, y: 40 };

    expect(mergeIndependentCanvasEdits(base, local, remote)).toBeUndefined();
  });

  it('本地编辑的节点被远端删除时保留冲突', () => {
    const base = document();
    const local = fromCanvasDocument(base);
    local.nodes[0].data.prompt = '本地正文';
    const remote: CanvasDocument = { revision: 2, nodes: [], edges: [] };

    expect(mergeIndependentCanvasEdits(base, local, remote)).toBeUndefined();
  });

  it('本地和远端新增不同连线时保留冲突', () => {
    const base = document();
    base.nodes.push(textNode('b'), textNode('c'));
    const local = fromCanvasDocument(base);
    local.edges.push({
      id: 'local-edge',
      source: 'b',
      sourceHandle: 'output:text',
      target: 'a',
      targetHandle: 'input:content',
    });
    const remote = structuredClone(base);
    remote.revision = 2;
    remote.edges.push({
      id: 'remote-edge',
      sourceNodeId: 'c',
      sourceHandle: 'output:text',
      targetNodeId: 'a',
      targetHandle: 'input:content',
      order: 0,
    });

    expect(mergeIndependentCanvasEdits(base, local, remote)).toBeUndefined();
  });

  it('只有远端修订号变化时仍保留新增节点和本地正文', () => {
    const base = document();
    const local = fromCanvasDocument(base);
    local.nodes[0].data.prompt = '本地正文';
    local.nodes.push(fromCanvasDocument({ ...base, nodes: [textNode('added')] }).nodes[0]);
    const remote = { ...structuredClone(base), revision: 2 };

    expect(mergeIndependentCanvasEdits(base, local, remote)).toMatchObject({
      revision: 2,
      nodes: [{ id: 'a', data: { prompt: '本地正文' } }, { id: 'added' }],
    });
  });
});

describe('远端画布内容与运行态', () => {
  it('不同 revision、对象键顺序、运行字段不构成内容冲突，判等不序列化整图', () => {
    const remote = document();
    const local = fromCanvasDocument(remote);
    local.nodes[0].data = {
      ...local.nodes[0].data,
      parameters: { maxTokens: 100, temperature: 0.5 },
      runStatus: 'running',
      runProgress: 70,
    };
    remote.revision = 9;
    const stringify = vi.spyOn(JSON, 'stringify');
    expect(remoteCanvasMatches(remote, local)).toBe(true);
    expect(stringify).not.toHaveBeenCalled();
    stringify.mockRestore();
  });

  it('提示词、参数或节点集合变化均不是可直接消除的冲突', () => {
    const remote = document();
    const local = fromCanvasDocument(remote);
    local.nodes[0].data.prompt = '本地新提示词';
    expect(remoteCanvasMatches(remote, local)).toBe(false);
    delete local.nodes[0].data.prompt;
    local.nodes[0].data.parameters = { temperature: 0.8, maxTokens: 100 };
    expect(remoteCanvasMatches(remote, local)).toBe(false);
    local.nodes = [];
    expect(remoteCanvasMatches(remote, local)).toBe(false);
  });

  it('远端修改节点位置后继续回显当前运行进度及旧结果', () => {
    const remote = document();
    const local = fromCanvasDocument(remote);
    local.nodes[0].data = {
      ...local.nodes[0].data,
      runStatus: 'running',
      runProgress: 62,
      resultAsset: { assetId: 'old-result', version: 1 },
    };
    remote.nodes[0].position = { x: 200, y: 80 };
    const next = mergeRemoteCanvasRuntime(remote, local, {});
    expect(next.nodes[0].position).toEqual({ x: 200, y: 80 });
    expect(next.nodes[0].data).toMatchObject({
      runStatus: 'running',
      runProgress: 62,
      resultAsset: { assetId: 'old-result' },
    });
    expect(local.nodes[0].position).toEqual({ x: 0, y: 0 });
  });

  it('远端显式手工替换产物时不附加旧的生成结果', () => {
    const remote = document();
    const local = fromCanvasDocument(remote);
    local.nodes[0].data.resultAsset = { assetId: 'old-result' };
    remote.nodes[0].data.manualOutput = true;
    remote.nodes[0].data.assetId = 'manual-new';
    expect(mergeRemoteCanvasRuntime(remote, local, {}).nodes[0].data.resultAsset).toBeUndefined();
  });

  it('最新运行失败时远端同步不重新挂回旧结果，也不复用旧耗时', () => {
    const remote = document();
    const local = fromCanvasDocument(remote);
    local.nodes[0].data = {
      ...local.nodes[0].data,
      runStatus: 'succeeded',
      runId: 'run-old',
      nodeTiming: { nodeId: 'a', finishedAt: '2026-10-01T00:00:12Z' },
      resultAsset: { assetId: 'old-result', version: 1 },
      resultTiming: { nodeId: 'a', finishedAt: '2026-10-01T00:00:12Z' },
    };
    remote.nodes[0].position = { x: 200, y: 80 };
    const next = mergeRemoteCanvasRuntime(remote, local, { a: failedRun() });
    expect(next.nodes[0].position).toEqual({ x: 200, y: 80 });
    expect(next.nodes[0].data).toMatchObject({ runStatus: 'failed', runId: 'run-new' });
    expect(next.nodes[0].data.resultAsset).toBeUndefined();
    expect(next.nodes[0].data.resultTiming).toBeUndefined();
    expect(next.nodes[0].data.nodeTiming).toBeUndefined();
  });

  it('远端同步新增节点时自动抬升新节点层级优先级，既有节点保留原有层级', () => {
    const local = fromCanvasDocument(document());
    local.nodes[0].zIndex = 12;
    const remote = document();
    remote.nodes.push(
      {
        id: 'b',
        type: 'image',
        position: { x: 40, y: 40 },
        data: { label: 'b', mode: 'generate', mediaType: 'image' },
      },
      {
        id: 'c',
        type: 'image',
        position: { x: 64, y: 64 },
        data: { label: 'c', mode: 'generate', mediaType: 'image' },
      },
    );
    const next = mergeRemoteCanvasRuntime(remote, local, {});
    expect(next.nodes.find((node) => node.id === 'a')?.zIndex).toBe(12);
    expect(next.nodes.find((node) => node.id === 'b')?.zIndex).toBe(13);
    expect(next.nodes.find((node) => node.id === 'c')?.zIndex).toBe(14);
  });
});
