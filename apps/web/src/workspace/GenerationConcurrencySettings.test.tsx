import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from '../auth-client';
import { SettingsPanel } from './SettingsPanel';
import {
  useWorkspacePreferences,
  workspacePreferenceDefaults,
} from '../state/workspace-preferences';

vi.mock('../auth-client', () => ({
  apiFetch: vi.fn(),
  getAuthSessionGeneration: () => 1,
  readStoredAuthSession: () => ({ user: { id: 'test' } }),
  subscribeAuthSession: () => () => {},
}));
vi.mock('../query/models', () => ({ useModelCatalogQuery: () => ({ data: [] }) }));
vi.mock('../query/account-sync', () => ({
  useNewApiAccountQuery: () => ({ data: { status: 'active', groups: [] }, isPending: false }),
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  useWorkspacePreferences.setState(workspacePreferenceDefaults);
  localStorage.clear();
});

describe('已下线的全局生成并发设置', () => {
  it.each([true, false])('管理员身份 %s 打开设置或修改本地份数均不读写队列', async (isAdmin) => {
    vi.mocked(apiFetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ settings: { defaultModels: {} } })),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPanel isAdmin={isAdmin} presentation="page" onClose={vi.fn()} onNotice={vi.fn()} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('tab', { name: '节点默认' }));
    const input = await screen.findByRole('spinbutton', { name: '新节点默认生成数量' });
    expect(screen.queryByRole('tab', { name: '生成并发' })).toBeNull();
    expect(screen.queryByRole('button', { name: '保存并发' })).toBeNull();
    expect(input).not.toHaveAttribute('max');
    fireEvent.change(input, { target: { value: '32' } });
    expect(useWorkspacePreferences.getState().defaultGenerationCount).toBe(32);
    for (const value of ['', '0', '-1', '1.5', '9007199254740992']) {
      fireEvent.change(input, { target: { value } });
      expect(useWorkspacePreferences.getState().defaultGenerationCount).toBe(32);
    }
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(apiFetch).mock.calls[0]![0])).toMatch(/\/v1\/settings\/ai$/);
  });
});
