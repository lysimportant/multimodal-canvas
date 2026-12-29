import { describe, expect, it, vi } from 'vitest';

const bullmqState = vi.hoisted(() => ({
  job: undefined as
    | {
        id: string;
        data: Record<string, unknown>;
        updateData(data: Record<string, unknown>): Promise<void>;
        updateProgress(progress: unknown): Promise<void>;
      }
    | undefined,
  processor: undefined as ((job: unknown) => Promise<unknown>) | undefined,
}));

vi.mock('bullmq', () => {
  class Queue {
    constructor(..._args: unknown[]) {}
  }

  class Worker {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) {
      bullmqState.processor = processor;
    }
  }

  class Job {
    static async fromId() {
      return bullmqState.job;
    }
  }

  return { Job, Queue, Worker };
});

import {
  attachProviderErrorMetadata,
  createProviderJobRecord,
  normalizeProviderExecution,
  requestPromptSendStatusForFailure,
  resolveDatabaseRunId,
  sanitizeProviderJobPayload,
  normalizeRunResultEnvelope,
} from './index';
import {
  createAuthorizedTestRunWorker as createRunWorker,
  withTestExecutionBindings,
} from './test-execution-fixtures';
import { serializeWorkerError, type WorkerLogger } from './logger';
import { workflowSnapshotFingerprint, workflowSnapshotFingerprintV1 } from './workflow-dag';
import type { RequestPromptRecord } from '@multimodal-canvas/domain';
import { runJobResultSchema, type RunJobResult } from '@multimodal-canvas/domain';
import { NewApiProviderError } from '@multimodal-canvas/providers';

const result = {
  provider: 'mock',
  summary: 'done',
  targetNodeId: 'node_text',
  mediaType: 'text' as const,
  inputCount: 0,
};

function createBoundarySnapshot(targetNodeId = 'node_boundary') {
  return {
    projectId: 'project_provider_job_boundary',
    canvasRevision: 1,
    targetNodeId,
    modelAlias: 'text-model',
    parameters: {},
    submittedAt: '2026-08-28T00:00:00.000Z',
    nodes: [
      {
        id: targetNodeId,
        type: 'text' as const,
        position: { x: 0, y: 0 },
        data: {
          label: 'Boundary text',
          mediaType: 'text' as const,
          mode: 'generate' as const,
        },
      },
    ],
    edges: [],
    inputs: [],
  };
}

function createBoundaryJob(
  runId: string,
  snapshot: ReturnType<typeof createBoundarySnapshot>,
  provider: 'mock' | 'newapi',
  providerJob: ReturnType<typeof createProviderJobRecord>,
) {
  const job: NonNullable<typeof bullmqState.job> = {
    id: runId,
    data: {
      runId,
      snapshot: provider === 'newapi' ? withTestExecutionBindings(snapshot) : snapshot,
      attempt: 1,
      provider,
      providerJob,
      cancelRequested: false,
    },
    async updateData(data) {
      this.data = data;
    },
    async updateProgress() {},
  };
  return job;
}

describe('worker provider job boundary', () => {
  it.each([undefined, '2400000'])(
    '实际 Provider 使用持久化超时并尊重部署覆盖 %s',
    async (override) => {
      vi.stubEnv('NEW_API_TIMEOUT_MS', override);
      const timer = vi.spyOn(globalThis, 'setTimeout');
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: 'timeout test' } }] }), {
          headers: { 'content-type': 'application/json' },
        }),
      );
      vi.stubGlobal('fetch', fetchMock);
      try {
        const runId = 'run_timeout_setting';
        const snapshot = {
          ...createBoundarySnapshot(),
          credentialId: 'credential-timeout',
          credentialVersion: 1,
        };
        const job = createBoundaryJob(
          runId,
          snapshot,
          'newapi',
          createProviderJobRecord(runId, 'newapi'),
        );
        bullmqState.job = job;
        const getProviderTimeoutMs = vi.fn(async () => 1_800_000);
        const requestPrompts: RequestPromptRecord[] = [];
        const promptOutcomes: Array<{ sendStatus: string; assetId?: string }> = [];
        createRunWorker({
          connection: { host: '127.0.0.1', port: 6379 },
          providerName: 'newapi',
          stepDelayMs: 0,
          resultArchiver: async () => ({
            assetId: 'asset-timeout-test',
            version: 1,
            mimeType: 'text/plain',
          }),
          persistence: {
            getProviderCredentials: async () => ({
              baseUrl: 'https://timeout.example/v1',
              apiKey: 'synthetic-key',
            }),
            getProviderTimeoutMs,
            async upsertProviderJob() {},
            async upsertRequestPromptRecord({ record }) {
              requestPrompts.push(record);
            },
            async recordRequestPromptOutcome({ sendStatus, assetId }) {
              promptOutcomes.push({ sendStatus, ...(assetId ? { assetId } : {}) });
            },
          },
        });
        await expect(bullmqState.processor?.(job)).resolves.toMatchObject({ status: 'succeeded' });
        expect(getProviderTimeoutMs).toHaveBeenCalledOnce();
        expect(getProviderTimeoutMs).toHaveBeenCalledWith({
          credentialId: 'credential-timeout',
          credentialVersion: 1,
        });
        expect(timer).toHaveBeenCalledWith(expect.any(Function), override ? 2_400_000 : 1_800_000);
        expect(fetchMock).toHaveBeenCalledOnce();
        // 真实 Provider 组装出的请求必须逐项留存在发送之前，并且只在调用返回后
        // 才标记为已发送、在归档完成后绑定结果身份。
        expect(requestPrompts).toHaveLength(1);
        expect(requestPrompts[0]).toMatchObject({
          runId,
          nodeId: 'node_boundary',
          attempt: 1,
          provider: 'newapi',
          modelAlias: 'text-model',
          mediaType: 'text',
          format: 'messages',
          parts: [{ order: 0, role: 'user', text: 'Boundary text' }],
          resources: [],
          sendStatus: 'pending',
        });
        expect(promptOutcomes).toEqual([
          { sendStatus: 'sent' },
          { sendStatus: 'sent', assetId: 'asset-timeout-test' },
        ]);
      } finally {
        timer.mockRestore();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    },
  );

  it('redacts credential-like values from error diagnostics', () => {
    expect(
      serializeWorkerError(
        new Error('upstream rejected Authorization: Bearer secret-token apiKey=secret-key'),
      ),
    ).toMatchObject({
      errorName: 'Error',
      errorMessage: expect.not.stringContaining('secret-token'),
    });
    expect(serializeWorkerError(new Error('apiKey=secret-key')).errorMessage).not.toContain(
      'secret-key',
    );
  });

  it('derives the observable send status from evidence only', () => {
    // 已经拿到平台任务 ID：创建请求确实送达并成功。
    expect(requestPromptSendStatusForFailure({ platformJobId: 'platform-1' })).toBe('sent');
    expect(requestPromptSendStatusForFailure({ platformJobId: ' platform-1 ' })).toBe('sent');
    // 只有网关明确拒绝本次请求（4xx，排除可重试状态）才算失败。
    expect(requestPromptSendStatusForFailure({ status: 400 })).toBe('failed');
    expect(requestPromptSendStatusForFailure({ status: 401 })).toBe('failed');
    expect(requestPromptSendStatusForFailure({ status: 422 })).toBe('failed');
    expect(
      requestPromptSendStatusForFailure(
        new NewApiProviderError('no available channel', {
          status: 503,
          code: 'model_not_found',
          retryable: false,
        }),
      ),
    ).toBe('failed');
    expect(
      requestPromptSendStatusForFailure({ status: 503, code: 'model_not_found', retryable: false }),
    ).toBe('unknown');
    expect(
      requestPromptSendStatusForFailure(
        new NewApiProviderError('no available channel', {
          status: 503,
          code: 'model_not_found',
          platformJobId: 'accepted-task',
        }),
      ),
    ).toBe('sent');
    // 5xx 与 408/425/429 都可能是 POST 之后才失败，不能当成明确拒绝。
    for (const status of [500, 502, 503, 504, 408, 425, 429]) {
      expect(requestPromptSendStatusForFailure({ status })).toBe('unknown');
    }
    // 超时、网络中断、取消与未知错误形态同理。
    expect(requestPromptSendStatusForFailure({ code: 'TIMEOUT', retryable: true })).toBe('unknown');
    expect(requestPromptSendStatusForFailure({ name: 'AbortError' })).toBe('unknown');
    expect(requestPromptSendStatusForFailure(new Error('aborted'))).toBe('unknown');
    expect(requestPromptSendStatusForFailure(undefined)).toBe('unknown');
    // 没有响应证据时，即使带有明确的供应商错误代码也保持不确定。
    expect(requestPromptSendStatusForFailure({ code: 'model_not_found' })).toBe('unknown');
    expect(requestPromptSendStatusForFailure({ code: 'invalid_request_error' })).toBe('unknown');
    expect(
      requestPromptSendStatusForFailure(
        new NewApiProviderError('no available channel', { code: 'model_not_found' }),
      ),
    ).toBe('unknown');
    for (const status of [0, 99, 600, '502', Number.NaN]) {
      expect(requestPromptSendStatusForFailure({ status })).toBe('unknown');
    }
  });

  it('never writes request prompt text into worker logs', async () => {
    const promptText = '月白布衫，青裙，发髻松一缕，袖口有薄面灰';
    let logCheckOutcomeCalls = 0;
    const logEntries: string[] = [];
    const testLogger: WorkerLogger = {
      child: () => testLogger,
      debug: (bindings, message) => logEntries.push(JSON.stringify([bindings, message])),
      info: (bindings, message) => logEntries.push(JSON.stringify([bindings, message])),
      warn: (bindings, message) => logEntries.push(JSON.stringify([bindings, message])),
      error: (bindings, message) => logEntries.push(JSON.stringify([bindings, message])),
    };
    const runId = '123e4567-e89b-42d3-a456-426614174030';
    const credentialSnapshot = {
      ...createBoundarySnapshot(),
      credentialId: '123e4567-e89b-42d3-a456-426614174031',
      credentialVersion: 1,
    };
    const job = createBoundaryJob(
      runId,
      credentialSnapshot,
      'newapi',
      createProviderJobRecord(runId, 'newapi'),
    );
    bullmqState.job = job;

    createRunWorker({
      connection: { host: '127.0.0.1', port: 6379 },
      providerName: 'newapi',
      stepDelayMs: 0,
      logger: testLogger,
      provider: {
        async execute(request) {
          await request.onRequestPrompt?.({
            schemaVersion: 1,
            runId: request.runId ?? runId,
            nodeId: request.snapshot.targetNodeId,
            attempt: request.attempt ?? 1,
            requestIdentity: 'POST /chat/completions#1',
            provider: 'newapi',
            modelAlias: 'text-model',
            mediaType: 'text',
            format: 'plain',
            parts: [{ order: 0, text: promptText }],
            resources: [],
            sendStatus: 'pending',
            createdAt: '2026-09-17T00:00:00.000Z',
          });
          return {
            result: {
              provider: 'newapi',
              summary: 'prompt log check',
              targetNodeId: request.snapshot.targetNodeId,
              mediaType: 'text' as const,
              inputCount: request.snapshot.inputs.length,
            },
            output: {
              mediaType: 'text' as const,
              kind: 'text' as const,
              text: 'archivable prompt log result',
              mimeType: 'text/plain',
              format: 'txt',
            },
          };
        },
      },
      resultArchiver: async () => ({ assetId: 'asset_log_check', version: 1 }),
      persistence: {
        getProviderCredentials: async () => ({
          baseUrl: 'https://log-check.example/v1',
          apiKey: 'synthetic-key',
        }),
        async upsertRequestPromptRecord() {},
        async recordRequestPromptOutcome() {
          // 第一次终态写入失败会走告警路径：日志里只能出现身份，不能出现提示词正文。
          if (logCheckOutcomeCalls++ === 0) throw new Error('prompt outcome store unavailable');
        },
        async upsertProviderJob() {},
        async updateRun() {},
      },
    });

    await expect(bullmqState.processor?.(job)).resolves.toMatchObject({ status: 'succeeded' });
    const logged = logEntries.join('\n');
    expect(logEntries.length).toBeGreaterThan(0);
    // 告警只携带身份（节点与请求身份），绝不携带提示词正文或凭据。
    expect(logged).toContain('request prompt send status persistence failed');
    expect(logged).toContain('node_boundary');
    expect(logged).not.toContain(promptText);
    expect(logged).not.toContain('synthetic-key');
  });

  it('creates a stable local provider job record', () => {
    expect(
      createProviderJobRecord('run_1', 'newapi', 'running', 45, '2026-08-25T00:00:00.000Z'),
    ).toEqual({
      id: 'provider_job_run_1',
      provider: 'newapi',
      status: 'running',
      progress: 45,
      createdAt: '2026-08-25T00:00:00.000Z',
      updatedAt: '2026-08-25T00:00:00.000Z',
    });
  });

  it('keeps a submitted platform job identity on provider failure', () => {
    const providerJob = createProviderJobRecord(
      'run_video',
      'newapi',
      'running',
      85,
      '2026-08-25T00:00:00.000Z',
    );
    const error = Object.assign(new Error('polling failed'), {
      platformJobId: 'platform-video-1',
      providerPayload: { status: 'processing', progress: 60 },
    });

    expect(attachProviderErrorMetadata(providerJob, error)).toEqual({
      ...providerJob,
      platformJobId: 'platform-video-1',
      payload: { statusResponse: { status: 'processing', progress: 60 } },
    });
  });

  it('persists the verified gateway header identity when response parsing fails before delivery', () => {
    const providerJob = createProviderJobRecord('run_header', 'newapi', 'running', 85);
    const error = new NewApiProviderError('response body unavailable', {
      newApiRequestId: 'original-header-id',
      requestId: 'original-generic-id',
      providerPayload: { newApiRequestId: 'forged-body-id' },
    });
    expect(attachProviderErrorMetadata(providerJob, error).payload).toEqual({
      newApiRequestId: 'original-header-id',
      requestId: 'original-generic-id',
    });
  });

  it('keeps creation IDs when persisting later polling diagnostics', () => {
    const providerJob = {
      ...createProviderJobRecord('run_poll', 'newapi', 'running', 85),
      payload: { newApiRequestId: 'original-create-id', requestId: 'original-generic-id' },
    };
    const error = new NewApiProviderError('polling unavailable', {
      platformJobId: 'task_original',
      newApiRequestId: 'must-not-replace-create',
      requestId: 'must-not-replace-generic',
      pollNewApiRequestId: 'latest-poll-gateway',
      pollRequestId: 'latest-poll-generic',
    });
    expect(attachProviderErrorMetadata(providerJob, error)).toMatchObject({
      platformJobId: 'task_original',
      payload: {
        newApiRequestId: 'original-create-id',
        requestId: 'original-generic-id',
        pollNewApiRequestId: 'latest-poll-gateway',
        pollRequestId: 'latest-poll-generic',
      },
    });
  });

  it('never promotes unverified body or generic error fields to the billing request ID', () => {
    const providerJob = createProviderJobRecord('run_untrusted', 'newapi', 'running', 85);
    for (const error of [
      Object.assign(new Error('generic failure'), {
        newApiRequestId: 'forged-property',
        providerPayload: { newApiRequestId: 'forged-body', pollNewApiRequestId: 'forged-poll' },
      }),
      new NewApiProviderError('upstream failure', {
        providerPayload: { newApiRequestId: 'forged-body' },
      }),
      new NewApiProviderError('invalid ID', { newApiRequestId: '..' }),
    ]) {
      expect(attachProviderErrorMetadata(providerJob, error).payload ?? {}).not.toHaveProperty(
        'newApiRequestId',
      );
      expect(attachProviderErrorMetadata(providerJob, error).payload ?? {}).not.toHaveProperty(
        'pollNewApiRequestId',
      );
    }
  });

  it('stores only a safe provider summary and drops signed output URLs', () => {
    expect(
      sanitizeProviderJobPayload({
        contract: 'newapi-video-v1',
        phase: 'completed',
        videoProgress: { stage: 'queued', percent: 0, url: 'https://signed.example/private' },
        newApiRequestId: 'original-newapi-request',
        pollRequestId: 'poll-request',
        pollNewApiRequestId: 'poll-newapi-request',
        statusResponse: {
          status: 'done',
          progress: 100,
          video_url: 'https://signed.example/video.mp4?signature=secret',
          response: { raw: 'must not persist' },
        },
        result: {
          provider: 'newapi',
          summary: 'done',
          targetNodeId: 'node_video',
          mediaType: 'video',
          inputCount: 0,
          asset: {
            assetId: 'asset-1',
            contentUrl: 'https://signed.example/video.mp4?signature=secret',
            mimeType: 'video/mp4',
          },
        },
        usage: {
          prompt_tokens: 10,
          total_tokens: 20,
          signed_url: 'https://signed.example/usage.json',
        },
      }),
    ).toEqual({
      contract: 'newapi-video-v1',
      phase: 'completed',
      videoProgress: { stage: 'queued', percent: 0 },
      newApiRequestId: 'original-newapi-request',
      pollRequestId: 'poll-request',
      pollNewApiRequestId: 'poll-newapi-request',
      statusResponse: { status: 'done', progress: 100 },
      result: {
        provider: 'newapi',
        summary: 'done',
        targetNodeId: 'node_video',
        mediaType: 'video',
        inputCount: 0,
        asset: { assetId: 'asset-1', mimeType: 'video/mp4' },
      },
      usage: { prompt_tokens: 10, total_tokens: 20 },
    });
  });

  it('normalizes legacy providers and provider execution envelopes', () => {
    expect(normalizeProviderExecution(result)).toEqual({ result });
    expect(
      normalizeProviderExecution({
        result,
        output: {
          mediaType: 'text',
          kind: 'text',
          text: 'generated text',
          mimeType: 'text/plain',
          format: 'txt',
        },
        providerJob: { provider: 'newapi', platformJobId: 'platform-1' },
        usage: { metadata: { requestId: 'req-1' } },
      }),
    ).toMatchObject({
      result,
      output: {
        mediaType: 'text',
        kind: 'text',
        text: 'generated text',
        mimeType: 'text/plain',
        format: 'txt',
      },
      providerJob: { platformJobId: 'platform-1' },
      usage: { metadata: { requestId: 'req-1' } },
    });
  });

  it('accepts provider usage as metadata without parsing a price', () => {
    expect(
      normalizeProviderExecution({
        result,
        usage: { metadata: { prompt_tokens: 12, total_tokens: 12 } },
      }),
    ).toEqual({
      result,
      usage: { metadata: { prompt_tokens: 12, total_tokens: 12 } },
    });
  });

  it('only enables database persistence for a resolved PostgreSQL UUID', async () => {
    const snapshot = {} as never;
    const databaseRunId = '123e4567-e89b-12d3-a456-426614174000';

    await expect(resolveDatabaseRunId(undefined, databaseRunId, snapshot)).resolves.toBe(
      databaseRunId,
    );
    await expect(resolveDatabaseRunId(undefined, 'run_123', snapshot)).resolves.toBeUndefined();
    await expect(
      resolveDatabaseRunId(async () => databaseRunId, 'run_123', snapshot),
    ).resolves.toBe(databaseRunId);
    await expect(
      resolveDatabaseRunId(async () => 'run_123', 'run_123', snapshot),
    ).resolves.toBeUndefined();
  });

  it('does not require credentials for a mock run with an empty credential map', async () => {
    const providerRequests: Array<Record<string, unknown>> = [];
    const runId = 'run_mock_empty_credentials';
    const snapshot = {
      projectId: 'project_mock',
      canvasRevision: 1,
      targetNodeId: 'node_mock_empty_credentials',
      modelAlias: 'mock-text',
      nodeCredentialReferences: {},
      parameters: {},
      submittedAt: '2026-08-27T00:00:00.000Z',
      nodes: [
        {
          id: 'node_mock_empty_credentials',
          type: 'text' as const,
          position: { x: 0, y: 0 },
          data: {
            label: 'Mock text',
            mediaType: 'text' as const,
            mode: 'generate' as const,
          },
        },
      ],
      edges: [],
      inputs: [],
    };
    const job: NonNullable<typeof bullmqState.job> = {
      id: runId,
      data: {
        runId,
        snapshot,
        attempt: 1,
        provider: 'mock',
        providerJob: createProviderJobRecord(runId, 'mock', 'queued', 0),
        cancelRequested: false,
      },
      async updateData(data) {
        this.data = data;
      },
      async updateProgress() {},
    };
    bullmqState.job = job;

    createRunWorker({
      connection: { host: '127.0.0.1', port: 6379 },
      providerName: 'mock',
      provider: {
        async execute(request) {
          providerRequests.push(request as unknown as Record<string, unknown>);
          return {
            result: { ...result, targetNodeId: snapshot.targetNodeId },
            output: {
              mediaType: 'text' as const,
              kind: 'text' as const,
              text: 'mock output',
              mimeType: 'text/plain',
            },
          };
        },
      },
      stepDelayMs: 0,
      persistence: {
        async upsertProviderJob() {},
      },
      resultArchiver: async () => ({
        assetId: 'asset_mock_empty_credentials',
        version: 1,
        mimeType: 'text/plain',
      }),
    });

    await expect(bullmqState.processor?.(job)).resolves.toMatchObject({ status: 'succeeded' });
    expect(providerRequests[0]?.snapshot).not.toHaveProperty('nodeCredentialReferences');
  });

  it('only accepts known video stages and finite numeric percentages in range', () => {
    expect(
      sanitizeProviderJobPayload({ videoProgress: { stage: 'unknown', percent: 0 } }),
    ).toBeUndefined();
    for (const percent of [undefined, null, '10', NaN, Infinity, -1, 101]) {
      expect(sanitizeProviderJobPayload({ videoProgress: { stage: 'running', percent } })).toEqual({
        videoProgress: { stage: 'running' },
      });
    }
    expect(
      sanitizeProviderJobPayload({ videoProgress: { stage: 'running', percent: 40.5 } }),
    ).toEqual({ videoProgress: { stage: 'running', percent: 40.5 } });
    expect(sanitizeProviderJobPayload({ phase: 'polling', progress: 80 })).toEqual({
      phase: 'polling',
      progress: 80,
    });
  });

  it('routes video runs to the async provider and preserves its job identity', async () => {
    const databaseRunId = '123e4567-e89b-12d3-a456-426614174000';
    const progressUpdates: Array<{ status: string; progress: number }> = [];
    const providerJobs: Array<Record<string, unknown>> = [];
    const providerRequests: Array<Record<string, unknown>> = [];
    const usage: Array<Record<string, unknown>> = [];
    const archiveCalls: Array<Record<string, unknown>> = [];
    const standardExecute = vi.fn();
    const videoExecute = vi.fn(async (request) => {
      providerRequests.push(request as unknown as Record<string, unknown>);
      expect(request.providerJob?.progress).toBe(0);
      expect(progressUpdates).toEqual([
        expect.objectContaining({ status: 'preparing', progress: 0 }),
        expect.objectContaining({ status: 'running', progress: 0 }),
        expect.objectContaining({ status: 'processing', progress: 0 }),
      ]);
      await request.onProviderJob?.({
        provider: 'newapi',
        status: 'queued',
        progress: 0,
        payload: { contract: 'newapi-video-v1', phase: 'submitting' },
      });
      expect(providerJobs.at(-1)).toMatchObject({ status: 'queued', progress: 0 });
      expect(providerJobs.at(-1)).not.toHaveProperty('payload.videoProgress');
      expect(progressUpdates.at(-1)?.progress).toBe(0);
      await request.onProviderJob?.({
        provider: 'newapi',
        platformJobId: 'platform-video-1',
        status: 'submitted',
        progress: 5,
        payload: {
          contract: 'newapi-video-v1',
          phase: 'submitted',
          videoProgress: { stage: 'submitted' },
        },
      });
      expect(providerJobs.at(-1)).toMatchObject({ status: 'submitted', progress: 5 });
      expect(progressUpdates.at(-1)?.progress).toBe(5);
      const { reportProgress } = request;
      await reportProgress?.(5);
      await reportProgress?.(55);
      expect(providerJobs.at(-1)?.progress).toBe(55);
      expect(providerJobs.at(-1)).toHaveProperty('payload.videoProgress', { stage: 'submitted' });
      await request.onProviderJob?.({
        provider: 'newapi',
        platformJobId: 'platform-video-1',
        status: 'running',
        progress: 80,
        payload: {
          contract: 'newapi-video-v1',
          phase: 'polling',
          videoProgress: { stage: 'running', percent: 80 },
        },
      });
      await reportProgress?.(80);
      expect(providerJobs.at(-1)?.progress).toBe(80);
      expect(progressUpdates.at(-1)?.progress).toBe(80);
      for (const videoProgress of [
        { stage: 'running', percent: 35 },
        { stage: 'running' },
        { stage: 'queued', percent: 0 },
        { stage: 'running', percent: 0 },
        { stage: 'completed' },
      ]) {
        const previousUpdates = progressUpdates.length;
        await request.onProviderJob?.({
          provider: 'newapi',
          platformJobId: 'platform-video-1',
          status: 'running',
          progress: videoProgress.percent,
          payload: {
            videoProgress: { ...videoProgress, privateUrl: 'https://signed.example/private' },
          },
        });
        expect(providerJobs.at(-1)).toHaveProperty('payload.videoProgress', videoProgress);
        expect(job.data.providerJob).toHaveProperty('payload.videoProgress', videoProgress);
        expect(progressUpdates).toHaveLength(previousUpdates + 1);
        expect(progressUpdates.at(-1)).toMatchObject({ status: 'processing', progress: 80 });
      }
      await reportProgress?.(100);
      expect(providerJobs.at(-1)).toHaveProperty('payload.videoProgress', { stage: 'completed' });
      return {
        result: {
          provider: 'newapi',
          summary: 'video generated',
          targetNodeId: 'node_video',
          mediaType: 'video' as const,
          inputCount: 0,
        },
        output: {
          mediaType: 'video' as const,
          kind: 'url' as const,
          url: 'https://cdn.example/video.mp4',
          mimeType: 'video/mp4',
          format: 'mp4',
        },
        providerJob: {
          provider: 'newapi',
          platformJobId: 'platform-video-1',
          status: 'succeeded' as const,
          progress: 100,
          payload: {
            contract: 'newapi-video-v1',
            phase: 'completed',
            providerStatus: 'done',
          },
        },
        usage: { metadata: { amount: '2.5', currency: 'USD' } },
      };
    });
    const videoSnapshot = withTestExecutionBindings({
      projectId: databaseRunId,
      canvasRevision: 1,
      targetNodeId: 'node_video',
      modelAlias: 'video-model',
      credentialId: '123e4567-e89b-12d3-a456-426614174020',
      credentialVersion: 1,
      parameters: {},
      submittedAt: '2026-08-26T00:00:00.000Z',
      nodes: [
        {
          id: 'node_video',
          type: 'video' as const,
          position: { x: 0, y: 0 },
          data: { label: 'Video', mediaType: 'video' as const, mode: 'generate' as const },
        },
      ],
      edges: [],
      inputs: [],
    });
    const job: NonNullable<typeof bullmqState.job> = {
      id: databaseRunId,
      data: {
        runId: databaseRunId,
        snapshot: videoSnapshot,
        attempt: 1,
        provider: 'newapi',
        providerJob: createProviderJobRecord(
          databaseRunId,
          'newapi',
          'queued',
          0,
          '2026-08-26T00:00:00.000Z',
        ),
        cancelRequested: false,
      },
      async updateData(data) {
        this.data = data;
      },
      async updateProgress(progress) {
        if (progress && typeof progress === 'object' && 'progress' in progress) {
          progressUpdates.push(progress as (typeof progressUpdates)[number]);
        }
      },
    };
    bullmqState.job = job;

    createRunWorker({
      connection: { host: '127.0.0.1', port: 6379 },
      providerName: 'newapi',
      provider: { execute: standardExecute },
      videoProvider: { execute: videoExecute },
      stepDelayMs: 0,
      persistence: {
        async getProviderCredentials() {
          return { baseUrl: 'https://newapi.example/v1', apiKey: 'synthetic-test-key' };
        },
        async upsertProviderJob(input) {
          providerJobs.push(input.providerJob);
        },
      },
      resultArchiver: async (input) => {
        expect(progressUpdates.at(-1)).toMatchObject({ progress: 99 });
        expect(providerJobs.at(-1)?.progress).toBe(99);
        archiveCalls.push(input as unknown as Record<string, unknown>);
        return { assetId: 'asset-video', version: 1, mimeType: 'video/mp4' };
      },
    });

    const processed = await bullmqState.processor?.(job);

    expect(standardExecute).not.toHaveBeenCalled();
    expect(videoExecute).toHaveBeenCalledOnce();
    expect(providerRequests[0]).toMatchObject({
      providerJob: {
        id: `provider_job_${databaseRunId}`,
        provider: 'newapi',
      },
    });
    expect(progressUpdates.map((entry) => entry.progress)).toEqual([
      0, 0, 0, 5, 55, 80, 80, 80, 80, 80, 80, 99, 99, 99,
    ]);
    expect(progressUpdates.every((entry) => entry.status !== 'succeeded')).toBe(true);
    expect(archiveCalls[0]).toMatchObject({
      providerJob: { platformJobId: 'platform-video-1' },
      output: { mediaType: 'video', kind: 'url' },
      archiveInput: {
        mediaType: 'video',
        contentUrl: 'https://cdn.example/video.mp4',
      },
    });
    expect(providerJobs.at(-1)).toMatchObject({
      platformJobId: 'platform-video-1',
      status: 'succeeded',
      progress: 100,
      payload: { videoProgress: { stage: 'completed' } },
    });
    expect(job.data.providerJob).toMatchObject({
      platformJobId: 'platform-video-1',
      payload: { contract: 'newapi-video-v1', phase: 'completed' },
    });
    expect(usage).toEqual([]);
    expect(processed).toMatchObject({
      status: 'succeeded',
      progress: 100,
      providerJob: { platformJobId: 'platform-video-1' },
      result: { asset: { assetId: 'asset-video' } },
    });
  });

  it('continues built-in video polling after a late worker cancellation', async () => {
    const runId = '123e4567-e89b-12d3-a456-426614174020';
    const credentialId = '123e4567-e89b-12d3-a456-426614174021';
    const persistedPlatformIds: string[] = [];
    let pollSignal: AbortSignal | undefined;
    let markPollStarted: (() => void) | undefined;
    let finishPoll: ((response: Response) => void) | undefined;
    const pollStarted = new Promise<void>((resolve) => {
      markPollStarted = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const requestUrl = String(url);
      if (requestUrl.endsWith('/v1/videos')) {
        return new Response(JSON.stringify({ id: 'platform-video-cancel', status: 'queued' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (requestUrl.endsWith('/v1/videos/platform-video-cancel')) {
        expect(persistedPlatformIds).toContain('platform-video-cancel');
        pollSignal = init?.signal ?? undefined;
        markPollStarted?.();
        return new Promise<Response>((resolve) => {
          finishPoll = resolve;
        });
      }
      throw new Error(`unexpected New API request: ${requestUrl}`);
    });
    vi.stubGlobal('fetch', fetchImpl);
    vi.stubEnv('NEW_API_VIDEO_CONTRACT', 'newapi-video-v1');
    vi.stubEnv('NEW_API_VIDEO_POLL_INTERVAL_MS', '0');
    const job: NonNullable<typeof bullmqState.job> = {
      id: runId,
      data: {
        runId,
        snapshot: withTestExecutionBindings({
          projectId: runId,
          canvasRevision: 1,
          targetNodeId: 'node_video_cancel',
          modelAlias: 'video-model',
          credentialId,
          credentialVersion: 1,
          parameters: {},
          submittedAt: '2026-08-26T00:00:00.000Z',
          nodes: [
            {
              id: 'node_video_cancel',
              type: 'video' as const,
              position: { x: 0, y: 0 },
              data: {
                label: 'Cancelable video',
                mediaType: 'video' as const,
                mode: 'generate' as const,
                prompt: 'A gentle camera move through the scene',
              },
            },
          ],
          edges: [],
          inputs: [],
        }),
        attempt: 1,
        provider: 'newapi',
        providerJob: createProviderJobRecord(runId, 'newapi'),
        cancelRequested: false,
      },
      async updateData(data) {
        this.data = data;
      },
      async updateProgress() {},
    };
    bullmqState.job = job;
    const resultArchiver = vi.fn(async () => ({
      assetId: 'asset-video-cancel',
      version: 1,
      mimeType: 'video/mp4',
    }));

    try {
      createRunWorker({
        connection: { host: '127.0.0.1', port: 6379 },
        providerName: 'newapi',
        stepDelayMs: 0,
        cancellationPollMs: 1,
        persistence: {
          async getProviderCredentials() {
            return { baseUrl: 'https://newapi.example/v1', apiKey: 'test-key' };
          },
          async upsertProviderJob({ providerJob }) {
            if (providerJob.platformJobId) persistedPlatformIds.push(providerJob.platformJobId);
          },
          async upsertRequestPromptRecord() {},
          async recordRequestPromptOutcome() {},
        },
        resultArchiver,
      });

      const processing = bullmqState.processor?.(job);
      await Promise.race([
        pollStarted,
        Promise.resolve(processing).then(() => {
          throw new Error('video processing ended before the cancellation boundary');
        }),
      ]);
      job.data.cancelRequested = true;
      finishPoll?.(
        new Response(
          JSON.stringify({
            id: 'platform-video-cancel',
            status: 'completed',
            video: { url: 'https://cdn.example/video.mp4' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

      await expect(processing).resolves.toMatchObject({ status: 'succeeded' });
      expect(pollSignal?.aborted).toBe(false);
      expect(persistedPlatformIds).toContain('platform-video-cancel');
      expect(resultArchiver).toHaveBeenCalledOnce();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('/content'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('recovers a predecessor platform task for retries before provider execution', async () => {
    const runId = '123e4567-e89b-12d3-a456-426614174010';
    const predecessorRunId = '123e4567-e89b-12d3-a456-426614174011';
    const progressUpdates: number[] = [];
    const retrySnapshot = {
      projectId: runId,
      canvasRevision: 2,
      targetNodeId: 'node_video_retry',
      modelAlias: 'video-model',
      credentialId: '123e4567-e89b-12d3-a456-426614174021',
      credentialVersion: 1,
      parameters: {},
      submittedAt: '2026-08-26T00:00:00.000Z',
      nodes: [
        {
          id: 'node_video_retry',
          type: 'video' as const,
          position: { x: 0, y: 0 },
          data: { label: 'Retry video', mediaType: 'video' as const, mode: 'generate' as const },
        },
      ],
      edges: [],
      inputs: [],
    };
    const job: NonNullable<typeof bullmqState.job> = {
      id: runId,
      data: {
        runId,
        retryOf: predecessorRunId,
        snapshot: retrySnapshot,
        attempt: 2,
        provider: 'newapi',
        providerJob: createProviderJobRecord(runId, 'newapi', 'queued', 0),
        cancelRequested: false,
      },
      async updateData(data) {
        this.data = data;
      },
      async updateProgress(progress) {
        if (progress && typeof progress === 'object' && 'progress' in progress) {
          progressUpdates.push(progress.progress as number);
        }
      },
    };
    bullmqState.job = job;
    const recovered = {
      ...createProviderJobRecord(predecessorRunId, 'newapi', 'failed', 86),
      platformJobId: 'platform-video-retry',
      payload: {
        contract: 'newapi-video-v1',
        phase: 'polling',
        snapshotFingerprint: workflowSnapshotFingerprintV1(retrySnapshot),
      },
    };
    const providerRequests: Array<Record<string, unknown>> = [];
    const findProviderJobByRunId = vi.fn(async (sourceRunId: string) => {
      expect(sourceRunId).toBe(predecessorRunId);
      return recovered;
    });
    createRunWorker({
      connection: { host: '127.0.0.1', port: 6379 },
      providerName: 'newapi',
      videoProvider: {
        async execute(request) {
          providerRequests.push(request as unknown as Record<string, unknown>);
          expect(request.providerJob?.progress).toBe(86);
          expect(request.providerJob?.payload).not.toHaveProperty('videoProgress');
          expect(progressUpdates).toEqual([86, 86, 86]);
          await request.reportProgress?.(40);
          expect(progressUpdates.at(-1)).toBe(86);
          await request.reportProgress?.(92);
          expect(progressUpdates.at(-1)).toBe(92);
          await request.reportProgress?.(100);
          expect(progressUpdates.at(-1)).toBe(99);
          return {
            result: {
              provider: 'newapi',
              summary: 'resumed',
              targetNodeId: 'node_video_retry',
              mediaType: 'video' as const,
              inputCount: 0,
            },
            output: {
              mediaType: 'video' as const,
              kind: 'url' as const,
              url: 'https://assets.example/resumed.mp4',
              mimeType: 'video/mp4',
            },
          };
        },
      },
      stepDelayMs: 0,
      persistence: {
        findProviderJobByRunId,
        async getProviderCredentials() {
          return { baseUrl: 'https://newapi.example/v1', apiKey: 'synthetic-test-key' };
        },
        async upsertProviderJob() {},
      },
      resultArchiver: async () => ({
        assetId: 'asset-video-retry',
        version: 1,
        mimeType: 'video/mp4',
      }),
    });

    await expect(bullmqState.processor?.(job)).resolves.toMatchObject({
      status: 'succeeded',
      progress: 100,
    });
    expect(progressUpdates.every((progress) => progress < 100)).toBe(true);
    expect(job.data.providerJob).not.toHaveProperty('payload.videoProgress');

    expect(findProviderJobByRunId).toHaveBeenCalledWith(predecessorRunId);
    expect(providerRequests[0]).toMatchObject({
      providerJob: { platformJobId: 'platform-video-retry' },
    });
    expect(job.data.providerJob).toMatchObject({ platformJobId: 'platform-video-retry' });
  });

  it.each(['missing', 'current', 'legacy'] as const)(
    'reuses an initial platform task with a $fingerprintState snapshot fingerprint state on a fresh run',
    async (fingerprintState) => {
      const runId = `run_initial_${fingerprintState}_fingerprint`;
      const snapshot = createBoundarySnapshot();
      const providerJob = {
        ...createProviderJobRecord(runId, 'mock', 'running', 40),
        platformJobId: `platform-${fingerprintState}`,
        ...(fingerprintState === 'missing'
          ? {}
          : {
              payload: {
                snapshotFingerprint:
                  fingerprintState === 'current'
                    ? workflowSnapshotFingerprint(snapshot)
                    : workflowSnapshotFingerprintV1(snapshot),
              },
            }),
      };
      const providerRequests: Array<Record<string, unknown>> = [];
      const job = createBoundaryJob(runId, snapshot, 'mock', providerJob);
      bullmqState.job = job;

      createRunWorker({
        connection: { host: '127.0.0.1', port: 6379 },
        providerName: 'mock',
        provider: {
          async execute(request) {
            providerRequests.push(request as unknown as Record<string, unknown>);
            return {
              result: { ...result, targetNodeId: snapshot.targetNodeId },
              output: {
                mediaType: 'text' as const,
                kind: 'text' as const,
                text: 'boundary output',
                mimeType: 'text/plain',
              },
            };
          },
        },
        stepDelayMs: 0,
        resultArchiver: async () => ({
          assetId: `asset-${fingerprintState}`,
          version: 1,
          mimeType: 'text/plain',
        }),
      });

      await expect(bullmqState.processor?.(job)).resolves.toMatchObject({ status: 'succeeded' });
      expect(providerRequests[0]?.providerJob).toMatchObject({
        platformJobId: `platform-${fingerprintState}`,
      });
    },
  );

  it.each([
    {
      name: 'a different provider',
      providerJob: (runId: string) => ({
        ...createProviderJobRecord(runId, 'newapi', 'running', 40),
        platformJobId: 'platform-wrong-provider',
      }),
    },
    {
      name: 'a different snapshot fingerprint',
      providerJob: (runId: string) => ({
        ...createProviderJobRecord(runId, 'mock', 'running', 40),
        platformJobId: 'platform-wrong-snapshot',
        payload: { snapshotFingerprint: 'f'.repeat(64) },
      }),
    },
    {
      name: 'a malformed snapshot fingerprint',
      providerJob: (runId: string) => ({
        ...createProviderJobRecord(runId, 'mock', 'running', 40),
        platformJobId: 'platform-malformed-fingerprint',
        payload: { snapshotFingerprint: 'not-a-sha256' },
      }),
    },
  ])(
    'does not reuse an initial platform task with $name',
    async ({ name, providerJob: createJob }) => {
      const runId = `run_reject_initial_${name.replaceAll(' ', '_')}`;
      const snapshot = createBoundarySnapshot();
      const providerRequests: Array<Record<string, unknown>> = [];
      const job = createBoundaryJob(runId, snapshot, 'mock', createJob(runId));
      bullmqState.job = job;

      createRunWorker({
        connection: { host: '127.0.0.1', port: 6379 },
        providerName: 'mock',
        provider: {
          async execute(request) {
            providerRequests.push(request as unknown as Record<string, unknown>);
            return {
              result: { ...result, targetNodeId: snapshot.targetNodeId },
              output: {
                mediaType: 'text' as const,
                kind: 'text' as const,
                text: 'boundary output',
                mimeType: 'text/plain',
              },
            };
          },
        },
        stepDelayMs: 0,
        resultArchiver: async () => ({
          assetId: 'asset-rejected-initial',
          version: 1,
          mimeType: 'text/plain',
        }),
      });

      await expect(bullmqState.processor?.(job)).resolves.toMatchObject({ status: 'succeeded' });
      expect(providerRequests[0]?.providerJob).not.toHaveProperty('platformJobId');
      expect(job.data.providerJob).not.toHaveProperty('platformJobId');
    },
  );

  it('persists a failed run when its immutable credential snapshot is unavailable', async () => {
    const runId = '123e4567-e89b-12d3-a456-426614174013';
    const credentialId = '123e4567-e89b-12d3-a456-426614174014';
    const job: NonNullable<typeof bullmqState.job> = {
      id: runId,
      data: {
        runId,
        snapshot: withTestExecutionBindings({
          projectId: runId,
          canvasRevision: 1,
          targetNodeId: 'node_text_credentials',
          modelAlias: 'text-model',
          credentialId,
          credentialVersion: 4,
          parameters: {},
          submittedAt: '2026-08-26T00:00:00.000Z',
          nodes: [
            {
              id: 'node_text_credentials',
              type: 'text' as const,
              position: { x: 0, y: 0 },
              data: {
                label: 'Text',
                mediaType: 'text' as const,
                mode: 'generate' as const,
              },
            },
          ],
          edges: [],
          inputs: [],
        }),
        attempt: 1,
        provider: 'newapi',
        providerJob: createProviderJobRecord(runId, 'newapi', 'queued', 0),
        cancelRequested: false,
      },
      async updateData(data) {
        this.data = data;
      },
      async updateProgress() {},
    };
    bullmqState.job = job;
    const provider = { execute: vi.fn(async () => ({ result })) };
    const getProviderCredentials = vi.fn(async () => undefined);
    const updateRun = vi.fn(async () => undefined);

    createRunWorker({
      connection: { host: '127.0.0.1', port: 6379 },
      providerName: 'newapi',
      provider,
      stepDelayMs: 0,
      persistence: {
        getProviderCredentials,
        async upsertProviderJob() {},
        updateRun,
      },
    });

    await expect(bullmqState.processor?.(job)).rejects.toThrow('credential snapshot');
    expect(getProviderCredentials).toHaveBeenCalledWith({
      credentialId,
      credentialVersion: 4,
    });
    expect(job.data.providerJob).toMatchObject({ status: 'failed' });
    expect(updateRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', error: expect.stringContaining('unavailable') }),
    );
    expect(provider.execute).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'missing credential snapshot resolver',
      snapshot: {},
      expectedError: 'persistent New API worker requires a credential snapshot resolver',
    },
  ])(
    'fails closed for $name before an injected provider or environment fallback',
    async ({ snapshot: credentialSnapshot, expectedError }) => {
      const runId = '123e4567-e89b-42d3-a456-426614174023';
      const provider = { execute: vi.fn(async () => ({ result })) };
      const getProviderCredentials = vi.fn(async () => ({
        baseUrl: 'https://newapi.example/v1',
        apiKey: 'synthetic-test-key',
      }));
      const job: NonNullable<typeof bullmqState.job> = {
        id: runId,
        data: {
          runId,
          snapshot: withTestExecutionBindings({
            projectId: 'project_credential_boundary',
            canvasRevision: 1,
            targetNodeId: 'node_credential_boundary',
            modelAlias: 'text-model',
            ...credentialSnapshot,
            parameters: {},
            submittedAt: '2026-08-27T00:00:00.000Z',
            nodes: [
              {
                id: 'node_credential_boundary',
                type: 'text' as const,
                position: { x: 0, y: 0 },
                data: {
                  label: 'Credential boundary',
                  mediaType: 'text' as const,
                  mode: 'generate' as const,
                },
              },
            ],
            edges: [],
            inputs: [],
          }),
          attempt: 1,
          provider: 'newapi',
          providerJob: createProviderJobRecord(runId, 'newapi'),
          cancelRequested: false,
        },
        async updateData(data) {
          this.data = data;
        },
        async updateProgress() {},
      };
      bullmqState.job = job;

      createRunWorker({
        connection: { host: '127.0.0.1', port: 6379 },
        providerName: 'newapi',
        provider,
        stepDelayMs: 0,
        persistence: {
          ...(expectedError.includes('resolver') ? {} : { getProviderCredentials }),
          async upsertProviderJob() {},
        },
      });

      await expect(bullmqState.processor?.(job)).rejects.toThrow(expectedError);
      expect(provider.execute).not.toHaveBeenCalled();
      if (expectedError.includes('resolver')) {
        expect(getProviderCredentials).not.toHaveBeenCalled();
      } else {
        expect(getProviderCredentials).not.toHaveBeenCalled();
      }
    },
  );

  it('fails closed before provider execution when the initial run snapshot cannot be persisted', async () => {
    const runId = '123e4567-e89b-42d3-a456-426614174015';
    const provider = { execute: vi.fn(async () => ({ result })) };
    const job: NonNullable<typeof bullmqState.job> = {
      id: runId,
      data: {
        runId,
        snapshot: {
          projectId: runId,
          canvasRevision: 1,
          targetNodeId: 'node_initial_persistence',
          modelAlias: 'text-model',
          parameters: {},
          submittedAt: '2026-08-26T00:00:00.000Z',
          nodes: [
            {
              id: 'node_initial_persistence',
              type: 'text' as const,
              position: { x: 0, y: 0 },
              data: {
                label: 'Text',
                mediaType: 'text' as const,
                mode: 'generate' as const,
              },
            },
          ],
          edges: [],
          inputs: [],
        },
        attempt: 1,
        provider: 'newapi',
        providerJob: createProviderJobRecord(runId, 'newapi'),
        cancelRequested: false,
      },
      async updateData(data) {
        this.data = data;
      },
      async updateProgress() {},
    };
    bullmqState.job = job;
    const ensureRun = vi.fn(async () => {
      throw new Error('initial run snapshot unavailable');
    });

    createRunWorker({
      connection: { host: '127.0.0.1', port: 6379 },
      providerName: 'newapi',
      provider,
      stepDelayMs: 0,
      persistence: {
        ensureRun,
        async upsertProviderJob() {},
      },
    });

    await expect(bullmqState.processor?.(job)).rejects.toThrow('initial run snapshot unavailable');
    expect(ensureRun).toHaveBeenCalledOnce();
    expect(provider.execute).not.toHaveBeenCalled();
  });

  it('fails closed when durable run ID resolution fails before provider execution', async () => {
    const runId = 'run_initial_resolver_failure';
    const provider = { execute: vi.fn(async () => ({ result })) };
    const persistenceError = new Error('run ID resolver unavailable');
    const onPersistenceError = vi.fn();
    const ensureRun = vi.fn(async () => undefined);
    const job: NonNullable<typeof bullmqState.job> = {
      id: runId,
      data: {
        runId,
        snapshot: {
          projectId: 'project_initial_resolver_failure',
          canvasRevision: 1,
          targetNodeId: 'node_initial_resolver_failure',
          modelAlias: 'text-model',
          parameters: {},
          submittedAt: '2026-08-26T00:00:00.000Z',
          nodes: [
            {
              id: 'node_initial_resolver_failure',
              type: 'text' as const,
              position: { x: 0, y: 0 },
              data: {
                label: 'Text',
                mediaType: 'text' as const,
                mode: 'generate' as const,
              },
            },
          ],
          edges: [],
          inputs: [],
        },
        attempt: 1,
        provider: 'newapi',
        providerJob: createProviderJobRecord(runId, 'newapi'),
        cancelRequested: false,
      },
      async updateData(data) {
        this.data = data;
      },
      async updateProgress() {},
    };
    bullmqState.job = job;

    createRunWorker({
      connection: { host: '127.0.0.1', port: 6379 },
      providerName: 'newapi',
      provider,
      resolveDatabaseRunId: async () => {
        throw persistenceError;
      },
      onPersistenceError,
      stepDelayMs: 0,
      persistence: {
        ensureRun,
        async upsertProviderJob() {},
      },
    });

    await expect(bullmqState.processor?.(job)).rejects.toThrow(
      'durable run persistence requires a resolvable database run id',
    );
    expect(onPersistenceError).toHaveBeenCalledWith(persistenceError);
    expect(ensureRun).not.toHaveBeenCalled();
    expect(provider.execute).not.toHaveBeenCalled();
  });
});

describe('worker run result envelope normalization', () => {
  it('只把 providerJob 的 null 可选字段收敛为缺失键，信封合同随之通过', () => {
    // BullMQ 的 JSON 往返会原样保留 null，而静态类型不会写上 null —— 这里模拟
    // 读取端真正拿到的队列返回值。
    const envelope = JSON.parse(
      JSON.stringify({
        status: 'succeeded',
        progress: 100,
        providerJob: {
          id: 'provider_job_1',
          provider: 'newapi',
          platformJobId: null,
          payload: { nested: null, keep: 1 },
          status: 'succeeded',
          progress: 100,
          createdAt: '2026-09-17T10:00:00.000Z',
          updatedAt: '2026-09-17T10:00:01.000Z',
        },
        result: {
          provider: 'mock',
          summary: 'done',
          targetNodeId: 'node_text',
          mediaType: 'text',
          inputCount: 0,
        },
      }),
    ) as RunJobResult;

    // 未归一化时 `.optional()` 拒绝 `null`，这正是读取端把成功运行误判为失败的原因。
    expect(runJobResultSchema.safeParse(envelope).success).toBe(false);
    const normalized = normalizeRunResultEnvelope(envelope);
    expect(runJobResultSchema.safeParse(normalized).success).toBe(true);
    expect(normalized.providerJob).not.toHaveProperty('platformJobId');
    // payload 是业务数据：整个 payload 不是 null 时，它内部的 null 必须原样保留。
    expect(normalized.providerJob?.payload).toEqual({ nested: null, keep: 1 });
  });

  it('不删除结果正文里合法的业务 null', () => {
    const envelope = JSON.parse(
      JSON.stringify({
        status: 'succeeded',
        progress: 100,
        result: {
          provider: 'mock',
          summary: 'done',
          targetNodeId: 'node_image',
          mediaType: 'image',
          inputCount: 1,
          promptMentions: [
            {
              mentionId: 'mention_1',
              assetId: 'asset_1',
              assetVersion: 1,
              mediaType: 'image',
              label: '参考图',
              blockOrder: 0,
              binding: { futureRole: null },
            },
          ],
        },
      }),
    ) as RunJobResult;

    const normalized = normalizeRunResultEnvelope(envelope);

    expect(runJobResultSchema.safeParse(normalized).success).toBe(true);
    expect(normalized.result?.promptMentions?.[0]?.binding).toEqual({ futureRole: null });
  });
});
