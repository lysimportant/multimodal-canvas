import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { StreamFn } from '@earendil-works/pi-agent-core';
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
  const capturedMessages: Array<Parameters<StreamFn>[1]['messages']> = [];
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
      (_model, context) => {
        streamCallSpy();
        capturedMessages.push(context.messages);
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
    projectStore,
    promptSkillStore,
    assetB,
    streamCallSpy,
    capturedMessages,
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
  it('keeps network settings account-scoped and rejects direct tools while disabled', async () => {
    const f = await setupFixture();
    const initial = await f.app.inject({
      method: 'GET',
      url: '/v1/assistant/network',
      headers: f.sessionA.headers,
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toEqual({ enabled: false, revision: 0 });
    const disabled = await f.app.inject({
      method: 'POST',
      url: '/v1/assistant/network/search',
      headers: f.sessionA.headers,
      payload: { query: 'hello' },
    });
    expect(disabled.statusCode).toBe(403);
    expect(disabled.json()).toMatchObject({ code: 'network_disabled' });
    const enabled = await f.app.inject({
      method: 'PATCH',
      url: '/v1/assistant/network',
      headers: f.sessionA.headers,
      payload: { enabled: true, expectedRevision: 0 },
    });
    expect(enabled.json()).toEqual({ enabled: true, revision: 1 });
    const other = await f.app.inject({
      method: 'GET',
      url: '/v1/assistant/network',
      headers: f.sessionB.headers,
    });
    expect(other.json()).toEqual({ enabled: false, revision: 0 });
    const conflict = await f.app.inject({
      method: 'PATCH',
      url: '/v1/assistant/network',
      headers: f.sessionA.headers,
      payload: { enabled: false, expectedRevision: 0 },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ code: 'network_conflict' });
  });

  it('stores the current account preamble across sessions, protects changes and keeps it out of ordinary settings', async () => {
    const f = await setupFixture();
    const url = '/v1/assistant/instructions';
    const initial = { enabled: false, content: '', revision: 0 };
    const first = { enabled: true, content: 'CLOUD_ONLY', revision: 0 };
    const write = (settings: typeof initial, expectedAccountId = f.userA.id) =>
      f.app.inject({
        method: 'PATCH',
        url,
        headers: f.sessionA.headers,
        payload: { expectedAccountId, settings },
      });
    expect((await f.app.inject({ method: 'GET', url })).statusCode).toBe(401);
    expect((await write(first, f.userB.id)).statusCode).toBe(403);
    expect((await write({ ...first, content: ' ' })).statusCode).toBe(400);
    expect((await write({ ...first, content: 'a'.repeat(12001) })).statusCode).toBe(400);
    expect((await write({ ...first, content: 'api_key = "synthetic_example"' })).statusCode).toBe(
      400,
    );
    const saved = await write(first);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ accountId: f.userA.id, settings: { ...first, revision: 1 } });
    const other = await f.app.inject({ method: 'GET', url, headers: f.sessionB.headers });
    expect(other.json()).toEqual({ accountId: f.userB.id, settings: initial });
    const stale = await write({ ...first, content: 'STALE' });
    expect(stale.statusCode).toBe(409);
    expect(stale.body).not.toContain(first.content);
    const read = await f.app.inject({ method: 'GET', url, headers: f.sessionA.headers });
    expect(read.json()).toEqual(saved.json());
    expect(read.headers['cache-control']).toContain('no-store');
    expect(
      (await f.app.inject({ method: 'GET', url: '/v1/settings/ai', headers: f.sessionA.headers }))
        .body,
    ).not.toContain(first.content);
    const turn = (turnId: string, context: Record<string, unknown>) =>
      f.app.inject({
        method: 'POST',
        url: `/v1/projects/${f.projectA.id}/assistant/turns`,
        headers: f.sessionA.headers,
        payload: validBody({ turnId, context: { ...context, references: [] } }),
      });
    expect((await turn('stale', { instructionsRevision: 0 })).statusCode).toBe(409);
    expect(f.streamCallSpy).not.toHaveBeenCalled();
    const reply = await turn('synced', { instructions: 'STALE_BROWSER' });
    expect(reply.statusCode).toBe(200);
    expect(reply.body).not.toContain(first.content);
    expect(JSON.stringify(f.capturedMessages[0])).toContain(first.content);
    expect(JSON.stringify(f.capturedMessages[0])).not.toContain('STALE_BROWSER');
    expect((await turn('fresh', {})).statusCode).toBe(200);
    expect(JSON.stringify(f.capturedMessages[1])).toContain(first.content);
    expect((await write({ ...first, enabled: false, revision: 1 })).statusCode).toBe(200);
    expect((await turn('disabled', { instructions: first.content })).statusCode).toBe(200);
    expect(JSON.stringify(f.capturedMessages[2])).not.toContain(first.content);
    expect((await write({ ...initial, revision: 2 })).json().settings).toEqual({
      ...initial,
      revision: 3,
    });
    expect((await write(first)).statusCode).toBe(409);
  });

  it('resolves each selected skill once in account scope and includes its full text before the task', async () => {
    const f = await setupFixture();
    const first = await f.promptSkillStore.create(f.userA.id, {
      name: 'PRIVATE_SKILL_NAME_ONE',
      category: '测试',
      description: '',
      instruction: 'PRIVATE_SKILL_ONE\n保留第二行',
    });
    const second = await f.promptSkillStore.create(f.userA.id, {
      name: 'PRIVATE_SKILL_NAME_TWO',
      category: '测试',
      description: '',
      instruction: 'PRIVATE_SKILL_TWO',
    });
    const readSkill = vi.spyOn(f.promptSkillStore, 'get');
    const instructions = 'PERSONAL_PREFACE\n保持答复格式';
    const response = await f.app.inject({
      method: 'POST',
      url: `/v1/projects/${f.projectA.id}/assistant/turns`,
      headers: f.sessionA.headers,
      payload: validBody({
        context: {
          instructions,
          references: [second, first, second].map((skill) => ({
            type: 'skill',
            skillId: skill.id,
          })),
        },
      }),
    });

    expect(response.statusCode).toBe(200);
    expect(readSkill.mock.calls).toEqual([
      [f.userA.id, second.id],
      [f.userA.id, first.id],
    ]);
    const messages = f.capturedMessages[0] ?? [];
    const user = messages.filter((message) => message.role === 'user').at(-1);
    expect(user?.content).toBe(
      [
        `本轮个人前置指令\n${instructions}`,
        `本轮选用技能 1\n${second.instruction}`,
        `本轮选用技能 2\n${first.instruction}`,
        `用户任务\n${validBody().message}`,
      ].join('\n\n'),
    );
    const system = JSON.stringify(messages.filter((message) => message.role === 'system'));
    for (const value of [
      'PERSONAL_PREFACE',
      'PRIVATE_SKILL_ONE',
      'PRIVATE_SKILL_TWO',
      first.name,
      second.name,
    ]) {
      expect(system).not.toContain(value);
      expect(response.body).not.toContain(value);
    }
    expect(JSON.stringify(messages)).not.toContain(first.name);
    expect(JSON.stringify(messages)).not.toContain(second.name);
    expect(validateCanvasAssistantEventSequence(parseNdjson(response.body)).ok).toBe(true);
  });

  it('rejects disabled, missing and other-account skill IDs before calling the model', async () => {
    const f = await setupFixture();
    const projectB = await f.projectStore.create({ name: '项目 B' }, { ownerId: f.userB.id });
    const definition = { name: '私人技能', category: '测试', description: '' };
    const skillA = await f.promptSkillStore.create(f.userA.id, {
      ...definition,
      instruction: 'ONLY_ACCOUNT_A',
    });
    const skillB = await f.promptSkillStore.create(f.userB.id, {
      ...definition,
      instruction: 'ONLY_ACCOUNT_B',
    });
    const disabled = await f.promptSkillStore.create(f.userA.id, {
      ...definition,
      instruction: 'DISABLED_TEXT',
      enabled: false,
    });
    const request = (projectId: string, headers: typeof f.sessionA.headers, skillId: string) =>
      f.app.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/assistant/turns`,
        headers,
        payload: validBody({ context: { references: [{ type: 'skill', skillId }] } }),
      });
    const unavailable = [
      await request(f.projectA.id, f.sessionA.headers, disabled.id),
      await request(f.projectA.id, f.sessionA.headers, 'missing-skill'),
      await request(f.projectA.id, f.sessionA.headers, skillB.id),
      await request(projectB.id, f.sessionB.headers, skillA.id),
    ];
    for (const response of unavailable) {
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual(unavailable[0]!.json());
      expect(response.body).not.toMatch(/ONLY_ACCOUNT_[AB]|DISABLED_TEXT/);
    }
    expect(f.streamCallSpy).not.toHaveBeenCalled();

    const authorized = await request(projectB.id, f.sessionB.headers, skillB.id);
    expect(authorized.statusCode).toBe(200);
    expect(JSON.stringify(f.capturedMessages[0])).toContain('ONLY_ACCOUNT_B');
    expect(JSON.stringify(f.capturedMessages[0])).not.toContain('ONLY_ACCOUNT_A');
  });

  it('accepts exactly 48000 characters after deduplication and rejects larger skill sets', async () => {
    const f = await setupFixture();
    const skills = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        f.promptSkillStore.create(f.userA.id, {
          name: `技能 ${index}`,
          category: '测试',
          description: '',
          instruction: String(index).repeat(12_000),
        }),
      ),
    );
    const post = (turnId: string, skillIds: string[]) =>
      f.app.inject({
        method: 'POST',
        url: `/v1/projects/${f.projectA.id}/assistant/turns`,
        headers: f.sessionA.headers,
        payload: validBody({
          turnId,
          context: { references: skillIds.map((skillId) => ({ type: 'skill', skillId })) },
        }),
      });

    const atLimit = await post(
      'at-limit',
      [...skills.slice(0, 4), skills[0]!].map((skill) => skill.id),
    );
    expect(atLimit.statusCode).toBe(200);
    const prompt = JSON.stringify(f.capturedMessages[0]);
    for (const skill of skills.slice(0, 4)) expect(prompt).toContain(skill.instruction);

    const aboveLimit = await post(
      'above-limit',
      skills.map((skill) => skill.id),
    );
    expect(aboveLimit.statusCode).toBe(400);
    expect(aboveLimit.json()).toMatchObject({
      code: 'invalid_request',
      error: expect.stringContaining('48000 字符'),
    });
    expect(f.streamCallSpy).toHaveBeenCalledTimes(1);
  });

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
    expect(
      f.capturedMessages[0]?.filter((message) => message.role === 'user').at(-1)?.content,
    ).toBe(validBody().message);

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
