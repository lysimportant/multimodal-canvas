import { createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';

import { digest, openLicenseStore } from './license-store.mjs';

const LOOPBACK = '127.0.0.1';
const LEASE_SECONDS = 300;
const NONCE_LIFETIME_MS = 60_000;
const RATE_WINDOW_MS = 60_000;
const MAX_TRACKED = 10_000;
const MAX_BODY_BYTES = 4_096;
const RATE_LIMITS = { challenge: 120, activate: 25, verify: 120 };
const PUBLIC_ROUTES = new Map([
  ['/v1/challenge', 'challenge'],
  ['/v1/activate', 'activate'],
  ['/v1/verify', 'verify'],
]);
const ADMIN_ASSETS = new Map([
  ['/admin', ['index.html', 'text/html; charset=utf-8']],
  ['/admin/', ['index.html', 'text/html; charset=utf-8']],
  ['/admin/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/admin/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/admin/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const ADMIN_ACTION = /^\/admin\/licenses\/([0-9a-f-]{36})\/(freeze|unfreeze|unbind|extend)$/;

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

class ConfigurationError extends Error {}

function sendJson(response, status, payload, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  response.end(JSON.stringify(payload));
}

async function readJson(request, fields) {
  const type = request.headers['content-type'] ?? '';
  if (type.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'unsupported_media_type');
  }
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES) {
    throw new HttpError(413, 'payload_too_large');
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large');
    chunks.push(chunk);
  }

  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new HttpError(400, 'invalid_request');
  }
  if (
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).length !== fields.length ||
    !fields.every((field) => Object.hasOwn(body, field))
  ) {
    throw new HttpError(400, 'invalid_request');
  }
  return body;
}

function requireMethod(request, method) {
  if (request.method !== method) throw new HttpError(405, 'method_not_allowed');
}

function validInteger(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function readBase64(value, size) {
  if (typeof value !== 'string' || value.length !== 4 * Math.ceil(size / 3)) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === size && bytes.toString('base64') === value ? bytes : null;
}

function verifyDeviceProof(action, body, useNonce, now) {
  const point = readBase64(body.publicKey, 65);
  const signature = readBase64(body.signature, 64);
  if (point?.[0] !== 4 || signature === null) throw new HttpError(400, 'invalid_request');
  if (typeof body.nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.nonce)) {
    throw new HttpError(400, 'invalid_nonce');
  }
  if (!useNonce(body.nonce, now)) throw new HttpError(400, 'invalid_nonce');

  const code =
    action === 'activate' && typeof body.code === 'string'
      ? body.code.replace(/[- ]/g, '').toUpperCase()
      : '';
  if (action === 'activate' && !/^[0-9A-F]{40}$/.test(code)) {
    throw new HttpError(400, 'invalid_request');
  }

  let key;
  try {
    key = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    });
  } catch {
    throw new HttpError(400, 'invalid_request');
  }
  const message = Buffer.from(`canvas-desktop-v1\n${action}\n${body.nonce}\n${code}`, 'utf8');
  if (!verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, signature)) {
    throw new HttpError(403, 'invalid_proof');
  }
  return { deviceDigest: digest(point), codeDigest: action === 'activate' ? digest(code) : null };
}

function getClientAddress(request, trustedProxy) {
  const remoteAddress = request.socket.remoteAddress;
  if (!trustedProxy) return remoteAddress;

  const values = request.headersDistinct['x-canvas-client-ip'];
  if (remoteAddress !== LOOPBACK || values?.length !== 1 || values[0].includes('%')) {
    throw new HttpError(400, 'invalid_client_ip');
  }
  const [address] = values;
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) throw new HttpError(400, 'invalid_client_ip');

  const normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(normalized);
  if (!mapped) return normalized;
  const upper = Number.parseInt(mapped[1], 16);
  const lower = Number.parseInt(mapped[2], 16);
  return `${upper >> 8}.${upper & 255}.${lower >> 8}.${lower & 255}`;
}

function createPublicHandler(store, now, trustedProxy) {
  const nonces = new Map();
  const limits = new Map();
  let sweepAt = 0;

  function sweep(timestamp) {
    if (timestamp < sweepAt) return;
    for (const [nonce, expiresAt] of nonces) {
      if (expiresAt <= timestamp) nonces.delete(nonce);
    }
    for (const [key, entry] of limits) {
      if (entry.expiresAt <= timestamp) limits.delete(key);
    }
    sweepAt = timestamp + 10_000;
  }

  function useNonce(nonce, timestamp) {
    const expiresAt = nonces.get(nonce);
    nonces.delete(nonce);
    return expiresAt > timestamp;
  }

  return async (request, response) => {
    const action = PUBLIC_ROUTES.get(request.url);
    if (!action) throw new HttpError(404, 'not_found');
    requireMethod(request, 'POST');

    const address = getClientAddress(request, trustedProxy);
    const timestamp = now();
    sweep(timestamp);
    const client = `${action}:${address}`;
    let limit = limits.get(client);
    if (!limit || limit.expiresAt <= timestamp) {
      if (!limit && limits.size >= MAX_TRACKED) throw new HttpError(429, 'rate_limited');
      limit = { count: 0, expiresAt: timestamp + RATE_WINDOW_MS };
      limits.set(client, limit);
    }
    if (++limit.count > RATE_LIMITS[action]) throw new HttpError(429, 'rate_limited');

    if (action === 'challenge') {
      await readJson(request, []);
      if (nonces.size >= MAX_TRACKED) throw new HttpError(429, 'rate_limited');
      const nonce = randomBytes(32).toString('base64url');
      nonces.set(nonce, now() + NONCE_LIFETIME_MS);
      sendJson(response, 200, { nonce });
      return;
    }

    const fields = ['publicKey', 'nonce', 'signature'];
    if (action === 'activate') fields.push('code');
    const body = await readJson(request, fields);
    const proofTime = now();
    const { deviceDigest, codeDigest } = verifyDeviceProof(action, body, useNonce, proofTime);
    const result =
      action === 'activate'
        ? store.activate(codeDigest, deviceDigest, proofTime)
        : store.verify(deviceDigest, proofTime);

    if (!result) throw new HttpError(403, 'license_unavailable');
    sendJson(response, 200, {
      valid: true,
      expiresAt: result.expiresAt,
      leaseSeconds: LEASE_SECONDS,
      serverTime: now(),
    });
  };
}

function requireAdminOrigin(request) {
  const port = request.socket.localPort;
  const host = request.headers.host;
  if (
    request.headersDistinct.host?.length !== 1 ||
    (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)
  ) {
    throw new HttpError(403, 'forbidden');
  }
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) {
    throw new HttpError(403, 'forbidden');
  }
}

function createAdminHandler(store, adminKey, now) {
  const adminDigest = Buffer.from(digest(`Bearer ${adminKey}`), 'hex');

  return async (request, response) => {
    requireAdminOrigin(request);
    if (request.url === '/healthz') {
      requireMethod(request, 'GET');
      sendJson(response, 200, { ok: true });
      return;
    }
    const asset = ADMIN_ASSETS.get(request.url);
    if (asset) {
      requireMethod(request, 'GET');
      const [filename, contentType] = asset;
      let contents;
      try {
        contents = await readFile(new URL(`../admin/${filename}`, import.meta.url));
      } catch (error) {
        if (error.code === 'ENOENT') throw new HttpError(404, 'not_found');
        throw error;
      }
      response.writeHead(200, {
        'Content-Type': contentType,
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
      });
      response.end(contents);
      return;
    }

    const path = request.url;
    const action = ADMIN_ACTION.exec(path);
    if (path !== '/admin/licenses' && !action) throw new HttpError(404, 'not_found');

    const authorization = Buffer.from(digest(request.headers.authorization ?? ''), 'hex');
    if (!timingSafeEqual(authorization, adminDigest)) throw new HttpError(401, 'unauthorized');

    if (path === '/admin/licenses') {
      if (request.method === 'GET') {
        sendJson(response, 200, { licenses: store.list(now()) });
        return;
      }
      requireMethod(request, 'POST');
      const { count, days } = await readJson(request, ['count', 'days']);
      if (!validInteger(count, 1, 100) || !validInteger(days, 0, 3650)) {
        throw new HttpError(400, 'invalid_request');
      }
      sendJson(response, 200, { codes: store.create(count, days) });
      return;
    }

    requireMethod(request, 'POST');
    const [, id, operation] = action;
    const { days } = await readJson(request, operation === 'extend' ? ['days'] : []);
    if (operation === 'extend' && !validInteger(days, 1, 3650)) {
      throw new HttpError(400, 'invalid_request');
    }
    const error = store.update(id, operation, days, now());
    if (error) throw new HttpError(error === 'not_found' ? 404 : 409, error);
    sendJson(response, 200, { ok: true });
  };
}

function makeServer(handler) {
  return createServer(
    {
      requestTimeout: 10_000,
      headersTimeout: 5_000,
      keepAliveTimeout: 3_000,
      maxHeaderSize: 8_192,
    },
    (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Referrer-Policy', 'no-referrer');
      void handler(request, response).catch((error) => {
        if (response.destroyed) return;
        if (response.headersSent) {
          response.destroy();
          return;
        }
        if (!(error instanceof HttpError)) {
          console.error('Desktop license service request failed');
          sendJson(response, 500, { error: 'internal_error' });
          return;
        }
        const headers = {};
        if (error.status === 429) headers['Retry-After'] = '60';
        if (error.status === 413 || !request.complete) headers.Connection = 'close';
        sendJson(response, error.status, { error: error.message }, headers);
      });
    },
  );
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      const address = server.address();
      const urlHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
      resolve(`http://${urlHost}:${address.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

export async function startLicenseService({
  databasePath = '.data/desktop-license.sqlite',
  adminKey,
  publicHost = LOOPBACK,
  publicPort = 8787,
  adminPort = 8788,
  trustedProxy = false,
  now = Date.now,
} = {}) {
  if (
    typeof adminKey !== 'string' ||
    !validInteger(adminKey.length, 32, 256) ||
    /[^\x21-\x7E]/.test(adminKey)
  ) {
    throw new ConfigurationError('The admin key must contain 32 to 256 visible ASCII characters');
  }
  if (!validInteger(publicPort, 0, 65535) || !validInteger(adminPort, 0, 65535)) {
    throw new ConfigurationError('Invalid desktop license service port');
  }
  if (typeof trustedProxy !== 'boolean' || (trustedProxy && publicHost !== LOOPBACK)) {
    throw new ConfigurationError(
      'Trusted proxy mode requires 127.0.0.1 as the public listening host',
    );
  }

  const store = openLicenseStore(databasePath);
  const publicServer = makeServer(createPublicHandler(store, now, trustedProxy));
  const adminServer = makeServer(createAdminHandler(store, adminKey, now));
  let closing;
  function close() {
    closing ??= Promise.all([closeServer(adminServer), closeServer(publicServer)]).finally(() => {
      store.close();
    });
    return closing;
  }

  try {
    const adminUrl = await listen(adminServer, LOOPBACK, adminPort);
    const publicUrl = await listen(publicServer, publicHost, publicPort);
    return { publicUrl, adminUrl, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function readAdminKey(environment) {
  const { CANVAS_DESKTOP_ADMIN_KEY: key, CANVAS_DESKTOP_ADMIN_KEY_FILE: path } = environment;
  if (path === undefined) return key;
  if (key !== undefined || !isAbsolute(path)) {
    throw new ConfigurationError(
      'CANVAS_DESKTOP_ADMIN_KEY_FILE requires an absolute path and is exclusive with CANVAS_DESKTOP_ADMIN_KEY',
    );
  }
  try {
    const contents = await readFile(path, 'utf8');
    return contents.replace(/\r?\n$/, '');
  } catch {
    throw new ConfigurationError('Unable to read CANVAS_DESKTOP_ADMIN_KEY_FILE');
  }
}

if (import.meta.main) {
  try {
    const proxyMode = process.env.CANVAS_DESKTOP_TRUST_PROXY ?? '0';
    if (proxyMode !== '0' && proxyMode !== '1') {
      throw new ConfigurationError('CANVAS_DESKTOP_TRUST_PROXY must be 0 or 1');
    }
    const service = await startLicenseService({
      databasePath: process.env.CANVAS_DESKTOP_LICENSE_DB,
      adminKey: await readAdminKey(process.env),
      publicHost: process.env.CANVAS_DESKTOP_LICENSE_HOST,
      publicPort: Number(process.env.CANVAS_DESKTOP_LICENSE_PORT ?? 8787),
      adminPort: Number(process.env.CANVAS_DESKTOP_ADMIN_PORT ?? 8788),
      trustedProxy: proxyMode === '1',
    });
    console.log(`Desktop license service listening on ${service.publicUrl}`);
    console.log(`Desktop license administration listening on ${service.adminUrl}/admin/`);
    process.once('SIGINT', () => void service.close());
    process.once('SIGTERM', () => void service.close());
  } catch (error) {
    const safeSystemErrors = ['EADDRINUSE', 'EACCES', 'ENOTFOUND', 'ERR_SQLITE_ERROR'];
    const reason = error instanceof ConfigurationError ? error.message : error.code;
    const suffix =
      error instanceof ConfigurationError || safeSystemErrors.includes(reason)
        ? ` (${reason})`
        : '';
    console.error(`Desktop license service could not start${suffix}`);
    process.exitCode = 1;
  }
}
