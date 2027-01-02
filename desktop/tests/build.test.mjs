import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const build = fileURLToPath(new URL('../build.mjs', import.meta.url));
function check(args, navigation = '', license = 'https://license.example') {
  return spawnSync(process.execPath, [build, ...args, '--check'], {
    env: {
      ...process.env,
      LOVETV_WEB_ORIGIN: 'https://canvas.example',
      LOVETV_LICENSE_ORIGIN: license,
      LOVETV_NAVIGATION_ORIGINS: navigation,
    },
    encoding: 'utf8',
    windowsHide: true,
  });
}

test('preview ignores release settings unless navigation is explicitly requested', () => {
  const basic = check(['--preview'], 'invalid', 'invalid');
  assert.equal(basic.status, 0);
  assert.match(basic.stdout, /来源 0 个/);
  const preview = ['--preview', '--with-navigation'];
  assert.equal(check(preview).status, 2);
  assert.equal(check(preview, 'http://login.example').status, 2);
  const enabled = check(preview, 'https://login.example,https://checkout.example:9443', 'invalid');
  assert.equal(enabled.status, 0);
  assert.match(enabled.stdout, /来源 2 个/);
});

test('release accepts exact HTTPS origins and keeps the license service separate', () => {
  assert.equal(check(['--release'], 'https://login.example').status, 0);
  assert.equal(check(['--release', '--with-navigation']).status, 2);
  assert.equal(check(['--release'], '', 'https://canvas.example/').status, 2);
  for (const origin of [
    'https://license.example/',
    'https://*.example',
    'http://login.example',
    'https://login.example/path',
    'https://login.example?secret=hidden',
    'https://127.0.0.2',
    'https://test.localhost',
    'https://user@login.example',
  ]) {
    const result = check(['--release'], origin);
    assert.equal(result.status, 2);
    assert.ok(!result.stderr.includes(origin));
  }
});
