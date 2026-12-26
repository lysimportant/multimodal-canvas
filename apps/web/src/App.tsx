import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App as AntdApp, ConfigProvider } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { X } from 'lucide-react';

import { PublicAssetSharePage } from './pages/PublicAssetSharePage';

import { API_BASE_URL } from './workspace/contracts';
import {
  fetchNewApiAccount,
  newApiAccountQueryKey,
  useAutomaticAccountSync,
  useNewApiAccountQuery,
} from './query/account-sync';
import { AppQueryProvider } from './query/client';
import { AccountProvider } from './navigation/AccountMenu';
import {
  appPaths,
  buildAuthPagePath,
  readAuthReturnPath,
  useAppNavigate,
  useAppRoute,
} from './routing';
import {
  fetchCurrentSession,
  getAuthSessionGeneration,
  logout as logoutWithApi,
  maintainAuthSession,
  readAuthSession,
  readStoredAuthSession,
  setUnauthorizedHandler,
  subscribeAuthSession,
  type StoredAuthSession,
} from './auth-client';
import { recordOperationLog } from './operation-log';
import { RouteLoadBoundary, RouteLoading } from './startup/RouteFallback';
import { SessionLoading } from './startup/SessionLoading';
import { useWorkspacePreferences } from './state/workspace-preferences';
import { AppRouteShell } from './AppRouteShell';
import { useEmbeddedAccount } from './use-embedded-account';
import { useEmbeddedShortcuts } from './use-embedded-shortcuts';

type LoginRequestOptions = { createProject?: boolean };

const HomeApplication = lazy(() =>
  import('./HomeApplication').then((module) => ({ default: module.HomeApplication })),
);

/** 公共会话、登录恢复、额度同步与运行日志只维护一份；路由页仅作为子内容切换。 */
function AppContent() {
  const queryClient = useQueryClient();
  const navigate = useAppNavigate();
  const route = useAppRoute();
  const [embeddedParent] = useState(() => {
    if (typeof window === 'undefined' || window.parent === window) return undefined;
    if (route.id === 'home' && new URLSearchParams(window.location.search).get('embed') === '1')
      return window.parent;
    if (route.id === 'studio' && route.embedded) return window.parent;
    return undefined;
  });
  const authReturnPath = readAuthReturnPath();
  const isPrivateRoute =
    route.id === 'studio' ||
    route.id === 'project' ||
    route.id === 'settings' ||
    route.id === 'logs' ||
    (route.id === 'management' && route.pathname !== '/admin');
  const [authSession, setAuthSession] = useState<StoredAuthSession | null>(() =>
    readStoredAuthSession(),
  );
  const [authLoading, setAuthLoading] = useState(true);
  const [authRestoreFailed, setAuthRestoreFailed] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const accountQuery = useNewApiAccountQuery(
    authLoading || (embeddedParent && authRestoreFailed) ? undefined : authSession?.user.id,
  );
  const embedStatus = useEmbeddedAccount({
    parent: embeddedParent,
    authLoading,
    authRestoreFailed,
    userId: authSession?.user.id,
    account: accountQuery.data,
    accountError: accountQuery.error,
  });
  const readyEmbeddedParent = embedStatus === 'ready' ? embeddedParent : undefined;
  const accountIssuer = accountQuery.data?.issuer;
  useEmbeddedShortcuts(readyEmbeddedParent);
  useAutomaticAccountSync(
    authSession?.user.id,
    !authLoading && embedStatus === 'ready',
    setAuthNotice,
  );
  const [creditsRefreshing, setCreditsRefreshing] = useState(false);
  const authSessionRef = useRef(authSession);
  authSessionRef.current = authSession;
  const pageVisitRef = useRef<{ userId: string; pathname: string } | null>(null);

  useEffect(() => {
    if (!authSession || embedStatus !== 'ready') return;
    const pathname = window.location.pathname;
    const previous = pageVisitRef.current;
    const navigation = performance.getEntriesByType('navigation')[0] as
      PerformanceNavigationTiming | undefined;
    const action =
      previous?.userId === authSession.user.id
        ? previous.pathname === pathname
          ? null
          : '页面内导航'
        : navigation?.type === 'reload'
          ? '页面刷新'
          : '页面打开';
    pageVisitRef.current = { userId: authSession.user.id, pathname };
    if (action)
      recordOperationLog(authSession.user.id, {
        category: 'canvas',
        action,
        path: pathname,
      });
  }, [authSession?.user.id, embedStatus, route.pathname]);

  useEffect(() => {
    if (embedStatus !== 'ready') return;
    const onError = (event: ErrorEvent) => {
      recordOperationLog(authSessionRef.current?.user.id, {
        category: 'system',
        action: '未捕获的前端错误',
        errorType: event.error instanceof Error ? event.error.name : 'WindowError',
      });
    };
    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (
        event.reason instanceof Error &&
        (event.reason.name === 'AbortError' || event.reason.name === 'AuthSessionChangedError')
      )
        return;
      recordOperationLog(authSessionRef.current?.user.id, {
        category: 'system',
        action: '未处理的异步错误',
        errorType: event.reason instanceof Error ? event.reason.name : 'UnhandledRejection',
      });
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onUnhandledRejection);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
    };
  }, [embedStatus]);

  useEffect(
    () =>
      subscribeAuthSession((session) => {
        if (
          authSessionRef.current?.user.id !== session?.user.id ||
          authSessionRef.current?.user.role !== session?.user.role
        )
          queryClient.clear();
        authSessionRef.current = session;
        setAuthSession(session);
        if (embeddedParent) setAuthRestoreFailed(false);
        if (session) setAuthNotice(null);
      }),
    [embeddedParent, queryClient],
  );

  useEffect(() => {
    let active = true;
    void fetchCurrentSession(API_BASE_URL)
      .then((session) => {
        if (!active) return;
        setAuthSession(session);
        setAuthNotice(null);
      })
      .catch((error: unknown) => {
        if (active) {
          setAuthRestoreFailed(true);
          const message =
            error instanceof DOMException && error.name === 'TimeoutError'
              ? 'Canvas API 会话校验超时'
              : error instanceof Error
                ? error.message
                : '登录状态加载失败';
          setAuthNotice(`${message}，当前内容已保留，请检查 Canvas API 连接。`);
        }
      })
      .finally(() => {
        if (active) setAuthLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (authLoading || !authSession) return;
    return maintainAuthSession(API_BASE_URL, (error) => {
      setAuthNotice(`${error.message}，当前内容已保留，连接恢复后会重试。`);
    });
  }, [authLoading, authSession?.user.id]);

  useEffect(() => {
    return setUnauthorizedHandler(() => {
      queryClient.clear();
      setAuthSession(null);
      if (isPrivateRoute && !embeddedParent)
        navigate(buildAuthPagePath(`${window.location.pathname}${window.location.search}`), {
          replace: true,
          transition: false,
        });
    });
  }, [embeddedParent, isPrivateRoute, navigate, queryClient]);

  useEffect(() => {
    if (authLoading || !authSession || route.id !== 'authentication') return;
    navigate(authReturnPath, {
      replace: true,
      transition: false,
    });
  }, [authLoading, authReturnPath, authSession, navigate, route]);

  const handleRequestLogin = useCallback(
    (options?: LoginRequestOptions) => {
      if (!readAuthSession()) {
        queryClient.clear();
        setAuthSession(null);
      }
      const next = options?.createProject
        ? `${appPaths.workspace}?create=1`
        : route.id === 'home' || route.id === 'contact'
          ? appPaths.home
          : `${window.location.pathname}${window.location.search}`;
      navigate(buildAuthPagePath(next));
    },
    [navigate, queryClient, route.id],
  );

  const handleLogout = useCallback(() => {
    const userId = readAuthSession()?.user.id;
    void logoutWithApi(API_BASE_URL)
      .catch(() => {
        setAuthNotice(
          '已退出本机登录，服务端会话撤销未确认；连接恢复后可在账户安全中退出其他会话。',
        );
      })
      .finally(() => {
        const current = readAuthSession();
        if (current && current.user.id !== userId) return;
        queryClient.clear();
        setAuthSession(null);
        navigate(appPaths.home, { transition: false });
      });
  }, [navigate, queryClient]);

  const handleRefreshCredits = useCallback(() => {
    const userId = authSessionRef.current?.user.id;
    const generation = getAuthSessionGeneration();
    if (!userId) return;
    setCreditsRefreshing(true);
    void fetchNewApiAccount(undefined, { forceRefresh: true })
      .then((updated) => {
        if (generation !== getAuthSessionGeneration() || authSessionRef.current?.user.id !== userId)
          return;
        queryClient.setQueryData(newApiAccountQueryKey(userId), updated);
      })
      .catch(() => {
        // 静默回退现有缓存积分，不打断用户当前画布或页面操作。
      })
      .finally(() => {
        setCreditsRefreshing(false);
      });
  }, [queryClient]);

  const accountActions = useMemo(
    () => ({
      user: authSession?.user ?? null,
      credits: accountQuery.data?.credits,
      creditsRefreshing: creditsRefreshing || accountQuery.isFetching,
      onRefreshCredits: handleRefreshCredits,
      topUpUrl:
        !embeddedParent && accountIssuer
          ? `${accountIssuer.replace(/\/+$/, '')}/console/topup`
          : undefined,
      // 就绪时，账号核验已将 issuer 与父窗口的可信 HTTPS 来源匹配。
      onOpenWallet:
        readyEmbeddedParent && accountIssuer
          ? () => readyEmbeddedParent.postMessage({ type: 'canvas:open-wallet' }, accountIssuer)
          : undefined,
      onRequestLogin: () => handleRequestLogin(),
      onLogout: handleLogout,
    }),
    [
      accountQuery.data?.credits,
      accountQuery.isFetching,
      accountIssuer,
      authSession?.user,
      creditsRefreshing,
      embeddedParent,
      handleLogout,
      handleRefreshCredits,
      handleRequestLogin,
      readyEmbeddedParent,
    ],
  );

  const routeProps = {
    authUser: authSession?.user ?? null,
    onRequestLogin: handleRequestLogin,
    onLoggedOut: handleLogout,
  };
  const routedContent =
    route.id === 'studio' && routeProps.authUser ? (
      <HomeApplication
        key={routeProps.authUser.id}
        route={route}
        embeddedShortcuts={Boolean(readyEmbeddedParent)}
      />
    ) : (
      <AppRouteShell route={route} {...routeProps} />
    );

  return (
    <AccountProvider value={accountActions}>
      {authLoading || embedStatus === 'waiting' ? (
        <SessionLoading />
      ) : embedStatus === 'login-required' ? (
        <main role="status">等待 New API 登录</main>
      ) : embedStatus === 'error' ? (
        <main role="alert">无法核验画布账号</main>
      ) : (
        <RouteLoadBoundary key={`${route.id}:${route.pathname}`}>
          <Suspense fallback={<RouteLoading />}>{routedContent}</Suspense>
        </RouteLoadBoundary>
      )}
      {authNotice && embedStatus === 'ready' && (
        <Alert
          className="notice"
          type="error"
          title={authNotice}
          role="alert"
          showIcon
          closable={{
            'aria-label': '关闭账户提示',
            closeIcon: <X size={14} />,
            onClose: () => setAuthNotice(null),
          }}
        />
      )}
    </AccountProvider>
  );
}

/** 分享路由在 AppContent 之外渲染，保证公开直达不触发会话恢复。 */
export function App() {
  const route = useAppRoute();
  const canvasTheme = useWorkspacePreferences((state) => state.canvasTheme);

  useEffect(() => {
    const root = document.documentElement;
    const previousTheme = root.getAttribute('data-theme');
    root.setAttribute('data-theme', canvasTheme);
    return () => {
      if (previousTheme === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', previousTheme);
    };
  }, [canvasTheme]);

  return (
    <ConfigProvider theme={{ cssVar: { key: 'canvas' } }}>
      <AntdApp component={false}>
        <AppQueryProvider>
          {route.id === 'share' ? (
            <RouteLoadBoundary>
              <PublicAssetSharePage
                token={new URLSearchParams(window.location.hash.slice(1)).get('token') ?? ''}
              />
            </RouteLoadBoundary>
          ) : (
            <AppContent />
          )}
        </AppQueryProvider>
      </AntdApp>
    </ConfigProvider>
  );
}
