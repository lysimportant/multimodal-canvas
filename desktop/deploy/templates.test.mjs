import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

async function configuration(name) {
  const text = await readFile(new URL(name, import.meta.url), 'utf8');
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

test('systemd runs as a dynamic user and isolates state and the admin credential', async () => {
  const unit = await configuration('lovetv-license.service');
  assert.ok(unit.includes('[Service]'));
  const settings = (name) =>
    unit.filter((line) => line.startsWith(name + '=')).map((line) => line.slice(name.length + 1));
  for (const [name, value] of Object.entries({
    DynamicUser: 'yes',
    WorkingDirectory: '/opt/lovetv-license',
    ExecStart: '/usr/local/bin/node /opt/lovetv-license/service/server.mjs',
    StateDirectory: 'lovetv-license',
    StateDirectoryMode: '0700',
    UMask: '0077',
    LoadCredential: 'canvas-desktop-admin-key:/etc/lovetv-license/admin.key',
    UnsetEnvironment: 'CANVAS_DESKTOP_ADMIN_KEY',
    NoNewPrivileges: 'yes',
    ProtectSystem: 'strict',
    CapabilityBoundingSet: '',
  })) {
    assert.deepEqual(settings(name), [value], name);
  }
  assert.ok(!settings('User').includes('root'));
  assert.deepEqual(
    settings('Environment').sort(),
    [
      'CANVAS_DESKTOP_ADMIN_KEY_FILE=%d/canvas-desktop-admin-key',
      'CANVAS_DESKTOP_ADMIN_PORT=8788',
      'CANVAS_DESKTOP_LICENSE_DB=%S/lovetv-license/license.sqlite',
      'CANVAS_DESKTOP_LICENSE_HOST=127.0.0.1',
      'CANVAS_DESKTOP_LICENSE_PORT=8787',
      'CANVAS_DESKTOP_TRUST_PROXY=1',
    ].sort(),
  );
});

test('Caddy allows only exact customer POST routes and replaces the client IP header', async () => {
  const caddy = await configuration('Caddyfile.example');
  const paths = ['/v1/challenge', '/v1/activate', '/v1/verify'];
  const exactUri =
    'expression `{http.request.orig_uri} in [' +
    paths.map((path) => "'" + path + "'").join(', ') +
    ']`';

  assert.deepEqual(caddy, [
    '{',
    'auto_https disable_redirects',
    'servers {',
    'protocols h1 h2',
    '}',
    '}',
    'license.example.com {',
    '@license_api {',
    'method POST',
    'path ' + paths.join(' '),
    exactUri,
    '}',
    'handle @license_api {',
    'reverse_proxy 127.0.0.1:8787 {',
    'header_up X-Canvas-Client-IP {http.request.remote.host}',
    '}',
    '}',
    'handle {',
    'respond 404',
    '}',
    '}',
  ]);
});

test('deployment guide matches the template paths and local health endpoint', async () => {
  const text = await readFile(new URL('README.md', import.meta.url), 'utf8');
  for (const reference of [
    '/usr/local/bin/node',
    '/opt/lovetv-license/',
    '/etc/lovetv-license/admin.key',
    '/var/lib/lovetv-license/license.sqlite',
    'https://license.example.com',
    '127.0.0.1:8787',
    'http://127.0.0.1:8788/healthz',
    'X-Canvas-Client-IP',
    'CANVAS_DESKTOP_ADMIN_KEY_FILE',
  ]) {
    assert.ok(text.includes(reference), `README missing: ${reference}`);
  }
  assert.doesNotMatch(text, /CANVAS_DESKTOP_ADMIN_KEY\s*=/);
  assert.doesNotMatch(text, /Bearer\s+[A-Za-z0-9]{32,}/);
});
