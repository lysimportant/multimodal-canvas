import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runSandbox, TASKS } from './sandbox.mjs';

function mockDocker(t, handlers = {}) {
  const calls = [];
  let taskExitCode = 0;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = t.mock.fn(() => true);
    const operation = args[4];
    const call = { command, args, options, operation, child, input: '' };
    calls.push(call);
    child.stdin.on('data', (data) => {
      call.input += data.toString('utf8');
    });
    const close = (code = 0) => {
      if (operation === 'start') taskExitCode = code;
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code);
    };
    queueMicrotask(() => {
      if (handlers[operation]) handlers[operation](call, close);
      else {
        if (operation === 'inspect') {
          child.stdout.write(
            JSON.stringify({ Status: 'exited', Error: '', ExitCode: taskExitCode }),
          );
        }
        close();
      }
    });
    return child;
  });
  return calls;
}

const tinyFiles = [{ path: 'example.test.mjs', content: 'console.log("fixture");' }];

test('uses an immutable allowlist and sends snapshots only to an isolated local Docker process', async (t) => {
  const expected = [
    'node --version',
    'node --test',
    'npm test',
    'npm run build',
    'npm run lint',
    'npm run typecheck',
  ];
  assert.deepEqual(TASKS, expected);
  assert.equal(Object.isFrozen(TASKS), true);
  const files = [
    { path: 'test data $(fixture).mjs', content: 'export const sentinel = "payload only";' },
  ];
  const calls = mockDocker(t, {
    start({ child }, close) {
      child.stdout.write('fixture result\n');
      close(7);
    },
  });
  const result = await runSandbox({ task: 'npm run build', files });
  assert.equal(result.task, 'npm run build');
  assert.equal(result.exitCode, 7);
  assert.equal(result.output, 'fixture result\n');
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
  assert.ok(result.durationMs >= 0);
  assert.deepEqual(
    calls.map((call) => call.operation),
    ['create', 'start', 'inspect', 'rm'],
  );
  const [create, start, inspect, remove] = calls;

  for (const call of calls) {
    assert.equal(call.command, 'docker');
    assert.equal(call.options.shell, false);
    assert.equal(call.args[2], '--host');
    assert.equal(
      call.args[3],
      process.platform === 'win32'
        ? 'npipe:////./pipe/docker_engine'
        : 'unix:///var/run/docker.sock',
    );
    assert.ok(
      Object.keys(call.options.env).every((key) =>
        /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR)$/i.test(key),
      ),
    );
    assert.equal(
      call.args.some((arg) => arg.includes('payload only')),
      false,
    );
    assert.equal(
      call.args.some((arg) => arg.includes('$(fixture)')),
      false,
    );
  }

  assert.ok(create.args.includes('--pull=never'));
  assert.ok(create.args.includes('--read-only'));
  for (const [flag, value] of [
    ['--network', 'none'],
    ['--user', '1000:1000'],
    ['--cap-drop', 'ALL'],
    ['--security-opt', 'no-new-privileges=true'],
    ['--pids-limit', '128'],
    ['--memory', '512m'],
    ['--memory-swap', '512m'],
    ['--log-driver', 'none'],
  ]) {
    assert.equal(create.args[create.args.indexOf(flag) + 1], value);
  }
  const imageIndex = create.args.indexOf('multimodal-canvas-base:node24.12.0-20261209');
  assert.ok(imageIndex > 0);
  assert.ok(create.args.includes('/usr/local/bin/node'));
  assert.ok(
    create.args
      .slice(0, imageIndex)
      .every((arg) => !/^(?:-v|--volume|--mount|-e|--env(?:-file)?)$/.test(arg)),
  );
  assert.equal(create.args[imageIndex + 1], '-e');
  assert.deepEqual(JSON.parse(start.input), { taskIndex: 3, files });
  const name = create.args[create.args.indexOf('--name') + 1];
  assert.match(name, /^canvas-assistant-check-[\da-f-]{36}$/);
  assert.equal(start.args.at(-1), name);
  assert.equal(inspect.args.at(-1), name);
  assert.deepEqual(remove.args.slice(4), ['rm', '--force', name]);
});

test('rejects invalid tasks, out-of-scope paths, aliases, and over-budget snapshots before Docker', async (t) => {
  const calls = mockDocker(t);
  for (const path of [
    '/absolute.js',
    '../outside.js',
    'C:\\user\\file.js',
    'project/.env',
    'project/credentials.json',
    'project/ssl.key',
    'archive/node_modules/x.js',
  ]) {
    await assert.rejects(
      runSandbox({ task: 'node --test', files: [{ path, content: '' }] }),
      /路径/,
    );
  }
  for (const files of [
    [
      { path: 'one.md', content: '' },
      { path: 'ONE.md', content: '' },
    ],
    [
      { path: 'one', content: '' },
      { path: 'one/two.js', content: '' },
    ],
    [
      { path: 'A/one.js', content: '' },
      { path: 'a/two.js', content: '' },
    ],
  ]) {
    await assert.rejects(runSandbox({ task: 'node --test', files }), /重复或冲突/);
  }
  await assert.rejects(runSandbox({ task: 'node --test; other', files: [] }), /不在允许列表/);
  await assert.rejects(
    runSandbox({ task: 'node --test', files: [], timeoutMs: 60_001 }),
    /验证时限/,
  );
  await assert.rejects(
    runSandbox({
      task: 'node --test',
      files: Array.from({ length: 257 }, (_, i) => ({ path: i + '.js', content: '' })),
    }),
    /256 个文件/,
  );
  await assert.rejects(
    runSandbox({ task: 'node --test', files: [{ path: 'one.js', content: '界'.repeat(90_000) }] }),
    /256 KiB/,
  );
  await assert.rejects(
    runSandbox({
      task: 'node --test',
      files: Array.from({ length: 9 }, (_, i) => ({
        path: i + '.js',
        content: 'x'.repeat(256 * 1024),
      })),
    }),
    /2 MiB/,
  );
  await assert.rejects(
    runSandbox({
      task: 'node --test',
      files: [{ path: 'one.md', content: 'password = "fixture-sensitive-string"' }],
    }),
    /疑似凭据/,
  );
  assert.equal(calls.length, 0);
});

test('bounds both output streams in real time and masks credentials in chunked output', async (t) => {
  mockDocker(t, {
    start({ child }, close) {
      child.stdout.write('prefix \x1b[31mAuthorization: Bea');
      child.stdout.write('rer fixture-token-one\x1b[0m\n');
      child.stderr.write(
        'password = "fixture password two"\nhttps://user:fixture-three@example.invalid/\n',
      );
      child.stderr.write('-----BEGIN PRIVATE KEY-----\nfixture-four\n-----END PRIVATE KEY-----\n');
      child.stderr.write('Cookie: first=fixture-five; second=fixture-six\n');
      child.stdout.write('x'.repeat(200_000));
      child.stderr.write('not retained');
      close(0);
    },
  });
  const result = await runSandbox({ task: 'node --test', files: tinyFiles });
  assert.ok(result.output.startsWith('prefix '));
  assert.ok(result.output.length <= 8000);
  assert.equal(result.truncated, true);
  assert.ok(result.output.includes('[REDACTED]'));
  assert.doesNotMatch(
    result.output,
    /fixture-token-one|fixture password two|fixture-three|fixture-four|fixture-five|fixture-six|not retained|\x1b/,
  );
});

test('times out and forcibly removes only the named container', async (t) => {
  const calls = mockDocker(t, { start() {} });
  const result = await runSandbox({ task: 'node --test', files: tinyFiles, timeoutMs: 20 });
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, 124);
  const [create, start, remove] = calls;
  const name = create.args[create.args.indexOf('--name') + 1];
  assert.deepEqual(remove.args.slice(4), ['rm', '--force', name]);
  assert.equal(start.child.kill.mock.callCount(), 1);
});

test('cleans up on cancellation during creation without starting the user task', async (t) => {
  const controller = new AbortController();
  const calls = mockDocker(t, {
    create(_, close) {
      controller.abort();
      queueMicrotask(close);
    },
  });
  await assert.rejects(
    runSandbox({ task: 'node --test', files: tinyFiles, signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.deepEqual(
    calls.map((call) => call.operation),
    ['create', 'rm'],
  );
  assert.match(calls[1].args.at(-1), /^canvas-assistant-check-/);
  const another = mockDocker(t);
  await assert.rejects(
    runSandbox({ task: 'node --version', files: [], signal: AbortSignal.abort() }),
    { name: 'AbortError' },
  );
  assert.equal(another.length, 0);
});

test('removes the running container when a caller cancels and uses distinct names across runs', async (t) => {
  const controller = new AbortController();
  const calls = mockDocker(t, {
    start(call, close) {
      if (JSON.parse(call.input).taskIndex === 1) controller.abort();
      else close();
    },
  });
  const canceled = runSandbox({ task: 'node --test', files: tinyFiles, signal: controller.signal });
  const completed = runSandbox({ task: 'node --version', files: [] });
  await assert.rejects(canceled, { name: 'AbortError' });
  assert.equal((await completed).exitCode, 0);
  const names = calls
    .filter((call) => call.operation === 'create')
    .map((call) => call.args[call.args.indexOf('--name') + 1]);
  assert.equal(new Set(names).size, 2);
  assert.deepEqual(
    calls
      .filter((call) => call.operation === 'rm')
      .map((call) => call.args.at(-1))
      .sort(),
    names.sort(),
  );
});

test('reports cleanup failure without exposing Docker diagnostics', async (t) => {
  mockDocker(t, {
    rm({ child }, close) {
      child.stderr.write('local fixture diagnostic');
      close(1);
    },
  });
  await assert.rejects(runSandbox({ task: 'node --version', files: [] }), {
    message: '无法确认隔离容器已清理，请检查本地 Docker。',
  });
});

test('rejects Docker startup errors instead of returning them as task output', async (t) => {
  const calls = mockDocker(t, {
    start({ child }, close) {
      child.stderr.write('private fixture launch diagnostic');
      close(1);
    },
    inspect({ child }, close) {
      child.stdout.write(
        JSON.stringify({ Status: 'created', Error: 'launch failed', ExitCode: 128 }),
      );
      close();
    },
  });
  await assert.rejects(runSandbox({ task: 'node --test', files: tinyFiles }), {
    message: '本地 Docker 未能完成隔离进程启动。',
  });
  assert.equal(calls.at(-1).operation, 'rm');
});

test('treats a terminated Docker client without a numeric result as an environment error', async (t) => {
  const calls = mockDocker(t, { start: (_, close) => close(null) });
  await assert.rejects(runSandbox({ task: 'node --test', files: tinyFiles }), {
    message: '本地 Docker 未能完成隔离进程启动。',
  });
  assert.deepEqual(
    calls.map((call) => call.operation),
    ['create', 'start', 'rm'],
  );
});
