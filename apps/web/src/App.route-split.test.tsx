import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredAuthSession } from './auth-client';
import type { ProjectSummary } from './query/projects';

const mocks = vi.hoisted(() => ({
  restoreSession: vi.fn<() => Promise<StoredAuthSession | null>>(),
  apiFetch: vi.fn<typeof import('./auth-client').apiFetch>(),
  session: null as StoredAuthSession | null,
  moduleLoads: { studio: 0, canvas: 0, management: 0 },
}));

vi.mock('./auth-client', () => ({
  fetchCurrentSession: () => mocks.restoreSession(),
  apiFetch: mocks.apiFetch,
  getAuthSessionGeneration: () => 1,
  logout: vi.fn(async () => undefined),
  maintainAuthSession: () => () => undefined,
  readAuthSession: () => mocks.session,
  readStoredAuthSession: () => mocks.session,
  setUnauthorizedHandler: () => () => undefined,
  startNewApiLogin: vi.fn(),
  subscribeAuthSession: () => () => undefined,
}));

vi.mock('./query/account-sync', () => ({
  fetchNewApiAccount: vi.fn(async () => ({ credits: 0 })),
  newApiAccountQueryKey: (userId: string) => ['account', userId],
  useAutomaticAccountSync: () => undefined,
  useNewApiAccountQuery: () => ({ data: undefined, isFetching: false }),
}));

vi.mock('./operation-log', () => ({ recordOperationLog: vi.fn() }));

vi.mock('./HomeApplication', () => {
  mocks.moduleLoads.studio += 1;
  return { HomeApplication: () => <main>studio route module</main> };
});

vi.mock('./CanvasApplication', () => {
  mocks.moduleLoads.canvas += 1;
  return {
    WorkspaceApp: () => <main>canvas module</main>,
    ProjectCreateDialog: () => null,
  };
});

vi.mock('./management', () => {
  mocks.moduleLoads.management += 1;
  return { ManagementPage: () => <main>management route module</main> };
});

vi.mock('./pages/PublicAssetSharePage', () => ({
  PublicAssetSharePage: () => <main>public share module</main>,
}));

import { App } from './App';
import { navigateApp } from './routing/router';
import { readLastProjectId, rememberProject } from './state/last-project';

const firstProject: ProjectSummary = {
  id: 'first-project',
  name: '第一个画布',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const rememberedProject = { ...firstProject, id: 'remembered-project', name: '最近使用的画布' };
const archivedProject = {
  ...firstProject,
  id: 'archived-project',
  archivedAt: firstProject.updatedAt,
};
const newProject = { ...firstProject, id: 'new-project', name: '未命名画布' };

function restoreSignedInSession() {
  const session: StoredAuthSession = {
    user: { id: 'signed-in-user', role: 'user', createdAt: firstProject.createdAt },
  };
  mocks.restoreSession.mockImplementation(async () => {
    mocks.session = session;
    return session;
  });
}

function projectRequests() {
  return mocks.apiFetch.mock.calls.map(([input, init]) => [
    new URL(String(input), window.location.origin).pathname,
    init?.method ?? 'GET',
  ]);
}

describe('application route code splitting', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    window.localStorage.clear();
    mocks.session = null;
    mocks.restoreSession.mockReset().mockResolvedValue(null);
    mocks.apiFetch.mockReset();
    mocks.moduleLoads.studio = 0;
    mocks.moduleLoads.canvas = 0;
    mocks.moduleLoads.management = 0;
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps heavy route modules unloaded at home and lazy-loads management without remounting AppContent', async () => {
    render(<App />);

    expect(await screen.findByRole('heading', { name: '使用 New API 登录' })).toBeVisible();
    expect(mocks.moduleLoads.studio).toBe(0);
    expect(mocks.moduleLoads.canvas).toBe(0);
    expect(mocks.moduleLoads.management).toBe(0);
    expect(mocks.restoreSession).toHaveBeenCalledTimes(1);
    expect(mocks.apiFetch).not.toHaveBeenCalled();

    act(() => {
      navigateApp('/admin', { transition: false });
    });

    expect(await screen.findByText('management route module')).toBeInTheDocument();
    expect(mocks.moduleLoads.management).toBe(1);
    expect(mocks.moduleLoads.canvas).toBe(0);
    expect(mocks.restoreSession).toHaveBeenCalledTimes(1);
  });

  it('requires login for the studio and preserves the return path', async () => {
    window.history.replaceState(null, '', '/studio');
    render(<App />);

    expect(await screen.findByRole('heading', { name: '请先登录' })).toBeVisible();
    expect(mocks.moduleLoads.studio).toBe(0);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    expect(await screen.findByRole('heading', { name: '使用 New API 登录' })).toBeVisible();
    expect(new URLSearchParams(window.location.search).get('next')).toBe('/studio');
  });

  it('lazy-loads the studio for a signed-in visit', async () => {
    window.history.replaceState(null, '', '/auth/login?next=%2Fstudio');
    restoreSignedInSession();
    render(<App />);

    expect(await screen.findByText('studio route module')).toBeVisible();
    expect(mocks.moduleLoads.studio).toBe(1);
    expect(mocks.moduleLoads.canvas).toBe(0);
    expect(window.location.pathname).toBe('/studio');
  });

  it.each([
    { previous: rememberedProject, target: rememberedProject },
    { previous: archivedProject, target: firstProject },
  ])(
    'opens $target.id after a default login with $previous.id remembered',
    async ({ previous, target }) => {
      window.history.replaceState(null, '', '/auth/login');
      rememberProject(previous.id);
      restoreSignedInSession();
      mocks.apiFetch
        .mockResolvedValueOnce(
          Response.json({ projects: [archivedProject, firstProject, rememberedProject] }),
        )
        .mockResolvedValueOnce(Response.json({ project: target }));
      const replaceState = vi.spyOn(window.history, 'replaceState');
      try {
        render(<App />);

        expect(await screen.findByText('canvas module')).toBeVisible();
        expect(window.location.pathname).toBe(`/projects/${target.id}`);
        expect(readLastProjectId()).toBe(target.id);
        expect(replaceState).toHaveBeenLastCalledWith(null, '', `/projects/${target.id}`);
        expect(projectRequests()).toEqual([
          ['/v1/projects', 'GET'],
          [`/v1/projects/${target.id}`, 'GET'],
        ]);
      } finally {
        replaceState.mockRestore();
      }
    },
  );

  it('creates a single blank project even when leaving and reopening home during creation', async () => {
    restoreSignedInSession();
    let finishCreation!: (response: Response) => void;
    const creation = new Promise<Response>((resolve) => {
      finishCreation = resolve;
    });
    mocks.apiFetch
      .mockResolvedValueOnce(Response.json({ projects: [archivedProject] }))
      .mockReturnValueOnce(creation);
    render(<App />);

    await waitFor(() =>
      expect(projectRequests()).toEqual([
        ['/v1/projects', 'GET'],
        ['/v1/projects', 'POST'],
      ]),
    );
    expect(screen.getByRole('status')).toHaveTextContent('正在打开页面');
    expect(JSON.parse(String(mocks.apiFetch.mock.calls[1]![1]?.body))).toEqual({
      name: '未命名画布',
    });

    act(() => {
      navigateApp('/contact', { transition: false });
    });
    act(() => {
      navigateApp('/', { transition: false });
    });
    await act(async () => finishCreation(Response.json({ project: newProject }, { status: 201 })));

    expect(await screen.findByText('canvas module')).toBeVisible();
    expect(window.location.pathname).toBe(`/projects/${newProject.id}`);
    expect(readLastProjectId()).toBe(newProject.id);
    expect(projectRequests()).toEqual([
      ['/v1/projects', 'GET'],
      ['/v1/projects', 'POST'],
    ]);
  });

  it('offers recovery after a failed read and a failed creation, retrying the project list first', async () => {
    restoreSignedInSession();
    mocks.apiFetch
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ projects: [] }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ projects: [newProject] }))
      .mockResolvedValueOnce(Response.json({ project: newProject }));
    render(<App />);

    expect(await screen.findByRole('alert')).toHaveTextContent('项目列表加载失败');
    expect(screen.getByRole('link', { name: '前往工作台' })).toHaveAttribute('href', '/workspace');
    expect(projectRequests()).toEqual([['/v1/projects', 'GET']]);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('默认画布创建失败'));
    expect(screen.getByRole('link', { name: '前往工作台' })).toHaveAttribute('href', '/workspace');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));

    expect(await screen.findByText('canvas module')).toBeVisible();
    expect(projectRequests()).toEqual([
      ['/v1/projects', 'GET'],
      ['/v1/projects', 'GET'],
      ['/v1/projects', 'POST'],
      ['/v1/projects', 'GET'],
      [`/v1/projects/${newProject.id}`, 'GET'],
    ]);
  });

  it('renders a directly visited share route without starting session recovery', async () => {
    window.history.replaceState(null, '', '/share#token=synthetic-token.signature');
    render(<App />);

    expect(await screen.findByText('public share module')).toBeInTheDocument();
    expect(mocks.restoreSession).not.toHaveBeenCalled();
  });
});
