import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export interface VideoMirror {
  sign(
    assetId: string,
    digest: string,
    sizeBytes: number,
    expiresIn: number,
  ): Promise<string | undefined>;
}

/** 专用私有桶。使用服务端固定地域，永不接受客户端传入的对象键、主机或凭据。 */
export function createVideoMirror(
  env: NodeJS.ProcessEnv,
): (VideoMirror & { delete(key: string): Promise<void> }) | undefined {
  if (env.OSS_VIDEO_ENABLED !== 'true') return undefined;
  const bucket = env.OSS_VIDEO_BUCKET?.trim();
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
    async sign(id, digest, sizeBytes, expiresIn) {
      if (!/^[a-f0-9-]{36}$/.test(id) || !/^[a-f0-9]{64}$/.test(digest) || sizeBytes <= 0)
        return undefined;
      const target = { Bucket: bucket, Key: `${prefix}/${id}/v1-${digest}` };
      const head = await client.send(new HeadObjectCommand(target), {
        abortSignal: AbortSignal.timeout(1200),
      });
      if (head.ContentLength !== sizeBytes || !head.ContentType?.startsWith('video/'))
        return undefined;
      return getSignedUrl(client, new GetObjectCommand(target), { expiresIn });
    },
  };
}
