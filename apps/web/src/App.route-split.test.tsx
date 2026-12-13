import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  restoreSession: vi.fn(async () => null),
  moduleLoads: { home: 0, canvas: 0, management: 0 },
}));

vi.mock('./auth-client', () => ({
  fetchCurrentSession: () => mocks.restoreSession(),
  getAuthSessionGeneration: () => 1,
  logout: vi.fn(async () => undefined),
  maintainAuthSession: () => () => undefined,
  readAuthSession: () => null,
  readStoredAuthSession: () => null,
  setUnauthorizedHandler: () => () => undefined,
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
  mocks.moduleLoads.home += 1;
  return { HomeApplication: () => <main>home route module</main> };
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

describe('application route code splitting', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    mocks.restoreSession.mockClear();
    mocks.moduleLoads.home = 0;
    mocks.moduleLoads.canvas = 0;
    mocks.moduleLoads.management = 0;
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps heavy route modules unloaded at home and lazy-loads management without remounting AppContent', async () => {
    render(<App />);

    expect(await screen.findByText('home route module')).toBeInTheDocument();
    expect(mocks.moduleLoads.home).toBe(1);
    expect(mocks.moduleLoads.canvas).toBe(0);
    expect(mocks.moduleLoads.management).toBe(0);
    expect(mocks.restoreSession).toHaveBeenCalledTimes(1);

    act(() => {
      navigateApp('/admin', { transition: false });
    });

    expect(await screen.findByText('management route module')).toBeInTheDocument();
    expect(mocks.moduleLoads.management).toBe(1);
    expect(mocks.moduleLoads.canvas).toBe(0);
    expect(mocks.restoreSession).toHaveBeenCalledTimes(1);
  });

  it('renders a directly visited share route without starting session recovery', async () => {
    window.history.replaceState(null, '', '/share#token=synthetic-token.signature');
    render(<App />);

    expect(await screen.findByText('public share module')).toBeInTheDocument();
    expect(mocks.restoreSession).not.toHaveBeenCalled();
  });
});
