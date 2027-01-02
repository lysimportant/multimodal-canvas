/** 使用合成变量检查 Compose 的本地数据库、OSS 权限隔离和稳定密钥；不启动业务设施。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertEmptySecretViews,
  createSecretViews,
  restrictSecretTree,
  SECRET_VIEWS,
} from './init.mjs';

/** 不继承用户部署配置；只保留 CLI 所需系统变量及合成连接信息。 */
const environment = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG,
  DOCKER_HOST: 'unix:///synthetic-canvas-test/nonexistent.sock',
  COMPOSE_DISABLE_ENV_FILE: '1',
  COMPOSE_PROFILES: '',
  S3_ENDPOINT: 'https://s3.oss-cn-hongkong.aliyuncs.com',
  S3_BUCKET: 'synthetic-canvas',
  S3_ACCESS_KEY: 'synthetic-access-key',
  S3_SECRET_KEY: 'synthetic-secret-key',
  OSS_VIDEO_READ_KEY: 'synthetic-api-read-key',
  OSS_VIDEO_READ_SECRET: 'synthetic-api-read-secret',
  OSS_PRIMARY_READ_KEY: 'synthetic-worker-read-key',
  OSS_PRIMARY_READ_SECRET: 'synthetic-worker-read-secret',
  NEW_API_ISSUER: 'https://newapi.example.com',
  NEW_API_CLIENT_ID: 'canvas',
  NEW_API_INSTANCE_ID: 'main',
  MC_HTTP_PORT: '8080',
};
const root = fileURLToPath(new URL('../../', import.meta.url));

/** 调用 Compose 自身解析服务配置；不启动或修改容器。 */
function compose({ profile, values = {}, overlays = [], autoOverride = false } = {}) {
  const arguments_ = ['compose'];
  if (!autoOverride) {
    arguments_.push('-f', 'compose.yaml');
    for (const overlay of overlays) arguments_.push('-f', overlay);
  }
  if (profile) arguments_.push('--profile', profile);
  arguments_.push('config', '--format', 'json');
  return JSON.parse(
    execFileSync('docker', arguments_, {
      cwd: root,
      encoding: 'utf8',
      env: { ...environment, ...values },
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
}

test('默认栈仅含应用、数据库、队列和一次性初始化/迁移，对象存储配置必须存在', () => {
  const configuration = compose({ values: { CANVAS_WEB_URL: 'http://localhost:8080' } });
  assert.deepEqual(Object.keys(configuration.services).sort(), [
    'api',
    'initialize',
    'migrate',
    'postgres',
    'redis',
    'web',
    'worker',
  ]);
  assert.equal(configuration.name, 'multimodal-canvas-app');
  for (const name of [
    'S3_ENDPOINT',
    'S3_BUCKET',
    'S3_ACCESS_KEY',
    'S3_SECRET_KEY',
    'OSS_VIDEO_READ_KEY',
    'OSS_VIDEO_READ_SECRET',
    'OSS_PRIMARY_READ_KEY',
    'OSS_PRIMARY_READ_SECRET',
    'NEW_API_ISSUER',
  ]) {
    assert.throws(() => compose({ values: { [name]: '' } }));
  }
});

test('部署固定持久执行和 New API，香港 OSS 默认直连下载并经本站供应素材', () => {
  const configuration = compose();
  for (const service of ['api', 'worker', 'migrate']) {
    const runtime = configuration.services[service].environment;
    assert.equal(runtime.NODE_ENV, 'production');
    assert.equal(runtime.RUN_SERVICE, 'bullmq');
    assert.equal(runtime.WORKER_PROVIDER, 'newapi');
    assert.equal(runtime.S3_ENDPOINT, environment.S3_ENDPOINT);
    assert.equal(runtime.S3_REGION, 'cn-hongkong');
    assert.equal(runtime.AWS_REQUEST_CHECKSUM_CALCULATION, 'WHEN_REQUIRED');
    assert.equal(runtime.AWS_RESPONSE_CHECKSUM_VALIDATION, 'WHEN_REQUIRED');
    assert.equal(runtime.S3_UPLOAD_MODE, 'proxy');
    assert.equal(runtime.S3_DOWNLOAD_MODE, 'direct');
    assert.equal(runtime.S3_PROVIDER_ENDPOINT, '');
    assert.equal(runtime.FFMPEG_ENABLED, 'true');
    assert.equal(runtime.FFPROBE_ENABLED, 'true');
    assert.equal(runtime.NEW_API_REDIRECT_URI, 'http://localhost:8080/v1/auth/newapi/callback');
    assert.equal(runtime.CANVAS_WEB_URL, 'http://localhost:8080');
    assert.equal(runtime.CORS_ORIGIN, '');
    assert.equal(runtime.API_TRUST_PROXY_HOPS, '1');
    assert.equal(runtime.RUN_QUEUE_NAME, 'canvas-accounts-v1');
    assert.equal(runtime.DATABASE_URL, undefined);
    assert.equal(runtime.API_JWT_SECRET, undefined);
    assert.equal(runtime.AI_CREDENTIAL_ENCRYPTION_KEY, undefined);
    assert.equal(runtime.NEW_API_WEBHOOK_SECRET, undefined);
    assert.equal(runtime.NEW_API_API_KEY, undefined);
    assert.ok(!runtime.NODE_TLS_REJECT_UNAUTHORIZED);
  }
  assert.equal(configuration.services.api.environment.VIDEO_DOWNLOAD_LIMIT_ENABLED, 'false');
  assert.equal(
    compose({ values: { VIDEO_DOWNLOAD_LIMIT_ENABLED: 'true' } }).services.api.environment
      .VIDEO_DOWNLOAD_LIMIT_ENABLED,
    'true',
  );
  assert.equal(
    configuration.services.api.depends_on.migrate.condition,
    'service_completed_successfully',
  );
  assert.equal(configuration.services.worker.depends_on.api.condition, 'service_healthy');
});

test('Compose 将香港 OSS 内网端点和可选下载代理传递给 API、Worker 和 migrate', () => {
  const endpoint = 'https://s3.oss-cn-hongkong-internal.aliyuncs.com';
  const configuration = compose({
    values: {
      S3_ENDPOINT: endpoint,
      S3_DOWNLOAD_MODE: 'proxy',
      OSS_PRIMARY_READ_KEY: 'synthetic-oss-reader',
      OSS_PRIMARY_READ_SECRET: 'synthetic-oss-secret',
    },
  });
  assert.equal(
    configuration.services.worker.environment.OSS_VIDEO_READ_KEY,
    'synthetic-oss-reader',
  );
  assert.equal(
    configuration.services.worker.environment.OSS_VIDEO_READ_SECRET,
    'synthetic-oss-secret',
  );
  assert.equal(
    configuration.services.api.environment.OSS_VIDEO_READ_KEY,
    environment.OSS_VIDEO_READ_KEY,
  );
  assert.equal(
    configuration.services.api.environment.OSS_VIDEO_READ_SECRET,
    environment.OSS_VIDEO_READ_SECRET,
  );
  assert.equal(configuration.services.migrate.environment.OSS_VIDEO_READ_KEY, undefined);
  for (const service of ['api', 'worker', 'migrate']) {
    const runtime = configuration.services[service].environment;
    assert.equal(runtime.S3_REGION, 'cn-hongkong');
    assert.equal(runtime.S3_ENDPOINT, endpoint);
    assert.equal(runtime.S3_UPLOAD_MODE, 'proxy');
    assert.equal(runtime.S3_DOWNLOAD_MODE, 'proxy');
    assert.equal(runtime.S3_PROVIDER_ENDPOINT, '');
  }
});

test('只有 Web 发布回环端口；数据与稳定密钥卷名称保持原部署兼容', () => {
  const configuration = compose();
  assert.equal(configuration.services.web.ports[0].host_ip, '127.0.0.1');
  assert.equal(configuration.services.web.ports[0].published, '8080');
  for (const name of ['api', 'worker', 'postgres', 'redis'])
    assert.equal(configuration.services[name].ports, undefined);
  for (const name of [
    'secrets',
    'app_secrets',
    'postgres_secrets',
    'redis_secrets',
    'postgres',
    'redis',
  ]) {
    assert.equal(configuration.volumes[name].name, `multimodal-canvas-app_${name}`);
  }
  for (const name of ['api', 'worker', 'migrate']) {
    assert.equal(configuration.services[name].read_only, true);
    for (const mount of configuration.services[name].volumes) {
      assert.equal(mount.read_only, true, `${name} 的 ${mount.source} 挂载应为只读`);
    }
  }
  assert.equal(configuration.volumes.local_uploads, undefined);
  assert.equal(configuration.volumes.result_media_cache, undefined);
  const expected = {
    api: 'app_secrets',
    worker: 'app_secrets',
    migrate: 'app_secrets',
    postgres: 'postgres_secrets',
    redis: 'redis_secrets',
  };
  for (const [name, service] of Object.entries(configuration.services)) {
    assert.equal(
      (service.volumes ?? []).some(({ source }) => source === 'secrets'),
      name === 'initialize',
    );
    if (expected[name])
      assert.ok(
        service.volumes.some(
          ({ source, target, read_only }) =>
            source === expected[name] && target === '/run/multimodal' && read_only,
        ),
      );
  }
});

test('默认不挂载本地上传或生成结果缓存卷，媒体读写直接走对象存储', () => {
  const { services, volumes } = compose();
  assert.equal(volumes.local_uploads, undefined);
  assert.equal(volumes.result_media_cache, undefined);
  assert.equal(volumes.worker_archive, undefined);
  assert.equal(volumes.api_upload_spool, undefined);
  const absentSources = new Set(['local_uploads', 'result_media_cache', 'api_upload_spool']);
  const absentTargets = new Set([
    '/var/lib/canvas-uploads',
    '/var/lib/canvas-results',
    '/run/api-upload-spool',
  ]);
  for (const [name, service] of Object.entries(services)) {
    const badMounts = (service.volumes ?? []).filter(
      ({ source, target }) => absentSources.has(source) || absentTargets.has(target),
    );
    assert.equal(badMounts.length, 0, `${name} 不应挂载本地缓存卷`);
    assert.ok(!(service.volumes ?? []).some(({ target }) => target === '/run/video-archive'));
    for (const key of [
      'UPLOAD_LOCAL_FIRST',
      'UPLOAD_LOCAL_ROOT',
      'RESULT_MEDIA_CACHE_ROOT',
      'RESULT_CDN_HOSTS',
      'RESULT_ASSET_ARCHIVE_DIR',
      'API_UPLOAD_SPOOL_DIR',
    ]) {
      assert.equal(service.environment?.[key], undefined, `${name} 不应设置 ${key}`);
    }
  }
});

test('服务器上传暂存卷仅挂载到 API，并保留只读根文件系统和密钥挂载', () => {
  const { services, volumes } = compose({ autoOverride: true, profile: 'server' });
  const source = 'api_upload_spool';
  const target = '/run/api-upload-spool';
  assert.ok(volumes[source]);
  for (const [name, service] of Object.entries(services)) {
    const mounts = (service.volumes ?? []).filter(
      (mount) => mount.source === source || mount.target === target,
    );
    const isApi = name === 'api';
    assert.equal(service.environment?.API_UPLOAD_SPOOL_DIR, isApi ? target : undefined);
    assert.equal(mounts.length, isApi ? 1 : 0);
    if (!isApi) continue;
    const [mount] = mounts;
    assert.equal(mount.type, 'volume');
    assert.equal(mount.source, source);
    assert.equal(mount.target, target);
    assert.ok(!mount.read_only);
    assert.equal(service.read_only, true);
    assert.ok(
      service.volumes.some(
        (volume) =>
          volume.source === 'app_secrets' &&
          volume.target === '/run/multimodal' &&
          volume.read_only === true,
      ),
    );
  }
});

test('自动加载服务器覆盖后，只有 Worker 挂载可写归档卷', () => {
  const internalUrl = 'http://new-api-internal:3000';
  const archivePath = '/run/video-archive';
  const { services, volumes, networks } = compose({
    autoOverride: true,
    values: { NEW_API_INTERNAL_BASE_URL: internalUrl },
  });
  assert.ok(volumes.worker_archive);
  assert.equal(networks['canvas-newapi-link'].external, true);
  for (const [name, service] of Object.entries(services)) {
    const archiveMounts = (service.volumes ?? []).filter(
      ({ source, target }) => source === 'worker_archive' || target === archivePath,
    );
    const isWorker = name === 'worker';
    assert.equal(Object.hasOwn(service.networks, 'canvas-newapi-link'), isWorker);
    assert.equal(service.environment?.RESULT_ASSET_ARCHIVE_DIR, isWorker ? archivePath : undefined);
    assert.equal(archiveMounts.length, isWorker ? 1 : 0);
    if (!isWorker) continue;
    assert.ok(Object.hasOwn(service.networks, 'default'));
    assert.equal(service.environment.NEW_API_INTERNAL_BASE_URL, internalUrl);
    assert.equal(service.read_only, true);
    assert.ok(
      service.volumes.some(
        ({ source, target, read_only }) =>
          source === 'app_secrets' && target === '/run/multimodal' && read_only === true,
      ),
    );
    const [archive] = archiveMounts;
    assert.equal(archive.type, 'volume');
    assert.equal(archive.source, 'worker_archive');
    assert.equal(archive.target, archivePath);
    assert.ok(!archive.read_only);
  }
});

test('归档挂载只供 Worker 使用，并保留内部上游网络、默认网络和独立超分目录', () => {
  const internalUrl = 'http://new-api-internal:3000';
  const { services, networks } = compose({
    overlays: ['compose.override.yaml', 'compose.video-archive.yaml'],
    values: { NEW_API_INTERNAL_BASE_URL: internalUrl },
  });
  assert.equal(networks['canvas-newapi-link'].external, true);
  const target = '/run/video-archive';
  for (const [name, service] of Object.entries(services)) {
    const archive = service.volumes?.find((volume) => volume.target === target);
    const shared = Object.hasOwn(service.networks, 'canvas-newapi-link');
    assert.equal(shared, name === 'worker');
    if (name !== 'worker') {
      assert.equal(archive, undefined);
      assert.equal(service.environment?.RESULT_ASSET_ARCHIVE_DIR, undefined);
      continue;
    }
    assert.ok(Object.hasOwn(service.networks, 'default'));
    assert.equal(service.environment.NEW_API_INTERNAL_BASE_URL, internalUrl);
    assert.equal(service.environment.RESULT_ASSET_ARCHIVE_DIR, target);
    assert.equal(service.environment.VIDEO_UPSCALE_TEMP_DIR, '/run/video-upscale');
    assert.ok(service.tmpfs.some((mount) => mount.startsWith('/run/video-upscale:')));
    assert.equal(service.volumes.filter((volume) => volume.target === target).length, 1);
    assert.equal(archive.type, 'bind');
    assert.equal(archive.source, '/var/lib/canvas-video-archive');
    assert.ok(!archive.read_only);
    assert.ok(!archive.bind?.create_host_path);
  }
});

test('API 和 Worker 镜像以 node 用户运行，并预建各自的私有暂存目录', async () => {
  const dockerfile = await readFile(join(root, 'Dockerfile'), 'utf8');
  assert.ok(!dockerfile.includes('/var/lib/canvas-uploads'));
  assert.ok(!dockerfile.includes('/var/lib/canvas-results'));
  const stages = dockerfile.split(/^FROM /m).map((stage) => stage.split(/\r?\n/));
  for (const [service, directory] of [
    ['api', '/run/api-upload-spool'],
    ['worker', '/run/video-archive'],
  ]) {
    const stage = stages.find(([from]) => from === `base AS ${service}`);
    assert.ok(stage);
    const install = stage.indexOf(`RUN install -d -m 0700 -o node -g node ${directory}`);
    assert.ok(install >= 0);
    assert.ok(stage.indexOf('USER node') > install);
  }
});

test('默认使用本地 PostgreSQL，外部 DATABASE_URL 不改变数据库或迁移依赖', () => {
  for (const values of [{}, { DATABASE_URL: 'postgresql://unused.invalid/synthetic' }]) {
    const { services } = compose({ values });
    assert.equal(services.postgres.environment.POSTGRES_DB, 'canvas');
    assert.equal(services.migrate.depends_on.postgres.condition, 'service_healthy');
    for (const name of ['api', 'worker', 'migrate']) {
      assert.equal(services[name].environment.DATABASE_URL, undefined);
    }
  }
});

test('OSS 副本默认关闭，Compose 只传递主桶读写凭据', () => {
  const { services } = compose();
  for (const name of ['api', 'worker']) {
    const runtime = services[name].environment;
    assert.equal(runtime.OSS_VIDEO_ENABLED, 'false');
    assert.equal(runtime.OSS_CN_ENABLED, 'false');
    for (const key of ['WRITE_KEY', 'WRITE_SECRET']) {
      assert.ok(!runtime[`OSS_VIDEO_${key}`], `${name} 不应含默认 OSS 凭据`);
    }
  }
});

test('启用 OSS 副本后仅 API 收到副本读凭据，Worker 保留独立主桶读凭据', () => {
  const read = {
    OSS_VIDEO_READ_KEY: 'synthetic-read-id',
    OSS_VIDEO_READ_SECRET: 'synthetic-read-secret',
  };
  const write = {
    OSS_VIDEO_WRITE_KEY: 'synthetic-write-id',
    OSS_VIDEO_WRITE_SECRET: 'synthetic-write-secret',
  };
  const shared = {
    OSS_VIDEO_ENABLED: 'true',
    OSS_VIDEO_BUCKET: 'synthetic-video',
    OSS_CN_ENABLED: 'true',
    OSS_CN_BUCKET: 'synthetic-cn',
  };
  const { services } = compose({ profile: 'server', values: { ...shared, ...read, ...write } });
  assert.ok(services.api && services.worker && services.gateway);
  for (const [name, service] of Object.entries(services)) {
    const expected =
      name === 'api'
        ? read
        : name === 'worker'
          ? {
              ...write,
              OSS_VIDEO_READ_KEY: environment.OSS_PRIMARY_READ_KEY,
              OSS_VIDEO_READ_SECRET: environment.OSS_PRIMARY_READ_SECRET,
            }
          : {};
    const runtime = service.environment ?? {};
    if (name === 'api' || name === 'worker') {
      assert.equal(runtime.OSS_VIDEO_ENABLED, shared.OSS_VIDEO_ENABLED);
      assert.equal(runtime.OSS_VIDEO_BUCKET, shared.OSS_VIDEO_BUCKET);
      assert.equal(runtime.OSS_CN_ENABLED, 'true');
      assert.equal(runtime.OSS_CN_BUCKET, 'synthetic-cn');
      assert.equal(runtime.OSS_CN_REGION, 'cn-hangzhou');
      assert.equal(runtime.OSS_CN_PREFIX, 'canvas-cn/');
      assert.equal(runtime.OSS_CN_S3_ENDPOINT, 'https://s3.oss-cn-hangzhou.aliyuncs.com');
    } else {
      assert.equal(runtime.OSS_CN_BUCKET, undefined);
    }
    const serialized = JSON.stringify(service);
    for (const [key, value] of Object.entries({ ...read, ...write })) {
      assert.equal(runtime[key], expected[key], `${name} 的 ${key} 映射错误`);
      if (expected[key] !== value) {
        assert.ok(!serialized.includes(value), `${name} 泄露了 ${key}`);
      }
    }
  }
});

test('可选 HTTPS 网关使用单独证书卷且保持内部 API 不发布', () => {
  const configuration = compose({
    profile: 'server',
    values: {
      MC_DOMAIN: 'canvas.example.com',
      CANVAS_WEB_URL: 'https://canvas.example.com',
      CORS_ORIGIN: 'https://canvas.example.com',
    },
  });
  assert.equal(configuration.services.gateway.environment.MC_DOMAIN, 'canvas.example.com');
  assert.equal(
    configuration.services.api.environment.NEW_API_REDIRECT_URI,
    'https://canvas.example.com/v1/auth/newapi/callback',
  );
  assert.equal(configuration.services.api.environment.CORS_ORIGIN, 'https://canvas.example.com');
  assert.deepEqual(
    configuration.services.gateway.ports.map(({ published }) => published),
    ['80', '443', '443'],
  );
  assert.ok(configuration.services.gateway.volumes.some(({ source }) => source === 'gateway_data'));
});

/** 合成源卷和派生目录；仅精确清理本次临时目录，生产测试不运行 openssl。 */
async function secretFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'multimodal-secret-views-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, 'canonical', 'secrets');
  const views = join(directory, 'views');
  const runtime = Object.fromEntries(
    ['postgres', 'redis', 'jwt', 'encryption', 'webhook'].map((name, index) => [
      name,
      String(index + 1).repeat(64),
    ]),
  );
  const files = {
    'runtime.json': JSON.stringify(runtime),
    'postgres-password': runtime.postgres,
    'redis-password': runtime.redis,
    'ca.key': 'synthetic-ca-key',
    'ca.crt': 'synthetic-ca-certificate',
    'redis.conf': `requirepass ${runtime.redis}\n`,
    'redis/public.crt': 'synthetic-redis-certificate',
    'redis/private.key': 'synthetic-redis-key',
  };
  for (const [name, value] of Object.entries(files)) {
    await mkdir(dirname(join(source, name)), { recursive: true });
    await writeFile(join(source, name), value);
  }
  const owners = new Map();
  return {
    source,
    views,
    files,
    owners,
    options: { setOwner: async (path, uid, gid) => owners.set(path, { uid, gid }) },
  };
}

/** 读取派生视图内的相对文件路径，用于精确白名单验证。 */
async function viewFiles(directory, prefix = '') {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await viewFiles(join(directory, entry.name), path)));
    else files.push(path);
  }
  return files.sort();
}

test('只发布三种服务的最小密钥视图，收紧权限且不改写内容', async (t) => {
  const fixture = await secretFixture(t);
  await restrictSecretTree(fixture.source);
  await createSecretViews(fixture.source, fixture.views, fixture.options);
  assert.deepEqual(Object.keys(SECRET_VIEWS), ['app', 'postgres', 'redis']);
  assert.deepEqual(SECRET_VIEWS.app.files, ['runtime.json', 'ca.crt']);
  for (const [name, view] of Object.entries(SECRET_VIEWS)) {
    const published = join(fixture.views, name, 'secrets');
    assert.deepEqual(await viewFiles(published), [...view.files].sort());
    for (const file of view.files) {
      const path = join(published, file);
      assert.equal(await readFile(path, 'utf8'), fixture.files[file]);
      assert.deepEqual(fixture.owners.get(path), { uid: view.uid, gid: view.gid });
      if (process.platform !== 'win32') assert.equal((await lstat(path)).mode & 0o777, 0o400);
    }
  }
});

test('重复初始化保持稳定密钥，恢复缺失视图和中断的临时副本', async (t) => {
  const fixture = await secretFixture(t);
  await createSecretViews(fixture.source, fixture.views, fixture.options);
  const runtime = join(fixture.views, 'app', 'secrets', 'runtime.json');
  const before = await lstat(runtime);
  const pending = join(fixture.views, 'app', '.pending');
  await writeFile(join(pending, 'ca.crt'), 'interrupted');
  await createSecretViews(fixture.source, fixture.views, fixture.options);
  assert.equal((await lstat(runtime)).mtimeMs, before.mtimeMs);
  assert.deepEqual(await readdir(pending), []);
});

test('冲突视图和未知文件拒绝覆盖，符号链接拒绝跟随', async (t) => {
  const fixture = await secretFixture(t);
  const target = join(fixture.views, 'app', 'secrets');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, 'runtime.json'), 'existing');
  await assert.rejects(
    createSecretViews(fixture.source, fixture.views, fixture.options),
    /differs from canonical/,
  );
  assert.equal(await readFile(join(target, 'runtime.json'), 'utf8'), 'existing');
  const other = await secretFixture(t);
  await mkdir(join(other.views, 'app'), { recursive: true });
  await symlink(other.source, join(other.views, 'app', 'secrets'), 'junction');
  await assert.rejects(
    createSecretViews(other.source, other.views, other.options),
    /not a directory/,
  );
});

test('canonical 损坏或丢失时拒绝生成替代密钥', async (t) => {
  const fixture = await secretFixture(t);
  await createSecretViews(fixture.source, fixture.views, fixture.options);
  await assert.rejects(assertEmptySecretViews(fixture.views), /restore the canonical backup/);
  await chmod(join(fixture.source, 'runtime.json'), 0o600);
  await writeFile(join(fixture.source, 'runtime.json'), '{}');
  await assert.rejects(
    createSecretViews(fixture.source, fixture.views, fixture.options),
    /Invalid secret field/,
  );
});

test('旧 canonical 中已退出使用的字段和文件不影响有效密钥恢复，也不删除历史文件', async (t) => {
  const fixture = await secretFixture(t);
  const runtime = JSON.parse(fixture.files['runtime.json']);
  runtime.s3 = 'a'.repeat(64);
  await writeFile(join(fixture.source, 'runtime.json'), JSON.stringify(runtime));
  await writeFile(join(fixture.source, 'retired-storage-key'), 'legacy');
  await createSecretViews(fixture.source, fixture.views, fixture.options);
  assert.equal(await readFile(join(fixture.source, 'retired-storage-key'), 'utf8'), 'legacy');
  assert.equal(
    JSON.parse(await readFile(join(fixture.views, 'app', 'secrets', 'runtime.json'), 'utf8'))
      .encryption,
    runtime.encryption,
  );
});
