import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button } from '@multimodal-canvas/ui';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from '../state/workspace-preferences';
import { parseAppRoute } from '../routing';
import { AccountProvider } from './AccountMenu';
import { AppNavigation } from './AppNavigation';

describe('AppNavigation', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/workspace');
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 0 });
    useWorkspacePreferences.setState(workspacePreferenceDefaults);
  });

  afterEach(() => {
    cleanup();
    useWorkspacePreferences.setState(workspacePreferenceDefaults);
  });

  it('removes the desktop primary navigation and marks the active drawer page', async () => {
    const user = userEvent.setup();
    render(<AppNavigation route={parseAppRoute('/projects/project-1')} projectId="project-1" />);

    expect(screen.queryByRole('navigation', { name: '主导航' })).not.toBeInTheDocument();
    const brand = screen.getByRole('link', { name: 'LoveTV 主页' });
    expect(brand).toHaveAttribute('href', '/');
    expect(brand).toHaveTextContent('LoveTV');
    expect(brand.querySelector('img')).toHaveAttribute('src', '/brand/lovetv-icon-32.png');
    expect(brand.querySelector('img')).toHaveAttribute('width', '30');
    expect(brand.querySelector('img')).toHaveAttribute('height', '30');

    await user.click(screen.getByRole('button', { name: '打开主菜单' }));
    const drawerNavigation = screen.getByRole('navigation', { name: '菜单导航' });
    expect(drawerNavigation.querySelector('a')).toHaveAttribute('href', '/studio');
    expect(drawerNavigation.querySelector('a')).toHaveTextContent('控制台');
    expect(drawerNavigation.querySelector('a[aria-current="page"]')).toHaveTextContent(
      '画布工作台',
    );
    expect(drawerNavigation.querySelector('a[href^="/agent"]')).toHaveAttribute(
      'href',
      '/agent?project=project-1',
    );
    expect(drawerNavigation.querySelector('a[href^="/settings"]')).toHaveAttribute(
      'href',
      '/settings?project=project-1&returnProjectId=project-1',
    );
  });

  it('shows the directory, destinations, accessible titles, and view-specific active states', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<AppNavigation route={parseAppRoute('/studio?view=image')} />);

    await user.click(screen.getByRole('button', { name: '打开主菜单' }));
    const drawerNavigation = screen.getByRole('navigation', { name: '菜单导航' });
    const agentLink = drawerNavigation.querySelector('a[href="/agent"]');
    const imageLink = drawerNavigation.querySelector('a[href="/studio?view=image"]');
    const videoLink = drawerNavigation.querySelector('a[href="/studio?view=video"]');
    const workspaceLink = drawerNavigation.querySelector('a[href="/workspace"]');

    expect(screen.getByRole('heading', { name: '目录' })).toBeInTheDocument();
    expect(agentLink).toHaveTextContent('Agent 工作');
    expect(agentLink).toHaveAttribute('title', 'Agent 工作 - 进入 Agent 工作区');
    expect(imageLink).toHaveTextContent('我的制图台');
    expect(imageLink).toHaveAttribute('title', '我的制图台 - 打开图片创作工作台');
    expect(imageLink).toHaveAttribute('aria-current', 'page');
    expect(videoLink).toHaveTextContent('短视频台');
    expect(videoLink).toHaveAttribute('title', '短视频台 - 打开短视频创作工作台');
    expect(videoLink).not.toHaveAttribute('aria-current');
    expect(workspaceLink).toHaveTextContent('画布工作台');

    rerender(<AppNavigation route={parseAppRoute('/studio?view=video')} />);
    expect(drawerNavigation.querySelector('a[href="/studio?view=video"]')).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(drawerNavigation.querySelector('a[href="/studio?view=image"]')).not.toHaveAttribute(
      'aria-current',
    );

    rerender(<AppNavigation route={parseAppRoute('/agent')} />);
    expect(drawerNavigation.querySelector('a[href="/agent"]')).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('includes and highlights the contact page in the drawer', async () => {
    const user = userEvent.setup();
    render(<AppNavigation route={parseAppRoute('/contact')} />);

    await user.click(screen.getByRole('button', { name: '打开主菜单' }));
    const drawerNavigation = screen.getByRole('navigation', { name: '菜单导航' });
    const contactLink = drawerNavigation.querySelector('a[href="/contact"]');

    expect(contactLink).toHaveTextContent('联系我们');
    expect(contactLink).toHaveAttribute('aria-current', 'page');

    await user.click(contactLink!);
    expect(window.location.pathname).toBe('/contact');
    expect(screen.queryByRole('dialog', { name: 'LoveTV' })).not.toBeInTheDocument();
  });

  it('supports Escape, focus restoration, body locking, and Tab wrapping', async () => {
    // jsdom 没有布局；仅为本测试提供可见尺寸，让库自己的焦点循环生效。
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 100, 32),
    );
    const user = userEvent.setup();
    render(<AppNavigation route={parseAppRoute('/workspace')} />);
    const trigger = screen.getByRole('button', { name: '打开主菜单' });

    await user.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'LoveTV' });
    await waitFor(() => expect(screen.getByRole('link', { name: /^画布工作台 / })).toHaveFocus());
    expect(window.getComputedStyle(document.body).overflowY).toBe('hidden');

    // 模拟抽屉外的页面入口，焦点循环由 Drawer 自身实现。
    render(<Button type="button">主菜单外部入口</Button>);
    const close = screen.getByRole('button', { name: '关闭主菜单' });
    const links = Array.from(dialog.querySelectorAll<HTMLElement>('a[href]'));
    const last = links.at(-1)!;
    last.focus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(last).toHaveFocus();

    fireEvent.keyDown(document.activeElement!, { key: 'Escape', keyCode: 27 });
    expect(screen.queryByRole('dialog', { name: 'LoveTV' })).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(window.getComputedStyle(document.body).overflowY).not.toBe('hidden');
  });

  it('ignores an IME Escape event while the drawer is open', async () => {
    const user = userEvent.setup();
    render(<AppNavigation route={parseAppRoute('/workspace')} />);
    await user.click(screen.getByRole('button', { name: '打开主菜单' }));

    fireEvent.keyDown(document, { key: 'Escape', keyCode: 229, isComposing: true });
    expect(screen.getByRole('dialog', { name: 'LoveTV' })).toBeInTheDocument();

    fireEvent.keyDown(document.activeElement!, { key: 'Escape', keyCode: 27 });
    expect(screen.queryByRole('dialog', { name: 'LoveTV' })).not.toBeInTheDocument();
  });

  it('navigates from the drawer, closes it, and exposes an integration callback', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    render(<AppNavigation route={parseAppRoute('/workspace')} onNavigate={onNavigate} />);

    await user.click(screen.getByRole('button', { name: '打开主菜单' }));
    await user.click(screen.getByRole('navigation', { name: '菜单导航' }).querySelector('a')!);

    expect(onNavigate).toHaveBeenCalledWith('/studio', expect.anything());
    expect(window.location.pathname).toBe('/studio');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('shows contact and external destinations in the header', () => {
    render(<AppNavigation route={parseAppRoute('/contact')} />);

    expect(screen.getByRole('link', { name: '联系我们' })).toHaveAttribute('href', '/contact');
    expect(screen.getByRole('link', { name: '联系我们' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'API获取' })).toHaveAttribute(
      'href',
      'https://api.lolicon.beer',
    );
    expect(screen.getByRole('link', { name: 'API获取' })).toHaveAttribute('target', '_blank');
    expect(screen.getByRole('link', { name: 'API获取' })).toHaveAttribute(
      'rel',
      'noopener noreferrer',
    );
    expect(screen.getByRole('link', { name: '主站' })).toHaveAttribute(
      'href',
      'https://lolicon.beer',
    );
    expect(screen.getByRole('link', { name: '主站' })).toHaveAttribute('target', '_blank');
    expect(screen.getByRole('link', { name: '主站' })).toHaveAttribute(
      'rel',
      'noopener noreferrer',
    );
  });

  it('makes the header transparent after the page scrolls', () => {
    render(<AppNavigation route={parseAppRoute('/')} />);
    const header = document.querySelector('.mc-app-navigation');

    expect(header).not.toHaveClass('is-scrolled');
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 80 });
    fireEvent.scroll(window);
    expect(header).toHaveClass('is-scrolled');
  });

  it('opens all existing themes on hover and supports keyboard selection', async () => {
    useWorkspacePreferences.getState().setCanvasTheme('eye-care');
    // jsdom 没有布局；仅为本测试提供可见尺寸，让库自己的焦点循环生效。
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 100, 32),
    );
    const user = userEvent.setup();
    render(<AppNavigation route={parseAppRoute('/')} />);
    const trigger = screen.getByRole('button', { name: '切换主题，当前护眼' });

    await user.hover(trigger);
    await waitFor(() => expect(screen.getByRole('menu', { name: '界面主题' })).toBeVisible());
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(6);
    expect(screen.getByRole('menuitemradio', { name: '灰色' })).toBeVisible();
    await user.unhover(trigger);
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: '界面主题' })).not.toBeInTheDocument(),
    );

    await user.click(trigger);
    await waitFor(() => expect(screen.getByRole('menu', { name: '界面主题' })).toBeVisible());
    fireEvent.keyDown(document.activeElement!, { key: 'Escape', keyCode: 27 });
    await waitFor(() =>
      expect(screen.queryByRole('menu', { name: '界面主题' })).not.toBeInTheDocument(),
    );

    trigger.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('menuitemradio', { name: '护眼' })).toHaveFocus());
    fireEvent.keyDown(screen.getByRole('menuitemradio', { name: '护眼' }), {
      key: 'ArrowDown',
      keyCode: 40,
    });
    await waitFor(() => expect(screen.getByRole('menuitemradio', { name: '明亮' })).toHaveFocus());
    fireEvent.keyDown(screen.getByRole('menuitemradio', { name: '明亮' }), {
      key: 'End',
      keyCode: 35,
    });
    await waitFor(() =>
      expect(screen.getByRole('menuitemradio', { name: '高对比' })).toHaveFocus(),
    );

    await user.click(screen.getByRole('menuitemradio', { name: '高对比' }));
    expect(useWorkspacePreferences.getState().canvasTheme).toBe('contrast');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '切换主题，当前高对比' })).toHaveFocus(),
    );
  });

  it.each([
    [532, '532'],
    [1250.5, '1,251'],
    [9999999340410.55, '9,999,999,340,411'],
    [0.49, '0'],
    [-0.49, '0'],
    [-1250.5, '-1,250'],
  ])('上游积分 %s 显示为只读整数 %s', (credits, displayed) => {
    const onRefreshCredits = vi.fn();
    render(
      <AccountProvider
        value={{
          user: {
            id: 'user-1',
            role: 'user',
            status: 'active',
            createdAt: '2026-01-01T00:00:00Z',
          },
          credits,
          onRefreshCredits,
          onRequestLogin: vi.fn(),
          onLogout: vi.fn(),
        }}
      >
        <AppNavigation route={parseAppRoute('/workspace')} />
      </AccountProvider>,
    );

    const actions = document.querySelector('.mc-navigation-actions');
    expect(actions?.firstElementChild).toHaveTextContent(`${displayed} 积分`);
    const badge = screen.getByRole('status', { name: '当前积分' });
    expect(badge).toHaveTextContent(`${displayed} 积分`);
    expect(badge.tabIndex).toBe(-1);
    expect(screen.queryByRole('button', { name: /当前积分|刷新积分/ })).not.toBeInTheDocument();
    fireEvent.click(badge);
    expect(onRefreshCredits).not.toHaveBeenCalled();
  });

  it('未登录或未提供积分时不展示积分徽章', () => {
    render(
      <AccountProvider
        value={{
          user: null,
          credits: 1250,
          onRequestLogin: vi.fn(),
          onLogout: vi.fn(),
        }}
      >
        <AppNavigation route={parseAppRoute('/workspace')} />
      </AccountProvider>,
    );
    expect(screen.queryByRole('status', { name: '当前积分' })).not.toBeInTheDocument();
  });
});
