import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readCanvasPatch } from './canvas-request.helpers';
import { expect, type Download, type Locator, type Page, type Route } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type { CanvasDocument } from '@multimodal-canvas/domain';

/** 固定 PC 场景：41 节点中的 36 张图片与 46 个资源卡片共享同一批资产。 */
export const scenario = { nodes: 41, imageNodes: 36, sidebarImages: 46, width: 1920, height: 1080 };
/** 每个浏览器上下文只使用这个不存在于真实服务的合成项目。 */
export const project = {
  id: 'image-thumbnail-cache-isolated',
  name: '缩略图隔离验收',
  createdAt: '2026-10-02T00:00:00.000Z',
  updatedAt: '2026-10-02T00:00:00.000Z',
};
/** 两版图像的原始字节及缩略字节；不包含外部素材。 */
export type ImageSet = { original: Buffer; thumbnail: Buffer }[];
/** 只记录路由与认证是否存在，不输出会话值。 */
export type MediaRequest = {
  kind: 'original' | 'thumbnail' | 'sign';
  assetId: string;
  version: number;
  path: string;
  bearer: boolean;
  cookie: boolean;
  signed: boolean;
  authorization?: {
    version?: number;
    disposition?: string;
    filename?: string;
    derivative?: string;
    playback?: string;
    mode?: string;
  };
};
/** 浏览器探针只保存可量化的图片状态，尺寸单位为自然像素。 */
export type ImageProbe = { src: string; width: number; height: number; complete: boolean };

/** 返回可复现的 SHA-256，供图像及两种下载路径的字节一致性检查。 */
export function sha256(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}
/** 资产编号固定宽度，避免字符串排序改变同场景布局。 */
export function assetId(index: number) {
  return `image-thumb-${String(index).padStart(3, '0')}`;
}
/** 文件名取服务端原文件名，而非缩略图或浏览器 Blob 名称。 */
export function filename(id: string, version: number) {
  return `原始-${id}-v${version}-3840x2160.png`;
}
/** 最后两张使用原始 /content；一张携带 latestVersion，一张覆盖真正无版本旧资产。 */
export function contentUrl(index: number, version = 1) {
  return `/v1/assets/${assetId(index)}${index === 44 || index === 45 ? '' : `/versions/${version}`}/content`;
}
/** 从空白页 Canvas 合成 4K 网格图及其 640x360 缩略图；版本颜色不同。 */
export async function createImages(page: Page): Promise<ImageSet> {
  const encoded = await page.evaluate(() =>
    [1, 2].map((version) => {
      const original = document.createElement('canvas');
      original.width = 3840;
      original.height = 2160;
      const ctx = original.getContext('2d');
      if (!ctx) throw new Error('浏览器缺少 Canvas 2D 支持');
      for (let y = 0; y < 2160; y += 24)
        for (let x = 0; x < 3840; x += 24) {
          const seed = (x * 37 + y * 73 + version * 109) % 360;
          ctx.fillStyle = `hsl(${seed} 65% 45%)`;
          ctx.fillRect(x, y, 24, 24);
        }
      ctx.fillStyle = version === 1 ? '#f4ad4b' : '#386de8';
      ctx.fillRect(1440, 780, 960, 600);
      ctx.fillStyle = '#ffffff';
      ctx.font = '120px sans-serif';
      ctx.fillText(`Synthetic v${version} 3840x2160`, 120, 240);
      const thumb = document.createElement('canvas');
      thumb.width = 640;
      thumb.height = 360;
      const small = thumb.getContext('2d');
      if (!small) throw new Error('浏览器缺少缩略 Canvas 支持');
      small.drawImage(original, 0, 0, 640, 360);
      return {
        original: original.toDataURL('image/png').split(',')[1]!,
        thumbnail: thumb.toDataURL('image/jpeg', 0.85).split(',')[1]!,
      };
    }),
  );
  return encoded.map((image) => ({
    original: Buffer.from(image.original, 'base64'),
    thumbnail: Buffer.from(image.thumbnail, 'base64'),
  }));
}
/** 对 JSON 合同执行路由响应，不连接真实 API。 */
async function json(route: Route, body: unknown) {
  await route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
}
/** 合成场景规模；可增加连线以验证按需内容不破坏端口。 */
type FixtureScale = Pick<typeof scenario, 'nodes' | 'imageNodes' | 'sidebarImages'> & {
  withEdges?: boolean;
  nativeDownloads?: boolean;
  positions?: boolean;
  prompt?: string;
  /** 自定义边优先于 withEdges；空数组表示显式无连线，不改变默认场景。 */
  edges?: CanvasDocument['edges'];
};

/** 创建指定规模的纯内存画布，不改变节点固定外框。 */
function makeCanvas(scale: FixtureScale = scenario): CanvasDocument {
  return {
    revision: 1,
    nodes: Array.from({ length: scale.nodes }, (_, index) => ({
      id: `thumb-node-${index}`,
      type: index < scale.imageNodes ? ('image' as const) : ('text' as const),
      position: { x: 90 + (index % 7) * 250, y: 110 + Math.floor(index / 7) * 190 },
      width: 220,
      height: 160,
      data: {
        label: `图片 ${String(index).padStart(2, '0')}`,
        mediaType: index < scale.imageNodes ? ('image' as const) : ('text' as const),
        mode: 'generate' as const,
        enabled: true,
        prompt: scale.prompt ?? 'Synthetic isolated thumbnail performance scene.',
        ...(index < scale.imageNodes
          ? { assetId: assetId(index), mimeType: 'image/png', contentUrl: contentUrl(index) }
          : {}),
      },
    })),
    edges:
      scale.edges ??
      (scale.withEdges
        ? Array.from({ length: Math.max(0, scale.imageNodes - 7) }, (_, index) => ({
            id: `thumb-edge-${index}`,
            sourceNodeId: `thumb-node-${index}`,
            targetNodeId: `thumb-node-${index + 7}`,
            sourceHandle: 'output:image',
            targetHandle: 'input:content',
            order: 0,
          }))
        : []),
  };
}
/**
 * 安装拒绝默认放行的内存 API：仅合成画布 PATCH 和 access-url POST 被接受。
 * @param baseURL 独立本机 Vite 地址；8080、非本机地址与缺少端口立即拒绝。
 * @returns 请求计数、错误、合成原图、版本切换入口；不会写真实项目或调用 Provider。
 */
export async function installFixture(
  page: Page,
  baseURL: string | undefined,
  options: Partial<FixtureScale> = {},
) {
  const scale = { ...scenario, ...options };
  page.setDefaultTimeout(15000);
  if (!baseURL) throw new Error('缺少隔离 Vite baseURL');
  const origin = new URL(baseURL);
  if (
    origin.protocol !== 'http:' ||
    origin.username ||
    origin.password ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname) ||
    !origin.port ||
    origin.port === '8080'
  )
    throw new Error('缩略图回归只允许独立本地端口，禁止访问真实 8080 项目');
  // 常规 pnpm dev 使用 localhost:3000；显式同源 Vite 测量同时支持当前 baseURL。
  const apiBase = process.env.VITE_API_BASE_URL ?? 'http://localhost:3000';
  const configuredApi = new URL(apiBase || origin.origin);
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(configuredApi.hostname) ||
    configuredApi.port === '8080'
  )
    throw new Error('缩略图 fixture 禁止真实或外部 API origin');
  const images = await createImages(page);
  const requests: MediaRequest[] = [];
  const errors: string[] = [];
  const token = `synthetic-thumbnail-${randomBytes(16).toString('hex')}`;
  const grants = new Map<
    string,
    { path: string; assetId: string; version: number; filename?: string }
  >();
  const versions = new Map<string, number>();
  let canvas = makeCanvas(scale);
  let canvasWrites = 0;
  const positionWrites: Array<{
    revision: number;
    positions: { id: string; x: number; y: number }[];
  }> = [];
  let blockedRequests = 0;
  let pageOrigin = origin.origin;
  if (options.nativeDownloads) {
    const server = createServer((request, response) => {
      const match = /^([^?]+)\?access_token=(synthetic-attachment-[0-9a-f]{32})$/.exec(
        request.url ?? '',
      );
      const grant = match ? grants.get(match[2]!) : undefined;
      const bytes = grant && images[grant.version - 1]?.original;
      if (
        request.method !== 'GET' ||
        request.headers.host !== new URL(pageOrigin).host ||
        !grant?.filename ||
        match?.[1] !== grant.path ||
        !bytes
      ) {
        blockedRequests += 1;
        errors.push(`阻止原生下载入口上的未授权请求：${request.method}`);
        response.writeHead(404).end();
        return;
      }
      requests.push({
        kind: 'original',
        assetId: grant.assetId,
        version: grant.version,
        path: grant.path,
        bearer: request.headers.authorization === `Bearer ${token}`,
        cookie: (request.headers.cookie ?? '').includes(`synthetic-thumbnail-session=${token}`),
        signed: true,
      });
      response.writeHead(200, {
        'cache-control': 'no-store',
        'content-type': 'image/png',
        'content-length': bytes.byteLength,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(grant.filename)}`,
      });
      response.end(bytes);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const closeServer = () => {
      server.close();
      server.closeAllConnections();
    };
    page.once('close', closeServer);
    if (page.isClosed()) closeServer();
    const address = server.address();
    if (!address || typeof address === 'string') {
      closeServer();
      throw new Error('无法获取原生下载夹具端口');
    }
    pageOrigin = `http://127.0.0.1:${address.port}`;
  }
  const allowedApiOrigins = new Set(
    options.nativeDownloads ? [pageOrigin] : [origin.origin, configuredApi.origin],
  );
  if (options.nativeDownloads) {
    await page.routeWebSocket('**/*', (socket) => {
      const url = new URL(socket.url());
      if (url.host === new URL(pageOrigin).host && url.pathname === '/') {
        socket.send(JSON.stringify({ type: 'connected' }));
      } else {
        blockedRequests += 1;
        errors.push(`阻止非 fixture WebSocket：${url.origin}${url.pathname}`);
        socket.close({ code: 1008, reason: 'Undeclared test connection' });
      }
    });
  }
  const user = {
    id: 'thumbnail-fixture-user',
    email: 'thumbnail@example.test',
    role: 'admin',
    createdAt: project.createdAt,
  };
  await page.context().addCookies(
    [...allowedApiOrigins].map((url) => ({
      name: 'synthetic-thumbnail-session',
      value: token,
      url,
      httpOnly: true,
      sameSite: 'Lax' as const,
    })),
  );
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.addInitScript(
    ({ user }) => {
      localStorage.setItem(
        'multimodal-canvas:auth-session',
        JSON.stringify({
          user,
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
        }),
      );
    },
    { user },
  );
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (!path.startsWith('/v1/')) {
      if (url.origin === pageOrigin && ['GET', 'HEAD'].includes(method)) {
        if (!options.nativeDownloads) return route.continue();
        const target = new URL(origin.origin);
        target.pathname = path;
        target.search = url.search;
        const response = await route.fetch({ url: target.toString(), maxRedirects: 0 });
        if ([301, 302, 303, 307, 308].includes(response.status())) {
          blockedRequests += 1;
          errors.push(`阻止 Vite 重定向：${method} ${path}`);
          return route.abort('blockedbyclient');
        }
        return route.fulfill({ response });
      }
      blockedRequests += 1;
      errors.push(`阻止外部请求：${method} ${url.origin}${path}`);
      return route.abort('blockedbyclient');
    }
    if (!allowedApiOrigins.has(url.origin)) {
      blockedRequests += 1;
      errors.push(`阻止非fixture API origin：${url.origin}${path}`);
      return route.abort('blockedbyclient');
    }
    if (
      (method === 'GET' && path === '/v1/account/newapi') ||
      (method === 'POST' && path === '/v1/account/newapi/sync')
    )
      return json(route, { account: { status: 'active', groups: [], credits: 120 } });
    const media =
      /^\/v1\/assets\/(image-thumb-\d+)(?:\/versions\/(\d+))?\/(content|derivatives\/thumbnail|access-url)$/.exec(
        path,
      );
    const canvasPath = `/v1/projects/${project.id}/canvas`;
    if (
      !['GET', 'HEAD'].includes(method) &&
      !(method === 'PATCH' && path === canvasPath) &&
      !(scale.positions && method === 'PATCH' && path === canvasPath + '/positions') &&
      !(method === 'POST' && media?.[3] === 'access-url')
    ) {
      blockedRequests += 1;
      errors.push(`阻止写请求：${method} ${path}`);
      return route.fulfill({ status: 405, body: '隔离测试禁止生成、上传和真实数据写入' });
    }
    if (media) {
      const id = media[1]!;
      const body =
        method === 'POST'
          ? (request.postDataJSON() as NonNullable<MediaRequest['authorization']>)
          : {};
      const version = Number(media[2] ?? body.version ?? versions.get(id) ?? 1);
      const kind =
        media[3] === 'access-url' ? 'sign' : media[3] === 'content' ? 'original' : 'thumbnail';
      const headers = await request.allHeaders();
      const bearer = headers.authorization === `Bearer ${token}`;
      const cookie = (headers.cookie ?? '').includes(`synthetic-thumbnail-session=${token}`);
      const accessToken = url.searchParams.get('access_token');
      const grant = accessToken === null ? undefined : grants.get(accessToken);
      const signed = grant?.path === path;
      if (options.nativeDownloads && kind === 'original' && grant?.filename && signed)
        return route.continue();
      requests.push({
        kind,
        assetId: id,
        version,
        path,
        bearer,
        cookie,
        signed,
        ...(kind === 'sign' ? { authorization: body } : {}),
      });
      if ((accessToken !== null && !signed) || (!bearer && !cookie && !signed)) {
        errors.push(`${kind} 未通过隔离会话认证：${path}`);
        return route.fulfill({ status: 401, body: 'fixture authorization required' });
      }
      if (kind === 'sign') {
        if (
          body.disposition === 'attachment' &&
          (!body.filename?.trim() || body.derivative !== undefined || body.playback !== undefined)
        ) {
          errors.push(`无效的下载授权：${path}`);
          return route.fulfill({ status: 400, body: 'invalid asset access URL request' });
        }
        if (!Number.isInteger(version) || !images[version - 1]) {
          errors.push(`未声明授权版本：${version}`);
          return route.fulfill({ status: 404 });
        }
        const contentPath = `/v1/assets/${id}${body.version !== undefined ? `/versions/${body.version}` : ''}/${body.derivative ? `derivatives/${body.derivative}` : 'content'}`;
        const grantId = `synthetic-attachment-${randomBytes(16).toString('hex')}`;
        grants.set(grantId, {
          path: contentPath,
          assetId: id,
          version,
          ...(body.disposition === 'attachment' ? { filename: body.filename } : {}),
        });
        return json(route, {
          url: `${contentPath}?access_token=${grantId}`,
        });
      }
      const image = images[version - 1];
      if (!image) {
        errors.push(`未声明图片版本：${version}`);
        return route.fulfill({ status: 404 });
      }
      return route.fulfill({
        contentType: kind === 'thumbnail' ? 'image/jpeg' : 'image/png',
        body: kind === 'thumbnail' ? image.thumbnail : image.original,
        headers: {
          'cache-control': 'no-store',
          'X-Original-Width': '3840',
          'X-Original-Height': '2160',
          'content-disposition': `${grant?.filename ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(grant?.filename ?? filename(id, version))}`,
        },
      });
    }
    if (path === '/v1/auth/me') return json(route, { user });
    if (path === '/v1/projects') return json(route, { projects: [project] });
    if (path === `/v1/projects/${project.id}`) return json(route, { project });
    if (scale.positions && path === canvasPath + '/positions' && method === 'PATCH') {
      const patch = request.postDataJSON() as (typeof positionWrites)[number];
      if (patch.revision !== canvas.revision)
        return route.fulfill({ status: 409, json: { revision: canvas.revision } });
      positionWrites.push(patch);
      for (const { id, x, y } of patch.positions) {
        const node = canvas.nodes.find((item) => item.id === id);
        if (!node) throw new Error('坐标请求含未知节点');
        node.position = { x, y };
      }
      canvas.revision += 1;
      return json(route, { revision: canvas.revision, updatedCount: patch.positions.length });
    }
    if (path === canvasPath) {
      if (scale.positions && method === 'GET')
        return route.fulfill({
          headers: {
            'x-canvas-positions': '1',
            'access-control-expose-headers': 'x-canvas-positions',
          },
          json: { canvas },
        });
      if (method === 'PATCH') {
        canvasWrites += 1;
        canvas = { ...readCanvasPatch(request), revision: canvas.revision + 1 };
      }
      return json(route, { canvas });
    }
    if (path.endsWith('/events'))
      return route.fulfill({ contentType: 'text/event-stream', body: ': synthetic ready\n\n' });
    if (path.endsWith('/models/defaults')) return json(route, { defaults: {} });
    if (path.endsWith('/runs')) return json(route, { runs: [] });
    if (path.endsWith('/reverse-prompts')) return json(route, { analysis: null });
    if (path.endsWith('/request-prompts')) return json(route, { records: [] });
    if (path === '/v1/assets')
      return json(route, {
        assets: Array.from({ length: scale.sidebarImages }, (_, index) => ({
          id: assetId(index),
          name: `素材 ${String(index).padStart(2, '0')}`,
          mediaType: 'image',
          mimeType: 'image/png',
          sizeBytes: images[(versions.get(assetId(index)) ?? 1) - 1]!.original.byteLength,
          status: 'ready',
          ...(index === 45 ? {} : { latestVersion: versions.get(assetId(index)) ?? 1 }),
          contentUrl: contentUrl(index, versions.get(assetId(index)) ?? 1),
          tags: [],
        })),
      });
    if (path === '/v1/settings/ai')
      return json(route, { settings: { defaultModels: {}, timeoutMs: 900000 } });
    if (path === '/v1/models') return json(route, { models: [] });
    if (path === '/v1/prompt-skills') return json(route, { skills: [] });
    errors.push(`未声明接口：${method} ${path}`);
    return route.fulfill({ status: 404, body: '未声明的隔离测试接口' });
  });
  return {
    pageOrigin,
    images,
    requests,
    errors,
    counts: () => ({ canvasWrites, blockedRequests }),
    positionWrites,
    canvas: () => structuredClone(canvas),
    /** 切换合成资产版本，下一次项目装载仍复用当前浏览器模块中的缓存。 */
    setVersion(index: number, version: number) {
      versions.set(assetId(index), version);
      const node = canvas.nodes[index];
      if (node) node.data.contentUrl = contentUrl(index, version);
      canvas.revision += 1;
    },
  };
}
/** 将测试所需的完整图片节点和侧栏全部等待到解码完成。 */
export async function openScenario(page: Page, origin?: string) {
  await page.goto(`${origin ?? ''}/projects/${project.id}`);
  await expect(page.locator('.react-flow__node')).toHaveCount(scenario.nodes, { timeout: 90000 });
  await expect(page.locator('.flow-node-preview img')).toHaveCount(scenario.imageNodes, {
    timeout: 60000,
  });
  const panel = page.getByRole('complementary', { name: '项目资源', exact: true });
  const list = panel.getByRole('region', { name: '资源列表', exact: true });
  if (!(await list.isVisible())) {
    const allResources = panel
      .getByRole('navigation', { name: '资源类型', exact: true })
      .getByRole('button', { name: '全部资源', exact: true });
    if (await allResources.isVisible()) await allResources.click();
    else await panel.getByRole('button', { name: '展开资源栏', exact: true }).click();
  }
  await expect(list).toBeVisible();
  // 侧栏使用可见性懒加载；逐张滚入视口，再按原有标准确认所有缩略图解码完成。
  const cards = list.locator('.asset-card');
  await expect(cards).toHaveCount(scenario.sidebarImages);
  for (const card of await cards.all()) {
    await card.scrollIntoViewIfNeeded();
    await expect(card.locator('img')).toHaveCount(1);
  }
  await cards.first().scrollIntoViewIfNeeded();
  await expect
    .poll(
      async () =>
        (await imageProbes(page.locator('.flow-node-preview img, .asset-card img'))).filter(
          (image) => image.complete && image.width > 0,
        ).length,
      { timeout: 60000 },
    )
    .toBe(82);
  // 基线的节点层可遮住右下角控件；使用其原生键盘行为完成准备，不修改层叠样式。
  const fit = page
    .getByTestId('rf__controls')
    .getByRole('button', { name: '自动适配缩放', exact: true });
  await fit.focus();
  await fit.press('Enter');
  await expect
    .poll(() =>
      page
        .locator('.react-flow__viewport')
        .evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).a),
    )
    .toBeLessThan(1);
  await settleFrames(page);
}
/** 等待两次绘制回调，避免只测到事件提交而未测到渲染结尾。 */
export async function settleFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}
/** 提取渲染元素实际解码尺寸，不读取业务元数据中的请求尺寸。 */
export async function imageProbes(locator: Locator): Promise<ImageProbe[]> {
  return locator.evaluateAll((elements) =>
    elements.map((element) => {
      const image = element as HTMLImageElement;
      return {
        src: image.currentSrc,
        width: image.naturalWidth,
        height: image.naturalHeight,
        complete: image.complete,
      };
    }),
  );
}
/** 校验下载的文件名、原始字节与 SHA-256；图片用例可额外校验 PNG 尺寸。 */
export async function inspectDownload(
  download: Download,
  expected: Buffer,
  expectedName: string,
  expectedPngSize?: { width: number; height: number },
) {
  expect(download.suggestedFilename()).toBe(expectedName);
  expect(await download.failure()).toBeNull();
  const path = await download.path();
  expect(path).not.toBeNull();
  const bytes = await readFile(path!);
  expect(bytes.equals(expected), `下载字节与原件不符（${bytes.length} / ${expected.length}）`).toBe(
    true,
  );
  const hash = sha256(bytes);
  expect(hash).toBe(sha256(expected));
  let dimensions: { width: number; height: number } | undefined;
  if (expectedPngSize) {
    expect(bytes.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
    dimensions = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    expect(dimensions).toEqual(expectedPngSize);
  }
  return {
    filename: download.suggestedFilename(),
    bytes: bytes.byteLength,
    sha256: hash,
    ...dimensions,
  };
}
/** 统计路由侧的真实请求次数；每键多出的请求单列，不把 82 个 img 当 82 个独立资产。 */
export function requestSummary(requests: MediaRequest[]) {
  const thumbnails = requests.filter((item) => item.kind === 'thumbnail');
  const keys: Record<string, number> = {};
  for (const item of thumbnails) {
    const key = `${item.assetId}:v${item.version}`;
    keys[key] = (keys[key] ?? 0) + 1;
  }
  return {
    originalRequests: requests.filter((item) => item.kind === 'original').length,
    signingRequests: requests.filter((item) => item.kind === 'sign').length,
    thumbnailRequests: thumbnails.length,
    duplicateThumbnailRequests: Object.values(keys).reduce(
      (sum, count) => sum + Math.max(0, count - 1),
      0,
    ),
    thumbnailKeys: keys,
    missingThumbnailAuthentication: thumbnails.filter((item) => !item.bearer && !item.cookie)
      .length,
  };
}
/** 返回毫秒分布及原始样本；本函数不换算或声称 FPS。 */
export function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: values.length,
    medianMs: sorted[Math.floor(sorted.length / 2)] ?? null,
    p95Ms: sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? null,
    samplesMs: values,
  };
}
