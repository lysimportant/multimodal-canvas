import { describe, expect, it, vi } from 'vitest';
import type { RunSnapshot } from '@multimodal-canvas/domain';
import { NewApiProvider, NewApiVideoProvider, type NewApiVideoContract } from './index.js';

/** 本文件仅覆盖非图片请求；所有 HTTP 调用均由注入式 fetch 截获。 */
type NonImageMediaType = 'text' | 'audio' | 'video';

/** 构造无真实用户、凭据或素材的冻结快照，参数仅作用于目标节点。 */
function snapshotFor(
  mediaType: NonImageMediaType,
  parameters: Record<string, unknown>,
  modelAlias = `synthetic-${mediaType}`,
): RunSnapshot {
  return {
    projectId: 'non-image-parameters',
    canvasRevision: 1,
    targetNodeId: 'target',
    modelAlias,
    parameters,
    submittedAt: '2026-09-29T00:00:00.000Z',
    nodes: [
      {
        id: 'target',
        type: mediaType,
        position: { x: 0, y: 0 },
        data: {
          label: 'Synthetic target',
          mediaType,
          mode: 'generate',
          prompt: 'Describe a calm coastal scene.',
          ...(mediaType === 'video' ? { videoMode: 'text_to_video' as const } : {}),
        },
      },
    ],
    edges: [],
    inputs: [],
  };
}

/** 构造本地 JSON 响应，不启动 HTTP 服务或访问模型网关。 */
function jsonResponse(payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify(payload), {
    headers: { 'content-type': 'application/json' },
  });
}

/** 注入唯一网络出口；此适配器用于文本和 OpenAI 兼容 TTS。 */
function standardProvider(fetchImpl: typeof fetch): NewApiProvider {
  return new NewApiProvider({
    baseUrl: 'https://newapi.example/v1',
    apiKey: 'synthetic-parameter-test-key',
    fetchImpl,
  });
}

/** 为三种已实现合同提供各自任务身份和终态，不混用响应协议。 */
function videoHarness(contract: NewApiVideoContract) {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      jsonResponse(
        contract === 'newapi-unified-v1'
          ? { task_id: 'synthetic-task', status: 'queued' }
          : contract === 'newapi-video-v1'
            ? { id: 'synthetic-task', status: 'queued' }
            : { request_id: 'synthetic-task' },
      ),
    )
    .mockResolvedValueOnce(
      jsonResponse(
        contract === 'newapi-unified-v1'
          ? {
              task_id: 'synthetic-task',
              status: 'completed',
              url: 'https://cdn.example/synthetic.mp4',
              format: 'mp4',
            }
          : {
              id: 'synthetic-task',
              status: contract === 'newapi-video-v1' ? 'completed' : 'done',
              video: { url: 'https://cdn.example/synthetic.mp4' },
            },
      ),
    );
  return {
    fetchImpl,
    onProviderJob: vi.fn(),
    provider: new NewApiVideoProvider({
      baseUrl: 'https://newapi.example/v1',
      apiKey: 'synthetic-parameter-test-key',
      videoContract: contract,
      pollIntervalMs: 0,
      maxPollAttempts: 1,
      fetchImpl,
    }),
  };
}

/** 读取被截获的 JSON 请求体；断言字段全集，避免漏传或多传被局部匹配掩盖。 */
function requestBody(init: RequestInit | undefined): Record<string, unknown> {
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

describe('开放的 New API 请求参数', () => {
  it.each(['text', 'image', 'audio'] as const)(
    '%s 保留自定义模型、数量、扩展字段与显式假值',
    async (mediaType) => {
      const parameters = {
        n: 12,
        stream: false,
        custom: { enabled: false, seed: 0 },
        ...(mediaType === 'audio'
          ? { voice: 'custom-voice', speed: 8, response_format: 'vendor-audio' }
          : mediaType === 'image'
            ? { size: '8192x8192', quality: 'vendor-quality' }
            : { temperature: 2.5 }),
      };
      const snapshot = snapshotFor(
        mediaType === 'image' ? 'text' : mediaType,
        parameters,
        'future/custom-model',
      );
      snapshot.nodes[0]!.type = mediaType;
      snapshot.nodes[0]!.data.mediaType = mediaType;
      const response =
        mediaType === 'text'
          ? jsonResponse({
              choices: [{ message: { content: 'received' } }],
              usage: { cost: '12.3', currency: 'USD', tokens: 8 },
            })
          : mediaType === 'image'
            ? jsonResponse({ data: [{ b64_json: Buffer.from('image-output').toString('base64') }] })
            : new Response(new Uint8Array([1, 2, 3]), {
                headers: { 'content-type': 'audio/mpeg' },
              });
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
      const execution = await standardProvider(fetchImpl).execute({ snapshot });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(requestBody(fetchImpl.mock.calls[0]![1])).toMatchObject({
        ...parameters,
        model: 'future/custom-model',
      });
      if (mediaType === 'text')
        expect(execution.usage).toEqual({ metadata: { cost: '12.3', currency: 'USD', tokens: 8 } });
    },
  );

  it.each(['legacy-v1', 'newapi-video-v1', 'newapi-unified-v1'] as const)(
    '%s 透传浮点时长、任意比例及混合引用，不预拒未知模型',
    async (contract) => {
      const parameters = {
        duration: 37.25,
        resolution: '8K',
        aspectRatio: '32:9',
        n: 4,
        stream: false,
        vendor_flag: { enabled: false, seed: 0 },
      };
      const snapshot = snapshotFor('video', parameters, 'future/video-model');
      snapshot.nodes[0]!.data.videoMode = 'first_frame';
      snapshot.inputs = (
        [
          ['firstFrame', 'image'],
          ['firstFrame', 'image'],
          ['content', 'video'],
          ['audioTrack', 'audio'],
        ] as const
      ).map(([role, mediaType], sortOrder) => ({
        nodeId: `source-${sortOrder}`,
        role,
        sortOrder,
        sourceAssetId: `asset-${sortOrder}`,
        sourceAssetVersion: 2,
        snapshot: {
          id: `source-${sortOrder}`,
          type: mediaType,
          position: { x: 0, y: 0 },
          data: {
            label: 'Frozen source',
            mode: 'source',
            mediaType,
            contentUrl: `https://assets.example/source-${sortOrder}`,
            mimeType: `${mediaType}/synthetic`,
          },
        },
      }));
      const harness = videoHarness(contract);
      await harness.provider.execute({ snapshot, onProviderJob: harness.onProviderJob });
      expect(harness.fetchImpl).toHaveBeenCalledTimes(2);
      const body = requestBody(harness.fetchImpl.mock.calls[0]![1]);
      expect(body).toMatchObject({
        model: 'future/video-model',
        duration: 37.25,
        resolution: '8K',
        aspect_ratio: '32:9',
        n: 4,
        stream: false,
        vendor_flag: { enabled: false, seed: 0 },
      });
      const serialized = JSON.stringify(body);
      for (let index = 0; index < 4; index += 1)
        expect(serialized).toContain(`https://assets.example/source-${index}`);
      const content = (body.metadata as { content: Array<{ role?: string }> }).content;
      expect(content.map((item) => item.role)).toEqual([
        'first_frame',
        'reference_video',
        'reference_audio',
      ]);
      expect(snapshot.parameters).toEqual(parameters);
      expect(harness.onProviderJob.mock.calls[0]![0]).toMatchObject({
        payload: { phase: 'submitting', modelAlias: 'future/video-model' },
      });
    },
  );

  it.each(
    (['MiniMax-H3', 'minimax-h3'] as const).flatMap((model) =>
      (['legacy-v1', 'newapi-video-v1', 'newapi-unified-v1'] as const).map((contract) => ({
        model,
        contract,
      })),
    ),
  )('$model / $contract 将上传视频 content 映射为 reference_video', async ({ model, contract }) => {
    const snapshot = snapshotFor('video', { duration: 8, resolution: '768P' }, model);
    snapshot.nodes[0]!.data.videoMode = 'omni_reference';
    snapshot.inputs = [
      {
        nodeId: 'uploaded-video',
        role: 'content',
        sortOrder: 0,
        sourceAssetId: 'asset-video',
        sourceAssetVersion: 3,
        snapshot: {
          id: 'uploaded-video',
          type: 'video',
          position: { x: 0, y: 0 },
          data: {
            label: 'Uploaded video',
            mode: 'source',
            mediaType: 'video',
            contentUrl: 'https://assets.example/uploaded-v3.mp4',
            mimeType: 'video/mp4',
          },
        },
      },
    ];
    const before = structuredClone(snapshot);
    const harness = videoHarness(contract);

    await harness.provider.execute({ snapshot, onProviderJob: harness.onProviderJob });

    const body = requestBody(harness.fetchImpl.mock.calls[0]![1]);
    const content = (body.metadata as { content: Array<Record<string, unknown>> }).content;
    expect(content.filter((item) => item.type === 'video_url')).toEqual([
      {
        type: 'video_url',
        role: 'reference_video',
        video_url: { url: 'https://assets.example/uploaded-v3.mp4' },
      },
    ]);
    expect(JSON.stringify(body)).not.toContain('"role":"content"');
    expect(snapshot).toEqual(before);
  });

  it.each(['legacy-v1', 'newapi-video-v1', 'newapi-unified-v1'] as const)(
    '%s 的 metadata.content 不能覆盖或重新注入视频内部角色',
    async (contract) => {
      const parameters = {
        duration: 8,
        resolution: '768P',
        metadata: {
          vendor_flag: false,
          content: [
            {
              type: 'video_url',
              role: 'content',
              video_url: { url: 'https://assets.example/parameter-video.mp4' },
            },
          ],
        },
      };
      const snapshot = snapshotFor('video', parameters, 'MiniMax-H3');
      snapshot.nodes[0]!.data.videoMode = 'omni_reference';
      snapshot.inputs = [
        {
          nodeId: 'linked-video',
          role: 'content',
          sortOrder: 0,
          snapshot: {
            id: 'linked-video',
            type: 'video',
            position: { x: 0, y: 0 },
            data: {
              label: 'Linked video',
              mode: 'source',
              mediaType: 'video',
              contentUrl: 'https://assets.example/linked-video.mp4',
              mimeType: 'video/mp4',
            },
          },
        },
      ];
      const before = structuredClone(snapshot);
      const harness = videoHarness(contract);

      await harness.provider.execute({ snapshot, onProviderJob: harness.onProviderJob });

      const body = requestBody(harness.fetchImpl.mock.calls[0]![1]);
      const metadata = body.metadata as {
        vendor_flag: boolean;
        content: Array<Record<string, unknown>>;
      };
      expect(metadata.vendor_flag).toBe(false);
      const videos = metadata.content.filter((item) => item.type === 'video_url');
      expect(videos.map((item) => item.role)).toEqual(['reference_video', 'reference_video']);
      expect(videos.map((item) => (item.video_url as { url: string }).url).sort()).toEqual([
        'https://assets.example/linked-video.mp4',
        'https://assets.example/parameter-video.mp4',
      ]);
      expect(snapshot).toEqual(before);
    },
  );

  it('未知模型保留 metadata.content 的显式供应商媒体角色', async () => {
    const snapshot = snapshotFor(
      'video',
      {
        metadata: {
          content: [
            {
              type: 'video_url',
              role: 'vendor_motion',
              video_url: { url: 'https://assets.example/vendor-video.mp4' },
            },
          ],
        },
      },
      'future/vendor-video',
    );
    const harness = videoHarness('newapi-video-v1');

    await harness.provider.execute({ snapshot, onProviderJob: harness.onProviderJob });

    expect(requestBody(harness.fetchImpl.mock.calls[0]![1])).toMatchObject({
      metadata: {
        content: [
          {
            type: 'video_url',
            role: 'vendor_motion',
            video_url: { url: 'https://assets.example/vendor-video.mp4' },
          },
        ],
      },
    });
  });

  it.each(['legacy-v1', 'newapi-video-v1', 'newapi-unified-v1'] as const)(
    '%s 收到 unsupported video_url role 400 时不重试或切换创建路径',
    async (contract) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: 'new_api_error', message: 'unsupported video_url role' },
          }),
          {
            status: 400,
            headers: {
              'content-type': 'application/json',
              'x-request-id': 'synthetic-video-role-request',
            },
          },
        ),
      );
      const provider = new NewApiVideoProvider({
        baseUrl: 'https://newapi.example/v1',
        apiKey: 'synthetic-parameter-test-key',
        videoContract: contract,
        fetchImpl,
      });

      const error = await provider
        .execute({
          snapshot: snapshotFor('video', {}, 'MiniMax-H3'),
          onProviderJob: vi.fn(),
        })
        .catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        status: 400,
        code: 'new_api_error',
        requestId: 'synthetic-video-role-request',
        retryable: false,
      });
      expect(String(error)).toContain('unsupported video_url role');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0]![1]?.method).toBe('POST');
    },
  );
});

describe('非图片参数的出站字段', () => {
  it('文本保留采样、长度、惩罚、随机种子和格式，推理别名只生成一个字段', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ choices: [{ message: { content: 'Synthetic text' } }] }),
      );
    const parameters = {
      prompt: 'Return a short description.',
      temperature: 0,
      top_p: 0.9,
      max_tokens: 128,
      presence_penalty: -0.5,
      frequency_penalty: 0.5,
      seed: 0,
      stop: ['END'],
      response_format: { type: 'json_object' },
      inferenceStrength: ' high ',
      reasoning_effort: 'high',
      n: 1,
      stream: false,
    };
    await standardProvider(fetchImpl).execute({ snapshot: snapshotFor('text', parameters) });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://newapi.example/v1/chat/completions');
    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      temperature: 0,
      top_p: 0.9,
      max_tokens: 128,
      presence_penalty: -0.5,
      frequency_penalty: 0.5,
      seed: 0,
      stop: ['END'],
      response_format: { type: 'json_object' },
      reasoning_effort: 'high',
      n: 1,
      stream: false,
      model: 'synthetic-text',
      messages: [{ role: 'user', content: 'Return a short description.' }],
    });
    expect(parameters.inferenceStrength).toBe(' high ');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    { voice: 'alloy', speed: 0.25, response_format: 'mp3' },
    { voice: 'echo', speed: 0.5, response_format: 'opus' },
    { voice: 'fable', speed: 1, response_format: 'aac' },
    { voice: 'onyx', speed: 1.234, response_format: 'flac' },
    { voice: 'nova', speed: 2, response_format: 'wav' },
    { voice: 'shimmer', speed: 4, response_format: 'pcm' },
  ])('TTS 精确传递 $voice / $speed / $response_format', async (parameters) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(new Uint8Array([0, 1]), {
        headers: { 'content-type': 'application/octet-stream' },
      }),
    );
    const snapshot = snapshotFor('audio', {
      ...parameters,
      input: 'Read this sentence.',
      inferenceStrength: 'high',
    });
    await standardProvider(fetchImpl).execute({ snapshot });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://newapi.example/v1/audio/speech');
    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      ...parameters,
      model: 'synthetic-audio',
      input: 'Read this sentence.',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(['legacy-v1', 'newapi-video-v1'] as const)(
    '%s 保留时长、分辨率、像素尺寸、质量和比例的别名值',
    async (contract) => {
      const { provider, fetchImpl, onProviderJob } = videoHarness(contract);
      const parameters = {
        durationSeconds: '8',
        videoResolution: '720p',
        videoSize: '1280x720',
        videoQuality: 'high',
        aspectRatio: '16:9',
        inferenceStrength: 'high',
      };
      await provider.execute({ snapshot: snapshotFor('video', parameters), onProviderJob });
      expect(fetchImpl.mock.calls[0]?.[0]).toBe(
        `https://newapi.example/v1/${contract === 'legacy-v1' ? 'videos/generations' : 'videos'}`,
      );
      expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
        model: 'synthetic-video',
        prompt: 'Describe a calm coastal scene.',
        duration: 8,
        ...(contract === 'newapi-video-v1' ? { seconds: '8' } : {}),
        resolution: '720p',
        size: '1280x720',
        quality: 'high',
        aspect_ratio: '16:9',
      });
      expect(parameters.durationSeconds).toBe('8');
      expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    },
  );

  it.each([
    { duration: 8 },
    { duration: '8' },
    { seconds: 8 },
    { seconds: '8' },
    { durationSeconds: '8' },
    { duration: 8, seconds: '8', durationSeconds: 8 },
    { duration: 8, seconds: '10', durationSeconds: 12 },
  ])('GlobalStore 经 NewAPI 创建时只发 duration，避免渠道时长冲突 %#', async (parameters) => {
    const snapshot = snapshotFor('video', parameters, 'sd_2.0_special');
    const original = structuredClone(snapshot);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      if (init?.method === 'POST') {
        const body = requestBody(init);
        if ('duration' in body && 'seconds' in body) {
          return Response.json(
            { error: { code: 'new_api_error', message: 'duration conflicts with seconds' } },
            { status: 400 },
          );
        }
        return jsonResponse({ id: 'synthetic-task', status: 'queued' });
      }
      return jsonResponse({
        id: 'synthetic-task',
        status: 'completed',
        video: { url: 'https://cdn.example/synthetic.mp4' },
      });
    });
    const provider = new NewApiVideoProvider({
      baseUrl: 'https://newapi.example/v1',
      apiKey: 'synthetic-parameter-test-key',
      videoContract: 'newapi-video-v1',
      pollIntervalMs: 0,
      maxPollAttempts: 1,
      fetchImpl,
    });

    const result = await provider.execute({ snapshot, onProviderJob: vi.fn() });

    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      model: 'sd_2.0_special',
      prompt: 'Describe a calm coastal scene.',
      duration: 8,
    });
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['https://newapi.example/v1/videos', 'POST'],
      ['https://newapi.example/v1/videos/synthetic-task', 'GET'],
    ]);
    expect(result.output).toMatchObject({ kind: 'url', url: 'https://cdn.example/synthetic.mp4' });
    expect(snapshot).toEqual(original);
  });

  it.each([
    'sd_2.0_special',
    'sd_2.0_fast_special',
    'sd_2.0_mini_special',
    'sd_2.0_discount',
    'sd_2.0_fast_discount',
    'sd_2.0_mini_discount',
    'sd_2.5_special',
    'sd_2.5_discount',
    'seedance_2.0_nsfw_c1',
    'veo3.1-fast',
    'wan3.0',
    'wan3.0-Prime',
    'grok_video',
    'grok_1.5',
    'omni_720P',
  ])('已知 GlobalStore 型号 %s 不附加 seconds，仍保留扩展字段', async (model) => {
    const { provider, fetchImpl, onProviderJob } = videoHarness('newapi-video-v1');
    const duration = model === 'omni_720P' ? 10 : 8;
    await provider.execute({
      snapshot: snapshotFor(
        'video',
        { duration, aspectRatio: '16:9', videoResolution: '720p', seed: 0, generate_audio: false },
        model,
      ),
      onProviderJob,
    });
    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      model,
      prompt: 'Describe a calm coastal scene.',
      duration,
      aspect_ratio: '16:9',
      resolution: '720p',
      seed: 0,
      generate_audio: false,
    });
  });

  it.each(['sd_2.0_special-custom', 'custom-sd_2.0_special'])(
    '相似型号 %s 不自动套用 GlobalStore 时长规则',
    async (model) => {
      const { provider, fetchImpl, onProviderJob } = videoHarness('newapi-video-v1');
      await provider.execute({
        snapshot: snapshotFor('video', { duration: 8 }, model),
        onProviderJob,
      });
      expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toMatchObject({
        duration: 8,
        seconds: '8',
      });
    },
  );

  it.each([
    { duration: 8, seconds: '10' },
    { resolution: '720p', videoResolution: '1080p' },
    { size: '1280x720', videoSize: '720x1280' },
    { quality: 'high', videoQuality: 'low' },
    { aspect_ratio: '16:9', aspectRatio: '9:16' },
  ])('视频冲突别名由显式字段优先并交给上游处理 %#', async (parameters) => {
    const { provider, fetchImpl, onProviderJob } = videoHarness('newapi-video-v1');
    await provider.execute({ snapshot: snapshotFor('video', parameters), onProviderJob });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(onProviderJob).toHaveBeenCalled();
    const body = requestBody(fetchImpl.mock.calls[0]?.[1]);
    expect(body).toMatchObject({
      model: 'synthetic-video',
      prompt: 'Describe a calm coastal scene.',
    });
    if ('duration' in parameters) expect(body).toMatchObject({ duration: 8, seconds: '8' });
    if ('resolution' in parameters)
      expect(body).toMatchObject({ resolution: parameters.resolution });
    if ('size' in parameters) expect(body).toMatchObject({ size: parameters.videoSize });
    if ('quality' in parameters) expect(body).toMatchObject({ quality: parameters.videoQuality });
    if ('aspect_ratio' in parameters)
      expect(body).toMatchObject({ aspect_ratio: parameters.aspect_ratio });
    const aliases = ['videoResolution', 'videoSize', 'videoQuality', 'aspectRatio'];
    if (!('duration' in parameters)) aliases.push('seconds');
    for (const alias of aliases) {
      expect(body).not.toHaveProperty(alias);
    }
  });

  it('统一视频合同保留小数时长、显式宽高、帧率和零随机种子', async () => {
    const { provider, fetchImpl, onProviderJob } = videoHarness('newapi-unified-v1');
    const parameters = {
      duration: 5.5,
      width: 720,
      height: 1280,
      fps: 24,
      seed: 0,
      n: 1,
      response_format: 'url',
      user: 'synthetic-user',
    };
    await provider.execute({ snapshot: snapshotFor('video', parameters), onProviderJob });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://newapi.example/v1/video/generations');
    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      model: 'synthetic-video',
      prompt: 'Describe a calm coastal scene.',
      ...parameters,
    });
  });

  it.each([
    { model: 'wan3.0-video', resolution: '1080P', expected: '1080P', topLevel: true },
    { model: 'wan3.0-video-prime', resolution: '720P', expected: '720P', topLevel: true },
    { model: 'MiniMax-H3', resolution: '768P', expected: '768P', topLevel: false },
    { model: 'minimax-h3', resolution: '1080P', expected: '1080P', topLevel: false },
    { model: 'wan3.0-video', resolution: '4k', expected: '4K', topLevel: true },
    { model: 'MiniMax-H3', resolution: '2k', expected: '2K', topLevel: false },
    { model: 'seedance-2-0-official', resolution: '4K', expected: '4k', topLevel: false },
    { model: 'seedance-2-0-fast-official', resolution: '720P', expected: '720p', topLevel: false },
    {
      model: 'doubao-seedance-2-5-260628',
      resolution: '1080P',
      expected: '1080p',
      topLevel: false,
    },
  ])('$model 按已实现插件合同写入清晰度、比例与秒数（$resolution）', async (testCase) => {
    const { provider, fetchImpl, onProviderJob } = videoHarness('newapi-video-v1');
    await provider.execute({
      snapshot: snapshotFor(
        'video',
        { durationSeconds: '8', videoResolution: testCase.resolution, aspectRatio: '9:16' },
        testCase.model,
      ),
      onProviderJob,
    });
    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      model: testCase.model,
      prompt: 'Describe a calm coastal scene.',
      seconds: '8',
      duration: 8,
      ...(testCase.topLevel
        ? { resolution: testCase.expected, ratio: '9:16', metadata: { input: { media: [] } } }
        : {
            metadata: {
              content: [{ type: 'text', text: 'Describe a calm coastal scene.' }],
              resolution: testCase.expected,
              ratio: '9:16',
            },
          }),
    });
  });

  it('Wan 负向提示仅由已校验连线写入 metadata.input.negative_prompt', async () => {
    const { provider, fetchImpl, onProviderJob } = videoHarness('newapi-video-v1');
    const snapshot = snapshotFor('video', { duration: 8 }, 'wan3.0-video');
    snapshot.inputs.push({
      nodeId: 'negative',
      role: 'negativePrompt',
      sortOrder: 0,
      snapshot: {
        id: 'negative',
        type: 'text',
        position: { x: 0, y: 0 },
        data: { label: 'Negative', mediaType: 'text', mode: 'source', prompt: 'No captions.' },
      },
    });
    await provider.execute({ snapshot, onProviderJob });
    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      model: 'wan3.0-video',
      prompt: 'Describe a calm coastal scene.',
      seconds: '8',
      duration: 8,
      resolution: '720P',
      ratio: '16:9',
      metadata: { input: { media: [], negative_prompt: 'No captions.' } },
    });
  });
});

describe('Seedance 视频清晰度序列化', () => {
  describe.each(['seedance-2-0-official', 'doubao-seedance-2-5-260628'])('%s', (model) => {
    it.each([
      ['4K', '4k'],
      ['2K', '2k'],
      ['360p', '360p'],
      ['1440p', '1440p'],
      ['2160p', '2160p'],
    ])('标准视频请求将 %s 发送为 %s', async (resolution, expected) => {
      const { provider, fetchImpl, onProviderJob } = videoHarness('newapi-video-v1');
      const snapshot = snapshotFor(
        'video',
        { resolution, aspectRatio: '9:16', duration: 8 },
        model,
      );

      await provider.execute({ snapshot, onProviderJob });

      expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
        ['https://newapi.example/v1/videos', 'POST'],
        ['https://newapi.example/v1/videos/synthetic-task', 'GET'],
      ]);
      expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
        model,
        prompt: 'Describe a calm coastal scene.',
        seconds: '8',
        duration: 8,
        metadata: {
          content: [{ type: 'text', text: 'Describe a calm coastal scene.' }],
          resolution: expected,
          ratio: '9:16',
        },
      });
      expect(snapshot.parameters).toStrictEqual({ resolution, aspectRatio: '9:16', duration: 8 });
    });
  });
});

describe.each([
  ['2K', '2k'],
  ['4K', '4k'],
])('S4 Seedance 视频清晰度 %s → %s', (resolution, expected) => {
  const prompt = 'Describe a calm coastal scene.';
  const content = [{ type: 'text', text: prompt }];

  it.each([
    {
      name: '标准版旧协议顶层清晰度',
      contract: 'legacy-v1',
      model: 'doubao-seedance-2-0-260128',
      path: '/videos/generations',
      parameters: { resolution, duration: 8, aspectRatio: '9:16' },
      expectedFields: { resolution: expected, aspect_ratio: '9:16' },
    },
    {
      name: 'Moon 2.5 官方别名的 metadata 清晰度',
      contract: 'newapi-video-v1',
      model: 'seedance-2-5-official',
      path: '/videos',
      parameters: { resolution, duration: 8, aspectRatio: '9:16' },
      expectedFields: { seconds: '8', metadata: { content, resolution: expected, ratio: '9:16' } },
    },
    {
      name: '标准版显式 metadata 覆盖映射清晰度',
      contract: 'newapi-video-v1',
      model: 'doubao-seedance-2-5-260628',
      path: '/videos',
      parameters: {
        resolution: '1080p',
        duration: 8,
        aspectRatio: '9:16',
        metadata: { resolution, vendor_flag: false },
      },
      expectedFields: {
        seconds: '8',
        metadata: { content, resolution: expected, ratio: '9:16', vendor_flag: false },
      },
    },
  ] as const)('$name', async ({ contract, model, path, parameters, expectedFields }) => {
    const { provider, fetchImpl, onProviderJob } = videoHarness(contract);
    const snapshot = snapshotFor('video', parameters, model);
    const original = structuredClone(snapshot);

    await provider.execute({ snapshot, onProviderJob });

    const posts = fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.[0]).toBe(`https://newapi.example/v1${path}`);
    expect(requestBody(posts[0]?.[1])).toEqual({ model, prompt, duration: 8, ...expectedFields });
    expect(snapshot).toStrictEqual(original);
  });
});

describe('Moon H3 必填时长', () => {
  it.each([
    { duration: 10 },
    { duration: ' 10 ' },
    { seconds: '10' },
    { durationSeconds: ' 10 ' },
    { duration: undefined, seconds: '10' },
    { duration: 10, seconds: ' 10 ', durationSeconds: 10 },
  ])('合法别名归一为 10 秒且不回写原参数 %#', async (durationParameters) => {
    const { provider, fetchImpl, onProviderJob } = videoHarness('newapi-video-v1');
    const snapshot = snapshotFor(
      'video',
      { resolution: '480p', aspectRatio: '16:9', ...durationParameters },
      'minimax-h3',
    );
    const before = structuredClone(snapshot);
    await provider.execute({ snapshot, onProviderJob });
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://newapi.example/v1/videos');
    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      model: 'minimax-h3',
      prompt: 'Describe a calm coastal scene.',
      seconds: '10',
      duration: 10,
      metadata: {
        content: [{ type: 'text', text: 'Describe a calm coastal scene.' }],
        resolution: '480P',
        ratio: '16:9',
      },
    });
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(snapshot).toEqual(before);
  });

  it.each([
    { model: 'MiniMax-H3', contract: 'newapi-video-v1' },
    { model: 'synthetic-video', contract: 'newapi-video-v1' },
    { model: 'synthetic-video', contract: 'legacy-v1' },
    { model: 'synthetic-video', contract: 'newapi-unified-v1' },
  ] as const)('$model / $contract 保留省略时长的原合同', async ({ model, contract }) => {
    const { provider, fetchImpl, onProviderJob } = videoHarness(contract);
    const snapshot = snapshotFor('video', {}, model);
    const before = structuredClone(snapshot);
    await provider.execute({ snapshot, onProviderJob });
    const body = requestBody(fetchImpl.mock.calls[0]?.[1]);
    expect(body).not.toHaveProperty('duration');
    expect(body).not.toHaveProperty('seconds');
    expect(snapshot).toEqual(before);
  });
});

describe('非图片参数的别名与单项输出兼容', () => {
  it.each([
    { inferenceStrength: 'high', reasoning_effort: 'high' },
    { inferenceStrength: ' high ', reasoning_effort: ' high ' },
    { inferenceStrength: '\thigh\n', reasoning_effort: 'high' },
    { inferenceStrength: 'high' },
    { reasoning_effort: 'high' },
    { inferenceStrength: '  ', reasoning_effort: 'high' },
    { inferenceStrength: 'high', reasoning_effort: '  ' },
  ])('相同推理别名和首尾空格保持兼容 %#', async (parameters) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ choices: [{ message: { content: 'Synthetic text' } }] }),
      );
    const original = { ...parameters };
    await standardProvider(fetchImpl).execute({ snapshot: snapshotFor('text', parameters) });
    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      reasoning_effort: 'high',
      model: 'synthetic-text',
      messages: [{ role: 'user', content: 'Describe a calm coastal scene.' }],
    });
    expect(parameters).toEqual(original);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(['low', 'high', 'xhigh', 'max'])(
    '推理档位 %s 按原值映射到请求，不受模型枚举限制',
    async (effort) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({ choices: [{ message: { content: 'Synthetic text' } }] }),
        );
      await standardProvider(fetchImpl).execute({
        snapshot: snapshotFor('text', {
          inferenceStrength: ` ${effort} `,
          reasoning_effort: effort,
        }),
      });
      expect(requestBody(fetchImpl.mock.calls[0]?.[1]).reasoning_effort).toBe(effort);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it.each([{}, { n: 1 }, { stream: false }, { n: 1, stream: false }])(
    '显式或省略单项非流式参数都只创建一次请求 %#',
    async (parameters) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({ choices: [{ message: { content: 'Synthetic text' } }] }),
        );
      const result = await standardProvider(fetchImpl).execute({
        snapshot: snapshotFor('text', parameters),
      });
      expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
        ...parameters,
        model: 'synthetic-text',
        messages: [{ role: 'user', content: 'Describe a calm coastal scene.' }],
      });
      expect(result.output).toMatchObject({ kind: 'text', text: 'Synthetic text' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { prompt: 'Read this sentence.', input: 'Read this sentence.' },
    { prompt: '  Read this sentence.  ', input: 'Read this sentence.' },
    { prompt: 'Read this sentence.', input: '\tRead this sentence.\n' },
  ])('TTS 同值正文别名与首尾空格保持兼容 %#', async (parameters) => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0, 1]), { headers: { 'content-type': 'audio/mpeg' } }),
      );
    const original = { ...parameters };
    await standardProvider(fetchImpl).execute({
      snapshot: snapshotFor('audio', { ...parameters, voice: 'nova' }),
    });
    expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
      voice: 'nova',
      model: 'synthetic-audio',
      input: 'Read this sentence.',
    });
    expect(parameters).toEqual(original);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('非图片参数的静默覆盖与未实现输出回归', () => {
  it('文本推理强度别名冲突不能静默覆写供应商字段', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ choices: [{ message: { content: 'Synthetic text' } }] }),
      );
    await expect(
      standardProvider(fetchImpl).execute({
        snapshot: snapshotFor('text', { inferenceStrength: 'high', reasoning_effort: 'low' }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PROVIDER_PARAMETER', retryable: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    {
      choices: [
        { message: { content: 'First choice' } },
        { message: { content: 'Second choice' } },
      ],
    },
    { choices: [{ text: 'First choice' }, { text: 'Second choice' }] },
  ])('多候选响应保留请求身份、拒绝归档且不重试 %#', async ({ choices }) => {
    const response = jsonResponse({ choices });
    response.headers.set('x-request-id', 'synthetic-create-request');
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
    const reportProgress = vi.fn();
    await expect(
      standardProvider(fetchImpl).execute({ snapshot: snapshotFor('text', {}), reportProgress }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_OUTPUT_CARDINALITY_UNSUPPORTED',
      retryable: false,
      requestId: 'synthetic-create-request',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(reportProgress).not.toHaveBeenCalled();
  });
});

describe('显式推理参数类型不会被别名吞掉', () => {
  it.each([null, false, 42, {}, []])('原生字段为 %j 时拒绝用别名覆盖', async (reasoning_effort) => {
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(
      standardProvider(fetchImpl).execute({
        snapshot: snapshotFor('text', { inferenceStrength: 'high', reasoning_effort }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_PROVIDER_PARAMETER', retryable: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([null, false, 42])(
    '推理强度别名类型 %j 不阻断请求，保留原生消息合同',
    async (inferenceStrength) => {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'Synthetic text' } }] }));
      await standardProvider(fetchImpl).execute({
        snapshot: snapshotFor('text', { inferenceStrength }),
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(requestBody(fetchImpl.mock.calls[0]?.[1])).toEqual({
        model: 'synthetic-text',
        messages: [{ role: 'user', content: 'Describe a calm coastal scene.' }],
      });
    },
  );
  it('单独的原生 null 保持原合同，不擅自改成 high', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ choices: [{ message: { content: 'Synthetic text' } }] }));
    await standardProvider(fetchImpl).execute({
      snapshot: snapshotFor('text', { reasoning_effort: null }),
    });
    expect(requestBody(fetchImpl.mock.calls[0]?.[1]).reasoning_effort).toBeNull();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
