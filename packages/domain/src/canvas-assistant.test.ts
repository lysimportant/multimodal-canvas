import { describe, expect, it } from 'vitest';
import {
  CANVAS_ASSISTANT_AGENT_ONLY_TOOLS,
  CANVAS_ASSISTANT_ALL_TOOLS,
  CANVAS_ASSISTANT_CONTRACT_VERSION,
  CANVAS_ASSISTANT_MAX_HISTORY_MESSAGES,
  CANVAS_ASSISTANT_MAX_HISTORY_TOTAL_CHARS,
  CANVAS_ASSISTANT_READ_ONLY_TOOLS,
  CANVAS_ASSISTANT_NETWORK_TOOLS,
  assistantTurnRequestFingerprintMaterial,
  assistantDirectorySchema,
  isAssistantDirectoryActionAllowed,
  canonicalAssistantTurnRequestJson,
  canvasAssistantReceiptResponseSchema,
  canvasAssistantStreamEventSchema,
  canvasAssistantTurnRequestSchema,
  canvasAssistantTurnStatusResponseSchema,
  isCanvasAssistantTerminalEvent,
  isCanvasAssistantToolAllowed,
  validateCanvasAssistantEventSequence,
  type CanvasAssistantTurnRequest,
} from './index.js';

const CREDENTIAL_ID = '00000000-0000-4000-8000-000000000001';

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
      reasoningEffort: 'medium',
    },
    history: [
      { role: 'user', content: '上一轮问题' },
      { role: 'assistant', content: '上一轮回答' },
    ],
    message: '按所选技能检查这个节点并给出修改建议。',
    context: {
      selection: { revision: 17, nodeIds: ['node-1'] },
      references: [
        { type: 'node', nodeId: 'node-1' },
        { type: 'asset', assetId: 'asset-1', version: 2, mediaType: 'image' },
        { type: 'skill', skillId: 'skill-1' },
      ],
    },
    ...overrides,
  };
}

describe('canvas-assistant request contract', () => {
  it('separates personal preamble from the original task and validates its contents', () => {
    const parse = (instructions: string) =>
      canvasAssistantTurnRequestSchema.safeParse(
        sampleRequest({ context: { references: [], instructions } }),
      );
    expect(parse('按要求输出')).toMatchObject({
      success: true,
      data: {
        message: sampleRequest().message,
        context: { instructions: '按要求输出' },
      },
    });
    for (const invalid of ['  ', 'a'.repeat(12001), 'test\0data', 'api_key = "synthetic_example"'])
      expect(parse(invalid).success).toBe(false);
  });

  it('only permits bounded local verification for full directory agents', () => {
    const result = {
      task: 'npm test',
      exitCode: 1,
      output: 'failed',
      durationMs: 212,
      timedOut: false,
      truncated: false,
    };
    const executor = { tasks: ['node --test'], results: [result] };
    const request = (mode = 'agent', access = 'full', exec: unknown = executor) =>
      canvasAssistantTurnRequestSchema.safeParse({
        ...sampleRequest(),
        mode,
        context: { directory: { path: '', entries: [], access }, executor: exec },
      }).success;
    expect(request()).toBe(true);
    expect(request('ask')).toBe(false);
    expect(request('plan')).toBe(false);
    expect(request('agent', 'review')).toBe(false);
    for (const invalid of [
      { ...executor, token: 'forbidden' },
      { ...executor, tasks: ['npm install'] },
      { ...executor, results: [{ ...result, output: 'x'.repeat(8001) }] },
      { ...executor, results: Array(3).fill(result) },
    ])
      expect(request('agent', 'full', invalid)).toBe(false);
    const event = { type: 'command.proposed', task: 'node --test', seq: 2, turnId: 't' };
    expect(canvasAssistantStreamEventSchema.parse(event)).toEqual(event);
    expect(canvasAssistantStreamEventSchema.safeParse({ ...event, args: [] }).success).toBe(false);
    expect(canvasAssistantStreamEventSchema.safeParse({ ...event, task: 'cmd' }).success).toBe(
      false,
    );
  });

  it('scopes full directory actions to the current level and keeps read-only modes read-only', () => {
    const root = assistantDirectorySchema.parse({ path: '', access: 'full', entries: [] });
    expect(
      isAssistantDirectoryActionAllowed(
        root,
        { action: 'create', path: '新建文本文档.txt' },
        'agent',
      ),
    ).toBe(true);
    const directory = assistantDirectorySchema.parse({
      path: 'shots',
      access: 'full',
      entries: [
        { path: 'shots/scene.txt', kind: 'file' },
        { path: 'shots/AGENTS.md', kind: 'file' },
        { path: 'shots/assets', kind: 'directory' },
      ],
    });
    for (const mode of ['ask', 'plan', 'agent'] as const) {
      expect(
        isAssistantDirectoryActionAllowed(
          directory,
          { action: 'read', path: 'shots/scene.txt' },
          mode,
        ),
      ).toBe(true);
      expect(
        isAssistantDirectoryActionAllowed(
          directory,
          { action: 'delete', path: 'shots/assets' },
          mode,
        ),
      ).toBe(mode === 'agent');
      expect(
        isAssistantDirectoryActionAllowed(
          directory,
          { action: 'rename', path: 'shots/scene.txt', to: 'shots/final.txt' },
          mode,
        ),
      ).toBe(mode === 'agent');
      expect(
        isAssistantDirectoryActionAllowed(
          directory,
          { action: 'delete', path: 'shots/AGENTS.md' },
          mode,
        ),
      ).toBe(false);
      expect(
        isAssistantDirectoryActionAllowed(
          directory,
          { action: 'create', path: 'shots/SCENE.txt' },
          mode,
        ),
      ).toBe(false);
      expect(
        isAssistantDirectoryActionAllowed(
          directory,
          { action: 'rename', path: 'shots/scene.txt', to: 'other/final.txt' },
          mode,
        ),
      ).toBe(false);
      expect(
        isAssistantDirectoryActionAllowed(directory, { action: 'mkdir', path: '../folder' }, mode),
      ).toBe(false);
    }
    expect(assistantDirectorySchema.safeParse({ ...directory, path: '' }).success).toBe(false);
  });

  it('bounds optional local file snapshots and rejects ambiguous paths and unsafe contents', () => {
    const parse = (path: string, content: string | null = '正文') =>
      canvasAssistantTurnRequestSchema.safeParse(
        sampleRequest({ context: { references: [], workspace: [{ path, content }] } }),
      ).success;
    expect(parse('分镜/AGENTS.md')).toBe(true);
    expect(parse('notes.txt', null)).toBe(true);
    for (const path of [
      '../a.txt',
      'C:/a.txt',
      '/a.txt',
      'a\\b.txt',
      'x/.git/config.md',
      '.env.txt',
      'credentials.json',
      'a.exe',
      'CON.md',
      'a//b.md',
      'node_modules/a.ts',
    ])
      expect(parse(path)).toBe(false);
    expect(parse('a.md', '好'.repeat(24_000))).toBe(false);
    expect(parse('a.md', 'x\0y')).toBe(false);
    expect(parse('a.md', 'api_key = "synthetic_example"')).toBe(false);
    const workspace = ['A.md', 'a.md'].map((path) => ({ path, content: '' }));
    expect(
      canvasAssistantTurnRequestSchema.safeParse(
        sampleRequest({ context: { references: [], workspace } }),
      ).success,
    ).toBe(false);
    const proposal = {
      type: 'file.proposed',
      seq: 2,
      turnId: 't',
      path: 'test.md',
      content: '  x\n',
    };
    expect(canvasAssistantStreamEventSchema.parse(proposal)).toEqual(proposal);
    expect(
      canvasAssistantStreamEventSchema.safeParse({ ...proposal, path: '../test.md' }).success,
    ).toBe(false);
  });

  it('accepts valid requests across ask/plan/agent with optional reasoningEffort', () => {
    for (const mode of ['ask', 'plan', 'agent'] as const) {
      const parsed = canvasAssistantTurnRequestSchema.parse(sampleRequest({ mode }));
      expect(parsed.mode).toBe(mode);
      expect(parsed.model.group).toBe('default');
      expect(parsed.model.credentialId).toBe(CREDENTIAL_ID);
    }

    const withoutReasoning = canvasAssistantTurnRequestSchema.parse(
      sampleRequest({
        model: {
          group: 'vip',
          modelAlias: 'claude-sonnet-4.6',
          credentialId: CREDENTIAL_ID,
        },
        context: undefined,
      }),
    );
    expect(withoutReasoning.model.reasoningEffort).toBeUndefined();
    expect(withoutReasoning.context).toBeUndefined();
  });

  it('rejects legacy groupId, apiKey passthrough, and non-UUID credentialId', () => {
    expect(
      canvasAssistantTurnRequestSchema.safeParse({
        ...sampleRequest(),
        model: {
          groupId: 'legacy-group',
          modelAlias: 'gpt-5.6',
          credentialId: CREDENTIAL_ID,
        },
      }).success,
    ).toBe(false);

    expect(
      canvasAssistantTurnRequestSchema.safeParse({
        ...sampleRequest(),
        model: {
          group: 'default',
          modelAlias: 'gpt-5.6',
          credentialId: CREDENTIAL_ID,
          apiKey: 'sk-must-be-rejected',
        },
      }).success,
    ).toBe(false);

    expect(
      canvasAssistantTurnRequestSchema.safeParse({
        ...sampleRequest(),
        model: {
          group: 'default',
          modelAlias: 'gpt-5.6',
          credentialId: 'not-a-uuid',
        },
      }).success,
    ).toBe(false);
  });

  it('rejects system/tool role injection and oversized history', () => {
    for (const role of ['system', 'tool']) {
      expect(
        canvasAssistantTurnRequestSchema.safeParse({
          ...sampleRequest(),
          history: [{ role, content: '越权指令' }],
        }).success,
      ).toBe(false);
    }

    expect(
      canvasAssistantTurnRequestSchema.safeParse({
        ...sampleRequest(),
        history: Array.from({ length: CANVAS_ASSISTANT_MAX_HISTORY_MESSAGES + 1 }, (_, i) => ({
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: '短文本',
        })),
      }).success,
    ).toBe(false);

    const chunkLength = 15_000;
    const count = Math.floor(CANVAS_ASSISTANT_MAX_HISTORY_TOTAL_CHARS / chunkLength) + 1;
    expect(
      canvasAssistantTurnRequestSchema.safeParse({
        ...sampleRequest(),
        history: Array.from({ length: count }, (_, i) => ({
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: 'a'.repeat(chunkLength),
        })),
      }).success,
    ).toBe(false);
  });

  it('rejects invalid identifiers and untrusted fields inside references', () => {
    for (const badId of ['..', '.', 'bad\nid', '']) {
      expect(
        canvasAssistantTurnRequestSchema.safeParse({
          ...sampleRequest(),
          turnId: badId,
        }).success,
      ).toBe(false);
      expect(
        canvasAssistantTurnRequestSchema.safeParse({
          ...sampleRequest(),
          conversationId: badId,
        }).success,
      ).toBe(false);
    }

    expect(
      canvasAssistantTurnRequestSchema.safeParse({
        ...sampleRequest(),
        context: {
          references: [{ type: 'asset', assetId: 'asset-1', mediaType: 'image' }],
        },
      }).success,
    ).toBe(false);

    expect(
      canvasAssistantTurnRequestSchema.safeParse({
        ...sampleRequest(),
        context: {
          references: [{ type: 'asset', assetId: 'asset-1', version: 0, mediaType: 'image' }],
        },
      }).success,
    ).toBe(false);

    for (const extra of [
      { type: 'node', nodeId: 'n1', content: '伪造正文' },
      { type: 'skill', skillId: 's1', instruction: '伪造技能指令' },
      { type: 'asset', assetId: 'a1', version: 1, mediaType: 'image', url: 'https://evil.test/x' },
    ]) {
      expect(
        canvasAssistantTurnRequestSchema.safeParse({
          ...sampleRequest(),
          context: { references: [extra] },
        }).success,
      ).toBe(false);
    }
  });
});

describe('canvas-assistant mode tool gating', () => {
  it('allows only read-only tools in ask and plan modes', () => {
    for (const mode of ['ask', 'plan'] as const) {
      for (const tool of CANVAS_ASSISTANT_READ_ONLY_TOOLS) {
        expect(isCanvasAssistantToolAllowed(mode, tool)).toBe(true);
      }
      for (const tool of CANVAS_ASSISTANT_AGENT_ONLY_TOOLS) {
        expect(isCanvasAssistantToolAllowed(mode, tool)).toBe(false);
      }
      expect(isCanvasAssistantToolAllowed(mode, 'unknown_tool')).toBe(false);
    }
  });

  it('only exposes network tools when the server enables networking', () => {
    for (const tool of CANVAS_ASSISTANT_NETWORK_TOOLS) {
      expect(isCanvasAssistantToolAllowed('agent', tool)).toBe(false);
      expect(isCanvasAssistantToolAllowed('agent', tool, true)).toBe(true);
      expect(isCanvasAssistantToolAllowed('ask', tool, true)).toBe(true);
    }
  });

  it('allows all declared tools in agent mode and rejects unknown tools', () => {
    for (const tool of CANVAS_ASSISTANT_ALL_TOOLS) {
      expect(
        isCanvasAssistantToolAllowed(
          'agent',
          tool,
          CANVAS_ASSISTANT_NETWORK_TOOLS.some((networkTool) => networkTool === tool),
        ),
      ).toBe(true);
    }
    expect(isCanvasAssistantToolAllowed('agent', 'http_fetch')).toBe(false);
    expect(isCanvasAssistantToolAllowed('agent', '__proto__')).toBe(false);
  });
});

describe('canvas-assistant canonical fingerprinting', () => {
  it('is stable across object key ordering and sensitive to semantics, order, and scope', () => {
    const reqA = sampleRequest();
    const reqB: CanvasAssistantTurnRequest = {
      message: reqA.message,
      mode: reqA.mode,
      model: {
        credentialId: reqA.model.credentialId,
        reasoningEffort: reqA.model.reasoningEffort,
        modelAlias: reqA.model.modelAlias,
        group: reqA.model.group,
      },
      history: reqA.history,
      context: {
        references: reqA.context!.references,
        selection: { nodeIds: ['node-1'], revision: 17 },
      },
      turnId: reqA.turnId,
      conversationId: reqA.conversationId,
    };

    expect(canonicalAssistantTurnRequestJson(reqA)).toBe(canonicalAssistantTurnRequestJson(reqB));
    expect(
      assistantTurnRequestFingerprintMaterial({
        accountId: 'user-1',
        projectId: 'proj-1',
        request: reqA,
      }),
    ).toBe(
      assistantTurnRequestFingerprintMaterial({
        accountId: 'user-1',
        projectId: 'proj-1',
        request: reqB,
      }),
    );

    const reorderedRefs = sampleRequest({
      context: {
        selection: { revision: 17, nodeIds: ['node-1'] },
        references: [...reqA.context!.references].reverse(),
      },
    });
    expect(canonicalAssistantTurnRequestJson(reqA)).not.toBe(
      canonicalAssistantTurnRequestJson(reorderedRefs),
    );
    expect(canonicalAssistantTurnRequestJson(reqA)).not.toBe(
      canonicalAssistantTurnRequestJson(sampleRequest({ mode: 'ask' })),
    );
    expect(canonicalAssistantTurnRequestJson(reqA)).not.toBe(
      canonicalAssistantTurnRequestJson(sampleRequest({ message: '不同指令' })),
    );
    expect(
      assistantTurnRequestFingerprintMaterial({
        accountId: 'user-1',
        projectId: 'proj-1',
        request: reqA,
      }),
    ).not.toBe(
      assistantTurnRequestFingerprintMaterial({
        accountId: 'user-2',
        projectId: 'proj-1',
        request: reqA,
      }),
    );
    expect(
      assistantTurnRequestFingerprintMaterial({
        accountId: 'user-1',
        projectId: 'proj-1',
        request: reqA,
      }),
    ).not.toBe(
      assistantTurnRequestFingerprintMaterial({
        accountId: 'user-1',
        projectId: 'proj-2',
        request: reqA,
      }),
    );
  });
});

describe('canvas-assistant stream events and replay validation', () => {
  it('validates a multi-step sequence and aggregates requestIds and runIds', () => {
    const events = [
      { type: 'turn.started', turnId: 'turn-1', seq: 1, conversationId: 'conv-1' },
      { type: 'tool.started', turnId: 'turn-1', seq: 2, callId: 'call-1', toolName: 'get_canvas' },
      {
        type: 'tool.finished',
        turnId: 'turn-1',
        seq: 3,
        callId: 'call-1',
        toolName: 'get_canvas',
        status: 'succeeded',
        summary: '已读取画布（revision 17）',
        nodeCitations: [{ nodeId: 'node-1', label: '镜头 1' }],
      },
      {
        type: 'usage',
        turnId: 'turn-1',
        seq: 4,
        usage: {
          step: 1,
          requestId: 'req-step-1',
          inputTokens: 120,
          outputTokens: 40,
          totalTokens: 160,
          receiptStatus: 'settled',
        },
      },
      { type: 'tool.started', turnId: 'turn-1', seq: 5, callId: 'call-2', toolName: 'run_node' },
      {
        type: 'tool.finished',
        turnId: 'turn-1',
        seq: 6,
        callId: 'call-2',
        toolName: 'run_node',
        status: 'succeeded',
        summary: '已提交运行',
        runId: 'run-1',
      },
      {
        type: 'canvas.changed',
        turnId: 'turn-1',
        seq: 7,
        revision: 18,
        affectedNodeIds: ['node-1'],
      },
      { type: 'message.delta', turnId: 'turn-1', seq: 8, text: '已完成提交。' },
      {
        type: 'usage',
        turnId: 'turn-1',
        seq: 9,
        usage: {
          step: 2,
          requestId: 'req-step-2',
          receiptStatus: 'pending',
        },
      },
      {
        type: 'done',
        turnId: 'turn-1',
        seq: 10,
        status: 'completed',
        requestIds: ['req-step-1', 'req-step-2'],
        runIds: ['run-1'],
        nodeCitations: [{ nodeId: 'node-1' }],
      },
    ];

    const result = validateCanvasAssistantEventSequence(events);
    expect(result).toEqual({
      ok: true,
      turnId: 'turn-1',
      status: 'completed',
      lastSeq: 10,
      requestIds: ['req-step-1', 'req-step-2'],
      runIds: ['run-1'],
    });

    const parsedLast = canvasAssistantStreamEventSchema.parse(events[events.length - 1]);
    expect(isCanvasAssistantTerminalEvent(parsedLast)).toBe(true);
    expect(isCanvasAssistantTerminalEvent(canvasAssistantStreamEventSchema.parse(events[0]))).toBe(
      false,
    );
  });

  it('classifies truncated stream without terminal event as active', () => {
    const result = validateCanvasAssistantEventSequence([
      { type: 'turn.started', turnId: 'turn-1', seq: 1, conversationId: 'conv-1' },
      { type: 'message.delta', turnId: 'turn-1', seq: 2, text: '部分回复' },
    ]);
    expect(result).toEqual({
      ok: true,
      turnId: 'turn-1',
      status: 'active',
      lastSeq: 2,
      requestIds: [],
      runIds: [],
    });
  });

  it('rejects malformed ordering, mismatched turnId, trailing events, and binary fields', () => {
    expect(validateCanvasAssistantEventSequence([])).toEqual({
      ok: false,
      reason: 'empty_sequence',
      index: 0,
    });

    expect(
      validateCanvasAssistantEventSequence([
        { type: 'message.delta', turnId: 'turn-1', seq: 1, text: '缺少 started' },
      ]),
    ).toEqual({ ok: false, reason: 'missing_turn_started', index: 0 });

    expect(
      validateCanvasAssistantEventSequence([
        { type: 'turn.started', turnId: 'turn-1', seq: 1, conversationId: 'conv-1' },
        { type: 'message.delta', turnId: 'turn-1', seq: 3, text: '跳号' },
      ]),
    ).toEqual({ ok: false, reason: 'non_sequential_seq', index: 1 });

    expect(
      validateCanvasAssistantEventSequence([
        { type: 'turn.started', turnId: 'turn-1', seq: 1, conversationId: 'conv-1' },
        { type: 'message.delta', turnId: 'turn-1', seq: 1, text: '重复 seq' },
      ]),
    ).toEqual({ ok: false, reason: 'non_sequential_seq', index: 1 });

    expect(
      validateCanvasAssistantEventSequence([
        { type: 'turn.started', turnId: 'turn-1', seq: 1, conversationId: 'conv-1' },
        { type: 'message.delta', turnId: 'turn-2', seq: 2, text: '串轮次' },
      ]),
    ).toEqual({ ok: false, reason: 'turn_id_mismatch', index: 1 });

    expect(
      validateCanvasAssistantEventSequence([
        { type: 'turn.started', turnId: 'turn-1', seq: 1, conversationId: 'conv-1' },
        { type: 'done', turnId: 'turn-1', seq: 2, status: 'completed' },
        { type: 'message.delta', turnId: 'turn-1', seq: 3, text: '终态后事件' },
      ]),
    ).toEqual({ ok: false, reason: 'event_after_terminal', index: 2 });

    expect(
      canvasAssistantStreamEventSchema.safeParse({
        type: 'tool.finished',
        turnId: 'turn-1',
        seq: 2,
        callId: 'call-1',
        toolName: 'get_image',
        status: 'succeeded',
        summary: '已读取预览',
        image: { data: 'base64-must-not-leak' },
      }).success,
    ).toBe(false);
  });
});

describe('canvas-assistant read-only recovery response contracts', () => {
  it('accepts turn status and receipt payloads across receipt statuses', () => {
    const turnStatus = canvasAssistantTurnStatusResponseSchema.parse({
      version: CANVAS_ASSISTANT_CONTRACT_VERSION,
      conversationId: 'conv-1',
      turnId: 'turn-1',
      status: 'unknown',
      requestIds: ['req-1', 'req-2'],
      runIds: ['run-1'],
      lastSeq: 6,
      usages: [{ step: 1, requestId: 'req-1', receiptStatus: 'settled' }],
      error: { code: 'client_disconnected', message: '连接已断开，请核对已提交任务' },
      updatedAt: '2026-12-29T09:00:00.000Z',
    });
    expect(turnStatus.requestIds).toHaveLength(2);

    for (const status of ['pending', 'settled', 'refunded', 'unknown'] as const) {
      const receipt = canvasAssistantReceiptResponseSchema.parse({
        version: CANVAS_ASSISTANT_CONTRACT_VERSION,
        requestId: 'req_2026-12-29:abc',
        model: 'gpt-5.6',
        group: 'default',
        status,
        quota: '1234',
        quotaPerUnit: '500000',
        settledAt: status === 'settled' ? '2026-12-29T09:00:01.123456Z' : undefined,
      });
      expect(receipt.status).toBe(status);
    }
  });

  it('rejects invalid requestId values in receipts', () => {
    for (const badRequestId of ['../x', '..', '.', 'has space', 'a'.repeat(65)]) {
      expect(
        canvasAssistantReceiptResponseSchema.safeParse({
          version: CANVAS_ASSISTANT_CONTRACT_VERSION,
          requestId: badRequestId,
          model: 'gpt-5.6',
          group: 'default',
          status: 'unknown',
        }).success,
      ).toBe(false);
    }
  });
});
