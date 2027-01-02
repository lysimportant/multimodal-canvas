// Exercise the real deployment routes without installing a CA or using the host Caddy service.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function ephemeralPort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export async function startProxy(work, upstream) {
  const port = await ephemeralPort();
  const config = await readFile(new URL('../deploy/Caddyfile.example', import.meta.url), 'utf8');
  const local = config
    .replace('auto_https disable_redirects', 'auto_https off\n\tadmin off\n\tpersist_config off')
    .replace(
      'license.example.com {',
      `https://localhost:${port} {\n\tbind 127.0.0.1\n\ttls fixture.pem fixture.key`,
    )
    .replace('127.0.0.1:8787', new URL(upstream).host);
  assert.ok(
    local.includes('bind 127.0.0.1') &&
      local.includes('admin off') &&
      !local.includes('license.example.com'),
  );
  const env = { ...process.env, APPDATA: work, XDG_DATA_HOME: work, XDG_CONFIG_HOME: work };
  const options = { windowsHide: true, cwd: work, env, stdio: 'pipe' };
  const caddy = env.LOVETV_CADDY || 'caddy';
  const openssl = env.LOVETV_OPENSSL || 'openssl';
  const pem = join(work, 'fixture.pem');
  const key = join(work, 'fixture.key');
  let child;
  let closed;
  async function close() {
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
    if (closed) await closed;
    await unlink(key).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
  try {
    await writeFile(join(work, 'Caddyfile'), local, { flag: 'wx' });
    execFileSync(
      openssl,
      [
        'req',
        '-newkey',
        'rsa:2048',
        '-noenc',
        '-x509',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
        '-keyout',
        'fixture.key',
        '-out',
        'fixture.pem',
      ],
      options,
    );
    const ca = await readFile(pem);
    execFileSync(caddy, ['validate', '--config', 'Caddyfile'], options);
    child = spawn(caddy, ['run', '--config', 'Caddyfile'], { ...options, stdio: 'ignore' });
    closed = once(child, 'close');
    const probe = (path, method = 'GET') =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            servername: 'localhost',
            port,
            path,
            method,
            ca,
            timeout: 2000,
            headers: {
              Host: 'localhost:' + port,
              'content-type': 'application/json',
              'X-Canvas-Client-IP': 'overwritten',
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        );
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('proxy timeout')));
        req.end(method === 'POST' ? '{}' : undefined);
      });
    // Wait for this isolated child to bind before making any assertions.
    const until = Date.now() + 5000;
    while (true) {
      try {
        assert.equal(await probe('/v1/challenge', 'POST'), 200);
        break;
      } catch (error) {
        if (error.code !== 'ECONNREFUSED' || child.exitCode !== null || Date.now() >= until)
          throw error;
        await delay(100);
      }
    }
    for (const path of ['/admin/', '/admin/licenses', '/healthz', '/v1/challenge']) {
      assert.equal(await probe(path), 404, path);
    }
    assert.equal(await probe('/v1/challenge?unexpected=1', 'POST'), 404);
    console.log('PASS Caddy HTTPS 路由、代理头覆盖与管理隔离');
    return { url: 'https://localhost:' + port, pem, close };
  } catch (error) {
    await close();
    throw error;
  }
}
