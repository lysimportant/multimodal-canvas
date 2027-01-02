import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createDownloadFixture } from './download-fixture.mjs';

const testRoot = resolve('.local-tests/p6-download-fixture');

async function withFixture(callback) {
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(join(testRoot, 'run-'));
  try {
    return await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function requestDownload(port, path, method = 'GET') {
  return new Promise((resolvePromise, reject) => {
    const request = httpRequest(
      { hostname: '127.0.0.1', port, path, method },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolvePromise({ response, body: Buffer.concat(chunks) }));
      },
    );
    request.on('error', reject);
    request.end();
  });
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
    server.close();
    await once(server, 'close');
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
    const responses = await Promise.all(
      fixture.files.map((file) => requestDownload(port, file.path)),
    );
    assert.deepEqual(
      responses.map(({ body }) => body.length),
      fixture.files.map(({ size }) => size),
    );
    assert.equal(
      new Set(responses.map(({ body }) => createHash('sha256').update(body).digest('hex'))).size,
      fixture.files.length,
    );
    for (const [file, { response, body }] of fixture.files.map((file, index) => [file, responses[index]])) {
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['content-length'], String(file.size));
      assert.equal(
        response.headers['content-disposition'],
        `attachment; filename="${file.name}"`,
      );
      assert.equal(body.length, file.size);
      const head = await requestDownload(port, file.path, 'HEAD');
      assert.equal(head.response.statusCode, 200);
      assert.equal(head.response.headers['content-length'], String(file.size));
      assert.equal(head.response.headers['content-disposition'], response.headers['content-disposition']);
      assert.equal(head.body.length, 0);
    }
    const missing = await requestDownload(port, '/fixture-download/unknown.bin');
    assert.equal(missing.response.statusCode, 404);
    const wrongMethod = await requestDownload(port, fixture.files[0].path, 'POST');
    assert.equal(wrongMethod.response.statusCode, 405);
    assert.equal(wrongMethod.response.headers.allow, 'GET, HEAD');
  });
});

test('verifies exact lengths and SHA-256 and rejects tampering or links', async () => {
  const fixture = createDownloadFixture();
  await withFixture(async (directory) => {
    await withServer(fixture, async (port) => {
      for (const file of fixture.files) {
        const result = await requestDownload(port, file.path);
        await writeFile(join(directory, file.name), result.body);
      }
    });
    assert.equal(await fixture.verify(directory), true);

    const altered = fixture.files[0];
    const alteredPath = join(directory, altered.name);
    const alteredBytes = await readFile(alteredPath);
    alteredBytes[alteredBytes.length - 1] ^= 0xff;
    await writeFile(alteredPath, alteredBytes);
    await assert.rejects(fixture.verify(directory), /SHA-256 mismatch/);

    await writeFile(alteredPath, alteredBytes.subarray(0, alteredBytes.length - 1));
    await assert.rejects(fixture.verify(directory), /Unexpected size/);
  });

  await withFixture(async (directory) => {
    const source = join(directory, 'source.bin');
    await writeFile(source, Buffer.alloc(1 * 1024 * 1024, 0x41));
    await symlink(source, join(directory, fixture.files[0].name));
    for (const file of fixture.files.slice(1)) {
      await writeFile(join(directory, file.name), Buffer.alloc(file.size));
    }
    await assert.rejects(fixture.verify(directory), /symbolic link/);
  });
});
