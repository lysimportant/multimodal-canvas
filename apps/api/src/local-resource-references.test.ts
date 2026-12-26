import { VIDEO_FILE_MAX_BYTES, type RunSnapshot } from '@multimodal-canvas/domain';
import { NewApiProvider, NewApiVideoProvider } from '@multimodal-canvas/providers';
import { createProviderAssetUrlSignerFromEnvironment } from '@multimodal-canvas/credential-crypto';
import { describe, expect, it, vi } from 'vitest';

import { withAssetOwnershipPolicy } from './asset-ownership';
import { MemoryAssetStore } from './assets';
import { withLocalResourceReferences } from './local-resource-references';
import { createNewApiRunExecutor } from './newapi-run-executor';
import { MemoryProjectStore } from './projects';
import type { RunExecutorRequest } from './runs';

describe('本地资源发送前的授权复查', () => {
  it.each(['Yuan-Seedance-2.5-LJ-Full', '视频超分'])(
    '%s 已有公共任务恢复时不重新读取已失效的素材',
    async (modelAlias) => {
      const snapshot: RunSnapshot = {
        projectId: 'resume-project',
        canvasRevision: 1,
        targetNodeId: 'video',
        modelAlias,
        parameters: { resolution: 'legacy-value' },
        submittedAt: '2026-10-07T00:00:00.000Z',
        nodes: [
          {
            id: 'video',
            type: 'video',
            position: { x: 0, y: 0 },
            data: {
              label: '恢复视频',
              mediaType: 'video',
              mode: 'generate',
              videoMode: 'omni_reference',
            },
          },
        ],
        edges: [],
        inputs: [],
        promptMentions: [
          {
            nodeId: 'video',
            mentionId: 'old-image',
            assetId: 'deleted-image',
            assetVersion: 1,
            mediaType: 'image',
            label: '旧原图',
            blockOrder: 0,
          },
        ],
      };
      const assetStore = new MemoryAssetStore();
      const projectStore = new MemoryProjectStore();
      const readAsset = vi.spyOn(assetStore, 'get');
      const readProject = vi.spyOn(projectStore, 'get');
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          id: 'task_video_existing',
          status: 'completed',
          url: 'https://cdn.example.test/resumed.mp4',
        }),
      );
      const provider = new NewApiVideoProvider({
        baseUrl: 'https://newapi.example.test/v1',
        apiKey: 'synthetic-resume-key',
        fetchImpl,
        pollIntervalMs: 0,
        maxPollAttempts: 1,
      });
      const executor = withLocalResourceReferences(
        (request) => provider.execute(request),
        assetStore,
        projectStore,
        1024,
      );
      const request = {
        snapshot,
        providerJob: {
          provider: 'newapi',
          platformJobId: 'task_video_existing',
          payload: { contract: 'newapi-video-v1' },
        },
      };
      await (typeof executor === 'function' ? executor(request) : executor.execute(request));
      expect(readAsset).not.toHaveBeenCalled();
      expect(readProject).not.toHaveBeenCalled();
      expect(fetchImpl).toHaveBeenCalledOnce();
      expect(fetchImpl.mock.calls[0]![0]).toBe(
        'https://newapi.example.test/v1/videos/task_video_existing',
      );
      expect(fetchImpl.mock.calls[0]![1]!.method).toBe('GET');
    },
  );

  it.each(
    ['during-next-read', 'during-prompt', 'project-during-prompt'].flatMap((stage) =>
      [
        {
          mediaType: 'text' as const,
          modelAlias: 'text-multimodal-test',
          assetType: 'image' as const,
        },
        {
          mediaType: 'video' as const,
          modelAlias: 'Yuan-Seedance-2.5-LJ-Full',
          assetType: 'image' as const,
        },
        { mediaType: 'video' as const, modelAlias: '视频超分', assetType: 'video' as const },
      ].map((model) => ({ stage, ...model })),
    ),
  )(
    '$modelAlias $stage 撤销后不发送 Provider 请求，也不重复读取文件',
    async ({ stage, mediaType, modelAlias, assetType }) => {
      const ownerId = 'resource-race-owner';
      const projectStore = new MemoryProjectStore();
      const project = await projectStore.create({ name: '资源授权复查' }, { ownerId });
      const assetStore = new MemoryAssetStore();
      const assets = await Promise.all(
        ['A', 'B'].map((label) =>
          assetStore.create({
            ownerId,
            name: `${label}.${assetType === 'video' ? 'mp4' : 'png'}`,
            mediaType: assetType,
            mimeType: assetType === 'video' ? 'video/mp4' : 'image/png',
            content: Buffer.from(`${assetType}-${label}`),
          }),
        ),
      );
      const first = assets[0]!;
      const second = assets[1]!;
      const originalReader = assetStore.getVersionContent.bind(assetStore);
      const reader = vi
        .spyOn(assetStore, 'getVersionContent')
        .mockImplementation(async (...args) => {
          const content = await originalReader(...args);
          if (stage === 'during-next-read' && args[0] === second.id) {
            await assetStore.setArchived(first.id, true);
          }
          return content;
        });
      const snapshot: RunSnapshot = {
        projectId: project.id,
        canvasRevision: 0,
        targetNodeId: 'text-target',
        modelAlias,
        parameters: mediaType === 'video' ? { duration: 5 } : {},
        submittedAt: new Date().toISOString(),
        nodes: [
          {
            id: 'text-target',
            type: mediaType,
            position: { x: 0, y: 0 },
            data: {
              label: '比较图片',
              mediaType,
              mode: 'generate',
              ...(mediaType === 'video' ? { videoMode: 'omni_reference' as const } : {}),
              promptDocument: {
                version: 1,
                blocks: [
                  { type: 'text', text: 'Compare the references.' },
                  ...assets.map((asset, index) => ({
                    type: 'mention' as const,
                    mentionId: `image-${index}`,
                    assetId: asset.id,
                    assetVersion: 1,
                    mediaType: assetType,
                    label: asset.name,
                  })),
                ],
              },
            },
          },
        ],
        edges: [],
        inputs: [],
        promptMentions: assets.map((asset, index) => ({
          nodeId: 'text-target',
          mentionId: `image-${index}`,
          assetId: asset.id,
          assetVersion: 1,
          mediaType: assetType,
          label: asset.name,
          blockOrder: index + 1,
        })),
      };
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ choices: [{ message: { content: 'ACCEPTANCE_OK' } }] }));
      const providerOptions = {
        baseUrl: 'https://newapi.example.test/v1',
        apiKey: 'synthetic-resource-race-key',
        fetchImpl,
      };
      const provider =
        mediaType === 'video'
          ? new NewApiVideoProvider({ ...providerOptions, videoContract: 'newapi-video-v1' })
          : new NewApiProvider(providerOptions);
      const executor = withLocalResourceReferences(
        (request) => provider.execute(request),
        withAssetOwnershipPolicy(assetStore, projectStore),
        projectStore,
        1024,
        createProviderAssetUrlSignerFromEnvironment({
          CANVAS_WEB_URL: 'https://canvas.example.com',
          API_JWT_SECRET: 'synthetic-resource-race-signing-key',
        }),
      );
      const capture = vi.fn(async () => {
        if (stage === 'during-prompt') {
          const getOwnership = assetStore.getOwnership.bind(assetStore);
          vi.spyOn(assetStore, 'getOwnership').mockImplementation((id) =>
            id === first.id
              ? Promise.resolve({ ownerId: 'different-owner', projectId: null })
              : getOwnership(id),
          );
        }
        if (stage === 'project-during-prompt') {
          await projectStore.setArchived(project.id, true);
        }
      });
      const request = {
        snapshot,
        userId: ownerId,
        runId: 'resource-race-run',
        attempt: 1,
        onRequestPrompt: capture,
      };

      await expect(
        typeof executor === 'function' ? executor(request) : executor.execute(request),
      ).rejects.toThrow(stage === 'project-during-prompt' ? '项目' : first.id);

      expect(fetchImpl).not.toHaveBeenCalled();
      expect(capture).toHaveBeenCalledTimes(stage === 'during-next-read' ? 0 : 1);
      expect(reader).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(snapshot)).not.toContain(';base64,');
      expect(JSON.stringify(snapshot)).not.toContain('access_token');
    },
  );
});

describe('本地视频超分素材', () => {
  async function fixture(
    kind: 'attached' | 'linked',
    options?: {
      configuredMaxBytes?: number;
      sizeBytes?: number;
      actualSizeBytes?: number;
      mediaType?: 'video' | 'image';
    },
  ) {
    const ownerId = 'upscale-owner';
    const projectStore = new MemoryProjectStore();
    const project = await projectStore.create({ name: '视频超分' }, { ownerId });
    const assetStore = new MemoryAssetStore();
    const mediaType = options?.mediaType ?? 'video';
    const asset = await assetStore.create({
      ...(kind === 'linked' ? { projectId: project.id } : {}),
      ownerId,
      name: mediaType === 'video' ? 'source.mp4' : 'source.png',
      mediaType,
      mimeType: mediaType === 'video' ? 'video/mp4' : 'image/png',
      content: Buffer.from([0, 127, 255]),
    });
    await assetStore.createVersion(asset.id, { content: Buffer.from([2, 3]) });
    const snapshot: RunSnapshot = {
      projectId: project.id,
      canvasRevision: 1,
      targetNodeId: 'target',
      modelAlias: '视频超分',
      submittedAt: '2026-10-07T00:00:00.000Z',
      parameters: {},
      nodes: [
        {
          id: 'target',
          type: 'video',
          position: { x: 0, y: 0 },
          data: {
            label: '超分节点',
            mediaType: 'video',
            mode: 'generate',
            videoMode: 'omni_reference',
          },
        },
      ],
      edges: [],
      inputs: [],
    };
    if (kind === 'linked') {
      snapshot.inputs.push({
        nodeId: 'source',
        role: 'content',
        sortOrder: 0,
        sourceAssetId: asset.id,
        sourceAssetVersion: 1,
        snapshot: {
          id: 'source',
          type: 'video',
          position: { x: 0, y: 0 },
          data: {
            label: asset.name,
            mediaType: 'video',
            mode: 'source',
            assetId: asset.id,
            contentUrl: `/v1/assets/${asset.id}/versions/1/content`,
          },
        },
      });
    } else {
      const mention = {
        mentionId: 'attached_0',
        assetId: asset.id,
        assetVersion: 1,
        mediaType,
        label: asset.name,
      };
      snapshot.promptMentions = [{ ...mention, nodeId: 'target', blockOrder: 0 }];
      snapshot.nodes[0]!.data.promptDocument = {
        version: 1,
        blocks: [{ ...mention, type: 'mention', inline: true, executionOnly: true }],
      };
    }
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: 'upscale-task', status: 'queued' }))
      .mockResolvedValueOnce(
        Response.json({
          id: 'upscale-task',
          status: 'completed',
          url: 'https://cdn.example.test/output.mp4',
        }),
      );
    const inspectProviderRequest = vi.fn<(request: RunExecutorRequest) => void>();
    const provider = createNewApiRunExecutor({
      settingsStore: {
        getProviderCredentials: () => ({
          baseUrl: 'https://newapi.example.test/v1',
          apiKey: 'synthetic-local-key',
        }),
      },
      videoPollIntervalMs: 0,
      videoMaxPollAttempts: 1,
      providerFactory: {
        createStandard: () => {
          throw new Error('超分固定使用已配置的视频 Provider');
        },
        createVideo: (options) => {
          const videoProvider = new NewApiVideoProvider({ ...options, fetchImpl });
          return {
            execute: (request) => {
              inspectProviderRequest(request);
              return videoProvider.execute(request);
            },
          };
        },
      },
    });
    const signUrl = vi.fn(() => 'https://canvas.example.test/unused');
    const currentAssetReader = vi.spyOn(assetStore, 'get');
    const reader = vi.spyOn(assetStore, 'getVersionContent');
    const sizeBytes = options?.sizeBytes;
    if (sizeBytes !== undefined) {
      const versions = await assetStore.listVersions(asset.id);
      vi.spyOn(assetStore, 'listVersions').mockResolvedValue(
        versions.map((version) => (version.version === 1 ? { ...version, sizeBytes } : version)),
      );
    }
    if (options?.actualSizeBytes !== undefined) {
      // 本用例只检查已读取对象的长度合同，保留实际传输的合成视频字节。
      const fixtureBytes = Buffer.from([0, 127, 255]);
      Object.defineProperty(fixtureBytes, 'byteLength', { value: options.actualSizeBytes });
      reader.mockResolvedValueOnce(fixtureBytes);
    }
    const wrapped = withLocalResourceReferences(
      provider,
      withAssetOwnershipPolicy(assetStore, projectStore),
      projectStore,
      options ? options.configuredMaxBytes : 1024,
      kind === 'linked' ? signUrl : undefined,
    );
    const onRequestPrompt = vi.fn();
    const request: RunExecutorRequest = {
      snapshot,
      userId: ownerId,
      runId: 'upscale-run',
      onProviderJob: vi.fn(),
      onRequestPrompt,
    };
    const execute = () =>
      typeof wrapped === 'function' ? wrapped(request) : wrapped.execute(request);
    return {
      execute,
      fetchImpl,
      signUrl,
      reader,
      currentAssetReader,
      request,
      asset,
      onRequestPrompt,
      inspectProviderRequest,
    };
  }

  it('默认接受恰好 200 MiB 的固定版本，不读取当前版本', async () => {
    const { execute, reader, currentAssetReader, fetchImpl } = await fixture('linked', {
      sizeBytes: VIDEO_FILE_MAX_BYTES,
      actualSizeBytes: VIDEO_FILE_MAX_BYTES,
    });
    await execute();
    expect(reader).toHaveBeenCalledOnce();
    expect(currentAssetReader).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: '视频默认超限 1 字节', sizeBytes: VIDEO_FILE_MAX_BYTES + 1 },
    {
      name: '视频配置不能超过共享上限',
      configuredMaxBytes: VIDEO_FILE_MAX_BYTES + 1,
      sizeBytes: VIDEO_FILE_MAX_BYTES + 1,
    },
    { name: '显式视频小限额', configuredMaxBytes: 2, sizeBytes: 3 },
    { name: '默认非视频限额', mediaType: 'image' as const, sizeBytes: 50 * 1024 * 1024 + 1 },
  ])('在读文件前拒绝$name', async (options) => {
    const { execute, reader, fetchImpl } = await fixture('attached', options);
    await expect(execute()).rejects.toThrow('冻结版本超出大小限制');
    expect(reader).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('元数据在限额内时仍拒绝实际超限的文件', async () => {
    const { execute, reader, fetchImpl } = await fixture('linked', {
      sizeBytes: VIDEO_FILE_MAX_BYTES,
      actualSizeBytes: VIDEO_FILE_MAX_BYTES + 1,
    });
    await expect(execute()).rejects.toThrow('冻结版本内容大小不符合记录');
    expect(reader).toHaveBeenCalledOnce();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['attached', 'linked'] as const)(
    '%s 只读取用户授权的冻结版本，通过 Blob 交给 Provider',
    async (kind) => {
      const {
        execute,
        fetchImpl,
        signUrl,
        reader,
        asset,
        request,
        onRequestPrompt,
        inspectProviderRequest,
      } = await fixture(kind);
      const snapshot = structuredClone(request.snapshot);
      const path = `/v1/assets/${encodeURIComponent(asset.id)}/versions/1/content`;
      inspectProviderRequest.mockImplementation((prepared) => {
        expect(prepared.upscaleFiles?.size).toBe(1);
        const file = prepared.upscaleFiles?.get(path);
        expect(file).toBeInstanceOf(Blob);
        expect(file).toMatchObject({ type: 'video/mp4', size: 3 });
        if (kind === 'attached') {
          expect(prepared.resolvedMentions).toEqual([
            expect.objectContaining({
              source: { kind: 'upscale-file', mimeType: 'video/mp4', path },
            }),
          ]);
        } else {
          expect(prepared.snapshot.inputs[0]!.snapshot.data.contentUrl).toBe(path);
        }
        expect(JSON.stringify(prepared.snapshot)).not.toContain('data:video/');
      });
      await execute();
      expect(inspectProviderRequest).toHaveBeenCalledOnce();
      expect(inspectProviderRequest.mock.calls[0]![0].upscaleFiles?.size).toBe(0);
      expect(reader).toHaveBeenCalledExactlyOnceWith(
        asset.id,
        1,
        expect.objectContaining({ ownerId: request.userId }),
      );
      expect(signUrl).not.toHaveBeenCalled();
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe('https://newapi.example.test/v1/videos');
      const body = init?.body as FormData;
      expect([...body.keys()]).toEqual(['model', 'video']);
      const file = body.get('video') as File;
      expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([0, 127, 255]);
      expect(onRequestPrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [],
          resources: [
            expect.objectContaining({ assetId: asset.id, assetVersion: 1, mediaType: 'video' }),
          ],
        }),
      );
      expect(JSON.stringify(onRequestPrompt.mock.calls)).not.toContain(path);
      expect(request.snapshot).toEqual(snapshot);
      expect(request.upscaleFiles).toBeUndefined();
    },
  );

  it('同一冻结文件的连线和上传引用共用一次读取', async () => {
    const { execute, fetchImpl, reader, asset, request } = await fixture('linked');
    const mention = {
      mentionId: 'attached_0',
      assetId: asset.id,
      assetVersion: 1,
      mediaType: 'video' as const,
      label: asset.name,
    };
    request.snapshot.promptMentions = [{ ...mention, nodeId: 'target', blockOrder: 0 }];
    request.snapshot.nodes[0]!.data.promptDocument = {
      version: 1,
      blocks: [{ ...mention, type: 'mention', inline: true, executionOnly: true }],
    };

    await execute();
    expect(reader).toHaveBeenCalledOnce();
    expect((fetchImpl.mock.calls[0]![1]!.body as FormData).getAll('video')).toHaveLength(1);
  });

  it('执行器在发送前抛错时清空本次文件', async () => {
    const { execute, fetchImpl, inspectProviderRequest } = await fixture('linked');
    inspectProviderRequest.mockImplementation((prepared) => {
      expect(prepared.upscaleFiles?.size).toBe(1);
      throw new Error('synthetic provider setup failure');
    });
    await expect(execute()).rejects.toThrow('synthetic provider setup failure');
    expect(inspectProviderRequest.mock.calls[0]![0].upscaleFiles?.size).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { contentUrl: 'data:video/mp4;base64,AA==', withAssetId: false, role: 'mask' },
    { contentUrl: 'https://cdn.example.test/unowned.mp4', withAssetId: false, role: 'content' },
    { contentUrl: 'data:video/mp4;base64,AA==', withAssetId: true, role: 'content' },
  ] as const)(
    '拒绝未经固定版本读取的素材 $contentUrl',
    async ({ contentUrl, withAssetId, role }) => {
      const { execute, fetchImpl, reader, request } = await fixture('linked');
      const input = request.snapshot.inputs[0]!;
      input.role = role;
      input.snapshot.data.contentUrl = contentUrl;
      if (!withAssetId) {
        delete input.sourceAssetId;
        delete input.snapshot.data.assetId;
      }
      await expect(execute()).rejects.toThrow(/冻结版本|冻结视频资产/);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(reader).not.toHaveBeenCalled();
    },
  );

  it('读取视频期间取消后停止提交', async () => {
    const { execute, fetchImpl, reader, request, onRequestPrompt } = await fixture('attached');
    let cancelled = false;
    request.isCancelled = () => cancelled;
    reader.mockImplementationOnce(async () => {
      cancelled = true;
      return Buffer.from([0, 127, 255]);
    });
    await expect(execute()).rejects.toThrow('已取消');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onRequestPrompt).not.toHaveBeenCalled();
  });
});
