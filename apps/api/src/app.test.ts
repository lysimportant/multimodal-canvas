import { MemoryAiSettingsStore } from './fixtures/memory-ai-settings';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { MemoryAssetStore } from './assets';
import { buildApp } from './fixtures/test-app';
import { MemoryAuthStore } from './auth-store';
import { MemoryProjectStore } from './projects';
import { type ModelCatalogEntry } from './settings';
import { MemoryRunService, createRunSnapshot } from './runs';
import { type ProjectRunChangeCursor } from './run-persistence';
import { MemoryWebhookEventStore } from './webhooks';
import { TestAuthContext, issueTestSession } from './fixtures/auth-session';
import { ExecutionError } from '@multimodal-canvas/execution';

const appSettingsStore = new MemoryAiSettingsStore('app-test-model-catalog');
const appModelRefreshedAt = new Date().toISOString();
appSettingsStore.replaceModels([
  {
    id: 'text-model',
    name: 'Text model',
    mediaTypes: ['text'],
    refreshedAt: appModelRefreshedAt,
  },
  {
    id: 'video-model',
    name: 'Video model',
    mediaTypes: ['video'],
    refreshedAt: appModelRefreshedAt,
  },
  {
    id: 'image-node-model',
    name: 'Image node model',
    mediaTypes: ['image'],
    refreshedAt: appModelRefreshedAt,
  },
  {
    id: 'image-special',
    name: 'Image special',
    mediaTypes: ['image'],
    refreshedAt: appModelRefreshedAt,
  },
]);
const appRunService = new MemoryRunService();
const appAssetStore = new MemoryAssetStore();
const app = buildApp({
  logger: false,
  assetStore: appAssetStore,
  settingsStore: appSettingsStore,
  runService: appRunService,
});

afterAll(async () => app.close());

describe('health endpoint', () => {
  it('reports that the API is available', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', service: 'api' });
  });
});

describe('project management endpoints', () => {
  it('renames, archives, lists, and restores a project without losing it', async () => {
    const projectApp = buildApp({ logger: false, projectStore: new MemoryProjectStore() });
    try {
      const created = await projectApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Draft project' },
      });
      expect(created.statusCode).toBe(201);
      const projectId = created.json().project.id as string;

      const renamed = await projectApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}`,
        payload: { name: 'Final project' },
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json().project).toMatchObject({ id: projectId, name: 'Final project' });

      const archived = await projectApp.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/archive`,
      });
      expect(archived.statusCode).toBe(200);
      expect(archived.json().project).toMatchObject({
        id: projectId,
        name: 'Final project',
        archivedAt: expect.any(String),
      });

      const defaultList = await projectApp.inject({ method: 'GET', url: '/v1/projects' });
      expect(defaultList.statusCode).toBe(200);
      expect(defaultList.json().projects).toEqual([]);

      const archivedList = await projectApp.inject({
        method: 'GET',
        url: '/v1/projects?includeArchived=true',
      });
      expect(archivedList.statusCode).toBe(200);
      expect(archivedList.json().projects).toMatchObject([
        { id: projectId, name: 'Final project', archivedAt: expect.any(String) },
      ]);

      const restored = await projectApp.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/restore`,
      });
      expect(restored.statusCode).toBe(200);
      expect(restored.json().project).toMatchObject({ id: projectId, name: 'Final project' });
      expect(restored.json().project.archivedAt).toBeUndefined();

      const restoredList = await projectApp.inject({ method: 'GET', url: '/v1/projects' });
      expect(restoredList.json().projects).toMatchObject([
        { id: projectId, name: 'Final project' },
      ]);

      const deleted = await projectApp.inject({
        method: 'DELETE',
        url: `/v1/projects/${projectId}`,
      });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json()).toEqual({ deleted: true, projectId });
      expect(
        (await projectApp.inject({ method: 'GET', url: '/v1/projects' })).json().projects,
      ).toEqual([]);
      expect(
        (await projectApp.inject({ method: 'GET', url: `/v1/projects/${projectId}` })).statusCode,
      ).toBe(404);
      expect(
        (await projectApp.inject({ method: 'DELETE', url: `/v1/projects/${projectId}` }))
          .statusCode,
      ).toBe(404);
    } finally {
      await projectApp.close();
    }
  });

  it('reuses a hidden workbench container without exposing it in /v1/projects', async () => {
    const projectApp = buildApp({ logger: false, projectStore: new MemoryProjectStore() });
    try {
      const reservedCreate = await projectApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: '__lovetv_workbench_internal__' },
      });
      expect(reservedCreate.statusCode).toBe(400);

      const first = await projectApp.inject({ method: 'POST', url: '/v1/workbench/project' });
      expect(first.statusCode).toBe(200);
      const { projectId, canvas } = first.json();
      expect(projectId).toBeTruthy();
      expect(canvas).toMatchObject({ revision: 0, nodes: [], edges: [] });

      const second = await projectApp.inject({ method: 'POST', url: '/v1/workbench/project' });
      expect(second.statusCode).toBe(200);
      expect(second.json().projectId).toBe(projectId);

      const list = await projectApp.inject({
        method: 'GET',
        url: '/v1/projects?includeArchived=true',
      });
      expect(list.statusCode).toBe(200);
      expect(list.json().projects).toEqual([]);

      const allProjects = await projectApp.inject({
        method: 'GET',
        url: '/v1/projects?includeArchived=true&includeInternal=true',
      });
      expect(allProjects.json().projects).toMatchObject([{ id: projectId }]);

      const deleteInternal = await projectApp.inject({
        method: 'DELETE',
        url: `/v1/projects/${projectId}`,
      });
      expect(deleteInternal.statusCode).toBe(404);
    } finally {
      await projectApp.close();
    }
  });

  it('rejects blank project names when creating or renaming', async () => {
    const projectApp = buildApp({ logger: false, projectStore: new MemoryProjectStore() });
    try {
      const create = await projectApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: '   ' },
      });
      expect(create.statusCode).toBe(400);

      const project = await projectApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Keep this name' },
      });
      const rename = await projectApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${project.json().project.id}`,
        payload: { name: '' },
      });
      expect(rename.statusCode).toBe(400);
    } finally {
      await projectApp.close();
    }
  });
});

describe('OpenAPI endpoint', () => {
  it('publishes the documented retry and credential routes', async () => {
    const response = await app.inject({ method: 'GET', url: '/documentation/json' });

    expect(response.statusCode).toBe(200);
    expect(response.json().info.title).toBe('LoveTV API');
    expect(response.json().paths['/v1/runs/{runId}/retry']).toBeDefined();
    expect(response.json().paths['/v1/runs/{runId}/video-preview'].post.responses).toMatchObject({
      '200': expect.any(Object),
      '401': expect.any(Object),
      '404': expect.any(Object),
    });
    expect(response.json().paths['/v1/runs/{runId}/recover'].post.requestBody).toMatchObject({
      required: true,
      content: {
        'application/json': {
          schema: {
            required: ['retrieveOnly'],
            properties: { retrieveOnly: { const: true } },
          },
        },
      },
    });
    expect(response.json().paths['/v1/projects/{projectId}/runs']).toBeDefined();
    expect(
      response.json().paths['/v1/projects/{projectId}/canvas'].get.responses['200'].headers,
    ).toMatchObject({
      'x-canvas-body-limit-bytes': { schema: { type: 'integer', minimum: 1 } },
      'X-Server-Time': expect.any(Object),
    });
    expect(
      response.json().paths['/v1/nodes/{nodeId}/runs'].post.requestBody.content['application/json']
        .schema.properties,
    ).toMatchObject({
      canvasRevision: { type: 'integer', minimum: 0 },
      idempotencyKey: { type: 'string' },
    });
    expect(response.json().paths['/v1/projects/{projectId}/models/defaults']).toBeDefined();
    expect(response.json().paths['/v1/settings/ai'].get.responses).toMatchObject({
      '200': expect.any(Object),
      '403': expect.any(Object),
    });
    expect(response.json().paths['/v1/settings/ai'].patch.responses).toMatchObject({
      '200': expect.any(Object),
      '400': expect.any(Object),
      '403': expect.any(Object),
      '404': expect.any(Object),
    });
    expect(response.json().paths['/v1/auth/newapi/start'].get).toBeDefined();
    expect(response.json().paths['/v1/account/newapi/sync'].post).toBeDefined();
    expect(response.json().paths['/v1/admin/resource-owners/{id}'].get).toBeDefined();
    expect(response.json().paths['/v1/auth/login']).toBeUndefined();
    expect(response.json().paths['/v1/settings/ai/credentials']).toBeUndefined();
    expect(response.json().paths['/v1/runs/{runId/retry}']).toBeUndefined();

    // 请求提示词只通过摘要列表 + 按需读取暴露，两者都必须被文档化。
    expect(
      response.json().paths['/v1/runs/{runId}/request-prompts'].get.responses['200'],
    ).toBeDefined();
    expect(response.json().paths['/v1/runs/{runId}/request-prompts/{recordId}'].get).toBeDefined();
    expect(
      response.json().components.schemas.RunRequestPromptSummary.properties.parts,
    ).toBeUndefined();
    expect(
      response.json().components.schemas.RunRequestPromptRecord.properties.parts,
    ).toBeDefined();

    const runSchema = response.json().components.schemas.Run;
    expect(runSchema.additionalProperties).toBe(false);
    expect(runSchema.properties.providerJob).toBeUndefined();
    expect(runSchema.properties.platformJobId).toMatchObject({ type: 'string' });
    expect(runSchema.required).not.toContain('videoProgress');
    expect(runSchema.properties.videoProgress).toMatchObject({
      required: ['stage'],
      additionalProperties: false,
      properties: {
        stage: { enum: ['submitted', 'queued', 'running', 'completed'] },
        percent: { type: 'number', minimum: 0, maximum: 100 },
      },
    });
    expect(runSchema.properties.nodeTimings).toMatchObject({
      type: 'object',
      additionalProperties: { additionalProperties: false },
    });
    expect(runSchema.properties.snapshot).toMatchObject({
      required: ['canvasRevision', 'inputCount', 'inputs'],
      additionalProperties: false,
    });
    expect(runSchema.properties.result).toMatchObject({ additionalProperties: false });
  });

  it('documents project attribution as optional for direct upload completion', async () => {
    const response = await app.inject({ method: 'GET', url: '/documentation/json' });

    expect(response.statusCode).toBe(200);
    const { paths, components } = response.json();
    const completion = paths['/v1/assets/uploads/complete'].post;
    const init = components.schemas.UploadInitialization;
    expect(init.required).not.toContain('inlineCompletion');
    expect(init.properties.inlineCompletion.type).toBe('boolean');
    const put = paths['/v1/assets/uploads/{uploadId}'].put;
    expect(put.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'complete',
          in: 'query',
          schema: { type: 'string', enum: ['personal', 'project'] },
        }),
        expect.objectContaining({ name: 'projectId', in: 'query' }),
      ]),
    );
    expect(put.responses['201'].content).toEqual(completion.responses['201'].content);
    expect(put.responses['204'].description).toContain('POST');
    expect(put.responses['409']).toBeDefined();
    expect(completion.requestBody.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/UploadCompletion',
    });
    expect(completion.responses['404'].description).toBe('Upload not found or project unavailable');
    const schema = components.schemas.UploadCompletion;
    expect(schema.required).not.toContain('projectId');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.projectId).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 512,
      pattern: '\\S',
      description: expect.stringContaining('personal asset'),
    });
  });
});

describe('AI settings endpoints', () => {
  it('读取安全设置视图且不返回合成 Key', async () => {
    const store = new MemoryAiSettingsStore('safe-settings-view');
    store.update({
      baseUrl: 'https://newapi.example.test/v1',
      apiKey: 'synthetic-settings-secret',
    });
    const settingsApp = buildApp({ logger: false, settingsStore: store });
    try {
      const response = await settingsApp.inject({ method: 'GET', url: '/v1/settings/ai' });

      expect(response.statusCode).toBe(200);
      expect(response.json().settings).toMatchObject({
        configured: true,
        timeoutMs: 900_000,
        defaultModels: {},
      });
      expect(response.body).not.toContain('synthetic-settings-secret');
    } finally {
      await settingsApp.close();
    }
  });

  it('只接受模型默认和超时，并拒绝手工地址、Key 与激活字段', async () => {
    const store = new MemoryAiSettingsStore('preference-only-settings');
    store.update({
      baseUrl: 'https://newapi.example.test/v1',
      apiKey: 'synthetic-preference-key',
    });
    const credential = store.listCredentials()[0]!;
    store.replaceModels(
      [
        {
          id: 'text-model',
          name: 'Text model',
          mediaTypes: ['text'],
          refreshedAt: appModelRefreshedAt,
        },
      ],
      credential.id,
    );
    const settingsApp = buildApp({ logger: false, settingsStore: store });
    try {
      const updated = await settingsApp.inject({
        method: 'PATCH',
        url: '/v1/settings/ai',
        payload: {
          defaultModels: {
            text: { modelAlias: 'text-model', credentialId: credential.id },
          },
          timeoutMs: 1_200_000,
        },
      });

      expect(updated.statusCode).toBe(200);
      expect(updated.json()).toEqual({
        settings: expect.objectContaining({
          defaultModels: {
            text: { modelAlias: 'text-model', credentialId: credential.id },
          },
          timeoutMs: 1_200_000,
        }),
      });

      for (const payload of [
        { baseUrl: 'https://manual.example.test/v1' },
        { apiKey: 'manual-key' },
        { activate: false },
      ]) {
        const rejected = await settingsApp.inject({
          method: 'PATCH',
          url: '/v1/settings/ai',
          payload,
        });
        expect(rejected.statusCode).toBe(400);
        expect(rejected.json()).toEqual({ error: 'invalid AI settings' });
      }

      const current = await settingsApp.inject({ method: 'GET', url: '/v1/settings/ai' });
      expect(current.json().settings).toMatchObject({
        defaultModels: {
          text: { modelAlias: 'text-model', credentialId: credential.id },
        },
        timeoutMs: 1_200_000,
      });
    } finally {
      await settingsApp.close();
    }
  });
});
describe('asset endpoints', () => {
  it('starts with an empty asset collection', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/assets' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ assets: [], total: 0, page: 1, pageSize: 50 });
  });

  it('filters, paginates, and scopes asset search results to the authenticated owner', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', '');
    vi.stubEnv('API_JWT_SECRET', 'asset-list-query-secret');
    const assetStore = new MemoryAssetStore();
    const authStore = new MemoryAuthStore();
    const mail = new TestAuthContext();
    const listApp = buildApp({ logger: false, assetStore, ...mail.appOptions });
    try {
      const register = async (email: string) => {
        const response = await issueTestSession(listApp, mail, {
          email,
          password: 'strong-password-123',
        });
        expect(response.statusCode).toBe(200);
        return response.json() as { accessToken: string; user: { id: string } };
      };
      const owner = await register('asset-list-owner@example.test');
      const other = await register('asset-list-other@example.test');

      await assetStore.create({
        ownerId: owner.user.id,
        name: 'hero-one.png',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('one'),
        tags: ['Hero', 'Reference'],
      });
      await assetStore.create({
        ownerId: owner.user.id,
        name: 'hero-two.png',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('two'),
        tags: ['hero', 'Reference'],
      });
      const archived = await assetStore.create({
        ownerId: owner.user.id,
        name: 'hero-archived.png',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('archived'),
        tags: ['hero', 'Reference'],
      });
      await assetStore.setArchived(archived.id, true, { ownerId: owner.user.id });
      await assetStore.create({
        ownerId: other.user.id,
        name: 'hero-other.png',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('other'),
        tags: ['hero', 'Reference'],
      });

      const headers = { authorization: `Bearer ${owner.accessToken}` };
      const firstPage = await listApp.inject({
        method: 'GET',
        url: '/v1/assets?query=hero&mediaType=image&status=ready&tags=HERO,reference&page=1&pageSize=1',
        headers,
      });
      expect(firstPage.statusCode).toBe(200);
      expect(firstPage.json()).toMatchObject({ total: 2, page: 1, pageSize: 1 });
      expect(firstPage.json().assets).toHaveLength(1);
      expect(firstPage.json().assets[0].name).toBe('hero-one.png');

      const secondPage = await listApp.inject({
        method: 'GET',
        url: '/v1/assets?query=hero&mediaType=image&status=ready&tags=hero&Page=ignored&page=2&pageSize=1',
        headers,
      });
      expect(secondPage.statusCode).toBe(200);
      expect(secondPage.json()).toMatchObject({ total: 2, page: 2, pageSize: 1 });
      expect(secondPage.json().assets).toHaveLength(1);
      expect(secondPage.json().assets[0].name).toBe('hero-two.png');

      const archivedResults = await listApp.inject({
        method: 'GET',
        url: '/v1/assets?status=archived&mediaType=image',
        headers,
      });
      expect(archivedResults.statusCode).toBe(200);
      expect(archivedResults.json()).toMatchObject({ total: 1, page: 1, pageSize: 50 });
      expect(archivedResults.json().assets[0].name).toBe('hero-archived.png');

      expect(
        (
          await listApp.inject({
            method: 'GET',
            url: '/v1/assets',
            headers: { authorization: `Bearer ${other.accessToken}` },
          })
        ).json().total,
      ).toBe(1);
      expect(
        (await listApp.inject({ method: 'GET', url: '/v1/assets?mediaType=invalid', headers }))
          .statusCode,
      ).toBe(400);
      expect(
        (await listApp.inject({ method: 'GET', url: '/v1/assets?page=0', headers })).statusCode,
      ).toBe(400);
    } finally {
      await listApp.close();
      vi.unstubAllEnvs();
    }
  });

  it('limits project-scoped asset search to the selected project plus personal resources', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', '');
    vi.stubEnv('API_JWT_SECRET', 'asset-project-scope-secret');
    const assetStore = new MemoryAssetStore();
    const projectStore = new MemoryProjectStore();
    const authStore = new MemoryAuthStore();
    const mail = new TestAuthContext();
    const listApp = buildApp({
      logger: false,
      assetStore,
      projectStore,
      ...mail.appOptions,
    });
    try {
      const register = async (email: string) => {
        const response = await issueTestSession(listApp, mail, {
          email,
          password: 'strong-password-123',
        });
        expect(response.statusCode).toBe(200);
        return response.json() as { accessToken: string; user: { id: string } };
      };
      const owner = await register('asset-project-owner@example.test');
      const other = await register('asset-project-other@example.test');
      const createProject = async (name: string, accessToken: string) => {
        const response = await listApp.inject({
          method: 'POST',
          url: '/v1/projects',
          headers: { authorization: `Bearer ${accessToken}` },
          payload: { name },
        });
        expect(response.statusCode).toBe(201);
        return response.json().project as { id: string };
      };
      const ownerProject = await createProject('Owner project', owner.accessToken);
      const otherProject = await createProject('Other project', other.accessToken);

      const createAsset = (input: { name: string; projectId?: string; ownerId?: string }) =>
        assetStore.create({
          ...input,
          mediaType: 'image',
          mimeType: 'image/png',
          content: Buffer.from(input.name),
        });
      await createAsset({ name: 'project-only.png', projectId: ownerProject.id });
      await createAsset({ name: 'personal.png', ownerId: owner.user.id });
      await createAsset({
        name: 'other-project.png',
        projectId: otherProject.id,
        ownerId: other.user.id,
      });

      const scoped = await listApp.inject({
        method: 'GET',
        url: `/v1/assets?projectId=${encodeURIComponent(ownerProject.id)}`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
      });
      expect(scoped.statusCode).toBe(200);
      expect(scoped.json().total).toBe(2);
      expect(scoped.json().assets.map((asset: { name: string }) => asset.name)).toEqual(
        expect.arrayContaining(['project-only.png', 'personal.png']),
      );
      expect(scoped.json().assets.map((asset: { name: string }) => asset.name)).not.toContain(
        'other-project.png',
      );

      const forbiddenProject = await listApp.inject({
        method: 'GET',
        url: `/v1/assets?projectId=${encodeURIComponent(otherProject.id)}`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
      });
      expect(forbiddenProject.statusCode).toBe(404);
    } finally {
      await listApp.close();
      vi.unstubAllEnvs();
    }
  });

  it('returns the current asset version in an explicit field and legacy metadata', async () => {
    const assetStore = new MemoryAssetStore();
    const listApp = buildApp({ logger: false, assetStore });
    try {
      const created = await assetStore.create({
        name: 'versioned-reference.png',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('version-one'),
      });
      await assetStore.createVersion(created.id, { content: Buffer.from('version-two') });

      const response = await listApp.inject({ method: 'GET', url: '/v1/assets' });
      expect(response.statusCode).toBe(200);
      expect(response.json().assets).toEqual([
        expect.objectContaining({
          id: created.id,
          latestVersion: 2,
          metadata: expect.objectContaining({ version: 2 }),
        }),
      ]);
    } finally {
      await listApp.close();
    }
  });

  it('uploads an asset and serves its original content', async () => {
    const boundary = 'asset-test-boundary';
    const content = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="reference.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const upload = await app.inject({
      method: 'POST',
      url: '/v1/assets/uploads',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });

    expect(upload.statusCode).toBe(201);
    const uploadedAsset = upload.json().asset;
    expect(uploadedAsset).toMatchObject({
      name: 'reference.png',
      mediaType: 'image',
      mimeType: 'image/png',
      sizeBytes: content.byteLength,
      status: 'ready',
    });

    const contentResponse = await app.inject({
      method: 'GET',
      url: uploadedAsset.contentUrl,
    });

    expect(contentResponse.statusCode).toBe(200);
    expect(contentResponse.headers['content-type']).toContain('image/png');
    expect(contentResponse.rawPayload).toEqual(content);
  });

  it('stores and serves generated media derivatives through the asset boundary', async () => {
    const derivativeApp = buildApp({
      logger: false,
      mediaDerivativeGenerator: {
        generate: async () => [
          { kind: 'thumbnail', mimeType: 'image/jpeg', content: Buffer.from('thumbnail') },
        ],
      },
    });
    try {
      const boundary = 'derivative-boundary';
      const payload = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\nContent-Type: image/png\r\n\r\nimage\r\n--${boundary}--\r\n`,
      );
      const upload = await derivativeApp.inject({
        method: 'POST',
        url: '/v1/assets/uploads',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload,
      });
      expect(upload.statusCode).toBe(201);
      const asset = upload.json().asset;
      expect(asset.metadata.derivatives.thumbnail).toMatchObject({
        mimeType: 'image/jpeg',
        contentUrl: `/v1/assets/${asset.id}/derivatives/thumbnail`,
      });
      const derivative = await derivativeApp.inject({
        method: 'GET',
        url: asset.metadata.derivatives.thumbnail.contentUrl,
      });
      expect(derivative.statusCode).toBe(200);
      expect(derivative.headers['content-type']).toContain('image/jpeg');
      expect(derivative.rawPayload).toEqual(Buffer.from('thumbnail'));
    } finally {
      await derivativeApp.close();
    }
  });

  it('rejects unsupported uploads', async () => {
    const boundary = 'unsupported-asset-boundary';
    const payload = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="archive.zip"\r\nContent-Type: application/zip\r\n\r\narchive\r\n--${boundary}--\r\n`,
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/assets/uploads',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });

    expect(response.statusCode).toBe(415);
    expect(response.json()).toEqual({ error: 'unsupported media type' });
  });

  it('updates, archives, restores, and searches assets without deleting content', async () => {
    const boundary = 'lifecycle-boundary';
    const payload = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="reference.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--${boundary}--\r\n`,
    );
    const upload = await app.inject({
      method: 'POST',
      url: '/v1/assets/uploads',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload,
    });
    const asset = upload.json().asset;

    const update = await app.inject({
      method: 'PATCH',
      url: `/v1/assets/${asset.id}`,
      payload: { name: 'prompt.txt', tags: ['prompt', 'draft'] },
    });
    expect(update.statusCode).toBe(200);
    expect(update.json().asset).toMatchObject({ name: 'prompt.txt', tags: ['prompt', 'draft'] });

    const search = await app.inject({ method: 'GET', url: '/v1/assets?query=draft' });
    expect(search.json().assets).toHaveLength(1);

    const archive = await app.inject({ method: 'POST', url: `/v1/assets/${asset.id}/archive` });
    expect(archive.statusCode).toBe(200);
    expect(archive.json().asset.status).toBe('archived');
    expect(
      (await app.inject({ method: 'GET', url: '/v1/assets?status=ready' }))
        .json()
        .assets.some((item: { id: string }) => item.id === asset.id),
    ).toBe(false);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/assets?status=archived' }))
        .json()
        .assets.some((item: { id: string }) => item.id === asset.id),
    ).toBe(true);

    const restore = await app.inject({ method: 'POST', url: `/v1/assets/${asset.id}/restore` });
    expect(restore.json().asset.status).toBe('ready');
    const content = await app.inject({ method: 'GET', url: `/v1/assets/${asset.id}/content` });
    expect(content.rawPayload.toString()).toBe('hello');
  });

  it('batch-deletes unique assets in the current owner scope without exposing other owners', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', '');
    vi.stubEnv('API_JWT_SECRET', 'asset-batch-delete-secret');
    const assetStore = new MemoryAssetStore();
    const mail = new TestAuthContext();
    const scopedApp = buildApp({ logger: false, assetStore, ...mail.appOptions });
    try {
      const register = async (email: string) => {
        const response = await issueTestSession(scopedApp, mail, {
          email,
          password: 'strong-password-123',
        });
        expect(response.statusCode).toBe(200);
        return response.json() as { accessToken: string; user: { id: string } };
      };
      const owner = await register('asset-delete-owner@example.test');
      const other = await register('asset-delete-other@example.test');
      const createAsset = (ownerId: string, name: string) =>
        assetStore.create({
          ownerId,
          name,
          mediaType: 'text',
          mimeType: 'text/plain',
          content: Buffer.from(name),
        });
      const first = await createAsset(owner.user.id, 'first.txt');
      const second = await createAsset(owner.user.id, 'second.txt');
      const inaccessible = await createAsset(other.user.id, 'other.txt');

      const response = await scopedApp.inject({
        method: 'POST',
        url: '/v1/assets/batch-delete',
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: {
          assetIds: [first.id, inaccessible.id, 'missing-asset', first.id, second.id],
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        deletedAssetIds: [first.id, second.id],
        missingAssetIds: [inaccessible.id, 'missing-asset'],
      });
      expect(await assetStore.get(first.id, { ownerId: owner.user.id })).toBeUndefined();
      expect(await assetStore.get(second.id, { ownerId: owner.user.id })).toBeUndefined();
      expect(await assetStore.get(inaccessible.id, { ownerId: other.user.id })).toBeDefined();
    } finally {
      await scopedApp.close();
      vi.unstubAllEnvs();
    }
  });

  it('filters out personal assets when GET /v1/assets uses scope=project', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', '');
    vi.stubEnv('API_JWT_SECRET', 'asset-scope-project-secret');
    const assetStore = new MemoryAssetStore();
    const projectStore = new MemoryProjectStore();
    const mail = new TestAuthContext();
    const scopedApp = buildApp({ logger: false, assetStore, projectStore, ...mail.appOptions });
    try {
      const sessionRes = await issueTestSession(scopedApp, mail, {
        email: 'scope-project-owner@example.test',
        password: 'strong-password-123',
      });
      expect(sessionRes.statusCode).toBe(200);
      const owner = sessionRes.json() as { accessToken: string; user: { id: string } };
      const project = await projectStore.create(
        { name: 'Scoped Project' },
        { ownerId: owner.user.id },
      );
      const projectAsset = await assetStore.create({
        ownerId: owner.user.id,
        projectId: project.id,
        name: 'proj.txt',
        mediaType: 'text',
        mimeType: 'text/plain',
        content: Buffer.from('proj'),
      });
      const personalAsset = await assetStore.create({
        ownerId: owner.user.id,
        name: 'personal.txt',
        mediaType: 'text',
        mimeType: 'text/plain',
        content: Buffer.from('personal'),
      });

      const allRes = await scopedApp.inject({
        method: 'GET',
        url: `/v1/assets?projectId=${encodeURIComponent(project.id)}`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
      });
      expect(allRes.statusCode).toBe(200);
      expect(
        (allRes.json() as { assets: Array<{ id: string }> }).assets.map((a) => a.id).sort(),
      ).toEqual([personalAsset.id, projectAsset.id].sort());

      const onlyProjectRes = await scopedApp.inject({
        method: 'GET',
        url: `/v1/assets?projectId=${encodeURIComponent(project.id)}&scope=project`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
      });
      expect(onlyProjectRes.statusCode).toBe(200);
      expect(
        (onlyProjectRes.json() as { assets: Array<{ id: string }> }).assets.map((a) => a.id),
      ).toEqual([projectAsset.id]);
    } finally {
      await scopedApp.close();
      vi.unstubAllEnvs();
    }
  });

  it('validates batch-delete payloads before deleting assets', async () => {
    const empty = await app.inject({
      method: 'POST',
      url: '/v1/assets/batch-delete',
      payload: { assetIds: [] },
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toEqual({ error: 'invalid asset batch delete' });

    const oversized = await app.inject({
      method: 'POST',
      url: '/v1/assets/batch-delete',
      payload: { assetIds: Array.from({ length: 501 }, (_, index) => `asset-${index}`) },
    });
    expect(oversized.statusCode).toBe(400);
    expect(oversized.json()).toEqual({ error: 'invalid asset batch delete' });
  });

  it('supports an integrity-checked direct upload session', async () => {
    const content = Buffer.from('direct upload payload');
    const digest = createHash('sha256').update(content).digest('hex');
    const init = await app.inject({
      method: 'POST',
      url: '/v1/assets/uploads/init',
      payload: {
        name: 'direct.txt',
        mimeType: 'text/plain',
        sizeBytes: content.byteLength,
        sha256: digest,
        tags: ['direct'],
      },
    });
    expect(init.statusCode).toBe(201);
    const upload = init.json();

    const put = await app.inject({
      method: 'PUT',
      url: upload.uploadUrl,
      headers: { 'content-type': 'application/octet-stream' },
      payload: content,
    });
    expect(put.statusCode).toBe(204);

    const complete = await app.inject({
      method: 'POST',
      url: upload.completeUrl,
      payload: {
        uploadId: upload.uploadId,
        name: 'direct.txt',
        mimeType: 'text/plain',
        sizeBytes: content.byteLength,
        sha256: digest,
      },
    });
    expect(complete.statusCode).toBe(201);
    const { asset } = complete.json();
    expect(asset).toMatchObject({
      name: 'direct.txt',
      mediaType: 'text',
      sha256: digest,
      tags: ['direct'],
    });
    expect(await appAssetStore.getOwnership(asset.id)).toMatchObject({ projectId: null });
  });

  it('completes a direct upload in an owned project and isolates it from other projects', async () => {
    vi.stubEnv('API_JWT_SECRET', 'project-upload-test-secret');
    const auth = new TestAuthContext();
    const assetStore = new MemoryAssetStore();
    const projectStore = new MemoryProjectStore();
    const scopedApp = buildApp({ logger: false, assetStore, projectStore, ...auth.appOptions });
    try {
      const owner = await auth.session({ email: 'upload-owner@example.test' });
      const other = await auth.session({ email: 'other-upload-owner@example.test' });
      const scope = { ownerId: owner.user.id };
      const headers = { authorization: `Bearer ${owner.accessToken}` };
      const project = await projectStore.create({ name: 'Upload target' }, scope);
      const unrelated = await projectStore.create({ name: 'Unrelated project' }, scope);
      const forbidden = await projectStore.create(
        { name: 'Another owner project' },
        { ownerId: other.user.id },
      );
      const content = Buffer.from('project upload payload');
      const metadata = {
        name: 'project-upload.txt',
        mimeType: 'text/plain',
        sizeBytes: content.byteLength,
        sha256: createHash('sha256').update(content).digest('hex'),
      };
      const init = await scopedApp.inject({
        method: 'POST',
        url: '/v1/assets/uploads/init',
        headers,
        payload: metadata,
      });
      expect(init.statusCode).toBe(201);
      const upload = init.json();
      const put = await scopedApp.inject({
        method: 'PUT',
        url: upload.uploadUrl,
        headers: { ...headers, 'content-type': 'application/octet-stream' },
        payload: content,
      });
      expect(put.statusCode).toBe(204);

      const complete = (projectId: string) =>
        scopedApp.inject({
          method: 'POST',
          url: upload.completeUrl,
          headers,
          payload: { uploadId: upload.uploadId, ...metadata, projectId },
        });
      expect((await complete('  ')).statusCode).toBe(400);
      for (const projectId of [forbidden.id, '00000000-0000-4000-8000-000000000000']) {
        const response = await complete(projectId);
        expect(response.statusCode).toBe(404);
        expect(response.json()).toEqual({ error: 'project not found' });
      }
      expect(await assetStore.count()).toBe(0);

      const response = await complete(project.id);
      expect(response.statusCode).toBe(201);
      const { asset } = response.json();
      expect(await assetStore.getOwnership(asset.id)).toEqual({ ...scope, projectId: project.id });

      const list = (projectId: string) =>
        scopedApp.inject({
          method: 'GET',
          url: `/v1/assets?projectId=${encodeURIComponent(projectId)}&scope=project`,
          headers,
        });
      const owned = await list(project.id);
      expect(owned.statusCode).toBe(200);
      expect(owned.json()).toMatchObject({ assets: [{ id: asset.id }], total: 1 });
      const isolated = await list(unrelated.id);
      expect(isolated.statusCode).toBe(200);
      expect(isolated.json()).toMatchObject({ assets: [], total: 0 });
    } finally {
      await scopedApp.close();
      vi.unstubAllEnvs();
    }
  });

  it('rejects direct upload bytes whose digest differs from initialization', async () => {
    const content = Buffer.from('expected');
    const init = await app.inject({
      method: 'POST',
      url: '/v1/assets/uploads/init',
      payload: {
        name: 'mismatch.txt',
        mimeType: 'text/plain',
        sizeBytes: content.byteLength,
        sha256: createHash('sha256').update(content).digest('hex'),
      },
    });
    const upload = init.json();
    const put = await app.inject({
      method: 'PUT',
      url: upload.uploadUrl,
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('tampered'),
    });
    expect(put.statusCode).toBe(400);
    expect(put.json().error).toContain('SHA-256');
  });

  it('issues short-lived signed content URLs and rejects tampering or expiry', async () => {
    const signedApp = buildApp({ logger: false });
    try {
      const boundary = 'signed-url-boundary';
      const upload = await signedApp.inject({
        method: 'POST',
        url: '/v1/assets/uploads',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="signed.txt"\r\nContent-Type: text/plain\r\n\r\nsigned payload\r\n--${boundary}--\r\n`,
        ),
      });
      const asset = upload.json().asset;
      const issued = await signedApp.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        payload: { expiresInSeconds: 30 },
      });
      expect(issued.statusCode).toBe(200);
      const signedUrl = issued.json().url as string;
      expect(signedUrl).toContain('access_token=');
      expect(
        (await signedApp.inject({ method: 'GET', url: signedUrl })).rawPayload.toString(),
      ).toBe('signed payload');

      const tampered = signedUrl.replace(/access_token=([^&])/, 'access_token=x$1');
      expect((await signedApp.inject({ method: 'GET', url: tampered })).statusCode).toBe(401);

      vi.useFakeTimers();
      vi.setSystemTime(new Date(Date.now() + 31_000));
      try {
        expect((await signedApp.inject({ method: 'GET', url: signedUrl })).statusCode).toBe(401);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await signedApp.close();
    }
  });

  it('does not allow a different authenticated user to mint or use an asset URL', async () => {
    vi.stubEnv('API_JWT_SECRET', 'asset-url-test-secret');
    vi.stubEnv('API_AUTH_TOKEN', '');
    const mail = new TestAuthContext();
    const scopedApp = buildApp({ logger: false, ...mail.appOptions });
    try {
      const register = async (email: string) => {
        const response = await issueTestSession(scopedApp, mail, {
          email,
          password: 'strong-password-123',
        });
        return response.json().accessToken as string;
      };
      const firstToken = await register('signed-first@example.com');
      const secondToken = await register('signed-second@example.com');
      const boundary = 'scoped-signed-url-boundary';
      const upload = await scopedApp.inject({
        method: 'POST',
        url: '/v1/assets/uploads',
        headers: {
          authorization: `Bearer ${firstToken}`,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="private.txt"\r\nContent-Type: text/plain\r\n\r\nprivate\r\n--${boundary}--\r\n`,
        ),
      });
      const asset = upload.json().asset;
      const forbiddenIssue = await scopedApp.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: { authorization: `Bearer ${secondToken}` },
      });
      expect(forbiddenIssue.statusCode).toBe(404);

      const issued = await scopedApp.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        headers: { authorization: `Bearer ${firstToken}` },
      });
      expect(issued.statusCode).toBe(200);
      expect(
        (await scopedApp.inject({ method: 'GET', url: issued.json().url })).rawPayload.toString(),
      ).toBe('private');
    } finally {
      await scopedApp.close();
      vi.unstubAllEnvs();
    }
  });

  it('issues scoped URLs for archived versions and media derivatives', async () => {
    const versionedStore = new MemoryAssetStore();
    const asset = await versionedStore.create({
      name: 'versioned.png',
      mediaType: 'image',
      mimeType: 'image/png',
      content: Buffer.from('current-image'),
      derivatives: {
        thumbnail: { mimeType: 'image/png', content: Buffer.from('thumbnail-image') },
      },
    });
    const version = await versionedStore.createVersion(asset.id, {
      content: Buffer.from('previous-image'),
      metadata: { source: 'test' },
    });
    expect(version?.version).toBe(2);

    const versionedApp = buildApp({ logger: false, assetStore: versionedStore });
    try {
      const issueVersion = await versionedApp.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        payload: { version: 2, expiresInSeconds: 60 },
      });
      expect(issueVersion.statusCode).toBe(200);
      const versionUrl = issueVersion.json().url as string;
      expect(
        (await versionedApp.inject({ method: 'GET', url: versionUrl })).rawPayload.toString(),
      ).toBe('previous-image');

      const issueDerivative = await versionedApp.inject({
        method: 'POST',
        url: `/v1/assets/${asset.id}/access-url`,
        payload: { derivative: 'thumbnail', expiresInSeconds: 60 },
      });
      expect(issueDerivative.statusCode).toBe(200);
      const derivativeUrl = issueDerivative.json().url as string;
      expect(
        (await versionedApp.inject({ method: 'GET', url: derivativeUrl })).rawPayload.toString(),
      ).toBe('thumbnail-image');
    } finally {
      await versionedApp.close();
    }
  });
});

describe('project and canvas endpoints', () => {
  it('lists project summaries in updated order', async () => {
    const projectStore = new MemoryProjectStore();
    const listApp = buildApp({ logger: false, projectStore });
    try {
      const first = await listApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'First project' },
      });
      const second = await listApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Second project' },
      });

      const response = await listApp.inject({ method: 'GET', url: '/v1/projects' });

      expect(response.statusCode).toBe(200);
      const projects = response.json().projects;
      expect(projects).toHaveLength(2);
      expect(projects.map((project: { id: string }) => project.id)).toEqual(
        expect.arrayContaining([first.json().project.id, second.json().project.id]),
      );
      expect(projects[0]).not.toHaveProperty('canvas');
      expect(projects).toEqual(
        [...projects].sort((left, right) => {
          const updatedOrder = right.updatedAt.localeCompare(left.updatedAt);
          return updatedOrder !== 0 ? updatedOrder : right.id.localeCompare(left.id);
        }),
      );
    } finally {
      await listApp.close();
    }
  });

  it('creates a project and saves its canvas with an incremented revision', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: { name: 'Storyboard' },
    });

    expect(create.statusCode).toBe(201);
    const project = create.json().project;
    expect(project).toMatchObject({ name: 'Storyboard' });

    const initial = await app.inject({
      method: 'GET',
      url: `/v1/projects/${project.id}/canvas`,
    });
    expect(initial.statusCode).toBe(200);
    expect(Number(initial.headers['x-canvas-body-limit-bytes'])).toBeGreaterThan(0);
    expect(initial.json().canvas).toEqual({ revision: 0, nodes: [], edges: [] });

    const save = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${project.id}/canvas`,
      payload: {
        revision: 0,
        nodes: [
          {
            id: 'node_prompt',
            type: 'text',
            position: { x: 40, y: 60 },
            data: { label: 'Prompt', mediaType: 'text', mode: 'source' },
          },
        ],
        edges: [],
      },
    });

    expect(save.statusCode).toBe(200);
    expect(save.json().canvas.revision).toBe(1);
    expect(save.json().canvas.nodes).toHaveLength(1);
  });

  it('rejects a stale canvas revision without overwriting the current canvas', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: { name: 'Revision test' },
    });
    const projectId = create.json().project.id;
    const canvas = { revision: 0, nodes: [], edges: [] };

    const firstSave = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${projectId}/canvas`,
      payload: canvas,
    });
    expect(firstSave.statusCode).toBe(200);

    const staleSave = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${projectId}/canvas`,
      payload: canvas,
    });
    expect(staleSave.statusCode).toBe(409);
    expect(staleSave.json()).toMatchObject({ revision: 1 });

    const current = await app.inject({
      method: 'GET',
      url: `/v1/projects/${projectId}/canvas`,
    });
    expect(current.json().canvas).toEqual({ revision: 1, nodes: [], edges: [] });
  });

  it('accepts gzip-compressed PATCH /canvas, rejects corrupt gzip and oversized decompressed body', async () => {
    const prevLimit = process.env.API_BODY_LIMIT_BYTES;
    process.env.API_BODY_LIMIT_BYTES = '4096';
    const gzipApp = buildApp({ logger: false });
    try {
      const create = await gzipApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Gzip canvas test' },
      });
      const projectId = create.json().project.id;
      const payload = {
        revision: 0,
        nodes: [
          {
            id: 'node_text',
            type: 'text',
            position: { x: 10, y: 20 },
            data: { label: 'Text', mediaType: 'text', mode: 'generate', prompt: 'hello gzip' },
          },
        ],
        edges: [],
      };
      const compressed = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
      const saved = await gzipApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': String(compressed.byteLength),
        },
        payload: compressed,
      });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().canvas).toMatchObject({ revision: 1, nodes: payload.nodes });

      const corrupt = Buffer.from('not-a-valid-gzip-stream', 'utf8');
      const badGzip = await gzipApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': String(corrupt.byteLength),
        },
        payload: corrupt,
      });
      expect(badGzip.statusCode).toBe(400);
      expect(badGzip.json()).toMatchObject({ code: 'invalid_content_encoding' });

      const oversized = {
        revision: 1,
        nodes: [
          {
            id: 'node_huge',
            type: 'text',
            position: { x: 0, y: 0 },
            data: {
              label: 'Huge',
              mediaType: 'text',
              mode: 'generate',
              prompt: 'a'.repeat(10_000),
            },
          },
        ],
        edges: [],
      };
      const oversizedGzip = gzipSync(Buffer.from(JSON.stringify(oversized), 'utf8'));
      expect(oversizedGzip.byteLength).toBeLessThan(4096);
      const tooLarge = await gzipApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': String(oversizedGzip.byteLength),
        },
        payload: oversizedGzip,
      });
      expect(tooLarge.statusCode).toBe(413);
      expect(tooLarge.json()).toMatchObject({ code: 'request_body_too_large' });
    } finally {
      if (prevLimit === undefined) delete process.env.API_BODY_LIMIT_BYTES;
      else process.env.API_BODY_LIMIT_BYTES = prevLimit;
      await gzipApp.close();
    }
  });

  it('deduplicates listVersions across repeated mentions and short-circuits stale 409 before mention checks', async () => {
    const projectStore = new MemoryProjectStore();
    const assetStore = new MemoryAssetStore();
    const listVersionsSpy = vi.spyOn(assetStore, 'listVersions');
    const getMetadataSpy = vi.spyOn(assetStore, 'getMetadata');
    const mentionApp = buildApp({ logger: false, projectStore, assetStore });
    try {
      const create = await mentionApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Mention cache test' },
      });
      const projectId = create.json().project.id;
      const asset = await assetStore.create({
        name: 'ref.png',
        mediaType: 'image',
        mimeType: 'image/png',
        content: Buffer.from('png-data'),
        projectId,
      });
      const mentionNode = (id: string) => ({
        id,
        type: 'video' as const,
        position: { x: 0, y: 0 },
        data: {
          label: id,
          mediaType: 'video' as const,
          mode: 'generate' as const,
          promptDocument: {
            version: 1 as const,
            blocks: [
              {
                type: 'mention' as const,
                mentionId: `m1_${id}`,
                assetId: asset.id,
                assetVersion: 1,
                mediaType: 'image' as const,
                label: 'ref.png',
              },
              {
                type: 'mention' as const,
                mentionId: `m2_${id}`,
                assetId: asset.id,
                assetVersion: 1,
                mediaType: 'image' as const,
                label: 'ref.png',
              },
            ],
          },
        },
      });
      listVersionsSpy.mockClear();
      getMetadataSpy.mockClear();

      const saved = await mentionApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [mentionNode('n1'), mentionNode('n2'), mentionNode('n3')],
          edges: [],
        },
      });
      expect(saved.statusCode).toBe(200);
      expect(listVersionsSpy).toHaveBeenCalledTimes(1);

      listVersionsSpy.mockClear();
      getMetadataSpy.mockClear();
      const stale = await mentionApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [mentionNode('n1')],
          edges: [],
        },
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ revision: 1 });
      expect(listVersionsSpy).not.toHaveBeenCalled();
      expect(getMetadataSpy).not.toHaveBeenCalled();
    } finally {
      await mentionApp.close();
    }
  });

  it('rejects an invalid canvas before it reaches the project store', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: { name: 'Validation test' },
    });
    const projectId = create.json().project.id;

    const response = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${projectId}/canvas`,
      payload: {
        revision: 0,
        nodes: [
          {
            id: 'node_audio',
            type: 'audio',
            position: { x: 0, y: 0 },
            data: { label: 'Audio', mediaType: 'audio', mode: 'source' },
          },
          {
            id: 'node_image',
            type: 'image',
            position: { x: 200, y: 0 },
            data: { label: 'Image', mediaType: 'image', mode: 'generate' },
          },
        ],
        edges: [
          {
            id: 'edge_invalid',
            sourceNodeId: 'node_audio',
            sourceHandle: 'output:audio',
            targetNodeId: 'node_image',
            targetHandle: 'input:style',
            order: 0,
          },
        ],
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error).toBe('invalid canvas');
  });
});

describe('workflow import HTTP contract', () => {
  /** 构造只包含一个文本节点的最小工作流导出文档。 */
  function workflowImportPayload(
    options: {
      nodeId?: string;
      projectId?: string;
      projectName?: string;
      canvasRevision?: number;
      promptBlocks?: Array<Record<string, unknown>>;
      modelDefaults?: Record<string, unknown>;
    } = {},
  ) {
    return {
      schemaVersion: 1,
      exportedAt: '2026-09-04T00:00:00.000Z',
      project: {
        id: options.projectId ?? 'project_source_import',
        name: options.projectName ?? 'Source workflow',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-02T00:00:00.000Z',
      },
      canvas: {
        revision: options.canvasRevision ?? 27,
        nodes: [
          {
            id: options.nodeId ?? 'node_imported_text',
            type: 'text',
            position: { x: 32, y: 48 },
            data: {
              label: 'Imported text',
              mediaType: 'text',
              mode: 'generate',
              ...(options.promptBlocks
                ? { promptDocument: { version: 1, blocks: options.promptBlocks } }
                : {}),
            },
          },
        ],
        edges: [],
      },
      ...(options.modelDefaults ? { modelDefaults: options.modelDefaults } : {}),
      runs: [],
      results: [],
    };
  }

  it('imports a direct workflow body without overwriting the target project identity', async () => {
    const projectStore = new MemoryProjectStore();
    const importApp = buildApp({ logger: false, projectStore });
    try {
      const created = await importApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Target project' },
      });
      const target = created.json().project as {
        id: string;
        name: string;
        createdAt: string;
      };
      const workflow = workflowImportPayload({
        nodeId: 'node_direct_import',
        projectId: 'project_source_direct',
        projectName: 'Source direct project',
      });

      const response = await importApp.inject({
        method: 'POST',
        url: `/v1/projects/${target.id}/import/workflow`,
        payload: { ...workflow, expectedRevision: 0 },
      });

      expect(response.statusCode).toBe(200);
      const importedNodeId = response.json().nodeIdMap.node_direct_import;
      expect(importedNodeId).not.toBe('node_direct_import');
      expect(response.json()).toMatchObject({
        workflow: {
          project: { id: 'project_source_direct', name: 'Source direct project' },
        },
        canvas: { revision: 1, nodes: [{ id: importedNodeId }] },
        issues: [],
      });
      const currentProject = await importApp.inject({
        method: 'GET',
        url: `/v1/projects/${target.id}`,
      });
      expect(currentProject.json().project).toMatchObject({
        id: target.id,
        name: target.name,
        createdAt: target.createdAt,
      });
      expect(currentProject.json().project.id).not.toBe(workflow.project.id);
    } finally {
      await importApp.close();
    }
  });

  it('imports a wrapped workflow with an expected target revision', async () => {
    const importApp = buildApp({ logger: false, projectStore: new MemoryProjectStore() });
    try {
      const created = await importApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Wrapped target' },
      });
      const projectId = created.json().project.id as string;
      const workflow = workflowImportPayload({
        nodeId: 'node_wrapped_import',
        canvasRevision: 91,
      });

      const response = await importApp.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/import/workflow`,
        payload: { workflow, expectedRevision: 0 },
      });

      expect(response.statusCode).toBe(200);
      const importedNodeId = response.json().nodeIdMap.node_wrapped_import;
      expect(importedNodeId).not.toBe('node_wrapped_import');
      expect(response.json()).toMatchObject({
        canvas: { revision: 1, nodes: [{ id: importedNodeId }] },
        issues: [],
      });
      const currentCanvas = await importApp.inject({
        method: 'GET',
        url: `/v1/projects/${projectId}/canvas`,
      });
      expect(currentCanvas.json().canvas).toMatchObject({
        revision: 1,
        nodes: [{ id: importedNodeId }],
      });
    } finally {
      await importApp.close();
    }
  });

  it('returns 409 for a stale revision without partially writing model defaults', async () => {
    const projectStore = new MemoryProjectStore();
    const settingsStore = new MemoryAiSettingsStore('workflow-import-revision-atomicity');
    settingsStore.replaceModels([
      {
        id: 'revision-image-model',
        name: 'Revision image model',
        mediaTypes: ['image'],
        refreshedAt: appModelRefreshedAt,
      },
      {
        id: 'revision-text-model',
        name: 'Revision text model',
        mediaTypes: ['text'],
        refreshedAt: appModelRefreshedAt,
      },
    ]);
    const importApp = buildApp({ logger: false, projectStore, settingsStore });
    try {
      const created = await importApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Revision target' },
      });
      const projectId = created.json().project.id as string;
      const saved = await importApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_current_before_conflict',
              type: 'text',
              position: { x: 0, y: 0 },
              data: { label: 'Current', mediaType: 'text', mode: 'generate' },
            },
          ],
          edges: [],
        },
      });
      expect(saved.statusCode).toBe(200);
      const defaults = await importApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/models/defaults`,
        payload: { image: 'revision-image-model' },
      });
      expect(defaults.statusCode).toBe(200);

      const response = await importApp.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/import/workflow`,
        payload: {
          workflow: workflowImportPayload({
            nodeId: 'node_must_not_replace_current',
            modelDefaults: { text: 'revision-text-model' },
          }),
          expectedRevision: 0,
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ code: 'revision_conflict', revision: 1 });
      const currentDefaults = await importApp.inject({
        method: 'GET',
        url: `/v1/projects/${projectId}/models/defaults`,
      });
      expect(currentDefaults.json()).toEqual({
        defaults: { image: 'revision-image-model' },
      });
      const currentCanvas = await importApp.inject({
        method: 'GET',
        url: `/v1/projects/${projectId}/canvas`,
      });
      expect(currentCanvas.json().canvas).toMatchObject({
        revision: 1,
        nodes: [{ id: 'node_current_before_conflict' }],
      });
    } finally {
      await importApp.close();
    }
  });

  it('persists one placeholder and issue for every missing mentioned resource', async () => {
    const assetStore = new MemoryAssetStore();
    const importApp = buildApp({
      logger: false,
      assetStore,
      projectStore: new MemoryProjectStore(),
    });
    try {
      const created = await importApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Missing resource target' },
      });
      const projectId = created.json().project.id as string;
      const workflow = workflowImportPayload({
        nodeId: 'node_missing_mentions',
        promptBlocks: [
          { type: 'text', text: '参考 ' },
          {
            type: 'mention',
            mentionId: 'mention_missing_image',
            assetId: 'asset_missing_image',
            label: '缺失图片',
            mediaType: 'image',
            assetVersion: 2,
            semanticRole: 'style',
          },
          { type: 'text', text: ' 和 ' },
          {
            type: 'mention',
            mentionId: 'mention_missing_audio',
            assetId: 'asset_missing_audio',
            label: '缺失音频',
            mediaType: 'audio',
            assetVersion: 1,
            binding: { entityName: '角色甲', semanticRole: 'characterVoice' },
          },
        ],
      });

      const response = await importApp.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/import/workflow`,
        payload: { ...workflow, expectedRevision: 0 },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'RESOURCE_MENTION_IMPORT_NOT_FOUND',
            nodeId: response.json().nodeIdMap.node_missing_mentions,
            mentionId: 'mention_missing_image',
            assetId: 'asset_missing_image',
            reason: 'not_found',
          }),
          expect.objectContaining({
            code: 'RESOURCE_MENTION_IMPORT_NOT_FOUND',
            nodeId: response.json().nodeIdMap.node_missing_mentions,
            mentionId: 'mention_missing_audio',
            assetId: 'asset_missing_audio',
            reason: 'not_found',
          }),
        ]),
      );
      expect(response.json().issues).toHaveLength(2);
      const importedBlocks = response.json().canvas.nodes[0].data.promptDocument.blocks as Array<
        Record<string, unknown>
      >;
      expect(importedBlocks.filter((block) => block.type === 'mention')).toMatchObject([
        {
          mentionId: 'mention_missing_image',
          assetId: 'asset_missing_image',
          placeholder: true,
          placeholderReason: 'not_found',
          semanticRole: 'style',
        },
        {
          mentionId: 'mention_missing_audio',
          assetId: 'asset_missing_audio',
          placeholder: true,
          placeholderReason: 'not_found',
          binding: { entityName: '角色甲', semanticRole: 'characterVoice' },
        },
      ]);
      expect(JSON.stringify(response.json().issues)).not.toMatch(/contentUrl|signedUrl|apiKey/i);

      const currentCanvas = await importApp.inject({
        method: 'GET',
        url: `/v1/projects/${projectId}/canvas`,
      });
      expect(
        currentCanvas
          .json()
          .canvas.nodes[0].data.promptDocument.blocks.filter(
            (block: { type: string }) => block.type === 'mention',
          ),
      ).toEqual(importedBlocks.filter((block) => block.type === 'mention'));
    } finally {
      await importApp.close();
    }
  });
});

describe('run request prompt endpoints', () => {
  it('serves summaries without prompt text and reads the full record on demand', async () => {
    const runService = new MemoryRunService({ stepDelayMs: 0 });
    const fullRecordId = '223e4567-e89b-42d3-a456-426614174050';
    const fullRecord = {
      schemaVersion: 1,
      runId: 'run_prompt_view',
      nodeId: 'node_prompt_view',
      attempt: 1,
      requestIdentity: 'POST /chat/completions#1',
      provider: 'newapi',
      modelAlias: 'text-model',
      mediaType: 'text' as const,
      format: 'messages' as const,
      parts: [{ order: 0, role: 'user' as const, text: '写一段开头' }],
      resources: [],
      sendStatus: 'sent' as const,
      createdAt: '2026-09-17T10:00:00.000Z',
    };
    const summary = {
      id: fullRecordId,
      runId: fullRecord.runId,
      nodeId: fullRecord.nodeId,
      attempt: 1,
      requestIdentity: fullRecord.requestIdentity,
      provider: 'newapi',
      modelAlias: 'text-model',
      mediaType: 'text' as const,
      format: 'messages' as const,
      sendStatus: 'sent' as const,
      partCount: 1,
      resourceCount: 0,
      createdAt: fullRecord.createdAt,
      summary: '一段开场白。',
    };
    const runPersistence = {
      upsertProviderJob: vi.fn(),
      updateRun: vi.fn(),
      listRequestPromptRecords: vi.fn(async () => [summary]),
      getRequestPromptRecord: vi.fn(async (_runId: string, recordId: string) =>
        recordId === fullRecordId ? fullRecord : undefined,
      ),
    };
    const app = buildApp({ logger: false, runService, runPersistence });
    const originalGet = runService.get.bind(runService);
    const nodeTimings = {
      node_prompt_view: {
        nodeId: 'node_prompt_view',
        queuedAt: '2026-09-17T10:00:00.100Z',
        startedAt: '2026-09-17T10:00:00.500Z',
        finishedAt: '2026-09-17T10:00:03.500Z',
        outcome: 'succeeded' as const,
      },
    };
    vi.spyOn(runService, 'get').mockImplementation(async (runId: string) => {
      const run = await originalGet(runId);
      return run ? { ...run, nodeTimings } : undefined;
    });

    try {
      const project = await app.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Prompt view' },
      });
      const projectId = project.json().project.id as string;
      await app.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_prompt_view',
              type: 'text',
              position: { x: 0, y: 0 },
              data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
            },
          ],
          edges: [],
        },
      });
      const submit = await app.inject({
        method: 'POST',
        url: '/v1/nodes/node_prompt_view/runs',
        payload: { projectId },
      });
      const runId = submit.json().run.id as string;

      const list = await app.inject({
        method: 'GET',
        url: `/v1/runs/${runId}/request-prompts`,
      });
      expect(list.statusCode).toBe(200);
      expect(list.json().records).toEqual([summary]);
      expect(list.body).not.toContain('写一段开头');

      const full = await app.inject({
        method: 'GET',
        url: `/v1/runs/${runId}/request-prompts/${fullRecordId}`,
      });
      expect(full.statusCode).toBe(200);
      expect(full.json().record).toMatchObject({
        nodeId: 'node_prompt_view',
        parts: [{ order: 0, role: 'user', text: '写一段开头' }],
      });

      const missing = await app.inject({
        method: 'GET',
        url: `/v1/runs/${runId}/request-prompts/323e4567-e89b-42d3-a456-426614174051`,
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: 'request prompt record not found' });

      // 运行读取接口返回节点时间，但不包含任何提示词正文。
      const run = await app.inject({ method: 'GET', url: `/v1/runs/${runId}` });
      expect(run.statusCode).toBe(200);
      expect(run.json().run.nodeTimings).toEqual(nodeTimings);
      expect(run.body).not.toContain('写一段开头');

      const unknownRun = await app.inject({
        method: 'GET',
        url: '/v1/runs/run_missing/request-prompts',
      });
      expect(unknownRun.statusCode).toBe(404);
      expect(unknownRun.json()).toEqual({ error: 'run not found' });
    } finally {
      await app.close();
      await runService.close();
    }
  });
});

describe('run endpoints', () => {
  it('恢复入口只允许本人原任务，并拒绝修改快照的恢复请求', async () => {
    vi.stubEnv('API_JWT_SECRET', 'synthetic-recovery-session-secret');
    vi.stubEnv('API_AUTH_TOKEN', '');
    const context = new TestAuthContext();
    const owner = await context.session({ email: 'recovery-owner@example.test' });
    const other = await context.session({ email: 'recovery-other@example.test' });
    const projects = new MemoryProjectStore();
    const project = await projects.create(
      { name: 'Recovery ownership' },
      { ownerId: owner.user.id },
    );
    const service = new MemoryRunService();
    const original = await service.create(
      createRunSnapshot(
        project.id,
        {
          revision: 0,
          nodes: [
            {
              id: 'recovery-target',
              type: 'text',
              position: { x: 0, y: 0 },
              data: { label: 'Recovery target', mediaType: 'text', mode: 'generate' },
            },
          ],
          edges: [],
        },
        'recovery-target',
      ),
      { userId: owner.user.id },
    );
    const recover = vi.fn(async () => original);
    const recoveryApp = buildApp({
      logger: false,
      ...context.appOptions,
      projectStore: projects,
      runService: Object.assign(service, { recover }),
    });
    const url = `/v1/runs/${original.id}/recover`;
    const headers = { authorization: `Bearer ${owner.accessToken}` };
    try {
      expect((await recoveryApp.inject({ method: 'POST', url })).statusCode).toBe(401);
      expect(
        (
          await recoveryApp.inject({
            method: 'POST',
            url,
            headers: { authorization: `Bearer ${other.accessToken}` },
            payload: { retrieveOnly: true },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await recoveryApp.inject({
            method: 'POST',
            url,
            headers,
            payload: { snapshot: {}, userId: other.user.id },
          })
        ).statusCode,
      ).toBe(400);
      for (const payload of [{}, { retrieveOnly: false }]) {
        const rejected = await recoveryApp.inject({ method: 'POST', url, headers, payload });
        expect(rejected.statusCode).toBe(400);
        expect(rejected.json().code).toBe('invalid_recovery_request');
      }
      expect(recover).not.toHaveBeenCalled();
      const restored = await recoveryApp.inject({
        method: 'POST',
        url,
        headers,
        payload: { retrieveOnly: true },
      });
      expect(restored.statusCode).toBe(202);
      expect(restored.json().run).toMatchObject({ id: original.id, attempt: original.attempt });
      expect(recover).toHaveBeenCalledExactlyOnceWith(original.id, { retrieveOnly: true });
      recover.mockRejectedValueOnce(
        new ExecutionError('send_requires_review', '原请求发送结果不明，请先核实原任务'),
      );
      const blocked = await recoveryApp.inject({
        method: 'POST',
        url,
        headers,
        payload: { retrieveOnly: true },
      });
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json()).toEqual({
        code: 'send_requires_review',
        error: '原请求发送结果不明，请先核实原任务',
      });
    } finally {
      await recoveryApp.close();
      vi.unstubAllEnvs();
    }
  });

  it('lists run history after checking project access', async () => {
    const historyApp = buildApp({ logger: false });
    try {
      const create = await historyApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Run history test' },
      });
      const projectId = create.json().project.id as string;
      await historyApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_history_text',
              type: 'text',
              position: { x: 0, y: 0 },
              data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
            },
          ],
          edges: [],
        },
      });
      const submit = await historyApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_history_text/runs',
        payload: { projectId },
      });
      const runId = submit.json().run.id as string;

      const response = await historyApp.inject({
        method: 'GET',
        url: `/v1/projects/${projectId}/runs`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().runs).toEqual([expect.objectContaining({ id: runId, projectId })]);

      const missing = await historyApp.inject({
        method: 'GET',
        url: '/v1/projects/project_missing/runs',
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json()).toEqual({ error: 'project not found' });
    } finally {
      await historyApp.close();
    }
  });

  it('does not block a run when legacy local cost settings are present', async () => {
    vi.stubEnv('MAX_RUN_COST', '1.00');
    vi.stubEnv('RUN_COST_CURRENCY', 'USD');
    const settingsStore = new MemoryAiSettingsStore('cost-policy-test-secret');
    settingsStore.replaceModels([
      {
        id: 'priced-image',
        name: 'Priced image',
        mediaTypes: ['image'],
        refreshedAt: new Date().toISOString(),
      },
    ]);
    const costApp = buildApp({ logger: false, settingsStore });
    try {
      const create = await costApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Cost policy test' },
      });
      const projectId = create.json().project.id;
      await costApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'priced_image',
              type: 'image',
              position: { x: 0, y: 0 },
              data: {
                label: 'Priced image',
                mediaType: 'image',
                mode: 'generate',
                modelAlias: 'priced-image',
              },
            },
          ],
          edges: [],
        },
      });

      const response = await costApp.inject({
        method: 'POST',
        url: '/v1/nodes/priced_image/runs',
        payload: { projectId },
      });
      expect(response.statusCode).toBe(202);
      expect(response.json().run).toMatchObject({
        targetNodeId: 'priced_image',
        modelAlias: 'priced-image',
        provider: 'mock',
      });
    } finally {
      await costApp.close();
      vi.unstubAllEnvs();
    }
  });

  it('uses a node model override when the request does not provide one', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: { name: 'Node model override' },
    });
    const projectId = create.json().project.id;
    await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${projectId}/canvas`,
      payload: {
        revision: 0,
        nodes: [
          {
            id: 'node_image_override',
            type: 'image',
            position: { x: 0, y: 0 },
            data: {
              label: 'Override image',
              mediaType: 'image',
              mode: 'generate',
              modelAlias: 'image-node-model',
            },
          },
        ],
        edges: [],
      },
    });
    const submit = await app.inject({
      method: 'POST',
      url: '/v1/nodes/node_image_override/runs',
      payload: { projectId },
    });
    expect(submit.statusCode).toBe(202);
    expect(submit.json().run.modelAlias).toBe('image-node-model');
  });

  it('rejects source nodes and runs a generated node from an immutable input snapshot', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: { name: 'Run test' },
    });
    const projectId = create.json().project.id;
    const canvas = {
      revision: 0,
      nodes: [
        {
          id: 'node_prompt',
          type: 'text',
          position: { x: 0, y: 0 },
          data: { label: 'Prompt', mediaType: 'text', mode: 'source' },
        },
        {
          id: 'node_image',
          type: 'image',
          position: { x: 240, y: 0 },
          data: { label: 'Generate image', mediaType: 'image', mode: 'generate' },
        },
      ],
      edges: [
        {
          id: 'edge_prompt',
          sourceNodeId: 'node_prompt',
          sourceHandle: 'output:text',
          targetNodeId: 'node_image',
          targetHandle: 'input:prompt',
          order: 0,
        },
      ],
    };
    const save = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${projectId}/canvas`,
      payload: canvas,
    });
    expect(save.statusCode).toBe(200);

    const sourceRun = await app.inject({
      method: 'POST',
      url: '/v1/nodes/node_prompt/runs',
      payload: { projectId },
    });
    expect(sourceRun.statusCode).toBe(400);

    const submit = await app.inject({
      method: 'POST',
      url: '/v1/nodes/node_image/runs',
      payload: { projectId, modelAlias: 'image-special', parameters: { width: 1024 } },
    });
    expect(submit.statusCode).toBe(202);
    const run = submit.json().run;
    expect(run.status).toBe('queued');
    expect(run.modelAlias).toBe('image-special');
    expect(run.snapshot.canvasRevision).toBe(1);
    expect(run.snapshot).toEqual({ canvasRevision: 1, inputCount: 1, inputs: [null] });
    const internalRun = await appRunService.get(run.id);
    expect(internalRun).toBeDefined();
    expect(internalRun!.snapshot.inputs).toMatchObject([
      { nodeId: 'node_prompt', role: 'prompt', sortOrder: 0 },
    ]);

    const update = await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${projectId}/canvas`,
      payload: {
        ...canvas,
        revision: 1,
        nodes: canvas.nodes.map((node) =>
          node.id === 'node_prompt'
            ? { ...node, data: { ...node.data, label: 'Changed after submit' } }
            : node,
        ),
      },
    });
    expect(update.statusCode).toBe(200);

    const completed = await waitForRun(run.id, 'succeeded');
    expect(completed.result).toMatchObject({
      provider: 'mock',
      targetNodeId: 'node_image',
      inputCount: 1,
    });
    const completedInternalRun = await appRunService.get(completed.id);
    expect(completedInternalRun).toBeDefined();
    expect(completedInternalRun!.snapshot.inputs[0].snapshot.data.label).toBe('Prompt');
  });

  it('cancels a queued run and retries it without changing its attempt snapshot', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: { name: 'Cancel test' },
    });
    const projectId = create.json().project.id;
    await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${projectId}/canvas`,
      payload: {
        revision: 0,
        nodes: [
          {
            id: 'node_video',
            type: 'video',
            position: { x: 0, y: 0 },
            data: { label: 'Generate video', mediaType: 'video', mode: 'generate' },
          },
        ],
        edges: [],
      },
    });

    const submit = await app.inject({
      method: 'POST',
      url: '/v1/nodes/node_video/runs',
      payload: { projectId },
    });
    const run = submit.json().run;
    const cancel = await app.inject({
      method: 'POST',
      url: `/v1/runs/${run.id}/cancel`,
    });
    expect(cancel.statusCode).toBe(202);

    const cancelled = await waitForRun(run.id, 'cancelled');
    expect(cancelled.progress).toBe(0);

    const retry = await app.inject({
      method: 'POST',
      url: `/v1/runs/${run.id}/retry`,
    });
    expect(retry.statusCode).toBe(202);
    expect(retry.json().run).toMatchObject({ attempt: 2, retryOf: run.id });

    const completed = await waitForRun(retry.json().run.id, 'succeeded');
    expect(completed.snapshot).toEqual(run.snapshot);
  });

  it('only requires confirmation when recreating an identical unknown video submission', async () => {
    class UnknownSubmissionRunService extends MemoryRunService {
      exposePlatformJobId = false;
      diagnosticMode: 'unknown' | 'legacy-error' | 'ordinary-error' = 'unknown';

      override async get(runId: string) {
        const run = await super.get(runId);
        if (run?.status === 'failed' && run.providerJob) {
          run.providerJob.payload = {};
          if (this.diagnosticMode === 'unknown') run.providerJob.payload.sendStatus = 'unknown';
          run.error =
            this.diagnosticMode === 'legacy-error'
              ? '原请求可能已经送达，禁止重复创建'
              : this.diagnosticMode === 'ordinary-error'
                ? '普通供应商失败'
                : run.error;
          if (this.exposePlatformJobId) run.providerJob.platformJobId = 'known-platform-task';
        }
        return run;
      }
    }

    const runService = new UnknownSubmissionRunService({
      executor: async () => {
        throw new Error('synthetic request boundary timeout');
      },
      stepDelayMs: 0,
    });
    const settingsStore = new MemoryAiSettingsStore('manual-recreate-video');
    settingsStore.replaceModels([
      {
        id: 'video-model',
        name: 'Video model',
        mediaTypes: ['video'],
        refreshedAt: appModelRefreshedAt,
      },
    ]);
    const recreateApp = buildApp({ logger: false, runService, settingsStore });
    try {
      const project = await recreateApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Manual recreate video' },
      });
      const projectId = project.json().project.id as string;
      const initialCanvas = {
        revision: 0,
        nodes: [
          {
            id: 'video_recreate_target',
            type: 'video',
            position: { x: 0, y: 0 },
            width: 480,
            height: 270,
            data: {
              label: 'Original video',
              mediaType: 'video',
              mode: 'generate',
              modelAlias: 'video-model',
              prompt: '人物向镜头挥手',
              parameters: { duration: 30 },
            },
          },
        ],
        edges: [],
      };
      expect(
        (
          await recreateApp.inject({
            method: 'PATCH',
            url: `/v1/projects/${projectId}/canvas`,
            payload: initialCanvas,
          })
        ).statusCode,
      ).toBe(200);
      const original = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        headers: { 'idempotency-key': 'same-client-operation' },
        payload: { projectId },
      });
      expect(original.statusCode).toBe(202);
      const previousRunId = original.json().run.id as string;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if ((await runService.get(previousRunId))?.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect((await runService.get(previousRunId))?.status).toBe('failed');
      const publicFailedRun = await recreateApp.inject({
        method: 'GET',
        url: `/v1/runs/${previousRunId}`,
      });
      expect(publicFailedRun.statusCode).toBe(200);
      expect(publicFailedRun.json().run).toMatchObject({
        id: previousRunId,
        status: 'failed',
        errorCode: 'VIDEO_SUBMISSION_UNKNOWN',
      });
      expect(publicFailedRun.json().run.providerJob).toBeUndefined();
      expect(publicFailedRun.body).not.toContain('sendStatus');

      const imageProject = await recreateApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Unknown image submission' },
      });
      const imageProjectId = imageProject.json().project.id as string;
      expect(
        (
          await recreateApp.inject({
            method: 'PATCH',
            url: `/v1/projects/${imageProjectId}/canvas`,
            payload: {
              revision: 0,
              nodes: [
                {
                  id: 'image_unknown_target',
                  type: 'image',
                  position: { x: 0, y: 0 },
                  data: {
                    label: 'Unknown image',
                    mediaType: 'image',
                    mode: 'generate',
                    modelAlias: 'image-model',
                    prompt: '生成图片',
                  },
                },
              ],
              edges: [],
            },
          })
        ).statusCode,
      ).toBe(200);
      settingsStore.replaceModels([
        {
          id: 'image-model',
          name: 'Image model',
          mediaTypes: ['image'],
          refreshedAt: appModelRefreshedAt,
        },
      ]);
      const imageOriginal = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/image_unknown_target/runs',
        payload: { projectId: imageProjectId },
      });
      expect(imageOriginal.statusCode).toBe(202);
      const imageRunId = imageOriginal.json().run.id as string;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if ((await runService.get(imageRunId))?.status === 'failed') break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const publicFailedImage = await recreateApp.inject({
        method: 'GET',
        url: `/v1/runs/${imageRunId}`,
      });
      expect(publicFailedImage.statusCode).toBe(200);
      expect(publicFailedImage.json().run).not.toHaveProperty('errorCode');

      settingsStore.replaceModels([
        {
          id: 'video-model',
          name: 'Video model',
          mediaTypes: ['video'],
          refreshedAt: appModelRefreshedAt,
        },
      ]);

      const otherProject = await recreateApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Other recreate project' },
      });
      const otherProjectId = otherProject.json().project.id as string;
      expect(
        (
          await recreateApp.inject({
            method: 'PATCH',
            url: `/v1/projects/${otherProjectId}/canvas`,
            payload: initialCanvas,
          })
        ).statusCode,
      ).toBe(200);
      const wrongProject = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: { projectId: otherProjectId, recreateFromRunId: previousRunId },
      });
      expect(wrongProject.statusCode).toBe(404);
      expect(wrongProject.json()).toEqual({ error: 'run not found' });

      const identical = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: { projectId, recreateFromRunId: previousRunId },
      });
      expect(identical.statusCode).toBe(409);
      expect(identical.json()).toEqual({
        code: 'IDENTICAL_UNKNOWN_SUBMISSION_CONFIRMATION_REQUIRED',
        error: '原请求发送状态未知；完全相同的内容可能产生两个视频及重复计费，请确认后创建',
        previousRunId,
      });
      expect(await runService.listByProject(projectId)).toHaveLength(1);

      runService.exposePlatformJobId = true;
      const knownPlatformTask = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: { projectId, recreateFromRunId: previousRunId },
      });
      expect(knownPlatformTask.statusCode).toBe(409);
      expect(knownPlatformTask.json().code).toBe('RECREATE_SOURCE_NOT_ELIGIBLE');
      expect(await runService.listByProject(projectId)).toHaveLength(1);
      runService.exposePlatformJobId = false;

      const uiOnlyCanvas = {
        ...initialCanvas,
        revision: 1,
        nodes: initialCanvas.nodes.map((node) => ({
          ...node,
          position: { x: 900, y: 700 },
          width: 640,
          height: 360,
          data: { ...node.data, label: 'Renamed in canvas' },
        })),
      };
      expect(
        (
          await recreateApp.inject({
            method: 'PATCH',
            url: `/v1/projects/${projectId}/canvas`,
            payload: uiOnlyCanvas,
          })
        ).statusCode,
      ).toBe(200);
      const uiOnly = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: { projectId, recreateFromRunId: previousRunId },
      });
      expect(uiOnly.statusCode).toBe(409);
      expect(uiOnly.json().code).toBe('IDENTICAL_UNKNOWN_SUBMISSION_CONFIRMATION_REQUIRED');
      expect(await runService.listByProject(projectId)).toHaveLength(1);

      const changedCanvas = {
        ...uiOnlyCanvas,
        revision: 2,
        nodes: uiOnlyCanvas.nodes.map((node) => ({
          ...node,
          data: { ...node.data, prompt: '人物转身向前奔跑' },
        })),
      };
      expect(
        (
          await recreateApp.inject({
            method: 'PATCH',
            url: `/v1/projects/${projectId}/canvas`,
            payload: changedCanvas,
          })
        ).statusCode,
      ).toBe(200);
      const changed = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: { projectId, recreateFromRunId: previousRunId },
      });
      expect(changed.statusCode).toBe(202);
      expect(changed.json().run.id).not.toBe(previousRunId);

      const restoredCanvas = {
        ...uiOnlyCanvas,
        revision: 3,
      };
      expect(
        (
          await recreateApp.inject({
            method: 'PATCH',
            url: `/v1/projects/${projectId}/canvas`,
            payload: restoredCanvas,
          })
        ).statusCode,
      ).toBe(200);
      const confirmed = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        headers: { 'idempotency-key': 'same-client-operation' },
        payload: {
          projectId,
          recreateFromRunId: previousRunId,
          confirmIdenticalSubmission: true,
        },
      });
      expect(confirmed.statusCode).toBe(202);
      expect(confirmed.json().run.id).not.toBe(previousRunId);

      runService.diagnosticMode = 'legacy-error';
      const publicLegacyFailure = await recreateApp.inject({
        method: 'GET',
        url: `/v1/runs/${previousRunId}`,
      });
      expect(publicLegacyFailure.json().run).toMatchObject({
        status: 'failed',
        error: '原请求可能已经送达，禁止重复创建',
        errorCode: 'VIDEO_SUBMISSION_UNKNOWN',
      });
      const legacyIdentical = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: { projectId, recreateFromRunId: previousRunId },
      });
      expect(legacyIdentical.statusCode).toBe(409);
      expect(legacyIdentical.json().code).toBe(
        'IDENTICAL_UNKNOWN_SUBMISSION_CONFIRMATION_REQUIRED',
      );
      const legacyConfirmed = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: {
          projectId,
          recreateFromRunId: previousRunId,
          confirmIdenticalSubmission: true,
        },
      });
      expect(legacyConfirmed.statusCode).toBe(202);
      expect(legacyConfirmed.json().run.id).not.toBe(previousRunId);

      expect(
        (
          await recreateApp.inject({
            method: 'PATCH',
            url: `/v1/projects/${projectId}/canvas`,
            payload: {
              ...restoredCanvas,
              revision: 4,
              nodes: restoredCanvas.nodes.map((node) => ({
                ...node,
                data: { ...node.data, prompt: '旧发送栅栏后创建不同的新视频' },
              })),
            },
          })
        ).statusCode,
      ).toBe(200);
      const legacyChanged = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: { projectId, recreateFromRunId: previousRunId },
      });
      expect(legacyChanged.statusCode).toBe(202);
      expect(legacyChanged.json().run.id).not.toBe(previousRunId);

      runService.diagnosticMode = 'ordinary-error';
      const ordinaryFailure = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: { projectId, recreateFromRunId: previousRunId },
      });
      expect(ordinaryFailure.statusCode).toBe(409);
      expect(ordinaryFailure.json().code).toBe('RECREATE_SOURCE_NOT_ELIGIBLE');

      runService.diagnosticMode = 'legacy-error';
      runService.exposePlatformJobId = true;
      const legacyWithPlatformTask = await recreateApp.inject({
        method: 'POST',
        url: '/v1/nodes/video_recreate_target/runs',
        payload: { projectId, recreateFromRunId: previousRunId },
      });
      expect(legacyWithPlatformTask.statusCode).toBe(409);
      expect(legacyWithPlatformTask.json().code).toBe('RECREATE_SOURCE_NOT_ELIGIBLE');
    } finally {
      await recreateApp.close();
    }
  });
});

describe('T15C credential and model resolution contracts', () => {
  const refreshedAt = new Date().toISOString();

  const configureCredential = (
    settingsStore: MemoryAiSettingsStore,
    baseUrl: string,
    apiKey: string,
  ) => {
    settingsStore.update({ baseUrl, apiKey });
    const credential = settingsStore.listCredentials().find((item) => item.baseUrl === baseUrl);
    if (!credential) throw new Error(`credential fixture was not created for ${baseUrl}`);
    return credential;
  };

  const imageModel = (id: string): ModelCatalogEntry => ({
    id,
    name: id,
    mediaTypes: ['image'],
    refreshedAt,
  });

  it('accepts a known credentialId and freezes its version in the run snapshot', async () => {
    const settingsStore = new MemoryAiSettingsStore('t15c-known-credential');
    const credential = configureCredential(
      settingsStore,
      'https://known-credential.example/v1',
      'synthetic-known-credential-key',
    );
    settingsStore.replaceModels([imageModel('credential-image')], credential.id);
    const credentialRunService = new MemoryRunService();
    const credentialApp = buildApp({
      logger: false,
      settingsStore,
      projectStore: new MemoryProjectStore(),
      runService: credentialRunService,
    });

    try {
      const create = await credentialApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Known credential run' },
      });
      const projectId = create.json().project.id as string;
      const save = await credentialApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_known_credential',
              type: 'image',
              position: { x: 0, y: 0 },
              data: { label: 'Image', mediaType: 'image', mode: 'generate' },
            },
          ],
          edges: [],
        },
      });
      expect(save.statusCode).toBe(200);

      const response = await credentialApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_known_credential/runs',
        payload: { projectId, modelAlias: 'credential-image', credentialId: credential.id },
      });
      expect(response.statusCode).toBe(202);
      const publicRun = response.json().run;
      expect(publicRun.modelAlias).toBe('credential-image');
      expect(publicRun.snapshot).toEqual({ canvasRevision: 1, inputCount: 0, inputs: [] });
      const internalRun = await credentialRunService.get(publicRun.id);
      expect(internalRun).toBeDefined();
      const reference = internalRun!.snapshot.nodeCredentialReferences!.node_known_credential;
      expect(internalRun!.snapshot).toMatchObject({
        modelAlias: 'credential-image',
        credentialId: credential.id,
        credentialVersion: expect.any(Number),
        nodeCredentialReferences: {
          node_known_credential: {
            credentialId: credential.id,
            credentialVersion: expect.any(Number),
          },
        },
      });
      expect(internalRun!.snapshot.credentialVersion).toBe(reference.credentialVersion);
      expect(JSON.stringify(response.json())).not.toContain('synthetic-known-credential-key');
    } finally {
      await credentialApp.close();
    }
  });

  it('rejects a syntactically valid but unknown credentialId before resolving a run', async () => {
    const settingsStore = new MemoryAiSettingsStore('t15c-unknown-credential');
    const credentialApp = buildApp({ logger: false, settingsStore });
    const unknownCredentialId = '123e4567-e89b-12d3-a456-426614174099';

    try {
      const create = await credentialApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Unknown credential run' },
      });
      const response = await credentialApp.inject({
        method: 'POST',
        url: '/v1/nodes/missing-node/runs',
        payload: { projectId: create.json().project.id, credentialId: unknownCredentialId },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'credential not found' });
    } finally {
      await credentialApp.close();
    }
  });

  it('isolates projects across users while allowing a shared platform credential in another project', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('API_AUTH_TOKEN', '');
    vi.stubEnv('API_JWT_SECRET', 't15c-auth-secret');
    const authStore = new MemoryAuthStore();
    const projectStore = new MemoryProjectStore();
    const settingsStore = new MemoryAiSettingsStore('t15c-cross-user-credential');
    const credential = configureCredential(
      settingsStore,
      'https://shared-credential.example/v1',
      'synthetic-shared-credential-key',
    );
    settingsStore.replaceModels([imageModel('shared-image')], credential.id);
    const authRunService = new MemoryRunService();
    const mail = new TestAuthContext();
    const authApp = buildApp({
      logger: false,
      projectStore,
      settingsStore,
      runService: authRunService,
      ...mail.appOptions,
    });

    try {
      const aliceRegistration = await issueTestSession(authApp, mail, {
        email: 'alice-t15c@example.test',
        password: 'alice-password',
      });
      const bobRegistration = await issueTestSession(authApp, mail, {
        email: 'bob-t15c@example.test',
        password: 'bob-password',
      });
      expect(aliceRegistration.statusCode).toBe(200);
      expect(bobRegistration.statusCode).toBe(200);
      const aliceToken = aliceRegistration.json().accessToken as string;
      const bobToken = bobRegistration.json().accessToken as string;
      const aliceHeaders = { authorization: `Bearer ${aliceToken}` };
      const bobHeaders = { authorization: `Bearer ${bobToken}` };

      const aliceProject = await authApp.inject({
        method: 'POST',
        url: '/v1/projects',
        headers: aliceHeaders,
        payload: { name: 'Alice project' },
      });
      const aliceProjectId = aliceProject.json().project.id as string;
      await authApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${aliceProjectId}/canvas`,
        headers: aliceHeaders,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_alice_image',
              type: 'image',
              position: { x: 0, y: 0 },
              data: { label: 'Alice image', mediaType: 'image', mode: 'generate' },
            },
          ],
          edges: [],
        },
      });

      const forbiddenRun = await authApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_alice_image/runs',
        headers: bobHeaders,
        payload: {
          projectId: aliceProjectId,
          modelAlias: 'shared-image',
          credentialId: credential.id,
        },
      });
      expect(forbiddenRun.statusCode).toBe(404);
      expect(forbiddenRun.json()).toEqual({ error: 'project not found' });

      const bobProject = await authApp.inject({
        method: 'POST',
        url: '/v1/projects',
        headers: bobHeaders,
        payload: { name: 'Bob project' },
      });
      const bobProjectId = bobProject.json().project.id as string;
      await authApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${bobProjectId}/canvas`,
        headers: bobHeaders,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_bob_image',
              type: 'image',
              position: { x: 0, y: 0 },
              data: { label: 'Bob image', mediaType: 'image', mode: 'generate' },
            },
          ],
          edges: [],
        },
      });
      const sharedCredentialRun = await authApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_bob_image/runs',
        headers: bobHeaders,
        payload: {
          projectId: bobProjectId,
          modelAlias: 'shared-image',
          credentialId: credential.id,
        },
      });
      expect(sharedCredentialRun.statusCode).toBe(202);
      const publicRun = sharedCredentialRun.json().run;
      expect(publicRun).toMatchObject({
        projectId: bobProjectId,
        snapshot: { canvasRevision: 1, inputCount: 0, inputs: [] },
      });
      expect(publicRun.userId).toBeUndefined();
      const internalRun = await authRunService.get(publicRun.id);
      expect(internalRun).toBeDefined();
      expect(internalRun!).toMatchObject({
        projectId: bobProjectId,
        userId: bobRegistration.json().user.id,
        snapshot: {
          credentialId: credential.id,
          nodeCredentialReferences: {
            node_bob_image: { credentialId: credential.id, credentialVersion: expect.any(Number) },
          },
        },
      });
    } finally {
      await authApp.close();
      vi.unstubAllEnvs();
    }
  });

  it('resolves node, project, then platform model selections and credential references', async () => {
    const settingsStore = new MemoryAiSettingsStore('t15c-model-priority');
    const platformCredential = configureCredential(
      settingsStore,
      'https://platform-priority.example/v1',
      'synthetic-platform-priority-key',
    );
    const projectCredential = configureCredential(
      settingsStore,
      'https://project-priority.example/v1',
      'synthetic-project-priority-key',
    );
    const nodeCredential = configureCredential(
      settingsStore,
      'https://node-priority.example/v1',
      'synthetic-node-priority-key',
    );
    settingsStore.replaceModels([imageModel('platform-image')], platformCredential.id);
    settingsStore.replaceModels([imageModel('project-image')], projectCredential.id);
    settingsStore.replaceModels([imageModel('node-image')], nodeCredential.id);
    settingsStore.update({
      defaultModels: {
        image: { modelAlias: 'platform-image', credentialId: platformCredential.id },
      },
    });
    const priorityRunService = new MemoryRunService();
    const priorityApp = buildApp({ logger: false, settingsStore, runService: priorityRunService });

    const createRun = async (
      nodeId: string,
      projectName: string,
      nodeData: Record<string, string>,
      projectDefault?: { modelAlias: string; credentialId: string },
    ) => {
      const create = await priorityApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: projectName },
      });
      const projectId = create.json().project.id as string;
      const save = await priorityApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: nodeId,
              type: 'image',
              position: { x: 0, y: 0 },
              data: {
                label: nodeId,
                mediaType: 'image',
                mode: 'generate',
                ...nodeData,
              },
            },
          ],
          edges: [],
        },
      });
      expect(save.statusCode).toBe(200);
      if (projectDefault) {
        const defaults = await priorityApp.inject({
          method: 'PATCH',
          url: `/v1/projects/${projectId}/models/defaults`,
          payload: { image: projectDefault },
        });
        expect(defaults.statusCode).toBe(200);
      }
      const response = await priorityApp.inject({
        method: 'POST',
        url: `/v1/nodes/${nodeId}/runs`,
        payload: { projectId },
      });
      expect(response.statusCode).toBe(202);
      const publicRun = response.json().run;
      expect(publicRun.snapshot).toEqual({ canvasRevision: 1, inputCount: 0, inputs: [] });
      const internalRun = await priorityRunService.get(publicRun.id);
      expect(internalRun).toBeDefined();
      return { publicRun, internalRun: internalRun! };
    };

    try {
      const nodeRun = await createRun(
        'node_priority_override',
        'Node priority',
        { modelAlias: 'node-image', credentialId: nodeCredential.id },
        { modelAlias: 'project-image', credentialId: projectCredential.id },
      );
      expect(nodeRun.publicRun).toMatchObject({ modelAlias: 'node-image' });
      expect(nodeRun.internalRun).toMatchObject({
        modelAlias: 'node-image',
        snapshot: {
          credentialId: nodeCredential.id,
          nodeCredentialReferences: {
            node_priority_override: {
              credentialId: nodeCredential.id,
              credentialVersion: expect.any(Number),
            },
          },
        },
      });

      const projectRun = await createRun(
        'node_project_default',
        'Project priority',
        {},
        { modelAlias: 'project-image', credentialId: projectCredential.id },
      );
      expect(projectRun.publicRun).toMatchObject({ modelAlias: 'project-image' });
      expect(projectRun.internalRun).toMatchObject({
        modelAlias: 'project-image',
        snapshot: {
          credentialId: projectCredential.id,
          nodeCredentialReferences: {
            node_project_default: {
              credentialId: projectCredential.id,
              credentialVersion: expect.any(Number),
            },
          },
        },
      });

      const platformRun = await createRun('node_platform_default', 'Platform priority', {});
      expect(platformRun.publicRun).toMatchObject({ modelAlias: 'platform-image' });
      expect(platformRun.internalRun).toMatchObject({
        modelAlias: 'platform-image',
        snapshot: {
          credentialId: platformCredential.id,
          nodeCredentialReferences: {
            node_platform_default: {
              credentialId: platformCredential.id,
              credentialVersion: expect.any(Number),
            },
          },
        },
      });
    } finally {
      await priorityApp.close();
    }
  });

  it('keeps an explicit node credential when inheriting unbound defaults and rejects a conflicting bound default', async () => {
    const settingsStore = new MemoryAiSettingsStore('t17a-inherited-credential');
    const projectStore = new MemoryProjectStore();
    const platformCredential = configureCredential(
      settingsStore,
      'https://platform-inherited.example/v1',
      'synthetic-platform-inherited-key',
    );
    const nodeCredential = configureCredential(
      settingsStore,
      'https://node-inherited.example/v1',
      'synthetic-node-inherited-key',
    );
    settingsStore.replaceModels(
      [imageModel('platform-inherited'), imageModel('global-inherited')],
      platformCredential.id,
    );
    settingsStore.replaceModels(
      [imageModel('project-inherited'), imageModel('global-inherited')],
      nodeCredential.id,
    );
    settingsStore.update({ defaultModels: { image: 'global-inherited' } });
    const inheritedRunService = new MemoryRunService();
    const inheritedApp = buildApp({
      logger: false,
      projectStore,
      settingsStore,
      runService: inheritedRunService,
    });

    try {
      const create = await inheritedApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Inherited credential' },
      });
      const projectId = create.json().project.id as string;
      await inheritedApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_inherited_credential',
              type: 'image',
              position: { x: 0, y: 0 },
              data: {
                label: 'Inherited image',
                mediaType: 'image',
                mode: 'generate',
                credentialId: nodeCredential.id,
              },
            },
          ],
          edges: [],
        },
      });

      const projectDefault = await inheritedApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/models/defaults`,
        payload: { image: 'project-inherited' },
      });
      expect(projectDefault.statusCode).toBe(200);
      const projectRun = await inheritedApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_inherited_credential/runs',
        payload: { projectId },
      });
      expect(projectRun.statusCode).toBe(202);
      const projectPublicRun = projectRun.json().run;
      expect(projectPublicRun).toMatchObject({
        modelAlias: 'project-inherited',
        snapshot: { canvasRevision: 1, inputCount: 0, inputs: [] },
      });
      const projectInternalRun = await inheritedRunService.get(projectPublicRun.id);
      expect(projectInternalRun).toBeDefined();
      expect(projectInternalRun!.snapshot).toMatchObject({
        modelAlias: 'project-inherited',
        credentialId: nodeCredential.id,
      });

      await inheritedApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/models/defaults`,
        payload: { image: null },
      });
      const platformRun = await inheritedApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_inherited_credential/runs',
        payload: { projectId },
      });
      expect(platformRun.statusCode).toBe(202);
      const platformPublicRun = platformRun.json().run;
      expect(platformPublicRun).toMatchObject({
        modelAlias: 'global-inherited',
        snapshot: { canvasRevision: 1, inputCount: 0, inputs: [] },
      });
      const platformInternalRun = await inheritedRunService.get(platformPublicRun.id);
      expect(platformInternalRun).toBeDefined();
      expect(platformInternalRun!.snapshot).toMatchObject({
        modelAlias: 'global-inherited',
        credentialId: nodeCredential.id,
      });

      settingsStore.update({
        defaultModels: {
          image: { modelAlias: 'platform-inherited', credentialId: platformCredential.id },
        },
      });
      const conflictingRun = await inheritedApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_inherited_credential/runs',
        payload: { projectId },
      });
      expect(conflictingRun.statusCode).toBe(400);
      expect(conflictingRun.json()).toMatchObject({ code: 'model_unavailable' });
    } finally {
      await inheritedApp.close();
    }
  });

  it('keeps legacy string model defaults compatible while normalizing platform settings', async () => {
    const settingsStore = new MemoryAiSettingsStore('t15c-legacy-defaults');
    const legacyApp = buildApp({ logger: false, settingsStore });

    try {
      const initialSettings = settingsStore.update({
        baseUrl: 'https://legacy-defaults.example/v1',
        apiKey: 'synthetic-legacy-defaults-key',
      });
      const credentialId = settingsStore.listCredentials()[0]!.id;
      settingsStore.replaceModels(
        [imageModel('legacy-platform'), imageModel('legacy-project')],
        credentialId,
      );
      const defaults = await legacyApp.inject({
        method: 'PATCH',
        url: '/v1/settings/ai',
        payload: { defaultModels: { image: 'legacy-platform' } },
      });
      expect(defaults.statusCode).toBe(200);
      expect(initialSettings.defaultModels).toEqual({});
      expect(defaults.json().settings.defaultModels).toEqual({
        image: { modelAlias: 'legacy-platform' },
      });

      const create = await legacyApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Legacy defaults' },
      });
      const projectId = create.json().project.id as string;
      await legacyApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_legacy_defaults',
              type: 'image',
              position: { x: 0, y: 0 },
              data: { label: 'Legacy image', mediaType: 'image', mode: 'generate' },
            },
          ],
          edges: [],
        },
      });

      const projectDefault = await legacyApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/models/defaults`,
        payload: { image: 'legacy-project' },
      });
      expect(projectDefault.statusCode).toBe(200);
      expect(projectDefault.json()).toEqual({ defaults: { image: 'legacy-project' } });

      const projectRun = await legacyApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_legacy_defaults/runs',
        payload: { projectId },
      });
      expect(projectRun.statusCode).toBe(202);
      expect(projectRun.json().run.modelAlias).toBe('legacy-project');

      const removeProjectDefault = await legacyApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/models/defaults`,
        payload: { image: null },
      });
      expect(removeProjectDefault.statusCode).toBe(200);
      expect(removeProjectDefault.json()).toEqual({ defaults: {} });

      const platformRun = await legacyApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_legacy_defaults/runs',
        payload: { projectId },
      });
      expect(platformRun.statusCode).toBe(202);
      expect(platformRun.json().run.modelAlias).toBe('legacy-platform');
      const currentSettings = await legacyApp.inject({ method: 'GET', url: '/v1/settings/ai' });
      expect(currentSettings.json().settings.defaultModels).toEqual({
        image: { modelAlias: 'legacy-platform' },
      });
      expect(
        JSON.stringify([initialSettings, defaults.json(), currentSettings.json()]),
      ).not.toContain('synthetic-legacy-defaults-key');
    } finally {
      await legacyApp.close();
    }
  });
});

describe('project event stream', () => {
  it('只公开目标视频的已验证进度，实时事件与运行详情采用相同字段', async () => {
    const runService = new MemoryRunService();
    const projects = new MemoryProjectStore();
    const project = await projects.create({ name: 'Video progress' });
    const streamApp = buildApp({ logger: false, projectStore: projects, runService });
    const address = await streamApp.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    try {
      const stored = await runService.create(
        createRunSnapshot(
          project.id,
          {
            revision: 0,
            nodes: [
              {
                id: 'video',
                type: 'video',
                position: { x: 0, y: 0 },
                data: { label: 'Video', mode: 'generate', mediaType: 'video' },
              },
            ],
            edges: [],
          },
          'video',
        ),
      );
      const observed = {
        ...stored,
        status: 'processing' as const,
        progress: 95,
        providerJob: {
          ...stored.providerJob!,
          platformJobId: 'task',
          payload: {
            workflowNodeId: 'video',
            videoProgress: { stage: 'running', percent: 35, internal: 'not-public' },
          },
        },
      };
      vi.spyOn(runService, 'listByProject').mockResolvedValue([observed]);
      const getRun = vi.spyOn(runService, 'get').mockResolvedValue(observed);
      const getPublicRun = async () => {
        const response = await streamApp.inject({ method: 'GET', url: `/v1/runs/${stored.id}` });
        expect(response.statusCode).toBe(200);
        return response.json().run;
      };
      for (const [platformJobId, payload, expected] of [
        [undefined, { videoProgress: { stage: 'running', percent: 95 } }, undefined],
        ['task', { progress: 95 }, undefined],
        ['task', { workflowNodeId: 'other', videoProgress: { stage: 'running' } }, undefined],
        ['task', { videoProgress: { stage: 'invalid', percent: 50 } }, undefined],
        ['task', { videoProgress: { stage: 'queued', percent: '0' } }, { stage: 'queued' }],
        ['task', { videoProgress: { stage: 'running', percent: -1 } }, { stage: 'running' }],
        [
          'task',
          { videoProgress: { stage: 'running', percent: 40.5 } },
          { stage: 'running', percent: 40.5 },
        ],
      ] as const) {
        getRun.mockResolvedValueOnce({
          ...observed,
          providerJob: { ...stored.providerJob!, platformJobId, payload },
        });
        expect((await getPublicRun()).videoProgress).toEqual(expected);
      }
      const otherMedia = structuredClone(observed);
      otherMedia.snapshot.nodes[0]!.data.mediaType = 'image';
      getRun.mockResolvedValueOnce(otherMedia);
      expect((await getPublicRun()).videoProgress).toBeUndefined();
      const rest = await getPublicRun();
      expect(rest.progress).toBe(95);
      expect(rest.videoProgress).toEqual({ stage: 'running', percent: 35 });
      const response = await fetch(`${address}/v1/projects/${project.id}/events`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let stream = '';
      while (!stream.includes('event: run.updated') || !stream.endsWith('\n\n')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        stream += decoder.decode(chunk.value, { stream: true });
      }
      await reader.cancel();
      expect(stream).toContain(`event: run.updated\ndata: ${JSON.stringify(rest)}\n\n`);
      expect(stream).not.toContain('not-public');
    } finally {
      controller.abort();
      await streamApp.close();
    }
  });

  it('polls canvas revision without calling getCanvas and emits canvas.updated on bump', async () => {
    const projectStore = new MemoryProjectStore();
    const getCanvasSpy = vi.spyOn(projectStore, 'getCanvas');
    const getCanvasRevisionSpy = vi.spyOn(projectStore, 'getCanvasRevision');
    const streamApp = buildApp({ logger: false, projectStore });
    const address = await streamApp.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    try {
      const create = await streamApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'SSE revision poll' },
      });
      const projectId = create.json().project.id;
      getCanvasSpy.mockClear();
      getCanvasRevisionSpy.mockClear();

      const response = await fetch(`${address}/v1/projects/${projectId}/events`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let stream = '';
      while (!stream.includes('event: canvas.updated')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        stream += decoder.decode(chunk.value, { stream: true });
      }
      await projectStore.updateCanvas(projectId, { revision: 0, nodes: [], edges: [] });
      while (!stream.includes('"revision":1')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        stream += decoder.decode(chunk.value, { stream: true });
      }
      await reader.cancel();
      expect(getCanvasRevisionSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(getCanvasSpy).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await streamApp.close();
    }
  });

  it('returns not found for an unknown project', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/projects/project_missing/events',
    });
    expect(response.statusCode).toBe(404);
  });

  it('publishes a ready event and the current run snapshot', async () => {
    const streamApp = buildApp({ logger: false });
    const address = await streamApp.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    try {
      const create = await streamApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Event stream test' },
      });
      const projectId = create.json().project.id;
      await streamApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_text',
              type: 'text',
              position: { x: 0, y: 0 },
              data: { label: 'Generate text', mediaType: 'text', mode: 'generate' },
            },
          ],
          edges: [],
        },
      });
      const runResponse = await streamApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_text/runs',
        payload: { projectId },
      });
      expect(runResponse.statusCode).toBe(202);

      const response = await fetch(`${address}/v1/projects/${projectId}/events`, {
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const reader = response.body?.getReader();
      expect(reader).toBeDefined();
      const firstChunk = await Promise.race([
        reader!.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SSE stream did not publish an initial event')), 1_000),
        ),
      ]);
      const text = new TextDecoder().decode(firstChunk.value);
      expect(text).toContain('event: ready');
      expect(text).toContain('event: run.updated');
      await reader!.cancel();
    } finally {
      controller.abort();
      await streamApp.close();
    }
  });

  it('publishes later run updates from the incremental change cursor', async () => {
    const runService = new MemoryRunService({ stepDelayMs: 0 });
    // 绑定原始方法后再替换，便于分别统计“首次全量回放”和“增量轮询”。
    const originalList = runService.listByProject.bind(runService);
    const listSpy = vi.spyOn(runService, 'listByProject');
    const changeSpy = vi.fn(async (projectId: string, since: Date) =>
      (await originalList(projectId))
        .map((run) => ({ id: run.id, updatedAt: run.updatedAt }))
        .filter((change) => new Date(change.updatedAt) >= since),
    );
    Object.assign(runService, { listProjectRunChanges: changeSpy });
    const streamApp = buildApp({ logger: false, runService });
    const address = await streamApp.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    try {
      const create = await streamApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Incremental stream test' },
      });
      const projectId = create.json().project.id;
      await streamApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_text',
              type: 'text',
              position: { x: 0, y: 0 },
              data: { label: 'Generate text', mediaType: 'text', mode: 'generate' },
            },
          ],
          edges: [],
        },
      });

      const response = await fetch(`${address}/v1/projects/${projectId}/events`, {
        signal: controller.signal,
      });
      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      expect(reader).toBeDefined();
      const decoder = new TextDecoder();
      let received = '';
      const readUntil = async (marker: string) => {
        const deadline = Date.now() + 3_000;
        while (!received.includes(marker)) {
          if (Date.now() > deadline) throw new Error(`SSE stream did not publish ${marker}`);
          const chunk = await reader!.read();
          received += decoder.decode(chunk.value, { stream: true });
        }
      };

      await readUntil('event: ready');
      // 首次连接仍需回放一次项目运行视图。
      expect(listSpy).toHaveBeenCalledTimes(1);

      const runResponse = await streamApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_text/runs',
        payload: { projectId },
      });
      expect(runResponse.statusCode).toBe(202);
      const callsAfterCreate = listSpy.mock.calls.length;
      await readUntil('event: run.updated');
      expect(changeSpy).toHaveBeenCalled();

      // 空闲轮询只读增量变更，不再把项目全部历史重新扫一遍。
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect(listSpy.mock.calls.length).toBe(callsAfterCreate);
      await reader!.cancel();
    } finally {
      controller.abort();
      await streamApp.close();
    }
  });

  it.each(['single', 'batch'])(
    'pages same-millisecond changes, retries failed details and rereads tied status changes (%s)',
    async (mode) => {
      const runService = new MemoryRunService();
      const streamApp = buildApp({ logger: false, runService });
      const address = await streamApp.listen({ port: 0, host: '127.0.0.1' });
      const controller = new AbortController();
      try {
        const created = await streamApp.inject({
          method: 'POST',
          url: '/v1/projects',
          payload: { name: 'Same-millisecond SSE test' },
        });
        const projectId = created.json().project.id;
        const snapshot = createRunSnapshot(
          projectId,
          {
            revision: 0,
            nodes: [
              {
                id: 'node',
                type: 'text',
                position: { x: 0, y: 0 },
                data: { label: 'Generate text', mediaType: 'text', mode: 'generate' },
              },
            ],
            edges: [],
          },
          'node',
        );
        const seed = await runService.create(snapshot);
        const updatedAt = new Date(Date.now() + 10_000).toISOString();
        const records = new Map(
          Array.from({ length: 202 }, (_, index) => {
            const id = `sse-run-${String(index).padStart(3, '0')}`;
            return [
              id,
              {
                ...seed,
                id,
                updatedAt,
                status: index === 0 ? ('processing' as const) : ('succeeded' as const),
              },
            ];
          }),
        );
        const firstId = 'sse-run-000';
        const lastId = 'sse-run-201';
        let failOnce = true;
        const get = vi.spyOn(runService, 'get').mockImplementation(async (id) => {
          if (id === lastId && failOnce) {
            failOnce = false;
            throw new Error('temporary run detail failure');
          }
          return records.get(id);
        });
        const list = vi.spyOn(runService, 'listByProject').mockResolvedValue([]);
        const changes = vi.fn(
          async (scope: string, since: Date, after?: ProjectRunChangeCursor) => {
            if (scope !== projectId) return [];
            return [...records.values()]
              .filter((record) => {
                const time = new Date(record.updatedAt);
                return (
                  time >= since &&
                  (!after ||
                    time > after.updatedAt ||
                    (time.getTime() === after.updatedAt.getTime() && record.id > after.id))
                );
              })
              .slice(0, 200);
          },
        );
        Object.assign(runService, { listProjectRunChanges: changes });
        const batches = vi.fn(async (scope: string, ids: readonly string[]) => {
          if (scope !== projectId) throw new Error('wrong project for run detail batch');
          return Promise.all(ids.map((id) => runService.get(id)));
        });
        if (mode === 'batch') Object.assign(runService, { getProjectRunChanges: batches });

        const response = await fetch(`${address}/v1/projects/${projectId}/events`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3_500)]),
        });
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let stream = '';
        const readUntil = async (marker: string) => {
          while (!stream.includes(marker)) {
            const chunk = await reader.read();
            if (chunk.done) throw new Error('SSE stopped before ' + marker);
            stream += decoder.decode(chunk.value, { stream: true });
          }
        };
        await readUntil(`"id":"${lastId}"`);
        expect(stream).toContain('event: error');
        expect(stream).toContain('"id":"sse-run-200"');
        expect(stream.split('"id":"sse-run-000"')).toHaveLength(2);
        if (mode === 'batch') {
          expect(batches.mock.calls[0]?.[1]).toEqual([...records.keys()].slice(0, 16));
          expect(batches.mock.calls.every(([, ids]) => ids.length <= 16)).toBe(true);
          expect(
            batches.mock.calls.filter(([, ids]) => ids.includes(lastId)).length,
          ).toBeGreaterThanOrEqual(2);
        } else expect(batches).not.toHaveBeenCalled();
        expect(changes).toHaveBeenCalledWith(projectId, expect.any(Date), {
          id: 'sse-run-199',
          updatedAt: new Date(updatedAt),
        });
        expect(list).toHaveBeenCalledExactlyOnceWith(projectId);
        const first = records.get(firstId)!;
        records.set(firstId, { ...first, status: 'succeeded' });
        await readUntil(
          `"id":"${firstId}","projectId":"${projectId}","targetNodeId":"node","status":"succeeded"`,
        );
        const nextId = 'sse-run-202';
        const nextTime = new Date(Date.parse(updatedAt) + 1);
        records.set(nextId, { ...first, id: nextId, updatedAt: nextTime.toISOString() });
        await readUntil(`"id":"${nextId}"`);
        get.mockClear();
        await vi.waitFor(() => expect(changes).toHaveBeenCalledWith(projectId, nextTime));
        expect(get).not.toHaveBeenCalledWith(firstId);
        expect(get).not.toHaveBeenCalledWith(lastId);
        await reader.cancel();
      } finally {
        controller.abort();
        await streamApp.close();
      }
    },
  );
});

describe('webhook and run idempotency boundaries', () => {
  it('applies a New API callback to the matching run and provider job', async () => {
    let releaseExecutor!: () => void;
    let signalProviderReady!: () => void;
    const executorReleased = new Promise<void>((resolve) => {
      releaseExecutor = resolve;
    });
    const providerReady = new Promise<void>((resolve) => {
      signalProviderReady = resolve;
    });
    const runService = new MemoryRunService({
      stepDelayMs: 0,
      providerName: 'newapi',
      executor: async (request) => {
        await request.onProviderJob?.({
          provider: 'newapi',
          platformJobId: 'platform-webhook-app',
          status: 'submitted',
          progress: 5,
          payload: {
            workflowNodeId: 'node_webhook_app',
            videoProgress: { stage: 'submitted', internal: 'not-public' },
          },
        });
        signalProviderReady();
        await executorReleased;
        return {
          result: {
            provider: 'newapi',
            summary: 'webhook output',
            targetNodeId: 'node_webhook_app',
            mediaType: 'video',
            inputCount: 0,
          },
        };
      },
    });
    const webhookEventStore = new MemoryWebhookEventStore();
    const runPersistence = {
      upsertProviderJob: vi.fn(),
      updateRun: vi.fn(),
    };
    const settingsStore = new MemoryAiSettingsStore('synthetic-webhook-settings');
    settingsStore.update({
      baseUrl: 'https://newapi.example.test/v1',
      apiKey: 'synthetic-webhook-key',
    });
    const credentialId = settingsStore.listCredentials()[0]!.id;
    settingsStore.replaceModels(
      [
        {
          id: 'video-model',
          name: 'Video model',
          mediaTypes: ['video'],
          refreshedAt: appModelRefreshedAt,
        },
      ],
      credentialId,
    );
    const webhookApp = buildApp({
      logger: false,
      runService,
      webhookEventStore,
      runPersistence,
      settingsStore,
    });

    try {
      const project = await webhookApp.inject({
        method: 'POST',
        url: '/v1/projects',
        payload: { name: 'Webhook lifecycle' },
      });
      const projectId = project.json().project.id;
      await webhookApp.inject({
        method: 'PATCH',
        url: `/v1/projects/${projectId}/canvas`,
        payload: {
          revision: 0,
          nodes: [
            {
              id: 'node_webhook_app',
              type: 'video',
              position: { x: 0, y: 0 },
              data: {
                label: 'Video',
                mediaType: 'video',
                mode: 'generate',
                modelAlias: 'video-model',
                credentialId,
              },
            },
          ],
          edges: [],
        },
      });
      const created = await webhookApp.inject({
        method: 'POST',
        url: '/v1/nodes/node_webhook_app/runs',
        payload: { projectId },
      });
      expect(created.statusCode).toBe(202);
      expect(created.json().run.videoProgress).toBeUndefined();
      await providerReady;

      const getPublicRun = async () => {
        const response = await webhookApp.inject({
          method: 'GET',
          url: `/v1/runs/${created.json().run.id}`,
        });
        expect(response.statusCode).toBe(200);
        return response.json().run;
      };
      expect((await getPublicRun()).videoProgress).toEqual({ stage: 'submitted' });

      const callback = await webhookApp.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload: {
          eventId: 'webhook-event-app-1',
          taskId: 'platform-webhook-app',
          status: 'running',
          progress: 95,
          videoProgress: { stage: 'completed', percent: 100 },
          workflowNodeId: 'other',
          authorization: 'must-not-appear-in-run',
        },
      });
      expect(callback.statusCode).toBe(202);
      expect(callback.json()).toMatchObject({
        accepted: true,
        deduplicated: false,
        processed: true,
        status: 'processed',
        attempt: 1,
        updatedRunId: created.json().run.id,
      });
      await expect(webhookEventStore.get('webhook-event-app-1')).resolves.toMatchObject({
        status: 'processed',
        attempt: 1,
      });
      expect(runPersistence.upsertProviderJob).toHaveBeenCalledWith(
        expect.objectContaining({
          providerJob: expect.objectContaining({
            platformJobId: 'platform-webhook-app',
            status: 'running',
          }),
        }),
      );
      expect(runPersistence.updateRun).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: created.json().run.id,
          status: 'processing',
        }),
      );

      const current = await webhookApp.inject({
        method: 'GET',
        url: `/v1/runs/${created.json().run.id}`,
      });
      expect(current.json().run).toMatchObject({
        status: 'processing',
        progress: 95,
        videoProgress: { stage: 'running', percent: 95 },
        platformJobId: 'platform-webhook-app',
        snapshot: { canvasRevision: 1, inputCount: 0, inputs: [] },
      });
      expect(current.json().run.providerJob).toBeUndefined();
      const history = await webhookApp.inject({
        method: 'GET',
        url: `/v1/projects/${projectId}/runs`,
      });
      expect(history.statusCode).toBe(200);
      expect(history.json().runs).toEqual([
        expect.objectContaining({
          id: created.json().run.id,
          platformJobId: 'platform-webhook-app',
          videoProgress: { stage: 'running', percent: 95 },
        }),
      ]);
      expect(history.json().runs[0].providerJob).toBeUndefined();
      const internalCurrent = await runService.get(created.json().run.id);
      expect(internalCurrent).toBeDefined();
      expect(internalCurrent!).toMatchObject({
        providerJob: {
          platformJobId: 'platform-webhook-app',
          status: 'running',
          progress: 95,
          payload: {
            eventId: 'webhook-event-app-1',
            taskId: 'platform-webhook-app',
            status: 'running',
            progress: 95,
          },
        },
      });
      expect(JSON.stringify(current.json())).not.toContain('must-not-appear-in-run');
      for (const [index, [data, expected]] of (
        [
          [
            { status: 'queued', progress: 0 },
            { stage: 'queued', percent: 0 },
          ],
          [
            { status: 'in_progress', progress: '78%' },
            { stage: 'running', percent: 78 },
          ],
          [
            { status: 'running', progress: 0.35 },
            { stage: 'running', percent: 35 },
          ],
          [{ status: 'running' }, { stage: 'running' }],
          [{ status: 'running', progress: 101 }, { stage: 'running' }],
          [
            { status: 'running', progress: 100 },
            { stage: 'running', percent: 100 },
          ],
        ] as const
      ).entries()) {
        const response = await webhookApp.inject({
          method: 'POST',
          url: '/v1/webhooks/newapi',
          payload: {
            eventId: `webhook-progress-${index}`,
            taskId: 'platform-webhook-app',
            data,
            videoProgress: { stage: 'completed', percent: 100 },
          },
        });
        expect(response.statusCode).toBe(202);
        const run = await getPublicRun();
        expect(run.status).toBe('processing');
        expect(run.progress).toBeGreaterThanOrEqual(95);
        expect(run.videoProgress).toEqual(expected);
      }
    } finally {
      releaseExecutor();
      await webhookApp.close();
    }
  });

  it('deduplicates New API webhook event ids without applying the update twice', async () => {
    const runService = new MemoryRunService({ providerName: 'newapi' });
    const applyProviderWebhook = vi.spyOn(runService, 'applyProviderWebhook');
    const webhookApp = buildApp({ logger: false, runService });

    try {
      const payload = { eventId: 'event_1', taskId: 'task_1', status: 'running' };
      const first = await webhookApp.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload,
      });
      const second = await webhookApp.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload,
      });
      expect(first.statusCode).toBe(202);
      expect(second.statusCode).toBe(202);
      expect(second.json()).toMatchObject({
        accepted: true,
        deduplicated: true,
        eventId: 'event_1',
      });
      expect(applyProviderWebhook).toHaveBeenCalledTimes(1);
    } finally {
      await webhookApp.close();
    }
  });

  it('keeps a callback without a platform job id retryable instead of processed', async () => {
    const webhookEventStore = new MemoryWebhookEventStore();
    const webhookApp = buildApp({ logger: false, webhookEventStore });

    try {
      const response = await webhookApp.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload: { eventId: 'event-missing-platform-job', status: 'running' },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: 'webhook platform job id is required',
        code: 'invalid_webhook',
        eventId: 'event-missing-platform-job',
      });
      await expect(webhookEventStore.get('event-missing-platform-job')).resolves.toMatchObject({
        status: 'failed',
        attempt: 1,
        lastError: 'webhook platform job id is required',
      });
    } finally {
      await webhookApp.close();
    }
  });

  it('marks a failed callback retryable and processes it on the next delivery', async () => {
    const runService = new MemoryRunService({ providerName: 'newapi' });
    const applyProviderWebhook = vi
      .spyOn(runService, 'applyProviderWebhook')
      .mockRejectedValueOnce(new Error('synthetic webhook failure'));
    const webhookEventStore = new MemoryWebhookEventStore();
    const webhookApp = buildApp({ logger: false, runService, webhookEventStore });

    try {
      const payload = { eventId: 'event-retry', taskId: 'task-retry', status: 'running' };
      const failed = await webhookApp.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload,
      });
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toMatchObject({
        error: 'internal server error',
        code: 'internal_error',
        requestId: expect.any(String),
      });
      expect(failed.body).not.toContain('synthetic webhook failure');
      await expect(webhookEventStore.get('event-retry')).resolves.toMatchObject({
        status: 'failed',
        lastError: 'synthetic webhook failure',
      });

      applyProviderWebhook.mockResolvedValue(undefined);
      const retried = await webhookApp.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        payload,
      });
      expect(retried.statusCode).toBe(202);
      expect(retried.json()).toMatchObject({
        accepted: true,
        deduplicated: false,
        processed: true,
        status: 'processed',
        attempt: 2,
        eventId: 'event-retry',
      });
      await expect(webhookEventStore.get('event-retry')).resolves.toMatchObject({
        status: 'processed',
        attempt: 2,
      });
      expect(applyProviderWebhook).toHaveBeenCalledTimes(2);
    } finally {
      await webhookApp.close();
    }
  });

  it('returns the same run for repeated idempotency keys', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/v1/projects',
      payload: { name: 'Idempotent run' },
    });
    const projectId = create.json().project.id;
    await app.inject({
      method: 'PATCH',
      url: `/v1/projects/${projectId}/canvas`,
      payload: {
        revision: 0,
        nodes: [
          {
            id: 'node_text_idempotent',
            type: 'text',
            position: { x: 0, y: 0 },
            data: { label: 'Generate', mediaType: 'text', mode: 'generate' },
          },
        ],
        edges: [],
      },
    });
    const payload = { projectId, idempotencyKey: 'client-run-1' };
    const first = await app.inject({
      method: 'POST',
      url: '/v1/nodes/node_text_idempotent/runs',
      payload,
    });
    const second = await app.inject({
      method: 'POST',
      url: '/v1/nodes/node_text_idempotent/runs',
      headers: { 'idempotency-key': 'client-run-1' },
      payload: { projectId },
    });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(second.json().run.id).toBe(first.json().run.id);
  });
});

describe('API development CORS defaults', () => {
  it.each(['http://127.0.0.1:5173', 'http://localhost:5173'])(
    'allows the development origin %s',
    async (origin) => {
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('CORS_ORIGIN', '');
      const corsApp = buildApp({ logger: false });
      try {
        const response = await corsApp.inject({
          method: 'GET',
          url: '/health',
          headers: { origin },
        });
        expect(response.statusCode).toBe(200);
        expect(response.headers['access-control-allow-origin']).toBe(origin);

        const preflight = await corsApp.inject({
          method: 'OPTIONS',
          url: '/v1/projects/project-1/events',
          headers: {
            origin,
            'access-control-request-method': 'GET',
          },
        });
        expect(preflight.statusCode).toBe(204);
        expect(preflight.headers['access-control-allow-origin']).toBe(origin);
        const pricingPreflight = await corsApp.inject({
          method: 'OPTIONS',
          url: '/v1/admin/model-marketplace/newapi',
          headers: {
            origin,
            'access-control-request-method': 'PUT',
            'access-control-request-headers': 'authorization,content-type',
          },
        });
        expect(pricingPreflight.statusCode).toBe(204);
        expect(
          pricingPreflight.headers['access-control-allow-methods']
            ?.split(',')
            .map((method) => method.trim()),
        ).toContain('PUT');
      } finally {
        await corsApp.close();
        vi.unstubAllEnvs();
      }
    },
  );
});

describe('New API webhook signature bytes', () => {
  it('verifies the exact raw JSON bytes before parsing', async () => {
    vi.stubEnv('NEW_API_WEBHOOK_SECRET', 'synthetic-webhook-secret');
    const app = buildApp({ logger: false });
    const rawBody = '{\n  "eventId": "raw-event-1",\n  "taskId": "task-1"\n}\n';
    const signature = createHmac('sha256', 'synthetic-webhook-secret')
      .update(Buffer.from(rawBody, 'utf8'))
      .digest('hex');
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/newapi',
        headers: {
          'content-type': 'application/json',
          'x-newapi-signature': `sha256=${signature}`,
        },
        payload: rawBody,
      });
      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({ accepted: true, eventId: 'raw-event-1' });
    } finally {
      await app.close();
    }
  });
});

async function waitForRun(runId: string, expectedStatus: string) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const response = await app.inject({ method: 'GET', url: `/v1/runs/${runId}` });
    const run = response.json().run;
    if (run.status === expectedStatus) return run;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`run ${runId} did not reach ${expectedStatus}`);
}
