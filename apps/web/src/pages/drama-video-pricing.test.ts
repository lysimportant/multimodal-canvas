import { describe, expect, it } from 'vitest';

import { resolveDramaVideoButtonPrice, resolveImageStudioButtonPrice } from './drama-video-pricing';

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
