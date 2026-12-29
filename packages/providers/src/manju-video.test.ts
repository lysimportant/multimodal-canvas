import type { RequestPromptRecord, RunInputSnapshot, RunSnapshot } from '@multimodal-canvas/domain';
import { describe, expect, it, vi } from 'vitest';
import { NewApiVideoProvider } from './index.js';

function reference(
  mediaType: 'image' | 'video' | 'audio',
  version: number,
  sortOrder: number,
): RunInputSnapshot {
  const assetId = `asset-${mediaType}`;
  const nodeId = `${assetId}-v${version}`;
  return {
    nodeId,
    sourceAssetId: assetId,
    sourceAssetVersion: version,
    sortOrder,
    role:
      mediaType === 'image' ? 'referenceImage' : mediaType === 'video' ? 'content' : 'audioTrack',
    snapshot: {
      id: nodeId,
      type: mediaType,
      position: { x: 0, y: 0 },
      data: {
        assetId,
        label: nodeId,
        mediaType,
        mode: 'source',
        mimeType: { image: 'image/png', video: 'video/mp4', audio: 'audio/mpeg' }[mediaType],
        contentUrl: `https://assets.invalid/${nodeId}`,
      },
    },
  };
}

function snapshotFor(modelAlias = 'seedance-2.5'): RunSnapshot {
  return {
    modelAlias,
    projectId: 'manju-test',
    canvasRevision: 1,
    targetNodeId: 'target',
    submittedAt: '2026-12-14T00:00:00.000Z',
    parameters: { duration: 8, ratio: '9:16', resolution: '1080p' },
    nodes: [
      {
        id: 'target',
        type: 'video',
        position: { x: 0, y: 0 },
        data: {
          label: '视频',
          mode: 'generate',
          mediaType: 'video',
          videoMode: 'omni_reference',
          prompt: '镜头向前移动。',
        },
      },
    ],
    edges: [],
    inputs: [],
  };
}

function harness() {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id: 'task', status: 'queued' }))
    .mockResolvedValueOnce(
      Response.json({
        id: 'task',
        status: 'completed',
        video: { url: 'https://cdn.invalid/a.mp4' },
      }),
    );
  const provider = new NewApiVideoProvider({
    baseUrl: 'https://newapi.invalid/v1',
    apiKey: 'synthetic',
    videoContract: 'newapi-video-v1',
    fetchImpl,
    pollIntervalMs: 0,
    maxPollAttempts: 1,
  });
  const records: RequestPromptRecord[] = [];
  async function send(snapshot: RunSnapshot) {
    await provider.execute({
      snapshot,
      runId: 'manju-test',
      onProviderJob: vi.fn(),
      onRequestPrompt: (record) => {
        records.push(record);
      },
    });
    const posts = fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(records).toHaveLength(1);
    return JSON.parse(String(posts[0]![1]!.body)) as Record<string, unknown>;
  }
  return { send, fetchImpl, records };
}

describe('Manju seedance-2.5 / newapi-video-v1', () => {
  it.each(['output', 'data.output', 'preferred', 'same-origin'])(
    '完成结果 %s 只将独立 HTTPS 视频地址交给归档器，保留原地址优先级',
    async (shape) => {
      const direct = 'https://media.example.com/clip.mp4?sign=synthetic&expires=1999999999';
      const preferred = 'https://media.example.com/primary.mp4';
      const output = { url: shape === 'same-origin' ? 'https://newapi.invalid/other' : direct };
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ id: 'task', status: 'queued' }))
        .mockResolvedValueOnce(
          Response.json({
            id: 'task',
            status: 'completed',
            ...(shape === 'preferred' ? { url: preferred } : {}),
            ...(shape === 'data.output' ? { data: { output } } : { output }),
          }),
        );
      const provider = new NewApiVideoProvider({
        baseUrl: 'https://newapi.invalid/v1',
        apiKey: 'synthetic',
        videoContract: 'newapi-video-v1',
        videoContentDelivery: 'url',
        fetchImpl,
        pollIntervalMs: 0,
        maxPollAttempts: 1,
      });
      const onProviderJob = vi.fn();
      const execution = await provider.execute({
        snapshot: snapshotFor(),
        runId: 'manju-test',
        onProviderJob,
      });
      const url =
        shape === 'same-origin'
          ? 'https://newapi.invalid/v1/videos/task/content'
          : shape === 'preferred'
            ? preferred
            : direct;
      expect(execution.output).toMatchObject({ kind: 'url', url });
      expect(provider.archiveContentHeaders(direct)).toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(
        JSON.stringify([execution.result, execution.providerJob, onProviderJob.mock.calls]),
      ).not.toContain(direct);
    },
  );

  it('长中文提示词只发送一次，按类型发送字符串数组并记录对应固定版本和顺序', async () => {
    const snapshot = snapshotFor();
    const prompt = '沿山路缓慢前行，远处云海逐渐散开。'.repeat(100) + '镜头停在山顶。';
    snapshot.nodes[0]!.data.prompt = prompt;
    snapshot.parameters = { seconds: '8', aspectRatio: '9:16', resolution: '1080p' };
    // 输入顺序与冻结顺序不同；同一素材的不同版本均须保留。
    snapshot.inputs = [
      reference('video', 2, 4),
      reference('audio', 3, 5),
      reference('image', 1, 3),
      reference('audio', 6, 0),
      reference('image', 4, 1),
      reference('video', 5, 2),
    ];
    const inputs = structuredClone(snapshot.inputs);
    const { send, records } = harness();
    const body = await send(snapshot);
    expect(body).toEqual({
      model: 'seedance-2.5',
      prompt,
      duration: 8,
      ratio: '9:16',
      resolution: '1080p',
      reference_images: [
        'https://assets.invalid/asset-image-v4',
        'https://assets.invalid/asset-image-v1',
      ],
      reference_videos: [
        'https://assets.invalid/asset-video-v5',
        'https://assets.invalid/asset-video-v2',
      ],
      reference_audios: [
        'https://assets.invalid/asset-audio-v6',
        'https://assets.invalid/asset-audio-v3',
      ],
    });
    expect(records[0]!.parts).toEqual([{ order: 0, text: prompt }]);
    const sent = Object.entries(body)
      .filter(([key]) => key.startsWith('reference_'))
      .flatMap(([, urls]) => urls as string[]);
    expect(records[0]!.resources).toEqual(
      sent.map((url, sortOrder) => {
        const input = inputs.find((item) => item.snapshot.data.contentUrl === url)!;
        return expect.objectContaining({
          sortOrder,
          mediaType: input.snapshot.data.mediaType,
          role: input.role,
          assetId: input.sourceAssetId,
          assetVersion: input.sourceAssetVersion,
        });
      }),
    );
  });

  it.each([{ flag: false, note: '自定义' }, { note: '界'.repeat(679) }])(
    '原样保留未超限的自定义 metadata（含 2048 字节边界） %#',
    async (metadata) => {
      const snapshot = snapshotFor();
      snapshot.parameters.metadata = structuredClone(metadata);
      const body = await harness().send(snapshot);
      expect(body.metadata).toEqual(metadata);
      expect(body.duration).toBe(8);
    },
  );

  it('自定义 metadata 按 UTF-8 JSON 超过 2048 字节时在 POST 前明确拒绝，不截断', async () => {
    const metadata = { note: '界'.repeat(679) + '!' };
    expect(new TextEncoder().encode(JSON.stringify(metadata))).toHaveLength(2049);
    const snapshot = snapshotFor();
    snapshot.parameters.metadata = structuredClone(metadata);
    const { send, fetchImpl } = harness();
    await expect(send(snapshot)).rejects.toThrow(/metadata.*2048|2048.*metadata/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['seedance-2.5-preview', 'Seedance-2.5'])('%s 近似别名沿用旧协议', async (alias) => {
    const snapshot = snapshotFor(alias);
    snapshot.inputs = [reference('image', 4, 0)];
    const body = await harness().send(snapshot);
    expect(body).not.toHaveProperty('reference_images');
    expect(body).toMatchObject({
      model: alias,
      seconds: '8',
      metadata: {
        ratio: '9:16',
        resolution: '1080p',
        content: [
          { type: 'text', text: '镜头向前移动。' },
          { type: 'image_url', image_url: { url: 'https://assets.invalid/asset-image-v4' } },
        ],
      },
    });
  });
});
