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
  createGenerationRevisionReader,
  mergeIndependentCanvasEdits,
  mergeRemoteCanvasRuntime,
  remoteCanvasMatches,
  sameGenerationInputs,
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

describe('生成前核对最新修订', () => {
  it('忽略布局和派生产物，保留对上游内容、顺序与节点身份的校验', () => {
    const base = document();
    base.nodes.push(textNode('b'), textNode('c'));
    base.edges = ['a', 'b'].map((targetNodeId, i) => ({
      id: targetNodeId,
      sourceNodeId: i === 0 ? 'b' : 'c',
      sourceHandle: 'output:text',
      targetNodeId,
      targetHandle: 'input:content',
      order: 0,
    }));
    const latest = structuredClone(base);
    latest.revision++;
    latest.nodes.push(textNode('derived'));
    latest.nodes[0]!.position.x++;
    expect(sameGenerationInputs(base, latest, 'a')).toBe(true);
    latest.nodes[2]!.data.prompt = 'other';
    expect(sameGenerationInputs(base, latest, 'a')).toBe(false);
    delete latest.nodes[2]!.data.prompt;
    latest.edges[0]!.order++;
    expect(sameGenerationInputs(base, latest, 'a')).toBe(false);
    latest.edges[0]!.order--;
    latest.nodes.splice(1, 1);
    expect(sameGenerationInputs(base, latest, 'a')).toBe(false);
    expect(sameGenerationInputs(base, latest, 'missing')).toBe(false);
  });
});

function deferredCanvas() {
  let resolve!: (value: CanvasDocument | undefined) => void;
  const promise = new Promise<CanvasDocument | undefined>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

describe('同批生成读取服务端修订', () => {
  it('读取期间出现更高需求时，所有等待者只拿到共享补读的新修订', async () => {
    const base = { ...document(), revision: 8 };
    const initial = deferredCanvas();
    const supplement = deferredCanvas();
    const read = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(supplement.promise)
      .mockResolvedValueOnce({ ...base, revision: 11 });
    const revision = createGenerationRevisionReader(base, read, () => true);
    expect(read).not.toHaveBeenCalled();
    const older = revision('a', 9);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const newer = revision('a', 10);
    const alsoNewer = revision('a', 10);
    expect(read).toHaveBeenCalledTimes(1);
    initial.resolve({ ...base, revision: 9 });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    supplement.resolve({ ...base, revision: 10 });
    await expect(Promise.all([older, newer, alsoNewer])).resolves.toEqual([10, 10, 10]);
    await expect(revision('a', 9)).resolves.toBe(10);
    expect(read).toHaveBeenCalledTimes(2);
    await expect(revision('a', 11)).resolves.toBe(11);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('补读仍落后时拒绝所有旧版本，后续调用可以重新读取', async () => {
    const base = { ...document(), revision: 8 };
    const initial = deferredCanvas();
    const supplement = deferredCanvas();
    const read = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(supplement.promise)
      .mockResolvedValueOnce({ ...base, revision: 11 });
    const revision = createGenerationRevisionReader(base, read, () => true);
    const older = revision('a', 9);
    const newer = revision('a', 10);
    initial.resolve({ ...base, revision: 9 });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    const newest = revision('a', 11);
    supplement.resolve({ ...base, revision: 10 });
    await expect(Promise.all([older, newer, newest])).resolves.toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(read).toHaveBeenCalledTimes(2);
    await expect(revision('a', 11)).resolves.toBe(11);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('32 份请求共用读取，基准和每个采用的版本只遍历一遍大图来建索引', async () => {
    const base = { ...document(), revision: 8 };
    const targets = Array.from({ length: 32 }, (_, index) => `target-${index}`);
    const others = Array.from({ length: 1000 }, (_, index) => `unrelated-${index}`);
    base.nodes.push(...[...targets, ...others].map(textNode));
    base.edges = [...targets, ...others].map((id) => ({
      id: `a-${id}`,
      sourceNodeId: 'a',
      sourceHandle: 'output:text',
      targetNodeId: id,
      targetHandle: 'input:content',
      order: 0,
    }));
    const latest = { ...structuredClone(base), revision: 9 };
    const newer = { ...structuredClone(base), revision: 10 };
    const indexes = [base, latest, newer].map((item) => [
      vi.spyOn(item.nodes, 'map'),
      vi.spyOn(item.edges, Symbol.iterator),
    ]);
    const read = vi.fn().mockResolvedValueOnce(latest).mockResolvedValueOnce(newer);
    const revision = createGenerationRevisionReader(base, read, () => true);
    expect(indexes[0]![0]).not.toHaveBeenCalled();
    for (const expected of [9, 10]) {
      await expect(Promise.all(targets.map((id) => revision(id, expected)))).resolves.toEqual(
        targets.map(() => expected),
      );
    }
    expect(read).toHaveBeenCalledTimes(2);
    for (const scans of indexes) for (const scan of scans) expect(scan).toHaveBeenCalledOnce();
  });

  it('读取报错或返回非法、不足的修订后仍可继续', async () => {
    const base = { ...document(), revision: 8 };
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('synthetic read failure'))
      .mockResolvedValueOnce({ ...base, revision: 9.5 })
      .mockResolvedValueOnce({ ...base, revision: 8 })
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ ...base, revision: 9 });
    const revision = createGenerationRevisionReader(base, read, () => true);
    await expect(revision('a', Infinity)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    await expect(revision('a', 9)).rejects.toThrow('synthetic read failure');
    for (let index = 0; index < 3; index++) await expect(revision('a', 9)).resolves.toBeUndefined();
    await expect(revision('a', 9)).resolves.toBe(9);
    expect(read).toHaveBeenCalledTimes(5);
  });

  it('停止时不启动读取，等待中停止时也不返回版本或补读', async () => {
    const base = { ...document(), revision: 8 };
    let current = false;
    const initial = deferredCanvas();
    const read = vi.fn().mockReturnValue(initial.promise);
    const revision = createGenerationRevisionReader(base, read, () => current);
    await expect(revision('a', 9)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    current = true;
    const older = revision('a', 9);
    const newer = revision('a', 10);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    current = false;
    initial.resolve({ ...base, revision: 9 });
    await expect(Promise.all([older, newer])).resolves.toEqual([undefined, undefined]);
    expect(read).toHaveBeenCalledOnce();
  });

  it('每份单独检查目标和全部上游，忽略布局和无关节点变化', async () => {
    const base = { ...document(), revision: 8 };
    base.nodes.push(textNode('upstream'), textNode('unrelated'));
    base.edges.push({
      id: 'upstream-a',
      sourceNodeId: 'upstream',
      sourceHandle: 'output:text',
      targetNodeId: 'a',
      targetHandle: 'input:content',
      order: 0,
    });
    const latest = { ...structuredClone(base), revision: 9 };
    latest.nodes[0]!.position.x++;
    latest.nodes[1]!.data.prompt = 'changed';
    const read = vi.fn().mockResolvedValue(latest);
    const revision = createGenerationRevisionReader(base, read, () => true);
    await expect(
      Promise.all([revision('a', 9), revision('unrelated', 9), revision('missing', 9)]),
    ).resolves.toEqual([undefined, 9, undefined]);
    expect(read).toHaveBeenCalledOnce();
  });
});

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

  it('按唯一 ID 核对重排后的节点，仍识别同 ID 的内容冲突', () => {
    const remote = document();
    remote.nodes.push(textNode('b'), textNode('c'));
    const local = fromCanvasDocument(remote);
    remote.nodes.reverse();
    expect(remoteCanvasMatches(remote, local)).toBe(true);
    expect(remoteCanvasMatches(remote, local, { preserveNodeOrder: true })).toBe(false);

    remote.nodes[0] = { ...remote.nodes[0]!, position: { x: 444, y: 888 } };
    expect(remoteCanvasMatches(remote, local)).toBe(false);
  });

  it('任一侧有重复节点 ID 时不确认保存', () => {
    const remote = document();
    remote.nodes.push(textNode('b'));
    const duplicate = { ...remote, nodes: [remote.nodes[0]!, remote.nodes[0]!] };
    expect(remoteCanvasMatches(remote, fromCanvasDocument(duplicate))).toBe(false);
    expect(remoteCanvasMatches(duplicate, fromCanvasDocument(remote))).toBe(false);
    expect(remoteCanvasMatches(duplicate, fromCanvasDocument(duplicate))).toBe(false);
  });

  it('节点重排时仍逐项核对连线、组及素材和提示词数组的顺序', () => {
    const remote = document();
    remote.nodes.push(textNode('b'), textNode('c'));
    remote.edges = ['b', 'c'].map((sourceNodeId, order) => ({
      id: `edge-${sourceNodeId}`,
      sourceNodeId,
      sourceHandle: 'output:text',
      targetNodeId: 'a',
      targetHandle: 'input:content',
      order,
    }));
    remote.groups = ['a', 'b'].map((id) => ({
      id: `group-${id}`,
      name: id,
      position: { x: 0, y: 0 },
      width: 200,
      height: 200,
      nodeIds: [id],
    }));
    remote.nodes[0]!.data.resourceRefs = ['red', 'blue'].map((id) => ({
      id,
      assetId: id,
      assetVersion: 1,
      mediaType: 'image',
      name: id,
      attached: true,
    }));
    remote.nodes[0]!.data.promptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ],
    };
    const original = structuredClone(remote);
    remote.nodes.reverse();
    const local = () => fromCanvasDocument(structuredClone(original));
    expect(remoteCanvasMatches(remote, local())).toBe(true);

    const edges = local();
    edges.edges.reverse();
    expect(remoteCanvasMatches(remote, edges)).toBe(false);
    const groups = local();
    groups.groups.reverse();
    expect(remoteCanvasMatches(remote, groups)).toBe(false);
    const resources = local();
    resources.nodes.find((node) => node.id === 'a')!.data.resourceRefs!.reverse();
    expect(remoteCanvasMatches(remote, resources)).toBe(false);
    const prompt = local();
    prompt.nodes.find((node) => node.id === 'a')!.data.promptDocument!.blocks.reverse();
    expect(remoteCanvasMatches(remote, prompt)).toBe(false);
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
