import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startExecutor, stopExecutor } from './server.mjs';

const ORIGIN = 'http://localhost:8081';
const RESULT = {
  task: 'node --test',
  exitCode: 0,
  output: 'synthetic test passed',
  timedOut: false,
  truncated: false,
  durationMs: 3,
};

async function fixture(t, options = {}) {
  const ipcDirectory = await mkdtemp(join(tmpdir(), 'canvas-exec-'));
  const executor = await startExecutor({
    runSandbox: async () => RESULT,
    port: 0,
    ipcDirectory,
    ...options,
  });
  t.after(async () => {
    await executor.close();
    await rm(ipcDirectory, { recursive: true });
  });
  const url = 'http://127.0.0.1:' + executor.server.address().port;
  function call(path, { body, headers = {}, method = 'POST', chunks } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        url + path,
        { method, headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...headers } },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.once('error', reject);
          res.once('end', () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              json: text ? JSON.parse(text) : null,
            }),
          );
        },
      );
      req.once('error', reject);
      for (const chunk of chunks ?? []) req.write(chunk);
      req.end(
        typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body),
      );
    });
  }
  return { ...executor, url, call, ipcDirectory };
}

async function connect(call, scope = randomUUID()) {
  const response = await call('/connect', { body: { scope } });
  assert.equal(response.status, 200);
  const { token, expiresAt } = response.json;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Number.isSafeInteger(expiresAt), true);
  return { scope, token, expiresAt, headers: { Authorization: 'Bearer ' + token } };
}

function command(scope, values = {}) {
  return { id: randomUUID(), scope, task: 'node --test', files: [], ...values };
}

function waitingRunner() {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  return {
    started: started.promise,
    aborted: aborted.promise,
    runSandbox: ({ signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted.resolve();
            reject(signal.reason);
          },
          { once: true },
        );
        started.resolve();
      }),
  };
}

test('accepts a valid loopback request and passes the original result through', async (t) => {
  let at = 1000;
  const calls = [];
  const { call } = await fixture(t, {
    now: () => at,
    sessionTtlMs: 500,
    runSandbox: async (input) => {
      calls.push(input);
      return RESULT;
    },
  });
  const { scope, headers, expiresAt } = await connect(call);
  assert.equal(expiresAt, 1500);
  const body = command(scope, { files: [{ path: 'sample.test.mjs', content: 'export {};' }] });
  const response = await call('/run', { headers, body });
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], ORIGIN);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.json, RESULT);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].task, body.task);
  assert.deepEqual(calls[0].files, body.files);
  assert.equal(calls[0].signal.aborted, false);
  assert.equal((await call('/run', { headers, body })).status, 409);

  at = 1500;
  assert.equal((await call('/run', { headers, body: command(scope) })).status, 401);
  assert.equal(calls.length, 1);
});

test('rejects wrong Host and Origin, cross-scope credentials and invalid preflight', async (t) => {
  let calls = 0;
  const { call } = await fixture(t, {
    runSandbox: async () => {
      calls += 1;
      return RESULT;
    },
  });
  const scope = randomUUID();
  for (const headers of [
    { Host: 'localhost:17862' },
    { Origin: 'http://localhost:8082' },
    { Origin: 'null' },
  ]) {
    const response = await call('/connect', { headers, body: { scope } });
    assert.equal(response.status, 403);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
  }

  const preflight = await call('/run', {
    method: 'OPTIONS',
    headers: {
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type, authorization',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], ORIGIN);
  assert.equal(preflight.headers['access-control-allow-methods'], 'POST');
  assert.equal(preflight.headers['access-control-allow-headers'], 'Authorization, Content-Type');
  assert.equal(preflight.headers['access-control-allow-private-network'], undefined);
  assert.match(preflight.headers.vary, /Origin/);
  const privateHeaders = {
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Private-Network': 'true',
  };
  assert.equal(
    (await call('/run', { method: 'OPTIONS', headers: privateHeaders })).headers[
      'access-control-allow-private-network'
    ],
    'true',
  );
  assert.equal(
    (
      await call('/run', {
        method: 'OPTIONS',
        headers: { ...privateHeaders, Origin: 'http://localhost:8082' },
      })
    ).headers['access-control-allow-private-network'],
    undefined,
  );
  for (const headers of [
    { 'Access-Control-Request-Method': 'GET' },
    { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-extra' },
  ]) {
    assert.equal((await call('/run', { method: 'OPTIONS', headers })).status, 403);
  }

  const session = await connect(call, scope);
  const other = await connect(call);
  assert.equal((await call('/run', { headers: other.headers, body: command(scope) })).status, 401);
  assert.equal(
    (await call('/disconnect', { headers: other.headers, body: { scope } })).status,
    401,
  );
  assert.equal((await call('/run', { body: command(scope) })).status, 401);
  assert.equal(
    (await call('/run?extra=1', { headers: session.headers, body: command(scope) })).status,
    404,
  );
  assert.equal((await call('/run', { method: 'GET', headers: session.headers })).status, 405);
  assert.equal(calls, 0);
});

test('bounds JSON and file sizes and redacts runner errors', async (t) => {
  let calls = 0;
  const { call } = await fixture(t, {
    runSandbox: async () => {
      calls += 1;
      throw new Error('synthetic runner detail');
    },
  });
  assert.equal((await call('/connect', { body: '[' })).status, 400);
  assert.equal((await call('/connect', { body: { scope: 'invalid' } })).status, 400);
  assert.equal(
    (
      await call('/connect', {
        headers: { 'Content-Type': 'text/plain' },
        body: { scope: randomUUID() },
      })
    ).status,
    415,
  );
  for (const options of [
    { body: 'x'.repeat(1025), headers: { 'Content-Length': 1025 } },
    { chunks: ['x'.repeat(600), 'x'.repeat(500)] },
  ]) {
    assert.equal((await call('/connect', options)).status, 413);
  }
  const { scope, headers } = await connect(call);
  for (const body of [
    command(scope, { id: 'invalid' }),
    command(scope, { task: 'npm install' }),
    command(scope, { files: [{ path: 'notes.txt', content: 1 }] }),
    command(scope, { extra: true }),
  ]) {
    assert.equal((await call('/run', { headers, body })).status, 400);
  }
  const tooLarge = command(scope, { files: [{ path: 'notes.txt', content: '字'.repeat(90_000) }] });
  assert.equal((await call('/run', { headers, body: tooLarge })).status, 413);
  assert.equal(calls, 0);
  const failure = await call('/run', { headers, body: command(scope) });
  assert.equal(failure.status, 500);
  assert.deepEqual(failure.json, { error: '本机执行失败，请检查 Docker、验证镜像和目录快照。' });
  assert.equal(calls, 1);
});

test('limits concurrent tasks and cancels the authorized scope on disconnect', async (t) => {
  const { started, aborted, runSandbox } = waitingRunner();
  const { call } = await fixture(t, { runSandbox });
  const { scope, headers } = await connect(call);
  const other = await connect(call);
  const body = command(scope);
  const running = call('/run', { headers, body });
  await started;
  assert.equal((await call('/run', { headers, body })).status, 409);
  assert.equal(
    (await call('/run', { headers: other.headers, body: command(other.scope) })).status,
    429,
  );
  assert.equal(
    (await call('/disconnect', { headers: other.headers, body: { scope } })).status,
    401,
  );
  assert.deepEqual((await call('/disconnect', { headers, body: { scope } })).json, { ok: true });
  await aborted;
  assert.equal((await running).status, 409);
  assert.equal((await call('/run', { headers, body: command(scope) })).status, 401);
});

test('aborts a running task when the HTTP client disconnects', async (t) => {
  const { started, aborted, runSandbox } = waitingRunner();
  const { call, url } = await fixture(t, { runSandbox });
  const { scope, headers } = await connect(call);
  const controller = new AbortController();
  const pending = fetch(url + '/run', {
    method: 'POST',
    headers: { ...headers, Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify(command(scope)),
    signal: controller.signal,
  });
  await started;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await aborted;
});

test('actively cancels a task when its session expires', { timeout: 5000 }, async (t) => {
  const { started, aborted, runSandbox } = waitingRunner();
  const { call } = await fixture(t, {
    now: () => 1000,
    sessionTtlMs: 50,
    runSandbox,
  });
  const { scope, headers } = await connect(call);
  const running = call('/run', { headers, body: command(scope) });
  await started;
  await aborted;
  assert.equal((await running).status, 409);
  assert.equal((await call('/run', { headers, body: command(scope) })).status, 401);
});

test('private IPC stops only the selected instance and cancels its active task', async (t) => {
  const { started, aborted, runSandbox } = waitingRunner();
  const first = await fixture(t, { runSandbox });
  const second = await fixture(t);
  const { nonce } = JSON.parse(await readFile(join(first.ipcDirectory, 'control.json'), 'utf8'));
  const path =
    process.platform === 'win32'
      ? '\\\\.\\pipe\\canvas-executor-' + nonce
      : join(first.ipcDirectory, nonce.slice(0, 12) + '.sock');
  const denied = await new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.setEncoding('utf8');
    socket.once('error', reject);
    socket.once('connect', () => socket.write('x'.repeat(43) + '\n'));
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk;
    });
    socket.once('end', () => resolve(data));
  });
  assert.equal(denied, 'denied\n');
  assert.equal(first.server.listening, true);
  const { scope, headers } = await connect(first.call);
  const pending = first.call('/run', { headers, body: command(scope) });
  const finished = pending.catch((error) => error);
  await started;
  assert.equal(await stopExecutor(first.ipcDirectory), true);
  await aborted;
  await finished;
  assert.equal(first.server.listening, false);
  assert.equal(await stopExecutor(first.ipcDirectory), false);
  assert.equal(second.server.listening, true);
  await connect(second.call);
});
