import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { createProjectFixture } from './project-fixture.mjs';

async function withFixture(fixture, run) {
  const server = createServer(async (request, response) => {
    try {
      if (await fixture.serve(request, response)) return;
      response.writeHead(404, { 'x-fixture-fallback': 'true' });
      response.end();
    } catch (error) {
      response.destroy(error);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    await run((path, init) => fetch(origin + path, init));
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

async function json(pending, status = 200) {
  const response = await pending;
  assert.equal(response.status, status, `${response.url} responded ${response.status}`);
  return response.json();
}

function projectPath(project) {
  return `/v1/projects/${project.id}`;
}

function canvasPath(project) {
  return `${projectPath(project)}/canvas`;
}

function videoNode(canvas) {
  return canvas.nodes.find((node) => node.id === 'node-4');
}

function patch(body, gzip = false) {
  const encoded = JSON.stringify(body);
  return {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      ...(gzip ? { 'content-encoding': 'gzip' } : {}),
    },
    body: gzip ? gzipSync(encoded) : encoded,
  };
}

test('lists three 1200-node projects and returns exact preselected video models', async () => {
  const fixture = createProjectFixture();
  const { projects, models, fixtures } = fixture;
  assert.deepEqual(
    projects.map(({ id }) => id),
    ['desktop-fixture', 'desktop-fixture-b', 'desktop-fixture-c'],
  );
  assert.equal(new Set(projects.map((project) => project.name)).size, 3);
  assert.equal(models.length, 2);
  assert.notEqual(models[0].id, models[1].id);
  assert.ok(models.every((model) => model.available && model.mediaTypes.includes('video')));

  await withFixture(fixture, async (request) => {
    assert.deepEqual(await json(request('/v1/projects')), { projects });
    assert.deepEqual(await json(request('/v1/models')), { models });
    assert.deepEqual(await json(request(`/v1/models?credentialId=${models[1].credentialId}`)), {
      models: [models[1]],
    });
    for (const [index, project] of projects.entries()) {
      assert.deepEqual(await json(request(projectPath(project))), { project });
      const { canvas } = await json(request(canvasPath(project)));
      assert.equal(canvas.revision, 1);
      assert.equal(canvas.nodes.length, 1200);
      assert.deepEqual(
        canvas.nodes.map(({ id }) => id),
        fixtures[0].canvas.nodes.map(({ id }) => id),
      );
      const model = models[index % models.length];
      const node = videoNode(canvas);
      assert.equal(node.type, 'video');
      assert.equal(node.data.mode, 'generate');
      assert.equal(node.data.modelAlias, model.id);
      assert.equal(node.data.credentialId, model.credentialId);
      assert.match(node.data.prompt, new RegExp(`合成项目 ${'ABC'[index]}`));
      const defaults = { video: { modelAlias: model.id, credentialId: model.credentialId } };
      assert.deepEqual(await json(request(`${projectPath(project)}/models/defaults`)), {
        defaults,
      });
      assert.deepEqual(await json(request(`${projectPath(project)}/runs`)), {
        runs: [],
        deletedAssetIds: [],
      });
      assert.equal((await request(`${projectPath(project)}/events`)).status, 204);
    }
    const unhandled = await request(`${projectPath(projects[0])}/export/workflow`);
    assert.equal(unhandled.headers.get('x-fixture-fallback'), 'true');
  });
});

test('serves configured image thumbnails for all projects in the dense fixture', async () => {
  const jpeg = readFileSync(
    new URL('../../apps/web/public/demo/field-study-poster.jpg', import.meta.url),
  );
  const fixture = createProjectFixture({ dense: true, thumbnails: [jpeg, jpeg, jpeg] });
  await withFixture(fixture, async (request) => {
    for (const [index, project] of fixture.projects.entries()) {
      const { canvas } = await json(request(canvasPath(project)));
      assert.deepEqual(
        canvas.nodes[5].position,
        index === 0 ? { x: 40, y: 46 } : { x: 1550, y: 140 },
      );
      const image = canvas.nodes[0];
      assert.equal(image.data.mimeType, 'image/webp');
      const thumbnail = await request(
        image.data.contentUrl.replace('/content', '/derivatives/thumbnail'),
      );
      assert.equal(thumbnail.status, 200);
      assert.equal(thumbnail.headers.get('content-type'), 'image/jpeg');
      assert.equal(thumbnail.headers.get('x-original-width'), '2560');
      assert.equal(thumbnail.headers.get('x-original-height'), '1280');
      assert.deepEqual(Buffer.from(await thumbnail.arrayBuffer()), jpeg);
      assert.equal(fixture.fixtures[index].stats.thumbnailRequests, 1);
    }
  });
});

test('saves gzip and JSON payloads with independent revisions and redacted write summaries', async () => {
  const fixture = createProjectFixture();
  const [a, b, c] = fixture.projects;
  const [primary, fast] = fixture.models;
  await withFixture(fixture, async (request) => {
    const { canvas: canvasA } = await json(request(canvasPath(a)));
    const { canvas: canvasB } = await json(request(canvasPath(b)));
    const { canvas: canvasC } = await json(request(canvasPath(c)));
    const promptA = '单独修改 A 项目的合成提示词';
    const promptB = '单独修改 B 项目的合成提示词';
    Object.assign(videoNode(canvasA).data, {
      prompt: promptA,
      modelAlias: fast.id,
      credentialId: fast.credentialId,
    });
    const { canvas: savedA } = await json(request(canvasPath(a), patch(canvasA, true)));
    assert.equal(savedA.revision, 2);
    assert.equal(videoNode(savedA).data.prompt, promptA);
    assert.equal(videoNode(savedA).data.modelAlias, fast.id);
    assert.equal(videoNode(savedA).data.credentialId, fast.credentialId);
    const { revision, code } = await json(request(canvasPath(a), patch(canvasA)), 409);
    assert.equal(revision, 2);
    assert.equal(code, 'revision_conflict');
    const corruptGzip = { ...patch(canvasA, true), body: 'invalid' };
    await json(request(canvasPath(a), corruptGzip), 400);
    const { canvas: untouchedB } = await json(request(canvasPath(b)));
    assert.equal(untouchedB.revision, 1);
    assert.deepEqual(videoNode(untouchedB), videoNode(canvasB));

    Object.assign(videoNode(canvasB).data, {
      prompt: promptB,
      modelAlias: primary.id,
      credentialId: primary.credentialId,
    });
    const { canvas: savedB } = await json(request(canvasPath(b), patch(canvasB)));
    assert.equal(savedB.revision, 2);
    assert.equal(videoNode(savedB).data.prompt, promptB);
    assert.equal(videoNode(savedB).data.modelAlias, primary.id);
    assert.equal(videoNode(savedB).data.credentialId, primary.credentialId);
    assert.deepEqual(videoNode((await json(request(canvasPath(a)))).canvas), videoNode(savedA));
    assert.deepEqual(videoNode((await json(request(canvasPath(c)))).canvas), videoNode(canvasC));
    assert.deepEqual(
      fixture.writes,
      [a, b].map(({ id }) => ({
        kind: 'canvas',
        projectId: id,
        revision: 2,
        nodeCount: 1200,
        edgeCount: 720,
        groupCount: 0,
      })),
    );

    const defaults = { video: { modelAlias: fast.id, credentialId: fast.credentialId } };
    const defaultsPath = `${projectPath(a)}/models/defaults`;
    const savedDefaults = { defaults };
    assert.deepEqual(await json(request(defaultsPath, patch(defaults))), savedDefaults);
    assert.deepEqual(await json(request(defaultsPath)), savedDefaults);
    const { defaults: defaultsC } = await json(request(`${projectPath(c)}/models/defaults`));
    assert.equal(defaultsC.video.modelAlias, primary.id);
    await json(
      request(defaultsPath, patch({ video: { ...defaults.video, credentialId: 'invalid' } })),
      400,
    );
    assert.deepEqual(fixture.writes.at(-1), {
      kind: 'model-defaults',
      projectId: a.id,
      mediaTypes: ['video'],
    });
    assert.deepEqual(await json(request(defaultsPath, patch({ video: null }))), { defaults: {} });
    const { defaults: defaultsB } = await json(request(`${projectPath(b)}/models/defaults`));
    assert.equal(defaultsB.video.modelAlias, fast.id);
  });
});

test('lists project-owned assets and rejects foreign or outdated fixed references on save', async () => {
  const fixture = createProjectFixture();
  const [projectA, projectB] = fixture.projects;
  const [mediaA, mediaB] = fixture.fixtures;
  const ownAsset = mediaA.assets[0];
  const foreignAsset = mediaB.assets[0];
  assert.notEqual(ownAsset.id, foreignAsset.id);

  await withFixture(fixture, async (request) => {
    const listing = `/v1/assets?projectId=${projectA.id}&mediaType=image&status=ready`;
    const page = await json(request(`${listing}&page=2&pageSize=3`));
    assert.equal(page.total, 480);
    assert.equal(page.page, 2);
    assert.equal(page.pageSize, 3);
    assert.deepEqual(
      page.assets,
      mediaA.assets.filter((asset) => asset.mediaType === 'image').slice(3, 6),
    );
    await json(request('/v1/assets?projectId=missing'), 404);
    assert.deepEqual(await json(request(`/v1/assets/${ownAsset.id}`)), { asset: ownAsset });
    const media = await request(ownAsset.contentUrl);
    assert.equal(media.status, 200);
    assert.equal((await media.arrayBuffer()).byteLength, ownAsset.sizeBytes);
    assert.equal(mediaA.stats.imageContentRequests, 1);
    assert.equal(mediaB.stats.imageContentRequests, 0);
    await json(request(ownAsset.contentUrl.replace('/versions/1/', '/versions/2/')), 404);

    const { canvas } = await json(request(canvasPath(projectA)));
    const target = videoNode(canvas);
    target.data.resourceRefs = [
      {
        id: 'ref-1',
        name: '测试素材',
        assetId: foreignAsset.id,
        mediaType: 'image',
        assetVersion: 1,
      },
    ];
    const foreign = await json(request(canvasPath(projectA), patch(canvas)), 400);
    assert.equal(foreign.code, 'asset_project_mismatch');
    target.data.resourceRefs[0].assetId = ownAsset.id;
    target.data.resourceRefs[0].assetVersion = 2;
    const obsolete = await json(request(canvasPath(projectA), patch(canvas)), 400);
    assert.equal(obsolete.code, 'asset_version_not_found');
    assert.equal(fixture.writes.length, 0);
    assert.equal((await json(request(canvasPath(projectA)))).canvas.revision, 1);

    target.data.resourceRefs[0].assetVersion = 1;
    const { canvas: saved } = await json(request(canvasPath(projectA), patch(canvas)));
    assert.deepEqual(videoNode(saved).data.resourceRefs, target.data.resourceRefs);
    assert.equal(saved.revision, 2);
  });
});
