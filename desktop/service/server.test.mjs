import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { startLicenseService } from './server.mjs';

const ADMIN_KEY = 'synthetic-admin-key-for-license-test';
const DAY_MS = 86_400_000;
const START_TIME = 1_700_000_000_000;
const authorized = { authorization: `Bearer ${ADMIN_KEY}` };

function newDevice() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x, 'base64url'),
    Buffer.from(y, 'base64url'),
  ]);
  return { privateKey, publicKey: point.toString('base64') };
}

function proof(action, device, nonce, code) {
  const normalized = code?.replace(/[- ]/g, '').toUpperCase() ?? '';
  const message = Buffer.from(`canvas-desktop-v1\n${action}\n${nonce}\n${normalized}`);
  const signature = sign('sha256', message, {
    key: device.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  const body = { publicKey: device.publicKey, nonce, signature: signature.toString('base64') };
  return action === 'activate' ? { ...body, code } : body;
}

async function request(url, path, body, headers = {}) {
  const response = await fetch(`${url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}

async function challenge(url) {
  const response = await request(url, '/v1/challenge', {});
  assert.equal(response.status, 200);
  assert.match(response.body.nonce, /^[A-Za-z0-9_-]{43}$/);
  return response.body.nonce;
}

async function prove(url, action, device, code) {
  const nonce = await challenge(url);
  return request(url, `/v1/${action}`, proof(action, device, nonce, code));
}

async function createCodes(url, count, days) {
  const response = await request(url, '/admin/licenses', { count, days }, authorized);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.body.codes.length, count);
  return response.body.codes;
}

async function listLicenses(url) {
  const response = await request(url, '/admin/licenses', undefined, authorized);
  assert.equal(response.status, 200);
  return response.body.licenses;
}

async function updateLicense(url, { id }, action, body = {}) {
  return request(url, `/admin/licenses/${id}/${action}`, body, authorized);
}

async function rejected(response, status, error) {
  const actual = await response;
  assert.equal(actual.status, status);
  assert.deepEqual(actual.body, { error });
  assert.equal(actual.headers.get('cache-control'), 'no-store');
}

async function temporaryService(t) {
  const base = fileURLToPath(new URL('../../.local-tests/s1/', import.meta.url));
  await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'license-'));
  const databasePath = join(directory, 'licenses.sqlite');
  let clock = START_TIME;
  let service;

  const fixture = {
    databasePath,
    async start() {
      service = await startLicenseService({
        databasePath,
        adminKey: ADMIN_KEY,
        publicPort: 0,
        adminPort: 0,
        now: () => clock,
      });
      return service;
    },
    setTime(value) {
      clock = value;
    },
  };

  t.after(async () => {
    await service?.close();
    await unlink(databasePath);
    await rmdir(directory);
  });
  return fixture;
}

test('activates, verifies, and persists only license and device digests', async (t) => {
  const fixture = await temporaryService(t);
  const { adminUrl, publicUrl, close } = await fixture.start();
  const [code] = await createCodes(adminUrl, 1, 7);
  assert.match(code, /^(?:[0-9A-F]{5}-){7}[0-9A-F]{5}$/);
  const [unused] = await listLicenses(adminUrl);
  assert.deepEqual(unused, {
    id: unused.id,
    suffix: code.slice(-4),
    status: 'unused',
    device: null,
    boundAt: null,
    expiresAt: null,
    days: 7,
  });

  const device = newDevice();
  const activation = await prove(
    publicUrl,
    'activate',
    device,
    code.replaceAll('-', ' ').toLowerCase(),
  );
  assert.equal(activation.status, 200);
  assert.deepEqual(activation.body, {
    valid: true,
    expiresAt: START_TIME + 7 * DAY_MS,
    leaseSeconds: 300,
    serverTime: START_TIME,
  });
  const [active] = await listLicenses(adminUrl);
  assert.equal(active.status, 'active');
  assert.equal(active.boundAt, START_TIME);
  assert.match(active.device, /^[0-9a-f]{12}$/);
  assert.equal((await prove(publicUrl, 'activate', device, code)).body.expiresAt, active.expiresAt);
  const staleNonce = await challenge(publicUrl);
  await close();

  const database = new DatabaseSync(fixture.databasePath, { readOnly: true });
  try {
    const row = database.prepare('SELECT code_digest, device_digest FROM licenses').get();
    const codeDigest = createHash('sha256').update(code.replaceAll('-', '')).digest('hex');
    const deviceDigest = createHash('sha256')
      .update(Buffer.from(device.publicKey, 'base64'))
      .digest('hex');
    assert.equal(row.code_digest, codeDigest);
    assert.equal(row.device_digest, deviceDigest);
  } finally {
    database.close();
  }

  const restarted = await fixture.start();
  await rejected(
    request(restarted.publicUrl, '/v1/verify', proof('verify', device, staleNonce)),
    400,
    'invalid_nonce',
  );
  const verified = await prove(restarted.publicUrl, 'verify', device);
  assert.equal(verified.status, 200);
  assert.deepEqual(verified.body, activation.body);
});

test('rejects replay, expired challenges, proof tampering, and missing licenses', async (t) => {
  const fixture = await temporaryService(t);
  const { adminUrl, publicUrl } = await fixture.start();
  const [code] = await createCodes(adminUrl, 1, 0);
  const device = newDevice();
  const unlicensed = newDevice();
  const nonce = await challenge(publicUrl);
  const activation = proof('activate', device, nonce, code);
  const result = await request(publicUrl, '/v1/activate', activation);
  assert.equal(result.status, 200);
  assert.equal(result.body.expiresAt, null);
  await rejected(request(publicUrl, '/v1/activate', activation), 400, 'invalid_nonce');

  const tamperedNonce = await challenge(publicUrl);
  const tampered = proof('verify', unlicensed, tamperedNonce);
  tampered.publicKey = device.publicKey;
  await rejected(request(publicUrl, '/v1/verify', tampered), 403, 'invalid_proof');
  await rejected(
    request(publicUrl, '/v1/verify', proof('verify', device, tamperedNonce)),
    400,
    'invalid_nonce',
  );

  const expired = await challenge(publicUrl);
  fixture.setTime(START_TIME + 60_000);
  await rejected(
    request(publicUrl, '/v1/verify', proof('verify', device, expired)),
    400,
    'invalid_nonce',
  );
  await rejected(prove(publicUrl, 'verify', unlicensed), 403, 'license_unavailable');
  await rejected(
    prove(publicUrl, 'activate', unlicensed, 'A'.repeat(40)),
    403,
    'license_unavailable',
  );
});

test('binds one device to one license even when requests race', async (t) => {
  const fixture = await temporaryService(t);
  const { adminUrl, publicUrl } = await fixture.start();
  const [code, anotherCode] = await createCodes(adminUrl, 2, 0);
  const devices = [newDevice(), newDevice()];
  const results = await Promise.all(
    devices.map((device) => prove(publicUrl, 'activate', device, code)),
  );
  const winner = results.findIndex((result) => result.status === 200);
  assert.ok(winner !== -1);
  await rejected(results[1 - winner], 403, 'license_unavailable');
  await rejected(
    prove(publicUrl, 'activate', devices[winner], anotherCode),
    403,
    'license_unavailable',
  );
  const states = (await listLicenses(adminUrl)).map(({ status }) => status).sort();
  assert.deepEqual(states, ['active', 'unused']);
});

test('preserves expiration through freeze and unbind, and extends from current time after expiration', async (t) => {
  const fixture = await temporaryService(t);
  const { adminUrl, publicUrl } = await fixture.start();
  const [code] = await createCodes(adminUrl, 1, 1);
  const [license] = await listLicenses(adminUrl);
  assert.equal((await updateLicense(adminUrl, license, 'extend', { days: 1 })).status, 200);
  assert.equal((await listLicenses(adminUrl))[0].expiresAt, null);

  const firstDevice = newDevice();
  assert.equal(
    (await prove(publicUrl, 'activate', firstDevice, code)).body.expiresAt,
    START_TIME + 2 * DAY_MS,
  );
  const expiredAt = START_TIME + 3 * DAY_MS;
  fixture.setTime(expiredAt);
  await rejected(prove(publicUrl, 'verify', firstDevice), 403, 'license_unavailable');
  assert.equal((await listLicenses(adminUrl))[0].status, 'expired');

  assert.equal((await updateLicense(adminUrl, license, 'freeze')).status, 200);
  assert.equal((await updateLicense(adminUrl, license, 'unbind')).status, 200);
  const [frozen] = await listLicenses(adminUrl);
  assert.equal(frozen.status, 'frozen');
  assert.equal(frozen.device, null);
  assert.equal(frozen.boundAt, null);
  assert.equal(frozen.expiresAt, START_TIME + 2 * DAY_MS);
  assert.equal((await updateLicense(adminUrl, license, 'extend', { days: 2 })).status, 200);
  assert.equal((await listLicenses(adminUrl))[0].status, 'frozen');

  const secondDevice = newDevice();
  await rejected(prove(publicUrl, 'activate', secondDevice, code), 403, 'license_unavailable');
  assert.equal((await updateLicense(adminUrl, license, 'unfreeze')).status, 200);
  assert.equal((await listLicenses(adminUrl))[0].status, 'unused');
  await rejected(prove(publicUrl, 'verify', firstDevice), 403, 'license_unavailable');
  const rebound = await prove(publicUrl, 'activate', secondDevice, code);
  assert.equal(rebound.status, 200);
  assert.equal(rebound.body.expiresAt, expiredAt + 2 * DAY_MS);
  assert.equal((await listLicenses(adminUrl))[0].days, 4);
});

test('protects management interfaces and serves same-origin resources with CSP', async (t) => {
  const fixture = await temporaryService(t);
  const { adminUrl, publicUrl } = await fixture.start();
  await rejected(request(adminUrl, '/admin/licenses'), 401, 'unauthorized');
  await rejected(
    request(adminUrl, '/admin/licenses', undefined, {
      ...authorized,
      origin: 'http://localhost.example.invalid:8788',
    }),
    403,
    'forbidden',
  );
  const invalidHost = await new Promise((resolve, reject) => {
    const req = httpRequest(
      `${adminUrl}/admin/licenses`,
      {
        headers: { ...authorized, host: 'localhost.example.invalid:8788' },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(invalidHost, 403);
  assert.equal(
    (await request(adminUrl, '/admin/licenses', undefined, { ...authorized, origin: adminUrl }))
      .status,
    200,
  );
  await rejected(request(publicUrl, '/admin/licenses', undefined, authorized), 404, 'not_found');
  await rejected(request(adminUrl, '/v1/challenge', {}), 404, 'not_found');
  await rejected(
    request(adminUrl, '/admin/licenses', { count: 101, days: 0 }, authorized),
    400,
    'invalid_request',
  );

  const [page, stylesheet, script] = await Promise.all(
    ['/admin/', '/admin/style.css', '/admin/app.js'].map((path) => fetch(`${adminUrl}${path}`)),
  );
  assert.equal(page.status, 200);
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /style-src 'self'/);
  assert.match(csp, /connect-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.match(html, /src="\/admin\/app\.js"/);
  assert.match(html, /href="\/admin\/style\.css"/);
  assert.equal(stylesheet.status, 200);
  assert.match(stylesheet.headers.get('content-type'), /^text\/css/);
  assert.match(await stylesheet.text(), /\.status-dot\b/);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /^text\/javascript/);
  assert.match(await script.text(), /\/admin\/licenses/);
});

test('limits activation attempts and rejects overlarge requests', async (t) => {
  const fixture = await temporaryService(t);
  const { publicUrl } = await fixture.start();
  await rejected(
    request(publicUrl, '/v1/challenge', { extra: 'x'.repeat(5_000) }),
    413,
    'payload_too_large',
  );
  const device = newDevice();
  for (let attempt = 0; attempt < 25; attempt++) {
    await rejected(
      prove(publicUrl, 'activate', device, 'A'.repeat(40)),
      403,
      'license_unavailable',
    );
  }
  const denied = await prove(publicUrl, 'activate', device, 'A'.repeat(40));
  await rejected(denied, 429, 'rate_limited');
  assert.equal(denied.headers.get('retry-after'), '60');
  fixture.setTime(START_TIME + 60_000);
  await rejected(prove(publicUrl, 'activate', device, 'A'.repeat(40)), 403, 'license_unavailable');
});
