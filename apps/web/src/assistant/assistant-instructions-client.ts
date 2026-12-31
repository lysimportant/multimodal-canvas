import {
  assistantInstructionSettingsSchema,
  assistantInstructionResponseSchema,
  type AssistantInstructionSettings,
} from '@multimodal-canvas/domain';

import {
  apiFetch,
  AuthSessionChangedError,
  getAuthSessionGeneration,
  readStoredAuthSession,
} from '../auth-client';
import { API_BASE_URL } from '../workspace/contracts';

export interface AssistantInstructionsClient {
  get(accountId: string, signal?: AbortSignal): Promise<AssistantInstructionSettings>;
  save(
    accountId: string,
    value: AssistantInstructionSettings,
    signal?: AbortSignal,
  ): Promise<AssistantInstructionSettings>;
}

export class InstructionConflictError extends Error {
  constructor() {
    super('前置指令已在其他位置更新，请重新加载后再保存。');
    this.name = 'InstructionConflictError';
  }
}

async function requestInstructions(
  accountId: string,
  init: RequestInit,
): Promise<AssistantInstructionSettings> {
  const expectedAuthGeneration = getAuthSessionGeneration();
  const assertAccount = () => {
    init.signal?.throwIfAborted();
    // Older sessions may be expired but can still be renewed by apiFetch.
    if (
      !accountId.trim() ||
      readStoredAuthSession()?.user.id !== accountId ||
      getAuthSessionGeneration() !== expectedAuthGeneration
    ) {
      throw new AuthSessionChangedError();
    }
  };
  assertAccount();

  let response: Response;
  try {
    response = await apiFetch(
      `${API_BASE_URL.replace(/\/$/, '')}/v1/assistant/instructions`,
      { ...init, cache: 'no-store', redirect: 'error' },
      { expectedAuthGeneration },
    );
  } catch (error) {
    assertAccount();
    if (
      error instanceof AuthSessionChangedError ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      throw error;
    }
    throw new Error('无法连接前置指令服务，请检查网络。');
  }

  assertAccount();
  if (init.method === 'PATCH' && response.status === 409) throw new InstructionConflictError();
  if (!response.ok) throw new Error(`前置指令请求失败（HTTP ${response.status}）。`);

  // Do not expose server-supplied messages or parse exceptions containing private text.
  const body: unknown = await response.json().catch(() => undefined);
  assertAccount();
  const parsed = assistantInstructionResponseSchema.safeParse(body);
  if (!parsed.success) throw new Error('前置指令响应格式无效。');
  if (parsed.data.accountId !== accountId) throw new AuthSessionChangedError();
  return parsed.data.settings;
}

export const assistantInstructionsClient: AssistantInstructionsClient = {
  get(accountId, signal) {
    return requestInstructions(accountId, {
      method: 'GET',
      signal,
      headers: { accept: 'application/json' },
    });
  },

  async save(accountId, value, signal) {
    signal?.throwIfAborted();
    const parsed = assistantInstructionSettingsSchema.safeParse(value);
    if (!parsed.success) throw new Error('前置指令设置格式无效。');
    return requestInstructions(accountId, {
      method: 'PATCH',
      signal,
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ expectedAccountId: accountId, settings: parsed.data }),
    });
  },
};
