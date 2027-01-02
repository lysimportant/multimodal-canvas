import { Worker, type Job, type Queue } from 'bullmq';

const REDIS_STARTUP_TIMEOUT_MS = 2_000;

/**
 * BullMQ 先预取到 concurrency，再开始处理并续锁。始终只预留下一次领取，
 * 避免用极大常数导致持续积压时迟迟不启动首个任务。每个实例独立跟踪执行数。
 */
export class RunWorker<Data, Result> extends Worker<Data, Result> {
  private processing = 0;

  override async processJob(
    job: Job<Data, Result>,
    token: string,
    fetchNextCallback?: () => boolean,
  ): Promise<void | Job<Data, Result>> {
    // 必须在主循环下一次判断前同步更新，包括进入异步处理器之前。
    this.processing += 1;
    this.concurrency = this.processing + 1;
    try {
      return await super.processJob(job, token, fetchNextCallback);
    } finally {
      this.processing -= 1;
      this.concurrency = this.processing + 1;
    }
  }
}

/** Remove only this queue's legacy global concurrency field before claiming jobs. */
export async function prepareRunQueue(
  queue: Pick<Queue, 'removeGlobalConcurrency'>,
  worker: Pick<Worker, 'waitUntilReady'>,
): Promise<void> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([queue.removeGlobalConcurrency(), worker.waitUntilReady()]),
      new Promise<never>((_resolve, reject) => {
        deadline = setTimeout(
          () => reject(new Error('Timed out preparing the run queue')),
          REDIS_STARTUP_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (deadline) clearTimeout(deadline);
  }
}
