import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { MemoryAssetStore } from './assets';
import { ASSET_SHARE_TTL_MS, verifyAssetShareToken } from './asset-shares';
import { TestAuthContext } from './fixtures/auth-session';
import { buildApp } from './fixtures/test-app';
import { MemoryProjectStore } from './projects';
import { MemoryRunService } from './runs';

const apps: FastifyInstance[] = [];
const clients: Client[] = [];
const shareSecret = 'synthetic-agent-share-secret';
const firstBytes = Buffer.from('synthetic-first-version');
const secondBytes = Buffer.from('synthetic-second-version');

beforeEach(() => {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('API_JWT_SECRET', 'synthetic-agent-share-jwt');
  vi.stubEnv('API_AUTH_TOKEN', '');
  vi.stubEnv('ASSET_ACCESS_URL_SECRET', shareSecret);
  vi.stubEnv('CANVAS_WEB_URL', 'http://localhost:8080');
  vi.stubEnv('WORKER_PROVIDER', 'mock');
  vi.stubEnv('CORS_ORIGIN', '');
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** 分享测试只用内存与合成字节；SDK 用随机回环端口，不访问业务存储或生成接口。 */
async function fixture() {
  const context = new TestAuthContext();
  const session = await context.session({ email: 'share-owner@example.test' });
  const otherSession = await context.session({ email: 'share-other@example.test' });
  const ownerId = session.user.id;
  const headers = { authorization: `Bearer ${session.accessToken}` };
  const projectStore = new MemoryProjectStore();
  const assetStore = new MemoryAssetStore();
  const runService = new MemoryRunService();
  const project = await projectStore.create({ name: 'synthetic-share-project' }, { ownerId });
  const otherProject = await projectStore.create({ name: 'synthetic-other-project' }, { ownerId });
  const asset = await assetStore.create({
    name: 'synthetic.png',
    mediaType: 'image',
    mimeType: 'image/png',
    content: firstBytes,
    ownerId,
    projectId: project.id,
  });
  const app = buildApp({
    logger: false,
    ...context.appOptions,
    projectStore,
    assetStore,
    runService,
  });
  apps.push(app);
  const projectPath = `/v1/projects/${project.id}`;
  const issued = await app.inject({
    method: 'POST',
    url: `${projectPath}/agent-connections`,
    headers,
    payload: { allowGeneration: false },
  });
  expect(issued.statusCode).toBe(201);
  const connection = issued.json<{ token: string; mcpPath: string }>();
  const agentHeaders = { authorization: `Bearer ${connection.token}` };
  return {
    app,
    context,
    session,
    otherSession,
    headers,
    agentHeaders,
    project,
    projectPath,
    otherProject,
    assetStore,
    projectStore,
    runService,
    asset,
    connection,
    share(assetId = asset.id, version: string | number = 1, payload: Record<string, unknown> = {}) {
      return app.inject({
        method: 'POST',
        url: `${projectPath}/agent-assets/${encodeURIComponent(assetId)}/versions/${version}/share`,
        headers: agentHeaders,
        payload,
      });
    },
    async sdk(urlConnection = false) {
      let path = connection.mcpPath;
      if (urlConnection) {
        const issuedUrl = await app.inject({
          method: 'POST',
          url: `${projectPath}/agent-url-connections`,
          headers,
          payload: { allowGeneration: false },
        });
        expect(issuedUrl.statusCode).toBe(201);
        path = issuedUrl.json<{ connection: { mcpPath: string } }>().connection.mcpPath;
      }
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const client = new Client({ name: 'synthetic-share-client', version: '1.0.0' });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(path, address),
          urlConnection ? undefined : { requestInit: { headers: agentHeaders } },
        ),
      );
      return client;
    },
  };
}

function shareToken(url: string): string {
  return new URLSearchParams(new URL(url).hash.slice(1)).get('token')!;
}

describe('Agent 固定素材链接交付', () => {
  it.each([false, true])(
    'SDK 分享仅返回文本和链接，不读取图片字节或启动生成（URL连接=%s）',
    async (urlConnection) => {
      const f = await fixture();
      const client = await f.sdk(urlConnection);
      const get = vi.spyOn(f.assetStore, 'get');
      const read = vi.spyOn(f.assetStore, 'getVersionContent');
      const thumbnail = vi.spyOn(f.assetStore, 'getDerivative');
      const generate = vi.spyOn(f.runService, 'create');
      const result = await client.callTool({
        name: 'create_asset_share_link',
        arguments: { assetId: f.asset.id, version: 1 },
      });
      expect(result.isError).not.toBe(true);
      expect((result.content as Array<{ type: string }>).map((block) => block.type)).toEqual([
        'text',
      ]);
      expect(result.structuredContent).toMatchObject({
        assetId: f.asset.id,
        version: 1,
        mediaType: 'image',
        mimeType: 'image/png',
        sizeBytes: firstBytes.byteLength,
      });
      const value = result.structuredContent as { url: string; expiresAt: string };
      expect(value.url).toMatch(/^http:\/\/localhost:8080\/share#token=/);
      expect(value.url).not.toContain(f.connection.token);
      expect(value.url).not.toContain(f.session.accessToken);
      expect(value.url).not.toContain('connection=');
      expect(verifyAssetShareToken(shareToken(value.url), shareSecret)).toMatchObject({
        assetId: f.asset.id,
        ownerId: f.session.user.id,
        version: 1,
        expiresAt: Date.parse(value.expiresAt),
      });
      expect(Date.parse(value.expiresAt) - Date.now()).toBeGreaterThan(ASSET_SHARE_TTL_MS - 10_000);
      expect(get).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(thumbnail).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
      expect((await f.projectStore.getCanvas(f.project.id))?.revision).toBe(0);
    },
  );

  it('服务器地址采用部署配置，忽略请求 Host 和 forwarded 头；链接仍读取指定旧版本', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CANVAS_WEB_URL', 'https://canvas.example.test:8443');
    const f = await fixture();
    await f.assetStore.createVersion(f.asset.id, { content: secondBytes });
    const response = await f.app.inject({
      method: 'POST',
      url: `${f.projectPath}/agent-assets/${f.asset.id}/versions/1/share`,
      headers: {
        ...f.agentHeaders,
        host: 'untrusted.example',
        'x-forwarded-host': 'untrusted.example',
        'x-forwarded-proto': 'http',
      },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const link = response.json<{ url: string; version: number; sizeBytes: number }>();
    expect(new URL(link.url).origin).toBe('https://canvas.example.test:8443');
    expect(link).toMatchObject({ version: 1, sizeBytes: firstBytes.byteLength });
    const token = shareToken(link.url);
    const metadata = await f.app.inject({
      method: 'GET',
      url: `/v1/asset-shares?token=${encodeURIComponent(token)}`,
    });
    expect(metadata.statusCode).toBe(200);
    const content = await f.app.inject({
      method: 'GET',
      url: metadata.json<{ asset: { contentUrl: string } }>().asset.contentUrl,
    });
    expect(content.statusCode).toBe(200);
    expect(content.rawPayload).toEqual(firstBytes);
    await f.assetStore.setArchived(f.asset.id, true);
    expect(
      (
        await f.app.inject({
          method: 'GET',
          url: `/v1/asset-shares?token=${encodeURIComponent(token)}`,
        })
      ).statusCode,
    ).toBe(404);
  });

  it('仅允许当前项目素材和当前画布已绑定的本人个人素材', async () => {
    const f = await fixture();
    const personal = await f.assetStore.create({
      name: 'personal.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: firstBytes,
      ownerId: f.session.user.id,
    });
    const elsewhere = await f.assetStore.create({
      name: 'other-project.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: firstBytes,
      ownerId: f.session.user.id,
      projectId: f.otherProject.id,
    });
    const foreign = await f.assetStore.create({
      name: 'other-owner.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: firstBytes,
      ownerId: f.otherSession.user.id,
    });
    expect((await f.share(personal.id)).statusCode).toBe(404);
    expect((await f.share(elsewhere.id)).statusCode).toBe(404);
    expect((await f.share(foreign.id)).statusCode).toBe(404);
    const canvas = (await f.projectStore.getCanvas(f.project.id))!;
    await f.projectStore.updateCanvas(f.project.id, {
      ...canvas,
      nodes: [personal, foreign, elsewhere].map((asset) => ({
        id: asset.id,
        type: 'image',
        position: { x: 0, y: 0 },
        data: { label: 'synthetic-source', mediaType: 'image', mode: 'source', assetId: asset.id },
      })),
    });
    expect((await f.share(personal.id)).statusCode).toBe(200);
    expect((await f.share(foreign.id)).statusCode).toBe(404);
    expect((await f.share(elsewhere.id)).statusCode).toBe(404);
    expect(
      (
        await f.app.inject({
          method: 'POST',
          url: `/v1/projects/${f.otherProject.id}/agent-assets/${f.asset.id}/versions/1/share`,
          headers: f.agentHeaders,
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await f.app.inject({
          method: 'POST',
          url: `/v1/assets/${f.asset.id}/share`,
          headers: f.agentHeaders,
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
  });

  it('版本、源文件和请求体不合法时拒绝，配置异常不能回退到猜测地址', async () => {
    const f = await fixture();
    expect((await f.share(f.asset.id, 2)).statusCode).toBe(404);
    expect((await f.share(f.asset.id, '0')).statusCode).toBe(400);
    expect((await f.share(f.asset.id, '9007199254740992')).statusCode).toBe(400);
    expect((await f.share(f.asset.id, 1, { webUrl: 'https://untrusted.example' })).statusCode).toBe(
      400,
    );
    vi.spyOn(f.assetStore, 'hasContent').mockResolvedValueOnce(false);
    expect((await f.share()).statusCode).toBe(404);
    await f.assetStore.setArchived(f.asset.id, true);
    expect((await f.share()).statusCode).toBe(404);
  });

  it.each([
    '',
    'https://user:password@canvas.example.test',
    'https://canvas.example.test?token=bad',
  ])('生产地址配置无效时不生成链接（%s）', async (webUrl) => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CANVAS_WEB_URL', webUrl);
    const f = await fixture();
    const response = await f.share();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ code: 'asset_sharing_unavailable' });
    expect(response.body).not.toContain('password@');
    expect(response.body).not.toContain('token=bad');
  });

  it('MCP 拒绝额外URL、缺失版本和不安全版本参数', async () => {
    const f = await fixture();
    const client = await f.sdk();
    for (const args of [
      { assetId: f.asset.id },
      { assetId: f.asset.id, version: 1, url: 'https://untrusted.example' },
      { assetId: f.asset.id, version: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      await expect(
        client.callTool({ name: 'create_asset_share_link', arguments: args }),
      ).rejects.toMatchObject({ code: -32602 });
    }
  });
});
