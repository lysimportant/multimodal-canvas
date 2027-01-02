import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { ReadStream } from 'node:fs';
import {
  access,
  mkdtemp,
  open,
  readdir,
  readFile,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { ProviderJob, RunResult, RunSnapshot } from '@multimodal-canvas/domain';
import type { PutObjectCommand } from '@aws-sdk/client-s3';

import {
  createResultAssetArchiverFromEnvironment,
  createWorkerCnMediaMirror,
  createWorkerVideoMirror,
  describeArchiveFailureStage,
  PrismaResultAssetArchiver,
  ResultUrlUnavailableError,
  WorkerFfprobeMediaMetadataExtractor,
  WorkerFfmpegMediaDerivativeGenerator,
  WorkerS3BlobStore,
  type ArchiveFailureStage,
  type ResultBlobStore,
} from './result-archiver';
import { ResultMediaCache } from './result-media-cache';

const runMediaTool = vi.hoisted(() =>
  vi.fn<
    (
      binary: string,
      args: string[],
      options: { encoding?: string },
    ) => Promise<{ stdout: Buffer | string; stderr: string }>
  >(),
);

vi.mock('node:child_process', async (importOriginal) => {
  const childProcess = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return {
    ...childProcess,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: runMediaTool }),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    mkdtemp: vi.fn(fs.mkdtemp),
    open: vi.fn(fs.open),
    writeFile: vi.fn(fs.writeFile),
  };
});

const projectId = '123e4567-e89b-12d3-a456-426614174000';
const userId = '123e4567-e89b-12d3-a456-426614174001';
const snapshot: RunSnapshot = {
  projectId,
  canvasRevision: 3,
  targetNodeId: 'node_text',
  modelAlias: 'gpt-test',
  parameters: { temperature: 0.2 },
  submittedAt: '2026-08-26T00:00:00.000Z',
  nodes: [
    {
      id: 'node_text',
      type: 'text',
      position: { x: 0, y: 0 },
      data: { label: 'Generated copy', mediaType: 'text', mode: 'generate' },
    },
  ],
  edges: [],
  inputs: [],
};
const result: RunResult = {
  provider: 'newapi',
  summary: 'generated',
  targetNodeId: 'node_text',
  mediaType: 'text',
  inputCount: 0,
};
const providerJob: ProviderJob = {
  id: 'provider_job_1',
  provider: 'newapi',
  status: 'running',
  progress: 80,
  createdAt: '2026-08-26T00:00:00.000Z',
  updatedAt: '2026-08-26T00:00:00.000Z',
};

describe('归档媒体工具的临时目录', () => {
  const source = Buffer.alloc(8 * 1024 * 1024, 23);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const media = { content: source, mediaType: 'video', mimeType: 'video/mp4' } as const;

  it.each([
    ['image', 'image/png', 'thumbnail', 'image/jpeg', 'mjpeg'],
    ['video', 'video/mp4', 'poster', 'image/jpeg', 'mjpeg'],
    ['audio', 'audio/wav', 'waveform', 'image/png', 'png'],
  ] as const)(
    '限制 %s 衍生媒体的解码、滤镜和编码线程',
    async (mediaType, mimeType, kind, outputMime, codec) => {
      const content = Buffer.from('synthetic derivative');
      const generator = new WorkerFfmpegMediaDerivativeGenerator({ binary: 'synthetic-ffmpeg' });
      runMediaTool.mockResolvedValue({ stdout: content, stderr: '' });
      try {
        await expect(generator.generate({ content, mediaType, mimeType })).resolves.toEqual([
          { kind, mimeType: outputMime, content },
        ]);
        expect(runMediaTool).toHaveBeenCalledExactlyOnceWith(
          'synthetic-ffmpeg',
          [
            '-v',
            'error',
            '-nostdin',
            mediaType === 'audio' ? '-filter_complex_threads' : '-filter_threads',
            '1',
            '-protocol_whitelist',
            'file,pipe',
            '-threads',
            '1',
            '-i',
            expect.any(String),
            ...(mediaType === 'audio'
              ? [
                  '-filter_complex',
                  'aformat=channel_layouts=mono,showwavespic=s=640x160:colors=4f8f8b',
                ]
              : ['-vf', 'scale=640:-2']),
            '-frames:v',
            '1',
            '-threads',
            '1',
            '-c:v',
            codec,
            '-f',
            'image2pipe',
            'pipe:1',
          ],
          { timeout: 30_000, maxBuffer: 20 * 1024 * 1024, encoding: 'buffer', windowsHide: true },
        );
      } finally {
        runMediaTool.mockReset();
      }
    },
  );

  it.each([true, false])(
    '从生产归档配置选择工具的暂存根目录（显式配置 %s）',
    async (configured) => {
      const archiveDirectory = await mkdtemp(join(tmpdir(), 'canvas-media-archive-'));
      const expectedRoot = configured ? archiveDirectory : tmpdir();
      const paths = new Set<string>();
      vi.stubEnv('DATABASE_URL', 'postgresql://test:test@127.0.0.1:1/test');
      vi.stubEnv('RESULT_ASSET_ARCHIVE_DIR', configured ? ` ${archiveDirectory} ` : undefined);
      vi.stubEnv('S3_BUCKET', undefined);
      vi.stubEnv('OSS_VIDEO_ENABLED', 'false');
      vi.stubEnv('OSS_CN_ENABLED', 'false');
      vi.stubEnv('RESULT_MEDIA_CACHE_ROOT', undefined);
      vi.stubEnv('NEW_API_INTERNAL_BASE_URL', undefined);
      vi.stubEnv('FFPROBE_PATH', 'synthetic-probe');
      vi.stubEnv('FFMPEG_PATH', 'synthetic-ffmpeg');

      runMediaTool.mockImplementation(async (binary, args) => {
        const sourcePath =
          binary === 'synthetic-probe' ? args.at(-1)! : args[args.indexOf('-i') + 1];
        const workDirectory = dirname(sourcePath);
        expect(dirname(workDirectory)).toBe(expectedRoot);
        paths.add(workDirectory);
        expect((await readFile(sourcePath)).equals(source)).toBe(true);
        if (binary === 'synthetic-probe') {
          return {
            stdout: JSON.stringify({
              format: { duration: '20' },
              streams: [{ codec_type: 'video', width: 1920, height: 1080 }],
            }),
            stderr: '',
          };
        }
        const output = args.at(-1)!;
        if (output === 'pipe:1') return { stdout: jpeg, stderr: '' };
        expect(dirname(output)).toBe(workDirectory);
        await writeFile(output, jpeg);
        return { stdout: '', stderr: '' };
      });

      const archive = vi
        .spyOn(PrismaResultAssetArchiver.prototype, 'archive')
        .mockImplementation(async function (this: PrismaResultAssetArchiver) {
          const probe = await this['metadataExtractor']!.extractWithVideoPreviewProbe!(media);
          expect(probe.metadata).toMatchObject({ durationSeconds: 20 });
          await expect(this['derivativeGenerator']!.generate(media)).resolves.toEqual([
            { kind: 'poster', mimeType: 'image/jpeg', content: jpeg },
          ]);
          await expect(
            this['videoPreviewGenerator']!.generate({
              ...media,
              sizeBytes: source.byteLength,
              probe: probe.videoProbe!,
            }),
          ).resolves.toEqual({ mimeType: 'video/mp4', content: jpeg });
          await expect(
            this['finalFrameExtractor']!({
              ...media,
              binary: 'synthetic-ffmpeg',
              timeoutMs: 30_000,
            }),
          ).resolves.toEqual({ mimeType: 'image/jpeg', content: jpeg, seekWindowSeconds: 0.25 });
          return undefined;
        });

      let close: (() => Promise<void>) | undefined;
      try {
        const factory = createResultAssetArchiverFromEnvironment();
        close = factory.close;
        await factory.resultArchiver!({
          runId: 'synthetic-media-temp',
          snapshot,
          result,
          providerJob,
        });
        expect(runMediaTool).toHaveBeenCalledTimes(4);
        expect(paths.size).toBe(4);
        for (const path of paths)
          await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readdir(archiveDirectory)).toEqual([]);
      } finally {
        await close?.();
        archive.mockRestore();
        runMediaTool.mockReset();
        vi.unstubAllEnvs();
        await rmdir(archiveDirectory);
      }
    },
  );

  it('显式目录不可用时停止探测和缩略图，不回退到系统临时目录', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-media-archive-missing-'));
    const archiveDirectory = join(directory, 'missing');
    const extractor = new WorkerFfprobeMediaMetadataExtractor({ archiveDirectory });
    const generator = new WorkerFfmpegMediaDerivativeGenerator({ archiveDirectory });
    try {
      await expect(extractor.extract(media)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(generator.generate(media)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(runMediaTool).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rmdir(directory);
    }
  });

  it('媒体工具执行失败后删除自己的暂存文件', async () => {
    const archiveDirectory = await mkdtemp(join(tmpdir(), 'canvas-media-tool-error-'));
    runMediaTool.mockRejectedValue(new Error('synthetic tool failure'));
    const extractor = new WorkerFfprobeMediaMetadataExtractor({ archiveDirectory });
    const generator = new WorkerFfmpegMediaDerivativeGenerator({ archiveDirectory });
    try {
      await expect(extractor.extract(media)).rejects.toThrow(
        'media metadata probe failed or timed out',
      );
      await expect(
        generator.generate({ ...media, mediaType: 'image', mimeType: 'image/png' }),
      ).rejects.toThrow('media derivative generation failed or timed out');
      expect(runMediaTool).toHaveBeenCalledTimes(2);
      expect(await readdir(archiveDirectory)).toEqual([]);
    } finally {
      runMediaTool.mockReset();
      await rmdir(archiveDirectory);
    }
  });
});

it('香港 OSS 主存储以写入凭据和虚拟主机发送普通文件流 PUT', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'canvas-oss-primary-'));
  const path = join(directory, 'fixture.mp4');
  const content = Buffer.from('synthetic file');
  await writeFile(path, content);
  vi.stubEnv('DATABASE_URL', 'postgresql://test:test@127.0.0.1:1/test');
  vi.stubEnv('S3_BUCKET', 'canvas-fixture');
  vi.stubEnv('S3_REGION', 'cn-hongkong');
  vi.stubEnv('S3_ENDPOINT', 'https://s3.oss-cn-hongkong-internal.aliyuncs.com');
  vi.stubEnv('S3_ACCESS_KEY', 'synthetic-write-key');
  vi.stubEnv('S3_SECRET_KEY', 'synthetic-write-secret');
  vi.stubEnv('OSS_VIDEO_READ_KEY', 'synthetic-read-key');
  vi.stubEnv('OSS_VIDEO_ENABLED', 'false');
  vi.stubEnv('OSS_CN_ENABLED', 'false');
  vi.stubEnv('RESULT_MEDIA_CACHE_ROOT', undefined);
  vi.stubEnv('RESULT_ASSET_ARCHIVE_DIR', directory);
  vi.stubEnv('NEW_API_INTERNAL_BASE_URL', undefined);

  const archive = vi
    .spyOn(PrismaResultAssetArchiver.prototype, 'archive')
    .mockImplementation(async function (this: PrismaResultAssetArchiver) {
      expect(this['mediaKeyLayout']).toBe(true);
      const store = this['blobStore'] as WorkerS3BlobStore;
      const client = store['client'];
      const handle = vi
        .spyOn(client.config.requestHandler, 'handle')
        .mockImplementation(async (request) => {
          expect(request.hostname).toBe('canvas-fixture.s3.oss-cn-hongkong-internal.aliyuncs.com');
          expect(request.path).toBe('/fixtures/video.mp4');
          expect(request.headers.authorization).toContain('Credential=synthetic-write-key/');
          expect(request.headers['content-length']).toBe(String(content.length));
          expect(request.headers['content-encoding']).toBeUndefined();
          expect(request.headers['x-amz-trailer']).toBeUndefined();
          const chunks: Buffer[] = [];
          for await (const chunk of request.body as Readable) chunks.push(Buffer.from(chunk));
          expect(Buffer.concat(chunks)).toEqual(content);
          return { response: { statusCode: 200, headers: {} } };
        });
      try {
        await store.putFile('fixtures/video.mp4', path, content.length, 'video/mp4');
        expect(handle).toHaveBeenCalledOnce();
      } finally {
        client.destroy();
      }
      return undefined;
    });
  let close: (() => Promise<void>) | undefined;
  try {
    const factory = createResultAssetArchiverFromEnvironment();
    close = factory.close;
    expect(factory.resultArchiver).toBeDefined();
    await factory.resultArchiver?.({ runId: 'synthetic', snapshot, result, providerJob });
    expect(archive).toHaveBeenCalledOnce();
  } finally {
    await close?.();
    archive.mockRestore();
    vi.unstubAllEnvs();
    await unlink(path);
    await rmdir(directory);
  }
});

describe('OSS 视频文件流上传', () => {
  it('持续推进时可以超过基础预算并保留完整请求体', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-oss-video-progress-'));
    const path = join(directory, 'video.mp4');
    const content = Buffer.alloc(512 * 1024, 23);
    await writeFile(path, content);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const fixedTimeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((duration) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), duration);
      return controller.signal;
    });
    const store = new WorkerS3BlobStore('mirror-test', { mirrorUpload: true, timeoutMs: 1000 });
    const send = vi.spyOn(store['client'], 'send').mockImplementation(async (request, options) => {
      const command = request as PutObjectCommand;
      const { abortSignal } = options as { abortSignal: AbortSignal };
      const received: Buffer[] = [];
      for await (const chunk of command.input.Body as Readable) {
        received.push(chunk);
        await vi.advanceTimersByTimeAsync(300);
        abortSignal.throwIfAborted();
      }
      expect(command.input.ContentLength).toBe(content.byteLength);
      expect(Buffer.concat(received)).toEqual(content);
      return {};
    });
    try {
      const elapsed = Date.now();
      await store.putFile('video', path, content.byteLength, 'video/mp4');
      expect(Date.now() - elapsed).toBeGreaterThan(1000);
      expect(send).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      fixedTimeout.mockRestore();
      vi.useRealTimers();
      await unlink(path);
      await rmdir(directory);
    }
  });

  it('在副本停滞后关闭请求与文件，并保留已归档的主结果', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-oss-video-stall-'));
    const content = Buffer.alloc(512 * 1024, 41);
    let receivedBytes = 0;
    const server = createServer((request) => {
      request.on('data', (chunk) => (receivedBytes += chunk.byteLength));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    const mediaMirror = new WorkerS3BlobStore('mirror-test', {
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      accessKeyId: 'synthetic-test-user',
      secretAccessKey: 'synthetic-test-secret',
      mirrorUpload: true,
      timeoutMs: 350,
    });
    const send = vi.spyOn(mediaMirror['client'], 'send');
    const blobStore = createBlobStore();
    const state = statefulPrisma();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const archiver = new PrismaResultAssetArchiver(state.prisma, {
      archiveDirectory: directory,
      backgroundVideoPostProcess: true,
      blobStore,
      mediaMirror,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(content, {
          headers: { 'content-type': 'video/mp4', 'content-length': String(content.byteLength) },
        }),
      ),
    });
    try {
      const archived = await archiver.archive({
        runId: 'video-async-mirror-stalled',
        snapshot,
        providerJob,
        result: { ...result, mediaType: 'video' },
        archiveInput: {
          mediaType: 'video',
          mimeType: 'video/mp4',
          contentUrl: 'https://cdn.example/video.mp4',
        },
      });
      expect(archived?.assetId).toBeTruthy();
      expect(archived?.metadata).not.toHaveProperty('mediaMirror');
      await archiver.waitForBackgroundTasks();
      expect(send).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('上传无进展超时'));
      const body = (send.mock.calls[0]?.[0] as PutObjectCommand).input.Body as Readable;
      expect(body.destroyed).toBe(true);
      expect(receivedBytes).toBe(content.byteLength);
      expect(await readdir(directory)).toEqual([]);
      expect(blobStore.puts).toHaveLength(1);
      expect(blobStore.puts[0]?.content.equals(content)).toBe(true);
      expect(blobStore.puts[0]?.contentType).toBe('video/mp4');
      expect(blobStore.deletes).toEqual([]);
      expect(state.transactions).toBe(1);
    } finally {
      await archiver.waitForBackgroundTasks();
      mediaMirror['client'].destroy();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      warn.mockRestore();
      await rmdir(directory);
    }
  });

  it.each([
    { mirrorUpload: false, contentType: 'video/mp4' },
    { mirrorUpload: true, contentType: 'image/png' },
  ])('维持原超时和文件流参数：$mirrorUpload / $contentType', async (options) => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-s3-file-budget-'));
    const path = join(directory, 'asset');
    const content = Buffer.from('synthetic content');
    await writeFile(path, content);
    const store = new WorkerS3BlobStore('file-test', { mirrorUpload: options.mirrorUpload });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.spyOn(store['client'], 'send').mockImplementation(async (request) => {
      const command = request as PutObjectCommand;
      const received: Buffer[] = [];
      for await (const chunk of command.input.Body as Readable) received.push(chunk);
      expect(Buffer.concat(received)).toEqual(content);
      return {};
    });
    try {
      await store.putFile('asset', path, content.byteLength, options.contentType);
      expect(timeout.mock.calls).toEqual([[300_000]]);
    } finally {
      timeout.mockRestore();
      await unlink(path);
      await rmdir(directory);
    }
  });

  it('两次传输共用有上限的总预算，每次使用独立请求体', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-oss-video-budget-'));
    const path = join(directory, 'video.mp4');
    await writeFile(path, Buffer.alloc(512 * 1024, 57));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = new WorkerS3BlobStore('mirror-test', { mirrorUpload: true, timeoutMs: 120_000 });
    const attempts: Array<{ body: Readable; signal: AbortSignal }> = [];
    const send = vi.spyOn(store['client'], 'send').mockImplementation(async (request, options) => {
      const body = (request as PutObjectCommand).input.Body as Readable;
      const { abortSignal: signal } = options as { abortSignal: AbortSignal };
      attempts.push({ body, signal });
      if (attempts.length === 1) {
        await vi.advanceTimersByTimeAsync(60_000);
        throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
      }
      expect(attempts[0]?.body.destroyed).toBe(true);
      for await (const _chunk of body) {
        await vi.advanceTimersByTimeAsync(115_000);
        signal.throwIfAborted();
      }
      return {};
    });
    try {
      const declaredSize = 128 * 1024 * 1024;
      await expect(store.putFile('video', path, declaredSize, 'video/mp4')).rejects.toMatchObject({
        name: 'ResultStorageTimeoutError',
        message: '对象存储上传超时（900000 毫秒）',
      });
      expect(send).toHaveBeenCalledTimes(2);
      expect(attempts[0]?.signal).toBe(attempts[1]?.signal);
      expect(attempts[0]?.body).not.toBe(attempts[1]?.body);
      expect(attempts[1]?.body.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await unlink(path);
      await rmdir(directory);
    }
  });
});

describe('S3 普通文件流上传', () => {
  async function createUploadFixture(mirrorUpload: boolean) {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-s3-file-cleanup-'));
    const path = join(directory, 'asset.png');
    const content = Buffer.from('synthetic image');
    await writeFile(path, content);
    const store = new WorkerS3BlobStore('file-test', { mirrorUpload });
    const send = vi.spyOn(store['client'], 'send');
    const bodies: ReadStream[] = [];
    function recordBody(request: unknown): ReadStream {
      const body = (request as PutObjectCommand).input.Body as ReadStream;
      bodies.push(body);
      return body;
    }
    return {
      send,
      bodies,
      recordBody,
      upload: (key = 'image', filePath = path) =>
        store.putFile(key, filePath, content.byteLength, 'image/png'),
      path,
      content,
      async cleanup() {
        store['client'].destroy();
        for (const body of bodies) {
          if (body.closed) continue;
          const closed = once(body, 'close');
          body.destroy();
          await closed;
        }
        await unlink(path);
        await rmdir(directory);
      },
    };
  }

  it.each([false, true])('S3 未消费请求体就返回时关闭文件（副本 %s）', async (mirrorUpload) => {
    const fixture = await createUploadFixture(mirrorUpload);
    const failure = new Error('synthetic S3 rejection');
    fixture.send
      .mockImplementationOnce(async (request) => {
        fixture.recordBody(request);
        throw failure;
      })
      .mockImplementationOnce(async (request) => {
        fixture.recordBody(request);
        return {};
      });
    try {
      await expect(fixture.upload()).rejects.toBe(failure);
      expect(fixture.send).toHaveBeenCalledOnce();
      expect(fixture.bodies[0]?.closed).toBe(true);
      await expect(fixture.upload()).resolves.toBeUndefined();
      expect(fixture.bodies[1]?.closed).toBe(true);
      expect(fixture.send).toHaveBeenCalledTimes(2);
    } finally {
      await fixture.cleanup();
    }
  });

  it('图片副本关闭第一次尝试的文件后，使用新流上传完整内容', async () => {
    const fixture = await createUploadFixture(true);
    fixture.send
      .mockImplementationOnce(async (request) => {
        fixture.recordBody(request);
        throw Object.assign(new Error('synthetic connection reset'), { code: 'ECONNRESET' });
      })
      .mockImplementationOnce(async (request) => {
        const [firstBody] = fixture.bodies;
        const body = fixture.recordBody(request);
        expect(firstBody?.closed).toBe(true);
        expect(body).not.toBe(firstBody);
        const chunks: Buffer[] = [];
        for await (const chunk of body) chunks.push(chunk);
        expect(Buffer.concat(chunks)).toEqual(fixture.content);
        return {};
      });
    try {
      await expect(fixture.upload()).resolves.toBeUndefined();
      expect(fixture.send).toHaveBeenCalledTimes(2);
      expect(fixture.bodies[1]?.closed).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it.each([false, true])('文件无法打开时返回原始错误（副本 %s）', async (mirrorUpload) => {
    const fixture = await createUploadFixture(mirrorUpload);
    fixture.send.mockImplementation(async (request) => {
      const body = fixture.recordBody(request);
      for await (const _chunk of body) {
        // 模拟 SDK 尝试读取文件。
      }
      return {};
    });
    try {
      await expect(fixture.upload('missing', `${fixture.path}.missing`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(fixture.send).not.toHaveBeenCalled();
    } finally {
      await fixture.cleanup();
    }
  });

  it('图片副本读取失败时中止请求并保留原始文件错误', async () => {
    const fixture = await createUploadFixture(true);
    const failure = Object.assign(new Error('synthetic file read error'), { code: 'EPIPE' });
    let requestSignal: AbortSignal | undefined;
    fixture.send.mockImplementation(async (request, options) => {
      const body = fixture.recordBody(request);
      const { abortSignal } = options as { abortSignal: AbortSignal };
      requestSignal = abortSignal;
      return new Promise((_resolve, reject) => {
        abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        body.destroy(failure);
      });
    });
    try {
      await expect(fixture.upload()).rejects.toBe(failure);
      expect(fixture.send).toHaveBeenCalledOnce();
      expect(requestSignal?.aborted).toBe(true);
      expect(fixture.bodies[0]?.closed).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('并发上传同一文件时，关闭失败尝试的流不影响仍在读取的请求', async () => {
    const fixture = await createUploadFixture(true);
    let signalRequestStarted: () => void = () => undefined;
    const requestStarted = new Promise<void>((resolve) => {
      signalRequestStarted = resolve;
    });
    let startReading: () => void = () => undefined;
    const readGate = new Promise<void>((resolve) => {
      startReading = resolve;
    });
    const failure = new Error('synthetic S3 rejection');
    fixture.send.mockImplementation(async (request) => {
      const body = fixture.recordBody(request);
      if ((request as PutObjectCommand).input.Key === 'reject') throw failure;
      signalRequestStarted();
      await readGate;
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(fixture.content);
      return {};
    });
    const reading = fixture.upload('read');
    const settled = Promise.allSettled([reading]);
    try {
      await requestStarted;
      await expect(fixture.upload('reject')).rejects.toBe(failure);
      expect(fixture.bodies[0]?.destroyed).toBe(false);
      expect(fixture.bodies[1]?.closed).toBe(true);
      startReading();
      await expect(reading).resolves.toBeUndefined();
      expect(fixture.bodies[0]?.closed).toBe(true);
    } finally {
      startReading();
      await settled;
      await fixture.cleanup();
    }
  });
});

describe('PrismaResultAssetArchiver', () => {
  it('lets a small buffered result advance while large buffered results are being hashed', async () => {
    const results = [
      { runId: 'buffered-large-a', content: Buffer.alloc(6 * 1024 * 1024 + 13, 41) },
      { runId: 'buffered-large-b', content: Buffer.alloc(4 * 1024 * 1024 + 7, 83) },
      { runId: 'buffered-small', content: Buffer.from('small synthetic image') },
    ];
    const record = vi.fn(async (_data: Record<string, unknown>) => undefined);
    const put = vi.fn<ResultBlobStore['put']>();
    const extract = vi.fn(async (input: { content?: Buffer }) => ({
      byteLength: input.content?.byteLength,
    }));
    const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
      blobStore: { put, delete: vi.fn() },
      metadataExtractor: { extract },
    });
    const firstTurn = new Promise<number | undefined>((resolve) => {
      setImmediate(() => resolve(extract.mock.calls[0]?.[0].content?.length));
    });
    const pending = results.map(({ runId, content }) =>
      archiver.archive({
        runId,
        snapshot,
        result: { ...result, mediaType: 'image' },
        providerJob,
        archiveInput: { mediaType: 'image', mimeType: 'image/png', content },
      }),
    );

    const [firstProbedSize, archived] = await Promise.all([firstTurn, Promise.all(pending)]);

    expect(firstProbedSize).toBe(results[2]!.content.length);
    expect(extract).toHaveBeenCalledTimes(3);
    expect(put).toHaveBeenCalledTimes(3);
    expect(record).toHaveBeenCalledTimes(6);
    for (const [index, { content }] of results.entries()) {
      const sha256 = createHash('sha256').update(content).digest('hex');
      const asset = archived[index]!;
      expect(asset).toMatchObject({ sha256, sizeBytes: content.byteLength, version: 1 });
      const contentKey = `assets/${asset.assetId}/v1-${sha256}`;
      const source = put.mock.calls.find(([key]) => key === contentKey);
      expect(source?.[1]).toBe(content);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          assetId: asset.assetId,
          version: 1,
          sha256,
          sizeBytes: BigInt(content.byteLength),
          contentKey,
        }),
      );
    }
  });

  it('stops hashing a cancelled buffered result before probing, uploading or committing', async () => {
    const record = vi.fn(async (_data: Record<string, unknown>) => undefined);
    const put = vi.fn<ResultBlobStore['put']>();
    const remove = vi.fn<ResultBlobStore['delete']>();
    const extract = vi.fn(async () => ({}));
    const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
      blobStore: { put, delete: remove },
      metadataExtractor: { extract },
    });
    const controller = new AbortController();
    const content = Buffer.alloc(6 * 1024 * 1024, 41);
    const cancel = setImmediate(() => controller.abort());
    try {
      await expect(
        archiver.archive({
          runId: 'buffered-cancellation',
          snapshot,
          result: { ...result, mediaType: 'image' },
          providerJob,
          archiveInput: { mediaType: 'image', mimeType: 'image/png', content },
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: 'WorkerCancellationError' });
      expect(extract).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    } finally {
      clearImmediate(cancel);
    }
  });

  it('rejects DNS rebinding at the actual socket lookup without connecting to loopback', async () => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.end('private');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    const lookupHost = vi
      .fn()
      .mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }])
      .mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
    const archiver = new PrismaResultAssetArchiver(
      fakePrisma(async () => undefined),
      {
        blobStore: createBlobStore(),
        strictDns: true,
        allowHttp: true,
        lookupHost,
        fetchTimeoutMs: 1000,
      },
    );
    try {
      await expect(
        archiver.archive({
          runId: 'dns-rebinding',
          snapshot,
          result,
          providerJob,
          archiveInput: {
            mediaType: 'image',
            mimeType: 'image/png',
            contentUrl: `http://public-provider.example:${address.port}/private`,
          },
        }),
      ).rejects.toThrow('transport failed');
      expect(lookupHost).toHaveBeenCalledTimes(2);
      expect(requests).toBe(0);
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  });

  it.each(['put', 'delete'] as const)('bounds a real stalled S3 %s request', async (method) => {
    const server = createServer((request) => {
      request.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    const storage = new WorkerS3BlobStore('media-test', {
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      accessKeyId: 'synthetic-test-user',
      secretAccessKey: 'synthetic-test-secret',
      timeoutMs: 100,
    });
    try {
      await expect(
        method === 'put'
          ? storage.put('media-test/object', Buffer.from('media'))
          : storage.delete('media-test/object'),
      ).rejects.toMatchObject({
        name: 'ResultStorageTimeoutError',
        message: `对象存储${method === 'put' ? '上传' : '删除'}超时（100 毫秒）`,
      });
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  });

  it('allows a five-minute video upload while keeping cleanup requests short', async () => {
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.writeHead(200);
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const storage = new WorkerS3BlobStore('media-test', {
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      accessKeyId: 'synthetic-test-user',
      secretAccessKey: 'synthetic-test-secret',
    });
    try {
      await storage.put('media-test/video', Buffer.from('video'), 'video/mp4');
      await storage.delete('media-test/video');
      expect(timeoutSpy.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([
        300_000, 30_000,
      ]);
    } finally {
      timeoutSpy.mockRestore();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  });

  it('archives MIME from the HTTP response and diagnoses failed auxiliary processing', async () => {
    const rows: Record<string, unknown>[] = [];
    const blob = createBlobStore();
    const archiver = new PrismaResultAssetArchiver(
      fakePrisma(async (data) => {
        rows.push(data);
      }),
      {
        blobStore: blob,
        fetchImpl: vi
          .fn<typeof fetch>()
          .mockResolvedValue(new Response('image', { headers: { 'content-type': 'image/webp' } })),
        metadataExtractor: {
          extract: async () => {
            throw new Error('synthetic-tool-secret');
          },
        },
        derivativeGenerator: {
          generate: async () => {
            throw new Error('synthetic-tool-secret');
          },
        },
      },
    );
    const archived = await archiver.archive({
      runId: 'mime-test',
      snapshot,
      result,
      providerJob,
      archiveInput: {
        mediaType: 'image',
        mimeType: 'image/png',
        contentUrl: 'https://cdn.example/image',
        metadata: {
          format:
            'https://synthetic-user:synthetic-tool-secret@cdn.example/a?signature=synthetic-tool-secret',
        },
      },
    });
    expect(archived?.mimeType).toBe('image/webp');
    expect(rows[0].metadata).toMatchObject({
      metadataStatus: 'failed',
      derivativeStatus: 'failed',
    });
    expect(JSON.stringify(rows.map((row) => row.metadata))).not.toContain('synthetic-tool-secret');
    expect(blob.puts).toHaveLength(1);
  });

  it('cancels rejected HTTP response bodies before writing an asset', async () => {
    for (const responseOptions of [
      { status: 503 },
      { headers: { 'content-length': '9999' } },
      { headers: { 'content-type': 'text/html' } },
    ] as ResponseInit[]) {
      const cancel = vi.fn();
      const blob = createBlobStore();
      const response = new Response(new ReadableStream({ cancel }), responseOptions);
      const archiver = new PrismaResultAssetArchiver(
        fakePrisma(async () => undefined),
        {
          blobStore: blob,
          maxBytes: 10,
          fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(response),
        },
      );
      await expect(
        archiver.archive({
          runId: 'rejected-body',
          snapshot,
          result,
          providerJob,
          archiveInput: {
            mediaType: 'image',
            mimeType: 'image/png',
            contentUrl: 'https://cdn.example/image',
          },
        }),
      ).rejects.toThrow(/download|下载|limit/);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      expect(blob.puts).toHaveLength(0);
    }
  });

  it('bounds DNS lookup and prevents a request after cancellation during lookup', async () => {
    for (const cancelDuringLookup of [false, true]) {
      const controller = new AbortController();
      const fetchImpl = vi.fn<typeof fetch>();
      const archiver = new PrismaResultAssetArchiver(
        fakePrisma(async () => undefined),
        {
          blobStore: createBlobStore(),
          strictDns: true,
          fetchTimeoutMs: 20,
          fetchImpl,
          lookupHost: async () => {
            if (cancelDuringLookup) {
              controller.abort();
              return [{ address: '8.8.8.8', family: 4 }];
            }
            return new Promise(() => undefined);
          },
        },
      );
      await expect(
        archiver.archive({
          runId: 'dns-timeout',
          snapshot,
          result,
          providerJob,
          signal: controller.signal,
          archiveInput: {
            mediaType: 'image',
            mimeType: 'image/png',
            contentUrl: 'https://cdn.example/image',
          },
        }),
      ).rejects.toThrow(/cancelled|cancellation|timed out/);
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it.each([
    'http://[::ffff:127.0.0.1]/a',
    'http://[::ffff:a00:1]/a',
    'http://100.64.0.1/a',
    'http://0.0.0.1/a',
  ])('rejects non-public address %s', async (contentUrl) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const archiver = new PrismaResultAssetArchiver(
      fakePrisma(async () => undefined),
      { blobStore: createBlobStore(), fetchImpl },
    );
    await expect(
      archiver.archive({
        runId: 'private-address',
        snapshot,
        result,
        providerJob,
        archiveInput: { mediaType: 'image', mimeType: 'image/png', contentUrl },
      }),
    ).rejects.toThrow('private host');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('bounds a real HTTP response stalled after headers without leaking signed URL text', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'image/png' });
      response.flushHeaders();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    const blob = createBlobStore();
    const archiver = new PrismaResultAssetArchiver(
      fakePrisma(async () => undefined),
      {
        blobStore: blob,
        fetchTimeoutMs: 150,
        fetchImpl: (_url, init) => fetch(`http://127.0.0.1:${address.port}`, init),
      },
    );
    try {
      await expect(
        archiver.archive({
          runId: 'stream-timeout',
          snapshot,
          result,
          providerJob,
          archiveInput: {
            mediaType: 'image',
            mimeType: 'image/png',
            contentUrl: 'https://cdn.example/a?signature=synthetic-signature',
          },
        }),
      ).rejects.toThrow('timed out');
      expect(blob.puts).toHaveLength(0);
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  });

  it('keeps possibly committed blobs when database reconciliation is unavailable', async () => {
    const blob = createBlobStore();
    const prisma = fakePrisma(async () => {
      throw new Error('commit outcome unknown');
    });
    Object.assign(prisma, {
      asset: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockRejectedValueOnce(new Error('database unavailable')),
      },
    });
    const archiver = new PrismaResultAssetArchiver(prisma, { blobStore: blob });
    await expect(
      archiver.archive({
        runId: 'unknown-commit',
        snapshot,
        result,
        providerJob,
        archiveInput: {
          mediaType: 'text',
          mimeType: 'text/plain',
          content: Buffer.from('original'),
        },
      }),
    ).rejects.toThrow('commit outcome unknown');
    expect(blob.puts).toHaveLength(1);
    expect(blob.deletes).toHaveLength(0);
  });

  it('cleans both original and derivative after a confirmed failed transaction', async () => {
    const blob = createBlobStore();
    const mediaMirror = createBlobStore();
    const archiver = new PrismaResultAssetArchiver(
      fakePrisma(async () => {
        throw new Error('rollback');
      }),
      {
        blobStore: blob,
        mediaMirror,
        derivativeGenerator: {
          generate: async () => [
            { kind: 'thumbnail', mimeType: 'image/jpeg', content: Buffer.from('jpeg') },
          ],
        },
      },
    );
    await expect(
      archiver.archive({
        runId: 'rollback-derivatives',
        snapshot,
        result,
        providerJob,
        archiveInput: {
          mediaType: 'image',
          mimeType: 'image/png',
          content: Buffer.from('original'),
        },
      }),
    ).rejects.toThrow('rollback');
    expect(blob.puts).toHaveLength(2);
    expect(blob.deletes).toEqual(blob.puts.map((entry) => entry.key));
    expect(mediaMirror.puts).toHaveLength(1);
    expect(mediaMirror.puts[0].key).toEqual(blob.puts[0].key.replace(/^assets\//, 'canvas-cn/'));
    expect(mediaMirror.deletes).toEqual([mediaMirror.puts[0].key]);
  });

  it('stores text output and creates an asset version with provenance metadata', async () => {
    const blob = createBlobStore();
    const rows: Record<string, unknown>[] = [];
    const prisma = fakePrisma(async (data) => {
      rows.push(data);
    });
    const archiver = new PrismaResultAssetArchiver(prisma, { blobStore: blob });

    const archived = await archiver.archive({
      runId: 'run_1',
      userId,
      snapshot,
      result,
      providerJob,
      archiveInput: {
        mediaType: 'text',
        mimeType: 'text/plain',
        content: Buffer.from('hello canvas', 'utf8'),
        metadata: { format: 'txt' },
      },
    });

    expect(archived).toMatchObject({
      version: 1,
      contentUrl: expect.stringMatching(/^\/v1\/assets\/.+\/versions\/1\/content$/),
      mimeType: 'text/plain',
      sizeBytes: 12,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(blob.puts).toHaveLength(1);
    expect(blob.puts[0].content.toString('utf8')).toBe('hello canvas');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: archived?.assetId,
      projectId,
      ownerId: userId,
      contentKey: expect.stringContaining(`assets/${archived?.assetId}/v1`),
    });
    expect(rows[1]).toMatchObject({ assetId: archived?.assetId, version: 1 });
    expect(rows[0].metadata).toMatchObject({
      generated: true,
      runId: 'run_1',
      modelAlias: 'gpt-test',
      format: 'txt',
      parameters: { temperature: 0.2 },
    });
    const metadata = rows[0].metadata as Record<string, unknown>;
    const generatedAtMs = Date.parse(String(metadata.generatedAt));
    const expiresAtMs = Date.parse(String(metadata.expiresAt));
    expect(Number.isFinite(generatedAtMs)).toBe(true);
    expect(metadata.retentionHours).toBe(504);
    expect(expiresAtMs - generatedAtMs).toBe(21 * 24 * 60 * 60 * 1000);
    expect(rows[1].metadata).toEqual(metadata);
    expect(archived?.metadata).toEqual(metadata);
  });

  it('does not stamp expiresAt or retentionHours for admin owners', async () => {
    const blob = createBlobStore();
    const rows: Array<Record<string, unknown>> = [];
    const prisma = {
      async $transaction(callback: (transaction: unknown) => Promise<unknown>) {
        return callback({
          user: { findUnique: async () => ({ role: 'ADMIN' }) },
          asset: {
            create: async ({ data }: { data: Record<string, unknown> }) => {
              rows.push(data);
            },
          },
          assetVersion: {
            create: async ({ data }: { data: Record<string, unknown> }) => {
              rows.push(data);
            },
          },
        });
      },
    } as unknown as PrismaClient;
    const archiver = new PrismaResultAssetArchiver(prisma, { blobStore: blob });

    const archived = await archiver.archive({
      runId: 'run_admin',
      userId,
      snapshot,
      result,
      providerJob,
      archiveInput: {
        mediaType: 'text',
        mimeType: 'text/plain',
        content: Buffer.from('admin asset', 'utf8'),
      },
    });

    const metadata = rows[0].metadata as Record<string, unknown>;
    expect(metadata.generated).toBe(true);
    expect(metadata.expiresAt).toBeUndefined();
    expect(metadata.retentionHours).toBeUndefined();
    expect(archived?.metadata).toEqual(metadata);
  });

  it('replays the same archive identity without creating a duplicate asset', async () => {
    const blob = createBlobStore();
    const state = statefulPrisma();
    const { prisma } = state;
    const archiver = new PrismaResultAssetArchiver(prisma, { blobStore: blob });
    const input = {
      runId: 'run_archive_replay',
      snapshot,
      result,
      providerJob,
      archiveKey: 'snapshot-1:node_text:provider-job-1',
      archiveInput: {
        mediaType: 'text' as const,
        mimeType: 'text/plain',
        content: Buffer.from('same charged result'),
      },
    };

    const first = await archiver.archive(input);
    const replay = await new PrismaResultAssetArchiver(prisma, {
      blobStore: blob,
      mediaKeyLayout: true,
    }).archive(input);

    expect(replay).toEqual(first);
    expect(state.transactions).toBe(1);
    expect(blob.puts).toHaveLength(1);
  });

  it.each([
    ['image', 'image/png', 'picture'],
    ['video', 'video/mp4', 'video'],
    ['audio', 'audio/wav', 'audio'],
    ['text', 'text/plain', 'text'],
  ] as const)(
    'uses the %s media directory for new results and replays across layouts',
    async (mediaType, mimeType, directory) => {
      const blob = createBlobStore();
      const state = statefulPrisma();
      const options = { blobStore: blob, keyPrefix: '/fixture/assets/' };
      const request = {
        runId: 'media-layout',
        snapshot,
        providerJob,
        result: { ...result, mediaType },
        archiveInput: { mediaType, mimeType, content: Buffer.from('synthetic result') },
      };

      const archived = await new PrismaResultAssetArchiver(state.prisma, {
        ...options,
        mediaKeyLayout: true,
      }).archive(request);
      const replay = await new PrismaResultAssetArchiver(state.prisma, options).archive(request);

      expect(archived?.assetId).toBeTruthy();
      expect(replay).toEqual(archived);
      expect(state.transactions).toBe(1);
      expect(blob.puts.map(({ key }) => key)).toEqual([
        `fixture/assets/${directory}/${archived?.assetId}/v1-${archived?.sha256}`,
      ]);
    },
  );

  it('reuses archived generated asset idempotently without enforcing expiration metadata', async () => {
    const blob = createBlobStore();
    const state = statefulPrisma();
    const archiver = new PrismaResultAssetArchiver(state.prisma, { blobStore: blob });
    const input = {
      runId: 'retention-retry',
      snapshot,
      result,
      providerJob,
      archiveInput: {
        mediaType: 'text' as const,
        mimeType: 'text/plain',
        content: Buffer.from('retained'),
        metadata: { expiredAt: '2000-01-01T00:00:00.000Z', expiresAt: '2000-01-02T00:00:00.000Z' },
      },
    };
    const first = await archiver.archive(input);
    expect(first?.metadata?.expiredAt).toBeUndefined();
    expect(await archiver.archive(input)).toEqual(first);
    expect(state.transactions).toBe(1);
    expect(blob.puts).toHaveLength(1);
  });

  it('rejects different content for an existing archive identity', async () => {
    const blob = createBlobStore();
    const { prisma } = statefulPrisma();
    const archiver = new PrismaResultAssetArchiver(prisma, { blobStore: blob });
    const common = {
      runId: 'run_archive_collision',
      snapshot,
      result,
      providerJob,
      archiveKey: 'snapshot-1:node_text:provider-job-collision',
    };

    await archiver.archive({
      ...common,
      archiveInput: {
        mediaType: 'text',
        mimeType: 'text/plain',
        content: Buffer.from('first result'),
      },
    });
    await expect(
      archiver.archive({
        ...common,
        archiveInput: {
          mediaType: 'text',
          mimeType: 'text/plain',
          content: Buffer.from('different result'),
        },
      }),
    ).rejects.toThrow('result archive identity collision');
    expect(blob.puts).toHaveLength(1);
  });

  it('aborts a remote result download before asset creation', async () => {
    const blob = createBlobStore();
    const prisma = fakePrisma(async () => undefined);
    const controller = new AbortController();
    let providerSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      providerSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        providerSignal?.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          { once: true },
        );
      });
    });
    const archiver = new PrismaResultAssetArchiver(prisma, { blobStore: blob, fetchImpl });
    const pending = archiver.archive({
      runId: 'run_archive_cancel',
      snapshot,
      result,
      providerJob,
      signal: controller.signal,
      archiveInput: {
        mediaType: 'text',
        mimeType: 'text/plain',
        contentUrl: 'https://cdn.example/cancel.txt',
      },
    });

    await vi.waitFor(() => expect(providerSignal).toBeDefined());
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(providerSignal?.aborted).toBe(true);
    expect(blob.puts).toHaveLength(0);
  });

  it('downloads a remote image URL with a bounded response', async () => {
    const blob = createBlobStore();
    const rows: Record<string, unknown>[] = [];
    const prisma = fakePrisma(async (data) => {
      rows.push(data);
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '3' },
      }),
    );
    const archiver = new PrismaResultAssetArchiver(prisma, {
      blobStore: blob,
      fetchImpl,
      maxBytes: 10,
    });

    const archived = await archiver.archive({
      runId: 'run_image',
      snapshot: {
        ...snapshot,
        targetNodeId: 'node_image',
        nodes: [
          {
            id: 'node_image',
            type: 'image',
            position: { x: 0, y: 0 },
            data: { label: 'Image', mediaType: 'image', mode: 'generate' },
          },
        ],
      },
      result: { ...result, targetNodeId: 'node_image', mediaType: 'image' },
      providerJob,
      archiveInput: {
        mediaType: 'image',
        mimeType: 'image/png',
        contentUrl: 'https://cdn.example/image.png',
      },
    });

    expect(fetchImpl).toHaveBeenCalledWith('https://cdn.example/image.png', {
      signal: expect.any(AbortSignal),
      redirect: 'error',
    });
    expect(archived?.mimeType).toBe('image/png');
    expect(blob.puts[0].content).toEqual(Buffer.from([1, 2, 3]));
    expect(rows).toHaveLength(2);
  });

  describe.each(['image', 'video'] as const)('HTTP %s 的 HTTPS 安全读取', (mediaType) => {
    /** 两种媒体共享原图片安全边界，诊断按媒体脱敏且图片文案保持兼容。 */
    const failureMessage =
      mediaType === 'video'
        ? '上游返回HTTP视频地址且HTTPS安全读取失败'
        : '上游返回HTTP图片地址且HTTPS安全读取失败';
    /** 输入扩展名不决定归档 MIME，以下载响应为准。 */
    const fileName = mediaType === 'image' ? 'image.png' : 'video.mp4';
    /** 合成响应的媒体类型，不涉及编解码或真实 Provider。 */
    const mimeType = mediaType === 'image' ? 'image/webp' : 'video/mp4';
    /** 使用严格生产选项与内存存储；网络和 DNS 均由当前用例注入。 */
    function setup(
      options: Partial<ConstructorParameters<typeof PrismaResultAssetArchiver>[1]> = {},
    ) {
      const blob = createBlobStore();
      const record = vi.fn(async (_data: Record<string, unknown>) => undefined);
      const fetchImpl = vi.fn<typeof fetch>();
      const lookupHost = vi.fn(async () => [{ address: '203.0.113.1', family: 4 }]);
      const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
        blobStore: blob,
        allowHttp: false,
        strictDns: true,
        fetchImpl,
        lookupHost,
        ...options,
      });
      return {
        blob,
        record,
        fetchImpl,
        lookupHost,
        /** 只调用归档入口，不创建任何真实 Provider 生成任务。 */
        archive(
          contentUrl = `http://cdn.example/${fileName}?signature=synthetic-secret`,
          signal?: AbortSignal,
        ) {
          return archiver.archive({
            runId: `http-${mediaType}-upgrade`,
            snapshot,
            result,
            providerJob,
            signal,
            archiveInput: { mediaType, mimeType, contentUrl },
          });
        },
      };
    }

    it.each(['http://cdn.example', 'http://cdn.example:80', 'HTTP://cdn.example:80'])(
      '%s 只读取同主机、路径、查询的 HTTPS 内容并完整读取后归档',
      async (origin) => {
        const fixture = setup();
        let stream!: ReadableStreamDefaultController<Uint8Array>;
        fixture.fetchImpl.mockResolvedValue(
          new Response(
            new ReadableStream({
              start(controller) {
                stream = controller;
              },
            }),
            { headers: { 'content-type': mimeType } },
          ),
        );
        const path = `/a%2Fb/${fileName}?signature=synthetic-secret&part=1&part=2&name=a+b`;
        const pending = fixture.archive(origin + path);
        await vi.waitFor(() => expect(fixture.fetchImpl).toHaveBeenCalledOnce());
        stream.enqueue(new Uint8Array([1, 2, 3]));
        expect(fixture.blob.puts).toHaveLength(0);
        expect(fixture.record).not.toHaveBeenCalled();
        stream.close();
        const archived = await pending;
        expect(fixture.fetchImpl).toHaveBeenCalledWith('https://cdn.example' + path, {
          signal: expect.any(AbortSignal),
          redirect: 'error',
        });
        expect(fixture.lookupHost).toHaveBeenCalledWith('cdn.example', {
          all: true,
          verbatim: true,
        });
        expect(archived?.mimeType).toBe(mimeType);
        expect(fixture.blob.puts[0].content).toEqual(Buffer.from([1, 2, 3]));
        expect(fixture.record).toHaveBeenCalledTimes(2);
      },
    );

    it.each(['certificate expired', 'hostname mismatch', 'connection refused'])(
      'HTTPS 候选 %s 时不回退 HTTP、不泄露签名 URL',
      async (reason) => {
        const fixture = setup();
        fixture.fetchImpl.mockRejectedValue(
          new Error(reason + ': https://cdn.example/image?signature=synthetic-secret'),
        );
        const pending = fixture.archive();
        await expect(pending).rejects.toThrow(new Error(failureMessage));
        await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
        expect(fixture.fetchImpl).toHaveBeenCalledOnce();
        expect(String(fixture.fetchImpl.mock.calls[0][0])).toMatch(/^https:/);
        expect(fixture.blob.puts).toHaveLength(0);
        expect(fixture.record).not.toHaveBeenCalled();
      },
    );

    it.each([
      'http://cdn.example:81/image',
      'http://cdn.example:443/image',
      'http://cdn.example:8080/image',
      'http://cdn.example:0/image',
      'http://synthetic-user@cdn.example/image',
      'http://:synthetic-password@cdn.example/image',
      'http://@cdn.example/image',
      'http://:@cdn.example/image',
      'http:///@cdn.example/image',
      'http:///cdn.example/image',
      'http://localhost/image',
      'http://127.0.0.1/image',
      'http://2130706433/image',
      'http://10.0.0.1/image',
      'http://172.16.0.1/image',
      'http://192.168.1.1/image',
      'http://169.254.169.254/image',
      'http://[::1]/image',
      'http://[::ffff:127.0.0.1]/image',
      'http://[fd00::1]/image',
    ])('拒绝不安全原始地址 %s 且不进行 DNS 或下载', async (url) => {
      const fixture = setup();
      const pending = fixture.archive(url);
      await expect(pending).rejects.toThrow(new Error(failureMessage));
      await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
      expect(fixture.lookupHost).not.toHaveBeenCalled();
      expect(fixture.fetchImpl).not.toHaveBeenCalled();
      expect(fixture.blob.puts).toHaveLength(0);
      expect(fixture.record).not.toHaveBeenCalled();
    });

    it.each([
      { addresses: [] },
      { addresses: [{ address: '10.0.0.1', family: 4 }] },
      {
        addresses: [
          { address: '203.0.113.1', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      },
      { addresses: [{ address: '::ffff:7f00:1', family: 6 }] },
    ])('HTTPS 候选仍拒绝私网或空 DNS 结果 %#', async ({ addresses }) => {
      const fixture = setup();
      fixture.lookupHost.mockResolvedValue(addresses);
      const pending = fixture.archive();
      await expect(pending).rejects.toThrow(new Error(failureMessage));
      await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
      expect(fixture.fetchImpl).not.toHaveBeenCalled();
      expect(fixture.blob.puts).toHaveLength(0);
      expect(fixture.record).not.toHaveBeenCalled();
    });

    it.each([
      { status: 301, headers: { location: 'http://cdn.example/fallback' } },
      { status: 302, headers: { location: 'https://127.0.0.1/private' } },
      { status: 307, headers: { location: 'https://other.example/image' } },
      { status: 308, headers: { location: 'https://cdn.example/other' } },
      { status: 500 },
      { status: 503 },
      { headers: { 'content-type': 'text/html' } },
      { headers: { 'content-length': '11' } },
    ] as ResponseInit[])(
      '拒绝重定向、状态、MIME 和声明大小错误 %# 并关闭响应体',
      async (options) => {
        const fixture = setup({ maxBytes: 10 });
        const cancel = vi.fn();
        fixture.fetchImpl.mockResolvedValue(new Response(new ReadableStream({ cancel }), options));
        const pending = fixture.archive();
        await expect(pending).rejects.toThrow(new Error(failureMessage));
        await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        expect(fixture.fetchImpl).toHaveBeenCalledOnce();
        expect(fixture.blob.puts).toHaveLength(0);
        expect(fixture.record).not.toHaveBeenCalled();
      },
    );

    it.each(['', '12345678901'])('拒绝空内容或实际超限的 HTTPS 响应 %#', async (content) => {
      const fixture = setup({ maxBytes: 10 });
      fixture.fetchImpl.mockResolvedValue(
        new Response(content, { headers: { 'content-type': mimeType } }),
      );
      const pending = fixture.archive();
      await expect(pending).rejects.toThrow(new Error(failureMessage));
      await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
      expect(fixture.fetchImpl).toHaveBeenCalledOnce();
      expect(fixture.blob.puts).toHaveLength(0);
      expect(fixture.record).not.toHaveBeenCalled();
    });

    it.each(['', '12345678901'])('非流式响应也拒绝空内容和实际超限 %#', async (content) => {
      const fixture = setup({ maxBytes: 10 });
      fixture.fetchImpl.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': mimeType }),
        body: null,
        arrayBuffer: async () => new TextEncoder().encode(content).buffer,
      } as Response);
      const pending = fixture.archive();
      await expect(pending).rejects.toThrow(new Error(failureMessage));
      await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
      expect(fixture.blob.puts).toHaveLength(0);
      expect(fixture.record).not.toHaveBeenCalled();
    });

    it.each([401, 403, 404, 410])('下载响应 %s 仅视频保留可刷新错误类型', async (status) => {
      const fixture = setup();
      const cancel = vi.fn();
      fixture.fetchImpl.mockResolvedValue(
        new Response(new ReadableStream({ cancel }), {
          status,
          statusText: 'synthetic-secret',
          headers: { location: 'https://127.0.0.1/private?signature=synthetic-secret' },
        }),
      );
      const pending = fixture.archive();
      if (mediaType === 'video') {
        await expect(pending).rejects.toBeInstanceOf(ResultUrlUnavailableError);
        await expect(pending).rejects.toMatchObject({
          name: 'ResultUrlUnavailableError',
          status,
          message: '上游视频结果地址已失效或不可访问',
        });
      } else {
        await expect(pending).rejects.toThrow(new Error(failureMessage));
        await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
      }
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      expect(fixture.lookupHost).toHaveBeenCalledOnce();
      expect(fixture.fetchImpl).toHaveBeenCalledOnce();
      expect(fixture.fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(fixture.blob.puts).toHaveLength(0);
      expect(fixture.record).not.toHaveBeenCalled();
    });

    it.each(['dns', 'transport', 'body', 'blob', 'database'] as const)(
      '%s 抛出的带 403 状态错误不视为下载 Response、不能触发刷新',
      async (stage) => {
        const fixture = setup();
        const failure = Object.assign(new Error('synthetic 403 failure'), { status: 403 });
        fixture.fetchImpl.mockResolvedValue(
          new Response('media', { headers: { 'content-type': mimeType } }),
        );
        if (stage === 'dns') fixture.lookupHost.mockRejectedValue(failure);
        if (stage === 'transport') fixture.fetchImpl.mockRejectedValue(failure);
        if (stage === 'body')
          fixture.fetchImpl.mockResolvedValue(
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(failure);
                },
              }),
              { headers: { 'content-type': mimeType } },
            ),
          );
        if (stage === 'blob') vi.spyOn(fixture.blob, 'put').mockRejectedValue(failure);
        if (stage === 'database') fixture.record.mockRejectedValue(failure);
        const pending = fixture.archive();
        await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
        if (stage === 'blob' || stage === 'database') {
          await expect(pending).rejects.toBe(failure);
        } else {
          await expect(pending).rejects.toThrow(new Error(failureMessage));
        }
        if (stage !== 'database') expect(fixture.record).not.toHaveBeenCalled();
        if (stage !== 'database') expect(fixture.blob.puts).toHaveLength(0);
        else expect(fixture.blob.deletes).toEqual([fixture.blob.puts[0].key]);
      },
    );

    it('预先取消时不发起 DNS 或下载', async () => {
      const fixture = setup();
      const controller = new AbortController();
      controller.abort();
      await expect(fixture.archive(undefined, controller.signal)).rejects.toMatchObject({
        name: 'WorkerCancellationError',
      });
      expect(fixture.lookupHost).not.toHaveBeenCalled();
      expect(fixture.fetchImpl).not.toHaveBeenCalled();
      expect(fixture.blob.puts).toHaveLength(0);
    });

    it.each(['dns', 'headers', 'body'] as const)(
      '取消 %s 阶段后不归档、不泄露错误并停止下载',
      async (stage) => {
        const fixture = setup();
        const controller = new AbortController();
        const cancel = vi.fn();
        if (stage === 'dns')
          fixture.lookupHost.mockImplementation(() => new Promise(() => undefined));
        if (stage === 'headers')
          fixture.fetchImpl.mockImplementation(() => new Promise(() => undefined));
        if (stage === 'body')
          fixture.fetchImpl.mockResolvedValue(
            new Response(new ReadableStream({ cancel }), {
              headers: { 'content-type': mimeType },
            }),
          );
        const pending = fixture.archive(undefined, controller.signal);
        const rejected = expect(pending).rejects.toMatchObject({
          name: 'AbortError',
          message: failureMessage,
        });
        await vi.waitFor(() =>
          expect(stage === 'dns' ? fixture.lookupHost : fixture.fetchImpl).toHaveBeenCalledOnce(),
        );
        controller.abort(new Error('https://cdn.example/image?signature=synthetic-secret'));
        await rejected;
        await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
        if (stage === 'dns') expect(fixture.fetchImpl).not.toHaveBeenCalled();
        else expect(fixture.fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
        if (stage === 'body') await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        expect(fixture.blob.puts).toHaveLength(0);
        expect(fixture.record).not.toHaveBeenCalled();
      },
    );

    it.each(['dns', 'headers', 'body'] as const)(
      'HTTPS 候选 %s 阶段受总超时约束',
      async (stage) => {
        const fixture = setup({ fetchTimeoutMs: 20 });
        const cancel = vi.fn();
        if (stage === 'dns')
          fixture.lookupHost.mockImplementation(() => new Promise(() => undefined));
        if (stage === 'headers')
          fixture.fetchImpl.mockImplementation(() => new Promise(() => undefined));
        if (stage === 'body')
          fixture.fetchImpl.mockResolvedValue(new Response(new ReadableStream({ cancel })));
        const pending = fixture.archive();
        await expect(pending).rejects.toMatchObject({
          name: 'AbortError',
          message: failureMessage,
        });
        await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
        if (stage === 'dns') expect(fixture.fetchImpl).not.toHaveBeenCalled();
        else expect(fixture.fetchImpl).toHaveBeenCalledOnce();
        if (stage === 'body') await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        expect(fixture.blob.puts).toHaveLength(0);
        expect(fixture.record).not.toHaveBeenCalled();
      },
    );

    it('慢速下载只要有进展就不会被空闲超时中止', async () => {
      /** 总耗时远超空闲阈值，但每段都有数据进展，因此不应被中止。 */
      const fixture = setup({ fetchTimeoutMs: 500 });
      let stream!: ReadableStreamDefaultController<Uint8Array>;
      fixture.fetchImpl.mockResolvedValue(
        new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
            },
          }),
          { headers: { 'content-type': mimeType } },
        ),
      );
      const pending = fixture.archive();
      await vi.waitFor(() => expect(fixture.fetchImpl).toHaveBeenCalledOnce());
      for (let index = 0; index < 6; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        stream.enqueue(new Uint8Array([index + 1]));
      }
      stream.close();
      await expect(pending).resolves.toMatchObject({ mimeType, sizeBytes: 6 });
      expect(fixture.blob.puts).toHaveLength(1);
    });

    it('production 默认配置也仅下载 HTTPS，不需要新增环境开关', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      try {
        const fixture = setup({ allowHttp: undefined, strictDns: undefined });
        fixture.fetchImpl.mockResolvedValue(
          new Response('media', { headers: { 'content-type': mimeType } }),
        );
        await fixture.archive();
        expect(fixture.lookupHost).toHaveBeenCalledOnce();
        expect(fixture.fetchImpl).toHaveBeenCalledWith(
          `https://cdn.example/${fileName}?signature=synthetic-secret`,
          {
            signal: expect.any(AbortSignal),
            redirect: 'error',
          },
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('显式 allowHttp 开发行为保留原 HTTP 和非默认端口', async () => {
      const fixture = setup({ allowHttp: true });
      fixture.fetchImpl.mockResolvedValue(
        new Response('media', { headers: { 'content-type': mimeType } }),
      );
      await fixture.archive(`http://cdn.example:8080/${fileName}`);
      expect(fixture.fetchImpl).toHaveBeenCalledWith(`http://cdn.example:8080/${fileName}`, {
        signal: expect.any(AbortSignal),
        redirect: 'error',
      });
      expect(fixture.blob.puts).toHaveLength(1);
    });
  });

  it.each(['audio', 'text'] as const)('生产 %s 输出保持拒绝 HTTP 的原行为', async (mediaType) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const lookupHost = vi.fn(async () => [{ address: '203.0.113.1', family: 4 }]);
    const blob = createBlobStore();
    const record = vi.fn(async () => undefined);
    const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
      blobStore: blob,
      allowHttp: false,
      strictDns: true,
      fetchImpl,
      lookupHost,
    });
    const pending = archiver.archive({
      runId: 'other-media',
      snapshot,
      result,
      providerJob,
      archiveInput: {
        mediaType,
        mimeType: mediaType + '/test',
        contentUrl: 'http://cdn.example/media',
      },
    });
    await expect(pending).rejects.toThrow(new Error('provider result URL must use HTTPS'));
    await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
    expect(lookupHost).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(blob.puts).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();
  });

  describe.each(['video', 'image', 'audio', 'text'] as const)(
    '直接 HTTPS %s 下载状态的兼容边界',
    (mediaType) => {
      it.each([401, 403, 404, 410, 400, 408, 429, 500, 503])(
        '%s 仅指定的视频 Response 状态抛出 ResultUrlUnavailableError',
        async (status) => {
          const blob = createBlobStore();
          const record = vi.fn(async () => undefined);
          const cancel = vi.fn();
          const fetchImpl = vi
            .fn<typeof fetch>()
            .mockResolvedValue(new Response(new ReadableStream({ cancel }), { status }));
          const lookupHost = vi.fn(async () => [{ address: '203.0.113.1', family: 4 }]);
          const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
            blobStore: blob,
            allowHttp: false,
            strictDns: true,
            fetchImpl,
            lookupHost,
          });
          const pending = archiver.archive({
            runId: `https-${mediaType}-${status}`,
            snapshot,
            result: { ...result, mediaType },
            providerJob,
            archiveInput: {
              mediaType,
              mimeType: `${mediaType}/test`,
              contentUrl: 'https://cdn.example/media?signature=synthetic-secret',
            },
          });
          await expect(pending).rejects.toBeInstanceOf(Error);
          if (mediaType === 'video' && [401, 403, 404, 410].includes(status)) {
            await expect(pending).rejects.toBeInstanceOf(ResultUrlUnavailableError);
            await expect(pending).rejects.toMatchObject({
              name: 'ResultUrlUnavailableError',
              status,
              message: '上游视频结果地址已失效或不可访问',
            });
          } else {
            await expect(pending).rejects.not.toBeInstanceOf(ResultUrlUnavailableError);
            await expect(pending).rejects.toThrow(`上游结果下载失败（HTTP ${status}）`);
          }
          await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
          expect(lookupHost).toHaveBeenCalledOnce();
          expect(fetchImpl).toHaveBeenCalledWith(
            'https://cdn.example/media?signature=synthetic-secret',
            { signal: expect.any(AbortSignal), redirect: 'error' },
          );
          expect(blob.puts).toHaveLength(0);
          expect(record).not.toHaveBeenCalled();
        },
      );
    },
  );

  it.each([
    { allowHttp: false, contentUrl: 'https://cdn.example/audio.mp3?signature=synthetic-secret' },
    { allowHttp: true, contentUrl: 'http://cdn.example:8080/audio.mp3?signature=synthetic-secret' },
  ])('音频成功归档保留原 URL、MIME 和 allowHttp=$allowHttp 行为', async (options) => {
    const blob = createBlobStore();
    const record = vi.fn(async () => undefined);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('audio', { headers: { 'content-type': 'audio/mpeg' } }));
    const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
      blobStore: blob,
      allowHttp: options.allowHttp,
      strictDns: true,
      lookupHost: async () => [{ address: '203.0.113.1', family: 4 }],
      fetchImpl,
    });
    await expect(
      archiver.archive({
        runId: 'audio-unchanged',
        snapshot,
        result: { ...result, mediaType: 'audio' },
        providerJob,
        archiveInput: {
          mediaType: 'audio',
          mimeType: 'audio/wav',
          contentUrl: options.contentUrl,
        },
      }),
    ).resolves.toMatchObject({ mimeType: 'audio/mpeg', sizeBytes: 5 });
    expect(fetchImpl).toHaveBeenCalledWith(options.contentUrl, {
      signal: expect.any(AbortSignal),
      redirect: 'error',
    });
    expect(blob.puts[0].content).toEqual(Buffer.from('audio'));
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('downloads and archives a generated video with ffprobe metadata', async () => {
    const blob = createBlobStore();
    const putFile = vi.fn(async () => undefined);
    const videoMirror = { ...createBlobStore(), putFile };
    const rows: Record<string, unknown>[] = [];
    const prisma = fakePrisma(async (data) => {
      rows.push(data);
    });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': '8' },
      }),
    );
    const runner = vi.fn().mockResolvedValue(
      JSON.stringify({
        format: { format_name: 'mov,mp4', duration: '4.5', size: '8' },
        streams: [
          {
            codec_type: 'video',
            codec_name: 'h264',
            width: 1280,
            height: 720,
            r_frame_rate: '30/1',
          },
        ],
      }),
    );
    const archiver = new PrismaResultAssetArchiver(prisma, {
      blobStore: blob,
      videoMirror,
      fetchImpl,
      metadataExtractor: new WorkerFfprobeMediaMetadataExtractor({ binary: 'ffprobe', runner }),
    });
    const videoSnapshot: RunSnapshot = {
      ...snapshot,
      targetNodeId: 'node_video',
      nodes: [
        {
          id: 'node_video',
          type: 'video',
          position: { x: 0, y: 0 },
          data: { label: 'Generated video', mediaType: 'video', mode: 'generate' },
        },
      ],
    };
    const videoProviderJob: ProviderJob = {
      ...providerJob,
      platformJobId: 'platform-video-1',
    };

    const archived = await archiver.archive({
      runId: 'run_video',
      snapshot: videoSnapshot,
      result: { ...result, targetNodeId: 'node_video', mediaType: 'video' },
      providerJob: videoProviderJob,
      archiveInput: {
        mediaType: 'video',
        mimeType: 'video/mp4',
        contentUrl: 'https://cdn.example/generated.mp4',
      },
    });

    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(putFile).toHaveBeenCalledTimes(1);
    expect(putFile).toHaveBeenCalledWith(blob.puts[0].key, expect.any(String), 8, 'video/mp4');
    expect(archived?.metadata?.videoMirror).toBe('hk-v1');
    expect(runner).toHaveBeenCalledWith(
      'ffprobe',
      expect.arrayContaining(['-show_format', '-show_streams']),
      10_000,
    );
    expect(archived).toMatchObject({ mimeType: 'video/mp4', sizeBytes: 8 });
    expect(rows[0]).toMatchObject({
      mediaType: 'VIDEO',
      metadata: {
        platformJobId: 'platform-video-1',
        format: 'mov,mp4',
        durationSeconds: 4.5,
        codec: 'h264',
        width: 1280,
        height: 720,
        frameRate: 30,
      },
    });
  });

  it('stores a trusted video preview beside the poster without changing the source', async () => {
    const blob = createBlobStore();
    const rows: Record<string, unknown>[] = [];
    const prisma = fakePrisma(async (data) => {
      rows.push(data);
    });
    const source = Buffer.alloc(1024, 3);
    const previewContent = Buffer.from('synthetic-faststart-mp4');
    const ffprobeRunner = vi.fn().mockResolvedValue(
      JSON.stringify({
        format: { format_name: 'mov,mp4', duration: '20', size: String(source.byteLength) },
        streams: [
          { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
          { codec_type: 'audio', codec_name: 'aac', channels: 2 },
        ],
      }),
    );
    const videoPreviewGenerator = {
      generate: vi.fn(async (input) => {
        expect(input.sizeBytes).toBe(source.byteLength);
        expect(input.probe).toEqual({
          durationSeconds: 20,
          width: 1920,
          height: 1080,
          audioStreamCount: 1,
        });
        return { mimeType: 'video/mp4' as const, content: previewContent };
      }),
    };
    const archiver = new PrismaResultAssetArchiver(prisma, {
      blobStore: blob,
      mediaKeyLayout: true,
      metadataExtractor: new WorkerFfprobeMediaMetadataExtractor({ runner: ffprobeRunner }),
      derivativeGenerator: {
        generate: vi.fn(async () => [
          { kind: 'poster' as const, mimeType: 'image/jpeg', content: Buffer.from('poster') },
        ]),
      },
      videoPreviewGenerator,
    });
    const videoSnapshot: RunSnapshot = {
      ...snapshot,
      targetNodeId: 'node_video_preview',
      nodes: [
        {
          id: 'node_video_preview',
          type: 'video',
          position: { x: 0, y: 0 },
          data: { label: 'Generated video', mediaType: 'video', mode: 'generate' },
        },
      ],
    };

    const archived = await archiver.archive({
      runId: 'video-preview-metadata',
      snapshot: videoSnapshot,
      providerJob,
      result: { ...result, targetNodeId: 'node_video_preview', mediaType: 'video' },
      archiveInput: {
        mediaType: 'video',
        mimeType: 'video/mp4',
        content: source,
        metadata: { derivatives: { preview: { sha256: 'provider-forged' } } },
      },
    });

    const expectedPreview = {
      mimeType: 'video/mp4',
      sizeBytes: previewContent.byteLength,
      sha256: createHash('sha256').update(previewContent).digest('hex'),
    };
    expect(archived?.metadata).toMatchObject({
      derivatives: { poster: { mimeType: 'image/jpeg' }, preview: expectedPreview },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      metadata: { derivatives: { poster: { mimeType: 'image/jpeg' }, preview: expectedPreview } },
    });
    expect(rows[1]).toMatchObject({
      metadata: { derivatives: { poster: { mimeType: 'image/jpeg' }, preview: expectedPreview } },
    });
    expect(blob.puts[0]?.content.equals(source)).toBe(true);
    const key = `assets/video/${archived?.assetId}/v1-${archived?.sha256}`;
    expect(blob.puts.map(({ key }) => key)).toEqual([
      key,
      `${key}.derivatives/poster`,
      `${key}.derivatives/preview`,
    ]);
    expect(blob.puts[2]).toMatchObject({
      content: previewContent,
      contentType: 'video/mp4',
    });
    expect(ffprobeRunner).toHaveBeenCalledOnce();
    expect(videoPreviewGenerator.generate).toHaveBeenCalledOnce();
  });

  it('keeps video archiving successful when preview generation fails', async () => {
    const blob = createBlobStore();
    const source = Buffer.alloc(1024, 3);
    const archiver = new PrismaResultAssetArchiver(
      fakePrisma(async () => undefined),
      {
        blobStore: blob,
        metadataExtractor: {
          extract: vi.fn(async () => ({})),
          extractWithVideoPreviewProbe: vi.fn(async () => ({
            metadata: {},
            videoProbe: {
              durationSeconds: 20,
              width: 1920,
              height: 1080,
              audioStreamCount: 0,
            },
          })),
        },
        videoPreviewGenerator: {
          generate: vi.fn().mockRejectedValue(new Error('synthetic ffmpeg failure')),
        },
      },
    );
    const videoSnapshot: RunSnapshot = {
      ...snapshot,
      targetNodeId: 'node_video_preview_failure',
      nodes: [
        {
          id: 'node_video_preview_failure',
          type: 'video',
          position: { x: 0, y: 0 },
          data: { label: 'Generated video', mediaType: 'video', mode: 'generate' },
        },
      ],
    };

    const archived = await archiver.archive({
      runId: 'video-preview-failure',
      snapshot: videoSnapshot,
      providerJob,
      result: { ...result, targetNodeId: 'node_video_preview_failure', mediaType: 'video' },
      archiveInput: {
        mediaType: 'video',
        mimeType: 'video/mp4',
        content: source,
        metadata: { derivatives: { preview: { sha256: 'provider-forged' } } },
      },
    });

    expect(archived?.sizeBytes).toBe(source.byteLength);
    expect(archived?.metadata).not.toHaveProperty('derivatives.preview');
    expect(blob.puts).toHaveLength(1);
    expect(blob.puts[0]?.content.equals(source)).toBe(true);
  });

  it('lets encoding overlap a failing original write without publishing a preview', async () => {
    const blob = createBlobStore();
    const state = statefulPrisma();
    const videoBytes = Buffer.from('synthetic-streamed-video');
    let releasePreview!: () => void;
    const previewGate = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    let uploadedSource = '';
    let previewSource = '';
    let previewBytes: Buffer | undefined;
    blob.putFile = vi.fn(async (_key, filePath) => {
      uploadedSource = filePath;
      await uploadGate;
      throw new Error('synthetic original write failure');
    });
    const fetchImpl = vi.fn(
      async () => new Response(videoBytes, { headers: { 'content-type': 'video/mp4' } }),
    );
    const archiver = new PrismaResultAssetArchiver(state.prisma, {
      blobStore: blob,
      fetchImpl,
      backgroundVideoPostProcess: true,
      metadataExtractor: {
        extract: vi.fn(async () => ({})),
        extractWithVideoPreviewProbe: vi.fn(async () => ({
          metadata: {},
          videoProbe: { durationSeconds: 20, width: 1280, height: 720, audioStreamCount: 0 },
        })),
      },
      videoPreviewGenerator: {
        generate: vi.fn(async ({ filePath }) => {
          previewSource = filePath ?? '';
          await previewGate;
          previewBytes = await readFile(previewSource);
          return { mimeType: 'video/mp4' as const, content: Buffer.from('synthetic-preview') };
        }),
      },
    });

    const archived = archiver.archive({
      runId: 'original-write-failed',
      snapshot,
      providerJob,
      result: { ...result, mediaType: 'video' },
      archiveInput: {
        mediaType: 'video',
        mimeType: 'video/mp4',
        contentUrl: 'https://fixture.example/video.mp4',
      },
    });
    const outcome = archived.catch((error: unknown) => error);
    try {
      await vi.waitFor(() => {
        expect(uploadedSource).toBeTruthy();
        expect(previewSource).toBe(uploadedSource);
      });
      releaseUpload();
      expect(await readFile(previewSource)).toEqual(videoBytes);
      expect(state.transactions).toBe(0);
    } finally {
      releaseUpload();
      releasePreview();
      await outcome;
    }

    await expect(archived).rejects.toThrow('synthetic original write failure');
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(previewBytes).toEqual(videoBytes);
    expect(state.transactions).toBe(0);
    expect(blob.puts).toEqual([]);
    expect(blob.deletes).toEqual([expect.stringMatching(/\/v1-[a-f0-9]+$/)]);
    await expect(access(previewSource)).rejects.toThrow();
  });

  it('reuses the archived preview on an idempotent archive retry', async () => {
    const blob = createBlobStore();
    const source = Buffer.from('synthetic-video');
    const state = statefulPrisma();
    const videoPreviewGenerator = {
      generate: vi.fn(async () => ({
        mimeType: 'video/mp4' as const,
        content: Buffer.from('preview'),
      })),
    };
    const archiver = new PrismaResultAssetArchiver(state.prisma, {
      blobStore: blob,
      metadataExtractor: {
        extract: vi.fn(async () => ({})),
        extractWithVideoPreviewProbe: vi.fn(async () => ({
          metadata: {},
          videoProbe: {
            durationSeconds: 20,
            width: 1920,
            height: 1080,
            audioStreamCount: 0,
          },
        })),
      },
      videoPreviewGenerator,
    });
    const videoSnapshot: RunSnapshot = {
      ...snapshot,
      targetNodeId: 'node_video_preview_retry',
      nodes: [
        {
          id: 'node_video_preview_retry',
          type: 'video',
          position: { x: 0, y: 0 },
          data: { label: 'Generated video', mediaType: 'video', mode: 'generate' },
        },
      ],
    };
    const request = {
      runId: 'video-preview-idempotency',
      snapshot: videoSnapshot,
      providerJob,
      result: { ...result, targetNodeId: 'node_video_preview_retry', mediaType: 'video' as const },
      archiveInput: { mediaType: 'video' as const, mimeType: 'video/mp4', content: source },
    };

    const first = await archiver.archive(request);
    const retry = await archiver.archive(request);

    expect(first?.metadata).toHaveProperty('derivatives.preview');
    expect(retry?.metadata).toHaveProperty('derivatives.preview');
    expect(videoPreviewGenerator.generate).toHaveBeenCalledOnce();
    expect(state.transactions).toBe(1);
    expect(blob.puts.map(({ key }) => key)).toEqual([
      expect.stringMatching(/\/v1-[a-f0-9]+$/),
      expect.stringMatching(/\.derivatives\/preview$/),
    ]);
  });

  it.each([
    ['videoMirror', 'video', 'video/mp4'],
    ['mediaMirror', 'video', 'video/mp4'],
    ['videoMirror', 'image', 'image/png'],
  ] as const)(
    'keeps the primary object usable on %s %s failure and ignores provider mirror flags',
    async (mirrorField, mediaType, mimeType) => {
      expect(createWorkerVideoMirror({})).toBeUndefined();
      expect(() => createWorkerVideoMirror({ OSS_VIDEO_ENABLED: 'true' })).toThrow('香港视频副本');
      const blob = createBlobStore();
      const videoMirror = createBlobStore();
      const put = vi.spyOn(videoMirror, 'put').mockRejectedValue(new Error('offline'));
      const archiver = new PrismaResultAssetArchiver(statefulPrisma().prisma, {
        blobStore: blob,
        [mirrorField]: videoMirror,
      });
      const archived = await archiver.archive({
        runId: 'video-fallback',
        snapshot,
        providerJob,
        result: { ...result, mediaType },
        archiveInput: {
          mediaType,
          mimeType,
          content: Buffer.from(`synthetic-${mediaType}`),
          metadata: { imageMirror: 'hk-v1', videoMirror: 'hk-v1', mediaMirror: 'cn-hangzhou-v1' },
        },
      });
      expect(archived?.assetId).toBeTruthy();
      expect(archived?.metadata?.imageMirror).toBeUndefined();
      expect(archived?.metadata?.videoMirror).toBeUndefined();
      expect(archived?.metadata?.mediaMirror).toBeUndefined();
      expect(put).toHaveBeenCalledOnce();
      expect(blob.puts).toHaveLength(1);
    },
  );

  it.each([
    ['videoMirror', 'hk-v1'],
    ['mediaMirror', 'cn-hangzhou-v1'],
  ] as const)('后台补齐视频预览与 %s 时先返回主结果，写回后清理临时文件', async (field, marker) => {
    const blob = createBlobStore();
    const videoBytes = Buffer.from('synthetic-streamed-video');
    let releasePreview!: () => void;
    let releaseMirror!: () => void;
    let previewReadBytes = 0;
    let mirrorReadBytes = 0;
    let capturedTempPath = '';
    const previewGate = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    const mirrorGate = new Promise<void>((resolve) => {
      releaseMirror = resolve;
    });
    const mirror = {
      ...createBlobStore(),
      putFile: vi.fn(
        async (_key: string, filePath: string, _sizeBytes: number, _mimeType: string) => {
          capturedTempPath = filePath;
          await mirrorGate;
          mirrorReadBytes = (await readFile(filePath)).byteLength;
        },
      ),
    };
    const videoPreviewGenerator = {
      generate: vi.fn(async (input: { filePath?: string }) => {
        if (input.filePath) capturedTempPath = input.filePath;
        await previewGate;
        previewReadBytes = input.filePath ? (await readFile(input.filePath)).byteLength : 0;
        return { mimeType: 'video/mp4' as const, content: Buffer.from('preview-mp4') };
      }),
    };
    const posterBytes = Buffer.from('poster-jpeg');
    const derivativeGenerator = {
      generate: vi.fn(async () => [
        { kind: 'poster' as const, mimeType: 'image/jpeg' as const, content: posterBytes },
      ]),
    };
    let storedAssetMetadata: Record<string, unknown> = {};
    let storedVersionMetadata: Record<string, unknown> = {};
    let assetId = '';
    const prisma = {
      async $transaction(callback: (tx: unknown) => Promise<unknown>) {
        return callback({
          asset: {
            create: async ({ data }: { data: Record<string, unknown> }) => {
              assetId = String(data.id);
              storedAssetMetadata = structuredClone(data.metadata as Record<string, unknown>);
            },
            findUnique: async () => ({
              metadata: structuredClone(storedAssetMetadata),
              archivedAt: null,
            }),
            update: async ({ data }: { data: Record<string, unknown> }) => {
              storedAssetMetadata = structuredClone(data.metadata as Record<string, unknown>);
            },
            updateMany: async ({ data }: { data: Record<string, unknown> }) => {
              storedAssetMetadata = structuredClone(data.metadata as Record<string, unknown>);
              return { count: 1 };
            },
          },
          assetVersion: {
            create: async ({ data }: { data: Record<string, unknown> }) => {
              storedVersionMetadata = structuredClone(data.metadata as Record<string, unknown>);
            },
            updateMany: async ({ data }: { data: Record<string, unknown> }) => {
              storedVersionMetadata = structuredClone(data.metadata as Record<string, unknown>);
              return { count: 1 };
            },
          },
        });
      },
      asset: {
        findUnique: async () => null,
      },
    } as unknown as PrismaClient;

    const archiver = new PrismaResultAssetArchiver(prisma, {
      blobStore: blob,
      [field]: mirror,
      derivativeGenerator,
      videoPreviewGenerator,
      backgroundVideoPostProcess: true,
      allowHttp: false,
      strictDns: true,
      trustedInternalOrigins: {
        publicOrigin: 'https://api.lolicon.beer',
        internalOrigin: 'http://new-api:3000',
      },
      fetchImpl: vi.fn(async (input) => {
        expect(String(input)).toBe('http://new-api:3000/v1/videos/task_1/content');
        return new Response(videoBytes, {
          status: 200,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(videoBytes.byteLength),
          },
        });
      }),
      metadataExtractor: {
        extract: vi.fn(async () => ({})),
        extractWithVideoPreviewProbe: vi.fn(async () => ({
          metadata: { durationSeconds: 20 },
          videoProbe: { durationSeconds: 20, width: 1280, height: 720, audioStreamCount: 1 },
        })),
      },
    });
    const videoSnapshot: RunSnapshot = {
      ...snapshot,
      targetNodeId: 'node_video_async',
      nodes: [
        {
          id: 'node_video_async',
          type: 'video',
          position: { x: 0, y: 0 },
          data: { label: 'Video', mediaType: 'video', mode: 'generate' },
        },
      ],
    };

    const archived = await archiver.archive({
      runId: 'video-async-post',
      userId,
      snapshot: videoSnapshot,
      providerJob,
      result: { ...result, targetNodeId: 'node_video_async', mediaType: 'video' },
      archiveInput: {
        mediaType: 'video',
        mimeType: 'video/mp4',
        contentUrl: 'https://api.lolicon.beer/v1/videos/task_1/content',
      },
    });

    // 主结果立刻返回，此时尚未等待慢速预览转码或香港副本完成
    expect(archived?.assetId).toBe(assetId);
    expect(archived?.metadata).toHaveProperty('derivatives.poster');
    expect(archived?.metadata).not.toHaveProperty('derivatives.preview');
    expect(archived?.metadata).not.toHaveProperty('videoMirror');
    expect(archived?.metadata).not.toHaveProperty('mediaMirror');
    expect(storedAssetMetadata).toHaveProperty('generated', true);
    expect(storedAssetMetadata).toHaveProperty('expiresAt');

    // 放行后台任务并等待完成
    releasePreview();
    releaseMirror();
    await archiver.waitForBackgroundTasks();

    expect(previewReadBytes).toBe(videoBytes.byteLength);
    expect(mirrorReadBytes).toBe(videoBytes.byteLength);
    expect(mirror.putFile).toHaveBeenCalledExactlyOnceWith(
      `${field === 'mediaMirror' ? 'canvas-cn' : 'assets'}/${assetId}/v1-${archived?.sha256}`,
      capturedTempPath,
      videoBytes.byteLength,
      'video/mp4',
    );
    expect(storedAssetMetadata).toHaveProperty(field, marker);
    expect(storedAssetMetadata).toHaveProperty('derivatives.poster');
    expect(storedAssetMetadata).toHaveProperty('derivatives.preview.mimeType', 'video/mp4');
    expect(storedAssetMetadata).toHaveProperty('expiresAt');
    expect(storedVersionMetadata).toEqual(storedAssetMetadata);
    // 临时目录在后台任务结束后已清理
    expect(capturedTempPath).toBeTruthy();
    await expect(access(capturedTempPath)).rejects.toThrow();
  });

  it.each([
    ['mediaMirror', 'mediaMirror', 'cn-hangzhou-v1', 'canvas-cn', false],
    ['videoMirror', 'imageMirror', 'hk-v1', 'assets', false],
    ['videoMirror', 'imageMirror', 'hk-v1', 'assets', true],
  ] as const)(
    '图片副本在后台提交或清理（%s / %s / %s / %s / %s）',
    async (option, markerField, marker, prefix, active) => {
      const blob = createBlobStore();
      const mirror = createBlobStore();
      let releaseMirror!: () => void;
      const mirrorGate = new Promise<void>((resolve) => {
        releaseMirror = resolve;
      });
      const put = vi.spyOn(mirror, 'put').mockReturnValueOnce(mirrorGate);
      const updateAsset = vi.fn().mockResolvedValue({ count: active ? 1 : 0 });
      const updateVersion = vi.fn();
      const prisma = {
        asset: { findUnique: async () => null },
        async $transaction(callback: (transaction: unknown) => Promise<unknown>) {
          return callback({
            asset: {
              create: async () => undefined,
              findUnique: async () => ({ metadata: {}, archivedAt: null }),
              updateMany: updateAsset,
            },
            assetVersion: { create: async () => undefined, updateMany: updateVersion },
          });
        },
      } as unknown as PrismaClient;
      const archiver = new PrismaResultAssetArchiver(prisma, {
        blobStore: blob,
        [option]: mirror,
        backgroundVideoPostProcess: true,
        fetchImpl: vi.fn(
          async () => new Response('synthetic-image', { headers: { 'content-type': 'image/png' } }),
        ),
        strictDns: false,
      });
      const content = Buffer.from('synthetic-image');
      try {
        const archived = await archiver.archive({
          runId: `${markerField}-image-background`,
          snapshot,
          providerJob,
          result: { ...result, mediaType: 'image' },
          archiveInput: {
            mediaType: 'image',
            mimeType: 'image/png',
            contentUrl: 'https://cdn.example/synthetic-image',
            metadata: { imageMirror: 'hk-v1' },
          },
        });
        expect(archived?.metadata).not.toHaveProperty(markerField);
        expect(archived?.metadata).not.toHaveProperty('imageMirror');
        const expectedKey = `${prefix}/${archived?.assetId}/v1-${archived?.sha256}`;
        expect(blob.puts).toHaveLength(1);
        await vi.waitFor(() =>
          expect(put).toHaveBeenCalledExactlyOnceWith(expectedKey, content, 'image/png'),
        );
        expect(updateAsset).not.toHaveBeenCalled();
        releaseMirror();
        await archiver.waitForBackgroundTasks();
        expect(updateAsset).toHaveBeenCalledExactlyOnceWith({
          where: { id: archived?.assetId, archivedAt: null },
          data: { metadata: { [markerField]: marker } },
        });
        if (active) {
          expect(updateVersion).toHaveBeenCalledExactlyOnceWith({
            where: { assetId: archived?.assetId, version: 1 },
            data: { metadata: { [markerField]: marker } },
          });
        } else {
          expect(updateVersion).not.toHaveBeenCalled();
        }
        expect(mirror.deletes).toEqual(active ? [] : [expectedKey]);
        expect(blob.deletes).toEqual([]);
      } finally {
        releaseMirror();
        await archiver.waitForBackgroundTasks();
      }
    },
  );

  it.each([
    ['image/png', true],
    ['image/svg+xml', false],
    ['application/octet-stream', false],
  ] as const)('香港图片原件按 MIME 选择副本（%s）', async (mimeType, mirrored) => {
    const blobStore = createBlobStore();
    const videoMirror = createBlobStore();
    const archiver = new PrismaResultAssetArchiver(statefulPrisma().prisma, {
      blobStore,
      videoMirror,
      keyPrefix: 'storage-test',
    });
    const content = Buffer.from('synthetic-image');
    const input = {
      runId: 'hk-mirror-image',
      snapshot,
      providerJob,
      result: { ...result, mediaType: 'image' as const },
      archiveInput: {
        mediaType: 'image' as const,
        mimeType,
        content,
        metadata: { imageMirror: 'hk-v1', videoMirror: 'hk-v1', mediaMirror: 'cn-hangzhou-v1' },
      },
    };
    const archived = await archiver.archive(input);
    expect(archived?.metadata?.imageMirror).toBe(mirrored ? 'hk-v1' : undefined);
    expect(archived?.metadata?.videoMirror).toBeUndefined();
    expect(archived?.metadata?.mediaMirror).toBeUndefined();
    expect(await archiver.archive(input)).toEqual(archived);
    const key = `storage-test/${archived?.assetId}/v1-${archived?.sha256}`;
    expect(blobStore.puts).toEqual([{ key, content, contentType: mimeType }]);
    expect(videoMirror.puts).toEqual(mirrored ? blobStore.puts : []);
  });

  it.each([
    ['image', 'image/png', true],
    ['video', 'video/mp4', true],
    ['audio', 'audio/wav', false],
    ['text', 'text/plain', false],
  ] as const)('仅杭州图片和视频原件接收副本标记（%s）', async (mediaType, mimeType, mirrored) => {
    const blob = createBlobStore();
    const mediaMirror = createBlobStore();
    const videoMirror = createBlobStore();
    const archiver = new PrismaResultAssetArchiver(statefulPrisma().prisma, {
      blobStore: blob,
      keyPrefix: 'storage-test',
      mediaMirror,
      videoMirror,
    });
    const content = Buffer.from(`synthetic-${mediaType}`);
    const request = {
      runId: `cn-mirror-${mediaType}`,
      snapshot,
      providerJob,
      result: { ...result, mediaType },
      archiveInput: {
        mediaType,
        mimeType,
        content,
        metadata: { imageMirror: 'hk-v1', videoMirror: 'hk-v1', mediaMirror: 'cn-hangzhou-v1' },
      },
    };
    const archived = await archiver.archive(request);
    expect(archived?.metadata?.imageMirror).toBeUndefined();
    expect(archived?.metadata?.videoMirror).toBeUndefined();
    expect(archived?.metadata?.mediaMirror).toBe(mirrored ? 'cn-hangzhou-v1' : undefined);
    expect(await archiver.archive(request)).toEqual(archived);
    expect(blob.puts).toEqual([
      {
        key: `storage-test/${archived?.assetId}/v1-${archived?.sha256}`,
        content,
        contentType: mimeType,
      },
    ]);
    expect(mediaMirror.puts).toEqual(
      mirrored
        ? [
            {
              key: `canvas-cn/${archived?.assetId}/v1-${archived?.sha256}`,
              content,
              contentType: mimeType,
            },
          ]
        : [],
    );
    expect(videoMirror.puts).toEqual([]);
  });

  it('杭州副本仅使用固定地址并复用 Worker 写入凭据', async () => {
    const env = {
      OSS_CN_ENABLED: 'true',
      OSS_CN_BUCKET: 'canvas-cn-test',
      OSS_CN_REGION: 'cn-hangzhou',
      OSS_CN_S3_ENDPOINT: 'https://s3.oss-cn-hangzhou.aliyuncs.com',
      OSS_CN_PREFIX: 'canvas-cn/',
      OSS_VIDEO_INTERNAL_ENDPOINT: 'true',
      OSS_VIDEO_WRITE_KEY: 'synthetic-worker',
      OSS_VIDEO_WRITE_SECRET: 'synthetic-secret',
      S3_BUCKET: 'primary-bucket',
    };
    expect(createWorkerCnMediaMirror({ ...env, OSS_CN_ENABLED: 'false' })).toBeUndefined();
    const mirror = createWorkerCnMediaMirror(env);
    expect(await mirror?.['client'].config.endpoint?.()).toMatchObject({
      protocol: 'https:',
      hostname: 's3.oss-cn-hangzhou.aliyuncs.com',
    });
    expect(await mirror?.['client'].config.region()).toBe('cn-hangzhou');
    expect(await mirror?.['client'].config.credentials()).toMatchObject({
      accessKeyId: 'synthetic-worker',
      secretAccessKey: 'synthetic-secret',
    });
    for (const invalid of [
      { OSS_CN_REGION: 'cn-hongkong' },
      { OSS_CN_S3_ENDPOINT: 'https://s3.oss-cn-hangzhou.aliyuncs.com.example.test' },
      { OSS_CN_PREFIX: 'other-prefix/' },
      { OSS_CN_BUCKET: 'invalid/bucket' },
      { OSS_VIDEO_WRITE_KEY: '' },
      { S3_BUCKET: '' },
    ]) {
      expect(() => createWorkerCnMediaMirror({ ...env, ...invalid })).toThrow('杭州媒体副本');
    }
  });

  it('createWorkerVideoMirror 支持香港内网 endpoint 和自定义超时', () => {
    const mirror = createWorkerVideoMirror({
      OSS_VIDEO_ENABLED: 'true',
      OSS_VIDEO_BUCKET: 'canvas-media-hk-test',
      OSS_VIDEO_WRITE_KEY: 'ak-test',
      OSS_VIDEO_WRITE_SECRET: 'sk-test',
      OSS_VIDEO_INTERNAL_ENDPOINT: 'true',
      OSS_VIDEO_TIMEOUT_MS: '60000',
      S3_BUCKET: 'primary-bucket',
    });
    expect(mirror).toBeDefined();
    expect(() =>
      createWorkerVideoMirror({
        OSS_VIDEO_ENABLED: 'true',
        OSS_VIDEO_BUCKET: 'canvas-media-hk-test',
        OSS_VIDEO_WRITE_KEY: 'ak-test',
        OSS_VIDEO_WRITE_SECRET: 'sk-test',
        OSS_VIDEO_TIMEOUT_MS: '0',
        S3_BUCKET: 'primary-bucket',
      }),
    ).toThrow('OSS video mirror timeout');
  });

  it('trustedInternalOrigins 开启时仍严格拦截未匹配的私网地址', async () => {
    const blob = createBlobStore();
    const fetchImpl = vi.fn<typeof fetch>();
    const archiver = new PrismaResultAssetArchiver(
      fakePrisma(async () => undefined),
      {
        blobStore: blob,
        fetchImpl,
        allowHttp: false,
        strictDns: true,
        trustedInternalOrigins: {
          publicOrigin: 'https://api.lolicon.beer',
          internalOrigin: 'http://new-api:3000',
        },
      },
    );
    await expect(
      archiver.archive({
        runId: 'run_unmatched_private',
        snapshot: {
          ...snapshot,
          targetNodeId: 'node_video_priv',
          nodes: [
            {
              id: 'node_video_priv',
              type: 'video',
              position: { x: 0, y: 0 },
              data: { label: 'Video', mediaType: 'video', mode: 'generate' },
            },
          ],
        },
        result: { ...result, targetNodeId: 'node_video_priv', mediaType: 'video' },
        providerJob,
        archiveInput: {
          mediaType: 'video',
          mimeType: 'video/mp4',
          contentUrl: 'https://127.0.0.1/secret.mp4',
        },
      }),
    ).rejects.toThrow('private host');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('removes the blob if the database transaction fails', async () => {
    const blob = createBlobStore();
    const prisma = fakePrisma(async () => {
      throw new Error('database unavailable');
    });
    const archiver = new PrismaResultAssetArchiver(prisma, { blobStore: blob });

    await expect(
      archiver.archive({
        runId: 'run_failed',
        snapshot,
        result,
        providerJob,
        archiveInput: { mediaType: 'text', mimeType: 'text/plain', content: Buffer.from('x') },
      }),
    ).rejects.toThrow('database unavailable');
    expect(blob.deletes).toHaveLength(1);
    expect(blob.deletes[0]).toBe(blob.puts[0].key);
  });

  it('rejects private provider URLs before making a network request', async () => {
    const blob = createBlobStore();
    const prisma = fakePrisma(async () => undefined);
    const fetchImpl = vi.fn<typeof fetch>();
    const archiver = new PrismaResultAssetArchiver(prisma, { blobStore: blob, fetchImpl });

    await expect(
      archiver.archive({
        runId: 'run_private',
        snapshot: {
          ...snapshot,
          targetNodeId: 'node_image',
          nodes: [
            {
              id: 'node_image',
              type: 'image',
              position: { x: 0, y: 0 },
              data: { label: 'Image', mediaType: 'image', mode: 'generate' },
            },
          ],
        },
        result: { ...result, targetNodeId: 'node_image', mediaType: 'image' },
        providerJob,
        archiveInput: {
          mediaType: 'image',
          mimeType: 'image/png',
          contentUrl: 'https://127.0.0.1/private.png',
        },
      }),
    ).rejects.toThrow('private host');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a public-looking hostname that resolves to a private address', async () => {
    const blob = createBlobStore();
    const prisma = fakePrisma(async () => undefined);
    const fetchImpl = vi.fn<typeof fetch>();
    const archiver = new PrismaResultAssetArchiver(prisma, {
      blobStore: blob,
      fetchImpl,
      strictDns: true,
      lookupHost: async () => [{ address: '10.0.0.8', family: 4 }],
    });

    await expect(
      archiver.archive({
        runId: 'run_dns_private',
        snapshot: {
          ...snapshot,
          targetNodeId: 'node_image',
          nodes: [
            {
              id: 'node_image',
              type: 'image',
              position: { x: 0, y: 0 },
              data: { label: 'Image', mediaType: 'image', mode: 'generate' },
            },
          ],
        },
        result: { ...result, targetNodeId: 'node_image', mediaType: 'image' },
        providerJob,
        archiveInput: {
          mediaType: 'image',
          mimeType: 'image/png',
          contentUrl: 'https://cdn.example/private.png',
        },
      }),
    ).rejects.toThrow('resolves to a private host');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('归档失败诊断', () => {
  it('extracts the upstream JSON error body without leaking signed URLs', async () => {
    const blob = createBlobStore();
    const record = vi.fn(async () => undefined);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 'bad_gateway',
            message: 'upstream https://cdn.example/private?token=synthetic-secret failed',
          },
        }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      ),
    );
    const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
      blobStore: blob,
      fetchImpl,
    });
    const pending = archiver.archive({
      runId: 'http-error-body',
      snapshot,
      result: { ...result, mediaType: 'image' },
      providerJob,
      archiveInput: {
        mediaType: 'image',
        mimeType: 'image/png',
        contentUrl: 'https://cdn.example/image?signature=synthetic-secret',
      },
    });
    await expect(pending).rejects.toThrow(
      '上游结果下载失败（HTTP 502，bad_gateway：upstream [资源内容已隐藏] failed）',
    );
    await expect(pending).rejects.not.toThrow('synthetic-secret');
    expect(blob.puts).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();
  });

  it('reports received bytes when the result stream is reset mid-transfer', async () => {
    const blob = createBlobStore();
    const record = vi.fn(async () => undefined);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        new ReadableStream(
          {
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3, 4]));
            },
            pull(controller) {
              controller.error(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }));
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { 'content-type': 'audio/wav' } },
      ),
    );
    const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
      blobStore: blob,
      fetchImpl,
    });
    const pending = archiver.archive({
      runId: 'stream-reset',
      snapshot,
      result: { ...result, mediaType: 'audio' },
      providerJob,
      archiveInput: {
        mediaType: 'audio',
        mimeType: 'audio/wav',
        contentUrl: 'https://cdn.example/audio.wav',
      },
    });
    await expect(pending).rejects.toMatchObject({
      name: 'ResultDownloadTransportError',
      message: '上游结果传输中断（已接收 4 字节，Error：aborted，code ECONNRESET）',
    });
    expect(blob.puts).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();
  });

  it.each(['put', 'delete'] as const)('diagnoses a real S3 %s connection reset', async (method) => {
    const server = createServer((request) => {
      request.socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    const storage = new WorkerS3BlobStore('media-test', {
      endpoint: `http://127.0.0.1:${address.port}`,
      forcePathStyle: true,
      accessKeyId: 'synthetic-test-user',
      secretAccessKey: 'synthetic-test-secret',
      timeoutMs: 10_000,
      deleteTimeoutMs: 10_000,
    });
    try {
      await expect(
        method === 'put'
          ? storage.put('media-test/object', Buffer.from('media'))
          : storage.delete('media-test/object'),
      ).rejects.toMatchObject({
        name: 'ResultStorageTransportError',
        message: expect.stringContaining(`对象存储${method === 'put' ? '上传' : '删除'}连接中断（`),
      });
    } finally {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  });
});

describe('非视频 URL 结果流式归档', () => {
  function setup(archiveDirectory: string, maxBytes?: number, resultMediaCache?: ResultMediaCache) {
    const fetchImpl = vi.fn<typeof fetch>();
    const record = vi.fn(async (_data: Record<string, unknown>) => undefined);
    const put = vi.fn<ResultBlobStore['put']>();
    const putFile = vi.fn<NonNullable<ResultBlobStore['putFile']>>();
    const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
      blobStore: { put, putFile, delete: vi.fn(async () => undefined) },
      archiveDirectory,
      maxBytes,
      resultMediaCache,
      fetchImpl,
      allowHttp: false,
      strictDns: false,
    });
    return {
      async archive(
        mediaType: 'image' | 'audio' | 'text',
        mimeType: string,
        signal?: AbortSignal,
        contentUrl = `https://cdn.example/${mediaType}`,
      ) {
        return archiver.archive({
          runId: `synthetic-stream-${mediaType}`,
          snapshot,
          result: { ...result, mediaType },
          providerJob,
          archiveInput: { mediaType, mimeType, contentUrl },
          signal,
        });
      },
      fetchImpl,
      record,
      put,
      putFile,
      waitForBackgroundTasks: () => archiver.waitForBackgroundTasks(),
    };
  }

  it('并行下载图片、音频和文本，以各自文件归档解压后的完整字节', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-mixed-downloads-'));
    const cache = new ResultMediaCache(join(directory, 'unused-cache-root'));
    let releaseCache!: () => void;
    const cacheGate = new Promise<void>((resolve) => {
      releaseCache = resolve;
    });
    const fixture = setup(directory, 8, cache);
    const media = [
      { mediaType: 'image', mimeType: 'image/png', content: Buffer.from('image') },
      { mediaType: 'audio', mimeType: 'audio/wav', content: Buffer.from('audio') },
      { mediaType: 'text', mimeType: 'application/json', content: Buffer.from('{"ok":1}') },
    ] as const;
    const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    const buffered = vi.fn();
    const paths = new Set<string>();
    let cacheCopy: Buffer | undefined;
    const writeMedia = vi.spyOn(cache, 'writeMedia').mockImplementation(async (input) => {
      await cacheGate;
      if ('filePath' in input) cacheCopy = await readFile(input.filePath);
    });
    const cdnCandidate = vi.spyOn(cache, 'cdnCandidate');
    fixture.fetchImpl.mockImplementation(async (url) => {
      const item = media.find(({ mediaType }) => String(url).endsWith(`/${mediaType}`))!;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streams.set(item.mediaType, controller);
          },
        }),
        {
          headers: {
            'content-type': item.mimeType,
            // Fetch 已解码文本，编码后的 Content-Length 大于解码后的大小限制。
            ...(item.mediaType === 'text'
              ? { 'content-encoding': 'gzip', 'content-length': '28' }
              : { 'content-length': String(item.content.length) }),
          },
        },
      );
      response.arrayBuffer = buffered;
      return response;
    });
    fixture.putFile.mockImplementation(async (_key, filePath, size, mimeType) => {
      paths.add(filePath);
      const expected = media.find((item) => item.mimeType === mimeType)!;
      expect(await readFile(filePath)).toEqual(expected.content);
      expect(size).toBe(expected.content.length);
    });

    const pending = media.map(({ mediaType, mimeType }) => fixture.archive(mediaType, mimeType));
    const settled = Promise.allSettled(pending);
    try {
      await vi.waitFor(() => expect(streams.size).toBe(media.length));
      for (const { mediaType, content } of media) {
        streams.get(mediaType)!.enqueue(content.subarray(0, 2));
        streams.get(mediaType)!.enqueue(content.subarray(2));
      }
      expect(fixture.putFile).not.toHaveBeenCalled();
      expect(fixture.record).not.toHaveBeenCalled();
      for (const stream of streams.values()) stream.close();
      const files = await Promise.all(pending);
      expect(files).toEqual(
        media.map(({ mimeType, content }) =>
          expect.objectContaining({
            mimeType,
            sizeBytes: content.length,
            sha256: createHash('sha256').update(content).digest('hex'),
          }),
        ),
      );
      expect(fixture.putFile).toHaveBeenCalledTimes(3);
      expect(paths.size).toBe(3);
      expect(fixture.put).not.toHaveBeenCalled();
      expect(buffered).not.toHaveBeenCalled();
      expect(cdnCandidate).not.toHaveBeenCalled();
      expect(writeMedia).toHaveBeenCalledExactlyOnceWith({
        filePath: expect.any(String),
        key: expect.any(String),
        sizeBytes: media[0].content.length,
      });
      expect(await readdir(directory)).toHaveLength(1);
      releaseCache();
      await fixture.waitForBackgroundTasks();
      expect(cacheCopy).toEqual(media[0].content);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      for (const stream of streams.values()) {
        try {
          stream.close();
        } catch {
          // 流可能已经正常关闭。
        }
      }
      await settled;
      releaseCache();
      await fixture.waitForBackgroundTasks();
      await rmdir(directory);
    }
  });

  it.each(['truncated', 'cancelled', 'storage-failed'] as const)(
    '在 %s 后清理非视频文件且不提交资产',
    async (outcome) => {
      const directory = await mkdtemp(join(tmpdir(), 'canvas-download-cleanup-'));
      const fixture = setup(directory);
      const signal = new AbortController();
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      fixture.fetchImpl.mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(Uint8Array.of(1, 2, 3));
              if (outcome !== 'cancelled') controller.close();
            },
            cancel,
          }),
          {
            headers: {
              'content-type': 'image/png',
              'content-length': outcome === 'truncated' ? '4' : '3',
            },
          },
        ),
      );
      fixture.putFile.mockRejectedValue(new Error('synthetic storage failure'));
      const pending = fixture.archive('image', 'image/png', signal.signal);
      const settled = Promise.allSettled([pending]);
      try {
        if (outcome === 'cancelled') {
          await vi.waitFor(async () => expect(await readdir(directory)).toHaveLength(1));
          signal.abort();
          await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
          expect(cancel).toHaveBeenCalledOnce();
        } else {
          await expect(pending).rejects.toThrow(
            outcome === 'truncated' ? 'Content-Length' : 'synthetic storage failure',
          );
        }
        expect(fixture.putFile).toHaveBeenCalledTimes(outcome === 'storage-failed' ? 1 : 0);
        expect(fixture.put).not.toHaveBeenCalled();
        expect(fixture.record).not.toHaveBeenCalled();
        expect(await readdir(directory)).toEqual([]);
      } finally {
        signal.abort();
        await settled;
        await rmdir(directory);
      }
    },
  );

  it.each([
    ['mkdir', 'ENOSPC'],
    ['open', 'EDQUOT'],
    ['write', 'ENOSPC'],
    ['buffered write', 'EDQUOT'],
  ] as const)('本地 %s 返回 %s 时提供脱敏归档诊断并允许重试原结果', async (step, code) => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-staging-full-'));
    const fixture = setup(directory);
    const content = Uint8Array.of(1, 2, 3);
    const headers = new Headers({ 'content-type': 'image/png', 'content-length': '3' });
    const cancel = vi.fn();
    const secretPath = join(directory, 'synthetic-private-path');
    const failure = Object.assign(new Error(`filesystem failure: ${secretPath}`), { code });
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(content.subarray(0, 1));
          stream.enqueue(content.subarray(1));
        },
        cancel,
      }),
      { headers },
    );
    fixture.fetchImpl.mockResolvedValueOnce(
      step === 'buffered write'
        ? ({
            ok: true,
            status: 200,
            headers,
            body: null,
            arrayBuffer: async () => content.buffer,
          } as Response)
        : response,
    );
    fixture.fetchImpl.mockResolvedValueOnce(new Response(content, { headers }));
    if (step === 'mkdir') vi.mocked(mkdtemp).mockRejectedValueOnce(failure);
    if (step === 'open') vi.mocked(open).mockRejectedValueOnce(failure);
    if (step === 'buffered write') vi.mocked(writeFile).mockRejectedValueOnce(failure);
    if (step === 'write') {
      const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const file = await fs.open(...args);
        const write = file.write.bind(file);
        Object.assign(file, {
          async write(bytes: Uint8Array, offset: number, length: number, position: number) {
            if (position > 0) throw failure;
            return write(bytes, offset, length, position);
          },
        });
        return file;
      });
    }

    // 使用已有 HTTP 图片兼容路径，确保本地故障不会被 HTTPS 候选文案覆盖。
    const archive = () =>
      fixture.archive('image', 'image/png', undefined, 'http://cdn.example/synthetic-image');
    try {
      const pending = archive();
      await expect(pending).rejects.toMatchObject({
        name: 'ResultArchiveTempStorageFullError',
        message: '归档临时存储空间不足',
      });
      await expect(pending).rejects.not.toHaveProperty('cause');
      expect(describeArchiveFailureStage(await pending.catch((error: unknown) => error))).toBe(
        'archive',
      );
      expect(fixture.putFile).not.toHaveBeenCalled();
      expect(fixture.put).not.toHaveBeenCalled();
      expect(fixture.record).not.toHaveBeenCalled();
      if (step !== 'buffered write') expect(cancel).toHaveBeenCalledOnce();
      expect(await readdir(directory)).toEqual([]);

      await expect(archive()).resolves.toMatchObject({ sizeBytes: 3, mimeType: 'image/png' });
      expect(fixture.fetchImpl.mock.calls.map(([url]) => url)).toEqual([
        'https://cdn.example/synthetic-image',
        'https://cdn.example/synthetic-image',
      ]);
      expect(fixture.putFile).toHaveBeenCalledOnce();
      expect(fixture.record).toHaveBeenCalledTimes(2);
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rmdir(directory);
    }
  });

  it('上游和对象存储的 ENOSPC 或 EDQUOT 保持各自原始错误分类', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-remote-storage-error-'));
    const fixture = setup(directory);
    try {
      fixture.fetchImpl.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'ENOSPC', message: 'synthetic upstream' } }), {
          status: 502,
        }),
      );
      await expect(fixture.archive('text', 'text/plain')).rejects.toMatchObject({
        name: 'ResultDownloadHttpError',
        message: expect.stringContaining('ENOSPC'),
      });
      fixture.fetchImpl.mockResolvedValueOnce(new Response('synthetic'));
      const storageError = Object.assign(new Error('synthetic object storage error'), {
        name: 'ResultStorageTransportError',
        code: 'EDQUOT',
      });
      fixture.putFile.mockRejectedValueOnce(storageError);
      await expect(fixture.archive('text', 'text/plain')).rejects.toBe(storageError);
      expect(fixture.record).not.toHaveBeenCalled();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rmdir(directory);
    }
  });
});

describe('视频结果流式归档', () => {
  function archiveVideo(
    response: Response,
    options: Pick<
      ConstructorParameters<typeof PrismaResultAssetArchiver>[1],
      'maxBytes' | 'archiveDirectory'
    > = {},
    signal?: AbortSignal,
  ) {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
    const record = vi.fn(async (_data: Record<string, unknown>) => undefined);
    const putFile = vi.fn(async (_key: string, path: string) => {
      return readFile(path).then(() => undefined);
    });
    const archiver = new PrismaResultAssetArchiver(fakePrisma(record), {
      ...options,
      blobStore: { ...createBlobStore(), putFile },
      fetchImpl,
      strictDns: false,
    });
    const archive = archiver.archive({
      runId: 'synthetic-video-stream',
      snapshot: { ...snapshot, modelAlias: '视频超分' },
      result: { ...result, mediaType: 'video' },
      providerJob: { ...providerJob, platformJobId: 'synthetic-platform-job' },
      archiveInput: {
        mediaType: 'video',
        mimeType: 'video/mp4',
        contentUrl: 'https://cdn.example/output.mp4',
      },
      signal,
    });
    return { archive, putFile, record, fetchImpl };
  }

  function videoResponse(chunks: Uint8Array[], headers: Record<string, string> = {}) {
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
      { headers: { 'content-type': 'video/mp4', ...headers } },
    );
  }

  it('短写时完整写入剩余字节并用同一遍内容计算 SHA-256', async () => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const chunk = new Uint8Array(1024 * 1024);
    chunk.fill(123);
    const writeCalls = vi.fn();
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const handle = await fs.open(...args);
      const write = handle.write.bind(handle);
      Object.assign(handle, {
        write: (bytes: Uint8Array, offset: number, length: number, position: number) => {
          writeCalls(offset, length, position);
          return write(bytes, offset, Math.min(length, Math.ceil(chunk.length / 2)), position);
        },
      });
      return handle;
    });
    const content = Buffer.concat([chunk, Uint8Array.of(1, 2, 3)]);
    const { archive, putFile, record, fetchImpl } = archiveVideo(
      videoResponse([chunk, Uint8Array.of(1, 2, 3)], {
        'content-length': String(content.length),
      }),
    );
    let stagedPath = '';
    putFile.mockImplementationOnce(async (_key, filePath) => {
      stagedPath = filePath;
      expect((await readFile(filePath)).equals(content)).toBe(true);
    });
    await archive;
    expect(writeCalls.mock.calls).toEqual([
      [0, chunk.length, 0],
      [chunk.length / 2, chunk.length / 2, chunk.length / 2],
      [0, 3, chunk.length],
    ]);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        sizeBytes: BigInt(content.length),
        sha256: createHash('sha256').update(content).digest('hex'),
      }),
    );
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      'https://cdn.example/output.mp4',
      expect.not.objectContaining({ method: 'POST' }),
    );
    expect(resolve(dirname(dirname(stagedPath)))).toBe(resolve(tmpdir()));
    await expect(access(stagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['relative/archive', '', '   '])('拒绝非绝对的归档暂存路径 %j', (archiveDirectory) => {
    expect(
      () =>
        new PrismaResultAssetArchiver(
          fakePrisma(async () => undefined),
          {
            blobStore: createBlobStore(),
            archiveDirectory,
          },
        ),
    ).toThrow('RESULT_ASSET_ARCHIVE_DIR must be an absolute directory');
  });

  it.each(['成功', '长度不符', '取消'])(
    '使用自定义暂存目录并在%s后只清理本次文件',
    async (outcome) => {
      const parent = await mkdtemp(join(tmpdir(), 'canvas-archive-directory-test-'));
      const otherFile = join(parent, 'existing-fixture');
      const initial = Buffer.from('preserve this file');
      await writeFile(otherFile, initial, { flag: 'wx' });
      let stagedPath = '';
      const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
      let reachedOpen!: () => void;
      const opened = new Promise<void>((resolve) => {
        reachedOpen = resolve;
      });
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        stagedPath = String(args[0]);
        const handle = await fs.open(...args);
        reachedOpen();
        return handle;
      });
      const controller = new AbortController();
      const bytes = Uint8Array.of(1, 2, 3);
      const response =
        outcome === '取消'
          ? new Response(
              new ReadableStream({
                start(stream) {
                  stream.enqueue(bytes);
                },
              }),
              { headers: { 'content-type': 'video/mp4' } },
            )
          : videoResponse([bytes], outcome === '长度不符' ? { 'content-length': '4' } : {});
      try {
        const { archive, putFile } = archiveVideo(
          response,
          { archiveDirectory: parent },
          controller.signal,
        );
        if (outcome === '取消') {
          await opened;
          controller.abort();
          await expect(archive).rejects.toMatchObject({ name: 'AbortError' });
        } else if (outcome === '长度不符') {
          await expect(archive).rejects.toThrow('Content-Length');
        } else {
          await expect(archive).resolves.toBeDefined();
          expect(putFile).toHaveBeenCalledOnce();
        }
        expect(resolve(dirname(dirname(stagedPath)))).toBe(resolve(parent));
        expect(await readdir(parent)).toEqual(['existing-fixture']);
        expect(await readFile(otherFile)).toEqual(initial);
      } finally {
        await unlink(otherFile);
        await rmdir(parent);
      }
    },
  );

  it.each([
    { name: '截断', headers: { 'content-length': '4' }, message: 'Content-Length' },
    { name: '超出声明长度', headers: { 'content-length': '2' }, message: 'Content-Length' },
    { name: '超出实际大小上限', headers: {}, maxBytes: 2, message: 'exceeds the 2-byte limit' },
    { name: '零写入进展', headers: {}, zeroWrite: true, message: 'write made no progress' },
  ])('$name 时终止下载并清理文件', async ({ headers, maxBytes, zeroWrite, message }) => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let stagedPath = '';
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      stagedPath = String(args[0]);
      const handle = await fs.open(...args);
      if (zeroWrite) {
        Object.assign(handle, {
          write: async (bytes: Uint8Array) => ({ buffer: bytes, bytesWritten: 0 }),
        });
      }
      return handle;
    });
    const { archive, putFile, record, fetchImpl } = archiveVideo(
      videoResponse([Uint8Array.of(1, 2, 3)], headers as Record<string, string>),
      { maxBytes },
    );
    await expect(archive).rejects.toThrow(message);
    expect(putFile).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(stagedPath).not.toBe('');
    await expect(access(stagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('压缩 HTTP 响应以解压后的实际字节归档', async () => {
    const data = Uint8Array.of(11, 22, 33);
    const { archive, putFile } = archiveVideo(
      videoResponse([data], { 'content-length': '30', 'content-encoding': 'gzip' }),
      { maxBytes: 3 },
    );
    await expect(archive).resolves.toBeDefined();
    expect(putFile).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.any(String),
      data.length,
      'video/mp4',
    );
  });

  it('取消时清理部分结果，不等待卡住的底层 cancel', async () => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const abort = new AbortController();
    let stagedPath = '';
    let receivedBytes!: () => void;
    const written = new Promise<void>((resolve) => {
      receivedBytes = resolve;
    });
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      stagedPath = String(args[0]);
      const handle = await fs.open(...args);
      const write = handle.write.bind(handle);
      Object.assign(handle, {
        write: async (bytes: Uint8Array, offset: number, length: number, position: number) => {
          const progress = await write(bytes, offset, length, position);
          receivedBytes();
          return progress;
        },
      });
      return handle;
    });
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2, 3));
        },
        cancel,
      }),
      { headers: { 'content-type': 'video/mp4' } },
    );
    const { archive, putFile, fetchImpl } = archiveVideo(response, {}, abort.signal);
    await written;
    abort.abort();
    await expect(archive).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(putFile).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledOnce();
    await expect(access(stagedPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('describeArchiveFailureStage', () => {
  it.each<[unknown, ArchiveFailureStage]>([
    [new ResultUrlUnavailableError(410), 'download'],
    [new Error('上游结果下载失败（HTTP 502）'), 'download'],
    [new Error('上游结果传输中断（已接收 4 字节，Error：aborted，code ECONNRESET）'), 'download'],
    [
      new Error('上游返回HTTP图片地址且HTTPS安全读取失败：上游结果下载失败（HTTP 502）'),
      'download',
    ],
    [
      Object.assign(new Error('对象存储上传连接中断（socket hang up，code ECONNRESET）'), {
        name: 'ResultStorageTransportError',
      }),
      'storage',
    ],
    [new Error('对象存储删除超时（30000 毫秒）'), 'storage'],
    [new Error('provider result exceeds the 10-byte limit'), 'download'],
    [new Error('transaction failed'), 'archive'],
    ['对象存储上传连接中断', 'storage'],
  ])('classifies %s as %s', (error, stage) => {
    expect(describeArchiveFailureStage(error)).toBe(stage);
  });
});

function createBlobStore() {
  const store: ResultBlobStore & {
    puts: Array<{ key: string; content: Buffer; contentType?: string }>;
    deletes: string[];
  } = {
    puts: [],
    deletes: [],
    async put(key, content, contentType) {
      this.puts.push({ key, content: Buffer.from(content), contentType });
    },
    async delete(key) {
      this.deletes.push(key);
    },
  };
  return store;
}

function fakePrisma(record: (data: Record<string, unknown>) => Promise<void>) {
  const prisma = {
    async $transaction(callback: (transaction: unknown) => Promise<unknown>) {
      const transaction = {
        asset: { create: async ({ data }: { data: Record<string, unknown> }) => record(data) },
        assetVersion: {
          create: async ({ data }: { data: Record<string, unknown> }) => record(data),
        },
      };
      return callback(transaction);
    },
  };
  return prisma as unknown as PrismaClient;
}

function statefulPrisma(): { prisma: PrismaClient; readonly transactions: number } {
  let assetRow:
    | {
        id: string;
        projectId: string;
        mediaType: string;
        mimeType: string;
        sizeBytes: bigint;
        sha256: string;
        contentKey: string;
        metadata: Record<string, unknown>;
        versions: Array<{
          version: number;
          sizeBytes: bigint;
          sha256: string;
          contentKey: string;
        }>;
      }
    | undefined;
  let transactionCount = 0;
  const prisma = {
    asset: {
      async findUnique() {
        return assetRow ? structuredClone(assetRow) : null;
      },
    },
    async $transaction(callback: (transaction: unknown) => Promise<unknown>) {
      transactionCount += 1;
      let createdAsset: Record<string, unknown> | undefined;
      let createdVersion: Record<string, unknown> | undefined;
      const result = await callback({
        asset: {
          async create({ data }: { data: Record<string, unknown> }) {
            createdAsset = data;
          },
        },
        assetVersion: {
          async create({ data }: { data: Record<string, unknown> }) {
            createdVersion = data;
          },
        },
      });
      if (createdAsset && createdVersion) {
        assetRow = {
          id: String(createdAsset.id),
          projectId: String(createdAsset.projectId),
          mediaType: String(createdAsset.mediaType),
          mimeType: String(createdAsset.mimeType),
          sizeBytes: BigInt(createdAsset.sizeBytes as bigint),
          sha256: String(createdAsset.sha256),
          contentKey: String(createdAsset.contentKey),
          metadata: structuredClone(createdAsset.metadata as Record<string, unknown>),
          versions: [
            {
              version: Number(createdVersion.version),
              sizeBytes: BigInt(createdVersion.sizeBytes as bigint),
              sha256: String(createdVersion.sha256),
              contentKey: String(createdVersion.contentKey),
            },
          ],
        };
      }
      return result;
    },
  } as unknown as PrismaClient;
  return {
    prisma,
    get transactions() {
      return transactionCount;
    },
  };
}
