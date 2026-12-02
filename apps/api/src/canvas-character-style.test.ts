import type { CanvasDocument } from '@multimodal-canvas/domain';
import { describe, expect, it, vi } from 'vitest';

import {
  assertVisualStyleReview,
  visualStyleReviewSchema,
  type VisualStyleReview,
} from './canvas-character-style';
import { CanvasMcpToolError } from './canvas-mcp';

type CanvasNode = CanvasDocument['nodes'][number];

const style: NonNullable<VisualStyleReview['style']> = {
  rendering: '国漫审美的写实向 3D CG',
  facialStylization: '柔和骨相转折，清透杏眼，保留角色骨相差异',
  skinAndMakeup: '通透柔润皮肤与轻妆',
  hairAndFabric: '精细发丝与清晰织物结构',
  materialAndLighting: 'PBR 材质、SSS 皮肤与柔和全局光照',
};

function node(
  id = 'image-one',
  type: CanvasNode['type'] = 'image',
  data: Partial<CanvasNode['data']> = {},
): CanvasNode {
  return {
    id,
    type,
    position: { x: 0, y: 0 },
    data: {
      label: '合成节点名称不得泄露',
      mediaType: type,
      mode: 'generate',
      prompt: '合成提交文本不得泄露',
      ...data,
    },
  };
}

function characterReview(...nodeIds: string[]): VisualStyleReview {
  return {
    baseline: { assetId: 'synthetic-project-baseline', version: 2 },
    style: { ...style },
    nodes: (nodeIds.length ? nodeIds : ['image-one']).map((nodeId) => ({
      nodeId,
      scope: 'characters',
      matchesBaseline: true,
      preservesIdentity: true,
    })),
  };
}

function asset() {
  return { assetId: 'synthetic-project-baseline', mediaType: 'image', version: 2, sizeBytes: 128 };
}

function input(nodes: CanvasNode[] = [node()]) {
  return {
    canvas: { revision: 3, nodes, edges: [] } satisfies CanvasDocument,
    nodeIds: new Set(nodes.map((entry) => entry.id)),
    review: characterReview() as VisualStyleReview | undefined,
    readBaselineVersion: vi.fn(async (_assetId: string, _version: number): Promise<unknown> =>
      asset(),
    ),
  };
}

async function expectCode(promise: Promise<void>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'CanvasMcpToolError', status: 400, code });
}

describe('人物风格核对运行门禁', () => {
  it('有媒体生成时必须提供核对记录', async () => {
    const value = input();
    value.review = undefined;
    await expectCode(assertVisualStyleReview(value), 'character_style_review_required');
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });

  it.each(['baseline', 'style'] as const)('含角色时不得缺少 %s', async (field) => {
    const value = input();
    delete value.review![field];
    await expectCode(assertVisualStyleReview(value), 'character_style_baseline_required');
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });

  it('直接调用时不完整视觉规格同样视为缺少基准资料', async () => {
    const value = input();
    value.review = {
      ...characterReview(),
      style: { rendering: style.rendering },
    } as unknown as VisualStyleReview;
    await expectCode(assertVisualStyleReview(value), 'character_style_baseline_required');
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });

  it('本项目固定图片版本存在且非空时通过', async () => {
    const value = input();
    await expect(assertVisualStyleReview(value)).resolves.toBeUndefined();
    expect(value.readBaselineVersion).toHaveBeenCalledExactlyOnceWith(
      'synthetic-project-baseline',
      2,
    );
  });

  it('图片和视频都必须逐项核对，空场声明可以与角色核对共存', async () => {
    const value = input([node(), node('video-one', 'video'), node('empty-scene')]);
    value.review = characterReview('image-one', 'video-one');
    value.review.nodes.push({ nodeId: 'empty-scene', scope: 'no-characters' });
    await expect(assertVisualStyleReview(value)).resolves.toBeUndefined();
    expect(value.readBaselineVersion).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['错固定版本', { ...asset(), version: 1 }],
    ['版本大小为零', { ...asset(), sizeBytes: 0 }],
    ['非图片资产', { ...asset(), mediaType: 'video' }],
    ['错资产 ID', { ...asset(), assetId: 'other-baseline' }],
    ['资产或版本不可访问', undefined],
    ['元数据缺失', {}],
    ['元数据畸形', { ...asset(), sizeBytes: -1 }],
  ])('%s 不得成为风格基准', async (_label, candidate) => {
    const value = input();
    value.readBaselineVersion.mockResolvedValue(candidate);
    await expectCode(assertVisualStyleReview(value), 'character_style_baseline_unavailable');
    expect(value.readBaselineVersion).toHaveBeenCalledExactlyOnceWith(
      'synthetic-project-baseline',
      2,
    );
  });

  it('资产接口抛错仅返回固定安全业务错误', async () => {
    const value = input();
    value.review!.style!.rendering = '合成风格文本不得泄露';
    value.readBaselineVersion.mockRejectedValue(new Error('合成凭据不得泄露'));
    const error = await assertVisualStyleReview(value).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(CanvasMcpToolError);
    expect(error).toMatchObject({ status: 400, code: 'character_style_baseline_unavailable' });
    const serialized = JSON.stringify(error);
    expect(serialized).not.toMatch(
      /合成节点名称|合成提交文本|合成风格文本|合成凭据|synthetic-project-baseline/,
    );
    expect((error as Error).message).not.toMatch(/合成|synthetic/);
    expect((error as CanvasMcpToolError).details).toBeUndefined();
  });

  it.each([
    ['重复核对', ['image-one', 'image-one']],
    ['缺少核对', ['image-one']],
    ['额外核对', ['image-one', 'video-one', 'unrelated']],
    ['等量替换为无关节点', ['image-one', 'unrelated']],
  ])('%s 时拒绝整次核对', async (_label, ids) => {
    const value = input([node(), node('video-one', 'video')]);
    value.review = characterReview(...ids);
    await expectCode(assertVisualStyleReview(value), 'character_style_review_incomplete');
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });

  it('执行集合外的媒体生成节点不要求核对', async () => {
    const value = input([node(), node('outside-run', 'video')]);
    value.nodeIds = new Set(['image-one']);
    await expect(assertVisualStyleReview(value)).resolves.toBeUndefined();
  });

  it('给执行集合外节点附带核对记录也会拒绝', async () => {
    const value = input([node(), node('outside-run')]);
    value.nodeIds = new Set(['image-one']);
    value.review = characterReview('image-one', 'outside-run');
    await expectCode(assertVisualStyleReview(value), 'character_style_review_incomplete');
  });

  it.each([
    node('source-image', 'image', { mode: 'source' }),
    node('disabled-image', 'image', { enabled: false }),
    node('disabled-video', 'video', { enabled: false }),
    node('text-one', 'text'),
    node('audio-one', 'audio'),
  ])('源素材、停用节点和非图片视频节点不要求核对：$id', async (ignored) => {
    const value = input([ignored]);
    value.review = undefined;
    await expect(assertVisualStyleReview(value)).resolves.toBeUndefined();
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });

  it('空执行集合不要求核对，也不读取资产', async () => {
    const value = input();
    value.nodeIds = new Set();
    value.review = undefined;
    await expect(assertVisualStyleReview(value)).resolves.toBeUndefined();
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });

  it.each(['no-characters', 'blocking-layout'] as const)(
    '%s 不需要角色基准或规格',
    async (scope) => {
      const value = input();
      value.review = { nodes: [{ nodeId: 'image-one', scope }] };
      await expect(assertVisualStyleReview(value)).resolves.toBeUndefined();
      expect(value.readBaselineVersion).not.toHaveBeenCalled();
    },
  );

  it('空场与占位图的混合运行也不读取身份资产', async () => {
    const value = input([node(), node('layout')]);
    value.review = {
      nodes: [
        { nodeId: 'image-one', scope: 'no-characters' },
        { nodeId: 'layout', scope: 'blocking-layout' },
      ],
    };
    await expect(assertVisualStyleReview(value)).resolves.toBeUndefined();
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });

  it('显式启用节点与旧节点缺省启用都参与核对', async () => {
    const value = input([node(), node('enabled', 'video', { enabled: true })]);
    value.review = characterReview('image-one', 'enabled');
    await expect(assertVisualStyleReview(value)).resolves.toBeUndefined();
  });

  it('核对全程不修改画布、审核记录或执行集合', async () => {
    const value = input();
    const before = JSON.stringify({ canvas: value.canvas, review: value.review });
    const idsBefore = [...value.nodeIds];
    await assertVisualStyleReview(value);
    expect(JSON.stringify({ canvas: value.canvas, review: value.review })).toBe(before);
    expect([...value.nodeIds]).toEqual(idsBefore);
  });

  it('直接调用也不接受伪造的 false 审核确认', async () => {
    const value = input();
    value.review = {
      ...characterReview(),
      nodes: [
        {
          nodeId: 'image-one',
          scope: 'characters',
          matchesBaseline: false,
          preservesIdentity: true,
        },
      ],
    } as unknown as VisualStyleReview;
    await expectCode(assertVisualStyleReview(value), 'character_style_review_incomplete');
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });
});

describe('首次风格基准提案', () => {
  function baselineDesign(): VisualStyleReview {
    return {
      style: { ...style },
      nodes: [{ nodeId: 'image-one', scope: 'baseline-design', establishesProjectBaseline: true }],
    };
  }

  it('独立单张图片可提案，不读取资产或自动认定已有定稿', async () => {
    const value = input();
    value.review = baselineDesign();
    await expect(assertVisualStyleReview(value)).resolves.toBeUndefined();
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });

  it.each(['characters', 'no-characters', 'blocking-layout', 'baseline-design'] as const)(
    '首次基准提案不得与另一个 %s 节点混跑',
    async (scope) => {
      const value = input([node(), node('second')]);
      value.review = baselineDesign();
      value.review.nodes.push(
        scope === 'characters'
          ? { nodeId: 'second', scope, matchesBaseline: true, preservesIdentity: true }
          : scope === 'baseline-design'
            ? { nodeId: 'second', scope, establishesProjectBaseline: true }
            : { nodeId: 'second', scope },
      );
      await expectCode(assertVisualStyleReview(value), 'character_style_review_incomplete');
      expect(value.readBaselineVersion).not.toHaveBeenCalled();
    },
  );

  it('视频不得作为首次图片基准提案', async () => {
    const value = input([node('image-one', 'video')]);
    value.review = baselineDesign();
    await expectCode(assertVisualStyleReview(value), 'character_style_baseline_required');
  });

  it('首次基准提案不得同时附带既有固定基准', async () => {
    const value = input();
    value.review = { ...baselineDesign(), baseline: characterReview().baseline };
    await expectCode(assertVisualStyleReview(value), 'character_style_baseline_required');
    expect(value.readBaselineVersion).not.toHaveBeenCalled();
  });

  it('首次基准提案仍须给出完整视觉规格', async () => {
    const value = input();
    value.review = baselineDesign();
    delete value.review.style;
    await expectCode(assertVisualStyleReview(value), 'character_style_baseline_required');
  });
});

describe('风格核对记录 schema', () => {
  it('修剪视觉规格与非空标识两端空格', () => {
    const value = characterReview();
    value.baseline!.assetId = '  synthetic-project-baseline  ';
    value.style = Object.fromEntries(
      Object.keys(style).map((key) => [key, '  可见视觉规格  ']),
    ) as typeof style;
    value.nodes[0].nodeId = ' image-one ';
    const parsed = visualStyleReviewSchema.parse(value);
    expect(parsed.baseline!.assetId).toBe('synthetic-project-baseline');
    expect(parsed.nodes[0].nodeId).toBe('image-one');
    expect(Object.values(parsed.style!)).toEqual(Array(5).fill('可见视觉规格'));
  });

  it.each(Object.keys(style) as (keyof typeof style)[])(
    '每项视觉规格 %s 均须完整、非空且限长',
    (key) => {
      for (const invalid of ['', '  ', 'x'.repeat(1_001), undefined]) {
        const value = characterReview();
        const candidate = { ...value, style: { ...value.style, [key]: invalid } };
        expect(visualStyleReviewSchema.safeParse(candidate).success).toBe(false);
      }
      const value = characterReview();
      value.style![key] = 'x'.repeat(1_000);
      expect(visualStyleReviewSchema.safeParse(value).success).toBe(true);
    },
  );

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, '2'])(
    '固定版本必须是正安全整数：%s',
    (version) => {
      const value = { ...characterReview(), baseline: { assetId: 'baseline', version } };
      expect(visualStyleReviewSchema.safeParse(value).success).toBe(false);
    },
  );

  it('最大正安全整数版本仍可被解析', () => {
    const value = characterReview();
    value.baseline!.version = Number.MAX_SAFE_INTEGER;
    expect(visualStyleReviewSchema.safeParse(value).success).toBe(true);
  });

  it.each([
    { ...characterReview(), nodes: [] },
    { ...characterReview(), nodes: [{ nodeId: ' ', scope: 'no-characters' }] },
    { ...characterReview(), baseline: { assetId: ' ', version: 1 } },
    { ...characterReview(), nodes: [{ nodeId: 'image-one', scope: 'unknown' }] },
    {
      ...characterReview(),
      nodes: [
        {
          nodeId: 'image-one',
          scope: 'characters',
          matchesBaseline: false,
          preservesIdentity: true,
        },
      ],
    },
    {
      ...characterReview(),
      nodes: [
        {
          nodeId: 'image-one',
          scope: 'characters',
          matchesBaseline: true,
          preservesIdentity: false,
        },
      ],
    },
    {
      style,
      nodes: [{ nodeId: 'image-one', scope: 'baseline-design', establishesProjectBaseline: false }],
    },
  ])('空标识、空核对列表、未知 scope 和 false 确认不得通过：%j', (value) => {
    expect(visualStyleReviewSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    { ...characterReview(), unknown: true },
    { ...characterReview(), baseline: { ...characterReview().baseline, unknown: true } },
    { ...characterReview(), style: { ...style, unknown: true } },
    { ...characterReview(), nodes: [{ ...characterReview().nodes[0], unknown: true }] },
    { nodes: [{ nodeId: 'image-one', scope: 'no-characters', unknown: true }] },
    { nodes: [{ nodeId: 'image-one', scope: 'blocking-layout', unknown: true }] },
    {
      style,
      nodes: [
        {
          nodeId: 'image-one',
          scope: 'baseline-design',
          establishesProjectBaseline: true,
          unknown: true,
        },
      ],
    },
  ])('所有审核对象严格拒绝额外字段：%j', (value) => {
    expect(visualStyleReviewSchema.safeParse(value).success).toBe(false);
  });
});
