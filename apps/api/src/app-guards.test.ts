import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';

import { buildApp } from './fixtures/test-app';
import { MemoryAssetStore } from './assets';
import type { NewApiAccountService } from './newapi-account-service';
import { MemoryRunService } from './runs';
import type { Observability, ObservabilitySpan } from '@multimodal-canvas/observability';
import { TestAuthContext } from './fixtures/auth-session';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('API authentication guard', () => {
  it('rejects a validly signed JWT when its database user no longer exists', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_JWT_SECRET', 'test-jwt-secret');
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encode({ alg: 'HS256', typ: 'JWT' });
    const body = encode({ sub: '123e4567-e89b-12d3-a456-426614174000' });
    const signature = createHmac('sha256', 'test-jwt-secret')
      .update(`${header}.${body}`)
      .digest('base64url');
    const authorization = `Bearer ${header}.${body}.${signature}`;
    const app = buildApp({ logger: false, userExists: async () => false });

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/projects/project_missing',
        headers: { authorization },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: 'authentication required', code: 'invalid_token' });
    } finally {
      await app.close();
    }
  });

  it('returns 503 for protected routes when production has no authentication configuration', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('API_AUTH_TOKEN', '');
    const app = buildApp({ logger: false });

    try {
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/health?check=1' })).statusCode).toBe(200);
      const response = await app.inject({ method: 'GET', url: '/v1/projects/project_missing' });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        error: 'API_AUTH_TOKEN or API_JWT_SECRET is required in production',
      });
    } finally {
      await app.close();
    }
  });

  it('requires the configured Bearer token for protected routes', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    const app = buildApp({ logger: false });

    try {
      const missing = await app.inject({ method: 'GET', url: '/v1/projects/project_missing' });
      const wrong = await app.inject({
        method: 'GET',
        url: '/v1/projects/project_missing',
        headers: { authorization: 'Bearer wrong-token' },
      });
      const valid = await app.inject({
        method: 'GET',
        url: '/v1/projects/project_missing',
        headers: { authorization: 'Bearer test-api-token' },
      });

      expect(missing.statusCode).toBe(401);
      expect(wrong.statusCode).toBe(401);
      expect(valid.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('requires an exp claim for production JWTs and keeps platform settings on service auth', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    vi.stubEnv('API_JWT_SECRET', 'test-jwt-secret');
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encode({ alg: 'HS256', typ: 'JWT' });
    const sign = (payload: Record<string, unknown>) => {
      const body = encode(payload);
      const signature = createHmac('sha256', 'test-jwt-secret')
        .update(`${header}.${body}`)
        .digest('base64url');
      return `Bearer ${header}.${body}.${signature}`;
    };
    const userId = '123e4567-e89b-12d3-a456-426614174000';
    const app = buildApp({ logger: false, userExists: async () => true });

    try {
      const noExpiry = await app.inject({
        method: 'GET',
        url: '/v1/projects',
        headers: { authorization: sign({ sub: userId }) },
      });
      const jwtSettings = await app.inject({
        method: 'GET',
        url: '/v1/settings/ai',
        headers: { authorization: sign({ sub: userId, exp: Math.floor(Date.now() / 1000) + 300 }) },
      });
      const serviceSettings = await app.inject({
        method: 'GET',
        url: '/v1/settings/ai',
        headers: { authorization: 'Bearer test-api-token' },
      });

      expect(noExpiry.statusCode).toBe(401);
      expect(jwtSettings.statusCode).toBe(403);
      expect(jwtSettings.json()).toEqual({
        error: 'platform credential access is not permitted',
      });
      expect(serviceSettings.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('does not accept production JWTs without a user-store lookup', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('API_JWT_SECRET', 'test-jwt-secret');
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encode({ alg: 'HS256', typ: 'JWT' });
    const body = encode({
      sub: '123e4567-e89b-12d3-a456-426614174000',
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const signature = createHmac('sha256', 'test-jwt-secret')
      .update(`${header}.${body}`)
      .digest('base64url');
    const app = buildApp({ logger: false });
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/projects',
        headers: { authorization: `Bearer ${header}.${body}.${signature}` },
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        error: 'authentication service unavailable',
        code: 'authentication_unavailable',
      });
    } finally {
      await app.close();
    }
  });

  it('上游暂时不可用时仍可签发本地资源访问授权，写操作继续被只读保护', async () => {
    vi.stubEnv('API_AUTH_TOKEN', '');
    vi.stubEnv('API_JWT_SECRET', 'read-only-guard-jwt');
    const auth = new TestAuthContext();
    const assetStore = new MemoryAssetStore();
    const identity = vi.fn(async () => ({ status: 'unavailable' }));
    const unavailableAccount = {
      options: {
        webUrl: 'http://localhost:8080',
        client: { options: { redirectUri: 'http://localhost:8080/v1/auth/newapi/callback' } },
      },
      identity,
    } as unknown as NewApiAccountService;
    const app = buildApp({
      logger: false,
      assetStore,
      newApiAccount: unavailableAccount,
      ...auth.appOptions,
    });
    const session = await auth.session({ email: 'read-only-assets@example.com' });
    const user = await auth.store.findUserByEmail('read-only-assets@example.com');
    if (!user) throw new Error('test user was not created');
    const asset = await assetStore.create({
      name: 'read-only.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('read-only-content'),
      ownerId: user.id,
    });

    try {
      const issued = await app.inject({
        method: 'POST',
        url: '/v1/assets/' + asset.id + '/access-url',
        headers: { authorization: 'Bearer ' + session.accessToken },
      });
      expect(issued.statusCode).toBe(200);
      const content = await app.inject({ method: 'GET', url: issued.json().url });
      expect(content.statusCode).toBe(200);
      expect(content.rawPayload.toString()).toBe('read-only-content');

      const write = await app.inject({
        method: 'POST',
        url: '/v1/projects',
        headers: { authorization: 'Bearer ' + session.accessToken },
        payload: { name: 'write-attempt' },
      });
      expect(identity).toHaveBeenCalled();
      expect(write.statusCode).toBe(503);
      expect(write.json()).toMatchObject({
        code: 'upstream_unavailable',
        error: 'New API 暂不可用，当前作品只读',
      });
    } finally {
      await app.close();
    }
  });

  it('暂不可用状态在写请求时可自动探测恢复，恢复失败仍维持只读 503', async () => {
    vi.stubEnv('API_AUTH_TOKEN', '');
    vi.stubEnv('API_JWT_SECRET', 'read-only-auto-recover-jwt');
    const auth = new TestAuthContext();
    let status: 'unavailable' | 'active' = 'unavailable';
    let upstreamHealthy = false;
    const identity = vi.fn(async () => ({ status }));
    const recoverUnavailableIdentity = vi.fn(async () => {
      if (!upstreamHealthy) {
        return { status: 'unavailable' };
      }
      status = 'active';
      return { status: 'active' };
    });
    const account = {
      options: {
        webUrl: 'http://localhost:8080',
        client: { options: { redirectUri: 'http://localhost:8080/v1/auth/newapi/callback' } },
      },
      identity,
      recoverUnavailableIdentity,
    } as unknown as NewApiAccountService;
    const app = buildApp({
      logger: false,
      newApiAccount: account,
      ...auth.appOptions,
    });
    const session = await auth.session({ email: 'auto-recover@example.com' });

    try {
      const blocked = await app.inject({
        method: 'POST',
        url: '/v1/projects',
        headers: { authorization: 'Bearer ' + session.accessToken },
        payload: { name: 'still-unavailable' },
      });
      expect(blocked.statusCode).toBe(503);
      expect(blocked.json()).toMatchObject({
        code: 'upstream_unavailable',
        error: 'New API 暂不可用，当前作品只读',
      });
      expect(recoverUnavailableIdentity).toHaveBeenCalledTimes(1);

      upstreamHealthy = true;
      const recovered = await app.inject({
        method: 'POST',
        url: '/v1/projects',
        headers: { authorization: 'Bearer ' + session.accessToken },
        payload: { name: 'recovered-project' },
      });
      expect(recovered.statusCode).toBe(201);
      expect(recoverUnavailableIdentity).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it.each([
    '/v1/projects',
    '/v1/assets',
    '/v1/models',
    '/v1/settings/ai',
    '/v1/runs/missing',
    '/v1/assets/missing/content',
    '/v1/projects/missing/canvas',
    '/v1/projects/missing/runs',
  ])('protects %s with the Bearer token', async (url) => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    const app = buildApp({ logger: false });

    try {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('keeps the webhook route outside Bearer authentication', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    const app = buildApp({ logger: false });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload: { type: 'completed' },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: 'webhook event id is required' });
    } finally {
      await app.close();
    }
  });

  it('does not exempt unknown webhook paths from the authentication guard', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    const app = buildApp({ logger: false });
    try {
      const response = await app.inject({ method: 'GET', url: '/v1/webhooks/unknown' });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('requires and validates the webhook signature in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    vi.stubEnv('NEW_API_WEBHOOK_SECRET', 'webhook-test-secret');
    const app = buildApp({ logger: false });
    const payload = { id: 'event_1', type: 'completed' };

    try {
      const missing = await app.inject({ method: 'POST', url: '/v1/webhooks/newapi', payload });
      const wrong = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload,
        headers: { 'x-newapi-signature': 'invalid' },
      });
      const signature = createHmac('sha256', 'webhook-test-secret')
        .update(JSON.stringify(payload))
        .digest('hex');
      const valid = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload,
        headers: { 'x-newapi-signature': signature },
      });

      expect(missing.statusCode).toBe(401);
      expect(wrong.statusCode).toBe(401);
      expect(valid.statusCode).toBe(202);
      expect(valid.json()).toMatchObject({ accepted: true, eventId: 'event_1' });
    } finally {
      await app.close();
    }
  });
});

describe('API CORS and rate limit guards', () => {
  it('only emits CORS headers for configured production origins', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CORS_ORIGIN', 'https://allowed.example, https://second.example');
    const app = buildApp({ logger: false });

    try {
      const allowed = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { origin: 'https://allowed.example' },
      });
      const denied = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { origin: 'https://denied.example' },
      });

      expect(allowed.statusCode).toBe(200);
      expect(allowed.headers['access-control-allow-origin']).toBe('https://allowed.example');
      expect(denied.statusCode).toBe(200);
      expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('disables cross-origin response headers by default in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CORS_ORIGIN', '');
    const app = buildApp({ logger: false });

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { origin: 'https://any.example' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('limits authenticated v1 requests per client without limiting health or webhooks', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', 'test-api-token');
    vi.stubEnv('API_RATE_LIMIT_PER_MINUTE', '1');
    const app = buildApp({ logger: false });

    try {
      const first = await app.inject({
        method: 'GET',
        url: '/v1/projects',
        headers: { authorization: 'Bearer test-api-token' },
      });
      const limited = await app.inject({
        method: 'GET',
        url: '/v1/projects',
        headers: { authorization: 'Bearer test-api-token' },
      });
      const health = await app.inject({ method: 'GET', url: '/health' });
      const webhook = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload: { type: 'completed' },
      });

      expect(first.statusCode).toBe(200);
      expect(limited.statusCode).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
      expect(health.statusCode).toBe(200);
      expect(webhook.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});

describe('project run submission', () => {
  it('混合上传、分段下载和批量生成时，另一画布可保存，同修订的两个标签页只有一个写入成功', async () => {
    const runService = new MemoryRunService({ stepDelayMs: 60_000 });
    const assetStore = new MemoryAssetStore();
    const app = buildApp({ logger: false, runService, assetStore });
    try {
      const create = async (name: string) => {
        const response = await app.inject({
          method: 'POST',
          url: '/v1/projects',
          payload: { name },
        });
        return response.json().project.id as string;
      };
      const [busy, editing] = await Promise.all([create('busy'), create('editing')]);
      const save = (projectId: string, x: number) =>
        app.inject({
          method: 'PATCH',
          url: `/v1/projects/${projectId}/canvas`,
          payload: {
            revision: 0,
            nodes: [
              {
                id: 'target',
                type: 'text',
                position: { x, y: 0 },
                data: { label: 'Synthetic', mediaType: 'text', mode: 'generate' },
              },
            ],
            edges: [],
          },
        });
      expect((await save(busy, 0)).statusCode).toBe(200);
      const content = Buffer.from('abcdefgh'.repeat(128 * 1024));
      const source = await assetStore.create({
        name: 'source.txt',
        mediaType: 'text',
        mimeType: 'text/plain',
        projectId: busy,
        content,
      });
      const uploads = await Promise.all(
        [0, 1, 2, 3].map(async (index) => {
          const data = Buffer.alloc(1024 * 1024, 65 + index);
          const meta = {
            name: `upload-${index}.txt`,
            mimeType: 'text/plain',
            sizeBytes: data.length,
            sha256: createHash('sha256').update(data).digest('hex'),
          };
          const init = await app.inject({
            method: 'POST',
            url: '/v1/assets/uploads/init',
            payload: meta,
          });
          expect(init.statusCode).toBe(201);
          const session = init.json<{ uploadId: string; uploadUrl: string; completeUrl: string }>();
          return { data, meta, ...session };
        }),
      );
      const [writes, downloads, runs, saves] = await Promise.all([
        Promise.all(
          uploads.map(async ({ data, meta, uploadId, uploadUrl, completeUrl }) => {
            const put = await app.inject({
              method: 'PUT',
              url: uploadUrl,
              headers: { 'content-type': 'application/octet-stream' },
              payload: data,
            });
            expect(put.statusCode).toBe(204);
            const done = await app.inject({
              method: 'POST',
              url: completeUrl,
              payload: { ...meta, uploadId, projectId: busy },
            });
            expect(done.statusCode).toBe(201);
            expect(done.json().asset.sha256).toBe(meta.sha256);
            return done.json().asset.id;
          }),
        ),
        Promise.all(
          Array.from({ length: 16 }, (_, i) =>
            app.inject({
              method: 'GET',
              url: `/v1/assets/${source.id}/versions/1/content`,
              headers: { range: `bytes=${i}-${i + 4095}` },
            }),
          ),
        ),
        Promise.all(
          Array.from({ length: 32 }, (_, i) =>
            app.inject({
              method: 'POST',
              url: '/v1/nodes/target/runs',
              payload: { projectId: busy, canvasRevision: 1, idempotencyKey: `mixed-${i}` },
            }),
          ),
        ),
        Promise.all([save(editing, 11), save(editing, 22)]),
      ]);
      expect(new Set(writes).size).toBe(4);
      for (const [index, download] of downloads.entries()) {
        expect(download.statusCode).toBe(206);
        expect(download.rawPayload.equals(content.subarray(index, index + 4096))).toBe(true);
      }
      expect(runs.every((response) => response.statusCode === 202)).toBe(true);
      expect(new Set(runs.map((response) => response.json().run.id)).size).toBe(32);
      expect(await runService.listByProject(editing)).toHaveLength(0);
      expect(saves.map((response) => response.statusCode).sort()).toEqual([200, 409]);
      const saved = await app.inject({ method: 'GET', url: `/v1/projects/${editing}/canvas` });
      expect(saved.json().canvas).toEqual(
        saves.find((response) => response.statusCode === 200)!.json().canvas,
      );
    } finally {
      await app.close();
    }
  });

  it('accepts more than 20 active runs and ignores the retired project limit', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', '');
    vi.stubEnv('API_RATE_LIMIT_PER_MINUTE', '');
    vi.stubEnv('RUN_MAX_ACTIVE_PER_PROJECT', '20');
    const runService = new MemoryRunService({ stepDelayMs: 60_000 });
    const assetStore = new MemoryAssetStore();
    const app = buildApp({ logger: false, runService, assetStore });

    try {
      const projectResponse = await app.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Concurrency guard test' },
      });
      const projectId = projectResponse.json().project.id as string;
      const canvasResponse = await app.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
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
      });
      expect(canvasResponse.statusCode).toBe(200);

      const responses = await Promise.all(
        Array.from({ length: 21 }, (_, index) =>
          app.inject({
            method: 'POST',
            url: '/v1/nodes/node_text/runs',
            payload: { projectId, idempotencyKey: `run-${index}` },
          }),
        ),
      );

      expect(responses.every((response) => response.statusCode === 202)).toBe(true);
      expect(responses.every((response) => response.json().run.status === 'queued')).toBe(true);
      expect(await runService.listByProject(projectId)).toHaveLength(21);

      const asset = await assetStore.create({
        projectId,
        name: 'Reference image',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('synthetic image'),
      });
      const reversePromptUrl = `/v1/assets/${asset.id}/versions/1/reverse-prompts`;
      const reversePrompt = await app.inject({
        method: 'POST',
        url: reversePromptUrl,
        payload: { projectId, modelAlias: 'mock-text', idempotencyKey: 'reverse' },
      });
      expect(reversePrompt.statusCode, reversePrompt.body).toBe(202);
      expect(reversePrompt.json().analysis.status).toBe('queued');
      const repeated = await app.inject({
        method: 'POST',
        url: reversePromptUrl,
        payload: { projectId, modelAlias: 'mock-text', idempotencyKey: 'reverse-repeat' },
      });
      expect(repeated.statusCode, repeated.body).toBe(202);
      expect(repeated.json().analysis.runId).toBe(reversePrompt.json().analysis.runId);
      expect(await runService.listByProject(projectId)).toHaveLength(22);
    } finally {
      await app.close();
    }
  });
});

describe('API observability boundary', () => {
  it('creates and closes an HTTP span without exporting request content', async () => {
    const spans: Array<{
      name: string;
      attributes: Record<string, string | number | boolean>;
      status?: string;
    }> = [];
    const observability: Observability = {
      startSpan(name, attributes = {}) {
        const record = { name, attributes: { ...attributes } } as (typeof spans)[number];
        spans.push(record);
        const span: ObservabilitySpan = {
          setAttribute(key, value) {
            record.attributes[key] = value;
          },
          recordException: vi.fn(),
          end(status) {
            record.status = status;
          },
        };
        return span;
      },
      captureException: vi.fn(),
    };
    const app = buildApp({ logger: false, observability });

    try {
      const response = await app.inject({ method: 'GET', url: '/health?apiKey=do-not-record' });
      expect(response.statusCode).toBe(200);
      expect(spans).toHaveLength(1);
      expect(spans[0]).toMatchObject({
        name: 'http.request',
        status: 'ok',
        attributes: { 'http.method': 'GET', 'http.status_code': 200 },
      });
      expect(JSON.stringify(spans)).not.toContain('do-not-record');
    } finally {
      await app.close();
    }
  });

  it('omits query parameters from Fastify request logs', async () => {
    const lines: string[] = [];
    const app = buildApp({
      logger: {
        level: 'info',
        stream: {
          write(message) {
            lines.push(message);
          },
        },
      },
    });

    try {
      const response = await app.inject({
        method: 'GET',
        url: '/health?access_token=synthetic-log-token',
      });
      expect(response.statusCode).toBe(200);

      const output = lines.join('');
      expect(output).toContain('"url":"/health"');
      expect(output).not.toContain('synthetic-log-token');
    } finally {
      await app.close();
    }
  });
});
