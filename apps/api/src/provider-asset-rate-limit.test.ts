import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createProviderAssetAccessToken,
  PROVIDER_ASSET_ACCESS_TTL_SECONDS,
  providerAssetAccessPath,
} from '@multimodal-canvas/credential-crypto';

import { buildApp } from './fixtures/test-app';
import { PROVIDER_ASSET_READ_RATE_LIMIT } from './provider-asset-routes';

const SECRET = 'synthetic-provider-asset-rate-limit-secret';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('provider asset read rate limit', () => {
  it('默认探测限流保持 120', () => {
    expect(PROVIDER_ASSET_READ_RATE_LIMIT).toBe(120);
  });

  it('无效令牌请求仍按 PROVIDER_ASSET_READ_RATE_LIMIT 限流并返回 429 与 Retry-After', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    vi.stubEnv('ASSET_ACCESS_URL_SECRET', SECRET);
    vi.stubEnv('PROVIDER_ASSET_READ_RATE_LIMIT', '2');
    const app = buildApp({ logger: false });
    const url = '/v1/provider-assets/asset-1/versions/1/content?access_token=invalid';
    try {
      const first = await app.inject({ method: 'GET', url });
      const second = await app.inject({ method: 'GET', url });
      const third = await app.inject({ method: 'GET', url });

      expect(first.statusCode).toBe(401);
      expect(second.statusCode).toBe(401);
      expect(third.statusCode).toBe(429);
      expect(third.headers['retry-after']).toBeDefined();
      expect(third.json()).toMatchObject({
        code: 'provider_asset_rate_limit_exceeded',
      });
    } finally {
      await app.close();
    }
  });

  it('合法签名令牌完全绕过限流，即使限流设为 1 也不会返回 429', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    vi.stubEnv('ASSET_ACCESS_URL_SECRET', SECRET);
    vi.stubEnv('PROVIDER_ASSET_READ_RATE_LIMIT', '1');
    const app = buildApp({ logger: false });
    const token = createProviderAssetAccessToken(
      {
        assetId: 'asset/provider-1',
        version: 2,
        projectId: 'project-1',
        ownerId: 'owner-1',
        expiresAt: Date.now() + PROVIDER_ASSET_ACCESS_TTL_SECONDS * 1000,
      },
      SECRET,
    );
    const url = `${providerAssetAccessPath('asset/provider-1', 2)}?access_token=${encodeURIComponent(token)}`;
    try {
      for (let i = 0; i < 5; i += 1) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode).not.toBe(429);
        expect(response.headers['x-ratelimit-limit']).toBeUndefined();
      }
    } finally {
      await app.close();
    }
  });

  it('合法签名但资产路径不匹配的请求仍被计入限流', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    vi.stubEnv('ASSET_ACCESS_URL_SECRET', SECRET);
    vi.stubEnv('PROVIDER_ASSET_READ_RATE_LIMIT', '1');
    const app = buildApp({ logger: false });
    const token = createProviderAssetAccessToken(
      {
        assetId: 'asset-a',
        version: 1,
        projectId: 'project-1',
        ownerId: 'owner-1',
        expiresAt: Date.now() + PROVIDER_ASSET_ACCESS_TTL_SECONDS * 1000,
      },
      SECRET,
    );
    const wrongUrl = `/v1/provider-assets/asset-b/versions/1/content?access_token=${encodeURIComponent(token)}`;
    try {
      const first = await app.inject({ method: 'GET', url: wrongUrl });
      const second = await app.inject({ method: 'GET', url: wrongUrl });

      expect(first.statusCode).toBe(401);
      expect(second.statusCode).toBe(429);
      expect(second.json()).toMatchObject({
        code: 'provider_asset_rate_limit_exceeded',
      });
    } finally {
      await app.close();
    }
  });

  it('PROVIDER_ASSET_READ_RATE_LIMIT=0 可关闭探测限流', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    vi.stubEnv('ASSET_ACCESS_URL_SECRET', SECRET);
    vi.stubEnv('PROVIDER_ASSET_READ_RATE_LIMIT', '0');
    const app = buildApp({ logger: false });
    const url = '/v1/provider-assets/asset-1/versions/1/content?access_token=invalid';
    try {
      for (let i = 0; i < 4; i += 1) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode).toBe(401);
      }
    } finally {
      await app.close();
    }
  });
});
