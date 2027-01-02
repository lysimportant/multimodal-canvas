import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDownloadFixture } from './download-fixture.mjs';

const testRoot = fileURLToPath(new URL('../../.local-tests/p6-download-fixture', import.meta.url));

async function withFixture(callback) {
  for (const parent of [dirname(testRoot), testRoot]) {
    await mkdir(parent, { recursive: true });
    assert.ok((await lstat(parent)).isDirectory(), `Expected a regular directory: ${parent}`);
  }
  const directory = await mkdtemp(join(testRoot, 'run-'));
  try {
    return await callback(directory);
  } finally {
    assert.equal(dirname(directory), testRoot);
    await rm(directory, { recursive: true, force: true });
  }
}

function requestDownload(port, path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: '127.0.0.1', port, path, method }, resolve);
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error(`Download timed out: ${path}`)));
    request.end();
  });
}

async function summarize(response) {
  let size = 0;
  let firstByte;
  const hash = createHash('sha256');
  for await (const chunk of response) {
    firstByte ??= chunk[0];
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, firstByte, digest: hash.digest('hex') };
}

async function withServer(fixture, callback) {
  const server = createServer((request, response) => {
    if (!fixture.serve(request, response)) {
      response.writeHead(404);
      response.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    return await callback(server.address().port);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

test('describes distinct deterministic files and serves GET and HEAD downloads', async () => {
  const fixture = createDownloadFixture();
  assert.deepEqual(
    fixture.files.map(({ name, size, path }) => [name, size, path]),
    [
      ['sample-video.mp4', 1 * 1024 * 1024, '/fixture-download/sample-video.mp4'],
      ['sample-workflow.json', 4 * 1024 * 1024, '/fixture-download/sample-workflow.json'],
      ['sample-large.bin', 32 * 1024 * 1024, '/fixture-download/sample-large.bin'],
    ],
  );

  await withServer(fixture, async (port) => {
    const firstBytes = new Set();
    for (const file of fixture.files) {
      const response = await requestDownload(port, file.path);
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['content-length'], String(file.size));
      assert.equal(response.headers['content-disposition'], `attachment; filename="${file.name}"`);
      const body = await summarize(response);
      assert.equal(body.size, file.size);
      firstBytes.add(body.firstByte);
      const head = await requestDownload(port, file.path, 'HEAD');
      assert.equal(head.statusCode, 200);
      assert.equal(head.headers['content-length'], String(file.size));
      assert.equal(head.headers['content-disposition'], response.headers['content-disposition']);
      assert.equal((await summarize(head)).size, 0);
    }
    assert.equal(firstBytes.size, fixture.files.length);
    const path = fixture.files[0].path;
    const first = await summarize(await requestDownload(port, path));
    const repeat = await summarize(await requestDownload(port, `${path}?repeat=2`));
    assert.deepEqual(repeat, first);

    const missing = await requestDownload(port, '/fixture-download/unknown.bin');
    assert.equal(missing.statusCode, 404);
    assert.equal((await summarize(missing)).size, 0);
    const wrongMethod = await requestDownload(port, path, 'POST');
    assert.equal(wrongMethod.statusCode, 405);
    assert.equal(wrongMethod.headers.allow, 'GET, HEAD');
    assert.equal((await summarize(wrongMethod)).size, 0);
  });
});

test('verifies downloaded files and rejects missing, tampered, and truncated files', async () => {
  const fixture = createDownloadFixture();
  await withFixture(async (directory) => {
    await assert.rejects(fixture.verify(directory), /Missing download fixture file/);
    await withServer(fixture, async (port) => {
      for (const file of fixture.files) {
        const response = await requestDownload(port, file.path);
        assert.equal(response.statusCode, 200);
        await pipeline(response, createWriteStream(join(directory, file.name), { flags: 'wx' }));
      }
    });
    assert.equal(await fixture.verify(directory), true);

    const altered = fixture.files.at(-1);
    const alteredPath = join(directory, altered.name);
    const file = await open(alteredPath, 'r+');
    try {
      const position = altered.size - 1;
      const lastByte = Buffer.alloc(1);
      assert.equal((await file.read(lastByte, 0, 1, position)).bytesRead, 1);
      lastByte[0] ^= 0xff;
      assert.equal((await file.write(lastByte, 0, 1, position)).bytesWritten, 1);
    } finally {
      await file.close();
    }
    await assert.rejects(fixture.verify(directory), /SHA-256 mismatch/);

    await truncate(alteredPath, altered.size - 1);
    await assert.rejects(fixture.verify(directory), /Unexpected size/);
  });
});

test('rejects symbolic links in place of a download file', async () => {
  const fixture = createDownloadFixture();
  await withFixture(async (directory) => {
    const source = join(directory, 'source.bin');
    const target = join(directory, fixture.files[0].name);
    await writeFile(source, 'synthetic');
    try {
      await symlink(source, target, 'file');
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
      // Windows machines without permission to create file symlinks can still create junctions.
      const sourceDirectory = join(directory, 'source');
      await mkdir(sourceDirectory);
      await symlink(sourceDirectory, target, 'junction');
    }
    await assert.rejects(fixture.verify(directory), /symbolic link/);
  });
});
