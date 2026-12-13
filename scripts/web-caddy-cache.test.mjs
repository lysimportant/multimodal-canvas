import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const caddyfilePath = fileURLToPath(new URL('../docker/Web.Caddyfile', import.meta.url));
const caddyfile = await readFile(caddyfilePath, 'utf8');
const assetMatcher = caddyfile.match(/@viteHashedAsset \{([\s\S]*?)^\t\}/m)?.[1];
assert.ok(assetMatcher, 'expected a dedicated Vite fingerprint matcher');
const fingerprintLine = assetMatcher.match(/^\s*path_regexp viteHashedAsset (.+)$/m)?.[1];
assert.ok(fingerprintLine, 'expected the matcher to constrain URLs to Vite assets');
const viteFingerprintPattern = new RegExp(fingerprintLine);
const htmlExclusionPresent = /^\s*not path_regexp htmlDocument \(\?i\)\\\.html\?\$$/m.test(
  assetMatcher,
);
const fileExistenceRequired = /^\s*file\s*$/m.test(assetMatcher);

function receivesImmutable(path, exists = true) {
  return (
    exists && fileExistenceRequired && !/\.html?$/i.test(path) && viteFingerprintPattern.test(path)
  );
}

test('only existing Vite fingerprinted non-HTML /assets files receive one-year immutable caching', () => {
  const handler = caddyfile.match(
    /handle @viteHashedAsset \{\s*header Cache-Control "public, max-age=31536000, immutable"\s*file_server\s*\}/,
  );
  assert.ok(handler, 'immutable caching must be applied only in the matching static file handler');
  assert.equal((caddyfile.match(/max-age=31536000, immutable/g) ?? []).length, 1);
  assert.ok(htmlExclusionPresent, 'HTML paths must be explicitly excluded in the Caddy matcher');

  for (const path of [
    '/assets/index-Ab3D9_xY.js',
    '/assets/chunks/vendor-C7dE_f09.css',
    '/assets/images/logo-aB3d_8Xy.svg',
    '/assets/fonts/ui-4bPz9Q_a.woff2',
  ]) {
    assert.ok(receivesImmutable(path), `${path} should be cached`);
  }

  for (const path of [
    '/index.html',
    '/assets/index-Ab3D9_xY.html',
    '/assets/index-Ab3D9_xY.HTML',
    '/assets/index-Ab3D9_xY.js.map',
    '/assets/index-Ab3D9.js',
    '/v1/assets/uploads/private-Ab3D9_xY.mp4',
    '/share/private-Ab3D9_xY.mp4',
    '/private/private-Ab3D9_xY.jpg',
  ]) {
    assert.equal(receivesImmutable(path), false, `${path} must not be cached immutably`);
  }
  assert.equal(
    receivesImmutable('/assets/index-Ab3D9_xY.js', false),
    false,
    'missing files must not be cached',
  );
});

test('the Caddy matcher requires file existence and preserves existing delivery semantics', () => {
  assert.ok(
    fileExistenceRequired,
    'the file matcher must prevent immutable headers for missing paths',
  );
  assert.match(caddyfile, /encode zstd gzip/);
  assert.match(
    caddyfile,
    /handle @api \{[\s\S]*?reverse_proxy api:3000 \{\s*flush_interval -1\s*\}/,
  );
  assert.match(caddyfile, /try_files \{path\} \{path\}\/index\.html \/index\.html/);
  assert.match(caddyfile, /header @index Cache-Control no-cache/);
  assert.match(caddyfile, /header @share Cache-Control no-cache/);
  assert.match(caddyfile, /file_server/);
});
