import { describe, expect, it } from 'vitest';

import { accountCatalogSchema } from './newapi-account-client';

describe('accountCatalogSchema recommended fields', () => {
  it('保留 New API 目录中的 recommended 与 recommended_order 字段', () => {
    const parsed = accountCatalogSchema.parse({
      models: [
        {
          id: 'happywan-fixed',
          name: 'happywan-fixed',
          media_type: 'video',
          contract: 'newapi-video-v1',
          available: true,
          recommended: true,
          recommended_order: 0,
          pricing_summary: {
            billing_mode: '按条计费',
            headline: '¥3.5 – ¥12 / 条',
            compact: '¥3.5–12/条',
            tiers: [
              { label: '480p', price: '¥3.5 / 条' },
              { label: '720p', price: '¥5.5 / 条' },
              { label: '1080p', price: '¥12 / 条' },
            ],
            note: '参考视频附加 ¥0.13 – ¥0.31 / 秒',
          },
        },
        {
          id: 'plain-video',
          media_type: 'video',
          contract: 'newapi-video-v1',
          available: true,
        },
      ],
    });

    expect(parsed.models[0]).toMatchObject({
      id: 'happywan-fixed',
      recommended: true,
      recommended_order: 0,
      pricing_summary: {
        billing_mode: '按条计费',
        headline: '¥3.5 – ¥12 / 条',
        compact: '¥3.5–12/条',
        tiers: [
          { label: '480p', price: '¥3.5 / 条' },
          { label: '720p', price: '¥5.5 / 条' },
          { label: '1080p', price: '¥12 / 条' },
        ],
        note: '参考视频附加 ¥0.13 – ¥0.31 / 秒',
      },
    });
    expect(parsed.models[1]?.recommended).toBeUndefined();
    expect(parsed.models[1]?.recommended_order).toBeUndefined();
    expect(parsed.models[1]?.pricing_summary).toBeUndefined();
  });

  it('保留目录顶层 catalog_version 与模型 maintenance 字段', () => {
    const parsed = accountCatalogSchema.parse({
      catalog_version: 'abc123def456',
      models: [
        {
          id: 'maint-video',
          media_type: 'video',
          contract: 'newapi-video-v1',
          available: false,
          unavailable_reason: 'model_maintenance',
          maintenance: true,
        },
      ],
    });
    expect(parsed.catalog_version).toBe('abc123def456');
    expect(parsed.models[0]).toMatchObject({
      id: 'maint-video',
      available: false,
      unavailable_reason: 'model_maintenance',
      maintenance: true,
    });
  });
});
