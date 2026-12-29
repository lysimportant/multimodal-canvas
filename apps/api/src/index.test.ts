import { afterEach, expect, it, vi } from 'vitest';

const createApiRateLimiter = vi.hoisted(() => vi.fn());
const buildApp = vi.hoisted(() => vi.fn());
vi.mock('./runtime-rate-limit', () => ({ createApiRateLimiter }));
vi.mock('./app', () => ({ buildApp }));

afterEach(() => {
  createApiRateLimiter.mockClear();
  buildApp.mockClear();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each(['OSS_VIDEO_READ_KEY', 'OSS_VIDEO_READ_SECRET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'])(
  '香港 OSS 主存储缺少 %s 时在初始化服务前拒绝启动',
  async (missingVariable) => {
    vi.stubEnv('DATABASE_URL', undefined);
    vi.stubEnv('S3_BUCKET', 'canvas-fixture');
    vi.stubEnv('S3_REGION', 'cn-hongkong');
    vi.stubEnv('S3_ENDPOINT', 'https://s3.oss-cn-hongkong.aliyuncs.com');
    vi.stubEnv('S3_ACCESS_KEY', 'synthetic-write-key');
    vi.stubEnv('S3_SECRET_KEY', 'synthetic-write-secret');
    vi.stubEnv('OSS_VIDEO_READ_KEY', 'synthetic-read-key');
    vi.stubEnv('OSS_VIDEO_READ_SECRET', 'synthetic-read-secret');
    vi.stubEnv(missingVariable, '');

    await expect(import('./index')).rejects.toThrow('香港 OSS 主存储需要完整的独立读写凭据');
    expect(createApiRateLimiter).not.toHaveBeenCalled();
    expect(buildApp).not.toHaveBeenCalled();
  },
);
