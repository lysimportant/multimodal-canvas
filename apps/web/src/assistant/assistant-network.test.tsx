import '@testing-library/jest-dom/vitest';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasAssistantPanel } from './CanvasAssistantPanel';
import {
  AssistantApiError,
  describeAssistantNetworkError,
  fetchAssistantNetworkState,
  updateAssistantNetworkState,
} from './assistant-client';
import { MemoryAssistantStorage } from './assistant-storage';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeProps(networkFetchImpl: typeof fetch) {
  return {
    presentation: 'page' as const,
    accountId: 'network-test-account',
    projectId: 'network-test-project',
    canvasRevision: 1,
    nodes: [],
    selectedNodeIds: [],
    assets: [],
    skills: [],
    models: [],
    storage: new MemoryAssistantStorage(),
    networkFetchImpl,
    onLocateNode: vi.fn(),
  };
}

describe('assistant network client', () => {
  it('reads and updates the server state with the expected revision', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ enabled: false, revision: 3 }))
      .mockResolvedValueOnce(Response.json({ enabled: true, revision: 4 }));

    await expect(fetchAssistantNetworkState(fetchImpl)).resolves.toEqual({
      enabled: false,
      revision: 3,
    });
    await expect(updateAssistantNetworkState(true, 3, fetchImpl)).resolves.toEqual({
      enabled: true,
      revision: 4,
    });

    expect(fetchImpl).toHaveBeenNthCalledWith(1, '/v1/assistant/network', {
      method: 'GET',
      credentials: 'include',
      headers: { accept: 'application/json' },
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(2, '/v1/assistant/network', {
      method: 'PATCH',
      credentials: 'include',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, expectedRevision: 3 }),
    });
  });

  it('maps authentication, authorization, conflict, and network errors to stable messages', async () => {
    expect(describeAssistantNetworkError(new AssistantApiError(401, 'unauthorized', 'x'))).toBe(
      '登录状态已失效，请重新登录后重试。',
    );
    expect(
      describeAssistantNetworkError(new AssistantApiError(403, 'forbidden', 'x'), 'update'),
    ).toBe('当前账号没有修改联网状态的权限。');
    expect(describeAssistantNetworkError(new AssistantApiError(409, 'conflict', 'x'))).toBe(
      '联网状态已被其他设备修改，请稍后重试。',
    );
    expect(describeAssistantNetworkError(new TypeError('offline'))).toBe(
      '无法连接到助手服务，请检查网络后重试。',
    );
  });
});

describe('assistant network control', () => {
  it('shows server state and toggles with keyboard-operable switch semantics', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ enabled: false, revision: 7 }))
      .mockResolvedValueOnce(Response.json({ enabled: true, revision: 8 }));

    render(createElement(CanvasAssistantPanel, makeProps(fetchImpl)));
    const toggle = await screen.findByRole('switch', { name: '联网已关闭' });
    expect(toggle).toHaveAttribute('title', '开启助手联网能力');
    expect(toggle).toBeEnabled();
    fireEvent.click(toggle);

    const enabledToggle = await screen.findByRole('switch', { name: '联网已开启' });
    expect(enabledToggle).toHaveAttribute('aria-checked', 'true');
    expect(enabledToggle).toHaveAttribute('title', '关闭助手联网能力');
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      '/v1/assistant/network',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ enabled: true, expectedRevision: 7 }),
      }),
    );
  });

  it('refreshes after revision conflict without retrying the write', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ enabled: false, revision: 9 }))
      .mockResolvedValueOnce(Response.json({ error: 'conflict' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ enabled: true, revision: 10 }));

    render(createElement(CanvasAssistantPanel, makeProps(fetchImpl)));
    fireEvent.click(await screen.findByRole('switch', { name: '联网已关闭' }));
    expect(await screen.findByRole('switch', { name: '联网已开启' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByText('联网状态已被其他设备修改，已刷新当前状态。')).toBeInTheDocument();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({
      method: 'PATCH',
      body: JSON.stringify({ enabled: true, expectedRevision: 9 }),
    });
    expect(fetchImpl.mock.calls[2]?.[1]).toMatchObject({ method: 'GET' });
  });

  it('fails closed when the server state cannot be read', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'));

    render(createElement(CanvasAssistantPanel, makeProps(fetchImpl)));
    const toggle = await screen.findByRole('switch', { name: '联网已关闭' });
    expect(toggle).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('无法连接到助手服务，请检查网络后重试。');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
