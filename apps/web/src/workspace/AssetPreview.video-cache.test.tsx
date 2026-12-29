import '@testing-library/jest-dom/vitest';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Asset } from '@multimodal-canvas/domain';
import { clearAuthSession, persistAuthSession } from '../auth-client';
import { AssetPreview, AssetViewerDialog } from './AssetPreview';

const originalCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
const cacheName = 'multimodal-canvas:video:v1:video-preview-user';

function videoAsset(id: string): Asset {
  return {
    id,
    name: '测试视频',
    mediaType: 'video',
    mimeType: 'video/mp4',
    sizeBytes: 20,
    status: 'ready',
    contentUrl: `/v1/assets/${id}/versions/4/content`,
    latestVersion: 4,
    tags: [],
  };
}

function fakeCacheStorage() {
  const entries = new Map<string, Map<string, Response>>();
  vi.stubGlobal('caches', {
    open: async (name: string) => {
      let cache = entries.get(name);
      if (!cache) {
        cache = new Map();
        entries.set(name, cache);
      }
      return {
        match: async (key: string) => cache.get(key)?.clone(),
        put: async (key: string, value: Response) => {
          cache.set(key, value.clone());
        },
        keys: async () => [...cache.keys()].map((key) => new Request(key)),
        delete: async (key: string) => cache.delete(key),
      };
    },
    keys: async () => [...entries.keys()],
    delete: async (name: string) => entries.delete(name),
  });
  return entries;
}

beforeEach(() => {
  persistAuthSession({
    user: { id: 'video-preview-user', role: 'user', createdAt: '2026-01-01T00:00:00Z' },
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:cached-preview-video'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  clearAuthSession();
  vi.unstubAllGlobals();
  if (originalCreateObjectUrl)
    Object.defineProperty(URL, 'createObjectURL', originalCreateObjectUrl);
  else Reflect.deleteProperty(URL, 'createObjectURL');
  if (originalRevokeObjectUrl)
    Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectUrl);
  else Reflect.deleteProperty(URL, 'revokeObjectURL');
});

describe('视频 Dialog 本地缓存', () => {
  it('从普通素材切到生成视频仍先申请轻量版，用户切换时才请求原画', async () => {
    const requests: unknown[] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      return Response.json(
        body.playback === 'preview'
          ? { url: 'https://assets.example/light.mp4', playback: 'preview' }
          : { url: 'https://assets.example/full.mp4', previewAvailable: true },
      );
    });
    vi.stubGlobal('fetch', fetcher);
    const generated = { ...videoAsset('generated'), metadata: { generated: true } };
    const view = render(
      <AssetViewerDialog asset={videoAsset('upload')} open onOpenChange={vi.fn()} />,
    );
    const video = () => screen.getByRole('dialog').querySelector('video');
    await waitFor(() => expect(video()).toHaveAttribute('src', 'https://assets.example/light.mp4'));
    view.rerender(<AssetViewerDialog asset={generated} open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(video()).toHaveAttribute('src', 'https://assets.example/light.mp4'));
    await waitFor(() => expect(requests).toHaveLength(2));
    fireEvent.click(await screen.findByRole('button', { name: '切换原画' }));
    await waitFor(() => expect(video()).toHaveAttribute('src', 'https://assets.example/full.mp4'));
    expect(requests).toEqual([
      { version: 4, playback: 'preview' },
      { version: 4, playback: 'preview' },
      { version: 4 },
    ]);
  });

  it('轻量视频无法解码时自动请求同版原画', async () => {
    const calls: unknown[] = [];
    vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      return Response.json(
        body.playback === 'preview'
          ? { url: 'https://assets.example/broken-preview.mp4', playback: 'preview' }
          : { url: 'https://assets.example/original.mp4' },
      );
    });
    const { container } = render(
      <AssetPreview
        asset={{ ...videoAsset('bad-preview'), metadata: { generated: true } }}
        mode="content"
      />,
    );
    const video = container.querySelector('video')!;
    await waitFor(() =>
      expect(video).toHaveAttribute('src', 'https://assets.example/broken-preview.mp4'),
    );
    Object.defineProperty(video, 'error', { value: { code: 3 } });
    fireEvent.error(video);
    await waitFor(() =>
      expect(video).toHaveAttribute('src', 'https://assets.example/original.mp4'),
    );
    expect(calls).toEqual([{ version: 4, playback: 'preview' }, { version: 4 }]);
  });

  it.each([20, 0])(
    '资源大小为 %i 时只流式播放，反复触发元数据和关闭后不额外读取整片',
    async (sizeBytes) => {
      const asset = { ...videoAsset(`preview-stream-first-${sizeBytes}`), sizeBytes };
      const cache = fakeCacheStorage();

      const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        if (url.endsWith('/access-url'))
          return Promise.resolve(
            Response.json({
              url: 'https://assets.example/signed-video.mp4',
              expiresAt: new Date(Date.now() + 300_000).toISOString(),
            }),
          );
        if (init?.method === 'HEAD')
          return Promise.resolve(new Response(null, { headers: { 'content-length': '17' } }));
        throw new Error('禁止后台下载原片');
      });
      vi.stubGlobal('fetch', fetcher);
      const onOpenChange = vi.fn();
      const view = render(<AssetViewerDialog asset={asset} open onOpenChange={onOpenChange} />);
      const video = await waitFor(() => {
        const element = screen.getByRole('dialog').querySelector('video');
        expect(element).not.toBeNull();
        return element!;
      });
      expect(video).toHaveAttribute('src', 'https://assets.example/signed-video.mp4');
      expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'GET')).toHaveLength(0);

      Object.defineProperties(video, {
        videoWidth: { configurable: true, value: 1920 },
        videoHeight: { configurable: true, value: 1080 },
      });
      fireEvent.loadedMetadata(video);
      fireEvent.loadedMetadata(video);
      fireEvent.play(video);
      await act(async () => {});
      expect(video).toHaveAttribute('src', 'https://assets.example/signed-video.mp4');
      view.rerender(<AssetViewerDialog asset={asset} open={false} onOpenChange={onOpenChange} />);
      await act(async () => {});
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(fetcher.mock.calls[0]?.[1]?.method).toBe('POST');
      expect(cache.get(cacheName)?.size ?? 0).toBe(0);
    },
  );

  it.each([20, 0])('轻量预览优先于本地原片缓存，资源大小为 %i', async (sizeBytes) => {
    const asset = { ...videoAsset(`preview-cache-hit-${sizeBytes}`), sizeBytes };
    const entries = fakeCacheStorage();
    entries.set(
      cacheName,
      new Map([
        [
          `http://localhost:3000${asset.contentUrl}`,
          new Response('cached-video-body', { headers: { 'content-type': 'video/mp4' } }),
        ],
      ]),
    );
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ version: 4, playback: 'preview' });
      return Response.json({
        url: 'https://assets.example/preview.mp4',
        playback: 'preview',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    });
    vi.stubGlobal('fetch', fetcher);
    render(<AssetViewerDialog asset={asset} open onOpenChange={vi.fn()} />);

    await waitFor(() =>
      expect(screen.getByRole('dialog').querySelector('video')).toHaveAttribute(
        'src',
        'https://assets.example/preview.mp4',
      ),
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]?.method).toBe('POST');
  });

  it('显式切换原画才重新签名，并在同一视频元素上恢复进度与播放', async () => {
    const asset = videoAsset('switch-video-quality');
    fakeCacheStorage();
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { version?: number; playback?: string };
      return Response.json({
        url:
          body.playback === 'preview'
            ? 'https://assets.example/preview.mp4'
            : 'https://assets.example/original.mp4',
        playback: body.playback === 'preview' ? 'preview' : 'original',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    });
    vi.stubGlobal('fetch', fetcher);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, 'paused', { configurable: true, value: false });
    });
    render(<AssetViewerDialog asset={asset} open onOpenChange={vi.fn()} />);
    const video = await waitFor(() => {
      const element = screen.getByRole('dialog').querySelector('video');
      expect(element).toHaveAttribute('src', 'https://assets.example/preview.mp4');
      return element as HTMLVideoElement;
    });
    Object.defineProperties(video, { videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
    Object.defineProperty(video, 'currentTime', { configurable: true, writable: true, value: 12 });
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    fireEvent.loadedMetadata(video);
    fireEvent.click(screen.getByRole('button', { name: '切换原画' }));

    await waitFor(() =>
      expect(video).toHaveAttribute('src', 'https://assets.example/original.mp4'),
    );
    video.currentTime = 0;
    play.mockClear();
    fireEvent.loadedMetadata(video);
    expect(screen.getByRole('dialog').querySelector('video')).toBe(video);
    expect(video.currentTime).toBe(12);
    expect(play).toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      version: 4,
      playback: 'preview',
    });
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual({ version: 4 });
  });

  it('旧服务端响应视为原画且不展示虚假的切换入口', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ url: 'https://assets.example/original.mp4' }),
    );
    vi.stubGlobal('fetch', fetcher);
    render(
      <AssetViewerDialog asset={videoAsset('legacy-video-quality')} open onOpenChange={vi.fn()} />,
    );
    await waitFor(() =>
      expect(screen.getByRole('dialog').querySelector('video')).toHaveAttribute(
        'src',
        'https://assets.example/original.mp4',
      ),
    );
    expect(screen.queryByRole('button', { name: /切换/ })).not.toBeInTheDocument();
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      version: 4,
      playback: 'preview',
    });
  });
});

describe('画布视频轻量播放', () => {
  it.each(['先播放', '直接放大'])('%s 在签名前不设置视频源，放大复用同一个元素', async (action) => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const asset = videoAsset('canvas-preview-only');
    const play = vi.mocked(HTMLMediaElement.prototype.play).mockImplementation(async function (
      this: HTMLMediaElement,
    ) {
      expect(this).toHaveAttribute('src', 'https://assets.example/canvas-preview.mp4');
      Object.defineProperty(this, 'paused', { configurable: true, value: false });
    });
    let authorize!: (response: Response) => void;
    const fetcher = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          authorize = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetcher);
    const view = render(<AssetPreview asset={asset} thumbnail interactive allowOpen />);
    const video = view.container.querySelector('video')!;
    const open = screen.getByRole('button', { name: '预览视频：测试视频' });
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(action === '先播放' ? screen.getByRole('button', { name: '播放视频' }) : open);
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    expect(String(fetcher.mock.calls[0]?.[0])).toMatch(/\/access-url$/);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      version: 4,
      playback: 'preview',
    });
    expect(video).not.toHaveAttribute('src');
    expect(play).not.toHaveBeenCalled();
    if (action === '直接放大') {
      expect(screen.getByRole('dialog').querySelector('video')).toBe(video);
      expect(video.preload).toBe('auto');
    }
    await act(async () =>
      authorize(
        Response.json({
          url: 'https://assets.example/canvas-preview.mp4',
          playback: 'preview',
        }),
      ),
    );
    expect(video).toHaveAttribute('src', 'https://assets.example/canvas-preview.mp4');
    expect(play).toHaveBeenCalledOnce();
    if (action === '先播放') fireEvent.click(open);
    expect(screen.getByRole('dialog').querySelector('video')).toBe(video);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '关闭预览' })));
    await waitFor(() => expect(view.container.querySelector('video')).toBe(video));
    expect(video).toHaveAttribute('src', 'https://assets.example/canvas-preview.mp4');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['节点内', '放大'])('%s 暂停切换原画时加载元数据并且保持暂停与进度', async (location) => {
    const asset = videoAsset('paused-quality-switch');
    let signOriginal!: (result: Response) => void;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (JSON.parse(String(init?.body)).playback === 'preview') {
        return Response.json({ url: 'https://assets.example/preview.mp4', playback: 'preview' });
      }
      return new Promise<Response>((resolve) => {
        signOriginal = resolve;
      });
    });
    vi.stubGlobal('fetch', fetcher);
    const { container } = render(<AssetPreview asset={asset} mode="content" />);
    const video = container.querySelector('video')!;
    expect(video.preload).toBe('none');
    await waitFor(() => expect(video).toHaveAttribute('src', 'https://assets.example/preview.mp4'));
    if (location === '放大') {
      fireEvent.click(screen.getByRole('button', { name: '预览视频：测试视频' }));
      expect(screen.getByRole('dialog').querySelector('video')).toBe(video);
    }
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockClear();
    Object.defineProperties(video, {
      videoWidth: { value: 1920 },
      videoHeight: { value: 1080 },
      duration: { value: 20 },
      paused: { value: true },
    });
    video.currentTime = 8;
    fireEvent.click(screen.getByRole('button', { name: '切换原画' }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(video).toHaveAttribute('src', 'https://assets.example/preview.mp4');
    fireEvent.loadedMetadata(video);
    expect(video.preload).toBe(location === '放大' ? 'auto' : 'metadata');
    await act(async () =>
      signOriginal(Response.json({ url: 'https://assets.example/original.mp4' })),
    );
    expect(video).toHaveAttribute('src', 'https://assets.example/original.mp4');
    expect(video.preload).toBe(location === '放大' ? 'auto' : 'metadata');
    video.currentTime = 0;
    let currentSrc = 'https://assets.example/preview.mp4';
    Object.defineProperty(video, 'currentSrc', { get: () => currentSrc });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(0);
    currentSrc = 'https://assets.example/original.mp4';
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(8);
    expect(video.paused).toBe(true);
    expect(play).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.map(([, request]) => JSON.parse(String(request?.body)))).toEqual([
      { version: 4, playback: 'preview' },
      { version: 4 },
    ]);
  });
});

describe('视频节点按需播放', () => {
  it.each(['节点内', '放大'])(
    '%s 重复缺少连续缓冲才切轻量，保留播放位置，手动切回原画后不再切换',
    async (location) => {
      const grants: unknown[] = [];
      vi.stubGlobal('fetch', async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        grants.push(body);
        return Response.json(
          body.playback === 'preview'
            ? { url: 'https://assets.example/light.mp4', playback: 'preview' }
            : { url: 'https://assets.example/full.mp4', previewAvailable: true },
        );
      });
      const { container } = render(
        <AssetPreview
          asset={videoAsset('slow-playback-' + location)}
          allowOpen
          thumbnail
          interactive
          preferOriginalVideo
          inlineVideoControls
        />,
      );
      const video = container.querySelector('video')!;
      expect(video.preload).toBe('none');
      fireEvent.click(screen.getByRole('button', { name: '播放视频' }));
      await waitFor(() => expect(video).toHaveAttribute('src', 'https://assets.example/full.mp4'));
      Object.defineProperties(video, {
        videoWidth: { value: 1280 },
        videoHeight: { value: 720 },
        paused: { value: false, configurable: true },
        duration: { value: 20, configurable: true },
      });
      fireEvent.play(video);
      expect(video.preload).toBe('auto');
      if (location === '放大') {
        fireEvent.click(screen.getByRole('button', { name: '预览视频：测试视频' }));
        expect(screen.getByRole('dialog').querySelector('video')).toBe(video);
      }
      function stall(time: number) {
        video.currentTime = time;
        fireEvent.playing(video);
        fireEvent.waiting(video);
      }
      Object.defineProperty(video, 'buffered', {
        configurable: true,
        value: { length: 1, start: () => 0, end: () => 20 },
      });
      stall(0.2);
      stall(0.6);
      expect(grants).toEqual([{ version: 4 }]);
      Reflect.deleteProperty(video, 'buffered');
      stall(1);
      fireEvent.waiting(video);
      fireEvent.seeking(video);
      stall(3);
      stall(3);
      expect(grants).toEqual([{ version: 4 }]);
      stall(5);
      await waitFor(() => expect(video).toHaveAttribute('src', 'https://assets.example/light.mp4'));
      video.currentTime = 0;
      fireEvent.loadedMetadata(video);
      expect(video.currentTime).toBe(5);
      fireEvent.click(screen.getByRole('button', { name: '切换原画' }));
      await waitFor(() => expect(video).toHaveAttribute('src', 'https://assets.example/full.mp4'));
      fireEvent.loadedMetadata(video);
      stall(7);
      stall(9);
      expect(grants).toEqual([{ version: 4 }, { version: 4, playback: 'preview' }, { version: 4 }]);
    },
  );

  it('键盘预授权未结束时点击复用请求，等待事件、真正播放和暂停分别更新提示', async () => {
    let authorize!: (value: Response) => void;
    const signed = new Promise<Response>((resolve) => {
      authorize = resolve;
    });
    const grants: AbortSignal[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/access-url')) return new Response(null, { status: 404 });
      grants.push(init!.signal!);
      return signed;
    });
    const { container } = render(
      <AssetPreview
        asset={videoAsset('intent-shared')}
        thumbnail
        interactive
        preferOriginalVideo
        inlineVideoControls
      />,
    );
    const video = container.querySelector('video')!;
    const play = screen.getByRole('button', { name: '播放视频' });
    act(() => play.focus());
    await waitFor(() => expect(grants).toHaveLength(1));
    expect(video).not.toHaveAttribute('src');
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(play);
    fireEvent.click(play);
    expect(screen.getByRole('status')).toHaveTextContent('正在加载视频');
    await act(async () => authorize(Response.json({ url: 'https://assets.example/intent.mp4' })));
    expect(grants).toHaveLength(1);
    expect(grants[0].aborted).toBe(false);
    expect(video.play).toHaveBeenCalledOnce();
    expect(video).toHaveAttribute('src', 'https://assets.example/intent.mp4');
    Object.defineProperty(video, 'paused', { configurable: true, value: false });
    fireEvent.play(video);
    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.playing(video);
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.waiting(video);
    expect(screen.getByRole('status')).toHaveTextContent('正在缓冲');
    fireEvent.pause(video);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each([true, false])('代理恢复保留时间位置，暂停状态为 %s 时遵循原播放意图', async (paused) => {
    const grants: unknown[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/access-url')) return new Response(null, { status: 404 });
      const body = JSON.parse(String(init?.body));
      grants.push(body);
      return Response.json({
        url: body.mode
          ? 'https://assets.example/recovered.mp4'
          : 'https://assets.example/original.mp4',
      });
    });
    const { container } = render(
      <AssetPreview
        asset={videoAsset('retry-position-' + paused)}
        thumbnail
        interactive
        preferOriginalVideo
        inlineVideoControls
      />,
    );
    const video = container.querySelector('video')!;
    fireEvent.click(screen.getByRole('button', { name: '播放视频' }));
    await waitFor(() =>
      expect(video).toHaveAttribute('src', 'https://assets.example/original.mp4'),
    );
    fireEvent.play(video);
    fireEvent.playing(video);
    if (paused) fireEvent.pause(video);
    video.currentTime = 12.5;
    vi.mocked(video.play).mockClear();
    fireEvent.error(video);
    await waitFor(() =>
      expect(video).toHaveAttribute('src', 'https://assets.example/recovered.mp4'),
    );
    video.currentTime = 0;
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(12.5);
    expect(video.play).toHaveBeenCalledTimes(paused ? 0 : 1);
    expect(grants).toEqual([{ version: 4 }, { version: 4, mode: 'proxy' }]);
  });

  it('键盘离开后取消无人接手的预授权，不请求视频', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/access-url')) return new Response(null, { status: 404 });
      signal = init!.signal!;
      return new Promise<Response>((_, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
    });
    const { container } = render(
      <AssetPreview
        asset={videoAsset('intent-aborted')}
        thumbnail
        interactive
        preferOriginalVideo
      />,
    );
    const play = screen.getByRole('button', { name: '播放视频' });
    act(() => play.focus());
    await waitFor(() => expect(signal?.aborted).toBe(false));
    await act(async () => play.blur());
    expect(signal?.aborted).toBe(true);
    expect(container.querySelector('video')).not.toHaveAttribute('src');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('视口边缘反复通知不卸载或重取封面，版本和账号变化时重新等待可见', async () => {
    type Notify = (entries: Partial<IntersectionObserverEntry>[]) => void;
    const observers: Array<{ notify: Notify; target?: Element }> = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly descriptor: (typeof observers)[number];
        constructor(notify: Notify) {
          this.descriptor = { notify };
          observers.push(this.descriptor);
        }
        observe(target: Element) {
          this.descriptor.target = target;
        }
        disconnect() {}
      },
    );
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL) =>
        new Response('synthetic poster', { headers: { 'content-type': 'image/jpeg' } }),
    );
    vi.stubGlobal('fetch', fetcher);
    const asset = videoAsset('viewport-edge');
    const { container, rerender } = render(<AssetPreview asset={asset} thumbnail interactive />);
    const video = () => container.querySelector('video')!;
    const first = observers[0];
    expect(first.target).toBe(video().closest('.artifact-preview-video-shell'));
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () => first.notify([{ isIntersecting: false, intersectionRatio: 0 }]));
    expect(fetcher).not.toHaveBeenCalled();

    await act(async () => first.notify([{ isIntersecting: true, intersectionRatio: 0.01 }]));
    await waitFor(() => expect(video()).toHaveAttribute('poster', 'blob:cached-preview-video'));
    for (const isIntersecting of [false, true, false, true]) {
      await act(async () =>
        first.notify([{ isIntersecting, intersectionRatio: isIntersecting ? 0.01 : 0 }]),
      );
      expect(video()).toHaveAttribute('poster', 'blob:cached-preview-video');
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(video()).not.toHaveAttribute('src');

    rerender(
      <AssetPreview
        asset={{
          ...asset,
          contentUrl: '/v1/assets/viewport-edge/versions/5/content',
          latestVersion: 5,
        }}
        thumbnail
        interactive
      />,
    );
    expect(video()).not.toHaveAttribute('poster');
    await act(async () => first.notify([{ isIntersecting: true }]));
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => observers[1].notify([{ isIntersecting: true }]));
    await waitFor(() => expect(video()).toHaveAttribute('poster', 'blob:cached-preview-video'));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(String(fetcher.mock.calls[1][0])).toMatch(/derivatives\/poster\?version=5$/);

    await act(async () =>
      persistAuthSession({
        user: { id: 'other-preview-user', role: 'user', createdAt: '2026-01-01T00:00:00Z' },
      }),
    );
    expect(video()).not.toHaveAttribute('poster');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('离屏不读取封面，封面缺失仍可播放，授权迟到不在后台播放', async () => {
    let notify!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: typeof notify) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    let sign!: (result: Response) => void;
    const signed = new Promise<Response>((resolve) => {
      sign = resolve;
    });
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/access-url')) return signed;
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetcher);
    const { container } = render(
      <AssetPreview asset={videoAsset('no-poster')} thumbnail interactive />,
    );
    const video = container.querySelector('video')!;
    expect(fetcher).not.toHaveBeenCalled();
    await act(async () => notify([{ isIntersecting: true }]));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]?.[0])).toMatch(/derivatives\/poster\?version=4$/);
    expect(video).not.toHaveAttribute('src');
    fireEvent.click(screen.getByRole('button', { name: '播放视频' }));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await act(async () => notify([{ isIntersecting: false }]));
    await act(async () => sign(Response.json({ url: 'https://assets.example/stream.mp4' })));
    await waitFor(() => expect(video).toHaveAttribute('src', 'https://assets.example/stream.mp4'));
    expect(play).not.toHaveBeenCalled();
    await act(async () => notify([{ isIntersecting: true }]));
    fireEvent.click(screen.getByRole('button', { name: '播放视频' }));
    expect(play).toHaveBeenCalledTimes(1);
    vi.mocked(video.pause).mockClear();
    await act(async () => notify([{ isIntersecting: false }]));
    expect(video.pause).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/content'))).toBe(false);
  });
});
