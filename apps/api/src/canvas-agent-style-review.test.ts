import { describe, expect, it, vi } from 'vitest';
import type { CanvasDocument, CanvasNode } from '@multimodal-canvas/domain';
import { executeCanvasTool } from './canvas-agent-tools';

const image: CanvasNode = {
  id: 'image',
  type: 'image',
  position: { x: 0, y: 0 },
  data: { label: '合成人物', mediaType: 'image', mode: 'generate', prompt: '精致国漫 3D CG' },
};
const style = {
  rendering: '国漫写实向 3D CG',
  facialStylization: '柔和体积与精巧五官的风格化尺度',
  skinAndMakeup: '清透柔润皮肤，极淡血色与轻妆',
  hairAndFabric: '细密发丝与织物纹理',
  materialAndLighting: '细腻材质与柔顺光影过渡',
};
const review = {
  baseline: { assetId: 'synthetic-heroine', version: 2 },
  style,
  nodes: [{ nodeId: 'image', scope: 'characters', matchesBaseline: true, preservesIdentity: true }],
};
const args = { nodeId: 'image', revision: 4, idempotencyKey: 'synthetic-style-submission' };
const document = (nodes: CanvasNode[] = [image]): CanvasDocument => ({
  revision: 4,
  nodes,
  edges: [],
});
function contextFor(canvas = document(), baselineAvailable = true) {
  const readBaselineVersion = vi.fn(async (assetId: string, version: number) =>
    baselineAvailable ? { assetId, version, mediaType: 'image', sizeBytes: 100 } : undefined,
  );
  const invoke = vi.fn(async (method: string, path: string, _body?: unknown) => {
    if (path.endsWith('/canvas')) return { canvas };
    if (method === 'POST') return { run: { id: 'synthetic-run' } };
    throw new Error('Unexpected synthetic route');
  });
  return { projectId: 'project/one', invoke, readBaselineVersion };
}

describe('MCP run_node 女主风格核对接入', () => {
  it('图片缺核对记录时在业务提交之前拒绝，不创建运行或修改画布', async () => {
    const canvas = document();
    const before = structuredClone(canvas);
    const context = contextFor(canvas);
    await expect(executeCanvasTool('run_node', args, context)).rejects.toMatchObject({
      code: 'character_style_review_required',
    });
    expect(context.invoke.mock.calls).toEqual([['GET', '/v1/projects/project%2Fone/canvas']]);
    expect(canvas).toEqual(before);
  });

  it('核对固定女主版本后只转发原运行合同，不把审核内容送入生成请求', async () => {
    const canvas = document();
    const before = structuredClone(canvas);
    const context = contextFor(canvas);
    await executeCanvasTool('run_node', { ...args, visualStyleReview: review }, context);
    expect(context.readBaselineVersion).toHaveBeenCalledExactlyOnceWith('synthetic-heroine', 2);
    expect(context.invoke.mock.calls).toEqual([
      ['GET', '/v1/projects/project%2Fone/canvas'],
      [
        'POST',
        '/v1/nodes/image/runs',
        {
          projectId: 'project/one',
          canvasRevision: 4,
          idempotencyKey: args.idempotencyKey,
        },
      ],
    ]);
    expect(canvas).toEqual(before);
  });

  it('不存在或跨项目的女主基准不能提交；不读取图片字节', async () => {
    const context = contextFor(document(), false);
    await expect(
      executeCanvasTool('run_node', { ...args, visualStyleReview: review }, context),
    ).rejects.toMatchObject({ code: 'character_style_baseline_unavailable' });
    expect(context.invoke.mock.calls).toEqual([['GET', '/v1/projects/project%2Fone/canvas']]);
    expect(context.readBaselineVersion).toHaveBeenCalledExactlyOnceWith('synthetic-heroine', 2);
  });

  it('不能只检查视频而遗漏会生成的上游人物图片', async () => {
    const video: CanvasNode = {
      id: 'video',
      type: 'video',
      position: { x: 400, y: 0 },
      data: { label: '合成视频', mediaType: 'video', mode: 'generate', prompt: '国漫 3D CG' },
    };
    const canvas = document([image, video]);
    canvas.edges.push({
      id: 'edge',
      sourceNodeId: image.id,
      sourceHandle: 'output:image',
      targetNodeId: video.id,
      targetHandle: 'input:referenceImage',
      order: 0,
    });
    const context = contextFor(canvas);
    await expect(
      executeCanvasTool(
        'run_node',
        {
          ...args,
          nodeId: 'video',
          visualStyleReview: {
            ...review,
            nodes: [{ ...review.nodes[0], nodeId: 'video' }],
          },
        },
        context,
      ),
    ).rejects.toMatchObject({ code: 'character_style_review_incomplete' });
    expect(context.invoke).toHaveBeenCalledTimes(1);
  });

  it('无角色空场按显式声明运行，不要求新增风格来源节点或读取资产', async () => {
    const canvas = document([
      { ...image, data: { ...image.data, prompt: '无人物的 3D CG 空房间' } },
    ]);
    const context = contextFor(canvas);
    await executeCanvasTool(
      'run_node',
      {
        ...args,
        visualStyleReview: { nodes: [{ nodeId: 'image', scope: 'no-characters' }] },
      },
      context,
    );
    expect(context.invoke.mock.calls.map((call) => call[0])).toEqual(['GET', 'POST']);
  });

  it('先保留 revision 冲突检查，旧画布不能靠风格记录提交', async () => {
    const context = contextFor();
    await expect(
      executeCanvasTool(
        'run_node',
        {
          ...args,
          revision: 3,
          visualStyleReview: review,
        },
        context,
      ),
    ).rejects.toMatchObject({ code: 'revision_conflict' });
    expect(context.invoke).toHaveBeenCalledTimes(1);
  });

  it('未核对通过的标记和向风格记录注入其他字段均为无效参数', async () => {
    for (const entry of [
      { ...review.nodes[0], matchesBaseline: false },
      { ...review.nodes[0], preservesIdentity: false },
      { ...review.nodes[0], prompt: 'metadata must not enter the prompt' },
    ]) {
      const context = contextFor();
      await expect(
        executeCanvasTool(
          'run_node',
          {
            ...args,
            visualStyleReview: { ...review, nodes: [entry] },
          },
          context,
        ),
      ).rejects.toMatchObject({ code: 'invalid_arguments' });
      expect(context.invoke).not.toHaveBeenCalled();
    }
  });

  it('纯文本运行保持兼容，不需要视觉记录', async () => {
    const context = contextFor(
      document([
        {
          ...image,
          type: 'text',
          data: { label: '合成文本', mediaType: 'text', mode: 'generate' },
        },
      ]),
    );
    await executeCanvasTool('run_node', args, context);
    expect(context.invoke.mock.calls.map((call) => call[0])).toEqual(['GET', 'POST']);
  });
});
