/** 只访问显式 16389 隔离 Redis 的随机队列；绝不发送真实 Provider 请求。 */
import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaType, RunJobData, RunJobResult, RunSnapshot } from '@multimodal-canvas/domain';
import { createNoopObservability } from '@multimodal-canvas/observability';
import { createProviderJobRecord, type WorkerProviderRequest } from './index';
import { createMockWorkerOutput } from './mock-output';
import {
  createAuthorizedTestRunWorker,
  withTestExecutionBindings,
} from './test-execution-fixtures';
import { prepareRunQueue } from './generation-concurrency';

/** 与已有并发回归共用隔离入口，不读取业务 REDIS_URL。 */
const isolatedRedis = process.env.WORKER_CONCURRENCY_TEST_REDIS_URL;
/** 手动释放合成请求，观察在途任务与后续任务的真实占用。 */
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { promise, release };
}
/** 创建独立项目和节点快照，不读写真实画布或数据库。 */
function snapshot(mediaType: MediaType): RunSnapshot {
  const modelAlias = 'synthetic-' + mediaType;
  return withTestExecutionBindings({
    projectId: randomUUID(),
    canvasRevision: 1,
    targetNodeId: 'generate',
    modelAlias,
    parameters: {},
    submittedAt: '2026-09-26T00:00:00.000Z',
    nodes: [
      {
        id: 'generate',
        type: mediaType,
        position: { x: 0, y: 0 },
        data: {
          label: 'Synthetic generation',
          mode: 'generate',
          mediaType,
          modelAlias,
        },
      },
    ],
    edges: [],
    inputs: [],
  });
}
const cleanups: Array<() => Promise<void>> = [];
/** 实际 Run Worker 和合成 Provider；删除范围仅为本次 UUID 队列。 */
async function fixture() {
  if (isolatedRedis !== 'redis://127.0.0.1:16389/0')
    throw new Error('只允许显式隔离 Redis 16389/0，禁止业务 Redis');
  const name = 'generation-concurrency-test-' + randomUUID();
  const connection = {
    host: '127.0.0.1',
    port: 16389,
    maxRetriesPerRequest: null,
    connectTimeout: 2000,
  };
  const queue = new Queue<RunJobData>(name, { connection });
  const jobs = new Map<string, ReturnType<typeof gate> & { mediaType: MediaType }>();
  const runIdsByProject = new Map<string, string>();
  const entered = new Map<string, AbortSignal | undefined>();
  const completed: Array<{ runId: string; result: RunJobResult }> = [];
  const errors: Error[] = [];
  const instances: Array<ReturnType<typeof createAuthorizedTestRunWorker>> = [];
  /** 所有任务都由测试释放，等待正常关闭后才清理本队列，不取消其他命名空间。 */
  const close = async () => {
    for (const item of jobs.values()) item.release();
    await Promise.all(
      instances.map(async ({ worker, queue: workerQueue }) => {
        await worker.close();
        await workerQueue.close();
      }),
    );
    await queue.obliterate();
    await queue.close();
  };
  cleanups.push(close);
  const addWorker = async () => {
    const created = createAuthorizedTestRunWorker({
      connection,
      queueName: name,
      autorun: false,
      providerName: 'mock',
      stepDelayMs: 0,
      observability: createNoopObservability(),
      resultArchiver: async ({ runId, archiveInput }) => {
        if (!archiveInput?.content?.length) throw new Error('合成归档缺少内容');
        return { assetId: 'synthetic-' + runId, version: 1, mimeType: archiveInput.mimeType };
      },
      provider: {
        async execute(request: WorkerProviderRequest) {
          const runId = runIdsByProject.get(request.snapshot.projectId);
          const current = runId ? jobs.get(runId) : undefined;
          if (!current || !runId) throw new Error('收到本夹具以外的任务');
          if (entered.has(runId)) throw new Error('合成 Provider 收到重复的 Run');
          entered.set(runId, request.signal);
          await current.promise;
          const output = createMockWorkerOutput(request.snapshot);
          return {
            result: {
              provider: 'mock',
              summary: 'Synthetic completed',
              targetNodeId: 'generate',
              mediaType: output.mediaType,
              inputCount: 0,
            },
            output,
          };
        },
      },
    });
    instances.push(created);
    created.worker.on('error', (error) => errors.push(error));
    created.worker.on('failed', (_job, error) => errors.push(error));
    created.worker.on('completed', (job, result) => completed.push({ runId: job.id!, result }));
    expect(created.worker.concurrency).toBe(1);
    await prepareRunQueue(created.queue, created.worker);
    void created.worker.run().catch((error: Error) => errors.push(error));
    return created;
  };
  return {
    queue,
    entered,
    completed,
    jobs,
    addWorker,
    /** 每个 Run 只入队一次且 attempts=1，无法触发付费重试。 */
    async enqueue(count: number | readonly MediaType[]) {
      const mediaTypes = typeof count === 'number' ? Array<MediaType>(count).fill('text') : count;
      const batch = mediaTypes.map((mediaType) => {
        const runId = randomUUID();
        jobs.set(runId, { ...gate(), mediaType });
        const runSnapshot = snapshot(mediaType);
        runIdsByProject.set(runSnapshot.projectId, runId);
        return {
          name: 'run',
          data: {
            runId,
            snapshot: runSnapshot,
            attempt: 1,
            provider: 'mock',
            providerJob: createProviderJobRecord(runId, 'mock'),
            cancelRequested: false,
          } satisfies RunJobData,
          opts: { jobId: runId, attempts: 1 },
        };
      });
      await queue.addBulk(batch);
      return batch.map(({ data }) => data.runId);
    },
    /** 等待实际进入 Provider 的 Run 数，不靠按钮状态或耗时猜测并发。 */
    async waitEntered(count: number) {
      await vi.waitFor(
        () => {
          expect(errors).toEqual([]);
          expect(entered.size).toBe(count);
        },
        { timeout: 2500, interval: 20 },
      );
    },
    async waitCompleted(runIds: readonly string[]) {
      await vi.waitFor(() => {
        expect(errors).toEqual([]);
        expect(completed.map(({ runId }) => runId).sort()).toEqual([...runIds].sort());
      });
      for (const { runId, result } of completed) {
        expect(result).toMatchObject({
          status: 'succeeded',
          progress: 100,
          result: {
            mediaType: jobs.get(runId)!.mediaType,
            asset: { assetId: 'synthetic-' + runId, version: 1 },
          },
        });
      }
    },
    async expectSettled() {
      expect(await queue.getJobCounts('active', 'waiting', 'completed', 'failed')).toMatchObject({
        active: 0,
        waiting: 0,
        completed: jobs.size,
        failed: 0,
      });
      await vi.waitFor(() => {
        expect(instances.map(({ worker }) => worker.concurrency)).toEqual(instances.map(() => 1));
      });
      expect(errors).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    },
  };
}

describe.skipIf(!isolatedRedis)('隔离 Redis 的 Worker 本地并发', () => {
  beforeEach(() => {
    vi.stubEnv('WORKER_CONCURRENCY', undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('并发测试禁止外部 HTTP 请求');
      }),
    );
  });
  afterEach(async () => {
    try {
      await Promise.all(cleanups.splice(0).map((close) => close()));
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it('启动解除旧值，28 个 Run 在任务完成前都能进入 Provider', async () => {
    const f = await fixture();
    await f.queue.setGlobalConcurrency(1);
    const runIds = await f.enqueue(28);
    const { worker } = await f.addWorker();
    await f.waitEntered(28);
    expect(await f.queue.getGlobalConcurrency()).toBeNull();
    expect(await f.queue.getActiveCount()).toBe(28);
    expect(await f.queue.getWaitingCount()).toBe(0);
    expect(worker.concurrency).toBe(29);
    expect(f.completed).toHaveLength(0);
    expect([...f.entered.values()].every((signal) => signal && !signal.aborted)).toBe(true);
    for (const item of f.jobs.values()) item.release();
    await f.waitCompleted(runIds);
    await f.expectSettled();
  });

  it('视频 Run 等待 Provider 时，后入队的文本可先完成，混合突发任务均可进入 Provider', async () => {
    const f = await fixture();
    const { worker } = await f.addWorker();
    expect(worker.concurrency).toBe(1);

    const slowRunId = (await f.enqueue(['video']))[0]!;
    await f.waitEntered(1);
    expect(worker.concurrency).toBe(2);

    const fastRunId = (await f.enqueue(['text']))[0]!;
    await f.waitEntered(2);
    expect(worker.concurrency).toBe(3);
    f.jobs.get(fastRunId)!.release();
    await f.waitCompleted([fastRunId]);
    expect(await f.queue.getJobState(slowRunId)).toBe('active');
    expect(f.entered.get(slowRunId)?.aborted).toBe(false);
    await vi.waitFor(() => expect(worker.concurrency).toBe(2));

    const mediaTypes: MediaType[] = ['image', 'video', 'audio', 'text'];
    const burstRunIds = await f.enqueue(Array.from({ length: 8 }, () => mediaTypes).flat());
    await f.waitEntered(2 + burstRunIds.length);
    expect(await f.queue.getActiveCount()).toBe(1 + burstRunIds.length);
    expect(await f.queue.getWaitingCount()).toBe(0);
    expect(worker.concurrency).toBe(2 + burstRunIds.length);
    expect(f.completed).toHaveLength(1);

    for (const runId of burstRunIds) f.jobs.get(runId)!.release();
    await f.waitCompleted([fastRunId, ...burstRunIds]);
    expect(await f.queue.getJobState(slowRunId)).toBe('active');
    await vi.waitFor(() => expect(worker.concurrency).toBe(2));

    f.jobs.get(slowRunId)!.release();
    await f.waitCompleted([slowRunId, fastRunId, ...burstRunIds]);
    await f.expectSettled();
  });

  it('多个 Worker 可以对同名队列重复启动，重启会移除同一队列旧值', async () => {
    const f = await fixture();
    const first = await f.addWorker();
    const second = await f.addWorker();
    await first.worker.close();
    await second.worker.close();
    await f.queue.setGlobalConcurrency(2);
    const firstRestart = await f.addWorker();
    const secondRestart = await f.addWorker();
    expect(firstRestart.worker.concurrency).toBe(1);
    expect(secondRestart.worker.concurrency).toBe(1);
    const runIds = await f.enqueue(24);
    await f.waitEntered(24);
    expect(await f.queue.getGlobalConcurrency()).toBeNull();
    expect(f.completed).toHaveLength(0);
    for (const item of f.jobs.values()) item.release();
    await f.waitCompleted(runIds);
    await f.expectSettled();
  });
});
