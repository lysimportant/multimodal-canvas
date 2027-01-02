/** 对象存储、可选外部数据库和持久密钥测试；仅使用临时合成文件。 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkWorkerArchiveDirectory, runtimeEnvironment } from './runtime.mjs';

/** 为单个用例创建稳定合成密钥，结束时精确清理临时目录。 */
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'canvas-oss-runtime-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secret = Object.fromEntries(
    ['postgres', 'redis', 'jwt', 'encryption', 'webhook'].map((name, index) => [
      name,
      String(index + 1).repeat(64),
    ]),
  );
  await writeFile(join(directory, 'runtime.json'), JSON.stringify(secret));
  const environment = {
    S3_ENDPOINT: 'https://s3.oss-cn-hongkong.aliyuncs.com',
    S3_BUCKET: 'synthetic-bucket',
    S3_ACCESS_KEY: 'synthetic-access',
    S3_SECRET_KEY: 'synthetic-secret',
  };
  return { directory, secret, environment };
}

test('香港 OSS 固定地域和校验和，默认数据库和 TLS Redis 使用稳定密钥', async (t) => {
  const options = await fixture(t);
  const before = await readFile(join(options.directory, 'runtime.json'), 'utf8');
  const runtime = await runtimeEnvironment(options);
  assert.equal(runtime.S3_REGION, 'cn-hongkong');
  assert.equal(runtime.S3_UPLOAD_MODE, 'proxy');
  assert.equal(runtime.S3_DOWNLOAD_MODE, 'direct');
  assert.equal(runtime.S3_PROVIDER_ENDPOINT, '');
  assert.equal(runtime.AWS_REQUEST_CHECKSUM_CALCULATION, 'WHEN_REQUIRED');
  assert.equal(runtime.AWS_RESPONSE_CHECKSUM_VALIDATION, 'WHEN_REQUIRED');
  assert.equal(runtime.API_JWT_SECRET, options.secret.jwt);
  assert.equal(runtime.AI_CREDENTIAL_ENCRYPTION_KEY, options.secret.encryption);
  assert.equal(new URL(runtime.DATABASE_URL).hostname, 'postgres');
  assert.equal(new URL(runtime.REDIS_URL).protocol, 'rediss:');
  assert.equal(runtime.WORKER_PROVIDER, 'newapi');
  assert.equal(runtime.RUN_SERVICE, 'bullmq');
  assert.equal(await readFile(join(options.directory, 'runtime.json'), 'utf8'), before);
});

test('香港 OSS 的内网和公网端点都可使用可选的下载代理', async (t) => {
  const options = await fixture(t);
  for (const endpoint of [
    'https://s3.oss-cn-hongkong-internal.aliyuncs.com',
    'https://s3.oss-cn-hongkong.aliyuncs.com/',
  ]) {
    const runtime = await runtimeEnvironment({
      ...options,
      environment: {
        ...options.environment,
        S3_REGION: 'cn-hongkong',
        S3_ENDPOINT: endpoint,
        S3_DOWNLOAD_MODE: 'proxy',
        OSS_VIDEO_ENABLED: 'true',
        OSS_VIDEO_BUCKET: 'synthetic-replica',
      },
    });
    assert.equal(runtime.S3_REGION, 'cn-hongkong');
    assert.equal(runtime.S3_ENDPOINT, endpoint);
    assert.equal(runtime.S3_BUCKET, options.environment.S3_BUCKET);
    assert.equal(runtime.S3_UPLOAD_MODE, 'proxy');
    assert.equal(runtime.S3_DOWNLOAD_MODE, 'proxy');
    assert.equal(runtime.S3_PROVIDER_ENDPOINT, '');
    assert.equal(runtime.AWS_REQUEST_CHECKSUM_CALCULATION, 'WHEN_REQUIRED');
    assert.equal(runtime.AWS_RESPONSE_CHECKSUM_VALIDATION, 'WHEN_REQUIRED');
  }
});

test('对象存储拒绝非标准端点、无效桶名及香港 OSS 冲突配置', async (t) => {
  const options = await fixture(t);
  const hostname = 's3.oss-cn-hongkong.aliyuncs.com';
  const endpoint = `https://${hostname}`;
  const environment = { ...options.environment, S3_REGION: 'cn-hongkong', S3_ENDPOINT: endpoint };

  for (const invalidEndpoint of [
    'https://synthetic.eu.objects.example.com',
    'https://s3.oss-cn-hangzhou.aliyuncs.com',
    `http://${hostname}`,
    `https://synthetic-bucket.${hostname}`,
    `https://${hostname}.example.com`,
    `https://synthetic:invalid@${hostname}`,
    `https://${hostname}:8443`,
    `${endpoint}/bucket`,
    `${endpoint}/bucket/..`,
    `${endpoint}?`,
    `${endpoint}#`,
  ]) {
    await assert.rejects(
      runtimeEnvironment({
        ...options,
        environment: { ...environment, S3_ENDPOINT: invalidEndpoint },
      }),
      { code: 'INVALID_RUNTIME_S3_ENDPOINT' },
    );
  }
  for (const bucket of ['ab', 'BadBucket', '-bucket', 'bucket-', 'bucket.name', 'a'.repeat(64)]) {
    await assert.rejects(
      runtimeEnvironment({ ...options, environment: { ...environment, S3_BUCKET: bucket } }),
      { code: 'INVALID_RUNTIME_S3_BUCKET' },
    );
  }

  for (const [name, value] of [
    ['S3_UPLOAD_MODE', 'direct'],
    ['S3_DOWNLOAD_MODE', 'invalid-mode'],
    ['S3_PROVIDER_ENDPOINT', 'https://objects.example.com'],
  ]) {
    await assert.rejects(
      runtimeEnvironment({ ...options, environment: { ...environment, [name]: value } }),
      { code: `INVALID_RUNTIME_${name}` },
    );
  }
  for (const [enabled, bucket] of [
    ['OSS_VIDEO_ENABLED', 'OSS_VIDEO_BUCKET'],
    ['OSS_CN_ENABLED', 'OSS_CN_BUCKET'],
  ]) {
    await assert.rejects(
      runtimeEnvironment({
        ...options,
        environment: {
          ...environment,
          [enabled]: 'true',
          [bucket]: environment.S3_BUCKET,
        },
      }),
      { code: `INVALID_RUNTIME_${bucket}` },
    );
  }
});

test('外部数据库连接串保持完整，迁移和应用不重写 Neon TLS 查询参数', async (t) => {
  const options = await fixture(t);
  options.environment.DATABASE_URL =
    'postgresql://synthetic:synthetic@ep-synthetic.neon.tech/neondb?sslmode=require';
  assert.equal((await runtimeEnvironment(options)).DATABASE_URL, options.environment.DATABASE_URL);
  for (const value of [
    'postgresql://synthetic:synthetic@ep-synthetic-pooler.neon.tech/neondb?sslmode=require',
    'postgresql://synthetic:synthetic@ep-synthetic.neon.tech/neondb',
  ]) {
    await assert.rejects(
      runtimeEnvironment({
        ...options,
        environment: { ...options.environment, DATABASE_URL: value },
      }),
      { code: 'INVALID_RUNTIME_DATABASE_URL' },
    );
  }
});

test('香港 OSS 缺少必需字段或端点无效时拒绝启动且不回显秘密', async (t) => {
  const options = await fixture(t);
  for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY']) {
    await assert.rejects(
      runtimeEnvironment({ ...options, environment: { ...options.environment, [name]: '' } }),
      { code: `INVALID_RUNTIME_${name}` },
    );
  }
  for (const endpoint of [
    'https://storage.example.com',
    'http://s3.oss-cn-hongkong.aliyuncs.com',
    'https://secret:password@s3.oss-cn-hongkong.aliyuncs.com',
    'https://s3.oss-cn-hongkong.aliyuncs.com/bucket',
    'https://s3.oss-cn-hongkong.aliyuncs.com?token=secret',
  ]) {
    await assert.rejects(
      runtimeEnvironment({
        ...options,
        environment: { ...options.environment, S3_ENDPOINT: endpoint },
      }),
      (error) =>
        error.code === 'INVALID_RUNTIME_S3_ENDPOINT' &&
        !error.message.includes('password') &&
        !error.message.includes('token='),
    );
  }
});

test('非香港地域和无效数据库连接分别报告对应字段', async (t) => {
  const options = await fixture(t);
  for (const region of ['auto', 'us-east-1', 'cn-hangzhou']) {
    await assert.rejects(
      runtimeEnvironment({
        ...options,
        environment: { ...options.environment, S3_REGION: region },
      }),
      { code: 'INVALID_RUNTIME_S3_REGION' },
    );
  }
  await assert.rejects(
    runtimeEnvironment({
      ...options,
      environment: { ...options.environment, DATABASE_URL: 'https://secret:password@example.com' },
    }),
    { code: 'INVALID_RUNTIME_DATABASE_URL' },
  );
});

test('Cloudflare R2 兼容主存储默认代理下载，并拒绝无效端点和错配地域', async (t) => {
  const options = await fixture(t);
  const r2Endpoint = 'https://synthetic-account.r2.cloudflarestorage.com';
  const runtime = await runtimeEnvironment({
    ...options,
    environment: {
      ...options.environment,
      S3_REGION: 'auto',
      S3_ENDPOINT: r2Endpoint,
      S3_BUCKET: 'canvas',
      OSS_VIDEO_ENABLED: 'true',
      OSS_VIDEO_BUCKET: 'synthetic-replica',
    },
  });
  assert.equal(runtime.S3_REGION, 'auto');
  assert.equal(runtime.S3_ENDPOINT, r2Endpoint);
  assert.equal(runtime.S3_BUCKET, 'canvas');
  assert.equal(runtime.S3_UPLOAD_MODE, 'proxy');
  assert.equal(runtime.S3_DOWNLOAD_MODE, 'proxy');
  assert.equal(runtime.S3_PROVIDER_ENDPOINT, '');
  assert.equal(runtime.AWS_REQUEST_CHECKSUM_CALCULATION, 'WHEN_REQUIRED');
  assert.equal(runtime.AWS_RESPONSE_CHECKSUM_VALIDATION, 'WHEN_REQUIRED');

  await assert.rejects(
    runtimeEnvironment({
      ...options,
      environment: {
        ...options.environment,
        S3_REGION: 'cn-hongkong',
        S3_ENDPOINT: r2Endpoint,
      },
    }),
    { code: 'INVALID_RUNTIME_S3_ENDPOINT' },
  );
  for (const invalidEndpoint of [
    'http://synthetic-account.r2.cloudflarestorage.com',
    'https://.r2.cloudflarestorage.com',
    'https://synthetic-account.r2.cloudflarestorage.com/canvas',
    'https://synthetic-account.r2.cloudflarestorage.com?token=secret',
    'https://secret:password@synthetic-account.r2.cloudflarestorage.com',
    'https://synthetic-account.r2.cloudflarestorage.com:8443',
  ]) {
    await assert.rejects(
      runtimeEnvironment({
        ...options,
        environment: {
          ...options.environment,
          S3_REGION: 'auto',
          S3_ENDPOINT: invalidEndpoint,
        },
      }),
      { code: 'INVALID_RUNTIME_S3_ENDPOINT' },
    );
  }
});

test('现有密钥格式损坏时拒绝启动且不生成新密钥', async (t) => {
  const options = await fixture(t);
  await writeFile(join(options.directory, 'runtime.json'), '{}');
  await assert.rejects(runtimeEnvironment(options), { code: 'INVALID_RUNTIME_postgres' });
  assert.equal(await readFile(join(options.directory, 'runtime.json'), 'utf8'), '{}');
});

test('只检查 Worker 显式配置的归档目录，成功后不留文件', async (t) => {
  const { directory, environment } = await fixture(t);
  const archive = join(directory, 'archive');
  await checkWorkerArchiveDirectory('worker', environment);
  await checkWorkerArchiveDirectory('api', { RESULT_ASSET_ARCHIVE_DIR: archive });
  await assert.rejects(stat(archive), { code: 'ENOENT' });

  await mkdir(archive);
  await checkWorkerArchiveDirectory('worker', { RESULT_ASSET_ARCHIVE_DIR: archive });
  assert.deepEqual(await readdir(archive), []);
});

test('Worker 拒绝空白、相对路径、缺失目录和普通文件，错误不回显路径', async (t) => {
  const { directory } = await fixture(t);
  const missing = join(directory, 'missing-archive');
  const file = join(directory, 'archive-file');
  await writeFile(file, 'synthetic');

  for (const value of ['', ' \t ', 'synthetic-relative-archive', missing, file]) {
    await assert.rejects(
      checkWorkerArchiveDirectory('worker', { RESULT_ASSET_ARCHIVE_DIR: value }),
      (error) => {
        assert.equal(error.code, 'INVALID_RUNTIME_RESULT_ASSET_ARCHIVE_DIR');
        assert.equal(error.path, undefined);
        if (value.trim()) assert.ok(!error.message.includes(value));
        return true;
      },
    );
  }
  await assert.rejects(stat(missing), { code: 'ENOENT' });
  assert.equal(await readFile(file, 'utf8'), 'synthetic');
});
