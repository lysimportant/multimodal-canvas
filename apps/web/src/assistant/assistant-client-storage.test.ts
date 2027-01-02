import { describe, expect, it, vi } from 'vitest';
import type {
  CanvasAssistantStreamEvent,
  CanvasAssistantTurnRequest,
} from '@multimodal-canvas/domain';
import {
  AssistantApiError,
  NdjsonStreamParser,
  pickDefaultAssistantModelSelection,
  resolveRestoredModelSelection,
  streamAssistantTurn,
} from './assistant-client';
import {
  MemoryAssistantStorage,
  createEmptyConversation,
  reconcileInterruptedConversations,
} from './assistant-storage';

const CREDENTIAL_ID = '00000000-0000-4000-8000-000000000001';

describe('assistant-storage', () => {
  it('isolates conversations by account and project and supports search + draft retention', async () => {
    const storage = new MemoryAssistantStorage();
    const convA = createEmptyConversation({
      accountId: 'acc-1',
      projectId: 'proj-1',
      id: 'c1',
      title: '分镜方案 A',
    });
    convA.draft = '未发送草稿';
    convA.messages.push({
      id: 'm1',
      role: 'user',
      content: '检查女主定妆图的风格一致性',
      status: 'completed',
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
      requestIds: [],
      runIds: [],
      toolTraces: [],
      nodeCitations: [],
      usages: [],
    });

    const convOtherAccount = createEmptyConversation({
      accountId: 'acc-2',
      projectId: 'proj-1',
      id: 'c2',
      title: '他人会话',
    });
    const convOtherProject = createEmptyConversation({
      accountId: 'acc-1',
      projectId: 'proj-2',
      id: 'c3',
      title: '其他项目会话',
    });

    expect((await storage.saveConversation(convA)).ok).toBe(true);
    expect((await storage.saveConversation(convOtherAccount)).ok).toBe(true);
    expect((await storage.saveConversation(convOtherProject)).ok).toBe(true);

    const listA = await storage.listConversations('acc-1', 'proj-1');
    expect(listA.map((c) => c.id)).toEqual(['c1']);
    expect(listA[0]?.draft).toBe('未发送草稿');

    expect(
      (await storage.searchConversations('acc-1', 'proj-1', '定妆图')).map((c) => c.id),
    ).toEqual(['c1']);
    expect(await storage.searchConversations('acc-1', 'proj-1', '他人会话')).toEqual([]);
  });

  it('reconciles interrupted streaming messages and reports quota errors gracefully', () => {
    const conv = createEmptyConversation({ accountId: 'a', projectId: 'p', id: 'c1' });
    conv.messages.push({
      id: 'm-stream',
      turnId: 'turn-1',
      role: 'assistant',
      content: '已收到一半',
      status: 'streaming',
      createdAt: '2026-12-29T00:00:00.000Z',
      updatedAt: '2026-12-29T00:00:00.000Z',
      requestIds: ['req-1'],
      runIds: ['run-1'],
      toolTraces: [],
      nodeCitations: [],
      usages: [],
    });
    const [restored] = reconcileInterruptedConversations([conv]);
    expect(restored?.messages[0]?.status).toBe('interrupted');
    expect(restored?.messages[0]?.requestIds).toEqual(['req-1']);
    expect(restored?.messages[0]?.runIds).toEqual(['run-1']);
  });

  it('handles QuotaExceededError without crashing', async () => {
    const quotaErr = Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
    const storage = new MemoryAssistantStorage(quotaErr);
    const result = await storage.saveConversation(
      createEmptyConversation({ accountId: 'a', projectId: 'p', id: 'c1' }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.quotaExceeded).toBe(true);
    }
  });
});

describe('assistant-client', () => {
  it('parses multi-byte UTF-8 NDJSON chunks split mid-character and mid-line', () => {
    const encoder = new TextEncoder();
    const lines =
      JSON.stringify({ type: 'turn.started', turnId: 't1', seq: 1, conversationId: 'c1' }) +
      '\n' +
      JSON.stringify({ type: 'message.delta', turnId: 't1', seq: 2, text: '你好世界🎬' }) +
      '\n' +
      JSON.stringify({ type: 'done', turnId: 't1', seq: 3, status: 'completed' }) +
      '\n';
    const bytes = encoder.encode(lines);
    const parser = new NdjsonStreamParser();
    const collected = [];
    for (let i = 0; i < bytes.length; i += 7) {
      collected.push(...parser.push(bytes.slice(i, i + 7)));
    }
    collected.push(...parser.flush());
    expect(collected).toHaveLength(3);
    expect(collected[1]).toMatchObject({ type: 'message.delta', text: '你好世界🎬' });
  });

  it('detects truncated stream and maps pre-stream HTTP errors', async () => {
    const req: CanvasAssistantTurnRequest = {
      conversationId: 'c1',
      turnId: 't1',
      mode: 'ask',
      model: { group: 'default', modelAlias: 'gpt-5.6', credentialId: CREDENTIAL_ID },
      history: [],
      message: '测试',
    };

    const errFetch: typeof fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ code: 'turn_conflict', error: '轮次冲突' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await expect(
      streamAssistantTurn({
        projectId: 'p1',
        request: req,
        fetchImpl: errFetch,
        onEvent: () => undefined,
      }),
    ).rejects.toBeInstanceOf(AssistantApiError);

    const truncatedFetch: typeof fetch = vi.fn(async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              JSON.stringify({ type: 'turn.started', turnId: 't1', seq: 1, conversationId: 'c1' }) +
                '\n',
            ),
          );
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
      });
    });

    const events: CanvasAssistantStreamEvent[] = [];
    const result = await streamAssistantTurn({
      projectId: 'p1',
      request: req,
      fetchImpl: truncatedFetch,
      onEvent: (event) => events.push(event),
    });
    expect(result).toEqual({
      duplicate: false,
      truncated: true,
      lastSeq: 1,
      sawTerminal: false,
    });
    expect(events).toHaveLength(1);
  });

  it('restores saved model only when still available in New API text catalog', () => {
    const saved = {
      group: 'default',
      modelAlias: 'gpt-5.6',
      credentialId: CREDENTIAL_ID,
      reasoningEffort: 'medium' as const,
    };
    expect(
      resolveRestoredModelSelection(saved, [
        {
          id: 'gpt-5.6',
          group: 'default',
          credentialId: CREDENTIAL_ID,
          mediaTypes: ['text'],
          available: true,
        },
      ]),
    ).toEqual({ valid: true, selection: saved });

    expect(
      resolveRestoredModelSelection(saved, [
        {
          id: 'gpt-5.6',
          group: 'default',
          credentialId: CREDENTIAL_ID,
          mediaTypes: ['text'],
          available: false,
        },
      ]),
    ).toEqual({ valid: false, reason: 'unavailable' });

    expect(
      resolveRestoredModelSelection(saved, [
        {
          id: 'gpt-5.6',
          group: 'GlobalStore Model Center',
          provider: 'globalstore',
          credentialId: CREDENTIAL_ID,
          mediaTypes: ['text'],
          available: true,
        },
      ]),
    ).toEqual({ valid: false, reason: 'unavailable' });
  });

  it('picks 漫剧专用 group gemini-4-hydrogen-times model with high reasoning effort by default', () => {
    const picked = pickDefaultAssistantModelSelection([
      {
        id: 'gpt-5.6',
        group: 'default',
        credentialId: CREDENTIAL_ID,
        mediaTypes: ['text'],
        available: true,
      },
      {
        id: 'gemini-3.8-flash',
        group: 'gemini-漫剧专用',
        credentialId: CREDENTIAL_ID,
        mediaTypes: ['text'],
        available: true,
      },
      {
        id: 'gemini-4-hydrogen-times',
        group: '1.0',
        credentialId: '00000000-0000-4000-8000-000000000002',
        mediaTypes: ['text'],
        available: true,
      },
      {
        id: 'gemini-4-hydrogen-times',
        group: 'gemini-漫剧专用',
        credentialId: CREDENTIAL_ID,
        mediaTypes: ['text'],
        available: true,
      },
    ]);
    expect(picked).toEqual({
      group: 'gemini-漫剧专用',
      credentialId: CREDENTIAL_ID,
      modelAlias: 'gemini-4-hydrogen-times',
      reasoningEffort: 'high',
    });

    const variant = pickDefaultAssistantModelSelection([
      {
        id: 'gemini_4_hydrogen-times',
        name: 'Gemini 4 Hydrogen Times',
        group: 'VIP-漫剧专用',
        credentialId: CREDENTIAL_ID,
        mediaTypes: ['text'],
        available: true,
      },
    ]);
    expect(variant).toEqual({
      group: 'VIP-漫剧专用',
      credentialId: CREDENTIAL_ID,
      modelAlias: 'gemini_4_hydrogen-times',
      reasoningEffort: 'high',
    });

    expect(
      pickDefaultAssistantModelSelection([
        {
          id: 'gpt-5.6',
          group: 'default',
          credentialId: CREDENTIAL_ID,
          mediaTypes: ['text'],
          available: true,
        },
      ]),
    ).toBeUndefined();
  });
});
