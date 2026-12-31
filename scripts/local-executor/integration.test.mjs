import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSandbox, TASKS } from './sandbox.mjs';

const dockerTest = process.env.CANVAS_EXECUTOR_E2E === '1' ? test : test.skip;
const packageFile = {
  path: 'package.json',
  content: JSON.stringify({
    scripts: {
      test: 'node --test',
      build: 'node check.js',
      lint: 'node check.js',
      typecheck: 'node check.js',
    },
  }),
};
const check = {
  path: 'check.js',
  content: [
    "const assert = require('node:assert/strict');",
    'assert.equal(process.getuid(), 1000);',
    "assert.deepEqual(Object.keys(require('node:os').networkInterfaces()), ['lo']);",
    'assert.equal(process.env.CANVAS_EXECUTOR_E2E, undefined);',
    "require('node:fs').writeFileSync('out.txt','temporary');",
    "console.log('fixture-ok');",
  ].join('\n'),
};
const files = [packageFile, check, { path: 'test/a.test.js', content: "require('../check.js');" }];

dockerTest('local engine runs every task as a non-root user on a fresh offline copy', async () => {
  for (const task of TASKS) {
    const result = await runSandbox({ task, files });
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.timedOut, false);
    assert.match(result.output, task === 'node --version' ? /^v24\./ : /fixture-ok/);
  }
});

dockerTest('failed test, capped output, timeout and cancellation are distinct', async () => {
  const task = 'node --test';
  const fixture = (content) => [{ path: 'sample.test.js', content }];
  const failed = await runSandbox({
    task,
    files: fixture("console.log('x'.repeat(15000)); process.exit(1)"),
  });
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.truncated, true);
  assert.equal(failed.output.length, 8000);
  const slow = { task, files: fixture('setTimeout(() => {}, 30000)') };
  const timeout = await runSandbox({ ...slow, timeoutMs: 1500 });
  assert.equal(timeout.timedOut, true);
  assert.equal(timeout.exitCode, 124);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1400);
  try {
    await assert.rejects(runSandbox({ ...slow, signal: controller.signal }), {
      name: 'AbortError',
    });
  } finally {
    clearTimeout(timer);
  }
});
