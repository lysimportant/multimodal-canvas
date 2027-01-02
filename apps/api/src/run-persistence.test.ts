import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import {
  createPromptOptimizationCanvas,
  nodeTimingDuration,
  PROMPT_OPTIMIZATION_NODE_ID,
  PROMPT_SKILLS,
  type PromptDocument,
} from '@multimodal-canvas/domain';

import {
  databaseRunId,
  isPrismaUuid,
  PrismaRunPersistence,
  RunPersistenceError,
  stableProviderJobId,
} from './run-persistence';

const runId = '123e4567-e89b-12d3-a456-426614174000';
const providerJob = {
  id: 'provider_job_run_123',
  provider: 'newapi',
  status: 'running' as const,
  progress: 45,
  platformJobId: 'platform-123',
  payload: { attempt: 1 },
  createdAt: '2026-08-25T00:00:00.000Z',
  updatedAt: '2026-08-25T00:01:00.000Z',
};

function createPersistence() {
  const findRun = vi.fn<(args: unknown) => Promise<unknown>>(async () => undefined);
  const findProviderJob = vi.fn<(args: unknown) => Promise<unknown>>(async () => undefined);
  const prisma = {
    $queryRaw: vi.fn<
      (query: TemplateStringsArray, ...values: unknown[]) => Promise<Array<{ id: string }>>
    >(async () => []),
    run: {
      upsert: vi.fn(async (args) => args.create),
      update: vi.fn(async (args) => args.data),
      findUnique: findRun,
      findMany: vi.fn(async () => [] as unknown[]),
    },
    providerJob: {
      upsert: vi.fn(async (args) => args.create),
      findUnique: findProviderJob,
    },
    usageLedger: {
      create: vi.fn(async (args) => ({ id: 'usage-1', ...args.data })),
      upsert: vi.fn(async (args) => ({ id: args.create.id, ...args.create })),
    },
  };
  return { prisma, persistence: new PrismaRunPersistence(prisma as never) };
}

describe('PrismaRunPersistence', () => {
  it('Skill 队列发布的补建写入不会回退已有运行或 Provider 状态', async () => {
    const { prisma, persistence } = createPersistence();
    const input: PromptDocument = { version: 1, blocks: [{ type: 'text', text: '章节写作' }] };
    const skill = PROMPT_SKILLS[0]!;
    const canvas = createPromptOptimizationCanvas({ skillId: skill.id, input, mediaType: 'text' });
    const snapshot = {
      projectId: '123e4567-e89b-12d3-a456-426614174010',
      canvasRevision: 0,
      targetNodeId: PROMPT_OPTIMIZATION_NODE_ID,
      modelAlias: 'mock-text',
      parameters: {},
      submittedAt: new Date().toISOString(),
      nodes: canvas.nodes,
      edges: [],
      inputs: [],
      promptOptimization: {
        nodeId: 'source',
        skillId: skill.id,
        skillVersion: skill.version,
        input,
      },
    };
    await persistence.ensureRun({ runId, snapshot, createOnly: true });
    expect(prisma.run.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: {} }));
    await persistence.upsertProviderJob({ runId, providerJob, createOnly: true });
    expect(prisma.providerJob.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: {} }));
  });

  it('持久优化回读保留冻结指令、原始引用及完整结果，不依赖资产', async () => {
    const { prisma, persistence } = createPersistence();
    const input: PromptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '参考 ' },
        {
          type: 'mention',
          mentionId: 'ref',
          assetId: 'asset-unresolved',
          assetVersion: 2,
          mediaType: 'image',
          label: '角色',
        },
      ],
    };
    const skill = PROMPT_SKILLS[0]!;
    const canvas = createPromptOptimizationCanvas({ skillId: skill.id, input, mediaType: 'image' });
    const createdAt = new Date('2026-09-18T00:00:00.000Z');
    const snapshot = {
      projectId: '123e4567-e89b-12d3-a456-426614174010',
      canvasRevision: 0,
      targetNodeId: PROMPT_OPTIMIZATION_NODE_ID,
      modelAlias: 'text-model',
      parameters: {},
      submittedAt: createdAt.toISOString(),
      nodes: canvas.nodes,
      edges: [],
      inputs: [],
      promptOptimization: {
        nodeId: 'unsaved',
        skillId: skill.id,
        skillVersion: skill.version,
        instruction: skill.instruction,
        input,
      },
    };
    const result = {
      provider: 'newapi',
      summary: '优化完成',
      targetNodeId: PROMPT_OPTIMIZATION_NODE_ID,
      mediaType: 'text' as const,
      inputCount: 0,
      promptOptimization: {
        promptDocument: {
          ...input,
          blocks: [...input.blocks, { type: 'text' as const, text: '详细构图。'.repeat(1000) }],
        },
      },
    };
    await persistence.ensureRun({ runId, snapshot, idempotencyKey: 'prompt-optimization:frozen' });
    expect(prisma.run.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ snapshot, idempotencyKey: 'prompt-optimization:frozen' }),
      }),
    );
    await persistence.updateRun({ runId, status: 'succeeded', result });
    expect(prisma.run.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ result }) }),
    );
    prisma.run.findUnique.mockResolvedValue({
      id: runId,
      projectId: snapshot.projectId,
      userId: null,
      status: 'SUCCEEDED',
      modelAlias: 'text-model',
      result,
      snapshot,
      attempt: 1,
      retryOf: null,
      idempotencyKey: 'prompt-optimization:frozen',
      error: null,
      createdAt,
      updatedAt: createdAt,
      providerJobs: [],
    });
    const restored = await persistence.getRun(runId);
    expect(restored).toMatchObject({
      status: 'succeeded',
      snapshot: { promptOptimization: snapshot.promptOptimization },
      result,
      idempotencyKey: 'prompt-optimization:frozen',
    });
    expect(restored?.result?.asset).toBeUndefined();
  });

  it('持久反推回读保留精确资源身份、长提示词和幂等键，不要求结果资产', async () => {
    const { prisma, persistence } = createPersistence();
    const createdAt = new Date('2026-09-17T00:00:00.000Z');
    const projectId = '123e4567-e89b-12d3-a456-426614174010';
    const result = {
      provider: 'newapi',
      summary: '分析完成',
      targetNodeId: 'analysis',
      mediaType: 'text' as const,
      inputCount: 1,
      reversePrompt: { summary: '资源摘要', prompt: '详细提示词。'.repeat(1000) },
    };
    await persistence.updateRun({ runId, status: 'succeeded', result });
    expect(prisma.run.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ result }) }),
    );
    prisma.run.findUnique.mockResolvedValue({
      id: runId,
      projectId,
      userId: null,
      status: 'SUCCEEDED',
      modelAlias: 'text-model',
      result,
      snapshot: {
        projectId,
        canvasRevision: 0,
        targetNodeId: 'analysis',
        modelAlias: 'text-model',
        parameters: {},
        submittedAt: createdAt.toISOString(),
        nodes: [
          {
            id: 'analysis',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: '反推', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
        inputs: [],
        reversePrompt: { assetId: 'asset_source', assetVersion: 2, automatic: true },
        promptMentions: [
          {
            mentionId: 'source',
            assetId: 'asset_source',
            assetVersion: 2,
            mediaType: 'image',
            label: '资源',
            blockOrder: 0,
          },
        ],
      },
      attempt: 1,
      retryOf: null,
      idempotencyKey: 'reverse-prompt:auto:stable',
      error: null,
      createdAt,
      updatedAt: createdAt,
      providerJobs: [],
    });
    const restored = await persistence.getRun(runId);
    expect(restored).toMatchObject({
      id: runId,
      status: 'succeeded',
      idempotencyKey: 'reverse-prompt:auto:stable',
      snapshot: { reversePrompt: { assetId: 'asset_source', assetVersion: 2, automatic: true } },
      result,
    });
    expect(restored?.result?.asset).toBeUndefined();
  });

  it('restores a run by durable provider job identity', async () => {
    const { prisma, persistence } = createPersistence();
    const projectId = '123e4567-e89b-12d3-a456-426614174010';
    const snapshot = {
      projectId,
      canvasRevision: 1,
      targetNodeId: 'node_video',
      modelAlias: 'video-model',
      parameters: {},
      submittedAt: '2026-08-25T00:00:00.000Z',
      nodes: [
        {
          id: 'node_video',
          type: 'video',
          position: { x: 0, y: 0 },
          data: { label: 'Video', mediaType: 'video', mode: 'generate' },
        },
      ],
      edges: [],
      inputs: [],
    };
    prisma.providerJob.findUnique.mockResolvedValue({
      id: stableProviderJobId('newapi', 'platform-lookup'),
      provider: 'newapi',
      platformJobId: 'platform-lookup',
      status: 'running',
      progress: 45,
      createdAt: new Date('2026-08-25T00:00:00.000Z'),
      updatedAt: new Date('2026-08-25T00:01:00.000Z'),
      run: {
        id: databaseRunId('run-lookup'),
        projectId,
        status: 'RUNNING',
        modelAlias: 'video-model',
        snapshot,
        attempt: 1,
        createdAt: new Date('2026-08-25T00:00:00.000Z'),
        updatedAt: new Date('2026-08-25T00:01:00.000Z'),
        providerJobs: [
          {
            id: stableProviderJobId('newapi', 'platform-lookup'),
            provider: 'newapi',
            platformJobId: 'platform-lookup',
            status: 'running',
            progress: 45,
            createdAt: new Date('2026-08-25T00:00:00.000Z'),
            updatedAt: new Date('2026-08-25T00:01:00.000Z'),
          },
          {
            id: stableProviderJobId('newapi', 'platform-newer'),
            provider: 'newapi',
            platformJobId: 'platform-newer',
            status: 'succeeded',
            progress: 100,
            createdAt: new Date('2026-08-25T00:00:00.000Z'),
            updatedAt: new Date('2026-08-25T00:02:00.000Z'),
          },
        ],
      },
    });

    await expect(
      persistence.getRunByProviderJob('newapi', 'platform-lookup'),
    ).resolves.toMatchObject({
      projectId,
      targetNodeId: 'node_video',
      status: 'running',
      providerJob: { platformJobId: 'platform-lookup', progress: 45 },
    });
    expect(prisma.providerJob.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          provider_platformJobId: { provider: 'newapi', platformJobId: 'platform-lookup' },
        },
      }),
    );
  });

  it('restores a completed run and its real result after the queue job expires', async () => {
    const { prisma, persistence } = createPersistence();
    const externalRunId = 'run_expired_1';
    const projectId = '123e4567-e89b-12d3-a456-426614174010';
    const createdAt = new Date('2026-08-25T00:00:00.000Z');
    const updatedAt = new Date('2026-08-25T00:02:00.000Z');
    prisma.run.findUnique.mockResolvedValue({
      id: databaseRunId(externalRunId),
      projectId,
      userId: null,
      status: 'SUCCEEDED',
      modelAlias: 'mock-text',
      snapshot: {
        projectId,
        canvasRevision: 7,
        targetNodeId: 'node_text',
        modelAlias: 'mock-text',
        parameters: {},
        submittedAt: createdAt.toISOString(),
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: '文案', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
        inputs: [],
      },
      result: {
        provider: 'mock',
        summary: '真实生成文本',
        targetNodeId: 'node_text',
        mediaType: 'text',
        inputCount: 0,
        asset: {
          assetId: '123e4567-e89b-12d3-a456-426614174012',
          version: 1,
          contentUrl: '/v1/assets/result/content',
          mimeType: 'text/plain; charset=utf-8',
          sizeBytes: 18,
        },
      },
      attempt: 1,
      retryOf: null,
      idempotencyKey: 'request-1',
      error: null,
      createdAt,
      updatedAt,
      providerJobs: [],
    });

    await expect(persistence.getRun(externalRunId)).resolves.toMatchObject({
      id: externalRunId,
      projectId,
      targetNodeId: 'node_text',
      status: 'succeeded',
      progress: 100,
      result: { summary: '真实生成文本', asset: { version: 1 } },
    });
    expect(prisma.run.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: databaseRunId(externalRunId) } }),
    );
  });

  it('restores only matching project details with a single batched lookup', async () => {
    const { prisma, persistence } = createPersistence();
    const projectId = '123e4567-e89b-12d3-a456-426614174010';
    const otherProjectId = '123e4567-e89b-12d3-a456-426614174011';
    const requested = ['run_first', 'run_second', 'run_bad_snapshot'].map(databaseRunId);
    const [first, second, bad] = requested;
    const timestamp = new Date('2026-09-17T10:00:00.000Z');
    const row = {
      projectId,
      status: 'RUNNING',
      snapshot: {
        projectId,
        canvasRevision: 1,
        targetNodeId: 'target',
        modelAlias: 'mock-text',
        parameters: {},
        submittedAt: timestamp.toISOString(),
        nodes: [
          {
            id: 'target',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: '文案', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
        inputs: [],
      },
      attempt: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      providerJobs: [providerJob],
    };
    prisma.run.findMany.mockResolvedValue([
      { ...row, id: second },
      { ...row, id: bad, snapshot: { ...row.snapshot, projectId: otherProjectId } },
      { ...row, id: first },
    ]);

    await expect(persistence.getRunsByProjectIds(projectId, [])).resolves.toEqual([]);
    expect(prisma.run.findMany).not.toHaveBeenCalled();
    await expect(
      persistence.getRunsByProjectIds(projectId, [...requested, first!]),
    ).resolves.toEqual([
      expect.objectContaining({ id: second, projectId, status: 'running', progress: 45 }),
      expect.objectContaining({ id: first, projectId, status: 'running', progress: 45 }),
    ]);
    expect(prisma.run.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { projectId, id: { in: requested } },
      include: { providerJobs: { orderBy: { updatedAt: 'desc' }, take: 1 } },
    });
    expect(prisma.run.findUnique).not.toHaveBeenCalled();
  });

  it('rejects BullMQ/API run IDs instead of writing an invalid UUID foreign key', async () => {
    const { prisma, persistence } = createPersistence();

    await expect(
      persistence.upsertProviderJob({ runId: 'run_123', providerJob }),
    ).rejects.toMatchObject({ code: 'invalid_uuid' });
    expect(prisma.providerJob.upsert).not.toHaveBeenCalled();
  });

  it('creates a stable Run snapshot and ordered RunInput rows before queue publication', async () => {
    const { prisma, persistence } = createPersistence();
    const projectId = '123e4567-e89b-12d3-a456-426614174010';
    const snapshot = {
      projectId,
      canvasRevision: 7,
      targetNodeId: 'node_target',
      modelAlias: 'mock-image',
      credentialId: '123e4567-e89b-12d3-a456-426614174011',
      credentialVersion: 2,
      parameters: { strength: 0.8 },
      submittedAt: '2026-08-25T00:00:00.000Z',
      nodes: [
        {
          id: 'node_target',
          type: 'image' as const,
          position: { x: 0, y: 0 },
          data: { label: 'Target', mediaType: 'image' as const, mode: 'generate' as const },
        },
      ],
      edges: [],
      inputs: [
        {
          nodeId: 'node_ref',
          role: 'style' as const,
          sortOrder: 3,
          sourceAssetId: '123e4567-e89b-12d3-a456-426614174012',
          snapshot: {
            id: 'node_ref',
            type: 'image' as const,
            position: { x: 0, y: 0 },
            data: { label: 'Ref', mediaType: 'image' as const, mode: 'source' as const },
          },
        },
      ],
    };

    await persistence.ensureRun({
      runId: 'run_queue_1',
      snapshot,
      status: 'queued',
      attempt: 1,
      provider: 'mock',
    });

    expect(prisma.run.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: databaseRunId('run_queue_1') },
        create: expect.objectContaining({
          id: databaseRunId('run_queue_1'),
          projectId,
          status: 'QUEUED',
          modelAlias: 'mock-image',
          inputs: {
            create: [expect.objectContaining({ nodeId: 'node_ref', role: 'style', sortOrder: 3 })],
          },
        }),
      }),
    );
  });

  it('updates only lifecycle fields and leaves the immutable snapshot untouched', async () => {
    const { prisma, persistence } = createPersistence();
    await persistence.updateRun({
      runId,
      status: 'succeeded',
      result: {
        provider: 'mock',
        summary: 'done',
        targetNodeId: 'node_text',
        mediaType: 'text',
        inputCount: 0,
      },
    });
    expect(prisma.run.update).toHaveBeenCalledWith({
      where: { id: runId },
      data: {
        status: 'SUCCEEDED',
        result: {
          provider: 'mock',
          summary: 'done',
          targetNodeId: 'node_text',
          mediaType: 'text',
          inputCount: 0,
        },
      },
    });
  });

  it('updates the stable local provider job when a callback adds its platform ID', async () => {
    const { prisma, persistence } = createPersistence();
    const queuedProviderJob = {
      id: 'provider_job_run_123',
      provider: 'newapi',
      status: 'queued' as const,
      progress: 0,
      payload: { attempt: 1 },
      createdAt: '2026-08-25T00:00:00.000Z',
      updatedAt: '2026-08-25T00:00:00.000Z',
    };

    const saved = await persistence.upsertProviderJob({ runId, providerJob: queuedProviderJob });
    const updated = await persistence.upsertProviderJob({
      runId,
      providerJob,
    });

    const stableId = stableProviderJobId('newapi', providerJob.id);
    expect(saved.id).toBe(stableId);
    expect(saved.runId).toBe(runId);
    expect(updated.id).toBe(stableId);
    expect(prisma.providerJob.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.providerJob.upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: { id: stableId },
      }),
    );
    expect(prisma.providerJob.upsert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: stableId },
        update: expect.objectContaining({ platformJobId: 'platform-123' }),
      }),
    );
    expect(prisma.providerJob.upsert.mock.calls[0]?.[0]?.create).not.toHaveProperty(
      'platformJobId',
    );
  });

  describe('concurrent create-only provider job inserts without a platform ID', () => {
    const queuedProviderJob = {
      ...providerJob,
      platformJobId: undefined,
      status: 'queued' as const,
      progress: 0,
    };
    const id = stableProviderJobId(queuedProviderJob.provider, queuedProviderJob.id);
    const existing = {
      ...providerJob,
      id,
      runId,
      createdAt: new Date(providerJob.createdAt),
      updatedAt: new Date(providerJob.updatedAt),
    };

    it('returns the matching running row without a second write', async () => {
      const { prisma, persistence } = createPersistence();
      const collision = Object.assign(new Error('ProviderJob primary key conflict'), {
        code: 'P2002',
      });
      prisma.providerJob.upsert.mockRejectedValueOnce(collision);
      prisma.providerJob.findUnique.mockResolvedValueOnce(existing);

      await expect(
        persistence.upsertProviderJob({ runId, providerJob: queuedProviderJob, createOnly: true }),
      ).resolves.toBe(existing);
      expect(prisma.providerJob.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id } });
      expect(prisma.providerJob.upsert).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          where: { id },
          create: expect.objectContaining({ id, runId, status: 'queued' }),
          update: {},
        }),
      );
      expect(prisma.providerJob.upsert.mock.calls[0]?.[0]?.create).not.toHaveProperty(
        'platformJobId',
      );
    });

    it.each([
      ['no existing row', null],
      ['another run', { ...existing, runId: '123e4567-e89b-12d3-a456-426614174020' }],
      ['another provider', { ...existing, provider: 'mock' }],
    ])('rethrows the same conflict for %s', async (_description, row) => {
      const { prisma, persistence } = createPersistence();
      const collision = Object.assign(new Error('ProviderJob primary key conflict'), {
        code: 'P2002',
      });
      prisma.providerJob.upsert.mockRejectedValueOnce(collision);
      prisma.providerJob.findUnique.mockResolvedValueOnce(row);

      await expect(
        persistence.upsertProviderJob({ runId, providerJob: queuedProviderJob, createOnly: true }),
      ).rejects.toBe(collision);
      expect(prisma.providerJob.findUnique).toHaveBeenCalledExactlyOnceWith({ where: { id } });
      expect(prisma.providerJob.upsert).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['another Prisma error on a create-only write', true, 'P2025'],
      ['a uniqueness conflict on an ordinary write', false, 'P2002'],
    ])('propagates %s without a lookup', async (_description, createOnly, code) => {
      const { prisma, persistence } = createPersistence();
      const error = Object.assign(new Error('ProviderJob write failed'), { code });
      prisma.providerJob.upsert.mockRejectedValueOnce(error);
      prisma.providerJob.findUnique.mockResolvedValueOnce(existing);

      await expect(
        persistence.upsertProviderJob({ runId, providerJob: queuedProviderJob, createOnly }),
      ).rejects.toBe(error);
      expect(prisma.providerJob.findUnique).not.toHaveBeenCalled();
      expect(prisma.providerJob.upsert).toHaveBeenCalledTimes(1);
    });
  });

  it('reassociates a reused platform task with a retry run after the local-ID insert conflicts', async () => {
    const { prisma, persistence } = createPersistence();
    const retryRunId = '123e4567-e89b-12d3-a456-426614174020';
    const uniqueError = Object.assign(new Error('unique'), { code: 'P2002' });
    prisma.providerJob.upsert.mockRejectedValueOnce(uniqueError).mockResolvedValueOnce({
      id: stableProviderJobId('newapi', 'provider_job_original'),
      runId: retryRunId,
    });

    await persistence.upsertProviderJob({
      runId: retryRunId,
      providerJob: {
        ...providerJob,
        id: 'provider_job_retry_1',
        status: 'running',
        progress: 60,
        updatedAt: '2026-08-25T00:02:00.000Z',
      },
    });

    expect(prisma.providerJob.upsert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: { id: stableProviderJobId('newapi', 'provider_job_retry_1') },
      }),
    );
    expect(prisma.providerJob.upsert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          provider_platformJobId: { provider: 'newapi', platformJobId: 'platform-123' },
        },
        update: expect.objectContaining({ runId: retryRunId, progress: 60 }),
      }),
    );
    expect(prisma.providerJob.upsert).toHaveBeenCalledTimes(2);
  });

  it('sanitizes provider diagnostics and run errors before durable writes', async () => {
    const { prisma, persistence } = createPersistence();
    const projectId = '123e4567-e89b-12d3-a456-426614174010';
    const snapshot = {
      projectId,
      canvasRevision: 1,
      targetNodeId: 'node_text',
      modelAlias: 'text-model',
      parameters: {},
      submittedAt: '2026-08-25T00:00:00.000Z',
      nodes: [
        {
          id: 'node_text',
          type: 'text' as const,
          position: { x: 0, y: 0 },
          data: { label: 'Text', mediaType: 'text' as const, mode: 'generate' as const },
        },
      ],
      edges: [],
      inputs: [],
    };

    await persistence.ensureRun({
      runId: 'run_sensitive_write',
      snapshot,
      error:
        'Authorization: Bearer write-secret https://newapi.example.com/debug?token=query-secret#trace',
    });
    const ensureCall = prisma.run.upsert.mock.calls[0]?.[0];
    expect(ensureCall.create.error).toEqual({
      message: 'Authorization: [REDACTED] https://newapi.example.com/debug',
    });
    expect(JSON.stringify(ensureCall.create.error)).not.toContain('write-secret');
    expect(JSON.stringify(ensureCall.create.error)).not.toContain('query-secret');

    await persistence.upsertProviderJob({
      runId,
      providerJob: {
        ...providerJob,
        payload: {
          providerStatus: 'processing',
          authorization: 'Bearer provider-secret',
          signedUrl: 'https://cdn.example.com/output.mp4?signature=secret',
          nested: { token: 'nested-secret', safe: 'kept' },
          items: [{ safe: true }, { password: 'item-secret' }],
        },
      },
    });
    const providerCall = prisma.providerJob.upsert.mock.calls[0]?.[0];
    expect(providerCall.create.payload).toEqual({
      providerStatus: 'processing',
      nested: { safe: 'kept' },
      items: [{ safe: true }],
    });
    expect(JSON.stringify(providerCall.create.payload)).not.toContain('provider-secret');
    expect(JSON.stringify(providerCall.create.payload)).not.toContain('signature=secret');
  });

  it('sanitizes nested provider jobs on run updates while preserving asset URLs', async () => {
    const { prisma, persistence } = createPersistence();
    await persistence.updateRun({
      runId,
      status: 'failed',
      error: 'token=update-secret https://newapi.example.com/error?key=query-secret',
      result: {
        provider: 'newapi',
        summary: 'failed',
        targetNodeId: 'node_video',
        mediaType: 'video',
        inputCount: 1,
        asset: {
          assetId: 'asset-1',
          contentUrl: 'https://cdn.example.com/video.mp4?signature=asset-secret',
        },
        providerJob: {
          id: 'provider-job-1',
          provider: 'newapi',
          status: 'failed',
          progress: 100,
          payload: {
            phase: 'failed',
            authorization: 'Bearer result-secret',
            statusUrl: 'https://newapi.example.com/status?token=result-query',
          },
          createdAt: '2026-08-25T00:00:00.000Z',
          updatedAt: '2026-08-25T00:01:00.000Z',
        },
      },
    });

    expect(prisma.run.update).toHaveBeenCalledWith({
      where: { id: runId },
      data: expect.objectContaining({
        status: 'FAILED',
        error: { message: 'token=[REDACTED] https://newapi.example.com/error' },
        result: expect.objectContaining({
          asset: {
            assetId: 'asset-1',
            contentUrl: 'https://cdn.example.com/video.mp4?signature=asset-secret',
          },
          providerJob: {
            id: 'provider-job-1',
            provider: 'newapi',
            status: 'failed',
            progress: 100,
            payload: { phase: 'failed' },
            createdAt: '2026-08-25T00:00:00.000Z',
            updatedAt: '2026-08-25T00:01:00.000Z',
          },
        }),
      }),
    });
  });

  it('re-sanitizes legacy provider diagnostics while restoring a durable run', async () => {
    const { prisma, persistence } = createPersistence();
    const projectId = '123e4567-e89b-12d3-a456-426614174010';
    const createdAt = new Date('2026-08-25T00:00:00.000Z');
    const updatedAt = new Date('2026-08-25T00:01:00.000Z');
    const durableProviderJob = {
      id: stableProviderJobId('newapi', 'legacy-platform-1'),
      provider: 'newapi',
      platformJobId: 'legacy-platform-1',
      status: 'succeeded',
      progress: 100,
      payload: {
        phase: 'completed',
        authorization: 'Bearer legacy-secret',
        outputUrl: 'https://cdn.example.com/video.mp4?signature=legacy-secret',
      },
      createdAt,
      updatedAt,
    };
    const snapshot = {
      projectId,
      canvasRevision: 1,
      targetNodeId: 'node_video',
      modelAlias: 'video-model',
      parameters: {},
      submittedAt: createdAt.toISOString(),
      nodes: [
        {
          id: 'node_video',
          type: 'video' as const,
          position: { x: 0, y: 0 },
          data: { label: 'Video', mediaType: 'video' as const, mode: 'generate' as const },
        },
      ],
      edges: [],
      inputs: [],
    };
    prisma.run.findUnique.mockResolvedValue({
      id: databaseRunId('legacy_run'),
      projectId,
      status: 'SUCCEEDED',
      modelAlias: 'video-model',
      snapshot,
      result: {
        provider: 'newapi',
        summary: 'done',
        targetNodeId: 'node_video',
        mediaType: 'video',
        inputCount: 0,
        asset: {
          assetId: 'asset-legacy',
          contentUrl: 'https://cdn.example.com/video.mp4?signature=asset-secret',
        },
        providerJob: {
          ...durableProviderJob,
          createdAt: createdAt.toISOString(),
          updatedAt: updatedAt.toISOString(),
        },
      },
      attempt: 1,
      createdAt,
      updatedAt,
      providerJobs: [durableProviderJob],
    });

    const restored = await persistence.getRun('legacy_run');
    expect(restored).toMatchObject({
      status: 'succeeded',
      providerJob: { payload: { phase: 'completed' } },
      result: {
        asset: {
          contentUrl: 'https://cdn.example.com/video.mp4?signature=asset-secret',
        },
        providerJob: { payload: { phase: 'completed' } },
      },
    });
    expect(JSON.stringify(restored)).not.toContain('legacy-secret');
  });

  it('按更新时间游标查询运行变更，不读取快照正文', async () => {
    const { prisma, persistence } = createPersistence();
    const projectId = '123e4567-e89b-12d3-a456-426614174010';
    const since = new Date('2026-09-17T10:00:00.000Z');
    const updatedAt = new Date('2026-09-17T10:00:05.000Z');
    prisma.run.findMany.mockResolvedValueOnce([{ id: runId, updatedAt }]);

    await expect(persistence.listRunChangesByProject(projectId, since)).resolves.toEqual([
      { id: runId, updatedAt },
    ]);

    // 只返回身份与时间戳，且按游标过滤，避免 SSE 轮询把整份快照再读一遍。
    expect(prisma.run.findMany).toHaveBeenCalledWith({
      where: { projectId, updatedAt: { gte: since } },
      select: { id: true, updatedAt: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: 200,
    });

    const after = { id: runId, updatedAt };
    await persistence.listRunChangesByProject(projectId, since, 200, after);
    expect(prisma.run.findMany).toHaveBeenLastCalledWith({
      where: {
        projectId,
        updatedAt: { gte: since },
        OR: [{ updatedAt: { gt: updatedAt } }, { updatedAt, id: { gt: runId } }],
      },
      select: { id: true, updatedAt: true },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take: 200,
    });
  });

  it('按项目查找节点最新候选，保留并列记录且只读取候选正文', async () => {
    const { prisma, persistence } = createPersistence();
    const projectId = runSnapshot.projectId;
    const excludedId = databaseRunId('run_with_queue_copy');
    const tiedId = databaseRunId('run_tied_candidate');
    const createdAt = new Date(runSnapshot.submittedAt);
    prisma.$queryRaw.mockResolvedValue([{ id: runId }, { id: tiedId }]);
    prisma.run.findMany.mockResolvedValue(
      [runId, tiedId].map((id) => ({
        id,
        status: 'FAILED',
        snapshot: runSnapshot,
        providerJobs: [],
        attempt: 2,
        createdAt,
        updatedAt: createdAt,
      })),
    );

    const candidates = await persistence.listLatestRunCandidatesByProject(projectId, [excludedId]);

    expect(candidates?.map((record) => ({ id: record.id, status: record.status }))).toEqual([
      { id: runId, status: 'failed' },
      { id: tiedId, status: 'failed' },
    ]);
    const [query, ...values] = prisma.$queryRaw.mock.calls[0]!;
    const sql = query.join('?');
    expect(sql).toContain("PARTITION BY r.snapshot->>'targetNodeId'");
    expect(sql).toContain('ORDER BY r."createdAt" DESC, r.attempt DESC');
    expect(sql).toContain('r."projectId" = ?::uuid');
    expect(sql).toContain("r.snapshot->>'projectId' = ?");
    expect(sql).toContain(
      "NOT (r.snapshot ? 'reversePrompt' OR r.snapshot ? 'promptOptimization')",
    );
    expect(sql).toContain('WHERE ranked.candidate_rank = 1');
    expect(sql).not.toContain(projectId);
    expect(sql).not.toContain(excludedId);
    expect(values).toEqual([projectId, projectId, JSON.stringify([excludedId])]);
    expect(prisma.run.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { projectId, id: { in: [runId, tiedId] } },
      include: { providerJobs: { orderBy: { updatedAt: 'desc' }, take: 1 } },
    });
  });

  it('没有候选时跳过正文查询，候选不可恢复时通知调用方回退', async () => {
    const { prisma, persistence } = createPersistence();
    await expect(
      persistence.listLatestRunCandidatesByProject(runSnapshot.projectId, []),
    ).resolves.toEqual([]);
    expect(prisma.run.findMany).not.toHaveBeenCalled();

    prisma.$queryRaw.mockResolvedValue([{ id: runId }]);
    await expect(
      persistence.listLatestRunCandidatesByProject(runSnapshot.projectId, []),
    ).resolves.toBeUndefined();

    prisma.run.findMany.mockResolvedValue([{ id: runId, snapshot: { targetNodeId: 'legacy' } }]);
    await expect(
      persistence.listLatestRunCandidatesByProject(runSnapshot.projectId, []),
    ).resolves.toBeUndefined();
  });

  it('recognizes only PostgreSQL UUID-shaped identifiers', () => {
    expect(isPrismaUuid(runId)).toBe(true);
    expect(isPrismaUuid('run_idem_abc123')).toBe(false);
  });
});

const runSnapshot = {
  projectId: '123e4567-e89b-12d3-a456-426614174010',
  canvasRevision: 3,
  targetNodeId: 'node_image',
  modelAlias: 'grok-image-1',
  parameters: {},
  submittedAt: '2026-09-17T10:00:00.000Z',
  nodes: [
    {
      id: 'node_image',
      type: 'image' as const,
      position: { x: 0, y: 0 },
      data: { label: 'Image', mediaType: 'image' as const, mode: 'generate' as const },
    },
  ],
  edges: [],
  inputs: [],
};

/** 请求提示词记录的持久化行形状，与 Worker 写入的列一致。 */
function requestPromptRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '223e4567-e89b-42d3-a456-426614174050',
    runId: databaseRunId('run_prompt_1'),
    requestRunId: 'run_prompt_1',
    nodeId: 'node_image',
    attempt: 1,
    requestIdentity: 'POST /images/generations#1',
    schemaVersion: 1,
    provider: 'newapi',
    modelAlias: 'grok-image-1',
    credentialId: null,
    credentialVersion: null,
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
    sendStatus: 'sent',
    assetId: 'asset_result',
    assetVersion: 3,
    summary: '整体为素雅的古风配色。',
    summarySource: 'manual',
    createdAt: new Date('2026-09-17T10:00:00.000Z'),
    updatedAt: new Date('2026-09-17T10:00:04.000Z'),
    ...overrides,
  };
}

function createRequestPromptPersistence(rows: unknown[]) {
  const prisma = {
    run: {
      findUnique: vi.fn(async () => ({
        id: databaseRunId('run_prompt_1'),
        projectId: runSnapshot.projectId,
        userId: null,
        status: 'SUCCEEDED',
        modelAlias: 'grok-image-1',
        snapshot: runSnapshot,
        result: null,
        attempt: 1,
        retryOf: null,
        idempotencyKey: null,
        error: null,
        nodeTimings: {
          node_image: {
            nodeId: 'node_image',
            queuedAt: '2026-09-17T10:00:00.100Z',
            startedAt: '2026-09-17T10:00:00.500Z',
            finishedAt: '2026-09-17T10:00:03.500Z',
            outcome: 'succeeded',
          },
          node_ghost: { nodeId: 'node_other', startedAt: 'not-a-time' },
        },
        createdAt: new Date('2026-09-17T10:00:00.000Z'),
        updatedAt: new Date('2026-09-17T10:00:05.000Z'),
        providerJobs: [],
      })),
      findMany: vi.fn(async () => rows),
      upsert: vi.fn(async (args) => args.create),
      update: vi.fn(async (args) => args.data),
    },
    providerJob: { upsert: vi.fn(), findUnique: vi.fn() },
    usageLedger: { create: vi.fn(), upsert: vi.fn() },
    runRequestPrompt: {
      findMany: vi.fn(async () => rows),
      findFirst: vi.fn(
        async (args: { where: { id: string; runId: string } }) =>
          rows.find(
            (row) =>
              (row as { id: string }).id === args.where.id &&
              (row as { runId: string }).runId === args.where.runId,
          ) ?? null,
      ),
    },
  };
  return { prisma, persistence: new PrismaRunPersistence(prisma as never) };
}

describe('PrismaRunPersistence 请求提示词与节点时间读取', () => {
  it('资产版本查询明确限定版本，摘要写入只改摘要且拒绝其他版本', async () => {
    let row = requestPromptRow();
    const runRequestPrompt = {
      findMany: vi.fn(async () => [row]),
      findFirst: vi.fn(async () => row),
      updateMany: vi.fn(async ({ where, data }) => {
        if (
          where.id !== row.id ||
          where.assetId !== row.assetId ||
          where.assetVersion !== row.assetVersion
        )
          return { count: 0 };
        row = { ...row, ...data };
        return { count: 1 };
      }),
    };
    const persistence = new PrismaRunPersistence({ runRequestPrompt } as never);
    const records = await persistence.listAssetRequestPromptRecords('asset_result', 3);
    expect(runRequestPrompt.findMany).toHaveBeenCalledWith({
      where: { assetId: 'asset_result', assetVersion: 3 },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    expect(records[0]).toMatchObject({ id: row.id, assetVersion: 3, parts: row.parts });
    const saved = await persistence.updateAssetRequestPromptSummary(
      'asset_result',
      3,
      row.id,
      '手动概括主体、衣着和场景',
    );
    expect(saved).toMatchObject({
      summary: '手动概括主体、衣着和场景',
      summarySource: 'manual',
      parts: row.parts,
    });
    expect(runRequestPrompt.updateMany.mock.calls[0]?.[0].data).toEqual({
      summary: '手动概括主体、衣着和场景',
      summarySource: 'manual',
    });
    await expect(
      persistence.updateAssetRequestPromptSummary('asset_result', 2, row.id, 'wrong'),
    ).resolves.toBeUndefined();
  });

  it('占位行不泄露正文，摘要只携带 ID 与计数', async () => {
    const { persistence } = createRequestPromptPersistence([requestPromptRow()]);

    const summaries = await persistence.listRequestPromptRecords('run_prompt_1');

    expect(summaries).toEqual([
      {
        id: '223e4567-e89b-42d3-a456-426614174050',
        runId: 'run_prompt_1',
        nodeId: 'node_image',
        attempt: 1,
        requestIdentity: 'POST /images/generations#1',
        provider: 'newapi',
        modelAlias: 'grok-image-1',
        mediaType: 'image',
        format: 'plain',
        sendStatus: 'sent',
        partCount: 1,
        resourceCount: 1,
        createdAt: '2026-09-17T10:00:00.000Z',
        assetId: 'asset_result',
        assetVersion: 3,
        summary: '整体为素雅的古风配色。',
        summarySource: 'manual',
      },
    ]);
    // 列表只带摘要与计数，真实请求文本绝不出现。
    expect(JSON.stringify(summaries)).not.toContain('月白布衫，青裙');
    expect(JSON.stringify(summaries)).not.toContain('parts');
  });

  it('按记录 ID 读取完整请求文本，并限定在该次运行内', async () => {
    const { persistence } = createRequestPromptPersistence([requestPromptRow()]);

    await expect(
      persistence.getRequestPromptRecord('run_prompt_1', '223e4567-e89b-42d3-a456-426614174050'),
    ).resolves.toMatchObject({
      runId: 'run_prompt_1',
      nodeId: 'node_image',
      format: 'plain',
      parts: [{ order: 0, text: '月白布衫，青裙' }],
      resources: [{ assetId: 'asset_source', assetVersion: 2, sortOrder: 0 }],
      sendStatus: 'sent',
      assetId: 'asset_result',
      assetVersion: 3,
    });
    // 同一次运行之外的读取与非法 ID 都不会返回记录。
    await expect(
      persistence.getRequestPromptRecord('run_other', '223e4567-e89b-42d3-a456-426614174050'),
    ).resolves.toBeUndefined();
    await expect(
      persistence.getRequestPromptRecord('run_prompt_1', 'not-a-uuid'),
    ).resolves.toBeUndefined();
  });

  it('返回节点时间并丢弃损坏条目，不会因此丢掉整条运行记录', async () => {
    const { persistence } = createRequestPromptPersistence([]);

    const restored = await persistence.getRun('run_prompt_1');

    expect(restored?.nodeTimings).toEqual({
      node_image: {
        nodeId: 'node_image',
        queuedAt: '2026-09-17T10:00:00.100Z',
        startedAt: '2026-09-17T10:00:00.500Z',
        finishedAt: '2026-09-17T10:00:03.500Z',
        outcome: 'succeeded',
      },
    });
    expect(restored?.status).toBe('succeeded');
  });

  it('结构损坏的请求记录行被跳过，不产生半截摘要', async () => {
    const { persistence } = createRequestPromptPersistence([
      requestPromptRow({ parts: 'not-an-array' }),
      requestPromptRow({ id: '323e4567-e89b-42d3-a456-426614174051', nodeId: 'node_video' }),
    ]);

    const summaries = await persistence.listRequestPromptRecords('run_prompt_1');

    expect(summaries.map((summary) => summary.nodeId)).toEqual(['node_video']);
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

scratchDescribe('PrismaRunPersistence against the scratch database', () => {
  const prisma = new PrismaClient(
    scratchDatabaseUrl ? { datasources: { db: { url: scratchDatabaseUrl } } } : undefined,
  );
  const persistence = new PrismaRunPersistence(prisma);
  const projectId = randomUUID();
  const runId = randomUUID();
  const otherRunId = randomUUID();
  const recordId = randomUUID();
  const otherRecordId = randomUUID();

  beforeAll(async () => {
    await prisma.project.create({ data: { id: projectId, name: 'run prompt persistence' } });
    for (const id of [runId, otherRunId]) {
      await prisma.run.create({
        data: {
          id,
          projectId,
          status: 'SUCCEEDED',
          modelAlias: 'grok-image-1',
          attempt: 1,
          snapshot: { ...runSnapshot, projectId, targetNodeId: 'node_image' },
          parameters: {},
        },
      });
    }
    await prisma.run.update({
      where: { id: runId },
      data: {
        nodeTimings: {
          node_image: {
            nodeId: 'node_image',
            queuedAt: '2026-09-17T10:00:00.100Z',
            startedAt: '2026-09-17T10:00:00.500Z',
            requestStartedAt: '2026-09-17T10:00:00.600Z',
            requestFinishedAt: '2026-09-17T10:00:03.000Z',
            finishedAt: '2026-09-17T10:00:03.500Z',
            outcome: 'succeeded',
          },
        },
      },
    });
    await prisma.runRequestPrompt.create({
      data: {
        id: recordId,
        runId,
        requestRunId: runId,
        nodeId: 'node_image',
        attempt: 1,
        requestIdentity: 'POST /images/generations#1',
        schemaVersion: 1,
        provider: 'newapi',
        modelAlias: 'grok-image-1',
        mediaType: 'IMAGE',
        format: 'plain',
        parts: [{ order: 0, text: '月白布衫，青裙' }],
        resources: [],
        sendStatus: 'sent',
        assetId: 'asset_result',
        assetVersion: 3,
        createdAt: new Date('2026-09-17T10:00:00.000Z'),
      },
    });
    await prisma.runRequestPrompt.create({
      data: {
        id: otherRecordId,
        runId: otherRunId,
        requestRunId: otherRunId,
        nodeId: 'node_image',
        attempt: 1,
        requestIdentity: 'POST /images/generations#1',
        schemaVersion: 1,
        provider: 'newapi',
        modelAlias: 'grok-image-1',
        mediaType: 'IMAGE',
        format: 'plain',
        parts: [{ order: 0, text: '另一个运行的提示词' }],
        resources: [],
        sendStatus: 'pending',
        createdAt: new Date('2026-09-17T10:01:00.000Z'),
      },
    });
  });

  afterAll(async () => {
    await prisma.project.delete({ where: { id: projectId } });
    await prisma.$disconnect();
  });

  it('真实数据库按时间与 ID 连续读取同毫秒的 202 条变更，不漏读、不跨项目', async () => {
    const scope = randomUUID();
    const since = new Date('2026-12-31T23:59:59.123Z');
    const ids = Array.from({ length: 202 }, () => randomUUID());
    const row = (id: string, projectId: string) => ({
      id,
      projectId,
      status: 'SUCCEEDED' as const,
      modelAlias: 'synthetic-model',
      attempt: 1,
      snapshot: { ...runSnapshot, projectId, targetNodeId: 'node_image' },
      parameters: {},
      updatedAt: since,
    });
    await prisma.project.create({ data: { id: scope, name: 'SSE pagination' } });
    try {
      await prisma.run.createMany({
        data: [...ids.map((id) => row(id, scope)), row(randomUUID(), projectId)],
      });
      const first = await persistence.listRunChangesByProject(scope, since);
      const next = await persistence.listRunChangesByProject(scope, since, 200, first.at(-1)!);
      expect(first).toHaveLength(200);
      expect(next).toHaveLength(2);
      expect([...first, ...next].map((entry) => entry.id)).toEqual(ids.sort());
      expect(await persistence.listRunChangesByProject(scope, since, 200, next.at(-1)!)).toEqual(
        [],
      );
    } finally {
      await prisma.project.delete({ where: { id: scope } });
    }
  });

  it('真实数据库补建不会把已有终态运行或 Provider 状态回退', async () => {
    const frozen = { ...runSnapshot, projectId, targetNodeId: 'node_image' };
    await persistence.ensureRun({ runId, snapshot: frozen, status: 'queued', createOnly: true });
    expect((await persistence.getRun(runId))?.status).toBe('succeeded');
    const provider = { ...providerJob, id: `skill-${randomUUID()}`, status: 'running' as const };
    await persistence.upsertProviderJob({ runId, providerJob: provider });
    await persistence.upsertProviderJob({
      runId,
      providerJob: { ...provider, status: 'queued', progress: 0 },
      createOnly: true,
    });
    expect((await persistence.getRun(runId))?.providerJob?.status).toBe('running');
  });

  it('迁移后的表可读写，列表不带正文、完整文本按需读取', async () => {
    const summaries = await persistence.listRequestPromptRecords(runId);

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      id: recordId,
      runId,
      nodeId: 'node_image',
      sendStatus: 'sent',
      partCount: 1,
      assetId: 'asset_result',
      assetVersion: 3,
    });
    expect(JSON.stringify(summaries)).not.toContain('月白布衫');
    // 其它运行的记录不会出现在本次运行的列表中。
    expect(summaries.map((summary) => summary.id)).not.toContain(otherRecordId);

    await expect(persistence.getRequestPromptRecord(runId, recordId)).resolves.toMatchObject({
      runId,
      parts: [{ order: 0, text: '月白布衫，青裙' }],
    });
    await expect(persistence.getRequestPromptRecord(runId, otherRecordId)).resolves.toBeUndefined();
  });

  it('从数据库读回节点时间并保持 nodeTimingDuration 的口径', async () => {
    const restored = await persistence.getRun(runId);

    const timing = restored?.nodeTimings?.node_image;
    expect(timing).toMatchObject({ outcome: 'succeeded' });
    expect(nodeTimingDuration(timing!, Date.parse('2026-09-17T10:05:00.000Z'))).toEqual({
      availability: 'recorded',
      milliseconds: 3_000,
    });
  });

  it('按真实数据库中的资产版本读取并保存摘要，不改写冻结文本', async () => {
    const records = await persistence.listAssetRequestPromptRecords('asset_result', 3);
    expect(records.map((record) => record.id)).toContain(recordId);
    await expect(persistence.listAssetRequestPromptRecords('asset_result', 2)).resolves.toEqual([]);
    const updated = await persistence.updateAssetRequestPromptSummary(
      'asset_result',
      3,
      recordId,
      '手动保存的生成摘要',
    );
    expect(updated).toMatchObject({
      summary: '手动保存的生成摘要',
      summarySource: 'manual',
      parts: [{ order: 0, text: '月白布衫，青裙' }],
    });
    await expect(
      persistence.updateAssetRequestPromptSummary('asset_result', 2, recordId, '错误版本'),
    ).resolves.toBeUndefined();
    expect((await persistence.getRequestPromptRecord(runId, recordId))?.summary).toBe(
      '手动保存的生成摘要',
    );
  });
});
