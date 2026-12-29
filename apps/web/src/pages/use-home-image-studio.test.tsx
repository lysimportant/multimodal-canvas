import '@testing-library/jest-dom/vitest';

import type { Asset } from '@multimodal-canvas/domain';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearAuthSession, persistAuthSession } from '../auth-client';
import {
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from '../state/workspace-preferences';
import type { ModelEntry } from '../workspace/contracts';
import {
  modelSelectionKey,
  sortImageModels,
  sortModelsByMediaType,
  useHomeImageStudio,
} from './use-home-image-studio';

function makeWrapper() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function makeModel(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return {
    id: 'flux-pro',
    name: 'Flux Pro',
    mediaTypes: ['image'],
    group: 'default',
    credentialId: 'cred-1',
    available: true,
    availability: 'available',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('useHomeImageStudio helpers', () => {
  it('filters to available image models and sorts recommended models first', () => {
    const models = [
      makeModel({ id: 'text-1', name: 'GPT', mediaTypes: ['text'] }),
      makeModel({ id: 'off-1', name: 'Disabled', availability: 'unavailable' }),
      makeModel({ id: 'img-b', name: 'Bravo', group: 'alpha' }),
      makeModel({ id: 'img-rec-2', name: 'Rec 2', recommended: true, recommendedOrder: 2 }),
      makeModel({ id: 'img-rec-1', name: 'Rec 1', recommended: true, recommendedOrder: 1 }),
      makeModel({ id: 'vid-1', name: 'Seedance 2.5', mediaTypes: ['video'], group: 'video' }),
      makeModel({
        id: 'vid-rec',
        name: 'Wan 3',
        mediaTypes: ['video'],
        recommended: true,
        recommendedOrder: 1,
      }),
    ];
    expect(sortImageModels(models).map((m) => m.id)).toEqual(['img-rec-1', 'img-rec-2', 'img-b']);
    expect(sortModelsByMediaType(models, 'video').map((m) => m.id)).toEqual(['vid-rec', 'vid-1']);
    expect(modelSelectionKey({ id: 'm1', credentialId: 'c1' })).not.toBe(
      modelSelectionKey({ id: 'm1', credentialId: 'c2' }),
    );
  });
});

describe('useHomeImageStudio hook', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearAuthSession();
    useWorkspacePreferences.setState(workspacePreferenceDefaults);
    if (!URL.createObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', {
        writable: true,
        value: vi.fn(() => 'blob:mock-preview'),
      });
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-preview');
    }
    if (!URL.revokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', {
        writable: true,
        value: vi.fn(),
      });
    } else {
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    }
  });

  afterEach(() => {
    cleanup();
    clearAuthSession();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('makes zero network calls when anonymous', () => {
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetcher);

    const { result } = renderHook(() => useHomeImageStudio({}), {
      wrapper: makeWrapper(),
    });

    expect(result.current.models).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('uploads temp file, creates workbench project, submits generation once, and polls to succeeded', async () => {
    persistAuthSession({
      user: {
        id: 'user-1',
        email: 'sui@example.com',
        displayName: 'Sui',
        role: 'user',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const uploadedAsset: Asset = {
      id: 'asset-temp-1',
      name: 'ref.png',
      mediaType: 'image',
      mimeType: 'image/png',
      sizeBytes: 4,
      latestVersion: 1,
      status: 'ready',
      contentUrl: '/v1/assets/asset-temp-1/versions/1/content',
      tags: [],
    };

    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, 'http://localhost:3000').pathname;
      const method = init?.method ?? 'GET';
      const parsedBody =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, path, body: parsedBody });

      if (path === '/v1/models') {
        return jsonResponse({
          models: [
            makeModel({ id: 'img-fast', name: 'Fast Img', credentialId: 'cred-fast' }),
            makeModel({
              id: 'img-best',
              name: 'Best Img',
              credentialId: 'cred-best',
              recommended: true,
              recommendedOrder: 1,
            }),
            makeModel({
              id: 'vid-a',
              name: 'Seedance 2.5',
              mediaTypes: ['video'],
              credentialId: 'cred-vid-a',
              recommended: true,
              recommendedOrder: 1,
            }),
            makeModel({
              id: 'vid-b',
              name: 'Wan 3',
              mediaTypes: ['video'],
              credentialId: 'cred-vid-b',
            }),
          ],
        });
      }
      if (path === '/v1/assets/uploads/init' && method === 'POST') {
        return jsonResponse({
          uploadId: 'up-1',
          uploadUrl: '/v1/assets/uploads/up-1',
          completeUrl: '/v1/assets/uploads/complete',
        });
      }
      if (path === '/v1/assets/uploads/up-1' && method === 'PUT') {
        return new Response(null, { status: 204 });
      }
      if (path === '/v1/assets/uploads/complete' && method === 'POST') {
        return jsonResponse({ asset: uploadedAsset });
      }
      if (path === '/v1/workbench/project' && method === 'POST') {
        return jsonResponse({
          projectId: 'proj-wb-1',
          canvas: { revision: 0, nodes: [], edges: [], groups: [] },
        });
      }
      if (path === '/v1/projects/proj-wb-1/canvas' && method === 'PATCH') {
        return jsonResponse({
          canvas: {
            ...(parsedBody as Record<string, unknown>),
            revision: 1,
          },
        });
      }
      if (/^\/v1\/nodes\/home_img_.+\/runs$/.test(path) && method === 'POST') {
        return jsonResponse(
          {
            run: {
              id: 'run-home-1',
              projectId: 'proj-wb-1',
              targetNodeId: path.split('/')[3],
              status: 'running',
              progress: 35,
              createdAt: '2026-12-19T00:00:00.000Z',
              updatedAt: '2026-12-19T00:00:00.000Z',
            },
          },
          202,
        );
      }
      if (path === '/v1/runs/run-home-1' && method === 'GET') {
        return jsonResponse({
          run: {
            id: 'run-home-1',
            projectId: 'proj-wb-1',
            targetNodeId: 'home_img_1',
            status: 'succeeded',
            progress: 100,
            result: {
              asset: {
                assetId: 'asset-out-1',
                version: 1,
                mimeType: 'image/png',
                sizeBytes: 1234,
                contentUrl: '/v1/assets/asset-out-1/versions/1/content',
              },
            },
          },
        });
      }
      return jsonResponse({ error: `unexpected ${method} ${path}` }, 404);
    });
    vi.stubGlobal('fetch', fetcher);

    // 强制走 fetch PUT 分支以避免 jsdom XHR 拦截差异。
    const origXhr = globalThis.XMLHttpRequest;
    // @ts-expect-error test override
    globalThis.XMLHttpRequest = undefined;

    const onRefreshCredits = vi.fn();
    const onGenerationSucceeded = vi.fn();

    try {
      const { result } = renderHook(
        () =>
          useHomeImageStudio({
            userId: 'user-1',
            onRefreshCredits,
            onGenerationSucceeded,
          }),
        { wrapper: makeWrapper() },
      );

      await waitFor(() => expect(result.current.models).toHaveLength(2));
      expect(result.current.selectedModel?.id).toBe('img-best');
      expect(result.current.videoModels?.map((m) => m.id)).toEqual(['vid-a', 'vid-b']);
      expect(result.current.selectedVideoModel?.id).toBe('vid-a');

      // 独立切换视频模型并验证持久化不影响图片模型选择
      act(() => {
        result.current.setSelectedVideoModelKey?.(
          modelSelectionKey({ id: 'vid-b', credentialId: 'cred-vid-b' }),
        );
      });
      expect(result.current.selectedVideoModel?.id).toBe('vid-b');
      expect(result.current.selectedModel?.id).toBe('img-best');

      const file = new File([new Uint8Array([137, 80, 78, 71])], 'ref.png', {
        type: 'image/png',
      });
      await act(async () => {
        await result.current.uploadTempFiles([file]);
      });

      expect(result.current.tempFiles).toHaveLength(1);
      expect(result.current.tempFiles[0]?.error).toBeUndefined();
      expect(result.current.tempFiles[0]?.status).toBe('ready');
      expect(result.current.tempFiles[0]?.asset?.id).toBe('asset-temp-1');

      let ok = false;
      await act(async () => {
        ok = await result.current.generateImage({
          prompt: '雨夜霓虹少女',
          styleLabel: '电影感',
          aspectRatio: '16:9',
          resolution: '2K',
        });
      });

      expect(ok).toBe(true);
      expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/projects')).toBe(false);
      expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/workbench/project')).toBe(
        true,
      );
      const runCall = calls.find(
        (c) => c.method === 'POST' && /^\/v1\/nodes\/.+\/runs$/.test(c.path),
      );
      expect(runCall).toBeDefined();
      expect(runCall?.body).toMatchObject({
        projectId: 'proj-wb-1',
        canvasRevision: 1,
        modelAlias: 'img-best',
        credentialId: 'cred-best',
      });
      const patchCall = calls.find(
        (c) => c.method === 'PATCH' && c.path === '/v1/projects/proj-wb-1/canvas',
      );
      const patchedCanvas = patchCall?.body as {
        nodes: Array<{ data: { mode: string; assetId?: string } }>;
        edges: Array<{ targetHandle: string }>;
      };
      expect(
        patchedCanvas.nodes.some(
          (n) => n.data.mode === 'source' && n.data.assetId === 'asset-temp-1',
        ),
      ).toBe(true);
      expect(patchedCanvas.edges[0]?.targetHandle).toBe('input:referenceImage');

      await waitFor(() => expect(result.current.jobs[0]?.status).toBe('succeeded'), {
        timeout: 4000,
      });
      expect(result.current.jobs[0]?.resultAsset?.id).toBe('asset-out-1');
      expect(onRefreshCredits).toHaveBeenCalledTimes(1);
      expect(onGenerationSucceeded).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.XMLHttpRequest = origXhr;
    }
  });

  it('submits a 45s video job and polls the current upstream progress without changing image jobs', async () => {
    persistAuthSession({
      user: {
        id: 'user-1',
        email: 'sui@example.com',
        displayName: 'Sui',
        role: 'user',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const observations = [
      { id: 'previous-run', status: 'succeeded', videoProgress: { stage: 'completed' } },
      { videoProgress: { stage: 'running', percent: 98 } },
      { videoProgress: { stage: 'running', percent: 1 } },
      { videoProgress: { stage: 'running' } },
      {},
      { status: 'archiving', videoProgress: { stage: 'completed', percent: 100 } },
      {
        status: 'succeeded',
        result: {
          asset: {
            assetId: 'asset-vid-1',
            version: 1,
            mimeType: 'video/mp4',
            sizeBytes: 9876,
            contentUrl: '/v1/assets/asset-vid-1/versions/1/content',
          },
        },
      },
    ];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, 'http://localhost:3000').pathname;
      const method = init?.method ?? 'GET';
      const parsedBody =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, path, body: parsedBody });

      if (path === '/v1/models') {
        return jsonResponse({
          models: [
            makeModel({
              id: 'seedance-2.5',
              name: 'Seedance 2.5',
              mediaTypes: ['video'],
              credentialId: 'cred-vid-1',
            }),
          ],
        });
      }
      if (path === '/v1/workbench/project' && method === 'POST') {
        return jsonResponse({
          projectId: 'proj-wb-vid',
          canvas: { revision: 0, nodes: [], edges: [], groups: [] },
        });
      }
      if (path === '/v1/projects/proj-wb-vid/canvas' && method === 'PATCH') {
        return jsonResponse({
          canvas: {
            ...(parsedBody as Record<string, unknown>),
            revision: 1,
          },
        });
      }
      if (/^\/v1\/nodes\/home_vid_.+\/runs$/.test(path) && method === 'POST') {
        return jsonResponse(
          {
            run: {
              id: 'run-vid-1',
              projectId: 'proj-wb-vid',
              targetNodeId: path.split('/')[3],
              status: 'processing',
              progress: 95,
              platformJobId: 'provider-video-1',
              videoProgress: { stage: 'queued', percent: 0 },
            },
          },
          202,
        );
      }
      if (path === '/v1/runs/run-vid-1' && method === 'GET') {
        return jsonResponse({
          run: { id: 'run-vid-1', status: 'processing', progress: 95, ...observations.shift() },
        });
      }
      return jsonResponse({ error: `unexpected ${method} ${path}` }, 404);
    });
    vi.stubGlobal('fetch', fetcher);

    const { result } = renderHook(() => useHomeImageStudio({ userId: 'user-1' }), {
      wrapper: makeWrapper(),
    });

    await waitFor(() => expect(result.current.videoModels).toHaveLength(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    act(() => {
      result.current.attachExistingAsset({
        id: 'asset-ref-img',
        name: 'hero.png',
        mediaType: 'image',
        mimeType: 'image/png',
        sizeBytes: 100,
        latestVersion: 1,
        status: 'ready',
        contentUrl: '/v1/assets/asset-ref-img/versions/1/content',
        tags: [],
      });
    });

    let ok = false;
    await act(async () => {
      ok =
        (await result.current.generateVideo?.({
          prompt: '镜头缓缓推进雨夜长街 @图1',
          aspectRatio: '16:9',
          resolution: '720p',
          duration: 45,
          referenceMode: 'omni',
        })) ?? false;
    });

    expect(ok).toBe(true);
    expect(result.current.jobs).toHaveLength(0);
    expect(result.current.videoJobs).toHaveLength(1);
    expect(result.current.videoJobs?.[0]?.duration).toBe(45);
    expect(result.current.videoJobs?.[0]).toMatchObject({
      platformJobId: 'provider-video-1',
      videoProgress: { stage: 'queued', percent: 0 },
    });

    const nextPoll = () => act(() => vi.advanceTimersByTimeAsync(2000));
    await nextPoll();
    expect(result.current.videoJobs?.[0]).toMatchObject({
      status: 'processing',
      videoProgress: { stage: 'queued', percent: 0 },
    });
    for (const percent of [98, 1]) {
      await nextPoll();
      expect(result.current.videoJobs?.[0]?.videoProgress).toEqual({ stage: 'running', percent });
    }
    await nextPoll();
    expect(result.current.videoJobs?.[0]?.videoProgress).toEqual({ stage: 'running' });
    await nextPoll();
    expect(result.current.videoJobs?.[0]?.videoProgress).toBeUndefined();
    await nextPoll();
    expect(result.current.videoJobs?.[0]?.status).toBe('archiving');
    await nextPoll();
    expect(result.current.videoJobs?.[0]?.status).toBe('succeeded');
    expect(result.current.videoJobs?.[0]?.resultAsset?.mediaType).toBe('video');

    const runCall = calls.find(
      (c) => c.method === 'POST' && /^\/v1\/nodes\/home_vid_.+\/runs$/.test(c.path),
    );
    expect(runCall?.body).toMatchObject({
      modelAlias: 'seedance-2.5',
      credentialId: 'cred-vid-1',
      parameters: {
        aspectRatio: '16:9',
        resolution: '720p',
        duration: 45,
      },
    });
    const patchCall = calls.find(
      (c) => c.method === 'PATCH' && c.path === '/v1/projects/proj-wb-vid/canvas',
    );
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/projects')).toBe(false);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/workbench/project')).toBe(true);
    const patchedCanvas = patchCall?.body as {
      edges: Array<{ targetHandle: string }>;
    };
    expect(patchedCanvas.edges[0]?.targetHandle).toBe('input:referenceImage');
  });

  it('forwards Midjourney SWCP parameters when generating with a Midjourney model', async () => {
    persistAuthSession({
      user: {
        id: 'user-1',
        email: 'sui@example.com',
        displayName: 'Sui',
        role: 'user',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const path = new URL(url, 'http://localhost:3000').pathname;
      const method = init?.method ?? 'GET';
      const parsedBody =
        typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, path, body: parsedBody });

      if (path === '/v1/models') {
        return jsonResponse({
          models: [
            makeModel({
              id: 'midjourney-v8',
              name: 'Midjourney V8',
              mediaTypes: ['image'],
              credentialId: 'cred-mj-1',
            }),
          ],
        });
      }
      if (path === '/v1/workbench/project' && method === 'POST') {
        return jsonResponse({
          projectId: 'proj-wb-mj',
          canvas: { revision: 0, nodes: [], edges: [], groups: [] },
        });
      }
      if (path === '/v1/projects/proj-wb-mj/canvas' && method === 'PATCH') {
        return jsonResponse({
          canvas: {
            ...(parsedBody as Record<string, unknown>),
            revision: 1,
          },
        });
      }
      if (/^\/v1\/nodes\/home_img_.+\/runs$/.test(path) && method === 'POST') {
        return jsonResponse(
          {
            run: {
              id: 'run-mj-1',
              projectId: 'proj-wb-mj',
              targetNodeId: path.split('/')[3],
              status: 'succeeded',
              progress: 100,
            },
          },
          202,
        );
      }
      return jsonResponse({ error: `unexpected ${method} ${path}` }, 404);
    });
    vi.stubGlobal('fetch', fetcher);

    const { result } = renderHook(() => useHomeImageStudio({ userId: 'user-1' }), {
      wrapper: makeWrapper(),
    });
    await waitFor(() => expect(result.current.selectedModel?.id).toBe('midjourney-v8'));

    let ok = false;
    await act(async () => {
      ok = await result.current.generateImage({
        prompt: '霓虹雨夜少女',
        aspectRatio: '16:9',
        midjourney: { stylize: 250, weird: 50, chaos: 15, profile: 'abc123', raw: true },
      });
    });

    expect(ok).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/v1/projects')).toBe(false);
    const runCall = calls.find(
      (c) => c.method === 'POST' && /^\/v1\/nodes\/home_img_.+\/runs$/.test(c.path),
    );
    expect(runCall?.body).toMatchObject({
      modelAlias: 'midjourney-v8',
      parameters: {
        midjourney: {
          stylize: 250,
          weird: 50,
          chaos: 15,
          profile: 'abc123',
          raw: true,
        },
      },
    });
  });
});
