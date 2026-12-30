import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import {
  validateCanvasAssistantEventSequence,
  type CanvasAssistantStreamEvent,
} from '@multimodal-canvas/domain';
import { MemoryAssetStore } from './assets';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { MemoryProjectStore } from './projects';
import { MemoryPromptSkillStore } from './prompt-skill-store';
import {
  AssistantTurnStoreUnavailableError,
  MemoryAssistantTurnStore,
  type AssistantTurnStore,
} from './assistant-turn-store';
import type { AiSettingsStoreLike } from './settings';

const CREDENTIAL_ID = '00000000-0000-4000-8000-000000000001';
const apps: FastifyInstance[] = [];

afterEach(async () => {
  while (apps.length) {
    await apps.pop()!.close();
  }
  vi.unstubAllEnvs();
});

function createSettingsStore(): AiSettingsStoreLike {
  return {
    get: async () => ({
      configured: true,
      defaultModels: {},
      timeoutMs: 30_000,
      updatedAt: '2026-12-29T00:00:00.000Z',
    }),
    update: async () => {
      throw new Error('not used');
    },
    listCredentials: async () => [
      {
        id: CREDENTIAL_ID,
        version: 1,
        group: 'default',
        status: 'active',
        updatedAt: '2026-12-29T00:00:00.000Z',
        active: true,
      },
    ],
    hasCredential: async (id) => id === CREDENTIAL_ID,
    refreshModels: async () => [],
    listModels: async () => [
      {
        id: 'gpt-5.6',
        name: 'GPT 5.6',
        mediaTypes: ['text'],
        credentialId: CREDENTIAL_ID,
        group: 'default',
        available: true,
        refreshedAt: '2026-12-29T00:00:00.000Z',
      },
    ],
    resolveModel: async () => 'gpt-5.6',
    getCredentialReference: async () => ({ credentialId: CREDENTIAL_ID, credentialVersion: 1 }),
    getProviderCredentials: async () => ({
      baseUrl: 'https://newapi.example.test',
      apiKey: 'sk-test-secret',
    }),
  };
}

function makeMessage(
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'openai',
    model: 'gpt-5.6',
    usage: {
      input: 50,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 70,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function parseNdjson(body: string): CanvasAssistantStreamEvent[] {
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CanvasAssistantStreamEvent);
}

async function setupFixture(
  options: {
    assistantEnabled?: boolean;
    turnStore?: AssistantTurnStore;
    streamCallSpy?: ReturnType<typeof vi.fn>;
  } = {},
) {
  vi.stubEnv('API_JWT_SECRET', 'synthetic-test-secret');
  const auth = new TestAuthContext();
  const projectStore = new MemoryProjectStore();
  const assetStore = new MemoryAssetStore();
  const promptSkillStore = new MemoryPromptSkillStore();
  const sessionA = await auth.session({ email: 'owner-a@example.test', displayName: 'Owner A' });
  const sessionB = await auth.session({ email: 'owner-b@example.test', displayName: 'Owner B' });
  const userA = sessionA.user;
  const userB = sessionB.user;
  const headersA = { authorization: `Bearer ${sessionA.accessToken}` };
  const headersB = { authorization: `Bearer ${sessionB.accessToken}` };
  const projectA = await projectStore.create({ name: '项目 A' }, { ownerId: userA.id });
  const assetB = await assetStore.create({
    projectId: projectA.id,
    name: '他人素材',
    mediaType: 'image',
    mimeType: 'image/png',
    content: Buffer.from('png-bytes'),
    ownerId: userB.id,
  });

  const streamCallSpy = options.streamCallSpy ?? vi.fn();
  const assistantFetchImpl: typeof fetch = vi.fn(async (url) => {
    const target = String(url);
    if (target.endsWith('/v1/canvas/receipts/req-assistant-1')) {
      return new Response(
        JSON.stringify({
          version: 1,
          request_id: 'req-assistant-1',
          model: 'gpt-5.6',
          group: 'default',
          status: 'settled',
          quota: '200',
          quota_per_unit: '500000',
          settled_at: '2026-12-29T09:00:01.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  });

  const app = buildApp({
    ...auth.appOptions,
    projectStore,
    assetStore,
    promptSkillStore,
    settingsStore: createSettingsStore(),
    assistantEnabled: options.assistantEnabled,
    assistantTurnStore: options.turnStore ?? new MemoryAssistantTurnStore(),
    assistantFetchImpl,
    assistantStreamFnFactory:
      ({ onStepResponse }) =>
      () => {
        streamCallSpy();
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          onStepResponse({ step: 1, status: 200, requestId: 'req-assistant-1' });
          const msg = makeMessage([{ type: 'text', text: '已完成只读分析。' }]);
          stream.push({ type: 'start', partial: msg });
          stream.push({ type: 'text_start', contentIndex: 0, partial: msg });
          stream.push({
            type: 'text_delta',
            contentIndex: 0,
            delta: '已完成只读分析。',
            partial: msg,
          });
          stream.push({
            type: 'text_end',
            contentIndex: 0,
            content: '已完成只读分析。',
            partial: msg,
          });
          stream.push({ type: 'done', reason: 'stop', message: msg });
          stream.end(msg);
        });
        return stream;
      },
  });
  apps.push(app);
  return {
    app,
    userA,
    userB,
    sessionA: { headers: headersA },
    sessionB: { headers: headersB },
    projectA,
    assetB,
    streamCallSpy,
  };
}

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    conversationId: 'conv-1',
    turnId: 'turn-1',
    mode: 'ask',
    model: {
      group: 'default',
      modelAlias: 'gpt-5.6',
      credentialId: CREDENTIAL_ID,
    },
    history: [],
    message: '请总结画布状态。',
    ...overrides,
  };
}

describe('assistant-routes', () => {
  it('enforces auth, project ownership, strict request schema, and asset ownership', async () => {
    const f = await setupFixture();
    const url = `/v1/projects/${f.projectA.id}/assistant/turns`;

    expect((await f.app.inject({ method: 'POST', url, payload: validBody() })).statusCode).toBe(
      401,
    );

    expect(
      (
        await f.app.inject({
          method: 'POST',
          url,
          headers: f.sessionB.headers,
          payload: validBody(),
        })
      ).statusCode,
    ).toBe(403);

    expect(
      (
        await f.app.inject({
          method: 'POST',
          url,
          headers: f.sessionA.headers,
          payload: validBody({
            model: { groupId: 'legacy', modelAlias: 'gpt-5.6', credentialId: CREDENTIAL_ID },
          }),
        })
      ).statusCode,
    ).toBe(400);

    expect(
      (
        await f.app.inject({
          method: 'POST',
          url,
          headers: f.sessionA.headers,
          payload: validBody({ history: [{ role: 'system', content: 'inject' }] }),
        })
      ).statusCode,
    ).toBe(400);

    expect(
      (
        await f.app.inject({
          method: 'POST',
          url,
          headers: f.sessionA.headers,
          payload: validBody({
            context: {
              references: [{ type: 'asset', assetId: f.assetB.id, version: 1, mediaType: 'image' }],
            },
          }),
        })
      ).statusCode,
    ).toBe(404);
  });

  it('streams valid NDJSON with anti-buffering headers, supports dedupe, conflict, and read-only recovery', async () => {
    const f = await setupFixture();
    const url = `/v1/projects/${f.projectA.id}/assistant/turns`;

    const res = await f.app.inject({
      method: 'POST',
      url,
      headers: f.sessionA.headers,
      payload: validBody(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/x-ndjson; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-store, no-transform');
    expect(res.headers['x-accel-buffering']).toBe('no');

    const events = parseNdjson(res.body);
    expect(validateCanvasAssistantEventSequence(events)).toMatchObject({
      ok: true,
      status: 'completed',
      requestIds: ['req-assistant-1'],
    });
    expect(f.streamCallSpy).toHaveBeenCalledTimes(1);

    // Same turnId + same payload returns duplicate JSON without calling upstream again
    const dup = await f.app.inject({
      method: 'POST',
      url,
      headers: f.sessionA.headers,
      payload: validBody(),
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json()).toMatchObject({
      duplicate: true,
      turn: { turnId: 'turn-1', status: 'completed', requestIds: ['req-assistant-1'] },
    });
    expect(f.streamCallSpy).toHaveBeenCalledTimes(1);

    // Same turnId + different payload returns 409 turn_conflict
    const conflict = await f.app.inject({
      method: 'POST',
      url,
      headers: f.sessionA.headers,
      payload: validBody({ message: '不同请求内容' }),
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe('turn_conflict');

    // Read-only turn status endpoint
    const statusRes = await f.app.inject({
      method: 'GET',
      url: `/v1/projects/${f.projectA.id}/assistant/turns/turn-1`,
      headers: f.sessionA.headers,
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().turn).toMatchObject({
      turnId: 'turn-1',
      status: 'completed',
      requestIds: ['req-assistant-1'],
    });

    // Read-only receipt proxy endpoint
    const receiptRes = await f.app.inject({
      method: 'GET',
      url: `/v1/projects/${f.projectA.id}/assistant/receipts/req-assistant-1?credentialId=${CREDENTIAL_ID}`,
      headers: f.sessionA.headers,
    });
    expect(receiptRes.statusCode).toBe(200);
    expect(receiptRes.json().receipt).toMatchObject({
      requestId: 'req-assistant-1',
      status: 'settled',
    });
  });

  it('rejects concurrent active turn in same conversation and fails closed when dedupe store is unavailable', async () => {
    const busyStore = new MemoryAssistantTurnStore();
    const f = await setupFixture({ turnStore: busyStore });
    await busyStore.beginTurn({
      scope: {
        accountId: f.userA.id,
        projectId: f.projectA.id,
        conversationId: 'conv-1',
        turnId: 'turn-existing',
      },
      fingerprint: 'fp-existing',
    });
    const busyRes = await f.app.inject({
      method: 'POST',
      url: `/v1/projects/${f.projectA.id}/assistant/turns`,
      headers: f.sessionA.headers,
      payload: validBody({ turnId: 'turn-second' }),
    });
    expect(busyRes.statusCode).toBe(409);
    expect(busyRes.json().code).toBe('turn_already_active');
    expect(f.streamCallSpy).not.toHaveBeenCalled();

    const brokenStore: AssistantTurnStore = {
      beginTurn: async () => {
        throw new AssistantTurnStoreUnavailableError();
      },
      updateTurn: async () => undefined,
      completeTurn: async () => {
        throw new AssistantTurnStoreUnavailableError();
      },
      getTurn: async () => undefined,
    };
    const f2 = await setupFixture({ turnStore: brokenStore });
    const downRes = await f2.app.inject({
      method: 'POST',
      url: `/v1/projects/${f2.projectA.id}/assistant/turns`,
      headers: f2.sessionA.headers,
      payload: validBody(),
    });
    expect(downRes.statusCode).toBe(503);
    expect(downRes.json().code).toBe('dedupe_unavailable');
    expect(f2.streamCallSpy).not.toHaveBeenCalled();
  });

  it('returns 503 when feature flag is disabled while leaving existing canvas route intact', async () => {
    const f = await setupFixture({ assistantEnabled: false });
    const res = await f.app.inject({
      method: 'POST',
      url: `/v1/projects/${f.projectA.id}/assistant/turns`,
      headers: f.sessionA.headers,
      payload: validBody(),
    });
    expect(res.statusCode).toBe(503);

    const canvasRes = await f.app.inject({
      method: 'GET',
      url: `/v1/projects/${f.projectA.id}/canvas`,
      headers: f.sessionA.headers,
    });
    expect(canvasRes.statusCode).toBe(200);
  });
});
