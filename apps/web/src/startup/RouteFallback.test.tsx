import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RouteLoadBoundary, RouteLoading } from './RouteFallback';

function ThrowError({ error }: { error: Error }): never {
  throw error;
}

describe('RouteFallback', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    window.sessionStorage.clear();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    consoleErrorSpy.mockRestore();
  });

  it('renders accessible RouteLoading status', () => {
    render(<RouteLoading />);
    expect(screen.getByRole('status')).toHaveTextContent('正在打开页面…');
  });

  it('shows polished error card for generic errors without auto-reloading', async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();

    render(
      <RouteLoadBoundary onReload={onReload}>
        <ThrowError error={new Error('boom')} />
      </RouteLoadBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toBeVisible();
    expect(alert.querySelector('img')).toHaveAttribute('src', '/brand/lovetv-icon-192.png');
    expect(screen.getByRole('heading', { name: '页面暂时无法打开' })).toBeVisible();
    expect(screen.getByRole('link', { name: '返回首页' })).toHaveAttribute('href', '/');
    expect(onReload).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '重新加载' }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('auto-reloads once on chunk-load errors and respects session cooldown', () => {
    const onReload = vi.fn();
    const chunkError = new TypeError(
      'Failed to fetch dynamically imported module: https://love.lolicon.beer/assets/Home.js',
    );

    const first = render(
      <RouteLoadBoundary onReload={onReload}>
        <ThrowError error={chunkError} />
      </RouteLoadBoundary>,
    );

    expect(screen.getByRole('heading', { name: '页面版本已更新' })).toBeVisible();
    expect(screen.getByText(/正在为您自动刷新/)).toBeVisible();
    expect(onReload).toHaveBeenCalledTimes(1);
    first.unmount();

    render(
      <RouteLoadBoundary onReload={onReload}>
        <ThrowError error={chunkError} />
      </RouteLoadBoundary>,
    );

    expect(screen.getByRole('heading', { name: '页面版本已更新' })).toBeVisible();
    expect(screen.getByText(/旧版页面资源已失效/)).toBeVisible();
    expect(onReload).toHaveBeenCalledTimes(1);
  });
});
