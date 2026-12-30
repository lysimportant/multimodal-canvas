import { describe, expect, it, vi } from 'vitest';
import { normalizeContext } from '@earendil-works/pi-ai';
import {
  AssistantUpstreamError,
  createNewApiAssistantModel,
  createNewApiChatStreamFn,
  fetchNewApiCanvasReceipt,
  normalizeNewApiAssistantBaseUrls,
  resolveAssistantModelTarget,
  type AssistantStepResponseInfo,
} from './assistant-newapi-adapter';
import type { AiSettingsStoreLike, ModelCatalogEntry } from './settings';

const CREDENTIAL_ID = '00000000-0000-4000-8000-000000000001';

function createMockSettingsStore(
  models: ModelCatalogEntry[],
  overrides: Partial<AiSettingsStoreLike> = {},
): Pick<AiSettingsStoreLike, 'listModels' | 'getCredentialReference' | 'getProviderCredentials'> {
  return {
    listModels: vi.fn(async () => models),
    getCredentialReference: vi.fn(async () => ({
      credentialId: CREDENTIAL_ID,
      credentialVersion: 3,
    })),
    getProviderCredentials: vi.fn(async () => ({
      baseUrl: 'https://newapi.example.test',
      apiKey: 'sk-secret-value-never-leak',
    })),
    ...overrides,
  };
}

function makeTextModel(overrides: Partial<ModelCatalogEntry> = {}): ModelCatalogEntry {
  return {
    id: 'gpt-5.6',
    name: 'GPT 5.6',
    mediaTypes: ['text'],
    credentialId: CREDENTIAL_ID,
    group: 'default',
    available: true,
    capabilities: { mentionMediaTypes: ['text', 'image'] },
    refreshedAt: '2026-12-29T00:00:00.000Z',
    ...overrides,
  };
}

function sseResponse(
  chunks: Array<Record<string, unknown>>,
  headers: Record<string, string> = {},
): Response {
  const body =
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      ...headers,
    },
  });
}

describe('normalizeNewApiAssistantBaseUrls', () => {
  it('normalizes both bare origin and /v1 base URLs consistently', () => {
    expect(normalizeNewApiAssistantBaseUrls('https://newapi.example.test/')).toEqual({
      originBaseUrl: 'https://newapi.example.test',
      chatBaseUrl: 'https://newapi.example.test/v1',
    });
    expect(normalizeNewApiAssistantBaseUrls('https://newapi.example.test/v1/')).toEqual({
      originBaseUrl: 'https://newapi.example.test',
      chatBaseUrl: 'https://newapi.example.test/v1',
    });
  });

  it('rejects invalid or credentialed URLs', () => {
    expect(() => normalizeNewApiAssistantBaseUrls('ftp://example.test')).toThrow(
      AssistantUpstreamError,
    );
    expect(() => normalizeNewApiAssistantBaseUrls('https://user:pass@example.test')).toThrow(
      AssistantUpstreamError,
    );
  });
});

describe('resolveAssistantModelTarget', () => {
  it('resolves exact group/modelAlias/credentialId and detects image input capability', async () => {
    const target = await resolveAssistantModelTarget({
      settingsStore: createMockSettingsStore([makeTextModel()]),
      selection: {
        group: 'default',
        modelAlias: 'gpt-5.6',
        credentialId: CREDENTIAL_ID,
        reasoningEffort: 'medium',
      },
    });
    expect(target).toMatchObject({
      group: 'default',
      modelAlias: 'gpt-5.6',
      credentialId: CREDENTIAL_ID,
      credentialVersion: 3,
      reasoningEffort: 'medium',
      inputModalities: ['text', 'image'],
      originBaseUrl: 'https://newapi.example.test',
      chatBaseUrl: 'https://newapi.example.test/v1',
    });
  });

  it('rejects GlobalStore, unavailable, mismatched group, and non-text models', async () => {
    await expect(
      resolveAssistantModelTarget({
        settingsStore: createMockSettingsStore([
          makeTextModel({ group: 'GlobalStore Model Center', provider: 'globalstore' }),
        ]),
        selection: {
          group: 'GlobalStore Model Center',
          modelAlias: 'gpt-5.6',
          credentialId: CREDENTIAL_ID,
        },
      }),
    ).rejects.toMatchObject({ code: 'model_unavailable', status: 409 });

    for (const model of [
      makeTextModel({ available: false }),
      makeTextModel({ group: 'other-group' }),
      makeTextModel({ mediaTypes: ['image'] }),
      makeTextModel({ provider: 'globalstore' }),
    ]) {
      await expect(
        resolveAssistantModelTarget({
          settingsStore: createMockSettingsStore([model]),
          selection: {
            group: 'default',
            modelAlias: 'gpt-5.6',
            credentialId: CREDENTIAL_ID,
          },
        }),
      ).rejects.toMatchObject({ code: 'model_unavailable', status: 409 });
    }
  });
});

describe('createNewApiChatStreamFn', () => {
  it('streams SSE, captures incrementing step requestIds, and controls reasoning_effort strictly', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const responses: AssistantStepResponseInfo[] = [];
    let callCount = 0;

    const fetchImpl: typeof fetch = vi.fn(async (url, init) => {
      callCount += 1;
      expect(String(url)).toBe('https://newapi.example.test/v1/chat/completions');
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return sseResponse(
        [
          {
            id: `chatcmpl-${callCount}`,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'gpt-5.6',
            choices: [
              { index: 0, delta: { role: 'assistant', content: '你好' }, finish_reason: null },
            ],
          },
          {
            id: `chatcmpl-${callCount}`,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'gpt-5.6',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          },
        ],
        { 'X-Oneapi-Request-Id': `req-step-${callCount}` },
      );
    });

    const targetWithUltra = await resolveAssistantModelTarget({
      settingsStore: createMockSettingsStore([makeTextModel()]),
      selection: {
        group: 'default',
        modelAlias: 'gpt-5.6',
        credentialId: CREDENTIAL_ID,
        reasoningEffort: 'ultra',
      },
    });
    const streamFnUltra = createNewApiChatStreamFn({
      target: targetWithUltra,
      fetchImpl,
      onStepResponse: (info) => {
        responses.push(info);
      },
    });
    const model = createNewApiAssistantModel(targetWithUltra);
    const context = normalizeContext({
      messages: [{ role: 'user', content: '测试', timestamp: Date.now() }],
    });

    const stream1 = await streamFnUltra(model, context);
    const final1 = await stream1.result();
    expect(final1.stopReason).toBe('stop');
    expect(capturedBodies[0]).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: 'ultra',
    });

    const targetWithoutReasoning = await resolveAssistantModelTarget({
      settingsStore: createMockSettingsStore([makeTextModel()]),
      selection: {
        group: 'default',
        modelAlias: 'gpt-5.6',
        credentialId: CREDENTIAL_ID,
      },
    });
    const streamFnNoReasoning = createNewApiChatStreamFn({
      target: targetWithoutReasoning,
      fetchImpl,
      onStepResponse: (info) => {
        responses.push({ ...info, step: info.step + 1 });
      },
    });
    const stream2 = await streamFnNoReasoning(model, context);
    const final2 = await stream2.result();
    expect(final2.stopReason).toBe('stop');
    expect(capturedBodies[1]).not.toHaveProperty('reasoning_effort');

    expect(responses).toEqual([
      { step: 1, status: 200, requestId: 'req-step-1' },
      { step: 2, status: 200, requestId: 'req-step-2' },
    ]);
  });

  it('locks maxRetries=0 so 429, 503, and timeout only invoke fetch once', async () => {
    const target = await resolveAssistantModelTarget({
      settingsStore: createMockSettingsStore([makeTextModel()]),
      selection: {
        group: 'default',
        modelAlias: 'gpt-5.6',
        credentialId: CREDENTIAL_ID,
      },
    });
    const model = createNewApiAssistantModel(target);
    const context = normalizeContext({
      messages: [{ role: 'user', content: '重试检查', timestamp: Date.now() }],
    });

    for (const status of [429, 503]) {
      const fetchImpl = vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: 'busy' } }), {
            status,
            headers: {
              'content-type': 'application/json',
              'retry-after': '1',
              'x-oneapi-request-id': `req-${status}`,
            },
          }),
      );
      const streamFn = createNewApiChatStreamFn({ target, fetchImpl });
      const result = await (await streamFn(model, context)).result();
      expect(result.stopReason).toBe('error');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }

    const timeoutFetch = vi.fn(async () => {
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    const streamFn = createNewApiChatStreamFn({ target, fetchImpl: timeoutFetch });
    const result = await (await streamFn(model, context)).result();
    expect(result.stopReason).toBe('error');
    expect(timeoutFetch).toHaveBeenCalledTimes(1);
  });

  it('forwards canonical x-canvas-execution header when executionAuthority is provided', async () => {
    const authority = {
      issuer: 'https://newapi.example.test',
      externalUserId: '42',
      instanceId: 'main',
      grantId: 'grant-abc',
      tokenId: '7',
      group: '0.2',
      permissionRevision: '15',
      autoGroups: [] as string[],
    };
    const settingsStore = createMockSettingsStore([makeTextModel({ group: '0.2' })], {
      getCredentialReference: vi.fn(async () => ({
        credentialId: CREDENTIAL_ID,
        credentialVersion: 3,
        newApi: authority,
      })),
    });

    const target = await resolveAssistantModelTarget({
      settingsStore,
      selection: {
        group: '0.2',
        modelAlias: 'gpt-5.6',
        credentialId: CREDENTIAL_ID,
      },
    });
    expect(target.executionAuthority).toEqual(authority);

    let capturedHeader: string | null = null;
    const fetchImpl: typeof fetch = vi.fn(async (_url, init) => {
      capturedHeader = new Headers(init?.headers).get('x-canvas-execution');
      return sseResponse([
        {
          id: 'chatcmpl-auth',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'gpt-5.6',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
        },
        {
          id: 'chatcmpl-auth',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'gpt-5.6',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        },
      ]);
    });

    const streamFn = createNewApiChatStreamFn({ target, fetchImpl });
    const model = createNewApiAssistantModel(target);
    const context = normalizeContext({
      messages: [{ role: 'user', content: '授权头测试', timestamp: Date.now() }],
    });
    const result = await (await streamFn(model, context)).result();
    expect(result.stopReason).toBe('stop');
    expect(capturedHeader).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(capturedHeader!, 'base64url').toString('utf8'))).toEqual({
      version: 1,
      issuer: authority.issuer,
      user_id: authority.externalUserId,
      instance_id: authority.instanceId,
      grant_id: authority.grantId,
      token_id: authority.tokenId,
      expected_group: authority.group,
      permission_revision: authority.permissionRevision,
      auto_groups: authority.autoGroups,
    });
  });
});

describe('fetchNewApiCanvasReceipt', () => {
  it('returns parsed receipt for settled, pending, and refunded responses', async () => {
    for (const status of ['settled', 'pending', 'refunded'] as const) {
      const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
        expect(String(url)).toBe('https://newapi.example.test/v1/canvas/receipts/req-1');
        return new Response(
          JSON.stringify({
            version: 1,
            request_id: 'req-1',
            model: 'gpt-5.6',
            group: 'default',
            status,
            quota: '500',
            quota_per_unit: '500000',
            settled_at: status === 'settled' ? '2026-12-29T09:00:01.000Z' : undefined,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });
      const result = await fetchNewApiCanvasReceipt({
        baseUrl: 'https://newapi.example.test/v1',
        apiKey: 'sk-test',
        requestId: 'req-1',
        fetchImpl,
      });
      expect(result.kind).toBe('found');
      if (result.kind === 'found') {
        expect(result.receipt.status).toBe(status);
        expect(result.receipt.requestId).toBe('req-1');
      }
    }
  });

  it('returns not_found on 404, unknown on 503/timeout, and skips fetch on invalid requestId', async () => {
    const fetch404 = vi.fn(async () => new Response('{}', { status: 404 }));
    expect(
      await fetchNewApiCanvasReceipt({
        baseUrl: 'https://newapi.example.test',
        apiKey: 'sk-test',
        requestId: 'req-missing',
        fetchImpl: fetch404,
      }),
    ).toEqual({ kind: 'not_found' });

    const fetch503 = vi.fn(async () => new Response('err', { status: 503 }));
    expect(
      await fetchNewApiCanvasReceipt({
        baseUrl: 'https://newapi.example.test',
        apiKey: 'sk-test',
        requestId: 'req-err',
        fetchImpl: fetch503,
      }),
    ).toEqual({ kind: 'unknown' });

    const fetchInvalid = vi.fn();
    expect(
      await fetchNewApiCanvasReceipt({
        baseUrl: 'https://newapi.example.test',
        apiKey: 'sk-test',
        requestId: '../escape',
        fetchImpl: fetchInvalid,
      }),
    ).toEqual({ kind: 'invalid' });
    expect(fetchInvalid).not.toHaveBeenCalled();
  });
});
