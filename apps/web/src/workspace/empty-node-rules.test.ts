import { describe, expect, it } from 'vitest';

import {
  classifyEmptyPromptNode,
  classifyEmptyPromptNodeForManualDelete,
  collectEmptyNodeCandidates,
  emptyNodeRetentionLabels,
  findBlockingEmptyUpstreamNodes,
  formatBlockingEmptyUpstreamMessage,
  hasPromptContent,
  hasRetainedResult,
  isActiveRunStatus,
  type EmptyNodeCandidateInput,
  type EmptyNodeRetentionReason,
  type UpstreamEmptyNodeInput,
} from './empty-node-rules';

/** 构造提示词节点，默认是新建后未输入任何内容的空模板。 */
function node(
  id: string,
  data: Partial<EmptyNodeCandidateInput['data']> = {},
): EmptyNodeCandidateInput {
  return {
    id,
    data: { mediaType: 'image', mode: 'generate', ...data },
  };
}

/** 结构化提示词文档，用于覆盖只看旧 prompt 字段会漏判的情况。 */
function promptDocument(blocks: Array<Record<string, unknown>>) {
  return { version: 1, blocks };
}

describe('classifyEmptyPromptNode', () => {
  it('新建节点、未输入文字、未绑定资源、无任务时是候选', () => {
    expect(classifyEmptyPromptNode(node('a'))).toEqual({
      isEmpty: true,
      removable: true,
      candidate: true,
    });
  });

  it('提示词为空或仅空白且没有其他内容时是候选', () => {
    expect(classifyEmptyPromptNode(node('a', { prompt: '' })).isEmpty).toBe(true);
    expect(classifyEmptyPromptNode(node('a', { prompt: '   \n\t ' })).isEmpty).toBe(true);
    expect(
      classifyEmptyPromptNode(
        node('a', { promptDocument: promptDocument([{ type: 'text', text: '  ' }]) }),
      ).isEmpty,
    ).toBe(true);
  });

  it('提示词已填写即使从未生成过也保留', () => {
    expect(classifyEmptyPromptNode(node('a', { prompt: '月白布衫' }))).toEqual({
      isEmpty: false,
      category: 'has-prompt',
    });
  });

  it('promptDocument 含有效文本或资源提及时保留，不能只看旧 prompt 字段', () => {
    expect(
      classifyEmptyPromptNode(
        node('a', { promptDocument: promptDocument([{ type: 'text', text: '一段真实内容' }]) }),
      ),
    ).toEqual({ isEmpty: false, category: 'has-prompt' });
    expect(
      classifyEmptyPromptNode(
        node('a', {
          promptDocument: promptDocument([
            { type: 'mention', mentionId: 'm1', assetId: 'asset-1' },
          ]),
        }),
      ),
    ).toEqual({ isEmpty: false, category: 'has-prompt' });
    expect(hasPromptContent(node('a', { prompt: '  ' }))).toBe(false);
  });

  it('有 assetId 但 URL 缺失或预览失败时保留，不把加载失败当空节点', () => {
    expect(classifyEmptyPromptNode(node('a', { assetId: 'asset-1' }))).toEqual({
      isEmpty: false,
      category: 'has-asset',
    });
    expect(classifyEmptyPromptNode(node('a', { assetId: 'asset-1', contentUrl: '' })).isEmpty).toBe(
      false,
    );
    expect(
      classifyEmptyPromptNode(node('a', { assetId: 'asset-1', contentUrl: 'https://x/y.png' }))
        .isEmpty,
    ).toBe(false);
  });

  it('有当前展示或历史归档结果、手动输出时保留，展示解绑不等于删除内容', () => {
    expect(classifyEmptyPromptNode(node('a', { manualOutput: true }))).toEqual({
      isEmpty: false,
      category: 'has-retained-output',
    });
    expect(classifyEmptyPromptNode(node('a', { manualOutputRunId: 'run-1' })).isEmpty).toBe(false);
    expect(classifyEmptyPromptNode(node('a'), { hasRetainedOutput: true })).toEqual({
      isEmpty: false,
      category: 'has-retained-output',
    });
    expect(hasRetainedResult({ asset: { assetId: 'asset-1' } } as never)).toBe(true);
    expect(hasRetainedResult({} as never)).toBe(false);
    expect(hasRetainedResult(undefined)).toBe(false);
  });

  it('只有参考资源、图生图来源或有效上游输入时保留', () => {
    expect(
      classifyEmptyPromptNode(node('a', { resourceRefs: [{ id: 'r1', assetId: 'asset-1' }] })),
    ).toEqual({ isEmpty: false, category: 'has-resource-input' });
    expect(
      classifyEmptyPromptNode(
        node('a', { imageEditSource: { sourceNodeId: 'n1', assetId: 'a1' } }),
      ),
    ).toEqual({ isEmpty: false, category: 'has-resource-input' });
    expect(classifyEmptyPromptNode(node('a'), { hasUpstreamInput: true })).toEqual({
      isEmpty: false,
      category: 'has-upstream-input',
    });
  });

  it('排队、准备、生成、处理、归档、取消请求中或上传中都保留，避免操作竞态', () => {
    for (const status of [
      'queued',
      'preparing',
      'running',
      'processing',
      'archiving',
      'cancel_requested',
    ] as const) {
      expect(isActiveRunStatus(status)).toBe(true);
      expect(classifyEmptyPromptNode(node('a'), { hasActiveRun: true })).toEqual({
        isEmpty: false,
        category: 'has-active-operation',
      });
    }
    for (const status of ['draft', 'succeeded', 'failed', 'cancelled', undefined] as const) {
      expect(isActiveRunStatus(status)).toBe(false);
    }
    expect(classifyEmptyPromptNode(node('a'), { busy: true })).toEqual({
      isEmpty: false,
      category: 'has-active-operation',
    });
  });

  it('历史或运行记录尚未恢复、资源状态待查询时先保留', () => {
    expect(classifyEmptyPromptNode(node('a'), { pendingLookup: true })).toEqual({
      isEmpty: false,
      category: 'lookup-pending',
    });
    // 待查询优先于“看起来是空模板”的判断。
    expect(
      classifyEmptyPromptNode(node('a', { prompt: '' }), { pendingLookup: true }).isEmpty,
    ).toBe(false);
  });

  it('只选了模型、Key 或尺寸参数但没有实际输入时仍是候选', () => {
    expect(
      classifyEmptyPromptNode({
        ...node('a'),
        data: {
          mediaType: 'video',
          mode: 'generate',
        },
        width: 400,
        height: 266,
      }).isEmpty,
    ).toBe(true);
  });

  it('手动删除时忽略纯上游连线，但其余空节点保护保持不变', () => {
    expect(classifyEmptyPromptNode(node('a'), { hasUpstreamInput: true })).toEqual({
      isEmpty: false,
      category: 'has-upstream-input',
    });
    expect(
      classifyEmptyPromptNodeForManualDelete(node('a'), { hasUpstreamInput: true }).isEmpty,
    ).toBe(true);
    expect(classifyEmptyPromptNodeForManualDelete(node('record'), { hasRunRecord: true })).toEqual({
      isEmpty: false,
      category: 'has-run-record',
    });
    for (const [candidate, runtime] of [
      [node('prompt', { prompt: '保留提示词' }), {}],
      [node('reference', { resourceRefs: [{ id: 'ref-1' }] }), {}],
      [node('asset', { assetId: 'asset-1' }), {}],
      [node('output'), { hasRetainedOutput: true }],
      [node('pending'), { pendingLookup: true }],
      [node('busy'), { busy: true }],
      [node('running'), { hasActiveRun: true }],
    ] as const) {
      expect(classifyEmptyPromptNodeForManualDelete(candidate, runtime).isEmpty).toBe(false);
    }
  });

  it('来源节点不是提示词节点，清空空节点保留它', () => {
    expect(classifyEmptyPromptNode(node('a', { mode: 'source' }))).toEqual({
      isEmpty: false,
      category: 'not-a-prompt-node',
    });
  });

  it('每个保留原因都有中文说明，确认框可以解释作用范围', () => {
    const reasons: EmptyNodeRetentionReason[] = [
      'has-prompt',
      'has-asset',
      'has-retained-output',
      'has-resource-input',
      'has-upstream-input',
      'has-active-operation',
      'has-run-record',
      'lookup-pending',
      'not-a-prompt-node',
    ];
    for (const reason of reasons) {
      expect(emptyNodeRetentionLabels[reason]).toBeTruthy();
    }
  });
});

describe('collectEmptyNodeCandidates', () => {
  it('按同一规则给出候选与保留统计', () => {
    const nodes = [
      node('empty'),
      node('with-prompt', { prompt: '保留我' }),
      node('with-asset', { assetId: 'asset-1' }),
      node('running'),
    ];
    const result = collectEmptyNodeCandidates(nodes, (candidate) =>
      candidate.id === 'running' ? { hasActiveRun: true } : {},
    );
    expect(result.candidateIds).toEqual(['empty']);
    expect(result.retained).toEqual([
      { id: 'with-prompt', reason: 'has-prompt' },
      { id: 'with-asset', reason: 'has-asset' },
      { id: 'running', reason: 'has-active-operation' },
    ]);
  });

  it('没有任何候选时不产生可删除项', () => {
    expect(collectEmptyNodeCandidates([node('a', { prompt: '内容' })])).toEqual({
      candidateIds: [],
      retained: [{ id: 'a', reason: 'has-prompt' }],
    });
  });
});

function upstreamNode(
  id: string,
  data: Partial<UpstreamEmptyNodeInput['data']> = {},
): UpstreamEmptyNodeInput {
  return {
    id,
    data: { mediaType: 'video', mode: 'generate', label: id, ...data },
  };
}

describe('findBlockingEmptyUpstreamNodes', () => {
  it('拦截直接相连的未生成空上游节点（如视频生成节点 73 -> 68）', () => {
    const empty73 = upstreamNode('node-73', { label: '视频生成节点 73' });
    const target68 = upstreamNode('node-68', { label: '视频生成节点 68', prompt: '正常提示词' });
    const found = findBlockingEmptyUpstreamNodes(
      target68.id,
      [empty73, target68],
      [{ source: empty73.id, target: target68.id }],
    );
    expect(found).toEqual([empty73]);
    expect(formatBlockingEmptyUpstreamMessage(found)).toBe(
      '前面连着未生成的空节点「视频生成节点 73」（无提示词和素材），继续提交会先运行该空节点；请先删除前面的空节点或断开连线后再重试',
    );
  });

  it('沿链路向上穿透空中间节点，找出源头空节点', () => {
    const emptyA = upstreamNode('empty-a', { label: '空节点 A' });
    const emptyB = upstreamNode('empty-b', { label: '空节点 B' });
    const target = upstreamNode('target', { prompt: '目标' });
    const found = findBlockingEmptyUpstreamNodes(
      target.id,
      [emptyA, emptyB, target],
      [
        { source: emptyA.id, target: emptyB.id },
        { source: emptyB.id, target: target.id },
      ],
    );
    expect(found.map((item) => item.id)).toEqual(['empty-a']);
  });

  it('不拦截非空未生成上游节点（prompt / promptDocument / 前缀 / 参考资源 / 图生图来源 / 复刻配置）', () => {
    const target = upstreamNode('target', { prompt: '目标' });
    const nodes = [
      target,
      upstreamNode('with-prompt', { prompt: '有文字' }),
      upstreamNode('with-doc', {
        promptDocument: promptDocument([{ type: 'text', text: '文档文字' }]),
      }),
      upstreamNode('with-prefix', { videoPromptPrefix: '风格前缀' }),
      upstreamNode('with-suffix', { videoPromptSuffix: '结尾要求' }),
      upstreamNode('with-ref', { resourceRefs: [{ id: 'r1', assetId: 'a1' }] }),
      upstreamNode('with-edit', { imageEditSource: { sourceNodeId: 'n1', assetId: 'a1' } }),
      upstreamNode('with-recreation', { videoRecreation: { source: { assetId: 'v1' } } }),
    ];
    const edges = nodes.slice(1).map((item) => ({ source: item.id, target: target.id }));
    expect(findBlockingEmptyUpstreamNodes(target.id, nodes, edges)).toEqual([]);
  });

  it('已有产出的节点和来源节点不拦截且截断继续向上遍历', () => {
    const emptyBehind = upstreamNode('empty-behind', { label: '更前面的空节点' });
    const target = upstreamNode('target', { prompt: '目标' });
    const readyNodes = [
      upstreamNode('source', { mode: 'source' }),
      upstreamNode('manual', { manualOutput: true }),
      upstreamNode('asset', { assetId: 'asset-1' }),
      upstreamNode('result', { resultAsset: { assetId: 'asset-2' } }),
      upstreamNode('succeeded'),
    ];
    const edges = [
      ...readyNodes.map((item) => ({ source: emptyBehind.id, target: item.id })),
      ...readyNodes.map((item) => ({ source: item.id, target: target.id })),
    ];
    const found = findBlockingEmptyUpstreamNodes(
      target.id,
      [emptyBehind, target, ...readyNodes],
      edges,
      {
        hasSucceededResult: (item) => item.id === 'succeeded',
      },
    );
    expect(found).toEqual([]);
  });

  it('忽略已停用的空上游节点，也不误拦由源视频驱动的无提示词中间节点（如超分）', () => {
    const disabledEmpty = upstreamNode('disabled', { enabled: false });
    const sourceVideo = upstreamNode('source-video', { mode: 'source', assetId: 'vid-1' });
    const upscaleNode = upstreamNode('upscale', { label: '视频超分节点' });
    const target = upstreamNode('target', { prompt: '目标' });
    const found = findBlockingEmptyUpstreamNodes(
      target.id,
      [disabledEmpty, sourceVideo, upscaleNode, target],
      [
        { source: disabledEmpty.id, target: target.id },
        { source: sourceVideo.id, target: upscaleNode.id },
        { source: upscaleNode.id, target: target.id },
      ],
    );
    expect(found).toEqual([]);
  });

  it('格式化 1、2、4 个空节点的提示文案', () => {
    expect(formatBlockingEmptyUpstreamMessage([upstreamNode('a', { label: '节点 A' })])).toBe(
      '前面连着未生成的空节点「节点 A」（无提示词和素材），继续提交会先运行该空节点；请先删除前面的空节点或断开连线后再重试',
    );
    expect(
      formatBlockingEmptyUpstreamMessage([
        upstreamNode('a', { label: '节点 A' }),
        upstreamNode('b', { label: ' ' }),
      ]),
    ).toBe(
      '前面连着未生成的空节点「节点 A」「未命名节点」（无提示词和素材），继续提交会先运行这些空节点；请先删除前面的空节点或断开连线后再重试',
    );
    expect(
      formatBlockingEmptyUpstreamMessage([
        upstreamNode('a', { label: 'A' }),
        upstreamNode('b', { label: 'B' }),
        upstreamNode('c', { label: 'C' }),
        upstreamNode('d', { label: 'D' }),
      ]),
    ).toBe(
      '前面连着「A」「B」「C」等 4 个未生成的空节点（无提示词和素材），继续提交会先运行这些空节点；请先删除前面的空节点或断开连线后再重试',
    );
  });
});
