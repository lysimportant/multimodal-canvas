import { describe, expect, it } from 'vitest';

import {
  resolveDramaVideoButtonPrice,
  resolveImageStudioButtonPrice,
  resolveNodeButtonPrice,
} from './drama-video-pricing';

describe('resolveDramaVideoButtonPrice', () => {
  it('returns null when pricingSummary is absent or empty', () => {
    expect(
      resolveDramaVideoButtonPrice(undefined, { resolution: '720p', duration: 15 }),
    ).toBeNull();
    expect(
      resolveDramaVideoButtonPrice(
        { billingMode: '', headline: '', compact: '' },
        { resolution: '720p', duration: 15 },
      ),
    ).toBeNull();
  });

  it('calculates per-second tier estimates using selected resolution and duration', () => {
    const summary = {
      billingMode: '任务按秒计费',
      headline: '15 – 25 积分 / 秒',
      compact: '15–25积分/秒',
      tiers: [
        { label: '720p 单价', price: '15 积分 / 秒' },
        { label: '1080p 单价', price: '25 积分 / 秒' },
      ],
    };

    const res720 = resolveDramaVideoButtonPrice(summary, { resolution: '720p', duration: 15 });
    expect(res720?.label).toBe('约 225 积分');
    expect(res720?.detail).toContain('720p 单价 15 积分 / 秒 × 15 秒');
    expect(res720?.estimated).toBe(true);

    const res1080 = resolveDramaVideoButtonPrice(summary, { resolution: '1080p', duration: 45 });
    expect(res1080?.label).toBe('约 1125 积分');
  });

  it('handles per-second headline ranges without resolution tiers', () => {
    const summary = {
      billingMode: '任务按秒计费',
      headline: '10 – 20 积分 / 秒',
      compact: '10–20积分/秒',
    };

    expect(resolveDramaVideoButtonPrice(summary, { resolution: '720p', duration: 15 })?.label).toBe(
      '约 150–300 积分',
    );
  });

  it('displays exact per-clip tier prices and appends 起 when reference video surcharge applies', () => {
    const summary = {
      billingMode: '任务按条计费',
      headline: '550 – 900 积分 / 条',
      compact: '550–900积分/条',
      tiers: [
        { label: '720p 一口价', price: '550 积分 / 条' },
        { label: '1080p 一口价', price: '900 积分 / 条' },
        { label: '参考视频附加', price: '+10 积分 / 秒' },
      ],
    };

    const withoutRef = resolveDramaVideoButtonPrice(summary, {
      resolution: '720p',
      duration: 15,
      hasReferenceVideo: false,
    });
    expect(withoutRef?.label).toBe('550 积分');
    expect(withoutRef?.estimated).toBe(false);

    const withRef = resolveDramaVideoButtonPrice(summary, {
      resolution: '1080p',
      duration: 15,
      hasReferenceVideo: true,
    });
    expect(withRef?.label).toBe('900 积分起');
    expect(withRef?.detail).toContain('参考视频附加 +10 积分 / 秒');
    expect(withRef?.estimated).toBe(true);
  });

  it('falls back cleanly for dynamic or mixed pricing tiers', () => {
    expect(
      resolveDramaVideoButtonPrice(
        {
          billingMode: '动态计费',
          headline: '动态计费',
          compact: '动态计费',
        },
        { resolution: '720p', duration: 15 },
      )?.label,
    ).toBe('动态计费');

    expect(
      resolveDramaVideoButtonPrice(
        {
          billingMode: '任务计费',
          headline: '550 积分 / 条',
          compact: '550积分/条',
          tiers: [
            { label: '720p 按条', price: '550 积分 / 条' },
            { label: '720p 按秒', price: '20 积分 / 秒' },
          ],
        },
        { resolution: '720p', duration: 15 },
      )?.label,
    ).toBe('550积分/条');
  });
});

describe('resolveImageStudioButtonPrice', () => {
  it('returns null when pricingSummary is absent or empty', () => {
    expect(resolveImageStudioButtonPrice(undefined)).toBeNull();
    expect(
      resolveImageStudioButtonPrice({ billingMode: '', headline: '', compact: '' }),
    ).toBeNull();
  });

  it('displays exact per-call image pricing and matches resolution tiers when selected', () => {
    expect(
      resolveImageStudioButtonPrice({
        billingMode: '按次计费',
        headline: '40 积分 / 次',
        compact: '40积分/次',
      })?.label,
    ).toBe('40 积分');

    const tiered = {
      billingMode: '按张计费',
      headline: '10 – 40 积分 / 张',
      compact: '10–40积分/张',
      tiers: [
        { label: '1K 一口价', price: '10 积分 / 张' },
        { label: '2K 一口价', price: '20 积分 / 张' },
        { label: '4K 一口价', price: '40 积分 / 张' },
      ],
    };
    expect(resolveImageStudioButtonPrice(tiered, { resolution: '2K' })?.label).toBe('20 积分');
    expect(resolveImageStudioButtonPrice(tiered, { resolution: '4K' })?.label).toBe('40 积分');
    expect(resolveImageStudioButtonPrice(tiered, {})?.label).toBe('10–40积分/张');
  });

  it('falls back cleanly for token-billed or dynamic summaries', () => {
    expect(
      resolveImageStudioButtonPrice({
        billingMode: '动态计费',
        headline: '动态计费',
        compact: '动态计费',
      })?.label,
    ).toBe('动态计费');
  });
});

describe('resolveNodeButtonPrice', () => {
  const perSecondSummary = {
    billingMode: '任务按秒计费',
    headline: '15 – 25 积分 / 秒',
    compact: '15–25积分/秒',
    tiers: [
      { label: '720p 单价', price: '15 积分 / 秒' },
      { label: '1080p 单价', price: '25 积分 / 秒' },
      { label: '参考视频附加', price: '+10 积分 / 秒' },
    ],
  };

  it.each([
    ['image', '张'],
    ['text', '次'],
    ['video', '条'],
  ] as const)('scales the %s per-%s price by generation count', (mediaType, unit) => {
    const summary = {
      billingMode: `按${unit}计费`,
      headline: `12.5 积分 / ${unit}`,
      compact: `12.5积分/${unit}`,
    };

    expect(resolveNodeButtonPrice(summary, { mediaType })?.label).toBe('12.5 积分');
    expect(resolveNodeButtonPrice(summary, { mediaType, generationCount: 3 })).toEqual({
      label: '37.5 积分',
      detail: `按${unit}计费 · 12.5 积分 / ${unit} × 3 ${unit} · 实际扣费以上游结算为准`,
      estimated: false,
    });
  });

  it('combines selected per-second pricing, known duration and count, and retains the reference surcharge', () => {
    const price = resolveNodeButtonPrice(perSecondSummary, {
      mediaType: 'video',
      resolution: '720P',
      duration: 15,
      hasReferenceVideo: true,
      generationCount: 3,
    });

    expect(price).toEqual({
      label: '675 积分起',
      detail: expect.stringContaining('720p 单价 15 积分 / 秒 × 15 秒 × 3 次'),
      estimated: true,
    });
    expect(price?.detail).toContain('参考视频附加 +10 积分 / 秒');
  });

  it.each([undefined, -1, 0])(
    'preserves the selected unit price at automatic duration %s',
    (duration) => {
      const price = resolveNodeButtonPrice(perSecondSummary, {
        mediaType: 'video',
        resolution: '720p',
        duration,
        generationCount: 3,
        hasReferenceVideo: true,
      });

      expect(price?.label).toBe('15 积分 / 秒');
      expect(price?.detail).toContain('参考视频附加 +10 积分 / 秒');
      expect(price?.estimated).toBe(true);
    },
  );

  it('keeps a unit range when the selected resolution has no exact tier', () => {
    expect(
      resolveNodeButtonPrice(perSecondSummary, {
        mediaType: 'video',
        resolution: 'adaptive',
        duration: 15,
        generationCount: 3,
      })?.label,
    ).toBe('15–25积分/秒');
  });

  it('keeps mixed, token-based, and dynamic prices without inventing a total', () => {
    const options = {
      mediaType: 'video',
      resolution: '720p',
      duration: 15,
      generationCount: 3,
    } as const;
    expect(
      resolveNodeButtonPrice(
        {
          billingMode: '任务计费',
          headline: '550 积分 / 条',
          compact: '550积分/条',
          tiers: [
            { label: '720p 按条', price: '550 积分 / 条' },
            { label: '720p 按秒', price: '20 积分 / 秒' },
          ],
        },
        options,
      )?.label,
    ).toBe('550积分/条');
    expect(
      resolveNodeButtonPrice(
        {
          billingMode: '按量计费',
          headline: '输入 12 积分 · 输出 40 积分 / 1M',
          compact: '12积分/1M',
        },
        { mediaType: 'text', generationCount: 3 },
      )?.label,
    ).toBe('12积分/1M');
    expect(
      resolveNodeButtonPrice(
        { billingMode: '动态计费', headline: '动态计费', compact: '动态计费' },
        options,
      )?.label,
    ).toBe('动态计费');
  });

  it('returns null for missing prices and keeps the rate when generation count is invalid', () => {
    const options = { mediaType: 'image', generationCount: 0 } as const;
    expect(resolveNodeButtonPrice(undefined, options)).toBeNull();
    expect(
      resolveNodeButtonPrice({ billingMode: '', headline: '', compact: '' }, options),
    ).toBeNull();
    expect(
      resolveNodeButtonPrice(
        { billingMode: '按张计费', headline: '20 积分 / 张', compact: '20积分/张' },
        options,
      )?.label,
    ).toBe('20积分/张');
  });
});
