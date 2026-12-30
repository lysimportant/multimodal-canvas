import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { CredentialEncryptionKeyring } from '@multimodal-canvas/credential-crypto';
import type { AuthService } from './auth-service';
import type { NewApiAccountClient } from './newapi-account-client';
import { NewApiAccountService } from './newapi-account-service';

function makeFixture(metricsImpl: ReturnType<typeof vi.fn>) {
  const keyring = new CredentialEncryptionKeyring({
    currentSecret: 'synthetic-metrics-keyring',
  });
  const encryptedApiKey = keyring.encrypt('sk-group-secret');
  const now = new Date();
  const identity = {
    id: 'identity-1',
    userId: 'user-1',
    issuer: 'https://newapi.example',
    instanceId: 'canvas-1',
    externalUserId: 'ext-1',
    encryptedGrant: keyring.encrypt('grant-secret'),
    grantId: 'grant-1',
    status: 'active',
    expiresAt: new Date(now.getTime() + 3600_000),
    syncedAt: now,
    updatedAt: now,
    syncError: null,
  };
  const groupBinding = {
    id: 'binding-1',
    identityId: 'identity-1',
    group: '视频分组',
    credentialId: '11111111-1111-4111-8111-111111111111',
    status: 'active',
    error: null,
    syncedAt: now,
    credential: { encryptedApiKey },
    catalog: {
      models: [
        {
          id: 'seedance-2.5-official',
          name: 'seedance-2.5-official',
          description: '官方 Seedance 2.5 视频生成模型',
          media_type: 'video',
          contract: 'newapi-video-v1',
          available: true,
          metrics_1h: {
            window_hours: 1,
            request_count: 10,
            success_rate: 80,
            avg_latency_ms: 90000,
          },
        },
      ],
    },
  };
  const prisma = {
    aiCredential: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
    newApiIdentity: { findUnique: vi.fn(async () => identity) },
    newApiGroupBinding: { findMany: vi.fn(async () => [groupBinding]) },
  } as unknown as PrismaClient;
  const client = {
    issuer: 'https://newapi.example',
    options: { instanceId: 'canvas-1' },
    metrics: metricsImpl,
  } as unknown as NewApiAccountClient;
  const service = new NewApiAccountService({
    prisma,
    client,
    keyring,
    auth: {} as AuthService,
    webUrl: 'https://canvas.example',
  });
  return { service, metricsImpl };
}

describe('NewApiAccountService model description & metrics1h', () => {
  it('prefers live /v1/canvas/metrics and caches per group for 60s', async () => {
    const metricsImpl = vi.fn(async () => ({
      window_hours: 1,
      models: {
        'seedance-2.5-official': {
          window_hours: 1,
          request_count: 42,
          success_rate: 95.24,
          avg_latency_ms: 68000,
        },
      },
    }));
    const { service } = makeFixture(metricsImpl);

    const first = await service.models('user-1', 'video');
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      id: 'seedance-2.5-official',
      description: '官方 Seedance 2.5 视频生成模型',
      metrics1h: {
        windowHours: 1,
        requestCount: 42,
        successRate: 95.24,
        avgLatencyMs: 68000,
      },
    });

    const second = await service.models('user-1', 'video');
    expect(second[0]?.metrics1h?.requestCount).toBe(42);
    expect(metricsImpl).toHaveBeenCalledTimes(1);
    expect(metricsImpl).toHaveBeenCalledWith('sk-group-secret');
  });

  it('falls back softly to catalog metrics_1h when /v1/canvas/metrics fails', async () => {
    const metricsImpl = vi.fn(async () => {
      throw new Error('404 Not Found');
    });
    const { service } = makeFixture(metricsImpl);

    const models = await service.models('user-1', 'video');
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      id: 'seedance-2.5-official',
      description: '官方 Seedance 2.5 视频生成模型',
      metrics1h: {
        windowHours: 1,
        requestCount: 10,
        successRate: 80,
        avgLatencyMs: 90000,
      },
    });

    await service.models('user-1', 'video');
    expect(metricsImpl).toHaveBeenCalledTimes(1);
  });
});
