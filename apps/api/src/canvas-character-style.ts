import type { CanvasDocument } from '@multimodal-canvas/domain';
import { z } from 'zod';

import { CanvasMcpToolError } from './canvas-mcp';

const identifierSchema = z.string().trim().min(1);
const visualSpecificationSchema = z.string().trim().min(1).max(1_000);

const styleSchema = z
  .object({
    rendering: visualSpecificationSchema,
    facialStylization: visualSpecificationSchema,
    skinAndMakeup: visualSpecificationSchema,
    hairAndFabric: visualSpecificationSchema,
    materialAndLighting: visualSpecificationSchema,
  })
  .strict();

/** 核对记录仅用于运行门禁，不是图片输入，也不代表程序完成了视觉匹配。 */
export const visualStyleReviewSchema = z
  .object({
    baseline: z
      .object({
        assetId: identifierSchema,
        version: z.number().int().positive().safe(),
      })
      .strict()
      .optional(),
    style: styleSchema.optional(),
    nodes: z
      .array(
        z.discriminatedUnion('scope', [
          z
            .object({
              nodeId: identifierSchema,
              scope: z.literal('characters'),
              matchesBaseline: z.literal(true),
              preservesIdentity: z.literal(true),
            })
            .strict(),
          z.object({ nodeId: identifierSchema, scope: z.literal('no-characters') }).strict(),
          z.object({ nodeId: identifierSchema, scope: z.literal('blocking-layout') }).strict(),
          z
            .object({
              nodeId: identifierSchema,
              scope: z.literal('baseline-design'),
              establishesProjectBaseline: z.literal(true),
            })
            .strict(),
        ]),
      )
      .min(1),
  })
  .strict();

export type VisualStyleReview = z.infer<typeof visualStyleReviewSchema>;

const baselineVersionSchema = z.object({
  assetId: identifierSchema,
  mediaType: z.literal('image'),
  version: z.number().int().positive().safe(),
  sizeBytes: z.number().int().positive().safe(),
});

type ReadBaselineVersion = (assetId: string, version: number) => Promise<unknown>;

type ReviewErrorCode =
  | 'character_style_review_required'
  | 'character_style_review_incomplete'
  | 'character_style_baseline_required'
  | 'character_style_baseline_unavailable';

const errorMessages: Record<ReviewErrorCode, string> = {
  character_style_review_required: '图片或视频生成前须提交人物风格核对记录。',
  character_style_review_incomplete: '风格核对记录须恰好覆盖本次启用的媒体生成节点。',
  character_style_baseline_required: '须提供适用的项目风格基准和完整视觉规格。',
  character_style_baseline_unavailable: '无法核实本项目风格基准的固定图片版本，请先核对资产。',
};

function reviewError(code: ReviewErrorCode): CanvasMcpToolError {
  return new CanvasMcpToolError(400, code, errorMessages[code]);
}

async function assertBaselineAvailable(
  baseline: NonNullable<VisualStyleReview['baseline']>,
  readBaselineVersion: ReadBaselineVersion | undefined,
): Promise<void> {
  let rawVersion: unknown;
  try {
    rawVersion = await readBaselineVersion?.(baseline.assetId, baseline.version);
  } catch {
    throw reviewError('character_style_baseline_unavailable');
  }
  const result = baselineVersionSchema.safeParse(rawVersion);
  if (
    !result.success ||
    result.data.assetId !== baseline.assetId ||
    result.data.version !== baseline.version
  ) {
    throw reviewError('character_style_baseline_unavailable');
  }
}

/** 只读核对运行范围与项目资产元数据，不改提示词、不挂接身份图、不调用生成。 */
export async function assertVisualStyleReview(input: {
  canvas: CanvasDocument;
  nodeIds: ReadonlySet<string>;
  review: VisualStyleReview | undefined;
  readBaselineVersion?: ReadBaselineVersion;
}): Promise<void> {
  const targets = input.canvas.nodes.filter(
    (node) =>
      input.nodeIds.has(node.id) &&
      node.data.enabled !== false &&
      node.data.mode === 'generate' &&
      (node.type === 'image' || node.type === 'video'),
  );
  if (targets.length === 0) return;
  if (!input.review) throw reviewError('character_style_review_required');

  // 保持独立调用也失败关闭；外部工具层仍应先解析本 schema。
  const result = visualStyleReviewSchema.safeParse(input.review);
  if (!result.success) {
    const invalidBaselineDetails = result.error.issues.some(
      (issue) => issue.path[0] === 'baseline' || issue.path[0] === 'style',
    );
    throw reviewError(
      invalidBaselineDetails
        ? 'character_style_baseline_required'
        : 'character_style_review_incomplete',
    );
  }
  const review = result.data;
  const targetIds = new Set(targets.map((node) => node.id));
  const reviewedIds = new Set(review.nodes.map((node) => node.nodeId));
  if (
    review.nodes.length !== targetIds.size ||
    reviewedIds.size !== review.nodes.length ||
    review.nodes.some((node) => !targetIds.has(node.nodeId))
  ) {
    throw reviewError('character_style_review_incomplete');
  }

  if (review.nodes.some((node) => node.scope === 'baseline-design')) {
    if (review.nodes.length !== 1 || targets.length !== 1) {
      throw reviewError('character_style_review_incomplete');
    }
    if (targets[0].type !== 'image' || !review.style || review.baseline) {
      throw reviewError('character_style_baseline_required');
    }
    // 首次风格提案仍须独立人工批准；本模块不判断项目此前是否已有女主基准。
    return;
  }

  if (review.nodes.some((node) => node.scope === 'characters')) {
    if (!review.baseline || !review.style) {
      throw reviewError('character_style_baseline_required');
    }
    await assertBaselineAvailable(review.baseline, input.readBaselineVersion);
  }
}
