import type { MediaType } from '@multimodal-canvas/domain';
import type { ModelEntry } from './contracts';

export const RECOMMENDED_CATEGORY_LABEL = '推荐组';

export const VIDEO_CATEGORY_ORDER = [
  '推荐组',
  '2.6 组',
  '2.5 组',
  '2.0 组',
  'Wan 组',
  'Kling 组',
  '海螺组',
  'Sora 组',
  'Veo 组',
  'Grok 组',
  'Vidu 组',
  '即梦组',
  '视频超分',
  '其他视频',
] as const;

const videoCategoryOrderIndex = new Map<string, number>(
  VIDEO_CATEGORY_ORDER.map((label, index) => [label, index]),
);

const OTHER_CATEGORY_LABELS = new Set(['其他视频', '其他模型', '已保存模型']);

/** 根据视频模型 ID / 名称归类到系列组，品牌系列优先匹配（避免 wan2.6 落入 2.6 组）。 */
export function classifyVideoModelCategory(model: Pick<ModelEntry, 'id' | 'name'>): string {
  const text = `${model.id} ${model.name}`.toLowerCase();
  if (/\bwan\b|wan[\s._-]*\d|wanx|happywan/i.test(text)) return 'Wan 组';
  if (/kling|可灵|klong/i.test(text)) return 'Kling 组';
  if (/minimax|hailuo|海螺|\bh3\b/i.test(text)) return '海螺组';
  if (/\bsora\b|sora[\s._-]*\d/i.test(text)) return 'Sora 组';
  if (/\bveo\b|veo[\s._-]*\d/i.test(text)) return 'Veo 组';
  if (/\bgrok\b/i.test(text)) return 'Grok 组';
  if (/\bvidu\b/i.test(text)) return 'Vidu 组';
  if (/jimeng|即梦/i.test(text)) return '即梦组';
  if (/超分|upscale/i.test(text)) return '视频超分';
  if (/(?:seedance|seadanc[eo]|sd)[\s._-]*v?2[._-]?6|2\.6/i.test(text)) return '2.6 组';
  if (/(?:seedance|seadanc[eo]|sd)[\s._-]*v?2[._-]?5|sd25|seedance_25|2\.5/i.test(text))
    return '2.5 组';
  if (/(?:seedance|seadanc[eo]|sd)[\s._-]*v?2[._-]?0|sd20|seedance|seadanc[eo]/i.test(text))
    return '2.0 组';
  return '其他视频';
}

/** 返回模型在左侧分类列所属的分组标签；推荐模型同时出现在「推荐组」和自身所属组。 */
export function resolveModelCategories(model: ModelEntry, mediaType: MediaType): string[] {
  const labels: string[] = [];
  if (model.recommended) labels.push(RECOMMENDED_CATEGORY_LABEL);
  const primary =
    mediaType === 'video'
      ? classifyVideoModelCategory(model)
      : (model.group ?? model.credentialLabel ?? '其他模型');
  if (!labels.includes(primary)) labels.push(primary);
  return labels;
}

/** 对分类标签去重并按固定顺序排列：推荐组 -> 已知视频系列 -> 其余自定义分组 -> 其他。 */
export function sortCategoryLabels(labels: Iterable<string>): string[] {
  const unique: string[] = [];
  for (const raw of labels) {
    const label = raw.trim();
    if (!label || unique.includes(label)) continue;
    unique.push(label);
  }
  const originalOrder = new Map<string, number>(unique.map((label, index) => [label, index]));
  return unique.sort((left, right) => {
    const leftOther = OTHER_CATEGORY_LABELS.has(left);
    const rightOther = OTHER_CATEGORY_LABELS.has(right);
    if (leftOther !== rightOther) return leftOther ? 1 : -1;
    const leftIndex = videoCategoryOrderIndex.get(left);
    const rightIndex = videoCategoryOrderIndex.get(right);
    if (leftIndex !== undefined && rightIndex !== undefined) return leftIndex - rightIndex;
    if (leftIndex !== undefined) return -1;
    if (rightIndex !== undefined) return 1;
    return (originalOrder.get(left) ?? 0) - (originalOrder.get(right) ?? 0);
  });
}

export function formatModelSuccessRate(successRate: number): string {
  const rounded = Math.round(successRate * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)}%`;
}

export function formatModelLatency(avgLatencyMs: number): string {
  if (!Number.isFinite(avgLatencyMs) || avgLatencyMs <= 0) return '-';
  if (avgLatencyMs < 1000) return `${Math.round(avgLatencyMs)}ms`;
  const totalSeconds = Math.round(avgLatencyMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
}

export function modelSuccessRateTone(successRate: number): 'is-healthy' | 'is-warn' | 'is-danger' {
  if (successRate >= 90) return 'is-healthy';
  if (successRate >= 70) return 'is-warn';
  return 'is-danger';
}
