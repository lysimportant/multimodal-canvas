import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediaPreviewPlayer } from './MediaPreviewPlayer';

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (
    this: HTMLMediaElement,
  ) {
    Object.defineProperty(this, 'paused', { configurable: true, value: false });
    this.dispatchEvent(new Event('play'));
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    Object.defineProperty(this, 'paused', { configurable: true, value: true });
    this.dispatchEvent(new Event('pause'));
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('共用媒体预览播放器', () => {
  it.each(['video', 'audio'] as const)(
    '%s 可播放暂停、倍速、循环和重播，关闭后停止',
    async (kind) => {
      const label = kind === 'video' ? '视频' : '音频';
      const view = render(
        <MediaPreviewPlayer
          kind={kind}
          src="/synthetic-media"
          name="测试资源"
          crossOrigin="anonymous"
        />,
      );
      const media = screen.getByLabelText('测试资源') as HTMLMediaElement;
      expect(media).toHaveAttribute('controls');
      expect(media).not.toHaveAttribute('autoplay');
      expect(media).toHaveAttribute('crossorigin', 'anonymous');
      fireEvent.loadedMetadata(media);
      await act(async () =>
        fireEvent.click(screen.getAllByRole('button', { name: '播放' + label })[0]!),
      );
      expect(media.paused).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: '暂停' + label }));
      expect(media.paused).toBe(true);
      const user = userEvent.setup();
      await user.click(screen.getByRole('combobox', { name: '播放速度' }));
      await user.click(screen.getByText('1.5×'));
      expect(media.playbackRate).toBe(1.5);
      fireEvent.click(screen.getByRole('button', { name: '循环播放' }));
      expect(media.loop).toBe(true);
      Object.defineProperty(media, 'ended', { configurable: true, value: true });
      media.currentTime = 4;
      fireEvent.ended(media);
      await act(async () =>
        fireEvent.click(screen.getAllByRole('button', { name: '重播' + label })[0]!),
      );
      expect(media.currentTime).toBe(0);
      vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
      view.unmount();
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    },
  );

  it('播放拒绝显示原因，重新点击成功后清除错误', async () => {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new Error('浏览器阻止播放'));
    render(<MediaPreviewPlayer kind="video" src="/synthetic-media" name="视频" />);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '播放视频' })));
    expect(screen.getByRole('alert')).toHaveTextContent('浏览器阻止播放');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '播放视频' })));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '暂停视频' })).toBeEnabled();
  });

  it('切换资源停止旧媒体，迟到的播放拒绝不污染新资源', async () => {
    let reject!: (reason: Error) => void;
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementationOnce(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        }),
    );
    const view = render(<MediaPreviewPlayer kind="video" src="/old" name="旧视频" />);
    fireEvent.click(screen.getByRole('button', { name: '播放视频' }));
    const old = screen.getByLabelText('旧视频');
    view.rerender(<MediaPreviewPlayer kind="video" src="/new" name="新视频" />);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(old).not.toBeInTheDocument();
    await act(async () => reject(new Error('旧视频拒绝播放')));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByLabelText('新视频')).toHaveAttribute('src', '/new');
    expect(screen.getByLabelText('播放速度').closest('.ant-select')).toHaveTextContent('1×');
  });

  it('解码失败可重建媒体重试，并保留选择的倍速', async () => {
    const onError = vi.fn();
    render(
      <MediaPreviewPlayer kind="video" src="/synthetic-media" name="视频" onError={onError} />,
    );
    const media = screen.getByLabelText('视频');
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: '播放速度' }));
    await user.click(screen.getByText('2×'));
    fireEvent.error(media);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent('视频加载失败');
    fireEvent.click(screen.getByRole('button', { name: '重新加载预览' }));
    const next = screen.getByLabelText('视频');
    expect(next).not.toBe(media);
    fireEvent.loadedMetadata(next);
    expect((next as HTMLMediaElement).playbackRate).toBe(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('HTTP 200 无法回跳开头时重播会调用 load() 再重新播放', async () => {
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    render(<MediaPreviewPlayer kind="video" src="/synthetic-200-video" name="视频" />);
    const media = screen.getByLabelText('视频') as HTMLMediaElement;
    let time = 30;
    Object.defineProperties(media, {
      duration: { configurable: true, value: 30 },
      ended: { configurable: true, value: true },
      seeking: { configurable: true, value: false },
      currentTime: {
        configurable: true,
        get: () => time,
        set: () => {
          // 模拟服务端仅返回 HTTP 200 无 Range 时浏览器忽略回跳
          time = 30;
        },
      },
    });
    fireEvent.loadedMetadata(media);
    fireEvent.ended(media);
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '重播视频' })[0]!));
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it('play() 成功返回但仍停在片尾暂停态时自动 load() 后再播一次', async () => {
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.mocked(HTMLMediaElement.prototype.play)
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async function (this: HTMLMediaElement) {
        Object.defineProperty(this, 'paused', { configurable: true, value: false });
        this.dispatchEvent(new Event('play'));
      });
    render(<MediaPreviewPlayer kind="video" src="/synthetic-stuck-eof" name="视频" />);
    const media = screen.getByLabelText('视频') as HTMLMediaElement;
    Object.defineProperties(media, {
      duration: { configurable: true, value: 30 },
      ended: { configurable: true, value: true },
      paused: { configurable: true, value: true },
      currentTime: { configurable: true, writable: true, value: 30 },
    });
    fireEvent.loadedMetadata(media);
    fireEvent.ended(media);
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '重播视频' })[0]!));
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
  });

  it('重播时若签名已过期，触发续签并在新源就绪后自动播放', async () => {
    const onRefreshExpiredSource = vi.fn(() => true);
    const view = render(
      <MediaPreviewPlayer
        kind="video"
        src="/expired-url"
        name="视频"
        preserveSourceChanges
        onRefreshExpiredSource={onRefreshExpiredSource}
      />,
    );
    const media = screen.getByLabelText('视频') as HTMLMediaElement;
    Object.defineProperties(media, {
      duration: { configurable: true, value: 30 },
      ended: { configurable: true, value: true },
      currentTime: { configurable: true, writable: true, value: 30 },
    });
    fireEvent.loadedMetadata(media);
    fireEvent.ended(media);
    await act(async () => fireEvent.click(screen.getAllByRole('button', { name: '重播视频' })[0]!));
    expect(onRefreshExpiredSource).toHaveBeenCalledTimes(1);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();

    view.rerender(
      <MediaPreviewPlayer
        kind="video"
        src="/fresh-url"
        name="视频"
        preserveSourceChanges
        onRefreshExpiredSource={onRefreshExpiredSource}
      />,
    );
    fireEvent.loadedMetadata(media);
    await act(async () => {});
    expect(media.currentTime).toBe(0);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });
});
