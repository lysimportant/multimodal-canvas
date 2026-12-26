import {
  DEFAULT_GENERATION_COUNT,
  isValidGenerationCount,
  type MediaType,
} from '@multimodal-canvas/domain';

import type { ModelPricingSummary } from '../workspace/contracts';

export type DramaVideoButtonPrice = {
  label: string;
  detail: string;
  estimated: boolean;
};

type ParsedCreditPrice = {
  min: number;
  max?: number;
  unit?: '秒' | '条' | '次' | '张';
};

const CREDIT_PRICE_PATTERN =
  /(\d+(?:\.\d+)?)\s*(?:[–-]\s*(\d+(?:\.\d+)?)\s*)?积分(?:\s*\/\s*(秒|条|次|张))?/;

function formatCredits(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const precision = value < 0.01 ? 4 : 2;
  return value.toFixed(precision).replace(/\.?0+$/, '');
}

function parseCreditPrice(text: string, exact = false): ParsedCreditPrice | null {
  const match = text.match(CREDIT_PRICE_PATTERN);
  if (!match || (exact && match[0] !== text.trim())) return null;
  const min = Number(match[1]);
  if (!Number.isFinite(min) || min < 0) return null;
  const max = match[2] !== undefined ? Number(match[2]) : undefined;
  if (exact && max !== undefined && (!Number.isFinite(max) || max < min)) return null;
  const unit = match[3] as ParsedCreditPrice['unit'];
  return {
    min,
    ...(max !== undefined && Number.isFinite(max) ? { max } : {}),
    ...(unit ? { unit } : {}),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tierMatchesResolution(label: string, resolution: string): boolean {
  const normalizedRes = resolution.trim().toLowerCase();
  if (!normalizedRes) return false;
  const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(normalizedRes)}(?:$|[^a-z0-9])`, 'i');
  return pattern.test(label);
}

function formatAmountRange(min: number, max?: number): string {
  if (max !== undefined && Math.abs(max - min) > 1e-9) {
    return `${formatCredits(min)}–${formatCredits(max)} 积分`;
  }
  return `${formatCredits(min)} 积分`;
}

function buildDetail(
  parts: string[],
  surchargeNote: string | undefined,
  summaryNote: string | undefined,
): string {
  const lines = parts.filter(Boolean);
  if (surchargeNote) lines.push(surchargeNote);
  if (summaryNote) lines.push(summaryNote);
  lines.push('实际扣费以上游结算为准');
  return lines.join(' · ');
}

function referenceVideoSurcharge(
  tiers: NonNullable<ModelPricingSummary['tiers']>,
  active: boolean,
) {
  const tier = active ? tiers.find((item) => item.label.includes('参考视频')) : undefined;
  return tier ? `${tier.label} ${tier.price}` : undefined;
}

/** 仅依据服务端返回的模型 pricingSummary 计算短漫剧「生成视频」按钮展示的费用文案。 */
export function resolveDramaVideoButtonPrice(
  pricingSummary: ModelPricingSummary | undefined,
  options: {
    resolution: string;
    duration: number;
    hasReferenceVideo?: boolean;
  },
): DramaVideoButtonPrice | null {
  if (!pricingSummary) return null;
  const compact = pricingSummary.compact?.trim() ?? '';
  const headline = pricingSummary.headline?.trim() ?? '';
  const tiers = pricingSummary.tiers ?? [];
  if (!compact && !headline && tiers.length === 0) return null;

  const duration = Number.isFinite(options.duration) && options.duration > 0 ? options.duration : 0;
  const surchargeNote = referenceVideoSurcharge(tiers, options.hasReferenceVideo === true);
  const surchargeSuffix = surchargeNote ? '起' : '';
  const summaryNote = pricingSummary.note?.trim() || undefined;
  const billingMode = pricingSummary.billingMode?.trim() || '';

  const nonSurchargeTiers = tiers.filter((tier) => !tier.label.includes('参考视频'));
  const matchedTiers = nonSurchargeTiers.filter((tier) =>
    tierMatchesResolution(tier.label, options.resolution),
  );

  if (matchedTiers.length === 1) {
    const tier = matchedTiers[0]!;
    const parsed = parseCreditPrice(tier.price);
    if (parsed?.unit === '秒' && duration > 0) {
      const total = formatAmountRange(
        parsed.min * duration,
        parsed.max !== undefined ? parsed.max * duration : undefined,
      );
      return {
        label: `约 ${total}${surchargeSuffix}`,
        detail: buildDetail(
          [billingMode, `${tier.label} ${tier.price} × ${duration} 秒`],
          surchargeNote,
          summaryNote,
        ),
        estimated: true,
      };
    }
    if (parsed?.unit === '条' || parsed?.unit === '次' || parsed?.unit === '张') {
      const total = formatAmountRange(parsed.min, parsed.max);
      return {
        label: `${total}${surchargeSuffix}`,
        detail: buildDetail(
          [billingMode, `${tier.label} ${tier.price}`],
          surchargeNote,
          summaryNote,
        ),
        estimated: Boolean(surchargeSuffix),
      };
    }
  }

  if (matchedTiers.length > 1) {
    const fallbackLabel = compact || headline;
    if (!fallbackLabel) return null;
    const tierSummary = matchedTiers.map((tier) => `${tier.label} ${tier.price}`).join(' / ');
    return {
      label: fallbackLabel,
      detail: buildDetail([billingMode, tierSummary], surchargeNote, summaryNote),
      estimated: true,
    };
  }

  const parsedHeadline = parseCreditPrice(headline);
  if (parsedHeadline?.unit === '秒' && duration > 0) {
    const total = formatAmountRange(
      parsedHeadline.min * duration,
      parsedHeadline.max !== undefined ? parsedHeadline.max * duration : undefined,
    );
    return {
      label: `约 ${total}${surchargeSuffix}`,
      detail: buildDetail(
        [billingMode, `${headline} × ${duration} 秒`],
        surchargeNote,
        summaryNote,
      ),
      estimated: true,
    };
  }

  if (
    parsedHeadline &&
    (parsedHeadline.unit === '条' ||
      parsedHeadline.unit === '次' ||
      parsedHeadline.unit === '张') &&
    parsedHeadline.max === undefined
  ) {
    return {
      label: `${formatCredits(parsedHeadline.min)} 积分${surchargeSuffix}`,
      detail: buildDetail([billingMode, headline], surchargeNote, summaryNote),
      estimated: Boolean(surchargeSuffix),
    };
  }

  const fallbackLabel = compact || headline;
  if (!fallbackLabel) return null;
  return {
    label: fallbackLabel,
    detail: buildDetail([billingMode, headline || compact], surchargeNote, summaryNote),
    estimated: true,
  };
}

/** 仅依据服务端返回的模型 pricingSummary 计算制图工作台「直接生成图片」按钮展示的费用文案。 */
export function resolveImageStudioButtonPrice(
  pricingSummary: ModelPricingSummary | undefined,
  options: { resolution?: string } = {},
): DramaVideoButtonPrice | null {
  if (!pricingSummary) return null;
  const compact = pricingSummary.compact?.trim() ?? '';
  const headline = pricingSummary.headline?.trim() ?? '';
  const tiers = pricingSummary.tiers ?? [];
  if (!compact && !headline && tiers.length === 0) return null;

  const summaryNote = pricingSummary.note?.trim() || undefined;
  const billingMode = pricingSummary.billingMode?.trim() || '';
  const resolution = options.resolution?.trim();

  if (resolution) {
    const matchedTiers = tiers.filter((tier) => tierMatchesResolution(tier.label, resolution));
    if (matchedTiers.length === 1) {
      const tier = matchedTiers[0]!;
      const parsed = parseCreditPrice(tier.price);
      if (parsed?.unit === '条' || parsed?.unit === '次' || parsed?.unit === '张') {
        return {
          label: formatAmountRange(parsed.min, parsed.max),
          detail: buildDetail([billingMode, `${tier.label} ${tier.price}`], undefined, summaryNote),
          estimated: false,
        };
      }
    }
  }

  const parsedHeadline = parseCreditPrice(headline);
  if (
    parsedHeadline &&
    (parsedHeadline.unit === '条' ||
      parsedHeadline.unit === '次' ||
      parsedHeadline.unit === '张') &&
    parsedHeadline.max === undefined
  ) {
    return {
      label: `${formatCredits(parsedHeadline.min)} 积分`,
      detail: buildDetail([billingMode, headline], undefined, summaryNote),
      estimated: false,
    };
  }

  const fallbackLabel = compact || headline;
  if (!fallbackLabel) return null;
  return {
    label: fallbackLabel,
    detail: buildDetail([billingMode, headline || compact], undefined, summaryNote),
    estimated: true,
  };
}

/** 用节点本次提交的数量和确定时长换算服务端单价，保留无法换算的报价。 */
export function resolveNodeButtonPrice(
  pricingSummary: ModelPricingSummary | undefined,
  options: {
    mediaType: MediaType;
    resolution?: string;
    duration?: number;
    hasReferenceVideo?: boolean;
    generationCount?: number;
  },
): DramaVideoButtonPrice | null {
  if (!pricingSummary) return null;
  const compact = pricingSummary.compact?.trim() ?? '';
  const headline = pricingSummary.headline?.trim() ?? '';
  const billingMode = pricingSummary.billingMode?.trim() ?? '';
  const summaryNote = pricingSummary.note?.trim() || undefined;
  const tiers = pricingSummary.tiers ?? [];
  const surchargeNote = referenceVideoSurcharge(
    tiers,
    options.mediaType === 'video' && options.hasReferenceVideo === true,
  );
  const baseTiers = tiers.filter((tier) => !tier.label.includes('参考视频'));
  const resolution = options.resolution ?? '';
  const matchingTiers = baseTiers.filter((tier) => tierMatchesResolution(tier.label, resolution));
  const selectedTier = matchingTiers.length === 1 ? matchingTiers[0] : undefined;
  const tierDetail = matchingTiers.map((tier) => `${tier.label} ${tier.price}`).join(' / ');
  const priceDetail = tierDetail || headline || compact;
  const fallbackLabel = selectedTier?.price.trim() || compact || headline;
  if (!fallbackLabel) return null;

  // Mixed task pricing and unresolved resolution tiers only have display prices.
  const canUseRate =
    (selectedTier || baseTiers.length === 0) &&
    !['任务计费', '按量计费', '动态计费'].includes(billingMode);
  const rate = canUseRate
    ? parseCreditPrice(selectedTier?.price.trim() || headline || compact, true)
    : null;
  const count = options.generationCount ?? DEFAULT_GENERATION_COUNT;
  const seconds = options.duration ?? 0;
  if (rate?.unit && isValidGenerationCount(count)) {
    const perSecond = rate.unit === '秒';
    const multiplier = perSecond ? seconds * count : count;
    const min = rate.min * multiplier;
    const max = rate.max !== undefined ? rate.max * multiplier : undefined;
    if (
      multiplier > 0 &&
      min >= 0 &&
      Number.isSafeInteger(Math.ceil(max ?? min)) &&
      (perSecond || rate.max === undefined || selectedTier)
    ) {
      const durationDetail = perSecond ? ` × ${seconds} 秒` : '';
      const countDetail = count > 1 ? ` × ${count} ${perSecond ? '次' : rate.unit}` : '';
      return {
        label: `${formatAmountRange(min, max)}${surchargeNote ? '起' : ''}`,
        detail: buildDetail(
          [billingMode, `${priceDetail}${durationDetail}${countDetail}`],
          surchargeNote,
          summaryNote,
        ),
        estimated: perSecond || max !== undefined || Boolean(surchargeNote),
      };
    }
  }

  return {
    label: fallbackLabel,
    detail: buildDetail([billingMode, priceDetail], surchargeNote, summaryNote),
    estimated: true,
  };
}
