import { afterEach, describe, expect, it, vi } from 'vitest';

const bullmqConstructors = vi.hoisted(() => ({
  queue: vi.fn(),
  worker: vi.fn(),
  removeGlobalConcurrency: vi.fn<() => Promise<number>>(),
  waitUntilReady: vi.fn<() => Promise<void>>(),
  run: vi.fn<() => Promise<void>>(),
  close: vi.fn<() => Promise<void>>(),
  info: vi.fn(),
  error: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Job: class Job {},
  Queue: class Queue {
    constructor(name: string) {
      bullmqConstructors.queue(name);
    }
    on() {}
    close = bullmqConstructors.close;
    removeGlobalConcurrency = bullmqConstructors.removeGlobalConcurrency;
    waitUntilReady = bullmqConstructors.waitUntilReady;
  },
  Worker: class Worker {
    constructor(name: string, _processor: unknown, options: unknown) {
      bullmqConstructors.worker(name, options);
    }
    on() {}
    close = bullmqConstructors.close;
    run = bullmqConstructors.run;
    waitUntilReady = bullmqConstructors.waitUntilReady;
  },
}));

vi.mock('./logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./logger')>()),
  createWorkerLogger: () => ({ info: bullmqConstructors.info, error: bullmqConstructors.error }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.resetAllMocks();
});

describe('Worker process entrypoint', () => {
  it(
    'fails closed before constructing BullMQ in production with missing durable config',
    { timeout: 15_000 },
    async () => {
      vi.stubEnv('NODE_ENV', 'production');
      for (const variable of [
        'DATABASE_URL',
        'REDIS_URL',
        'S3_BUCKET',
        'S3_REGION',
        'AI_CREDENTIAL_ENCRYPTION_KEY',
        'WORKER_PROVIDER',
        'RUN_SERVICE',
      ]) {
        vi.stubEnv(variable, '');
      }

      await expect(import('./index')).rejects.toThrow(
        /Worker cannot start in production: DATABASE_URL is required/,
      );
      expect(bullmqConstructors.queue).not.toHaveBeenCalled();
      expect(bullmqConstructors.worker).not.toHaveBeenCalled();
    },
  );
});

describe('Worker queue startup', () => {
  function configureLocalEntry() {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('DATABASE_URL', '');
    vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:16389');
    vi.stubEnv('RUN_SERVICE', 'bullmq');
    vi.stubEnv('WORKER_PROVIDER', 'mock');
    vi.stubEnv('RUN_QUEUE_NAME', 'synthetic-startup-queue');
    vi.stubEnv('WORKER_CONCURRENCY', '1.5');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(undefined));
    const originalOnce = process.once.bind(process);
    vi.spyOn(process, 'once').mockImplementation((event, listener) =>
      event === 'SIGINT' || event === 'SIGTERM' ? process : originalOnce(event, listener),
    );
    bullmqConstructors.waitUntilReady.mockResolvedValue(undefined);
    bullmqConstructors.run.mockResolvedValue(undefined);
    bullmqConstructors.close.mockResolvedValue(undefined);
  }

  it('ignores the old environment variable and clears the named queue before reporting ready', async () => {
    configureLocalEntry();
    bullmqConstructors.removeGlobalConcurrency.mockResolvedValue(1);

    await import('./index');

    expect(bullmqConstructors.queue).toHaveBeenCalledWith('synthetic-startup-queue');
    expect(bullmqConstructors.worker).toHaveBeenCalledWith(
      'synthetic-startup-queue',
      expect.objectContaining({ autorun: false }),
    );
    expect(bullmqConstructors.removeGlobalConcurrency).toHaveBeenCalledBefore(
      bullmqConstructors.run,
    );
    expect(bullmqConstructors.info).toHaveBeenCalledWith(expect.anything(), 'worker ready');
  });

  it('closes connections and exits before reporting readiness when removal fails', async () => {
    configureLocalEntry();
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    bullmqConstructors.removeGlobalConcurrency.mockRejectedValue(
      new Error('synthetic Redis denial'),
    );

    await import('./index');

    expect(bullmqConstructors.run).not.toHaveBeenCalled();
    expect(bullmqConstructors.info).not.toHaveBeenCalledWith(expect.anything(), 'worker ready');
    expect(bullmqConstructors.close).toHaveBeenCalledTimes(2);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('can construct an embedded worker with leftover configuration', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('WORKER_CONCURRENCY', '0');
    const { createRunWorker } = await import('./index');
    createRunWorker({ connection: { host: '127.0.0.1', port: 16389 } });
    expect(bullmqConstructors.queue).toHaveBeenCalledOnce();
    expect(bullmqConstructors.worker).toHaveBeenCalledOnce();
  });
});
