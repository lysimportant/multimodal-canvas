import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isIP } from 'node:net';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { pipeline, Readable, Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { promisify } from 'node:util';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PrismaClient, type Prisma } from '@prisma/client';
import {
  GENERATED_ASSET_RETENTION_HOURS,
  GENERATED_ASSET_RETENTION_MS,
  type MediaType,
  type ProviderJob,
  type RunResult,
  type RunResultAsset,
  type RunResultFinalFrame,
  type RunSnapshot,
} from '@multimodal-canvas/domain';
import { applyVideoFinalFrame, type FinalFrameExtractor } from './final-frame.js';
import {
  WorkerFfmpegVideoPreviewGenerator,
  type GeneratedVideoPreview,
  type TrustedVideoPreviewProbe,
  type VideoPreviewGenerator,
  type VideoPreviewInput,
} from './video-preview.js';
import { sanitizeExceptionForObservability } from '@multimodal-canvas/observability';
import {
  parseTrustedNewApiInternalOrigin,
  rewriteTrustedNewApiUrl,
  type TrustedNewApiInternalOrigin,
} from './internal-newapi-url.js';
import type { ResultAssetArchiver } from './index';
import type { ResultAssetArchiveInput } from './result-output';
import {
  createResultMediaCacheFromEnvironment,
  type ResultMediaCache,
  type RunVideoPreviewIdentity,
} from './result-media-cache';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** 下载阶段的空闲超时：只有长时间没有任何进展才中止，正常的大文件传输不会被总时长截断。 */
const DEFAULT_FETCH_TIMEOUT_MS = 120_000;
const DEFAULT_S3_TIMEOUT_MS = 300_000;
const DEFAULT_S3_DELETE_TIMEOUT_MS = 30_000;
const MIRROR_VIDEO_UPLOAD_BYTES_PER_SECOND = 128 * 1024;
const MAX_MIRROR_VIDEO_UPLOAD_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_FFPROBE_TIMEOUT_MS = 10_000;
const CN_MIRROR_REGION = 'cn-hangzhou';
const CN_MIRROR_ENDPOINT = 'https://s3.oss-cn-hangzhou.aliyuncs.com';
const CN_MIRROR_PREFIX = 'canvas-cn/';
const HK_MIRROR_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);
const execFile = promisify(execFileCallback);

/** Small object-storage boundary shared by filesystem and S3 adapters. */
export interface ResultBlobStore {
  put(key: string, content: Buffer, contentType?: string): Promise<void>;
  /** 可选：直接从本地临时文件流式上传，避免把大视频整体读进内存。 */
  putFile?(key: string, filePath: string, sizeBytes: number, contentType?: string): Promise<void>;
  delete(key: string): Promise<void>;
}

type ResultMirrorTarget = { store: ResultBlobStore; key: string } & (
  | { field: 'mediaMirror'; marker: 'cn-hangzhou-v1' }
  | { field: 'imageMirror' | 'videoMirror'; marker: 'hk-v1' }
);

/** 归档内容探测输入：内存 Buffer 或已下载的本地文件，二选一。 */
export type ResultMediaProbeInput = {
  content?: Buffer;
  /** 已流式下载到本地临时文件的内容，优先于 content 使用。 */
  filePath?: string;
  mimeType: string;
  mediaType: MediaType;
};

export interface ResultMediaMetadataExtractor {
  extract(input: ResultMediaProbeInput): Promise<Record<string, unknown>>;
  /** 可选：一次 ffprobe 同时提供公开元数据和可信的视频预览条件。 */
  extractWithVideoPreviewProbe?(input: ResultMediaProbeInput): Promise<{
    metadata: Record<string, unknown>;
    videoProbe?: TrustedVideoPreviewProbe;
  }>;
}

/** 原始结果的可选预览；内容不得为空，仅允许 API 已支持的三种派生类型。 */
export type ResultMediaDerivative = {
  kind: 'thumbnail' | 'poster' | 'waveform';
  mimeType: string;
  content: Buffer;
};

/** 生成预览；失败只影响预览状态，不改变原始结果的成功状态。 */
export interface ResultMediaDerivativeGenerator {
  generate(input: ResultMediaProbeInput): Promise<ResultMediaDerivative[]>;
}

/** Worker 的 FFmpeg 预览适配器；限制执行时间、输出大小和可访问协议。 */
export class WorkerFfmpegMediaDerivativeGenerator implements ResultMediaDerivativeGenerator {
  private readonly binary: string;
  private readonly timeoutMs: number;

  /** 指定已安装的本地 FFmpeg；超时以毫秒计，默认 30 秒。 */
  constructor(options: { binary?: string; timeoutMs?: number } = {}) {
    this.binary = options.binary ?? process.env.FFMPEG_PATH ?? 'ffmpeg';
    this.timeoutMs = positiveLimit(options.timeoutMs ?? 30_000, 'ffmpeg timeout');
  }

  /** 为图片、视频、音频生成单个预览；工具失败返回固定诊断，不暴露原始 stderr。 */
  async generate(input: ResultMediaProbeInput): Promise<ResultMediaDerivative[]> {
    if (input.mediaType === 'text') return [];
    if (!input.filePath && !input.content) throw new Error('media content is required');
    const directory = await mkdtemp(join(tmpdir(), 'multimodal-canvas-worker-derivative-'));
    const ownedSource = join(directory, `input.${extensionFor(input.mediaType, input.mimeType)}`);
    const source = input.filePath ?? ownedSource;
    const audio = input.mediaType === 'audio';
    try {
      if (!input.filePath) {
        if (!input.content) throw new Error('media content is required');
        await writeFile(ownedSource, input.content, { flag: 'wx' });
      }
      const { stdout } = await execFile(
        this.binary,
        [
          '-v',
          'error',
          '-nostdin',
          '-protocol_whitelist',
          'file,pipe',
          '-i',
          source,
          ...(audio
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
          audio ? 'png' : 'mjpeg',
          '-f',
          'image2pipe',
          'pipe:1',
        ],
        {
          timeout: this.timeoutMs,
          maxBuffer: 20 * 1024 * 1024,
          encoding: 'buffer',
          windowsHide: true,
        },
      );
      if (stdout.byteLength === 0) throw new Error('empty derivative');
      return [
        {
          kind: audio ? 'waveform' : input.mediaType === 'image' ? 'thumbnail' : 'poster',
          mimeType: audio ? 'image/png' : 'image/jpeg',
          content: Buffer.from(stdout),
        },
      ];
    } catch {
      throw new Error('media derivative generation failed or timed out');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

type FfprobeResult = {
  format?: { format_name?: string; duration?: string | number; size?: string | number };
  streams?: Array<{
    codec_name?: string;
    codec_type?: string;
    width?: number;
    height?: number;
    r_frame_rate?: string;
    channels?: number;
    sample_rate?: string | number;
  }>;
};

type FfprobeRunner = (binary: string, args: string[], timeoutMs: number) => Promise<string>;
type PublicHostLookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

type ExistingResultArchive = {
  id: string;
  projectId: string | null;
  mediaType: string;
  mimeType: string;
  sizeBytes: bigint | number | string;
  sha256: string | null;
  contentKey: string;
  metadata?: unknown;
  versions?: Array<{
    version: number;
    sizeBytes: bigint | number | string;
    sha256: string | null;
    contentKey: string;
  }>;
};

/** 归档入口参数；对外暴露的结构与 ResultAssetArchiver 保持一致。 */
type ResultArchiveRequest = Parameters<ResultAssetArchiver>[0];

type ArchiveResult = (RunResultAsset & { finalFrame?: RunResultFinalFrame }) | undefined;

/** 已通过 URL/DNS/传输校验并落盘的下载结果；sha256 在读流时计算。 */
type DownloadedResultFile = {
  directory: string;
  filePath: string;
  sizeBytes: number;
  sha256: string;
  mimeType?: string;
  cdnCandidate?: ReturnType<ResultMediaCache['cdnCandidate']>;
};

/** 归档来源：内存内容（小结果）或已流式下载到本地文件（视频）。 */
type ResolvedResultSource = {
  content?: Buffer;
  mimeType?: string;
  downloaded?: DownloadedResultFile;
};

type CachedDerivative = { key: string; content: Buffer };

/** Worker-local ffprobe adapter used after a provider video has been downloaded. */
export class WorkerFfprobeMediaMetadataExtractor implements ResultMediaMetadataExtractor {
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly runner: FfprobeRunner;

  constructor(options: { binary?: string; timeoutMs?: number; runner?: FfprobeRunner } = {}) {
    this.binary = options.binary ?? process.env.FFPROBE_PATH ?? 'ffprobe';
    this.timeoutMs = positiveLimit(
      options.timeoutMs ?? DEFAULT_FFPROBE_TIMEOUT_MS,
      'ffprobe timeout',
    );
    this.runner = options.runner ?? defaultFfprobeRunner;
  }

  async extract(input: ResultMediaProbeInput): Promise<Record<string, unknown>> {
    return (await this.extractWithVideoPreviewProbe(input)).metadata;
  }

  async extractWithVideoPreviewProbe(input: ResultMediaProbeInput): Promise<{
    metadata: Record<string, unknown>;
    videoProbe?: TrustedVideoPreviewProbe;
  }> {
    const directory = await mkdtemp(join(tmpdir(), 'multimodal-canvas-worker-probe-'));
    const ownedPath = join(directory, `input.${extensionFor(input.mediaType, input.mimeType)}`);
    const filePath = input.filePath ?? ownedPath;
    try {
      if (!input.filePath) {
        if (!input.content) throw new Error('media content is required');
        await writeFile(ownedPath, input.content, { flag: 'wx' });
      }
      const stdout = await this.runner(
        this.binary,
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-of',
          'json',
          '-show_format',
          '-show_streams',
          filePath,
        ],
        this.timeoutMs,
      );
      const result = JSON.parse(stdout) as FfprobeResult;
      const videoProbe =
        input.mediaType === 'video' ? normalizeVideoPreviewProbe(result) : undefined;
      return {
        metadata: normalizeFfprobeOutput(result),
        ...(videoProbe ? { videoProbe } : {}),
      };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

/** Filesystem storage adapter using the same `assets/<id>/v1` key convention as the API. */
export class WorkerFileBlobStore implements ResultBlobStore {
  private readonly root: string;

  constructor(rootDirectory: string) {
    if (!rootDirectory.trim()) throw new Error('asset storage root is required');
    this.root = resolve(rootDirectory);
  }

  async put(key: string, content: Buffer): Promise<void> {
    const target = this.pathFor(key);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  /** 直接复制本地临时文件，避免大视频落入 Node 内存。 */
  async putFile(
    key: string,
    filePath: string,
    _sizeBytes?: number,
    _contentType?: string,
  ): Promise<void> {
    const target = this.pathFor(key);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(filePath, target);
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }

  private pathFor(key: string): string {
    if (!key || isAbsolute(key)) throw new Error('blob key must be a relative path');
    const target = resolve(this.root, key);
    const fromRoot = relative(this.root, target);
    if (!fromRoot || fromRoot.startsWith(`..${sep}`) || fromRoot === '..') {
      throw new Error('blob key escapes the storage root');
    }
    return target;
  }
}

/** S3-compatible storage adapter. */
export class WorkerS3BlobStore implements ResultBlobStore {
  private readonly client: S3Client;
  /** 单次 S3 请求（含 SDK 重试）的毫秒上限；大视频上传需要独立于 Provider 请求的预算。 */
  private readonly timeoutMs: number;
  private readonly deleteTimeoutMs: number;
  private readonly mirrorUpload: boolean;

  constructor(
    private readonly bucket: string,
    options: {
      endpoint?: string;
      region?: string;
      accessKeyId?: string;
      secretAccessKey?: string;
      forcePathStyle?: boolean;
      requestChecksumCalculation?: 'WHEN_REQUIRED';
      mirrorUpload?: boolean;
      timeoutMs?: number;
      deleteTimeoutMs?: number;
    } = {},
  ) {
    if (!bucket.trim()) throw new Error('S3 bucket is required');
    this.mirrorUpload = Boolean(options.mirrorUpload);
    this.timeoutMs = positiveLimit(options.timeoutMs ?? DEFAULT_S3_TIMEOUT_MS, 'S3 timeout');
    this.deleteTimeoutMs = positiveLimit(
      options.deleteTimeoutMs ?? options.timeoutMs ?? DEFAULT_S3_DELETE_TIMEOUT_MS,
      'S3 delete timeout',
    );
    this.client = new S3Client({
      region: options.region ?? 'us-east-1',
      ...(options.mirrorUpload
        ? { requestChecksumCalculation: 'WHEN_REQUIRED' as const, maxAttempts: 1 }
        : { requestChecksumCalculation: options.requestChecksumCalculation }),
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.forcePathStyle === undefined ? {} : { forcePathStyle: options.forcePathStyle }),
      ...(options.accessKeyId && options.secretAccessKey
        ? {
            credentials: {
              accessKeyId: options.accessKeyId,
              secretAccessKey: options.secretAccessKey,
            },
          }
        : {}),
    });
  }

  async put(key: string, content: Buffer, contentType?: string): Promise<void> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: content,
          ...(contentType ? { ContentType: contentType } : {}),
        }),
        { abortSignal: signal },
      );
    } catch (error) {
      if (signal.aborted) throw storageTimeoutError('上传', this.timeoutMs);
      if (error instanceof Error && error.name === 'AbortError') throw storageAbortError('上传');
      if (isStorageTransportError(error)) throw storageTransportError('上传', error);
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    const signal = AbortSignal.timeout(this.deleteTimeoutMs);
    try {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
        abortSignal: signal,
      });
    } catch (error) {
      if (signal.aborted) throw storageTimeoutError('删除', this.deleteTimeoutMs);
      if (error instanceof Error && error.name === 'AbortError') throw storageAbortError('删除');
      if (isStorageTransportError(error)) throw storageTransportError('删除', error);
      throw error;
    }
  }

  /** 以文件流上传大体积结果，避免整段视频进入内存。 */
  async putFile(
    key: string,
    filePath: string,
    sizeBytes: number,
    contentType?: string,
  ): Promise<void> {
    const deadline =
      this.mirrorUpload && contentType?.startsWith('video/')
        ? mirrorVideoUploadDeadline(this.timeoutMs, sizeBytes)
        : undefined;
    const signal = deadline?.signal ?? AbortSignal.timeout(this.timeoutMs);
    const maxAttempts = this.mirrorUpload ? 2 : 1;
    try {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        // 每次尝试重新打开文件，避免 SDK 复用已消耗的流。
        const file = createReadStream(filePath);
        const monitoredBody = deadline?.monitor(file);
        try {
          await this.client.send(
            new PutObjectCommand({
              Bucket: this.bucket,
              Key: key,
              Body: monitoredBody?.stream ?? file,
              ContentLength: sizeBytes,
              ...(contentType ? { ContentType: contentType } : {}),
            }),
            { abortSignal: signal },
          );
          return;
        } catch (error) {
          if (signal.aborted) {
            if (deadline) throw signal.reason;
            throw storageTimeoutError('上传', this.timeoutMs);
          }
          if (error instanceof Error && error.name === 'AbortError')
            throw storageAbortError('上传');
          if (isStorageTransportError(error)) {
            if (attempt + 1 < maxAttempts) continue;
            throw storageTransportError('上传', error);
          }
          throw error;
        } finally {
          if (monitoredBody) await monitoredBody.close();
        }
      }
    } finally {
      deadline?.clear();
    }
  }
}

function mirrorVideoUploadDeadline(baseTimeoutMs: number, sizeBytes: number) {
  const transferBudgetMs = Math.ceil((sizeBytes / MIRROR_VIDEO_UPLOAD_BYTES_PER_SECOND) * 1000);
  const totalTimeoutMs = Math.max(
    baseTimeoutMs,
    Math.min(MAX_MIRROR_VIDEO_UPLOAD_TIMEOUT_MS, baseTimeoutMs + transferBudgetMs),
  );
  const controller = new AbortController();
  const totalTimer = setTimeout(
    () => controller.abort(storageTimeoutError('上传', totalTimeoutMs)),
    totalTimeoutMs,
  ).unref();
  const idleTimer = setTimeout(
    () => controller.abort(storageTimeoutError('上传无进展', baseTimeoutMs)),
    baseTimeoutMs,
  ).unref();
  return {
    signal: controller.signal,
    monitor(file: ReturnType<typeof createReadStream>) {
      // 受请求体背压约束，只在文件流推进时续空闲时钟。等待服务端响应也计入空闲时间。
      const stream = new Transform({
        transform(chunk, _encoding, callback) {
          idleTimer.refresh();
          callback(null, chunk);
        },
      });
      const closed = new Promise<void>((resolve) => file.once('close', resolve));
      let closing = false;
      pipeline(file, stream, (error) => {
        if (error && !closing) controller.abort(error);
      });
      return {
        stream,
        async close() {
          closing = true;
          stream.destroy();
          file.destroy();
          await closed;
        },
      };
    },
    clear() {
      clearTimeout(totalTimer);
      clearTimeout(idleTimer);
    },
  };
}

function storageTimeoutError(action: string, timeoutMs: number): Error {
  const error = new Error(`对象存储${action}超时（${timeoutMs} 毫秒）`);
  error.name = 'ResultStorageTimeoutError';
  return error;
}

function storageAbortError(action: string): Error {
  const error = new Error(`对象存储${action}请求被中断`);
  error.name = 'ResultStorageAbortError';
  return error;
}

/** 对象存储传输层错误码：连接被重置、超时、管道断开、目标不可达等。 */
const STORAGE_TRANSPORT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

/** 传输中断统一包装：保留底层 message 与 code，并把名称标记为存储层错误。 */
function storageTransportError(action: string, error: unknown): Error {
  const detail = describeTransportDetail(error) ?? '传输中断';
  const wrapped = new Error(`对象存储${action}连接中断（${detail}）`);
  wrapped.name = 'ResultStorageTransportError';
  return wrapped;
}

/** 只有连接级异常才算传输中断；HTTP 状态码等业务错误保持原样。 */
function isStorageTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = transportErrorCode(error);
  if (code && STORAGE_TRANSPORT_ERROR_CODES.has(code)) return true;
  if (error.message === 'aborted') return true;
  return /socket hang up/i.test(error.message);
}

/** 递归读取错误及其 cause 上的 code（AWS SDK 常把底层网络错误包在 cause 里）。 */
function transportErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const record = current as Record<string, unknown>;
    const code = record.code;
    if (typeof code === 'string' && code.trim()) return code.trim();
    if (typeof code === 'number') return String(code);
    current = record.cause;
  }
  return undefined;
}

/** 提取脱敏后的传输诊断细节：message（无则“传输中断”）+ 可选 code。 */
function describeTransportDetail(error: unknown): string | undefined {
  const message = error instanceof Error && error.message.trim() ? error.message.trim() : '';
  const code = transportErrorCode(error);
  if (!message && !code) return undefined;
  const safeMessage = message ? sanitizeArchiveDetail(message) : '传输中断';
  return code ? `${safeMessage}，code ${code}` : safeMessage;
}

const ARCHIVE_SECRET_URL_PATTERN = /(?:https?:|data:|blob:)[^\s"'<>]+/gi;
const ARCHIVE_INLINE_CONTENT_PATTERN = /[A-Za-z0-9+/_=-]{128,}/g;

/** 隐藏错误文本里的地址与内联内容，并限制长度。 */
function sanitizeArchiveDetail(value: string, limit = 200): string {
  return value
    .replace(ARCHIVE_SECRET_URL_PATTERN, '[资源内容已隐藏]')
    .replace(ARCHIVE_INLINE_CONTENT_PATTERN, '[资源内容已隐藏]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

export type PrismaResultAssetArchiverOptions = {
  blobStore: ResultBlobStore;
  resultMediaCache?: ResultMediaCache;
  /** 香港私有副本存储，沿用既有视频配置。 */
  videoMirror?: ResultBlobStore;
  mediaMirror?: ResultBlobStore;
  keyPrefix?: string;
  /** 新归档按媒体类型使用子目录，已有版本继续使用其持久化键。 */
  mediaKeyLayout?: boolean;
  contentUrl?: (assetId: string) => string;
  fetchImpl?: typeof fetch;
  /** 可选归档大小上限（字节）；未配置表示不限制，容量由磁盘/对象存储决定。 */
  maxBytes?: number;
  /** 视频下载的临时目录根路径，必须已存在。缺省使用系统临时目录。 */
  archiveDirectory?: string;
  /**
   * 下载空闲超时（毫秒）：连续这么久没有任何进展才中止，不限制总下载时长。
   * 与 Provider 请求超时会话分属两套语义，生产由 RESULT_ASSET_DOWNLOAD_TIMEOUT_MS 配置。
   */
  fetchTimeoutMs?: number;
  /** 仅本地开发/测试允许明文 HTTP；关闭时图片和视频可尝试默认端口的 HTTPS 候选。 */
  allowHttp?: boolean;
  /** Resolve provider hostnames and reject private/link-local answers. */
  strictDns?: boolean;
  /** Injectable DNS resolver for deterministic security tests. */
  lookupHost?: PublicHostLookup;
  /** Optional ffprobe-compatible extractor for generated media metadata. */
  metadataExtractor?: ResultMediaMetadataExtractor;
  /** 可选预览生成器；生产可通过 FFMPEG_ENABLED/FFMPEG_PATH 启用。 */
  derivativeGenerator?: ResultMediaDerivativeGenerator;
  /** 可选固定版本视频预览；失败不影响原视频或已有 poster。 */
  videoPreviewGenerator?: VideoPreviewGenerator;
  /** 可选末帧提取器；测试可注入，生产走 FFmpeg。 */
  finalFrameExtractor?: FinalFrameExtractor;
  /** 末帧提取使用的 FFmpeg 可执行文件。 */
  ffmpegBinary?: string;
  /** 受信任的同机/内网 New API origin 映射，仅改写严格匹配的对外地址。 */
  trustedInternalOrigins?: TrustedNewApiInternalOrigin;
  /** 主存储归档后即可返回结果，后台补齐视频预览和媒体副本。 */
  backgroundVideoPostProcess?: boolean;
};

/**
 * 已通过 URL、DNS 和传输校验的视频下载响应表明地址不可用，供 Worker 只读刷新已有任务。
 * 固定消息不包含 URL、签名或响应正文；安全校验、传输、大小及存储错误不使用此类型。
 */
export class ResultUrlUnavailableError extends Error {
  /** 实际下载 Response 的 HTTP 状态码，仅在 401、403、404、410 时由归档器抛出。 */
  readonly status: number;

  /** @param status 已校验的视频下载 Response 状态码，不接受地址或上游错误文本。 */
  constructor(status: number) {
    super('上游视频结果地址已失效或不可访问');
    this.name = 'ResultUrlUnavailableError';
    this.status = status;
  }
}

/**
 * Persists a provider output as an Asset and its first AssetVersion.
 *
 * The provider output is intentionally not written to the run/provider-job
 * payload. Only the resulting asset reference is returned to the worker.
 */
export class PrismaResultAssetArchiver {
  private readonly blobStore: ResultBlobStore;
  private readonly resultMediaCache?: ResultMediaCache;
  private readonly videoMirror?: ResultBlobStore;
  private readonly mediaMirror?: ResultBlobStore;
  private readonly keyPrefix: string;
  private readonly mediaKeyLayout: boolean;
  private readonly contentUrl: (assetId: string) => string;
  private readonly fetchImpl: typeof fetch;
  private readonly trustedInternalFetchImpl: typeof fetch;
  private readonly trustedInternalOrigins?: TrustedNewApiInternalOrigin;
  private readonly backgroundVideoPostProcess: boolean;
  private readonly backgroundTasks = new Set<Promise<void>>();
  private readonly maxBytes?: number;
  private readonly archiveDirectory: string;
  private readonly fetchTimeoutMs: number;
  private readonly allowHttp: boolean;
  private readonly strictDns: boolean;
  private readonly lookupHost: PublicHostLookup;
  private readonly metadataExtractor?: ResultMediaMetadataExtractor;
  /** 预览是辅助归档，失败会记录状态并保留原始结果。 */
  private readonly derivativeGenerator?: ResultMediaDerivativeGenerator;
  private readonly videoPreviewGenerator?: VideoPreviewGenerator;
  private readonly finalFrameExtractor?: FinalFrameExtractor;
  private readonly ffmpegBinary?: string;

  constructor(
    private readonly prisma: PrismaClient,
    options: PrismaResultAssetArchiverOptions,
  ) {
    this.blobStore = options.blobStore;
    this.resultMediaCache = options.resultMediaCache;
    this.videoMirror = options.videoMirror;
    this.mediaMirror = options.mediaMirror;
    this.keyPrefix = trimPrefix(options.keyPrefix ?? 'assets');
    this.mediaKeyLayout = options.mediaKeyLayout ?? false;
    this.contentUrl =
      options.contentUrl ?? ((assetId) => `/v1/assets/${assetId}/versions/1/content`);
    this.maxBytes =
      options.maxBytes === undefined
        ? undefined
        : positiveLimit(options.maxBytes, 'max asset size');
    const archiveDirectory = options.archiveDirectory?.trim();
    if (archiveDirectory !== undefined && !isAbsolute(archiveDirectory)) {
      throw new TypeError('RESULT_ASSET_ARCHIVE_DIR must be an absolute directory');
    }
    this.archiveDirectory = archiveDirectory ?? tmpdir();
    this.fetchTimeoutMs = positiveLimit(
      options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
      'asset fetch timeout',
    );
    this.allowHttp = options.allowHttp ?? process.env.NODE_ENV !== 'production';
    this.strictDns = options.strictDns ?? process.env.NODE_ENV === 'production';
    this.lookupHost =
      options.lookupHost ?? ((hostname, lookupOptions) => dnsLookup(hostname, lookupOptions));
    this.trustedInternalOrigins = options.trustedInternalOrigins;
    this.backgroundVideoPostProcess = Boolean(options.backgroundVideoPostProcess);
    this.trustedInternalFetchImpl = options.fetchImpl ?? fetch;
    this.fetchImpl =
      options.fetchImpl ??
      (this.strictDns
        ? (url, init) =>
            fetchWithPublicDns(
              new URL(String(url)),
              init?.signal ?? undefined,
              this.lookupHost,
              requestHeaders(init?.headers),
            )
        : fetch);
    this.metadataExtractor = options.metadataExtractor;
    this.derivativeGenerator = options.derivativeGenerator;
    this.videoPreviewGenerator = options.videoPreviewGenerator;
    this.finalFrameExtractor = options.finalFrameExtractor;
    this.ffmpegBinary = options.ffmpegBinary;
  }

  /** 等待正在进行的预览及副本任务完成（供优雅停机与测试使用）。 */
  async waitForBackgroundTasks(): Promise<void> {
    while (this.backgroundTasks.size > 0) {
      await Promise.allSettled([...this.backgroundTasks]);
    }
  }

  private trackBackgroundTask(task: Promise<void>): void {
    const pending = task
      .catch(() => undefined)
      .finally(() => {
        this.backgroundTasks.delete(pending);
      });
    this.backgroundTasks.add(pending);
  }

  async archive(input: ResultArchiveRequest): Promise<ArchiveResult> {
    throwIfCancelled(input.signal);
    let archiveInput = input.archiveInput;
    if (!archiveInput) return undefined;
    if (!UUID_PATTERN.test(input.snapshot.projectId)) {
      throw new Error('cannot archive a result without a PostgreSQL project UUID');
    }
    if (input.userId && !UUID_PATTERN.test(input.userId)) {
      throw new Error('cannot archive a result with an invalid user UUID');
    }

    // 没有内存内容时先从 URL 取回：视频流式落盘避免占满内存，其它媒体维持有界读取。
    const buffered =
      archiveInput.content || archiveInput.mediaType === 'video'
        ? undefined
        : await this.download(
            archiveInput.contentUrl,
            archiveInput.mediaType,
            archiveInput.contentHeaders,
            input.signal,
          );
    const downloaded =
      archiveInput.content || buffered
        ? undefined
        : await this.downloadToFile(
            archiveInput.contentUrl,
            archiveInput.mediaType,
            archiveInput.contentHeaders,
            input.signal,
            input.videoPreview && { runId: input.runId, ...input.videoPreview },
          );
    let tempDirectoryRetained = false;
    try {
      return await this.archiveResolved(
        input,
        archiveInput,
        {
          content: archiveInput.content ?? buffered?.content,
          mimeType: buffered?.mimeType ?? downloaded?.mimeType,
          downloaded,
        },
        () => {
          tempDirectoryRetained = true;
        },
      );
    } finally {
      if (downloaded && !tempDirectoryRetained) {
        await rm(downloaded.directory, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /** 归档已解析内容：内存 Buffer 或已流式下载到本地文件的大结果。 */
  private async archiveResolved(
    input: ResultArchiveRequest,
    initialArchiveInput: ResultAssetArchiveInput,
    source: ResolvedResultSource,
    retainDownloadedDirectory?: () => void,
  ): Promise<ArchiveResult> {
    let archiveInput = initialArchiveInput;
    const content = source.content;
    const filePath = source.downloaded?.filePath;
    if (source.mimeType) archiveInput = { ...archiveInput, mimeType: source.mimeType };
    throwIfCancelled(input.signal);
    const sizeBytes = content ? content.byteLength : (source.downloaded?.sizeBytes ?? 0);
    if (sizeBytes === 0) {
      throw new Error('provider returned an empty result payload');
    }
    this.assertWithinLimit(sizeBytes);
    const digest = content ? sha256Hex(content) : source.downloaded!.sha256;

    const probeInput: ResultMediaProbeInput = {
      ...(content ? { content } : {}),
      ...(filePath ? { filePath } : {}),
      mimeType: archiveInput.mimeType,
      mediaType: archiveInput.mediaType,
    };
    let extractedMetadata: Record<string, unknown> | undefined;
    let videoPreviewProbe: TrustedVideoPreviewProbe | undefined;
    if (
      archiveInput.mediaType === 'video' &&
      this.videoPreviewGenerator &&
      this.metadataExtractor?.extractWithVideoPreviewProbe
    ) {
      try {
        const extracted = await this.metadataExtractor.extractWithVideoPreviewProbe(probeInput);
        extractedMetadata = extracted.metadata;
        videoPreviewProbe = extracted.videoProbe;
      } catch {
        // ffprobe enrichment and this optional preview must not fail video archiving.
      }
    } else {
      extractedMetadata = await this.tryExtractMetadata(probeInput);
    }
    throwIfCancelled(input.signal);
    const enrichedArchiveInput: ResultAssetArchiveInput = extractedMetadata
      ? {
          ...archiveInput,
          metadata: { ...(archiveInput.metadata ?? {}), ...extractedMetadata },
        }
      : archiveInput;

    const assetId = deterministicResultAssetId(archiveIdentity(input));
    const keySuffix = `${assetId}/v1-${digest}`;
    const legacyKey = `${this.keyPrefix}/${keySuffix}`;
    const mediaKey = `${this.mediaPrefix(archiveInput.mediaType)}/${keySuffix}`;
    const contentKey = this.mediaKeyLayout ? mediaKey : legacyKey;
    const expectedArchive = {
      assetId,
      projectId: input.snapshot.projectId,
      mediaType: enrichedArchiveInput.mediaType,
      mimeType: enrichedArchiveInput.mimeType,
      sizeBytes,
      sha256: digest,
      contentKeys: [legacyKey, mediaKey],
      contentUrl: this.contentUrl(assetId),
    };
    const metadata = buildResultMetadata(input, enrichedArchiveInput);
    delete metadata.imageMirror;
    delete metadata.videoMirror;
    delete metadata.mediaMirror;
    if (isJsonObject(metadata.derivatives)) {
      const safeDerivatives = { ...metadata.derivatives };
      delete safeDerivatives.preview;
      if (Object.keys(safeDerivatives).length > 0) metadata.derivatives = safeDerivatives;
      else delete metadata.derivatives;
    } else {
      delete metadata.derivatives;
    }
    const existing = await this.findExistingArchive(assetId);
    if (existing) {
      const archived = assertExistingArchiveMatches(existing, expectedArchive);
      return await this.withFinalFrame(
        input,
        archived,
        { content, filePath },
        enrichedArchiveInput.mimeType,
        existing.contentKey,
      );
    }
    throwIfCancelled(input.signal);
    const storedKeys = [contentKey];
    const mirror = this.resolveMirror(
      archiveInput.mediaType,
      archiveInput.mimeType,
      assetId,
      digest,
      contentKey,
    );
    let mirrorWritten = false;
    const cleanupUncommitted = async (committed?: ExistingResultArchive) => {
      // 杭州副本的键从资产 ID 和摘要计算，两种主存储布局可在滚动更新时共享同一个副本。
      const sharedMirror = mirror?.field === 'mediaMirror' && committed?.sha256 === digest;
      if (mirror && mirrorWritten && !sharedMirror)
        await mirror.store.delete(mirror.key).catch(() => undefined);
      for (const key of storedKeys) await this.blobStore.delete(key).catch(() => undefined);
    };
    const pendingVideoPreview =
      videoPreviewProbe && this.videoPreviewGenerator
        ? this.generateVideoPreview({ ...probeInput, sizeBytes, probe: videoPreviewProbe })
        : undefined;
    const shouldDeferPostProcess =
      this.backgroundVideoPostProcess &&
      (pendingVideoPreview !== undefined || mirror !== undefined);
    const cachedDerivatives: CachedDerivative[] | undefined = this.resultMediaCache
      ? []
      : undefined;
    try {
      // 主文件上传与预览编码、封面/缩略图生成并行，复用同一份已验证的源文件。
      const writeTasks: Array<Promise<unknown>> = [
        this.putArchiveContent(
          contentKey,
          { content, filePath },
          sizeBytes,
          enrichedArchiveInput.mimeType,
        ),
      ];
      if (this.derivativeGenerator && archiveInput.mediaType !== 'text') {
        writeTasks.push(
          this.storeDerivatives(
            {
              ...(content ? { content } : {}),
              ...(filePath ? { filePath } : {}),
              mimeType: archiveInput.mimeType,
              mediaType: archiveInput.mediaType,
            },
            contentKey,
            assetId,
            storedKeys,
            cachedDerivatives,
          ),
        );
      }
      const writeResults = await Promise.allSettled(writeTasks);
      const putResult = writeResults[0]!;
      if (putResult.status === 'rejected') throw putResult.reason;
      if (writeResults.length > 1) {
        const derivativeResult = writeResults[1]!;
        if (derivativeResult.status === 'rejected') throw derivativeResult.reason;
        Object.assign(metadata, derivativeResult.value as Record<string, unknown>);
      }
      throwIfCancelled(input.signal);
      if (!shouldDeferPostProcess) {
        if (pendingVideoPreview) {
          const generated = await pendingVideoPreview;
          throwIfCancelled(input.signal);
          const preview = await this.storeVideoPreview(
            generated,
            contentKey,
            storedKeys,
            cachedDerivatives,
          );
          if (preview) {
            metadata.derivatives = {
              ...(isJsonObject(metadata.derivatives) ? metadata.derivatives : {}),
              preview,
            };
          }
        }
        throwIfCancelled(input.signal);
        // 副本复用归档已有的临时文件或内存。副本不可用时保留主归档结果。
        if (mirror) {
          mirrorWritten = await storeResultMirror(
            mirror,
            { content, filePath },
            sizeBytes,
            enrichedArchiveInput.mimeType,
          );
          if (mirrorWritten) metadata[mirror.field] = mirror.marker;
        }
      }
      throwIfCancelled(input.signal);
      await this.prisma.$transaction(async (transaction) => {
        throwIfCancelled(input.signal);
        const generatedAt = new Date();
        // 管理员生成的资源不过期，其他生成资源保留 21 天后进入自动清理。
        const userDelegate = (
          transaction as unknown as {
            user?: {
              findUnique?: (args: {
                where: { id: string };
                select: { role: true };
              }) => Promise<{ role?: string } | null>;
            };
          }
        ).user;
        const owner =
          input.userId && userDelegate?.findUnique
            ? await userDelegate.findUnique({
                where: { id: input.userId },
                select: { role: true },
              })
            : null;
        const ownerIsAdmin = owner?.role === 'ADMIN';
        Object.assign(metadata, {
          generated: true,
          generatedAt: generatedAt.toISOString(),
          ...(ownerIsAdmin
            ? {}
            : {
                expiresAt: new Date(
                  generatedAt.getTime() + GENERATED_ASSET_RETENTION_MS,
                ).toISOString(),
                retentionHours: GENERATED_ASSET_RETENTION_HOURS,
              }),
        });
        await transaction.asset.create({
          data: {
            id: assetId,
            projectId: input.snapshot.projectId,
            ...(input.userId ? { ownerId: input.userId } : {}),
            name: resultAssetName(
              input.snapshot,
              enrichedArchiveInput.mediaType,
              enrichedArchiveInput.mimeType,
            ),
            mediaType: enrichedArchiveInput.mediaType.toUpperCase() as
              'TEXT' | 'IMAGE' | 'AUDIO' | 'VIDEO',
            mimeType: enrichedArchiveInput.mimeType,
            sizeBytes: BigInt(sizeBytes),
            sha256: digest,
            contentKey,
            metadata: metadata as Prisma.InputJsonValue,
          },
        });
        throwIfCancelled(input.signal);
        await transaction.assetVersion.create({
          data: {
            assetId,
            version: 1,
            sizeBytes: BigInt(sizeBytes),
            sha256: digest,
            contentKey,
            metadata: metadata as Prisma.InputJsonValue,
          },
        });
      });
    } catch (error) {
      // 失败时不写入轻量预览，等待编码释放正在读取的临时源文件。
      await pendingVideoPreview;
      let raced: ExistingResultArchive | undefined;
      let reconciled = false;
      try {
        raced = await this.findExistingArchive(assetId);
        reconciled = true;
      } catch {
        // Preserve the original transaction error when reconciliation itself
        // is unavailable.
      }
      if (raced) {
        if (raced.contentKey !== contentKey) await cleanupUncommitted(raced);
        return assertExistingArchiveMatches(raced, expectedArchive);
      }
      if (reconciled) {
        await cleanupUncommitted();
      }
      throw error;
    }

    const finalArchived = await this.withFinalFrame(
      input,
      {
        assetId,
        version: 1,
        contentUrl: this.contentUrl(assetId),
        mimeType: enrichedArchiveInput.mimeType,
        sizeBytes,
        sha256: digest,
        metadata,
      },
      { content, filePath },
      enrichedArchiveInput.mimeType,
      contentKey,
    );
    const mediaCache = this.resultMediaCache;
    const cacheableMedia = archiveInput.mediaType === 'video' || archiveInput.mediaType === 'image';
    let cacheCopy: Promise<void> | undefined;
    if (mediaCache && cacheableMedia) {
      this.cacheDerivatives(cachedDerivatives);
      const candidate = source.downloaded?.cdnCandidate;
      if (candidate)
        this.trackBackgroundTask(mediaCache.writeCdnTicket(assetId, digest, candidate));
      if (content) cacheCopy = mediaCache.writeMedia({ key: contentKey, content });
      else if (filePath)
        cacheCopy = mediaCache.writeMedia({ key: contentKey, filePath, sizeBytes });
    }
    if (shouldDeferPostProcess) {
      if (source.downloaded?.directory) retainDownloadedDirectory?.();
      this.scheduleBackgroundMediaPostProcess({
        assetId,
        contentKey,
        content,
        filePath,
        tempDirectory: source.downloaded?.directory,
        mimeType: enrichedArchiveInput.mimeType,
        sizeBytes,
        pendingVideoPreview,
        mirror,
        cacheCopy,
      });
    } else if (cacheCopy) {
      const directory = source.downloaded?.directory;
      if (directory) {
        retainDownloadedDirectory?.();
        cacheCopy = cacheCopy.finally(() => rm(directory, { recursive: true, force: true }));
      }
      this.trackBackgroundTask(cacheCopy);
    }
    return finalArchived;
  }

  private cacheDerivatives(derivatives: CachedDerivative[] | undefined): void {
    if (!this.resultMediaCache || !derivatives) return;
    for (const derivative of derivatives) {
      this.trackBackgroundTask(this.resultMediaCache.writeMedia(derivative));
    }
  }

  private mediaPrefix(mediaType: MediaType): string {
    return `${this.keyPrefix}/${mediaType === 'image' ? 'picture' : mediaType}`;
  }

  private resolveMirror(
    mediaType: MediaType,
    mimeType: string,
    assetId: string,
    digest: string,
    contentKey: string,
  ): ResultMirrorTarget | undefined {
    if (this.mediaMirror && (mediaType === 'image' || mediaType === 'video')) {
      return {
        store: this.mediaMirror,
        key: `${CN_MIRROR_PREFIX}${assetId}/v1-${digest}`,
        field: 'mediaMirror',
        marker: 'cn-hangzhou-v1',
      };
    }
    if (this.videoMirror && mediaType === 'video') {
      return { store: this.videoMirror, key: contentKey, field: 'videoMirror', marker: 'hk-v1' };
    }
    if (this.videoMirror && mediaType === 'image' && HK_MIRROR_IMAGE_MIME_TYPES.has(mimeType)) {
      return { store: this.videoMirror, key: contentKey, field: 'imageMirror', marker: 'hk-v1' };
    }
    return undefined;
  }

  /**
   * 后台并行补齐视频预览与媒体副本，完成后合并写回 asset 与 assetVersion metadata。
   * 接管 downloaded 临时目录并在 finally 中清理，让主归档可以先返回。
   */
  private scheduleBackgroundMediaPostProcess(task: {
    assetId: string;
    contentKey: string;
    content?: Buffer;
    filePath?: string;
    tempDirectory?: string;
    mimeType: string;
    sizeBytes: number;
    pendingVideoPreview?: Promise<GeneratedVideoPreview | undefined>;
    mirror?: ResultMirrorTarget;
    cacheCopy?: Promise<void>;
  }): void {
    const run = async (): Promise<void> => {
      const previewStoredKeys: string[] = [];
      const cachedDerivatives: CachedDerivative[] | undefined = this.resultMediaCache
        ? []
        : undefined;
      let preview: { mimeType: string; sizeBytes: number; sha256: string } | undefined;
      let mirrorWritten = false;
      try {
        const jobs: Array<Promise<void>> = [];
        if (task.pendingVideoPreview) {
          jobs.push(
            task.pendingVideoPreview.then(async (generated) => {
              preview = await this.storeVideoPreview(
                generated,
                task.contentKey,
                previewStoredKeys,
                cachedDerivatives,
              );
            }),
          );
        }
        const mirror = task.mirror;
        if (mirror) {
          jobs.push(
            storeResultMirror(mirror, task, task.sizeBytes, task.mimeType).then((written) => {
              mirrorWritten = written;
            }),
          );
        }
        await Promise.allSettled(jobs);
        if (!preview && !mirrorWritten) return;

        let shouldCleanup = false;
        try {
          await this.prisma.$transaction(async (transaction) => {
            const assetDelegate = transaction.asset as unknown as {
              findUnique?: (args: {
                where: { id: string };
                select: { metadata: true; archivedAt: true };
              }) => Promise<{ metadata: unknown; archivedAt: Date | null } | null>;
              update?: (args: {
                where: { id: string };
                data: { metadata: Prisma.InputJsonValue };
              }) => Promise<unknown>;
            };
            const versionDelegate = transaction.assetVersion as unknown as {
              updateMany?: (args: {
                where: { assetId: string; version: number };
                data: { metadata: Prisma.InputJsonValue };
              }) => Promise<unknown>;
            };
            const current = await assetDelegate.findUnique?.({
              where: { id: task.assetId },
              select: { metadata: true, archivedAt: true },
            });
            if (!current || current.archivedAt) {
              shouldCleanup = true;
              return;
            }
            const merged: Record<string, unknown> = isJsonObject(current.metadata)
              ? { ...current.metadata }
              : {};
            if (preview) {
              merged.derivatives = {
                ...(isJsonObject(merged.derivatives) ? merged.derivatives : {}),
                preview,
              };
            }
            if (mirror && mirrorWritten) {
              merged[mirror.field] = mirror.marker;
            }
            const data = { metadata: merged as Prisma.InputJsonValue };
            if (
              mirrorWritten &&
              (mirror?.field === 'mediaMirror' || mirror?.field === 'imageMirror')
            ) {
              const updated = await transaction.asset.updateMany({
                where: { id: task.assetId, archivedAt: null },
                data,
              });
              if (updated.count === 0) {
                shouldCleanup = true;
                return;
              }
            } else {
              await assetDelegate.update?.({ where: { id: task.assetId }, data });
            }
            await versionDelegate.updateMany?.({
              where: { assetId: task.assetId, version: 1 },
              data,
            });
          });
        } catch (error) {
          shouldCleanup = true;
          const detail = sanitizeArchiveDetail(
            sanitizeExceptionForObservability(error).message ?? 'unknown',
          );
          console.warn(`[archive] 后台视频元数据写回失败: ${detail}`);
        }
        if (shouldCleanup) {
          for (const key of previewStoredKeys) {
            await this.blobStore.delete(key).catch(() => undefined);
          }
          if (mirror && mirrorWritten) await mirror.store.delete(mirror.key).catch(() => undefined);
        } else {
          this.cacheDerivatives(cachedDerivatives);
        }
      } finally {
        await task.cacheCopy?.catch(() => undefined);
        if (task.tempDirectory) {
          await rm(task.tempDirectory, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    };
    this.trackBackgroundTask(run());
  }

  private assertWithinLimit(sizeBytes: number): void {
    if (this.maxBytes !== undefined && sizeBytes > this.maxBytes) {
      throw new Error(`provider result exceeds the ${this.maxBytes}-byte limit`);
    }
  }

  private async putArchiveContent(
    contentKey: string,
    source: { content?: Buffer; filePath?: string },
    sizeBytes: number,
    contentType: string,
  ): Promise<void> {
    if (source.filePath && this.blobStore.putFile) {
      await this.blobStore.putFile(contentKey, source.filePath, sizeBytes, contentType);
      return;
    }
    const buffer =
      source.content ?? (source.filePath ? await readFile(source.filePath) : undefined);
    if (!buffer) throw new Error('provider returned an empty result payload');
    await this.blobStore.put(contentKey, buffer, contentType);
  }

  /**
   * 视频归档后附加末帧派生。失败只写入 finalFrame 状态，不改变归档结果。
   */
  private async withFinalFrame(
    input: {
      runId: string;
      userId?: string;
      snapshot: RunSnapshot;
    },
    archived: RunResultAsset,
    source: { content?: Buffer; filePath?: string },
    videoMimeType: string,
    contentKey: string,
  ): Promise<RunResultAsset & { finalFrame?: RunResultFinalFrame }> {
    if (
      input.snapshot.nodes.find((node) => node.id === input.snapshot.targetNodeId)?.data
        .mediaType !== 'video'
    ) {
      return archived;
    }
    const finalFrame = await applyVideoFinalFrame({
      runId: input.runId,
      userId: input.userId,
      snapshot: input.snapshot,
      archived,
      ...(source.content ? { content: source.content } : {}),
      ...(source.filePath ? { filePath: source.filePath } : {}),
      videoMimeType,
      contentKey,
      keyPrefix: this.mediaKeyLayout ? this.mediaPrefix('image') : this.keyPrefix,
      prisma: this.prisma,
      blobStore: this.blobStore,
      extractor: this.finalFrameExtractor,
      ffmpegBinary: this.ffmpegBinary,
      timeoutMs: 30_000,
      ...(this.maxBytes !== undefined ? { maxBytes: this.maxBytes } : {}),
    });
    return { ...archived, finalFrame };
  }

  /** 写入与 API 一致的派生描述；任一预览失败只记录固定状态，不泄露工具或存储诊断。 */
  private async storeDerivatives(
    input: ResultMediaProbeInput,
    contentKey: string,
    assetId: string,
    storedKeys: string[],
    cachedDerivatives?: CachedDerivative[],
  ): Promise<Record<string, unknown>> {
    try {
      const derivatives = await this.derivativeGenerator!.generate(input);
      if (derivatives.length !== 1) throw new Error('one derivative expected');
      const descriptor: Record<string, unknown> = {};
      for (const derivative of derivatives) {
        const expected =
          input.mediaType === 'image'
            ? 'thumbnail'
            : input.mediaType === 'audio'
              ? 'waveform'
              : 'poster';
        if (
          derivative.kind !== expected ||
          derivative.content.byteLength === 0 ||
          (this.maxBytes !== undefined && derivative.content.byteLength > this.maxBytes) ||
          derivative.mimeType !== (expected === 'waveform' ? 'image/png' : 'image/jpeg')
        ) {
          throw new Error('invalid derivative');
        }
        const key = `${contentKey}.derivatives/${derivative.kind}`;
        storedKeys.push(key);
        await this.blobStore.put(key, derivative.content, derivative.mimeType);
        if (derivative.kind !== 'waveform')
          cachedDerivatives?.push({ key, content: derivative.content });
        descriptor[derivative.kind] = {
          mimeType: derivative.mimeType,
          sizeBytes: derivative.content.byteLength,
          sha256: createHash('sha256').update(derivative.content).digest('hex'),
          contentUrl: `/v1/assets/${assetId}/derivatives/${derivative.kind}`,
        };
      }
      return { derivatives: descriptor, derivativeStatus: 'ready' };
    } catch {
      return { derivativeStatus: 'failed' };
    }
  }

  private async generateVideoPreview(
    input: VideoPreviewInput,
  ): Promise<GeneratedVideoPreview | undefined> {
    try {
      const preview = await this.videoPreviewGenerator!.generate(input);
      if (
        !preview ||
        preview.mimeType !== 'video/mp4' ||
        preview.content.byteLength === 0 ||
        (this.maxBytes !== undefined && preview.content.byteLength > this.maxBytes)
      ) {
        return undefined;
      }
      return preview;
    } catch {
      return undefined;
    }
  }

  /** 只有原件写入成功后才持久化轻量预览。 */
  private async storeVideoPreview(
    preview: GeneratedVideoPreview | undefined,
    contentKey: string,
    storedKeys: string[],
    cachedDerivatives?: CachedDerivative[],
  ): Promise<{ mimeType: string; sizeBytes: number; sha256: string } | undefined> {
    if (!preview) return undefined;
    const key = `${contentKey}.derivatives/preview`;
    try {
      await this.blobStore.put(key, preview.content, 'video/mp4');
    } catch {
      await this.blobStore.delete(key).catch(() => undefined);
      return undefined;
    }
    storedKeys.push(key);
    cachedDerivatives?.push({ key, content: preview.content });
    return {
      mimeType: 'video/mp4',
      sizeBytes: preview.content.byteLength,
      sha256: sha256Hex(preview.content),
    };
  }

  /**
   * 有界读取非视频结果到内存：与视频流式下载共享地址、DNS、MIME 与取消边界。
   * HTTP 图片/视频失败返回脱敏诊断，保留地址失效类型和取消名称。
   */
  private async download(
    url: string | undefined,
    mediaType: MediaType,
    headers: Record<string, string> | undefined,
    cancellationSignal?: AbortSignal,
  ): Promise<{ content: Buffer; mimeType?: string } | undefined> {
    if (!url) return undefined;
    throwIfCancelled(cancellationSignal);
    const rewritten = rewriteTrustedNewApiUrl(url, this.trustedInternalOrigins);
    const trustedInternal = rewritten.trustedInternal;
    const effectiveUrl = rewritten.url;
    const requiresHttpsCandidate =
      !trustedInternal &&
      !this.allowHttp &&
      (mediaType === 'image' || mediaType === 'video') &&
      /^http:\/\//i.test(effectiveUrl);
    const controller = new AbortController();
    const cancelDownload = () => controller.abort(cancellationSignal?.reason);
    cancellationSignal?.addEventListener('abort', cancelDownload, { once: true });
    const watchdog = createIdleWatchdog(this.fetchTimeoutMs, controller);
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const parsed = trustedInternal
        ? new URL(effectiveUrl)
        : validateRemoteUrl(
            requiresHttpsCandidate
              ? createHttpsMediaCandidate(effectiveUrl, mediaType)
              : effectiveUrl,
            this.allowHttp,
          );
      if (!trustedInternal) {
        await waitForDownloadStage(
          assertPublicResolvedHost(parsed.hostname, this.strictDns, this.lookupHost),
          controller.signal,
        );
      }
      watchdog.touch();
      throwIfCancelled(cancellationSignal);
      const activeFetch = trustedInternal ? this.trustedInternalFetchImpl : this.fetchImpl;
      response = await waitForDownloadStage(
        Promise.resolve()
          .then(() =>
            activeFetch(parsed.toString(), {
              signal: controller.signal,
              redirect: 'error',
              ...(headers ? { headers } : {}),
            }),
          )
          .catch(() => {
            throw new Error('provider result download transport failed');
          }),
        controller.signal,
      );
      watchdog.touch();
      if (!response.ok) {
        if (mediaType === 'video' && [401, 403, 404, 410].includes(response.status)) {
          throw new ResultUrlUnavailableError(response.status);
        }
        throw await describeDownloadHttpError(response, controller.signal);
      }
      const receivedMime = response.headers
        .get('content-type')
        ?.split(';', 1)[0]
        ?.trim()
        .toLowerCase();
      const mimeType =
        receivedMime && receivedMime !== 'application/octet-stream' ? receivedMime : undefined;
      if (
        mimeType &&
        !mimeType.startsWith(`${mediaType}/`) &&
        !(mediaType === 'text' && mimeType === 'application/json')
      ) {
        throw new Error('provider result download media type mismatch');
      }
      const contentLength = Number(response.headers.get('content-length') ?? 0);
      if (Number.isFinite(contentLength) && contentLength > 0) {
        this.assertWithinLimit(contentLength);
      }
      if (!response.body || typeof response.body.getReader !== 'function') {
        let payload: ArrayBuffer;
        try {
          payload = await waitForDownloadStage(response.arrayBuffer(), controller.signal);
        } catch (error) {
          if (isDownloadCancellation(error, cancellationSignal)) throw error;
          throw downloadStreamInterruptedError(0, error);
        }
        const bytes = Buffer.from(payload);
        if (requiresHttpsCandidate && bytes.byteLength === 0) {
          throw new Error('provider returned an empty result payload');
        }
        this.assertWithinLimit(bytes.byteLength);
        return { content: bytes, mimeType };
      }
      reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await waitForDownloadStage(reader.read(), controller.signal);
        } catch (error) {
          // 取消/空闲超时保持原有错误语义；真正的传输中断补上已接收字节数。
          if (isDownloadCancellation(error, cancellationSignal)) throw error;
          throw downloadStreamInterruptedError(total, error);
        }
        if (chunk.done) break;
        const value = chunk.value;
        if (!value) continue;
        watchdog.touch();
        this.assertWithinLimit(total + value.byteLength);
        chunks.push(value);
        total += value.byteLength;
      }
      if (requiresHttpsCandidate && total === 0) {
        throw new Error('provider returned an empty result payload');
      }
      return { content: Buffer.concat(chunks, total), mimeType };
    } catch (error) {
      if (!requiresHttpsCandidate || error instanceof ResultUrlUnavailableError) throw error;
      const failure = new Error(
        mediaType === 'video'
          ? '上游返回HTTP视频地址且HTTPS安全读取失败'
          : '上游返回HTTP图片地址且HTTPS安全读取失败',
      );
      if (
        error instanceof Error &&
        (error.name === 'AbortError' || error.name === 'WorkerCancellationError')
      ) {
        failure.name = error.name;
      }
      throw failure;
    } finally {
      controller.abort();
      try {
        if (reader) {
          void reader.cancel().catch(() => undefined);
        } else {
          void response?.body?.cancel().catch(() => undefined);
        }
      } catch {
        // 响应体可能已读取并锁定，取消只用于释放未读响应。
      }
      watchdog.dispose();
      cancellationSignal?.removeEventListener('abort', cancelDownload);
    }
  }

  /**
   * 流式下载结果到临时文件并计算摘要与大小；未配置大小上限时不限制体积。
   * HTTP 图片/视频失败返回脱敏诊断，保留地址失效类型和取消名称。
   */
  private async downloadToFile(
    url: string | undefined,
    mediaType: MediaType,
    headers: Record<string, string> | undefined,
    cancellationSignal?: AbortSignal,
    videoPreview?: RunVideoPreviewIdentity,
  ): Promise<DownloadedResultFile | undefined> {
    if (!url) return undefined;
    throwIfCancelled(cancellationSignal);
    const rewritten = rewriteTrustedNewApiUrl(url, this.trustedInternalOrigins);
    const trustedInternal = rewritten.trustedInternal;
    const effectiveUrl = rewritten.url;
    const requiresHttpsCandidate =
      !trustedInternal &&
      !this.allowHttp &&
      (mediaType === 'image' || mediaType === 'video') &&
      /^http:\/\//i.test(effectiveUrl);
    const controller = new AbortController();
    const cancelDownload = () => controller.abort(cancellationSignal?.reason);
    cancellationSignal?.addEventListener('abort', cancelDownload, { once: true });
    const watchdog = createIdleWatchdog(this.fetchTimeoutMs, controller);
    let response: Response | undefined;
    let directory: string | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const parsed = trustedInternal
        ? new URL(effectiveUrl)
        : validateRemoteUrl(
            requiresHttpsCandidate
              ? createHttpsMediaCandidate(effectiveUrl, mediaType)
              : effectiveUrl,
            this.allowHttp,
          );
      if (!trustedInternal) {
        await waitForDownloadStage(
          assertPublicResolvedHost(parsed.hostname, this.strictDns, this.lookupHost),
          controller.signal,
        );
      }
      watchdog.touch();
      throwIfCancelled(cancellationSignal);
      const activeFetch = trustedInternal ? this.trustedInternalFetchImpl : this.fetchImpl;
      response = await waitForDownloadStage(
        Promise.resolve()
          .then(() =>
            activeFetch(parsed.toString(), {
              signal: controller.signal,
              redirect: 'error',
              ...(headers ? { headers } : {}),
            }),
          )
          .catch(() => {
            throw new Error('provider result download transport failed');
          }),
        controller.signal,
      );
      watchdog.touch();
      if (!response.ok) {
        if (mediaType === 'video' && [401, 403, 404, 410].includes(response.status)) {
          throw new ResultUrlUnavailableError(response.status);
        }
        throw await describeDownloadHttpError(response, controller.signal);
      }
      const receivedMime = response.headers
        .get('content-type')
        ?.split(';', 1)[0]
        ?.trim()
        .toLowerCase();
      const mimeType =
        receivedMime && receivedMime !== 'application/octet-stream' ? receivedMime : undefined;
      if (
        mimeType &&
        !mimeType.startsWith(`${mediaType}/`) &&
        !(mediaType === 'text' && mimeType === 'application/json')
      ) {
        throw new Error('provider result download media type mismatch');
      }
      const rawLength = response.headers.get('content-length');
      const cache = this.resultMediaCache;
      const anonymousVideo =
        mediaType === 'video' &&
        this.strictDns &&
        !trustedInternal &&
        !requiresHttpsCandidate &&
        headers === undefined &&
        response.status === 200 &&
        !response.redirected;
      const cdnCandidate = anonymousVideo ? cache?.cdnCandidate(parsed) : undefined;
      const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase();
      const declaredLength = rawLength && /^\d+$/.test(rawLength) ? Number(rawLength) : undefined;
      // fetch 可能解压响应体，线上的压缩长度无法用于校验解码后的文件。
      const contentLength =
        (!contentEncoding || contentEncoding === 'identity') && Number.isSafeInteger(declaredLength)
          ? declaredLength
          : undefined;
      if (contentLength !== undefined) {
        this.assertWithinLimit(contentLength);
      }
      try {
        directory = await mkdtemp(join(this.archiveDirectory, 'multimodal-canvas-worker-archive-'));
      } catch {
        throw new Error('cannot create private result archive directory');
      }
      const filePath = join(directory, 'content.bin');
      if (!response.body || typeof response.body.getReader !== 'function') {
        let payload: ArrayBuffer;
        try {
          payload = await waitForDownloadStage(response.arrayBuffer(), controller.signal);
        } catch (error) {
          if (isDownloadCancellation(error, cancellationSignal)) throw error;
          throw downloadStreamInterruptedError(0, error);
        }
        const bytes = Buffer.from(payload);
        if (requiresHttpsCandidate && bytes.byteLength === 0) {
          throw new Error('provider returned an empty result payload');
        }
        this.assertWithinLimit(bytes.byteLength);
        if (contentLength !== undefined && bytes.byteLength !== contentLength) {
          throw new Error('provider result download length does not match Content-Length');
        }
        await writeFile(filePath, bytes, { flag: 'wx' });
        return {
          directory,
          filePath,
          sizeBytes: bytes.byteLength,
          sha256: sha256Hex(bytes),
          mimeType,
          cdnCandidate,
        };
      }
      reader = response.body.getReader();
      const fileHandle = await open(filePath, 'wx');
      const hash = createHash('sha256');
      let position = 0;
      try {
        for (;;) {
          let chunk: ReadableStreamReadResult<Uint8Array>;
          try {
            chunk = await waitForDownloadStage(reader.read(), controller.signal);
          } catch (error) {
            // 取消/空闲超时保持原有错误语义；真正的传输中断补上已接收字节数。
            if (isDownloadCancellation(error, cancellationSignal)) throw error;
            throw downloadStreamInterruptedError(position, error);
          }
          if (chunk.done) break;
          const value = chunk.value;
          if (!value?.byteLength) continue;
          watchdog.touch();
          const nextPosition = position + value.byteLength;
          this.assertWithinLimit(nextPosition);
          if (contentLength !== undefined && nextPosition > contentLength) {
            throw new Error('provider result download length does not match Content-Length');
          }
          let offset = 0;
          while (offset < value.byteLength) {
            const { bytesWritten } = await waitForDownloadStage(
              fileHandle.write(value, offset, value.byteLength - offset, position),
              controller.signal,
            );
            if (bytesWritten === 0)
              throw new Error('provider result download file write made no progress');
            offset += bytesWritten;
            position += bytesWritten;
            watchdog.touch();
          }
          hash.update(value);
          if (
            position === value.byteLength &&
            cache &&
            videoPreview &&
            anonymousVideo &&
            mimeType?.startsWith('video/')
          ) {
            const preview = cache.cdnCandidate(parsed, 'preview');
            if (preview)
              this.trackBackgroundTask(cache.writeRunVideoPreview(videoPreview, preview));
          }
        }
      } catch (error) {
        await fileHandle.close().catch(() => undefined);
        throw error;
      }
      await fileHandle.close();
      if (contentLength !== undefined && position !== contentLength) {
        throw new Error('provider result download length does not match Content-Length');
      }
      if (requiresHttpsCandidate && position === 0) {
        throw new Error('provider returned an empty result payload');
      }
      throwIfCancelled(cancellationSignal);
      return {
        directory,
        filePath,
        sizeBytes: position,
        sha256: hash.digest('hex'),
        mimeType,
        cdnCandidate,
      };
    } catch (error) {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      if (!requiresHttpsCandidate || error instanceof ResultUrlUnavailableError) throw error;
      const failure = new Error(
        mediaType === 'video'
          ? '上游返回HTTP视频地址且HTTPS安全读取失败'
          : '上游返回HTTP图片地址且HTTPS安全读取失败',
      );
      if (
        error instanceof Error &&
        (error.name === 'AbortError' || error.name === 'WorkerCancellationError')
      ) {
        failure.name = error.name;
      }
      throw failure;
    } finally {
      controller.abort();
      try {
        if (reader) {
          // 读取端取消会触发底层 ReadableStream 的 cancel 回调。
          void reader.cancel().catch(() => undefined);
        } else {
          void response?.body?.cancel().catch(() => undefined);
        }
      } catch {
        // 请求体可能已被读取并锁定，取消只用于释放未读响应。
      }
      watchdog.dispose();
      cancellationSignal?.removeEventListener('abort', cancelDownload);
    }
  }

  private async findExistingArchive(assetId: string): Promise<ExistingResultArchive | undefined> {
    const assetDelegate = (
      this.prisma as PrismaClient & {
        asset?: {
          findUnique?: (input: unknown) => Promise<ExistingResultArchive | null>;
        };
      }
    ).asset;
    if (!assetDelegate?.findUnique) return undefined;
    const row = await assetDelegate.findUnique({
      where: { id: assetId },
      select: {
        id: true,
        projectId: true,
        mediaType: true,
        mimeType: true,
        sizeBytes: true,
        sha256: true,
        contentKey: true,
        metadata: true,
        versions: {
          where: { version: 1 },
          take: 1,
          select: {
            version: true,
            sizeBytes: true,
            sha256: true,
            contentKey: true,
          },
        },
      },
    });
    return row ?? undefined;
  }

  private async tryExtractMetadata(
    input: ResultMediaProbeInput,
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.metadataExtractor || input.mediaType === 'text') return undefined;
    try {
      const metadata = await this.metadataExtractor.extract(input);
      return { ...metadata, metadataStatus: 'ready' };
    } catch {
      return { metadataStatus: 'failed' };
    }
  }
}

/**
 * 空闲看门狗：每次有进展（DNS 完成、收到响应头、读到数据块）就重置计时，
 * 只有连续这么久没有任何进展才中止下载。这样大体积结果不会被总时长误杀，
 * 而真正卡死的连接仍会被及时终止。
 */
function createIdleWatchdog(
  idleMs: number,
  controller: AbortController,
): { touch: () => void; dispose: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), idleMs);
  };
  arm();
  return {
    touch: () => {
      if (!controller.signal.aborted) arm();
    },
    dispose: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}

/** 下载阶段被取消/空闲超时时的固定文案；必须与真实传输故障区分开。 */
const DOWNLOAD_STAGE_CANCELLED_MESSAGE = 'provider result download cancelled or timed out';

/** 让 DNS、响应头及流读取共享下载截止时间，取消发生后不再等待不响应的适配器。 */
function waitForDownloadStage<Value>(pending: Promise<Value>, signal: AbortSignal): Promise<Value> {
  return new Promise<Value>((resolve, reject) => {
    const abort = () =>
      reject(
        Object.assign(new Error(DOWNLOAD_STAGE_CANCELLED_MESSAGE), {
          name: 'AbortError',
        }),
      );
    signal.addEventListener('abort', abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

/** 失败响应体最多读取这么多字节，避免把上游错误页整体带入内存。 */
const DOWNLOAD_ERROR_BODY_LIMIT = 4096;
/** 单次读取失败响应体的预算；上游错误页停滞时不能拖住归档重试。 */
const DOWNLOAD_ERROR_BODY_READ_TIMEOUT_MS = 250;
/** 读取失败响应体的总预算，防止慢速滴流耗尽重试时间。 */
const DOWNLOAD_ERROR_BODY_TOTAL_TIMEOUT_MS = 1_000;

/**
 * 把失败响应诊断为可读错误：尽力读取一小段响应体，
 * 从上游 JSON 错误里提取 code/message；读取失败、超时或取消时只回退状态码文案。
 */
async function describeDownloadHttpError(response: Response, signal: AbortSignal): Promise<Error> {
  const detail = await readDownloadHttpErrorDetail(response, signal);
  const prefix = `上游结果下载失败（HTTP ${response.status}`;
  const error = new Error(detail ? `${prefix}，${detail}）` : `${prefix}）`);
  error.name = 'ResultDownloadHttpError';
  return error;
}

/** 从上游错误响应的 JSON body 提取 `error.code` / `error.message`，并做脱敏与长度限制。 */
async function readDownloadHttpErrorDetail(
  response: Response,
  signal: AbortSignal,
): Promise<string | undefined> {
  const snippet = await readResponseSnippet(response, DOWNLOAD_ERROR_BODY_LIMIT, signal);
  if (!snippet?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(snippet);
  } catch {
    return undefined;
  }
  if (!isJsonObject(parsed) || !isJsonObject(parsed.error)) return undefined;
  const rawCode = parsed.error.code;
  const code =
    typeof rawCode === 'string'
      ? sanitizeArchiveDetail(rawCode, 100)
      : typeof rawCode === 'number'
        ? String(rawCode)
        : undefined;
  const rawMessage = parsed.error.message;
  const message =
    typeof rawMessage === 'string' && rawMessage.trim()
      ? sanitizeArchiveDetail(rawMessage.trim())
      : undefined;
  if (message && code) return `${code}：${message}`;
  return message ?? code;
}

/**
 * 读取失败响应体时最多等待指定时间；上游错误页不响应或持续停顿都不能拖住归档失败路径。
 * 超时、取消或读取异常都按“无 body 诊断”处理，由调用方静默回退。
 */
function waitForErrorBodyResponse<Value>(
  pending: Promise<Value>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Value | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: Value | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish(undefined);
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(finish, () => finish(undefined));
  });
}

/** 有界读取失败响应体（最多 limit 字节），任何异常/超时都回退为 undefined。 */
async function readResponseSnippet(
  response: Response,
  limit: number,
  signal: AbortSignal,
): Promise<string | undefined> {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await waitForErrorBodyResponse(
      response.text(),
      signal,
      DOWNLOAD_ERROR_BODY_READ_TIMEOUT_MS,
    );
    return text?.slice(0, limit);
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let receivedBytes = 0;
  const deadline = Date.now() + DOWNLOAD_ERROR_BODY_TOTAL_TIMEOUT_MS;
  try {
    while (receivedBytes < limit) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const chunk = await waitForErrorBodyResponse(
        reader.read(),
        signal,
        Math.min(DOWNLOAD_ERROR_BODY_READ_TIMEOUT_MS, remaining),
      );
      if (!chunk) break;
      if (chunk.done) break;
      if (!chunk.value || chunk.value.byteLength === 0) continue;
      receivedBytes += chunk.value.byteLength;
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text.slice(0, limit);
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** 上游结果流在传输中途被重置/断开：保留已接收字节数与底层错误码。 */
function downloadStreamInterruptedError(receivedBytes: number, error: unknown): Error {
  const name = error instanceof Error && error.name ? error.name : 'Error';
  const rawMessage =
    error instanceof Error && error.message.trim() ? error.message.trim() : '传输中断';
  const code = transportErrorCode(error);
  const wrapped = new Error(
    `上游结果传输中断（已接收 ${receivedBytes} 字节，${name}：${sanitizeArchiveDetail(rawMessage)}${code ? `，code ${code}` : ''}）`,
  );
  wrapped.name = 'ResultDownloadTransportError';
  return wrapped;
}

/** 取消/空闲超时不是传输故障，必须保持原错误语义（名称与固定文案）。 */
function isDownloadCancellation(error: unknown, cancellationSignal?: AbortSignal): boolean {
  if (cancellationSignal?.aborted) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'WorkerCancellationError') return true;
  return error.name === 'AbortError' && error.message === DOWNLOAD_STAGE_CANCELLED_MESSAGE;
}

export type ArchiveFailureStage = 'download' | 'storage' | 'archive';

/**
 * 把归档失败归因到下载、对象存储或归档处理阶段。
 * 先看错误类型名，其次看中文诊断文案，最后回退到一般归档失败。
 */
export function describeArchiveFailureStage(error: unknown): ArchiveFailureStage {
  const name = error instanceof Error ? error.name : '';
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : isJsonObject(error) && typeof error.message === 'string'
          ? error.message
          : '';
  if (
    name === 'ResultUrlUnavailableError' ||
    name === 'ResultDownloadHttpError' ||
    name === 'ResultDownloadTransportError'
  ) {
    return 'download';
  }
  if (name.startsWith('ResultStorage')) return 'storage';
  if (/上游结果下载失败|上游结果传输中断|上游返回HTTP/.test(message)) return 'download';
  if (/provider result URL|provider result host/.test(message)) return 'download';
  if (/provider result download|provider result exceeds/.test(message)) return 'download';
  if (/对象存储/.test(message)) return 'storage';
  return 'archive';
}

function sha256Hex(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 归一 fetch 初始化器里的 headers，保持原样传给受信任的下载适配器。 */
function requestHeaders(init: RequestInit['headers']): Record<string, string> | undefined {
  if (!init) return undefined;
  const headers = new Headers(init);
  const entries = Array.from(headers.entries());
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** 用已有原件上传副本，避免重新读取上游或主存储。 */
async function storeResultMirror(
  { store, key, field }: ResultMirrorTarget,
  source: { content?: Buffer; filePath?: string },
  sizeBytes: number,
  mimeType: string,
): Promise<boolean> {
  try {
    if (source.filePath && store.putFile) {
      await store.putFile(key, source.filePath, sizeBytes, mimeType);
    } else if (source.content) {
      await store.put(key, source.content, mimeType);
    } else {
      throw new Error('媒体副本需要流式上传支持');
    }
    return true;
  } catch (error) {
    const label =
      field === 'mediaMirror'
        ? '杭州媒体副本'
        : field === 'imageMirror'
          ? '香港图片副本'
          : '香港视频副本';
    const detail = sanitizeArchiveDetail(
      sanitizeExceptionForObservability(error).message ?? 'unknown',
    );
    console.warn(`[archive] ${label}写入失败，保留主存储播放路径: ${detail}`);
    return false;
  }
}

export function createWorkerCnMediaMirror(env: NodeJS.ProcessEnv): WorkerS3BlobStore | undefined {
  if (env.OSS_CN_ENABLED !== 'true') return undefined;
  const bucket = env.OSS_CN_BUCKET?.trim();
  const accessKeyId = env.OSS_VIDEO_WRITE_KEY?.trim();
  const secretAccessKey = env.OSS_VIDEO_WRITE_SECRET?.trim();
  if (
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !accessKeyId ||
    !secretAccessKey ||
    !env.S3_BUCKET
  ) {
    throw new Error('杭州媒体副本缺少私有桶或写入凭据，或未配置主存储');
  }
  if (
    env.OSS_CN_REGION !== CN_MIRROR_REGION ||
    env.OSS_CN_S3_ENDPOINT !== CN_MIRROR_ENDPOINT ||
    env.OSS_CN_PREFIX !== CN_MIRROR_PREFIX
  ) {
    throw new Error('杭州媒体副本的地域、端点或前缀不匹配');
  }
  return new WorkerS3BlobStore(bucket, {
    region: CN_MIRROR_REGION,
    endpoint: CN_MIRROR_ENDPOINT,
    forcePathStyle: false,
    accessKeyId,
    secretAccessKey,
    timeoutMs: workerMirrorTimeout(env),
    mirrorUpload: true,
  });
}

function workerMirrorTimeout(env: NodeJS.ProcessEnv): number {
  const rawTimeout = env.OSS_VIDEO_TIMEOUT_MS?.trim();
  return positiveLimit(rawTimeout ? Number(rawTimeout) : 120_000, 'OSS video mirror timeout');
}

/** 香港原件副本只在明确配置独立私有桶后启用，不复用主存储凭据。 */
export function createWorkerVideoMirror(env: NodeJS.ProcessEnv): WorkerS3BlobStore | undefined {
  if (env.OSS_VIDEO_ENABLED !== 'true') return undefined;
  const bucket = env.OSS_VIDEO_BUCKET?.trim();
  const accessKeyId = env.OSS_VIDEO_WRITE_KEY?.trim();
  const secretAccessKey = env.OSS_VIDEO_WRITE_SECRET?.trim();
  if (
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !accessKeyId ||
    !secretAccessKey ||
    !env.S3_BUCKET
  )
    throw new Error('香港视频副本缺少私有桶或写入凭据，或未配置主存储');
  const endpoint =
    env.OSS_VIDEO_INTERNAL_ENDPOINT === 'true'
      ? 'https://s3.oss-cn-hongkong-internal.aliyuncs.com'
      : 'https://s3.oss-cn-hongkong.aliyuncs.com';
  return new WorkerS3BlobStore(bucket, {
    region: 'cn-hongkong',
    endpoint,
    forcePathStyle: false,
    accessKeyId,
    secretAccessKey,
    timeoutMs: workerMirrorTimeout(env),
    mirrorUpload: true,
  });
}

/** Build a production archiver from the same environment variables as the API. */
export function createResultAssetArchiverFromEnvironment(): {
  resultArchiver?: ResultAssetArchiver;
  close?: () => Promise<void>;
} {
  if (!process.env.DATABASE_URL) return {};
  const prisma = new PrismaClient();
  const endpoint = process.env.S3_ENDPOINT;
  const region = process.env.S3_REGION;
  const hongKongOss =
    region === 'cn-hongkong' &&
    /^https:\/\/s3\.oss-cn-hongkong(?:-internal)?\.aliyuncs\.com\/?$/i.test(endpoint ?? '');
  const blobStore = process.env.S3_BUCKET
    ? new WorkerS3BlobStore(process.env.S3_BUCKET, {
        endpoint,
        region,
        accessKeyId: process.env.S3_ACCESS_KEY,
        secretAccessKey: process.env.S3_SECRET_KEY,
        forcePathStyle: Boolean(endpoint) && !hongKongOss,
        // OSS 支持普通文件流 PUT，避免 SDK 默认附加 aws-chunked 尾部校验。
        ...(hongKongOss ? { requestChecksumCalculation: 'WHEN_REQUIRED' } : {}),
        timeoutMs: Number(process.env.RESULT_ASSET_S3_TIMEOUT_MS ?? DEFAULT_S3_TIMEOUT_MS),
        deleteTimeoutMs: DEFAULT_S3_DELETE_TIMEOUT_MS,
      })
    : new WorkerFileBlobStore(process.env.ASSET_STORAGE_ROOT ?? '.data/assets');
  const s3KeyPrefix = process.env.S3_KEY_PREFIX?.trim() || undefined;
  const mediaMirror = createWorkerCnMediaMirror(process.env);
  const resultMediaCache = createResultMediaCacheFromEnvironment(process.env);
  const archiver = new PrismaResultAssetArchiver(prisma, {
    blobStore,
    resultMediaCache,
    archiveDirectory: process.env.RESULT_ASSET_ARCHIVE_DIR,
    mediaMirror,
    videoMirror: mediaMirror ? undefined : createWorkerVideoMirror(process.env),
    trustedInternalOrigins: parseTrustedNewApiInternalOrigin(process.env),
    backgroundVideoPostProcess: process.env.RESULT_ASSET_BACKGROUND_VIDEO_POST_PROCESS !== 'false',
    mediaKeyLayout: Boolean(process.env.S3_BUCKET) && hongKongOss,
    ...(s3KeyPrefix ? { keyPrefix: s3KeyPrefix } : {}),
    // 归档下载的空闲超时独立于 Provider 请求超时：大体积视频可能传输很久，
    // 但只要仍有进展就不应被总时长截断；连续这么久的完全停滞才判定失败。
    fetchTimeoutMs: Number(
      process.env.RESULT_ASSET_DOWNLOAD_TIMEOUT_MS?.trim() || DEFAULT_FETCH_TIMEOUT_MS,
    ),
    allowHttp: process.env.NODE_ENV !== 'production',
    ...(process.env.FFPROBE_ENABLED === 'true' ||
    process.env.FFPROBE_PATH ||
    process.env.FFMPEG_ENABLED === 'true' ||
    process.env.FFMPEG_PATH
      ? {
          metadataExtractor: new WorkerFfprobeMediaMetadataExtractor({
            binary: process.env.FFPROBE_PATH,
          }),
        }
      : {}),
    ...(process.env.FFMPEG_ENABLED === 'true' || process.env.FFMPEG_PATH
      ? {
          derivativeGenerator: new WorkerFfmpegMediaDerivativeGenerator({
            binary: process.env.FFMPEG_PATH,
          }),
          videoPreviewGenerator: new WorkerFfmpegVideoPreviewGenerator({
            binary: process.env.FFMPEG_PATH,
          }),
          ffmpegBinary: process.env.FFMPEG_PATH ?? 'ffmpeg',
        }
      : {}),
  });
  return {
    resultArchiver: (input) => archiver.archive(input),
    close: async () => {
      resultMediaCache?.stopMaintenance();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          archiver.waitForBackgroundTasks(),
          new Promise<void>((resolveWait) => {
            timer = setTimeout(resolveWait, 15_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        await prisma.$disconnect();
      }
    },
  };
}

function buildResultMetadata(
  input: {
    runId: string;
    snapshot: RunSnapshot;
    result: RunResult;
    providerJob: ProviderJob;
  },
  archiveInput: ResultAssetArchiveInput,
): Record<string, unknown> {
  const providerMetadata = sanitizeParameters(archiveInput.metadata ?? {});
  delete providerMetadata.expiredAt;
  return {
    ...providerMetadata,
    generated: true,
    runId: input.runId,
    provider: input.result.provider,
    providerJobId: input.providerJob.id,
    ...(input.providerJob.platformJobId ? { platformJobId: input.providerJob.platformJobId } : {}),
    targetNodeId: input.result.targetNodeId,
    modelAlias: input.snapshot.modelAlias,
    parameters: sanitizeParameters(input.snapshot.parameters),
    mediaType: archiveInput.mediaType,
    mimeType: archiveInput.mimeType,
  };
}

/** Derive the same archive identity when a retry is run under a new run ID. */
function archiveIdentity(input: {
  archiveKey?: string;
  runId: string;
  result: RunResult;
  providerJob: ProviderJob;
}): string {
  if (input.archiveKey?.trim()) return input.archiveKey.trim();
  const payloadIdentity = input.providerJob.payload?.requestProviderJobId;
  const requestIdentity =
    typeof payloadIdentity === 'string' && payloadIdentity.trim()
      ? payloadIdentity.trim()
      : (input.providerJob.platformJobId ?? input.providerJob.id);
  return `workflow-archive:fallback:${input.runId}:${input.result.targetNodeId}:${requestIdentity}`;
}

/** Hash-based UUID keeps the existing PostgreSQL UUID contract without randomness. */
export function deterministicResultAssetId(identity: string): string {
  const bytes = createHash('sha256')
    .update(`multimodal-canvas:result-asset:v1:${identity}`)
    .digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function assertExistingArchiveMatches(
  existing: ExistingResultArchive,
  expected: {
    assetId: string;
    projectId: string;
    mediaType: MediaType;
    mimeType: string;
    sizeBytes: number;
    sha256: string;
    contentKeys: readonly string[];
    contentUrl: string;
  },
): RunResultAsset {
  const version = existing.versions?.find((candidate) => candidate.version === 1);
  const existingSize = Number(existing.sizeBytes);
  const versionSize = version ? Number(version.sizeBytes) : expected.sizeBytes;
  const compatible =
    existing.id === expected.assetId &&
    existing.projectId === expected.projectId &&
    existing.mediaType.toLowerCase() === expected.mediaType &&
    comparableMimeType(existing.mimeType) === comparableMimeType(expected.mimeType) &&
    existingSize === expected.sizeBytes &&
    existing.sha256?.toLowerCase() === expected.sha256.toLowerCase() &&
    expected.contentKeys.includes(existing.contentKey) &&
    Boolean(version) &&
    versionSize === expected.sizeBytes &&
    version?.sha256?.toLowerCase() === expected.sha256.toLowerCase() &&
    version.contentKey === existing.contentKey;
  if (!compatible) {
    throw new Error(`result archive identity collision for asset ${expected.assetId}`);
  }
  return {
    assetId: expected.assetId,
    version: 1,
    contentUrl: expected.contentUrl,
    mimeType: expected.mimeType,
    sizeBytes: expected.sizeBytes,
    sha256: expected.sha256,
    ...(existing.metadata && isJsonObject(existing.metadata)
      ? { metadata: existing.metadata }
      : {}),
  };
}

function comparableMimeType(value: string): string {
  return value.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const error = new Error('worker cancellation requested');
  error.name = 'WorkerCancellationError';
  throw error;
}

function sanitizeParameters(parameters: Record<string, unknown>): Record<string, unknown> {
  const value = sanitizeJsonValue(parameters, 0);
  return isJsonObject(value) ? value : {};
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return sanitizeExceptionForObservability(value).message;
  if (depth >= 2) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, 32)
      .map((item) => sanitizeJsonValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (isJsonObject(value)) {
    const entries = Object.entries(value)
      .slice(0, 32)
      .filter(([key]) => !/(api[_-]?key|authorization|token|secret|password|credential)/i.test(key))
      .map(([key, item]) => [key, sanitizeJsonValue(item, depth + 1)] as const)
      .filter((entry): entry is readonly [string, unknown] => entry[1] !== undefined);
    return Object.fromEntries(entries);
  }
  return undefined;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resultAssetName(snapshot: RunSnapshot, mediaType: MediaType, mimeType: string): string {
  const target = snapshot.nodes.find((node) => node.id === snapshot.targetNodeId);
  const label = target?.data.label.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const extension = extensionFor(mediaType, mimeType);
  return `${(label || 'generated').slice(0, 80)}.${extension}`;
}

function extensionFor(mediaType: MediaType, mimeType: string): string {
  const normalized = mimeType.toLowerCase().split(';', 1)[0];
  if (normalized === 'text/plain') return 'txt';
  if (normalized === 'text/markdown') return 'md';
  if (normalized === 'text/json' || normalized === 'application/json') return 'json';
  const extension = normalized.split('/')[1]?.replace(/^x-/, '');
  if (extension && /^[a-z0-9.+-]+$/.test(extension)) {
    if (extension === 'mpeg') return mediaType === 'audio' ? 'mp3' : 'mpeg';
    return extension;
  }
  return mediaType === 'text' ? 'txt' : mediaType;
}

function normalizeFfprobeOutput(result: FfprobeResult): Record<string, unknown> {
  const stream =
    result.streams?.find((candidate) => candidate.codec_type === 'video') ?? result.streams?.[0];
  const metadata: Record<string, unknown> = {};
  const format = result.format?.format_name?.trim();
  if (format) metadata.format = format;
  const duration = finiteNumber(result.format?.duration);
  if (duration !== undefined) metadata.durationSeconds = duration;
  const probeSize = finiteNumber(result.format?.size);
  if (probeSize !== undefined) metadata.probeSizeBytes = Math.trunc(probeSize);
  if (stream?.codec_name) metadata.codec = stream.codec_name;
  if (Number.isInteger(stream?.width)) metadata.width = stream?.width;
  if (Number.isInteger(stream?.height)) metadata.height = stream?.height;
  const frameRate = parseFrameRate(stream?.r_frame_rate);
  if (frameRate !== undefined) metadata.frameRate = frameRate;
  if (Number.isInteger(stream?.channels)) metadata.channels = stream?.channels;
  const sampleRate = finiteNumber(stream?.sample_rate);
  if (sampleRate !== undefined) metadata.sampleRate = Math.trunc(sampleRate);
  return metadata;
}

function normalizeVideoPreviewProbe(result: FfprobeResult): TrustedVideoPreviewProbe | undefined {
  const video = result.streams?.find((candidate) => candidate.codec_type === 'video');
  const durationSeconds = finiteNumber(result.format?.duration);
  if (
    !video ||
    !Number.isInteger(video.width) ||
    !Number.isInteger(video.height) ||
    !durationSeconds ||
    durationSeconds <= 0
  ) {
    return undefined;
  }
  return {
    durationSeconds,
    width: video.width!,
    height: video.height!,
    audioStreamCount: result.streams?.filter((stream) => stream.codec_type === 'audio').length ?? 0,
  };
}

function finiteNumber(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseFrameRate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const [numerator, denominator] = value.split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return undefined;
  }
  return numerator / denominator;
}

function defaultFfprobeRunner(binary: string, args: string[], timeoutMs: number): Promise<string> {
  return execFile(binary, args, {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  }).then(
    ({ stdout }) => String(stdout),
    () => {
      throw new Error('media metadata probe failed or timed out');
    },
  );
}

/**
 * 将默认 HTTP 端口且无 userinfo 的地址转为同主机、路径及查询参数的 HTTPS 候选，不发送请求。
 * @param value 上游原始 HTTP 地址，查询参数不解码或重组。
 * @param mediaType 调用方已确认的图片或视频类型，仅用于选择脱敏诊断。
 * @returns 仍需经过 URL、公网 DNS、TLS 和内容校验的 HTTPS 地址。
 * @throws 非默认端口或任何 userinfo（包括空用户名）均拒绝；候选仍须经过完整下载校验。
 */
function createHttpsMediaCandidate(value: string, mediaType: MediaType): string {
  const candidate = new URL(value);
  const authority = /^http:\/\/([^/?#\\]+)(?:[/?#]|$)/i.exec(value)?.[1];
  if (
    !authority ||
    authority.includes('@') ||
    candidate.port ||
    candidate.username ||
    candidate.password
  ) {
    throw new Error(
      mediaType === 'video'
        ? 'HTTP视频地址不满足HTTPS安全读取条件'
        : 'HTTP图片地址不满足HTTPS安全读取条件',
    );
  }
  candidate.protocol = 'https:';
  return candidate.toString();
}

function validateRemoteUrl(value: string, allowHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('provider result URL is invalid');
  }
  if (parsed.username || parsed.password)
    throw new Error('provider result URL cannot contain credentials');
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new Error('provider result URL must use HTTPS');
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new Error('provider result URL points to a private host');
  }
  return parsed;
}

/** 在建连所用的 DNS 回调内校验全部地址，避免预检查后再次解析导致重绑定；不跟随重定向。 */
function fetchWithPublicDns(
  url: URL,
  signal: AbortSignal | undefined,
  lookupHost: PublicHostLookup,
  headers?: Record<string, string>,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? requestHttps : requestHttp)(
      url,
      {
        method: 'GET',
        ...(headers ? { headers } : {}),
        signal,
        lookup(hostname, options, callback) {
          void lookupHost(hostname, { all: true, verbatim: true }).then(
            (addresses) => {
              if (
                addresses.length === 0 ||
                addresses.some(({ address }) => !isIP(address) || isPrivateHost(address))
              ) {
                callback(new Error('provider result host resolves to a private host'), '', 0);
              } else if (options.all) {
                callback(null, addresses);
              } else {
                callback(null, addresses[0].address, addresses[0].family);
              }
            },
            () => callback(new Error('provider result host could not be resolved'), '', 0),
          );
        },
      },
      (response) => {
        try {
          const headers = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (Array.isArray(value)) for (const item of value) headers.append(name, item);
            else if (value !== undefined) headers.set(name, value);
          }
          const status = response.statusCode ?? 502;
          if (status < 200 || status > 599) throw new Error('invalid provider HTTP status');
          if ([204, 205, 304].includes(status)) {
            response.resume();
            resolve(new Response(null, { status, headers }));
          } else {
            const encoding = response.headers['content-encoding']?.trim().toLowerCase();
            const decoder =
              encoding === 'gzip'
                ? createGunzip()
                : encoding === 'deflate'
                  ? createInflate()
                  : encoding === 'br'
                    ? createBrotliDecompress()
                    : undefined;
            if (encoding && encoding !== 'identity' && !decoder)
              throw new Error('unsupported provider HTTP encoding');
            if (decoder) {
              headers.delete('content-encoding');
              headers.delete('content-length');
              pipeline(response, decoder, () => undefined);
            }
            resolve(
              new Response(Readable.toWeb(decoder ?? response) as ReadableStream<Uint8Array>, {
                status,
                headers,
              }),
            );
          }
        } catch {
          response.destroy();
          reject(new Error('provider result response is invalid'));
        }
      },
    );
    request.on('error', reject);
    request.end();
  });
}

async function assertPublicResolvedHost(
  hostname: string,
  strictDns: boolean,
  lookupHost: PublicHostLookup,
): Promise<void> {
  if (!strictDns || isIP(hostname)) return;
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookupHost(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error('provider result host could not be resolved');
  }
  if (addresses.length === 0 || addresses.some(({ address }) => isPrivateHost(address))) {
    throw new Error('provider result host resolves to a private host');
  }
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0') return true;
  const version = isIP(host);
  if (version === 4) {
    const octets = host.split('.').map(Number);
    return (
      octets[0] === 10 ||
      octets[0] === 0 ||
      octets[0] === 127 ||
      octets[0] >= 224 ||
      (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 169 && octets[1] === 254)
    );
  }
  if (version === 6) {
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length);
      if (isIP(mapped) === 4) return isPrivateHost(mapped);
      const words = mapped.split(':');
      if (words.length !== 2) return true;
      const high = Number.parseInt(words[0], 16);
      const low = Number.parseInt(words[1], 16);
      return isPrivateHost(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`);
    }
    return (
      host === '::' ||
      host === '::1' ||
      host.startsWith('ff') ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      /^fe[89ab]/.test(host)
    );
  }
  return false;
}

function trimPrefix(prefix: string): string {
  const normalized = prefix.replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized.split('/').some((part) => part === '..')) {
    throw new Error('invalid blob key prefix');
  }
  return normalized;
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647)
    throw new Error(`${name} must be a positive integer within timer range`);
  return value;
}
