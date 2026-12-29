import { StrictMode, type PropsWithChildren } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiFetch, clearAuthSession, persistAuthSession } from '../auth-client';
import { createAppQueryClient } from './client';
import { modelCatalogQueryKeyFor, usePlatformModelCatalogQuery } from './models';
import {
  newApiAccountQueryKey,
  synchronizeNewApiAccount,
  useAutomaticAccountSync,
  useNewApiAccountQuery,
} from './account-sync';

vi.mock('../auth-client', async (original) => ({
  ...(await original<typeof import('../auth-client')>()),
  apiFetch: vi.fn(),
}));

const account = {
  issuer: 'https://synthetic.test',
  externalUserId: 'external-user',
  status: 'active',
  groups: [{ group: 'new-group', status: 'active' }],
  links: {},
};

function login(id = 'user-a') {
  persistAuthSession({ user: { id, role: 'user', createdAt: '2026-10-23T00:00:00Z' } });
}

function setup() {
  const client = createAppQueryClient();
  const onError = vi.fn();
  const wrapper = ({ children }: PropsWithChildren) => (
    <StrictMode>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </StrictMode>
  );
  return { client, onError, wrapper };
}

const syncCalls = () =>
  vi.mocked(apiFetch).mock.calls.filter(([, init]) => init?.method === 'POST');

beforeEach(() => {
  clearAuthSession();
  login();
  vi.mocked(apiFetch)
    .mockReset()
    .mockImplementation(async (url) =>
      String(url).endsWith('/v1/models')
        ? Response.json({
            models: [{ id: 'new-model', mediaTypes: ['video'], group: 'new-group' }],
          })
        : Response.json({ account }),
    );
});

afterEach(() => {
  cleanup();
  clearAuthSession();
});

describe('页面自动同步模型与分组', () => {
  it('等待认证完成后同步，StrictMode 与重渲染不重复，同步结果更新可见分组和模型', async () => {
    const { client, onError, wrapper } = setup();
    client.setQueryData(modelCatalogQueryKeyFor(undefined, 'user-a'), [{ id: 'old-model' }]);
    const view = renderHook(
      ({ ready }) => {
        useAutomaticAccountSync('user-a', ready, onError);
        const models = usePlatformModelCatalogQuery('user-a');
        const groups = useNewApiAccountQuery('user-a');
        return { models: models.data, groups: groups.data?.groups };
      },
      { initialProps: { ready: false }, wrapper },
    );
    expect(syncCalls()).toHaveLength(0);
    view.rerender({ ready: true });
    await waitFor(() => expect(view.result.current.models?.[0]?.id).toBe('new-model'));
    expect(view.result.current.groups).toEqual(account.groups);
    view.rerender({ ready: true });
    expect(syncCalls()).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
    client.clear();
  });

  it('匿名访问不请求，实际重新挂载和切换身份分别再同步一次', async () => {
    const { client, onError, wrapper } = setup();
    const view = renderHook(({ userId }) => useAutomaticAccountSync(userId, true, onError), {
      initialProps: { userId: undefined as string | undefined },
      wrapper,
    });
    expect(apiFetch).not.toHaveBeenCalled();
    view.rerender({ userId: 'user-a' });
    await waitFor(() => expect(syncCalls()).toHaveLength(1));
    await waitFor(() =>
      expect(client.getQueryData(newApiAccountQueryKey('user-a'))).toEqual(account),
    );
    view.unmount();
    const next = renderHook(({ userId }) => useAutomaticAccountSync(userId, true, onError), {
      initialProps: { userId: 'user-a' },
      wrapper,
    });
    await waitFor(() => expect(syncCalls()).toHaveLength(2));
    act(() => login('user-b'));
    next.rerender({ userId: 'user-b' });
    await waitFor(() => expect(syncCalls()).toHaveLength(3));
    await waitFor(() =>
      expect(client.getQueryData(newApiAccountQueryKey('user-b'))).toEqual(account),
    );
    client.clear();
  });

  it('同步失败保留已有目录，提示手动重试且重试可成功', async () => {
    const { client, onError, wrapper } = setup();
    const oldModels = [{ id: 'old-model' }];
    client.setQueryData(modelCatalogQueryKeyFor(undefined, 'user-a'), oldModels);
    vi.mocked(apiFetch).mockImplementation(async (_url, init) =>
      init?.method === 'POST'
        ? Response.json({ error: '暂时不可用' }, { status: 503 })
        : Response.json({ account }),
    );
    renderHook(() => useAutomaticAccountSync('user-a', true, onError), { wrapper });
    await waitFor(() => expect(onError).toHaveBeenCalledOnce());
    expect(client.getQueryData(modelCatalogQueryKeyFor(undefined, 'user-a'))).toEqual(oldModels);
    expect(syncCalls()).toHaveLength(1);
    vi.mocked(apiFetch).mockResolvedValue(Response.json({ account }));
    await synchronizeNewApiAccount(client, 'user-a');
    expect(syncCalls()).toHaveLength(2);
    expect(client.getQueryData(newApiAccountQueryKey('user-a'))).toEqual(account);
    client.clear();
  });

  it('没有 New API 授权时跳过自动同步', async () => {
    const { client, onError, wrapper } = setup();
    vi.mocked(apiFetch).mockResolvedValue(Response.json({ error: '未授权' }, { status: 401 }));
    renderHook(() => useAutomaticAccountSync('user-a', true, onError), { wrapper });
    await waitFor(() =>
      expect(client.getQueryState(newApiAccountQueryKey('user-a'))?.status).toBe('error'),
    );
    expect(syncCalls()).toHaveLength(0);
    expect(onError).not.toHaveBeenCalled();
    client.clear();
  });

  it('并发手动同步复用请求，换号后的迟到结果不重新写入缓存', async () => {
    const { client } = setup();
    let resolve!: (response: Response) => void;
    vi.mocked(apiFetch).mockImplementation(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    const first = synchronizeNewApiAccount(client, 'user-a');
    const second = synchronizeNewApiAccount(client, 'user-a');
    expect(second).toBe(first);
    login('user-b');
    client.clear();
    resolve(Response.json({ account }));
    await expect(first).rejects.toThrow('账号已变化');
    expect(client.getQueryData(newApiAccountQueryKey('user-a'))).toBeUndefined();
    expect(client.getQueryData(newApiAccountQueryKey('user-b'))).toBeUndefined();
  });

  it.each([null, [], { account: null }])('拒绝畸形同步响应并保留已有分组：%j', async (payload) => {
    const { client } = setup();
    client.setQueryData(newApiAccountQueryKey('user-a'), account);
    vi.mocked(apiFetch).mockResolvedValue(Response.json(payload));
    await expect(synchronizeNewApiAccount(client, 'user-a')).rejects.toThrow('账号加载或同步失败');
    expect(client.getQueryData(newApiAccountQueryKey('user-a'))).toEqual(account);
    client.clear();
  });
});

describe('自动更新积分', () => {
  const withCredits = (credits: number) => ({ ...account, credits });
  const creditReads = () =>
    vi
      .mocked(apiFetch)
      .mock.calls.filter(
        ([url, init]) => String(url).includes('/v1/account/newapi') && init?.method !== 'POST',
      );
  const tick = (ms = 0) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    vi.mocked(apiFetch).mockImplementation(async () =>
      Response.json({ account: withCredits(100) }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('前台按照五秒间隔更新，隐藏或离线时停止，恢复时立即读取且不再次同步分组', async () => {
    const { client, onError, wrapper } = setup();
    const visible = vi.spyOn(document, 'visibilityState', 'get');
    const online = vi.spyOn(navigator, 'onLine', 'get');
    const view = renderHook(() => useAutomaticAccountSync('user-a', true, onError), { wrapper });
    await tick();
    expect(syncCalls()).toHaveLength(1);
    expect(creditReads()).toHaveLength(1);
    await tick(4_999);
    expect(creditReads()).toHaveLength(1);
    vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ account: withCredits(90) }));
    await tick(1);
    expect(creditReads()).toHaveLength(2);
    expect(String(creditReads().at(-1)?.[0])).toMatch(/\/v1\/account\/newapi$/);
    expect(client.getQueryData(newApiAccountQueryKey('user-a'))).toEqual(withCredits(90));

    visible.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(20_000);
    expect(creditReads()).toHaveLength(2);

    visible.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await tick();
    expect(creditReads()).toHaveLength(3);
    expect(String(creditReads().at(-1)?.[0])).toMatch(/\?refresh=1$/);

    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    await tick(20_000);
    expect(creditReads()).toHaveLength(3);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await tick();
    expect(creditReads()).toHaveLength(4);
    expect(syncCalls()).toHaveLength(1);
    expect(onError).not.toHaveBeenCalled();
    view.unmount();
    await tick(20_000);
    expect(creditReads()).toHaveLength(4);
    client.clear();
  });

  it('支付窗口返回只聚焦也刷新，连续的可见和联网事件合并成一次读取', async () => {
    const { client, onError, wrapper } = setup();
    const view = renderHook(() => useAutomaticAccountSync('user-a', true, onError), { wrapper });
    await tick();
    let resolveRead!: (response: Response) => void;
    vi.mocked(apiFetch).mockImplementationOnce(
      () => new Promise<Response>((resolve) => (resolveRead = resolve)),
    );

    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(creditReads()).toHaveLength(2);
    expect(String(creditReads().at(-1)?.[0])).toMatch(/\?refresh=1$/);
    await tick(25);
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    resolveRead(Response.json({ account: withCredits(120) }));
    await tick();
    expect(creditReads()).toHaveLength(2);
    expect(client.getQueryData(newApiAccountQueryKey('user-a'))).toEqual(withCredits(120));

    await tick(1_000);
    vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ account: withCredits(150) }));
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(creditReads()).toHaveLength(3);
    expect(client.getQueryData(newApiAccountQueryKey('user-a'))).toEqual(withCredits(150));
    expect(syncCalls()).toHaveLength(1);
    view.unmount();
    client.clear();
  });

  it('在途请求期间合并即时刷新，只在完成后追加一个强制读取', async () => {
    const { client, onError, wrapper } = setup();
    const view = renderHook(() => useAutomaticAccountSync('user-a', true, onError), { wrapper });
    await tick();
    let resolveRead!: (response: Response) => void;
    vi.mocked(apiFetch).mockImplementationOnce(
      () => new Promise<Response>((resolve) => (resolveRead = resolve)),
    );
    await tick(5_000);
    act(() => {
      view.result.current();
      view.result.current();
    });
    await tick(10_000);
    expect(creditReads()).toHaveLength(2);

    vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ account: withCredits(80) }));
    resolveRead(Response.json({ account: withCredits(90) }));
    await tick();
    expect(creditReads()).toHaveLength(3);
    expect(String(creditReads().at(-1)?.[0])).toMatch(/\?refresh=1$/);
    expect(client.getQueryData(newApiAccountQueryKey('user-a'))).toEqual(withCredits(80));
    view.unmount();
    client.clear();
  });

  it('瞬态错误保留已验证身份和积分、退避后恢复，明确未授权仍可见', async () => {
    const { client, onError, wrapper } = setup();
    const view = renderHook(() => useAutomaticAccountSync('user-a', true, onError), { wrapper });
    await tick();
    const key = newApiAccountQueryKey('user-a');
    vi.mocked(apiFetch).mockResolvedValueOnce(
      Response.json({ error: '临时不可用' }, { status: 503 }),
    );
    await tick(5_000);
    expect(client.getQueryData(key)).toEqual(withCredits(100));
    expect(client.getQueryState(key)?.error).toBeNull();
    await tick(9_999);
    expect(creditReads()).toHaveLength(2);
    vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ account: withCredits(70) }));
    await tick(1);
    expect(creditReads()).toHaveLength(3);
    expect(client.getQueryData(key)).toEqual(withCredits(70));

    vi.mocked(apiFetch).mockResolvedValueOnce(
      Response.json({ error: '已失去授权' }, { status: 401 }),
    );
    await tick(5_000);
    expect(client.getQueryState(key)?.error).toMatchObject({ status: 401 });
    expect(onError).not.toHaveBeenCalled();
    view.unmount();
    client.clear();
  });

  it('切换账号期间旧读取的迟到响应不能写入任一账号', async () => {
    const { client, onError, wrapper } = setup();
    const view = renderHook(({ userId }) => useAutomaticAccountSync(userId, true, onError), {
      initialProps: { userId: 'user-a' },
      wrapper,
    });
    await tick();
    let resolveOld!: (response: Response) => void;
    vi.mocked(apiFetch).mockImplementationOnce(
      () => new Promise<Response>((resolve) => (resolveOld = resolve)),
    );
    await tick(5_000);
    act(() => {
      login('user-b');
      client.clear();
    });
    vi.mocked(apiFetch).mockImplementation(async () => Response.json({ account: withCredits(30) }));
    view.rerender({ userId: 'user-b' });
    await tick();
    resolveOld(Response.json({ account: withCredits(999) }));
    await tick();

    expect(client.getQueryData(newApiAccountQueryKey('user-a'))).toBeUndefined();
    expect(client.getQueryData(newApiAccountQueryKey('user-b'))).toEqual(withCredits(30));
    expect(onError).not.toHaveBeenCalled();
    view.unmount();
    client.clear();
  });

  it('轮询发现 catalogVersion 变化时自动刷新模型目录且不额外 POST sync', async () => {
    const { client, onError, wrapper } = setup();
    let version = 'v1';
    let modelName = 'model-v1';
    vi.mocked(apiFetch).mockImplementation(async (url) =>
      String(url).endsWith('/v1/models')
        ? Response.json({
            models: [{ id: modelName, mediaTypes: ['video'], group: 'new-group' }],
          })
        : Response.json({ account: { ...account, credits: 100, catalogVersion: version } }),
    );
    const view = renderHook(
      () => {
        useAutomaticAccountSync('user-a', true, onError);
        return usePlatformModelCatalogQuery('user-a');
      },
      { wrapper },
    );
    const modelKey = modelCatalogQueryKeyFor(undefined, 'user-a');
    const modelCalls = () =>
      vi.mocked(apiFetch).mock.calls.filter(([url]) => String(url).endsWith('/v1/models'));
    await tick();
    expect((client.getQueryData(modelKey) as Array<{ id: string }> | undefined)?.[0]?.id).toBe(
      'model-v1',
    );
    expect(syncCalls()).toHaveLength(1);
    const baselineModelCalls = modelCalls().length;

    // 仅积分变化不重拉模型目录
    await tick(5_000);
    expect(modelCalls()).toHaveLength(baselineModelCalls);

    // 目录版本变化立即刷新模型目录
    version = 'v2';
    modelName = 'model-v2';
    await tick(5_000);
    expect((client.getQueryData(modelKey) as Array<{ id: string }> | undefined)?.[0]?.id).toBe(
      'model-v2',
    );
    expect(modelCalls()).toHaveLength(baselineModelCalls + 1);
    expect(syncCalls()).toHaveLength(1);
    view.unmount();
    client.clear();
  });
});
