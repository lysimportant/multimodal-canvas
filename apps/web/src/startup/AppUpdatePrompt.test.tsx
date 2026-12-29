import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AppUpdatePrompt } from './AppUpdatePrompt';

describe('AppUpdatePrompt', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.sessionStorage.clear();
  });

  it('构建版本一致时不显示弹窗', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ buildId: 'canvas-v1' }));

    render(<AppUpdatePrompt currentBuildId="canvas-v1" pollIntervalMs={5_000} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('检测到新版本时弹出右下角非阻塞 Dialog，支持稍后再说与新版本重弹，刷新前派发保存事件', async () => {
    let remoteBuild = 'canvas-v2';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ buildId: remoteBuild }),
    );
    const onReload = vi.fn();
    const beforeReloadListener = vi.fn();
    window.addEventListener('canvas:before-reload', beforeReloadListener);

    try {
      render(
        <AppUpdatePrompt
          currentBuildId="canvas-v1"
          pollIntervalMs={5_000}
          minCheckIntervalMs={1_000}
          onReload={onReload}
        />,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      const dialog = screen.getByRole('dialog', { name: '发现新版本' });
      expect(dialog).toHaveAttribute('aria-modal', 'false');

      fireEvent.click(screen.getAllByRole('button', { name: '稍后再说' })[1]!);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(window.sessionStorage.getItem('mc:dismissed-build-id')).toBe('canvas-v2');

      // 相同已忽略版本不再重复弹出
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
        window.dispatchEvent(new Event('focus'));
        await Promise.resolve();
      });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      // 再次发版（canvas-v3）时重新弹出
      remoteBuild = 'canvas-v3';
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(screen.getByRole('dialog', { name: '发现新版本' })).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: '立即刷新' }));
      expect(beforeReloadListener).toHaveBeenCalledTimes(1);
      expect(onReload).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('canvas:before-reload', beforeReloadListener);
    }
  });

  it('分包加载失败（vite:preloadError）即使已忽略版本也弹出居中强提示', async () => {
    window.sessionStorage.setItem('mc:dismissed-build-id', 'canvas-v2');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ buildId: 'canvas-v2' }));

    render(<AppUpdatePrompt currentBuildId="canvas-v1" pollIntervalMs={5_000} />);

    await act(async () => {
      window.dispatchEvent(new Event('vite:preloadError'));
    });

    const alertDialog = screen.getByRole('alertdialog', { name: '页面资源已更新' });
    expect(alertDialog).toHaveAttribute('aria-modal', 'true');
  });
});
