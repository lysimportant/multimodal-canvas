import { createServer } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { RunInputSnapshot, RunSnapshot } from '@multimodal-canvas/domain';
import {
  NewApiProviderError,
  NewApiVideoProvider,
  resolveProviderMentions,
  type NewApiVideoContract,
  type ProviderJobUpdate,
  type ResolvedMention,
} from './index.js';

/** 官方通用视频的最小冻结输入，仅使用合成模型与媒体，不访问供应商。 */
function videoSnapshot(parameters: Record<string, unknown> = { duration: 5 }): RunSnapshot {
  return {
    projectId: 'contract-test',
    canvasRevision: 1,
    targetNodeId: 'video',
    modelAlias: 'synthetic-video-model',
    submittedAt: '2026-09-05T00:00:00.000Z',
    parameters,
    nodes: [
      {
        id: 'video',
        type: 'video',
        position: { x: 0, y: 0 },
        data: { label: '视频测试', mediaType: 'video', mode: 'generate', prompt: 'A camera move' },
      },
    ],
    edges: [],
    inputs: [],
  };
}

/** 构造官方 JSON 响应，可注入关联请求头用于脱敏回归。 */
function jsonResponse(
  payload: Record<string, unknown>,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(payload), {
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** 默认显式选择统一合同，所有公网形式地址均由注入式 fetch 截获。 */
function providerFor(
  fetchImpl: typeof fetch,
  videoContract: NewApiVideoContract = 'newapi-unified-v1',
): NewApiVideoProvider {
  return new NewApiVideoProvider({
    baseUrl: 'https://newapi.example/v1',
    apiKey: 'synthetic-key',
    videoContract,
    fetchImpl,
    pollIntervalMs: 0,
    maxPollAttempts: 2,
    timeoutMs: 100,
  });
}

/** 使用外部媒体 URL 验证 Provider 不擅自下载，归档属于 Worker 的边界。 */
const completed = {
  task_id: 'task-1',
  status: 'completed',
  url: 'https://cdn.example/output',
  format: 'webm',
  metadata: { duration: 5, width: 640, height: 480, fps: 24, seed: 42 },
};

describe('New API 视频上游进度', () => {
  it.each(['newapi-unified-v1', 'newapi-video-v1', 'legacy-v1'] as const)(
    '%s 保留创建和各次查询的真实进度',
    async (videoContract) => {
      const identity =
        videoContract === 'newapi-unified-v1' ? { task_id: 'task-1' } : { id: 'task-1' };
      const replies = [
        { status: 'queued', progress: 0 },
        { status: 'in_progress', progress: 1 },
        { status: 'in_progress', progress: 0.35 },
        { status: 'in_progress', progress: 95 },
        { status: 'in_progress', progress: '98%' },
        { status: 'in_progress', progress: 100 },
        { status: 'in_progress' },
        { status: 'in_progress', progress: '' },
        { status: 'in_progress', progress: -1 },
        { status: 'in_progress', progress: 101 },
        { status: 'in_progress', progress: 'busy' },
        { status: 'completed', url: completed.url },
      ];
      const fetchImpl = vi.fn<typeof fetch>();
      for (const reply of replies)
        fetchImpl.mockResolvedValueOnce(jsonResponse({ ...identity, ...reply }));
      const provider = new NewApiVideoProvider({
        baseUrl: 'https://newapi.example/v1',
        apiKey: 'synthetic-key',
        videoContract,
        fetchImpl,
        pollIntervalMs: 0,
        maxPollAttempts: replies.length - 1,
      });
      const onProviderJob = vi.fn<(update: ProviderJobUpdate) => void>();
      const reportProgress = vi.fn();
      const result = await provider.execute({
        snapshot: videoSnapshot(),
        onProviderJob,
        reportProgress,
      });

      expect(onProviderJob.mock.calls.slice(1).map(([job]) => job.payload?.videoProgress)).toEqual([
        { stage: 'queued', percent: 0 },
        { stage: 'running', percent: 1 },
        { stage: 'running', percent: 35 },
        { stage: 'running', percent: 95 },
        { stage: 'running', percent: 98 },
        { stage: 'running', percent: 100 },
        { stage: 'running' },
        { stage: 'running' },
        { stage: 'running' },
        { stage: 'running' },
        { stage: 'running' },
        { stage: 'completed' },
      ]);
      expect(reportProgress.mock.calls).toEqual([[0], [1], [35], [95], [98], [100], [100]]);
      expect(result.providerJob?.payload?.videoProgress).toEqual({ stage: 'completed' });
    },
  );

  it.each(['newapi-video-v1', 'legacy-v1'] as const)(
    '%s 查询缺少状态时只重查原任务，保留错误码和任务 ID',
    async (contract) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ id: 'task-1' }))
        .mockImplementation(async () => jsonResponse({ id: 'task-1', progress: 98 }));
      const onProviderJob = vi.fn<(update: ProviderJobUpdate) => void>();
      const reportProgress = vi.fn();

      await expect(
        providerFor(fetchImpl, contract).execute({
          snapshot: videoSnapshot(),
          onProviderJob,
          reportProgress,
        }),
      ).rejects.toMatchObject({
        code: 'VIDEO_STATUS_MISSING',
        platformJobId: 'task-1',
        retryable: true,
      });
      expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'GET']);
      expect(fetchImpl.mock.calls.slice(1).map(([url]) => String(url))).toEqual([
        'https://newapi.example/v1/videos/task-1',
        'https://newapi.example/v1/videos/task-1',
      ]);
      expect(onProviderJob.mock.calls.map(([job]) => job.payload?.videoProgress)).toEqual([
        undefined,
        { stage: 'submitted' },
      ]);
      expect(reportProgress).not.toHaveBeenCalled();
    },
  );
});

describe('New API 视频结果只读恢复', () => {
  describe.each([
    ['newapi-unified-v1', 'legacy-v1', '/video/generations/task-1'],
    ['newapi-video-v1', 'newapi-unified-v1', '/videos/task-1'],
    ['legacy-v1', 'newapi-video-v1', '/videos/task-1'],
  ] as const)('冻结合同 %s', (contract, configuredContract, statusPath) => {
    it.each(['url', 'content'] as const)(
      '仅 GET 刷新 %s，不采用当前合同或重新创建',
      async (output) => {
        const contentUrl = 'https://newapi.example/v1/videos/task-1/content';
        const remoteUrl = 'https://cdn.example/refreshed.mp4';
        const url = output === 'content' ? contentUrl : remoteUrl;
        const fetchImpl = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            jsonResponse(
              contract === 'newapi-unified-v1'
                ? { ...completed, url, format: 'mp4' }
                : { id: 'task-1', status: 'completed', video: { url } },
            ),
          )
          .mockResolvedValueOnce(
            new Response(Buffer.from([0, 1, 2, 3]), {
              headers: { 'content-type': 'video/mp4' },
            }),
          );
        const onProviderJob = vi.fn();
        const onRequestPrompt = vi.fn();
        const reportProgress = vi.fn();
        const providerJob: ProviderJobUpdate = {
          provider: 'newapi',
          platformJobId: 'task-1',
          status: 'succeeded',
          progress: 100,
          payload: { contract, phase: 'completed', requestId: 'original-create-request' },
        };
        const result = await providerFor(fetchImpl, configuredContract).execute({
          // 已受理任务不应重新校验当前创建参数，也不应重复记录生成提示词。
          snapshot: videoSnapshot({ unconfirmedCreationParameter: true }),
          resumeOnly: true,
          providerJob,
          onProviderJob,
          onRequestPrompt,
          reportProgress,
        });
        expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
          ['https://newapi.example/v1' + statusPath, 'GET'],
          ...(output === 'content' ? [[contentUrl, 'GET']] : []),
        ]);
        for (const [, init] of fetchImpl.mock.calls) {
          expect(init?.body).toBeUndefined();
          expect(init?.headers).toMatchObject({ authorization: 'Bearer synthetic-key' });
        }
        expect(result.providerJob).toMatchObject(providerJob);
        expect(result.output).toEqual(
          output === 'content'
            ? {
                mediaType: 'video',
                kind: 'base64',
                base64: 'AAECAw==',
                mimeType: 'video/mp4',
                format: 'mp4',
              }
            : {
                mediaType: 'video',
                kind: 'url',
                url: remoteUrl,
                mimeType: 'video/mp4',
                format: 'mp4',
              },
        );
        expect(onRequestPrompt).not.toHaveBeenCalled();
        expect(onProviderJob.mock.calls.map(([job]) => job.payload.phase)).toEqual([
          'resumed',
          'completed',
        ]);
        expect(reportProgress).toHaveBeenLastCalledWith(100);
      },
    );

    it.each(['missing', 'different'] as const)(
      '只读查询任务 ID 为 %s 时保持合同校验边界',
      async (identity) => {
        const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
          jsonResponse({
            status: 'completed',
            url: 'https://cdn.example/refreshed.mp4',
            ...(identity === 'different'
              ? { [contract === 'newapi-unified-v1' ? 'task_id' : 'id']: 'different-task' }
              : {}),
          }),
        );
        const execution = providerFor(fetchImpl, configuredContract).execute({
          snapshot: videoSnapshot(),
          resumeOnly: true,
          providerJob: { provider: 'newapi', platformJobId: 'task-1', payload: { contract } },
        });
        if (identity === 'different' || contract === 'newapi-unified-v1') {
          await expect(execution).rejects.toMatchObject({
            code: 'VIDEO_TASK_ID_MISMATCH',
            retryable: false,
            platformJobId: 'task-1',
            providerPayload: { contract },
          });
        } else {
          await expect(execution).resolves.toMatchObject({
            providerJob: { provider: 'newapi', platformJobId: 'task-1', status: 'succeeded' },
            output: { kind: 'url', url: 'https://cdn.example/refreshed.mp4' },
          });
        }
        expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
          'https://newapi.example/v1' + statusPath,
          expect.objectContaining({ method: 'GET' }),
        );
      },
    );

    it.each(['before', 'poll', 'content'] as const)(
      '取消阶段 %s 不创建或远程取消任务',
      async (phase) => {
        const controller = new AbortController();
        const cancelled = vi.fn();
        const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => {
          if (phase === 'content' && !String(url).endsWith('/content')) {
            return jsonResponse(
              contract === 'newapi-unified-v1'
                ? { ...completed, url: 'https://newapi.example/v1/videos/task-1/content' }
                : { id: 'task-1', status: 'completed' },
            );
          }
          return new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                controller.abort();
              },
              cancel: cancelled,
            }),
            { headers: { 'content-type': phase === 'content' ? 'video/mp4' : 'application/json' } },
          );
        });
        const onProviderJob = vi.fn();
        const onRequestPrompt = vi.fn();
        const reportProgress = vi.fn();
        if (phase === 'before') controller.abort();
        await expect(
          providerFor(fetchImpl, configuredContract).execute({
            snapshot: videoSnapshot(),
            resumeOnly: true,
            providerJob: { provider: 'newapi', platformJobId: 'task-1', payload: { contract } },
            signal: controller.signal,
            onProviderJob,
            onRequestPrompt,
            reportProgress,
          }),
        ).rejects.toMatchObject({ code: 'ABORTED', retryable: false, platformJobId: 'task-1' });
        expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(
          phase === 'before' ? [] : phase === 'poll' ? ['GET'] : ['GET', 'GET'],
        );
        expect(onRequestPrompt).not.toHaveBeenCalled();
        if (phase === 'before') {
          expect(onProviderJob).not.toHaveBeenCalled();
          expect(reportProgress).not.toHaveBeenCalled();
        } else {
          expect(cancelled).toHaveBeenCalledTimes(1);
        }
      },
    );

    it.each([401, 403, 404, 410])(
      '查询返回 %s 时直接失败，不回退创建或切换合同',
      async (status) => {
        const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
          new Response(JSON.stringify({ error: { message: 'expired task' } }), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
        );
        await expect(
          providerFor(fetchImpl, configuredContract).execute({
            snapshot: videoSnapshot(),
            resumeOnly: true,
            providerJob: { provider: 'newapi', platformJobId: 'task-1', payload: { contract } },
            onProviderJob: vi.fn(),
          }),
        ).rejects.toMatchObject({ status, retryable: false, platformJobId: 'task-1' });
        expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
          'https://newapi.example/v1' + statusPath,
          expect.objectContaining({ method: 'GET' }),
        );
      },
    );
  });

  describe.each(['top', 'data', 'video'] as const)('legacy 只读恢复的 %s 身份', (level) => {
    it.each(['id', 'task_id', 'request_id'] as const)(
      '拒绝 %s 明确不同的任务，只 GET 一次且不下载内容',
      async (field) => {
        const identity = { [field]: 'different-task' };
        const fetchImpl = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            jsonResponse({
              status: 'completed',
              url: 'https://newapi.example/v1/videos/different-task/content',
              ...(level === 'top' ? identity : { [level]: identity }),
            }),
          )
          .mockResolvedValueOnce(
            new Response(Buffer.from([0, 1, 2, 3]), {
              headers: { 'content-type': 'video/mp4' },
            }),
          );
        const onProviderJob = vi.fn();
        const onRequestPrompt = vi.fn();
        const error = await providerFor(fetchImpl)
          .execute({
            snapshot: videoSnapshot(),
            resumeOnly: true,
            providerJob: {
              provider: 'newapi',
              platformJobId: 'frozen-task',
              payload: { contract: 'legacy-v1' },
            },
            onProviderJob,
            onRequestPrompt,
          })
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(NewApiProviderError);
        expect(error).toMatchObject({
          code: 'VIDEO_TASK_ID_MISMATCH',
          retryable: false,
          platformJobId: 'frozen-task',
          providerPayload: { contract: 'legacy-v1', phase: 'polling' },
        });
        expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
          'https://newapi.example/v1/videos/frozen-task',
          expect.objectContaining({ method: 'GET' }),
        );
        expect(onProviderJob).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            platformJobId: 'frozen-task',
            payload: expect.objectContaining({ contract: 'legacy-v1', phase: 'resumed' }),
          }),
        );
        expect(onRequestPrompt).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    undefined,
    { provider: 'newapi' },
    { provider: 'newapi', platformJobId: '' },
    { provider: 'newapi', platformJobId: ' \t\n ' },
    { provider: 'mock', platformJobId: 'task-1' },
  ] satisfies (ProviderJobUpdate | undefined)[])(
    '缺失或不匹配的平台身份 %# 在请求和回调前拒绝',
    async (job) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const onProviderJob = vi.fn();
      const onRequestPrompt = vi.fn();
      const reportProgress = vi.fn();
      const error = await providerFor(fetchImpl)
        .execute({
          snapshot: videoSnapshot(),
          resumeOnly: true,
          providerJob: job ? { ...job, payload: { contract: 'newapi-unified-v1' } } : undefined,
          onProviderJob,
          onRequestPrompt,
          reportProgress,
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(NewApiProviderError);
      expect(error).toMatchObject({
        code: job?.provider === 'mock' ? 'VIDEO_PROVIDER_MISMATCH' : 'VIDEO_RESUME_JOB_REQUIRED',
        retryable: false,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(onProviderJob).not.toHaveBeenCalled();
      expect(onRequestPrompt).not.toHaveBeenCalled();
      expect(reportProgress).not.toHaveBeenCalled();
    },
  );

  it.each([
    undefined,
    {},
    { contract: undefined },
    { contract: null },
    { contract: '' },
    { contract: 'newapi-unified-v1 ' },
    { contract: 'unknown' },
    { contract: ['newapi-unified-v1'] },
    { contract: { toString: (): string => 'newapi-unified-v1' } },
    { contract: 'Bearer synthetic-key https://private.example/result?token=payload-secret' },
  ])('缺失或未知冻结合同 %# 不从当前配置推定，错误不回显凭据', async (payload) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const onProviderJob = vi.fn();
    const onRequestPrompt = vi.fn();
    const reportProgress = vi.fn();
    const error = await providerFor(fetchImpl)
      .execute({
        snapshot: videoSnapshot(),
        resumeOnly: true,
        providerJob: {
          provider: 'newapi',
          platformJobId: 'synthetic-key https://private.example/result?token=identity-secret',
          payload,
        },
        onProviderJob,
        onRequestPrompt,
        reportProgress,
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NewApiProviderError);
    expect(error).toMatchObject({ code: 'VIDEO_CONTRACT_UNSUPPORTED', retryable: false });
    const diagnostic = JSON.stringify(error);
    for (const secret of ['synthetic-key', 'identity-secret', 'payload-secret']) {
      expect(diagnostic).not.toContain(secret);
      expect(String(error)).not.toContain(secret);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onProviderJob).not.toHaveBeenCalled();
    expect(onRequestPrompt).not.toHaveBeenCalled();
    expect(reportProgress).not.toHaveBeenCalled();
  });
});

describe('New API 官方统一视频合同', () => {
  it('POST 前等待合同持久化，按官方路径提交和查询，不采用 completion ID', async () => {
    let releasePersistence: () => void = () => undefined;
    const persisted = new Promise<void>((resolve) => {
      releasePersistence = resolve;
    });
    const onProviderJob = vi.fn().mockImplementationOnce(() => persisted);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            task_id: 'task-1',
            id: 'completion-not-task',
            request_id: 'request-not-task',
            status: 'queued',
            usage: { total_tokens: 9 },
          },
          { 'x-request-id': 'create-request', 'x-oneapi-request-id': 'gateway-create' },
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ task_id: 'task-1', status: 'in_progress' }))
      .mockResolvedValueOnce(
        jsonResponse(
          {
            ...completed,
            metadata: {
              ...completed.metadata,
              key: 'synthetic-key',
              url: 'https://private.example?token=secret',
            },
          },
          { 'x-request-id': 'poll-request', 'x-oneapi-request-id': 'gateway-poll' },
        ),
      );
    const snapshot = videoSnapshot({
      prompt: '参数提示词',
      duration: 5.5,
      width: 640,
      height: 480,
      fps: 24,
      seed: 42,
      n: 1,
      response_format: 'url',
      user: 'synthetic-user',
      inferenceStrength: 'medium',
    });
    snapshot.inputs.push({
      nodeId: 'frame',
      role: 'firstFrame',
      sortOrder: 0,
      snapshot: {
        id: 'frame',
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: '首帧',
          mediaType: 'image',
          mode: 'source',
          contentUrl: 'https://assets.example/frame.png',
        },
      },
    });
    const execution = providerFor(fetchImpl).execute({ snapshot, onProviderJob });
    expect(onProviderJob).toHaveBeenCalledExactlyOnceWith({
      provider: 'newapi',
      status: 'queued',
      progress: 0,
      payload: {
        contract: 'newapi-unified-v1',
        phase: 'submitting',
        modelAlias: 'synthetic-video-model',
      },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    releasePersistence();
    const result = await execution;
    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ['https://newapi.example/v1/video/generations', 'POST'],
      ['https://newapi.example/v1/video/generations/task-1', 'GET'],
      ['https://newapi.example/v1/video/generations/task-1', 'GET'],
    ]);
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'synthetic-video-model',
      prompt: '参数提示词',
      duration: 5.5,
      width: 640,
      height: 480,
      fps: 24,
      seed: 42,
      n: 1,
      response_format: 'url',
      user: 'synthetic-user',
      image: 'https://assets.example/frame.png',
    });
    expect(init?.headers).toMatchObject({
      'content-type': 'application/json',
      'idempotency-key': expect.any(String),
    });
    expect(result.providerJob).toMatchObject({
      platformJobId: 'task-1',
      status: 'succeeded',
      payload: {
        contract: 'newapi-unified-v1',
        phase: 'completed',
        requestId: 'create-request',
        newApiRequestId: 'gateway-create',
        pollRequestId: 'poll-request',
        pollNewApiRequestId: 'gateway-poll',
        mediaMetadata: completed.metadata,
      },
    });
    expect(result.output).toEqual({
      mediaType: 'video',
      kind: 'url',
      url: completed.url,
      mimeType: 'video/webm',
      format: 'webm',
    });
    expect(result.usage).toEqual({ metadata: { total_tokens: 9 } });
    expect(JSON.stringify(result.providerJob)).not.toMatch(
      /synthetic-key|private\.example|completion-not-task/,
    );
  });

  it.each(['missing', 'failed', 'cancelled'] as const)(
    '创建前持久化边界 %s 零请求',
    async (boundary) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const controller = new AbortController();
      const onProviderJob =
        boundary === 'missing'
          ? undefined
          : vi.fn(() => {
              if (boundary === 'failed') throw new Error('private database message');
              controller.abort();
            });
      await expect(
        providerFor(fetchImpl).execute({
          snapshot: videoSnapshot(),
          onProviderJob,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({
        code:
          boundary === 'missing'
            ? 'VIDEO_CONTRACT_PERSISTENCE_REQUIRED'
            : boundary === 'failed'
              ? 'VIDEO_CONTRACT_PERSISTENCE_FAILED'
              : 'ABORTED',
        retryable: false,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['newapi-unified-v1', 'newapi-video-v1', '/videos/task-1'],
    ['newapi-unified-v1', undefined, '/videos/task-1'],
    ['newapi-unified-v1', 'legacy-v1', '/videos/task-1'],
    ['legacy-v1', 'newapi-unified-v1', '/video/generations/task-1'],
  ] as const)('构造合同 %s 恢复冻结合同 %s 时只查询正确路径', async (selected, frozen, path) => {
    const unified = frozen === 'newapi-unified-v1';
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse(
          unified
            ? completed
            : { status: 'done', video: { url: 'https://cdn.example/legacy.mp4' } },
        ),
      );
    const result = await providerFor(fetchImpl, selected).execute({
      snapshot: videoSnapshot(unified ? { duration: 5 } : { resolution: '480p', seconds: '5' }),
      providerJob: {
        provider: 'newapi',
        platformJobId: 'task-1',
        payload: { ...(frozen ? { contract: frozen } : {}), phase: 'submitted' },
      },
    });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      `https://newapi.example/v1${path}`,
      expect.objectContaining({ method: 'GET' }),
    );
    expect(result.providerJob?.payload?.contract).toBe(frozen ?? 'legacy-v1');
  });

  it.each([
    { contract: 'sora-v1' },
    { contract: 'unknown', phase: 'submitted' },
    { contract: null },
    { contract: 'newapi-unified-v1', phase: 'submitting' },
    { contract: 'legacy-v1', phase: 'submitting' },
  ])('无 ID 的冻结记录 %# 不重复创建或猜测合同', async (payload) => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      providerFor(fetchImpl).execute({
        snapshot: videoSnapshot(),
        onProviderJob: vi.fn(),
        providerJob: { provider: 'newapi', payload },
      }),
    ).rejects.toMatchObject({
      code:
        payload.phase === 'submitting' ? 'VIDEO_SUBMISSION_UNKNOWN' : 'VIDEO_CONTRACT_UNSUPPORTED',
      retryable: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('未知冻结合同保留旧平台 ID 并禁止查询', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      providerFor(fetchImpl).execute({
        snapshot: videoSnapshot(),
        providerJob: {
          provider: 'newapi',
          platformJobId: 'task-1',
          payload: { contract: 'unknown' },
        },
      }),
    ).rejects.toMatchObject({ code: 'VIDEO_CONTRACT_UNSUPPORTED', platformJobId: 'task-1' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { duration: 0 },
    { duration: Infinity },
    { duration: '5' },
    { width: 0 },
    { height: 1.5 },
    { fps: -1 },
    { seed: Number.MAX_SAFE_INTEGER + 1 },
    { user: 12 },
    { prompt: ' ' },
  ])('通用参数由上游判断，Provider 不在本地隐式转换或拒绝 %#', async (parameters) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ task_id: 'task-1', status: 'queued' }))
      .mockResolvedValueOnce(jsonResponse(completed));
    const onProviderJob = vi.fn();
    await providerFor(fetchImpl).execute({
      snapshot: videoSnapshot(parameters),
      onProviderJob,
    });

    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    const serializedParameters = JSON.parse(JSON.stringify(parameters)) as Record<string, unknown>;
    delete serializedParameters.prompt;
    expect(body).toMatchObject(serializedParameters);
    expect(body.prompt).toBe('A camera move');
    expect(onProviderJob).toHaveBeenCalled();
  });

  it.each([
    { id: 'completion-id' },
    { request_id: 'request-id' },
    { task_id: 123 },
    { data: { task_id: 'nested-id' } },
  ])('创建响应 %# 不能代替官方 task_id', async (payload) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse({ status: 'queued', ...payload }, { 'x-request-id': 'correlation-only' }),
      );
    await expect(
      providerFor(fetchImpl).execute({ snapshot: videoSnapshot(), onProviderJob: vi.fn() }),
    ).rejects.toMatchObject({
      code: 'VIDEO_REQUEST_ID_MISSING',
      requestId: 'correlation-only',
      retryable: false,
      providerPayload: { contract: 'newapi-unified-v1', phase: 'submitting' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ ...completed, task_id: 'different' }, 'VIDEO_TASK_ID_MISMATCH'],
    [{ ...completed, task_id: undefined }, 'VIDEO_TASK_ID_MISMATCH'],
    [{ ...completed, status: 'done' }, 'VIDEO_STATUS_UNKNOWN'],
    [{ ...completed, status: undefined, progress: 98 }, 'VIDEO_STATUS_UNKNOWN'],
    [{ ...completed, url: undefined }, 'VIDEO_OUTPUT_URL_INVALID'],
    [{ ...completed, url: '/v1/videos/task-1/content' }, 'VIDEO_OUTPUT_URL_INVALID'],
    [{ ...completed, url: 'data:video/mp4;base64,AA==' }, 'VIDEO_OUTPUT_URL_INVALID'],
    [{ ...completed, format: 'gif' }, 'VIDEO_OUTPUT_FORMAT_UNSUPPORTED'],
    [{ ...completed, format: 123 }, 'VIDEO_OUTPUT_FORMAT_UNSUPPORTED'],
    [
      { task_id: 'task-1', status: 'failed', error: { message: 'synthetic-key rejected' } },
      'VIDEO_GENERATION_FAILED',
    ],
  ] as const)('异常查询 %# 保留任务与冻结合同，不回退其他协议', async (payload, code) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(payload));
    const error = await providerFor(fetchImpl)
      .execute({
        snapshot: videoSnapshot(),
        providerJob: {
          provider: 'newapi',
          platformJobId: 'task-1',
          payload: { contract: 'newapi-unified-v1' },
        },
      })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code,
      platformJobId: 'task-1',
      retryable: false,
      providerPayload: { contract: 'newapi-unified-v1' },
    });
    expect(String(error)).not.toContain('synthetic-key');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(['cancelled', 'done', 123])(
    '创建返回未知状态 %s 仍保留已读到的 task_id，禁止自动重试',
    async (status) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse({ task_id: 'task-1', status }));
      await expect(
        providerFor(fetchImpl).execute({ snapshot: videoSnapshot(), onProviderJob: vi.fn() }),
      ).rejects.toMatchObject({
        code: 'VIDEO_STATUS_UNKNOWN',
        platformJobId: 'task-1',
        retryable: false,
        providerPayload: { contract: 'newapi-unified-v1', phase: 'submitted' },
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it('创建响应只返回 task_id 时保留 submitted 阶段并查询同一任务', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ task_id: 'task-1' }))
      .mockResolvedValueOnce(jsonResponse(completed));
    const onProviderJob = vi.fn<(update: ProviderJobUpdate) => void>();
    const reportProgress = vi.fn();
    await providerFor(fetchImpl).execute({
      snapshot: videoSnapshot(),
      onProviderJob,
      reportProgress,
    });

    expect(onProviderJob.mock.calls[1]?.[0].payload?.videoProgress).toEqual({ stage: 'submitted' });
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
    expect(reportProgress).toHaveBeenCalledExactlyOnceWith(100);
  });

  it('创建立即失败保留 task_id，错误与关联信息脱敏', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        task_id: 'task-1',
        status: 'failed',
        error: { message: 'synthetic-key denied' },
      }),
    );
    await expect(
      providerFor(fetchImpl).execute({ snapshot: videoSnapshot(), onProviderJob: vi.fn() }),
    ).rejects.toMatchObject({
      code: 'VIDEO_GENERATION_FAILED',
      platformJobId: 'task-1',
      providerPayload: { contract: 'newapi-unified-v1', phase: 'failed' },
      message: '[REDACTED] denied',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('恢复查询有新关联头=%s 时保留创建身份', async (hasHeaders) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        jsonResponse(
          completed,
          hasHeaders
            ? { 'x-request-id': 'poll-current', 'x-oneapi-request-id': 'gateway-poll-current' }
            : undefined,
        ),
      );
    const result = await providerFor(fetchImpl).execute({
      snapshot: videoSnapshot(),
      providerJob: {
        provider: 'newapi',
        platformJobId: 'task-1',
        payload: {
          contract: 'newapi-unified-v1',
          requestId: 'old-request synthetic-key',
          newApiRequestId: 'gateway-original',
          pollRequestId: 'poll-previous',
          pollNewApiRequestId: 'gateway-poll-previous',
        },
      },
    });
    expect(result.providerJob?.payload).toMatchObject({
      requestId: 'old-request [REDACTED]',
      newApiRequestId: 'gateway-original',
      pollRequestId: hasHeaders ? 'poll-current' : 'poll-previous',
      pollNewApiRequestId: hasHeaders ? 'gateway-poll-current' : 'gateway-poll-previous',
    });
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
  });

  it.each([false, true])(
    '查询失败时创建身份已保存=%s，查询头不冒充创建身份',
    async (hasCreationId) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: 'invalid_request_error', message: 'query unavailable' },
            newApiRequestId: 'forged-body-id',
          }),
          {
            status: 404,
            headers: {
              'content-type': 'application/json',
              'x-request-id': 'query-error-id',
              'x-oneapi-request-id': 'gateway-query-error',
            },
          },
        ),
      );
      const error = await providerFor(fetchImpl)
        .execute({
          snapshot: videoSnapshot(),
          providerJob: {
            provider: 'newapi',
            platformJobId: 'task-1',
            payload: {
              contract: 'newapi-unified-v1',
              ...(hasCreationId
                ? { requestId: 'original-request', newApiRequestId: 'gateway-original' }
                : {}),
            },
          },
        })
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        platformJobId: 'task-1',
        newApiRequestId: hasCreationId ? 'gateway-original' : undefined,
        requestId: hasCreationId ? 'original-request' : undefined,
        pollRequestId: 'query-error-id',
        pollNewApiRequestId: 'gateway-query-error',
        providerPayload: {
          contract: 'newapi-unified-v1',
          pollRequestId: 'query-error-id',
          pollNewApiRequestId: 'gateway-query-error',
          ...(hasCreationId ? { newApiRequestId: 'gateway-original' } : {}),
        },
      });
      expect(JSON.stringify(error)).not.toContain('forged-body-id');
      expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
    },
  );

  it.each([400, 503, 200])('创建异常状态=%s 保留网关ID且不重复POST', async (status) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify(
          status === 200
            ? { status: 'queued' }
            : { error: { code: 'synthetic-error', message: 'rejected' } },
        ),
        {
          status,
          headers: {
            'content-type': 'application/json',
            'x-oneapi-request-id': 'gateway-create-error',
          },
        },
      ),
    );
    const error = await providerFor(fetchImpl)
      .execute({ snapshot: videoSnapshot(), onProviderJob: vi.fn() })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      newApiRequestId: 'gateway-create-error',
      providerPayload: { newApiRequestId: 'gateway-create-error' },
    });
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['POST']);
  });

  it('网络创建结果未知时仅一次 POST，冻结记录阻止下一次执行重放', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error('lost response'));
    let frozenJob: ProviderJobUpdate | undefined;
    const onProviderJob = (job: ProviderJobUpdate) => {
      frozenJob = job;
    };
    const provider = providerFor(fetchImpl);
    await expect(
      provider.execute({ snapshot: videoSnapshot(), onProviderJob }),
    ).rejects.toMatchObject({ code: 'VIDEO_SUBMISSION_UNKNOWN', retryable: false });
    await expect(
      provider.execute({ snapshot: videoSnapshot(), onProviderJob, providerJob: frozenJob }),
    ).rejects.toMatchObject({ code: 'VIDEO_SUBMISSION_UNKNOWN', retryable: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('查询响应体取消保留已知身份与合同，关闭读取流', async () => {
    const controller = new AbortController();
    const cancelled = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              controller.abort();
            },
            cancel: cancelled,
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    );
    await expect(
      providerFor(fetchImpl).execute({
        snapshot: videoSnapshot(),
        signal: controller.signal,
        providerJob: {
          provider: 'newapi',
          platformJobId: 'task-1',
          payload: { contract: 'newapi-unified-v1' },
        },
      }),
    ).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false,
      platformJobId: 'task-1',
      providerPayload: { contract: 'newapi-unified-v1' },
    });
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it('轮询期间取消只中止本地请求，不猜测远程取消接口或发送 DELETE', async () => {
    const controller = new AbortController();
    let pollStarted!: () => void;
    const pollReady = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      const requestUrl = String(url);
      if (requestUrl.endsWith('/video/generations')) {
        return jsonResponse({ task_id: 'task-1', status: 'queued' });
      }
      if (requestUrl.endsWith('/video/generations/task-1')) {
        pollStarted();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('operation aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      throw new Error(`unexpected request: ${requestUrl}`);
    });

    const execution = providerFor(fetchImpl).execute({
      snapshot: videoSnapshot(),
      signal: controller.signal,
      onProviderJob: vi.fn(),
    });
    await pollReady;
    controller.abort();

    await expect(execution).rejects.toMatchObject({
      code: 'ABORTED',
      platformJobId: 'task-1',
      retryable: false,
    });
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  });

  it('轮询耗尽保留合同、身份与非终态，不再 POST', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({ task_id: 'task-1', status: 'queued' }));
    await expect(
      providerFor(fetchImpl).execute({
        snapshot: videoSnapshot(),
        providerJob: {
          provider: 'newapi',
          platformJobId: 'task-1',
          payload: { contract: 'newapi-unified-v1' },
        },
      }),
    ).rejects.toMatchObject({
      code: 'VIDEO_POLL_TIMEOUT',
      retryable: true,
      platformJobId: 'task-1',
      providerPayload: { contract: 'newapi-unified-v1', phase: 'polling' },
    });
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
  });

  it('本地 HTTP 官方响应走通冻结、创建、查询、同源下载与 usage 输出', async () => {
    const updates: ProviderJobUpdate[] = [];
    const requests: {
      method?: string;
      path?: string;
      body: string;
      contractBeforeRequest?: unknown;
    }[] = [];
    let baseUrl = '';
    const server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        body += chunk;
      });
      request.on('end', () => {
        requests.push({
          method: request.method,
          path: request.url,
          body,
          contractBeforeRequest: updates[0]?.payload?.contract,
        });
        if (request.method === 'POST' && request.url === '/v1/video/generations') {
          response.writeHead(200, {
            'content-type': 'application/json',
            'x-request-id': 'http-create',
          });
          response.end(JSON.stringify({ task_id: 'task-1', status: 'queued' }));
        } else if (request.method === 'GET' && request.url === '/v1/video/generations/task-1') {
          response.writeHead(200, {
            'content-type': 'application/json',
            'x-request-id': 'http-poll',
          });
          response.end(
            JSON.stringify({
              ...completed,
              format: 'mp4',
              url: `${baseUrl}/media/final.mp4`,
              usage: { total_tokens: 4 },
            }),
          );
        } else if (request.method === 'GET' && request.url === '/media/final.mp4') {
          response.writeHead(200, { 'content-type': 'video/mp4' });
          response.end(Buffer.from([0, 1, 2, 3]));
        } else {
          response.writeHead(404);
          response.end();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('本地 HTTP 监听失败');
      baseUrl = `http://127.0.0.1:${address.port}`;
      const result = await new NewApiVideoProvider({
        baseUrl,
        apiKey: 'synthetic-local-only',
        videoContract: 'newapi-unified-v1',
        pollIntervalMs: 0,
        timeoutMs: 2000,
      }).execute({
        snapshot: videoSnapshot(),
        onProviderJob: (job) => {
          updates.push(job);
        },
      });
      expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
        'POST /v1/video/generations',
        'GET /v1/video/generations/task-1',
        'GET /media/final.mp4',
      ]);
      expect(requests[0]?.contractBeforeRequest).toBe('newapi-unified-v1');
      expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({
        model: 'synthetic-video-model',
        prompt: 'A camera move',
        duration: 5,
      });
      expect(result.output).toEqual({
        mediaType: 'video',
        kind: 'base64',
        base64: 'AAECAw==',
        mimeType: 'video/mp4',
        format: 'mp4',
      });
      expect(result.providerJob?.payload).toMatchObject({
        contract: 'newapi-unified-v1',
        mediaMetadata: completed.metadata,
        requestId: 'http-create',
        pollRequestId: 'http-poll',
      });
      expect(result.usage).toEqual({ metadata: { total_tokens: 4 } });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
  });
});

describe('New API OpenAI /v1/videos 合同', () => {
  describe('成功查询的 video_access', () => {
    const directUrl = 'https://cdn.example/video.mp4';
    const statusUrl = 'https://newapi.example/v1/videos/task-1';
    const contentUrl = statusUrl + '/content';
    const futureExpiry = '2099-01-01T00:00:00Z';

    function recover(payload: Record<string, unknown>, videoContentDelivery?: 'url') {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ id: 'task-1', status: 'completed', ...payload }))
        .mockResolvedValueOnce(
          new Response(Uint8Array.of(1, 2, 3), {
            headers: { 'content-type': 'video/mp4' },
          }),
        );
      const provider = new NewApiVideoProvider({
        baseUrl: 'https://newapi.example/v1',
        apiKey: 'synthetic-key',
        videoContract: 'newapi-unified-v1',
        fetchImpl,
        pollIntervalMs: 0,
        maxPollAttempts: 1,
        videoContentDelivery,
      });
      const execution = provider.execute({
        snapshot: videoSnapshot(),
        resumeOnly: true,
        providerJob: {
          provider: 'newapi',
          platformJobId: 'task-1',
          payload: { contract: 'newapi-video-v1' },
        },
      });
      return { execution, fetchImpl, provider };
    }

    it.each([
      { url: directUrl, video_access: { mode: 'direct', url: directUrl } },
      {
        video_url: directUrl + '?exp=4070908800',
        video_access: {
          mode: 'direct',
          url: directUrl + '?exp=4070908800',
          expires_at: futureExpiry,
        },
      },
    ])('使用同一查询已公开的直链，归档不携带鉴权', async (payload) => {
      const { execution, fetchImpl, provider } = recover(payload);
      await expect(execution).resolves.toMatchObject({
        output: { mediaType: 'video', kind: 'url', url: payload.video_access.url },
        providerJob: { platformJobId: 'task-1', status: 'succeeded' },
      });
      expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
        statusUrl,
        expect.objectContaining({ method: 'GET', redirect: 'error' }),
      );
      expect(provider.archiveContentHeaders(payload.video_access.url)).toBeUndefined();
    });

    it.each([
      ['代理', { url: directUrl, video_access: { mode: 'proxy' } }],
      ['非对象', { url: directUrl, video_access: null }],
      ['未知模式', { url: directUrl, video_access: { mode: 'other', url: directUrl } }],
      ['原响应未公开 URL', { video_access: { mode: 'direct', url: directUrl } }],
      [
        '地址不一致',
        { url: directUrl, video_access: { mode: 'direct', url: 'https://cdn.example/other.mp4' } },
      ],
      [
        '原有地址互相冲突',
        {
          url: directUrl,
          video_url: 'https://cdn.example/other.mp4',
          video_access: { mode: 'direct', url: directUrl },
        },
      ],
      [
        '明确已过期',
        {
          url: directUrl,
          video_access: { mode: 'direct', url: directUrl, expires_at: '2020-01-01T00:00:00Z' },
        },
      ],
      [
        '无效日期',
        {
          url: directUrl,
          video_access: { mode: 'direct', url: directUrl, expires_at: '2099-01-01' },
        },
      ],
      ...[
        'https://newapi.example/v1/videos/another-task/content',
        'https://proxy.example/v1/videos/another-task/content',
        'http://cdn.example/video.mp4',
        'https://127.0.0.1/video.mp4',
        'https://fixture-only@cdn.example/video.mp4',
        directUrl + '?token=fixture-only',
        directUrl + '?exp=1577836800',
      ].map(
        (url) =>
          [url, { url, video_access: { mode: 'direct', url, expires_at: futureExpiry } }] as const,
      ),
    ] as const)('提示为 %s 时使用当前任务的标准鉴权地址', async (_label, payload) => {
      const { execution, fetchImpl } = recover(payload);
      await expect(execution).resolves.toMatchObject({
        output: { mediaType: 'video', kind: 'base64', base64: 'AQID', mimeType: 'video/mp4' },
      });
      expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
        [statusUrl, 'GET'],
        [contentUrl, 'GET'],
      ]);
      expect(fetchImpl).toHaveBeenLastCalledWith(
        contentUrl,
        expect.objectContaining({
          redirect: 'error',
          headers: expect.objectContaining({ authorization: 'Bearer synthetic-key' }),
        }),
      );
    });

    it('将代理地址交给流式归档时，忽略提示及旧响应中的替代地址', async () => {
      const { execution, fetchImpl, provider } = recover(
        {
          url: 'https://newapi.example/v1/videos/another-task/content',
          video_access: { mode: 'proxy', url: directUrl },
        },
        'url',
      );
      await expect(execution).resolves.toMatchObject({
        output: { mediaType: 'video', kind: 'url', url: contentUrl },
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(provider.archiveContentHeaders(contentUrl)).toEqual({
        authorization: 'Bearer synthetic-key',
      });
    });
  });

  it('接受 newapi-video-v1，拒绝未实现的 sora-v1', () => {
    expect(() => providerFor(vi.fn(), 'newapi-video-v1')).not.toThrow();
    expect(
      () =>
        new NewApiVideoProvider({
          baseUrl: 'https://newapi.example/v1',
          apiKey: 'synthetic-key',
          videoContract: 'sora-v1' as NewApiVideoContract,
        }),
    ).toThrow(/newapi-video-v1/);
  });

  it('POST /videos，seconds 为字符串，image 为 URL 字符串，完成后走鉴权 content', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          {
            id: 'task-1',
            object: 'video',
            model: 'synthetic-video-model',
            status: 'queued',
            progress: 0,
          },
          { 'x-request-id': 'create-request' },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'task-1',
          object: 'video',
          status: 'in_progress',
          progress: '40%',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'task-1',
          object: 'video',
          status: 'completed',
          progress: 100,
        }),
      )
      .mockResolvedValueOnce(
        new Response(Buffer.from([0, 1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        }),
      );
    const snapshot = videoSnapshot({ duration: 6, resolution: '720p' });
    snapshot.inputs.push({
      nodeId: 'frame',
      role: 'firstFrame',
      sortOrder: 0,
      snapshot: {
        id: 'frame',
        type: 'image',
        position: { x: 0, y: 0 },
        data: {
          label: '首帧',
          mediaType: 'image',
          mode: 'source',
          contentUrl: 'https://assets.example/frame.png',
        },
      },
    });
    const result = await providerFor(fetchImpl, 'newapi-video-v1').execute({
      snapshot,
      onProviderJob: vi.fn(),
    });
    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ['https://newapi.example/v1/videos', 'POST'],
      ['https://newapi.example/v1/videos/task-1', 'GET'],
      ['https://newapi.example/v1/videos/task-1', 'GET'],
      ['https://newapi.example/v1/videos/task-1/content', 'GET'],
    ]);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
      model: 'synthetic-video-model',
      prompt: 'A camera move',
      duration: 6,
      seconds: '6',
      resolution: '720p',
      image: 'https://assets.example/frame.png',
    });
    expect(result.providerJob).toMatchObject({
      platformJobId: 'task-1',
      status: 'succeeded',
      payload: { contract: 'newapi-video-v1', phase: 'completed', requestId: 'create-request' },
    });
    expect(result.output).toEqual({
      mediaType: 'video',
      kind: 'base64',
      base64: 'AAECAw==',
      mimeType: 'video/mp4',
      format: 'mp4',
    });
  });

  it('创建响应优先使用顶层 id，不把关联 request_id 当作任务身份', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'task-openai',
          request_id: 'correlation-only',
          object: 'video',
          status: 'queued',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'task-openai',
          status: 'completed',
          video: { url: 'https://cdn.example/out.mp4' },
        }),
      );
    const result = await providerFor(fetchImpl, 'newapi-video-v1').execute({
      snapshot: videoSnapshot(),
      onProviderJob: vi.fn(),
    });
    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ['https://newapi.example/v1/videos', 'POST'],
      ['https://newapi.example/v1/videos/task-openai', 'GET'],
    ]);
    expect(result.providerJob?.platformJobId).toBe('task-openai');
  });
});

describe('New API 受保护视频下载限额', () => {
  const mib = 1024 * 1024;

  function recover(content: Response, maxContentBytes?: number) {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: 'task-1', status: 'completed' }))
      .mockResolvedValueOnce(content);
    const provider = new NewApiVideoProvider({
      baseUrl: 'https://newapi.example/v1',
      apiKey: 'synthetic-key',
      fetchImpl,
      pollIntervalMs: 0,
      maxPollAttempts: 1,
      maxContentBytes,
    });
    return provider.execute({
      snapshot: videoSnapshot(),
      providerJob: {
        provider: 'newapi',
        platformJobId: 'task-1',
        status: 'submitted',
        payload: { contract: 'newapi-video-v1' },
      },
      resumeOnly: true,
    });
  }

  it.each(['video/mp4', 'application/octet-stream', undefined])(
    '接受 %s 二进制下载声明为 200 MiB',
    async (mimeType) => {
      const content = new Response(Uint8Array.of(1, 2, 3), {
        headers: {
          'content-length': String(200 * mib),
          ...(mimeType ? { 'content-type': mimeType } : {}),
        },
      });
      await expect(recover(content)).resolves.toMatchObject({
        output: { kind: 'base64', mimeType: 'video/mp4', base64: 'AQID' },
      });
    },
  );

  it('响应头声明超过 200 MiB 时提前拒绝视频下载', async () => {
    const content = new Response(Uint8Array.of(1, 2, 3), {
      headers: { 'content-type': 'video/mp4', 'content-length': String(200 * mib + 1) },
    });
    await expect(recover(content)).rejects.toMatchObject({
      code: 'VIDEO_CONTENT_TOO_LARGE',
      retryable: false,
    });
  });

  it('无长度头时在收到超过 200 MiB 的实际二进制流后取消读取', async () => {
    const chunk = new Uint8Array(mib);
    const cancel = vi.fn();
    let chunks = 0;
    const content = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          chunks += 1;
          controller.enqueue(chunk);
        },
        cancel,
      }),
      { headers: { 'content-type': 'video/mp4' } },
    );
    await expect(recover(content)).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
      retryable: false,
    });
    expect(chunks).toBeGreaterThanOrEqual(201);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('显式视频下载限额仍优先于默认值', async () => {
    const content = new Response(Uint8Array.of(1, 2, 3), {
      headers: { 'content-type': 'video/mp4', 'content-length': '3' },
    });
    await expect(recover(content, 2)).rejects.toMatchObject({
      code: 'VIDEO_CONTENT_TOO_LARGE',
      retryable: false,
    });
  });

  it.each(['application/json', 'image/png'])(
    '下载端点的 %s 响应维持 50 MiB 默认限额',
    async (mimeType) => {
      const content = new Response(Uint8Array.of(1, 2, 3), {
        headers: { 'content-type': mimeType, 'content-length': String(50 * mib + 1) },
      });
      await expect(recover(content)).rejects.toMatchObject({
        code: 'VIDEO_CONTENT_TOO_LARGE',
        retryable: false,
      });
    },
  );
});

describe('New API 视频超分 multipart 合同', () => {
  const firstVideo = 'data:video/mp4;base64,AP+A';
  const secondVideo = 'data:video/webm;base64,AAEC';

  function upscaleSnapshot(): RunSnapshot {
    const snapshot = videoSnapshot({
      duration: 8,
      resolution: '4K',
      aspect_ratio: '16:9',
      negative_prompt: 'legacy negative text',
    });
    snapshot.modelAlias = '视频超分';
    snapshot.nodes[0]!.data.videoMode = 'omni_reference';
    return snapshot;
  }

  function videoInput(
    contentUrl: string,
    version = 1,
    role: RunInputSnapshot['role'] = 'content',
  ): RunInputSnapshot {
    return {
      nodeId: `linked-video-${version}-${role}`,
      role,
      sortOrder: version,
      sourceAssetId: 'video-asset',
      sourceAssetVersion: version,
      snapshot: {
        id: `linked-video-${version}-${role}`,
        type: 'video',
        position: { x: 0, y: 0 },
        data: { label: '视频素材', mediaType: 'video', mode: 'source', contentUrl },
      },
    };
  }

  const versionedPath = '/v1/assets/video-asset/versions/1/content';

  it('超分创建只认顶层平台 ID，关联请求不成为轮询或重复创建依据', async () => {
    const snapshot = upscaleSnapshot();
    snapshot.inputs.push(videoInput(firstVideo));
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { request_id: 'correlation-only', status: 'queued' },
          { 'x-request-id': 'correlation-only' },
        ),
      );
    const onProviderJob = vi.fn();
    const provider = providerFor(fetchImpl);
    await expect(provider.execute({ snapshot, onProviderJob })).rejects.toMatchObject({
      code: 'VIDEO_REQUEST_ID_MISSING',
      requestId: 'correlation-only',
      retryable: false,
    });
    expect(onProviderJob).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ payload: expect.objectContaining({ phase: 'submitting' }) }),
    );
    const [providerJob] = onProviderJob.mock.calls[0]!;
    await expect(provider.execute({ snapshot, providerJob, onProviderJob })).rejects.toMatchObject({
      code: 'VIDEO_SUBMISSION_UNKNOWN',
      retryable: false,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('轮询响应缺少平台 ID 时保留原任务号并拒绝接收结果', async () => {
    const snapshot = upscaleSnapshot();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        request_id: 'upscale-first',
        status: 'completed',
        url: 'https://cdn.example/unverified.mp4',
      }),
    );
    await expect(
      providerFor(fetchImpl).execute({
        snapshot,
        providerJob: {
          provider: 'newapi',
          platformJobId: 'upscale-first',
          status: 'submitted',
          payload: { contract: 'newapi-video-v1' },
        },
        resumeOnly: true,
      }),
    ).rejects.toMatchObject({
      code: 'VIDEO_TASK_ID_MISMATCH',
      platformJobId: 'upscale-first',
      retryable: false,
    });
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['https://newapi.example/v1/videos/upscale-first', 'GET'],
    ]);
  });

  it('上传素材被拒时展示网关诊断，不提示配置素材公网地址', async () => {
    const snapshot = upscaleSnapshot();
    snapshot.inputs.push(videoInput(firstVideo));
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 'invalid_reference', message: 'Unsupported video file' } },
          { status: 400 },
        ),
      );
    const failure = await providerFor(fetchImpl)
      .execute({ snapshot, onProviderJob: vi.fn() })
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      status: 400,
      code: 'invalid_reference',
      message: expect.stringContaining('Unsupported video file'),
      retryable: false,
    });
    expect((failure as Error).message).not.toContain('公网');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('超分上传超时后释放素材，保留送达未知且不会再次提交', async () => {
    const snapshot = upscaleSnapshot();
    snapshot.inputs.push(videoInput(versionedPath));
    const upscaleFiles = new Map([
      [versionedPath, new Blob([Uint8Array.of(1)], { type: 'video/mp4' })],
    ]);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(
      async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('stopped', 'AbortError')),
            { once: true },
          );
        }),
    );
    const onProviderJob = vi.fn();
    await expect(
      providerFor(fetchImpl).execute({ snapshot, upscaleFiles, onProviderJob }),
    ).rejects.toMatchObject({
      code: 'VIDEO_SUBMISSION_UNKNOWN',
      message: expect.stringContaining('New API 请求超时'),
      retryable: false,
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(upscaleFiles.size).toBe(0);
  });

  it.each([false, true])('上传冻结 Blob 并在查询前释放映射，含重复连线 %s', async (addLink) => {
    const snapshot = upscaleSnapshot();
    const assetId = 'video/素材';
    const path = `/v1/assets/${encodeURIComponent(assetId)}/versions/1/content`;
    const input = videoInput(path);
    input.sourceAssetId = assetId;
    input.snapshot.data.label = path;
    input.snapshot.data.mimeType = 'video/mp4';
    if (addLink) snapshot.inputs.push(input);
    const mention = {
      mentionId: 'attached_0',
      assetId,
      assetVersion: 1,
      mediaType: 'video' as const,
      label: '上传视频',
    };
    snapshot.promptMentions = [{ ...mention, nodeId: 'video', blockOrder: 0 }];
    snapshot.nodes[0]!.data.promptDocument = {
      version: 1,
      blocks: [{ ...mention, type: 'mention', executionOnly: true }],
    };
    const blob = new Blob([Uint8Array.of(0, 127, 255)], { type: 'video/mp4' });
    const readBlob = vi.spyOn(blob, 'arrayBuffer');
    const upscaleFiles = new Map([[path, blob]]);
    const resolvedMentions = resolveProviderMentions(snapshot, upscaleFiles);
    expect(resolvedMentions[0]?.source).toEqual({
      kind: 'upscale-file',
      mimeType: 'video/mp4',
      path,
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (url, init) => {
        expect(url).toBe('https://newapi.example/v1/videos');
        expect(upscaleFiles.size).toBe(1);
        const body = init?.body as FormData;
        expect([...body.keys()]).toEqual(['model', 'video']);
        const file = body.get('video') as File;
        expect(file.type).toBe('video/mp4');
        expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0, 127, 255]);
        return jsonResponse({ id: 'upscale-file-task', status: 'queued' });
      })
      .mockImplementationOnce(async () => {
        expect(upscaleFiles.size).toBe(0);
        return jsonResponse({
          id: 'upscale-file-task',
          status: 'completed',
          url: 'https://cdn.example/upscaled.mp4',
        });
      });
    const onRequestPrompt = vi.fn();
    await providerFor(fetchImpl).execute({
      snapshot,
      upscaleFiles,
      resolvedMentions,
      runId: 'upscale-file',
      onRequestPrompt,
      onProviderJob: vi.fn(),
    });
    expect(readBlob).not.toHaveBeenCalled();
    const [record] = onRequestPrompt.mock.calls[0]!;
    expect(record).toMatchObject({
      parts: [],
      resources: [{ assetId, assetVersion: 1, mediaType: 'video', role: 'content', sortOrder: 0 }],
    });
    expect(record.resources).toHaveLength(1);
    expect(JSON.stringify(record)).not.toContain(path);
  });

  it('保留冻结上传的素材记录，并在回调失败时释放本次映射', async () => {
    const snapshot = upscaleSnapshot();
    const mention = {
      mentionId: 'attached_0',
      assetId: 'video-asset',
      assetVersion: 1,
      mediaType: 'video' as const,
      label: '上传视频',
    };
    snapshot.promptMentions = [{ ...mention, nodeId: 'video', blockOrder: 0 }];
    snapshot.nodes[0]!.data.promptDocument = {
      version: 1,
      blocks: [{ ...mention, type: 'mention', executionOnly: true }],
    };
    const blob = new Blob([Uint8Array.of(0, 127, 255)], { type: 'video/mp4' });
    const upscaleFiles = new Map([[versionedPath, blob]]);
    const fetchImpl = vi.fn<typeof fetch>();
    const onRequestPrompt = vi.fn(() => {
      throw new Error('synthetic capture failure');
    });
    await expect(
      providerFor(fetchImpl).execute({
        snapshot,
        upscaleFiles,
        resolvedMentions: resolveProviderMentions(snapshot, upscaleFiles),
        runId: 'upscale-file',
        onRequestPrompt,
        onProviderJob: vi.fn(),
      }),
    ).rejects.toThrow('synthetic capture failure');
    expect(onRequestPrompt).toHaveBeenCalledOnce();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(upscaleFiles.size).toBe(0);
  });

  it('接收恰好等于 200 MiB 的冻结视频 Blob 元数据', async () => {
    const snapshot = upscaleSnapshot();
    snapshot.inputs.push(videoInput(versionedPath));
    const blob = new Blob([Uint8Array.of(1, 2, 3)], { type: 'video/mp4' });
    // 仅模拟 Blob 的边界元数据，避免在隔离测试进程分配 200 MiB。
    Object.defineProperty(blob, 'size', { value: 200 * 1024 * 1024 });
    const upscaleFiles = new Map([[versionedPath, blob]]);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: 'upscale-limit', status: 'queued' }))
      .mockResolvedValueOnce(
        jsonResponse({
          id: 'upscale-limit',
          status: 'completed',
          url: 'https://cdn.example/output.mp4',
        }),
      );
    await expect(
      providerFor(fetchImpl).execute({ snapshot, upscaleFiles, onProviderJob: vi.fn() }),
    ).resolves.toMatchObject({ providerJob: { platformJobId: 'upscale-limit' } });
    expect(upscaleFiles.size).toBe(0);
  });

  it('拒绝提及文件和冻结清单身份不一致', async () => {
    const snapshot = upscaleSnapshot();
    const mention = {
      mentionId: 'attached_0',
      assetId: 'video-asset',
      assetVersion: 1,
      mediaType: 'video' as const,
      label: '上传视频',
    };
    snapshot.promptMentions = [{ ...mention, nodeId: 'video', blockOrder: 0 }];
    snapshot.nodes[0]!.data.promptDocument = {
      version: 1,
      blocks: [{ ...mention, type: 'mention', executionOnly: true, assetVersion: 2 }],
    };
    const upscaleFiles = new Map([
      [versionedPath, new Blob([Uint8Array.of(1)], { type: 'video/mp4' })],
    ]);
    expect(() => resolveProviderMentions(snapshot, upscaleFiles)).toThrow('frozen video file');
    const fetchImpl = vi.fn<typeof fetch>();
    const resolvedMention: ResolvedMention = {
      ...mention,
      nodeId: 'video',
      blockOrder: 0,
      assetVersion: 2,
      source: { kind: 'upscale-file', mimeType: 'video/mp4', path: versionedPath },
    };
    await expect(
      providerFor(fetchImpl).execute({
        snapshot,
        upscaleFiles,
        resolvedMentions: [resolvedMention],
        onProviderJob: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: 'RESOURCE_MENTION_RESOLUTION_INVALID', retryable: false });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(upscaleFiles.size).toBe(0);
  });

  it.each([
    { caseName: '路径版本不匹配', inputPath: '/v1/assets/video-asset/versions/2/content' },
    { caseName: '路径缺少对应文件', mapPath: '/v1/assets/video-asset/versions/2/content' },
    { caseName: '资产身份不匹配', assetId: 'different-video' },
    { caseName: '文件 MIME 不匹配', mimeType: 'video/webm' },
    { caseName: '空文件', size: 0 },
    { caseName: '超过 200 MiB 1 字节', size: 200 * 1024 * 1024 + 1, overLimit: true },
  ])('发送前拒绝 Blob $caseName', async (testCase) => {
    const snapshot = upscaleSnapshot();
    const input = videoInput(testCase.inputPath ?? versionedPath);
    input.snapshot.data.assetId = testCase.assetId ?? 'video-asset';
    input.snapshot.data.mimeType = 'video/mp4';
    snapshot.inputs.push(input);
    const blob = new Blob([Uint8Array.of(0)], { type: testCase.mimeType ?? 'video/mp4' });
    if (testCase.size !== undefined) Object.defineProperty(blob, 'size', { value: testCase.size });
    const upscaleFiles = new Map([[testCase.mapPath ?? versionedPath, blob]]);
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      providerFor(fetchImpl).execute({ snapshot, upscaleFiles, onProviderJob: vi.fn() }),
    ).rejects.toMatchObject({
      code: testCase.overLimit ? 'VIDEO_CONTENT_TOO_LARGE' : 'INPUT_ROLE_VALUE_MISSING',
      retryable: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(upscaleFiles.size).toBe(0);
  });

  it('恢复已受理任务只查询结果，不验证或保留原 Blob', async () => {
    const snapshot = upscaleSnapshot();
    snapshot.inputs.push(videoInput(versionedPath, 5));
    const upscaleFiles = new Map([[versionedPath, new Blob([])]]);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async (url, init) => {
      expect(upscaleFiles.size).toBe(0);
      expect(url).toBe('https://newapi.example/v1/videos/upscale-resume');
      expect(init?.method).toBe('GET');
      return jsonResponse({
        id: 'upscale-resume',
        status: 'completed',
        url: 'https://cdn.example/upscaled.mp4',
      });
    });
    const result = await providerFor(fetchImpl).execute({
      snapshot,
      upscaleFiles,
      providerJob: {
        provider: 'newapi',
        platformJobId: 'upscale-resume',
        status: 'submitted',
        payload: { contract: 'newapi-video-v1' },
      },
      resumeOnly: true,
    });
    expect(result.providerJob?.platformJobId).toBe('upscale-resume');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('仅上传固定视频和模型，保留鉴权及幂等身份，轮询并下载同一个任务', async () => {
    const snapshot = upscaleSnapshot();
    delete snapshot.nodes[0]!.data.prompt;
    snapshot.inputs.push(videoInput(firstVideo));
    snapshot.executionBindings = {
      video: {
        mediaType: 'video',
        contract: 'newapi-video-v1',
        credentialId: 'credential',
        credentialVersion: 1,
        modelAlias: snapshot.modelAlias,
        authority: {
          issuer: 'https://newapi.example',
          externalUserId: 'user',
          instanceId: 'canvas',
          grantId: 'grant',
          tokenId: 'token',
          credentialRevision: '1',
          group: 'default',
          permissionRevision: '1',
          autoGroups: [],
        },
      },
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: 'upscale-1', status: 'queued' }))
      .mockResolvedValueOnce(jsonResponse({ id: 'upscale-1', status: 'completed' }))
      .mockResolvedValueOnce(
        new Response(Buffer.from([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } }),
      );
    const onRequestPrompt = vi.fn();
    const onProviderJob = vi.fn();
    const result = await providerFor(fetchImpl).execute({
      snapshot,
      runId: 'upscale-run',
      onRequestPrompt,
      onProviderJob,
      providerJob: { id: 'upscale-idempotency', provider: 'newapi', status: 'queued' },
    });
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['https://newapi.example/v1/videos', 'POST'],
      ['https://newapi.example/v1/videos/upscale-1', 'GET'],
      ['https://newapi.example/v1/videos/upscale-1/content', 'GET'],
    ]);
    const [url, init] = fetchImpl.mock.calls[0]!;
    const request = new Request(url, init);
    expect(request.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
    expect(request.headers.get('authorization')).toBe('Bearer synthetic-key');
    expect(request.headers.get('idempotency-key')).toBe('upscale-idempotency');
    expect(request.headers.get('x-canvas-execution')).toBeTruthy();
    const form = await request.formData();
    expect([...form.keys()]).toEqual(['model', 'video']);
    expect(form.get('model')).toBe('视频超分');
    const file = form.get('video') as File;
    expect(file).toBeInstanceOf(File);
    expect(file.type).toBe('video/mp4');
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0, 255, 128]);
    expect(onRequestPrompt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        requestIdentity: 'POST /videos#1',
        format: 'plain',
        parts: [],
        resources: [
          {
            assetId: 'video-asset',
            assetVersion: 1,
            name: '视频素材',
            role: 'content',
            mediaType: 'video',
            sortOrder: 0,
          },
        ],
      }),
    );
    const [record] = onRequestPrompt.mock.calls[0]!;
    expect(record).not.toHaveProperty('negativeText');
    expect(JSON.stringify(record)).not.toContain(firstVideo);
    expect(onRequestPrompt.mock.invocationCallOrder[0]).toBeLessThan(
      onProviderJob.mock.invocationCallOrder[0]!,
    );
    expect(onProviderJob.mock.invocationCallOrder[0]).toBeLessThan(
      fetchImpl.mock.invocationCallOrder[0]!,
    );
    expect(result.providerJob).toMatchObject({
      platformJobId: 'upscale-1',
      payload: { contract: 'newapi-video-v1', phase: 'completed' },
    });
    expect(result.output).toMatchObject({ kind: 'base64', base64: 'AQID' });

    const resumeFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: 'upscale-1', status: 'completed' }))
      .mockResolvedValueOnce(
        new Response(Buffer.from([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } }),
      );
    const recovered = await providerFor(resumeFetch, 'legacy-v1').execute({
      snapshot: { ...snapshot, inputs: [] },
      providerJob: result.providerJob,
      resumeOnly: true,
    });
    expect(
      resumeFetch.mock.calls.map(([path, requestInit]) => [path, requestInit?.method]),
    ).toEqual([
      ['https://newapi.example/v1/videos/upscale-1', 'GET'],
      ['https://newapi.example/v1/videos/upscale-1/content', 'GET'],
    ]);
    expect(recovered.output).toEqual(result.output);
  });

  it('按版本和用途合并上传与连线，按资源条顺序发送所有文件并保留网关的拒绝', async () => {
    const snapshot = upscaleSnapshot();
    snapshot.inputs.push(videoInput(firstVideo), videoInput(firstVideo, 1, 'style'));
    const mention = {
      nodeId: 'video',
      mentionId: 'attached_0',
      assetId: 'video-asset',
      mediaType: 'video',
      label: '上传视频',
    } as const;
    snapshot.nodes[0]!.data.promptDocument = {
      version: 1,
      blocks: [
        { type: 'text', text: '未发送的旧提示词' },
        { ...mention, type: 'mention', inline: true, executionOnly: true, assetVersion: 2 },
        {
          ...mention,
          mentionId: 'attached_1',
          type: 'mention',
          inline: true,
          executionOnly: true,
          assetVersion: 1,
        },
      ],
    };
    snapshot.nodes[0]!.data.resourceRefs = [
      {
        id: 'ordered:second',
        assetId: 'video-asset',
        assetVersion: 2,
        mediaType: 'video',
        name: '第二版',
      },
    ];
    const resolvedMentions: ResolvedMention[] = [
      {
        ...mention,
        assetVersion: 2,
        blockOrder: 1,
        source: { kind: 'data-url', mimeType: 'video/webm', dataUrl: secondVideo },
      },
      {
        ...mention,
        mentionId: 'attached_1',
        assetVersion: 1,
        blockOrder: 2,
        source: { kind: 'data-url', mimeType: 'video/mp4', dataUrl: firstVideo },
      },
    ];
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: 'invalid_request',
            message: 'Video upscaling requires exactly one file',
          },
        },
        { status: 400 },
      ),
    );
    const onRequestPrompt = vi.fn();
    await expect(
      providerFor(fetchImpl).execute({
        snapshot,
        resolvedMentions,
        runId: 'upscale-multiple',
        onRequestPrompt,
        onProviderJob: vi.fn(),
      }),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request', retryable: false });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const form = fetchImpl.mock.calls[0]![1]!.body as FormData;
    expect([...form.keys()]).toEqual(['model', 'video', 'video', 'video']);
    expect(form.getAll('video').map((part) => (part as File).type)).toEqual([
      'video/webm',
      'video/mp4',
      'video/mp4',
    ]);
    expect(onRequestPrompt.mock.calls[0]![0]).toMatchObject({
      parts: [],
      resources: [
        { assetId: 'video-asset', assetVersion: 2, role: 'content', sortOrder: 0 },
        { assetId: 'video-asset', assetVersion: 1, role: 'content', sortOrder: 1 },
        { assetId: 'video-asset', assetVersion: 1, role: 'style', sortOrder: 2 },
      ],
    });
  });

  it.each([
    'https://cdn.example/unread-video.mp4',
    'data:video/mp4;base64,',
    'data:video/mp4;base64,not base64!',
    'data:image/png;base64,AA==',
  ])('发送前拒绝不可用的视频内容 %s，重复绑定也必须校验', async (contentUrl) => {
    const snapshot = upscaleSnapshot();
    snapshot.inputs.push(videoInput(firstVideo), videoInput(contentUrl));
    const fetchImpl = vi.fn<typeof fetch>();
    const onProviderJob = vi.fn();
    await expect(providerFor(fetchImpl).execute({ snapshot, onProviderJob })).rejects.toMatchObject(
      { code: 'INPUT_ROLE_VALUE_MISSING', retryable: false },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onProviderJob).not.toHaveBeenCalled();
  });

  it('相似模型名仍走普通视频 JSON 请求', async () => {
    const snapshot = upscaleSnapshot();
    snapshot.modelAlias = '视频超分-增强';
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ id: 'ordinary-1', status: 'queued' }))
      .mockResolvedValueOnce(
        jsonResponse({ id: 'ordinary-1', status: 'completed', url: 'https://cdn.example/output' }),
      );
    await providerFor(fetchImpl, 'newapi-video-v1').execute({ snapshot, onProviderJob: vi.fn() });
    const [path, init] = fetchImpl.mock.calls[0]!;
    expect(path).toBe('https://newapi.example/v1/videos');
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: '视频超分-增强',
      prompt: 'A camera move',
      seconds: '8',
      resolution: '4K',
    });
  });
});
