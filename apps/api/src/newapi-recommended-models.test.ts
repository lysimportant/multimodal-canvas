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
    });
    expect(parsed.models[1]?.recommended).toBeUndefined();
    expect(parsed.models[1]?.recommended_order).toBeUndefined();
  });
});
