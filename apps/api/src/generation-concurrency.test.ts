import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';

const apps: Array<ReturnType<typeof buildApp>> = [];
const endpoint = '/v1/admin/generation-concurrency';

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('API_AUTH_TOKEN', '');
  vi.stubEnv('API_JWT_SECRET', 'synthetic-concurrency-session-secret');
  vi.stubEnv('API_RATE_LIMIT_PER_MINUTE', '');
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllEnvs();
});

describe('已退役的管理员生成并发设置', () => {
  it.each(['admin', 'user'] as const)('%s 会话无法访问或发现旧设置入口', async (role) => {
    const context = new TestAuthContext();
    const session = await context.session({ email: role + '@example.test', role });
    const headers = { authorization: 'Bearer ' + session.accessToken };
    const app = buildApp({ ...context.appOptions, logger: false });
    apps.push(app);
    expect((await app.inject({ method: 'GET', url: '/v1/projects', headers })).statusCode).toBe(
      200,
    );

    const read = await app.inject({ method: 'GET', url: endpoint, headers });
    expect(read.statusCode).toBe(404);
    const update = await app.inject({
      method: 'PATCH',
      url: endpoint,
      headers,
      payload: { concurrency: 32 },
    });
    expect(update.statusCode).toBe(404);

    const documentation = await app.inject({ method: 'GET', url: '/documentation/json', headers });
    expect(documentation.statusCode).toBe(200);
    expect(documentation.json().paths).not.toHaveProperty(endpoint);
  });
});
