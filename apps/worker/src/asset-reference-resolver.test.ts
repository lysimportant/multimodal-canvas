import { mkdir, mkdtemp, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaType, RunSnapshot } from '@multimodal-canvas/domain';
import { NewApiProvider, NewApiVideoProvider } from '@multimodal-canvas/providers';
import { verifyProviderAssetAccessToken } from '@multimodal-canvas/credential-crypto';
import { createProviderAssetUrlSignerFromEnvironment } from './provider-asset-url';
import type { ProviderAssetPreflight } from './provider-asset-preflight';
import { createProviderAssetPreflight } from './provider-asset-preflight';
import type {
  AssetReferenceBlobStore,
  AssetReferenceRepository,
  StoredAssetReference,
  StoredAssetVersionReference,
} from './asset-reference-resolver';

type StubJob = {
  id: string;
  data: Record<string, unknown>;
  updateData(data: Record<string, unknown>): Promise<void>;
  updateProgress(progress: unknown): Promise<void>;
};

const bullmqState = vi.hoisted(() => ({
  job: undefined as StubJob | undefined,
  processor: undefined as ((job: StubJob) => Promise<unknown>) | undefined,
}));

vi.mock('bullmq', () => {
  class Queue {
    constructor(..._args: unknown[]) {}
  }

  class Worker {
    constructor(_name: string, processor: (job: StubJob) => Promise<unknown>) {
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
  createAssetReferenceResolverFromEnvironment,
  createHongKongMirrorUrlSignerFromEnvironment,
  S3AssetReferenceBlobStore,
  StoredAssetReferenceResolver,
  type HongKongMirrorUrlSigner,
} from './asset-reference-resolver';
import { createInitialWorkflowState, createNodeRunSnapshot } from './workflow-dag';
import { createVideoUpscaleUpload } from './video-upscale-upload';
import { VideoUpscaleTemporaryFiles } from './video-upscale-temporary-files';
import {
  createAuthorizedTestRunWorker,
  withTestExecutionBindings,
} from './test-execution-fixtures';

const projectId = '123e4567-e89b-42d3-a456-426614174700';
const otherProjectId = '123e4567-e89b-42d3-a456-426614174701';
const userId = '123e4567-e89b-42d3-a456-426614174702';
const otherUserId = '123e4567-e89b-42d3-a456-426614174703';
const textAssetId = '123e4567-e89b-42d3-a456-426614174710';
const imageAssetId = '123e4567-e89b-42d3-a456-426614174711';
const videoAssetId = '123e4567-e89b-42d3-a456-426614174712';

beforeEach(() => {
  bullmqState.job = undefined;
  bullmqState.processor = undefined;
});

/** 在 Worker 捕获队列数据前，为 New API 夹具补齐最终节点形态对应的授权。 */
function createRunWorker(options: Parameters<typeof createAuthorizedTestRunWorker>[0]) {
  const data = bullmqState.job?.data;
  if (data?.provider === 'newapi' && data.snapshot) {
    data.snapshot = withTestExecutionBindings(data.snapshot as RunSnapshot);
  }
  return createAuthorizedTestRunWorker(options);
}

describe('S3 主存储素材读取', () => {
  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', 'postgresql://test:test@127.0.0.1:1/test');
    vi.stubEnv('S3_BUCKET', 'canvas-fixture');
    vi.stubEnv('S3_REGION', 'cn-hongkong');
    vi.stubEnv('S3_ACCESS_KEY', 'synthetic-write-key');
    vi.stubEnv('S3_SECRET_KEY', 'synthetic-write-secret');
    vi.stubEnv('OSS_VIDEO_READ_KEY', 'synthetic-read-key');
    vi.stubEnv('OSS_VIDEO_READ_SECRET', 'synthetic-read-secret');
    vi.stubEnv('S3_PROVIDER_ENDPOINT', undefined);
    vi.stubEnv('RESULT_ASSET_MAX_BYTES', undefined);
    vi.stubEnv('UPLOAD_LOCAL_ROOT', undefined);
    vi.stubEnv('CANVAS_WEB_URL', undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    'https://s3.oss-cn-hongkong.aliyuncs.com',
    'https://s3.oss-cn-hongkong-internal.aliyuncs.com/',
  ])('使用独立读取凭据和虚拟主机访问 %s', async (endpoint) => {
    vi.stubEnv('S3_ENDPOINT', endpoint);
    const { assetReferenceResolver, close } = createAssetReferenceResolverFromEnvironment();
    try {
      const store = (assetReferenceResolver as StoredAssetReferenceResolver)[
        'blobStore'
      ] as S3AssetReferenceBlobStore;
      const { config } = store['client'];
      expect(config.forcePathStyle).toBe(false);
      await expect(config.responseChecksumValidation()).resolves.toBe('WHEN_REQUIRED');
      await expect(config.credentials()).resolves.toMatchObject({
        accessKeyId: 'synthetic-read-key',
        secretAccessKey: 'synthetic-read-secret',
      });
      expect(store.createProviderGetUrl).toBeUndefined();
    } finally {
      await close?.();
    }
  });

  it('保留独立 Provider 端点的路径寻址', async () => {
    vi.stubEnv('S3_ENDPOINT', 'https://s3.oss-cn-hongkong.aliyuncs.com');
    vi.stubEnv('S3_PROVIDER_ENDPOINT', 'https://objects.example.com');
    const { assetReferenceResolver, close } = createAssetReferenceResolverFromEnvironment();
    try {
      const store = (assetReferenceResolver as StoredAssetReferenceResolver)[
        'blobStore'
      ] as S3AssetReferenceBlobStore;
      const url = new URL(
        (await store.createProviderGetUrl?.('fixtures/image.png', {
          expiresIn: 30,
          contentType: 'image/png',
        })) ?? '',
      );
      expect(url.origin).toBe('https://objects.example.com');
      expect(url.pathname).toBe('/canvas-fixture/fixtures/image.png');
    } finally {
      await close?.();
    }
  });

  it.each([
    ['cn-hongkong', 'https://s3.oss-cn-hongkong.aliyuncs.com.example.test'],
    ['cn-other', 'https://s3.oss-cn-hongkong.aliyuncs.com'],
  ])('保留其他配置 %s %s 的读取行为', async (region, endpoint) => {
    vi.stubEnv('S3_REGION', region);
    vi.stubEnv('S3_ENDPOINT', endpoint);
    const { assetReferenceResolver, close } = createAssetReferenceResolverFromEnvironment();
    try {
      const store = (assetReferenceResolver as StoredAssetReferenceResolver)[
        'blobStore'
      ] as S3AssetReferenceBlobStore;
      const { config } = store['client'];
      expect(config.forcePathStyle).toBe(true);
      await expect(config.credentials()).resolves.toMatchObject({
        accessKeyId: 'synthetic-write-key',
        secretAccessKey: 'synthetic-write-secret',
      });
    } finally {
      await close?.();
    }
  });

  it.each(['OSS_VIDEO_READ_KEY', 'OSS_VIDEO_READ_SECRET'])(
    '需要完整的香港读取凭据 %s',
    (missingVariable) => {
      vi.stubEnv('S3_ENDPOINT', 'https://s3.oss-cn-hongkong.aliyuncs.com');
      vi.stubEnv(missingVariable, '');
      expect(createAssetReferenceResolverFromEnvironment).toThrow(
        '香港 OSS 主存储需要完整的读取凭据',
      );
    },
  );
});

describe('本地上传原件读取', () => {
  const key = 'uploads/frozen-v2';
  const content = Buffer.from([0, 127, 255]);
  const send = vi.fn(async (_command: GetObjectCommand) => ({
    Body: Object.assign(Readable.from([content]), {
      transformToByteArray: async () => content,
    }),
    ContentLength: content.length,
  }));
  let root: string;
  let objectPath: string;
  let s3: S3AssetReferenceBlobStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'worker-local-upload-'));
    await mkdir(join(root, 'objects', 'uploads'), { recursive: true });
    objectPath = join(root, 'objects', key);
    await writeFile(objectPath, content);
    send.mockClear();
    vi.spyOn(S3Client.prototype, 'send').mockImplementation(send as unknown as S3Client['send']);
    s3 = new S3AssetReferenceBlobStore('canvas', {
      endpoint: 'https://storage.example.test',
      providerEndpoint: 'https://objects.example.com',
      region: 'us-east-1',
      accessKeyId: 'synthetic-access-key',
      secretAccessKey: 'synthetic-secret-key',
      forcePathStyle: true,
    });
  });

  afterEach(async () => {
    vi.mocked(S3Client.prototype.send).mockRestore();
    await s3.close();
    await rm(objectPath, { force: true });
    await rmdir(join(root, 'objects', 'uploads'));
    await rmdir(join(root, 'objects'));
    await rmdir(root);
  });

  function repositoryFor(assetId: string, mediaType: MediaType, mimeType: string) {
    return fixtures({
      assets: [asset(assetId, mediaType, mimeType, content, projectId, userId)],
      versions: [{ assetId, version: 2, sizeBytes: BigInt(content.length), contentKey: key }],
    }).repository;
  }

  it('本地原件优先签本站固定版本链接，原件清理后使用显式 S3 端点', async () => {
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'video',
      role: 'referenceImage',
      assetId: imageAssetId,
      contentUrl: `/v1/assets/${imageAssetId}/versions/2/content`,
      mimeType: 'image/png',
      modelAlias: 'sd2-930-fast',
    });
    const repository = repositoryFor(imageAssetId, 'image', 'image/png');
    const resolver = new StoredAssetReferenceResolver(repository, s3, {
      uploadLocalRoot: root,
      providerAssetUrlSigner: createProviderAssetUrlSignerFromEnvironment({
        CANVAS_WEB_URL: 'https://canvas.example.com',
        API_JWT_SECRET: 'synthetic-site-secret',
      }),
    });
    const local = await resolver.resolve(snapshot, { userId });
    const localUrl = new URL(local.inputs[0]!.snapshot.data.contentUrl!);
    expect(localUrl.origin).toBe('https://canvas.example.com');
    expect(localUrl.pathname).toBe(`/v1/provider-assets/${imageAssetId}/versions/2/content`);
    expect(send).not.toHaveBeenCalled();

    await writeFile(objectPath, Buffer.concat([content, Buffer.from([1])]));
    await expect(resolver.resolve(snapshot, { userId })).rejects.toThrow(
      'content size does not match its metadata',
    );
    expect(send).not.toHaveBeenCalled();

    await unlink(objectPath);
    const remote = await resolver.resolve(snapshot, { userId });
    const remoteUrl = new URL(remote.inputs[0]!.snapshot.data.contentUrl!);
    expect(remoteUrl.origin).toBe('https://objects.example.com');
    expect(remoteUrl.pathname).toBe(`/canvas/${key}`);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0].input).toMatchObject({ Key: key, Range: 'bytes=0-3' });
  });

  it('视频超分从已打开的原件句柄暂存，清理后仍可读取，后续请求回退 S3 Blob', async () => {
    const contentUrl = `/v1/assets/${videoAssetId}/versions/2/content`;
    const snapshot = referenceSnapshot({
      sourceMediaType: 'video',
      targetMediaType: 'video',
      role: 'content',
      assetId: videoAssetId,
      contentUrl,
      mimeType: 'video/mp4',
      modelAlias: '视频超分',
    });
    const resolver = new StoredAssetReferenceResolver(
      repositoryFor(videoAssetId, 'video', 'video/mp4'),
      s3,
      { uploadLocalRoot: root },
    );
    const temporaryFiles = new VideoUpscaleTemporaryFiles(root);
    try {
      const write = temporaryFiles.write.bind(temporaryFiles);
      const removeBeforeReading = vi
        .spyOn(temporaryFiles, 'write')
        .mockImplementationOnce(async (source, expectedSize, mimeType, signal) => {
          await unlink(objectPath);
          return write(source, expectedSize, mimeType, signal);
        });
      const upscaleFiles = new Map<string, Blob>();
      await resolver.resolve(snapshot, { userId, upscaleFiles, temporaryFiles });
      const localFile = upscaleFiles.get(contentUrl)!;
      expect(removeBeforeReading).toHaveBeenCalledOnce();
      expect(localFile.type).toBe('video/mp4');
      expect(Buffer.from(await localFile.arrayBuffer())).toEqual(content);
      expect(send).not.toHaveBeenCalled();

      upscaleFiles.clear();
      await resolver.resolve(snapshot, { userId, upscaleFiles, temporaryFiles });
      expect(Buffer.from(await upscaleFiles.get(contentUrl)!.arrayBuffer())).toEqual(content);
      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0]?.[0].input).toMatchObject({ Key: key, Range: 'bytes=0-3' });
    } finally {
      await temporaryFiles.close();
    }
  });
});

describe('StoredAssetReferenceResolver', () => {
  it('从 S3 冻结对象限流写入文件，不调用全量响应读取方法', async () => {
    const bytes = Buffer.from([0, 127, 255]);
    const body = Object.assign(Readable.from([bytes]), { transformToByteArray: vi.fn() });
    const send = vi.fn(
      async (_command: GetObjectCommand, _options?: { abortSignal: AbortSignal }) => ({
        Body: body,
        ContentLength: bytes.length,
      }),
    );
    const mockClient = vi
      .spyOn(S3Client.prototype, 'send')
      .mockImplementation(send as unknown as S3Client['send']);
    const adapter = new S3AssetReferenceBlobStore('synthetic-bucket');
    const temporaryFiles = new VideoUpscaleTemporaryFiles();
    try {
      const signal = new AbortController().signal;
      const file = await adapter.getBlob(
        'synthetic-frozen-key',
        4,
        'video/mp4',
        signal,
        temporaryFiles,
      );
      expect(file?.size).toBe(bytes.length);
      expect(Buffer.from(await file!.arrayBuffer())).toEqual(bytes);
      expect(body.transformToByteArray).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(GetObjectCommand), {
        abortSignal: signal,
      });
      const [command] = send.mock.calls[0]!;
      expect(command.input).toMatchObject({ Key: 'synthetic-frozen-key', Range: 'bytes=0-3' });
    } finally {
      mockClient.mockRestore();
      await adapter.close();
      await temporaryFiles.close();
    }
  });

  it.each([3, 4])('核对存储 Blob 的实际字节数 %d，再发布冻结路径', async (size) => {
    const content = Buffer.from([0, 127, 255]);
    const source = asset(videoAssetId, 'video', 'video/mp4', content, projectId);
    const { repository, blobStore } = fixtures({ assets: [source] });
    const file = new Blob([new Uint8Array(size)], { type: 'video/mp4' });
    const getBlob = vi.fn(async () => file);
    blobStore.getBlob = getBlob;
    const readFile = vi.spyOn(file, 'arrayBuffer');
    const snapshot = referenceSnapshot({
      assetId: videoAssetId,
      sourceMediaType: 'video',
      targetMediaType: 'video',
      role: 'content',
      modelAlias: '视频超分',
    });
    const upscaleFiles = new Map<string, Blob>();
    const signal = new AbortController().signal;
    const resolution = new StoredAssetReferenceResolver(repository, blobStore).resolve(snapshot, {
      userId,
      upscaleFiles,
      signal,
    });
    const path = `/v1/assets/${videoAssetId}/versions/1/content`;
    if (size === content.length) {
      await expect(resolution).resolves.toMatchObject({
        inputs: [{ snapshot: { data: { contentUrl: path } } }],
      });
      expect(upscaleFiles.get(path)).toBe(file);
    } else {
      await expect(resolution).rejects.toThrow('content size does not match its metadata');
      expect(upscaleFiles.size).toBe(0);
    }
    expect(getBlob).toHaveBeenCalledExactlyOnceWith(source.contentKey, 4, 'video/mp4', signal);
    expect(blobStore.get).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  });

  it('reads a frozen video marked as exactly 200 MiB by the blob adapter', async () => {
    const limit = 200 * 1024 * 1024;
    const content = Buffer.from('fixture');
    // 模拟存储返回的字节长度，不在测试进程分配 200 MiB 或转换大型 base64。
    Object.defineProperty(content, 'byteLength', { value: limit });
    const { repository, blobStore } = fixtures({
      assets: [asset(videoAssetId, 'video', 'video/mp4', content, projectId)],
    });
    blobStore.get.mockResolvedValueOnce(content);
    const snapshot = referenceSnapshot({
      assetId: videoAssetId,
      sourceMediaType: 'video',
      targetMediaType: 'video',
      role: 'content',
      modelAlias: '视频超分',
    });

    const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
      snapshot,
    );
    expect(blobStore.get).toHaveBeenCalledExactlyOnceWith('objects/video-current', limit + 1);
    expect(hydrated.inputs[0]?.snapshot.data.contentUrl).toBe(
      `data:video/mp4;base64,${content.toString('base64')}`,
    );
  });

  it.each([
    ['video', 'video/mp4', videoAssetId, 200 * 1024 * 1024, undefined],
    ['image', 'image/png', imageAssetId, 50 * 1024 * 1024, undefined],
    ['video', 'video/mp4', videoAssetId, 4, 4],
  ] as const)(
    'rejects a %s fixed version one byte over the applicable limit before reading it',
    async (mediaType, mimeType, assetId, limit, maxBytes) => {
      const content = Buffer.from('12345');
      const { repository, blobStore } = fixtures({
        assets: [
          {
            ...asset(assetId, mediaType, mimeType, content, projectId),
            sizeBytes: BigInt(limit + 1),
          },
        ],
      });
      const snapshot = referenceSnapshot({
        assetId,
        sourceMediaType: mediaType,
        targetMediaType: 'video',
        role: mediaType === 'video' ? 'content' : 'firstFrame',
        modelAlias: mediaType === 'video' ? '视频超分' : 'ordinary-video-model',
      });

      await expect(
        new StoredAssetReferenceResolver(repository, blobStore, { maxBytes }).resolve(snapshot),
      ).rejects.toThrow(`exceeds the ${limit}-byte limit`);
      expect(blobStore.get).not.toHaveBeenCalled();
    },
  );

  it('rejects a returned frozen video larger than its claimed 200 MiB size', async () => {
    const limit = 200 * 1024 * 1024;
    const content = Buffer.from('fixture');
    Object.defineProperty(content, 'byteLength', { value: limit + 1 });
    const { repository, blobStore } = fixtures({
      assets: [
        {
          ...asset(videoAssetId, 'video', 'video/mp4', content, projectId),
          sizeBytes: BigInt(limit),
        },
      ],
    });
    blobStore.get.mockResolvedValueOnce(content);
    const snapshot = referenceSnapshot({
      assetId: videoAssetId,
      sourceMediaType: 'video',
      targetMediaType: 'video',
      role: 'content',
      modelAlias: '视频超分',
    });

    await expect(
      new StoredAssetReferenceResolver(repository, blobStore).resolve(snapshot),
    ).rejects.toThrow(`exceeds the ${limit}-byte limit`);
    expect(blobStore.get).toHaveBeenCalledExactlyOnceWith('objects/video-current', limit + 1);
  });

  it.each(['https://media.example.invalid/unowned.mp4', 'data:video/mp4;base64,YWJj'])(
    'rejects a video upscale input without a frozen asset: %s',
    async (contentUrl) => {
      const snapshot = referenceSnapshot({
        assetId: videoAssetId,
        sourceMediaType: 'video',
        targetMediaType: 'video',
        role: 'content',
        modelAlias: '视频超分',
        contentUrl,
      });
      const input = snapshot.inputs[0]!;
      delete input.sourceAssetId;
      delete input.snapshot.data.assetId;
      const { repository, blobStore } = fixtures();

      await expect(
        new StoredAssetReferenceResolver(repository, blobStore).resolve(snapshot, { userId }),
      ).rejects.toThrow('缺少可读取的冻结视频资产');
      expect(repository.findAsset).not.toHaveBeenCalled();
      expect(blobStore.get).not.toHaveBeenCalled();
    },
  );

  it('ignores legacy expiresAt and expiredAt metadata and signs full provider TTL', async () => {
    const content = Buffer.from('retained-video');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'video',
      targetMediaType: 'video',
      role: 'content',
      assetId: videoAssetId,
      mimeType: 'video/mp4',
      modelAlias: 'wan3.0-video',
    });
    const { repository, blobStore } = fixtures({
      assets: [
        {
          ...asset(videoAssetId, 'video', 'video/mp4', content, projectId),
          metadata: {
            expiresAt: '2000-01-01T00:00:00.000Z',
            expiredAt: '2000-01-01T00:00:00.000Z',
          },
        },
      ],
      blobs: { 'objects/video-current': content },
    });
    const signer = vi.fn(async () => 'https://objects.example.com/video');
    blobStore.createProviderGetUrl = signer;
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);
    const hydrated = await resolver.resolve(snapshot);
    expect(signer).toHaveBeenCalledWith('objects/video-current', {
      expiresIn: 3600,
      contentType: 'video/mp4',
    });
    await expect(resolver.assertAccessible(hydrated)).resolves.toBeUndefined();
  });
  it.each(
    (['site', 's3'] as const).flatMap((source) =>
      ['sd2-930-fast', 'Yuan-Seedance-2.5-LJ-Full'].map((modelAlias) => ({ source, modelAlias })),
    ),
  )(
    '$modelAlias $source 签发的冻结 v2 在连线与重复提及之间只预检一次，签名不进入原快照',
    async ({ source, modelAlias }) => {
      const content = Buffer.from('frozen image version two');
      const snapshot = referenceSnapshot({
        sourceMediaType: 'image',
        targetMediaType: 'video',
        role: 'referenceImage',
        assetId: imageAssetId,
        contentUrl: `/v1/assets/${imageAssetId}/versions/2/content`,
        mimeType: 'image/png',
        modelAlias,
      });
      const mentions = promptMentionSnapshot({
        assetId: imageAssetId,
        assetVersion: 2,
        label: '参考图片',
        mediaType: 'image',
        repeat: true,
        modelAlias,
        targetMediaType: 'video',
      });
      snapshot.nodes[1]!.data.promptDocument = mentions.nodes[0]!.data.promptDocument;
      snapshot.promptMentions = mentions.promptMentions;
      snapshot.inputs[0]!.sourceAssetVersion = 2;
      const original = structuredClone(snapshot);
      const { repository, blobStore } = fixtures({
        assets: [asset(imageAssetId, 'image', 'image/png', content, projectId, userId)],
        versions: [
          {
            assetId: imageAssetId,
            version: 2,
            sizeBytes: BigInt(content.length),
            contentKey: 'objects/frozen-v2',
          },
        ],
        blobs: { 'objects/frozen-v2': content },
      });
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        new Response('x', {
          status: 206,
          headers: { 'content-type': 'image/png', 'content-range': `bytes 0-0/${content.length}` },
        }),
      );
      const checker = vi.fn(createProviderAssetPreflight(fetchImpl));
      const siteSigner = vi.fn(
        createProviderAssetUrlSignerFromEnvironment({
          CANVAS_WEB_URL: 'https://canvas.example.com',
          API_JWT_SECRET: 'synthetic-site-secret',
        })!,
      );
      if (source === 's3')
        blobStore.createProviderGetUrl = vi.fn(
          async () => 'https://objects.example.com/frozen-v2?X-Amz-Signature=synthetic-secret',
        );
      const resolver = new StoredAssetReferenceResolver(repository, blobStore, {
        providerAssetUrlSigner: siteSigner,
        providerAssetPreflight: checker,
      });

      const hydrated = await resolver.resolve(snapshot, { userId });

      const url = hydrated.inputs[0]!.snapshot.data.contentUrl!;
      expect(checker).toHaveBeenCalledExactlyOnceWith(url, 'image');
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(repository.findVersion).toHaveBeenCalledExactlyOnceWith(imageAssetId, 2);
      expect(blobStore.get).toHaveBeenCalledWith('objects/frozen-v2', content.length + 1);
      expect(snapshot).toEqual(original);
      expect(JSON.stringify(snapshot)).not.toMatch(/access_token|X-Amz-Signature/);
      expect(siteSigner).toHaveBeenCalledTimes(source === 'site' ? 1 : 0);
    },
  );

  it('不为节点自带的外部 URL 发起预检', async () => {
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'video',
      role: 'referenceImage',
      assetId: imageAssetId,
      contentUrl: 'https://untrusted.example/image',
      modelAlias: 'sd2-930-fast',
    });
    delete snapshot.inputs[0]!.sourceAssetId;
    delete snapshot.inputs[0]!.snapshot.data.assetId;
    const { repository, blobStore } = fixtures();
    const checker = vi.fn(async () => undefined);
    await new StoredAssetReferenceResolver(repository, blobStore, {
      providerAssetPreflight: checker,
    }).resolve(snapshot);
    expect(checker).not.toHaveBeenCalled();
    expect(repository.findAsset).not.toHaveBeenCalled();
  });

  it.each(['sd2-930-fast', 'Yuan-Seedance-2.5-LJ-Full'])(
    '%s 本站签名读取失败时 Worker 不发送视频生成请求',
    async (modelAlias) => {
      const content = Buffer.from('frozen image');
      const snapshot = referenceSnapshot({
        sourceMediaType: 'image',
        targetMediaType: 'video',
        role: 'referenceImage',
        assetId: imageAssetId,
        mimeType: 'image/png',
        modelAlias,
      });
      snapshot.parameters.duration = 5;
      snapshot.nodes[1]!.data.prompt = 'Create a tracking shot.';
      const { repository, blobStore } = fixtures({
        assets: [asset(imageAssetId, 'image', 'image/png', content, projectId, userId)],
        blobs: { 'objects/image-current': content },
      });
      const preflightFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response('private response', { status: 401 }));
      const providerFetch = vi.fn<typeof fetch>();
      const job: StubJob = {
        id: projectId,
        data: {
          runId: projectId,
          userId,
          snapshot,
          attempt: 1,
          provider: 'newapi',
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
        stepDelayMs: 0,
        providerName: 'newapi',
        videoProvider: new NewApiVideoProvider({
          baseUrl: 'https://newapi.example.test/v1',
          apiKey: 'synthetic-test-key',
          videoContract: 'newapi-video-v1',
          fetchImpl: providerFetch,
        }),
        assetReferenceResolver: new StoredAssetReferenceResolver(repository, blobStore, {
          providerAssetUrlSigner: createProviderAssetUrlSignerFromEnvironment({
            CANVAS_WEB_URL: 'https://canvas.example.com',
            API_JWT_SECRET: 'synthetic-site-secret',
          }),
          providerAssetPreflight: createProviderAssetPreflight(preflightFetch),
        }),
      });

      await expect(bullmqState.processor?.(job)).rejects.toThrow('HTTP 401');
      expect(preflightFetch).toHaveBeenCalledOnce();
      expect(providerFetch).not.toHaveBeenCalled();
      expect(JSON.stringify(job.data)).not.toMatch(
        /access_token|synthetic-site-secret|private response/,
      );
    },
  );

  it.each(
    (['image', 'video', 'audio'] as const).flatMap((mediaType) =>
      ['sd2-930-fast', 'Yuan-Seedance-2.5-LJ-Full'].map((modelAlias) => ({
        mediaType,
        modelAlias,
      })),
    ),
  )(
    '$modelAlias 自动用本站 HTTPS 提供冻结的 $mediaType 版本且不持久化签名',
    async ({ mediaType, modelAlias }) => {
      const content = Buffer.from('frozen media version two');
      const mimeType = mediaType === 'image' ? 'image/png' : `${mediaType}/mp4`;
      const snapshot = referenceSnapshot({
        sourceMediaType: mediaType,
        targetMediaType: 'video',
        role:
          mediaType === 'image'
            ? 'referenceImage'
            : mediaType === 'video'
              ? 'content'
              : 'audioTrack',
        assetId: imageAssetId,
        contentUrl: `/v1/assets/${imageAssetId}/versions/2/content`,
        mimeType,
        modelAlias,
      });
      const original = structuredClone(snapshot);
      const { repository, blobStore } = fixtures({
        assets: [asset(imageAssetId, mediaType, mimeType, content, projectId, userId)],
        versions: [
          {
            assetId: imageAssetId,
            version: 2,
            sizeBytes: BigInt(content.length),
            contentKey: 'objects/frozen-v2',
          },
        ],
        blobs: { 'objects/frozen-v2': content },
      });
      const resolver = new StoredAssetReferenceResolver(repository, blobStore, {
        providerAssetUrlSigner: createProviderAssetUrlSignerFromEnvironment({
          CANVAS_WEB_URL: 'https://canvas.example.com',
          API_JWT_SECRET: 'synthetic-site-secret',
        }),
      });
      const hydrated = await resolver.resolve(snapshot, { userId });
      const url = new URL(hydrated.inputs[0]!.snapshot.data.contentUrl!);
      expect(url.origin).toBe('https://canvas.example.com');
      expect(url.pathname).toBe(`/v1/provider-assets/${imageAssetId}/versions/2/content`);
      expect(
        verifyProviderAssetAccessToken(
          url.searchParams.get('access_token')!,
          'synthetic-site-secret',
        ),
      ).toMatchObject({
        assetId: imageAssetId,
        version: 2,
        projectId,
        ownerId: userId,
      });
      expect(url.toString()).not.toContain('objects/frozen-v2');
      expect(repository.findVersion).toHaveBeenCalledWith(imageAssetId, 2);
      expect(snapshot).toEqual(original);
      await expect(resolver.resolve(snapshot)).rejects.toThrow('运行账号');

      const explicitUrl = 'https://objects.example.com/frozen-object';
      blobStore.createProviderGetUrl = vi.fn(async () => explicitUrl);
      const explicit = await resolver.resolve(snapshot, { userId });
      expect(explicit.inputs[0]?.snapshot.data.contentUrl).toBe(explicitUrl);
    },
  );

  it('个人素材提及的本站链接绑定个人归属，不能借用另一账号签发', async () => {
    const content = Buffer.from('personal image');
    const snapshot = promptMentionSnapshot({
      assetId: imageAssetId,
      assetVersion: 2,
      label: 'image',
      mediaType: 'image',
      modelAlias: 'sd2-930-fast',
      targetMediaType: 'video',
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, null, userId)],
      versions: [
        {
          assetId: imageAssetId,
          version: 2,
          sizeBytes: BigInt(content.length),
          contentKey: 'objects/personal-v2',
        },
      ],
      blobs: { 'objects/personal-v2': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore, {
      providerAssetUrlSigner: createProviderAssetUrlSignerFromEnvironment({
        CANVAS_WEB_URL: 'https://canvas.example.com',
        API_JWT_SECRET: 'synthetic-site-secret',
      }),
    });
    const hydrated = await resolver.resolve(snapshot, { userId });
    const block = hydrated.nodes[0]!.data.promptDocument!.blocks.find(
      (part) => part.type === 'mention',
    ) as unknown as { contentUrl: string };
    const token = new URL(block.contentUrl).searchParams.get('access_token')!;
    expect(verifyProviderAssetAccessToken(token, 'synthetic-site-secret')).toMatchObject({
      projectId: null,
      ownerId: userId,
      version: 2,
    });
    await expect(resolver.resolve(snapshot, { userId: otherUserId })).rejects.toThrow(
      'does not belong',
    );
  });

  it('signs the frozen object key against the explicit public provider endpoint', async () => {
    const blobStore = new S3AssetReferenceBlobStore('canvas', {
      endpoint: 'https://storage.example.test',
      providerEndpoint: 'https://objects.example.com',
      region: 'us-east-1',
      accessKeyId: 'synthetic-access-key',
      secretAccessKey: 'synthetic-secret-key',
      forcePathStyle: true,
    });

    try {
      const signed = new URL(
        await blobStore.createProviderGetUrl!('assets/video/v2-frozen', {
          expiresIn: 3_600,
          contentType: 'video/mp4',
        }),
      );

      expect(signed.protocol).toBe('https:');
      expect(signed.host).toBe('objects.example.com');
      expect(signed.pathname).toBe('/canvas/assets/video/v2-frozen');
      expect(signed.searchParams.get('X-Amz-Expires')).toBe('3600');
      expect(signed.searchParams.get('response-content-type')).toBe('video/mp4');
      expect(signed.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await blobStore.close();
    }
  });

  it.each([
    { modelAlias: 'sd2-930-fast', mediaType: 'image' as const, role: 'referenceImage' as const },
    {
      modelAlias: 'Yuan-Seedance-2.5-LJ-Full',
      mediaType: 'image' as const,
      role: 'referenceImage' as const,
    },
    {
      modelAlias: 'Yuan-Seedance-2.5-LJ-Full',
      mediaType: 'video' as const,
      role: 'content' as const,
    },
    {
      modelAlias: 'Yuan-Seedance-2.5-LJ-Full',
      mediaType: 'audio' as const,
      role: 'audioTrack' as const,
    },
    { modelAlias: 'sd2.5-30-10-10', mediaType: 'video' as const, role: 'content' as const },
    {
      modelAlias: 'seedance2.0-9-3-3-PT',
      mediaType: 'audio' as const,
      role: 'audioTrack' as const,
    },
    {
      modelAlias: 'seedance-2-5-official',
      mediaType: 'image' as const,
      role: 'firstFrame' as const,
    },
    { modelAlias: 'grok-v1.5-video', mediaType: 'image' as const, role: 'referenceImage' as const },
    { modelAlias: 'wan3.0-video', mediaType: 'video' as const, role: 'content' as const },
    { modelAlias: 'wan3.0-video-prime', mediaType: 'audio' as const, role: 'audioTrack' as const },
    { modelAlias: 'wan3.0-video', mediaType: 'image' as const, role: 'referenceImage' as const },
    { modelAlias: 'MiniMax-H3', mediaType: 'image' as const, role: 'referenceImage' as const },
    { modelAlias: 'minimax-h3', mediaType: 'audio' as const, role: 'audioTrack' as const },
    {
      modelAlias: 'doubao-seedance-2-0-mini-260615',
      mediaType: 'video' as const,
      role: 'content' as const,
    },
    {
      modelAlias: 'doubao-seedance-2-5-260628',
      mediaType: 'video' as const,
      role: 'content' as const,
    },
    {
      modelAlias: 'doubao-seedance-2-0-260128',
      mediaType: 'audio' as const,
      role: 'audioTrack' as const,
    },
    {
      modelAlias: 'seedance-2-0-official',
      mediaType: 'image' as const,
      role: 'referenceImage' as const,
    },
  ])(
    'hydrates $modelAlias $mediaType input as one transient signed URL',
    async ({ modelAlias, mediaType, role }) => {
      const content = Buffer.from(`frozen-${modelAlias}-${mediaType}`);
      const mimeType =
        mediaType === 'video' ? 'video/mp4' : mediaType === 'audio' ? 'audio/wav' : 'image/png';
      const snapshot = referenceSnapshot({
        sourceMediaType: mediaType,
        targetMediaType: 'video',
        role,
        assetId: imageAssetId,
        mimeType,
        modelAlias,
      });
      const original = structuredClone(snapshot);
      const { repository, blobStore } = fixtures({
        assets: [asset(imageAssetId, mediaType, mimeType, content, projectId)],
        versions: [
          {
            assetId: imageAssetId,
            version: 1,
            sizeBytes: BigInt(content.byteLength),
            contentKey: `objects/${mediaType}-frozen-v1`,
          },
        ],
        blobs: { [`objects/${mediaType}-frozen-v1`]: content },
      });
      const createProviderGetUrl = vi.fn(async () =>
        Promise.resolve(
          `https://objects.example.com/canvas/objects/${mediaType}-frozen-v1?X-Amz-Signature=secret`,
        ),
      );
      blobStore.createProviderGetUrl = createProviderGetUrl;

      const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
        snapshot,
      );

      expect(hydrated.inputs[0]?.snapshot.data.contentUrl).toMatch(
        /^https:\/\/objects\.example\.com\//,
      );
      expect(createProviderGetUrl).toHaveBeenCalledOnce();
      expect(createProviderGetUrl).toHaveBeenCalledWith(`objects/${mediaType}-frozen-v1`, {
        expiresIn: 3_600,
        contentType: mimeType,
      });
      expect(blobStore.get).toHaveBeenCalledWith(
        `objects/${mediaType}-frozen-v1`,
        content.byteLength + 1,
      );
      expect(snapshot).toEqual(original);
      expect(JSON.stringify(snapshot)).not.toContain('X-Amz-Signature');
    },
  );

  it.each([
    { modelAlias: 'MiniMax-H3', mediaType: 'video' as const },
    { modelAlias: 'MiniMax-H3', mediaType: 'audio' as const },
    { modelAlias: 'wan3.0-video', mediaType: 'image' as const },
    { modelAlias: 'doubao-seedance-2-0-260128', mediaType: 'audio' as const },
  ])(
    'falls back to a data URL for optional $modelAlias $mediaType transport without a signer',
    async ({ modelAlias, mediaType }) => {
      const content = Buffer.from(`inline-${modelAlias}-${mediaType}`);
      const mimeType = `${mediaType}/${mediaType === 'video' ? 'mp4' : mediaType === 'audio' ? 'wav' : 'png'}`;
      const snapshot = promptMentionSnapshot({
        assetId: imageAssetId,
        assetVersion: 2,
        label: '参考素材',
        mediaType,
        modelAlias,
        targetMediaType: 'video',
      });
      const { repository, blobStore } = fixtures({
        assets: [asset(imageAssetId, mediaType, mimeType, content, projectId)],
        versions: [
          {
            assetId: imageAssetId,
            version: 2,
            sizeBytes: BigInt(content.byteLength),
            contentKey: 'objects/inline-v2',
          },
        ],
        blobs: { 'objects/inline-v2': content },
      });
      const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
        snapshot,
      );
      const mention = hydrated.nodes[0]?.data.promptDocument?.blocks.find(
        (block) => block.type === 'mention',
      );

      expect(mention).toMatchObject({
        contentUrl: `data:${mimeType};base64,${content.toString('base64')}`,
      });
    },
  );

  it('keeps text content as a data URL even when the Moon target has a signer', async () => {
    const content = Buffer.from('frozen text');
    const snapshot = promptMentionSnapshot({
      assetId: textAssetId,
      assetVersion: 1,
      label: '文字参考',
      mediaType: 'text',
      modelAlias: 'minimax-h3',
      targetMediaType: 'video',
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(textAssetId, 'text', 'text/plain', content, projectId)],
      blobs: { 'objects/text-current': content },
    });
    const createProviderGetUrl = vi.fn(async () => 'https://objects.example.com/unexpected');
    blobStore.createProviderGetUrl = createProviderGetUrl;

    const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
      snapshot,
    );
    const mention = hydrated.nodes[0]?.data.promptDocument?.blocks.find(
      (block) => block.type === 'mention',
    );
    expect(mention && Reflect.get(mention, 'contentUrl')).toBe(
      `data:text/plain;base64,${content.toString('base64')}`,
    );
    expect(createProviderGetUrl).not.toHaveBeenCalled();
  });

  it('uses the actual DAG mention node model when choosing reference transport', async () => {
    const content = Buffer.from('frozen H3 reference video');
    const snapshot = promptMentionSnapshot({
      assetId: imageAssetId,
      assetVersion: 2,
      label: 'H3 参考视频',
      mediaType: 'video',
      modelAlias: 'wan3.0-video',
      targetMediaType: 'video',
    });
    const mentionNode = {
      ...snapshot.nodes[0]!,
      id: 'node_h3',
      data: { ...snapshot.nodes[0]!.data, modelAlias: 'MiniMax-H3' },
    };
    const finalTarget = {
      id: 'node_final',
      type: 'video' as const,
      position: { x: 400, y: 0 },
      data: {
        label: 'Final Wan target',
        mediaType: 'video' as const,
        mode: 'generate' as const,
        modelAlias: 'wan3.0-video',
        videoMode: 'text_to_video' as const,
      },
    };
    snapshot.nodes = [mentionNode, finalTarget];
    snapshot.targetNodeId = finalTarget.id;
    snapshot.promptMentions = snapshot.promptMentions?.map((mention) => ({
      ...mention,
      nodeId: mentionNode.id,
    }));
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'video', 'video/mp4', content, projectId)],
      versions: [
        {
          assetId: imageAssetId,
          version: 2,
          sizeBytes: BigInt(content.byteLength),
          contentKey: 'objects/h3-video-v2',
        },
      ],
      blobs: { 'objects/h3-video-v2': content },
    });
    const providerUrl = 'https://objects.example.com/canvas/objects/h3-video-v2';
    const createProviderGetUrl = vi.fn(async () => providerUrl);
    blobStore.createProviderGetUrl = createProviderGetUrl;

    const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
      snapshot,
    );
    const mention = hydrated.nodes
      .find((node) => node.id === mentionNode.id)
      ?.data.promptDocument?.blocks.find((block) => block.type === 'mention');

    expect(mention && Reflect.get(mention, 'contentUrl')).toBe(providerUrl);
    expect(createProviderGetUrl).toHaveBeenCalledOnce();
  });

  it('reuses one signed URL for repeated frozen Seedance video mentions', async () => {
    const content = Buffer.from('frozen seedance reference video');
    const snapshot = promptMentionSnapshot({
      assetId: imageAssetId,
      assetVersion: 2,
      label: '参考视频',
      mediaType: 'video',
      repeat: true,
      modelAlias: 'doubao-seedance-2-5-260628',
      targetMediaType: 'video',
    });
    const original = structuredClone(snapshot);
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'video', 'video/mp4', content, projectId)],
      versions: [
        {
          assetId: imageAssetId,
          version: 2,
          sizeBytes: BigInt(content.byteLength),
          contentKey: 'objects/seedance-video-v2',
        },
      ],
      blobs: { 'objects/seedance-video-v2': content },
    });
    const providerUrl =
      'https://objects.example.com/canvas/objects/seedance-video-v2?X-Amz-Signature=secret';
    const createProviderGetUrl = vi.fn(async () => providerUrl);
    blobStore.createProviderGetUrl = createProviderGetUrl;

    const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
      snapshot,
    );
    const mentions = hydrated.nodes[0]?.data.promptDocument?.blocks.filter(
      (block) => block.type === 'mention',
    );

    expect(mentions).toHaveLength(2);
    expect(mentions?.map((mention) => Reflect.get(mention, 'contentUrl'))).toEqual([
      providerUrl,
      providerUrl,
    ]);
    expect(blobStore.get).toHaveBeenCalledOnce();
    expect(createProviderGetUrl).toHaveBeenCalledOnce();
    expect(snapshot).toEqual(original);
    expect(JSON.stringify(snapshot)).not.toContain('X-Amz-Signature');
  });

  it('hydrates frozen inline prompt mentions in memory without mutating the durable snapshot', async () => {
    const content = Buffer.from('frozen image bytes');
    const snapshot = promptMentionSnapshot({
      assetId: imageAssetId,
      assetVersion: 2,
      label: '产品图',
      mediaType: 'image',
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      versions: [
        {
          assetId: imageAssetId,
          version: 2,
          sizeBytes: BigInt(content.byteLength),
          contentKey: 'objects/image-v2',
        },
      ],
      blobs: { 'objects/image-v2': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);

    const hydrated = await resolver.resolve(snapshot);
    const mention = hydrated.nodes
      .find((node) => node.id === 'node_target')
      ?.data.promptDocument?.blocks.find((block) => block.type === 'mention');

    expect(mention).toMatchObject({
      mentionId: 'mention-1',
      assetId: imageAssetId,
      assetVersion: 2,
      mimeType: 'image/png',
      contentUrl: `data:image/png;base64,${content.toString('base64')}`,
    });
    expect(hydrated.promptMentions?.[0]).not.toHaveProperty('contentUrl');
    expect(snapshot.nodes.find((node) => node.id === 'node_target')?.data.promptDocument).toEqual(
      snapshot.nodes.find((node) => node.id === 'node_target')?.data.promptDocument,
    );
    expect(repository.findVersion).toHaveBeenCalledWith(imageAssetId, 2);
    expect(blobStore.get).toHaveBeenCalledWith('objects/image-v2', content.byteLength + 1);
  });

  it('reuses one frozen load for repeated mentions while retaining block order', async () => {
    const content = Buffer.from('same image');
    const snapshot = promptMentionSnapshot({
      assetId: imageAssetId,
      assetVersion: 1,
      label: '产品图',
      mediaType: 'image',
      repeat: true,
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      blobs: { 'objects/image-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);

    const hydrated = await resolver.resolve(snapshot);
    const blocks = hydrated.nodes.find((node) => node.id === 'node_target')?.data.promptDocument
      ?.blocks;
    expect(
      blocks?.filter((block) => block.type === 'mention').map((block) => block.mentionId),
    ).toEqual(['mention-1', 'mention-2']);
    expect(repository.findVersion).toHaveBeenCalledTimes(1);
    expect(blobStore.get).toHaveBeenCalledTimes(1);
  });

  it('rejects archived assets before reading inline prompt bytes', async () => {
    const content = Buffer.from('archived');
    const archived = {
      ...asset(imageAssetId, 'image', 'image/png', content, projectId),
      status: 'archived' as const,
    };
    const { repository, blobStore } = fixtures({
      assets: [archived],
      blobs: { 'objects/image-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);

    await expect(
      resolver.resolve(
        promptMentionSnapshot({
          assetId: imageAssetId,
          assetVersion: 1,
          label: '归档图',
          mediaType: 'image',
        }),
      ),
    ).rejects.toThrow('is archived');
    expect(blobStore.get).not.toHaveBeenCalled();
  });

  it('fails closed when a frozen mention is not represented in the prompt document', async () => {
    const content = Buffer.from('image');
    const snapshot = promptMentionSnapshot({
      assetId: imageAssetId,
      assetVersion: 1,
      label: '图',
      mediaType: 'image',
    });
    snapshot.nodes[0]!.data.promptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: '没有提及' }],
    };
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      blobs: { 'objects/image-current': content },
    });

    await expect(
      new StoredAssetReferenceResolver(repository, blobStore).resolve(snapshot),
    ).rejects.toThrow('is missing from node node_target');
  });

  it('hydrates an explicitly versioned text reference without mutating the durable snapshot', async () => {
    const content = Buffer.from('Hello reference', 'utf8');
    const snapshot = referenceSnapshot({ assetId: textAssetId, prompt: 'stale source prompt' });
    const { repository, blobStore } = fixtures({
      assets: [asset(textAssetId, 'text', 'text/markdown', content, projectId)],
      blobs: { 'objects/text-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);

    const hydrated = await resolver.resolve(snapshot);

    expect(hydrated.inputs[0]?.snapshot.data.contentUrl).toBe(
      `data:text/plain;base64,${content.toString('base64')}`,
    );
    expect(hydrated.nodes[0]?.data.contentUrl).toBe(hydrated.inputs[0]?.snapshot.data.contentUrl);
    expect(hydrated.nodes[0]?.data.mimeType).toBe('text/markdown');
    expect(hydrated.nodes[0]?.data.prompt).toBeUndefined();
    expect(hydrated.inputs[0]?.sourceAssetVersion).toBe(1);
    expect(snapshot.inputs[0]?.snapshot.data.contentUrl).toBe(
      `/v1/assets/${textAssetId}/versions/1/content`,
    );
    expect(repository.findVersion).toHaveBeenCalledWith(textAssetId, 1);
  });

  it('用可信资产 MIME 补齐 octet-stream 快照并保持固定版本', async () => {
    const current = Buffer.from('current-image-version');
    const frozen = Buffer.from('frozen-image-version-two');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'video',
      role: 'referenceImage',
      assetId: imageAssetId,
      mimeType: 'application/octet-stream',
      contentUrl: `/v1/assets/${imageAssetId}/versions/2/content`,
    });
    snapshot.inputs[0]!.sourceAssetVersion = 2;
    const original = structuredClone(snapshot);
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/jpeg', current, projectId)],
      versions: [
        {
          assetId: imageAssetId,
          version: 2,
          sizeBytes: BigInt(frozen.byteLength),
          contentKey: 'objects/image-v2',
        },
      ],
      blobs: { 'objects/image-v2': frozen },
    });

    const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
      snapshot,
    );

    expect(hydrated.inputs[0]).toMatchObject({
      sourceAssetId: imageAssetId,
      sourceAssetVersion: 2,
      snapshot: {
        data: {
          assetId: imageAssetId,
          mimeType: 'image/jpeg',
          contentUrl: `data:image/jpeg;base64,${frozen.toString('base64')}`,
        },
      },
    });
    expect(repository.findVersion).toHaveBeenCalledExactlyOnceWith(imageAssetId, 2);
    expect(blobStore.get).toHaveBeenCalledExactlyOnceWith(
      'objects/image-v2',
      frozen.byteLength + 1,
    );
    expect(snapshot).toEqual(original);
  });

  it('仍拒绝快照与可信资产之间的明确 MIME 冲突', async () => {
    const content = Buffer.from('jpeg-image');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'video',
      role: 'referenceImage',
      assetId: imageAssetId,
      mimeType: 'image/png',
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/jpeg', content, projectId)],
      blobs: { 'objects/image-current': content },
    });

    await expect(
      new StoredAssetReferenceResolver(repository, blobStore).resolve(snapshot),
    ).rejects.toThrow('MIME type does not match its snapshot');
  });

  it('octet-stream 占位值不掩盖固定版本内容缺失', async () => {
    const content = Buffer.from('current-image');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'video',
      role: 'referenceImage',
      assetId: imageAssetId,
      mimeType: 'application/octet-stream',
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/jpeg', content, projectId)],
    });

    await expect(
      new StoredAssetReferenceResolver(repository, blobStore).resolve(snapshot),
    ).rejects.toThrow('content is missing');
    expect(repository.findVersion).toHaveBeenCalledExactlyOnceWith(imageAssetId, 1);
    expect(blobStore.get).toHaveBeenCalledExactlyOnceWith(
      'objects/image-current',
      content.byteLength + 1,
    );
  });

  it('拒绝连线版本字段与冻结地址不一致，避免请求记录误指另一版本', async () => {
    const content = Buffer.from('frozen-image');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'text',
      role: 'content',
      assetId: imageAssetId,
    });
    snapshot.inputs[0]!.sourceAssetVersion = 2;
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      blobs: { 'objects/image-current': content },
    });

    await expect(
      new StoredAssetReferenceResolver(repository, blobStore).resolve(snapshot),
    ).rejects.toThrow('version does not match its frozen input');
    expect(blobStore.get).not.toHaveBeenCalled();
  });

  it('hydrates the frozen image-edit source version into provider-readable content', async () => {
    const frozen = Buffer.from('frozen-source-image');
    const latest = Buffer.from('newer-source-image');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'image',
      assetId: imageAssetId,
      mimeType: 'image/png',
      contentUrl: `/v1/assets/${imageAssetId}/versions/1/content`,
      role: 'prompt',
    });
    snapshot.targetNodeId = 'node_edit';
    snapshot.nodes.push({
      id: 'node_edit',
      type: 'image',
      position: { x: 200, y: 0 },
      data: {
        label: '修改 Source',
        mediaType: 'image',
        mode: 'generate',
        modelAlias: 'image-edit-v1',
        imageEditSource: {
          sourceNodeId: 'node_source',
          assetId: imageAssetId,
          version: 1,
          sourceKind: 'asset',
        },
      },
    });
    snapshot.edges = [
      {
        id: 'edge_source_edit',
        sourceNodeId: 'node_source',
        sourceHandle: 'output:image',
        targetNodeId: 'node_edit',
        targetHandle: 'input:imageEdit',
        order: 0,
      },
    ];
    snapshot.inputs = [
      {
        nodeId: 'node_source',
        role: 'imageEdit',
        sortOrder: 0,
        sourceAssetId: imageAssetId,
        snapshot: snapshot.nodes[0]!,
      },
    ];
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', latest, projectId)],
      versions: [
        {
          assetId: imageAssetId,
          version: 1,
          sizeBytes: BigInt(frozen.byteLength),
          contentKey: 'objects/image-v1',
        },
        {
          assetId: imageAssetId,
          version: 2,
          sizeBytes: BigInt(latest.byteLength),
          contentKey: 'objects/image-v2',
        },
      ],
      blobs: { 'objects/image-v1': frozen, 'objects/image-v2': latest },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);

    const hydrated = await resolver.resolve(snapshot);

    expect(repository.findVersion).toHaveBeenCalledWith(imageAssetId, 1);
    expect(hydrated.inputs[0]?.snapshot.data.contentUrl).toBe(
      `data:image/png;base64,${frozen.toString('base64')}`,
    );
    // 来源节点在进程内也拿到已冻结版本的临时内容，编辑节点不读取最新版本。
    expect(hydrated.nodes.find((node) => node.id === 'node_source')?.data.contentUrl).toBe(
      `data:image/png;base64,${frozen.toString('base64')}`,
    );
    expect(hydrated.nodes.find((node) => node.id === 'node_edit')?.data.imageEditSource).toEqual({
      sourceNodeId: 'node_source',
      assetId: imageAssetId,
      version: 1,
      sourceKind: 'asset',
    });
    expect(snapshot.nodes.find((node) => node.id === 'node_source')?.data.contentUrl).toBe(
      `/v1/assets/${imageAssetId}/versions/1/content`,
    );
  });

  it('falls back to the frozen image-edit version when the source node is projected away', async () => {
    const frozen = Buffer.from('frozen-source-image');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'image',
      assetId: imageAssetId,
      mimeType: 'image/png',
      contentUrl: `/v1/assets/${imageAssetId}/versions/1/content`,
    });
    snapshot.targetNodeId = 'node_edit';
    // 模拟 API 投影：目标直连的编辑节点被投影成资产源后，其上游来源节点不再进入快照。
    snapshot.nodes = [
      {
        id: 'node_edit',
        type: 'image',
        position: { x: 200, y: 0 },
        data: {
          label: '修改 Source',
          mediaType: 'image',
          mode: 'generate',
          modelAlias: 'image-edit-v1',
          imageEditSource: {
            sourceNodeId: 'node_source',
            assetId: imageAssetId,
            version: 1,
            sourceKind: 'asset',
          },
        },
      },
    ];
    snapshot.edges = [];
    snapshot.inputs = [];
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', frozen, projectId)],
      versions: [
        {
          assetId: imageAssetId,
          version: 1,
          sizeBytes: BigInt(frozen.byteLength),
          contentKey: 'objects/image-v1',
        },
      ],
      blobs: { 'objects/image-v1': frozen },
    });

    const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
      snapshot,
    );

    expect(repository.findVersion).toHaveBeenCalledWith(imageAssetId, 1);
    expect(hydrated.nodes[0]?.data.contentUrl).toBe(
      `data:image/png;base64,${frozen.toString('base64')}`,
    );
  });

  it('rejects a projected image-edit source without a frozen version', async () => {
    const content = Buffer.from('unversioned-source');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'image',
      assetId: imageAssetId,
      mimeType: 'image/png',
      contentUrl: `/v1/assets/${imageAssetId}/versions/1/content`,
    });
    snapshot.targetNodeId = 'node_edit';
    snapshot.nodes = [
      {
        id: 'node_edit',
        type: 'image',
        position: { x: 200, y: 0 },
        data: {
          label: '修改 Source',
          mediaType: 'image',
          mode: 'generate',
          modelAlias: 'image-edit-v1',
          imageEditSource: {
            sourceNodeId: 'node_source',
            assetId: imageAssetId,
          },
        },
      },
    ];
    snapshot.edges = [];
    snapshot.inputs = [];
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      blobs: { 'objects/image-current': content },
    });

    await expect(
      new StoredAssetReferenceResolver(repository, blobStore).resolve(snapshot),
    ).rejects.toThrow('no frozen version is recorded');
    expect(blobStore.get).not.toHaveBeenCalled();
  });

  it('rejects an image-edit source without an immutable version before any read', async () => {
    const content = Buffer.from('unversioned-source');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'image',
      assetId: imageAssetId,
      mimeType: 'image/png',
      contentUrl: `/v1/assets/${imageAssetId}/content`,
    });
    snapshot.nodes[0]!.data.imageEditSource = {
      sourceNodeId: 'node_source',
      assetId: imageAssetId,
    };
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      blobs: { 'objects/image-current': content },
    });

    await expect(
      new StoredAssetReferenceResolver(repository, blobStore).resolve(snapshot),
    ).rejects.toThrow('is missing an immutable version');
    expect(blobStore.get).not.toHaveBeenCalled();
  });

  it('resolves a relative, explicit image version for a video first frame', async () => {
    const current = Buffer.from('current-image');
    const version = Buffer.from('version-two');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'video',
      role: 'firstFrame',
      assetId: imageAssetId,
      mimeType: 'image/png',
      contentUrl: `/v1/assets/${imageAssetId}/versions/2/content`,
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', current, projectId)],
      versions: [
        {
          assetId: imageAssetId,
          version: 2,
          sizeBytes: BigInt(version.byteLength),
          contentKey: 'objects/image-v2',
        },
      ],
      blobs: { 'objects/image-current': current, 'objects/image-v2': version },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);

    const hydrated = await resolver.resolve(snapshot);

    expect(repository.findVersion).toHaveBeenCalledWith(imageAssetId, 2);
    expect(hydrated.inputs[0]?.snapshot.data.contentUrl).toBe(
      `data:image/png;base64,${version.toString('base64')}`,
    );
  });

  it.each([
    {
      name: 'matching frozen version',
      sourceAssetVersion: 2,
      storedDurationSeconds: 9,
      expectedDurationSeconds: 5,
    },
    {
      name: 'unbound duration with version metadata',
      sourceAssetVersion: undefined,
      storedDurationSeconds: 9,
      expectedDurationSeconds: 9,
    },
    {
      name: 'unbound duration without version metadata',
      sourceAssetVersion: undefined,
      storedDurationSeconds: undefined,
      expectedDurationSeconds: undefined,
    },
  ])(
    'binds a static target video duration to its immutable version: $name',
    async ({ sourceAssetVersion, storedDurationSeconds, expectedDurationSeconds }) => {
      const content = Buffer.from(`video-version-two-${String(storedDurationSeconds)}`);
      const snapshot = referenceSnapshot({
        sourceMediaType: 'video',
        targetMediaType: 'video',
        role: 'content',
        assetId: videoAssetId,
        mimeType: 'video/mp4',
        contentUrl: `/v1/assets/${videoAssetId}/versions/2/content`,
        modelAlias: 'wan3.0-video',
      });
      snapshot.inputs[0]!.sourceDurationSeconds = 5;
      if (sourceAssetVersion !== undefined) {
        snapshot.inputs[0]!.sourceAssetVersion = sourceAssetVersion;
      }
      const { repository, blobStore } = fixtures({
        assets: [asset(videoAssetId, 'video', 'video/mp4', content, projectId)],
        versions: [
          {
            assetId: videoAssetId,
            version: 2,
            sizeBytes: BigInt(content.byteLength),
            contentKey: 'objects/video-v2',
            ...(storedDurationSeconds !== undefined
              ? { durationSeconds: storedDurationSeconds }
              : {}),
          },
        ],
        blobs: { 'objects/video-v2': content },
      });
      blobStore.createProviderGetUrl = vi.fn(
        async () => 'https://objects.example.com/canvas/objects/video-v2?signature=test',
      );

      const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
        snapshot,
      );

      expect(hydrated.inputs[0]?.sourceAssetVersion).toBe(2);
      expect(hydrated.inputs[0]?.sourceDurationSeconds).toBe(expectedDurationSeconds);
    },
  );

  it.each([6.25, undefined])(
    '只把冻结音频版本的时长 %s 交给 PT，不沿用未绑定的旧时长',
    async (durationSeconds) => {
      const content = Buffer.from('frozen audio version two');
      const snapshot = referenceSnapshot({
        sourceMediaType: 'audio',
        targetMediaType: 'video',
        role: 'audioTrack',
        assetId: imageAssetId,
        mimeType: 'audio/wav',
        contentUrl: `/v1/assets/${imageAssetId}/versions/2/content`,
        modelAlias: 'seedance2.0-9-3-3-PT',
      });
      snapshot.inputs[0]!.sourceDurationSeconds = 99;
      const { repository, blobStore } = fixtures({
        assets: [asset(imageAssetId, 'audio', 'audio/wav', content, projectId)],
        versions: [
          {
            assetId: imageAssetId,
            version: 2,
            sizeBytes: BigInt(content.byteLength),
            contentKey: 'objects/audio-v2',
            ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          },
        ],
        blobs: { 'objects/audio-v2': content },
      });
      blobStore.createProviderGetUrl = vi.fn(async () => 'https://objects.example.com/audio-v2');
      const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
        snapshot,
      );
      expect(hydrated.inputs[0]?.sourceDurationSeconds).toBe(durationSeconds);
      expect(hydrated.inputs[0]?.sourceAssetVersion).toBe(2);
      expect(snapshot.inputs[0]?.sourceDurationSeconds).toBe(99);
    },
  );

  it.each(['video', 'audio'] as const)(
    'PT %s 提及时长来自选定版本且仅留在临时文档',
    async (mediaType) => {
      const content = Buffer.from('frozen mentioned media');
      const mimeType = mediaType === 'video' ? 'video/mp4' : 'audio/wav';
      const snapshot = promptMentionSnapshot({
        assetId: imageAssetId,
        assetVersion: 2,
        label: '参考素材',
        mediaType,
        modelAlias: 'seedance2.0-9-3-3-PT',
        targetMediaType: 'video',
      });
      const original = structuredClone(snapshot);
      const { repository, blobStore } = fixtures({
        assets: [asset(imageAssetId, mediaType, mimeType, content, projectId)],
        versions: [
          {
            assetId: imageAssetId,
            version: 2,
            sizeBytes: BigInt(content.byteLength),
            contentKey: 'objects/mentioned-v2',
            durationSeconds: 7.5,
          },
        ],
        blobs: { 'objects/mentioned-v2': content },
      });
      blobStore.createProviderGetUrl = vi.fn(
        async () => 'https://objects.example.com/mentioned-v2',
      );
      const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
        snapshot,
      );
      const mention = hydrated.nodes[0]?.data.promptDocument?.blocks.find(
        (block) => block.type === 'mention',
      );
      expect(mention).toMatchObject({
        sourceDurationSeconds: 7.5,
        contentUrl: 'https://objects.example.com/mentioned-v2',
      });
      expect(snapshot).toEqual(original);
    },
  );

  it('hydrates an intermediate Wan static video duration from its immutable version metadata', async () => {
    const content = Buffer.from('intermediate static video version two');
    const workflow = referenceSnapshot({
      sourceMediaType: 'video',
      targetMediaType: 'video',
      role: 'content',
      assetId: videoAssetId,
      mimeType: 'video/mp4',
      contentUrl: `/v1/assets/${videoAssetId}/versions/2/content`,
      modelAlias: 'final-video-model',
    });
    const wanNode = workflow.nodes.find((node) => node.id === 'node_target')!;
    wanNode.data.modelAlias = 'wan3.0-video';
    const finalNode = {
      id: 'node_final',
      type: 'video' as const,
      position: { x: 400, y: 0 },
      data: {
        label: 'Final video',
        mediaType: 'video' as const,
        mode: 'generate' as const,
        videoMode: 'omni_reference' as const,
      },
    };
    workflow.targetNodeId = finalNode.id;
    workflow.nodes.push(finalNode);
    workflow.edges.push({
      id: 'edge_wan_final',
      sourceNodeId: wanNode.id,
      sourceHandle: 'output:video',
      targetNodeId: finalNode.id,
      targetHandle: 'input:content',
      order: 0,
    });
    workflow.inputs = [
      {
        nodeId: wanNode.id,
        role: 'content',
        sortOrder: 0,
        snapshot: wanNode,
      },
    ];
    const nodeSnapshot = createNodeRunSnapshot(
      workflow,
      createInitialWorkflowState(workflow),
      wanNode.id,
    );
    expect(nodeSnapshot.inputs[0]?.sourceAssetVersion).toBeUndefined();
    expect(nodeSnapshot.inputs[0]?.sourceDurationSeconds).toBeUndefined();
    const { repository, blobStore } = fixtures({
      assets: [asset(videoAssetId, 'video', 'video/mp4', content, projectId)],
      versions: [
        {
          assetId: videoAssetId,
          version: 2,
          sizeBytes: BigInt(content.byteLength),
          contentKey: 'objects/intermediate-video-v2',
          durationSeconds: 6.75,
        },
      ],
      blobs: { 'objects/intermediate-video-v2': content },
    });
    blobStore.createProviderGetUrl = vi.fn(
      async () => 'https://objects.example.com/canvas/objects/intermediate-video-v2?signature=test',
    );

    const hydrated = await new StoredAssetReferenceResolver(repository, blobStore).resolve(
      nodeSnapshot,
    );

    expect(repository.findVersion).toHaveBeenCalledWith(videoAssetId, 2);
    expect(hydrated.inputs[0]).toMatchObject({
      sourceAssetId: videoAssetId,
      sourceAssetVersion: 2,
      sourceDurationSeconds: 6.75,
    });
  });

  it('rejects an asset owned by another project', async () => {
    const content = Buffer.from('private');
    const { repository, blobStore } = fixtures({
      assets: [asset(textAssetId, 'text', 'text/plain', content, otherProjectId)],
      blobs: { 'objects/text-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);

    await expect(resolver.resolve(referenceSnapshot({ assetId: textAssetId }))).rejects.toThrow(
      'does not belong to the run project',
    );
    expect(blobStore.get).not.toHaveBeenCalled();
  });

  it('allows an owner-scoped global asset only for the run user', async () => {
    const content = Buffer.from('personal library asset');
    const { repository, blobStore } = fixtures({
      assets: [asset(textAssetId, 'text', 'text/plain', content, null, userId)],
      blobs: { 'objects/text-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);
    const snapshot = referenceSnapshot({ assetId: textAssetId });

    await expect(resolver.resolve(snapshot, { userId })).resolves.toMatchObject({
      inputs: [{ snapshot: { data: { contentUrl: expect.stringMatching(/^data:text\/plain/) } } }],
    });
    await expect(resolver.resolve(snapshot, { userId: otherUserId })).rejects.toThrow(
      'does not belong to the run project',
    );
    await expect(resolver.resolve(snapshot)).rejects.toThrow('does not belong to the run project');
  });

  it('rejects a durable asset reference without an explicit version', async () => {
    const content = Buffer.from('mutable current content');
    const { repository, blobStore } = fixtures({
      assets: [asset(textAssetId, 'text', 'text/plain', content, projectId)],
      blobs: { 'objects/text-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);

    await expect(
      resolver.resolve(referenceSnapshot({ assetId: textAssetId, contentUrl: null })),
    ).rejects.toThrow('missing an immutable version');
    expect(repository.findVersion).not.toHaveBeenCalled();
    expect(blobStore.get).not.toHaveBeenCalled();
  });

  it('fails explicitly when metadata, a requested version, or stored bytes are missing', async () => {
    const missing = fixtures();
    await expect(
      new StoredAssetReferenceResolver(missing.repository, missing.blobStore).resolve(
        referenceSnapshot({ assetId: textAssetId }),
      ),
    ).rejects.toThrow('was not found');

    const content = Buffer.from('current');
    const noVersion = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      blobs: { 'objects/image-current': content },
    });
    await expect(
      new StoredAssetReferenceResolver(noVersion.repository, noVersion.blobStore).resolve(
        referenceSnapshot({
          sourceMediaType: 'image',
          targetMediaType: 'video',
          role: 'firstFrame',
          assetId: imageAssetId,
          mimeType: 'image/png',
          contentUrl: `/v1/assets/${imageAssetId}/versions/9/content`,
        }),
      ),
    ).rejects.toThrow('version 9 was not found');

    const noBytes = fixtures({
      assets: [asset(textAssetId, 'text', 'text/plain', content, projectId)],
    });
    await expect(
      new StoredAssetReferenceResolver(noBytes.repository, noBytes.blobStore).resolve(
        referenceSnapshot({ assetId: textAssetId }),
      ),
    ).rejects.toThrow('content is missing');
  });

  it('rejects oversized content and inconsistent media metadata before provider use', async () => {
    const content = Buffer.from('12345');
    const oversized = fixtures({
      assets: [asset(textAssetId, 'text', 'text/plain', content, projectId)],
      blobs: { 'objects/text-current': content },
    });
    await expect(
      new StoredAssetReferenceResolver(oversized.repository, oversized.blobStore, {
        maxBytes: 4,
      }).resolve(referenceSnapshot({ assetId: textAssetId })),
    ).rejects.toThrow('exceeds the 4-byte limit');
    expect(oversized.blobStore.get).not.toHaveBeenCalled();

    const badMime = fixtures({
      assets: [asset(imageAssetId, 'image', 'text/plain', content, projectId)],
      blobs: { 'objects/image-current': content },
    });
    await expect(
      new StoredAssetReferenceResolver(badMime.repository, badMime.blobStore).resolve(
        referenceSnapshot({
          sourceMediaType: 'image',
          targetMediaType: 'video',
          role: 'firstFrame',
          assetId: imageAssetId,
        }),
      ),
    ).rejects.toThrow('MIME type does not match its media type');
  });
});

describe('createRunWorker asset hydration boundary', () => {
  it.each(['视频连线', '上传引用'])(
    '%s读取视频超分的固定版本且只在 Provider 内提供字节',
    async (source) => {
      const content = Buffer.from('frozen video upscale input');
      const current = Buffer.from('newer video not selected for upscale');
      const modelAlias = '视频超分';
      const contentUrl = `/v1/assets/${videoAssetId}/versions/2/content`;
      const snapshot = withTestExecutionBindings(
        source === '视频连线'
          ? referenceSnapshot({
              assetId: videoAssetId,
              sourceMediaType: 'video',
              targetMediaType: 'video',
              role: 'content',
              mimeType: 'video/mp4',
              modelAlias,
              contentUrl,
            })
          : promptMentionSnapshot({
              assetId: videoAssetId,
              assetVersion: 2,
              label: '上传视频',
              mediaType: 'video',
              targetMediaType: 'video',
              modelAlias,
            }),
      );
      const binding = snapshot.executionBindings![snapshot.targetNodeId]!;
      binding.videoReferences = {
        version: 1,
        adapter: 'seedance-video',
        tokenSyntax: 'numbered-media',
        maxImages: 0,
        maxVideos: 1,
        maxAudios: 0,
      };
      const { repository, blobStore } = fixtures({
        assets: [asset(videoAssetId, 'video', 'video/mp4', current, null, userId)],
        versions: [
          {
            assetId: videoAssetId,
            version: 2,
            sizeBytes: BigInt(content.byteLength),
            contentKey: 'objects/upscale-video-v2',
          },
        ],
        blobs: {
          'objects/video-current': current,
          'objects/upscale-video-v2': content,
        },
      });
      const createProviderGetUrl = vi.fn(async () => 'https://objects.example.invalid/upscale.mp4');
      const providerAssetUrlSigner = vi.fn(() => 'https://canvas.example.invalid/upscale.mp4');
      const providerAssetPreflight = vi.fn(async () => {});
      if (source === '视频连线') blobStore.createProviderGetUrl = createProviderGetUrl;
      let allowCleanup!: () => void;
      const delayedCleanup = new Promise<void>((resolve) => {
        allowCleanup = resolve;
      });
      const getBlob = vi.fn<NonNullable<AssetReferenceBlobStore['getBlob']>>(
        async (key, readLimit, mimeType, signal, temporaryFiles) => {
          expect(key).toBe('objects/upscale-video-v2');
          const close = temporaryFiles!.close.bind(temporaryFiles);
          vi.spyOn(temporaryFiles!, 'close').mockImplementation(async () => {
            await delayedCleanup;
            await close();
          });
          return temporaryFiles!.write(Readable.from([content]), readLimit - 1, mimeType, signal);
        },
      );
      blobStore.getBlob = getBlob;

      let requestFiles: Map<string, Blob> | undefined;
      const execute = vi.fn<
        NonNullable<Parameters<typeof createRunWorker>[0]['videoProvider']>['execute']
      >(async (request) => {
        requestFiles = request.upscaleFiles;
        expect(requestFiles?.size).toBe(1);
        const file = requestFiles?.get(contentUrl);
        expect(file?.type).toBe('video/mp4');
        expect(Buffer.from(await file!.arrayBuffer())).toEqual(content);
        if (source === '视频连线') {
          expect(request.snapshot.inputs[0]).toMatchObject({
            sourceAssetId: videoAssetId,
            sourceAssetVersion: 2,
            snapshot: { data: { contentUrl, mimeType: 'video/mp4' } },
          });
        } else {
          expect(request.resolvedMentions).toEqual([
            expect.objectContaining({
              assetId: videoAssetId,
              assetVersion: 2,
              source: { kind: 'upscale-file', mimeType: 'video/mp4', path: contentUrl },
            }),
          ]);
        }
        const accepted = request.onProviderJob?.({
          provider: 'newapi',
          status: 'submitted',
          platformJobId: 'synthetic-upscale-worker-task',
        });
        try {
          await vi.waitFor(() =>
            expect(persistence.upsertProviderJob).toHaveBeenCalledWith(
              expect.objectContaining({
                providerJob: expect.objectContaining({
                  platformJobId: 'synthetic-upscale-worker-task',
                }),
              }),
            ),
          );
        } finally {
          allowCleanup();
          await accepted;
        }
        expect(requestFiles?.size).toBe(0);
        await expect(file!.arrayBuffer()).rejects.toThrow();
        // 原任务仍在 Provider 里，其他上传可以独立开始，且不共用临时文件。
        const uploads = Array.from({ length: 4 }, () =>
          createVideoUpscaleUpload(AbortSignal.timeout(1000), vi.fn()),
        );
        expect(new Set(uploads.map((upload) => upload.temporaryFiles)).size).toBe(4);
        await Promise.all(uploads.map((upload) => upload.close()));
        return {
          result: {
            provider: 'newapi',
            summary: 'synthetic upscale result',
            targetNodeId: snapshot.targetNodeId,
            mediaType: 'video',
            inputCount: 1,
          },
          output: {
            mediaType: 'video',
            kind: 'url',
            url: 'https://media.example.invalid/upscaled.mp4',
            mimeType: 'video/mp4',
          },
        };
      });
      const persistence = {
        getProviderCredentials: vi.fn(async () => ({
          baseUrl: 'https://newapi.example.invalid/v1',
          apiKey: 'synthetic-upscale-worker-key',
        })),
        ensureRun: vi.fn(async () => {}),
        updateRun: vi.fn(async () => {}),
        upsertProviderJob: vi.fn(async () => {}),
      };
      const job: StubJob = {
        id: projectId,
        data: {
          runId: projectId,
          userId,
          snapshot,
          attempt: 1,
          provider: 'newapi',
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
        stepDelayMs: 0,
        providerName: 'newapi',
        videoProvider: { execute },
        assetReferenceResolver: new StoredAssetReferenceResolver(repository, blobStore, {
          providerAssetUrlSigner,
          providerAssetPreflight,
        }),
        persistence,
        resultArchiver: async () => ({
          assetId: '123e4567-e89b-42d3-a456-426614174715',
          version: 1,
          mimeType: 'video/mp4',
        }),
      });

      await expect(bullmqState.processor?.(job)).resolves.toMatchObject({ status: 'succeeded' });
      expect(execute).toHaveBeenCalledOnce();
      expect(requestFiles?.size).toBe(0);
      expect(repository.findVersion).toHaveBeenCalledExactlyOnceWith(videoAssetId, 2);
      expect(getBlob).toHaveBeenCalledExactlyOnceWith(
        'objects/upscale-video-v2',
        content.length + 1,
        'video/mp4',
        expect.any(AbortSignal),
        expect.anything(),
      );
      expect(blobStore.get).not.toHaveBeenCalled();
      expect(createProviderGetUrl).not.toHaveBeenCalled();
      expect(providerAssetUrlSigner).not.toHaveBeenCalled();
      expect(providerAssetPreflight).not.toHaveBeenCalled();
      const durable = JSON.stringify([
        job.data,
        persistence.ensureRun.mock.calls,
        persistence.updateRun.mock.calls,
        persistence.upsertProviderJob.mock.calls,
      ]);
      expect(durable).not.toContain(content.toString('base64'));
      expect(durable).not.toContain('upscaleFiles');
    },
  );

  it('Yuan 合并同版本同用途重复参考并保留不同冻结版本，公共任务归档及持久记录不含素材签名或字节', async () => {
    const audioAssetId = '123e4567-e89b-42d3-a456-426614174714';
    const secret = 'synthetic-yuan-worker-signing-secret';
    const modelAlias = 'Yuan-Seedance-2.5-LJ-Full';
    const references = [
      { assetId: imageAssetId, version: 2, mediaType: 'image' as const, mimeType: 'image/png' },
      { assetId: imageAssetId, version: 1, mediaType: 'image' as const, mimeType: 'image/png' },
      { assetId: videoAssetId, version: 1, mediaType: 'video' as const, mimeType: 'video/mp4' },
      { assetId: audioAssetId, version: 1, mediaType: 'audio' as const, mimeType: 'audio/wav' },
    ].map((reference) => ({
      ...reference,
      content: Buffer.from(`yuan-worker-frozen-${reference.mediaType}-v${reference.version}`),
      contentKey: `objects/yuan-worker-${reference.mediaType}-v${reference.version}`,
    }));
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'video',
      role: 'referenceImage',
      assetId: imageAssetId,
      mimeType: 'image/png',
      modelAlias,
      contentUrl: `/v1/assets/${imageAssetId}/versions/2/content`,
    });
    snapshot.inputs[0]!.sourceAssetVersion = 2;
    snapshot.inputs.push({ ...snapshot.inputs[0]!, sortOrder: 1 });
    snapshot.edges.push({ ...snapshot.edges[0]!, id: 'edge_repeat_reference', order: 1 });
    snapshot.credentialId = userId;
    snapshot.credentialVersion = 1;
    snapshot.parameters = { duration: 5, resolution: '720p', aspectRatio: '9:16' };
    const mentions = [references[0]!, references[0]!, ...references.slice(1)].map(
      (reference, index) => ({
        type: 'mention' as const,
        mentionId: `yuan-reference-${index}`,
        assetId: reference.assetId,
        assetVersion: reference.version,
        mediaType: reference.mediaType,
        label: `参考${reference.mediaType} v${reference.version}`,
      }),
    );
    snapshot.nodes[1]!.data.promptDocument = {
      version: 1,
      blocks: [{ type: 'text', text: 'Animate these references in order: ' }, ...mentions],
    };
    snapshot.promptMentions = mentions.map(
      ({ mentionId, assetId, assetVersion, mediaType, label }, index) => ({
        mentionId,
        assetId,
        assetVersion,
        mediaType,
        label,
        nodeId: 'node_target',
        blockOrder: index + 1,
      }),
    );
    const original = structuredClone(snapshot);
    const { repository, blobStore } = fixtures({
      assets: references
        .filter((reference) => reference.version !== 2)
        .map((reference) =>
          asset(
            reference.assetId,
            reference.mediaType,
            reference.mimeType,
            reference.content,
            projectId,
            userId,
          ),
        ),
      versions: references.map((reference) => ({
        assetId: reference.assetId,
        version: reference.version,
        sizeBytes: BigInt(reference.content.length),
        contentKey: reference.contentKey,
      })),
      blobs: Object.fromEntries(
        references.map((reference) => [reference.contentKey, reference.content]),
      ),
    });
    const signer = vi.fn(
      createProviderAssetUrlSignerFromEnvironment({
        CANVAS_WEB_URL: 'https://canvas.example.com',
        ASSET_ACCESS_URL_SECRET: secret,
      })!,
    );
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ id: 'task_yuan_mixed_public', object: 'video', status: 'queued' }),
      )
      .mockResolvedValueOnce(
        Response.json({
          id: 'task_yuan_mixed_public',
          object: 'video',
          status: 'completed',
          url: 'https://cdn.example.com/yuan-mixed.mp4',
        }),
      );
    const persistence = {
      getProviderCredentials: vi.fn(async (_reference: unknown) => ({
        baseUrl: 'https://newapi.example.test/v1',
        apiKey: 'synthetic-yuan-worker-key',
      })),
      ensureRun: vi.fn(async (_input: unknown) => undefined),
      updateRun: vi.fn(async (_input: unknown) => undefined),
      upsertProviderJob: vi.fn(async (_input: unknown) => undefined),
      upsertRequestPromptRecord: vi.fn(async (_input: unknown) => undefined),
      recordRequestPromptOutcome: vi.fn(async (_input: unknown) => undefined),
    };
    const jobUpdates: unknown[] = [];
    const job: StubJob = {
      id: projectId,
      data: {
        runId: projectId,
        userId,
        snapshot,
        attempt: 1,
        provider: 'newapi',
        cancelRequested: false,
      },
      async updateData(data) {
        jobUpdates.push(structuredClone(data));
        this.data = data;
      },
      async updateProgress() {},
    };
    const resultArchiver = vi.fn<
      NonNullable<Parameters<typeof createRunWorker>[0]['resultArchiver']>
    >(async () => ({
      assetId: '123e4567-e89b-42d3-a456-426614174715',
      version: 1,
      mimeType: 'video/mp4',
    }));
    bullmqState.job = job;
    createRunWorker({
      connection: { host: '127.0.0.1', port: 6379 },
      stepDelayMs: 0,
      providerName: 'newapi',
      videoProvider: new NewApiVideoProvider({
        baseUrl: 'https://newapi.example.test/v1',
        apiKey: 'synthetic-yuan-worker-key',
        videoContract: 'newapi-video-v1',
        fetchImpl,
        pollIntervalMs: 0,
        maxPollAttempts: 1,
      }),
      assetReferenceResolver: new StoredAssetReferenceResolver(repository, blobStore, {
        providerAssetUrlSigner: signer,
      }),
      persistence,
      resultArchiver,
    });

    const result = await bullmqState.processor?.(job);

    expect(result).toMatchObject({ status: 'succeeded', progress: 100 });
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['https://newapi.example.test/v1/videos', 'POST'],
      ['https://newapi.example.test/v1/videos/task_yuan_mixed_public', 'GET'],
    ]);
    expect(signer).toHaveBeenCalledTimes(4);
    expect(repository.findVersion).toHaveBeenCalledTimes(4);
    expect(blobStore.get).toHaveBeenCalledTimes(4);
    const body = JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
    const expectedReferences = references;
    const expectedContent = expectedReferences.map((reference) => {
      const signedIndex = signer.mock.calls.findIndex(
        ([grant]) => grant.assetId === reference.assetId && grant.version === reference.version,
      );
      expect(signedIndex).toBeGreaterThanOrEqual(0);
      const signedUrl = signer.mock.results[signedIndex]!.value as string;
      const url = new URL(signedUrl);
      expect(url.origin).toBe('https://canvas.example.com');
      expect(url.pathname).toBe(
        `/v1/provider-assets/${reference.assetId}/versions/${reference.version}/content`,
      );
      expect(
        verifyProviderAssetAccessToken(url.searchParams.get('access_token')!, secret),
      ).toMatchObject({
        assetId: reference.assetId,
        version: reference.version,
        projectId,
        ownerId: userId,
      });
      expect(repository.findVersion).toHaveBeenCalledWith(reference.assetId, reference.version);
      expect(blobStore.get).toHaveBeenCalledWith(
        reference.contentKey,
        reference.content.length + 1,
      );
      return {
        type: `${reference.mediaType}_url`,
        role: `reference_${reference.mediaType}`,
        [`${reference.mediaType}_url`]: { url: signedUrl },
      };
    });
    expect(body).toEqual({
      model: modelAlias,
      prompt: expect.stringContaining('Animate these references in order:'),
      duration: 5,
      resolution: '720p',
      aspect_ratio: '9:16',
      metadata: {
        content: [{ type: 'text', text: body.prompt }, ...expectedContent],
        omni_reference_task_type: 'reference',
      },
    });
    expect(body.metadata.content).toHaveLength(5);
    expect(resultArchiver).toHaveBeenCalledOnce();
    expect(resultArchiver.mock.calls[0]![0]).toMatchObject({
      result: { mediaType: 'video', targetNodeId: 'node_target' },
      output: { kind: 'url', url: 'https://cdn.example.com/yuan-mixed.mp4', mimeType: 'video/mp4' },
    });
    expect(persistence.getProviderCredentials).toHaveBeenCalledWith({
      credentialId: userId,
      credentialVersion: 1,
    });
    expect(persistence.ensureRun).toHaveBeenCalledOnce();
    expect(persistence.upsertRequestPromptRecord).toHaveBeenCalledOnce();
    expect(persistence.upsertRequestPromptRecord.mock.calls[0]![0]).toMatchObject({
      record: {
        resources: expectedReferences.map((reference, sortOrder) => ({
          assetId: reference.assetId,
          assetVersion: reference.version,
          mediaType: reference.mediaType,
          role:
            reference.mediaType === 'image'
              ? 'referenceImage'
              : reference.mediaType === 'video'
                ? 'content'
                : 'audioTrack',
          sortOrder,
        })),
      },
    });
    expect(persistence.recordRequestPromptOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        sendStatus: 'sent',
        assetId: '123e4567-e89b-42d3-a456-426614174715',
        assetVersion: 1,
      }),
    );
    expect(persistence.upsertProviderJob).toHaveBeenCalledWith(
      expect.objectContaining({
        providerJob: expect.objectContaining({
          platformJobId: 'task_yuan_mixed_public',
          status: 'succeeded',
        }),
      }),
    );
    expect(persistence.updateRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'succeeded' }),
    );
    expect(jobUpdates.length).toBeGreaterThan(0);
    expect(snapshot).toEqual(original);
    expect(job.data.snapshot).toEqual(withTestExecutionBindings(original));
    const durable = JSON.stringify({
      original,
      job: job.data,
      jobUpdates,
      records: [
        ...persistence.ensureRun.mock.calls,
        ...persistence.updateRun.mock.calls,
        ...persistence.upsertProviderJob.mock.calls,
        ...persistence.upsertRequestPromptRecord.mock.calls,
        ...persistence.recordRequestPromptOutcome.mock.calls,
      ],
    });
    expect(durable).not.toMatch(
      /access_token|X-Amz-Signature|;base64,|https:\/\/canvas\.example\.com\/v1\/provider-assets\//,
    );
    expect(durable).not.toContain(secret);
    for (const reference of references) {
      expect(durable).not.toContain(reference.content.toString('base64'));
      expect(durable).not.toContain(reference.content.toString('utf8'));
    }
  });

  it.each(['mentions', 'link-and-mentions'])(
    '多图 %s 水合后按顺序提交 image[]，不同冻结版本保留且所有 job 更新均不含字节',
    async (kind) => {
      const firstVersion = Buffer.from('worker-frozen-image-version-one');
      const secondVersion = Buffer.from('worker-frozen-image-version-two');
      const otherImage = Buffer.from('worker-another-frozen-image');
      const otherImageId = '123e4567-e89b-42d3-a456-426614174712';
      const references = [
        { assetId: imageAssetId, assetVersion: 2 },
        { assetId: otherImageId, assetVersion: 1 },
        { assetId: imageAssetId, assetVersion: 1 },
        { assetId: imageAssetId, assetVersion: 2 },
      ];
      const durableSnapshot = promptMentionSnapshot({
        ...references[0]!,
        label: '参考图',
        mediaType: 'image',
      });
      durableSnapshot.modelAlias = 'gpt-image-1';
      const mentionReferences = kind === 'link-and-mentions' ? references.slice(1) : references;
      const blocks = mentionReferences.map((reference, index) => ({
        type: 'mention' as const,
        mentionId: `image-reference-${index}`,
        ...reference,
        label: `参考图 ${index + 1}`,
        mediaType: 'image' as const,
      }));
      durableSnapshot.nodes[0]!.data.promptDocument = {
        version: 1,
        blocks: [{ type: 'text', text: 'Combine these images in order.' }, ...blocks],
      };
      durableSnapshot.promptMentions = blocks.map(
        ({ mentionId, assetId, assetVersion, mediaType, label }, index) => ({
          mentionId,
          assetId,
          assetVersion,
          mediaType,
          label,
          nodeId: 'node_target',
          blockOrder: index + 1,
        }),
      );
      if (kind === 'link-and-mentions') {
        const linked = referenceSnapshot({
          sourceMediaType: 'image',
          targetMediaType: 'image',
          role: 'referenceImage',
          assetId: imageAssetId,
          mimeType: 'image/png',
          contentUrl: `/v1/assets/${imageAssetId}/versions/2/content`,
        });
        durableSnapshot.inputs = linked.inputs;
        durableSnapshot.inputs[0]!.sourceAssetVersion = 2;
        durableSnapshot.edges = linked.edges;
        durableSnapshot.nodes.unshift(linked.nodes[0]!);
      }
      const originalSnapshot = structuredClone(durableSnapshot);
      const { repository, blobStore } = fixtures({
        assets: [
          asset(imageAssetId, 'image', 'image/png', Buffer.from('latest-image-bytes'), projectId),
          asset(otherImageId, 'image', 'image/png', Buffer.from('latest-other-bytes'), projectId),
        ],
        versions: [
          {
            assetId: imageAssetId,
            version: 1,
            sizeBytes: BigInt(firstVersion.byteLength),
            contentKey: 'objects/frozen-first-v1',
          },
          {
            assetId: imageAssetId,
            version: 2,
            sizeBytes: BigInt(secondVersion.byteLength),
            contentKey: 'objects/frozen-first-v2',
          },
          {
            assetId: otherImageId,
            version: 1,
            sizeBytes: BigInt(otherImage.byteLength),
            contentKey: 'objects/frozen-other-v1',
          },
        ],
        blobs: {
          'objects/frozen-first-v1': firstVersion,
          'objects/frozen-first-v2': secondVersion,
          'objects/frozen-other-v1': otherImage,
        },
      });
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json({ data: [{ b64_json: Buffer.from('combined image').toString('base64') }] }),
        );
      const jobUpdates: unknown[] = [];
      const job: StubJob = {
        id: projectId,
        data: {
          runId: projectId,
          userId,
          snapshot: durableSnapshot,
          attempt: 1,
          provider: 'newapi',
          cancelRequested: false,
        },
        async updateData(data) {
          jobUpdates.push(structuredClone(data));
          this.data = data;
        },
        async updateProgress() {},
      };
      bullmqState.job = job;
      createRunWorker({
        connection: { host: '127.0.0.1', port: 6379 },
        stepDelayMs: 0,
        providerName: 'newapi',
        provider: new NewApiProvider({
          baseUrl: 'https://newapi.example.test/v1',
          apiKey: 'synthetic-test-key',
          fetchImpl,
        }),
        assetReferenceResolver: new StoredAssetReferenceResolver(repository, blobStore),
        resultArchiver: async () => ({
          assetId: 'asset_multiple_image_result',
          version: 1,
          mimeType: 'image/png',
        }),
      });

      await bullmqState.processor?.(job);

      expect(fetchImpl).toHaveBeenCalledOnce();
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe('https://newapi.example.test/v1/images/edits');
      const form = init!.body as FormData;
      expect(form.getAll('image')).toEqual([]);
      expect(form.getAll('image[]')).toHaveLength(3);
      expect(
        await Promise.all(
          form
            .getAll('image[]')
            .map(async (file) => Buffer.from(await (file as File).arrayBuffer())),
        ),
      ).toEqual([secondVersion, otherImage, firstVersion]);
      expect(repository.findVersion).toHaveBeenCalledTimes(3);
      expect(repository.findVersion).toHaveBeenCalledWith(imageAssetId, 1);
      expect(repository.findVersion).toHaveBeenCalledWith(imageAssetId, 2);
      expect(repository.findVersion).toHaveBeenCalledWith(otherImageId, 1);
      expect(blobStore.get).toHaveBeenCalledTimes(3);
      expect(durableSnapshot).toEqual(originalSnapshot);
      expect(job.data.snapshot).toEqual(withTestExecutionBindings(originalSnapshot));
      expect(jobUpdates.length).toBeGreaterThan(0);
      const durable = JSON.stringify([job.data, ...jobUpdates]);
      expect(durable).not.toContain('data:image/');
      for (const content of [firstVersion, secondVersion, otherImage]) {
        expect(durable).not.toContain(content.toString('base64'));
      }
    },
  );

  it.each(
    (['read-next-resource', 'capture-prompt'] as const).flatMap((phase) =>
      (['archived', 'revoked', 'deleted'] as const).map((change) => ({ phase, change })),
    ),
  )(
    '在 $phase 期间资源 $change 时不发出 Provider 请求，也不重读文件',
    async ({ phase, change }) => {
      const image = Buffer.from('private frozen image');
      const text = Buffer.from('Compare the image.');
      const privateAsset = asset(imageAssetId, 'image', 'image/png', image, null, userId);
      const textAsset = asset(textAssetId, 'text', 'text/plain', text, projectId);
      const durableSnapshot = referenceSnapshot({
        sourceMediaType: 'image',
        targetMediaType: 'text',
        role: 'content',
        assetId: imageAssetId,
        mimeType: 'image/png',
      });
      durableSnapshot.credentialId = userId;
      durableSnapshot.credentialVersion = 1;
      const mention = {
        nodeId: 'node_target',
        mentionId: 'document',
        assetId: textAssetId,
        assetVersion: 1,
        mediaType: 'text' as const,
        label: 'Document',
        blockOrder: 0,
      };
      durableSnapshot.promptMentions = [mention];
      durableSnapshot.nodes.find((node) => node.id === 'node_target')!.data.promptDocument = {
        version: 1,
        blocks: [{ type: 'mention', ...mention }],
      };
      const { repository, blobStore } = fixtures({
        assets: [privateAsset, textAsset],
        blobs: { 'objects/image-current': image, 'objects/text-current': text },
      });
      let changed = false;
      repository.findAsset.mockImplementation(async (id) => {
        if (id !== imageAssetId) return id === textAssetId ? textAsset : undefined;
        if (!changed) return privateAsset;
        if (change === 'deleted') return undefined;
        return change === 'archived'
          ? { ...privateAsset, status: 'archived' }
          : { ...privateAsset, ownerId: otherUserId };
      });
      blobStore.get.mockImplementation(async (key) => {
        if (key === 'objects/text-current') {
          if (phase === 'read-next-resource') changed = true;
          return text;
        }
        return key === 'objects/image-current' ? image : undefined;
      });
      const capture = vi.fn(async () => {
        if (phase === 'capture-prompt') changed = true;
      });
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json({ choices: [{ message: { content: 'Unexpected request' } }] }),
        );
      const job: StubJob = {
        id: projectId,
        data: {
          runId: projectId,
          userId,
          snapshot: durableSnapshot,
          attempt: 1,
          provider: 'newapi',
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
        stepDelayMs: 0,
        providerName: 'newapi',
        provider: new NewApiProvider({
          baseUrl: 'https://newapi.example.test/v1',
          apiKey: 'synthetic-test-key',
          fetchImpl,
        }),
        assetReferenceResolver: new StoredAssetReferenceResolver(repository, blobStore),
        persistence: {
          async getProviderCredentials() {
            return { baseUrl: 'https://newapi.example.test/v1', apiKey: 'synthetic-test-key' };
          },
          upsertRequestPromptRecord: capture,
          async recordRequestPromptOutcome() {},
          async upsertProviderJob() {},
          async updateRun() {},
        },
        resultArchiver: async () => ({
          assetId: 'asset_text_target',
          version: 1,
          mimeType: 'text/plain',
        }),
      });

      await expect(bullmqState.processor?.(job)).rejects.toThrow(
        change === 'archived'
          ? 'is archived'
          : change === 'revoked'
            ? 'does not belong to the run project'
            : 'was not found',
      );
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(capture).toHaveBeenCalledTimes(phase === 'capture-prompt' ? 1 : 0);
      expect(blobStore.get).toHaveBeenCalledTimes(2);
      expect(repository.findVersion).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(job.data)).not.toContain(image.toString('base64'));
    },
  );

  it.each([
    { mediaType: 'text', mimeType: 'text/markdown', kind: 'mention' },
    { mediaType: 'image', mimeType: 'image/png', kind: 'mention' },
    { mediaType: 'audio', mimeType: 'audio/wav', kind: 'mention' },
    { mediaType: 'video', mimeType: 'video/mp4', kind: 'mention' },
    { mediaType: 'image', mimeType: 'image/png', kind: 'link' },
    { mediaType: 'audio', mimeType: 'audio/wav', kind: 'link' },
    { mediaType: 'video', mimeType: 'video/mp4', kind: 'link' },
  ] as const)(
    '文字目标的 $mediaType $kind 将冻结内容送入聊天接口',
    async ({ mediaType, mimeType, kind }) => {
      const content = Buffer.from(`frozen-${mediaType}-reference`);
      const durableSnapshot =
        kind === 'mention'
          ? promptMentionSnapshot({
              assetId: imageAssetId,
              assetVersion: 2,
              label: '参考素材',
              mediaType,
            })
          : referenceSnapshot({
              sourceMediaType: mediaType,
              targetMediaType: 'text',
              role: 'content',
              assetId: imageAssetId,
              mimeType,
              contentUrl: `/v1/assets/${imageAssetId}/versions/2/content`,
            });
      const target = durableSnapshot.nodes.find((node) => node.id === 'node_target')!;
      target.type = 'text';
      target.data.mediaType = 'text';
      target.data.prompt = 'Describe this resource.';
      const { repository, blobStore } = fixtures({
        assets: [
          asset(imageAssetId, mediaType, mimeType, Buffer.from('current-version'), projectId),
        ],
        versions: [
          {
            assetId: imageAssetId,
            version: 2,
            sizeBytes: BigInt(content.byteLength),
            contentKey: 'objects/frozen-v2',
          },
        ],
        blobs: { 'objects/frozen-v2': content },
      });
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ choices: [{ message: { content: 'ACCEPTANCE_OK' } }] }));
      const provider = new NewApiProvider({
        baseUrl: 'https://newapi.example.test/v1',
        apiKey: 'synthetic-test-key',
        fetchImpl,
      });
      const job: StubJob = {
        id: projectId,
        data: {
          runId: projectId,
          userId,
          snapshot: durableSnapshot,
          attempt: 1,
          provider: 'newapi',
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
        stepDelayMs: 0,
        assetReferenceResolver: new StoredAssetReferenceResolver(repository, blobStore),
        providerName: 'newapi',
        provider,
        resultArchiver: async () => ({
          assetId: 'asset_text_target',
          version: 1,
          mimeType: 'text/plain',
        }),
      });

      await bullmqState.processor?.(job);

      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://newapi.example.test/v1/chat/completions');
      const body = JSON.parse(fetchImpl.mock.calls[0]?.[1]?.body as string);
      expect(JSON.stringify(body.messages)).toContain(
        mediaType === 'text' ? content.toString('utf8') : content.toString('base64'),
      );
      expect(repository.findVersion).toHaveBeenCalledWith(imageAssetId, 2);
      expect(JSON.stringify(job.data)).not.toContain(content.toString('base64'));
      expect(JSON.stringify(job.data)).not.toContain('data:image/');
    },
  );

  it('uses the frozen asset version when a completed upstream node is recovered', async () => {
    const current = Buffer.from('newer mutable content', 'utf8');
    const frozen = Buffer.from('frozen generated result', 'utf8');
    const durableSnapshot = referenceSnapshot({
      assetId: textAssetId,
      sourceMode: 'generate',
      prompt: 'old generation instruction',
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(textAssetId, 'text', 'text/plain', current, projectId)],
      versions: [
        {
          assetId: textAssetId,
          version: 2,
          sizeBytes: BigInt(frozen.byteLength),
          contentKey: 'objects/text-v2',
        },
      ],
      blobs: { 'objects/text-current': current, 'objects/text-v2': frozen },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);
    let providerSnapshot: RunSnapshot | undefined;
    const job: StubJob = {
      id: projectId,
      data: {
        runId: projectId,
        snapshot: durableSnapshot,
        attempt: 2,
        provider: 'mock',
        workflowState: {
          nodes: [
            {
              nodeId: 'node_source',
              status: 'succeeded',
              result: {
                provider: 'mock',
                summary: 'recovered upstream',
                targetNodeId: 'node_source',
                mediaType: 'text',
                inputCount: 0,
                asset: {
                  assetId: textAssetId,
                  version: 2,
                  mimeType: 'text/plain',
                },
              },
            },
            { nodeId: 'node_target', status: 'pending' },
          ],
        },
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
      stepDelayMs: 0,
      assetReferenceResolver: resolver,
      provider: {
        async execute(request) {
          providerSnapshot = request.snapshot;
          return {
            result: {
              provider: 'mock',
              summary: 'generated from recovered input',
              targetNodeId: 'node_target',
              mediaType: 'image' as const,
              inputCount: request.snapshot.inputs.length,
            },
            output: {
              mediaType: 'image' as const,
              kind: 'url' as const,
              url: 'https://assets.example/recovered.png',
              mimeType: 'image/png',
            },
          };
        },
      },
      resultArchiver: async () => ({
        assetId: 'asset_recovered_target',
        version: 1,
        mimeType: 'image/png',
      }),
    });

    await bullmqState.processor?.(job);

    expect(repository.findVersion).toHaveBeenCalledWith(textAssetId, 2);
    expect(providerSnapshot?.inputs[0]?.snapshot.data).toMatchObject({
      prompt: undefined,
      contentUrl: `data:text/plain;base64,${frozen.toString('base64')}`,
    });
    expect(providerSnapshot?.inputs[0]?.snapshot.data.contentUrl).not.toContain(
      current.toString('base64'),
    );
    expect(JSON.stringify(job.data)).not.toContain(frozen.toString('base64'));
  });

  it.each([
    { name: 'duration metadata present', durationSeconds: 7.25 },
    { name: 'duration metadata absent', durationSeconds: undefined },
  ])(
    'uses a newly archived upstream video version without inheriting old duration: $name',
    async ({ durationSeconds }) => {
      const versionOne = Buffer.from('generated video version one');
      const versionTwo = Buffer.from(`generated video version two ${String(durationSeconds)}`);
      const upstreamNode = {
        id: 'node_generated_video',
        type: 'video' as const,
        position: { x: 0, y: 0 },
        data: {
          label: 'Generated source video',
          mediaType: 'video' as const,
          mode: 'generate' as const,
          modelAlias: 'upstream-video-model',
          videoMode: 'text_to_video' as const,
          prompt: 'Generate a source clip.',
          assetId: videoAssetId,
          contentUrl: `/v1/assets/${videoAssetId}/versions/1/content`,
          mimeType: 'video/mp4',
        },
      };
      const targetNode = {
        id: 'node_wan_target',
        type: 'video' as const,
        position: { x: 300, y: 0 },
        data: {
          label: 'Wan target',
          mediaType: 'video' as const,
          mode: 'generate' as const,
          videoMode: 'omni_reference' as const,
          prompt: 'Continue the archived clip.',
        },
      };
      const durableSnapshot: RunSnapshot = {
        projectId,
        canvasRevision: 1,
        targetNodeId: targetNode.id,
        modelAlias: 'wan3.0-video',
        parameters: { duration: 5, resolution: '720p', aspectRatio: '16:9' },
        submittedAt: '2026-08-27T00:00:00.000Z',
        nodes: [upstreamNode, targetNode],
        edges: [
          {
            id: 'edge_generated_wan',
            sourceNodeId: upstreamNode.id,
            sourceHandle: 'output:video',
            targetNodeId: targetNode.id,
            targetHandle: 'input:content',
            order: 0,
          },
        ],
        inputs: [
          {
            nodeId: upstreamNode.id,
            role: 'content',
            sortOrder: 0,
            sourceAssetId: videoAssetId,
            sourceAssetVersion: 1,
            sourceDurationSeconds: 4,
            snapshot: upstreamNode,
          },
        ],
      };
      const { repository, blobStore } = fixtures({
        assets: [asset(videoAssetId, 'video', 'video/mp4', versionTwo, projectId)],
        versions: [
          {
            assetId: videoAssetId,
            version: 1,
            sizeBytes: BigInt(versionOne.byteLength),
            contentKey: 'objects/generated-video-v1',
            durationSeconds: 4,
          },
          {
            assetId: videoAssetId,
            version: 2,
            sizeBytes: BigInt(versionTwo.byteLength),
            contentKey: 'objects/generated-video-v2',
            ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          },
        ],
        blobs: {
          'objects/generated-video-v1': versionOne,
          'objects/generated-video-v2': versionTwo,
        },
      });
      blobStore.createProviderGetUrl = vi.fn(
        async () => 'https://objects.example.com/canvas/objects/generated-video-v2?signature=test',
      );
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: 'wan-target-task', status: 'queued' })),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              id: 'wan-target-task',
              status: 'completed',
              video: { url: 'https://cdn.example.com/wan-target.mp4' },
            }),
          ),
        );
      const targetProvider = new NewApiVideoProvider({
        baseUrl: 'https://newapi.example.test/v1',
        apiKey: 'synthetic-test-key',
        videoContract: 'newapi-video-v1',
        fetchImpl,
        pollIntervalMs: 0,
        maxPollAttempts: 1,
      });
      let targetProviderSnapshot: RunSnapshot | undefined;
      const job: StubJob = {
        id: projectId,
        data: {
          runId: projectId,
          userId,
          snapshot: durableSnapshot,
          attempt: 1,
          provider: 'newapi',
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
        stepDelayMs: 0,
        providerName: 'newapi',
        videoProvider: {
          async execute(request) {
            if (request.snapshot.targetNodeId === upstreamNode.id) {
              return {
                result: {
                  provider: 'newapi',
                  summary: 'generated upstream video',
                  targetNodeId: upstreamNode.id,
                  mediaType: 'video' as const,
                  inputCount: 0,
                },
                output: {
                  mediaType: 'video' as const,
                  kind: 'url' as const,
                  url: 'https://cdn.example.com/generated-video-v2.mp4',
                  mimeType: 'video/mp4',
                },
              };
            }
            targetProviderSnapshot = request.snapshot;
            return targetProvider.execute(request);
          },
        },
        assetReferenceResolver: new StoredAssetReferenceResolver(repository, blobStore),
        resultArchiver: async ({ result }) =>
          result.targetNodeId === upstreamNode.id
            ? { assetId: videoAssetId, version: 2, mimeType: 'video/mp4' }
            : {
                assetId: '123e4567-e89b-42d3-a456-426614174713',
                version: 1,
                mimeType: 'video/mp4',
              },
      });

      await bullmqState.processor?.(job);

      expect(repository.findVersion).toHaveBeenCalledWith(videoAssetId, 2);
      expect(repository.findVersion).not.toHaveBeenCalledWith(videoAssetId, 1);
      expect(targetProviderSnapshot?.inputs[0]).toMatchObject({
        sourceAssetId: videoAssetId,
        sourceAssetVersion: 2,
      });
      expect(targetProviderSnapshot?.inputs[0]?.sourceDurationSeconds).toBe(durationSeconds);
      const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
      if (durationSeconds === undefined) {
        expect(body.metadata).not.toHaveProperty('reference_video_durations');
      } else {
        expect(body.metadata.reference_video_durations).toEqual([durationSeconds]);
      }
    },
  );

  it('passes only a transient hydrated snapshot to the provider', async () => {
    const content = Buffer.from('A frozen prompt', 'utf8');
    const durableSnapshot = referenceSnapshot({
      assetId: textAssetId,
      contentUrl: `/v1/assets/${textAssetId}/versions/1/content`,
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(textAssetId, 'text', 'text/plain', content, null, userId)],
      blobs: { 'objects/text-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);
    let providerSnapshot: RunSnapshot | undefined;
    const job: StubJob = {
      id: projectId,
      data: {
        runId: projectId,
        userId,
        snapshot: durableSnapshot,
        attempt: 1,
        provider: 'mock',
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
      stepDelayMs: 0,
      assetReferenceResolver: resolver,
      provider: {
        async execute(request) {
          providerSnapshot = request.snapshot;
          return {
            result: {
              provider: 'mock',
              summary: 'generated',
              targetNodeId: 'node_target',
              mediaType: 'image' as const,
              inputCount: request.snapshot.inputs.length,
            },
            output: {
              mediaType: 'image' as const,
              kind: 'url' as const,
              url: 'https://assets.example/generated.png',
              mimeType: 'image/png',
            },
          };
        },
      },
      resultArchiver: async () => ({
        assetId: 'asset_transient_target',
        version: 1,
        mimeType: 'image/png',
      }),
    });

    await bullmqState.processor?.(job);

    expect(providerSnapshot?.inputs[0]?.snapshot.data.contentUrl).toBe(
      `data:text/plain;base64,${content.toString('base64')}`,
    );
    expect(JSON.stringify(job.data)).not.toContain('data:text/plain');
    expect(JSON.stringify(job.data)).not.toContain(content.toString('base64'));
    expect(job.data).toMatchObject({
      snapshot: {
        inputs: [
          {
            snapshot: {
              data: { contentUrl: `/v1/assets/${textAssetId}/versions/1/content` },
            },
          },
        ],
      },
    });
  });

  it('无能力声明的图片引用按冻结版本水合后发送 edits，媒体内容不进入任务存储', async () => {
    const content = Buffer.from('resolved image bytes');
    const durableSnapshot = promptMentionSnapshot({
      assetId: imageAssetId,
      assetVersion: 2,
      label: '产品图',
      mediaType: 'image',
    });
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      versions: [
        {
          assetId: imageAssetId,
          version: 2,
          sizeBytes: BigInt(content.byteLength),
          contentKey: 'objects/image-v2',
        },
      ],
      blobs: { 'objects/image-v2': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);
    let providerMentions: unknown;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ data: [{ b64_json: Buffer.from('generated image').toString('base64') }] }),
      );
    const provider = new NewApiProvider({
      baseUrl: 'https://newapi.example.test/v1',
      apiKey: 'synthetic-test-key',
      fetchImpl,
    });
    const job: StubJob = {
      id: projectId,
      data: {
        runId: projectId,
        userId,
        snapshot: durableSnapshot,
        attempt: 1,
        provider: 'newapi',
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
      stepDelayMs: 0,
      assetReferenceResolver: resolver,
      providerName: 'newapi',
      provider: {
        async execute(request) {
          providerMentions = request.resolvedMentions;
          return provider.execute(request);
        },
      },
      resultArchiver: async () => ({
        assetId: 'asset_resolved_target',
        version: 1,
        mimeType: 'image/png',
      }),
    });

    await bullmqState.processor?.(job);

    expect(providerMentions).toMatchObject([
      {
        nodeId: 'node_target',
        mentionId: 'mention-1',
        assetId: imageAssetId,
        assetVersion: 2,
        blockOrder: 1,
        source: {
          kind: 'data-url',
          mimeType: 'image/png',
          dataUrl: `data:image/png;base64,${content.toString('base64')}`,
        },
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://newapi.example.test/v1/images/edits');
    const form = init!.body as FormData;
    expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(content);
    expect(repository.findVersion).toHaveBeenCalledWith(imageAssetId, 2);
    expect(JSON.stringify(job.data)).not.toContain(content.toString('base64'));
  });

  it('上游只收公网参考图时图片引用也签发地址，不再内联 base64', async () => {
    const content = Buffer.from('resolved image bytes');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'image',
      role: 'referenceImage',
      assetId: imageAssetId,
      modelAlias: 'banana2',
    });
    snapshot.imageEditCapability = { declared: true, referenceImages: 'public-url' };
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      blobs: { 'objects/image-current': content },
    });
    const siteSigner = vi.fn(
      createProviderAssetUrlSignerFromEnvironment({
        CANVAS_WEB_URL: 'https://canvas.example.com',
        API_JWT_SECRET: 'synthetic-site-secret',
      })!,
    );
    const resolver = new StoredAssetReferenceResolver(repository, blobStore, {
      providerAssetUrlSigner: siteSigner,
    });

    const hydrated = await resolver.resolve(snapshot, { userId });

    expect(siteSigner).toHaveBeenCalledOnce();
    const contentUrl = hydrated.inputs[0]!.snapshot.data.contentUrl!;
    expect(contentUrl).toMatch(/^https:\/\/canvas\.example\.com\/v1\/provider-assets\//);
    expect(contentUrl).not.toContain('base64');
  });

  it('声明公网参考图却拿不到签名能力时在 Provider 请求前失败', async () => {
    const content = Buffer.from('resolved image bytes');
    const snapshot = referenceSnapshot({
      sourceMediaType: 'image',
      targetMediaType: 'image',
      role: 'referenceImage',
      assetId: imageAssetId,
      modelAlias: 'banana2',
    });
    snapshot.imageEditCapability = { declared: true, referenceImages: 'public-url' };
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      blobs: { 'objects/image-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);

    // 内联 base64 会被上游拒绝，所以这里必须显式失败而不是静默降级。
    await expect(resolver.resolve(snapshot, { userId })).rejects.toThrow(/公网 HTTPS/);
  });

  it.each([false, true])('渠道视频参考必须使用 HTTPS 签名地址（签名器：%s）', async (hasSigner) => {
    const content = Buffer.from('synthetic channel reference');
    const snapshot = withTestExecutionBindings(
      referenceSnapshot({
        sourceMediaType: 'image',
        targetMediaType: 'video',
        role: 'referenceImage',
        assetId: imageAssetId,
        modelAlias: '/future/channel-video',
      }),
    );
    snapshot.executionBindings![snapshot.targetNodeId]!.videoReferences = {
      version: 1,
      adapter: 'seedance-video',
      tokenSyntax: 'numbered-media',
      maxImages: 30,
      maxVideos: 10,
      maxAudios: 10,
    };
    const before = structuredClone(snapshot);
    const { repository, blobStore } = fixtures({
      assets: [asset(imageAssetId, 'image', 'image/png', content, projectId)],
      blobs: { 'objects/image-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(
      repository,
      blobStore,
      hasSigner
        ? {
            providerAssetUrlSigner: createProviderAssetUrlSignerFromEnvironment({
              CANVAS_WEB_URL: 'https://canvas.example.com',
              API_JWT_SECRET: 'synthetic-site-secret',
            })!,
          }
        : {},
    );
    if (hasSigner) {
      const hydrated = await resolver.resolve(snapshot, { userId });
      expect(hydrated.inputs[0]!.snapshot.data.contentUrl).toMatch(
        /^https:\/\/canvas\.example\.com\/v1\/provider-assets\//,
      );
      expect(hydrated.executionBindings).toEqual(snapshot.executionBindings);
    } else {
      await expect(resolver.resolve(snapshot, { userId })).rejects.toThrow(/公网 HTTPS/);
    }
    expect(snapshot).toEqual(before);
  });

  it('redacts transient asset bytes when a provider echoes its request in an error', async () => {
    const content = Buffer.from('never persist this prompt', 'utf8');
    const durableSnapshot = referenceSnapshot({ assetId: textAssetId });
    const { repository, blobStore } = fixtures({
      assets: [asset(textAssetId, 'text', 'text/plain', content, projectId)],
      blobs: { 'objects/text-current': content },
    });
    const resolver = new StoredAssetReferenceResolver(repository, blobStore);
    const loggedErrors: unknown[] = [];
    const persistedRuns: unknown[] = [];
    const logger = {
      child() {
        return this;
      },
      debug() {},
      info() {},
      warn() {},
      error(bindings: unknown) {
        loggedErrors.push(bindings);
      },
    };
    const job: StubJob = {
      id: projectId,
      data: {
        runId: projectId,
        snapshot: durableSnapshot,
        attempt: 1,
        provider: 'mock',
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
      stepDelayMs: 0,
      logger,
      assetReferenceResolver: resolver,
      persistence: {
        async upsertProviderJob() {},
        async updateRun(input) {
          persistedRuns.push(input);
        },
      },
      provider: {
        async execute(request) {
          throw new Error(
            `provider echoed ${request.snapshot.inputs[0]?.snapshot.data.contentUrl}`,
          );
        },
      },
    });

    await expect(bullmqState.processor?.(job)).rejects.toThrow('[REDACTED_ASSET_DATA]');

    const encoded = content.toString('base64');
    expect(JSON.stringify(job.data)).not.toContain(encoded);
    expect(JSON.stringify(loggedErrors)).not.toContain(encoded);
    expect(JSON.stringify(persistedRuns)).not.toContain(encoded);
    expect(JSON.stringify(loggedErrors)).toContain('[REDACTED_ASSET_DATA]');
    expect(JSON.stringify(persistedRuns)).toContain('[REDACTED_ASSET_DATA]');
  });

  it.each([
    'https://objects.example.com/canvas/objects/video-current?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=never-persist-this-signature',
    'https://canvas.example.com/v1/provider-assets/asset/versions/1/content?access_token=never-persist-this-signature',
  ])(
    'redacts a transient signed asset URL from job state, logs and persisted errors: %s',
    async (signedUrl) => {
      const content = Buffer.from('provider-readable frozen video');
      const durableSnapshot = referenceSnapshot({
        sourceMediaType: 'video',
        targetMediaType: 'video',
        role: 'content',
        assetId: imageAssetId,
        mimeType: 'video/mp4',
        modelAlias: 'wan3.0-video',
      });
      const { repository, blobStore } = fixtures({
        assets: [asset(imageAssetId, 'video', 'video/mp4', content, projectId)],
        blobs: { 'objects/video-current': content },
      });
      blobStore.createProviderGetUrl = vi.fn(async () => signedUrl);
      const loggedErrors: unknown[] = [];
      const persistedRuns: unknown[] = [];
      const logger = {
        child() {
          return this;
        },
        debug() {},
        info() {},
        warn() {},
        error(bindings: unknown) {
          loggedErrors.push(bindings);
        },
      };
      const job: StubJob = {
        id: projectId,
        data: {
          runId: projectId,
          snapshot: durableSnapshot,
          attempt: 1,
          provider: 'mock',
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
        stepDelayMs: 0,
        logger,
        assetReferenceResolver: new StoredAssetReferenceResolver(repository, blobStore),
        persistence: {
          async upsertProviderJob() {},
          async updateRun(input) {
            persistedRuns.push(input);
          },
        },
        provider: {
          async execute(request) {
            throw new Error(
              `provider echoed ${request.snapshot.inputs[0]?.snapshot.data.contentUrl}`,
            );
          },
        },
      });

      await expect(bullmqState.processor?.(job)).rejects.toThrow('[REDACTED_ASSET_URL]');

      for (const value of [job.data, loggedErrors, persistedRuns]) {
        const serialized = JSON.stringify(value);
        expect(serialized).not.toContain('never-persist-this-signature');
        expect(serialized).not.toContain('X-Amz-Signature');
      }
      expect(JSON.stringify(loggedErrors)).toContain('[REDACTED_ASSET_URL]');
      expect(JSON.stringify(persistedRuns)).toContain('[REDACTED_ASSET_URL]');
    },
  );
});

function referenceSnapshot(options: {
  sourceMediaType?: MediaType;
  targetMediaType?: 'text' | 'image' | 'video';
  role?: 'prompt' | 'firstFrame' | 'content' | 'referenceImage' | 'audioTrack';
  assetId: string;
  sourceMode?: 'source' | 'generate';
  contentUrl?: string | null;
  mimeType?: string;
  prompt?: string;
  modelAlias?: string;
}): RunSnapshot {
  const sourceMediaType = options.sourceMediaType ?? 'text';
  const targetMediaType = options.targetMediaType ?? 'image';
  const role = options.role ?? 'prompt';
  const source = {
    id: 'node_source',
    type: sourceMediaType,
    position: { x: 0, y: 0 },
    data: {
      label: 'Source',
      mediaType: sourceMediaType,
      mode: options.sourceMode ?? ('source' as const),
      assetId: options.assetId,
      ...(options.contentUrl === null
        ? {}
        : {
            contentUrl: options.contentUrl ?? `/v1/assets/${options.assetId}/versions/1/content`,
          }),
      ...(options.sourceMode === 'generate' ? { modelAlias: 'source-model' } : {}),
      ...(options.mimeType ? { mimeType: options.mimeType } : {}),
      ...(options.prompt ? { prompt: options.prompt } : {}),
    },
  };
  const target = {
    id: 'node_target',
    type: targetMediaType,
    position: { x: 200, y: 0 },
    data: {
      label: 'Target',
      mediaType: targetMediaType,
      mode: 'generate' as const,
      ...(targetMediaType === 'video'
        ? {
            videoMode:
              role === 'firstFrame' ? ('first_frame' as const) : ('omni_reference' as const),
          }
        : {}),
    },
  };
  return {
    projectId,
    canvasRevision: 1,
    targetNodeId: target.id,
    modelAlias: options.modelAlias ?? 'target-model',
    parameters: {},
    submittedAt: '2026-08-27T00:00:00.000Z',
    nodes: [source, target],
    edges: [
      {
        id: 'edge_source_target',
        sourceNodeId: source.id,
        sourceHandle: `output:${sourceMediaType}`,
        targetNodeId: target.id,
        targetHandle: `input:${role}`,
        order: 0,
      },
    ],
    inputs: [
      {
        nodeId: source.id,
        role,
        sortOrder: 0,
        sourceAssetId: options.assetId,
        snapshot: source,
      },
    ],
  };
}

function promptMentionSnapshot(options: {
  assetId: string;
  assetVersion: number;
  label: string;
  mediaType: MediaType;
  repeat?: boolean;
  modelAlias?: string;
  targetMediaType?: 'image' | 'video';
}): RunSnapshot {
  const blocks = [
    { type: 'text' as const, text: '请使用 ' },
    {
      type: 'mention' as const,
      mentionId: 'mention-1',
      assetId: options.assetId,
      assetVersion: options.assetVersion,
      label: options.label,
      mediaType: options.mediaType,
    },
    ...(options.repeat
      ? [
          { type: 'text' as const, text: ' 和 ' },
          {
            type: 'mention' as const,
            mentionId: 'mention-2',
            assetId: options.assetId,
            assetVersion: options.assetVersion,
            label: options.label,
            mediaType: options.mediaType,
          },
        ]
      : []),
  ];
  const targetMediaType = options.targetMediaType ?? 'image';
  const target = {
    id: 'node_target',
    type: targetMediaType,
    position: { x: 200, y: 0 },
    data: {
      label: 'Target',
      mediaType: targetMediaType,
      mode: 'generate' as const,
      ...(targetMediaType === 'video' ? { videoMode: 'omni_reference' as const } : {}),
      promptDocument: { version: 1 as const, blocks },
    },
  };
  const mentions = blocks
    .filter((block) => block.type === 'mention')
    .map((block, index) => ({
      nodeId: target.id,
      mentionId: block.mentionId,
      assetId: block.assetId,
      assetVersion: options.assetVersion,
      mediaType: block.mediaType,
      label: block.label,
      blockOrder: index * 2 + 1,
    }));
  return {
    projectId,
    canvasRevision: 1,
    targetNodeId: target.id,
    modelAlias: options.modelAlias ?? 'target-model',
    parameters: {},
    submittedAt: '2026-08-27T00:00:00.000Z',
    nodes: [target],
    edges: [],
    inputs: [],
    promptMentions: mentions,
  };
}

function asset(
  id: string,
  mediaType: MediaType,
  mimeType: string,
  content: Buffer,
  ownerProjectId: string | null,
  ownerId: string | null = null,
): StoredAssetReference {
  return {
    id,
    projectId: ownerProjectId,
    ownerId,
    mediaType,
    mimeType,
    sizeBytes: BigInt(content.byteLength),
    contentKey: `objects/${mediaType}-current`,
  };
}

function fixtures(
  input: {
    assets?: StoredAssetReference[];
    versions?: StoredAssetVersionReference[];
    blobs?: Record<string, Buffer>;
  } = {},
): {
  repository: AssetReferenceRepository & {
    findAsset: ReturnType<typeof vi.fn<AssetReferenceRepository['findAsset']>>;
    findVersion: ReturnType<typeof vi.fn<AssetReferenceRepository['findVersion']>>;
  };
  blobStore: AssetReferenceBlobStore & {
    get: ReturnType<typeof vi.fn<AssetReferenceBlobStore['get']>>;
  };
} {
  const assets = new Map((input.assets ?? []).map((entry) => [entry.id, entry]));
  const versionRows =
    input.versions ??
    (input.assets ?? []).map((entry) => ({
      assetId: entry.id,
      version: 1,
      sizeBytes: entry.sizeBytes,
      contentKey: entry.contentKey,
    }));
  const versions = new Map(
    versionRows.map((entry) => [`${entry.assetId}:${entry.version}`, entry]),
  );
  const blobs = new Map(Object.entries(input.blobs ?? {}));
  const findAsset = vi.fn<AssetReferenceRepository['findAsset']>(async (assetId) =>
    assets.get(assetId),
  );
  const findVersion = vi.fn<AssetReferenceRepository['findVersion']>(async (assetId, version) =>
    versions.get(`${assetId}:${version}`),
  );
  const get = vi.fn<AssetReferenceBlobStore['get']>(async (key) => {
    const content = blobs.get(key);
    return content ? Buffer.from(content) : undefined;
  });
  return {
    repository: { findAsset, findVersion },
    blobStore: { get },
  };
}

describe('香港 OSS 镜像直链签发与回落', () => {
  const mirrorUrl =
    'https://canvas-media-hk-120928.s3.oss-cn-hongkong.aliyuncs.com/assets/mirrored-v1?X-Amz-Signature=synthetic';
  const fallbackUrl =
    'https://canvas.example.com/v1/provider-assets/asset/versions/1/content?access_token=synthetic';

  it('带 hk-v1 标记的图片（版本级或 v1 资产级）与视频优先使用香港 OSS 直链并通过预检', async () => {
    const imageBytes = Buffer.from('hk-mirrored-image');
    const videoBytes = Buffer.from('hk-mirrored-video');
    const { repository, blobStore } = fixtures({
      assets: [
        {
          ...asset(imageAssetId, 'image', 'image/png', imageBytes, projectId),
          metadata: { imageMirror: 'hk-v1' },
        },
        asset(videoAssetId, 'video', 'video/mp4', videoBytes, projectId),
      ],
      versions: [
        {
          assetId: imageAssetId,
          version: 1,
          sizeBytes: BigInt(imageBytes.byteLength),
          contentKey: 'objects/image-current',
        },
        {
          assetId: videoAssetId,
          version: 1,
          sizeBytes: BigInt(videoBytes.byteLength),
          contentKey: 'objects/video-current',
          metadata: { videoMirror: 'hk-v1' },
        },
      ],
      blobs: {
        'objects/image-current': imageBytes,
        'objects/video-current': videoBytes,
      },
    });
    const hongKongMirrorUrlSigner = vi.fn<HongKongMirrorUrlSigner>(async () => mirrorUrl);
    const providerAssetUrlSigner = vi.fn(() => fallbackUrl);
    const providerAssetPreflight = vi.fn(async () => undefined);
    const resolver = new StoredAssetReferenceResolver(repository, blobStore, {
      hongKongMirrorUrlSigner,
      providerAssetUrlSigner,
      providerAssetPreflight,
    });

    const imageSnapshot = await resolver.resolve(
      referenceSnapshot({
        sourceMediaType: 'image',
        targetMediaType: 'video',
        role: 'firstFrame',
        assetId: imageAssetId,
        mimeType: 'image/png',
        modelAlias: 'kling4.5极速版',
      }),
      { userId },
    );
    expect(imageSnapshot.inputs[0]?.snapshot.data.contentUrl).toBe(mirrorUrl);
    expect(hongKongMirrorUrlSigner).toHaveBeenCalledWith('objects/image-current', {
      expiresIn: 3600,
      contentType: 'image/png',
      sizeBytes: imageBytes.byteLength,
      mediaType: 'image',
    });
    expect(providerAssetPreflight).toHaveBeenCalledWith(mirrorUrl, 'image');
    expect(providerAssetUrlSigner).not.toHaveBeenCalled();

    const videoSnapshot = await resolver.resolve(
      referenceSnapshot({
        sourceMediaType: 'video',
        targetMediaType: 'video',
        role: 'content',
        assetId: videoAssetId,
        mimeType: 'video/mp4',
        modelAlias: 'wan3.0-video',
      }),
      { userId },
    );
    expect(videoSnapshot.inputs[0]?.snapshot.data.contentUrl).toBe(mirrorUrl);
    expect(providerAssetPreflight).toHaveBeenCalledWith(mirrorUrl, 'video');
    expect(providerAssetUrlSigner).not.toHaveBeenCalled();
  });

  it('无 hk-v1、本地上传文件、或 v2 仅资产级带标记时仍走本站 /v1/provider-assets/ 路由', async () => {
    const content = Buffer.from('non-mirrored-image');
    const localRoot = await mkdtemp(join(tmpdir(), 'canvas-hk-mirror-local-'));
    try {
      const localKey = 'local-image';
      await mkdir(join(localRoot, 'objects'), { recursive: true });
      await writeFile(join(localRoot, 'objects', localKey), content);

      const { repository, blobStore } = fixtures({
        assets: [
          asset(imageAssetId, 'image', 'image/png', content, projectId),
          {
            ...asset(videoAssetId, 'image', 'image/png', content, projectId),
            contentKey: localKey,
            metadata: { imageMirror: 'hk-v1' },
          },
          {
            ...asset(textAssetId, 'image', 'image/png', content, projectId),
            metadata: { imageMirror: 'hk-v1' },
          },
        ],
        versions: [
          {
            assetId: imageAssetId,
            version: 1,
            sizeBytes: BigInt(content.byteLength),
            contentKey: 'objects/image-current',
          },
          {
            assetId: videoAssetId,
            version: 1,
            sizeBytes: BigInt(content.byteLength),
            contentKey: localKey,
            metadata: { imageMirror: 'hk-v1' },
          },
          {
            assetId: textAssetId,
            version: 2,
            sizeBytes: BigInt(content.byteLength),
            contentKey: 'objects/image-v2',
          },
        ],
        blobs: {
          'objects/image-current': content,
          'objects/image-v2': content,
        },
      });
      const hongKongMirrorUrlSigner = vi.fn<HongKongMirrorUrlSigner>(async () => mirrorUrl);
      const providerAssetUrlSigner = vi.fn(() => fallbackUrl);
      const resolver = new StoredAssetReferenceResolver(repository, blobStore, {
        uploadLocalRoot: localRoot,
        hongKongMirrorUrlSigner,
        providerAssetUrlSigner,
      });

      const plain = await resolver.resolve(
        referenceSnapshot({
          sourceMediaType: 'image',
          targetMediaType: 'video',
          role: 'firstFrame',
          assetId: imageAssetId,
          mimeType: 'image/png',
          modelAlias: 'kling4.5极速版',
        }),
        { userId },
      );
      const fromLocal = await resolver.resolve(
        referenceSnapshot({
          sourceMediaType: 'image',
          targetMediaType: 'video',
          role: 'firstFrame',
          assetId: videoAssetId,
          mimeType: 'image/png',
          modelAlias: 'kling4.5极速版',
        }),
        { userId },
      );
      const v2Snapshot = referenceSnapshot({
        sourceMediaType: 'image',
        targetMediaType: 'video',
        role: 'firstFrame',
        assetId: textAssetId,
        mimeType: 'image/png',
        modelAlias: 'kling4.5极速版',
      });
      const v2Input = v2Snapshot.inputs[0]!;
      const v2 = await resolver.resolve(
        {
          ...v2Snapshot,
          inputs: [
            {
              ...v2Input,
              sourceAssetVersion: 2,
              snapshot: {
                ...v2Input.snapshot,
                data: {
                  ...v2Input.snapshot.data,
                  contentUrl: `/v1/assets/${textAssetId}/versions/2/content`,
                },
              },
            },
          ],
        },
        { userId },
      );

      expect(plain.inputs[0]?.snapshot.data.contentUrl).toBe(fallbackUrl);
      expect(fromLocal.inputs[0]?.snapshot.data.contentUrl).toBe(fallbackUrl);
      expect(v2.inputs[0]?.snapshot.data.contentUrl).toBe(fallbackUrl);
      expect(hongKongMirrorUrlSigner).not.toHaveBeenCalled();
      expect(providerAssetUrlSigner).toHaveBeenCalledTimes(3);
    } finally {
      await rm(localRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ['returns undefined', async () => undefined, async () => undefined],
    [
      'rejects',
      async () => {
        throw new Error('oss head timeout');
      },
      async () => undefined,
    ],
    [
      'fails preflight',
      async () => mirrorUrl,
      async (url: string) => {
        if (url === mirrorUrl) throw new Error('preflight failed on mirror');
      },
    ],
  ])('香港 OSS 直链 %s 时自动回落到本站 /v1/provider-assets/', async (_label, sign, preflight) => {
    const content = Buffer.from('fallback-image');
    const { repository, blobStore } = fixtures({
      assets: [
        {
          ...asset(imageAssetId, 'image', 'image/png', content, projectId),
          metadata: { imageMirror: 'hk-v1' },
        },
      ],
      blobs: { 'objects/image-current': content },
    });
    const hongKongMirrorUrlSigner = vi.fn<HongKongMirrorUrlSigner>(sign);
    const providerAssetUrlSigner = vi.fn(() => fallbackUrl);
    const providerAssetPreflight = vi.fn<ProviderAssetPreflight>(preflight);
    const resolver = new StoredAssetReferenceResolver(repository, blobStore, {
      hongKongMirrorUrlSigner,
      providerAssetUrlSigner,
      providerAssetPreflight,
    });

    const resolved = await resolver.resolve(
      referenceSnapshot({
        sourceMediaType: 'image',
        targetMediaType: 'video',
        role: 'firstFrame',
        assetId: imageAssetId,
        mimeType: 'image/png',
        modelAlias: 'kling4.5极速版',
      }),
      { userId },
    );

    expect(resolved.inputs[0]?.snapshot.data.contentUrl).toBe(fallbackUrl);
    expect(hongKongMirrorUrlSigner).toHaveBeenCalledTimes(1);
    expect(providerAssetUrlSigner).toHaveBeenCalledTimes(1);
    expect(providerAssetPreflight).toHaveBeenLastCalledWith(fallbackUrl, 'image');
  });

  it('未启用或缺少只读凭据时 createHongKongMirrorUrlSignerFromEnvironment 返回空对象', () => {
    expect(createHongKongMirrorUrlSignerFromEnvironment({})).toEqual({});
    expect(
      createHongKongMirrorUrlSignerFromEnvironment({
        OSS_VIDEO_ENABLED: 'true',
        OSS_VIDEO_BUCKET: 'canvas-media-hk-test',
        OSS_VIDEO_READ_KEY: 'ak-only',
      }),
    ).toEqual({});
    const signer = createHongKongMirrorUrlSignerFromEnvironment({
      OSS_VIDEO_ENABLED: 'true',
      OSS_VIDEO_BUCKET: 'canvas-media-hk-test',
      OSS_VIDEO_READ_KEY: 'ak-test',
      OSS_VIDEO_READ_SECRET: 'sk-test',
    });
    expect(typeof signer.sign).toBe('function');
    signer.close?.();
  });

  it('香港 OSS 预签名 URL 不附带 response-content-type（兼容阿里云 OSS 只读签名）', async () => {
    const sendSpy = vi.spyOn(S3Client.prototype, 'send').mockResolvedValueOnce({
      ContentLength: 123,
      ContentType: 'image/png',
    } as never);
    try {
      const signer = createHongKongMirrorUrlSignerFromEnvironment({
        OSS_VIDEO_ENABLED: 'true',
        OSS_VIDEO_BUCKET: 'canvas-media-hk-test',
        OSS_VIDEO_READ_KEY: 'ak-test',
        OSS_VIDEO_READ_SECRET: 'sk-test',
      });
      const signed = await signer.sign!('assets/test/v1-hash', {
        expiresIn: 60,
        contentType: 'image/png',
        sizeBytes: 123,
        mediaType: 'image',
      });
      expect(signed).toBeDefined();
      const parsed = new URL(signed!);
      expect(parsed.hostname).toBe('canvas-media-hk-test.s3.oss-cn-hongkong.aliyuncs.com');
      expect(parsed.searchParams.has('response-content-type')).toBe(false);
      signer.close?.();
    } finally {
      sendSpy.mockRestore();
    }
  });
});
