import { afterEach, describe, expect, it, vi } from 'vitest';
import { Worker, type Job } from 'bullmq';
import { prepareRunQueue, RunWorker } from './generation-concurrency';

vi.mock('bullmq', () => ({
  Worker: class {
    concurrency = 1;
    async processJob() {}
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function queueFixture() {
  return {
    queue: { removeGlobalConcurrency: vi.fn<() => Promise<number>>().mockResolvedValue(1) },
    worker: { waitUntilReady: vi.fn().mockResolvedValue(undefined) },
  };
}

describe('prepareRunQueue', () => {
  it('accepts missing legacy metadata on a repeated start', async () => {
    const { queue, worker } = queueFixture();
    queue.removeGlobalConcurrency.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    await prepareRunQueue(queue, worker);
    await prepareRunQueue(queue, worker);
    expect(queue.removeGlobalConcurrency).toHaveBeenCalledTimes(2);
    expect(worker.waitUntilReady).toHaveBeenCalledTimes(2);
  });

  it('surfaces a failed removal', async () => {
    const { queue, worker } = queueFixture();
    queue.removeGlobalConcurrency.mockRejectedValueOnce(new Error('Redis unavailable'));
    await expect(prepareRunQueue(queue, worker)).rejects.toThrow('Redis unavailable');
  });

  it('times out a stalled startup and releases the timer', async () => {
    vi.useFakeTimers();
    const { queue, worker } = queueFixture();
    queue.removeGlobalConcurrency.mockReturnValueOnce(new Promise(() => {}));
    const startup = expect(prepareRunQueue(queue, worker)).rejects.toThrow(
      'Timed out preparing the run queue',
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await startup;
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('RunWorker', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('开始处理时立即允许领取下一项，异步阻塞和乱序结束不占其他任务的机会', async () => {
    const worker = new RunWorker('synthetic', undefined, { connection: {} });
    const other = new RunWorker('independent', undefined, { connection: {} });
    const job = {} as Job;
    const gates = Array.from({ length: 300 }, () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    });
    const process = vi.spyOn(Worker.prototype, 'processJob');
    const active = gates.map(({ promise }, index) => {
      process.mockImplementationOnce(() => promise);
      const task = worker.processJob(job, String(index));
      expect(worker.concurrency).toBe(index + 2);
      return task;
    });
    expect(other.concurrency).toBe(1);
    gates[299]!.release();
    await active[299];
    expect(worker.concurrency).toBe(300);
    for (const gate of gates) gate.release();
    await Promise.all(active);
    expect(worker.concurrency).toBe(1);
  });

  it('保留 BullMQ 的下一任务、令牌及失败语义，异常退出也归还本次计数', async () => {
    const worker = new RunWorker('synthetic', undefined, { connection: {} });
    const job = {} as Job;
    const next = {} as Job;
    const canFetch = () => true;
    const process = vi
      .spyOn(Worker.prototype, 'processJob')
      .mockResolvedValueOnce(next)
      .mockRejectedValueOnce(new Error('synthetic failure'));
    await expect(worker.processJob(job, 'first', canFetch)).resolves.toBe(next);
    expect(process).toHaveBeenCalledWith(job, 'first', canFetch);
    await expect(worker.processJob(next, 'second')).rejects.toThrow('synthetic failure');
    expect(worker.concurrency).toBe(1);
  });
});
