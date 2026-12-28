import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearAuthSession, persistAuthSession } from '../auth-client';
import { ArchivingVideoPreview } from './ArchivingVideoPreview';
import { prepareVideoReplay } from './video-replay';

vi.mock('./video-replay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./video-replay')>()),
  prepareVideoReplay: vi.fn(),
}));
const ticket = (url = 'https://media.example.com/clip.mp4', ttl = 60000) =>
  Response.json({ source: 'upstream', url, expiresAt: new Date(Date.now() + ttl).toISOString() });
const preview = (archiving = true) => <ArchivingVideoPreview runId="job-a" archiving={archiving} />;
beforeEach(() => {
  persistAuthSession({ user: { id: 'local', role: 'user', createdAt: '2026-01-01T00:00:00Z' } });
  vi.mocked(prepareVideoReplay).mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  clearAuthSession();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('票据稍晚到达时先保留进度，按需播放，归档成功后等到播放结束再交接', async () => {
  vi.useFakeTimers();
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(ticket());
  vi.stubGlobal('fetch', fetcher);
  const view = render(preview());
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button')).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(800));
  expect(String(fetcher.mock.calls[1][0])).toMatch(/\/v1\/runs\/job-a\/video-preview$/);
  expect(fetcher.mock.calls[1][1]).toMatchObject({ method: 'POST', cache: 'no-store' });
  expect(view.container.querySelector('video')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '提前播放' }));
  const video = screen.getByLabelText('视频临时预览');
  expect(video.getAttribute('src')).toMatch(/^\/_canvas-video\/[\da-f-]{36}$/);
  expect(view.container.innerHTML).not.toContain('media.example');
  view.rerender(preview(false));
  expect(screen.getByLabelText('视频临时预览')).toBe(video);
  fireEvent.ended(video);
  expect(view.container).toBeEmptyDOMElement();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each(['expired', 'local', 'insecure', 'denied', 'unsupported'])(
  '不可用的授权不产生播放入口 %s',
  async (reason) => {
    vi.mocked(prepareVideoReplay).mockResolvedValue(reason !== 'unsupported');
    const response =
      reason === 'denied'
        ? new Response(null, { status: 403 })
        : reason === 'local'
          ? ticket('https://127.0.0.1/a.mp4')
          : reason === 'insecure'
            ? ticket('http://media.example.com/a.mp4')
            : ticket(undefined, -1);
    const fetcher = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetcher);
    await act(async () => {
      render(preview());
    });
    expect(fetcher).toHaveBeenCalledTimes(reason === 'unsupported' ? 0 : 1);
    expect(screen.queryByRole('button')).toBeNull();
  },
);

it.each(['account', 'error', 'expiry'])('退出、临时流错误和过期撤销播放入口 %s', async (reason) => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(ticket()));
  render(preview());
  await act(() => vi.advanceTimersByTimeAsync(0));
  fireEvent.click(screen.getByRole('button', { name: '提前播放' }));
  const video = screen.getByLabelText('视频临时预览');
  if (reason === 'account') act(() => clearAuthSession());
  if (reason === 'error') fireEvent.error(video);
  if (reason === 'expiry') await act(() => vi.advanceTimersByTimeAsync(60000));
  expect(video).not.toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});

it('归档先结束则取消请求，不接受迟到的票据', async () => {
  let finish!: (value: Response) => void;
  const fetcher = vi.fn().mockReturnValue(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  vi.stubGlobal('fetch', fetcher);
  const view = render(preview());
  await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
  view.rerender(preview(false));
  expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
  await act(async () => finish(ticket()));
  expect(view.container).toBeEmptyDOMElement();
});
