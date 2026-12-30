import { describe, expect, it, vi } from 'vitest';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Model,
} from '@earendil-works/pi-ai';
import {
  validateCanvasAssistantEventSequence,
  type CanvasAssistantStreamEvent,
  type CanvasAssistantTurnRequest,
} from '@multimodal-canvas/domain';
import { runCanvasAssistantTurn } from './assistant-pi-runner';
import type { CanvasToolContext } from './canvas-agent-tools';
import { CanvasMcpToolError } from './canvas-mcp';

const CREDENTIAL_ID = '00000000-0000-4000-8000-000000000001';

const testModel: Model<'openai-completions'> = {
  id: 'gpt-5.6',
  name: 'GPT 5.6',
  api: 'openai-completions',
  provider: 'openai',
  baseUrl: 'https://newapi.example.test/v1',
  reasoning: true,
  input: ['text', 'image'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 16_384,
};

function sampleRequest(
  overrides: Partial<CanvasAssistantTurnRequest> = {},
): CanvasAssistantTurnRequest {
  return {
    conversationId: 'conv-1',
    turnId: 'turn-1',
    mode: 'agent',
    model: {
      group: 'default',
      modelAlias: 'gpt-5.6',
      credentialId: CREDENTIAL_ID,
    },
    history: [],
    message: '请检查画布并按要求执行。',
    ...overrides,
  };
}

function makeAssistantMessage(
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
  extra: Partial<AssistantMessage> = {},
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'openai',
    model: 'gpt-5.6',
    usage: {
      input: 100,
      output: 25,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 125,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
    ...extra,
  };
}

function scriptedStreamFn(steps: Array<(signal?: AbortSignal) => AssistantMessage>): StreamFn {
  let index = 0;
  return (_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    const factory =
      steps[index++] ?? (() => makeAssistantMessage([{ type: 'text', text: '结束' }]));
    queueMicrotask(() => {
      const msg = factory(options?.signal);
      stream.push({ type: 'start', partial: msg });
      msg.content.forEach((block, contentIndex) => {
        if (block.type === 'text') {
          stream.push({ type: 'text_start', contentIndex, partial: msg });
          stream.push({ type: 'text_delta', contentIndex, delta: block.text, partial: msg });
          stream.push({ type: 'text_end', contentIndex, content: block.text, partial: msg });
        } else if (block.type === 'thinking') {
          stream.push({ type: 'thinking_start', contentIndex, partial: msg });
          stream.push({
            type: 'thinking_delta',
            contentIndex,
            delta: block.thinking,
            partial: msg,
          });
          stream.push({
            type: 'thinking_end',
            contentIndex,
            content: block.thinking,
            partial: msg,
          });
        }
      });
      if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
        stream.push({ type: 'error', reason: msg.stopReason, error: msg });
      } else if (msg.stopReason !== 'pending') {
        stream.push({ type: 'done', reason: msg.stopReason, message: msg });
      }
      stream.end(msg);
    });
    return stream;
  };
}

describe('runCanvasAssistantTurn', () => {
  it('blocks write/run tool calls in ask and plan modes without invoking backend context', async () => {
    for (const mode of ['ask', 'plan'] as const) {
      const invoke = vi.fn(async () => ({}));
      const events: CanvasAssistantStreamEvent[] = [];
      const result = await runCanvasAssistantTurn({
        projectId: 'proj-1',
        request: sampleRequest({ mode }),
        model: testModel,
        toolContext: { projectId: 'proj-1', invoke },
        streamFn: scriptedStreamFn([
          () =>
            makeAssistantMessage(
              [
                {
                  type: 'toolCall',
                  id: 'call-forbidden',
                  name: 'run_node',
                  arguments: { nodeId: 'n1', revision: 1, idempotencyKey: 'k1' },
                },
              ],
              'toolUse',
            ),
          () => makeAssistantMessage([{ type: 'text', text: '当前为只读模式，不能执行运行。' }]),
        ]),
        emit: (event) => {
          events.push(event);
        },
      });

      expect(result.status).toBe('completed');
      expect(invoke).not.toHaveBeenCalled();
      expect(validateCanvasAssistantEventSequence(events).ok).toBe(true);
      expect(events.some((e) => e.type === 'tool.started' && e.toolName === 'run_node')).toBe(
        false,
      );
    }
  });

  it('executes multi-step agent loop, hides thinking, emits canvas.changed and multiple usages', async () => {
    const events: CanvasAssistantStreamEvent[] = [];
    const invoke = vi.fn(async (method: 'GET' | 'POST', path: string) => {
      if (method === 'GET' && path === '/v1/projects/proj-1/canvas') {
        return {
          canvas: {
            revision: 5,
            nodes: [
              {
                id: 'n1',
                type: 'text',
                position: { x: 0, y: 0 },
                data: { label: '文本节点', mediaType: 'text', mode: 'generate', prompt: '你好' },
              },
            ],
            edges: [],
          },
        };
      }
      if (method === 'POST' && path === '/v1/projects/proj-1/canvas/operations') {
        return { canvas: { revision: 6, nodes: [], edges: [] } };
      }
      if (method === 'POST' && path === '/v1/nodes/n1/runs') {
        return { run: { id: 'run-42', status: 'queued' } };
      }
      throw new Error(`unexpected ${method} ${path}`);
    });

    const result = await runCanvasAssistantTurn({
      projectId: 'proj-1',
      request: sampleRequest({ mode: 'agent' }),
      model: testModel,
      toolContext: { projectId: 'proj-1', invoke },
      takeStepRequestId: (step) => `req-step-${step}`,
      lookupReceipt: async (requestId) => ({
        status: requestId === 'req-step-1' ? 'settled' : 'pending',
      }),
      streamFn: scriptedStreamFn([
        () =>
          makeAssistantMessage(
            [
              { type: 'thinking', thinking: 'HIDDEN_CHAIN_OF_THOUGHT' },
              { type: 'toolCall', id: 'c1', name: 'get_canvas', arguments: {} },
            ],
            'toolUse',
          ),
        () =>
          makeAssistantMessage(
            [
              {
                type: 'toolCall',
                id: 'c2',
                name: 'apply_canvas_operations',
                arguments: {
                  revision: 5,
                  operations: [{ type: 'update_node', nodeId: 'n1', data: { prompt: '更新' } }],
                },
              },
            ],
            'toolUse',
          ),
        () =>
          makeAssistantMessage(
            [
              {
                type: 'toolCall',
                id: 'c3',
                name: 'run_node',
                arguments: { nodeId: 'n1', revision: 5, idempotencyKey: 'idem-1' },
              },
            ],
            'toolUse',
          ),
        () => makeAssistantMessage([{ type: 'text', text: '已更新并提交运行。' }]),
      ]),
      emit: (event) => {
        events.push(event);
      },
    });

    expect(result.status).toBe('completed');
    expect(result.requestIds).toEqual(['req-step-1', 'req-step-2', 'req-step-3', 'req-step-4']);
    expect(result.runIds).toEqual(['run-42']);
    expect(validateCanvasAssistantEventSequence(events)).toMatchObject({
      ok: true,
      status: 'completed',
      requestIds: ['req-step-1', 'req-step-2', 'req-step-3', 'req-step-4'],
      runIds: ['run-42'],
    });
    expect(JSON.stringify(events)).not.toContain('HIDDEN_CHAIN_OF_THOUGHT');
    expect(events.some((e) => e.type === 'canvas.changed' && e.revision === 6)).toBe(true);
  });

  it('enforces visualStyleReview on image/video run_node and never leaks get_image base64', async () => {
    const events: CanvasAssistantStreamEvent[] = [];
    const readBaselineVersion = vi.fn(async () => undefined);
    const invoke = vi.fn(async (method: 'GET' | 'POST', path: string) => {
      if (path === '/v1/projects/proj-1/canvas') {
        return {
          canvas: {
            revision: 1,
            nodes: [
              {
                id: 'img-1',
                type: 'image',
                position: { x: 0, y: 0 },
                data: {
                  label: '角色图',
                  mediaType: 'image',
                  mode: 'generate',
                  prompt: '3D CG 角色',
                },
              },
            ],
            edges: [],
          },
        };
      }
      if (path.includes('/agent-assets/asset-1/versions/1/image')) {
        return { image: { data: 'SECRET_BASE64_IMAGE_BYTES', mimeType: 'image/png' } };
      }
      throw new Error(`must not run: ${method} ${path}`);
    });

    const toolContext: CanvasToolContext = {
      projectId: 'proj-1',
      readBaselineVersion,
      invoke,
    };
    const result = await runCanvasAssistantTurn({
      projectId: 'proj-1',
      request: sampleRequest({ mode: 'agent' }),
      model: testModel,
      toolContext,
      streamFn: scriptedStreamFn([
        () =>
          makeAssistantMessage(
            [
              {
                type: 'toolCall',
                id: 'c-img',
                name: 'get_image',
                arguments: { assetId: 'asset-1', version: 1 },
              },
              {
                type: 'toolCall',
                id: 'c-run',
                name: 'run_node',
                arguments: { nodeId: 'img-1', revision: 1, idempotencyKey: 'idem-style' },
              },
            ],
            'toolUse',
          ),
        () => makeAssistantMessage([{ type: 'text', text: '缺少风格核对记录，已停止。' }]),
      ]),
      emit: (event) => {
        events.push(event);
      },
    });

    expect(result.status).toBe('completed');
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('SECRET_BASE64_IMAGE_BYTES');
    const runFinished = events.find((e) => e.type === 'tool.finished' && e.toolName === 'run_node');
    expect(runFinished && runFinished.type === 'tool.finished' ? runFinished.status : '').toBe(
      'failed',
    );
    expect(invoke.mock.calls.some((call) => String(call[1]).endsWith('/runs'))).toBe(false);
  });

  it('handles revision_conflict gracefully without crashing the event stream', async () => {
    const events: CanvasAssistantStreamEvent[] = [];
    const invoke = vi.fn(async (_method: 'GET' | 'POST', path: string) => {
      if (path.endsWith('/operations')) {
        throw new CanvasMcpToolError(409, 'revision_conflict', '画布已发生变化', { revision: 9 });
      }
      return { canvas: { revision: 9, nodes: [], edges: [] } };
    });

    const result = await runCanvasAssistantTurn({
      projectId: 'proj-1',
      request: sampleRequest({ mode: 'agent' }),
      model: testModel,
      toolContext: { projectId: 'proj-1', invoke },
      streamFn: scriptedStreamFn([
        () =>
          makeAssistantMessage(
            [
              {
                type: 'toolCall',
                id: 'c-conflict',
                name: 'apply_canvas_operations',
                arguments: {
                  revision: 1,
                  operations: [{ type: 'move_node', nodeId: 'n1', position: { x: 10, y: 20 } }],
                },
              },
            ],
            'toolUse',
          ),
        () => makeAssistantMessage([{ type: 'text', text: '发生冲突，请重读。' }]),
      ]),
      emit: (event) => {
        events.push(event);
      },
    });

    expect(result.status).toBe('completed');
    const conflictEvent = events.find(
      (e) => e.type === 'tool.finished' && e.callId === 'c-conflict',
    );
    expect(
      conflictEvent && conflictEvent.type === 'tool.finished' ? conflictEvent.summary : '',
    ).toContain('9');
  });

  it('stops on maxSteps and client abort with exact terminal error codes', async () => {
    const eventsMax: CanvasAssistantStreamEvent[] = [];
    const invoke = vi.fn(async () => ({
      canvas: { revision: 1, nodes: [], edges: [] },
    }));
    const maxResult = await runCanvasAssistantTurn({
      projectId: 'proj-1',
      request: sampleRequest({ mode: 'agent' }),
      model: testModel,
      maxSteps: 2,
      toolContext: { projectId: 'proj-1', invoke },
      streamFn: scriptedStreamFn([
        () =>
          makeAssistantMessage(
            [{ type: 'toolCall', id: 'c1', name: 'get_canvas', arguments: {} }],
            'toolUse',
          ),
        () =>
          makeAssistantMessage(
            [{ type: 'toolCall', id: 'c2', name: 'get_canvas', arguments: {} }],
            'toolUse',
          ),
        () => makeAssistantMessage([{ type: 'text', text: '不应到达' }]),
      ]),
      emit: (event) => {
        eventsMax.push(event);
      },
    });
    expect(maxResult.status).toBe('failed');
    expect(maxResult.error?.code).toBe('max_steps_exceeded');
    expect(validateCanvasAssistantEventSequence(eventsMax).ok).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const eventsAbort: CanvasAssistantStreamEvent[] = [];
    const abortResult = await runCanvasAssistantTurn({
      projectId: 'proj-1',
      request: sampleRequest({ mode: 'agent' }),
      model: testModel,
      signal: controller.signal,
      toolContext: { projectId: 'proj-1', invoke },
      takeStepRequestId: () => 'req-before-abort',
      streamFn: scriptedStreamFn([
        () => {
          controller.abort();
          return makeAssistantMessage([], 'aborted');
        },
      ]),
      emit: (event) => {
        eventsAbort.push(event);
      },
    });
    expect(abortResult.status).toBe('aborted');
    expect(abortResult.error?.code).toBe('client_disconnected');
    expect(abortResult.requestIds).toEqual(['req-before-abort']);
    expect(validateCanvasAssistantEventSequence(eventsAbort).ok).toBe(true);
  });
});
