import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { createMediaFixture } from './media-fixture.mjs';

const project = { id: 'media-fixture-test-project', name: '合成媒体验收' };

function requestMedia(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { hostname: '127.0.0.1', port, path, method, headers },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => resolve({ response, body: Buffer.concat(chunks) }));
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

async function withFixture(fixture, callback) {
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

for (const count of [120, 360, 1200]) {
  test(`creates a ${count}-node mixed media grid`, () => {
    const { canvas, assets, stats } = createMediaFixture(count, project);
    const groups = count / 5;
    assert.equal(canvas.nodes.length, count);
    assert.equal(stats.nodeCount, count);
    assert.equal(stats.imageNodeCount, groups * 2);
    assert.equal(stats.videoNodeCount, groups * 2);
    assert.equal(stats.videoSourceCount, groups);
    assert.equal(stats.textNodeCount, groups);
    assert.equal(canvas.edges.length, groups * 3);
    assert.equal(stats.edgeCount, canvas.edges.length);
    const nodesById = new Map(canvas.nodes.map((node) => [node.id, node]));
    const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
    assert.equal(nodesById.size, count);
    assert.equal(assetsById.size, groups * 3);
    assert.equal(stats.assetCount, assetsById.size);
    assert.equal(new Set(canvas.nodes.map(({ position }) => position.x)).size, 10);
    assert.equal(new Set(canvas.nodes.map(({ position }) => position.y)).size, count / 10);
    for (const { type, data } of canvas.nodes) {
      assert.equal(type, data.mediaType);
      if (data.mode === 'generate' || type === 'text') {
        assert.ok(data.prompt);
        continue;
      }
      const asset = assetsById.get(data.assetId);
      assert.equal(asset.mediaType, type);
      assert.equal(asset.latestVersion, 1);
      assert.equal(asset.contentUrl, data.contentUrl);
      assert.equal(asset.mimeType, data.mimeType);
      assert.match(data.contentUrl, /\/versions\/1\/content$/);
    }
    for (const edge of canvas.edges) {
      const source = nodesById.get(edge.sourceNodeId);
      const target = nodesById.get(edge.targetNodeId);
      assert.equal(edge.sourceHandle, `output:${source.type}`);
      assert.equal(
        edge.targetHandle,
        source.type === 'text' ? 'input:prompt' : 'input:referenceImage',
      );
      assert.equal(target.data.mode, 'generate');
    }
  });
}

test('preserves the smaller grids at the start of the 1200-node fixture', () => {
  const expanded = createMediaFixture(1200, project);
  for (const count of [120, 360]) {
    const { canvas, assets } = createMediaFixture(count, project);
    assert.deepEqual(expanded.canvas.nodes.slice(0, count), canvas.nodes);
    assert.deepEqual(expanded.canvas.edges.slice(0, canvas.edges.length), canvas.edges);
    assert.deepEqual(expanded.assets.slice(0, assets.length), assets);
  }
  assert.deepEqual(expanded.canvas.nodes[9].position, { x: 2710, y: 140 });
  assert.deepEqual(expanded.canvas.nodes[10].position, { x: 100, y: 365 });
  assert.deepEqual(expanded.canvas.nodes.at(-1).position, { x: 2710, y: 26915 });
});

test('rejects unsupported counts and invalid projects for the expanded fixture', () => {
  for (const count of [0, -1, 1199, 1201, 1200.5, '1200', NaN]) {
    assert.throws(() => createMediaFixture(count, project), RangeError);
  }
  for (const invalidProject of [undefined, null, {}, { id: 1200 }, { id: '   ' }]) {
    assert.throws(() => createMediaFixture(1200, invalidProject), TypeError);
  }
});

test('rejects invalid thumbnail buffer lists', () => {
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  for (const thumbnails of [null, [], [bytes, bytes], Array(3), [bytes, bytes, Buffer.alloc(0)]]) {
    assert.throws(() => createMediaFixture(120, project, thumbnails), TypeError);
  }
});

test('serves fixed image, video poster, access URL and byte ranges', async () => {
  const fixture = createMediaFixture(120, project);
  const image = fixture.assets.find((asset) => asset.mediaType === 'image');
  const video = fixture.assets.find((asset) => asset.mediaType === 'video');
  assert.ok(image && video);
  await withFixture(fixture, async (port) => {
    const imageResponse = await requestMedia(port, image.contentUrl);
    assert.equal(imageResponse.response.statusCode, 200);
    assert.equal(imageResponse.response.headers['content-type'], 'image/webp');
    assert.equal(imageResponse.body.length, image.sizeBytes);
    assert.equal(imageResponse.body.toString('ascii', 8, 12), 'WEBP');
    const thumbnail = await requestMedia(
      port,
      image.contentUrl.replace('/content', '/derivatives/thumbnail'),
    );
    assert.equal(thumbnail.response.statusCode, 200);
    assert.equal(thumbnail.response.headers['content-type'], 'image/webp');
    assert.equal(thumbnail.response.headers['x-original-width'], '2560');
    assert.equal(thumbnail.response.headers['x-original-height'], '1280');
    assert.deepEqual(thumbnail.body, imageResponse.body);

    const posterResponse = await requestMedia(
      port,
      `/v1/assets/${video.id}/derivatives/poster?version=1`,
    );
    assert.equal(posterResponse.response.statusCode, 200);
    assert.equal(posterResponse.response.headers['content-type'], 'image/jpeg');
    assert.deepEqual(
      posterResponse.body,
      readFileSync(new URL('../../apps/web/public/demo/field-study-poster.jpg', import.meta.url)),
    );

    const accessResponse = await requestMedia(port, `/v1/assets/${video.id}/access-url`, {
      method: 'POST',
      body: JSON.stringify({ version: 1 }),
    });
    assert.equal(accessResponse.response.statusCode, 200);
    const grant = JSON.parse(accessResponse.body);
    assert.equal(grant.url, video.contentUrl);
    assert.equal(grant.playback, 'original');
    const versions = await requestMedia(port, `/v1/assets/${video.id}/versions`);
    assert.equal(versions.response.statusCode, 200);
    assert.deepEqual(
      JSON.parse(versions.body).versions.map(({ version, contentUrl }) => [version, contentUrl]),
      [[1, video.contentUrl]],
    );

    const videoBytes = readFileSync(
      new URL('../../apps/web/public/demo/field-study.mp4', import.meta.url),
    );
    const fullVideo = await requestMedia(port, grant.url);
    assert.equal(fullVideo.response.headers['content-type'], 'video/mp4');
    assert.deepEqual(fullVideo.body, videoBytes);
    for (const [range, start, end] of [
      ['bytes=0-31', 0, 31],
      ['bytes=-8', video.sizeBytes - 8, video.sizeBytes - 1],
      [`bytes=${video.sizeBytes - 5}-`, video.sizeBytes - 5, video.sizeBytes - 1],
    ]) {
      const ranged = await requestMedia(port, grant.url, { headers: { Range: range } });
      assert.equal(ranged.response.statusCode, 206);
      assert.deepEqual(ranged.body, videoBytes.subarray(start, end + 1));
      assert.equal(
        ranged.response.headers['content-range'],
        `bytes ${start}-${end}/${video.sizeBytes}`,
      );
      assert.equal(ranged.response.headers['accept-ranges'], 'bytes');
    }
    const head = await requestMedia(port, grant.url, {
      method: 'HEAD',
      headers: { Range: 'bytes=0-31' },
    });
    assert.equal(head.response.statusCode, 200);
    assert.equal(head.response.headers['content-length'], String(video.sizeBytes));
    assert.equal(head.body.length, 0);
    assert.equal(fixture.stats.rangeRequests, 3);
    assert.equal(fixture.stats.posterRequests, 1);
    assert.equal(fixture.stats.thumbnailRequests, 1);
  });
});

test('cycles injected JPEG thumbnails while preserving original media and dimensions', async () => {
  // A one-pixel grayscale JPEG, with a different one-byte JPEG comment in each variant.
  const jpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z',
    'base64',
  );
  const thumbnails = [1, 2, 3].map((value) =>
    Buffer.concat([
      jpeg.subarray(0, -2),
      Buffer.from([0xff, 0xfe, 0, 3, value]),
      jpeg.subarray(-2),
    ]),
  );
  const fixture = createMediaFixture(120, project, thumbnails);
  const baseline = createMediaFixture(120, project);
  assert.deepEqual(fixture.canvas, baseline.canvas);
  assert.deepEqual(fixture.assets, baseline.assets);
  const images = fixture.assets.filter((asset) => asset.mediaType === 'image').slice(0, 4);
  const video = fixture.assets.find((asset) => asset.mediaType === 'video');

  await withFixture(fixture, async (port) => {
    for (const [index, image] of images.entries()) {
      const path = image.contentUrl.replace('/content', '/derivatives/thumbnail');
      const expected = thumbnails[index % thumbnails.length];
      const thumbnail = await requestMedia(port, path);
      assert.equal(thumbnail.response.statusCode, 200);
      assert.equal(thumbnail.response.headers['content-type'], 'image/jpeg');
      assert.equal(thumbnail.response.headers['content-length'], String(expected.length));
      assert.equal(thumbnail.response.headers['x-original-width'], '2560');
      assert.equal(thumbnail.response.headers['x-original-height'], '1280');
      assert.deepEqual(thumbnail.body, expected);
    }
    const original = await requestMedia(port, images[0].contentUrl);
    assert.equal(original.response.headers['content-type'], 'image/webp');
    assert.deepEqual(
      original.body,
      readFileSync(new URL('../../apps/web/public/demo/vista-aurora.webp', import.meta.url)),
    );
    const poster = await requestMedia(port, `/v1/assets/${video.id}/derivatives/poster?version=1`);
    assert.equal(poster.response.headers['content-type'], 'image/jpeg');
    assert.deepEqual(
      poster.body,
      readFileSync(new URL('../../apps/web/public/demo/field-study-poster.jpg', import.meta.url)),
    );
    const videoBytes = await requestMedia(port, video.contentUrl);
    assert.equal(videoBytes.response.headers['content-type'], 'video/mp4');
    assert.deepEqual(
      videoBytes.body,
      readFileSync(new URL('../../apps/web/public/demo/field-study.mp4', import.meta.url)),
    );
    assert.equal(fixture.stats.thumbnailRequests, images.length);
  });
});

test('rejects malformed, unsupported and unknown media requests without throwing', async () => {
  const fixture = createMediaFixture(120, project);
  const video = fixture.assets.find((asset) => asset.mediaType === 'video');
  assert.ok(video);
  assert.throws(() => createMediaFixture(121, project), RangeError);
  assert.throws(() => createMediaFixture(120, {}), TypeError);
  assert.equal(fixture.serve({ url: '//[' }), false);
  await withFixture(fixture, async (port) => {
    const missing = await requestMedia(port, '/v1/assets/missing/versions/1/content');
    assert.equal(missing.response.statusCode, 404);
    for (const range of ['bytes=999999999-1000000000', 'bytes=8-3', 'bytes=0-3,8-11']) {
      const badRange = await requestMedia(port, video.contentUrl, { headers: { Range: range } });
      assert.equal(badRange.response.statusCode, 416);
      assert.equal(badRange.response.headers['content-range'], `bytes */${video.sizeBytes}`);
    }
    const badVersion = await requestMedia(
      port,
      video.contentUrl.replace('/versions/1/', '/versions/2/'),
    );
    assert.equal(badVersion.response.statusCode, 404);
    const wrongMethod = await requestMedia(port, video.contentUrl, { method: 'POST' });
    assert.equal(wrongMethod.response.statusCode, 405);
    assert.equal(wrongMethod.response.headers.allow, 'GET, HEAD');

    const accessPath = `/v1/assets/${video.id}/access-url`;
    for (const [body, status] of [
      ['{', 400],
      ['[]', 400],
      [' '.repeat(8193), 413],
      ['{"version":2}', 404],
      ['{"derivative":"thumbnail"}', 404],
    ]) {
      const invalid = await requestMedia(port, accessPath, { method: 'POST', body });
      assert.equal(invalid.response.statusCode, status);
    }
  });
});
