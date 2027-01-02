import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import {
  PrismaExecutionService,
  type CreateExecutionSubmissionInput,
} from '@multimodal-canvas/execution';

const state = vi.hoisted(() => ({
  job: undefined as any,
  getJob: undefined as any,
  getJobs: undefined as any,
  add: undefined as any,
  queueConstructorArgs: undefined as unknown[] | undefined,
}));

vi.mock('bullmq', () => {
  class Queue {
    name: string;
    constructor(...args: unknown[]) {
      state.queueConstructorArgs = args;
      this.name = String(args[0]);
    }
    async getJob(...args: unknown[]) {
      return state.getJob ? state.getJob(...args) : state.job;
    }
    async getJobs(...args: unknown[]) {
      return state.getJobs ? state.getJobs(...args) : [];
    }
    async add(...args: unknown[]) {
      if (!state.add) throw new Error('queue add is not configured');
      return state.add(...args);
    }
    async close() {}
  }
  return { Queue };
});

import {
  BullMqRunService,
  createIdempotentRunId,
  createRunSnapshot,
  DURABLE_RUN_QUEUE_RETENTION,
} from './runs';
import { databaseRunId } from './run-persistence';
import {
  createPromptOptimizationCanvas,
  PROMPT_OPTIMIZATION_NODE_ID,
  PROMPT_SKILLS,
  type PromptDocument,
  type RunJobData,
  type RunRecord,
  type RunSnapshot,
} from '@multimodal-canvas/domain';

afterEach(() => {
  state.job = undefined;
  state.getJob = undefined;
  state.getJobs = undefined;
  state.add = undefined;
  state.queueConstructorArgs = undefined;
});

describe('BullMQ run result integrity', () => {
  it('Skill 并发补建遇到不同冻结快照时，在发布前拒绝', async () => {
    const input: PromptDocument = { version: 1, blocks: [{ type: 'text', text: '场景要求' }] };
    const skill = PROMPT_SKILLS[0]!;
    const snapshot = {
      ...createRunSnapshot(
        'project_1',
        createPromptOptimizationCanvas({ skillId: skill.id, input, mediaType: 'image' }),
        PROMPT_OPTIMIZATION_NODE_ID,
      ),
      promptOptimization: {
        nodeId: 'source',
        skillId: skill.id,
        skillVersion: skill.version,
        input,
      },
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: {
        getRun: vi.fn(async () => undefined),
        ensureRun: vi.fn(async () => ({ snapshot: { ...snapshot, modelAlias: 'another-model' } })),
      } as never,
    });
    state.add = vi.fn();
    await expect(
      service.create(snapshot, { idempotencyKey: 'concurrent-skill' }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(state.add).not.toHaveBeenCalled();
    await service.close();
  });

  it('Skill 发布失败后同键补发原任务，不重置数据库或重复有效任务', async () => {
    const input: PromptDocument = { version: 1, blocks: [{ type: 'text', text: '完善场景' }] };
    const skill = PROMPT_SKILLS[0]!;
    const snapshot = {
      ...createRunSnapshot(
        'project_1',
        createPromptOptimizationCanvas({ skillId: skill.id, input, mediaType: 'image' }),
        PROMPT_OPTIMIZATION_NODE_ID,
      ),
      promptOptimization: {
        nodeId: 'source',
        skillId: skill.id,
        skillVersion: skill.version,
        input,
      },
    };
    let durable: RunRecord | undefined;
    const persistence = {
      getRun: vi.fn(async () => durable),
      ensureRun: vi.fn(async (request) => {
        durable = {
          id: request.runId,
          projectId: snapshot.projectId,
          targetNodeId: snapshot.targetNodeId,
          modelAlias: snapshot.modelAlias,
          snapshot,
          idempotencyKey: request.idempotencyKey,
          status: 'queued',
          progress: 0,
          attempt: 1,
          provider: 'mock',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }),
      upsertProviderJob: vi.fn(async ({ providerJob }) => {
        durable!.providerJob = providerJob;
      }),
    };
    state.add = vi
      .fn()
      .mockRejectedValueOnce(new Error('synthetic Redis disconnect'))
      .mockImplementation(async (_name, data, options) => {
        state.job ??= {
          id: options.jobId,
          data,
          timestamp: Date.now(),
          progress: 0,
          getState: async () => 'waiting',
        };
        return state.job;
      });
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      providerName: 'mock',
      persistence: persistence as never,
    });
    await expect(service.create(snapshot, { idempotencyKey: 'skill-recovery' })).rejects.toThrow(
      'disconnect',
    );
    expect(durable?.status).toBe('queued');
    const recovered = await service.create(snapshot, { idempotencyKey: 'skill-recovery' });
    expect(recovered.id).toBe(durable!.id);
    expect(recovered.snapshot).toEqual(snapshot);
    expect(recovered.provider).toBe('mock');
    await service.create(snapshot, { idempotencyKey: 'skill-recovery' });
    expect(state.add).toHaveBeenCalledTimes(2);
    expect(persistence.ensureRun).toHaveBeenCalledTimes(1);
    expect(persistence.upsertProviderJob).toHaveBeenCalledTimes(1);
    await service.close();
  });

  it.each([undefined, 'synthetic-credential'])(
    'Skill Provider 身份未落库时禁止补发，不凭凭据升级执行模式：%s',
    async (credentialId) => {
      const input: PromptDocument = { version: 1, blocks: [{ type: 'text', text: '完善场景' }] };
      const skill = PROMPT_SKILLS[0]!;
      const snapshot = {
        ...createRunSnapshot(
          'project_1',
          createPromptOptimizationCanvas({ skillId: skill.id, input, mediaType: 'image' }),
          PROMPT_OPTIMIZATION_NODE_ID,
        ),
        ...(credentialId ? { credentialId } : {}),
        promptOptimization: {
          nodeId: 'source',
          skillId: skill.id,
          skillVersion: skill.version,
          input,
        },
      };
      let durable: RunRecord | undefined;
      const persistence = {
        getRun: vi.fn(async () => durable),
        ensureRun: vi.fn(async (request) => {
          durable = {
            id: request.runId,
            projectId: snapshot.projectId,
            targetNodeId: snapshot.targetNodeId,
            modelAlias: snapshot.modelAlias,
            snapshot,
            idempotencyKey: request.idempotencyKey,
            status: 'queued',
            progress: 0,
            attempt: 1,
            provider: 'mock',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        }),
        upsertProviderJob: vi.fn(async () => {
          throw new Error('synthetic ProviderJob persistence failure');
        }),
      };
      state.add = vi.fn();
      const service = new BullMqRunService({
        connection: { host: '127.0.0.1', port: 6379 },
        providerName: 'mock',
        persistence: persistence as never,
      });
      await expect(
        service.create(snapshot, { idempotencyKey: 'missing-provider' }),
      ).rejects.toThrow('ProviderJob persistence failure');
      await expect(
        service.create(snapshot, { idempotencyKey: 'missing-provider' }),
      ).rejects.toMatchObject({
        code: 'invalid_state',
        message: '优化任务缺少可靠的 Provider 身份，无法自动补发',
      });
      expect(state.add).not.toHaveBeenCalled();
      expect(persistence.ensureRun).toHaveBeenCalledTimes(1);
      expect(persistence.upsertProviderJob).toHaveBeenCalledTimes(1);
      await service.close();
    },
  );

  it.each(['succeeded', 'failed', 'cancelled', 'processing', 'provider-started', 'node-started'])(
    'Skill 队列丢失后不重发已执行或终态任务：%s',
    async (condition) => {
      const input: PromptDocument = { version: 1, blocks: [{ type: 'text', text: '完善场景' }] };
      const skill = PROMPT_SKILLS[0]!;
      const snapshot = {
        ...createRunSnapshot(
          'project_1',
          createPromptOptimizationCanvas({ skillId: skill.id, input, mediaType: 'image' }),
          PROMPT_OPTIMIZATION_NODE_ID,
        ),
        promptOptimization: {
          nodeId: 'source',
          skillId: skill.id,
          skillVersion: skill.version,
          input,
        },
      };
      const now = new Date().toISOString();
      const durable: RunRecord = {
        id: createIdempotentRunId(snapshot.projectId, 'skill-existing'),
        projectId: snapshot.projectId,
        targetNodeId: snapshot.targetNodeId,
        modelAlias: snapshot.modelAlias,
        snapshot,
        idempotencyKey: 'skill-existing',
        status: condition.endsWith('started') ? 'queued' : (condition as RunRecord['status']),
        progress: 0,
        attempt: 1,
        provider: 'newapi',
        createdAt: now,
        updatedAt: now,
        ...(condition === 'provider-started'
          ? {
              providerJob: {
                id: 'provider_started',
                provider: 'newapi',
                status: 'running' as const,
                progress: 0,
                createdAt: now,
                updatedAt: now,
              },
            }
          : {}),
        ...(condition === 'node-started'
          ? {
              nodeTimings: {
                [snapshot.targetNodeId]: { nodeId: snapshot.targetNodeId, startedAt: now },
              },
            }
          : {}),
      };
      const persistence = {
        getRun: vi.fn(async () => durable),
        ensureRun: vi.fn(),
        upsertProviderJob: vi.fn(),
      };
      state.add = vi.fn();
      const service = new BullMqRunService({
        connection: { host: '127.0.0.1', port: 6379 },
        persistence,
      });
      expect(await service.create(snapshot, { idempotencyKey: 'skill-existing' })).toEqual(durable);
      await expect(
        service.create(
          { ...snapshot, modelAlias: 'changed' },
          { idempotencyKey: 'skill-existing' },
        ),
      ).rejects.toMatchObject({ code: 'idempotency_conflict' });
      expect(state.add).not.toHaveBeenCalled();
      expect(persistence.ensureRun).not.toHaveBeenCalled();
      expect(persistence.upsertProviderJob).not.toHaveBeenCalled();
      await service.close();
    },
  );

  it('队列过期后仍从持久记录读取独立优化并拒绝通用重试', async () => {
    const input: PromptDocument = { version: 1, blocks: [{ type: 'text', text: '人物近景' }] };
    const skill = PROMPT_SKILLS[0]!;
    const canvas = createPromptOptimizationCanvas({ skillId: skill.id, input, mediaType: 'image' });
    const snapshot = {
      ...createRunSnapshot('project_1', canvas, PROMPT_OPTIMIZATION_NODE_ID),
      promptOptimization: {
        nodeId: 'unsaved',
        skillId: skill.id,
        skillVersion: skill.version,
        input,
      },
    };
    const durableRun = {
      id: 'run_optimization',
      projectId: snapshot.projectId,
      targetNodeId: snapshot.targetNodeId,
      status: 'failed' as const,
      progress: 80,
      attempt: 1,
      provider: 'newapi',
      modelAlias: snapshot.modelAlias,
      snapshot,
      createdAt: '2026-09-18T00:00:00.000Z',
      updatedAt: '2026-09-18T00:01:00.000Z',
    };
    state.getJob = vi.fn(async () => undefined);
    state.add = vi.fn();
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: { getRun: vi.fn(async () => durableRun) } as never,
    });
    await expect(service.get(durableRun.id)).resolves.toEqual(durableRun);
    await expect(service.retry(durableRun.id)).rejects.toThrow('提示词优化窗口');
    expect(state.add).not.toHaveBeenCalled();
    await service.close();
  });

  it('uses the configured queue name and preserves the default when omitted', async () => {
    const configured = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      queueName: 'custom-runs',
    });
    expect(state.queueConstructorArgs?.[0]).toBe('custom-runs');
    await configured.close();

    const defaultQueue = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
    });
    expect(state.queueConstructorArgs?.[0]).toBe('multimodal-canvas-runs');
    await defaultQueue.close();
  });

  it('falls back to durable persistence when the BullMQ job has expired', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 4,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    state.getJob = vi.fn(async () => undefined);
    const durableRun = {
      id: 'run_expired',
      projectId: snapshot.projectId,
      targetNodeId: snapshot.targetNodeId,
      status: 'succeeded' as const,
      progress: 100,
      attempt: 1,
      provider: 'mock',
      modelAlias: snapshot.modelAlias,
      snapshot,
      result: {
        provider: 'mock',
        summary: 'durable result',
        targetNodeId: snapshot.targetNodeId,
        mediaType: 'text' as const,
        inputCount: 0,
      },
      createdAt: '2026-08-27T00:00:00.000Z',
      updatedAt: '2026-08-27T00:01:00.000Z',
    };
    const persistence = {
      ensureRun: vi.fn(async () => undefined),
      getRun: vi.fn(async () => durableRun),
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: persistence as never,
    });

    await expect(service.get(durableRun.id)).resolves.toEqual(durableRun);
    expect(persistence.getRun).toHaveBeenCalledWith(durableRun.id);
    await service.close();
  });

  it('fills queue-backed run reads with durable node timings', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 4,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    state.job = {
      id: 'run_timings',
      data: {
        runId: 'run_timings',
        snapshot,
        attempt: 1,
        provider: 'newapi',
        cancelRequested: false,
      },
      progress: { status: 'processing', progress: 80, updatedAt: '2026-09-17T10:00:05.000Z' },
      timestamp: Date.parse('2026-09-17T10:00:00.000Z'),
      async getState() {
        return 'active';
      },
    };
    const nodeTimings = {
      node_text: {
        nodeId: 'node_text',
        queuedAt: '2026-09-17T10:00:00.500Z',
        startedAt: '2026-09-17T10:00:01.000Z',
      },
    };
    const persistence = {
      ensureRun: vi.fn(async () => undefined),
      getRun: vi.fn(async () => ({
        id: 'run_timings',
        projectId: snapshot.projectId,
        targetNodeId: 'node_text',
        status: 'processing' as const,
        progress: 80,
        attempt: 1,
        provider: 'newapi',
        modelAlias: snapshot.modelAlias,
        snapshot,
        nodeTimings,
        createdAt: '2026-09-17T10:00:00.000Z',
        updatedAt: '2026-09-17T10:00:05.000Z',
      })),
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: persistence as never,
    });

    await expect(service.get('run_timings')).resolves.toMatchObject({
      id: 'run_timings',
      status: 'processing',
      nodeTimings,
    });
    expect(persistence.getRun).toHaveBeenCalledWith('run_timings');
    await service.close();
  });

  it('keeps persisted node timings in project run lists used by the Web client', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 5,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    const runId = 'run_list_timings';
    const nodeTimings = {
      node_text: {
        nodeId: 'node_text',
        queuedAt: '2026-09-17T10:00:00.500Z',
        startedAt: '2026-09-17T10:00:01.000Z',
        finishedAt: '2026-09-17T10:00:03.500Z',
        outcome: 'succeeded' as const,
      },
    };
    state.getJobs = vi.fn(async () => [
      {
        id: runId,
        data: { runId, snapshot, attempt: 1, provider: 'newapi', cancelRequested: false },
        progress: { status: 'processing', progress: 90, updatedAt: '2026-09-17T10:00:03.000Z' },
        returnvalue: undefined,
        timestamp: Date.parse('2026-09-17T10:00:00.000Z'),
        async getState() {
          return 'active';
        },
      },
    ]);
    const persistence = {
      ensureRun: vi.fn(async () => undefined),
      listRunsByProject: vi.fn(async () => [
        {
          id: databaseRunId(runId),
          projectId: snapshot.projectId,
          targetNodeId: 'node_text',
          status: 'processing' as const,
          progress: 80,
          attempt: 1,
          provider: 'newapi',
          modelAlias: snapshot.modelAlias,
          snapshot,
          nodeTimings,
          createdAt: '2026-09-17T10:00:00.000Z',
          updatedAt: '2026-09-17T10:00:03.000Z',
        },
      ]),
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: persistence as never,
    });

    const runs = await service.listByProject('project_1');

    // 项目列表与 SSE 都走这条路径：队列记录必须带上只写入数据库的节点时间，
    // 同时保留队列自己的实时状态与进度，且不重复返回持久化行。
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: runId,
      status: 'processing',
      progress: 90,
      nodeTimings,
    });
    expect(persistence.listRunsByProject).toHaveBeenCalledWith('project_1');
    await service.close();
  });

  it('lets a queue-backed run keep its live fields while durable-only fields survive', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 6,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    const runId = 'run_merge_fields';
    const nodeTimings = {
      node_text: { nodeId: 'node_text', startedAt: '2026-09-17T10:00:01.000Z' },
    };
    state.getJobs = vi.fn(async () => [
      {
        id: runId,
        data: { runId, snapshot, attempt: 1, provider: 'newapi', cancelRequested: false },
        progress: { status: 'running', progress: 45, updatedAt: '2026-09-17T10:00:02.000Z' },
        returnvalue: undefined,
        timestamp: Date.parse('2026-09-17T10:00:00.000Z'),
        async getState() {
          return 'active';
        },
      },
    ]);
    // 持久化行故意更旧：它只能补写队列记录缺失的字段，不能覆盖实时状态。
    const persistence = {
      ensureRun: vi.fn(async () => undefined),
      listRunsByProject: vi.fn(async () => [
        {
          id: databaseRunId(runId),
          userId: '123e4567-e89b-42d3-a456-426614174001',
          projectId: snapshot.projectId,
          targetNodeId: 'node_text',
          status: 'queued' as const,
          progress: 0,
          attempt: 1,
          provider: 'newapi',
          modelAlias: snapshot.modelAlias,
          snapshot,
          nodeTimings,
          createdAt: '2026-09-17T10:00:00.000Z',
          updatedAt: '2026-09-17T10:00:00.500Z',
        },
      ]),
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: persistence as never,
    });

    const runs = await service.listByProject('project_1');

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      id: runId,
      status: 'running',
      progress: 45,
      updatedAt: '2026-09-17T10:00:02.000Z',
      userId: '123e4567-e89b-42d3-a456-426614174001',
      nodeTimings,
    });
    await service.close();
  });

  it('matches the full latest view while loading state and durable rows only for candidates', async () => {
    const projectId = 'project_1';
    const at = (second: number) => new Date(Date.UTC(2026, 8, 17, 10, 0, second)).toISOString();
    const snapshot = (nodeId: string) =>
      createRunSnapshot(
        projectId,
        {
          revision: 1,
          nodes: [
            {
              id: nodeId,
              type: 'text',
              position: { x: 0, y: 0 },
              data: { label: 'Synthetic text', mediaType: 'text', mode: 'generate' },
            },
          ],
          edges: [],
        },
        nodeId,
      );
    const durableRecord = (
      id: string,
      nodeId: string,
      created: number,
      status: RunRecord['status'],
      attempt = 1,
    ): RunRecord => {
      const frozen = snapshot(nodeId);
      return {
        id: databaseRunId(id),
        projectId,
        targetNodeId: nodeId,
        status,
        progress: status === 'queued' ? 0 : 100,
        attempt,
        provider: 'newapi',
        modelAlias: frozen.modelAlias,
        snapshot: frozen,
        createdAt: at(created),
        updatedAt: at(created),
      };
    };
    const job = (runId: string, nodeId: string, created: number, queueState = 'active') => ({
      id: runId,
      data: { runId, snapshot: snapshot(nodeId), attempt: 1, provider: 'newapi' },
      timestamp: Date.parse(at(created)),
      progress: { status: 'running', progress: 50, updatedAt: at(15) },
      getState: vi.fn(async () => queueState),
    });

    const shadowed = job('run_shadowed', 'failed-node', 3);
    const active = job('run_active', 'active-node', 12);
    const queueOnly = job('run_legacy_failure', 'legacy-node', 9, 'failed');
    const internal = job('run_internal', PROMPT_OPTIMIZATION_NODE_ID, 20);
    const skill = PROMPT_SKILLS[0]!;
    internal.data.snapshot.promptOptimization = {
      nodeId: 'synthetic-source',
      skillId: skill.id,
      skillVersion: skill.version,
      input: { version: 1, blocks: [{ type: 'text', text: 'Synthetic prompt' }] },
    };
    const foreign = job('run_foreign', 'active-node', 25);
    foreign.data.snapshot.projectId = 'another-project';
    const nodeTimings = { 'active-node': { nodeId: 'active-node', startedAt: at(12) } };
    const shadowedHistory = durableRecord(shadowed.id, 'failed-node', 8, 'succeeded');
    const older = durableRecord('run_old_success', 'failed-node', 2, 'succeeded');
    const failed = durableRecord('run_latest_failure', 'failed-node', 6, 'failed');
    const timed = { ...durableRecord(active.id, 'active-node', 12, 'queued'), nodeTimings };
    const tiedA = {
      ...durableRecord('run_tied_a', 'tied-node', 10, 'succeeded', 2),
      id: '123e4567-e89b-42d3-a456-426614174002',
    };
    const tiedZ = {
      ...durableRecord('run_tied_z', 'tied-node', 10, 'failed', 2),
      id: '123e4567-e89b-42d3-a456-426614174001',
    };
    const lowerAttempt = durableRecord('run_lower_attempt', 'tied-node', 10, 'succeeded');
    state.getJobs = vi.fn(async () => [shadowed, active, queueOnly, internal, foreign]);
    const execution = {
      resolveRunId: async (id: string) =>
        id === tiedA.id ? 'run_tied_a' : id === tiedZ.id ? 'run_tied_z' : id,
    };
    const legacyPersistence = {
      ensureRun: vi.fn(),
      getRun: vi.fn(async (id: string, _projectId?: string) =>
        id === active.id ? timed : undefined,
      ),
      listRunsByProject: vi.fn(async () => [
        older,
        shadowedHistory,
        failed,
        timed,
        tiedA,
        tiedZ,
        lowerAttempt,
      ]),
    };
    const latestQuery = vi.fn<
      (id: string, excluded: readonly string[]) => Promise<RunRecord[] | undefined>
    >(async (_id, excluded) =>
      [shadowedHistory, timed, failed, tiedA, tiedZ].filter(
        (record) => !excluded.includes(record.id),
      ),
    );
    const options = {
      connection: { host: '127.0.0.1', port: 6379 },
      execution: execution as never,
    };
    const service = new BullMqRunService({
      ...options,
      persistence: { ...legacyPersistence, listLatestRunCandidatesByProject: latestQuery } as never,
    });
    const fallback = new BullMqRunService({ ...options, persistence: legacyPersistence as never });
    try {
      const selected = await service.listLatestByProject(projectId);
      expect(selected.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: failed.id, status: 'failed' },
        { id: queueOnly.id, status: 'failed' },
        { id: 'run_tied_z', status: 'failed' },
        { id: active.id, status: 'running' },
      ]);
      expect(selected.at(-1)).toMatchObject({ nodeTimings, progress: 50 });
      expect(latestQuery).toHaveBeenCalledExactlyOnceWith(
        projectId,
        [shadowed, active, queueOnly, internal].map(({ id }) => databaseRunId(id)),
      );
      expect(legacyPersistence.listRunsByProject).not.toHaveBeenCalled();
      expect(shadowed.getState).not.toHaveBeenCalled();
      expect(internal.getState).not.toHaveBeenCalled();
      expect(foreign.getState).not.toHaveBeenCalled();
      expect(active.getState).toHaveBeenCalledOnce();
      expect(queueOnly.getState).toHaveBeenCalledOnce();
      expect(legacyPersistence.getRun).toHaveBeenCalledWith(active.id, projectId);
      expect(legacyPersistence.getRun).not.toHaveBeenCalledWith(shadowed.id, projectId);

      await expect(fallback.listLatestByProject(projectId)).resolves.toEqual(selected);
      latestQuery.mockResolvedValueOnce(undefined);
      await expect(service.listLatestByProject(projectId)).resolves.toEqual(selected);
      expect(legacyPersistence.listRunsByProject).toHaveBeenCalledTimes(2);
    } finally {
      await Promise.all([service.close(), fallback.close()]);
    }
  });

  it('同一轮多页面和项目共享队列查询，隔离项目、损坏数据和失败后的新读取', async () => {
    const job = (projectId: string) => ({
      data: {
        runId: `run_${projectId}`,
        attempt: 1,
        snapshot: createRunSnapshot(
          projectId,
          {
            revision: 1,
            nodes: [
              {
                id: 'target',
                type: 'text',
                position: { x: 0, y: 0 },
                data: { label: 'Text', mediaType: 'text', mode: 'generate' },
              },
            ],
            edges: [],
          },
          'target',
        ),
      },
      timestamp: Date.now(),
      getState: async () => 'active',
    });
    state.getJobs = vi.fn(async () => [
      job('first'),
      job('second'),
      { data: null },
      { data: { snapshot: { projectId: 'first' } } },
    ]);
    const service = new BullMqRunService({ connection: { host: '127.0.0.1', port: 6379 } });
    try {
      const [a, b, again, empty] = await Promise.all(
        ['first', 'second', 'first', 'empty'].map((id) => service.listByProject(id)),
      );
      expect(state.getJobs).toHaveBeenCalledOnce();
      expect(a!.map((run) => run.id)).toEqual(['run_first']);
      expect(b!.map((run) => run.id)).toEqual(['run_second']);
      expect(again).toEqual(a);
      expect(again![0]!.snapshot).not.toBe(a![0]!.snapshot);
      expect(empty).toEqual([]);
      state.getJobs.mockRejectedValueOnce(new Error('synthetic Redis failure'));
      await expect(service.listByProject('first')).rejects.toThrow('synthetic Redis failure');
      state.getJobs.mockResolvedValueOnce([]);
      await expect(service.listByProject('first')).resolves.toEqual([]);
      expect(state.getJobs).toHaveBeenCalledTimes(3);
    } finally {
      await service.close();
    }
  });

  it('增量读取项目运行变更时不再扫描队列', async () => {
    const change = {
      id: databaseRunId('run_incremental'),
      updatedAt: new Date('2026-09-17T10:00:05.000Z'),
    };
    state.getJobs = vi.fn(async () => {
      throw new Error('incremental project run changes must not scan the queue');
    });
    const persistence = {
      ensureRun: vi.fn(async () => undefined),
      listRunChangesByProject: vi.fn(async () => [change]),
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: persistence as never,
    });
    const since = new Date('2026-09-17T10:00:00.000Z');

    await expect(service.listProjectRunChanges('project_1', since)).resolves.toEqual([
      { id: change.id, updatedAt: change.updatedAt.toISOString() },
    ]);
    expect(persistence.listRunChangesByProject).toHaveBeenCalledWith('project_1', since);
    await service.listProjectRunChanges('project_1', since, change);
    expect(persistence.listRunChangesByProject).toHaveBeenLastCalledWith(
      'project_1',
      since,
      200,
      change,
    );
    await service.close();
  });

  it('批量读取 SSE 详情时保持队列现态、外部 ID、顺序与项目隔离', async () => {
    const projectId = '123e4567-e89b-42d3-a456-426614174001';
    const otherProjectId = '123e4567-e89b-42d3-a456-426614174002';
    const snapshot = createRunSnapshot(
      projectId,
      {
        revision: 1,
        nodes: [
          {
            id: 'target',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'target',
    );
    const ids = {
      active: 'run_active',
      recovered: 'run_recovered',
      expired: 'run_expired',
      expiredDuringRead: 'run_expired_during_read',
      unknownWithoutDurable: 'run_unknown_without_durable',
      legacy: databaseRunId('run_legacy'),
      missing: databaseRunId('run_missing'),
      other: databaseRunId('run_other'),
    };
    const requested = [
      ids.active,
      ids.recovered,
      ids.other,
      ids.expired,
      ids.expiredDuringRead,
      ids.unknownWithoutDurable,
      ids.missing,
      ids.legacy,
    ].map(databaseRunId);
    const createdAt = '2026-09-17T10:00:00.000Z';
    const updatedAt = '2026-09-17T10:00:05.000Z';
    const durable: RunRecord = {
      id: databaseRunId(ids.recovered),
      projectId,
      targetNodeId: 'target',
      status: 'succeeded',
      progress: 100,
      attempt: 1,
      provider: 'mock',
      modelAlias: snapshot.modelAlias,
      snapshot,
      result: {
        provider: 'mock',
        summary: 'persisted result',
        targetNodeId: 'target',
        mediaType: 'text',
        inputCount: 0,
      },
      createdAt,
      updatedAt,
    };
    const makeJob = (
      runId: string,
      state: 'active' | 'completed' | 'unknown',
      runSnapshot = snapshot,
    ) => ({
      id: runId,
      data: { runId, snapshot: runSnapshot, attempt: 1, provider: 'mock', cancelRequested: false },
      timestamp: Date.parse(createdAt),
      getState: vi.fn(async () => state),
    });
    const active = {
      ...makeJob(ids.active, 'active'),
      progress: { status: 'running', progress: 42, updatedAt: createdAt },
    };
    const recovered = makeJob(ids.recovered, 'completed');
    const expiredDuringRead = {
      ...makeJob(ids.expiredDuringRead, 'unknown'),
      progress: { status: 'running', progress: 33, updatedAt: createdAt },
    };
    const unknownWithoutDurable = makeJob(ids.unknownWithoutDurable, 'unknown');
    const other = makeJob(ids.other, 'active', { ...snapshot, projectId: otherProjectId });
    const queue = new Map([
      [ids.active, active],
      [ids.recovered, recovered],
      [ids.expiredDuringRead, expiredDuringRead],
      [ids.unknownWithoutDurable, unknownWithoutDurable],
      [ids.other, other],
    ]);
    state.getJob = vi.fn(async (id: string) => queue.get(id));
    state.getJobs = vi.fn();
    const getRun = vi.fn();
    const nodeTimings = { target: { nodeId: 'target', startedAt: createdAt } };
    const getRunsByProjectIds = vi.fn(async () => [
      { ...durable, id: ids.legacy },
      { ...durable, id: ids.other, projectId: otherProjectId },
      { ...durable, id: databaseRunId(ids.expired) },
      { ...durable, id: databaseRunId(ids.expiredDuringRead) },
      durable,
      { ...durable, id: databaseRunId(ids.active), userId: otherProjectId, nodeTimings },
    ]);
    const findMany = vi.fn(async () =>
      [
        ids.expired,
        ids.expiredDuringRead,
        ids.unknownWithoutDurable,
        ids.recovered,
        ids.active,
      ].map((runId) => ({
        databaseRunId: databaseRunId(runId),
        runId,
      })),
    );
    const findUnique = vi.fn();
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      execution: new PrismaExecutionService({
        executionAuthorization: { findMany, findUnique },
      } as never),
      persistence: { ensureRun: vi.fn(), getRun, getRunsByProjectIds } as never,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(service.getProjectRunChanges(projectId, [])).resolves.toEqual([]);
      expect(findMany).not.toHaveBeenCalled();
      expect(getRunsByProjectIds).not.toHaveBeenCalled();

      await expect(service.getProjectRunChanges(projectId, requested)).resolves.toEqual([
        expect.objectContaining({
          id: ids.active,
          status: 'running',
          progress: 42,
          userId: otherProjectId,
          nodeTimings,
        }),
        expect.objectContaining({
          id: ids.recovered,
          status: 'succeeded',
          result: durable.result,
          updatedAt,
        }),
        undefined,
        expect.objectContaining({ id: ids.expired, status: 'succeeded' }),
        { ...durable, id: ids.expiredDuringRead },
        expect.objectContaining({ id: ids.unknownWithoutDurable, status: 'queued', progress: 0 }),
        undefined,
        expect.objectContaining({ id: ids.legacy, status: 'succeeded' }),
      ]);
      expect(findMany).toHaveBeenCalledExactlyOnceWith({
        where: { projectId, databaseRunId: { in: requested } },
        select: { databaseRunId: true, runId: true },
      });
      expect(getRunsByProjectIds).toHaveBeenCalledExactlyOnceWith(projectId, requested);
      expect(findUnique).not.toHaveBeenCalled();
      expect(getRun).not.toHaveBeenCalled();
      expect(state.getJobs).not.toHaveBeenCalled();
      expect(state.getJob.mock.calls.flat()).toEqual([
        ids.active,
        ids.recovered,
        ids.other,
        ids.expired,
        ids.expiredDuringRead,
        ids.unknownWithoutDurable,
        ids.missing,
        ids.legacy,
      ]);
      expect(active.getState).toHaveBeenCalledOnce();
      expect(recovered.getState).toHaveBeenCalledOnce();
      expect(expiredDuringRead.getState).toHaveBeenCalledOnce();
      expect(unknownWithoutDurable.getState).toHaveBeenCalledOnce();
      expect(other.getState).not.toHaveBeenCalled();
      const lastQueueRead = recovered.getState.mock.invocationCallOrder[0]!;
      expect(getRunsByProjectIds.mock.invocationCallOrder[0]).toBeGreaterThan(lastQueueRead);

      findMany.mockRejectedValueOnce(new Error('transient authorization failure'));
      await expect(service.getProjectRunChanges(projectId, requested)).rejects.toThrow(
        'transient authorization failure',
      );
      active.getState.mockRejectedValueOnce(new Error('transient queue failure'));
      await expect(service.getProjectRunChanges(projectId, requested)).rejects.toThrow(
        'transient queue failure',
      );
      getRunsByProjectIds.mockRejectedValueOnce(new Error('transient persistence failure'));
      await expect(service.getProjectRunChanges(projectId, requested)).rejects.toThrow(
        'transient persistence failure',
      );
      await expect(service.getProjectRunChanges(projectId, requested)).resolves.toHaveLength(
        requested.length,
      );
      expect(findMany).toHaveBeenCalledTimes(5);
      expect(getRunsByProjectIds).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
      await service.close();
    }
  });

  it('未提供批量持久化时通过原 get 获取并保留缺失位置', async () => {
    const service = new BullMqRunService({ connection: { host: '127.0.0.1', port: 6379 } });
    const get = vi.spyOn(service, 'get');
    const sameProject = { id: 'a', projectId: 'p1' } as RunRecord;
    get
      .mockResolvedValueOnce(sameProject)
      .mockResolvedValueOnce({ ...sameProject, projectId: 'p2' });
    get.mockResolvedValueOnce(undefined);
    try {
      await expect(service.getProjectRunChanges('p1', ['a', 'b', 'c'])).resolves.toEqual([
        sameProject,
        undefined,
        undefined,
      ]);
      expect(get.mock.calls).toEqual([['a'], ['b'], ['c']]);
    } finally {
      await service.close();
    }
  });

  it('持久化不支持增量查询时回退到按游标过滤的项目列表', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 9,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    const runId = 'run_change_fallback';
    state.getJobs = vi.fn(async () => [
      {
        id: runId,
        data: { runId, snapshot, attempt: 1, provider: 'newapi', cancelRequested: false },
        progress: { status: 'succeeded', progress: 100, updatedAt: '2026-09-17T10:00:03.000Z' },
        returnvalue: undefined,
        timestamp: Date.parse('2026-09-17T10:00:00.000Z'),
        async getState() {
          return 'completed';
        },
      },
    ]);
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: { ensureRun: vi.fn(async () => undefined) } as never,
    });

    await expect(
      service.listProjectRunChanges('project_1', new Date('2026-09-17T10:00:02.000Z')),
    ).resolves.toEqual([{ id: runId, updatedAt: '2026-09-17T10:00:03.000Z' }]);
    // 游标之后没有变化的运行不应重复返回。
    await expect(
      service.listProjectRunChanges('project_1', new Date('2026-09-17T10:00:04.000Z')),
    ).resolves.toEqual([]);
    await service.close();
  });

  it('marks a completed job with an invalid result envelope as failed', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    state.job = {
      id: 'run_1',
      data: {
        runId: 'run_1',
        snapshot,
        attempt: 1,
        provider: 'mock',
        cancelRequested: false,
      },
      progress: undefined,
      returnvalue: { status: 'succeeded', progress: 100, result: { malformed: true } },
      timestamp: Date.now(),
      async getState() {
        return 'completed';
      },
    };

    const service = new BullMqRunService({ connection: { host: '127.0.0.1', port: 6379 } });
    await expect(service.get('run_1')).resolves.toMatchObject({
      status: 'failed',
      error: 'worker returned an invalid run result',
    });
    await service.close();
  });

  it('recovers the durable succeeded result when the completed envelope is invalid', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    state.job = {
      id: 'run_reconcile',
      data: {
        runId: 'run_reconcile',
        snapshot,
        attempt: 1,
        provider: 'mock',
        cancelRequested: false,
      },
      progress: undefined,
      // Worker 已经在返回前写入 `succeeded` 行；队列返回值却被截断成缺少必填字段。
      returnvalue: { status: 'succeeded', progress: 100, result: { malformed: true } },
      timestamp: Date.now(),
      async getState() {
        return 'completed';
      },
    };
    const durableRun: RunRecord = {
      id: 'run_reconcile',
      userId: '123e4567-e89b-42d3-a456-426614174001',
      projectId: snapshot.projectId,
      targetNodeId: snapshot.targetNodeId,
      status: 'succeeded',
      progress: 100,
      attempt: 1,
      provider: 'mock',
      modelAlias: snapshot.modelAlias,
      snapshot,
      result: {
        provider: 'mock',
        summary: 'durable result',
        targetNodeId: snapshot.targetNodeId,
        mediaType: 'text',
        inputCount: 0,
      },
      createdAt: '2026-09-17T10:00:00.000Z',
      updatedAt: '2026-09-17T10:00:05.000Z',
    };
    const persistence = {
      ensureRun: vi.fn(async () => undefined),
      getRun: vi.fn(async () => durableRun),
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: persistence as never,
    });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const record = await service.get('run_reconcile');

    expect(record).toMatchObject({
      id: 'run_reconcile',
      status: 'succeeded',
      progress: 100,
      result: {
        provider: 'mock',
        summary: 'durable result',
        targetNodeId: 'node_text',
        mediaType: 'text',
        inputCount: 0,
      },
      // 队列没有提供完成时间时必须采用持久化行的更新时间。
      updatedAt: '2026-09-17T10:00:05.000Z',
    });
    expect(record?.error).toBeUndefined();
    expect(persistence.getRun).toHaveBeenCalledWith('run_reconcile');
    expect(JSON.stringify(warn.mock.calls)).toContain('run_reconcile');
    warn.mockRestore();
    await service.close();
  });

  it('recovers the durable result when a succeeded envelope omits it', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    state.job = {
      id: 'run_reconcile_missing_result',
      data: {
        runId: 'run_reconcile_missing_result',
        snapshot,
        attempt: 1,
        provider: 'mock',
        cancelRequested: false,
      },
      progress: { status: 'processing', progress: 100, updatedAt: '2026-09-17T10:00:04.000Z' },
      // 信封本身合法，但成功运行必须携带结果。
      returnvalue: { status: 'succeeded', progress: 100 },
      timestamp: Date.now(),
      async getState() {
        return 'completed';
      },
    };
    const durableRun: RunRecord = {
      id: 'run_reconcile_missing_result',
      projectId: snapshot.projectId,
      targetNodeId: snapshot.targetNodeId,
      status: 'succeeded',
      progress: 100,
      attempt: 1,
      provider: 'mock',
      modelAlias: snapshot.modelAlias,
      snapshot,
      result: {
        provider: 'mock',
        summary: 'durable result',
        targetNodeId: snapshot.targetNodeId,
        mediaType: 'text',
        inputCount: 0,
      },
      createdAt: '2026-09-17T10:00:00.000Z',
      updatedAt: '2026-09-17T10:00:05.000Z',
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: { ensureRun: vi.fn(), getRun: vi.fn(async () => durableRun) } as never,
    });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(service.get('run_reconcile_missing_result')).resolves.toMatchObject({
      status: 'succeeded',
      progress: 100,
      result: { summary: 'durable result' },
      // 队列进度给出了时间时仍然优先队列值。
      updatedAt: '2026-09-17T10:00:04.000Z',
    });
    warn.mockRestore();
    await service.close();
  });

  it('does not promote a durable failed run when the completed envelope is invalid', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    state.job = {
      id: 'run_durable_failed',
      data: {
        runId: 'run_durable_failed',
        snapshot,
        attempt: 1,
        provider: 'mock',
        cancelRequested: false,
      },
      progress: undefined,
      returnvalue: { status: 'succeeded', progress: 100, result: { malformed: true } },
      timestamp: Date.now(),
      async getState() {
        return 'completed';
      },
    };
    const durableRun: RunRecord = {
      id: 'run_durable_failed',
      projectId: snapshot.projectId,
      targetNodeId: snapshot.targetNodeId,
      status: 'failed',
      progress: 100,
      attempt: 1,
      provider: 'mock',
      modelAlias: snapshot.modelAlias,
      snapshot,
      error: 'provider rejected the request',
      createdAt: '2026-09-17T10:00:00.000Z',
      updatedAt: '2026-09-17T10:00:05.000Z',
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: { ensureRun: vi.fn(), getRun: vi.fn(async () => durableRun) } as never,
    });

    await expect(service.get('run_durable_failed')).resolves.toMatchObject({
      status: 'failed',
      error: 'worker returned an invalid run result',
    });
    await service.close();
  });

  it('keeps the worker failedReason string as the run error', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    state.job = {
      id: 'run_failed_reason',
      data: {
        runId: 'run_failed_reason',
        snapshot,
        attempt: 1,
        provider: 'newapi',
        cancelRequested: false,
      },
      progress: { status: 'failed', progress: 80, updatedAt: new Date().toISOString() },
      returnvalue: undefined,
      failedReason: 'New API 视频任务失败（status=failed, task=task_demo）',
      timestamp: Date.now(),
      async getState() {
        return 'failed';
      },
    };
    const service = new BullMqRunService({ connection: { host: '127.0.0.1', port: 6379 } });
    await expect(service.get('run_failed_reason')).resolves.toMatchObject({
      status: 'failed',
      error: 'New API 视频任务失败（status=failed, task=task_demo）',
    });
    await service.close();
  });

  it('recovers an idempotent request when BullMQ rejects a concurrent duplicate add', async () => {
    const snapshot = createRunSnapshot(
      'project_1',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    const existingJob = {
      id: createIdempotentRunId('project_1', 'same-request'),
      data: {
        runId: createIdempotentRunId('project_1', 'same-request'),
        snapshot,
        attempt: 1,
        provider: 'mock',
        idempotencyKey: 'same-request',
        cancelRequested: false,
      },
      progress: undefined,
      returnvalue: undefined,
      timestamp: Date.now(),
      async getState() {
        return 'waiting';
      },
    };
    state.getJob = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(existingJob);
    state.add = vi.fn().mockRejectedValue(new Error('job already exists'));
    const service = new BullMqRunService({ connection: { host: '127.0.0.1', port: 6379 } });

    await expect(
      service.create(snapshot, { idempotencyKey: 'same-request' }),
    ).resolves.toMatchObject({
      id: createIdempotentRunId('project_1', 'same-request'),
      status: 'queued',
    });
    expect(state.add).toHaveBeenCalledTimes(1);
    expect(state.getJob).toHaveBeenCalledTimes(2);
    await service.close();
  });

  it('cancels a durable run after its BullMQ job has expired', async () => {
    const snapshot = createRunSnapshot(
      'project_cancel',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    const durableRun = {
      id: 'run_expired_cancel',
      projectId: snapshot.projectId,
      targetNodeId: snapshot.targetNodeId,
      status: 'running' as const,
      progress: 45,
      attempt: 1,
      provider: 'newapi' as const,
      modelAlias: snapshot.modelAlias,
      snapshot,
      providerJob: {
        id: 'provider_job_run_expired_cancel',
        provider: 'newapi' as const,
        platformJobId: 'platform-cancel-1',
        status: 'running' as const,
        progress: 45,
        createdAt: '2026-08-27T00:00:00.000Z',
        updatedAt: '2026-08-27T00:01:00.000Z',
      },
      createdAt: '2026-08-27T00:00:00.000Z',
      updatedAt: '2026-08-27T00:01:00.000Z',
    };
    state.getJob = vi.fn(async () => undefined);
    const updateRun = vi.fn(async () => undefined);
    const persistence = {
      ensureRun: vi.fn(async () => undefined),
      getRun: vi.fn(async () => durableRun),
      updateRun,
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: persistence as never,
    });

    await expect(service.cancel(durableRun.id)).resolves.toMatchObject({
      id: durableRun.id,
      status: 'cancel_requested',
      progress: 45,
    });
    expect(updateRun).toHaveBeenCalledWith({ runId: durableRun.id, status: 'cancel_requested' });
    await service.close();
  });

  it('applies a provider webhook from durable provider-job state after queue cleanup', async () => {
    const snapshot = createRunSnapshot(
      'project_webhook_expired',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_video',
            type: 'video',
            position: { x: 0, y: 0 },
            data: { label: 'Video', mediaType: 'video', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_video',
    );
    const durableRun = {
      id: 'run_db_uuid',
      projectId: snapshot.projectId,
      targetNodeId: snapshot.targetNodeId,
      status: 'running' as const,
      progress: 45,
      attempt: 1,
      provider: 'newapi' as const,
      modelAlias: snapshot.modelAlias,
      snapshot,
      providerJob: {
        id: 'provider_job_run_db_uuid',
        provider: 'newapi' as const,
        platformJobId: 'platform-webhook-expired-1',
        status: 'submitted' as const,
        progress: 5,
        createdAt: '2026-08-27T00:00:00.000Z',
        updatedAt: '2026-08-27T00:01:00.000Z',
      },
      createdAt: '2026-08-27T00:00:00.000Z',
      updatedAt: '2026-08-27T00:01:00.000Z',
    };
    state.getJobs = vi.fn(async () => []);
    const upsertProviderJob = vi.fn(async () => undefined);
    const updateRun = vi.fn(async () => undefined);
    const getRunByProviderJob = vi.fn(async () => durableRun);
    const persistence = {
      ensureRun: vi.fn(async () => undefined),
      getRunByProviderJob,
      upsertProviderJob,
      updateRun,
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: persistence as never,
    });

    await expect(
      service.applyProviderWebhook({
        provider: 'newapi',
        platformJobId: durableRun.providerJob.platformJobId,
        status: 'succeeded',
      }),
    ).resolves.toMatchObject({
      id: durableRun.id,
      status: 'succeeded',
      providerJob: { status: 'succeeded', progress: 100 },
    });
    expect(getRunByProviderJob).toHaveBeenCalledWith(
      'newapi',
      durableRun.providerJob.platformJobId,
    );
    expect(upsertProviderJob).toHaveBeenCalled();
    expect(updateRun).toHaveBeenCalledWith({ runId: durableRun.id, status: 'succeeded' });
    await service.close();
  });

  function createOutboxFixture() {
    const userId = '123e4567-e89b-42d3-a456-426614174001';
    const snapshot: RunSnapshot = {
      ...createRunSnapshot(
        'project_outbox',
        {
          revision: 1,
          nodes: [
            {
              id: 'node_image',
              type: 'image',
              position: { x: 0, y: 0 },
              data: { label: 'Image', mediaType: 'image', mode: 'generate' },
            },
          ],
          edges: [],
        },
        'node_image',
      ),
      executionBindings: {
        node_image: {
          credentialId: 'synthetic-globalstore-credential',
          credentialVersion: 1,
          modelAlias: 'mock-image',
          mediaType: 'image',
          provider: 'globalstore',
          contract: 'globalstore-model-center-image-v2',
        },
      },
    };
    type Entry = {
      id: string;
      runId: string;
      queueName: string;
      createdAt: Date;
      publishedAt: Date | null;
      attempts: number;
      lastError: string | null;
      payload: RunJobData;
    };
    const queueName = 'test-outbox';
    const entries = new Map<string, Entry>();
    const jobs = new Map<
      string,
      { data: RunJobData; timestamp: number; getState(): Promise<string> }
    >();
    const rejectedRunIds = new Set<string>();
    const createEntry = (runId: string, idempotencyKey?: string) => {
      const entry: Entry = {
        id: `row-${String(entries.size).padStart(3, '0')}`,
        runId,
        queueName,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        publishedAt: null,
        attempts: 0,
        lastError: null,
        payload: {
          runId,
          userId,
          snapshot,
          idempotencyKey,
          attempt: 1,
          provider: 'newapi',
          cancelRequested: false,
        },
      };
      entries.set(entry.id, entry);
      return entry;
    };
    state.getJob = vi.fn(async (runId: string) => jobs.get(runId));
    const publish = vi.fn(async (_name: string, data: RunJobData, { jobId }: { jobId: string }) => {
      if (rejectedRunIds.has(jobId)) throw new Error('synthetic queue publication failure');
      const job = { data, timestamp: Date.now(), getState: async () => 'waiting' };
      jobs.set(jobId, job);
      return job;
    });
    state.add = publish;
    const findMany = vi.fn(({ where, take, select }: Prisma.RunOutboxFindManyArgs) => {
      if (!where || where.queueName !== queueName || where.publishedAt !== null)
        throw new Error('invalid fixture candidate query');
      const after = where.OR?.[1]?.id as { gt: string } | undefined;
      return [...entries.values()]
        .filter(
          (entry) => entry.publishedAt === null && (!where.runId || where.runId === entry.runId),
        )
        .filter((entry) => !after || entry.id > after.gt)
        .slice(0, take)
        .map(({ id, runId, createdAt }) => (select ? { id, runId, createdAt } : { id, runId }));
    });
    const updateMany = vi.fn(async ({ where }: Prisma.RunOutboxUpdateManyArgs) => {
      const entry = entries.get(String(where?.id));
      if (!entry || (where?.publishedAt === null && entry.publishedAt !== null))
        return { count: 0 };
      entry.attempts += 1;
      entry.lastError = 'queue_publish_failed';
      return { count: 1 };
    });
    const prisma = {
      runOutbox: {
        findMany,
        findUniqueOrThrow: vi.fn(async ({ where }: Prisma.RunOutboxFindUniqueOrThrowArgs) =>
          entries.get(String(where.id)),
        ),
        update: vi.fn(
          async ({ where, data }: { where: { id: string }; data: { publishedAt: Date } }) => {
            const entry = entries.get(where.id)!;
            entry.publishedAt = data.publishedAt;
            entry.attempts += 1;
            entry.lastError = null;
            return entry;
          },
        ),
        updateMany,
      },
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn((action: (transaction: unknown) => Promise<unknown>) => action(prisma)),
    };
    const createSubmission = vi.fn(
      async ({ runId, idempotencyKey }: CreateExecutionSubmissionInput) => {
        if (![...entries.values()].some((entry) => entry.runId === runId))
          createEntry(runId, idempotencyKey);
      },
    );
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      queueName,
      providerName: 'newapi',
      execution: { prisma, createSubmission } as never,
    });
    return {
      service,
      userId,
      snapshot,
      createEntry,
      rejectedRunIds,
      jobs,
      publish,
      findMany,
      updateMany,
    };
  }

  it('新提交只派发自身，旧积压记录失败仍可在本轮发布后续批次', async () => {
    const { service, userId, snapshot, createEntry, rejectedRunIds, jobs, publish, findMany } =
      createOutboxFixture();
    const old = createEntry('old-failed');
    rejectedRunIds.add(old.runId);
    const healthy = Array.from({ length: 50 }, (_, index) => createEntry(`healthy-${index}`));
    try {
      const accepted = await service.create(snapshot, { userId, idempotencyKey: 'new-generation' });
      expect([...jobs.keys()]).toEqual([accepted.id]);
      expect(old.attempts).toBe(0);
      expect(findMany).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          where: expect.objectContaining({ runId: accepted.id }),
          select: { id: true, runId: true, createdAt: true },
          take: 1,
        }),
      );

      await expect(service.dispatchOutbox()).rejects.toThrow('synthetic queue publication failure');
      expect(old).toMatchObject({
        publishedAt: null,
        attempts: 1,
        lastError: 'queue_publish_failed',
      });
      expect(healthy.every((entry) => entry.publishedAt && jobs.has(entry.runId))).toBe(true);
      expect(findMany).toHaveBeenCalledTimes(3);
      expect(findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [
              { createdAt: { gt: healthy[48]!.createdAt } },
              { createdAt: healthy[48]!.createdAt, id: { gt: healthy[48]!.id } },
            ],
          }),
        }),
      );

      rejectedRunIds.delete(old.runId);
      await service.dispatchOutbox();
      const callsAfterRecovery = publish.mock.calls.length;
      await service.dispatchOutbox();
      expect(publish).toHaveBeenCalledTimes(callsAfterRecovery);
      expect(jobs.size).toBe(52);
      expect(old).toMatchObject({ publishedAt: expect.any(Date), attempts: 2, lastError: null });
    } finally {
      await service.close();
    }
  });

  it('定向派发保留原错误且失败记账不得覆盖并发成功', async () => {
    const { service, createEntry, rejectedRunIds, jobs, updateMany } = createOutboxFixture();
    const old = createEntry('concurrent-publish');
    const unrelated = createEntry('unrelated');
    rejectedRunIds.add(old.runId);
    const recordFailure = updateMany.getMockImplementation()!;
    updateMany.mockImplementationOnce(async (input) => {
      rejectedRunIds.delete(old.runId);
      await service.dispatchOutbox(old.runId);
      return recordFailure(input);
    });
    try {
      await expect(service.dispatchOutbox(old.runId)).rejects.toThrow(
        'synthetic queue publication failure',
      );
      expect([...jobs.keys()]).toEqual([old.runId]);
      expect(old).toMatchObject({ publishedAt: expect.any(Date), attempts: 1, lastError: null });
      expect(unrelated).toMatchObject({ publishedAt: null, attempts: 0, lastError: null });
    } finally {
      await service.close();
    }
  });

  /** 用持久授权和 outbox 桩验证同一视频任务的队列恢复，不连接真实 Provider。 */
  function createRecoveryFixture() {
    const runId = 'run_recover_video';
    const userId = '123e4567-e89b-42d3-a456-426614174001';
    const snapshot = createRunSnapshot(
      'project_recover',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_video',
            type: 'video',
            position: { x: 0, y: 0 },
            data: { label: 'Video', mediaType: 'video', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_video',
    );
    const payload = {
      runId,
      userId,
      snapshot,
      attempt: 1,
      provider: 'newapi' as const,
      cancelRequested: false,
    };
    const durable: RunRecord = {
      id: runId,
      userId,
      projectId: snapshot.projectId,
      targetNodeId: snapshot.targetNodeId,
      status: 'failed',
      progress: 80,
      attempt: 1,
      provider: 'newapi',
      modelAlias: snapshot.modelAlias,
      snapshot,
      createdAt: '2026-10-07T00:00:00.000Z',
      updatedAt: '2026-10-07T00:01:00.000Z',
    };
    const outbox = {
      id: 'outbox_recover_video',
      runId,
      queueName: 'multimodal-canvas-runs',
      payload: { ...payload } as typeof payload & { retrieveOnly?: boolean },
      publishedAt: new Date() as Date | null,
    };
    let jobState = 'failed';
    const job = {
      id: runId,
      data: { ...payload },
      progress: { status: 'failed', progress: 80, updatedAt: durable.updatedAt },
      returnvalue: undefined as { status: string; progress: number } | undefined,
      failedReason: '上游查询超时',
      timestamp: Date.parse(durable.createdAt),
      getState: vi.fn(async () => jobState),
      updateData: vi.fn(async (data: typeof outbox.payload) => {
        state.job.data = data;
      }),
      updateProgress: vi.fn(async (progress: typeof job.progress) => {
        state.job.progress = progress;
      }),
      retry: vi.fn(async () => {
        jobState = 'waiting';
      }),
    };
    state.job = job;
    state.getJob = vi.fn(async () => state.job);
    state.add = vi.fn(async (_name: string, data: typeof outbox.payload) => {
      state.job = {
        ...job,
        data,
        progress: undefined,
        getState: vi.fn(async () => 'waiting'),
      };
      return state.job;
    });
    const requestRecovery = vi.fn(async (_id: string, _queue: string, retrieveOnly: boolean) => {
      outbox.payload = {
        ...outbox.payload,
        ...(retrieveOnly
          ? {
              retrieveOnly: true,
              cancelRequested:
                durable.status === 'cancelled' ? false : outbox.payload.cancelRequested,
            }
          : {}),
      };
      outbox.publishedAt = null;
      return true;
    });
    const requestCancellation = vi.fn(async () => {
      durable.status = 'cancel_requested';
      outbox.payload.cancelRequested = true;
      return durable;
    });
    const update = vi.fn(async ({ data }: { data: { publishedAt?: Date | null } }) => {
      if (data.publishedAt !== undefined) outbox.publishedAt = data.publishedAt;
      return outbox;
    });
    const findRunStatus = vi.fn(async () => ({ status: durable.status.toUpperCase() }));
    let transactionTail: Promise<unknown> = Promise.resolve();
    const prisma = {
      runOutbox: {
        findMany: vi.fn(async () => (outbox.publishedAt ? [] : [structuredClone(outbox)])),
        findUniqueOrThrow: vi.fn(async () => outbox),
        update,
        updateMany: vi.fn(async () => ({ count: outbox.publishedAt ? 0 : 1 })),
      },
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn((action: (transaction: unknown) => Promise<unknown>) => {
        const result = transactionTail.then(() =>
          action({ ...prisma, run: { findUnique: findRunStatus } }),
        );
        transactionTail = result.catch(() => undefined);
        return result;
      }),
    };
    const execution = {
      resolveRunId: vi.fn(async (id: string) => id),
      requestRecovery,
      requestCancellation,
      prisma,
    };
    const persistence = {
      getRun: vi.fn(async () => durable),
      updateRun: vi.fn(async ({ status }: { status: RunRecord['status'] }) => {
        durable.status = status;
      }),
    };
    const service = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      execution: execution as never,
      persistence: persistence as never,
    });
    return {
      runId,
      job,
      durable,
      outbox,
      requestRecovery,
      requestCancellation,
      prisma,
      findRunStatus,
      persistence,
      service,
      setState: (value: string) => {
        jobState = value;
      },
    };
  }

  it.each(['cancel_requested', 'cancelled'] as const)(
    '从持锁事务读到 %s 时按取消标志投递，避免从连接池读取完整 Run',
    async (status) => {
      const { runId, durable, outbox, prisma, findRunStatus, persistence, service } =
        createRecoveryFixture();
      state.job = undefined;
      durable.status = status;
      outbox.publishedAt = null;
      expect(outbox.payload.cancelRequested).toBe(false);
      persistence.getRun.mockRejectedValue(new Error('synthetic external pool exhausted'));
      try {
        await service.dispatchOutbox(runId);
        await service.dispatchOutbox();
        expect(persistence.getRun).not.toHaveBeenCalled();
        expect(findRunStatus).toHaveBeenCalledExactlyOnceWith({
          where: { id: databaseRunId(runId) },
          select: { status: true },
        });
        expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
          findRunStatus.mock.invocationCallOrder[0]!,
        );
        expect(state.add).toHaveBeenCalledExactlyOnceWith(
          'run',
          expect.objectContaining({ runId, cancelRequested: true }),
          expect.objectContaining({ jobId: runId }),
        );
        expect(outbox.publishedAt).toBeInstanceOf(Date);
      } finally {
        await service.close();
      }
    },
  );

  it('队列任务消失后仍沿原出站记录投递取消，不重复创建视频', async () => {
    const { runId, durable, outbox, requestCancellation, requestRecovery, service } =
      createRecoveryFixture();
    durable.status = 'running';
    state.job = undefined;
    try {
      await expect(service.cancel(runId)).resolves.toMatchObject({
        id: runId,
        status: 'cancel_requested',
      });
      expect(requestCancellation).toHaveBeenCalledOnce();
      expect(requestRecovery).toHaveBeenCalledExactlyOnceWith(runId, 'multimodal-canvas-runs');
      expect(outbox.payload).toMatchObject({ runId, cancelRequested: true });
      expect(state.add).toHaveBeenCalledOnce();
      expect(state.job?.data).toMatchObject({ runId, cancelRequested: true });
      expect(state.job?.data.retrieveOnly).not.toBe(true);
    } finally {
      await service.close();
    }
  });

  it('失败视频任务只读恢复先复核授权，再用原 Job 重新排队并更新进度时间', async () => {
    const { runId, job, durable, outbox, requestRecovery, service } = createRecoveryFixture();
    try {
      const recovered = await service.recover(runId, { retrieveOnly: true });
      expect(recovered).toMatchObject({
        id: runId,
        attempt: 1,
        status: 'queued',
        progress: 0,
      });
      expect(Date.parse(recovered.updatedAt)).toBeGreaterThan(Date.parse(durable.updatedAt));
      expect(requestRecovery).toHaveBeenCalledExactlyOnceWith(
        runId,
        'multimodal-canvas-runs',
        true,
      );
      expect(job.updateData).toHaveBeenCalledWith({ ...job.data, retrieveOnly: true });
      expect(requestRecovery.mock.invocationCallOrder[0]).toBeLessThan(
        job.updateData.mock.invocationCallOrder[0]!,
      );
      expect(job.updateProgress).toHaveBeenCalledWith({
        status: 'queued',
        progress: 0,
        updatedAt: recovered.updatedAt,
      });
      expect(job.retry.mock.invocationCallOrder[0]).toBeLessThan(
        job.updateProgress.mock.invocationCallOrder[0]!,
      );
      expect(job.retry).toHaveBeenCalledExactlyOnceWith('failed');
      expect(state.add).not.toHaveBeenCalled();
      expect(outbox.publishedAt).toBeInstanceOf(Date);
      await expect(service.recover(runId, { retrieveOnly: true })).rejects.toMatchObject({
        code: 'invalid_state',
      });
      expect(requestRecovery).toHaveBeenCalledTimes(1);
    } finally {
      await service.close();
    }
  });

  it('已完成的本地取消 Job 仅在只读核验后按原 ID 重新入队', async () => {
    const { runId, job, durable, outbox, requestRecovery, service, setState } =
      createRecoveryFixture();
    durable.status = 'cancelled';
    outbox.payload.cancelRequested = true;
    job.data.cancelRequested = true;
    setState('completed');
    job.returnvalue = { status: 'cancelled', progress: 80 };
    try {
      await expect(service.recover(runId, { retrieveOnly: true })).resolves.toMatchObject({
        id: runId,
        status: 'queued',
      });
      expect(requestRecovery).toHaveBeenCalledOnce();
      expect(job.updateData).toHaveBeenCalledWith(
        expect.objectContaining({ cancelRequested: false, retrieveOnly: true }),
      );
      expect(job.retry).toHaveBeenCalledExactlyOnceWith('completed');
      expect(state.add).not.toHaveBeenCalled();
      expect(outbox.payload.cancelRequested).toBe(false);
    } finally {
      await service.close();
    }
  });

  it('历史取消 Job 已丢失时仍只投递取消标志清除的原任务', async () => {
    const { runId, durable, outbox, requestRecovery, service } = createRecoveryFixture();
    durable.status = 'cancelled';
    outbox.payload.cancelRequested = true;
    state.job = undefined;
    try {
      await expect(service.recover(runId, { retrieveOnly: true })).resolves.toMatchObject({
        id: runId,
        status: 'queued',
      });
      expect(requestRecovery).toHaveBeenCalledOnce();
      expect(state.add).toHaveBeenCalledWith(
        'run',
        expect.objectContaining({ runId, cancelRequested: false, retrieveOnly: true }),
        expect.anything(),
      );
      expect(outbox.payload.cancelRequested).toBe(false);
    } finally {
      await service.close();
    }
  });

  it.each(['active', 'waiting', 'delayed'])(
    '只读恢复不改写仍处于 %s 的 Job',
    async (queueState) => {
      const { runId, job, requestRecovery, service, setState } = createRecoveryFixture();
      setState(queueState);
      try {
        await expect(service.recover(runId, { retrieveOnly: true })).rejects.toMatchObject({
          code: 'invalid_state',
        });
        expect(requestRecovery).not.toHaveBeenCalled();
        expect(job.updateData).not.toHaveBeenCalled();
        expect(job.retry).not.toHaveBeenCalled();
      } finally {
        await service.close();
      }
    },
  );

  it('队列 Job 丢失时仍只投递带 retrieveOnly 的原 Run', async () => {
    const { runId, job, requestRecovery, service } = createRecoveryFixture();
    state.job = undefined;
    try {
      await expect(service.recover(runId, { retrieveOnly: true })).resolves.toMatchObject({
        id: runId,
        attempt: 1,
        status: 'queued',
      });
      expect(requestRecovery).toHaveBeenCalledExactlyOnceWith(
        runId,
        'multimodal-canvas-runs',
        true,
      );
      expect(state.add).toHaveBeenCalledExactlyOnceWith(
        'run',
        expect.objectContaining({ runId, retrieveOnly: true }),
        expect.objectContaining({ jobId: runId }),
      );
      expect(job.retry).not.toHaveBeenCalled();
    } finally {
      await service.close();
    }
  });

  it('普通 outbox 派发不重试失败 Job', async () => {
    const { runId, job, outbox, service } = createRecoveryFixture();
    outbox.publishedAt = null;
    try {
      await service.dispatchOutbox(runId);
      expect(job.updateData).not.toHaveBeenCalled();
      expect(job.retry).not.toHaveBeenCalled();
      expect(outbox.publishedAt).toBeInstanceOf(Date);
    } finally {
      await service.close();
    }
  });

  it('BullMQ retry 失败时不伪报 queued，保留原失败状态和待派发 outbox', async () => {
    const { runId, job, outbox, service } = createRecoveryFixture();
    job.retry.mockRejectedValueOnce(new Error('synthetic retry failure'));
    try {
      await expect(service.recover(runId, { retrieveOnly: true })).rejects.toThrow(
        'synthetic retry failure',
      );
      expect(job.updateProgress).not.toHaveBeenCalled();
      expect(outbox.publishedAt).toBeNull();
      await expect(service.get(runId)).resolves.toMatchObject({ status: 'failed' });
    } finally {
      await service.close();
    }
  });

  it('retry 成功后的进度写入失败保持可见，不假报 outbox 已发布', async () => {
    const { runId, job, outbox, service } = createRecoveryFixture();
    job.updateProgress.mockRejectedValueOnce(new Error('synthetic progress persistence failure'));
    try {
      await expect(service.recover(runId, { retrieveOnly: true })).rejects.toThrow(
        'synthetic progress persistence failure',
      );
      expect(job.retry).toHaveBeenCalledOnce();
      expect(outbox.publishedAt).toBeNull();
    } finally {
      await service.close();
    }
  });

  it('队列身份不一致时拒绝只读恢复并保留 outbox 现场', async () => {
    const { runId, job, outbox, requestRecovery, service } = createRecoveryFixture();
    job.data.userId = '123e4567-e89b-42d3-a456-426614174002';
    try {
      await expect(service.recover(runId, { retrieveOnly: true })).rejects.toMatchObject({
        code: 'authorization_conflict',
      });
      expect(requestRecovery).not.toHaveBeenCalled();
      expect(job.retry).not.toHaveBeenCalled();
      expect(outbox.publishedAt).toBeInstanceOf(Date);
    } finally {
      await service.close();
    }
  });

  it('outbox 请求身份与旧 Job 冲突时不重试旧 Job', async () => {
    const { runId, job, outbox, requestRecovery, service } = createRecoveryFixture();
    (job.data as typeof outbox.payload & { idempotencyKey?: string }).idempotencyKey =
      'forged-request';
    try {
      await expect(service.recover(runId, { retrieveOnly: true })).rejects.toMatchObject({
        code: 'authorization_conflict',
      });
      expect(requestRecovery).toHaveBeenCalledOnce();
      expect(job.updateData).not.toHaveBeenCalled();
      expect(job.retry).not.toHaveBeenCalled();
      expect(outbox.publishedAt).toBeNull();
    } finally {
      await service.close();
    }
  });

  it.each(['failed', 'completed'])(
    '并发派发 %s 只读 outbox 时只重试一次原 Job',
    async (jobState) => {
      const { runId, job, durable, outbox, service, setState } = createRecoveryFixture();
      if (jobState === 'completed') {
        durable.status = 'cancelled';
        job.data.cancelRequested = true;
        job.returnvalue = { status: 'cancelled', progress: 80 };
        setState(jobState);
      }
      outbox.publishedAt = null;
      outbox.payload.retrieveOnly = true;
      try {
        await expect(
          Promise.all([service.dispatchOutbox(runId), service.dispatchOutbox(runId)]),
        ).resolves.toEqual([undefined, undefined]);
        expect(job.retry).toHaveBeenCalledTimes(1);
        expect(job.updateProgress).toHaveBeenCalledTimes(1);
        expect(state.add).not.toHaveBeenCalled();
        expect(outbox.publishedAt).toBeInstanceOf(Date);
      } finally {
        await service.close();
      }
    },
  );

  it.each([
    ['waiting', 'cancelled', 'queued'],
    ['waiting', 'cancel_requested', 'queued'],
    ['active', 'cancelled', 'running'],
    ['active', 'cancel_requested', 'running'],
    ['completed', 'cancelled', 'cancelled'],
    ['failed', 'cancel_requested', 'failed'],
  ])('只读恢复 %s Job 的旧 %s 进度显示为 %s', async (jobState, oldProgressStatus, expected) => {
    const { runId, job, durable, service, setState } = createRecoveryFixture();
    durable.status = 'cancelled';
    Object.assign(job.data, { retrieveOnly: true, cancelRequested: false });
    job.progress.status = oldProgressStatus!;
    job.returnvalue = { status: 'cancelled', progress: 80 };
    setState(jobState!);
    try {
      await expect(service.get(runId)).resolves.toMatchObject({
        id: runId,
        status: expected,
        progress: jobState === 'waiting' || jobState === 'active' ? 0 : 80,
      });
    } finally {
      await service.close();
    }
  });

  it('派发列表先读取普通负载后发生恢复，持锁后读取最新只读负载再补建 Job', async () => {
    const { runId, outbox, service, prisma } = createRecoveryFixture();
    state.job = undefined;
    outbox.publishedAt = null;
    const stale = structuredClone(outbox);
    prisma.runOutbox.findMany.mockImplementationOnce(async () => {
      outbox.payload.retrieveOnly = true;
      return [stale];
    });
    try {
      await service.dispatchOutbox(runId);
      expect(prisma.$executeRaw).toHaveBeenCalledOnce();
      expect(state.add).toHaveBeenCalledWith(
        'run',
        expect.objectContaining({ runId, retrieveOnly: true }),
        expect.anything(),
      );
      expect(outbox.publishedAt).toBeInstanceOf(Date);
    } finally {
      await service.close();
    }
  });

  it('publishes only one BullMQ job for concurrent retries of the same run', async () => {
    const snapshot = createRunSnapshot(
      'project_retry',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    const previous = {
      id: 'run_failed',
      data: {
        runId: 'run_failed',
        snapshot,
        attempt: 1,
        provider: 'mock',
        cancelRequested: false,
      },
      progress: { status: 'failed', progress: 80, updatedAt: new Date().toISOString() },
      returnvalue: undefined,
      failedReason: 'provider failed',
      timestamp: Date.now(),
      async getState() {
        return 'failed';
      },
    };
    let retryJob: any;
    let createdJobs = 0;
    state.getJob = vi.fn(async (id: string) => (id === previous.id ? previous : retryJob));
    state.add = vi.fn(async (_name: string, data: any) => {
      if (retryJob) throw new Error('job already exists');
      createdJobs += 1;
      retryJob = {
        id: data.runId,
        data,
        progress: undefined,
        returnvalue: undefined,
        timestamp: Date.now(),
        async getState() {
          return 'waiting';
        },
      };
      return retryJob;
    });
    const service = new BullMqRunService({ connection: { host: '127.0.0.1', port: 6379 } });

    const [left, right] = await Promise.all([
      service.retry(previous.id),
      service.retry(previous.id),
    ]);

    expect(right.id).toBe(left.id);
    expect(left).toMatchObject({ attempt: 2, retryOf: previous.id });
    expect(createdJobs).toBe(1);
    await service.close();
  });

  it('forceFail 标记超过 8900 秒的死任务为失败但保留 platformJobId 与干净 job.data，后续仍可只读恢复', async () => {
    const { runId, job, durable, prisma, service, setState } = createRecoveryFixture();
    durable.status = 'processing';
    durable.createdAt = new Date(Date.now() - 8905 * 1000).toISOString();
    setState('active');
    const removeSpy = vi.fn(async () => undefined);
    (job as unknown as { remove: typeof removeSpy }).remove = removeSpy;
    const runUpdate = vi.fn(async () => ({}));
    (prisma as unknown as { run: unknown }).run = {
      update: runUpdate,
      findMany: vi.fn(async () => []),
    };
    try {
      const failed = await service.forceFail(runId);
      expect(failed.status).toBe('failed');
      expect(failed.error).toContain('强行中断');
      expect(runUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'FAILED',
            error: expect.objectContaining({ code: 'FORCE_INTERRUPTED_BY_USER' }),
          }),
        }),
      );
      expect(job.updateData).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
    } finally {
      await service.close();
    }
  });

  it('forceFail 拒绝已提交上游且未满 8900 秒的排队/生成中任务', async () => {
    const { runId, job, durable, prisma, service, setState } = createRecoveryFixture();
    durable.status = 'processing';
    durable.createdAt = new Date(Date.now() - 7500 * 1000).toISOString();
    durable.providerJob = {
      id: 'pj_inflight',
      provider: 'newapi',
      platformJobId: 'task_upstream_inflight',
      status: 'running',
      progress: 10,
      createdAt: durable.createdAt,
      updatedAt: durable.updatedAt,
    };
    setState('active');
    const removeSpy = vi.fn(async () => undefined);
    (job as unknown as { remove: typeof removeSpy }).remove = removeSpy;
    const runUpdate = vi.fn(async () => ({}));
    (prisma as unknown as { run: unknown }).run = {
      update: runUpdate,
      findMany: vi.fn(async () => []),
    };
    try {
      await expect(service.forceFail(runId)).rejects.toThrow('8900 秒');
      expect(runUpdate).not.toHaveBeenCalled();
      expect(removeSpy).not.toHaveBeenCalled();
    } finally {
      await service.close();
    }
  });

  it('forceFail 允许中断尚未发送到上游的 queued 任务并移除等待中的队列 Job', async () => {
    const { runId, job, durable, prisma, service, setState } = createRecoveryFixture();
    durable.status = 'queued';
    durable.providerJob = undefined;
    durable.createdAt = new Date().toISOString();
    setState('waiting');
    const removeSpy = vi.fn(async () => undefined);
    (job as unknown as { remove: typeof removeSpy }).remove = removeSpy;
    const runUpdate = vi.fn(async () => ({}));
    (prisma as unknown as { run: unknown }).run = {
      update: runUpdate,
      findMany: vi.fn(async () => []),
    };
    try {
      const failed = await service.forceFail(runId);
      expect(failed.status).toBe('failed');
      expect(runUpdate).toHaveBeenCalledTimes(1);
      expect(removeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await service.close();
    }
  });

  it('recoverOrphanProcessingRuns 只恢复丢失队列的过期 PROCESSING 任务，跳过活跃 Job', async () => {
    const { runId, job, durable, prisma, requestRecovery, service, setState } =
      createRecoveryFixture();
    const orphanId = 'run_orphan_missing_job';
    durable.status = 'processing';
    setState('active');
    const runFindMany = vi.fn(async () => [{ id: runId }, { id: orphanId }]);
    (prisma as unknown as { run: unknown }).run = { findMany: runFindMany, update: vi.fn() };
    state.getJob = vi.fn(async (id: string) => (id === runId ? job : undefined));
    const originalResolve = (
      service as unknown as { resolveRunId: (id: string) => Promise<string> }
    ).resolveRunId;
    const resolveSpy = vi
      .spyOn(
        service as unknown as { resolveRunId: (id: string) => Promise<string> },
        'resolveRunId',
      )
      .mockImplementation(async (id: string) => id);
    const recoverSpy = vi.spyOn(service, 'recover').mockResolvedValue(durable);
    try {
      const recovered = await service.recoverOrphanProcessingRuns({ minAgeMs: 60_000, limit: 10 });
      expect(recovered).toEqual([orphanId]);
      expect(recoverSpy).toHaveBeenCalledTimes(1);
      expect(recoverSpy).toHaveBeenCalledWith(orphanId, { retrieveOnly: true });
      expect(requestRecovery).not.toHaveBeenCalled();
    } finally {
      recoverSpy.mockRestore();
      resolveSpy.mockRestore();
      void originalResolve;
      await service.close();
    }
  });

  it('有持久化查询时 listByProject、listLatestByProject 与 applyProviderWebhook 只扫描活跃队列状态', async () => {
    const getJobs = vi.fn(async () => []);
    state.getJobs = getJobs;
    const persistence = {
      ensureRun: vi.fn(async () => undefined),
      listRunsByProject: vi.fn(async () => []),
      listLatestRunCandidatesByProject: vi.fn(async () => []),
      getRun: vi.fn(async () => undefined),
      getRunByProviderJob: vi.fn(async () => undefined),
    };
    const durableService = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: persistence as never,
    });
    const queueOnlyService = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
    });
    try {
      await durableService.listByProject('project_1');
      await durableService.listLatestByProject('project_1');
      await durableService.applyProviderWebhook({
        provider: 'newapi',
        platformJobId: 'job_1',
        status: 'succeeded',
      });
      expect(getJobs).toHaveBeenNthCalledWith(1, ['waiting', 'active', 'delayed', 'paused'], 0, -1);
      expect(getJobs).toHaveBeenNthCalledWith(2, ['waiting', 'active', 'delayed', 'paused'], 0, -1);
      expect(getJobs).toHaveBeenNthCalledWith(3, ['waiting', 'active', 'delayed', 'paused'], 0, -1);

      getJobs.mockClear();
      await queueOnlyService.listByProject('project_1');
      await queueOnlyService.applyProviderWebhook({
        provider: 'newapi',
        platformJobId: 'job_2',
        status: 'succeeded',
      });
      expect(getJobs).toHaveBeenNthCalledWith(
        1,
        ['waiting', 'active', 'completed', 'failed', 'delayed', 'paused'],
        0,
        -1,
      );
      expect(getJobs).toHaveBeenNthCalledWith(
        2,
        ['waiting', 'active', 'completed', 'failed', 'delayed', 'paused'],
        0,
        -1,
      );
    } finally {
      await Promise.all([durableService.close(), queueOnlyService.close()]);
    }
  });

  it('有持久化时 enqueue 与 dispatchOutbox 启用终态保留策略，无持久化时保持永久保留', async () => {
    const addSpy = vi.fn(async (_name: string, data: any, options: any) => ({
      id: options.jobId,
      data,
      progress: undefined,
      returnvalue: undefined,
      timestamp: Date.now(),
      getState: async () => 'waiting',
    }));
    state.add = addSpy;
    const snapshot = createRunSnapshot(
      'project_retention',
      {
        revision: 1,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Retention test', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
      'node_text',
    );
    const durableService = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
      persistence: { ensureRun: vi.fn(async () => undefined) } as never,
    });
    const queueOnlyService = new BullMqRunService({
      connection: { host: '127.0.0.1', port: 6379 },
    });
    try {
      await durableService.create(snapshot, { idempotencyKey: 'durable-retention' });
      expect(addSpy).toHaveBeenLastCalledWith(
        'run',
        expect.anything(),
        expect.objectContaining({
          removeOnComplete: DURABLE_RUN_QUEUE_RETENTION.removeOnComplete,
          removeOnFail: DURABLE_RUN_QUEUE_RETENTION.removeOnFail,
        }),
      );

      await queueOnlyService.create(snapshot, { idempotencyKey: 'queue-only-retention' });
      expect(addSpy).toHaveBeenLastCalledWith(
        'run',
        expect.anything(),
        expect.objectContaining({
          removeOnComplete: false,
          removeOnFail: false,
        }),
      );
    } finally {
      await Promise.all([durableService.close(), queueOnlyService.close()]);
    }

    const { runId, outbox, service } = createRecoveryFixture();
    state.getJob = vi.fn(async () => undefined);
    addSpy.mockClear();
    state.add = addSpy;
    outbox.publishedAt = null;
    try {
      await service.dispatchOutbox(runId);
      expect(addSpy).toHaveBeenCalledWith(
        'run',
        expect.objectContaining({ runId }),
        expect.objectContaining({
          removeOnComplete: DURABLE_RUN_QUEUE_RETENTION.removeOnComplete,
          removeOnFail: DURABLE_RUN_QUEUE_RETENTION.removeOnFail,
        }),
      );
    } finally {
      await service.close();
    }
  });
});
