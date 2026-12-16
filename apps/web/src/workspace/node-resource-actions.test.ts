import { describe, expect, it } from 'vitest';
import { renderPromptDocument, type Asset, type PromptDocument } from '@multimodal-canvas/domain';
import type { AssetFlowNode, FlowEdge } from '../canvas-utils';
import {
  addNodeResourceReference,
  attachUploadedNodeResource,
  disconnectCanvasEdges,
  removeNodeResourceReference,
  reorderNodeResources,
} from './node-resource-actions';
import {
  collectConnectedPromptAssets,
  createConnectedResourceReferenceId,
} from './connected-prompt-assets';

/** 已生成且可冻结版本的画布来源；测试不访问任何资源接口。 */
function source(id: string, assetId = id, version = 1): AssetFlowNode {
  return {
    id,
    type: 'image',
    position: { x: 0, y: 0 },
    data: {
      label: '参考图',
      mediaType: 'image',
      mode: 'generate',
      resultAsset: { assetId, version },
    },
  };
}

/** 含原始正文的待生成视频节点。 */
function target(): AssetFlowNode {
  return {
    id: 'video',
    type: 'video',
    position: { x: 200, y: 0 },
    selected: true,
    data: {
      label: '视频',
      mediaType: 'video',
      mode: 'generate',
      videoMode: 'omni_reference',
      prompt: '保留原有正文。',
    },
  };
}

/** 只有旧纯文本别名的连线图，引用尚未冻结版本。 */
function legacyAliasGraph(): { nodes: AssetFlowNode[]; edges: FlowEdge[] } {
  const video = target();
  video.data.prompt = '将角色甲放在角色乙旁边。';
  video.data.resourceRefs = [
    { id: 'connected:a', assetId: 'a', mediaType: 'image', name: '角色甲' },
    { id: 'connected:b', assetId: 'b', mediaType: 'image', name: '角色乙' },
  ];
  return {
    nodes: [source('a'), source('b'), video],
    edges: ['a', 'b'].map((id) => ({
      id: 'edge-' + id,
      source: id,
      target: 'video',
      sourceHandle: 'output:image',
      targetHandle: 'input:referenceImage',
    })),
  };
}

/** 空目录只允许引用来源节点明确提供的版本，不读取真实资产。 */
const assets: Asset[] = [];

describe('attachUploadedNodeResource', () => {
  /** 上传结果的明确版本优先于旧元数据；不读目录中的可变最新版本。 */
  const uploaded: Asset = {
    id: 'uploaded-image',
    name: '参考图.png',
    mediaType: 'image',
    mimeType: 'image/png',
    sizeBytes: 20,
    status: 'ready',
    tags: [],
    latestVersion: 3,
    metadata: { version: 2 },
    contentUrl: '/v1/assets/uploaded-image/versions/3/content',
  };

  it('保留既有资料顺序与原文，新版本追加并复用资料池命名，重复身份保持原对象', () => {
    const destination = target();
    destination.data.promptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: '参考图.png 是普通文字。' }],
    };
    destination.data.resourceRefs = [
      {
        id: 'saved-image',
        assetId: uploaded.id,
        assetVersion: 1,
        mediaType: 'image',
        name: '参考图',
        attached: true,
      },
    ];
    destination.data.resultAsset = { assetId: 'old-video', version: 5 };
    const before = structuredClone(destination);
    const result = attachUploadedNodeResource(destination, [destination], [], assets, uploaded);
    expect(result.changed).toBe(true);
    expect(result.data.resourceRefs).toEqual([
      before.data.resourceRefs![0],
      expect.objectContaining({
        assetId: uploaded.id,
        assetVersion: 3,
        name: '参考图2',
        attached: true,
      }),
    ]);
    expect(result.data.promptDocument).toBe(destination.data.promptDocument);
    expect(result.data.prompt).toBe(destination.data.prompt);
    expect(result.data.resultAsset).toEqual(before.data.resultAsset);
    expect(destination).toEqual(before);
    const withResource = { ...destination, data: result.data };
    const duplicate = attachUploadedNodeResource(
      withResource,
      [withResource],
      [],
      assets,
      uploaded,
    );
    expect(duplicate).toEqual({ data: result.data, changed: false });
    expect(duplicate.data).toBe(result.data);
  });

  it('缺少版本或归档时拒绝添加，引用数量不限制已有资料', () => {
    const destination = target();
    expect(() =>
      attachUploadedNodeResource(destination, [destination], [], assets, {
        ...uploaded,
        latestVersion: undefined,
        metadata: {},
      }),
    ).toThrow(/明确版本/);
    expect(() =>
      attachUploadedNodeResource(destination, [destination], [], assets, {
        ...uploaded,
        status: 'archived',
      }),
    ).toThrow(/归档/);
    destination.data.resourceRefs = Array.from({ length: 40 }, (_, index) => ({
      id: 'retained-' + index,
      assetId: 'retained-' + index,
      assetVersion: 1,
      mediaType: 'image' as const,
      name: '保留资料' + index,
      attached: true,
    }));
    const before = structuredClone(destination);
    const result = attachUploadedNodeResource(destination, [destination], [], assets, uploaded);
    expect(result.data.resourceRefs).toHaveLength(41);
    expect(result.data.resourceRefs?.slice(0, 40)).toEqual(before.data.resourceRefs);
    expect(result.data.resourceRefs?.[40]).toMatchObject({ assetId: uploaded.id, assetVersion: 3 });
    expect(destination).toEqual(before);
  });
});

describe('removeNodeResourceReference', () => {
  it.each(['text', 'image', 'audio', 'video'] as const)(
    '%s 节点移除同版本全部来源，保留原文、其他版本与目标、原图和源节点',
    (mediaType) => {
      const document: PromptDocument = {
        version: 1,
        blocks: [
          { type: 'text', text: '  开头🙂\n' },
          {
            type: 'mention',
            mentionId: 'a-one',
            assetId: 'a',
            assetVersion: 1,
            label: '原图',
            entityName: '主角',
            mediaType: 'image',
          },
          { type: 'text', text: ' 与 ' },
          {
            type: 'mention',
            mentionId: 'a-two',
            assetId: 'a',
            assetVersion: 2,
            label: '新图',
            entityName: '新版本',
            mediaType: 'image',
          },
          { type: 'text', text: '\t，结尾。\n' },
        ],
      };
      const destination: AssetFlowNode = {
        ...target(),
        type: mediaType,
        data: {
          ...target().data,
          mediaType,
          promptDocument: document,
          prompt: renderPromptDocument(document),
          resourceRefs: [
            {
              id: createConnectedResourceReferenceId('old', 'a'),
              assetId: 'a',
              assetVersion: 1,
              mediaType: 'image',
              name: '主角',
            },
            {
              id: createConnectedResourceReferenceId('duplicate', 'a'),
              assetId: 'a',
              assetVersion: 1,
              mediaType: 'image',
              name: '主角',
            },
            {
              id: createConnectedResourceReferenceId('new', 'a'),
              assetId: 'a',
              assetVersion: 2,
              mediaType: 'image',
              name: '新版本',
            },
          ],
        },
      };
      const nodes = [
        source('old', 'a'),
        source('duplicate', 'a'),
        source('new', 'a', 2),
        destination,
        { ...target(), id: 'other' },
      ];
      const edges: FlowEdge[] = [
        ...['old', 'duplicate', 'new'].map((id) => ({
          id,
          source: id,
          target: destination.id,
          targetHandle: 'input:referenceImage',
        })),
        { id: 'other-target', source: 'old', target: 'other' },
        {
          id: 'original-image',
          source: 'old',
          target: destination.id,
          targetHandle: 'input:imageEdit',
        },
        { id: 'downstream', source: destination.id, target: 'other' },
      ];
      const before = structuredClone({ nodes, edges });
      const result = removeNodeResourceReference(nodes, edges, assets, destination.id, {
        assetId: 'a',
        assetVersion: 1,
      });
      expect(result.changed).toBe(true);
      expect(result.edges.map((edge) => edge.id)).toEqual([
        'new',
        'other-target',
        'original-image',
        'downstream',
      ]);
      expect(result.nodes).toHaveLength(nodes.length);
      expect(result.nodes.slice(0, 3)).toEqual(nodes.slice(0, 3));
      expect(result.nodes[0]).toBe(nodes[0]);
      expect(result.nodes[3].data.prompt).toBe(destination.data.prompt);
      expect(renderPromptDocument(result.nodes[3].data.promptDocument!)).toBe(
        destination.data.prompt,
      );
      expect(
        result.nodes[3].data.promptDocument!.blocks.filter((block) => block.type === 'mention'),
      ).toEqual([document.blocks[3]]);
      expect(result.nodes[3].data.resourceRefs).toEqual([destination.data.resourceRefs![2]]);
      expect(result.nodes[3].data.videoMode).toBe(destination.data.videoMode);
      expect(result.nodes[3].data.stale).toBe(true);
      expect(result.nodes[4].data.stale).toBe(true);
      expect({ nodes, edges }).toEqual(before);
    },
  );

  it('旧未冻结别名随连线一起移除；另一资源的引用与连线保留', () => {
    const graph = legacyAliasGraph();
    const result = removeNodeResourceReference(graph.nodes, graph.edges, assets, 'video', {
      assetId: 'a',
      assetVersion: 1,
    });
    expect(result.edges.map((edge) => edge.id)).toEqual(['edge-b']);
    expect(result.nodes[2].data.resourceRefs).toEqual([graph.nodes[2].data.resourceRefs![1]]);
    expect(result.nodes[2].data.prompt).toBe(graph.nodes[2].data.prompt);
    expect(
      collectConnectedPromptAssets('video', result.nodes, result.edges, assets).map(
        (input) => input.id,
      ),
    ).toEqual(['b']);
  });

  it('只有正文提及也可移除并保留多处别名文字；再次移除不产生变更', () => {
    const destination = target();
    destination.data.promptDocument = {
      version: 1,
      blocks: ['正面', '侧面'].map((name) => ({
        type: 'mention',
        mentionId: name,
        assetId: 'a',
        assetVersion: 1,
        label: '角色',
        mediaType: 'image',
        entityName: name,
      })),
    };
    const result = removeNodeResourceReference([destination], [], assets, 'video', {
      assetId: 'a',
      assetVersion: 1,
    });
    expect(result.changed).toBe(true);
    expect(result.nodes[0].data.promptDocument?.blocks).toEqual([
      { type: 'text', text: '正面侧面' },
    ]);
    expect(result.nodes[0].data.prompt).toBe('正面侧面');
    expect(result.edges).toEqual([]);
    expect(
      removeNodeResourceReference(result.nodes, result.edges, assets, 'video', {
        assetId: 'a',
        assetVersion: 1,
      }).changed,
    ).toBe(false);
  });

  it('未知版本仅移除未知版本来源，保留同资产的已知版本连接', () => {
    const unknown = source('unknown', 'a');
    unknown.data.resultAsset = undefined;
    unknown.data.assetId = 'a';
    const nodes = [unknown, source('known', 'a', 3), target()];
    const edges: FlowEdge[] = ['unknown', 'known'].map((id) => ({
      id,
      source: id,
      target: 'video',
    }));
    const result = removeNodeResourceReference(nodes, edges, assets, 'video', { assetId: 'a' });
    expect(result.edges.map((edge) => edge.id)).toEqual(['known']);
    expect(result.nodes[2].data.prompt).toBe(nodes[2].data.prompt);
  });

  it('来源已切换结果版本时按目标冻结绑定移除，不误删新版来源', () => {
    const destination = target();
    destination.data.resourceRefs = [
      {
        id: 'ordered:' + createConnectedResourceReferenceId('old', 'a'),
        assetId: 'a',
        assetVersion: 1,
        mediaType: 'image',
        name: '旧版',
      },
      {
        id: createConnectedResourceReferenceId('new', 'a'),
        assetId: 'a',
        assetVersion: 2,
        mediaType: 'image',
        name: '新版',
      },
    ];
    const nodes = [source('old', 'a', 5), source('new', 'a', 2), destination];
    const edges: FlowEdge[] = ['old', 'new'].map((id) => ({ id, source: id, target: 'video' }));
    const result = removeNodeResourceReference(nodes, edges, assets, 'video', {
      assetId: 'a',
      assetVersion: 1,
    });
    expect(result.edges.map((edge) => edge.id)).toEqual(['new']);
    expect(result.nodes[2].data.resourceRefs).toEqual([destination.data.resourceRefs[1]]);
  });

  it('拒绝会删改提示词文字的文档，原图保持不变', () => {
    const graph = legacyAliasGraph();
    const before = structuredClone(graph);
    expect(() =>
      removeNodeResourceReference(
        graph.nodes,
        graph.edges,
        assets,
        'video',
        { assetId: 'a', assetVersion: 1 },
        { version: 1, blocks: [{ type: 'text', text: '' }] },
      ),
    ).toThrow('当前文字未修改');
    expect(graph).toEqual(before);
  });
});

describe('addNodeResourceReference', () => {
  it.each(['text', 'image', 'audio', 'video'] as const)(
    '%s 生成节点支持图片、视频和音频资料，冻结版本并保留节点类型',
    (mediaType) => {
      const destination: AssetFlowNode = {
        ...target(),
        type: mediaType,
        data: { ...target().data, mediaType, videoMode: undefined },
      };
      for (const sourceType of ['image', 'audio', 'video'] as const) {
        const input = source('a');
        input.type = sourceType;
        input.data.mediaType = sourceType;
        const next = addNodeResourceReference(
          [input, destination],
          [],
          [],
          destination.id,
          input.id,
        );
        expect(next.nodes[1].data.mediaType).toBe(mediaType);
        expect(next.nodes[1].data.resourceRefs).toContainEqual(
          expect.objectContaining({
            attached: true,
            assetId: 'a',
            assetVersion: 1,
            mediaType: sourceType,
          }),
        );
        expect(next.edges).toHaveLength(1);
        expect(next.nodes[0]).toBe(input);
      }
    },
  );

  it.each(['text', 'image', 'audio', 'video'] as const)(
    '%s 素材节点只保存资料提及，不改原素材、不创建工作流输入边，重复添加幂等',
    (mediaType) => {
      const destination: AssetFlowNode = {
        ...target(),
        type: mediaType,
        data: {
          label: '素材节点',
          mediaType,
          mode: 'source',
          assetId: 'original',
          contentUrl: '/original',
          prompt: '原有说明',
        },
      };
      const next = addNodeResourceReference(
        [source('a'), destination],
        [],
        [],
        destination.id,
        'a',
      );
      expect(next.edges).toEqual([]);
      expect(next.nodes[1].data).toMatchObject({
        mode: 'source',
        assetId: 'original',
        contentUrl: '/original',
        mediaType,
      });
      expect(next.nodes[1].data.resourceRefs).toContainEqual(
        expect.objectContaining({ attached: true, assetId: 'a', assetVersion: 1 }),
      );
      expect(next.nodes[1].data.prompt).toBe('原有说明');
      expect(next.nodes[1].data.resourceRefs?.[0].id).toMatch(/^reference:/);
      expect(
        addNodeResourceReference(next.nodes, next.edges, [], destination.id, 'a').changed,
      ).toBe(false);
    },
  );

  it('图片修改节点保留冻结原图和编辑连线，额外资料只进入独立资料池', () => {
    const destination: AssetFlowNode = {
      ...target(),
      type: 'image',
      data: {
        label: '图片修改',
        mediaType: 'image',
        mode: 'generate',
        imageEditSource: { assetId: 'original', version: 1, sourceNodeId: 'parent' },
      },
    };
    const edges: FlowEdge[] = [
      {
        id: 'edit-source',
        source: 'parent',
        target: destination.id,
        sourceHandle: 'output:image',
        targetHandle: 'input:imageEdit',
      },
    ];
    const next = addNodeResourceReference(
      [source('parent', 'original'), source('a'), destination],
      edges,
      [],
      destination.id,
      'a',
    );
    expect(next.edges).toEqual(edges);
    expect(next.nodes[2].data.imageEditSource).toEqual(destination.data.imageEditSource);
    expect(next.nodes[2].data.resourceRefs).toContainEqual(
      expect.objectContaining({ attached: true, assetId: 'a', assetVersion: 1 }),
    );
  });

  it('连续点击原子添加引用和边，保留目标选择、原文和源节点', () => {
    const original = [source('a'), source('b'), target()];
    const first = addNodeResourceReference(original, [], assets, 'video', 'a');
    const second = addNodeResourceReference(first.nodes, first.edges, assets, 'video', 'b');
    expect(original[2].data.promptDocument).toBeUndefined();
    expect(second.nodes[0]).toBe(original[0]);
    expect(second.nodes[2].selected).toBe(true);
    expect(second.nodes[2].data.prompt).toBe('保留原有正文。');
    expect(second.nodes[2].data.promptDocument).toBeUndefined();
    expect(
      second.nodes[2].data.resourceRefs?.map((ref) => [ref.assetId, ref.assetVersion]),
    ).toEqual([
      ['a', 1],
      ['b', 1],
    ]);
    expect(second.edges.map((edge) => [edge.source, edge.target, edge.targetHandle])).toEqual([
      ['a', 'video', 'input:referenceImage'],
      ['b', 'video', 'input:referenceImage'],
    ]);
    expect(second.nodes[2].data.stale).toBe(true);
  });

  it('无资料池的旧正文引用排在既有连线前，新增资料只追加末尾', () => {
    const document: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '保持旧正文：' },
        {
          type: 'mention',
          mentionId: 'legacy-a',
          assetId: 'a',
          assetVersion: 7,
          mediaType: 'image',
          label: '角色甲',
        },
        { type: 'text', text: '。' },
      ],
    };
    const video = target();
    video.data.promptDocument = document;
    video.data.prompt = renderPromptDocument(document);
    const original = [source('b', 'b', 2), source('c', 'c', 3), video];
    const edge: FlowEdge = {
      id: 'existing-b',
      source: 'b',
      target: 'video',
      sourceHandle: 'output:image',
      targetHandle: 'input:referenceImage',
    };

    const next = addNodeResourceReference(original, [edge], assets, 'video', 'c');

    expect(next.nodes[2].data.resourceRefs?.map((ref) => [ref.assetId, ref.assetVersion])).toEqual([
      ['a', 7],
      ['b', 2],
      ['c', 3],
    ]);
    expect(next.nodes[2].data.resourceRefs?.[0]).toMatchObject({
      name: '角色甲',
      attached: true,
    });
    expect(next.nodes[2].data.resourceRefs?.[1]).not.toHaveProperty('attached');
    expect(next.nodes[2].data.resourceRefs?.[2]).toMatchObject({ attached: true });
    expect(next.nodes[2].data.promptDocument).toEqual(document);
    expect(next.nodes[2].data.prompt).toBe(video.data.prompt);
    expect(next.edges[0]).toEqual(edge);
    expect(next.edges.map((item) => item.source)).toEqual(['b', 'c']);
    expect(video.data.resourceRefs).toBeUndefined();
  });

  it('重复点击同一来源不重复追加正文、引用或边', () => {
    const first = addNodeResourceReference([source('a'), target()], [], assets, 'video', 'a');
    const second = addNodeResourceReference(first.nodes, first.edges, assets, 'video', 'a');
    expect(second.changed).toBe(false);
    expect(second.edges).toEqual(first.edges);
    expect(second.nodes).toEqual(first.nodes);
  });

  it('已有连线但尚无正文提及时只补引用，不重复连线', () => {
    const edge: FlowEdge = {
      id: 'existing',
      source: 'a',
      target: 'video',
      targetHandle: 'input:referenceImage',
    };
    const next = addNodeResourceReference([source('a'), target()], [edge], assets, 'video', 'a');
    expect(next.edges).toEqual([edge]);
    expect(next.nodes[1].data.resourceRefs?.filter((reference) => reference.attached)).toHaveLength(
      1,
    );
  });

  it('已有正文提及时只补来源边，不交换或复制正文', () => {
    const document: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '看这里：' },
        {
          type: 'mention',
          mentionId: 'm',
          assetId: 'a',
          assetVersion: 1,
          mediaType: 'image',
          label: '角色甲',
        },
        { type: 'text', text: '。' },
      ],
    };
    const video = target();
    video.data.promptDocument = document;
    const next = addNodeResourceReference([source('a'), video], [], assets, 'video', 'a');
    expect(next.nodes[1].data.promptDocument).toEqual(document);
    expect(next.edges).toHaveLength(1);
  });

  it('自引用、无结果、未知生成版本和循环都整次拒绝', () => {
    const video = target();
    expect(() => addNodeResourceReference([video], [], assets, 'video', 'video')).toThrow('自身');
    const missing = source('a');
    delete missing.data.resultAsset;
    expect(() => addNodeResourceReference([missing, video], [], assets, 'video', 'a')).toThrow(
      '尚无资源',
    );
    const unknown = source('a');
    delete unknown.data.resultAsset!.version;
    expect(() => addNodeResourceReference([unknown, video], [], assets, 'video', 'a')).toThrow(
      '版本未知',
    );
    expect(() =>
      addNodeResourceReference(
        [source('a'), video],
        [{ id: 'back', source: 'video', target: 'a' }],
        assets,
        'video',
        'a',
      ),
    ).toThrow('循环');
    expect(video.data.promptDocument).toBeUndefined();
  });

  it('文生视频追加参考资料保留用户模式，不删除原有连线', () => {
    const video = target();
    video.data.videoMode = 'text_to_video';
    const next = addNodeResourceReference([source('a'), video], [], assets, 'video', 'a');
    expect(next.nodes[1].data.videoMode).toBe('text_to_video');
    expect(next.edges).toHaveLength(1);
    expect(next.edges[0].targetHandle).toBe('input:referenceImage');
  });

  it('不为新参考资源静默删除或改变已有首尾帧角色', () => {
    const video = target();
    video.data.videoMode = 'first_last_frame';
    const edge: FlowEdge = {
      id: 'first',
      source: 'a',
      target: 'video',
      sourceHandle: 'output:image',
      targetHandle: 'input:firstFrame',
    };
    const result = addNodeResourceReference(
      [source('a'), source('b'), video],
      [edge],
      assets,
      'video',
      'b',
    );
    expect(result.edges[0]).toEqual(edge);
    expect(result.edges[1]).toMatchObject({ source: 'b', targetHandle: 'input:referenceImage' });
    expect(result.nodes[2].data.videoMode).toBe('first_last_frame');
    expect(result.nodes[2].data.resourceRefs).toEqual([
      expect.objectContaining({ assetId: 'a', assetVersion: 1 }),
      expect.objectContaining({ assetId: 'b', assetVersion: 1, attached: true }),
    ]);
    expect(result.nodes[2].data.resourceRefs?.[0].attached).toBeUndefined();
    expect(edge.targetHandle).toBe('input:firstFrame');
    expect(video.data.videoMode).toBe('first_last_frame');
  });
});

describe('旧引用与视频模式边界', () => {
  it('连续添加不把历史别名当排序；未列连线保留原顺序', () => {
    const video = target();
    video.data.resourceRefs = [
      { id: 'connected:b', assetId: 'b', assetVersion: 1, mediaType: 'image', name: '旧别名' },
    ];
    const edges: FlowEdge[] = ['a', 'b'].map((id) => ({
      id,
      source: id,
      target: 'video',
      sourceHandle: 'output:image',
      targetHandle: 'input:referenceImage',
    }));
    const next = addNodeResourceReference(
      [source('a'), source('b'), source('c'), video],
      edges,
      assets,
      'video',
      'c',
    );
    const refs = next.nodes[3].data.resourceRefs!;
    expect(refs.map((ref) => ref.assetId)).toEqual(['b', 'a', 'c']);
    expect(refs.some((ref) => ref.id.startsWith('ordered:'))).toBe(false);
    expect(refs.find((ref) => ref.assetId === 'b')?.name).toBe('旧别名');
  });

  it('添加新来源前保存编辑器可见的旧投影，不丢失原正文提及', () => {
    const graph = legacyAliasGraph();
    const original = structuredClone(graph);
    const next = addNodeResourceReference(
      [...graph.nodes, source('c')],
      graph.edges,
      assets,
      'video',
      'c',
    );
    const video = next.nodes[2];
    expect(video.data.prompt).toBe('将角色甲放在角色乙旁边。');
    expect(renderPromptDocument(video.data.promptDocument!)).toBe(video.data.prompt);
    expect(
      video.data.promptDocument?.blocks
        .filter((block) => block.type === 'mention')
        .map((block) => [block.assetId, block.assetVersion, block.entityName]),
    ).toEqual([
      ['a', 1, '角色甲'],
      ['b', 1, '角色乙'],
    ]);
    expect(graph).toEqual(original);
  });

  it('点击已连线的旧投影资源只写回结构化引用，不重复正文或错误地返回无变化', () => {
    const graph = legacyAliasGraph();
    const next = addNodeResourceReference(graph.nodes, graph.edges, assets, 'video', 'a');
    expect(next.changed).toBe(true);
    expect(next.nodes[2].data.prompt).toBe(graph.nodes[2].data.prompt);
    expect(
      next.nodes[2].data.promptDocument?.blocks.filter((block) => block.type === 'mention'),
    ).toHaveLength(2);
    expect(next.edges).toEqual(graph.edges);
    const repeated = addNodeResourceReference(next.nodes, next.edges, assets, 'video', 'a');
    expect(repeated.changed).toBe(false);
    expect(repeated.nodes).toEqual(next.nodes);
  });

  it.each(['firstFrame', 'lastFrame'] as const)(
    '点选已有 %s 保留首尾帧角色，不转成通用参考或重复连线',
    (role) => {
      const video = target();
      video.data.videoMode = 'first_last_frame';
      const nodes = [source('a'), source('b'), video];
      const edges: FlowEdge[] = [
        {
          id: 'first',
          source: 'a',
          target: 'video',
          sourceHandle: 'output:image',
          targetHandle: 'input:firstFrame',
        },
        {
          id: 'last',
          source: 'b',
          target: 'video',
          sourceHandle: 'output:image',
          targetHandle: 'input:lastFrame',
        },
      ];
      const before = structuredClone({ nodes, edges });
      const result = addNodeResourceReference(
        nodes,
        edges,
        assets,
        'video',
        role === 'firstFrame' ? 'a' : 'b',
      );
      expect(result.edges).toEqual(edges);
      expect(result.nodes[2].data.videoMode).toBe('first_last_frame');
      expect(result.nodes[2].data.resourceRefs).toHaveLength(2);
      expect(result.nodes[2].data.resourceRefs?.every((ref) => !ref.attached)).toBe(true);
      expect({ nodes, edges }).toEqual(before);
    },
  );

  it.each(['text_to_video', 'first_last_frame', 'omni_reference'] as const)(
    '%s 点选文字来源保存冻结资料，不更改模式或原有连线',
    (videoMode) => {
      const video = target();
      video.data.videoMode = videoMode;
      const text = source('text');
      text.type = 'text';
      text.data.mediaType = 'text';
      const nodes = [source('a'), source('b'), text, video];
      const edges: FlowEdge[] =
        videoMode === 'first_last_frame'
          ? [
              {
                id: 'first',
                source: 'a',
                target: 'video',
                sourceHandle: 'output:image',
                targetHandle: 'input:firstFrame',
              },
              {
                id: 'last',
                source: 'b',
                target: 'video',
                sourceHandle: 'output:image',
                targetHandle: 'input:lastFrame',
              },
            ]
          : [];
      const before = structuredClone({ nodes, edges });
      const result = addNodeResourceReference(nodes, edges, assets, 'video', 'text');
      expect(result.nodes[3].data.videoMode).toBe(videoMode);
      expect(result.nodes[3].data.resourceRefs).toContainEqual(
        expect.objectContaining({
          assetId: 'text',
          assetVersion: 1,
          mediaType: 'text',
          attached: true,
        }),
      );
      expect(result.edges.slice(0, edges.length)).toEqual(edges);
      expect(result.edges.at(-1)).toMatchObject({ source: 'text', targetHandle: 'input:prompt' });
      expect({ nodes, edges }).toEqual(before);
    },
  );
});

describe('reorderNodeResources', () => {
  it('交换编号只保存引用数组，正文及连线保持不变，重载仍有排序信息', () => {
    let graph = addNodeResourceReference(
      [source('a'), source('b'), target()],
      [],
      assets,
      'video',
      'a',
    );
    graph = addNodeResourceReference(graph.nodes, graph.edges, assets, 'video', 'b');
    const video = graph.nodes[2];
    const data = reorderNodeResources(video, graph.nodes, graph.edges, assets, [
      { assetId: 'b', assetVersion: 1 },
      { assetId: 'a', assetVersion: 1 },
    ]);
    expect(data.promptDocument).toEqual(video.data.promptDocument);
    expect(data.prompt).toBe(video.data.prompt);
    expect(
      JSON.parse(JSON.stringify(data)).resourceRefs.map((ref: { assetId: string }) => ref.assetId),
    ).toEqual(['b', 'a']);
    expect(graph.edges.map((edge) => edge.source)).toEqual(['a', 'b']);
  });

  it('显式排序标记全部引用，连续添加保留已排序项并将新项追加', () => {
    let graph = addNodeResourceReference(
      [source('a'), source('b'), source('c'), target()],
      [],
      assets,
      'video',
      'a',
    );
    graph = addNodeResourceReference(graph.nodes, graph.edges, assets, 'video', 'b');
    const order = [
      { assetId: 'b', assetVersion: 1 },
      { assetId: 'a', assetVersion: 1 },
    ];
    const data = reorderNodeResources(graph.nodes[3], graph.nodes, graph.edges, assets, order);
    expect(data.resourceRefs?.every((ref) => ref.id.startsWith('ordered:'))).toBe(true);
    graph.nodes = graph.nodes.map((node) => (node.id === 'video' ? { ...node, data } : node));
    const repeated = reorderNodeResources(graph.nodes[3], graph.nodes, graph.edges, assets, order);
    expect(repeated.resourceRefs).toEqual(data.resourceRefs);
    graph = addNodeResourceReference(graph.nodes, graph.edges, assets, 'video', 'c');
    const refs = graph.nodes[3].data.resourceRefs!;
    expect(refs.map((ref) => ref.assetId)).toEqual(['b', 'a', 'c']);
    expect(refs.slice(0, 2)).toEqual(data.resourceRefs);
    expect(refs[2].id.startsWith('ordered:')).toBe(false);
  });

  it('排序前恢复旧纯文本别名投影并冻结引用，正文及连线不变', () => {
    const graph = legacyAliasGraph();
    const before = structuredClone(graph);
    const video = graph.nodes[2];
    const data = reorderNodeResources(video, graph.nodes, graph.edges, assets, [
      { assetId: 'b', assetVersion: 1 },
      { assetId: 'a', assetVersion: 1 },
    ]);
    expect(data.prompt).toBe(video.data.prompt);
    expect(renderPromptDocument(data.promptDocument!)).toBe(video.data.prompt);
    expect(
      data.promptDocument?.blocks
        .filter((block) => block.type === 'mention')
        .map((block) => [block.assetId, block.assetVersion, block.entityName]),
    ).toEqual([
      ['a', 1, '角色甲'],
      ['b', 1, '角色乙'],
    ]);
    expect(data.resourceRefs?.map((ref) => [ref.assetId, ref.assetVersion])).toEqual([
      ['b', 1],
      ['a', 1],
    ]);
    expect(data.resourceRefs?.every((ref) => ref.id.startsWith('ordered:'))).toBe(true);
    expect(graph).toEqual(before);
  });

  it('已冻结别名不复活用户解绑后的普通文字', () => {
    const graph = legacyAliasGraph();
    const video = graph.nodes[2];
    video.data.resourceRefs = video.data.resourceRefs?.map((ref) => ({ ...ref, assetVersion: 1 }));
    const data = reorderNodeResources(video, graph.nodes, graph.edges, assets, [
      { assetId: 'b', assetVersion: 1 },
      { assetId: 'a', assetVersion: 1 },
    ]);
    expect(data.prompt).toBe(video.data.prompt);
    expect(data.promptDocument?.blocks.some((block) => block.type === 'mention')).not.toBe(true);
  });

  it.each(['add', 'reorder'] as const)('旧投影有同名歧义时 %s 原子拒绝', (operation) => {
    const graph = legacyAliasGraph();
    graph.nodes[2].data.resourceRefs![1].name = '角色甲';
    const before = structuredClone(graph);
    expect(() =>
      operation === 'add'
        ? addNodeResourceReference([...graph.nodes, source('c')], graph.edges, assets, 'video', 'c')
        : reorderNodeResources(graph.nodes[2], graph.nodes, graph.edges, assets, [
            { assetId: 'b', assetVersion: 1 },
            { assetId: 'a', assetVersion: 1 },
          ]),
    ).toThrow('多个资源或版本');
    expect(graph).toEqual(before);
  });

  it('同资产不同版本排序后，连线预览与引用别名仍匹配各自版本', () => {
    let graph = addNodeResourceReference(
      [source('a', 'shared', 1), source('b', 'shared', 2), target()],
      [],
      assets,
      'video',
      'a',
    );
    graph = addNodeResourceReference(graph.nodes, graph.edges, assets, 'video', 'b');
    const video = graph.nodes[2];
    const data = reorderNodeResources(video, graph.nodes, graph.edges, assets, [
      { assetId: 'shared', assetVersion: 2 },
      { assetId: 'shared', assetVersion: 1 },
    ]);
    const connected = collectConnectedPromptAssets(
      'video',
      graph.nodes.map((node) => (node.id === 'video' ? { ...node, data } : node)),
      graph.edges,
      assets,
    );
    expect(connected.map((asset) => asset.assetVersion)).toEqual([1, 2]);
    expect(data.resourceRefs?.map((ref) => ref.assetVersion)).toEqual([2, 1]);
  });

  it('缺项、重复和旧身份的排序回调被拒绝，不丢失引用', () => {
    const graph = addNodeResourceReference([source('a'), target()], [], assets, 'video', 'a');
    for (const order of [
      [],
      [{ assetId: 'a', assetVersion: 9 }],
      [
        { assetId: 'a', assetVersion: 1 },
        { assetId: 'a', assetVersion: 1 },
      ],
    ]) {
      expect(() =>
        reorderNodeResources(graph.nodes[1], graph.nodes, graph.edges, assets, order),
      ).toThrow('已变化');
    }
  });
});

describe('来源绑定与显式排序共存', () => {
  it('来源更新 v3 后排序保留 v1，再点选不得写入同来源的冲突绑定', () => {
    const graph = addNodeResourceReference([source('a'), target()], [], assets, 'video', 'a');
    graph.nodes[0] = source('a', 'a', 3);
    const before = structuredClone(graph);
    const data = reorderNodeResources(graph.nodes[1], graph.nodes, graph.edges, assets, [
      { assetId: 'a', assetVersion: 1 },
    ]);
    expect(data.resourceRefs).toEqual([
      {
        id: 'ordered:' + createConnectedResourceReferenceId('a', 'a'),
        assetId: 'a',
        assetVersion: 1,
        mediaType: 'image',
        name: '参考图',
        attached: true,
      },
    ]);
    expect(data.promptDocument).toEqual(graph.nodes[1].data.promptDocument);
    expect(() => addNodeResourceReference(graph.nodes, graph.edges, assets, 'video', 'a')).toThrow(
      '已绑定其他冻结版本',
    );
    expect(graph).toEqual(before);
  });

  it('首次点选即绑定来源，含分隔字符的 ID 使用统一编码', () => {
    const graph = addNodeResourceReference(
      [source('节点:a/b', 'asset:一', 2), target()],
      [],
      assets,
      'video',
      '节点:a/b',
    );
    expect(graph.nodes[1].data.resourceRefs).toEqual([
      {
        id: createConnectedResourceReferenceId('节点:a/b', 'asset:一'),
        assetId: 'asset:一',
        assetVersion: 2,
        mediaType: 'image',
        name: '参考图',
        attached: true,
      },
    ]);
  });

  it.each([false, true])(
    '旧引用迁移保留 ordered: 与冻结版本，正文是否已有 mention：%s',
    (hasMentions) => {
      const video = target();
      video.data.resourceRefs = [
        {
          id: 'ordered:reference:old-b',
          assetId: 'shared',
          assetVersion: 2,
          mediaType: 'image',
          name: '角色乙',
        },
        {
          id: 'ordered:connected:shared:1',
          assetId: 'shared',
          assetVersion: 1,
          mediaType: 'image',
          name: '角色甲',
        },
      ];
      if (hasMentions) {
        video.data.promptDocument = {
          version: 1,
          blocks: [
            { type: 'text', text: '将' },
            {
              type: 'mention',
              mentionId: 'old-a',
              assetId: 'shared',
              assetVersion: 1,
              mediaType: 'image',
              label: '甲',
              entityName: '角色甲',
            },
            { type: 'text', text: '放在' },
            {
              type: 'mention',
              mentionId: 'old-b',
              assetId: 'shared',
              assetVersion: 2,
              mediaType: 'image',
              label: '乙',
              entityName: '角色乙',
            },
            { type: 'text', text: '旁边。' },
          ],
        };
        video.data.prompt = renderPromptDocument(video.data.promptDocument);
      }
      const nodes = [source('a', 'shared', 1), source('b', 'shared', 2), video, source('c')];
      const edges: FlowEdge[] = ['a', 'b'].map((id) => ({
        id,
        source: id,
        target: 'video',
        sourceHandle: 'output:image',
        targetHandle: 'input:referenceImage',
      }));
      const graph = addNodeResourceReference(nodes, edges, assets, 'video', 'c');
      expect(graph.nodes[2].data.resourceRefs?.map((ref) => ref.id)).toEqual([
        'ordered:' + createConnectedResourceReferenceId('b', 'shared'),
        'ordered:' + createConnectedResourceReferenceId('a', 'shared'),
        createConnectedResourceReferenceId('c', 'c'),
      ]);
      const updatedNodes = graph.nodes.map((node) =>
        node.id === 'a' || node.id === 'b'
          ? {
              ...node,
              data: {
                ...node.data,
                resultAsset: { assetId: 'shared', version: node.id === 'a' ? 2 : undefined },
              },
            }
          : node,
      );
      expect(
        collectConnectedPromptAssets('video', updatedNodes, graph.edges, assets).map((item) => [
          item.sourceNodeId,
          item.assetVersion,
          item.referenceName,
        ]),
      ).toEqual([
        ['a', 1, '角色甲'],
        ['b', 2, '角色乙'],
        ['c', 1, '参考图'],
      ]);
      const reordered = reorderNodeResources(updatedNodes[2], updatedNodes, graph.edges, assets, [
        { assetId: 'c', assetVersion: 1 },
        { assetId: 'shared', assetVersion: 1 },
        { assetId: 'shared', assetVersion: 2 },
      ]);
      expect(reordered.resourceRefs?.map((ref) => [ref.id, ref.assetVersion])).toEqual([
        ['ordered:' + createConnectedResourceReferenceId('c', 'c'), 1],
        ['ordered:' + createConnectedResourceReferenceId('a', 'shared'), 1],
        ['ordered:' + createConnectedResourceReferenceId('b', 'shared'), 2],
      ]);
      expect(reordered.promptDocument).toEqual(graph.nodes[2].data.promptDocument);
      expect(reordered.prompt).toBe(graph.nodes[2].data.prompt);
    },
  );

  it('旧纯文本投影冻结时保留排序标记，不依赖旧引用未冻结的版本身份', () => {
    const graph = legacyAliasGraph();
    graph.nodes[2].data.resourceRefs = graph.nodes[2].data.resourceRefs!.reverse().map((ref) => ({
      ...ref,
      id: 'ordered:' + ref.id,
    }));
    const next = addNodeResourceReference(
      [...graph.nodes, source('c')],
      graph.edges,
      assets,
      'video',
      'c',
    );
    expect(next.nodes[2].data.resourceRefs?.map((ref) => [ref.id, ref.assetVersion])).toEqual([
      ['ordered:' + createConnectedResourceReferenceId('b', 'b'), 1],
      ['ordered:' + createConnectedResourceReferenceId('a', 'a'), 1],
      [createConnectedResourceReferenceId('c', 'c'), 1],
    ]);
  });

  it('已有独立 mention 新接来源连线时迁移 ID，但不追加正文或丢排序标记', () => {
    const video = target();
    video.data.promptDocument = {
      version: 1,
      blocks: [
        {
          type: 'mention',
          mentionId: 'existing',
          assetId: 'a',
          assetVersion: 1,
          mediaType: 'image',
          label: '角色甲',
        },
      ],
    };
    video.data.resourceRefs = [
      {
        id: 'ordered:reference:existing',
        assetId: 'a',
        assetVersion: 1,
        mediaType: 'image',
        name: '角色甲',
      },
    ];
    const next = addNodeResourceReference([source('a'), video], [], assets, 'video', 'a');
    expect(next.nodes[1].data.resourceRefs?.[0].id).toBe(
      'ordered:' + createConnectedResourceReferenceId('a', 'a'),
    );
    expect(next.nodes[1].data.promptDocument).toEqual(video.data.promptDocument);
    expect(next.edges).toHaveLength(1);
  });

  it('点击已有 mention 与连线的旧 ID 时保存来源迁移，再次点击不重复写入', () => {
    const first = addNodeResourceReference([source('a'), target()], [], assets, 'video', 'a');
    first.nodes[1].data.resourceRefs![0].id = 'ordered:reference:legacy';
    const next = addNodeResourceReference(first.nodes, first.edges, assets, 'video', 'a');
    expect(next.changed).toBe(true);
    expect(next.nodes[1].data.resourceRefs?.[0].id).toBe(
      'ordered:' + createConnectedResourceReferenceId('a', 'a'),
    );
    expect(next.nodes[1].data.promptDocument).toEqual(first.nodes[1].data.promptDocument);
    expect(next.edges).toEqual(first.edges);
    expect(addNodeResourceReference(next.nodes, next.edges, assets, 'video', 'a').changed).toBe(
      false,
    );
  });
});

describe('参考操作不覆盖节点回显', () => {
  it('添加和排序保留目标节点的运行结果与耗时展示字段', () => {
    const video = target();
    video.data.resultAsset = { assetId: 'old-video', version: 3 };
    video.data.runStatus = 'succeeded';
    video.data.runProgress = 100;
    const graph = addNodeResourceReference([source('a'), video], [], assets, 'video', 'a');
    expect(graph.nodes[1].data.resultAsset).toEqual(video.data.resultAsset);
    expect(graph.nodes[1].data.runStatus).toBe('succeeded');
    const data = reorderNodeResources(graph.nodes[1], graph.nodes, graph.edges, assets, [
      { assetId: 'a', assetVersion: 1 },
    ]);
    expect(data.resultAsset).toEqual(video.data.resultAsset);
    expect(data.runProgress).toBe(100);
  });

  it('手动替换的素材优先于旧生成结果，后续排序仍使用手动版本', () => {
    const image = source('a', 'old-image', 2);
    image.data.manualOutput = true;
    image.data.assetId = 'manual-image';
    image.data.contentUrl = '/v1/assets/manual-image/versions/3/content';
    const graph = addNodeResourceReference([image, target()], [], assets, 'video', 'a');
    expect(graph.nodes[1].data.resourceRefs?.map((ref) => [ref.assetId, ref.assetVersion])).toEqual(
      [['manual-image', 3]],
    );
    const data = reorderNodeResources(graph.nodes[1], graph.nodes, graph.edges, assets, [
      { assetId: 'manual-image', assetVersion: 3 },
    ]);
    expect(data.resourceRefs).toHaveLength(1);
  });
});

describe('disconnectCanvasEdges', () => {
  it('仅移除指定连线；清除版本绑定并保留原文及独立手动上传引用', () => {
    const destination = target();
    const document: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '开头 ' },
        {
          type: 'mention',
          mentionId: 'a-one',
          assetId: 'a',
          assetVersion: 1,
          label: '原图',
          entityName: '主角',
          mediaType: 'image',
        },
        { type: 'text', text: ' 与 ' },
        {
          type: 'mention',
          mentionId: 'a-two',
          assetId: 'a',
          assetVersion: 2,
          label: '新图',
          entityName: '新版',
          mediaType: 'image',
        },
        { type: 'text', text: '；' },
        {
          type: 'mention',
          mentionId: 'b-one',
          assetId: 'b',
          assetVersion: 1,
          label: '角色乙',
          mediaType: 'image',
        },
        { type: 'text', text: '。' },
      ],
    };
    destination.data.promptDocument = document;
    destination.data.prompt = renderPromptDocument(document);
    destination.data.resourceRefs = [
      {
        id: `ordered:${createConnectedResourceReferenceId('a-one', 'a')}`,
        assetId: 'a',
        assetVersion: 1,
        mediaType: 'image',
        name: '主角',
      },
      {
        id: 'connected:a:1',
        assetId: 'a',
        assetVersion: 1,
        mediaType: 'image',
        name: '主角',
      },
      {
        id: createConnectedResourceReferenceId('a-two', 'a'),
        assetId: 'a',
        assetVersion: 2,
        mediaType: 'image',
        name: '新版',
      },
      {
        id: 'reference:manual-upload',
        assetId: 'manual-upload',
        assetVersion: 7,
        mediaType: 'image',
        name: '独立上传',
        attached: true,
      },
    ];
    const nodes = [source('a-one', 'a', 1), source('a-two', 'a', 2), destination];
    const edges: FlowEdge[] = [
      { id: 'edge-a1', source: 'a-one', target: 'video' },
      { id: 'edge-a2', source: 'a-two', target: 'video' },
      { id: 'ordinary', source: 'a-two', target: 'video', targetHandle: 'input:prompt' },
    ];
    const before = structuredClone({ nodes, edges });
    const originalPrompt = destination.data.prompt;

    const result = disconnectCanvasEdges(nodes, edges, assets, new Set(['edge-a1']));

    expect(result.changed).toBe(true);
    expect(result.edges.map((edge) => edge.id)).toEqual(['edge-a2', 'ordinary']);
    expect(result.nodes[2].data.resourceRefs).toEqual([
      destination.data.resourceRefs![2],
      destination.data.resourceRefs![3],
    ]);
    expect(result.nodes[2].data.prompt).toBe(originalPrompt);
    expect(result.nodes[2].data.promptDocument?.blocks).toEqual([
      { type: 'text', text: '开头 主角 与 ' },
      document.blocks[3],
      document.blocks[4],
      document.blocks[5],
      document.blocks[6],
    ]);
    expect(result.nodes[2].data.stale).toBe(true);
    expect(result.nodes[0]).toBe(nodes[0]);
    expect({ nodes, edges }).toEqual(before);
  });

  it('保留同版本的其他有效来源；资源绑定随来源重绑，最后一条断开才清除提及', () => {
    const destination = target();
    const document: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '使用 ' },
        {
          type: 'mention',
          mentionId: 'a-one',
          assetId: 'a',
          assetVersion: 1,
          label: '原图',
          entityName: '主角',
          mediaType: 'image',
        },
        { type: 'text', text: '。' },
      ],
    };
    destination.data.promptDocument = document;
    destination.data.prompt = renderPromptDocument(document);
    destination.data.resourceRefs = [
      {
        id: `ordered:${createConnectedResourceReferenceId('first', 'a')}`,
        assetId: 'a',
        assetVersion: 1,
        mediaType: 'image',
        name: '主角',
      },
    ];
    const nodes = [source('first', 'a'), source('second', 'a'), destination];
    const edges: FlowEdge[] = [
      { id: 'edge-first', source: 'first', target: 'video' },
      { id: 'edge-second', source: 'second', target: 'video' },
    ];

    const first = disconnectCanvasEdges(nodes, edges, assets, new Set(['edge-first']));
    expect(first.edges.map((edge) => edge.id)).toEqual(['edge-second']);
    expect(first.nodes[2].data.resourceRefs?.[0].id).toBe(
      `ordered:${createConnectedResourceReferenceId('second', 'a')}`,
    );
    expect(first.nodes[2].data.promptDocument).toEqual(document);

    const last = disconnectCanvasEdges(first.nodes, first.edges, assets, new Set(['edge-second']));
    expect(last.edges).toEqual([]);
    expect(last.nodes[2].data.resourceRefs).toEqual([]);
    expect(last.nodes[2].data.promptDocument?.blocks).toEqual([
      { type: 'text', text: '使用 主角。' },
    ]);
    expect(last.nodes[2].data.prompt).toBe('使用 主角。');
  });

  it('同一来源的另一个角色连线仍在时保留排序与别名引用', () => {
    const destination = target();
    const reference = {
      id: `ordered:${createConnectedResourceReferenceId('shared', 'a')}`,
      assetId: 'a',
      assetVersion: 1,
      mediaType: 'image' as const,
      name: '主角',
    };
    destination.data.resourceRefs = [reference];
    const nodes = [source('shared', 'a'), destination];
    const edges: FlowEdge[] = [
      {
        id: 'reference-role',
        source: 'shared',
        target: 'video',
        targetHandle: 'input:referenceImage',
      },
      {
        id: 'first-frame-role',
        source: 'shared',
        target: 'video',
        targetHandle: 'input:firstFrame',
      },
    ];

    const result = disconnectCanvasEdges(nodes, edges, assets, new Set(['reference-role']));

    expect(result.edges.map((edge) => edge.id)).toEqual(['first-frame-role']);
    expect(result.nodes[1].data.resourceRefs).toEqual([reference]);
  });

  it('批量断开按原边顺序过滤，保留其他目标、其他版本及无关手动引用', () => {
    const destination = target();
    const other = { ...target(), id: 'other' };
    destination.data.resourceRefs = [
      {
        id: createConnectedResourceReferenceId('a', 'a'),
        assetId: 'a',
        assetVersion: 1,
        mediaType: 'image',
        name: '甲',
      },
      {
        id: createConnectedResourceReferenceId('b', 'b'),
        assetId: 'b',
        assetVersion: 1,
        mediaType: 'image',
        name: '乙',
      },
      {
        id: createConnectedResourceReferenceId('a-new', 'a'),
        assetId: 'a',
        assetVersion: 2,
        mediaType: 'image',
        name: '甲新版',
      },
      {
        id: 'reference:manual',
        assetId: 'manual',
        assetVersion: 7,
        mediaType: 'image',
        name: '手动引用',
        attached: true,
      },
    ];
    const nodes = [source('a', 'a'), source('b', 'b'), source('a-new', 'a', 2), destination, other];
    const edges: FlowEdge[] = [
      { id: 'a-edge', source: 'a', target: 'video' },
      { id: 'b-edge', source: 'b', target: 'video' },
      { id: 'a2-edge', source: 'a-new', target: 'video' },
      { id: 'other-edge', source: 'a', target: 'other' },
    ];

    const result = disconnectCanvasEdges(
      nodes,
      edges,
      assets,
      new Set(['b-edge', 'a-edge', 'other-edge']),
    );

    expect(result.edges.map((edge) => edge.id)).toEqual(['a2-edge']);
    expect(result.nodes[3].data.resourceRefs).toEqual([
      destination.data.resourceRefs![2],
      destination.data.resourceRefs![3],
    ]);
    expect(result.nodes[3].data.stale).toBe(true);
    expect(result.nodes[4].data.stale).toBe(true);
    expect(result.nodes[0]).toBe(nodes[0]);
  });

  it('普通无引用连线可断开；无效 ID 不产生变更', () => {
    const nodes = [source('a'), target()];
    const edges: FlowEdge[] = [{ id: 'ordinary', source: 'a', target: 'video' }];

    const noMatch = disconnectCanvasEdges(nodes, edges, assets, new Set(['missing']));
    expect(noMatch.changed).toBe(false);
    expect(noMatch.nodes).toEqual(nodes);
    expect(noMatch.edges).toEqual(edges);

    const result = disconnectCanvasEdges(nodes, edges, assets, new Set(['missing', 'ordinary']));
    expect(result.changed).toBe(true);
    expect(result.edges).toEqual([]);
    expect(result.nodes[1].data.resourceRefs).toBeUndefined();
    expect(result.nodes[1].data.prompt).toBe(nodes[1].data.prompt);
  });

  it('来源版本未知时只移除明确指定边，不猜版本清理引用', () => {
    const unknown = source('unknown', 'a');
    unknown.data.resultAsset = undefined;
    unknown.data.assetId = 'a';
    const destination = target();
    destination.data.resourceRefs = [
      {
        id: createConnectedResourceReferenceId('different-source', 'a'),
        assetId: 'a',
        assetVersion: 1,
        mediaType: 'image',
        name: '历史引用',
      },
    ];
    const nodes = [unknown, destination];
    const edges: FlowEdge[] = [{ id: 'unknown-edge', source: 'unknown', target: 'video' }];

    const result = disconnectCanvasEdges(nodes, edges, assets, new Set(['unknown-edge']));

    expect(result.edges).toEqual([]);
    expect(result.nodes[1].data.resourceRefs).toEqual(destination.data.resourceRefs);
  });

  it('通过加号添加的来源节点在断开连线后同步清理 resourceRefs、正文提及并保留独立上传引用', () => {
    const src = source('src-a', 'a', 1);
    const imgTarget: AssetFlowNode = {
      id: 'img-target',
      type: 'image',
      position: { x: 240, y: 0 },
      data: {
        label: '目标图',
        mediaType: 'image',
        mode: 'generate',
        promptDocument: {
          version: 1,
          blocks: [
            { type: 'text', text: '把 ' },
            {
              type: 'mention',
              mentionId: 'm-a',
              assetId: 'a',
              assetVersion: 1,
              label: '参考图',
              entityName: '参考图',
              mediaType: 'image',
            },
            { type: 'text', text: ' 放在前景，保持 ' },
            {
              type: 'mention',
              mentionId: 'm-manual',
              assetId: 'manual',
              assetVersion: 2,
              label: '手动背景',
              mediaType: 'image',
            },
            { type: 'text', text: '。' },
          ],
        },
        prompt: '把 参考图 放在前景，保持 手动背景。',
        resourceRefs: [
          {
            id: 'reference:manual',
            assetId: 'manual',
            assetVersion: 2,
            mediaType: 'image',
            name: '手动背景',
            attached: true,
          },
        ],
      },
    };
    const added = addNodeResourceReference([src, imgTarget], [], assets, 'img-target', 'src-a');
    expect(added.changed).toBe(true);
    expect(added.edges).toHaveLength(1);
    expect(added.nodes[1].data.resourceRefs).toEqual([
      imgTarget.data.resourceRefs![0],
      expect.objectContaining({
        id: createConnectedResourceReferenceId('src-a', 'a'),
        assetId: 'a',
        assetVersion: 1,
        attached: true,
      }),
    ]);

    const disconnected = disconnectCanvasEdges(
      added.nodes,
      added.edges,
      assets,
      new Set([added.edges[0].id]),
    );
    expect(disconnected.changed).toBe(true);
    expect(disconnected.edges).toEqual([]);
    expect(disconnected.nodes[1].data.resourceRefs).toEqual([imgTarget.data.resourceRefs![0]]);
    expect(disconnected.nodes[1].data.prompt).toBe('把 参考图 放在前景，保持 手动背景。');
    expect(disconnected.nodes[1].data.promptDocument?.blocks).toEqual([
      { type: 'text', text: '把 参考图 放在前景，保持 ' },
      {
        type: 'mention',
        mentionId: 'm-manual',
        assetId: 'manual',
        assetVersion: 2,
        label: '手动背景',
        mediaType: 'image',
      },
      { type: 'text', text: '。' },
    ]);
    expect(disconnected.nodes[1].data.stale).toBe(true);
  });

  it('停用的来源节点断开连线时仍清理来源绑定与提及，且另一停用同版本来源不阻止清理', () => {
    const disabledRemoved: AssetFlowNode = {
      ...source('disabled-removed', 'a', 1),
      data: { ...source('disabled-removed', 'a', 1).data, enabled: false },
    };
    const disabledRemaining: AssetFlowNode = {
      ...source('disabled-remaining', 'a', 1),
      data: { ...source('disabled-remaining', 'a', 1).data, enabled: false },
    };
    const imgTarget: AssetFlowNode = {
      id: 'img-target',
      type: 'image',
      position: { x: 240, y: 0 },
      data: {
        label: '目标图',
        mediaType: 'image',
        mode: 'generate',
        promptDocument: {
          version: 1,
          blocks: [
            { type: 'text', text: '使用 ' },
            {
              type: 'mention',
              mentionId: 'm-a',
              assetId: 'a',
              assetVersion: 1,
              label: '参考图',
              mediaType: 'image',
            },
            { type: 'text', text: '。' },
          ],
        },
        prompt: '使用 参考图。',
        resourceRefs: [
          {
            id: createConnectedResourceReferenceId('disabled-removed', 'a'),
            assetId: 'a',
            assetVersion: 1,
            mediaType: 'image',
            name: '参考图',
            attached: true,
          },
        ],
      },
    };
    const edges: FlowEdge[] = [
      { id: 'edge-removed', source: 'disabled-removed', target: 'img-target' },
      { id: 'edge-remaining', source: 'disabled-remaining', target: 'img-target' },
    ];

    const result = disconnectCanvasEdges(
      [disabledRemoved, disabledRemaining, imgTarget],
      edges,
      assets,
      new Set(['edge-removed']),
    );
    expect(result.changed).toBe(true);
    expect(result.edges.map((edge) => edge.id)).toEqual(['edge-remaining']);
    expect(result.nodes[2].data.resourceRefs).toEqual([]);
    expect(result.nodes[2].data.prompt).toBe('使用 参考图。');
    expect(result.nodes[2].data.promptDocument?.blocks).toEqual([
      { type: 'text', text: '使用 参考图。' },
    ]);
  });

  it('历史未标记 attached 的 reference 引用在最后一条同版本连线断开时一并清除，独立 attached 保留', () => {
    const src = source('src-a', 'a', 1);
    const imgTarget: AssetFlowNode = {
      id: 'img-target',
      type: 'image',
      position: { x: 240, y: 0 },
      data: {
        label: '目标图',
        mediaType: 'image',
        mode: 'generate',
        promptDocument: {
          version: 1,
          blocks: [
            {
              type: 'mention',
              mentionId: 'legacy-m',
              assetId: 'a',
              assetVersion: 1,
              label: '旧连线图',
              mediaType: 'image',
            },
            { type: 'text', text: ' 与 ' },
            {
              type: 'mention',
              mentionId: 'm-manual',
              assetId: 'a',
              assetVersion: 1,
              label: '独立上传图',
              mediaType: 'image',
            },
          ],
        },
        prompt: '旧连线图 与 独立上传图',
        resourceRefs: [
          {
            id: 'reference:legacy-m',
            assetId: 'a',
            assetVersion: 1,
            mediaType: 'image',
            name: '旧连线图',
          },
          {
            id: 'reference:manual',
            assetId: 'b',
            assetVersion: 2,
            mediaType: 'image',
            name: '独立上传',
            attached: true,
          },
        ],
      },
    };
    const edges: FlowEdge[] = [{ id: 'edge-a', source: 'src-a', target: 'img-target' }];

    const result = disconnectCanvasEdges([src, imgTarget], edges, assets, new Set(['edge-a']));
    expect(result.changed).toBe(true);
    expect(result.nodes[1].data.resourceRefs).toEqual([imgTarget.data.resourceRefs![1]]);
    expect(result.nodes[1].data.promptDocument?.blocks).toEqual([
      { type: 'text', text: '旧连线图 与 独立上传图' },
    ]);
  });
});
