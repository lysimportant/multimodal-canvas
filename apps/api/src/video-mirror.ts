import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { AssetByteRange } from './asset-shares';

export interface VideoMirror {
  /** 主桶内生成原件没有副本标记，签发前仍须核实对象。 */
  readonly primary?: true;
  sign(
    assetId: string,
    digest: string,
    sizeBytes: number,
    expiresIn: number,
    imageMimeType?: string,
  ): Promise<string | undefined>;
}

export interface ChinaMediaMirror {
  sign(
    assetId: string,
    digest: string,
    sizeBytes: number,
    expiresIn: number,
    mediaType: 'image' | 'video',
  ): Promise<string | undefined>;
  open(
    assetId: string,
    digest: string,
    sizeBytes: number,
    mediaType: 'image' | 'video',
    range?: AssetByteRange,
    signal?: AbortSignal,
  ): Promise<Readable | undefined>;
  delete(key: string): Promise<void>;
}

const chinaMirrorRegion = 'cn-hangzhou';
const chinaMirrorEndpoint = 'https://s3.oss-cn-hangzhou.aliyuncs.com';
const chinaMirrorPrefix = 'canvas-cn/';
const chinaMirrorHeaderTimeoutMs = 1200;
const assetIdPattern = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const digestPattern = '[a-f0-9]{64}';
const assetIdRegex = new RegExp(`^${assetIdPattern}$`);
const digestRegex = new RegExp(`^${digestPattern}$`);
const mirrorSourceKeyRegex = new RegExp(`^${assetIdPattern}/v1-${digestPattern}$`);

/** 香港图片签名只允许浏览器原生支持的栅格格式。 */
export function hongKongMirrorImageMimeType(value: string | undefined): string | undefined {
  const mimeType = value?.split(';', 1)[0]?.trim().toLowerCase();
  return mimeType && /^image\/(?:png|jpeg|webp|gif|avif)$/.test(mimeType) ? mimeType : undefined;
}

function validChinaMirrorObject(
  id: string,
  digest: string,
  sizeBytes: number,
  mediaType: 'image' | 'video',
): boolean {
  return (
    assetIdRegex.test(id) &&
    digestRegex.test(digest) &&
    Number.isSafeInteger(sizeBytes) &&
    sizeBytes > 0 &&
    (mediaType === 'image' || mediaType === 'video')
  );
}

function matchesChinaMirrorMediaType(
  contentTypeHeader: string | undefined,
  mediaType: 'image' | 'video',
): boolean {
  const contentType = contentTypeHeader?.split(';', 1)[0]?.trim().toLowerCase();
  return (
    contentType?.startsWith(`${mediaType}/`) === true &&
    /^[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(contentType.slice(mediaType.length + 1))
  );
}

/** 大陆副本仅使用固定区域和私有目录，主存储对象键只用于定位待清理的副本。 */
export function createChinaMediaMirror(env: NodeJS.ProcessEnv): ChinaMediaMirror | undefined {
  if (env.OSS_CN_ENABLED !== 'true') return undefined;
  const bucket = env.OSS_CN_BUCKET?.trim();
  const accessKeyId = env.OSS_VIDEO_READ_KEY?.trim();
  const secretAccessKey = env.OSS_VIDEO_READ_SECRET?.trim();
  const sourcePrefix = (env.S3_KEY_PREFIX?.trim() || 'assets').replace(/^\/+|\/+$/g, '');
  if (
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    env.OSS_CN_REGION !== chinaMirrorRegion ||
    env.OSS_CN_S3_ENDPOINT !== chinaMirrorEndpoint ||
    env.OSS_CN_PREFIX !== chinaMirrorPrefix ||
    !accessKeyId ||
    !secretAccessKey ||
    !env.S3_BUCKET?.trim() ||
    /[\\\s\u0000-\u001f]/.test(sourcePrefix) ||
    sourcePrefix.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error('大陆媒体副本的私有桶、区域、地址、目录、API 凭据或主存储配置无效');
  }

  const client = new S3Client({
    region: chinaMirrorRegion,
    endpoint: chinaMirrorEndpoint,
    forcePathStyle: false,
    maxAttempts: 1,
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId, secretAccessKey },
  });
  return {
    async sign(id, digest, sizeBytes, expiresIn, mediaType) {
      if (
        !validChinaMirrorObject(id, digest, sizeBytes, mediaType) ||
        !Number.isSafeInteger(expiresIn) ||
        expiresIn < 1 ||
        expiresIn > 900
      ) {
        return undefined;
      }

      const target = { Bucket: bucket, Key: `${chinaMirrorPrefix}${id}/v1-${digest}` };
      try {
        const head = await client.send(new HeadObjectCommand(target), {
          abortSignal: AbortSignal.timeout(chinaMirrorHeaderTimeoutMs),
        });
        if (
          head.ContentLength !== sizeBytes ||
          !matchesChinaMirrorMediaType(head.ContentType, mediaType)
        ) {
          return undefined;
        }
        return await getSignedUrl(client, new GetObjectCommand(target), { expiresIn });
      } catch {
        return undefined;
      }
    },
    async open(id, digest, sizeBytes, mediaType, range, signal) {
      if (signal?.aborted || !validChinaMirrorObject(id, digest, sizeBytes, mediaType))
        return undefined;
      if (
        range &&
        (!Number.isSafeInteger(range.start) ||
          !Number.isSafeInteger(range.end) ||
          range.start < 0 ||
          range.end < range.start ||
          range.end >= sizeBytes)
      ) {
        return undefined;
      }

      const requestedRange = range ? `bytes=${range.start}-${range.end}` : undefined;
      const expectedRange = range ? `bytes ${range.start}-${range.end}/${sizeBytes}` : undefined;
      const expectedLength = range ? range.end - range.start + 1 : sizeBytes;
      const controller = new AbortController();
      const abortSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
      // 只限等响应头的时间，交还流后由消费方管理正文传输。
      const headerTimeout = setTimeout(() => controller.abort(), chinaMirrorHeaderTimeoutMs);
      let cancelWait = () => {};
      const cancelled = new Promise<undefined>((resolve) => {
        cancelWait = () => resolve(undefined);
      });
      abortSignal.addEventListener('abort', cancelWait, { once: true });
      try {
        const pending = client.send(
          new GetObjectCommand({
            Bucket: bucket,
            Key: `${chinaMirrorPrefix}${id}/v1-${digest}`,
            ...(requestedRange ? { Range: requestedRange } : {}),
          }),
          { abortSignal },
        );
        const response = await Promise.race([pending, cancelled]);
        if (!response || abortSignal.aborted) {
          // SDK 仍可能在取消后返回正文，不能把无人消费的流留在连接上。
          void pending
            .then(({ Body }) => {
              if (Body instanceof Readable) Body.destroy();
            })
            .catch(() => undefined);
          return undefined;
        }
        const body = response.Body;
        if (!(body instanceof Readable)) return undefined;
        if (
          response.$metadata.httpStatusCode !== (range ? 206 : 200) ||
          response.ContentLength !== expectedLength ||
          response.ContentRange !== expectedRange ||
          !matchesChinaMirrorMediaType(response.ContentType, mediaType)
        ) {
          body.destroy();
          return undefined;
        }
        return body;
      } catch {
        return undefined;
      } finally {
        abortSignal.removeEventListener('abort', cancelWait);
        clearTimeout(headerTimeout);
      }
    },
    async delete(key) {
      if (!key.startsWith(`${sourcePrefix}/`)) return;
      const objectKey = key.slice(sourcePrefix.length + 1);
      if (!mirrorSourceKeyRegex.test(objectKey)) return;
      try {
        await client.send(
          new DeleteObjectCommand({ Bucket: bucket, Key: `${chinaMirrorPrefix}${objectKey}` }),
          { abortSignal: AbortSignal.timeout(3000) },
        );
      } catch {
        throw new Error('大陆媒体副本删除失败，等待桶生命周期清理');
      }
    },
  };
}

/** 只向 API 提供主桶生成原件的短期读取能力，不注册副本写入或清理。 */
export function createHongKongPrimaryReader(env: NodeJS.ProcessEnv): VideoMirror {
  if (env.S3_REGION !== 'cn-hongkong' || !env.S3_BUCKET?.trim()) {
    throw new Error('香港主桶区域或名称无效');
  }
  const { sign } = createHongKongClient(env, env.S3_BUCKET.trim());
  return { primary: true, sign };
}

/** 专用私有桶。使用服务端固定地域，永不接受客户端传入的对象键、主机或凭据。 */
export function createVideoMirror(
  env: NodeJS.ProcessEnv,
): (VideoMirror & { delete(key: string): Promise<void> }) | undefined {
  if (env.OSS_VIDEO_ENABLED !== 'true') return undefined;
  return createHongKongClient(env, env.OSS_VIDEO_BUCKET?.trim());
}

function createHongKongClient(
  env: NodeJS.ProcessEnv,
  bucket: string | undefined,
): VideoMirror & { delete(key: string): Promise<void> } {
  const accessKeyId = env.OSS_VIDEO_READ_KEY?.trim();
  const secretAccessKey = env.OSS_VIDEO_READ_SECRET?.trim();
  if (
    !bucket ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
    !accessKeyId ||
    !secretAccessKey ||
    !env.S3_BUCKET
  )
    throw new Error('香港视频副本缺少私有桶或 API 凭据，或未配置主存储');
  const prefix = (env.S3_KEY_PREFIX?.trim() || 'assets').replace(/^\/+|\/+$/g, '');
  const client = new S3Client({
    region: 'cn-hongkong',
    endpoint: 'https://s3.oss-cn-hongkong.aliyuncs.com',
    forcePathStyle: false,
    maxAttempts: 1,
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId, secretAccessKey },
  });
  return {
    async delete(key) {
      if (
        !key.startsWith(`${prefix}/`) ||
        !/^[a-f0-9-]{36}\/v1-[a-f0-9]{64}$/.test(key.slice(prefix.length + 1))
      )
        return;
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: AbortSignal.timeout(3000),
        });
      } catch {
        throw new Error('香港副本删除失败，等待桶生命周期清理');
      }
    },
    async sign(id, digest, sizeBytes, expiresIn, imageMimeType) {
      const image =
        imageMimeType === undefined ? undefined : hongKongMirrorImageMimeType(imageMimeType);
      if (
        !assetIdRegex.test(id) ||
        !digestRegex.test(digest) ||
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes <= 0 ||
        !Number.isSafeInteger(expiresIn) ||
        expiresIn < 1 ||
        expiresIn > 900 ||
        (imageMimeType !== undefined && !image)
      )
        return undefined;
      const target = { Bucket: bucket, Key: `${prefix}/${id}/v1-${digest}` };
      const head = await client.send(new HeadObjectCommand(target), {
        abortSignal: AbortSignal.timeout(1200),
      });
      const correctMediaType = image
        ? hongKongMirrorImageMimeType(head.ContentType) === image
        : head.ContentType?.startsWith('video/');
      if (head.ContentLength !== sizeBytes || !correctMediaType) return undefined;
      return getSignedUrl(client, new GetObjectCommand(target), { expiresIn });
    },
  };
}
