import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistantInstructionSettings } from '@multimodal-canvas/domain';

import {
  apiFetch,
  AuthSessionChangedError,
  clearAuthSession,
  getAuthSessionGeneration,
  persistAuthSession,
} from '../auth-client';
import { API_BASE_URL } from '../workspace/contracts';
import {
  assistantInstructionsClient,
  InstructionConflictError,
} from './assistant-instructions-client';

vi.mock('../auth-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth-client')>()),
  apiFetch: vi.fn(),
}));

const defaultSettings: AssistantInstructionSettings = { enabled: false, content: '', revision: 0 };
const draft: AssistantInstructionSettings = {
  enabled: true,
  content: '按顺序核对合成样例。',
  revision: 0,
};
const saved = { ...draft, revision: 1 };
const endpoint = API_BASE_URL.replace(/\/$/, '') + '/v1/assistant/instructions';
const accountA = 'account-a';
const accountB = 'account-b';

function login(id: string) {
  persistAuthSession({ user: { id, role: 'user', createdAt: '2026-01-01T00:00:00Z' } });
}

function respond(value: unknown, status = 200) {
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json(value, { status }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  clearAuthSession();
  login(accountA);
  vi.mocked(apiFetch).mockReset();
});

afterEach(() => {
  clearAuthSession();
  vi.restoreAllMocks();
});

describe('assistant instructions client', () => {
  it('reads and saves the selected account settings with the shared endpoint and auth generation', async () => {
    const controller = new AbortController();
    const expectedAuthGeneration = getAuthSessionGeneration();
    respond({ accountId: accountA, settings: defaultSettings });
    respond({ accountId: accountA, settings: saved });

    await expect(assistantInstructionsClient.get(accountA, controller.signal)).resolves.toEqual(
      defaultSettings,
    );
    await expect(
      assistantInstructionsClient.save(accountA, draft, controller.signal),
    ).resolves.toEqual(saved);

    expect(apiFetch).toHaveBeenNthCalledWith(
      1,
      endpoint,
      {
        method: 'GET',
        signal: controller.signal,
        headers: { accept: 'application/json' },
        cache: 'no-store',
        redirect: 'error',
      },
      { expectedAuthGeneration },
    );
    expect(apiFetch).toHaveBeenNthCalledWith(
      2,
      endpoint,
      {
        method: 'PATCH',
        signal: controller.signal,
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        cache: 'no-store',
        redirect: 'error',
        body: JSON.stringify({ expectedAccountId: accountA, settings: draft }),
      },
      { expectedAuthGeneration },
    );
  });

  it('rejects requests when the local account is different or signed out', async () => {
    await expect(assistantInstructionsClient.get(accountB)).rejects.toBeInstanceOf(
      AuthSessionChangedError,
    );
    clearAuthSession();
    await expect(assistantInstructionsClient.save(accountA, draft)).rejects.toBeInstanceOf(
      AuthSessionChangedError,
    );
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it('rejects successful responses bearing a different account for reads and writes', async () => {
    respond({ accountId: accountB, settings: saved });
    await expect(assistantInstructionsClient.get(accountA)).rejects.toBeInstanceOf(
      AuthSessionChangedError,
    );
    respond({ accountId: accountB, settings: saved });
    await expect(assistantInstructionsClient.save(accountA, draft)).rejects.toBeInstanceOf(
      AuthSessionChangedError,
    );
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it('does not return a successful operation after the account changes while awaiting headers', async () => {
    const response = deferred<Response>();
    vi.mocked(apiFetch).mockReturnValueOnce(response.promise);
    const pending = assistantInstructionsClient.save(accountA, draft);
    const rejected = expect(pending).rejects.toBeInstanceOf(AuthSessionChangedError);

    login(accountB);
    response.resolve(Response.json({ accountId: accountA, settings: saved }));
    await rejected;
    expect(apiFetch).toHaveBeenCalledOnce();
  });

  it('discards old JSON even when the same account logs in again before parsing finishes', async () => {
    const payload = deferred<unknown>();
    const response = new Response('{}');
    const json = vi.spyOn(response, 'json').mockReturnValueOnce(payload.promise);
    vi.mocked(apiFetch).mockResolvedValueOnce(response);
    const pending = assistantInstructionsClient.get(accountA);
    const rejected = expect(pending).rejects.toBeInstanceOf(AuthSessionChangedError);
    await vi.waitFor(() => expect(json).toHaveBeenCalledOnce());

    login(accountB);
    login(accountA);
    payload.resolve({ accountId: accountA, settings: saved });
    await rejected;
  });

  it('maps PATCH 409 to a conflict without reading or forwarding the private response body', async () => {
    const conflict = Response.json({ error: 'fixture private instructions' }, { status: 409 });
    const json = vi.spyOn(conflict, 'json');
    vi.mocked(apiFetch).mockResolvedValueOnce(conflict);
    await expect(assistantInstructionsClient.save(accountA, draft)).rejects.toMatchObject({
      name: 'InstructionConflictError',
      message: '前置指令已在其他位置更新，请重新加载后再保存。',
    });
    expect(json).not.toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledOnce();

    respond({}, 409);
    await expect(assistantInstructionsClient.save(accountA, draft)).rejects.toBeInstanceOf(
      InstructionConflictError,
    );
  });

  it('uses sanitized errors for invalid input, response, HTTP and network exceptions', async () => {
    await expect(
      assistantInstructionsClient.save(accountA, { ...draft, enabled: true, content: '' }),
    ).rejects.toThrow('前置指令设置格式无效。');
    expect(apiFetch).not.toHaveBeenCalled();

    respond({ accountId: accountA, settings: { enabled: true, content: '', revision: -1 } });
    await expect(assistantInstructionsClient.get(accountA)).rejects.toThrow(
      '前置指令响应格式无效。',
    );
    vi.mocked(apiFetch).mockResolvedValueOnce(new Response('fixture private invalid JSON'));
    await expect(assistantInstructionsClient.get(accountA)).rejects.toThrow(
      '前置指令响应格式无效。',
    );
    respond({ error: 'fixture private instructions' }, 503);
    await expect(assistantInstructionsClient.save(accountA, draft)).rejects.toThrow(
      '前置指令请求失败（HTTP 503）。',
    );
    vi.mocked(apiFetch).mockRejectedValueOnce(new Error('fixture private details'));
    await expect(assistantInstructionsClient.save(accountA, draft)).rejects.toThrow(
      '无法连接前置指令服务，请检查网络。',
    );
    expect(apiFetch).toHaveBeenCalledTimes(4);
  });

  it('preserves cancellation before sending and when the response is being read', async () => {
    await expect(
      assistantInstructionsClient.save(accountA, draft, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(apiFetch).not.toHaveBeenCalled();

    const controller = new AbortController();
    const payload = deferred<unknown>();
    const response = new Response('{}');
    const json = vi.spyOn(response, 'json').mockReturnValueOnce(payload.promise);
    vi.mocked(apiFetch).mockResolvedValueOnce(response);
    const pending = assistantInstructionsClient.get(accountA, controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(json).toHaveBeenCalledOnce());
    controller.abort();
    payload.resolve({ accountId: accountA, settings: saved });
    await rejected;
    expect(apiFetch).toHaveBeenCalledOnce();
  });
});
