import { gunzipSync } from 'node:zlib';

import { createMediaFixture } from './media-fixture.mjs';

const origin = 'http://project-fixture.invalid';
const projectCreatedAt = '2027-01-01T00:00:00.000Z';
const modelCatalog = [
  {
    id: 'doubao-seedance-2-0-260128',
    name: 'Seedance 2.0',
    group: '桌面视频组',
    mediaTypes: ['video'],
    credentialId: 'desktop-video-primary',
    credentialLabel: '桌面视频主组',
    available: true,
    availability: 'available',
  },
  {
    id: 'doubao-seedance-2-0-fast-260128',
    name: 'Seedance 2.0 Fast',
    group: '桌面视频组',
    mediaTypes: ['video'],
    credentialId: 'desktop-video-fast',
    credentialLabel: '桌面视频快速组',
    available: true,
    availability: 'available',
  },
];

const projectRoute = /^\/v1\/projects\/([^/]+)(?:\/(canvas|models\/defaults|runs|events))?$/;
const assetDetailRoute = /^\/v1\/assets\/([^/]+)$/;
const mediaTypes = ['text', 'image', 'audio', 'video'];
const readMethods = ['GET', 'HEAD'];
const updateMethods = [...readMethods, 'PATCH'];
const maxBodyBytes = 4 * 1024 * 1024;
const projectIds = ['desktop-fixture', 'desktop-fixture-b', 'desktop-fixture-c'];

function sendJson(request, response, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': bytes.length,
    'cache-control': 'no-store',
  });
  response.end(request.method === 'HEAD' ? undefined : bytes);
}

async function readRequestBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= maxBodyBytes) chunks.push(chunk);
  }
  if (size > maxBodyBytes) return undefined;
  try {
    const bytes = Buffer.concat(chunks, size);
    const encoding = request.headers['content-encoding']?.toLowerCase();
    if (encoding && encoding !== 'identity' && encoding !== 'gzip') return undefined;
    const decoded =
      encoding === 'gzip' ? gunzipSync(bytes, { maxOutputLength: maxBodyBytes }) : bytes;
    return JSON.parse(decoded.toString('utf8'));
  } catch {
    return undefined;
  }
}

function methodNotAllowed(request, response, allowed) {
  response.setHeader('allow', allowed.join(', '));
  sendJson(request, response, 405, { error: 'Method not allowed' });
  return true;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCanvasDocument(value) {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    Array.isArray(value.nodes) &&
    value.nodes.every((node) => typeof node?.id === 'string' && isRecord(node.data)) &&
    Array.isArray(value.edges) &&
    (value.groups === undefined || Array.isArray(value.groups))
  );
}

function isModelDefaults(defaults) {
  return (
    isRecord(defaults) &&
    Object.entries(defaults).every(([mediaType, selection]) => {
      if (!mediaTypes.includes(mediaType)) return false;
      if (selection === null) return true;
      const legacy = typeof selection === 'string';
      return modelCatalog.some(
        (model) =>
          model.mediaTypes.includes(mediaType) &&
          (legacy
            ? model.id === selection
            : model.id === selection?.modelAlias && model.credentialId === selection?.credentialId),
      );
    })
  );
}

function invalidAssetReference(canvas, assetsById) {
  for (const { data } of canvas.nodes) {
    const resources = Array.isArray(data.resourceRefs) ? data.resourceRefs : [];
    const blocks = data.promptDocument?.blocks;
    const mentions = Array.isArray(blocks)
      ? blocks.filter((block) => block?.type === 'mention')
      : [];
    const references = [data, ...resources, ...mentions];
    for (const reference of references) {
      if (reference?.assetId === undefined) continue;
      const asset = assetsById.get(reference.assetId);
      if (!asset) return 'asset_project_mismatch';
      if (reference.assetVersion !== undefined && reference.assetVersion !== asset.latestVersion) {
        return 'asset_version_not_found';
      }
    }
  }
  return undefined;
}

function assetPage(assets, searchParams) {
  const positiveInteger = (key, fallback) => {
    const value = Number(searchParams.get(key));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  };
  const mediaType = searchParams.get('mediaType');
  const status = searchParams.get('status');
  const query = searchParams.get('query')?.trim().toLowerCase();
  const filtered = assets.filter(
    (asset) =>
      (!mediaType || asset.mediaType === mediaType) &&
      (!status || asset.status === status) &&
      (!query || `${asset.name} ${asset.mimeType}`.toLowerCase().includes(query)),
  );
  const page = positiveInteger('page', 1);
  const pageSize = positiveInteger('pageSize', 50);
  const start = (page - 1) * pageSize;
  return {
    assets: filtered.slice(start, start + pageSize),
    total: filtered.length,
    page,
    pageSize,
  };
}

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * Create three independent 1200-node projects for desktop multi-project tests.
 * The returned `serve` only handles the synthetic Web API routes in this fixture.
 */
export function createProjectFixture({ dense = false, thumbnails } = {}) {
  const projects = ['A', 'B', 'C'].map((label, index) => ({
    id: projectIds[index],
    name: `桌面合成项目 ${label}`,
    createdAt: projectCreatedAt,
    updatedAt: projectCreatedAt,
  }));
  const states = new Map();
  const allAssets = new Map();
  const fixtures = projects.map((project, index) => {
    const model = modelCatalog[index % modelCatalog.length];
    const video = { modelAlias: model.id, credentialId: model.credentialId };
    const fixture = createMediaFixture(1200, project, thumbnails);
    if (dense && index === 0) {
      // Fit 48 independent groups of three curves in the first viewport.
      // Keep the two media sources and editor node in their original positions.
      for (let i = 5; i < 240; i++) {
        const group = Math.floor(i / 5);
        fixture.canvas.nodes[i].position = { x: 40 + (i % 5) * 235, y: 35 + group * 11 };
      }
    }
    const target = fixture.canvas.nodes.find((node) => node.id === 'node-4');
    Object.assign(target.data, video, { prompt: `合成项目 ${'ABC'[index]}：观察场景变化。` });
    const assets = new Map(fixture.assets.map((asset) => [asset.id, asset]));
    for (const [id, asset] of assets) allAssets.set(id, asset);
    states.set(project.id, {
      project,
      canvas: structuredClone(fixture.canvas),
      assets,
      defaults: { video },
    });
    return fixture;
  });
  const writes = [];

  async function serve(request, response) {
    if (typeof request.url !== 'string' || !request.url.startsWith('/')) return false;
    const url = URL.parse(request.url, origin);
    if (url?.origin !== origin) return false;
    const { pathname: path, searchParams } = url;
    const read = readMethods.includes(request.method);
    if (path === '/v1/projects') {
      if (!read) return methodNotAllowed(request, response, readMethods);
      sendJson(request, response, 200, { projects });
      return true;
    }
    if (path === '/v1/models') {
      if (!read) return methodNotAllowed(request, response, readMethods);
      const credentialId = searchParams.get('credentialId');
      const models = credentialId
        ? modelCatalog.filter((model) => model.credentialId === credentialId)
        : modelCatalog;
      sendJson(request, response, 200, { models });
      return true;
    }
    if (path === '/v1/assets') {
      if (!read) return methodNotAllowed(request, response, readMethods);
      const projectId = searchParams.get('projectId');
      const state = states.get(projectId);
      if (projectId && !state) {
        sendJson(request, response, 404, { error: '项目不存在或无权访问' });
        return true;
      }
      const assets = Array.from((state?.assets ?? allAssets).values());
      sendJson(request, response, 200, assetPage(assets, searchParams));
      return true;
    }
    const assetMatch = assetDetailRoute.exec(path);
    if (assetMatch) {
      if (!read) return methodNotAllowed(request, response, readMethods);
      const asset = allAssets.get(decodePathSegment(assetMatch[1]));
      sendJson(
        request,
        response,
        asset ? 200 : 404,
        asset ? { asset } : { error: '素材不存在或无权访问' },
      );
      return true;
    }
    const projectMatch = projectRoute.exec(path);
    if (projectMatch) {
      const [, encodedProjectId, operation] = projectMatch;
      const projectId = decodePathSegment(encodedProjectId);
      const state = states.get(projectId);
      if (!state) {
        sendJson(request, response, 404, { error: '项目不存在或无权访问' });
        return true;
      }
      if (!operation) {
        if (!read) return methodNotAllowed(request, response, readMethods);
        sendJson(request, response, 200, { project: state.project });
        return true;
      }
      if (operation === 'canvas') {
        if (read) {
          sendJson(request, response, 200, { canvas: state.canvas });
          return true;
        }
        if (request.method !== 'PATCH') return methodNotAllowed(request, response, updateMethods);
        const incoming = await readRequestBody(request);
        if (!isCanvasDocument(incoming)) {
          sendJson(request, response, 400, { error: '画布请求体无效' });
          return true;
        }
        if (incoming.revision !== state.canvas.revision) {
          sendJson(request, response, 409, {
            error: '画布已发生变化，请重新读取后提交',
            code: 'revision_conflict',
            revision: state.canvas.revision,
          });
          return true;
        }
        const assetError = invalidAssetReference(incoming, state.assets);
        if (assetError) {
          sendJson(request, response, 400, {
            error:
              assetError === 'asset_project_mismatch' ? '素材不属于当前项目' : '素材版本不存在',
            code: assetError,
          });
          return true;
        }
        const saved = {
          revision: incoming.revision + 1,
          nodes: incoming.nodes,
          edges: incoming.edges,
          groups: incoming.groups ?? state.canvas.groups,
        };
        state.canvas = saved;
        state.project.updatedAt = new Date().toISOString();
        writes.push({
          kind: 'canvas',
          projectId,
          revision: saved.revision,
          nodeCount: saved.nodes.length,
          edgeCount: saved.edges.length,
          groupCount: saved.groups.length,
        });
        sendJson(request, response, 200, { canvas: saved });
        return true;
      }
      if (operation === 'models/defaults') {
        if (!read) {
          if (request.method !== 'PATCH') return methodNotAllowed(request, response, updateMethods);
          const defaults = await readRequestBody(request);
          if (!isModelDefaults(defaults)) {
            sendJson(request, response, 400, { error: '默认模型请求体无效' });
            return true;
          }
          for (const [mediaType, selection] of Object.entries(defaults)) {
            if (selection === null) delete state.defaults[mediaType];
            else state.defaults[mediaType] = selection;
          }
          writes.push({ kind: 'model-defaults', projectId, mediaTypes: Object.keys(defaults) });
        }
        sendJson(request, response, 200, { defaults: state.defaults });
        return true;
      }
      if (operation === 'runs') {
        if (!read) return methodNotAllowed(request, response, readMethods);
        sendJson(request, response, 200, { runs: [], deletedAssetIds: [] });
        return true;
      }
      if (operation === 'events') {
        if (request.method !== 'GET') return methodNotAllowed(request, response, ['GET']);
        // Desktop smoke uses a no-event response and falls back to run polling.
        response.writeHead(204, { 'cache-control': 'no-store' });
        response.end();
        return true;
      }
    }
    return fixtures.some((fixture) => fixture.serve(request, response));
  }

  return { projects, models: structuredClone(modelCatalog), fixtures, serve, writes };
}
