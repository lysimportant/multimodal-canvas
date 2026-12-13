import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVideoMirror } from './video-mirror';

const id = '123e4567-e89b-42d3-a456-426614174000';
const digest = 'd'.repeat(64);
const key = `fixture/${id}/v1-${digest}`;
const env = {
  OSS_VIDEO_ENABLED: 'true',
  S3_BUCKET: 'fixture-primary',
  S3_KEY_PREFIX: '/fixture/',
  OSS_VIDEO_BUCKET: 'fixture-hk',
  OSS_VIDEO_READ_KEY: 'synthetic',
  OSS_VIDEO_READ_SECRET: 'synthetic',
};

describe('香港 OSS 私有视频', () => {
  afterEach(() => vi.restoreAllMocks());
  it('仅检查元数据，签名绑定香港桶、原始版本和有效期，不获取正文', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockResolvedValue({ ContentType: 'video/mp4', ContentLength: 42 } as never);
    const mirror = createVideoMirror(env)!;
    const url = new URL((await mirror.sign(id, digest, 42, 120))!);
    expect(url.hostname).toBe('fixture-hk.s3.oss-cn-hongkong.aliyuncs.com');
    expect(url.pathname).toBe(`/${key}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].constructor.name).toBe('HeadObjectCommand');
    expect(await mirror.sign(id, digest, 41, 120)).toBeUndefined();
  });
  it('仅清理当前前缀的副本，不动预览和其他环境的对象', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    const mirror = createVideoMirror(env)!;
    await mirror.delete(`other/${id}/v1-${digest}`);
    await mirror.delete(`${key}.derivatives/poster`);
    expect(send).not.toHaveBeenCalled();
    await mirror.delete(key);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].constructor.name).toBe('DeleteObjectCommand');
  });
});
