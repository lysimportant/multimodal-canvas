import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { startLicenseService } from './server.mjs';

const exec = promisify(execFile);
const ADMIN_KEY = 'synthetic-proxy-admin-key-for-tests';
const SERVICE_PATH = fileURLToPath(new URL('./server.mjs', import.meta.url));

async function service(t, options = {}) {
  const running = await startLicenseService({
    databasePath: ':memory:',
    adminKey: ADMIN_KEY,
    adminPort: 0,
    publicPort: 0,
    now: () => 1_700_000_000_000,
    ...options,
  });
  t.after(running.close);
  return running;
}

function send(url, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const postHeaders = method === 'POST' ? { 'content-type': 'application/json' } : {};
    const call = request(`${url}${path}`, { method, headers: { ...postHeaders, ...headers } });
    call.on('error', reject);
    call.on('response', (response) => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve({
            status: response.statusCode,
            body: JSON.parse(body),
            headers: response.headers,
          });
        } catch (error) {
          reject(error);
        }
      });
    });
    call.end(method === 'POST' ? '{}' : undefined);
  });
}

function attempt(url, address, headers = {}) {
  return send(url, '/v1/activate', {
    method: 'POST',
    headers: address === undefined ? headers : { ...headers, 'X-Canvas-Client-IP': address },
  });
}

function expectError(response, status, error) {
  assert.equal(response.status, status);
  assert.deepEqual(response.body, { error });
}

test('uses the TCP address by default and ignores user-supplied forwarding headers', async (t) => {
  const running = await service(t);
  expectError(await attempt(running.publicUrl, ['wrong', 'also wrong']), 400, 'invalid_request');
  for (let index = 1; index < 25; index++) {
    const headers = { 'X-Forwarded-For': `192.0.2.${index}` };
    expectError(
      await attempt(running.publicUrl, `192.0.2.${index}`, headers),
      400,
      'invalid_request',
    );
  }
  expectError(await attempt(running.publicUrl, '192.0.2.25'), 429, 'rate_limited');
});

test('isolates trusted proxy quotas and canonicalizes IPv6 and IPv4-mapped aliases', async (t) => {
  const running = await service(t, { trustedProxy: true });
  for (let index = 0; index < 25; index++) {
    expectError(await attempt(running.publicUrl, '2001:0DB8:0:0:0:0:0:1'), 400, 'invalid_request');
    expectError(await attempt(running.publicUrl, '::FFFF:192.0.2.1'), 400, 'invalid_request');
  }
  expectError(await attempt(running.publicUrl, '2001:db8::1'), 429, 'rate_limited');
  expectError(await attempt(running.publicUrl, '192.0.2.1'), 429, 'rate_limited');
  expectError(await attempt(running.publicUrl, '::ffff:c000:201'), 429, 'rate_limited');
  expectError(await attempt(running.publicUrl, '192.0.2.2'), 400, 'invalid_request');
});

test('rejects missing, duplicate and invalid proxy addresses and ignores substitute headers', async (t) => {
  const running = await service(t, { trustedProxy: true });
  const substitute = { Forwarded: 'for=192.0.2.16', 'X-Forwarded-For': '192.0.2.16' };
  expectError(await attempt(running.publicUrl, undefined, substitute), 400, 'invalid_client_ip');
  for (const address of [
    '',
    'localhost',
    '192.0.2.1:1234',
    '192.000.2.1',
    '192.0.2.1, 192.0.2.2',
    ['192.0.2.1', '192.0.2.1'],
    '[2001:db8::1]',
    'fe80::1%eth0',
  ]) {
    expectError(await attempt(running.publicUrl, address), 400, 'invalid_client_ip');
  }
  expectError(await attempt(running.publicUrl, '2001:db8::1'), 400, 'invalid_request');
});

test('requires a fixed loopback bind for proxy mode', async () => {
  for (const publicHost of ['0.0.0.0', 'localhost', '::1']) {
    await assert.rejects(
      startLicenseService({
        databasePath: ':memory:',
        adminKey: ADMIN_KEY,
        publicHost,
        trustedProxy: true,
      }),
      /requires 127\.0\.0\.1/,
    );
  }
  await assert.rejects(
    startLicenseService({ databasePath: ':memory:', adminKey: ADMIN_KEY, trustedProxy: '1' }),
    /requires 127\.0\.0\.1/,
  );
});

test('health is unauthenticated only on the management listener and retains Host and Origin checks', async (t) => {
  const running = await service(t, { trustedProxy: true });
  const response = await send(running.adminUrl, '/healthz');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { ok: true });
  assert.equal(response.headers['cache-control'], 'no-store');
  expectError(await send(running.publicUrl, '/healthz'), 404, 'not_found');
  expectError(
    await send(running.adminUrl, '/healthz', { method: 'POST' }),
    405,
    'method_not_allowed',
  );
  expectError(
    await send(running.adminUrl, '/healthz', { headers: { Host: 'example.invalid' } }),
    403,
    'forbidden',
  );
  expectError(
    await send(running.adminUrl, '/healthz', { headers: { Origin: 'https://example.invalid' } }),
    403,
    'forbidden',
  );
  expectError(await send(running.adminUrl, '/admin/licenses'), 401, 'unauthorized');
});

function cliOptions(extra = {}) {
  return {
    env: {
      SystemRoot: process.env.SystemRoot,
      CANVAS_DESKTOP_LICENSE_DB: ':memory:',
      CANVAS_DESKTOP_LICENSE_PORT: '0',
      CANVAS_DESKTOP_ADMIN_PORT: '0',
      ...extra,
    },
    timeout: 5_000,
    windowsHide: true,
  };
}

async function syntheticKeyFile(t, contents) {
  const root = fileURLToPath(new URL('../../.local-tests/s2/', import.meta.url));
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'config-'));
  const path = join(directory, 'admin-key.txt');
  await writeFile(path, contents, { mode: 0o600, flag: 'wx' });
  t.after(async () => {
    await unlink(path);
    await rmdir(directory);
  });
  return path;
}

async function awaitCli(t, environment) {
  const child = spawn(process.execPath, [SERVICE_PATH], cliOptions(environment));
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  let stdout = '';
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    stdout += chunk.toString('utf8');
    const publicUrl = /service listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/.exec(stdout)?.[1];
    const adminUrl = /administration listening on (http:\/\/127\.0\.0\.1:\d+)\/admin\/\r?\n/.exec(
      stdout,
    )?.[1];
    if (publicUrl && adminUrl) return { publicUrl, adminUrl };
  }
  assert.fail('Desktop license CLI exited without listening on both ports');
}

test(
  'CLI loads an absolute key file with one final line ending and enables proxy mode',
  { timeout: 10_000 },
  async (t) => {
    const path = await syntheticKeyFile(t, `${ADMIN_KEY}\r\n`);
    const running = await awaitCli(t, {
      CANVAS_DESKTOP_ADMIN_KEY_FILE: path,
      CANVAS_DESKTOP_TRUST_PROXY: '1',
    });
    const response = await send(running.adminUrl, '/admin/licenses', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { licenses: [] });
    expectError(await attempt(running.publicUrl), 400, 'invalid_client_ip');
    expectError(await attempt(running.publicUrl, '192.0.2.1'), 400, 'invalid_request');
  },
);

test('CLI preserves direct mode with an explicit 0 and an environment key', async (t) => {
  const running = await awaitCli(t, {
    CANVAS_DESKTOP_ADMIN_KEY: ADMIN_KEY,
    CANVAS_DESKTOP_TRUST_PROXY: '0',
  });
  const response = await send(running.publicUrl, '/v1/challenge', { method: 'POST' });
  assert.equal(response.status, 200);
  assert.match(response.body.nonce, /^[A-Za-z0-9_-]{43}$/);
});

test('CLI rejects invalid proxy and admin key configurations without logging secrets or file paths', async (t) => {
  const path = await syntheticKeyFile(t, `${ADMIN_KEY}\n\n`);
  const cases = [
    [{ CANVAS_DESKTOP_ADMIN_KEY: ADMIN_KEY, CANVAS_DESKTOP_TRUST_PROXY: 'true' }, /must be 0 or 1/],
    [
      {
        CANVAS_DESKTOP_ADMIN_KEY: ADMIN_KEY,
        CANVAS_DESKTOP_TRUST_PROXY: '1',
        CANVAS_DESKTOP_LICENSE_HOST: '0.0.0.0',
      },
      /requires 127\.0\.0\.1/,
    ],
    [{ CANVAS_DESKTOP_ADMIN_KEY: ADMIN_KEY, CANVAS_DESKTOP_ADMIN_KEY_FILE: path }, /is exclusive/],
    [{ CANVAS_DESKTOP_ADMIN_KEY_FILE: 'relative-key.txt' }, /requires an absolute path/],
    [{ CANVAS_DESKTOP_ADMIN_KEY_FILE: `${path}.missing` }, /Unable to read/],
    [{ CANVAS_DESKTOP_ADMIN_KEY_FILE: path }, /32 to 256 visible ASCII/],
  ];
  for (const [environment, message] of cases) {
    const command = exec(process.execPath, [SERVICE_PATH], cliOptions(environment));
    await assert.rejects(command, (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, message);
      assert.equal(error.stderr.includes(ADMIN_KEY), false);
      assert.equal(error.stderr.includes(path), false);
      return true;
    });
  }
});
