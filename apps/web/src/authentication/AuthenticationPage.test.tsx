import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startNewApiLogin, type AuthUser } from '../auth-client';
import { PUBLIC_API_CATALOG_URL } from '../workspace/contracts';
import { AuthenticationPage } from './AuthenticationPage';

vi.mock('../auth-client', async (original) => ({
  ...(await original<typeof import('../auth-client')>()),
  startNewApiLogin: vi.fn(),
}));

const user: AuthUser = {
  id: 'newapi-user',
  displayName: 'New API 用户',
  role: 'user',
  createdAt: '2026-09-21T00:00:00.000Z',
};

/** 挂载 New API 唯一登录页。 */
function renderPage() {
  return render(<AuthenticationPage authUser={null} />);
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/auth/login');
  vi.mocked(startNewApiLogin).mockReset();
});

afterEach(() => cleanup());

describe('New API 认证页', () => {
  it('进入未登录认证页时无需点击自动跳转 New API，且不渲染本地表单', () => {
    renderPage();
    const brand = screen.getByRole('link', { name: 'LoveTV 主页' });
    expect(brand).toHaveTextContent('LoveTV');
    expect(brand.querySelector('img')).toHaveAttribute('src', '/brand/lovetv-icon-48.png');
    expect(brand.querySelector('img')).toHaveAttribute('width', '34');
    expect(brand.querySelector('img')).toHaveAttribute('height', '34');
    expect(screen.getByRole('heading', { name: '使用 New API 登录' })).toBeVisible();
    expect(screen.getByRole('button', { name: '正在前往 New API' })).toBeDisabled();
    expect(startNewApiLogin).toHaveBeenCalledTimes(1);
    expect(startNewApiLogin).toHaveBeenCalledWith(expect.any(String), '/');
    expect(screen.queryByLabelText('邮箱')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('密码')).not.toBeInTheDocument();
    expect(screen.queryByText(/注册|找回密码|邮箱验证/)).not.toBeInTheDocument();
  });

  it('自动跳转保留安全站内 next 且只发起一次整页 New API 登录', () => {
    window.history.replaceState(null, '', '/auth/login?next=%2Fprojects%2Fproject-a');
    renderPage();
    const action = screen.getByRole('button', { name: '正在前往 New API' });
    expect(action).toBeDisabled();
    fireEvent.click(action);
    expect(startNewApiLogin).toHaveBeenCalledTimes(1);
    expect(startNewApiLogin).toHaveBeenCalledWith(expect.any(String), '/projects/project-a');
  });

  it('根路径未登录自动跳转并默认返回画布入口', () => {
    window.history.replaceState(null, '', '/');
    renderPage();
    expect(screen.queryByRole('button', { name: '返回上一级' })).not.toBeInTheDocument();
    expect(startNewApiLogin).toHaveBeenCalledTimes(1);
    expect(startNewApiLogin).toHaveBeenCalledWith(expect.any(String), '/');
  });

  it('拒绝外站 next，授权失败时不自动循环跳转且不回显查询内容', () => {
    window.history.replaceState(
      null,
      '',
      '/auth/login?next=https%3A%2F%2Fevil.example%2Fx&error=secret-detail',
    );
    renderPage();
    expect(startNewApiLogin).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('登录未完成');
    expect(screen.queryByText('secret-detail')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '使用 New API 登录' }));
    expect(startNewApiLogin).toHaveBeenCalledWith(expect.any(String), '/', undefined);
  });

  it('已有 Cookie 会话直接进入续接页，用户没有邮箱也可继续', () => {
    window.history.replaceState(null, '', '/auth/login?next=%2Fsettings');
    render(<AuthenticationPage authUser={user} />);
    fireEvent.click(screen.getByRole('button', { name: '继续进入画布' }));
    expect(window.location.pathname).toBe('/settings');
    expect(startNewApiLogin).not.toHaveBeenCalled();
  });

  it('New API 外链使用独立标签页且不携带浏览器会话', () => {
    renderPage();
    const link = screen.getByRole('link', { name: '打开 New API' });
    expect(link).toHaveAttribute('href', PUBLIC_API_CATALOG_URL);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('取消登录后暂停自动跳转避免死循环，手动点击可重新发起', () => {
    window.history.replaceState(null, '', '/auth/login?error=login_cancelled&next=%2Fsettings');
    renderPage();
    expect(startNewApiLogin).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('已取消登录');
    expect(screen.queryByText(/重新授权/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '使用 New API 登录' }));
    expect(startNewApiLogin).toHaveBeenCalledWith(expect.any(String), '/settings', undefined);
  });

  it('主动退出登录或会话校验故障时不静默自动重登，手动登录触发账号选择', async () => {
    const { markExplicitLogoutAutoRedirectPause } = await import('../routing/auth-navigation');
    markExplicitLogoutAutoRedirectPause();
    renderPage();
    expect(startNewApiLogin).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '使用 New API 登录' }));
    expect(startNewApiLogin).toHaveBeenCalledWith(expect.any(String), '/', 'select_account');

    cleanup();
    vi.mocked(startNewApiLogin).mockReset();
    render(<AuthenticationPage authUser={null} autoRedirectDisabled />);
    expect(startNewApiLogin).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '使用 New API 登录' })).toBeEnabled();
  });

  it('浏览器后退 bfcache 恢复时解除离场锁定且不重复自动跳转', () => {
    renderPage();
    expect(startNewApiLogin).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '正在前往 New API' })).toBeDisabled();
    const pageshow = new Event('pageshow') as PageTransitionEvent;
    Object.defineProperty(pageshow, 'persisted', { value: true });
    fireEvent(window, pageshow);
    expect(startNewApiLogin).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '使用 New API 登录' })).toBeEnabled();
  });
});
