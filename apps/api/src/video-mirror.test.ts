import { PassThrough, Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { S3Client, type GetObjectCommandOutput } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createChinaMediaMirror,
  createHongKongPrimaryReader,
  createVideoMirror,
} from './video-mirror';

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

describe('香港 OSS 私有媒体', () => {
  it('主桶使用固定公网域名签名，不暴露副本清理能力', async () => {
    vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({
      ContentType: 'video/mp4',
      ContentLength: 42,
    } as never);
    const reader = createHongKongPrimaryReader({
      ...env,
      S3_REGION: 'cn-hongkong',
      OSS_VIDEO_ENABLED: 'false',
    });
    expect(reader.primary).toBe(true);
    expect(reader).not.toHaveProperty('delete');
    const url = new URL((await reader.sign(id, digest, 42, 120))!);
    expect(url.hostname).toBe('fixture-primary.s3.oss-cn-hongkong.aliyuncs.com');
    expect(url.pathname).toBe(`/${key}`);
    expect(() => createHongKongPrimaryReader(env)).toThrow('区域');
  });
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
  it('为安全图片类型复用现有私有桶、原件键和只读元数据检查', async () => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockResolvedValue({ ContentType: 'Image/WebP; charset=binary', ContentLength: 42 } as never);
    const mirror = createVideoMirror(env)!;

    const url = new URL((await mirror.sign(id, digest, 42, 120, 'image/webp'))!);
    expect(url.hostname).toBe('fixture-hk.s3.oss-cn-hongkong.aliyuncs.com');
    expect(url.pathname).toBe(`/${key}`);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][0].constructor.name).toBe('HeadObjectCommand');
  });
  it('拒绝危险类型、元数据不匹配和无效大小', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send');
    const mirror = createVideoMirror(env)!;
    await expect(mirror.sign(id, digest, 42, 120, 'image/svg+xml')).resolves.toBeUndefined();
    await expect(mirror.sign(id, digest, 0, 120, 'image/png')).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    send
      .mockResolvedValueOnce({ ContentType: 'image/png', ContentLength: 41 } as never)
      .mockResolvedValueOnce({ ContentType: 'image/jpeg', ContentLength: 42 } as never)
      .mockResolvedValueOnce({ ContentType: 'image/svg+xml', ContentLength: 42 } as never);
    for (let i = 0; i < 3; i++) {
      await expect(mirror.sign(id, digest, 42, 120, 'image/png')).resolves.toBeUndefined();
    }
    expect(send).toHaveBeenCalledTimes(3);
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

const chinaEnv = {
  ...env,
  OSS_VIDEO_ENABLED: 'false',
  OSS_CN_ENABLED: 'true',
  OSS_CN_BUCKET: 'fixture-cn',
  OSS_CN_REGION: 'cn-hangzhou',
  OSS_CN_S3_ENDPOINT: 'https://s3.oss-cn-hangzhou.aliyuncs.com',
  OSS_CN_PREFIX: 'canvas-cn/',
};
const chinaKey = `canvas-cn/${id}/v1-${digest}`;

describe('大陆 OSS 私有媒体', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('只在显式启用时创建客户端', () => {
    expect(createChinaMediaMirror({})).toBeUndefined();
    expect(createChinaMediaMirror({ ...chinaEnv, OSS_CN_ENABLED: 'false' })).toBeUndefined();
  });

  it.each([
    ['OSS_CN_BUCKET', 'fixture.invalid'],
    ['OSS_CN_REGION', 'cn-hongkong'],
    ['OSS_CN_S3_ENDPOINT', 'http://s3.oss-cn-hangzhou.aliyuncs.com'],
    ['OSS_CN_S3_ENDPOINT', 'https://s3.oss-cn-hangzhou.aliyuncs.com/other'],
    ['OSS_CN_PREFIX', 'another-prefix/'],
    ['OSS_VIDEO_READ_KEY', undefined],
    ['OSS_VIDEO_READ_SECRET', undefined],
    ['S3_BUCKET', undefined],
    ['S3_KEY_PREFIX', 'fixture/../other'],
  ])('拒绝无效的 %s 配置', (name, value) => {
    expect(() => createChinaMediaMirror({ ...chinaEnv, [name]: value })).toThrow(
      '大陆媒体副本的私有桶、区域、地址、目录、API 凭据或主存储配置无效',
    );
  });

  it.each([
    ['image', 'image/png'],
    ['video', 'video/mp4'],
  ] as const)('仅用 HEAD 校验 %s 镜像并签发固定版本的短期 URL', async (mediaType, mimeType) => {
    const send = vi
      .spyOn(S3Client.prototype, 'send')
      .mockResolvedValue({ ContentType: mimeType, ContentLength: 42 } as never);
    const mirror = createChinaMediaMirror(chinaEnv)!;
    const url = new URL((await mirror.sign(id, digest, 42, 120, mediaType))!);

    expect(url.hostname).toBe('fixture-cn.s3.oss-cn-hangzhou.aliyuncs.com');
    expect(url.pathname).toBe(`/${chinaKey}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].constructor.name).toBe('HeadObjectCommand');
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ input: { Bucket: 'fixture-cn', Key: chinaKey } }),
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
    );
  });

  it('拒绝不匹配的长度、媒体类型和失败的 HEAD', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send');
    send
      .mockResolvedValueOnce({ ContentType: 'image/png', ContentLength: 41 } as never)
      .mockResolvedValueOnce({ ContentType: 'video/mp4', ContentLength: 42 } as never)
      .mockResolvedValueOnce({ ContentType: 'image/', ContentLength: 42 } as never)
      .mockRejectedValueOnce(new DOMException('fixture timeout', 'TimeoutError'));
    const mirror = createChinaMediaMirror(chinaEnv)!;

    for (let attempt = 0; attempt < 4; attempt++) {
      expect(await mirror.sign(id, digest, 42, 120, 'image')).toBeUndefined();
    }
    expect(send).toHaveBeenCalledTimes(4);
  });

  it('拒绝无效资产标识、摘要、大小和签名期限，跳过 HEAD', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    const mirror = createChinaMediaMirror(chinaEnv)!;

    expect(await mirror.sign('../invalid', digest, 42, 120, 'video')).toBeUndefined();
    expect(await mirror.sign(id, `${digest}/`, 42, 120, 'video')).toBeUndefined();
    expect(await mirror.sign(id, digest, Infinity, 120, 'video')).toBeUndefined();
    expect(await mirror.sign(id, digest, 42, 901, 'video')).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('使用同一原件键流式读取完整媒体', async () => {
    const body = Readable.from([Buffer.from('image')]);
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({
      $metadata: { httpStatusCode: 200 },
      Body: body,
      ContentLength: 5,
      ContentType: 'image/png',
    } as never);
    const mirror = createChinaMediaMirror(chinaEnv)!;

    expect(await mirror.open(id, digest, 5, 'image')).toBe(body);
    expect((await buffer(body)).toString()).toBe('image');
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].constructor.name).toBe('GetObjectCommand');
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ input: { Bucket: 'fixture-cn', Key: chinaKey } }),
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
    );
  });

  it('只读取请求的闭区间，响应头到达后撤销超时', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const body = new PassThrough();
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({
      $metadata: { httpStatusCode: 206 },
      Body: body,
      ContentLength: 3,
      ContentRange: 'bytes 4-6/42',
      ContentType: 'video/mp4',
    } as never);
    const mirror = createChinaMediaMirror(chinaEnv)!;

    expect(
      await mirror.open(id, digest, 42, 'video', { start: 4, end: 6 }, controller.signal),
    ).toBe(body);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        input: { Bucket: 'fixture-cn', Key: chinaKey, Range: 'bytes=4-6' },
      }),
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
    );
    await vi.advanceTimersByTimeAsync(1201);
    expect(send.mock.calls[0]![1]).toMatchObject({ abortSignal: { aborted: false } });
    expect(vi.getTimerCount()).toBe(0);
    expect(body.destroyed).toBe(false);
    body.end('vid');
    expect((await buffer(body)).toString()).toBe('vid');
  });

  it('收到已中止的信号时跳过 GET', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    const mirror = createChinaMediaMirror(chinaEnv)!;

    await expect(
      mirror.open(id, digest, 42, 'video', undefined, AbortSignal.abort()),
    ).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['客户端取消', '响应头超时'] as const)('%s 后销毁 SDK 迟到的正文', async (cause) => {
    vi.useFakeTimers();
    const client = new AbortController();
    const body = new PassThrough();
    let respond: (response: GetObjectCommandOutput) => void = () => undefined;
    const response = new Promise<GetObjectCommandOutput>((resolve) => {
      respond = resolve;
    });
    const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(() => response);
    const mirror = createChinaMediaMirror(chinaEnv)!;

    let finished = false;
    const pending = mirror.open(id, digest, 42, 'video', undefined, client.signal);
    void pending.then(() => {
      finished = true;
    });
    if (cause === '客户端取消') {
      client.abort();
      await vi.advanceTimersByTimeAsync(0);
    } else {
      await vi.advanceTimersByTimeAsync(1199);
      expect(finished).toBe(false);
      expect(send.mock.calls[0]![1]).toMatchObject({ abortSignal: { aborted: false } });
      await vi.advanceTimersByTimeAsync(1);
    }

    try {
      expect(finished).toBe(true);
      expect(await pending).toBeUndefined();
      expect(send.mock.calls[0]![1]).toMatchObject({ abortSignal: { aborted: true } });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      respond({
        $metadata: { httpStatusCode: 200 },
        Body: body,
        ContentLength: 42,
        ContentType: 'video/mp4',
      } as never);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(body.destroyed).toBe(true);
  });

  it.each([
    ['状态码', { $metadata: { httpStatusCode: 200 } }],
    ['对象总长度', { ContentRange: 'bytes 4-6/43' }],
    ['区间', { ContentRange: 'bytes 5-7/42' }],
    ['区间长度', { ContentLength: 42 }],
    ['媒体类型', { ContentType: 'image/png' }],
  ])('拒绝区间响应的错误%s，并销毁流', async (_field, override) => {
    const body = new PassThrough();
    vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({
      $metadata: { httpStatusCode: 206 },
      Body: body,
      ContentLength: 3,
      ContentRange: 'bytes 4-6/42',
      ContentType: 'video/mp4',
      ...override,
    } as never);
    const mirror = createChinaMediaMirror(chinaEnv)!;

    expect(await mirror.open(id, digest, 42, 'video', { start: 4, end: 6 })).toBeUndefined();
    expect(body.destroyed).toBe(true);
  });

  it('缺少正文、SDK 出错或请求超时时返回 undefined', async () => {
    vi.useFakeTimers();
    const send = vi.spyOn(S3Client.prototype, 'send');
    send
      .mockResolvedValueOnce({ $metadata: { httpStatusCode: 200 } } as never)
      .mockRejectedValueOnce(new Error('fixture network error'))
      .mockImplementationOnce(
        (_command, options) =>
          new Promise<never>((_, reject) => {
            const { abortSignal } = options as { abortSignal: AbortSignal };
            abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
          }),
      );
    const mirror = createChinaMediaMirror(chinaEnv)!;

    expect(await mirror.open(id, digest, 42, 'video')).toBeUndefined();
    expect(await mirror.open(id, digest, 42, 'video')).toBeUndefined();
    const pending = mirror.open(id, digest, 42, 'video');
    await vi.advanceTimersByTimeAsync(1200);
    expect(await pending).toBeUndefined();
    expect(send.mock.calls[2]![1]).toMatchObject({ abortSignal: { aborted: true } });
  });

  it('拒绝越界区间和无效原件标识，跳过 GET', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send');
    const mirror = createChinaMediaMirror(chinaEnv)!;

    expect(await mirror.open(id, digest, 42, 'video', { start: 0, end: 42 })).toBeUndefined();
    expect(await mirror.open(id, digest, 42, 'video', { start: 4, end: 3 })).toBeUndefined();
    expect(await mirror.open(id, digest, 42, 'video', { start: -1, end: 0 })).toBeUndefined();
    expect(await mirror.open('../invalid', digest, 42, 'video')).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('仅把已知主存储原始键映射到大陆目录进行删除', async () => {
    const send = vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({} as never);
    const mirror = createChinaMediaMirror(chinaEnv)!;

    await mirror.delete(`fixture-other/${id}/v1-${digest}`);
    await mirror.delete(`fixture/${id}/v1`);
    await mirror.delete(`fixture/${id}/v2-${digest}`);
    await mirror.delete(`fixture/../${id}/v1-${digest}`);
    await mirror.delete(`${key}.derivatives/poster`);
    await mirror.delete(chinaKey);
    expect(send).not.toHaveBeenCalled();

    await mirror.delete(key);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0].constructor.name).toBe('DeleteObjectCommand');
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ input: { Bucket: 'fixture-cn', Key: chinaKey } }),
      expect.objectContaining({ abortSignal: expect.any(AbortSignal) }),
    );
  });
});
