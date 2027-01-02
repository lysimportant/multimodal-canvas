import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open as openFile, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import { PrismaClient, Prisma, type MediaType as PrismaMediaType } from '@prisma/client';
import type { Asset, AssetStatus, MediaType } from '@multimodal-canvas/domain';
import type { AssetByteRange } from './asset-shares';
import type { LocalUploadVolume } from './local-uploads';
import type { ResultMediaCache } from './result-media-cache';
import { putUploadFile } from './upload-file-writer';
import {
  isGeneratedAsset,
  isGeneratedAssetExpired,
  projectAssetRetentionMetadata,
  resolveGeneratedAssetExpiresAt,
  type AssetExpirationResult,
} from './asset-retention-policy';

/** 一次孤儿对象回收的结果。 */
export type AssetEvictionResult = { evicted: number; bytes: number };

/** 授权后的内容源；长度为实际对象字节数，open 只在 GET 时调用。 */
export type AssetContentSource = {
  /** 完整对象的实际长度，单位为字节。 */
  sizeBytes: number;
  /** 对象存储返回的类型，用于无法覆盖响应头的直签。 */
  contentType?: string;
  /** 优先使用 Worker 已完成的本地归档，未命中时走原存储。 */
  cached?: true;
  /** 打开完整对象或闭区间内容流；对象已删除时返回 undefined，传输错误抛出。 */
  open(range?: AssetByteRange, signal?: AbortSignal): Promise<Readable | undefined>;
};

/** The same verified version key backs both direct and ranged proxy playback. */
export type VideoPreviewSource = AssetContentSource & {
  sign?: (expiresIn: number) => Promise<string | undefined>;
};

type BlobDeleteFailure = { key: string; error: unknown };

/** Object storage boundary used by asset metadata stores. */
export interface BlobStore {
  put(key: string, content: Buffer, contentType?: string, signal?: AbortSignal): Promise<void>;
  putFile?(
    key: string,
    filePath: string,
    sizeBytes: number,
    contentType?: string,
    signal?: AbortSignal,
    contentMD5?: string,
  ): Promise<void>;
  get(key: string): Promise<Buffer | undefined>;
  delete(key: string, signal?: AbortSignal): Promise<void>;
  /** 删除指定键并报告未能删除的对象。 */
  deleteBatch?(keys: readonly string[]): Promise<BlobDeleteFailure[]>;
  /** 可选的无内容存在性检查；只有对象缺失返回 false，权限及传输错误必须抛出。 */
  exists?(key: string): Promise<boolean>;
  /** 查询对象实际长度；缺失返回 undefined，其它存储错误抛出。 */
  head?(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ sizeBytes: number; contentType?: string } | undefined>;
  /** 按闭区间打开对象流；expectedSize 用于核对 HEAD 与 GET 是否仍指向同一内容。 */
  open?(
    key: string,
    range?: AssetByteRange,
    expectedSize?: number,
    signal?: AbortSignal,
  ): Promise<Readable | undefined>;
  /** Optional native short-lived GET URL (for example an S3 presigned URL). */
  createPresignedGetUrl?(
    key: string,
    options?: { expiresIn?: number; contentType?: string },
  ): Promise<string>;
  /** 读取签名采用对象已存的响应类型，需要先核对 HEAD。 */
  readonly presignUsesStoredContentType?: boolean;
  /** 可选的对象列举能力，供孤儿回收使用；不支持时回收器直接跳过。 */
  list?(prefix: string): AsyncIterable<BlobObjectInfo>;
}

type BlobDeletionStore = Pick<BlobStore, 'delete' | 'deleteBatch'>;

const S3_DELETE_BATCH_SIZE = 1000;
const BLOB_DELETE_CONCURRENCY = 16;
const HONG_KONG_OSS_READ_ENDPOINT = 'https://s3.oss-cn-hongkong.aliyuncs.com';
const HONG_KONG_OSS_READ_TIMEOUT_MS = 1200;

export function isHongKongOssStorage(region?: string, endpoint?: string): boolean {
  return (
    region === 'cn-hongkong' &&
    /^https:\/\/s3\.oss-cn-hongkong(?:-internal)?\.aliyuncs\.com\/?$/i.test(endpoint ?? '')
  );
}

async function deleteBlobsIndividually(
  store: Pick<BlobStore, 'delete'>,
  keys: readonly string[],
): Promise<BlobDeleteFailure[]> {
  const failures: BlobDeleteFailure[] = [];
  // 副本服务可能只保存原视频。跳过派生键的空闲任务应继续取下一项，避免整组等待慢请求。
  let next = 0;
  const worker = async () => {
    while (next < keys.length) {
      const key = keys[next++]!;
      try {
        await store.delete(key);
      } catch (error) {
        failures.push({ key, error });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(BLOB_DELETE_CONCURRENCY, keys.length) }, worker));
  return failures;
}

/** 列举结果中的一条对象；lastModifiedMs 缺失时回收器按新对象处理，不会删除。 */
export type BlobObjectInfo = { key: string; sizeBytes: number; lastModifiedMs?: number };

/** 孤儿回收宽限期：新建资源先写对象再提交事务，短窗口内的对象必须跳过。 */
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

/** 存储水位与孤儿回收的分页大小，避免一次把整库资源读进内存。 */
const EVICTION_PAGE_SIZE = 200;

/** 大视频分块校验，避免单次哈希长时间占用 API 的事件循环。 */
export async function uploadDigest(content: Buffer, algorithm: 'sha256' | 'md5') {
  const hash = createHash(algorithm);
  const chunkSize = 4 * 1024 * 1024;
  for (let offset = 0; offset < content.length; offset += chunkSize) {
    if (offset) await yieldToRequests();
    hash.update(content.subarray(offset, offset + chunkSize));
  }
  return hash.digest();
}

/** S3-compatible object storage adapter. */
export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;
  private readonly writer?: S3Client;
  private readonly fileWriter: S3Client;
  private readonly stagingCleanup: S3Client;
  private readonly readSigner?: S3Client;

  private get writeClient(): S3Client {
    return this.writer ?? this.client;
  }

  get presignUsesStoredContentType(): boolean {
    return this.readSigner !== undefined;
  }

  constructor(
    private readonly bucket: string,
    options: {
      endpoint?: string;
      region?: string;
      accessKeyId?: string;
      secretAccessKey?: string;
      forcePathStyle?: boolean;
      writeCredentials?: { accessKeyId: string; secretAccessKey: string };
    } = {},
  ) {
    if (!bucket.trim()) throw new Error('S3 bucket is required');
    const readCredentials =
      options.accessKeyId && options.secretAccessKey
        ? { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey }
        : undefined;
    const shared = {
      region: options.region ?? 'us-east-1',
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.forcePathStyle === undefined ? {} : { forcePathStyle: options.forcePathStyle }),
    };
    this.client = new S3Client({
      ...shared,
      ...(readCredentials ? { credentials: readCredentials } : {}),
    });
    // 文件流不可重放，OSS 的普通 PUT 需要确定的长度，不使用 aws-chunked 尾部校验。
    this.fileWriter = new S3Client({
      ...shared,
      credentials: options.writeCredentials ?? readCredentials,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      maxAttempts: 1,
    });
    // 仅后台暂存清理使用独立的小连接池，慢 DELETE 不占用上传、预览或下载连接。
    this.stagingCleanup = new S3Client({
      ...shared,
      credentials: options.writeCredentials ?? readCredentials,
      maxAttempts: 1,
      requestHandler: {
        httpAgent: new HttpAgent({ keepAlive: true, maxSockets: 4 }),
        httpsAgent: new HttpsAgent({ keepAlive: true, maxSockets: 4 }),
      },
    });
    if (isHongKongOssStorage(options.region, options.endpoint)) {
      if (
        !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
        !readCredentials?.accessKeyId.trim() ||
        !readCredentials.secretAccessKey.trim()
      ) {
        throw new Error('香港 OSS 主存储需要私有桶及独立读取凭据');
      }
      this.readSigner = new S3Client({
        region: 'cn-hongkong',
        endpoint: HONG_KONG_OSS_READ_ENDPOINT,
        forcePathStyle: false,
        responseChecksumValidation: 'WHEN_REQUIRED',
        credentials: readCredentials,
      });
    }
    if (options.writeCredentials) {
      if (
        !options.writeCredentials.accessKeyId.trim() ||
        !options.writeCredentials.secretAccessKey.trim()
      )
        throw new Error('missing object storage write credentials');
      this.writer = new S3Client({ ...shared, credentials: options.writeCredentials });
    }
  }

  async putFile(
    key: string,
    filePath: string,
    sizeBytes: number,
    contentType?: string,
    signal?: AbortSignal,
    contentMD5?: string,
  ) {
    return putUploadFile(
      this.fileWriter,
      this.bucket,
      key,
      filePath,
      sizeBytes,
      this.presignUsesStoredContentType ? validStorageContentType(contentType) : undefined,
      signal,
      contentMD5,
    );
  }

  async put(key: string, content: Buffer, contentType?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const mimeType = this.presignUsesStoredContentType
      ? validStorageContentType(contentType)
      : undefined;
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: content,
      ...(mimeType ? { ContentType: mimeType } : {}),
    });
    if (signal) await this.writeClient.send(command, { abortSignal: signal });
    else await this.writeClient.send(command);
  }

  /** 单次 PUT 由对象存储验证 Content-MD5。中断恢复时先核对同键对象，不重复传输已写完的原件。 */
  async archiveUpload(
    key: string,
    content: Buffer,
    signal: AbortSignal,
    contentType?: string,
  ): Promise<void> {
    const digest = await uploadDigest(content, 'md5');
    const target = { Bucket: this.bucket, Key: key };
    const verified = async () => {
      try {
        const result = await this.client.send(new HeadObjectCommand(target), {
          abortSignal: signal,
        });
        if (
          result.ContentLength !== content.byteLength ||
          result.ETag?.replaceAll('"', '').toLowerCase() !== digest.toString('hex')
        )
          throw new Error('uploaded object verification failed');
        return true;
      } catch (error) {
        if (isS3NotFound(error)) return false;
        throw error;
      }
    };
    if (await verified()) return;
    const mimeType = this.presignUsesStoredContentType
      ? validStorageContentType(contentType)
      : undefined;
    await this.writeClient.send(
      new PutObjectCommand({
        ...target,
        Body: content,
        ContentMD5: digest.toString('base64'),
        ...(mimeType ? { ContentType: mimeType } : {}),
      }),
      { abortSignal: signal },
    );
    if (!(await verified())) throw new Error('uploaded object verification failed');
  }

  async get(key: string) {
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      if (!response.Body) return undefined;
      const bytes = await response.Body.transformToByteArray();
      // SDK 已收集完整对象；直接使用该视图，避免再复制一个大文件。
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch (error) {
      if (isS3NotFound(error)) return undefined;
      throw error;
    }
  }

  /** 用 S3 HEAD 取得实际对象长度，不下载内容。 */
  async head(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ sizeBytes: number; contentType?: string } | undefined> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
        signal ? { abortSignal: signal } : undefined,
      );
      if (!Number.isSafeInteger(response.ContentLength) || response.ContentLength! < 0) {
        throw new Error('S3 object length is unavailable');
      }
      return {
        sizeBytes: response.ContentLength!,
        ...(response.ContentType ? { contentType: response.ContentType } : {}),
      };
    } catch (error) {
      if (isS3NotFound(error)) return undefined;
      throw error;
    }
  }

  /** 只读取请求的字节段，并校验对象存储返回的范围和长度。 */
  async open(
    key: string,
    range?: AssetByteRange,
    expectedSize?: number,
    signal?: AbortSignal,
  ): Promise<Readable | undefined> {
    signal?.throwIfAborted();
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
    });
    try {
      const response = await (signal
        ? this.client.send(command, { abortSignal: signal })
        : this.client.send(command));
      const body = response.Body;
      const expectedLength = range ? range.end - range.start + 1 : undefined;
      if (!(body instanceof Readable)) throw new Error('S3 object stream is unavailable');
      if (
        (range &&
          (response.$metadata.httpStatusCode !== 206 ||
            (expectedSize === undefined
              ? !new RegExp(`^bytes ${range.start}-${range.end}/[0-9]+$`).test(
                  response.ContentRange ?? '',
                )
              : response.ContentRange !== `bytes ${range.start}-${range.end}/${expectedSize}`) ||
            response.ContentLength !== expectedLength)) ||
        (!range &&
          (response.$metadata.httpStatusCode !== 200 ||
            (expectedSize !== undefined && response.ContentLength !== expectedSize)))
      ) {
        body.destroy();
        throw new Error('S3 object response does not match the requested range');
      }
      return body;
    } catch (error) {
      if (isS3NotFound(error)) return undefined;
      throw error;
    }
  }

  async delete(key: string, signal?: AbortSignal) {
    const command = new DeleteObjectCommand({ Bucket: this.bucket, Key: key });
    if (signal) await this.stagingCleanup.send(command, { abortSignal: signal });
    else await this.writeClient.send(command);
  }

  async deleteBatch(keys: readonly string[]): Promise<BlobDeleteFailure[]> {
    // 香港 OSS 按单个对象授权清理，避开批量删除的额外校验和要求。
    if (this.writer) return deleteBlobsIndividually(this, keys);
    const failures: BlobDeleteFailure[] = [];
    for (let offset = 0; offset < keys.length; offset += S3_DELETE_BATCH_SIZE) {
      const batch = keys.slice(offset, offset + S3_DELETE_BATCH_SIZE);
      try {
        const result = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }),
        );
        const errors = result.Errors ?? [];
        const errorsByKey = new Map(errors.map((error) => [error.Key, error]));
        const unidentifiedError = errors.find(({ Key }) => !Key || !batch.includes(Key));
        for (const key of batch) {
          const error = errorsByKey.get(key) ?? unidentifiedError;
          if (error) failures.push({ key, error });
        }
      } catch (error) {
        const detail = asRecord(error);
        const status = asRecord(detail?.$metadata)?.httpStatusCode;
        if (
          status === 405 ||
          status === 501 ||
          detail?.name === 'NotImplemented' ||
          detail?.name === 'UnsupportedOperation'
        ) {
          const fallbackFailures = await deleteBlobsIndividually(this, keys.slice(offset));
          return failures.concat(fallbackFailures);
        }
        for (const key of batch) failures.push({ key, error });
      }
    }
    return failures;
  }

  /** 使用 HEAD 选择新旧派生键，避免签名时下载预览；不掩盖权限或网络故障。 */
  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      if (isS3NotFound(error)) return false;
      throw error;
    }
  }

  /** 按前缀分页列举对象，供孤儿回收核对索引；只读，不修改任何对象。 */
  async *list(prefix: string): AsyncIterable<BlobObjectInfo> {
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ...(token ? { ContinuationToken: token } : {}),
        }),
      );
      for (const item of page.Contents ?? []) {
        if (!item.Key) continue;
        yield {
          key: item.Key,
          sizeBytes: item.Size ?? 0,
          ...(item.LastModified ? { lastModifiedMs: item.LastModified.getTime() } : {}),
        };
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
  }

  async createPresignedPutUrl(
    key: string,
    options: { expiresIn?: number; contentType?: string } = {},
  ): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ...(options.contentType ? { ContentType: options.contentType } : {}),
    });
    return getSignedUrl(this.writeClient, command, { expiresIn: options.expiresIn ?? 900 });
  }

  async createPresignedGetUrl(
    key: string,
    options: { expiresIn?: number; contentType?: string } = {},
  ): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      // 香港 OSS 拒绝在短期 GET 链接中覆盖响应 Content-Type。
      ...(!this.presignUsesStoredContentType && options.contentType
        ? { ResponseContentType: options.contentType }
        : {}),
    });
    return getSignedUrl(this.readSigner ?? this.client, command, {
      expiresIn: options.expiresIn ?? 300,
    });
  }
}

/** In-memory object storage for tests and local development. */
export class MemoryBlobStore implements BlobStore {
  private readonly blobs = new Map<string, Buffer>();

  async put(key: string, content: Buffer): Promise<void> {
    this.blobs.set(key, Buffer.from(content));
  }

  async get(key: string): Promise<Buffer | undefined> {
    const content = this.blobs.get(key);
    return content ? Buffer.from(content) : undefined;
  }

  /** 查询内存对象长度，不复制字节。 */
  async head(key: string): Promise<{ sizeBytes: number } | undefined> {
    const content = this.blobs.get(key);
    return content ? { sizeBytes: content.byteLength } : undefined;
  }

  /** 只复制返回的字节段，避免将底层可变 Buffer 暴露给响应流。 */
  async open(
    key: string,
    range?: AssetByteRange,
    _expectedSize?: number,
    signal?: AbortSignal,
  ): Promise<Readable | undefined> {
    signal?.throwIfAborted();
    const content = this.blobs.get(key);
    if (!content) return undefined;
    const selected = range ? content.subarray(range.start, range.end + 1) : content;
    return Readable.from([Buffer.from(selected)]);
  }

  async delete(key: string): Promise<void> {
    this.blobs.delete(key);
  }

  /**
   * 检查内存对象是否存在，不复制内容。
   * @returns 对象存在时返回 true，缺失时返回 false。
   */
  async exists(key: string): Promise<boolean> {
    return this.blobs.has(key);
  }
}

/** Filesystem-backed object storage constrained to a single root directory. */
export class FileSystemBlobStore implements BlobStore {
  private readonly root: string;

  constructor(rootDirectory: string) {
    if (!rootDirectory.trim()) throw new Error('blob store root directory is required');
    this.root = resolve(rootDirectory);
  }

  async put(key: string, content: Buffer): Promise<void> {
    const target = this.pathFor(key);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }

  /** 读取相对键；缺失或源文件下不可能存在的子路径返回 undefined，其它 I/O 错误继续抛出。 */
  async get(key: string): Promise<Buffer | undefined> {
    const target = this.pathFor(key);
    try {
      return await readFile(target);
    } catch (error) {
      if (isNodeError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
        return undefined;
      throw error;
    }
  }

  /** 查询普通文件的实际大小；目录与缺失路径均不作为对象。 */
  async head(key: string): Promise<{ sizeBytes: number } | undefined> {
    try {
      const info = await stat(this.pathFor(key));
      return info.isFile() ? { sizeBytes: info.size } : undefined;
    } catch (error) {
      if (isNodeError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
        return undefined;
      throw error;
    }
  }

  /** 打开文件句柄后才返回流，使打开阶段的缺失/权限错误仍可按正常响应处理。 */
  async open(
    key: string,
    range?: AssetByteRange,
    _expectedSize?: number,
    signal?: AbortSignal,
  ): Promise<Readable | undefined> {
    signal?.throwIfAborted();
    const handle = await openFile(this.pathFor(key), 'r').catch((error: unknown) => {
      if (isNodeError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))
        return undefined;
      throw error;
    });
    if (signal?.aborted) {
      await handle?.close();
      signal.throwIfAborted();
    }
    return handle?.createReadStream(range ? { start: range.start, end: range.end } : {});
  }

  async delete(key: string): Promise<void> {
    await rm(this.pathFor(key), { force: true });
  }

  /**
   * 只检查文件是否存在；目录和缺失路径均不作为可读对象。
   * @returns 普通文件存在时返回 true，目录或缺失路径返回 false。
   * @throws 路径越界、权限不足或其它文件系统错误。
   */
  async exists(key: string): Promise<boolean> {
    try {
      return (await stat(this.pathFor(key))).isFile();
    } catch (error) {
      if (isNodeError(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return false;
      throw error;
    }
  }

  protected pathFor(key: string): string {
    if (!key || isAbsolute(key)) throw new Error('blob key must be a relative path');
    const target = resolve(this.root, key);
    const fromRoot = relative(this.root, target);
    if (!fromRoot || fromRoot.startsWith(`..${sep}`) || fromRoot === '..') {
      throw new Error('blob key escapes the storage root');
    }
    return target;
  }
}

export { FileSystemBlobStore as LocalFileBlobStore };

export type StoredAsset = Asset & { content: Buffer };

/** 后台资源索引包含归属与时间字段；内容字节和对象存储键仍不公开。 */
export type ManagementAsset = Asset & {
  ownerId: string | null;
  projectId: string | null;
  createdAt: string;
  updatedAt: string;
  source: 'upload' | 'generated';
};

/** 资源权限判定只需归属索引，不应为了鉴权下载内容。 */
export type AssetOwnership = { ownerId: string | null; projectId: string | null };

export type CreateAssetInput = {
  /** 内部手动上传标志。会话在写入固定版本的同一事务中消费。 */
  localUpload?: { uploadId?: string; verifiedSha256?: string };
  /** 内部完成路径，摘要已经由路由对实际接收的内容复核。 */
  remoteUpload?: { uploadId: string; contentKey: string; verifiedSha256: string };
  /** 仅在进入持久化事务前响应上传取消。 */
  signal?: AbortSignal;
  name: string;
  mediaType: MediaType;
  mimeType: string;
  content: Buffer;
  tags?: string[];
  metadata?: Record<string, unknown>;
  derivatives?: Record<string, { mimeType: string; content: Buffer }>;
  /** Optional project binding; omitted assets are global to their owner. */
  projectId?: string;
  /** User scope for persistent stores; omitted for legacy service calls. */
  ownerId?: string;
};

export type UpdateAssetInput = { name?: string; tags?: string[] };

type CreateFileAssetInput = Omit<CreateAssetInput, 'content' | 'localUpload' | 'remoteUpload'> & {
  remoteUpload: NonNullable<CreateAssetInput['remoteUpload']>;
  filePath: string;
  contentMD5: string;
  sizeBytes: number;
  signal: AbortSignal;
};

export type CreateAssetVersionInput = {
  content: Buffer;
  metadata?: Record<string, unknown>;
};

export type AssetScope = {
  /** `null` explicitly selects global assets instead of omitting project scope. */
  projectId?: string | null;
  ownerId?: string;
};

export type AssetDeletionTarget = {
  id: string;
  scope: AssetScope;
  verifiedOwnership?: AssetOwnership & { projectOwnerId: string | null };
};

/** 指定源文件、固定版本或派生文件；version 与 derivative 不能同时提供。 */
export type AssetContentSelector = {
  version?: number;
  derivative?: string;
  /** 当前原件检查成功时回传该对象键，供同次请求的固定版检查复用。 */
  onExistingCurrentContent?: (contentKey: string) => void;
  /** 同次鉴权请求中已确认存在的当前原件键。 */
  checkedCurrentContentKey?: string;
  /** 内置存储可在固定版对象确认存在后回传同一条授权记录。 */
  onExistingVersion?: (version: AssetVersionRecord) => void;
};

/**
 * 资源索引查询条件。`list` 仍返回数组以兼容旧调用；分页参数只在
 * 任一提供时生效，调用方可通过 `count` 获取同一条件的总数。
 */
export type AssetListOptions = {
  query?: string;
  mediaType?: MediaType;
  status?: AssetStatus;
  /** 需要同时命中的标签；比较不区分大小写。 */
  tags?: readonly string[];
  /** 结果页，从 1 开始。 */
  page?: number;
  /** 每页数量，最大 200。 */
  pageSize?: number;
};

/**
 * 内部授权分页输入：调用方必须先确认 projectId 属于 ownerId；不接受客户端直接指定授权条件。
 * 项目资源允许同 owner 或历史空 owner，个人资源只允许该 owner 的全局资源。
 */
export type AuthorizedProjectAssetPageInput = { projectId: string; ownerId: string };

/** 资源列表的分页结果，供 API 层构造稳定的分页元数据。 */
export type AssetListPage = {
  assets: Asset[];
  page: number;
  pageSize: number;
  total: number;
};

/**
 * 将实际解析出的最新版本附加到公开资产元数据。
 *
 * `latestVersion` 是新客户端应读取的明确字段；`metadata.version` 保留
 * 对旧版资源提及编辑器的兼容。版本号始终来自资产版本索引，不能由
 * 用户提交的元数据覆盖。
 */
function withLatestAssetVersion<T extends Asset>(asset: T, latestVersion?: number): T {
  const metadata = asset.metadata ? { ...asset.metadata } : undefined;
  const metadataVersion = positiveVersion(metadata?.version);
  const resolvedVersion = latestVersion ?? asset.latestVersion ?? metadataVersion;
  if (resolvedVersion === undefined) {
    return (metadata ? { ...asset, metadata } : { ...asset }) as T;
  }
  return {
    ...asset,
    latestVersion: resolvedVersion,
    metadata: { ...(metadata ?? {}), version: resolvedVersion },
  } as T;
}

export type AssetAccessTokenPayload = {
  /** Canonical resource identifier, never a user-controlled URL. */
  resource: string;
  assetId: string;
  ownerId?: string;
  downloadFilename?: string;
  expiresAt: number;
};

/**
 * Creates a compact HMAC token for a single asset resource. The token is
 * intentionally independent from Bearer authentication so it can be used by
 * media tags and download clients after the issuing request has completed.
 */
export function createAssetAccessToken(payload: AssetAccessTokenPayload, secret: string): string {
  if (!secret.trim()) throw new Error('asset access token secret is required');
  const encodedPayload = encodeTokenPart(JSON.stringify(payload));
  const signature = signTokenPart(encodedPayload, secret);
  return `v1.${encodedPayload}.${signature}`;
}

export function verifyAssetAccessToken(
  token: string | undefined,
  secret: string,
  expectedResource: string,
  now = Date.now(),
): AssetAccessTokenPayload | undefined {
  if (!token || token.length > 16 * 1024 || !secret.trim()) return undefined;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return undefined;
  const [version, encodedPayload, signature] = parts;
  if (!version || !encodedPayload || !signature) return undefined;
  const expectedSignature = signTokenPart(encodedPayload, secret);
  const left = Buffer.from(signature);
  const right = Buffer.from(expectedSignature);
  if (left.length !== right.length || !timingSafeEqual(left, right)) return undefined;
  try {
    const parsed = JSON.parse(decodeTokenPart(encodedPayload)) as AssetAccessTokenPayload;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.resource !== expectedResource ||
      typeof parsed.assetId !== 'string' ||
      parsed.assetId.length === 0 ||
      !Number.isSafeInteger(parsed.expiresAt) ||
      parsed.expiresAt <= now
    ) {
      return undefined;
    }
    if (parsed.ownerId !== undefined && typeof parsed.ownerId !== 'string') return undefined;
    if (
      parsed.downloadFilename !== undefined &&
      (typeof parsed.downloadFilename !== 'string' ||
        parsed.downloadFilename.length === 0 ||
        parsed.downloadFilename.length > 255)
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function encodeTokenPart(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function decodeTokenPart(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf8');
}

function signTokenPart(encodedPayload: string, secret: string): string {
  return createHmac('sha256', secret).update(`v1.${encodedPayload}`).digest('base64url');
}

export type AssetVersionRecord = {
  id: string;
  assetId: string;
  version: number;
  sizeBytes: number;
  sha256?: string;
  contentKey: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
};

export type StoredAssetDerivative = {
  kind: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  content: Buffer;
  /** 写回该衍生图的生成器修订；上传/归档侧产出的历史预览没有此标记。 */
  generator?: string;
};

export type AssetBatchDeleteOptions = {
  /** 为 true 时仅删除非生成资源（用户上传文件），保留 `metadata.generated === true` 的生成资源。 */
  uploadsOnly?: boolean;
  /** 当 `uploadsOnly` 跳过某条存在的生成资源时回调其资产 ID。 */
  onRetained?: (assetId: string) => void;
};

export interface AssetStore {
  /** 仅用于已授权画布和历史结果。单查元数据行是否消失，归档、过期或无权访问不等于删除。 */
  missingStoredAssetIds?(ids: readonly string[]): Promise<string[]>;
  /**
   * 清除已过期的非管理员生成资源（管理员资源、无主历史资源与上传资源不清除）。
   * @returns 实际删除的资产数与失败重试数。
   */
  expireGeneratedAssets?(now?: number): Promise<AssetExpirationResult>;
  /**
   * 清理对象存储中没有资源行指向的孤儿对象（宽限期内新建的对象不处理）。
   * @returns 实际删除的对象数与字节数。
   */
  pruneOrphanAssets?(now?: number): Promise<AssetEvictionResult>;
  create(input: CreateAssetInput): Promise<StoredAsset>;
  /** 文件由本次请求持有，事务确认后仅返回公开元数据。 */
  createFromUploadFile?(input: CreateFileAssetInput): Promise<Asset>;
  list(scope?: AssetScope, options?: AssetListOptions): Promise<Asset[]>;
  /** 按授权范围的先后顺序去重分页；旧仓库未实现时，API 可继续使用 list/count。 */
  listPage?(scopes: readonly AssetScope[], options?: AssetListOptions): Promise<AssetListPage>;
  /** 内部能力：在分页和计数之前应用已核验项目的归属约束，不支持时由权限包装器回退。 */
  listAuthorizedProjectPage?(
    input: AuthorizedProjectAssetPageInput,
    options?: AssetListOptions,
  ): Promise<AssetListPage>;
  /** 仅返回已授权的当前项目，不包含个人资源。旧适配器继续走逐项校验。 */
  listAuthorizedProjectOnlyPage?(
    input: AuthorizedProjectAssetPageInput,
    options?: AssetListOptions,
  ): Promise<AssetListPage>;
  /** 管理与个人资源库共享的元数据索引，不读取对象内容。 */
  listManagement?(scope?: AssetScope): Promise<ManagementAsset[]>;
  /** 定点读取归属以检查历史资源和项目之间的冲突。 */
  getOwnership?(id: string): Promise<AssetOwnership | undefined>;
  /** 批量定点读取归属索引，避免多引用画布逐项 N+1 查库。 */
  getOwnershipMany?(ids: readonly string[]): Promise<Map<string, AssetOwnership>>;
  /** Optional optimized count; callers must fall back to `list` when absent. */
  count?(
    scope?: AssetScope,
    options?: Omit<AssetListOptions, 'page' | 'pageSize'>,
  ): Promise<number>;
  /**
   * 读取公开元数据但不读取对象字节；旧适配器可省略并由调用方回退到 get。
   * @returns 资源存在且获授权时返回元数据，资源缺失或未授权时返回 undefined。
   * @throws 元数据查询失败时保留底层错误。
   */
  getMetadata?(id: string, scope?: AssetScope): Promise<Asset | undefined>;
  /** 批量读取公开元数据但不读取对象字节；仅返回存在、未过期且获授权的资产。 */
  getMetadataMany?(ids: readonly string[], scope?: AssetScope): Promise<Map<string, Asset>>;
  /**
   * 检查授权范围内的目标对象是否存在，但不返回对象字节。
   * @returns 资源及目标对象存在时返回 true；缺失、未授权或选择器冲突时返回 false。
   * @throws 对象存储权限、网络或其它存在性检查错误。
   */
  hasContent?(id: string, selector?: AssetContentSelector, scope?: AssetScope): Promise<boolean>;
  get(id: string, scope?: AssetScope): Promise<StoredAsset | undefined>;
  /**
   * 读取授权范围内当前源对象的实际长度，延迟到 GET 才打开流。
   * @param id 资源 ID。
   * @param scope 资源归属范围；未授权时不读取对象。
   * @returns 当前内容源，资源或对象缺失时返回 undefined；旧适配器可省略并回退到 get。
   * @throws 元数据或对象存储查询失败时保留底层错误。
   */
  getContentSource?(id: string, scope?: AssetScope): Promise<AssetContentSource | undefined>;
  delete(id: string, scope?: AssetScope): Promise<boolean>;
  deleteBatch?(
    targets: readonly AssetDeletionTarget[],
    options?: AssetBatchDeleteOptions,
  ): Promise<string[]>;
  createVersion(
    assetId: string,
    input: CreateAssetVersionInput,
    scope?: AssetScope,
  ): Promise<AssetVersionRecord | undefined>;
  listVersions(assetId: string, scope?: AssetScope): Promise<AssetVersionRecord[]>;
  /** 批量读取已授权资产的版本记录；已授权但无版本的资产映射为空数组。 */
  listVersionsMany?(
    ids: readonly string[],
    scope?: AssetScope,
  ): Promise<Map<string, AssetVersionRecord[]>>;
  getVersionContent(
    assetId: string,
    version: number,
    scope?: AssetScope,
  ): Promise<Buffer | undefined>;
  /** 读取固定版本的实际对象长度，并延迟到 GET 才打开内容流；旧适配器可省略。 */
  getVersionContentSource?(
    assetId: string,
    version: number,
    scope?: AssetScope,
  ): Promise<AssetContentSource | undefined>;
  getVideoPreviewSource?(
    assetId: string,
    version: number,
    scope?: AssetScope,
  ): Promise<VideoPreviewSource | undefined>;
  getDerivative(
    id: string,
    kind: string,
    scope?: AssetScope,
  ): Promise<StoredAssetDerivative | undefined>;
  /** Atomically read a current-version derivative only when the asset still matches version. */
  getDerivativeForVersion?(
    id: string,
    kind: string,
    version: number,
    scope?: AssetScope,
  ): Promise<StoredAssetDerivative | undefined>;
  /**
   * 写回可重建的旁路预览字节，供缓存失效后直接复用；旧适配器可省略。
   * @returns 写入后返回派生记录；资源缺失、越权、到期或种类非法时返回 undefined。
   * @throws 对象存储或元数据写入失败时保留底层错误，调用方决定是否降级。
   */
  putDerivative?(
    id: string,
    kind: string,
    input: { mimeType: string; content: Buffer; generator?: string },
    scope?: AssetScope,
  ): Promise<StoredAssetDerivative | undefined>;
  update(id: string, input: UpdateAssetInput, scope?: AssetScope): Promise<StoredAsset | undefined>;
  setArchived(id: string, archived: boolean, scope?: AssetScope): Promise<StoredAsset | undefined>;
  createPresignedGetUrl?(
    id: string,
    options: { version?: number; derivative?: string; expiresIn: number },
    scope?: AssetScope,
  ): Promise<string | undefined>;
}

/** Volatile asset store used when DATABASE_URL is not configured. */
export class MemoryAssetStore implements AssetStore {
  private readonly assets = new Map<string, StoredAsset>();
  // 内存仓库重启后不能从空索引推断持久化画布上的素材被删除。
  private readonly deletedIds = new Set<string>();
  private readonly projects = new Map<string, string | undefined>();
  private readonly owners = new Map<string, string | undefined>();
  /** 内存资源管理索引的真实创建/更新时间，测试与数据库行为保持一致。 */
  private readonly assetTimes = new Map<string, { createdAt: string; updatedAt: string }>();
  private readonly derivatives = new Map<string, Map<string, StoredAssetDerivative>>();
  /** Version identity for current-only poster reads; legacy getDerivative stays unchanged. */
  private readonly derivativeVersions = new Map<string, Map<string, number>>();
  private readonly versions = new Map<
    string,
    Map<number, AssetVersionRecord & { content: Buffer }>
  >();
  private isAdminOwnerChecker?: (ownerId: string) => boolean | Promise<boolean>;

  constructor(options: { isAdminOwner?: (ownerId: string) => boolean | Promise<boolean> } = {}) {
    this.isAdminOwnerChecker = options.isAdminOwner;
  }

  async missingStoredAssetIds(ids: readonly string[]): Promise<string[]> {
    return ids.filter((id) => this.deletedIds.has(id));
  }

  /** 允许 buildApp 挂载 authStore 角色查询，不破坏无参构造调用。 */
  setAdminOwnerChecker(checker: (ownerId: string) => boolean | Promise<boolean>): void {
    this.isAdminOwnerChecker = checker;
  }

  private async isAdminOwner(ownerId: string | undefined): Promise<boolean> {
    if (!ownerId || !this.isAdminOwnerChecker) return false;
    return Boolean(await this.isAdminOwnerChecker(ownerId));
  }

  private async isExpiredMemoryAsset(id: string, now = Date.now()): Promise<boolean> {
    const asset = this.assets.get(id);
    if (!asset || !isGeneratedAsset(asset.metadata)) return false;
    const ownerId = this.owners.get(id);
    if (!ownerId) return false;
    const ownerIsAdmin = await this.isAdminOwner(ownerId);
    if (ownerIsAdmin) return false;
    return isGeneratedAssetExpired({
      metadata: asset.metadata,
      createdAt: this.assetTimes.get(id)?.createdAt,
      ownerIsAdmin: false,
      now,
    });
  }

  private async projectMemoryAsset<T extends { id: string; metadata?: Record<string, unknown> }>(
    asset: T,
  ): Promise<T> {
    const ownerId = this.owners.get(asset.id);
    const ownerIsAdmin = await this.isAdminOwner(ownerId);
    const projected = projectAssetRetentionMetadata({
      metadata: asset.metadata,
      createdAt: this.assetTimes.get(asset.id)?.createdAt,
      ownerIsAdmin,
    });
    if (projected === asset.metadata) return asset;
    if (projected === undefined) {
      const next = { ...asset };
      delete next.metadata;
      return next;
    }
    return { ...asset, metadata: projected };
  }

  async expireGeneratedAssets(now = Date.now()): Promise<AssetExpirationResult> {
    let deleted = 0;
    const candidateIds = Array.from(this.assets.keys());
    for (const id of candidateIds) {
      if (!(await this.isExpiredMemoryAsset(id, now))) continue;
      this.assets.delete(id);
      this.deletedIds.add(id);
      this.projects.delete(id);
      this.owners.delete(id);
      this.assetTimes.delete(id);
      this.versions.delete(id);
      this.derivatives.delete(id);
      this.derivativeVersions.delete(id);
      deleted++;
    }
    return { deleted, failed: 0 };
  }

  async create(input: CreateAssetInput): Promise<StoredAsset> {
    const id = `asset_${randomUUID()}`;
    const derivatives = mapDerivativeInputs(id, input.derivatives);
    if (derivatives.length > 0) {
      this.derivatives.set(
        id,
        new Map(derivatives.map((derivative) => [derivative.kind, derivative])),
      );
      this.derivativeVersions.set(
        id,
        new Map(derivatives.map((derivative) => [derivative.kind, 1])),
      );
    }
    const derivedMetadata = metadataWithDerivatives(input.metadata, derivatives, id);
    const assetMetadata = withLatestVersionMetadata(derivedMetadata, 1);
    const asset: StoredAsset = {
      id,
      name: input.name,
      mediaType: input.mediaType,
      mimeType: input.mimeType,
      sizeBytes: input.content.byteLength,
      sha256: sha256(input.content),
      status: 'ready',
      contentUrl: `/v1/assets/${id}/content`,
      tags: input.tags ?? [],
      latestVersion: 1,
      ...(assetMetadata ? { metadata: assetMetadata } : {}),
      content: Buffer.from(input.content),
    };
    this.assets.set(id, asset);
    this.projects.set(id, input.projectId);
    this.owners.set(id, input.ownerId);
    const createdAt = new Date().toISOString();
    this.assetTimes.set(id, { createdAt, updatedAt: createdAt });
    this.versions.set(
      id,
      new Map([
        [
          1,
          {
            id: `${id}_version_1`,
            assetId: id,
            version: 1,
            sizeBytes: input.content.byteLength,
            sha256: asset.sha256,
            contentKey: `memory/${id}/v1`,
            ...(input.metadata ? { metadata: input.metadata } : {}),
            createdAt,
            content: Buffer.from(input.content),
          },
        ],
      ]),
    );
    return { ...asset, content: Buffer.from(asset.content) };
  }

  async list(scope: AssetScope = {}, options: AssetListOptions = {}): Promise<Asset[]> {
    const candidates = Array.from(this.assets.values())
      .filter((asset) => this.matchesScope(asset.id, scope))
      .filter((asset) => matchesAssetListOptions(asset, options));
    const filtered: Asset[] = [];
    for (const { content: _content, ...asset } of candidates) {
      if (await this.isExpiredMemoryAsset(asset.id)) continue;
      const projected = await this.projectMemoryAsset(
        withLatestAssetVersion(asset, this.latestVersionFor(asset.id)),
      );
      filtered.push(projected);
    }
    return paginateAssets(filtered, options);
  }

  /** 保留内存仓库的插入顺序，并在范围合并去重后计算总数和分页。 */
  async listPage(
    scopes: readonly AssetScope[],
    options: AssetListOptions = {},
  ): Promise<AssetListPage> {
    const { page, pageSize } = assetPageOptions(options);
    const { page: _page, pageSize: _pageSize, ...filters } = options;
    const lists = await Promise.all(scopes.map((scope) => this.list(scope, filters)));
    const assets = [...new Map(lists.flat().map((asset) => [asset.id, asset])).values()];
    return {
      assets: paginateAssets(assets, { page, pageSize }),
      total: assets.length,
      page,
      pageSize,
    };
  }

  /** 已核验项目的归属条件先过滤再分页；保持项目优先、范围内插入顺序和版本字段。 */
  async listAuthorizedProjectPage(
    input: AuthorizedProjectAssetPageInput,
    options: AssetListOptions = {},
  ): Promise<AssetListPage> {
    assertAuthorizedProjectPageInput(input);
    const { page, pageSize } = assetPageOptions(options);
    const candidates = Array.from(this.assets.values());
    const projectAssets = candidates.filter((asset) => {
      const ownerId = this.owners.get(asset.id);
      return (
        this.matchesScope(asset.id, { projectId: input.projectId }) &&
        (!ownerId || ownerId === input.ownerId) &&
        matchesAssetListOptions(asset, options)
      );
    });
    const personalAssets = candidates.filter(
      (asset) =>
        this.matchesScope(asset.id, { projectId: null, ownerId: input.ownerId }) &&
        matchesAssetListOptions(asset, options),
    );
    const start = (page - 1) * pageSize;
    const merged: Asset[] = [];
    for (const { content: _content, ...asset } of [...projectAssets, ...personalAssets]) {
      if (await this.isExpiredMemoryAsset(asset.id)) continue;
      merged.push(
        await this.projectMemoryAsset(
          withLatestAssetVersion(asset, this.latestVersionFor(asset.id)),
        ),
      );
    }
    return {
      assets: merged.slice(start, start + pageSize),
      total: merged.length,
      page,
      pageSize,
    };
  }

  /** 将私有归属索引与资源元数据合并，不返回资源内容。 */
  async listManagement(scope: AssetScope = {}): Promise<ManagementAsset[]> {
    return (await this.list(scope)).map((asset) => ({
      ...asset,
      ownerId: this.owners.get(asset.id) ?? null,
      projectId: this.projects.get(asset.id) ?? null,
      ...this.assetTimes.get(asset.id)!,
      source: asset.metadata?.runId ? 'generated' : 'upload',
    }));
  }
  /** 返回内存归属索引，不读取内容字节。 */
  async getOwnership(id: string): Promise<AssetOwnership | undefined> {
    return this.assets.has(id)
      ? { ownerId: this.owners.get(id) ?? null, projectId: this.projects.get(id) ?? null }
      : undefined;
  }

  async count(
    scope: AssetScope = {},
    options: Omit<AssetListOptions, 'page' | 'pageSize'> = {},
  ): Promise<number> {
    const candidates = Array.from(this.assets.values())
      .filter((asset) => this.matchesScope(asset.id, scope))
      .filter((asset) => matchesAssetListOptions(asset, options));
    let total = 0;
    for (const asset of candidates) {
      if (!(await this.isExpiredMemoryAsset(asset.id))) total++;
    }
    return total;
  }

  async get(id: string, scope: AssetScope = {}): Promise<StoredAsset | undefined> {
    const asset = this.assets.get(id);
    if (!asset || !this.matchesScope(id, scope) || (await this.isExpiredMemoryAsset(id)))
      return undefined;
    return this.projectMemoryAsset(
      withLatestAssetVersion(
        { ...asset, content: Buffer.from(asset.content) },
        this.latestVersionFor(id),
      ),
    );
  }

  /** 读取当前内存对象的长度；HEAD 不复制内容，打开流时确认该对象仍是当前内容。 */
  async getContentSource(
    id: string,
    scope: AssetScope = {},
  ): Promise<AssetContentSource | undefined> {
    const asset = this.assets.get(id);
    if (!asset || !this.matchesScope(id, scope) || (await this.isExpiredMemoryAsset(id)))
      return undefined;
    return {
      sizeBytes: asset.content.byteLength,
      open: async (range, signal) => {
        signal?.throwIfAborted();
        if (this.assets.get(id) !== asset || (await this.isExpiredMemoryAsset(id)))
          return undefined;
        signal?.throwIfAborted();
        const content = range ? asset.content.subarray(range.start, range.end + 1) : asset.content;
        return Readable.from([Buffer.from(content)]);
      },
    };
  }

  /**
   * 返回授权范围内的内存资源元数据，不复制内容字节。
   * @returns 资源存在且获授权时返回元数据，否则返回 undefined。
   */
  async getMetadata(id: string, scope: AssetScope = {}): Promise<Asset | undefined> {
    const asset = this.assets.get(id);
    if (!asset || !this.matchesScope(id, scope) || (await this.isExpiredMemoryAsset(id)))
      return undefined;
    const { content: _content, ...metadata } = asset;
    return this.projectMemoryAsset(withLatestAssetVersion(metadata, this.latestVersionFor(id)));
  }

  /**
   * 检查授权范围内的内存源文件、固定版本或派生文件是否存在。
   * @returns 资源及所选内容存在时返回 true；缺失、未授权或选择器冲突时返回 false。
   */
  async hasContent(
    id: string,
    selector: AssetContentSelector = {},
    scope: AssetScope = {},
  ): Promise<boolean> {
    if (!this.assets.has(id) || !this.matchesScope(id, scope)) return false;
    if (selector.version !== undefined && selector.derivative !== undefined) return false;
    if (selector.version !== undefined)
      return this.versions.get(id)?.has(selector.version) ?? false;
    if (selector.derivative !== undefined) {
      return (
        isSafeDerivativeKind(selector.derivative) &&
        (this.derivatives.get(id)?.has(selector.derivative) ?? false)
      );
    }
    return true;
  }

  async delete(id: string, scope: AssetScope = {}): Promise<boolean> {
    if (!this.assets.has(id) || !this.matchesScope(id, scope)) return false;
    this.assets.delete(id);
    this.deletedIds.add(id);
    this.projects.delete(id);
    this.owners.delete(id);
    this.assetTimes.delete(id);
    this.versions.delete(id);
    this.derivatives.delete(id);
    this.derivativeVersions.delete(id);
    return true;
  }

  async createVersion(
    assetId: string,
    input: CreateAssetVersionInput,
    scope: AssetScope = {},
  ): Promise<AssetVersionRecord | undefined> {
    const asset = this.assets.get(assetId);
    if (!asset || !this.matchesScope(assetId, scope)) return undefined;
    const versionMap = this.versions.get(assetId) ?? new Map();
    const version = Math.max(0, ...versionMap.keys()) + 1;
    const createdAt = new Date().toISOString();
    const record = {
      id: `${assetId}_version_${version}`,
      assetId,
      version,
      sizeBytes: input.content.byteLength,
      sha256: sha256(input.content),
      contentKey: `memory/${assetId}/v${version}`,
      ...(input.metadata ? { metadata: input.metadata } : {}),
      createdAt,
      content: Buffer.from(input.content),
    } satisfies AssetVersionRecord & { content: Buffer };
    versionMap.set(version, record);
    this.versions.set(assetId, versionMap);
    this.assets.set(assetId, {
      ...asset,
      sizeBytes: record.sizeBytes,
      sha256: record.sha256,
      contentUrl: `/v1/assets/${assetId}/content`,
      latestVersion: version,
      metadata: withLatestVersionMetadata(asset.metadata, version),
      content: Buffer.from(input.content),
    });
    const times = this.assetTimes.get(assetId);
    if (times) times.updatedAt = new Date().toISOString();
    const { content: _content, ...publicRecord } = record;
    return publicRecord;
  }

  async listVersions(assetId: string, scope: AssetScope = {}): Promise<AssetVersionRecord[]> {
    if (!this.assets.has(assetId) || !this.matchesScope(assetId, scope)) return [];
    return [...(this.versions.get(assetId)?.values() ?? [])]
      .sort((left, right) => left.version - right.version)
      .map(({ content: _content, ...record }) => record);
  }

  async getVersionContent(
    assetId: string,
    version: number,
    scope: AssetScope = {},
  ): Promise<Buffer | undefined> {
    if (
      !this.assets.has(assetId) ||
      !this.matchesScope(assetId, scope) ||
      (await this.isExpiredMemoryAsset(assetId))
    )
      return undefined;
    const record = this.versions.get(assetId)?.get(version);
    return record ? Buffer.from(record.content) : undefined;
  }

  /** 保留固定版本身份，HEAD 查询不复制内存内容。 */
  async getVersionContentSource(
    assetId: string,
    version: number,
    scope: AssetScope = {},
  ): Promise<AssetContentSource | undefined> {
    if (
      !this.assets.has(assetId) ||
      !this.matchesScope(assetId, scope) ||
      (await this.isExpiredMemoryAsset(assetId))
    )
      return undefined;
    const record = this.versions.get(assetId)?.get(version);
    if (!record) return undefined;
    return {
      sizeBytes: record.content.byteLength,
      open: async (range, signal) => {
        signal?.throwIfAborted();
        if (
          this.versions.get(assetId)?.get(version) !== record ||
          (await this.isExpiredMemoryAsset(assetId))
        )
          return undefined;
        signal?.throwIfAborted();
        const content = range
          ? record.content.subarray(range.start, range.end + 1)
          : record.content;
        return Readable.from([Buffer.from(content)]);
      },
    };
  }

  async getDerivative(
    id: string,
    kind: string,
    scope: AssetScope = {},
  ): Promise<StoredAssetDerivative | undefined> {
    if (!this.matchesScope(id, scope) || (await this.isExpiredMemoryAsset(id))) return undefined;
    const derivative = this.derivatives.get(id)?.get(kind);
    return derivative ? { ...derivative, content: Buffer.from(derivative.content) } : undefined;
  }

  async getDerivativeForVersion(
    id: string,
    kind: string,
    version: number,
    scope: AssetScope = {},
  ): Promise<StoredAssetDerivative | undefined> {
    if (
      !Number.isSafeInteger(version) ||
      version < 1 ||
      !isSafeDerivativeKind(kind) ||
      !this.matchesScope(id, scope) ||
      (await this.isExpiredMemoryAsset(id)) ||
      this.latestVersionFor(id) !== version
    )
      return undefined;
    const derivative = this.derivatives.get(id)?.get(kind);
    if (this.derivativeVersions.get(id)?.get(kind) !== version) return undefined;
    return derivative ? { ...derivative, content: Buffer.from(derivative.content) } : undefined;
  }

  async putDerivative(
    id: string,
    kind: string,
    input: { mimeType: string; content: Buffer; generator?: string },
    scope: AssetScope = {},
  ): Promise<StoredAssetDerivative | undefined> {
    const asset = this.assets.get(id);
    if (
      !asset ||
      !this.matchesScope(id, scope) ||
      !isSafeDerivativeKind(kind) ||
      input.content.byteLength === 0
    )
      return undefined;
    const derivative: StoredAssetDerivative = {
      kind,
      mimeType: input.mimeType,
      sizeBytes: input.content.byteLength,
      sha256: sha256(input.content),
      content: Buffer.from(input.content),
      ...(input.generator ? { generator: input.generator } : {}),
    };
    const byKind = this.derivatives.get(id) ?? new Map<string, StoredAssetDerivative>();
    byKind.set(kind, derivative);
    this.derivatives.set(id, byKind);
    const derivativeVersions = this.derivativeVersions.get(id) ?? new Map<string, number>();
    const latestVersion = this.latestVersionFor(id);
    if (latestVersion !== undefined) derivativeVersions.set(kind, latestVersion);
    this.derivativeVersions.set(id, derivativeVersions);
    this.assets.set(id, {
      ...asset,
      metadata: {
        ...(asset.metadata ?? {}),
        derivatives: {
          ...(asRecord(asRecord(asset.metadata)?.derivatives) ?? {}),
          [kind]: derivativeDescriptor(id, derivative),
        },
      },
    });
    const times = this.assetTimes.get(id);
    if (times) times.updatedAt = new Date().toISOString();
    return { ...derivative, content: Buffer.from(derivative.content) };
  }

  async update(
    id: string,
    input: UpdateAssetInput,
    scope: AssetScope = {},
  ): Promise<StoredAsset | undefined> {
    const asset = this.assets.get(id);
    if (!asset || !this.matchesScope(id, scope)) return undefined;
    const next: StoredAsset = {
      ...asset,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.tags === undefined ? {} : { tags: input.tags }),
    };
    this.assets.set(id, next);
    const times = this.assetTimes.get(id);
    if (times) times.updatedAt = new Date().toISOString();
    return { ...next, content: Buffer.from(next.content) };
  }

  async setArchived(
    id: string,
    archived: boolean,
    scope: AssetScope = {},
  ): Promise<StoredAsset | undefined> {
    const asset = this.assets.get(id);
    if (!asset || !this.matchesScope(id, scope)) return undefined;
    const next: StoredAsset = {
      ...asset,
      status: archived ? 'archived' : 'ready',
      ...(archived ? { archivedAt: new Date().toISOString() } : { archivedAt: undefined }),
    };
    this.assets.set(id, next);
    const times = this.assetTimes.get(id);
    if (times) times.updatedAt = new Date().toISOString();
    return { ...next, content: Buffer.from(next.content) };
  }

  private matchesScope(id: string, scope: AssetScope): boolean {
    if (scope.projectId !== undefined && (this.projects.get(id) ?? null) !== scope.projectId) {
      return false;
    }
    if (scope.ownerId && this.owners.get(id) !== scope.ownerId) return false;
    return true;
  }

  private latestVersionFor(assetId: string): number | undefined {
    const versions = this.versions.get(assetId);
    if (!versions || versions.size === 0) return undefined;
    return Math.max(...versions.keys());
  }
}

export type PrismaAssetStoreOptions = {
  localUploads?: LocalUploadVolume;
  blobStore?: BlobStore;
  resultMediaCache?: ResultMediaCache;
  /** 删除资产时一并清理辅助对象存储及本地遗留副本。 */
  secondaryBlobStores?: readonly BlobDeletionStore[];
  projectId?: string;
  ownerId?: string;
  keyPrefix?: string;
  /** 新写入按媒体分类，已有资产和版本始终从各行的 contentKey 读取。 */
  mediaKeyLayout?: boolean;
  contentUrl?: (assetId: string) => string;
};

/** PostgreSQL-backed metadata with bytes stored behind BlobStore. */
export class PrismaAssetStore implements AssetStore {
  private readonly localUploads?: LocalUploadVolume;
  private readonly blobStore: BlobStore;
  private readonly primaryBlobStore: BlobStore;
  private readonly resultMediaCache?: ResultMediaCache;
  private readonly secondaryBlobStores: readonly BlobDeletionStore[];
  private readonly projectId?: string;
  private readonly ownerId?: string;
  private readonly keyPrefix: string;
  private readonly mediaKeyLayout: boolean;
  private readonly contentUrl: (assetId: string) => string;

  canConsumeSession(session: { usesDatabase(client: PrismaClient): boolean }): boolean {
    return session.usesDatabase(this.prisma);
  }

  get supportsUploadFile() {
    return !!this.primaryBlobStore.putFile;
  }

  async missingStoredAssetIds(ids: readonly string[]): Promise<string[]> {
    // 导入的旧画布也可能含非数据库 ID，不能把它们传给 UUID 列。
    const candidates = ids.filter((id) =>
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id),
    );
    if (!candidates.length) return [];
    const rows = await this.prisma.asset.findMany({
      where: { id: { in: candidates } },
      select: { id: true },
    });
    const existing = new Set(rows.map((row) => row.id.toLowerCase()));
    return candidates.filter((id) => !existing.has(id.toLowerCase()));
  }

  constructor(
    private readonly prisma: PrismaClient,
    optionsOrBlobStore: PrismaAssetStoreOptions | BlobStore = {},
  ) {
    const options = isBlobStore(optionsOrBlobStore)
      ? { blobStore: optionsOrBlobStore }
      : optionsOrBlobStore;
    this.localUploads = options.localUploads;
    this.resultMediaCache = options.resultMediaCache;
    this.primaryBlobStore = options.blobStore ?? new MemoryBlobStore();
    this.blobStore = this.localUploads?.readThrough(this.primaryBlobStore) ?? this.primaryBlobStore;
    this.secondaryBlobStores = [
      ...(options.secondaryBlobStores ?? []),
      ...(this.localUploads ? [this.localUploads.objects] : []),
    ];
    this.projectId = options.projectId;
    this.ownerId = options.ownerId;
    this.keyPrefix = trimPrefix(options.keyPrefix ?? 'assets');
    this.mediaKeyLayout = options.mediaKeyLayout ?? false;
    this.contentUrl = options.contentUrl ?? ((assetId) => `/v1/assets/${assetId}/content`);
  }

  /**
   * 自动清除到期的非管理员生成资源，默认保留 21 天（管理员、上传与无主历史资源绝不删除）。
   * 单条删除失败计入 failed，不中断其余到期项清理。
   */
  async expireGeneratedAssets(now = Date.now()): Promise<AssetExpirationResult> {
    const result: AssetExpirationResult = { deleted: 0, failed: 0 };
    let cursor: string | undefined;
    while (true) {
      const rows = await this.prisma.asset.findMany({
        where: {
          ...(cursor ? { id: { gt: cursor } } : {}),
          metadata: { path: ['generated'], equals: true },
          owner: { is: { role: { not: 'ADMIN' } } },
        },
        orderBy: { id: 'asc' },
        take: EVICTION_PAGE_SIZE,
        select: {
          id: true,
          contentKey: true,
          metadata: true,
          createdAt: true,
        },
      });
      for (const row of rows) {
        const expiresAt = resolveGeneratedAssetExpiresAt({
          metadata: asRecord(row.metadata),
          createdAt: row.createdAt,
          ownerIsAdmin: false,
        });
        if (expiresAt === undefined || expiresAt > now) continue;
        try {
          await this.deleteRowAndObjects(row.id, row);
          result.deleted++;
        } catch (error) {
          result.failed++;
          console.warn('[asset] 到期生成资源清理失败，将自动重试', { assetId: row.id }, error);
        }
      }
      if (rows.length < EVICTION_PAGE_SIZE) break;
      cursor = rows[rows.length - 1]!.id;
    }
    return result;
  }

  /**
   * 删除对象存储中没有资源行指向的孤儿对象。
   * 只处理超过宽限期的对象，避免误删「刚写完字节、事务尚未提交」的资源。
   * @param now 判定时刻，宽限期与测试都以此为准。
   * @returns 实际删除的对象数与字节数；不支持列举的存储直接返回 0。
   */
  async pruneOrphanAssets(now = Date.now()): Promise<AssetEvictionResult> {
    const result: AssetEvictionResult = { evicted: 0, bytes: 0 };
    if (typeof this.blobStore.list !== 'function') return result;
    const keep = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const rows = await this.prisma.asset.findMany({
        ...(cursor ? { where: { id: { gt: cursor } } } : {}),
        orderBy: { id: 'asc' },
        take: EVICTION_PAGE_SIZE,
        select: { id: true, contentKey: true },
      });
      for (const row of rows) {
        for (const key of this.managedKeys(row.contentKey)) keep.add(key);
      }
      if (rows.length < EVICTION_PAGE_SIZE) break;
      cursor = rows[rows.length - 1]!.id;
    }
    let versionCursor: string | undefined;
    while (true) {
      const versions = await this.prisma.assetVersion.findMany({
        ...(versionCursor ? { where: { id: { gt: versionCursor } } } : {}),
        orderBy: { id: 'asc' },
        take: EVICTION_PAGE_SIZE,
        select: { id: true, contentKey: true },
      });
      for (const row of versions) for (const key of this.managedKeys(row.contentKey)) keep.add(key);
      if (versions.length < EVICTION_PAGE_SIZE) break;
      versionCursor = versions[versions.length - 1]!.id;
    }
    // 带尾部斜杠，避免把前缀相同但不同目录的对象（如 assets-old/）当成受管对象。
    for await (const object of this.blobStore.list(`${this.keyPrefix}/`)) {
      if (keep.has(object.key)) continue;
      if (object.lastModifiedMs === undefined) continue;
      if (now - object.lastModifiedMs < ORPHAN_GRACE_MS) continue;
      try {
        await this.blobStore.delete(object.key);
        result.evicted++;
        result.bytes += object.sizeBytes;
      } catch (error) {
        console.warn('[asset] 孤儿对象删除失败，将在下次回收时重试', object.key, error);
      }
    }
    return result;
  }

  /** 把内容键展开为受管键集合：主键、两种派生键布局与元数据登记的派生类型。 */
  private managedKeys(contentKey: string, metadata?: unknown): string[] {
    const keys = new Set<string>([contentKey, this.derivativeKey(contentKey, 'preview')]);
    const kinds = new Set<string>(['thumbnail', 'poster', 'waveform', 'final_frame']);
    const recordedDerivatives = asRecord(asRecord(metadata)?.derivatives);
    if (recordedDerivatives) {
      for (const kind of Object.keys(recordedDerivatives)) {
        if (isSafeDerivativeKind(kind)) kinds.add(kind);
      }
    }
    for (const kind of kinds) {
      for (const key of this.derivativeReadKeys(contentKey, kind)) keys.add(key);
    }
    return [...keys];
  }

  /** 创建源资源、版本和旁路预览；失败时只清理本次新键，不触碰旧布局对象。 */
  async create(input: CreateAssetInput): Promise<StoredAsset> {
    const asset = await this.persistAsset(input);
    return {
      ...asset,
      content: input.localUpload || input.remoteUpload ? input.content : Buffer.from(input.content),
    };
  }

  async createFromUploadFile(input: CreateFileAssetInput): Promise<Asset> {
    if (!this.supportsUploadFile) throw new Error('file upload storage is unavailable');
    return this.persistAsset(input);
  }

  private async persistAsset(input: CreateAssetInput | CreateFileAssetInput): Promise<Asset> {
    const id = randomUUID();
    // 分阶段上传的 complete 刚刚完整复核过会话摘要，multipart 则在此计算。
    const local = 'localUpload' in input ? input.localUpload : undefined;
    const upload = local ?? input.remoteUpload;
    const { signal } = input;
    signal?.throwIfAborted();
    const sizeBytes = 'content' in input ? input.content.byteLength : input.sizeBytes;
    const hash =
      'content' in input
        ? (upload?.verifiedSha256 ?? (await uploadDigest(input.content, 'sha256')).toString('hex'))
        : input.remoteUpload.verifiedSha256;
    const contentKey = this.versionKey(id, 1, input.mediaType);
    const derivatives = mapDerivativeInputs(id, input.derivatives);
    const derivedMetadata = metadataWithDerivatives(input.metadata, derivatives, id);
    const assetMetadata = withLatestVersionMetadata(derivedMetadata, 1);
    let readyToCommit = false;
    try {
      if ('filePath' in input) {
        await this.primaryBlobStore.putFile!(
          contentKey,
          input.filePath,
          input.sizeBytes,
          input.mimeType,
          input.signal,
          input.contentMD5,
        );
      } else if (input.localUpload) {
        if (!this.localUploads || derivatives.length) throw new Error('invalid local upload');
        await this.localUploads.stage(id, contentKey, input.content, input.localUpload.uploadId);
      } else {
        if (signal) await this.blobStore.put(contentKey, input.content, input.mimeType, signal);
        else await this.blobStore.put(contentKey, input.content, input.mimeType);
      }
      for (const derivative of derivatives) {
        signal?.throwIfAborted();
        await this.blobStore.put(
          this.derivativeKey(contentKey, derivative.kind),
          derivative.content,
          derivative.mimeType,
          signal,
        );
      }
      signal?.throwIfAborted();
      const row = await this.prisma.$transaction(async (transaction) => {
        if (upload?.uploadId) {
          const consumed = await transaction.uploadSession.deleteMany({
            where: {
              uploadId: upload.uploadId,
              ownerId: input.ownerId ?? null,
              sha256: hash,
              ...(input.remoteUpload ? { contentKey: input.remoteUpload.contentKey } : {}),
            },
          });
          if (consumed.count !== 1) {
            throw Object.assign(new Error('upload session already consumed'), {
              code: 'UPLOAD_CONFLICT',
            });
          }
        }
        const asset = await transaction.asset.create({
          data: {
            id,
            ...((input.projectId ?? this.projectId)
              ? { projectId: input.projectId ?? this.projectId }
              : {}),
            ...((input.ownerId ?? this.ownerId) ? { ownerId: input.ownerId ?? this.ownerId } : {}),
            name: input.name,
            mediaType: toPrismaMediaType(input.mediaType),
            mimeType: input.mimeType,
            sizeBytes: BigInt(sizeBytes),
            sha256: hash,
            contentKey,
            tags: input.tags ?? [],
            ...(assetMetadata ? { metadata: assetMetadata as Prisma.InputJsonValue } : {}),
          },
        });
        await transaction.assetVersion.create({
          data: {
            assetId: asset.id,
            version: 1,
            sizeBytes: BigInt(sizeBytes),
            sha256: hash,
            contentKey,
            ...(input.metadata ? { metadata: input.metadata as Prisma.InputJsonValue } : {}),
          },
        });
        // 回调返回后即使 COMMIT 回执丢失，也不能再删除可能已被引用的对象。
        readyToCommit = true;
        return asset;
      });
      if (local?.uploadId) {
        await this.localUploads!.releaseSession(local.uploadId);
      }
      return mapAsset(row, this.contentUrl, 1);
    } catch (error) {
      // 本地任务由后台复核。提交回执丢失时也要保留可能已入库的远端对象。
      if (local || readyToCommit) throw error;
      // 回滚失败只留下孤儿对象，交给孤儿回收器兜底，但必须留下可诊断的日志。
      const rollback = (key: string) =>
        this.blobStore.delete(key).catch((cleanupError: unknown) => {
          console.warn('[asset] 回滚对象失败，已留下孤立对象', { assetId: id, key }, cleanupError);
        });
      await rollback(contentKey);
      await Promise.all(
        derivatives.map((derivative) => rollback(this.derivativeKey(contentKey, derivative.kind))),
      );
      throw error;
    }
  }

  /** 简单条件直接数据库分页；复杂搜索先精确匹配再截页，不下载对象内容。 */
  async list(scope: AssetScope = {}, options: AssetListOptions = {}): Promise<Asset[]> {
    return this.listWhere(
      this.listWhereForScope(scope, options),
      options,
      assetPagination(options),
    );
  }

  /**
   * 按首个命中的 scope 分区，保持项目优先等已有顺序；分区互斥，因此无需全量读取去重。
   * 默认第一页、每页 50，最大 200；空 scopes 不扩大为无权限限制的查询。
   */
  async listPage(
    scopes: readonly AssetScope[],
    options: AssetListOptions = {},
  ): Promise<AssetListPage> {
    const previous: AssetScope[] = [];
    const partitions: Prisma.AssetWhereInput[] = [];
    for (const scope of scopes) {
      const effectiveScope = this.scopeWhere(scope);
      const where = this.listWhereForScope(scope, options);
      partitions.push(
        previous.length === 0 ? where : { AND: [where, ...previous.map(excludeAssetScope)] },
      );
      previous.push(effectiveScope);
      if (Object.keys(effectiveScope).length === 0) break;
    }
    return this.listPageWhere(partitions, options);
  }

  /**
   * 已授权的两个分区在 SQL 计数/分页前排除冲突 owner，空 owner 的历史项目资源仍可见。
   * 项目关系同时检查当前 owner，避免项目归属在上层核验后变化时泄露其资源；不影响旧无范围接口。
   */
  async listAuthorizedProjectPage(
    input: AuthorizedProjectAssetPageInput,
    options: AssetListOptions = {},
  ): Promise<AssetListPage> {
    return this.listPageWhere(
      [
        this.authorizedProjectWhere(input, options),
        this.listWhereForScope({ projectId: null, ownerId: input.ownerId }, options),
      ],
      options,
    );
  }

  async listAuthorizedProjectOnlyPage(
    input: AuthorizedProjectAssetPageInput,
    options: AssetListOptions = {},
  ): Promise<AssetListPage> {
    return this.listPageWhere([this.authorizedProjectWhere(input, options)], options);
  }

  private authorizedProjectWhere(
    input: AuthorizedProjectAssetPageInput,
    options: AssetListOptions,
  ): Prisma.AssetWhereInput {
    assertAuthorizedProjectPageInput(input);
    return {
      AND: [
        this.listWhereForScope({ projectId: input.projectId }, options),
        { OR: [{ ownerId: input.ownerId }, { ownerId: null }] },
        { project: { is: { ownerId: input.ownerId } } },
      ],
    };
  }

  /** 后台索引只读取数据库元数据，不下载 S3 或本地资源内容。 */
  async listManagement(scope: AssetScope = {}): Promise<ManagementAsset[]> {
    const rows = await this.prisma.asset.findMany({
      where: this.scopeWhere(scope),
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      include: {
        versions: { orderBy: { version: 'desc' }, take: 1, select: { version: true } },
        owner: { select: { role: true } },
      },
    });
    return rows.map((row) => ({
      ...mapAsset(row, this.contentUrl, row.versions[0]?.version),
      ownerId: row.ownerId,
      projectId: row.projectId,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      source: asRecord(row.metadata)?.runId ? 'generated' : 'upload',
    }));
  }
  /** 从数据库定点读取鉴权字段，不访问对象存储。 */
  async getOwnership(id: string): Promise<AssetOwnership | undefined> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
      return undefined;
    return (
      (await this.prisma.asset.findUnique({
        where: { id },
        select: { ownerId: true, projectId: true },
      })) ?? undefined
    );
  }

  /** 批量定点读取鉴权字段，跳过非 UUID 字符串以避免 PostgreSQL 类型错误。 */
  async getOwnershipMany(ids: readonly string[]): Promise<Map<string, AssetOwnership>> {
    const validIds = uniquePostgresUuids(ids);
    const result = new Map<string, AssetOwnership>();
    if (validIds.length === 0) return result;
    const rows = await this.prisma.asset.findMany({
      where: { id: { in: validIds } },
      select: { id: true, ownerId: true, projectId: true },
    });
    for (const row of rows) {
      result.set(row.id, { ownerId: row.ownerId, projectId: row.projectId });
    }
    return result;
  }

  /** 无复杂搜索时使用 COUNT，不拉取资源或版本；搜索计数只扫描精简候选字段。 */
  async count(
    scope: AssetScope = {},
    options: Omit<AssetListOptions, 'page' | 'pageSize'> = {},
  ): Promise<number> {
    return this.countWhere(this.listWhereForScope(scope, options), options);
  }

  async get(id: string, scope: AssetScope = {}): Promise<StoredAsset | undefined> {
    const row = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
      include: { owner: { select: { role: true } } },
    });
    if (!row || isExpiredPrismaRow(row)) return undefined;
    const content = await this.blobStore.get(row.contentKey);
    if (!content) return undefined;
    return {
      ...mapAsset(row, this.contentUrl, await this.latestVersionFor(id)),
      content,
    };
  }

  /** 校验归属后读取当前 contentKey 的实际长度，兼容没有版本记录的历史资源。 */
  async getContentSource(
    id: string,
    scope: AssetScope = {},
  ): Promise<AssetContentSource | undefined> {
    const row = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
      select: {
        contentKey: true,
        sizeBytes: true,
        metadata: true,
        createdAt: true,
        owner: { select: { role: true } },
      },
    });
    if (!row || isExpiredPrismaRow(row)) return undefined;
    return this.blobContentSource(row.contentKey, Number(row.sizeBytes));
  }

  /**
   * 从数据库读取公开元数据，不触发对象存储下载。
   * @returns 资源存在且获授权时返回元数据，缺失或未授权时返回 undefined。
   * @throws 数据库查询失败时保留底层错误。
   */
  async getMetadata(id: string, scope: AssetScope = {}): Promise<Asset | undefined> {
    const row = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
      include: { owner: { select: { role: true } } },
    });
    if (!row || isExpiredPrismaRow(row)) return undefined;
    return mapAsset(row, this.contentUrl, await this.latestVersionFor(id));
  }

  /** 批量从数据库读取公开元数据与最新版本号，不触发对象存储下载。 */
  async getMetadataMany(
    ids: readonly string[],
    scope: AssetScope = {},
  ): Promise<Map<string, Asset>> {
    const validIds = uniquePostgresUuids(ids);
    const result = new Map<string, Asset>();
    if (validIds.length === 0) return result;
    const rows = await this.prisma.asset.findMany({
      where: { id: { in: validIds }, ...this.scopeWhere(scope) },
      include: { owner: { select: { role: true } } },
    });
    const keptRows = rows.filter((row) => !isExpiredPrismaRow(row));
    if (keptRows.length === 0) return result;
    const keptIds = keptRows.map((row) => row.id);
    const latestGroups = await this.prisma.assetVersion.groupBy({
      by: ['assetId'],
      where: { assetId: { in: keptIds } },
      _max: { version: true },
    });
    const latestByAssetId = new Map<string, number>();
    for (const group of latestGroups) {
      if (group._max.version !== null) {
        latestByAssetId.set(group.assetId, group._max.version);
      }
    }
    for (const row of keptRows) {
      result.set(row.id, mapAsset(row, this.contentUrl, latestByAssetId.get(row.id)));
    }
    return result;
  }

  /**
   * 使用 HEAD 或等价本地检查确认目标对象存在。
   * @returns 资源及所选对象存在时返回 true；缺失、未授权或选择器冲突时返回 false。
   * @throws 数据库、对象存储权限、网络或其它存在性检查错误。
   */
  async hasContent(
    id: string,
    selector: AssetContentSelector = {},
    scope: AssetScope = {},
  ): Promise<boolean> {
    if (selector.version !== undefined && selector.derivative !== undefined) return false;
    if (selector.version !== undefined && selector.onExistingVersion) {
      const version = await this.prisma.assetVersion.findFirst({
        where: { assetId: id, version: selector.version, asset: this.scopeWhere(scope) },
      });
      if (!version) return false;
      if (
        version.contentKey !== selector.checkedCurrentContentKey &&
        !(await this.blobExists(version.contentKey))
      ) {
        return false;
      }
      selector.onExistingVersion(mapVersion(version));
      return true;
    }
    const asset = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
      select: { contentKey: true, metadata: true },
    });
    if (!asset) return false;
    if (selector.version !== undefined) {
      const version = await this.prisma.assetVersion.findFirst({
        where: { assetId: id, version: selector.version },
        select: { contentKey: true },
      });
      return version ? this.blobExists(version.contentKey) : false;
    }
    if (selector.derivative !== undefined) {
      if (!isSafeDerivativeKind(selector.derivative)) return false;
      const descriptor = asRecord(asRecord(asset.metadata)?.derivatives)?.[selector.derivative];
      if (!asRecord(descriptor)?.mimeType) return false;
      for (const key of this.derivativeReadKeys(asset.contentKey, selector.derivative)) {
        if (await this.blobExists(key)) return true;
      }
      return false;
    }
    const exists = await this.blobExists(asset.contentKey);
    if (exists) selector.onExistingCurrentContent?.(asset.contentKey);
    return exists;
  }

  async delete(id: string, scope: AssetScope = {}): Promise<boolean> {
    const row = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
      select: { contentKey: true, metadata: true },
    });
    if (!row) return false;
    await this.deleteRowAndObjects(id, row);
    return true;
  }

  async deleteBatch(
    targets: readonly AssetDeletionTarget[],
    options?: AssetBatchDeleteOptions,
  ): Promise<string[]> {
    const predicates: Prisma.AssetWhereInput[] = [];
    for (const { id, scope, verifiedOwnership } of targets) {
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) continue;
      const predicate: Prisma.AssetWhereInput = { id, ...this.scopeWhere(scope) };
      if (verifiedOwnership) {
        const { projectId, ownerId, projectOwnerId } = verifiedOwnership;
        predicate.AND = {
          projectId,
          ownerId,
          ...(projectId === null ? {} : { project: { is: { ownerId: projectOwnerId } } }),
        };
      }
      predicates.push(predicate);
    }
    if (!predicates.length) return [];
    const where: Prisma.AssetWhereInput = { ...this.scopeWhere(), OR: predicates };
    const { rows, retainedIds } = await this.prisma.$transaction(
      async (transaction) => {
        const selected = await transaction.asset.findMany({
          where,
          select: {
            id: true,
            contentKey: true,
            metadata: true,
            versions: { select: { contentKey: true, metadata: true } },
          },
        });
        if (!selected.length) return { rows: selected, retainedIds: [] as string[] };
        const uploadsOnly = options?.uploadsOnly === true;
        const deletable = uploadsOnly
          ? selected.filter((row) => !isGeneratedAsset(asRecord(row.metadata)))
          : selected;
        const retained = uploadsOnly
          ? selected.filter((row) => isGeneratedAsset(asRecord(row.metadata))).map(({ id }) => id)
          : [];
        if (deletable.length > 0) {
          const result = await transaction.asset.deleteMany({
            where: { ...where, id: { in: deletable.map(({ id }) => id) } },
          });
          if (result.count !== deletable.length) throw new Error('Asset batch deletion conflict');
        }
        return { rows: deletable, retainedIds: retained };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    for (const retainedId of retainedIds) options?.onRetained?.(retainedId);

    const managedKeys = new Set<string>();
    for (const row of rows) {
      for (const { contentKey, metadata } of [row, ...row.versions]) {
        for (const key of this.managedKeys(contentKey, metadata)) managedKeys.add(key);
      }
    }
    const keys = [...managedKeys];
    const cleanupTasks: Promise<unknown>[] = [];
    if (keys.length) {
      const stores = [this.blobStore, ...this.secondaryBlobStores];
      for (const [storeIndex, store] of stores.entries()) {
        cleanupTasks.push(
          (async () => {
            let failedObjectCount: number;
            try {
              const failures = store.deleteBatch
                ? await store.deleteBatch(keys)
                : await deleteBlobsIndividually(store, keys);
              failedObjectCount = failures.length;
            } catch {
              failedObjectCount = keys.length;
            }
            // 同一存储只报告一次，避免批量失败刷屏或把 SDK 错误中的私有地址写入日志。
            if (failedObjectCount) {
              console.warn('[asset] 批量清理未完全确认，可能留下孤立对象', {
                storeIndex,
                failedObjectCount,
                totalObjectCount: keys.length,
              });
            }
          })(),
        );
      }
    }
    if (this.localUploads && rows.length > 0) {
      for (const row of rows) {
        cleanupTasks.push(
          this.localUploads.removeAsset(row.id, row.contentKey).catch(() => undefined),
        );
      }
    }
    if (cleanupTasks.length > 0) await Promise.all(cleanupTasks);
    // PostgreSQL 返回小写 UUID。沿用请求中的拼写，每个实际删除的资源只确认一次。
    const deleted = new Set(rows.map(({ id }) => id.toLowerCase()));
    const confirmed: string[] = [];
    for (const { id } of targets) {
      if (deleted.delete(id.toLowerCase())) confirmed.push(id);
    }
    return confirmed;
  }

  private async deleteRowAndObjects(
    id: string,
    row: { contentKey: string; metadata: unknown },
  ): Promise<void> {
    const versions = await this.prisma.assetVersion.findMany({
      where: { assetId: id },
      select: { contentKey: true, metadata: true },
    });
    const keys = new Set<string>();
    for (const key of this.managedKeys(row.contentKey, row.metadata)) keys.add(key);
    for (const version of versions) {
      for (const key of this.managedKeys(version.contentKey, version.metadata)) keys.add(key);
    }
    await this.prisma.asset.delete({ where: { id } });
    const stores = [this.blobStore, ...this.secondaryBlobStores];
    await Promise.all([
      ...stores.flatMap((store) =>
        [...keys].map((key) =>
          store.delete(key).catch((error: unknown) => {
            // 元数据已删除，此处失败只会留下无引用对象；记录下来交给孤儿回收器处理。
            console.warn('[asset] 对象删除失败，已留下孤立对象', { assetId: id, key }, error);
          }),
        ),
      ),
      ...(this.localUploads
        ? [this.localUploads.removeAsset(id, row.contentKey).catch(() => undefined)]
        : []),
    ]);
  }

  /** 在项目/所有者范围内读取预览；新键缺失时只读回退旧 S3 键，存储错误不会触发回退。 */
  async getDerivative(
    id: string,
    kind: string,
    scope: AssetScope = {},
  ): Promise<StoredAssetDerivative | undefined> {
    const row = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
      select: {
        contentKey: true,
        metadata: true,
        createdAt: true,
        owner: { select: { role: true } },
      },
    });
    if (!row || isExpiredPrismaRow(row)) return undefined;
    return this.readDerivativeAtContentKey(row.contentKey, row.metadata, kind);
  }

  async getDerivativeForVersion(
    id: string,
    kind: string,
    version: number,
    scope: AssetScope = {},
  ): Promise<StoredAssetDerivative | undefined> {
    if (!Number.isSafeInteger(version) || version < 1 || !isSafeDerivativeKind(kind)) {
      return undefined;
    }
    // One asset-row read binds the canonical current version and object key. If a newer
    // version commits before this query, no derivative key is read for the stale request.
    const row = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
      select: { contentKey: true, metadata: true },
    });
    if (!row || currentAssetVersion(row.contentKey, row.metadata) !== version) return undefined;
    return this.readDerivativeAtContentKey(row.contentKey, row.metadata, kind);
  }

  private async readDerivativeAtContentKey(
    contentKey: string,
    rawMetadata: unknown,
    kind: string,
  ): Promise<StoredAssetDerivative | undefined> {
    if (!isSafeDerivativeKind(kind)) return undefined;
    const metadata = asRecord(rawMetadata);
    const descriptor = asRecord(asRecord(metadata?.derivatives)?.[kind]);
    if (!descriptor?.mimeType) return undefined;
    for (const key of this.derivativeReadKeys(contentKey, kind)) {
      const cached =
        typeof descriptor.sizeBytes === 'number' && typeof descriptor.sha256 === 'string'
          ? await this.resultMediaCache?.derivative(key, descriptor.sizeBytes, descriptor.sha256)
          : undefined;
      const content = cached ?? (await this.blobStore.get(key));
      if (content === undefined) continue;
      return {
        kind,
        mimeType: String(descriptor.mimeType),
        sizeBytes: content.byteLength,
        sha256: cached ? String(descriptor.sha256) : sha256(content),
        content,
        ...(typeof descriptor.generator === 'string' ? { generator: descriptor.generator } : {}),
      };
    }
    return undefined;
  }

  /** 写回旁路预览：新键优先，同时刷新公开元数据中的派生描述，读侧沿用同一回退顺序。 */
  async putDerivative(
    id: string,
    kind: string,
    input: { mimeType: string; content: Buffer; generator?: string },
    scope: AssetScope = {},
  ): Promise<StoredAssetDerivative | undefined> {
    if (!isSafeDerivativeKind(kind) || input.content.byteLength === 0) return undefined;
    const row = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
      select: { contentKey: true, metadata: true },
    });
    if (!row) return undefined;
    const derivative: StoredAssetDerivative = {
      kind,
      mimeType: input.mimeType,
      sizeBytes: input.content.byteLength,
      sha256: sha256(input.content),
      content: Buffer.from(input.content),
      ...(input.generator ? { generator: input.generator } : {}),
    };
    // 即时缩略图已在内存缓存，本地原件的预览由后台写回对象存储。
    if (await this.localUploads?.objects.exists(row.contentKey)) return undefined;
    await this.blobStore.put(
      this.derivativeKey(row.contentKey, kind),
      derivative.content,
      derivative.mimeType,
    );
    await this.prisma.asset.update({
      where: { id },
      data: {
        metadata: {
          ...asRecord(row.metadata),
          derivatives: {
            ...(asRecord(asRecord(row.metadata)?.derivatives) ?? {}),
            [kind]: derivativeDescriptor(id, derivative),
          },
        } as Prisma.InputJsonValue,
      },
    });
    return derivative;
  }

  async update(
    id: string,
    input: UpdateAssetInput,
    scope: AssetScope = {},
  ): Promise<StoredAsset | undefined> {
    const existing = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
    });
    if (!existing) return undefined;
    const row = await this.prisma.asset.update({
      where: { id },
      data: {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.tags === undefined ? {} : { tags: input.tags }),
      },
    });
    const content = await this.blobStore.get(row.contentKey);
    if (!content) return undefined;
    return {
      ...mapAsset(row, this.contentUrl, await this.latestVersionFor(id)),
      content,
    };
  }

  async setArchived(
    id: string,
    archived: boolean,
    scope: AssetScope = {},
  ): Promise<StoredAsset | undefined> {
    const existing = await this.prisma.asset.findFirst({
      where: { id, ...this.scopeWhere(scope) },
    });
    if (!existing) return undefined;
    const row = await this.prisma.asset.update({
      where: { id },
      data: { status: archived ? 'ARCHIVED' : 'READY', archivedAt: archived ? new Date() : null },
    });
    const content = await this.blobStore.get(row.contentKey);
    if (!content) return undefined;
    return {
      ...mapAsset(row, this.contentUrl, await this.latestVersionFor(id)),
      content,
    };
  }

  async createVersion(
    assetId: string,
    input: CreateAssetVersionInput,
    scope: AssetScope = {},
  ): Promise<AssetVersionRecord | undefined> {
    const existing = await this.prisma.asset.findFirst({
      where: { id: assetId, ...this.scopeWhere(scope) },
      select: { id: true, metadata: true, mediaType: true, mimeType: true },
    });
    if (!existing) return undefined;
    const latest = await this.prisma.assetVersion.findFirst({
      where: { assetId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const version = (latest?.version ?? 0) + 1;
    const hash = sha256(input.content);
    const contentKey = this.versionKey(assetId, version, existing.mediaType);
    await this.blobStore.put(contentKey, input.content, existing.mimeType);
    try {
      const row = await this.prisma.$transaction(async (transaction) => {
        const created = await transaction.assetVersion.create({
          data: {
            assetId,
            version,
            sizeBytes: BigInt(input.content.byteLength),
            sha256: hash,
            contentKey,
            ...(input.metadata ? { metadata: input.metadata as Prisma.InputJsonValue } : {}),
          },
        });
        await transaction.asset.update({
          where: { id: assetId },
          data: {
            sizeBytes: BigInt(input.content.byteLength),
            sha256: hash,
            contentKey,
            metadata: withLatestVersionMetadata(
              asRecord(existing.metadata),
              version,
            ) as Prisma.InputJsonValue,
          },
        });
        return created;
      });
      return mapVersion(row);
    } catch (error) {
      // 版本行没写成时这个键无人引用，回滚失败就交给孤儿回收器，但日志必须留下。
      await this.blobStore.delete(contentKey).catch((cleanupError: unknown) => {
        console.warn(
          '[asset] 回滚版本对象失败，已留下孤立对象',
          { assetId, version, key: contentKey },
          cleanupError,
        );
      });
      throw error;
    }
  }

  async addVersion(assetId: string, input: CreateAssetVersionInput, scope: AssetScope = {}) {
    return this.createVersion(assetId, input, scope);
  }

  async listVersions(assetId: string, scope: AssetScope = {}): Promise<AssetVersionRecord[]> {
    const asset = await this.prisma.asset.findFirst({
      where: { id: assetId, ...this.scopeWhere(scope) },
      select: { id: true },
    });
    if (!asset) return [];
    const rows = await this.prisma.assetVersion.findMany({
      where: { assetId },
      orderBy: { version: 'asc' },
    });
    return rows.map(mapVersion);
  }

  /** 批量校验资产权限并读取版本列表，避免多引用画布逐项 N+1 查库。 */
  async listVersionsMany(
    ids: readonly string[],
    scope: AssetScope = {},
  ): Promise<Map<string, AssetVersionRecord[]>> {
    const validIds = uniquePostgresUuids(ids);
    const result = new Map<string, AssetVersionRecord[]>();
    if (validIds.length === 0) return result;
    const authorizedAssets = await this.prisma.asset.findMany({
      where: { id: { in: validIds }, ...this.scopeWhere(scope) },
      select: { id: true },
    });
    if (authorizedAssets.length === 0) return result;
    const authorizedIds = authorizedAssets.map((asset) => asset.id);
    for (const assetId of authorizedIds) {
      result.set(assetId, []);
    }
    const rows = await this.prisma.assetVersion.findMany({
      where: { assetId: { in: authorizedIds } },
      orderBy: [{ assetId: 'asc' }, { version: 'asc' }],
    });
    for (const row of rows) {
      result.get(row.assetId)?.push(mapVersion(row));
    }
    return result;
  }

  async getVersionContent(
    assetId: string,
    version: number,
    scope: AssetScope = {},
  ): Promise<Buffer | undefined> {
    const asset = await this.prisma.asset.findFirst({
      where: { id: assetId, ...this.scopeWhere(scope) },
      select: { id: true, metadata: true, createdAt: true, owner: { select: { role: true } } },
    });
    if (!asset || isExpiredPrismaRow(asset)) return undefined;
    const row = await this.prisma.assetVersion.findFirst({ where: { assetId, version } });
    return row ? this.blobStore.get(row.contentKey) : undefined;
  }

  /** 先验证资产和版本，再查询实际对象长度；不支持流的旧 BlobStore 沿用 Buffer。 */
  async getVersionContentSource(
    assetId: string,
    version: number,
    scope: AssetScope = {},
  ): Promise<AssetContentSource | undefined> {
    const asset = await this.prisma.asset.findFirst({
      where: { id: assetId, ...this.scopeWhere(scope) },
      select: { id: true, metadata: true, createdAt: true, owner: { select: { role: true } } },
    });
    if (!asset || isExpiredPrismaRow(asset)) return undefined;
    const row = await this.prisma.assetVersion.findFirst({
      where: { assetId, version },
      select: { contentKey: true, sizeBytes: true },
    });
    return row ? this.blobContentSource(row.contentKey, Number(row.sizeBytes)) : undefined;
  }

  /** Never use current derivatives for a frozen version, or buffer a video to sign it. */
  async getVideoPreviewSource(
    assetId: string,
    version: number,
    scope: AssetScope = {},
  ): Promise<VideoPreviewSource | undefined> {
    if (
      !this.blobStore.head ||
      !this.blobStore.open ||
      !Number.isSafeInteger(version) ||
      version < 1
    )
      return undefined;
    const row = await this.prisma.assetVersion.findFirst({
      where: {
        assetId,
        version,
        asset: { ...this.scopeWhere(scope), mediaType: 'VIDEO', status: 'READY' },
      },
      select: { contentKey: true, metadata: true, sizeBytes: true },
    });
    if (!row) return undefined;
    const metadata = asRecord(row.metadata);
    const preview = asRecord(asRecord(metadata?.derivatives)?.preview);
    if (
      metadata?.generated !== true ||
      preview?.mimeType !== 'video/mp4' ||
      typeof preview.sizeBytes !== 'number' ||
      !Number.isSafeInteger(preview.sizeBytes) ||
      preview.sizeBytes <= 0 ||
      preview.sizeBytes >= Number(row.sizeBytes) ||
      typeof preview.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(preview.sha256)
    )
      return undefined;
    const presigner = this.primaryBlobStore.createPresignedGetUrl;
    for (const key of this.derivativeReadKeys(row.contentKey, 'preview')) {
      const source = await this.blobContentSource(key, preview.sizeBytes);
      if (!source) continue;
      if (source.sizeBytes !== preview.sizeBytes) return undefined;
      return {
        ...source,
        ...(presigner
          ? {
              sign: async (expiresIn: number) => {
                if (await this.localUploads?.objects.exists(key)) return undefined;
                const object = source.cached ? await this.primaryBlobStore.head?.(key) : source;
                if (
                  object?.sizeBytes !== source.sizeBytes ||
                  (this.primaryBlobStore.presignUsesStoredContentType &&
                    !matchesStoredMimeType(object.contentType, 'video/mp4'))
                ) {
                  return undefined;
                }
                return presigner.call(this.primaryBlobStore, key, {
                  expiresIn,
                  contentType: 'video/mp4',
                });
              },
            }
          : {}),
      };
    }
    return undefined;
  }

  /** 查询选定对象的长度并延迟打开流；旧 BlobStore 沿用完整 Buffer，存储错误不回退。 */
  private async blobContentSource(
    key: string,
    expectedCachedSize?: number,
    fallbackSignal?: AbortSignal,
  ): Promise<AssetContentSource | undefined> {
    fallbackSignal?.throwIfAborted();
    if (expectedCachedSize !== undefined && this.resultMediaCache) {
      const cached = await this.resultMediaCache.contentSource(key, expectedCachedSize);
      if (cached) {
        return {
          sizeBytes: cached.sizeBytes,
          cached: true,
          open: async (range, signal) => {
            signal?.throwIfAborted();
            const stream = await (signal ? cached.open(range, signal) : cached.open(range));
            if (stream) return stream;
            const source = await this.blobContentSource(key, undefined, signal);
            signal?.throwIfAborted();
            if (source?.sizeBytes !== cached.sizeBytes) return undefined;
            return signal ? source.open(range, signal) : source.open(range);
          },
        };
      }
    }
    if (this.blobStore.head && this.blobStore.open) {
      const info = await (fallbackSignal
        ? this.blobStore.head(key, fallbackSignal)
        : this.blobStore.head(key));
      return info
        ? {
            sizeBytes: info.sizeBytes,
            ...(info.contentType ? { contentType: info.contentType } : {}),
            open: async (range, signal) => {
              signal?.throwIfAborted();
              return signal
                ? this.blobStore.open!(key, range, info.sizeBytes, signal)
                : this.blobStore.open!(key, range, info.sizeBytes);
            },
          }
        : undefined;
    }
    const content = await this.blobStore.get(key);
    if (content === undefined) return undefined;
    return {
      sizeBytes: content.byteLength,
      open: async (range, signal) => {
        signal?.throwIfAborted();
        return Readable.from([range ? content.subarray(range.start, range.end + 1) : content]);
      },
    };
  }

  /** 为授权范围内的源版本或实际存在的预览签名；预览支持新旧布局，错误保持显式。 */
  async createPresignedGetUrl(
    assetId: string,
    options: {
      version?: number;
      derivative?: string;
      expiresIn: number;
      /** 香港原件回调仅可对路由已经核验并授权的生成首版签名。 */
      expectedGeneratedOriginal?: { sha256: string; sizeBytes: number; imageMimeType?: string };
    },
    scope: AssetScope = {},
  ): Promise<string | undefined> {
    const presigner = this.primaryBlobStore.createPresignedGetUrl;
    const usesStoredContentType = this.primaryBlobStore.presignUsesStoredContentType;
    const expected = options.expectedGeneratedOriginal;
    if (
      !presigner ||
      !Number.isSafeInteger(options.expiresIn) ||
      options.expiresIn < 1 ||
      (options.version !== undefined &&
        (!Number.isSafeInteger(options.version) ||
          options.version < 1 ||
          options.version > 2147483647 ||
          options.derivative !== undefined)) ||
      (expected && options.version !== 1)
    )
      return undefined;
    const asset = await this.prisma.asset.findFirst({
      where: { id: assetId, ...this.scopeWhere(scope) },
      select: {
        contentKey: true,
        mimeType: true,
        sizeBytes: true,
        status: true,
        sha256: true,
        metadata: true,
        createdAt: true,
        owner: { select: { role: true } },
      },
    });
    if (!asset || isExpiredPrismaRow(asset)) return undefined;
    let key = asset.contentKey;
    let contentType = asset.mimeType;
    let sizeBytes = Number(asset.sizeBytes);
    if (options.version !== undefined) {
      const version = await this.prisma.assetVersion.findFirst({
        where: { assetId, version: options.version },
        select: { contentKey: true, sizeBytes: true, sha256: true },
      });
      if (!version) return undefined;
      if (
        expected &&
        (asset.status !== 'READY' ||
          asRecord(asset.metadata)?.generated !== true ||
          asset.contentKey !== version.contentKey ||
          asset.sha256 !== expected.sha256 ||
          version.sha256 !== expected.sha256 ||
          sizeBytes !== expected.sizeBytes ||
          Number(version.sizeBytes) !== expected.sizeBytes ||
          !matchesGeneratedOriginalMime(contentType, expected.imageMimeType))
      )
        return undefined;
      key = version.contentKey;
      sizeBytes = Number(version.sizeBytes);
    } else if (options.derivative !== undefined) {
      if (!isSafeDerivativeKind(options.derivative)) return undefined;
      const metadata = asRecord(asset.metadata);
      const descriptor = asRecord(asRecord(metadata?.derivatives)?.[options.derivative]);
      if (!descriptor?.mimeType) return undefined;
      contentType = String(descriptor.mimeType);
      const expectedDerivativeSize =
        typeof descriptor.sizeBytes === 'number' ? descriptor.sizeBytes : undefined;
      for (const candidate of this.derivativeReadKeys(key, options.derivative)) {
        if (await this.localUploads?.objects.exists(candidate)) return undefined;
        if (expectedDerivativeSize !== undefined || usesStoredContentType) {
          const object = await this.nativeObjectInfo(candidate);
          if (!object) continue;
          if (
            (expectedDerivativeSize !== undefined && object.sizeBytes !== expectedDerivativeSize) ||
            (usesStoredContentType && !matchesStoredMimeType(object.contentType, contentType))
          )
            return undefined;
        } else if (!(await this.blobExists(candidate, this.primaryBlobStore))) {
          continue;
        }
        return presigner.call(this.primaryBlobStore, candidate, {
          expiresIn: options.expiresIn,
          contentType,
        });
      }
      return undefined;
    }
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return undefined;
    if (await this.localUploads?.objects.exists(key)) return undefined;
    const object = await this.nativeObjectInfo(
      key,
      expected ? AbortSignal.timeout(HONG_KONG_OSS_READ_TIMEOUT_MS) : undefined,
    );
    if (
      object?.sizeBytes !== sizeBytes ||
      (usesStoredContentType && !matchesStoredMimeType(object.contentType, contentType)) ||
      (expected && !matchesGeneratedOriginalMime(object.contentType, expected.imageMimeType))
    )
      return undefined;
    return presigner.call(this.primaryBlobStore, key, {
      expiresIn: options.expiresIn,
      contentType,
    });
  }

  private async nativeObjectInfo(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ sizeBytes: number; contentType?: string } | undefined> {
    if (this.primaryBlobStore.head) return this.primaryBlobStore.head(key, signal);
    const content = await this.primaryBlobStore.get(key);
    return content && { sizeBytes: content.byteLength };
  }

  /** 对互斥且有序的分区计数并取页；原始 scope 去重与已授权项目查询共用同一页边界。 */
  private async listPageWhere(
    partitions: readonly Prisma.AssetWhereInput[],
    options: AssetListOptions,
  ): Promise<AssetListPage> {
    const { page, pageSize } = assetPageOptions(options);
    const counts = await Promise.all(partitions.map((where) => this.countWhere(where, options)));
    const total = counts.reduce((sum, count) => sum + count, 0);
    let skip = (page - 1) * pageSize;
    const assets: Asset[] = [];
    if (skip < total) {
      for (const [index, where] of partitions.entries()) {
        if (skip >= counts[index]!) {
          skip -= counts[index]!;
          continue;
        }
        assets.push(
          ...(await this.listWhere(where, options, { skip, take: pageSize - assets.length })),
        );
        skip = 0;
        if (assets.length >= pageSize) break;
      }
    }
    return { assets, total, page, pageSize };
  }

  /** 权限、媒体类型和归档状态始终在数据库过滤，不依赖应用侧排除越权记录。 */
  private listWhereForScope(scope: AssetScope, options: AssetListOptions): Prisma.AssetWhereInput {
    return {
      ...this.scopeWhere(scope),
      ...(options.mediaType ? { mediaType: toPrismaMediaType(options.mediaType) } : {}),
      ...(options.status ? { status: options.status.toUpperCase() as 'READY' | 'ARCHIVED' } : {}),
    };
  }

  /** 读取请求页的公开元数据和最新版本；深页超出 JS 安全整数时返回空数组。 */
  private async listWhere(
    where: Prisma.AssetWhereInput,
    options: AssetListOptions,
    pagination: { skip?: number; take?: number },
  ): Promise<Asset[]> {
    let skip = pagination.skip ?? 0;
    if (!Number.isSafeInteger(skip)) return [];
    if (!hasAssetSearch(options)) {
      const rows = await this.prisma.asset.findMany({
        where,
        orderBy: assetListOrderBy,
        ...pagination,
        select: assetListSelect,
      });
      return rows.map((row) => mapAsset(row, this.contentUrl, row.versions?.[0]?.version));
    }

    const assets: Asset[] = [];
    let remaining = pagination.take ?? Infinity;
    for await (const ids of this.matchingAssetIds(where, options)) {
      const selected = ids.slice(skip, skip + remaining);
      skip = Math.max(0, skip - ids.length);
      if (selected.length > 0) {
        const rows = await this.prisma.asset.findMany({
          where: { AND: [where, { id: { in: selected } }] },
          orderBy: assetListOrderBy,
          take: selected.length,
          select: assetListSelect,
        });
        assets.push(
          ...rows.map((row) => mapAsset(row, this.contentUrl, row.versions?.[0]?.version)),
        );
        remaining -= selected.length;
      }
      if (remaining <= 0) break;
    }
    return assets;
  }

  /** 复杂条件仍精确计数，但不保留所有匹配 ID，也不读取版本或内容键。 */
  private async countWhere(
    where: Prisma.AssetWhereInput,
    options: AssetListOptions,
  ): Promise<number> {
    if (!hasAssetSearch(options)) return this.prisma.asset.count({ where });
    let total = 0;
    for await (const ids of this.matchingAssetIds(where, options)) total += ids.length;
    return total;
  }

  /**
   * Prisma 的数组/JSON 过滤不能等价表达标签 trim、别名子串和 JS locale 大小写语义。
   * 用稳定复合游标逐批校验候选，避免先 LIMIT 后过滤漏项；搜索仍为 O(候选数)，并非索引搜索。
   */
  private async *matchingAssetIds(
    where: Prisma.AssetWhereInput,
    options: AssetListOptions,
  ): AsyncGenerator<string[]> {
    let after: { id: string; updatedAt: Date } | undefined;
    while (true) {
      const rows = await this.prisma.asset.findMany({
        where: after
          ? {
              AND: [
                where,
                {
                  OR: [
                    { updatedAt: { lt: after.updatedAt } },
                    { updatedAt: after.updatedAt, id: { gt: after.id } },
                  ],
                },
              ],
            }
          : where,
        orderBy: assetListOrderBy,
        take: assetSearchBatchSize,
        select: assetSearchSelect,
      });
      yield rows
        .filter((row) =>
          matchesAssetListOptions(
            {
              ...row,
              mediaType: row.mediaType.toLowerCase() as MediaType,
              status: row.status.toLowerCase() as AssetStatus,
              metadata: asRecord(row.metadata),
            },
            options,
          ),
        )
        .map((row) => row.id);
      if (rows.length < assetSearchBatchSize) break;
      after = rows[rows.length - 1]!;
    }
  }

  private scopeWhere(scope: AssetScope = {}): { projectId?: string | null; ownerId?: string } {
    const projectId = scope.projectId !== undefined ? scope.projectId : this.projectId;
    const ownerId = scope.ownerId ?? this.ownerId;
    return {
      ...(projectId !== undefined ? { projectId } : {}),
      ...(ownerId ? { ownerId } : {}),
    };
  }

  private async latestVersionFor(assetId: string): Promise<number | undefined> {
    const latest = await this.prisma.assetVersion.findFirst({
      where: { assetId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    return latest?.version;
  }

  private versionKey(
    assetId: string,
    version: number,
    mediaType: MediaType | PrismaMediaType,
  ): string {
    if (!this.mediaKeyLayout) return `${this.keyPrefix}/${assetId}/v${version}`;
    const type = mediaType.toLowerCase();
    const directory = type === 'image' ? 'picture' : type;
    return `${this.keyPrefix}/${directory}/${assetId}/v${version}`;
  }

  /** 新派生文件写入源文件的旁路目录，源对象键和内容不变。 */
  private derivativeKey(contentKey: string, kind: string): string {
    return `${contentKey}.derivatives/${kind}`;
  }

  /** 优先新键，只有不存在时才读取旧 S3 键；不迁移、不重写旧对象。 */
  private derivativeReadKeys(contentKey: string, kind: string): [string, string] {
    return [this.derivativeKey(contentKey, kind), `${contentKey}/derivatives/${kind}`];
  }

  /** 优先调用存储的无内容检查；旧 BlobStore 才回退读取，以保持兼容。 */
  private async blobExists(key: string, store: BlobStore = this.blobStore): Promise<boolean> {
    return store.exists ? store.exists(key) : (await store.get(key)) !== undefined;
  }
}

export function detectMediaType(name: string, mimeType: string): MediaType | undefined {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('text/')) return 'text';
  const extension = name.toLowerCase().split('.').pop();
  if (extension === 'txt' || extension === 'md' || extension === 'json') return 'text';
  return undefined;
}

/** 列表只传输公开字段，版本子查询每个资源最多读取一个版本号。 */
const assetListSelect = {
  id: true,
  name: true,
  mediaType: true,
  mimeType: true,
  sizeBytes: true,
  sha256: true,
  status: true,
  tags: true,
  archivedAt: true,
  metadata: true,
  createdAt: true,
  owner: { select: { role: true } },
  versions: { orderBy: { version: 'desc' }, take: 1, select: { version: true } },
} satisfies Prisma.AssetSelect;

/** 时间相同的资源以 ID 决定次序，防止分页边界随机重排。 */
const assetListOrderBy = [
  { updatedAt: 'desc' },
  { id: 'asc' },
] satisfies Prisma.AssetOrderByWithRelationInput[];

/** 搜索批次上限限制驻留内存；不改变公开的每页数量上限。 */
const assetSearchBatchSize = 200;

/** 候选扫描不读取资源体积、摘要、对象键或版本关系。 */
const assetSearchSelect = {
  id: true,
  updatedAt: true,
  name: true,
  mimeType: true,
  mediaType: true,
  status: true,
  tags: true,
  metadata: true,
} satisfies Prisma.AssetSelect;

/** 返回某个授权范围的补集；显式处理 NULL，避免 SQL 三值逻辑误删旧的无 owner 资源。 */
function excludeAssetScope(scope: AssetScope): Prisma.AssetWhereInput {
  const alternatives: Prisma.AssetWhereInput[] = [];
  if (scope.projectId !== undefined) {
    if (scope.projectId !== null) alternatives.push({ projectId: null });
    alternatives.push({ projectId: { not: scope.projectId } });
  }
  if (scope.ownerId) {
    alternatives.push({ ownerId: null }, { ownerId: { not: scope.ownerId } });
  }
  return { OR: alternatives };
}

/** 空白查询和标签不启用兼容扫描，保持与旧过滤器相同的空条件语义。 */
function hasAssetSearch(options: AssetListOptions): boolean {
  return Boolean(options.query?.trim() || options.tags?.some((tag) => tag.trim()));
}

/** 内部授权输入不允许空项目或空 owner，避免意外退化为无范围查询；无效输入抛出 TypeError。 */
function assertAuthorizedProjectPageInput(input: AuthorizedProjectAssetPageInput): void {
  if (
    typeof input.projectId !== 'string' ||
    !input.projectId.trim() ||
    typeof input.ownerId !== 'string' ||
    !input.ownerId.trim()
  ) {
    throw new TypeError('授权分页需要非空 projectId 和 ownerId');
  }
}

/** 内存、Prisma 和权限包装器共用页码归一化；默认第 1 页、50 条，上限 200。 */
export function assetPageOptions(options: AssetListOptions): { page: number; pageSize: number } {
  return {
    page: normalizePage(options.page, 1),
    pageSize: normalizePageSize(options.pageSize, 50),
  };
}

/** 不传分页参数时保留旧的无分页调用；公开分页请求返回 Prisma 的 skip/take。 */
function assetPagination(options: AssetListOptions): { skip?: number; take?: number } {
  if (options.page === undefined && options.pageSize === undefined) return {};
  const { page, pageSize } = assetPageOptions(options);
  return { skip: (page - 1) * pageSize, take: pageSize };
}

/** 复用内存仓库的精确搜索语义，只依赖可搜索字段，不需要内容字节和版本关系。 */
function matchesAssetListOptions(
  asset: Pick<Asset, 'name' | 'mimeType' | 'mediaType' | 'status' | 'tags' | 'metadata'>,
  options: AssetListOptions,
): boolean {
  if (options.mediaType && asset.mediaType !== options.mediaType) return false;
  if (options.status && asset.status !== options.status) return false;

  const query = options.query?.trim().toLocaleLowerCase();
  if (query) {
    const metadata = asset.metadata;
    const aliases = metadata?.aliases;
    const alias = metadata?.alias;
    const searchableAliases = [
      ...(typeof alias === 'string' ? [alias] : []),
      ...(Array.isArray(aliases)
        ? aliases.filter((value): value is string => typeof value === 'string')
        : []),
    ];
    const searchable = [asset.name, asset.mimeType, ...asset.tags, ...searchableAliases]
      .join('\u0000')
      .toLocaleLowerCase();
    if (!searchable.includes(query)) return false;
  }

  if (options.tags && options.tags.length > 0) {
    const available = new Set(asset.tags.map((tag) => tag.trim().toLocaleLowerCase()));
    for (const tag of options.tags) {
      const normalized = tag.trim().toLocaleLowerCase();
      if (normalized && !available.has(normalized)) return false;
    }
  }
  return true;
}

function paginateAssets(assets: Asset[], options: AssetListOptions): Asset[] {
  if (options.page === undefined && options.pageSize === undefined) return assets;
  const page = normalizePage(options.page, 1);
  const pageSize = normalizePageSize(options.pageSize, 50);
  const start = (page - 1) * pageSize;
  return assets.slice(start, start + pageSize);
}

function normalizePage(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function normalizePageSize(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) return fallback;
  return Math.min(value, 200);
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function trimPrefix(prefix: string): string {
  const normalized = prefix.replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized.split('/').some((part) => part === '..')) {
    throw new Error('invalid blob key prefix');
  }
  return normalized;
}

function isBlobStore(value: PrismaAssetStoreOptions | BlobStore): value is BlobStore {
  return 'put' in value && 'get' in value && 'delete' in value;
}

function toPrismaMediaType(mediaType: MediaType): 'TEXT' | 'IMAGE' | 'AUDIO' | 'VIDEO' {
  return mediaType.toUpperCase() as 'TEXT' | 'IMAGE' | 'AUDIO' | 'VIDEO';
}

function matchesGeneratedOriginalMime(
  value: string | undefined,
  imageMimeType: string | undefined,
): boolean {
  const mimeType = value?.split(';', 1)[0]?.trim().toLowerCase();
  return imageMimeType ? mimeType === imageMimeType : mimeType?.startsWith('video/') === true;
}

function normalizedMimeType(value: string | undefined): string | undefined {
  const type = value?.split(';', 1)[0]?.trim().toLowerCase();
  return type && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type)
    ? type
    : undefined;
}

function validStorageContentType(value: string | undefined): string | undefined {
  const contentType = value?.trim();
  return contentType && !/[^\x20-\x7e]/.test(contentType) && normalizedMimeType(contentType)
    ? contentType
    : undefined;
}

function matchesStoredMimeType(actual: string | undefined, expected: string): boolean {
  const type = normalizedMimeType(expected);
  return type !== undefined && normalizedMimeType(actual) === type;
}

const POSTGRES_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uniquePostgresUuids(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (!POSTGRES_UUID_PATTERN.test(id) || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function isExpiredPrismaRow(
  row: {
    metadata?: Prisma.JsonValue | null;
    createdAt?: Date | null;
    owner?: { role: string } | null;
  },
  now = Date.now(),
): boolean {
  if (!row.owner || row.owner.role === 'ADMIN') return false;
  return isGeneratedAssetExpired({
    metadata: asRecord(row.metadata),
    createdAt: row.createdAt,
    ownerIsAdmin: false,
    now,
  });
}

function mapAsset(
  row: {
    id: string;
    name: string;
    mediaType: string;
    mimeType: string;
    sizeBytes: bigint;
    sha256: string | null;
    metadata?: Prisma.JsonValue | null;
    status: string;
    tags: string[];
    archivedAt: Date | null;
    createdAt?: Date | null;
    owner?: { role: string } | null;
  },
  contentUrl: (assetId: string) => string,
  latestVersion?: number,
): Asset {
  const metadata =
    row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : undefined;
  const resolvedLatestVersion = latestVersion ?? positiveVersion(metadata?.version);
  const ownerIsAdmin = row.owner?.role === 'ADMIN';
  const retentionMetadata = projectAssetRetentionMetadata({
    metadata,
    createdAt: row.createdAt,
    ownerIsAdmin,
  });
  const publicMetadata =
    resolvedLatestVersion === undefined
      ? retentionMetadata
      : { ...(retentionMetadata ?? {}), version: resolvedLatestVersion };
  return {
    id: row.id,
    name: row.name,
    mediaType: row.mediaType.toLowerCase() as MediaType,
    mimeType: row.mimeType,
    sizeBytes: Number(row.sizeBytes),
    ...(resolvedLatestVersion === undefined ? {} : { latestVersion: resolvedLatestVersion }),
    ...(row.sha256 ? { sha256: row.sha256 } : {}),
    status: row.status.toLowerCase() as 'ready' | 'archived',
    contentUrl: contentUrl(row.id),
    tags: [...row.tags],
    ...(publicMetadata ? { metadata: publicMetadata } : {}),
    ...(row.archivedAt ? { archivedAt: row.archivedAt.toISOString() } : {}),
  };
}

/** 将版本号写入兼容元数据，但不生成空 metadata 对象。 */
function withLatestVersionMetadata(
  metadata: Record<string, unknown> | undefined,
  latestVersion: number,
): Record<string, unknown> {
  return { ...(metadata ?? {}), version: latestVersion };
}

function positiveVersion(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Resolve the current version from the same row used to select its content key. */
function currentAssetVersion(contentKey: string, rawMetadata: unknown): number | undefined {
  const metadataVersion = positiveVersion(asRecord(rawMetadata)?.version);
  const keyVersionMatch = /(?:^|\/)v(\d+)(?:-[0-9a-f]{64})?$/.exec(contentKey);
  const keyVersion = keyVersionMatch ? positiveVersion(Number(keyVersionMatch[1])) : undefined;
  if (metadataVersion !== undefined && keyVersion !== undefined && metadataVersion !== keyVersion) {
    return undefined;
  }
  return metadataVersion ?? keyVersion;
}

function mapVersion(row: {
  id: string;
  assetId: string;
  version: number;
  sizeBytes: bigint;
  sha256: string | null;
  contentKey: string;
  metadata: Prisma.JsonValue | null;
  createdAt: Date;
}): AssetVersionRecord {
  return {
    id: row.id,
    assetId: row.assetId,
    version: row.version,
    sizeBytes: Number(row.sizeBytes),
    ...(row.sha256 ? { sha256: row.sha256 } : {}),
    contentKey: row.contentKey,
    ...(row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? { metadata: row.metadata as Record<string, unknown> }
      : {}),
    createdAt: row.createdAt.toISOString(),
  };
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && 'code' in value;
}

function isS3NotFound(value: unknown) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    ('$metadata' in value || '$fault' in value) &&
    (('name' in value && (value as { name?: string }).name === 'NoSuchKey') ||
      ('$metadata' in value &&
        (value as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404)),
  );
}

function mapDerivativeInputs(
  assetId: string,
  inputs: Record<string, { mimeType: string; content: Buffer }> | undefined,
): StoredAssetDerivative[] {
  if (!inputs) return [];
  return Object.entries(inputs)
    .filter(([kind, input]) => isSafeDerivativeKind(kind) && input.content.byteLength > 0)
    .map(([kind, input]) => ({
      kind,
      mimeType: input.mimeType,
      sizeBytes: input.content.byteLength,
      sha256: sha256(input.content),
      content: Buffer.from(input.content),
    }));
}

/** 公开派生描述；generator 仅标记服务端可复用的生成器修订，不是客户端输入。 */
export function derivativeDescriptor(
  assetId: string,
  derivative: StoredAssetDerivative,
): Record<string, unknown> {
  return {
    mimeType: derivative.mimeType,
    sizeBytes: derivative.sizeBytes,
    sha256: derivative.sha256,
    contentUrl: `/v1/assets/${assetId}/derivatives/${derivative.kind}`,
    ...(derivative.generator ? { generator: derivative.generator } : {}),
  };
}

function metadataWithDerivatives(
  metadata: Record<string, unknown> | undefined,
  derivatives: StoredAssetDerivative[],
  assetId: string,
): Record<string, unknown> | undefined {
  if (derivatives.length === 0 && !metadata) return undefined;
  const descriptor = Object.fromEntries(
    derivatives.map((derivative) => [derivative.kind, derivativeDescriptor(assetId, derivative)]),
  );
  return {
    ...(metadata ?? {}),
    ...(derivatives.length > 0 ? { derivatives: descriptor } : {}),
  };
}

function isSafeDerivativeKind(value: string): boolean {
  return /^(thumbnail|poster|waveform|final_frame)$/.test(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
