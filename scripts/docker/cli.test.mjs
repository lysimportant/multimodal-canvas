/** 只用 Compose config 解析合成目录，不构建镜像、不访问 Docker 服务。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const mainCompose = new URL('../../compose.yaml', import.meta.url);
const overrideCompose = new URL('../../compose.override.yaml', import.meta.url);
const sharedNetwork = 'canvas-newapi-link';

async function fixture(t, { withOverride = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'canvas-docker-cli-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await copyFile(mainCompose, join(directory, 'compose.yaml'));
  if (withOverride) await copyFile(overrideCompose, join(directory, 'compose.override.yaml'));
  await writeFile(
    join(directory, '.env.compose'),
    [
      'S3_ENDPOINT=https://s3.oss-cn-hongkong.aliyuncs.com',
      'S3_BUCKET=synthetic-canvas',
      'S3_ACCESS_KEY=synthetic-access-key',
      'S3_SECRET_KEY=synthetic-secret-key',
      'OSS_VIDEO_READ_KEY=synthetic-api-read-key',
      'OSS_VIDEO_READ_SECRET=synthetic-api-read-secret',
      'OSS_PRIMARY_READ_KEY=synthetic-worker-read-key',
      'OSS_PRIMARY_READ_SECRET=synthetic-worker-read-secret',
      'NEW_API_ISSUER=https://newapi.example.test',
      'NEW_API_CLIENT_ID=canvas',
      'NEW_API_INSTANCE_ID=main',
      'MC_DOMAIN=canvas.example.test',
      'CANVAS_WEB_URL=https://canvas.example.test',
      ...(withOverride ? ['NEW_API_INTERNAL_BASE_URL=http://new-api-internal:3000'] : []),
      '',
    ].join('\n'),
  );
  return directory;
}

function composeConfig(directory, { server = false } = {}) {
  const args = ['compose', '--env-file', '.env.compose'];
  if (server) args.push('--profile', 'server');
  return JSON.parse(
    execFileSync('docker', [...args, 'config', '--format', 'json'], {
      cwd: directory,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        DOCKER_HOST: 'unix:///synthetic-canvas-test/nonexistent.sock',
        COMPOSE_DISABLE_ENV_FILE: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
}

test('没有覆盖文件时从当前目录加载主文件并保留默认网络', async (t) => {
  const configuration = composeConfig(await fixture(t));
  assert.equal(configuration.name, 'multimodal-canvas-app');
  assert.equal(
    configuration.services.api.environment.CANVAS_WEB_URL,
    'https://canvas.example.test',
  );
  assert.ok(configuration.services.postgres);
  assert.equal(configuration.services.gateway, undefined);
  assert.deepEqual(Object.keys(configuration.networks), ['default']);
  assert.deepEqual(Object.keys(configuration.services.worker.networks), ['default']);
  assert.equal(configuration.services.worker.environment.NEW_API_INTERNAL_BASE_URL, '');
});

test('自动发现覆盖文件并只为 Worker 追加 New API 共享网络', async (t) => {
  const configuration = composeConfig(await fixture(t, { withOverride: true }));
  assert.equal(configuration.networks[sharedNetwork].external, true);
  assert.equal(
    configuration.services.worker.environment.NEW_API_INTERNAL_BASE_URL,
    'http://new-api-internal:3000',
  );
  for (const [name, service] of Object.entries(configuration.services)) {
    assert.deepEqual(
      Object.keys(service.networks).sort(),
      name === 'worker' ? [sharedNetwork, 'default'] : ['default'],
    );
  }
});

test('启用 server profile 时覆盖文件仍自动加载，网关只使用默认网络', async (t) => {
  const configuration = composeConfig(await fixture(t, { withOverride: true }), { server: true });
  assert.equal(configuration.services.gateway.environment.MC_DOMAIN, 'canvas.example.test');
  assert.deepEqual(Object.keys(configuration.services.gateway.networks), ['default']);
  assert.deepEqual(Object.keys(configuration.services.worker.networks).sort(), [
    sharedNetwork,
    'default',
  ]);
});
