import { afterEach, expect, it, vi } from 'vitest';
import { buildApp } from './fixtures/test-app';
import { BullMqRunService } from './runs';

const queue = vi.hoisted(() => ({
  add: vi.fn(),
  close: vi.fn(async () => undefined),
  getGlobalConcurrency: vi.fn(),
  setGlobalConcurrency: vi.fn(),
  removeGlobalConcurrency: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    constructor() {
      return queue;
    }
  },
}));

afterEach(() => vi.unstubAllEnvs());

it('API 接入 BullMQ 运行服务时，旧设置入口不会读取或修改队列配置', async () => {
  vi.stubEnv('API_AUTH_TOKEN', '');
  vi.stubEnv('API_JWT_SECRET', '');
  vi.stubEnv('API_RATE_LIMIT_PER_MINUTE', '');
  const runService = new BullMqRunService({ connection: { host: '127.0.0.1' } });
  const app = buildApp({ logger: false, runService });
  try {
    const read = await app.inject({
      method: 'GET',
      url: '/v1/admin/generation-concurrency',
    });
    expect(read.statusCode).toBe(404);
    const update = await app.inject({
      method: 'PATCH',
      url: '/v1/admin/generation-concurrency',
      payload: { concurrency: 32 },
    });
    expect(update.statusCode).toBe(404);
    expect(queue.getGlobalConcurrency).not.toHaveBeenCalled();
    expect(queue.setGlobalConcurrency).not.toHaveBeenCalled();
    expect(queue.removeGlobalConcurrency).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
