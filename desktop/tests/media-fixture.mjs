import { readFileSync } from 'node:fs';

const version = 1;
const createdAt = '2026-09-16T10:00:00.000Z';
const columns = 10;
const origin = 'http://fixture.invalid';
const assetRoute =
  /^\/v1\/assets\/([^/]+)(?:\/versions\/([^/]+))?\/(content|derivatives\/(?:thumbnail|poster)|access-url|versions)$/;
const nodeTypes = ['image', 'video', 'text', 'image', 'video'];

function demoMedia(name, mimeType) {
  return {
    bytes: readFileSync(new URL(`../../apps/web/public/demo/${name}`, import.meta.url)),
    mimeType,
  };
}

const images = ['aurora', 'ember', 'moon'].map((name) => ({
  ...demoMedia(`vista-${name}.webp`, 'image/webp'),
  headers: { 'X-Original-Width': '2560', 'X-Original-Height': '1280' },
}));
const video = demoMedia('field-study.mp4', 'video/mp4');
const poster = demoMedia('field-study-poster.jpg', 'image/jpeg');

function sendJson(request, response, status, body) {
  const bytes = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': bytes.length,
    'Cache-Control': 'no-store',
  });
  response.end(request.method === 'HEAD' ? undefined : bytes);
}

function parseRange(header, length) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const first = match[1] ? Number(match[1]) : undefined;
  const last = match[2] ? Number(match[2]) : undefined;
  if (first === undefined) {
    if (!last) return;
    return { start: Math.max(0, length - last), end: length - 1 };
  }
  if (first >= length || (last !== undefined && last < first)) return;
  return { start: first, end: Math.min(last ?? length - 1, length - 1) };
}

function sendMedia(request, response, media) {
  const length = media.bytes.length;
  const headers = {
    'Content-Type': media.mimeType,
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
    ...media.headers,
  };
  const rangeHeader = request.method === 'GET' ? request.headers.range : undefined;
  if (!rangeHeader) {
    response.writeHead(200, { ...headers, 'Content-Length': length });
    response.end(request.method === 'HEAD' ? undefined : media.bytes);
    return;
  }
  const range = parseRange(rangeHeader, length);
  if (!range) {
    response.writeHead(416, { ...headers, 'Content-Range': `bytes */${length}` });
    response.end();
    return;
  }
  const { start, end } = range;
  response.writeHead(206, {
    ...headers,
    'Content-Range': `bytes ${start}-${end}/${length}`,
    'Content-Length': end - start + 1,
  });
  response.end(request.method === 'HEAD' ? undefined : media.bytes.subarray(start, end + 1));
}

function sendAccessUrl(request, response, asset, media) {
  const maxBytes = 8192;
  const chunks = [];
  let length = 0;
  request.on('data', (chunk) => {
    length = Math.min(length + chunk.length, maxBytes + 1);
    if (length <= maxBytes) chunks.push(chunk);
  });
  request.on('end', () => {
    if (length > maxBytes) return sendJson(request, response, 413, { error: 'Body too large' });
    let body;
    try {
      body = length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError();
    } catch {
      return sendJson(request, response, 400, { error: 'Invalid JSON body' });
    }
    const { version: requestedVersion, derivative } = body;
    if (requestedVersion !== undefined && requestedVersion !== asset.latestVersion)
      return sendJson(request, response, 404, { error: 'Unknown asset version' });
    let url = asset.contentUrl;
    if (derivative !== undefined) {
      if (derivative === 'thumbnail' && media.thumbnail)
        url = asset.contentUrl.replace(/\/content$/, '/derivatives/thumbnail');
      else if (derivative === 'poster' && media.poster)
        url = `/v1/assets/${asset.id}/derivatives/poster?version=${asset.latestVersion}`;
      else return sendJson(request, response, 404, { error: 'Unknown asset derivative' });
    }
    return sendJson(request, response, 200, {
      url,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      playback: 'original',
      previewAvailable: false,
      source: 'proxy',
    });
  });
  request.on('error', () => response.destroy());
}

/** Creates a synthetic media grid with optional JPEG thumbnails in demo image order. */
export function createMediaFixture(count, project, thumbnails) {
  if (![120, 360, 1200].includes(count)) throw new RangeError('Expected 120, 360, or 1200 nodes');
  if (typeof project?.id !== 'string' || !project.id.trim())
    throw new TypeError('Expected a project with a nonempty id');

  let imageThumbnails = images;
  if (thumbnails !== undefined) {
    if (
      !Array.isArray(thumbnails) ||
      thumbnails.length !== images.length ||
      Array.from(thumbnails).some((bytes) => !Buffer.isBuffer(bytes) || bytes.length === 0)
    )
      throw new TypeError('Expected three nonempty JPEG thumbnail buffers');
    imageThumbnails = images.map(({ headers }, index) => ({
      bytes: thumbnails[index],
      mimeType: 'image/jpeg',
      headers,
    }));
  }

  const projectKey = Buffer.from(project.id).toString('base64url');
  const versionCreatedAt = project.createdAt ?? createdAt;
  const assetsById = new Map();
  const assets = [];
  const edges = [];
  const stats = {
    nodeCount: count,
    imageNodeCount: 0,
    videoNodeCount: 0,
    videoSourceCount: 0,
    textNodeCount: 0,
    edgeCount: 0,
    assetCount: 0,
    thumbnailRequests: 0,
    posterRequests: 0,
    imageContentRequests: 0,
    videoContentRequests: 0,
    accessUrlRequests: 0,
    rangeRequests: 0,
  };
  const nodes = Array.from({ length: count }, (_, index) => {
    const slot = index % nodeTypes.length;
    const type = nodeTypes[slot];
    const target = slot === 4;
    const data = {
      label: `${{ image: '图片', video: '视频', text: '文字' }[type]} ${index + 1}`,
      mediaType: type,
      mode: target ? 'generate' : 'source',
      enabled: true,
    };
    if (type === 'text') {
      stats.textNodeCount++;
      data.prompt = `第 ${index + 1} 张观察卡。用这段固定文本测量画布的文字渲染。`;
    } else if (target) {
      stats.videoNodeCount++;
      data.videoMode = 'omni_reference';
      data.prompt = '按参考图片观察场景变化。';
      for (const source of [
        { index: index - 4, type: 'image', role: 'referenceImage', order: 0 },
        { index: index - 2, type: 'text', role: 'prompt', order: 0 },
        { index: index - 1, type: 'image', role: 'referenceImage', order: 1 },
      ]) {
        edges.push({
          id: `edge-${source.index}-${index}`,
          sourceNodeId: `node-${source.index}`,
          sourceHandle: `output:${source.type}`,
          targetNodeId: `node-${index}`,
          targetHandle: `input:${source.role}`,
          order: source.order,
        });
      }
    } else {
      const imageIndex = stats.imageNodeCount % images.length;
      const content = type === 'image' ? images[imageIndex] : video;
      const id = `desktop-media-${projectKey}-${index}`;
      const asset = {
        id,
        name: `${data.label}.${type === 'image' ? 'webp' : 'mp4'}`,
        mediaType: type,
        mimeType: content.mimeType,
        sizeBytes: content.bytes.length,
        latestVersion: version,
        status: 'ready',
        contentUrl: `/v1/assets/${id}/versions/${version}/content`,
        tags: [],
      };
      assets.push(asset);
      if (type === 'image') {
        stats.imageNodeCount++;
        assetsById.set(id, { asset, content, thumbnail: imageThumbnails[imageIndex] });
      } else {
        stats.videoNodeCount++;
        stats.videoSourceCount++;
        assetsById.set(id, { asset, content, poster });
      }
      data.assetId = id;
      data.contentUrl = asset.contentUrl;
      data.mimeType = asset.mimeType;
    }
    return {
      id: `node-${index}`,
      type,
      position: { x: 100 + (index % columns) * 290, y: 140 + Math.floor(index / columns) * 225 },
      width: 240,
      height: 174,
      data,
    };
  });
  stats.edgeCount = edges.length;
  stats.assetCount = assets.length;

  function serve(request, response) {
    if (!request.url?.startsWith('/')) return false;
    const url = URL.parse(request.url, origin);
    if (url?.origin !== origin) return false;
    const match = assetRoute.exec(url.pathname);
    if (!match) return false;
    const [, id, pathVersion, operation] = match;
    const media = assetsById.get(id);
    if (!media) return false;

    const method = request.method;
    const allowed = operation === 'access-url' ? ['POST'] : ['GET', 'HEAD'];
    if (!allowed.includes(method)) {
      response.setHeader('Allow', allowed.join(', '));
      sendJson(request, response, 405, { error: 'Method not allowed' });
      return true;
    }
    const queryVersion = url.searchParams.get('version');
    if (
      [pathVersion, queryVersion]
        .filter((value) => value != null)
        .some((value) => value !== String(version))
    ) {
      sendJson(request, response, 404, { error: 'Unknown asset version' });
      return true;
    }

    const { asset } = media;
    if (operation === 'access-url') {
      stats.accessUrlRequests++;
      sendAccessUrl(request, response, asset, media);
    } else if (operation === 'versions') {
      sendJson(request, response, 200, {
        versions: [
          {
            id: `${asset.id}-v${version}`,
            assetId: asset.id,
            version,
            sizeBytes: asset.sizeBytes,
            mimeType: asset.mimeType,
            contentUrl: asset.contentUrl,
            createdAt: versionCreatedAt,
          },
        ],
      });
    } else if (operation === 'content') {
      if (asset.mediaType === 'video') stats.videoContentRequests++;
      else stats.imageContentRequests++;
      if (method === 'GET' && request.headers.range) stats.rangeRequests++;
      sendMedia(request, response, media.content);
    } else if (operation === 'derivatives/thumbnail' && media.thumbnail) {
      stats.thumbnailRequests++;
      sendMedia(request, response, media.thumbnail);
    } else if (operation === 'derivatives/poster' && media.poster) {
      stats.posterRequests++;
      sendMedia(request, response, media.poster);
    } else {
      sendJson(request, response, 404, { error: 'Unknown asset derivative' });
    }
    return true;
  }

  return { canvas: { revision: 1, nodes, edges, groups: [] }, assets, serve, stats };
}
