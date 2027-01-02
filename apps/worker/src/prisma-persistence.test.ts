import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, Prisma } from '@prisma/client';

import {
  nodeTimingDuration,
  runResultSchema,
  runSnapshotSchema,
  type NodeTiming,
  type PromptDocument,
  type ProviderJob,
  type RequestPromptRecord,
} from '@multimodal-canvas/domain';

import {
  databaseRunId,
  stableRequestPromptRecordId,
  WorkerPrismaRunPersistence,
} from './prisma-persistence';

const runId = 'run_worker_usage_1';
const databaseId = databaseRunId(runId);

afterEach(() => vi.unstubAllEnvs());

describe('Worker 持久取消意图', () => {
  it('outbox 取消即使 Run 被写回处理中也仍然有效', async () => {
    const run = { findUnique: vi.fn(async () => ({ status: 'PROCESSING' })) };
    const runOutbox = { findUnique: vi.fn(async () => ({ payload: { cancelRequested: true } })) };
    const persistence = new WorkerPrismaRunPersistence({ run, runOutbox } as never);
    await expect(persistence.isCancellationRequested(runId)).resolves.toBe(true);
    expect(runOutbox.findUnique).toHaveBeenCalledWith({
      where: { runId },
      select: { payload: true },
    });
    expect(run.findUnique).toHaveBeenCalledWith({
      where: { id: databaseId },
      select: { status: true },
    });
  });

  it.each(['CANCEL_REQUESTED', 'CANCELLED', 'PROCESSING'])(
    '兼容无 outbox 的历史任务状态 %s',
    async (status) => {
      const persistence = new WorkerPrismaRunPersistence({
        run: { findUnique: vi.fn(async () => ({ status })) },
        runOutbox: { findUnique: vi.fn(async () => null) },
      } as never);
      await expect(persistence.isCancellationRequested(runId)).resolves.toBe(
        status !== 'PROCESSING',
      );
    },
  );

  it('只有只读恢复的 outbox 可以越过旧取消终态；新取消意图仍生效', async () => {
    let status = 'CANCELLED';
    let payload = { retrieveOnly: true, cancelRequested: false };
    const persistence = new WorkerPrismaRunPersistence({
      run: { findUnique: vi.fn(async () => ({ status })) },
      runOutbox: { findUnique: vi.fn(async () => ({ payload })) },
    } as never);

    await expect(persistence.isCancellationRequested(runId)).resolves.toBe(true);
    await expect(persistence.isCancellationRequested(runId, true)).resolves.toBe(false);
    status = 'CANCEL_REQUESTED';
    await expect(persistence.isCancellationRequested(runId, true)).resolves.toBe(true);
    status = 'CANCELLED';
    payload = { retrieveOnly: true, cancelRequested: true };
    await expect(persistence.isCancellationRequested(runId, true)).resolves.toBe(true);
    payload = { retrieveOnly: false, cancelRequested: false };
    await expect(persistence.isCancellationRequested(runId, true)).resolves.toBe(true);
  });
});

describe('Worker 批量读取运行控制状态', () => {
  it('同一轮合并 32 个 Run，按外部 ID 分流，并为同一 Run 保留两种读取模式', async () => {
    const runIds = Array.from({ length: 32 }, (_, index) => `run_'batch_${index}`);
    const rows = runIds.map((runId, index) => ({
      runId,
      forceInterrupted: index === 0,
      cancelRequested: index > 0 && index % 3 === 0,
      cancelled: index === 1,
      hasRetrieveOnlyOutbox: index === 1,
      hasOutbox: index % 2 === 1,
    }));
    const query = vi.fn().mockResolvedValue(rows.reverse());
    const persistence = new WorkerPrismaRunPersistence({ $queryRaw: query } as never);

    const pending = runIds.map((id) => persistence.getRunControlState(id));
    await Promise.resolve();
    const recovery = runIds.slice(0, 2).map((id) => persistence.getRunControlState(id, true));
    const [regular, retrieveOnly] = await Promise.all([
      Promise.all(pending),
      Promise.all(recovery),
    ]);

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, forceErrorCode, rawIds] = query.mock.calls[0]!;
    expect(Array.isArray(sql)).toBe(true);
    expect(String(sql)).not.toContain(runIds[0]);
    expect(forceErrorCode).toBe('FORCE_INTERRUPTED_BY_USER');
    expect(JSON.parse(rawIds as string)).toEqual(
      runIds.map((id) => ({ runId: id, databaseRunId: databaseRunId(id) })),
    );
    expect(regular).toEqual(
      runIds.map((_, index) => ({
        forceInterrupted: index === 0,
        cancelRequested: index === 1 || (index > 0 && index % 3 === 0),
        hasOutbox: index % 2 === 1,
      })),
    );
    expect(retrieveOnly).toEqual([
      { forceInterrupted: false, cancelRequested: false, hasOutbox: false },
      { forceInterrupted: false, cancelRequested: false, hasOutbox: true },
    ]);
  });

  it('查询在途时另开一批，实例彼此隔离，失败后可以重新读取', async () => {
    const failure = new Error('synthetic database fault');
    let rejectFirst!: (error: Error) => void;
    const firstQuery = new Promise<never>((_resolve, reject) => {
      rejectFirst = reject;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const row = {
      runId,
      forceInterrupted: false,
      cancelRequested: true,
      cancelled: false,
      hasRetrieveOnlyOutbox: false,
      hasOutbox: true,
    };
    const query = vi
      .fn()
      .mockImplementationOnce(() => {
        markStarted();
        return firstQuery;
      })
      .mockResolvedValue([row]);
    const otherQuery = vi
      .fn()
      .mockResolvedValue([{ ...row, cancelRequested: false, hasOutbox: false }]);
    const persistence = new WorkerPrismaRunPersistence({ $queryRaw: query } as never);
    const other = new WorkerPrismaRunPersistence({ $queryRaw: otherQuery } as never);

    const first = persistence.getRunControlState(runId);
    const sameBatch = persistence.getRunControlState(runId, true);
    const failures = Promise.allSettled([first, sameBatch]);
    await started;
    try {
      const [pending, isolated] = await Promise.all([
        persistence.getRunControlState(runId),
        other.getRunControlState(runId),
      ]);
      expect(pending).toEqual({ forceInterrupted: false, cancelRequested: true, hasOutbox: true });
      expect(isolated).toEqual({
        forceInterrupted: false,
        cancelRequested: false,
        hasOutbox: false,
      });
      expect(query).toHaveBeenCalledTimes(2);
      expect(otherQuery).toHaveBeenCalledTimes(1);
    } finally {
      rejectFirst(failure);
    }
    expect(await failures).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'rejected', reason: failure },
    ]);
    await expect(persistence.getRunControlState(runId)).resolves.toMatchObject({
      cancelRequested: true,
    });
    expect(query).toHaveBeenCalledTimes(3);
  });
});

describe('Worker 节点超时设置', () => {
  it('仅按冻结凭据读取所属账号偏好，缺少引用不读取任何账号', async () => {
    const findUnique = vi.fn(async ({ where }: { where: { credentialId: string } }) => {
      if (where.credentialId === 'credential-a')
        return { identity: { preferences: { timeoutMs: 1_800_000 } } };
      if (where.credentialId === 'credential-b')
        return { identity: { preferences: { timeoutMs: 30_000 } } };
      return null;
    });
    const persistence = new WorkerPrismaRunPersistence({
      newApiGroupBinding: { findUnique },
    } as never);
    await expect(persistence.getProviderTimeoutMs({})).resolves.toBeUndefined();
    expect(findUnique).not.toHaveBeenCalled();
    await expect(persistence.getProviderTimeoutMs({ credentialId: 'credential-a' })).resolves.toBe(
      1_800_000,
    );
    await expect(persistence.getProviderTimeoutMs({ credentialId: 'credential-b' })).resolves.toBe(
      30_000,
    );
    await expect(
      persistence.getProviderTimeoutMs({ credentialId: 'missing' }),
    ).resolves.toBeUndefined();
  });

  it('未配置个人超时不继承其他账号或旧平台设置', async () => {
    const findUnique = vi
      .fn()
      .mockResolvedValue({ identity: { preferences: { defaultModels: {} } } });
    const persistence = new WorkerPrismaRunPersistence({
      newApiGroupBinding: { findUnique },
    } as never);
    await expect(
      persistence.getProviderTimeoutMs({ credentialId: 'credential-a' }),
    ).resolves.toBeUndefined();
  });

  it.each([0, 999, 2_147_483_648, '1800000'])('拒绝非法持久化超时 %s', async (timeoutMs) => {
    const persistence = new WorkerPrismaRunPersistence({
      newApiGroupBinding: {
        findUnique: vi.fn().mockResolvedValue({ identity: { preferences: { timeoutMs } } }),
      },
    } as never);
    await expect(
      persistence.getProviderTimeoutMs({ credentialId: 'credential-a' }),
    ).rejects.toThrow('Provider timeout');
  });
});

describe('WorkerPrismaRunPersistence retry recovery', () => {
  it('updates the stable local provider job when a callback adds its platform ID', async () => {
    const upsert = vi.fn(async (args) => args);
    const prisma = { providerJob: { upsert } };
    const persistence = new WorkerPrismaRunPersistence(prisma as never);
    const queuedProviderJob = {
      id: 'provider_job_retry',
      provider: 'newapi',
      status: 'queued' as const,
      progress: 0,
      createdAt: '2026-08-26T00:00:00.000Z',
      updatedAt: '2026-08-26T00:00:00.000Z',
    };

    await persistence.upsertProviderJob({ runId, providerJob: queuedProviderJob });
    await persistence.upsertProviderJob({
      runId,
      providerJob: {
        ...queuedProviderJob,
        platformJobId: 'platform-video-42',
        status: 'running',
        progress: 60,
        updatedAt: '2026-08-26T00:01:00.000Z',
      },
    });

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ where: { id: expect.any(String) } }),
    );
    expect(upsert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: expect.any(String) },
        update: expect.objectContaining({ runId: databaseId, platformJobId: 'platform-video-42' }),
      }),
    );
    expect(upsert.mock.calls[1]?.[0]?.where).toEqual(upsert.mock.calls[0]?.[0]?.where);
    expect(upsert.mock.calls[0]?.[0]?.create).not.toHaveProperty('platformJobId');
  });

  it('reassociates a reused platform task with a retry run after the local-ID insert conflicts', async () => {
    const uniqueError = Object.assign(new Error('unique'), { code: 'P2002' });
    const upsert = vi.fn().mockRejectedValueOnce(uniqueError).mockResolvedValueOnce({});
    const persistence = new WorkerPrismaRunPersistence({ providerJob: { upsert } } as never);
    const retryRunId = 'run_worker_usage_retry';

    await persistence.upsertProviderJob({
      runId: retryRunId,
      providerJob: {
        id: 'provider_job_retry_new',
        provider: 'newapi',
        platformJobId: 'platform-video-42',
        status: 'running',
        progress: 60,
        createdAt: '2026-08-26T00:00:00.000Z',
        updatedAt: '2026-08-26T00:01:00.000Z',
      },
    });

    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ where: { id: expect.any(String) } }),
    );
    expect(upsert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          provider_platformJobId: {
            provider: 'newapi',
            platformJobId: 'platform-video-42',
          },
        },
        update: expect.objectContaining({ runId: databaseRunId(retryRunId), progress: 60 }),
      }),
    );
  });

  it('returns the latest durable platform task for a predecessor run', async () => {
    const createdAt = new Date('2026-08-26T00:00:00.000Z');
    const updatedAt = new Date('2026-08-26T00:01:00.000Z');
    const prisma = {
      providerJob: {
        findFirst: vi.fn(async () => ({
          id: 'db-provider-job',
          runId: databaseId,
          provider: 'newapi',
          platformJobId: 'platform-video-42',
          status: 'FAILED',
          progress: 87,
          payload: { contract: 'newapi-video-v1', phase: 'polling' },
          createdAt,
          updatedAt,
        })),
      },
    };
    const persistence = new WorkerPrismaRunPersistence(prisma as never);

    await expect(persistence.findProviderJobByRunId(runId)).resolves.toMatchObject({
      provider: 'newapi',
      platformJobId: 'platform-video-42',
      status: 'failed',
      progress: 87,
      payload: { contract: 'newapi-video-v1', phase: 'polling' },
      createdAt: createdAt.toISOString(),
      updatedAt: updatedAt.toISOString(),
    });
    expect(prisma.providerJob.findFirst).toHaveBeenCalledWith({
      where: { runId: databaseId, platformJobId: { not: null } },
      orderBy: { updatedAt: 'desc' },
    });
  });

  it.each([
    ['根任务', `provider_job_${runId}`, 'node_target'],
    ['上游节点', `provider_job_${runId}_node_upstream`, 'node_upstream'],
  ])('恢复%s的原始本地身份，不把上游拒绝误认作新的请求', async (_label, id, nodeId) => {
    const now = '2026-09-29T00:00:00.000Z';
    const providerJob: ProviderJob = {
      id,
      provider: 'newapi',
      status: 'failed',
      progress: 0,
      payload: { workflowNodeId: nodeId, sendStatus: 'failed', error: '模型不支持当前端点' },
      createdAt: now,
      updatedAt: now,
    };
    const upsert = vi.fn(async (input: { create: unknown }) => input.create);
    const findMany = vi.fn();
    const persistence = new WorkerPrismaRunPersistence({
      providerJob: { upsert, findMany },
    } as never);
    const stored = await persistence.upsertProviderJob({ runId, providerJob });
    findMany.mockResolvedValue([stored]);

    await expect(persistence.findProviderJobsByRunId(runId)).resolves.toEqual([providerJob]);
  });

  it('returns synchronous completed jobs and asynchronous tasks for workflow recovery', async () => {
    const createdAt = new Date('2026-08-27T00:00:00.000Z');
    const updatedAt = new Date('2026-08-27T00:01:00.000Z');
    const findMany = vi.fn(async () => [
      {
        provider: 'newapi',
        platformJobId: null,
        status: 'SUCCEEDED',
        progress: 100,
        payload: {
          workflowNodeId: 'node_text',
          result: {
            provider: 'newapi',
            model: 'text-model',
            mediaType: 'text',
            targetNodeId: 'node_text',
            asset: { assetId: 'asset_text', mimeType: 'text/plain' },
          },
        },
        createdAt,
        updatedAt,
      },
      {
        provider: 'newapi',
        platformJobId: 'platform-image-1',
        status: 'RUNNING',
        progress: 42,
        payload: { workflowNodeId: 'node_image', phase: 'polling' },
        createdAt,
        updatedAt,
      },
      {
        provider: 'newapi',
        platformJobId: 'platform-video-1',
        status: 'SUBMITTED',
        progress: 5,
        payload: { workflowNodeId: 'node_video', phase: 'submitted' },
        createdAt,
        updatedAt,
      },
    ]);
    const persistence = new WorkerPrismaRunPersistence({ providerJob: { findMany } } as never);

    const recoveredJobs = await persistence.findProviderJobsByRunId(runId);

    expect(recoveredJobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'succeeded',
          payload: expect.objectContaining({
            workflowNodeId: 'node_text',
            result: expect.objectContaining({
              targetNodeId: 'node_text',
              asset: { assetId: 'asset_text', mimeType: 'text/plain' },
            }),
          }),
        }),
        expect.objectContaining({
          platformJobId: 'platform-image-1',
          payload: { workflowNodeId: 'node_image', phase: 'polling' },
        }),
        expect.objectContaining({
          platformJobId: 'platform-video-1',
          payload: { workflowNodeId: 'node_video', phase: 'submitted' },
        }),
      ]),
    );
    expect(
      recoveredJobs.find((job) => job.payload?.workflowNodeId === 'node_text'),
    ).not.toHaveProperty('platformJobId');
    expect(findMany).toHaveBeenCalledWith({
      where: { runId: databaseId },
      orderBy: { updatedAt: 'desc' },
    });
  });

  it('keeps singular retry recovery restricted to asynchronous platform tasks', async () => {
    const findFirst = vi.fn(async () => null);
    const persistence = new WorkerPrismaRunPersistence({ providerJob: { findFirst } } as never);

    await expect(persistence.findProviderJobByRunId(runId)).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledWith({
      where: { runId: databaseId, platformJobId: { not: null } },
      orderBy: { updatedAt: 'desc' },
    });
  });
});

describe('WorkerPrismaRunPersistence run result persistence', () => {
  it('writes a versioned asset on success and a diagnostic error on failure', async () => {
    const update = vi.fn(async (args) => args);
    const persistence = new WorkerPrismaRunPersistence({
      run: { findUnique: vi.fn(async () => null), update },
    } as never);
    const result = {
      provider: 'newapi',
      summary: 'synthetic text result',
      targetNodeId: 'node_text',
      mediaType: 'text' as const,
      inputCount: 1,
      asset: {
        assetId: 'asset_text_persisted',
        version: 3,
        mimeType: 'text/plain',
      },
    };

    await persistence.updateRun({
      runId,
      status: 'succeeded',
      result,
    });
    await persistence.updateRun({
      runId,
      status: 'failed',
      error: 'synthetic provider failure',
    });

    expect(update).toHaveBeenNthCalledWith(1, {
      where: { id: databaseId },
      data: { status: 'SUCCEEDED', result, error: Prisma.DbNull },
    });
    expect(update).toHaveBeenNthCalledWith(2, {
      where: { id: databaseId },
      data: { status: 'FAILED', error: { message: 'synthetic provider failure' } },
    });
  });

  it('writes the archiving stage as its own durable status', async () => {
    const update = vi.fn(async (args) => args);
    const persistence = new WorkerPrismaRunPersistence({
      run: { findUnique: vi.fn(async () => null), update },
    } as never);

    await persistence.updateRun({ runId, status: 'archiving' });

    expect(update).toHaveBeenCalledWith({
      where: { id: databaseId },
      data: { status: 'ARCHIVING' },
    });
  });
});

describe('WorkerPrismaRunPersistence credential snapshots', () => {
  const encryptionSecret = 'worker-test-encryption-secret';
  const credentialId = '123e4567-e89b-12d3-a456-426614174012';

  function encrypt(value: string) {
    const key = createHash('sha256').update(encryptionSecret).digest();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  it('resolves the exact credential id/version and decrypts only at the worker boundary', async () => {
    const findFirst = vi.fn(async () => ({
      baseUrl: 'https://historical.example/v1',
      encryptedApiKey: encrypt('historical-test-key'),
    }));
    const update = vi.fn(async () => undefined);
    const prisma = { aiCredential: { findFirst, update } };
    const persistence = new WorkerPrismaRunPersistence(prisma as never, encryptionSecret);

    await expect(
      persistence.getProviderCredentials({ credentialId, credentialVersion: 7 }),
    ).resolves.toEqual({
      baseUrl: 'https://historical.example/v1',
      apiKey: 'historical-test-key',
    });
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: credentialId, version: 7, projectId: null },
      select: {
        baseUrl: true,
        provider: true,
        encryptedApiKey: true,
        encryptionKeyId: true,
        updatedAt: true,
      },
    });
    expect(update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: credentialId, version: 7 }),
      data: expect.objectContaining({ encryptionKeyId: 'default' }),
    });
  });

  it('解密 GlobalStore 冻结版本时同时返回供应商，防止误用 OpenAI 协议', async () => {
    const findFirst = vi.fn(async () => ({
      baseUrl: 'https://globalstore.example/kyyReactApiServer/v2/model-center',
      provider: 'globalstore',
      encryptedApiKey: encrypt('synthetic-globalstore-key'),
    }));
    const persistence = new WorkerPrismaRunPersistence(
      { aiCredential: { findFirst, update: vi.fn(async () => undefined) } } as never,
      encryptionSecret,
    );
    await expect(
      persistence.getProviderCredentials({ credentialId, credentialVersion: 2 }),
    ).resolves.toEqual({
      baseUrl: 'https://globalstore.example/kyyReactApiServer/v2/model-center',
      provider: 'globalstore',
      apiKey: 'synthetic-globalstore-key',
    });
  });

  it('re-encrypts a legacy snapshot with the current deployment key before returning it', async () => {
    vi.stubEnv('AI_CREDENTIAL_ENCRYPTION_KEY_ID', 'current');
    vi.stubEnv(
      'AI_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS',
      JSON.stringify({ retired: encryptionSecret }),
    );
    const findFirst = vi.fn(async () => ({
      baseUrl: 'https://historical.example/v1',
      encryptedApiKey: encrypt('historical-test-key'),
      encryptionKeyId: null,
    }));
    const update = vi.fn(async () => undefined);
    const persistence = new WorkerPrismaRunPersistence(
      { aiCredential: { findFirst, update } } as never,
      'current-encryption-secret',
    );

    await expect(
      persistence.getProviderCredentials({ credentialId, credentialVersion: 7 }),
    ).resolves.toEqual({
      baseUrl: 'https://historical.example/v1',
      apiKey: 'historical-test-key',
    });
    expect(update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: credentialId, version: 7 }),
      data: expect.objectContaining({ encryptionKeyId: 'current' }),
    });
    expect(JSON.stringify(update.mock.calls)).not.toContain('historical-test-key');
  });

  it('fails closed when legacy credential rotation cannot be persisted', async () => {
    const findFirst = vi.fn(async () => ({
      baseUrl: 'https://historical.example/v1',
      encryptedApiKey: encrypt('historical-test-key'),
    }));
    const persistence = new WorkerPrismaRunPersistence(
      { aiCredential: { findFirst } } as never,
      encryptionSecret,
    );

    await expect(
      persistence.getProviderCredentials({ credentialId, credentialVersion: 7 }),
    ).rejects.toThrow('AI credential rotation requires a durable credential update method');
  });

  it('并发写回被拒绝时不返回凭据且不泄露底层诊断', async () => {
    const updatedAt = new Date('2026-09-01T00:00:00.000Z');
    const ciphertext = encrypt('synthetic-rotation-key');
    const findFirst = vi.fn(async () => ({
      baseUrl: 'https://historical.example/v1',
      encryptedApiKey: ciphertext,
      encryptionKeyId: null,
      updatedAt,
    }));
    const update = vi.fn().mockRejectedValue(new Error(`sensitive diagnostic ${ciphertext}`));
    const persistence = new WorkerPrismaRunPersistence(
      { aiCredential: { findFirst, update } } as never,
      encryptionSecret,
    );
    await expect(
      persistence.getProviderCredentials({ credentialId, credentialVersion: 7 }),
    ).rejects.toThrow('AI credential rotation could not be persisted');
    expect(update).toHaveBeenCalledWith({
      where: {
        id: credentialId,
        version: 7,
        encryptedApiKey: ciphertext,
        encryptionKeyId: null,
        updatedAt,
      },
      data: { encryptedApiKey: expect.any(String), encryptionKeyId: 'default', updatedAt },
    });
  });

  it('does not query or fall back when the snapshot reference is incomplete', async () => {
    const findFirst = vi.fn();
    const persistence = new WorkerPrismaRunPersistence(
      { aiCredential: { findFirst } } as never,
      encryptionSecret,
    );

    await expect(persistence.getProviderCredentials({ credentialId })).resolves.toBeUndefined();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('读取轮换前的完整版本并重加密历史密文，缺失版本不回退当前 Key', async () => {
    const previous = {
      id: 'rotation',
      baseUrl: 'https://historical.example/v1',
      encryptedApiKey: encrypt('synthetic-before-rotation'),
      encryptionKeyId: null,
      completedAt: new Date(),
    };
    const findUnique = vi.fn(async () => previous as typeof previous | null);
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const persistence = new WorkerPrismaRunPersistence(
      {
        aiCredential: { findFirst: vi.fn(async () => null) },
        newApiCredentialRotation: { findUnique, updateMany },
      } as never,
      encryptionSecret,
    );
    await expect(
      persistence.getProviderCredentials({ credentialId, credentialVersion: 7 }),
    ).resolves.toEqual({ baseUrl: previous.baseUrl, apiKey: 'synthetic-before-rotation' });
    expect(findUnique).toHaveBeenCalledWith({
      where: { credentialId_fromVersion: { credentialId, fromVersion: 7 } },
    });
    expect(updateMany).toHaveBeenCalledOnce();
    findUnique.mockResolvedValueOnce(null);
    await expect(
      persistence.getProviderCredentials({ credentialId, credentialVersion: 6 }),
    ).resolves.toBeUndefined();
    updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      persistence.getProviderCredentials({ credentialId, credentialVersion: 7 }),
    ).rejects.toThrow('history encryption could not be persisted');
  });

  it('fails clearly when the shared encryption secret is unavailable', async () => {
    const findFirst = vi.fn();
    const persistence = new WorkerPrismaRunPersistence(
      { aiCredential: { findFirst } } as never,
      '',
    );

    await expect(
      persistence.getProviderCredentials({ credentialId, credentialVersion: 1 }),
    ).rejects.toThrow('AI_CREDENTIAL_ENCRYPTION_KEY');
    expect(findFirst).not.toHaveBeenCalled();
  });
});

/** 请求提示词记录的可控内存存储，复现主键幂等、列默认值与状态单调写入。 */
function createRequestPromptStore() {
  const rows = new Map<string, Record<string, unknown>>();
  const create = vi.fn(async (args: { data: Record<string, unknown> }) => {
    // Prisma 会为未提供的可空列写入 NULL，内存存储必须保持同样的列形状。
    const row = {
      assetId: null,
      assetVersion: null,
      summary: null,
      summarySource: null,
      ...args.data,
    };
    rows.set(String(args.data.id), row);
    return row;
  });
  const update = vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
    const next = { ...rows.get(args.where.id), ...args.data };
    rows.set(args.where.id, next);
    return next;
  });
  const prisma = {
    runRequestPrompt: {
      findUnique: vi.fn(async (args: { where: { id: string } }) => rows.get(args.where.id) ?? null),
      create,
      update,
    },
  };
  return { rows, create, update, persistence: new WorkerPrismaRunPersistence(prisma as never) };
}

function requestPromptRecord(overrides: Partial<RequestPromptRecord> = {}): RequestPromptRecord {
  return {
    schemaVersion: 1,
    runId,
    nodeId: 'node_image',
    attempt: 1,
    requestIdentity: 'POST /images/generations#1',
    provider: 'newapi',
    modelAlias: 'grok-image-1',
    credentialId: '123e4567-e89b-12d3-a456-426614174012',
    credentialVersion: 3,
    mediaType: 'image',
    format: 'plain',
    parts: [{ order: 0, text: '月白布衫，青裙' }],
    resources: [
      {
        assetId: 'asset_source',
        assetVersion: 2,
        role: 'imageEdit',
        sortOrder: 0,
        mediaType: 'image',
      },
    ],
    sendStatus: 'pending',
    createdAt: '2026-09-17T10:00:00.000Z',
    ...overrides,
  };
}

describe('WorkerPrismaRunPersistence 请求提示词记录', () => {
  it('发送前按记录身份落库，只保存身份与文本字段', async () => {
    const { persistence, create } = createRequestPromptStore();
    const record = requestPromptRecord();

    const stored = await persistence.upsertRequestPromptRecord({ record });

    const data = create.mock.calls[0]?.[0]?.data;
    expect(data).toMatchObject({
      id: stableRequestPromptRecordId(record),
      runId: databaseId,
      requestRunId: runId,
      nodeId: 'node_image',
      attempt: 1,
      requestIdentity: 'POST /images/generations#1',
      schemaVersion: 1,
      provider: 'newapi',
      modelAlias: 'grok-image-1',
      credentialId: '123e4567-e89b-12d3-a456-426614174012',
      credentialVersion: 3,
      mediaType: 'IMAGE',
      format: 'plain',
      parts: [{ order: 0, text: '月白布衫，青裙' }],
      negativeText: null,
      resources: [
        {
          assetId: 'asset_source',
          assetVersion: 2,
          role: 'imageEdit',
          sortOrder: 0,
          mediaType: 'image',
        },
      ],
      sendStatus: 'pending',
      createdAt: new Date('2026-09-17T10:00:00.000Z'),
    });
    // 结果身份只有在归档完成后才补写，发送前保持未绑定。
    expect(stored).toMatchObject({ assetId: null, assetVersion: null });
    // 原始 HTTP body、base64 与签名 URL 不会成为列值。
    expect(Object.keys(data ?? {})).not.toEqual(
      expect.arrayContaining(['body', 'requestBody', 'contentUrl', 'dataUrl']),
    );
  });

  it('同一身份键重放不新增行、不覆盖已落库状态', async () => {
    const { persistence, create, update, rows } = createRequestPromptStore();
    const record = requestPromptRecord();

    const first = await persistence.upsertRequestPromptRecord({ record });
    await persistence.recordRequestPromptOutcome({
      identity: record,
      sendStatus: 'sent',
      assetId: 'asset_result',
      assetVersion: 4,
    });
    const replayed = await persistence.upsertRequestPromptRecord({
      record: { ...record, sendStatus: 'pending', parts: [{ order: 0, text: '被改写的文本' }] },
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ sendStatus: 'pending' }) }),
    );
    expect(replayed).toMatchObject({
      sendStatus: 'sent',
      assetId: 'asset_result',
      assetVersion: 4,
    });
    expect(first).toMatchObject({ sendStatus: 'pending' });
    expect(rows.get(stableRequestPromptRecordId(record))).toMatchObject({
      parts: [{ order: 0, text: '月白布衫，青裙' }],
      sendStatus: 'sent',
    });
  });

  it('并发创建冲突时读取既有行，不产生第二条记录', async () => {
    const existing = { id: stableRequestPromptRecordId(requestPromptRecord()), sendStatus: 'sent' };
    const create = vi.fn().mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    const findUnique = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    const persistence = new WorkerPrismaRunPersistence({
      runRequestPrompt: { findUnique, create, update: vi.fn() },
    } as never);

    await expect(
      persistence.upsertRequestPromptRecord({ record: requestPromptRecord() }),
    ).resolves.toEqual(existing);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('第二个 attempt 与同一次执行的不同节点产生独立记录', async () => {
    const { persistence, create } = createRequestPromptStore();

    await persistence.upsertRequestPromptRecord({ record: requestPromptRecord() });
    await persistence.upsertRequestPromptRecord({ record: requestPromptRecord({ attempt: 2 }) });
    await persistence.upsertRequestPromptRecord({
      record: requestPromptRecord({ nodeId: 'node_upstream' }),
    });

    const ids = create.mock.calls.map((call) => String(call[0]?.data.id));
    expect(new Set(ids).size).toBe(3);
    expect(ids).toEqual([
      stableRequestPromptRecordId(requestPromptRecord()),
      stableRequestPromptRecordId(requestPromptRecord({ attempt: 2 })),
      stableRequestPromptRecordId(requestPromptRecord({ nodeId: 'node_upstream' })),
    ]);
  });

  it('只把 pending 推进到可观测终态，迟到的重复事件不改写终态', async () => {
    const { persistence } = createRequestPromptStore();
    const record = requestPromptRecord();
    await persistence.upsertRequestPromptRecord({ record });

    await persistence.recordRequestPromptOutcome({ identity: record, sendStatus: 'sent' });
    await persistence.recordRequestPromptOutcome({ identity: record, sendStatus: 'unknown' });

    const stored = await persistence.upsertRequestPromptRecord({ record });
    expect(stored).toMatchObject({ sendStatus: 'sent' });
  });

  it('归档后把结果身份绑定到本次执行的记录，且只绑定一次', async () => {
    const { persistence } = createRequestPromptStore();
    const record = requestPromptRecord();
    await persistence.upsertRequestPromptRecord({ record });

    await persistence.recordRequestPromptOutcome({
      identity: record,
      sendStatus: 'sent',
      assetId: 'asset_result_v1',
      assetVersion: 2,
    });
    await persistence.recordRequestPromptOutcome({
      identity: record,
      sendStatus: 'sent',
      assetId: 'asset_other',
      assetVersion: 9,
    });

    await expect(persistence.upsertRequestPromptRecord({ record })).resolves.toMatchObject({
      sendStatus: 'sent',
      assetId: 'asset_result_v1',
      assetVersion: 2,
    });
  });

  it('缺少结果版本时不写入孤立的结果 ID，也不伪造记录', async () => {
    const { persistence } = createRequestPromptStore();
    const record = requestPromptRecord();
    await persistence.upsertRequestPromptRecord({ record });

    await persistence.recordRequestPromptOutcome({
      identity: record,
      sendStatus: 'sent',
      assetId: 'asset_without_version',
    });
    expect(await persistence.upsertRequestPromptRecord({ record })).toMatchObject({
      assetId: null,
      assetVersion: null,
      sendStatus: 'sent',
    });
    await expect(
      persistence.recordRequestPromptOutcome({
        identity: { ...record, nodeId: 'node_never_stored' },
        sendStatus: 'failed',
      }),
    ).resolves.toBeUndefined();
  });
});

/**
 * 可控的 Run 行存储，复现 nodeTimings 单调合并的读写路径，不连接数据库。
 * @param initialTimings 初始节点时间；允许损坏值以验证读取边界。
 * @param snapshot 数据库冻结快照；缺省模拟历史或缺失快照。
 * @returns 内存状态、调用记录与使用同一状态的持久化适配器。
 */
function createRunTimingStore(initialTimings?: unknown, snapshot?: unknown) {
  const state = { nodeTimings: initialTimings ?? null, snapshot } as Record<string, unknown>;
  const update = vi.fn(async (args: { data: Record<string, unknown> }) => {
    Object.assign(state, args.data);
    return state;
  });
  const findUnique = vi.fn(async () => ({
    nodeTimings: state.nodeTimings,
    snapshot: state.snapshot,
  }));
  const queryRaw = vi.fn(async () => []);
  const prisma = {
    run: { findUnique, update },
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) =>
      run({ $queryRaw: queryRaw, run: { findUnique, update } }),
    ),
  };
  return {
    state,
    update,
    findUnique,
    prisma,
    persistence: new WorkerPrismaRunPersistence(prisma as never),
  };
}

/**
 * 构造独立任务的冻结快照、结构化结果和归档恢复事件，仅使用内存 Prisma 替身。
 * @param kind 独立任务类型；优化来源节点刻意不同于运行目标，防止混淆身份。
 * @returns 可修改的证据及持久状态，用于验证严格恢复条件和拒绝边界。
 */
function createIndependentTimingRecovery(kind: 'reversePrompt' | 'promptOptimization') {
  const nodeId = kind === 'reversePrompt' ? 'node_reverse_prompt' : 'prompt_skill_optimization';
  const source: PromptDocument = {
    version: 1,
    blocks: [
      { type: 'text', text: '参考两张图片绘制近景。' },
      {
        type: 'mention',
        mentionId: 'first',
        assetId: 'asset_first',
        assetVersion: 3,
        mediaType: 'image',
        label: '人物',
      },
      {
        type: 'mention',
        mentionId: 'second',
        assetId: 'asset_second',
        assetVersion: 2,
        mediaType: 'image',
        label: '背景',
      },
    ],
  };
  const snapshot = runSnapshotSchema.parse({
    projectId: 'project_frozen',
    canvasRevision: 1,
    targetNodeId: nodeId,
    modelAlias: 'mock-text',
    parameters: {},
    submittedAt: '2026-09-24T10:00:00.000Z',
    nodes: [
      {
        id: nodeId,
        type: 'text',
        position: { x: 0, y: 0 },
        data: { label: '独立任务', mediaType: 'text', mode: 'generate' },
      },
    ],
    edges: [],
    inputs: [],
    ...(kind === 'reversePrompt'
      ? {
          reversePrompt: { assetId: 'asset_first', assetVersion: 3, automatic: false },
          promptMentions: [
            {
              nodeId,
              mentionId: 'source',
              assetId: 'asset_first',
              assetVersion: 3,
              mediaType: 'image',
              label: '人物',
              blockOrder: 0,
            },
          ],
        }
      : {
          promptOptimization: {
            nodeId: 'user_canvas_node',
            skillId: 'test-skill',
            skillVersion: '1',
            input: source,
          },
        }),
  });
  const result = runResultSchema.parse({
    provider: 'newapi',
    summary: '独立结果已恢复',
    targetNodeId: nodeId,
    mediaType: 'text',
    inputCount: 0,
    ...(kind === 'reversePrompt'
      ? { reversePrompt: { summary: '人物特写', prompt: '以柔光呈现人物和背景。' } }
      : {
          promptOptimization: {
            promptDocument: {
              version: 1,
              blocks: [
                { type: 'text', text: '以柔光呈现人物和背景。' },
                ...structuredClone(source.blocks.filter((block) => block.type === 'mention')),
              ],
            },
          },
        }),
  });
  const initialTiming: NodeTiming = {
    nodeId,
    queuedAt: '2026-09-24T09:59:59.000Z',
    startedAt: '2026-09-24T10:00:00.000Z',
    requestStartedAt: '2026-09-24T10:00:01.000Z',
    requestFinishedAt: '2026-09-24T10:00:02.000Z',
    finishedAt: '2026-09-24T10:00:03.000Z',
    outcome: 'failed',
  };
  const store = createRunTimingStore({ [nodeId]: initialTiming }, snapshot);
  const providerJob: ProviderJob = {
    id: 'synthetic-independent-job',
    provider: 'newapi',
    status: 'succeeded',
    progress: 100,
    createdAt: '2026-09-24T10:00:00.000Z',
    updatedAt: '2026-09-24T10:00:10.000Z',
    payload: { workflowNodeId: nodeId, deliveryState: 'archived', result },
  };
  const input: Parameters<WorkerPrismaRunPersistence['updateRun']>[0] = {
    runId,
    status: 'succeeded',
    result,
    providerJob,
    nodeTimings: {
      [nodeId]: {
        nodeId,
        startedAt: '2026-09-24T10:00:09.000Z',
        finishedAt: '2026-09-24T10:00:10.000Z',
        outcome: 'succeeded',
      },
    },
  };
  return { ...store, nodeId, initialTiming, snapshot, result, providerJob, input };
}

describe.each(['reversePrompt', 'promptOptimization'] as const)(
  'Worker 独立结果恢复 %s',
  (kind) => {
    it('仅数据库冻结任务的已归档结果可修正失败，重复恢复不移动终态且不改快照', async () => {
      const {
        persistence,
        state,
        findUnique,
        update,
        input,
        result,
        snapshot,
        nodeId,
        initialTiming,
      } = createIndependentTimingRecovery(kind);
      const frozen = structuredClone(snapshot);
      expect(result.asset).toBeUndefined();
      await persistence.updateRun(input);
      const recovered = {
        ...initialTiming,
        outcome: 'succeeded',
        finishedAt: '2026-09-24T10:00:10.000Z',
      };
      expect(state.nodeTimings).toEqual({ [nodeId]: recovered });
      expect(findUnique).toHaveBeenCalledWith({
        where: { id: databaseId },
        select: {
          status: true,
          error: true,
          nodeTimings: true,
          snapshot: true,
        },
      });
      expect(state.snapshot).toEqual(frozen);
      expect(update.mock.calls[0]?.[0].data).not.toHaveProperty('snapshot');
      expect(update.mock.calls[0]?.[0].data).not.toHaveProperty('userId');
      await persistence.updateRun({
        ...input,
        nodeTimings: {
          [nodeId]: { nodeId, finishedAt: '2026-09-24T10:01:00.000Z', outcome: 'succeeded' },
        },
      });
      expect(state.nodeTimings).toEqual({ [nodeId]: recovered });
    });

    it.each([
      '缺失快照',
      '损坏快照',
      '普通任务',
      '另一类独立任务',
      '快照目标错位',
      '结果目标错位',
      '结果与工作流共同偏离快照',
      '只有顶层结果',
      '工作流目标错位',
      '任务未成功',
      '未完成归档',
      '只有任意提示词',
      '只有原始 text',
      '空结构化结果',
      '非文字结果',
      '两类结果混用',
      '取消终态',
      '传入失败终态',
    ])('%s不构成独立成功证据', async (failure) => {
      const { persistence, state, input, providerJob, result, snapshot, nodeId, initialTiming } =
        createIndependentTimingRecovery(kind);
      const payload = providerJob.payload!;
      if (failure === '缺失快照') {
        state.snapshot = undefined;
        payload.snapshot = snapshot;
      }
      if (failure === '损坏快照') snapshot.nodes = [];
      if (failure === '普通任务') {
        delete snapshot.reversePrompt;
        delete snapshot.promptOptimization;
        expect(runSnapshotSchema.safeParse(snapshot).success).toBe(true);
      }
      if (failure === '另一类独立任务') {
        const other = createIndependentTimingRecovery(
          kind === 'reversePrompt' ? 'promptOptimization' : 'reversePrompt',
        ).snapshot;
        // 保持结果与工作流目标一致，让拒绝原因仅为冻结任务类型不匹配。
        result.targetNodeId = other.targetNodeId;
        payload.workflowNodeId = other.targetNodeId;
        state.snapshot = other;
        state.nodeTimings = {
          [other.targetNodeId]: { ...initialTiming, nodeId: other.targetNodeId },
        };
        input.nodeTimings = {
          [other.targetNodeId]: { ...input.nodeTimings![nodeId]!, nodeId: other.targetNodeId },
        };
      }
      if (failure === '快照目标错位') snapshot.targetNodeId = 'another_target';
      if (failure === '结果目标错位') result.targetNodeId = 'another_target';
      if (failure === '结果与工作流共同偏离快照') {
        result.targetNodeId = 'another_target';
        payload.workflowNodeId = 'another_target';
        state.nodeTimings = { another_target: { ...initialTiming, nodeId: 'another_target' } };
        input.nodeTimings = {
          another_target: { ...input.nodeTimings![nodeId]!, nodeId: 'another_target' },
        };
        expect(runSnapshotSchema.safeParse(snapshot).success).toBe(true);
      }
      if (failure === '只有顶层结果') delete payload.result;
      if (failure === '工作流目标错位') payload.workflowNodeId = 'another_target';
      if (failure === '任务未成功') providerJob.status = 'failed';
      if (failure === '未完成归档') payload.deliveryState = 'received';
      if (failure === '只有任意提示词' || failure === '只有原始 text') {
        delete result.reversePrompt;
        delete result.promptOptimization;
        Object.assign(
          result,
          failure === '只有任意提示词'
            ? {
                prompt: '任意提示词',
                promptDocument: { version: 1, blocks: [{ type: 'text', text: '任意提示词' }] },
              }
            : { kind: 'text', text: '{"summary":"摘要","prompt":"原文"}' },
        );
      }
      if (failure === '空结构化结果') {
        if (result.reversePrompt) result.reversePrompt.prompt = '  ';
        if (result.promptOptimization)
          result.promptOptimization.promptDocument.blocks = [
            { type: 'text', text: '  ' },
            ...result.promptOptimization.promptDocument.blocks.filter(
              (block) => block.type === 'mention',
            ),
          ];
      }
      if (failure === '非文字结果') result.mediaType = 'image';
      if (failure === '两类结果混用') {
        result.reversePrompt = { summary: '摘要', prompt: '描述' };
        result.promptOptimization = {
          promptDocument: { version: 1, blocks: [{ type: 'text', text: '描述' }] },
        };
      }
      if (failure === '取消终态') initialTiming.outcome = 'cancelled';
      if (failure === '传入失败终态') input.nodeTimings![nodeId]!.outcome = 'failed';
      const unchanged = structuredClone(state.nodeTimings);
      await persistence.updateRun(input);
      expect(state.nodeTimings).toEqual(unchanged);
    });
  },
);

describe('Worker 提示词优化冻结引用', () => {
  it('无资源引用的有效优化也可恢复失败终态', async () => {
    const { persistence, state, input, snapshot, result, nodeId } =
      createIndependentTimingRecovery('promptOptimization');
    snapshot.promptOptimization!.input.blocks = [{ type: 'text', text: '原始提示词' }];
    result.promptOptimization!.promptDocument.blocks = [{ type: 'text', text: '优化后的提示词' }];
    await persistence.updateRun(input);
    expect((state.nodeTimings as Record<string, NodeTiming>)[nodeId]?.outcome).toBe('succeeded');
  });

  it.each(['删除引用', '新增引用', '交换引用', '修改资源', '修改版本', '修改标签', '仅引用无文字'])(
    '%s时不修正失败终态',
    async (failure) => {
      const { persistence, state, input, result, nodeId, initialTiming } =
        createIndependentTimingRecovery('promptOptimization');
      const blocks = result.promptOptimization!.promptDocument.blocks;
      const mention = blocks.find((block) => block.type === 'mention')!;
      if (failure === '删除引用') blocks.pop();
      if (failure === '新增引用')
        blocks.push({ ...mention, mentionId: 'new_mention', assetId: 'foreign_asset' });
      if (failure === '交换引用') [blocks[1], blocks[2]] = [blocks[2]!, blocks[1]!];
      if (failure === '修改资源') mention.assetId = 'foreign_asset';
      if (failure === '修改版本') mention.assetVersion = 99;
      if (failure === '修改标签') mention.label = '被替换的资源';
      if (failure === '仅引用无文字') blocks.shift();
      await persistence.updateRun(input);
      expect(state.nodeTimings).toEqual({ [nodeId]: initialTiming });
    },
  );
});

describe('WorkerPrismaRunPersistence 节点时间单调写入', () => {
  it.each([true, false])(
    '仅持久归档证据(%s)允许修正旧失败终态，成功清理旧错误',
    async (hasArchivedEvidence) => {
      const nodeId = 'node_image';
      const { persistence, state } = createRunTimingStore({
        [nodeId]: {
          nodeId,
          startedAt: '2026-09-24T10:00:00.000Z',
          requestStartedAt: '2026-09-24T10:00:01.000Z',
          requestFinishedAt: '2026-09-24T10:00:02.000Z',
          finishedAt: '2026-09-24T10:00:03.000Z',
          outcome: 'failed',
        },
      });
      const result = {
        provider: 'newapi',
        summary: 'synthetic recovery',
        targetNodeId: nodeId,
        mediaType: 'image' as const,
        inputCount: 0,
        asset: { assetId: 'asset_recovered', version: 1 },
      };
      await persistence.updateRun({ runId, status: 'failed', error: 'first archive error' });
      await persistence.updateRun({ runId, status: 'processing' });
      expect(state.error).toEqual({ message: 'first archive error' });
      await persistence.updateRun({
        runId,
        status: 'succeeded',
        result,
        ...(hasArchivedEvidence
          ? {
              providerJob: {
                id: 'synthetic-job',
                provider: 'newapi',
                status: 'succeeded' as const,
                progress: 100,
                createdAt: '2026-09-24T10:00:00.000Z',
                updatedAt: '2026-09-24T10:00:10.000Z',
                payload: { workflowNodeId: nodeId, deliveryState: 'archived', result },
              },
            }
          : {}),
        nodeTimings: {
          [nodeId]: {
            nodeId,
            startedAt: '2026-09-24T10:00:09.000Z',
            finishedAt: '2026-09-24T10:00:10.000Z',
            outcome: 'succeeded',
          },
        },
      });
      expect(state.error).toBe(Prisma.DbNull);
      expect(state.result).toEqual(result);
      expect((state.nodeTimings as Record<string, unknown>)[nodeId]).toEqual({
        nodeId,
        startedAt: '2026-09-24T10:00:00.000Z',
        requestStartedAt: '2026-09-24T10:00:01.000Z',
        requestFinishedAt: '2026-09-24T10:00:02.000Z',
        finishedAt: hasArchivedEvidence ? '2026-09-24T10:00:10.000Z' : '2026-09-24T10:00:03.000Z',
        outcome: hasArchivedEvidence ? 'succeeded' : 'failed',
      });
    },
  );

  it.each([
    {
      name: '普通文字',
      mediaType: 'text',
      asset: { assetId: 'asset_recovered', version: 1 },
      outcome: 'failed',
      expected: 'succeeded',
    },
    {
      name: '普通视频',
      mediaType: 'video',
      asset: { assetId: 'asset_recovered', version: 1 },
      outcome: 'failed',
      expected: 'succeeded',
    },
    {
      name: '音频既有语义',
      mediaType: 'audio',
      asset: { assetId: 'asset_recovered', version: 1 },
      outcome: 'failed',
      expected: 'succeeded',
    },
    {
      name: '无资产普通文字',
      mediaType: 'text',
      asset: undefined,
      outcome: 'failed',
      expected: 'failed',
    },
    {
      name: '无资产普通图片',
      mediaType: 'image',
      asset: undefined,
      outcome: 'failed',
      expected: 'failed',
    },
    {
      name: '无资产普通视频',
      mediaType: 'video',
      asset: undefined,
      outcome: 'failed',
      expected: 'failed',
    },
    {
      name: '无资产普通音频',
      mediaType: 'audio',
      asset: undefined,
      outcome: 'failed',
      expected: 'failed',
    },
    {
      name: '缺少版本',
      mediaType: 'image',
      asset: { assetId: 'asset_recovered' },
      outcome: 'failed',
      expected: 'failed',
    },
    {
      name: '非法版本',
      mediaType: 'image',
      asset: { assetId: 'asset_recovered', version: 0 },
      outcome: 'failed',
      expected: 'failed',
    },
    {
      name: '无效资产身份',
      mediaType: 'image',
      asset: { assetId: '', version: 1 },
      outcome: 'failed',
      expected: 'failed',
    },
    {
      name: '取消终态',
      mediaType: 'image',
      asset: { assetId: 'asset_recovered', version: 1 },
      outcome: 'cancelled',
      expected: 'cancelled',
    },
  ] as const)(
    '$name保持媒体版本与既有终态边界',
    async ({ mediaType, asset, outcome, expected }) => {
      const nodeId = 'node_media';
      const initialTiming = {
        nodeId,
        startedAt: '2026-09-24T10:00:00.000Z',
        finishedAt: '2026-09-24T10:00:03.000Z',
        outcome,
      };
      const { persistence, state } = createRunTimingStore({ [nodeId]: initialTiming });
      await persistence.updateRun({
        runId,
        status: 'succeeded',
        providerJob: {
          id: 'synthetic-media-job',
          provider: 'newapi',
          status: 'succeeded',
          progress: 100,
          createdAt: '2026-09-24T10:00:00.000Z',
          updatedAt: '2026-09-24T10:00:10.000Z',
          payload: {
            workflowNodeId: nodeId,
            deliveryState: 'archived',
            result: {
              provider: 'newapi',
              summary: '媒体结果',
              targetNodeId: nodeId,
              mediaType,
              inputCount: 0,
              asset,
            },
          },
        },
        nodeTimings: {
          [nodeId]: { nodeId, finishedAt: '2026-09-24T10:00:10.000Z', outcome: 'succeeded' },
        },
      });
      expect(state.nodeTimings).toEqual({
        [nodeId]: {
          ...initialTiming,
          outcome: expected,
          finishedAt:
            expected === 'succeeded' ? '2026-09-24T10:00:10.000Z' : initialTiming.finishedAt,
        },
      });
    },
  );

  it('写入开始时间并保持状态字段不变', async () => {
    const { persistence, update, prisma } = createRunTimingStore();

    await persistence.updateRun({
      runId,
      status: 'processing',
      nodeTimings: {
        node_image: {
          nodeId: 'node_image',
          queuedAt: '2026-09-17T10:00:00.000Z',
          startedAt: '2026-09-17T10:00:01.000Z',
        },
      },
    });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: databaseId },
      data: {
        status: 'PROCESSING',
        nodeTimings: {
          node_image: {
            nodeId: 'node_image',
            queuedAt: '2026-09-17T10:00:00.000Z',
            startedAt: '2026-09-17T10:00:01.000Z',
          },
        },
      },
    });
  });

  it('重放不会重置开始时间，重复终态事件不会移动终态时间', async () => {
    const { persistence, state } = createRunTimingStore();

    await persistence.updateRun({
      runId,
      status: 'processing',
      nodeTimings: {
        node_image: {
          nodeId: 'node_image',
          queuedAt: '2026-09-17T10:00:00.000Z',
          startedAt: '2026-09-17T10:00:01.000Z',
        },
      },
    });
    await persistence.updateRun({
      runId,
      status: 'processing',
      nodeTimings: {
        node_image: {
          nodeId: 'node_image',
          startedAt: '2026-09-17T10:00:09.000Z',
          finishedAt: '2026-09-17T10:00:12.400Z',
          outcome: 'succeeded',
        },
      },
    });
    await persistence.updateRun({
      runId,
      status: 'processing',
      nodeTimings: {
        node_image: {
          nodeId: 'node_image',
          startedAt: '2026-09-17T10:05:00.000Z',
          finishedAt: '2026-09-17T10:05:30.000Z',
          outcome: 'cancelled',
        },
      },
    });

    expect((state.nodeTimings as Record<string, unknown>).node_image).toEqual({
      nodeId: 'node_image',
      queuedAt: '2026-09-17T10:00:00.000Z',
      startedAt: '2026-09-17T10:00:01.000Z',
      finishedAt: '2026-09-17T10:00:12.400Z',
      outcome: 'succeeded',
    });
    const timing = (state.nodeTimings as Record<string, { startedAt: string; finishedAt: string }>)
      .node_image;
    expect(nodeTimingDuration(timing as never, Date.parse('2026-09-17T10:06:00.000Z'))).toEqual({
      availability: 'recorded',
      milliseconds: 11_400,
    });
  });

  it('只保留合法条目，损坏的持久化时间不会丢弃整个时间表', async () => {
    const { persistence, state } = createRunTimingStore({
      node_broken: { nodeId: 'other_node', startedAt: 'not-a-time' },
      node_kept: {
        nodeId: 'node_kept',
        startedAt: '2026-09-17T10:00:01.000Z',
        finishedAt: '2026-09-17T10:00:02.500Z',
        outcome: 'succeeded',
      },
    });

    await persistence.updateRun({
      runId,
      status: 'processing',
      nodeTimings: {
        node_new: { nodeId: 'node_new', startedAt: '2026-09-17T10:00:03.000Z' },
      },
    });

    expect(state.nodeTimings).toEqual({
      node_kept: {
        nodeId: 'node_kept',
        startedAt: '2026-09-17T10:00:01.000Z',
        finishedAt: '2026-09-17T10:00:02.500Z',
        outcome: 'succeeded',
      },
      node_new: { nodeId: 'node_new', startedAt: '2026-09-17T10:00:03.000Z' },
    });
  });
});

/**
 * 接受显式确认隔离的 TEST_DATABASE_URL，兼容原有本机 scratch 库；不使用生产连接。
 */
const scratchDatabasePattern =
  /^postgres(?:ql)?:\/\/scratch:scratch@(?:127\.0\.0\.1|localhost):55432\/scratch(?:\?|$)/;
const isolatedDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
if (isolatedDatabaseUrl && process.env.TEST_DATABASE_CONFIRMED_ISOLATED !== 'true') {
  throw new Error('TEST_DATABASE_URL requires TEST_DATABASE_CONFIRMED_ISOLATED=true');
}
const scratchDatabaseUrl =
  isolatedDatabaseUrl ??
  (scratchDatabasePattern.test(process.env.DATABASE_URL ?? '')
    ? process.env.DATABASE_URL
    : undefined);
const scratchDescribe = scratchDatabaseUrl ? describe : describe.skip;

scratchDescribe('WorkerPrismaRunPersistence against the scratch database', () => {
  const prisma = new PrismaClient(
    scratchDatabaseUrl ? { datasources: { db: { url: scratchDatabaseUrl } } } : undefined,
  );
  const persistence = new WorkerPrismaRunPersistence(prisma);
  const projectId = randomUUID();
  const externalRunId = `run_${randomUUID()}`;
  const runRowId = databaseRunId(externalRunId);
  const snapshot = {
    projectId,
    canvasRevision: 1,
    targetNodeId: 'node_image',
    modelAlias: 'grok-image-1',
    parameters: {},
    submittedAt: '2026-09-17T10:00:00.000Z',
    nodes: [
      {
        id: 'node_image',
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: 'Image', mediaType: 'image', mode: 'generate' },
      },
    ],
    edges: [],
    inputs: [],
  };

  beforeAll(async () => {
    await prisma.project.create({ data: { id: projectId, name: 'worker prompt persistence' } });
    await prisma.run.create({
      data: {
        id: runRowId,
        projectId,
        status: 'PROCESSING',
        modelAlias: 'grok-image-1',
        attempt: 1,
        snapshot,
        parameters: {},
      },
    });
  });

  afterAll(async () => {
    await prisma.project.delete({ where: { id: projectId } });
    await prisma.$disconnect();
  });

  it('同批读取 32 个 Run 的取消标记，保留历史行和只读恢复语义', async () => {
    const cases: Array<{
      status?: Prisma.RunCreateManyInput['status'];
      error?: Prisma.InputJsonValue;
      payload?: Prisma.InputJsonValue;
      forceInterrupted?: true;
      cancelRequested?: true;
      recoverableCancellation?: true;
    }> = [
      { status: 'FAILED', error: { code: 'FORCE_INTERRUPTED_BY_USER' }, forceInterrupted: true },
      { status: 'FAILED', error: [{ code: 'FORCE_INTERRUPTED_BY_USER' }] },
      { status: 'FAILED', error: { code: ['FORCE_INTERRUPTED_BY_USER'] } },
      { status: 'CANCEL_REQUESTED', cancelRequested: true },
      { status: 'CANCELLED', cancelRequested: true },
      {
        status: 'CANCELLED',
        payload: { retrieveOnly: true },
        cancelRequested: true,
        recoverableCancellation: true,
      },
      { status: 'CANCELLED', payload: { retrieveOnly: 'true' }, cancelRequested: true },
      {
        status: 'CANCELLED',
        payload: { retrieveOnly: true, cancelRequested: true },
        cancelRequested: true,
      },
      { status: 'CANCELLED', payload: [{ retrieveOnly: true }], cancelRequested: true },
      { status: 'CANCEL_REQUESTED', payload: { retrieveOnly: true }, cancelRequested: true },
      { status: 'PROCESSING', payload: { cancelRequested: true }, cancelRequested: true },
      { status: 'PROCESSING', payload: { cancelRequested: 'true' } },
      { status: 'PROCESSING', error: { code: 'FORCE_INTERRUPTED_BY_USER' } },
      { payload: { cancelRequested: true }, cancelRequested: true },
      { payload: { retrieveOnly: true } },
      {},
    ];
    const fixtures = [...cases, ...cases].map((item, index) => ({
      ...item,
      id: index === 0 ? randomUUID().toUpperCase() : `run_control_'${randomUUID()}`,
    }));
    const runIds = fixtures.map(({ id }) => id);
    const queueName = 'worker-control-test-' + randomUUID();

    try {
      await prisma.run.createMany({
        data: fixtures.flatMap(({ id, status, error }) =>
          status
            ? [{ id: databaseRunId(id), projectId, status, error, snapshot, parameters: {} }]
            : [],
        ),
      });
      await prisma.runOutbox.createMany({
        data: fixtures.flatMap(({ id, payload }) =>
          payload === undefined ? [] : [{ runId: id, queueName, payload }],
        ),
      });

      const regular = runIds.map((id) => persistence.getRunControlState(id));
      const recovery = runIds.map((id) => persistence.getRunControlState(id, true));
      await expect(Promise.all(regular)).resolves.toEqual(
        fixtures.map(({ forceInterrupted, cancelRequested, payload }) => ({
          forceInterrupted: forceInterrupted ?? false,
          cancelRequested: cancelRequested ?? false,
          hasOutbox: payload !== undefined,
        })),
      );
      await expect(Promise.all(recovery)).resolves.toEqual(
        fixtures.map(({ cancelRequested, recoverableCancellation, payload }) => ({
          forceInterrupted: false,
          cancelRequested: cancelRequested === true && recoverableCancellation !== true,
          hasOutbox: payload !== undefined,
        })),
      );

      const activeRunId = fixtures[12]!.id;
      await prisma.runOutbox.create({
        data: { runId: activeRunId, queueName, payload: { cancelRequested: true } },
      });
      await expect(persistence.getRunControlState(activeRunId)).resolves.toEqual({
        forceInterrupted: false,
        cancelRequested: true,
        hasOutbox: true,
      });
    } finally {
      await prisma.runOutbox.deleteMany({ where: { queueName, runId: { in: runIds } } });
      await prisma.run.deleteMany({ where: { projectId, id: { in: runIds.map(databaseRunId) } } });
    }
  });

  it('从真实数据库读取凭据所属用户的个人超时', async () => {
    const ids = [randomUUID(), randomUUID()];
    const credentialIds: string[] = [];
    try {
      for (const [index, id] of ids.entries()) {
        const user = await prisma.user.create({ data: { id, status: 'active' } });
        const identity = await prisma.newApiIdentity.create({
          data: {
            userId: user.id,
            issuer: 'https://worker.example.test',
            externalUserId: id,
            instanceId: 'worker-timeout-test',
            grantId: randomUUID(),
            encryptedGrant: 'synthetic-unused-grant',
            expiresAt: new Date(Date.now() + 3600_000),
            preferences: { timeoutMs: index === 0 ? 30_000 : 1_800_000 },
          },
        });
        const credential = await prisma.aiCredential.create({
          data: {
            ownerId: user.id,
            label: 'Canvas default',
            baseUrl: 'https://worker.example.test/v1',
            encryptedApiKey: 'synthetic-unused-key',
            keyFingerprint: 'synthetic',
          },
        });
        credentialIds.push(credential.id);
        await prisma.newApiGroupBinding.create({
          data: {
            identityId: identity.id,
            group: 'default',
            operationId: randomUUID(),
            credentialId: credential.id,
          },
        });
      }
      await expect(
        persistence.getProviderTimeoutMs({ credentialId: credentialIds[0] }),
      ).resolves.toBe(30_000);
      await expect(
        persistence.getProviderTimeoutMs({ credentialId: credentialIds[1] }),
      ).resolves.toBe(1_800_000);
    } finally {
      await prisma.newApiGroupBinding.deleteMany({ where: { identity: { userId: { in: ids } } } });
      await prisma.aiCredential.deleteMany({ where: { ownerId: { in: ids } } });
      await prisma.newApiIdentity.deleteMany({ where: { userId: { in: ids } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  });

  it('按身份键落库请求文本并在重放时保持既有状态', async () => {
    const record = requestPromptRecord({
      runId: externalRunId,
      parts: [{ order: 0, text: '月白布衫，青裙，袖口有薄面灰' }],
    });

    await persistence.upsertRequestPromptRecord({ record });
    // 重放（含被改写的内容）不得新增行，也不得覆盖已落库的正文。
    await persistence.upsertRequestPromptRecord({
      record: { ...record, parts: [{ order: 0, text: '被改写的文本' }] },
    });

    const rows = await prisma.runRequestPrompt.findMany({ where: { runId: runRowId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: stableRequestPromptRecordId(record),
      requestRunId: externalRunId,
      nodeId: 'node_image',
      attempt: 1,
      mediaType: 'IMAGE',
      sendStatus: 'pending',
      assetId: null,
      assetVersion: null,
    });
    expect(rows[0]?.parts).toEqual([{ order: 0, text: '月白布衫，青裙，袖口有薄面灰' }]);
  });

  it('只写入一次发送终态与结果身份，且按 attempt 与节点区分记录', async () => {
    const record = requestPromptRecord({ runId: externalRunId });
    await persistence.upsertRequestPromptRecord({ record });
    await persistence.recordRequestPromptOutcome({
      identity: record,
      sendStatus: 'sent',
      assetId: 'asset_result_v1',
      assetVersion: 2,
    });
    await persistence.recordRequestPromptOutcome({
      identity: record,
      sendStatus: 'unknown',
      assetId: 'asset_other',
      assetVersion: 9,
    });
    // 第二次 attempt 是独立记录，不受第一次的绑定影响。
    await persistence.upsertRequestPromptRecord({ record: { ...record, attempt: 2 } });

    const rows = await prisma.runRequestPrompt.findMany({
      where: { runId: runRowId },
      orderBy: [{ attempt: 'asc' }],
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      attempt: 1,
      sendStatus: 'sent',
      assetId: 'asset_result_v1',
      assetVersion: 2,
    });
    expect(rows[1]).toMatchObject({ attempt: 2, sendStatus: 'pending', assetId: null });
  });

  it('在数据库里按最早时刻合并节点时间', async () => {
    await persistence.updateRun({
      runId: externalRunId,
      status: 'processing',
      nodeTimings: {
        node_image: {
          nodeId: 'node_image',
          queuedAt: '2026-09-17T10:00:00.100Z',
          startedAt: '2026-09-17T10:00:01.000Z',
        },
      },
    });
    await persistence.updateRun({
      runId: externalRunId,
      status: 'processing',
      nodeTimings: {
        node_image: {
          nodeId: 'node_image',
          startedAt: '2026-09-17T10:00:09.000Z',
          finishedAt: '2026-09-17T10:00:12.400Z',
          outcome: 'succeeded',
        },
      },
    });
    // 迟到或重复的终态事件不能移动已经写入的时间。
    await persistence.updateRun({
      runId: externalRunId,
      status: 'processing',
      nodeTimings: {
        node_image: {
          nodeId: 'node_image',
          startedAt: '2026-09-17T10:05:00.000Z',
          finishedAt: '2026-09-17T10:05:30.000Z',
          outcome: 'cancelled',
        },
      },
    });

    const row = await prisma.run.findUnique({
      where: { id: runRowId },
      select: { nodeTimings: true },
    });
    const timings = row?.nodeTimings as Record<string, Record<string, string>> | null;
    expect(timings?.node_image).toEqual({
      nodeId: 'node_image',
      queuedAt: '2026-09-17T10:00:00.100Z',
      startedAt: '2026-09-17T10:00:01.000Z',
      finishedAt: '2026-09-17T10:00:12.400Z',
      outcome: 'succeeded',
    });
    expect(nodeTimingDuration(timings?.node_image as never, Date.now())).toEqual({
      availability: 'recorded',
      milliseconds: 11_400,
    });
  });
});
